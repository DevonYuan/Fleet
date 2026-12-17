import { randomUUID } from 'node:crypto'
import net from 'node:net'
import type { Client, ClientChannel } from 'ssh2'
import type {
  LocalTunnelInfo,
  TunnelCloseResult,
  TunnelOpenResult
} from '../shared/types'
import { getDeviceClient } from './device-connections'

interface TunnelRecord {
  info: LocalTunnelInfo
  client: Client
  server: net.Server
  sockets: Set<net.Socket>
  streams: Set<ClientChannel>
  closeHandler: () => void
}

const tunnels = new Map<string, TunnelRecord>()

function validPort(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= 65535
}

function findExisting(
  deviceId: string,
  remoteHost: string,
  remotePort: number
): TunnelRecord | undefined {
  for (const record of tunnels.values()) {
    if (
      record.info.deviceId === deviceId &&
      record.info.remoteHost === remoteHost &&
      record.info.remotePort === remotePort
    ) {
      return record
    }
  }
  return undefined
}

function closeTunnelInternal(id: string, removeClientListener: boolean): boolean {
  const record = tunnels.get(id)
  if (!record) return false
  tunnels.delete(id)

  if (removeClientListener) {
    try {
      record.client.removeListener('close', record.closeHandler)
    } catch {
      // Ignore listener cleanup failures.
    }
  }

  for (const socket of [...record.sockets]) {
    try {
      socket.destroy()
    } catch {
      // Ignore.
    }
  }
  record.sockets.clear()

  for (const stream of [...record.streams]) {
    try {
      stream.close()
    } catch {
      // Ignore.
    }
  }
  record.streams.clear()

  try {
    record.server.close()
  } catch {
    // The server may already be closed.
  }
  return true
}

/**
 * Opens a localhost-only listener that forwards connections to a port on the
 * remote host's loopback interface over the device's SSH session.
 */
export async function openTunnel(
  deviceId: string,
  remotePort: number,
  remoteHost = '127.0.0.1',
  localPort = 0
): Promise<TunnelOpenResult> {
  if (!validPort(remotePort)) {
    return { ok: false, error: 'Remote port must be between 1 and 65535.' }
  }
  if (localPort !== 0 && !validPort(localPort)) {
    return { ok: false, error: 'Local port must be between 0 and 65535.' }
  }
  if (net.isIP(remoteHost) === 0) {
    return { ok: false, error: 'Remote host must be an IP address.' }
  }

  const client = getDeviceClient(deviceId)
  if (!client) {
    return { ok: false, error: 'The device is not connected.' }
  }

  const existing = findExisting(deviceId, remoteHost, remotePort)
  if (existing) {
    return { ok: true, tunnel: existing.info }
  }

  const sockets = new Set<net.Socket>()
  const streams = new Set<ClientChannel>()

  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => {
      socket.destroy()
    })
    socket.on('close', () => {
      sockets.delete(socket)
    })

    client.forwardOut('127.0.0.1', 0, remoteHost, remotePort, (error, stream) => {
      if (error) {
        sockets.delete(socket)
        socket.destroy()
        return
      }
      if (socket.destroyed) {
        try {
          stream.close()
        } catch {
          // Ignore.
        }
        return
      }

      streams.add(stream)
      socket.pipe(stream)
      stream.pipe(socket)

      const closeSocket = (): void => {
        sockets.delete(socket)
        if (!socket.destroyed) socket.destroy()
      }
      const closeStream = (): void => {
        streams.delete(stream)
        try {
          stream.close()
        } catch {
          // Ignore.
        }
      }

      socket.on('close', closeStream)
      socket.on('error', closeStream)
      stream.on('close', closeSocket)
      stream.on('error', closeSocket)
    })
  })

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.removeListener('listening', onListening)
        reject(error)
      }
      const onListening = (): void => {
        server.removeListener('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(localPort, '127.0.0.1')
    })
  } catch (error) {
    try {
      server.close()
    } catch {
      // Ignore.
    }
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Unable to open the SSH tunnel.'
    }
  }

  const address = server.address()
  if (!address || typeof address === 'string') {
    try {
      server.close()
    } catch {
      // Ignore.
    }
    return { ok: false, error: 'Unable to determine the local tunnel port.' }
  }

  const id = randomUUID()
  const info: LocalTunnelInfo = {
    id,
    deviceId,
    localPort: address.port,
    remotePort,
    remoteHost,
    url: `http://localhost:${address.port}`
  }

  const record: TunnelRecord = {
    info,
    client,
    server,
    sockets,
    streams,
    closeHandler: () => {
      closeTunnelInternal(id, false)
    }
  }
  client.once('close', record.closeHandler)
  tunnels.set(id, record)

  return { ok: true, tunnel: info }
}

export function closeTunnel(id: string): TunnelCloseResult {
  const closed = closeTunnelInternal(id, true)
  return closed ? { ok: true } : { ok: false, error: 'The tunnel is no longer open.' }
}

export function closeDeviceTunnels(deviceId: string): void {
  for (const record of [...tunnels.values()]) {
    if (record.info.deviceId === deviceId) {
      closeTunnelInternal(record.info.id, true)
    }
  }
}

export function closeAllTunnels(): void {
  for (const id of [...tunnels.keys()]) {
    closeTunnelInternal(id, true)
  }
}

export function listTunnels(): LocalTunnelInfo[] {
  return [...tunnels.values()].map((record) => record.info)
}
