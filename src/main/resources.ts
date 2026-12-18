import { app, safeStorage } from 'electron'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, promises as fs } from 'node:fs'
import http from 'node:http'
import { dirname, join, posix } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type {
  ContainerConfig,
  DatabaseBackupDeleteRequest,
  DatabaseBackupInfo,
  DatabaseBackupListResult,
  DatabaseBackupOperationResult,
  DatabaseBackupRequest,
  DatabaseBackupRestoreRequest,
  DatabaseBackupTransferRequest,
  DatabaseBackupTransferResult,
  DatabaseBackupVerifyRequest,
  DatabaseRoleCreateRequest,
  DatabaseRoleDeleteRequest,
  DatabaseRoleInfo,
  DatabaseRoleOperationResult,
  DatabaseRoleUpdateRequest,
  DatabaseRolesResult,
  DatabaseTablePreviewRequest,
  DatabaseTablePreviewResult,
  DatabaseTablesRequest,
  DatabaseTablesResult,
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
  S3DownloadCancelRequest,
  S3DownloadProgressEvent,
  S3DownloadStartRequest,
  S3DownloadStartResult,
  S3GetObjectRequest,
  S3GetObjectResult,
  S3HeadObjectRequest,
  S3HeadObjectResult,
  S3ListBucketsResult,
  S3ListObjectsRequest,
  S3ListObjectsResult,
  S3ObjectInfo,
  S3OperationResult,
  S3PutObjectRequest,
  S3SaveObjectResult,
  S3UploadCancelRequest,
  S3UploadChunkRequest,
  S3UploadChunkResult,
  S3UploadFinishRequest,
  S3UploadStartRequest,
  S3UploadStartResult
} from '../shared/types'
import {
  checkDockerEnvironment,
  createContainer,
  execDocker,
  getDockerEnvironment
} from './docker'
import { execOnDevice, getDeviceStatus } from './device-connections'
import { getPairedDeviceById } from './paired-devices'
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
const SEAWEEDFS_IMAGE = 'chrislusf/seaweedfs:4.58'
const SEAWEEDFS_DATA_PATH = '/data'
const SEAWEEDFS_S3_CONTAINER_PORT = 8333
const SEAWEEDFS_CONFIG_PATH = '/etc/seaweedfs/s3.json'
const SEAWEEDFS_ENTRYPOINT = '/usr/bin/weed'
const NGINX_PROXY_IMAGE = 'nginx:1.27-alpine'
const NGINX_PROXY_ENTRYPOINT = '/usr/sbin/nginx'
const NGINX_CONFIG_PATH = '/etc/nginx/nginx.conf'
const S3_REGION = 'us-east-1'
const STORAGE_SUPPORTED_ARCHES = ['amd64', 'arm64']
const MIN_STORAGE_PORT = 18333
const MAX_STORAGE_PORT = 18433
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024 * 1024
const MAX_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024
const MAX_S3_ERROR_BYTES = 256 * 1024
const S3_STREAM_TIMEOUT_MS = 10 * 60 * 1000
const POSTGRES_DEFAULT_VERSION = 17
const POSTGRES_SUPPORTED_VERSIONS = new Set([17])
const POSTGRES_SUPPORTED_ARCHES = ['amd64', 'arm64']
const POSTGRES_ADMIN_USERNAME = 'fleet_admin'
const POSTGRES_APP_USERNAME = 'fleet_app'
const POSTGRES_SECRETS_PATH = '/run/secrets'
const POSTGRES_PASSWORD_FILE = `${POSTGRES_SECRETS_PATH}/postgres-password`
const POSTGRES_PGPASS_FILE = `${POSTGRES_SECRETS_PATH}/app.pgpass`
const MYSQL_DEFAULT_VERSION = 8.4
const MYSQL_SUPPORTED_VERSIONS = new Set([8.4])
const MYSQL_SUPPORTED_ARCHES = ['amd64', 'arm64']
const MYSQL_ADMIN_USERNAME = 'root'
const MYSQL_APP_USERNAME = 'fleet_app'
const MYSQL_ROOT_PASSWORD_FILE = `${POSTGRES_SECRETS_PATH}/mysql-root-password`
const MYSQL_APP_PASSWORD_FILE = `${POSTGRES_SECRETS_PATH}/mysql-app-password`
const MYSQL_APP_CONFIG_FILE = `${POSTGRES_SECRETS_PATH}/mysql-app.cnf`
const MYSQL_ADMIN_CONFIG_FILE = `${POSTGRES_SECRETS_PATH}/mysql-admin.cnf`
const MYSQL_TEMPLATES: Record<number, PostgresTemplate> = {
  8.4: {
    version: 8.4,
    image: 'mysql:8.4',
    dataTarget: '/var/lib/mysql'
  }
}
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
  gatewayContainerName?: string
  volumeName: string
  image: string
  version?: number
  imageDigest?: string
  containerId?: string
  gatewayContainerId?: string
  proxyContainerId?: string
  proxyContainerName?: string
  proxyImageDigest?: string
  bucketName?: string
  storageNetworkName?: string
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
  mysql?: {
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
  adminAccessKey?: string
  adminSecretKey?: string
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
  const prefix = kind === 'postgres' ? 'db' : kind === 'mysql' ? 'mysql' : 's3'
  return `fleet-${prefix}-${slug}`
}

function gatewayContainerNameFor(slug: string): string {
  return `fleet-s3-${slug}-gw`
}

function proxyContainerNameFor(slug: string): string {
  return `fleet-s3-${slug}-proxy`
}

function storageNetworkNameFor(slug: string): string {
  return `fleet-s3-${slug}-net`
}

