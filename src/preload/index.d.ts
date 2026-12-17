import type {
  AppInfo,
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
      removePairedDevice: (id: string) => Promise<PairedDeviceRemovalResult>
      onSshPairProgress: (callback: (progress: SshPairProgress) => void) => () => void
    }
  }
}

export {}
