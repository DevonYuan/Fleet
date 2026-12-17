import { promises as dns } from 'node:dns'
import net from 'node:net'
import os from 'node:os'
import type {
  DiscoveredSshHost,
  SshDiscoveryResult,
  SshDiscoverySource,
  SshPairProgress,
  SshPairRequest,
  SshPairResult
} from '../shared/types'
import { mdnsLookupAddresses, mdnsLookupHostname } from './mdns'
import { findPairedByHost, savePairedDevice } from './paired-devices'
import { execOverSshWithHostKey, friendlySshError, probeHostKey } from './ssh'

const SSH_PORT = 22
const DNS_TIMEOUT_MS = 2800
const REVERSE_TIMEOUT_MS = 1200
const SCAN_CONNECT_TIMEOUT_MS = 550
const SCAN_CONCURRENCY = 64
const MAX_SCAN_ADDRESSES = 512

const REMOTE_INFO_COMMAND = [
  `printf 'hostname=%s\\n' "$(hostname 2>/dev/null || uname -n 2>/dev/null)"`,
  `printf 'kernel=%s\\n' "$(uname -s 2>/dev/null)"`,
  `printf 'arch=%s\\n' "$(uname -m 2>/dev/null)"`,
  `printf 'cores=%s\\n' "$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 0)"`,
  `if [ -r /proc/meminfo ]; then printf 'memkb=%s\\n' "$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)"; elif command -v sysctl >/dev/null 2>&1; then printf 'membytes=%s\\n' "$(sysctl -n hw.memsize 2>/dev/null || echo 0)"; fi`,
  `printf 'diskkb=%s\\n' "$(df -kP "$HOME" 2>/dev/null | awk 'NR==2 {print $4}' | tr -dc '0-9')"`
].join('; ')

type ProgressCallback = (progress: SshPairProgress) => void

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out')), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

function normalizeHostname(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, '')
}

function shortHostname(value: string): string {
  return normalizeHostname(value).split('.')[0] ?? ''
}

function hostnamesMatch(a: string, b: string): boolean {
  const left = normalizeHostname(a)
  const right = normalizeHostname(b)
  if (!left || !right) return false
  if (left === right) return true
  return shortHostname(left) === shortHostname(right)
}

async function lookupWithSystemResolver(hostname: string): Promise<string | null> {
  try {
    const results = await withTimeout(
      dns.lookup(hostname, { all: true, verbatim: true }),
      DNS_TIMEOUT_MS
    )
    const ipv4 = results.find((result) => result.family === 4)
    const chosen = ipv4 ?? results[0]
    return chosen?.address ?? null
  } catch {
    return null
  }
}

async function resolveViaSystemDns(hostname: string): Promise<string | null> {
  const normalized = normalizeHostname(hostname)
  const direct = await lookupWithSystemResolver(normalized)
  if (direct) return direct

  // The OS resolver handles mDNS for `.local` names on macOS/Windows and on
  // Linux systems with nss-mdns or systemd-resolved. Try the short name with
  // `.local` when the user did not include a domain.
  if (!normalized.includes('.')) {
    const localName = await lookupWithSystemResolver(`${normalized}.local`)
    if (localName) return localName
  }

  return null
}

async function resolveViaMdns(hostname: string): Promise<string | null> {
  const normalized = normalizeHostname(hostname)
  const queryName = normalized.endsWith('.local') ? normalized : `${shortHostname(normalized)}.local`
  try {
    const addresses = await mdnsLookupAddresses(queryName, 1600)
    if (addresses.length > 0) return addresses[0]
  } catch {
    // Fall through to no result.
  }
  return null
}

function probePort(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port })
    let settled = false

    const finish = (open: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(open)
    }

    const timer = setTimeout(() => finish(false), timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    const octet = Number.parseInt(part, 10)
    if (!Number.isFinite(octet) || octet < 0 || octet > 255) return null
    value = value * 256 + octet
  }
  return value >>> 0
}

function intToIpv4(value: number): string {
  return [
    (value >>> 24) & 255,
    (value >>> 16) & 255,
    (value >>> 8) & 255,
    value & 255
  ].join('.')
}

