import { app } from 'electron'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import type {
  CreatePolicyRequest,
  DeviceFilterPolicy,
  PairedDevice,
  PoliciesOverviewResult,
  Policy,
  PolicyAppliesTo,
  PolicyConflict,
  PolicyInput,
  PolicyKind,
  PolicyOperationResult,
  PolicyScope,
  PreferDevicePolicy,
  ReserveResourcesPolicy,
  RestartLimitPolicy,
  UpdatePolicyRequest
} from '../shared/types'
import { logActivity } from './activity'
import { listPairedDevices } from './paired-devices'

const POLICY_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}$/
const POLICY_TARGETS: Array<'workloads' | 'databases' | 'storage'> = [
  'workloads',
  'databases',
  'storage'
]
const APPLIES_TO_VALUES: PolicyAppliesTo[] = ['all', 'workloads', 'databases', 'storage']
const DEFAULT_RESTART_LIMIT = { maxRestarts: 3, windowMinutes: 10 }
const DEFAULT_PREFERENCE_BONUS = 0.25
const POLICY_DESCRIPTION_MAX = 500

const EFFECT_BY_KIND: Record<PolicyKind, 'constraint' | 'preference'> = {
  'reserve-resources': 'constraint',
  'device-filter': 'constraint',
  'prefer-device': 'preference',
  'restart-limit': 'constraint'
}

interface PolicyStore {
  version: 1
  policies: Policy[]
}

function nowIso(): string {
  return new Date().toISOString()
}

function storePath(): string {
  return join(app.getPath('userData'), 'policies.json')
}

async function readStore(): Promise<PolicyStore> {
  try {
    const raw = await fs.readFile(storePath(), 'utf8')
    const parsed = JSON.parse(raw) as Partial<PolicyStore>
    if (parsed && Array.isArray(parsed.policies)) {
      return { version: 1, policies: parsed.policies }
    }
  } catch {
    // Missing or invalid store: start with no policies.
  }
  return { version: 1, policies: [] }
}

async function writeStore(store: PolicyStore): Promise<void> {
  const path = storePath()
  await fs.mkdir(dirname(path), { recursive: true })
  const tempPath = `${path}.${process.pid}.tmp`
  await fs.writeFile(tempPath, JSON.stringify(store, null, 2), { mode: 0o600 })
  await fs.rename(tempPath, path)
  try {
    await fs.chmod(path, 0o600)
  } catch {
    // Best effort on platforms that do not support chmod.
  }
}

let storeQueue: Promise<void> = Promise.resolve()

