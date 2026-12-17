import { app } from 'electron'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import type { Client, SFTPWrapper } from 'ssh2'
import type {
  ComposeProject,
  ComposeProjectDeployRequest,
  ComposeProjectFile,
  ComposeProjectService,
  ProjectAction,
  ProjectActionRequest,
  ProjectDeployResult,
  ProjectLogsResult,
  ProjectOperationResult,
  ProjectStatusResult,
  SshExecResult
} from '../shared/types'
import { checkDockerEnvironment } from './docker'
import { execOnDevice, getDeviceClient, getDeviceStatus } from './device-connections'
import { getPairedDeviceById } from './paired-devices'
import { joinCommand } from './shell'

const PROJECT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}$/
const COMPOSE_FILE_NAME = 'compose.yaml'
const COMPOSE_FILE_NAMES = new Set([
  'compose.yaml',
  'compose.yml',
  'docker-compose.yml',
  'docker-compose.yaml'
])
const FILE_SEGMENT_PATTERN = /^[A-Za-z0-9._@+ -]+$/
const MAX_COMPOSE_BYTES = 512 * 1024
const MAX_FILE_BYTES = 5 * 1024 * 1024
const MAX_TOTAL_FILE_BYTES = 25 * 1024 * 1024
const MAX_FILES = 200
const MAX_LOGS_TAIL = 2000
const COMPOSE_UP_TIMEOUT_MS = 10 * 60 * 1000
const COMPOSE_ACTION_TIMEOUT_MS = 3 * 60 * 1000
const COMPOSE_STATUS_TIMEOUT_MS = 20_000
const COMPOSE_LOGS_TIMEOUT_MS = 30_000

const PROJECT_ACTIONS: ProjectAction[] = ['up', 'stop', 'restart', 'down']

interface StoreFile {
  version: 1
  projects: ComposeProject[]
}

interface DecodedFile {
  path: string
  data: Buffer
}

function nowIso(): string {
  return new Date().toISOString()
}

function storePath(): string {
  return join(app.getPath('userData'), 'projects.json')
}

async function readStore(): Promise<StoreFile> {
  try {
    const raw = await fs.readFile(storePath(), 'utf8')
    const parsed = JSON.parse(raw) as Partial<StoreFile>
    if (parsed && Array.isArray(parsed.projects)) {
      return { version: 1, projects: parsed.projects }
    }
  } catch {
    // Missing or invalid store: start with no projects.
  }
  return { version: 1, projects: [] }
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

let storeQueue: Promise<void> = Promise.resolve()

function withStoreLock<T>(operation: () => Promise<T>): Promise<T> {
  const run = storeQueue.then(operation, operation)
  storeQueue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

async function getProjectById(projectId: string): Promise<ComposeProject | null> {
  const store = await readStore()
  return store.projects.find((project) => project.id === projectId) ?? null
}

function offlineMessage(deviceId: string): string {
  const status = getDeviceStatus(deviceId)
  if (status.state === 'connecting') {
    return 'The device is still connecting. Try again in a moment.'
  }
  if (status.retryAt) {
    return 'The device is offline and Fleet is retrying the connection. Try again shortly.'
  }
  return 'The device is not connected. Reconnect it and try again.'
}

function slugify(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return slug || 'project'
}

function uniqueSlug(
  name: string,
  deviceId: string,
  projects: ComposeProject[]
): string {
  const base = slugify(name)
  const taken = new Set(
    projects.filter((project) => project.deviceId === deviceId).map((project) => project.slug)
  )
  if (!taken.has(base)) return base
  for (let index = 2; index < 10_000; index += 1) {
    const candidate = `${base}-${index}`
    if (!taken.has(candidate)) return candidate
  }
  return `${base}-${Date.now()}`
}

function validateFilePath(rawPath: string): { path: string; error?: string } {
  const normalized = rawPath.replace(/\\/g, '/').trim()
  if (!normalized) return { path: '', error: 'Project file paths cannot be empty.' }
  if (normalized.includes('\0')) {
    return { path: '', error: 'Project file paths cannot contain null bytes.' }
  }
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    return { path: '', error: `Project file “${rawPath}” must use a relative path.` }
  }
  const segments = normalized.split('/')
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    return { path: '', error: `Project file “${rawPath}” contains an invalid path segment.` }
  }
  if (segments.some((segment) => !FILE_SEGMENT_PATTERN.test(segment))) {
    return { path: '', error: `Project file “${rawPath}” contains unsupported characters.` }
  }
  if (COMPOSE_FILE_NAMES.has(normalized.toLowerCase())) {
    return {
      path: '',
      error: `Project file “${rawPath}” conflicts with the Compose file; edit the Compose YAML instead.`
    }
  }
  return { path: segments.join('/') }
}

