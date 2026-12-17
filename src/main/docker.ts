import net from 'node:net'
import type {
  ContainerAction,
  ContainerActionRequest,
  ContainerConfig,
  ContainerEnvVar,
  ContainerInfo,
  ContainerInspectResult,
  ContainerListResult,
  ContainerLogsResult,
  ContainerPortMapping,
  ContainerRestartPolicy,
  ContainerStats,
  ContainerVolume,
  DockerEnvironment,
  DockerOperationResult,
  DockerState
} from '../shared/types'
import { execOnDevice, getDeviceClient } from './device-connections'
import { joinCommand } from './shell'

const DEFAULT_RESTART_POLICY: ContainerRestartPolicy = 'unless-stopped'
const RESTART_POLICIES: ContainerRestartPolicy[] = [
  'no',
  'on-failure',
  'unless-stopped',
  'always'
]
const IMAGE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const CONTAINER_ID_PATTERN = /^[a-fA-F0-9]{12,64}$/
const VOLUME_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/

const environments = new Map<string, DockerEnvironment>()
const environmentListeners = new Set<(environment: DockerEnvironment) => void>()
const activeChecks = new Map<string, Promise<DockerEnvironment>>()

function nowIso(): string {
  return new Date().toISOString()
}

function setEnvironment(environment: DockerEnvironment): DockerEnvironment {
  environments.set(environment.deviceId, environment)
  for (const listener of environmentListeners) {
    try {
      listener(environment)
    } catch {
      // Listeners must not break Docker checks.
    }
  }
  return environment
}

export function onDockerEnvironmentChange(
  listener: (environment: DockerEnvironment) => void
): () => void {
  environmentListeners.add(listener)
  return () => environmentListeners.delete(listener)
}

export function getDockerEnvironment(deviceId: string): DockerEnvironment {
  const cached = environments.get(deviceId)
  if (cached) return cached
  if (!getDeviceClient(deviceId)) {
    return {
      deviceId,
      state: 'offline',
      dockerAvailable: false,
      composeAvailable: false
    }
  }
  return {
    deviceId,
    state: 'unknown',
    dockerAvailable: false,
    composeAvailable: false
  }
}

export function getDockerEnvironments(): DockerEnvironment[] {
  return [...environments.values()]
}

export function markDockerOffline(deviceId: string): void {
  const existing = environments.get(deviceId)
  if (!existing || existing.state === 'offline') return
  setEnvironment({
    ...existing,
    state: 'offline',
    dockerAvailable: false,
    composeAvailable: false,
    error: undefined,
    composeError: undefined
  })
}

function outputText(stdout?: string, stderr?: string): string {
  return [stdout?.trim(), stderr?.trim()].filter(Boolean).join('\n')
}

function commandError(result: {
  error?: string
  stderr?: string
  stdout?: string
  code?: number | null
}): string {
  return (
    result.stderr?.trim() ||
    result.error?.trim() ||
    result.stdout?.trim() ||
    `Docker command failed${result.code !== undefined && result.code !== null ? ` with exit code ${result.code}` : '.'}`
  )
}

async function execDocker(
  deviceId: string,
  args: string[],
  timeoutMs = 15_000
): Promise<Awaited<ReturnType<typeof execOnDevice>>> {
  return execOnDevice(deviceId, joinCommand(['docker', ...args]), { timeoutMs })
}

function parseDockerVersion(output: string | undefined): string | undefined {
  const text = (output ?? '').trim()
  if (!text) return undefined
  const match = text.match(/Docker version\s+([^,\s]+)/i)
  if (match?.[1]) return match[1]
  const firstLine = text.split(/\r?\n/)[0]?.trim()
  return firstLine || undefined
}

function parseComposeVersion(output: string | undefined): string | undefined {
  const text = outputText(output)
  if (!text) return undefined
  const match = text.match(/version\s+(v?[^\s]+)/i)
  if (match?.[1]) return match[1]
  const firstLine = text.split(/\r?\n/)[0]?.trim()
  return firstLine || undefined
}

