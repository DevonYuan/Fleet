import { spawn, type ChildProcess } from 'node:child_process'
import { Transform } from 'node:stream'
import type { ClientChannel } from 'ssh2'
import type {
  ImageTransferProgress,
  ImageTransferResult,
  LocalDockerImage,
  LocalDockerImageListResult
} from '../shared/types'
import { execOnDevice, getDeviceClient, getDeviceStatus } from './device-connections'
import { joinCommand } from './shell'

const IMAGE_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/
const LIST_TIMEOUT_MS = 15_000
const REMOTE_IMAGE_INSPECT_TIMEOUT_MS = 20_000
const TRANSFER_TIMEOUT_MS = 30 * 60 * 1000
const MAX_CAPTURE_BYTES = 1024 * 1024
const PROGRESS_INTERVAL_MS = 250

const DOCKER_DAEMON_ERROR_PATTERN =
  /failed to connect to the docker api|cannot connect to the docker daemon|is the docker daemon running|error during connect|dial unix/i

function localDockerError(error: NodeJS.ErrnoException): string {
  if (error.code === 'ENOENT') {
    return 'Docker is not installed or not available on this computer.'
  }
  return error.message
}

function localDockerStderrError(stderr: string, fallback: string): string {
  const detail = stderr.trim()
  if (DOCKER_DAEMON_ERROR_PATTERN.test(detail)) {
    return 'Docker is not running on this computer. Start Docker (for example Docker Desktop), then try again.'
  }
  return detail || fallback
}

function offlineTransferMessage(deviceId: string): string {
  const status = getDeviceStatus(deviceId)
  if (status.state === 'connecting') {
    return 'The device is still connecting. Try sending the image again in a moment.'
  }
  if (status.retryAt) {
    return 'The device is offline and Fleet is retrying the connection. Try again shortly.'
  }
  return 'The device is not connected. Reconnect it and try again.'
}

/**
 * Lists tagged Docker images available to the local Docker daemon on the
 * computer running Fleet.
 */
export function listLocalDockerImages(): Promise<LocalDockerImageListResult> {
  return new Promise((resolve) => {
    let settled = false
    let stdout = ''
    let stderr = ''
    let child: ChildProcess | null = null
    let timer: NodeJS.Timeout | null = null

    const finish = (result: LocalDockerImageListResult): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(result)
    }

    try {
      child = spawn('docker', ['image', 'ls', '--no-trunc', '--format', '{{json .}}'], {
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (error) {
      finish({
        ok: false,
        images: [],
        error: error instanceof Error ? error.message : 'Unable to run Docker on this computer.'
      })
      return
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_CAPTURE_BYTES * 2) stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_CAPTURE_BYTES) stderr += chunk.toString('utf8')
    })
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish({ ok: false, images: [], error: localDockerError(error) })
    })
    child.on('close', (code) => {
      if (code !== 0) {
        finish({
          ok: false,
          images: [],
          error: localDockerStderrError(
            stderr,
            `docker image ls failed${code !== null ? ` with exit code ${code}` : '.'}`
          )
        })
        return
      }

      const images: LocalDockerImage[] = []
      const seen = new Set<string>()
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed) continue
        let raw: Record<string, unknown>
        try {
          raw = JSON.parse(trimmed) as Record<string, unknown>
        } catch {
          continue
        }
        const repository = typeof raw.Repository === 'string' ? raw.Repository : ''
        const tag = typeof raw.Tag === 'string' ? raw.Tag : ''
        if (
          !repository ||
          repository === '<none>' ||
          !tag ||
          tag === '<none>'
        ) {
          continue
        }
        const reference = `${repository}:${tag}`
        if (seen.has(reference)) continue
        seen.add(reference)
        images.push({
          id: typeof raw.ID === 'string' ? raw.ID : '',
          repository,
          tag,
          reference,
          size: typeof raw.Size === 'string' ? raw.Size : '',
          createdAt:
            typeof raw.CreatedAt === 'string'
              ? raw.CreatedAt
              : typeof raw.CreatedSince === 'string'
                ? raw.CreatedSince
                : undefined
        })
      }
      finish({ ok: true, images })
    })

    timer = setTimeout(() => {
      try {
        child?.kill('SIGTERM')
      } catch {
        // The process may have exited already.
      }
      finish({ ok: false, images: [], error: 'Timed out while listing local Docker images.' })
    }, LIST_TIMEOUT_MS)
  })
}
function getLocalImageId(reference: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    let settled = false
    let stdout = ''
    let child: ChildProcess | null = null
    let timer: NodeJS.Timeout | null = null

    const finish = (value?: string): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(value)
    }

    timer = setTimeout(() => {
      try {
        child?.kill('SIGTERM')
      } catch {
        // The process may have exited already.
      }
      finish()
    }, 10_000)

    try {
      child = spawn('docker', ['image', 'inspect', '--format', '{{.Id}}', reference], {
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch {
      finish()
      return
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < 1024) stdout += chunk.toString('utf8')
    })
    child.on('error', () => finish())
    child.on('close', (code) => {
      if (code !== 0) {
        finish()
        return
      }
      const id = stdout.trim().split(/\s+/)[0]
      finish(id && id.startsWith('sha256:') ? id : undefined)
    })
  })
}

