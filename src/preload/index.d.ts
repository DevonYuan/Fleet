import type {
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
  ProjectActionRequest,
  ProjectDeployResult,
  ProjectLogsResult,
  ProjectOperationResult,
  ProjectStatusResult,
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
  WorkloadActionRequest,
  WorkloadCreateRequest,
  WorkloadCreateResult,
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
    }
  }
}

export {}
