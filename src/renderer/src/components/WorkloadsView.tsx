import { useEffect, useRef, useState, type FormEvent } from 'react'
import type {
  ContainerEnvVar,
  ContainerPortMapping,
  ContainerRestartPolicy,
  ContainerVolume,
  OverlayNetworkInfo,
  WorkloadAction,
  WorkloadDiagnosisResult,
  WorkloadsOverview,
  WorkloadResourceSummary,
  WorkloadServiceSpec,
  WorkloadServiceView,
  WorkloadSpec,
  WorkloadView
} from '@shared/types'
import './containers.css'
import './workloads.css'

interface ServiceDraft {
  key: string
  name: string
  image: string
  dependsOn: string
  cpus: string
  memoryMb: string
  command: string
  healthcheck: string
  network: string
  networkAlias: string
  placementDeviceId: string
  requiredArch: string
  restartPolicy: string
  stateful: boolean
  envText: string
  portsText: string
  volumesText: string
}

interface WorkloadMessage {
  kind: 'error' | 'success'
  text: string
}

interface LogState {
  loading: boolean
  content: string
  error?: string
}

interface DiagnosisState {
  loading: boolean
  result?: WorkloadDiagnosisResult
  error?: string
}

let draftCounter = 0

function newServiceDraft(template?: Partial<ServiceDraft>): ServiceDraft {
  draftCounter += 1
  return {
    key: `service-${draftCounter}`,
    name: '',
    image: '',
    dependsOn: '',
    cpus: '',
    memoryMb: '',
    command: '',
    healthcheck: '',
    network: '',
    networkAlias: '',
    placementDeviceId: '',
    requiredArch: '',
    restartPolicy: 'unless-stopped',
    stateful: false,
    envText: '',
    portsText: '',
    volumesText: '',
    ...template
  }
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

function formatMb(value?: number): string {
  if (value === undefined) return '—'
  if (value >= 1024) return `${(value / 1024).toFixed(1)} GB`
  return `${Math.round(value)} MB`
}

function parseEnvLines(text: string): { values: ContainerEnvVar[]; error?: string } {
  const values: ContainerEnvVar[] = []
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim()
    if (!line || line.startsWith('#')) continue
    const separator = line.indexOf('=')
    if (separator <= 0) {
      return { values, error: `Environment line ${index + 1} must look like KEY=value.` }
    }
    const key = line.slice(0, separator).trim()
    const value = line.slice(separator + 1)
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      return {
        values,
        error: `Environment line ${index + 1}: “${key}” is not a valid variable name.`
      }
    }
    values.push({ key, value })
  }
  return { values }
}

function parsePortLines(text: string): { values: ContainerPortMapping[]; error?: string } {
  const values: ContainerPortMapping[] = []
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim()
    if (!line || line.startsWith('#')) continue
    let body = line
    let protocol: 'tcp' | 'udp' = 'tcp'
    const slash = body.lastIndexOf('/')
    if (slash !== -1) {
      const rawProtocol = body.slice(slash + 1).trim().toLowerCase()
      if (rawProtocol !== 'tcp' && rawProtocol !== 'udp') {
        return { values, error: `Port line ${index + 1}: protocol must be tcp or udp.` }
      }
      protocol = rawProtocol
      body = body.slice(0, slash)
    }
    const parts = body.split(':')
    let hostIp: string | undefined
    let hostRaw: string
    let containerRaw: string
    if (parts.length === 2) {
      ;[hostRaw, containerRaw] = parts
    } else if (parts.length === 3) {
      hostIp = parts[0].trim()
      hostRaw = parts[1]
      containerRaw = parts[2]
    } else {
      return {
        values,
        error: `Port line ${index + 1} must look like 8080:80 or 8080:80/udp.`
      }
    }
    const hostPort = Number.parseInt(hostRaw.trim(), 10)
    const containerPort = Number.parseInt(containerRaw.trim(), 10)
    if (
      !Number.isInteger(hostPort) ||
      !Number.isInteger(containerPort) ||
      hostPort < 1 ||
      hostPort > 65535 ||
      containerPort < 1 ||
      containerPort > 65535
    ) {
      return {
        values,
        error: `Port line ${index + 1}: ports must be between 1 and 65535.`
      }
    }
    const mapping: ContainerPortMapping = { hostPort, containerPort, protocol }
    if (hostIp) mapping.hostIp = hostIp
    values.push(mapping)
  }
  return { values }
}

function parseVolumeLines(text: string): { values: ContainerVolume[]; error?: string } {
  const values: ContainerVolume[] = []
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim()
    if (!line || line.startsWith('#')) continue
    const parts = line.split(':')
    if (parts.length < 2 || parts.length > 3) {
      return {
        values,
        error: `Volume line ${index + 1} must look like volume-name:/path or /host/path:/path.`
      }
    }
    const source = parts[0].trim()
    const target = parts[1].trim()
    if (!source || !target) {
      return { values, error: `Volume line ${index + 1} is incomplete.` }
    }
    if (!target.startsWith('/')) {
      return {
        values,
        error: `Volume line ${index + 1}: the container path must start with “/”.`
      }
    }
    let readOnly = false
    if (parts.length === 3) {
      const flag = parts[2].trim()
      if (flag !== 'ro') {
        return {
          values,
          error: `Volume line ${index + 1}: the only supported option is ro.`
        }
      }
      readOnly = true
    }
    const volume: ContainerVolume = { source, target }
    if (readOnly) volume.readOnly = true
    values.push(volume)
  }
  return { values }
}

