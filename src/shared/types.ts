export interface AppInfo {
  name: string
  version: string
  electron: string
  chrome: string
  node: string
  platform: string
  arch: string
}

export interface LocalDeviceInfo {
  name: string
  hostname: string
  os: string
  platform: string
  arch: string
  cores: number
  totalMemGb: number
  freeMemGb: number
  freeDiskGb: number
}

export interface SshStatus {
  enabled: boolean
  transport: string
  detail?: string
}

export interface SshServerStatus {
  enabled: boolean
  platform: string
  supported: boolean
}

export interface SshServerToggleResult {
  ok: boolean
  enabled: boolean
  error?: string
}

export interface SshConnectionOptions {
  host: string
  port?: number
  username: string
  password?: string
  privateKey?: string
  passphrase?: string
  timeoutMs?: number
}

export interface SshTestResult {
  ok: boolean
  error?: string
}

export interface SshExecResult extends SshTestResult {
  stdout?: string
  stderr?: string
  code?: number | null
  timedOut?: boolean
  durationMs?: number
}

export interface RemoteSystemInfo {
  hostname?: string
  name?: string
  os?: string
  platform?: string
  osVersion?: string
  arch?: string
  cores?: number
  cpuModel?: string
  totalMemGb?: number
  freeMemGb?: number
  totalDiskGb?: number
  freeDiskGb?: number
}

export interface PairedDevice extends RemoteSystemInfo {
  id: string
  name: string
  hostname: string
  address: string
  port: number
  username: string
  fingerprint: string
  keyType?: string
  pairedAt: string
  credentialSaved: boolean
  lastSeenAt?: string
  lastConnectedAt?: string
}

export type DeviceConnectionState =
  | 'connecting'
  | 'connected'
  | 'offline'
  | 'auth-failed'
  | 'error'

export interface DeviceConnectionStatus {
  deviceId: string
  state: DeviceConnectionState
  since: string
  lastConnectedAt?: string
  retryAt?: string
  attempt: number
  error?: string
}

export interface DeviceSnapshot {
  device: PairedDevice
  status: DeviceConnectionStatus
}

export interface DeviceExecOptions {
  timeoutMs?: number
  cwd?: string
}

export interface DeviceExecRequest {
  deviceId: string
  command: string
  options?: DeviceExecOptions
}

export interface DiscoveredSshHost {
  address: string
  hostname?: string
  port: number
}

export type SshDiscoverySource = 'dns' | 'mdns' | 'scan' | 'manual'

export interface SshDiscoveryResult {
  ok: boolean
  status: 'resolved' | 'not-found' | 'error'
  query: string
  address?: string
  hostname?: string
  source?: SshDiscoverySource
  candidates?: DiscoveredSshHost[]
  error?: string
}

export interface SshPairProgress {
  stage: 'resolve' | 'mdns' | 'scan' | 'verify' | 'credentials' | 'save'
  message: string
}

export interface SshPairRequest {
  host: string
  port?: number
  username: string
  password?: string
  privateKey?: string
  passphrase?: string
  acceptedFingerprint?: string
  hostname?: string
}

export type SshPairResult =
  | { status: 'paired'; device: PairedDevice }
  | { status: 'needs-verification'; fingerprint: string; keyType?: string }
  | { status: 'error'; error: string }

export interface PairedDeviceRemovalResult {
  ok: boolean
  revokedConnections: number
  error?: string
}

export type DockerState =
  | 'available'
  | 'not-installed'
  | 'daemon-unavailable'
  | 'permission-denied'
  | 'unavailable'
  | 'offline'
  | 'unknown'

export interface DockerEnvironment {
  deviceId: string
  state: DockerState
  dockerAvailable: boolean
  composeAvailable: boolean
  dockerVersion?: string
  composeVersion?: string
  error?: string
  composeError?: string
  checkedAt?: string
}

export interface ContainerEnvVar {
  key: string
  value: string
}

export interface ContainerPortMapping {
  hostIp?: string
  hostPort: number
  containerPort: number
  protocol?: 'tcp' | 'udp'
}

