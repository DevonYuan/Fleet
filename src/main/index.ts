import { app, BrowserWindow, ipcMain, shell, type WebContents } from 'electron'
import { join } from 'node:path'
import type { ActivityListResult, AiConfigResult, AiModelListResult, AiSaveConfigRequest, AiTestRequest, AiTestResult, AppInfo, ComposeProject, ComposeProjectDeployRequest, ContainerActionRequest, ContainerConfig, ContainerInspectResult, ContainerListResult, ContainerLogsResult, ContainerPortPublishRequest, ContainerPortPublishResult, ContainerStats, CreatePolicyRequest, DatabaseBackupDeleteRequest, DatabaseBackupListResult, DatabaseBackupOperationResult, DatabaseBackupRequest, DatabaseBackupRestoreRequest, DatabaseBackupTransferRequest, DatabaseBackupTransferResult, DatabaseBackupVerifyRequest, DatabaseRoleCreateRequest, DatabaseRoleDeleteRequest, DatabaseRoleOperationResult, DatabaseRoleUpdateRequest, DatabaseRolesResult, DatabaseTablePreviewRequest, DatabaseTablePreviewResult, DatabaseTablesRequest, DatabaseTablesResult, DeviceConnectionStatus, DeviceExecRequest, DeviceSnapshot, DockerEnvironment, DockerOperationResult, ImageTransferResult, LocalDeviceInfo, LocalDockerImageListResult, LocalTunnelInfo, OverlayNetworkCreateRequest, OverlayNetworkCreateResult, OverlayNetworkListResult, OverlayNetworkRemoveRequest, OverlayNetworkRemoveResult, PairedDevice, PairedDeviceRemovalResult, PoliciesOverviewResult, PolicyOperationResult, PolicyTranslationRequest, PolicyTranslationResult, PostgresSqlRequest, PostgresSqlResult, ProjectActionRequest, ProjectDeployResult, ProjectLogsResult, ProjectOperationResult, ProjectStatusResult, ResourceActionRequest, ResourceCreateDatabaseRequest, ResourceCreateResult, ResourceCreateStorageRequest, ResourceOperationResult, ResourcesOverviewResult, S3CreateBucketRequest, S3DeleteBucketRequest, S3DeleteObjectRequest, S3DownloadCancelRequest, S3DownloadProgressEvent, S3DownloadStartRequest, S3DownloadStartResult, S3GetObjectRequest, S3GetObjectResult, S3HeadObjectRequest, S3HeadObjectResult, S3ListBucketsResult, S3ListObjectsRequest, S3ListObjectsResult, S3OperationResult, S3PutObjectRequest, S3SaveObjectResult, S3UploadCancelRequest, S3UploadChunkRequest, S3UploadChunkResult, S3UploadFinishRequest, S3UploadStartRequest, S3UploadStartResult, SshConnectionOptions, SshDiscoveryResult, SshExecResult, SshPairProgress, SshPairRequest, SshPairResult, SshServerStatus, SshServerToggleResult, SshStatus, SshTestResult, SwarmInfo, SwarmInitRequest, SwarmInitResult, SwarmJoinRequest, SwarmJoinResult, SwarmJoinRole, SwarmJoinTokenResult, SwarmLeaveRequest, SwarmLeaveResult, SwarmNodeRemoveRequest, SwarmNodeRemoveResult, TunnelCloseResult, TunnelOpenResult, UpdatePolicyRequest, WorkloadActionRequest, WorkloadCreateRequest, WorkloadCreateResult, WorkloadDiagnosisRequest, WorkloadDiagnosisResult, WorkloadOperationResult, WorkloadUpdatedEvent, WorkloadsOverviewResult } from '../shared/types'
import { listActivity } from './activity'
import {
  diagnoseWorkloadService,
  getAiConfigView,
  listAiModels,
  saveAiConfig,
  testAiConnection,
  translatePolicyWithAi
} from './ai'
import { getLocalDeviceInfo } from './local-device'
import { pairSshDevice, resolveSshHost } from './device-discovery'
import {
  connectDevice,
  disconnectDevice,
  execOnDeviceRequest,
  getDeviceSnapshots,
  getDeviceStatuses,
  onDeviceStatusChange,
  onDeviceUpdated,
  reconnectDevice,
  startDeviceConnections,
  stopDeviceConnections
} from './device-connections'
import {
  checkDockerEnvironment,
  createContainer,
  getContainerLogs,
  getContainerStats,
  getDockerEnvironment,
  getDockerEnvironments,
  inspectContainer,
  listContainers,
  markDockerOffline,
  onDockerEnvironmentChange,
  performContainerAction,
  publishContainerPort
} from './docker'
import { listLocalDockerImages, transferImageToDevice } from './local-images'
import { deletePairedDevice, getPairedDeviceById, listPairedDevices } from './paired-devices'
import {
  composeProjectAction,
  deployComposeProject,
  getComposeProjectLogs,
  getComposeProjectStatus,
  listComposeProjects,
  removeComposeProject
} from './projects'
import {
  createWorkload,
  getWorkloadsOverview,
  onWorkloadChange,
  performWorkloadAction,
  reconcileAllWorkloads,
  startWorkloadReconciler
} from './orchestrator'
import {
  createPolicy,
  deletePolicy,
  getPoliciesOverview,
  updatePolicy
} from './policies'
import {
  cancelS3Download,
  cancelS3Upload,
  createDatabaseBackup,
  createDatabaseResource,
  createDatabaseRole,
  createS3Bucket,
  createStorageResource,
  deleteDatabaseBackup,
  deleteDatabaseRole,
  deleteS3Bucket,
  deleteS3Object,
  finishS3Upload,
  getResourcesOverview,
  getS3Object,
  headS3Object,
  listDatabaseBackups,
  listDatabaseRoles,
  listDatabaseTables,
  listS3Buckets,
  listS3Objects,
  performResourceAction,
  previewDatabaseTable,
  putS3Object,
  restoreDatabaseBackup,
  restoreDatabaseBackupToDevice,
  runPostgresSql,
  saveS3Object,
  startS3Download,
  startS3Upload,
  updateDatabaseRole,
  verifyDatabaseBackup,
  writeS3UploadChunk
} from './resources'
import { execOverSsh, getSshStatus, testSshConnection } from './ssh'
import { revokeSshConnections } from './ssh-connections'
import { getSshServerStatus, setSshServerEnabled, watchSshServerStatus } from './ssh-server'
import {
  createOverlayNetwork,
  getSwarmInfo,
  getSwarmJoinToken,
  initSwarm,
  joinSwarm,
  leaveSwarm,
  listOverlayNetworks,
  removeOverlayNetwork,
  removeSwarmNode
} from './swarm'
import {
  closeAllTunnels,
  closeDeviceTunnels,
  closeTunnel,
  listTunnels,
  openTunnel
} from './ssh-tunnels'

