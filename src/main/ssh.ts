import { Client, type ConnectConfig } from 'ssh2'
import type {
  SshConnectionOptions,
  SshExecResult,
  SshStatus,
  SshTestResult
} from '../shared/types'

export function getSshStatus(): SshStatus {
  return {
    enabled: true,
    transport: 'ssh2'
  }
}

function connectConfig(options: SshConnectionOptions, timeoutMs: number): ConnectConfig {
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

  return config
}

export function testSshConnection(options: SshConnectionOptions): Promise<SshTestResult> {
  const timeoutMs = options.timeoutMs ?? 8000

  return new Promise((resolve) => {
    const client = new Client()
    let settled = false

    const finish = (result: SshTestResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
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

export function execOverSsh(
  options: SshConnectionOptions,
  command: string
): Promise<SshExecResult> {
  const timeoutMs = options.timeoutMs ?? 8000

  return new Promise((resolve) => {
    const client = new Client()
    let settled = false

    const finish = (result: SshExecResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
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
      client.connect(connectConfig(options, timeoutMs))
    } catch (error) {
      finish({
        ok: false,
        error: error instanceof Error ? error.message : 'Unable to start the SSH connection.'
      })
    }
  })
}
