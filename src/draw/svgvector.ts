import type { PathSeg, ColorAlpha, Gradient, GradientStop, PathCommand } from '../shared/index.js'
import { clamp01, opsBounds, own, strokeBeforeFill } from '../shared/index.js'
import { parseSvgPath, pathData, svgNumbers } from '../capture/css/clippath.js'
import { parseColorAlpha, cssUrl, cssUrls } from '../capture/css/css.js'
import { PX_PER_PT, cssBlendToPdf } from '../capture/types.js'
import { IDENTITY, applyAffine, composeAffine, invertAffine, pivotAffine, type Affine } from '../shared/affine.js'

export type VectorShape = Omit<PathCommand, 'type' | 'page' | 'mcid' | 'structTag'>
// What an element isolating a blend under it draws (CSS Compositing 1), composited as one with its opacity and blend
export interface VectorGroup { group: VectorItem[]; opacity: number; blend: string | undefined }
// A stroke drawn in its shape's user space under the shape's matrix, so an uneven scale gives it an elliptical pen
export interface VectorPen { pen: Affine; shape: VectorShape }
export type VectorItem = VectorShape | VectorGroup | VectorPen

// Points stay in y-down page pt throughout; PdfDoc's one y flip, shared with every path and clip, comes at the end
function transformOps(ops: PathSeg[], m: Affine): PathSeg[] {
  return ops.map(seg => {
    const args = seg.args
    const out: number[] = new Array(args.length)
    for (let i = 0; i < args.length; i += 2) [out[i], out[i + 1]] = applyAffine(m, args[i] ?? 0, args[i + 1] ?? 0)
    return { op: seg.op, args: out }
  })
}

// The attribute is a list of functions, each nested inside the one before, as nested <g>s are
function parseSvgTransformAttr(attr: string): Affine {
  let m: Affine = IDENTITY
  // sticky, so each function is read where the last one ended (linear on any input); a list
  // that doesn't parse is no transform at all, as in the browser
  const re = /\s*(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)\s*(?:,(?=\s*[a-zA-Z]))?/y
  while (re.lastIndex < attr.length) {
    const mm = re.exec(attr)
    if (!mm) return IDENTITY
    const fn   = mm[1]
    const args = svgNumbers(mm[2] ?? '')
    let fm: Affine = IDENTITY
    if (fn === 'translate') {
      fm = [1, 0, 0, 1, args[0] ?? 0, args[1] ?? 0]
    } else if (fn === 'scale') {
      fm = [args[0] ?? 1, 0, 0, args[1] ?? args[0] ?? 1, 0, 0]
    } else if (fn === 'rotate') {
      const rad = (args[0] ?? 0) * Math.PI / 180
      const cos = Math.cos(rad), sin = Math.sin(rad)
      fm = pivotAffine([cos, sin, -sin, cos, 0, 0], args[1] ?? 0, args[2] ?? 0)
    }
    if (fn === 'skewX') fm = [1, 0, Math.tan((args[0] ?? 0) * Math.PI / 180), 1, 0, 0]
    if (fn === 'skewY') fm = [1, Math.tan((args[0] ?? 0) * Math.PI / 180), 0, 1, 0, 0]
    if (fn === 'matrix') fm = [args[0] ?? 1, args[1] ?? 0, args[2] ?? 0, args[3] ?? 1, args[4] ?? 0, args[5] ?? 0]
    m = composeAffine(m, fm)
  }
  return m
}