export interface ContainerVolume {
  source: string
  target: string
  readOnly?: boolean
}

export type ContainerRestartPolicy = 'no' | 'on-failure' | 'unless-stopped' | 'always'

export interface ContainerNetworkAttachment {
  name: string
  alias?: string
}

export interface ContainerHealthCheck {
  command: string
  intervalSeconds?: number
  timeoutSeconds?: number
  retries?: number
  startPeriodSeconds?: number
}

export interface ContainerConfig {
  image: string
  name: string
  cpus?: number
  memoryMb?: number
  env?: ContainerEnvVar[]
  ports?: ContainerPortMapping[]
  volumes?: ContainerVolume[]
  restartPolicy?: ContainerRestartPolicy
  command?: string[]
  entrypoint?: string
  network?: ContainerNetworkAttachment
  labels?: Record<string, string>
  healthcheck?: ContainerHealthCheck
  publishExposedPort?: boolean
}

export interface ContainerInfo {
  id: string
  name: string
  image: string
  state: string
  status: string
  ports: string
  portMappings: ContainerPortMapping[]
  networks: string[]
  createdAt: string
  command: string
  managed: boolean
}

export interface ContainerListResult {
  ok: boolean
  containers: ContainerInfo[]
  error?: string
}

export interface DockerOperationResult {
  ok: boolean
  error?: string
  containerId?: string
  output?: string
  portMapping?: ContainerPortMapping
}

export interface ContainerPortPublishRequest {
  deviceId: string
  containerId: string
  containerPort?: number
  hostPort?: number
}

export interface ContainerPortPublishResult {
  ok: boolean
  error?: string
  containerId?: string
  portMapping?: ContainerPortMapping
}

export type ContainerAction = 'start' | 'stop' | 'restart' | 'remove'

export interface ContainerActionRequest {
  deviceId: string
  containerId: string
  action: ContainerAction
  force?: boolean
}

export interface ContainerLogsResult {
  ok: boolean
  logs?: string
  error?: string
}

export interface ContainerInspectResult {
  ok: boolean
  json?: string
  error?: string
}

export interface ContainerStats {
  ok: boolean
  cpuPercent?: number
  memoryUsage?: string
  memoryPercent?: number
  networkIO?: string
  blockIO?: string
  pids?: string
  error?: string
}

export interface LocalTunnelInfo {
  id: string
  deviceId: string
  localPort: number
  remotePort: number
  remoteHost: string
  url: string
}

export interface TunnelOpenResult {
  ok: boolean
  tunnel?: LocalTunnelInfo
  error?: string
}

export interface TunnelCloseResult {
  ok: boolean
  error?: string
}

export interface LocalDockerImage {
  id: string
  repository: string
  tag: string
  reference: string
  size: string
  createdAt?: string
}

export interface LocalDockerImageListResult {
  ok: boolean
  images: LocalDockerImage[]
  error?: string
}

export interface ImageTransferProgress {
  deviceId: string
  image: string
  bytesSent: number
  phase: 'uploading'
}

export interface ImageTransferResult {
  ok: boolean
  image?: string
  alreadyPresent?: boolean
  output?: string
  error?: string
}

export interface ComposeProjectFile {
  path: string
  contentBase64: string
}

export interface ComposeProjectDeployRequest {
  deviceId: string
  name: string
  composeContent: string
  files?: ComposeProjectFile[]
}

export interface ComposeProject {
  id: string
  name: string
  slug: string
  deviceId: string
  remoteDir: string
  composeFile: string
  files: string[]
  createdAt: string
  updatedAt: string
  lastDeployedAt?: string
}

export interface ComposeProjectService {
  name: string
  containerName?: string
  state: string
  status?: string
  image?: string
  health?: string
  ports?: string
}

export interface ProjectDeployResult {
  ok: boolean
  project?: ComposeProject
  output?: string
  error?: string
}

export interface ProjectStatusResult {
  ok: boolean
  projectId: string
  deviceId?: string
  services: ComposeProjectService[]
  error?: string
}

export type ProjectAction = 'up' | 'stop' | 'restart' | 'down'

export interface ProjectActionRequest {
  projectId: string
  action: ProjectAction
}

