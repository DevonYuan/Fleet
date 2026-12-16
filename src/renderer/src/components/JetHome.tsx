import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { DotGrid } from './DotGrid'
import { IsoIcon } from './IsoIcon'
import { JetScene, type JetSceneApi } from './JetScene'
import { PARTS, type JetFocus } from './jetData'
import './jet-home.css'

const CHIPS: { key: JetFocus; label: string }[] = [
  { key: null, label: 'Whole jet' },
  { key: 'body', label: 'Containers' },
  { key: 'left', label: 'Databases' },
  { key: 'right', label: 'File storage' }
]

const COMMANDS = [
  'ssh you@new-device.local',
  'ssh you@gaming-pc.local',
  'ssh you@spare-laptop.local'
]

export function JetHome(): React.JSX.Element {
  const [focus, setFocus] = useState<JetFocus>(null)
  const [typed, setTyped] = useState(COMMANDS[0])
  const [toast, setToast] = useState('')
  const [error, setError] = useState('')
  const toastTimer = useRef<number | null>(null)
  const apiRef = useRef<JetSceneApi | null>(null)
  const tipRef = useRef<HTMLDivElement | null>(null)

  // Typed command loop (React Bits: Text Type)
  useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    let w = 0
    let i = COMMANDS[0].length
    let dir = -1
    let timer = 0
    const tick = (): void => {
      const t = COMMANDS[w]
      i += dir
      setTyped(t.slice(0, Math.max(0, i)))
      if (dir < 0 && i <= 0) {
        dir = 1
        w = (w + 1) % COMMANDS.length
        timer = window.setTimeout(tick, 350)
        return
      }
      if (dir > 0 && i >= t.length) {
        dir = -1
        timer = window.setTimeout(tick, 2600)
        return
      }
      timer = window.setTimeout(tick, dir > 0 ? 55 + Math.random() * 45 : 26)
    }
    timer = window.setTimeout(tick, 2600)
    return () => window.clearTimeout(timer)
  }, [])

  useEffect(() => {
    return () => {
      if (toastTimer.current) window.clearTimeout(toastTimer.current)
    }
  }, [])

  function say(message: string): void {
    setToast(message)
    if (toastTimer.current) window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast(''), 2200)
  }

  const current = focus ? PARTS[focus] : null

  function handleSpotlight(e: ReactPointerEvent<HTMLDivElement>): void {
    const rect = e.currentTarget.getBoundingClientRect()
    e.currentTarget.style.setProperty('--mx', `${e.clientX - rect.left}px`)
    e.currentTarget.style.setProperty('--my', `${e.clientY - rect.top}px`)
  }

  return (
    <div className="jet-home">
      <DotGrid />
      <JetScene
        focus={focus}
        onPick={(part) => setFocus(part)}
        onError={setError}
        apiRef={apiRef}
        tipRef={tipRef}
      />

      <div className="cmd" role="img" aria-label={`Example command: ${COMMANDS[0]}`}>
        <span className="p" aria-hidden="true">
          $
        </span>{' '}
        <span aria-hidden="true">{typed}</span>
        <i className="caret" aria-hidden="true" />
      </div>

      <div className={`hint${focus ? ' off' : ''}`}>
        Click a part of the jet to see what you can add
      </div>

      <aside className={`card${current ? ' on' : ''}`} aria-live="polite" aria-hidden={!current}>
        <i className="back" />
        <i className="edge tl" />
        <i className="edge tr" />
        <i className="edge bl" />
        <i className="edge br" />
        <div className="face" onPointerMove={handleSpotlight}>
          {focus && <IsoIcon kind={focus} key={focus} />}
          <div className="eyebrow">Provision</div>
          <h2>{current?.t ?? ''}</h2>
          <p>{current?.d ?? ''}</p>
          <div className="rec" hidden={!current}>
            <small>Suggested host</small>
            <div className="recrow">
              <b>{current?.h ?? ''}</b>
              <button
                className="link"
                type="button"
                onClick={() => say('Choosing a host is the next screen to design.')}
              >
                Change
              </button>
            </div>
            <small>{current?.hr ?? ''}</small>
          </div>
          <button
            className="primary"
            type="button"
            onClick={() => current && say(`${current.t} setup is the next screen to design.`)}
          >
            {current?.b ?? ''}
          </button>
        </div>
      </aside>

      <div className="chips jetui" role="group" aria-label="Jet parts">
        {CHIPS.map((chip) => (
          <button
            key={chip.label}
            type="button"
            aria-pressed={focus === chip.key}
            onClick={() => setFocus(chip.key)}
          >
            {chip.label}
          </button>
        ))}
      </div>

      <div className={`toast${toast ? ' show' : ''}`} role="status">
        {toast}
      </div>

      <div className="tip" ref={tipRef} />

      {error && <div className="err">{error}</div>}
    </div>
  )
}