function volumeNameFor(kind: ManagedResourceKind, slug: string): string {
  const prefix = kind === 'postgres' ? 'db' : kind === 'mysql' ? 'mysql' : 's3'
  return `fleet-${prefix}-${slug}-data`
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

function validateDatabaseOptions(
  raw: ResourceCreateDatabaseRequest,
  engine: 'postgres' | 'mysql' = 'postgres'
): DatabaseOptions {
  const engineLabel = engine === 'mysql' ? 'MySQL' : 'PostgreSQL'
  let databaseName: string | undefined
  if (typeof raw.databaseName === 'string' && raw.databaseName.trim()) {
    databaseName = raw.databaseName.trim()
    if (!DATABASE_NAME_PATTERN.test(databaseName)) {
      return {
        error: `The ${engineLabel} database name must start with a lowercase letter or underscore and contain only lowercase letters, digits and underscores (63 characters max).`
      }
    }
  }

  let version = engine === 'mysql' ? MYSQL_DEFAULT_VERSION : POSTGRES_DEFAULT_VERSION
  if (raw.version !== undefined) {
    if (typeof raw.version !== 'number' || !Number.isFinite(raw.version)) {
      return { error: `${engineLabel} version must be a number.` }
    }
    if (engine === 'mysql') {
      if (!MYSQL_SUPPORTED_VERSIONS.has(raw.version)) {
        return {
          error: `Unsupported MySQL version. Supported versions: ${[
            ...MYSQL_SUPPORTED_VERSIONS
          ].join(', ')}.`
        }
      }
    } else if (
      !Number.isInteger(raw.version) ||
      !POSTGRES_SUPPORTED_VERSIONS.has(raw.version)
    ) {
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

interface StorageOptions {
  bucketName?: string
  estimatedStorageGb?: number
  error?: string
}

function validateStorageOptions(raw: ResourceCreateStorageRequest): StorageOptions {
  const rawBucket =
    typeof raw.bucketName === 'string' && raw.bucketName.trim()
      ? raw.bucketName.trim().toLowerCase()
      : slugify(typeof raw.name === 'string' ? raw.name : '')
  const bucketResult = validateBucketName(rawBucket)
  if (bucketResult.error || !bucketResult.bucket) {
    return {
      error:
        bucketResult.error ??
        'Enter a valid bucket name (3–63 lowercase letters, digits, periods or hyphens).'
    }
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

  return { bucketName: bucketResult.bucket, estimatedStorageGb }
}

function getPostgresTemplate(resource: StoredResource): PostgresTemplate {
  if (resource.version !== undefined && POSTGRES_TEMPLATES[resource.version]) {
    return POSTGRES_TEMPLATES[resource.version]
  }
  const match = resource.image.match(/^postgres:(\d+)/)
  const parsed = match ? Number.parseInt(match[1], 10) : POSTGRES_DEFAULT_VERSION
  return POSTGRES_TEMPLATES[parsed] ?? POSTGRES_TEMPLATES[POSTGRES_DEFAULT_VERSION]
}

function getMysqlTemplate(resource: StoredResource): PostgresTemplate {
  if (resource.version !== undefined && MYSQL_TEMPLATES[resource.version]) {
    return MYSQL_TEMPLATES[resource.version]
  }
  const match = resource.image.match(/^mysql:([0-9.]+)/)
  const parsed = match ? Number.parseFloat(match[1]) : MYSQL_DEFAULT_VERSION
  return MYSQL_TEMPLATES[parsed] ?? MYSQL_TEMPLATES[MYSQL_DEFAULT_VERSION]
}

function getDatabaseTemplate(resource: StoredResource): PostgresTemplate {
  return resource.kind === 'mysql' ? getMysqlTemplate(resource) : getPostgresTemplate(resource)
}

function isDatabaseKind(kind: ManagedResourceKind): boolean {
  return kind === 'postgres' || kind === 'mysql'
}

function escapeMysqlOptionValue(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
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

function escapeMysqlIdentifier(value: string): string {
  return `\`${value.replace(/`/g, '``')}\``
}

function escapeMysqlString(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`
}

function mysqlAppIdentity(
  resource: StoredResource,
  credentials: ResourceCredentials
): { username?: string; password?: string } {
  if (!resource.mysql) return {}
  return {
    username: resource.mysql.appUsername ?? MYSQL_APP_USERNAME,
    password: credentials.appPassword ?? credentials.password
  }
}

function mysqlConfigFileContent(
  user: string,
  password: string,
  database?: string
): string {
  return `[client]\nhost=127.0.0.1\nport=3306\nuser=${user}\npassword=${escapeMysqlOptionValue(
    password
  )}${database ? `\ndatabase=${database}` : ''}\n`
}

async function writeMysqlSecretFiles(
  resource: StoredResource,
  credentials: ResourceCredentials
): Promise<{ ok: boolean; dir?: string; paths?: Record<string, string>; error?: string }> {
  if (!resource.mysql || !credentials.password) {
    return { ok: false, error: 'The MySQL credentials are unavailable.' }
  }
  const identity = mysqlAppIdentity(resource, credentials)
  if (!identity.username || !identity.password) {
    return { ok: false, error: 'The MySQL application credentials are unavailable.' }
  }
  const result = await writeRemoteSecretFiles(resource.deviceId, resource.id, [
    { name: 'mysql-root-password', content: credentials.password },
    { name: 'mysql-app-password', content: identity.password },
    {
      name: 'mysql-app.cnf',
      content: mysqlConfigFileContent(
        identity.username,
        identity.password,
        resource.mysql.database
      )
    },
    {
      name: 'mysql-admin.cnf',
      content: mysqlConfigFileContent(resource.mysql.username, credentials.password)
    }
  ])
  if (!result.ok || !result.dir) {
    return { ok: false, error: result.error ?? 'Unable to store MySQL credentials on the device.' }
  }
  resource.secretDir = result.dir
  return { ok: true, dir: result.dir, paths: result.paths }
}

async function execMysql(
  resource: StoredResource,
  sql: string,
  options: {
    admin?: boolean
    skipColumnNames?: boolean
    table?: boolean
    timeoutMs?: number
  } = {}
): Promise<{ ok: boolean; stdout?: string; error?: string }> {
  const configPath = options.admin ? MYSQL_ADMIN_CONFIG_FILE : MYSQL_APP_CONFIG_FILE
  const args = [
    'exec',
    resource.containerName,
    'mysql',
    `--defaults-extra-file=${configPath}`,
    '--connect-timeout=10'
  ]
  if (options.table) {
    args.push('--table')
  } else {
    args.push('--batch')
    if (options.skipColumnNames !== false) args.push('--skip-column-names')
  }
  args.push('-e', sql)
  const result = await execDocker(resource.deviceId, args, options.timeoutMs ?? 30_000)
  if (!result.ok || result.code !== 0) {
    const detail = [result.stderr?.trim(), result.error?.trim(), result.stdout?.trim()]
      .filter(Boolean)
      .join('\n')
    return { ok: false, error: detail || 'MySQL command failed.' }
  }
  return { ok: true, stdout: result.stdout ?? '' }
}

async function runMysqlAdminSql(
  resource: StoredResource,
  sql: string
): Promise<{ ok: boolean; error?: string }> {
  const fileName = `admin-${randomUUID()}.sql`
  const written = await writeRemoteSecretFiles(resource.deviceId, resource.id, [
    { name: fileName, content: sql }
  ])
  if (!written.ok || !written.paths?.[fileName]) {
    return { ok: false, error: written.error ?? 'Unable to write MySQL SQL file.' }
  }
  const sqlPath = written.paths[fileName]
  try {
    const command =
      `${joinCommand([
        'docker',
        'exec',
        '-i',
        resource.containerName,
        'mysql',
        `--defaults-extra-file=${MYSQL_ADMIN_CONFIG_FILE}`,
        '--batch'
      ])} < ${shellQuote(sqlPath)}`
    const result = await execOnDevice(resource.deviceId, command, { timeoutMs: 60_000 })
    if (!result.ok || result.code !== 0) {
      const detail = [result.stderr?.trim(), result.stdout?.trim(), result.error?.trim()]
        .filter(Boolean)
        .join('\n')
      return { ok: false, error: detail || 'MySQL SQL script failed.' }
    }
    return { ok: true }
  } finally {
    await removeRemoteFile(resource.deviceId, sqlPath)
  }
}

async function verifyMysqlConnection(
  resource: StoredResource
): Promise<{ ok: boolean; error?: string }> {
  if (!resource.mysql) return { ok: false, error: 'The MySQL resource metadata is missing.' }
  const result = await execDocker(
    resource.deviceId,
    [
      'exec',
      resource.containerName,
      'mysql',
      `--defaults-extra-file=${MYSQL_APP_CONFIG_FILE}`,
      '--connect-timeout=10',
      '--batch',
      '--skip-column-names',
      '-e',
      'SELECT 1'
    ],
    20_000
  )
  if (!result.ok || result.code !== 0) {
    const detail = [result.stderr?.trim(), result.error?.trim(), result.stdout?.trim()]
      .filter(Boolean)
      .join('\n')
    return { ok: false, error: detail || 'MySQL application connectivity check failed.' }
  }
  if (!(result.stdout ?? '').split(/\r?\n/).some((line) => line.trim() === '1')) {
    return { ok: false, error: 'MySQL connectivity check returned an unexpected result.' }
  }
  return { ok: true }
}

async function verifyDatabaseConnection(
  resource: StoredResource,
  credentials: ResourceCredentials
): Promise<{ ok: boolean; error?: string }> {
  return resource.kind === 'mysql'
    ? verifyMysqlConnection(resource)
    : verifyPostgresConnection(resource, credentials)
}

async function runPostgresAdminSql(
  resource: StoredResource,
  sql: string
): Promise<{ ok: boolean; error?: string }> {
  if (!resource.postgres) return { ok: false, error: 'The PostgreSQL metadata is missing.' }
  const fileName = `admin-${randomUUID()}.sql`
  const written = await writeRemoteSecretFiles(resource.deviceId, resource.id, [
    { name: fileName, content: sql }
  ])
  if (!written.ok || !written.paths?.[fileName]) {
    return { ok: false, error: written.error ?? 'Unable to write PostgreSQL SQL file.' }
  }
  const sqlPath = written.paths[fileName]
  try {
    const command =
      `${joinCommand([
        'docker',
        'exec',
        '-i',
        resource.containerName,
        'psql',
        '-U',
        resource.postgres.username,
        '-d',
        resource.postgres.database,
        '-v',
        'ON_ERROR_STOP=1',
        '-X',
        '-q'
      ])} < ${shellQuote(sqlPath)}`
    const result = await execOnDevice(resource.deviceId, command, { timeoutMs: 60_000 })
    if (!result.ok || result.code !== 0) {
      const detail = [result.stderr?.trim(), result.stdout?.trim(), result.error?.trim()]
        .filter(Boolean)
        .join('\n')
      return { ok: false, error: detail || 'PostgreSQL SQL script failed.' }
    }
    return { ok: true }
  } finally {
    await removeRemoteFile(resource.deviceId, sqlPath)
  }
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

async function ensurePinnedImage(
  deviceId: string,
  image: string,
  label: string,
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
  const pull = await execDocker(deviceId, ['pull', image], IMAGE_PULL_TIMEOUT_MS)
  if (!pull.ok || pull.code !== 0) {
    const detail = [pull.stderr?.trim(), pull.stdout?.trim(), pull.error?.trim()]
      .filter(Boolean)
      .join('\n')
    return {
      ok: false,
      error: `Unable to pull the ${label} image “${image}”: ${detail || 'Docker pull failed.'}`
    }
  }
  const inspected = await inspectImageOnDevice(deviceId, image)
  if (!inspected.exists || inspected.error) {
    return { ok: false, error: inspected.error ?? `Unable to inspect “${image}” after pulling.` }
  }
  return {
    ok: true,
    imageRef: inspected.digestRef ?? image,
    digestRef: inspected.digestRef ?? inspected.imageId,
    imageId: inspected.imageId
  }
}

async function createResourceVolume(
  resource: StoredResource,
  typeLabel: 'database' | 'storage'
): Promise<{ ok: boolean; error?: string }> {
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
      'fleet.resource.type=' + typeLabel,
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

async function ensureResourceVolumeExists(
  resource: StoredResource,
  label: string
): Promise<{ ok: boolean; error?: string }> {
  const inspect = await execDocker(resource.deviceId, ['volume', 'inspect', resource.volumeName], 10_000)
  if (inspect.ok && inspect.code === 0) return { ok: true }
  const detail = [inspect.stderr?.trim(), inspect.error?.trim()].filter(Boolean).join('\n')
  if (/no such volume|not found/i.test(detail)) {
    return {
      ok: false,
      error: `The persistent data volume “${resource.volumeName}” is missing, so the ${label} cannot be recreated without losing data.`
    }
  }
  return { ok: false, error: detail || 'Unable to inspect the persistent data volume.' }
}

async function getResourceStorageUsageMb(
  resource: StoredResource,
  containerName: string,
  dataTarget: string
): Promise<number | undefined> {
  const result = await execDocker(
    resource.deviceId,
    ['exec', containerName, 'du', '-sk', dataTarget],
    8_000
  )
  if (!result.ok || result.code !== 0) return undefined
  const match = (result.stdout ?? '').trim().match(/^(\d+)/)
  if (!match) return undefined
  const kb = Number.parseInt(match[1], 10)
  if (!Number.isFinite(kb)) return undefined
  return Math.max(0, Math.round(kb / 1024))
}

async function getDatabaseStorageUsageMb(resource: StoredResource): Promise<number | undefined> {
  const template = getDatabaseTemplate(resource)
  return getResourceStorageUsageMb(resource, resource.containerName, template.dataTarget)
}

async function ensureStorageNetwork(
  resource: StoredResource
): Promise<{ ok: boolean; error?: string }> {
  const name = resource.storageNetworkName ?? storageNetworkNameFor(resource.slug)
  resource.storageNetworkName = name
  const inspect = await execDocker(resource.deviceId, ['network', 'inspect', name], 10_000)
  if (inspect.ok && inspect.code === 0) return { ok: true }
  if (!inspect.ok) {
    const detail = [inspect.stderr?.trim(), inspect.error?.trim()].filter(Boolean).join('\n')
    if (!/no such network|not found/i.test(detail)) {
      return { ok: false, error: detail || 'Unable to inspect the storage network.' }
    }
  }
  const created = await execDocker(
    resource.deviceId,
    [
      'network',
      'create',
      '--label',
      `fleet.resource.id=${resource.id}`,
      '--label',
      'fleet.resource.type=storage',
      '--label',
      'fleet.managed=true',
      name
    ],
    20_000
  )
  if (!created.ok || created.code !== 0) {
    const detail = [created.stderr?.trim(), created.error?.trim()].filter(Boolean).join('\n')
    return { ok: false, error: detail || `Unable to create the storage network “${name}”.` }
  }
  return { ok: true }
}

async function allocateStoragePort(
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
    preferred >= MIN_STORAGE_PORT &&
    preferred <= MAX_STORAGE_PORT &&
    !used.has(preferred)
  ) {
    return { port: preferred }
  }
  for (let port = MIN_STORAGE_PORT; port <= MAX_STORAGE_PORT; port += 1) {
    if (!used.has(port)) return { port }
  }
  return {
    error: `No free loopback port is available on the device between ${MIN_STORAGE_PORT} and ${MAX_STORAGE_PORT}.`
  }
}

async function writeS3SecretFiles(
  resource: StoredResource,
  credentials: ResourceCredentials
): Promise<{ ok: boolean; dir?: string; error?: string }> {
  if (
    !resource.bucketName ||
    !credentials.accessKey ||
    !credentials.secretKey ||
    !credentials.adminAccessKey ||
    !credentials.adminSecretKey
  ) {
    return { ok: false, error: 'The storage credentials are unavailable; recreate the resource.' }
  }
  const bucket = resource.bucketName
  const config = {
    identities: [
      {
        name: 'fleet-admin',
        credentials: [
          {
            accessKey: credentials.adminAccessKey,
            secretKey: credentials.adminSecretKey
          }
        ],
        actions: ['Admin', 'Read', 'List', 'Tagging', 'Write']
      },
      {
        name: `fleet-app-${resource.slug}`,
        credentials: [
          {
            accessKey: credentials.accessKey,
            secretKey: credentials.secretKey
          }
        ],
        actions: [
          `Read:${bucket}`,
          `List:${bucket}`,
          `Tagging:${bucket}`,
          `Write:${bucket}`
        ]
      }
    ]
  }
  const gatewayName = resource.gatewayContainerName ?? gatewayContainerNameFor(resource.slug)
  const proxyConfig = `worker_processes auto;
error_log /dev/stderr warn;
pid /tmp/nginx.pid;

events {
  worker_connections 1024;
}

stream {
  server {
    listen ${SEAWEEDFS_S3_CONTAINER_PORT};
    proxy_pass ${gatewayName}:${SEAWEEDFS_S3_CONTAINER_PORT};
  }
}
`
  const written = await writeRemoteSecretFiles(resource.deviceId, resource.id, [
    { name: 's3.json', content: JSON.stringify(config, null, 2) },
    { name: 'proxy.conf', content: proxyConfig }
  ])
  if (!written.ok || !written.dir) {
    return { ok: false, error: written.error ?? 'Unable to store storage credentials.' }
  }
  resource.secretDir = written.dir
  return { ok: true, dir: written.dir }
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

interface ContainerStateInfo {
  missing?: boolean
  id?: string
  state?: string
  health?: string
  status?: string
  error?: string
}

async function inspectContainerState(
  deviceId: string,
  containerName: string
): Promise<ContainerStateInfo> {
  const result = await execDocker(
    deviceId,
    [
      'inspect',
      '--format',
      '{{.Id}}|{{.State.Status}}|{{with index .State "Health"}}{{.Status}}{{end}}',
      containerName
    ],
    12_000
  )
  if (!result.ok) {
    const detail = [result.stderr?.trim(), result.error?.trim()].filter(Boolean).join('\n')
    if (/no such (object|container)|not found/i.test(detail)) return { missing: true }
    return { error: detail || 'inspect failed' }
  }
  const line =
    (result.stdout ?? '')
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter(Boolean)
      .pop() ?? ''
  const [idRaw, statusRaw, healthRaw] = line.split('|')
  const id = (idRaw ?? '').trim() || undefined
  const state = (statusRaw ?? '').trim().toLowerCase() || 'unknown'
  const healthRawValue = (healthRaw ?? '').trim().toLowerCase()
  const health = healthRawValue && healthRawValue !== 'none' ? healthRawValue : undefined
  return {
    id,
    state,
    health,
    status: health ? `${state} (${health})` : state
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
  if (resource.containerId) view.containerId = resource.containerId
  if (resource.imageDigest) view.imageDigest = resource.imageDigest
  if (resource.estimatedStorageGb !== undefined) {
    view.estimatedStorageGb = resource.estimatedStorageGb
  }
  if (isDatabaseKind(resource.kind)) {
    view.version = getDatabaseTemplate(resource).version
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
    } else if (resource.kind === 's3') {
      const gatewayName = resource.gatewayContainerName ?? gatewayContainerNameFor(resource.slug)
      const proxyName = resource.proxyContainerName ?? proxyContainerNameFor(resource.slug)
      const core = await inspectContainerState(resource.deviceId, resource.containerName)
      const gateway = await inspectContainerState(resource.deviceId, gatewayName)
      const proxy = await inspectContainerState(resource.deviceId, proxyName)
      const firstError = core.error ?? gateway.error ?? proxy.error
      if (firstError) {
        view.state = 'error'
        view.status = firstError
      } else if (core.missing || gateway.missing || proxy.missing) {
        view.state = 'missing'
        view.status = core.missing
          ? 'core container removed'
          : gateway.missing
            ? 'S3 gateway removed'
            : 'S3 proxy removed'
        view.lastError =
          view.lastError ??
          'The storage containers are not present. Use Recreate to restore them using the existing data volume.'
      } else {
        if (core.id && core.id !== resource.containerId) {
          resource.containerId = core.id
          view.containerId = core.id
        }
        if (gateway.id && gateway.id !== resource.gatewayContainerId) {
          resource.gatewayContainerId = gateway.id
        }
        if (proxy.id && proxy.id !== resource.proxyContainerId) {
          resource.proxyContainerId = proxy.id
        }
        const coreState = core.state ?? 'unknown'
        const gatewayState = gateway.state ?? 'unknown'
        const proxyState = proxy.state ?? 'unknown'
        if (coreState === 'running' && gatewayState === 'running' && proxyState === 'running') {
          view.state = 'running'
          const healths = [core.health, gateway.health, proxy.health].filter(
            Boolean
          ) as string[]
          let health: string | undefined
          if (healths.includes('unhealthy')) health = 'unhealthy'
          else if (healths.includes('starting')) health = 'starting'
          else if (healths.includes('healthy')) health = 'healthy'
          if (health) view.health = health
          view.status = health ? `running (${health})` : 'running'
        } else {
          view.state =
            coreState !== 'running' ? coreState : gatewayState !== 'running' ? gatewayState : proxyState
          view.status = `core: ${core.status ?? coreState}, S3 gateway: ${
            gateway.status ?? gatewayState
          }, proxy: ${proxy.status ?? proxyState}`
        }
      }
    } else {
      const inspected = await inspectContainerState(resource.deviceId, resource.containerName)
      if (inspected.error) {
        view.state = 'error'
        view.status = inspected.error
      } else if (inspected.missing) {
        view.state = 'missing'
        view.status = 'container removed'
        view.lastError =
          view.lastError ??
          'The database container is not present. Use Recreate to restore it using the existing data volume.'
      } else {
        if (inspected.id && inspected.id !== resource.containerId) {
          resource.containerId = inspected.id
          view.containerId = inspected.id
        }
        view.state = inspected.state ?? 'unknown'
        if (inspected.health) view.health = inspected.health
        view.status = inspected.status ?? view.state
      }
    }
  }

  // Ephemeral loopback ports are reassigned by Docker whenever the container
  // starts, so resync the actual ports from the running containers before
  // opening tunnels or displaying connection details.
  if (view.state === 'running') {
    let portsChanged = false
    const portContainer =
      resource.kind === 's3'
        ? resource.proxyContainerName ?? proxyContainerNameFor(resource.slug)
        : resource.containerName
    const primaryContainerPort =
      resource.kind === 'postgres'
        ? 5432
        : resource.kind === 'mysql'
          ? 3306
          : SEAWEEDFS_S3_CONTAINER_PORT
    const resolvedPrimary = await resolveContainerPort(
      resource.deviceId,
      portContainer,
      primaryContainerPort
    )
    if (resolvedPrimary !== undefined && resolvedPrimary !== resource.hostPort) {
      resource.hostPort = resolvedPrimary
      portsChanged = true
    }
    if (portsChanged) {
      resource.updatedAt = nowIso()
      view.hostPort = resource.hostPort
      await saveResourceRecord(resource)
    }
  }

  const credentials = decryptCredentials(resource)
  const connected = getDeviceStatus(resource.deviceId).state === 'connected'

  const databaseMeta =
    resource.kind === 'mysql' ? resource.mysql : resource.kind === 'postgres' ? resource.postgres : undefined
  if (isDatabaseKind(resource.kind) && databaseMeta && credentials?.password) {
    const isMysql = resource.kind === 'mysql'
    const identity = isMysql
      ? mysqlAppIdentity(resource, credentials)
      : postgresAppIdentity(resource, credentials)
    const username = identity.username ?? databaseMeta.username
    const password = identity.password ?? credentials.password
    const database = databaseMeta.database
    const ready = view.state === 'running' && (!view.health || view.health === 'healthy')
    const info: NonNullable<ManagedResourceView['postgres']> = {
      username,
      database,
      password,
      ready,
      tunnelOpen: false
    }
    const scheme = isMysql ? 'mysql' : 'postgresql'
    const containerPort = isMysql ? 3306 : 5432
    const query = isMysql ? '' : '?sslmode=disable'
    const connectionUri = (host: string, port: number): string =>
      `${scheme}://${encodeURIComponent(username)}:${encodeURIComponent(
        password
      )}@${host}:${port}/${encodeURIComponent(database)}${query}`
    if (resource.networkAlias) {
      info.aliasConnectionString = connectionUri(resource.networkAlias, containerPort)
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
      info.tunnelOpen = true
      info.localPort = tunnel.localPort
      info.connectionString = connectionUri('127.0.0.1', tunnel.localPort)
    }

    if (isMysql) view.mysql = info
    else view.postgres = info

    if (view.state === 'running') {
      const usage = await getDatabaseStorageUsageMb(resource)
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
      secretKey: credentials.secretKey,
      pathStyle: true
    }
    if (resource.bucketName) view.s3.bucketName = resource.bucketName
    if (resource.hostPort) view.s3.remoteApiPort = resource.hostPort
    if (resource.networkName) {
      const alias = resource.networkAlias || resource.slug
      view.s3.containerEndpoint = `http://${alias}:${SEAWEEDFS_S3_CONTAINER_PORT}`
    }
    if (connected && resource.hostPort && view.state === 'running') {
      const apiTunnel = await openTunnel(resource.deviceId, resource.hostPort, '127.0.0.1').catch(
        () => ({ ok: false as const })
      )
      if (apiTunnel.ok && apiTunnel.tunnel) {
        view.s3.apiPort = apiTunnel.tunnel.localPort
        view.s3.apiEndpoint = apiTunnel.tunnel.url
      }
    }
    if (view.state === 'running') {
      const usage = await getResourceStorageUsageMb(
        resource,
        resource.containerName,
        SEAWEEDFS_DATA_PATH
      )
      if (usage !== undefined) view.storageUsageMb = usage
      const estimated = resource.estimatedStorageGb
      if (estimated !== undefined && usage !== undefined) {
        const estimatedMb = estimated * 1024
        if (usage >= estimatedMb * 0.9) {
          view.storageWarning = `Storage usage (${usage} MB) is close to the estimated ${estimated} GB allocation.`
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

async function connectStorageProjectNetwork(
  resource: StoredResource,
  gatewayName: string
): Promise<{ ok: boolean; error?: string }> {
  if (!resource.networkName) return { ok: true }
  const alias = resource.networkAlias || resource.slug
  const result = await execDocker(
    resource.deviceId,
    ['network', 'connect', '--alias', alias, resource.networkName, gatewayName],
    20_000
  )
  if (!result.ok || result.code !== 0) {
    const detail = [result.stderr?.trim(), result.error?.trim()].filter(Boolean).join('\n')
    return {
      ok: false,
      error:
        detail ||
        `Unable to connect the S3 gateway to project network “${resource.networkName}”.`
    }
  }
  return { ok: true }
}

async function ensureDefaultBucket(
  resource: StoredResource,
  credentials: ResourceCredentials
): Promise<{ ok: boolean; error?: string }> {
  if (!resource.bucketName || !credentials.adminAccessKey || !credentials.adminSecretKey) {
    return { ok: false, error: 'The storage administrator credentials are unavailable.' }
  }
  const context: S3Context = {
    resource,
    accessKey: credentials.adminAccessKey,
    secretKey: credentials.adminSecretKey
  }
  try {
    const response = await s3Request(context, 'PUT', `/${resource.bucketName}`)
    if (response.status === 200 || response.status === 204) return { ok: true }
    const code = extractTag(response.body.toString('utf8'), 'Code')
    if (response.status === 409 && (code === 'BucketAlreadyOwnedByYou' || code === 'BucketAlreadyExists')) {
      return { ok: true }
    }
    return {
      ok: false,
      error: s3ErrorMessage(
        response,
        `Unable to create the default bucket “${resource.bucketName}” (${response.status}).`
      )
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Unable to create the default bucket.'
    }
  }
}

async function verifyS3Provisioning(
  resource: StoredResource,
  credentials: ResourceCredentials
): Promise<{ ok: boolean; error?: string }> {
  if (!resource.bucketName || !credentials.accessKey || !credentials.secretKey) {
    return { ok: false, error: 'The storage application credentials are unavailable.' }
  }
  const context: S3Context = {
    resource,
    accessKey: credentials.accessKey,
    secretKey: credentials.secretKey
  }
  try {
    const list = await s3Request(context, 'GET', `/${resource.bucketName}`, {
      'list-type': '2',
      'max-keys': '1'
    })
    if (list.status !== 200) {
      return {
        ok: false,
        error: s3ErrorMessage(
          list,
          `Authenticated S3 bucket access failed with status ${list.status}.`
        )
      }
    }
    const anonymous = await s3Request(
      { ...context, accessKey: 'fleet-anonymous-check', secretKey: 'invalid' },
      'GET',
      `/${resource.bucketName}`
    )
    if (anonymous.status !== 403) {
      return {
        ok: false,
        error: `The S3 gateway did not reject unauthenticated access (status ${anonymous.status}).`
      }
    }
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Unable to verify S3 permissions.'
    }
  }
}

async function createStorageContainers(
  resource: StoredResource,
  credentials: ResourceCredentials,
  imageRef: string,
  secrets: { dir?: string } | undefined
): Promise<{ ok: boolean; error?: string }> {
  if (
    !resource.bucketName ||
    !secrets?.dir ||
    !credentials.accessKey ||
    !credentials.secretKey ||
    !credentials.adminAccessKey ||
    !credentials.adminSecretKey
  ) {
    return { ok: false, error: 'The storage credentials are unavailable; recreate the resource.' }
  }
  const gatewayName = resource.gatewayContainerName ?? gatewayContainerNameFor(resource.slug)
  resource.gatewayContainerName = gatewayName
  const proxyName = resource.proxyContainerName ?? proxyContainerNameFor(resource.slug)
  resource.proxyContainerName = proxyName
  const backendNetwork = resource.storageNetworkName ?? storageNetworkNameFor(resource.slug)
  resource.storageNetworkName = backendNetwork
  resource.secretDir = secrets.dir
  const secretPath = posix.join(secrets.dir, 's3.json')
  const proxyConfigPath = posix.join(secrets.dir, 'proxy.conf')

  const proxyImage = await ensurePinnedImage(
    resource.deviceId,
    NGINX_PROXY_IMAGE,
    'storage proxy',
    resource.proxyImageDigest
  )
  if (!proxyImage.ok || !proxyImage.imageRef) {
    return {
      ok: false,
      error: proxyImage.error ?? 'Unable to prepare the storage proxy image.'
    }
  }
  resource.proxyImageDigest = proxyImage.digestRef ?? proxyImage.imageRef
  const proxyImageRef = proxyImage.imageRef

  const portResult = await allocateStoragePort(resource.deviceId, resource.hostPort)
  if (!portResult.port) {
    return { ok: false, error: portResult.error ?? 'Unable to allocate a loopback port.' }
  }
  resource.hostPort = portResult.port

  const network = await ensureStorageNetwork(resource)
  if (!network.ok) {
    return { ok: false, error: network.error ?? 'Unable to prepare the storage network.' }
  }

  const coreConfig: ContainerConfig = {
    image: imageRef,
    name: resource.containerName,
    restartPolicy: 'unless-stopped',
    publishExposedPort: false,
    labels: {
      'fleet.resource': 's3',
      'fleet.resource.id': resource.id,
      'fleet.resource.name': resource.slug,
      'fleet.resource.type': 'storage',
      'fleet.resource.role': 'core'
    },
    network: { name: backendNetwork },
    volumes: [{ source: resource.volumeName, target: SEAWEEDFS_DATA_PATH }],
    command: [
      'mini',
      '-dir=/data',
      '-s3=false',
      '-webdav=false',
      '-webdav.allowInsecureBind=false',
      '-admin.ui=false',
      '-admin.allowInsecureBind=false',
      '-s3.port.iceberg=0',
      '-s3.port.lance=0',
      '-mq.broker=false',
      '-vector=false',
      '-master.telemetry=false',
      '-ip.bind=0.0.0.0'
    ],
    healthcheck: {
      command: 'curl -fsS -o /dev/null http://127.0.0.1:9333/cluster/status',
      intervalSeconds: 5,
      timeoutSeconds: 3,
      retries: 18,
      startPeriodSeconds: 5
    }
  }
  if (resource.cpus !== undefined) coreConfig.cpus = resource.cpus
  if (resource.memoryMb !== undefined) coreConfig.memoryMb = resource.memoryMb

  const coreCreated = await createContainer(resource.deviceId, coreConfig)
  if (!coreCreated.ok) {
    return {
      ok: false,
      error: coreCreated.error ?? 'Docker could not create the storage core container.'
    }
  }
  if (coreCreated.containerId) resource.containerId = coreCreated.containerId
  const coreReady = await waitForResourceHealthy(resource.deviceId, resource.containerName)
  if (!coreReady.ok) {
    return { ok: false, error: coreReady.error ?? 'The storage core did not become healthy.' }
  }

  const gatewayConfig: ContainerConfig = {
    image: imageRef,
    name: gatewayName,
    entrypoint: SEAWEEDFS_ENTRYPOINT,
    restartPolicy: 'unless-stopped',
    publishExposedPort: false,
    labels: {
      'fleet.resource': 's3',
      'fleet.resource.id': resource.id,
      'fleet.resource.name': resource.slug,
      'fleet.resource.type': 'storage',
      'fleet.resource.role': 'gateway'
    },
    network: { name: backendNetwork },
    volumes: [{ source: secretPath, target: SEAWEEDFS_CONFIG_PATH, readOnly: true }],
    command: [
      '-logtostderr=true',
      's3',
      `-filer=${resource.containerName}:8888`,
      `-port=${SEAWEEDFS_S3_CONTAINER_PORT}`,
      '-ip.bind=0.0.0.0',
      `-config=${SEAWEEDFS_CONFIG_PATH}`,
      `-region=${S3_REGION}`,
      '-iam=false',
      '-port.iceberg=0',
      '-port.lance=0',
      '-mq.broker=false',
      '-autoCreateBucket=false'
    ],
    healthcheck: {
      command:
        'code=$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:8333/); [ "$code" = "200" ] || [ "$code" = "403" ]',
      intervalSeconds: 5,
      timeoutSeconds: 3,
      retries: 18,
      startPeriodSeconds: 5
    }
  }
  const gatewayCreated = await createContainer(resource.deviceId, gatewayConfig)
  if (!gatewayCreated.ok) {
    return {
      ok: false,
      error: gatewayCreated.error ?? 'Docker could not create the storage S3 gateway container.'
    }
  }
  if (gatewayCreated.containerId) resource.gatewayContainerId = gatewayCreated.containerId
  const gatewayReady = await waitForResourceHealthy(resource.deviceId, gatewayName)
  if (!gatewayReady.ok) {
    return { ok: false, error: gatewayReady.error ?? 'The storage S3 gateway did not become healthy.' }
  }

  const proxyConfig: ContainerConfig = {
    image: proxyImageRef,
    name: proxyName,
    entrypoint: NGINX_PROXY_ENTRYPOINT,
    restartPolicy: 'unless-stopped',
    publishExposedPort: false,
    labels: {
      'fleet.resource': 's3',
      'fleet.resource.id': resource.id,
      'fleet.resource.name': resource.slug,
      'fleet.resource.type': 'storage',
      'fleet.resource.role': 'proxy'
    },
    network: { name: backendNetwork },
    volumes: [{ source: proxyConfigPath, target: NGINX_CONFIG_PATH, readOnly: true }],
    ports: [
      {
        hostIp: '127.0.0.1',
        hostPort: resource.hostPort,
        containerPort: SEAWEEDFS_S3_CONTAINER_PORT,
        protocol: 'tcp'
      }
    ],
    command: ['-g', 'daemon off;', '-c', NGINX_CONFIG_PATH],
    healthcheck: {
      command: `nc -z 127.0.0.1 ${SEAWEEDFS_S3_CONTAINER_PORT}`,
      intervalSeconds: 5,
      timeoutSeconds: 3,
      retries: 18,
      startPeriodSeconds: 3
    }
  }
  const proxyCreated = await createContainer(resource.deviceId, proxyConfig)
  if (!proxyCreated.ok) {
    return {
      ok: false,
      error: proxyCreated.error ?? 'Docker could not create the storage proxy container.'
    }
  }
  if (proxyCreated.containerId) resource.proxyContainerId = proxyCreated.containerId

  const connected = await connectStorageProjectNetwork(resource, proxyName)
  if (!connected.ok) {
    return { ok: false, error: connected.error ?? 'Unable to attach the storage network.' }
  }

  const actualPort =
    proxyCreated.portMapping?.hostPort ??
    (await resolveContainerPort(resource.deviceId, proxyName, SEAWEEDFS_S3_CONTAINER_PORT))
  if (actualPort !== undefined) resource.hostPort = actualPort

  const proxyReady = await waitForResourceHealthy(resource.deviceId, proxyName)
  if (!proxyReady.ok) {
    return { ok: false, error: proxyReady.error ?? 'The storage S3 proxy did not become healthy.' }
  }
  const apiReady = await waitForS3ApiReady(resource, credentials)
  if (!apiReady.ok) {
    return { ok: false, error: apiReady.error ?? 'The S3 API did not become ready.' }
  }
  const bucket = await ensureDefaultBucket(resource, credentials)
  if (!bucket.ok) {
    return { ok: false, error: bucket.error ?? 'Unable to create the default bucket.' }
  }
  const verified = await verifyS3Provisioning(resource, credentials)
  if (!verified.ok) {
    return { ok: false, error: verified.error ?? 'Unable to verify S3 permissions.' }
  }
  return { ok: true }
}

async function createResourceContainer(
  resource: StoredResource,
  credentials: ResourceCredentials
): Promise<{ ok: boolean; error?: string }> {
  let postgresSecrets: { dir?: string } | undefined
  let mysqlSecrets: { dir?: string } | undefined
  let s3Secrets: { dir?: string } | undefined
  let imageRef = resource.image

  if (resource.kind === 'postgres') {
    const template = getPostgresTemplate(resource)
    const image = await ensurePinnedImage(
      resource.deviceId,
      template.image,
      'PostgreSQL',
      resource.imageDigest
    )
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
  } else if (resource.kind === 'mysql') {
    const template = getMysqlTemplate(resource)
    const image = await ensurePinnedImage(
      resource.deviceId,
      template.image,
      'MySQL',
      resource.imageDigest
    )
    if (!image.ok || !image.imageRef) {
      return { ok: false, error: image.error ?? 'Unable to prepare the MySQL image.' }
    }
    imageRef = image.imageRef
    resource.image = template.image
    resource.imageDigest = image.digestRef ?? image.imageRef
    const secrets = await writeMysqlSecretFiles(resource, credentials)
    if (!secrets.ok) {
      return { ok: false, error: secrets.error ?? 'Unable to store MySQL credentials.' }
    }
    mysqlSecrets = secrets
  } else {
    const image = await ensurePinnedImage(
      resource.deviceId,
      SEAWEEDFS_IMAGE,
      'SeaweedFS',
      resource.imageDigest
    )
    if (!image.ok || !image.imageRef) {
      return { ok: false, error: image.error ?? 'Unable to prepare the SeaweedFS image.' }
    }
    imageRef = image.imageRef
    resource.image = SEAWEEDFS_IMAGE
    resource.imageDigest = image.digestRef ?? image.imageRef
    const secrets = await writeS3SecretFiles(resource, credentials)
    if (!secrets.ok) {
      return { ok: false, error: secrets.error ?? 'Unable to store storage credentials.' }
    }
    s3Secrets = secrets
  }

  if (resource.kind === 's3') {
    return createStorageContainers(resource, credentials, imageRef, s3Secrets)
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
  if (isDatabaseKind(resource.kind)) {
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
  } else if (resource.kind === 'mysql') {
    if (!resource.mysql || !credentials.password || !credentials.appPassword || !mysqlSecrets?.dir) {
      return { ok: false, error: 'The MySQL credentials are unavailable; recreate the resource.' }
    }
    const template = getMysqlTemplate(resource)
    const portResult = await allocateRemotePort(resource.deviceId, resource.hostPort)
    if (!portResult.port) {
      return { ok: false, error: portResult.error ?? 'Unable to allocate a loopback port.' }
    }
    resource.hostPort = portResult.port
    const rootPasswordPath = posix.join(mysqlSecrets.dir, 'mysql-root-password')
    const appPasswordPath = posix.join(mysqlSecrets.dir, 'mysql-app-password')
    const appConfigPath = posix.join(mysqlSecrets.dir, 'mysql-app.cnf')
    const adminConfigPath = posix.join(mysqlSecrets.dir, 'mysql-admin.cnf')
    config.volumes = [
      { source: resource.volumeName, target: template.dataTarget },
      { source: rootPasswordPath, target: MYSQL_ROOT_PASSWORD_FILE, readOnly: true },
      { source: appPasswordPath, target: MYSQL_APP_PASSWORD_FILE, readOnly: true },
      { source: appConfigPath, target: MYSQL_APP_CONFIG_FILE, readOnly: true },
      { source: adminConfigPath, target: MYSQL_ADMIN_CONFIG_FILE, readOnly: true }
    ]
    config.env = [
      { key: 'MYSQL_ROOT_PASSWORD_FILE', value: MYSQL_ROOT_PASSWORD_FILE },
      { key: 'MYSQL_DATABASE', value: resource.mysql.database },
      {
        key: 'MYSQL_USER',
        value: resource.mysql.appUsername ?? MYSQL_APP_USERNAME
      },
      { key: 'MYSQL_PASSWORD_FILE', value: MYSQL_APP_PASSWORD_FILE }
    ]
    config.ports = [
      { hostIp: '127.0.0.1', hostPort: resource.hostPort, containerPort: 3306, protocol: 'tcp' }
    ]
    config.healthcheck = {
      command: `mysql --defaults-extra-file=${MYSQL_ADMIN_CONFIG_FILE} --connect-timeout=5 -N -B -e "SELECT 1"`,
      intervalSeconds: 5,
      timeoutSeconds: 5,
      retries: 18,
      startPeriodSeconds: 15
    }
  }

  const created = await createContainer(resource.deviceId, config)
  if (!created.ok) {
    return { ok: false, error: created.error ?? 'Docker could not create the resource container.' }
  }
  if (created.containerId) resource.containerId = created.containerId

  if (isDatabaseKind(resource.kind)) {
    const containerPort = resource.kind === 'mysql' ? 3306 : 5432
    const port =
      created.portMapping?.hostPort ??
      (await resolveContainerPort(resource.deviceId, resource.containerName, containerPort))
    if (port !== undefined) resource.hostPort = port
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
  if (resource.kind === 'mysql' && resource.mysql) {
    const verified = await verifyMysqlConnection(resource)
    if (!verified.ok) {
      return {
        ok: false,
        error: `The MySQL server started, but authenticated application connectivity failed: ${
          verified.error ?? 'unknown error'
        }`
      }
    }
    resource.mysql.appRoleInitialized = true
  }
  return { ok: true }
}

async function cleanupFailedProvision(resource: StoredResource): Promise<void> {
  if (resource.kind === 's3') {
    const proxyName = resource.proxyContainerName ?? proxyContainerNameFor(resource.slug)
    const gatewayName = resource.gatewayContainerName ?? gatewayContainerNameFor(resource.slug)
    const tunnel = findResourceTunnel(resource)
    if (tunnel) closeTunnel(tunnel.id)
    await execDocker(resource.deviceId, ['rm', '-f', proxyName], 20_000).catch(
      () => undefined
    )
    await execDocker(resource.deviceId, ['rm', '-f', gatewayName], 20_000).catch(
      () => undefined
    )
  }
  await execDocker(resource.deviceId, ['rm', '-f', resource.containerName], 20_000).catch(
    () => undefined
  )
  if (resource.kind === 's3') {
    await execDocker(
      resource.deviceId,
      ['network', 'rm', resource.storageNetworkName ?? storageNetworkNameFor(resource.slug)],
      20_000
    ).catch(() => undefined)
  }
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
    const isMysql = kind === 'mysql'
    const isDatabase = isPostgres || isMysql
    const databaseOptions = isDatabase
      ? validateDatabaseOptions(
          request as ResourceCreateDatabaseRequest,
          isMysql ? 'mysql' : 'postgres'
        )
      : {}
    if (databaseOptions.error) return { ok: false, error: databaseOptions.error }
    const storageOptions = isDatabase
      ? {}
      : validateStorageOptions(request as ResourceCreateStorageRequest)
    if (storageOptions.error) return { ok: false, error: storageOptions.error }

    const store = await readStore()
    if (store.resources.some((item) => item.name.toLowerCase() === name.toLowerCase())) {
      return { ok: false, error: `A managed resource named “${name}” already exists.` }
    }

    let deviceId = validation.deviceId
    const requestedDevice =
      deviceId && deviceId.toLowerCase() !== 'auto' ? deviceId : undefined
    const estimatedStorageGb = isDatabase
      ? databaseOptions.estimatedStorageGb ?? DEFAULT_ESTIMATED_STORAGE_GB
      : storageOptions.estimatedStorageGb ?? DEFAULT_ESTIMATED_STORAGE_GB
    const placement = await selectResourcePlacement({
      appliesTo: isDatabase ? 'databases' : 'storage',
      deviceId: requestedDevice,
      cpus,
      memoryMb,
      estimatedStorageGb: estimatedStorageGb + STORAGE_HEADROOM_GB,
      supportedArches: isDatabase
        ? isMysql
          ? MYSQL_SUPPORTED_ARCHES
          : POSTGRES_SUPPORTED_ARCHES
        : STORAGE_SUPPORTED_ARCHES
    })
    if (!placement.ok || !placement.deviceId) {
      const message =
        placement.error ??
        `No eligible device can host the ${isDatabase ? 'database' : 'storage allocation'}.`
      if (/policy/i.test(message)) {
        await logActivity({
          category: 'policy',
          level: 'warning',
          title: isDatabase
            ? 'Database provisioning blocked by policy'
            : 'Storage provisioning blocked by policy',
          detail: message,
          related: {
            ...(requestedDevice ? { deviceId: requestedDevice } : {}),
            resourceName: name
          }
        })
      }
      return { ok: false, error: message }
    }
    deviceId = placement.deviceId

    const device = await getPairedDeviceById(deviceId)
    if (!device) return { ok: false, error: 'The selected device is no longer paired.' }
    const dockerError = await ensureDeviceDocker(deviceId)
    if (dockerError) return { ok: false, error: dockerError }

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
    if (kind === 's3') {
      for (const candidate of [gatewayContainerNameFor(slug), proxyContainerNameFor(slug)]) {
        const existingExtra = await containerExists(deviceId, candidate)
        if (existingExtra.error) return { ok: false, error: existingExtra.error }
        if (existingExtra.exists) {
          return {
            ok: false,
            error: `A container named “${candidate}” already exists on the device. Remove it or choose another name.`
          }
        }
      }
    }

    let credentials: ResourceCredentials
    let postgres: StoredResource['postgres']
    let mysql: StoredResource['mysql']
    let template: PostgresTemplate | undefined
    if (isDatabase) {
      template = isMysql
        ? MYSQL_TEMPLATES[databaseOptions.version ?? MYSQL_DEFAULT_VERSION]
        : POSTGRES_TEMPLATES[databaseOptions.version ?? POSTGRES_DEFAULT_VERSION]
      const database =
        databaseOptions.databaseName ?? `app_${slug.replace(/-/g, '_')}`.slice(0, 63)
      const adminPassword =
        databaseOptions.adminPassword ?? randomBytes(24).toString('hex')
      const appPassword = databaseOptions.appPassword ?? randomBytes(24).toString('hex')
      credentials = { password: adminPassword, appPassword }
      if (isMysql) {
        mysql = {
          username: MYSQL_ADMIN_USERNAME,
          database,
          appUsername: MYSQL_APP_USERNAME,
          appRoleInitialized: false
        }
      } else {
        postgres = {
          username: POSTGRES_ADMIN_USERNAME,
          database,
          appUsername: POSTGRES_APP_USERNAME,
          appRoleInitialized: false
        }
      }
    } else {
      credentials = {
        accessKey: `fleet${randomBytes(5).toString('hex')}`,
        secretKey: randomBytes(24).toString('hex'),
        adminAccessKey: `fleetadmin${randomBytes(4).toString('hex')}`,
        adminSecretKey: randomBytes(24).toString('hex')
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
      image: template ? template.image : SEAWEEDFS_IMAGE,
      createdAt: now,
      updatedAt: now,
      encryptedCredentials
    }
    if (cpus !== undefined) resource.cpus = cpus
    if (memoryMb !== undefined) resource.memoryMb = memoryMb
    if (networkName) resource.networkName = networkName
    if (networkAlias) resource.networkAlias = networkAlias
    if (postgres) resource.postgres = postgres
    if (mysql) resource.mysql = mysql
    if (!isDatabase) {
      resource.bucketName = storageOptions.bucketName
      resource.estimatedStorageGb =
        storageOptions.estimatedStorageGb ?? DEFAULT_ESTIMATED_STORAGE_GB
      resource.gatewayContainerName = gatewayContainerNameFor(slug)
      resource.proxyContainerName = proxyContainerNameFor(slug)
      resource.storageNetworkName = storageNetworkNameFor(slug)
    }
    if (template) {
      resource.version = template.version
      resource.estimatedStorageGb =
        databaseOptions.estimatedStorageGb ?? DEFAULT_ESTIMATED_STORAGE_GB
      const image = await ensurePinnedImage(
        deviceId,
        template.image,
        isMysql ? 'MySQL' : 'PostgreSQL'
      )
      if (!image.ok || !image.imageRef) {
        return {
          ok: false,
          error:
            image.error ??
            `Unable to pull the ${isMysql ? 'MySQL' : 'PostgreSQL'} image.`
        }
      }
      resource.imageDigest = image.digestRef ?? image.imageRef
      const volumeCreated = await createResourceVolume(resource, 'database')
      if (!volumeCreated.ok) {
        return { ok: false, error: volumeCreated.error ?? 'Unable to create the data volume.' }
      }
    } else {
      const image = await ensurePinnedImage(deviceId, SEAWEEDFS_IMAGE, 'SeaweedFS')
      if (!image.ok || !image.imageRef) {
        return {
          ok: false,
          error: image.error ?? 'Unable to pull the SeaweedFS image.'
        }
      }
      resource.imageDigest = image.digestRef ?? image.imageRef
      const volumeCreated = await createResourceVolume(resource, 'storage')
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
        isDatabase
          ? `${isMysql ? 'MySQL' : 'PostgreSQL'} ${
              template?.version ?? (isMysql ? MYSQL_DEFAULT_VERSION : POSTGRES_DEFAULT_VERSION)
            } database “${name}” is ready on ${device.name}.`
          : `S3-compatible object storage “${name}” with bucket “${
              storageOptions.bucketName ?? ''
            }” is running on ${device.name}.`
    }
  })
}

export function createDatabaseResource(
  request: ResourceCreateDatabaseRequest
): Promise<ResourceCreateResult> {
  const kind: ManagedResourceKind = request.engine === 'mysql' ? 'mysql' : 'postgres'
  return createResource(kind, request)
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

async function removeResourceContainers(
  resource: StoredResource
): Promise<{ ok: boolean; error?: string }> {
  const names =
    resource.kind === 's3'
      ? [
          resource.proxyContainerName ?? proxyContainerNameFor(resource.slug),
          resource.gatewayContainerName ?? gatewayContainerNameFor(resource.slug),
          resource.containerName
        ]
      : [resource.containerName]
  for (const name of names) {
    const existing = await containerExists(resource.deviceId, name)
    if (existing.error) return { ok: false, error: existing.error }
    if (existing.exists && existing.resourceId !== resource.id) {
      return {
        ok: false,
        error: `Container “${name}” is not managed by this resource.`
      }
    }
    if (existing.exists) {
      const removeResult = await execDocker(resource.deviceId, ['rm', '-f', name], 30_000)
      if (!removeResult.ok) {
        const detail = [removeResult.stderr?.trim(), removeResult.error?.trim()]
          .filter(Boolean)
          .join('\n')
        return { ok: false, error: detail || 'Docker could not remove the resource container.' }
      }
    }
  }
  return { ok: true }
}

async function removeStorageNetwork(resource: StoredResource): Promise<void> {
  if (resource.kind !== 's3') return
  const name = resource.storageNetworkName ?? storageNetworkNameFor(resource.slug)
  await execDocker(resource.deviceId, ['network', 'rm', name], 20_000).catch(() => undefined)
}

async function performStorageLifecycleAction(
  resource: StoredResource,
  action: 'start' | 'stop' | 'restart'
): Promise<{ ok: boolean; error?: string }> {
  const gatewayName = resource.gatewayContainerName ?? gatewayContainerNameFor(resource.slug)
  const proxyName = resource.proxyContainerName ?? proxyContainerNameFor(resource.slug)
  const coreCheck = await containerExists(resource.deviceId, resource.containerName)
  if (coreCheck.error) return { ok: false, error: coreCheck.error }
  const gatewayCheck = await containerExists(resource.deviceId, gatewayName)
  if (gatewayCheck.error) return { ok: false, error: gatewayCheck.error }
  const proxyCheck = await containerExists(resource.deviceId, proxyName)
  if (proxyCheck.error) return { ok: false, error: proxyCheck.error }
  if (!coreCheck.exists || !gatewayCheck.exists || !proxyCheck.exists) {
    return {
      ok: false,
      error: `The storage containers for “${resource.name}” are missing. Use Recreate to recreate them while preserving data.`
    }
  }
  if (
    coreCheck.resourceId !== resource.id ||
    gatewayCheck.resourceId !== resource.id ||
    proxyCheck.resourceId !== resource.id
  ) {
    return { ok: false, error: 'The storage containers are not managed by this resource.' }
  }

  const stopContainer = async (name: string): Promise<{ ok: boolean; error?: string }> => {
    const result = await execDocker(resource.deviceId, ['stop', '-t', '10', name], 45_000)
    if (!result.ok || result.code !== 0) {
      const detail = [result.stderr?.trim(), result.error?.trim()].filter(Boolean).join('\n')
      return { ok: false, error: detail || `Docker could not stop “${name}”.` }
    }
    return { ok: true }
  }
  const startContainer = async (name: string): Promise<{ ok: boolean; error?: string }> => {
    const result = await execDocker(resource.deviceId, ['start', name], 45_000)
    if (!result.ok || result.code !== 0) {
      const detail = [result.stderr?.trim(), result.error?.trim()].filter(Boolean).join('\n')
      return { ok: false, error: detail || `Docker could not start “${name}”.` }
    }
    const ready = await waitForResourceHealthy(resource.deviceId, name, 60_000)
    if (!ready.ok) return { ok: false, error: ready.error ?? `“${name}” did not become healthy.` }
    return { ok: true }
  }

  if (action === 'stop' || action === 'restart') {
    const proxyStopped = await stopContainer(proxyName)
    if (!proxyStopped.ok) return proxyStopped
    const gatewayStopped = await stopContainer(gatewayName)
    if (!gatewayStopped.ok) return gatewayStopped
    const coreStopped = await stopContainer(resource.containerName)
    if (!coreStopped.ok) return coreStopped
    const tunnel = findResourceTunnel(resource)
    if (tunnel) closeTunnel(tunnel.id)
  }
  if (action === 'stop') return { ok: true }

  const coreStarted = await startContainer(resource.containerName)
  if (!coreStarted.ok) return coreStarted
  const gatewayStarted = await startContainer(gatewayName)
  if (!gatewayStarted.ok) return gatewayStarted
  const proxyStarted = await startContainer(proxyName)
  if (!proxyStarted.ok) return proxyStarted
  const credentials = decryptCredentials(resource)
  if (!credentials) {
    return {
      ok: false,
      error: 'Storage credentials could not be decrypted, so the S3 API cannot be verified.'
    }
  }
  const apiReady = await waitForS3ApiReady(resource, credentials)
  if (!apiReady.ok) {
    return { ok: false, error: apiReady.error ?? 'The S3 API did not become ready.' }
  }
  return { ok: true }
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
      const dockerError = await ensureDeviceDocker(resource.deviceId)
      if (dockerError) return { ok: false, error: dockerError }
      const credentials = decryptCredentials(resource)
      if (!credentials) {
        return { ok: false, error: 'The resource credentials could not be decrypted.' }
      }
      const verified =
        resource.kind === 's3'
          ? await verifyS3Provisioning(resource, credentials)
          : await verifyDatabaseConnection(resource, credentials)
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
        output:
          resource.kind === 's3'
            ? 'Authenticated S3 connection test succeeded.'
            : 'Authenticated connection test succeeded.'
      }
    }

    if (action === 'remove-instance') {
      const dockerError = await ensureDeviceDocker(resource.deviceId)
      if (dockerError) return { ok: false, error: dockerError }
      const removed = await removeResourceContainers(resource)
      if (!removed.ok) {
        return { ok: false, error: removed.error ?? 'Docker could not remove the resource containers.' }
      }
      const tunnel = findResourceTunnel(resource)
      if (tunnel) closeTunnel(tunnel.id)
      if (resource.kind === 's3') await removeStorageNetwork(resource)
      resource.containerId = undefined
      if (resource.kind === 's3') {
        resource.gatewayContainerId = undefined
        resource.proxyContainerId = undefined
      }
      resource.tunnelEnabled = false
      resource.tunnelId = undefined
      resource.lastError = undefined
      await saveResourceRecord(resource)
      return {
        ok: true,
        resource: await buildResourceView(resource),
        output: `${
          resource.kind === 's3' ? 'Containers' : 'Container'
        } for “${resource.name}” removed. Volume “${resource.volumeName}” and its data were kept.`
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
          error: `Deleting the ${
            resource.kind === 's3' ? 'storage allocation' : 'database'
          } permanently removes persistent data. Type the exact resource name “${resource.name}” to confirm.`
        }
      }
      const dockerError = await ensureDeviceDocker(resource.deviceId)
      if (dockerError) return { ok: false, error: dockerError }

      const removed = await removeResourceContainers(resource)
      if (!removed.ok) {
        return { ok: false, error: removed.error ?? 'Docker could not remove the resource containers.' }
      }
      const tunnel = findResourceTunnel(resource)
      if (tunnel) closeTunnel(tunnel.id)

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

      if (resource.kind === 's3') await removeStorageNetwork(resource)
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
      if (resource.kind === 's3') {
        const result = await performStorageLifecycleAction(resource, action)
        if (!result.ok) {
          resource.lastError = result.error
          await saveResourceRecord(resource)
          return {
            ok: false,
            resource: await buildResourceView(resource),
            error: result.error ?? `Unable to ${action} the storage containers.`
          }
        }
        resource.lastError = undefined
        await saveResourceRecord(resource)
        return { ok: true, resource: await buildResourceView(resource) }
      }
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
    const volumeCheck = await ensureResourceVolumeExists(
      resource,
      resource.kind === 's3' ? 'object storage' : 'database'
    )
    if (!volumeCheck.ok) {
      return { ok: false, error: volumeCheck.error ?? 'The data volume is missing.' }
    }
    const removedOld = await removeResourceContainers(resource)
    if (!removedOld.ok) {
      return { ok: false, error: removedOld.error ?? 'Docker could not remove the old containers.' }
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

// Database SQL access ------------------------------------------------------

async function execPostgresClientQuery(
  resource: StoredResource,
  sql: string,
  options: { tuplesOnly?: boolean; timeoutMs?: number } = {}
): Promise<{ ok: boolean; stdout?: string; error?: string }> {
  if (!resource.postgres) return { ok: false, error: 'The PostgreSQL metadata is missing.' }
  const credentials = decryptCredentials(resource)
  if (!credentials) return { ok: false, error: 'The database credentials could not be decrypted.' }
  const identity = postgresAppIdentity(resource, credentials)
  if (!identity.username) {
    return { ok: false, error: 'The database application role is not configured.' }
  }
  const psqlArgs = [
    'psql',
    ...(identity.legacy ? [] : ['-h', '127.0.0.1', '-p', '5432']),
    ...(options.tuplesOnly ? ['-tA'] : []),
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
    options.timeoutMs ?? SQL_STATEMENT_TIMEOUT_MS + 15_000
  )
  const detail = [result.stderr?.trim(), result.error?.trim(), result.stdout?.trim()]
    .filter(Boolean)
    .join('\n')
  if (!result.ok || result.code !== 0) {
    return { ok: false, stdout: result.stdout ?? '', error: detail || 'The SQL command failed.' }
  }
  return { ok: true, stdout: result.stdout ?? '' }
}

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
  if (!resource || !isDatabaseKind(resource.kind)) {
    return { ok: false, error: 'The database resource was not found.' }
  }
  const dockerError = await ensureDeviceDocker(resource.deviceId)
  if (dockerError) return { ok: false, error: dockerError }

  if (resource.kind === 'mysql') {
    const result = await execMysql(
      resource,
      `SET SESSION max_execution_time = ${SQL_STATEMENT_TIMEOUT_MS};\n${sql}`,
      { table: true, timeoutMs: SQL_STATEMENT_TIMEOUT_MS + 15_000 }
    )
    let output = (result.stdout ?? '').trim()
    if (output.length > MAX_SQL_OUTPUT_CHARS) {
      output = `${output.slice(0, MAX_SQL_OUTPUT_CHARS)}\n… output truncated at ${MAX_SQL_OUTPUT_CHARS} characters.`
    }
    if (!result.ok) {
      return { ok: false, output, error: result.error ?? output ?? 'The SQL command failed.' }
    }
    return { ok: true, output: output || '(no output)' }
  }

  const result = await execPostgresClientQuery(resource, sql)
  let output = (result.ok ? result.stdout?.trim() : result.error) ?? ''
  if (output.length > MAX_SQL_OUTPUT_CHARS) {
    output = `${output.slice(0, MAX_SQL_OUTPUT_CHARS)}\n… output truncated at ${MAX_SQL_OUTPUT_CHARS} characters.`
  }
  if (!result.ok) {
    return {
      ok: false,
      output,
      error: output || 'The SQL command failed.'
    }
  }
  return { ok: true, output: output || '(no output)' }
}

// Database browser & role management ---------------------------------------

const ROLE_NAME_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/
const MYSQL_ROLE_NAME_PATTERN = /^[a-z_][a-z0-9_]{0,31}$/
const MYSQL_HOST_PATTERN = /^[A-Za-z0-9_.%:-]{1,64}$/

function normalizeTableType(type: string): string {
  const value = type.trim().toLowerCase()
  if (value === 'view' || value === 'system view') return 'view'
  return 'table'
}

function parseJsonArray<T>(raw: string | undefined): T[] | undefined {
  try {
    const value = JSON.parse((raw ?? '').trim() || '[]') as unknown
    return Array.isArray(value) ? (value as T[]) : undefined
  } catch {
    return undefined
  }
}

function normalizeRowValues(row: Record<string, unknown>): Record<string, string | null> {
  const normalized: Record<string, string | null> = {}
  for (const [key, value] of Object.entries(row)) {
    if (value === null || value === undefined) normalized[key] = null
    else if (typeof value === 'object') normalized[key] = JSON.stringify(value)
    else normalized[key] = String(value)
  }
  return normalized
}

function unescapeMysqlBatchValue(value: string): string | null {
  if (value === 'NULL') return null
  return value.replace(/\\(.)/g, (_match, ch: string) => {
    if (ch === 'n') return '\n'
    if (ch === 't') return '\t'
    if (ch === 'r') return '\r'
    if (ch === '0') return '\0'
    if (ch === '\\') return '\\'
    return ch
  })
}

async function listPostgresTables(resource: StoredResource): Promise<DatabaseTablesResult> {
  const sql = `SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json) FROM (
    SELECT table_schema AS schema, table_name AS name, table_type AS type
    FROM information_schema.tables
    WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
      AND table_schema NOT LIKE 'pg_toast%'
      AND table_schema NOT LIKE 'pg_temp%'
    ORDER BY table_schema, table_name
  ) t`
  const result = await execPostgresClientQuery(resource, sql, { tuplesOnly: true })
  if (!result.ok) return { ok: false, tables: [], error: result.error ?? 'Unable to list tables.' }
  const raw = parseJsonArray<{ schema?: string; name?: string; type?: string }>(result.stdout)
  if (!raw) return { ok: false, tables: [], error: 'Unexpected table list response.' }
  return {
    ok: true,
    tables: raw
      .filter((item) => item.schema && item.name)
      .map((item) => ({
        schema: item.schema as string,
        name: item.name as string,
        type: normalizeTableType(item.type ?? 'table')
      }))
  }
}

async function listMysqlTables(resource: StoredResource): Promise<DatabaseTablesResult> {
  const sql =
    "SELECT table_schema, table_name, table_type FROM information_schema.tables " +
    "WHERE table_schema = DATABASE() AND table_type IN ('BASE TABLE', 'VIEW') " +
    'ORDER BY table_name'
  const result = await execMysql(resource, sql, { timeoutMs: 20_000 })
  if (!result.ok) return { ok: false, tables: [], error: result.error ?? 'Unable to list tables.' }
  const tables: DatabaseTablesResult['tables'] = []
  for (const line of (result.stdout ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue
    const [schema, name, type] = line.split('\t')
    if (!schema || !name) continue
    tables.push({ schema, name, type: normalizeTableType(type ?? 'table') })
  }
  return { ok: true, tables }
}

export async function listDatabaseTables(
  request: DatabaseTablesRequest
): Promise<DatabaseTablesResult> {
  const { resource, error } = await findDatabaseResource(request?.resourceId ?? '')
  if (!resource) return { ok: false, tables: [], error: error ?? 'Database resource not found.' }
  return resource.kind === 'mysql' ? listMysqlTables(resource) : listPostgresTables(resource)
}

export async function previewDatabaseTable(
  request: DatabaseTablePreviewRequest
): Promise<DatabaseTablePreviewResult> {
  const { resource, error } = await findDatabaseResource(request?.resourceId ?? '')
  if (!resource) return { ok: false, error: error ?? 'Database resource not found.' }
  const schema = typeof request.schema === 'string' ? request.schema.trim() : ''
  const table = typeof request.table === 'string' ? request.table.trim() : ''
  if (!schema || !table) return { ok: false, error: 'Select a table to preview.' }
  const limit = Number.isInteger(request.limit)
    ? Math.min(Math.max(request.limit as number, 1), 100)
    : 50
  const tables = await listDatabaseTables({ resourceId: resource.id })
  if (!tables.ok) return { ok: false, error: tables.error }
  if (!tables.tables.some((item) => item.schema === schema && item.name === table)) {
    return { ok: false, error: 'The selected table was not found.' }
  }

  if (resource.kind === 'mysql') {
    const schemaLit = escapeMysqlString(schema)
    const tableLit = escapeMysqlString(table)
    const columnsResult = await execMysql(
      resource,
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns ` +
        `WHERE table_schema = ${schemaLit} AND table_name = ${tableLit} ORDER BY ordinal_position`,
      { timeoutMs: 20_000 }
    )
    if (!columnsResult.ok) {
      return { ok: false, error: columnsResult.error ?? 'Unable to inspect table columns.' }
    }
    const columns = (columnsResult.stdout ?? '')
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => {
        const [name, dataType, isNullable] = line.split('\t')
        return {
          name: unescapeMysqlBatchValue(name ?? '') ?? '',
          dataType: dataType ?? 'unknown',
          nullable: isNullable === 'YES'
        }
      })
      .filter((column) => column.name)
    const rowsResult = await execMysql(
      resource,
      `SELECT * FROM ${escapeMysqlIdentifier(schema)}.${escapeMysqlIdentifier(table)} LIMIT ${
        limit + 1
      }`,
      { skipColumnNames: false, timeoutMs: 20_000 }
    )
    if (!rowsResult.ok) {
      return { ok: false, error: rowsResult.error ?? 'Unable to preview table rows.' }
    }
    const lines = (rowsResult.stdout ?? '').split(/\r?\n/).filter((line) => line.length > 0)
    const header = (lines[0] ?? '').split('\t').map((name) => unescapeMysqlBatchValue(name) ?? '')
    const dataLines = lines.slice(1)
    const truncated = dataLines.length > limit
    const rows = dataLines.slice(0, limit).map((line) => {
      const values = line.split('\t')
      const row: Record<string, string | null> = {}
      header.forEach((name, index) => {
        row[name] = unescapeMysqlBatchValue(values[index] ?? '')
      })
      return row
    })
    return { ok: true, preview: { schema, name: table, columns, rows, truncated } }
  }

  const schemaLit = escapeSqlLiteral(schema)
  const tableLit = escapeSqlLiteral(table)
  const columnsSql = `SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json) FROM (
    SELECT column_name AS name, data_type AS "dataType", (is_nullable = 'YES') AS nullable
    FROM information_schema.columns
    WHERE table_schema = '${schemaLit}' AND table_name = '${tableLit}'
    ORDER BY ordinal_position
  ) t`
  const columnsResult = await execPostgresClientQuery(resource, columnsSql, { tuplesOnly: true })
  if (!columnsResult.ok) {
    return { ok: false, error: columnsResult.error ?? 'Unable to inspect table columns.' }
  }
  const columns = parseJsonArray<{
    name?: string
    dataType?: string
    nullable?: boolean
  }>(columnsResult.stdout)
  if (!columns) return { ok: false, error: 'Unexpected column inspection response.' }

  const rowsSql = `SELECT COALESCE(json_agg(row_to_json(q)), '[]'::json) FROM (
    SELECT * FROM ${escapeSqlIdentifier(schema)}.${escapeSqlIdentifier(table)} LIMIT ${limit + 1}
  ) q`
  const rowsResult = await execPostgresClientQuery(resource, rowsSql, { tuplesOnly: true })
  if (!rowsResult.ok) {
    return { ok: false, error: rowsResult.error ?? 'Unable to preview table rows.' }
  }
  const rawRows = parseJsonArray<Record<string, unknown>>(rowsResult.stdout)
  if (!rawRows) return { ok: false, error: 'Unexpected table preview response.' }
  const truncated = rawRows.length > limit
  const rows = rawRows.slice(0, limit).map(normalizeRowValues)
  return {
    ok: true,
    preview: {
      schema,
      name: table,
      columns: columns
        .filter((column) => column.name)
        .map((column) => ({
          name: column.name as string,
          dataType: column.dataType ?? 'unknown',
          nullable: column.nullable
        })),
      rows,
      truncated
    }
  }
}

function isProtectedDatabaseRole(resource: StoredResource, name: string): boolean {
  if (resource.kind === 'mysql') {
    return (
      name === 'root' ||
      name === MYSQL_APP_USERNAME ||
      name === resource.mysql?.appUsername
    )
  }
  return (
    name === POSTGRES_ADMIN_USERNAME ||
    name === POSTGRES_APP_USERNAME ||
    name === resource.postgres?.username ||
    name === resource.postgres?.appUsername
  )
}

export async function listDatabaseRoles(resourceId: string): Promise<DatabaseRolesResult> {
  const { resource, error } = await findDatabaseResource(resourceId)
  if (!resource) return { ok: false, roles: [], error: error ?? 'Database resource not found.' }

  if (resource.kind === 'mysql') {
    const result = await execMysql(
      resource,
      "SELECT user, host FROM mysql.user WHERE user NOT LIKE 'mysql.%' ORDER BY user, host",
      { admin: true, timeoutMs: 20_000 }
    )
    if (!result.ok) return { ok: false, roles: [], error: result.error ?? 'Unable to list users.' }
    const roles: DatabaseRoleInfo[] = []
    for (const line of (result.stdout ?? '').split(/\r?\n/)) {
      if (!line.trim()) continue
      const [name, host] = line.split('\t')
      if (!name) continue
      roles.push({
        name,
        host: host || '%',
        managed: isProtectedDatabaseRole(resource, name),
        canLogin: true,
        superuser: name === 'root',
        createDb: false,
        createRole: false
      })
    }
    return { ok: true, roles }
  }

  const sql = `SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json) FROM (
    SELECT r.rolname::text AS name,
      r.rolcanlogin AS "canLogin",
      r.rolsuper AS superuser,
      r.rolcreatedb AS "createDb",
      r.rolcreaterole AS "createRole",
      r.rolconnlimit AS "connectionLimit",
      ARRAY(
        SELECT b.rolname::text FROM pg_auth_members m
        JOIN pg_roles b ON m.roleid = b.oid
        WHERE m.member = r.oid
      ) AS "memberOf"
    FROM pg_roles r
    WHERE r.rolname NOT LIKE 'pg_%'
    ORDER BY r.rolname
  ) t`
  const result = await execPostgresClientQuery(resource, sql, { tuplesOnly: true })
  if (!result.ok) return { ok: false, roles: [], error: result.error ?? 'Unable to list roles.' }
  const raw = parseJsonArray<{
    name?: string
    canLogin?: boolean
    superuser?: boolean
    createDb?: boolean
    createRole?: boolean
    connectionLimit?: number
    memberOf?: string[]
  }>(result.stdout)
  if (!raw) return { ok: false, roles: [], error: 'Unexpected role list response.' }
  const roles: DatabaseRoleInfo[] = raw
    .filter((item) => item.name)
    .map((item) => ({
      name: item.name as string,
      managed: isProtectedDatabaseRole(resource, item.name as string),
      canLogin: Boolean(item.canLogin),
      superuser: Boolean(item.superuser),
      createDb: Boolean(item.createDb),
      createRole: Boolean(item.createRole),
      ...(typeof item.connectionLimit === 'number'
        ? { connectionLimit: item.connectionLimit }
        : {}),
      ...(Array.isArray(item.memberOf) ? { memberOf: item.memberOf } : {})
    }))
  return { ok: true, roles }
}

function validateRolePassword(password: unknown): { password?: string; error?: string } {
  if (typeof password !== 'string') return { error: 'Enter a role password.' }
  if (password.length < 8 || password.length > 128 || /[\u0000\r\n]/.test(password)) {
    return { error: 'Role passwords must be 8–128 characters and cannot contain new lines.' }
  }
  return { password }
}

export async function createDatabaseRole(
  request: DatabaseRoleCreateRequest
): Promise<DatabaseRoleOperationResult> {
  const { resource, error } = await findDatabaseResource(request?.resourceId ?? '')
  if (!resource) return { ok: false, error: error ?? 'Database resource not found.' }
  const name = typeof request.name === 'string' ? request.name.trim() : ''
  const passwordResult = validateRolePassword(request.password)
  if (passwordResult.error || !passwordResult.password) {
    return { ok: false, error: passwordResult.error }
  }
  if (resource.kind === 'mysql') {
    if (!MYSQL_ROLE_NAME_PATTERN.test(name)) {
      return {
        ok: false,
        error: 'MySQL user names must start with a lowercase letter or underscore and use lowercase letters, digits and underscores (32 characters max).'
      }
    }
    if (request.createDb || request.createRole || request.superuser) {
      return {
        ok: false,
        error: 'MySQL user creation supports login and database-level privileges only.'
      }
    }
    const database = resource.mysql?.database
    if (!database) return { ok: false, error: 'The MySQL database metadata is missing.' }
    const sql =
      `CREATE USER ${escapeMysqlString(name)}@'%' IDENTIFIED BY ${escapeMysqlString(
        passwordResult.password
      )};\n` +
      `GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, DROP, INDEX, REFERENCES, TRIGGER ` +
      `ON ${escapeMysqlIdentifier(database)}.* TO ${escapeMysqlString(name)}@'%';`
    const result = await runMysqlAdminSql(resource, sql)
    if (!result.ok) return { ok: false, error: result.error ?? 'Unable to create MySQL user.' }
    const roles = await listDatabaseRoles(resource.id)
    return { ok: true, roles: roles.roles }
  }

  if (!ROLE_NAME_PATTERN.test(name)) {
    return {
      ok: false,
      error: 'Role names must start with a lowercase letter or underscore and use lowercase letters, digits and underscores (63 characters max).'
    }
  }
  const canLogin = request.canLogin !== false
  const superuser = request.superuser === true
  const createDb = request.createDb === true
  const createRole = request.createRole === true
  const sql = `CREATE ROLE ${escapeSqlIdentifier(name)} ${canLogin ? 'LOGIN' : 'NOLOGIN'} ${
    superuser ? 'SUPERUSER' : 'NOSUPERUSER'
  } ${createDb ? 'CREATEDB' : 'NOCREATEDB'} ${
    createRole ? 'CREATEROLE' : 'NOCREATEROLE'
  } PASSWORD '${escapeSqlLiteral(passwordResult.password)}';`
  const result = await runPostgresAdminSql(resource, sql)
  if (!result.ok) return { ok: false, error: result.error ?? 'Unable to create role.' }
  const roles = await listDatabaseRoles(resource.id)
  return { ok: true, roles: roles.roles }
}

export async function updateDatabaseRole(
  request: DatabaseRoleUpdateRequest
): Promise<DatabaseRoleOperationResult> {
  const { resource, error } = await findDatabaseResource(request?.resourceId ?? '')
  if (!resource) return { ok: false, error: error ?? 'Database resource not found.' }
  const name = typeof request.name === 'string' ? request.name.trim() : ''
  if (!name) return { ok: false, error: 'Select a role to update.' }
  if (isProtectedDatabaseRole(resource, name)) {
    return { ok: false, error: 'Fleet-managed database roles cannot be modified here.' }
  }
  let password: string | undefined
  if (request.password !== undefined && request.password !== '') {
    const validated = validateRolePassword(request.password)
    if (validated.error || !validated.password) return { ok: false, error: validated.error }
    password = validated.password
  }

  if (resource.kind === 'mysql') {
    const host = typeof request.host === 'string' && request.host.trim() ? request.host.trim() : '%'
    if (!MYSQL_HOST_PATTERN.test(host)) return { ok: false, error: 'Invalid MySQL user host.' }
    if (request.createDb || request.createRole || request.superuser) {
      return { ok: false, error: 'MySQL user updates support password and account lock state only.' }
    }
    const statements: string[] = []
    if (password) {
      statements.push(
        `ALTER USER ${escapeMysqlString(name)}@${escapeMysqlString(host)} IDENTIFIED BY ${escapeMysqlString(
          password
        )};`
      )
    }
    if (request.canLogin === false) {
      statements.push(
        `ALTER USER ${escapeMysqlString(name)}@${escapeMysqlString(host)} ACCOUNT LOCK;`
      )
    } else if (request.canLogin === true) {
      statements.push(
        `ALTER USER ${escapeMysqlString(name)}@${escapeMysqlString(host)} ACCOUNT UNLOCK;`
      )
    }
    if (statements.length === 0) return { ok: false, error: 'No role changes were supplied.' }
    const result = await runMysqlAdminSql(resource, statements.join('\n'))
    if (!result.ok) return { ok: false, error: result.error ?? 'Unable to update MySQL user.' }
    const roles = await listDatabaseRoles(resource.id)
    return { ok: true, roles: roles.roles }
  }

  const actions: string[] = []
  if (request.canLogin !== undefined) actions.push(request.canLogin ? 'LOGIN' : 'NOLOGIN')
  if (request.superuser !== undefined) actions.push(request.superuser ? 'SUPERUSER' : 'NOSUPERUSER')
  if (request.createDb !== undefined) actions.push(request.createDb ? 'CREATEDB' : 'NOCREATEDB')
  if (request.createRole !== undefined) actions.push(request.createRole ? 'CREATEROLE' : 'NOCREATEROLE')
  if (request.connectionLimit !== undefined) {
    if (
      !Number.isInteger(request.connectionLimit) ||
      request.connectionLimit < -1 ||
      request.connectionLimit > 10_000
    ) {
      return { ok: false, error: 'Connection limit must be -1 or a whole number up to 10000.' }
    }
    actions.push(`CONNECTION LIMIT ${request.connectionLimit}`)
  }
  if (password) actions.push(`PASSWORD '${escapeSqlLiteral(password)}'`)
  if (actions.length === 0) return { ok: false, error: 'No role changes were supplied.' }
  const result = await runPostgresAdminSql(
    resource,
    `ALTER ROLE ${escapeSqlIdentifier(name)} WITH ${actions.join(' ')};`
  )
  if (!result.ok) return { ok: false, error: result.error ?? 'Unable to update role.' }
  const roles = await listDatabaseRoles(resource.id)
  return { ok: true, roles: roles.roles }
}

export async function deleteDatabaseRole(
  request: DatabaseRoleDeleteRequest
): Promise<DatabaseRoleOperationResult> {
  const { resource, error } = await findDatabaseResource(request?.resourceId ?? '')
  if (!resource) return { ok: false, error: error ?? 'Database resource not found.' }
  const name = typeof request.name === 'string' ? request.name.trim() : ''
  if (!name) return { ok: false, error: 'Select a role to delete.' }
  if (request.confirmed !== true) {
    return { ok: false, error: `Deleting a role requires confirmation: ${name}.` }
  }
  if (isProtectedDatabaseRole(resource, name)) {
    return { ok: false, error: 'Fleet-managed database roles cannot be deleted here.' }
  }
  if (resource.kind === 'mysql') {
    const host = typeof request.host === 'string' && request.host.trim() ? request.host.trim() : '%'
    if (!MYSQL_HOST_PATTERN.test(host)) return { ok: false, error: 'Invalid MySQL user host.' }
    const result = await runMysqlAdminSql(
      resource,
      `DROP USER ${escapeMysqlString(name)}@${escapeMysqlString(host)};`
    )
    if (!result.ok) return { ok: false, error: result.error ?? 'Unable to delete MySQL user.' }
    const roles = await listDatabaseRoles(resource.id)
    return { ok: true, roles: roles.roles }
  }
  const result = await runPostgresAdminSql(resource, `DROP ROLE ${escapeSqlIdentifier(name)};`)
  if (!result.ok) return { ok: false, error: result.error ?? 'Unable to delete role.' }
  const roles = await listDatabaseRoles(resource.id)
  return { ok: true, roles: roles.roles }
}

// Database logical backups -------------------------------------------------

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

async function findDatabaseResource(
  resourceId: string
): Promise<{ resource?: StoredResource; error?: string }> {
  const trimmed = resourceId?.trim() ?? ''
  if (!trimmed) return { error: 'Select a database resource.' }
  const store = await readStore()
  const resource = store.resources.find((item) => item.id === trimmed)
  if (!resource || !isDatabaseKind(resource.kind)) {
    return { error: 'The database resource was not found.' }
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

async function dumpMysqlToRemoteFile(
  resource: StoredResource,
  remotePath: string
): Promise<{ ok: boolean; error?: string }> {
  if (!resource.mysql) return { ok: false, error: 'The MySQL metadata is missing.' }
  const command =
    `${joinCommand([
      'docker',
      'exec',
      resource.containerName,
      'mysqldump',
      `--defaults-extra-file=${MYSQL_ADMIN_CONFIG_FILE}`,
      '--single-transaction',
      '--routines',
      '--triggers',
      '--no-tablespaces',
      resource.mysql.database
    ])} > ${shellQuote(remotePath)}`
  const result = await execOnDevice(resource.deviceId, command, {
    timeoutMs: BACKUP_OPERATION_TIMEOUT_MS
  })
  if (!result.ok || result.code !== 0) {
    const detail = [result.stderr?.trim(), result.error?.trim(), result.stdout?.trim()]
      .filter(Boolean)
      .join('\n')
    return { ok: false, error: detail || 'mysqldump failed.' }
  }
  return { ok: true }
}

async function restoreMysqlFromRemoteFile(
  resource: StoredResource,
  targetDatabase: string,
  remotePath: string
): Promise<{ ok: boolean; error?: string }> {
  const command =
    `${joinCommand([
      'docker',
      'exec',
      '-i',
      resource.containerName,
      'mysql',
      `--defaults-extra-file=${MYSQL_ADMIN_CONFIG_FILE}`,
      '--batch',
      targetDatabase
    ])} < ${shellQuote(remotePath)}`
  const result = await execOnDevice(resource.deviceId, command, {
    timeoutMs: BACKUP_OPERATION_TIMEOUT_MS
  })
  if (!result.ok || result.code !== 0) {
    const detail = [result.stderr?.trim(), result.error?.trim(), result.stdout?.trim()]
      .filter(Boolean)
      .join('\n')
    return { ok: false, error: detail || 'mysql restore failed.' }
  }
  return { ok: true }
}

async function createMysqlDatabase(
  resource: StoredResource,
  database: string
): Promise<{ ok: boolean; error?: string }> {
  return runMysqlAdminSql(
    resource,
    `CREATE DATABASE ${escapeMysqlIdentifier(database)};`
  )
}

async function dropMysqlDatabase(
  resource: StoredResource,
  database: string
): Promise<{ ok: boolean; error?: string }> {
  return runMysqlAdminSql(
    resource,
    `DROP DATABASE IF EXISTS ${escapeMysqlIdentifier(database)};`
  )
}

async function terminateMysqlDatabaseConnections(
  resource: StoredResource,
  database: string
): Promise<{ ok: boolean; error?: string }> {
  const result = await execMysql(
    resource,
    `SELECT id FROM information_schema.processlist WHERE db = ${escapeMysqlString(
      database
    )} AND id <> CONNECTION_ID()`,
    { admin: true, timeoutMs: 20_000 }
  )
  if (!result.ok) return { ok: false, error: result.error ?? 'Unable to list MySQL clients.' }
  const ids = (result.stdout ?? '')
    .split(/\r?\n/)
    .map((line) => Number.parseInt(line.trim(), 10))
    .filter((id) => Number.isInteger(id) && id > 0)
  for (const id of ids) {
    await runMysqlAdminSql(resource, `KILL ${id};`)
  }
  return { ok: true }
}

async function countMysqlObjects(
  resource: StoredResource,
  database: string
): Promise<{ ok: boolean; count?: number; error?: string }> {
  const result = await execMysql(
    resource,
    `SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = ${escapeMysqlString(
      database
    )} AND table_type IN ('BASE TABLE', 'VIEW')`,
    { admin: true, timeoutMs: 20_000 }
  )
  if (!result.ok) {
    return { ok: false, error: result.error ?? 'Unable to count MySQL tables.' }
  }
  const count = Number.parseInt((result.stdout ?? '').trim(), 10)
  if (!Number.isInteger(count)) {
    return { ok: false, error: 'Unexpected MySQL table count.' }
  }
  return { ok: true, count }
}

async function verifyMysqlDumpOnDisposableDatabase(
  resource: StoredResource,
  remotePath: string
): Promise<{ ok: boolean; tableCount?: number; error?: string }> {
  if (!resource.mysql) return { ok: false, error: 'The MySQL metadata is missing.' }
  const sourceCount = await countMysqlObjects(resource, resource.mysql.database)
  const tempDatabase = `fleet_verify_${randomBytes(8).toString('hex')}`
  const created = await createMysqlDatabase(resource, tempDatabase)
  if (!created.ok) {
    return {
      ok: false,
      error: `Unable to create a disposable verification database: ${created.error ?? 'unknown error'}`
    }
  }
  try {
    const restored = await restoreMysqlFromRemoteFile(resource, tempDatabase, remotePath)
    if (!restored.ok) {
      return {
        ok: false,
        error: `Restore to the disposable verification database failed: ${
          restored.error ?? 'unknown error'
        }`
      }
    }
    const restoredCount = await countMysqlObjects(resource, tempDatabase)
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
        error: `Restore verification found ${restoredCount.count} tables in the disposable database, but the source has ${sourceCount.count}.`
      }
    }
    return { ok: true, tableCount: restoredCount.count }
  } finally {
    await dropMysqlDatabase(resource, tempDatabase)
  }
}

async function dumpDatabaseToRemoteFile(
  resource: StoredResource,
  remotePath: string
): Promise<{ ok: boolean; error?: string }> {
  return resource.kind === 'mysql'
    ? dumpMysqlToRemoteFile(resource, remotePath)
    : dumpPostgresToRemoteFile(resource, remotePath)
}

async function verifyDumpOnDisposableDatabase(
  resource: StoredResource,
  remotePath: string
): Promise<{ ok: boolean; tableCount?: number; error?: string }> {
  return resource.kind === 'mysql'
    ? verifyMysqlDumpOnDisposableDatabase(resource, remotePath)
    : verifyPostgresDumpOnDisposableDatabase(resource, remotePath)
}

async function restoreDatabaseFromRemotePath(
  resource: StoredResource,
  credentials: ResourceCredentials,
  remotePath: string
): Promise<{ ok: boolean; error?: string }> {
  if (resource.kind === 'mysql') {
    if (!resource.mysql) return { ok: false, error: 'The MySQL metadata is missing.' }
    const database = resource.mysql.database
    const terminated = await terminateMysqlDatabaseConnections(resource, database)
    if (!terminated.ok) {
      return {
        ok: false,
        error: `Unable to disconnect clients before restore: ${
          terminated.error ?? 'unknown error'
        }`
      }
    }
    const dropped = await dropMysqlDatabase(resource, database)
    if (!dropped.ok) {
      return { ok: false, error: dropped.error ?? 'Unable to replace the MySQL database.' }
    }
    const created = await createMysqlDatabase(resource, database)
    if (!created.ok) {
      return {
        ok: false,
        error: `Restore failed after dropping the database (${
          created.error ?? 'create failed'
        }).`
      }
    }
    const restored = await restoreMysqlFromRemoteFile(resource, database, remotePath)
    if (!restored.ok) {
      return { ok: false, error: `Restore failed (${restored.error ?? 'mysql failed'}).` }
    }
    const appUser = resource.mysql.appUsername ?? MYSQL_APP_USERNAME
    const grants = await runMysqlAdminSql(
      resource,
      `GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, DROP, INDEX, REFERENCES, TRIGGER ` +
        `ON ${escapeMysqlIdentifier(database)}.* TO ${escapeMysqlString(appUser)}@'%';`
    )
    if (!grants.ok) {
      return {
        ok: false,
        error: `Backup restored, but application grants failed (${
          grants.error ?? 'unknown error'
        }).`
      }
    }
    const verified = await verifyMysqlConnection(resource)
    if (!verified.ok) {
      return {
        ok: false,
        error: `Backup restored, but application connectivity verification failed (${
          verified.error ?? 'unknown error'
        }).`
      }
    }
    return { ok: true }
  }

  if (!resource.postgres) return { ok: false, error: 'The PostgreSQL metadata is missing.' }
  const database = resource.postgres.database
  const terminated = await execDocker(
    resource.deviceId,
    [
      'exec',
      resource.containerName,
      'psql',
      '-U',
      resource.postgres.username,
      '-d',
      'postgres',
      '-X',
      '-tAc',
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${escapeSqlLiteral(
        database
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
  const dropped = await dropPostgresDatabase(resource, database)
  if (!dropped.ok) {
    return { ok: false, error: dropped.error ?? 'Unable to replace the database before restore.' }
  }
  const created = await createPostgresDatabase(resource, database)
  if (!created.ok) {
    return {
      ok: false,
      error: `Restore failed after dropping the database (${
        created.error ?? 'create failed'
      }).`
    }
  }
  const restored = await restorePostgresFromRemoteFile(resource, database, remotePath)
  if (!restored.ok) {
    return { ok: false, error: `Restore failed (${restored.error ?? 'pg_restore failed'}).` }
  }
  const grants = await initializePostgresAppRole(resource, credentials)
  if (!grants.ok) {
    return {
      ok: false,
      error: `Backup restored, but application role grants failed (${
        grants.error ?? 'unknown error'
      }).`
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
  return { ok: true }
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
    const dumped = await dumpDatabaseToRemoteFile(resource, remotePath)
    if (!dumped.ok) {
      return { ok: false, error: dumped.error ?? 'Database dump failed.' }
    }
    const verified = await verifyDumpOnDisposableDatabase(resource, remotePath)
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
  const { resource, error } = await findDatabaseResource(resourceId)
  if (!resource) return { ok: false, backups: [], error: error ?? 'Database resource not found.' }
  const manifest = await readBackupManifest(resource.id)
  return { ok: true, backups: manifest.backups.map(toBackupInfo) }
}

export function createDatabaseBackup(
  request: DatabaseBackupRequest
): Promise<DatabaseBackupOperationResult> {
  return withBackupLock(async () => {
    const { resource, error } = await findDatabaseResource(request?.resourceId ?? '')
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
    const { resource, error } = await findDatabaseResource(request?.resourceId ?? '')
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
      const verified = await verifyDumpOnDisposableDatabase(resource, uploaded.path)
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
    const { resource, error } = await findDatabaseResource(request?.resourceId ?? '')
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
      const restored = await restoreDatabaseFromRemotePath(
        resource,
        credentials,
        uploaded.path
      )
      if (!restored.ok) {
        return {
          ok: false,
          error: `${restored.error ?? 'Restore failed.'} Safety backup “${
            safety.backup.id
          }” is available to recover.`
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

export async function restoreDatabaseBackupToDevice(
  request: DatabaseBackupTransferRequest
): Promise<DatabaseBackupTransferResult> {
  const { resource: source, error } = await findDatabaseResource(
    request?.sourceResourceId ?? ''
  )
  if (!source) return { ok: false, error: error ?? 'Source database resource not found.' }
  const backupId = request?.backupId?.trim() ?? ''
  if (!BACKUP_ID_PATTERN.test(backupId)) return { ok: false, error: 'Invalid backup identifier.' }
  if (
    request?.confirmed !== true ||
    typeof request.confirmName !== 'string' ||
    request.confirmName.trim() !== source.name
  ) {
    return {
      ok: false,
      error: `Restoring a backup to another device creates a new resource. Type the exact source resource name “${source.name}” to confirm.`
    }
  }
  const targetName = typeof request.targetName === 'string' ? request.targetName.trim() : ''
  if (!targetName || !RESOURCE_NAME_PATTERN.test(targetName)) {
    return {
      ok: false,
      error:
        'Resource names must start with a letter or digit and may contain letters, digits, spaces, periods, underscores and hyphens (64 characters max).'
    }
  }
  const targetDeviceId =
    typeof request.targetDeviceId === 'string' ? request.targetDeviceId.trim() : ''
  if (!targetDeviceId) return { ok: false, error: 'Select a target device.' }
  const targetDevice = await getPairedDeviceById(targetDeviceId)
  if (!targetDevice) return { ok: false, error: 'The target device is no longer paired.' }

  const manifest = await readBackupManifest(source.id)
  const backup = manifest.backups.find((item) => item.id === backupId)
  if (!backup) return { ok: false, error: 'The backup was not found.' }
  if (!backup.verified) {
    return {
      ok: false,
      error: 'This backup has not passed restore verification. Verify it before restoring.'
    }
  }
  let data: Buffer
  try {
    data = await fs.readFile(backupFilePathFor(source.id, backupId))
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

  const sourceMetadata = source.kind === 'mysql' ? source.mysql : source.postgres
  if (!sourceMetadata) return { ok: false, error: 'The source database metadata is missing.' }
  const targetDatabaseName =
    typeof request.targetDatabaseName === 'string' && request.targetDatabaseName.trim()
      ? request.targetDatabaseName.trim()
      : sourceMetadata.database
  if (!DATABASE_NAME_PATTERN.test(targetDatabaseName)) {
    return {
      ok: false,
      error:
        'The target database name must start with a lowercase letter or underscore and contain only lowercase letters, digits and underscores (63 characters max).'
    }
  }

  const createRequest: ResourceCreateDatabaseRequest = {
    name: targetName,
    engine: source.kind === 'mysql' ? 'mysql' : 'postgres',
    databaseName: targetDatabaseName,
    deviceId: targetDeviceId,
    ...(source.version !== undefined ? { version: source.version } : {}),
    ...(source.estimatedStorageGb !== undefined
      ? { estimatedStorageGb: source.estimatedStorageGb }
      : {}),
    ...(source.cpus !== undefined ? { cpus: source.cpus } : {}),
    ...(source.memoryMb !== undefined ? { memoryMb: source.memoryMb } : {})
  }
  const created = await createResource(source.kind, createRequest)
  if (!created.ok || !created.resource) {
    return { ok: false, error: created.error ?? 'Unable to create the target database resource.' }
  }
  const targetView = created.resource
  const store = await readStore()
  const target = store.resources.find((item) => item.id === targetView.id)
  if (!target) {
    return { ok: false, error: 'The target database resource could not be loaded after creation.' }
  }
  const credentials = decryptCredentials(target)
  if (!credentials) {
    return { ok: false, error: 'The target database credentials could not be decrypted.' }
  }

  const readyError = await ensureBackupContainerReady(target)
  if (readyError) {
    target.lastError = readyError
    await saveResourceRecord(target)
    return { ok: false, error: readyError }
  }
  const remoteDirResult = await ensureRemotePrivateDir(target.deviceId, [
    '.fleet',
    'backups',
    target.id
  ])
  if (!remoteDirResult.ok || !remoteDirResult.dir) {
    return {
      ok: false,
      error: remoteDirResult.error ?? 'Unable to prepare a temporary restore directory on the target.'
    }
  }
  const uploaded = await writeRemoteFileToDir(
    target.deviceId,
    remoteDirResult.dir,
    `${backupId}.transfer.dump`,
    data
  )
  if (!uploaded.ok || !uploaded.path) {
    return { ok: false, error: uploaded.error ?? 'Unable to upload the backup to the target device.' }
  }
  try {
    const restored = await restoreDatabaseFromRemotePath(target, credentials, uploaded.path)
    if (!restored.ok) {
      target.lastError = `Backup restore failed: ${restored.error ?? 'unknown error'}`
      await saveResourceRecord(target)
      return {
        ok: false,
        resource: await buildResourceView(target),
        error: `The target resource “${targetName}” was created, but restoring the backup failed: ${
          restored.error ?? 'unknown error'
        }`
      }
    }
    target.lastError = undefined
    await saveResourceRecord(target)
    return {
      ok: true,
      resource: await buildResourceView(target),
      backup: toBackupInfo(backup)
    }
  } finally {
    await removeRemoteFile(target.deviceId, uploaded.path)
  }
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
  role?: 'app' | 'admin'
}

async function getS3Context(
  resourceId: string,
  role: 'app' | 'admin' = 'app'
): Promise<{ context?: S3Context; error?: string }> {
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
  if (!credentials) return { error: 'The storage credentials are unavailable.' }
  const accessKey =
    role === 'admin'
      ? credentials.adminAccessKey ?? credentials.accessKey
      : credentials.accessKey
  const secretKey =
    role === 'admin'
      ? credentials.adminSecretKey ?? credentials.secretKey
      : credentials.secretKey
  if (!accessKey || !secretKey) {
    return { error: 'The storage credentials are unavailable.' }
  }
  if (!resource.hostPort) {
    return { error: 'The S3 API port is unknown. Recreate the storage resource.' }
  }
  return { context: { resource, accessKey, secretKey, role } }
}

function requireResourceBucket(
  resource: StoredResource,
  rawBucket: string
): { bucket?: string; error?: string } {
  const result = validateBucketName(rawBucket)
  if (result.error || !result.bucket) {
    return { error: result.error ?? 'Enter a valid bucket name.' }
  }
  if (resource.bucketName && result.bucket !== resource.bucketName) {
    return {
      error: `This storage allocation serves only bucket “${resource.bucketName}”. Additional buckets are not supported yet.`
    }
  }
  return { bucket: result.bucket }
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

interface S3SignedRequest {
  port: number
  requestPath: string
  headers: Record<string, string>
}

async function buildSignedS3Request(
  context: S3Context,
  method: string,
  path: string,
  query: Record<string, string>,
  payloadLength: number,
  payloadHash: string,
  contentType?: string
): Promise<S3SignedRequest> {
  const tunnel = await openS3Tunnel(context.resource)
  if (!tunnel.port) throw new Error(tunnel.error ?? 'Unable to reach the S3 API.')
  const port = tunnel.port
  const host = `127.0.0.1:${port}`
  const canonicalUri = s3EncodePath(path)
  const canonicalQuery = Object.entries(query)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${s3UriEncode(key)}=${s3UriEncode(value)}`)
    .join('&')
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
  if (payloadLength > 0) headers['Content-Length'] = String(payloadLength)
  return {
    port,
    requestPath: `${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ''}`,
    headers
  }
}

async function s3Request(
  context: S3Context,
  method: string,
  path: string,
  query: Record<string, string> = {},
  body?: Buffer,
  contentType?: string
): Promise<S3Response> {
  const payload = body ?? Buffer.alloc(0)
  const payloadHash = sha256Hex(payload)
  const signed = await buildSignedS3Request(
    context,
    method,
    path,
    query,
    payload.length,
    payloadHash,
    contentType
  )
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port: signed.port,
        path: signed.requestPath,
        method,
        headers: signed.headers
      },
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

async function streamUploadToS3(
  context: S3Context,
  method: string,
  path: string,
  filePath: string,
  size: number,
  payloadHash: string,
  contentType: string,
  signal?: AbortSignal
): Promise<S3Response> {
  if (signal?.aborted) throw new Error('Upload cancelled.')
  const signed = await buildSignedS3Request(
    context,
    method,
    path,
    {},
    size,
    payloadHash,
    contentType
  )
  signed.headers['Content-Length'] = String(size)
  return new Promise((resolve, reject) => {
    let settled = false
    const source = createReadStream(filePath)
    const request = http.request(
      {
        host: '127.0.0.1',
        port: signed.port,
        path: signed.requestPath,
        method,
        headers: signed.headers
      },
      (response) => {
        const chunks: Buffer[] = []
        let responseSize = 0
        response.on('data', (chunk: Buffer) => {
          responseSize += chunk.length
          if (responseSize > MAX_S3_ERROR_BYTES) {
            request.destroy(new Error('S3 response is too large.'))
            return
          }
          chunks.push(chunk)
        })
        response.on('end', () => {
          if (settled) return
          settled = true
          cleanup()
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks)
          })
        })
        response.on('error', (error) => fail(error))
      }
    )
    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort)
      source.destroy()
    }
    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      cleanup()
      try {
        request.destroy()
      } catch {
        // Ignore.
      }
      reject(error instanceof Error ? error : new Error('S3 upload failed.'))
    }
    const onAbort = (): void => {
      fail(new Error('Upload cancelled.'))
    }
    request.setTimeout(S3_STREAM_TIMEOUT_MS, () => {
      request.destroy(new Error('The S3 upload timed out.'))
    })
    request.on('error', (error) => {
      fail(new Error(`S3 request failed: ${error.message}`))
    })
    source.on('error', (error) => {
      fail(error)
    })
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    source.pipe(request)
  })
}