function classifyInfoFailure(message: string): DockerState {
  if (/permission denied|got permission denied|access denied/i.test(message)) {
    return 'permission-denied'
  }
  if (
    /cannot connect to the docker daemon|is the docker daemon running|failed to connect to the docker api|error during connect|dial unix/i.test(
      message
    )
  ) {
    return 'daemon-unavailable'
  }
  return 'unavailable'
}

function failureMessage(state: DockerState, detail: string): string {
  switch (state) {
    case 'not-installed':
      return 'Docker is not installed on this device.'
    case 'daemon-unavailable':
      return 'Docker is installed but the daemon is not reachable.'
    case 'permission-denied':
      return 'The SSH user does not have permission to access the Docker daemon.'
    default:
      return detail || 'Docker is unavailable on this device.'
  }
}

/**
 * Checks Docker, the Docker daemon and Compose availability over the persistent
 * SSH session. Results are cached per device and broadcast to listeners.
 */
export function checkDockerEnvironment(
  deviceId: string,
  force = false
): Promise<DockerEnvironment> {
  if (!force) {
    const cached = environments.get(deviceId)
    if (cached && cached.state !== 'offline' && cached.state !== 'unknown') {
      return Promise.resolve(cached)
    }
  }

  const inFlight = activeChecks.get(deviceId)
  if (inFlight) return inFlight

  const check = (async (): Promise<DockerEnvironment> => {
    const checkedAt = nowIso()
    if (!getDeviceClient(deviceId)) {
      return setEnvironment({
        deviceId,
        state: 'offline',
        dockerAvailable: false,
        composeAvailable: false,
        checkedAt
      })
    }

    const versionResult = await execDocker(deviceId, ['--version'], 8_000)
    if (!versionResult.ok) {
      const detail = commandError(versionResult)
      const notInstalled =
        versionResult.code === 127 ||
        /not found|no such file|command not found|executable file not found/i.test(detail)
      const state: DockerState = notInstalled ? 'not-installed' : 'unavailable'
      return setEnvironment({
        deviceId,
        state,
        dockerAvailable: false,
        composeAvailable: false,
        error: notInstalled ? failureMessage('not-installed', detail) : detail,
        checkedAt
      })
    }

    const dockerVersion = parseDockerVersion(
      outputText(versionResult.stdout, versionResult.stderr)
    )

    const infoResult = await execDocker(deviceId, ['info'], 15_000)
    if (!infoResult.ok) {
      const detail = commandError(infoResult)
      const state = classifyInfoFailure(detail)
      return setEnvironment({
        deviceId,
        state,
        dockerAvailable: false,
        composeAvailable: false,
        dockerVersion,
        error: failureMessage(state, detail),
        checkedAt
      })
    }

    const composeResult = await execDocker(deviceId, ['compose', 'version'], 8_000)
    const composeAvailable = composeResult.ok
    const composeVersion = composeAvailable
      ? parseComposeVersion(outputText(composeResult.stdout, composeResult.stderr))
      : undefined

    return setEnvironment({
      deviceId,
      state: 'available',
      dockerAvailable: true,
      composeAvailable,
      dockerVersion,
      composeVersion,
      composeError: composeAvailable ? undefined : commandError(composeResult),
      checkedAt
    })
  })().catch((error: unknown) => {
    const detail =
      error instanceof Error ? error.message : 'Unable to check Docker availability.'
    return setEnvironment({
      deviceId,
      state: 'unavailable',
      dockerAvailable: false,
      composeAvailable: false,
      error: detail,
      checkedAt: nowIso()
    })
  })

  activeChecks.set(deviceId, check)
  void check.finally(() => {
    if (activeChecks.get(deviceId) === check) activeChecks.delete(deviceId)
  })
  return check
}