async function getRemoteImageId(
  deviceId: string,
  reference: string
): Promise<{ id?: string; error?: string }> {
  const result = await execOnDevice(
    deviceId,
    joinCommand(['docker', 'image', 'inspect', '--format', '{{.Id}}', reference]),
    { timeoutMs: REMOTE_IMAGE_INSPECT_TIMEOUT_MS }
  )
  if (!result.ok) {
    if (!getDeviceClient(deviceId)) {
      return { error: offlineTransferMessage(deviceId) }
    }
    const detail = result.error?.trim()
    return {
      error: detail
        ? `Unable to check the image on the device: ${detail}`
        : 'The device connection was interrupted while checking the image. Try again.'
    }
  }
  // A non-zero exit code is the normal "image not present" response.
  if (result.code !== 0) return {}
  const id = (result.stdout ?? '').trim().split(/\s+/)[0]
  return id && id.startsWith('sha256:') ? { id } : {}
}

function openLoadChannel(
  client: NonNullable<ReturnType<typeof getDeviceClient>>
): Promise<{ channel?: ClientChannel; error?: string }> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value: { channel?: ClientChannel; error?: string }): void => {
      if (settled) return
      settled = true
      resolve(value)
    }
    try {
      client.exec('docker load', (error, stream) => {
        if (error) {
          finish({ error: error.message })
          return
        }
        finish({ channel: stream })
      })
    } catch (error) {
      finish({
        error: error instanceof Error ? error.message : 'Unable to run docker load on the device.'
      })
    }
  })
}

/**
 * Streams a locally built Docker image to a connected device over its SSH
 * session and loads it into the remote Docker daemon.
 */
