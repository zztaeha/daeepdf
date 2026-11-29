import type { ColorAlpha, BorderRadius, Corner, BoxShadow, Gradient, GradientStop, ConicGradient } from '../../shared/index.js'
import { anyRadius, clamp01, own, resolveRadius } from '../../shared/index.js'
import { PX_PER_PT } from '../types.js'
import { mix } from '../../writer/stops.js'

// keepZeroAlpha: a transparent gradient stop still counts (its color and position interpolate), where a transparent
// fill or border is nothing to paint (null)
export function parseColorAlpha(css: string, keepZeroAlpha = false): ColorAlpha | null {
  if (!css || css === 'transparent') return keepZeroAlpha ? [0, 0, 0, 0] : null
  const modern = parseColor4(css)
  if (modern) return modern[3] === 0 && !keepZeroAlpha ? null : modern
  return namedColor(css)
}

// CSS Color 4, the legacy comma syntax included: getComputedStyle keeps oklch(), color()
// and the rest as written, and an SVG paint attribute arrives as authored

const clamp255 = (v: number): number => Math.max(0, Math.min(255, Math.round(v * 255)))

// linear-light component to sRGB's transfer function
const gam = (v: number): number => v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055

function linearSrgbToBytes(r: number, g: number, b: number, a: number): ColorAlpha {
  return [clamp255(gam(r)), clamp255(gam(g)), clamp255(gam(b)), clamp255(a)]
}

// Ottosson's OKLab, via the cube of the LMS response
function oklabToLinearSrgb(L: number, aa: number, bb: number): [number, number, number] {
  const l = (L + 0.3963377774 * aa + 0.2158037573 * bb) ** 3
  const m = (L - 0.1055613458 * aa - 0.0638541728 * bb) ** 3
  const s = (L - 0.0894841775 * aa - 1.2914855480 * bb) ** 3
  return [
    +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ]
}

// A row-major 3x3 matrix applied to (r, g, b)
type Matrix = readonly [readonly number[], readonly number[], readonly number[]]
const apply = (M: Matrix, r: number, g: number, b: number): [number, number, number] =>
  M.map(([x = 0, y = 0, z = 0]) => x * r + y * g + z * b) as [number, number, number]

// CIE XYZ against D50 to linear sRGB, the Bradford adaptation to D65 folded in
const XYZ_D50: Matrix = [
  [3.1341359569958707, -1.6173863321612538, -0.4906619460083532],
  [-0.978795502912089, 1.9161404054726447, 0.03344273116131949],
  [0.07195537988411677, -0.2289768264158322, 1.4053400825966042],
]

// CIE Lab is defined against D50 in CSS
function labToLinearSrgb(L: number, aa: number, bb: number): [number, number, number] {
  const K = 24389 / 27, E = 216 / 24389
  const fy = (L + 16) / 116, fx = fy + aa / 500, fz = fy - bb / 200
  const f = (t: number, w: number) => (t ** 3 > E ? t ** 3 : (116 * t - 16) / K) * w
  return apply(XYZ_D50, f(fx, 0.9642956764295677), L > K * E ? ((L + 16) / 116) ** 3 : L / K, f(fz, 0.8251046025104602))
}

export function srgbToLinear(v: number): number {
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
}

// color()'s predefined spaces, as CSS Color 4's sample code converts them: each channel to linear light, then
// the space's primaries (and white, for D50 ones) to linear sRGB's, the matrices multiplied out
const XYZ_D65: Matrix = [
  [3.2409699419045213, -1.5373831775700935, -0.4986107602930033],
  [-0.9692436362808798, 1.8759675015077206, 0.04155505740717561],
  [0.05563007969699361, -0.20397695888897657, 1.0569715142428786],
]
const IDENTITY: Matrix = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]
const signed = (f: (v: number) => number) => (v: number) => Math.sign(v) * f(Math.abs(v))
// a Map, so a name off Object.prototype in an SVG attribute is no space
const SPACES = new Map<string, { linear: (v: number) => number; M: Matrix }>(Object.entries({
  'srgb': { linear: srgbToLinear, M: IDENTITY },
  'srgb-linear': { linear: v => v, M: IDENTITY },
  'display-p3': { linear: srgbToLinear, M: [
    [1.2249401762805587, -0.2249401762805586, 0],
    [-0.04205697751790684, 1.0420569775179068, 0],
    [-0.019637081008086, -0.07863825739195, 1.0982753384000616],
  ] },
  'a98-rgb': { linear: signed(v => v ** (563 / 256)), M: [
    [1.3983557439607786, -0.3983557439607784, -0.0000584305372208771],
    [0, 1, 0.00007129893869091408],
    [0, -0.042928989294473266, 1.0429212368463767],
  ] },
  'prophoto-rgb': { linear: signed(v => v <= 16 / 512 ? v / 16 : v ** 1.8), M: [
    [2.034380836302867, -0.7276360137172468, -0.30674483200154185],
    [-0.2288585851015439, 1.231661408396474, -0.00291693798739269],
    [-0.008558858080647616, -0.15326675125999148, 1.1617876148857964],
  ] },
  'rec2020': { linear: signed(v => v < 0.018053968510807 * 4.5 ? v / 4.5 : ((v + 0.09929682680944) / 1.09929682680944) ** (1 / 0.45)), M: [
    [1.6604910021084343, -0.5876411387885496, -0.0728498633198848],
    [-0.12455047452159085, 1.1328998971259603, -0.008349422604369473],
    [-0.018150763354905307, -0.10057889800800737, 1.1187296613629127],
  ] },
  'xyz': { linear: v => v, M: XYZ_D65 },
  'xyz-d65': { linear: v => v, M: XYZ_D65 },
  'xyz-d50': { linear: v => v, M: XYZ_D50 },
}))

