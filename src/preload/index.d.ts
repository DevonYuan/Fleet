import type { AppInfo } from '../shared/types'

declare global {
  interface Window {
    fleet: {
      getAppInfo: () => Promise<AppInfo>
    }
  }
}

export {}
