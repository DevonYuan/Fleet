import { app } from 'electron'
import { promises as fs } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import type {
  ActivityCategory,
  ActivityEntry,
  ActivityLevel,
  ActivityListResult
} from '../shared/types'

interface ActivityStore {
  version: 1
  entries: ActivityEntry[]
}

const MAX_ENTRIES = 300

function storePath(): string {
  return join(app.getPath('userData'), 'activity.json')
}

async function readStore(): Promise<ActivityStore> {
  try {
    const raw = await fs.readFile(storePath(), 'utf8')
    const parsed = JSON.parse(raw) as Partial<ActivityStore>
    if (parsed && Array.isArray(parsed.entries)) {
      return { version: 1, entries: parsed.entries }
    }
  } catch {
    // Missing or invalid store: start empty.
  }
  return { version: 1, entries: [] }
}

async function writeStore(store: ActivityStore): Promise<void> {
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

let storeQueue: Promise<void> = Promise.resolve()

function withStoreLock<T>(operation: () => Promise<T>): Promise<T> {
  const run = storeQueue.then(operation, operation)
  storeQueue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

export function logActivity(input: {
  category: ActivityCategory
  level?: ActivityLevel
  title: string
  detail?: string
  related?: Record<string, string>
}): Promise<ActivityEntry> {
  return withStoreLock(async () => {
    const store = await readStore()
    const entry: ActivityEntry = {
      id: randomUUID(),
      at: new Date().toISOString(),
      category: input.category,
      level: input.level ?? 'info',
      title: input.title.slice(0, 200)
    }
    if (input.detail) entry.detail = input.detail.slice(0, 4000)
    if (input.related) {
      const related: Record<string, string> = {}
      for (const [key, value] of Object.entries(input.related)) {
        if (typeof value === 'string' && value) related[key.slice(0, 64)] = value.slice(0, 200)
      }
      if (Object.keys(related).length > 0) entry.related = related
    }
    store.entries.unshift(entry)
    if (store.entries.length > MAX_ENTRIES) {
      store.entries = store.entries.slice(0, MAX_ENTRIES)
    }
    await writeStore(store)
    return entry
  })
}

export async function listActivity(limit = 100): Promise<ActivityListResult> {
  try {
    const store = await readStore()
    const safeLimit =
      typeof limit === 'number' && Number.isInteger(limit) && limit > 0
        ? Math.min(limit, MAX_ENTRIES)
        : 100
    return { ok: true, entries: store.entries.slice(0, safeLimit) }
  } catch (error) {
    return {
      ok: false,
      entries: [],
      error: error instanceof Error ? error.message : 'Unable to load activity history.'
    }
  }
}
