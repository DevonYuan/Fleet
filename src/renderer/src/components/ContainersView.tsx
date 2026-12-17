import { useEffect, useRef, useState, type FormEvent } from 'react'
import type {
  ContainerAction,
  ContainerConfig,
  ContainerEnvVar,
  ContainerInfo,
  ContainerPortMapping,
  ContainerRestartPolicy,
  ContainerStats,
  ContainerVolume,
  DeviceConnectionStatus,
  DockerEnvironment,
  LocalDockerImage,
  LocalTunnelInfo,
  OverlayNetworkInfo,
  PairedDevice
} from '@shared/types'
import './containers.css'

const CONNECTION_LABEL: Record<DeviceConnectionStatus['state'], string> = {
  connecting: 'Connecting…',
  connected: 'Connected',
  offline: 'Offline',
  'auth-failed': 'Authentication failed',
  error: 'Connection error'
}

const RESTART_POLICIES: { value: ContainerRestartPolicy; label: string }[] = [
  { value: 'unless-stopped', label: 'Unless stopped' },
  { value: 'always', label: 'Always' },
  { value: 'on-failure', label: 'On failure' },
  { value: 'no', label: 'Never' }
]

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

function parsePortLines(
  text: string
): { values: ContainerPortMapping[]; error?: string } {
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

function parseVolumeLines(
  text: string
): { values: ContainerVolume[]; error?: string } {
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
        return { values, error: `Volume line ${index + 1}: the only supported option is ro.` }
      }
      readOnly = true
    }
    const volume: ContainerVolume = { source, target }
    if (readOnly) volume.readOnly = true
    values.push(volume)
  }
  return { values }
}

