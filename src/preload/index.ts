import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type {
  AppInfo,
  DeviceConnectionStatus,
  DeviceExecOptions,
  DeviceSnapshot,
  LocalDeviceInfo,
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
  SshTestResult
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
