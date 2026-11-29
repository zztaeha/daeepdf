import type {
  Color, ColorAlpha, BorderRadius, BoxShadow, FontRef, PathSeg,
  DrawCommand, TextCommand, RectCommand, LineCommand, LinkCommand, ImageCommand, RawImageCommand, FieldCommand, PathCommand,
} from '../shared/index.js'
import { LINK_SCHEMES, KAPPA, growRadius, opsBounds, resolveRadius, roundedRectOps, strokeBeforeFill, translateOps, waveReach } from '../shared/index.js'
import {
  PHASE, setPhase, PX_PER_PT, domRectToPt, paginate, paginateSpan, stackOpacity, stackBlend, tagStructAnnot, tagStructContent, isFlexOrGrid, isBlockContainer, clipsOverflow,
  capName, collapse, labelText, labelledBy, type WalkerCtx,
} from './types.js'
import {
  type Box, parseColorAlpha, parseCSSBoxShadow, parseCSSGradient,
  parseBorderRadius, clampRadiusToBox, insetBorderRadius, insetBox, boxSides, pxToPt, srgbToLinear, splitByTopLevelComma, isTransparentColor, resolveGradientBox, applyTextTransform, textLocale,
  fontLength, resolveLength, styleOf,
} from './css/css.js'
import { familyList, resolveFontRef, sizeAdjust, splitByFontCoverage, textFace, type ResolvedFont } from './fonts.js'
import { contentParts, cssString, markerText, quoteMarks } from './css/counters.js'
import { bgLayouts, emitBgImage, imageLayers, parseCssImage, rasterizeConic, resolveUrlImage, type BgImage, type BgLayer, type CssImage } from './images.js'
import { runAdvance } from '../writer/index.js'
import { font_features, get_underline_thickness, measure_string_width, shape_text, subset_font_full } from '../daegun/index.js'
import { sfntDirectory } from '../writer/outlines.js'
import { inkGaps, runPath } from './ink.js'
import { canvasToPngBytes, rasterCanvas } from './raster/canvaspaint.js'
import { charDirection, isStrongRTL } from '../shared/direction.js'
import { uprightInMixed } from './css/orientation.js'

type Side = 'Top' | 'Right' | 'Bottom' | 'Left'
const perSide = <T>(f: (d: Side) => T): [T, T, T, T] => [f('Top'), f('Right'), f('Bottom'), f('Left')]

// 'wavy' only comes from text-decoration-style; CSS border-style never has it
function normBorderStyle(s: string): 'solid' | 'dashed' | 'dotted' | 'wavy' {
  if (s === 'dashed') return 'dashed'
  if (s === 'dotted') return 'dotted'
  if (s === 'wavy') return 'wavy'
  return 'solid'
}

const BORDER_3D = new Set(['inset', 'outset', 'groove', 'ridge'])
// a double border, outline or column rule thinner than this (CSS px) draws solid, as Chrome draws it
export const DOUBLE_MIN_PX = 3
// A double line's stripes, w px wide, as fractions of it from its outer side: Blink rounds each stripe's inset to whole
// px (BorderEdge::GetDoubleBorderStripeWidth), the outer one w / 3 in, the inner one from 2w / 3
export const doubleStripes = (w: number): [number, number] => [Math.round(w / 3) / w, Math.round(w * 2 / 3) / w]

// Past any page a shadow's clip reaches, in pt
const OPEN_CLIP = 10000
// Chrome paints an unstyled control natively (1px gray border, 2px corners; a gray square or circle for a checkbox or
// radio) whatever its UA border says, until a border or background is set
const NATIVE_BORDER: ColorAlpha = [118, 118, 118, 255]
const BUTTON_TYPES = new Set(['button', 'submit', 'reset'])
function nativeControl(el: Element, s: CSSStyleDeclaration): 'box' | 'checkbox' | 'radio' | null {
  if ((s as any).appearance === 'none') return null
  const tag = el.tagName.toUpperCase()
  const type = tag === 'INPUT' ? (el as HTMLInputElement).type : ''
  if (type === 'checkbox' || type === 'radio') return s.borderTopStyle === 'none' ? type : null
  if (tag !== 'INPUT' && tag !== 'BUTTON' && tag !== 'SELECT' && tag !== 'TEXTAREA') return null
  const uaBackground = tag === 'BUTTON' || BUTTON_TYPES.has(type) ? 'rgb(239, 239, 239)' : 'rgb(255, 255, 255)'
  if (s.backgroundColor !== uaBackground || s.backgroundImage !== 'none') return null
  const ua = s.borderTopStyle === 'inset' || s.borderTopStyle === 'outset' ||
    (s.borderTopStyle === 'solid' && s.borderTopWidth === '1px' && s.borderTopColor === 'rgb(118, 118, 118)')
  return ua ? 'box' : null
}

// Blink's Color::Dark()/Light(): scale the channels so the brightest moves by 0.33
const scaleRGB = ([r, g, b, a]: ColorAlpha, k: number): ColorAlpha =>
  [Math.floor(r / 255 * k * 255.99998), Math.floor(g / 255 * k * 255.99998), Math.floor(b / 255 * k * 255.99998), a]
function darker(c: ColorAlpha): ColorAlpha {
  const v = Math.max(c[0], c[1], c[2]) / 255
  return v === 1 && c[0] === c[1] && c[1] === c[2] ? [171, 171, 171, c[3]] : scaleRGB(c, v ? Math.max(0, (v - 0.33) / v) : 0)
}
function lighter(c: ColorAlpha): ColorAlpha {
  const v = Math.max(c[0], c[1], c[2]) / 255
  return v ? scaleRGB(c, Math.min(1, v + 0.33) / v) : [84, 84, 84, c[3]]
}
const luminance = ([r, g, b]: ColorAlpha): number =>
  0.2126 * srgbToLinear(r / 255) + 0.7152 * srgbToLinear(g / 255) + 0.0722 * srgbToLinear(b / 255)
const TOO_DARK  = luminance([32, 32, 32, 255])
const TOO_LIGHT = luminance([235, 235, 235, 255])

export function border3dShades(c: ColorAlpha): { dark: ColorAlpha; light: ColorAlpha } {
  const lum = luminance(c)
  if (lum <= TOO_DARK) { const dark = lighter(c); return { dark, light: lighter(dark) } }
  return { dark: darker(c), light: lum > TOO_LIGHT ? c : lighter(c) }
}

// Bands of one side as [from, to] depth fractions from its outer edge, each shadowed or lit: top/left are
// shadowed for inset, bottom/right for outset; groove and ridge split the width in two
export function border3dBands(style: string, side: number, collapsed = false): [number, number, boolean][] {
  const topLeft = side === 0 || side === 3
  // a collapsed border (a collapsed table's, a column rule) draws inset as ridge and outset as groove, CSS 2.1 17.6.2.1
  if (collapsed && (style === 'inset' || style === 'outset')) style = style === 'inset' ? 'ridge' : 'groove'
  if (style === 'inset')  return [[0, 1, topLeft]]
  if (style === 'outset') return [[0, 1, !topLeft]]
  const outerDark = style === 'groove' ? topLeft : !topLeft
  return [[0, 0.5, outerDark], [0.5, 1, !outerDark]]
}

// `text` split where the direction changes; neutrals join the run before them (or after,
// at the start), and an all-neutral text takes the paragraph's direction
function directionRuns(text: string, paraDir: 'ltr' | 'rtl'): { text: string; dir: 'ltr' | 'rtl' }[] {
  const runs: { text: string; dir: 'ltr' | 'rtl' | null }[] = []
  for (const ch of text) {
    const dir = charDirection(ch), last = runs.at(-1)
    if (last && (dir === null || last.dir === null || dir === last.dir)) { last.text += ch; last.dir ??= dir; continue }
    runs.push({ text: ch, dir })
  }
  return runs.map(r => ({ text: r.text, dir: r.dir ?? paraDir }))
}

// Whether `text` mixes strong RTL with LTR letters, which one shape_text call can't, taking one direction for all: such
// a line goes word by word (perWord), each word at the place the browser's bidi gave it and shaped on its own
function hasBidiMix(text: string): boolean {
  let sawRTL = false, sawLTR = false
  for (const ch of text) {
    const cp = ch.codePointAt(0)!
    if (isStrongRTL(cp)) sawRTL = true
    else if (/\p{L}/u.test(ch)) sawLTR = true
    if (sawRTL && sawLTR) return true
  }
  return false
}

// Whether a bidi override may set the text of `node` against its characters' own direction: an override on it or an
// inline box around it up to its block (bidi-override, isolate-override), or LRO or RLO in that block's text
function bidiOverridden(node: Text): boolean {
  for (let el = node.parentElement; el; el = el.parentElement) {
    const s = styleOf(el)
    if (/override/.test(s.unicodeBidi)) return true
    if (s.display !== 'inline' && s.display !== 'contents') return /[\u202D\u202E]/.test(el.textContent)
  }
  return false
}

// A color's RGB and its alpha, 0 to 1, which goes into the command's opacity (an ExtGState) as CSS opacity does
export function splitColorAlpha(ca: ColorAlpha | null): { color: Color | null; alpha: number } {
  if (!ca) return { color: null, alpha: 1 }
  return { color: [ca[0], ca[1], ca[2]], alpha: ca[3] / 255 }
}

export function combineOpacity(base: number | undefined, extra: number): number | undefined {
  const combined = (base ?? 1) * extra
  return combined < 1 ? combined : undefined
}

// box-decoration-break: slice squares a fragment's cut sides, the left on all but the first line's and the right on
// all but the last's; with clone every corner stays, and the caller doesn't call this
function suppressRadiusSide(radius: BorderRadius | undefined, suppressLeft: boolean, suppressRight: boolean): BorderRadius | undefined {
  if (!radius || (!suppressLeft && !suppressRight)) return radius
  const { tl, tr, br, bl } = resolveRadius(radius)
  if (suppressLeft)  { tl.h = 0; tl.v = 0; bl.h = 0; bl.v = 0 }
  if (suppressRight) { tr.h = 0; tr.v = 0; br.h = 0; br.v = 0 }
  return { topLeft: tl, topRight: tr, bottomRight: br, bottomLeft: bl }
}

// A path as Béziers end to end, each a line's two points or a cubic's four
type Pt = [number, number]
type Bez = Pt[]

const lerp = ([ax, ay]: Pt, [bx, by]: Pt, t: number): Pt => [ax + (bx - ax) * t, ay + (by - ay) * t]
const apart = ([ax, ay]: Pt, [bx, by]: Pt): boolean => Math.hypot(bx - ax, by - ay) > 1e-6

function splitBez(pts: Bez, t: number): [Bez, Bez] {
  const before: Bez = [pts[0]!], after: Bez = [pts.at(-1)!]
  for (let level = pts; level.length > 1;) {
    level = level.slice(1).map((p, i) => lerp(level[i]!, p, t))
    before.push(level[0]!)
    after.unshift(level.at(-1)!)
  }
  return [before, after]
}

// side(p) along a line or cubic at t, from its values at the control points
const sideAt = (d: number[], t: number): number => {
  const u = 1 - t
  return d.length === 2 ? d[0]! * u + d[1]! * t : d[0]! * u * u * u + 3 * d[1]! * u * u * t + 3 * d[2]! * u * t * t + d[3]! * t * t * t
}
// which side a piece is on: its midpoint's
const midpoint = (s: Bez): Pt => s.length === 2 ? lerp(s[0]!, s[1]!, 0.5)
  : [(s[0]![0] + 3 * s[1]![0] + 3 * s[2]![0] + s[3]![0]) / 8, (s[0]![1] + 3 * s[1]![1] + 3 * s[2]![1] + s[3]![1]) / 8]
const inside = (seg: Bez, side: (p: Pt) => number): boolean => side(midpoint(seg)) > -1e-6

// A Bézier cut where it crosses side(p) = 0 (between samples, narrowed by bisection), into pieces each on one side;
// one whose control points all lie on one side stays whole
function cutAt(seg: Bez, side: (p: Pt) => number): Bez[] {
  const d = seg.map(side), inAt = (t: number) => sideAt(d, t) > -1e-6
  if (d.every(v => v > -1e-6) || d.every(v => v <= -1e-6)) return [seg]
  const pieces: Bez[] = []
  let rest = seg, from = 0
  for (let k = 1, n = seg.length === 2 ? 1 : 16; k <= n; k++) {
    let lo = (k - 1) / n, hi = k / n
    const entering = inAt(hi)
    if (inAt(lo) === entering) continue
    for (let j = 0; j < 40; j++) { const mid = (lo + hi) / 2; if (inAt(mid) === entering) hi = mid; else lo = mid }
    const [before, after] = splitBez(rest, (hi - from) / (1 - from))
    pieces.push(before)
    rest = after
    from = hi
  }
  return [...pieces, rest]
}

// A convex polygon's edges, each a function positive on its inner side
function polySides(poly: Pt[]): ((p: Pt) => number)[] {
  const turn = Math.sign(poly.reduce((sum, [px, py], i) => { const [qx, qy] = poly[(i + 1) % poly.length]!; return sum + px * qy - qx * py }, 0))
  return poly.map(([ax, ay], i) => { const [bx, by] = poly[(i + 1) % poly.length]!; return (p: Pt) => turn * ((bx - ax) * (p[1] - ay) - (by - ay) * (p[0] - ax)) })
}

// The part of a closed convex path inside a convex polygon, closed along its edges, an edge at a time
function clipPoly(path: Bez[], poly: Pt[]): Bez[] {
  return polySides(poly).reduce((cut, side) => {
    const kept = cut.flatMap(seg => cutAt(seg, side)).filter(seg => inside(seg, side))
    return kept.flatMap((seg, k): Bez[] => { const end = seg.at(-1)!, next = kept[(k + 1) % kept.length]![0]!; return apart(end, next) ? [seg, [end, next]] : [seg] })
  }, path)
}

// The run of a closed convex path inside a convex polygon, from where it enters
function runIn(path: Bez[], poly: Pt[]): Bez[] {
  const sides = polySides(poly)
  const kept = sides.reduce((segs, side) => segs.flatMap(seg => cutAt(seg, side)), path).filter(seg => sides.every(side => inside(seg, side)))
  const k = kept.findIndex((seg, i) => apart(kept.at(i - 1)!.at(-1)!, seg[0]!))
  return k > 0 ? [...kept.slice(k), ...kept.slice(0, k)] : kept
}

function toBez(ops: PathSeg[]): Bez[] {
  const points = ({ args }: PathSeg): Bez => args.flatMap((v, k): Bez => k % 2 ? [] : [[v, args[k + 1]!]])
  return ops.slice(1).map((seg, i) => [points(ops[i]!).at(-1)!, ...points(seg)])
}
const fromBez = (path: Bez[]): PathSeg[] => !path.length ? [] :
  [{ op: 'm', args: [...path[0]![0]!] }, ...path.map((seg): PathSeg => ({ op: seg.length === 2 ? 'l' : 'c', args: seg.slice(1).flat() }))]
const reverseBez = (path: Bez[]): Bez[] => path.map(seg => [...seg].reverse()).reverse()

// A box's sides as Chrome's border painter draws them, border or outline: like sides as one stroked ring, else dashed
// or dotted ones as lines and the rest as bands mitered into their neighbors; a fragment's cut side draws nothing
function paintSides(
  ctx: WalkerCtx, page: number, { x, y, w, h }: Box, widths: number[], styles: string[], colors: (ColorAlpha | null)[],
  radius: BorderRadius | undefined, cutLeft: boolean, cutRight: boolean,
): void {
  const opacity = stackOpacity(ctx), blend = stackBlend(ctx)
  const [width = 0, style = 'none', ca = null] = [widths[0], styles[0], colors[0]]
  const dashed = style === 'dashed' || style === 'dotted'
  const like = !cutLeft && !cutRight && widths.every(v => v === width) && styles.every(v => v === style) &&
    colors.every(c => JSON.stringify(c) === JSON.stringify(ca))
  if (like && width > 0 && style !== 'none' && ca && (dashed ? !!radius : style !== 'double' && !BORDER_3D.has(style))) {
    const { color, alpha } = splitColorAlpha(ca)
    ctx.commands.push({
      type: 'rect', page, x, y, w, h, fill: null, stroke: color, strokeWidth: width, strokeStyle: dashed ? style : undefined,
      radius, opacity: combineOpacity(opacity, alpha), blend,
    } as RectCommand)
    return
  }
  const [mT = 0, bR = 0, mB = 0, bL = 0] = widths
  const mR = cutRight ? 0 : bR, mL = cutLeft ? 0 : bL
  const corner = (k: number, f: number): [number, number] =>
    k === 0 ? [x + f * mL,     y + f * mT]     :
    k === 1 ? [x + w - f * mR, y + f * mT]     :
    k === 2 ? [x + w - f * mR, y + h - f * mB] :
              [x + f * mL,     y + h - f * mB]
  const quadPts = (i: number, f0: number, f1: number) => [corner(i, f0), corner((i + 1) % 4, f0), corner((i + 1) % 4, f1), corner(i, f1)]
  const quad = (i: number, f0: number, f1: number): PathSeg[] => quadPts(i, f0, f1).map((args, j) => ({ op: j ? 'l' : 'm', args }))
  // the rounded rect f of the way into the sides, none once they meet
  const inset = (f: number): Bez[] => w - f * (mL + mR) > 0 && h - f * (mT + mB) > 0
    ? toBez(roundedRectOps(x + f * mL, y + f * mT, w - f * (mL + mR), h - f * (mT + mB), resolveRadius(insetBorderRadius(radius, f * mT, f * mR, f * mB, f * mL))))
    : []
  // the miter lines run on past the inner corners, to the box's middle or to where they meet
  const reach = (i: number): number => {
    const horizontal = i === 0 || i === 2
    const depth = horizontal ? (i === 0 ? mT : mB) : (i === 3 ? mL : mR)
    const across = horizontal ? mL + mR : mT + mB
    return Math.min((horizontal ? h : w) / 2 / depth, across > 0 ? (horizontal ? w : h) / across : Infinity)
  }
  // A side's band is its depths f0 to f1 (fractions of its width from the outer edge). The bands of a color fill as
  // one, so sides meeting in it show no antialiasing seam, as Chrome paints a uniform border as one ring
  type Bands = { ca: ColorAlpha; bands: { i: number; f0: number; f1: number }[] }
  const drawn: (Bands | LineCommand)[] = []
  const band = (i: number, f0: number, f1: number, ca: ColorAlpha) => {
    const same = drawn.find((d): d is Bands => 'bands' in d && d.ca.every((v, k) => v === ca[k]))
    if (same) same.bands.push({ i, f0, f1 })
    else drawn.push({ ca, bands: [{ i, f0, f1 }] })
  }
  for (let i = 0; i < 4; i++) {
    if ((i === 3 && cutLeft) || (i === 1 && cutRight)) continue
    const bw = widths[i]!, bStyle = styles[i]!, bCA = colors[i]
    if (!(bw > 0 && bStyle !== 'none' && bCA)) continue
    if (BORDER_3D.has(bStyle)) {
      const shades = border3dShades(bCA)
      for (const [f0, f1, dark] of border3dBands(bStyle, i)) band(i, f0, f1, dark ? shades.dark : shades.light)
    } else if (bStyle === 'dashed' || bStyle === 'dotted') {
      const o = bw / 2, { color, alpha } = splitColorAlpha(bCA)
      const at = i === 0 ? { x1: x, y1: y + o, x2: x + w, y2: y + o } : i === 1 ? { x1: x + w - o, y1: y, x2: x + w - o, y2: y + h }
        : i === 2 ? { x1: x, y1: y + h - o, x2: x + w, y2: y + h - o } : { x1: x + o, y1: y, x2: x + o, y2: y + h }
      drawn.push({ type: 'line', page, ...at, width: bw, color: color!, lineStyle: bStyle, opacity: combineOpacity(opacity, alpha), blend } as LineCommand)
    } else if (bStyle === 'double' && bw * PX_PER_PT >= DOUBLE_MIN_PX) {
      const [outer, inner] = doubleStripes(bw * PX_PER_PT)
      band(i, 0, outer, bCA)
      band(i, inner, 1, bCA)
    } else band(i, 0, 1, bCA)
  }
  for (const d of drawn) {
    if (!('bands' in d)) { ctx.commands.push(d); continue }
    const { color: c, alpha: a } = splitColorAlpha(d.ca)
    const paint = { fill: c!, opacity: combineOpacity(opacity, a), blend }
    if (!radius) { ctx.commands.push({ type: 'path', page, ops: d.bands.flatMap(b => quad(b.i, b.f0, b.f1)), ...paint } as PathCommand); continue }
    // a rounded box fills the ring between a band's two curves, cut to its side's mitered quad unless all four sides
    // share the band, so the corners stay round and split where Chrome splits them; one path, no pixel covered twice
    const ops = d.bands.flatMap(({ i, f0, f1 }, k) => {
      const same = d.bands.filter(b => b.f0 === f0 && b.f1 === f1)
      if (same.length === 4) return same[0] === d.bands[k] ? [...fromBez(inset(f0)), ...fromBez(reverseBez(inset(f1)))] : []
      const sector = quadPts(i, 0, Math.max(1, reach(i))), outer = runIn(inset(f0), sector), inner = runIn(inset(f1), sector)
      if (!outer.length || !inner.length) return fromBez(clipPoly(inset(f0), sector))
      // the curves' runs across the quad joined along its miters: a clipped inner shape cut out of a clipped outer one
      // would leave coincident edges inside the box, which pdftoppm draws as hairlines
      return fromBez([...outer, [outer.at(-1)!.at(-1)!, inner.at(-1)!.at(-1)!], ...reverseBez(inner), [inner[0]![0]!, outer[0]![0]!]])
    })
    if (ops.length) ctx.commands.push({ type: 'path', page, ops, ...paint } as PathCommand)
  }
}

