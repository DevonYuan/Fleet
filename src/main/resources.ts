import { app, safeStorage } from 'electron'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import http from 'node:http'
import { dirname, join, posix } from 'node:path'
import type {
  ContainerConfig,
  DatabaseBackupDeleteRequest,
  DatabaseBackupInfo,
  DatabaseBackupListResult,
  DatabaseBackupOperationResult,
  DatabaseBackupRequest,
  DatabaseBackupRestoreRequest,
  DatabaseBackupVerifyRequest,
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
import { execOnDevice, getDeviceStatus } from './device-connections'
import { getPairedDeviceById } from './paired-devices'
import { checkResourcePolicies } from './policies'
import { logActivity } from './activity'
import { closeTunnel, listTunnels, openTunnel } from './ssh-tunnels'
import {
  ensureRemotePrivateDir,
  readRemoteFileBuffer,
  removeRemoteFile,
  removeRemoteSecretDir,
  writeRemoteFileToDir,
  writeRemoteSecretFiles
} from './remote-files'
import { selectResourcePlacement } from './orchestrator'
import { joinCommand, shellQuote } from './shell'

const RESOURCE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/
const NETWORK_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const NETWORK_ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const DATABASE_NAME_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/
const BUCKET_NAME_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/
const MINIO_IMAGE = 'bitnamilegacy/minio:latest'
const S3_REGION = 'us-east-1'
const MINIO_DATA_PATH = '/bitnami/minio/data'
const POSTGRES_DEFAULT_VERSION = 17
const POSTGRES_SUPPORTED_VERSIONS = new Set([17])
const POSTGRES_SUPPORTED_ARCHES = ['amd64', 'arm64']
const POSTGRES_ADMIN_USERNAME = 'fleet_admin'
const POSTGRES_APP_USERNAME = 'fleet_app'
const POSTGRES_SECRETS_PATH = '/run/secrets'
const POSTGRES_PASSWORD_FILE = `${POSTGRES_SECRETS_PATH}/postgres-password`
const POSTGRES_PGPASS_FILE = `${POSTGRES_SECRETS_PATH}/app.pgpass`
const MIN_REMOTE_PORT = 15432
const MAX_REMOTE_PORT = 15532
const DEFAULT_ESTIMATED_STORAGE_GB = 2
const STORAGE_HEADROOM_GB = 0.5
const READY_TIMEOUT_MS = 120_000
const READY_POLL_MS = 1000
const IMAGE_PULL_TIMEOUT_MS = 180_000
const S3_TIMEOUT_MS = 20_000
const MAX_S3_RESPONSE_BYTES = 20 * 1024 * 1024
const MAX_OBJECT_BYTES = 10 * 1024 * 1024
const MAX_SQL_BYTES = 50_000
const MAX_SQL_OUTPUT_CHARS = 100_000
const SQL_STATEMENT_TIMEOUT_MS = 30_000
const MAX_KEY_LENGTH = 1024
const BACKUP_OPERATION_TIMEOUT_MS = 10 * 60 * 1000
const BACKUP_ID_PATTERN = /^[a-f0-9-]{36}$/i
const BACKUP_KIND_MANUAL = 'manual'
const BACKUP_KIND_PRE_RESTORE = 'pre-restore'

interface PostgresTemplate {
  version: number
  image: string
  dataTarget: string
}

const POSTGRES_TEMPLATES: Record<number, PostgresTemplate> = {
  16: {
    version: 16,
    image: 'postgres:16-alpine',
    dataTarget: '/var/lib/postgresql/data'
  },
  17: {
    version: 17,
    image: 'postgres:17-alpine',
    dataTarget: '/var/lib/postgresql/data'
  },
  18: {
    version: 18,
    image: 'postgres:18-alpine',
    // PostgreSQL 18+ official images changed the volume layout; mount the
    // parent directory so PGDATA (/var/lib/postgresql/<major>/docker) persists.
    dataTarget: '/var/lib/postgresql'
  }
}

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
  version?: number
  imageDigest?: string
  containerId?: string
  cpus?: number
  memoryMb?: number
  estimatedStorageGb?: number
  networkName?: string
  networkAlias?: string
  hostPort?: number
  consolePort?: number
  secretDir?: string
  tunnelEnabled?: boolean
  tunnelId?: string
  localPort?: number
  createdAt: string
  updatedAt: string
  lastError?: string
  encryptedCredentials?: string
  postgres?: {
    username: string
    database: string
    appUsername?: string
    appRoleInitialized?: boolean
  }
}

interface ResourceStore {
  version: 1
  resources: StoredResource[]
}

interface BackupRecord extends DatabaseBackupInfo {}

interface BackupManifest {
  version: 1
  backups: BackupRecord[]
}

