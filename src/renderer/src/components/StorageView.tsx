import { useEffect, useState, type FormEvent } from 'react'
import type {
  DeviceSnapshot,
  ManagedResourceAction,
  ManagedResourceView,
  OverlayNetworkInfo,
  S3BucketInfo,
  S3ObjectInfo
} from '@shared/types'
import './containers.css'
import './resources.css'

interface ResourceMessage {
  kind: 'error' | 'success'
  text: string
}

interface BucketListState {
  loading: boolean
  list: S3BucketInfo[]
  error?: string
}

interface ObjectListState {
  loading: boolean
  list: S3ObjectInfo[]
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

function formatBytes(bytes?: number): string {
  if (bytes === undefined) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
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

function base64ToBlob(contentBase64: string, contentType: string): Blob {
  const binary = atob(contentBase64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return new Blob([bytes], { type: contentType || 'application/octet-stream' })
}

export function StorageView(): React.JSX.Element {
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
  const [copyNote, setCopyNote] = useState('')

  const [bucketsOpen, setBucketsOpen] = useState<Record<string, boolean>>({})
  const [buckets, setBuckets] = useState<Record<string, BucketListState>>({})
  const [bucketInputs, setBucketInputs] = useState<Record<string, string>>({})
  const [selectedBuckets, setSelectedBuckets] = useState<Record<string, string>>({})
  const [bucketMessages, setBucketMessages] = useState<Record<string, ResourceMessage>>({})
  const [objects, setObjects] = useState<Record<string, ObjectListState>>({})
  const [objectKeyInputs, setObjectKeyInputs] = useState<Record<string, string>>({})
  const [uploadFiles, setUploadFiles] = useState<Record<string, File | null>>({})
  const [fileInputNonce, setFileInputNonce] = useState<Record<string, number>>({})
  const [busyOps, setBusyOps] = useState<Record<string, boolean>>({})
  const [resourceDeleteConfirm, setResourceDeleteConfirm] = useState<
    Record<string, { value: string; error?: string }>
  >({})
  const [bucketDeleteConfirm, setBucketDeleteConfirm] = useState<
    Record<string, { bucket: string; value: string; error?: string }>
  >({})

  async function refreshResources(silent = false): Promise<void> {
    if (!api?.getResourcesOverview) {
      setOverviewError('Restart Fleet to load managed storage.')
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
      setResources(result.resources.filter((resource) => resource.kind === 's3'))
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
      setOverviewError('Restart Fleet to load managed storage.')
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
    if (!api?.createStorage) {
      setFormError('Restart Fleet to load object storage provisioning.')
      return
    }
    const trimmedName = name.trim()
    if (!trimmedName) {
      setFormError('Enter a storage name.')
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
      const result = await api.createStorage({
        name: trimmedName,
        deviceId,
        ...(networkName
          ? { networkName, ...(networkAlias.trim() ? { networkAlias: networkAlias.trim() } : {}) }
          : {}),
        ...(cpusValue !== undefined ? { cpus: cpusValue } : {}),
        ...(memoryValue !== undefined ? { memoryMb: memoryValue } : {})
      })
      if (!result.ok || !result.resource) {
        setFormError(result.error ?? 'Unable to provision object storage.')
        return
      }
      const created = result.resource
      setResources((previous) => [created, ...previous.filter((item) => item.id !== created.id)])
      setFormSuccess(
        result.output ?? `Object storage “${created.name}” is running on ${created.deviceName}.`
      )
      setName('')
      setNetworkAlias('')
      void refreshResources(true)
    } catch (error) {
      setFormError(errorText(error, 'Unable to provision object storage.'))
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
        `Recreate the container for “${resource.name}”?\n\nThe persistent volume “${resource.volumeName}” and credentials are preserved, so buckets and objects survive. The S3 API is briefly unavailable.`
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
        setFormSuccess(`Object storage “${resource.name}” and its data were deleted.`)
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
            text: result.error ?? `Unable to ${action} the storage resource.`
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
          text: errorText(error, `Unable to ${action} the storage resource.`)
        }
      }))
    } finally {
      setPending(null)
    }
  }

