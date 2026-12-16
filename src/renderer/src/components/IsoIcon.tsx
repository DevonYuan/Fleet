import type { JetPart } from './jetData'

const C = 0.866

function pt(cx: number, cy: number, x: number, y: number, z: number): string {
  return `${(cx + (x - y) * C).toFixed(1)} ${(cy + (x + y) / 2 - z).toFixed(1)}`
}

function seg(a: string, b: string): string {
  return `M${a}L${b}`
}

function box(
  cx: number,
  cy: number,
  x: number,
  y: number,
  z: number,
  w: number,
  d: number,
  h: number,
  inset?: number
): { v: string[]; h: string[] } {
  const P = (a: number, b: number, c: number): string => pt(cx, cy, a, b, c)
  const x1 = x + w
  const y1 = y + d
  const z1 = z + h
  const v: string[] = []
  const hd: string[] = []
  v.push(
    seg(P(x, y, z1), P(x1, y, z1)),
    seg(P(x1, y, z1), P(x1, y1, z1)),
    seg(P(x1, y1, z1), P(x, y1, z1)),
    seg(P(x, y1, z1), P(x, y, z1))
  )
  v.push(
    seg(P(x1, y, z), P(x1, y, z1)),
    seg(P(x1, y1, z), P(x1, y1, z1)),
    seg(P(x, y1, z), P(x, y1, z1))
  )
  v.push(seg(P(x1, y, z), P(x1, y1, z)), seg(P(x1, y1, z), P(x, y1, z)))
  hd.push(seg(P(x, y, z), P(x1, y, z)), seg(P(x, y, z), P(x, y1, z)), seg(P(x, y, z), P(x, y, z1)))
  if (inset) {
    const i = inset
    v.push(
      seg(P(x + i, y + i, z1), P(x1 - i, y + i, z1)),
      seg(P(x1 - i, y + i, z1), P(x1 - i, y1 - i, z1)),
      seg(P(x1 - i, y1 - i, z1), P(x + i, y1 - i, z1)),
      seg(P(x + i, y1 - i, z1), P(x + i, y + i, z1))
    )
  }
  return { v, h: hd }
}

function cyl(): { v: string[]; h: string[] } {
  const cx = 32
  const rx = 22
  const ry = 12
  const top = 13
  const gap = 11
  const v: string[] = []
  const hd: string[] = []
  v.push(
    `M${cx - rx} ${top}A${rx} ${ry} 0 1 0 ${cx + rx} ${top}A${rx} ${ry} 0 1 0 ${cx - rx} ${top}`
  )
  const bot = top + gap * 3
  v.push(
    seg(`${cx - rx} ${top}`, `${cx - rx} ${bot}`),
    seg(`${cx + rx} ${top}`, `${cx + rx} ${bot}`)
  )
  for (let k = 1; k <= 3; k++) {
    const y = top + gap * k
    v.push(`M${cx - rx} ${y}A${rx} ${ry} 0 0 0 ${cx + rx} ${y}`)
  }
  hd.push(`M${cx - rx} ${bot}A${rx} ${ry} 0 0 1 ${cx + rx} ${bot}`)
  return { v, h: hd }
}

function bodyIcon(): { v: string[]; h: string[] } {
  const a = box(26, 26, 0, 0, 0, 34, 20, 18)
  const v = a.v.slice()
  ;[0.25, 0.5, 0.75].forEach((f) => {
    v.push(seg(pt(26, 26, 34 * f, 20, 0), pt(26, 26, 34 * f, 20, 18)))
  })
  return { v, h: a.h }
}

const ICONS: Record<JetPart, () => { v: string[]; h: string[] }> = {
  body: bodyIcon,
  left: cyl,
  right: () => box(32, 28, 0, 0, 0, 30, 30, 24, 5)
}

export function IsoIcon({ kind }: { kind: JetPart }): React.JSX.Element {
  const { v, h } = ICONS[kind]()
  return (
    <svg className="iso draw" viewBox="0 0 64 64" aria-hidden="true">
      <path className="h" d={h.join('')} />
      <path className="v" pathLength={1} d={v.join('')} />
    </svg>
  )
}
