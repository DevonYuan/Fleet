import net from 'node:net'
import type {
  OverlayNetworkCreateRequest,
  OverlayNetworkCreateResult,
  OverlayNetworkInfo,
  OverlayNetworkListResult,
  OverlayNetworkRemoveRequest,
  OverlayNetworkRemoveResult,
  SwarmInfo,
  SwarmInitRequest,
  SwarmInitResult,
  SwarmJoinRequest,
  SwarmJoinResult,
  SwarmJoinRole,
  SwarmJoinTokenResult,
  SwarmLeaveRequest,
  SwarmLeaveResult,
  SwarmNodeInfo,
  SwarmNodeRemoveRequest,
  SwarmNodeRemoveResult,
  SwarmRole,
  SshExecResult
} from '../shared/types'
import { execOnDevice, getDeviceStatus } from './device-connections'
import { getPairedDeviceById, listPairedDevices } from './paired-devices'
import { joinCommand } from './shell'

const SWARM_INFO_TIMEOUT_MS = 15_000
const SWARM_MUTATION_TIMEOUT_MS = 60_000
const NETWORK_TIMEOUT_MS = 20_000

const SWARM_TOKEN_PATTERN = /^SWMTKN-[A-Za-z0-9_-]{16,500}$/
const NETWORK_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const NETWORK_ID_PATTERN = /^[A-Za-z0-9]{12,64}$/
const NODE_ID_PATTERN = /^[A-Za-z0-9]{12,64}$/
const HOST_PATTERN =
  /^(?=.{1,253}$)([A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/
const RESERVED_NETWORK_NAMES = new Set(['ingress', 'bridge', 'host', 'none'])

interface RawSwarmInfo {
  NodeID?: string
  NodeAddr?: string
  LocalNodeState?: string
  ControlAvailable?: boolean
  Error?: string
  RemoteManagers?: { NodeID?: string; Addr?: string }[]
  Nodes?: number
  Managers?: number
  Cluster?: { ID?: string }
}

interface RawNodeInfo {
  ID?: string
  Hostname?: string
  Status?: string
  Availability?: string
  ManagerStatus?: string
  EngineVersion?: string
  Self?: boolean | string
}

interface RawNetworkInfo {
  Id?: string
  Name?: string
  Driver?: string
  Scope?: string
  Attachable?: boolean
  Internal?: boolean
  Created?: string
  Options?: Record<string, unknown> | null
}

interface ManagerResolution {
  role: SwarmRole
  managerDeviceId?: string
  error?: string
}

// Serialize Swarm mutations so concurrent init/join/leave or network changes
// cannot race each other across devices.
let mutationQueue: Promise<void> = Promise.resolve()

function withSwarmLock<T>(operation: () => Promise<T>): Promise<T> {
  const run = mutationQueue.then(operation, operation)
  mutationQueue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

function offlineMessage(deviceId: string): string {
  const status = getDeviceStatus(deviceId)
  if (status.state === 'connecting') {
    return 'The device is still connecting. Try again in a moment.'
  }
  if (status.retryAt) {
    return 'The device is offline and Fleet is retrying the connection. Try again shortly.'
  }
  return 'The device is not connected. Reconnect it and try again.'
}

function isConnected(deviceId: string): boolean {
  return getDeviceStatus(deviceId).state === 'connected'
}

function runDocker(
  deviceId: string,
  args: string[],
  timeoutMs = SWARM_INFO_TIMEOUT_MS
): Promise<SshExecResult> {
  return execOnDevice(deviceId, joinCommand(['docker', ...args]), { timeoutMs })
}

function commandError(result: SshExecResult, fallback: string): string {
  const detail = [result.stderr?.trim(), result.error?.trim(), result.stdout?.trim()]
    .filter(Boolean)
    .join('\n')
  return detail || fallback
}

function commandOutput(result: SshExecResult): string {
  return [result.stdout?.trim(), result.stderr?.trim()].filter(Boolean).join('\n')
}

function formatHostPort(host: string, port: number): string {
  return net.isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`
}

function parseHostPort(raw: string): { host: string; port: number } | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']')
    if (end === -1) return null
    const host = trimmed.slice(1, end)
    const rest = trimmed.slice(end + 1)
    if (net.isIP(host) !== 6) return null
    if (!rest) return { host, port: 2377 }
    if (!rest.startsWith(':')) return null
    const port = Number.parseInt(rest.slice(1), 10)
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    return { host, port }
  }
  const colon = trimmed.lastIndexOf(':')
  if (colon === -1) {
    if (net.isIP(trimmed) === 0 && !HOST_PATTERN.test(trimmed)) return null
    return { host: trimmed, port: 2377 }
  }
  const host = trimmed.slice(0, colon)
  const port = Number.parseInt(trimmed.slice(colon + 1), 10)
  if (!host || (net.isIP(host) === 0 && !HOST_PATTERN.test(host))) return null
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host, port }
}

function hostFromAddress(address: string | undefined): string | undefined {
  if (!address) return undefined
  return parseHostPort(address)?.host
}

function validateAdvertiseAddr(value: string | undefined): {
  addr?: string
  error?: string
} {
  const trimmed = value?.trim() ?? ''
  if (!trimmed) return { addr: undefined }
  if (net.isIP(trimmed) === 0) {
    return { error: `“${trimmed}” is not a valid IP address for the Swarm advertise address.` }
  }
  return { addr: trimmed }
}

async function readRawSwarmInfo(
  deviceId: string
): Promise<{ raw?: RawSwarmInfo; error?: string }> {
  const result = await runDocker(deviceId, ['info', '--format', '{{json .Swarm}}'])
  if (!result.ok || result.code !== 0) {
    return { error: commandError(result, 'Unable to read Docker Swarm state.') }
  }
  try {
    const parsed = JSON.parse((result.stdout ?? '').trim()) as RawSwarmInfo
    if (!parsed || typeof parsed !== 'object') {
      return { error: 'Docker returned an unexpected Swarm state.' }
    }
    return { raw: parsed }
  } catch {
    return { error: 'Unable to parse the Docker Swarm state.' }
  }
}

function applySelfFlag(
  nodes: SwarmNodeInfo[],
  nodeId: string | undefined
): SwarmNodeInfo[] {
  return nodes.map((node) => {
    const next = { ...node }
    if (nodeId && node.id === nodeId) next.self = true
    else delete next.self
    return next
  })
}

async function listNodes(managerDeviceId: string): Promise<{
  nodes?: SwarmNodeInfo[]
  error?: string
}> {
  const result = await runDocker(managerDeviceId, [
    'node',
    'ls',
    '--format',
    '{{json .}}'
  ])
  if (!result.ok || result.code !== 0) {
    return { error: commandError(result, 'Unable to list the Swarm nodes.') }
  }
  const nodes: SwarmNodeInfo[] = []
  for (const line of (result.stdout ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let raw: RawNodeInfo
    try {
      raw = JSON.parse(trimmed) as RawNodeInfo
    } catch {
      continue
    }
    const id = typeof raw.ID === 'string' ? raw.ID : ''
    if (!id) continue
    const managerStatus = typeof raw.ManagerStatus === 'string' ? raw.ManagerStatus.trim() : ''
    const node: SwarmNodeInfo = {
      id,
      hostname: typeof raw.Hostname === 'string' ? raw.Hostname : id,
      role: managerStatus ? 'manager' : 'worker',
      status: typeof raw.Status === 'string' ? raw.Status : '',
      availability: typeof raw.Availability === 'string' ? raw.Availability : ''
    }
    if (managerStatus) node.managerStatus = managerStatus
    if (typeof raw.EngineVersion === 'string' && raw.EngineVersion) {
      node.engineVersion = raw.EngineVersion
    }
    const self = raw.Self === true || raw.Self === 'true'
    if (self) node.self = true
    nodes.push(node)
  }
  return { nodes }
}

function resolveManager(
  deviceId: string,
  info: SwarmInfo
): ManagerResolution {
  if (!info.ok) {
    return { role: 'none', error: info.error ?? 'Unable to read the Docker Swarm state.' }
  }
  if (info.role === 'manager') {
    return { role: 'manager', managerDeviceId: deviceId }
  }
  if (info.role !== 'worker') {
    return { role: 'none' }
  }
  const managerDeviceId = info.managerDeviceId
  if (!managerDeviceId || managerDeviceId === deviceId) {
    return {
      role: 'worker',
      error: `This device is a Swarm worker, but its manager (${info.managerAddr ?? 'unknown address'}) is not paired with Fleet. Pair the manager device to manage this Swarm.`
    }
  }
  if (!isConnected(managerDeviceId)) {
    return {
      role: 'worker',
      error: 'The Swarm manager device is not connected. Connect it in the Devices view and try again.'
    }
  }
  return { role: 'worker', managerDeviceId }
}

export async function getSwarmInfo(deviceId: string): Promise<SwarmInfo> {
  if (!isConnected(deviceId)) {
    return {
      ok: false,
      deviceId,
      role: 'none',
      controlAvailable: false,
      error: offlineMessage(deviceId)
    }
  }

  const { raw, error } = await readRawSwarmInfo(deviceId)
  if (!raw) {
    return {
      ok: false,
      deviceId,
      role: 'none',
      controlAvailable: false,
      error: error ?? 'Unable to read the Docker Swarm state.'
    }
  }

  const state = (raw.LocalNodeState ?? 'inactive').toLowerCase()
  const controlAvailable = Boolean(raw.ControlAvailable)
  const role: SwarmRole = controlAvailable ? 'manager' : state === 'active' ? 'worker' : 'none'
  const remoteManagers = Array.isArray(raw.RemoteManagers) ? raw.RemoteManagers : []
  const managerAddr =
    typeof remoteManagers[0]?.Addr === 'string' ? remoteManagers[0].Addr : undefined

  const info: SwarmInfo = {
    ok: true,
    deviceId,
    role,
    controlAvailable,
    localNodeState: state,
    managerAddr
  }
  if (typeof raw.NodeID === 'string' && raw.NodeID) info.nodeId = raw.NodeID
  if (typeof raw.NodeAddr === 'string' && raw.NodeAddr) info.nodeAddr = raw.NodeAddr
  if (typeof raw.Cluster?.ID === 'string' && raw.Cluster.ID) info.clusterId = raw.Cluster.ID
  if (typeof raw.Nodes === 'number') info.nodesCount = raw.Nodes
  if (typeof raw.Managers === 'number') info.managersCount = raw.Managers
  if (typeof raw.Error === 'string' && raw.Error.trim()) info.error = raw.Error.trim()

  const managerHost = hostFromAddress(managerAddr)
  if (managerHost) {
    const paired = await listPairedDevices()
    const managerDevice = paired.find(
      (device) =>
        device.address === managerHost ||
        device.hostname.toLowerCase() === managerHost.toLowerCase()
    )
    if (managerDevice) info.managerDeviceId = managerDevice.id
  }

  if (role === 'manager') {
    const nodesResult = await listNodes(deviceId)
    if (nodesResult.nodes) {
      info.nodes = applySelfFlag(nodesResult.nodes, info.nodeId)
    } else if (nodesResult.error) {
      info.error = info.error ?? nodesResult.error
    }
  } else if (
    role === 'worker' &&
    info.managerDeviceId &&
    info.managerDeviceId !== deviceId &&
    isConnected(info.managerDeviceId)
  ) {
    const nodesResult = await listNodes(info.managerDeviceId)
    if (nodesResult.nodes) info.nodes = applySelfFlag(nodesResult.nodes, info.nodeId)
  }

  return info
}

export function initSwarm(request: SwarmInitRequest): Promise<SwarmInitResult> {
  return withSwarmLock(async () => {
    if (request?.confirmed !== true) {
      return {
        ok: false,
        error:
          'Initializing a Docker Swarm changes the device configuration and requires explicit approval.'
      }
    }
    const deviceId = request.deviceId?.trim() ?? ''
    if (!deviceId) return { ok: false, error: 'Select a device to initialize the Swarm on.' }
    if (!isConnected(deviceId)) return { ok: false, error: offlineMessage(deviceId) }

    const device = await getPairedDeviceById(deviceId)
    if (!device) return { ok: false, error: 'The selected device is no longer paired.' }

    const advertiseValue = request.advertiseAddr?.trim() || device.address
    const advertise = validateAdvertiseAddr(advertiseValue)
    if (advertise.error || !advertise.addr) {
      return { ok: false, error: advertise.error ?? 'Enter a valid Swarm advertise address.' }
    }
    const advertiseAddr = advertise.addr

    const before = await getSwarmInfo(deviceId)
    if (!before.ok) return { ok: false, error: before.error ?? 'Docker is not available.' }
    if (before.role !== 'none') {
      return {
        ok: false,
        error: `This device is already a Docker Swarm ${before.role}.`
      }
    }

    const result = await runDocker(
      deviceId,
      [
        'swarm',
        'init',
        '--advertise-addr',
        advertiseAddr,
        '--listen-addr',
        formatHostPort(advertiseAddr, 2377)
      ],
      SWARM_MUTATION_TIMEOUT_MS
    )
    if (!result.ok || result.code !== 0) {
      return {
        ok: false,
        error: commandError(result, 'Docker Swarm could not be initialized on this device.')
      }
    }

    const info = await getSwarmInfo(deviceId)
    const tokenResult = await runDocker(deviceId, ['swarm', 'join-token', '-q', 'worker'])
    const workerToken =
      tokenResult.ok && tokenResult.code === 0
        ? (tokenResult.stdout ?? '').trim() || undefined
        : undefined

    return {
      ok: true,
      info,
      workerToken,
      managerAddr: advertiseAddr,
      output: commandOutput(result)
    }
  })
}

export async function getSwarmJoinToken(
  deviceId: string,
  role: SwarmJoinRole = 'worker'
): Promise<SwarmJoinTokenResult> {
  const trimmedId = deviceId?.trim() ?? ''
  if (!trimmedId) return { ok: false, error: 'Select a device first.' }
  if (role !== 'worker' && role !== 'manager') {
    return { ok: false, error: 'Unsupported Swarm join role.' }
  }
  if (!isConnected(trimmedId)) return { ok: false, error: offlineMessage(trimmedId) }

  const info = await getSwarmInfo(trimmedId)
  if (!info.ok) return { ok: false, error: info.error ?? 'Unable to read Swarm state.' }
  const resolved = resolveManager(trimmedId, info)
  if (!resolved.managerDeviceId) {
    return {
      ok: false,
      error:
        resolved.role === 'none'
          ? 'This device is not part of a Docker Swarm. Initialize a Swarm first.'
          : resolved.error ?? 'The Swarm manager is not available.'
    }
  }

  const managerDeviceId = resolved.managerDeviceId
  const result = await runDocker(managerDeviceId, ['swarm', 'join-token', '-q', role])
  if (!result.ok || result.code !== 0) {
    return {
      ok: false,
      error: commandError(result, `Unable to create a Swarm ${role} join token.`)
    }
  }
  const token = (result.stdout ?? '').trim()
  if (!SWARM_TOKEN_PATTERN.test(token)) {
    return { ok: false, error: 'Docker returned an unexpected Swarm join token.' }
  }

  const managerInfo =
    managerDeviceId === trimmedId ? info : await getSwarmInfo(managerDeviceId)
  const fallbackDevice = await getPairedDeviceById(managerDeviceId)
  const managerAddr =
    managerInfo.nodeAddr ?? fallbackDevice?.address ?? hostFromAddress(info.managerAddr)

  return { ok: true, token, managerAddr }
}

export function joinSwarm(request: SwarmJoinRequest): Promise<SwarmJoinResult> {
  return withSwarmLock(async () => {
    if (request?.confirmed !== true) {
      return {
        ok: false,
        error: 'Joining a Docker Swarm changes the device configuration and requires explicit approval.'
      }
    }
    const deviceId = request.deviceId?.trim() ?? ''
    if (!deviceId) return { ok: false, error: 'Select a device to join the Swarm.' }
    if (!isConnected(deviceId)) return { ok: false, error: offlineMessage(deviceId) }

    const device = await getPairedDeviceById(deviceId)
    if (!device) return { ok: false, error: 'The selected device is no longer paired.' }

    const token = request.token?.trim() ?? ''
    if (!SWARM_TOKEN_PATTERN.test(token)) {
      return { ok: false, error: 'Enter a valid Docker Swarm join token.' }
    }

    const manager = parseHostPort(request.managerAddr ?? '')
    if (!manager) {
      return {
        ok: false,
        error: 'Enter the Swarm manager address, for example 192.168.1.20 or 192.168.1.20:2377.'
      }
    }

    const advertiseValue = request.advertiseAddr?.trim() || device.address
    const advertise = validateAdvertiseAddr(advertiseValue)
    if (advertise.error || !advertise.addr) {
      return { ok: false, error: advertise.error ?? 'Enter a valid Swarm advertise address.' }
    }
    const advertiseAddr = advertise.addr

    const before = await getSwarmInfo(deviceId)
    if (!before.ok) return { ok: false, error: before.error ?? 'Docker is not available.' }
    if (before.role !== 'none') {
      return {
        ok: false,
        error: `This device is already a Docker Swarm ${before.role}. Leave the Swarm before joining another one.`
      }
    }

    const result = await runDocker(
      deviceId,
      [
        'swarm',
        'join',
        '--token',
        token,
        '--advertise-addr',
        advertiseAddr,
        '--listen-addr',
        formatHostPort(advertiseAddr, 2377),
        formatHostPort(manager.host, manager.port)
      ],
      SWARM_MUTATION_TIMEOUT_MS
    )
    if (!result.ok || result.code !== 0) {
      return {
        ok: false,
        error: commandError(result, 'This device could not join the Docker Swarm.')
      }
    }

    return {
      ok: true,
      info: await getSwarmInfo(deviceId),
      output: commandOutput(result)
    }
  })
}

export function leaveSwarm(request: SwarmLeaveRequest): Promise<SwarmLeaveResult> {
  return withSwarmLock(async () => {
    if (request?.confirmed !== true) {
      return {
        ok: false,
        error: 'Leaving a Docker Swarm changes the device configuration and requires explicit approval.'
      }
    }
    const deviceId = request.deviceId?.trim() ?? ''
    if (!deviceId) return { ok: false, error: 'Select a device to remove from the Swarm.' }
    if (!isConnected(deviceId)) return { ok: false, error: offlineMessage(deviceId) }

    const before = await getSwarmInfo(deviceId)
    if (!before.ok) return { ok: false, error: before.error ?? 'Docker is not available.' }
    if (before.role === 'none') {
      return { ok: false, error: 'This device is not part of a Docker Swarm.' }
    }

    const args = ['swarm', 'leave']
    if (before.role === 'manager') args.push('--force')

    const result = await runDocker(deviceId, args, SWARM_MUTATION_TIMEOUT_MS)
    if (!result.ok || result.code !== 0) {
      return {
        ok: false,
        error: commandError(result, 'This device could not leave the Docker Swarm.')
      }
    }

    return {
      ok: true,
      info: await getSwarmInfo(deviceId),
      output: commandOutput(result)
    }
  })
}

function parseNetworkInspect(json: string | undefined): OverlayNetworkInfo | null {
  try {
    const raw = JSON.parse((json ?? '').trim()) as RawNetworkInfo
    if (!raw || typeof raw !== 'object') return null
    const id = typeof raw.Id === 'string' ? raw.Id : ''
    const name = typeof raw.Name === 'string' ? raw.Name : ''
    if (!id || !name) return null
    const options = raw.Options && typeof raw.Options === 'object' ? raw.Options : {}
    const encrypted =
      Object.prototype.hasOwnProperty.call(options, 'encrypted') &&
      String(options.encrypted).toLowerCase() !== 'false'
    const info: OverlayNetworkInfo = {
      id,
      name,
      driver: typeof raw.Driver === 'string' ? raw.Driver : '',
      scope: typeof raw.Scope === 'string' ? raw.Scope : '',
      attachable: Boolean(raw.Attachable),
      encrypted
    }
    if (raw.Internal) info.internal = true
    if (typeof raw.Created === 'string') info.created = raw.Created
    return info
  } catch {
    return null
  }
}

async function inspectOverlayNetwork(
  managerDeviceId: string,
  idOrName: string
): Promise<OverlayNetworkInfo | null> {
  const result = await runDocker(
    managerDeviceId,
    ['network', 'inspect', '--format', '{{json .}}', idOrName],
    NETWORK_TIMEOUT_MS
  )
  if (!result.ok || result.code !== 0) return null
  return parseNetworkInspect(result.stdout)
}

export async function listOverlayNetworks(
  deviceId: string
): Promise<OverlayNetworkListResult> {
  const trimmedId = deviceId?.trim() ?? ''
  if (!trimmedId) return { ok: false, networks: [], error: 'Select a device first.' }
  if (!isConnected(trimmedId)) {
    return { ok: false, networks: [], error: offlineMessage(trimmedId) }
  }

  const info = await getSwarmInfo(trimmedId)
  if (!info.ok) {
    return { ok: false, networks: [], error: info.error ?? 'Unable to read Swarm state.' }
  }
  if (info.role === 'none') {
    return { ok: true, networks: [] }
  }

  const resolved = resolveManager(trimmedId, info)
  if (!resolved.managerDeviceId) {
    return {
      ok: false,
      networks: [],
      managerDeviceId: info.managerDeviceId,
      error: resolved.error ?? 'The Swarm manager is not available.'
    }
  }
  const managerDeviceId = resolved.managerDeviceId

  const ls = await runDocker(managerDeviceId, [
    'network',
    'ls',
    '--filter',
    'driver=overlay',
    '--format',
    '{{json .}}'
  ])
  if (!ls.ok || ls.code !== 0) {
    return {
      ok: false,
      networks: [],
      managerDeviceId,
      error: commandError(ls, 'Unable to list overlay networks.')
    }
  }

  const ids: string[] = []
  for (const line of (ls.stdout ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let raw: { ID?: string; Name?: string; Driver?: string; Scope?: string }
    try {
      raw = JSON.parse(trimmed) as { ID?: string; Name?: string; Driver?: string; Scope?: string }
    } catch {
      continue
    }
    if (raw.Name === 'ingress') continue
    if (raw.Scope && raw.Scope !== 'swarm') continue
    if (raw.Driver && raw.Driver !== 'overlay') continue
    if (typeof raw.ID === 'string' && NETWORK_ID_PATTERN.test(raw.ID)) ids.push(raw.ID)
  }

  const networks: OverlayNetworkInfo[] = []
  for (const id of ids) {
    const network = await inspectOverlayNetwork(managerDeviceId, id)
    if (network) networks.push(network)
  }
  networks.sort((a, b) => a.name.localeCompare(b.name))

  return { ok: true, networks, managerDeviceId }
}

export function removeSwarmNode(
  request: SwarmNodeRemoveRequest
): Promise<SwarmNodeRemoveResult> {
  return withSwarmLock(async () => {
    if (request?.confirmed !== true) {
      return {
        ok: false,
        error: 'Removing a node from the Swarm changes cluster membership and requires explicit approval.'
      }
    }
    const deviceId = request.deviceId?.trim() ?? ''
    if (!deviceId) return { ok: false, error: 'Select a Swarm device first.' }
    if (!isConnected(deviceId)) return { ok: false, error: offlineMessage(deviceId) }

    const nodeId = request.nodeId?.trim() ?? ''
    if (!NODE_ID_PATTERN.test(nodeId)) {
      return { ok: false, error: 'The Swarm node identifier is invalid.' }
    }

    const info = await getSwarmInfo(deviceId)
    if (!info.ok) return { ok: false, error: info.error ?? 'Unable to read Swarm state.' }
    if (info.role === 'none') {
      return { ok: false, error: 'This device is not part of a Docker Swarm.' }
    }
    if (nodeId === info.nodeId) {
      return {
        ok: false,
        error:
          'A device cannot remove itself from the Swarm. Use “Leave Swarm” on that device instead.'
      }
    }
    const resolved = resolveManager(deviceId, info)
    if (!resolved.managerDeviceId) {
      return { ok: false, error: resolved.error ?? 'The Swarm manager is not available.' }
    }
    const managerDeviceId = resolved.managerDeviceId

    const nodesResult = await listNodes(managerDeviceId)
    if (!nodesResult.nodes) {
      return { ok: false, error: nodesResult.error ?? 'Unable to list the Swarm nodes.' }
    }
    if (!nodesResult.nodes.some((node) => node.id === nodeId)) {
      return { ok: false, error: 'The node was not found in this Swarm.' }
    }

    const result = await runDocker(
      managerDeviceId,
      ['node', 'rm', nodeId],
      SWARM_MUTATION_TIMEOUT_MS
    )
    if (!result.ok || result.code !== 0) {
      return {
        ok: false,
        error: commandError(
          result,
          'Docker could not remove the node from the Swarm.'
        )
      }
    }
    return { ok: true }
  })
}

export function createOverlayNetwork(
  request: OverlayNetworkCreateRequest
): Promise<OverlayNetworkCreateResult> {
  return withSwarmLock(async () => {
    if (request?.confirmed !== true) {
      return {
        ok: false,
        error: 'Creating a Swarm overlay network changes the cluster and requires explicit approval.'
      }
    }
    const deviceId = request.deviceId?.trim() ?? ''
    if (!deviceId) return { ok: false, error: 'Select a Swarm device first.' }
    if (!isConnected(deviceId)) return { ok: false, error: offlineMessage(deviceId) }

    const name = request.name?.trim() ?? ''
    if (!NETWORK_NAME_PATTERN.test(name)) {
      return {
        ok: false,
        error:
          'Network names must start with a letter or digit and may only contain letters, digits, underscores, periods and hyphens (64 characters max).'
      }
    }
    if (RESERVED_NETWORK_NAMES.has(name.toLowerCase())) {
      return { ok: false, error: `“${name}” is a reserved Docker network name.` }
    }

    const info = await getSwarmInfo(deviceId)
    if (!info.ok) return { ok: false, error: info.error ?? 'Unable to read Swarm state.' }
    if (info.role === 'none') {
      return {
        ok: false,
        error: 'This device is not part of a Docker Swarm. Initialize Swarm as a manager first.'
      }
    }
    const resolved = resolveManager(deviceId, info)
    if (!resolved.managerDeviceId) {
      return { ok: false, error: resolved.error ?? 'The Swarm manager is not available.' }
    }
    const managerDeviceId = resolved.managerDeviceId

    const encrypted = request.encrypted !== false
    const args = ['network', 'create', '--driver', 'overlay', '--attachable']
    if (encrypted) args.push('--opt', 'encrypted')
    args.push(name)

    const result = await runDocker(managerDeviceId, args, NETWORK_TIMEOUT_MS)
    if (!result.ok || result.code !== 0) {
      return {
        ok: false,
        error: commandError(result, 'Docker could not create the overlay network.')
      }
    }

    const network = await inspectOverlayNetwork(managerDeviceId, name)
    if (!network) {
      return {
        ok: false,
        error: 'The overlay network was created, but Fleet could not read its details.'
      }
    }
    return { ok: true, network }
  })
}

export function removeOverlayNetwork(
  request: OverlayNetworkRemoveRequest
): Promise<OverlayNetworkRemoveResult> {
  return withSwarmLock(async () => {
    if (request?.confirmed !== true) {
      return {
        ok: false,
        error: 'Removing a Swarm overlay network changes the cluster and requires explicit approval.'
      }
    }
    const deviceId = request.deviceId?.trim() ?? ''
    if (!deviceId) return { ok: false, error: 'Select a Swarm device first.' }
    if (!isConnected(deviceId)) return { ok: false, error: offlineMessage(deviceId) }

    const networkId = request.networkId?.trim() ?? ''
    if (!NETWORK_ID_PATTERN.test(networkId)) {
      return { ok: false, error: 'The overlay network identifier is invalid.' }
    }

    const info = await getSwarmInfo(deviceId)
    if (!info.ok) return { ok: false, error: info.error ?? 'Unable to read Swarm state.' }
    if (info.role === 'none') {
      return { ok: false, error: 'This device is not part of a Docker Swarm.' }
    }
    const resolved = resolveManager(deviceId, info)
    if (!resolved.managerDeviceId) {
      return { ok: false, error: resolved.error ?? 'The Swarm manager is not available.' }
    }
    const managerDeviceId = resolved.managerDeviceId

    const listed = await listOverlayNetworks(managerDeviceId)
    if (!listed.ok) {
      return { ok: false, error: listed.error ?? 'Unable to list overlay networks.' }
    }
    if (!listed.networks.some((network) => network.id === networkId)) {
      return { ok: false, error: 'The overlay network was not found in this Swarm.' }
    }

    const result = await runDocker(
      managerDeviceId,
      ['network', 'rm', networkId],
      NETWORK_TIMEOUT_MS
    )
    if (!result.ok || result.code !== 0) {
      const detail = commandError(result, 'Docker could not remove the overlay network.')
      return {
        ok: false,
        error: /in use/i.test(detail)
          ? `${detail}\nRemove the containers attached to this network first.`
          : detail
      }
    }
    return { ok: true }
  })
}
