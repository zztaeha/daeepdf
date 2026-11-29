import type { BorderRadius, Corner, PathSeg } from '../../shared/index.js'
import { quadToCubic, translateOps } from '../../shared/index.js'
import { PX_PER_PT } from '../types.js'
import { clampRadiusToBox, cssUrl, fourSides, insetBox, parseBorderRadius, type Box, radialExtent, resolveLength, splitByTopLevelComma, splitPositionPair } from './css.js'
import { clipPathOps } from '../../draw/svgvector.js'
import { cssString } from './counters.js'

export type ClipShape =
  | { kind: 'rect'; x: number; y: number; w: number; h: number; radius?: BorderRadius | undefined }
  | { kind: 'path'; ops: PathSeg[]; evenOdd: boolean }

const RADIUS_TOK = '(closest-side|farthest-side|closest-corner|farthest-corner|[\\d.]+(?:px|%)|calc\\([^()]*\\))'

// px, % and calc(% ± px), as computed style serializes shape arguments
function lengthPct(tok: string | undefined, ref: number): number {
  return tok ? resolveLength(tok, ref) ?? 0 : 0
}

// A shape radius on one axis (0 x, 1 y): a length, or an extent keyword resolved as radial
// gradients do, closest-side by default. ellipse() resolves its two keywords independently.
function shapeRadius(tok: string | undefined, circle: boolean, axis: 0 | 1, cx: number, cy: number, w: number, h: number, ref: number): number {
  return !tok || /^(closest|farthest)-/.test(tok) ? radialExtent([tok ?? 'closest-side'], circle, cx, cy, w, h)[axis] : lengthPct(tok, ref)
}

function resolvePosition(atClause: string | undefined, w: number, h: number): { cx: number; cy: number } {
  if (!atClause) return { cx: w / 2, cy: h / 2 }
  const [xTok, yTok] = splitPositionPair(atClause)
  return { cx: lengthPct(xTok, w), cy: lengthPct(yTok, h) }
}

function parseInset(inner: string, w: number, h: number): ClipShape | null {
  const roundM  = inner.match(/^(.*?)(?:\s+round\s+(.+))?$/s)
  const sideStr = (roundM?.[1] ?? inner).trim()
  const roundStr = roundM?.[2]?.trim()

  const toks = splitPositionPair(sideStr).filter(Boolean)
  if (!toks.length || toks.length > 4) return null
  // top/right/bottom/left resolve against height/width/height/width, per each side's own axis
  const [t, r, b, l] = fourSides(toks)
  const top = lengthPct(t, h), right = lengthPct(r, w), bottom = lengthPct(b, h), left = lengthPct(l, w)

  const x = left, y = top
  const rw = Math.max(0, w - left - right)
  const rh = Math.max(0, h - top - bottom)

  let radius: BorderRadius | undefined
  if (roundStr) {
    // inset()'s round takes border-radius's form (one to four values, "H / V" too), against the inset rect
    const [hPart = '', vPart] = roundStr.split('/').map(s => s.trim())
    const hToks = fourSides(splitPositionPair(hPart))
    const vToks = fourSides(splitPositionPair(vPart ?? hPart))
    const corner = (i: number): Corner => ({ h: lengthPct(hToks[i], rw), v: lengthPct(vToks[i], rh) })
    // corners that overlap scale down together, as border-radius's do
    radius = clampRadiusToBox({ topLeft: corner(0), topRight: corner(1), bottomRight: corner(2), bottomLeft: corner(3) }, rw, rh)
  }

  return { kind: 'rect', x, y, w: rw, h: rh, radius }
}

function parseCircle(inner: string, w: number, h: number): ClipShape | null {
  const re = new RegExp(`^\\s*(?:${RADIUS_TOK}\\s*)?(?:at\\s+(.+))?\\s*$`)
  const m = re.exec(inner)
  if (!m) return null
  const { cx, cy } = resolvePosition(m[2], w, h)
  const r = shapeRadius(m[1], true, 0, cx, cy, w, h, Math.sqrt((w * w + h * h) / 2))
  return { kind: 'rect', x: cx - r, y: cy - r, w: r * 2, h: r * 2, radius: { all: r } }
}