// A table's own box, its grid: the box around it a rect reports holds its captions too, which Chrome's print paints
// outside the table's background and border
function tableBox(el: Element): DOMRect {
  const r = el.getBoundingClientRect()
  let top = r.top, bottom = r.bottom
  for (const child of Array.from(el.children)) {
    const cs = styleOf(child)
    if (cs.display !== 'table-caption') continue
    const box = child.getBoundingClientRect()
    if (cs.captionSide === 'bottom') bottom = Math.min(bottom, box.top - (parseFloat(cs.marginTop) || 0))
    else top = Math.max(top, box.bottom + (parseFloat(cs.marginBottom) || 0))
  }
  return new DOMRect(r.left, top, r.width, Math.max(0, bottom - top))
}

// paint: 'background', the background layers alone; 'no-border', all but the border a border image or a collapsed
// table paints apart (walk.ts). cells: where a table part's background shows (tableborders.ts), clipping it
export function emitBox(
  el: Element, s: CSSStyleDeclaration, ctx: WalkerCtx, bgImages?: Map<number, BgImage>,
  paint: 'all' | 'background' | 'no-border' = 'all', cells?: DOMRect[],
): void {
  const decorated = paint === 'all' || paint === 'no-border'
  const isInline = s.display === 'inline'
  const rects    = isInline
    ? Array.from((el as HTMLElement).getClientRects())
    : [/^(inline-)?table$/.test(s.display) ? tableBox(el) : el.getBoundingClientRect()]

  const opacity = stackOpacity(ctx)
  const blend   = stackBlend(ctx)
  const boxDecorationBreak = (s as any).boxDecorationBreak === 'clone' ? 'clone' : 'slice'
  // the fragments' widths summed before each, and the radius once: an inline box's rect is the union of its fragments
  const prefix = [0]
  for (const r of rects) prefix.push(prefix.at(-1)! + r.width / PX_PER_PT)
  const total = prefix.at(-1)!
  const elRadius = parseBorderRadius(s, el)
  // the layers and their lists, split once for every fragment and page
  const layerList = imageLayers(s.backgroundImage, ctx.raster)
  const layouts = bgLayouts(s, layerList.length)
  // a scroll container's overflow past its padding box, in pt, which its local layers lie over
  const scroller = !isInline && layouts.some(l => l.local) && [s.overflowX, s.overflowY].some(o => /^(auto|scroll|hidden)$/.test(o))
    ? { w: Math.max(0, el.scrollWidth - el.clientWidth) / PX_PER_PT, h: Math.max(0, el.scrollHeight - el.clientHeight) / PX_PER_PT } : null
  // a table part's cells top first, which the pages (top down) sweep: each takes those it shows, none twice
  const cellBoxes = cells?.map(r => domRectToPt(r, ctx.containerRect)).sort((a, b) => a.y - b.y)

  for (const [rectIndex, domRect] of rects.entries()) {
    if (domRect.width < 0.5 && domRect.height < 0.5) continue
    const { x, y, w, h } = domRectToPt(domRect, ctx.containerRect)

    const { color: bgColor, alpha: bgAlpha } = splitColorAlpha(parseColorAlpha(s.backgroundColor))
    // a fragment can be smaller than the union rect the radius was clamped to
    const baseRadius = isInline ? clampRadiusToBox(elRadius, w, h) : elRadius
    const shadows = decorated ? parseCSSBoxShadow(s.boxShadow) : []

    // an inline box wrapped over lines is cut along the inline axis: with slice, its corners and border stay only at
    // the box's start and end; a block over pages needs no cut, each page showing its part of one shape
    const fragmented    = isInline && rects.length > 1 && boxDecorationBreak === 'slice'
    // the cut sides are the start of every fragment but the first and the end of every
    // one but the last; in RTL the start is the right side
    const startCut      = fragmented && rectIndex > 0
    const endCut        = fragmented && rectIndex < rects.length - 1
    const suppressLeft  = s.direction === 'rtl' ? endCut : startCut
    const suppressRight = s.direction === 'rtl' ? startCut : endCut
    // A sliced inline lays its background layers out on one strip of its fragments end to end, each showing
    // its own part: the fragments before this one (after it, in RTL) sit to its left
    const before = s.direction === 'rtl' ? total - prefix[rectIndex + 1]! : prefix[rectIndex]!
    const strip  = fragmented ? { x: -before, w: total } : null
    const stripRadius = strip ? clampRadiusToBox(elRadius, total, h) : undefined
    const native = nativeControl(el, s)
    const radius = native === 'radio' ? { all: Math.min(w, h) / 2 }
      : native ? { all: pxToPt('2px') }
      : suppressRadiusSide(baseRadius, suppressLeft, suppressRight)

    const bWidths       = native ? perSide(() => pxToPt('1px')) : boxSides(s, 'border')
    const bColorAlphas  = perSide(d => native ? NATIVE_BORDER : parseColorAlpha((s as any)[`border${d}Color`]))
    const bStyles       = perSide(d => native ? 'solid' : (s as any)[`border${d}Style`] as string)

    // background-clip: text can't clip a fill to glyphs in a PDF, so the box paints only its shadow (the text takes a
    // stand-in color); the list is per layer, and the color clips by the last value
    const bgClipList = String((s as any).webkitBackgroundClip || s.backgroundClip || 'border-box')
      .split(',').map(t => t.trim())
    const bgClipText = bgClipList[bgClipList.length - 1] === 'text'
    const paintsFill = !bgClipText && !!bgColor

    // the outline is a ring outside the border box at outline-offset (negative: inside), whole on every fragment, even
    // sliced: leaving cut sides open would take a stroke of some sides only, which the border lacks as well
    const oWidth  = pxToPt(s.outlineWidth || '0px')
    const oStyle  = s.outlineStyle
    const oColorA = (decorated && oWidth > 0 && oStyle && oStyle !== 'none') ? parseColorAlpha(s.outlineColor) : null
    // auto is Chrome's print's focus ring, whatever the width: 2px of the outline's color centered on the outline's
    // edge, inside 1px of white, its corners at least 2px round
    const focus   = oColorA && oStyle === 'auto' ? pxToPt('1px') : 0
    const oGrow   = oColorA ? pxToPt(s.outlineOffset || '0px') + (focus ? 2 * focus : oWidth) : 0
    let oRadius: typeof radius, ringRadius: typeof radius
    if (focus) {
      const edge = growRadius(resolveRadius(radius), oGrow - 2 * focus)
      const out = (by: number): BorderRadius => {
        const c = (k: { h: number; v: number }) => ({ h: Math.max(k.h, 2 * focus) + by, v: Math.max(k.v, 2 * focus) + by })
        return { topLeft: c(edge.tl), topRight: c(edge.tr), bottomRight: c(edge.br), bottomLeft: c(edge.bl) }
      }
      ringRadius = out(focus)
      oRadius = out(2 * focus)
    } else if (oColorA && radius) {
      // rounded corners grow with the outline's offset ring; square corners stay square
      const { tl, tr, br, bl } = growRadius(resolveRadius(radius), oGrow)
      oRadius = { topLeft: tl, topRight: tr, bottomRight: br, bottomLeft: bl }
    }

    // The background color, then the image layers last to first, each clipped to its background-clip box (relative to
    // the fragment's border box), under the border
    const computeGeom = (effH: number) => {
      const clipBoxFor = (kind: string) => insetBox(kind, s, { x: 0, y: 0, w, h: effH }, radius)
      const colorClip = bgClipList.at(-1) ?? 'border-box'
      const fillBox   = clipBoxFor(colorClip)
      const fillInset = fillBox.x !== 0 || fillBox.y !== 0 || fillBox.w !== w || fillBox.h !== effH

      const bgLayers: { layer: BgLayer; index: number; kind: string; box: ReturnType<typeof insetBox> }[] = []
      for (let i = layerList.length - 1; i >= 0; i--) {
        const kind = bgClipList[i % bgClipList.length] ?? 'border-box'
        if (kind === 'text') continue
        // an url() layer that didn't load is left out
        const layer = bgImages?.get(i) ?? parseCssImage(layerList[i] ?? '')
        if (layer && !('url' in layer)) bgLayers.push({ layer, index: i, kind, box: clipBoxFor(kind) })
      }
      return { fillBox, fillInset, bgLayers }
    }

    const spans = paginateSpan(y, h, ctx)
    // a box over pages draws its whole shape on each, the page cutting it, so fill and border run on across the break;
    // with box-decoration-break: clone, a block's part on each page is a whole box of its own height instead
    const blockClone = !isInline && boxDecorationBreak === 'clone' && spans.length > 1
    const defaultGeom = blockClone ? null : computeGeom(h)

    let nextCell = 0, liveCells: Box[] = []
    for (const { page, y: ly } of spans) {
      let by = ly, bh = h
      if (blockClone) {
        const fragTop    = Math.max(0, ly)
        const fragBottom = Math.min(ctx.pageH, ly + h)
        bh = fragBottom - fragTop
        if (bh <= 0.01) continue
        by = fragTop
      }
      const { fillBox, fillInset, bgLayers } = blockClone ? computeGeom(bh) : defaultGeom!

      // shadows ignore the background's alpha and wrap its layers, so they split off when the fill
      // can't carry them: outer ones under the background, inset ones over every layer
      const splitShadow = shadows.length > 0 && (fragmented || !!cells || bgClipText || fillInset || bgAlpha < 1 || bgLayers.length > 0)
      // a sliced inline casts the shadow of its strip, each fragment showing its part, cut where the box is cut
      const shadowRect = (list: typeof shadows) => {
        if (!list.length) return
        if (!strip) return void ctx.commands.push({ type: 'rect', page, x, y: by, w, h: bh, fill: null, shadow: list, radius, opacity, blend } as RectCommand)
        const x0 = suppressLeft ? x : x - OPEN_CLIP, x1 = suppressRight ? x + w : x + w + OPEN_CLIP
        ctx.commands.push({ type: 'clip-push', page, x: x0, y: by - OPEN_CLIP, w: x1 - x0, h: bh + 2 * OPEN_CLIP })
        ctx.commands.push({ type: 'rect', page, x: x + strip.x, y: by, w: strip.w, h: bh, fill: null, shadow: list, radius: stripRadius, opacity, blend } as RectCommand)
        ctx.commands.push({ type: 'clip-pop', page })
      }
      if (splitShadow) shadowRect(shadows.filter(sh => !sh.inset))
      // a page with none of the cells clips the background away
      let shown: Box[] | undefined
      if (cellBoxes) {
        const top = y - ly
        while (nextCell < cellBoxes.length && cellBoxes[nextCell]!.y < top + ctx.pageH) liveCells.push(cellBoxes[nextCell++]!)
        liveCells = liveCells.filter(r => r.y + r.h > top)
        shown = liveCells.map(r => ({ ...r, y: r.y - top }))
      }
      if (shown) {
        ctx.commands.push(shown.length ? { type: 'clip-push', page, path: shown.flatMap(r => roundedRectOps(r.x, r.y, r.w, r.h, resolveRadius(undefined))) }
          : { type: 'clip-push', page, x: 0, y: 0, w: 0, h: 0 })
      }
      // layers that blend mix only with the color and layers under them (CSS Compositing 1): with those, a group of its
      // own, composited with the element's opacity and blend
      const group = bgLayers.some(L => layouts[L.index]!.blend)
      const into: WalkerCtx = group ? { ...ctx, commands: [], opacityStack: [], blendStack: [] } : ctx
      if (paintsFill || (shadows.length && !splitShadow)) {
        // the color's alpha is this fill's alone (stops and shadows carry their own); a part's color reaches over each
        // whole cell it shows behind, past its own box where a cell spans
        const [fx0, fy0] = [Math.min(x + fillBox.x, ...(shown ?? []).map(r => r.x)), Math.min(by + fillBox.y, ...(shown ?? []).map(r => r.y))]
        const [fx1, fy1] = [Math.max(x + fillBox.x + fillBox.w, ...(shown ?? []).map(r => r.x + r.w)), Math.max(by + fillBox.y + fillBox.h, ...(shown ?? []).map(r => r.y + r.h))]
        into.commands.push({
          type: 'rect', page,
          x: fx0, y: fy0, w: fx1 - fx0, h: fy1 - fy0,
          fill:     paintsFill ? bgColor : null,
          shadow:   splitShadow ? undefined : (shadows.length ? shadows : undefined),
          radius:   fillBox.radius,
          opacity: combineOpacity(group ? undefined : opacity, bgAlpha),
          blend: group ? undefined : blend,
        } as RectCommand)
      }

      for (const L of bgLayers) {
        const layout = layouts[L.index]!
        if (group) into.blendStack = layout.blend ? [layout.blend] : []
        if (layout.local && scroller) {
          // a scroll container's local layer lies on its scrollable area at scroll 0, painted with its contents: inside
          // its padding box, never under the border
          const area = { x, y: by, w: w + scroller.w, h: bh + scroller.h }
          into.commands.push({ type: 'clip-push', page, ...insetBox('padding-box', s, { x, y: by, w, h: bh }, radius) })
          emitBgImage(s, layout, L.layer, into, page, area, insetBox(L.kind, s, area))
          into.commands.push({ type: 'clip-pop', page })
          continue
        }
        // a clone part lays its layers out on the whole box from its own top, as Chrome's print does
        emitBgImage(s, layout, L.layer, into, page,
          strip ? { x: x + strip.x, y: by, w: strip.w, h: bh } : { x, y: by, w, h: blockClone ? h : bh }, { ...L.box, x: x + L.box.x, y: by + L.box.y })
      }
      if (group) ctx.commands.push({ type: 'form', page, dy: 0, commands: into.commands, group: true, opacity, blend })
      if (shown) ctx.commands.push({ type: 'clip-pop', page })
      if (splitShadow) shadowRect(shadows.filter(sh => sh.inset))

      if (paint === 'all') paintSides(ctx, page, { x, y: by, w, h: bh }, bWidths, bStyles, bColorAlphas, radius, suppressLeft, suppressRight)
      if (oColorA && w + oGrow * 2 > 0 && bh + oGrow * 2 > 0) {
        const outlineAt = ctx.commands.length
        const ring = (grow: number, width: number, style: string, color: ColorAlpha, r: typeof radius) => paintSides(ctx, page,
          { x: x - grow, y: by - grow, w: w + grow * 2, h: bh + grow * 2 }, perSide(() => width), perSide(() => style), perSide(() => color), r, false, false)
        if (focus) {
          ring(oGrow, focus, 'solid', [255, 255, 255, 255], oRadius)
          ring(oGrow - focus, 2 * focus, 'solid', oColorA, ringRadius)
        } else ring(oGrow, oWidth, oStyle, oColorA, oRadius)
        setPhase(ctx.commands, outlineAt, PHASE.outline)
      }
    }
  }
}

// A multi-column box's rules as Chrome draws them: centered in each gap between two columns with content, the content
// box tall, styled as a start-side border. shortcut: one row of columns, horizontal; upgrade when a template needs more
export function emitColumnRules(el: Element, s: CSSStyleDeclaration, ctx: WalkerCtx): void {
  const style = s.columnRuleStyle, width = parseFloat(s.columnRuleWidth) || 0
  if (style === 'none' || style === 'hidden' || width <= 0) return
  const count = parseInt(s.columnCount), colWidth = parseFloat(s.columnWidth)
  if (isNaN(count) && isNaN(colWidth)) return
  const ca = parseColorAlpha(s.columnRuleColor)
  if (!ca?.[3]) return
  const r = el.getBoundingClientRect(), [pt, pr, pb, pl] = boxSides(s, 'padding').map(v => v * PX_PER_PT) as [number, number, number, number]
  const left = r.left + el.clientLeft + pl, top = r.top + el.clientTop + pt
  const W = el.clientWidth - pl - pr, H = el.clientHeight - pt - pb
  // columns go along the inline axis: down the page in a vertical writing mode, where the rules run across it
  const vertical = !s.writingMode.startsWith('horizontal'), I = vertical ? H : W, B = vertical ? W : H
  const gap = s.columnGap === 'normal' ? parseFloat(s.fontSize) : (resolveLength(s.columnGap, I / PX_PER_PT) ?? 0) * PX_PER_PT
  // the used column count and width (CSS Multi-column 1, 3.4)
  let n = isNaN(colWidth) ? count : Math.max(1, Math.floor((I + gap) / (colWidth + gap)))
  if (!isNaN(count)) n = Math.min(n, count)
  const step = (I + gap) / n
  if (!(n >= 2) || !Number.isFinite(n) || B <= 0) return
  const rtl = s.direction === 'rtl'
  const range = el.ownerDocument.createRange()
  range.selectNodeContents(el)
  const used = new Set<number>()
  for (const q of Array.from(range.getClientRects())) {
    if (q.width <= 0 || q.height <= 0) continue
    const at = vertical ? (rtl ? top + H - q.bottom : q.top - top) : rtl ? left + W - q.right : q.left - left
    used.add(Math.max(0, Math.min(n - 1, Math.floor((at + gap / 2) / step))))
  }
  const { color, alpha } = splitColorAlpha(ca)
  const w = width / PX_PER_PT, opacity = combineOpacity(stackOpacity(ctx), alpha), blend = stackBlend(ctx)
  // bands across the rule as [from, to, color], from its start side
  const shades = BORDER_3D.has(style) ? border3dShades(ca) : null
  const bands: Array<[number, number, Color]> = shades ? border3dBands(style, vertical ? (rtl ? 2 : 0) : rtl ? 1 : 3, true).map(([f0, f1, dark]) => [f0, f1, splitColorAlpha(dark ? shades.dark : shades.light).color!])
    : style === 'double' && width >= DOUBLE_MIN_PX ? [[0, doubleStripes(width)[0], color!], [doubleStripes(width)[1], 1, color!]] : [[0, 1, color!]]
  const x0 = (left - ctx.containerRect.left) / PX_PER_PT, y = (top - ctx.containerRect.top) / PX_PER_PT, h = H / PX_PER_PT
  const lineStyle = style === 'dashed' || style === 'dotted' ? style : 'solid'
  // over the columns with content, which the content bounds, however many columns the box asks for
  for (const i of [...used].sort((a, b) => a - b)) {
    if (!i || !used.has(i - 1)) continue
    const origin = vertical ? top : left, size = vertical ? H : W, offset = vertical ? ctx.containerRect.top : ctx.containerRect.left
    const start = ((rtl ? origin + size - i * step + gap / 2 : origin + i * step - gap / 2) - offset) / PX_PER_PT + (rtl ? w / 2 : -w / 2)
    for (const [f0, f1, c] of bands) {
      const at = start + (rtl ? -1 : 1) * (f0 + f1) / 2 * w
      if (vertical) {
        const { page, y: ly } = paginate(at, ctx.pageH)
        ctx.commands.push({ type: 'line', page, x1: x0, y1: ly, x2: x0 + W / PX_PER_PT, y2: ly, width: (f1 - f0) * w, color: c, lineStyle, opacity, blend } as LineCommand)
        continue
      }
      for (const { page, y: ly } of paginateSpan(y, h, ctx)) {
        ctx.commands.push({ type: 'line', page, x1: at, y1: ly, x2: at, y2: ly + h, width: (f1 - f0) * w, color: c, lineStyle, opacity, blend } as LineCommand)
      }
    }
  }
}

// The nearest ancestor clamping its lines (-webkit-line-clamp), which counts the lines of
// its block descendants too
function lineClampBox(el: Element, cache: Map<Element, Element | null>): Element | null {
  const hit = cache.get(el)
  if (hit !== undefined) return hit
  const clamp = (styleOf(el) as any).webkitLineClamp as string | undefined
  const found = clamp && clamp !== 'none' ? el : el.parentElement ? lineClampBox(el.parentElement, cache) : null
  cache.set(el, found)
  return found
}

