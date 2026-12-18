import { app, safeStorage } from 'electron'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import http from 'node:http'
import { dirname, join } from 'node:path'
import type {
  ContainerConfig,
  ContainerEnvVar,
  ContainerVolume,
  ManagedResourceKind,
  ManagedResourceView,
  PostgresSqlRequest,
  PostgresSqlResult,
  ResourceActionRequest,
  ResourceCreateDatabaseRequest,
  ResourceCreateResult,
  ResourceCreateStorageRequest,
  ResourceOperationResult,
  ResourcesOverviewResult,
  S3BucketInfo,
  S3CreateBucketRequest,
  S3DeleteBucketRequest,
  S3DeleteObjectRequest,
  S3GetObjectRequest,
  S3GetObjectResult,
  S3ListBucketsResult,
  S3ListObjectsRequest,
  S3ListObjectsResult,
  S3ObjectInfo,
  S3OperationResult,
  S3PutObjectRequest,
  S3SaveObjectResult
} from '../shared/types'
import {
  checkDockerEnvironment,
  createContainer,
  execDocker,
  getDockerEnvironment
} from './docker'
import { getDeviceStatus } from './device-connections'
import { getPairedDeviceById } from './paired-devices'
import { checkResourcePolicies } from './policies'
import { logActivity } from './activity'
import { openTunnel } from './ssh-tunnels'

const RESOURCE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/
const NETWORK_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const NETWORK_ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const BUCKET_NAME_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/
const POSTGRES_IMAGE = 'postgres:16-alpine'
const MINIO_IMAGE = 'bitnamilegacy/minio:latest'
const S3_REGION = 'us-east-1'
const POSTGRES_DATA_PATH = '/var/lib/postgresql/data'
const MINIO_DATA_PATH = '/bitnami/minio/data'
const POSTGRES_USERNAME = 'fleet'
const READY_TIMEOUT_MS = 120_000
const READY_POLL_MS = 1000
const S3_TIMEOUT_MS = 20_000
const MAX_S3_RESPONSE_BYTES = 20 * 1024 * 1024
const MAX_OBJECT_BYTES = 10 * 1024 * 1024
const MAX_SQL_BYTES = 50_000
const MAX_KEY_LENGTH = 1024

interface StoredResource {
  id: string
  name: string
  slug: string
  kind: ManagedResourceKind
  deviceId: string
  deviceName: string
  containerName: string
  volumeName: string
  image: string
  cpus?: number
  memoryMb?: number
  networkName?: string
  networkAlias?: string
  hostPort?: number
  consolePort?: number
  createdAt: string
  updatedAt: string
  lastError?: string
  encryptedCredentials?: string
  postgres?: { username: string; database: string }
}

interface ResourceStore {
  version: 1
  resources: StoredResource[]
}

interface ResourceCredentials {
  password?: string
  accessKey?: string
  secretKey?: string
}

interface ContainerStatus {
  state: string
  health?: string
  status?: string
  error?: string
}

function nowIso(): string {
  return new Date().toISOString()
}

function storePath(): string {
  return join(app.getPath('userData'), 'resources.json')
}

async function readStore(): Promise<ResourceStore> {
  try {
    const raw = await fs.readFile(storePath(), 'utf8')
    const parsed = JSON.parse(raw) as Partial<ResourceStore>
    if (parsed && Array.isArray(parsed.resources)) {
      return { version: 1, resources: parsed.resources }
    }
  } catch {
    // Missing or invalid store: start with no resources.
  }
  return { version: 1, resources: [] }
}