function parseEllipse(inner: string, w: number, h: number): ClipShape | null {
  const re = new RegExp(`^\\s*(?:${RADIUS_TOK}\\s+${RADIUS_TOK}\\s*)?(?:at\\s+(.+))?\\s*$`)
  const m = re.exec(inner)
  if (!m) return null
  const { cx, cy } = resolvePosition(m[3], w, h)
  const rx = shapeRadius(m[1], false, 0, cx, cy, w, h, w), ry = shapeRadius(m[2], false, 1, cx, cy, w, h, h)
  const corner: Corner = { h: rx, v: ry }
  return { kind: 'rect', x: cx - rx, y: cy - ry, w: rx * 2, h: ry * 2, radius: { topLeft: corner, topRight: corner, bottomRight: corner, bottomLeft: corner } }
}

function parsePolygon(inner: string, w: number, h: number): ClipShape | null {
  let rest = inner.trim()
  let evenOdd = false
  const ruleM = rest.match(/^(nonzero|evenodd)\s*,\s*/)
  if (ruleM) { evenOdd = ruleM[1] === 'evenodd'; rest = rest.slice(ruleM[0].length) }

  const points = splitByTopLevelComma(rest).map(pair => {
    const [xTok, yTok] = splitPositionPair(pair)
    return [lengthPct(xTok, w), lengthPct(yTok, h)] as [number, number]
  })
  if (points.length < 3) return null

  const [start, ...rest2] = points
  if (!start) return null
  const ops: PathSeg[] = [{ op: 'm', args: start }]
  for (const pt of rest2) ops.push({ op: 'l', args: pt })
  return { kind: 'path', ops, evenOdd }
}

const NUMBER = /-?\d*\.?\d+(?:[eE][-+]?\d+)?/g

// An SVG number list (points, transform arguments, viewBox): a sign or
// a second dot starts the next number, so "10-5" is 10, -5 and "1.5.5" is 1.5, .5, as browsers read it
export function svgNumbers(s: string): number[] {
  return (s.match(NUMBER) ?? []).map(Number)
}

// The arguments each path command takes: n a number, f an arc flag (one digit, which may run straight into the
// next number: "A7 7 0 105 9.3" is rx 7, ry 7, rotation 0, flags 1 and 0, x 5, y 9.3)
const PATH_ARGS: Record<string, string> = { M: 'nn', L: 'nn', H: 'n', V: 'n', C: 'nnnnnn', S: 'nnnn', Q: 'nnnn', T: 'nn', A: 'nnnffnn', Z: '' }
// A path-data number as Chrome reads one: a dot needs a digit after it, and an e starts an exponent unless the
// end or a unit (ex, em) follows
const PATH_NUMBER = /[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE](?![xm])[+-]?\d+|(?![eE][^xm]))/y
const FLOAT_MAX = 3.4028234663852886e38

// Path data's commands as Chrome reads them, up to its first error: a command's implicit repeats join its
// arguments, and the one in error is dropped with everything after it
function pathCommands(d: string): Array<{ cmd: string; args: number[] }> {
  const out: Array<{ cmd: string; args: number[] }> = []
  let i = 0
  const space = () => { while (i < d.length && ' \t\n\f\r'.includes(d[i]!)) i++ }
  // what ends an argument: spaces, then at most one comma
  const separator = () => { space(); if (d[i] === ',') { i++; space() } }
  const arg = (kind: string): number | null => {
    if (kind === 'f') {
      const c = d[i]
      if (c !== '0' && c !== '1') return null
      i++
      separator()
      return Number(c)
    }
    space()
    PATH_NUMBER.lastIndex = i
    const m = PATH_NUMBER.exec(d), n = Number(m?.[0])
    // read as a float, so one past a float's range is an error too
    if (!m || !(Math.abs(n) <= FLOAT_MAX)) return null
    i = PATH_NUMBER.lastIndex
    separator()
    return n
  }
  space()
  while (i < d.length && /[MLHVCSQTAZ]/i.test(d[i]!)) {
    const cmd = d[i++]!, kinds = PATH_ARGS[cmd.toUpperCase()]!
    // path data that doesn't open with a moveto is in error from its start
    if (!out.length && cmd !== 'M' && cmd !== 'm') break
    const args: number[] = []
    // one set of arguments, then another wherever a number starts (never after a closepath)
    do {
      const start = args.length
      for (const kind of kinds) {
        const v = arg(kind)
        if (v === null) {
          if (start) out.push({ cmd, args: args.slice(0, start) })
          return out
        }
        args.push(v)
      }
    } while (kinds && /[\d.+-]/.test(d[i] ?? ''))
    out.push({ cmd, args })
    space()
  }
  return out
}