export interface ProjectOperationResult {
  ok: boolean
  project?: ComposeProject
  output?: string
  error?: string
}

export interface ProjectLogsResult {
  ok: boolean
  logs?: string
  error?: string
}

export type SwarmRole = 'none' | 'manager' | 'worker'

export interface SwarmNodeInfo {
  id: string
  hostname: string
  role: 'manager' | 'worker'
  status: string
  availability: string
  managerStatus?: string
  engineVersion?: string
  self?: boolean
}

export interface SwarmInfo {
  ok: boolean
  deviceId: string
  role: SwarmRole
  controlAvailable: boolean
  localNodeState?: string
  nodeId?: string
  nodeAddr?: string
  clusterId?: string
  nodesCount?: number
  managersCount?: number
  managerAddr?: string
  managerDeviceId?: string
  nodes?: SwarmNodeInfo[]
  error?: string
}

export interface SwarmInitRequest {
  deviceId: string
  advertiseAddr?: string
  confirmed: boolean
}

export interface SwarmInitResult {
  ok: boolean
  info?: SwarmInfo
  workerToken?: string
  managerAddr?: string
  output?: string
  error?: string
}

export type SwarmJoinRole = 'worker' | 'manager'

export interface SwarmJoinTokenResult {
  ok: boolean
  token?: string
  managerAddr?: string
  error?: string
}

export interface SwarmJoinRequest {
  deviceId: string
  managerAddr: string
  token: string
  advertiseAddr?: string
  confirmed: boolean
}

export interface SwarmJoinResult {
  ok: boolean
  info?: SwarmInfo
  output?: string
  error?: string
}

export interface SwarmLeaveRequest {
  deviceId: string
  confirmed: boolean
}

export interface SwarmLeaveResult {
  ok: boolean
  info?: SwarmInfo
  output?: string
  error?: string
}

export interface SwarmNodeRemoveRequest {
  deviceId: string
  nodeId: string
  confirmed: boolean
}

export interface SwarmNodeRemoveResult {
  ok: boolean
  error?: string
}

export interface OverlayNetworkInfo {
  id: string
  name: string
  driver: string
  scope: string
  attachable: boolean
  encrypted: boolean
  internal?: boolean
  created?: string
}

export interface OverlayNetworkListResult {
  ok: boolean
  networks: OverlayNetworkInfo[]
  managerDeviceId?: string
  error?: string
}

export interface OverlayNetworkCreateRequest {
  deviceId: string
  name: string
  encrypted?: boolean
  confirmed: boolean
}

export interface OverlayNetworkCreateResult {
  ok: boolean
  network?: OverlayNetworkInfo
  error?: string
}

export interface OverlayNetworkRemoveRequest {
  deviceId: string
  networkId: string
  confirmed: boolean
}

export interface OverlayNetworkRemoveResult {
  ok: boolean
  error?: string
}

export type WorkloadDesiredState = 'running' | 'stopped'
export type WorkloadAction = 'start' | 'stop' | 'reconcile' | 'remove'

export interface WorkloadServiceSpec {
  name: string
  image: string
  cpus?: number
  memoryMb?: number
  env?: ContainerEnvVar[]
  ports?: ContainerPortMapping[]
  volumes?: ContainerVolume[]
  command?: string[]
  restartPolicy?: ContainerRestartPolicy
  dependsOn?: string[]
  healthcheck?: ContainerHealthCheck
  network?: ContainerNetworkAttachment
  stateful?: boolean
  placementDeviceId?: string
  requiredArch?: string
}

export interface WorkloadSpec {
  name: string
  services: WorkloadServiceSpec[]
}

export interface WorkloadSchedulingCandidate {
  deviceId: string
  deviceName: string
  eligible: boolean
  reason: string
  rankScore?: number
  cores?: number
  totalMemoryMb?: number
  freeDiskGb?: number
  availableCpus?: number
  availableMemoryMb?: number
  reservedCpus?: number
  reservedMemoryMb?: number
  arch?: string
}