interface ResourceCredentials {
  password?: string
  appPassword?: string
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

interface DatabaseOptions {
  databaseName?: string
  version?: number
  estimatedStorageGb?: number
  adminPassword?: string
  appPassword?: string
  error?: string
}

function validateDatabaseOptions(raw: ResourceCreateDatabaseRequest): DatabaseOptions {
  let databaseName: string | undefined
  if (typeof raw.databaseName === 'string' && raw.databaseName.trim()) {
    databaseName = raw.databaseName.trim()
    if (!DATABASE_NAME_PATTERN.test(databaseName)) {
      return {
        error:
          'The PostgreSQL database name must start with a lowercase letter or underscore and contain only lowercase letters, digits and underscores (63 characters max).'
      }
    }
  }

  let version = POSTGRES_DEFAULT_VERSION
  if (raw.version !== undefined) {
    if (typeof raw.version !== 'number' || !Number.isInteger(raw.version)) {
      return { error: 'PostgreSQL version must be a whole number.' }
    }
    if (!POSTGRES_SUPPORTED_VERSIONS.has(raw.version)) {
      return {
        error: `Unsupported PostgreSQL version. Supported versions: ${[
          ...POSTGRES_SUPPORTED_VERSIONS
        ].join(', ')}.`
      }
    }
    version = raw.version
  }

  let estimatedStorageGb = DEFAULT_ESTIMATED_STORAGE_GB
  if (raw.estimatedStorageGb !== undefined) {
    if (
      typeof raw.estimatedStorageGb !== 'number' ||
      !Number.isFinite(raw.estimatedStorageGb) ||
      raw.estimatedStorageGb <= 0 ||
      raw.estimatedStorageGb > 100_000
    ) {
      return { error: 'Estimated storage must be a positive number of gigabytes.' }
    }
    estimatedStorageGb = raw.estimatedStorageGb
  }

  let adminPassword: string | undefined
  if (raw.adminPassword !== undefined && raw.adminPassword !== '') {
    if (typeof raw.adminPassword !== 'string') {
      return { error: 'The administrator password is invalid.' }
    }
    if (
      raw.adminPassword.length < 8 ||
      raw.adminPassword.length > 128 ||
      /[\u0000\r\n]/.test(raw.adminPassword)
    ) {
      return {
        error: 'The administrator password must be 8–128 characters and cannot contain new lines.'
      }
    }
    adminPassword = raw.adminPassword
  }

  let appPassword: string | undefined
  if (raw.appPassword !== undefined && raw.appPassword !== '') {
    if (typeof raw.appPassword !== 'string') {
      return { error: 'The application password is invalid.' }
    }
    if (
      raw.appPassword.length < 8 ||
      raw.appPassword.length > 128 ||
      /[\u0000\r\n]/.test(raw.appPassword)
    ) {
      return {
        error: 'The application password must be 8–128 characters and cannot contain new lines.'
      }
    }
    appPassword = raw.appPassword
  }

  return { databaseName, version, estimatedStorageGb, adminPassword, appPassword }
}

function getPostgresTemplate(resource: StoredResource): PostgresTemplate {
  if (resource.version !== undefined && POSTGRES_TEMPLATES[resource.version]) {
    return POSTGRES_TEMPLATES[resource.version]
  }
  const match = resource.image.match(/^postgres:(\d+)/)
  const parsed = match ? Number.parseInt(match[1], 10) : POSTGRES_DEFAULT_VERSION
  return POSTGRES_TEMPLATES[parsed] ?? POSTGRES_TEMPLATES[POSTGRES_DEFAULT_VERSION]
}

function escapeSqlLiteral(value: string): string {
  return value.replace(/'/g, "''")
}

function escapeSqlIdentifier(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

function escapePgpass(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/:/g, '\\:')
}

function postgresAppIdentity(
  resource: StoredResource,
  credentials: ResourceCredentials
): { username?: string; password?: string; legacy: boolean } {
  if (!resource.postgres) return { legacy: true }
  if (resource.postgres.appUsername) {
    return {
      username: resource.postgres.appUsername,
      password: credentials.appPassword ?? credentials.password,
      legacy: false
    }
  }
  return {
    username: resource.postgres.username,
    password: credentials.password,
    legacy: true
  }
}

function buildAppRoleSql(resource: StoredResource, credentials: ResourceCredentials): string {
  const identity = postgresAppIdentity(resource, credentials)
  if (!identity.username || !identity.password || !resource.postgres) {
    throw new Error('The application role credentials are unavailable.')
  }
  const appRole = escapeSqlIdentifier(identity.username)
  const database = escapeSqlIdentifier(resource.postgres.database)
  return `DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${escapeSqlLiteral(
    identity.username
  )}') THEN
    CREATE ROLE ${appRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '${escapeSqlLiteral(
      identity.password
    )}';
  END IF;
END
$$;
GRANT CONNECT ON DATABASE ${database} TO ${appRole};
GRANT USAGE, CREATE ON SCHEMA public TO ${appRole};
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO ${appRole};
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO ${appRole};
`
}

async function writePostgresSecretFiles(
  resource: StoredResource,
  credentials: ResourceCredentials
): Promise<{ ok: boolean; dir?: string; paths?: Record<string, string>; error?: string }> {
  if (!resource.postgres || !credentials.password) {
    return { ok: false, error: 'The PostgreSQL credentials are unavailable.' }
  }
  const identity = postgresAppIdentity(resource, credentials)
  if (!identity.username || !identity.password) {
    return { ok: false, error: 'The application role credentials are unavailable.' }
  }
  const pgpass = `127.0.0.1:5432:${resource.postgres.database}:${identity.username}:${escapePgpass(
    identity.password
  )}\n`
  const result = await writeRemoteSecretFiles(resource.deviceId, resource.id, [
    { name: 'postgres-password', content: credentials.password },
    { name: 'app.pgpass', content: pgpass }
  ])
  if (!result.ok || !result.dir) {
    return { ok: false, error: result.error ?? 'Unable to store database credentials on the device.' }
  }
  resource.secretDir = result.dir
  return { ok: true, dir: result.dir, paths: result.paths }
}

async function hardenPostgresHostAuth(
  resource: StoredResource
): Promise<{ ok: boolean; error?: string }> {
  if (!resource.postgres) return { ok: false, error: 'The PostgreSQL resource metadata is missing.' }
  // The official image initializes host connections from 127.0.0.1/32 and
  // ::1/128 as trust. Since Fleet publishes the port on host loopback and
  // tunnels to it, require password authentication for TCP connections too.
  const script =
    'sed -i -E ' +
    `'s#^(host[[:space:]]+all[[:space:]]+all[[:space:]]+127\\.0\\.0\\.1/32[[:space:]]+)trust#\\1scram-sha-256#; ` +
    `s#^(host[[:space:]]+all[[:space:]]+all[[:space:]]+::1/128[[:space:]]+)trust#\\1scram-sha-256#' ` +
    '"$PGDATA/pg_hba.conf"'
  const patched = await execDocker(
    resource.deviceId,
    ['exec', resource.containerName, 'sh', '-c', script],
    15_000
  )
  if (!patched.ok || patched.code !== 0) {
    const detail = [patched.stderr?.trim(), patched.error?.trim()].filter(Boolean).join('\n')
    return { ok: false, error: detail || 'Unable to update PostgreSQL host authentication rules.' }
  }
  const reloaded = await execDocker(
    resource.deviceId,
    [
      'exec',
      resource.containerName,
      'psql',
      '-U',
      resource.postgres.username,
      '-d',
      resource.postgres.database,
      '-tAc',
      'SELECT pg_reload_conf()'
    ],
    15_000
  )
  if (!reloaded.ok || reloaded.code !== 0) {
    const detail = [reloaded.stderr?.trim(), reloaded.error?.trim()].filter(Boolean).join('\n')
    return { ok: false, error: detail || 'Unable to reload PostgreSQL configuration.' }
  }
  return { ok: true }
}

async function initializePostgresAppRole(
  resource: StoredResource,
  credentials: ResourceCredentials
): Promise<{ ok: boolean; error?: string }> {
  if (!resource.postgres) return { ok: false, error: 'The PostgreSQL resource metadata is missing.' }
  let sql: string
  try {
    sql = buildAppRoleSql(resource, credentials)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Invalid role SQL.' }
  }
  const written = await writeRemoteSecretFiles(resource.deviceId, resource.id, [
    { name: 'init-app-role.sql', content: sql }
  ])
  if (!written.ok || !written.dir || !written.paths?.['init-app-role.sql']) {
    return { ok: false, error: written.error ?? 'Unable to write the role initialization file.' }
  }
  const sqlPath = written.paths['init-app-role.sql']
  const command =
    `docker exec -i ${shellQuote(resource.containerName)} psql -U ${shellQuote(
      resource.postgres.username
    )} -d ${shellQuote(resource.postgres.database)} -v ON_ERROR_STOP=1 -X -q < ${shellQuote(
      sqlPath
    )}`
  try {
    const result = await execOnDevice(resource.deviceId, command, { timeoutMs: 30_000 })
    if (!result.ok || result.code !== 0) {
      const detail = [result.stderr?.trim(), result.stdout?.trim(), result.error?.trim()]
        .filter(Boolean)
        .join('\n')
      return { ok: false, error: detail || 'Unable to create the application role.' }
    }
    return { ok: true }
  } finally {
    await execOnDevice(resource.deviceId, `rm -f -- ${shellQuote(sqlPath)}`, {
      timeoutMs: 10_000
    }).catch(() => undefined)
  }
}

async function verifyPostgresConnection(
  resource: StoredResource,
  credentials: ResourceCredentials
): Promise<{ ok: boolean; error?: string }> {
  if (!resource.postgres) return { ok: false, error: 'The PostgreSQL resource metadata is missing.' }
  const identity = postgresAppIdentity(resource, credentials)
  if (!identity.username) return { ok: false, error: 'The application role is not configured.' }
  const args = identity.legacy
    ? [
        'exec',
        resource.containerName,
        'psql',
        '-U',
        resource.postgres.username,
        '-d',
        resource.postgres.database,
        '-tAc',
        'SELECT 1'
      ]
    : [
        'exec',
        '-e',
        `PGPASSFILE=${POSTGRES_PGPASS_FILE}`,
        resource.containerName,
        'psql',
        '-h',
        '127.0.0.1',
        '-p',
        '5432',
        '-U',
        identity.username,
        '-d',
        resource.postgres.database,
        '-tAc',
        'SELECT 1'
      ]
  const result = await execDocker(resource.deviceId, args, 20_000)
  if (!result.ok || result.code !== 0) {
    const detail = [result.stderr?.trim(), result.error?.trim(), result.stdout?.trim()]
      .filter(Boolean)
      .join('\n')
    return { ok: false, error: detail || 'Authenticated connectivity check failed.' }
  }
  const output = (result.stdout ?? '').trim()
  if (!output.split(/\r?\n/).some((line) => line.trim() === '1')) {
    return { ok: false, error: 'Authenticated connectivity check returned an unexpected result.' }
  }
  return { ok: true }
}

function parsePublishedHostPorts(text: string | undefined): Set<number> {
  const ports = new Set<number>()
  const pattern = /:(\d+)->/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text ?? '')) !== null) {
    const port = Number.parseInt(match[1], 10)
    if (Number.isInteger(port)) ports.add(port)
  }
  return ports
}

async function hostListeningPorts(deviceId: string): Promise<Set<number>> {
  const result = await execOnDevice(deviceId, 'ss -ltnH 2>/dev/null || true', {
    timeoutMs: 8_000
  })
  const ports = new Set<number>()
  if (!result.ok) return ports
  for (const line of (result.stdout ?? '').split(/\r?\n/)) {
    const match = line.match(/:(\d+)\s/)
    if (match) {
      const port = Number.parseInt(match[1], 10)
      if (Number.isInteger(port)) ports.add(port)
    }
  }
  return ports
}

