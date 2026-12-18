import { posix } from 'node:path'
import type { SFTPWrapper } from 'ssh2'
import { execOnDevice, getDeviceClient } from './device-connections'
import { shellQuote } from './shell'

export interface RemoteSecretFile {
  name: string
  content: string
}

const FILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const RESOURCE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

function openSftp(client: NonNullable<ReturnType<typeof getDeviceClient>>): Promise<SFTPWrapper> {
  return new Promise((resolve, reject) => {
    client.sftp((error, sftp) => {
      if (error) reject(error)
      else resolve(sftp)
    })
  })
}

function sftpRealpath(sftp: SFTPWrapper, target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    sftp.realpath(target, (error, absolutePath) => {
      if (error) reject(error)
      else resolve(absolutePath)
    })
  })
}

function sftpExists(sftp: SFTPWrapper, target: string): Promise<boolean> {
  return new Promise((resolve) => {
    sftp.stat(target, (error) => resolve(!error))
  })
}

function sftpMkdir(sftp: SFTPWrapper, target: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.mkdir(target, (error) => {
      if (error) reject(error)
      else resolve()
    })
  })
}

function sftpChmod(sftp: SFTPWrapper, target: string, mode: number): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.chmod(target, mode, (error) => {
      if (error) reject(error)
      else resolve()
    })
  })
}

function sftpWriteFile(sftp: SFTPWrapper, target: string, data: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.writeFile(target, data, (error) => {
      if (error) reject(error)
      else resolve()
    })
  })
}

function sftpReadFile(sftp: SFTPWrapper, target: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    sftp.readFile(target, (error, data) => {
      if (error) reject(error)
      else resolve(data)
    })
  })
}

async function ensureRemoteDir(
  sftp: SFTPWrapper,
  absolutePath: string,
  mode?: number
): Promise<void> {
  const parts = absolutePath.split('/').filter(Boolean)
  let current = ''
  for (const part of parts) {
    current += `/${part}`
    if (await sftpExists(sftp, current)) continue
    try {
      await sftpMkdir(sftp, current)
      if (mode !== undefined) await sftpChmod(sftp, current, mode).catch(() => undefined)
    } catch (error) {
      if (!(await sftpExists(sftp, current))) throw error
    }
  }
}

/**
 * Writes credential files for a managed resource to a private directory on the
 * remote host and returns its absolute path. Files are written with mode 0600
 * and the directory is restricted to the SSH user.
 */
export async function writeRemoteSecretFiles(
  deviceId: string,
  resourceId: string,
  files: RemoteSecretFile[]
): Promise<{ ok: boolean; dir?: string; paths?: Record<string, string>; error?: string }> {
  if (!RESOURCE_ID_PATTERN.test(resourceId)) {
    return { ok: false, error: 'Invalid resource identifier for secret storage.' }
  }
  for (const file of files) {
    if (!FILE_NAME_PATTERN.test(file.name)) {
      return { ok: false, error: `Invalid secret filename “${file.name}”.` }
    }
  }
  const client = getDeviceClient(deviceId)
  if (!client) return { ok: false, error: 'The device is not connected.' }

  let sftp: SFTPWrapper | null = null
  try {
    sftp = await openSftp(client)
    const home = await sftpRealpath(sftp, '.')
    const fleetDir = posix.join(home, '.fleet')
    const secretsDir = posix.join(fleetDir, 'secrets')
    const dir = posix.join(secretsDir, resourceId)
    await ensureRemoteDir(sftp, fleetDir)
    await ensureRemoteDir(sftp, secretsDir, 0o700)
    await ensureRemoteDir(sftp, dir, 0o700)
    await sftpChmod(sftp, secretsDir, 0o700).catch(() => undefined)
    await sftpChmod(sftp, dir, 0o700).catch(() => undefined)

    const paths: Record<string, string> = {}
    for (const file of files) {
      const target = posix.join(dir, file.name)
      await sftpWriteFile(sftp, target, Buffer.from(file.content, 'utf8'))
      await sftpChmod(sftp, target, 0o600).catch(() => undefined)
      paths[file.name] = target
    }
    return { ok: true, dir, paths }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Unable to write credential files on the device.'
    }
  } finally {
    sftp?.end()
  }
}


const DIR_SEGMENT_PATTERN = /^[A-Za-z0-9._-]{1,64}$/

/**
 * Ensures a private directory under the remote user's home directory exists.
 * Returns the absolute path. Segments are validated to avoid traversal.
 */
export async function ensureRemotePrivateDir(
  deviceId: string,
  segments: string[]
): Promise<{ ok: boolean; dir?: string; error?: string }> {
  if (segments.length === 0 || segments.some((segment) => !DIR_SEGMENT_PATTERN.test(segment))) {
    return { ok: false, error: 'Invalid remote directory path.' }
  }
  const client = getDeviceClient(deviceId)
  if (!client) return { ok: false, error: 'The device is not connected.' }
  let sftp: SFTPWrapper | null = null
  try {
    sftp = await openSftp(client)
    const home = await sftpRealpath(sftp, '.')
    let dir = home
    for (const segment of segments) {
      dir = posix.join(dir, segment)
      await ensureRemoteDir(sftp, dir, 0o700)
      await sftpChmod(sftp, dir, 0o700).catch(() => undefined)
    }
    return { ok: true, dir }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Unable to create the remote directory.'
    }
  } finally {
    sftp?.end()
  }
}

export async function writeRemoteFileToDir(
  deviceId: string,
  dir: string,
  fileName: string,
  data: Buffer
): Promise<{ ok: boolean; path?: string; error?: string }> {
  if (!dir.startsWith('/') || !FILE_NAME_PATTERN.test(fileName)) {
    return { ok: false, error: 'Invalid remote file path.' }
  }
  const client = getDeviceClient(deviceId)
  if (!client) return { ok: false, error: 'The device is not connected.' }
  let sftp: SFTPWrapper | null = null
  try {
    sftp = await openSftp(client)
    const target = posix.join(dir, fileName)
    await sftpWriteFile(sftp, target, data)
    await sftpChmod(sftp, target, 0o600).catch(() => undefined)
    return { ok: true, path: target }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Unable to write the remote file.'
    }
  } finally {
    sftp?.end()
  }
}

export async function readRemoteFileBuffer(
  deviceId: string,
  remotePath: string
): Promise<{ ok: boolean; data?: Buffer; error?: string }> {
  if (!remotePath.startsWith('/') || remotePath.includes('\0')) {
    return { ok: false, error: 'Invalid remote file path.' }
  }
  const client = getDeviceClient(deviceId)
  if (!client) return { ok: false, error: 'The device is not connected.' }
  let sftp: SFTPWrapper | null = null
  try {
    sftp = await openSftp(client)
    const data = await sftpReadFile(sftp, remotePath)
    return { ok: true, data }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Unable to read the remote file.'
    }
  } finally {
    sftp?.end()
  }
}

export async function removeRemoteFile(
  deviceId: string,
  remotePath: string | undefined
): Promise<void> {
  if (!remotePath || !remotePath.startsWith('/') || remotePath.includes('\0')) return
  await execOnDevice(deviceId, `rm -f -- ${shellQuote(remotePath)}`, {
    timeoutMs: 15_000
  }).catch(() => undefined)
}
export async function removeRemoteSecretDir(
  deviceId: string,
  dir: string | undefined
): Promise<void> {
  if (!dir || !dir.startsWith('/') || !dir.includes('/.fleet/secrets/')) return
  await execOnDevice(deviceId, `rm -rf -- ${shellQuote(dir)}`, { timeoutMs: 15_000 }).catch(
    () => undefined
  )
}
