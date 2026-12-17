import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import type {
  ComposeProject,
  ComposeProjectFile,
  ComposeProjectService,
  DeviceConnectionStatus,
  DeviceSnapshot,
  PairedDevice,
  ProjectAction,
  ProjectStatusResult
} from '@shared/types'
import './containers.css'
import './projects.css'

const CONNECTION_LABEL: Record<DeviceConnectionStatus['state'], string> = {
  connecting: 'Connecting…',
  connected: 'Connected',
  offline: 'Offline',
  'auth-failed': 'Authentication failed',
  error: 'Connection error'
}

const COMPOSE_FILENAMES = new Set([
  'compose.yaml',
  'compose.yml',
  'docker-compose.yml',
  'docker-compose.yaml'
])
const MAX_COMPOSE_BYTES = 512 * 1024
const MAX_FILE_BYTES = 5 * 1024 * 1024
const MAX_TOTAL_FILE_BYTES = 25 * 1024 * 1024
const MAX_FILES = 200
const SKIPPED_PREFIXES = ['.git/', 'node_modules/']

interface ImportedFile {
  path: string
  size: number
  contentBase64: string
}

interface ProjectMessage {
  kind: 'error' | 'success'
  text: string
}

interface ProjectLogState {
  loading: boolean
  content: string
  error?: string
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  const chunkSize = 0x8000
  const chunks: string[] = []
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, bytes.length)
    let binary = ''
    for (let index = offset; index < end; index += 1) {
      binary += String.fromCharCode(bytes[index])
    }
    chunks.push(binary)
  }
  return btoa(chunks.join(''))
}