// ::first-letter/::first-line apply to the block's opening text – this node
// carries them only if nothing (element or non-blank text) precedes it
function isFirstContentOfBlock(textNode: Text): boolean {
  let n = textNode.previousSibling
  while (n) {
    if (n.nodeType === Node.ELEMENT_NODE) return false
    if (n.nodeType === Node.TEXT_NODE && (n.textContent ?? '').trim()) return false
    n = n.previousSibling
  }
  return true
}

// getComputedStyle(el, pseudo) resolves even when no rule matched, so only a value unlike the element's own shows one
function pseudoTextOverride(el: Element, which: '::first-letter' | '::first-line', s: CSSStyleDeclaration): CSSStyleDeclaration | null {
  const p = styleOf(el, which)
  const differs = p.fontSize !== s.fontSize || p.fontFamily !== s.fontFamily ||
    p.fontWeight !== s.fontWeight || p.fontStyle !== s.fontStyle ||
    p.color !== s.color || p.letterSpacing !== s.letterSpacing ||
    p.textTransform !== s.textTransform || p.fontVariantNumeric !== s.fontVariantNumeric ||
    p.fontFeatureSettings !== s.fontFeatureSettings || (which === '::first-letter' && p.cssFloat !== 'none')
  return differs ? p : null
}

interface LineStyle {
  fontRef:     ResolvedFont
  sizePt:      number
  color:       Color
  textOpacity: number | undefined
  lsPt:        number | undefined
  draw:        boolean
  stroke:      TextPaint['stroke']
  strokeOnly:  boolean
  strokeOpacity: number | undefined
}

// A flex or grid container makes each in-flow text run an anonymous item, which an element inserted among the
// children isn't: alone, a probe would align on its own (align-items: center centers it), not on the text's baseline
function baselineNeedsWrapper(parentEl: Element): boolean {
  return isFlexOrGrid(styleOf(parentEl).display)
}

// What daeepdf inserts to measure: as if no template rule matched it, so a rule for every span can't move it
const PROBE_RESET = 'all:revert!important;'
const ANCHOR = `${PROBE_RESET}display:inline!important;font-size:0!important;line-height:0!important;vertical-align:baseline!important;`

// A text run's baseline (viewport px), from a zero-size vertical-align: baseline anchor; in a flex or grid container
// the anchor and the text share an inline wrapper first, so they stay one item on one line box
function measureBaselineY(parentEl: Element, textNode: Text, before: boolean): number {
  const anchor = parentEl.ownerDocument.createElement('span')
  anchor.style.cssText = ANCHOR
  if (!baselineNeedsWrapper(parentEl)) {
    parentEl.insertBefore(anchor, before ? textNode : textNode.nextSibling)
    const y = anchor.getBoundingClientRect().top
    parentEl.removeChild(anchor)
    return y
  }
  const wrapper = parentEl.ownerDocument.createElement('span')
  wrapper.style.cssText = `${PROBE_RESET}display:inline!important`
  parentEl.insertBefore(wrapper, textNode)
  if (before) { wrapper.appendChild(anchor); wrapper.appendChild(textNode) }
  else        { wrapper.appendChild(textNode); wrapper.appendChild(anchor) }
  const y = anchor.getBoundingClientRect().top
  parentEl.insertBefore(textNode, wrapper)
  parentEl.removeChild(wrapper)
  return y
}

const LIGATURES: Record<string, [string[], 0 | 1]> = {
  'common-ligatures': [['liga', 'clig'], 1], 'no-common-ligatures': [['liga', 'clig'], 0],
  'discretionary-ligatures': [['dlig'], 1], 'no-discretionary-ligatures': [['dlig'], 0],
  'historical-ligatures': [['hlig'], 1], 'no-historical-ligatures': [['hlig'], 0],
  contextual: [['calt'], 1], 'no-contextual': [['calt'], 0],
}
const OPTIONAL_LIGATURES = ['liga', 'clig', 'dlig', 'hlig', 'calt']
const FORMS: Record<string, string> = {
  'lining-nums': 'lnum', 'oldstyle-nums': 'onum', 'proportional-nums': 'pnum', 'tabular-nums': 'tnum', 'diagonal-fractions': 'frac',
  'stacked-fractions': 'afrc', ordinal: 'ordn', 'slashed-zero': 'zero', jis78: 'jp78', jis83: 'jp83', jis90: 'jp90', jis04: 'jp04',
  simplified: 'smpl', traditional: 'trad', 'full-width': 'fwid', 'proportional-width': 'pwid', ruby: 'ruby', 'historical-forms': 'hist',
}

// Chrome's print order (measured): optimizeSpeed's no-ligatures, font-variant-ligatures, font-kerning, caps, numeric,
// east-asian, alternates, font-feature-settings, then what those can't undo: letter-spacing's no-ligatures, position
function fontFeatures(values: FeatureValues, s: CSSStyleDeclaration, font: FontRef & { family?: string }, text: string): string | undefined {
  const out: string[] = []
  const set = (tags: string[], on: 0 | 1) => out.push(...tags.map(t => on ? `"${t}"` : `"${t}" 0`))
  if (s.textRendering.toLowerCase() === 'optimizespeed') set(['liga', 'clig', 'calt'], 0)
  if (s.fontVariantLigatures === 'none') set(OPTIONAL_LIGATURES, 0)
  else for (const k of s.fontVariantLigatures.split(' ')) if (LIGATURES[k]) set(...LIGATURES[k]!)
  if (s.fontKerning === 'none') set(['kern'], 0)
  set(capsFor(s, font, text).tags, 1)
  set(`${s.fontVariantNumeric} ${s.fontVariantEastAsian} ${s.fontVariantAlternates}`.split(' ').flatMap(k => FORMS[k] ?? []), 1)
  if (s.fontVariantAlternates.includes('(')) out.push(...alternates(values, s.fontVariantAlternates, font.family ?? familyList(s.fontFamily)[0] ?? ''))
  if (s.fontFeatureSettings !== 'normal') out.push(s.fontFeatureSettings)
  if (parseFloat(s.letterSpacing)) set(OPTIONAL_LIGATURES, 0)
  if (s.fontVariantPosition === 'super') set(['sups'], 1)
  else if (s.fontVariantPosition === 'sub') set(['subs'], 1)
  return out.join(', ') || undefined
}

// font-variant-alternates' functions as OpenType features, their names the numbers @font-feature-values gives them for
// the family: a style set or character variant each named, the others one value
function alternates(values: FeatureValues, value: string, family: string): string[] {
  const named = values.get(family.toLowerCase()), out: string[] = []
  for (const [, fn, args] of value.matchAll(/(stylistic|styleset|character-variant|swash|ornaments|annotation)\(([^)]*)\)/g)) {
    const block = fn === 'character-variant' ? 'characterVariant' : fn!
    for (const name of args!.split(',').map(a => a.trim())) {
      const v = named?.get(block)?.get(name)
      if (!v?.length) continue
      if (block === 'styleset') out.push(...v.filter(n => n >= 1 && n <= 20).map(n => `"ss${String(n).padStart(2, '0')}"`))
      else if (block === 'characterVariant') { if (v[0]! >= 1 && v[0]! <= 99) out.push(`"cv${String(v[0]).padStart(2, '0')}" ${v[1] ?? 1}`) }
      else out.push(...ALTERNATE_TAGS[block]!.map(t => `"${t}" ${v[0]}`))
    }
  }
  return out
}
const ALTERNATE_TAGS: Record<string, string[]> = { stylistic: ['salt'], swash: ['swsh', 'cswh'], ornaments: ['ornm'], annotation: ['nalt'] }

// Each family's @font-feature-values, by block (stylistic, styleset, ...) and name
export type FeatureValues = Map<string, Map<string, Map<string, number[]>>>
export function authorFeatureValues(doc: Document): FeatureValues {
  const byFamily: FeatureValues = new Map()
  const read = (rules: CSSRuleList) => {
    for (const r of Array.from(rules)) {
      // CSSRule.FONT_FEATURE_VALUES_RULE
      if (r.type === 14) {
        const rule = r as CSSRule & { fontFamily: string } & Record<string, { forEach(f: (v: number[], k: string) => void): void } | undefined>
        for (const family of familyList(rule.fontFamily)) {
          const blocks = byFamily.get(family.toLowerCase()) ?? new Map<string, Map<string, number[]>>()
          byFamily.set(family.toLowerCase(), blocks)
          for (const block of ['stylistic', 'styleset', 'characterVariant', 'swash', 'ornaments', 'annotation']) {
            const into = blocks.get(block) ?? new Map<string, number[]>()
            blocks.set(block, into)
            rule[block]?.forEach((v, k) => into.set(k, [...v]))
          }
        }
      } else if ('cssRules' in r) read((r as CSSGroupingRule).cssRules)
    }
  }
  for (const sheet of Array.from(doc.styleSheets)) {
    try { read(sheet.cssRules) } catch { /* a cross-origin sheet's rules can't be read */ }
  }
  return byFamily
}

// The OpenType script of text's first letter in a script with capitals, which a font's caps features are looked up in
const CASED_SCRIPTS: [RegExp, string][] = [[/\p{sc=Latin}/u, 'latn'], [/\p{sc=Greek}/u, 'grek'], [/\p{sc=Cyrillic}/u, 'cyrl'],
  [/\p{sc=Armenian}/u, 'armn'], [/\p{sc=Georgian}/u, 'geor'], [/\p{sc=Cherokee}/u, 'cher'], [/\p{sc=Coptic}/u, 'copt'],
  [/\p{sc=Glagolitic}/u, 'glag'], [/\p{sc=Adlam}/u, 'adlm'], [/\p{sc=Deseret}/u, 'dsrt'], [/\p{sc=Osage}/u, 'osge']]
function casedScript(text: string): string {
  for (const c of text) for (const [re, tag] of CASED_SCRIPTS) if (re.test(c)) return tag
  return ''
}

const SMALL_CAPS_SCALE = 0.7
// A synthesized small capital's size: Blink scales the font and rounds it to whole px (CreateScaledFontData), its
// optical size staying the text's
const smallCapsSize = (sizePt: number): number => Math.round(sizePt * PX_PER_PT * SMALL_CAPS_SCALE) / PX_PER_PT
type CapsSynthesis = 'small' | 'all' | 'unicase' | 'unicase-smcp'

// font-variant-caps as Chrome's print takes it (measured): the font's features (petite caps falling back to small),
// else synthesized at 0.7 unless font-synthesis-small-caps is none, titling never; unicase without unic uses smcp
function capsFor(s: CSSStyleDeclaration, font: FontRef, text: string): { tags: string[]; synthesis: CapsSynthesis | null } {
  const mode = s.fontVariantCaps
  if (mode === 'normal') return { tags: [], synthesis: null }
  const offered = font_features(font.name, font.style, font.weight, casedScript(text))
  const has = (...tags: string[]) => tags.every(t => offered.has(t))
  const synthesize = (synthesis: CapsSynthesis) =>
    ({ tags: [], synthesis: s.getPropertyValue('font-synthesis-small-caps') === 'none' ? null : synthesis })
  const small = has('smcp') ? { tags: ['smcp'], synthesis: null } : synthesize('small')
  const all = has('smcp', 'c2sc') ? { tags: ['smcp', 'c2sc'], synthesis: null } : synthesize('all')
  switch (mode) {
    case 'small-caps': return small
    case 'all-small-caps': return all
    case 'petite-caps': return has('pcap') ? { tags: ['pcap'], synthesis: null } : small
    case 'all-petite-caps': return has('pcap', 'c2pc') ? { tags: ['pcap', 'c2pc'], synthesis: null } : all
    case 'unicase': return has('unic') ? { tags: ['unic'], synthesis: null } : synthesize(has('smcp') ? 'unicase-smcp' : 'unicase')
    case 'titling-caps': return { tags: ['titl'], synthesis: null }
    default: return { tags: [], synthesis: null }
  }
}

// Each piece at its own size: lowercase as capitals at 0.7 (small), every character so (all), all but lowercase shrunk
// (unicase), or capitals lowercased into the font's small caps (smcp); `source` is what a piece copies as
function capsPieces(text: string, s: CSSStyleDeclaration, font: FontRef): { text: string; source: string; small: boolean; smcp: boolean }[] {
  const synthesis = capsFor(s, font, text).synthesis
  if (!synthesis) return [{ text, source: text, small: false, smcp: false }]
  const isLower = (c: string) => c !== c.toUpperCase(), isUpper = (c: string) => c !== c.toLowerCase()
  const pieces: { text: string; source: string; small: boolean; smcp: boolean }[] = []
  for (const c of text) {
    const piece = synthesis === 'small' ? { text: isLower(c) ? c.toUpperCase() : c, small: isLower(c), smcp: false }
      : synthesis === 'all' ? { text: c.toUpperCase(), small: true, smcp: false }
      : synthesis === 'unicase' ? { text: c, small: !isLower(c), smcp: false }
      : { text: isUpper(c) ? c.toLowerCase() : c, small: false, smcp: isUpper(c) }
    // all-small-caps' spaces stay apart from its words, so each word copies on its own
    const last = pieces.at(-1), apart = synthesis === 'all' && !!last && /\s/.test(c) !== /\s/.test(last.source.at(-1)!)
    if (last && last.small === piece.small && last.smcp === piece.smcp && !apart) { last.text += piece.text; last.source += c }
    else pieces.push({ ...piece, source: c })
  }
  return pieces
}

const pieceFeatures = (features: string | undefined, smcp: boolean): string | undefined =>
  smcp ? [features, '"smcp"'].filter(Boolean).join(', ') : features

// A run's glyph size: sizePt scaled by its face's @font-face size-adjust, and set by font-size-adjust, as Chrome draws
// its glyphs
const glyphSize = (node: Node, ctx: WalkerCtx, sizePt: number, font: ResolvedFont, s: CSSStyleDeclaration): number => {
  const size = sizePt * sizeAdjust(node.ownerDocument!, ctx.registeredFonts, font.family, s)
  return String((s as any).fontSizeAdjust ?? 'none') === 'none' ? size : adjustedSize(node, ctx, size, font, s)
}

// The size font-size-adjust gives a family's glyphs: the size at which they, with the optical size it sets, draw a
// string as wide as Chrome lays it out, since an opsz axis moves the x-height the adjustment is measured by
const ADJUST_TEXT = 'x'.repeat(40)
const adjustedSizes = new WeakMap<Document, Map<string, number>>()
function adjustedSize(node: Node, ctx: WalkerCtx, sizePt: number, font: ResolvedFont, s: CSSStyleDeclaration): number {
  const doc = node.ownerDocument!, adjust = String((s as any).fontSizeAdjust)
  const key = [font.name, font.family, sizePt, s.fontSize, s.fontWeight, s.fontStyle, s.fontStretch, s.fontOpticalSizing, s.fontVariationSettings, adjust].join('|')
  let known = adjustedSizes.get(doc)
  if (!known) adjustedSizes.set(doc, known = new Map())
  const hit = known.get(key)
  if (hit !== undefined) return hit
  const probe = doc.createElement('span'), at = (node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement) ?? doc.body
  probe.style.cssText = `${PROBE_RESET}position:absolute!important;visibility:hidden!important;white-space:pre!important;` +
    'font-kerning:none!important;letter-spacing:0!important;word-spacing:0!important;text-transform:none!important;' +
    `font-family:${JSON.stringify(font.family)}!important;font-weight:${s.fontWeight}!important;font-style:${s.fontStyle}!important;` +
    `font-stretch:${s.fontStretch}!important;font-size:${s.fontSize}!important;font-size-adjust:${adjust}!important;` +
    `font-optical-sizing:${s.fontOpticalSizing}!important;font-variation-settings:${s.fontVariationSettings}!important`
  probe.textContent = ADJUST_TEXT
  at.appendChild(probe)
  const target = probe.getBoundingClientRect().width / PX_PER_PT
  probe.remove()
  let size = sizePt
  for (let i = 0; i < 4 && target > 0; i++) {
    const variations = textFace(doc, ctx.registeredFonts, font, s, size).variations ?? ''
    const width = runAdvance(ADJUST_TEXT, font.name, font.style, font.weight, variations, size, 0, 0, '')
    if (!(width > 0)) break
    size *= target / width
  }
  known.set(key, size)
  return size
}

function textAdvance(values: FeatureValues, text: string, font: FontRef, variations: string | undefined, size: number, caps: CSSStyleDeclaration, ls?: number, ws?: number): number {
  const features = fontFeatures(values, caps, font, text)
  return capsPieces(text, caps, font).reduce((sum, pc) => sum +
    runAdvance(pc.text, font.name, font.style, font.weight, variations ?? '', pc.small ? smallCapsSize(size) : size, ls, ws, pieceFeatures(features, pc.smcp)), 0)
}

// A run of text as it paints, the one painter of every run (a line's, a first letter's, a column's, a marker's): its
// text-shadows under it, the last listed lowest
function pushText(ctx: WalkerCtx, run: TextCommand, shadows: BoxShadow[], order = 'normal'): void {
  for (let i = shadows.length - 1; i >= 0; i--) pushShadow(ctx, run, shadows[i]!)
  // paint-order's stroke under the fill: drawn from the outlines first, so the text is written once. shortcut: a
  // column's, or a run whose outlines can't be read, keeps its stroke over the fill
  const under = run.stroke && run.strokeWidth && !run.strokeOnly && !run.vertical && strokeBeforeFill(order) ? runPath(ctx.ink, run, 0, 0) : null
  if (!under?.length) return void ctx.commands.push(run)
  const { stroke, strokeWidth, strokeOpacity, ...fill } = run, opacity = strokeOpacity ?? run.opacity
  ctx.commands.push({ type: 'path', page: run.page, ops: under, stroke: stroke!, strokeWidth: strokeWidth! + (run.bold ? run.size / 32 : 0),
    ...opacity !== undefined && { opacity }, ...run.blend && { blend: run.blend } }, fill)
}

// As Chrome's print, a shape, not text: the outlines (a synthetic bold's stroke too) blurred by a Gaussian of half the
// radius at 216 dpi. shortcut: a column's, or unreadable outlines, copy the text, blur cutting alpha; upgrade if needed
function pushShadow(ctx: WalkerCtx, run: TextCommand, sh: BoxShadow): void {
  const { color, alpha } = splitColorAlpha(sh.color)
  if (!color || alpha <= 0) return
  const opacity = combineOpacity(stackOpacity(ctx), alpha), blend = stackBlend(ctx), bold = run.bold ? run.size / 32 : 0
  const paint = { ...opacity !== undefined && { opacity }, ...blend && { blend } }
  const ops = run.vertical ? null : runPath(ctx.ink, run, sh.x, sh.y)
  if (!ops) {
    const { stroke, strokeWidth, strokeOnly, strokeOpacity, ...fill } = run
    ctx.commands.push({ ...fill, x: run.x + sh.x, y: run.y + sh.y, color, opacity: combineOpacity(stackOpacity(ctx), alpha * (sh.blur ? 0.55 : 1)) } as TextCommand)
    return
  }
  if (!ops.length) return
  if (!sh.blur) {
    ctx.commands.push({ type: 'path', page: run.page, ops, fill: color, ...bold && { stroke: color, strokeWidth: bold }, ...paint })
    return
  }
  // 3 sigmas past the glyphs
  const box = opsBounds(ops), reach = sh.blur * 1.5 + bold
  const x = box.x - reach, y = box.y - reach, w = box.w + 2 * reach, h = box.h + 2 * reach
  const raster = rasterCanvas(ctx.raster, w, h)
  if (!raster) return
  const { canvas, scale } = raster, c = canvas.getContext('2d')!
  c.filter = `blur(${sh.blur / 2 * scale}px)`
  c.setTransform(scale, 0, 0, scale, -x * scale, -y * scale)
  c.fillStyle = c.strokeStyle = `rgb(${color.join(',')})`
  const path = new Path2D()
  for (const s of ops) {
    const a = s.args
    if (s.op === 'm') path.moveTo(a[0]!, a[1]!)
    else if (s.op === 'l') path.lineTo(a[0]!, a[1]!)
    else if (s.op === 'c') path.bezierCurveTo(a[0]!, a[1]!, a[2]!, a[3]!, a[4]!, a[5]!)
    else path.closePath()
  }
  c.fill(path)
  if (bold) { c.lineWidth = bold; c.stroke(path) }
  const src = canvasToPngBytes(canvas, ctx.raster.report)
  if (src) ctx.commands.push({ type: 'image', page: run.page, src, format: 'png', x, y, w, h, ...paint })
}