function safeDownloadFilename(key: string): string {
  const rawName = key.split('/').filter(Boolean).pop() || 'object'
  const safeName = rawName.replace(/[/\\?%*:|"<>]/g, '_').replace(/[\u0000-\u001f]/g, '_')
  return safeName && safeName !== '.' && safeName !== '..' ? safeName : 'object'
}

async function uniqueDownloadPath(directory: string, filename: string): Promise<string> {
  let target = join(directory, filename)
  const dot = filename.lastIndexOf('.')
  const stem = dot > 0 ? filename.slice(0, dot) : filename
  const extension = dot > 0 ? filename.slice(dot) : ''
  for (let index = 1; index < 1000; index += 1) {
    try {
      await fs.access(target)
    } catch {
      return target
    }
    target = join(directory, `${stem}-${index}${extension}`)
  }
  return join(directory, `${stem}-${Date.now()}${extension}`)
}

async function downloadS3ObjectToFile(
  context: S3Context,
  bucket: string,
  key: string,
  onProgress?: (received: number, total?: number) => void,
  signal?: AbortSignal
): Promise<{ ok: boolean; path?: string; size?: number; error?: string }> {
  const directory = app.getPath('downloads')
  await fs.mkdir(directory, { recursive: true })
  const tempPath = join(directory, `.fleet-download-${randomUUID()}.part`)
  let request: http.ClientRequest | undefined
  try {
    const signed = await buildSignedS3Request(
      context,
      'GET',
      `/${bucket}/${key}`,
      {},
      0,
      sha256Hex(Buffer.alloc(0))
    )
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      request = http.request(
        {
          host: '127.0.0.1',
          port: signed.port,
          path: signed.requestPath,
          method: 'GET',
          headers: signed.headers
        },
        (res) => resolve(res)
      )
      request.setTimeout(S3_STREAM_TIMEOUT_MS, () => {
        request?.destroy(new Error('The S3 download timed out.'))
      })
      request.on('error', (error) => {
        reject(new Error(`S3 request failed: ${error.message}`))
      })
      if (signal) {
        if (signal.aborted) {
          request.destroy(new Error('Download cancelled.'))
          return
        }
        signal.addEventListener(
          'abort',
          () => request?.destroy(new Error('Download cancelled.')),
          { once: true }
        )
      }
      request.end()
    })
    const status = response.statusCode ?? 0
    if (status !== 200) {
      const chunks: Buffer[] = []
      let errorSize = 0
      for await (const chunk of response) {
        const data = Buffer.from(chunk as Buffer)
        if (errorSize + data.length > MAX_S3_ERROR_BYTES) break
        errorSize += data.length
        chunks.push(data)
      }
      if (status === 404) return { ok: false, error: 'The object was not found.' }
      return {
        ok: false,
        error: s3ErrorMessage(
          { status, headers: response.headers, body: Buffer.concat(chunks) },
          `Unable to download object (${status}).`
        )
      }
    }
    const contentLength = Number.parseInt(String(response.headers['content-length'] ?? ''), 10)
    const totalBytes =
      Number.isFinite(contentLength) && contentLength >= 0 ? contentLength : undefined
    let received = 0
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length
        onProgress?.(received, totalBytes)
        callback(null, chunk)
      }
    })
    const writeStream = createWriteStream(tempPath, { mode: 0o600 })
    if (signal) {
      await pipeline(response, counter, writeStream, { signal })
    } else {
      await pipeline(response, counter, writeStream)
    }
    const filename = safeDownloadFilename(key)
    const finalPath = await uniqueDownloadPath(directory, filename)
    await fs.rename(tempPath, finalPath)
    return { ok: true, path: finalPath, size: received }
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined)
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Unable to download object.'
    }
  } finally {
    try {
      request?.destroy()
    } catch {
      // Ignore.
    }
  }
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
    const allowed = context.resource.bucketName
      ? buckets.filter((bucket) => bucket.name === context.resource.bucketName)
      : buckets
    return { ok: true, buckets: allowed }
  } catch (requestError) {
    return {
      ok: false,
      buckets: [],
      error: requestError instanceof Error ? requestError.message : 'Unable to list buckets.'
    }
  }
}

