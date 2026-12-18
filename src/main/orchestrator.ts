import { app } from 'electron'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import net from 'node:net'
import { dirname, join } from 'node:path'
import type {
  ContainerConfig,
  ContainerEnvVar,
  ContainerPortMapping,
  ContainerVolume,
  DeviceConnectionState,
  DockerState,
  PairedDevice,
  Workload,
  WorkloadActionRequest,
  WorkloadContainerStat,
  WorkloadCreateRequest,
  WorkloadCreateResult,
  WorkloadOperationResult,
  WorkloadResourceSummary,
  WorkloadSchedulingCandidate,
  WorkloadSchedulingDecision,
  WorkloadServiceSpec,
  WorkloadServiceState,
  WorkloadServiceView,
  WorkloadSpec,
  WorkloadUpdatedEvent,
  WorkloadView,
  WorkloadsOverviewResult
} from '../shared/types'
import {
  checkDockerEnvironment,
  createContainer,
  execDocker,
  getDockerEnvironment
} from './docker'
import { logActivity } from './activity'
import { getDeviceStatus } from './device-connections'
import { getPairedDeviceById, listPairedDevices } from './paired-devices'
import {
  evaluateDevicePolicies,
  getEffectiveRestartLimit,
  getPolicyConflicts
} from './policies'

const WORKLOAD_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}$/
const SERVICE_NAME_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,39}$/
const IMAGE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const VOLUME_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/
const NETWORK_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const NETWORK_ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const ARCH_PATTERN = /^[A-Za-z0-9_]{1,32}$/
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
const RESTART_POLICIES = new Set(['no', 'on-failure', 'unless-stopped', 'always'])
const SUPPORTED_ARCHES = new Set(['amd64', 'arm64', 'armv7'])

const MAX_SERVICES = 32
const READY_TIMEOUT_MS = 90_000
const RECONCILE_READY_TIMEOUT_MS = 30_000
const READY_POLL_MS = 1000
const RECONCILE_INTERVAL_MS = 15_000
const STATS_TIMEOUT_MS = 12_000
const INSPECT_TIMEOUT_MS = 12_000

type StoredWorkload = Workload

interface WorkloadStore {
  version: 1
  workloads: StoredWorkload[]
}

interface Reservation {
  cpus: number
  memoryMb: number
}

interface DeviceCapacity {
  device: PairedDevice
  connected: boolean
  connectionState: DeviceConnectionState
  dockerAvailable: boolean
  dockerState: DockerState
  architecture?: string
  cores?: number
  totalMemoryMb?: number
  freeMemoryMb?: number
  reservedCpus: number
  reservedMemoryMb: number
  availableCpus?: number
  availableMemoryMb?: number
  policyAllowed: boolean
  policyProhibitionReasons: string[]
  policyReserveNotes: string[]
  preferenceBonus: number
  preferenceNotes: string[]
}

interface RuntimeState {
  exists: boolean
  id?: string
  dockerState?: string
  running?: boolean
  health?: string
  workloadLabel?: string
  serviceLabel?: string
  error?: string
}

interface EnsureOptions {
  mode: 'deploy' | 'start' | 'reconcile'
  resetRestart?: boolean
  waitReadyTimeoutMs?: number
}

interface EnsureResult {
  ok: boolean
  error?: string
  created?: boolean
}

interface DeploymentOutcome {
  ok: boolean
  errors: string[]
  notes: string[]
}

// Store helpers ------------------------------------------------------------

function nowIso(): string {
  return new Date().toISOString()
}

function storePath(): string {
  return join(app.getPath('userData'), 'workloads.json')
}

async function readStore(): Promise<WorkloadStore> {
  try {
    const raw = await fs.readFile(storePath(), 'utf8')
    const parsed = JSON.parse(raw) as Partial<WorkloadStore>
    if (parsed && Array.isArray(parsed.workloads)) {
      return { version: 1, workloads: parsed.workloads }
    }
  } catch {
    // Missing or invalid store: start with no workloads.
  }
  return { version: 1, workloads: [] }
}

async function writeStore(store: WorkloadStore): Promise<void> {
  const path = storePath()
  await fs.mkdir(dirname(path), { recursive: true })
  const tempPath = `${path}.${process.pid}.tmp`
  await fs.writeFile(tempPath, JSON.stringify(store, null, 2), { mode: 0o600 })
  await fs.rename(tempPath, path)
  try {
    await fs.chmod(path, 0o600)
  } catch {
    // Best effort on platforms that do not support chmod.
  }
}

let storeQueue: Promise<void> = Promise.resolve()

