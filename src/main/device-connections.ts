import { Client, type ClientChannel, type ConnectConfig } from 'ssh2'
import type {
  DeviceConnectionState,
  DeviceConnectionStatus,
  DeviceExecOptions,
  DeviceExecRequest,
  DeviceSnapshot,
  PairedDevice,
  SshExecResult
} from '../shared/types'
import {
  getPairedCredential,
  getPairedDeviceById,
  listPairedDevices,
  updatePairedDeviceInfo
} from './paired-devices'
import { parseRemoteInfo, REMOTE_INFO_COMMAND } from './remote-info'
import { shellQuote } from './shell'
import { friendlySshError, hostKeyFingerprint } from './ssh'
import { trackSshConnection } from './ssh-connections'

const CONNECT_TIMEOUT_MS = 30_000
const KEEPALIVE_INTERVAL_MS = 10_000
const KEEPALIVE_COUNT_MAX = 8
const INFO_REFRESH_INTERVAL_MS = 30_000
const INFO_REFRESH_TIMEOUT_MS = 15_000
const DEFAULT_EXEC_TIMEOUT_MS = 30_000
const MAX_EXEC_TIMEOUT_MS = 10 * 60 * 1000
const MAX_CAPTURE_BYTES = 1024 * 1024

const RETRY_DELAYS_MS = [1000, 2000, 5000, 10_000, 20_000, 40_000, 60_000]

interface ConnectionRecord {
  deviceId: string
  client: Client | null
  state: DeviceConnectionState
  since: string
  lastConnectedAt?: string
  retryAt?: string
  attempt: number
  error?: string
  connecting: boolean
  stopped: boolean
  refreshing: boolean
  retryTimer: NodeJS.Timeout | null
  refreshTimer: NodeJS.Timeout | null
}

type StatusListener = (status: DeviceConnectionStatus) => void
type DeviceListener = (device: PairedDevice) => void

const records = new Map<string, ConnectionRecord>()
const statusListeners = new Set<StatusListener>()
const deviceListeners = new Set<DeviceListener>()
let started = false

function nowIso(): string {
  return new Date().toISOString()
}

function ensureRecord(deviceId: string): ConnectionRecord {
  let record = records.get(deviceId)
  if (!record) {
    record = {
      deviceId,
      client: null,
      state: 'offline',
      since: nowIso(),
      attempt: 0,
      connecting: false,
      stopped: false,
      refreshing: false,
      retryTimer: null,
      refreshTimer: null
    }
    records.set(deviceId, record)
  }
  return record
}

function statusOf(record: ConnectionRecord): DeviceConnectionStatus {
  return {
    deviceId: record.deviceId,
    state: record.state,
    since: record.since,
    lastConnectedAt: record.lastConnectedAt,
    retryAt: record.retryAt,
    attempt: record.attempt,
    error: record.error
  }
}

function defaultStatus(deviceId: string): DeviceConnectionStatus {
  return {
    deviceId,
    state: 'offline',
    since: nowIso(),
    attempt: 0,
    error: 'Not connected.'
  }
}

function emitStatus(record: ConnectionRecord): void {
  const status = statusOf(record)
  for (const listener of statusListeners) {
    try {
      listener(status)
    } catch {
      // Listener failures must not break connection management.
    }
  }
}

function emitDeviceUpdated(device: PairedDevice | null): void {
  if (!device) return
  for (const listener of deviceListeners) {
    try {
      listener(device)
    } catch {
      // Listener failures must not break connection management.
    }
  }
}

function setStatus(
  record: ConnectionRecord,
  state: DeviceConnectionState,
  extra: { error?: string | null; retryAt?: string | null } = {}
): void {
  const nextError = extra.error === null ? undefined : (extra.error ?? record.error)
  const nextRetryAt = extra.retryAt === null ? undefined : (extra.retryAt ?? record.retryAt)
  if (
    record.state === state &&
    record.error === nextError &&
    record.retryAt === nextRetryAt
  ) {
    return
  }
  if (record.state !== state) {
    record.state = state
    record.since = nowIso()
  }
  record.error = nextError
  record.retryAt = nextRetryAt
  emitStatus(record)
}

export function onDeviceStatusChange(listener: StatusListener): () => void {
  statusListeners.add(listener)
  return () => statusListeners.delete(listener)
}

