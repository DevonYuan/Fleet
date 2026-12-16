import { useEffect, useRef } from 'react'

interface Dot {
  ox: number
  oy: number
  x: number
  y: number
  vx: number
  vy: number
}

export function DotGrid(): React.JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    const parent = canvas?.parentElement
    if (!canvas || !parent) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const GAP = 24
    const R = 80
    let dots: Dot[] = []
    let W = 0
    let H = 0
    let mx = -999
    let my = -999
    let cDot = '#d4d4d4'
    let cAcc = '#118d4f'
    let run = false
    let rafId = 0

    function colors(): void {
      const s = getComputedStyle(document.documentElement)
      cDot = s.getPropertyValue('--dot').trim() || cDot
      cAcc = s.getPropertyValue('--accent-strong').trim() || cAcc
    }

    function draw(step: boolean): void {
      ctx!.clearRect(0, 0, W, H)
      let live = false
      const g = new Path2D()
      const a = new Path2D()
      for (let i = 0; i < dots.length; i++) {
        const d = dots[i]
        if (step) {
          const dx = d.ox - mx
          const dy = d.oy - my
          const dist = Math.sqrt(dx * dx + dy * dy)
          if (dist < R && dist > 0.1) {
            const n = 1 - dist / R
            d.vx += (dx / dist) * n * 1.1
            d.vy += (dy / dist) * n * 1.1
          }
          d.vx += (d.ox - d.x) * 0.07
          d.vy += (d.oy - d.y) * 0.07
          d.vx *= 0.82
          d.vy *= 0.82
          d.x += d.vx
          d.y += d.vy
        }
        const off = Math.abs(d.x - d.ox) + Math.abs(d.y - d.oy)
        if (off > 0.05 || Math.abs(d.vx) + Math.abs(d.vy) > 0.05) live = true
        const P = off > 0.6 ? a : g
        P.moveTo(d.x + 1.3, d.y)
        P.arc(d.x, d.y, 1.3, 0, 6.2832)
      }
      ctx!.fillStyle = cDot
      ctx!.fill(g)
      ctx!.fillStyle = cAcc
      ctx!.fill(a)
      if (step && (live || mx > -900)) {
        rafId = requestAnimationFrame(() => draw(true))
      } else {
        run = false
      }
    }

    function wake(): void {
      if (!run && !reduce) {
        run = true
        rafId = requestAnimationFrame(() => draw(true))
      }
    }

    function build(): void {
      const r = Math.min(window.devicePixelRatio || 1, 2)
      W = parent!.clientWidth
      H = parent!.clientHeight
      if (W === 0 || H === 0) return
      canvas!.width = W * r
      canvas!.height = H * r
      ctx!.setTransform(r, 0, 0, r, 0, 0)
      dots = []
      for (let y = GAP / 2; y < H; y += GAP) {
        for (let x = GAP / 2; x < W; x += GAP) {
          dots.push({ ox: x, oy: y, x, y, vx: 0, vy: 0 })
        }
      }
      draw(false)
    }

    function onPointerMove(e: PointerEvent): void {
      const rect = canvas!.getBoundingClientRect()
      const x = e.clientX - rect.left
      const y = e.clientY - rect.top
      if (x < 0 || y < 0 || x > W || y > H) {
        mx = -999
        my = -999
      } else {
        mx = x
        my = y
      }
      wake()
    }

    function onPointerLeave(): void {
      mx = -999
      my = -999
      wake()
    }

    function onThemeChange(): void {
      colors()
      draw(false)
    }

    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener('change', onThemeChange)
    window.addEventListener('pointermove', onPointerMove)
    document.documentElement.addEventListener('pointerleave', onPointerLeave)

    const ro = new ResizeObserver(() => build())
    ro.observe(parent)

    colors()
    build()

    return () => {
      cancelAnimationFrame(rafId)
      ro.disconnect()
      mq.removeEventListener('change', onThemeChange)
      window.removeEventListener('pointermove', onPointerMove)
      document.documentElement.removeEventListener('pointerleave', onPointerLeave)
    }
  }, [])

  return <canvas ref={canvasRef} className="dots-canvas" aria-hidden="true" />
}