function withStoreLock<T>(operation: () => Promise<T>): Promise<T> {
  const run = storeQueue.then(operation, operation)
  storeQueue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

let operationQueue: Promise<void> = Promise.resolve()

function withOperationLock<T>(operation: () => Promise<T>): Promise<T> {
  const run = operationQueue.then(operation, operation)
  operationQueue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

// Change listeners ---------------------------------------------------------

const workloadListeners = new Set<(event: WorkloadUpdatedEvent) => void>()

export function onWorkloadChange(
  listener: (event: WorkloadUpdatedEvent) => void
): () => void {
  workloadListeners.add(listener)
  return () => workloadListeners.delete(listener)
}

function emitWorkloadChange(workload: StoredWorkload | null, workloadId: string): void {
  const event: WorkloadUpdatedEvent = {
    workload: workload ? toWorkloadView(workload) : null,
    workloadId
  }
  for (const listener of workloadListeners) {
    try {
      listener(event)
    } catch {
      // Listeners must not break orchestration.
    }
  }
}

async function saveWorkload(workload: StoredWorkload, emit: boolean): Promise<void> {
  workload.updatedAt = nowIso()
  await withStoreLock(async () => {
    const store = await readStore()
    const index = store.workloads.findIndex((item) => item.id === workload.id)
    if (index === -1) store.workloads.push(workload)
    else store.workloads[index] = workload
    await writeStore(store)
  })
  if (emit) emitWorkloadChange(workload, workload.id)
}

function workloadSignature(workload: StoredWorkload): string {
  return JSON.stringify({
    desiredState: workload.desiredState,
    order: workload.order,
    lastError: workload.lastError,
    services: Object.fromEntries(
      Object.entries(workload.services).map(([name, state]) => [
        name,
        {
          deviceId: state.deviceId,
          containerName: state.containerName,
          containerId: state.containerId,
          state: state.state,
          health: state.health,
          status: state.status,
          lastError: state.lastError,
          restartCount: state.restartCount
        }
      ])
    )
  })
}

function toWorkloadView(workload: StoredWorkload): WorkloadView {
  const services: WorkloadServiceView[] = workload.spec.services.map((service) => {
    const state = workload.services[service.name] ?? {
      containerName: containerNameFor(workload.slug, service.name),
      state: 'pending'
    }
    const view: WorkloadServiceView = {
      ...state,
      name: service.name,
      image: service.image,
      dependsOn: [...(service.dependsOn ?? [])],
      stateful: isStateful(service)
    }
    if (service.network?.name) {
      view.network = service.network.name
      view.networkAlias = service.network.alias?.trim() || service.name
    }
    return view
  })
  const orderIndex = new Map(workload.order.map((name, index) => [name, index]))
  services.sort(
    (a, b) => (orderIndex.get(a.name) ?? Number.MAX_SAFE_INTEGER) - (orderIndex.get(b.name) ?? Number.MAX_SAFE_INTEGER)
  )
  return { ...workload, services }
}

// Validation ---------------------------------------------------------------

function isStateful(service: WorkloadServiceSpec): boolean {
  return service.stateful === true || (service.volumes?.length ?? 0) > 0
}

function slugify(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  return slug || 'workload'
}

function uniqueSlug(name: string, workloads: StoredWorkload[]): string {
  const base = slugify(name)
  const taken = new Set(workloads.map((workload) => workload.slug))
  if (!taken.has(base)) return base
  for (let index = 2; index < 10_000; index += 1) {
    const candidate = `${base}-${index}`
    if (!taken.has(candidate)) return candidate
  }
  return `${base}-${Date.now()}`
}

function containerNameFor(slug: string, serviceName: string): string {
  return `fleet-${slug}-${serviceName}`
}

function normalizeArch(arch?: string): string | undefined {
  const value = arch?.trim().toLowerCase()
  if (!value) return undefined
  if (['x86_64', 'amd64', 'x64'].includes(value)) return 'amd64'
  if (['aarch64', 'arm64', 'armv8', 'armv8l'].includes(value)) return 'arm64'
  if (['armv7l', 'armv7'].includes(value)) return 'armv7'
  return value
}

function formatNumber(value: number): string {
  if (Number.isInteger(value)) return String(value)
  return value.toFixed(2).replace(/\.?0+$/, '')
}

function validateService(raw: WorkloadServiceSpec): {
  service?: WorkloadServiceSpec
  error?: string
} {
  if (!raw || typeof raw !== 'object') {
    return { error: 'Each service must be an object.' }
  }
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  if (!name) return { error: 'Every service needs a name.' }
  if (!SERVICE_NAME_PATTERN.test(name)) {
    return {
      error: `Service name “${name}” must be lowercase and may only contain letters, digits, underscores, periods and hyphens (40 characters max).`
    }
  }
  const image = typeof raw.image === 'string' ? raw.image.trim() : ''
  if (!image) return { error: `Service “${name}” needs a Docker image.` }
  if (image.length > 255 || !IMAGE_PATTERN.test(image)) {
    return { error: `Service “${name}” has an invalid Docker image reference.` }
  }

  const service: WorkloadServiceSpec = { name, image }

  if (raw.cpus !== undefined) {
    if (
      typeof raw.cpus !== 'number' ||
      !Number.isFinite(raw.cpus) ||
      raw.cpus <= 0 ||
      raw.cpus > 1024
    ) {
      return { error: `Service “${name}”: CPU limit must be greater than 0 and at most 1024.` }
    }
    service.cpus = raw.cpus
  }
  if (raw.memoryMb !== undefined) {
    if (
      typeof raw.memoryMb !== 'number' ||
      !Number.isInteger(raw.memoryMb) ||
      raw.memoryMb < 1 ||
      raw.memoryMb > 1_048_576
    ) {
      return { error: `Service “${name}”: memory limit must be a whole number of megabytes.` }
    }
    service.memoryMb = raw.memoryMb
  }

  if (raw.env !== undefined) {
    if (!Array.isArray(raw.env)) return { error: `Service “${name}”: environment variables are malformed.` }
    const env: ContainerEnvVar[] = []
    for (const item of raw.env) {
      const key = typeof item?.key === 'string' ? item.key.trim() : ''
      if (!ENV_KEY_PATTERN.test(key)) {
        return { error: `Service “${name}”: environment variable name “${key}” is invalid.` }
      }
      const value = item.value ?? ''
      if (typeof value !== 'string' || value.includes('\0')) {
        return { error: `Service “${name}”: environment variable “${key}” has an invalid value.` }
      }
      env.push({ key, value })
    }
    if (env.length > 0) service.env = env
  }

  if (raw.ports !== undefined) {
    if (!Array.isArray(raw.ports)) return { error: `Service “${name}”: port mappings are malformed.` }
    const ports: ContainerPortMapping[] = []
    for (const mapping of raw.ports) {
      if (
        !mapping ||
        !Number.isInteger(mapping.hostPort) ||
        !Number.isInteger(mapping.containerPort) ||
        mapping.hostPort < 1 ||
        mapping.hostPort > 65535 ||
        mapping.containerPort < 1 ||
        mapping.containerPort > 65535
      ) {
        return { error: `Service “${name}”: port mappings must use ports between 1 and 65535.` }
      }
      const protocol = mapping.protocol === 'udp' ? 'udp' : 'tcp'
      const next: ContainerPortMapping = {
        hostPort: mapping.hostPort,
        containerPort: mapping.containerPort,
        protocol
      }
      if (mapping.hostIp !== undefined) {
        const hostIp = mapping.hostIp.trim()
        if (hostIp && net.isIP(hostIp.replace(/^\[|\]$/g, '')) === 0) {
          return { error: `Service “${name}”: “${hostIp}” is not a valid host IP address.` }
        }
        if (hostIp) next.hostIp = hostIp
      }
      ports.push(next)
    }
    if (ports.length > 0) service.ports = ports
  }

  if (raw.volumes !== undefined) {
    if (!Array.isArray(raw.volumes)) return { error: `Service “${name}”: volumes are malformed.` }
    const volumes: ContainerVolume[] = []
    for (const volume of raw.volumes) {
      const source = typeof volume?.source === 'string' ? volume.source.trim() : ''
      const target = typeof volume?.target === 'string' ? volume.target.trim() : ''
      const named = VOLUME_NAME_PATTERN.test(source)
      const absolutePath = source.startsWith('/') && source.length > 1
      if (!source || source.includes(':') || source.includes('\0') || (!named && !absolutePath)) {
        return {
          error: `Service “${name}”: volume source “${source}” must be a named volume or an absolute host path.`
        }
      }
      if (!target.startsWith('/') || target.includes(':') || target.includes('\0')) {
        return {
          error: `Service “${name}”: volume target “${target}” must be an absolute path inside the container.`
        }
      }
      const next: ContainerVolume = { source, target }
      if (volume.readOnly) next.readOnly = true
      volumes.push(next)
    }
    if (volumes.length > 0) service.volumes = volumes
  }

  if (raw.command !== undefined) {
    if (!Array.isArray(raw.command) || raw.command.some((part) => typeof part !== 'string' || part.includes('\0'))) {
      return { error: `Service “${name}”: command is invalid.` }
    }
    if (raw.command.length > 0) service.command = [...raw.command]
  }

  if (raw.restartPolicy !== undefined) {
    if (!RESTART_POLICIES.has(raw.restartPolicy)) {
      return { error: `Service “${name}”: unsupported restart policy.` }
    }
    service.restartPolicy = raw.restartPolicy
  }

  if (raw.dependsOn !== undefined) {
    if (!Array.isArray(raw.dependsOn)) return { error: `Service “${name}”: dependsOn is malformed.` }
    const deps: string[] = []
    for (const dependency of raw.dependsOn) {
      const dep = typeof dependency === 'string' ? dependency.trim() : ''
      if (!dep) continue
      if (!SERVICE_NAME_PATTERN.test(dep)) {
        return { error: `Service “${name}”: dependency “${dep}” is not a valid service name.` }
      }
      if (dep === name) {
        return { error: `Service “${name}” cannot depend on itself.` }
      }
      if (!deps.includes(dep)) deps.push(dep)
    }
    if (deps.length > 0) service.dependsOn = deps
  }

  if (raw.healthcheck !== undefined) {
    const hc = raw.healthcheck
    if (!hc || typeof hc !== 'object') return { error: `Service “${name}”: health check is malformed.` }
    const command = typeof hc.command === 'string' ? hc.command.trim() : ''
    if (!command) return { error: `Service “${name}”: enter a health check command or leave it empty.` }
    if (command.length > 512 || command.includes('\0')) {
      return { error: `Service “${name}”: health check command is invalid.` }
    }
    const interval = hc.intervalSeconds ?? 5
    if (!Number.isInteger(interval) || interval < 1 || interval > 3600) {
      return { error: `Service “${name}”: health check interval must be between 1 and 3600 seconds.` }
    }
    const timeout = hc.timeoutSeconds ?? 3
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 3600) {
      return { error: `Service “${name}”: health check timeout must be between 1 and 3600 seconds.` }
    }
    const retries = hc.retries ?? 5
    if (!Number.isInteger(retries) || retries < 1 || retries > 100) {
      return { error: `Service “${name}”: health check retries must be between 1 and 100.` }
    }
    const startPeriod = hc.startPeriodSeconds
    if (
      startPeriod !== undefined &&
      (!Number.isInteger(startPeriod) || startPeriod < 0 || startPeriod > 3600)
    ) {
      return { error: `Service “${name}”: health check start period must be between 0 and 3600 seconds.` }
    }
    service.healthcheck = {
      command,
      intervalSeconds: interval,
      timeoutSeconds: timeout,
      retries
    }
    if (startPeriod !== undefined) service.healthcheck.startPeriodSeconds = startPeriod
  }

  if (raw.network !== undefined) {
    if (!raw.network || typeof raw.network !== 'object') {
      return { error: `Service “${name}”: network attachment is malformed.` }
    }
    const networkName = typeof raw.network.name === 'string' ? raw.network.name.trim() : ''
    if (!networkName) {
      return { error: `Service “${name}”: enter an overlay network name or leave it empty.` }
    }
    if (!NETWORK_NAME_PATTERN.test(networkName)) {
      return { error: `Service “${name}”: “${networkName}” is not a valid network name.` }
    }
    const next: { name: string; alias?: string } = { name: networkName }
    const alias = typeof raw.network.alias === 'string' ? raw.network.alias.trim() : ''
    if (alias) {
      if (!NETWORK_ALIAS_PATTERN.test(alias)) {
        return { error: `Service “${name}”: network alias “${alias}” is invalid.` }
      }
      next.alias = alias
    }
    service.network = next
  }

  if (raw.stateful !== undefined) {
    if (typeof raw.stateful !== 'boolean') {
      return { error: `Service “${name}”: stateful must be true or false.` }
    }
    service.stateful = raw.stateful
  }

  if (raw.placementDeviceId !== undefined) {
    const value = typeof raw.placementDeviceId === 'string' ? raw.placementDeviceId.trim() : ''
    if (value) {
      if (!DEVICE_ID_PATTERN.test(value)) {
        return { error: `Service “${name}”: placement device is invalid.` }
      }
      service.placementDeviceId = value
    }
  }

  if (raw.requiredArch !== undefined) {
    const value = typeof raw.requiredArch === 'string' ? raw.requiredArch.trim() : ''
    if (value) {
      if (!ARCH_PATTERN.test(value)) {
        return { error: `Service “${name}”: architecture requirement is invalid.` }
      }
      const normalized = normalizeArch(value)
      if (!normalized || !SUPPORTED_ARCHES.has(normalized)) {
        return { error: `Service “${name}”: architecture must be amd64, arm64 or armv7.` }
      }
      service.requiredArch = normalized
    }
  }

  return { service }
}

export function validateWorkloadSpec(input: WorkloadSpec): {
  spec?: WorkloadSpec
  order?: string[]
  error?: string
} {
  if (!input || typeof input !== 'object') return { error: 'Invalid workload specification.' }
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!name) return { error: 'Enter a workload name.' }
  if (!WORKLOAD_NAME_PATTERN.test(name)) {
    return {
      error:
        'Workload names must start with a letter or digit and may contain letters, digits, spaces, periods, underscores and hyphens (80 characters max).'
    }
  }
  const rawServices = Array.isArray(input.services) ? input.services : []
  if (rawServices.length === 0) return { error: 'Add at least one service to the workload.' }
  if (rawServices.length > MAX_SERVICES) {
    return { error: `A workload may include at most ${MAX_SERVICES} services.` }
  }
  const services: WorkloadServiceSpec[] = []
  const seen = new Set<string>()
  for (const raw of rawServices) {
    const result = validateService(raw)
    if (result.error || !result.service) {
      return { error: result.error ?? 'Invalid service specification.' }
    }
    if (seen.has(result.service.name)) {
      return { error: `Service name “${result.service.name}” is used more than once.` }
    }
    seen.add(result.service.name)
    services.push(result.service)
  }

  for (const service of services) {
    for (const dependency of service.dependsOn ?? []) {
      if (!seen.has(dependency)) {
        return {
          error: `Service “${service.name}” depends on unknown service “${dependency}”.`
        }
      }
    }
  }

  // Deterministic topological sort (Kahn) in specification order.
  const indegree = new Map<string, number>()
  const dependents = new Map<string, string[]>()
  for (const service of services) {
    indegree.set(service.name, 0)
    dependents.set(service.name, [])
  }
  for (const service of services) {
    for (const dependency of service.dependsOn ?? []) {
      dependents.get(dependency)?.push(service.name)
      indegree.set(service.name, (indegree.get(service.name) ?? 0) + 1)
    }
  }
  const remaining = new Set(services.map((service) => service.name))
  const order: string[] = []
  while (remaining.size > 0) {
    const next = services.find(
      (service) => remaining.has(service.name) && (indegree.get(service.name) ?? 0) === 0
    )
    if (!next) {
      const cycle = services.filter((service) => remaining.has(service.name)).map((service) => service.name)
      return {
        error: `Dependency cycle detected among: ${cycle.join(', ')}. Remove the cycle before deploying.`
      }
    }
    remaining.delete(next.name)
    order.push(next.name)
    for (const dependent of dependents.get(next.name) ?? []) {
      indegree.set(dependent, (indegree.get(dependent) ?? 0) - 1)
    }
  }

  return { spec: { name, services }, order }
}

