import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type {
  ActivityListResult,
  AiConfigResult,
  AiModelListResult,
  AiSaveConfigRequest,
  AiTestRequest,
  AiTestResult,
  AppInfo,
  ComposeProject,
  ComposeProjectDeployRequest,
  ContainerActionRequest,
  ContainerConfig,
  ContainerInspectResult,
  ContainerListResult,
  ContainerLogsResult,
  ContainerPortPublishRequest,
  ContainerPortPublishResult,
  ContainerStats,
  CreatePolicyRequest,
  DatabaseBackupDeleteRequest,
  DatabaseBackupListResult,
  DatabaseBackupOperationResult,
  DatabaseBackupRequest,
  DatabaseBackupRestoreRequest,
  DatabaseBackupTransferRequest,
  DatabaseBackupTransferResult,
  DatabaseBackupVerifyRequest,
  DatabaseRoleCreateRequest,
  DatabaseRoleDeleteRequest,
  DatabaseRoleOperationResult,
  DatabaseRoleUpdateRequest,
  DatabaseRolesResult,
  DatabaseTablePreviewRequest,
  DatabaseTablePreviewResult,
  DatabaseTablesRequest,
  DatabaseTablesResult,
  DeviceConnectionStatus,
  DeviceExecOptions,
  DeviceSnapshot,
  DockerEnvironment,
  DockerOperationResult,
  ImageTransferProgress,
  ImageTransferResult,
  LocalDeviceInfo,
  LocalDockerImageListResult,
  LocalTunnelInfo,
  OverlayNetworkCreateRequest,
  OverlayNetworkCreateResult,
  OverlayNetworkListResult,
  OverlayNetworkRemoveRequest,
  OverlayNetworkRemoveResult,
  PairedDevice,
  PairedDeviceRemovalResult,
  PoliciesOverviewResult,
  PolicyOperationResult,
  PolicyTranslationRequest,
  PolicyTranslationResult,
  PostgresSqlRequest,
  PostgresSqlResult,
  ProjectActionRequest,
  ProjectDeployResult,
  ProjectLogsResult,
  ProjectOperationResult,
  ProjectStatusResult,
  ResourceActionRequest,
  ResourceCreateDatabaseRequest,
  ResourceCreateResult,
  ResourceCreateStorageRequest,
  ResourceOperationResult,
  ResourcesOverviewResult,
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
  S3OperationResult,
  S3PutObjectRequest,
  S3SaveObjectResult,
  S3UploadCancelRequest,
  S3UploadChunkRequest,
  S3UploadChunkResult,
  S3UploadFinishRequest,
  S3UploadStartRequest,
  S3UploadStartResult,
  SshConnectionOptions,
  SshDiscoveryResult,
  SshExecResult,
  SshPairProgress,
  SshPairRequest,
  SshPairResult,
  SshServerStatus,
  SshServerToggleResult,
  SshStatus,
  SshTestResult,
  SwarmInfo,
  SwarmInitRequest,
  SwarmInitResult,
  SwarmJoinRequest,
  SwarmJoinResult,
  SwarmJoinRole,
  SwarmJoinTokenResult,
  SwarmLeaveRequest,
  SwarmLeaveResult,
  SwarmNodeRemoveRequest,
  SwarmNodeRemoveResult,
  TunnelCloseResult,
  TunnelOpenResult,
  UpdatePolicyRequest,
  WorkloadActionRequest,
  WorkloadCreateRequest,
  WorkloadCreateResult,
  WorkloadDiagnosisRequest,
  WorkloadDiagnosisResult,
  WorkloadOperationResult,
  WorkloadUpdatedEvent,
  WorkloadsOverviewResult
} from '../shared/types'

