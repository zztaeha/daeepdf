import { isWordSeparator, runAdvance, shapeInDirection } from '../writer/index.js'
import { MAX_DOC_OUTLINE_WORK, subsetOutlines, type Outline } from '../writer/outlines.js'
import type { PathSeg, TextCommand } from '../shared/index.js'

// The glyph outlines a capture's skip-ink reads, in thousandths of the em (y up): each font's from engine copies of
// only the glyphs asked for, under one outline budget
export class InkOutlines {
  private readonly fonts = new Map<string, Map<number, Outline | null>>()
  private readonly work = { outline: 0 }

  of(run: TextCommand, gids: ArrayLike<number>): ((gid: number) => Outline | null) | null {
    const font = { fontName: run.font, style: run.style, weight: run.weight, variations: run.variations ?? '' }
    const key = `${font.fontName}|${font.style}|${font.weight}|${font.variations}`
    let known = this.fonts.get(key)
    if (!known) this.fonts.set(key, known = new Map())
    const missing = [...new Set(Array.from(gids))].filter(g => !known.has(g)).sort((a, b) => a - b)
    if (missing.length) {
      if (this.work.outline >= MAX_DOC_OUTLINE_WORK) return null
      let copy: ReturnType<typeof subsetOutlines> = null
      try { copy = subsetOutlines(font, Uint16Array.from(missing), 1000, this.work) } catch { /* no outlines */ }
      for (const gid of missing) {
        if (this.work.outline >= MAX_DOC_OUTLINE_WORK) return null
        let outline: Outline | null = null
        try { outline = copy?.read(gid) ?? null } catch { /* too complex to read */ }
        known.set(gid, outline && copy!.upem !== 1000 ? scaled(outline, 1000 / copy!.upem) : outline)
      }
    }
    return gid => known.get(gid) ?? null
  }
}

const scaled = (o: Outline, k: number): Outline =>
  o.map(c => ({ start: [c.start[0] * k, c.start[1] * k], segs: c.segs.map(s => s.map(v => v * k)) }))

// Where runs' glyphs, placed as the writer places them, have ink between top and bottom (pt, y down): x ranges widened
// by pad, sorted and merged, as Chrome's skip-ink finds them; null when the outlines can't be read (the line is whole)
export function inkGaps(ink: InkOutlines, runs: TextCommand[], top: number, bottom: number, pad: number): [number, number][] | null {
  const gaps: [number, number][] = []
  for (const run of runs) {
    const font = { fontName: run.font, style: run.style, weight: run.weight, variations: run.variations ?? '' }
    const shaped = shapeInDirection(run.text, font, run.direction !== 'rtl', run.features, run.bidi)
    if (!shaped?.glyphs.length) continue
    const outline = ink.of(run, shaped.glyphs)
    if (!outline) return null
    const k = run.size / 1000, chars = [...run.text]
    // a synthetic bold glyph's em/32 stroke reaches em/64 past its outline (a text stroke isn't ink here, as in Chrome)
    const grow = run.bold ? run.size / 64 : 0
    const lo = (run.y - bottom - grow) / k, hi = (run.y - top + grow) / k
    let x = run.direction === 'rtl'
      ? run.x + run.maxWidth - runAdvance(run.text, run.font, run.style, run.weight, font.variations, run.size, run.letterSpacing, run.wordSpacing, run.features, run.bidi)
      : run.x
    for (let i = 0; i < shaped.glyphs.length; i++) {
      const o = outline(shaped.glyphs[i]!), span = o && bandSpan(o, lo, hi, run.skew ?? 0)
      if (span) gaps.push([x + span[0] * k - grow - pad, x + span[1] * k + grow + pad])
      x += shaped.advances[i]! * k + (run.letterSpacing ?? 0) + (run.wordSpacing && isWordSeparator(chars[shaped.clusters[i]!]) ? run.wordSpacing : 0)
    }
  }
  gaps.sort((a, b) => a[0] - b[0])
  const merged: [number, number][] = []
  for (const g of gaps) {
    const last = merged.at(-1)
    if (last && g[0] <= last[1]) last[1] = Math.max(last[1], g[1])
    else merged.push([...g])
  }
  return merged
}

