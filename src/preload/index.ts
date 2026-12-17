import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type {
  AppInfo,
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
  PairedDevice,
  PairedDeviceRemovalResult,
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
  TunnelCloseResult,
  TunnelOpenResult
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
  onSshPairProgress: (callback: (progress: SshPairProgress) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, progress: SshPairProgress): void => {
      callback(progress)
    }
    ipcRenderer.on('ssh:pair-progress', listener)
    return () => ipcRenderer.removeListener('ssh:pair-progress', listener)
  }
}

contextBridge.exposeInMainWorld('fleet', fleet)