// Resources & scheduling ---------------------------------------------------

function memoryGbToMb(value?: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  return Math.round(value * 1024)
}

function buildReservations(store: WorkloadStore): Map<string, Reservation> {
  const reservations = new Map<string, Reservation>()
  for (const workload of store.workloads) {
    if (workload.desiredState !== 'running') continue
    for (const service of workload.spec.services) {
      const state = workload.services[service.name]
      if (!state?.deviceId) continue
      if (state.state === 'failed' || state.state === 'missing') continue
      const entry = reservations.get(state.deviceId) ?? { cpus: 0, memoryMb: 0 }
      entry.cpus += service.cpus ?? 0
      entry.memoryMb += service.memoryMb ?? 0
      reservations.set(state.deviceId, entry)
    }
  }
  return reservations
}

async function buildDeviceCapacities(
  reservations: Map<string, Reservation>,
  appliesTo: 'workloads' | 'databases' | 'storage' = 'workloads'
): Promise<DeviceCapacity[]> {
  const devices = await listPairedDevices()
  const results: DeviceCapacity[] = []
  for (const device of devices) {
    const status = getDeviceStatus(device.id)
    const connected = status.state === 'connected'
    let dockerState: DockerState = connected ? 'unknown' : 'offline'
    let dockerAvailable = false
    if (connected) {
      let environment = getDockerEnvironment(device.id)
      if (environment.state === 'unknown') {
        environment = await checkDockerEnvironment(device.id)
      }
      dockerState = environment.state
      dockerAvailable = environment.state === 'available' && environment.dockerAvailable
    }
    const reservation = reservations.get(device.id) ?? { cpus: 0, memoryMb: 0 }
    const policyEvaluation = await evaluateDevicePolicies({
      deviceId: device.id,
      appliesTo
    })
    const reservedCpus = reservation.cpus + policyEvaluation.reservedCpus
    const reservedMemoryMb = reservation.memoryMb + policyEvaluation.reservedMemoryMb
    const cores = typeof device.cores === 'number' && device.cores > 0 ? device.cores : undefined
    const totalMemoryMb = memoryGbToMb(device.totalMemGb)
    const freeMemoryMb = memoryGbToMb(device.freeMemGb)
    const availableCpus = cores !== undefined ? Math.max(0, cores - reservedCpus) : undefined
    const availableMemoryMb =
      totalMemoryMb !== undefined ? Math.max(0, totalMemoryMb - reservedMemoryMb) : undefined
    results.push({
      device,
      connected,
      connectionState: status.state,
      dockerAvailable,
      dockerState,
      architecture: normalizeArch(device.arch),
      cores,
      totalMemoryMb,
      freeMemoryMb,
      reservedCpus,
      reservedMemoryMb,
      availableCpus,
      availableMemoryMb,
      policyAllowed: policyEvaluation.allowed,
      policyProhibitionReasons: policyEvaluation.prohibitionReasons,
      policyReserveNotes: policyEvaluation.reserveNotes,
      preferenceBonus: policyEvaluation.preferenceBonus,
      preferenceNotes: policyEvaluation.preferenceNotes
    })
  }
  results.sort(
    (a, b) => a.device.name.localeCompare(b.device.name) || a.device.id.localeCompare(b.device.id)
  )
  return results
}

export interface ResourcePlacementInput {
  appliesTo: 'databases' | 'storage'
  deviceId?: string
  cpus?: number
  memoryMb?: number
  estimatedStorageGb?: number
  supportedArches?: string[]
}

export interface ResourcePlacementResult {
  ok: boolean
  deviceId?: string
  deviceName?: string
  reason?: string
  error?: string
}

/**
 * Selects a device for a persistent managed resource using the same policy,
 * reservation and capacity data as workload scheduling. Persistent resources
 * are pinned to the selected host, so auto placement prefers hosts with the
 * most unreserved capacity.
 */
export async function selectResourcePlacement(
  input: ResourcePlacementInput
): Promise<ResourcePlacementResult> {
  const policyConflicts = await getPolicyConflicts(input.appliesTo)
  if (policyConflicts.length > 0) {
    return {
      ok: false,
      error: `Policy conflict: ${policyConflicts.map((conflict) => conflict.message).join(' ')}`
    }
  }

  const store = await withStoreLock(async () => readStore())
  const reservations = buildReservations(store)
  const capacities = await buildDeviceCapacities(reservations, input.appliesTo)
  const explicitDeviceId = input.deviceId?.trim() || undefined
  const supportedArches = input.supportedArches?.map((arch) => normalizeArch(arch)).filter(Boolean) as
    | string[]
    | undefined
  const requiredStorageGb = input.estimatedStorageGb
  const eligible: DeviceCapacity[] = []
  const messages: string[] = []
  let explicitFailure: string | undefined

  for (const capacity of capacities) {
    if (explicitDeviceId && capacity.device.id !== explicitDeviceId) continue
    const reasons: string[] = []
    if (!capacity.connected) {
      reasons.push(`Device is ${capacity.connectionState}.`)
    } else if (!capacity.dockerAvailable) {
      const environment = getDockerEnvironment(capacity.device.id)
      reasons.push(environment.error ?? `Docker is not available (${capacity.dockerState}).`)
    }
    const arch = capacity.architecture
    if (!capacity.policyAllowed) {
      const prohibition = capacity.policyProhibitionReasons.join(' ')
      reasons.push(
        explicitDeviceId
          ? `The selected device is prohibited by policy: ${prohibition}`
          : `Prohibited by policy: ${prohibition}`
      )
    }
    if (supportedArches && supportedArches.length > 0) {
      if (!arch) reasons.push('Device architecture is unknown.')
      else if (!supportedArches.includes(arch)) {
        reasons.push(
          `Architecture ${capacity.device.arch ?? arch} is not supported (supported: ${supportedArches.join(', ')}).`
        )
      }
    }
    if (input.cpus !== undefined) {
      if (capacity.cores === undefined || capacity.availableCpus === undefined) {
        reasons.push('CPU capacity is unknown.')
      } else if (capacity.availableCpus + 1e-9 < input.cpus) {
        const notes = capacity.policyReserveNotes.length > 0
          ? ` ${capacity.policyReserveNotes.join(' ')}`
          : ''
        reasons.push(
          `Only ${formatNumber(capacity.availableCpus)} CPU is unreserved; the request needs ${input.cpus}.${notes}`
        )
      }
    }
    if (input.memoryMb !== undefined) {
      if (capacity.totalMemoryMb === undefined || capacity.availableMemoryMb === undefined) {
        reasons.push('Memory capacity is unknown.')
      } else if (capacity.availableMemoryMb < input.memoryMb) {
        const notes = capacity.policyReserveNotes.length > 0
          ? ` ${capacity.policyReserveNotes.join(' ')}`
          : ''
        reasons.push(
          `Only ${capacity.availableMemoryMb} MB of memory is unreserved; the request needs ${input.memoryMb} MB.${notes}`
        )
      }
    }
    if (requiredStorageGb !== undefined) {
      if (typeof capacity.device.freeDiskGb !== 'number' || !Number.isFinite(capacity.device.freeDiskGb)) {
        reasons.push('Free disk space is unknown.')
      } else if (capacity.device.freeDiskGb < requiredStorageGb) {
        reasons.push(
          `Only ${capacity.device.freeDiskGb} GB of disk is free; the resource needs about ${requiredStorageGb} GB.`
        )
      }
    }

    if (reasons.length === 0) {
      eligible.push(capacity)
    } else if (explicitDeviceId) {
      explicitFailure =
        reasons.find((reason) => reason.startsWith('The selected device is prohibited by policy:')) ??
        reasons.join(' ')
    } else {
      messages.push(`${capacity.device.name}: ${reasons.join(' ')}`)
    }
  }

  if (explicitDeviceId && !capacities.some((capacity) => capacity.device.id === explicitDeviceId)) {
    return { ok: false, deviceId: explicitDeviceId, error: 'The selected device is no longer paired.' }
  }
  if (explicitDeviceId && eligible.length === 0) {
    return {
      ok: false,
      deviceId: explicitDeviceId,
      error: explicitFailure ?? 'The selected device is not eligible for this resource.'
    }
  }
  if (eligible.length === 0) {
    return {
      ok: false,
      error: `No eligible device can host the resource. ${messages.join(' ')}`.trim()
    }
  }

  const sorted = [...eligible].sort((a, b) => {
    const scoreDiff = totalRankScore(b) - totalRankScore(a)
    if (Math.abs(scoreDiff) > 1e-9) return scoreDiff
    return a.device.name.localeCompare(b.device.name) || a.device.id.localeCompare(b.device.id)
  })
  const chosen = explicitDeviceId
    ? sorted.find((capacity) => capacity.device.id === explicitDeviceId) ?? sorted[0]
    : sorted[0]
  const preferenceNote =
    chosen.preferenceNotes.length > 0 ? ` ${chosen.preferenceNotes.join(' ')}` : ''
  const reason = explicitDeviceId
    ? `Selected device ${chosen.device.name}.${preferenceNote}`
    : `Selected ${chosen.device.name} with the most unreserved capacity (score ${totalRankScore(
        chosen
      ).toFixed(2)}).${preferenceNote}`
  return { ok: true, deviceId: chosen.device.id, deviceName: chosen.device.name, reason }
}