async function writeStore(store: ResourceStore): Promise<void> {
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

function withResourceLock<T>(operation: () => Promise<T>): Promise<T> {
  const run = operationQueue.then(operation, operation)
  operationQueue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

function encryptCredentials(credentials: ResourceCredentials): string | undefined {
  try {
    if (!safeStorage.isEncryptionAvailable()) return undefined
    return safeStorage.encryptString(JSON.stringify(credentials)).toString('base64')
  } catch {
    return undefined
  }
}

function decryptCredentials(resource: StoredResource): ResourceCredentials | null {
  if (!resource.encryptedCredentials) return null
  try {
    if (!safeStorage.isEncryptionAvailable()) return null
    const parsed = JSON.parse(
      safeStorage.decryptString(Buffer.from(resource.encryptedCredentials, 'base64'))
    ) as ResourceCredentials
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function slugify(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  return slug || 'resource'
}

function uniqueSlug(name: string, resources: StoredResource[]): string {
  const base = slugify(name)
  const taken = new Set(resources.map((resource) => resource.slug))
  if (!taken.has(base)) return base
  for (let index = 2; index < 10_000; index += 1) {
    const candidate = `${base}-${index}`
    if (!taken.has(candidate)) return candidate
  }
  return `${base}-${Date.now()}`
}

function containerNameFor(kind: ManagedResourceKind, slug: string): string {
  return `fleet-${kind === 'postgres' ? 'db' : 's3'}-${slug}`
}

function volumeNameFor(kind: ManagedResourceKind, slug: string): string {
  return `fleet-${kind === 'postgres' ? 'db' : 's3'}-${slug}-data`
}

function offlineMessage(deviceId: string): string {
  const status = getDeviceStatus(deviceId)
  if (status.state === 'connecting') return 'The device is still connecting. Try again in a moment.'
  if (status.retryAt) return 'The device is offline and Fleet is retrying the connection.'
  return 'The device is not connected. Reconnect it in the Devices view and try again.'
}

async function ensureDeviceDocker(deviceId: string): Promise<string | undefined> {
  const status = getDeviceStatus(deviceId)
  if (status.state !== 'connected') return offlineMessage(deviceId)
  let environment = getDockerEnvironment(deviceId)
  if (environment.state === 'unknown') environment = await checkDockerEnvironment(deviceId)
  if (environment.state !== 'available' || !environment.dockerAvailable) {
    return environment.error ?? 'Docker is not available on this device.'
  }
  return undefined
}

function validateCommonRequest(request: {
  name?: string
  deviceId?: string
  networkName?: string
  networkAlias?: string
  cpus?: number
  memoryMb?: number
}): {
  name?: string
  deviceId?: string
  networkName?: string
  networkAlias?: string
  cpus?: number
  memoryMb?: number
  error?: string
} {
  const name = typeof request.name === 'string' ? request.name.trim() : ''
  if (!name) return { error: 'Enter a resource name.' }
  if (!RESOURCE_NAME_PATTERN.test(name)) {
    return {
      error:
        'Resource names must start with a letter or digit and may contain letters, digits, spaces, periods, underscores and hyphens (64 characters max).'
    }
  }
  const deviceId = typeof request.deviceId === 'string' ? request.deviceId.trim() : ''
  if (!deviceId) return { error: 'Select a device for the resource.' }

  let networkName: string | undefined
  let networkAlias: string | undefined
  if (typeof request.networkName === 'string' && request.networkName.trim()) {
    networkName = request.networkName.trim()
    if (!NETWORK_NAME_PATTERN.test(networkName)) {
      return { error: `“${networkName}” is not a valid overlay network name.` }
    }
  }
  if (typeof request.networkAlias === 'string' && request.networkAlias.trim()) {
    if (!networkName) {
      return { error: 'Select an overlay network before setting a network alias.' }
    }
    networkAlias = request.networkAlias.trim()
    if (!NETWORK_ALIAS_PATTERN.test(networkAlias)) {
      return { error: `Network alias “${networkAlias}” is invalid.` }
    }
  }

  let cpus: number | undefined
  if (request.cpus !== undefined) {
    if (
      typeof request.cpus !== 'number' ||
      !Number.isFinite(request.cpus) ||
      request.cpus <= 0 ||
      request.cpus > 1024
    ) {
      return { error: 'CPU limit must be greater than 0 and at most 1024.' }
    }
    cpus = request.cpus
  }
  let memoryMb: number | undefined
  if (request.memoryMb !== undefined) {
    if (
      typeof request.memoryMb !== 'number' ||
      !Number.isInteger(request.memoryMb) ||
      request.memoryMb < 1 ||
      request.memoryMb > 1_048_576
    ) {
      return { error: 'Memory limit must be a whole number of megabytes.' }
    }
    memoryMb = request.memoryMb
  }

  return { name, deviceId, networkName, networkAlias, cpus, memoryMb }
}

function validateBucketName(raw: string): { bucket?: string; error?: string } {
  const bucket = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (!bucket) return { error: 'Enter a bucket name.' }
  if (bucket.length < 3 || bucket.length > 63) {
    return { error: 'Bucket names must be between 3 and 63 characters.' }
  }
  if (!BUCKET_NAME_PATTERN.test(bucket) || bucket.includes('..') || bucket.includes('.-') || bucket.includes('-.')) {
    return {
      error:
        'Bucket names may contain lowercase letters, digits, periods and hyphens, and must start and end with a letter or digit.'
    }
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(bucket)) {
    return { error: 'Bucket names cannot look like an IP address.' }
  }
  return { bucket }
}

function validateObjectKey(raw: string): { key?: string; error?: string } {
  const key = typeof raw === 'string' ? raw.replace(/^\/+/, '').trim() : ''
  if (!key) return { error: 'Enter an object key.' }
  if (key.length > MAX_KEY_LENGTH) return { error: 'Object keys must be 1024 characters or fewer.' }
  if (/[\u0000-\u001f\u007f]/.test(key)) {
    return { error: 'Object keys cannot contain control characters.' }
  }
  return { key }
}

async function resolveContainerPort(
  deviceId: string,
  containerName: string,
  containerPort: number
): Promise<number | undefined> {
  const result = await execDocker(
    deviceId,
    ['port', containerName, `${containerPort}/tcp`],
    10_000
  )
  if (!result.ok || result.code !== 0) return undefined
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

async function waitForResourceHealthy(
  deviceId: string,
  containerName: string,
  timeoutMs = READY_TIMEOUT_MS
): Promise<{ ok: boolean; error?: string }> {
  const deadline = Date.now() + timeoutMs
  const format = '{{.State.Status}}|{{with index .State "Health"}}{{.Status}}{{end}}'
  let lastStatus = ''
  while (Date.now() < deadline) {
    const result = await execDocker(
      deviceId,
      ['inspect', '--format', format, containerName],
      12_000
    )
    if (!result.ok) {
      const detail = [result.stderr?.trim(), result.error?.trim()].filter(Boolean).join('\n')
      if (/no such (object|container)|not found/i.test(detail)) {
        return { ok: false, error: `Container “${containerName}” disappeared while starting.` }
      }
      return { ok: false, error: detail || 'Unable to inspect the container.' }
    }
    const line =
      (result.stdout ?? '')
        .split(/\r?\n/)
        .map((item) => item.trim())
        .filter(Boolean)
        .pop() ?? ''
    const [statusRaw, healthRaw] = line.split('|')
    const status = (statusRaw ?? '').trim().toLowerCase()
    const health = (healthRaw ?? '').trim().toLowerCase()
    lastStatus = health ? `${status} (${health})` : status
    if (status === 'exited' || status === 'dead') {
      return { ok: false, error: `Container “${containerName}” stopped (${status}) before becoming healthy.` }
    }
    if (status === 'running') {
      if (health === 'healthy' || health === 'none') return { ok: true }
      if (health === 'unhealthy') {
        return { ok: false, error: `Health check failed for “${containerName}”.` }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS))
  }
  return {
    ok: false,
    error: `Timed out waiting for “${containerName}” to become healthy (${lastStatus || 'unknown'}).`
  }
}

async function buildResourceView(resource: StoredResource): Promise<ManagedResourceView> {
  const device = await getPairedDeviceById(resource.deviceId)
  const view: ManagedResourceView = {
    id: resource.id,
    name: resource.name,
    slug: resource.slug,
    kind: resource.kind,
    deviceId: resource.deviceId,
    deviceName: device?.name ?? resource.deviceName,
    containerName: resource.containerName,
    volumeName: resource.volumeName,
    image: resource.image,
    state: 'unknown',
    createdAt: resource.createdAt,
    updatedAt: resource.updatedAt
  }
  if (resource.networkName) view.networkName = resource.networkName
  if (resource.networkAlias) view.networkAlias = resource.networkAlias
  if (resource.hostPort) view.hostPort = resource.hostPort
  if (resource.lastError) view.lastError = resource.lastError

  // Inspect current container state/health.
  if (getDeviceStatus(resource.deviceId).state !== 'connected') {
    view.state = 'offline'
    view.status = 'device offline'
  } else {
    let environment = getDockerEnvironment(resource.deviceId)
    if (environment.state === 'unknown') {
      environment = await checkDockerEnvironment(resource.deviceId)
    }
    if (environment.state !== 'available' || !environment.dockerAvailable) {
      view.state = environment.state === 'unknown' ? 'unknown' : 'unavailable'
      view.status = environment.state
      if (environment.error) view.lastError = view.lastError ?? environment.error
    } else {
      const result = await execDocker(
        resource.deviceId,
        [
          'inspect',
          '--format',
          '{{.State.Status}}|{{with index .State "Health"}}{{.Status}}{{end}}',
          resource.containerName
        ],
        12_000
      )
      if (!result.ok) {
        const detail = [result.stderr?.trim(), result.error?.trim()].filter(Boolean).join('\n')
        if (/no such (object|container)|not found/i.test(detail)) {
          view.state = 'missing'
          view.status = 'container missing'
          view.lastError = view.lastError ?? 'The resource container is missing. Use Recreate to restore it.'
        } else {
          view.state = 'error'
          view.status = detail || 'inspect failed'
        }
      } else {
        const line =
          (result.stdout ?? '')
            .split(/\r?\n/)
            .map((item) => item.trim())
            .filter(Boolean)
            .pop() ?? ''
        const [statusRaw, healthRaw] = line.split('|')
        const status = (statusRaw ?? '').trim().toLowerCase() || 'unknown'
        const health = (healthRaw ?? '').trim().toLowerCase() || undefined
        view.state = status
        if (health && health !== 'none') view.health = health
        view.status = health ? `${status} (${health})` : status
      }
    }
  }

  // Ephemeral loopback ports (hostPort: 0) are reassigned by Docker whenever
  // the container starts, so resync the actual ports from the running
  // container before opening tunnels or displaying connection details.
  if (view.state === 'running') {
    let portsChanged = false
    const primaryContainerPort = resource.kind === 'postgres' ? 5432 : 9000
    const resolvedPrimary = await resolveContainerPort(
      resource.deviceId,
      resource.containerName,
      primaryContainerPort
    )
    if (resolvedPrimary !== undefined && resolvedPrimary !== resource.hostPort) {
      resource.hostPort = resolvedPrimary
      portsChanged = true
    }
    if (resource.kind === 's3') {
      const resolvedConsole = await resolveContainerPort(
        resource.deviceId,
        resource.containerName,
        9001
      )
      if (resolvedConsole !== undefined && resolvedConsole !== resource.consolePort) {
        resource.consolePort = resolvedConsole
        portsChanged = true
      }
    }
    if (portsChanged) {
      resource.updatedAt = nowIso()
      view.hostPort = resource.hostPort
      await withStoreLock(async () => {
        const latest = await readStore()
        const index = latest.resources.findIndex((item) => item.id === resource.id)
        if (index >= 0) {
          latest.resources[index].hostPort = resource.hostPort
          if (resource.consolePort !== undefined) {
            latest.resources[index].consolePort = resource.consolePort
          }
          latest.resources[index].updatedAt = resource.updatedAt
          await writeStore(latest)
        }
      })
    }
  }

  const credentials = decryptCredentials(resource)
  const connected = getDeviceStatus(resource.deviceId).state === 'connected'

  if (resource.kind === 'postgres' && resource.postgres && credentials?.password) {
    const password = credentials.password
    const { username, database } = resource.postgres
    view.postgres = { username, database, password }
    if (resource.networkAlias) {
      view.postgres.aliasConnectionString = `postgresql://${encodeURIComponent(
        username
      )}:${encodeURIComponent(password)}@${resource.networkAlias}:5432/${encodeURIComponent(
        database
      )}?sslmode=disable`
    }
    if (connected && resource.hostPort) {
      const tunnel = await openTunnel(resource.deviceId, resource.hostPort, '127.0.0.1').catch(
        () => ({ ok: false as const })
      )
      if (tunnel.ok && tunnel.tunnel) {
        view.postgres.localPort = tunnel.tunnel.localPort
        view.postgres.connectionString = `postgresql://${encodeURIComponent(
          username
        )}:${encodeURIComponent(password)}@127.0.0.1:${tunnel.tunnel.localPort}/${encodeURIComponent(
          database
        )}?sslmode=disable`
      }
    }
  }

  if (resource.kind === 's3' && credentials?.accessKey && credentials.secretKey) {
    view.s3 = {
      region: S3_REGION,
      accessKey: credentials.accessKey,
      secretKey: credentials.secretKey
    }
    if (resource.hostPort) view.s3.remoteApiPort = resource.hostPort
    if (resource.consolePort) view.s3.remoteConsolePort = resource.consolePort
    if (connected && resource.hostPort) {
      const apiTunnel = await openTunnel(resource.deviceId, resource.hostPort, '127.0.0.1').catch(
        () => ({ ok: false as const })
      )
      if (apiTunnel.ok && apiTunnel.tunnel) {
        view.s3.apiPort = apiTunnel.tunnel.localPort
        view.s3.apiEndpoint = apiTunnel.tunnel.url
      }
      if (resource.consolePort) {
        const consoleTunnel = await openTunnel(
          resource.deviceId,
          resource.consolePort,
          '127.0.0.1'
        ).catch(() => ({ ok: false as const }))
        if (consoleTunnel.ok && consoleTunnel.tunnel) {
          view.s3.consolePort = consoleTunnel.tunnel.localPort
          view.s3.consoleUrl = consoleTunnel.tunnel.url
        }
      }
    }
  }

  return view
}

async function getResourceViewById(resourceId: string): Promise<ManagedResourceView | undefined> {
  const store = await readStore()
  const resource = store.resources.find((item) => item.id === resourceId)
  if (!resource) return undefined
  return buildResourceView(resource)
}

async function containerExists(deviceId: string, containerName: string): Promise<{
  exists?: boolean
  resourceId?: string
  error?: string
}> {
  const result = await execDocker(
    deviceId,
    ['inspect', '--format', '{{index .Config.Labels "fleet.resource.id"}}', containerName],
    12_000
  )
  if (!result.ok) {
    const detail = [result.stderr?.trim(), result.error?.trim()].filter(Boolean).join('\n')
    if (/no such (object|container)|not found/i.test(detail)) return { exists: false }
    return { error: detail || 'Unable to inspect the existing container.' }
  }
  const value = (result.stdout ?? '').trim()
  return {
    exists: true,
    resourceId: value && value !== '<no value>' ? value : undefined
  }
}

async function createResourceContainer(
  resource: StoredResource,
  credentials: ResourceCredentials
): Promise<{ ok: boolean; error?: string }> {
  const config: ContainerConfig = {
    image: resource.image,
    name: resource.containerName,
    restartPolicy: 'unless-stopped',
    publishExposedPort: false,
    labels: {
      'fleet.resource': resource.kind,
      'fleet.resource.id': resource.id,
      'fleet.resource.name': resource.slug
    }
  }
  if (resource.cpus !== undefined) config.cpus = resource.cpus
  if (resource.memoryMb !== undefined) config.memoryMb = resource.memoryMb
  if (resource.networkName) {
    config.network = {
      name: resource.networkName,
      alias: resource.networkAlias || resource.slug
    }
  }

  const volumes: ContainerVolume[] = [
    {
      source: resource.volumeName,
      target: resource.kind === 'postgres' ? POSTGRES_DATA_PATH : MINIO_DATA_PATH
    }
  ]
  config.volumes = volumes

  if (resource.kind === 'postgres') {
    if (!resource.postgres || !credentials.password) {
      return { ok: false, error: 'The database credentials are unavailable; recreate the resource.' }
    }
    const env: ContainerEnvVar[] = [
      { key: 'POSTGRES_USER', value: resource.postgres.username },
      { key: 'POSTGRES_PASSWORD', value: credentials.password },
      { key: 'POSTGRES_DB', value: resource.postgres.database }
    ]
    config.env = env
    config.ports = [{ hostIp: '127.0.0.1', hostPort: 0, containerPort: 5432, protocol: 'tcp' }]
    config.healthcheck = {
      command: `pg_isready -h 127.0.0.1 -p 5432 -U ${resource.postgres.username} -d ${resource.postgres.database}`,
      intervalSeconds: 5,
      timeoutSeconds: 3,
      retries: 12,
      startPeriodSeconds: 5
    }
  } else {
    if (!credentials.accessKey || !credentials.secretKey) {
      return { ok: false, error: 'The storage credentials are unavailable; recreate the resource.' }
    }
    const env: ContainerEnvVar[] = [
      { key: 'MINIO_ROOT_USER', value: credentials.accessKey },
      { key: 'MINIO_ROOT_PASSWORD', value: credentials.secretKey }
    ]
    config.env = env
    config.ports = [
      { hostIp: '127.0.0.1', hostPort: 0, containerPort: 9000, protocol: 'tcp' },
      { hostIp: '127.0.0.1', hostPort: 0, containerPort: 9001, protocol: 'tcp' }
    ]
    config.healthcheck = {
      command: 'mc ready local',
      intervalSeconds: 5,
      timeoutSeconds: 3,
      retries: 12,
      startPeriodSeconds: 3
    }
  }

  const created = await createContainer(resource.deviceId, config)
  if (!created.ok) {
    return { ok: false, error: created.error ?? 'Docker could not create the resource container.' }
  }

  if (resource.kind === 'postgres') {
    const port =
      created.portMapping?.hostPort ??
      (await resolveContainerPort(resource.deviceId, resource.containerName, 5432))
    if (port !== undefined) resource.hostPort = port
  } else {
    const apiPort =
      created.portMapping?.hostPort ??
      (await resolveContainerPort(resource.deviceId, resource.containerName, 9000))
    if (apiPort !== undefined) resource.hostPort = apiPort
    const consolePort = await resolveContainerPort(
      resource.deviceId,
      resource.containerName,
      9001
    )
    if (consolePort !== undefined) resource.consolePort = consolePort
  }

  const ready = await waitForResourceHealthy(resource.deviceId, resource.containerName)
  if (!ready.ok) {
    return { ok: false, error: ready.error ?? 'The resource did not become healthy.' }
  }
  if (resource.kind === 's3') {
    // The Bitnami MinIO entrypoint briefly starts MinIO in the background,
    // configures `mc`, stops it, and then starts the final server. Wait for the
    // S3 API to respond, allow that restart window to pass, then confirm the
    // API and container are stable before reporting success.
    const apiReady = await waitForS3ApiReady(resource, credentials)
    if (!apiReady.ok) {
      return { ok: false, error: apiReady.error ?? 'The S3 API did not become ready.' }
    }
    await new Promise((resolve) => setTimeout(resolve, 6000))
    const apiStable = await waitForS3ApiReady(resource, credentials, 30_000)
    if (!apiStable.ok) {
      return { ok: false, error: apiStable.error ?? 'The S3 API did not stay ready.' }
    }
    const healthy = await waitForResourceHealthy(
      resource.deviceId,
      resource.containerName,
      30_000
    )
    if (!healthy.ok) {
      return { ok: false, error: healthy.error ?? 'The storage did not remain healthy.' }
    }
  }
  return { ok: true }
}

async function cleanupFailedProvision(resource: StoredResource): Promise<void> {
  await execDocker(resource.deviceId, ['rm', '-f', resource.containerName], 20_000).catch(
    () => undefined
  )
  await execDocker(resource.deviceId, ['volume', 'rm', resource.volumeName], 20_000).catch(
    () => undefined
  )
}

async function createResource(
  kind: ManagedResourceKind,
  request: ResourceCreateDatabaseRequest | ResourceCreateStorageRequest
): Promise<ResourceCreateResult> {
  return withResourceLock(async () => {
    const validation = validateCommonRequest(request)
    if (validation.error || !validation.name || !validation.deviceId) {
      return { ok: false, error: validation.error ?? 'Invalid resource request.' }
    }
    const { name, deviceId, networkName, networkAlias, cpus, memoryMb } = validation

    const device = await getPairedDeviceById(deviceId)
    if (!device) return { ok: false, error: 'The selected device is no longer paired.' }
    const dockerError = await ensureDeviceDocker(deviceId)
    if (dockerError) return { ok: false, error: dockerError }

    const totalMemoryMb =
      typeof device.totalMemGb === 'number' && device.totalMemGb > 0
        ? Math.round(device.totalMemGb * 1024)
        : undefined
    const policyCheck = await checkResourcePolicies({
      deviceId,
      appliesTo: kind === 'postgres' ? 'databases' : 'storage',
      cpus,
      memoryMb,
      cores: typeof device.cores === 'number' ? device.cores : undefined,
      totalMemoryMb
    })
    if (!policyCheck.ok) {
      const message = policyCheck.error ?? 'Policies do not allow this resource on the selected device.'
      await logActivity({
        category: 'policy',
        level: 'warning',
        title: 'Resource provisioning blocked by policy',
        detail: message,
        related: { deviceId, resourceName: name }
      })
      return { ok: false, error: message }
    }

    const store = await readStore()
    if (store.resources.some((item) => item.name.toLowerCase() === name.toLowerCase())) {
      return { ok: false, error: `A managed resource named “${name}” already exists.` }
    }
    const slug = uniqueSlug(name, store.resources)
    const containerName = containerNameFor(kind, slug)
    const volumeName = volumeNameFor(kind, slug)

    const existingContainer = await containerExists(deviceId, containerName)
    if (existingContainer.error) return { ok: false, error: existingContainer.error }
    if (existingContainer.exists) {
      return {
        ok: false,
        error: `A container named “${containerName}” already exists on the device. Remove it or choose another name.`
      }
    }

    let credentials: ResourceCredentials
    let postgres: StoredResource['postgres']
    if (kind === 'postgres') {
      const database = `app_${slug.replace(/-/g, '_')}`.slice(0, 60)
      credentials = { password: randomBytes(18).toString('hex') }
      postgres = { username: POSTGRES_USERNAME, database }
    } else {
      credentials = {
        accessKey: `fleet${randomBytes(4).toString('hex')}`,
        secretKey: randomBytes(24).toString('hex')
      }
    }
    const encryptedCredentials = encryptCredentials(credentials)
    if (!encryptedCredentials) {
      return {
        ok: false,
        error:
          'Secure credential storage (Electron safeStorage) is unavailable, so Fleet cannot store managed resource credentials safely.'
      }
    }

    const now = nowIso()
    const resource: StoredResource = {
      id: randomUUID(),
      name,
      slug,
      kind,
      deviceId,
      deviceName: device.name,
      containerName,
      volumeName,
      image: kind === 'postgres' ? POSTGRES_IMAGE : MINIO_IMAGE,
      createdAt: now,
      updatedAt: now,
      encryptedCredentials
    }
    if (cpus !== undefined) resource.cpus = cpus
    if (memoryMb !== undefined) resource.memoryMb = memoryMb
    if (networkName) resource.networkName = networkName
    if (networkAlias) resource.networkAlias = networkAlias
    if (postgres) resource.postgres = postgres

    const created = await createResourceContainer(resource, credentials)
    if (!created.ok) {
      await cleanupFailedProvision(resource)
      return { ok: false, error: created.error ?? 'Unable to provision the resource.' }
    }

    resource.updatedAt = nowIso()
    await withStoreLock(async () => {
      const latest = await readStore()
      latest.resources.push(resource)
      await writeStore(latest)
    })

    return {
      ok: true,
      resource: await buildResourceView(resource),
      output:
        kind === 'postgres'
          ? `PostgreSQL database “${name}” is running on ${device.name}.`
          : `S3-compatible object storage “${name}” is running on ${device.name}.`
    }
  })
}

export function createDatabaseResource(
  request: ResourceCreateDatabaseRequest
): Promise<ResourceCreateResult> {
  return createResource('postgres', request)
}

export function createStorageResource(
  request: ResourceCreateStorageRequest
): Promise<ResourceCreateResult> {
  return createResource('s3', request)
}

export async function getResourcesOverview(): Promise<ResourcesOverviewResult> {
  try {
    const store = await readStore()
    const resources = await Promise.all(
      [...store.resources]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map(async (resource) => {
          try {
            return await buildResourceView(resource)
          } catch {
            return {
              id: resource.id,
              name: resource.name,
              slug: resource.slug,
              kind: resource.kind,
              deviceId: resource.deviceId,
              deviceName: resource.deviceName,
              containerName: resource.containerName,
              volumeName: resource.volumeName,
              image: resource.image,
              state: 'error',
              status: 'unavailable',
              createdAt: resource.createdAt,
              updatedAt: resource.updatedAt
            } as ManagedResourceView
          }
        })
    )
    return { ok: true, resources }
  } catch (error) {
    return {
      ok: false,
      resources: [],
      error: error instanceof Error ? error.message : 'Unable to load managed resources.'
    }
  }
}

export function performResourceAction(
  request: ResourceActionRequest
): Promise<ResourceOperationResult> {
  return withResourceLock(async () => {
    const resourceId = request?.resourceId?.trim() ?? ''
    if (!resourceId) return { ok: false, error: 'Select a resource.' }
    const action = request.action
    if (!['start', 'stop', 'restart', 'recreate', 'remove'].includes(action)) {
      return { ok: false, error: 'Unsupported resource action.' }
    }

    const store = await readStore()
    const resource = store.resources.find((item) => item.id === resourceId)
    if (!resource) return { ok: false, error: 'The managed resource was not found.' }

    if (action === 'remove') {
      if (
        request.confirmed !== true ||
        typeof request.confirmName !== 'string' ||
        request.confirmName.trim() !== resource.name
      ) {
        return {
          ok: false,
          error: `Deleting this resource deletes persistent data. Type the exact resource name “${resource.name}” to confirm.`
        }
      }
      const dockerError = await ensureDeviceDocker(resource.deviceId)
      if (dockerError) return { ok: false, error: dockerError }

      const existing = await containerExists(resource.deviceId, resource.containerName)
      if (existing.error) return { ok: false, error: existing.error }
      if (existing.exists && existing.resourceId !== resource.id) {
        return {
          ok: false,
          error: `Container “${resource.containerName}” is not managed by this resource.`
        }
      }
      if (existing.exists) {
        const removeResult = await execDocker(
          resource.deviceId,
          ['rm', '-f', resource.containerName],
          30_000
        )
        if (!removeResult.ok) {
          const detail = [removeResult.stderr?.trim(), removeResult.error?.trim()]
            .filter(Boolean)
            .join('\n')
          return { ok: false, error: detail || 'Docker could not remove the resource container.' }
        }
      }

      const volumeResult = await execDocker(
        resource.deviceId,
        ['volume', 'rm', resource.volumeName],
        20_000
      )
      if (!volumeResult.ok) {
        const detail = [volumeResult.stderr?.trim(), volumeResult.error?.trim()]
          .filter(Boolean)
          .join('\n')
        if (/no such volume/i.test(detail)) {
          // Volume is already gone; continue removing the record.
        } else {
          const message = `The container was removed, but the persistent volume “${
            resource.volumeName
          }” could not be deleted: ${detail || 'Docker error'}.`
          resource.lastError = message
          resource.updatedAt = nowIso()
          await withStoreLock(async () => {
            const latest = await readStore()
            const index = latest.resources.findIndex((item) => item.id === resource.id)
            if (index >= 0) {
              latest.resources[index] = resource
              await writeStore(latest)
            }
          })
          return {
            ok: false,
            resource: await buildResourceView(resource),
            error: message
          }
        }
      }

      await withStoreLock(async () => {
        const latest = await readStore()
        latest.resources = latest.resources.filter((item) => item.id !== resource.id)
        await writeStore(latest)
      })
      return { ok: true, removedId: resource.id }
    }

    const dockerError = await ensureDeviceDocker(resource.deviceId)
    if (dockerError) return { ok: false, error: dockerError }

    if (action === 'start' || action === 'stop' || action === 'restart') {
      const existing = await containerExists(resource.deviceId, resource.containerName)
      if (existing.error) return { ok: false, error: existing.error }
      if (!existing.exists) {
        return {
          ok: false,
          error: `The container for “${resource.name}” is missing. Use Recreate to recreate it while preserving its data.`
        }
      }
      if (existing.resourceId !== resource.id) {
        return {
          ok: false,
          error: `Container “${resource.containerName}” is not managed by this resource.`
        }
      }
      const args =
        action === 'stop'
          ? ['stop', '-t', '10', resource.containerName]
          : action === 'restart'
            ? ['restart', resource.containerName]
            : ['start', resource.containerName]
      const result = await execDocker(resource.deviceId, args, 45_000)
      if (!result.ok || result.code !== 0) {
        const detail = [result.stderr?.trim(), result.error?.trim()].filter(Boolean).join('\n')
        resource.lastError = detail || `Docker could not ${action} the resource container.`
        return {
          ok: false,
          resource: await buildResourceView(resource),
          error: resource.lastError
        }
      }
      if (action !== 'stop') {
        const ready = await waitForResourceHealthy(resource.deviceId, resource.containerName, 60_000)
        if (!ready.ok) {
          resource.lastError = ready.error
          return {
            ok: false,
            resource: await buildResourceView(resource),
            error: ready.error ?? 'The resource did not become healthy.'
          }
        }
      }
      resource.lastError = undefined
      resource.updatedAt = nowIso()
      await withStoreLock(async () => {
        const latest = await readStore()
        const index = latest.resources.findIndex((item) => item.id === resource.id)
        if (index >= 0) {
          latest.resources[index] = resource
          await writeStore(latest)
        }
      })
      return { ok: true, resource: await buildResourceView(resource) }
    }

    // Recreate the container while preserving credentials and persistent volume.
    const credentials = decryptCredentials(resource)
    if (!credentials) {
      return {
        ok: false,
        error: 'Resource credentials could not be decrypted, so the container cannot be recreated.'
      }
    }
    const existing = await containerExists(resource.deviceId, resource.containerName)
    if (existing.error) return { ok: false, error: existing.error }
    if (existing.exists && existing.resourceId !== resource.id) {
      return {
        ok: false,
        error: `Container “${resource.containerName}” is not managed by this resource.`
      }
    }
    if (existing.exists) {
      const removeResult = await execDocker(
        resource.deviceId,
        ['rm', '-f', resource.containerName],
        30_000
      )
      if (!removeResult.ok) {
        const detail = [removeResult.stderr?.trim(), removeResult.error?.trim()]
          .filter(Boolean)
          .join('\n')
        return { ok: false, error: detail || 'Docker could not remove the old container.' }
      }
    }

    const recreated = await createResourceContainer(resource, credentials)
    resource.updatedAt = nowIso()
    if (!recreated.ok) {
      resource.lastError = recreated.error
      await withStoreLock(async () => {
        const latest = await readStore()
        const index = latest.resources.findIndex((item) => item.id === resource.id)
        if (index >= 0) {
          latest.resources[index] = resource
          await writeStore(latest)
        }
      })
      return {
        ok: false,
        resource: await buildResourceView(resource),
        error: recreated.error ?? 'Unable to recreate the resource container.'
      }
    }
    resource.lastError = undefined
    await withStoreLock(async () => {
      const latest = await readStore()
      const index = latest.resources.findIndex((item) => item.id === resource.id)
      if (index >= 0) {
        latest.resources[index] = resource
        await writeStore(latest)
      }
    })
    return { ok: true, resource: await buildResourceView(resource) }
  })
}

// PostgreSQL SQL access ----------------------------------------------------

export async function runPostgresSql(request: PostgresSqlRequest): Promise<PostgresSqlResult> {
  const resourceId = request?.resourceId?.trim() ?? ''
  if (!resourceId) return { ok: false, error: 'Select a database resource.' }
  const sql = typeof request.sql === 'string' ? request.sql.trim() : ''
  if (!sql) return { ok: false, error: 'Enter a SQL statement.' }
  if (sql.length > MAX_SQL_BYTES) {
    return { ok: false, error: `SQL statements must be ${MAX_SQL_BYTES} characters or fewer.` }
  }
  if (sql.includes('\0')) return { ok: false, error: 'The SQL statement contains an invalid character.' }

  const store = await readStore()
  const resource = store.resources.find((item) => item.id === resourceId)
  if (!resource || resource.kind !== 'postgres' || !resource.postgres) {
    return { ok: false, error: 'The database resource was not found.' }
  }
  const dockerError = await ensureDeviceDocker(resource.deviceId)
  if (dockerError) return { ok: false, error: dockerError }

  const result = await execDocker(
    resource.deviceId,
    [
      'exec',
      resource.containerName,
      'psql',
      '-U',
      resource.postgres.username,
      '-d',
      resource.postgres.database,
      '-v',
      'ON_ERROR_STOP=1',
      '-X',
      '-P',
      'pager=off',
      '-c',
      sql
    ],
    30_000
  )
  const output = [result.stdout?.trim(), result.stderr?.trim()].filter(Boolean).join('\n')
  if (!result.ok || result.code !== 0) {
    return {
      ok: false,
      output,
      error: output || 'The SQL command failed.'
    }
  }
  return { ok: true, output: output || '(no output)' }
}

// S3-compatible object storage API -----------------------------------------

interface S3Response {
  status: number
  headers: http.IncomingHttpHeaders
  body: Buffer
}

interface S3Context {
  resource: StoredResource
  accessKey: string
  secretKey: string
}

async function getS3Context(resourceId: string): Promise<{ context?: S3Context; error?: string }> {
  const trimmed = resourceId?.trim() ?? ''
  if (!trimmed) return { error: 'Select an object storage resource.' }
  const store = await readStore()
  const resource = store.resources.find((item) => item.id === trimmed)
  if (!resource || resource.kind !== 's3') {
    return { error: 'The object storage resource was not found.' }
  }
  const dockerError = await ensureDeviceDocker(resource.deviceId)
  if (dockerError) return { error: dockerError }
  const credentials = decryptCredentials(resource)
  if (!credentials?.accessKey || !credentials.secretKey) {
    return { error: 'The storage credentials are unavailable.' }
  }
  if (!resource.hostPort) {
    return { error: 'The S3 API port is unknown. Recreate the storage resource.' }
  }
  return {
    context: { resource, accessKey: credentials.accessKey, secretKey: credentials.secretKey }
  }
}

function s3UriEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) => {
    return `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  })
}

function s3EncodePath(path: string): string {
  const normalized = path.startsWith('/') ? path : `/${path}`
  return normalized
    .split('/')
    .map((segment) => s3UriEncode(segment))
    .join('/')
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest()
}

async function openS3Tunnel(resource: StoredResource): Promise<{ port?: number; error?: string }> {
  if (getDeviceStatus(resource.deviceId).state !== 'connected') {
    return { error: offlineMessage(resource.deviceId) }
  }
  if (!resource.hostPort) {
    return { error: 'The S3 API port is unknown. Recreate the storage resource.' }
  }
  const tunnel = await openTunnel(resource.deviceId, resource.hostPort, '127.0.0.1')
  if (!tunnel.ok || !tunnel.tunnel) {
    return { error: tunnel.error ?? 'Unable to open an SSH tunnel to the S3 API.' }
  }
  return { port: tunnel.tunnel.localPort }
}

async function s3Request(
  context: S3Context,
  method: string,
  path: string,
  query: Record<string, string> = {},
  body?: Buffer,
  contentType?: string
): Promise<S3Response> {
  const tunnel = await openS3Tunnel(context.resource)
  if (!tunnel.port) throw new Error(tunnel.error ?? 'Unable to reach the S3 API.')
  const port = tunnel.port
  const host = `127.0.0.1:${port}`
  const canonicalUri = s3EncodePath(path)
  const canonicalQuery = Object.entries(query)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${s3UriEncode(key)}=${s3UriEncode(value)}`)
    .join('&')
  const payload = body ?? Buffer.alloc(0)
  const payloadHash = sha256Hex(payload)
  const amzDate = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
  const dateStamp = amzDate.slice(0, 8)
  const scope = `${dateStamp}/${S3_REGION}/s3/aws4_request`
  const canonicalHeaders =
    `host:${host}\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n`
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date'
  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash
  ].join('\n')
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(canonicalRequest)
  ].join('\n')
  const signingKey = hmacSha256(
    hmacSha256(hmacSha256(hmacSha256(`AWS4${context.secretKey}`, dateStamp), S3_REGION), 's3'),
    'aws4_request'
  )
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex')
  const authorization =
    `AWS4-HMAC-SHA256 Credential=${context.accessKey}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`

  const headers: Record<string, string> = {
    Host: host,
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
    Authorization: authorization
  }
  if (contentType) headers['Content-Type'] = contentType
  if (payload.length > 0) headers['Content-Length'] = String(payload.length)

  const requestPath = `${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ''}`
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port, path: requestPath, method, headers },
      (response) => {
        const chunks: Buffer[] = []
        let size = 0
        response.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > MAX_S3_RESPONSE_BYTES) {
            request.destroy(new Error('S3 response is too large.'))
            return
          }
          chunks.push(chunk)
        })
        response.on('end', () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks)
          })
        })
        response.on('error', reject)
      }
    )
    request.setTimeout(S3_TIMEOUT_MS, () => {
      request.destroy(new Error('The S3 request timed out.'))
    })
    request.on('error', (error) => {
      reject(new Error(`S3 request failed: ${error.message}`))
    })
    if (payload.length > 0) request.write(payload)
    request.end()
  })
}