export interface WorkloadSchedulingDecision {
  deviceId?: string
  deviceName?: string
  reason: string
  candidates: WorkloadSchedulingCandidate[]
  decidedAt: string
}

export interface WorkloadServiceState {
  deviceId?: string
  deviceName?: string
  containerName: string
  containerId?: string
  state: string
  health?: string
  status?: string
  stateful?: boolean
  pinned?: boolean
  restartCount?: number
  lastRestartAt?: string
  lastError?: string
  decision?: WorkloadSchedulingDecision
  updatedAt?: string
}

export interface Workload {
  id: string
  name: string
  slug: string
  createdAt: string
  updatedAt: string
  desiredState: WorkloadDesiredState
  spec: WorkloadSpec
  order: string[]
  services: Record<string, WorkloadServiceState>
  lastReconciledAt?: string
  lastError?: string
}

export interface WorkloadServiceView extends WorkloadServiceState {
  name: string
  image: string
  dependsOn: string[]
  stateful: boolean
  network?: string
  networkAlias?: string
}

export interface WorkloadView extends Omit<Workload, 'services'> {
  services: WorkloadServiceView[]
}

export interface WorkloadContainerStat {
  name: string
  cpuPercent?: number
  memoryUsage?: string
  memoryPercent?: number
  pids?: string
}

export interface WorkloadResourceSummary {
  deviceId: string
  name: string
  address: string
  connected: boolean
  connectionState: string
  os?: string
  platform?: string
  arch?: string
  architecture?: string
  cores?: number
  totalMemoryMb?: number
  freeMemoryMb?: number
  freeDiskGb?: number
  totalDiskGb?: number
  dockerAvailable: boolean
  dockerState: DockerState
  reservedCpus: number
  reservedMemoryMb: number
  availableCpus?: number
  availableMemoryMb?: number
  runningContainers: number
  containers: WorkloadContainerStat[]
}

export interface WorkloadsOverview {
  workloads: WorkloadView[]
  resources: WorkloadResourceSummary[]
  reconciledAt: string
}

export interface WorkloadCreateRequest {
  spec: WorkloadSpec
}

export interface WorkloadCreateResult {
  ok: boolean
  workload?: WorkloadView
  output?: string
  error?: string
}

export interface WorkloadActionRequest {
  workloadId: string
  action: WorkloadAction
  confirmed?: boolean
}

export interface WorkloadOperationResult {
  ok: boolean
  workload?: WorkloadView
  removedId?: string
  output?: string
  error?: string
}

export interface WorkloadsOverviewResult {
  ok: boolean
  overview?: WorkloadsOverview
  error?: string
}

export interface WorkloadUpdatedEvent {
  workload: WorkloadView | null
  workloadId: string
}

export type ManagedResourceKind = 'postgres' | 'mysql' | 's3'
export type ManagedResourceAction =
  | 'start'
  | 'stop'
  | 'restart'
  | 'recreate'
  | 'remove'
  | 'remove-instance'
  | 'delete-data'
  | 'open-tunnel'
  | 'close-tunnel'
  | 'test-connection'

export interface PostgresResourceInfo {
  username: string
  database: string
  password: string
  localPort?: number
  connectionString?: string
  aliasConnectionString?: string
  tunnelOpen?: boolean
  ready?: boolean
}

export type MysqlResourceInfo = PostgresResourceInfo

export interface S3ResourceInfo {
  region: string
  accessKey: string
  secretKey: string
  bucketName?: string
  pathStyle: boolean
  containerEndpoint?: string
  apiEndpoint?: string
  apiPort?: number
  consoleUrl?: string
  consolePort?: number
  remoteApiPort?: number
  remoteConsolePort?: number
}

export interface ManagedResourceView {
  id: string
  name: string
  slug: string
  kind: ManagedResourceKind
  deviceId: string
  deviceName: string
  containerName: string
  volumeName: string
  image: string
  state: string
  health?: string
  status?: string
  lastError?: string
  networkName?: string
  networkAlias?: string
  hostPort?: number
  version?: number
  imageDigest?: string
  containerId?: string
  estimatedStorageGb?: number
  storageUsageMb?: number
  storageWarning?: string
  tunnelOpen?: boolean
  createdAt: string
  updatedAt: string
  postgres?: PostgresResourceInfo
  mysql?: MysqlResourceInfo
  s3?: S3ResourceInfo
}