async function allocateRemotePort(
  deviceId: string,
  preferred?: number
): Promise<{ port?: number; error?: string }> {
  const used = new Set<number>()
  const dockerPorts = await execDocker(deviceId, ['ps', '-a', '--format', '{{.Ports}}'], 10_000)
  if (dockerPorts.ok) {
    for (const port of parsePublishedHostPorts(dockerPorts.stdout)) used.add(port)
  }
  for (const port of await hostListeningPorts(deviceId)) used.add(port)
  if (
    typeof preferred === 'number' &&
    Number.isInteger(preferred) &&
    preferred >= 1024 &&
    preferred <= 65535 &&
    !used.has(preferred)
  ) {
    return { port: preferred }
  }
  for (let port = MIN_REMOTE_PORT; port <= MAX_REMOTE_PORT; port += 1) {
    if (!used.has(port)) return { port }
  }
  return {
    error: `No free loopback port is available on the device between ${MIN_REMOTE_PORT} and ${MAX_REMOTE_PORT}.`
  }
}

function parseImageInspect(stdout: string | undefined): {
  imageId?: string
  digestRef?: string
} {
  try {
    const parsed = JSON.parse(stdout ?? '[]') as unknown
    if (!Array.isArray(parsed) || parsed.length === 0) return {}
    const first = parsed[0] as { Id?: string; RepoDigests?: string[] | null }
    const imageId = typeof first.Id === 'string' ? first.Id : undefined
    const repoDigests = Array.isArray(first.RepoDigests) ? first.RepoDigests : []
    const digestRef = repoDigests.find((item) => /^[^@]+@sha256:[0-9a-f]{64}$/i.test(item))
    return { imageId, digestRef }
  } catch {
    return {}
  }
}

async function inspectImageOnDevice(
  deviceId: string,
  image: string
): Promise<{ exists: boolean; imageId?: string; digestRef?: string; error?: string }> {
  const result = await execDocker(deviceId, ['image', 'inspect', image], 15_000)
  if (!result.ok || result.code !== 0) {
    const detail = [result.stderr?.trim(), result.error?.trim()].filter(Boolean).join('\n')
    if (/no such image|no such object|not found/i.test(detail)) return { exists: false }
    return { exists: false, error: detail || 'Unable to inspect the Docker image.' }
  }
  const parsed = parseImageInspect(result.stdout)
  return { exists: true, imageId: parsed.imageId, digestRef: parsed.digestRef }
}

async function ensurePostgresImage(
  deviceId: string,
  template: PostgresTemplate,
  storedDigest?: string
): Promise<{ ok: boolean; imageRef?: string; digestRef?: string; imageId?: string; error?: string }> {
  if (storedDigest) {
    const existing = await inspectImageOnDevice(deviceId, storedDigest)
    if (existing.exists) {
      return {
        ok: true,
        imageRef: storedDigest,
        digestRef: storedDigest,
        imageId: existing.imageId
      }
    }
  }
  const pull = await execDocker(deviceId, ['pull', template.image], IMAGE_PULL_TIMEOUT_MS)
  if (!pull.ok || pull.code !== 0) {
    const detail = [pull.stderr?.trim(), pull.stdout?.trim(), pull.error?.trim()]
      .filter(Boolean)
      .join('\n')
    return {
      ok: false,
      error: `Unable to pull the PostgreSQL image “${template.image}”: ${
        detail || 'Docker pull failed.'
      }`
    }
  }
  const inspected = await inspectImageOnDevice(deviceId, template.image)
  if (!inspected.exists || inspected.error) {
    return { ok: false, error: inspected.error ?? `Unable to inspect “${template.image}” after pulling.` }
  }
  return {
    ok: true,
    imageRef: inspected.digestRef ?? template.image,
    digestRef: inspected.digestRef ?? inspected.imageId,
    imageId: inspected.imageId
  }
}

async function createPostgresVolume(resource: StoredResource): Promise<{ ok: boolean; error?: string }> {
  const inspect = await execDocker(resource.deviceId, ['volume', 'inspect', resource.volumeName], 10_000)
  if (inspect.ok && inspect.code === 0) {
    return {
      ok: false,
      error: `A Docker volume named “${resource.volumeName}” already exists. Remove it or choose another name.`
    }
  }
  if (!inspect.ok) {
    const detail = [inspect.stderr?.trim(), inspect.error?.trim()].filter(Boolean).join('\n')
    if (!/no such volume|not found/i.test(detail)) {
      return { ok: false, error: detail || 'Unable to check for an existing data volume.' }
    }
  }
  const created = await execDocker(
    resource.deviceId,
    [
      'volume',
      'create',
      '--label',
      `fleet.resource.id=${resource.id}`,
      '--label',
      'fleet.resource.type=database',
      resource.volumeName
    ],
    20_000
  )
  if (!created.ok || created.code !== 0) {
    const detail = [created.stderr?.trim(), created.error?.trim()].filter(Boolean).join('\n')
    return { ok: false, error: detail || `Unable to create the data volume “${resource.volumeName}”.` }
  }
  return { ok: true }
}

async function ensurePostgresVolumeExists(
  resource: StoredResource
): Promise<{ ok: boolean; error?: string }> {
  const inspect = await execDocker(resource.deviceId, ['volume', 'inspect', resource.volumeName], 10_000)
  if (inspect.ok && inspect.code === 0) return { ok: true }
  const detail = [inspect.stderr?.trim(), inspect.error?.trim()].filter(Boolean).join('\n')
  if (/no such volume|not found/i.test(detail)) {
    return {
      ok: false,
      error: `The persistent data volume “${resource.volumeName}” is missing, so the database cannot be recreated without losing data.`
    }
  }
  return { ok: false, error: detail || 'Unable to inspect the persistent data volume.' }
}