// SVG F.6.5's endpoint-to-center parameterization, then a cubic per arc of at most 90° (kappa = 4/3·tan(δ/4))
function arcToCubics(x0: number, y0: number, rx: number, ry: number, phiDeg: number,
                     largeArc: boolean, sweep: boolean, x: number, y: number): number[][] {
  // an arc ending where it starts draws nothing (SVG F.6.2)
  if (x0 === x && y0 === y) return []
  if (rx === 0 || ry === 0) return [[x0 + (x - x0) / 3, y0 + (y - y0) / 3, x0 + 2 * (x - x0) / 3, y0 + 2 * (y - y0) / 3, x, y]]
  rx = Math.abs(rx); ry = Math.abs(ry)
  const phi = phiDeg * Math.PI / 180
  const cosP = Math.cos(phi), sinP = Math.sin(phi)

  const dx2 = (x0 - x) / 2, dy2 = (y0 - y) / 2
  const x1p =  cosP * dx2 + sinP * dy2
  const y1p = -sinP * dx2 + cosP * dy2

  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry)
  if (lambda > 1) { const s = Math.sqrt(lambda); rx *= s; ry *= s }

  const sign = largeArc === sweep ? -1 : 1
  const num  = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p
  const den  = rx * rx * y1p * y1p + ry * ry * x1p * x1p
  const co   = sign * Math.sqrt(Math.max(0, num) / (den || 1e-9))
  const cxp  = co * (rx * y1p / ry)
  const cyp  = co * -(ry * x1p / rx)

  const cx = cosP * cxp - sinP * cyp + (x0 + x) / 2
  const cy = sinP * cxp + cosP * cyp + (y0 + y) / 2

  const angle = (ux: number, uy: number, vx: number, vy: number) => {
    const dot = ux * vx + uy * vy
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy)
    const a = Math.acos(Math.min(1, Math.max(-1, dot / (len || 1e-9))))
    return (ux * vy - uy * vx < 0 ? -1 : 1) * a
  }
  const theta1 = angle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry)
  let dtheta = angle((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry)
  if (!sweep && dtheta > 0) dtheta -= 2 * Math.PI
  if (sweep && dtheta < 0) dtheta += 2 * Math.PI

  const segments = Math.max(1, Math.ceil(Math.abs(dtheta) / (Math.PI / 2)))
  const delta = dtheta / segments
  const out: number[][] = []
  for (let i = 0; i < segments; i++) {
    const a1 = theta1 + i * delta, a2 = a1 + delta
    const k = (4 / 3) * Math.tan(delta / 4)
    const p0: [number, number] = [Math.cos(a1), Math.sin(a1)]
    const p3: [number, number] = [Math.cos(a2), Math.sin(a2)]
    const p1: [number, number] = [p0[0] - k * Math.sin(a1), p0[1] + k * Math.cos(a1)]
    const p2: [number, number] = [p3[0] + k * Math.sin(a2), p3[1] - k * Math.cos(a2)]
    const tf = (px: number, py: number): [number, number] =>
      [cx + cosP * rx * px - sinP * ry * py, cy + sinP * rx * px + cosP * ry * py]
    const [x1, y1] = tf(p1[0], p1[1])
    const [x2, y2] = tf(p2[0], p2[1])
    const [x3, y3] = tf(p3[0], p3[1])
    out.push([x1, y1, x2, y2, x3, y3])
  }
  return out
}

