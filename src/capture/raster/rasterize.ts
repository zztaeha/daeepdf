import type { Affine, BoxShadow, Color, ColorAlpha, DrawCommand, Gradient, GradientTile, ImageCommand, PathSeg, RawImageCommand, ResolvedRadius, TextCommand } from '../../shared/index.js'
import type { RawImage } from '../../images/decode.js'
import { IDENTITY, RASTER_SCALE, composeAffine, dashPattern, pivotAffine, growRadius, opsBounds, resolveRadius, roundedRectLength, roundedRectOps, transformBox, waveClip, wavePath } from '../../shared/index.js'
import { PX_PER_PT, domRectToPt, paginateSpan, stackOpacity, stackBlend, type WalkerCtx } from '../types.js'
import { type Box } from '../css/css.js'
import { canvasToPngBytes, fillGradient, rasterCanvas, type RasterBudget } from './canvaspaint.js'
import { subsetForText } from '../fonts.js'
import { canvasSource } from '../images.js'
import { commandLists } from '../../draw/index.js'
import { font_default, measure_string_width, shape_text } from '../../daegun/index.js'

// What a PDF can't draw (CSS filter, mask-image) is walked into a list of its own (walk.ts) and drawn here on a canvas
// as the PDF would draw it; annotations stay live above it (the walker moves them out), artifact marks paint nothing

type Source = HTMLImageElement | ImageBitmap
// decoded sources and loaded faces, once per export: the export's budget is the key
const decoded = new WeakMap<RasterBudget, Map<Uint8Array | RawImage, Map<string, Promise<Source | null>>>>()
const faces = new WeakMap<RasterBudget, Map<string, Promise<FontFace | null>>>()
let faceCount = 0

const rgba = (c: Color | ColorAlpha) => `rgba(${c[0]},${c[1]},${c[2]},${(c[3] ?? 255) / 255})`
// PDF blend names (Multiply, ColorDodge) as canvas composite operations
const composite = (blend: string | undefined): GlobalCompositeOperation =>
  !blend || blend === 'Normal' ? 'source-over' : blend.replace(/(?<=[a-z])(?=[A-Z])/g, '-').toLowerCase() as GlobalCompositeOperation

function toPath(ops: PathSeg[], p = new Path2D()): Path2D {
  for (const { op, args: a } of ops) {
    if (op === 'm') p.moveTo(a[0]!, a[1]!)
    else if (op === 'l') p.lineTo(a[0]!, a[1]!)
    else if (op === 'c') p.bezierCurveTo(a[0]!, a[1]!, a[2]!, a[3]!, a[4]!, a[5]!)
    else p.closePath()
  }
  return p
}

function boxPath(x: number, y: number, w: number, h: number, rr: ResolvedRadius, p = new Path2D()): Path2D {
  toPath(roundedRectOps(x, y, w, h, rr), p)
  p.closePath()
  return p
}

// Outer shadows paint outside the border box, inset ones inside, blurred as CSS blurs (a deviation of half the radius);
// the shape is drawn far off, past the clip, and its shadow offset back in device px, so only the shadow lands
function paintShadows(c: CanvasRenderingContext2D, shadows: BoxShadow[], x: number, y: number, w: number, h: number, rr: ResolvedRadius): void {
  const m = c.getTransform(), far = 1e5
  // the first shadow listed is on top, so the last is drawn first
  for (const sh of [...shadows].reverse()) {
    const ext = sh.spread ?? 0
    c.save()
    const box = boxPath(x, y, w, h, rr)
    if (sh.inset) c.clip(box)
    else { const out = new Path2D(); out.rect(x - far / 2, y - far / 2, w + far, h + far); boxPath(x, y, w, h, rr, out); c.clip(out, 'evenodd') }
    c.shadowColor = rgba(sh.color)
    c.shadowBlur = sh.blur * Math.sqrt(Math.abs(m.a * m.d - m.b * m.c))
    c.shadowOffsetX = m.a * (far + sh.x) + m.c * sh.y
    c.shadowOffsetY = m.b * (far + sh.x) + m.d * sh.y
    c.fillStyle = '#000'
    const shape = new Path2D()
    if (sh.inset) {
      // a frame around the box, its hole the box shrunk by the spread
      const M = w + h + Math.abs(sh.x) + Math.abs(sh.y) + 2 * sh.blur + Math.abs(ext)
      shape.rect(x - far - M, y - M, w + 2 * M, h + 2 * M)
      if (w - 2 * ext > 0 && h - 2 * ext > 0) boxPath(x - far + ext, y + ext, w - 2 * ext, h - 2 * ext, growRadius(rr, -ext), shape)
      c.fill(shape, 'evenodd')
    } else if (w + 2 * ext > 0 && h + 2 * ext > 0) {
      c.fill(boxPath(x - far - ext, y - ext, w + 2 * ext, h + 2 * ext, growRadius(rr, ext), shape))
    }
    c.restore()
  }
}

