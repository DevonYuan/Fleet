import { useState } from 'react'

export function FleetPanel(): React.JSX.Element {
  const [collapsed, setCollapsed] = useState(false)

  return (
    <section className={`fleet${collapsed ? ' collapsed' : ''}`} aria-label="Your fleet">
      <header>
        <h1>Your fleet</h1>
        <button
          className="fold"
          type="button"
          aria-expanded={!collapsed}
          aria-controls="fleet-body"
          aria-label={collapsed ? 'Expand fleet panel' : 'Collapse fleet panel'}
          onClick={() => setCollapsed((c) => !c)}
        >
          <svg viewBox="0 0 24 24">
            <path d="M6 15l6-6 6 6" />
          </svg>
        </button>
      </header>
      <div className="sum">
        <b>0 GB</b>
        <span>
          free across <span>0</span> devices
        </span>
      </div>
      <div className="fbody" id="fleet-body">
        <div className="inner">
          <div className="rows">
            <div className="dash" />
            <h2>Devices</h2>
            <p className="fleet-empty">No devices connected yet.</p>
            <div className="dash" style={{ marginTop: 10 }} />
            <h2>Running</h2>
            <p className="fleet-empty">Nothing running.</p>
          </div>
        </div>
      </div>
    </section>
  )
}