function decodeBase64File(file: ComposeProjectFile): { data?: Buffer; error?: string } {
  if (!file || typeof file.path !== 'string' || typeof file.contentBase64 !== 'string') {
    return { error: 'A project file is malformed.' }
  }
  const raw = file.contentBase64.replace(/\s+/g, '')
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(raw)) {
    return { error: `Project file “${file.path}” is not valid base64 data.` }
  }
  const data = Buffer.from(raw, 'base64')
  if (data.length > MAX_FILE_BYTES) {
    return {
      error: `Project file “${file.path}” exceeds the ${Math.round(MAX_FILE_BYTES / (1024 * 1024))} MB limit.`
    }
  }
  return { data }
}

function validateFiles(files: ComposeProjectFile[] | undefined): {
  files: DecodedFile[]
  error?: string
} {
  const input = files ?? []
  if (input.length > MAX_FILES) {
    return { files: [], error: `A project may include at most ${MAX_FILES} additional files.` }
  }
  const decoded: DecodedFile[] = []
  const seen = new Set<string>()
  let totalBytes = 0

  for (const file of input) {
    const pathResult = validateFilePath(file?.path ?? '')
    if (pathResult.error) return { files: [], error: pathResult.error }
    const path = pathResult.path
    const key = path.toLowerCase()
    if (seen.has(key)) {
      return { files: [], error: `Project file “${path}” was included more than once.` }
    }
    seen.add(key)

    const content = decodeBase64File(file)
    if (content.error) return { files: [], error: content.error }
    const data = content.data ?? Buffer.alloc(0)
    totalBytes += data.length
    if (totalBytes > MAX_TOTAL_FILE_BYTES) {
      return {
        files: [],
        error: `Project files exceed the ${Math.round(MAX_TOTAL_FILE_BYTES / (1024 * 1024))} MB total limit.`
      }
    }
    decoded.push({ path, data })
  }
  return { files: decoded }
}

function openSftp(client: Client): Promise<SFTPWrapper> {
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

function sftpWriteFile(sftp: SFTPWrapper, target: string, data: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.writeFile(target, data, (error) => {
      if (error) reject(error)
      else resolve()
    })
  })
}

async function ensureRemoteDir(sftp: SFTPWrapper, absolutePath: string): Promise<void> {
  const parts = absolutePath.split('/').filter(Boolean)
  let current = ''
  for (const part of parts) {
    current += `/${part}`
    if (await sftpExists(sftp, current)) continue
    try {
      await sftpMkdir(sftp, current)
    } catch (error) {
      // Another write may have created the directory first.
      if (!(await sftpExists(sftp, current))) throw error
    }
  }
}

async function uploadProjectFiles(
  deviceId: string,
  projectId: string,
  composeContent: string,
  files: DecodedFile[]
): Promise<string> {
  const client = getDeviceClient(deviceId)
  if (!client) throw new Error(offlineMessage(deviceId))

  const sftp = await openSftp(client)
  try {
    const home = await sftpRealpath(sftp, '.')
    const remoteDir = posix.join(home, '.fleet', 'projects', projectId)
    await ensureRemoteDir(sftp, remoteDir)
    await sftpWriteFile(
      sftp,
      posix.join(remoteDir, COMPOSE_FILE_NAME),
      Buffer.from(composeContent, 'utf8')
    )
    for (const file of files) {
      const target = posix.join(remoteDir, file.path)
      await ensureRemoteDir(sftp, posix.dirname(target))
      await sftpWriteFile(sftp, target, file.data)
    }
    return remoteDir
  } finally {
    sftp.end()
  }
}