function parsePortMappings(ports: string): ContainerPortMapping[] {
  const mappings: ContainerPortMapping[] = []
  const pattern = /(?:(\[[0-9a-fA-F:]+\]|[0-9.]+):)?(\d+)->(\d+)\/(tcp|udp)/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(ports)) !== null) {
    const hostPort = Number.parseInt(match[2], 10)
    const containerPort = Number.parseInt(match[3], 10)
    if (!Number.isInteger(hostPort) || !Number.isInteger(containerPort)) continue
    const hostIp = match[1]?.replace(/^\[|\]$/g, '')
    mappings.push({
      hostIp,
      hostPort,
      containerPort,
      protocol: match[4] === 'udp' ? 'udp' : 'tcp'
    })
  }
  return mappings
}

function parseContainerLine(line: string): ContainerInfo | null {
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }

  const id = typeof raw.ID === 'string' ? raw.ID : ''
  if (!id) return null
  const names = typeof raw.Names === 'string' ? raw.Names : ''
  const name = (names.split(',')[0] ?? id).replace(/^\//, '')
  const ports = typeof raw.Ports === 'string' ? raw.Ports : ''
  const labels = typeof raw.Labels === 'string' ? raw.Labels : ''

  return {
    id,
    name,
    image: typeof raw.Image === 'string' ? raw.Image : '',
    state: typeof raw.State === 'string' ? raw.State : '',
    status: typeof raw.Status === 'string' ? raw.Status : '',
    ports,
    portMappings: parsePortMappings(ports),
    createdAt: typeof raw.CreatedAt === 'string' ? raw.CreatedAt : '',
    command: typeof raw.Command === 'string' ? raw.Command : '',
    managed: labels
      .split(',')
      .map((label) => label.trim())
      .includes('fleet.managed=true')
  }
}

