import { useEffect, useRef, useState, type FormEvent } from 'react'
import type {
  DeviceConnectionStatus,
  DeviceSnapshot,
  OverlayNetworkInfo,
  PairedDevice,
  SwarmInfo,
  SwarmNodeInfo
} from '@shared/types'
import './containers.css'
import './networks.css'

const CONNECTION_LABEL: Record<DeviceConnectionStatus['state'], string> = {
  connecting: 'Connecting…',
  connected: 'Connected',
  offline: 'Offline',
  'auth-failed': 'Authentication failed',
  error: 'Connection error'
}

interface Message {
  kind: 'error' | 'success'
  text: string
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

function shortId(value: string | undefined): string {
  if (!value) return '—'
  return value.length > 12 ? value.slice(0, 12) : value
}

function nodeDotClass(node: SwarmNodeInfo): string {
  return node.status.toLowerCase() === 'ready' ? 'ready' : 'down'
}

export function NetworksView(): React.JSX.Element {
  const api = window.fleet as Partial<typeof window.fleet> | undefined

  const [devices, setDevices] = useState<PairedDevice[]>([])
  const [statuses, setStatuses] = useState<Record<string, DeviceConnectionStatus>>({})
  const [selectedDeviceId, setSelectedDeviceId] = useState('')

  const [swarm, setSwarm] = useState<SwarmInfo | null>(null)
  const [networks, setNetworks] = useState<OverlayNetworkInfo[]>([])
  const [managerDeviceId, setManagerDeviceId] = useState<string | undefined>()
  const [loading, setLoading] = useState(false)
  const [networksError, setNetworksError] = useState('')
  const [swarmMessage, setSwarmMessage] = useState<Message | null>(null)
  const [networkMessage, setNetworkMessage] = useState<Message | null>(null)
  const [copyNote, setCopyNote] = useState('')

  const [advertiseAddr, setAdvertiseAddr] = useState('')
  const [joinManagerAddr, setJoinManagerAddr] = useState('')
  const [joinToken, setJoinToken] = useState('')
  const [joinTokenLoading, setJoinTokenLoading] = useState(false)
  const [networkName, setNetworkName] = useState('')
  const [encrypted, setEncrypted] = useState(true)
  const [pending, setPending] = useState('')

  const requestCounter = useRef(0)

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
        if (!cancelled) setNetworksError(errorText(error, 'Unable to load paired devices.'))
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

  const selectedDevice = devices.find((device) => device.id === selectedDeviceId)
  const selectedStatus = selectedDeviceId ? statuses[selectedDeviceId] : undefined
  const selectedConnected = selectedStatus?.state === 'connected'

  useEffect(() => {
    const device = devices.find((item) => item.id === selectedDeviceId)
    setAdvertiseAddr(device?.address ?? '')
    // Only reset the advertised address when the selected device changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedDeviceId])

  async function refreshData(deviceId: string, silent: boolean): Promise<void> {
    if (!api?.getSwarmInfo || !api?.listOverlayNetworks || !deviceId) return
    const requestId = requestCounter.current + 1
    requestCounter.current = requestId
    if (!silent) setLoading(true)
    try {
      const info = await api.getSwarmInfo(deviceId)
      if (requestCounter.current !== requestId) return
      setSwarm(info)
      const nodeAddr = info.nodeAddr
      if (info.ok && info.role === 'manager' && nodeAddr) {
        setJoinManagerAddr((previous) => previous || nodeAddr)
      }
      const result = await api.listOverlayNetworks(deviceId)
      if (requestCounter.current !== requestId) return
      if (result.ok) {
        setNetworks(result.networks)
        setManagerDeviceId(result.managerDeviceId)
        setNetworksError('')
      } else {
        setNetworks([])
        setManagerDeviceId(result.managerDeviceId)
        setNetworksError(result.error ?? 'Unable to list overlay networks.')
      }
    } catch (error) {
      if (requestCounter.current === requestId) {
        setNetworksError(errorText(error, 'Unable to read the Docker Swarm state.'))
      }
    } finally {
      if (!silent && requestCounter.current === requestId) setLoading(false)
    }
  }

  useEffect(() => {
    if (!selectedDeviceId || !selectedConnected) {
      requestCounter.current += 1
      setSwarm(null)
      setNetworks([])
      setManagerDeviceId(undefined)
      setNetworksError('')
      setLoading(false)
      return
    }
    if (!api?.getSwarmInfo || !api?.listOverlayNetworks) {
      setNetworksError('Restart Fleet to load Docker Swarm networking.')
      return
    }
    void refreshData(selectedDeviceId, false)
    const timer = setInterval(() => {
      void refreshData(selectedDeviceId, true)
    }, 10_000)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, selectedDeviceId, selectedConnected])

  function selectDevice(deviceId: string): void {
    if (deviceId === selectedDeviceId) return
    setSelectedDeviceId(deviceId)
    setSwarm(null)
    setNetworks([])
    setManagerDeviceId(undefined)
    setNetworksError('')
    setSwarmMessage(null)
    setNetworkMessage(null)
    setCopyNote('')
  }

  const managerDevice = devices.find((device) => device.id === managerDeviceId)
  const managerConnected = managerDeviceId
    ? statuses[managerDeviceId]?.state === 'connected'
    : false
  const isManager = swarm?.ok === true && swarm.role === 'manager'
  const inSwarm = swarm?.ok === true && swarm.role !== 'none'

  let networksBlockedReason = ''
  if (!selectedConnected) {
    networksBlockedReason = 'Connect the device to manage overlay networks.'
  } else if (!swarm) {
    networksBlockedReason = 'Checking Swarm state…'
  } else if (!swarm.ok) {
    networksBlockedReason = swarm.error ?? 'Docker Swarm is unavailable on this device.'
  } else if (swarm.role === 'none') {
    networksBlockedReason =
      'This device is not part of a Docker Swarm. Initialize Swarm as a manager first.'
  } else if (!managerDeviceId) {
    networksBlockedReason = `This device is a Swarm worker, and its manager (${
      swarm.managerAddr ?? 'unknown address'
    }) is not paired with Fleet. Pair the manager device to manage overlay networks.`
  } else if (!managerConnected) {
    networksBlockedReason =
      'The Swarm manager device is not connected. Connect it in the Devices view.'
  }
  const canManageNetworks = networksBlockedReason === '' && !pending

  async function copyText(value: string, label: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(value)
      setCopyNote(`${label} copied to the clipboard.`)
    } catch {
      setCopyNote('Copy failed — select the text and copy it manually.')
    }
  }

  async function initializeSwarm(): Promise<void> {
    if (!api?.initSwarm || !selectedDeviceId || pending) return
    const addr = advertiseAddr.trim()
    if (!addr) {
      setSwarmMessage({
        kind: 'error',
        text: 'Enter the IP address other devices should use to reach this device.'
      })
      return
    }
    const confirmed = window.confirm(
      `Initialize Docker Swarm on “${selectedDevice?.name ?? 'this device'}”?\n\n` +
        `Advertised address: ${addr}\n\n` +
        'This changes the Docker configuration on the device and makes it a Swarm manager. ' +
        'Fleet does not change firewall settings. Swarm needs TCP 2377, TCP/UDP 7946 and UDP 4789 ' +
        'reachable between devices on a trusted network.'
    )
    if (!confirmed) return

    setPending('init')
    setSwarmMessage(null)
    setCopyNote('')
    try {
      const result = await api.initSwarm({
        deviceId: selectedDeviceId,
        advertiseAddr: addr,
        confirmed: true
      })
      if (!result.ok) {
        setSwarmMessage({
          kind: 'error',
          text: result.error ?? 'Unable to initialize the Docker Swarm.'
        })
        return
      }
      if (result.info) setSwarm(result.info)
      if (result.workerToken) setJoinToken(result.workerToken)
      if (result.managerAddr) setJoinManagerAddr(result.managerAddr)
      setSwarmMessage({
        kind: 'success',
        text: `Docker Swarm initialized on ${selectedDevice?.name ?? 'the device'}.`
      })
      await refreshData(selectedDeviceId, true)
    } catch (error) {
      setSwarmMessage({
        kind: 'error',
        text: errorText(error, 'Unable to initialize the Docker Swarm.')
      })
    } finally {
      setPending('')
    }
  }

  async function loadJoinToken(): Promise<void> {
    if (!api?.getSwarmJoinToken || !selectedDeviceId || joinTokenLoading) return
    setJoinTokenLoading(true)
    setSwarmMessage(null)
    setCopyNote('')
    try {
      const result = await api.getSwarmJoinToken(selectedDeviceId, 'worker')
      if (!result.ok || !result.token) {
        setSwarmMessage({
          kind: 'error',
          text: result.error ?? 'Unable to create a Swarm join token.'
        })
        return
      }
      setJoinToken(result.token)
      if (result.managerAddr) setJoinManagerAddr(result.managerAddr)
    } catch (error) {
      setSwarmMessage({
        kind: 'error',
        text: errorText(error, 'Unable to create a Swarm join token.')
      })
    } finally {
      setJoinTokenLoading(false)
    }
  }

  async function joinCurrentDevice(): Promise<void> {
    if (!api?.joinSwarm || !selectedDeviceId || pending) return
    const token = joinToken.trim()
    const managerAddr = joinManagerAddr.trim()
    if (!token || !managerAddr) {
      setSwarmMessage({
        kind: 'error',
        text: 'Enter the Swarm manager address and a worker join token.'
      })
      return
    }
    const confirmed = window.confirm(
      `Join “${selectedDevice?.name ?? 'this device'}” to the Docker Swarm managed by ${managerAddr}?\n\n` +
        'This changes Docker Swarm membership on the device. Fleet does not change firewall settings. ' +
        'Swarm needs TCP 2377, TCP/UDP 7946 and UDP 4789 reachable from this device to the manager.'
    )
    if (!confirmed) return

    setPending('join')
    setSwarmMessage(null)
    setCopyNote('')
    try {
      const result = await api.joinSwarm({
        deviceId: selectedDeviceId,
        managerAddr,
        token,
        advertiseAddr: advertiseAddr.trim() || undefined,
        confirmed: true
      })
      if (!result.ok) {
        setSwarmMessage({
          kind: 'error',
          text: result.error ?? 'Unable to join the Docker Swarm.'
        })
        return
      }
      if (result.info) setSwarm(result.info)
      setSwarmMessage({
        kind: 'success',
        text: `${selectedDevice?.name ?? 'This device'} joined the Docker Swarm.`
      })
      await refreshData(selectedDeviceId, true)
    } catch (error) {
      setSwarmMessage({
        kind: 'error',
        text: errorText(error, 'Unable to join the Docker Swarm.')
      })
    } finally {
      setPending('')
    }
  }

  async function leaveCurrentSwarm(): Promise<void> {
    if (!api?.leaveSwarm || !selectedDeviceId || pending || !swarm) return
    const deviceName = selectedDevice?.name ?? 'this device'
    const warning =
      swarm.role === 'manager'
        ? 'This device is a Swarm manager. Leaving removes it from the cluster and forces it to leave; other nodes may lose quorum and overlay networking may stop working.'
        : 'This detaches the device from the Swarm. Containers on overlay networks will lose cross-device connectivity.'
    const confirmed = window.confirm(
      `Leave the Docker Swarm from “${deviceName}”?\n\n${warning}\n\nContainers on the device are not removed.`
    )
    if (!confirmed) return

    setPending('leave')
    setSwarmMessage(null)
    setCopyNote('')
    try {
      const result = await api.leaveSwarm({ deviceId: selectedDeviceId, confirmed: true })
      if (!result.ok) {
        setSwarmMessage({
          kind: 'error',
          text: result.error ?? 'Unable to leave the Docker Swarm.'
        })
        return
      }
      setSwarm(result.info ?? null)
      setJoinToken('')
      setSwarmMessage({
        kind: 'success',
        text: `“${deviceName}” left the Docker Swarm.`
      })
      await refreshData(selectedDeviceId, true)
    } catch (error) {
      setSwarmMessage({
        kind: 'error',
        text: errorText(error, 'Unable to leave the Docker Swarm.')
      })
    } finally {
      setPending('')
    }
  }

  async function createNetwork(event: FormEvent): Promise<void> {
    event.preventDefault()
    if (!api?.createOverlayNetwork || !selectedDeviceId || pending) return
    const name = networkName.trim()
    if (!name) {
      setNetworkMessage({ kind: 'error', text: 'Enter an overlay network name.' })
      return
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name)) {
      setNetworkMessage({
        kind: 'error',
        text: 'Network names must start with a letter or digit and may only contain letters, digits, underscores, periods and hyphens (64 characters max).'
      })
      return
    }
    if (!canManageNetworks || !managerDeviceId) {
      setNetworkMessage({
        kind: 'error',
        text: networksBlockedReason || 'Overlay networks are not available right now.'
      })
      return
    }
    const targetName = managerDevice?.name ?? selectedDevice?.name ?? 'the Swarm manager'
    const confirmed = window.confirm(
      `Create ${encrypted ? 'an encrypted, ' : ''}attachable overlay network “${name}” on “${targetName}”?\n\n` +
        'Containers on different devices can join this network and reach each other by name or alias. ' +
        'Fleet does not publish ports for you; keep databases private on the overlay network.'
    )
    if (!confirmed) return

    setPending('create-network')
    setNetworkMessage(null)
    try {
      const result = await api.createOverlayNetwork({
        deviceId: managerDeviceId,
        name,
        encrypted,
        confirmed: true
      })
      if (!result.ok) {
        setNetworkMessage({
          kind: 'error',
          text: result.error ?? 'Unable to create the overlay network.'
        })
        return
      }
      setNetworkName('')
      setNetworkMessage({
        kind: 'success',
        text: `Overlay network “${result.network?.name ?? name}” was created.`
      })
      await refreshData(selectedDeviceId, true)
    } catch (error) {
      setNetworkMessage({
        kind: 'error',
        text: errorText(error, 'Unable to create the overlay network.')
      })
    } finally {
      setPending('')
    }
  }

  async function removeNetwork(network: OverlayNetworkInfo): Promise<void> {
    if (!api?.removeOverlayNetwork || !selectedDeviceId || pending) return
    if (!canManageNetworks || !managerDeviceId) {
      setNetworkMessage({
        kind: 'error',
        text: networksBlockedReason || 'Overlay networks are not available right now.'
      })
      return
    }
    const confirmed = window.confirm(
      `Remove overlay network “${network.name}”?\n\n` +
        'The network is cluster-wide and will be removed for every device in the Swarm. ' +
        'Containers attached to it must be removed first.'
    )
    if (!confirmed) return

    setPending(`remove:${network.id}`)
    setNetworkMessage(null)
    try {
      const result = await api.removeOverlayNetwork({
        deviceId: managerDeviceId,
        networkId: network.id,
        confirmed: true
      })
      if (!result.ok) {
        setNetworkMessage({
          kind: 'error',
          text: result.error ?? 'Unable to remove the overlay network.'
        })
        return
      }
      setNetworkMessage({
        kind: 'success',
        text: `Overlay network “${network.name}” was removed.`
      })
      await refreshData(selectedDeviceId, true)
    } catch (error) {
      setNetworkMessage({
        kind: 'error',
        text: errorText(error, 'Unable to remove the overlay network.')
      })
    } finally {
      setPending('')
    }
  }

  async function removeNode(node: SwarmNodeInfo): Promise<void> {
    if (!api?.removeSwarmNode || !selectedDeviceId || pending) return
    const targetId = managerDeviceId ?? selectedDeviceId
    const confirmed = window.confirm(
      `Remove node “${node.hostname}” (${shortId(node.id)}) from the Swarm?\n\n` +
        'This removes the node entry from the Swarm manager only; the device itself is not modified. ' +
        'A running node can rejoin with a new join token.'
    )
    if (!confirmed) return

    setPending(`remove-node:${node.id}`)
    setSwarmMessage(null)
    try {
      const result = await api.removeSwarmNode({
        deviceId: targetId,
        nodeId: node.id,
        confirmed: true
      })
      if (!result.ok) {
        setSwarmMessage({
          kind: 'error',
          text: result.error ?? 'Unable to remove the node from the Swarm.'
        })
        return
      }
      setSwarmMessage({
        kind: 'success',
        text: `Node “${node.hostname}” was removed from the Swarm.`
      })
      await refreshData(selectedDeviceId, true)
    } catch (error) {
      setSwarmMessage({
        kind: 'error',
        text: errorText(error, 'Unable to remove the node from the Swarm.')
      })
    } finally {
      setPending('')
    }
  }

  const selfNode = swarm?.nodes?.find(
    (node) => (swarm.nodeId ? node.id === swarm.nodeId : node.self)
  )

  return (
    <div className="containers-view networks-view">
      <header className="containers-head">
        <div className="eyebrow">Networks</div>
        <h1>Connect devices with an overlay network</h1>
        <p>
          Experimental Phase 4 networking uses Docker Swarm’s attachable overlay networks so
          containers on different devices can reach each other by name over an encrypted private
          network. Fleet changes Swarm membership only after you approve each action and never
          edits firewall settings.
        </p>
      </header>

      {devices.length === 0 ? (
        <div className="containers-empty">
          <h2>No devices paired yet</h2>
          <p>Pair at least two devices in Devices before building a Swarm network.</p>
        </div>
      ) : (
        <>
          <section className="containers-toolbar">
            <label className="containers-field containers-device-select">
              <span>Device</span>
              <select
                value={selectedDeviceId}
                onChange={(event) => selectDevice(event.target.value)}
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

            <div className="networks-toolbar-right">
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
              <button
                className="containers-btn secondary small"
                type="button"
                onClick={() => selectedDeviceId && void refreshData(selectedDeviceId, false)}
                disabled={!selectedConnected || loading}
              >
                {loading ? 'Refreshing…' : 'Refresh'}
              </button>
            </div>
          </section>

          {!selectedConnected && (
            <div className="docker-warning">
              <b>The selected device is not connected.</b>
              <p>Reconnect to it in the Devices view before configuring Swarm networking.</p>
            </div>
          )}

          <div className="networks-grid">
            <section className="containers-card">
              <div className="eyebrow">Swarm cluster</div>
              <h2>{selectedDevice ? selectedDevice.name : 'Device'}</h2>

              {swarmMessage && (
                <p
                  className={
                    swarmMessage.kind === 'error' ? 'containers-error' : 'containers-success'
                  }
                  role={swarmMessage.kind === 'error' ? 'alert' : 'status'}
                >
                  {swarmMessage.text}
                </p>
              )}

              {!swarm ? (
                <p className="containers-muted">
                  {selectedConnected ? 'Checking Swarm state…' : 'Connect the device to begin.'}
                </p>
              ) : !swarm.ok ? (
                <p className="containers-error">{swarm.error ?? 'Docker Swarm is unavailable.'}</p>
              ) : swarm.role === 'none' ? (
                <>
                  <p className="containers-muted">
                    This device is not part of a Docker Swarm. Initialize it as a manager, or
                    join it to an existing cluster using a worker join token.
                  </p>

                  <form
                    className="containers-form networks-section"
                    onSubmit={(event) => {
                      event.preventDefault()
                      void initializeSwarm()
                    }}
                  >
                    <div className="eyebrow">Become a manager</div>
                    <label className="containers-field">
                      <span>Advertise address</span>
                      <input
                        type="text"
                        value={advertiseAddr}
                        onChange={(event) => setAdvertiseAddr(event.target.value)}
                        placeholder="192.168.1.20"
                        spellCheck={false}
                        autoCapitalize="none"
                        autoCorrect="off"
                        disabled={Boolean(pending)}
                      />
                      <small>
                        The IP address other devices will use to reach this manager. Choose an
                        address on the same trusted network.
                      </small>
                    </label>
                    <button
                      className="containers-btn primary"
                      type="submit"
                      disabled={Boolean(pending) || !advertiseAddr.trim()}
                    >
                      {pending === 'init' ? 'Initializing Swarm…' : 'Initialize Swarm as manager'}
                    </button>
                  </form>

                  <div className="networks-divider" />

                  <form
                    className="containers-form networks-section"
                    onSubmit={(event) => {
                      event.preventDefault()
                      void joinCurrentDevice()
                    }}
                  >
                    <div className="eyebrow">Join an existing Swarm</div>
                    <label className="containers-field">
                      <span>Manager address</span>
                      <input
                        type="text"
                        value={joinManagerAddr}
                        onChange={(event) => setJoinManagerAddr(event.target.value)}
                        placeholder="192.168.1.20 or 192.168.1.20:2377"
                        spellCheck={false}
                        autoCapitalize="none"
                        autoCorrect="off"
                        disabled={Boolean(pending)}
                      />
                    </label>
                    <label className="containers-field">
                      <span>Worker join token</span>
                      <textarea
                        value={joinToken}
                        onChange={(event) => setJoinToken(event.target.value)}
                        placeholder="SWMTKN-1-…"
                        rows={3}
                        spellCheck={false}
                        autoCapitalize="none"
                        autoCorrect="off"
                        disabled={Boolean(pending)}
                      />
                    </label>
                    <label className="containers-field">
                      <span>This device’s advertise address</span>
                      <input
                        type="text"
                        value={advertiseAddr}
                        onChange={(event) => setAdvertiseAddr(event.target.value)}
                        placeholder={selectedDevice?.address ?? '192.168.1.21'}
                        spellCheck={false}
                        autoCapitalize="none"
                        autoCorrect="off"
                        disabled={Boolean(pending)}
                      />
                    </label>
                    <button
                      className="containers-btn secondary"
                      type="submit"
                      disabled={
                        Boolean(pending) || !joinManagerAddr.trim() || !joinToken.trim()
                      }
                    >
                      {pending === 'join' ? 'Joining Swarm…' : 'Join Swarm as worker'}
                    </button>
                  </form>
                </>
              ) : (
                <>
                  <div className="swarm-summary">
                    <span className={`swarm-role-badge ${swarm.role}`}>
                      {swarm.role === 'manager' ? 'Manager' : 'Worker'}
                    </span>
                    {selfNode?.managerStatus && (
                      <span className="swarm-summary-chip">{selfNode.managerStatus}</span>
                    )}
                    <span className="swarm-summary-chip">
                      {swarm.nodesCount !== undefined
                        ? `${swarm.nodesCount} node${swarm.nodesCount === 1 ? '' : 's'}`
                        : 'Swarm active'}
                    </span>
                    {swarm.managersCount !== undefined && (
                      <span className="swarm-summary-chip">
                        {swarm.managersCount} manager{swarm.managersCount === 1 ? '' : 's'}
                      </span>
                    )}
                  </div>

                  <dl className="swarm-facts">
                    <div>
                      <dt>Manager address</dt>
                      <dd>
                        {swarm.managerAddr ?? `${selectedDevice?.address ?? '—'}:2377`}
                        {swarm.managerAddr && (
                          <button
                            className="swarm-copy"
                            type="button"
                            onClick={() =>
                              void copyText(
                                swarm.managerAddr!.replace(/:2377$/, ''),
                                'Manager address'
                              )
                            }
                          >
                            Copy
                          </button>
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt>Node ID</dt>
                      <dd title={swarm.nodeId}>{shortId(swarm.nodeId)}</dd>
                    </div>
                    {swarm.clusterId && (
                      <div>
                        <dt>Cluster ID</dt>
                        <dd title={swarm.clusterId}>{shortId(swarm.clusterId)}</dd>
                      </div>
                    )}
                    {swarm.role === 'worker' && managerDevice && (
                      <div>
                        <dt>Manager device</dt>
                        <dd>{managerDevice.name}</dd>
                      </div>
                    )}
                    {copyNote && <div className="swarm-copy-note">{copyNote}</div>}
                  </dl>

                  {swarm.nodes && swarm.nodes.length > 0 && (
                    <div className="swarm-nodes">
                      <div className="swarm-nodes-head">
                        <span>Nodes</span>
                        <span>{swarm.nodes.length}</span>
                      </div>
                      {swarm.nodes.map((node) => {
                        const isSelf = swarm.nodeId ? node.id === swarm.nodeId : Boolean(node.self)
                        const removingNode = pending === `remove-node:${node.id}`
                        return (
                          <div className="swarm-node-row" key={node.id}>
                            <i
                              className={`swarm-node-dot ${nodeDotClass(node)}`}
                              aria-hidden="true"
                            />
                            <div className="swarm-node-info">
                              <b>
                                {node.hostname}
                                {isSelf ? ' (this device)' : ''}
                              </b>
                              <small>
                                {node.role}
                                {node.managerStatus ? ` · ${node.managerStatus}` : ''} ·{' '}
                                {node.status || 'Unknown'} · {node.availability || 'Unknown'} · ID{' '}
                                {shortId(node.id)}
                                {node.engineVersion ? ` · Docker ${node.engineVersion}` : ''}
                              </small>
                            </div>
                            {!isSelf &&
                              (swarm.role === 'manager' || managerConnected) && (
                                <button
                                  className="containers-btn secondary small"
                                  type="button"
                                  onClick={() => void removeNode(node)}
                                  disabled={Boolean(pending)}
                                >
                                  {removingNode ? 'Removing…' : 'Remove node'}
                                </button>
                              )}
                          </div>
                        )
                      })}
                    </div>
                  )}

                  {isManager && (
                    <div className="networks-section">
                      <div className="eyebrow">Add a worker device</div>
                      <p className="containers-muted">
                        Create a worker join token, then select another connected device and join
                        it from this view. Swarm membership changes only after confirmation.
                      </p>
                      {joinToken ? (
                        <>
                          <label className="containers-field">
                            <span>Worker join token</span>
                            <textarea
                              className="swarm-token"
                              value={joinToken}
                              readOnly
                              rows={3}
                              spellCheck={false}
                            />
                          </label>
                          <div className="networks-inline-actions">
                            <button
                              className="containers-btn secondary small"
                              type="button"
                              onClick={() => void copyText(joinToken, 'Worker join token')}
                            >
                              Copy join token
                            </button>
                            <button
                              className="containers-btn secondary small"
                              type="button"
                              onClick={() => void copyText(joinManagerAddr, 'Manager address')}
                              disabled={!joinManagerAddr.trim()}
                            >
                              Copy manager address
                            </button>
                          </div>
                        </>
                      ) : (
                        <button
                          className="containers-btn secondary small"
                          type="button"
                          onClick={() => void loadJoinToken()}
                          disabled={joinTokenLoading || Boolean(pending)}
                        >
                          {joinTokenLoading ? 'Creating token…' : 'Create worker join token'}
                        </button>
                      )}
                    </div>
                  )}

                  {inSwarm && (
                    <div className="networks-section">
                      <div className="networks-inline-actions">
                        <button
                          className="containers-btn secondary small"
                          type="button"
                          onClick={() => void leaveCurrentSwarm()}
                          disabled={Boolean(pending)}
                        >
                          {pending === 'leave' ? 'Leaving Swarm…' : 'Leave Swarm'}
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </section>

            <section className="containers-card">
              <div className="eyebrow">Overlay networks</div>
              <h2>Cross-device networks</h2>

              {networkMessage && (
                <p
                  className={
                    networkMessage.kind === 'error' ? 'containers-error' : 'containers-success'
                  }
                  role={networkMessage.kind === 'error' ? 'alert' : 'status'}
                >
                  {networkMessage.text}
                </p>
              )}

              {swarm?.ok && swarm.role === 'worker' && managerDevice && managerConnected && (
                <p className="networks-managed-note">
                  Overlay networks are managed by <b>{managerDevice.name}</b>.
                </p>
              )}

              <form className="containers-form networks-section" onSubmit={(e) => void createNetwork(e)}>
                <label className="containers-field">
                  <span>New overlay network</span>
                  <input
                    type="text"
                    value={networkName}
                    onChange={(event) => setNetworkName(event.target.value)}
                    placeholder="fleet-app-net"
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                    disabled={!canManageNetworks}
                  />
                  <small>
                    Attachable overlay networks let standalone containers on different devices
                    reach each other by container name or alias.
                  </small>
                </label>
                <label className="swarm-checkbox">
                  <input
                    type="checkbox"
                    checked={encrypted}
                    onChange={(event) => setEncrypted(event.target.checked)}
                    disabled={!canManageNetworks}
                  />
                  <span>Encrypt overlay traffic (recommended)</span>
                </label>
                <button
                  className="containers-btn primary"
                  type="submit"
                  disabled={!canManageNetworks || !networkName.trim()}
                >
                  {pending === 'create-network' ? 'Creating network…' : 'Create overlay network'}
                </button>
              </form>

              {networksBlockedReason && (
                <p className="networks-blocked">{networksBlockedReason}</p>
              )}
              {networksError && networksError !== networksBlockedReason && (
                <p className="containers-error" role="alert">
                  {networksError}
                </p>
              )}

              <div className="networks-divider" />

              {networks.length === 0 ? (
                <p className="containers-muted">
                  {loading
                    ? 'Looking for overlay networks…'
                    : 'No overlay networks in this Swarm yet.'}
                </p>
              ) : (
                <div className="network-list">
                  {networks.map((network) => {
                    const removing = pending === `remove:${network.id}`
                    return (
                      <article className="network-row" key={network.id}>
                        <div className="network-info">
                          <b>{network.name}</b>
                          <div className="network-badges">
                            <span className="network-badge">{network.driver || 'overlay'}</span>
                            {network.attachable && <span className="network-badge">attachable</span>}
                            {network.encrypted ? (
                              <span className="network-badge encrypted">encrypted</span>
                            ) : (
                              <span className="network-badge warn">unencrypted</span>
                            )}
                            {network.internal && <span className="network-badge">internal</span>}
                          </div>
                          <small>
                            ID {shortId(network.id)}
                            {network.created ? ` · ${new Date(network.created).toLocaleString()}` : ''}
                          </small>
                        </div>
                        <button
                          className="containers-btn secondary small"
                          type="button"
                          onClick={() => void removeNetwork(network)}
                          disabled={!canManageNetworks || Boolean(pending)}
                        >
                          {removing ? 'Removing…' : 'Remove'}
                        </button>
                      </article>
                    )
                  })}
                </div>
              )}

              <div className="networks-hint">
                <b>Next step:</b> open <strong>Containers</strong>, choose a device, pick an
                overlay network under “Cross-device network”, and give the container a network
                alias (for example <code>redis</code>). Repeat on another device and use that
                alias as the hostname.
              </div>
            </section>
          </div>
        </>
      )}
    </div>
  )
}