function composeCommand(slug: string, remoteDir: string, args: string[]): string {
  return joinCommand([
    'docker',
    'compose',
    '--project-name',
    slug,
    '--project-directory',
    remoteDir,
    '--file',
    posix.join(remoteDir, COMPOSE_FILE_NAME),
    ...args
  ])
}

function runCompose(
  deviceId: string,
  slug: string,
  remoteDir: string,
  args: string[],
  timeoutMs: number
): Promise<SshExecResult> {
  return execOnDevice(deviceId, composeCommand(slug, remoteDir, args), { timeoutMs })
}

function composeOutput(result: SshExecResult): string {
  return [result.stdout?.trim(), result.stderr?.trim()].filter(Boolean).join('\n')
}

function composeError(result: SshExecResult, fallback: string): string {
  const detail = [result.stderr?.trim(), result.error?.trim(), result.stdout?.trim()]
    .filter(Boolean)
    .join('\n')
  return detail || fallback
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function toText(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed || undefined
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

function formatPorts(rawPorts: unknown, rawPublishers: unknown): string | undefined {
  const source = rawPorts ?? rawPublishers
  if (typeof source === 'string') return source.trim() || undefined
  if (!Array.isArray(source)) return undefined
  const parts: string[] = []
  for (const item of source) {
    if (!isRecord(item)) continue
    const target = toText(item.Target ?? item.TargetPort)
    if (!target) continue
    const published = toText(item.Published ?? item.PublishedPort)
    const protocol = toText(item.Protocol)
    const url = toText(item.URL)
    if (published && published !== '0') {
      const host = url && url !== '0.0.0.0' && url !== '::' ? `${url}:` : ''
      parts.push(`${host}${published}->${target}${protocol ? `/${protocol}` : ''}`)
    } else {
      parts.push(`${target}${protocol ? `/${protocol}` : ''}`)
    }
  }
  return parts.length > 0 ? parts.join(', ') : undefined
}

function parseComposePs(stdout: string | undefined): ComposeProjectService[] {
  const text = (stdout ?? '').trim()
  if (!text) return []
  const entries: Record<string, unknown>[] = []

  try {
    const parsed = JSON.parse(text) as unknown
    if (Array.isArray(parsed)) {
      for (const item of parsed) if (isRecord(item)) entries.push(item)
    } else if (isRecord(parsed)) {
      entries.push(parsed)
    }
  } catch {
    // Fall back to newline-delimited JSON (older Compose releases).
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (isRecord(parsed)) entries.push(parsed)
      } catch {
        // Skip malformed lines.
      }
    }
  }

  const services: ComposeProjectService[] = entries.map((raw) => {
    const service: ComposeProjectService = {
      name: toText(raw.Service) ?? toText(raw.Name) ?? 'service',
      state: (toText(raw.State) ?? '').toLowerCase()
    }
    const containerName = toText(raw.Name)
    if (containerName) service.containerName = containerName
    const status = toText(raw.Status)
    if (status) service.status = status
    const image = toText(raw.Image)
    if (image) service.image = image
    const health = toText(raw.Health)
    if (health) service.health = health
    const ports = formatPorts(raw.Ports, raw.Publishers)
    if (ports) service.ports = ports
    return service
  })

  return services.sort((a, b) => a.name.localeCompare(b.name))
}