// a component of `none` is missing, which reads as 0
const num = (t: string | undefined, pctOf = 1): number =>
  t === undefined ? NaN : t === 'none' ? 0 : t.endsWith('%') ? parseFloat(t) / 100 * pctOf : parseFloat(t)

// "a b c / d" or "a, b, c, d" -> components plus alpha
function components(inner: string): { c: string[]; alpha: number } | null {
  const [main = '', alphaPart] = inner.split('/')
  const c = main.trim().split(/[\s,]+/).filter(Boolean)
  if (c.length < 3) return null
  const alpha = alphaPart !== undefined ? num(alphaPart.trim())
              : c.length > 3 ? num(c[3]) : 1
  if (!Number.isFinite(alpha)) return null
  return { c, alpha: clamp01(alpha) }
}

function parseColor4(css: string): ColorAlpha | null {
  const m = css.trim().match(/^([a-z]+)\(([^)]*)\)$/i)
  if (!m) return null
  const fn = (m[1] ?? '').toLowerCase()
  const parts = components(m[2] ?? '')
  if (!parts) return null
  const { c, alpha } = parts
  const n = (i: number, pctOf = 1) => num(c[i], pctOf)

  // color() names its space in the first slot, ahead of the numbers the other functions start with
  if (fn === 'color') {
    const space = SPACES.get((c[0] ?? '').toLowerCase())
    const v = components((m[2] ?? '').replace(/^\s*[a-zA-Z0-9-]+\s*/, ''))
    if (!space || !v || !v.c.slice(0, 3).every(t => Number.isFinite(num(t)))) return null
    const [r, g, b] = [0, 1, 2].map(i => space.linear(num(v.c[i]))) as [number, number, number]
    return linearSrgbToBytes(...apply(space.M, r, g, b), v.alpha)
  }

  if (!c.slice(0, 3).every(t => Number.isFinite(num(t)))) return null

  if (fn === 'rgb' || fn === 'rgba') {
    // percentages are of 255 here, bare numbers already are 0-255
    const v = (i: number) => num(c[i], 255)
    return [
      Math.max(0, Math.min(255, Math.round(v(0)))),
      Math.max(0, Math.min(255, Math.round(v(1)))),
      Math.max(0, Math.min(255, Math.round(v(2)))),
      Math.round(alpha * 255),
    ]
  }
  if (fn === 'oklab') return linearSrgbToBytes(...oklabToLinearSrgb(n(0), n(1), n(2)), alpha)
  if (fn === 'oklch') {
    const h = n(2) * Math.PI / 180
    return linearSrgbToBytes(...oklabToLinearSrgb(n(0), n(1) * Math.cos(h), n(1) * Math.sin(h)), alpha)
  }
  if (fn === 'lab') return linearSrgbToBytes(...labToLinearSrgb(n(0, 100), n(1), n(2)), alpha)
  if (fn === 'lch') {
    const h = n(2) * Math.PI / 180
    return linearSrgbToBytes(...labToLinearSrgb(n(0, 100), n(1) * Math.cos(h), n(1) * Math.sin(h)), alpha)
  }
  return null
}


const _namedColors: Record<string, ColorAlpha> = {
  black: [0,0,0,255], white: [255,255,255,255], red: [255,0,0,255],
  green: [0,128,0,255], blue: [0,0,255,255], gray: [128,128,128,255],
  grey: [128,128,128,255], yellow: [255,255,0,255], orange: [255,165,0,255],
  purple: [128,0,128,255], pink: [255,192,203,255], brown: [165,42,42,255],
  cyan: [0,255,255,255], magenta: [255,0,255,255], lime: [0,255,0,255],
  navy: [0,0,128,255], teal: [0,128,128,255], maroon: [128,0,0,255],
  silver: [192,192,192,255], indigo: [75,0,130,255], violet: [238,130,238,255],
  transparent: [0,0,0,0],
}

function namedColor(name: string): ColorAlpha | null {
  return own(_namedColors, name.toLowerCase()) ?? null
}

// a quoted string (a url("...") body) can hold commas and unbalanced parentheses
export function splitByTopLevelComma(s: string): string[] {
  const parts: string[] = []
  let depth = 0, cur = '', quote = ''
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!
    if (quote) {
      if (ch === '\\') { cur += ch + (s[++i] ?? ''); continue }
      if (ch === quote) quote = ''
    } else if (ch === '"' || ch === "'") quote = ch
    else if (ch === '(') depth++
    else if (ch === ')') depth--
    if (ch === ',' && depth === 0 && !quote) { if (cur.trim()) parts.push(cur.trim()); cur = '' }
    else cur += ch
  }
  if (cur.trim()) parts.push(cur.trim())
  return parts
}

