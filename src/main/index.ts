import { app, BrowserWindow, ipcMain, shell, type WebContents } from 'electron'
import { join } from 'node:path'
import type { AppInfo, LocalDeviceInfo, PairedDevice, PairedDeviceRemovalResult, SshConnectionOptions, SshDiscoveryResult, SshExecResult, SshPairProgress, SshPairRequest, SshPairResult, SshServerStatus, SshServerToggleResult, SshStatus, SshTestResult } from '../shared/types'
import { getLocalDeviceInfo } from './local-device'
import { pairSshDevice, resolveSshHost } from './device-discovery'
import { deletePairedDevice, getPairedDeviceById, listPairedDevices } from './paired-devices'
import { execOverSsh, getSshStatus, testSshConnection } from './ssh'
import { revokeSshConnections } from './ssh-connections'
import { getSshServerStatus, setSshServerEnabled, watchSshServerStatus } from './ssh-server'

function sendPairProgress(sender: WebContents, progress: SshPairProgress): void {
  if (!sender.isDestroyed()) {
    sender.send('ssh:pair-progress', progress)
  }
}

function createWindow(): void {
  const mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: 'Fleet',
    backgroundColor: '#ffffff',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 18, y: 18 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  const rendererUrl = process.env['ELECTRON_RENDERER_URL']
  if (!app.isPackaged && rendererUrl) {
    void mainWindow.loadURL(rendererUrl)
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function registerIpcHandlers(): void {
  ipcMain.handle('app:get-info', (): AppInfo => {
    return {
      name: app.getName(),
      version: app.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch
    }
  })

  ipcMain.handle('system:get-local-device', (): LocalDeviceInfo => getLocalDeviceInfo())
  ipcMain.handle('ssh:get-status', (): SshStatus => getSshStatus())
  ipcMain.handle('ssh:server-status', (): Promise<SshServerStatus> => getSshServerStatus())
  ipcMain.handle(
    'ssh:server-set-enabled',
    (_event, enabled: boolean): Promise<SshServerToggleResult> => setSshServerEnabled(enabled)
  )
  ipcMain.handle(
    'ssh:test-connection',
    (_event, options: SshConnectionOptions): Promise<SshTestResult> => testSshConnection(options)
  )
  ipcMain.handle(
    'ssh:exec',
    (_event, options: SshConnectionOptions, command: string): Promise<SshExecResult> =>
      execOverSsh(options, command)
  )
  ipcMain.handle(
    'ssh:resolve-host',
    (event, hostname: string): Promise<SshDiscoveryResult> =>
      resolveSshHost(hostname, (progress) => sendPairProgress(event.sender, progress))
  )
  ipcMain.handle(
    'ssh:pair-device',
    (event, request: SshPairRequest): Promise<SshPairResult> =>
      pairSshDevice(request, (progress) => sendPairProgress(event.sender, progress))
  )
  ipcMain.handle('ssh:paired-devices', (): Promise<PairedDevice[]> => listPairedDevices())
  ipcMain.handle(
    'ssh:remove-paired-device',
    async (_event, id: string): Promise<PairedDeviceRemovalResult> => {
      try {
        const device = await getPairedDeviceById(id)
        if (!device) {
          return { ok: false, revokedConnections: 0, error: 'The device is no longer paired.' }
        }

        // Revoke any active SSH session before forgetting the device and its credentials.
        const revokedConnections = revokeSshConnections({
          deviceId: device.id,
          host: device.address,
          port: device.port
        })
        const removed = await deletePairedDevice(id)
        if (!removed) {
          return {
            ok: false,
            revokedConnections,
            error: 'The device is no longer paired.'
          }
        }
        return { ok: true, revokedConnections }
      } catch (error) {
        return {
          ok: false,
          revokedConnections: 0,
          error: error instanceof Error ? error.message : 'Unable to remove the device.'
        }
      }
    }
  )
}

let stopSshWatch: (() => void) | null = null

app.whenReady().then(() => {
  registerIpcHandlers()
  createWindow()

  stopSshWatch = watchSshServerStatus((status) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) {
        window.webContents.send('ssh:server-status-changed', status)
      }
    }
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
})

app.on('before-quit', () => {
  stopSshWatch?.()
  stopSshWatch = null
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
