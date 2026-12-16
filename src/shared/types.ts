export interface AppInfo {
  name: string
  version: string
  electron: string
  chrome: string
  node: string
  platform: string
  arch: string
}

export interface LocalDeviceInfo {
  name: string
  hostname: string
  os: string
  platform: string
  arch: string
  cores: number
  totalMemGb: number
  freeMemGb: number
  freeDiskGb: number
}

export interface SshStatus {
  enabled: boolean
  transport: string
  detail?: string
}

export interface SshServerStatus {
  enabled: boolean
  platform: string
  supported: boolean
}

export interface SshServerToggleResult {
  ok: boolean
  enabled: boolean
  error?: string
}

export interface SshConnectionOptions {
  host: string
  port?: number
  username: string
  password?: string
  privateKey?: string
  passphrase?: string
  timeoutMs?: number
}

export interface SshTestResult {
  ok: boolean
  error?: string
}

export interface SshExecResult extends SshTestResult {
  stdout?: string
  stderr?: string
  code?: number | null
}
