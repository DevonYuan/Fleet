import { useEffect, useRef } from 'react'
import * as THREE from 'three'
import { JET_VIEWS, PART_KEYS, type JetFocus, type JetPart } from './jetData'

export interface JetSceneApi {
  setFocus: (part: JetFocus) => void
  setHover: (part: JetFocus) => void
}

interface JetSceneProps {
  focus: JetFocus
  onPick: (part: JetFocus) => void
  onError: (message: string) => void
  apiRef: React.RefObject<JetSceneApi | null>
  tipRef: React.RefObject<HTMLDivElement | null>
}

interface PartRuntime {
  g: THREE.Group
  m: THREE.MeshBasicMaterial
  lm: THREE.LineBasicMaterial
  col: THREE.Color
  glow: number
}

interface CameraTween {
  fp: THREE.Vector3
  ft: THREE.Vector3
  tp: THREE.Vector3
  tt: THREE.Vector3
  s: number
  d: number
}

export function JetScene({
  focus,
  onPick,
  onError,
  apiRef,
  tipRef
}: JetSceneProps): React.JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const focusRef = useRef<JetFocus>(focus)
  const onPickRef = useRef(onPick)
  const onErrorRef = useRef(onError)
  focusRef.current = focus
  onPickRef.current = onPick
  onErrorRef.current = onError

  useEffect(() => {
    const container = containerRef.current
    const canvas = canvasRef.current
    if (!container || !canvas) return

    let renderer: THREE.WebGLRenderer
    try {
      renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true })
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown error'
      onErrorRef.current(`The 3D view couldn’t start WebGL here (${message}).`)
      return
    }

    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const darkQuery = window.matchMedia('(prefers-color-scheme: dark)')

    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    renderer.setClearColor(0x000000, 0)

    const scene = new THREE.Scene()
    const cam = new THREE.PerspectiveCamera(38, 1, 0.1, 260)
    scene.add(new THREE.HemisphereLight(0xffffff, 0x6b7488, 0.95))
    const d1 = new THREE.DirectionalLight(0xffffff, 1.1)
    d1.position.set(4, 8, -5)
    scene.add(d1)
    const d2 = new THREE.DirectionalLight(0xffffff, 0.55)
    d2.position.set(-6, 2, 6)
    scene.add(d2)

    const jet = new THREE.Group()
    scene.add(jet)

    const bgc = new THREE.Color()
    const ink = new THREE.Color()
    const ACC = new THREE.Color()
    const ACCF = new THREE.Color(0x4dea9c)
    let dark = darkQuery.matches
    let BASE = dark ? 0.5 : 0.55

    const P = {} as Record<JetPart, PartRuntime>
    PART_KEYS.forEach((k) => {
      P[k] = {
        g: new THREE.Group(),
        m: new THREE.MeshBasicMaterial({
          color: bgc.clone(),
          side: THREE.DoubleSide,
          polygonOffset: true,
          polygonOffsetFactor: 1,
          polygonOffsetUnits: 1
        }),
        lm: new THREE.LineBasicMaterial({ color: ink.clone(), transparent: true, opacity: BASE }),
        col: ACC.clone(),
        glow: 0
      }
      jet.add(P[k].g)
    })

    function applyTheme(): void {
      dark = darkQuery.matches
      bgc.set(dark ? 0x0a0a0a : 0xffffff)
      ink.set(dark ? 0xe5e5e5 : 0x262626)
      ACC.set(dark ? 0x4dea9c : 0x118d4f)
      BASE = dark ? 0.5 : 0.55
      PART_KEYS.forEach((k) => {
        P[k].col.copy(ACC)
      })
    }
    applyTheme()

    function wing(k: JetPart, sign: number): void {
      const s = new THREE.Shape()
      s.moveTo(0, -2.2)
      s.lineTo(4.8, 1.9)
      s.lineTo(4, 1.1)
      s.lineTo(3.6, 2)
      s.lineTo(2.7, 1.3)
      s.lineTo(2.3, 2.2)
      s.lineTo(1.2, 1.5)
      s.lineTo(0.9, 2.3)
      s.lineTo(0, 1.6)
      s.closePath()
      const m = new THREE.Mesh(
        new THREE.ExtrudeGeometry(s, { depth: 0.12, bevelEnabled: false }),
        P[k].m
      )
      m.rotation.x = Math.PI / 2
      m.position.y = -0.05
      const w = new THREE.Group()
      w.add(m)
      const l = new THREE.Mesh(
        new THREE.SphereGeometry(0.08, 10, 8),
        new THREE.MeshBasicMaterial({ color: ACC.getHex() })
      )
      l.position.set(4.65, -0.06, 1.75)
      l.userData.blink = 1
      w.add(l)
      w.scale.x = sign
      P[k].g.add(w)
    }
    wing('left', -1)
    wing('right', 1)

    const B = P.body
    const pts = [
      [0, -3],
      [0.42, -3],
      [0.5, -2.6],
      [0.56, -1],
      [0.6, 0.3],
      [0.5, 1.6],
      [0.3, 2.7],
      [0.12, 3.3],
      [0, 3.65]
    ].map((a) => new THREE.Vector2(a[0], a[1]))
    const fus = new THREE.Mesh(new THREE.LatheGeometry(pts, 16), B.m)
    fus.rotation.x = -Math.PI / 2
    fus.scale.set(1.5, 1, 0.45)
    B.g.add(fus)
    const can = new THREE.Mesh(new THREE.SphereGeometry(1, 12, 6), B.m)
    can.scale.set(0.32, 0.2, 1)
    can.position.set(0, 0.2, -1.5)
    B.g.add(can)

    ;[-1, 1].forEach((s) => {
      const c = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 1.6, 8), B.m)
      c.rotation.x = Math.PI / 2
      c.position.set(s * 1.1, -0.04, -2.6)
      B.g.add(c)
      const f = new THREE.Mesh(new THREE.BoxGeometry(0.06, 1.2, 1.3), B.m)
      f.position.set(s * 0.8, 0.55, 2.1)
      f.rotation.z = -s * 0.4
      B.g.add(f)
      const n = new THREE.Mesh(new THREE.CylinderGeometry(0.27, 0.21, 0.5, 12), B.m)
      n.rotation.x = Math.PI / 2
      n.position.set(s * 0.24, 0, 3.05)
      B.g.add(n)
      const fl = new THREE.Mesh(
        new THREE.ConeGeometry(0.2, 1.3, 8),
        new THREE.MeshBasicMaterial({ color: 0xff9b2f, wireframe: true })
      )
      fl.rotation.x = Math.PI / 2
      fl.position.set(s * 0.24, 0, 3.7)
      fl.userData.flame = 1
      B.g.add(fl)
    })

    const meshes: THREE.Mesh[] = []
    PART_KEYS.forEach((k) => {
      const list: THREE.Mesh[] = []
      P[k].g.traverse((o) => {
        const mesh = o as THREE.Mesh
        if (mesh.isMesh && !mesh.userData.flame && !mesh.userData.blink) {
          mesh.userData.part = k
          list.push(mesh)
        }
      })
      list.forEach((o) => {
        meshes.push(o)
        const edges = new THREE.EdgesGeometry(
          o.geometry,
          o.geometry.type === 'ExtrudeGeometry' ? 15 : 1
        )
        o.add(new THREE.LineSegments(edges, P[k].lm))
      })
    })

    const V = JET_VIEWS
    let cp = new THREE.Vector3().fromArray(V.home.p)
    let ct = new THREE.Vector3().fromArray(V.home.t)
    let tw: CameraTween | null = null
    let focusK: JetFocus = focusRef.current
    let hoverK: JetFocus = null
    let idle = 1

    const api: JetSceneApi = {
      setFocus(k: JetFocus): void {
        focusK = k
        const v = V[k ?? 'home']
        tw = {
          fp: cp.clone(),
          ft: ct.clone(),
          tp: new THREE.Vector3().fromArray(v.p),
          tt: new THREE.Vector3().fromArray(v.t),
          s: performance.now(),
          d: reduce ? 1 : 1300
        }
      },
      setHover(k: JetFocus): void {
        hoverK = k
      }
    }
    apiRef.current = api
    api.setFocus(focusRef.current)

    const ray = new THREE.Raycaster()
    const mv = new THREE.Vector2()
    const tip = tipRef.current

    function pick(e: PointerEvent): JetPart | null {
      const b = canvas!.getBoundingClientRect()
      mv.set(((e.clientX - b.left) / b.width) * 2 - 1, -((e.clientY - b.top) / b.height) * 2 + 1)
      ray.setFromCamera(mv, cam)
      const h = ray.intersectObjects(meshes, false)[0]
      return h ? ((h.object.userData.part as JetPart | undefined) ?? null) : null
    }

    function onPointerMove(e: PointerEvent): void {
      hoverK = pick(e)
      canvas!.style.cursor = hoverK ? 'pointer' : 'default'
      if (tip) {
        if (hoverK && hoverK !== focusK) {
          tip.textContent = hoverK === 'body' ? 'Containers' : hoverK === 'left' ? 'Databases' : 'File storage'
          const rect = container!.getBoundingClientRect()
          tip.style.left = `${e.clientX - rect.left + 14}px`
          tip.style.top = `${e.clientY - rect.top + 14}px`
          tip.style.opacity = '1'
        } else {
          tip.style.opacity = '0'
        }
      }
    }

    function onPointerLeave(): void {
      hoverK = null
      if (tip) tip.style.opacity = '0'
    }

    function onClick(e: MouseEvent): void {
      const k = pick(e as unknown as PointerEvent)
      if (k) {
        onPickRef.current(k)
      } else if (focusK) {
        onPickRef.current(null)
      }
    }

    canvas.addEventListener('pointermove', onPointerMove)
    canvas.addEventListener('pointerleave', onPointerLeave)
    canvas.addEventListener('click', onClick)

    let width = 1
    let height = 1
    function resize(): void {
      width = Math.max(1, container!.clientWidth)
      height = Math.max(1, container!.clientHeight)
      renderer.setSize(width, height, false)
      cam.aspect = width / height
      cam.fov = width / height < 0.8 ? 62 : 38
      cam.updateProjectionMatrix()
    }
    const ro = new ResizeObserver(resize)
    ro.observe(container)
    resize()

    darkQuery.addEventListener('change', applyTheme)

    let rafId = 0
    let lift = 0
    const BASE_Y = -0.35
    function frame(now: number): void {
      rafId = requestAnimationFrame(frame)

      if (tw) {
        const u = Math.min(1, (now - tw.s) / tw.d)
        const e = u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2
        cp.lerpVectors(tw.fp, tw.tp, e)
        ct.lerpVectors(tw.ft, tw.tt, e)
        if (u >= 1) tw = null
      }

      cam.position.copy(cp)
      cam.lookAt(ct)
      cam.updateMatrixWorld()

      idle += ((focusK ? 0.2 : 1) - idle) * 0.05
      lift += ((focusK ? 1.4 : 0) - lift) * 0.07
      const a = reduce ? 0 : idle
      jet.position.y = BASE_Y + lift + Math.sin(now * 0.0012) * 0.14 * a
      jet.rotation.z = Math.sin(now * 0.0009) * 0.045 * a
      jet.rotation.y = Math.sin(now * 0.0005) * 0.1 * a

      PART_KEYS.forEach((k) => {
        const p = P[k]
        const t = hoverK === k || focusK === k ? 1 : 0
        p.glow += (t - p.glow) * 0.15
        p.lm.color.copy(ink).lerp(p.col, p.glow)
        p.lm.opacity = BASE + (0.95 - BASE) * p.glow
        p.m.color.copy(bgc).lerp(ACCF, p.glow * (dark ? 0.1 : 0.2))
      })

      jet.traverse((o) => {
        if (o.userData.flame) {
          o.scale.y = reduce ? 1 : 1 + Math.sin(now * 0.05 + o.position.x * 9) * 0.15
        }
        if (o.userData.blink) {
          o.visible = reduce || Math.floor(now / 500) % 2 === 0
        }
      })

      renderer.render(scene, cam)
    }
    rafId = requestAnimationFrame(frame)

    return () => {
      cancelAnimationFrame(rafId)
      ro.disconnect()
      darkQuery.removeEventListener('change', applyTheme)
      canvas.removeEventListener('pointermove', onPointerMove)
      canvas.removeEventListener('pointerleave', onPointerLeave)
      canvas.removeEventListener('click', onClick)
      if (apiRef.current === api) apiRef.current = null
      renderer.dispose()
    }
  }, [apiRef, tipRef])

  useEffect(() => {
    apiRef.current?.setFocus(focus)
  }, [focus, apiRef])

  return (
    <div ref={containerRef} className="jet-canvas-wrap">
      <canvas ref={canvasRef} className="jet-canvas" aria-label="3D fighter jet. Click a part to focus it." />
    </div>
  )
}