// Each small-caps piece starts where the last ends and copies as the letters it stands for, as in Chrome's print;
// returns the runs drawn, shadows aside, which skip-ink cuts decorations by
function paintText(ctx: WalkerCtx, run: TextCommand, caps: CSSStyleDeclaration, shadows: BoxShadow[]): TextCommand[] {
  const pieces = capsPieces(run.text, caps, { name: run.font, style: run.style, weight: run.weight })
  if (pieces.length === 1 && !pieces[0]!.small && !pieces[0]!.smcp) { pushText(ctx, run, shadows, caps.paintOrder); return [run] }
  let x = run.x
  return pieces.map(pc => {
    const size = pc.small ? smallCapsSize(run.size) : run.size, features = pieceFeatures(run.features, pc.smcp)
    const maxWidth = runAdvance(pc.text, run.font, run.style, run.weight, run.variations ?? '', size, run.letterSpacing, run.wordSpacing, features)
    const piece: TextCommand = { ...run, text: pc.text, x, size, maxWidth, ...features && { features }, ...pc.source !== pc.text && { copiedText: pc.source } }
    pushText(ctx, piece, shadows, caps.paintOrder)
    x += maxWidth
    return piece
  })
}

// Chrome prints a line on every page its glyph box (top to bottom, viewport px) reaches: what it drew since command
// `from` on its baseline's page (text, shadows, decorations) goes again on each other page, its text as artifacts
function spill(ctx: WalkerCtx, from: number, top: number, bottom: number): void {
  const pages = paginateSpan((top - ctx.containerRect.top) / PX_PER_PT, (bottom - top) / PX_PER_PT, ctx).map(span => span.page)
  if (pages.length < 2) return
  const drawn = ctx.commands.slice(from)
  for (const page of pages) {
    for (const cmd of drawn) {
      if (cmd.page === page) continue
      const dy = (cmd.page - page) * ctx.pageH
      if (cmd.type === 'text') ctx.commands.push({ ...cmd, page, y: cmd.y + dy, spill: true })
      else if (cmd.type === 'line') ctx.commands.push({ ...cmd, page, y1: cmd.y1 + dy, y2: cmd.y2 + dy })
      else if (cmd.type === 'path') ctx.commands.push({ ...cmd, page, ops: translateOps(cmd.ops, 0, dy) })
      else if (cmd.type === 'image') ctx.commands.push({ ...cmd, page, y: cmd.y + dy })
      else if (cmd.type === 'clip-push' && cmd.path) ctx.commands.push({ ...cmd, page, path: translateOps(cmd.path, 0, dy) })
      else if (cmd.type === 'clip-pop') ctx.commands.push({ ...cmd, page })
    }
  }
}

const inkOf = (s: CSSStyleDeclaration, runs: TextCommand[]): TextCommand[] => s.textDecorationSkipInk === 'none' ? [] : runs

const fontKey = (s: CSSStyleDeclaration): string =>
  `${s.fontFamily}|${s.fontSize}|${s.fontWeight}|${s.fontStyle}|${s.fontStretch}|${(s as any).fontSizeAdjust ?? ''}`

// Ascent and height in whole px, as Chrome on macOS rounds them (a column's line-through takes the ascent); measured
// once a font on its first word in an out-of-flow probe, as in flow a break's spacer float could hold it up
function fontBox(parentEl: Element, textNode: Text, s: CSSStyleDeclaration, ctx: WalkerCtx): { ascent: number; height: number } {
  const key = fontKey(s)
  let box = ctx.fontBoxes.get(key)
  if (!box) {
    const doc = parentEl.ownerDocument, probe = doc.createElement('span'), anchor = doc.createElement('span')
    probe.style.cssText = `${PROBE_RESET}position:absolute!important;display:block!important;visibility:hidden!important;white-space:pre!important;` +
      'writing-mode:horizontal-tb!important;' +
      'font:inherit!important;font-variation-settings:inherit!important;font-feature-settings:inherit!important;font-optical-sizing:inherit!important;font-size-adjust:inherit!important'
    anchor.style.cssText = ANCHOR
    probe.append(anchor, textNode.data.trim().split(/\s/)[0] || 'x')
    parentEl.appendChild(probe)
    const range = doc.createRange()
    range.selectNodeContents(probe.lastChild!)
    const text = range.getBoundingClientRect()
    box = { ascent: anchor.getBoundingClientRect().top - text.top, height: text.height }
    probe.remove()
    ctx.fontBoxes.set(key, box)
  }
  return box
}

const baselineOffset = (parentEl: Element, textNode: Text, s: CSSStyleDeclaration, ctx: WalkerCtx): number =>
  fontBox(parentEl, textNode, s, ctx).ascent

interface TextPaint { color: Color; alpha: number; draw: boolean; stroke: { color: Color; width: number; alpha: number } | null; strokeOnly: boolean }

// How text in style s paints. A transparent fill paints nothing but is still text, drawn at alpha 0, with two
// exceptions: background-clip:text takes a stand-in color, and -webkit-text-stroke still outlines the glyphs.
function resolveTextPaint(s: CSSStyleDeclaration): TextPaint {
  // -webkit-text-fill-color overrides color for painting (it defaults to the color
  // value) – the gradient-text pattern almost always uses text-fill-color:transparent
  const colorSrc = String((s as any).webkitTextFillColor || s.color)
  const colorAlphaVal = parseColorAlpha(colorSrc)
  const { color: colorRgb, alpha } = splitColorAlpha(colorAlphaVal)
  let color = colorRgb ?? ([0, 0, 0] as Color)
  let draw  = true, unseen = false
  // transparent parses to null like "no color", which would fall back to black. A PDF can't clip a
  // fill to glyphs, so background-clip:text takes the first gradient stop or background color
  if (colorAlphaVal === null && isTransparentColor(colorSrc)) {
    let sub: Color | null = null
    const clipsText = String((s as any).webkitBackgroundClip || s.backgroundClip || '').includes('text')
    if (clipsText) {
      if (s.backgroundImage && s.backgroundImage !== 'none') {
        for (const layer of splitByTopLevelComma(s.backgroundImage)) {
          const g = parseCSSGradient(layer.trim())
          const gs0 = g?.stops[0]
          if (gs0) { sub = [gs0.color[0], gs0.color[1], gs0.color[2]]; break }
        }
      }
      if (!sub) {
        const bg = parseColorAlpha(s.backgroundColor)
        if (bg) sub = [bg[0], bg[1], bg[2]]
      }
    }
    if (sub) color = sub
    // clipped text with no stand-in is black, as readable beats invisible
    else if (!clipsText) { draw = false; unseen = true }
  }
  // -webkit-text-stroke – PDF strokes glyph outlines natively (render mode 1/2);
  // a transparent fill with a stroke means stroke-only (mode 1), not invisible text
  const tsWidthPt = pxToPt(String((s as any).webkitTextStrokeWidth || '0px'))
  const ts        = splitColorAlpha(tsWidthPt > 0 ? parseColorAlpha(String((s as any).webkitTextStrokeColor || '')) : null)
  const stroke    = ts.color ? { color: ts.color, width: tsWidthPt, alpha: ts.alpha } : null
  if (unseen && !stroke) return { color, alpha: 0, draw: true, stroke: null, strokeOnly: false }
  // stroke-only text paints at the stroke's alpha
  return { color, alpha: !draw && stroke ? stroke.alpha : alpha, draw: draw || !!stroke, stroke, strokeOnly: !draw && !!stroke }
}

// A stroke more or less translucent than its fill keeps its own alpha (PDF's CA, apart from the fill's ca)
function strokeOpacity({ stroke, alpha }: TextPaint, stack: number | undefined): number | undefined {
  return stroke && stroke.alpha !== alpha ? combineOpacity(stack, stroke.alpha) ?? 1 : undefined
}

// A column's characters in runs, each upright or turned a quarter clockwise as Chrome draws them: all alike under
// text-orientation upright or sideways, under mixed by UAX #50 per cluster (Blink's OrientationIterator)
function orientationRuns<T extends { ch: string }>(chars: T[], orientation: string): { turned: boolean; chars: T[] }[] {
  const runs: { turned: boolean; chars: T[] }[] = [], pictographic = (ch: string) => /^\p{Extended_Pictographic}/u.test(ch)
  let base = '', prev = ''
  for (const c of chars) {
    const last = runs.at(-1)
    const joined = !!last && (/^[\p{Grapheme_Extend}\u200D]/u.test(c.ch) || (prev === '\u200D' && pictographic(c.ch) && pictographic(base)))
    if (!joined) base = c.ch
    const turned = orientation === 'sideways' || (orientation !== 'upright' && (joined ? last!.turned : !uprightInMixed(c.ch.codePointAt(0)!)))
    if (last?.turned === turned) last.chars.push(c)
    else runs.push({ turned, chars: [c] })
    prev = c.ch
  }
  return runs
}

// A turned run's characters in pieces each set one way along its line, as Chrome's bidi ordered them: a character
// starting where the one before ends goes forward, one ending where it starts goes back (a cluster shares one box)
function bidiPieces<T>(chars: T[], start: (c: T) => number, end: (c: T) => number): { rtl: boolean; chars: T[] }[] {
  const pieces: { rtl?: boolean; chars: T[] }[] = [], near = (a: number, b: number) => Math.abs(a - b) < 0.5
  for (const c of chars) {
    const piece = pieces.at(-1), prev = piece?.chars.at(-1)
    const joined = !!prev && near(start(c), start(prev)) && near(end(c), end(prev))
    const forward = !!prev && near(start(c), end(prev)), back = !!prev && near(end(c), start(prev))
    if (piece && (joined || (forward && piece.rtl !== true) || (back && piece.rtl !== false))) {
      if (!joined && forward !== back) piece.rtl ??= back
      piece.chars.push(c)
    } else pieces.push({ chars: [c] })
  }
  return pieces.map(p => ({ rtl: !!p.rtl, chars: p.chars }))
}

// captureTextNode's sibling for text in columns (vertical-* and sideways-*), with its shadows, letter-spacing and
// decorations; no ellipsis, first-letter/line or per-character font fallback
export function captureVerticalTextNode(
  textNode: Text,
  s:        CSSStyleDeclaration,
  ctx:      WalkerCtx,
): void {
  const raw = textNode.textContent
  if (!raw.trim()) return
  if (s.visibility === 'hidden' || s.visibility === 'collapse') return

  const fontRef = resolveFontRef(s.fontFamily, s.fontWeight, s.fontStyle, ctx.fontMap, ctx.registeredFonts)
  if (!fontRef) {
    const fam = familyList(s.fontFamily)[0]
    ctx.raster.report.warn('font-not-declared', `Font "${fam}" is not registered – vertical text skipped. Declare it with @font-face in the template's <style> (TTF, OTF or TTC).`)
    return
  }

  const sizePt  = (parseFloat(s.fontSize) || 16) / PX_PER_PT
  const glyphPt = glyphSize(textNode, ctx, sizePt, fontRef, s)
  const { variations, bold, skew } = textFace(textNode.ownerDocument!, ctx.registeredFonts, fontRef, s, glyphPt)
  const paint = resolveTextPaint(s)
  const decos   = textNode.parentElement ? textDecorations(textNode.parentElement, s, ctx) : []
  if (!paint.draw && !decos.length) return
  // text that paints nothing is still placed for its decorations' skip-ink, its runs left out of the drawing
  const into: WalkerCtx = paint.draw ? ctx : { ...ctx, commands: [] }
  const opacity = combineOpacity(stackOpacity(ctx), paint.alpha)
  const blend   = stackBlend(ctx)
  const shadows = parseCSSBoxShadow(s.textShadow), letterSpacing = fontLength(s.letterSpacing, s) || undefined
  const ascent  = baselineOffset(textNode.parentElement!, textNode, s, ctx) / PX_PER_PT
  const features = fontFeatures(ctx.featureValues, s, fontRef, raw)

  const chars = [...raw]
  const range = textNode.ownerDocument.createRange()
  interface CharHit { ch: string; rect: DOMRect }
  const hits: CharHit[] = []
  let charIdx = 0
  for (const ch of chars) {
    range.setStart(textNode, charIdx)
    range.setEnd(textNode, charIdx + ch.length)
    const r = range.getBoundingClientRect()
    charIdx += ch.length
    if (r.width < 0.01 && r.height < 0.01) continue
    hits.push({ ch, rect: r })
  }
  if (!hits.length) return
  const textCmd = (page: number, text: string, spacing?: number): TextCommand => ({
    type: 'text', page, text, font: fontRef.name, style: fontRef.style, weight: fontRef.weight, variations, bold,
    size: glyphPt, color: paint.color, letterSpacing: spacing || undefined, features,
    stroke: paint.stroke?.color, strokeWidth: paint.stroke?.width, strokeOnly: paint.stroke ? paint.strokeOnly : undefined,
    opacity, strokeOpacity: strokeOpacity(paint, stackOpacity(ctx)), blend,
  }) as TextCommand

  // As Blink sets it: one em-tall upright cell, unspaced, in the first of the font's hwid, twid and qwid fitting 1.1em
  // (1em under an under- or overline), else scaled; baseline the ascent below the cell's top less half internal leading
  if (s.textCombineUpright === 'all' && s.writingMode.startsWith('vertical')) {
    const text = hits.map(h => h.ch).join('')
    const left = hits.reduce((v, h) => Math.min(v, h.rect.left), Infinity), right = hits.reduce((v, h) => Math.max(v, h.rect.right), -Infinity)
    const shapedWith = (variant?: string) => [features, variant].filter(Boolean).join(', ') || undefined
    const width = (variant?: string) => runAdvance(text, fontRef.name, fontRef.style, fontRef.weight, variations ?? '', glyphPt, 0, 0, shapedWith(variant))
    const fit = sizePt * (decos.some(d => d.part === 'underline' || d.part === 'overline') ? 1 : 1.1), natural = width()
    const variant = natural > fit ? ['"hwid"', '"twid"', '"qwid"'].find(v => width(v) <= fit) : undefined
    const box = fontBox(textNode.parentElement!, textNode, s, ctx), em = parseFloat(s.fontSize)
    const { page, y: top } = paginate((hits[0]!.rect.top - ctx.containerRect.top) / PX_PER_PT, ctx.pageH)
    const x = (left - ctx.containerRect.left) / PX_PER_PT, y = top + (box.ascent - (box.height - em) / 2) / PX_PER_PT, at = ctx.commands.length
    const cmd: TextCommand = { ...textCmd(page, text), x, y, maxWidth: (right - left) / PX_PER_PT, ...variant && { features: shapedWith(variant)! }, ...skew && { skew } }
    const scale = natural > fit && !variant ? fit / natural : 1
    if (scale < 1) into.commands.push({ type: 'transform-push', page, css: [scale, 0, 0, 1, 0, 0], origin: [x, y] })
    pushText(into, cmd, shadows, s.paintOrder)
    if (scale < 1) into.commands.push({ type: 'transform-pop', page })
    // its decorations run down the cell as the line's (TextCombinePainter), without skip-ink: the line's edges from an
    // empty probe set in it beside the text
    if (decos.length) {
      const probe = textNode.ownerDocument.createElement('span')
      probe.style.cssText = PROBE_RESET
      textNode.before(probe)
      const edges = probe.getBoundingClientRect()
      probe.remove()
      emitColumnDecorations(ctx, decos, page, (edges.left - ctx.containerRect.left) / PX_PER_PT, (edges.right - ctx.containerRect.left) / PX_PER_PT,
        top, top + em / PX_PER_PT, sizePt, ascent, [], at)
    }
    return
  }

  // a column is a run of consecutive characters at one x, as a line is at one y
  interface ColumnGroup { chars: CharHit[]; left: number; minTop: number }
  const columns: ColumnGroup[] = []
  for (const hit of hits) {
    const left = hit.rect.left
    const current = columns.at(-1)
    if (current && Math.abs(current.left - left) < 3) {
      current.chars.push(hit)
      current.minTop = Math.min(current.minTop, hit.rect.top)
    } else {
      columns.push({ chars: [hit], left, minTop: hit.rect.top })
    }
  }

  // in reading order, vertical-rl's right to left: each column is placed on its own, so this only steadies the output
  columns.sort((a, b) => s.writingMode.endsWith('-lr') ? a.left - b.left : b.left - a.left)
  // sideways-rl and -lr set the line as horizontal text turned, decorations included, -lr counter-clockwise (read up
  // the column); start and end: where a character starts and ends along its line, in px
  const sideways = s.writingMode.startsWith('sideways'), up = s.writingMode === 'sideways-lr'
  const start = (c: CharHit): number => up ? -c.rect.bottom : c.rect.top
  const end = (c: CharHit): number => up ? -c.rect.top : c.rect.bottom

  for (const col of columns) {
    const colLeft  = col.chars.reduce((v, c) => Math.min(v, c.rect.left), Infinity)
    const colRight = col.chars.reduce((v, c) => Math.max(v, c.rect.right), -Infinity)
    const colBottom = col.chars.reduce((v, c) => Math.max(v, c.rect.bottom), -Infinity)
    const [x0, x1] = [(colLeft - ctx.containerRect.left) / PX_PER_PT, (colRight - ctx.containerRect.left) / PX_PER_PT]
    // Chrome's print slices a column a page's end cuts: it's drawn on each page it reaches, clipped there so the writer
    // culls as Chrome does, with only that page's characters; one a cut crosses is drawn on both
    const spans = paginateSpan((col.minTop - ctx.containerRect.top) / PX_PER_PT, (colBottom - col.minTop) / PX_PER_PT, ctx)
    const byPage = new Map<number, CharHit[]>(), pagePx = ctx.pageH * PX_PER_PT
    if (spans.length > 1) for (const c of col.chars) {
      const top = c.rect.top - ctx.containerRect.top, bottom = c.rect.bottom - ctx.containerRect.top
      for (let p = Math.max(1, Math.floor(top / pagePx) + 1); p <= Math.floor((bottom - 1e-6) / pagePx) + 1; p++) {
        let list = byPage.get(p)
        if (!list) byPage.set(p, list = [])
        list.push(c)
      }
    }
    for (const { page, y: ly } of spans) {
      const onPage = spans.length > 1 ? byPage.get(page) : col.chars
      if (!onPage) continue
      if (spans.length > 1) ctx.commands.push({ type: 'clip-push', page, x: 0, y: 0, w: ctx.pageW, h: ctx.shownH ?? ctx.pageH })
      const textAt = ctx.commands.length, turned: TextCommand[] = []
      for (const run of orientationRuns(onPage, sideways ? 'sideways' : s.textOrientation))
      for (const { rtl, chars } of run.turned ? bidiPieces(run.chars, start, end) : [{ rtl: false, chars: run.chars }]) {
        const text = chars.map(c => c.ch).join('')
        if (!text.trim()) continue
        const n = chars.length, first = chars[0]!, last = chars[n - 1]!
        // Chrome steps down a column in whole px (without vmtx, by the rounded ascent and descent), so spacing from
        // the starts puts each glyph where it did; advances are in visual order, so all but the last span first to last
        const shaped = n > 1 ? shape_text(text, fontRef.name, fontRef.style, fontRef.weight, variations ?? '', !run.turned, features, rtl ? 'rtl' : 'ltr') : null
        const spacing = shaped?.advances.length === n
          ? ((rtl ? start(first) - start(last) : start(last) - start(first)) / PX_PER_PT - shaped.advances.slice(0, -1).reduce((a, b) => a + b, 0) * glyphPt / 1000) / (n - 1)
          : letterSpacing
        const cmd = textCmd(page, text, spacing)
        if (!run.turned) {
          // a vertical glyph's origin is its horizontal middle (writer/fonts.ts), so the column's middle places it
          pushText(into, { ...cmd, vertical: true, x: (x0 + x1) / 2, y: ly + (first.rect.top - col.minTop) / PX_PER_PT, maxWidth: x1 - x0 }, shadows)
          continue
        }
        // turned about its baseline's start, a rounded ascent in from the column's over edge (the right, the left under
        // sideways-lr), its shadows turned with it; right to left, it ends where the first character does
        const lo = chars.reduce((v, c) => Math.min(v, start(c)), Infinity), length = (chars.reduce((v, c) => Math.max(v, end(c)), -Infinity) - lo) / PX_PER_PT
        const bx = up ? x0 + ascent : x1 - ascent, y = ly + ((up ? -lo : lo) - col.minTop) / PX_PER_PT
        const line: TextCommand = { ...cmd, x: bx, y, maxWidth: length, ...skew && { skew }, ...rtl && { direction: 'rtl' as const }, bidi: rtl ? 'rtl' : 'ltr' }
        ctx.commands.push({ type: 'transform-push', page, css: up ? [0, -1, 1, 0, 0, 0] : [0, 1, -1, 0, 0, 0], origin: [bx, y] })
        const at = ctx.commands.length
        pushText(into, line, shadows, s.paintOrder)
        if (sideways) emitDecorations(ctx, decos, page, y, bx, length, sizePt, ascent, inkOf(s, [line]), at)
        ctx.commands.push({ type: 'transform-pop', page })
        turned.push(line)
      }
      const from = onPage.reduce((v, c) => Math.min(v, c.rect.top), Infinity), to = onPage.reduce((v, c) => Math.max(v, c.rect.bottom), -Infinity)
      if (!sideways) {
        emitColumnDecorations(ctx, decos, page, x0, x1, ly + (from - col.minTop) / PX_PER_PT, ly + (to - col.minTop) / PX_PER_PT, sizePt, ascent, inkOf(s, turned), textAt)
      }
      if (spans.length > 1) ctx.commands.push({ type: 'clip-pop', page })
    }
  }
}