function totalRankScore(capacity: DeviceCapacity): number {
  return Number((capacityScore(capacity) + capacity.preferenceBonus).toFixed(4))
}

function capacityScore(capacity: DeviceCapacity): number {
  const cpuRatio =
    capacity.cores && capacity.cores > 0 && capacity.availableCpus !== undefined
      ? capacity.availableCpus / capacity.cores
      : 0
  const memRatio =
    capacity.totalMemoryMb &&
    capacity.totalMemoryMb > 0 &&
    capacity.availableMemoryMb !== undefined
      ? capacity.availableMemoryMb / capacity.totalMemoryMb
      : 0
  return Number((cpuRatio * 0.4 + memRatio * 0.6).toFixed(4))
}

async function scheduleService(
  service: WorkloadServiceSpec,
  existing: WorkloadServiceState | undefined,
  reservations: Map<string, Reservation>
): Promise<{
  ok: boolean
  deviceId?: string
  deviceName?: string
  decision: WorkloadSchedulingDecision
  error?: string
}> {
  const decidedAt = nowIso()
  const stateful = isStateful(service)
  const pinnedExisting = stateful && existing?.deviceId ? existing.deviceId : undefined
  const requestedPlacement = service.placementDeviceId?.trim() || undefined

  const policyConflicts = await getPolicyConflicts('workloads')
  if (policyConflicts.length > 0) {
    const error = `Policy conflict: ${policyConflicts
      .map((conflict) => conflict.message)
      .join(' ')}`
    return { ok: false, decision: { reason: error, candidates: [], decidedAt }, error }
  }

  if (pinnedExisting && requestedPlacement && requestedPlacement !== pinnedExisting) {
    const error = `Stateful service “${service.name}” is pinned to its current host and cannot be moved to another device.`
    return { ok: false, decision: { reason: error, candidates: [], decidedAt }, error }
  }

  const restrictedDeviceId = pinnedExisting ?? requestedPlacement
  const capacities = await buildDeviceCapacities(reservations)
  const requiredArch = normalizeArch(service.requiredArch)
  const requiresSwarm = Boolean(service.network?.name)

  if (restrictedDeviceId && !capacities.some((capacity) => capacity.device.id === restrictedDeviceId)) {
    const error = pinnedExisting
      ? `Stateful service “${service.name}” is pinned to a device that is no longer paired.`
      : `The selected placement device for “${service.name}” is no longer paired.`
    return { ok: false, decision: { reason: error, candidates: [], decidedAt }, error }
  }

  const swarmStates = new Map<string, string | undefined>()
  if (requiresSwarm) {
    await Promise.all(
      capacities.map(async (capacity) => {
        if (!capacity.connected || !capacity.dockerAvailable) return
        if (restrictedDeviceId && capacity.device.id !== restrictedDeviceId) return
        const result = await execDocker(
          capacity.device.id,
          ['info', '--format', '{{.Swarm.LocalNodeState}}'],
          10_000
        )
        if (result.ok && result.code === 0) {
          swarmStates.set(capacity.device.id, (result.stdout ?? '').trim().toLowerCase())
        }
      })
    )
  }

  const candidates: WorkloadSchedulingCandidate[] = []
  const eligible: DeviceCapacity[] = []

  for (const capacity of capacities) {
    const deviceName = capacity.device.name
    let eligibleCandidate = true
    let reason = ''
    let rankScore: number | undefined

    if (restrictedDeviceId && capacity.device.id !== restrictedDeviceId) {
      eligibleCandidate = false
      reason = pinnedExisting
        ? `Pinned to ${existing?.deviceName ?? pinnedExisting}.`
        : 'Not the selected placement device.'
    } else if (!capacity.connected) {
      eligibleCandidate = false
      reason = `Device is ${capacity.connectionState}.`
    } else if (!capacity.dockerAvailable) {
      eligibleCandidate = false
      reason = `Docker is not available (${capacity.dockerState}).`
    } else if (requiredArch) {
      if (!capacity.architecture) {
        eligibleCandidate = false
        reason = 'Device architecture is unknown.'
      } else if (capacity.architecture !== requiredArch) {
        eligibleCandidate = false
        reason = `Architecture ${capacity.device.arch ?? capacity.architecture} does not match required ${requiredArch}.`
      }
    }

    if (eligibleCandidate && !capacity.policyAllowed) {
      eligibleCandidate = false
      reason = `Prohibited by policy: ${capacity.policyProhibitionReasons.join(' ')}`
    }

    if (eligibleCandidate && service.cpus !== undefined) {
      if (capacity.cores === undefined || capacity.availableCpus === undefined) {
        eligibleCandidate = false
        reason = 'CPU capacity is unknown.'
      } else if (capacity.availableCpus + 1e-9 < service.cpus) {
        eligibleCandidate = false
        reason = `Only ${formatNumber(capacity.availableCpus)} CPUs are unreserved; ${
          service.name
        } needs ${service.cpus}.${
          capacity.policyReserveNotes.length > 0
            ? ` ${capacity.policyReserveNotes.join(' ')}`
            : ''
        }`
      }
    }
    if (eligibleCandidate && service.memoryMb !== undefined) {
      if (capacity.totalMemoryMb === undefined || capacity.availableMemoryMb === undefined) {
        eligibleCandidate = false
        reason = 'Memory capacity is unknown.'
      } else if (capacity.availableMemoryMb < service.memoryMb) {
        eligibleCandidate = false
        reason = `Only ${capacity.availableMemoryMb} MB of memory is unreserved; ${
          service.name
        } needs ${service.memoryMb} MB.${
          capacity.policyReserveNotes.length > 0
            ? ` ${capacity.policyReserveNotes.join(' ')}`
            : ''
        }`
      }
    }
    if (eligibleCandidate && requiresSwarm) {
      const swarmState = swarmStates.get(capacity.device.id)
      if (swarmState !== 'active') {
        eligibleCandidate = false
        reason = `Not part of a Docker Swarm (required for overlay network “${service.network?.name}”).`
      }
    }
    if (
      eligibleCandidate &&
      typeof capacity.device.freeDiskGb === 'number' &&
      capacity.device.freeDiskGb <= 0
    ) {
      eligibleCandidate = false
      reason = 'No free disk space.'
    }

    if (eligibleCandidate) {
      rankScore = totalRankScore(capacity)
      const cpuText =
        capacity.cores !== undefined && capacity.availableCpus !== undefined
          ? `${formatNumber(capacity.availableCpus)}/${capacity.cores} CPUs`
          : 'CPU unknown'
      const memText =
        capacity.totalMemoryMb !== undefined && capacity.availableMemoryMb !== undefined
          ? `${capacity.availableMemoryMb}/${capacity.totalMemoryMb} MB memory`
          : 'memory unknown'
      const diskText =
        typeof capacity.device.freeDiskGb === 'number'
          ? `${capacity.device.freeDiskGb} GB disk free`
          : 'disk unknown'
      const policyNotes = [...capacity.policyReserveNotes, ...capacity.preferenceNotes]
      reason = `Eligible — ${cpuText} unreserved, ${memText} unreserved, ${diskText}.${
        policyNotes.length > 0 ? ` ${policyNotes.join(' ')}` : ''
      }`
      eligible.push(capacity)
    }

    const candidate: WorkloadSchedulingCandidate = {
      deviceId: capacity.device.id,
      deviceName,
      eligible: eligibleCandidate,
      reason,
      arch: capacity.device.arch,
      cores: capacity.cores,
      totalMemoryMb: capacity.totalMemoryMb,
      freeDiskGb: capacity.device.freeDiskGb,
      availableCpus: capacity.availableCpus,
      availableMemoryMb: capacity.availableMemoryMb,
      reservedCpus: capacity.reservedCpus,
      reservedMemoryMb: capacity.reservedMemoryMb
    }
    if (rankScore !== undefined) candidate.rankScore = rankScore
    candidates.push(candidate)
  }

  if (eligible.length === 0) {
    const restrictedCandidate = restrictedDeviceId
      ? candidates.find((candidate) => candidate.deviceId === restrictedDeviceId)
      : undefined
    const detailed = candidates
      .map((candidate) => `${candidate.deviceName}: ${candidate.reason}`)
      .join(' ')
    const error = restrictedDeviceId
      ? restrictedCandidate?.reason ?? `The placement device for “${service.name}” is not eligible.`
      : `No eligible device can host “${service.name}”. ${detailed}`
    return { ok: false, decision: { reason: error, candidates, decidedAt }, error }
  }

  let chosen: DeviceCapacity
  let reason: string
  if (requestedPlacement) {
    chosen = eligible.find((capacity) => capacity.device.id === requestedPlacement) ?? eligible[0]
    reason = `User-selected placement on ${chosen.device.name}.`
  } else if (pinnedExisting) {
    chosen = eligible.find((capacity) => capacity.device.id === pinnedExisting) ?? eligible[0]
    reason = `Stateful service pinned to ${chosen.device.name}.`
  } else {
    const sorted = [...eligible].sort((a, b) => {
      const scoreDiff = totalRankScore(b) - totalRankScore(a)
      if (Math.abs(scoreDiff) > 1e-9) return scoreDiff
      return a.device.name.localeCompare(b.device.name) || a.device.id.localeCompare(b.device.id)
    })
    chosen = sorted[0]
    const cpuSummary =
      chosen.cores !== undefined && chosen.availableCpus !== undefined
        ? `${formatNumber(chosen.availableCpus)}/${chosen.cores} CPUs`
        : 'CPU unknown'
    const memSummary =
      chosen.totalMemoryMb !== undefined && chosen.availableMemoryMb !== undefined
        ? `${chosen.availableMemoryMb}/${chosen.totalMemoryMb} MB memory`
        : 'memory unknown'
    const preferenceNote =
      chosen.preferenceNotes.length > 0 ? ` ${chosen.preferenceNotes.join(' ')}` : ''
    reason = `Selected ${chosen.device.name} with the most unreserved capacity (score ${totalRankScore(
      chosen
    ).toFixed(2)}: ${cpuSummary}, ${memSummary} unreserved).${preferenceNote}`
  }

  const decision: WorkloadSchedulingDecision = {
    deviceId: chosen.device.id,
    deviceName: chosen.device.name,
    reason,
    candidates: candidates.map((candidate) =>
      candidate.deviceId === chosen.device.id
        ? { ...candidate, reason: `${candidate.reason} Chosen.` }
        : candidate
    ),
    decidedAt
  }

  return { ok: true, deviceId: chosen.device.id, deviceName: chosen.device.name, decision }
}