export function parseSvgPath(d: string): PathSeg[] {
  const ops: PathSeg[] = []
  let cx = 0, cy = 0, startX = 0, startY = 0
  let lastCubicCtrl: [number, number] | null = null
  let lastQuadCtrl: [number, number] | null = null

  for (const { cmd, args } of pathCommands(d)) {
    const rel  = cmd === cmd.toLowerCase()
    const C = cmd.toUpperCase()
    let ai = 0
    // whole sets of arguments only, so every one is there
    const next = () => args[ai++]!

    const emitLine = (x: number, y: number) => { ops.push({ op: 'l', args: [x, y] }); cx = x; cy = y }
    const emitCubic = (x1: number, y1: number, x2: number, y2: number, x3: number, y3: number) => {
      ops.push({ op: 'c', args: [x1, y1, x2, y2, x3, y3] }); cx = x3; cy = y3
    }

    do {
      // S and T reflect the previous control point only right after a curve of their own kind
      if (C !== 'C' && C !== 'S') lastCubicCtrl = null
      if (C !== 'Q' && C !== 'T') lastQuadCtrl = null
      if (C === 'M') {
        const x = next(), y = next()
        cx = rel ? cx + x : x; cy = rel ? cy + y : y
        startX = cx; startY = cy
        ops.push({ op: 'm', args: [cx, cy] })
        // subsequent coordinate pairs after an initial M are implicit linetos
        while (args[ai] !== undefined) {
          const lx = next(), ly = next()
          emitLine(rel ? cx + lx : lx, rel ? cy + ly : ly)
        }
      } else if (C === 'L') {
        const x = next(), y = next()
        emitLine(rel ? cx + x : x, rel ? cy + y : y)
      } else if (C === 'H') {
        const x = next()
        emitLine(rel ? cx + x : x, cy)
      } else if (C === 'V') {
        const y = next()
        emitLine(cx, rel ? cy + y : y)
      } else if (C === 'C') {
        const x1 = next(), y1 = next(), x2 = next(), y2 = next(), x = next(), y = next()
        const X1 = rel ? cx + x1 : x1, Y1 = rel ? cy + y1 : y1
        const X2 = rel ? cx + x2 : x2, Y2 = rel ? cy + y2 : y2
        const X  = rel ? cx + x  : x,  Y  = rel ? cy + y  : y
        lastCubicCtrl = [X2, Y2]
        emitCubic(X1, Y1, X2, Y2, X, Y)
      } else if (C === 'S') {
        const x2 = next(), y2 = next(), x = next(), y = next()
        const X2 = rel ? cx + x2 : x2, Y2 = rel ? cy + y2 : y2
        const X  = rel ? cx + x  : x,  Y  = rel ? cy + y  : y
        const rx1: number = lastCubicCtrl ? 2 * cx - lastCubicCtrl[0] : cx
        const ry1: number = lastCubicCtrl ? 2 * cy - lastCubicCtrl[1] : cy
        lastCubicCtrl = [X2, Y2]
        emitCubic(rx1, ry1, X2, Y2, X, Y)
      } else if (C === 'Q') {
        const qx = next(), qy = next(), x = next(), y = next()
        const QX = rel ? cx + qx : qx, QY = rel ? cy + qy : qy
        const X  = rel ? cx + x  : x,  Y  = rel ? cy + y  : y
        lastQuadCtrl = [QX, QY]
        emitCubic(...quadToCubic(cx, cy, QX, QY, X, Y))
      } else if (C === 'T') {
        const x = next(), y = next()
        const X = rel ? cx + x : x, Y = rel ? cy + y : y
        const tqx: number = lastQuadCtrl ? 2 * cx - lastQuadCtrl[0] : cx
        const tqy: number = lastQuadCtrl ? 2 * cy - lastQuadCtrl[1] : cy
        lastQuadCtrl = [tqx, tqy]
        emitCubic(...quadToCubic(cx, cy, tqx, tqy, X, Y))
      } else if (C === 'A') {
        const rx = next(), ry = next(), rot = next(), laf = next(), sf = next(), x = next(), y = next()
        const X = rel ? cx + x : x, Y = rel ? cy + y : y
        const x0 = cx, y0 = cy
        for (const seg of arcToCubics(x0, y0, rx, ry, rot, !!laf, !!sf, X, Y)) {
          ops.push({ op: 'c', args: seg })
        }
        cx = X; cy = Y
      } else if (C === 'Z') {
        ops.push({ op: 'h', args: [] })
        cx = startX; cy = startY
        break
      }
    } while (C === 'M' ? false : args[ai] !== undefined && C !== 'Z')
  }
  return ops
}

// The path data of a CSS `d` value: path("...") read as CSS reads its string, anything else as it is
export function pathData(d: string): string {
  return (d.startsWith('path(') && d.endsWith(')') ? cssString(d.slice(5, -1).trim()) : null) ?? d
}

function parsePathFn(inner: string): ClipShape | null {
  let rest = inner.trim()
  let evenOdd = false
  const ruleM = rest.match(/^(nonzero|evenodd)\s*,\s*/)
  if (ruleM) { evenOdd = ruleM[1] === 'evenodd'; rest = rest.slice(ruleM[0].length) }
  const path = cssString(rest)
  if (path === null) return null
  const ops = parseSvgPath(path)
  if (!ops.length) return null
  // path() coordinates are 1 unit = 1 CSS px in the reference box's own space
  const toPt = (seg: PathSeg): PathSeg => ({ op: seg.op, args: seg.args.map(v => v / PX_PER_PT) })
  return { kind: 'path', ops: ops.map(toPt), evenOdd }
}