async function getPostgresStorageUsageMb(resource: StoredResource): Promise<number | undefined> {
  const template = getPostgresTemplate(resource)
  const result = await execDocker(
    resource.deviceId,
    ['exec', resource.containerName, 'du', '-sk', template.dataTarget],
    8_000
  )
  if (!result.ok || result.code !== 0) return undefined
  const match = (result.stdout ?? '').trim().match(/^(\d+)/)
  if (!match) return undefined
  const kb = Number.parseInt(match[1], 10)
  if (!Number.isFinite(kb)) return undefined
  return Math.max(0, Math.round(kb / 1024))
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

async function saveResourceRecord(resource: StoredResource): Promise<void> {
  resource.updatedAt = nowIso()
  await withStoreLock(async () => {
    const latest = await readStore()
    const index = latest.resources.findIndex((item) => item.id === resource.id)
    if (index >= 0) {
      latest.resources[index] = resource
      await writeStore(latest)
    }
  })
}

async function removeResourceRecord(resourceId: string): Promise<void> {
  await withStoreLock(async () => {
    const latest = await readStore()
    latest.resources = latest.resources.filter((item) => item.id !== resourceId)
    await writeStore(latest)
  })
}

function findResourceTunnel(resource: StoredResource) {
  if (!resource.hostPort) return undefined
  return listTunnels().find(
    (tunnel) =>
      tunnel.deviceId === resource.deviceId &&
      tunnel.remotePort === resource.hostPort &&
      tunnel.remoteHost === '127.0.0.1'
  )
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
  if (resource.containerId) view.containerId = resource.containerId
  if (resource.imageDigest) view.imageDigest = resource.imageDigest
  if (resource.estimatedStorageGb !== undefined) {
    view.estimatedStorageGb = resource.estimatedStorageGb
  }
  if (resource.kind === 'postgres') {
    view.version = getPostgresTemplate(resource).version
  }

  // Inspect current container state/health.
  if (getDeviceStatus(resource.deviceId).state !== 'connected') {
    view.state = 'offline'
    view.status = 'unreachable'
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
          '{{.Id}}|{{.State.Status}}|{{with index .State "Health"}}{{.Status}}{{end}}',
          resource.containerName
        ],
        12_000
      )
      if (!result.ok) {
        const detail = [result.stderr?.trim(), result.error?.trim()].filter(Boolean).join('\n')
        if (/no such (object|container)|not found/i.test(detail)) {
          view.state = 'missing'
          view.status = 'container removed'
          view.lastError =
            view.lastError ??
            'The database container is not present. Use Recreate to restore it using the existing data volume.'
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
        const [idRaw, statusRaw, healthRaw] = line.split('|')
        const containerId = (idRaw ?? '').trim()
        if (containerId && containerId !== resource.containerId) {
          resource.containerId = containerId
          view.containerId = containerId
        }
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
      await saveResourceRecord(resource)
    }
  }

  const credentials = decryptCredentials(resource)
  const connected = getDeviceStatus(resource.deviceId).state === 'connected'

  if (resource.kind === 'postgres' && resource.postgres && credentials?.password) {
    const identity = postgresAppIdentity(resource, credentials)
    const username = identity.username ?? resource.postgres.username
    const password = identity.password ?? credentials.password
    const database = resource.postgres.database
    const ready = view.state === 'running' && (!view.health || view.health === 'healthy')
    view.postgres = {
      username,
      database,
      password,
      ready,
      tunnelOpen: false
    }
    if (resource.networkAlias) {
      view.postgres.aliasConnectionString = `postgresql://${encodeURIComponent(
        username
      )}:${encodeURIComponent(password)}@${resource.networkAlias}:5432/${encodeURIComponent(
        database
      )}?sslmode=disable`
    }

    // Local access is explicit: a tunnel stays open only when requested and is
    // recreated automatically after the device reconnects.
    let tunnel = findResourceTunnel(resource)
    if (
      !tunnel &&
      resource.tunnelEnabled &&
      connected &&
      view.state === 'running' &&
      resource.hostPort
    ) {
      const reopened = await openTunnel(
        resource.deviceId,
        resource.hostPort,
        '127.0.0.1',
        resource.localPort ?? 0
      ).catch(() => ({ ok: false as const }))
      if (reopened.ok && reopened.tunnel) {
        tunnel = reopened.tunnel
        resource.tunnelId = reopened.tunnel.id
        resource.localPort = reopened.tunnel.localPort
        await saveResourceRecord(resource)
      }
    }
    if (tunnel) {
      if (resource.tunnelId !== tunnel.id || resource.localPort !== tunnel.localPort) {
        resource.tunnelId = tunnel.id
        resource.localPort = tunnel.localPort
        await saveResourceRecord(resource)
      }
      view.tunnelOpen = true
      view.postgres.tunnelOpen = true
      view.postgres.localPort = tunnel.localPort
      view.postgres.connectionString = `postgresql://${encodeURIComponent(
        username
      )}:${encodeURIComponent(password)}@127.0.0.1:${tunnel.localPort}/${encodeURIComponent(
        database
      )}?sslmode=disable`
    }

    if (view.state === 'running') {
      const usage = await getPostgresStorageUsageMb(resource)
      if (usage !== undefined) view.storageUsageMb = usage
      const estimated = resource.estimatedStorageGb
      if (estimated !== undefined && usage !== undefined) {
        const estimatedMb = estimated * 1024
        if (usage >= estimatedMb * 0.9) {
          view.storageWarning = `Database storage usage (${usage} MB) is close to the estimated ${estimated} GB allocation.`
        }
      }
      if (
        typeof device?.freeDiskGb === 'number' &&
        device.freeDiskGb < Math.max(1, (estimated ?? 0) * 0.1)
      ) {
        view.storageWarning = `Host disk space is low: ${device.freeDiskGb} GB free on ${view.deviceName}.`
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
  let postgresSecrets: { dir?: string } | undefined
  let imageRef = resource.image

  if (resource.kind === 'postgres') {
    const template = getPostgresTemplate(resource)
    const image = await ensurePostgresImage(resource.deviceId, template, resource.imageDigest)
    if (!image.ok || !image.imageRef) {
      return { ok: false, error: image.error ?? 'Unable to prepare the PostgreSQL image.' }
    }
    imageRef = image.imageRef
    resource.image = template.image
    resource.imageDigest = image.digestRef ?? image.imageRef
    const secrets = await writePostgresSecretFiles(resource, credentials)
    if (!secrets.ok) {
      return { ok: false, error: secrets.error ?? 'Unable to store database credentials.' }
    }
    postgresSecrets = secrets
  }

  const config: ContainerConfig = {
    image: imageRef,
    name: resource.containerName,
    restartPolicy: 'unless-stopped',
    publishExposedPort: false,
    labels: {
      'fleet.resource': resource.kind,
      'fleet.resource.id': resource.id,
      'fleet.resource.name': resource.slug
    }
  }
  if (resource.kind === 'postgres') {
    config.labels = { ...config.labels, 'fleet.resource.type': 'database' }
  }
  if (resource.cpus !== undefined) config.cpus = resource.cpus
  if (resource.memoryMb !== undefined) config.memoryMb = resource.memoryMb
  if (resource.networkName) {
    config.network = {
      name: resource.networkName,
      alias: resource.networkAlias || resource.slug
    }
  }

  if (resource.kind === 'postgres') {
    if (!resource.postgres || !credentials.password || !postgresSecrets?.dir) {
      return { ok: false, error: 'The database credentials are unavailable; recreate the resource.' }
    }
    const template = getPostgresTemplate(resource)
    const portResult = await allocateRemotePort(resource.deviceId, resource.hostPort)
    if (!portResult.port) {
      return { ok: false, error: portResult.error ?? 'Unable to allocate a loopback port.' }
    }
    resource.hostPort = portResult.port
    const passwordPath = posix.join(postgresSecrets.dir, 'postgres-password')
    const pgpassPath = posix.join(postgresSecrets.dir, 'app.pgpass')
    config.volumes = [
      { source: resource.volumeName, target: template.dataTarget },
      { source: passwordPath, target: POSTGRES_PASSWORD_FILE, readOnly: true },
      { source: pgpassPath, target: POSTGRES_PGPASS_FILE, readOnly: true }
    ]
    config.env = [
      { key: 'POSTGRES_USER', value: resource.postgres.username },
      { key: 'POSTGRES_DB', value: resource.postgres.database },
      { key: 'POSTGRES_PASSWORD_FILE', value: POSTGRES_PASSWORD_FILE }
    ]
    config.ports = [
      { hostIp: '127.0.0.1', hostPort: resource.hostPort, containerPort: 5432, protocol: 'tcp' }
    ]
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
    config.volumes = [{ source: resource.volumeName, target: MINIO_DATA_PATH }]
    config.env = [
      { key: 'MINIO_ROOT_USER', value: credentials.accessKey },
      { key: 'MINIO_ROOT_PASSWORD', value: credentials.secretKey }
    ]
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
  if (created.containerId) resource.containerId = created.containerId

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
  if (resource.kind === 'postgres' && resource.postgres) {
    const hardened = await hardenPostgresHostAuth(resource)
    if (!hardened.ok) {
      return {
        ok: false,
        error: hardened.error ?? 'Unable to secure PostgreSQL host authentication.'
      }
    }
    if (!resource.postgres.appRoleInitialized) {
      const initialized = await initializePostgresAppRole(resource, credentials)
      if (!initialized.ok) {
        return {
          ok: false,
          error: initialized.error ?? 'Unable to create the application database role.'
        }
      }
      const verified = await verifyPostgresConnection(resource, credentials)
      if (!verified.ok) {
        return {
          ok: false,
          error: `The database started, but authenticated application connectivity failed: ${
            verified.error ?? 'unknown error'
          }`
        }
      }
      resource.postgres.appRoleInitialized = true
    }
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
  await removeRemoteSecretDir(resource.deviceId, resource.secretDir)
}

async function createResource(
  kind: ManagedResourceKind,
  request: ResourceCreateDatabaseRequest | ResourceCreateStorageRequest
): Promise<ResourceCreateResult> {
  return withResourceLock(async () => {
    const validation = validateCommonRequest(request)
    if (validation.error || !validation.name) {
      return { ok: false, error: validation.error ?? 'Invalid resource request.' }
    }
    const { name, networkName, networkAlias, cpus, memoryMb } = validation
    const isPostgres = kind === 'postgres'
    const databaseOptions = isPostgres
      ? validateDatabaseOptions(request as ResourceCreateDatabaseRequest)
      : {}
    if (databaseOptions.error) return { ok: false, error: databaseOptions.error }

    const store = await readStore()
    if (store.resources.some((item) => item.name.toLowerCase() === name.toLowerCase())) {
      return { ok: false, error: `A managed resource named “${name}” already exists.` }
    }

    let deviceId = validation.deviceId
    if (isPostgres) {
      const requestedDevice =
        deviceId && deviceId.toLowerCase() !== 'auto' ? deviceId : undefined
      const estimatedStorageGb =
        databaseOptions.estimatedStorageGb ?? DEFAULT_ESTIMATED_STORAGE_GB
      const placement = await selectResourcePlacement({
        appliesTo: 'databases',
        deviceId: requestedDevice,
        cpus,
        memoryMb,
        estimatedStorageGb: estimatedStorageGb + STORAGE_HEADROOM_GB,
        supportedArches: POSTGRES_SUPPORTED_ARCHES
      })
      if (!placement.ok || !placement.deviceId) {
        const message = placement.error ?? 'No eligible device can host the database.'
        if (/policy/i.test(message)) {
          await logActivity({
            category: 'policy',
            level: 'warning',
            title: 'Database provisioning blocked by policy',
            detail: message,
            related: {
              ...(deviceId && deviceId !== 'auto' ? { deviceId } : {}),
              resourceName: name
            }
          })
        }
        return { ok: false, error: message }
      }
      deviceId = placement.deviceId
    } else if (!deviceId) {
      return { ok: false, error: 'Select a device for the resource.' }
    }

    const device = await getPairedDeviceById(deviceId)
    if (!device) return { ok: false, error: 'The selected device is no longer paired.' }
    const dockerError = await ensureDeviceDocker(deviceId)
    if (dockerError) return { ok: false, error: dockerError }

    if (!isPostgres) {
      const totalMemoryMb =
        typeof device.totalMemGb === 'number' && device.totalMemGb > 0
          ? Math.round(device.totalMemGb * 1024)
          : undefined
      const policyCheck = await checkResourcePolicies({
        deviceId,
        appliesTo: 'storage',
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
    let template: PostgresTemplate | undefined
    if (isPostgres) {
      template = POSTGRES_TEMPLATES[databaseOptions.version ?? POSTGRES_DEFAULT_VERSION]
      const database =
        databaseOptions.databaseName ?? `app_${slug.replace(/-/g, '_')}`.slice(0, 63)
      const adminPassword =
        databaseOptions.adminPassword ?? randomBytes(24).toString('hex')
      const appPassword = databaseOptions.appPassword ?? randomBytes(24).toString('hex')
      credentials = { password: adminPassword, appPassword }
      postgres = {
        username: POSTGRES_ADMIN_USERNAME,
        database,
        appUsername: POSTGRES_APP_USERNAME,
        appRoleInitialized: false
      }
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
      image: template ? template.image : MINIO_IMAGE,
      createdAt: now,
      updatedAt: now,
      encryptedCredentials
    }
    if (cpus !== undefined) resource.cpus = cpus
    if (memoryMb !== undefined) resource.memoryMb = memoryMb
    if (networkName) resource.networkName = networkName
    if (networkAlias) resource.networkAlias = networkAlias
    if (postgres) resource.postgres = postgres
    if (template) {
      resource.version = template.version
      resource.estimatedStorageGb =
        databaseOptions.estimatedStorageGb ?? DEFAULT_ESTIMATED_STORAGE_GB
      const image = await ensurePostgresImage(deviceId, template)
      if (!image.ok || !image.imageRef) {
        return { ok: false, error: image.error ?? 'Unable to pull the PostgreSQL image.' }
      }
      resource.imageDigest = image.digestRef ?? image.imageRef
      const volumeCreated = await createPostgresVolume(resource)
      if (!volumeCreated.ok) {
        return { ok: false, error: volumeCreated.error ?? 'Unable to create the data volume.' }
      }
    }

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
          ? `PostgreSQL ${template?.version ?? POSTGRES_DEFAULT_VERSION} database “${name}” is ready on ${device.name}.`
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
    if (
      ![
        'start',
        'stop',
        'restart',
        'recreate',
        'remove',
        'remove-instance',
        'delete-data',
        'open-tunnel',
        'close-tunnel',
        'test-connection'
      ].includes(action)
    ) {
      return { ok: false, error: 'Unsupported resource action.' }
    }

    const store = await readStore()
    const resource = store.resources.find((item) => item.id === resourceId)
    if (!resource) return { ok: false, error: 'The managed resource was not found.' }

    if (action === 'open-tunnel') {
      if (!resource.hostPort) {
        return { ok: false, error: 'The resource has no loopback port to tunnel to.' }
      }
      if (getDeviceStatus(resource.deviceId).state !== 'connected') {
        return { ok: false, error: offlineMessage(resource.deviceId) }
      }
      const existing = findResourceTunnel(resource)
      if (existing) {
        resource.tunnelEnabled = true
        resource.tunnelId = existing.id
        resource.localPort = existing.localPort
        await saveResourceRecord(resource)
        return { ok: true, resource: await buildResourceView(resource) }
      }
      let opened = await openTunnel(
        resource.deviceId,
        resource.hostPort,
        '127.0.0.1',
        resource.localPort ?? 0
      )
      if (!opened.ok && resource.localPort) {
        opened = await openTunnel(resource.deviceId, resource.hostPort, '127.0.0.1', 0)
      }
      if (!opened.ok || !opened.tunnel) {
        return { ok: false, error: opened.error ?? 'Unable to open the local SSH tunnel.' }
      }
      resource.tunnelEnabled = true
      resource.tunnelId = opened.tunnel.id
      resource.localPort = opened.tunnel.localPort
      await saveResourceRecord(resource)
      return { ok: true, resource: await buildResourceView(resource) }
    }

    if (action === 'close-tunnel') {
      const tunnel = resource.tunnelId
        ? listTunnels().find((item) => item.id === resource.tunnelId)
        : findResourceTunnel(resource)
      if (tunnel) closeTunnel(tunnel.id)
      resource.tunnelEnabled = false
      resource.tunnelId = undefined
      await saveResourceRecord(resource)
      return { ok: true, resource: await buildResourceView(resource) }
    }

    if (action === 'test-connection') {
      if (resource.kind !== 'postgres') {
        return { ok: false, error: 'Connection testing is only available for PostgreSQL databases.' }
      }
      const dockerError = await ensureDeviceDocker(resource.deviceId)
      if (dockerError) return { ok: false, error: dockerError }
      const credentials = decryptCredentials(resource)
      if (!credentials) {
        return { ok: false, error: 'The database credentials could not be decrypted.' }
      }
      const verified = await verifyPostgresConnection(resource, credentials)
      if (!verified.ok) {
        return {
          ok: false,
          resource: await buildResourceView(resource),
          error: verified.error ?? 'The connection test failed.'
        }
      }
      return {
        ok: true,
        resource: await buildResourceView(resource),
        output: 'Authenticated connection test succeeded.'
      }
    }

    if (action === 'remove-instance') {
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
      const tunnel = findResourceTunnel(resource)
      if (tunnel) closeTunnel(tunnel.id)
      resource.containerId = undefined
      resource.tunnelEnabled = false
      resource.tunnelId = undefined
      resource.lastError = undefined
      await saveResourceRecord(resource)
      return {
        ok: true,
        resource: await buildResourceView(resource),
        output: `Container for “${resource.name}” removed. Volume “${resource.volumeName}” and its data were kept.`
      }
    }

    if (action === 'remove' || action === 'delete-data') {
      if (
        request.confirmed !== true ||
        typeof request.confirmName !== 'string' ||
        request.confirmName.trim() !== resource.name
      ) {
        return {
          ok: false,
          error: `Deleting the database permanently removes persistent data. Type the exact resource name “${resource.name}” to confirm.`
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
      const tunnel = findResourceTunnel(resource)
      if (tunnel) closeTunnel(tunnel.id)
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
          await saveResourceRecord(resource)
          return {
            ok: false,
            resource: await buildResourceView(resource),
            error: message
          }
        }
      }

      await removeRemoteSecretDir(resource.deviceId, resource.secretDir)
      await withBackupLock(async () => {
        await fs
          .rm(backupDirFor(resource.id), { recursive: true, force: true })
          .catch(() => undefined)
      })
      await removeResourceRecord(resource.id)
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
        await saveResourceRecord(resource)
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
          await saveResourceRecord(resource)
          return {
            ok: false,
            resource: await buildResourceView(resource),
            error: ready.error ?? 'The resource did not become healthy.'
          }
        }
      }
      resource.lastError = undefined
      await saveResourceRecord(resource)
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
    if (resource.kind === 'postgres') {
      const volumeCheck = await ensurePostgresVolumeExists(resource)
      if (!volumeCheck.ok) {
        return { ok: false, error: volumeCheck.error ?? 'The data volume is missing.' }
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
    if (!recreated.ok) {
      resource.lastError = recreated.error
      await saveResourceRecord(resource)
      return {
        ok: false,
        resource: await buildResourceView(resource),
        error: recreated.error ?? 'Unable to recreate the resource container.'
      }
    }
    resource.lastError = undefined
    await saveResourceRecord(resource)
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
  const credentials = decryptCredentials(resource)
  if (!credentials) {
    return { ok: false, error: 'The database credentials could not be decrypted.' }
  }
  const identity = postgresAppIdentity(resource, credentials)
  if (!identity.username) {
    return { ok: false, error: 'The database application role is not configured.' }
  }
  const psqlArgs = [
    'psql',
    ...(identity.legacy ? [] : ['-h', '127.0.0.1', '-p', '5432']),
    '-U',
    identity.username,
    '-d',
    resource.postgres.database,
    '-v',
    'ON_ERROR_STOP=1',
    '-X',
    '-P',
    'pager=off',
    '-c',
    sql
  ]
  const execPrefix = [
    'exec',
    '-e',
    `PGOPTIONS=-c statement_timeout=${SQL_STATEMENT_TIMEOUT_MS}`,
    ...(identity.legacy ? [] : ['-e', `PGPASSFILE=${POSTGRES_PGPASS_FILE}`]),
    resource.containerName
  ]
  const result = await execDocker(
    resource.deviceId,
    [...execPrefix, ...psqlArgs],
    SQL_STATEMENT_TIMEOUT_MS + 15_000
  )
  let output = [result.stdout?.trim(), result.stderr?.trim()].filter(Boolean).join('\n')
  if (output.length > MAX_SQL_OUTPUT_CHARS) {
    output = `${output.slice(0, MAX_SQL_OUTPUT_CHARS)}\n… output truncated at ${MAX_SQL_OUTPUT_CHARS} characters.`
  }
  if (!result.ok || result.code !== 0) {
    return {
      ok: false,
      output,
      error: output || 'The SQL command failed.'
    }
  }
  return { ok: true, output: output || '(no output)' }
}

// PostgreSQL logical backups ------------------------------------------------

let backupQueue: Promise<void> = Promise.resolve()

function withBackupLock<T>(operation: () => Promise<T>): Promise<T> {
  const run = backupQueue.then(operation, operation)
  backupQueue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

const BACKUP_RESOURCE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

function backupDirFor(resourceId: string): string {
  return join(app.getPath('userData'), 'backups', resourceId)
}

function backupFilePathFor(resourceId: string, backupId: string): string {
  return join(backupDirFor(resourceId), `${backupId}.dump`)
}

function sortBackupRecords(backups: BackupRecord[]): BackupRecord[] {
  return [...backups].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

async function readBackupManifest(resourceId: string): Promise<BackupManifest> {
  try {
    const raw = await fs.readFile(join(backupDirFor(resourceId), 'manifest.json'), 'utf8')
    const parsed = JSON.parse(raw) as Partial<BackupManifest>
    if (parsed && Array.isArray(parsed.backups)) {
      const backups = parsed.backups.filter(
        (item): item is BackupRecord =>
          Boolean(item) &&
          typeof item.id === 'string' &&
          typeof item.resourceId === 'string' &&
          typeof item.createdAt === 'string'
      )
      return { version: 1, backups: sortBackupRecords(backups) }
    }
  } catch {
    // Missing or invalid manifest: treat as no backups.
  }
  return { version: 1, backups: [] }
}

async function writeBackupManifest(resourceId: string, manifest: BackupManifest): Promise<void> {
  const dir = backupDirFor(resourceId)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  await fs.chmod(dir, 0o700).catch(() => undefined)
  const path = join(dir, 'manifest.json')
  const tempPath = `${path}.${process.pid}.tmp`
  await fs.writeFile(tempPath, JSON.stringify(manifest, null, 2), { mode: 0o600 })
  await fs.rename(tempPath, path)
  await fs.chmod(path, 0o600).catch(() => undefined)
}

function toBackupInfo(backup: BackupRecord): DatabaseBackupInfo {
  return { ...backup }
}

async function findPostgresResource(
  resourceId: string
): Promise<{ resource?: StoredResource; error?: string }> {
  const trimmed = resourceId?.trim() ?? ''
  if (!trimmed) return { error: 'Select a database resource.' }
  const store = await readStore()
  const resource = store.resources.find((item) => item.id === trimmed)
  if (!resource || resource.kind !== 'postgres' || !resource.postgres) {
    return { error: 'The PostgreSQL database resource was not found.' }
  }
  return { resource }
}

async function ensureBackupContainerReady(resource: StoredResource): Promise<string | undefined> {
  const dockerError = await ensureDeviceDocker(resource.deviceId)
  if (dockerError) return dockerError
  const existing = await containerExists(resource.deviceId, resource.containerName)
  if (existing.error) return existing.error
  if (!existing.exists) {
    return `The database container for “${resource.name}” is missing. Use Recreate to restore it before creating or restoring backups.`
  }
  if (existing.resourceId !== resource.id) {
    return `Container “${resource.containerName}” is not managed by this resource.`
  }
  const status = await execDocker(
    resource.deviceId,
    ['inspect', '--format', '{{.State.Status}}', resource.containerName],
    12_000
  )
  if (!status.ok || status.code !== 0) {
    const detail = [status.stderr?.trim(), status.error?.trim()].filter(Boolean).join('\n')
    return detail || 'Unable to inspect the database container.'
  }
  const value = (status.stdout ?? '').trim().toLowerCase()
  if (value !== 'running') {
    return `The database container is ${value || 'not running'}. Start the database before creating or restoring backups.`
  }
  return undefined
}

async function dumpPostgresToRemoteFile(
  resource: StoredResource,
  remotePath: string
): Promise<{ ok: boolean; error?: string }> {
  if (!resource.postgres) return { ok: false, error: 'The database metadata is missing.' }
  const command =
    `${joinCommand([
      'docker',
      'exec',
      resource.containerName,
      'pg_dump',
      '-U',
      resource.postgres.username,
      '-d',
      resource.postgres.database,
      '--format=custom',
      '--no-owner',
      '--no-privileges',
      '--compress=6'
    ])} > ${shellQuote(remotePath)}`
  const result = await execOnDevice(resource.deviceId, command, {
    timeoutMs: BACKUP_OPERATION_TIMEOUT_MS
  })
  if (!result.ok || result.code !== 0) {
    const detail = [result.stderr?.trim(), result.error?.trim(), result.stdout?.trim()]
      .filter(Boolean)
      .join('\n')
    return { ok: false, error: detail || 'pg_dump failed.' }
  }
  return { ok: true }
}

async function restorePostgresFromRemoteFile(
  resource: StoredResource,
  targetDatabase: string,
  remotePath: string
): Promise<{ ok: boolean; error?: string }> {
  if (!resource.postgres) return { ok: false, error: 'The database metadata is missing.' }
  const command =
    `${joinCommand([
      'docker',
      'exec',
      '-i',
      resource.containerName,
      'pg_restore',
      '-U',
      resource.postgres.username,
      '-d',
      targetDatabase,
      '--no-owner',
      '--no-privileges',
      '--exit-on-error'
    ])} < ${shellQuote(remotePath)}`
  const result = await execOnDevice(resource.deviceId, command, {
    timeoutMs: BACKUP_OPERATION_TIMEOUT_MS
  })
  if (!result.ok || result.code !== 0) {
    const detail = [result.stderr?.trim(), result.error?.trim(), result.stdout?.trim()]
      .filter(Boolean)
      .join('\n')
    return { ok: false, error: detail || 'pg_restore failed.' }
  }
  return { ok: true }
}

async function createPostgresDatabase(
  resource: StoredResource,
  database: string
): Promise<{ ok: boolean; error?: string }> {
  if (!resource.postgres) return { ok: false, error: 'The database metadata is missing.' }
  const result = await execDocker(
    resource.deviceId,
    [
      'exec',
      resource.containerName,
      'createdb',
      '-U',
      resource.postgres.username,
      '--owner',
      resource.postgres.username,
      database
    ],
    60_000
  )
  if (!result.ok || result.code !== 0) {
    const detail = [result.stderr?.trim(), result.error?.trim()].filter(Boolean).join('\n')
    return { ok: false, error: detail || `Unable to create database “${database}”.` }
  }
  return { ok: true }
}

async function dropPostgresDatabase(
  resource: StoredResource,
  database: string
): Promise<{ ok: boolean; error?: string }> {
  if (!resource.postgres) return { ok: false, error: 'The database metadata is missing.' }
  const result = await execDocker(
    resource.deviceId,
    [
      'exec',
      resource.containerName,
      'dropdb',
      '-U',
      resource.postgres.username,
      '--if-exists',
      '--force',
      database
    ],
    60_000
  )
  if (!result.ok || result.code !== 0) {
    const detail = [result.stderr?.trim(), result.error?.trim()].filter(Boolean).join('\n')
    return { ok: false, error: detail || `Unable to drop database “${database}”.` }
  }
  return { ok: true }
}

async function countPostgresObjects(
  resource: StoredResource,
  database: string
): Promise<{ ok: boolean; count?: number; error?: string }> {
  if (!resource.postgres) return { ok: false, error: 'The database metadata is missing.' }
  const sql =
    "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace " +
    "WHERE c.relkind IN ('r','p','v','m','S') AND n.nspname NOT IN ('pg_catalog','information_schema','pg_toast') " +
    "AND n.nspname NOT LIKE 'pg_temp_%' AND n.nspname NOT LIKE 'pg_toast_temp_%'"
  const result = await execDocker(
    resource.deviceId,
    [
      'exec',
      resource.containerName,
      'psql',
      '-U',
      resource.postgres.username,
      '-d',
      database,
      '-X',
      '-tAc',
      sql
    ],
    30_000
  )
  if (!result.ok || result.code !== 0) {
    const detail = [result.stderr?.trim(), result.error?.trim()].filter(Boolean).join('\n')
    return { ok: false, error: detail || 'Unable to count database objects.' }
  }
  const value = (result.stdout ?? '').trim()
  const count = Number.parseInt(value, 10)
  if (!Number.isInteger(count)) {
    return { ok: false, error: 'Unexpected object count from PostgreSQL.' }
  }
  return { ok: true, count }
}

async function verifyPostgresDumpOnDisposableDatabase(
  resource: StoredResource,
  remotePath: string
): Promise<{ ok: boolean; tableCount?: number; error?: string }> {
  if (!resource.postgres) return { ok: false, error: 'The database metadata is missing.' }
  const sourceCount = await countPostgresObjects(resource, resource.postgres.database)
  const tempDatabase = `fleet_verify_${randomBytes(8).toString('hex')}`
  const created = await createPostgresDatabase(resource, tempDatabase)
  if (!created.ok) {
    return {
      ok: false,
      error: `Unable to create a disposable verification database: ${created.error ?? 'unknown error'}`
    }
  }
  try {
    const restored = await restorePostgresFromRemoteFile(resource, tempDatabase, remotePath)
    if (!restored.ok) {
      return {
        ok: false,
        error: `Restore to the disposable verification database failed: ${
          restored.error ?? 'unknown error'
        }`
      }
    }
    const restoredCount = await countPostgresObjects(resource, tempDatabase)
    if (!restoredCount.ok || restoredCount.count === undefined) {
      return {
        ok: false,
        error: `Unable to inspect the restored verification database: ${
          restoredCount.error ?? 'unknown error'
        }`
      }
    }
    if (
      sourceCount.ok &&
      sourceCount.count !== undefined &&
      sourceCount.count !== restoredCount.count
    ) {
      return {
        ok: false,
        tableCount: restoredCount.count,
        error: `Restore verification found ${restoredCount.count} objects in the disposable database, but the source has ${sourceCount.count}.`
      }
    }
    return { ok: true, tableCount: restoredCount.count }
  } finally {
    await dropPostgresDatabase(resource, tempDatabase)
  }
}

async function createBackupInternal(
  resource: StoredResource,
  kind: BackupRecord['kind']
): Promise<{ ok: boolean; backup?: DatabaseBackupInfo; error?: string }> {
  const readyError = await ensureBackupContainerReady(resource)
  if (readyError) return { ok: false, error: readyError }

  const backupId = randomUUID()
  const createdAt = nowIso()
  const remoteDirResult = await ensureRemotePrivateDir(resource.deviceId, [
    '.fleet',
    'backups',
    resource.id
  ])
  if (!remoteDirResult.ok || !remoteDirResult.dir) {
    return {
      ok: false,
      error: remoteDirResult.error ?? 'Unable to prepare a temporary backup directory on the device.'
    }
  }
  const remotePath = posix.join(remoteDirResult.dir, `${backupId}.dump`)
  let data: Buffer
  try {
    const dumped = await dumpPostgresToRemoteFile(resource, remotePath)
    if (!dumped.ok) {
      return { ok: false, error: dumped.error ?? 'pg_dump failed.' }
    }
    const verified = await verifyPostgresDumpOnDisposableDatabase(resource, remotePath)
    const read = await readRemoteFileBuffer(resource.deviceId, remotePath)
    if (!read.ok || !read.data) {
      return {
        ok: false,
        error: read.error ?? 'Unable to read the database dump from the device.'
      }
    }
    if (read.data.length === 0) {
      return { ok: false, error: 'The database dump is empty.' }
    }
    data = read.data
    const sha256 = createHash('sha256').update(data).digest('hex')
    const dir = backupDirFor(resource.id)
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    await fs.chmod(dir, 0o700).catch(() => undefined)
    const filePath = backupFilePathFor(resource.id, backupId)
    const tempPath = `${filePath}.${process.pid}.tmp`
    await fs.writeFile(tempPath, data, { mode: 0o600 })
    await fs.rename(tempPath, filePath)
    await fs.chmod(filePath, 0o600).catch(() => undefined)
    const verifiedAt = verified.ok ? nowIso() : undefined
    const record: BackupRecord = {
      id: backupId,
      resourceId: resource.id,
      createdAt,
      sizeBytes: data.length,
      sha256,
      verified: verified.ok,
      kind,
      ...(verifiedAt ? { verifiedAt } : {}),
      ...(verified.ok ? {} : { verifyError: verified.error ?? 'Restore verification failed.' }),
      ...(verified.tableCount !== undefined ? { tableCount: verified.tableCount } : {})
    }
    const manifest = await readBackupManifest(resource.id)
    manifest.backups = sortBackupRecords([record, ...manifest.backups])
    await writeBackupManifest(resource.id, manifest)
    return { ok: true, backup: toBackupInfo(record) }
  } finally {
    await removeRemoteFile(resource.deviceId, remotePath)
  }
}

export async function listDatabaseBackups(resourceId: string): Promise<DatabaseBackupListResult> {
  const { resource, error } = await findPostgresResource(resourceId)
  if (!resource) return { ok: false, backups: [], error: error ?? 'Database resource not found.' }
  const manifest = await readBackupManifest(resource.id)
  return { ok: true, backups: manifest.backups.map(toBackupInfo) }
}

export function createDatabaseBackup(
  request: DatabaseBackupRequest
): Promise<DatabaseBackupOperationResult> {
  return withBackupLock(async () => {
    const { resource, error } = await findPostgresResource(request?.resourceId ?? '')
    if (!resource) return { ok: false, error: error ?? 'Database resource not found.' }
    const created = await createBackupInternal(resource, BACKUP_KIND_MANUAL)
    if (!created.ok || !created.backup) {
      return { ok: false, error: created.error ?? 'Unable to create the backup.' }
    }
    const manifest = await readBackupManifest(resource.id)
    return {
      ok: true,
      backup: created.backup,
      backups: manifest.backups.map(toBackupInfo)
    }
  })
}

export function verifyDatabaseBackup(
  request: DatabaseBackupVerifyRequest
): Promise<DatabaseBackupOperationResult> {
  return withBackupLock(async () => {
    const { resource, error } = await findPostgresResource(request?.resourceId ?? '')
    if (!resource) return { ok: false, error: error ?? 'Database resource not found.' }
    const backupId = request?.backupId?.trim() ?? ''
    if (!BACKUP_ID_PATTERN.test(backupId)) return { ok: false, error: 'Invalid backup identifier.' }
    const manifest = await readBackupManifest(resource.id)
    const backup = manifest.backups.find((item) => item.id === backupId)
    if (!backup) return { ok: false, error: 'The backup was not found.' }
    const filePath = backupFilePathFor(resource.id, backupId)
    let data: Buffer
    try {
      data = await fs.readFile(filePath)
    } catch {
      backup.verified = false
      backup.verifyError = 'The local backup file is missing.'
      delete backup.verifiedAt
      await writeBackupManifest(resource.id, manifest)
      return {
        ok: false,
        backup: toBackupInfo(backup),
        backups: manifest.backups.map(toBackupInfo),
        error: backup.verifyError
      }
    }
    const sha256 = createHash('sha256').update(data).digest('hex')
    if (sha256 !== backup.sha256) {
      backup.verified = false
      backup.verifyError = 'The local backup file checksum does not match the recorded checksum.'
      delete backup.verifiedAt
      await writeBackupManifest(resource.id, manifest)
      return {
        ok: false,
        backup: toBackupInfo(backup),
        backups: manifest.backups.map(toBackupInfo),
        error: backup.verifyError
      }
    }
    const readyError = await ensureBackupContainerReady(resource)
    if (readyError) return { ok: false, error: readyError }
    const remoteDirResult = await ensureRemotePrivateDir(resource.deviceId, [
      '.fleet',
      'backups',
      resource.id
    ])
    if (!remoteDirResult.ok || !remoteDirResult.dir) {
      return {
        ok: false,
        error: remoteDirResult.error ?? 'Unable to prepare a temporary verification directory.'
      }
    }
    const uploaded = await writeRemoteFileToDir(
      resource.deviceId,
      remoteDirResult.dir,
      `${backupId}.dump`,
      data
    )
    if (!uploaded.ok || !uploaded.path) {
      return { ok: false, error: uploaded.error ?? 'Unable to upload the backup for verification.' }
    }
    try {
      const verified = await verifyPostgresDumpOnDisposableDatabase(resource, uploaded.path)
      backup.verified = verified.ok
      if (verified.ok) {
        backup.verifiedAt = nowIso()
        delete backup.verifyError
      } else {
        delete backup.verifiedAt
        backup.verifyError = verified.error ?? 'Restore verification failed.'
      }
      if (verified.tableCount !== undefined) backup.tableCount = verified.tableCount
      await writeBackupManifest(resource.id, manifest)
      return {
        ok: verified.ok,
        backup: toBackupInfo(backup),
        backups: manifest.backups.map(toBackupInfo),
        ...(verified.ok ? {} : { error: backup.verifyError })
      }
    } finally {
      await removeRemoteFile(resource.deviceId, uploaded.path)
    }
  })
}

export function restoreDatabaseBackup(
  request: DatabaseBackupRestoreRequest
): Promise<DatabaseBackupOperationResult> {
  return withBackupLock(async () => {
    const { resource, error } = await findPostgresResource(request?.resourceId ?? '')
    if (!resource) return { ok: false, error: error ?? 'Database resource not found.' }
    const backupId = request?.backupId?.trim() ?? ''
    if (!BACKUP_ID_PATTERN.test(backupId)) return { ok: false, error: 'Invalid backup identifier.' }
    if (
      request?.confirmed !== true ||
      typeof request.confirmName !== 'string' ||
      request.confirmName.trim() !== resource.name
    ) {
      return {
        ok: false,
        error: `Restoring a backup replaces the current database. Type the exact resource name “${resource.name}” to confirm.`
      }
    }
    const manifest = await readBackupManifest(resource.id)
    const backup = manifest.backups.find((item) => item.id === backupId)
    if (!backup) return { ok: false, error: 'The backup was not found.' }
    if (!backup.verified) {
      return {
        ok: false,
        error: 'This backup has not passed restore verification. Verify it before restoring.'
      }
    }
    const credentials = decryptCredentials(resource)
    if (!credentials) {
      return { ok: false, error: 'The database credentials could not be decrypted.' }
    }
    const filePath = backupFilePathFor(resource.id, backupId)
    let data: Buffer
    try {
      data = await fs.readFile(filePath)
    } catch {
      return { ok: false, error: 'The local backup file is missing.' }
    }
    const sha256 = createHash('sha256').update(data).digest('hex')
    if (sha256 !== backup.sha256) {
      return {
        ok: false,
        error: 'The local backup file checksum does not match the recorded checksum; refusing to restore.'
      }
    }
    const readyError = await ensureBackupContainerReady(resource)
    if (readyError) return { ok: false, error: readyError }

    const safety = await createBackupInternal(resource, BACKUP_KIND_PRE_RESTORE)
    if (!safety.ok || !safety.backup) {
      return {
        ok: false,
        error: `Unable to create a pre-restore safety backup, so the restore was not started: ${
          safety.error ?? 'unknown error'
        }`
      }
    }

    const remoteDirResult = await ensureRemotePrivateDir(resource.deviceId, [
      '.fleet',
      'backups',
      resource.id
    ])
    if (!remoteDirResult.ok || !remoteDirResult.dir) {
      return {
        ok: false,
        error: remoteDirResult.error ?? 'Unable to prepare a temporary restore directory.'
      }
    }
    const uploaded = await writeRemoteFileToDir(
      resource.deviceId,
      remoteDirResult.dir,
      `${backupId}.restore.dump`,
      data
    )
    if (!uploaded.ok || !uploaded.path) {
      return { ok: false, error: uploaded.error ?? 'Unable to upload the backup for restore.' }
    }

    try {
      const terminated = await execDocker(
        resource.deviceId,
        [
          'exec',
          resource.containerName,
          'psql',
          '-U',
          resource.postgres!.username,
          '-d',
          'postgres',
          '-X',
          '-tAc',
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${escapeSqlLiteral(
            resource.postgres!.database
          )}' AND pid <> pg_backend_pid()`
        ],
        30_000
      )
      if (!terminated.ok || terminated.code !== 0) {
        const detail = [terminated.stderr?.trim(), terminated.error?.trim()]
          .filter(Boolean)
          .join('\n')
        return {
          ok: false,
          error: `Unable to disconnect clients before restore: ${detail || 'psql failed'}`
        }
      }
      const dropped = await dropPostgresDatabase(resource, resource.postgres!.database)
      if (!dropped.ok) {
        return { ok: false, error: dropped.error ?? 'Unable to replace the database before restore.' }
      }
      const created = await createPostgresDatabase(resource, resource.postgres!.database)
      if (!created.ok) {
        return {
          ok: false,
          error: `Restore failed after dropping the database (${
            created.error ?? 'create failed'
          }). Safety backup “${safety.backup.id}” is available to recover.`
        }
      }
      const restored = await restorePostgresFromRemoteFile(
        resource,
        resource.postgres!.database,
        uploaded.path
      )
      if (!restored.ok) {
        return {
          ok: false,
          error: `Restore failed (${restored.error ?? 'pg_restore failed'}). Safety backup “${
            safety.backup.id
          }” is available to recover.`
        }
      }
      const grants = await initializePostgresAppRole(resource, credentials)
      if (!grants.ok) {
        return {
          ok: false,
          error: `Backup restored, but application role grants failed (${
            grants.error ?? 'unknown error'
          }). Safety backup “${safety.backup.id}” is available.`
        }
      }
      const verified = await verifyPostgresConnection(resource, credentials)
      if (!verified.ok) {
        return {
          ok: false,
          error: `Backup restored, but application connectivity verification failed (${
            verified.error ?? 'unknown error'
          }).`
        }
      }
      const latestManifest = await readBackupManifest(resource.id)
      const latestBackup =
        latestManifest.backups.find((item) => item.id === backup.id) ?? backup
      latestBackup.lastRestoredAt = nowIso()
      await writeBackupManifest(resource.id, latestManifest)
      resource.lastError = undefined
      await saveResourceRecord(resource)
      return {
        ok: true,
        backup: toBackupInfo(latestBackup),
        backups: latestManifest.backups.map(toBackupInfo)
      }
    } finally {
      await removeRemoteFile(resource.deviceId, uploaded.path)
    }
  })
}

export function deleteDatabaseBackup(
  request: DatabaseBackupDeleteRequest
): Promise<DatabaseBackupOperationResult> {
  return withBackupLock(async () => {
    const resourceId = request?.resourceId?.trim() ?? ''
    const backupId = request?.backupId?.trim() ?? ''
    if (!BACKUP_RESOURCE_ID_PATTERN.test(resourceId) || !BACKUP_ID_PATTERN.test(backupId)) {
      return { ok: false, error: 'Invalid backup request.' }
    }
    if (request?.confirmed !== true) {
      return { ok: false, error: 'Deleting a backup requires confirmation.' }
    }
    const manifest = await readBackupManifest(resourceId)
    const backup = manifest.backups.find((item) => item.id === backupId)
    if (!backup) return { ok: false, error: 'The backup was not found.' }
    await fs.rm(backupFilePathFor(resourceId, backupId), { force: true }).catch(() => undefined)
    manifest.backups = manifest.backups.filter((item) => item.id !== backupId)
    await writeBackupManifest(resourceId, manifest)
    return { ok: true, backups: manifest.backups.map(toBackupInfo) }
  })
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