export function onDeviceUpdated(listener: DeviceListener): () => void {
  deviceListeners.add(listener)
  return () => deviceListeners.delete(listener)
}

function clearRetryTimer(record: ConnectionRecord): void {
  if (record.retryTimer) {
    clearTimeout(record.retryTimer)
    record.retryTimer = null
  }
}

function stopRefreshLoop(record: ConnectionRecord): void {
  if (record.refreshTimer) {
    clearInterval(record.refreshTimer)
    record.refreshTimer = null
  }
}

function isAuthFailure(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return /all configured authentication methods failed|authentication failed|no supported authentication|cannot parse private ?key|private ?key.*(passphrase|invalid|parse)|bad passphrase|encrypted private key/i.test(
    message
  )
}

function isHostKeyFailure(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return /host denied \(verification failed\)|host key|verification failed|host identity/i.test(
    message
  )
}

function scheduleRetry(record: ConnectionRecord, message: string): void {
  if (record.stopped) return
  clearRetryTimer(record)
  const delay =
    RETRY_DELAYS_MS[Math.min(Math.max(record.attempt - 1, 0), RETRY_DELAYS_MS.length - 1)]
  const retryAt = new Date(Date.now() + delay).toISOString()
  setStatus(record, 'offline', { error: message, retryAt })
  record.retryTimer = setTimeout(() => {
    record.retryTimer = null
    if (record.stopped) return
    void connectDevice(record.deviceId)
  }, delay)
}

function normalizeTimeout(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_EXEC_TIMEOUT_MS
  }
  return Math.min(Math.round(value), MAX_EXEC_TIMEOUT_MS)
}

function execOnClient(
  client: Client,
  command: string,
  options: DeviceExecOptions = {}
): Promise<SshExecResult> {
  const timeoutMs = normalizeTimeout(options.timeoutMs)
  const startedAt = Date.now()
  const cwd = options.cwd?.trim()
  const remoteCommand = cwd ? `cd ${shellQuote(cwd)} && ${command}` : command

  return new Promise((resolve) => {
    let settled = false
    let stdout = ''
    let stderr = ''
    let exitCode: number | null = null
    let channel: ClientChannel | null = null
    let timer: NodeJS.Timeout | null = null

    const finish = (result: SshExecResult): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      client.removeListener('close', onClientClose)
      client.removeListener('error', onClientError)
      resolve({
        ...result,
        stdout: result.stdout ?? stdout,
        stderr: result.stderr ?? stderr,
        code: result.code !== undefined ? result.code : exitCode,
        durationMs: Date.now() - startedAt
      })
    }

    const onClientClose = (): void => {
      finish({
        ok: false,
        error: 'The SSH connection closed before the command finished.',
        timedOut: false
      })
    }

    const onClientError = (error: Error): void => {
      finish({ ok: false, error: friendlySshError(error), timedOut: false })
    }

    client.once('close', onClientClose)
    client.once('error', onClientError)

    try {
      client.exec(remoteCommand, (error, stream) => {
        if (error) {
          finish({ ok: false, error: friendlySshError(error) })
          return
        }
        if (settled) {
          stream.close()
          return
        }
        channel = stream

        stream.on('data', (chunk: Buffer) => {
          if (stdout.length < MAX_CAPTURE_BYTES) {
            stdout += chunk.toString('utf8')
          }
        })
        stream.stderr.on('data', (chunk: Buffer) => {
          if (stderr.length < MAX_CAPTURE_BYTES) {
            stderr += chunk.toString('utf8')
          }
        })
        stream.on('exit', (code: number | null) => {
          exitCode = code
        })
        stream.on('close', (code?: number | null) => {
          if (typeof code === 'number' || code === null) {
            if (exitCode === null) exitCode = code ?? null
          }
          finish({ ok: exitCode === 0, code: exitCode })
        })
        stream.on('error', (streamError: Error) => {
          finish({ ok: false, error: friendlySshError(streamError) })
        })
      })
    } catch (error) {
      finish({
        ok: false,
        error: error instanceof Error ? error.message : 'Unable to start the command.'
      })
      return
    }

    timer = setTimeout(() => {
      try {
        channel?.signal('TERM')
      } catch {
        // The channel may already be closed.
      }
      try {
        channel?.close()
      } catch {
        // The channel may already be closed.
      }
      finish({
        ok: false,
        error: `The command timed out after ${Math.round(timeoutMs / 1000)}s.`,
        timedOut: true,
        code: null
      })
    }, timeoutMs)
  })
}

