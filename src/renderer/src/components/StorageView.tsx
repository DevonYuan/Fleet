import { useEffect, useRef, useState, type DragEvent, type FormEvent } from 'react'
import type {
  DeviceSnapshot,
  ManagedResourceAction,
  ManagedResourceView,
  OverlayNetworkInfo,
  S3DownloadProgressEvent,
  S3HeadObjectResult,
  S3ObjectInfo
} from '@shared/types'
import './containers.css'
import './resources.css'

interface ResourceMessage {
  kind: 'error' | 'success'
  text: string
}

interface ObjectListState {
  loading: boolean
  objects: S3ObjectInfo[]
  prefixes: string[]
  isTruncated: boolean
  nextToken?: string
  error?: string
}

interface BrowserState {
  open: boolean
  prefix: string
  tokens: string[]
  list: ObjectListState
}

interface UploadState {
  uploadId?: string
  fileName?: string
  key?: string
  received: number
  total: number
  active: boolean
}

interface DownloadState {
  downloadId?: string
  key?: string
  received: number
  total?: number
  status: 'idle' | 'downloading' | 'done' | 'error'
  path?: string
  size?: number
  error?: string
}

interface InspectState {
  loading: boolean
  data?: S3HeadObjectResult
  error?: string
}

const RESOURCE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/
const BUCKET_NAME_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/
const UPLOAD_CHUNK_SIZE = 512 * 1024
const OBJECT_PAGE_SIZE = 100

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