// Container runtime helpers ------------------------------------------------

function commandError(result: {
  error?: string
  stderr?: string
  stdout?: string
  code?: number | null
}, fallback: string): string {
  const detail = [result.stderr?.trim(), result.error?.trim(), result.stdout?.trim()]
    .filter(Boolean)
    .join('\n')
  return detail || fallback
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function inspectRuntime(deviceId: string, containerName: string): Promise<RuntimeState> {
  // Use `index` for Health because Docker's inspect State map omits the key
  // entirely for containers without a health check.
  const format =
    '{{.Id}}|{{.State.Status}}|{{with index .State "Health"}}{{.Status}}{{end}}|{{index .Config.Labels "fleet.workload"}}|{{index .Config.Labels "fleet.service"}}'
  const result = await execDocker(
    deviceId,
    ['inspect', '--format', format, containerName],
    INSPECT_TIMEOUT_MS
  )
  if (!result.ok) {
    const detail = commandError(result, 'Unable to inspect the container.')
    if (/no such (object|container)|not found/i.test(detail)) return { exists: false }
    return { exists: false, error: detail }
  }
  const line =
    (result.stdout ?? '')
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter(Boolean)
      .pop() ?? ''
  const [id, status, health, workloadLabel, serviceLabel] = line.split('|')
  const dockerState = (status ?? '').trim().toLowerCase()
  return {
    exists: true,
    id: id?.trim(),
    dockerState,
    running: dockerState === 'running' || dockerState === 'restarting',
    health: health?.trim() || undefined,
    workloadLabel: workloadLabel?.trim() || undefined,
    serviceLabel: serviceLabel?.trim() || undefined
  }
}

async function waitForContainerReady(
  deviceId: string,
  containerName: string,
  service: WorkloadServiceSpec,
  timeoutMs: number
): Promise<{
  ok: boolean
  error?: string
  status?: string
  health?: string
  containerId?: string
}> {
  const deadline = Date.now() + timeoutMs
  let last: RuntimeState | undefined
  while (Date.now() < deadline) {
    const runtime = await inspectRuntime(deviceId, containerName)
    last = runtime
    if (runtime.error) return { ok: false, error: runtime.error }
    if (!runtime.exists) {
      return { ok: false, error: `Container “${containerName}” disappeared while starting.` }
    }
    if (runtime.dockerState === 'exited' || runtime.dockerState === 'dead') {
      return {
        ok: false,
        error: `Container “${containerName}” stopped before becoming ready (${runtime.dockerState}).`,
        status: runtime.dockerState,
        health: runtime.health,
        containerId: runtime.id
      }
    }
    if (runtime.running) {
      if (runtime.health === 'unhealthy') {
        return {
          ok: false,
          error: `Health check failed for “${service.name}”.`,
          status: runtime.dockerState,
          health: runtime.health,
          containerId: runtime.id
        }
      }
      const health = runtime.health
      const healthy =
        health === 'healthy' ||
        health === 'none' ||
        (!health && !service.healthcheck)
      if (healthy) {
        return {
          ok: true,
          status: runtime.dockerState,
          health: health === 'none' ? undefined : health,
          containerId: runtime.id
        }
      }
    }
    await delay(READY_POLL_MS)
  }
  return {
    ok: false,
    error: `Timed out waiting for “${service.name}” to become ready${
      service.healthcheck ? ' (health check)' : ''
    }.`,
    status: last?.dockerState,
    health: last?.health,
    containerId: last?.id
  }
}

async function createServiceContainer(
  deviceId: string,
  workload: StoredWorkload,
  service: WorkloadServiceSpec
): Promise<ReturnType<typeof createContainer>> {
  const containerName = containerNameFor(workload.slug, service.name)
  const config: ContainerConfig = {
    image: service.image,
    name: containerName,
    restartPolicy: service.restartPolicy ?? 'unless-stopped',
    publishExposedPort: false,
    labels: {
      'fleet.workload': workload.id,
      'fleet.workload.name': workload.slug,
      'fleet.service': service.name
    }
  }
  if (service.cpus !== undefined) config.cpus = service.cpus
  if (service.memoryMb !== undefined) config.memoryMb = service.memoryMb
  if (service.env?.length) config.env = service.env
  if (service.ports?.length) config.ports = service.ports
  if (service.volumes?.length) config.volumes = service.volumes
  if (service.command?.length) config.command = service.command
  if (service.network?.name) {
    config.network = {
      name: service.network.name,
      alias: service.network.alias?.trim() || service.name
    }
  }
  if (service.healthcheck) config.healthcheck = service.healthcheck
  return createContainer(deviceId, config)
}

async function ensureServiceContainer(
  workload: StoredWorkload,
  service: WorkloadServiceSpec,
  state: WorkloadServiceState,
  deviceId: string,
  options: EnsureOptions
): Promise<EnsureResult> {
  const containerName = state.containerName || containerNameFor(workload.slug, service.name)
  state.containerName = containerName
  state.updatedAt = nowIso()
  const resetRestart = options.resetRestart === true
  if (resetRestart) {
    state.restartCount = 0
    state.lastRestartAt = undefined
  }

  const runtime = await inspectRuntime(deviceId, containerName)
  if (runtime.error) {
    state.state = 'offline'
    state.status = runtime.error
    state.lastError = runtime.error
    return { ok: false, error: runtime.error }
  }

  let created = false
  let needsUnhealthyRestart = false

  if (runtime.exists) {
    if (runtime.workloadLabel !== workload.id || runtime.serviceLabel !== service.name) {
      const error = `Container “${containerName}” already exists on ${
        state.deviceName ?? deviceId
      } and is not managed by this workload.`
      state.state = 'failed'
      state.status = 'name conflict'
      state.lastError = error
      state.updatedAt = nowIso()
      return { ok: false, error }
    }
    state.containerId = runtime.id
    if (runtime.running) {
      if (runtime.health === 'unhealthy') {
        needsUnhealthyRestart = true
      } else if (
        runtime.health === 'healthy' ||
        runtime.health === 'none' ||
        (!runtime.health && !service.healthcheck)
      ) {
        state.state = 'running'
        state.health = runtime.health === 'none' ? undefined : runtime.health
        state.status = state.health ? `running (${state.health})` : 'running'
        state.lastError = undefined
        state.updatedAt = nowIso()
        return { ok: true }
      } else {
        state.state = 'starting'
        state.status = 'starting'
        state.health = runtime.health
      }
    }

    if (!runtime.running || needsUnhealthyRestart) {
      const restartLimit = await getEffectiveRestartLimit(deviceId)
      const restartWindowMs = restartLimit.windowMinutes * 60_000
      const withinWindow = state.lastRestartAt
        ? Date.now() - Date.parse(state.lastRestartAt) < restartWindowMs
        : false
      const restartCount = state.restartCount ?? 0
      if (!resetRestart) {
        const blocked =
          restartLimit.maxRestarts === 0 ||
          (restartCount >= restartLimit.maxRestarts && withinWindow)
        if (blocked) {
          const policyNote =
            restartLimit.policyNames.length > 0
              ? ` Policy: ${restartLimit.policyNames
                  .map((name) => `“${name}”`)
                  .join(', ')}.`
              : ''
          const error = `Restart limit reached for “${service.name}” (${restartLimit.maxRestarts} attempt${
            restartLimit.maxRestarts === 1 ? '' : 's'
          } within ${restartLimit.windowMinutes} minute${
            restartLimit.windowMinutes === 1 ? '' : 's'
          }).${policyNote} Use Start or Reconcile manually.`
          state.state = 'failed'
          state.health = runtime.health
          state.status = runtime.dockerState
          state.lastError = error
          state.updatedAt = nowIso()
          return { ok: false, error }
        }
        state.restartCount = withinWindow ? restartCount + 1 : 1
        state.lastRestartAt = nowIso()
      }

      if (needsUnhealthyRestart) {
        const restartResult = await execDocker(deviceId, ['restart', containerName], 40_000)
        if (!restartResult.ok) {
          const error = commandError(
            restartResult,
            `Docker could not restart “${containerName}”.`
          )
          state.state = 'failed'
          state.lastError = error
          state.updatedAt = nowIso()
          return { ok: false, error }
        }
      } else if (runtime.dockerState === 'paused') {
        const unpauseResult = await execDocker(deviceId, ['unpause', containerName], 20_000)
        if (!unpauseResult.ok) {
          const error = commandError(
            unpauseResult,
            `Docker could not resume “${containerName}”.`
          )
          state.state = 'failed'
          state.lastError = error
          state.updatedAt = nowIso()
          return { ok: false, error }
        }
      } else {
        const startResult = await execDocker(deviceId, ['start', containerName], 30_000)
        if (!startResult.ok) {
          const error = commandError(startResult, `Docker could not start “${containerName}”.`)
          state.state = 'failed'
          state.lastError = error
          state.updatedAt = nowIso()
          return { ok: false, error }
        }
      }
      state.state = 'starting'
      state.status = 'starting'
      state.updatedAt = nowIso()
    }
  } else {
    const createResult = await createServiceContainer(deviceId, workload, service)
    if (!createResult.ok) {
      const error = createResult.error ?? `Docker could not create “${containerName}”.`
      state.state = 'failed'
      state.status = 'create failed'
      state.lastError = error
      state.updatedAt = nowIso()
      return { ok: false, error }
    }
    created = true
    state.containerId = createResult.containerId
    state.state = 'starting'
    state.status = 'created'
    state.health = undefined
    state.lastError = undefined
    state.updatedAt = nowIso()
  }

  const ready = await waitForContainerReady(
    deviceId,
    containerName,
    service,
    options.waitReadyTimeoutMs ?? READY_TIMEOUT_MS
  )
  if (!ready.ok) {
    state.containerId = ready.containerId ?? state.containerId
    state.health = ready.health
    state.status = ready.status ?? 'failed'
    state.state = ready.status === 'exited' || ready.status === 'dead' ? 'exited' : 'failed'
    state.lastError = ready.error ?? 'Service did not become ready.'
    state.updatedAt = nowIso()
    if (created && !isStateful(service)) {
      // Remove a failed stateless container so retries cannot create duplicates.
      await execDocker(deviceId, ['rm', '-f', containerName], 15_000).catch(() => undefined)
      state.containerId = undefined
    }
    return { ok: false, error: state.lastError }
  }

  state.state = 'running'
  state.status = ready.status
    ? ready.health
      ? `${ready.status} (${ready.health})`
      : ready.status
    : 'running'
  state.health = ready.health
  state.containerId = ready.containerId ?? state.containerId
  state.lastError = undefined
  state.updatedAt = nowIso()
  return { ok: true, created }
}

// Deployment & lifecycle ---------------------------------------------------

async function runDeployment(
  workload: StoredWorkload,
  mode: 'deploy' | 'start'
): Promise<DeploymentOutcome> {
  const errors: string[] = []
  const notes: string[] = []
  const ready = new Set<string>()

  for (const serviceName of workload.order) {
    const service = workload.spec.services.find((item) => item.name === serviceName)
    if (!service) continue
    let state = workload.services[serviceName]
    if (!state) {
      state = {
        containerName: containerNameFor(workload.slug, serviceName),
        state: 'pending',
        stateful: isStateful(service)
      }
      workload.services[serviceName] = state
    }
    state.containerName = containerNameFor(workload.slug, serviceName)
    state.stateful = isStateful(service)
    state.pinned = Boolean(service.placementDeviceId) || isStateful(service)
    state.updatedAt = nowIso()

    const missingDeps = (service.dependsOn ?? []).filter((dep) => !ready.has(dep))
    if (missingDeps.length > 0) {
      const error = `Skipped “${serviceName}”: dependency ${missingDeps
        .map((dep) => `“${dep}”`)
        .join(', ')} is not ready.`
      state.state = 'pending'
      state.status = 'waiting for dependencies'
      state.lastError = error
      errors.push(error)
      await saveWorkload(workload, false)
      continue
    }

    let deviceId = state.deviceId
    if (!deviceId) {
      const store = await readStore()
      const schedule = await scheduleService(service, state, buildReservations(store))
      if (!schedule.ok || !schedule.deviceId) {
        const error = `Could not place “${serviceName}”: ${schedule.error ?? 'no eligible device.'}`
        state.state = 'failed'
        state.status = 'not scheduled'
        state.lastError = error
        state.decision = schedule.decision
        errors.push(error)
        await saveWorkload(workload, false)
        continue
      }
      deviceId = schedule.deviceId
      state.deviceId = deviceId
      state.deviceName = schedule.deviceName
      state.decision = schedule.decision
      state.state = 'pending'
      state.lastError = undefined
      state.updatedAt = nowIso()
      await saveWorkload(workload, false)
    } else if (getDeviceStatus(deviceId).state !== 'connected') {
      const device = await getPairedDeviceById(deviceId)
      const error = `“${serviceName}” is assigned to ${
        device?.name ?? deviceId
      }, which is not connected.`
      state.state = 'offline'
      state.status = 'device offline'
      state.lastError = error
      errors.push(error)
      await saveWorkload(workload, false)
      continue
    }

    const ensure = await ensureServiceContainer(workload, service, state, deviceId, {
      mode,
      resetRestart: true
    })
    if (!ensure.ok) {
      const error = `“${serviceName}” failed on ${
        state.deviceName ?? deviceId
      }: ${ensure.error ?? 'unknown error'}`
      errors.push(error)
      if (!isStateful(service)) {
        state.deviceId = undefined
        state.deviceName = undefined
        state.containerId = undefined
      }
      state.state = 'failed'
      await saveWorkload(workload, false)
      continue
    }

    ready.add(serviceName)
    notes.push(
      `${serviceName}: running on ${state.deviceName ?? deviceId}${
        state.decision ? ` — ${state.decision.reason}` : ''
      }`
    )
    await saveWorkload(workload, false)
  }

  workload.lastReconciledAt = nowIso()
  workload.lastError = errors.length > 0 ? errors.join(' ') : undefined
  await saveWorkload(workload, false)
  return { ok: errors.length === 0, errors, notes }
}

async function reconcileWorkloadInternal(
  workload: StoredWorkload,
  resetRestarts: boolean,
  emit: boolean
): Promise<void> {
  const beforeSignature = workloadSignature(workload)
  const errors: string[] = []
  const ready = new Set<string>()

  if (resetRestarts) {
    for (const state of Object.values(workload.services)) {
      state.restartCount = 0
      state.lastRestartAt = undefined
    }
  }

  for (const serviceName of workload.order) {
    const service = workload.spec.services.find((item) => item.name === serviceName)
    if (!service) continue
    let state = workload.services[serviceName]
    if (!state) {
      state = {
        containerName: containerNameFor(workload.slug, serviceName),
        state: 'pending',
        stateful: isStateful(service)
      }
      workload.services[serviceName] = state
    }
    state.containerName = containerNameFor(workload.slug, serviceName)
    state.stateful = isStateful(service)
    state.pinned = Boolean(service.placementDeviceId) || isStateful(service)
    state.updatedAt = nowIso()

    if (workload.desiredState !== 'running') continue

    const missingDeps = (service.dependsOn ?? []).filter((dep) => !ready.has(dep))
    const markWaitingForDependencies = (preserveState?: string): void => {
      const depError = `Waiting for dependency ${missingDeps
        .map((dep) => `“${dep}”`)
        .join(', ')} to become ready.`
      state!.state = preserveState ?? 'pending'
      state!.status = 'waiting for dependencies'
      state!.lastError = depError
    }

    if (!state.deviceId) {
      if (missingDeps.length > 0) {
        markWaitingForDependencies()
        await saveWorkload(workload, false)
        continue
      }
      const store = await readStore()
      const schedule = await scheduleService(service, state, buildReservations(store))
      if (!schedule.ok || !schedule.deviceId) {
        state.state = 'failed'
        state.status = 'not scheduled'
        state.lastError = schedule.error ?? 'No eligible device.'
        state.decision = schedule.decision
        errors.push(`${serviceName}: ${state.lastError}`)
        await saveWorkload(workload, false)
        continue
      }
      state.deviceId = schedule.deviceId
      state.deviceName = schedule.deviceName
      state.decision = schedule.decision
      state.state = 'pending'
      state.lastError = undefined
      await saveWorkload(workload, false)

      const ensure = await ensureServiceContainer(workload, service, state, schedule.deviceId, {
        mode: 'reconcile',
        resetRestart: resetRestarts,
        waitReadyTimeoutMs: RECONCILE_READY_TIMEOUT_MS
      })
      if (ensure.ok) {
        ready.add(serviceName)
      } else {
        errors.push(`${serviceName}: ${state.lastError ?? ensure.error ?? 'failed'}`)
        if (!isStateful(service)) {
          state.deviceId = undefined
          state.deviceName = undefined
          state.containerId = undefined
        }
        state.state = state.state === 'exited' ? 'exited' : 'failed'
      }
      await saveWorkload(workload, false)
      continue
    }

    const deviceId = state.deviceId
    if (getDeviceStatus(deviceId).state !== 'connected') {
      const device = await getPairedDeviceById(deviceId)
      state.state = 'offline'
      state.status = 'device offline'
      state.health = undefined
      state.lastError = `Device ${device?.name ?? deviceId} is not connected.`
      await saveWorkload(workload, false)
      continue
    }

    const runtime = await inspectRuntime(deviceId, state.containerName)
    if (runtime.error) {
      state.state = 'offline'
      state.status = runtime.error
      state.lastError = runtime.error
      await saveWorkload(workload, false)
      continue
    }

    if (!runtime.exists) {
      if (isStateful(service)) {
        state.state = 'missing'
        state.status = 'container missing'
        state.health = undefined
        state.containerId = undefined
        state.lastError =
          'Stateful service container is missing; automatic failover is disabled. Use Reconcile to recreate it on its pinned device.'
        await saveWorkload(workload, false)
        continue
      }
      if (missingDeps.length > 0) {
        markWaitingForDependencies('missing')
        await saveWorkload(workload, false)
        continue
      }
      state.state = 'missing'
      state.status = 'container missing'
      state.health = undefined
      state.containerId = undefined
      state.lastError = undefined
      await saveWorkload(workload, false)

      let targetDeviceId = deviceId
      if (!service.placementDeviceId) {
        const store = await readStore()
        const schedule = await scheduleService(service, state, buildReservations(store))
        if (!schedule.ok || !schedule.deviceId) {
          state.state = 'failed'
          state.status = 'not scheduled'
          state.lastError = schedule.error ?? 'No eligible device.'
          state.decision = schedule.decision
          state.deviceId = undefined
          state.deviceName = undefined
          errors.push(`${serviceName}: ${state.lastError}`)
          await saveWorkload(workload, false)
          continue
        }
        targetDeviceId = schedule.deviceId
        state.deviceId = targetDeviceId
        state.deviceName = schedule.deviceName
        state.decision = schedule.decision
      } else {
        state.deviceName = (await getPairedDeviceById(targetDeviceId))?.name ?? state.deviceName
      }
      state.state = 'pending'
      state.lastError = undefined
      await saveWorkload(workload, false)

      const ensure = await ensureServiceContainer(workload, service, state, targetDeviceId, {
        mode: 'reconcile',
        resetRestart: resetRestarts,
        waitReadyTimeoutMs: RECONCILE_READY_TIMEOUT_MS
      })
      if (ensure.ok) {
        ready.add(serviceName)
      } else {
        errors.push(`${serviceName}: ${state.lastError ?? ensure.error ?? 'failed'}`)
        if (!isStateful(service)) {
          state.deviceId = undefined
          state.deviceName = undefined
          state.containerId = undefined
        }
        state.state = state.state === 'exited' ? 'exited' : 'failed'
      }
      await saveWorkload(workload, false)
      continue
    }

    if (runtime.workloadLabel !== workload.id || runtime.serviceLabel !== service.name) {
      state.state = 'failed'
      state.status = 'label conflict'
      state.containerId = runtime.id
      state.lastError = `Container “${state.containerName}” exists but is not managed by this workload.`
      errors.push(`${serviceName}: ${state.lastError}`)
      await saveWorkload(workload, false)
      continue
    }

    state.containerId = runtime.id
    const readyNow =
      runtime.running === true &&
      runtime.health !== 'unhealthy' &&
      (runtime.health === 'healthy' ||
        runtime.health === 'none' ||
        (!runtime.health && !service.healthcheck))

    if (readyNow) {
      state.state = 'running'
      state.health = runtime.health === 'none' ? undefined : runtime.health
      state.status = state.health ? `running (${state.health})` : 'running'
      state.lastError = undefined
      if (state.lastRestartAt) {
        const restartLimit = await getEffectiveRestartLimit(deviceId)
        if (
          Date.now() - Date.parse(state.lastRestartAt) >=
          restartLimit.windowMinutes * 60_000
        ) {
          state.restartCount = 0
          state.lastRestartAt = undefined
        }
      }
      ready.add(serviceName)
      await saveWorkload(workload, false)
      continue
    }

    if (missingDeps.length > 0) {
      markWaitingForDependencies(runtime.running ? 'starting' : runtime.dockerState ?? 'exited')
      state.health = runtime.health
      await saveWorkload(workload, false)
      continue
    }

    const ensure = await ensureServiceContainer(workload, service, state, deviceId, {
      mode: 'reconcile',
      resetRestart: resetRestarts,
      waitReadyTimeoutMs: RECONCILE_READY_TIMEOUT_MS
    })
    if (ensure.ok) {
      ready.add(serviceName)
    } else {
      errors.push(`${serviceName}: ${state.lastError ?? ensure.error ?? 'failed'}`)
    }
    await saveWorkload(workload, false)
  }

  workload.lastReconciledAt = nowIso()
  workload.lastError = errors.length > 0 ? errors.join(' ') : undefined
  const changed = beforeSignature !== workloadSignature(workload)
  await saveWorkload(workload, false)
  if (emit && changed) emitWorkloadChange(workload, workload.id)
}

let reconcileInFlight: Promise<void> | null = null

export function reconcileAllWorkloads(): Promise<void> {
  if (reconcileInFlight) return reconcileInFlight
  reconcileInFlight = (async () => {
    try {
      await withOperationLock(async () => {
        const store = await readStore()
        for (const workload of store.workloads) {
          if (workload.desiredState !== 'running') continue
          try {
            await reconcileWorkloadInternal(workload, false, true)
          } catch {
            // Individual workload reconciliation failures must not block others.
          }
        }
      })
    } finally {
      reconcileInFlight = null
    }
  })()
  return reconcileInFlight
}

export function startWorkloadReconciler(intervalMs = RECONCILE_INTERVAL_MS): () => void {
  let stopped = false
  let timer: NodeJS.Timeout | null = null

  const schedule = (delayMs: number): void => {
    if (stopped) return
    timer = setTimeout(() => {
      timer = null
      void tick()
    }, delayMs)
  }
  const tick = async (): Promise<void> => {
    if (stopped) return
    try {
      await reconcileAllWorkloads()
    } catch {
      // Reconciler loop must keep running.
    }
    schedule(intervalMs)
  }

  schedule(1000)
  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
    timer = null
  }
}