export async function createS3Bucket(request: S3CreateBucketRequest): Promise<S3OperationResult> {
  const { context, error } = await getS3Context(request?.resourceId ?? '', 'admin')
  if (!context) return { ok: false, error: error ?? 'S3 resource unavailable.' }
  const nameResult = requireResourceBucket(context.resource, request?.name ?? '')
  if (nameResult.error || !nameResult.bucket) return { ok: false, error: nameResult.error }
  const bucket = nameResult.bucket
  try {
    const response = await s3Request(context, 'PUT', `/${bucket}`)
    if (response.status === 200 || response.status === 204) return { ok: true }
    const code = extractTag(response.body.toString('utf8'), 'Code')
    if (response.status === 409 && (code === 'BucketAlreadyOwnedByYou' || code === 'BucketAlreadyExists')) {
      return { ok: false, error: `Bucket “${bucket}” already exists.` }
    }
    return { ok: false, error: s3ErrorMessage(response, `Unable to create bucket (${response.status}).`) }
  } catch (requestError) {
    return s3CallError(requestError)
  }
}

export async function deleteS3Bucket(request: S3DeleteBucketRequest): Promise<S3OperationResult> {
  const { context, error } = await getS3Context(request?.resourceId ?? '', 'admin')
  if (!context) return { ok: false, error: error ?? 'S3 resource unavailable.' }
  const nameResult = requireResourceBucket(context.resource, request?.bucket ?? '')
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
    const listing = await s3Request(context, 'GET', `/${bucket}`, {
      'list-type': '2',
      'max-keys': '1'
    })
    if (listing.status === 404) {
      return { ok: false, error: `Bucket “${bucket}” does not exist.` }
    }
    if (listing.status !== 200) {
      return {
        ok: false,
        error: s3ErrorMessage(listing, `Unable to inspect bucket (${listing.status}).`)
      }
    }
    if (extractBlocks(listing.body.toString('utf8'), 'Contents').length > 0) {
      return {
        ok: false,
        error: `Bucket “${bucket}” is not empty. Delete its objects before deleting the bucket.`
      }
    }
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
  const fail = (message: string): S3ListObjectsResult => ({
    ok: false,
    objects: [],
    prefixes: [],
    isTruncated: false,
    error: message
  })
  const { context, error } = await getS3Context(request?.resourceId ?? '')
  if (!context) return fail(error ?? 'S3 resource unavailable.')
  const nameResult = requireResourceBucket(context.resource, request?.bucket ?? '')
  if (nameResult.error || !nameResult.bucket) return fail(nameResult.error ?? 'Invalid bucket.')
  let prefix = typeof request?.prefix === 'string' ? request.prefix.replace(/^\/+/, '') : ''
  if (prefix.length > MAX_KEY_LENGTH) return fail('Prefixes must be 1024 characters or fewer.')
  if (/[\u0000-\u001f\u007f]/.test(prefix)) {
    return fail('Prefixes cannot contain control characters.')
  }
  const delimiter = typeof request?.delimiter === 'string' ? request.delimiter : ''
  if (delimiter && delimiter !== '/') return fail('Only the “/” delimiter is supported.')
  let token =
    typeof request?.continuationToken === 'string'
      ? request.continuationToken.trim()
      : ''
  if (token.length > 4096 || /[\u0000-\u001f\u007f]/.test(token)) {
    return fail('The continuation token is invalid.')
  }
  let maxKeys = request?.maxKeys === undefined ? 100 : request.maxKeys
  if (!Number.isInteger(maxKeys) || maxKeys < 1 || maxKeys > 1000) {
    return fail('maxKeys must be a whole number between 1 and 1000.')
  }
  const query: Record<string, string> = {
    'list-type': '2',
    'max-keys': String(maxKeys)
  }
  if (prefix) query.prefix = prefix
  if (delimiter) query.delimiter = delimiter
  if (token) query['continuation-token'] = token
  try {
    const response = await s3Request(context, 'GET', `/${nameResult.bucket}`, query)
    if (response.status !== 200) {
      return fail(s3ErrorMessage(response, `Unable to list objects (${response.status}).`))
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
    const prefixes = extractBlocks(xml, 'CommonPrefixes')
      .map((block) => extractTag(block, 'Prefix') ?? '')
      .filter(Boolean)
    const isTruncated = (extractTag(xml, 'IsTruncated') ?? '').toLowerCase() === 'true'
    const nextContinuationToken = extractTag(xml, 'NextContinuationToken')
    const keyCountRaw = extractTag(xml, 'KeyCount')
    const keyCount =
      keyCountRaw !== undefined && Number.isFinite(Number.parseInt(keyCountRaw, 10))
        ? Number.parseInt(keyCountRaw, 10)
        : undefined
    const result: S3ListObjectsResult = {
      ok: true,
      objects,
      prefixes,
      isTruncated
    }
    if (isTruncated && nextContinuationToken) {
      result.nextContinuationToken = nextContinuationToken
    }
    if (keyCount !== undefined) result.keyCount = keyCount
    return result
  } catch (requestError) {
    return fail(requestError instanceof Error ? requestError.message : 'Unable to list objects.')
  }
}

export async function headS3Object(
  request: S3HeadObjectRequest
): Promise<S3HeadObjectResult> {
  const { context, error } = await getS3Context(request?.resourceId ?? '')
  if (!context) return { ok: false, error: error ?? 'S3 resource unavailable.' }
  const bucketResult = requireResourceBucket(context.resource, request?.bucket ?? '')
  if (bucketResult.error || !bucketResult.bucket) {
    return { ok: false, error: bucketResult.error ?? 'Invalid bucket.' }
  }
  const keyResult = validateObjectKey(request?.key ?? '')
  if (keyResult.error || !keyResult.key) return { ok: false, error: keyResult.error }
  try {
    const response = await s3Request(
      context,
      'HEAD',
      `/${bucketResult.bucket}/${keyResult.key}`
    )
    if (response.status === 404) return { ok: false, error: 'The object was not found.' }
    if (response.status !== 200) {
      return {
        ok: false,
        error: s3ErrorMessage(response, `Unable to inspect object (${response.status}).`)
      }
    }
    const result: S3HeadObjectResult = { ok: true }
    const size = Number.parseInt(String(response.headers['content-length'] ?? ''), 10)
    if (Number.isFinite(size)) result.size = size
    if (typeof response.headers['content-type'] === 'string') {
      result.contentType = response.headers['content-type']
    }
    if (typeof response.headers.etag === 'string') {
      result.etag = response.headers.etag.replace(/^"|"$/g, '')
    }
    if (typeof response.headers['last-modified'] === 'string') {
      result.lastModified = response.headers['last-modified']
    }
    return result
  } catch (requestError) {
    return {
      ok: false,
      error: requestError instanceof Error ? requestError.message : 'Unable to inspect object.'
    }
  }
}

interface S3UploadSession {
  id: string
  context: S3Context
  bucket: string
  key: string
  contentType: string
  size: number
  tempPath: string
  handle: Awaited<ReturnType<typeof fs.open>>
  hash: ReturnType<typeof createHash>
  bytes: number
  busy: boolean
  cancelling: boolean
  finishing: boolean
  controller: AbortController
}

const uploadSessions = new Map<string, S3UploadSession>()

interface S3DownloadSession {
  id: string
  controller: AbortController
  cancelled: boolean
}

const downloadSessions = new Map<string, S3DownloadSession>()

function decodeUploadChunk(value: unknown): { data?: Buffer; error?: string } {
  if (typeof value !== 'string') return { error: 'Upload chunk data is missing.' }
  const raw = value.replace(/\s+/g, '')
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(raw)) {
    return { error: 'Upload chunk is not valid base64.' }
  }
  const data = Buffer.from(raw, 'base64')
  if (data.length > MAX_UPLOAD_CHUNK_BYTES) {
    return { error: 'Upload chunk is too large.' }
  }
  return { data }
}