function slugifyBucket(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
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
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function progressPercent(received: number, total?: number): number {
  if (!total || total <= 0) return received > 0 ? 100 : 0
  return Math.min(100, Math.max(0, Math.round((received / total) * 100)))
}

function formatProgress(received: number, total?: number): string {
  if (!total || total <= 0) return `${progressPercent(received, total)}% · ${formatBytes(received)}`
  return `${progressPercent(received, total)}% · ${formatBytes(received)} / ${formatBytes(total)}`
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

function emptyListState(loading = false): ObjectListState {
  return { loading, objects: [], prefixes: [], isTruncated: false }
}

function emptyBrowser(open = false): BrowserState {
  return { open, prefix: '', tokens: [], list: emptyListState() }
}

export function StorageView(): React.JSX.Element {
  const api = window.fleet as Partial<typeof window.fleet> | undefined

  const [resources, setResources] = useState<ManagedResourceView[]>([])
  const [loading, setLoading] = useState(false)
  const [overviewError, setOverviewError] = useState('')
  const [devices, setDevices] = useState<DeviceSnapshot[]>([])
  const [overlayNetworks, setOverlayNetworks] = useState<OverlayNetworkInfo[]>([])

  const [name, setName] = useState('')
  const [bucketName, setBucketName] = useState('')
  const [bucketEdited, setBucketEdited] = useState(false)
  const [estimatedStorageGb, setEstimatedStorageGb] = useState('2')
  const [deviceId, setDeviceId] = useState('auto')
  const [networkName, setNetworkName] = useState('')
  const [networkAlias, setNetworkAlias] = useState('')
  const [cpus, setCpus] = useState('')
  const [memoryMb, setMemoryMb] = useState('')
  const [creating, setCreating] = useState(false)
  const [formError, setFormError] = useState('')
  const [formSuccess, setFormSuccess] = useState('')

  const [pending, setPending] = useState<{
    resourceId: string
    action: ManagedResourceAction
  } | null>(null)
  const [messages, setMessages] = useState<Record<string, ResourceMessage>>({})
  const [copyNote, setCopyNote] = useState('')
  const [secretVisible, setSecretVisible] = useState<Record<string, boolean>>({})
  const [deleteConfirm, setDeleteConfirm] = useState<
    Record<string, { value: string; error?: string }>
  >({})
  const [bucketDeleteConfirm, setBucketDeleteConfirm] = useState<
    Record<string, { value: string; error?: string }>
  >({})
  const [browsers, setBrowsers] = useState<Record<string, BrowserState>>({})
  const [bucketMissing, setBucketMissing] = useState<Record<string, boolean>>({})
  const [bucketBusy, setBucketBusy] = useState<Record<string, boolean>>({})
  const [objectBusy, setObjectBusy] = useState<Record<string, boolean>>({})
  const [uploads, setUploads] = useState<Record<string, UploadState>>({})
  const [downloads, setDownloads] = useState<Record<string, DownloadState>>({})
  const [inspectStates, setInspectStates] = useState<Record<string, InspectState>>({})
  const [objectKeyInputs, setObjectKeyInputs] = useState<Record<string, string>>({})
  const [uploadFiles, setUploadFiles] = useState<Record<string, File | null>>({})
  const [fileInputNonces, setFileInputNonces] = useState<Record<string, number>>({})
  const [dragActive, setDragActive] = useState<Record<string, boolean>>({})
  const uploadCancelRef = useRef<Record<string, boolean>>({})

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
      // Device/network lookup is best effort; provisioning reports errors.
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

  useEffect(() => {
    const unsubscribe = api?.onS3DownloadProgress?.((event: S3DownloadProgressEvent) => {
      setDownloads((previous) => {
        const current = previous[event.resourceId]
        if (!current) return previous
        if (event.state === 'progress') {
          return {
            ...previous,
            [event.resourceId]: {
              ...current,
              downloadId: current.downloadId ?? event.downloadId,
              received: event.receivedBytes,
              ...(event.totalBytes !== undefined ? { total: event.totalBytes } : {}),
              status: 'downloading'
            }
          }
        }
        if (event.state === 'done') {
          return {
            ...previous,
            [event.resourceId]: {
              ...current,
              downloadId: undefined,
              received: event.receivedBytes,
              ...(event.size !== undefined ? { total: event.size, size: event.size } : {}),
              path: event.path,
              status: 'done'
            }
          }
        }
        return {
          ...previous,
          [event.resourceId]: {
            ...current,
            downloadId: undefined,
            status: 'error',
            error: event.error ?? 'Unable to download the object.'
          }
        }
      })
    })
    return () => unsubscribe?.()
  }, [api])

  function setResourceMessage(resourceId: string, message: ResourceMessage | null): void {
    setMessages((previous) => {
      const next = { ...previous }
      if (message) next[resourceId] = message
      else delete next[resourceId]
      return next
    })
  }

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
    const trimmedBucket = bucketName.trim().toLowerCase()
    if (!trimmedBucket) {
      setFormError('Enter a bucket name.')
      return
    }
    if (
      trimmedBucket.length < 3 ||
      trimmedBucket.length > 63 ||
      !BUCKET_NAME_PATTERN.test(trimmedBucket) ||
      trimmedBucket.includes('..') ||
      trimmedBucket.includes('.-') ||
      trimmedBucket.includes('-.') ||
      /^\d+\.\d+\.\d+\.\d+$/.test(trimmedBucket)
    ) {
      setFormError(
        'Bucket names must be 3–63 lowercase letters, digits, periods or hyphens, start and end with a letter or digit, and not look like an IP address.'
      )
      return
    }
    const estimated = Number(estimatedStorageGb.trim())
    if (!estimatedStorageGb.trim() || !Number.isFinite(estimated) || estimated <= 0) {
      setFormError('Estimated capacity must be a positive number of gigabytes.')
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
        bucketName: trimmedBucket,
        estimatedStorageGb: estimated,
        deviceId: deviceId || 'auto',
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
      setBucketName('')
      setBucketEdited(false)
      setNetworkAlias('')
      setCpus('')
      setMemoryMb('')
      void refreshResources(true)
    } catch (error) {
      setFormError(errorText(error, 'Unable to provision object storage.'))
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
        `Recreate the containers for “${resource.name}”?\n\nThe persistent volume “${resource.volumeName}”, bucket and objects are preserved. The S3 API is briefly unavailable.`
      )
      if (!confirmed) return
    }
    setPending({ resourceId: resource.id, action })
    setResourceMessage(resource.id, null)
    try {
      const result = await api.resourceAction({
        resourceId: resource.id,
        action,
        ...(action === 'remove' || action === 'delete-data'
          ? { confirmed: true, confirmName }
          : {})
      })
      if ((action === 'remove' || action === 'delete-data') && result.ok) {
        setResources((previous) => previous.filter((item) => item.id !== resource.id))
        setDeleteConfirm((previous) => {
          const next = { ...previous }
          delete next[resource.id]
          return next
        })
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
        setResourceMessage(resource.id, {
          kind: 'error',
          text: result.error ?? `Unable to ${action} the storage resource.`
        })
        return
      }
      const label =
        result.output ??
        (action === 'recreate'
          ? `Recreated “${resource.name}” while preserving its data volume.`
          : action === 'remove-instance'
            ? `Containers for “${resource.name}” removed; its data volume was kept.`
            : `${action[0].toUpperCase()}${action.slice(1)} completed for “${resource.name}”.`)
      setResourceMessage(resource.id, { kind: 'success', text: label })
      void refreshResources(true)
    } catch (error) {
      setResourceMessage(resource.id, {
        kind: 'error',
        text: errorText(error, `Unable to ${action} the storage resource.`)
      })
    } finally {
      setPending(null)
    }
  }

  function requestDelete(resource: ManagedResourceView): void {
    setDeleteConfirm((previous) => ({ ...previous, [resource.id]: { value: '' } }))
    setResourceMessage(resource.id, null)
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
        [resource.id]: { ...entry, error: `Type “${resource.name}” exactly to confirm deletion.` }
      }))
      return
    }
    cancelDelete(resource.id)
    void runAction(resource, 'delete-data', entry.value.trim())
  }

  async function loadObjects(
    resource: ManagedResourceView,
    prefix: string,
    tokens: string[]
  ): Promise<void> {
    const bucket = resource.s3?.bucketName
    if (!bucket) {
      setResourceMessage(resource.id, {
        kind: 'error',
        text: 'This resource has no bucket metadata. Recreate it to provision a bucket-scoped allocation.'
      })
      return
    }
    if (!api?.listS3Objects) {
      setResourceMessage(resource.id, {
        kind: 'error',
        text: 'Restart Fleet to load object browsing.'
      })
      return
    }
    setBrowsers((previous) => {
      const existing = previous[resource.id] ?? emptyBrowser(true)
      return {
        ...previous,
        [resource.id]: {
          ...existing,
          open: true,
          prefix,
          tokens,
          list: { ...existing.list, loading: true, error: undefined }
        }
      }
    })
    try {
      const token = tokens.length > 0 ? tokens[tokens.length - 1] : undefined
      const result = await api.listS3Objects({
        resourceId: resource.id,
        bucket,
        prefix,
        delimiter: '/',
        ...(token ? { continuationToken: token } : {}),
        maxKeys: OBJECT_PAGE_SIZE
      })
      const message = result.error ?? ''
      const missing = !result.ok && /NoSuchBucket|does not exist/i.test(message)
      setBucketMissing((previous) => ({
        ...previous,
        [resource.id]: result.ok ? false : missing || previous[resource.id] || false
      }))
      setBrowsers((previous) => {
        const existing = previous[resource.id] ?? emptyBrowser(true)
        return {
          ...previous,
          [resource.id]: {
            ...existing,
            open: true,
            prefix,
            tokens,
            list: result.ok
              ? {
                  loading: false,
                  objects: result.objects ?? [],
                  prefixes: result.prefixes ?? [],
                  isTruncated: Boolean(result.isTruncated),
                  nextToken: result.nextContinuationToken
                }
              : {
                  ...emptyListState(),
                  error: message || 'Unable to list objects.'
                }
          }
        }
      })
    } catch (error) {
      setBrowsers((previous) => {
        const existing = previous[resource.id] ?? emptyBrowser(true)
        return {
          ...previous,
          [resource.id]: {
            ...existing,
            open: true,
            prefix,
            tokens,
            list: {
              ...emptyListState(),
              error: errorText(error, 'Unable to list objects.')
            }
          }
        }
      })
    }
  }

  async function toggleBrowser(resource: ManagedResourceView): Promise<void> {
    const current = browsers[resource.id] ?? emptyBrowser(false)
    if (current.open) {
      setBrowsers((previous) => ({
        ...previous,
        [resource.id]: { ...(previous[resource.id] ?? emptyBrowser()), open: false }
      }))
      return
    }
    setResourceMessage(resource.id, null)
    await loadObjects(resource, current.prefix, current.tokens)
  }

  async function createDefaultBucket(resource: ManagedResourceView): Promise<void> {
    const bucket = resource.s3?.bucketName
    if (!bucket || !api?.createS3Bucket) return
    setBucketBusy((previous) => ({ ...previous, [resource.id]: true }))
    setResourceMessage(resource.id, null)
    try {
      const result = await api.createS3Bucket({ resourceId: resource.id, name: bucket })
      if (!result.ok) {
        setResourceMessage(resource.id, {
          kind: 'error',
          text: result.error ?? 'Unable to create the bucket.'
        })
        return
      }
      setBucketMissing((previous) => ({ ...previous, [resource.id]: false }))
      setResourceMessage(resource.id, {
        kind: 'success',
        text: `Bucket “${bucket}” created.`
      })
      const browser = browsers[resource.id]
      await loadObjects(resource, browser?.prefix ?? '', browser?.tokens ?? [])
    } catch (error) {
      setResourceMessage(resource.id, {
        kind: 'error',
        text: errorText(error, 'Unable to create the bucket.')
      })
    } finally {
      setBucketBusy((previous) => ({ ...previous, [resource.id]: false }))
    }
  }

  function requestBucketDelete(resource: ManagedResourceView, bucket: string): void {
    setBucketDeleteConfirm((previous) => ({
      ...previous,
      [resource.id]: { value: '', error: `Type “${bucket}” exactly to confirm deletion.` }
    }))
    setResourceMessage(resource.id, null)
  }

  function cancelBucketDelete(resourceId: string): void {
    setBucketDeleteConfirm((previous) => {
      const next = { ...previous }
      delete next[resourceId]
      return next
    })
  }

  async function confirmBucketDelete(
    resource: ManagedResourceView,
    bucket: string
  ): Promise<void> {
    const entry = bucketDeleteConfirm[resource.id]
    if (!entry) return
    if (entry.value.trim() !== bucket) {
      setBucketDeleteConfirm((previous) => ({
        ...previous,
        [resource.id]: {
          ...entry,
          error: `Type “${bucket}” exactly to confirm deletion.`
        }
      }))
      return
    }
    if (!api?.deleteS3Bucket) return
    setBucketBusy((previous) => ({ ...previous, [resource.id]: true }))
    setResourceMessage(resource.id, null)
    try {
      const result = await api.deleteS3Bucket({
        resourceId: resource.id,
        bucket,
        confirmed: true,
        confirmName: entry.value.trim()
      })
      if (!result.ok) {
        setBucketDeleteConfirm((previous) => ({
          ...previous,
          [resource.id]: { ...entry, error: result.error ?? 'Unable to delete the bucket.' }
        }))
        return
      }
      setBucketDeleteConfirm((previous) => {
        const next = { ...previous }
        delete next[resource.id]
        return next
      })
      setBucketMissing((previous) => ({ ...previous, [resource.id]: true }))
      setBrowsers((previous) => {
        const existing = previous[resource.id] ?? emptyBrowser(true)
        return {
          ...previous,
          [resource.id]: {
            ...existing,
            prefix: '',
            tokens: [],
            list: emptyListState()
          }
        }
      })
      setResourceMessage(resource.id, {
        kind: 'success',
        text: `Bucket “${bucket}” deleted. The storage service remains running without a bucket.`
      })
    } catch (error) {
      setBucketDeleteConfirm((previous) => ({
        ...previous,
        [resource.id]: { ...entry, error: errorText(error, 'Unable to delete the bucket.') }
      }))
    } finally {
      setBucketBusy((previous) => ({ ...previous, [resource.id]: false }))
    }
  }

  async function uploadObject(resource: ManagedResourceView): Promise<void> {
    const bucket = resource.s3?.bucketName
    if (!bucket || !api?.startS3Upload || !api?.writeS3UploadChunk || !api?.finishS3Upload) {
      setResourceMessage(resource.id, {
        kind: 'error',
        text: 'Restart Fleet to load S3 uploads.'
      })
      return
    }
    const file = uploadFiles[resource.id] ?? null
    if (!file) {
      setResourceMessage(resource.id, { kind: 'error', text: 'Choose a file to upload.' })
      return
    }
    if (uploads[resource.id]?.active) return
    const browser = browsers[resource.id] ?? emptyBrowser(true)
    const rawKey = (objectKeyInputs[resource.id] ?? '').trim()
    const key = rawKey ? rawKey.replace(/^\/+/, '') : `${browser.prefix}${file.name}`
    if (!key) {
      setResourceMessage(resource.id, { kind: 'error', text: 'Enter an object key.' })
      return
    }

    uploadCancelRef.current[resource.id] = false
    setResourceMessage(resource.id, null)
    setUploads((previous) => ({
      ...previous,
      [resource.id]: {
        fileName: file.name,
        key,
        received: 0,
        total: file.size,
        active: true
      }
    }))

    let uploadId: string | undefined
    try {
      const start = await api.startS3Upload({
        resourceId: resource.id,
        bucket,
        key,
        size: file.size,
        contentType: file.type || 'application/octet-stream'
      })
      if (!start.ok || !start.uploadId) {
        throw new Error(start.error ?? 'Unable to start the upload.')
      }
      uploadId = start.uploadId
      setUploads((previous) => ({
        ...previous,
        [resource.id]: { ...previous[resource.id], uploadId, fileName: file.name, key }
      }))

      let offset = 0
      while (offset < file.size) {
        if (uploadCancelRef.current[resource.id]) break
        const end = Math.min(file.size, offset + UPLOAD_CHUNK_SIZE)
        const buffer = await file.slice(offset, end).arrayBuffer()
        const written = await api.writeS3UploadChunk({
          uploadId,
          contentBase64: arrayBufferToBase64(buffer)
        })
        if (!written.ok) throw new Error(written.error ?? 'Unable to upload the object data.')
        offset = end
        setUploads((previous) => {
          const current = previous[resource.id]
          if (!current) return previous
          return {
            ...previous,
            [resource.id]: {
              ...current,
              received: written.receivedBytes ?? offset,
              total: written.size ?? file.size
            }
          }
        })
      }

      if (uploadCancelRef.current[resource.id]) {
        await api.cancelS3Upload?.({ uploadId }).catch(() => undefined)
        setUploads((previous) => ({
          ...previous,
          [resource.id]: { received: 0, total: 0, active: false }
        }))
        setResourceMessage(resource.id, { kind: 'success', text: 'Upload cancelled.' })
        return
      }

      setUploads((previous) => ({
        ...previous,
        [resource.id]: { ...previous[resource.id], received: file.size, total: file.size }
      }))
      const finish = await api.finishS3Upload({ uploadId })
      uploadId = undefined
      if (!finish.ok) {
        if (uploadCancelRef.current[resource.id]) {
          setUploads((previous) => ({
            ...previous,
            [resource.id]: { received: 0, total: 0, active: false }
          }))
          setResourceMessage(resource.id, { kind: 'success', text: 'Upload cancelled.' })
          return
        }
        throw new Error(finish.error ?? 'Unable to finish the upload.')
      }
      setUploads((previous) => ({
        ...previous,
        [resource.id]: { received: 0, total: 0, active: false }
      }))
      setObjectKeyInputs((previous) => ({ ...previous, [resource.id]: '' }))
      setUploadFiles((previous) => ({ ...previous, [resource.id]: null }))
      setFileInputNonces((previous) => ({
        ...previous,
        [resource.id]: (previous[resource.id] ?? 0) + 1
      }))
      setResourceMessage(resource.id, {
        kind: 'success',
        text: `Uploaded “${key}” (${formatBytes(file.size)}).`
      })
      await loadObjects(resource, browser.prefix, browser.tokens)
    } catch (error) {
      if (uploadId) {
        await api.cancelS3Upload?.({ uploadId }).catch(() => undefined)
      }
      setUploads((previous) => ({
        ...previous,
        [resource.id]: { received: 0, total: 0, active: false }
      }))
      if (uploadCancelRef.current[resource.id]) {
        setResourceMessage(resource.id, { kind: 'success', text: 'Upload cancelled.' })
      } else {
        setResourceMessage(resource.id, {
          kind: 'error',
          text: errorText(error, 'Unable to upload the object.')
        })
      }
    }
  }

  async function cancelUpload(resource: ManagedResourceView): Promise<void> {
    uploadCancelRef.current[resource.id] = true
    const uploadId = uploads[resource.id]?.uploadId
    if (uploadId && api?.cancelS3Upload) {
      await api.cancelS3Upload({ uploadId }).catch(() => undefined)
    }
    setUploads((previous) => ({
      ...previous,
      [resource.id]: { received: 0, total: 0, active: false }
    }))
    setResourceMessage(resource.id, { kind: 'success', text: 'Upload cancelled.' })
  }

  async function startDownload(resource: ManagedResourceView, key: string): Promise<void> {
    const bucket = resource.s3?.bucketName
    if (!bucket || !api?.startS3Download) {
      setResourceMessage(resource.id, {
        kind: 'error',
        text: 'Restart Fleet to load S3 downloads.'
      })
      return
    }
    if (downloads[resource.id]?.status === 'downloading') return
    setResourceMessage(resource.id, null)
    setDownloads((previous) => ({
      ...previous,
      [resource.id]: { key, received: 0, status: 'downloading' }
    }))
    try {
      const result = await api.startS3Download({
        resourceId: resource.id,
        bucket,
        key
      })
      if (!result.ok || !result.downloadId) {
        setDownloads((previous) => ({
          ...previous,
          [resource.id]: {
            key,
            received: 0,
            status: 'error',
            error: result.error ?? 'Unable to start the download.'
          }
        }))
        return
      }
      setDownloads((previous) => {
        const current = previous[resource.id]
        if (!current || current.status !== 'downloading') return previous
        return {
          ...previous,
          [resource.id]: { ...current, downloadId: result.downloadId, key }
        }
      })
    } catch (error) {
      setDownloads((previous) => ({
        ...previous,
        [resource.id]: {
          key,
          received: 0,
          status: 'error',
          error: errorText(error, 'Unable to start the download.')
        }
      }))
    }
  }

  async function cancelDownload(resource: ManagedResourceView): Promise<void> {
    const downloadId = downloads[resource.id]?.downloadId
    if (downloadId && api?.cancelS3Download) {
      await api.cancelS3Download({ downloadId }).catch(() => undefined)
    }
    setDownloads((previous) => ({
      ...previous,
      [resource.id]: { received: 0, status: 'idle' }
    }))
  }

  function dismissDownload(resourceId: string): void {
    setDownloads((previous) => ({
      ...previous,
      [resourceId]: { received: 0, status: 'idle' }
    }))
  }

  async function inspectObject(resource: ManagedResourceView, key: string): Promise<void> {
    const bucket = resource.s3?.bucketName
    if (!bucket || !api?.headS3Object) {
      setResourceMessage(resource.id, {
        kind: 'error',
        text: 'Restart Fleet to load object inspection.'
      })
      return
    }
    const inspectKey = `${resource.id}:${key}`
    setInspectStates((previous) => ({
      ...previous,
      [inspectKey]: { loading: true }
    }))
    try {
      const result = await api.headS3Object({
        resourceId: resource.id,
        bucket,
        key
      })
      setInspectStates((previous) => ({
        ...previous,
        [inspectKey]: {
          loading: false,
          ...(result.ok ? { data: result } : { error: result.error ?? 'Unable to inspect object.' })
        }
      }))
    } catch (error) {
      setInspectStates((previous) => ({
        ...previous,
        [inspectKey]: {
          loading: false,
          error: errorText(error, 'Unable to inspect object.')
        }
      }))
    }
  }

  function closeInspect(resourceId: string, key: string): void {
    const inspectKey = `${resourceId}:${key}`
    setInspectStates((previous) => {
      const next = { ...previous }
      delete next[inspectKey]
      return next
    })
  }

  async function deleteObject(resource: ManagedResourceView, key: string): Promise<void> {
    const bucket = resource.s3?.bucketName
    if (!bucket || !api?.deleteS3Object) return
    if (
      !window.confirm(
        `Delete object “${key}” from “${bucket}”? This permanently deletes the stored data.`
      )
    ) {
      return
    }
    setObjectBusy((previous) => ({ ...previous, [resource.id]: true }))
    setResourceMessage(resource.id, null)
    try {
      const result = await api.deleteS3Object({
        resourceId: resource.id,
        bucket,
        key,
        confirmed: true
      })
      if (!result.ok) {
        setResourceMessage(resource.id, {
          kind: 'error',
          text: result.error ?? 'Unable to delete the object.'
        })
        return
      }
      setInspectStates((previous) => {
        const next = { ...previous }
        delete next[`${resource.id}:${key}`]
        return next
      })
      setResourceMessage(resource.id, {
        kind: 'success',
        text: `Deleted object “${key}”.`
      })
      const browser = browsers[resource.id] ?? emptyBrowser(true)
      await loadObjects(resource, browser.prefix, browser.tokens)
    } catch (error) {
      setResourceMessage(resource.id, {
        kind: 'error',
        text: errorText(error, 'Unable to delete the object.')
      })
    } finally {
      setObjectBusy((previous) => ({ ...previous, [resource.id]: false }))
    }
  }

  function handleDrop(resource: ManagedResourceView, event: DragEvent<HTMLDivElement>): void {
    event.preventDefault()
    setDragActive((previous) => ({ ...previous, [resource.id]: false }))
    if (uploads[resource.id]?.active) return
    const file = event.dataTransfer.files?.[0] ?? null
    if (file) {
      setUploadFiles((previous) => ({ ...previous, [resource.id]: file }))
    }
  }

  return (
    <div className="containers-view resources-view">
      <header className="containers-head">
        <div className="eyebrow">File storage</div>
        <h1>S3-compatible buckets on your devices</h1>
        <p>
          Provision a SeaweedFS object storage allocation and default bucket on a connected device.
          Each allocation uses a persistent volume, a dedicated backend network and an isolated S3
          gateway with bucket-scoped application credentials. Browse, upload, inspect and download
          files through Fleet’s streaming S3 client over an SSH tunnel, or connect apps through the
          local endpoint or project network.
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
          <div className="eyebrow">New bucket allocation</div>
          <h2>Provision SeaweedFS storage</h2>

          <form className="containers-form" onSubmit={(event) => void handleCreate(event)}>
            <div className="resources-row-2">
              <label className="containers-field">
                <span>Storage name</span>
                <input
                  type="text"
                  aria-label="Storage name"
                  value={name}
                  onChange={(event) => {
                    const next = event.target.value
                    setName(next)
                    if (!bucketEdited) setBucketName(slugifyBucket(next))
                  }}
                  placeholder="media-storage"
                  spellCheck={false}
                  autoCapitalize="none"
                  autoCorrect="off"
                  disabled={creating}
                />
              </label>
              <label className="containers-field">
                <span>Bucket name</span>
                <input
                  type="text"
                  aria-label="Bucket name"
                  value={bucketName}
                  onChange={(event) => {
                    setBucketEdited(true)
                    setBucketName(event.target.value.toLowerCase())
                  }}
                  placeholder="media"
                  spellCheck={false}
                  autoCapitalize="none"
                  autoCorrect="off"
                  disabled={creating}
                />
              </label>
            </div>

            <div className="resources-row-2">
              <label className="containers-field">
                <span>Estimated capacity (GB)</span>
                <input
                  type="text"
                  aria-label="Estimated capacity GB"
                  value={estimatedStorageGb}
                  onChange={(event) => setEstimatedStorageGb(event.target.value)}
                  placeholder="2"
                  inputMode="decimal"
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
                  <option value="auto">Auto (choose eligible device)</option>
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
                <span>Project network (optional)</span>
                <select
                  aria-label="Project network"
                  value={networkName}
                  onChange={(event) => setNetworkName(event.target.value)}
                  disabled={creating}
                >
                  <option value="">None (device-local tunnel only)</option>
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
                  placeholder="storage"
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
              Uses pinned image <code>chrislusf/seaweedfs:4.58</code> with a persistent volume at{' '}
              <code>/data</code>, a dedicated backend network, and an isolated S3 gateway that only
              publishes an authenticated S3 endpoint on loopback. The default bucket receives its
              own bucket-scoped application credentials; administrator keys stay in the main
              process.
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
              disabled={creating || !name.trim() || !bucketName.trim()}
            >
              {creating ? 'Provisioning storage…' : 'Create bucket allocation'}
            </button>
          </form>
        </section>

        <section className="containers-card">
          <div className="resources-card-head">
            <div>
              <div className="eyebrow">Managed storage</div>
              <h2>S3 buckets</h2>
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
            <p className="containers-muted">No managed storage yet.</p>
          ) : (
            <div className="container-list">
              {resources.map((resource) => {
                const s3 = resource.s3
                const bucket = s3?.bucketName
                const message = messages[resource.id]
                const busy = pending?.resourceId === resource.id
                const pendingAction = busy ? pending?.action : undefined
                const running = resource.state === 'running'
                const browser = browsers[resource.id] ?? emptyBrowser(false)
                const list = browser.list
                const upload = uploads[resource.id]
                const download = downloads[resource.id]
                const bucketIsBusy = Boolean(bucketBusy[resource.id])
                const objectIsBusy = Boolean(objectBusy[resource.id])
                const isSecretVisible = Boolean(secretVisible[resource.id])
                const deleteEntry = deleteConfirm[resource.id]
                const bucketDeleteEntry = bucketDeleteConfirm[resource.id]
                const uploadFile = uploadFiles[resource.id] ?? null
                const uploadBusy = Boolean(upload?.active)
                const downloadBusy = download?.status === 'downloading'
                const prefixSegments = browser.prefix.split('/').filter(Boolean)
                const keyInput = objectKeyInputs[resource.id] ?? ''
                const effectiveKey = keyInput.trim()
                  ? keyInput.trim().replace(/^\/+/, '')
                  : uploadFile
                    ? `${browser.prefix}${uploadFile.name}`
                    : ''
                return (
                  <article className="container-card resource-card" key={resource.id}>
                    <div className="container-card-head">
                      <div className="container-title">
                        <h3>
                          {resource.name}
                          <span className="resource-kind-badge">S3</span>
                        </h3>
                        <p>
                          {resource.deviceName}
                          {bucket ? ` · bucket ${bucket}` : ''} · volume {resource.volumeName}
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
                      <span>{resource.image}</span>
                      {resource.networkName && (
                        <span>
                          project network {resource.networkName}
                          {resource.networkAlias ? ` · alias ${resource.networkAlias}` : ''}
                        </span>
                      )}
                      {resource.hostPort && <span>S3 loopback port {resource.hostPort}</span>}
                      {resource.estimatedStorageGb !== undefined && (
                        <span>estimated {resource.estimatedStorageGb} GB</span>
                      )}
                      {resource.storageUsageMb !== undefined && (
                        <span>used {resource.storageUsageMb} MB</span>
                      )}
                      <span>{resource.state}</span>
                    </div>

                    {resource.lastError && (
                      <p className="containers-error resource-error">{resource.lastError}</p>
                    )}
                    {resource.storageWarning && (
                      <p className="resources-warning">{resource.storageWarning}</p>
                    )}

                    {s3 && (
                      <>
                        <dl className="resource-facts">
                          {s3.bucketName && (
                            <div>
                              <dt>Bucket</dt>
                              <dd>
                                <code>{s3.bucketName}</code>
                                <button
                                  className="resource-copy"
                                  type="button"
                                  onClick={() => void copyText(s3.bucketName!, 'Bucket')}
                                >
                                  Copy
                                </button>
                              </dd>
                            </div>
                          )}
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
                              <code>
                                {isSecretVisible ? s3.secretKey : '••••••••••••••••••••••••'}
                              </code>
                              <button
                                className="resource-copy"
                                type="button"
                                onClick={() =>
                                  setSecretVisible((previous) => ({
                                    ...previous,
                                    [resource.id]: !previous[resource.id]
                                  }))
                                }
                              >
                                {isSecretVisible ? 'Hide' : 'Reveal'}
                              </button>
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
                            <dt>Local S3 endpoint</dt>
                            <dd>
                              {s3.apiEndpoint ? (
                                <>
                                  <code className="resource-connection">{s3.apiEndpoint}</code>
                                  <button
                                    className="resource-copy"
                                    type="button"
                                    onClick={() => void copyText(s3.apiEndpoint!, 'S3 endpoint')}
                                  >
                                    Copy
                                  </button>
                                </>
                              ) : (
                                <span className="resources-muted-inline">
                                  Available when the device is connected and the storage is running.
                                </span>
                              )}
                            </dd>
                          </div>
                          {s3.containerEndpoint && (
                            <div>
                              <dt>Project network endpoint</dt>
                              <dd>
                                <code className="resource-connection">{s3.containerEndpoint}</code>
                                <button
                                  className="resource-copy"
                                  type="button"
                                  onClick={() =>
                                    void copyText(s3.containerEndpoint!, 'Project endpoint')
                                  }
                                >
                                  Copy
                                </button>
                              </dd>
                            </div>
                          )}
                          {s3.apiEndpoint && s3.bucketName && (
                            <div>
                              <dt>CLI example</dt>
                              <dd>
                                <code className="resource-connection">
                                  {`AWS_ACCESS_KEY_ID=<access key> AWS_SECRET_ACCESS_KEY=<secret key> AWS_DEFAULT_REGION=${s3.region} aws --endpoint-url ${s3.apiEndpoint} s3 ls s3://${s3.bucketName}/`}
                                </code>
                              </dd>
                            </div>
                          )}
                        </dl>
                        <p className="resources-muted-inline">
                          Use path-style addressing with region <code>{s3.region}</code>. The local
                          endpoint is an SSH tunnel to the gateway loopback port
                          {resource.hostPort ? ` ${resource.hostPort}` : ''}. Application
                          credentials are scoped to the default bucket; the container endpoint is
                          only reachable from containers on the selected project network.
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

                    {download && download.status !== 'idle' && (
                      <div className="resource-transfer-panel">
                        {download.status === 'downloading' && (
                          <>
                            <div className="resource-progress-head">
                              <span>Downloading “{download.key}”…</span>
                              <span>{formatProgress(download.received, download.total)}</span>
                            </div>
                            <div className="resource-progress">
                              <div
                                className="resource-progress-bar"
                                style={{
                                  width: `${progressPercent(download.received, download.total)}%`
                                }}
                              />
                            </div>
                            <div className="resource-transfer-actions">
                              <button
                                className="containers-btn secondary small"
                                type="button"
                                onClick={() => void cancelDownload(resource)}
                              >
                                Cancel download
                              </button>
                            </div>
                          </>
                        )}
                        {download.status === 'done' && (
                          <div className="resource-transfer-row">
                            <span>
                              Saved “{download.key}” to <code>{download.path}</code> (
                              {formatBytes(download.size)}).
                            </span>
                            <button
                              className="containers-btn secondary small"
                              type="button"
                              onClick={() => dismissDownload(resource.id)}
                            >
                              Dismiss
                            </button>
                          </div>
                        )}
                        {download.status === 'error' && (
                          <div className="resource-transfer-row">
                            <span className="containers-error">
                              {download.error ?? 'Unable to download the object.'}
                            </span>
                            <button
                              className="containers-btn secondary small"
                              type="button"
                              onClick={() => dismissDownload(resource.id)}
                            >
                              Dismiss
                            </button>
                          </div>
                        )}
                      </div>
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
                          disabled={
                            busy || resource.state === 'offline' || resource.state === 'missing'
                          }
                        >
                          {pendingAction === 'start' ? 'Starting…' : 'Start'}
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
                        disabled={
                          busy || resource.state === 'missing' || resource.state === 'offline'
                        }
                      >
                        {pendingAction === 'remove-instance'
                          ? 'Removing…'
                          : 'Remove instance (keep data)'}
                      </button>
                      <button
                        className="containers-btn secondary small"
                        type="button"
                        onClick={() => requestDelete(resource)}
                        disabled={busy}
                      >
                        {pendingAction === 'delete-data' || pendingAction === 'remove'
                          ? 'Deleting…'
                          : 'Delete data & resource'}
                      </button>
                    </div>

                    {deleteEntry && (
                      <div className="resource-delete-panel">
                        <p className="resources-note">
                          Deleting “{resource.name}” permanently removes its storage containers,
                          backend network, bucket “{bucket ?? '—'}” and all objects, persistent
                          volume “{resource.volumeName}”, and stored credential files. This cannot
                          be undone. Type the exact resource name “{resource.name}” to confirm.
                        </p>
                        <div className="resource-delete-row">
                          <input
                            type="text"
                            aria-label="Confirm resource name"
                            value={deleteEntry.value}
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
                            disabled={busy || !deleteEntry.value.trim()}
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
                        {deleteEntry.error && (
                          <p className="containers-error">{deleteEntry.error}</p>
                        )}
                      </div>
                    )}

                    <div className="resource-console">
                      <button
                        className="containers-btn secondary small"
                        type="button"
                        onClick={() => void toggleBrowser(resource)}
                        disabled={!bucket}
                      >
                        {browser.open ? 'Hide files' : 'Browse files'}
                      </button>

                      {browser.open && bucket && (
                        <div className="resource-buckets-panel">
                          <div className="resource-subhead">
                            <span>
                              Bucket <b>{bucket}</b>
                            </span>
                            <div className="bucket-actions">
                              <button
                                className="containers-btn secondary small"
                                type="button"
                                onClick={() => void loadObjects(resource, browser.prefix, browser.tokens)}
                                disabled={list.loading || bucketIsBusy}
                              >
                                {list.loading ? 'Refreshing…' : 'Refresh'}
                              </button>
                              {bucketMissing[resource.id] ? (
                                <button
                                  className="containers-btn primary small"
                                  type="button"
                                  onClick={() => void createDefaultBucket(resource)}
                                  disabled={bucketIsBusy}
                                >
                                  {bucketIsBusy ? 'Creating…' : 'Create bucket'}
                                </button>
                              ) : (
                                <button
                                  className="containers-btn secondary small"
                                  type="button"
                                  onClick={() => requestBucketDelete(resource, bucket)}
                                  disabled={bucketIsBusy}
                                >
                                  Delete empty bucket
                                </button>
                              )}
                            </div>
                          </div>

                          {bucketDeleteEntry && (
                            <div className="resource-delete-panel bucket-delete-panel">
                              <p className="resources-note">
                                Deleting bucket “{bucket}” permanently removes the bucket and its
                                metadata, but keeps the storage service and volume. The bucket must
                                be empty. Type the exact bucket name “{bucket}” to confirm.
                              </p>
                              <div className="resource-delete-row">
                                <input
                                  type="text"
                                  aria-label="Confirm bucket name"
                                  value={bucketDeleteEntry.value}
                                  placeholder={bucket}
                                  onChange={(event) =>
                                    setBucketDeleteConfirm((previous) => ({
                                      ...previous,
                                      [resource.id]: {
                                        ...bucketDeleteEntry,
                                        value: event.target.value
                                      }
                                    }))
                                  }
                                  spellCheck={false}
                                  autoCapitalize="none"
                                  autoCorrect="off"
                                  disabled={bucketIsBusy}
                                />
                                <button
                                  className="containers-btn primary small danger"
                                  type="button"
                                  onClick={() => void confirmBucketDelete(resource, bucket)}
                                  disabled={bucketIsBusy || !bucketDeleteEntry.value.trim()}
                                >
                                  Delete bucket
                                </button>
                                <button
                                  className="containers-btn secondary small"
                                  type="button"
                                  onClick={() => cancelBucketDelete(resource.id)}
                                  disabled={bucketIsBusy}
                                >
                                  Cancel
                                </button>
                              </div>
                              {bucketDeleteEntry.error && (
                                <p className="containers-error">{bucketDeleteEntry.error}</p>
                              )}
                            </div>
                          )}

                          {bucketMissing[resource.id] && (
                            <p className="resources-warning">
                              Bucket “{bucket}” does not exist in this storage service. Create it
                              to upload objects again.
                            </p>
                          )}

                          <div className="resource-breadcrumb">
                            <button
                              type="button"
                              className="resource-breadcrumb-link"
                              onClick={() => void loadObjects(resource, '', [])}
                              disabled={list.loading}
                            >
                              {bucket}
                            </button>
                            {prefixSegments.map((segment, index) => {
                              const prefix = `${prefixSegments.slice(0, index + 1).join('/')}/`
                              return (
                                <span key={prefix}>
                                  <span className="resource-breadcrumb-sep">/</span>
                                  <button
                                    type="button"
                                    className="resource-breadcrumb-link"
                                    onClick={() => void loadObjects(resource, prefix, [])}
                                    disabled={list.loading}
                                  >
                                    {segment}
                                  </button>
                                </span>
                              )
                            })}
                          </div>

                          <div
                            className={`resource-upload-zone${dragActive[resource.id] ? ' drag-active' : ''}`}
                            onDragOver={(event) => {
                              event.preventDefault()
                              if (!uploadBusy) {
                                setDragActive((previous) => ({ ...previous, [resource.id]: true }))
                              }
                            }}
                            onDragLeave={() =>
                              setDragActive((previous) => ({ ...previous, [resource.id]: false }))
                            }
                            onDrop={(event) => handleDrop(resource, event)}
                          >
                            <p className="resources-note">
                              Drag and drop a file here, or choose a file below. Uploads stream to
                              the bucket in chunks and support cancellation.
                            </p>
                            <div className="resource-upload-row">
                              <label className="containers-field">
                                <span>Object key (optional)</span>
                                <input
                                  type="text"
                                  aria-label="Object key"
                                  value={keyInput}
                                  onChange={(event) =>
                                    setObjectKeyInputs((previous) => ({
                                      ...previous,
                                      [resource.id]: event.target.value
                                    }))
                                  }
                                  placeholder={
                                    browser.prefix ? `${browser.prefix}file.txt` : 'folder/file.txt'
                                  }
                                  spellCheck={false}
                                  autoCapitalize="none"
                                  autoCorrect="off"
                                  disabled={uploadBusy}
                                />
                              </label>
                              <label className="containers-field">
                                <span>File</span>
                                <input
                                  key={fileInputNonces[resource.id] ?? 0}
                                  type="file"
                                  aria-label="Upload file"
                                  onChange={(event) => {
                                    const file = event.target.files?.[0] ?? null
                                    setUploadFiles((previous) => ({
                                      ...previous,
                                      [resource.id]: file
                                    }))
                                  }}
                                  disabled={uploadBusy}
                                />
                              </label>
                              <button
                                className="containers-btn primary small"
                                type="button"
                                onClick={() => void uploadObject(resource)}
                                disabled={uploadBusy || !uploadFile || !running}
                              >
                                {uploadBusy ? 'Uploading…' : 'Upload object'}
                              </button>
                              {uploadBusy && (
                                <button
                                  className="containers-btn secondary small"
                                  type="button"
                                  onClick={() => void cancelUpload(resource)}
                                >
                                  Cancel upload
                                </button>
                              )}
                            </div>
                            {effectiveKey && (
                              <p className="resources-muted-inline">
                                Target key: <code>{effectiveKey}</code>
                              </p>
                            )}
                            {upload?.active && (
                              <div className="resource-progress-wrap">
                                <div className="resource-progress-head">
                                  <span>Uploading “{upload.fileName}”…</span>
                                  <span>{formatProgress(upload.received, upload.total)}</span>
                                </div>
                                <div className="resource-progress">
                                  <div
                                    className="resource-progress-bar"
                                    style={{
                                      width: `${progressPercent(upload.received, upload.total)}%`
                                    }}
                                  />
                                </div>
                              </div>
                            )}
                          </div>

                          {list.error && (
                            <p className="containers-error" role="alert">
                              {list.error}
                            </p>
                          )}

                          {list.loading ? (
                            <p className="containers-muted">Loading objects…</p>
                          ) : !list.error &&
                            list.objects.length === 0 &&
                            list.prefixes.length === 0 ? (
                            <p className="containers-muted">
                              This prefix is empty. Upload a file to get started.
                            </p>
                          ) : (
                            <div className="object-list">
                              {list.prefixes.map((prefix) => (
                                <div className="object-row" key={`prefix:${prefix}`}>
                                  <div className="object-info">
                                    <b>{prefix}</b>
                                    <small>prefix · folder-like view</small>
                                  </div>
                                  <div className="bucket-actions">
                                    <button
                                      className="containers-btn secondary small"
                                      type="button"
                                      onClick={() => void loadObjects(resource, prefix, [])}
                                      disabled={list.loading}
                                    >
                                      Open
                                    </button>
                                  </div>
                                </div>
                              ))}
                              {list.objects.map((object) => {
                                const inspectKey = `${resource.id}:${object.key}`
                                const inspect = inspectStates[inspectKey]
                                return (
                                  <div className="resource-object-item" key={object.key}>
                                    <div className="object-row">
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
                                            void inspectObject(resource, object.key)
                                          }
                                          disabled={objectIsBusy || downloadBusy}
                                        >
                                          Inspect
                                        </button>
                                        <button
                                          className="containers-btn secondary small"
                                          type="button"
                                          onClick={() =>
                                            void startDownload(resource, object.key)
                                          }
                                          disabled={objectIsBusy || downloadBusy}
                                        >
                                          Download
                                        </button>
                                        <button
                                          className="containers-btn secondary small"
                                          type="button"
                                          onClick={() => void deleteObject(resource, object.key)}
                                          disabled={objectIsBusy || downloadBusy}
                                        >
                                          Delete
                                        </button>
                                      </div>
                                    </div>
                                    {inspect && (
                                      <div className="resource-inspect-panel">
                                        {inspect.loading ? (
                                          <p className="containers-muted">Inspecting object…</p>
                                        ) : inspect.error ? (
                                          <p className="containers-error">{inspect.error}</p>
                                        ) : inspect.data ? (
                                          <dl className="resource-inspect-facts">
                                            <div>
                                              <dt>Size</dt>
                                              <dd>{formatBytes(inspect.data.size)}</dd>
                                            </div>
                                            <div>
                                              <dt>Content type</dt>
                                              <dd>{inspect.data.contentType ?? '—'}</dd>
                                            </div>
                                            <div>
                                              <dt>ETag</dt>
                                              <dd>{inspect.data.etag ?? '—'}</dd>
                                            </div>
                                            <div>
                                              <dt>Last modified</dt>
                                              <dd>
                                                {inspect.data.lastModified
                                                  ? new Date(
                                                      inspect.data.lastModified
                                                    ).toLocaleString()
                                                  : '—'}
                                              </dd>
                                            </div>
                                          </dl>
                                        ) : null}
                                        <button
                                          className="containers-btn secondary small"
                                          type="button"
                                          onClick={() => closeInspect(resource.id, object.key)}
                                        >
                                          Close
                                        </button>
                                      </div>
                                    )}
                                  </div>
                                )
                              })}
                            </div>
                          )}

                          {(browser.tokens.length > 0 || list.isTruncated) && (
                            <div className="resource-pagination">
                              <button
                                className="containers-btn secondary small"
                                type="button"
                                onClick={() => {
                                  if (browser.tokens.length === 0) return
                                  void loadObjects(
                                    resource,
                                    browser.prefix,
                                    browser.tokens.slice(0, -1)
                                  )
                                }}
                                disabled={list.loading || browser.tokens.length === 0}
                              >
                                Previous
                              </button>
                              <span className="resources-muted-inline">
                                Page {browser.tokens.length + 1}
                                {list.isTruncated ? ' · more results available' : ' · end'}
                              </span>
                              <button
                                className="containers-btn secondary small"
                                type="button"
                                onClick={() => {
                                  if (!list.nextToken) return
                                  void loadObjects(resource, browser.prefix, [
                                    ...browser.tokens,
                                    list.nextToken
                                  ])
                                }}
                                disabled={list.loading || !list.nextToken}
                              >
                                Next
                              </button>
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