function withStoreLock<T>(operation: () => Promise<T>): Promise<T> {
  const run = storeQueue.then(operation, operation)
  storeQueue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function policyAppliesToTarget(
  appliesTo: PolicyAppliesTo | undefined,
  target: 'workloads' | 'databases' | 'storage'
): boolean {
  return !appliesTo || appliesTo === 'all' || appliesTo === target
}

function deviceNameMap(devices: PairedDevice[]): Map<string, string> {
  return new Map(devices.map((device) => [device.id, device.name]))
}

// Validation ---------------------------------------------------------------

export function normalizePolicyInput(
  raw: unknown,
  devices: PairedDevice[]
): { input?: PolicyInput; error?: string } {
  if (!isRecord(raw)) return { error: 'Invalid policy definition.' }
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  if (!name) return { error: 'Enter a policy name.' }
  if (!POLICY_NAME_PATTERN.test(name)) {
    return {
      error:
        'Policy names must start with a letter or digit and may contain letters, digits, spaces, periods, underscores and hyphens (80 characters max).'
    }
  }
  let description: string | undefined
  if (raw.description !== undefined && raw.description !== null) {
    if (typeof raw.description !== 'string') {
      return { error: 'Policy description must be text.' }
    }
    const trimmed = raw.description.trim()
    if (trimmed.includes('\0')) return { error: 'Policy description contains an invalid character.' }
    if (trimmed.length > POLICY_DESCRIPTION_MAX) {
      return { error: `Policy descriptions must be ${POLICY_DESCRIPTION_MAX} characters or fewer.` }
    }
    if (trimmed) description = trimmed
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    return { error: 'Policy enabled must be true or false.' }
  }
  const enabled = raw.enabled === undefined ? true : raw.enabled

  const deviceIds = new Set(devices.map((device) => device.id))
  const kind = typeof raw.kind === 'string' ? raw.kind : ''
  if (!(kind in EFFECT_BY_KIND)) {
    return { error: 'Unsupported policy type.' }
  }

  const meta = {
    name,
    ...(description ? { description } : {}),
    enabled
  }

  if (kind === 'reserve-resources') {
    const scopeRaw = isRecord(raw.scope) ? raw.scope : {}
    if (scopeRaw.level !== 'device' || typeof scopeRaw.deviceId !== 'string') {
      return { error: 'Resource reservation policies must target a specific device.' }
    }
    const deviceId = scopeRaw.deviceId.trim()
    if (!deviceId || !deviceIds.has(deviceId)) {
      return { error: 'Select a paired device for the reservation policy.' }
    }
    const memoryReserveMb = raw.memoryReserveMb
    if (
      typeof memoryReserveMb !== 'number' ||
      !Number.isInteger(memoryReserveMb) ||
      memoryReserveMb < 1 ||
      memoryReserveMb > 1_048_576
    ) {
      return { error: 'Memory reserve must be a whole number of megabytes greater than 0.' }
    }
    let cpuReserve: number | undefined
    if (raw.cpuReserve !== undefined) {
      if (
        typeof raw.cpuReserve !== 'number' ||
        !Number.isFinite(raw.cpuReserve) ||
        raw.cpuReserve <= 0 ||
        raw.cpuReserve > 1024
      ) {
        return { error: 'CPU reserve must be a number greater than 0 and at most 1024.' }
      }
      cpuReserve = raw.cpuReserve
    }
    const input: Omit<ReserveResourcesPolicy, 'id' | 'createdAt' | 'updatedAt'> = {
      ...meta,
      kind: 'reserve-resources',
      effect: 'constraint',
      scope: { level: 'device', deviceId },
      memoryReserveMb
    }
    if (cpuReserve !== undefined) input.cpuReserve = cpuReserve
    return { input }
  }

  if (kind === 'device-filter') {
    const mode = raw.mode
    if (mode !== 'allow' && mode !== 'deny') {
      return { error: 'Device filter mode must be allow or deny.' }
    }
    const appliesToRaw = raw.appliesTo === undefined ? 'all' : raw.appliesTo
    if (typeof appliesToRaw !== 'string' || !APPLIES_TO_VALUES.includes(appliesToRaw as PolicyAppliesTo)) {
      return { error: 'Select a supported policy target (all, workloads, databases or storage).' }
    }
    const appliesTo = appliesToRaw as PolicyAppliesTo
    const rawIds = Array.isArray(raw.deviceIds) ? raw.deviceIds : []
    const selectedIds: string[] = []
    for (const value of rawIds) {
      const id = typeof value === 'string' ? value.trim() : ''
      if (!id) continue
      if (!deviceIds.has(id)) return { error: `Device “${id}” is not paired.` }
      if (!selectedIds.includes(id)) selectedIds.push(id)
    }
    if (selectedIds.length === 0) {
      return { error: 'Select at least one device for the device filter policy.' }
    }
    const input: Omit<DeviceFilterPolicy, 'id' | 'createdAt' | 'updatedAt'> = {
      ...meta,
      kind: 'device-filter',
      effect: 'constraint',
      scope: { level: 'fleet' },
      mode,
      appliesTo,
      deviceIds: selectedIds
    }
    return { input }
  }

  if (kind === 'prefer-device') {
    const appliesToRaw = raw.appliesTo === undefined ? 'all' : raw.appliesTo
    if (typeof appliesToRaw !== 'string' || !APPLIES_TO_VALUES.includes(appliesToRaw as PolicyAppliesTo)) {
      return { error: 'Select a supported policy target (all, workloads, databases or storage).' }
    }
    const appliesTo = appliesToRaw as PolicyAppliesTo
    const rawIds = Array.isArray(raw.deviceIds) ? raw.deviceIds : []
    const selectedIds: string[] = []
    for (const value of rawIds) {
      const id = typeof value === 'string' ? value.trim() : ''
      if (!id) continue
      if (!deviceIds.has(id)) return { error: `Device “${id}” is not paired.` }
      if (!selectedIds.includes(id)) selectedIds.push(id)
    }
    if (selectedIds.length === 0) {
      return { error: 'Select at least one preferred device.' }
    }
    let bonus = DEFAULT_PREFERENCE_BONUS
    if (raw.bonus !== undefined) {
      if (
        typeof raw.bonus !== 'number' ||
        !Number.isFinite(raw.bonus) ||
        raw.bonus <= 0 ||
        raw.bonus > 2
      ) {
        return { error: 'Preference bonus must be greater than 0 and at most 2.' }
      }
      bonus = raw.bonus
    }
    const input: Omit<PreferDevicePolicy, 'id' | 'createdAt' | 'updatedAt'> = {
      ...meta,
      kind: 'prefer-device',
      effect: 'preference',
      scope: { level: 'fleet' },
      appliesTo,
      deviceIds: selectedIds,
      bonus
    }
    return { input }
  }

  // restart-limit
  const scopeRaw = isRecord(raw.scope) ? raw.scope : { level: 'fleet' }
  let scope: PolicyScope = { level: 'fleet' }
  if (scopeRaw.level === 'device') {
    const deviceId = typeof scopeRaw.deviceId === 'string' ? scopeRaw.deviceId.trim() : ''
    if (!deviceId || !deviceIds.has(deviceId)) {
      return { error: 'Select a paired device for the restart limit scope.' }
    }
    scope = { level: 'device', deviceId }
  } else if (scopeRaw.level !== 'fleet') {
    return { error: 'Restart limit scope must be fleet or device.' }
  }
  const maxRestarts = raw.maxRestarts
  if (
    typeof maxRestarts !== 'number' ||
    !Number.isInteger(maxRestarts) ||
    maxRestarts < 0 ||
    maxRestarts > 100
  ) {
    return { error: 'Max restarts must be a whole number between 0 and 100.' }
  }
  const windowMinutes = raw.windowMinutes
  if (
    typeof windowMinutes !== 'number' ||
    !Number.isInteger(windowMinutes) ||
    windowMinutes < 1 ||
    windowMinutes > 1440
  ) {
    return { error: 'Restart window must be a whole number of minutes between 1 and 1440.' }
  }
  const input: Omit<RestartLimitPolicy, 'id' | 'createdAt' | 'updatedAt'> = {
    ...meta,
    kind: 'restart-limit',
    effect: 'constraint',
    scope,
    maxRestarts,
    windowMinutes
  }
  return { input }
}

export function summarizePolicy(policy: Policy | PolicyInput): string {
  if (policy.kind === 'reserve-resources') {
    return `Reserve ${policy.memoryReserveMb} MB memory${
      policy.cpuReserve ? ` and ${policy.cpuReserve} CPU` : ''
    } on device ${policy.scope.deviceId}.`
  }
  if (policy.kind === 'device-filter') {
    return `${policy.mode === 'allow' ? 'Allow only' : 'Deny'} ${policy.deviceIds.length} device${
      policy.deviceIds.length === 1 ? '' : 's'
    } for ${policy.appliesTo}.`
  }
  if (policy.kind === 'prefer-device') {
    return `Prefer ${policy.deviceIds.length} device${
      policy.deviceIds.length === 1 ? '' : 's'
    } for ${policy.appliesTo} (bonus ${policy.bonus ?? DEFAULT_PREFERENCE_BONUS}).`
  }
  return `Restart at most ${policy.maxRestarts} time${
    policy.maxRestarts === 1 ? '' : 's'
  } per ${policy.windowMinutes} minute${policy.windowMinutes === 1 ? '' : 's'} (${
    policy.scope.level === 'fleet' ? 'fleet' : `device ${policy.scope.deviceId}`
  }).`
}

// Conflict detection -------------------------------------------------------

export function findPolicyConflicts(
  policies: Policy[],
  devices: PairedDevice[]
): PolicyConflict[] {
  const enabled = policies.filter((policy) => policy.enabled)
  const names = deviceNameMap(devices)
  const conflicts: PolicyConflict[] = []
  const seen = new Set<string>()

  const push = (policyIds: string[], message: string, appliesTo?: PolicyAppliesTo): void => {
    const key = `${appliesTo ?? 'all'}:${message}`
    if (seen.has(key)) return
    seen.add(key)
    const conflict: PolicyConflict = { policyIds: [...new Set(policyIds)], message }
    if (appliesTo) conflict.appliesTo = appliesTo
    conflicts.push(conflict)
  }

  for (const target of POLICY_TARGETS) {
    const filters = enabled.filter(
      (policy): policy is DeviceFilterPolicy =>
        policy.kind === 'device-filter' &&
        policyAppliesToTarget(policy.appliesTo, target)
    )
    const allowPolicies = filters.filter((policy) => policy.mode === 'allow')
    const denyPolicies = filters.filter((policy) => policy.mode === 'deny')

    const deniedBy = new Map<string, DeviceFilterPolicy[]>()
    for (const policy of denyPolicies) {
      for (const deviceId of policy.deviceIds) {
        const list = deniedBy.get(deviceId) ?? []
        list.push(policy)
        deniedBy.set(deviceId, list)
      }
    }

    for (const allowPolicy of allowPolicies) {
      for (const deviceId of allowPolicy.deviceIds) {
        const denyList = deniedBy.get(deviceId)
        if (!denyList) continue
        for (const denyPolicy of denyList) {
          push(
            [allowPolicy.id, denyPolicy.id],
            `Device “${names.get(deviceId) ?? deviceId}” is allowed by policy “${
              allowPolicy.name
            }” but denied by policy “${denyPolicy.name}” for ${target}.`,
            target
          )
        }
      }
    }

    if (allowPolicies.length > 0 || denyPolicies.length > 0) {
      let eligible = devices.map((device) => device.id)
      for (const policy of allowPolicies) {
        eligible = eligible.filter((id) => policy.deviceIds.includes(id))
      }
      eligible = eligible.filter((id) => !deniedBy.has(id))
      if (eligible.length === 0) {
        const ids = [...allowPolicies.map((p) => p.id), ...denyPolicies.map((p) => p.id)]
        push(ids, `Enabled device policies leave no device eligible for ${target}.`, target)
      }
    }
  }

  const reservesByDevice = new Map<
    string,
    { memoryMb: number; cpus: number; policyIds: string[] }
  >()
  for (const policy of enabled) {
    if (policy.kind !== 'reserve-resources') continue
    const entry = reservesByDevice.get(policy.scope.deviceId) ?? {
      memoryMb: 0,
      cpus: 0,
      policyIds: []
    }
    entry.memoryMb += policy.memoryReserveMb
    entry.cpus += policy.cpuReserve ?? 0
    entry.policyIds.push(policy.id)
    reservesByDevice.set(policy.scope.deviceId, entry)
  }
  for (const [deviceId, reserve] of reservesByDevice) {
    const device = devices.find((item) => item.id === deviceId)
    if (!device) continue
    const totalMemoryMb =
      typeof device.totalMemGb === 'number' && device.totalMemGb > 0
        ? Math.round(device.totalMemGb * 1024)
        : undefined
    if (totalMemoryMb !== undefined && reserve.memoryMb > totalMemoryMb) {
      push(
        reserve.policyIds,
        `Reserve policies reserve ${reserve.memoryMb} MB of memory on “${device.name}”, but the device only reports ${totalMemoryMb} MB.`
      )
    }
    if (typeof device.cores === 'number' && reserve.cpus > device.cores) {
      push(
        reserve.policyIds,
        `Reserve policies reserve ${reserve.cpus} CPUs on “${device.name}”, but the device only has ${device.cores}.`
      )
    }
  }

  return conflicts
}

function newConflictMessages(before: PolicyConflict[], after: PolicyConflict[]): PolicyConflict[] {
  const existing = new Set(before.map((conflict) => `${conflict.appliesTo ?? 'all'}:${conflict.message}`))
  return after.filter(
    (conflict) => !existing.has(`${conflict.appliesTo ?? 'all'}:${conflict.message}`)
  )
}

function sortedPolicies(policies: Policy[]): Policy[] {
  return [...policies].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

// Store API ----------------------------------------------------------------

export async function getPoliciesOverview(): Promise<PoliciesOverviewResult> {
  try {
    const [store, devices] = await Promise.all([
      withStoreLock(async () => readStore()),
      listPairedDevices()
    ])
    const policies = sortedPolicies(store.policies)
    return { ok: true, policies, conflicts: findPolicyConflicts(policies, devices) }
  } catch (error) {
    return {
      ok: false,
      policies: [],
      conflicts: [],
      error: error instanceof Error ? error.message : 'Unable to load policies.'
    }
  }
}

export function createPolicy(request: CreatePolicyRequest): Promise<PolicyOperationResult> {
  return withStoreLock(async () => {
    const devices = await listPairedDevices()
    const normalized = normalizePolicyInput(request?.input, devices)
    if (normalized.error || !normalized.input) {
      return { ok: false, error: normalized.error ?? 'Invalid policy.' }
    }
    const store = await readStore()
    const before = findPolicyConflicts(store.policies, devices)
    const now = nowIso()
    const policy = {
      ...normalized.input,
      id: randomUUID(),
      createdAt: now,
      updatedAt: now
    } as Policy
    const nextPolicies = [...store.policies, policy]
    const after = findPolicyConflicts(nextPolicies, devices)
    const introduced = newConflictMessages(before, after)
    if (policy.enabled && introduced.length > 0) {
      return {
        ok: false,
        error: `Policy conflict: ${introduced.map((conflict) => conflict.message).join(' ')}`,
        conflicts: after
      }
    }
    store.policies = nextPolicies
    await writeStore(store)
    await logActivity({
      category: 'policy',
      title: `Policy “${policy.name}” created`,
      detail: summarizePolicy(policy),
      related: { policyId: policy.id, kind: policy.kind }
    })
    return { ok: true, policy, policies: sortedPolicies(nextPolicies), conflicts: after }
  })
}

export function updatePolicy(request: UpdatePolicyRequest): Promise<PolicyOperationResult> {
  return withStoreLock(async () => {
    const id = request?.id?.trim() ?? ''
    if (!id) return { ok: false, error: 'Select a policy.' }
    const devices = await listPairedDevices()
    const store = await readStore()
    const index = store.policies.findIndex((policy) => policy.id === id)
    if (index === -1) return { ok: false, error: 'The policy was not found.' }
    const existing = store.policies[index]
    let base: Policy = existing
    if (request.input !== undefined) {
      const normalized = normalizePolicyInput(request.input, devices)
      if (normalized.error || !normalized.input) {
        return { ok: false, error: normalized.error ?? 'Invalid policy.' }
      }
      base = {
        ...normalized.input,
        id: existing.id,
        createdAt: existing.createdAt,
        updatedAt: existing.updatedAt
      } as Policy
    }
    if (request.enabled !== undefined) {
      if (typeof request.enabled !== 'boolean') {
        return { ok: false, error: 'Policy enabled must be true or false.' }
      }
      base = { ...base, enabled: request.enabled } as Policy
    }
    base = { ...base, updatedAt: nowIso() } as Policy
    const before = findPolicyConflicts(store.policies, devices)
    const nextPolicies = store.policies.map((policy, candidateIndex) =>
      candidateIndex === index ? base : policy
    )
    const after = findPolicyConflicts(nextPolicies, devices)
    const introduced = newConflictMessages(before, after)
    if (base.enabled && introduced.length > 0) {
      return {
        ok: false,
        error: `Policy conflict: ${introduced.map((conflict) => conflict.message).join(' ')}`,
        conflicts: after
      }
    }
    store.policies = nextPolicies
    await writeStore(store)
    await logActivity({
      category: 'policy',
      title: `Policy “${base.name}” updated`,
      detail: `${base.enabled ? 'Enabled' : 'Disabled'} · ${summarizePolicy(base)}`,
      related: { policyId: base.id, kind: base.kind }
    })
    return { ok: true, policy: base, policies: sortedPolicies(nextPolicies), conflicts: after }
  })
}

export function deletePolicy(id: string): Promise<PolicyOperationResult> {
  return withStoreLock(async () => {
    const policyId = typeof id === 'string' ? id.trim() : ''
    if (!policyId) return { ok: false, error: 'Select a policy.' }
    const devices = await listPairedDevices()
    const store = await readStore()
    const existing = store.policies.find((policy) => policy.id === policyId)
    if (!existing) return { ok: false, error: 'The policy was not found.' }
    store.policies = store.policies.filter((policy) => policy.id !== policyId)
    await writeStore(store)
    await logActivity({
      category: 'policy',
      title: `Policy “${existing.name}” deleted`,
      detail: summarizePolicy(existing),
      related: { policyId: existing.id, kind: existing.kind }
    })
    return {
      ok: true,
      policies: sortedPolicies(store.policies),
      conflicts: findPolicyConflicts(store.policies, devices)
    }
  })
}

// Runtime evaluation -------------------------------------------------------

export interface DevicePolicyEvaluation {
  allowed: boolean
  prohibitionReasons: string[]
  reservedCpus: number
  reservedMemoryMb: number
  reserveNotes: string[]
  preferenceBonus: number
  preferenceNotes: string[]
}

export async function getPolicyConflicts(
  appliesTo?: 'workloads' | 'databases' | 'storage'
): Promise<PolicyConflict[]> {
  const overview = await getPoliciesOverview()
  if (!appliesTo) return overview.conflicts
  return overview.conflicts.filter(
    (conflict) =>
      conflict.appliesTo === undefined ||
      conflict.appliesTo === 'all' ||
      conflict.appliesTo === appliesTo
  )
}

export async function evaluateDevicePolicies(input: {
  deviceId: string
  appliesTo: 'workloads' | 'databases' | 'storage'
}): Promise<DevicePolicyEvaluation> {
  const store = await withStoreLock(async () => readStore())
  const enabled = store.policies.filter((policy) => policy.enabled)
  const result: DevicePolicyEvaluation = {
    allowed: true,
    prohibitionReasons: [],
    reservedCpus: 0,
    reservedMemoryMb: 0,
    reserveNotes: [],
    preferenceBonus: 0,
    preferenceNotes: []
  }

  for (const policy of enabled) {
    if (policy.kind === 'reserve-resources' && policy.scope.deviceId === input.deviceId) {
      result.reservedMemoryMb += policy.memoryReserveMb
      result.reservedCpus += policy.cpuReserve ?? 0
      result.reserveNotes.push(
        `Policy “${policy.name}” reserves ${policy.memoryReserveMb} MB memory${
          policy.cpuReserve ? ` and ${policy.cpuReserve} CPU` : ''
        }.`
      )
      continue
    }
    if (
      policy.kind === 'device-filter' &&
      policyAppliesToTarget(policy.appliesTo, input.appliesTo)
    ) {
      if (policy.mode === 'deny' && policy.deviceIds.includes(input.deviceId)) {
        result.allowed = false
        result.prohibitionReasons.push(`Denied by policy “${policy.name}”.`)
      } else if (policy.mode === 'allow' && !policy.deviceIds.includes(input.deviceId)) {
        result.allowed = false
        result.prohibitionReasons.push(`Not in the allow list of policy “${policy.name}”.`)
      }
      continue
    }
    if (
      policy.kind === 'prefer-device' &&
      policyAppliesToTarget(policy.appliesTo, input.appliesTo) &&
      policy.deviceIds.includes(input.deviceId)
    ) {
      const bonus = policy.bonus ?? DEFAULT_PREFERENCE_BONUS
      result.preferenceBonus += bonus
      result.preferenceNotes.push(`Preferred by policy “${policy.name}” (+${bonus}).`)
    }
  }

  return result
}

export async function getEffectiveRestartLimit(deviceId: string): Promise<{
  maxRestarts: number
  windowMinutes: number
  policyNames: string[]
}> {
  const store = await withStoreLock(async () => readStore())
  const applicable = store.policies.filter(
    (policy): policy is RestartLimitPolicy =>
      policy.enabled &&
      policy.kind === 'restart-limit' &&
      (policy.scope.level === 'fleet' ||
        (policy.scope.level === 'device' && policy.scope.deviceId === deviceId))
  )
  if (applicable.length === 0) {
    return { ...DEFAULT_RESTART_LIMIT, policyNames: [] }
  }
  return {
    maxRestarts: Math.min(...applicable.map((policy) => policy.maxRestarts)),
    windowMinutes: Math.max(...applicable.map((policy) => policy.windowMinutes)),
    policyNames: applicable.map((policy) => policy.name)
  }
}

export async function checkResourcePolicies(input: {
  deviceId: string
  appliesTo: 'databases' | 'storage'
  cpus?: number
  memoryMb?: number
  cores?: number
  totalMemoryMb?: number
}): Promise<{ ok: boolean; error?: string; notes?: string[] }> {
  const conflicts = await getPolicyConflicts(input.appliesTo)
  if (conflicts.length > 0) {
    return {
      ok: false,
      error: `Policy conflict: ${conflicts.map((conflict) => conflict.message).join(' ')}`
    }
  }
  const evaluation = await evaluateDevicePolicies({
    deviceId: input.deviceId,
    appliesTo: input.appliesTo
  })
  if (!evaluation.allowed) {
    return {
      ok: false,
      error: `The selected device is prohibited by policy: ${evaluation.prohibitionReasons.join(
        ' '
      )}`
    }
  }
  if (input.memoryMb !== undefined && input.totalMemoryMb !== undefined) {
    const available = input.totalMemoryMb - evaluation.reservedMemoryMb
    if (input.memoryMb > available) {
      return {
        ok: false,
        error: `The request needs ${input.memoryMb} MB of memory, but policies reserve ${evaluation.reservedMemoryMb} MB, leaving ${Math.max(
          available,
          0
        )} MB on this device.`
      }
    }
  }
  if (input.cpus !== undefined && input.cores !== undefined) {
    const availableCpus = input.cores - evaluation.reservedCpus
    if (input.cpus > availableCpus + 1e-9) {
      return {
        ok: false,
        error: `The request needs ${input.cpus} CPU, but policies reserve ${evaluation.reservedCpus} CPU, leaving ${Math.max(
          availableCpus,
          0
        )} CPU on this device.`
      }
    }
  }
  return {
    ok: true,
    notes: [...evaluation.reserveNotes, ...evaluation.preferenceNotes]
  }
}
