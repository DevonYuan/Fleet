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
  ContainerPortPublishRequest,
  ContainerPortPublishResult,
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
const NETWORK_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const NETWORK_ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const LABEL_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/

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

export async function execDocker(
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
  const networksRaw = typeof raw.Networks === 'string' ? raw.Networks : ''
  const networks = networksRaw
    .split(',')
    .map((network) => network.trim())
    .filter(Boolean)

  return {
    id,
    name,
    image: typeof raw.Image === 'string' ? raw.Image : '',
    state: typeof raw.State === 'string' ? raw.State : '',
    status: typeof raw.Status === 'string' ? raw.Status : '',
    ports,
    portMappings: parsePortMappings(ports),
    networks,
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
  | {
      specs: string[]
      ephemeral: { containerPort: number; protocol: 'tcp' | 'udp' }[]
      error?: undefined
    }
  | { specs?: undefined; ephemeral?: undefined; error: string } {
  const specs: string[] = []
  const ephemeral: { containerPort: number; protocol: 'tcp' | 'udp' }[] = []
  for (const mapping of ports ?? []) {
    if (!Number.isInteger(mapping.hostPort) || mapping.hostPort < 0 || mapping.hostPort > 65535) {
      return {
        error: `Host port ${String(mapping.hostPort)} must be between 0 (automatic) and 65535.`
      }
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
    if (mapping.hostPort === 0) {
      ephemeral.push({ containerPort: mapping.containerPort, protocol })
      specs.push(`${host.value}::${mapping.containerPort}/${protocol}`)
    } else {
      specs.push(`${host.value}:${mapping.hostPort}:${mapping.containerPort}/${protocol}`)
    }
  }
  return { specs, ephemeral }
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

interface InspectPortBinding {
  HostIp?: string
  HostPort?: string
}

interface InspectMount {
  Type?: string
  Name?: string
  Source?: string
  Destination?: string
  RW?: boolean
}

interface InspectContainer {
  Id?: string
  Name?: string
  Config?: {
    Image?: string
    Env?: string[] | null
    Labels?: Record<string, string> | null
    Cmd?: string[] | null
    ExposedPorts?: Record<string, unknown> | null
    WorkingDir?: string
    User?: string
  } | null
  HostConfig?: {
    RestartPolicy?: { Name?: string } | null
    NanoCpus?: number
    Memory?: number
    PortBindings?: Record<string, InspectPortBinding[] | null> | null
  } | null
  Mounts?: InspectMount[] | null
  NetworkSettings?: {
    Ports?: Record<string, InspectPortBinding[] | null> | null
    Networks?: Record<string, { Aliases?: string[] | null } | null> | null
  } | null
  State?: { Running?: boolean; Status?: string } | null
}

function parseInspectContainer(json: string | undefined): InspectContainer | null {
  try {
    const parsed = JSON.parse(json ?? '[]') as unknown
    if (!Array.isArray(parsed) || parsed.length === 0) return null
    const first = parsed[0]
    if (!first || typeof first !== 'object') return null
    return first as InspectContainer
  } catch {
    return null
  }
}

function parsePortKey(key: string): { port: number; protocol: 'tcp' | 'udp' } | null {
  const slash = key.lastIndexOf('/')
  const portPart = slash === -1 ? key : key.slice(0, slash)
  const protocol = slash === -1 ? 'tcp' : key.slice(slash + 1).toLowerCase()
  if (protocol !== 'tcp' && protocol !== 'udp') return null
  const port = Number.parseInt(portPart, 10)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return { port, protocol }
}

function collectPublishedPorts(inspected: InspectContainer): ContainerPortMapping[] {
  const mappings: ContainerPortMapping[] = []
  const seen = new Set<string>()

  const add = (key: string, binding: InspectPortBinding): void => {
    const parsed = parsePortKey(key)
    if (!parsed) return
    const hostPort = Number.parseInt(binding.HostPort ?? '', 10)
    if (!Number.isInteger(hostPort) || hostPort < 1 || hostPort > 65535) return
    const hostIp = binding.HostIp?.trim() || undefined
    const dedupeKey = `${parsed.protocol}:${hostIp ?? ''}:${hostPort}:${parsed.port}`
    if (seen.has(dedupeKey)) return
    seen.add(dedupeKey)
    const mapping: ContainerPortMapping = {
      hostPort,
      containerPort: parsed.port,
      protocol: parsed.protocol
    }
    if (hostIp) mapping.hostIp = hostIp
    mappings.push(mapping)
  }

  for (const source of [
    inspected.NetworkSettings?.Ports,
    inspected.HostConfig?.PortBindings
  ]) {
    if (!source || typeof source !== 'object') continue
    for (const [key, bindings] of Object.entries(source)) {
      if (!Array.isArray(bindings)) continue
      for (const binding of bindings) {
        if (binding && typeof binding === 'object') add(key, binding)
      }
    }
  }
  return mappings
}

function exposedTcpPorts(inspected: InspectContainer): number[] {
  const exposed = inspected.Config?.ExposedPorts
  if (!exposed || typeof exposed !== 'object') return []
  const ports = new Set<number>()
  for (const key of Object.keys(exposed)) {
    const parsed = parsePortKey(key)
    if (parsed?.protocol === 'tcp') ports.add(parsed.port)
  }
  return [...ports].sort((a, b) => a - b)
}

function portSpecFromMapping(mapping: ContainerPortMapping): string {
  const protocol = mapping.protocol === 'udp' ? 'udp' : 'tcp'
  const hostIp = mapping.hostIp?.trim()
  if (!hostIp) {
    return `${mapping.hostPort}:${mapping.containerPort}/${protocol}`
  }
  const normalized = normalizeHostIp(hostIp)
  const ip = normalized.error ? hostIp : normalized.value
  if (mapping.hostPort <= 0) {
    return `${ip}::${mapping.containerPort}/${protocol}`
  }
  return `${ip}:${mapping.hostPort}:${mapping.containerPort}/${protocol}`
}

function buildInspectRunArgs(
  inspected: InspectContainer,
  portMappings: ContainerPortMapping[]
): { args: string[]; error?: undefined } | { args?: undefined; error: string } {
  const config = inspected.Config
  const name = (inspected.Name ?? '').replace(/^\//, '')
  const nameError = validateContainerName(name)
  if (nameError) return { error: nameError }

  const image = (config?.Image ?? '').trim()
  const imageError = validateImage(image)
  if (imageError) return { error: imageError }

  const policyName = inspected.HostConfig?.RestartPolicy?.Name
  const restartPolicy: ContainerRestartPolicy =
    policyName && RESTART_POLICIES.includes(policyName as ContainerRestartPolicy)
      ? (policyName as ContainerRestartPolicy)
      : 'no'

  const labels = config?.Labels && typeof config.Labels === 'object' ? config.Labels : {}
  const labelEntries = Object.entries(labels).filter(
    ([key, value]) =>
      key.length > 0 &&
      typeof value === 'string' &&
      !key.includes('\0') &&
      !value.includes('\0')
  )
  if (!labelEntries.some(([key, value]) => key === 'fleet.managed' && value === 'true')) {
    labelEntries.push(['fleet.managed', 'true'])
  }

  const args: string[] = ['run', '-d', '--name', name, '--restart', restartPolicy]
  for (const [key, value] of labelEntries) args.push('--label', `${key}=${value}`)

  const nanoCpus = inspected.HostConfig?.NanoCpus
  if (typeof nanoCpus === 'number' && nanoCpus > 0) {
    args.push('--cpus', String(nanoCpus / 1_000_000_000))
  }
  const memory = inspected.HostConfig?.Memory
  if (typeof memory === 'number' && memory > 0) {
    args.push('--memory', `${Math.max(1, Math.round(memory / (1024 * 1024)))}m`)
  }

  for (const envValue of config?.Env ?? []) {
    if (typeof envValue !== 'string' || !envValue.includes('=') || envValue.includes('\0')) {
      continue
    }
    args.push('-e', envValue)
  }

  for (const mapping of portMappings) {
    args.push('-p', portSpecFromMapping(mapping))
  }

  for (const mount of inspected.Mounts ?? []) {
    if (!mount || typeof mount !== 'object') continue
    const destination = typeof mount.Destination === 'string' ? mount.Destination : ''
    if (!destination.startsWith('/') || destination.includes('\0')) continue
    let source: string | undefined
    if (mount.Type === 'volume') {
      source = typeof mount.Name === 'string' ? mount.Name : undefined
    } else if (mount.Type === 'bind') {
      source = typeof mount.Source === 'string' ? mount.Source : undefined
    }
    if (!source || source.includes('\0')) continue
    args.push('-v', `${source}:${destination}${mount.RW === false ? ':ro' : ''}`)
  }

  // Preserve a user-defined network (for example a Swarm overlay network) and
  // its aliases so recreating the container keeps cross-device connectivity.
  const inspectedNetworks = inspected.NetworkSettings?.Networks
  if (inspectedNetworks && typeof inspectedNetworks === 'object') {
    for (const [networkName, endpoint] of Object.entries(inspectedNetworks)) {
      if (
        !networkName ||
        networkName === 'bridge' ||
        networkName === 'host' ||
        networkName === 'none' ||
        !NETWORK_NAME_PATTERN.test(networkName)
      ) {
        continue
      }
      args.push('--network', networkName)
      const aliases = Array.isArray(endpoint?.Aliases) ? endpoint!.Aliases : []
      const added = new Set<string>()
      for (const alias of aliases) {
        if (
          typeof alias !== 'string' ||
          added.has(alias) ||
          !NETWORK_ALIAS_PATTERN.test(alias)
        ) {
          continue
        }
        added.add(alias)
        args.push('--network-alias', alias)
      }
      break
    }
  }

  const user = config?.User?.trim()
  if (user) args.push('--user', user)
  const workdir = config?.WorkingDir?.trim()
  if (workdir) args.push('--workdir', workdir)

  args.push(image)
  if (Array.isArray(config?.Cmd)) {
    for (const part of config.Cmd) {
      if (typeof part !== 'string' || part.includes('\0')) {
        return { error: 'The container command contains an unsupported value.' }
      }
      args.push(part)
    }
  }
  return { args }
}

async function detectImageExposedTcpPort(
  deviceId: string,
  image: string
): Promise<number | undefined> {
  const result = await execDocker(
    deviceId,
    ['image', 'inspect', '--format', '{{json .Config.ExposedPorts}}', image],
    10_000
  )
  if (!result.ok) return undefined
  const line = (result.stdout ?? '').trim()
  if (!line || line === 'null') return undefined
  try {
    const raw = JSON.parse(line) as unknown
    if (!raw || typeof raw !== 'object') return undefined
    const ports: number[] = []
    for (const key of Object.keys(raw as Record<string, unknown>)) {
      const parsed = parsePortKey(key)
      if (parsed?.protocol === 'tcp') ports.push(parsed.port)
    }
    return ports.sort((a, b) => a - b)[0]
  } catch {
    return undefined
  }
}

async function resolvePublishedHostPort(
  deviceId: string,
  containerId: string,
  containerPort: number
): Promise<number | undefined> {
  const result = await execDocker(
    deviceId,
    ['port', containerId, `${containerPort}/tcp`],
    10_000
  )
  if (!result.ok) return undefined
  for (const line of (result.stdout ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const colon = trimmed.lastIndexOf(':')
    if (colon === -1) continue
    const port = Number.parseInt(trimmed.slice(colon + 1), 10)
    if (Number.isInteger(port) && port >= 1 && port <= 65535) return port
  }
  return undefined
}

function validateHealthCheck(healthcheck: ContainerConfig['healthcheck']): {
  values?: {
    command: string
    intervalSeconds: number
    timeoutSeconds: number
    retries: number
    startPeriodSeconds?: number
  }
  error?: string
} {
  if (!healthcheck) return { values: undefined }
  const command = typeof healthcheck.command === 'string' ? healthcheck.command.trim() : ''
  if (!command) return { error: 'Enter a health check command.' }
  if (command.length > 512 || command.includes('\0')) {
    return { error: 'The health check command is invalid.' }
  }
  const interval = healthcheck.intervalSeconds ?? 5
  if (!Number.isInteger(interval) || interval < 1 || interval > 3600) {
    return { error: 'Health check interval must be between 1 and 3600 seconds.' }
  }
  const timeout = healthcheck.timeoutSeconds ?? 3
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 3600) {
    return { error: 'Health check timeout must be between 1 and 3600 seconds.' }
  }
  const retries = healthcheck.retries ?? 5
  if (!Number.isInteger(retries) || retries < 1 || retries > 100) {
    return { error: 'Health check retries must be between 1 and 100.' }
  }
  const startPeriod = healthcheck.startPeriodSeconds
  if (
    startPeriod !== undefined &&
    (!Number.isInteger(startPeriod) || startPeriod < 0 || startPeriod > 3600)
  ) {
    return { error: 'Health check start period must be between 0 and 3600 seconds.' }
  }
  return {
    values: {
      command,
      intervalSeconds: interval,
      timeoutSeconds: timeout,
      retries,
      startPeriodSeconds: startPeriod
    }
  }
}

function validateLabels(
  labels: ContainerConfig['labels']
): { entries: [string, string][]; error?: string } {
  if (!labels) return { entries: [] }
  if (typeof labels !== 'object' || Array.isArray(labels)) {
    return { entries: [], error: 'Container labels are malformed.' }
  }
  const entries: [string, string][] = []
  for (const [key, value] of Object.entries(labels)) {
    if (!LABEL_KEY_PATTERN.test(key) || key.length > 128) {
      return { entries: [], error: `Container label “${key}” is invalid.` }
    }
    const text = String(value)
    if (text.length > 1024 || text.includes('\0')) {
      return { entries: [], error: `Container label “${key}” has an unsupported value.` }
    }
    entries.push([key, text])
  }
  return { entries }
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

  let entrypoint: string | undefined
  if (config.entrypoint !== undefined) {
    const trimmed = config.entrypoint.trim()
    if (!/^\/[A-Za-z0-9._/-]+$/.test(trimmed) || trimmed.includes('..')) {
      return { ok: false, error: 'Container entrypoint must be a valid absolute path.' }
    }
    entrypoint = trimmed
  }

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

  const labelsResult = validateLabels(config.labels)
  if (labelsResult.error) return { ok: false, error: labelsResult.error }
  const healthResult = validateHealthCheck(config.healthcheck)
  if (healthResult.error) return { ok: false, error: healthResult.error }

  let networkName: string | undefined
  let networkAlias: string | undefined
  if (config.network) {
    const candidate = config.network.name?.trim() ?? ''
    if (!NETWORK_NAME_PATTERN.test(candidate)) {
      return { ok: false, error: 'Enter a valid Docker network name.' }
    }
    networkName = candidate
    const aliasCandidate = config.network.alias?.trim()
    if (aliasCandidate) {
      if (!NETWORK_ALIAS_PATTERN.test(aliasCandidate)) {
        return {
          ok: false,
          error:
            'Network aliases may only contain letters, digits, underscores, periods and hyphens (64 characters max).'
        }
      }
      networkAlias = aliasCandidate
    }
  }

  const explicitPortSpecs = portsResult.specs ?? []
  const ephemeralPorts = portsResult.ephemeral ?? []
  let autoContainerPort: number | undefined
  if (explicitPortSpecs.length === 0 && config.publishExposedPort !== false) {
    autoContainerPort = await detectImageExposedTcpPort(deviceId, image)
  }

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
  for (const [labelKey, labelValue] of labelsResult.entries) {
    if (labelKey === 'fleet.managed' && labelValue === 'true') continue
    args.push('--label', `${labelKey}=${labelValue}`)
  }
  if (healthResult.values) {
    args.push('--health-cmd', healthResult.values.command)
    args.push('--health-interval', `${healthResult.values.intervalSeconds}s`)
    args.push('--health-timeout', `${healthResult.values.timeoutSeconds}s`)
    args.push('--health-retries', String(healthResult.values.retries))
    if (healthResult.values.startPeriodSeconds !== undefined) {
      args.push('--health-start-period', `${healthResult.values.startPeriodSeconds}s`)
    }
  }
  for (const envValue of envResult.values) args.push('-e', envValue)
  if (networkName) {
    args.push('--network', networkName)
    if (networkAlias) args.push('--network-alias', networkAlias)
  }
  for (const portSpec of explicitPortSpecs) args.push('-p', portSpec)
  if (autoContainerPort !== undefined) {
    args.push('-p', `127.0.0.1::${autoContainerPort}/tcp`)
  }
  for (const volumeSpec of volumesResult.specs ?? []) args.push('-v', volumeSpec)
  if (entrypoint) args.push('--entrypoint', entrypoint)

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

  let portMapping: ContainerPortMapping | undefined
  const firstEphemeral = ephemeralPorts[0]
  const resolveTarget = autoContainerPort ?? firstEphemeral?.containerPort
  if (resolveTarget !== undefined && containerId) {
    const resolved = await resolvePublishedHostPort(deviceId, containerId, resolveTarget)
    if (resolved !== undefined) {
      portMapping = {
        hostIp: '127.0.0.1',
        hostPort: resolved,
        containerPort: resolveTarget,
        protocol: firstEphemeral?.protocol ?? 'tcp'
      }
    }
  }

  return { ok: true, containerId, output: result.stdout, portMapping }
}

/**
 * Recreates an existing container with an additional loopback-published TCP
 * port while preserving its image, environment, volumes, labels, resource
 * limits and restart policy. Used to make existing containers reachable
 * through a Fleet localhost tunnel.
 */
export async function publishContainerPort(
  request: ContainerPortPublishRequest
): Promise<ContainerPortPublishResult> {
  const idError = validateContainerId(request.containerId)
  if (idError) return { ok: false, error: idError }

  if (
    request.hostPort !== undefined &&
    (!Number.isInteger(request.hostPort) || request.hostPort < 1 || request.hostPort > 65535)
  ) {
    return { ok: false, error: 'Host port must be between 1 and 65535.' }
  }
  if (
    request.containerPort !== undefined &&
    (!Number.isInteger(request.containerPort) ||
      request.containerPort < 1 ||
      request.containerPort > 65535)
  ) {
    return { ok: false, error: 'Container port must be between 1 and 65535.' }
  }

  const inspectResult = await execDocker(
    request.deviceId,
    ['inspect', request.containerId],
    15_000
  )
  if (!inspectResult.ok) {
    return { ok: false, error: commandError(inspectResult) }
  }
  const inspected = parseInspectContainer(inspectResult.stdout)
  if (!inspected?.Config?.Image) {
    return { ok: false, error: 'Unable to inspect the container.' }
  }

  const existingMappings = collectPublishedPorts(inspected)
  const hasTcpMapping = existingMappings.some(
    (mapping) => (mapping.protocol ?? 'tcp') === 'tcp'
  )
  if (hasTcpMapping && request.containerPort === undefined) {
    return { ok: false, error: 'This container already has a published TCP port.' }
  }

  const exposedTcp = exposedTcpPorts(inspected)
  let containerPort = request.containerPort
  if (containerPort === undefined) {
    containerPort = exposedTcp.find(
      (port) =>
        !existingMappings.some(
          (mapping) =>
            mapping.containerPort === port && (mapping.protocol ?? 'tcp') === 'tcp'
        )
    )
    if (containerPort === undefined) {
      if (exposedTcp.length > 0) {
        return { ok: false, error: 'All exposed TCP ports are already published.' }
      }
      return {
        ok: false,
        error:
          'The image does not declare an exposed TCP port. Create a new container with an explicit port mapping instead.'
      }
    }
  } else if (
    existingMappings.some(
      (mapping) =>
        mapping.containerPort === containerPort &&
        (mapping.protocol ?? 'tcp') === 'tcp' &&
        request.hostPort === undefined
    )
  ) {
    return { ok: false, error: `Container port ${containerPort}/tcp is already published.` }
  }

  const hostPort = request.hostPort ?? 0
  if (
    hostPort > 0 &&
    existingMappings.some(
      (mapping) =>
        (mapping.protocol ?? 'tcp') === 'tcp' && mapping.hostPort === hostPort
    )
  ) {
    return { ok: false, error: `Host port ${hostPort} is already published for this container.` }
  }

  const nextMappings = [
    ...existingMappings,
    {
      hostIp: '127.0.0.1',
      hostPort,
      containerPort,
      protocol: 'tcp' as const
    }
  ]

  const newArgsResult = buildInspectRunArgs(inspected, nextMappings)
  if (newArgsResult.error || !newArgsResult.args) {
    return {
      ok: false,
      error: newArgsResult.error ?? 'Unable to build the container configuration.'
    }
  }
  const oldArgsResult = buildInspectRunArgs(inspected, existingMappings)
  const oldArgs = oldArgsResult.args

  const wasRunning =
    inspected.State?.Running === true || inspected.State?.Status === 'running'
  if (wasRunning) {
    const stopResult = await execDocker(
      request.deviceId,
      ['stop', '-t', '10', request.containerId],
      25_000
    )
    if (!stopResult.ok) {
      return { ok: false, error: commandError(stopResult) }
    }
  }

  const removeResult = await execDocker(request.deviceId, ['rm', request.containerId], 15_000)
  if (!removeResult.ok) {
    if (wasRunning) {
      await execDocker(request.deviceId, ['start', request.containerId], 20_000)
    }
    return { ok: false, error: commandError(removeResult) }
  }

  const runResult = await execDocker(request.deviceId, newArgsResult.args, 120_000)
  if (!runResult.ok) {
    const failure = commandError(runResult)
    let rollbackNote = ''
    if (oldArgs) {
      const rollback = await execDocker(request.deviceId, oldArgs, 120_000)
      rollbackNote = rollback.ok
        ? ' The original container configuration was restored without a published port.'
        : ` The original container could not be restored automatically: ${commandError(rollback)}`
    }
    return { ok: false, error: `${failure}${rollbackNote}` }
  }

  const containerId =
    (runResult.stdout ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .pop() ?? undefined

  let resolvedHostPort: number | undefined
  if (hostPort > 0) {
    resolvedHostPort = hostPort
  } else if (containerId) {
    resolvedHostPort = await resolvePublishedHostPort(
      request.deviceId,
      containerId,
      containerPort
    )
  }

  if (!resolvedHostPort) {
    return { ok: true, containerId }
  }

  return {
    ok: true,
    containerId,
    portMapping: {
      hostIp: '127.0.0.1',
      hostPort: resolvedHostPort,
      containerPort,
      protocol: 'tcp'
    }
  }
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