function xmlUnescape(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function extractTag(xml: string, tag: string): string | undefined {
  const match = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))
  return match ? xmlUnescape(match[1]) : undefined
}

function extractBlocks(xml: string, tag: string): string[] {
  const blocks: string[] = []
  const pattern = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g')
  let match: RegExpExecArray | null
  while ((match = pattern.exec(xml)) !== null) blocks.push(match[1])
  return blocks
}

function s3ErrorMessage(response: S3Response, fallback: string): string {
  const text = response.body.toString('utf8')
  const code = extractTag(text, 'Code')
  const message = extractTag(text, 'Message')
  if (code || message) return [code, message].filter(Boolean).join(': ')
  return fallback
}

async function waitForS3ApiReady(
  resource: StoredResource,
  credentials: ResourceCredentials,
  timeoutMs = 45_000
): Promise<{ ok: boolean; error?: string }> {
  if (!credentials.accessKey || !credentials.secretKey) {
    return { ok: false, error: 'The storage credentials are unavailable.' }
  }
  const context: S3Context = {
    resource,
    accessKey: credentials.accessKey,
    secretKey: credentials.secretKey
  }
  const deadline = Date.now() + timeoutMs
  let lastError = ''
  while (Date.now() < deadline) {
    try {
      const response = await s3Request(context, 'GET', '/')
      if (response.status === 200) return { ok: true }
      lastError = s3ErrorMessage(response, `S3 API returned status ${response.status}.`)
    } catch (error) {
      lastError = error instanceof Error ? error.message : 'The S3 API is not reachable.'
    }
    await new Promise((resolve) => setTimeout(resolve, 1500))
  }
  return {
    ok: false,
    error: `Timed out waiting for the S3 API to become ready${lastError ? `: ${lastError}` : '.'}`
  }
}