export interface ResourceCreateDatabaseRequest {
  name: string
  engine?: 'postgres' | 'mysql'
  databaseName?: string
  version?: number
  estimatedStorageGb?: number
  deviceId?: string
  networkName?: string
  networkAlias?: string
  cpus?: number
  memoryMb?: number
  adminPassword?: string
  appPassword?: string
}

export interface ResourceCreateStorageRequest {
  name: string
  bucketName?: string
  estimatedStorageGb?: number
  deviceId?: string
  networkName?: string
  networkAlias?: string
  cpus?: number
  memoryMb?: number
}

export interface ResourceCreateResult {
  ok: boolean
  resource?: ManagedResourceView
  output?: string
  error?: string
}

export interface ResourcesOverviewResult {
  ok: boolean
  resources: ManagedResourceView[]
  error?: string
}

export interface ResourceActionRequest {
  resourceId: string
  action: ManagedResourceAction
  confirmed?: boolean
  confirmName?: string
}

export interface ResourceOperationResult {
  ok: boolean
  resource?: ManagedResourceView
  removedId?: string
  output?: string
  error?: string
}

export interface PostgresSqlRequest {
  resourceId: string
  sql: string
}

export interface PostgresSqlResult {
  ok: boolean
  output?: string
  error?: string
}

export interface DatabaseBackupInfo {
  id: string
  resourceId: string
  createdAt: string
  sizeBytes: number
  sha256: string
  verified: boolean
  verifiedAt?: string
  verifyError?: string
  kind: 'manual' | 'pre-restore'
  lastRestoredAt?: string
  tableCount?: number
}

export interface DatabaseBackupListResult {
  ok: boolean
  backups: DatabaseBackupInfo[]
  error?: string
}

export interface DatabaseBackupRequest {
  resourceId: string
}

export interface DatabaseBackupVerifyRequest {
  resourceId: string
  backupId: string
}

export interface DatabaseBackupRestoreRequest {
  resourceId: string
  backupId: string
  confirmed: boolean
  confirmName: string
}

export interface DatabaseBackupDeleteRequest {
  resourceId: string
  backupId: string
  confirmed: boolean
}

export interface DatabaseBackupOperationResult {
  ok: boolean
  backup?: DatabaseBackupInfo
  backups?: DatabaseBackupInfo[]
  error?: string
}

export interface DatabaseBackupTransferRequest {
  sourceResourceId: string
  backupId: string
  targetDeviceId: string
  targetName: string
  targetDatabaseName?: string
  confirmed: boolean
  confirmName: string
}

export interface DatabaseBackupTransferResult {
  ok: boolean
  resource?: ManagedResourceView
  backup?: DatabaseBackupInfo
  error?: string
}

export interface DatabaseTableInfo {
  schema: string
  name: string
  type: string
}

export interface DatabaseTableColumn {
  name: string
  dataType: string
  nullable?: boolean
}

export interface DatabaseTablePreview {
  schema: string
  name: string
  columns: DatabaseTableColumn[]
  rows: Record<string, string | null>[]
  truncated: boolean
}

export interface DatabaseTablesRequest {
  resourceId: string
}

export interface DatabaseTablesResult {
  ok: boolean
  tables: DatabaseTableInfo[]
  error?: string
}

export interface DatabaseTablePreviewRequest {
  resourceId: string
  schema: string
  table: string
  limit?: number
}

export interface DatabaseTablePreviewResult {
  ok: boolean
  preview?: DatabaseTablePreview
  error?: string
}

export interface DatabaseRoleInfo {
  name: string
  host?: string
  managed: boolean
  canLogin: boolean
  superuser: boolean
  createDb: boolean
  createRole: boolean
  connectionLimit?: number
  memberOf?: string[]
}

export interface DatabaseRolesResult {
  ok: boolean
  roles: DatabaseRoleInfo[]
  error?: string
}