export async function startS3Upload(
  request: S3UploadStartRequest
): Promise<S3UploadStartResult> {
  const { context, error } = await getS3Context(request?.resourceId ?? '')
  if (!context) return { ok: false, error: error ?? 'S3 resource unavailable.' }
  const bucketResult = requireResourceBucket(context.resource, request?.bucket ?? '')
  if (bucketResult.error || !bucketResult.bucket) {
    return { ok: false, error: bucketResult.error ?? 'Invalid bucket.' }
  }
  const keyResult = validateObjectKey(request?.key ?? '')
  if (keyResult.error || !keyResult.key) return { ok: false, error: keyResult.error }
  const size = request?.size
  if (
    typeof size !== 'number' ||
    !Number.isInteger(size) ||
    size < 0 ||
    size > MAX_UPLOAD_BYTES
  ) {
    return {
      ok: false,
      error: `Uploads must be between 0 and ${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024 * 1024))} GB.`
    }
  }
  const contentType =
    typeof request?.contentType === 'string' && request.contentType.trim()
      ? request.contentType.trim()
      : 'application/octet-stream'
  if (contentType.length > 255 || /[\u0000\r\n]/.test(contentType)) {
    return { ok: false, error: 'The content type is invalid.' }
  }
  try {
    const directory = join(app.getPath('userData'), 'tmp-uploads')
    await fs.mkdir(directory, { recursive: true, mode: 0o700 })
    const uploadId = randomUUID()
    const tempPath = join(directory, `upload-${uploadId}.part`)
    const handle = await fs.open(tempPath, 'wx', 0o600)
    uploadSessions.set(uploadId, {
      id: uploadId,
      context,
      bucket: bucketResult.bucket,
      key: keyResult.key,
      contentType,
      size,
      tempPath,
      handle,
      hash: createHash('sha256'),
      bytes: 0,
      busy: false,
      cancelling: false,
      finishing: false,
      controller: new AbortController()
    })
    return { ok: true, uploadId }
  } catch (uploadError) {
    return {
      ok: false,
      error: uploadError instanceof Error ? uploadError.message : 'Unable to start the upload.'
    }
  }
}