// A tiled gradient as a canvas pattern: one cell at the canvas' scale, within the raster budget (else null, for an
// untiled fill), its period mapped back to the step exactly
function tilePattern(c: CanvasRenderingContext2D, g: Gradient, t: GradientTile, budget: RasterBudget): CanvasPattern | null {
  const m = c.getTransform(), k = Math.max(1, Math.hypot(m.a, m.b), Math.hypot(m.c, m.d))
  const cell = rasterCanvas(budget, t.stepX, t.stepY, k, c.canvas.ownerDocument)?.canvas
  if (!cell) return null
  const cc = cell.getContext('2d')!
  cc.scale(cell.width / t.stepX, cell.height / t.stepY)
  fillGradient(cc, g, t.w, t.h)
  const pattern = c.createPattern(cell, 'repeat')
  pattern?.setTransform(new DOMMatrix([t.stepX / cell.width, 0, 0, t.stepY / cell.height, t.x, t.y]))
  return pattern
}

function paintRect(c: CanvasRenderingContext2D, cmd: Extract<DrawCommand, { type: 'rect' }>, budget: RasterBudget): void {
  const { x, y, w, h } = cmd
  const rr = resolveRadius(cmd.radius)
  const outer = cmd.shadow?.filter(s => !s.inset) ?? [], inset = cmd.shadow?.filter(s => s.inset) ?? []
  if (outer.length) paintShadows(c, outer, x, y, w, h, rr)
  if (cmd.gradient) {
    c.save()
    c.clip(boxPath(x, y, w, h, rr))
    const pattern = cmd.tile && tilePattern(c, cmd.gradient, cmd.tile, budget)
    if (pattern) {
      c.fillStyle = pattern
      c.fillRect(x, y, w, h)
    } else {
      c.translate(x, y)
      fillGradient(c, cmd.gradient, w, h)
    }
    c.restore()
  } else if (cmd.fill) {
    c.fillStyle = rgba(cmd.fill)
    c.fill(boxPath(x, y, w, h, rr))
  }
  if (cmd.stroke) {
    const sw = cmd.strokeWidth ?? 0.5
    if (cmd.strokeStyle === 'dashed' || cmd.strokeStyle === 'dotted') {
      const iw = Math.max(0, w - sw), ih = Math.max(0, h - sw), inner = growRadius(rr, -sw / 2)
      const p = dashPattern(cmd.strokeStyle, sw, roundedRectLength(iw, ih, inner), true)
      c.strokeStyle = rgba(cmd.stroke)
      c.lineWidth = sw
      c.lineCap = p?.round ? 'round' : 'butt'
      c.setLineDash(p?.dash ?? [])
      c.stroke(boxPath(x + sw / 2, y + sw / 2, iw, ih, inner))
      c.setLineDash([])
      c.lineCap = 'butt'
    } else {
      const ring = boxPath(x, y, w, h, rr)
      if (w > 2 * sw && h > 2 * sw) boxPath(x + sw, y + sw, w - 2 * sw, h - 2 * sw, growRadius(rr, -sw), ring)
      c.fillStyle = rgba(cmd.stroke)
      c.fill(ring, 'evenodd')
    }
  }
  if (inset.length) paintShadows(c, inset, x, y, w, h, rr)
}

// The page a command is drawn on: its box in canvas px, and twice its sides in pt
interface View { box: Bounds; reach: number }

