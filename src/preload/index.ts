import { contextBridge, ipcRenderer } from 'electron'
import type { AppInfo } from '../shared/types'

const fleet = {
  getAppInfo: (): Promise<AppInfo> => ipcRenderer.invoke('app:get-info')
}

contextBridge.exposeInMainWorld('fleet', fleet)