export async function writeS3UploadChunk(
  request: S3UploadChunkRequest
): Promise<S3UploadChunkResult> {
  const uploadId = request?.uploadId?.trim() ?? ''
  const session = uploadSessions.get(uploadId)
  if (!session) return { ok: false, error: 'The upload session is no longer available.' }
  if (session.cancelling) return { ok: false, error: 'Upload cancelled.' }
  if (session.busy || session.finishing) {
    return { ok: false, error: 'The previous upload chunk is still being processed.' }
  }
  const decoded = decodeUploadChunk(request?.contentBase64)
  if (decoded.error || !decoded.data) return { ok: false, error: decoded.error }
  const data = decoded.data
  if (session.bytes + data.length > session.size) {
    return { ok: false, error: 'Upload data exceeds the declared file size.' }
  }
  session.busy = true
  try {
    let written = 0
    while (written < data.length) {
      const result = await session.handle.write(
        data,
        written,
        data.length - written,
        session.bytes + written
      )
      if (!result.bytesWritten) throw new Error('Unable to write the upload chunk.')
      written += result.bytesWritten
    }
    if (data.length > 0) {
      session.hash.update(data)
      session.bytes += data.length
    }
    return { ok: true, receivedBytes: session.bytes, size: session.size }
  } catch (writeError) {
    return {
      ok: false,
      error: writeError instanceof Error ? writeError.message : 'Unable to write the upload chunk.'
    }
  } finally {
    session.busy = false
  }
}

