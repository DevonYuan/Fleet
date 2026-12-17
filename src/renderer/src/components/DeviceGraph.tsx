import { useEffect, useRef } from 'react'
import * as THREE from 'three'
import type { PairedDevice } from '@shared/types'

interface DeviceGraphProps {
  labelRef: React.RefObject<HTMLDivElement | null>
  pairedDevices?: PairedDevice[]
  onDeviceClick?: (device: PairedDevice) => void
}

export function DeviceGraph({
  labelRef,
  pairedDevices,
  onDeviceClick
}: DeviceGraphProps): React.JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const labelsRef = useRef<HTMLDivElement>(null)
  const syncDevicesRef = useRef<((devices: PairedDevice[]) => void) | null>(null)
  const devicePositionsRef = useRef<THREE.Vector3[]>([])
  const onDeviceClickRef = useRef(onDeviceClick)
  onDeviceClickRef.current = onDeviceClick

  useEffect(() => {
    const container = containerRef.current
    const canvas = canvasRef.current
    if (!container || !canvas) return

    let renderer: THREE.WebGLRenderer
    try {
      renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true })
    } catch {
      return
    }

    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const darkQuery = window.matchMedia('(prefers-color-scheme: dark)')

    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    renderer.setClearColor(0x000000, 0)

    const scene = new THREE.Scene()
    const cam = new THREE.PerspectiveCamera(38, 1, 0.1, 260)

    const bgc = new THREE.Color()
    const ink = new THREE.Color()
    const acc = new THREE.Color()

    function applyTheme(): void {
      const dark = darkQuery.matches
      bgc.set(dark ? 0x0a0a0a : 0xffffff)
      ink.set(dark ? 0xe5e5e5 : 0x262626)
      acc.set(dark ? 0x4dea9c : 0x118d4f)
      fillMat.color.copy(bgc)
      lineMat.color.copy(acc)
      ringMat.color.copy(ink)
      deviceFillMat.color.copy(bgc)
      deviceLineMat.color.copy(acc)
      linkMat.color.copy(acc)
    }

    const node = new THREE.Group()
    scene.add(node)

    const NODE_RADIUS = 1.5
    const nodeGeo = new THREE.IcosahedronGeometry(NODE_RADIUS, 0)
    const fillMat = new THREE.MeshBasicMaterial({
      color: bgc.clone(),
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1
    })
    const lineMat = new THREE.LineBasicMaterial({
      color: acc.clone(),
      transparent: true,
      opacity: 0.9
    })
    const ringMat = new THREE.LineDashedMaterial({
      color: ink.clone(),
      dashSize: 0.4,
      gapSize: 0.5,
      transparent: true,
      opacity: 0.18
    })

    const DEVICE_NODE_RADIUS = 0.85
    const DEVICE_ORBIT_RADIUS = 8.5
    const deviceGeo = new THREE.IcosahedronGeometry(DEVICE_NODE_RADIUS, 0)
    const deviceEdgesGeo = new THREE.EdgesGeometry(deviceGeo, 15)
    const deviceFillMat = new THREE.MeshBasicMaterial({
      color: bgc.clone(),
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1
    })
    const deviceLineMat = new THREE.LineBasicMaterial({
      color: acc.clone(),
      transparent: true,
      opacity: 0.95
    })
    const linkMat = new THREE.LineDashedMaterial({
      color: acc.clone(),
      dashSize: 0.35,
      gapSize: 0.3,
      transparent: true,
      opacity: 0.55
    })

    const deviceGroup = new THREE.Group()
    scene.add(deviceGroup)
    const devicePositions: THREE.Vector3[] = []
    const deviceMeshes: THREE.Mesh[] = []

    function syncDevices(devices: PairedDevice[]): void {
      for (const child of [...deviceGroup.children]) {
        deviceGroup.remove(child)
        const geometry = child.userData.linkGeometry as THREE.BufferGeometry | undefined
        if (geometry) geometry.dispose()
      }
      devicePositions.length = 0
      deviceMeshes.length = 0

      const count = devices.length
      if (count === 0) return

      devices.forEach((device, index) => {
        const angle = (index / count) * Math.PI * 2 + Math.PI / 4
        const position = new THREE.Vector3(
          Math.cos(angle) * DEVICE_ORBIT_RADIUS,
          0,
          Math.sin(angle) * DEVICE_ORBIT_RADIUS
        )
        devicePositions.push(position)

        const fill = new THREE.Mesh(deviceGeo, deviceFillMat)
        fill.position.copy(position)
        fill.userData.device = device
        deviceMeshes.push(fill)
        const edges = new THREE.LineSegments(deviceEdgesGeo, deviceLineMat)
        edges.position.copy(position)
        deviceGroup.add(fill, edges)

        const start = position.clone().normalize().multiplyScalar(NODE_RADIUS + 0.1)
        const linkGeo = new THREE.BufferGeometry().setFromPoints([start, position])
        const link = new THREE.Line(linkGeo, linkMat)
        link.userData.linkGeometry = linkGeo
        link.userData.deviceId = device.id
        link.computeLineDistances()
        deviceGroup.add(link)
      })
    }

    const fill = new THREE.Mesh(nodeGeo, fillMat)
    node.add(fill)
    node.add(new THREE.LineSegments(new THREE.EdgesGeometry(nodeGeo, 15), lineMat))

    const rings: THREE.LineLoop[] = []
    ;[6, 12, 18].forEach((radius) => {
      const points: THREE.Vector3[] = []
      for (let i = 0; i < 96; i += 1) {
        const a = (i / 96) * Math.PI * 2
        points.push(new THREE.Vector3(Math.cos(a) * radius, 0, Math.sin(a) * radius))
      }
      const ring = new THREE.LineLoop(
        new THREE.BufferGeometry().setFromPoints(points),
        ringMat
      )
      ring.computeLineDistances()
      rings.push(ring)
      scene.add(ring)
    })

    applyTheme()

    devicePositionsRef.current = devicePositions
    syncDevicesRef.current = syncDevices

    const target = new THREE.Vector3(0, 0, 0)
    const camPos = new THREE.Vector3()
    let yaw = Math.PI
    let pitch = 0.14
    let radius = 26
    let targetYaw = yaw
    let targetPitch = pitch
    let targetRadius = radius
    let lastInteraction = performance.now()
    let drag: { x: number; y: number } | null = null

    function clampPitch(value: number): number {
      return Math.max(-1.3, Math.min(1.3, value))
    }

    let dragDistance = 0

    function onPointerDown(e: PointerEvent): void {
      drag = { x: e.clientX, y: e.clientY }
      dragDistance = 0
      lastInteraction = performance.now()
      try {
        canvas!.setPointerCapture(e.pointerId)
      } catch {
        // Pointer capture is optional.
      }
      canvas!.style.cursor = 'grabbing'
    }

    function onPointerMove(e: PointerEvent): void {
      if (!drag) return
      const dx = e.clientX - drag.x
      const dy = e.clientY - drag.y
      drag.x = e.clientX
      drag.y = e.clientY
      dragDistance += Math.abs(dx) + Math.abs(dy)
      lastInteraction = performance.now()
      targetYaw -= dx * 0.006
      targetPitch = clampPitch(targetPitch + dy * 0.006)
    }

    function endDrag(e: PointerEvent): void {
      if (!drag) return
      const wasClick = e.type === 'pointerup' && dragDistance < 5
      drag = null
      try {
        canvas!.releasePointerCapture(e.pointerId)
      } catch {
        // Pointer capture is optional.
      }
      canvas!.style.cursor = 'grab'
      if (wasClick) {
        pickDevice(e.clientX, e.clientY)
      }
    }

    function onWheel(e: WheelEvent): void {
      e.preventDefault()
      lastInteraction = performance.now()
      targetRadius = Math.max(9, Math.min(54, targetRadius * Math.exp(e.deltaY * 0.0012)))
    }

    canvas.addEventListener('pointerdown', onPointerDown)
    canvas.addEventListener('pointermove', onPointerMove)
    canvas.addEventListener('pointerup', endDrag)
    canvas.addEventListener('pointercancel', endDrag)
    canvas.addEventListener('wheel', onWheel, { passive: false })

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

    const projected = new THREE.Vector3()
    const raycaster = new THREE.Raycaster()
    const pointerNdc = new THREE.Vector2()
    let rafId = 0

    function pickDevice(clientX: number, clientY: number): void {
      const rect = canvas!.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) return
      pointerNdc.set(
        ((clientX - rect.left) / rect.width) * 2 - 1,
        -((clientY - rect.top) / rect.height) * 2 + 1
      )
      raycaster.setFromCamera(pointerNdc, cam)
      const hits = raycaster.intersectObjects(deviceMeshes, false)
      const device = hits[0]?.object.userData.device as PairedDevice | undefined
      if (device) onDeviceClickRef.current?.(device)
    }

    function frame(now: number): void {
      rafId = requestAnimationFrame(frame)

      if (!drag && !reduce && now - lastInteraction > 3500) {
        targetYaw += 0.0006
      }

      const k = reduce ? 1 : 0.12
      yaw += (targetYaw - yaw) * k
      pitch += (targetPitch - pitch) * k
      radius += (targetRadius - radius) * k

      const c = Math.cos(pitch)
      camPos.set(
        target.x + radius * Math.sin(yaw) * c,
        target.y + radius * Math.sin(pitch),
        target.z + radius * Math.cos(yaw) * c
      )
      cam.position.copy(camPos)
      cam.lookAt(target)
      cam.updateMatrixWorld()

      node.rotation.y += reduce ? 0 : 0.004

      const label = labelRef.current
      if (label) {
        projected.copy(target).project(cam)
        const sx = (projected.x * 0.5 + 0.5) * width
        const sy = (-projected.y * 0.5 + 0.5) * height
        const dist = camPos.distanceTo(target)
        const px = height / (2 * Math.max(dist, 0.1) * Math.tan((cam.fov * Math.PI) / 360))
        const radiusPx = NODE_RADIUS * px
        label.style.transform = `translate(${sx.toFixed(1)}px, ${(sy + radiusPx + 14).toFixed(1)}px) translateX(-50%)`
      }

      const labels = labelsRef.current
      if (labels) {
        const positions = devicePositionsRef.current
        for (let i = 0; i < labels.children.length; i += 1) {
          const el = labels.children[i] as HTMLElement
          const position = positions[i]
          if (!position) {
            el.style.opacity = '0'
            continue
          }
          projected.copy(position).project(cam)
          if (projected.z > 1) {
            el.style.opacity = '0'
            continue
          }
          el.style.opacity = '1'
          const sx = (projected.x * 0.5 + 0.5) * width
          const sy = (-projected.y * 0.5 + 0.5) * height
          const dist = camPos.distanceTo(position)
          const px = height / (2 * Math.max(dist, 0.1) * Math.tan((cam.fov * Math.PI) / 360))
          const radiusPx = DEVICE_NODE_RADIUS * px
          el.style.transform = `translate(${sx.toFixed(1)}px, ${(sy + radiusPx + 10).toFixed(1)}px) translateX(-50%)`
        }
      }

      renderer.render(scene, cam)
    }

    rafId = requestAnimationFrame(frame)

    return () => {
      cancelAnimationFrame(rafId)
      ro.disconnect()
      darkQuery.removeEventListener('change', applyTheme)
      canvas.removeEventListener('pointerdown', onPointerDown)
      canvas.removeEventListener('pointermove', onPointerMove)
      canvas.removeEventListener('pointerup', endDrag)
      canvas.removeEventListener('pointercancel', endDrag)
      canvas.removeEventListener('wheel', onWheel)
      nodeGeo.dispose()
      fillMat.dispose()
      lineMat.dispose()
      ringMat.dispose()
      rings.forEach((ring) => ring.geometry.dispose())
      for (const child of [...deviceGroup.children]) {
        const geometry = child.userData.linkGeometry as THREE.BufferGeometry | undefined
        if (geometry) geometry.dispose()
      }
      deviceGeo.dispose()
      deviceEdgesGeo.dispose()
      deviceFillMat.dispose()
      deviceLineMat.dispose()
      linkMat.dispose()
      syncDevicesRef.current = null
      devicePositionsRef.current = []
      renderer.dispose()
    }
  }, [labelRef])

  useEffect(() => {
    syncDevicesRef.current?.(pairedDevices ?? [])
  }, [pairedDevices])

  return (
    <div className="graph-wrap" ref={containerRef}>
      <canvas
        className="graph-canvas"
        ref={canvasRef}
        aria-label="Fleet device graph. Drag to orbit and scroll to zoom."
      />
      <div className="graph-labels" ref={labelsRef} aria-hidden="true">
        {(pairedDevices ?? []).map((device) => (
          <div className="graph-device-label" key={device.id}>
            {device.name}
          </div>
        ))}
      </div>
    </div>
  )
}