// The text nodes of the ruby base or annotation a text node is drawn in, in order, and its ruby-align: an annotation's
// (display: ruby-text), else its ruby's base text between the annotations before and after it; null outside ruby
function rubyColumn(node: Text): { nodes: Text[]; align: string } | null {
  const parent = node.parentElement
  if (!parent) return null
  for (let el: Element | null = parent; el; el = el.parentElement) {
    const d = styleOf(el).display
    if (d !== 'ruby-text' && d !== 'ruby') {
      if (d.startsWith('inline') || d === 'contents') continue
      return null
    }
    const columns: Text[][] = [[]]
    const walk = (n: Node): void => {
      for (const c of Array.from(n.childNodes)) {
        if (c.nodeType === Node.TEXT_NODE) { if ((c as Text).data.trim()) columns.at(-1)!.push(c as Text) }
        else if (c.nodeType === Node.ELEMENT_NODE) {
          const cd = styleOf(c as Element).display
          if (cd === 'ruby-text') columns.push([])
          else if (cd !== 'none') walk(c)
        }
      }
    }
    walk(el)
    const nodes = columns.find(col => col.includes(node))
    return nodes ? { nodes, align: styleOf(parent).getPropertyValue('ruby-align') } : null
  }
  return null
}

// How far a text node's text advances, in px: each character in the font that covers it, at its glyph size
function advanceIn(node: Text, text: string, ctx: WalkerCtx): number {
  const s = styleOf(node.parentElement!)
  const font = resolveFontRef(s.fontFamily, s.fontWeight, s.fontStyle, ctx.fontMap, ctx.registeredFonts)
  if (!font) return 0
  const sizePt = (parseFloat(s.fontSize) || 16) / PX_PER_PT, ls = fontLength(s.letterSpacing, s) || undefined
  return PX_PER_PT * splitByFontCoverage(text, font, s.fontFamily, s.fontWeight, s.fontStyle, ctx.fontMap, ctx.registeredFonts).reduce((sum, run) => {
    const size = glyphSize(node, ctx, sizePt, run.font, s)
    return sum + textAdvance(ctx.featureValues, run.text, run.font, textFace(node.ownerDocument, ctx.registeredFonts, run.font, s, size).variations, size, s, ls)
  }, 0)
}

// Replaced boxes and line breaks, which a word starts after, though most compute to display: inline
const ATOMIC_INLINE = new Set(['IMG', 'BR', 'CANVAS', 'VIDEO', 'AUDIO', 'IFRAME', 'OBJECT', 'EMBED', 'INPUT', 'SELECT', 'TEXTAREA'])

// The end of the text before a node in its block, as Blink's text-transform reads it: back through inline boxes and
// into inline blocks to the last text, ' ' at a block, a replaced box (SVG and MathML too) or a line break
function charBefore(node: Node): string {
  const display = (n: Node) => {
    if (n.nodeType !== Node.ELEMENT_NODE) return ''
    const el = n as Element
    return el.namespaceURI !== 'http://www.w3.org/1999/xhtml' || ATOMIC_INLINE.has(el.tagName) ? 'atomic' : styleOf(el).display
  }
  for (let n = node; ;) {
    let v: Node | null = n.previousSibling
    if (v) while (v.lastChild && /^(inline|contents)/.test(display(v))) v = v.lastChild
    else if (!(v = n.parentNode)) return ' '
    if (v.nodeType === Node.TEXT_NODE && v.textContent) return v.textContent.slice(-2)
    if (v.nodeType === Node.ELEMENT_NODE && !/^(none|inline|contents)$/.test(display(v))) return ' '
    n = v
  }
}

interface Deco {
  part: string; color: Color; alpha: number; lineStyle: 'solid' | 'dashed' | 'dotted' | 'wavy' | 'double'
  thicknessPt?: number | undefined; underlineOffsetPt?: number | undefined
  // from-font: the decorating box's font's own thickness, unrounded
  fontThicknessPt?: number | undefined
  // text-underline-position: under or from-font's top below the baseline; right, a column's on its right
  underlineTopPt?: number | undefined; right?: boolean
}

// text-decoration paints across descendants but isn't inherited (a <span> in an underlined <a> computes none): the
// ancestors' up to a boundary (out of flow, float, atomic inline), as browsers do; without `ancestors`, s's alone
function textDecorations(parentEl: Element, s: CSSStyleDeclaration, ctx: WalkerCtx, ancestors = true): Deco[] {
  const decos: Deco[] = []
  const seen = new Set<string>()
  let decoEl: Element | null = parentEl
  let decoStyle = s
  while (decoEl) {
    const dl = decoStyle.textDecorationLine
    if (dl && dl !== 'none') {
      for (const part of dl.split(' ')) {
        if (seen.has(part)) continue
        seen.add(part)
        // an explicitly transparent decoration color means invisible – only fall
        // back to the text color when the value merely failed to parse
        const dcRaw = decoStyle.textDecorationColor
        const ca = parseColorAlpha(dcRaw) ?? (isTransparentColor(dcRaw) ? null : parseColorAlpha(decoStyle.color))
        if (!ca) continue
        // an authored thickness rounds to whole px, as in Chrome
        const th = fontLength(decoStyle.textDecorationThickness || '', decoStyle)
        const uo = fontLength(String((decoStyle as any).textUnderlineOffset || ''), decoStyle)
        const { color, alpha } = splitColorAlpha(ca)
        decos.push({
          part, color: color!, alpha,
          lineStyle: decoStyle.textDecorationStyle === 'double' ? 'double' : normBorderStyle(decoStyle.textDecorationStyle),
          thicknessPt:       th !== null ? Math.max(1, Math.round(th * PX_PER_PT)) / PX_PER_PT : undefined,
          underlineOffsetPt: uo !== null && Number.isFinite(uo) ? Math.round(uo * PX_PER_PT) / PX_PER_PT : undefined,
          fontThicknessPt:   decoStyle.textDecorationThickness === 'from-font' ? fontThickness(decoEl, decoStyle, ctx) : undefined,
          underlineTopPt:    part === 'underline' ? underlineTop(decoEl, decoStyle, ctx) : undefined,
          right:             part === 'underline' && underlineRight(decoEl, decoStyle),
        })
      }
    }
    const d = decoStyle.display
    if (!ancestors || decoStyle.position === 'absolute' || decoStyle.position === 'fixed' ||
        decoStyle.cssFloat !== 'none' ||
        d === 'inline-block' || d === 'inline-table' || d === 'inline-flex' || d === 'inline-grid') break
    decoEl = decoEl.parentElement
    if (!decoEl || decoEl === decoEl.ownerDocument.body) break
    decoStyle = styleOf(decoEl)
  }
  return decos
}

// The font's own underline thickness for text in style s, in pt; undefined for a font without one
function fontThickness(el: Element, s: CSSStyleDeclaration, ctx: WalkerCtx): number | undefined {
  const font = resolveFontRef(s.fontFamily, s.fontWeight, s.fontStyle, ctx.fontMap, ctx.registeredFonts)
  const sizePt = (parseFloat(s.fontSize) || 16) / PX_PER_PT
  const variations = font && textFace(el.ownerDocument, ctx.registeredFonts, font, s, sizePt).variations
  const perMille = font && get_underline_thickness(font.name, font.style, font.weight, variations ?? '')
  return perMille ? perMille * sizePt / 1000 : undefined
}

// Where text-underline-position puts an underline's top below the baseline, in pt, as Blink does: under a px past the
// em box's bottom, from-font at the font's own position; undefined for auto, or a font without the metrics
function underlineTop(el: Element, s: CSSStyleDeclaration, ctx: WalkerCtx): number | undefined {
  const under = s.textUnderlinePosition.includes('under')
  if (!under && !s.textUnderlinePosition.includes('from-font')) return undefined
  const font = resolveFontRef(s.fontFamily, s.fontWeight, s.fontStyle, ctx.fontMap, ctx.registeredFonts)
  if (!font) return undefined
  const sizePx = parseFloat(s.fontSize) || 16
  const variations = textFace(el.ownerDocument, ctx.registeredFonts, font, s, sizePx / PX_PER_PT).variations ?? ''
  const key = `${font.name}|${font.style}|${font.weight}|${variations}`
  let lines = ctx.fontLines.get(key)
  if (lines === undefined) ctx.fontLines.set(key, lines = fontLines(font, variations))
  const em = under ? lines?.emBottom : lines?.underline
  return em == null ? undefined : (under ? Math.floor(em * sizePx) + 1 : Math.round(em * sizePx)) / PX_PER_PT
}

// Whether a column's underline goes on its right: at right, or, as Blink sets it for Japanese and Korean, unless left
const underlineRight = (el: Element, s: CSSStyleDeclaration): boolean => s.textUnderlinePosition.includes('right') ||
  !s.textUnderlinePosition.includes('left') && /^(ja|ko)\b/i.test(el.closest('[lang]')?.getAttribute('lang') ?? '')

// A font's em box bottom (its typo, else hhea, ascender and descender scaled to one em, as Blink's) and own underline
// top (post's, which MVAR moves at a location) below the baseline, in ems; null for a font the engine can't copy
function fontLines(font: ResolvedFont, variations: string): { emBottom: number; underline: number | null } | null {
  let tables: Map<string, DataView>
  try {
    const sub = subset_font_full(font.name, font.style, font.weight, variations, Uint16Array.of(0))
    tables = new Map(sfntDirectory(sub?.fontBytes ?? new Uint8Array())?.map(t => [t.tag, new DataView(t.data.buffer, t.data.byteOffset, t.data.byteLength)]))
  } catch { return null }
  const head = tables.get('head'), os2 = tables.get('OS/2'), hhea = tables.get('hhea'), post = tables.get('post')
  const upem = head && head.byteLength >= 20 ? head.getUint16(18) : 0
  if (!upem) return null
  const pair = (t: DataView | undefined, at: number, size: number) => t && t.byteLength >= size ? [t.getInt16(at), -t.getInt16(at + 2)] : null
  const fit = ([a, d]: number[]) => a! >= 0 && a! + d! > 0 && d! >= 0 ? d! / (a! + d!) : null
  const typo = pair(os2, 68, 72), asc = pair(hhea, 4, 8)
  const emBottom = (typo && fit(typo)) ?? (asc && fit(asc))
  return emBottom === null ? null : { emBottom, underline: post && post.byteLength >= 12 ? -post.getInt16(8) / upem : null }
}

// A decoration's thickness as Blink's TextDecorationInfo has it: as authored, rounded to whole px, else the font's
// own (from-font) or a tenth of the font size, painted floored to whole px, 1 at least
const decoThickness = (deco: Deco, sizePt: number): number =>
  deco.thicknessPt ?? Math.max(1, Math.floor((deco.fontThicknessPt ?? sizePt / 10) * PX_PER_PT)) / PX_PER_PT

// An underline's gap below the baseline: half its thickness in whole px, 1 at least, from the unfloored thickness
const underlineGap = (deco: Deco, sizePt: number): number =>
  Math.max(1, Math.ceil((deco.thicknessPt ?? deco.fontThicknessPt ?? sizePt / 10) * PX_PER_PT / 2)) / PX_PER_PT

// Chrome pads a skip-ink gap by the line's thickness, 13px at most, and ignores ink reaching less than half a px into
// the line's band
const MAX_INK_PAD = 13 / PX_PER_PT, INK_INSET = 0.5 / PX_PER_PT

// Where Blink centers a wavy line `t` thick, from a solid one's center (`at`, y down): half a px below the solid line's
// top, an underline or overline t + 1px further from the text
const wavyAt = (part: string, at: number, t: number): number =>
  at - t / 2 + 0.5 / PX_PER_PT + (part === 'line-through' ? 0 : (part === 'overline' ? -1 : 1) * (t + 1 / PX_PER_PT))

// As Blink places them, in pt at baseline ly: an underline half its thickness (1px at least) or its offset below, a
// line-through ascent / 3 up over the text, the rest under it (from `at`) skipping `ink`; returns the text's new index
function emitDecorations(ctx: WalkerCtx, decos: Deco[], page: number, ly: number, x: number, w: number, sizePt: number, ascent: number,
  ink: TextCommand[] = [], at = ctx.commands.length): number {
  for (const deco of decos) {
    const out: DrawCommand[] = []
    const t = decoThickness(deco, sizePt)
    const away = deco.part === 'overline' ? -1 : 1, wave = deco.lineStyle === 'wavy' ? waveReach(t) : 0
    let dy: number
    if (deco.part === 'underline') {
      dy = ly + t / 2 + (deco.underlineTopPt === undefined ? deco.underlineOffsetPt ?? underlineGap(deco, sizePt)
        : deco.underlineTopPt + (deco.underlineOffsetPt ?? 0))
    }
    else if (deco.part === 'overline')     dy = ly - ascent - t / 2
    else if (deco.part === 'line-through') dy = ly - ascent / 3
    else continue
    if (wave) dy = wavyAt(deco.part, dy, t)
    const ys = deco.lineStyle === 'double' ? [dy, dy + away * (t + 1 / PX_PER_PT)] : [dy]
    const top = Math.min(...ys) - t / 2 - wave, bottom = Math.max(...ys) + t / 2 + wave
    const gaps = ink.length && deco.part !== 'line-through' ? inkGaps(ctx.ink, ink, top + INK_INSET, bottom - INK_INSET, Math.min(t, MAX_INK_PAD)) : null
    const shown = gaps?.length ? shownBetween(gaps, x - t, x + w + t) : []
    if (gaps?.length && !shown.length) continue
    if (shown.length) out.push({ type: 'clip-push', page, path: shown.flatMap(([a, b]) => roundedRectOps(a, top - t, b - a, bottom - top + 2 * t, resolveRadius(undefined))) })
    for (const y of ys) {
      out.push({
        type: 'line', page,
        x1: x, y1: y, x2: x + w, y2: y,
        width: t,
        color: deco.color,
        lineStyle: deco.lineStyle === 'double' ? 'solid' : deco.lineStyle,
        opacity: combineOpacity(stackOpacity(ctx), deco.alpha),
        blend: stackBlend(ctx),
      } as LineCommand)
    }
    if (shown.length) out.push({ type: 'clip-pop', page })
    if (deco.part === 'line-through') ctx.commands.push(...out)
    else { ctx.commands.splice(at, 0, ...out); at += out.length }
  }
  return at
}

// What's left of a line from `from` to `to` (a dot's cap past its ends included) between skip-ink's gaps, sorted
function shownBetween(gaps: [number, number][], from: number, to: number): [number, number][] {
  const shown: [number, number][] = []
  for (const [a, b] of [...gaps, [to, to] as [number, number]]) { if (a > from) shown.push([from, Math.min(a, to)]); from = Math.max(from, b) }
  return shown
}

// Turned a quarter clockwise, as Chrome draws them: an underline left of the em box (right at `right`), an overline
// past the right edge, both under the text (from `at`), and a line-through 2/3 of the ascent in from the right over it
function emitColumnDecorations(ctx: WalkerCtx, decos: Deco[], page: number, x0: number, x1: number, y0: number, y1: number, sizePt: number,
  ascent: number, turned: TextCommand[] = [], at = ctx.commands.length): void {
  // Blink's central baseline gives the integer ascent the larger half, so an odd width puts the overline a px further
  // out; an underline starts a px past the em box's under edge (at right, its other edge) and grows away from the text
  const w = Math.round((x1 - x0) * PX_PER_PT), odd = w % 2 / PX_PER_PT, underAt = x1 - (Math.floor((w + sizePt * PX_PER_PT) / 2) + 1) / PX_PER_PT
  for (const deco of decos) {
    const t = decoThickness(deco, sizePt), under = deco.part === 'underline' && !deco.right, offset = deco.underlineOffsetPt ?? 0
    let x = under ? underAt - offset - t / 2 : deco.right ? underAt + sizePt + 2 / PX_PER_PT + offset + t / 2
      : deco.part === 'overline' ? x1 + t / 2 + odd : deco.part === 'line-through' ? x1 - 2 * ascent / 3 : null
    if (x === null) continue
    // turned, the text's downward is leftward
    if (deco.lineStyle === 'wavy') x = -wavyAt(deco.right ? 'overline' : deco.part, -x, t)
    const xs = deco.lineStyle === 'double' ? [x, x + (under ? -1 : 1) * (t + 1 / PX_PER_PT)] : [x], wave = deco.lineStyle === 'wavy' ? waveReach(t) : 0
    const left = Math.min(...xs) - t / 2 - wave, right = Math.max(...xs) + t / 2 + wave
    // in a turned run's frame a page x is the height y + x - px and a page y the length along x + py - y
    const gaps = deco.part === 'line-through' ? [] : turned.flatMap(run =>
      (inkGaps(ctx.ink, [run], run.y + run.x - right + INK_INSET, run.y + run.x - left - INK_INSET, Math.min(t, MAX_INK_PAD)) ?? [])
        .map(([a, b]): [number, number] => [run.y + a - run.x, run.y + b - run.x])).sort((a, b) => a[0] - b[0])
    const shown = gaps.length ? shownBetween(gaps, y0 - t, y1 + t) : []
    if (gaps.length && !shown.length) continue
    const out: DrawCommand[] = xs.map(lx => ({
      type: 'line', page, x1: lx, y1: y0, x2: lx, y2: y1, width: t, color: deco.color,
      lineStyle: deco.lineStyle === 'double' ? 'solid' : deco.lineStyle,
      opacity: combineOpacity(stackOpacity(ctx), deco.alpha), blend: stackBlend(ctx),
    }) as LineCommand)
    if (shown.length) {
      out.unshift({ type: 'clip-push', page, path: shown.flatMap(([a, b]) => roundedRectOps(left - t, a, right - left + 2 * t, b - a, resolveRadius(undefined))) })
      out.push({ type: 'clip-pop', page })
    }
    if (deco.part === 'line-through') ctx.commands.push(...out)
    else { ctx.commands.splice(at, 0, ...out); at += out.length }
  }
}

// A space between two inline boxes, a node of its own, carries the decorations of the box around them
function decorateSpace(textNode: Text, parentEl: Element, s: CSSStyleDeclaration, ctx: WalkerCtx): void {
  const range = textNode.ownerDocument.createRange()
  range.selectNodeContents(textNode)
  const rects = Array.from(range.getClientRects()).filter(r => r.width > 0.1)
  const decos = rects.length ? textDecorations(parentEl, s, ctx) : []
  if (!decos.length) return
  const sizePt = (parseFloat(s.fontSize) || 16) / PX_PER_PT
  for (const r of rects) {
    const ascent = baselineOffset(parentEl, textNode, s, ctx)
    const { page, y } = paginate((r.top - ctx.containerRect.top + ascent) / PX_PER_PT, ctx.pageH)
    emitDecorations(ctx, decos, page, y, (r.left - ctx.containerRect.left) / PX_PER_PT, r.width / PX_PER_PT, sizePt, ascent / PX_PER_PT)
  }
}

