import type {
  AppInfo,
  LocalDeviceInfo,
  SshConnectionOptions,
  SshExecResult,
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
    }
  }
}

export {}