export interface DatabaseRoleCreateRequest {
  resourceId: string
  name: string
  password: string
  canLogin?: boolean
  createDb?: boolean
  createRole?: boolean
  superuser?: boolean
}

export interface DatabaseRoleUpdateRequest {
  resourceId: string
  name: string
  host?: string
  password?: string
  canLogin?: boolean
  createDb?: boolean
  createRole?: boolean
  superuser?: boolean
  connectionLimit?: number
}

export interface DatabaseRoleDeleteRequest {
  resourceId: string
  name: string
  host?: string
  confirmed: boolean
}

export interface DatabaseRoleOperationResult {
  ok: boolean
  roles?: DatabaseRoleInfo[]
  error?: string
}

export interface S3BucketInfo {
  name: string
  createdAt?: string
}

export interface S3ObjectInfo {
  key: string
  size?: number
  lastModified?: string
}

export interface S3ListBucketsResult {
  ok: boolean
  buckets: S3BucketInfo[]
  error?: string
}

export interface S3ListObjectsResult {
  ok: boolean
  objects: S3ObjectInfo[]
  prefixes: string[]
  isTruncated: boolean
  nextContinuationToken?: string
  keyCount?: number
  error?: string
}

export interface S3CreateBucketRequest {
  resourceId: string
  name: string
}

export interface S3BucketRequest {
  resourceId: string
  bucket: string
}

export interface S3DeleteBucketRequest {
  resourceId: string
  bucket: string
  confirmed?: boolean
  confirmName?: string
}

export interface S3ListObjectsRequest {
  resourceId: string
  bucket: string
  prefix?: string
  delimiter?: string
  continuationToken?: string
  maxKeys?: number
}

export interface S3PutObjectRequest {
  resourceId: string
  bucket: string
  key: string
  contentBase64: string
  contentType?: string
}

export interface S3GetObjectRequest {
  resourceId: string
  bucket: string
  key: string
}

export interface S3GetObjectResult {
  ok: boolean
  contentBase64?: string
  contentType?: string
  size?: number
  error?: string
}

export interface S3DeleteObjectRequest {
  resourceId: string
  bucket: string
  key: string
  confirmed?: boolean
}

export interface S3SaveObjectResult {
  ok: boolean
  path?: string
  size?: number
  error?: string
}

export interface S3OperationResult {
  ok: boolean
  error?: string
}

export interface S3HeadObjectRequest {
  resourceId: string
  bucket: string
  key: string
}

export interface S3HeadObjectResult {
  ok: boolean
  size?: number
  contentType?: string
  etag?: string
  lastModified?: string
  error?: string
}

export interface S3UploadStartRequest {
  resourceId: string
  bucket: string
  key: string
  size: number
  contentType?: string
}

export interface S3UploadStartResult {
  ok: boolean
  uploadId?: string
  error?: string
}

export interface S3UploadChunkRequest {
  uploadId: string
  contentBase64: string
}

export interface S3UploadChunkResult {
  ok: boolean
  receivedBytes?: number
  size?: number
  error?: string
}

export interface S3UploadFinishRequest {
  uploadId: string
}

export interface S3UploadCancelRequest {
  uploadId: string
}

export interface S3DownloadStartRequest {
  resourceId: string
  bucket: string
  key: string
}

export interface S3DownloadStartResult {
  ok: boolean
  downloadId?: string
  error?: string
}

export interface S3DownloadCancelRequest {
  downloadId: string
}

export interface S3DownloadProgressEvent {
  downloadId: string
  resourceId: string
  state: 'progress' | 'done' | 'error'
  receivedBytes: number
  totalBytes?: number
  path?: string
  size?: number
  error?: string
}

export type PolicyScope = { level: 'fleet' } | { level: 'device'; deviceId: string }
export type PolicyAppliesTo = 'all' | 'workloads' | 'databases' | 'storage'
export type PolicyKind =
  | 'reserve-resources'
  | 'device-filter'
  | 'prefer-device'
  | 'restart-limit'
export type PolicyEffect = 'constraint' | 'preference'

export interface PolicyMeta {
  id: string
  name: string
  description?: string
  enabled: boolean
  createdAt: string
  updatedAt: string
}