export async function finishS3Upload(
  request: S3UploadFinishRequest
): Promise<S3OperationResult> {
  const uploadId = request?.uploadId?.trim() ?? ''
  const session = uploadSessions.get(uploadId)
  if (!session) return { ok: false, error: 'The upload session is no longer available.' }
  if (session.cancelling) return { ok: false, error: 'Upload cancelled.' }
  if (session.busy || session.finishing) {
    return { ok: false, error: 'The upload is still being processed.' }
  }
  session.finishing = true
  try {
    await session.handle.close().catch(() => undefined)
    if (session.bytes !== session.size) {
      return {
        ok: false,
        error: `Upload incomplete: received ${session.bytes} of ${session.size} bytes.`
      }
    }
    const payloadHash = session.hash.digest('hex')
    const response = await streamUploadToS3(
      session.context,
      'PUT',
      `/${session.bucket}/${session.key}`,
      session.tempPath,
      session.bytes,
      payloadHash,
      session.contentType,
      session.controller.signal
    )
    if (session.cancelling) return { ok: false, error: 'Upload cancelled.' }
    if (response.status === 200 || response.status === 204) return { ok: true }
    return {
      ok: false,
      error: s3ErrorMessage(response, `Unable to upload object (${response.status}).`)
    }
  } catch (uploadError) {
    if (session.cancelling) return { ok: false, error: 'Upload cancelled.' }
    return s3CallError(uploadError)
  } finally {
    uploadSessions.delete(uploadId)
    await session.handle.close().catch(() => undefined)
    await fs.rm(session.tempPath, { force: true }).catch(() => undefined)
  }
}

