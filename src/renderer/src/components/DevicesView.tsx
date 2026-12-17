import { useEffect, useRef, useState } from 'react'
import type {
  DeviceConnectionState,
  DeviceConnectionStatus,
  LocalDeviceInfo,
  PairedDevice,
  SshServerStatus
} from '@shared/types'
import { AddDeviceDialog } from './AddDeviceDialog'
import { DeviceGraph } from './DeviceGraph'
import { DotGrid } from './DotGrid'
import { RemoveDeviceDialog } from './RemoveDeviceDialog'
import './devices.css'

const STATE_LABEL: Record<DeviceConnectionState, string> = {
  connecting: 'Connecting…',
  connected: 'Connected',
  offline: 'Offline',
  'auth-failed': 'Authentication failed',
  error: 'Connection error'
}

export function DevicesView(): React.JSX.Element {
  const [device, setDevice] = useState<LocalDeviceInfo | null>(null)
  const [server, setServer] = useState<SshServerStatus | null>(null)
  const [pairedDevices, setPairedDevices] = useState<PairedDevice[]>([])
  const [statuses, setStatuses] = useState<Record<string, DeviceConnectionStatus>>({})
  const [showAddDevice, setShowAddDevice] = useState(false)
  const [removeTarget, setRemoveTarget] = useState<PairedDevice | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [toggleError, setToggleError] = useState('')
  const labelRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    let cancelled = false
    const api = window.fleet as Partial<typeof window.fleet> | undefined

    if (typeof api?.getLocalDevice !== 'function') {
      setServer({ enabled: false, platform: 'unknown', supported: true })
      return
    }

    async function load(): Promise<void> {
      try {
        const localDevice = await api!.getLocalDevice!()
        let paired: PairedDevice[] = []
        const nextStatuses: Record<string, DeviceConnectionStatus> = {}

        if (typeof api!.getDeviceSnapshots === 'function') {
          const snapshots = await api!.getDeviceSnapshots()
          paired = snapshots.map((snapshot) => snapshot.device)
          for (const snapshot of snapshots) {
            nextStatuses[snapshot.device.id] = snapshot.status
          }
        } else if (typeof api!.getPairedDevices === 'function') {
          paired = await api!.getPairedDevices()
          if (typeof api!.getDeviceStatuses === 'function') {
            for (const status of await api!.getDeviceStatuses()) {
              nextStatuses[status.deviceId] = status
            }
          }
        }

        if (cancelled) return
        setDevice(localDevice)
        setPairedDevices(paired)
        setStatuses(nextStatuses)

        if (typeof api!.getSshServerStatus === 'function') {
          const serverStatus = await api!.getSshServerStatus()
          if (!cancelled) setServer(serverStatus)
        } else if (!cancelled) {
          setServer({ enabled: false, platform: localDevice.platform, supported: true })
        }
      } catch (err: unknown) {
        if (cancelled) return
        setError(err instanceof Error ? err.message : 'Unable to read device information.')
      }
    }

    void load()

    const unsubscribers: (() => void)[] = []
    if (typeof api!.onSshServerStatus === 'function') {
      unsubscribers.push(
        api!.onSshServerStatus((status) => {
          if (!cancelled) setServer(status)
        })
      )
    }
    if (typeof api!.onDeviceStatusChange === 'function') {
      unsubscribers.push(
        api!.onDeviceStatusChange((status) => {
          if (cancelled) return
          setStatuses((previous) => ({ ...previous, [status.deviceId]: status }))
        })
      )
    }
    if (typeof api!.onDeviceUpdated === 'function') {
      unsubscribers.push(
        api!.onDeviceUpdated((updated) => {
          if (cancelled) return
          setPairedDevices((previous) =>
            previous.map((item) => (item.id === updated.id ? updated : item))
          )
        })
      )
    }

    return () => {
      cancelled = true
      for (const unsubscribe of unsubscribers) unsubscribe()
    }
  }, [])

  async function toggleSsh(): Promise<void> {
    if (!server || busy || !server.supported) return
    setBusy(true)
    setToggleError('')

    try {
      const api = window.fleet as Partial<typeof window.fleet> | undefined
      if (typeof api?.setSshServerEnabled !== 'function') {
        setToggleError('Restart Fleet to load the SSH toggle.')
        return
      }
      const result = await api.setSshServerEnabled(!server.enabled)
      setServer((prev) => (prev ? { ...prev, enabled: result.enabled } : prev))
      if (!result.ok) {
        setToggleError(result.error || 'Unable to change the SSH setting.')
      }
    } catch (err: unknown) {
      setToggleError(err instanceof Error ? err.message : 'Unable to change the SSH setting.')
    } finally {
      setBusy(false)
    }
  }

  function handlePaired(paired: PairedDevice): void {
    setPairedDevices((previous) => {
      const rest = previous.filter(
        (item) =>
          item.id !== paired.id &&
          !(item.address === paired.address && item.port === paired.port)
      )
      return [...rest, paired]
    })
    setStatuses((previous) => ({
      ...previous,
      [paired.id]: {
        deviceId: paired.id,
        state: 'connecting',
        since: new Date().toISOString(),
        attempt: 0
      }
    }))
  }

  function handleRemoved(id: string): void {
    setPairedDevices((previous) => previous.filter((item) => item.id !== id))
    setStatuses((previous) => {
      if (!(id in previous)) return previous
      const next = { ...previous }
      delete next[id]
      return next
    })
  }

  function reconnect(id: string): void {
    const api = window.fleet as Partial<typeof window.fleet> | undefined
    if (typeof api?.reconnectDevice !== 'function') return
    setStatuses((previous) => ({
      ...previous,
      [id]: {
        deviceId: id,
        state: 'connecting',
        since: new Date().toISOString(),
        attempt: 0
      }
    }))
    void api.reconnectDevice(id).catch(() => {
      // Errors are reported through device status updates.
    })
  }

  const name = device?.name || 'This computer'
  const sshOn = server?.enabled === true
  const statusLabel = !server
    ? 'Checking SSH…'
    : !server.supported
      ? 'SSH toggle unavailable on this platform'
      : sshOn
        ? 'SSH is on for this device'
        : 'SSH is off for this device'
  const buttonLabel = busy
    ? sshOn
      ? 'Turning SSH off…'
      : 'Turning SSH on…'
    : sshOn
      ? 'Turn SSH off'
      : 'Turn SSH on'

  return (
    <div className="devices-view">
      <DotGrid />
      <DeviceGraph
        labelRef={labelRef}
        pairedDevices={pairedDevices}
        onDeviceClick={setRemoveTarget}
      />

      <div className="devices-left">
        <header className="devices-head">
          <div className="eyebrow">Devices</div>
          <h1>
            {pairedDevices.length === 0 ? 'Just this computer' : `${pairedDevices.length + 1} devices`}
          </h1>
          <p>
            {pairedDevices.length === 0
              ? 'Other computers will appear here once you connect to them over SSH.'
              : 'This computer and every device paired over SSH.'}
          </p>
        </header>

        {pairedDevices.length > 0 && (
          <section className="devices-paired" aria-label="Paired devices">
            {pairedDevices.map((paired) => {
              const status = statuses[paired.id]
              const state = status?.state ?? 'offline'
              const canReconnect =
                state === 'offline' || state === 'auth-failed' || state === 'error'
              return (
                <article className="paired-card" key={paired.id}>
                  <div className="paired-card-head">
                    <i
                      className={`paired-dot ${state}${state === 'connected' || state === 'connecting' ? ' pulse' : ''}`}
                      aria-hidden="true"
                    />
                    <div>
                      <h3>{paired.name}</h3>
                      <p>
                        {paired.hostname} · {paired.address}:{paired.port}
                      </p>
                    </div>
                    <button
                      className="paired-remove"
                      type="button"
                      onClick={() => setRemoveTarget(paired)}
                      aria-label={`Remove ${paired.name}`}
                    >
                      Remove
                    </button>
                  </div>
                  <div className="paired-meta">
                    <span>
                      {paired.os ?? 'SSH host'}
                      {paired.arch ? ` · ${paired.arch}` : ''}
                    </span>
                    <span
                      className={`paired-state ${state}`}
                      title={status?.error}
                    >
                      {STATE_LABEL[state]}
                    </span>
                  </div>
                  {(paired.cores !== undefined ||
                    paired.totalMemGb !== undefined ||
                    paired.freeDiskGb !== undefined) && (
                    <div className="stat3 paired-stats">
                      <div>
                        <small>Cores</small>
                        <b>{paired.cores ?? '—'}</b>
                      </div>
                      <div>
                        <small>Memory</small>
                        <b>
                          {paired.totalMemGb !== undefined ? `${paired.totalMemGb} GB` : '—'}
                        </b>
                      </div>
                      <div>
                        <small>Free disk</small>
                        <b>
                          {paired.freeDiskGb !== undefined ? `${paired.freeDiskGb} GB` : '—'}
                        </b>
                      </div>
                    </div>
                  )}
                  {canReconnect && (
                    <div className="paired-offline">
                      <span>{status?.error ?? 'Waiting to reconnect…'}</span>
                      <button
                        className="paired-reconnect"
                        type="button"
                        onClick={() => reconnect(paired.id)}
                      >
                        Reconnect
                      </button>
                    </div>
                  )}
                </article>
              )
            })}
          </section>
        )}
      </div>

      <div className="devices-label" ref={labelRef}>
        <span>{name}</span>
        <small>you are here</small>
      </div>

      <div className="devices-side">
        <aside className="devices-card" aria-label="This device">
          <div className="eyebrow">This device</div>
          <h2>{name}</h2>
          <p className="sub">
            {device ? `${device.os} · ${device.arch}` : 'Reading system information…'}
          </p>

          {device && (
            <div className="stat3">
              <div>
                <small>Cores</small>
                <b>{device.cores}</b>
              </div>
              <div>
                <small>Memory</small>
                <b>{device.totalMemGb} GB</b>
              </div>
              <div>
                <small>Free disk</small>
                <b>{device.freeDiskGb} GB</b>
              </div>
            </div>
          )}

          <div className="ssh-status">
            <i
              className={`st${server?.enabled ? ' pulse' : server ? ' off' : ''}`}
              aria-hidden="true"
            />
            <span>{statusLabel}</span>
          </div>

          <p className="note">
            The computer you are using. Containers, databases and buckets run on your other
            devices.
          </p>
        </aside>

        <button
          className="ssh-toggle"
          type="button"
          onClick={() => void toggleSsh()}
          disabled={!server || !server.supported || busy}
        >
          {buttonLabel}
        </button>

        <button
          className="add-device"
          type="button"
          onClick={() => setShowAddDevice(true)}
        >
          Add Device
        </button>

        {toggleError && (
          <p className="ssh-error" role="alert">
            {toggleError}
          </p>
        )}
      </div>

      <div className="devices-hint">
        {pairedDevices.length > 0
          ? 'Drag to orbit · Scroll to zoom · Click a connected device to remove it'
          : 'Drag to orbit · Scroll to zoom'}
      </div>

      {error && <div className="err">{error}</div>}

      {showAddDevice && (
        <AddDeviceDialog
          onClose={() => setShowAddDevice(false)}
          onPaired={handlePaired}
        />
      )}

      {removeTarget && (
        <RemoveDeviceDialog
          device={removeTarget}
          onClose={() => setRemoveTarget(null)}
          onRemoved={handleRemoved}
        />
      )}
    </div>
  )
}