function s3CallError(error: unknown): S3OperationResult {
  return { ok: false, error: error instanceof Error ? error.message : 'S3 request failed.' }
}

export async function listS3Buckets(resourceId: string): Promise<S3ListBucketsResult> {
  const { context, error } = await getS3Context(resourceId)
  if (!context) return { ok: false, buckets: [], error: error ?? 'S3 resource unavailable.' }
  try {
    const response = await s3Request(context, 'GET', '/')
    if (response.status !== 200) {
      return {
        ok: false,
        buckets: [],
        error: s3ErrorMessage(response, `S3 list buckets failed with status ${response.status}.`)
      }
    }
    const xml = response.body.toString('utf8')
    const buckets: S3BucketInfo[] = extractBlocks(xml, 'Bucket')
      .map((block) => {
        const name = extractTag(block, 'Name') ?? ''
        const createdAt = extractTag(block, 'CreationDate')
        const bucket: S3BucketInfo = { name }
        if (createdAt) bucket.createdAt = createdAt
        return bucket
      })
      .filter((bucket) => Boolean(bucket.name))
    return { ok: true, buckets }
  } catch (requestError) {
    return {
      ok: false,
      buckets: [],
      error: requestError instanceof Error ? requestError.message : 'Unable to list buckets.'
    }
  }
}

