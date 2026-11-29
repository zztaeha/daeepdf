// The one stop pipeline gradients share: the writer's shadings, COLR color lines and the canvas, all of
// which interpolate straight, given stops that paint as CSS (premultiplied) or SVG (straight) asks

export type RGBA = [number, number, number, number]
// [position, r, g, b, a], the color 0-1
export type Stop5 = [number, number, number, number, number]

const SAMPLES = 8

// premultiplied in sRGB, a fully transparent end keeping the other end's color; components 0-1 or 0-255 alike
export function mix(a: RGBA, b: RGBA, f: number): RGBA {
  const alpha = a[3] + (b[3] - a[3]) * f
  if (alpha <= 0) return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f, 0]
  const c = (k: number) => (a[k]! * a[3] + (b[k]! * b[3] - a[k]! * a[3]) * f) / alpha
  return [c(0), c(1), c(2), alpha]
}

const rgba = (s: Stop5): RGBA => [s[1], s[2], s[3], s[4]]
const sameColor = (a: Stop5, b: Stop5) => a[1] === b[1] && a[2] === b[2] && a[3] === b[3]

// Stops a straight painter paints as CSS's premultiplied interpolation: a transparent stop takes each
// neighbor's color (split in two where they differ), and a span whose alpha and color both change is sampled
export function premultiplied(stops: Stop5[]): Stop5[] {
  const before: Array<Stop5 | undefined> = [], after: Array<Stop5 | undefined> = []
  for (let i = 0, seen: Stop5 | undefined; i < stops.length; i++) { before[i] = seen; if (stops[i]![4] > 0) seen = stops[i] }
  for (let i = stops.length - 1, seen: Stop5 | undefined; i >= 0; i--) { after[i] = seen; if (stops[i]![4] > 0) seen = stops[i] }
  const out: Stop5[] = []
  for (const [i, st] of stops.entries()) {
    if (st[4] > 0) { out.push(st); continue }
    const left = before[i] ?? after[i], right = after[i] ?? before[i]
    if (!left || !right) { out.push(st); continue }
    out.push([st[0], left[1], left[2], left[3], 0])
    if (!sameColor(left, right)) out.push([st[0], right[1], right[2], right[3], 0])
  }
  const sampled: Stop5[] = []
  for (const [i, b] of out.entries()) {
    const a = out[i - 1]
    // up to a sample per 1/256 of the line: a 2,000-stop repeating gradient's spans, too small to see, get none
    const n = a ? Math.min(SAMPLES, Math.ceil((b[0] - a[0]) * 256)) : 0
    if (a && a[4] !== b[4] && !sameColor(a, b)) for (let k = 1; k < n; k++) sampled.push([a[0] + (b[0] - a[0]) * k / n, ...mix(rgba(a), rgba(b), k / n)])
    sampled.push(b)
  }
  return sampled
}

// The stops a gradient paints with over [0, 1]: positions kept from going back, a list running past either
// end cut there at the color it has there, and CSS's premultiplied interpolation unless straight (SVG)
export function paintStops(stops: Stop5[], straight: boolean): Stop5[] {
  let max = -Infinity
  const sp = stops.map(s => [max = Math.max(max, s[0]), s[1], s[2], s[3], s[4]] as Stop5)
  const between = (a: Stop5, b: Stop5, p: number): RGBA => {
    const f = (p - a[0]) / (b[0] - a[0]), A = rgba(a), B = rgba(b)
    return straight ? A.map((v, k) => v + (B[k]! - v) * f) as RGBA : mix(A, B, f)
  }
  const colorAt = (p: number): Stop5 => {
    const i = sp.findIndex(s => s[0] >= p)
    return [p, ...(i < 0 ? rgba(sp.at(-1)!) : i === 0 ? rgba(sp[0]!) : between(sp[i - 1]!, sp[i]!, p))]
  }
  const cut = sp.filter(s => s[0] >= 0 && s[0] <= 1)
  if (sp.length && sp[0]![0] < 0 && cut[0]?.[0] !== 0) cut.unshift(colorAt(0))
  if (sp.length && sp.at(-1)![0] > 1 && cut.at(-1)?.[0] !== 1) cut.push(colorAt(1))
  return straight ? cut : premultiplied(cut)
}