// The CSS escape at s[i], a backslash, as CSS Syntax decodes it: up to six hex digits and one whitespace after them
// (computed values write "\A" as "\a "), else the next character; an escaped newline is a continuation
export function readCssEscape(s: string, i: number): { value: string; end: number } {
  const hex = /^[0-9a-fA-F]{1,6}/.exec(s.slice(i + 1, i + 7))?.[0]
  if (!hex) return { value: s[i + 1] === '\n' ? '' : s[i + 1] ?? '', end: i + 2 }
  const cp = parseInt(hex, 16), end = i + 1 + hex.length
  return {
    value: cp === 0 || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF) ? '\uFFFD' : String.fromCodePoint(cp),
    end: end + (s.startsWith('\r\n', end) ? 2 : /[ \t\n\r\f]/.test(s[end] ?? '') ? 1 : 0),
  }
}

function unescapeCss(s: string): string {
  let out = '', i = 0
  for (let j = s.indexOf('\\'); j >= 0; j = s.indexOf('\\', i)) {
    const esc = readCssEscape(s, j)
    out += s.slice(i, j) + esc.value
    i = esc.end
  }
  return out + s.slice(i)
}

const isSpace = (c: string | undefined): boolean => c !== undefined && /\s/.test(c)

// The url() token whose "url(" ends at `at`, as stylesheets and computed style write it: quoted, with escapes, or
// bare. Scanned, not matched: a regex that could read a bare escape two ways backtracked exponentially on an open url(
function urlToken(text: string, at: number): { end: number; raw: string } | null {
  let i = at
  while (isSpace(text[i])) i++
  const quote = text[i] === '"' || text[i] === "'" ? text[i++]! : ''
  const start = i
  for (; i < text.length; i++) {
    const c = text[i]
    // an escape's whitespace would otherwise end a bare url
    if (c === '\\') { i = readCssEscape(text, i).end - 1; continue }
    if (quote ? c === quote : c === ')' || isSpace(c)) break
    if (!quote && (c === '"' || c === "'" || c === '(')) return null
  }
  if (i >= text.length) return null
  const raw = text.slice(start, i)
  if (quote) i++
  while (isSpace(text[i])) i++
  return text[i] === ')' ? { end: i + 1, raw } : null
}

export function cssUrls(text: string): { token: string; url: string }[] {
  const out: { token: string; url: string }[] = []
  let end = 0
  for (const m of text.matchAll(/url\(/gi)) {
    if (m.index < end) continue
    const t = urlToken(text, m.index + 4)
    if (!t) continue
    out.push({ token: text.slice(m.index, t.end), url: unescapeCss(t.raw) })
    end = t.end
  }
  return out
}

export function cssUrl(value: string): string | null {
  const v = value.trim(), t = cssUrls(v)[0]
  return t && t.token.length === v.length && t.url ? t.url : null
}

// a plain \s+ split would break inside a calc()'s parentheses
export function splitPositionPair(v: string): string[] {
  return v.trim().split(/\s+(?![^()]*\))/)
}

// "in oklab", "in hsl longer hue": the space a gradient interpolates in. The PDF interpolates
// in sRGB either way, so the clause is dropped instead of being misread as a stop or direction.
const INTERPOLATION = /\s*\bin\s+[a-z][a-z0-9-]*(?:\s+(?:shorter|longer|increasing|decreasing)\s+hue)?\s*/i

function withoutInterpolation(parts: string[]): string[] {
  const head = parts[0]
  if (head === undefined || !INTERPOLATION.test(head)) return parts
  const rest = head.replace(INTERPOLATION, ' ').trim()
  return rest ? [rest, ...parts.slice(1)] : parts.slice(1)
}

// A stop without a position gets NaN here; fixupStopPositions spreads it once px positions
// have resolved against the box. A hint ("30%") is kept as a marker for it to expand.
function parseCSSGradientStops(parts: string[]): GradientStop[] {
  const stops: GradientStop[] = []
  for (const part of parts) {
    // the color, then its positions ("red 20% 40%" is two stops); a position that won't resolve here (calc, em) leaves
    // the stop an implicit one rather than losing it, as fewer than two stops would end the gradient
    const toks = splitPositionPair(part)
    const c = parseColorAlpha(toks[0] ?? '', true)
    if (!c) {
      const pctM = toks.length === 1 ? toks[0]!.match(/^(-?[\d.]+)%$/) : null
      const pt = toks.length === 1 ? pxToPtOrNull(toks[0]!) : null
      if (pctM) stops.push({ color: [0, 0, 0, 0], position: +pctM[1]! / 100, hint: true })
      else if (pt !== null) stops.push({ color: [0, 0, 0, 0], position: NaN, posPt: pt, hint: true })
      continue
    }
    const posToks = toks.slice(1, 3)
    if (!posToks.length) {
      stops.push({ color: c, position: NaN })
      continue
    }
    for (const tok of posToks) {
      const pctM = tok.match(/^(-?[\d.]+)%$/)
      const pt   = pxToPtOrNull(tok)
      if (pctM)             stops.push({ color: c, position: +pctM[1]! / 100 })
      else if (pt !== null) stops.push({ color: c, position: NaN, posPt: pt })
      // calc()/em: unresolvable, so it takes an implicit position
      else                  stops.push({ color: c, position: NaN })
    }
  }
  return stops
}

