import type { RemoteSystemInfo, SshExecResult } from '../shared/types'

/**
 * Collects system information using only POSIX tools that are available on
 * typical Linux and macOS hosts. Each line is `key=value` so parsing stays
 * resilient to missing commands.
 */
export const REMOTE_INFO_COMMAND = [
  `printf 'hostname=%s\\n' "$(hostname 2>/dev/null || uname -n 2>/dev/null)"`,
  `printf 'kernel=%s\\n' "$(uname -s 2>/dev/null)"`,
  `printf 'release=%s\\n' "$(uname -r 2>/dev/null)"`,
  `printf 'arch=%s\\n' "$(uname -m 2>/dev/null)"`,
  `printf 'cores=%s\\n' "$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 0)"`,
  `printf 'cpumodel=%s\\n' "$(awk -F': ' '/^model name/ {print $2; exit}' /proc/cpuinfo 2>/dev/null || sysctl -n machdep.cpu.brand_string 2>/dev/null)"`,
  `if [ -r /proc/meminfo ]; then awk '/^MemTotal:/ {t=$2} /^MemAvailable:/ {a=$2} /^MemFree:/ {f=$2} END {printf "memkb=%s\\nfreememkb=%s\\n", t, (a ? a : f)}' /proc/meminfo; elif command -v sysctl >/dev/null 2>&1; then printf 'membytes=%s\\n' "$(sysctl -n hw.memsize 2>/dev/null || echo 0)"; printf 'freemembytes=%s\\n' "$(vm_stat 2>/dev/null | awk -v ps="$(sysctl -n hw.pagesize 2>/dev/null || echo 4096)" '/Pages free/ {gsub(/\\./,"",$3); f=$3} /Pages inactive/ {gsub(/\\./,"",$3); i=$3} /Pages speculative/ {gsub(/\\./,"",$3); s=$3} END {printf "%.0f", (f+i+s)*ps}')"; fi`,
  `printf 'diskkb=%s\\n' "$(df -kP "$HOME" 2>/dev/null | awk 'NR==2 {print $4}' | tr -dc '0-9')"`,
  `printf 'disktotalkb=%s\\n' "$(df -kP "$HOME" 2>/dev/null | awk 'NR==2 {print $2}' | tr -dc '0-9')"`,
  `printf 'osversion=%s\\n' "$(sw_vers -productVersion 2>/dev/null)"`,
  `printf 'osname=%s\\n' "$(awk -F= '/^PRETTY_NAME=/ {gsub(/"/,"",$2); print $2; exit}' /etc/os-release 2>/dev/null)"`
].join('; ')

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function parseFields(stdout: string | undefined): Record<string, string> {
  const values: Record<string, string> = {}
  for (const line of (stdout ?? '').split(/\r?\n/)) {
    const index = line.indexOf('=')
    if (index > 0) {
      values[line.slice(0, index).trim()] = line.slice(index + 1).trim()
    }
  }
  return values
}

export function parseRemoteInfo(stdout: string | undefined): RemoteSystemInfo {
  const values = parseFields(stdout)

  const kernel = values.kernel || undefined
  const hostname = values.hostname || undefined
  const coresValue = Number.parseInt(values.cores ?? '', 10)
  const memkb = Number.parseFloat(values.memkb ?? '')
  const membytes = Number.parseFloat(values.membytes ?? '')
  const freememkb = Number.parseFloat(values.freememkb ?? '')
  const freemembytes = Number.parseFloat(values.freemembytes ?? '')
  const diskkb = Number.parseFloat(values.diskkb ?? '')
  const disktotalkb = Number.parseFloat(values.disktotalkb ?? '')

  const toGb = (kilobytes: number, bytes?: number): number | undefined => {
    if (Number.isFinite(kilobytes) && kilobytes > 0) {
      return round1((kilobytes * 1024) / 1e9)
    }
    if (bytes !== undefined && Number.isFinite(bytes) && bytes > 0) {
      return round1(bytes / 1e9)
    }
    return undefined
  }

  const totalMemGb = toGb(memkb, membytes)
  const freeMemGb = toGb(freememkb, freemembytes)
  const freeDiskGb =
    Number.isFinite(diskkb) && diskkb >= 0 ? round1((diskkb * 1024) / 1e9) : undefined
  const totalDiskGb =
    Number.isFinite(disktotalkb) && disktotalkb > 0
      ? round1((disktotalkb * 1024) / 1e9)
      : undefined

  const platform =
    kernel === 'Darwin' ? 'darwin' : kernel === 'Linux' ? 'linux' : kernel?.toLowerCase()
  const osName = values.osname || undefined
  const osVersion = values.osversion || undefined

  let os: string | undefined
  if (kernel === 'Darwin') {
    os = osVersion ? `macOS ${osVersion}` : 'macOS'
  } else if (kernel === 'Linux') {
    os = osName ?? (values.release ? `Linux ${values.release}` : 'Linux')
  } else {
    os = kernel
  }

  const cpuModel = values.cpumodel || undefined

  return {
    hostname,
    name: hostname ? hostname.split('.')[0] || hostname : undefined,
    os,
    platform,
    osVersion: osVersion ?? osName ?? values.release ?? undefined,
    arch: values.arch || undefined,
    cores: Number.isFinite(coresValue) && coresValue > 0 ? coresValue : undefined,
    cpuModel,
    totalMemGb,
    freeMemGb,
    totalDiskGb,
    freeDiskGb
  }
}

export async function fetchRemoteInfo(
  run: (command: string) => Promise<SshExecResult>
): Promise<RemoteSystemInfo | null> {
  const result = await run(REMOTE_INFO_COMMAND)
  if (!result.ok || result.code !== 0) return null
  return parseRemoteInfo(result.stdout)
}