export async function createS3Bucket(request: S3CreateBucketRequest): Promise<S3OperationResult> {
  const { context, error } = await getS3Context(request?.resourceId ?? '')
  if (!context) return { ok: false, error: error ?? 'S3 resource unavailable.' }
  const nameResult = validateBucketName(request?.name ?? '')
  if (nameResult.error || !nameResult.bucket) return { ok: false, error: nameResult.error }
  const bucket = nameResult.bucket
  try {
    const response = await s3Request(context, 'PUT', `/${bucket}`)
    if (response.status === 200 || response.status === 204) return { ok: true }
    return { ok: false, error: s3ErrorMessage(response, `Unable to create bucket (${response.status}).`) }
  } catch (requestError) {
    return s3CallError(requestError)
  }
}

export async function deleteS3Bucket(request: S3DeleteBucketRequest): Promise<S3OperationResult> {
  const { context, error } = await getS3Context(request?.resourceId ?? '')
  if (!context) return { ok: false, error: error ?? 'S3 resource unavailable.' }
  const nameResult = validateBucketName(request?.bucket ?? '')
  if (nameResult.error || !nameResult.bucket) return { ok: false, error: nameResult.error }
  const bucket = nameResult.bucket
  if (
    request.confirmed !== true ||
    typeof request.confirmName !== 'string' ||
    request.confirmName.trim() !== bucket
  ) {
    return {
      ok: false,
      error: `Deleting a bucket requires explicit authorization: type the exact bucket name “${bucket}”.`
    }
  }
  try {
    const response = await s3Request(context, 'DELETE', `/${bucket}`)
    if (response.status === 204 || response.status === 200) return { ok: true }
    return {
      ok: false,
      error: s3ErrorMessage(response, `Unable to delete bucket (${response.status}).`)
    }
  } catch (requestError) {
    return s3CallError(requestError)
  }
}