function paintLine(c: CanvasRenderingContext2D, cmd: Extract<DrawCommand, { type: 'line' }>, view: View): void {
  c.strokeStyle = rgba(cmd.color)
  c.lineWidth = cmd.width
  const p = new Path2D()
  const length = Math.hypot(cmd.x2 - cmd.x1, cmd.y2 - cmd.y1)
  const dash = (cmd.lineStyle === 'dashed' || cmd.lineStyle === 'dotted') && length > 0 ? dashPattern(cmd.lineStyle, cmd.width, length) : null
  if (dash) {
    const [ux, uy] = [(cmd.x2 - cmd.x1) / length * dash.inset, (cmd.y2 - cmd.y1) / length * dash.inset]
    p.moveTo(cmd.x1 + ux, cmd.y1 + uy)
    p.lineTo(cmd.x2 - ux, cmd.y2 - uy)
    c.setLineDash(dash.dash)
    c.lineCap = dash.round ? 'round' : 'butt'
    c.stroke(p)
    c.setLineDash([])
    c.lineCap = 'butt'
    return
  }
  if (cmd.lineStyle === 'wavy') {
    // the writer's wave, over the page as the line's own space sees it, cut square at its ends
    const m = c.getTransform().inverse(), ops = wavePath(cmd.x1, cmd.y1, cmd.x2, cmd.y2, cmd.width, transformBox([m.a, m.b, m.c, m.d, m.e, m.f], view.box), view.reach)
    if (!ops.length) return
    c.save()
    c.clip(toPath(waveClip(cmd.x1, cmd.y1, cmd.x2, cmd.y2, cmd.width)))
    c.stroke(toPath(ops))
    c.restore()
    return
  }
  p.moveTo(cmd.x1, cmd.y1)
  p.lineTo(cmd.x2, cmd.y2)
  c.stroke(p)
}

function paintPath(c: CanvasRenderingContext2D, cmd: Extract<DrawCommand, { type: 'path' }>): void {
  const p = toPath(cmd.ops), rule = cmd.evenOdd ? 'evenodd' : 'nonzero'
  if (cmd.gradient && cmd.gradientBox) {
    const b = cmd.gradientBox
    c.save()
    c.clip(p, rule)
    c.translate(b.x, b.y)
    fillGradient(c, cmd.gradient, b.w, b.h)
    c.restore()
  } else if (cmd.fill) {
    c.fillStyle = rgba(cmd.fill)
    c.fill(p, rule)
  }
  // a canvas ignores a line width of 0, keeping the last one, where a stroke 0 wide paints nothing
  if (cmd.stroke && cmd.strokeWidth !== 0) {
    if (cmd.strokeOpacity !== undefined) c.globalAlpha = cmd.strokeOpacity
    c.strokeStyle = rgba(cmd.stroke)
    c.lineWidth = cmd.strokeWidth ?? 1
    c.lineCap = (['butt', 'round', 'square'] as const)[cmd.lineCap ?? 0] ?? 'butt'
    c.lineJoin = (['miter', 'round', 'bevel'] as const)[cmd.lineJoin ?? 0] ?? 'miter'
    c.miterLimit = cmd.miterLimit ?? 10
    c.setLineDash(cmd.dashArray ?? [])
    c.lineDashOffset = cmd.dashOffset ?? 0
    c.stroke(p)
    c.setLineDash([])
  }
}

// A column's clusters, each with how far it steps down: its glyphs' shaped vertical advances plus the column's spacing
// after each, as text_vertical steps them (1em a character where the engine can't shape)
function columnSteps(cmd: TextCommand): { text: string; step: number }[] {
  const chars = [...cmd.text], ls = cmd.letterSpacing ?? 0
  const shaped = shape_text(cmd.text, cmd.font, cmd.style, cmd.weight, cmd.variations ?? '', true, cmd.features)
  const steps = new Map<number, number>()
  if (shaped?.glyphs.length) shaped.clusters.forEach((at, i) => steps.set(at, (steps.get(at) ?? 0) + shaped.advances[i]! * cmd.size / 1000 + ls))
  else chars.forEach((_, i) => steps.set(i, cmd.size + ls))
  const starts = [...steps.keys()].sort((a, b) => a - b)
  return starts.map((at, k) => ({ text: chars.slice(at, starts[k + 1] ?? chars.length).join(''), step: steps.get(at)! }))
}