// Public API ---------------------------------------------------------------

export async function getWorkloadsOverview(): Promise<WorkloadsOverviewResult> {
  try {
    const store = await readStore()
    const reservations = buildReservations(store)
    const capacities = await buildDeviceCapacities(reservations)

    const resources: WorkloadResourceSummary[] = await Promise.all(
      capacities.map(async (capacity) => {
        const containers: WorkloadContainerStat[] = []
        if (capacity.connected && capacity.dockerAvailable) {
          const statsResult = await execDocker(
            capacity.device.id,
            ['stats', '--no-stream', '--format', '{{json .}}'],
            STATS_TIMEOUT_MS
          )
          if (statsResult.ok && statsResult.code === 0) {
            for (const line of (statsResult.stdout ?? '').split(/\r?\n/)) {
              const trimmed = line.trim()
              if (!trimmed) continue
              try {
                const raw = JSON.parse(trimmed) as Record<string, unknown>
                const name = typeof raw.Name === 'string' ? raw.Name : ''
                if (!name) continue
                const stat: WorkloadContainerStat = { name }
                if (typeof raw.CPUPerc === 'string') {
                  const cpu = Number.parseFloat(raw.CPUPerc.replace('%', ''))
                  if (Number.isFinite(cpu)) stat.cpuPercent = cpu
                }
                if (typeof raw.MemUsage === 'string') stat.memoryUsage = raw.MemUsage
                if (typeof raw.MemPerc === 'string') {
                  const mem = Number.parseFloat(raw.MemPerc.replace('%', ''))
                  if (Number.isFinite(mem)) stat.memoryPercent = mem
                }
                if (raw.PIDs !== undefined) stat.pids = String(raw.PIDs)
                containers.push(stat)
              } catch {
                // Skip malformed stats lines.
              }
            }
          }
        }
        return {
          deviceId: capacity.device.id,
          name: capacity.device.name,
          address: capacity.device.address,
          connected: capacity.connected,
          connectionState: capacity.connectionState,
          os: capacity.device.os,
          platform: capacity.device.platform,
          arch: capacity.device.arch,
          architecture: capacity.architecture,
          cores: capacity.cores,
          totalMemoryMb: capacity.totalMemoryMb,
          freeMemoryMb: capacity.freeMemoryMb,
          freeDiskGb: capacity.device.freeDiskGb,
          totalDiskGb: capacity.device.totalDiskGb,
          dockerAvailable: capacity.dockerAvailable,
          dockerState: capacity.dockerState,
          reservedCpus: capacity.reservedCpus,
          reservedMemoryMb: capacity.reservedMemoryMb,
          availableCpus: capacity.availableCpus,
          availableMemoryMb: capacity.availableMemoryMb,
          runningContainers: containers.length,
          containers
        }
      })
    )

    const workloads = [...store.workloads]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(toWorkloadView)
    return {
      ok: true,
      overview: { workloads, resources, reconciledAt: nowIso() }
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Unable to load workloads.'
    }
  }
}