function localScanTargets(): string[] {
  const targets = new Set<string>()
  const ownAddresses = new Set<string>()

  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue
      ownAddresses.add(entry.address)

      const ip = ipv4ToInt(entry.address)
      const mask = ipv4ToInt(entry.netmask)
      if (ip === null || mask === null) continue

      const network = (ip & mask) >>> 0
      const broadcast = (network | (~mask >>> 0)) >>> 0
      let start = network + 1
      let end = broadcast - 1
      if (end < start) continue

      if (end - start + 1 > 510) {
        // Large networks: limit the scan to the local /24.
        const base = (ip & 0xffffff00) >>> 0
        start = base + 1
        end = base + 254
      }

      if (end - start + 1 > MAX_SCAN_ADDRESSES) {
        end = start + MAX_SCAN_ADDRESSES - 1
      }

      for (let current = start; current <= end; current += 1) {
        const address = intToIpv4(current)
        if (!ownAddresses.has(address)) targets.add(address)
      }
    }
  }

  return [...targets]
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  operation: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0

  async function worker(): Promise<void> {
    while (nextIndex < items.length) {
      const index = nextIndex
      nextIndex += 1
      results[index] = await operation(items[index], index)
    }
  }

  const workerCount = Math.max(1, Math.min(limit, items.length))
  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  return results
}

async function reverseLookupHostname(ip: string): Promise<string | undefined> {
  try {
    const names = await withTimeout(dns.reverse(ip), REVERSE_TIMEOUT_MS)
    const hostname = names.find(Boolean)
    if (hostname) return hostname
  } catch {
    // Try mDNS reverse lookup next.
  }

  try {
    const hostname = await mdnsLookupHostname(ip, 1000)
    if (hostname) return hostname
  } catch {
    // No mDNS reverse name.
  }

  return undefined
}

async function scanLocalSubnet(
  targetHostname: string,
  progress: ProgressCallback
): Promise<{ matched?: DiscoveredSshHost; candidates: DiscoveredSshHost[] }> {
  const targets = localScanTargets()
  if (targets.length === 0) return { candidates: [] }

  progress({
    stage: 'scan',
    message: `Scanning ${targets.length} local addresses for SSH…`
  })

  const probed = await mapWithConcurrency(targets, SCAN_CONCURRENCY, async (address) => ({
    address,
    open: await probePort(address, SSH_PORT, SCAN_CONNECT_TIMEOUT_MS)
  }))

  const openAddresses = probed.filter((item) => item.open).map((item) => item.address)
  if (openAddresses.length === 0) return { candidates: [] }

  progress({
    stage: 'scan',
    message: `Found ${openAddresses.length} SSH host${openAddresses.length === 1 ? '' : 's'}, resolving names…`
  })

  const candidates = await mapWithConcurrency(openAddresses, 16, async (address) => {
    const hostname = await reverseLookupHostname(address)
    return { address, hostname, port: SSH_PORT }
  })

  const matched = candidates.find(
    (candidate) => candidate.hostname && hostnamesMatch(candidate.hostname, targetHostname)
  )

  return { matched, candidates }
}