export function captureTextNode(
  textNode: Text,
  parentEl: Element,
  s:        CSSStyleDeclaration,
  ctx:      WalkerCtx,
): void {
  const raw = textNode.textContent
  // visibility is the parent's – hidden text still occupies space but never paints
  if (s.visibility === 'hidden' || s.visibility === 'collapse') return
  if (!raw.trim()) { decorateSpace(textNode, parentEl, s, ctx); return }

  const fontRef = resolveFontRef(s.fontFamily, s.fontWeight, s.fontStyle, ctx.fontMap, ctx.registeredFonts)
  if (!fontRef) {
    const fam = familyList(s.fontFamily)[0]
    ctx.raster.report.warn('font-not-declared', `Font "${fam}" is not registered – text skipped. Declare it with @font-face in the template's <style> (TTF, OTF or TTC).`)
    return
  }

  const sizePx  = parseFloat(s.fontSize) || 16
  const sizePt  = sizePx / PX_PER_PT
  const textPaint = resolveTextPaint(s)
  const { color, alpha: colorAlpha, draw: drawText, stroke: textStroke, strokeOnly } = textPaint
  const lsPt    = fontLength(s.letterSpacing, s) || undefined
  const wsPt    = fontLength(s.wordSpacing, s) || undefined
  const txform  = s.textTransform
  const opacity  = stackOpacity(ctx)
  const blend    = stackBlend(ctx)
  const textOpacity = combineOpacity(opacity, colorAlpha)
  const decos = textDecorations(parentEl, s, ctx)

  // ::first-letter and ::first-line are laid out already, so the rects below carry them; only the font, size and color
  // drawn must follow
  const firstContent = isBlockContainer(s.display) && isFirstContentOfBlock(textNode)
  const flStyle  = firstContent ? pseudoTextOverride(parentEl, '::first-letter', s) : null
  const fllStyle = firstContent ? pseudoTextOverride(parentEl, '::first-line', s) : null
  const fllPaint = fllStyle && resolveTextPaint(fllStyle)
  // a transparent block's first letter or line can still paint in its own color
  const someLineDraws = drawText || !!fllPaint?.draw
  if (!drawText && !decos.length && !flStyle && !fllStyle) return

  // first letter = leading punctuation + one letter/digit + combining marks; it
  // gets its own TextCommand, so the word scan below starts past it
  let flStart = 0, flEnd = 0
  if (flStyle) {
    const flM = raw.match(/^(\s*)([\p{P}\p{S}]*[\p{L}\p{N}][̀-ͯ]*)/u)
    if (flM) { flStart = (flM[1] ?? '').length; flEnd = flStart + (flM[2] ?? '').length }
  }

  // a line joined with single spaces loses justify's stretched gaps, pre's space runs and word-spacing, drifting right
  // along the line, and can't shape mixed directions (hasBidiMix): those go word by word, each at its measured rect
  const wsMode  = s.whiteSpace
  const paraDir: 'ltr' | 'rtl' = s.direction === 'rtl' ? 'rtl' : 'ltr'
  const column = rubyColumn(textNode)
  const overridden = bidiOverridden(textNode)
  const perWord = s.textAlign === 'justify' || s.textAlignLast === 'justify' || wsMode === 'pre' || wsMode === 'pre-wrap' || wsMode === 'break-spaces' ||
    wsPt !== undefined || hasBidiMix(raw) || !!column || overridden

  const range = textNode.ownerDocument.createRange()

  // capitalize starts a word only where the text before it in the block ends one: this node's own up to the run
  // (a first letter included), or for its first run the text before the node
  const locale = textLocale(textNode.parentElement)
  const transform = (text: string, at: number) =>
    applyTextTransform(text, txform, txform !== 'capitalize' ? '' : at ? raw.slice(Math.max(0, at - 2), at) : charBefore(textNode), locale)

  interface WordHit { text: string; rect: DOMRect; start: number; len: number }
  const wordHits: WordHit[] = []
  const words: { start: number; text: string }[] = []
  const re = /\S+/g
  re.lastIndex = flEnd
  for (let m: RegExpExecArray | null; (m = re.exec(raw)) !== null;) words.push({ start: m.index, text: m[0] })

  const measureWord = ({ start: at, text: word }: { start: number; text: string }) => {
    try {
      range.setStart(textNode, at)
      range.setEnd(textNode, at + word.length)
    } catch {
      return
    }
    const frags = Array.from(range.getClientRects()).filter(fr => fr.width > 0.1 && fr.height > 0.1)
    if (frags.length <= 1) {
      const r = frags[0] ?? range.getBoundingClientRect()
      if (r.width < 0.1 && r.height < 0.1) return
      wordHits.push({ text: transform(word, at), rect: r, start: at, len: word.length })
      return
    }
    // a word wrapped over lines (a long token, a CJK run) has a rect spanning them all: it's cut where its characters'
    // tops change, each piece at its own line
    let segStart = at
    let prevTop: number | null = null
    // Chrome reports the character after a soft-hyphen break with the hyphen's rect first,
    // so a segment keeps only its own line's rects, and a character its last one
    const closeSegment = (endIdx: number) => {
      if (endIdx <= segStart || prevTop === null) return
      range.setStart(textNode, segStart)
      range.setEnd(textNode, endIdx)
      const onLine = Array.from(range.getClientRects()).filter(fr => Math.abs(fr.top - prevTop!) <= 3 && (fr.width > 0.1 || fr.height > 0.1))
      if (!onLine.length) return
      const left = Math.min(...onLine.map(fr => fr.left)), top = Math.min(...onLine.map(fr => fr.top))
      const sr = new DOMRect(left, top, Math.max(...onLine.map(fr => fr.right)) - left, Math.max(...onLine.map(fr => fr.bottom)) - top)
      wordHits.push({ text: transform(raw.slice(segStart, endIdx), segStart), rect: sr, start: segStart, len: endIdx - segStart })
    }
    for (let ci = 0; ci < word.length; ci++) {
      range.setStart(textNode, at + ci)
      range.setEnd(textNode, at + ci + 1)
      const cr = Array.from(range.getClientRects()).at(-1)
      if (!cr || (cr.width < 0.01 && cr.height < 0.01)) continue
      if (prevTop !== null && Math.abs(cr.top - prevTop) > 3) {
        closeSegment(at + ci)
        segStart = at + ci
      }
      prevTop = cr.top
    }
    closeSegment(at + word.length)
  }

  // ruby-align spreads ruby text across its column, and Chrome's character rects carry the spread (before the first and
  // after each character, none before for start): a word goes in pieces split there, each at its first character
  const charRect = (node: Text, at: number, len: number) => {
    range.setStart(node, at); range.setEnd(node, at + len)
    return Array.from(range.getClientRects()).at(-1)
  }
  const firstAt = column?.nodes[0] === textNode ? raw.search(/\S/) : -1
  let lead = 0
  if (firstAt >= 0 && column!.align !== 'start') {
    const last = column!.nodes.at(-1)!, end = last.data.trimEnd(), ch = [...end].at(-1)!, at = end.length - ch.length
    const r = charRect(last, at, ch.length)
    // a lone character's rect holds the space on both sides
    if (r) lead = Math.max(0, (r.width - advanceIn(last, ch, ctx)) / (last === textNode && at === firstAt ? 2 : 1))
  }
  const measureRuby = ({ start: at, text: word }: { start: number; text: string }) => {
    let piece: { start: number; left: number; top: number; height: number; width: number } | null = null
    for (let i = 0; i < word.length;) {
      const from = at + i, ch = String.fromCodePoint(word.codePointAt(i)!)
      i += ch.length
      const r = charRect(textNode, from, ch.length), pre = from === firstAt ? lead : 0
      if (!r) continue
      const adv = advanceIn(textNode, transform(ch, from), ctx)
      piece ??= { start: from, left: r.left + pre, top: r.top, height: r.height, width: 0 }
      piece.width += adv
      if (r.width - pre - adv > 0.5 || i >= word.length) {
        const end = from + ch.length
        wordHits.push({ text: transform(raw.slice(piece.start, end), piece.start), rect: new DOMRect(piece.left, piece.top, piece.width, piece.height), start: piece.start, len: end - piece.start })
        piece = null
      }
    }
  }

  // Chrome's cost for a Range grows with its line, so words in one fragment share one Range and its rect (a joined line
  // needs only its extent); a run across fragments is halved. Per-word drawing (justify, pre, bidi) measures each
  const measureRun = (i: number, j: number): void => {
    if (j - i === 1) { measureWord(words[i]!); return }
    const last = words[j - 1]!
    range.setStart(textNode, words[i]!.start)
    range.setEnd(textNode, last.start + last.text.length)
    const frags = Array.from(range.getClientRects()).filter(fr => fr.width > 0.1 && fr.height > 0.1)
    if (frags.length === 1) {
      for (const w of words.slice(i, j)) wordHits.push({ text: transform(w.text, w.start), rect: frags[0]!, start: w.start, len: w.text.length })
      return
    }
    measureRun(i, (i + j) >> 1)
    measureRun((i + j) >> 1, j)
  }
  if (column) words.forEach(measureRuby)
  else if (perWord || s.direction === 'rtl' || /[^\S \t\n\r\f]/.test(raw)) words.forEach(measureWord)
  else if (words.length) measureRun(0, words.length)

  // A line break's hyphen (hyphens: auto, a soft hyphen) is drawn, not DOM text: Chrome reports one as a second
  // rect on the last character before a mid-word break (a hit picking up where the last ended, on another line)
  for (let i = 0; i < wordHits.length - 1; i++) {
    const cur = wordHits[i]!, next = wordHits[i + 1]!, end = cur.start + cur.len
    if (next.start !== end || Math.abs(next.rect.top - cur.rect.top) <= 3) continue
    range.setStart(textNode, end - (/[\uDC00-\uDFFF]/.test(raw[end - 1]!) && cur.len > 1 ? 2 : 1))
    range.setEnd(textNode, end)
    const rects = Array.from(range.getClientRects())
    if (rects.length > 1 && Math.abs(rects.at(-1)!.top - rects.at(-2)!.top) <= 3) cur.text = cur.text.replace(/\u00AD$/, '') + '-'
  }

  if (!wordHits.length && !flEnd) return

  // Words come in text order, so a line is a run of them at one height (lines in other
  // columns can share that height)
  interface LineGroup { words: WordHit[]; minX: number; top: number }
  const lines: LineGroup[] = []
  for (const hit of wordHits) {
    const top = hit.rect.top
    const current = lines.at(-1)
    if (current && Math.abs(current.top - top) < 3) {
      current.words.push(hit)
      current.minX = Math.min(current.minX, hit.rect.left)
    } else {
      lines.push({ words: [hit], minX: hit.rect.left, top })
    }
  }

  // ::first-letter or ::first-line changes line 1's metrics, so its baseline is probed, not derived from the font
  const firstLineTop = lines[0]?.top ?? null
  const firstBaselineY = (flStyle || fllStyle || firstLineTop === null)
    ? measureBaselineY(parentEl, textNode, true) - ctx.containerRect.top
    : firstLineTop - ctx.containerRect.top + baselineOffset(parentEl, textNode, s, ctx)

  if (flEnd > 0) {
    const flRange = textNode.ownerDocument.createRange()
    flRange.setStart(textNode, flStart)
    flRange.setEnd(textNode, flEnd)
    const flRect = flRange.getBoundingClientRect()
    const flPaint = resolveTextPaint(flStyle!)
    const flSizePx = parseFloat(flStyle!.fontSize) || sizePx
    const flSizePt = flSizePx / PX_PER_PT
    // an inline first letter sits on the first line's baseline; a floated one has its own box, its baseline estimated
    // from the glyph box's middle
    const floated    = flStyle!.cssFloat !== 'none'
    const baselinePx = floated
      ? (flRect.top + flRect.bottom) / 2 - ctx.containerRect.top + flSizePx * 0.35
      : firstBaselineY
    const { page, y: ly } = paginate(baselinePx / PX_PER_PT, ctx.pageH)
    const flInk: TextCommand[] = [], flAt = ctx.commands.length
    const flInto: WalkerCtx = flPaint.draw ? ctx : { ...ctx, commands: [] }
    if (flRect.width > 0.1 && flRect.height > 0.1 && (flPaint.draw || flStyle!.textDecorationSkipInk !== 'none')) {
      const flFont   = resolveFontRef(flStyle!.fontFamily, flStyle!.fontWeight, flStyle!.fontStyle, ctx.fontMap, ctx.registeredFonts) ?? fontRef
      const flText = applyTextTransform(raw.slice(flStart, flEnd), flStyle!.textTransform, '', locale)
      const flLs = fontLength(flStyle!.letterSpacing, flStyle!) || undefined
      // a character the font lacks falls back per glyph, each run after the last; in RTL each run, split by direction
      // as body text's are, goes where the browser put it (as one run if a transform moved the letter off its source)
      const flRuns = splitByFontCoverage(flText, flFont, flStyle!.fontFamily, flStyle!.fontWeight, flStyle!.fontStyle, ctx.fontMap, ctx.registeredFonts)
      const rtl = s.direction === 'rtl', aligned = flText.length === flEnd - flStart
      const runs: { text: string; font: ResolvedFont; dir?: 'ltr' | 'rtl' }[] = !rtl ? flRuns : !aligned ? [{ text: flText, font: flFont, dir: 'rtl' }]
        : flRuns.flatMap(run => directionRuns(run.text, 'rtl').map(r => ({ ...r, font: run.font })))
      let flX = (flRect.left - ctx.containerRect.left) / PX_PER_PT, at = flStart
      for (const run of runs) {
        const size = glyphSize(textNode, ctx, flSizePt, run.font, flStyle!)
        const face = textFace(textNode.ownerDocument!, ctx.registeredFonts, run.font, flStyle!, size)
        let x = flX, maxWidth = flRect.width / PX_PER_PT + flSizePt
        if (rtl) {
          if (aligned) { flRange.setStart(textNode, at); flRange.setEnd(textNode, at += run.text.length) }
          const r = flRange.getBoundingClientRect()
          x = (r.left - ctx.containerRect.left) / PX_PER_PT
          maxWidth = r.width / PX_PER_PT
        }
        flInk.push(...paintText(flInto, {
          type: 'text', page,
          text: run.text,
          x, y: ly,
          font: run.font.name, style: run.font.style, weight: run.font.weight,
          size,
          color: flPaint.color,
          maxWidth,
          direction: run.dir,
          letterSpacing: flLs,
          stroke: flPaint.stroke?.color, strokeWidth: flPaint.stroke?.width, strokeOnly: flPaint.stroke ? flPaint.strokeOnly : undefined,
          opacity: combineOpacity(opacity, flPaint.alpha),
          strokeOpacity: strokeOpacity(flPaint, opacity),
          ...face, features: fontFeatures(ctx.featureValues, flStyle!, run.font, run.text),
          blend,
        } as TextCommand, flStyle!, parseCSSBoxShadow(flStyle!.textShadow)))
        flX += textAdvance(ctx.featureValues, run.text, run.font, face.variations, size, flStyle!, flLs)
      }
    }
    // its own decorations at its own size; an inline one carries the line's too, at the line's size, as Chrome does
    if (flRect.width > 0.1 && flRect.height > 0.1) {
      const x = (flRect.left - ctx.containerRect.left) / PX_PER_PT, w = flRect.width / PX_PER_PT
      const ascent = baselinePx - (flRect.top - ctx.containerRect.top)
      const ink = inkOf(flStyle!, flInk)
      const at = emitDecorations(ctx, textDecorations(parentEl, flStyle!, ctx, false), page, ly, x, w, flSizePt, ascent / PX_PER_PT, ink, flAt)
      if (!floated) {
        const lineAscent = firstLineTop !== null ? firstBaselineY - (firstLineTop - ctx.containerRect.top) : ascent
        emitDecorations(ctx, decos, page, ly, x, w, (parseFloat((fllStyle ?? s).fontSize) || sizePx) / PX_PER_PT, lineAscent / PX_PER_PT, ink, at)
      }
      spill(ctx, flAt, flRect.top, flRect.bottom)
    }
  }
  if (!lines.length) return

  // computed text-shadow shares box-shadow's serialization (color first, px lengths)
  const tShadows = parseCSSBoxShadow(s.textShadow)

  // text-overflow: ellipsis, where the block overflows: Chrome draws "…" where the clip would cut a glyph, on any line
  // that overflows, wrapping or not, at the line's end: the left, right to left
  let ellipsisLimitPx = Infinity, ellipsisRtl = false
  if (someLineDraws) {
    // text-overflow and overflow are the block container's, which ellipsizes all the inline
    // content inside it: the text may sit in a <span> or <a> of its own
    let box = parentEl, bs = s
    while ((bs.display === 'inline' || bs.display === 'contents') && box.parentElement) {
      box = box.parentElement
      bs = styleOf(box)
    }
    if (bs.textOverflow === 'ellipsis' && clipsOverflow(bs.overflowX)) {
      const pe = box as HTMLElement
      if (pe.scrollWidth > pe.clientWidth + 1) {
        const pr = pe.getBoundingClientRect(), pad = boxSides(bs, 'padding')
        ellipsisRtl = bs.direction === 'rtl'
        ellipsisLimitPx = pr.left + pe.clientLeft + (ellipsisRtl ? pad[3]! * PX_PER_PT : pe.clientWidth - pad[1]! * PX_PER_PT)
      }
    }
  }

  // -webkit-line-clamp: the last line the clamping box shows gets the ellipsis when lines of
  // this node follow it out of view (all lines are laid out; the box clips the rest)
  let clampLine = -1, clampLimitPx = Infinity, clampRtl = false
  const clampEl = someLineDraws ? lineClampBox(parentEl, ctx.clampBoxes) : null
  if (clampEl) {
    const cr = clampEl.getBoundingClientRect(), ccs = styleOf(clampEl)
    const pad = boxSides(ccs, 'padding')
    const bottom = cr.top + clampEl.clientTop + clampEl.clientHeight - pad[2] * PX_PER_PT
    let lastShown = -1
    for (const [li, l] of lines.entries()) if (l.words.every(w => w.rect.bottom <= bottom + 1)) lastShown = li
    if (lastShown >= 0 && lastShown < lines.length - 1) {
      clampLine = lastShown
      clampRtl = ccs.direction === 'rtl'
      clampLimitPx = cr.left + clampEl.clientLeft + (clampRtl ? pad[3]! * PX_PER_PT : clampEl.clientWidth - pad[1]! * PX_PER_PT)
    }
  }

  // a line's top to its baseline, the same on every line of this font and size: each line's measured top plus this
  // needs no line-height guess
  const ascentOffset = firstBaselineY - (firstLineTop! - ctx.containerRect.top)
  // the text's own box, which a clip culls each line's runs by, as Chrome culls a line just past its edge
  const textBox = fontBox(parentEl, textNode, s, ctx)

  const baseStyle: LineStyle = { fontRef, sizePt, color, textOpacity, lsPt, draw: drawText, stroke: textStroke, strokeOnly, strokeOpacity: strokeOpacity(textPaint, opacity) }
  let fllResolved: LineStyle | null = null
  // ::first-line changes line 1's top-to-baseline distance alone, so a probe after the node, on the last line, gives
  // the other lines'
  let ascentOffsetRest = ascentOffset
  if (fllStyle && fllPaint && lines.length) {
    const fllFont   = resolveFontRef(fllStyle.fontFamily, fllStyle.fontWeight, fllStyle.fontStyle, ctx.fontMap, ctx.registeredFonts) ?? fontRef
    const fllSizePx = parseFloat(fllStyle.fontSize) || sizePx
    fllResolved = {
      fontRef: fllFont,
      sizePt:  fllSizePx / PX_PER_PT,
      color:   fllPaint.color,
      textOpacity: combineOpacity(opacity, fllPaint.alpha),
      lsPt: fontLength(fllStyle.letterSpacing, fllStyle) || undefined,
      draw: fllPaint.draw, stroke: fllPaint.stroke, strokeOnly: fllPaint.strokeOnly, strokeOpacity: strokeOpacity(fllPaint, opacity),
    }
    if (lines.length > 1) {
      const lastBaselineY = measureBaselineY(parentEl, textNode, false) - ctx.containerRect.top
      const lastLineTop = lines.at(-1)!.top
      ascentOffsetRest = lastBaselineY - (lastLineTop - ctx.containerRect.top)
    }
  }

  // Drawn because tagged readers take spaces from the content alone: only what Chrome lays out on the line (collapsed
  // or hung whitespace has no width), a preserved gap over a break only this side's, spaces and no-break spaces only
  const pre = /^(pre|pre-wrap|break-spaces)$/.test(wsMode)
  const spaces = (gap: string) => pre ? gap.replace(/[^\u00A0]/g, ' ') : gap.includes('\u00A0') ? '\u00A0' : ' '
  const spaceIn = (from: number, to: number, top: number, lineStart = false) => {
    if (to <= from) return null
    range.setStart(textNode, from)
    range.setEnd(textNode, to)
    const on = Array.from(range.getClientRects()).filter(r => Math.abs(r.top - top) < 3 && r.width > 0.1)
    if (!on.length) return null
    const gap = raw.slice(from, to), text = spaces(pre ? (lineStart ? gap.slice(gap.lastIndexOf('\n') + 1) : gap.split('\n')[0]!) : gap)
    return text ? { text, left: Math.min(...on.map(r => r.left)), right: Math.max(...on.map(r => r.right)) } : null
  }

  for (const [li, line] of lines.entries()) {
    const st   = li === 0 && fllResolved ? fllResolved : baseStyle
    // ::first-line's font-family is the one per-character fallback walks on line 1
    const famSrc = li === 0 && fllResolved ? fllStyle! : s
    const lineAscent = li === 0 ? ascentOffset : (fllResolved ? ascentOffsetRest : ascentOffset)
    // gaps as written, collapsible whitespace collapsed: the joined line keeps a space or no-break
    // space, and a wider gap (an &nbsp; run, a narrow or ideographic space) needs the word positions
    const gaps = line.words.slice(1).map((w, i) => raw.slice(line.words[i]!.start + line.words[i]!.len, w.start).replace(/[ \t\n\r\f]+/g, ' '))
    const oddGap = gaps.some(g => g !== ' ' && g !== '\u00A0')
    const lineText = line.words.map((w, i) => (i && gaps[i - 1] === '\u00A0' ? '\u00A0' : i ? ' ' : '') + w.text).join('')
    if (!lineText.trim()) continue
    const first = line.words[0]!, last = line.words.at(-1)!, prev = lines[li - 1]?.words.at(-1), next = lines[li + 1]?.words[0]
    const lead = spaceIn(prev ? prev.start + prev.len : flEnd, first.start, line.top, true)
    const trail = spaceIn(last.start + last.len, next ? next.start : raw.length, line.top)

    const yPt        = ((line.top - ctx.containerRect.top) + lineAscent) / PX_PER_PT
    const rightEdge  = line.words.reduce((v, w) => Math.max(v, w.rect.right), -Infinity)

    const { page, y: ly } = paginate(yPt, ctx.pageH)

    const runSize = (font: ResolvedFont) => glyphSize(textNode, ctx, st.sizePt, font, famSrc)
    const runFace = (font: ResolvedFont) => textFace(textNode.ownerDocument!, ctx.registeredFonts, font, famSrc, runSize(font))
    const runWidth = (txt: string, font: ResolvedFont) => textAdvance(ctx.featureValues, txt, font, runFace(font).variations, runSize(font), famSrc, st.lsPt, wsPt)

    const fontRuns = (txt: string) =>
      splitByFontCoverage(txt, st.fontRef, famSrc.fontFamily, famSrc.fontWeight, famSrc.fontStyle, ctx.fontMap, ctx.registeredFonts)

    // truncated to the longest prefix that fits with the ellipsis, measured with the font:
    // WebKit collapses the hidden part of an ellipsized line, so its rects all seem to fit
    let lineOut   = lineText
    let truncated = false
    // right to left, what is kept of a cut line: its direction runs, set from its right edge
    let keptRtl: { text: string; dir: 'ltr' | 'rtl' }[] | null = null
    const limitPx = li === clampLine ? clampLimitPx : ellipsisLimitPx
    if (limitPx !== Infinity) {
      const width = (t: string) => fontRuns(t).reduce((v, r) => v + runWidth(r.text, r.font), 0) * PX_PER_PT
      const fit = (chars: string[], room: number, fromEnd: boolean) => {
        const part = (n: number) => (fromEnd ? chars.slice(chars.length - n) : chars.slice(0, n)).join('')
        let lo = 0, hi = chars.length
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1
          if (width(part(mid)) <= room) lo = mid
          else hi = mid - 1
        }
        return part(lo)
      }
      // what fits with the ellipsis, spaces kept; when nothing does, an earlier node on the line carries it
      if (li === clampLine ? clampRtl : ellipsisRtl) {
        if (li === clampLine || width(lineText) > rightEdge - limitPx + 0.5) {
          truncated = true
          // the cut comes off the run on the left: its end if it runs right to left, its start if not. Spaces at a
          // left-to-right run's ends take the paragraph's direction, as bidi resolves them
          const runs = directionRuns(lineText, 'rtl').flatMap(r => r.dir === 'rtl' ? [r]
            : /^(\s*)(.*?)(\s*)$/su.exec(r.text)!.slice(1).map((text, k) => ({ text, dir: k === 1 ? 'ltr' as const : 'rtl' as const })).filter(p => p.text))
          const room = rightEdge - limitPx - width('…')
          while (runs.length) {
            const last = runs.at(-1)!, before = runs.slice(0, -1).reduce((v, r) => v + width(r.text), 0)
            const kept = room > before ? fit([...last.text], room - before, last.dir === 'ltr') : ''
            if (kept) { last.text = kept; break }
            runs.pop()
          }
          keptRtl = runs
          lineOut = runs.length ? runs.map(r => r.text).join('') + '…' : ''
        }
      } else if (li === clampLine || width(lineText) > limitPx - line.minX + 0.5) {
        truncated = true
        const avail = limitPx - line.minX - width('…')
        lineOut = avail > 0 ? fit([...lineText], avail, false) + '…' : ''
      }
      if (!lineOut) continue
    }

    // dir: the run's own direction, when it differs from the paragraph's (digits in RTL text). Text nothing paints is
    // still laid out for its decorations' skip-ink, its runs left out of the drawing.
    const lineInk: TextCommand[] = [], textAt = ctx.commands.length
    const shapes = st.draw || decos.length > 0 && s.textDecorationSkipInk !== 'none'
    const into: WalkerCtx = st.draw ? ctx : { ...ctx, commands: [] }
    const emitRun = (txt: string, tx: number, maxW: number, font: ResolvedFont, ws?: number, dir = paraDir, bidi?: 'ltr' | 'rtl') => void lineInk.push(...paintText(into, {
      type: 'text', page, text: txt, x: tx, y: ly, ascent: textBox.ascent / PX_PER_PT, descent: (textBox.height - textBox.ascent) / PX_PER_PT,
      font: font.name, style: font.style, weight: font.weight, size: runSize(font), color: st.color,
      maxWidth: maxW, direction: dir, ...bidi && { bidi },
      letterSpacing: st.lsPt, wordSpacing: ws, ...runFace(font), features: fontFeatures(ctx.featureValues, famSrc, font, txt),
      opacity: st.textOpacity,
      stroke: st.stroke?.color, strokeWidth: st.stroke?.width, strokeOnly: st.stroke ? st.strokeOnly : undefined, strokeOpacity: st.strokeOpacity,
      blend,
    } as TextCommand, famSrc, tShadows))

    // a character st.fontRef lacks falls back to a font that has it, each font's run drawn after the last; RTL text
    // needing it goes word by word (emitRtlWord)
    const emitTextCmd = (txt: string, tx: number, maxW: number, ws?: number) => {
      const runs = fontRuns(txt)
      if (runs.length === 1) { emitRun(txt, tx, maxW, runs[0]!.font, ws); return }
      if (s.direction === 'rtl') { emitRun(txt, tx, maxW, st.fontRef, ws); return }
      let runX = tx
      for (const run of runs) {
        const runWidthPt = runWidth(run.text, run.font)
        emitRun(run.text, runX, runWidthPt, run.font, ws)
        runX += runWidthPt
      }
    }

    // RTL text mixing fonts or directions (digits run left to right) goes run by run, each shaped
    // alone where the browser put it: shaping the whole line right to left would reverse digits
    const emitRtlWord = (wd: WordHit) => {
      const runs = fontRuns(wd.text).flatMap(run => directionRuns(run.text, paraDir).map(r => ({ ...r, font: run.font })))
      const x = (wd.rect.left - ctx.containerRect.left) / PX_PER_PT, w = wd.rect.width / PX_PER_PT
      if (runs.length === 1) { emitRun(wd.text, x, w, runs[0]!.font, undefined, runs[0]!.dir); return }
      // a transformed or hyphenated word no longer lines up with its source offsets
      if (wd.text.length !== wd.len) { emitRun(wd.text, x, w, st.fontRef); return }
      const runRange = textNode.ownerDocument.createRange()
      let off = wd.start
      for (const run of runs) {
        runRange.setStart(textNode, off)
        runRange.setEnd(textNode, off + run.text.length)
        const r = Array.from(runRange.getClientRects()).find(fr => Math.abs(fr.top - wd.rect.top) < 3) ?? runRange.getBoundingClientRect()
        emitRun(run.text, (r.left - ctx.containerRect.left) / PX_PER_PT, r.width / PX_PER_PT, run.font, undefined, run.dir)
        off += run.text.length
      }
    }
    // a word under a bidi override in the pieces Chrome's bidi set it in, read from its characters' boxes, each shaped
    // the way it runs whatever its characters say (a transformed word no longer lines up with its source offsets)
    const emitBidiWord = (wd: WordHit) => {
      if (wd.text.length !== wd.len) { emitRun(wd.text, (wd.rect.left - ctx.containerRect.left) / PX_PER_PT, wd.rect.width / PX_PER_PT, st.fontRef); return }
      const chars: { ch: string; l: number; r: number }[] = [], charRange = textNode.ownerDocument.createRange()
      for (let at = 0; at < wd.len;) {
        const ch = String.fromCodePoint(wd.text.codePointAt(at)!)
        charRange.setStart(textNode, wd.start + at)
        charRange.setEnd(textNode, wd.start + (at += ch.length))
        const r = Array.from(charRange.getClientRects()).find(fr => Math.abs(fr.top - wd.rect.top) < 3)
        if (r && r.width > 0.01) chars.push({ ch, l: r.left, r: r.right })
      }
      for (const piece of bidiPieces(chars, c => c.l, c => c.r)) {
        const dir = piece.rtl ? 'rtl' : 'ltr', left = piece.chars.reduce((v, c) => Math.min(v, c.l), Infinity)
        const right = piece.chars.reduce((v, c) => Math.max(v, c.r), -Infinity), runs = fontRuns(piece.chars.map(c => c.ch).join(''))
        let runX = (left - ctx.containerRect.left) / PX_PER_PT
        if (runs.length === 1) { emitRun(runs[0]!.text, runX, (right - left) / PX_PER_PT, runs[0]!.font, undefined, dir, dir); continue }
        for (const run of dir === 'rtl' ? runs.reverse() : runs) {
          const w = runWidth(run.text, run.font)
          emitRun(run.text, runX, w, run.font, undefined, dir, dir)
          runX += w
        }
      }
    }
    // the line as drawn: the spaces at its ends with it, unless an ellipsis cut it. Their font can differ from the
    // text's, which sends a right-to-left line word by word
    const drawn = truncated ? lineOut : (lead?.text ?? '') + lineOut + (trail?.text ?? '')
    const lineDirs = new Set([...lineOut].map(charDirection))
    // left-to-right letters in a right-to-left paragraph go where Chrome's bidi put them: a mark after them, at the
    // paragraph's end, is set on their left
    const rtlByWord = shapes && !truncated && s.direction === 'rtl' && (fontRuns(drawn).length > 1 || lineDirs.has('ltr'))

    // Words stay where Chrome put them whatever the spaces' widths (ruby spreads them): a space is set its own advance
    // ahead of its run; a right-to-left or overridden word is set flush there, its spaces drawn apart at theirs
    const ahead = (sp: typeof lead) => sp ? runWidth(sp.text, st.fontRef) : 0
    if (shapes && (perWord || rtlByWord || oddGap) && !truncated) {
      const apart = overridden || s.direction === 'rtl'
      const emitSpace = (sp: NonNullable<typeof lead>) =>
        emitRun(sp.text, (sp.left - ctx.containerRect.left) / PX_PER_PT, (sp.right - sp.left) / PX_PER_PT, st.fontRef)
      for (const [k, wd] of line.words.entries()) {
        const nx = line.words[k + 1], before = k ? null : lead
        const gap = nx && raw.slice(wd.start + wd.len, nx.start)
        const after = !nx ? trail : gap ? { text: spaces(gap), left: Math.min(wd.rect.right, nx.rect.right), right: Math.max(wd.rect.left, nx.rect.left) } : null
        if (apart) {
          if (before) emitSpace(before)
          if (overridden || [...wd.text].some(ch => charDirection(ch) === 'ltr')) emitBidiWord(wd)
          else emitRtlWord(wd)
          if (after) emitSpace(after)
          continue
        }
        emitTextCmd((before?.text ?? '') + wd.text + (after?.text ?? ''), (wd.rect.left - ctx.containerRect.left) / PX_PER_PT - ahead(before),
          wd.rect.width / PX_PER_PT + ahead(before) + ahead(after))
      }
    } else if (shapes && keptRtl) {
      // from the line's right edge leftward, each run in its own direction, the ellipsis left of them
      let x = (rightEdge - ctx.containerRect.left) / PX_PER_PT
      for (const piece of keptRtl) {
        const runs = fontRuns(piece.text).map(r => ({ ...r, w: runWidth(r.text, r.font) }))
        let at = piece.dir === 'rtl' ? x : x - runs.reduce((v, r) => v + r.w, 0)
        x -= runs.reduce((v, r) => v + r.w, 0)
        for (const run of runs) {
          if (piece.dir === 'rtl') at -= run.w
          emitRun(run.text, at, run.w, run.font, undefined, piece.dir)
          if (piece.dir === 'ltr') at += run.w
        }
      }
      const ellipsis = runWidth('…', st.fontRef)
      emitRun('…', x - ellipsis, ellipsis, st.fontRef)
    } else if (shapes) {
      // the space before the line goes on its starting side: the right, right to left
      const [l, r] = truncated ? [0, 0] : paraDir === 'rtl' ? [ahead(trail), ahead(lead)] : [ahead(lead), ahead(trail)]
      const w = (rightEdge - line.minX) / PX_PER_PT + l + r
      emitTextCmd(drawn, (line.minX - ctx.containerRect.left) / PX_PER_PT - l, w || st.sizePt * drawn.length * 0.6, wsPt)
    }
    if (decos.length) {
      // the node's spaces before its first word and after its last are decorated too, so it doesn't break between nodes
      let left = line.minX, right = rightEdge
      if (li === 0 || li === lines.length - 1) {
        const last = line.words.at(-1)!
        range.setStart(textNode, li === 0 ? flEnd : line.words[0]!.start)
        range.setEnd(textNode, li === lines.length - 1 ? raw.length : last.start + last.len)
        for (const r of Array.from(range.getClientRects())) if (Math.abs(r.top - line.top) < 3) { left = Math.min(left, r.left); right = Math.max(right, r.right) }
      }
      emitDecorations(ctx, decos, page, ly, (left - ctx.containerRect.left) / PX_PER_PT, (right - left) / PX_PER_PT, st.sizePt, lineAscent / PX_PER_PT, inkOf(s, lineInk), textAt)
    }
    spill(ctx, textAt, line.top, line.words.reduce((v, w) => Math.max(v, w.rect.bottom), -Infinity))
  }
}

