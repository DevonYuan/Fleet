import { useEffect, useRef, useState } from 'react'
import type { LocalDeviceInfo, SshStatus } from '@shared/types'
import { DeviceGraph } from './DeviceGraph'
import { DotGrid } from './DotGrid'
import './devices.css'

export function DevicesView(): React.JSX.Element {
  const [device, setDevice] = useState<LocalDeviceInfo | null>(null)
  const [ssh, setSsh] = useState<SshStatus | null>(null)
  const [error, setError] = useState('')
  const labelRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    let cancelled = false
    const api = window.fleet as Partial<typeof window.fleet> | undefined

    if (typeof api?.getLocalDevice !== 'function' || typeof api?.getSshStatus !== 'function') {
      setSsh({
        enabled: false,
        transport: 'unavailable',
        detail: 'Restart Fleet to refresh the preload bridge.'
      })
      setError('The desktop bridge is unavailable. Restart Fleet and try again.')
      return
    }

    let deviceRequest: Promise<LocalDeviceInfo>
    let sshRequest: Promise<SshStatus>
    try {
      deviceRequest = api.getLocalDevice()
      sshRequest = api.getSshStatus()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to read device information.')
      return
    }

    Promise.all([deviceRequest, sshRequest])
      .then(([localDevice, sshStatus]) => {
        if (cancelled) return
        setDevice(localDevice)
        setSsh(sshStatus)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setError(err instanceof Error ? err.message : 'Unable to read device information.')
      })

    return () => {
      cancelled = true
    }
  }, [])

  const name = device?.name || 'This computer'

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
          <i className={`st${ssh?.enabled ? ' pulse' : ssh ? ' off' : ''}`} aria-hidden="true" />
          <span>
            {ssh
              ? ssh.enabled
                ? 'SSH connections enabled'
                : 'SSH connections unavailable'
              : 'Checking SSH…'}
          </span>
        </div>

        <p className="note">
          The computer you are using. Containers, databases and buckets run on your other
          devices.
        </p>
      </aside>

      <div className="devices-hint">Drag to orbit · Scroll to zoom</div>

      {error && <div className="err">{error}</div>}
    </div>
  )
}