export async function getWorkloadServiceForDiagnosis(
  workloadId: string,
  serviceName: string
): Promise<{
  workload: WorkloadView
  service: WorkloadServiceView
  spec: WorkloadServiceSpec
} | null> {
  const store = await readStore()
  const workload = store.workloads.find((item) => item.id === workloadId)
  if (!workload) return null
  const spec = workload.spec.services.find((item) => item.name === serviceName)
  if (!spec) return null
  const view = toWorkloadView(workload)
  const service = view.services.find((item) => item.name === serviceName)
  if (!service) return null
  return { workload: view, service, spec }
}

export function createWorkload(request: WorkloadCreateRequest): Promise<WorkloadCreateResult> {
  return withOperationLock(async () => {
    const validation = validateWorkloadSpec(request?.spec)
    if (validation.error || !validation.spec || !validation.order) {
      return { ok: false, error: validation.error ?? 'Invalid workload specification.' }
    }
    const spec = validation.spec
    const order = validation.order

    const store = await readStore()
    if (
      store.workloads.some(
        (workload) => workload.name.toLowerCase() === spec.name.toLowerCase()
      )
    ) {
      return { ok: false, error: `A workload named “${spec.name}” already exists.` }
    }
    const slug = uniqueSlug(spec.name, store.workloads)
    const now = nowIso()
    const services: Record<string, WorkloadServiceState> = {}
    for (const service of spec.services) {
      services[service.name] = {
        containerName: containerNameFor(slug, service.name),
        state: 'pending',
        stateful: isStateful(service),
        pinned: Boolean(service.placementDeviceId) || isStateful(service)
      }
    }
    const workload: StoredWorkload = {
      id: randomUUID(),
      name: spec.name,
      slug,
      createdAt: now,
      updatedAt: now,
      desiredState: 'running',
      spec,
      order,
      services
    }
    await saveWorkload(workload, false)

    const deployment = await runDeployment(workload, 'deploy')
    workload.lastReconciledAt = nowIso()
    workload.lastError = deployment.errors.length > 0 ? deployment.errors.join(' ') : undefined
    if (!deployment.ok) {
      const failureText = deployment.errors.join(' ')
      if (/policy/i.test(failureText)) {
        await logActivity({
          category: 'policy',
          level: 'warning',
          title: 'Workload deployment blocked by policy',
          detail: failureText,
          related: { workloadId: workload.id, workload: workload.name }
        })
      }
      const hasDeployedResource = Object.values(workload.services).some(
        (state) => Boolean(state.deviceId || state.containerId)
      )
      if (!hasDeployedResource) {
        // Nothing was placed or created; discard the failed record so no stuck
        // workload remains and no reservation is held.
        await withStoreLock(async () => {
          const latest = await readStore()
          latest.workloads = latest.workloads.filter((item) => item.id !== workload.id)
          await writeStore(latest)
        })
        emitWorkloadChange(null, workload.id)
        return { ok: false, output: deployment.errors.join('\n'), error: deployment.errors.join(' ') }
      }
    }
    await saveWorkload(workload, true)
    const view = toWorkloadView(workload)
    const output = [...deployment.notes, ...deployment.errors].join('\n')
    if (!deployment.ok) {
      return {
        ok: false,
        workload: view,
        output,
        error: deployment.errors.join(' ')
      }
    }
    return { ok: true, workload: view, output }
  })
}