// Anything else CSS accepts (all named colors, hsl(), hwb(), ...) is normalized by the
// browser's own parser: a canvas fillStyle reads back as #rrggbb, rgba() or a CSS Color 4 function.
let colorProbe: CanvasRenderingContext2D | null | undefined
function browserColor(v: string): ColorAlpha | null {
  colorProbe ??= document.createElement('canvas').getContext('2d')
  if (!colorProbe) return null
  const read = (sentinel: string) => { colorProbe!.fillStyle = sentinel; colorProbe!.fillStyle = v; return String(colorProbe!.fillStyle) }
  const out = read('#000001')
  // an invalid value leaves the sentinel in place; a second, different sentinel tells them apart
  if (out !== read('#000002')) return null
  const hex = out.match(/^#([0-9a-f]{6})$/)
  if (hex) { const n = parseInt(hex[1]!, 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 255] }
  return parseColorAlpha(out, true)
}

// SVG attribute colors are read without getComputedStyle: hex, the common case in exported SVGs, here, and color
// functions in css.ts, which owns CSS Color 4
function parseSvgColor<C>(v: string | null | undefined, currentColor: C): ColorAlpha | C | null {
  if (!v) return null
  const s = v.trim().toLowerCase()
  if (s === 'none') return null
  if (s === 'currentcolor') return currentColor
  const hex6 = s.match(/^#([0-9a-f]{6})$/)
  if (hex6) { const n = parseInt(hex6[1]!, 16); return [(n>>16)&255, (n>>8)&255, n&255, 255] }
  const hex3 = s.match(/^#([0-9a-f]{3})$/)
  if (hex3) { const [r = '0', g = '0', b = '0'] = hex3[1]!; return [parseInt(r+r,16), parseInt(g+g,16), parseInt(b+b,16), 255] }
  return parseColorAlpha(s, true) ?? browserColor(s)
}

// The color property: currentColor, or one that isn't a color, inherits
const colorValue = (v: string | null, inherited: ColorAlpha): ColorAlpha => parseSvgColor(v, inherited) ?? inherited

// A fill or stroke: none, a color, currentColor or a gradient's id, the last two inheriting as themselves for each
// shape to resolve against its own color or box
type Paint = ColorAlpha | null | 'currentColor' | { ref: string }
function readPaint(v: string | null, inherited: Paint): Paint {
  if (v === null) return inherited
  const url = cssUrl(v)
  if (url?.startsWith('#')) return { ref: url.slice(1) }
  return v.trim().toLowerCase() === 'none' ? null : parseSvgColor(v, 'currentColor' as const) ?? inherited
}

function parsePercentOrNum(v: string | null | undefined, fallback: number): number {
  if (!v) return fallback
  const s = v.trim()
  const n = parseFloat(s) / (s.endsWith('%') ? 100 : 1)
  return Number.isNaN(n) ? fallback : n
}

// Elements paths can't draw faithfully: one anywhere sends the whole SVG to the raster path, never a part of it
const BAIL_TAGS = ['filter', 'mask', 'pattern', 'clipPath', 'foreignObject', 'text', 'style', 'image', 'tspan', 'textPath', 'marker', 'switch']

// A gradient's stops are its <stop> children: one further down belongs to a gradient nested in it
const ownStops = (el: Element): Element[] => Array.from(el.children).filter(c => c.tagName === 'stop')

// A gradient the vector path can paint: its own stops and attributes (nothing through href), in
// objectBoundingBox units, padded past its ends
function isPlainGradient(el: Element | null): boolean {
  if (!el || (el.tagName !== 'linearGradient' && el.tagName !== 'radialGradient')) return false
  if (el.hasAttribute('href') || el.hasAttributeNS(XLINK_NS, 'href')) return false
  const spread = el.getAttribute('spreadMethod')
  return ownStops(el).length >= 2 && el.getAttribute('gradientUnits') !== 'userSpaceOnUse' && spread !== 'reflect' && spread !== 'repeat'
}

// A presentation property: its style attribute declaration as the browser's CSS parser reads it (the last,
// !important first, an invalid one dropped), else the attribute
function paintProp(el: Element, name: string): string | null {
  return varFree(styleProp(el, name) || el.getAttribute(name))
}

// A style attribute declaration, all a property with no presentation attribute has
function styleProp(el: Element, name: string): string {
  return varFree((el as SVGElement).style?.getPropertyValue(name) ?? '')
}

// a var() resolves against custom properties, which the walk doesn't carry: Chrome draws it, on the raster path
function varFree<T extends string | null>(v: T): T {
  if (v?.includes('var(')) throw new Unconvertible()
  return v
}

// The id a fill or stroke paints with, from url(#id) in either form
function paintRef(el: Element, prop: string): string | null {
  const url = cssUrl(paintProp(el, prop) ?? '')
  return url?.startsWith('#') ? url.slice(1) : null
}

function hasBailFeature(doc: Document): boolean {
  for (const tag of BAIL_TAGS) if (doc.getElementsByTagName(tag).length) return true
  // a nested <svg> opens its own viewport, which the walk doesn't model
  if (doc.getElementsByTagName('svg').length > 1) return true
  const fills = new Set<string>()
  for (const el of Array.from(doc.getElementsByTagName('*'))) {
    // a reference, a filter function or a basic shape alike, and a CSS transform with its origin and box: the
    // raster path draws them as Chrome does
    if ((el as SVGElement).style?.getPropertyValue('transform')) return true
    for (const prop of ['filter', 'mask', 'clip-path']) {
      const v = paintProp(el, prop)?.trim()
      if (v && v !== 'none') return true
    }
    // any paint server other than a plain gradient fill (gradient strokes, missing or
    // href-chained gradients) is painted by the raster path instead
    for (const prop of ['fill', 'stroke']) {
      if (!cssUrls(paintProp(el, prop) ?? '').length) continue
      const ref = paintRef(el, prop)
      if (prop === 'stroke' || !ref) return true
      fills.add(ref)
    }
  }
  // each gradient once, however many shapes fill with it
  for (const ref of fills) if (!isPlainGradient(doc.getElementById(ref))) return true
  return false
}

interface GradientDef {
  isRadial: boolean
  cx: number; cy: number; r: number
  // the focal point, the 0-radius inner circle; fx and fy each default to cx and cy
  fx: number; fy: number
  x1: number; y1: number; x2: number; y2: number
  stops: GradientStop[]
  // in the bbox-fractional space the coordinates are given in, before the box and the element's transform place
  // them; same transform-list syntax as the `transform` attribute
  gradientTransform: Affine
}

function parseGradientDefs(doc: Document, rootColor: ColorAlpha): Map<string, GradientDef> {
  const defs = new Map<string, GradientDef>()
  // a stop's currentColor is its color where it stands, whatever shape uses the gradient
  const colors = new Map<Element, ColorAlpha>()
  const colorAt = (el: Element | null): ColorAlpha => {
    if (!el) return rootColor
    let c = colors.get(el)
    if (!c) colors.set(el, c = colorValue(paintProp(el, 'color'), colorAt(el.parentElement)))
    return c
  }
  for (const el of Array.from(doc.querySelectorAll('linearGradient, radialGradient'))) {
    const id = el.getAttribute('id')
    // an id names the first element that has it, as url(#id) resolves
    if (!id || doc.getElementById(id) !== el) continue
    const stops: GradientStop[] = []
    let lastOffset = 0
    for (const stopEl of ownStops(el)) {
      const offset = parsePercentOrNum(stopEl.getAttribute('offset'), 0)
      const color = parseSvgColor(paintProp(stopEl, 'stop-color') ?? 'black', colorAt(stopEl)) ?? [0,0,0,255]
      const opacity = parsePercentOrNum(paintProp(stopEl, 'stop-opacity'), 1)
      // stop-opacity scales the color's own alpha ("transparent" is black at 0, not opaque)
      const alpha = Math.round(clamp01(opacity) * color[3])
      // an offset below the previous stop's takes the previous one (SVG 1.1 13.2.4)
      lastOffset = Math.max(lastOffset, clamp01(offset))
      stops.push({ position: lastOffset, color: [color[0], color[1], color[2], alpha] })
    }
    if (stops.length < 2) continue
    const cx = parsePercentOrNum(el.getAttribute('cx'), 0.5)
    const cy = parsePercentOrNum(el.getAttribute('cy'), 0.5)
    defs.set(id, {
      isRadial: el.localName === 'radialGradient',
      cx, cy,
      r:  parsePercentOrNum(el.getAttribute('r'),  0.5),
      fx: el.hasAttribute('fx') ? parsePercentOrNum(el.getAttribute('fx'), cx) : cx,
      fy: el.hasAttribute('fy') ? parsePercentOrNum(el.getAttribute('fy'), cy) : cy,
      x1: parsePercentOrNum(el.getAttribute('x1'), 0), y1: parsePercentOrNum(el.getAttribute('y1'), 0),
      x2: parsePercentOrNum(el.getAttribute('x2'), 1), y2: parsePercentOrNum(el.getAttribute('y2'), 0),
      stops,
      gradientTransform: el.hasAttribute('gradientTransform')
        ? parseSvgTransformAttr(el.getAttribute('gradientTransform')!)
        : IDENTITY,
    })
  }
  return defs
}

type Box = { x: number; y: number; w: number; h: number }

// The offset along x1,y1 -> x2,y2 is affine in the page point, so the angle model carries it exactly:
// the angle is its direction, and the stops move onto the corner-to-corner run across `box`
function linearGradient(g: GradientDef, toPage: Affine, box: Box): Gradient | null {
  const inv = invertAffine(toPage)
  if (!inv) return null
  const dx = g.x2 - g.x1, dy = g.y2 - g.y1, len2 = dx * dx + dy * dy
  if (!len2) {
    // equal ends paint the last stop's color (SVG 1.1 13.2.2)
    const color = g.stops[g.stops.length - 1]!.color
    return { type: 'linear', angle: 0, straightAlpha: true, stops: [{ position: 0, color }, { position: 1, color }] }
  }
  const [a, b, c, d, e, f] = inv
  const tx = (a * dx + b * dy) / len2, ty = (c * dx + d * dy) / len2
  const cx = box.x + box.w / 2, cy = box.y + box.h / 2
  const tc = ((a * cx + c * cy + e - g.x1) * dx + (b * cx + d * cy + f - g.y1) * dy) / len2
  const half = (box.w * Math.abs(tx) + box.h * Math.abs(ty)) / 2
  if (!half) return null
  // rounded so float noise can't leave a stop a hair outside the run
  const stops = g.stops.map(st => ({ position: Math.round((st.position - tc + half) / (2 * half) * 1e9) / 1e9, color: st.color }))
  // CSS angles turn clockwise from up, in y-down space; stops past the run are cut where it ends, downstream
  return { type: 'linear', angle: Math.atan2(tx, -ty) * 180 / Math.PI, straightAlpha: true, stops }
}

// The circle lands on the page as an ellipse, which `box`'s fractions carry while its axes stay square to the page;
// one turned against them Chrome draws itself, on the raster path
function radialGradient(g: GradientDef, toPage: Affine, box: Box): Gradient | null {
  const [a, b, c, d] = toPage
  if (Math.abs(a * b + c * d) > 1e-9 * (a * a + b * b + c * c + d * d)) throw new Unconvertible()
  if (!box.w || !box.h) return null
  const [cx, cy] = applyAffine(toPage, g.cx, g.cy), [fx, fy] = applyAffine(toPage, g.fx, g.fy)
  return {
    type: 'radial', straightAlpha: true, stops: g.stops.map(s => ({ position: s.position, color: s.color })),
    cx: (cx - box.x) / box.w, cy: (cy - box.y) / box.h, fx: (fx - box.x) / box.w, fy: (fy - box.y) / box.h,
    rx: g.r * Math.hypot(a, c) / box.w, ry: g.r * Math.hypot(b, d) / box.h,
  }
}

interface Style {
  fill: Paint; stroke: Paint; color: ColorAlpha; strokeWidth: number
  fillOpacity: number; strokeOpacity: number
  // null: solid, the SVG default
  dash: number[] | null
  dashOffset: number
  // PDF's J and j number caps and joins in the order of SVG's keywords
  lineCap: number
  lineJoin: number
  miterLimit: number
  evenOdd: boolean
  // inherited, so a hidden group's children draw only where they say visible
  visible: boolean
  // a group's mix-blend-mode reaches each of its shapes, as walk.ts's blend stack does the page's
  blend: string | undefined
  // paint-order puts the stroke under the fill
  strokeFirst: boolean
}

const CAP_MAP:  Record<string, number> = { butt: 0, round: 1, square: 2 }
const JOIN_MAP: Record<string, number> = { miter: 0, round: 1, bevel: 2 }

function readStyle(el: Element, inherited: Style, ctx: Walk): Style {
  const fillRaw   = paintProp(el, 'fill')
  const strokeRaw = paintProp(el, 'stroke')
  const swRaw     = paintProp(el, 'stroke-width')
  const foRaw     = paintProp(el, 'fill-opacity')
  const soRaw     = paintProp(el, 'stroke-opacity')
  const dashRaw   = paintProp(el, 'stroke-dasharray')
  const offRaw    = paintProp(el, 'stroke-dashoffset')
  const capRaw    = paintProp(el, 'stroke-linecap')
  const joinRaw   = paintProp(el, 'stroke-linejoin')
  const limitRaw  = paintProp(el, 'stroke-miterlimit')?.trim().match(LENGTH)
  const ruleRaw   = paintProp(el, 'fill-rule')
  const visRaw    = paintProp(el, 'visibility')?.trim()
  const orderRaw  = paintProp(el, 'paint-order')?.trim()
  const blend     = ownBlend(el)
  // stroke lengths take units, a % of the viewport's normalized diagonal
  const diag = Math.hypot(ctx.viewport.w, ctx.viewport.h) / Math.SQRT2
  const sw = lengthValue(swRaw, diag)
  // a number of stroke widths, at least 1
  const limit = limitRaw && !limitRaw[2] ? Number(limitRaw[1]) : 0
  let dash = inherited.dash
  if (dashRaw !== null) {
    const list = dashRaw.trim()
    if (list === 'none') dash = null
    else {
      // a list holding anything else (a word, a second comma, var()) Chrome reads for itself, on the raster path
      const nums: number[] = []
      for (LIST_LENGTH.lastIndex = 0; LIST_LENGTH.lastIndex < list.length;) {
        const m = LIST_LENGTH.exec(list)
        if (!m) throw new Unconvertible()
        nums.push(userUnits(m[1]!, m[2] ?? '', diag))
      }
      // SVG 2: a negative length makes the list invalid, so the inherited one stays (an empty one too); a zero sum is
      // none
      if (nums.length && !nums.some(n => n < 0)) dash = nums.some(n => n > 0) ? nums : null
    }
  }
  return {
    fill:   readPaint(fillRaw, inherited.fill),
    stroke: readPaint(strokeRaw, inherited.stroke),
    color:  colorValue(paintProp(el, 'color'), inherited.color),
    // one that isn't a length (thin, typos) or is negative keeps the inherited width
    strokeWidth:   sw !== null && sw >= 0 ? sw : inherited.strokeWidth,
    fillOpacity:   clamp01(parsePercentOrNum(foRaw, inherited.fillOpacity)),
    strokeOpacity: clamp01(parsePercentOrNum(soRaw, inherited.strokeOpacity)),
    dash,
    dashOffset: lengthValue(offRaw, diag) ?? inherited.dashOffset,
    lineCap:  own(CAP_MAP, capRaw ?? '')   ?? inherited.lineCap,
    lineJoin: own(JOIN_MAP, joinRaw ?? '') ?? inherited.lineJoin,
    miterLimit: limit >= 1 ? limit : inherited.miterLimit,
    evenOdd:  ruleRaw === 'evenodd' ? true : ruleRaw === 'nonzero' ? false : inherited.evenOdd,
    // collapse hides in SVG as hidden does
    visible:  visRaw === 'visible' ? true : visRaw === 'hidden' || visRaw === 'collapse' ? false : inherited.visible,
    blend:    blend ?? inherited.blend,
    strokeFirst: orderRaw ? strokeBeforeFill(orderRaw) : inherited.strokeFirst,
  }
}

// mix-blend-mode and isolation are no presentation attributes, so only the style attribute sets them
const ownBlend = (el: Element) => cssBlendToPdf(styleProp(el, 'mix-blend-mode').trim())

// Whether a shape under el, or under what a <use> under it draws, blends: once per element
function blendsBelow(el: Element, ctx: Walk): boolean {
  let v = ctx.blends.get(el)
  if (v !== undefined) return v
  // a <use> cycle reads as no blend
  ctx.blends.set(el, false)
  const target = el.tagName === 'use' ? useTarget(el) : null
  v = [...Array.from(el.children), ...(target ? [target] : [])].some(c => !!ownBlend(c) || blendsBelow(c, ctx))
  ctx.blends.set(el, v)
  return v
}

// thrown mid-walk when the document can't be converted after all; svgToVectorShapes returns null
class Unconvertible extends Error {}

const PX_PER_UNIT: Record<string, number> = { '': 1, px: 1, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, q: 96 / 101.6, pt: 4 / 3, pc: 16 }

const LENGTH = /^([+-]?(?:\d*\.)?\d+(?:e[+-]?\d+)?)([a-z]*|%)$/i
// one length of a list and what parts it from the next: spaces, and a comma unless the list ends there (a sign or a
// second dot also starts the next, as browsers read it)
const LIST_LENGTH = /\s*([+-]?(?:\d*\.)?\d+(?:e[+-]?\d+)?)(%|[a-z]+(?![\w-]))?\s*(?:,(?!\s*$)\s*)?/iy

// A number with its unit in user units: a % of `ref`, and em, vw and the like go raster
function userUnits(n: string, unit: string, ref: number): number {
  if (unit === '%') return Number(n) / 100 * ref
  const px = own(PX_PER_UNIT, unit.toLowerCase())
  if (px === undefined) throw new Unconvertible()
  return Number(n) * px
}

// A length in user units, or null when absent or not a length (auto, typos), which takes the
// default as in the browser
function lengthValue(v: string | null | undefined, ref: number): number | null {
  const m = v?.trim().match(LENGTH)
  // calc() and the like Chrome reads for itself, on the raster path
  if (!m && v?.includes('(')) throw new Unconvertible()
  return m ? userUnits(m[1]!, m[2]!, ref) : null
}

// a geometry property (SVG 2), from the style attribute as from the attribute
function lengthAttr(el: Element, name: string, ref: number): number | null {
  return lengthValue(paintProp(el, name), ref)
}

// An SVG root's own width and height in px, read as the vector walk reads them (null when absent, a % or a font or
// viewport unit, which give an image no size of its own), and its viewBox's numbers
export function svgRootSize(root: Element): { w: number | null; h: number | null; viewBox: number[] } {
  const side = (name: string) => {
    try {
      const v = lengthAttr(root, name, NaN)
      return v !== null && v > 0 ? v : null
    } catch { return null }
  }
  return { w: side('width'), h: side('height'), viewBox: svgNumbers(root.getAttribute('viewBox') ?? '') }
}

function rectPathD(x: number, y: number, w: number, h: number, rx: number, ry: number): string {
  if (rx <= 0 || ry <= 0) return `M ${x} ${y} H ${x+w} V ${y+h} H ${x} Z`
  rx = Math.min(rx, w / 2); ry = Math.min(ry, h / 2)
  return `M ${x+rx} ${y} H ${x+w-rx} A ${rx} ${ry} 0 0 1 ${x+w} ${y+ry} V ${y+h-ry} A ${rx} ${ry} 0 0 1 ${x+w-rx} ${y+h} H ${x+rx} A ${rx} ${ry} 0 0 1 ${x} ${y+h-ry} V ${y+ry} A ${rx} ${ry} 0 0 1 ${x+rx} ${y} Z`
}

// Clockwise from 3 o'clock, as SVG draws a circle or ellipse: where a dash pattern starts and the way it runs
function ellipsePathD(cx: number, cy: number, rx: number, ry: number): string {
  const arc = (x: number, y: number) => `A ${rx} ${ry} 0 0 1 ${x} ${y}`
  return `M ${cx+rx} ${cy} ${arc(cx, cy+ry)} ${arc(cx-rx, cy)} ${arc(cx, cy-ry)} ${arc(cx+rx, cy)} Z`
}

// Each child wound one way so nonzero fills their union; null for a text child, which the walk can't outline.
// shortcut: an evenodd child among others fills as nonzero, upgrade when one matters
export function clipPathOps(cp: Element, m: Affine): { ops: PathSeg[]; evenOdd: boolean } | null {
  const svg = (cp as SVGElement).ownerSVGElement, vb = svgNumbers(svg?.getAttribute('viewBox') ?? '')
  const rect = svg?.getBoundingClientRect()
  const vp = vb.length === 4 ? { w: vb[2]!, h: vb[3]! } : { w: rect?.width ?? 0, h: rect?.height ?? 0 }
  const ops: PathSeg[] = [], rules: string[] = []
  const add = (el: Element, at: Affine, depth: number): boolean => {
    const s = getComputedStyle(el)
    if (s.display === 'none' || s.visibility !== 'visible') return true
    const t = composeAffine(at, parseSvgTransformAttr(el.getAttribute('transform') ?? ''))
    if (el.localName === 'text') return false
    if (el.localName === 'use') {
      const ref = el.ownerDocument.getElementById((el.getAttribute('href') ?? el.getAttribute('xlink:href') ?? '').replace(/^#/, ''))
      const moved = composeAffine(t, [1, 0, 0, 1, lengthAttr(el, 'x', vp.w) ?? 0, lengthAttr(el, 'y', vp.h) ?? 0])
      return !ref || depth > 8 || add(ref, moved, depth + 1)
    }
    const raw = shapeToOps(el, vp)
    if (!raw?.length) return true
    const drawn = transformOps(raw, t)
    ops.push(...signedArea(drawn) < 0 ? reverseOps(drawn) : drawn)
    rules.push(s.clipRule)
    return true
  }
  const own = composeAffine(m, parseSvgTransformAttr(cp.getAttribute('transform') ?? ''))
  for (const child of Array.from(cp.children)) if (!add(child, own, 0)) return null
  return { ops, evenOdd: rules.length === 1 && rules[0] === 'evenodd' }
}

// Twice the area a path's points enclose, its control points among them: the sign is the way it winds
function signedArea(ops: PathSeg[]): number {
  let area = 0, start: number[] = [0, 0], last: number[] = [0, 0]
  for (const s of ops) {
    const pts = s.op === 'h' ? [start] : Array.from({ length: s.args.length / 2 }, (_, i) => s.args.slice(2 * i, 2 * i + 2))
    if (s.op === 'm') { area += last[0]! * start[1]! - start[0]! * last[1]!; start = last = pts[0]!; continue }
    for (const p of pts) { area += last[0]! * p[1]! - p[0]! * last[1]!; last = p }
  }
  return area + last[0]! * start[1]! - start[0]! * last[1]!
}

function reverseOps(ops: PathSeg[]): PathSeg[] {
  const out: PathSeg[] = []
  for (let i = 0; i < ops.length;) {
    let j = i + 1
    while (j < ops.length && ops[j]!.op !== 'm') j++
    const body = ops.slice(i + 1, j).filter(s => s.op !== 'h'), ends = [ops[i]!.args, ...body.map(s => s.args.slice(-2))]
    out.push({ op: 'm', args: ends.at(-1)! })
    for (let k = body.length - 1; k >= 0; k--) {
      const s = body[k]!
      out.push(s.op === 'c' ? { op: 'c', args: [s.args[2]!, s.args[3]!, s.args[0]!, s.args[1]!, ...ends[k]!] } : { op: 'l', args: ends[k]! })
    }
    if (ops.slice(i + 1, j).some(s => s.op === 'h')) out.push({ op: 'h', args: [] })
    i = j
  }
  return out
}

// vp: the viewport in user units, which a % resolves against (its diagonal / sqrt 2 for r)
function shapeToOps(el: Element, vp: { w: number; h: number }): PathSeg[] | null {
  const tag = el.tagName
  const xLen = (name: string) => lengthAttr(el, name, vp.w) ?? 0
  const yLen = (name: string) => lengthAttr(el, name, vp.h) ?? 0
  if (tag === 'path') {
    // only the CSS property takes path(): the attribute is path data alone
    const css = styleProp(el, 'd')
    const d = css ? pathData(css) : el.getAttribute('d')
    return d && d !== 'none' ? parseSvgPath(d) : null
  }
  if (tag === 'rect') {
    const w = xLen('width'), h = yLen('height')
    if (w <= 0 || h <= 0) return null
    // an absent or auto radius takes the other one's
    const rxv = lengthAttr(el, 'rx', vp.w), ryv = lengthAttr(el, 'ry', vp.h)
    return parseSvgPath(rectPathD(xLen('x'), yLen('y'), w, h, rxv ?? ryv ?? 0, ryv ?? rxv ?? 0))
  }
  if (tag === 'circle') {
    const r = lengthAttr(el, 'r', Math.hypot(vp.w, vp.h) / Math.SQRT2) ?? 0
    if (r <= 0) return null
    return parseSvgPath(ellipsePathD(xLen('cx'), yLen('cy'), r, r))
  }
  if (tag === 'ellipse') {
    const rx = xLen('rx'), ry = yLen('ry')
    if (rx <= 0 || ry <= 0) return null
    return parseSvgPath(ellipsePathD(xLen('cx'), yLen('cy'), rx, ry))
  }
  if (tag === 'line') {
    return [{ op: 'm', args: [xLen('x1'), yLen('y1')] }, { op: 'l', args: [xLen('x2'), yLen('y2')] }]
  }
  if (tag === 'polyline' || tag === 'polygon') {
    const pts = svgNumbers(el.getAttribute('points') ?? '')
    if (pts.length < 4) return null
    const ops: PathSeg[] = [{ op: 'm', args: [pts[0]!, pts[1]!] }]
    for (let i = 2; i + 1 < pts.length; i += 2) ops.push({ op: 'l', args: [pts[i]!, pts[i+1]!] })
    if (tag === 'polygon') ops.push({ op: 'h', args: [] })
    return ops
  }
  return null
}

// A viewBox [x, y, w, h] mapped into a w x h viewport at the origin. preserveAspectRatio defaults
// to xMidYMid meet and only none stretches; slice is drawn as meet, as the vector path can't crop
function viewBoxMatrix(vb: number[], par: string | null, w: number, h: number): Affine {
  const align = (par ?? '').trim().split(/\s+/).find(t => t && t !== 'defer') ?? 'xMidYMid'
  let sx = w / vb[2]!, sy = h / vb[3]!, tx = 0, ty = 0
  if (align !== 'none') {
    sx = sy = Math.min(sx, sy)
    const ex = w - vb[2]! * sx, ey = h - vb[3]! * sy
    tx = align.startsWith('xMid') ? ex / 2 : align.startsWith('xMax') ? ex : 0
    ty = align.endsWith('YMid') ? ey / 2 : align.endsWith('YMax') ? ey : 0
  }
  return [sx, 0, 0, sy, tx - vb[0]! * sx, ty - vb[1]! * sy]
}

const MAX_USE_DEPTH = 12
const XLINK_NS = 'http://www.w3.org/1999/xlink'

// <use> walks its target again per instance, so nested uses multiply the work: past this many visits, path
// segments, gradient stops and 64-character runs of attribute text, the document goes to the raster path
const MAX_WORK = 500_000

interface Walk {
  gradientDefs: Map<string, GradientDef>
  out:          VectorItem[]
  // the root's viewport in user units, which % lengths and unsized symbols resolve against
  viewport:     { w: number; h: number }
  work:         number
  blends:       Map<Element, boolean>
  // the ids of the elements the walk is inside, through <use>s too
  ids:          Set<string>
}

function inside(el: Element, ctx: Walk, draw: () => void): void {
  const id = el.id
  if (!id || ctx.ids.has(id)) return draw()
  ctx.ids.add(id)
  draw()
  ctx.ids.delete(id)
}

function useTarget(el: Element): Element | null {
  const href = el.getAttributeNS(XLINK_NS, 'href') || el.getAttribute('href') || el.getAttribute('xlink:href')
  return href?.startsWith('#') ? el.ownerDocument.getElementById(href.slice(1)) : null
}

function spend(ctx: Walk, n: number): void {
  if ((ctx.work += n) > MAX_WORK) throw new Unconvertible()
}

// every visit parses the element's attributes again
function spendOn(ctx: Walk, el: Element): void {
  let chars = 0
  for (const a of Array.from(el.attributes)) chars += a.name.length + a.value.length
  spend(ctx, 1 + (chars >> 6))
}

function walk(el: Element, matrix: Affine, inherited: Style, ctx: Walk, useDepth = 0, groupOpacity = 1): void {
  spendOn(ctx, el)
  const tag = el.tagName
  if (tag === 'defs') return // definitions only, never painted directly
  if (paintProp(el, 'display') === 'none') return

  const local = el.getAttribute('transform')
  const m = local ? composeAffine(matrix, parseSvgTransformAttr(local)) : matrix
  const style = readStyle(el, inherited, ctx)
  // a group's opacity reaches its children as a multiplier: exact for non-overlapping
  // children, the same approximation the HTML opacity stack makes
  const ownOpacity = clamp01(parsePercentOrNum(paintProp(el, 'opacity'), 1)), elOpacity = ownOpacity * groupOpacity
  // what blends under an element that isolates it (a blend of its own, isolation, opacity) mixes only with what the
  // element draws: one group, its opacity and blend on the group
  const isolates = !!ownBlend(el) || styleProp(el, 'isolation').trim() === 'isolate' || ownOpacity < 1
  const drawGroup = (draw: (style: Style, opacity: number) => void): void => {
    if (!isolates || !blendsBelow(el, ctx)) return draw(style, elOpacity)
    const out = ctx.out
    ctx.out = []
    draw({ ...style, blend: undefined }, 1)
    out.push({ group: ctx.out, opacity: elOpacity, blend: style.blend })
    ctx.out = out
  }

  if (tag === 'g' || tag === 'svg' || tag === 'a') {
    drawGroup((s, o) => inside(el, ctx, () => { for (const child of Array.from(el.children)) walk(child, m, s, ctx, useDepth, o) }))
    return
  }

  if (tag === 'use') {
    // a copy of its target, offset by an implicit translate(x, y) inside its own transform; a <use> of itself or of
    // an element it is drawn inside is a cycle, which Chrome draws nothing for. Nested deeper, the raster path draws it
    if (useDepth >= MAX_USE_DEPTH) throw new Unconvertible()
    const target = useTarget(el)
    if (!target || target === el || ctx.ids.has(target.id)) return
    const x = lengthAttr(el, 'x', ctx.viewport.w) ?? 0
    const y = lengthAttr(el, 'y', ctx.viewport.h) ?? 0
    const um = (x || y) ? composeAffine(m, [1, 0, 0, 1, x, y]) : m
    if (target.tagName !== 'symbol') {
      drawGroup((s, o) => inside(el, ctx, () => walk(target, um, s, ctx, useDepth + 1, o)))
      return
    }
    // a symbol only renders through a <use>, in a box sized by the use's width and height, else
    // the symbol's own, else the whole viewport (SVG 2); its viewBox maps into that box
    spendOn(ctx, target)
    const side = (name: string, full: number) => lengthAttr(el, name, full) ?? lengthAttr(target, name, full) ?? full
    const uw = side('width', ctx.viewport.w), uh = side('height', ctx.viewport.h)
    if (uw <= 0 || uh <= 0) return
    const vb = svgNumbers(target.getAttribute('viewBox') ?? '')
    let sm = um
    if (vb.length === 4 && vb.every(Number.isFinite) && vb[2]! > 0 && vb[3]! > 0) {
      sm = composeAffine(um, viewBoxMatrix(vb, target.getAttribute('preserveAspectRatio'), uw, uh))
    }
    drawGroup((s, o) => inside(el, ctx, () => inside(target, ctx, () => {
      const symStyle = readStyle(target, s, ctx)
      for (const child of Array.from(target.children)) walk(child, sm, symStyle, ctx, useDepth + 1, o)
    })))
    return
  }

  if (!style.visible) return
  const rawOps = shapeToOps(el, ctx.viewport)
  if (!rawOps || !rawOps.length) return
  spend(ctx, rawOps.length)
  const ops = transformOps(rawOps, m)

  const fillPaint = tag === 'line' ? null : style.fill
  // a gradient, the shape's own or inherited, paints over the shape's own box (a stroke's went raster: hasBailFeature)
  const g = fillPaint && fillPaint !== 'currentColor' && 'ref' in fillPaint ? ctx.gradientDefs.get(fillPaint.ref) : undefined
  const color = (p: Paint) => p === 'currentColor' ? style.color : p && 'ref' in p ? null : p
  const fill = color(fillPaint), stroke = color(style.stroke)
  const shape: VectorShape = {
    ops,
    evenOdd: style.evenOdd,
    opacity: elOpacity,
  }
  if (style.blend) shape.blend = style.blend

  if (g) {
    // each shape carries its own copy of the stops
    spend(ctx, g.stops.length)
    const bbox = opsBounds(ops)
    // gradient space -> bounding-box units -> the element's user space -> the page
    const lb = opsBounds(rawOps)
    const toPage = composeAffine(m, composeAffine([lb.w, 0, 0, lb.h, lb.x, lb.y], g.gradientTransform))
    const gradient = g.isRadial ? radialGradient(g, toPage, bbox) : linearGradient(g, toPage, bbox)
    if (gradient) shape.gradient = gradient
    shape.gradientBox = bbox
  } else if (fill && fill[3] > 0) {
    shape.fill = [fill[0], fill[1], fill[2]]
  }

  // stroke-width is in user units, so it scales with the shape's transform: by its axis scale where both are equal and
  // square, else the stroke goes in user space under the transform (VectorPen)
  const sx = Math.hypot(m[0], m[1]), sy = Math.hypot(m[2], m[3]), scale = (sx + sy) / 2
  const uneven = Math.abs(sx - sy) > 1e-9 * scale || Math.abs(m[0] * m[2] + m[1] * m[3]) > 1e-9 * scale * scale
  // a non-scaling stroke's lengths are CSS px of the viewport, whatever the viewBox and transforms in between
  const pen = paintProp(el, 'vector-effect')?.trim() === 'non-scaling-stroke' ? 1 / PX_PER_PT : scale
  if (stroke && stroke[3] > 0 && style.strokeWidth * scale > 0) {
    shape.stroke = [stroke[0], stroke[1], stroke[2]]
    shape.strokeWidth = style.strokeWidth * pen
    // dash lengths are user units too, scaled as the width is
    if (style.dash) {
      // pathLength rescales every distance along the path: Chrome draws that one
      if (el.hasAttribute('pathLength')) throw new Unconvertible()
      shape.dashArray = style.dash.map(n => n * pen)
      if (style.dashOffset) shape.dashOffset = style.dashOffset * pen
    }
    // butt caps and miter joins are PDF's defaults too, so only others are written
    if (style.lineCap)  shape.lineCap  = style.lineCap
    if (style.lineJoin) shape.lineJoin = style.lineJoin
    else if (style.miterLimit !== 10) shape.miterLimit = style.miterLimit
  }

  if (!shape.fill && !shape.gradient && !shape.stroke) return

  // the fill's opacity (the stroke's when there is no fill), and the stroke's apart where it differs; an rgba() or
  // transparent paint color's own alpha multiplies in
  const strokeOpacity = shape.stroke ? style.strokeOpacity * stroke![3] / 255 : 1
  const propOpacity = shape.gradient ? style.fillOpacity
    : shape.fill ? style.fillOpacity * fill![3] / 255
    : strokeOpacity
  shape.opacity = elOpacity * propOpacity
  if (shape.stroke && strokeOpacity !== propOpacity) shape.strokeOpacity = elOpacity * strokeOpacity

  // the fill and the stroke apart where the stroke takes an elliptical pen, or paint-order puts it under the fill
  const penned = uneven && pen === scale, under = style.strokeFirst
  if (shape.stroke && (penned || (under && (shape.fill || shape.gradient)))) {
    const { stroke: s, strokeWidth, dashArray, dashOffset, lineCap, lineJoin, miterLimit, strokeOpacity: so, ...filled } = shape
    const k = penned ? 1 : pen
    const drawn: VectorShape = { ops: penned ? rawOps : ops, evenOdd: style.evenOdd, stroke: s!, strokeWidth: style.strokeWidth * k, opacity: elOpacity * strokeOpacity }
    if (style.dash) drawn.dashArray = style.dash.map(n => n * k)
    if (style.dash && style.dashOffset) drawn.dashOffset = style.dashOffset * k
    if (lineCap) drawn.lineCap = lineCap
    if (lineJoin) drawn.lineJoin = lineJoin
    if (miterLimit !== undefined) drawn.miterLimit = miterLimit
    if (style.blend) drawn.blend = style.blend
    const stroked: VectorItem = penned ? { pen: m, shape: drawn } : drawn, fills = filled.fill || filled.gradient ? [filled] : []
    ctx.out.push(...under ? [stroked, ...fills] : [...fills, stroked])
    return
  }
  ctx.out.push(shape)
}

// The SVG as path shapes and groups of them in page pt, y down; null when anything in it has no faithful vector form
// (hasBailFeature), and the caller rasterizes the whole document instead
export function svgToVectorShapes(
  svgStr: string, boxX: number, boxY: number, boxW: number, boxH: number,
  currentColor: ColorAlpha = [0, 0, 0, 255],
): VectorItem[] | null {
  if (boxW <= 0 || boxH <= 0) return null
  let doc: Document
  try {
    doc = new DOMParser().parseFromString(svgStr, 'image/svg+xml')
  } catch { return null }
  if (doc.getElementsByTagName('parsererror').length) return null
  const root = doc.documentElement
  if (root.tagName !== 'svg') return null

  try {
    if (hasBailFeature(doc)) return null
    const viewBoxAttr = root.getAttribute('viewBox')
    let vb = svgNumbers(viewBoxAttr ?? ''), par = root.getAttribute('preserveAspectRatio')
    if (!viewBoxAttr) {
      // a user unit is then a px of the root's own size (absolute units, % of the box, else the box),
      // and that picture is stretched to the box, as an image is
      const side = (name: string, box: number) => lengthAttr(root, name, box * PX_PER_PT) ?? box * PX_PER_PT
      vb = [0, 0, side('width', boxW), side('height', boxH)]
      par = 'none'
    }
    if (vb.length !== 4 || !vb.every(Number.isFinite) || vb[2]! <= 0 || vb[3]! <= 0) return null

    const base = composeAffine([1, 0, 0, 1, boxX, boxY], viewBoxMatrix(vb, par, boxW, boxH))

    const gradientDefs = parseGradientDefs(doc, currentColor)
    const defaultStyle: Style = { fill: [0,0,0,255], stroke: null, color: currentColor, strokeWidth: 1, fillOpacity: 1, strokeOpacity: 1, dash: null, dashOffset: 0, lineCap: 0, lineJoin: 0, miterLimit: 4, evenOdd: false, visible: true, blend: undefined, strokeFirst: false }
    const ctx: Walk = { gradientDefs, out: [], viewport: { w: vb[2]!, h: vb[3]! }, work: 0, blends: new Map(), ids: new Set() }
    // the root <svg> can carry fill, stroke and the rest as a document-wide default, which every child
    // inherits in place of SVG's initial values
    const rootStyle = readStyle(root, defaultStyle, ctx)
    // the root's own blend mixes the whole drawing into the page (walk.ts's stack), or for an image into nothing
    rootStyle.blend = undefined
    // and its opacity, as a group's
    const rootOpacity = clamp01(parsePercentOrNum(paintProp(root, 'opacity'), 1))
    inside(root, ctx, () => { for (const child of Array.from(root.children)) walk(child, base, rootStyle, ctx, 0, rootOpacity) })
    return ctx.out
  } catch (e) {
    if (e instanceof Unconvertible) return null
    throw e
  }
}