async function refreshDeviceInfo(record: ConnectionRecord): Promise<void> {
  if (record.stopped || record.refreshing) return
  const client = record.client
  if (!client || record.state !== 'connected') return

  record.refreshing = true
  try {
    const result = await execOnClient(client, REMOTE_INFO_COMMAND, {
      timeoutMs: INFO_REFRESH_TIMEOUT_MS
    })
    if (record.stopped || record.client !== client) return
    if (!result.ok || result.code !== 0) return

    const info = parseRemoteInfo(result.stdout)
    const now = nowIso()
    const updated = await updatePairedDeviceInfo(record.deviceId, info, {
      lastSeenAt: now,
      lastConnectedAt: record.lastConnectedAt
    })
    emitDeviceUpdated(updated)
  } catch {
    // Info refresh is best effort; the connection itself remains usable.
  } finally {
    record.refreshing = false
  }
}

function startRefreshLoop(record: ConnectionRecord): void {
  stopRefreshLoop(record)
  record.refreshTimer = setInterval(() => {
    void refreshDeviceInfo(record)
  }, INFO_REFRESH_INTERVAL_MS)
}

function handleConnectionFailure(
  record: ConnectionRecord,
  client: Client,
  error: unknown,
  wasReady: boolean
): void {
  if (record.client !== client) return
  record.client = null
  record.connecting = false
  stopRefreshLoop(record)

  if (record.stopped) return

  const message = error ? friendlySshError(error) : 'The connection closed unexpectedly.'

  if (!wasReady && isHostKeyFailure(error)) {
    clearRetryTimer(record)
    setStatus(record, 'error', {
      error:
        'The remote host key changed since this device was paired. Reconnect manually after verifying the device.',
      retryAt: null
    })
    return
  }

  if (!wasReady && isAuthFailure(error)) {
    clearRetryTimer(record)
    setStatus(record, 'auth-failed', {
      error: `${message} Update the credentials by removing and re-pairing this device.`,
      retryAt: null
    })
    return
  }

  record.attempt += 1
  scheduleRetry(record, message)
}

/**
 * Opens (or keeps) a persistent SSH session to a paired device. On failure the
 * device is marked offline and a reconnect is scheduled with exponential
 * backoff. Authentication and host-key failures require manual intervention.
 */
export async function connectDevice(deviceId: string): Promise<DeviceConnectionStatus> {
  const record = ensureRecord(deviceId)
  if (record.state === 'connected' && record.client) return statusOf(record)
  if (record.connecting) return statusOf(record)

  record.stopped = false
  clearRetryTimer(record)
  record.retryAt = undefined

  const device = await getPairedDeviceById(deviceId)
  if (!device) {
    record.stopped = true
    records.delete(deviceId)
    return statusOf(record)
  }

  const credential = await getPairedCredential(deviceId)
  if (!credential) {
    record.connecting = false
    setStatus(record, 'auth-failed', {
      error: 'No saved credentials are available. Remove and re-pair this device to reconnect.',
      retryAt: null
    })
    return statusOf(record)
  }

  record.connecting = true
  setStatus(record, 'connecting', { error: null, retryAt: null })

  const client = new Client()
  client.setMaxListeners(64)
  record.client = client
  let ready = false

  const untrack = trackSshConnection(client, {
    host: device.address,
    port: device.port,
    deviceId: device.id
  })

  const config: ConnectConfig = {
    host: device.address,
    port: device.port,
    username: device.username,
    readyTimeout: CONNECT_TIMEOUT_MS,
    keepaliveInterval: KEEPALIVE_INTERVAL_MS,
    keepaliveCountMax: KEEPALIVE_COUNT_MAX,
    hostVerifier: (key: Buffer) => hostKeyFingerprint(key) === device.fingerprint
  }
  if (credential.password) config.password = credential.password
  if (credential.privateKey) config.privateKey = credential.privateKey
  if (credential.passphrase) config.passphrase = credential.passphrase

  client.on('ready', () => {
    if (record.stopped || record.client !== client) {
      untrack()
      client.end()
      return
    }
    ready = true
    record.connecting = false
    record.attempt = 0
    const connectedAt = nowIso()
    record.lastConnectedAt = connectedAt
    setStatus(record, 'connected', { error: null, retryAt: null })

    void updatePairedDeviceInfo(
      device.id,
      {},
      { lastSeenAt: connectedAt, lastConnectedAt: connectedAt }
    ).then((updated) => emitDeviceUpdated(updated))

    void refreshDeviceInfo(record)
    startRefreshLoop(record)
  })

  client.on('error', (error) => {
    handleConnectionFailure(record, client, error, ready)
    untrack()
    try {
      client.destroy()
    } catch {
      // The client may already be destroyed.
    }
  })

  client.on('close', () => {
    if (!ready) {
      handleConnectionFailure(record, client, undefined, false)
    } else {
      handleConnectionFailure(record, client, undefined, true)
    }
    untrack()
  })

  client.on('end', () => {
    untrack()
  })

  try {
    client.connect(config)
  } catch (error) {
    handleConnectionFailure(record, client, error, false)
    untrack()
    try {
      client.destroy()
    } catch {
      // The client may already be destroyed.
    }
  }

  return statusOf(record)
}