export function performWorkloadAction(
  request: WorkloadActionRequest
): Promise<WorkloadOperationResult> {
  return withOperationLock(async () => {
    const workloadId = request?.workloadId?.trim() ?? ''
    if (!workloadId) return { ok: false, error: 'Select a workload.' }
    if (!['start', 'stop', 'reconcile', 'remove'].includes(request.action)) {
      return { ok: false, error: 'Unsupported workload action.' }
    }
    const store = await readStore()
    const workload = store.workloads.find((item) => item.id === workloadId)
    if (!workload) return { ok: false, error: 'The workload was not found.' }

    if (request.action === 'start') {
      workload.desiredState = 'running'
      for (const state of Object.values(workload.services)) {
        state.restartCount = 0
        state.lastRestartAt = undefined
        state.lastError = undefined
      }
      await saveWorkload(workload, false)
      const deployment = await runDeployment(workload, 'start')
      workload.lastReconciledAt = nowIso()
      workload.lastError = deployment.errors.length > 0 ? deployment.errors.join(' ') : undefined
      await saveWorkload(workload, true)
      const output = [...deployment.notes, ...deployment.errors].join('\n')
      if (!deployment.ok) {
        return {
          ok: false,
          workload: toWorkloadView(workload),
          output,
          error: deployment.errors.join(' ')
        }
      }
      return { ok: true, workload: toWorkloadView(workload), output }
    }

    if (request.action === 'stop') {
      workload.desiredState = 'stopped'
      const errors: string[] = []
      const notes: string[] = []
      for (const serviceName of [...workload.order].reverse()) {
        const service = workload.spec.services.find((item) => item.name === serviceName)
        const state = workload.services[serviceName]
        if (!service || !state) continue
        state.containerName = containerNameFor(workload.slug, serviceName)
        state.updatedAt = nowIso()
        if (!state.deviceId) {
          state.state = 'stopped'
          state.status = 'stopped'
          state.health = undefined
          state.lastError = undefined
          await saveWorkload(workload, false)
          continue
        }
        const device = await getPairedDeviceById(state.deviceId)
        if (getDeviceStatus(state.deviceId).state !== 'connected') {
          state.state = 'offline'
          state.status = 'device offline'
          state.updatedAt = nowIso()
          errors.push(`${serviceName}: ${device?.name ?? state.deviceId} is not connected.`)
          await saveWorkload(workload, false)
          continue
        }
        const runtime = await inspectRuntime(state.deviceId, state.containerName)
        if (runtime.error) {
          state.lastError = runtime.error
          errors.push(`${serviceName}: ${runtime.error}`)
          await saveWorkload(workload, false)
          continue
        }
        if (!runtime.exists) {
          state.state = 'stopped'
          state.status = 'stopped'
          state.health = undefined
          state.containerId = undefined
          state.lastError = undefined
          await saveWorkload(workload, false)
          continue
        }
        if (runtime.workloadLabel !== workload.id || runtime.serviceLabel !== service.name) {
          errors.push(
            `${serviceName}: container “${state.containerName}” is not managed by this workload.`
          )
          await saveWorkload(workload, false)
          continue
        }
        if (runtime.running) {
          const stopResult = await execDocker(
            state.deviceId,
            ['stop', '-t', '10', state.containerName],
            30_000
          )
          if (!stopResult.ok) {
            const detail = commandError(stopResult, 'Docker could not stop the container.')
            state.lastError = detail
            errors.push(`${serviceName}: ${detail}`)
            await saveWorkload(workload, false)
            continue
          }
          notes.push(`${serviceName} stopped on ${device?.name ?? state.deviceId}`)
        }
        state.state = 'stopped'
        state.status = 'stopped'
        state.health = undefined
        state.containerId = runtime.id
        state.lastError = undefined
        await saveWorkload(workload, false)
      }
      workload.lastError = errors.length > 0 ? errors.join(' ') : undefined
      await saveWorkload(workload, true)
      const output = notes.join('\n')
      if (errors.length > 0) {
        return {
          ok: false,
          workload: toWorkloadView(workload),
          output,
          error: errors.join(' ')
        }
      }
      return { ok: true, workload: toWorkloadView(workload), output }
    }

    if (request.action === 'reconcile') {
      if (workload.desiredState !== 'running') {
        return {
          ok: false,
          workload: toWorkloadView(workload),
          error: 'Start the workload before reconciling it.'
        }
      }
      // A manual reconcile is an explicit repair pass: it may recreate a
      // missing stateful container on its pinned host, while automatic
      // reconciliation never moves or recreates stateful services.
      const deployment = await runDeployment(workload, 'start')
      workload.lastReconciledAt = nowIso()
      workload.lastError = deployment.errors.length > 0 ? deployment.errors.join(' ') : undefined
      await saveWorkload(workload, true)
      const output = [...deployment.notes, ...deployment.errors].join('\n')
      if (!deployment.ok) {
        return {
          ok: false,
          workload: toWorkloadView(workload),
          output,
          error: deployment.errors.join(' ')
        }
      }
      return { ok: true, workload: toWorkloadView(workload), output }
    }

    // remove
    if (request.confirmed !== true) {
      return {
        ok: false,
        workload: toWorkloadView(workload),
        error: 'Removing a workload deletes its containers and requires explicit approval.'
      }
    }
    for (const service of workload.spec.services) {
      const state = workload.services[service.name]
      if (!state?.deviceId) continue
      if (getDeviceStatus(state.deviceId).state !== 'connected') {
        const device = await getPairedDeviceById(state.deviceId)
        return {
          ok: false,
          workload: toWorkloadView(workload),
          error: `Cannot remove the workload while ${device?.name ?? state.deviceId} is offline.`
        }
      }
    }

    const removed: string[] = []
    const errors: string[] = []
    for (const serviceName of [...workload.order].reverse()) {
      const service = workload.spec.services.find((item) => item.name === serviceName)
      const state = workload.services[serviceName]
      if (!service || !state?.deviceId) continue
      const device = await getPairedDeviceById(state.deviceId)
      const runtime = await inspectRuntime(state.deviceId, state.containerName)
      if (runtime.error) {
        errors.push(`${serviceName}: ${runtime.error}`)
        continue
      }
      if (!runtime.exists) continue
      if (runtime.workloadLabel !== workload.id || runtime.serviceLabel !== serviceName) continue
      const removeResult = await execDocker(
        state.deviceId,
        ['rm', '-f', state.containerName],
        30_000
      )
      if (!removeResult.ok) {
        errors.push(
          `${serviceName}: ${commandError(removeResult, 'Docker could not remove the container.')}`
        )
        continue
      }
      removed.push(`${serviceName} (${device?.name ?? state.deviceId})`)
    }

    if (errors.length > 0) {
      workload.lastError = `Some containers could not be removed: ${errors.join(' ')}`
      await saveWorkload(workload, true)
      return { ok: false, workload: toWorkloadView(workload), error: workload.lastError }
    }

    await withStoreLock(async () => {
      const latest = await readStore()
      latest.workloads = latest.workloads.filter((item) => item.id !== workload.id)
      await writeStore(latest)
    })
    emitWorkloadChange(null, workload.id)
    return {
      ok: true,
      removedId: workload.id,
      output: removed.length > 0 ? `Removed containers: ${removed.join(', ')}` : undefined
    }
  })
}