// CSS shape() over a w x h pt reference box, as SVG path data in pt: a `by` command's point and control points taken
// from the current point. shortcut: a position of more than two values isn't read; upgrade if one is written
function parseShapeFn(inner: string, w: number, h: number): ClipShape | null {
  const [head = '', ...steps] = splitByTopLevelComma(inner).map(s => s.trim())
  const m = /^(?:(nonzero|evenodd)\s+)?from\s+(.+)$/s.exec(head)
  const words = (s: string) => s.split(/\s+(?![^()]*\))/)
  const KEY: Record<string, [0 | 1, number]> = { left: [0, 0], right: [0, 100], top: [1, 0], bottom: [1, 100], center: [0, 50] }
  const at = (toks: string[]): [number, number] | null => {
    if (!toks.length || toks.length > 2) return null
    const v: [string, string] = [toks[0]!, toks[1] ?? 'center']
    if (KEY[v[0]]?.[0] === 1 || KEY[v[1]]?.[0] === 0) v.reverse()
    return [lengthPct(KEY[v[0]] ? `${KEY[v[0]]![1]}%` : v[0], w), lengthPct(KEY[v[1]] ? `${KEY[v[1]]![1]}%` : v[1], h)]
  }
  const start = m && at(words(m[2]!.trim()))
  if (!start) return null
  let [x, y] = start
  const d = [`M ${x} ${y}`]
  for (const step of steps) {
    const [cmd = '', how, ...rest] = words(step)
    if (cmd === 'close') { d.push('Z'); continue }
    if (how !== 'to' && how !== 'by') return null
    const from: [number, number] = [x, y], rel = how === 'by'
    const point = (toks: string[]) => { const p = at(toks); return p && (rel ? [from[0] + p[0], from[1] + p[1]] as [number, number] : p) }
    const parts = rest.join(' ').split(/\s+(with|of)\s+/), end = cmd === 'hline' || cmd === 'vline' ? null : point(words(parts[0]!))
    if (cmd === 'hline') x = rel ? x + lengthPct(rest[0], w) : lengthPct(rest[0], w)
    else if (cmd === 'vline') y = rel ? y + lengthPct(rest[0], h) : lengthPct(rest[0], h)
    else if (!end) return null
    else [x, y] = end
    if (cmd === 'move' || cmd === 'line' || cmd === 'hline' || cmd === 'vline') d.push(`${cmd === 'move' ? 'M' : 'L'} ${x} ${y}`)
    else if (cmd === 'curve' || cmd === 'smooth') {
      const ctrl = parts[1] === 'with' ? parts[2]!.split('/').map(c => point(words(c.trim()))) : []
      if (ctrl.some(c => !c) || ctrl.length > (cmd === 'curve' ? 2 : 1) || (cmd === 'curve' && !ctrl.length)) return null
      const c = ctrl.flatMap(p => p!).join(' ')
      d.push(cmd === 'curve' ? `${ctrl.length === 2 ? 'C' : 'Q'} ${c} ${x} ${y}` : ctrl.length ? `S ${c} ${x} ${y}` : `T ${x} ${y}`)
    } else if (cmd === 'arc' && parts[1] === 'of') {
      const opts = words(parts[2]!), radii = opts.filter(t => /^(-?[\d.]+(px|%)?|calc\(.*\))$/.test(t)).slice(0, 2)
      const turn = opts[opts.indexOf('rotate') + 1], deg = opts.includes('rotate') ? angleDeg(turn ?? '') : 0
      if (!radii.length || deg === null) return null
      d.push(`A ${lengthPct(radii[0], w)} ${lengthPct(radii[1] ?? radii[0], h)} ${deg} ${opts.includes('large') ? 1 : 0} ${opts.includes('cw') ? 1 : 0} ${x} ${y}`)
    } else return null
  }
  const ops = parseSvgPath(d.join(' '))
  return ops.length ? { kind: 'path', ops, evenOdd: m![1] === 'evenodd' } : null
}