const mirrored = (s: string): string => s.replace(/[()<>[\]{}]/g, c => ')(><][}{'['()<>[]{}'.indexOf(c)]!)

// A marker's runs left to right, as Chrome lays them out: prefix and suffix are neutral, so they take the list's
// direction (mirrored in RTL), and a right-to-left value (hebrew) is shaped right to left on its own
function markerRuns({ prefix, text, suffix }: ReturnType<typeof markerText>, rtl: boolean): { text: string; dir: 'ltr' | 'rtl' }[] {
  const end = suffix.trimEnd()
  if (![...text].some(ch => charDirection(ch) === 'rtl')) return [{ text: rtl ? mirrored(end) + text + mirrored(prefix) : prefix + text + end, dir: 'ltr' }]
  return rtl ? [{ text: prefix + text + end, dir: 'rtl' }] : [{ text: prefix, dir: 'ltr' }, { text, dir: 'rtl' }, { text: end, dir: 'ltr' }]
}

// Chrome draws these markers as shapes, so a font without the glyphs doesn't matter. A disc, circle (a 1px ring) or
// square is Blink's bullet, in whole px of the font's ascent; triangles, measured, 0.65 x 0.56em, about 8px before it.
const SHAPE_MARKERS = new Set(['disc', 'circle', 'square', 'disclosure-open', 'disclosure-closed'])

// A marker's shape before the edge it meets at x = 0. Inside, starting the line, a bullet is 1em + 1px before the
// content and a triangle 1.06em (Blink's inside margins)
function markerShape(type: string, baseline: number, em: number, ascent: number, inside: boolean): { ops: PathSeg[]; ring?: number } {
  const K = KAPPA
  const ellipse = (cx: number, cy: number, r: number): PathSeg[] => [
    { op: 'm', args: [cx + r, cy] },
    { op: 'c', args: [cx + r, cy + r * K, cx + r * K, cy + r, cx, cy + r] },
    { op: 'c', args: [cx - r * K, cy + r, cx - r, cy + r * K, cx - r, cy] },
    { op: 'c', args: [cx - r, cy - r * K, cx - r * K, cy - r, cx, cy - r] },
    { op: 'c', args: [cx + r * K, cy - r, cx + r, cy - r * K, cx + r, cy] },
  ]
  const poly = (pts: number[][]): PathSeg[] => pts.map(([x, y], i) => ({ op: i ? 'l' : 'm', args: [x!, y!] }))
  if (type === 'disclosure-open') {
    const w = 0.65 * em, h = 0.5625 * em, r = inside ? w - 1.06 * em : -8, b = baseline - 0.05 * em
    return { ops: poly([[r - w, b - h], [r, b - h], [r - w / 2, b]]) }
  }
  if (type === 'disclosure-closed') {
    const w = 0.5625 * em, h = 0.65 * em, r = inside ? w - 1.06 * em : -8 - 0.08 * em
    return { ops: poly([[r - w, baseline - h], [r, baseline - h / 2], [r - w, baseline]]) }
  }
  const offset = Math.floor(ascent * 2 / 3), d = Math.max(1, Math.floor((offset + 1) / 2))
  const left = inside ? -d - 1 - em : -offset - 7, top = baseline - ascent + Math.floor(3 * (ascent - offset) / 2)
  if (type === 'square') return { ops: poly([[left, top], [left + d, top], [left + d, top + d], [left, top + d]]) }
  // a ring is stroked on its centerline, half the 1px inside the outer edge
  return type === 'circle'
    ? { ops: ellipse(left + d / 2, top + d / 2, (d - 1) / 2), ring: 1 }
    : { ops: ellipse(left + d / 2, top + d / 2, d / 2) }
}

// The marker font's ascent in whole px, which Chrome sizes markers by
function markerAscent(el: Element, m: CSSStyleDeclaration): number {
  const g = el.ownerDocument.createElement('canvas').getContext('2d')!
  g.font = `${m.fontStyle} ${m.fontWeight} ${m.fontSize} ${m.fontFamily}`
  return Math.round(g.measureText('').fontBoundingBoxAscent)
}

// A pseudo-element's content parts, its quotes nesting with the document's, in the marks of its element's language
// (a <q>'s parent's, as Chrome draws them)
export function pseudoContent(el: Element, ps: CSSStyleDeclaration, ctx: WalkerCtx): ReturnType<typeof contentParts> {
  const lang = (el.localName === 'q' ? el.parentElement : el)?.closest('[lang]')?.getAttribute('lang') ?? ''
  return contentParts(ps.content, ctx.counters, ctx.counterStyles, { marks: quoteMarks(ps.quotes || 'auto', lang), depth: ctx.quoteDepth ?? { n: 0 } })
}