export async function cancelS3Upload(
  request: S3UploadCancelRequest
): Promise<S3OperationResult> {
  const uploadId = request?.uploadId?.trim() ?? ''
  const session = uploadSessions.get(uploadId)
  if (!session) return { ok: true }
  session.cancelling = true
  session.controller.abort()
  if (!session.finishing) {
    uploadSessions.delete(uploadId)
    await session.handle.close().catch(() => undefined)
    await fs.rm(session.tempPath, { force: true }).catch(() => undefined)
  }
  return { ok: true }
}

export async function startS3Download(
  request: S3DownloadStartRequest,
  onProgress?: (event: S3DownloadProgressEvent) => void
): Promise<S3DownloadStartResult> {
  const { context, error } = await getS3Context(request?.resourceId ?? '')
  if (!context) return { ok: false, error: error ?? 'S3 resource unavailable.' }
  const bucketResult = requireResourceBucket(context.resource, request?.bucket ?? '')
  if (bucketResult.error || !bucketResult.bucket) {
    return { ok: false, error: bucketResult.error ?? 'Invalid bucket.' }
  }
  const keyResult = validateObjectKey(request?.key ?? '')
  if (keyResult.error || !keyResult.key) return { ok: false, error: keyResult.error }
  const downloadId = randomUUID()
  const controller = new AbortController()
  const session: S3DownloadSession = { id: downloadId, controller, cancelled: false }
  downloadSessions.set(downloadId, session)
  const resourceId = context.resource.id
  let lastEmit = 0
  let lastReceived = 0
  const emit = (event: Omit<S3DownloadProgressEvent, 'downloadId' | 'resourceId'>): void => {
    if (session.cancelled || !onProgress) return
    onProgress({ downloadId, resourceId, ...event })
  }
  void (async () => {
    try {
      const result = await downloadS3ObjectToFile(
        context,
        bucketResult.bucket!,
        keyResult.key!,
        (received, total) => {
          lastReceived = received
          const now = Date.now()
          if (now - lastEmit >= 100 || (total !== undefined && received === total)) {
            lastEmit = now
            emit({
              state: 'progress',
              receivedBytes: received,
              ...(total !== undefined ? { totalBytes: total } : {})
            })
          }
        },
        controller.signal
      )
      if (session.cancelled) return
      if (result.ok) {
        emit({
          state: 'done',
          receivedBytes: result.size ?? 0,
          size: result.size,
          path: result.path
        })
      } else {
        emit({
          state: 'error',
          receivedBytes: lastReceived,
          error: result.error ?? 'Unable to download the object.'
        })
      }
    } catch (downloadError) {
      if (!session.cancelled) {
        emit({
          state: 'error',
          receivedBytes: lastReceived,
          error:
            downloadError instanceof Error ? downloadError.message : 'Unable to download the object.'
        })
      }
    } finally {
      downloadSessions.delete(downloadId)
    }
  })()
  return { ok: true, downloadId }
}

export async function cancelS3Download(
  request: S3DownloadCancelRequest
): Promise<S3OperationResult> {
  const downloadId = request?.downloadId?.trim() ?? ''
  const session = downloadSessions.get(downloadId)
  if (!session) return { ok: true }
  session.cancelled = true
  session.controller.abort()
  downloadSessions.delete(downloadId)
  return { ok: true }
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
  const bucketResult = requireResourceBucket(context.resource, request?.bucket ?? '')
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
  const bucketResult = requireResourceBucket(context.resource, request?.bucket ?? '')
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
  const bucketResult = requireResourceBucket(context.resource, request?.bucket ?? '')
  if (bucketResult.error || !bucketResult.bucket) return { ok: false, error: bucketResult.error }
  const keyResult = validateObjectKey(request?.key ?? '')
  if (keyResult.error || !keyResult.key) return { ok: false, error: keyResult.error }
  const saved = await downloadS3ObjectToFile(
    context,
    bucketResult.bucket,
    keyResult.key
  )
  if (!saved.ok) return { ok: false, error: saved.error ?? 'Unable to download object.' }
  const result: S3SaveObjectResult = { ok: true, path: saved.path }
  if (saved.size !== undefined) result.size = saved.size
  return result
}

export async function deleteS3Object(request: S3DeleteObjectRequest): Promise<S3OperationResult> {
  const { context, error } = await getS3Context(request?.resourceId ?? '')
  if (!context) return { ok: false, error: error ?? 'S3 resource unavailable.' }
  const bucketResult = requireResourceBucket(context.resource, request?.bucket ?? '')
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
