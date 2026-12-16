import { useState } from 'react'
import { FleetPanel } from './components/FleetPanel'
import { JetHome } from './components/JetHome'

type Section = 'home' | 'containers' | 'databases' | 'storage' | 'projects' | 'settings'

const navItems: { id: Section; label: string; icon: string }[] = [
  { id: 'home', label: 'Overview', icon: '◎' },
  { id: 'containers', label: 'Containers', icon: '▣' },
  { id: 'databases', label: 'Databases', icon: '◈' },
  { id: 'storage', label: 'Storage', icon: '▤' },
  { id: 'projects', label: 'Projects', icon: '◫' }
]

const sectionCopy: Record<Section, { title: string; description: string; icon: string }> = {
  home: {
    title: 'Your fleet, on standby.',
    description:
      'Fleet turns the computers you already own into your own personal cloud. Pair a device, then provision containers, databases and storage on it.',
    icon: '◎'
  },
  containers: {
    title: 'Containers',
    description:
      'Run Docker images, Dockerfiles and Compose projects on any connected computer. Localhost URLs are handled for you.',
    icon: '▣'
  },
  databases: {
    title: 'Databases',
    description:
      'Provision PostgreSQL with persistent volumes, connection details and a built-in SQL interface.',
    icon: '◈'
  },
  storage: {
    title: 'Storage',
    description:
      'Create S3-compatible buckets on your spare disks. Browse, upload and download files from Fleet or from your apps.',
    icon: '▤'
  },
  projects: {
    title: 'Projects',
    description:
      'Group related services, databases and buckets into one application and deploy them together.',
    icon: '◫'
  },
  settings: {
    title: 'Settings',
    description:
      'Manage paired devices, infrastructure policies, automation history and optional local AI.',
    icon: '⚙'
  }
}

export default function App(): React.JSX.Element {
  const [section, setSection] = useState<Section>('home')
  const current = sectionCopy[section]

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <svg
            className="brand-mark"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M2 12l19-7-5 14-4-5-5-1z" />
            <path d="M12 14l4-4" />
          </svg>
          <span>Fleet</span>
        </div>

        <nav className="nav" aria-label="Primary">
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`nav-item${section === item.id ? ' active' : ''}`}
              aria-current={section === item.id ? 'page' : undefined}
              onClick={() => setSection(item.id)}
            >
              <span className="nav-icon" aria-hidden="true">
                {item.icon}
              </span>
              {item.label}
            </button>
          ))}
        </nav>

        <FleetPanel />

        <div className="sidebar-footer">
          <button
            type="button"
            className={`nav-item${section === 'settings' ? ' active' : ''}`}
            aria-current={section === 'settings' ? 'page' : undefined}
            onClick={() => setSection('settings')}
          >
            <span className="nav-icon" aria-hidden="true">
              {sectionCopy.settings.icon}
            </span>
            Settings
          </button>
        </div>
      </aside>

      <main className="content">
        {section === 'home' ? (
          <JetHome />
        ) : (
          <section className="panel" key={section}>
            <div className="panel-icon" aria-hidden="true">
              {current.icon}
            </div>
            <h1>{current.title}</h1>
            <p>{current.description}</p>
            <div className="placeholder">Coming soon in a future milestone.</div>
          </section>
        )}
      </main>
    </div>
  )
}