function sendPairProgress(sender: WebContents, progress: SshPairProgress): void {
  if (!sender.isDestroyed()) {
    sender.send('ssh:pair-progress', progress)
  }
}

function broadcast(channel: string, payload: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.webContents.send(channel, payload)
    }
  }
}

function createWindow(): void {
  const mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: 'Fleet',
    backgroundColor: '#ffffff',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 18, y: 18 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  const rendererUrl = process.env['ELECTRON_RENDERER_URL']
  if (!app.isPackaged && rendererUrl) {
    void mainWindow.loadURL(rendererUrl)
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function registerIpcHandlers(): void {
  ipcMain.handle('app:get-info', (): AppInfo => {
    return {
      name: app.getName(),
      version: app.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch
    }
  })

  ipcMain.handle('system:get-local-device', (): LocalDeviceInfo => getLocalDeviceInfo())
  ipcMain.handle('ssh:get-status', (): SshStatus => getSshStatus())
  ipcMain.handle('ssh:server-status', (): Promise<SshServerStatus> => getSshServerStatus())
  ipcMain.handle(
    'ssh:server-set-enabled',
    (_event, enabled: boolean): Promise<SshServerToggleResult> => setSshServerEnabled(enabled)
  )
  ipcMain.handle(
    'ssh:test-connection',
    (_event, options: SshConnectionOptions): Promise<SshTestResult> => testSshConnection(options)
  )
  ipcMain.handle(
    'ssh:exec',
    (_event, options: SshConnectionOptions, command: string): Promise<SshExecResult> =>
      execOverSsh(options, command)
  )
  ipcMain.handle(
    'ssh:resolve-host',
    (event, hostname: string): Promise<SshDiscoveryResult> =>
      resolveSshHost(hostname, (progress) => sendPairProgress(event.sender, progress))
  )
  ipcMain.handle(
    'ssh:pair-device',
    async (event, request: SshPairRequest): Promise<SshPairResult> => {
      const result = await pairSshDevice(request, (progress) =>
        sendPairProgress(event.sender, progress)
      )
      if (result.status === 'paired') {
        void connectDevice(result.device.id)
      }
      return result
    }
  )
  ipcMain.handle('ssh:paired-devices', (): Promise<PairedDevice[]> => listPairedDevices())
  ipcMain.handle('devices:snapshots', (): Promise<DeviceSnapshot[]> => getDeviceSnapshots())
  ipcMain.handle('devices:statuses', (): DeviceConnectionStatus[] => getDeviceStatuses())
  ipcMain.handle(
    'devices:reconnect',
    (_event, deviceId: string): Promise<DeviceConnectionStatus> => reconnectDevice(deviceId)
  )
  ipcMain.handle(
    'devices:exec',
    (_event, request: DeviceExecRequest): Promise<SshExecResult> => execOnDeviceRequest(request)
  )
  ipcMain.handle('docker:environments', (): DockerEnvironment[] => getDockerEnvironments())
  ipcMain.handle(
    'docker:environment',
    (_event, deviceId: string): DockerEnvironment => getDockerEnvironment(deviceId)
  )
  ipcMain.handle(
    'docker:check',
    (_event, deviceId: string): Promise<DockerEnvironment> =>
      checkDockerEnvironment(deviceId, true)
  )
  ipcMain.handle(
    'docker:list-containers',
    (_event, deviceId: string): Promise<ContainerListResult> => listContainers(deviceId)
  )
  ipcMain.handle(
    'docker:create-container',
    (_event, deviceId: string, config: ContainerConfig): Promise<DockerOperationResult> =>
      createContainer(deviceId, config)
  )
  ipcMain.handle(
    'docker:container-action',
    (_event, request: ContainerActionRequest): Promise<DockerOperationResult> =>
      performContainerAction(request)
  )
  ipcMain.handle(
    'docker:publish-port',
    (_event, request: ContainerPortPublishRequest): Promise<ContainerPortPublishResult> =>
      publishContainerPort(request)
  )
  ipcMain.handle(
    'images:list-local',
    (): Promise<LocalDockerImageListResult> => listLocalDockerImages()
  )
  ipcMain.handle(
    'images:transfer-to-device',
    (_event, deviceId: string, image: string): Promise<ImageTransferResult> =>
      transferImageToDevice(deviceId, image, (progress) => {
        broadcast('images:transfer-progress', progress)
      })
  )
  ipcMain.handle(
    'docker:logs',
    (_event, deviceId: string, containerId: string, tail?: number): Promise<ContainerLogsResult> =>
      getContainerLogs(deviceId, containerId, tail)
  )
  ipcMain.handle(
    'docker:inspect',
    (_event, deviceId: string, containerId: string): Promise<ContainerInspectResult> =>
      inspectContainer(deviceId, containerId)
  )
  ipcMain.handle(
    'docker:stats',
    (_event, deviceId: string, containerId: string): Promise<ContainerStats> =>
      getContainerStats(deviceId, containerId)
  )
  ipcMain.handle('projects:list', (): Promise<ComposeProject[]> => listComposeProjects())
  ipcMain.handle(
    'projects:deploy',
    (_event, request: ComposeProjectDeployRequest): Promise<ProjectDeployResult> =>
      deployComposeProject(request)
  )
  ipcMain.handle(
    'projects:status',
    (_event, projectId: string): Promise<ProjectStatusResult> =>
      getComposeProjectStatus(projectId)
  )
  ipcMain.handle(
    'projects:action',
    (_event, request: ProjectActionRequest): Promise<ProjectOperationResult> =>
      composeProjectAction(request)
  )
  ipcMain.handle(
    'projects:logs',
    (_event, projectId: string, tail?: number): Promise<ProjectLogsResult> =>
      getComposeProjectLogs(projectId, tail)
  )
  ipcMain.handle(
    'projects:remove',
    (_event, projectId: string): Promise<ProjectOperationResult> =>
      removeComposeProject(projectId)
  )
  ipcMain.handle(
    'swarm:info',
    (_event, deviceId: string): Promise<SwarmInfo> => getSwarmInfo(deviceId)
  )
  ipcMain.handle(
    'swarm:init',
    (_event, request: SwarmInitRequest): Promise<SwarmInitResult> => initSwarm(request)
  )
  ipcMain.handle(
    'swarm:join-token',
    (_event, deviceId: string, role?: SwarmJoinRole): Promise<SwarmJoinTokenResult> =>
      getSwarmJoinToken(deviceId, role ?? 'worker')
  )
  ipcMain.handle(
    'swarm:join',
    (_event, request: SwarmJoinRequest): Promise<SwarmJoinResult> => joinSwarm(request)
  )
  ipcMain.handle(
    'swarm:leave',
    (_event, request: SwarmLeaveRequest): Promise<SwarmLeaveResult> => leaveSwarm(request)
  )
  ipcMain.handle(
    'swarm:remove-node',
    (_event, request: SwarmNodeRemoveRequest): Promise<SwarmNodeRemoveResult> =>
      removeSwarmNode(request)
  )
  ipcMain.handle(
    'swarm:list-networks',
    (_event, deviceId: string): Promise<OverlayNetworkListResult> =>
      listOverlayNetworks(deviceId)
  )
  ipcMain.handle(
    'swarm:create-network',
    (_event, request: OverlayNetworkCreateRequest): Promise<OverlayNetworkCreateResult> =>
      createOverlayNetwork(request)
  )
  ipcMain.handle(
    'swarm:remove-network',
    (_event, request: OverlayNetworkRemoveRequest): Promise<OverlayNetworkRemoveResult> =>
      removeOverlayNetwork(request)
  )
  ipcMain.handle(
    'workloads:overview',
    (): Promise<WorkloadsOverviewResult> => getWorkloadsOverview()
  )
  ipcMain.handle(
    'workloads:create',
    (_event, request: WorkloadCreateRequest): Promise<WorkloadCreateResult> =>
      createWorkload(request)
  )
  ipcMain.handle(
    'workloads:action',
    (_event, request: WorkloadActionRequest): Promise<WorkloadOperationResult> =>
      performWorkloadAction(request)
  )
  ipcMain.handle(
    'policies:overview',
    (): Promise<PoliciesOverviewResult> => getPoliciesOverview()
  )
  ipcMain.handle(
    'policies:create',
    (_event, request: CreatePolicyRequest): Promise<PolicyOperationResult> => createPolicy(request)
  )
  ipcMain.handle(
    'policies:update',
    (_event, request: UpdatePolicyRequest): Promise<PolicyOperationResult> => updatePolicy(request)
  )
  ipcMain.handle(
    'policies:delete',
    (_event, id: string): Promise<PolicyOperationResult> => deletePolicy(id)
  )
  ipcMain.handle(
    'policies:translate',
    (_event, request: PolicyTranslationRequest): Promise<PolicyTranslationResult> =>
      translatePolicyWithAi(request)
  )
  ipcMain.handle('ai:get-config', (): Promise<AiConfigResult> => getAiConfigView())
  ipcMain.handle(
    'ai:save-config',
    (_event, request: AiSaveConfigRequest): Promise<AiConfigResult> => saveAiConfig(request)
  )
  ipcMain.handle(
    'ai:list-models',
    (_event, endpoint?: string): Promise<AiModelListResult> => listAiModels(endpoint)
  )
  ipcMain.handle(
    'ai:test',
    (_event, request?: AiTestRequest): Promise<AiTestResult> => testAiConnection(request)
  )
  ipcMain.handle(
    'ai:diagnose',
    (_event, request: WorkloadDiagnosisRequest): Promise<WorkloadDiagnosisResult> =>
      diagnoseWorkloadService(request)
  )
  ipcMain.handle(
    'activity:list',
    (_event, limit?: number): Promise<ActivityListResult> => listActivity(limit)
  )
  ipcMain.handle(
    'resources:overview',
    (): Promise<ResourcesOverviewResult> => getResourcesOverview()
  )
  ipcMain.handle(
    'resources:create-database',
    (_event, request: ResourceCreateDatabaseRequest): Promise<ResourceCreateResult> =>
      createDatabaseResource(request)
  )
  ipcMain.handle(
    'resources:create-storage',
    (_event, request: ResourceCreateStorageRequest): Promise<ResourceCreateResult> =>
      createStorageResource(request)
  )
  ipcMain.handle(
    'resources:action',
    (_event, request: ResourceActionRequest): Promise<ResourceOperationResult> =>
      performResourceAction(request)
  )
  ipcMain.handle(
    'resources:sql',
    (_event, request: PostgresSqlRequest): Promise<PostgresSqlResult> => runPostgresSql(request)
  )
  ipcMain.handle(
    'resources:list-backups',
    (_event, resourceId: string): Promise<DatabaseBackupListResult> =>
      listDatabaseBackups(resourceId)
  )
  ipcMain.handle(
    'resources:create-backup',
    (_event, request: DatabaseBackupRequest): Promise<DatabaseBackupOperationResult> =>
      createDatabaseBackup(request)
  )
  ipcMain.handle(
    'resources:verify-backup',
    (_event, request: DatabaseBackupVerifyRequest): Promise<DatabaseBackupOperationResult> =>
      verifyDatabaseBackup(request)
  )
  ipcMain.handle(
    'resources:restore-backup',
    (_event, request: DatabaseBackupRestoreRequest): Promise<DatabaseBackupOperationResult> =>
      restoreDatabaseBackup(request)
  )
  ipcMain.handle(
    'resources:delete-backup',
    (_event, request: DatabaseBackupDeleteRequest): Promise<DatabaseBackupOperationResult> =>
      deleteDatabaseBackup(request)
  )
  ipcMain.handle(
    'resources:restore-backup-to-device',
    (_event, request: DatabaseBackupTransferRequest): Promise<DatabaseBackupTransferResult> =>
      restoreDatabaseBackupToDevice(request)
  )
  ipcMain.handle(
    'resources:list-tables',
    (_event, request: DatabaseTablesRequest): Promise<DatabaseTablesResult> =>
      listDatabaseTables(request)
  )
  ipcMain.handle(
    'resources:preview-table',
    (_event, request: DatabaseTablePreviewRequest): Promise<DatabaseTablePreviewResult> =>
      previewDatabaseTable(request)
  )
  ipcMain.handle(
    'resources:list-roles',
    (_event, resourceId: string): Promise<DatabaseRolesResult> => listDatabaseRoles(resourceId)
  )
  ipcMain.handle(
    'resources:create-role',
    (_event, request: DatabaseRoleCreateRequest): Promise<DatabaseRoleOperationResult> =>
      createDatabaseRole(request)
  )
  ipcMain.handle(
    'resources:update-role',
    (_event, request: DatabaseRoleUpdateRequest): Promise<DatabaseRoleOperationResult> =>
      updateDatabaseRole(request)
  )
  ipcMain.handle(
    'resources:delete-role',
    (_event, request: DatabaseRoleDeleteRequest): Promise<DatabaseRoleOperationResult> =>
      deleteDatabaseRole(request)
  )
  ipcMain.handle(
    'resources:list-buckets',
    (_event, resourceId: string): Promise<S3ListBucketsResult> => listS3Buckets(resourceId)
  )
  ipcMain.handle(
    'resources:create-bucket',
    (_event, request: S3CreateBucketRequest): Promise<S3OperationResult> => createS3Bucket(request)
  )
  ipcMain.handle(
    'resources:delete-bucket',
    (_event, request: S3DeleteBucketRequest): Promise<S3OperationResult> => deleteS3Bucket(request)
  )
  ipcMain.handle(
    'resources:list-objects',
    (_event, request: S3ListObjectsRequest): Promise<S3ListObjectsResult> =>
      listS3Objects(request)
  )
  ipcMain.handle(
    'resources:head-object',
    (_event, request: S3HeadObjectRequest): Promise<S3HeadObjectResult> =>
      headS3Object(request)
  )
  ipcMain.handle(
    'resources:start-upload',
    (_event, request: S3UploadStartRequest): Promise<S3UploadStartResult> =>
      startS3Upload(request)
  )
  ipcMain.handle(
    'resources:upload-chunk',
    (_event, request: S3UploadChunkRequest): Promise<S3UploadChunkResult> =>
      writeS3UploadChunk(request)
  )
  ipcMain.handle(
    'resources:finish-upload',
    (_event, request: S3UploadFinishRequest): Promise<S3OperationResult> =>
      finishS3Upload(request)
  )
  ipcMain.handle(
    'resources:cancel-upload',
    (_event, request: S3UploadCancelRequest): Promise<S3OperationResult> =>
      cancelS3Upload(request)
  )
  ipcMain.handle(
    'resources:start-download',
    (event, request: S3DownloadStartRequest): Promise<S3DownloadStartResult> =>
      startS3Download(request, (progress: S3DownloadProgressEvent) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send('resources:s3-download-progress', progress)
        }
      })
  )
  ipcMain.handle(
    'resources:cancel-download',
    (_event, request: S3DownloadCancelRequest): Promise<S3OperationResult> =>
      cancelS3Download(request)
  )
  ipcMain.handle(
    'resources:put-object',
    (_event, request: S3PutObjectRequest): Promise<S3OperationResult> => putS3Object(request)
  )
  ipcMain.handle(
    'resources:get-object',
    (_event, request: S3GetObjectRequest): Promise<S3GetObjectResult> => getS3Object(request)
  )
  ipcMain.handle(
    'resources:save-object',
    (_event, request: S3GetObjectRequest): Promise<S3SaveObjectResult> => saveS3Object(request)
  )
  ipcMain.handle(
    'resources:delete-object',
    (_event, request: S3DeleteObjectRequest): Promise<S3OperationResult> =>
      deleteS3Object(request)
  )
  ipcMain.handle(
    'tunnels:open',
    (
      _event,
      deviceId: string,
      remotePort: number,
      remoteHost?: string,
      localPort?: number
    ): Promise<TunnelOpenResult> => openTunnel(deviceId, remotePort, remoteHost, localPort)
  )
  ipcMain.handle(
    'tunnels:close',
    (_event, tunnelId: string): TunnelCloseResult => closeTunnel(tunnelId)
  )
  ipcMain.handle('tunnels:list', (): LocalTunnelInfo[] => listTunnels())
  ipcMain.handle(
    'ssh:remove-paired-device',
    async (_event, id: string): Promise<PairedDeviceRemovalResult> => {
      try {
        const device = await getPairedDeviceById(id)
        if (!device) {
          return { ok: false, revokedConnections: 0, error: 'The device is no longer paired.' }
        }

        // Stop reconnecting first, then revoke any other active SSH session before
        // forgetting the device and its credentials.
        disconnectDevice(device.id)
        const revokedConnections = revokeSshConnections({
          deviceId: device.id,
          host: device.address,
          port: device.port
        })
        const removed = await deletePairedDevice(id)
        if (!removed) {
          return {
            ok: false,
            revokedConnections,
            error: 'The device is no longer paired.'
          }
        }
        return { ok: true, revokedConnections }
      } catch (error) {
        return {
          ok: false,
          revokedConnections: 0,
          error: error instanceof Error ? error.message : 'Unable to remove the device.'
        }
      }
    }
  )
}