function paintText(c: CanvasRenderingContext2D, cmd: TextCommand, face: FontFace | null | undefined): void {
  // the face's own style, italic or normal whatever the fontMap said; with no face (past the font cap), a fallback
  c.font = face ? `${face.style} ${cmd.weight} ${cmd.size}px "${face.family}"` : `${cmd.weight} ${cmd.size}px sans-serif`
  // a column's spacing is down it, not across
  c.letterSpacing = `${cmd.vertical ? 0 : cmd.letterSpacing ?? 0}px`
  c.wordSpacing = `${cmd.wordSpacing ?? 0}px`
  c.fillStyle = rgba(cmd.color)
  c.textBaseline = 'alphabetic'
  const rtl = cmd.direction === 'rtl'
  c.direction = rtl ? 'rtl' : 'ltr'
  c.textAlign = rtl ? 'right' : 'left'
  c.translate(rtl ? cmd.x + cmd.maxWidth : cmd.x, cmd.y)
  // a column's x is its middle, an upright glyph centered on it by its default instance's advance, as Chrome does
  const plain = cmd.vertical ? font_default(cmd.font, cmd.style, cmd.weight) : ''
  const lead = (text: string) => cmd.vertical ? -measure_string_width(text, cmd.font, cmd.style, cmd.weight, plain, cmd.size, cmd.features) / 2 : 0
  if (cmd.skew) c.transform(1, 0, -cmd.skew, 1, 0, 0)
  // upright down a column from its top (y), the first baseline an ascent down, as text_vertical sets it
  let y = cmd.vertical ? c.measureText(cmd.text).fontBoundingBoxAscent : 0
  const fillAlpha = c.globalAlpha
  // synthetic bold as an em/32 stroke, and text strokes at Skia's miter limit, as applyToPDF draws them
  const bold = cmd.bold ? cmd.size / 32 : 0
  const stroke = cmd.stroke && cmd.strokeWidth ? cmd.stroke : bold ? cmd.color : null
  c.miterLimit = 4
  // a forced direction as the browser takes one: the run between an override and its pop
  const runs = cmd.vertical ? columnSteps(cmd) : [{ text: cmd.bidi ? `${cmd.bidi === 'rtl' ? '\u202E' : '\u202D'}${cmd.text}\u202C` : cmd.text, step: 0 }]
  for (const { text, step } of runs) {
    if (stroke) {
      c.strokeStyle = rgba(stroke)
      c.lineWidth = (cmd.stroke ? cmd.strokeWidth ?? 0 : 0) + bold
      if (!cmd.strokeOnly) c.fillText(text, lead(text), y)
      c.globalAlpha = cmd.stroke ? cmd.strokeOpacity ?? fillAlpha : fillAlpha
      c.strokeText(text, lead(text), y)
      c.globalAlpha = fillAlpha
    } else c.fillText(text, lead(text), y)
    y += step
  }
}

function loadFace(ctx: WalkerCtx, key: string, cmd: TextCommand, text: string): Promise<FontFace | null> {
  let byKey = faces.get(ctx.raster)
  if (!byKey) faces.set(ctx.raster, byKey = new Map())
  const id = `${key}\n${[...new Set(text)].sort().join('')}`
  let face = byKey.get(id)
  if (!face) {
    face = (async () => {
      const subset = subsetForText(cmd.font, cmd.style, cmd.weight, cmd.variations ?? '', text, ctx.fontBytes, ctx.raster.report)
      if (!subset) return null
      try {
        // a canvas has no font-feature-settings: a run's features are its face's
        const featureSettings = cmd.features ?? 'normal'
        return await new FontFace(`daeepdf-raster-${faceCount++}`, subset.bytes as Uint8Array<ArrayBuffer>, { style: subset.style, weight: String(cmd.weight), featureSettings }).load()
      } catch { return null }
    })()
    byKey.set(id, face)
  }
  return face
}

