export type JetPart = 'body' | 'left' | 'right'
export type JetFocus = JetPart | null

export interface JetPartInfo {
  t: string
  d: string
  b: string
  h: string
  hr: string
}

export const PART_KEYS: JetPart[] = ['body', 'left', 'right']

export const PARTS: Record<JetPart, JetPartInfo> = {
  body: {
    t: 'Containers',
    d: 'Run Docker containers on any connected computer. Pick an image, set limits and ports, then open the app at a localhost URL.',
    b: 'Run a container',
    h: 'Old laptop',
    hr: 'Linux, Docker ready, 142 GB free'
  },
  left: {
    t: 'Databases',
    d: 'Start a PostgreSQL database with persistent storage, get a connection string and query it with SQL.',
    b: 'Create a database',
    h: 'Old laptop',
    hr: 'Linux, Docker ready, 142 GB free'
  },
  right: {
    t: 'File storage',
    d: 'Create S3-compatible buckets from free disk space. Upload, browse and download like a cloud drive.',
    b: 'Create a bucket',
    h: 'Studio PC',
    hr: '218 GB free, Docker ready'
  }
}

export const JET_VIEWS: Record<'home' | JetPart, { p: number[]; t: number[] }> = {
  home: { p: [8.5, 4.2, -11.5], t: [0, -0.2, 0] },
  body: { p: [0, 0.9, -9.5], t: [0, 0, 0] },
  left: { p: [-11.5, 2.4, 0.4], t: [-2, 0, 0.4] },
  right: { p: [11.5, 2.4, 0.4], t: [2, 0, 0.4] }
}