export function getDeviceStatus(deviceId: string): DeviceConnectionStatus {
  const record = records.get(deviceId)
  return record ? statusOf(record) : defaultStatus(deviceId)
}

export async function getDeviceSnapshots(): Promise<DeviceSnapshot[]> {
  const devices = await listPairedDevices()
  return devices.map((device) => ({
    device,
    status: getDeviceStatus(device.id)
  }))
}

export async function reconnectDevice(deviceId: string): Promise<DeviceConnectionStatus> {
  const record = ensureRecord(deviceId)
  const existing = record.client
  clearRetryTimer(record)
  stopRefreshLoop(record)
  record.stopped = false
  record.connecting = false
  record.attempt = 0
  record.retryAt = undefined
  record.client = null
  record.state = 'offline'
  if (existing) {
    try {
      existing.end()
    } catch {
      // Ignore.
    }
    try {
      existing.destroy()
    } catch {
      // Ignore.
    }
  }
  return connectDevice(deviceId)
}

export function disconnectDevice(deviceId: string): void {
  const record = records.get(deviceId)
  if (!record) return
  record.stopped = true
  record.connecting = false
  clearRetryTimer(record)
  stopRefreshLoop(record)
  const client = record.client
  record.client = null
  records.delete(deviceId)
  if (client) {
    try {
      client.end()
    } catch {
      // Ignore.
    }
    try {
      client.destroy()
    } catch {
      // Ignore.
    }
  }
}

export function stopDeviceConnections(): void {
  for (const deviceId of [...records.keys()]) {
    disconnectDevice(deviceId)
  }
  started = false
}

/**
 * Connects to every previously paired device that has saved credentials. This
 * runs when Fleet starts so devices reconnect without manual pairing.
 */
export async function startDeviceConnections(): Promise<void> {
  if (started) return
  started = true
  let devices: PairedDevice[] = []
  try {
    devices = await listPairedDevices()
  } catch {
    return
  }
  for (const device of devices) {
    ensureRecord(device.id)
    void connectDevice(device.id).catch(() => {
      // Individual failures are surfaced through device status updates.
    })
  }
}

export async function execOnDevice(
  deviceId: string,
  command: string,
  options: DeviceExecOptions = {}
): Promise<SshExecResult> {
  if (!command.trim()) {
    return { ok: false, error: 'Enter a command to run.' }
  }
  const record = records.get(deviceId)
  if (!record || !record.client || record.state !== 'connected') {
    if (record?.state === 'connecting') {
      return { ok: false, error: 'The device is still connecting. Try again in a moment.' }
    }
    if (record?.retryAt) {
      return {
        ok: false,
        error: 'The device is offline and Fleet is retrying the connection. Try again shortly.'
      }
    }
    return { ok: false, error: 'The device is not connected.' }
  }
  return execOnClient(record.client, command, options)
}

export async function execOnDeviceRequest(request: DeviceExecRequest): Promise<SshExecResult> {
  return execOnDevice(request.deviceId, request.command, request.options)
}

/**
 * Returns the active ssh2 client for a connected device, or null when the
 * device is not currently connected.
 */
export function getDeviceClient(deviceId: string): Client | null {
  const record = records.get(deviceId)
  if (!record || record.state !== 'connected' || !record.client) return null
  return record.client
}

export function getDeviceStatuses(): DeviceConnectionStatus[] {
  return [...records.values()].map(statusOf)
}