export interface ReserveResourcesPolicy extends PolicyMeta {
  kind: 'reserve-resources'
  effect: 'constraint'
  scope: { level: 'device'; deviceId: string }
  memoryReserveMb: number
  cpuReserve?: number
}

export interface DeviceFilterPolicy extends PolicyMeta {
  kind: 'device-filter'
  effect: 'constraint'
  scope: { level: 'fleet' }
  mode: 'allow' | 'deny'
  appliesTo: PolicyAppliesTo
  deviceIds: string[]
}

export interface PreferDevicePolicy extends PolicyMeta {
  kind: 'prefer-device'
  effect: 'preference'
  scope: { level: 'fleet' }
  appliesTo: PolicyAppliesTo
  deviceIds: string[]
  bonus?: number
}

export interface RestartLimitPolicy extends PolicyMeta {
  kind: 'restart-limit'
  effect: 'constraint'
  scope: PolicyScope
  maxRestarts: number
  windowMinutes: number
}

export type Policy =
  | ReserveResourcesPolicy
  | DeviceFilterPolicy
  | PreferDevicePolicy
  | RestartLimitPolicy

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

export type PolicyInput = DistributiveOmit<Policy, 'id' | 'createdAt' | 'updatedAt'>

export interface PolicyConflict {
  policyIds: string[]
  message: string
  appliesTo?: PolicyAppliesTo
}

export interface PoliciesOverviewResult {
  ok: boolean
  policies: Policy[]
  conflicts: PolicyConflict[]
  error?: string
}

export interface CreatePolicyRequest {
  input: PolicyInput
}

export interface UpdatePolicyRequest {
  id: string
  enabled?: boolean
  input?: PolicyInput
}

export interface PolicyOperationResult {
  ok: boolean
  policy?: Policy
  policies?: Policy[]
  conflicts?: PolicyConflict[]
  error?: string
}

export interface AiConfig {
  enabled: boolean
  endpoint: string
  model: string
  timeoutSeconds?: number
  updatedAt?: string
}

export interface AiConfigView extends AiConfig {
  configured: boolean
}

export interface AiConfigResult {
  ok: boolean
  config?: AiConfigView
  error?: string
}

export interface AiSaveConfigRequest {
  enabled: boolean
  endpoint?: string
  model?: string
  timeoutSeconds?: number
}

export interface AiModelListResult {
  ok: boolean
  models: string[]
  error?: string
}

export interface AiTestRequest {
  endpoint?: string
  model?: string
  timeoutSeconds?: number
}

export interface AiTestResult {
  ok: boolean
  message: string
  latencyMs?: number
  error?: string
}

export interface PolicyTranslationRequest {
  text: string
}

export interface PolicyTranslationResult {
  ok: boolean
  status?: 'ok' | 'needs-clarification'
  draft?: PolicyInput
  explanation?: string
  questions?: string[]
  validationMessage?: string
  latencyMs?: number
  model?: string
  error?: string
}

export type AiRecommendedAction = 'restart' | 'resize' | 'recreate' | 'notify' | 'none'

export interface AiDiagnosisRecommendation {
  diagnosis: string
  severity: 'info' | 'warning' | 'error'
  recommendedAction: AiRecommendedAction
  parameters?: { cpus?: number; memoryMb?: number }
  confidence?: number
  evidence: string[]
  needsApproval: boolean
}

export interface WorkloadDiagnosisRequest {
  workloadId: string
  serviceName: string
}

export interface WorkloadDiagnosisResult {
  ok: boolean
  recommendation?: AiDiagnosisRecommendation
  latencyMs?: number
  model?: string
  note?: string
  error?: string
}

export type ActivityCategory = 'policy' | 'ai' | 'recovery' | 'deployment'
export type ActivityLevel = 'info' | 'warning' | 'error'

export interface ActivityEntry {
  id: string
  at: string
  category: ActivityCategory
  level: ActivityLevel
  title: string
  detail?: string
  related?: Record<string, string>
}

export interface ActivityListResult {
  ok: boolean
  entries: ActivityEntry[]
  error?: string
}