// An image's pixels at the size it's drawn, `k` device px per pt, charged to the budget; null skips it. Each is
// decoded once at its own size, which every drawn size is resampled from.
function decode(budget: RasterBudget, cmd: ImageCommand | RawImageCommand, k: number): Promise<Source | null> {
  let byKey = decoded.get(budget)
  if (!byKey) decoded.set(budget, byKey = new Map())
  const dw = Math.max(1, Math.round(cmd.w * k)), dh = Math.max(1, Math.round(cmd.h * k))
  const owner = cmd.type === 'image' ? cmd.src : cmd.raw
  let sizes = byKey.get(owner)
  if (!sizes) byKey.set(owner, sizes = new Map())
  const at = (key: string, make: () => Promise<Source | null>) => {
    let src = sizes.get(key)
    if (!src) sizes.set(key, src = make().catch(() => null))
    return src
  }
  if (cmd.type === 'image' && cmd.format === 'svg') return at(`${dw}x${dh}`, () => decodeSvg(cmd.src))
  return at(`${dw}x${dh}`, async () => {
    // a JPEG or PNG decoded once per export with the masks and border images that draw it too
    const full = await (cmd.type === 'image' ? canvasSource({ kind: 'bytes', src: cmd.src, format: cmd.format }, budget) : at('full', () => rawBitmap(cmd.raw)))
    if (!full || !budget.take(dw * dh, true)) return null
    return createImageBitmap(full, { resizeWidth: dw, resizeHeight: dh, resizeQuality: 'high' })
  })
}

// an SVG draws as vectors at any size; one that taints (a foreignObject) would lose the whole raster
async function decodeSvg(src: Uint8Array): Promise<Source> {
  const img = new Image()
  img.src = URL.createObjectURL(new Blob([src as Uint8Array<ArrayBuffer>], { type: 'image/svg+xml' }))
  try {
    await img.decode()
    const probe = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d')!
    probe.drawImage(img, 0, 0, 1, 1)
    probe.getImageData(0, 0, 1, 1)
    return img
  } finally { URL.revokeObjectURL(img.src) }
}

// Raw pixels as a bitmap, charged when they were decoded
function rawBitmap({ width, height, data, smask, colorSpace }: RawImage): Promise<ImageBitmap> {
  const px = new ImageData(width, height)
  const gray = colorSpace === 'DeviceGray'
  for (let i = 0; i < width * height; i++) {
    px.data[i * 4]     = data[gray ? i : i * 3]!
    px.data[i * 4 + 1] = data[gray ? i : i * 3 + 1]!
    px.data[i * 4 + 2] = data[gray ? i : i * 3 + 2]!
    px.data[i * 4 + 3] = smask ? smask[i]! : 255
  }
  return createImageBitmap(px)
}

// Draws the commands in pt, through the canvas's current pt-to-px transform: each page's at its place in the
// document and cut to it, as the page cuts what overhangs it
async function replay(c: CanvasRenderingContext2D, commands: DrawCommand[], ctx: WalkerCtx): Promise<void> {
  const { raster: budget, pageW, pageH } = ctx
  const images = new Map<DrawCommand, Source | null>()
  const families = new Map<string, FontFace | null>()
  const text = new Map<string, { cmd: TextCommand; text: string }>()
  const keyOf = (t: TextCommand) => [t.font, t.style, t.weight, t.variations ?? '', t.features ?? ''].join('\n')
  const k = Math.hypot(c.getTransform().a, c.getTransform().b)
  for (const cmd of [...commandLists(commands)].flat()) {
    if (cmd.type === 'image' || cmd.type === 'raw-image') images.set(cmd, await decode(budget, cmd, k))
    else if (cmd.type === 'text') {
      const run = text.get(keyOf(cmd))
      if (run) run.text += cmd.text
      else text.set(keyOf(cmd), { cmd, text: cmd.text })
    }
  }
  for (const [key, { cmd, text: chars }] of text) families.set(key, await loadFace(ctx, key, cmd, chars))
  const fonts = c.canvas.ownerDocument.fonts, layers = { budget, free: [] as HTMLCanvasElement[] }
  for (const face of families.values()) if (face) fonts.add(face)
  try {
    const byPage = new Map<number, DrawCommand[]>()
    for (const cmd of commands) {
      const list = byPage.get(cmd.page)
      if (list) list.push(cmd)
      else byPage.set(cmd.page, [cmd])
    }
    for (const [page, cmds] of byPage) {
      c.save()
      c.beginPath()
      c.rect(-1e6, (page - 1) * pageH, 2e6, pageH)
      c.clip()
      c.translate(0, (page - 1) * pageH)
      const m = c.getTransform(), view = { box: [m.e, m.f, m.a * pageW + m.e, m.d * pageH + m.f] as Bounds, reach: 2 * (pageW + pageH) }
      for (const cmd of cmds) draw(c, cmd, images, families, keyOf, view, layers)
      c.restore()
    }
  } finally {
    for (const face of families.values()) if (face) fonts.delete(face)
  }
}

