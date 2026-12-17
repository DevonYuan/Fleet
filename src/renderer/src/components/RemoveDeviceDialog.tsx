import { useEffect, useState } from 'react'
import type { PairedDevice } from '@shared/types'

interface RemoveDeviceDialogProps {
  device: PairedDevice
  onClose: () => void
  onRemoved: (id: string) => void
}

export function RemoveDeviceDialog({
  device,
  onClose,
  onRemoved
}: RemoveDeviceDialogProps): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape' && !busy) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [busy, onClose])

  async function removeDevice(): Promise<void> {
    if (busy) return

    const api = window.fleet as Partial<typeof window.fleet> | undefined
    if (typeof api?.removePairedDevice !== 'function') {
      setError('Restart Fleet to load device removal.')
      return
    }

    setBusy(true)
    setError('')
    try {
      const result = await api.removePairedDevice(device.id)
      if (!result.ok) {
        setError(result.error || 'Unable to remove the device.')
        return
      }
      onRemoved(device.id)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to remove the device.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="pair-overlay"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose()
      }}
    >
      <div
        className="pair-dialog remove-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="remove-title"
        aria-describedby="remove-copy"
      >
        <div className="pair-head">
          <div>
            <div className="eyebrow">Remove device</div>
            <h2 id="remove-title">Remove {device.name}?</h2>
          </div>
          <button
            className="pair-close"
            type="button"
            onClick={onClose}
            disabled={busy}
            aria-label="Close dialog"
          >
            ×
          </button>
        </div>

        <div className="pair-body">
          <p className="pair-copy" id="remove-copy">
            Fleet will revoke any active SSH connection to{' '}
            <code>
              {device.address}:{device.port}
            </code>
            , delete saved credentials on this computer and remove the device from the graph.
          </p>

          <div className="pair-target">
            <div>
              <b>{device.name}</b>
              <small>
                {device.hostname} · {device.address}:{device.port}
              </small>
            </div>
          </div>

          <div className="pair-actions">
            <button
              className="pair-secondary"
              type="button"
              onClick={onClose}
              disabled={busy}
            >
              Cancel
            </button>
            <button
              className="pair-danger"
              type="button"
              onClick={() => void removeDevice()}
              disabled={busy}
            >
              {busy ? 'Removing…' : 'Remove device'}
            </button>
          </div>

          {busy && (
            <div className="pair-loading" role="status">
              <i className="pair-spinner" aria-hidden="true" />
              <span>Revoking SSH connection and removing device…</span>
            </div>
          )}

          {error && (
            <p className="pair-error" role="alert">
              {error}
            </p>
          )}
        </div>
      </div>
    </div>
  )
}