  function setBucketMessage(resourceId: string, message: ResourceMessage | null): void {
    setBucketMessages((previous) => {
      const next = { ...previous }
      if (message) next[resourceId] = message
      else delete next[resourceId]
      return next
    })
  }

  function setBusy(key: string, value: boolean): void {
    setBusyOps((previous) => {
      const next = { ...previous }
      if (value) next[key] = true
      else delete next[key]
      return next
    })
  }

  async function loadBuckets(resource: ManagedResourceView): Promise<void> {
    if (!api?.listS3Buckets) return
    setBuckets((previous) => ({
      ...previous,
      [resource.id]: {
        loading: true,
        list: previous[resource.id]?.list ?? [],
        error: undefined
      }
    }))
    try {
      const result = await api.listS3Buckets(resource.id)
      if (!result.ok) {
        setBuckets((previous) => ({
          ...previous,
          [resource.id]: {
            loading: false,
            list: previous[resource.id]?.list ?? [],
            error: result.error ?? 'Unable to list buckets.'
          }
        }))
        return
      }
      setBuckets((previous) => ({
        ...previous,
        [resource.id]: { loading: false, list: result.buckets }
      }))
      const selected = selectedBuckets[resource.id]
      if (selected && !result.buckets.some((bucket) => bucket.name === selected)) {
        setSelectedBuckets((previous) => {
          const next = { ...previous }
          delete next[resource.id]
          return next
        })
      }
    } catch (error) {
      setBuckets((previous) => ({
        ...previous,
        [resource.id]: {
          loading: false,
          list: previous[resource.id]?.list ?? [],
          error: errorText(error, 'Unable to list buckets.')
        }
      }))
    }
  }

  async function toggleBuckets(resource: ManagedResourceView): Promise<void> {
    const next = !bucketsOpen[resource.id]
    setBucketsOpen((previous) => ({ ...previous, [resource.id]: next }))
    setBucketMessage(resource.id, null)
    if (next) await loadBuckets(resource)
  }

  async function createBucket(resource: ManagedResourceView): Promise<void> {
    if (!api?.createS3Bucket) return
    const bucket = (bucketInputs[resource.id] ?? '').trim()
    if (!bucket) {
      setBucketMessage(resource.id, { kind: 'error', text: 'Enter a bucket name.' })
      return
    }
    const key = `bucket:${resource.id}`
    setBusy(key, true)
    setBucketMessage(resource.id, null)
    try {
      const result = await api.createS3Bucket({ resourceId: resource.id, name: bucket })
      if (!result.ok) {
        setBucketMessage(resource.id, {
          kind: 'error',
          text: result.error ?? 'Unable to create the bucket.'
        })
        return
      }
      setBucketInputs((previous) => ({ ...previous, [resource.id]: '' }))
      setBucketMessage(resource.id, { kind: 'success', text: `Bucket “${bucket}” created.` })
      await loadBuckets(resource)
    } catch (error) {
      setBucketMessage(resource.id, {
        kind: 'error',
        text: errorText(error, 'Unable to create the bucket.')
      })
    } finally {
      setBusy(key, false)
    }
  }

  async function deleteBucket(
    resource: ManagedResourceView,
    bucket: string,
    confirmName?: string
  ): Promise<void> {
    if (!api?.deleteS3Bucket || !confirmName) return
    const key = `bucket:${resource.id}`
    setBusy(key, true)
    setBucketMessage(resource.id, null)
    try {
      const result = await api.deleteS3Bucket({
        resourceId: resource.id,
        bucket,
        confirmed: true,
        confirmName
      })
      if (!result.ok) {
        setBucketMessage(resource.id, {
          kind: 'error',
          text: result.error ?? 'Unable to delete the bucket.'
        })
        return
      }
      setBucketMessage(resource.id, { kind: 'success', text: `Bucket “${bucket}” deleted.` })
      setBucketDeleteConfirm((previous) => {
        const next = { ...previous }
        delete next[`${resource.id}:${bucket}`]
        return next
      })
      if (selectedBuckets[resource.id] === bucket) {
        setSelectedBuckets((previous) => {
          const next = { ...previous }
          delete next[resource.id]
          return next
        })
      }
      await loadBuckets(resource)
    } catch (error) {
      setBucketMessage(resource.id, {
        kind: 'error',
        text: errorText(error, 'Unable to delete the bucket.')
      })
    } finally {
      setBusy(key, false)
    }
  }