function draw(
  c: CanvasRenderingContext2D, cmd: DrawCommand, images: Map<DrawCommand, Source | null>, families: Map<string, FontFace | null>,
  keyOf: (t: TextCommand) => string, view: View, layers: { budget: RasterBudget; free: HTMLCanvasElement[] },
): void {
  if (cmd.type === 'form') {
    // a group draws on a layer of its own, composited as one with its opacity and blend, then cleared for the next;
    // the budget pays for a layer a nesting depth (past it, the group isn't drawn)
    const layer = cmd.group ? layers.free.pop() ?? rasterCanvas(layers.budget, c.canvas.width, c.canvas.height, 1, c.canvas.ownerDocument)?.canvas ?? null : undefined
    if (layer === null) return
    const g = layer?.getContext('2d') ?? c
    g.save()
    g.setTransform(c.getTransform())
    g.translate(0, cmd.dy)
    for (const inner of cmd.commands) draw(g, inner, images, families, keyOf, view, layers)
    g.restore()
    if (!layer) return
    c.save()
    c.setTransform(1, 0, 0, 1, 0, 0)
    c.globalAlpha = cmd.opacity ?? 1
    c.globalCompositeOperation = composite(cmd.blend)
    c.drawImage(layer, 0, 0)
    c.restore()
    g.clearRect(0, 0, layer.width, layer.height)
    layers.free.push(layer)
  } else if (cmd.type === 'clip-push') {
    c.save()
    if (cmd.path) c.clip(toPath(cmd.path), cmd.evenOdd ? 'evenodd' : 'nonzero')
    else if (cmd.w !== undefined && cmd.h !== undefined) c.clip(boxPath(cmd.x ?? 0, cmd.y ?? 0, cmd.w, cmd.h, resolveRadius(cmd.radius)))
  } else if (cmd.type === 'transform-push') {
    c.save()
    if (cmd.css && cmd.origin) c.transform(...pivotAffine(cmd.css, ...cmd.origin))
  } else if (cmd.type === 'clip-pop' || cmd.type === 'transform-pop') {
    c.restore()
  } else if (cmd.type === 'rect' || cmd.type === 'line' || cmd.type === 'path' || cmd.type === 'text' || cmd.type === 'image' || cmd.type === 'raw-image') {
    c.save()
    c.globalAlpha = cmd.opacity ?? 1
    c.globalCompositeOperation = composite(cmd.blend)
    if (cmd.type === 'rect') paintRect(c, cmd, layers.budget)
    else if (cmd.type === 'line') paintLine(c, cmd, view)
    else if (cmd.type === 'path') paintPath(c, cmd)
    else if (cmd.type === 'text') paintText(c, cmd, families.get(keyOf(cmd)))
    else {
      const src = images.get(cmd), m = c.getTransform()
      // an SVG lays out at the size it's drawn: at its CSS size, scaled to its box, a non-scaling stroke is in CSS px
      const css = cmd.type === 'image' && cmd.format === 'svg' ? [cmd.w * PX_PER_PT, cmd.h * PX_PER_PT] : null
      const put = (s: Source, x: number, y: number, w: number, h: number) => {
        if (!css) return c.drawImage(s, x, y, w, h)
        c.transform(w / css[0]!, 0, 0, h / css[1]!, x, y)
        c.drawImage(s, 0, 0, css[0]!, css[1]!)
      }
      if (!src || cmd.w < 0.01 || cmd.h < 0.01) { /* nothing to draw */ }
      else if (m.b || m.c) put(src, cmd.x, cmd.y, cmd.w, cmd.h)
      else {
        // on whole device pixels, so tiles meet without a seam; drawImage drops a negative size's flip, so a mirror
        // (a or d negative) stays in the transform
        const x0 = Math.round(m.a * cmd.x + m.e), y0 = Math.round(m.d * cmd.y + m.f)
        const x1 = Math.round(m.a * (cmd.x + cmd.w) + m.e), y1 = Math.round(m.d * (cmd.y + cmd.h) + m.f)
        const sx = Math.sign(m.a), sy = Math.sign(m.d)
        c.setTransform(sx, 0, 0, sy, 0, 0)
        put(src, sx * x0, sy * y0, sx * (x1 - x0), sy * (y1 - y0))
      }
    }
    c.restore()
  }
}