let stopSshWatch: (() => void) | null = null
let stopDeviceListeners: (() => void) | null = null
let stopWorkloadReconciler: (() => void) | null = null

app.whenReady().then(() => {
  registerIpcHandlers()
  createWindow()

  stopSshWatch = watchSshServerStatus((status) => {
    broadcast('ssh:server-status-changed', status)
  })

  const stopStatusListener = onDeviceStatusChange((status) => {
    broadcast('devices:status-changed', status)
    if (status.state === 'connected') {
      void checkDockerEnvironment(status.deviceId, true)
        .then(() => reconcileAllWorkloads())
        .catch(() => undefined)
      // Refresh managed resource state and restore enabled local tunnels.
      void getResourcesOverview().catch(() => undefined)
    } else {
      closeDeviceTunnels(status.deviceId)
      if (status.state !== 'connecting') {
        markDockerOffline(status.deviceId)
        void reconcileAllWorkloads()
      }
    }
  })
  const stopUpdatedListener = onDeviceUpdated((device) => {
    broadcast('devices:updated', device)
  })
  const stopDockerListener = onDockerEnvironmentChange((environment) => {
    broadcast('docker:environment-changed', environment)
  })
  const stopWorkloadListener = onWorkloadChange((event: WorkloadUpdatedEvent) => {
    broadcast('workloads:updated', event)
  })
  stopDeviceListeners = () => {
    stopStatusListener()
    stopUpdatedListener()
    stopDockerListener()
    stopWorkloadListener()
  }

  stopWorkloadReconciler = startWorkloadReconciler()

  // Reconnect to previously paired devices without requiring manual pairing.
  void startDeviceConnections()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
})

app.on('before-quit', () => {
  stopWorkloadReconciler?.()
  stopWorkloadReconciler = null
  stopSshWatch?.()
  stopSshWatch = null
  stopDeviceListeners?.()
  stopDeviceListeners = null
  closeAllTunnels()
  stopDeviceConnections()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