function serviceDotClass(service: ComposeProjectService): string {
  const state = service.state.toLowerCase()
  if (state === 'running') return 'running'
  if (state === 'restarting' || state === 'paused' || state === 'created') return 'pending'
  if (state === 'exited' || state === 'dead' || state === 'removing') return 'stopped'
  return ''
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

export function ProjectsView(): React.JSX.Element {
  const api = window.fleet as Partial<typeof window.fleet> | undefined

  const [devices, setDevices] = useState<PairedDevice[]>([])
  const [statuses, setStatuses] = useState<Record<string, DeviceConnectionStatus>>({})
  const [selectedDeviceId, setSelectedDeviceId] = useState('')
  const [projects, setProjects] = useState<ComposeProject[]>([])
  const [projectsError, setProjectsError] = useState('')
  const [projectStatuses, setProjectStatuses] = useState<Record<string, ProjectStatusResult>>({})

  const [name, setName] = useState('')
  const [composeContent, setComposeContent] = useState('')
  const [importedFiles, setImportedFiles] = useState<ImportedFile[]>([])
  const [importNote, setImportNote] = useState('')
  const [deploying, setDeploying] = useState(false)
  const [formError, setFormError] = useState('')
  const [formSuccess, setFormSuccess] = useState('')

  const [pending, setPending] = useState<{
    projectId: string
    action: ProjectAction | 'remove'
  } | null>(null)
  const [messages, setMessages] = useState<Record<string, ProjectMessage>>({})
  const [outputs, setOutputs] = useState<Record<string, string>>({})
  const [openLogs, setOpenLogs] = useState<Record<string, boolean>>({})
  const [logs, setLogs] = useState<Record<string, ProjectLogState>>({})

  const composeInputRef = useRef<HTMLInputElement | null>(null)
  const folderInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    let cancelled = false
    if (!api) {
      setDevices([])
      return
    }

    async function load(): Promise<void> {
      try {
        let snapshots: DeviceSnapshot[] = []
        if (typeof api!.getDeviceSnapshots === 'function') {
          snapshots = await api!.getDeviceSnapshots()
        } else if (typeof api!.getPairedDevices === 'function') {
          const paired = await api!.getPairedDevices()
          snapshots = paired.map((device) => ({
            device,
            status: {
              deviceId: device.id,
              state: 'offline' as const,
              since: new Date().toISOString(),
              attempt: 0
            }
          }))
        }
        if (cancelled) return
        setDevices(snapshots.map((snapshot) => snapshot.device))
        const next: Record<string, DeviceConnectionStatus> = {}
        for (const snapshot of snapshots) next[snapshot.device.id] = snapshot.status
        setStatuses(next)
        setSelectedDeviceId((previous) => {
          if (previous && snapshots.some((snapshot) => snapshot.device.id === previous)) {
            return previous
          }
          const connected = snapshots.find((snapshot) => snapshot.status.state === 'connected')
          return (connected ?? snapshots[0])?.device.id ?? ''
        })
      } catch (error) {
        if (!cancelled) setProjectsError(errorText(error, 'Unable to load paired devices.'))
      }
    }

    void load()

    const unsubscribers: (() => void)[] = []
    if (typeof api.onDeviceStatusChange === 'function') {
      unsubscribers.push(
        api.onDeviceStatusChange((status) => {
          if (cancelled) return
          setStatuses((previous) => ({ ...previous, [status.deviceId]: status }))
        })
      )
    }
    if (typeof api.onDeviceUpdated === 'function') {
      unsubscribers.push(
        api.onDeviceUpdated((device) => {
          if (cancelled) return
          setDevices((previous) =>
            previous.map((item) => (item.id === device.id ? device : item))
          )
        })
      )
    }

    return () => {
      cancelled = true
      for (const unsubscribe of unsubscribers) unsubscribe()
    }
  }, [api])

  useEffect(() => {
    let cancelled = false
    async function load(): Promise<void> {
      if (!api?.listComposeProjects) return
      try {
        const list = await api.listComposeProjects()
        if (cancelled) return
        setProjects(list)
        setProjectsError('')
      } catch (error) {
        if (!cancelled) setProjectsError(errorText(error, 'Unable to load projects.'))
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [api])

  const selectedDevice = devices.find((device) => device.id === selectedDeviceId)
  const selectedStatus = selectedDeviceId ? statuses[selectedDeviceId] : undefined
  const selectedConnected = selectedStatus?.state === 'connected'
  const deviceProjects = projects.filter((project) => project.deviceId === selectedDeviceId)

  async function refreshProjectStatus(projectId: string): Promise<void> {
    if (!api?.getComposeProjectStatus) return
    try {
      const result = await api.getComposeProjectStatus(projectId)
      setProjectStatuses((previous) => ({ ...previous, [projectId]: result }))
    } catch (error) {
      setProjectStatuses((previous) => ({
        ...previous,
        [projectId]: {
          ok: false,
          projectId,
          services: [],
          error: errorText(error, 'Unable to check the project services.')
        }
      }))
    }
  }

  useEffect(() => {
    if (!selectedConnected) return
    const targetProjects = projects.filter((project) => project.deviceId === selectedDeviceId)
    if (targetProjects.length === 0) return
    let cancelled = false

    async function poll(): Promise<void> {
      if (!api?.getComposeProjectStatus) return
      for (const project of targetProjects) {
        if (cancelled) return
        try {
          const result = await api.getComposeProjectStatus(project.id)
          if (cancelled) return
          setProjectStatuses((previous) => ({ ...previous, [project.id]: result }))
        } catch {
          // Polling failures are reflected on the next refresh.
        }
      }
    }

    void poll()
    const timer = setInterval(() => {
      void poll()
    }, 8000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [api, projects, selectedConnected, selectedDeviceId])

  async function handleComposeFileChange(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (file.size > MAX_COMPOSE_BYTES) {
      setFormError('The Compose file exceeds the 512 KB limit.')
      return
    }
    try {
      const text = await file.text()
      setComposeContent(text)
      setImportedFiles([])
      setImportNote(`Loaded ${file.name}.`)
      setFormError('')
    } catch (error) {
      setFormError(errorText(error, 'Unable to read the Compose file.'))
    }
  }

  async function handleFolderChange(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const fileList = Array.from(event.target.files ?? [])
    event.target.value = ''
    if (fileList.length === 0) return

    setFormError('')
    setImportNote('')

    let composeFile: File | null = null
    let composePath = ''
    const others: { path: string; file: File }[] = []
    let totalBytes = 0

    for (const file of fileList) {
      const relative = (file.webkitRelativePath || file.name).replace(/\\/g, '/')
      const slash = relative.indexOf('/')
      const path = slash === -1 ? relative : relative.slice(slash + 1)
      if (!path) continue
      if (SKIPPED_PREFIXES.some((prefix) => path.startsWith(prefix))) continue
      if (path === '.DS_Store' || path.endsWith('/.DS_Store')) continue

      const lower = path.toLowerCase()
      if (!path.includes('/') && COMPOSE_FILENAMES.has(lower)) {
        if (!composeFile || lower === 'compose.yaml') {
          composeFile = file
          composePath = path
        }
        continue
      }

      if (file.size > MAX_FILE_BYTES) {
        setFormError(`“${path}” exceeds the 5 MB per-file limit.`)
        return
      }
      totalBytes += file.size
      if (totalBytes > MAX_TOTAL_FILE_BYTES) {
        setFormError('The folder exceeds the 25 MB total file limit.')
        return
      }
      if (others.length >= MAX_FILES) {
        setFormError(`The folder contains more than ${MAX_FILES} files.`)
        return
      }
      others.push({ path, file })
    }

    if (!composeFile) {
      setFormError(
        'No Compose file (compose.yaml, compose.yml, docker-compose.yml or docker-compose.yaml) was found at the root of the folder.'
      )
      return
    }
    if (composeFile.size > MAX_COMPOSE_BYTES) {
      setFormError('The Compose file exceeds the 512 KB limit.')
      return
    }

    try {
      const composeText = await composeFile.text()
      const imported: ImportedFile[] = []
      for (const item of others) {
        const buffer = await item.file.arrayBuffer()
        imported.push({
          path: item.path,
          size: item.file.size,
          contentBase64: arrayBufferToBase64(buffer)
        })
      }
      setComposeContent(composeText)
      setImportedFiles(imported)
      setImportNote(
        `Imported ${composePath} and ${imported.length} additional file${
          imported.length === 1 ? '' : 's'
        }.`
      )
    } catch (error) {
      setFormError(errorText(error, 'Unable to read the project folder.'))
    }
  }

  async function handleDeploy(event: FormEvent): Promise<void> {
    event.preventDefault()
    if (deploying) return
    if (!api?.deployComposeProject) {
      setFormError('Restart Fleet to load project deployment.')
      return
    }
    if (!selectedDeviceId) {
      setFormError('Select a device for the project.')
      return
    }
    const trimmedName = name.trim()
    if (!trimmedName) {
      setFormError('Enter a project name.')
      return
    }
    if (!composeContent.trim()) {
      setFormError('Paste a Compose file or import one from disk.')
      return
    }

    setDeploying(true)
    setFormError('')
    setFormSuccess('')
    try {
      const files: ComposeProjectFile[] = importedFiles.map((file) => ({
        path: file.path,
        contentBase64: file.contentBase64
      }))
      const result = await api.deployComposeProject({
        deviceId: selectedDeviceId,
        name: trimmedName,
        composeContent,
        files
      })
      if (!result.ok || !result.project) {
        setFormError(result.error ?? 'Unable to deploy the project.')
        return
      }

      const project = result.project
      setProjects((previous) => [project, ...previous.filter((item) => item.id !== project.id)])
      setMessages((previous) => ({
        ...previous,
        [project.id]: { kind: 'success', text: `Project “${project.name}” is deployed.` }
      }))
      if (result.output?.trim()) {
        setOutputs((previous) => ({ ...previous, [project.id]: result.output!.trim() }))
      }
      setName('')
      setComposeContent('')
      setImportedFiles([])
      setImportNote('')
      setFormSuccess(
        `Project “${project.name}” was uploaded to ${selectedDevice?.name ?? 'the device'} and started.`
      )
      void refreshProjectStatus(project.id)
    } catch (error) {
      setFormError(errorText(error, 'Unable to deploy the project.'))
    } finally {
      setDeploying(false)
    }
  }

  async function loadLogs(projectId: string): Promise<void> {
    if (!api?.getComposeProjectLogs) return
    setLogs((previous) => ({
      ...previous,
      [projectId]: {
        loading: true,
        content: previous[projectId]?.content ?? '',
        error: undefined
      }
    }))
    try {
      const result = await api.getComposeProjectLogs(projectId, 200)
      if (!result.ok) {
        setLogs((previous) => ({
          ...previous,
          [projectId]: {
            loading: false,
            content: '',
            error: result.error ?? 'Unable to read the project logs.'
          }
        }))
        return
      }
      setLogs((previous) => ({
        ...previous,
        [projectId]: { loading: false, content: result.logs ?? '' }
      }))
    } catch (error) {
      setLogs((previous) => ({
        ...previous,
        [projectId]: {
          loading: false,
          content: '',
          error: errorText(error, 'Unable to read the project logs.')
        }
      }))
    }
  }

  function toggleLogs(projectId: string): void {
    const next = !openLogs[projectId]
    setOpenLogs((previous) => ({ ...previous, [projectId]: next }))
    if (next) void loadLogs(projectId)
  }

  async function runProjectAction(
    project: ComposeProject,
    action: ProjectAction
  ): Promise<void> {
    if (!api?.composeProjectAction || pending) return
    if (action === 'down') {
      const confirmed = window.confirm(
        `Stop and remove the containers for “${project.name}”?\n\nNamed volumes are kept.`
      )
      if (!confirmed) return
    }
    setPending({ projectId: project.id, action })
    setMessages((previous) => {
      const next = { ...previous }
      delete next[project.id]
      return next
    })
    try {
      const result = await api.composeProjectAction({ projectId: project.id, action })
      if (!result.ok) {
        setMessages((previous) => ({
          ...previous,
          [project.id]: {
            kind: 'error',
            text: result.error ?? `Unable to run Compose ${action}.`
          }
        }))
        return
      }
      setMessages((previous) => ({
        ...previous,
        [project.id]: { kind: 'success', text: `Compose ${action} completed.` }
      }))
      if (result.output?.trim()) {
        setOutputs((previous) => ({
          ...previous,
          [project.id]: result.output!.trim()
        }))
      }
      if (result.project) {
        setProjects((previous) =>
          previous.map((item) => (item.id === project.id ? result.project! : item))
        )
      }
      await refreshProjectStatus(project.id)
      if (openLogs[project.id]) void loadLogs(project.id)
    } catch (error) {
      setMessages((previous) => ({
        ...previous,
        [project.id]: {
          kind: 'error',
          text: errorText(error, `Unable to run Compose ${action}.`)
        }
      }))
    } finally {
      setPending(null)
    }
  }

  async function removeProject(project: ComposeProject): Promise<void> {
    if (!api?.removeComposeProject || pending) return
    const confirmed = window.confirm(
      `Remove project “${project.name}”?\n\nFleet will stop and remove its containers, delete the uploaded project files from the device, and forget the project. Named volumes are kept.`
    )
    if (!confirmed) return
    setPending({ projectId: project.id, action: 'remove' })
    setMessages((previous) => {
      const next = { ...previous }
      delete next[project.id]
      return next
    })
    try {
      const result = await api.removeComposeProject(project.id)
      if (!result.ok) {
        setMessages((previous) => ({
          ...previous,
          [project.id]: {
            kind: 'error',
            text: result.error ?? 'Unable to remove the project.'
          }
        }))
        return
      }
      setProjects((previous) => previous.filter((item) => item.id !== project.id))
      setProjectStatuses((previous) => {
        const next = { ...previous }
        delete next[project.id]
        return next
      })
      setOutputs((previous) => {
        const next = { ...previous }
        delete next[project.id]
        return next
      })
      setLogs((previous) => {
        const next = { ...previous }
        delete next[project.id]
        return next
      })
      setOpenLogs((previous) => {
        const next = { ...previous }
        delete next[project.id]
        return next
      })
      setMessages((previous) => {
        const next = { ...previous }
        delete next[project.id]
        return next
      })
    } catch (error) {
      setMessages((previous) => ({
        ...previous,
        [project.id]: {
          kind: 'error',
          text: errorText(error, 'Unable to remove the project.')
        }
      }))
    } finally {
      setPending(null)
    }
  }

  return (
    <div className="containers-view projects-view">
      <header className="containers-head">
        <div className="eyebrow">Projects</div>
        <h1>Deploy a Compose project</h1>
        <p>
          Upload a Docker Compose project to one connected device. Compose creates a private
          network for the project, so services can reach each other by name (for example
          <code> redis</code>).
        </p>
      </header>

      {devices.length === 0 ? (
        <div className="containers-empty">
          <h2>No devices paired yet</h2>
          <p>Pair a device in Devices before deploying a project.</p>
        </div>
      ) : (
        <>
          <section className="containers-toolbar">
            <label className="containers-field containers-device-select">
              <span>Target device</span>
              <select
                value={selectedDeviceId}
                onChange={(event) => {
                  setSelectedDeviceId(event.target.value)
                  setFormError('')
                  setFormSuccess('')
                }}
              >
                {devices.map((device) => {
                  const state = statuses[device.id]?.state
                  const stateLabel = state ? ` · ${CONNECTION_LABEL[state]}` : ''
                  return (
                    <option key={device.id} value={device.id}>
                      {device.name} ({device.address}){stateLabel}
                    </option>
                  )
                })}
              </select>
            </label>

            <div className="containers-connection">
              <i
                className={`container-conn-dot ${selectedStatus?.state ?? 'offline'}`}
                aria-hidden="true"
              />
              <span>
                {selectedStatus ? CONNECTION_LABEL[selectedStatus.state] : 'Unknown'}
                {selectedDevice ? ` · ${selectedDevice.os ?? 'SSH host'}` : ''}
              </span>
            </div>
          </section>

          {!selectedConnected && (
            <div className="docker-warning">
              <b>The selected device is not connected.</b>
              <p>Reconnect to it in the Devices view before deploying projects.</p>
            </div>
          )}

          {projectsError && (
            <p className="containers-error" role="alert">
              {projectsError}
            </p>
          )}

          <div className="containers-grid">
            <section className="containers-card provision-card">
              <div className="eyebrow">New project</div>
              <h2>Compose project</h2>

              <form className="containers-form" onSubmit={(event) => void handleDeploy(event)}>
                <label className="containers-field">
                  <span>Project name</span>
                  <input
                    type="text"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    placeholder="my-app"
                    disabled={deploying}
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                  />
                </label>

                <div className="projects-import-actions">
                  <button
                    className="containers-btn secondary small"
                    type="button"
                    onClick={() => composeInputRef.current?.click()}
                    disabled={deploying}
                  >
                    Choose Compose file
                  </button>
                  <button
                    className="containers-btn secondary small"
                    type="button"
                    onClick={() => folderInputRef.current?.click()}
                    disabled={deploying}
                  >
                    Choose project folder
                  </button>
                  <input
                    ref={composeInputRef}
                    className="projects-file-input"
                    type="file"
                    accept=".yml,.yaml"
                    onChange={(event) => void handleComposeFileChange(event)}
                  />
                  <input
                    ref={folderInputRef}
                    className="projects-file-input"
                    type="file"
                    multiple
                    {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
                    onChange={(event) => void handleFolderChange(event)}
                  />
                </div>

                {importNote && <p className="projects-import-note">{importNote}</p>}
                {importedFiles.length > 0 && (
                  <div className="projects-file-list">
                    {importedFiles.map((file) => (
                      <span key={file.path}>
                        {file.path} · {formatBytes(file.size)}
                      </span>
                    ))}
                  </div>
                )}

                <label className="containers-field">
                  <span>Compose YAML</span>
                  <textarea
                    className="projects-compose-input"
                    value={composeContent}
                    onChange={(event) => setComposeContent(event.target.value)}
                    placeholder={
                      'services:\n  redis:\n    image: redis:7-alpine\n  app:\n    image: nginx:alpine\n    depends_on:\n      - redis'
                    }
                    rows={12}
                    disabled={deploying}
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                  />
                  <small>
                    Relative paths in the Compose file resolve inside the uploaded project
                    folder. Import a folder to include build contexts and mounted config files.
                  </small>
                </label>

                {formError && (
                  <p className="containers-error" role="alert">
                    {formError}
                  </p>
                )}
                {formSuccess && (
                  <p className="containers-success" role="status">
                    {formSuccess}
                  </p>
                )}

                <button
                  className="containers-btn primary"
                  type="submit"
                  disabled={deploying || !selectedConnected || !name.trim() || !composeContent.trim()}
                >
                  {deploying ? 'Uploading and starting…' : 'Deploy project'}
                </button>
              </form>
            </section>

            <section className="containers-card containers-list-card">
              <div className="containers-list-head">
                <div>
                  <div className="eyebrow">Projects</div>
                  <h2>{selectedDevice ? selectedDevice.name : 'Device'}</h2>
                </div>
              </div>

              {deviceProjects.length === 0 ? (
                <p className="containers-muted">
                  No Compose projects deployed to this device yet.
                </p>
              ) : (
                <div className="container-list">
                  {deviceProjects.map((project) => {
                    const status = projectStatuses[project.id]
                    const message = messages[project.id]
                    const logState = logs[project.id]
                    const logsVisible = Boolean(openLogs[project.id])
                    const busy = pending?.projectId === project.id
                    const canAct = selectedConnected && !busy
                    return (
                      <article className="container-card" key={project.id}>
                        <div className="container-card-head">
                          <div className="container-title">
                            <h3>{project.name}</h3>
                            <p>
                              compose project {project.slug} · {project.files.length} file
                              {project.files.length === 1 ? '' : 's'} · updated{' '}
                              {new Date(project.updatedAt).toLocaleString()}
                            </p>
                          </div>
                        </div>

                        <div className="projects-services">
                          {!status ? (
                            <p className="containers-muted">Checking services…</p>
                          ) : status.error ? (
                            <p className="containers-error">{status.error}</p>
                          ) : status.services.length === 0 ? (
                            <p className="containers-muted">
                              No service containers found. Use Up to start the project.
                            </p>
                          ) : (
                            <div className="project-service-list">
                              {status.services.map((service) => (
                                <div
                                  className="project-service-row"
                                  key={`${service.name}:${service.containerName ?? ''}`}
                                >
                                  <i
                                    className={`container-state-dot ${serviceDotClass(service)}`}
                                    aria-hidden="true"
                                  />
                                  <div>
                                    <b>{service.name}</b>
                                    <small>
                                      {service.status || service.state || 'unknown'}
                                      {service.health ? ` · health: ${service.health}` : ''}
                                      {service.image ? ` · ${service.image}` : ''}
                                      {service.ports ? ` · ${service.ports}` : ''}
                                    </small>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>

                        <div className="container-actions">
                          <button
                            className="containers-btn secondary small"
                            type="button"
                            disabled={!selectedConnected}
                            onClick={() => void refreshProjectStatus(project.id)}
                          >
                            Refresh
                          </button>
                          <button
                            className="containers-btn secondary small"
                            type="button"
                            disabled={!canAct}
                            onClick={() => void runProjectAction(project, 'up')}
                          >
                            Up
                          </button>
                          <button
                            className="containers-btn secondary small"
                            type="button"
                            disabled={!canAct}
                            onClick={() => void runProjectAction(project, 'stop')}
                          >
                            Stop
                          </button>
                          <button
                            className="containers-btn secondary small"
                            type="button"
                            disabled={!canAct}
                            onClick={() => void runProjectAction(project, 'restart')}
                          >
                            Restart
                          </button>
                          <button
                            className="containers-btn secondary small"
                            type="button"
                            disabled={!selectedConnected}
                            onClick={() => toggleLogs(project.id)}
                          >
                            {logsVisible ? 'Hide logs' : 'Logs'}
                          </button>
                          <button
                            className="containers-btn danger small"
                            type="button"
                            disabled={!canAct}
                            onClick={() => void runProjectAction(project, 'down')}
                          >
                            Down
                          </button>
                          <button
                            className="containers-btn danger small"
                            type="button"
                            disabled={!canAct}
                            onClick={() => void removeProject(project)}
                          >
                            Remove project
                          </button>
                        </div>

                        {message && (
                          <p
                            className={
                              message.kind === 'error' ? 'containers-error' : 'containers-success'
                            }
                          >
                            {message.text}
                          </p>
                        )}

                        {logsVisible && (
                          <div className="projects-logs">
                            <div className="projects-logs-head">
                              <span>Logs (last 200 lines)</span>
                              <button
                                className="containers-btn secondary small"
                                type="button"
                                disabled={Boolean(logState?.loading)}
                                onClick={() => void loadLogs(project.id)}
                              >
                                {logState?.loading ? 'Loading…' : 'Refresh logs'}
                              </button>
                            </div>
                            {logState?.error ? (
                              <p className="containers-error">{logState.error}</p>
                            ) : (
                              <pre className="projects-logs-body">
                                {logState?.content ||
                                  (logState?.loading ? 'Loading…' : 'No logs yet.')}
                              </pre>
                            )}
                          </div>
                        )}

                        {outputs[project.id] && (
                          <details className="projects-output">
                            <summary>Last Compose output</summary>
                            <pre>{outputs[project.id]}</pre>
                          </details>
                        )}
                      </article>
                    )
                  })}
                </div>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  )
}