type Bounds = [number, number, number, number]
const meet = (a: Bounds, b: Bounds): Bounds => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])]
const join = (a: Bounds | null, b: Bounds): Bounds => a ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])] : b

// Each command with the page it draws on and how far down it is moved: what a form draws is on the form's page, dy down
function* placed(commands: DrawCommand[], page?: number, dy = 0): Generator<[DrawCommand, number, number]> {
  for (const cmd of commands) {
    if (cmd.type === 'form') yield* placed(cmd.commands, page ?? cmd.page, dy + cmd.dy)
    else yield [cmd, page ?? cmd.page, dy]
  }
}

// Where the commands paint, in the document's unpaginated pt, through their clips and transforms; null for nowhere
function inkBounds(commands: DrawCommand[], pageH: number): Bounds | null {
  let ink: Bounds | null = null, clip: Bounds | null = null, m: Affine = IDENTITY
  const saved: Array<[Bounds | null, Affine]> = []
  for (const [cmd, page, dy] of placed(commands)) {
    const off = (page - 1) * pageH + dy
    const place = (x0: number, y0: number, x1: number, y1: number): Bounds => transformBox(m, [x0, y0 + off, x1, y1 + off])
    let b: Bounds | null = null
    if (cmd.type === 'clip-push' || cmd.type === 'transform-push') {
      saved.push([clip, m])
      if (cmd.type === 'clip-push') {
        const r = cmd.path ? opsBounds(cmd.path) : { x: cmd.x ?? 0, y: cmd.y ?? 0, w: cmd.w ?? 0, h: cmd.h ?? 0 }
        const region = place(r.x, r.y, r.x + r.w, r.y + r.h)
        clip = clip ? meet(clip, region) : region
      } else if (cmd.type === 'transform-push' && cmd.css && cmd.origin) {
        const [ox, oy] = [cmd.origin[0], cmd.origin[1] + off]
        m = composeAffine(m, pivotAffine(cmd.css, ox, oy))
      }
      continue
    }
    if (cmd.type === 'clip-pop' || cmd.type === 'transform-pop') { [clip, m] = saved.pop() ?? [null, IDENTITY]; continue }
    if (cmd.type === 'rect') {
      // a blur's standard deviation is half its radius, and the canvas draws it out to about three of them
      const reach = Math.max(0, ...(cmd.shadow ?? []).map(sh => Math.max(Math.abs(sh.x), Math.abs(sh.y)) + 1.5 * sh.blur + Math.max(0, sh.spread ?? 0)))
      b = place(cmd.x - reach, cmd.y - reach, cmd.x + cmd.w + reach, cmd.y + cmd.h + reach)
    } else if (cmd.type === 'image' || cmd.type === 'raw-image') b = place(cmd.x, cmd.y, cmd.x + cmd.w, cmd.y + cmd.h)
    else if (cmd.type === 'line') {
      const t = cmd.width * 2
      b = place(Math.min(cmd.x1, cmd.x2) - t, Math.min(cmd.y1, cmd.y2) - t, Math.max(cmd.x1, cmd.x2) + t, Math.max(cmd.y1, cmd.y2) + t)
    } else if (cmd.type === 'path') {
      const r = opsBounds(cmd.ops), t = cmd.stroke ? (cmd.strokeWidth ?? 1) * 2 : 0
      b = place(r.x - t, r.y - t, r.x + r.w + t, r.y + r.h + t)
    } else if (cmd.type === 'text') {
      // the run's layout width, a typical ascender and descender about the baseline (a column: its steps down, but the
      // spacing after its last glyph)
      const t = cmd.strokeWidth ?? 0
      const [top, bottom] = cmd.vertical
        ? [0, columnSteps(cmd).reduce((sum, c) => sum + c.step, 0) - (cmd.letterSpacing ?? 0)]
        : [-cmd.size * 0.9, cmd.size * 0.25]
      const left = cmd.vertical ? cmd.x - Math.max(cmd.maxWidth, cmd.size) / 2 : cmd.x
      b = place(left - t, cmd.y + top - t, left + Math.max(cmd.maxWidth, cmd.vertical ? cmd.size : 0) + t, cmd.y + bottom + t)
    }
    if (!b) continue
    if (clip) b = meet(b, clip)
    if (b[2] > b[0] && b[3] > b[1]) ink = join(ink, b)
  }
  return ink
}