  function requestResourceDelete(resource: ManagedResourceView): void {
    setResourceDeleteConfirm((previous) => ({ ...previous, [resource.id]: { value: '' } }))
    setMessages((previous) => {
      const next = { ...previous }
      delete next[resource.id]
      return next
    })
  }

  function cancelResourceDelete(resourceId: string): void {
    setResourceDeleteConfirm((previous) => {
      const next = { ...previous }
      delete next[resourceId]
      return next
    })
  }

  function confirmResourceDelete(resource: ManagedResourceView): void {
    const entry = resourceDeleteConfirm[resource.id]
    if (!entry) return
    if (entry.value.trim() !== resource.name) {
      setResourceDeleteConfirm((previous) => ({
        ...previous,
        [resource.id]: {
          ...entry,
          error: `Type “${resource.name}” exactly to confirm deletion.`
        }
      }))
      return
    }
    cancelResourceDelete(resource.id)
    void runAction(resource, 'remove', entry.value.trim())
  }

  function requestBucketDelete(resource: ManagedResourceView, bucket: string): void {
    setBucketDeleteConfirm((previous) => ({
      ...previous,
      [`${resource.id}:${bucket}`]: { bucket, value: '' }
    }))
    setBucketMessage(resource.id, null)
  }

  function cancelBucketDelete(resourceId: string, bucket: string): void {
    setBucketDeleteConfirm((previous) => {
      const next = { ...previous }
      delete next[`${resourceId}:${bucket}`]
      return next
    })
  }

  function confirmBucketDelete(resource: ManagedResourceView, bucket: string): void {
    const confirmKey = `${resource.id}:${bucket}`
    const entry = bucketDeleteConfirm[confirmKey]
    if (!entry) return
    if (entry.value.trim() !== bucket) {
      setBucketDeleteConfirm((previous) => ({
        ...previous,
        [confirmKey]: {
          ...entry,
          error: `Type “${bucket}” exactly to confirm deletion.`
        }
      }))
      return
    }
    cancelBucketDelete(resource.id, bucket)
    void deleteBucket(resource, bucket, entry.value.trim())
  }

  function objectKeyFor(resourceId: string, bucket: string): string {
    return `${resourceId}:${bucket}`
  }

  async function loadObjects(
    resource: ManagedResourceView,
    bucket: string
  ): Promise<void> {
    if (!api?.listS3Objects) return
    const key = objectKeyFor(resource.id, bucket)
    setObjects((previous) => ({
      ...previous,
      [key]: { loading: true, list: previous[key]?.list ?? [], error: undefined }
    }))
    try {
      const result = await api.listS3Objects({ resourceId: resource.id, bucket })
      if (!result.ok) {
        setObjects((previous) => ({
          ...previous,
          [key]: {
            loading: false,
            list: previous[key]?.list ?? [],
            error: result.error ?? 'Unable to list objects.'
          }
        }))
        return
      }
      setObjects((previous) => ({
        ...previous,
        [key]: { loading: false, list: result.objects }
      }))
    } catch (error) {
      setObjects((previous) => ({
        ...previous,
        [key]: {
          loading: false,
          list: previous[key]?.list ?? [],
          error: errorText(error, 'Unable to list objects.')
        }
      }))
    }
  }

  async function openBucket(resource: ManagedResourceView, bucket: string): Promise<void> {
    setSelectedBuckets((previous) => ({ ...previous, [resource.id]: bucket }))
    setBucketMessage(resource.id, null)
    await loadObjects(resource, bucket)
  }

