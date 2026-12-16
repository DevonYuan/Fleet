import { app, BrowserWindow, ipcMain, shell } from 'electron'
import { join } from 'node:path'
import type { AppInfo, LocalDeviceInfo, SshConnectionOptions, SshExecResult, SshServerStatus, SshServerToggleResult, SshStatus, SshTestResult } from '../shared/types'
import { getLocalDeviceInfo } from './local-device'
import { execOverSsh, getSshStatus, testSshConnection } from './ssh'
import { getSshServerStatus, setSshServerEnabled, watchSshServerStatus } from './ssh-server'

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