// What a raster is made of: its place and size, its element's filter and mask, and its drawing, with arrays (image
// bytes) told apart by identity, never a hash
const arrayIds = new WeakMap<ArrayBufferView, number>()
let arrayCount = 0
function rasterKey(el: Element, drawn: DrawCommand[], ctx: WalkerCtx, area: number[], box: Box): string {
  const cs = getComputedStyle(el)
  const effect = Array.from(cs).filter(p => /^(-webkit-)?(filter|mask)/.test(p)).map(p => cs.getPropertyValue(p))
  return JSON.stringify([area, box, ctx.pageW, ctx.pageH, effect, drawn], (_, v) => {
    if (!ArrayBuffer.isView(v)) return v
    let id = arrayIds.get(v)
    if (id === undefined) arrayIds.set(v, id = arrayCount++)
    return id
  })
}

// The element's drawing (its list from walk.ts) on a canvas over its border box, or with `overflow` all it paints,
// `pad` CSS px larger a side, finished by `finish` (given px per CSS px and the box in canvas px; null skips)
export async function rasterizeElement(
  el: Element, drawn: DrawCommand[], ctx: WalkerCtx, pad: number, overflow: boolean,
  finish: (painted: HTMLCanvasElement, dpr: number, box: Box) => HTMLCanvasElement | null | Promise<HTMLCanvasElement | null>,
): Promise<void> {
  const box = domRectToPt(el.getBoundingClientRect(), ctx.containerRect)
  let area: Bounds | null = box.w >= 0.75 && box.h >= 0.75 ? [box.x, box.y, box.x + box.w, box.y + box.h] : null
  const ink = overflow ? inkBounds(drawn, ctx.pageH) : null
  if (ink) area = join(area, ink)
  if (!area) return
  const p = pad / PX_PER_PT
  const x = area[0] - p, y = area[1] - p, w = area[2] - area[0] + 2 * p, h = area[3] - area[1] + 2 * p
  const key = ctx.rasters ? rasterKey(el, drawn, ctx, [x, y, w, h], box) : ''
  let src = ctx.rasters?.get(key)
  if (src === undefined) {
    // in the element's own document, whose fonts a face is added to
    const raster = rasterCanvas(ctx.raster, w, h, RASTER_SCALE, el.ownerDocument)
    if (!raster) return
    const { canvas, scale } = raster
    const c = canvas.getContext('2d')!
    c.setTransform(scale, 0, 0, scale, -x * scale, -y * scale)
    await replay(c, drawn, ctx)
    c.setTransform(1, 0, 0, 1, 0, 0)
    const out = await finish(canvas, scale / PX_PER_PT, { x: (box.x - x) * scale, y: (box.y - y) * scale, w: box.w * scale, h: box.h * scale })
    // no bytes from a tainted canvas
    src = out && canvasToPngBytes(out, ctx.raster.report)
    // kept for later pages, so held: a capture pass thrown away doesn't refund it
    if (ctx.rasters) { ctx.rasters.set(key, src); ctx.raster.held += canvas.width * canvas.height }
  }
  if (!src) return
  const opacity = stackOpacity(ctx), blend = stackBlend(ctx)
  for (const { page, y: ly } of paginateSpan(y, h, ctx)) {
    ctx.commands.push({ type: 'image', page, src, format: 'png', x, y: ly, w, h, opacity, blend } as ImageCommand)
  }
}