function tunnelKey(containerId: string, hostPort: number): string {
  return `${containerId}:${hostPort}`
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function dockerStatusText(
  environment: DockerEnvironment | undefined,
  connected: boolean
): string {
  if (!connected) return 'Device is offline'
  if (!environment) return 'Checking Docker…'
  switch (environment.state) {
    case 'available':
      return 'Docker is ready'
    case 'not-installed':
      return 'Docker is not installed'
    case 'daemon-unavailable':
      return 'Docker daemon is not running'
    case 'permission-denied':
      return 'SSH user lacks Docker permissions'
    case 'unavailable':
      return 'Docker is unavailable'
    case 'offline':
      return 'Device is offline'
    default:
      return 'Checking Docker…'
  }
}

interface SetupInfo {
  title: string
  steps: string[]
}

function dockerSetupInfo(
  environment: DockerEnvironment,
  device: PairedDevice | undefined
): SetupInfo {
  const username = device?.username ?? '<ssh-user>'
  const isMac = device?.platform === 'darwin'

  if (environment.state === 'not-installed') {
    return {
      title: 'Docker is not installed on this device',
      steps: isMac
        ? [
            'Install Docker Desktop or OrbStack on the remote Mac.',
            'Open Docker settings and enable SSH access to the Docker daemon if you need the CLI over SSH, or install the docker CLI and ensure your user can reach the daemon.',
            'Re-check Docker from Fleet once the daemon is running.'
          ]
        : [
            'Install Docker Engine and the Compose plugin using your distribution’s packages, for example on Debian/Ubuntu:',
            'sudo apt-get update && sudo apt-get install -y docker.io docker-compose-plugin',
            'Enable and start the daemon: sudo systemctl enable --now docker',
            `Allow your SSH user to use Docker: sudo usermod -aG docker ${username}`,
            'Sign out and back in over SSH so the new group membership applies. Fleet will not silently grant elevated privileges.',
            'Re-check Docker from Fleet.'
          ]
    }
  }

  if (environment.state === 'daemon-unavailable') {
    return {
      title: 'Docker is installed but the daemon is not reachable',
      steps: [
        'Start the Docker daemon on the device, for example:',
        'sudo systemctl enable --now docker',
        'Verify the daemon with: docker info',
        'Do not expose the Docker daemon over TCP. Fleet connects through SSH only.',
        'Re-check Docker from Fleet.'
      ]
    }
  }

  if (environment.state === 'permission-denied') {
    return {
      title: 'The SSH user cannot access the Docker daemon',
      steps: [
        `Add the SSH user to the docker group on the device: sudo usermod -aG docker ${username}`,
        'Sign out and back in over SSH so the group membership takes effect.',
        'Do not grant broad access by exposing the Docker daemon publicly.',
        'Re-check Docker from Fleet.'
      ]
    }
  }

  return {
    title: 'Docker could not be checked',
    steps: [
      environment.error ?? 'Check that Docker is installed and the SSH user can run docker info.',
      'Re-check Docker from Fleet after resolving the issue.'
    ]
  }
}

interface ContainerDialog {
  kind: 'logs' | 'inspect'
  container: ContainerInfo
  loading: boolean
  content: string
  error?: string
}

export function ContainersView(): React.JSX.Element {
  const api = window.fleet as Partial<typeof window.fleet> | undefined

  const [pairedDevices, setPairedDevices] = useState<PairedDevice[]>([])
  const [statuses, setStatuses] = useState<Record<string, DeviceConnectionStatus>>({})
  const [environments, setEnvironments] = useState<Record<string, DockerEnvironment>>({})
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('')

  const [containers, setContainers] = useState<ContainerInfo[]>([])
  const [containersLoading, setContainersLoading] = useState(false)
  const [containersError, setContainersError] = useState('')
  const [stats, setStats] = useState<Record<string, ContainerStats>>({})
  const [tunnels, setTunnels] = useState<Record<string, LocalTunnelInfo>>({})
  const [pendingAction, setPendingAction] = useState<{
    containerId: string
    action: ContainerAction | 'expose'
  } | null>(null)
  const [actionError, setActionError] = useState('')
  const [actionSuccess, setActionSuccess] = useState('')
  const [tunnelError, setTunnelError] = useState('')

  const [image, setImage] = useState('nginx:alpine')
  const [name, setName] = useState('')
  const [cpus, setCpus] = useState('')
  const [memoryMb, setMemoryMb] = useState('')
  const [envText, setEnvText] = useState('')
  const [portsText, setPortsText] = useState('')
  const [localImagesOpen, setLocalImagesOpen] = useState(false)
  const [localImages, setLocalImages] = useState<LocalDockerImage[]>([])
  const [localImagesLoading, setLocalImagesLoading] = useState(false)
  const [localImagesError, setLocalImagesError] = useState('')
  const [transferringImage, setTransferringImage] = useState('')
  const [transferStartedAt, setTransferStartedAt] = useState<number | null>(null)
  const [transferProgress, setTransferProgress] = useState<{
    image: string
    bytesSent: number
  } | null>(null)
  const [transferError, setTransferError] = useState('')
  const [volumesText, setVolumesText] = useState('')
  const [restartPolicy, setRestartPolicy] = useState<ContainerRestartPolicy>('unless-stopped')
  const [overlayNetworks, setOverlayNetworks] = useState<OverlayNetworkInfo[]>([])
  const [overlayNetworksError, setOverlayNetworksError] = useState('')
  const [networkName, setNetworkName] = useState('')
  const [networkAlias, setNetworkAlias] = useState('')
  const [creating, setCreating] = useState(false)
  const [formError, setFormError] = useState('')
  const [formSuccess, setFormSuccess] = useState('')
  const [checkingDocker, setCheckingDocker] = useState(false)
  const [dialog, setDialog] = useState<ContainerDialog | null>(null)

  const requestCounter = useRef(0)

  useEffect(() => {
    let cancelled = false

    if (!api) {
      setPairedDevices([])
      return
    }

    async function load(): Promise<void> {
      try {
        let devices: PairedDevice[] = []
        const nextStatuses: Record<string, DeviceConnectionStatus> = {}

        if (typeof api!.getDeviceSnapshots === 'function') {
          const snapshots = await api!.getDeviceSnapshots()
          devices = snapshots.map((snapshot) => snapshot.device)
          for (const snapshot of snapshots) {
            nextStatuses[snapshot.device.id] = snapshot.status
          }
        } else if (typeof api!.getPairedDevices === 'function') {
          devices = await api!.getPairedDevices()
          if (typeof api!.getDeviceStatuses === 'function') {
            for (const status of await api!.getDeviceStatuses()) {
              nextStatuses[status.deviceId] = status
            }
          }
        }

        const nextEnvironments: Record<string, DockerEnvironment> = {}
        if (typeof api!.getDockerEnvironments === 'function') {
          for (const environment of await api!.getDockerEnvironments()) {
            nextEnvironments[environment.deviceId] = environment
          }
        }

        if (cancelled) return
        setPairedDevices(devices)
        setStatuses(nextStatuses)
        setEnvironments(nextEnvironments)
        setSelectedDeviceId((previous) => {
          if (previous && devices.some((device) => device.id === previous)) return previous
          const connected = devices.find(
            (device) => nextStatuses[device.id]?.state === 'connected'
          )
          return (connected ?? devices[0])?.id ?? ''
        })
      } catch (error) {
        if (!cancelled) {
          setContainersError(
            error instanceof Error ? error.message : 'Unable to load paired devices.'
          )
        }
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
          setPairedDevices((previous) =>
            previous.map((item) => (item.id === device.id ? device : item))
          )
        })
      )
    }
    if (typeof api.onDockerEnvironmentChange === 'function') {
      unsubscribers.push(
        api.onDockerEnvironmentChange((environment) => {
          if (cancelled) return
          setEnvironments((previous) => ({
            ...previous,
            [environment.deviceId]: environment
          }))
        })
      )
    }
    if (typeof api.onImageTransferProgress === 'function') {
      unsubscribers.push(
        api.onImageTransferProgress((progress) => {
          if (cancelled) return
          setTransferProgress({ image: progress.image, bytesSent: progress.bytesSent })
        })
      )
    }

    return () => {
      cancelled = true
      for (const unsubscribe of unsubscribers) unsubscribe()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const selectedDevice = pairedDevices.find((device) => device.id === selectedDeviceId)
  const selectedStatus = selectedDeviceId ? statuses[selectedDeviceId] : undefined
  const selectedConnected = selectedStatus?.state === 'connected'
  const environment = selectedDeviceId ? environments[selectedDeviceId] : undefined
  const dockerReady =
    selectedConnected && environment?.state === 'available' && environment.dockerAvailable

  useEffect(() => {
    if (!api || !selectedDeviceId || !selectedConnected) return
    const current = environments[selectedDeviceId]
    if (!current || current.state === 'unknown') {
      setCheckingDocker(true)
      void api
        .checkDockerEnvironment?.(selectedDeviceId)
        .then((next) => {
          setEnvironments((previous) => ({ ...previous, [next.deviceId]: next }))
        })
        .catch(() => undefined)
        .finally(() => setCheckingDocker(false))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [environments, selectedConnected, selectedDeviceId])

  async function loadContainers(deviceId: string, silent = false): Promise<void> {
    if (!api?.listContainers) return
    const requestId = requestCounter.current + 1
    requestCounter.current = requestId
    if (!silent) {
      setContainersLoading(true)
      setContainersError('')
    }
    try {
      const result = await api.listContainers(deviceId)
      if (requestCounter.current !== requestId) return
      if (!result.ok) {
        setContainersError(result.error ?? 'Unable to list containers.')
        if (!silent) setContainers([])
        return
      }
      setContainers(result.containers)
      setContainersError('')
    } catch (error) {
      if (requestCounter.current !== requestId) return
      setContainersError(
        error instanceof Error ? error.message : 'Unable to list containers.'
      )
    } finally {
      if (!silent && requestCounter.current === requestId) setContainersLoading(false)
    }
  }

  useEffect(() => {
    if (!dockerReady || !selectedDeviceId) {
      setContainers([])
      setStats({})
      return
    }
    void loadContainers(selectedDeviceId)
    const timer = setInterval(() => {
      void loadContainers(selectedDeviceId, true)
    }, 8000)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dockerReady, selectedDeviceId])

  useEffect(() => {
    if (!api?.listOverlayNetworks || !selectedDeviceId || !dockerReady) {
      setOverlayNetworks([])
      setOverlayNetworksError('')
      return
    }
    let cancelled = false
    async function load(): Promise<void> {
      try {
        const result = await api!.listOverlayNetworks!(selectedDeviceId)
        if (cancelled) return
        if (result.ok) {
          setOverlayNetworks(result.networks)
          setOverlayNetworksError('')
          setNetworkName((previous) =>
            previous && result.networks.some((network) => network.name === previous)
              ? previous
              : ''
          )
        } else {
          setOverlayNetworks([])
          setOverlayNetworksError(result.error ?? '')
        }
      } catch {
        if (!cancelled) {
          setOverlayNetworks([])
          setOverlayNetworksError('')
        }
      }
    }
    void load()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, dockerReady, selectedDeviceId])

  useEffect(() => {
    if (!api?.getContainerStats || !dockerReady || !selectedDeviceId) return
    let cancelled = false
    const runningIds = containers
      .filter((container) => container.state === 'running')
      .map((container) => container.id)
    if (runningIds.length === 0) return

    async function pollStats(): Promise<void> {
      for (const id of runningIds) {
        if (cancelled) return
        try {
          const result = await api!.getContainerStats!(selectedDeviceId, id)
          if (cancelled) return
          if (result.ok) {
            setStats((previous) => ({ ...previous, [id]: result }))
          }
        } catch {
          // Ignore individual stats failures.
        }
      }
    }

    void pollStats()
    const timer = setInterval(() => {
      void pollStats()
    }, 5000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [containers, dockerReady, selectedDeviceId])

  useEffect(() => {
    if (!dialog && !localImagesOpen) return
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Escape') return
      if (dialog) {
        setDialog(null)
      } else if (localImagesOpen && !transferringImage) {
        setLocalImagesOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [dialog, localImagesOpen, transferringImage])

  function selectDevice(deviceId: string): void {
    if (deviceId === selectedDeviceId) return
    setSelectedDeviceId(deviceId)
    setContainers([])
    setStats({})
    setContainersError('')
    setActionError('')
    setActionSuccess('')
    setTunnelError('')
    setFormError('')
    setFormSuccess('')
    setOverlayNetworks([])
    setOverlayNetworksError('')
    setNetworkName('')
    setNetworkAlias('')
  }

  async function refreshDocker(): Promise<void> {
    if (!api?.checkDockerEnvironment || !selectedDeviceId) return
    setCheckingDocker(true)
    try {
      const next = await api.checkDockerEnvironment(selectedDeviceId)
      setEnvironments((previous) => ({ ...previous, [next.deviceId]: next }))
    } finally {
      setCheckingDocker(false)
    }
  }

  async function loadLocalImages(): Promise<void> {
    if (!api?.listLocalDockerImages) {
      setLocalImagesError('Restart Fleet to load local Docker images.')
      return
    }
    setLocalImagesLoading(true)
    setLocalImagesError('')
    try {
      const result = await api.listLocalDockerImages()
      if (!result.ok) {
        setLocalImages([])
        setLocalImagesError(result.error ?? 'Unable to list local Docker images.')
        return
      }
      setLocalImages(result.images)
    } catch (error) {
      setLocalImages([])
      setLocalImagesError(
        error instanceof Error ? error.message : 'Unable to list local Docker images.'
      )
    } finally {
      setLocalImagesLoading(false)
    }
  }

  function openLocalImagesDialog(): void {
    setLocalImagesOpen(true)
    setTransferError('')
    setTransferProgress(null)
    void loadLocalImages()
  }

  async function sendLocalImage(localImage: LocalDockerImage): Promise<void> {
    if (!api?.transferImageToDevice || !selectedDeviceId) {
      setTransferError('Restart Fleet to load image transfer support.')
      return
    }
    if (transferringImage) return
    if (!selectedConnected || !dockerReady) {
      setTransferError('Select a connected device with Docker available first.')
      return
    }
    setTransferringImage(localImage.reference)
    setTransferStartedAt(Date.now())
    setTransferProgress(null)
    setTransferError('')
    try {
      const result = await api.transferImageToDevice(selectedDeviceId, localImage.reference)
      if (!result.ok) {
        setTransferError(result.error ?? 'Unable to send the image to the device.')
        return
      }
      setImage(localImage.reference)
      setFormError('')
      const deviceName = selectedDevice?.name ?? 'the selected device'
      setFormSuccess(
        result.alreadyPresent
          ? `Image “${localImage.reference}” is already on ${deviceName}.`
          : `Image “${localImage.reference}” was loaded onto ${deviceName}.`
      )
      setLocalImagesOpen(false)
    } catch (error) {
      setTransferError(error instanceof Error ? error.message : 'Unable to send the image.')
    } finally {
      setTransferStartedAt(null)
      setTransferringImage('')
      setTransferProgress(null)
    }
  }

  async function handleCreate(event: FormEvent): Promise<void> {
    event.preventDefault()
    if (creating) return
    if (!api?.createContainer) {
      setFormError('Restart Fleet to load container provisioning.')
      return
    }
    if (!selectedDeviceId || !selectedConnected) {
      setFormError('Select a connected device first.')
      return
    }
    if (!dockerReady) {
      setFormError('Docker is not available on the selected device.')
      return
    }

    const trimmedImage = image.trim()
    const trimmedName = name.trim()
    if (!trimmedImage) {
      setFormError('Enter a Docker image.')
      return
    }
    if (!trimmedName) {
      setFormError('Enter a container name.')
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

    const envResult = parseEnvLines(envText)
    if (envResult.error) {
      setFormError(envResult.error)
      return
    }
    const portsResult = parsePortLines(portsText)
    if (portsResult.error) {
      setFormError(portsResult.error)
      return
    }
    const volumesResult = parseVolumeLines(volumesText)
    if (volumesResult.error) {
      setFormError(volumesResult.error)
      return
    }

    const config: ContainerConfig = {
      image: trimmedImage,
      name: trimmedName,
      restartPolicy,
      env: envResult.values,
      ports: portsResult.values,
      volumes: volumesResult.values
    }
    if (cpusValue !== undefined) config.cpus = cpusValue
    if (memoryValue !== undefined) config.memoryMb = memoryValue
    if (networkName) {
      config.network = { name: networkName }
      const alias = networkAlias.trim()
      if (alias) config.network.alias = alias
    }

    setCreating(true)
    setFormError('')
    setFormSuccess('')
    try {
      const result = await api.createContainer(selectedDeviceId, config)
      if (!result.ok) {
        setFormError(result.error ?? 'Unable to create the container.')
        return
      }

      const createdName = trimmedName
      setFormSuccess(`Container “${createdName}” is starting.`)
      setName('')
      setEnvText('')
      setPortsText('')
      setVolumesText('')
      setNetworkAlias('')

      const firstPort =
        result.portMapping ??
        portsResult.values.find((mapping) => (mapping.protocol ?? 'tcp') === 'tcp')
      if (firstPort && result.containerId && api.openTunnel) {
        try {
          const tunnelResult = await api.openTunnel(selectedDeviceId, firstPort.hostPort)
          if (tunnelResult.ok && tunnelResult.tunnel) {
            setTunnels((previous) => ({
              ...previous,
              [tunnelKey(result.containerId!, firstPort.hostPort)]: tunnelResult.tunnel!
            }))
            setFormSuccess(
              `Container “${createdName}” is starting at ${tunnelResult.tunnel.url}`
            )
          }
        } catch {
          // Tunnel can be opened manually from the container card.
        }
      }

      await loadContainers(selectedDeviceId)
    } catch (error) {
      setFormError(
        error instanceof Error ? error.message : 'Unable to create the container.'
      )
    } finally {
      setCreating(false)
    }
  }

  async function runAction(container: ContainerInfo, action: ContainerAction): Promise<void> {
    if (!api?.containerAction || !selectedDeviceId) return
    if (pendingAction) return

    const running = container.state === 'running'
    if (action === 'remove') {
      const message = running
        ? `Force remove running container “${container.name}”? Persistent volumes are kept.`
        : `Remove container “${container.name}”? Persistent volumes are kept.`
      if (!window.confirm(message)) return
    }

    setActionSuccess('')
    setPendingAction({ containerId: container.id, action })
    setActionError('')
    setTunnelError('')
    try {
      const result = await api.containerAction({
        deviceId: selectedDeviceId,
        containerId: container.id,
        action,
        force: action === 'remove' && running
      })
      if (!result.ok) {
        setActionError(result.error ?? `Unable to ${action} the container.`)
        return
      }
      if (action === 'remove') {
        setStats((previous) => {
          const next = { ...previous }
          delete next[container.id]
          return next
        })
        const keysToClose = Object.keys(tunnels).filter((key) =>
          key.startsWith(`${container.id}:`)
        )
        for (const key of keysToClose) {
          const tunnel = tunnels[key]
          if (tunnel && api.closeTunnel) {
            void api.closeTunnel(tunnel.id)
          }
          setTunnels((previous) => {
            const next = { ...previous }
            delete next[key]
            return next
          })
        }
      }
      await loadContainers(selectedDeviceId, true)
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : `Unable to ${action} the container.`
      )
    } finally {
      setPendingAction(null)
    }
  }

  async function openContainerTunnel(
    container: ContainerInfo,
    mapping: ContainerPortMapping
  ): Promise<void> {
    if (!api?.openTunnel || !selectedDeviceId) return
    setTunnelError('')
    try {
      const result = await api.openTunnel(selectedDeviceId, mapping.hostPort)
      if (!result.ok || !result.tunnel) {
        setTunnelError(result.error ?? 'Unable to open the SSH tunnel.')
        return
      }
      setTunnels((previous) => ({
        ...previous,
        [tunnelKey(container.id, mapping.hostPort)]: result.tunnel!
      }))
    } catch (error) {
      setTunnelError(error instanceof Error ? error.message : 'Unable to open the SSH tunnel.')
    }
  }

  async function exposeContainer(container: ContainerInfo): Promise<void> {
    if (!api?.publishContainerPort || !selectedDeviceId) {
      setActionError('Restart Fleet to load container port publishing.')
      return
    }
    if (pendingAction) return
    const confirmed = window.confirm(
      `Expose “${container.name}” on localhost?\n\nFleet will briefly stop and recreate this container to publish its port on the device’s 127.0.0.1 interface. Named volumes, environment variables, and resource limits are preserved.`
    )
    if (!confirmed) return

    setPendingAction({ containerId: container.id, action: 'expose' })
    setActionError('')
    setActionSuccess('')
    setTunnelError('')
    try {
      const result = await api.publishContainerPort({
        deviceId: selectedDeviceId,
        containerId: container.id
      })
      if (!result.ok) {
        setActionError(result.error ?? 'Unable to publish a localhost port for the container.')
        return
      }

      const newContainerId = result.containerId ?? container.id
      setStats((previous) => {
        const next = { ...previous }
        delete next[container.id]
        return next
      })

      if (result.portMapping && api.openTunnel) {
        try {
          const tunnelResult = await api.openTunnel(
            selectedDeviceId,
            result.portMapping.hostPort
          )
          if (tunnelResult.ok && tunnelResult.tunnel) {
            setTunnels((previous) => ({
              ...previous,
              [tunnelKey(newContainerId, result.portMapping!.hostPort)]: tunnelResult.tunnel!
            }))
            setActionSuccess(
              `“${container.name}” is exposed at ${tunnelResult.tunnel.url}`
            )
          } else if (tunnelResult.error) {
            setTunnelError(tunnelResult.error)
          }
        } catch (error) {
          setTunnelError(
            error instanceof Error ? error.message : 'Unable to open the SSH tunnel.'
          )
        }
      }

      await loadContainers(selectedDeviceId, true)
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : 'Unable to publish a localhost port.'
      )
    } finally {
      setPendingAction(null)
    }
  }

  async function openDialog(container: ContainerInfo, kind: 'logs' | 'inspect'): Promise<void> {
    setDialog({ kind, container, loading: true, content: '' })
    if (!api || !selectedDeviceId) {
      setDialog({
        kind,
        container,
        loading: false,
        content: '',
        error: 'Restart Fleet to load container details.'
      })
      return
    }
    try {
      if (kind === 'logs') {
        if (!api.getContainerLogs) {
          setDialog({ kind, container, loading: false, content: '', error: 'Logs are unavailable.' })
          return
        }
        const result = await api.getContainerLogs(selectedDeviceId, container.id, 300)
        setDialog({
          kind,
          container,
          loading: false,
          content: result.logs ?? '',
          error: result.ok ? undefined : result.error
        })
      } else {
        if (!api.inspectContainer) {
          setDialog({
            kind,
            container,
            loading: false,
            content: '',
            error: 'Inspect is unavailable.'
          })
          return
        }
        const result = await api.inspectContainer(selectedDeviceId, container.id)
        let content = result.json ?? ''
        try {
          content = JSON.stringify(JSON.parse(content), null, 2)
        } catch {
          // Keep the raw output when it is not JSON.
        }
        setDialog({
          kind,
          container,
          loading: false,
          content,
          error: result.ok ? undefined : result.error
        })
      }
    } catch (error) {
      setDialog({
        kind,
        container,
        loading: false,
        content: '',
        error: error instanceof Error ? error.message : 'Unable to read container details.'
      })
    }
  }

  const setupInfo =
    environment && environment.state !== 'available'
      ? dockerSetupInfo(environment, selectedDevice)
      : null

  return (
    <div className="containers-view">
      <header className="containers-head">
        <div className="eyebrow">Containers</div>
        <h1>Provision Docker containers</h1>
        <p>
          Run containers on your connected devices over SSH. Published ports bind to the remote
          loopback interface and can be reached through a localhost tunnel.
        </p>
      </header>

      {pairedDevices.length === 0 ? (
        <div className="containers-empty">
          <h2>No devices paired yet</h2>
          <p>Pair a device in Devices before provisioning containers.</p>
        </div>
      ) : (
        <>
          <section className="containers-toolbar">
            <label className="containers-field containers-device-select">
              <span>Target device</span>
              <select
                value={selectedDeviceId}
                onChange={(event) => selectDevice(event.target.value)}
              >
                {pairedDevices.map((device) => {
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

          <section className="docker-status-card">
            <div>
              <div className="eyebrow">Docker</div>
              <h2>{dockerStatusText(environment, selectedConnected)}</h2>
              <p>
                {environment?.dockerVersion
                  ? `Docker ${environment.dockerVersion}`
                  : environment?.state === 'available'
                    ? 'Docker detected'
                    : 'Docker version not detected'}
                {environment?.dockerVersion ? ' · ' : ''}
                {environment?.composeAvailable
                  ? `Compose ${environment.composeVersion ?? 'available'}`
                  : environment?.state === 'available'
                    ? 'Compose unavailable'
                    : ''}
              </p>
              {environment?.error && (
                <p className="docker-status-error">{environment.error}</p>
              )}
            </div>
            <button
              className="containers-btn secondary"
              type="button"
              onClick={() => void refreshDocker()}
              disabled={!selectedConnected || checkingDocker}
            >
              {checkingDocker ? 'Checking…' : 'Re-check Docker'}
            </button>
          </section>

          {!selectedConnected && (
            <div className="docker-warning">
              <b>The selected device is not connected.</b>
              <p>Reconnect to it in the Devices view before provisioning containers.</p>
            </div>
          )}

          {setupInfo && selectedConnected && (
            <div className="docker-setup">
              <h3>{setupInfo.title}</h3>
              <ol>
                {setupInfo.steps.map((step, index) => (
                  <li key={index}>
                    {step.startsWith('sudo ') || step.startsWith('docker ') ? (
                      <code>{step}</code>
                    ) : (
                      step
                    )}
                  </li>
                ))}
              </ol>
              <p className="docker-setup-note">
                Fleet does not run privileged installation or alter Docker daemon exposure
                settings automatically.
              </p>
            </div>
          )}

          {environment?.state === 'available' && !environment.composeAvailable && (
            <div className="docker-warning">
              <b>Docker Compose is not available.</b>
              <p>
                Container provisioning still works. Install the Compose plugin on the device to
                deploy Compose projects in a later phase.
                {environment.composeError ? ` (${environment.composeError})` : ''}
              </p>
            </div>
          )}

          <div className="containers-grid">
            <section className="containers-card provision-card">
              <div className="eyebrow">New container</div>
              <h2>Run an image</h2>

              <form className="containers-form" onSubmit={(event) => void handleCreate(event)}>
                <div className="containers-row">
                  <label className="containers-field">
                    <span>Docker image</span>
                    <input
                      type="text"
                      value={image}
                      onChange={(event) => setImage(event.target.value)}
                      placeholder="nginx:alpine"
                      spellCheck={false}
                      autoCapitalize="none"
                      autoCorrect="off"
                      disabled={creating}
                    />
                  </label>
                  <label className="containers-field">
                    <span>Container name</span>
                    <input
                      type="text"
                      value={name}
                      onChange={(event) => setName(event.target.value)}
                      placeholder="web"
                      spellCheck={false}
                      autoCapitalize="none"
                      autoCorrect="off"
                      disabled={creating}
                    />
                  </label>
                </div>

                <div className="containers-image-actions">
                  <button
                    className="containers-btn secondary small"
                    type="button"
                    onClick={openLocalImagesDialog}
                    disabled={creating || !selectedConnected || !dockerReady}
                  >
                    Choose image from this computer
                  </button>
                  <small>
                    Build a Docker image locally, pick it here, and Fleet streams it to{' '}
                    {selectedDevice?.name ?? 'the selected device'} over SSH before running it.
                  </small>
                </div>

                <div className="containers-row">
                  <label className="containers-field">
                    <span>CPU limit (optional)</span>
                    <input
                      type="text"
                      value={cpus}
                      onChange={(event) => setCpus(event.target.value)}
                      placeholder="0.5"
                      inputMode="decimal"
                      disabled={creating}
                    />
                  </label>
                  <label className="containers-field">
                    <span>Memory limit MB (optional)</span>
                    <input
                      type="text"
                      value={memoryMb}
                      onChange={(event) => setMemoryMb(event.target.value)}
                      placeholder="256"
                      inputMode="numeric"
                      disabled={creating}
                    />
                  </label>
                </div>

                <label className="containers-field">
                  <span>Restart policy</span>
                  <select
                    value={restartPolicy}
                    onChange={(event) =>
                      setRestartPolicy(event.target.value as ContainerRestartPolicy)
                    }
                    disabled={creating}
                  >
                    {RESTART_POLICIES.map((policy) => (
                      <option key={policy.value} value={policy.value}>
                        {policy.label}
                      </option>
                    ))}
                  </select>
                </label>

                {overlayNetworks.length > 0 ? (
                  <div className="containers-row">
                    <label className="containers-field">
                      <span>Cross-device network</span>
                      <select
                        value={networkName}
                        onChange={(event) => setNetworkName(event.target.value)}
                        disabled={creating}
                      >
                        <option value="">None (device-local bridge)</option>
                        {overlayNetworks.map((network) => (
                          <option key={network.id} value={network.name}>
                            {network.name}
                            {network.encrypted ? ' · encrypted' : ''}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="containers-field">
                      <span>Network alias (optional)</span>
                      <input
                        type="text"
                        value={networkAlias}
                        onChange={(event) => setNetworkAlias(event.target.value)}
                        placeholder="redis"
                        spellCheck={false}
                        autoCapitalize="none"
                        autoCorrect="off"
                        disabled={creating || !networkName}
                      />
                    </label>
                  </div>
                ) : (
                  <p className="containers-network-note">
                    No Swarm overlay networks available on this device.{' '}
                    {overlayNetworksError ||
                      'Create one in Networks to connect containers across devices.'}
                  </p>
                )}
                {networkName && (
                  <p className="containers-network-note">
                    Other devices on <b>{networkName}</b> can reach this container by the alias{' '}
                    <code>{networkAlias.trim() || name.trim() || 'container-name'}</code>.
                  </p>
                )}

                <label className="containers-field">
                  <span>Environment variables</span>
                  <textarea
                    value={envText}
                    onChange={(event) => setEnvText(event.target.value)}
                    placeholder={'KEY=value\nANOTHER_KEY=another value'}
                    rows={3}
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                    disabled={creating}
                  />
                </label>

                <label className="containers-field">
                  <span>Port mappings</span>
                  <textarea
                    value={portsText}
                    onChange={(event) => setPortsText(event.target.value)}
                    placeholder={'8080:80\n5353:53/udp'}
                    rows={2}
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                    disabled={creating}
                  />
                  <small>Host ports bind to the remote device’s 127.0.0.1 interface.</small>
                </label>

                <label className="containers-field">
                  <span>Persistent volumes</span>
                  <textarea
                    value={volumesText}
                    onChange={(event) => setVolumesText(event.target.value)}
                    placeholder={'web-data:/usr/share/nginx/html'}
                    rows={2}
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                    disabled={creating}
                  />
                  <small>Use named volumes or absolute host paths, e.g. name:/path or /host/path:/path.</small>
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
                  disabled={
                    creating ||
                    !selectedConnected ||
                    !dockerReady ||
                    !image.trim() ||
                    !name.trim()
                  }
                >
                  {creating ? 'Starting container…' : 'Create and start container'}
                </button>
              </form>
            </section>

            <section className="containers-card containers-list-card">
              <div className="containers-list-head">
                <div>
                  <div className="eyebrow">Containers</div>
                  <h2>{selectedDevice ? selectedDevice.name : 'Device'}</h2>
                </div>
                <button
                  className="containers-btn secondary small"
                  type="button"
                  onClick={() => selectedDeviceId && void loadContainers(selectedDeviceId)}
                  disabled={!dockerReady || containersLoading}
                >
                  {containersLoading ? 'Refreshing…' : 'Refresh'}
                </button>
              </div>

              {actionError && (
                <p className="containers-error" role="alert">
                  {actionError}
                </p>
              )}
              {actionSuccess && (
                <p className="containers-success" role="status">
                  {actionSuccess}
                </p>
              )}
              {tunnelError && (
                <p className="containers-error" role="alert">
                  {tunnelError}
                </p>
              )}
              {containersError && (
                <p className="containers-error" role="alert">
                  {containersError}
                </p>
              )}

              {!dockerReady ? (
                <p className="containers-muted">
                  {selectedConnected
                    ? 'Containers will appear here once Docker is available on this device.'
                    : 'Connect the device to view its containers.'}
                </p>
              ) : containers.length === 0 ? (
                <p className="containers-muted">
                  {containersLoading
                    ? 'Loading containers…'
                    : 'No containers on this device yet. Create one to get started.'}
                </p>
              ) : (
                <div className="container-list">
                  {containers.map((container) => {
                    const running = container.state === 'running'
                    const containerStats = stats[container.id]
                    const isPending = pendingAction?.containerId === container.id
                    const isExposing = isPending && pendingAction?.action === 'expose'
                    const hasTcpMapping = container.portMappings.some(
                      (mapping) => (mapping.protocol ?? 'tcp') === 'tcp'
                    )
                    return (
                      <article className="container-card" key={container.id}>
                        <div className="container-card-head">
                          <i
                            className={`container-state-dot ${running ? 'running' : container.state}`}
                            aria-hidden="true"
                          />
                          <div className="container-title">
                            <h3>
                              {container.name}
                              {container.managed && <span className="fleet-badge">Fleet</span>}
                            </h3>
                            <p>
                              {container.image} · {container.status || container.state}
                            </p>
                          </div>
                        </div>

                        <div className="container-meta">
                          <span>ID {container.id.slice(0, 12)}</span>
                          {container.ports && <span>{container.ports}</span>}
                          {container.networks?.some((network) => network !== 'bridge') && (
                            <span>
                              net{' '}
                              {container.networks
                                .filter((network) => network !== 'bridge')
                                .join(', ')}
                            </span>
                          )}
                        </div>

                        {running && containerStats && (
                          <div className="container-stats">
                            <span>
                              CPU{' '}
                              {containerStats.cpuPercent !== undefined
                                ? `${containerStats.cpuPercent.toFixed(1)}%`
                                : '—'}
                            </span>
                            <span>
                              Mem {containerStats.memoryUsage ?? '—'}
                              {containerStats.memoryPercent !== undefined
                                ? ` (${containerStats.memoryPercent.toFixed(1)}%)`
                                : ''}
                            </span>
                            {containerStats.pids && <span>PIDs {containerStats.pids}</span>}
                          </div>
                        )}

                        {container.portMappings.length > 0 && (
                          <div className="container-tunnels">
                            {container.portMappings.map((mapping) => {
                              const key = tunnelKey(container.id, mapping.hostPort)
                              const tunnel = tunnels[key]
                              const label = `${mapping.hostPort} → ${mapping.containerPort}/${mapping.protocol ?? 'tcp'}`
                              const isTcp = (mapping.protocol ?? 'tcp') === 'tcp'
                              return (
                                <div className="container-tunnel-row" key={label}>
                                  <span>{label}</span>
                                  {!isTcp ? (
                                    <span className="tunnel-note">UDP cannot use an SSH tunnel</span>
                                  ) : tunnel ? (
                                    <a
                                      className="tunnel-link"
                                      href={tunnel.url}
                                      target="_blank"
                                      rel="noreferrer"
                                    >
                                      {tunnel.url}
                                    </a>
                                  ) : (
                                    <button
                                      className="containers-btn secondary small"
                                      type="button"
                                      onClick={() => void openContainerTunnel(container, mapping)}
                                      disabled={!selectedConnected}
                                    >
                                      Open on localhost
                                    </button>
                                  )}
                                </div>
                              )
                            })}
                          </div>
                        )}

                        {!hasTcpMapping && (
                          <div className="container-tunnels">
                            <div className="container-tunnel-row">
                              <span>No published TCP port</span>
                              <button
                                className="containers-btn secondary small"
                                type="button"
                                onClick={() => void exposeContainer(container)}
                                disabled={isPending || !selectedConnected}
                              >
                                {isExposing ? 'Exposing…' : 'Expose on localhost'}
                              </button>
                            </div>
                          </div>
                        )}

                        <div className="container-actions">
                          {running ? (
                            <>
                              <button
                                className="containers-btn secondary small"
                                type="button"
                                onClick={() => void runAction(container, 'stop')}
                                disabled={isPending || !selectedConnected}
                              >
                                Stop
                              </button>
                              <button
                                className="containers-btn secondary small"
                                type="button"
                                onClick={() => void runAction(container, 'restart')}
                                disabled={isPending || !selectedConnected}
                              >
                                Restart
                              </button>
                            </>
                          ) : (
                            <button
                              className="containers-btn secondary small"
                              type="button"
                              onClick={() => void runAction(container, 'start')}
                              disabled={isPending || !selectedConnected}
                            >
                              Start
                            </button>
                          )}
                          <button
                            className="containers-btn secondary small"
                            type="button"
                            onClick={() => void openDialog(container, 'logs')}
                            disabled={!selectedConnected}
                          >
                            Logs
                          </button>
                          <button
                            className="containers-btn secondary small"
                            type="button"
                            onClick={() => void openDialog(container, 'inspect')}
                            disabled={!selectedConnected}
                          >
                            Inspect
                          </button>
                          <button
                            className="containers-btn danger small"
                            type="button"
                            onClick={() => void runAction(container, 'remove')}
                            disabled={isPending || !selectedConnected}
                          >
                            Remove
                          </button>
                        </div>
                      </article>
                    )
                  })}
                </div>
              )}
            </section>
          </div>
        </>
      )}

      {localImagesOpen && (
        <div
          className="container-modal-overlay"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !transferringImage) {
              setLocalImagesOpen(false)
            }
          }}
        >
          <div
            className="container-modal"
            role="dialog"
            aria-modal="true"
            aria-label="Docker images on this computer"
          >
            <div className="container-modal-head">
              <div>
                <div className="eyebrow">This computer</div>
                <h2>Send a Docker image to a device</h2>
                <p className="containers-muted">
                  Target: {selectedDevice?.name ?? 'No device selected'}
                  {selectedDevice?.arch ? ` (${selectedDevice.arch})` : ''}. Images load into
                  the device’s Docker daemon over SSH.
                </p>
              </div>
              <button
                className="container-modal-close"
                type="button"
                onClick={() => setLocalImagesOpen(false)}
                disabled={Boolean(transferringImage)}
                aria-label="Close"
              >
                ×
              </button>
            </div>

            {localImagesError && (
              <p className="containers-error" role="alert">
                {localImagesError}
              </p>
            )}
            {transferError && (
              <p className="containers-error" role="alert">
                {transferError}
              </p>
            )}

            {localImagesLoading ? (
              <p className="containers-muted">Looking for Docker images on this computer…</p>
            ) : localImages.length === 0 ? (
              <p className="containers-muted">
                No tagged Docker images were found on this computer.
              </p>
            ) : (
              <div className="local-image-list">
                {localImages.map((localImage) => {
                  const sending = transferringImage === localImage.reference
                  const busy = Boolean(transferringImage)
                  return (
                    <div
                      className="local-image-row"
                      key={`${localImage.repository}:${localImage.tag}:${localImage.id}`}
                    >
                      <div className="local-image-info">
                        <strong>{localImage.reference}</strong>
                        <span>
                          {localImage.id ? `ID ${localImage.id.slice(0, 12)}` : 'Unknown ID'}
                          {localImage.size ? ` · ${localImage.size}` : ''}
                        </span>
                      </div>
                      <button
                        className="containers-btn primary small"
                        type="button"
                        onClick={() => void sendLocalImage(localImage)}
                        disabled={busy || !selectedConnected || !dockerReady}
                      >
                        {sending ? 'Sending…' : 'Send to device'}
                      </button>
                    </div>
                  )
                })}
              </div>
            )}

            {transferringImage && (
              <p className="containers-muted local-image-progress" role="status">
                Sending {transferringImage} over SSH
                {transferProgress &&
                transferProgress.image === transferringImage &&
                transferProgress.bytesSent > 0
                  ? ` · ${formatBytes(transferProgress.bytesSent)}${
                      transferStartedAt
                        ? ` · ${formatBytes(
                            transferProgress.bytesSent /
                              Math.max((Date.now() - transferStartedAt) / 1000, 0.1)
                          )}/s`
                        : ''
                    }`
                  : '…'}
              </p>
            )}

            <div className="container-modal-actions">
              <button
                className="containers-btn secondary small"
                type="button"
                onClick={() => void loadLocalImages()}
                disabled={localImagesLoading || Boolean(transferringImage)}
              >
                {localImagesLoading ? 'Refreshing…' : 'Refresh images'}
              </button>
            </div>
          </div>
        </div>
      )}

      {dialog && (
        <div
          className="container-modal-overlay"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setDialog(null)
          }}
        >
          <div className="container-modal" role="dialog" aria-modal="true">
            <div className="container-modal-head">
              <div>
                <div className="eyebrow">{dialog.kind === 'logs' ? 'Logs' : 'Inspect'}</div>
                <h2>{dialog.container.name}</h2>
              </div>
              <button
                className="container-modal-close"
                type="button"
                onClick={() => setDialog(null)}
                aria-label="Close"
              >
                ×
              </button>
            </div>
            {dialog.loading ? (
              <p className="containers-muted">Loading {dialog.kind}…</p>
            ) : dialog.error ? (
              <p className="containers-error" role="alert">
                {dialog.error}
              </p>
            ) : (
              <pre className="container-modal-pre">
                {dialog.content || (dialog.kind === 'logs' ? '(no logs yet)' : '(no output)')}
              </pre>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
