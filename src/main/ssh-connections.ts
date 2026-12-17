import type { Client } from 'ssh2'

interface ConnectionRecord {
  client: Client
  host: string
  port: number
  deviceId?: string
}

const activeConnections = new Set<ConnectionRecord>()

export interface SshConnectionInfo {
  host: string
  port: number
  deviceId?: string
}

export function trackSshConnection(client: Client, info: SshConnectionInfo): () => void {
  const record: ConnectionRecord = {
    client,
    host: info.host,
    port: info.port,
    deviceId: info.deviceId
  }
  activeConnections.add(record)

  const untrack = (): void => {
    activeConnections.delete(record)
  }
  client.once('close', untrack)
  client.once('end', untrack)
  return untrack
}

export interface RevokeMatch {
  deviceId?: string
  host?: string
  port?: number
}

export function revokeSshConnections(match: RevokeMatch): number {
  let revoked = 0
  const normalizedHost = match.host?.toLowerCase()

  for (const record of [...activeConnections]) {
    const matchesDevice =
      match.deviceId !== undefined && record.deviceId === match.deviceId
    const matchesHost =
      normalizedHost !== undefined &&
      record.host.toLowerCase() === normalizedHost &&
      (match.port === undefined || record.port === match.port)

    if (!matchesDevice && !matchesHost) continue

    revoked += 1
    activeConnections.delete(record)
    try {
      record.client.end()
    } catch {
      // The connection may already be closing.
    }
    try {
      record.client.destroy()
    } catch {
      // The connection may already be closed.
    }
  }

  return revoked
}
