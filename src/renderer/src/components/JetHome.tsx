import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { DotGrid } from './DotGrid'
import { JetScene, type JetSceneApi } from './JetScene'
import { PARTS, type JetFocus } from './jetData'
import './jet-home.css'

const CHIPS: { key: JetFocus; label: string }[] = [
  { key: null, label: 'Whole jet' },
  { key: 'body', label: 'Containers' },
  { key: 'left', label: 'Databases' },
  { key: 'right', label: 'File storage' }
]

export function JetHome(): React.JSX.Element {
  const [focus, setFocus] = useState<JetFocus>(null)
  const [toast, setToast] = useState('')
  const [error, setError] = useState('')
  const toastTimer = useRef<number | null>(null)
  const apiRef = useRef<JetSceneApi | null>(null)
  const tipRef = useRef<HTMLDivElement | null>(null)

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

      <div className={`hint${focus ? ' off' : ''}`}>
        Click a part of the jet to see what you can add
      </div>

      <aside className={`card${current ? ' on' : ''}`} aria-live="polite" aria-hidden={!current}>
        <div className="face" onPointerMove={handleSpotlight}>
          <div className="copy">
            <div className="eyebrow">Provision</div>
            <h2>{current?.t ?? ''}</h2>
            <p>{current?.d ?? ''}</p>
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
