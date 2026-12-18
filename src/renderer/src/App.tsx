import { useState } from 'react'
import { ContainersView } from './components/ContainersView'
import { DatabasesView } from './components/DatabasesView'
import { DevicesView } from './components/DevicesView'
import { ErrorBoundary } from './components/ErrorBoundary'
import { JetHome } from './components/JetHome'
import { NetworksView } from './components/NetworksView'
import { ProjectsView } from './components/ProjectsView'
import { StorageView } from './components/StorageView'
import { WorkloadsView } from './components/WorkloadsView'

type Section =
  | 'home'
  | 'devices'
  | 'containers'
  | 'networks'
  | 'workloads'
  | 'databases'
  | 'storage'
  | 'projects'
  | 'settings'

const navItems: { id: Section; label: string }[] = [
  { id: 'home', label: 'Overview' },
  { id: 'devices', label: 'Devices' },
  { id: 'containers', label: 'Containers' },
  { id: 'networks', label: 'Networks' },
  { id: 'workloads', label: 'Workloads' },
  { id: 'databases', label: 'Databases' },
  { id: 'storage', label: 'Storage' },
  { id: 'projects', label: 'Projects' }
]

const sectionCopy: Record<Section, { title: string; description: string; icon: string }> = {
  home: {
    title: 'Your fleet, on standby.',
    description:
      'Fleet turns the computers you already own into your own personal cloud. Pair a device, then provision containers, databases and storage on it.',
    icon: '◎'
  },
  devices: {
    title: 'Devices',
    description:
      'Connect your other computers over SSH. Containers, databases and buckets run on the devices in your fleet.',
    icon: '⬡'
  },
  containers: {
    title: 'Containers',
    description:
      'Run Docker images, Dockerfiles and Compose projects on any connected computer. Localhost URLs are handled for you.',
    icon: '▣'
  },
  networks: {
    title: 'Networks',
    description:
      'Connect containers across devices with encrypted Docker Swarm overlay networks and service discovery.',
    icon: '⇄'
  },
  workloads: {
    title: 'Workloads',
    description:
      'Schedule services across devices with dependency ordering, resource reservations, health checks and reconciliation.',
    icon: '◉'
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
              {item.label}
            </button>
          ))}
        </nav>

        <div className="sidebar-footer">
          <button
            type="button"
            className={`nav-item${section === 'settings' ? ' active' : ''}`}
            aria-current={section === 'settings' ? 'page' : undefined}
            onClick={() => setSection('settings')}
          >
            Settings
          </button>
        </div>
      </aside>

      <div className="drag-bar" aria-hidden="true" />

      <main className="content">
        <ErrorBoundary key={section}>
          {section === 'home' ? (
            <JetHome />
          ) : section === 'devices' ? (
            <DevicesView />
          ) : section === 'containers' ? (
            <ContainersView />
          ) : section === 'networks' ? (
            <NetworksView />
          ) : section === 'workloads' ? (
            <WorkloadsView />
          ) : section === 'databases' ? (
            <DatabasesView />
          ) : section === 'storage' ? (
            <StorageView />
          ) : section === 'projects' ? (
            <ProjectsView />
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
        </ErrorBoundary>
      </main>
    </div>
  )
}