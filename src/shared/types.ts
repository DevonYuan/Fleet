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
  timedOut?: boolean
  durationMs?: number
}

export interface RemoteSystemInfo {
  hostname?: string
  name?: string
  os?: string
  platform?: string
  osVersion?: string
  arch?: string
  cores?: number
  cpuModel?: string
  totalMemGb?: number
  freeMemGb?: number
  totalDiskGb?: number
  freeDiskGb?: number
}

export interface PairedDevice extends RemoteSystemInfo {
  id: string
  name: string
  hostname: string
  address: string
  port: number
  username: string
  fingerprint: string
  keyType?: string
  pairedAt: string
  credentialSaved: boolean
  lastSeenAt?: string
  lastConnectedAt?: string
}

export type DeviceConnectionState =
  | 'connecting'
  | 'connected'
  | 'offline'
  | 'auth-failed'
  | 'error'

export interface DeviceConnectionStatus {
  deviceId: string
  state: DeviceConnectionState
  since: string
  lastConnectedAt?: string
  retryAt?: string
  attempt: number
  error?: string
}

export interface DeviceSnapshot {
  device: PairedDevice
  status: DeviceConnectionStatus
}

export interface DeviceExecOptions {
  timeoutMs?: number
  cwd?: string
}

export interface DeviceExecRequest {
  deviceId: string
  command: string
  options?: DeviceExecOptions
}

export interface DiscoveredSshHost {
  address: string
  hostname?: string
  port: number
}

export type SshDiscoverySource = 'dns' | 'mdns' | 'scan' | 'manual'

export interface SshDiscoveryResult {
  ok: boolean
  status: 'resolved' | 'not-found' | 'error'
  query: string
  address?: string
  hostname?: string
  source?: SshDiscoverySource
  candidates?: DiscoveredSshHost[]
  error?: string
}

export interface SshPairProgress {
  stage: 'resolve' | 'mdns' | 'scan' | 'verify' | 'credentials' | 'save'
  message: string
}

export interface SshPairRequest {
  host: string
  port?: number
  username: string
  password?: string
  privateKey?: string
  passphrase?: string
  acceptedFingerprint?: string
  hostname?: string
}

export type SshPairResult =
  | { status: 'paired'; device: PairedDevice }
  | { status: 'needs-verification'; fingerprint: string; keyType?: string }
  | { status: 'error'; error: string }

export interface PairedDeviceRemovalResult {
  ok: boolean
  revokedConnections: number
  error?: string
}