const fleet = {
  getAppInfo: (): Promise<AppInfo> => ipcRenderer.invoke('app:get-info'),
  getLocalDevice: (): Promise<LocalDeviceInfo> => ipcRenderer.invoke('system:get-local-device'),
  getSshStatus: (): Promise<SshStatus> => ipcRenderer.invoke('ssh:get-status'),
  getSshServerStatus: (): Promise<SshServerStatus> => ipcRenderer.invoke('ssh:server-status'),
  setSshServerEnabled: (enabled: boolean): Promise<SshServerToggleResult> =>
    ipcRenderer.invoke('ssh:server-set-enabled', enabled),
  onSshServerStatus: (callback: (status: SshServerStatus) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, status: SshServerStatus): void => {
      callback(status)
    }
    ipcRenderer.on('ssh:server-status-changed', listener)
    return () => ipcRenderer.removeListener('ssh:server-status-changed', listener)
  },
  testSshConnection: (options: SshConnectionOptions): Promise<SshTestResult> =>
    ipcRenderer.invoke('ssh:test-connection', options),
  execSsh: (options: SshConnectionOptions, command: string): Promise<SshExecResult> =>
    ipcRenderer.invoke('ssh:exec', options, command),
  resolveSshHost: (hostname: string): Promise<SshDiscoveryResult> =>
    ipcRenderer.invoke('ssh:resolve-host', hostname),
  pairSshDevice: (request: SshPairRequest): Promise<SshPairResult> =>
    ipcRenderer.invoke('ssh:pair-device', request),
  getPairedDevices: (): Promise<PairedDevice[]> => ipcRenderer.invoke('ssh:paired-devices'),
  getDeviceSnapshots: (): Promise<DeviceSnapshot[]> => ipcRenderer.invoke('devices:snapshots'),
  getDeviceStatuses: (): Promise<DeviceConnectionStatus[]> =>
    ipcRenderer.invoke('devices:statuses'),
  reconnectDevice: (deviceId: string): Promise<DeviceConnectionStatus> =>
    ipcRenderer.invoke('devices:reconnect', deviceId),
  execOnDevice: (
    deviceId: string,
    command: string,
    options?: DeviceExecOptions
  ): Promise<SshExecResult> => ipcRenderer.invoke('devices:exec', { deviceId, command, options }),
  onDeviceStatusChange: (
    callback: (status: DeviceConnectionStatus) => void
  ): (() => void) => {
    const listener = (_event: IpcRendererEvent, status: DeviceConnectionStatus): void => {
      callback(status)
    }
    ipcRenderer.on('devices:status-changed', listener)
    return () => ipcRenderer.removeListener('devices:status-changed', listener)
  },
  onDeviceUpdated: (callback: (device: PairedDevice) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, device: PairedDevice): void => {
      callback(device)
    }
    ipcRenderer.on('devices:updated', listener)
    return () => ipcRenderer.removeListener('devices:updated', listener)
  },
  getDockerEnvironments: (): Promise<DockerEnvironment[]> =>
    ipcRenderer.invoke('docker:environments'),
  getDockerEnvironment: (deviceId: string): Promise<DockerEnvironment> =>
    ipcRenderer.invoke('docker:environment', deviceId),
  checkDockerEnvironment: (deviceId: string): Promise<DockerEnvironment> =>
    ipcRenderer.invoke('docker:check', deviceId),
  listContainers: (deviceId: string): Promise<ContainerListResult> =>
    ipcRenderer.invoke('docker:list-containers', deviceId),
  createContainer: (
    deviceId: string,
    config: ContainerConfig
  ): Promise<DockerOperationResult> =>
    ipcRenderer.invoke('docker:create-container', deviceId, config),
  containerAction: (request: ContainerActionRequest): Promise<DockerOperationResult> =>
    ipcRenderer.invoke('docker:container-action', request),
  publishContainerPort: (
    request: ContainerPortPublishRequest
  ): Promise<ContainerPortPublishResult> =>
    ipcRenderer.invoke('docker:publish-port', request),
  listLocalDockerImages: (): Promise<LocalDockerImageListResult> =>
    ipcRenderer.invoke('images:list-local'),
  transferImageToDevice: (
    deviceId: string,
    image: string
  ): Promise<ImageTransferResult> =>
    ipcRenderer.invoke('images:transfer-to-device', deviceId, image),
  onImageTransferProgress: (
    callback: (progress: ImageTransferProgress) => void
  ): (() => void) => {
    const listener = (_event: IpcRendererEvent, progress: ImageTransferProgress): void => {
      callback(progress)
    }
    ipcRenderer.on('images:transfer-progress', listener)
    return () => ipcRenderer.removeListener('images:transfer-progress', listener)
  },
  getContainerLogs: (
    deviceId: string,
    containerId: string,
    tail?: number
  ): Promise<ContainerLogsResult> =>
    ipcRenderer.invoke('docker:logs', deviceId, containerId, tail),
  inspectContainer: (
    deviceId: string,
    containerId: string
  ): Promise<ContainerInspectResult> =>
    ipcRenderer.invoke('docker:inspect', deviceId, containerId),
  getContainerStats: (deviceId: string, containerId: string): Promise<ContainerStats> =>
    ipcRenderer.invoke('docker:stats', deviceId, containerId),
  onDockerEnvironmentChange: (
    callback: (environment: DockerEnvironment) => void
  ): (() => void) => {
    const listener = (_event: IpcRendererEvent, environment: DockerEnvironment): void => {
      callback(environment)
    }
    ipcRenderer.on('docker:environment-changed', listener)
    return () => ipcRenderer.removeListener('docker:environment-changed', listener)
  },
  openTunnel: (
    deviceId: string,
    remotePort: number,
    remoteHost?: string,
    localPort?: number
  ): Promise<TunnelOpenResult> =>
    ipcRenderer.invoke('tunnels:open', deviceId, remotePort, remoteHost, localPort),
  closeTunnel: (tunnelId: string): Promise<TunnelCloseResult> =>
    ipcRenderer.invoke('tunnels:close', tunnelId),
  listTunnels: (): Promise<LocalTunnelInfo[]> => ipcRenderer.invoke('tunnels:list'),
  removePairedDevice: (id: string): Promise<PairedDeviceRemovalResult> =>
    ipcRenderer.invoke('ssh:remove-paired-device', id),
  listComposeProjects: (): Promise<ComposeProject[]> =>
    ipcRenderer.invoke('projects:list'),
  deployComposeProject: (
    request: ComposeProjectDeployRequest
  ): Promise<ProjectDeployResult> => ipcRenderer.invoke('projects:deploy', request),
  getComposeProjectStatus: (projectId: string): Promise<ProjectStatusResult> =>
    ipcRenderer.invoke('projects:status', projectId),
  composeProjectAction: (
    request: ProjectActionRequest
  ): Promise<ProjectOperationResult> => ipcRenderer.invoke('projects:action', request),
  getComposeProjectLogs: (
    projectId: string,
    tail?: number
  ): Promise<ProjectLogsResult> => ipcRenderer.invoke('projects:logs', projectId, tail),
  removeComposeProject: (projectId: string): Promise<ProjectOperationResult> =>
    ipcRenderer.invoke('projects:remove', projectId),
  getSwarmInfo: (deviceId: string): Promise<SwarmInfo> =>
    ipcRenderer.invoke('swarm:info', deviceId),
  initSwarm: (request: SwarmInitRequest): Promise<SwarmInitResult> =>
    ipcRenderer.invoke('swarm:init', request),
  getSwarmJoinToken: (
    deviceId: string,
    role?: SwarmJoinRole
  ): Promise<SwarmJoinTokenResult> =>
    ipcRenderer.invoke('swarm:join-token', deviceId, role),
  joinSwarm: (request: SwarmJoinRequest): Promise<SwarmJoinResult> =>
    ipcRenderer.invoke('swarm:join', request),
  leaveSwarm: (request: SwarmLeaveRequest): Promise<SwarmLeaveResult> =>
    ipcRenderer.invoke('swarm:leave', request),
  removeSwarmNode: (request: SwarmNodeRemoveRequest): Promise<SwarmNodeRemoveResult> =>
    ipcRenderer.invoke('swarm:remove-node', request),
  listOverlayNetworks: (deviceId: string): Promise<OverlayNetworkListResult> =>
    ipcRenderer.invoke('swarm:list-networks', deviceId),
  createOverlayNetwork: (
    request: OverlayNetworkCreateRequest
  ): Promise<OverlayNetworkCreateResult> =>
    ipcRenderer.invoke('swarm:create-network', request),
  removeOverlayNetwork: (
    request: OverlayNetworkRemoveRequest
  ): Promise<OverlayNetworkRemoveResult> =>
    ipcRenderer.invoke('swarm:remove-network', request),
  getWorkloadsOverview: (): Promise<WorkloadsOverviewResult> =>
    ipcRenderer.invoke('workloads:overview'),
  createWorkload: (request: WorkloadCreateRequest): Promise<WorkloadCreateResult> =>
    ipcRenderer.invoke('workloads:create', request),
  workloadAction: (request: WorkloadActionRequest): Promise<WorkloadOperationResult> =>
    ipcRenderer.invoke('workloads:action', request),
  onWorkloadUpdated: (
    callback: (event: WorkloadUpdatedEvent) => void
  ): (() => void) => {
    const listener = (_event: IpcRendererEvent, event: WorkloadUpdatedEvent): void => {
      callback(event)
    }
    ipcRenderer.on('workloads:updated', listener)
    return () => ipcRenderer.removeListener('workloads:updated', listener)
  },
  getResourcesOverview: (): Promise<ResourcesOverviewResult> =>
    ipcRenderer.invoke('resources:overview'),
  createDatabase: (request: ResourceCreateDatabaseRequest): Promise<ResourceCreateResult> =>
    ipcRenderer.invoke('resources:create-database', request),
  createStorage: (request: ResourceCreateStorageRequest): Promise<ResourceCreateResult> =>
    ipcRenderer.invoke('resources:create-storage', request),
  resourceAction: (request: ResourceActionRequest): Promise<ResourceOperationResult> =>
    ipcRenderer.invoke('resources:action', request),
  runDatabaseSql: (request: PostgresSqlRequest): Promise<PostgresSqlResult> =>
    ipcRenderer.invoke('resources:sql', request),
  listDatabaseBackups: (resourceId: string): Promise<DatabaseBackupListResult> =>
    ipcRenderer.invoke('resources:list-backups', resourceId),
  createDatabaseBackup: (
    request: DatabaseBackupRequest
  ): Promise<DatabaseBackupOperationResult> =>
    ipcRenderer.invoke('resources:create-backup', request),
  verifyDatabaseBackup: (
    request: DatabaseBackupVerifyRequest
  ): Promise<DatabaseBackupOperationResult> =>
    ipcRenderer.invoke('resources:verify-backup', request),
  restoreDatabaseBackup: (
    request: DatabaseBackupRestoreRequest
  ): Promise<DatabaseBackupOperationResult> =>
    ipcRenderer.invoke('resources:restore-backup', request),
  deleteDatabaseBackup: (
    request: DatabaseBackupDeleteRequest
  ): Promise<DatabaseBackupOperationResult> =>
    ipcRenderer.invoke('resources:delete-backup', request),
  restoreDatabaseBackupToDevice: (
    request: DatabaseBackupTransferRequest
  ): Promise<DatabaseBackupTransferResult> =>
    ipcRenderer.invoke('resources:restore-backup-to-device', request),
  listDatabaseTables: (request: DatabaseTablesRequest): Promise<DatabaseTablesResult> =>
    ipcRenderer.invoke('resources:list-tables', request),
  previewDatabaseTable: (
    request: DatabaseTablePreviewRequest
  ): Promise<DatabaseTablePreviewResult> =>
    ipcRenderer.invoke('resources:preview-table', request),
  listDatabaseRoles: (resourceId: string): Promise<DatabaseRolesResult> =>
    ipcRenderer.invoke('resources:list-roles', resourceId),
  createDatabaseRole: (
    request: DatabaseRoleCreateRequest
  ): Promise<DatabaseRoleOperationResult> =>
    ipcRenderer.invoke('resources:create-role', request),
  updateDatabaseRole: (
    request: DatabaseRoleUpdateRequest
  ): Promise<DatabaseRoleOperationResult> =>
    ipcRenderer.invoke('resources:update-role', request),
  deleteDatabaseRole: (
    request: DatabaseRoleDeleteRequest
  ): Promise<DatabaseRoleOperationResult> =>
    ipcRenderer.invoke('resources:delete-role', request),
  listS3Buckets: (resourceId: string): Promise<S3ListBucketsResult> =>
    ipcRenderer.invoke('resources:list-buckets', resourceId),
  createS3Bucket: (request: S3CreateBucketRequest): Promise<S3OperationResult> =>
    ipcRenderer.invoke('resources:create-bucket', request),
  deleteS3Bucket: (request: S3DeleteBucketRequest): Promise<S3OperationResult> =>
    ipcRenderer.invoke('resources:delete-bucket', request),
  listS3Objects: (request: S3ListObjectsRequest): Promise<S3ListObjectsResult> =>
    ipcRenderer.invoke('resources:list-objects', request),
  headS3Object: (request: S3HeadObjectRequest): Promise<S3HeadObjectResult> =>
    ipcRenderer.invoke('resources:head-object', request),
  startS3Upload: (request: S3UploadStartRequest): Promise<S3UploadStartResult> =>
    ipcRenderer.invoke('resources:start-upload', request),
  writeS3UploadChunk: (request: S3UploadChunkRequest): Promise<S3UploadChunkResult> =>
    ipcRenderer.invoke('resources:upload-chunk', request),
  finishS3Upload: (request: S3UploadFinishRequest): Promise<S3OperationResult> =>
    ipcRenderer.invoke('resources:finish-upload', request),
  cancelS3Upload: (request: S3UploadCancelRequest): Promise<S3OperationResult> =>
    ipcRenderer.invoke('resources:cancel-upload', request),
  startS3Download: (request: S3DownloadStartRequest): Promise<S3DownloadStartResult> =>
    ipcRenderer.invoke('resources:start-download', request),
  cancelS3Download: (request: S3DownloadCancelRequest): Promise<S3OperationResult> =>
    ipcRenderer.invoke('resources:cancel-download', request),
  onS3DownloadProgress: (
    callback: (event: S3DownloadProgressEvent) => void
  ): (() => void) => {
    const listener = (_event: IpcRendererEvent, progress: S3DownloadProgressEvent): void => {
      callback(progress)
    }
    ipcRenderer.on('resources:s3-download-progress', listener)
    return () => ipcRenderer.removeListener('resources:s3-download-progress', listener)
  },
  putS3Object: (request: S3PutObjectRequest): Promise<S3OperationResult> =>
    ipcRenderer.invoke('resources:put-object', request),
  getS3Object: (request: S3GetObjectRequest): Promise<S3GetObjectResult> =>
    ipcRenderer.invoke('resources:get-object', request),
  saveS3Object: (request: S3GetObjectRequest): Promise<S3SaveObjectResult> =>
    ipcRenderer.invoke('resources:save-object', request),
  deleteS3Object: (request: S3DeleteObjectRequest): Promise<S3OperationResult> =>
    ipcRenderer.invoke('resources:delete-object', request),
  getPoliciesOverview: (): Promise<PoliciesOverviewResult> =>
    ipcRenderer.invoke('policies:overview'),
  createPolicy: (request: CreatePolicyRequest): Promise<PolicyOperationResult> =>
    ipcRenderer.invoke('policies:create', request),
  updatePolicy: (request: UpdatePolicyRequest): Promise<PolicyOperationResult> =>
    ipcRenderer.invoke('policies:update', request),
  deletePolicy: (id: string): Promise<PolicyOperationResult> =>
    ipcRenderer.invoke('policies:delete', id),
  translatePolicy: (request: PolicyTranslationRequest): Promise<PolicyTranslationResult> =>
    ipcRenderer.invoke('policies:translate', request),
  getAiConfig: (): Promise<AiConfigResult> => ipcRenderer.invoke('ai:get-config'),
  saveAiConfig: (request: AiSaveConfigRequest): Promise<AiConfigResult> =>
    ipcRenderer.invoke('ai:save-config', request),
  listAiModels: (endpoint?: string): Promise<AiModelListResult> =>
    ipcRenderer.invoke('ai:list-models', endpoint),
  testAiConnection: (request?: AiTestRequest): Promise<AiTestResult> =>
    ipcRenderer.invoke('ai:test', request),
  diagnoseWorkloadService: (
    request: WorkloadDiagnosisRequest
  ): Promise<WorkloadDiagnosisResult> => ipcRenderer.invoke('ai:diagnose', request),
  listActivity: (limit?: number): Promise<ActivityListResult> =>
    ipcRenderer.invoke('activity:list', limit),
  onSshPairProgress: (callback: (progress: SshPairProgress) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, progress: SshPairProgress): void => {
      callback(progress)
    }
    ipcRenderer.on('ssh:pair-progress', listener)
    return () => ipcRenderer.removeListener('ssh:pair-progress', listener)
  }
}

contextBridge.exposeInMainWorld('fleet', fleet)
