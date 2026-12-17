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
    }
  }
}

export {}
