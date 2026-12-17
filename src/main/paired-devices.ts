import { app, safeStorage } from 'electron'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import type { PairedDevice } from '../shared/types'

export interface StoredCredential {
  password?: string
  privateKey?: string
  passphrase?: string
}

export interface PairedDeviceInput {
  name: string
  hostname: string
  address: string
  port: number
  username: string
  fingerprint: string
  keyType?: string
  os?: string
  platform?: string
  arch?: string
  cores?: number
  totalMemGb?: number
  freeDiskGb?: number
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

export async function listPairedDevices(): Promise<PairedDevice[]> {
  const store = await readStore()
  return store.devices.map(toPublicDevice)
}

export async function findPairedByHost(
  address: string,
  port: number
): Promise<{ id: string; fingerprint: string } | null> {
  const store = await readStore()
  const existing = store.devices.find(
    (device) => device.address === address && device.port === port
  )
  return existing ? { id: existing.id, fingerprint: existing.fingerprint } : null
}

export async function getPairedDeviceById(id: string): Promise<PairedDevice | null> {
  const store = await readStore()
  const existing = store.devices.find((device) => device.id === id)
  return existing ? toPublicDevice(existing) : null
}

export async function deletePairedDevice(id: string): Promise<boolean> {
  const store = await readStore()
  const nextDevices = store.devices.filter((device) => device.id !== id)
  if (nextDevices.length === store.devices.length) return false
  store.devices = nextDevices
  await writeStore(store)
  return true
}

export async function savePairedDevice(
  input: PairedDeviceInput,
  credential: StoredCredential | null
): Promise<PairedDevice> {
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
    arch: input.arch,
    cores: input.cores,
    totalMemGb: input.totalMemGb,
    freeDiskGb: input.freeDiskGb,
    pairedAt: existing?.pairedAt ?? new Date().toISOString(),
    credentialSaved: Boolean(encryptedCredential),
    encryptedCredential
  }

  store.devices = [
    ...store.devices.filter((item) => item.id !== device.id),
    device
  ]
  await writeStore(store)

  return toPublicDevice(device)
}
