import os from 'node:os'
import { statfsSync } from 'node:fs'
import type { LocalDeviceInfo } from '../shared/types'

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function systemVersion(): string | undefined {
  const proc = process as NodeJS.Process & { getSystemVersion?: () => string }
  if (typeof proc.getSystemVersion !== 'function') return undefined
  try {
    return proc.getSystemVersion()
  } catch {
    return undefined
  }
}

function osLabel(): string {
  const platform = os.platform()
  const release = os.release()
  const version = systemVersion()

  if (platform === 'darwin') {
    if (version) return `macOS ${version.split('.')[0]}`
    const darwinMajor = Number.parseInt(release.split('.')[0] ?? '', 10)
    const macosMajor: Record<number, string> = {
      25: '26',
      24: '15',
      23: '14',
      22: '13',
      21: '12',
      20: '11'
    }
    const label = macosMajor[darwinMajor]
    return label ? `macOS ${label}` : `macOS (Darwin ${release})`
  }

  if (platform === 'win32') {
    if (version) {
      const build = Number.parseInt(version.split('.')[2] ?? '', 10)
      if (Number.isFinite(build)) return `Windows ${build >= 22000 ? '11' : '10'}`
    }
    return 'Windows'
  }

  if (platform === 'linux') return `Linux ${version ?? release}`
  return `${os.type()} ${version ?? release}`
}

function freeDiskGb(): number {
  const targets = [os.homedir(), '/']
  for (const target of targets) {
    try {
      const stats = statfsSync(target)
      const free = Number(stats.bavail) * Number(stats.bsize)
      if (Number.isFinite(free)) return round1(free / 1e9)
    } catch {
      // Try the next path.
    }
  }
  return 0
}

export function getLocalDeviceInfo(): LocalDeviceInfo {
  const hostname = os.hostname()
  return {
    name: hostname.split('.')[0] || 'This computer',
    hostname,
    os: osLabel(),
    platform: os.platform(),
    arch: os.arch(),
    cores: os.cpus().length,
    totalMemGb: round1(os.totalmem() / 1e9),
    freeMemGb: round1(os.freemem() / 1e9),
    freeDiskGb: freeDiskGb()
  }
}