function angleDeg(v: string): number | null {
  const m = /^(-?[\d.]+)(deg|rad|grad|turn)$/.exec(v)
  if (!m) return null
  return +m[1]! * { deg: 1, rad: 180 / Math.PI, grad: 0.9, turn: 360 }[m[2] as 'deg']
}

// CSS 2.1's clip on an absolute or fixed box: rect(top, right, bottom, left) from its border box's top left, auto at
// that edge of the box; null where it doesn't apply
export function parseCssClip(s: CSSStyleDeclaration, border: Box): ClipShape | null {
  if (s.position !== 'absolute' && s.position !== 'fixed') return null
  const parts = /^rect\((.*)\)$/.exec(s.clip.trim())?.[1]!.trim().split(/\s*,\s*|\s+/)
  if (parts?.length !== 4) return null
  const edge = (v: string, auto: number) => v === 'auto' ? auto : parseFloat(v) / PX_PER_PT
  const [top, right, bottom, left] = [edge(parts[0]!, 0), edge(parts[1]!, border.w), edge(parts[2]!, border.h), edge(parts[3]!, 0)]
  if (![top, right, bottom, left].every(Number.isFinite)) return null
  return { kind: 'rect', x: border.x + left, y: border.y + top, w: Math.max(0, right - left), h: Math.max(0, bottom - top) }
}

// border: the border box in container pt, the space the shape comes back in, ready for a ClipCommand; doc: where a
// url() looks its <clipPath> up
export function parseClipPath(value: string, border: Box, s: CSSStyleDeclaration, doc?: Document): ClipShape | null {
  const v = value.trim()
  if (!v || v === 'none') return null

  // a <clipPath> in the page, its user space the border box's in px, or its unit square as objectBoundingBox
  const url = cssUrl(v), id = url && doc && sameDocument(url, doc)
  if (id) {
    const cp = doc!.getElementById(id)
    if (cp?.localName !== 'clipPath') return null
    const units = cp.getAttribute('clipPathUnits') === 'objectBoundingBox'
    const shape = clipPathOps(cp, units ? [border.w, 0, 0, border.h, border.x, border.y] : [1 / PX_PER_PT, 0, 0, 1 / PX_PER_PT, border.x, border.y])
    return shape && { kind: 'path', ...shape }
  }

  const BOX = '(margin-box|border-box|padding-box|content-box|fill-box|stroke-box|view-box)'
  // a box alone clips to its edges, curved as the border box's corners are there
  const only = v.match(new RegExp(`^${BOX}$`))?.[1]
  if (only) {
    const { radius, ...box } = insetBox(only, s, border, parseBorderRadius(s, undefined, border))
    return { kind: 'rect', ...box, radius }
  }
  const fnM = v.match(new RegExp(`^(?:${BOX}\\s+)?(inset|circle|ellipse|polygon|path|shape)\\((.+)\\)(?:\\s+${BOX})?$`, 's'))
  if (!fnM) return null
  const [, boxBefore, fn, argsRaw = '', boxAfter] = fnM
  // the reference box: border-box by default, or the geometry box written next to it
  // (SVG's fill/stroke/view-box map to border-box on HTML elements, as in browsers)
  const box = insetBox(boxBefore ?? boxAfter ?? 'border-box', s, border)

  let shape: ClipShape | null = null
  if (fn === 'inset')   shape = parseInset(argsRaw, box.w, box.h)
  if (fn === 'circle')  shape = parseCircle(argsRaw, box.w, box.h)
  if (fn === 'ellipse') shape = parseEllipse(argsRaw, box.w, box.h)
  if (fn === 'polygon') shape = parsePolygon(argsRaw, box.w, box.h)
  if (fn === 'path')    shape = parsePathFn(argsRaw)
  if (fn === 'shape')   shape = parseShapeFn(argsRaw, box.w, box.h)
  if (!shape) return null

  if (shape.kind === 'rect') return { ...shape, x: shape.x + box.x, y: shape.y + box.y }
  return { ...shape, ops: translateOps(shape.ops, box.x, box.y) }
}

// The id a url() names in `doc` itself: a bare fragment, or the document's own address with one
function sameDocument(url: string, doc: Document): string | null {
  const hash = url.indexOf('#')
  if (hash < 0) return null
  const base = url.slice(0, hash)
  if (base && base !== doc.URL.replace(/#.*/, '')) return null
  try { return decodeURIComponent(url.slice(hash + 1)) || null } catch { return null }
}
