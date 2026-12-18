import { useEffect, useState, type FormEvent } from 'react'
import type {
  DatabaseBackupInfo,
  DatabaseRoleInfo,
  DatabaseTableInfo,
  DatabaseTablePreview,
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

interface LogsState {
  loading: boolean
  logs?: string
  error?: string
}

interface BackupsState {
  loading: boolean
  backups?: DatabaseBackupInfo[]
  error?: string
  busy?: 'create' | 'verify' | 'restore' | 'delete'
}

interface BrowserState {
  loading: boolean
  tables?: DatabaseTableInfo[]
  error?: string
  previewLoading?: boolean
  preview?: DatabaseTablePreview
  previewKey?: string
}

interface RolesState {
  loading: boolean
  roles?: DatabaseRoleInfo[]
  error?: string
  busy?: boolean
  createName?: string
  createPassword?: string
  createLogin?: boolean
  createDb?: boolean
  createRole?: boolean
  createSuperuser?: boolean
  passwordFor?: string
  passwordValue?: string
}

interface TransferState {
  deviceId: string
  name: string
  databaseName: string
  confirm: string
  error?: string
  busy?: boolean
}

const RESOURCE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/
const DATABASE_NAME_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '—'
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function formatBackupTime(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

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
  const [engine, setEngine] = useState<'postgres' | 'mysql'>('postgres')
  const [databaseName, setDatabaseName] = useState('')
  const [version, setVersion] = useState('17')
  const [estimatedStorageGb, setEstimatedStorageGb] = useState('2')
  const [deviceId, setDeviceId] = useState('auto')
  const [networkName, setNetworkName] = useState('')
  const [networkAlias, setNetworkAlias] = useState('')
  const [cpus, setCpus] = useState('')
  const [memoryMb, setMemoryMb] = useState('')
  const [adminPassword, setAdminPassword] = useState('')
  const [appPassword, setAppPassword] = useState('')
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
  const [revealPassword, setRevealPassword] = useState<Record<string, boolean>>({})
  const [logsOpen, setLogsOpen] = useState<Record<string, boolean>>({})
  const [logsStates, setLogsStates] = useState<Record<string, LogsState>>({})
  const [backupsOpen, setBackupsOpen] = useState<Record<string, boolean>>({})
  const [backupsStates, setBackupsStates] = useState<Record<string, BackupsState>>({})
  const [restoreConfirm, setRestoreConfirm] = useState<
    Record<string, { value: string; error?: string }>
  >({})
  const [browserOpen, setBrowserOpen] = useState<Record<string, boolean>>({})
  const [browserStates, setBrowserStates] = useState<Record<string, BrowserState>>({})
  const [rolesOpen, setRolesOpen] = useState<Record<string, boolean>>({})
  const [rolesStates, setRolesStates] = useState<Record<string, RolesState>>({})
  const [transferOpen, setTransferOpen] = useState<Record<string, boolean>>({})
  const [transferStates, setTransferStates] = useState<Record<string, TransferState>>({
  })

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
      setResources(
        result.resources.filter(
          (resource) => resource.kind === 'postgres' || resource.kind === 'mysql'
        )
      )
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
        if (previous === 'auto') return previous
        if (previous && snapshots.some((item) => item.device.id === previous)) return previous
        return 'auto'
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
      setFormError('Enter a resource name.')
      return
    }
    if (!RESOURCE_NAME_PATTERN.test(trimmedName)) {
      setFormError(
        'Resource names must start with a letter or digit and may contain letters, digits, spaces, periods, underscores and hyphens (64 characters max).'
      )
      return
    }
    const trimmedDatabaseName = databaseName.trim()
    if (trimmedDatabaseName && !DATABASE_NAME_PATTERN.test(trimmedDatabaseName)) {
      setFormError(
        'The PostgreSQL database name must start with a lowercase letter or underscore and contain only lowercase letters, digits and underscores (63 characters max).'
      )
      return
    }
    const parsedVersion =
      engine === 'mysql' ? Number.parseFloat(version) : Number.parseInt(version, 10)
    if (!Number.isFinite(parsedVersion) || parsedVersion <= 0) {
      setFormError('Select a supported database version.')
      return
    }
    let estimatedStorageValue: number | undefined
    if (estimatedStorageGb.trim()) {
      const parsed = Number(estimatedStorageGb.trim())
      if (!Number.isFinite(parsed) || parsed <= 0) {
        setFormError('Estimated storage must be a positive number of gigabytes.')
        return
      }
      estimatedStorageValue = parsed
    }
    if (adminPassword && (adminPassword.length < 8 || adminPassword.length > 128)) {
      setFormError('The administrator password must be 8–128 characters, or left blank to generate one.')
      return
    }
    if (appPassword && (appPassword.length < 8 || appPassword.length > 128)) {
      setFormError('The application password must be 8–128 characters, or left blank to generate one.')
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
        engine,
        ...(trimmedDatabaseName ? { databaseName: trimmedDatabaseName } : {}),
        version: parsedVersion,
        ...(estimatedStorageValue !== undefined
          ? { estimatedStorageGb: estimatedStorageValue }
          : {}),
        deviceId: deviceId || 'auto',
        ...(networkName
          ? { networkName, ...(networkAlias.trim() ? { networkAlias: networkAlias.trim() } : {}) }
          : {}),
        ...(cpusValue !== undefined ? { cpus: cpusValue } : {}),
        ...(memoryValue !== undefined ? { memoryMb: memoryValue } : {}),
        ...(adminPassword ? { adminPassword } : {}),
        ...(appPassword ? { appPassword } : {})
      })
      if (!result.ok || !result.resource) {
        setFormError(result.error ?? 'Unable to provision the database.')
        return
      }
      const created = result.resource
      setResources((previous) => [created, ...previous.filter((item) => item.id !== created.id)])
      setFormSuccess(result.output ?? `Database “${created.name}” is ready on ${created.deviceName}.`)
      setName('')
      setDatabaseName('')
      setNetworkAlias('')
      setAdminPassword('')
      setAppPassword('')
      void refreshResources(true)
    } catch (error) {
      setFormError(errorText(error, 'Unable to provision the database.'))
    } finally {
      setCreating(false)
    }
  }

  async function runAction(
    resource: ManagedResourceView,
    action: ManagedResourceAction,
    confirmName?: string
  ): Promise<void> {
    if (!api?.resourceAction || pending) return
    if ((action === 'remove' || action === 'delete-data') && !confirmName) return
    if (action === 'recreate') {
      const confirmed = window.confirm(
        `Recreate the container for “${resource.name}”?\n\nThe persistent volume “${resource.volumeName}” and credentials are preserved, so data survives. The database is briefly unavailable.`
      )
      if (!confirmed) return
    }
    if (action === 'remove-instance') {
      const confirmed = window.confirm(
        `Remove the container for “${resource.name}”?\n\nThe persistent volume “${resource.volumeName}” and all data are kept. Use Recreate to start a new container against the same data.`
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
        ...((action === 'remove' || action === 'delete-data') && confirmName
          ? { confirmed: true, confirmName }
          : {})
      })
      if ((action === 'remove' || action === 'delete-data') && result.ok) {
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
      const labels: Record<string, string> = {
        recreate: `Recreated “${resource.name}” while preserving its data volume.`,
        'remove-instance': `Removed the container for “${resource.name}”; its data volume was kept.`,
        'open-tunnel': `Local tunnel connected for “${resource.name}”.`,
        'close-tunnel': `Local tunnel disconnected for “${resource.name}”.`,
        'test-connection': result.output ?? `Connection test succeeded for “${resource.name}”.`
      }
      const label =
        labels[action] ?? `${action[0].toUpperCase()}${action.slice(1)} completed for “${resource.name}”.`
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

  async function loadLogs(resource: ManagedResourceView): Promise<void> {
    if (!api?.getContainerLogs) return
    setLogsStates((previous) => ({
      ...previous,
      [resource.id]: { loading: true, logs: previous[resource.id]?.logs, error: undefined }
    }))
    try {
      const result = await api.getContainerLogs(resource.deviceId, resource.containerName, 100)
      setLogsStates((previous) => ({
        ...previous,
        [resource.id]: {
          loading: false,
          logs: result.logs ?? '',
          error: result.ok ? undefined : result.error ?? 'Unable to load container logs.'
        }
      }))
    } catch (error) {
      setLogsStates((previous) => ({
        ...previous,
        [resource.id]: {
          loading: false,
          logs: previous[resource.id]?.logs ?? '',
          error: errorText(error, 'Unable to load container logs.')
        }
      }))
    }
  }

  function toggleLogs(resource: ManagedResourceView): void {
    const next = !logsOpen[resource.id]
    setLogsOpen((previous) => ({ ...previous, [resource.id]: next }))
    if (next) void loadLogs(resource)
  }

  async function loadBackups(resource: ManagedResourceView): Promise<void> {
    if (!api?.listDatabaseBackups) return
    setBackupsStates((previous) => ({
      ...previous,
      [resource.id]: {
        ...previous[resource.id],
        loading: true,
        error: undefined
      }
    }))
    try {
      const result = await api.listDatabaseBackups(resource.id)
      setBackupsStates((previous) => ({
        ...previous,
        [resource.id]: {
          ...previous[resource.id],
          loading: false,
          backups: result.backups ?? [],
          error: result.ok ? undefined : result.error ?? 'Unable to load backups.'
        }
      }))
    } catch (error) {
      setBackupsStates((previous) => ({
        ...previous,
        [resource.id]: {
          ...previous[resource.id],
          loading: false,
          error: errorText(error, 'Unable to load backups.')
        }
      }))
    }
  }

  function toggleBackups(resource: ManagedResourceView): void {
    const next = !backupsOpen[resource.id]
    setBackupsOpen((previous) => ({ ...previous, [resource.id]: next }))
    if (next) void loadBackups(resource)
  }

  async function runBackupAction(
    resource: ManagedResourceView,
    kind: 'create' | 'verify' | 'restore' | 'delete',
    backupId?: string,
    confirmName?: string
  ): Promise<void> {
    if (!api || backupsStates[resource.id]?.busy) return
    if (kind === 'create' && !api.createDatabaseBackup) return
    if (kind === 'verify' && !api.verifyDatabaseBackup) return
    if (kind === 'restore' && !api.restoreDatabaseBackup) return
    if (kind === 'delete' && !api.deleteDatabaseBackup) return
    if ((kind === 'verify' || kind === 'restore') && !backupId) return
    if (kind === 'delete' && backupId && api.deleteDatabaseBackup) {
      const confirmed = window.confirm(
        `Delete this logical backup of “${resource.name}” from this computer? This cannot be undone.`
      )
      if (!confirmed) return
    }
    setBackupsStates((previous) => ({
      ...previous,
      [resource.id]: {
        ...previous[resource.id],
        loading: false,
        error: undefined,
        busy: kind
      }
    }))
    setMessages((previous) => {
      const next = { ...previous }
      delete next[resource.id]
      return next
    })
    try {
      let result
      if (kind === 'create') {
        result = await api.createDatabaseBackup!({ resourceId: resource.id })
      } else if (kind === 'verify') {
        result = await api.verifyDatabaseBackup!({ resourceId: resource.id, backupId: backupId! })
      } else if (kind === 'restore') {
        result = await api.restoreDatabaseBackup!({
          resourceId: resource.id,
          backupId: backupId!,
          confirmed: true,
          confirmName: confirmName ?? ''
        })
      } else {
        result = await api.deleteDatabaseBackup!({
          resourceId: resource.id,
          backupId: backupId!,
          confirmed: true
        })
      }
      setBackupsStates((previous) => ({
        ...previous,
        [resource.id]: {
          ...previous[resource.id],
          loading: false,
          busy: undefined,
          backups: result.backups ?? previous[resource.id]?.backups,
          error: result.ok ? undefined : result.error ?? 'Backup operation failed.'
        }
      }))
      if (!result.ok) {
        setMessages((previous) => ({
          ...previous,
          [resource.id]: {
            kind: 'error',
            text: result.error ?? 'Backup operation failed.'
          }
        }))
        return
      }
      let label = 'Backup operation completed.'
      if (kind === 'create' && result.backup) {
        label = result.backup.verified
          ? `Created and verified backup from ${formatBackupTime(result.backup.createdAt)} (${formatBytes(result.backup.sizeBytes)}).`
          : `Created backup from ${formatBackupTime(result.backup.createdAt)}, but restore verification failed: ${result.backup.verifyError ?? 'unknown error'}`
      } else if (kind === 'verify' && result.backup) {
        label = `Restore verification succeeded for the backup from ${formatBackupTime(result.backup.createdAt)}.`
      } else if (kind === 'restore' && result.backup) {
        label = `Restored backup from ${formatBackupTime(result.backup.createdAt)}. A pre-restore safety backup was created first.`
      } else if (kind === 'delete') {
        label = 'Logical backup deleted from this computer.'
      }
      setMessages((previous) => ({
        ...previous,
        [resource.id]: { kind: 'success', text: label }
      }))
      if (kind === 'restore') {
        setRestoreConfirm((previous) => {
          const next = { ...previous }
          if (backupId) delete next[backupId]
          return next
        })
        void refreshResources(true)
      }
    } catch (error) {
      setBackupsStates((previous) => ({
        ...previous,
        [resource.id]: {
          ...previous[resource.id],
          loading: false,
          busy: undefined,
          error: errorText(error, 'Backup operation failed.')
        }
      }))
      setMessages((previous) => ({
        ...previous,
        [resource.id]: {
          kind: 'error',
          text: errorText(error, 'Backup operation failed.')
        }
      }))
    }
  }

  function requestRestore(backupId: string): void {
    setRestoreConfirm((previous) => ({ ...previous, [backupId]: { value: '' } }))
  }

  function cancelRestore(backupId: string): void {
    setRestoreConfirm((previous) => {
      const next = { ...previous }
      delete next[backupId]
      return next
    })
  }

  function confirmRestore(resource: ManagedResourceView, backupId: string): void {
    const entry = restoreConfirm[backupId]
    if (!entry) return
    if (entry.value.trim() !== resource.name) {
      setRestoreConfirm((previous) => ({
        ...previous,
        [backupId]: {
          ...entry,
          error: `Type “${resource.name}” exactly to confirm the restore.`
        }
      }))
      return
    }
    void runBackupAction(resource, 'restore', backupId, entry.value.trim())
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
    void runAction(resource, 'delete-data', entry.value.trim())
  }

  function toggleSql(resourceId: string): void {
    setSqlOpen((previous) => ({ ...previous, [resourceId]: !previous[resourceId] }))
  }

  async function loadTables(resource: ManagedResourceView): Promise<void> {
    if (!api?.listDatabaseTables) return
    setBrowserStates((previous) => ({
      ...previous,
      [resource.id]: { ...previous[resource.id], loading: true, error: undefined }
    }))
    try {
      const result = await api.listDatabaseTables({ resourceId: resource.id })
      setBrowserStates((previous) => ({
        ...previous,
        [resource.id]: {
          ...previous[resource.id],
          loading: false,
          tables: result.tables ?? [],
          error: result.ok ? undefined : result.error ?? 'Unable to list tables.'
        }
      }))
    } catch (error) {
      setBrowserStates((previous) => ({
        ...previous,
        [resource.id]: {
          ...previous[resource.id],
          loading: false,
          error: errorText(error, 'Unable to list tables.')
        }
      }))
    }
  }

  function toggleBrowser(resource: ManagedResourceView): void {
    const next = !browserOpen[resource.id]
    setBrowserOpen((previous) => ({ ...previous, [resource.id]: next }))
    if (next && !browserStates[resource.id]?.tables) void loadTables(resource)
  }

  async function previewTable(resource: ManagedResourceView, table: DatabaseTableInfo): Promise<void> {
    if (!api?.previewDatabaseTable) return
    const key = `${table.schema}.${table.name}`
    setBrowserStates((previous) => ({
      ...previous,
      [resource.id]: {
        ...previous[resource.id],
        previewLoading: true,
        previewKey: key,
        error: undefined
      }
    }))
    try {
      const result = await api.previewDatabaseTable({
        resourceId: resource.id,
        schema: table.schema,
        table: table.name,
        limit: 50
      })
      setBrowserStates((previous) => ({
        ...previous,
        [resource.id]: {
          ...previous[resource.id],
          previewLoading: false,
          preview: result.ok ? result.preview : undefined,
          error: result.ok ? undefined : result.error ?? 'Unable to preview table.'
        }
      }))
    } catch (error) {
      setBrowserStates((previous) => ({
        ...previous,
        [resource.id]: {
          ...previous[resource.id],
          previewLoading: false,
          error: errorText(error, 'Unable to preview table.')
        }
      }))
    }
  }

  async function loadRoles(resource: ManagedResourceView): Promise<void> {
    if (!api?.listDatabaseRoles) return
    setRolesStates((previous) => ({
      ...previous,
      [resource.id]: { ...previous[resource.id], loading: true, error: undefined }
    }))
    try {
      const result = await api.listDatabaseRoles(resource.id)
      setRolesStates((previous) => ({
        ...previous,
        [resource.id]: {
          ...previous[resource.id],
          loading: false,
          roles: result.roles ?? [],
          error: result.ok ? undefined : result.error ?? 'Unable to list roles.'
        }
      }))
    } catch (error) {
      setRolesStates((previous) => ({
        ...previous,
        [resource.id]: {
          ...previous[resource.id],
          loading: false,
          error: errorText(error, 'Unable to list roles.')
        }
      }))
    }
  }

  function toggleRoles(resource: ManagedResourceView): void {
    const next = !rolesOpen[resource.id]
    setRolesOpen((previous) => ({ ...previous, [resource.id]: next }))
    if (next && !rolesStates[resource.id]?.roles) void loadRoles(resource)
  }

  async function createRole(resource: ManagedResourceView): Promise<void> {
    if (!api?.createDatabaseRole) return
    const state = rolesStates[resource.id]
    const roleName = (state?.createName ?? '').trim()
    const password = state?.createPassword ?? ''
    if (!roleName) {
      setRolesStates((previous) => ({
        ...previous,
        [resource.id]: { ...previous[resource.id], error: 'Enter a role name.' }
      }))
      return
    }
    if (password.length < 8 || password.length > 128) {
      setRolesStates((previous) => ({
        ...previous,
        [resource.id]: {
          ...previous[resource.id],
          error: 'Role passwords must be 8–128 characters.'
        }
      }))
      return
    }
    setRolesStates((previous) => ({
      ...previous,
      [resource.id]: { ...previous[resource.id], busy: true, error: undefined }
    }))
    try {
      const result = await api.createDatabaseRole({
        resourceId: resource.id,
        name: roleName,
        password,
        ...(resource.kind === 'postgres'
          ? {
              canLogin: state?.createLogin !== false,
              createDb: Boolean(state?.createDb),
              createRole: Boolean(state?.createRole),
              superuser: Boolean(state?.createSuperuser)
            }
          : {})
      })
      setRolesStates((previous) => ({
        ...previous,
        [resource.id]: {
          ...previous[resource.id],
          busy: false,
          roles: result.ok ? result.roles ?? previous[resource.id]?.roles : previous[resource.id]?.roles,
          error: result.ok ? undefined : result.error ?? 'Unable to create role.',
          ...(result.ok
            ? {
                createName: '',
                createPassword: '',
                createLogin: true,
                createDb: false,
                createRole: false,
                createSuperuser: false
              }
            : {})
        }
      }))
      if (result.ok) {
        setMessages((previous) => ({
          ...previous,
          [resource.id]: { kind: 'success', text: `Created database role “${roleName}”.` }
        }))
      }
    } catch (error) {
      setRolesStates((previous) => ({
        ...previous,
        [resource.id]: {
          ...previous[resource.id],
          busy: false,
          error: errorText(error, 'Unable to create role.')
        }
      }))
    }
  }

  async function deleteRole(resource: ManagedResourceView, role: DatabaseRoleInfo): Promise<void> {
    if (!api?.deleteDatabaseRole) return
    const label = role.host ? `${role.name}@${role.host}` : role.name
    if (!window.confirm(`Delete database role/user “${label}”? This cannot be undone.`)) return
    setRolesStates((previous) => ({
      ...previous,
      [resource.id]: { ...previous[resource.id], busy: true, error: undefined }
    }))
    try {
      const result = await api.deleteDatabaseRole({
        resourceId: resource.id,
        name: role.name,
        ...(role.host ? { host: role.host } : {}),
        confirmed: true
      })
      setRolesStates((previous) => ({
        ...previous,
        [resource.id]: {
          ...previous[resource.id],
          busy: false,
          roles: result.ok ? result.roles ?? previous[resource.id]?.roles : previous[resource.id]?.roles,
          error: result.ok ? undefined : result.error ?? 'Unable to delete role.'
        }
      }))
      if (result.ok) {
        setMessages((previous) => ({
          ...previous,
          [resource.id]: { kind: 'success', text: `Deleted database role “${label}”.` }
        }))
      }
    } catch (error) {
      setRolesStates((previous) => ({
        ...previous,
        [resource.id]: {
          ...previous[resource.id],
          busy: false,
          error: errorText(error, 'Unable to delete role.')
        }
      }))
    }
  }

  async function saveRolePassword(
    resource: ManagedResourceView,
    role: DatabaseRoleInfo
  ): Promise<void> {
    if (!api?.updateDatabaseRole) return
    const state = rolesStates[resource.id]
    const password = state?.passwordValue ?? ''
    if (password.length < 8 || password.length > 128) {
      setRolesStates((previous) => ({
        ...previous,
        [resource.id]: {
          ...previous[resource.id],
          error: 'Role passwords must be 8–128 characters.'
        }
      }))
      return
    }
    setRolesStates((previous) => ({
      ...previous,
      [resource.id]: { ...previous[resource.id], busy: true, error: undefined }
    }))
    try {
      const result = await api.updateDatabaseRole({
        resourceId: resource.id,
        name: role.name,
        ...(role.host ? { host: role.host } : {}),
        password
      })
      setRolesStates((previous) => ({
        ...previous,
        [resource.id]: {
          ...previous[resource.id],
          busy: false,
          roles: result.ok ? result.roles ?? previous[resource.id]?.roles : previous[resource.id]?.roles,
          error: result.ok ? undefined : result.error ?? 'Unable to update role.',
          ...(result.ok ? { passwordFor: undefined, passwordValue: '' } : {})
        }
      }))
      if (result.ok) {
        setMessages((previous) => ({
          ...previous,
          [resource.id]: {
            kind: 'success',
            text: `Updated password for role “${role.name}”.`
          }
        }))
      }
    } catch (error) {
      setRolesStates((previous) => ({
        ...previous,
        [resource.id]: {
          ...previous[resource.id],
          busy: false,
          error: errorText(error, 'Unable to update role.')
        }
      }))
    }
  }

  function openTransfer(resource: ManagedResourceView, backupId: string): void {
    const defaultDevice =
      devices.find(
        (device) => device.status.state === 'connected' && device.device.id !== resource.deviceId
      )?.device.id ??
      devices.find((device) => device.status.state === 'connected')?.device.id ??
      ''
    setTransferStates((previous) => ({
      ...previous,
      [backupId]: previous[backupId] ?? {
        deviceId: defaultDevice,
        name: `${resource.name}-restore`,
        databaseName: '',
        confirm: ''
      }
    }))
    setTransferOpen((previous) => ({ ...previous, [backupId]: true }))
  }

  async function submitTransfer(
    resource: ManagedResourceView,
    backupId: string
  ): Promise<void> {
    if (!api?.restoreDatabaseBackupToDevice) return
    const state = transferStates[backupId]
    if (!state) return
    if (!state.deviceId) {
      setTransferStates((previous) => ({
        ...previous,
        [backupId]: { ...state, error: 'Select a target device.' }
      }))
      return
    }
    if (!state.name.trim()) {
      setTransferStates((previous) => ({
        ...previous,
        [backupId]: { ...state, error: 'Enter a name for the new resource.' }
      }))
      return
    }
    if (state.confirm.trim() !== resource.name) {
      setTransferStates((previous) => ({
        ...previous,
        [backupId]: {
          ...state,
          error: `Type “${resource.name}” exactly to confirm the restore.`
        }
      }))
      return
    }
    setTransferStates((previous) => ({
      ...previous,
      [backupId]: { ...state, busy: true, error: undefined }
    }))
    try {
      const result = await api.restoreDatabaseBackupToDevice({
        sourceResourceId: resource.id,
        backupId,
        targetDeviceId: state.deviceId,
        targetName: state.name.trim(),
        ...(state.databaseName.trim() ? { targetDatabaseName: state.databaseName.trim() } : {}),
        confirmed: true,
        confirmName: state.confirm.trim()
      })
      if (!result.ok) {
        setTransferStates((previous) => ({
          ...previous,
          [backupId]: { ...state, busy: false, error: result.error ?? 'Unable to restore backup.' }
        }))
        return
      }
      setTransferOpen((previous) => ({ ...previous, [backupId]: false }))
      setTransferStates((previous) => {
        const next = { ...previous }
        delete next[backupId]
        return next
      })
      setMessages((previous) => ({
        ...previous,
        [resource.id]: {
          kind: 'success',
          text: `Restored backup to new resource “${result.resource?.name ?? state.name}” on ${
            result.resource?.deviceName ?? 'the selected device'
          }. The source database was not changed.`
        }
      }))
      void refreshResources(true)
    } catch (error) {
      setTransferStates((previous) => ({
        ...previous,
        [backupId]: {
          ...state,
          busy: false,
          error: errorText(error, 'Unable to restore backup.')
        }
      }))
    }
  }

  return (
    <div className="containers-view resources-view">
      <header className="containers-head">
        <div className="eyebrow">Databases</div>
        <h1>Managed databases</h1>
        <p>
          Provision a PostgreSQL or MySQL database on a connected device or let Fleet place it on
          the best eligible host. Databases are pinned to their host with a private persistent
          volume, an administrator credential stored on the device and a restricted application
          user. Local access uses an on-demand SSH tunnel; removing an instance keeps data, while
          deleting data requires typing the exact resource name.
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
          <h2>Provision database</h2>

          <form className="containers-form" onSubmit={(event) => void handleCreate(event)}>
            <div className="resources-row-2">
              <label className="containers-field">
                <span>Resource name</span>
                <input
                  type="text"
                  aria-label="Resource name"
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
                  <option value="auto">Auto (best eligible device)</option>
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
                <span>Database name (optional)</span>
                <input
                  type="text"
                  aria-label="Database name"
                  value={databaseName}
                  onChange={(event) => setDatabaseName(event.target.value)}
                  placeholder={engine === 'mysql' ? 'app_orders_db' : 'app_orders_db'}
                  spellCheck={false}
                  autoCapitalize="none"
                  autoCorrect="off"
                  disabled={creating}
                />
              </label>
              <label className="containers-field">
                <span>Database engine</span>
                <select
                  aria-label="Database engine"
                  value={engine}
                  onChange={(event) => {
                    const next = event.target.value === 'mysql' ? 'mysql' : 'postgres'
                    setEngine(next)
                    setVersion(next === 'mysql' ? '8.4' : '17')
                  }}
                  disabled={creating}
                >
                  <option value="postgres">PostgreSQL (official image)</option>
                  <option value="mysql">MySQL (official image)</option>
                </select>
              </label>
            </div>

            <div className="resources-row-2">
              <label className="containers-field">
                <span>Estimated storage GB</span>
                <input
                  type="text"
                  aria-label="Estimated storage GB"
                  value={estimatedStorageGb}
                  onChange={(event) => setEstimatedStorageGb(event.target.value)}
                  placeholder="2"
                  inputMode="decimal"
                  disabled={creating}
                />
              </label>
              <label className="containers-field">
                <span>Database version</span>
                <select
                  aria-label="Database version"
                  value={version}
                  onChange={(event) => setVersion(event.target.value)}
                  disabled={creating}
                >
                  {engine === 'mysql' ? (
                    <option value="8.4">MySQL 8.4 LTS (official image)</option>
                  ) : (
                    <option value="17">PostgreSQL 17 (official image)</option>
                  )}
                </select>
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

            <details className="resources-advanced">
              <summary>Custom credentials (optional)</summary>
              <div className="resources-row-2">
                <label className="containers-field">
                  <span>Administrator password</span>
                  <input
                    type="password"
                    aria-label="Administrator password"
                    value={adminPassword}
                    onChange={(event) => setAdminPassword(event.target.value)}
                    placeholder="Generated if blank"
                    autoComplete="new-password"
                    disabled={creating}
                  />
                </label>
                <label className="containers-field">
                  <span>Application password</span>
                  <input
                    type="password"
                    aria-label="Application password"
                    value={appPassword}
                    onChange={(event) => setAppPassword(event.target.value)}
                    placeholder="Generated if blank"
                    autoComplete="new-password"
                    disabled={creating}
                  />
                </label>
              </div>
            </details>

            <p className="resources-note">
              Provisioned with the official{' '}
              <code>{engine === 'mysql' ? 'mysql:8.4' : 'postgres:17-alpine'}</code> image
              pinned to its deployed digest, a private persistent volume, an administrator
              credential stored on the host, and a restricted application user. The port is
              published on loopback only and exposed through an on-demand SSH tunnel. Estimated
              storage is checked against free disk on the host during placement.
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
              disabled={creating || !name.trim()}
            >
              {creating
                ? 'Provisioning database…'
                : `Create ${engine === 'mysql' ? 'MySQL' : 'PostgreSQL'} database`}
            </button>
          </form>
        </section>

        <section className="containers-card">
          <div className="resources-card-head">
            <div>
              <div className="eyebrow">Managed databases</div>
              <h2>Database resources</h2>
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
                const dbInfo = resource.kind === 'mysql' ? resource.mysql : resource.postgres
                const engineLabel = resource.kind === 'mysql' ? 'MySQL' : 'PostgreSQL'
                const message = messages[resource.id]
                const busy = pending?.resourceId === resource.id
                const pendingAction = busy ? pending?.action : undefined
                const running = resource.state === 'running'
                const sqlVisible = Boolean(sqlOpen[resource.id])
                const sqlState = sqlStates[resource.id]
                const logsVisible = Boolean(logsOpen[resource.id])
                const logsState = logsStates[resource.id]
                const backupsVisible = Boolean(backupsOpen[resource.id])
                const backupsState = backupsStates[resource.id]
                const backupsBusy = Boolean(backupsState?.busy)
                const browserVisible = Boolean(browserOpen[resource.id])
                const browserState = browserStates[resource.id]
                const rolesVisible = Boolean(rolesOpen[resource.id])
                const rolesState = rolesStates[resource.id]
                const passwordRevealed = Boolean(revealPassword[resource.id])
                const storageLabel =
                  resource.storageUsageMb !== undefined
                    ? `${resource.storageUsageMb} MB used${
                        resource.estimatedStorageGb !== undefined
                          ? ` / ~${resource.estimatedStorageGb} GB allocated`
                          : ''
                      }`
                    : resource.estimatedStorageGb !== undefined
                      ? `~${resource.estimatedStorageGb} GB estimated`
                      : undefined
                return (
                  <article className="container-card resource-card" key={resource.id}>
                    <div className="container-card-head">
                      <div className="container-title">
                        <h3>
                          {resource.name}
                          <span className="resource-kind-badge">
                            {engineLabel}{resource.version ? ` ${resource.version}` : ''}
                          </span>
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
                      <span>{resource.deviceName}</span>
                      {resource.version && <span>{engineLabel} {resource.version}</span>}
                      <span>
                        connection{' '}
                        {resource.tunnelOpen
                          ? `tunnel connected on 127.0.0.1:${dbInfo?.localPort ?? '?'}`
                          : 'local tunnel closed'}
                      </span>
                      {storageLabel && <span>storage {storageLabel}</span>}
                      {resource.networkName && (
                        <span>
                          network {resource.networkName}
                          {resource.networkAlias ? ` · alias ${resource.networkAlias}` : ''}
                        </span>
                      )}
                      {resource.hostPort && <span>loopback port {resource.hostPort}</span>}
                      <span>{resource.state}</span>
                    </div>

                    {resource.storageWarning && (
                      <p className="resources-warning" role="status">
                        {resource.storageWarning}
                      </p>
                    )}

                    {resource.lastError && (
                      <p className="containers-error resource-error">{resource.lastError}</p>
                    )}

                    {dbInfo && (
                      <dl className="resource-facts">
                        <div>
                          <dt>Username</dt>
                          <dd>
                            <code>{dbInfo.username}</code>
                            <button
                              className="resource-copy"
                              type="button"
                              onClick={() => void copyText(dbInfo.username, 'Username')}
                            >
                              Copy
                            </button>
                          </dd>
                        </div>
                        <div>
                          <dt>Database</dt>
                          <dd>
                            <code>{dbInfo.database}</code>
                            <button
                              className="resource-copy"
                              type="button"
                              onClick={() => void copyText(dbInfo.database, 'Database name')}
                            >
                              Copy
                            </button>
                          </dd>
                        </div>
                        <div>
                          <dt>Password</dt>
                          <dd>
                            <code>
                              {passwordRevealed ? dbInfo.password : '••••••••••••'}
                            </code>
                            <button
                              className="resource-copy"
                              type="button"
                              onClick={() =>
                                setRevealPassword((previous) => ({
                                  ...previous,
                                  [resource.id]: !previous[resource.id]
                                }))
                              }
                            >
                              {passwordRevealed ? 'Hide' : 'Reveal'}
                            </button>
                            <button
                              className="resource-copy"
                              type="button"
                              onClick={() => void copyText(dbInfo.password, 'Password')}
                            >
                              Copy
                            </button>
                          </dd>
                        </div>
                        <div>
                          <dt>Local connection</dt>
                          <dd>
                            {dbInfo.connectionString ? (
                              <>
                                <code className="resource-connection">
                                  {dbInfo.connectionString}
                                </code>
                                <button
                                  className="resource-copy"
                                  type="button"
                                  onClick={() =>
                                    void copyText(
                                      dbInfo.connectionString!,
                                      'Connection string'
                                    )
                                  }
                                >
                                  Copy
                                </button>
                              </>
                            ) : (
                              <span className="resources-muted-inline">
                                {resource.tunnelOpen
                                  ? 'The local tunnel is active, but the database is not ready.'
                                  : 'Connect the local SSH tunnel to reach 127.0.0.1 from this computer.'}
                              </span>
                            )}
                          </dd>
                        </div>
                        {dbInfo.aliasConnectionString && (
                          <div>
                            <dt>Overlay connection</dt>
                            <dd>
                              <code className="resource-connection">
                                {dbInfo.aliasConnectionString}
                              </code>
                              <button
                                className="resource-copy"
                                type="button"
                                onClick={() =>
                                  void copyText(
                                    dbInfo.aliasConnectionString!,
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
                          disabled={busy || resource.state === 'offline' || resource.state === 'missing'}
                        >
                          {pendingAction === 'start' ? 'Starting…' : 'Start'}
                        </button>
                      )}
                      {resource.tunnelOpen ? (
                        <button
                          className="containers-btn secondary small"
                          type="button"
                          onClick={() => void runAction(resource, 'close-tunnel')}
                          disabled={busy}
                        >
                          {pendingAction === 'close-tunnel' ? 'Disconnecting…' : 'Disconnect tunnel'}
                        </button>
                      ) : (
                        <button
                          className="containers-btn secondary small"
                          type="button"
                          onClick={() => void runAction(resource, 'open-tunnel')}
                          disabled={busy || resource.state === 'offline' || resource.state === 'missing'}
                        >
                          {pendingAction === 'open-tunnel' ? 'Connecting…' : 'Connect tunnel'}
                        </button>
                      )}
                      <button
                        className="containers-btn secondary small"
                        type="button"
                        onClick={() => void runAction(resource, 'test-connection')}
                        disabled={busy || !running}
                      >
                        {pendingAction === 'test-connection' ? 'Testing…' : 'Test connection'}
                      </button>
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
                        onClick={() => void runAction(resource, 'remove-instance')}
                        disabled={busy || resource.state === 'missing' || resource.state === 'offline'}
                      >
                        {pendingAction === 'remove-instance' ? 'Removing…' : 'Remove instance (keep data)'}
                      </button>
                      <button
                        className="containers-btn secondary small"
                        type="button"
                        onClick={() => requestDelete(resource)}
                        disabled={busy}
                      >
                        {pendingAction === 'delete-data' || pendingAction === 'remove'
                          ? 'Deleting…'
                          : 'Delete data'}
                      </button>
                    </div>

                    {deleteConfirm[resource.id] && (
                      <div className="resource-delete-panel">
                        <p className="resources-note">
                          Deleting data for “{resource.name}” permanently removes its container,
                          persistent volume “{resource.volumeName}”, stored credentials and logical
                          backups of this database on this computer, including all data. This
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
                      <div className="resource-sql-actions">
                        <button
                          className="containers-btn secondary small"
                          type="button"
                          onClick={() => toggleSql(resource.id)}
                        >
                          {sqlVisible ? 'Hide SQL console' : 'SQL console'}
                        </button>
                        <button
                          className="containers-btn secondary small"
                          type="button"
                          onClick={() => toggleLogs(resource)}
                          disabled={resource.state === 'offline'}
                        >
                          {logsVisible ? 'Hide logs' : 'Logs'}
                        </button>
                        <button
                          className="containers-btn secondary small"
                          type="button"
                          onClick={() => toggleBackups(resource)}
                          disabled={resource.state === 'offline'}
                        >
                          {backupsVisible
                            ? 'Hide backups'
                            : `Backups${
                                backupsState?.backups
                                  ? ` (${backupsState.backups.length})`
                                  : ''
                              }`}
                        </button>
                        <button
                          className="containers-btn secondary small"
                          type="button"
                          onClick={() => toggleBrowser(resource)}
                          disabled={resource.state === 'offline' || !running}
                        >
                          {browserVisible ? 'Hide browser' : 'Browser'}
                        </button>
                        <button
                          className="containers-btn secondary small"
                          type="button"
                          onClick={() => toggleRoles(resource)}
                          disabled={resource.state === 'offline' || !running}
                        >
                          {rolesVisible ? 'Hide roles' : 'Roles'}
                        </button>
                        {logsVisible && (
                          <button
                            className="containers-btn secondary small"
                            type="button"
                            onClick={() => void loadLogs(resource)}
                            disabled={logsState?.loading}
                          >
                            {logsState?.loading ? 'Loading…' : 'Refresh logs'}
                          </button>
                        )}
                      </div>
                      {logsVisible && (
                        <div className="resource-sql-panel">
                          {logsState?.error && (
                            <p className="containers-error" role="alert">
                              {logsState.error}
                            </p>
                          )}
                          <pre className="resource-sql-output">
                            {logsState?.logs || '(no log output)'}
                          </pre>
                        </div>
                      )}
                      {backupsVisible && (
                        <div className="resource-sql-panel resource-backups-panel">
                          <div className="resource-sql-actions">
                            <button
                              className="containers-btn primary small"
                              type="button"
                              onClick={() => void runBackupAction(resource, 'create')}
                              disabled={!running || backupsBusy}
                            >
                              {backupsState?.busy === 'create' ? 'Creating backup…' : 'Create backup'}
                            </button>
                            <button
                              className="containers-btn secondary small"
                              type="button"
                              onClick={() => void loadBackups(resource)}
                              disabled={backupsState?.loading || backupsBusy}
                            >
                              {backupsState?.loading ? 'Refreshing…' : 'Refresh backups'}
                            </button>
                            {!running && (
                              <span className="resources-muted-inline">
                                Start the database to create or restore backups.
                              </span>
                            )}
                          </div>
                          <p className="resources-note">
                            Logical backups use{' '}
                            <code>{resource.kind === 'mysql' ? 'mysqldump' : 'pg_dump'}</code> and
                            are stored on this computer with mode 0600. Each backup is verified by
                            restoring it to a disposable database with{' '}
                            <code>{resource.kind === 'mysql' ? 'mysql' : 'pg_restore'}</code>
                            before being marked verified. Restoring replaces the current database
                            and creates a pre-restore safety backup first.
                          </p>
                          {backupsState?.backups?.length === 0 && (
                            <p className="containers-muted">No backups yet.</p>
                          )}
                          {backupsState?.backups?.map((backup) => (
                            <div className="resource-backup-item" key={backup.id}>
                              <div className="resource-backup-head">
                                <strong>{formatBackupTime(backup.createdAt)}</strong>
                                <span>{formatBytes(backup.sizeBytes)}</span>
                                <span
                                  className={
                                    backup.verified
                                      ? 'resource-backup-badge verified'
                                      : 'resource-backup-badge unverified'
                                  }
                                >
                                  {backup.verified ? 'Verified' : 'Unverified'}
                                </span>
                                {backup.kind === 'pre-restore' && (
                                  <span className="resource-backup-badge">pre-restore safety</span>
                                )}
                                {backup.lastRestoredAt && (
                                  <span className="resources-muted-inline">
                                    restored {formatBackupTime(backup.lastRestoredAt)}
                                  </span>
                                )}
                              </div>
                              <div className="resource-meta">
                                <span>sha256 {backup.sha256.slice(0, 16)}…</span>
                                {backup.tableCount !== undefined && (
                                  <span>{backup.tableCount} objects</span>
                                )}
                                {backup.verifiedAt && (
                                  <span>verified {formatBackupTime(backup.verifiedAt)}</span>
                                )}
                              </div>
                              {backup.verifyError && (
                                <p className="containers-error resource-error">{backup.verifyError}</p>
                              )}
                              <div className="resource-actions">
                                <button
                                  className="containers-btn secondary small"
                                  type="button"
                                  onClick={() => void runBackupAction(resource, 'verify', backup.id)}
                                  disabled={backupsBusy || !running}
                                >
                                  {backupsState?.busy === 'verify' ? 'Verifying…' : 'Verify'}
                                </button>
                                <button
                                  className="containers-btn secondary small"
                                  type="button"
                                  onClick={() => requestRestore(backup.id)}
                                  disabled={backupsBusy || !running || !backup.verified}
                                  title={
                                    backup.verified
                                      ? 'Restore this backup'
                                      : 'Verify the backup before restoring'
                                  }
                                >
                                  Restore
                                </button>
                                <button
                                  className="containers-btn secondary small"
                                  type="button"
                                  onClick={() => openTransfer(resource, backup.id)}
                                  disabled={backupsBusy || !backup.verified}
                                  title="Restore this backup to a new resource on another device"
                                >
                                  Restore to device…
                                </button>
                                <button
                                  className="containers-btn secondary small"
                                  type="button"
                                  onClick={() => void runBackupAction(resource, 'delete', backup.id)}
                                  disabled={backupsBusy}
                                >
                                  {backupsState?.busy === 'delete' ? 'Deleting…' : 'Delete backup'}
                                </button>
                              </div>
                              {restoreConfirm[backup.id] && (
                                <div className="resource-delete-panel">
                                  <p className="resources-note">
                                    Restoring this backup replaces the current database “
                                    {resource.name}” with the backup contents. A pre-restore safety
                                    backup is created first. Type the exact resource name “
                                    {resource.name}” to confirm.
                                  </p>
                                  <div className="resource-delete-row">
                                    <input
                                      type="text"
                                      aria-label="Confirm restore resource name"
                                      value={restoreConfirm[backup.id].value}
                                      placeholder={resource.name}
                                      onChange={(event) =>
                                        setRestoreConfirm((previous) => ({
                                          ...previous,
                                          [backup.id]: { value: event.target.value }
                                        }))
                                      }
                                      spellCheck={false}
                                      autoCapitalize="none"
                                      autoCorrect="off"
                                      disabled={backupsBusy}
                                    />
                                    <button
                                      className="containers-btn primary small danger"
                                      type="button"
                                      onClick={() => confirmRestore(resource, backup.id)}
                                      disabled={
                                        backupsBusy || !restoreConfirm[backup.id].value.trim()
                                      }
                                    >
                                      {backupsState?.busy === 'restore'
                                        ? 'Restoring…'
                                        : 'Restore backup'}
                                    </button>
                                    <button
                                      className="containers-btn secondary small"
                                      type="button"
                                      onClick={() => cancelRestore(backup.id)}
                                      disabled={backupsBusy}
                                    >
                                      Cancel
                                    </button>
                                  </div>
                                  {restoreConfirm[backup.id].error && (
                                    <p className="containers-error">
                                      {restoreConfirm[backup.id].error}
                                    </p>
                                  )}
                                </div>
                              )}
                              {transferOpen[backup.id] && transferStates[backup.id] && (
                                <div className="resource-delete-panel">
                                  <p className="resources-note">
                                    Create a new managed database resource on another device from
                                    this verified backup. The source database is not changed. Type
                                    the exact source resource name “{resource.name}” to confirm.
                                  </p>
                                  <div className="resources-row-2">
                                    <label className="containers-field">
                                      <span>Target device</span>
                                      <select
                                        aria-label="Transfer target device"
                                        value={transferStates[backup.id].deviceId}
                                        onChange={(event) =>
                                          setTransferStates((previous) => ({
                                            ...previous,
                                            [backup.id]: {
                                              ...previous[backup.id],
                                              deviceId: event.target.value
                                            }
                                          }))
                                        }
                                        disabled={transferStates[backup.id].busy}
                                      >
                                        <option value="">Select device</option>
                                        {devices.map((device) => (
                                          <option key={device.device.id} value={device.device.id}>
                                            {deviceOptionLabel(device)}
                                          </option>
                                        ))}
                                      </select>
                                    </label>
                                    <label className="containers-field">
                                      <span>New resource name</span>
                                      <input
                                        type="text"
                                        aria-label="Transfer resource name"
                                        value={transferStates[backup.id].name}
                                        onChange={(event) =>
                                          setTransferStates((previous) => ({
                                            ...previous,
                                            [backup.id]: {
                                              ...previous[backup.id],
                                              name: event.target.value
                                            }
                                          }))
                                        }
                                        spellCheck={false}
                                        autoCapitalize="none"
                                        autoCorrect="off"
                                        disabled={transferStates[backup.id].busy}
                                      />
                                    </label>
                                  </div>
                                  <div className="resources-row-2">
                                    <label className="containers-field">
                                      <span>Target database name (optional)</span>
                                      <input
                                        type="text"
                                        aria-label="Transfer database name"
                                        value={transferStates[backup.id].databaseName}
                                        onChange={(event) =>
                                          setTransferStates((previous) => ({
                                            ...previous,
                                            [backup.id]: {
                                              ...previous[backup.id],
                                              databaseName: event.target.value
                                            }
                                          }))
                                        }
                                        placeholder="Same as source"
                                        spellCheck={false}
                                        autoCapitalize="none"
                                        autoCorrect="off"
                                        disabled={transferStates[backup.id].busy}
                                      />
                                    </label>
                                    <label className="containers-field">
                                      <span>Confirm source resource name</span>
                                      <input
                                        type="text"
                                        aria-label="Confirm transfer source name"
                                        value={transferStates[backup.id].confirm}
                                        onChange={(event) =>
                                          setTransferStates((previous) => ({
                                            ...previous,
                                            [backup.id]: {
                                              ...previous[backup.id],
                                              confirm: event.target.value
                                            }
                                          }))
                                        }
                                        placeholder={resource.name}
                                        spellCheck={false}
                                        autoCapitalize="none"
                                        autoCorrect="off"
                                        disabled={transferStates[backup.id].busy}
                                      />
                                    </label>
                                  </div>
                                  {transferStates[backup.id].error && (
                                    <p className="containers-error" role="alert">
                                      {transferStates[backup.id].error}
                                    </p>
                                  )}
                                  <div className="resource-sql-actions">
                                    <button
                                      className="containers-btn primary small"
                                      type="button"
                                      onClick={() => void submitTransfer(resource, backup.id)}
                                      disabled={transferStates[backup.id].busy}
                                    >
                                      {transferStates[backup.id].busy
                                        ? 'Restoring to device…'
                                        : 'Create restored resource'}
                                    </button>
                                    <button
                                      className="containers-btn secondary small"
                                      type="button"
                                      onClick={() => {
                                        setTransferOpen((previous) => ({
                                          ...previous,
                                          [backup.id]: false
                                        }))
                                        setTransferStates((previous) => {
                                          const next = { ...previous }
                                          delete next[backup.id]
                                          return next
                                        })
                                      }}
                                      disabled={transferStates[backup.id].busy}
                                    >
                                      Cancel
                                    </button>
                                  </div>
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                      {browserVisible && (
                        <div className="resource-sql-panel resource-browser-panel">
                          <div className="resource-sql-actions">
                            <button
                              className="containers-btn secondary small"
                              type="button"
                              onClick={() => void loadTables(resource)}
                              disabled={browserState?.loading || !running}
                            >
                              {browserState?.loading ? 'Loading tables…' : 'Refresh tables'}
                            </button>
                            {!running && (
                              <span className="resources-muted-inline">
                                Start the database to browse tables.
                              </span>
                            )}
                          </div>
                          {browserState?.error && (
                            <p className="containers-error" role="alert">
                              {browserState.error}
                            </p>
                          )}
                          {browserState?.tables?.length === 0 && (
                            <p className="containers-muted">No tables or views yet.</p>
                          )}
                          {Boolean(browserState?.tables?.length) && (
                            <div className="resource-browser-list">
                              {browserState!.tables!.map((table) => {
                                const key = `${table.schema}.${table.name}`
                                const active = browserState?.previewKey === key
                                return (
                                  <button
                                    className={`resource-table-button${active ? ' active' : ''}`}
                                    type="button"
                                    key={key}
                                    onClick={() => void previewTable(resource, table)}
                                  >
                                    <span>
                                      {table.schema}.{table.name}
                                    </span>
                                    <small>{table.type}</small>
                                  </button>
                                )
                              })}
                            </div>
                          )}
                          {browserState?.previewLoading && (
                            <p className="resources-muted-inline">Loading table preview…</p>
                          )}
                          {browserState?.preview && (
                            <div className="resource-table-preview">
                              <div className="resource-meta">
                                <span>
                                  {browserState.preview.schema}.{browserState.preview.name}
                                </span>
                                <span>
                                  {browserState.preview.rows.length} rows
                                  {browserState.preview.truncated ? ' (first 50)' : ''}
                                </span>
                              </div>
                              <div className="resource-table-scroll">
                                <table>
                                  <thead>
                                    <tr>
                                      {browserState.preview.columns.map((column) => (
                                        <th key={column.name} title={column.dataType}>
                                          {column.name}
                                        </th>
                                      ))}
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {browserState.preview.rows.map((row, rowIndex) => (
                                      <tr key={rowIndex}>
                                        {browserState!.preview!.columns.map((column) => (
                                          <td key={column.name}>
                                            {row[column.name] === null ? (
                                              <em>NULL</em>
                                            ) : (
                                              row[column.name]
                                            )}
                                          </td>
                                        ))}
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                      {rolesVisible && (
                        <div className="resource-sql-panel resource-roles-panel">
                          <div className="resource-sql-actions">
                            <button
                              className="containers-btn secondary small"
                              type="button"
                              onClick={() => void loadRoles(resource)}
                              disabled={rolesState?.loading || rolesState?.busy || !running}
                            >
                              {rolesState?.loading ? 'Loading roles…' : 'Refresh roles'}
                            </button>
                          </div>
                          <p className="resources-note">
                            Fleet-managed credentials cannot be modified here. New{' '}
                            {resource.kind === 'mysql' ? 'users' : 'roles'} receive{' '}
                            {resource.kind === 'mysql'
                              ? 'database-level privileges on this database.'
                              : 'only the privileges selected below.'}
                          </p>
                          <div className="resource-role-create">
                            <input
                              type="text"
                              aria-label="New role name"
                              placeholder="role name"
                              value={rolesState?.createName ?? ''}
                              onChange={(event) =>
                                setRolesStates((previous) => ({
                                  ...previous,
                                  [resource.id]: {
                                    ...previous[resource.id],
                                    loading: false,
                                    createName: event.target.value
                                  }
                                }))
                              }
                              spellCheck={false}
                              autoCapitalize="none"
                              autoCorrect="off"
                              disabled={rolesState?.busy}
                            />
                            <input
                              type="password"
                              aria-label="New role password"
                              placeholder="password (8+ chars)"
                              value={rolesState?.createPassword ?? ''}
                              onChange={(event) =>
                                setRolesStates((previous) => ({
                                  ...previous,
                                  [resource.id]: {
                                    ...previous[resource.id],
                                    loading: false,
                                    createPassword: event.target.value
                                  }
                                }))
                              }
                              autoComplete="new-password"
                              disabled={rolesState?.busy}
                            />
                            {resource.kind === 'postgres' && (
                              <span className="resource-role-flags">
                                <label>
                                  <input
                                    type="checkbox"
                                    checked={rolesState?.createLogin !== false}
                                    onChange={(event) =>
                                      setRolesStates((previous) => ({
                                        ...previous,
                                        [resource.id]: {
                                          ...previous[resource.id],
                                          loading: false,
                                          createLogin: event.target.checked
                                        }
                                      }))
                                    }
                                    disabled={rolesState?.busy}
                                  />
                                  login
                                </label>
                                <label>
                                  <input
                                    type="checkbox"
                                    checked={Boolean(rolesState?.createDb)}
                                    onChange={(event) =>
                                      setRolesStates((previous) => ({
                                        ...previous,
                                        [resource.id]: {
                                          ...previous[resource.id],
                                          loading: false,
                                          createDb: event.target.checked
                                        }
                                      }))
                                    }
                                    disabled={rolesState?.busy}
                                  />
                                  createdb
                                </label>
                                <label>
                                  <input
                                    type="checkbox"
                                    checked={Boolean(rolesState?.createRole)}
                                    onChange={(event) =>
                                      setRolesStates((previous) => ({
                                        ...previous,
                                        [resource.id]: {
                                          ...previous[resource.id],
                                          loading: false,
                                          createRole: event.target.checked
                                        }
                                      }))
                                    }
                                    disabled={rolesState?.busy}
                                  />
                                  createrole
                                </label>
                                <label>
                                  <input
                                    type="checkbox"
                                    checked={Boolean(rolesState?.createSuperuser)}
                                    onChange={(event) =>
                                      setRolesStates((previous) => ({
                                        ...previous,
                                        [resource.id]: {
                                          ...previous[resource.id],
                                          loading: false,
                                          createSuperuser: event.target.checked
                                        }
                                      }))
                                    }
                                    disabled={rolesState?.busy}
                                  />
                                  superuser
                                </label>
                              </span>
                            )}
                            <button
                              className="containers-btn primary small"
                              type="button"
                              onClick={() => void createRole(resource)}
                              disabled={rolesState?.busy || !running}
                            >
                              {rolesState?.busy
                                ? 'Creating…'
                                : `Create ${resource.kind === 'mysql' ? 'user' : 'role'}`}
                            </button>
                          </div>
                          {rolesState?.error && (
                            <p className="containers-error" role="alert">
                              {rolesState.error}
                            </p>
                          )}
                          {rolesState?.roles?.length === 0 && (
                            <p className="containers-muted">No roles returned.</p>
                          )}
                          {rolesState?.roles?.map((role) => {
                            const roleKey = `${role.name}@${role.host ?? ''}`
                            const editingPassword = rolesState?.passwordFor === roleKey
                            return (
                              <div className="resource-backup-item" key={roleKey}>
                                <div className="resource-backup-head">
                                  <strong>
                                    {role.name}
                                    {role.host ? `@${role.host}` : ''}
                                  </strong>
                                  {role.managed && (
                                    <span className="resource-backup-badge verified">
                                      Fleet-managed
                                    </span>
                                  )}
                                  {role.superuser && (
                                    <span className="resource-backup-badge unverified">
                                      superuser
                                    </span>
                                  )}
                                  {resource.kind === 'postgres' && (
                                    <span className="resources-muted-inline">
                                      {role.canLogin ? 'login' : 'nologin'}
                                      {role.createDb ? ' · createdb' : ''}
                                      {role.createRole ? ' · createrole' : ''}
                                    </span>
                                  )}
                                </div>
                                {!role.managed && (
                                  <div className="resource-actions">
                                    <button
                                      className="containers-btn secondary small"
                                      type="button"
                                      onClick={() =>
                                        setRolesStates((previous) => ({
                                          ...previous,
                                          [resource.id]: {
                                            ...previous[resource.id],
                                            loading: false,
                                            passwordFor: editingPassword ? undefined : roleKey,
                                            passwordValue: ''
                                          }
                                        }))
                                      }
                                      disabled={rolesState?.busy}
                                    >
                                      {editingPassword ? 'Cancel password' : 'Set password'}
                                    </button>
                                    <button
                                      className="containers-btn secondary small"
                                      type="button"
                                      onClick={() => void deleteRole(resource, role)}
                                      disabled={rolesState?.busy}
                                    >
                                      Delete
                                    </button>
                                  </div>
                                )}
                                {editingPassword && (
                                  <div className="resource-delete-row">
                                    <input
                                      type="password"
                                      aria-label={`New password for ${role.name}`}
                                      value={rolesState?.passwordValue ?? ''}
                                      placeholder="New password (8+ chars)"
                                      onChange={(event) =>
                                        setRolesStates((previous) => ({
                                          ...previous,
                                          [resource.id]: {
                                            ...previous[resource.id],
                                            loading: false,
                                            passwordValue: event.target.value
                                          }
                                        }))
                                      }
                                      autoComplete="new-password"
                                      disabled={rolesState?.busy}
                                    />
                                    <button
                                      className="containers-btn primary small"
                                      type="button"
                                      onClick={() => void saveRolePassword(resource, role)}
                                      disabled={rolesState?.busy}
                                    >
                                      Save password
                                    </button>
                                  </div>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      )}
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