export async function listS3Objects(request: S3ListObjectsRequest): Promise<S3ListObjectsResult> {
  const { context, error } = await getS3Context(request?.resourceId ?? '')
  if (!context) return { ok: false, objects: [], error: error ?? 'S3 resource unavailable.' }
  const nameResult = validateBucketName(request?.bucket ?? '')
  if (nameResult.error || !nameResult.bucket) {
    return { ok: false, objects: [], error: nameResult.error }
  }
  try {
    const response = await s3Request(context, 'GET', `/${nameResult.bucket}`, {
      'list-type': '2'
    })
    if (response.status !== 200) {
      return {
        ok: false,
        objects: [],
        error: s3ErrorMessage(response, `Unable to list objects (${response.status}).`)
      }
    }
    const xml = response.body.toString('utf8')
    const objects: S3ObjectInfo[] = extractBlocks(xml, 'Contents')
      .map((block) => {
        const key = extractTag(block, 'Key') ?? ''
        const sizeRaw = extractTag(block, 'Size')
        const lastModified = extractTag(block, 'LastModified')
        const object: S3ObjectInfo = { key }
        if (sizeRaw !== undefined) {
          const size = Number.parseInt(sizeRaw, 10)
          if (Number.isFinite(size)) object.size = size
        }
        if (lastModified) object.lastModified = lastModified
        return object
      })
      .filter((object) => Boolean(object.key))
    return { ok: true, objects }
  } catch (requestError) {
    return {
      ok: false,
      objects: [],
      error: requestError instanceof Error ? requestError.message : 'Unable to list objects.'
    }
  }
}