// CSS Images 4 §3.5.3: a missing first/last position is 0/1, a position below an earlier one is raised
// to it, each run of colors without one spreads evenly between its neighbors, and a hint becomes stops
function fixupStopPositions(stops: GradientStop[]): GradientStop[] {
  const out = stops.map(st => ({ ...st }))
  const colors = out.filter(st => !st.hint)
  const first = colors[0], last = colors.at(-1)
  if (!first || !last) return colors
  if (Number.isNaN(first.position)) first.position = 0
  if (Number.isNaN(last.position)) last.position = 1
  let max = -Infinity
  for (const st of out) if (!Number.isNaN(st.position)) { st.position = Math.max(st.position, max); max = st.position }
  for (let i = 1; i < colors.length; i++) {
    if (!Number.isNaN(colors[i]!.position)) continue
    let j = i
    while (Number.isNaN(colors[j]!.position)) j++
    const a = colors[i - 1]!.position, b = colors[j]!.position
    for (let k = i; k < j; k++) colors[k]!.position = a + (b - a) * (k - i + 1) / (j - i + 1)
    i = j
  }
  return out.flatMap((st, i) => st.hint ? hintStops(out[i - 1], st.position, out[i + 1]) : [st])
}

// A hint between stops a and b: the blend weight at relative position P is P^(log 0.5 / log H), H the
// hint's, drawn as stops at eight equal steps of it. One at either end is the far color from there on.
function hintStops(a: GradientStop | undefined, h: number, b: GradientStop | undefined): GradientStop[] {
  if (!a || !b || a.hint || b.hint || Number.isNaN(h) || !(b.position > a.position)) return []
  const H = (h - a.position) / (b.position - a.position)
  if (H <= 0) return [{ color: b.color, position: a.position }]
  if (H >= 1) return [{ color: a.color, position: b.position }]
  return Array.from({ length: 7 }, (_, k) => ({
    color: mix(a.color, b.color, (k + 1) / 8),
    position: a.position + ((k + 1) / 8) ** (Math.log(H) / Math.log(0.5)) * (b.position - a.position),
  }))
}

// A repeating gradient's stops tiled over [0, end], whatever maps to it (a line, a radius, a turn); a tile's last stop
// and the next's first share a position, the hard restart, which normalizeStops parts by an epsilon for /Bounds
export function tileStops(stops: GradientStop[], repeating: boolean | undefined, end = 1): GradientStop[] {
  if (!repeating || stops.length < 2) return stops
  const pat    = stops
  const s0     = pat[0]!.position
  const period = pat.at(-1)!.position - s0
  if (period <= 1e-4) return stops

  // a budget, as a period can be 1e-4: 2,000 stops reach a 0.05% period, finer than a printed page resolves
  const MAX_TILED_STOPS = 2000
  const out: GradientStop[] = []
  let done = false
  for (let k = Math.floor(-s0 / period); !done && out.length < MAX_TILED_STOPS; k++) {
    for (const st of pat) {
      const p = st.position + k * period
      out.push({ color: st.color, position: p })
      if (p >= end) { done = true; break }
    }
  }
  // finer than the budget, the last stop stretches to the end: coarser than asked, rather than one flat color after it
  const tail = out.at(-1)
  if (!done && tail) out[out.length - 1] = { ...tail, position: end }
  // stops entirely below 0 add nothing – keep the last one for correct
  // interpolation at the 0 edge (downstream cuts the list there)
  const firstIdx = Math.max(0, out.findIndex(st => st.position > 0) - 1)
  return out.slice(firstIdx)
}

