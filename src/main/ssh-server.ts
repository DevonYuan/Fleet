import { execFile } from 'node:child_process'
import net from 'node:net'
import type { SshServerStatus, SshServerToggleResult } from '../shared/types'

const SSH_PORT = 22

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function supportsToggle(): boolean {
  return process.platform === 'darwin' || process.platform === 'linux'
}

function checkPort(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: SSH_PORT })
    let settled = false

    const finish = (value: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(value)
    }

    socket.setTimeout(700)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

function errorMessage(error: unknown, stderr?: string): string {
  const detail = stderr?.trim()
  if (detail) {
    try {
      const parsed = JSON.parse(detail) as { error?: string }
      if (parsed.error) return parsed.error
    } catch {
      // Not JSON; use the raw stderr below.
    }
    return detail
  }
  return error instanceof Error ? error.message : 'Unable to change the SSH setting.'
}

function runFile(
  file: string,
  args: string[],
  timeout = 120000
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout }, (error, stdout, stderr) => {
      if (error) {
        reject(Object.assign(new Error(errorMessage(error, stderr)), { stderr }))
        return
      }
      resolve({ stdout, stderr })
    })
  })
}

async function checkListening(): Promise<boolean> {
  if (process.platform === 'darwin') {
    // Remote Login runs com.openssh.sshd as a launchd socket-activated service.
    // `launchctl print` succeeds while the service is loaded and fails once it is
    // disabled/booted out. Fall back to a TCP probe if launchctl is unavailable.
    try {
      await runFile('/bin/launchctl', ['print', 'system/com.openssh.sshd'], 1500)
      return true
    } catch {
      return checkPort()
    }
  }

  if (process.platform === 'linux') {
    try {
      const { stdout } = await runFile('ss', ['-ltn'], 1500)
      return stdout.split('\n').some((line) => {
        const parts = line.trim().split(/\s+/)
        return parts[0] === 'LISTEN' && (parts[3] ?? '').endsWith(':22')
      })
    } catch {
      return checkPort()
    }
  }

  return checkPort()
}

function currentStatus(enabled: boolean): SshServerStatus {
  return {
    enabled,
    platform: process.platform,
    supported: supportsToggle()
  }
}

export async function getSshServerStatus(): Promise<SshServerStatus> {
  return currentStatus(await checkListening())
}

export function watchSshServerStatus(
  onChange: (status: SshServerStatus) => void,
  intervalMs = 2000
): () => void {
  let stopped = false
  let last: boolean | null = null
  let timer: NodeJS.Timeout | null = null

  const poll = async (): Promise<void> => {
    if (stopped) return
    const enabled = await checkListening()
    if (stopped) return
    if (last === null || enabled !== last) {
      last = enabled
      onChange(currentStatus(enabled))
    }
    timer = setTimeout(() => void poll(), intervalMs)
  }

  void poll()

  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
  }
}

async function setMacOsSsh(enabled: boolean): Promise<void> {
  const command = enabled
    ? '/bin/launchctl enable system/com.openssh.sshd 2>/dev/null || true; /bin/launchctl bootstrap system /System/Library/LaunchDaemons/ssh.plist 2>/dev/null || true; /bin/launchctl kickstart -k system/com.openssh.sshd 2>/dev/null || true'
    : '/bin/launchctl disable system/com.openssh.sshd 2>/dev/null || true; /bin/launchctl bootout system/com.openssh.sshd 2>/dev/null || true; /bin/launchctl bootout system /System/Library/LaunchDaemons/ssh.plist 2>/dev/null || true'

  const script = `do shell script ${JSON.stringify(command)} with administrator privileges`
  await runFile('/usr/bin/osascript', ['-e', script])
}

async function setLinuxSsh(enabled: boolean): Promise<void> {
  const command = enabled
    ? 'systemctl enable --now ssh 2>/dev/null || systemctl enable --now sshd'
    : 'systemctl stop ssh 2>/dev/null || systemctl stop sshd'

  await runFile('pkexec', ['/bin/sh', '-c', command])
}

export async function setSshServerEnabled(enabled: boolean): Promise<SshServerToggleResult> {
  if (!supportsToggle()) {
    return {
      ok: false,
      enabled: await checkListening(),
      error: 'Turning SSH on or off is only supported on macOS and Linux.'
    }
  }

  try {
    if (process.platform === 'darwin') {
      await setMacOsSsh(enabled)
    } else {
      await setLinuxSsh(enabled)
    }
  } catch (error) {
    return {
      ok: false,
      enabled: await checkListening(),
      error: errorMessage(error)
    }
  }

  let listening = await checkListening()
  for (let attempt = 0; attempt < 20 && listening !== enabled; attempt += 1) {
    await delay(250)
    listening = await checkListening()
  }

  return {
    ok: listening === enabled,
    enabled: listening,
    error:
      listening === enabled
        ? undefined
        : enabled
          ? 'SSH did not start. Open System Settings › General › Sharing and enable Remote Login.'
          : 'SSH is still running. Try disabling Remote Login manually.'
  }
}