function serviceStateTone(service: WorkloadServiceView): string {
  const state = service.state.toLowerCase()
  if (state === 'running') {
    if (service.health && service.health !== 'healthy' && service.health !== 'none') return 'pending'
    return 'running'
  }
  if (state === 'starting' || state === 'pending' || state === 'created') return 'pending'
  if (state === 'stopped') return 'stopped'
  if (state === 'offline' || state === 'exited' || state === 'dead' || state === 'missing') {
    return 'stopped'
  }
  return 'stopped'
}

function serviceStateLabel(service: WorkloadServiceView): string {
  const state = service.state || 'pending'
  if (state === 'running') {
    if (service.health && service.health !== 'none') return `running · ${service.health}`
    return 'running'
  }
  return state
}

function resourceLine(resource: WorkloadResourceSummary): string {
  const cpu =
    resource.cores !== undefined
      ? `${resource.availableCpus ?? '—'}/${resource.cores} CPUs free`
      : 'CPU unknown'
  const memory =
    resource.totalMemoryMb !== undefined
      ? `${formatMb(resource.availableMemoryMb)}/${formatMb(resource.totalMemoryMb)} memory free`
      : 'memory unknown'
  const disk =
    resource.freeDiskGb !== undefined ? `${resource.freeDiskGb} GB disk free` : 'disk unknown'
  return `${cpu} · ${memory} · ${disk}`
}