export async function listContainers(deviceId: string): Promise<ContainerListResult> {
  const result = await execDocker(
    deviceId,
    ['ps', '-a', '--no-trunc', '--format', '{{json .}}'],
    15_000
  )
  if (!result.ok) {
    return { ok: false, containers: [], error: commandError(result) }
  }

  const containers: ContainerInfo[] = []
  for (const line of (result.stdout ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const parsed = parseContainerLine(trimmed)
    if (parsed) containers.push(parsed)
  }
  return { ok: true, containers }
}

function validateContainerName(name: string): string | null {
  if (!name) return 'Enter a container name.'
  if (name.length > 128) return 'Container names must be 128 characters or fewer.'
  if (!NAME_PATTERN.test(name)) {
    return 'Container names may only contain letters, digits, underscores, periods and hyphens.'
  }
  return null
}

function validateImage(image: string): string | null {
  if (!image) return 'Enter a Docker image.'
  if (image.length > 255) return 'Docker image references must be 255 characters or fewer.'
  if (!IMAGE_PATTERN.test(image)) return 'Enter a valid Docker image reference.'
  return null
}

function normalizeHostIp(hostIp: string | undefined): { value: string; error?: string } {
  const trimmed = hostIp?.trim() || '127.0.0.1'
  const unbracketed = trimmed.replace(/^\[|\]$/g, '')
  if (net.isIP(unbracketed) === 0) {
    return { value: '', error: `“${trimmed}” is not a valid host IP address.` }
  }
  if (unbracketed.includes(':')) {
    return { value: `[${unbracketed}]` }
  }
  return { value: unbracketed }
}

function validatePorts(ports: ContainerPortMapping[] | undefined):
  | { specs: string[]; error?: undefined }
  | { specs?: undefined; error: string } {
  const specs: string[] = []
  for (const mapping of ports ?? []) {
    if (!Number.isInteger(mapping.hostPort) || mapping.hostPort < 1 || mapping.hostPort > 65535) {
      return { error: `Host port ${String(mapping.hostPort)} must be between 1 and 65535.` }
    }
    if (
      !Number.isInteger(mapping.containerPort) ||
      mapping.containerPort < 1 ||
      mapping.containerPort > 65535
    ) {
      return {
        error: `Container port ${String(mapping.containerPort)} must be between 1 and 65535.`
      }
    }
    const protocol = mapping.protocol === 'udp' ? 'udp' : 'tcp'
    const host = normalizeHostIp(mapping.hostIp)
    if (host.error) return { error: host.error }
    specs.push(
      `${host.value}:${mapping.hostPort}:${mapping.containerPort}/${protocol}`
    )
  }
  return { specs }
}

function validateVolumes(volumes: ContainerVolume[] | undefined):
  | { specs: string[]; error?: undefined }
  | { specs?: undefined; error: string } {
  const specs: string[] = []
  for (const volume of volumes ?? []) {
    const source = volume.source.trim()
    const target = volume.target.trim()
    if (!source) return { error: 'Volume sources cannot be empty.' }
    if (source.includes(':') || source.includes('\0')) {
      return { error: `Volume source “${source}” is not supported.` }
    }
    const named = VOLUME_NAME_PATTERN.test(source)
    const absolutePath = source.startsWith('/') && source.length > 1
    if (!named && !absolutePath) {
      return {
        error: `Volume source “${source}” must be a named volume or an absolute host path.`
      }
    }
    if (!target.startsWith('/') || target.includes(':') || target.includes('\0')) {
      return {
        error: `Volume target “${target}” must be an absolute path inside the container.`
      }
    }
    specs.push(`${source}:${target}${volume.readOnly ? ':ro' : ''}`)
  }
  return { specs }
}

function validateEnv(env: ContainerEnvVar[] | undefined): {
  values: string[]
  error?: string
} {
  const values: string[] = []
  for (const item of env ?? []) {
    const key = item.key.trim()
    if (!ENV_KEY_PATTERN.test(key)) {
      return { values, error: `Environment variable name “${key}” is invalid.` }
    }
    const value = item.value ?? ''
    if (value.includes('\0')) {
      return { values, error: `Environment variable “${key}” contains an unsupported character.` }
    }
    values.push(`${key}=${value}`)
  }
  return { values }
}

export async function createContainer(
  deviceId: string,
  config: ContainerConfig
): Promise<DockerOperationResult> {
  const image = config.image.trim()
  const name = config.name.trim()

  const nameError = validateContainerName(name)
  if (nameError) return { ok: false, error: nameError }
  const imageError = validateImage(image)
  if (imageError) return { ok: false, error: imageError }

  let cpus: number | undefined
  if (config.cpus !== undefined) {
    if (!Number.isFinite(config.cpus) || config.cpus <= 0 || config.cpus > 1024) {
      return { ok: false, error: 'CPU limit must be a number greater than 0 and at most 1024.' }
    }
    cpus = config.cpus
  }

  let memoryMb: number | undefined
  if (config.memoryMb !== undefined) {
    if (
      !Number.isInteger(config.memoryMb) ||
      config.memoryMb < 1 ||
      config.memoryMb > 1_048_576
    ) {
      return { ok: false, error: 'Memory limit must be a whole number of megabytes.' }
    }
    memoryMb = config.memoryMb
  }

  const envResult = validateEnv(config.env)
  if (envResult.error) return { ok: false, error: envResult.error }

  const portsResult = validatePorts(config.ports)
  if (portsResult.error) return { ok: false, error: portsResult.error }

  const volumesResult = validateVolumes(config.volumes)
  if (volumesResult.error) return { ok: false, error: volumesResult.error }

  const restartPolicy =
    config.restartPolicy && RESTART_POLICIES.includes(config.restartPolicy)
      ? config.restartPolicy
      : DEFAULT_RESTART_POLICY

  const args: string[] = [
    'run',
    '-d',
    '--name',
    name,
    '--label',
    'fleet.managed=true',
    '--restart',
    restartPolicy
  ]

  if (cpus !== undefined) args.push('--cpus', String(cpus))
  if (memoryMb !== undefined) args.push('--memory', `${memoryMb}m`)
  for (const envValue of envResult.values) args.push('-e', envValue)
  for (const portSpec of portsResult.specs ?? []) args.push('-p', portSpec)
  for (const volumeSpec of volumesResult.specs ?? []) args.push('-v', volumeSpec)

  args.push(image)

  if (config.command && config.command.length > 0) {
    for (const part of config.command) {
      if (typeof part !== 'string' || part.includes('\0')) {
        return { ok: false, error: 'The container command contains an unsupported value.' }
      }
    }
    args.push(...config.command)
  }

  const result = await execDocker(deviceId, args, 120_000)
  if (!result.ok) {
    return { ok: false, error: commandError(result), output: result.stdout }
  }
  const containerId =
    (result.stdout ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .pop() ?? undefined
  return { ok: true, containerId, output: result.stdout }
}

function validateContainerId(containerId: string): string | null {
  if (!CONTAINER_ID_PATTERN.test(containerId)) {
    return 'The container ID is invalid.'
  }
  return null
}

export async function performContainerAction(
  request: ContainerActionRequest
): Promise<DockerOperationResult> {
  const idError = validateContainerId(request.containerId)
  if (idError) return { ok: false, error: idError }

  let args: string[]
  switch (request.action as ContainerAction) {
    case 'start':
      args = ['start', request.containerId]
      break
    case 'stop':
      args = ['stop', request.containerId]
      break
    case 'restart':
      args = ['restart', request.containerId]
      break
    case 'remove':
      args = request.force
        ? ['rm', '-f', request.containerId]
        : ['rm', request.containerId]
      break
    default:
      return { ok: false, error: 'Unknown container action.' }
  }

  const result = await execDocker(request.deviceId, args, 30_000)
  if (!result.ok) {
    return { ok: false, error: commandError(result), output: result.stdout }
  }
  return { ok: true, output: result.stdout }
}

export async function getContainerLogs(
  deviceId: string,
  containerId: string,
  tail = 200
): Promise<ContainerLogsResult> {
  const idError = validateContainerId(containerId)
  if (idError) return { ok: false, error: idError }
  const safeTail = Number.isFinite(tail)
    ? Math.min(Math.max(Math.floor(tail), 1), 5000)
    : 200

  const result = await execDocker(
    deviceId,
    ['logs', '--tail', String(safeTail), containerId],
    15_000
  )
  const logs = `${result.stdout ?? ''}${result.stderr ?? ''}`
  if (!result.ok) {
    return {
      ok: false,
      logs: logs || undefined,
      error: commandError(result)
    }
  }
  return { ok: true, logs }
}

export async function inspectContainer(
  deviceId: string,
  containerId: string
): Promise<ContainerInspectResult> {
  const idError = validateContainerId(containerId)
  if (idError) return { ok: false, error: idError }
  const result = await execDocker(deviceId, ['inspect', containerId], 15_000)
  if (!result.ok) {
    return { ok: false, error: commandError(result) }
  }
  return { ok: true, json: result.stdout ?? '[]' }
}

function parsePercent(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const parsed = Number.parseFloat(value.replace('%', ''))
  return Number.isFinite(parsed) ? parsed : undefined
}

export async function getContainerStats(
  deviceId: string,
  containerId: string
): Promise<ContainerStats> {
  const idError = validateContainerId(containerId)
  if (idError) return { ok: false, error: idError }

  const result = await execDocker(
    deviceId,
    ['stats', '--no-stream', '--format', '{{json .}}', containerId],
    15_000
  )
  if (!result.ok) {
    return { ok: false, error: commandError(result) }
  }

  const line = (result.stdout ?? '')
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find(Boolean)
  if (!line) return { ok: false, error: 'Docker returned no resource statistics.' }

  try {
    const raw = JSON.parse(line) as Record<string, unknown>
    return {
      ok: true,
      cpuPercent: parsePercent(raw.CPUPerc),
      memoryUsage: typeof raw.MemUsage === 'string' ? raw.MemUsage : undefined,
      memoryPercent: parsePercent(raw.MemPerc),
      networkIO: typeof raw.NetIO === 'string' ? raw.NetIO : undefined,
      blockIO: typeof raw.BlockIO === 'string' ? raw.BlockIO : undefined,
      pids: raw.PIDs !== undefined ? String(raw.PIDs) : undefined
    }
  } catch {
    return { ok: false, error: 'Unable to parse container resource statistics.' }
  }
}
