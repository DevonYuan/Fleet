import { useEffect, useState, type FormEvent } from 'react'
import type {
  ActivityEntry,
  AiConfigView,
  PairedDevice,
  Policy,
  PolicyAppliesTo,
  PolicyConflict,
  PolicyInput,
  PolicyKind,
  PolicyTranslationResult
} from '@shared/types'
import './containers.css'
import './settings.css'

interface Message {
  kind: 'error' | 'success'
  text: string
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

const KINDS: Array<{ value: PolicyKind; label: string; effect: string }> = [
  { value: 'reserve-resources', label: 'Reserve resources on a device', effect: 'constraint' },
  { value: 'device-filter', label: 'Allow / deny devices for placement', effect: 'constraint' },
  { value: 'prefer-device', label: 'Prefer devices when ranking hosts', effect: 'preference' },
  { value: 'restart-limit', label: 'Limit automatic restarts', effect: 'constraint' }
]

const APPLIES_OPTIONS: PolicyAppliesTo[] = ['all', 'workloads', 'databases', 'storage']

function deviceNames(devices: PairedDevice[]): Map<string, string> {
  return new Map(devices.map((device) => [device.id, device.name]))
}

function summarizePolicy(policy: Policy, names: Map<string, string>): string {
  if (policy.kind === 'reserve-resources') {
    return `Reserve ${policy.memoryReserveMb} MB memory${
      policy.cpuReserve ? ` and ${policy.cpuReserve} CPU` : ''
    } on ${names.get(policy.scope.deviceId) ?? policy.scope.deviceId}.`
  }
  if (policy.kind === 'device-filter') {
    const listed = policy.deviceIds.map((id) => names.get(id) ?? id).join(', ')
    return `${policy.mode === 'allow' ? 'Allow only' : 'Deny'} ${listed} for ${policy.appliesTo}.`
  }
  if (policy.kind === 'prefer-device') {
    const listed = policy.deviceIds.map((id) => names.get(id) ?? id).join(', ')
    return `Prefer ${listed} for ${policy.appliesTo} (bonus ${policy.bonus ?? 0.25}).`
  }
  return `Restart at most ${policy.maxRestarts} time${
    policy.maxRestarts === 1 ? '' : 's'
  } per ${policy.windowMinutes} minute${
    policy.windowMinutes === 1 ? '' : 's'
  } (${policy.scope.level === 'fleet' ? 'fleet-wide' : names.get(policy.scope.deviceId) ?? policy.scope.deviceId}).`
}

function summarizeDraft(draft: PolicyInput, names: Map<string, string>): string {
  if (draft.kind === 'reserve-resources') {
    return `Reserve ${draft.memoryReserveMb} MB memory${
      draft.cpuReserve ? ` and ${draft.cpuReserve} CPU` : ''
    } on ${names.get(draft.scope.deviceId) ?? draft.scope.deviceId}.`
  }
  if (draft.kind === 'device-filter') {
    return `${draft.mode === 'allow' ? 'Allow only' : 'Deny'} ${draft.deviceIds
      .map((id) => names.get(id) ?? id)
      .join(', ')} for ${draft.appliesTo}.`
  }
  if (draft.kind === 'prefer-device') {
    return `Prefer ${draft.deviceIds.map((id) => names.get(id) ?? id).join(', ')} for ${
      draft.appliesTo
    }.`
  }
  return `Restart at most ${draft.maxRestarts} times per ${draft.windowMinutes} minutes (${
    draft.scope.level === 'fleet'
      ? 'fleet-wide'
      : names.get(draft.scope.deviceId) ?? draft.scope.deviceId
  }).`
}

export function SettingsView(): React.JSX.Element {
  const api = window.fleet as Partial<typeof window.fleet> | undefined

  const [policies, setPolicies] = useState<Policy[]>([])
  const [conflicts, setConflicts] = useState<PolicyConflict[]>([])
  const [devices, setDevices] = useState<PairedDevice[]>([])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  const [policyName, setPolicyName] = useState('')
  const [policyDescription, setPolicyDescription] = useState('')
  const [policyKind, setPolicyKind] = useState<PolicyKind>('reserve-resources')
  const [reserveDeviceId, setReserveDeviceId] = useState('')
  const [memoryReserveMb, setMemoryReserveMb] = useState('')
  const [cpuReserve, setCpuReserve] = useState('')
  const [filterMode, setFilterMode] = useState<'allow' | 'deny'>('deny')
  const [appliesTo, setAppliesTo] = useState<PolicyAppliesTo>('all')
  const [selectedDevices, setSelectedDevices] = useState<string[]>([])
  const [maxRestarts, setMaxRestarts] = useState('3')
  const [windowMinutes, setWindowMinutes] = useState('10')
  const [restartScopeLevel, setRestartScopeLevel] = useState<'fleet' | 'device'>('fleet')
  const [restartDeviceId, setRestartDeviceId] = useState('')
  const [policyMessage, setPolicyMessage] = useState<Message | null>(null)
  const [savingPolicy, setSavingPolicy] = useState(false)
  const [pendingPolicyId, setPendingPolicyId] = useState('')

  const [aiConfig, setAiConfig] = useState<AiConfigView | null>(null)
  const [aiEnabled, setAiEnabled] = useState(false)
  const [aiEndpoint, setAiEndpoint] = useState('http://127.0.0.1:11434')
  const [aiModel, setAiModel] = useState('')
  const [detectedModels, setDetectedModels] = useState<string[]>([])
  const [aiMessage, setAiMessage] = useState<Message | null>(null)
  const [aiBusy, setAiBusy] = useState('')

  const [nlText, setNlText] = useState('')
  const [nlBusy, setNlBusy] = useState(false)
  const [nlResult, setNlResult] = useState<PolicyTranslationResult | null>(null)
  const [nlMessage, setNlMessage] = useState<Message | null>(null)
  const [savingDraft, setSavingDraft] = useState(false)

  const [activity, setActivity] = useState<ActivityEntry[]>([])
  const [activityError, setActivityError] = useState('')

  const names = deviceNames(devices)

  async function refreshPolicies(): Promise<void> {
    if (!api?.getPoliciesOverview) {
      setError('Restart Fleet to load policies.')
      return
    }
    setLoading(true)
    try {
      const result = await api.getPoliciesOverview()
      if (!result.ok) {
        setError(result.error ?? 'Unable to load policies.')
        return
      }
      setError('')
      setPolicies(result.policies)
      setConflicts(result.conflicts)
    } catch (err) {
      setError(errorText(err, 'Unable to load policies.'))
    } finally {
      setLoading(false)
    }
  }

  async function refreshActivity(): Promise<void> {
    if (!api?.listActivity) return
    try {
      const result = await api.listActivity(100)
      if (result.ok) {
        setActivity(result.entries)
        setActivityError('')
      } else {
        setActivityError(result.error ?? 'Unable to load activity history.')
      }
    } catch (err) {
      setActivityError(errorText(err, 'Unable to load activity history.'))
    }
  }

  useEffect(() => {
    let cancelled = false
    if (!api) {
      setError('Restart Fleet to load settings.')
      return
    }
    async function load(): Promise<void> {
      try {
        if (typeof api!.getPairedDevices === 'function') {
          const paired = await api!.getPairedDevices()
          if (cancelled) return
          setDevices(paired)
          setReserveDeviceId((previous) => previous || paired[0]?.id || '')
          setRestartDeviceId((previous) => previous || paired[0]?.id || '')
        }
        if (typeof api!.getAiConfig === 'function') {
          const configResult = await api!.getAiConfig()
          if (!cancelled && configResult.ok && configResult.config) {
            setAiConfig(configResult.config)
            setAiEnabled(configResult.config.enabled)
            setAiEndpoint(configResult.config.endpoint || 'http://127.0.0.1:11434')
            setAiModel(configResult.config.model || '')
          }
        }
      } catch {
        // Shown by the individual refreshes.
      }
    }
    void load()
    void refreshPolicies()
    void refreshActivity()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api])

  function toggleSelectedDevice(deviceId: string, checked: boolean): void {
    setSelectedDevices((previous) =>
      checked ? [...new Set([...previous, deviceId])] : previous.filter((id) => id !== deviceId)
    )
  }

  function buildPolicyInput(): { input?: PolicyInput; error?: string } {
    const name = policyName.trim()
    if (!name) return { error: 'Enter a policy name.' }
    const description = policyDescription.trim()
    const base = {
      name,
      ...(description ? { description } : {}),
      enabled: true
    }
    if (policyKind === 'reserve-resources') {
      if (!reserveDeviceId) return { error: 'Select a device for the reservation policy.' }
      const memory = Number(memoryReserveMb)
      if (!memoryReserveMb.trim() || !Number.isInteger(memory) || memory <= 0) {
        return { error: 'Enter a positive whole number of megabytes to reserve.' }
      }
      let cpu: number | undefined
      if (cpuReserve.trim()) {
        cpu = Number(cpuReserve)
        if (!Number.isFinite(cpu) || cpu <= 0) {
          return { error: 'CPU reserve must be a positive number.' }
        }
      }
      const input: PolicyInput = {
        ...base,
        kind: 'reserve-resources',
        effect: 'constraint',
        scope: { level: 'device', deviceId: reserveDeviceId },
        memoryReserveMb: memory,
        ...(cpu !== undefined ? { cpuReserve: cpu } : {})
      }
      return { input }
    }
    if (policyKind === 'device-filter') {
      if (selectedDevices.length === 0) return { error: 'Select at least one device.' }
      const input: PolicyInput = {
        ...base,
        kind: 'device-filter',
        effect: 'constraint',
        scope: { level: 'fleet' },
        mode: filterMode,
        appliesTo,
        deviceIds: selectedDevices
      }
      return { input }
    }
    if (policyKind === 'prefer-device') {
      if (selectedDevices.length === 0) return { error: 'Select at least one preferred device.' }
      const input: PolicyInput = {
        ...base,
        kind: 'prefer-device',
        effect: 'preference',
        scope: { level: 'fleet' },
        appliesTo,
        deviceIds: selectedDevices
      }
      return { input }
    }
    const max = Number(maxRestarts)
    if (!maxRestarts.trim() || !Number.isInteger(max) || max < 0) {
      return { error: 'Max restarts must be a whole number of zero or more.' }
    }
    const window = Number(windowMinutes)
    if (!windowMinutes.trim() || !Number.isInteger(window) || window < 1) {
      return { error: 'Window minutes must be a positive whole number.' }
    }
    if (restartScopeLevel === 'device' && !restartDeviceId) {
      return { error: 'Select a device for the restart limit scope.' }
    }
    const input: PolicyInput = {
      ...base,
      kind: 'restart-limit',
      effect: 'constraint',
      scope:
        restartScopeLevel === 'fleet'
          ? { level: 'fleet' }
          : { level: 'device', deviceId: restartDeviceId },
      maxRestarts: max,
      windowMinutes: window
    }
    return { input }
  }

  async function handleCreatePolicy(event: FormEvent): Promise<void> {
    event.preventDefault()
    if (!api?.createPolicy || savingPolicy) return
    const built = buildPolicyInput()
    if (built.error || !built.input) {
      setPolicyMessage({ kind: 'error', text: built.error ?? 'Invalid policy.' })
      return
    }
    setSavingPolicy(true)
    setPolicyMessage(null)
    try {
      const result = await api.createPolicy({ input: built.input })
      if (!result.ok) {
        setPolicyMessage({ kind: 'error', text: result.error ?? 'Unable to create the policy.' })
        if (result.conflicts) setConflicts(result.conflicts)
        return
      }
      if (result.policies) setPolicies(result.policies)
      if (result.conflicts) setConflicts(result.conflicts)
      setPolicyMessage({ kind: 'success', text: `Policy “${built.input.name}” created.` })
      setPolicyName('')
      setPolicyDescription('')
      setMemoryReserveMb('')
      setCpuReserve('')
      setSelectedDevices([])
      void refreshPolicies()
      void refreshActivity()
    } catch (err) {
      setPolicyMessage({ kind: 'error', text: errorText(err, 'Unable to create the policy.') })
    } finally {
      setSavingPolicy(false)
    }
  }

  async function togglePolicy(policy: Policy, enabled: boolean): Promise<void> {
    if (!api?.updatePolicy || pendingPolicyId) return
    setPendingPolicyId(policy.id)
    setPolicyMessage(null)
    try {
      const result = await api.updatePolicy({ id: policy.id, enabled })
      if (!result.ok) {
        setPolicyMessage({ kind: 'error', text: result.error ?? 'Unable to update the policy.' })
        if (result.conflicts) setConflicts(result.conflicts)
        return
      }
      if (result.policies) setPolicies(result.policies)
      if (result.conflicts) setConflicts(result.conflicts)
      setPolicyMessage({
        kind: 'success',
        text: `Policy “${policy.name}” ${enabled ? 'enabled' : 'disabled'}.`
      })
      void refreshActivity()
    } catch (err) {
      setPolicyMessage({ kind: 'error', text: errorText(err, 'Unable to update the policy.') })
    } finally {
      setPendingPolicyId('')
    }
  }

  async function removePolicy(policy: Policy): Promise<void> {
    if (!api?.deletePolicy || pendingPolicyId) return
    const confirmed = window.confirm(`Delete policy “${policy.name}”?`)
    if (!confirmed) return
    setPendingPolicyId(policy.id)
    setPolicyMessage(null)
    try {
      const result = await api.deletePolicy(policy.id)
      if (!result.ok) {
        setPolicyMessage({ kind: 'error', text: result.error ?? 'Unable to delete the policy.' })
        return
      }
      if (result.policies) setPolicies(result.policies)
      if (result.conflicts) setConflicts(result.conflicts)
      setPolicyMessage({ kind: 'success', text: `Policy “${policy.name}” deleted.` })
      void refreshActivity()
    } catch (err) {
      setPolicyMessage({ kind: 'error', text: errorText(err, 'Unable to delete the policy.') })
    } finally {
      setPendingPolicyId('')
    }
  }

  async function saveAiSettings(): Promise<void> {
    if (!api?.saveAiConfig || aiBusy) return
    setAiBusy('save')
    setAiMessage(null)
    try {
      const result = await api.saveAiConfig({
        enabled: aiEnabled,
        endpoint: aiEndpoint.trim(),
        model: aiModel.trim()
      })
      if (!result.ok || !result.config) {
        setAiMessage({ kind: 'error', text: result.error ?? 'Unable to save AI settings.' })
        return
      }
      setAiConfig(result.config)
      setAiMessage({
        kind: 'success',
        text: result.config.enabled
          ? `Local AI enabled with model “${result.config.model}” at ${result.config.endpoint}.`
          : 'Local AI assistance is disabled.'
      })
      void refreshActivity()
    } catch (err) {
      setAiMessage({ kind: 'error', text: errorText(err, 'Unable to save AI settings.') })
    } finally {
      setAiBusy('')
    }
  }

  async function detectModels(): Promise<void> {
    if (!api?.listAiModels || aiBusy) return
    setAiBusy('models')
    setAiMessage(null)
    try {
      const endpoint = aiEndpoint.trim() || undefined
      const result = await api.listAiModels(endpoint)
      if (!result.ok) {
        setDetectedModels([])
        setAiMessage({ kind: 'error', text: result.error ?? 'Unable to list models.' })
        return
      }
      setDetectedModels(result.models)
      if (result.models.length > 0 && !result.models.includes(aiModel)) {
        setAiModel(result.models[0])
      }
      setAiMessage({
        kind: 'success',
        text:
          result.models.length > 0
            ? `Found ${result.models.length} model${result.models.length === 1 ? '' : 's'}: ${result.models.join(', ')}.`
            : 'The runtime is reachable, but no models are installed.'
      })
    } catch (err) {
      setAiMessage({ kind: 'error', text: errorText(err, 'Unable to list models.') })
    } finally {
      setAiBusy('')
    }
  }

  async function testAi(): Promise<void> {
    if (!api?.testAiConnection || aiBusy) return
    setAiBusy('test')
    setAiMessage(null)
    try {
      const result = await api.testAiConnection({
        endpoint: aiEndpoint.trim(),
        model: aiModel.trim()
      })
      if (!result.ok) {
        setAiMessage({
          kind: 'error',
          text: result.error ?? result.message ?? 'Connection test failed.'
        })
        return
      }
      setAiMessage({ kind: 'success', text: result.message })
    } catch (err) {
      setAiMessage({ kind: 'error', text: errorText(err, 'Connection test failed.') })
    } finally {
      setAiBusy('')
    }
  }

  async function translatePolicy(): Promise<void> {
    if (!api?.translatePolicy || nlBusy) return
    const text = nlText.trim()
    if (!text) {
      setNlMessage({ kind: 'error', text: 'Describe the policy you want in plain English.' })
      return
    }
    setNlBusy(true)
    setNlMessage(null)
    setNlResult(null)
    try {
      const result = await api.translatePolicy({ text })
      setNlResult(result)
      if (!result.ok) {
        setNlMessage({
          kind: 'error',
          text: result.error ?? 'Unable to translate the policy request.'
        })
      }
      void refreshActivity()
    } catch (err) {
      setNlMessage({ kind: 'error', text: errorText(err, 'Unable to translate the policy request.') })
    } finally {
      setNlBusy(false)
    }
  }

  async function saveDraftPolicy(): Promise<void> {
    if (!api?.createPolicy || !nlResult?.draft || savingDraft) return
    setSavingDraft(true)
    setNlMessage(null)
    try {
      const result = await api.createPolicy({ input: nlResult.draft })
      if (!result.ok) {
        setNlMessage({ kind: 'error', text: result.error ?? 'Unable to save the draft policy.' })
        if (result.conflicts) setConflicts(result.conflicts)
        return
      }
      if (result.policies) setPolicies(result.policies)
      if (result.conflicts) setConflicts(result.conflicts)
      setNlMessage({ kind: 'success', text: `Policy “${nlResult.draft.name}” created from the AI draft.` })
      setNlResult(null)
      setNlText('')
      void refreshPolicies()
      void refreshActivity()
    } catch (err) {
      setNlMessage({ kind: 'error', text: errorText(err, 'Unable to save the draft policy.') })
    } finally {
      setSavingDraft(false)
    }
  }

  return (
    <div className="containers-view settings-view">
      <header className="containers-head">
        <div className="eyebrow">Settings</div>
        <h1>Policies &amp; local AI</h1>
        <p>
          Policies define deterministic behavior for Fleet: mandatory constraints are enforced
          before preferences, conflicts are detected and explained, and all core features work
          without AI. Local AI assistance is optional and disabled by default; it can draft
          structured policies for review or recommend actions for ambiguous failures, but it never
          executes commands or accesses credentials.
        </p>
      </header>

      {error && (
        <p className="containers-error" role="alert">
          {error}
        </p>
      )}

      <div className="settings-grid">
        <div className="settings-column">
          <section className="containers-card">
            <div className="settings-card-head">
              <div>
                <div className="eyebrow">Local AI</div>
                <h2>Optional local model runtime</h2>
              </div>
              <span className={`settings-status ${aiConfig?.enabled ? 'on' : 'off'}`}>
                {aiConfig?.enabled ? 'Enabled' : 'Disabled'}
              </span>
            </div>
            <p className="settings-note">
              AI is disabled by default. Fleet speaks to an Ollama-compatible endpoint on your
              machine or another trusted device; diagnostics are redacted and minimized, and the
              model is used only when you explicitly request a translation or diagnosis. AI runs
              in recommendation-only mode.
            </p>

            <div className="containers-form">
              <label className="settings-check settings-check-primary">
                <input
                  type="checkbox"
                  aria-label="Enable local AI"
                  checked={aiEnabled}
                  onChange={(event) => setAiEnabled(event.target.checked)}
                  disabled={Boolean(aiBusy)}
                />
                <span>Enable local AI assistance</span>
              </label>

              <label className="containers-field">
                <span>Endpoint URL</span>
                <input
                  type="text"
                  aria-label="AI endpoint"
                  value={aiEndpoint}
                  onChange={(event) => setAiEndpoint(event.target.value)}
                  placeholder="http://127.0.0.1:11434"
                  spellCheck={false}
                  autoCapitalize="none"
                  autoCorrect="off"
                  disabled={Boolean(aiBusy)}
                />
                <small>Ollama-compatible runtime (for example Ollama at http://127.0.0.1:11434).</small>
              </label>

              <div className="settings-ai-model">
                <label className="containers-field">
                  <span>Model</span>
                  <input
                    type="text"
                    aria-label="AI model"
                    value={aiModel}
                    onChange={(event) => setAiModel(event.target.value)}
                    placeholder="qwen2.5:1.5b"
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                    disabled={Boolean(aiBusy)}
                  />
                </label>
                <button
                  className="containers-btn secondary small"
                  type="button"
                  onClick={() => void detectModels()}
                  disabled={Boolean(aiBusy)}
                >
                  {aiBusy === 'models' ? 'Detecting…' : 'Detect models'}
                </button>
              </div>

              {detectedModels.length > 0 && (
                <label className="containers-field">
                  <span>Detected models</span>
                  <select
                    aria-label="Detected models"
                    value={detectedModels.includes(aiModel) ? aiModel : ''}
                    onChange={(event) => {
                      if (event.target.value) setAiModel(event.target.value)
                    }}
                    disabled={Boolean(aiBusy)}
                  >
                    <option value="">Choose a detected model…</option>
                    {detectedModels.map((model) => (
                      <option key={model} value={model}>
                        {model}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              {aiMessage && (
                <p
                  className={aiMessage.kind === 'error' ? 'containers-error' : 'containers-success'}
                  role={aiMessage.kind === 'error' ? 'alert' : 'status'}
                >
                  {aiMessage.text}
                </p>
              )}

              <div className="settings-actions">
                <button
                  className="containers-btn secondary"
                  type="button"
                  onClick={() => void testAi()}
                  disabled={Boolean(aiBusy)}
                >
                  {aiBusy === 'test' ? 'Testing…' : 'Test connection'}
                </button>
                <button
                  className="containers-btn primary"
                  type="button"
                  onClick={() => void saveAiSettings()}
                  disabled={Boolean(aiBusy)}
                >
                  {aiBusy === 'save' ? 'Saving…' : 'Save AI settings'}
                </button>
              </div>
            </div>
          </section>

          <section className="containers-card">
            <div className="eyebrow">AI policy drafting</div>
            <h2>Describe a policy in plain English</h2>
            <p className="settings-note">
              Optional: the local model translates your request into a structured policy. Fleet
              validates the result and shows a draft for your approval; nothing is saved or
              enforced until you click “Save draft policy”.
            </p>
            <div className="containers-form">
              <label className="containers-field">
                <span>Plain-English request</span>
                <textarea
                  aria-label="Describe policy in plain English"
                  value={nlText}
                  onChange={(event) => setNlText(event.target.value)}
                  placeholder="Keep at least 256 MB of RAM free on fleet-worker"
                  rows={3}
                  spellCheck={false}
                  disabled={nlBusy}
                />
              </label>
              <button
                className="containers-btn primary"
                type="button"
                onClick={() => void translatePolicy()}
                disabled={nlBusy || !nlText.trim() || !aiConfig?.enabled || !aiConfig?.model}
              >
                {nlBusy ? 'Translating…' : 'Translate with AI'}
              </button>
              {!aiConfig?.enabled && (
                <p className="containers-muted">
                  Enable local AI assistance above to translate natural-language policies.
                </p>
              )}

              {nlMessage && (
                <p
                  className={
                    nlMessage.kind === 'error' ? 'containers-error' : 'containers-success'
                  }
                  role={nlMessage.kind === 'error' ? 'alert' : 'status'}
                >
                  {nlMessage.text}
                </p>
              )}

              {nlResult && nlResult.status === 'needs-clarification' && (
                <div className="settings-draft">
                  <b>The model needs clarification:</b>
                  <ul>
                    {(nlResult.questions ?? []).map((question, index) => (
                      <li key={index}>{question}</li>
                    ))}
                  </ul>
                  {nlResult.explanation && <p>{nlResult.explanation}</p>}
                </div>
              )}

              {nlResult && nlResult.status === 'ok' && nlResult.draft && (
                <div className="settings-draft">
                  <b>Draft policy (not saved yet)</b>
                  <p>
                    <span className="settings-badge">{nlResult.draft.kind}</span>{' '}
                    <span className="settings-badge">
                      {nlResult.draft.effect ?? 'constraint'}
                    </span>
                  </p>
                  <p>
                    <strong>{nlResult.draft.name}</strong> —{' '}
                    {summarizeDraft(nlResult.draft, names)}
                  </p>
                  {nlResult.explanation && <p className="settings-note">{nlResult.explanation}</p>}
                  {nlResult.validationMessage && (
                    <p className="containers-error" role="alert">
                      {nlResult.validationMessage}
                    </p>
                  )}
                  <button
                    className="containers-btn primary small"
                    type="button"
                    onClick={() => void saveDraftPolicy()}
                    disabled={savingDraft || Boolean(nlResult.validationMessage)}
                  >
                    {savingDraft ? 'Saving…' : 'Save draft policy'}
                  </button>
                </div>
              )}
            </div>
          </section>
        </div>

        <div className="settings-column">
          <section className="containers-card">
            <div className="settings-card-head">
              <div>
                <div className="eyebrow">Policies</div>
                <h2>Structured rules</h2>
              </div>
              <button
                className="containers-btn secondary small"
                type="button"
                onClick={() => void refreshPolicies()}
                disabled={loading}
              >
                {loading ? 'Refreshing…' : 'Refresh'}
              </button>
            </div>

            {conflicts.length > 0 && (
              <div className="settings-conflicts" role="alert">
                <b>Policy conflicts detected</b>
                <ul>
                  {conflicts.map((conflict, index) => (
                    <li key={index}>{conflict.message}</li>
                  ))}
                </ul>
                <p>Resolve conflicts before policies can be enforced.</p>
              </div>
            )}

            <form className="containers-form" onSubmit={(event) => void handleCreatePolicy(event)}>
              <div className="settings-row-2">
                <label className="containers-field">
                  <span>Policy name</span>
                  <input
                    type="text"
                    aria-label="Policy name"
                    value={policyName}
                    onChange={(event) => setPolicyName(event.target.value)}
                    placeholder="Keep worker memory free"
                    spellCheck={false}
                    disabled={savingPolicy}
                  />
                </label>
                <label className="containers-field">
                  <span>Policy type</span>
                  <select
                    aria-label="Policy type"
                    value={policyKind}
                    onChange={(event) => setPolicyKind(event.target.value as PolicyKind)}
                    disabled={savingPolicy}
                  >
                    {KINDS.map((kind) => (
                      <option key={kind.value} value={kind.value}>
                        {kind.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <label className="containers-field">
                <span>Description (optional)</span>
                <input
                  type="text"
                  aria-label="Policy description"
                  value={policyDescription}
                  onChange={(event) => setPolicyDescription(event.target.value)}
                  placeholder="Why this rule exists"
                  spellCheck={false}
                  disabled={savingPolicy}
                />
              </label>

              {policyKind === 'reserve-resources' && (
                <div className="settings-row-3">
                  <label className="containers-field">
                    <span>Device</span>
                    <select
                      aria-label="Policy device"
                      value={reserveDeviceId}
                      onChange={(event) => setReserveDeviceId(event.target.value)}
                      disabled={savingPolicy}
                    >
                      {devices.map((device) => (
                        <option key={device.id} value={device.id}>
                          {device.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="containers-field">
                    <span>Memory reserve MB</span>
                    <input
                      type="text"
                      aria-label="Memory reserve MB"
                      value={memoryReserveMb}
                      onChange={(event) => setMemoryReserveMb(event.target.value)}
                      placeholder="512"
                      inputMode="numeric"
                      disabled={savingPolicy}
                    />
                  </label>
                  <label className="containers-field">
                    <span>CPU reserve (optional)</span>
                    <input
                      type="text"
                      aria-label="CPU reserve"
                      value={cpuReserve}
                      onChange={(event) => setCpuReserve(event.target.value)}
                      placeholder="0.5"
                      inputMode="decimal"
                      disabled={savingPolicy}
                    />
                  </label>
                </div>
              )}

              {(policyKind === 'device-filter' || policyKind === 'prefer-device') && (
                <>
                  <div className="settings-row-2">
                    {policyKind === 'device-filter' && (
                      <label className="containers-field">
                        <span>Mode</span>
                        <select
                          aria-label="Device filter mode"
                          value={filterMode}
                          onChange={(event) =>
                            setFilterMode(event.target.value as 'allow' | 'deny')
                          }
                          disabled={savingPolicy}
                        >
                          <option value="deny">Deny selected devices</option>
                          <option value="allow">Allow only selected devices</option>
                        </select>
                      </label>
                    )}
                    <label className="containers-field">
                      <span>Applies to</span>
                      <select
                        aria-label="Policy applies to"
                        value={appliesTo}
                        onChange={(event) => setAppliesTo(event.target.value as PolicyAppliesTo)}
                        disabled={savingPolicy}
                      >
                        {APPLIES_OPTIONS.map((option) => (
                          <option key={option} value={option}>
                            {option}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <div className="settings-device-list">
                    {devices.map((device) => (
                      <label key={device.id} className="settings-check">
                        <input
                          type="checkbox"
                          aria-label={`Select device ${device.name}`}
                          checked={selectedDevices.includes(device.id)}
                          onChange={(event) => toggleSelectedDevice(device.id, event.target.checked)}
                          disabled={savingPolicy}
                        />
                        <span>
                          {device.name} <small>{device.address}</small>
                        </span>
                      </label>
                    ))}
                  </div>
                </>
              )}

              {policyKind === 'restart-limit' && (
                <div className="settings-row-3">
                  <label className="containers-field">
                    <span>Max restarts</span>
                    <input
                      type="text"
                      aria-label="Max restarts"
                      value={maxRestarts}
                      onChange={(event) => setMaxRestarts(event.target.value)}
                      placeholder="2"
                      inputMode="numeric"
                      disabled={savingPolicy}
                    />
                  </label>
                  <label className="containers-field">
                    <span>Window minutes</span>
                    <input
                      type="text"
                      aria-label="Window minutes"
                      value={windowMinutes}
                      onChange={(event) => setWindowMinutes(event.target.value)}
                      placeholder="5"
                      inputMode="numeric"
                      disabled={savingPolicy}
                    />
                  </label>
                  <label className="containers-field">
                    <span>Scope</span>
                    <select
                      aria-label="Policy scope"
                      value={restartScopeLevel}
                      onChange={(event) =>
                        setRestartScopeLevel(event.target.value as 'fleet' | 'device')
                      }
                      disabled={savingPolicy}
                    >
                      <option value="fleet">Whole fleet</option>
                      <option value="device">Specific device</option>
                    </select>
                  </label>
                  {restartScopeLevel === 'device' && (
                    <label className="containers-field">
                      <span>Device</span>
                      <select
                        aria-label="Restart limit device"
                        value={restartDeviceId}
                        onChange={(event) => setRestartDeviceId(event.target.value)}
                        disabled={savingPolicy}
                      >
                        {devices.map((device) => (
                          <option key={device.id} value={device.id}>
                            {device.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                </div>
              )}

              {policyMessage && (
                <p
                  className={
                    policyMessage.kind === 'error' ? 'containers-error' : 'containers-success'
                  }
                  role={policyMessage.kind === 'error' ? 'alert' : 'status'}
                >
                  {policyMessage.text}
                </p>
              )}

              <button
                className="containers-btn primary"
                type="submit"
                disabled={savingPolicy || !policyName.trim()}
              >
                {savingPolicy ? 'Saving policy…' : 'Create policy'}
              </button>
            </form>
          </section>

          <section className="containers-card">
            <div className="eyebrow">Active rules</div>
            <h2>Policies ({policies.length})</h2>
            {policies.length === 0 ? (
              <p className="containers-muted">No policies defined yet.</p>
            ) : (
              <div className="settings-policy-list">
                {policies.map((policy) => {
                  const busy = pendingPolicyId === policy.id
                  return (
                    <article className={`settings-policy-row${policy.enabled ? '' : ' disabled'}`} key={policy.id}>
                      <div className="settings-policy-info">
                        <b>
                          {policy.name}
                          <span className="settings-badge">{policy.kind}</span>
                          <span className={`settings-badge ${policy.effect}`}>{policy.effect}</span>
                        </b>
                        <small>{summarizePolicy(policy, names)}</small>
                        {policy.description && <small>{policy.description}</small>}
                      </div>
                      <div className="settings-policy-actions">
                        <label className="settings-check settings-check-small">
                          <input
                            type="checkbox"
                            aria-label={`Enable policy ${policy.name}`}
                            checked={policy.enabled}
                            onChange={(event) => void togglePolicy(policy, event.target.checked)}
                            disabled={busy}
                          />
                          <span>{policy.enabled ? 'Enabled' : 'Disabled'}</span>
                        </label>
                        <button
                          className="containers-btn secondary small"
                          type="button"
                          onClick={() => void removePolicy(policy)}
                          disabled={busy}
                        >
                          Delete
                        </button>
                      </div>
                    </article>
                  )
                })}
              </div>
            )}
          </section>
        </div>
      </div>

      <section className="containers-card settings-activity-card">
        <div className="settings-card-head">
          <div>
            <div className="eyebrow">Audit trail</div>
            <h2>Activity history</h2>
          </div>
          <button
            className="containers-btn secondary small"
            type="button"
            onClick={() => void refreshActivity()}
          >
            Refresh activity
          </button>
        </div>
        <p className="settings-note">
          Records policy changes, policy-blocked deployments and AI suggestions/recommendations.
          AI recommendations are always recommendation-only and never executed automatically.
        </p>
        {activityError && (
          <p className="containers-error" role="alert">
            {activityError}
          </p>
        )}
        {activity.length === 0 ? (
          <p className="containers-muted">No activity recorded yet.</p>
        ) : (
          <div className="activity-list">
            {activity.map((entry) => (
              <article className={`activity-entry ${entry.level}`} key={entry.id}>
                <div className="activity-head">
                  <span className={`settings-badge ${entry.category}`}>{entry.category}</span>
                  <b>{entry.title}</b>
                  <time>{new Date(entry.at).toLocaleString()}</time>
                </div>
                {entry.detail && <p>{entry.detail}</p>}
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
