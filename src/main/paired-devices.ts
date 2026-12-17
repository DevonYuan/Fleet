import { app, safeStorage } from 'electron'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import type { PairedDevice, RemoteSystemInfo } from '../shared/types'

export interface StoredCredential {
  password?: string
  privateKey?: string
  passphrase?: string
}

export interface PairedDeviceInput extends RemoteSystemInfo {
  name: string
  hostname: string
  address: string
  port: number
  username: string
  fingerprint: string
  keyType?: string
}

interface StoredPairedDevice extends PairedDevice {
  encryptedCredential?: string
}

interface StoreFile {
  version: 1
  devices: StoredPairedDevice[]
}

function storePath(): string {
  return join(app.getPath('userData'), 'paired-devices.json')
}

async function readStore(): Promise<StoreFile> {
  try {
    const raw = await fs.readFile(storePath(), 'utf8')
    const parsed = JSON.parse(raw) as Partial<StoreFile>
    if (parsed && Array.isArray(parsed.devices)) {
      return { version: 1, devices: parsed.devices }
    }
  } catch {
    // Missing or invalid store: start with no paired devices.
  }
  return { version: 1, devices: [] }
}

async function writeStore(store: StoreFile): Promise<void> {
  const path = storePath()
  await fs.mkdir(dirname(path), { recursive: true })
  const tempPath = `${path}.${process.pid}.tmp`
  await fs.writeFile(tempPath, JSON.stringify(store, null, 2), { mode: 0o600 })
  await fs.rename(tempPath, path)
  try {
    await fs.chmod(path, 0o600)
  } catch {
    // Best effort on platforms that do not support chmod.
  }
}

// Serialize read-modify-write cycles so concurrent device updates cannot drop
// each other's changes.
let storeQueue: Promise<void> = Promise.resolve()

function withStoreLock<T>(operation: () => Promise<T>): Promise<T> {
  const run = storeQueue.then(operation, operation)
  storeQueue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

function toPublicDevice(stored: StoredPairedDevice): PairedDevice {
  const { encryptedCredential: _encryptedCredential, ...device } = stored
  return device
}

function encryptCredential(credential: StoredCredential | null): string | undefined {
  if (!credential) return undefined
  const hasSecret = Boolean(credential.password || credential.privateKey)
  if (!hasSecret) return undefined
  try {
    if (!safeStorage.isEncryptionAvailable()) return undefined
    return safeStorage.encryptString(JSON.stringify(credential)).toString('base64')
  } catch {
    return undefined
  }
}

export function listPairedDevices(): Promise<PairedDevice[]> {
  return withStoreLock(async () => {
    const store = await readStore()
    return store.devices.map(toPublicDevice)
  })
}

export function findPairedByHost(
  address: string,
  port: number
): Promise<{ id: string; fingerprint: string } | null> {
  return withStoreLock(async () => {
    const store = await readStore()
    const existing = store.devices.find(
      (device) => device.address === address && device.port === port
    )
    return existing ? { id: existing.id, fingerprint: existing.fingerprint } : null
  })
}

export function getPairedDeviceById(id: string): Promise<PairedDevice | null> {
  return withStoreLock(async () => {
    const store = await readStore()
    const existing = store.devices.find((device) => device.id === id)
    return existing ? toPublicDevice(existing) : null
  })
}

export function getPairedCredential(id: string): Promise<StoredCredential | null> {
  return withStoreLock(async () => {
    const store = await readStore()
    const existing = store.devices.find((device) => device.id === id)
    if (!existing?.encryptedCredential) return null
    try {
      if (!safeStorage.isEncryptionAvailable()) return null
      const raw = safeStorage.decryptString(Buffer.from(existing.encryptedCredential, 'base64'))
      const parsed = JSON.parse(raw) as StoredCredential
      const hasSecret = Boolean(parsed.password || parsed.privateKey)
      return hasSecret ? parsed : null
    } catch {
      return null
    }
  })
}

export function updatePairedDeviceInfo(
  id: string,
  info: RemoteSystemInfo,
  timestamps: { lastSeenAt?: string; lastConnectedAt?: string } = {}
): Promise<PairedDevice | null> {
  return withStoreLock(async () => {
    const store = await readStore()
    const index = store.devices.findIndex((device) => device.id === id)
    if (index === -1) return null

    const existing = store.devices[index]
    const updated: StoredPairedDevice = {
      ...existing,
      hostname: info.hostname ?? existing.hostname,
      name: info.name ?? existing.name,
      os: info.os ?? existing.os,
      platform: info.platform ?? existing.platform,
      osVersion: info.osVersion ?? existing.osVersion,
      arch: info.arch ?? existing.arch,
      cores: info.cores ?? existing.cores,
      cpuModel: info.cpuModel ?? existing.cpuModel,
      totalMemGb: info.totalMemGb ?? existing.totalMemGb,
      freeMemGb: info.freeMemGb ?? existing.freeMemGb,
      totalDiskGb: info.totalDiskGb ?? existing.totalDiskGb,
      freeDiskGb: info.freeDiskGb ?? existing.freeDiskGb,
      lastSeenAt: timestamps.lastSeenAt ?? new Date().toISOString(),
      lastConnectedAt: timestamps.lastConnectedAt ?? existing.lastConnectedAt
    }

    store.devices[index] = updated
    await writeStore(store)
    return toPublicDevice(updated)
  })
}

export function deletePairedDevice(id: string): Promise<boolean> {
  return withStoreLock(async () => {
    const store = await readStore()
    const nextDevices = store.devices.filter((device) => device.id !== id)
    if (nextDevices.length === store.devices.length) return false
    store.devices = nextDevices
    await writeStore(store)
    return true
  })
}

export function savePairedDevice(
  input: PairedDeviceInput,
  credential: StoredCredential | null
): Promise<PairedDevice> {
  return withStoreLock(async () => {
    const store = await readStore()
    const existing = store.devices.find(
      (device) =>
        (device.address === input.address && device.port === input.port) ||
        (device.hostname === input.hostname && device.port === input.port)
    )

    const encryptedCredential =
      encryptCredential(credential) ?? existing?.encryptedCredential

    const device: StoredPairedDevice = {
      id: existing?.id ?? randomUUID(),
      name: input.name,
      hostname: input.hostname,
      address: input.address,
      port: input.port,
      username: input.username,
      fingerprint: input.fingerprint,
      keyType: input.keyType,
      os: input.os,
      platform: input.platform,
      osVersion: input.osVersion,
      arch: input.arch,
      cores: input.cores,
      cpuModel: input.cpuModel,
      totalMemGb: input.totalMemGb,
      freeMemGb: input.freeMemGb,
      totalDiskGb: input.totalDiskGb,
      freeDiskGb: input.freeDiskGb,
      pairedAt: existing?.pairedAt ?? new Date().toISOString(),
      credentialSaved: Boolean(encryptedCredential),
      lastSeenAt: existing?.lastSeenAt,
      lastConnectedAt: existing?.lastConnectedAt,
      encryptedCredential
    }

    store.devices = [
      ...store.devices.filter((item) => item.id !== device.id),
      device
    ]
    await writeStore(store)

    return toPublicDevice(device)
  })
}