export function parseCSSGradient(css: string): Gradient | null {
  const linM = css.match(/^(repeating-)?linear-gradient\((.+)\)$/s)
  if (linM) {
    const repeating = !!linM[1]
    const parts = withoutInterpolation(splitByTopLevelComma((linM[2] ?? '').trim()))
    let angle = 180
    let corner: string | undefined
    const head = parts[0] ?? ''
    const degMatch = head.match(/^(-?[\d.]+)deg$/)
    const toMatch  = head.match(/^to\s+(top|bottom|left|right)(?:\s+(top|bottom|left|right))?$/)
    if (degMatch) {
      angle = +degMatch[1]!
      parts.shift()
    } else if (toMatch) {
      const words = [toMatch[1], toMatch[2]].filter(Boolean) as string[]
      const vert  = words.find(kw => kw === 'top' || kw === 'bottom')
      const horiz = words.find(kw => kw === 'left' || kw === 'right')
      if (vert && horiz) {
        // computed styles write either keyword order ("to right top"); the corner is kept, as its angle depends on the
        // box's aspect (45° multiples hold only for squares)
        corner = `${vert} ${horiz}`
        angle  = { 'top right': 45, 'bottom right': 135, 'bottom left': 225, 'top left': 315 }[corner]!
      } else {
        angle = { bottom: 180, top: 0, right: 90, left: 270 }[words[0] ?? ''] ?? 180
      }
      parts.shift()
    }
    const stops = parseCSSGradientStops(parts)
    if (stops.filter(st => !st.hint).length >= 2) return { type: 'linear', angle, corner, repeating: repeating || undefined, stops }
  }

  const radM = css.match(/^(repeating-)?radial-gradient\((.+)\)$/s)
  if (radM) {
    const repeating = !!radM[1]
    const parts = withoutInterpolation(splitByTopLevelComma((radM[2] ?? '').trim()))
    // computed style serializes the preamble as "[circle] [size] [at x y]", with ellipse
    // (the default) left out and keyword positions already turned into percentages
    let circle = false, size: string[] | undefined, position: [string, string] | undefined
    const head = parts[0] ?? ''
    if (!parseColorAlpha(splitPositionPair(head)[0] ?? '', true)) {
      const [shapeSize = '', at] = head.split(/\s*\bat\s+/)
      const toks = shapeSize.trim().split(/\s+/).filter(Boolean)
      const sizeToks = toks.filter(t => t !== 'circle' && t !== 'ellipse')
      // a single length can only size a circle
      circle = toks.includes('circle') || (sizeToks.length === 1 && /\d/.test(sizeToks[0]!))
      if (sizeToks.length) size = sizeToks
      if (at) { const p = splitPositionPair(at); position = [p[0] ?? '50%', p[1] ?? '50%'] }
      parts.shift()
    }
    const stops = parseCSSGradientStops(parts)
    if (stops.filter(st => !st.hint).length >= 2) return { type: 'radial', circle: circle || undefined, size, position, repeating: repeating || undefined, stops }
  }

  return null
}

export function parseCSSConicGradient(css: string): ConicGradient | null {
  const m = css.match(/^(repeating-)?conic-gradient\((.+)\)$/s)
  if (!m) return null
  const repeating = !!m[1]
  const parts = withoutInterpolation(splitByTopLevelComma((m[2] ?? '').trim()))
  let fromDeg = 0, position: [string, string] | undefined

  const pre = (parts[0] ?? '').match(/^(?:from\s+(-?[\d.]+)deg)?\s*(?:at\s+(.+))?$/)
  if (pre && (pre[1] !== undefined || pre[2] !== undefined)) {
    if (pre[1] !== undefined) fromDeg = +pre[1]
    if (pre[2] !== undefined) { const p = splitPositionPair(pre[2]); position = [p[0] ?? '50%', p[1] ?? '50%'] }
    parts.shift()
  }

  // angles (deg or % of a turn) normalized to 0..1; implicit ones spread by the CSS fixup
  const stops: GradientStop[] = []
  for (const part of parts) {
    const toks = splitPositionPair(part)
    const c = parseColorAlpha(toks[0] ?? '', true)
    const angle = (tok: string) => { const m = tok.match(/^(-?[\d.]+)(deg|%)$/); return m ? +m[1]! / (m[2] === 'deg' ? 360 : 100) : NaN }
    if (!c) {
      if (toks.length === 1 && !Number.isNaN(angle(toks[0]!))) stops.push({ color: [0, 0, 0, 0], position: angle(toks[0]!), hint: true })
      continue
    }
    const posToks = toks.slice(1, 3)
    if (!posToks.length) { stops.push({ color: c, position: NaN }); continue }
    for (const tok of posToks) stops.push({ color: c, position: angle(tok) })
  }
  if (stops.filter(st => !st.hint).length < 2) return null
  return { fromDeg, position, repeating: repeating || undefined, stops: fixupStopPositions(stops) }
}

// Every layer redraws the element (60 paths for a blurred one), and a class repeats its list on every
// element; past a few dozen, stacked layers can't be told apart
const MAX_SHADOW_LAYERS = 32

export function parseCSSBoxShadow(css: string): BoxShadow[] {
  if (!css || css === 'none') return []
  const shadows: BoxShadow[] = []

  for (const part of splitByTopLevelComma(css)) {
    const tokens  = part.trim().split(/\s+/)
    let inset     = false
    const lengths: number[] = []
    const colorTokens: string[] = []

    for (const tok of tokens) {
      if (tok === 'inset') { inset = true; continue }
      const pt = pxToPtOrNull(tok)
      if (pt !== null) { lengths.push(pt); continue }
      colorTokens.push(tok)
    }

    const colorStr = colorTokens.join(' ')
    const color    = parseColorAlpha(colorStr, true) ?? ([0, 0, 0, 180] as ColorAlpha)
    // a transparent shadow (a focus ring at rest, say) paints nothing
    if (color[3] === 0) continue

    if (lengths.length >= 2) {
      shadows.push({
        x: lengths[0]!, y: lengths[1]!,
        blur:   lengths[2] ?? 0,
        spread: lengths[3],
        color, inset,
      })
      if (shadows.length === MAX_SHADOW_LAYERS) break
    }
  }
  return shadows
}