export async function resolveSshHost(
  input: string,
  progress: ProgressCallback = () => {}
): Promise<SshDiscoveryResult> {
  const query = input.trim()
  if (!query) {
    return { ok: false, status: 'error', query, error: 'Enter a hostname or IP address.' }
  }

  if (net.isIP(query) !== 0) {
    return {
      ok: true,
      status: 'resolved',
      query,
      address: query,
      hostname: query,
      source: 'manual'
    }
  }

  progress({ stage: 'resolve', message: `Resolving ${query} with DNS…` })
  let address = await resolveViaSystemDns(query)
  let source: SshDiscoverySource = 'dns'

  if (!address) {
    progress({ stage: 'mdns', message: `Searching for ${query} with mDNS…` })
    address = await resolveViaMdns(query)
    source = 'mdns'
  }

  if (address) {
    return {
      ok: true,
      status: 'resolved',
      query,
      address,
      hostname: query,
      source
    }
  }

  progress({ stage: 'scan', message: 'Hostname not found. Looking on the local network…' })
  const scan = await scanLocalSubnet(query, progress)

  if (scan.matched) {
    return {
      ok: true,
      status: 'resolved',
      query,
      address: scan.matched.address,
      hostname: scan.matched.hostname ?? query,
      source: 'scan'
    }
  }

  return {
    ok: false,
    status: 'not-found',
    query,
    candidates: scan.candidates,
    error: `Could not find “${query}” using DNS, mDNS or the local network.`
  }
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function parseRemoteInfo(stdout: string | undefined): {
  hostname?: string
  name?: string
  os?: string
  platform?: string
  arch?: string
  cores?: number
  totalMemGb?: number
  freeDiskGb?: number
} {
  const values: Record<string, string> = {}
  for (const line of (stdout ?? '').split(/\r?\n/)) {
    const index = line.indexOf('=')
    if (index > 0) {
      values[line.slice(0, index).trim()] = line.slice(index + 1).trim()
    }
  }

  const kernel = values.kernel || undefined
  const hostname = values.hostname || undefined
  const coresValue = Number.parseInt(values.cores ?? '', 10)
  const memkb = Number.parseFloat(values.memkb ?? '')
  const membytes = Number.parseFloat(values.membytes ?? '')
  const diskkb = Number.parseFloat(values.diskkb ?? '')

  const totalMemGb = Number.isFinite(memkb) && memkb > 0
    ? round1((memkb * 1024) / 1e9)
    : Number.isFinite(membytes) && membytes > 0
      ? round1(membytes / 1e9)
      : undefined

  const freeDiskGb = Number.isFinite(diskkb) && diskkb >= 0
    ? round1((diskkb * 1024) / 1e9)
    : undefined

  const platform =
    kernel === 'Darwin' ? 'darwin' : kernel === 'Linux' ? 'linux' : kernel?.toLowerCase()
  const osLabel = kernel === 'Darwin' ? 'macOS' : kernel === 'Linux' ? 'Linux' : kernel

  return {
    hostname,
    name: hostname ? hostname.split('.')[0] || hostname : undefined,
    os: osLabel,
    platform,
    arch: values.arch || undefined,
    cores: Number.isFinite(coresValue) && coresValue > 0 ? coresValue : undefined,
    totalMemGb,
    freeDiskGb
  }
}

export async function pairSshDevice(
  request: SshPairRequest,
  progress: ProgressCallback = () => {}
): Promise<SshPairResult> {
  const host = request.host.trim()
  const port = request.port ?? SSH_PORT
  const username = request.username.trim()
  const hasPassword = typeof request.password === 'string' && request.password.length > 0
  const privateKey = request.privateKey?.trim() ? request.privateKey : undefined

  if (!host) {
    return { status: 'error', error: 'Enter a hostname or IP address.' }
  }
  if (!username) {
    return { status: 'error', error: 'Enter an SSH username.' }
  }
  if (!hasPassword && !privateKey) {
    return { status: 'error', error: 'Enter a password or a private key.' }
  }

  progress({ stage: 'verify', message: 'Checking the remote host identity…' })
  const probe = await probeHostKey(host, port)
  if (!probe.ok || !probe.fingerprint) {
    return { status: 'error', error: probe.error ?? 'Unable to connect to the SSH server.' }
  }

  const fingerprint = probe.fingerprint
  const existing = await findPairedByHost(host, port)

  if (existing && existing.fingerprint !== fingerprint) {
    return {
      status: 'error',
      error:
        'The remote host identity changed since it was paired. Refusing to connect to an unexpected host key.'
    }
  }

  if (request.acceptedFingerprint !== undefined) {
    if (request.acceptedFingerprint !== fingerprint) {
      return {
        status: 'error',
        error: 'The remote host identity changed before pairing finished. Try again.'
      }
    }
  } else if (!existing) {
    return {
      status: 'needs-verification',
      fingerprint,
      keyType: probe.keyType
    }
  }

  progress({ stage: 'credentials', message: 'Authenticating over SSH…' })
  const infoResult = await execOverSshWithHostKey(
    {
      host,
      port,
      username,
      password: hasPassword ? request.password : undefined,
      privateKey,
      passphrase: privateKey ? request.passphrase || undefined : undefined,
      timeoutMs: 12000
    },
    REMOTE_INFO_COMMAND,
    fingerprint
  )

  if (!infoResult.ok) {
    return { status: 'error', error: friendlySshError(infoResult.error) }
  }

  const info = parseRemoteInfo(infoResult.stdout)
  const resolvedHostname = info.hostname ?? request.hostname ?? host
  const name = info.name ?? resolvedHostname.split('.')[0] ?? host

  progress({ stage: 'save', message: 'Saving paired device…' })
  const device = await savePairedDevice(
    {
      name,
      hostname: resolvedHostname,
      address: host,
      port,
      username,
      fingerprint,
      keyType: probe.keyType,
      os: info.os,
      platform: info.platform,
      arch: info.arch,
      cores: info.cores,
      totalMemGb: info.totalMemGb,
      freeDiskGb: info.freeDiskGb
    },
    {
      password: hasPassword ? request.password : undefined,
      privateKey,
      passphrase: privateKey ? request.passphrase || undefined : undefined
    }
  )

  return { status: 'paired', device }
}
