import { useEffect, useRef, useState } from 'react'
import type { LocalDeviceInfo, SshServerStatus } from '@shared/types'
import { DeviceGraph } from './DeviceGraph'
import { DotGrid } from './DotGrid'
import './devices.css'

export function DevicesView(): React.JSX.Element {
  const [device, setDevice] = useState<LocalDeviceInfo | null>(null)
  const [server, setServer] = useState<SshServerStatus | null>(null)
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
        if (cancelled) return
        setDevice(localDevice)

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

    let unsubscribe: (() => void) | undefined
    if (typeof api!.onSshServerStatus === 'function') {
      unsubscribe = api!.onSshServerStatus((status) => {
        if (!cancelled) setServer(status)
      })
    }

    return () => {
      cancelled = true
      unsubscribe?.()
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
      <DeviceGraph labelRef={labelRef} />

      <header className="devices-head">
        <div className="eyebrow">Devices</div>
        <h1>Just this computer</h1>
        <p>Other computers will appear here once you connect to them over SSH.</p>
      </header>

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

        {toggleError && (
          <p className="ssh-error" role="alert">
            {toggleError}
          </p>
        )}
      </div>

      <div className="devices-hint">Drag to orbit · Scroll to zoom</div>

      {error && <div className="err">{error}</div>}
    </div>
  )
}