function radiusComponent(str: string, ref: number): number {
  const ptM = str.match(/^(-?[\d.]+)pt$/)
  if (ptM) return Math.max(0, +ptM[1]!)
  return Math.max(0, resolveLength(str, ref) ?? 0)
}

// CSS's overlap rule: every radius scales by the one largest f ≤ 1 that keeps adjacent corners apart, h against the
// widths and v against the heights (border-radius: 9999px makes a pill)
function overlapScale(tl: Corner, tr: Corner, br: Corner, bl: Corner, w: number, h: number): number {
  return Math.min(1,
    ...([[w, tl.h + tr.h], [w, bl.h + br.h], [h, tl.v + bl.v], [h, tr.v + br.v]] as [number, number][])
      .filter(([, sum]) => sum > 0)
      .map(([limit, sum]) => limit / sum))
}

// dims (pt) substitutes for the element rect when there is no element to measure –
// pseudo-element boxes have computed styles but no DOM node to getBoundingClientRect
export function parseBorderRadius(s: CSSStyleDeclaration, el?: Element, dims?: { w: number; h: number }): BorderRadius | undefined {
  const rect = el?.getBoundingClientRect()
  const elW = rect ? rect.width  / PX_PER_PT : dims?.w ?? 0
  const elH = rect ? rect.height / PX_PER_PT : dims?.h ?? 0

  // computed border-*-radius is "H" or "H V"; a single percentage resolves per axis, so 50% is an ellipse on a box that
  // isn't square
  const parseCorner = (val: string): Corner => {
    const parts = splitPositionPair(val)
    const hStr  = parts[0] ?? val
    const vStr  = parts[1] ?? hStr
    return { h: radiusComponent(hStr, elW), v: radiusComponent(vStr, elH) }
  }

  const tl = parseCorner(s.borderTopLeftRadius)
  const tr = parseCorner(s.borderTopRightRadius)
  const br = parseCorner(s.borderBottomRightRadius)
  const bl = parseCorner(s.borderBottomLeftRadius)

  if (elW > 0 && elH > 0) {
    const f = overlapScale(tl, tr, br, bl, elW, elH)
    if (f < 1) {
      for (const c of [tl, tr, br, bl]) { c.h *= f; c.v *= f }
    }
  }

  const corners = [tl, tr, br, bl]
  if (corners.every(c => c.h === 0 && c.v === 0)) return undefined
  if (corners.every(c => c.h === tl.h && c.v === tl.h)) return { all: tl.h }
  return { topLeft: tl, topRight: tr, bottomRight: br, bottomLeft: bl }
}

// parseBorderRadius's overlap rule against another box: an inline element's line fragments can be smaller than its
// whole box, and an unclamped radius makes a self-crossing curve
export function clampRadiusToBox(radius: BorderRadius | undefined, w: number, h: number): BorderRadius | undefined {
  if (!radius || w <= 0 || h <= 0) return radius
  const { tl, tr, br, bl } = resolveRadius(radius)
  const f = overlapScale(tl, tr, br, bl, w, h)
  if (f >= 1) return radius
  for (const corner of [tl, tr, br, bl]) { corner.h *= f; corner.v *= f }
  return { topLeft: tl, topRight: tr, bottomRight: br, bottomLeft: bl }
}

// The inner curve after insetting each side (borders, padding): a corner's h shrinks by its left or right inset, its v
// by its top or bottom one, each clamped at square; all square is undefined
export function insetBorderRadius(
  radius: BorderRadius | undefined,
  iT: number, iR: number, iB: number, iL: number,
): BorderRadius | undefined {
  if (!radius) return undefined
  const r = resolveRadius(radius)
  const inset = (c: Corner, ih: number, iv: number): Corner => ({ h: Math.max(0, c.h - ih), v: Math.max(0, c.v - iv) })
  const tl = inset(r.tl, iL, iT), tr = inset(r.tr, iR, iT), br = inset(r.br, iR, iB), bl = inset(r.bl, iL, iB)
  if (!anyRadius({ tl, tr, br, bl })) return undefined
  return { topLeft: tl, topRight: tr, bottomRight: br, bottomLeft: bl }
}

// CSS's 1-to-4 value expansion, the same for sides and for border-radius corners: right (or
// top-right) and bottom default to the first value, left (or bottom-left) to the second
export function fourSides(toks: string[]): [string, string, string, string] {
  const [t = '', r = t, b = t, l = r] = toks
  return [t, r, b, l]
}

// Px lengths scaled by the element's zoom: under CSS zoom Chrome computes lengths unzoomed but lays boxes out zoomed.
// Strings, url()s and custom properties stay; values going back into a style or an SVG (its viewBox scales) stay raw
export function styleOf(el: Element, pseudo?: string | null): CSSStyleDeclaration {
  const s = getComputedStyle(el, pseudo), z = (el as Element & { currentCSSZoom?: number }).currentCSSZoom ?? 1
  return z === 1 || !(z > 0) ? s : new Proxy(s, {
    get(target, key) {
      if (key === ZOOM) return z
      const v = Reflect.get(target, key, target)
      if (typeof v === 'function') return key === 'getPropertyValue' ? (p: string) => zoomValue(p, target.getPropertyValue(p), z) : v.bind(target)
      return typeof v === 'string' && typeof key === 'string' ? zoomValue(key.replace(/[A-Z]/g, c => '-' + c.toLowerCase()), v, z) : v
    },
  })
}