  async function uploadObject(resource: ManagedResourceView, bucket: string): Promise<void> {
    if (!api?.putS3Object) return
    const file = uploadFiles[resource.id] ?? null
    if (!file) {
      setBucketMessage(resource.id, { kind: 'error', text: 'Choose a file to upload.' })
      return
    }
    const key = (objectKeyInputs[resource.id] ?? '').trim() || file.name
    const busyKey = `object:${resource.id}:${bucket}`
    setBusy(busyKey, true)
    setBucketMessage(resource.id, null)
    try {
      const buffer = await file.arrayBuffer()
      const result = await api.putS3Object({
        resourceId: resource.id,
        bucket,
        key,
        contentBase64: arrayBufferToBase64(buffer),
        contentType: file.type || 'application/octet-stream'
      })
      if (!result.ok) {
        setBucketMessage(resource.id, {
          kind: 'error',
          text: result.error ?? 'Unable to upload the object.'
        })
        return
      }
      setObjectKeyInputs((previous) => ({ ...previous, [resource.id]: '' }))
      setUploadFiles((previous) => ({ ...previous, [resource.id]: null }))
      setFileInputNonce((previous) => ({
        ...previous,
        [resource.id]: (previous[resource.id] ?? 0) + 1
      }))
      setBucketMessage(resource.id, {
        kind: 'success',
        text: `Uploaded “${key}” to “${bucket}” (${formatBytes(buffer.byteLength)}).`
      })
      await loadObjects(resource, bucket)
    } catch (error) {
      setBucketMessage(resource.id, {
        kind: 'error',
        text: errorText(error, 'Unable to upload the object.')
      })
    } finally {
      setBusy(busyKey, false)
    }
  }

  async function deleteObject(
    resource: ManagedResourceView,
    bucket: string,
    objectKey: string
  ): Promise<void> {
    if (!api?.deleteS3Object) return
    const confirmed = window.confirm(
      `Delete object “${objectKey}” from “${bucket}”? This permanently deletes the stored data.`
    )
    if (!confirmed) return
    const busyKey = `object:${resource.id}:${bucket}`
    setBusy(busyKey, true)
    setBucketMessage(resource.id, null)
    try {
      const result = await api.deleteS3Object({
        resourceId: resource.id,
        bucket,
        key: objectKey,
        confirmed: true
      })
      if (!result.ok) {
        setBucketMessage(resource.id, {
          kind: 'error',
          text: result.error ?? 'Unable to delete the object.'
        })
        return
      }
      setBucketMessage(resource.id, {
        kind: 'success',
        text: `Deleted object “${objectKey}”.`
      })
      await loadObjects(resource, bucket)
    } catch (error) {
      setBucketMessage(resource.id, {
        kind: 'error',
        text: errorText(error, 'Unable to delete the object.')
      })
    } finally {
      setBusy(busyKey, false)
    }
  }

  async function downloadObject(
    resource: ManagedResourceView,
    bucket: string,
    objectKey: string
  ): Promise<void> {
    if (!api?.getS3Object) return
    const busyKey = `object:${resource.id}:${bucket}`
    setBusy(busyKey, true)
    setBucketMessage(resource.id, null)
    try {
      const result = await api.getS3Object({ resourceId: resource.id, bucket, key: objectKey })
      if (!result.ok || !result.contentBase64) {
        setBucketMessage(resource.id, {
          kind: 'error',
          text: result.error ?? 'Unable to download the object.'
        })
        return
      }
      const blob = base64ToBlob(result.contentBase64, result.contentType ?? 'application/octet-stream')
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = objectKey.split('/').pop() || 'object'
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      setBucketMessage(resource.id, {
        kind: 'success',
        text: `Downloaded “${objectKey}” (${formatBytes(result.size)}).`
      })
    } catch (error) {
      setBucketMessage(resource.id, {
        kind: 'error',
        text: errorText(error, 'Unable to download the object.')
      })
    } finally {
      setBusy(busyKey, false)
    }
  }

