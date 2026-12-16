import { contextBridge, ipcRenderer } from 'electron'
import type {
  AppInfo,
  LocalDeviceInfo,
  SshConnectionOptions,
  SshExecResult,
  SshStatus,
  SshTestResult
} from '../shared/types'

const fleet = {
  getAppInfo: (): Promise<AppInfo> => ipcRenderer.invoke('app:get-info'),
  getLocalDevice: (): Promise<LocalDeviceInfo> => ipcRenderer.invoke('system:get-local-device'),
  getSshStatus: (): Promise<SshStatus> => ipcRenderer.invoke('ssh:get-status'),
  testSshConnection: (options: SshConnectionOptions): Promise<SshTestResult> =>
    ipcRenderer.invoke('ssh:test-connection', options),
  execSsh: (options: SshConnectionOptions, command: string): Promise<SshExecResult> =>
    ipcRenderer.invoke('ssh:exec', options, command)
}

contextBridge.exposeInMainWorld('fleet', fleet)