const ZOOM = Symbol('zoom')
export const zoomOf = (s: CSSStyleDeclaration): number => (s as CSSStyleDeclaration & { [ZOOM]?: number })[ZOOM] ?? 1

const UNZOOMED = /^(--|content$|quotes$|font-family$|zoom$|counter-)/
const PX_LENGTH = /url\([^)]*\)|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|(?<![\w.-])(-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)px\b/gi
function zoomValue(prop: string, v: string, z: number): string {
  if (UNZOOMED.test(prop)) return v
  // a matrix's translation is in px, unwritten
  if (prop === 'transform') {
    return v.replace(/^(matrix(?:3d)?)\((.*)\)$/, (_, fn: string, args: string) => {
      const n = args.split(',').map(Number), at = fn === 'matrix' ? [4, 5] : [12, 13, 14]
      for (const i of at) n[i]! *= z
      return `${fn}(${n.join(', ')})`
    })
  }
  return v.replace(PX_LENGTH, (m, n: string | undefined) => n === undefined ? m : `${+n * z}px`)
}

export type Box = { x: number; y: number; w: number; h: number }

// in pt: top, right, bottom, left
export function boxSides(s: CSSStyleDeclaration, kind: 'border' | 'padding' | 'margin'): [number, number, number, number] {
  const side = (d: string) => pxToPt((s as any)[kind === 'border' ? `border${d}Width` : kind + d] || '0px')
  return [side('Top'), side('Right'), side('Bottom'), side('Left')]
}

export function contentInsets(s: CSSStyleDeclaration): [number, number, number, number] {
  const b = boxSides(s, 'border'), p = boxSides(s, 'padding')
  return [b[0] + p[0], b[1] + p[1], b[2] + p[2], b[3] + p[3]]
}

// any other kind is the border box itself; `radius`, the border box's corners, curves with it
export function insetBox(kind: string, s: CSSStyleDeclaration, box: Box, radius?: BorderRadius): Box & { radius: BorderRadius | undefined } {
  // a margin box lies outside, so its insets are the negated margins
  const [t, r, b, l] = kind === 'content-box' ? contentInsets(s) : kind === 'padding-box' ? boxSides(s, 'border')
    : kind === 'margin-box' ? boxSides(s, 'margin').map(v => -v) as [number, number, number, number] : [0, 0, 0, 0]
  if (!t && !r && !b && !l) return { ...box, radius }
  return { x: box.x + l, y: box.y + t, w: Math.max(0, box.w - l - r), h: Math.max(0, box.h - t - b), radius: insetBorderRadius(radius, t, r, b, l) }
}

// parseColorAlpha gives null both for no color and for transparent, which a caller with a fallback tells apart here
export function isTransparentColor(css: string): boolean {
  return parseColorAlpha(css, true)?.[3] === 0
}

// The language an element's text is in, for its case mapping: a tag the browser can't read maps as no language
export function textLocale(el: Element | null): string | undefined {
  const lang = el?.closest('[lang]')?.getAttribute('lang')
  try { return lang ? Intl.getCanonicalLocales(lang)[0] : undefined } catch { return undefined }
}