export function WorkloadsView(): React.JSX.Element {
  const api = window.fleet as Partial<typeof window.fleet> | undefined

  const [overview, setOverview] = useState<WorkloadsOverview | null>(null)
  const [overviewError, setOverviewError] = useState('')
  const [loading, setLoading] = useState(false)
  const [overlayNetworks, setOverlayNetworks] = useState<OverlayNetworkInfo[]>([])
  const [overlayNetworksError, setOverlayNetworksError] = useState('')

  const [workloadName, setWorkloadName] = useState('')
  const [serviceDrafts, setServiceDrafts] = useState<ServiceDraft[]>([newServiceDraft()])
  const [deploying, setDeploying] = useState(false)
  const [formError, setFormError] = useState('')
  const [formSuccess, setFormSuccess] = useState('')
  const [pendingAction, setPendingAction] = useState<{
    workloadId: string
    action: WorkloadAction | 'remove'
  } | null>(null)
  const [messages, setMessages] = useState<Record<string, WorkloadMessage>>({})
  const [openLogs, setOpenLogs] = useState<Record<string, boolean>>({})
  const [logs, setLogs] = useState<Record<string, LogState>>({})
  const [diagnoses, setDiagnoses] = useState<Record<string, DiagnosisState>>({})

  const requestCounter = useRef(0)

  async function refreshOverview(silent = false): Promise<void> {
    if (!api?.getWorkloadsOverview) {
      setOverviewError('Restart Fleet to load workload orchestration.')
      return
    }
    const requestId = requestCounter.current + 1
    requestCounter.current = requestId
    if (!silent) setLoading(true)
    try {
      const result = await api.getWorkloadsOverview()
      if (requestCounter.current !== requestId) return
      if (!result.ok || !result.overview) {
        setOverviewError(result.error ?? 'Unable to load workloads and device resources.')
        return
      }
      setOverview(result.overview)
      setOverviewError('')
    } catch (error) {
      if (requestCounter.current === requestId) {
        setOverviewError(errorText(error, 'Unable to load workloads and device resources.'))
      }
    } finally {
      if (!silent && requestCounter.current === requestId) setLoading(false)
    }
  }

  async function loadOverlayNetworks(): Promise<void> {
    if (!api?.getDeviceSnapshots || !api?.listOverlayNetworks) return
    try {
      const snapshots = await api.getDeviceSnapshots()
      const connected = snapshots.find((snapshot) => snapshot.status.state === 'connected')
      if (!connected) {
        setOverlayNetworks([])
        return
      }
      const result = await api.listOverlayNetworks(connected.device.id)
      if (result.ok) {
        setOverlayNetworks(result.networks)
        setOverlayNetworksError('')
      } else {
        setOverlayNetworks([])
        setOverlayNetworksError(result.error ?? '')
      }
    } catch {
      // Overlay network lookup is optional for single-device workloads.
    }
  }

  useEffect(() => {
    let cancelled = false
    if (!api) {
      setOverviewError('Restart Fleet to load workload orchestration.')
      return
    }
    void refreshOverview(false)
    void loadOverlayNetworks()

    const timer = setInterval(() => {
      if (!cancelled) void refreshOverview(true)
    }, 10_000)

    const unsubscribe = api.onWorkloadUpdated?.((event) => {
      if (cancelled) return
      setOverview((previous) => {
        if (!previous) return previous
        const workloads =
          event.workload === null
            ? previous.workloads.filter((workload) => workload.id !== event.workloadId)
            : previous.workloads.some((workload) => workload.id === event.workloadId)
              ? previous.workloads.map((workload) =>
                  workload.id === event.workloadId ? event.workload! : workload
                )
              : [event.workload, ...previous.workloads]
        return { ...previous, workloads }
      })
    })

    return () => {
      cancelled = true
      clearInterval(timer)
      unsubscribe?.()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api])

  function updateDraft(key: string, patch: Partial<ServiceDraft>): void {
    setServiceDrafts((previous) =>
      previous.map((draft) => (draft.key === key ? { ...draft, ...patch } : draft))
    )
  }

  function addService(): void {
    setServiceDrafts((previous) => [...previous, newServiceDraft()])
  }

  function removeService(key: string): void {
    setServiceDrafts((previous) =>
      previous.length > 1 ? previous.filter((draft) => draft.key !== key) : previous
    )
  }

  function loadExample(): void {
    const network = overlayNetworks[0]?.name ?? ''
    setWorkloadName('demo-app')
    setServiceDrafts([
      newServiceDraft({
        name: 'redis',
        image: 'redis:7-alpine',
        cpus: '0.5',
        memoryMb: '128',
        healthcheck: 'redis-cli ping',
        network,
        networkAlias: 'redis',
        stateful: true,
        volumesText: 'demo-redis-data:/data'
      }),
      newServiceDraft({
        name: 'api',
        image: 'redis:7-alpine',
        dependsOn: 'redis',
        cpus: '0.25',
        memoryMb: '64',
        command: 'while true; do redis-cli -h redis ping; sleep 5; done',
        network,
        networkAlias: 'api'
      })
    ])
    setFormError('')
    setFormSuccess('')
  }

  async function handleDeploy(event: FormEvent): Promise<void> {
    event.preventDefault()
    if (deploying) return
    if (!api?.createWorkload) {
      setFormError('Restart Fleet to load workload orchestration.')
      return
    }
    const trimmedName = workloadName.trim()
    if (!trimmedName) {
      setFormError('Enter a workload name.')
      return
    }
    if (serviceDrafts.length === 0) {
      setFormError('Add at least one service.')
      return
    }

    const services: WorkloadServiceSpec[] = []
    for (const draft of serviceDrafts) {
      const name = draft.name.trim()
      const image = draft.image.trim()
      if (!name) {
        setFormError('Every service needs a name.')
        return
      }
      if (!image) {
        setFormError(`Service “${name}” needs a Docker image.`)
        return
      }
      const service: WorkloadServiceSpec = { name, image }

      if (draft.cpus.trim()) {
        const cpus = Number(draft.cpus.trim())
        if (!Number.isFinite(cpus) || cpus <= 0) {
          setFormError(`Service “${name}”: CPU limit must be a positive number.`)
          return
        }
        service.cpus = cpus
      }
      if (draft.memoryMb.trim()) {
        const memoryMb = Number(draft.memoryMb.trim())
        if (!Number.isInteger(memoryMb) || memoryMb <= 0) {
          setFormError(`Service “${name}”: memory limit must be a whole number of megabytes.`)
          return
        }
        service.memoryMb = memoryMb
      }
      const envResult = parseEnvLines(draft.envText)
      if (envResult.error) {
        setFormError(`Service “${name}”: ${envResult.error}`)
        return
      }
      if (envResult.values.length > 0) service.env = envResult.values
      const portsResult = parsePortLines(draft.portsText)
      if (portsResult.error) {
        setFormError(`Service “${name}”: ${portsResult.error}`)
        return
      }
      if (portsResult.values.length > 0) service.ports = portsResult.values
      const volumesResult = parseVolumeLines(draft.volumesText)
      if (volumesResult.error) {
        setFormError(`Service “${name}”: ${volumesResult.error}`)
        return
      }
      if (volumesResult.values.length > 0) service.volumes = volumesResult.values

      const deps = [
        ...new Set(
          draft.dependsOn
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean)
        )
      ]
      if (deps.length > 0) service.dependsOn = deps
      if (draft.command.trim()) service.command = ['sh', '-c', draft.command.trim()]
      if (draft.healthcheck.trim()) service.healthcheck = { command: draft.healthcheck.trim() }
      if (draft.network.trim()) {
        service.network = { name: draft.network.trim() }
        if (draft.networkAlias.trim()) service.network.alias = draft.networkAlias.trim()
      }
      if (draft.stateful) service.stateful = true
      if (draft.placementDeviceId) service.placementDeviceId = draft.placementDeviceId
      if (draft.requiredArch) service.requiredArch = draft.requiredArch
      if (draft.restartPolicy) {
        service.restartPolicy = draft.restartPolicy as ContainerRestartPolicy
      }
      services.push(service)
    }

    const spec: WorkloadSpec = { name: trimmedName, services }
    setDeploying(true)
    setFormError('')
    setFormSuccess('')
    try {
      const result = await api.createWorkload({ spec })
      if (result.workload) {
        const created = result.workload
        setOverview((previous) =>
          previous
            ? {
                ...previous,
                workloads: [created, ...previous.workloads.filter((item) => item.id !== created.id)]
              }
            : previous
        )
        setMessages((previous) => ({
          ...previous,
          [created.id]: result.ok
            ? {
                kind: 'success',
                text: result.output?.trim() || `Workload “${created.name}” is deployed.`
              }
            : {
                kind: 'error',
                text: [result.error, result.output].filter(Boolean).join('\n') || 'Deployment failed.'
              }
        }))
      }
      if (!result.ok) {
        setFormError(result.error ?? 'Unable to deploy the workload.')
        return
      }
      setFormSuccess(
        result.output?.trim() || `Workload “${trimmedName}” was deployed and started.`
      )
      setWorkloadName('')
      setServiceDrafts([newServiceDraft()])
      void refreshOverview(true)
      void loadOverlayNetworks()
    } catch (error) {
      setFormError(errorText(error, 'Unable to deploy the workload.'))
    } finally {
      setDeploying(false)
    }
  }

  async function runAction(workload: WorkloadView, action: WorkloadAction): Promise<void> {
    if (!api?.workloadAction || pendingAction) return
    if (action === 'remove') {
      const confirmed = window.confirm(
        `Remove workload “${workload.name}”?\n\nFleet will stop and remove its containers. Named volumes are kept.`
      )
      if (!confirmed) return
    }
    setPendingAction({ workloadId: workload.id, action })
    setMessages((previous) => {
      const next = { ...previous }
      delete next[workload.id]
      return next
    })
    try {
      const result = await api.workloadAction({
        workloadId: workload.id,
        action,
        confirmed: action === 'remove'
      })
      if (action === 'remove' && (result.ok || result.removedId)) {
        setOverview((previous) =>
          previous
            ? {
                ...previous,
                workloads: previous.workloads.filter((item) => item.id !== workload.id)
              }
            : previous
        )
        setFormSuccess(`Workload “${workload.name}” was removed.`)
      } else if (result.workload) {
        const updated = result.workload
        setOverview((previous) =>
          previous
            ? {
                ...previous,
                workloads: previous.workloads.map((item) =>
                  item.id === updated.id ? updated : item
                )
              }
            : previous
        )
        if (!result.ok) {
          setMessages((previous) => ({
            ...previous,
            [workload.id]: {
              kind: 'error',
              text:
                [result.error, result.output].filter(Boolean).join('\n') ||
                `Unable to ${action} the workload.`
            }
          }))
          return
        }
        if (result.output?.trim()) {
          setMessages((previous) => ({
            ...previous,
            [workload.id]: { kind: 'success', text: result.output!.trim() }
          }))
        }
      } else if (!result.ok) {
        setMessages((previous) => ({
          ...previous,
          [workload.id]: {
            kind: 'error',
            text: result.error ?? `Unable to ${action} the workload.`
          }
        }))
        return
      }
      void refreshOverview(true)
    } catch (error) {
      setMessages((previous) => ({
        ...previous,
        [workload.id]: {
          kind: 'error',
          text: errorText(error, `Unable to ${action} the workload.`)
        }
      }))
    } finally {
      setPendingAction(null)
    }
  }

  async function loadServiceLogs(
    workload: WorkloadView,
    service: WorkloadServiceView
  ): Promise<void> {
    if (!api?.getContainerLogs || !service.deviceId || !service.containerId) return
    const key = `${workload.id}:${service.name}`
    setLogs((previous) => ({
      ...previous,
      [key]: { loading: true, content: previous[key]?.content ?? '', error: undefined }
    }))
    try {
      const result = await api.getContainerLogs(service.deviceId, service.containerId, 150)
      if (!result.ok) {
        setLogs((previous) => ({
          ...previous,
          [key]: { loading: false, content: result.logs ?? '', error: result.error ?? 'Unable to read logs.' }
        }))
        return
      }
      setLogs((previous) => ({
        ...previous,
        [key]: { loading: false, content: result.logs ?? '' }
      }))
    } catch (error) {
      setLogs((previous) => ({
        ...previous,
        [key]: { loading: false, content: '', error: errorText(error, 'Unable to read logs.') }
      }))
    }
  }

  function toggleLogs(workload: WorkloadView, service: WorkloadServiceView): void {
    const key = `${workload.id}:${service.name}`
    const next = !openLogs[key]
    setOpenLogs((previous) => ({ ...previous, [key]: next }))
    if (next) void loadServiceLogs(workload, service)
  }

  async function diagnoseService(
    workload: WorkloadView,
    service: WorkloadServiceView
  ): Promise<void> {
    if (!api?.diagnoseWorkloadService) return
    const key = `${workload.id}:${service.name}`
    setDiagnoses((previous) => ({
      ...previous,
      [key]: { loading: true, result: previous[key]?.result }
    }))
    try {
      const result = await api.diagnoseWorkloadService({
        workloadId: workload.id,
        serviceName: service.name
      })
      setDiagnoses((previous) => ({
        ...previous,
        [key]: result.ok
          ? { loading: false, result }
          : { loading: false, error: result.error ?? 'Unable to get an AI diagnosis.' }
      }))
    } catch (error) {
      setDiagnoses((previous) => ({
        ...previous,
        [key]: { loading: false, error: errorText(error, 'Unable to get an AI diagnosis.') }
      }))
    }
  }

  const resources = overview?.resources ?? []
  const workloads = overview?.workloads ?? []

  return (
    <div className="containers-view workloads-view">
      <header className="containers-head">
        <div className="eyebrow">Workloads</div>
        <h1>Orchestrate workloads across devices</h1>
        <p>
          Define services with CPU and memory requests, dependencies and health checks. Fleet
          orders startup by the dependency graph, places services on compatible connected devices
          with enough unreserved capacity, and reconciles the desired state over time. Resource
          reservations are bookkeeping hints, not guaranteed CPU or memory isolation.
        </p>
      </header>

      {overviewError && (
        <p className="containers-error" role="alert">
          {overviewError}
        </p>
      )}

      <div className="workloads-top">
        <section className="containers-card">
          <div className="workloads-card-head">
            <div>
              <div className="eyebrow">New workload</div>
              <h2>Define services</h2>
            </div>
            <div className="workloads-head-actions">
              <button
                className="containers-btn secondary small"
                type="button"
                onClick={loadExample}
                disabled={deploying}
              >
                Load example
              </button>
              <button
                className="containers-btn secondary small"
                type="button"
                onClick={addService}
                disabled={deploying}
              >
                Add service
              </button>
            </div>
          </div>

          <form className="containers-form" onSubmit={(event) => void handleDeploy(event)}>
            <label className="containers-field">
              <span>Workload name</span>
              <input
                type="text"
                value={workloadName}
                onChange={(event) => setWorkloadName(event.target.value)}
                placeholder="my-app"
                spellCheck={false}
                autoCapitalize="none"
                autoCorrect="off"
                disabled={deploying}
              />
            </label>

            {overlayNetworks.length === 0 && (
              <p className="containers-network-note">
                No Swarm overlay networks available. Create one in Networks if services should
                communicate across devices.
                {overlayNetworksError ? ` (${overlayNetworksError})` : ''}
              </p>
            )}

            <div className="workloads-service-list">
              {serviceDrafts.map((draft, index) => (
                <div className="workload-service-editor" key={draft.key}>
                  <div className="workload-service-head">
                    <span>Service {index + 1}</span>
                    <button
                      className="workload-remove-service"
                      type="button"
                      onClick={() => removeService(draft.key)}
                      disabled={deploying || serviceDrafts.length <= 1}
                    >
                      Remove
                    </button>
                  </div>

                  <div className="workloads-row-2">
                    <label className="containers-field">
                      <span>Service name</span>
                      <input
                        type="text"
                        value={draft.name}
                        onChange={(event) => updateDraft(draft.key, { name: event.target.value })}
                        placeholder="api"
                        spellCheck={false}
                        autoCapitalize="none"
                        autoCorrect="off"
                        disabled={deploying}
                      />
                    </label>
                    <label className="containers-field">
                      <span>Image</span>
                      <input
                        type="text"
                        value={draft.image}
                        onChange={(event) => updateDraft(draft.key, { image: event.target.value })}
                        placeholder="redis:7-alpine"
                        spellCheck={false}
                        autoCapitalize="none"
                        autoCorrect="off"
                        disabled={deploying}
                      />
                    </label>
                  </div>

                  <div className="workloads-row-2">
                    <label className="containers-field">
                      <span>Depends on</span>
                      <input
                        type="text"
                        value={draft.dependsOn}
                        onChange={(event) =>
                          updateDraft(draft.key, { dependsOn: event.target.value })
                        }
                        placeholder="redis, database"
                        spellCheck={false}
                        autoCapitalize="none"
                        autoCorrect="off"
                        disabled={deploying}
                      />
                    </label>
                    <label className="containers-field">
                      <span>Placement</span>
                      <select
                        value={draft.placementDeviceId}
                        onChange={(event) =>
                          updateDraft(draft.key, { placementDeviceId: event.target.value })
                        }
                        disabled={deploying}
                      >
                        <option value="">Auto (scheduler chooses)</option>
                        {resources.map((resource) => (
                          <option key={resource.deviceId} value={resource.deviceId}>
                            {resource.name}
                            {resource.connected ? '' : ' · offline'}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>

                  <div className="workloads-row-3">
                    <label className="containers-field">
                      <span>CPU limit</span>
                      <input
                        type="text"
                        value={draft.cpus}
                        onChange={(event) => updateDraft(draft.key, { cpus: event.target.value })}
                        placeholder="0.5"
                        inputMode="decimal"
                        disabled={deploying}
                      />
                    </label>
                    <label className="containers-field">
                      <span>Memory MB</span>
                      <input
                        type="text"
                        value={draft.memoryMb}
                        onChange={(event) =>
                          updateDraft(draft.key, { memoryMb: event.target.value })
                        }
                        placeholder="128"
                        inputMode="numeric"
                        disabled={deploying}
                      />
                    </label>
                    <label className="containers-field">
                      <span>Require architecture</span>
                      <select
                        value={draft.requiredArch}
                        onChange={(event) =>
                          updateDraft(draft.key, { requiredArch: event.target.value })
                        }
                        disabled={deploying}
                      >
                        <option value="">Any</option>
                        <option value="amd64">amd64</option>
                        <option value="arm64">arm64</option>
                        <option value="armv7">armv7</option>
                      </select>
                    </label>
                  </div>

                  <div className="workloads-row-2">
                    <label className="containers-field">
                      <span>Overlay network</span>
                      <select
                        value={draft.network}
                        onChange={(event) =>
                          updateDraft(draft.key, { network: event.target.value })
                        }
                        disabled={deploying}
                      >
                        <option value="">None</option>
                        {overlayNetworks.map((network) => (
                          <option key={network.id} value={network.name}>
                            {network.name}
                            {network.encrypted ? ' · encrypted' : ''}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="containers-field">
                      <span>Network alias</span>
                      <input
                        type="text"
                        value={draft.networkAlias}
                        onChange={(event) =>
                          updateDraft(draft.key, { networkAlias: event.target.value })
                        }
                        placeholder={draft.name.trim() || 'service-name'}
                        spellCheck={false}
                        autoCapitalize="none"
                        autoCorrect="off"
                        disabled={deploying || !draft.network}
                      />
                    </label>
                  </div>

                  <div className="workloads-row-3">
                    <label className="containers-field">
                      <span>Health check command</span>
                      <input
                        type="text"
                        value={draft.healthcheck}
                        onChange={(event) =>
                          updateDraft(draft.key, { healthcheck: event.target.value })
                        }
                        placeholder="redis-cli ping"
                        spellCheck={false}
                        autoCapitalize="none"
                        autoCorrect="off"
                        disabled={deploying}
                      />
                    </label>
                    <label className="containers-field">
                      <span>Command (shell)</span>
                      <input
                        type="text"
                        value={draft.command}
                        onChange={(event) => updateDraft(draft.key, { command: event.target.value })}
                        placeholder="optional"
                        spellCheck={false}
                        autoCapitalize="none"
                        autoCorrect="off"
                        disabled={deploying}
                      />
                    </label>
                    <label className="containers-field">
                      <span>Restart policy</span>
                      <select
                        value={draft.restartPolicy}
                        onChange={(event) =>
                          updateDraft(draft.key, { restartPolicy: event.target.value })
                        }
                        disabled={deploying}
                      >
                        <option value="unless-stopped">Unless stopped</option>
                        <option value="always">Always</option>
                        <option value="on-failure">On failure</option>
                        <option value="no">Never</option>
                      </select>
                    </label>
                  </div>

                  <label className="swarm-checkbox">
                    <input
                      type="checkbox"
                      checked={draft.stateful}
                      onChange={(event) =>
                        updateDraft(draft.key, { stateful: event.target.checked })
                      }
                      disabled={deploying}
                    />
                    <span>Stateful (pinned to its host; no automatic failover)</span>
                  </label>

                  <details className="workload-advanced">
                    <summary>Environment, ports and volumes</summary>
                    <div className="workloads-row-3">
                      <label className="containers-field">
                        <span>Environment</span>
                        <textarea
                          value={draft.envText}
                          onChange={(event) =>
                            updateDraft(draft.key, { envText: event.target.value })
                          }
                          placeholder={'KEY=value'}
                          rows={2}
                          spellCheck={false}
                          disabled={deploying}
                        />
                      </label>
                      <label className="containers-field">
                        <span>Ports</span>
                        <textarea
                          value={draft.portsText}
                          onChange={(event) =>
                            updateDraft(draft.key, { portsText: event.target.value })
                          }
                          placeholder={'8080:80'}
                          rows={2}
                          spellCheck={false}
                          disabled={deploying}
                        />
                      </label>
                      <label className="containers-field">
                        <span>Volumes</span>
                        <textarea
                          value={draft.volumesText}
                          onChange={(event) =>
                            updateDraft(draft.key, { volumesText: event.target.value })
                          }
                          placeholder={'data:/data'}
                          rows={2}
                          spellCheck={false}
                          disabled={deploying}
                        />
                      </label>
                    </div>
                  </details>
                </div>
              ))}
            </div>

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
              disabled={deploying || !workloadName.trim()}
            >
              {deploying ? 'Scheduling and deploying…' : 'Deploy workload'}
            </button>
          </form>
        </section>

        <section className="containers-card">
          <div className="workloads-card-head">
            <div>
              <div className="eyebrow">Monitoring</div>
              <h2>Device resources</h2>
            </div>
            <button
              className="containers-btn secondary small"
              type="button"
              onClick={() => void refreshOverview(false)}
              disabled={loading}
            >
              {loading ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>

          <p className="workloads-note">
            Available capacity subtracts Fleet workload reservations from device totals. Docker
            limits are not guaranteed dedicated capacity, and existing container usage is shown
            separately.
          </p>

          {resources.length === 0 ? (
            <p className="containers-muted">
              {loading ? 'Reading device resources…' : 'No paired devices available.'}
            </p>
          ) : (
            <div className="workloads-resource-list">
              {resources.map((resource) => (
                <article className="workload-resource-card" key={resource.deviceId}>
                  <div className="workload-resource-head">
                    <i
                      className={`container-conn-dot ${
                        resource.connected ? 'connected' : resource.connectionState
                      }`}
                      aria-hidden="true"
                    />
                    <div>
                      <b>{resource.name}</b>
                      <small>
                        {resource.address}
                        {resource.arch ? ` · ${resource.arch}` : ''}
                        {resource.os ? ` · ${resource.os}` : ''}
                        {resource.dockerAvailable ? '' : ` · Docker ${resource.dockerState}`}
                      </small>
                    </div>
                  </div>
                  <div className="workload-resource-metrics">
                    <span>
                      CPU reserved <b>{resource.reservedCpus}</b>
                      {resource.cores !== undefined ? ` / ${resource.cores}` : ''}
                    </span>
                    <span>
                      Memory reserved <b>{formatMb(resource.reservedMemoryMb)}</b>
                      {resource.totalMemoryMb !== undefined
                        ? ` / ${formatMb(resource.totalMemoryMb)}`
                        : ''}
                    </span>
                    <span>{resourceLine(resource)}</span>
                  </div>
                  {resource.containers.length > 0 && (
                    <div className="workload-resource-containers">
                      {resource.containers.slice(0, 4).map((container) => (
                        <span key={container.name}>
                          {container.name}
                          {container.cpuPercent !== undefined
                            ? ` · ${container.cpuPercent.toFixed(1)}% CPU`
                            : ''}
                          {container.memoryUsage ? ` · ${container.memoryUsage}` : ''}
                        </span>
                      ))}
                      {resource.containers.length > 4 && (
                        <span>+{resource.containers.length - 4} more</span>
                      )}
                    </div>
                  )}
                </article>
              ))}
            </div>
          )}
        </section>
      </div>

      <section className="workloads-list-section">
        <div className="workloads-section-head">
          <div>
            <div className="eyebrow">Desired state</div>
            <h2>Workloads</h2>
          </div>
          {overview?.reconciledAt && (
            <span className="workloads-reconciled">
              Last reconciled {new Date(overview.reconciledAt).toLocaleTimeString()}
            </span>
          )}
        </div>

        {workloads.length === 0 ? (
          <p className="containers-muted">
            No workloads yet. Define services above and Fleet will schedule, start and reconcile
            them.
          </p>
        ) : (
          <div className="container-list">
            {workloads.map((workload) => {
              const message = messages[workload.id]
              const busy = pendingAction?.workloadId === workload.id
              const pendingLabel = busy ? pendingAction?.action : undefined
              const running = workload.desiredState === 'running'
              return (
                <article className="container-card workload-card" key={workload.id}>
                  <div className="container-card-head">
                    <div className="container-title">
                      <h3>
                        {workload.name}
                        <span className={`workload-state-badge ${workload.desiredState}`}>
                          {workload.desiredState}
                        </span>
                      </h3>
                      <p>
                        workload {workload.slug} · order {workload.order.join(' → ')} · updated{' '}
                        {new Date(workload.updatedAt).toLocaleString()}
                      </p>
                    </div>
                    <div className="workload-actions">
                      {running ? (
                        <>
                          <button
                            className="containers-btn secondary small"
                            type="button"
                            onClick={() => void runAction(workload, 'stop')}
                            disabled={busy}
                          >
                            {pendingLabel === 'stop' ? 'Stopping…' : 'Stop'}
                          </button>
                          <button
                            className="containers-btn secondary small"
                            type="button"
                            onClick={() => void runAction(workload, 'reconcile')}
                            disabled={busy}
                          >
                            {pendingLabel === 'reconcile' ? 'Reconciling…' : 'Reconcile'}
                          </button>
                        </>
                      ) : (
                        <button
                          className="containers-btn primary small"
                          type="button"
                          onClick={() => void runAction(workload, 'start')}
                          disabled={busy}
                        >
                          {pendingLabel === 'start' ? 'Starting…' : 'Start'}
                        </button>
                      )}
                      <button
                        className="containers-btn secondary small"
                        type="button"
                        onClick={() => void runAction(workload, 'remove')}
                        disabled={busy}
                      >
                        {pendingLabel === 'remove' ? 'Removing…' : 'Remove'}
                      </button>
                    </div>
                  </div>

                  {workload.lastError && (
                    <p className="containers-error workload-error" role="alert">
                      {workload.lastError}
                    </p>
                  )}
                  {workload.lastReconciledAt && (
                    <p className="workloads-timestamp">
                      Reconciled {new Date(workload.lastReconciledAt).toLocaleTimeString()}
                    </p>
                  )}

                  <div className="workload-services">
                    {workload.services.map((service) => {
                      const key = `${workload.id}:${service.name}`
                      const serviceLogs = logs[key]
                      const logsVisible = Boolean(openLogs[key])
                      const canShowLogs = Boolean(service.deviceId && service.containerId)
                      return (
                        <div className="workload-service" key={service.name}>
                          <div className="workload-service-row">
                            <i
                              className={`container-state-dot ${serviceStateTone(service)}`}
                              aria-hidden="true"
                            />
                            <div className="workload-service-info">
                              <b>
                                {service.name}
                                {service.stateful && (
                                  <span className="workload-chip">stateful</span>
                                )}
                                {service.network && (
                                  <span className="workload-chip">net {service.network}</span>
                                )}
                              </b>
                              <small>
                                {service.image} · {serviceStateLabel(service)} ·{' '}
                                {service.deviceName ?? 'unassigned'}
                                {service.dependsOn.length > 0
                                  ? ` · depends on ${service.dependsOn.join(', ')}`
                                  : ''}
                                {service.containerName ? ` · ${service.containerName}` : ''}
                                {service.restartCount
                                  ? ` · restarts ${service.restartCount}`
                                  : ''}
                              </small>
                              {service.lastError && (
                                <small className="workload-service-error">{service.lastError}</small>
                              )}
                              {service.decision && (
                                <details className="workload-decision">
                                  <summary>Why {service.deviceName ?? 'here'}?</summary>
                                  <p>{service.decision.reason}</p>
                                  <ul>
                                    {service.decision.candidates.map((candidate) => (
                                      <li key={candidate.deviceId}>
                                        <b>{candidate.deviceName}</b>
                                        {candidate.eligible ? ' · eligible' : ' · excluded'} —{' '}
                                        {candidate.reason}
                                      </li>
                                    ))}
                                  </ul>
                                </details>
                              )}
                            </div>
                            {canShowLogs && (
                              <button
                                className="containers-btn secondary small"
                                type="button"
                                onClick={() => toggleLogs(workload, service)}
                              >
                                {logsVisible ? 'Hide logs' : 'Logs'}
                              </button>
                            )}
                            <button
                              className="containers-btn secondary small"
                              type="button"
                              onClick={() => void diagnoseService(workload, service)}
                              disabled={Boolean(diagnoses[key]?.loading)}
                              title="Ask the configured local AI model for a recommendation"
                            >
                              {diagnoses[key]?.loading ? 'Diagnosing…' : 'Diagnose'}
                            </button>
                          </div>
                          {diagnoses[key] && !diagnoses[key]?.loading && (
                            <div className="workload-diagnosis" role="status">
                              {diagnoses[key].error && (
                                <p className="containers-error">{diagnoses[key].error}</p>
                              )}
                              {diagnoses[key].result?.recommendation && (
                                <>
                                  <div className="workload-diagnosis-head">
                                    <span
                                      className={`workload-diagnosis-severity ${diagnoses[key].result!.recommendation!.severity}`}
                                    >
                                      {diagnoses[key].result!.recommendation!.severity}
                                    </span>
                                    <b>AI recommendation (not applied)</b>
                                    {diagnoses[key].result?.model && (
                                      <small>
                                        {diagnoses[key].result!.model}
                                        {diagnoses[key].result?.latencyMs
                                          ? ` · ${diagnoses[key].result!.latencyMs} ms`
                                          : ''}
                                      </small>
                                    )}
                                  </div>
                                  <p>{diagnoses[key].result!.recommendation!.diagnosis}</p>
                                  {diagnoses[key].result!.recommendation!.evidence.length > 0 && (
                                    <ul>
                                      {diagnoses[key].result!.recommendation!.evidence.map(
                                        (item, index) => (
                                          <li key={index}>{item}</li>
                                        )
                                      )}
                                    </ul>
                                  )}
                                  <p className="workload-diagnosis-action">
                                    Suggested action:{' '}
                                    <b>{diagnoses[key].result!.recommendation!.recommendedAction}</b>
                                    {diagnoses[key].result!.recommendation!.parameters
                                      ?.cpus !== undefined &&
                                      ` · ${diagnoses[key].result!.recommendation!.parameters.cpus} CPU`}
                                    {diagnoses[key].result!.recommendation!.parameters
                                      ?.memoryMb !== undefined &&
                                      ` · ${diagnoses[key].result!.recommendation!.parameters.memoryMb} MB`}
                                    {diagnoses[key].result!.recommendation!.confidence !==
                                      undefined &&
                                      ` · confidence ${Math.round(
                                        diagnoses[key].result!.recommendation!.confidence! * 100
                                      )}%`}
                                  </p>
                                  <p className="workload-diagnosis-note">
                                    {diagnoses[key].result?.note ??
                                      'Recommendation only — Fleet did not apply any action.'}{' '}
                                    Use the workload actions above to apply changes manually.
                                  </p>
                                </>
                              )}
                            </div>
                          )}
                          {logsVisible && (
                            <div className="workload-logs">
                              <div className="workload-logs-head">
                                <span>{service.name} logs</span>
                                <button
                                  className="workload-logs-refresh"
                                  type="button"
                                  onClick={() => void loadServiceLogs(workload, service)}
                                  disabled={serviceLogs?.loading}
                                >
                                  {serviceLogs?.loading ? 'Loading…' : 'Refresh'}
                                </button>
                              </div>
                              {serviceLogs?.error ? (
                                <p className="containers-error">{serviceLogs.error}</p>
                              ) : (
                                <pre className="workload-logs-body">
                                  {serviceLogs?.loading
                                    ? 'Loading logs…'
                                    : serviceLogs?.content?.trim() || '(no logs yet)'}
                                </pre>
                              )}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>

                  {message && (
                    <p
                      className={
                        message.kind === 'error' ? 'containers-error' : 'containers-success'
                      }
                      role={message.kind === 'error' ? 'alert' : 'status'}
                    >
                      {message.text}
                    </p>
                  )}
                </article>
              )
            })}
          </div>
        )}
      </section>
    </div>
  )
}
