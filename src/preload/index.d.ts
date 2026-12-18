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

declare global {
  interface Window {
    fleet: {
      getAppInfo: () => Promise<AppInfo>
      getLocalDevice: () => Promise<LocalDeviceInfo>
      getSshStatus: () => Promise<SshStatus>
      getSshServerStatus: () => Promise<SshServerStatus>
      setSshServerEnabled: (enabled: boolean) => Promise<SshServerToggleResult>
      onSshServerStatus: (callback: (status: SshServerStatus) => void) => () => void
      testSshConnection: (options: SshConnectionOptions) => Promise<SshTestResult>
      execSsh: (options: SshConnectionOptions, command: string) => Promise<SshExecResult>
      resolveSshHost: (hostname: string) => Promise<SshDiscoveryResult>
      pairSshDevice: (request: SshPairRequest) => Promise<SshPairResult>
      getPairedDevices: () => Promise<PairedDevice[]>
      getDeviceSnapshots: () => Promise<DeviceSnapshot[]>
      getDockerEnvironments: () => Promise<DockerEnvironment[]>
      getDockerEnvironment: (deviceId: string) => Promise<DockerEnvironment>
      checkDockerEnvironment: (deviceId: string) => Promise<DockerEnvironment>
      listContainers: (deviceId: string) => Promise<ContainerListResult>
      createContainer: (
        deviceId: string,
        config: ContainerConfig
      ) => Promise<DockerOperationResult>
      containerAction: (request: ContainerActionRequest) => Promise<DockerOperationResult>
      publishContainerPort: (
        request: ContainerPortPublishRequest
      ) => Promise<ContainerPortPublishResult>
      listLocalDockerImages: () => Promise<LocalDockerImageListResult>
      transferImageToDevice: (
        deviceId: string,
        image: string
      ) => Promise<ImageTransferResult>
      onImageTransferProgress: (
        callback: (progress: ImageTransferProgress) => void
      ) => () => void
      getContainerLogs: (
        deviceId: string,
        containerId: string,
        tail?: number
      ) => Promise<ContainerLogsResult>
      inspectContainer: (
        deviceId: string,
        containerId: string
      ) => Promise<ContainerInspectResult>
      getContainerStats: (deviceId: string, containerId: string) => Promise<ContainerStats>
      onDockerEnvironmentChange: (
        callback: (environment: DockerEnvironment) => void
      ) => () => void
      openTunnel: (
        deviceId: string,
        remotePort: number,
        remoteHost?: string,
        localPort?: number
      ) => Promise<TunnelOpenResult>
      closeTunnel: (tunnelId: string) => Promise<TunnelCloseResult>
      listTunnels: () => Promise<LocalTunnelInfo[]>
      getDeviceStatuses: () => Promise<DeviceConnectionStatus[]>
      reconnectDevice: (deviceId: string) => Promise<DeviceConnectionStatus>
      execOnDevice: (
        deviceId: string,
        command: string,
        options?: DeviceExecOptions
      ) => Promise<SshExecResult>
      onDeviceStatusChange: (
        callback: (status: DeviceConnectionStatus) => void
      ) => () => void
      onDeviceUpdated: (callback: (device: PairedDevice) => void) => () => void
      removePairedDevice: (id: string) => Promise<PairedDeviceRemovalResult>
      onSshPairProgress: (callback: (progress: SshPairProgress) => void) => () => void
      listComposeProjects: () => Promise<ComposeProject[]>
      deployComposeProject: (
        request: ComposeProjectDeployRequest
      ) => Promise<ProjectDeployResult>
      getComposeProjectStatus: (projectId: string) => Promise<ProjectStatusResult>
      composeProjectAction: (
        request: ProjectActionRequest
      ) => Promise<ProjectOperationResult>
      getComposeProjectLogs: (
        projectId: string,
        tail?: number
      ) => Promise<ProjectLogsResult>
      removeComposeProject: (projectId: string) => Promise<ProjectOperationResult>
      getSwarmInfo: (deviceId: string) => Promise<SwarmInfo>
      initSwarm: (request: SwarmInitRequest) => Promise<SwarmInitResult>
      getSwarmJoinToken: (
        deviceId: string,
        role?: SwarmJoinRole
      ) => Promise<SwarmJoinTokenResult>
      joinSwarm: (request: SwarmJoinRequest) => Promise<SwarmJoinResult>
      leaveSwarm: (request: SwarmLeaveRequest) => Promise<SwarmLeaveResult>
      removeSwarmNode: (request: SwarmNodeRemoveRequest) => Promise<SwarmNodeRemoveResult>
      listOverlayNetworks: (deviceId: string) => Promise<OverlayNetworkListResult>
      createOverlayNetwork: (
        request: OverlayNetworkCreateRequest
      ) => Promise<OverlayNetworkCreateResult>
      removeOverlayNetwork: (
        request: OverlayNetworkRemoveRequest
      ) => Promise<OverlayNetworkRemoveResult>
      getWorkloadsOverview: () => Promise<WorkloadsOverviewResult>
      createWorkload: (request: WorkloadCreateRequest) => Promise<WorkloadCreateResult>
      workloadAction: (request: WorkloadActionRequest) => Promise<WorkloadOperationResult>
      onWorkloadUpdated: (
        callback: (event: WorkloadUpdatedEvent) => void
      ) => () => void
      getResourcesOverview: () => Promise<ResourcesOverviewResult>
      createDatabase: (request: ResourceCreateDatabaseRequest) => Promise<ResourceCreateResult>
      createStorage: (request: ResourceCreateStorageRequest) => Promise<ResourceCreateResult>
      resourceAction: (request: ResourceActionRequest) => Promise<ResourceOperationResult>
      runDatabaseSql: (request: PostgresSqlRequest) => Promise<PostgresSqlResult>
      listDatabaseBackups: (resourceId: string) => Promise<DatabaseBackupListResult>
      createDatabaseBackup: (
        request: DatabaseBackupRequest
      ) => Promise<DatabaseBackupOperationResult>
      verifyDatabaseBackup: (
        request: DatabaseBackupVerifyRequest
      ) => Promise<DatabaseBackupOperationResult>
      restoreDatabaseBackup: (
        request: DatabaseBackupRestoreRequest
      ) => Promise<DatabaseBackupOperationResult>
      deleteDatabaseBackup: (
        request: DatabaseBackupDeleteRequest
      ) => Promise<DatabaseBackupOperationResult>
      restoreDatabaseBackupToDevice: (
        request: DatabaseBackupTransferRequest
      ) => Promise<DatabaseBackupTransferResult>
      listDatabaseTables: (request: DatabaseTablesRequest) => Promise<DatabaseTablesResult>
      previewDatabaseTable: (
        request: DatabaseTablePreviewRequest
      ) => Promise<DatabaseTablePreviewResult>
      listDatabaseRoles: (resourceId: string) => Promise<DatabaseRolesResult>
      createDatabaseRole: (
        request: DatabaseRoleCreateRequest
      ) => Promise<DatabaseRoleOperationResult>
      updateDatabaseRole: (
        request: DatabaseRoleUpdateRequest
      ) => Promise<DatabaseRoleOperationResult>
      deleteDatabaseRole: (
        request: DatabaseRoleDeleteRequest
      ) => Promise<DatabaseRoleOperationResult>
      listS3Buckets: (resourceId: string) => Promise<S3ListBucketsResult>
      createS3Bucket: (request: S3CreateBucketRequest) => Promise<S3OperationResult>
      deleteS3Bucket: (request: S3DeleteBucketRequest) => Promise<S3OperationResult>
      listS3Objects: (request: S3ListObjectsRequest) => Promise<S3ListObjectsResult>
      headS3Object: (request: S3HeadObjectRequest) => Promise<S3HeadObjectResult>
      startS3Upload: (request: S3UploadStartRequest) => Promise<S3UploadStartResult>
      writeS3UploadChunk: (request: S3UploadChunkRequest) => Promise<S3UploadChunkResult>
      finishS3Upload: (request: S3UploadFinishRequest) => Promise<S3OperationResult>
      cancelS3Upload: (request: S3UploadCancelRequest) => Promise<S3OperationResult>
      startS3Download: (request: S3DownloadStartRequest) => Promise<S3DownloadStartResult>
      cancelS3Download: (request: S3DownloadCancelRequest) => Promise<S3OperationResult>
      onS3DownloadProgress: (callback: (event: S3DownloadProgressEvent) => void) => () => void
      putS3Object: (request: S3PutObjectRequest) => Promise<S3OperationResult>
      getS3Object: (request: S3GetObjectRequest) => Promise<S3GetObjectResult>
      saveS3Object: (request: S3GetObjectRequest) => Promise<S3SaveObjectResult>
      deleteS3Object: (request: S3DeleteObjectRequest) => Promise<S3OperationResult>
      getPoliciesOverview: () => Promise<PoliciesOverviewResult>
      createPolicy: (request: CreatePolicyRequest) => Promise<PolicyOperationResult>
      updatePolicy: (request: UpdatePolicyRequest) => Promise<PolicyOperationResult>
      deletePolicy: (id: string) => Promise<PolicyOperationResult>
      translatePolicy: (request: PolicyTranslationRequest) => Promise<PolicyTranslationResult>
      getAiConfig: () => Promise<AiConfigResult>
      saveAiConfig: (request: AiSaveConfigRequest) => Promise<AiConfigResult>
      listAiModels: (endpoint?: string) => Promise<AiModelListResult>
      testAiConnection: (request?: AiTestRequest) => Promise<AiTestResult>
      diagnoseWorkloadService: (
        request: WorkloadDiagnosisRequest
      ) => Promise<WorkloadDiagnosisResult>
      listActivity: (limit?: number) => Promise<ActivityListResult>
    }
  }
}

export {}
