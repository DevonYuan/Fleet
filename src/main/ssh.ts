import { createHash } from 'node:crypto'
import { Client, type ConnectConfig } from 'ssh2'
import type {
  SshConnectionOptions,
  SshExecResult,
  SshStatus,
  SshTestResult
} from '../shared/types'
import { trackSshConnection } from './ssh-connections'

export interface HostKeyProbeResult {
  ok: boolean
  fingerprint?: string
  keyType?: string
  error?: string
}

export function hostKeyFingerprint(key: Buffer): string {
  const digest = createHash('sha256').update(key).digest('base64').replace(/=+$/g, '')
  return `SHA256:${digest}`
}

export function hostKeyType(key: Buffer): string | undefined {
  try {
    if (key.length < 4) return undefined
    const length = key.readUInt32BE(0)
    if (length <= 0 || 4 + length > key.length) return undefined
    return key.subarray(4, 4 + length).toString('utf8')
  } catch {
    return undefined
  }
}

export function friendlySshError(error: unknown): string {
  const message =
    typeof error === 'string'
      ? error
      : error instanceof Error
        ? error.message
        : 'Unable to connect over SSH.'

  if (/all configured authentication methods failed/i.test(message)) {
    return 'Authentication failed. Check the username and credentials.'
  }
  if (/timed out/i.test(message)) {
    return 'The connection timed out. Check the host address and network.'
  }
  if (/ECONNREFUSED/i.test(message)) {
    return 'Connection refused. Is SSH enabled on the remote device?'
  }
  if (/ENOTFOUND|EAI_AGAIN/i.test(message)) {
    return 'The host could not be resolved.'
  }
  if (/host denied \(verification failed\)/i.test(message)) {
    return 'The remote host identity could not be verified.'
  }
  if (/cannot parse privatekey|private key/i.test(message)) {
    return 'The private key could not be read. Check the key and passphrase.'
  }
  return message
}

export function probeHostKey(
  host: string,
  port = 22,
  timeoutMs = 7000
): Promise<HostKeyProbeResult> {
  return new Promise((resolve) => {
    const client = new Client()
    const untrack = trackSshConnection(client, { host, port })
    let captured: Buffer | null = null
    let settled = false

    const finish = (result: HostKeyProbeResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      untrack()
      client.removeAllListeners()
      client.end()
      resolve(result)
    }

    const timer = setTimeout(
      () => finish({ ok: false, error: 'The connection timed out. Check the host address and network.' }),
      timeoutMs + 1000
    )

    client.on('ready', () => {
      finish({
        ok: captured !== null,
        fingerprint: captured ? hostKeyFingerprint(captured) : undefined,
        keyType: captured ? hostKeyType(captured) : undefined
      })
    })

    client.on('error', (error) => {
      if (captured) {
        finish({
          ok: true,
          fingerprint: hostKeyFingerprint(captured),
          keyType: hostKeyType(captured)
        })
        return
      }
      finish({ ok: false, error: friendlySshError(error) })
    })

    try {
      const config: ConnectConfig = {
        host,
        port,
        username: 'fleet-probe',
        readyTimeout: timeoutMs,
        hostVerifier: (key: Buffer) => {
          captured = key
          return false
        }
      }
      client.connect(config)
    } catch (error) {
      finish({ ok: false, error: friendlySshError(error) })
    }
  })
}

export function getSshStatus(): SshStatus {
  return {
    enabled: true,
    transport: 'ssh2'
  }
}

function connectConfig(
  options: SshConnectionOptions,
  timeoutMs: number,
  expectedFingerprint?: string
): ConnectConfig {
  const config: ConnectConfig = {
    host: options.host,
    port: options.port ?? 22,
    username: options.username,
    readyTimeout: timeoutMs,
    keepaliveInterval: 5000
  }

  if (options.password !== undefined) config.password = options.password
  if (options.privateKey !== undefined) config.privateKey = options.privateKey
  if (options.passphrase !== undefined) config.passphrase = options.passphrase

  if (expectedFingerprint !== undefined) {
    config.hostVerifier = (key: Buffer) => hostKeyFingerprint(key) === expectedFingerprint
  }

  return config
}

export function testSshConnection(options: SshConnectionOptions): Promise<SshTestResult> {
  const timeoutMs = options.timeoutMs ?? 8000

  return new Promise((resolve) => {
    const client = new Client()
    const untrack = trackSshConnection(client, {
      host: options.host,
      port: options.port ?? 22
    })
    let settled = false

    const finish = (result: SshTestResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      untrack()
      client.removeAllListeners()
      client.end()
      resolve(result)
    }

    const timer = setTimeout(() => finish({ ok: false, error: 'Connection timed out.' }), timeoutMs + 1000)

    client.on('ready', () => finish({ ok: true }))
    client.on('error', (error) => finish({ ok: false, error: error.message }))

    try {
      client.connect(connectConfig(options, timeoutMs))
    } catch (error) {
      finish({
        ok: false,
        error: error instanceof Error ? error.message : 'Unable to start the SSH connection.'
      })
    }
  })
}

function execOverSshInternal(
  options: SshConnectionOptions,
  command: string,
  expectedFingerprint?: string
): Promise<SshExecResult> {
  const timeoutMs = options.timeoutMs ?? 8000

  return new Promise((resolve) => {
    const client = new Client()
    const untrack = trackSshConnection(client, {
      host: options.host,
      port: options.port ?? 22
    })
    let settled = false

    const finish = (result: SshExecResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      untrack()
      client.removeAllListeners()
      client.end()
      resolve(result)
    }

    const timer = setTimeout(
      () => finish({ ok: false, error: 'Connection timed out.' }),
      timeoutMs + 1000
    )

    client.on('ready', () => {
      client.exec(command, (error, stream) => {
        if (error) {
          finish({ ok: false, error: error.message })
          return
        }

        let stdout = ''
        let stderr = ''
        stream.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8')
        })
        stream.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8')
        })
        stream.on('close', (code: number | null) => {
          finish({ ok: true, stdout, stderr, code })
        })
        stream.on('error', (streamError: Error) => {
          finish({ ok: false, error: streamError.message, stderr })
        })
      })
    })

    client.on('error', (error) => finish({ ok: false, error: error.message }))

    try {
      client.connect(connectConfig(options, timeoutMs, expectedFingerprint))
    } catch (error) {
      finish({
        ok: false,
        error: error instanceof Error ? error.message : 'Unable to start the SSH connection.'
      })
    }
  })
}

export function execOverSsh(
  options: SshConnectionOptions,
  command: string
): Promise<SshExecResult> {
  return execOverSshInternal(options, command)
}

export function execOverSshWithHostKey(
  options: SshConnectionOptions,
  command: string,
  expectedFingerprint: string
): Promise<SshExecResult> {
  return execOverSshInternal(options, command, expectedFingerprint)
}