export async function transferImageToDevice(
  deviceId: string,
  image: string,
  onProgress?: (progress: ImageTransferProgress) => void
): Promise<ImageTransferResult> {
  const reference = image.trim()
  if (!reference || reference.length > 255 || !IMAGE_REF_PATTERN.test(reference)) {
    return { ok: false, error: 'Enter a valid local Docker image reference.' }
  }

  const client = getDeviceClient(deviceId)
  if (!client) {
    return { ok: false, error: offlineTransferMessage(deviceId) }
  }

  const [localImageId, remoteImage] = await Promise.all([
    getLocalImageId(reference),
    getRemoteImageId(deviceId, reference)
  ])
  if (remoteImage.error) {
    return { ok: false, error: remoteImage.error }
  }
  const remoteImageId = remoteImage.id
  if (localImageId && remoteImageId && localImageId === remoteImageId) {
    return {
      ok: true,
      image: reference,
      alreadyPresent: true,
      output: 'The image already exists on the device; transfer skipped.'
    }
  }

  const channelResult = await openLoadChannel(client)
  if (!channelResult.channel) {
    return {
      ok: false,
      error: channelResult.error ?? 'Unable to start docker load on the device.'
    }
  }
  const channel = channelResult.channel

  let stdout = ''
  let stderr = ''
  let exitCode: number | null = null
  let timedOut = false
  let remoteError: string | undefined

  let save: ChildProcess | null = null
  let saveExitCode: number | null = null
  let localStderr = ''
  let saveError: string | undefined
  let connectionLost = false
  let bytesSent = 0
  let lastProgressAt = 0
  let transferError: string | undefined
  let finishRemote: () => void = () => undefined

  const killSave = (): void => {
    if (!save || saveExitCode !== null) return
    try {
      save.kill('SIGTERM')
    } catch {
      // The process may have exited already.
    }
  }

  // Docker image layers are already compressed, so re-compressing the archive
  // only adds CPU and buffering. Stream the tar directly over SSH.
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytesSent += chunk.length
      const now = Date.now()
      if (now - lastProgressAt >= PROGRESS_INTERVAL_MS) {
        lastProgressAt = now
        // An active upload is proof the peer is alive. Reset ssh2's keepalive
        // counter so slow links do not disconnect mid-transfer.
        try {
          const keepaliveClient = client as unknown as { _resetKA?: () => void }
          keepaliveClient._resetKA?.()
        } catch {
          // Keepalive reset is best effort.
        }
        if (onProgress) {
          onProgress({
            deviceId,
            image: reference,
            bytesSent,
            phase: 'uploading'
          })
        }
      }
      callback(null, chunk)
    }
  })

  const remotePromise = new Promise<void>((resolve) => {
    let resolved = false
    let timer: NodeJS.Timeout | null = null
    const finish = (): void => {
      if (resolved) return
      resolved = true
      if (timer) clearTimeout(timer)
      resolve()
    }
    finishRemote = finish

    timer = setTimeout(() => {
      timedOut = true
      killSave()
      try {
        channel.signal('TERM')
      } catch {
        // The channel may already be closed.
      }
      try {
        channel.close()
      } catch {
        // The channel may already be closed.
      }
      finish()
    }, TRANSFER_TIMEOUT_MS)

    channel.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_CAPTURE_BYTES) stdout += chunk.toString('utf8')
    })
    channel.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_CAPTURE_BYTES) stderr += chunk.toString('utf8')
    })
    channel.on('exit', (code: number | null) => {
      exitCode = code
    })
    channel.on('close', (code?: number | null) => {
      if (exitCode === null) {
        exitCode = typeof code === 'number' ? code : null
      }
      // If the remote command exited early, stop reading the local image so
      // the transfer cannot hang waiting on a closed channel.
      if (exitCode !== 0) {
        killSave()
        try {
          counter.destroy()
        } catch {
          // Ignore stream cleanup failures.
        }
      }
      finish()
    })
    channel.on('error', (error: Error) => {
      remoteError = error.message
      timedOut = false
      killSave()
      try {
        counter.destroy()
      } catch {
        // Ignore stream cleanup failures.
      }
      finish()
    })
  })

  const onClientClose = (): void => {
    connectionLost = true
    killSave()
    try {
      counter.destroy()
    } catch {
      // Ignore stream cleanup failures.
    }
    try {
      channel.close()
    } catch {
      // Ignore channel cleanup failures.
    }
    finishRemote()
  }
  client.once('close', onClientClose)
  client.once('error', onClientClose)

  const savePromise = new Promise<void>((resolve) => {
    let resolved = false
    const finish = (): void => {
      if (resolved) return
      resolved = true
      resolve()
    }

    try {
      save = spawn('docker', ['save', reference], {
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (error) {
      saveError = error instanceof Error ? error.message : 'Unable to run docker save.'
      try {
        counter.destroy()
      } catch {
        // Ignore.
      }
      try {
        channel.close()
      } catch {
        // Ignore.
      }
      finish()
      return
    }

    save.stderr?.on('data', (chunk: Buffer) => {
      if (localStderr.length < MAX_CAPTURE_BYTES) localStderr += chunk.toString('utf8')
    })
    save.on('error', (error: NodeJS.ErrnoException) => {
      saveError = localDockerError(error)
      try {
        counter.destroy()
      } catch {
        // Ignore.
      }
      try {
        channel.close()
      } catch {
        // Ignore.
      }
      finish()
    })
    save.on('close', (code) => {
      saveExitCode = code
      if (code !== 0 && !saveError) {
        saveError = localDockerStderrError(
          localStderr,
          `docker save failed${code !== null ? ` with exit code ${code}` : '.'}`
        )
        try {
          channel.close()
        } catch {
          // Ignore.
        }
      }
      finish()
    })

    save.stdout?.pipe(counter)
    counter.on('error', (error: Error) => {
      transferError = error.message
      try {
        channel.close()
      } catch {
        // Ignore.
      }
    })
    counter.pipe(channel)
  })

  await Promise.all([savePromise, remotePromise])
  client.removeListener('close', onClientClose)
  client.removeListener('error', onClientClose)

  if (onProgress && bytesSent > 0 && !timedOut && !saveError && !remoteError && !transferError) {
    onProgress({
      deviceId,
      image: reference,
      bytesSent,
      phase: 'uploading'
    })
  }

  if (timedOut) {
    return { ok: false, error: 'Timed out while sending the image to the device.' }
  }
  if (connectionLost) {
    return {
      ok: false,
      error: 'The connection to the device was lost during the image transfer. Try sending it again.'
    }
  }
  if (saveError) {
    return { ok: false, error: `Unable to read the local image: ${saveError}` }
  }
  if (remoteError) {
    return { ok: false, error: `The image transfer failed: ${remoteError}` }
  }
  if (transferError) {
    return { ok: false, error: `The image transfer failed: ${transferError}` }
  }
  if (exitCode !== 0) {
    return {
      ok: false,
      error:
        stderr.trim() ||
        stdout.trim() ||
        `The device could not load the image${exitCode !== null ? ` (exit code ${exitCode})` : '.'}`
    }
  }

  return {
    ok: true,
    image: reference,
    output: stdout.trim() || undefined
  }
}