function decodeBase64Payload(value: string): { data?: Buffer; error?: string } {
  if (typeof value !== 'string') return { error: 'Object data is missing.' }
  const raw = value.replace(/\s+/g, '')
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(raw)) {
    return { error: 'Object data is not valid base64.' }
  }
  const data = Buffer.from(raw, 'base64')
  if (data.length > MAX_OBJECT_BYTES) {
    return {
      error: `Objects are limited to ${Math.round(MAX_OBJECT_BYTES / (1024 * 1024))} MB in Fleet.`
    }
  }
  return { data }
}

export async function putS3Object(request: S3PutObjectRequest): Promise<S3OperationResult> {
  const { context, error } = await getS3Context(request?.resourceId ?? '')
  if (!context) return { ok: false, error: error ?? 'S3 resource unavailable.' }
  const bucketResult = validateBucketName(request?.bucket ?? '')
  if (bucketResult.error || !bucketResult.bucket) return { ok: false, error: bucketResult.error }
  const keyResult = validateObjectKey(request?.key ?? '')
  if (keyResult.error || !keyResult.key) return { ok: false, error: keyResult.error }
  const payload = decodeBase64Payload(request?.contentBase64 ?? '')
  if (payload.error || !payload.data) return { ok: false, error: payload.error }
  const contentType =
    typeof request.contentType === 'string' && request.contentType.trim()
      ? request.contentType.trim()
      : 'application/octet-stream'
  try {
    const response = await s3Request(
      context,
      'PUT',
      `/${bucketResult.bucket}/${keyResult.key}`,
      {},
      payload.data,
      contentType
    )
    if (response.status === 200 || response.status === 204) return { ok: true }
    return { ok: false, error: s3ErrorMessage(response, `Unable to upload object (${response.status}).`) }
  } catch (requestError) {
    return s3CallError(requestError)
  }
}

