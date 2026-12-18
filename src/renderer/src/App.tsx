import { useState } from 'react'
import { ContainersView } from './components/ContainersView'
import { DatabasesView } from './components/DatabasesView'
import { DevicesView } from './components/DevicesView'
import { ErrorBoundary } from './components/ErrorBoundary'
import { JetHome } from './components/JetHome'
import { NetworksView } from './components/NetworksView'
import { ProjectsView } from './components/ProjectsView'
import { SettingsView } from './components/SettingsView'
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

export default function App(): React.JSX.Element {
  const [section, setSection] = useState<Section>('home')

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
            <SettingsView />
          )}
        </ErrorBoundary>
      </main>
    </div>
  )
}