// A run's glyphs as one path in pt (y down), placed as the writer places them, moved by (dx, dy); null when the
// outlines can't be read
export function runPath(ink: InkOutlines, run: TextCommand, dx: number, dy: number): PathSeg[] | null {
  const font = { fontName: run.font, style: run.style, weight: run.weight, variations: run.variations ?? '' }
  const shaped = shapeInDirection(run.text, font, run.direction !== 'rtl', run.features, run.bidi)
  if (!shaped) return null
  const outline = shaped.glyphs.length ? ink.of(run, shaped.glyphs) : () => null
  if (!outline) return null
  const k = run.size / 1000, chars = [...run.text], skew = run.skew ?? 0, ops: PathSeg[] = [], y = run.y + dy
  let x = dx + (run.direction === 'rtl'
    ? run.x + run.maxWidth - runAdvance(run.text, run.font, run.style, run.weight, font.variations, run.size, run.letterSpacing, run.wordSpacing, run.features, run.bidi)
    : run.x)
  for (let i = 0; i < shaped.glyphs.length; i++) {
    const at = (gx: number, gy: number) => [x + (gx + skew * gy) * k, y - gy * k]
    for (const c of outline(shaped.glyphs[i]!) ?? []) {
      ops.push({ op: 'm', args: at(c.start[0], c.start[1]) })
      for (const s of c.segs) ops.push(s.length === 2 ? { op: 'l', args: at(s[0]!, s[1]!) } : { op: 'c', args: [...at(s[0]!, s[1]!), ...at(s[2]!, s[3]!), ...at(s[4]!, s[5]!)] })
      ops.push({ op: 'h', args: [] })
    }
    x += shaped.advances[i]! * k + (run.letterSpacing ?? 0) + (run.wordSpacing && isWordSeparator(chars[shaped.clusters[i]!]) ? run.wordSpacing : 0)
  }
  return ops
}

// Steps a cubic is drawn in to find where it crosses the band
const CUBIC_STEPS = 16

// The x extent of an outline's parts between heights lo and hi (y up), x leaning by skew per unit of height; null
// when nothing of it lies between
function bandSpan(o: Outline, lo: number, hi: number, skew: number): [number, number] | null {
  let min = Infinity, max = -Infinity
  const at = (x: number, y: number) => { const lx = x + skew * y; if (lx < min) min = lx; if (lx > max) max = lx }
  // a segment's part between lo and hi, which reaches furthest at its ends
  const line = (x0: number, y0: number, x1: number, y1: number) => {
    const dy = y1 - y0
    let t0 = 0, t1 = 1
    if (dy === 0) { if (y0 < lo || y0 > hi) return } else {
      const a = (lo - y0) / dy, b = (hi - y0) / dy
      t0 = Math.max(0, Math.min(a, b)); t1 = Math.min(1, Math.max(a, b))
      if (t0 > t1) return
    }
    at(x0 + (x1 - x0) * t0, y0 + dy * t0)
    at(x0 + (x1 - x0) * t1, y0 + dy * t1)
  }
  for (const c of o) {
    let [px, py] = c.start
    for (const s of c.segs) {
      if (s.length === 2) { line(px, py, s[0]!, s[1]!); [px, py] = [s[0]!, s[1]!]; continue }
      const [x1, y1, x2, y2, x3, y3] = s as [number, number, number, number, number, number]
      // a cubic stays within its control points' heights
      if (Math.max(py, y1, y2, y3) >= lo && Math.min(py, y1, y2, y3) <= hi) {
        let qx = px, qy = py
        for (let k = 1; k <= CUBIC_STEPS; k++) {
          const t = k / CUBIC_STEPS, u = 1 - t
          const x = u * u * u * px + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3
          const y = u * u * u * py + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3
          line(qx, qy, x, y); qx = x; qy = y
        }
      }
      ;[px, py] = [x3, y3]
    }
    line(px, py, c.start[0], c.start[1])
  }
  return min <= max ? [min, max] : null
}