export async function listComposeProjects(): Promise<ComposeProject[]> {
  const store = await readStore()
  return [...store.projects].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export async function deployComposeProject(
  request: ComposeProjectDeployRequest
): Promise<ProjectDeployResult> {
  const deviceId = request.deviceId?.trim()
  if (!deviceId) return { ok: false, error: 'Select a device for the project.' }

  const device = await getPairedDeviceById(deviceId)
  if (!device) return { ok: false, error: 'The selected device is no longer paired.' }

  if (!getDeviceClient(deviceId)) {
    return { ok: false, error: offlineMessage(deviceId) }
  }

  const name = (request.name ?? '').trim()
  if (!name) return { ok: false, error: 'Enter a project name.' }
  if (!PROJECT_NAME_PATTERN.test(name)) {
    return {
      ok: false,
      error:
        'Project names must start with a letter or digit and may contain letters, digits, spaces, periods, underscores and hyphens (80 characters max).'
    }
  }

  const composeContent = request.composeContent ?? ''
  if (!composeContent.trim()) {
    return { ok: false, error: 'Paste a Compose file or import one from disk.' }
  }
  if (composeContent.includes('\0')) {
    return { ok: false, error: 'The Compose file contains an unsupported character.' }
  }
  if (Buffer.byteLength(composeContent, 'utf8') > MAX_COMPOSE_BYTES) {
    return {
      ok: false,
      error: `The Compose file exceeds the ${Math.round(MAX_COMPOSE_BYTES / 1024)} KB limit.`
    }
  }

  const filesResult = validateFiles(request.files)
  if (filesResult.error) return { ok: false, error: filesResult.error }
  const decodedFiles = filesResult.files

  const environment = await checkDockerEnvironment(deviceId)
  if (environment.state === 'offline') {
    return { ok: false, error: offlineMessage(deviceId) }
  }
  if (!environment.dockerAvailable) {
    return { ok: false, error: environment.error ?? 'Docker is not available on this device.' }
  }
  if (!environment.composeAvailable) {
    return {
      ok: false,
      error:
        'Docker Compose is not available on this device. Install the Docker Compose plugin and try again.'
    }
  }

  const existing = await listComposeProjects()
  const id = randomUUID()
  const slug = uniqueSlug(name, deviceId, existing)

  let remoteDir: string
  try {
    remoteDir = await uploadProjectFiles(deviceId, id, composeContent, decodedFiles)
  } catch (error) {
    return {
      ok: false,
      error: `Unable to upload project files: ${
        error instanceof Error ? error.message : String(error)
      }`
    }
  }

  const upResult = await runCompose(
    deviceId,
    slug,
    remoteDir,
    ['up', '-d', '--remove-orphans'],
    COMPOSE_UP_TIMEOUT_MS
  )
  if (!upResult.ok || upResult.code !== 0) {
    // Best effort: tear down anything partially started and remove the uploaded
    // files so a failed deploy does not leave an orphaned project directory.
    await runCompose(deviceId, slug, remoteDir, ['down', '--remove-orphans'], 60_000).catch(
      () => undefined
    )
    await execOnDevice(deviceId, joinCommand(['rm', '-rf', '--', remoteDir]), {
      timeoutMs: 20_000
    }).catch(() => undefined)
    return {
      ok: false,
      error: composeError(upResult, 'Docker Compose could not start the project.')
    }
  }

  const now = nowIso()
  const project: ComposeProject = {
    id,
    name,
    slug,
    deviceId,
    remoteDir,
    composeFile: COMPOSE_FILE_NAME,
    files: [COMPOSE_FILE_NAME, ...decodedFiles.map((file) => file.path)].sort(),
    createdAt: now,
    updatedAt: now,
    lastDeployedAt: now
  }

  await withStoreLock(async () => {
    const store = await readStore()
    store.projects.push(project)
    await writeStore(store)
  })

  return { ok: true, project, output: composeOutput(upResult) }
}

export async function getComposeProjectStatus(
  projectId: string
): Promise<ProjectStatusResult> {
  const project = await getProjectById(projectId)
  if (!project) {
    return { ok: false, projectId, services: [], error: 'The project was not found.' }
  }
  if (!getDeviceClient(project.deviceId)) {
    return {
      ok: false,
      projectId,
      deviceId: project.deviceId,
      services: [],
      error: offlineMessage(project.deviceId)
    }
  }

  const result = await runCompose(
    project.deviceId,
    project.slug,
    project.remoteDir,
    ['ps', '--all', '--format', 'json'],
    COMPOSE_STATUS_TIMEOUT_MS
  )
  if (!result.ok || result.code !== 0) {
    return {
      ok: false,
      projectId,
      deviceId: project.deviceId,
      services: [],
      error: composeError(result, 'Unable to list the project services.')
    }
  }

  return {
    ok: true,
    projectId,
    deviceId: project.deviceId,
    services: parseComposePs(result.stdout)
  }
}

export async function composeProjectAction(
  request: ProjectActionRequest
): Promise<ProjectOperationResult> {
  if (!PROJECT_ACTIONS.includes(request.action)) {
    return { ok: false, error: 'Unsupported project action.' }
  }
  const project = await getProjectById(request.projectId)
  if (!project) return { ok: false, error: 'The project was not found.' }
  if (!getDeviceClient(project.deviceId)) {
    return { ok: false, error: offlineMessage(project.deviceId) }
  }

  const argsByAction: Record<ProjectAction, string[]> = {
    up: ['up', '-d', '--remove-orphans'],
    stop: ['stop'],
    restart: ['restart'],
    down: ['down', '--remove-orphans']
  }
  const timeoutMs =
    request.action === 'up' ? COMPOSE_UP_TIMEOUT_MS : COMPOSE_ACTION_TIMEOUT_MS

  const result = await runCompose(
    project.deviceId,
    project.slug,
    project.remoteDir,
    argsByAction[request.action],
    timeoutMs
  )
  if (!result.ok || result.code !== 0) {
    return {
      ok: false,
      error: composeError(result, `Docker Compose ${request.action} failed.`)
    }
  }

  let updated = project
  if (request.action === 'up') {
    const now = nowIso()
    updated = { ...project, updatedAt: now, lastDeployedAt: now }
    await withStoreLock(async () => {
      const store = await readStore()
      const index = store.projects.findIndex((item) => item.id === project.id)
      if (index >= 0) {
        store.projects[index] = updated
        await writeStore(store)
      }
    })
  }

  return { ok: true, project: updated, output: composeOutput(result) }
}

export async function getComposeProjectLogs(
  projectId: string,
  tail?: number
): Promise<ProjectLogsResult> {
  const project = await getProjectById(projectId)
  if (!project) return { ok: false, error: 'The project was not found.' }
  if (!getDeviceClient(project.deviceId)) {
    return { ok: false, error: offlineMessage(project.deviceId) }
  }

  const limit =
    typeof tail === 'number' && Number.isInteger(tail) && tail > 0
      ? Math.min(tail, MAX_LOGS_TAIL)
      : 200

  const result = await runCompose(
    project.deviceId,
    project.slug,
    project.remoteDir,
    ['logs', '--no-color', '--tail', String(limit)],
    COMPOSE_LOGS_TIMEOUT_MS
  )
  if (!result.ok || result.code !== 0) {
    return { ok: false, error: composeError(result, 'Unable to read the project logs.') }
  }

  return {
    ok: true,
    logs: [result.stdout?.trim(), result.stderr?.trim()]
      .filter(Boolean)
      .join('\n')
  }
}

export async function removeComposeProject(
  projectId: string
): Promise<ProjectOperationResult> {
  const project = await getProjectById(projectId)
  if (!project) return { ok: false, error: 'The project was not found.' }
  if (!getDeviceClient(project.deviceId)) {
    return { ok: false, error: offlineMessage(project.deviceId) }
  }

  const downResult = await runCompose(
    project.deviceId,
    project.slug,
    project.remoteDir,
    ['down', '--remove-orphans'],
    COMPOSE_ACTION_TIMEOUT_MS
  )
  if (!downResult.ok || downResult.code !== 0) {
    return {
      ok: false,
      error: composeError(downResult, 'Unable to stop the project before removing it.')
    }
  }

  // Remove the uploaded project directory. Named volumes stay intact because
  // `docker compose down` does not delete them without `--volumes`.
  await execOnDevice(
    project.deviceId,
    joinCommand(['rm', '-rf', '--', project.remoteDir]),
    { timeoutMs: 20_000 }
  ).catch(() => undefined)

  await withStoreLock(async () => {
    const store = await readStore()
    store.projects = store.projects.filter((item) => item.id !== projectId)
    await writeStore(store)
  })

  return { ok: true, output: composeOutput(downResult) }
}