  return (
    <div className="containers-view resources-view">
      <header className="containers-head">
        <div className="eyebrow">Storage</div>
        <h1>Managed S3-compatible object storage</h1>
        <p>
          Provision MinIO object storage on a connected device with a persistent volume and
          generated S3 credentials. Create buckets, upload and download objects through Fleet’s S3
          API client over an SSH tunnel, or connect apps through the local or overlay endpoint.
          Recreating the container preserves buckets and objects; deleting the resource requires
          typing its exact name and removes all data.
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
          <div className="eyebrow">New object storage</div>
          <h2>Provision MinIO</h2>

          <form className="containers-form" onSubmit={(event) => void handleCreate(event)}>
            <div className="resources-row-2">
              <label className="containers-field">
                <span>Storage name</span>
                <input
                  type="text"
                  aria-label="Storage name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="media-storage"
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
                  placeholder="s3"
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
              Uses image <code>bitnamilegacy/minio:latest</code> with generated access/secret keys,
              a persistent volume at <code>/bitnami/minio/data</code>, and loopback-only API and
              console ports exposed through SSH tunnels.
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
              {creating ? 'Provisioning object storage…' : 'Create MinIO object storage'}
            </button>
          </form>
        </section>

        <section className="containers-card">
          <div className="resources-card-head">
            <div>
              <div className="eyebrow">Managed object storage</div>
              <h2>S3 resources</h2>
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
            <p className="containers-muted">No managed object storage yet.</p>
          ) : (
            <div className="container-list">
              {resources.map((resource) => {
                const s3 = resource.s3
                const message = messages[resource.id]
                const bucketMessage = bucketMessages[resource.id]
                const bucketState = buckets[resource.id]
                const bucketsVisible = Boolean(bucketsOpen[resource.id])
                const selectedBucket = selectedBuckets[resource.id]
                const objectListKey = selectedBucket
                  ? objectKeyFor(resource.id, selectedBucket)
                  : ''
                const objectState = objectListKey ? objects[objectListKey] : undefined
                const busy = pending?.resourceId === resource.id
                const pendingAction = busy ? pending?.action : undefined
                const running = resource.state === 'running'
                const uploadFile = uploadFiles[resource.id] ?? null
                const bucketBusy = Boolean(busyOps[`bucket:${resource.id}`])
                const objectBusy = Boolean(
                  busyOps[`object:${resource.id}:${selectedBucket ?? ''}`]
                )
                return (
                  <article className="container-card resource-card" key={resource.id}>
                    <div className="container-card-head">
                      <div className="container-title">
                        <h3>
                          {resource.name}
                          <span className="resource-kind-badge">S3</span>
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
                      {resource.hostPort && <span>API loopback port {resource.hostPort}</span>}
                      <span>{resource.state}</span>
                    </div>

                    {resource.lastError && (
                      <p className="containers-error resource-error">{resource.lastError}</p>
                    )}

                    {s3 && (
                      <>
                        <dl className="resource-facts">
                          <div>
                            <dt>Region</dt>
                            <dd>
                              <code>{s3.region}</code>
                              <button
                                className="resource-copy"
                                type="button"
                                onClick={() => void copyText(s3.region, 'Region')}
                              >
                                Copy
                              </button>
                            </dd>
                          </div>
                          <div>
                            <dt>Access key</dt>
                            <dd>
                              <code>{s3.accessKey}</code>
                              <button
                                className="resource-copy"
                                type="button"
                                onClick={() => void copyText(s3.accessKey, 'Access key')}
                              >
                                Copy
                              </button>
                            </dd>
                          </div>
                          <div>
                            <dt>Secret key</dt>
                            <dd>
                              <code>{s3.secretKey}</code>
                              <button
                                className="resource-copy"
                                type="button"
                                onClick={() => void copyText(s3.secretKey, 'Secret key')}
                              >
                                Copy
                              </button>
                            </dd>
                          </div>
                          <div>
                            <dt>S3 API endpoint</dt>
                            <dd>
                              {s3.apiEndpoint ? (
                                <>
                                  <code className="resource-connection">{s3.apiEndpoint}</code>
                                  <button
                                    className="resource-copy"
                                    type="button"
                                    onClick={() => void copyText(s3.apiEndpoint!, 'API endpoint')}
                                  >
                                    Copy
                                  </button>
                                </>
                              ) : (
                                <span className="resources-muted-inline">
                                  Available when the device is connected and the storage is
                                  running.
                                </span>
                              )}
                            </dd>
                          </div>
                          {s3.consoleUrl && (
                            <div>
                              <dt>Console</dt>
                              <dd>
                                <a
                                  className="resource-link"
                                  href={s3.consoleUrl}
                                  target="_blank"
                                  rel="noreferrer"
                                >
                                  {s3.consoleUrl}
                                </a>
                                <button
                                  className="resource-copy"
                                  type="button"
                                  onClick={() => void copyText(s3.consoleUrl!, 'Console URL')}
                                >
                                  Copy
                                </button>
                              </dd>
                            </div>
                          )}
                          {s3.apiEndpoint && (
                            <div>
                              <dt>CLI example</dt>
                              <dd>
                                <code className="resource-connection">
                                  {`AWS_ACCESS_KEY_ID=${s3.accessKey} AWS_SECRET_ACCESS_KEY=${s3.secretKey} AWS_DEFAULT_REGION=${s3.region} aws --endpoint-url ${s3.apiEndpoint} s3 ls`}
                                </code>
                              </dd>
                            </div>
                          )}
                        </dl>
                        <p className="resources-muted-inline">
                          Use path-style addressing with region <code>{s3.region}</code>. The
                          endpoint is a localhost SSH tunnel to the device loopback port
                          {resource.hostPort ? ` ${resource.hostPort}` : ''}.
                        </p>
                      </>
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
                        onClick={() => requestResourceDelete(resource)}
                        disabled={busy}
                      >
                        {pendingAction === 'remove' ? 'Deleting…' : 'Delete data & resource'}
                      </button>
                    </div>

                    {resourceDeleteConfirm[resource.id] && (
                      <div className="resource-delete-panel">
                        <p className="resources-note">
                          Deleting “{resource.name}” permanently deletes its container, all buckets
                          and objects, and persistent volume “{resource.volumeName}”. This cannot
                          be undone. Type the exact resource name “{resource.name}” to confirm.
                        </p>
                        <div className="resource-delete-row">
                          <input
                            type="text"
                            aria-label="Confirm resource name"
                            value={resourceDeleteConfirm[resource.id].value}
                            placeholder={resource.name}
                            onChange={(event) =>
                              setResourceDeleteConfirm((previous) => ({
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
                            onClick={() => confirmResourceDelete(resource)}
                            disabled={
                              busy || !resourceDeleteConfirm[resource.id].value.trim()
                            }
                          >
                            Delete forever
                          </button>
                          <button
                            className="containers-btn secondary small"
                            type="button"
                            onClick={() => cancelResourceDelete(resource.id)}
                            disabled={busy}
                          >
                            Cancel
                          </button>
                        </div>
                        {resourceDeleteConfirm[resource.id].error && (
                          <p className="containers-error">
                            {resourceDeleteConfirm[resource.id].error}
                          </p>
                        )}
                      </div>
                    )}

                    <div className="resource-console">
                      <button
                        className="containers-btn secondary small"
                        type="button"
                        onClick={() => void toggleBuckets(resource)}
                      >
                        {bucketsVisible ? 'Hide buckets & objects' : 'Buckets & objects'}
                      </button>

                      {bucketsVisible && (
                        <div className="resource-buckets-panel">
                          {bucketMessage && (
                            <p
                              className={
                                bucketMessage.kind === 'error'
                                  ? 'containers-error'
                                  : 'containers-success'
                              }
                              role={bucketMessage.kind === 'error' ? 'alert' : 'status'}
                            >
                              {bucketMessage.text}
                            </p>
                          )}

                          <div className="resource-bucket-create">
                            <label className="containers-field">
                              <span>New bucket</span>
                              <input
                                type="text"
                                aria-label="New bucket name"
                                value={bucketInputs[resource.id] ?? ''}
                                onChange={(event) =>
                                  setBucketInputs((previous) => ({
                                    ...previous,
                                    [resource.id]: event.target.value
                                  }))
                                }
                                placeholder="my-bucket"
                                spellCheck={false}
                                autoCapitalize="none"
                                autoCorrect="off"
                                disabled={bucketBusy}
                              />
                            </label>
                            <button
                              className="containers-btn primary small"
                              type="button"
                              onClick={() => void createBucket(resource)}
                              disabled={bucketBusy || !(bucketInputs[resource.id] ?? '').trim()}
                            >
                              {bucketBusy ? 'Working…' : 'Create bucket'}
                            </button>
                            <button
                              className="containers-btn secondary small"
                              type="button"
                              onClick={() => void loadBuckets(resource)}
                              disabled={bucketState?.loading}
                            >
                              {bucketState?.loading ? 'Refreshing…' : 'Refresh buckets'}
                            </button>
                          </div>

                          {bucketState?.error && (
                            <p className="containers-error" role="alert">
                              {bucketState.error}
                            </p>
                          )}

                          {!bucketState || bucketState.loading ? (
                            <p className="containers-muted">Loading buckets…</p>
                          ) : bucketState.list.length === 0 ? (
                            <p className="containers-muted">No buckets yet.</p>
                          ) : (
                            <div className="bucket-list">
                              {bucketState.list.map((bucket) => {
                                const selected = selectedBucket === bucket.name
                                const confirmKey = `${resource.id}:${bucket.name}`
                                const deleteState = bucketDeleteConfirm[confirmKey]
                                return (
                                  <div className="bucket-item" key={bucket.name}>
                                    <div
                                      className={`bucket-row${selected ? ' selected' : ''}`}
                                    >
                                      <div className="bucket-info">
                                        <b>{bucket.name}</b>
                                        {bucket.createdAt && (
                                          <small>
                                            created {new Date(bucket.createdAt).toLocaleString()}
                                          </small>
                                        )}
                                      </div>
                                      <div className="bucket-actions">
                                        <button
                                          className="containers-btn secondary small"
                                          type="button"
                                          onClick={() => void openBucket(resource, bucket.name)}
                                          disabled={busy}
                                        >
                                          {selected ? 'Reload objects' : 'Open objects'}
                                        </button>
                                        <button
                                          className="containers-btn secondary small"
                                          type="button"
                                          onClick={() =>
                                            requestBucketDelete(resource, bucket.name)
                                          }
                                          disabled={bucketBusy}
                                        >
                                          Delete bucket
                                        </button>
                                      </div>
                                    </div>
                                    {deleteState && (
                                      <div className="resource-delete-panel bucket-delete-panel">
                                        <p className="resources-note">
                                          Deleting bucket “{bucket.name}” permanently deletes it
                                          and any objects inside. The bucket must be empty. Type
                                          the exact bucket name “{bucket.name}” to confirm.
                                        </p>
                                        <div className="resource-delete-row">
                                          <input
                                            type="text"
                                            aria-label="Confirm bucket name"
                                            value={deleteState.value}
                                            placeholder={bucket.name}
                                            onChange={(event) =>
                                              setBucketDeleteConfirm((previous) => ({
                                                ...previous,
                                                [confirmKey]: {
                                                  ...deleteState,
                                                  value: event.target.value,
                                                  error: undefined
                                                }
                                              }))
                                            }
                                            spellCheck={false}
                                            autoCapitalize="none"
                                            autoCorrect="off"
                                            disabled={bucketBusy}
                                          />
                                          <button
                                            className="containers-btn primary small danger"
                                            type="button"
                                            onClick={() =>
                                              confirmBucketDelete(resource, bucket.name)
                                            }
                                            disabled={bucketBusy || !deleteState.value.trim()}
                                          >
                                            Delete forever
                                          </button>
                                          <button
                                            className="containers-btn secondary small"
                                            type="button"
                                            onClick={() =>
                                              cancelBucketDelete(resource.id, bucket.name)
                                            }
                                            disabled={bucketBusy}
                                          >
                                            Cancel
                                          </button>
                                        </div>
                                        {deleteState.error && (
                                          <p className="containers-error">
                                            {deleteState.error}
                                          </p>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                )
                              })}
                            </div>
                          )}

                          {selectedBucket && (
                            <div className="resource-objects-panel">
                              <div className="resource-subhead">
                                <span>
                                  Objects in <b>{selectedBucket}</b>
                                </span>
                                <button
                                  className="containers-btn secondary small"
                                  type="button"
                                  onClick={() => void loadObjects(resource, selectedBucket)}
                                  disabled={objectState?.loading}
                                >
                                  {objectState?.loading ? 'Loading…' : 'Refresh objects'}
                                </button>
                              </div>

                              <div className="resource-upload-row">
                                <label className="containers-field">
                                  <span>Object key (optional)</span>
                                  <input
                                    type="text"
                                    aria-label="Object key"
                                    value={objectKeyInputs[resource.id] ?? ''}
                                    onChange={(event) =>
                                      setObjectKeyInputs((previous) => ({
                                        ...previous,
                                        [resource.id]: event.target.value
                                      }))
                                    }
                                    placeholder="folder/file.txt"
                                    spellCheck={false}
                                    autoCapitalize="none"
                                    autoCorrect="off"
                                    disabled={objectBusy}
                                  />
                                </label>
                                <label className="containers-field">
                                  <span>File</span>
                                  <input
                                    key={fileInputNonce[resource.id] ?? 0}
                                    type="file"
                                    aria-label="Upload file"
                                    onChange={(event) => {
                                      const file = event.target.files?.[0] ?? null
                                      setUploadFiles((previous) => ({
                                        ...previous,
                                        [resource.id]: file
                                      }))
                                    }}
                                    disabled={objectBusy}
                                  />
                                </label>
                                <button
                                  className="containers-btn primary small"
                                  type="button"
                                  onClick={() => void uploadObject(resource, selectedBucket)}
                                  disabled={objectBusy || !uploadFile}
                                >
                                  {objectBusy ? 'Working…' : 'Upload object'}
                                </button>
                              </div>

                              {objectState?.error && (
                                <p className="containers-error" role="alert">
                                  {objectState.error}
                                </p>
                              )}

                              {!objectState || objectState.loading ? (
                                <p className="containers-muted">Loading objects…</p>
                              ) : objectState.list.length === 0 ? (
                                <p className="containers-muted">
                                  This bucket is empty. Upload a file to get started.
                                </p>
                              ) : (
                                <div className="object-list">
                                  {objectState.list.map((object) => (
                                    <div className="object-row" key={object.key}>
                                      <div className="object-info">
                                        <b>{object.key}</b>
                                        <small>
                                          {formatBytes(object.size)}
                                          {object.lastModified
                                            ? ` · ${new Date(object.lastModified).toLocaleString()}`
                                            : ''}
                                        </small>
                                      </div>
                                      <div className="bucket-actions">
                                        <button
                                          className="containers-btn secondary small"
                                          type="button"
                                          onClick={() =>
                                            void downloadObject(resource, selectedBucket, object.key)
                                          }
                                          disabled={objectBusy}
                                        >
                                          Download
                                        </button>
                                        <button
                                          className="containers-btn secondary small"
                                          type="button"
                                          onClick={() =>
                                            void deleteObject(resource, selectedBucket, object.key)
                                          }
                                          disabled={objectBusy}
                                        >
                                          Delete object
                                        </button>
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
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
