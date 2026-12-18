import { useEffect, useState, type FormEvent } from 'react'
import type {
  DeviceSnapshot,
  ManagedResourceAction,
  ManagedResourceView,
  OverlayNetworkInfo
} from '@shared/types'
import './containers.css'
import './resources.css'

interface ResourceMessage {
  kind: 'error' | 'success'
  text: string
}

interface SqlState {
  loading: boolean
  output: string
  error?: string
}

const RESOURCE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

function resourceTone(resource: ManagedResourceView): string {
  if (resource.state === 'running') {
    if (resource.health && resource.health !== 'healthy' && resource.health !== 'none') return 'pending'
    return 'running'
  }
  if (resource.state === 'starting' || resource.state === 'created' || resource.state === 'unknown') {
    return 'pending'
  }
  return 'stopped'
}

function deviceOptionLabel(device: DeviceSnapshot): string {
  const state = device.status.state
  const label =
    state === 'connected' ? 'Connected' : state === 'connecting' ? 'Connecting…' : 'Offline'
  return `${device.device.name} (${device.device.address}) · ${label}`
}

export function DatabasesView(): React.JSX.Element {
  const api = window.fleet as Partial<typeof window.fleet> | undefined

  const [resources, setResources] = useState<ManagedResourceView[]>([])
  const [loading, setLoading] = useState(false)
  const [overviewError, setOverviewError] = useState('')
  const [devices, setDevices] = useState<DeviceSnapshot[]>([])
  const [overlayNetworks, setOverlayNetworks] = useState<OverlayNetworkInfo[]>([])

  const [name, setName] = useState('')
  const [deviceId, setDeviceId] = useState('')
  const [networkName, setNetworkName] = useState('')
  const [networkAlias, setNetworkAlias] = useState('')
  const [cpus, setCpus] = useState('')
  const [memoryMb, setMemoryMb] = useState('')
  const [creating, setCreating] = useState(false)
  const [formError, setFormError] = useState('')
  const [formSuccess, setFormSuccess] = useState('')

  const [pending, setPending] = useState<{
    resourceId: string
    action: ManagedResourceAction | 'remove'
  } | null>(null)
  const [messages, setMessages] = useState<Record<string, ResourceMessage>>({})
  const [sqlOpen, setSqlOpen] = useState<Record<string, boolean>>({})
  const [sqlText, setSqlText] = useState<Record<string, string>>({})
  const [sqlStates, setSqlStates] = useState<Record<string, SqlState>>({})
  const [deleteConfirm, setDeleteConfirm] = useState<
    Record<string, { value: string; error?: string }>
  >({})
  const [copyNote, setCopyNote] = useState('')

  async function refreshResources(silent = false): Promise<void> {
    if (!api?.getResourcesOverview) {
      setOverviewError('Restart Fleet to load managed databases.')
      return
    }
    if (!silent) setLoading(true)
    try {
      const result = await api.getResourcesOverview()
      if (!result.ok) {
        setOverviewError(result.error ?? 'Unable to load managed resources.')
        return
      }
      setOverviewError('')
      setResources(result.resources.filter((resource) => resource.kind === 'postgres'))
    } catch (error) {
      if (!silent) setOverviewError(errorText(error, 'Unable to load managed resources.'))
    } finally {
      if (!silent) setLoading(false)
    }
  }

  async function loadDevicesAndNetworks(): Promise<void> {
    if (!api?.getDeviceSnapshots) return
    try {
      const snapshots = await api.getDeviceSnapshots()
      setDevices(snapshots)
      setDeviceId((previous) => {
        if (previous && snapshots.some((item) => item.device.id === previous)) return previous
        const connected = snapshots.find((item) => item.status.state === 'connected')
        return (connected ?? snapshots[0])?.device.id ?? ''
      })
      if (typeof api.listOverlayNetworks === 'function') {
        const connected = snapshots.find((item) => item.status.state === 'connected')
        if (connected) {
          const networks = await api.listOverlayNetworks(connected.device.id)
          if (networks.ok) setOverlayNetworks(networks.networks)
        }
      }
    } catch {
      // Device/network lookup is best effort; provisioning will report errors.
    }
  }

  useEffect(() => {
    let cancelled = false
    if (!api) {
      setOverviewError('Restart Fleet to load managed databases.')
      return
    }
    void refreshResources(false)
    void loadDevicesAndNetworks()
    const timer = setInterval(() => {
      if (!cancelled) void refreshResources(true)
    }, 8000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api])

  async function copyText(value: string, label: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(value)
      setCopyNote(`${label} copied to the clipboard.`)
    } catch {
      setCopyNote('Copy failed — select the text and copy it manually.')
    }
  }

  async function handleCreate(event: FormEvent): Promise<void> {
    event.preventDefault()
    if (creating) return
    if (!api?.createDatabase) {
      setFormError('Restart Fleet to load database provisioning.')
      return
    }
    const trimmedName = name.trim()
    if (!trimmedName) {
      setFormError('Enter a database name.')
      return
    }
    if (!RESOURCE_NAME_PATTERN.test(trimmedName)) {
      setFormError(
        'Names must start with a letter or digit and may contain letters, digits, spaces, periods, underscores and hyphens (64 characters max).'
      )
      return
    }
    if (!deviceId) {
      setFormError('Select a target device.')
      return
    }

    let cpusValue: number | undefined
    if (cpus.trim()) {
      const parsed = Number(cpus.trim())
      if (!Number.isFinite(parsed) || parsed <= 0) {
        setFormError('CPU limit must be a positive number.')
        return
      }
      cpusValue = parsed
    }
    let memoryValue: number | undefined
    if (memoryMb.trim()) {
      const parsed = Number(memoryMb.trim())
      if (!Number.isInteger(parsed) || parsed <= 0) {
        setFormError('Memory limit must be a positive whole number of megabytes.')
        return
      }
      memoryValue = parsed
    }

    setCreating(true)
    setFormError('')
    setFormSuccess('')
    try {
      const result = await api.createDatabase({
        name: trimmedName,
        deviceId,
        ...(networkName
          ? { networkName, ...(networkAlias.trim() ? { networkAlias: networkAlias.trim() } : {}) }
          : {}),
        ...(cpusValue !== undefined ? { cpus: cpusValue } : {}),
        ...(memoryValue !== undefined ? { memoryMb: memoryValue } : {})
      })
      if (!result.ok || !result.resource) {
        setFormError(result.error ?? 'Unable to provision the database.')
        return
      }
      const created = result.resource
      setResources((previous) => [created, ...previous.filter((item) => item.id !== created.id)])
      setFormSuccess(result.output ?? `Database “${created.name}” is running on ${created.deviceName}.`)
      setName('')
      setNetworkAlias('')
      void refreshResources(true)
    } catch (error) {
      setFormError(errorText(error, 'Unable to provision the database.'))
    } finally {
      setCreating(false)
    }
  }

  async function runAction(
    resource: ManagedResourceView,
    action: ManagedResourceAction | 'remove',
    confirmName?: string
  ): Promise<void> {
    if (!api?.resourceAction || pending) return
    if (action === 'remove' && !confirmName) return
    if (action === 'recreate') {
      const confirmed = window.confirm(
        `Recreate the container for “${resource.name}”?\n\nThe persistent volume “${resource.volumeName}” and credentials are preserved, so data survives. The database is briefly unavailable.`
      )
      if (!confirmed) return
    }
    setPending({ resourceId: resource.id, action })
    setMessages((previous) => {
      const next = { ...previous }
      delete next[resource.id]
      return next
    })
    try {
      const result = await api.resourceAction({
        resourceId: resource.id,
        action,
        ...(action === 'remove' ? { confirmed: true, confirmName } : {})
      })
      if (action === 'remove' && result.ok) {
        setResources((previous) => previous.filter((item) => item.id !== resource.id))
        setFormSuccess(`Database “${resource.name}” and its persistent data were deleted.`)
        return
      }
      if (result.resource) {
        const updated = result.resource
        setResources((previous) =>
          previous.map((item) => (item.id === updated.id ? updated : item))
        )
      }
      if (!result.ok) {
        setMessages((previous) => ({
          ...previous,
          [resource.id]: {
            kind: 'error',
            text: result.error ?? `Unable to ${action} the database.`
          }
        }))
        return
      }
      const label =
        action === 'recreate'
          ? `Recreated “${resource.name}” while preserving its data volume.`
          : `${action[0].toUpperCase()}${action.slice(1)} completed for “${resource.name}”.`
      setMessages((previous) => ({
        ...previous,
        [resource.id]: { kind: 'success', text: label }
      }))
      void refreshResources(true)
    } catch (error) {
      setMessages((previous) => ({
        ...previous,
        [resource.id]: {
          kind: 'error',
          text: errorText(error, `Unable to ${action} the database.`)
        }
      }))
    } finally {
      setPending(null)
    }
  }

  async function runSql(resource: ManagedResourceView): Promise<void> {
    if (!api?.runDatabaseSql) return
    const sql = (sqlText[resource.id] ?? 'SELECT 1;').trim()
    if (!sql) {
      setSqlStates((previous) => ({
        ...previous,
        [resource.id]: { loading: false, output: '', error: 'Enter a SQL statement.' }
      }))
      return
    }
    setSqlStates((previous) => ({
      ...previous,
      [resource.id]: { loading: true, output: previous[resource.id]?.output ?? '', error: undefined }
    }))
    try {
      const result = await api.runDatabaseSql({ resourceId: resource.id, sql })
      setSqlStates((previous) => ({
        ...previous,
        [resource.id]: {
          loading: false,
          output: result.output ?? '',
          error: result.ok ? undefined : result.error ?? 'SQL execution failed.'
        }
      }))
    } catch (error) {
      setSqlStates((previous) => ({
        ...previous,
        [resource.id]: {
          loading: false,
          output: '',
          error: errorText(error, 'SQL execution failed.')
        }
      }))
    }
  }

  function requestDelete(resource: ManagedResourceView): void {
    setDeleteConfirm((previous) => ({
      ...previous,
      [resource.id]: { value: '' }
    }))
    setMessages((previous) => {
      const next = { ...previous }
      delete next[resource.id]
      return next
    })
  }

  function cancelDelete(resourceId: string): void {
    setDeleteConfirm((previous) => {
      const next = { ...previous }
      delete next[resourceId]
      return next
    })
  }

  function confirmDelete(resource: ManagedResourceView): void {
    const entry = deleteConfirm[resource.id]
    if (!entry) return
    if (entry.value.trim() !== resource.name) {
      setDeleteConfirm((previous) => ({
        ...previous,
        [resource.id]: {
          ...entry,
          error: `Type “${resource.name}” exactly to confirm deletion.`
        }
      }))
      return
    }
    cancelDelete(resource.id)
    void runAction(resource, 'remove', entry.value.trim())
  }

  function toggleSql(resourceId: string): void {
    setSqlOpen((previous) => ({ ...previous, [resourceId]: !previous[resourceId] }))
  }

  return (
    <div className="containers-view resources-view">
      <header className="containers-head">
        <div className="eyebrow">Databases</div>
        <h1>Managed PostgreSQL databases</h1>
        <p>
          Provision a PostgreSQL database on a connected device. Databases are pinned to their host
          with a persistent volume and generated credentials. Recreating the container keeps the
          volume and data; deleting the resource requires typing its exact name and permanently
          removes the data.
        </p>
      </header>

      {overviewError && (
        <p className="containers-error" role="alert">
          {overviewError}
        </p>
      )}
      {copyNote && (
        <p className="resources-copy-note" role="status">
          {copyNote}
        </p>
      )}

      <div className="resources-grid">
        <section className="containers-card">
          <div className="eyebrow">New database</div>
          <h2>Provision PostgreSQL</h2>

          <form className="containers-form" onSubmit={(event) => void handleCreate(event)}>
            <div className="resources-row-2">
              <label className="containers-field">
                <span>Database name</span>
                <input
                  type="text"
                  aria-label="Database name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="orders-db"
                  spellCheck={false}
                  autoCapitalize="none"
                  autoCorrect="off"
                  disabled={creating}
                />
              </label>
              <label className="containers-field">
                <span>Target device</span>
                <select
                  aria-label="Target device"
                  value={deviceId}
                  onChange={(event) => setDeviceId(event.target.value)}
                  disabled={creating}
                >
                  {devices.map((device) => (
                    <option key={device.device.id} value={device.device.id}>
                      {deviceOptionLabel(device)}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="resources-row-2">
              <label className="containers-field">
                <span>Overlay network (optional)</span>
                <select
                  aria-label="Overlay network"
                  value={networkName}
                  onChange={(event) => setNetworkName(event.target.value)}
                  disabled={creating}
                >
                  <option value="">None (device-local)</option>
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
                  aria-label="Network alias"
                  value={networkAlias}
                  onChange={(event) => setNetworkAlias(event.target.value)}
                  placeholder="db"
                  spellCheck={false}
                  autoCapitalize="none"
                  autoCorrect="off"
                  disabled={creating || !networkName}
                />
              </label>
            </div>

            <div className="resources-row-2">
              <label className="containers-field">
                <span>CPU limit (optional)</span>
                <input
                  type="text"
                  aria-label="CPU limit"
                  value={cpus}
                  onChange={(event) => setCpus(event.target.value)}
                  placeholder="0.5"
                  inputMode="decimal"
                  disabled={creating}
                />
              </label>
              <label className="containers-field">
                <span>Memory MB (optional)</span>
                <input
                  type="text"
                  aria-label="Memory MB"
                  value={memoryMb}
                  onChange={(event) => setMemoryMb(event.target.value)}
                  placeholder="256"
                  inputMode="numeric"
                  disabled={creating}
                />
              </label>
            </div>

            <p className="resources-note">
              The database uses image <code>postgres:16-alpine</code>, a generated password, a
              persistent volume, and a loopback-only port exposed through an SSH tunnel. Attach an
              overlay network to let containers on other devices reach it by alias.
            </p>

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
              disabled={creating || !name.trim() || !deviceId}
            >
              {creating ? 'Provisioning database…' : 'Create PostgreSQL database'}
            </button>
          </form>
        </section>

        <section className="containers-card">
          <div className="resources-card-head">
            <div>
              <div className="eyebrow">Managed databases</div>
              <h2>PostgreSQL resources</h2>
            </div>
            <button
              className="containers-btn secondary small"
              type="button"
              onClick={() => void refreshResources(false)}
              disabled={loading}
            >
              {loading ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>

          {resources.length === 0 ? (
            <p className="containers-muted">No managed databases yet.</p>
          ) : (
            <div className="container-list">
              {resources.map((resource) => {
                const postgres = resource.postgres
                const message = messages[resource.id]
                const busy = pending?.resourceId === resource.id
                const pendingAction = busy ? pending?.action : undefined
                const running = resource.state === 'running'
                const sqlVisible = Boolean(sqlOpen[resource.id])
                const sqlState = sqlStates[resource.id]
                return (
                  <article className="container-card resource-card" key={resource.id}>
                    <div className="container-card-head">
                      <div className="container-title">
                        <h3>
                          {resource.name}
                          <span className="resource-kind-badge">PostgreSQL</span>
                        </h3>
                        <p>
                          {resource.deviceName} · {resource.containerName} · volume{' '}
                          {resource.volumeName}
                        </p>
                      </div>
                      <div className="resource-state">
                        <i
                          className={`resource-dot ${resourceTone(resource)}`}
                          aria-hidden="true"
                        />
                        <span>{resource.status ?? resource.state}</span>
                      </div>
                    </div>

                    <div className="resource-meta">
                      <span>ID {resource.id.slice(0, 12)}</span>
                      {resource.networkName && (
                        <span>
                          network {resource.networkName}
                          {resource.networkAlias ? ` · alias ${resource.networkAlias}` : ''}
                        </span>
                      )}
                      {resource.hostPort && <span>loopback port {resource.hostPort}</span>}
                      <span>{resource.state}</span>
                    </div>

                    {resource.lastError && (
                      <p className="containers-error resource-error">{resource.lastError}</p>
                    )}

                    {postgres && (
                      <dl className="resource-facts">
                        <div>
                          <dt>Username</dt>
                          <dd>
                            <code>{postgres.username}</code>
                            <button
                              className="resource-copy"
                              type="button"
                              onClick={() => void copyText(postgres.username, 'Username')}
                            >
                              Copy
                            </button>
                          </dd>
                        </div>
                        <div>
                          <dt>Database</dt>
                          <dd>
                            <code>{postgres.database}</code>
                            <button
                              className="resource-copy"
                              type="button"
                              onClick={() => void copyText(postgres.database, 'Database name')}
                            >
                              Copy
                            </button>
                          </dd>
                        </div>
                        <div>
                          <dt>Password</dt>
                          <dd>
                            <code>{postgres.password}</code>
                            <button
                              className="resource-copy"
                              type="button"
                              onClick={() => void copyText(postgres.password, 'Password')}
                            >
                              Copy
                            </button>
                          </dd>
                        </div>
                        <div>
                          <dt>Local connection</dt>
                          <dd>
                            {postgres.connectionString ? (
                              <>
                                <code className="resource-connection">
                                  {postgres.connectionString}
                                </code>
                                <button
                                  className="resource-copy"
                                  type="button"
                                  onClick={() =>
                                    void copyText(
                                      postgres.connectionString!,
                                      'Connection string'
                                    )
                                  }
                                >
                                  Copy
                                </button>
                              </>
                            ) : (
                              <span className="resources-muted-inline">
                                Available when the device is connected and the database is running.
                              </span>
                            )}
                          </dd>
                        </div>
                        {postgres.aliasConnectionString && (
                          <div>
                            <dt>Overlay connection</dt>
                            <dd>
                              <code className="resource-connection">
                                {postgres.aliasConnectionString}
                              </code>
                              <button
                                className="resource-copy"
                                type="button"
                                onClick={() =>
                                  void copyText(
                                    postgres.aliasConnectionString!,
                                    'Overlay connection string'
                                  )
                                }
                              >
                                Copy
                              </button>
                            </dd>
                          </div>
                        )}
                      </dl>
                    )}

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

                    <div className="resource-actions">
                      {running ? (
                        <>
                          <button
                            className="containers-btn secondary small"
                            type="button"
                            onClick={() => void runAction(resource, 'stop')}
                            disabled={busy}
                          >
                            {pendingAction === 'stop' ? 'Stopping…' : 'Stop'}
                          </button>
                          <button
                            className="containers-btn secondary small"
                            type="button"
                            onClick={() => void runAction(resource, 'restart')}
                            disabled={busy}
                          >
                            {pendingAction === 'restart' ? 'Restarting…' : 'Restart'}
                          </button>
                        </>
                      ) : (
                        <button
                          className="containers-btn primary small"
                          type="button"
                          onClick={() => void runAction(resource, 'start')}
                          disabled={busy}
                        >
                          {pendingAction === 'start' ? 'Starting…' : 'Start'}
                        </button>
                      )}
                      <button
                        className="containers-btn secondary small"
                        type="button"
                        onClick={() => void runAction(resource, 'recreate')}
                        disabled={busy}
                      >
                        {pendingAction === 'recreate' ? 'Recreating…' : 'Recreate'}
                      </button>
                      <button
                        className="containers-btn secondary small"
                        type="button"
                        onClick={() => requestDelete(resource)}
                        disabled={busy}
                      >
                        {pendingAction === 'remove' ? 'Deleting…' : 'Delete data & resource'}
                      </button>
                    </div>

                    {deleteConfirm[resource.id] && (
                      <div className="resource-delete-panel">
                        <p className="resources-note">
                          Deleting “{resource.name}” permanently deletes its container and
                          persistent volume “{resource.volumeName}”, including all data. This
                          cannot be undone. Type the exact resource name “{resource.name}” to
                          confirm.
                        </p>
                        <div className="resource-delete-row">
                          <input
                            type="text"
                            aria-label="Confirm resource name"
                            value={deleteConfirm[resource.id].value}
                            placeholder={resource.name}
                            onChange={(event) =>
                              setDeleteConfirm((previous) => ({
                                ...previous,
                                [resource.id]: { value: event.target.value }
                              }))
                            }
                            spellCheck={false}
                            autoCapitalize="none"
                            autoCorrect="off"
                            disabled={busy}
                          />
                          <button
                            className="containers-btn primary small danger"
                            type="button"
                            onClick={() => confirmDelete(resource)}
                            disabled={
                              busy || !deleteConfirm[resource.id].value.trim()
                            }
                          >
                            Delete forever
                          </button>
                          <button
                            className="containers-btn secondary small"
                            type="button"
                            onClick={() => cancelDelete(resource.id)}
                            disabled={busy}
                          >
                            Cancel
                          </button>
                        </div>
                        {deleteConfirm[resource.id].error && (
                          <p className="containers-error">
                            {deleteConfirm[resource.id].error}
                          </p>
                        )}
                      </div>
                    )}

                    <div className="resource-console">
                      <button
                        className="containers-btn secondary small"
                        type="button"
                        onClick={() => toggleSql(resource.id)}
                      >
                        {sqlVisible ? 'Hide SQL console' : 'SQL console'}
                      </button>
                      {sqlVisible && (
                        <div className="resource-sql-panel">
                          <label className="containers-field">
                            <span>SQL</span>
                            <textarea
                              aria-label="SQL statement"
                              value={sqlText[resource.id] ?? 'SELECT 1;'}
                              onChange={(event) =>
                                setSqlText((previous) => ({
                                  ...previous,
                                  [resource.id]: event.target.value
                                }))
                              }
                              rows={4}
                              spellCheck={false}
                              autoCapitalize="none"
                              autoCorrect="off"
                              disabled={sqlState?.loading}
                            />
                          </label>
                          <div className="resource-sql-actions">
                            <button
                              className="containers-btn primary small"
                              type="button"
                              onClick={() => void runSql(resource)}
                              disabled={sqlState?.loading || !running}
                            >
                              {sqlState?.loading ? 'Running SQL…' : 'Run SQL'}
                            </button>
                            {!running && (
                              <span className="resources-muted-inline">
                                Start the database to run SQL.
                              </span>
                            )}
                          </div>
                          {sqlState?.error && (
                            <p className="containers-error" role="alert">
                              {sqlState.error}
                            </p>
                          )}
                          {sqlState?.output && (
                            <pre className="resource-sql-output">{sqlState.output}</pre>
                          )}
                        </div>
                      )}
                    </div>
                  </article>
                )
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