// ::marker boxes aren't nodes, so markers are drawn here: a small gap before the item's border box (after it in RTL) on
// its first line, an inside one starting that line wherever the line is aligned
export async function emitListMarker(el: Element, s: CSSStyleDeclaration, ctx: WalkerCtx): Promise<void> {
  if (s.display !== 'list-item') return
  const rtl = s.direction === 'rtl', inside = s.listStylePosition === 'inside'
  const ms = styleOf(el, '::marker')
  // an authored ::marker { content: none } suppresses the marker (default is 'normal')
  if (ms.content === 'none') return
  const m = ms.color ? ms : s
  // where the marker meets its item (viewport px): an inside one just before the content starts, an outside one at the
  // border box's start, as Chrome hangs it whatever the item's padding, indent or alignment
  const anchor = () => {
    const start = contentStart(el, s, ctx, rtl && inside)
    return start && { edge: inside ? start.left : el.getBoundingClientRect()[rtl ? 'right' : 'left'], baseline: start.baseline }
  }
  // content takes the marker's place whatever its type, its quotes nesting with the document's, its images in line at
  // their own size as Chrome sets them (a gradient, with none, takes no room); list-style-image a normal one's place
  const parts = pseudoContent(el, ms, ctx)
  const images = new Map<number, BgImage>()
  for (const [i, part] of (parts ?? []).entries()) {
    const css = typeof part === 'string' ? null : parseCssImage(part.image)
    const image = css && 'url' in css ? await resolveUrlImage(css.url, ctx, css.res) : null
    if (image?.natural) images.set(i, image)
  }
  let text = parts ? parts.map(part => typeof part === 'string' ? part : '').join('') : null
  const css = parts === null && ms.content === 'normal' ? parseCssImage(s.listStyleImage) : null
  const image = css && 'url' in css ? await resolveUrlImage(css.url, ctx, css.res) : css
  if (image) { const at = anchor(); if (at) emitMarkerImage(el, m, image, at, rtl, ctx); return }
  const type = s.listStyleType
  if (text === null && (!type || type === 'none')) return

  // the marker's own color, a transparent one painting no text
  const paint = resolveTextPaint(m)
  if (!paint.draw && !images.size) return

  if (text === null && SHAPE_MARKERS.has(type)) {
    const at = anchor()
    if (!at) return
    const clr = paint.strokeOnly ? paint.stroke!.color : paint.color
    const shape = markerShape(type, at.baseline - ctx.containerRect.top, parseFloat(m.fontSize) || 16, markerAscent(el, m), inside)
    // before the content (after it in RTL, mirrored)
    const mirror = (seg: PathSeg) => rtl ? { op: seg.op, args: seg.args.map((v, i) => i % 2 ? v : -v) } : seg
    const ops = translateOps(shape.ops.map(mirror), at.edge - ctx.containerRect.left, 0).map(seg => ({ op: seg.op, args: seg.args.map(v => v / PX_PER_PT) }))
    const top = opsBounds(ops).y
    const { page, y: ly } = paginate(top, ctx.pageH)
    ctx.commands.push({
      type: 'path', page, ops: translateOps(ops, 0, ly - top),
      ...(shape.ring ? { stroke: clr, strokeWidth: shape.ring / PX_PER_PT } : { fill: clr }),
      opacity: combineOpacity(stackOpacity(ctx), paint.alpha), blend: stackBlend(ctx),
    } as PathCommand)
    return
  }

  // list-style-type: "→ " computes to the quoted string, shown as is, like ::marker content
  text ??= cssString(type)
  const all: { text: string; dir: 'ltr' | 'rtl'; image?: BgImage | undefined }[] = parts
    ? parts.map((part, i) => ({ text: typeof part === 'string' ? part : '', dir: 'ltr', image: images.get(i) }))
    : text !== null ? [{ text, dir: 'ltr' }] : markerRuns(markerText(ctx.counters.get('list-item')?.at(-1) ?? 0, type, ctx.counterStyles), rtl)
  const kept = all.filter(run => run.text || run.image)
  if (!kept.length) return
  // content in parts takes the places Chrome's bidi gives it in the marker's box
  const runs: { text: string; dir: 'ltr' | 'rtl'; image?: BgImage | undefined; left?: number }[] = parts && kept.length > 1 ? layMarkerRuns(el, m, kept, rtl) : kept

  const fontRef = resolveFontRef(m.fontFamily, m.fontWeight, m.fontStyle, ctx.fontMap, ctx.registeredFonts)
  if (!fontRef) return
  // a character the font lacks falls back per glyph; a right-to-left run's pieces go right to left
  const pieces = runs.flatMap((run, r) => {
    if (run.image) return [{ ...run, font: fontRef, r }]
    const split = splitByFontCoverage(run.text, fontRef, m.fontFamily, m.fontWeight, m.fontStyle, ctx.fontMap, ctx.registeredFonts)
    return (run.dir === 'rtl' ? split.reverse() : split).map(piece => ({ ...run, ...piece, r }))
  })

  const at = anchor()
  if (!at) return
  const sizePt = (parseFloat(m.fontSize) || 16) / PX_PER_PT
  // Chrome's ::marker style sets the digits in tabular figures
  const features = pieces.map(run => fontFeatures(ctx.featureValues, m, run.font, run.text))
  const sizes   = pieces.map(run => glyphSize(el, ctx, sizePt, run.font, m))
  const faces   = pieces.map((run, i) => textFace(el.ownerDocument, ctx.registeredFonts, run.font, m, sizes[i]!))
  const widths  = pieces.map((run, i) => run.image ? run.image.natural!.w / PX_PER_PT
    : measure_string_width(run.text, run.font.name, run.font.style, run.font.weight, faces[i]!.variations ?? '', sizes[i]!, features[i], run.left !== undefined ? run.dir : undefined))
  const markerW = widths.reduce((a, b) => a + b, 0)
  // a counter's suffix space is drawn as a gap, the font's space; text as written ends at the content, its spaces in it
  const gapSize = glyphSize(el, ctx, sizePt, fontRef, m)
  const gapPt   = text !== null ? 0 : measure_string_width(' ', fontRef.name, fontRef.style, fontRef.weight,
    textFace(el.ownerDocument, ctx.registeredFonts, fontRef, m, gapSize).variations ?? '', gapSize, fontFeatures(ctx.featureValues, m, fontRef, ' '))

  // the marker's space meets the content, after it in RTL
  const start = (at.edge - ctx.containerRect.left) / PX_PER_PT + (rtl ? gapPt : -gapPt - markerW)
  let xPt = start, r = -1
  const yPt = (at.baseline - ctx.containerRect.top)  / PX_PER_PT
  const { page, y: ly } = paginate(yPt, ctx.pageH)

  const shadows = parseCSSBoxShadow(m.textShadow)
  for (const [i, run] of pieces.entries()) {
    if (run.left !== undefined && run.r !== r) xPt = start + run.left / PX_PER_PT, r = run.r
    if (run.image) {
      // its bottom on the baseline
      const { w, h } = run.image.natural!
      const box = paginate(yPt - h / PX_PER_PT, ctx.pageH)
      pushMarkerImage(run.image, { page: box.page, x: xPt, y: box.y, w: w / PX_PER_PT, h: h / PX_PER_PT, opacity: stackOpacity(ctx), blend: stackBlend(ctx) }, ctx)
      xPt += widths[i]!
      continue
    }
    if (!paint.draw) { xPt += widths[i]!; continue }
    pushText(ctx, {
      type: 'text', page,
      text: run.text,
      x: xPt, y: ly,
      font: run.font.name, style: run.font.style, weight: run.font.weight,
      size: sizes[i]!, color: paint.color,
      maxWidth: widths[i]!,
      direction: run.dir === 'rtl' ? 'rtl' : undefined, ...run.left !== undefined && { bidi: run.dir },
      stroke: paint.stroke?.color, strokeWidth: paint.stroke?.width, strokeOnly: paint.stroke ? paint.strokeOnly : undefined,
      opacity: combineOpacity(stackOpacity(ctx), paint.alpha),
      strokeOpacity: strokeOpacity(paint, stackOpacity(ctx)),
      ...faces[i], features: features[i],
      blend: stackBlend(ctx),
    } as TextCommand, shadows, m.paintOrder)
    xPt += widths[i]!
  }
}

// A marker's runs where Chrome's bidi lays them out in its box, `left` in px from its start: a probe in the item's
// direction, isolated as a ::marker is, its images boxes their size, its strings split into pieces each set one way
function layMarkerRuns(
  el: Element, m: CSSStyleDeclaration, runs: { text: string; image?: BgImage | undefined }[], rtl: boolean,
): { text: string; dir: 'ltr' | 'rtl'; image?: BgImage | undefined; left: number }[] {
  const doc = el.ownerDocument, probe = doc.createElement('span')
  probe.style.cssText = `${PROBE_RESET}position:absolute!important;visibility:hidden!important;white-space:pre!important;` +
    `unicode-bidi:isolate!important;direction:${rtl ? 'rtl' : 'ltr'}!important`
  for (const p of ['font-family', 'font-size', 'font-weight', 'font-style', 'font-stretch', 'font-variant-numeric', 'font-feature-settings',
    'font-variation-settings', 'letter-spacing', 'word-spacing', 'text-transform']) probe.style.setProperty(p, m.getPropertyValue(p), 'important')
  for (const run of runs) {
    const part = probe.appendChild(doc.createElement('span'))
    part.style.cssText = run.image
      ? `${PROBE_RESET}display:inline-block!important;width:${run.image.natural!.w}px!important;height:${run.image.natural!.h}px!important`
      : PROBE_RESET
    if (!run.image) part.textContent = run.text
  }
  el.appendChild(probe)
  const left = probe.getBoundingClientRect().left, range = doc.createRange()
  const laid = runs.flatMap((run, i) => {
    const part = probe.children[i]!
    if (run.image) return [{ text: '', dir: 'ltr' as const, image: run.image, left: part.getBoundingClientRect().left - left }]
    const chars: { ch: string; l: number; r: number }[] = []
    for (let at = 0; at < run.text.length;) {
      const ch = String.fromCodePoint(run.text.codePointAt(at)!)
      range.setStart(part.firstChild!, at)
      range.setEnd(part.firstChild!, at += ch.length)
      const box = range.getBoundingClientRect()
      chars.push({ ch, l: box.left, r: box.right })
    }
    return bidiPieces(chars, c => c.l, c => c.r).map(piece => ({
      text: piece.chars.map(c => c.ch).join(''), dir: piece.rtl ? 'rtl' as const : 'ltr' as const,
      left: piece.chars.reduce((v, c) => Math.min(v, c.l), Infinity) - left,
    }))
  })
  probe.remove()
  return laid
}

// A list-style-image marker as Chrome places it: 7px before the edge it meets (after it in RTL), its bottom on the
// first line's baseline, at its own size, else (a gradient's) a square half the font's ascent
function emitMarkerImage(
  el: Element, m: CSSStyleDeclaration, image: BgImage | Exclude<CssImage, { url: string }>, { edge, baseline }: { edge: number; baseline: number },
  rtl: boolean, ctx: WalkerCtx,
): void {
  const bg = 'img' in image ? image : null
  let { w, h } = bg?.natural ?? { w: 0, h: 0 }
  if (!bg?.natural) {
    const d = markerAscent(el, m) / 2, ratio = bg?.ratio ?? 1
    ;[w, h] = ratio > 1 ? [d, d / ratio] : [d * ratio, d]
  }
  const left = rtl ? edge + 7 : edge - 7 - w
  const { page, y } = paginate((baseline - h - ctx.containerRect.top) / PX_PER_PT, ctx.pageH)
  pushMarkerImage(image, { page, x: (left - ctx.containerRect.left) / PX_PER_PT, y, w: w / PX_PER_PT, h: h / PX_PER_PT, opacity: stackOpacity(ctx), blend: stackBlend(ctx) }, ctx)
}

function pushMarkerImage(
  image: BgImage | Exclude<CssImage, { url: string }>, at: { page: number; x: number; y: number; w: number; h: number; opacity: number | undefined; blend: string | undefined },
  ctx: WalkerCtx,
): void {
  if ('gradient' in image) ctx.commands.push({ type: 'rect', ...at, fill: null, gradient: resolveGradientBox(image.gradient, at.w, at.h) } as RectCommand)
  else if ('conic' in image) {
    const src = rasterizeConic(image.conic, at.w, at.h, ctx.raster)
    if (src) ctx.commands.push({ type: 'image', src, format: 'png', ...at } as ImageCommand)
  } else {
    ctx.commands.push(image.img.kind === 'raw' ? { type: 'raw-image', raw: image.img.raw, ...at } as RawImageCommand
      : { type: 'image', src: image.img.src, format: image.img.format, ...at } as ImageCommand)
  }
}

// Where a list item's first line starts and its baseline (viewport px): its first character's, else (or `probed`:
// an RTL line's first character can sit anywhere) a probe's, a relayout, which its direction mark puts at the start
function contentStart(el: Element, s: CSSStyleDeclaration, ctx: WalkerCtx, probed = false): { left: number; baseline: number } | null {
  let first = el.firstChild
  while (first?.nodeType === Node.TEXT_NODE && !(first.textContent ?? '').trim()) first = first.nextSibling
  if (!probed && first?.nodeType === Node.TEXT_NODE) {
    const text = first as Text
    const raw = text.textContent
    const i = raw.search(/\S/)
    const range = el.ownerDocument.createRange()
    range.setStart(text, i)
    range.setEnd(text, i + ((raw.codePointAt(i) ?? 0) > 0xFFFF ? 2 : 1))
    const r = range.getBoundingClientRect()
    if (r.width > 0 || r.height > 0) return { left: r.left, baseline: r.top + baselineOffset(el, text, s, ctx) }
  }
  const probe = el.ownerDocument.createElement('span')
  probe.style.cssText = `${ANCHOR}visibility:hidden!important;pointer-events:none!important`
  probe.textContent = s.direction === 'rtl' ? '‏' : '‎'
  try {
    el.insertBefore(probe, el.firstChild)
    const pr = probe.getBoundingClientRect()
    return { left: pr.left, baseline: pr.top }
  } catch {
    return null
  } finally {
    probe.remove()
  }
}

// A form control's accessible name, in the order browsers compute it
function controlName(el: Element, fallback: string, ctx: WalkerCtx): string {
  const label = (el as HTMLInputElement).labels?.[0]
  return capName(labelledBy(el, ctx) || collapse(el.getAttribute('aria-label')) || (label ? labelText(label, ctx) : '') ||
    collapse(el.getAttribute('title')) || collapse(el.getAttribute('placeholder')) || fallback)
}

// A link's description at most: an <a> around a page of text is described by its start
const MAX_LINK_CONTENTS = 1000

export function emitLinks(el: HTMLAnchorElement, ctx: WalkerCtx): void {
  // the href as the URL parser reads it, without the controls and spaces around it or the tabs and newlines in it:
  // a blank or fragment-only one would otherwise resolve to the host page's own address, query and all
  const raw = (el.getAttribute('href') ?? '').replace(/^[\x00-\x20]+|[\x00-\x20]+$|[\t\n\r]/g, '')
  if (!raw) return
  // a fragment stays an internal jump, as does one on the document's own address (its base URL, as Chrome's print
  // reads it); anything else resolves against the page's address, so a relative link still leads somewhere
  const own = el.hash && el.href.slice(0, -el.hash.length) === el.ownerDocument.baseURI.split('#')[0]
  const href = raw.startsWith('#') ? raw : own ? el.hash : el.href
  if (!href.startsWith('#') && !LINK_SCHEMES.test(href)) return
  // the link's accessible description: its label, its text or an image's alt, else its target; cut to a description's
  // length, not a lone half of a surrogate pair
  const contents = (collapse(el.getAttribute('aria-label')) || collapse(el.getAttribute('title')) || collapse(el.textContent) ||
    collapse(el.querySelector('img[alt]')?.getAttribute('alt')) || href).slice(0, MAX_LINK_CONTENTS).replace(/[\uD800-\uDBFF]$/, '')
  const c = ctx.containerRect
  for (const domRect of Array.from(el.getClientRects())) {
    if (domRect.width < 1 || domRect.height < 1) continue
    // each edge at the nearest whole px of the page, as Chrome's print sets a link's area
    const [left, top, right, bottom] = [domRect.left - c.left, domRect.top - c.top, domRect.right - c.left, domRect.bottom - c.top].map(Math.round) as [number, number, number, number]
    const x = left / PX_PER_PT, y = top / PX_PER_PT, w = (right - left) / PX_PER_PT, h = (bottom - top) / PX_PER_PT
    for (const { page, y: ly } of paginateSpan(y, h, ctx)) {
      // annotation rects aren't auto-clipped by the MediaBox the way drawn content
      // is, so each page's slice needs its own explicit clamped height
      const sliceTop = Math.max(0, ly)
      const sliceH   = Math.min(ctx.pageH, ly + h) - sliceTop
      if (sliceH < 0.5) continue
      ctx.commands.push({ type: 'link', page, href, x, y: sliceTop, w, h: sliceH, structAnnot: tagStructAnnot(ctx, page), contents } as LinkCommand)
    }
  }
}

// The inputs a text field takes; date, color, file, range and the like have no plain text form, and buttons, hidden
// and image inputs hold no data
const TEXT_LIKE_INPUT_TYPES = new Set(['text', 'email', 'tel', 'url', 'number', 'password', 'search', ''])

// PDF field flags (/Ff), ISO 32000-1 tables 221, 228 and 232
const FF_READONLY = 1 << 0, FF_MULTILINE = 1 << 12, FF_PASSWORD = 1 << 13, FF_COMBO = 1 << 17, FF_MULTISELECT = 1 << 21

// shortcut: a control goes on the page its top is on (one past a break needs a widget a page, /Kids) and a radio is
// a field of its own, not grouped by name; upgrade when a template needs either
export function emitFormField(el: Element, s: CSSStyleDeclaration, ctx: WalkerCtx): void {
  const tag = el.tagName.toUpperCase()
  const rect = el.getBoundingClientRect()
  if (rect.width < 1 || rect.height < 1) return
  const { x, y, w, h } = domRectToPt(rect, ctx.containerRect)
  const { page, y: ly } = paginate(y, ctx.pageH)
  const paint = resolveTextPaint(s)
  const rgb = paint.strokeOnly ? paint.stroke!.color : paint.color

  // the DOM's own `name` is the natural source; PdfDoc makes repeats unique
  const name = (el as HTMLInputElement).name || `field${ctx.fieldCounter.n++}`
  const tooltip = controlName(el, name, ctx)
  // tagged only once a field is certain, so no structure element points at a missing widget
  const pushField = (cmd: FieldCommand): void => {
    if (ctx.raster.flatForms) {
      const tag = tagStructContent(ctx, page)
      ctx.commands.push({ ...cmd, flat: true, ...tag && { mcid: tag.mcid, structTag: tag.tag } })
      return
    }
    const structAnnot = tagStructAnnot(ctx, page)
    ctx.commands.push(structAnnot === undefined ? { ...cmd, tooltip } : { ...cmd, structAnnot, tooltip })
  }
  const readOnly = (el as HTMLInputElement).disabled || (el as HTMLInputElement).readOnly ? FF_READONLY : 0

  // a checkbox or radio draws a vector check, no font, so it goes before the font lookup, which a control's own
  // font can fail
  if (tag === 'INPUT') {
    const inputType = ((el as HTMLInputElement).type || 'text').toLowerCase()
    if (inputType === 'checkbox' || inputType === 'radio') {
      pushField({
        type: 'field', page, x, y: ly, w, h, name,
        font: '', style: '', weight: 400, size: 0, color: rgb,
        fieldType: 'Btn', checked: (el as HTMLInputElement).checked, flags: readOnly || undefined,
        // appearance: none draws no check, as Chrome's print: the box its CSS paints shows the state
        ...(s as any).appearance === 'none' && { blank: true },
      } as FieldCommand)
      return
    }
    if (!TEXT_LIKE_INPUT_TYPES.has(inputType)) return
  }

  // Chrome gives a control its own font (Arial) unless the author repeats font-family on it, so the value
  // draws in the nearest ancestor's font, else any registered one; with none registered it's skipped, as text is
  const font = (family: string) => resolveFontRef(family, s.fontWeight, s.fontStyle, ctx.fontMap, ctx.registeredFonts)
  let fontRef = font(s.fontFamily)
  // the value is scaled by size-adjust only in the control's own family, the one Chrome drew it in
  const adjust = fontRef ? sizeAdjust(el.ownerDocument, ctx.registeredFonts, fontRef.family, s) : 1
  for (let a = el.parentElement; a && !fontRef; a = a.parentElement) fontRef = font(styleOf(a).fontFamily)
  for (const name of ctx.registeredFonts.keys()) fontRef ??= font(name)
  if (!fontRef) {
    ctx.raster.report.warn('font-not-declared', `No font is registered – the field "${name}" is skipped. Declare one with @font-face in the template's <style> (TTF, OTF or TTC).`)
    return
  }
  // transparent text gets an empty appearance, its /DA naming the font a viewer types in
  const base = {
    type: 'field' as const, page, x, y: ly, w, h, name, font: fontRef.name, style: fontRef.style, weight: fontRef.weight,
    size: (parseFloat(s.fontSize) || 16) / PX_PER_PT * adjust, color: rgb, ...(!paint.draw || paint.alpha === 0) && { blank: true },
  }

  if (tag === 'SELECT') {
    const select = el as HTMLSelectElement
    const opts = Array.from(select.options), chosen = opts.filter(o => o.selected)
    // a dropdown is a combo box; without the flag viewers draw a list box
    const flags = (select.multiple ? FF_MULTISELECT : select.size > 1 ? 0 : FF_COMBO) | readOnly
    const exportValues = opts.some(o => o.value !== o.text) ? opts.map(o => o.value) : undefined
    pushField({
      ...base, fieldType: 'Ch', flags, value: chosen[0]?.value ?? '', display: chosen.map(o => o.text).join('\n'),
      options: opts.map(o => o.text), exportValues, selected: select.multiple ? chosen.map(o => o.index) : undefined,
    } as FieldCommand)
    return
  }

  if (tag === 'TEXTAREA') {
    pushField({ ...base, fieldType: 'Tx', flags: FF_MULTILINE | readOnly, value: (el as HTMLTextAreaElement).value })
    return
  }

  if (tag === 'INPUT') {
    const input = el as HTMLInputElement
    const inputType = (input.type || 'text').toLowerCase()
    if (inputType === 'password') {
      // the page shows bullets, so the PDF does too; the value itself is never written
      pushField({ ...base, fieldType: 'Tx', flags: FF_PASSWORD | readOnly, value: '', display: '•'.repeat([...input.value].length) })
    } else {
      pushField({ ...base, fieldType: 'Tx', flags: readOnly || undefined, value: input.value } as FieldCommand)
    }
  }
}

// A heading for the outline, titled with its rendered text (what CSS hides left out), where its box starts
export function captureHeading(el: Element, ctx: WalkerCtx): void {
  const rank = /^h([1-6])$/.exec(el.localName)?.[1]
  if (!rank) return
  const title = (el as HTMLElement).innerText.replace(/\s+/g, ' ').trim()
  if (!title) return
  const { page, y } = paginate((el.getBoundingClientRect().top - ctx.containerRect.top) / PX_PER_PT, ctx.pageH)
  ctx.headings.push({ title, rank: +rank, page, y })
}

export function captureAnchor(el: Element, ctx: WalkerCtx): void {
  if (!el.id) return
  // duplicate ids resolve to the first element, like getElementById
  if (ctx.anchors.has(el.id)) return
  const r   = el.getBoundingClientRect()
  const yPt = (r.top - ctx.containerRect.top) / PX_PER_PT
  const { page, y } = paginate(yPt, ctx.pageH)
  ctx.anchors.set(el.id, { page, y, struct: ctx.struct?.stack.at(-1) })
}
