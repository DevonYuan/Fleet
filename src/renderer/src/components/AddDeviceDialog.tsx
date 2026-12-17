import { useEffect, useState, type FormEvent } from 'react'
import type {
  DiscoveredSshHost,
  PairedDevice,
  SshDiscoverySource,
  SshPairRequest
} from '@shared/types'

interface AddDeviceDialogProps {
  onClose: () => void
  onPaired: (device: PairedDevice) => void
}

type Step = 'hostname' | 'credentials' | 'verify' | 'success'
type AuthMethod = 'password' | 'key'

interface Target {
  address: string
  hostname: string
  port: number
  source: SshDiscoverySource
}

interface Verification {
  fingerprint: string
  keyType?: string
}

const SOURCE_LABEL: Record<SshDiscoverySource, string> = {
  dns: 'DNS',
  mdns: 'mDNS',
  scan: 'local network scan',
  manual: 'manual IP'
}

const STEP_TITLE: Record<Step, string> = {
  hostname: 'Add a device',
  credentials: 'SSH credentials',
  verify: 'Verify host identity',
  success: 'Device paired'
}

function looksLikeIp(value: string): boolean {
  const trimmed = value.trim()
  if (trimmed.includes(':')) {
    return /^[0-9a-fA-F:]+$/.test(trimmed) && trimmed.split(':').length >= 2
  }
  const parts = trimmed.split('.')
  if (parts.length !== 4) return false
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

export function AddDeviceDialog({
  onClose,
  onPaired
}: AddDeviceDialogProps): React.JSX.Element {
  const [step, setStep] = useState<Step>('hostname')
  const [hostname, setHostname] = useState('')
  const [manualIp, setManualIp] = useState('')
  const [target, setTarget] = useState<Target | null>(null)
  const [candidates, setCandidates] = useState<DiscoveredSshHost[]>([])
  const [discoveryNote, setDiscoveryNote] = useState('')
  const [authMethod, setAuthMethod] = useState<AuthMethod>('password')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [privateKey, setPrivateKey] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [verification, setVerification] = useState<Verification | null>(null)
  const [successDevice, setSuccessDevice] = useState<PairedDevice | null>(null)
  const [loading, setLoading] = useState(false)
  const [stageMessage, setStageMessage] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    const api = window.fleet as Partial<typeof window.fleet> | undefined
    if (typeof api?.onSshPairProgress !== 'function') return
    return api.onSshPairProgress((progress) => {
      setStageMessage(progress.message)
    })
  }, [])

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape' && !loading) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [loading, onClose])

  async function handleResolve(event: FormEvent): Promise<void> {
    event.preventDefault()
    if (loading) return

    const query = hostname.trim()
    if (!query) {
      setError('Enter the hostname of the device you want to add.')
      return
    }

    const api = window.fleet as Partial<typeof window.fleet> | undefined
    if (typeof api?.resolveSshHost !== 'function') {
      setError('Restart Fleet to load device discovery.')
      return
    }

    setLoading(true)
    setError('')
    setCandidates([])
    setDiscoveryNote('')
    setStageMessage(`Resolving ${query}…`)

    try {
      const result = await api.resolveSshHost(query)
      if (result.ok && result.status === 'resolved' && result.address) {
        setTarget({
          address: result.address,
          hostname: result.hostname ?? query,
          port: 22,
          source: result.source ?? 'dns'
        })
        setStageMessage('')
        setStep('credentials')
      } else if (result.status === 'not-found') {
        setCandidates(result.candidates ?? [])
        setDiscoveryNote(result.error ?? `Could not find “${query}”.`)
      } else {
        setError(result.error ?? `Could not find “${query}”.`)
      }
    } catch (err) {
      setError(errorText(err, 'Unable to search for the device.'))
    } finally {
      setLoading(false)
    }
  }

  function handleManualIp(event: FormEvent): void {
    event.preventDefault()
    if (loading) return

    const ip = manualIp.trim()
    if (!looksLikeIp(ip)) {
      setError('Enter a valid IPv4 or IPv6 address.')
      return
    }

    setError('')
    setTarget({ address: ip, hostname: ip, port: 22, source: 'manual' })
    setStep('credentials')
  }

  function chooseCandidate(candidate: DiscoveredSshHost): void {
    setError('')
    setTarget({
      address: candidate.address,
      hostname: candidate.hostname ?? candidate.address,
      port: candidate.port,
      source: 'scan'
    })
    setStep('credentials')
  }

  function buildRequest(acceptedFingerprint?: string): SshPairRequest {
    if (!target) throw new Error('No target device selected.')
    const request: SshPairRequest = {
      host: target.address,
      port: target.port,
      hostname: target.hostname,
      username: username.trim()
    }
    if (acceptedFingerprint) request.acceptedFingerprint = acceptedFingerprint

    if (authMethod === 'password') {
      request.password = password
    } else {
      request.privateKey = privateKey
      if (passphrase) request.passphrase = passphrase
    }
    return request
  }

  async function pair(acceptedFingerprint?: string): Promise<void> {
    if (loading || !target) return

    if (!username.trim()) {
      setError('Enter the SSH username for this device.')
      return
    }
    if (authMethod === 'password' && !password) {
      setError('Enter the SSH password.')
      return
    }
    if (authMethod === 'key' && !privateKey.trim()) {
      setError('Paste your SSH private key.')
      return
    }

    const api = window.fleet as Partial<typeof window.fleet> | undefined
    if (typeof api?.pairSshDevice !== 'function') {
      setError('Restart Fleet to load SSH pairing.')
      return
    }

    setLoading(true)
    setError('')
    setStageMessage('Connecting over SSH…')

    try {
      const result = await api.pairSshDevice(buildRequest(acceptedFingerprint))
      if (result.status === 'paired') {
        setSuccessDevice(result.device)
        onPaired(result.device)
        setStageMessage('')
        setStep('success')
      } else if (result.status === 'needs-verification') {
        setVerification({ fingerprint: result.fingerprint, keyType: result.keyType })
        setStageMessage('')
        setStep('verify')
      } else {
        setError(result.error || 'Unable to pair the device.')
      }
    } catch (err) {
      setError(errorText(err, 'Unable to pair the device.'))
    } finally {
      setLoading(false)
    }
  }

  function handleCredentialsSubmit(event: FormEvent): void {
    event.preventDefault()
    void pair()
  }

  function backToHostname(): void {
    if (loading) return
    setStep('hostname')
    setTarget(null)
    setVerification(null)
    setError('')
  }

  const sourceNote = target ? `found via ${SOURCE_LABEL[target.source]}` : ''

  return (
    <div
      className="pair-overlay"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !loading) onClose()
      }}
    >
      <div
        className="pair-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="pair-title"
      >
        <div className="pair-head">
          <div>
            <div className="eyebrow">Pair over SSH</div>
            <h2 id="pair-title">{STEP_TITLE[step]}</h2>
          </div>
          <button
            className="pair-close"
            type="button"
            onClick={onClose}
            disabled={loading}
            aria-label="Close dialog"
          >
            ×
          </button>
        </div>

        {step === 'hostname' && (
          <div className="pair-body">
            <p className="pair-copy">
              Enter the target device’s hostname. Fleet resolves it with DNS and mDNS, and
              scans your local network if needed.
            </p>

            <form className="pair-form" onSubmit={(event) => void handleResolve(event)}>
              <label className="pair-field">
                <span>Hostname</span>
                <input
                  type="text"
                  value={hostname}
                  onChange={(event) => setHostname(event.target.value)}
                  placeholder="my-server.local"
                  autoFocus
                  disabled={loading}
                  spellCheck={false}
                  autoCapitalize="none"
                  autoCorrect="off"
                />
              </label>
              <button className="pair-primary" type="submit" disabled={loading}>
                {loading ? 'Searching…' : 'Find device'}
              </button>
            </form>

            {loading && (
              <div className="pair-loading" role="status">
                <i className="pair-spinner" aria-hidden="true" />
                <span>{stageMessage || 'Searching…'}</span>
              </div>
            )}

            {!loading && discoveryNote && (
              <>
                <p className="pair-note" role="status">
                  {discoveryNote}
                </p>

                {candidates.length > 0 && (
                  <div className="pair-candidates">
                    <div className="pair-label">SSH devices on your network</div>
                    <ul>
                      {candidates.map((candidate) => (
                        <li key={`${candidate.address}:${candidate.port}`}>
                          <div>
                            <b>{candidate.hostname || candidate.address}</b>
                            <small>
                              {candidate.address}:{candidate.port}
                            </small>
                          </div>
                          <button
                            type="button"
                            onClick={() => chooseCandidate(candidate)}
                          >
                            Use
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                <form className="pair-form pair-manual" onSubmit={handleManualIp}>
                  <label className="pair-field">
                    <span>IP address</span>
                    <input
                      type="text"
                      value={manualIp}
                      onChange={(event) => setManualIp(event.target.value)}
                      placeholder="192.168.1.42"
                      disabled={loading}
                      spellCheck={false}
                      autoCapitalize="none"
                      autoCorrect="off"
                    />
                  </label>
                  <button className="pair-secondary" type="submit" disabled={loading}>
                    Use IP address
                  </button>
                </form>
              </>
            )}

            {error && (
              <p className="pair-error" role="alert">
                {error}
              </p>
            )}
          </div>
        )}

        {step === 'credentials' && target && (
          <div className="pair-body">
            <div className="pair-target">
              <div>
                <b>{target.hostname}</b>
                <small>
                  {target.address}:{target.port} · {sourceNote}
                </small>
              </div>
              <button type="button" onClick={backToHostname} disabled={loading}>
                Change
              </button>
            </div>

            <div className="pair-tabs" role="group" aria-label="Authentication method">
              <button
                type="button"
                aria-pressed={authMethod === 'password'}
                onClick={() => setAuthMethod('password')}
                disabled={loading}
              >
                Password
              </button>
              <button
                type="button"
                aria-pressed={authMethod === 'key'}
                onClick={() => setAuthMethod('key')}
                disabled={loading}
              >
                Private key
              </button>
            </div>

            <form className="pair-form" onSubmit={handleCredentialsSubmit}>
              <label className="pair-field">
                <span>SSH username</span>
                <input
                  type="text"
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  placeholder="devon"
                  autoFocus
                  disabled={loading}
                  autoComplete="off"
                  spellCheck={false}
                  autoCapitalize="none"
                  autoCorrect="off"
                />
              </label>

              {authMethod === 'password' ? (
                <label className="pair-field">
                  <span>Password</span>
                  <input
                    type="password"
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    disabled={loading}
                    autoComplete="off"
                  />
                </label>
              ) : (
                <>
                  <label className="pair-field">
                    <span>Private key</span>
                    <textarea
                      value={privateKey}
                      onChange={(event) => setPrivateKey(event.target.value)}
                      placeholder={'-----BEGIN OPENSSH PRIVATE KEY-----'}
                      rows={5}
                      disabled={loading}
                      spellCheck={false}
                      autoCapitalize="none"
                      autoCorrect="off"
                    />
                  </label>
                  <label className="pair-field">
                    <span>Passphrase (optional)</span>
                    <input
                      type="password"
                      value={passphrase}
                      onChange={(event) => setPassphrase(event.target.value)}
                      disabled={loading}
                      autoComplete="off"
                    />
                  </label>
                </>
              )}

              <div className="pair-actions">
                <button
                  className="pair-secondary"
                  type="button"
                  onClick={backToHostname}
                  disabled={loading}
                >
                  Back
                </button>
                <button className="pair-primary" type="submit" disabled={loading}>
                  {loading ? 'Connecting…' : 'Pair device'}
                </button>
              </div>
            </form>

            {loading && (
              <div className="pair-loading" role="status">
                <i className="pair-spinner" aria-hidden="true" />
                <span>{stageMessage || 'Connecting…'}</span>
              </div>
            )}

            {error && (
              <p className="pair-error" role="alert">
                {error}
              </p>
            )}
          </div>
        )}

        {step === 'verify' && target && verification && (
          <div className="pair-body">
            <p className="pair-copy">
              Check that this fingerprint belongs to the device you want to add. On the
              remote device you can compare it with{' '}
              <code>ssh-keygen -lf /etc/ssh/ssh_host_*_key.pub</code>.
            </p>

            <div className="pair-target">
              <div>
                <b>{target.hostname}</b>
                <small>
                  {target.address}:{target.port} · {sourceNote}
                </small>
              </div>
            </div>

            <div className="pair-fingerprint">
              <div className="pair-label">
                Host key{verification.keyType ? ` · ${verification.keyType}` : ''}
              </div>
              <code>{verification.fingerprint}</code>
            </div>

            <div className="pair-actions">
              <button
                className="pair-secondary"
                type="button"
                onClick={() => {
                  setStep('credentials')
                  setError('')
                }}
                disabled={loading}
              >
                Back
              </button>
              <button
                className="pair-primary"
                type="button"
                onClick={() => void pair(verification.fingerprint)}
                disabled={loading}
              >
                {loading ? 'Pairing…' : 'Trust & pair'}
              </button>
            </div>

            {loading && (
              <div className="pair-loading" role="status">
                <i className="pair-spinner" aria-hidden="true" />
                <span>{stageMessage || 'Pairing…'}</span>
              </div>
            )}

            {error && (
              <p className="pair-error" role="alert">
                {error}
              </p>
            )}
          </div>
        )}

        {step === 'success' && successDevice && (
          <div className="pair-body">
            <div className="pair-success-mark" aria-hidden="true">
              ✓
            </div>
            <h3 className="pair-success-title">Paired with {successDevice.name}</h3>
            <p className="pair-copy">
              {successDevice.hostname} · {successDevice.address}:{successDevice.port}
            </p>
            {successDevice.os && (
              <p className="pair-copy">
                {successDevice.os}
                {successDevice.arch ? ` · ${successDevice.arch}` : ''} · SSH user{' '}
                {successDevice.username}
              </p>
            )}
            <p className="pair-note">
              {successDevice.credentialSaved
                ? 'The device was saved locally and its credentials are stored securely on this computer.'
                : 'The device was saved locally. Credentials could not be stored securely on this computer.'}
            </p>
            <div className="pair-actions">
              <button className="pair-primary" type="button" onClick={onClose}>
                Done
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