export async function getS3Object(request: S3GetObjectRequest): Promise<S3GetObjectResult> {
  const { context, error } = await getS3Context(request?.resourceId ?? '')
  if (!context) return { ok: false, error: error ?? 'S3 resource unavailable.' }
  const bucketResult = validateBucketName(request?.bucket ?? '')
  if (bucketResult.error || !bucketResult.bucket) return { ok: false, error: bucketResult.error }
  const keyResult = validateObjectKey(request?.key ?? '')
  if (keyResult.error || !keyResult.key) return { ok: false, error: keyResult.error }
  try {
    const response = await s3Request(
      context,
      'GET',
      `/${bucketResult.bucket}/${keyResult.key}`
    )
    if (response.status !== 200) {
      return {
        ok: false,
        error:
          response.status === 404
            ? 'The object was not found.'
            : s3ErrorMessage(response, `Unable to download object (${response.status}).`)
      }
    }
    const contentTypeHeader = response.headers['content-type']
    return {
      ok: true,
      contentBase64: response.body.toString('base64'),
      contentType:
        typeof contentTypeHeader === 'string' ? contentTypeHeader : 'application/octet-stream',
      size: response.body.length
    }
  } catch (requestError) {
    return {
      ok: false,
      error: requestError instanceof Error ? requestError.message : 'Unable to download object.'
    }
  }
}

export async function saveS3Object(request: S3GetObjectRequest): Promise<S3SaveObjectResult> {
  const { context, error } = await getS3Context(request?.resourceId ?? '')
  if (!context) return { ok: false, error: error ?? 'S3 resource unavailable.' }
  const bucketResult = validateBucketName(request?.bucket ?? '')
  if (bucketResult.error || !bucketResult.bucket) return { ok: false, error: bucketResult.error }
  const keyResult = validateObjectKey(request?.key ?? '')
  if (keyResult.error || !keyResult.key) return { ok: false, error: keyResult.error }
  try {
    const response = await s3Request(
      context,
      'GET',
      `/${bucketResult.bucket}/${keyResult.key}`
    )
    if (response.status !== 200) {
      return {
        ok: false,
        error:
          response.status === 404
            ? 'The object was not found.'
            : s3ErrorMessage(response, `Unable to download object (${response.status}).`)
      }
    }
    const rawName = keyResult.key.split('/').pop() || 'object'
    const safeName = rawName.replace(/[/\\?%*:|"<>]/g, '_').replace(/[\u0000-\u001f]/g, '_')
    const filename = safeName && safeName !== '.' && safeName !== '..' ? safeName : 'object'
    const directory = app.getPath('downloads')
    await fs.mkdir(directory, { recursive: true })
    let target = join(directory, filename)
    const dot = filename.lastIndexOf('.')
    const stem = dot > 0 ? filename.slice(0, dot) : filename
    const extension = dot > 0 ? filename.slice(dot) : ''
    for (let index = 1; index < 1000; index += 1) {
      try {
        await fs.access(target)
      } catch {
        break
      }
      target = join(directory, `${stem}-${index}${extension}`)
    }
    await fs.writeFile(target, response.body)
    return { ok: true, path: target, size: response.body.length }
  } catch (requestError) {
    return {
      ok: false,
      error: requestError instanceof Error ? requestError.message : 'Unable to download object.'
    }
  }
}

export async function deleteS3Object(request: S3DeleteObjectRequest): Promise<S3OperationResult> {
  const { context, error } = await getS3Context(request?.resourceId ?? '')
  if (!context) return { ok: false, error: error ?? 'S3 resource unavailable.' }
  const bucketResult = validateBucketName(request?.bucket ?? '')
  if (bucketResult.error || !bucketResult.bucket) return { ok: false, error: bucketResult.error }
  const keyResult = validateObjectKey(request?.key ?? '')
  if (keyResult.error || !keyResult.key) return { ok: false, error: keyResult.error }
  if (request.confirmed !== true) {
    return { ok: false, error: 'Deleting an object requires explicit confirmation.' }
  }
  try {
    const response = await s3Request(
      context,
      'DELETE',
      `/${bucketResult.bucket}/${keyResult.key}`
    )
    if (response.status === 204 || response.status === 200) return { ok: true }
    return {
      ok: false,
      error:
        response.status === 404
          ? 'The object was not found.'
          : s3ErrorMessage(response, `Unable to delete object (${response.status}).`)
    }
  } catch (requestError) {
    return s3CallError(requestError)
  }
}

// Helper kept for future health checks of resources by other modules.
export async function getResourceStatus(resourceId: string): Promise<ContainerStatus | null> {
  const store = await readStore()
  const resource = store.resources.find((item) => item.id === resourceId)
  if (!resource) return null
  const view = await getResourceViewById(resourceId)
  if (!view) return null
  return { state: view.state, health: view.health, status: view.status, error: view.lastError }
}