// Upper and lower case in the text's language, as Chrome cases them (Turkish i becomes İ); capitalize in none, as
// Chrome's does. before: the text just ahead of `text`, which may already have started the word its first letter is in
export function applyTextTransform(text: string, transform: string, before = '', locale?: string): string {
  if (transform === 'uppercase')  return text.toLocaleUpperCase(locale)
  if (transform === 'lowercase')  return text.toLocaleLowerCase(locale)
  // \b\w is ASCII-only – "över" or "état" would stay lowercase while the preview
  // capitalizes them. Apostrophes and marks are word-internal ("don't" → "Don't", not "Don'T").
  if (transform === 'capitalize') {
    const midWord = /[\p{L}\p{N}\p{M}'’]$/u.test(before)
    return text.replace(/(?<![\p{L}\p{N}\p{M}'’])\p{L}/gu, (c, i: number) => i || !midWord ? c.toUpperCase() : c)
  }
  return text
}

// A px length in pt, or null for anything that isn't one, so 0px stays apart from 'auto'
export function pxToPtOrNull(s: string): number | null {
  const m = s.match(/^(-?[\d.]+)px$/)
  return m ? +m[1]! / PX_PER_PT : null
}

export function pxToPt(s: string): number {
  return pxToPtOrNull(s) ?? 0
}

// A length in pt, against `space` for percentages: px, %, and the calc(a% ± bpx) that
// mixed values and 4-value positions compute to. Null for anything else.
export function resolveLength(val: string, space: number): number | null {
  const pctM = val.match(/^(-?[\d.]+)%$/)
  if (pctM) return space * (+pctM[1]! / 100)
  const pt = pxToPtOrNull(val)
  if (pt !== null) return pt
  const calcM = val.match(/^calc\((-?[\d.]+)%\s*([+-])\s*(-?[\d.]+)px\)$/)
  if (!calcM) return null
  const base = space * (+calcM[1]! / 100)
  const off  = +calcM[3]! / PX_PER_PT
  return calcM[2] === '+' ? base + off : base - off
}

// A length that a percentage takes of the font size (letter- and word-spacing, a decoration's thickness and offset)
export function fontLength(val: string, s: CSSStyleDeclaration): number | null {
  return resolveLength(val, (parseFloat(s.fontSize) || 16) / PX_PER_PT)
}

// A position component in pt; anything unresolvable centers, like an omitted one
export function parsePositionComponent(val: string | undefined, space: number): number {
  return (val ? resolveLength(val, space) : null) ?? space / 2
}

// CSS radial ending shape, in pt. Keywords measure from the center to the box's sides or
// corners; an ellipse through a corner keeps its side-keyword aspect ratio, scaled by √2.
export function radialExtent(size: string[] | undefined, circle: boolean, cx: number, cy: number, w: number, h: number): [number, number] {
  const near: [number, number] = [Math.min(cx, w - cx), Math.min(cy, h - cy)]
  const far:  [number, number] = [Math.max(cx, w - cx), Math.max(cy, h - cy)]
  const kw = !size ? 'farthest-corner' : size.length === 1 && !/\d/.test(size[0]!) ? size[0]! : null
  if (kw) {
    const [sx, sy] = kw.startsWith('closest') ? near : far
    if (!circle) return kw.endsWith('corner') ? [sx * Math.SQRT2, sy * Math.SQRT2] : [sx, sy]
    const r = kw.endsWith('corner') ? Math.hypot(sx, sy) : kw.startsWith('closest') ? Math.min(sx, sy) : Math.max(sx, sy)
    return [r, r]
  }
  const rx = parsePositionComponent(size![0], w)
  return [rx, size![1] ? parsePositionComponent(size![1], h) : rx]
}

// What only resolves against the painted box: corner angles (45° multiples hold only for
// squares), a radial gradient's center and ending shape, and px-positioned stops.
export function resolveGradientBox(gradient: Gradient, w: number, h: number): Gradient {
  if (w <= 0 || h <= 0) return { ...gradient, stops: fixupStopPositions(gradient.stops) }

  if (gradient.type === 'linear' && gradient.corner) {
    const a = Math.atan2(h, w) * 180 / Math.PI
    const cornerAngle: Record<string, number> = {
      'top right': a, 'bottom right': 180 - a, 'bottom left': 180 + a, 'top left': 360 - a,
    }
    gradient = { ...gradient, angle: cornerAngle[gradient.corner] ?? gradient.angle }
  }

  if (gradient.type === 'radial' && gradient.rx === undefined) {
    const cx = parsePositionComponent(gradient.position?.[0], w)
    const cy = parsePositionComponent(gradient.position?.[1], h)
    const [rx, ry] = radialExtent(gradient.size, !!gradient.circle, cx, cy, w, h)
    gradient = {
      type: 'radial', cx: cx / w, cy: cy / h, rx: Math.max(rx, 0.01) / w, ry: Math.max(ry, 0.01) / h,
      repeating: gradient.repeating, stops: gradient.stops,
    }
  }

  if (gradient.stops.some(st => st.posPt !== undefined)) {
    // the gradient ray: the line's length for linear, the horizontal radius for radial
    const rad = gradient.type === 'linear' ? gradient.angle * Math.PI / 180 : 0
    const linePt = gradient.type === 'linear'
      ? Math.abs(w * Math.sin(rad)) + Math.abs(h * Math.cos(rad))
      : (gradient.rx ?? 0.5) * w
    if (linePt > 0) {
      gradient = { ...gradient, stops: gradient.stops.map(({ posPt, ...st }) =>
        posPt !== undefined ? { ...st, position: posPt / linePt } : st
      ) }
    }
  }

  gradient = { ...gradient, stops: fixupStopPositions(gradient.stops) }

  // repeating gradients tile their stops along the gradient line (linear) or, past the ending shape, out to the box's
  // farthest corner (radial), in fractions of the line or the radius
  if (gradient.repeating) {
    const { cx = 0.5, cy = 0.5, rx = 0.5, ry = 0.5 } = gradient.type === 'radial' ? gradient : {}
    const end = gradient.type !== 'radial' ? 1 : Math.max(1, ...[0, 1].flatMap(x => [0, 1].map(y => Math.hypot((x - cx) / rx, (y - cy) / ry))))
    gradient = { ...gradient, repeating: undefined, stops: tileStops(gradient.stops, true, end) }
  }

  // past its ending shape a radial gradient paints what its stops hold there: the shape reaches the last one
  const reach = gradient.stops.at(-1)?.position ?? 1
  if (gradient.type === 'radial' && reach > 1 && gradient.rx !== undefined && gradient.ry !== undefined) {
    gradient = { ...gradient, rx: gradient.rx * reach, ry: gradient.ry * reach, stops: gradient.stops.map(st => ({ ...st, position: st.position / reach })) }
  }

  return gradient
}
