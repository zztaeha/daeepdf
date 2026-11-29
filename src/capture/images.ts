import type { DrawCommand, ImageCommand, RawImageCommand, PathCommand, RectCommand, BorderRadius, ConicGradient, ExportReport, FontRef, Gradient } from '../shared/index.js'
import { own, pivotAffine, translateOps } from '../shared/index.js'
import { base64ToBytes } from '../shared/bytes.js'
import { PX_PER_PT, STOPPED_ATTR, cssBlendToPdf, domRectToPt, paginateSpan, stackOpacity, stackBlend, transformOrigin, type WalkerCtx } from './types.js'
import {
  parseBorderRadius, insetBox, type Box, splitByTopLevelComma, splitPositionPair, parseColorAlpha, parseCSSConicGradient, parseCSSGradient,
  parsePositionComponent, resolveLength, cssUrl, cssUrls, applyTextTransform, textLocale, resolveGradientBox, styleOf,
} from './css/css.js'
import { sniffFormat } from '../images/sniff.js'
import { MAX_IMAGE_PIXELS, parseImage, parsesNatively, pngPixels } from '../images/parse.js'
import { decodeToRaw, imageSize, type RawImage } from '../images/decode.js'
import { svgRootSize, svgToVectorShapes, type VectorItem } from '../draw/svgvector.js'
import { faceMetrics, familyList, resolveFontRef, sizeAdjust, subsetForText, templateFamilies, textFace, type FontRegistry, type TextFace } from './fonts.js'
import { canvasSnapshot, canvasToPngBytes, fillConic, fillGradient, loadImage, rasterCanvas, type RasterBudget } from './raster/canvaspaint.js'
import { parseClipPath, pathData } from './css/clippath.js'

// An SVG's shapes as one PathCommand each, moved dy down, and a group's as one form, which carries the opacity and
// blend outside it
function vectorCommands(page: number, items: VectorItem[], dy: number, opacity: number | undefined, blend: string | undefined): DrawCommand[] {
  return items.flatMap((item): DrawCommand | DrawCommand[] => {
    if ('group' in item) {
      const o = (opacity ?? 1) * item.opacity
      return { type: 'form', page, dy: 0, group: true, commands: vectorCommands(page, item.group, dy, undefined, undefined), opacity: o < 1 ? o : undefined, blend: item.blend ?? blend }
    }
    // a pen's shape is in user units, the matrix (moved dy down) taking it to the page
    if ('pen' in item) {
      const [a, b, c, d, e, f] = item.pen
      return [{ type: 'transform-push', page, css: [a, b, c, d, e, f + dy], origin: [0, 0] }, ...vectorCommands(page, [item.shape], 0, opacity, blend),
        { type: 'transform-pop', page }]
    }
    return {
      ...item, type: 'path', page, ops: dy === 0 ? item.ops : translateOps(item.ops, 0, dy),
      gradientBox: item.gradientBox && (dy === 0 ? item.gradientBox : { ...item.gradientBox, y: item.gradientBox.y + dy }),
      opacity: opacity !== undefined && item.opacity !== undefined ? opacity * item.opacity : (opacity ?? item.opacity),
      strokeOpacity: item.strokeOpacity === undefined ? undefined : (opacity ?? 1) * item.strokeOpacity,
      blend: item.blend ?? blend,
    } as PathCommand
  })
}

// A drawing laid out for the first page it spans, on each of them: as it is on one page, and across pages one form
// that each shows, so it is written once however many pages it spans
function pushOnPages(ctx: WalkerCtx, spans: Array<{ page: number; y: number }>, drawn: DrawCommand[]): void {
  if (spans.length === 1) for (const c of drawn) ctx.commands.push(c)
  else for (const { page, y } of spans) ctx.commands.push({ type: 'form', page, dy: y - spans[0]!.y, commands: drawn })
}

// Two full hashes over every unit, not a sample: JPEGs differing in one EXIF byte would share a sampled key
export function contentKey(units: string | Uint8Array): string {
  let h1 = 5381, h2 = 52711
  for (let i = 0; i < units.length; i++) {
    const c = typeof units === 'string' ? units.charCodeAt(i) : units[i]!
    h1 = (h1 * 33) ^ c
    h2 = (h2 * 31 + c) | 0
  }
  return units.length + ':' + (h1 >>> 0).toString(36) + ':' + (h2 >>> 0).toString(36)
}

// Shared byte arrays by key, so equal images share one array (one XObject) and a hit is never stale.
// Held weakly: they live only while some capture's commands still draw them.
const shared = new Map<string, WeakRef<Uint8Array>>()
const forget = new FinalizationRegistry<string>(key => { if (!shared.get(key)?.deref()) shared.delete(key) })
const remember = (key: string, bytes: Uint8Array) => { shared.set(key, new WeakRef(bytes)); forget.register(bytes, key) }

// Conic gradients have no PDF shading, so they're rasterized, shared by definition and size so repeats embed once
export function rasterizeConic(cg: ConicGradient, wPt: number, hPt: number, budget: RasterBudget): Uint8Array | null {
  if (wPt <= 0 || hPt <= 0) return null
  return sharedBytes(`conic:${JSON.stringify(cg)}|${wPt.toFixed(2)}|${hPt.toFixed(2)}`, () => {
    const canvas = rasterCanvas(budget, wPt, hPt)?.canvas
    const c2d = canvas?.getContext('2d')
    if (!canvas || !c2d || typeof c2d.createConicGradient !== 'function') return null
    fillConic(c2d, cg, canvas.width, canvas.height, wPt, hPt)
    return canvasToPngBytes(canvas, budget.report)
  })
}

// A gradient tile as an image, for a tiling past the tile budget, which images then bound (Chrome rasterizes them all)
function rasterizeGradient(g: Gradient, wPt: number, hPt: number, budget: RasterBudget): Uint8Array | null {
  return sharedBytes(`gradient:${JSON.stringify(g)}|${wPt.toFixed(2)}|${hPt.toFixed(2)}`, () => {
    const canvas = rasterCanvas(budget, wPt, hPt)?.canvas
    if (!canvas) return null
    fillGradient(canvas.getContext('2d')!, g, canvas.width, canvas.height)
    return canvasToPngBytes(canvas, budget.report)
  })
}

// The bytes an exact key (what made them) stands for, made on a miss
export function sharedBytes(key: string, make: () => Uint8Array | null): Uint8Array | null {
  const hit = shared.get(key)?.deref()
  if (hit) return hit
  const bytes = make()
  if (bytes) remember(key, bytes)
  return bytes
}

// Equal bytes as one array. contentKey isn't collision-resistant, so a hit stands in only for the very same bytes:
// an image crafted to share another's key must never replace it in another export.
export function sharedContent(bytes: Uint8Array): Uint8Array {
  const key = `content:${contentKey(bytes)}`, hit = shared.get(key)?.deref()
  if (hit && hit.length === bytes.length && hit.every((v, i) => v === bytes[i])) return hit
  if (!hit) remember(key, bytes)
  return bytes
}

// fetched once per export (ctx.images), never reused by the next: an image that changed behind its
// URL is drawn as it is now (the HTTP cache still serves what the server lets it)
async function fetchBytes(url: string, wait: number): Promise<Uint8Array | null> {
  const buf = await fetch(url, { signal: AbortSignal.timeout(wait) }).then(r => r.ok ? r.arrayBuffer() : null).catch(() => null)
  return buf && sharedContent(new Uint8Array(buf))
}

// Every image the walk will fetch, asked for at once so stalled URLs share one deadline: <img>s and the url() images
// of backgrounds (image-set()'s pick), masks, border images and list markers, a pseudo-element's included
export function prefetchImages(root: Element, images: WalkerCtx['images'], wait: number): void {
  const ask = (url: string | null | undefined): void => {
    if (url && !url.startsWith('data:') && !images.has(url)) images.set(url, fetchBytes(url, wait))
  }
  const askImage = (value: string): void => { const image = parseCssImage(value); if (image && 'url' in image) ask(image.url) }
  // the layers the walk draws, no more
  const askLayers = (value: string | undefined): void => {
    if (value && value !== 'none') for (const layer of splitByTopLevelComma(value).slice(0, MAX_IMAGE_LAYERS)) askImage(layer)
  }
  const askStyle = (s: CSSStyleDeclaration): void => {
    askLayers(s.backgroundImage)
    askLayers((s as any).maskImage || (s as any).webkitMaskImage)
    askImage(s.borderImageSource)
    if (s.display === 'list-item') askImage(s.listStyleImage)
  }
  const shown = (el: Element) => getComputedStyle(el).display === 'none' ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, { acceptNode: node => shown(node as Element) })
  for (let el: Element | null = root; el; el = walker.nextNode() as Element | null) {
    if (el.localName === 'img') ask((el as HTMLImageElement).currentSrc || (el as HTMLImageElement).src)
    askStyle(getComputedStyle(el))
    for (const pseudo of ['::before', '::after']) {
      const ps = getComputedStyle(el, pseudo)
      if (ps.display !== 'none' && ps.content && ps.content !== 'none' && ps.content !== 'normal') askStyle(ps)
    }
  }
}

// The URL standard's percent-decode, as browsers read a data: URL: %XX is that byte and any other
// % stays as is (decodeURIComponent throws on an SVG's width='100%')
function percentDecode(s: string): Uint8Array {
  const src = new TextEncoder().encode(s), out = new Uint8Array(src.length)
  let n = 0
  for (let i = 0; i < src.length; i++) {
    const hex = src[i] === 0x25 ? String.fromCharCode(src[i + 1] ?? 0, src[i + 2] ?? 0) : ''
    if (/^[0-9a-f]{2}$/i.test(hex)) { out[n++] = parseInt(hex, 16); i += 2 }
    else out[n++] = src[i]!
  }
  return out.slice(0, n)
}

function decodeDataUri(uri: string, comma: number, base64: boolean): Uint8Array | null {
  try {
    return base64 ? base64ToBytes(uri.slice(comma + 1)) : percentDecode(uri.slice(comma + 1))
  } catch { return null }
}

type ImageFormat = 'png' | 'jpg' | 'svg'

type ResolvedImage =
  | { kind: 'bytes'; src: Uint8Array; format: ImageFormat }
  | { kind: 'raw'; raw: RawImage; src: Uint8Array }

const MIME: Record<ImageFormat, string> = { png: 'image/png', jpg: 'image/jpeg', svg: 'image/svg+xml' }

export function dataUri(bytes: Uint8Array, mime: string): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return `data:${mime};base64,${btoa(bin)}`
}

// The export each image's pixels were charged to, a PNG's when resolved, a JPEG's when a canvas decodes it: equal
// images share one array, which the writer embeds once per export
const chargedTo = new WeakMap<Uint8Array, RasterBudget>()

async function resolveImage(srcUrl: string, { images, raster }: Pick<WalkerCtx, 'images' | 'raster'>): Promise<ResolvedImage | string> {
  let src: Uint8Array | null
  let format: ImageFormat = 'png'

  if (srcUrl.startsWith('data:')) {
    const comma = srcUrl.indexOf(',')
    if (comma < 0) return 'malformed data URL'
    const header = srcUrl.slice(0, comma)
    if (header.includes('svg'))                                  format = 'svg'
    else if (header.includes('jpeg') || header.includes('jpg')) format = 'jpg'
    src = decodeDataUri(srcUrl, comma, header.includes(';base64'))
    if (!src) return 'malformed data URL'
    src = sharedContent(src)
  } else {
    const ext = (srcUrl.split('?')[0] ?? '').split('.').pop()?.toLowerCase()
    if (ext === 'svg')                        format = 'svg'
    else if (ext === 'jpg' || ext === 'jpeg') format = 'jpg'
    let fetched = images.get(srcUrl)
    if (!fetched) images.set(srcUrl, fetched = fetchBytes(srcUrl, raster.wait))
    src = await fetched
    if (!src) return 'could not be fetched'
  }

  // JPEG and PNG files the native parser takes are embedded as they are; any it refuses, and WebP
  // and AVIF, are browser-decoded to raw pixels. Other formats (GIF, BMP, TIFF, ...) are skipped.
  if (format !== 'svg') {
    const f = sniffFormat(src)
    if (f === 'svg') return { kind: 'bytes', src, format: 'svg' }
    // a JPEG goes into the PDF as it is, but a PNG is inflated to pixels by the check below and again by the writer,
    // which deflates them anew: its pixels are charged before either, once per export
    const px = f === 'png' ? pngPixels(src) : 0
    if (px && chargedTo.get(src) !== raster) {
      if (!raster.take(px, true)) return "past the export's raster budget"
      chargedTo.set(src, raster)
    }
    const native = (f === 'jpeg' || f === 'png') && parsesNatively(src)
    if (!native) {
      if (f !== 'jpeg' && f !== 'png' && f !== 'webp' && f !== 'avif') return f === 'unknown' ? 'not a known image format' : `${f.toUpperCase()} is not supported`
      const raw = await decodeToRaw(src, raster)
      return typeof raw === 'string' ? raw : { kind: 'raw', raw, src }
    }
  }

  return { kind: 'bytes', src, format }
}

// One line per skipped image, a data: URL cut short rather than printed whole; one drawn under a filter has no URL
function warnSkipped(report: ExportReport, reason: string, url: string): void {
  report.warn('image-skipped', `Image skipped – ${reason}${url ? `: ${url.startsWith('data:') && url.length > 64 ? `${url.slice(0, 60)}…` : url}` : ''}`)
}

interface ObjectFitRect { x: number; y: number; w: number; h: number; needsClip: boolean }

function computeObjectFitRect(
  fit: string, position: string,
  boxX: number, boxY: number, boxW: number, boxH: number,
  naturalW: number, naturalH: number,
): ObjectFitRect {
  if (fit === 'fill' || !naturalW || !naturalH) {
    return { x: boxX, y: boxY, w: boxW, h: boxH, needsClip: false }
  }

  let drawW: number, drawH: number
  if (fit === 'none') {
    drawW = naturalW; drawH = naturalH
  } else {
    const scaleContain = Math.min(boxW / naturalW, boxH / naturalH)
    const scaleCover   = Math.max(boxW / naturalW, boxH / naturalH)
    const scale = fit === 'cover' ? scaleCover : scaleContain
    drawW = naturalW * scale
    drawH = naturalH * scale
    if (fit === 'scale-down' && naturalW <= drawW && naturalH <= drawH) {
      drawW = naturalW; drawH = naturalH
    }
  }

  const [posXRaw, posYRaw] = splitPositionPair(position || '50% 50%')
  const offX = parsePositionComponent(posXRaw, boxW - drawW)
  const offY = parsePositionComponent(posYRaw, boxH - drawH)

  const eps = 0.01
  const needsClip = drawW > boxW + eps || drawH > boxH + eps
  return { x: boxX + offX, y: boxY + offY, w: drawW, h: drawH, needsClip }
}

export async function emitImage(el: HTMLImageElement, ctx: WalkerCtx): Promise<void> {
  const stopped = el.getAttribute(STOPPED_ATTR)
  if (stopped !== null) { warnSkipped(ctx.raster.report, `still loading after the ${ctx.raster.wait / 1000} s loadTimeout`, stopped); return }
  const domRect = el.getBoundingClientRect()
  if (domRect.width < 1 || domRect.height < 1) return

  const { x, y, w, h } = domRectToPt(domRect, ctx.containerRect)

  const srcUrl = el.currentSrc || el.src || ''
  if (!srcUrl) return

  const img = await resolveImage(srcUrl, ctx)
  if (typeof img === 'string') { warnSkipped(ctx.raster.report, img, srcUrl); return }

  const cs = styleOf(el)
  // the image lays out in the content box, so a bordered or padded <img> doesn't paint over its border, and its
  // border-radius clips it
  const { x: cbX, y: cbY, w: cbW, h: cbH, radius: clipRadius } = insetBox('content-box', cs, { x, y, w, h }, parseBorderRadius(cs, el))
  if (cbW <= 0 || cbH <= 0) return

  const naturalW = (el.naturalWidth  || 0) / PX_PER_PT
  const naturalH = (el.naturalHeight || 0) / PX_PER_PT
  const fit = computeObjectFitRect(cs.objectFit || 'fill', cs.objectPosition, cbX, cbY, cbW, cbH, naturalW, naturalH)

  const needsClip  = fit.needsClip || !!clipRadius

  const opacity = stackOpacity(ctx)
  const blend   = stackBlend(ctx)

  // an SVG file draws as vectors where svgvector.ts can draw it whole, else on the raster path below
  let vectorShapes: VectorItem[] | null = null
  if (img.kind === 'bytes' && img.format === 'svg') {
    // an image is a document of its own, which the page's color doesn't reach
    vectorShapes = svgToVectorShapes(new TextDecoder().decode(img.src), fit.x, fit.y, fit.w, fit.h)
    // an image draws on its own, so its blends mix only what it draws, as the raster path's do
    if (vectorShapes?.some(s => 'group' in s || ('pen' in s ? s.shape.blend : s.blend))) vectorShapes = null
  }

  // an image taller than one page draws the same full, unscaled placement on every
  // page it touches – each page's MediaBox clips it to the right visible slice
  const spans = paginateSpan(cbY, cbH, ctx)
  const [first] = spans
  // the replay of a filter or mask draws every page's copy of a form, so there a drawing spanning pages is an image
  if (vectorShapes && first && (spans.length === 1 || !ctx.rasterRoot)) {
    const dy = first.y - cbY
    // nothing past the SVG's viewport, the box object-fit gives it
    const drawn: DrawCommand[] = [{ type: 'clip-push', page: first.page, x: fit.x, y: fit.y + dy, w: fit.w, h: fit.h },
      ...vectorCommands(first.page, vectorShapes, dy, opacity, blend), { type: 'clip-pop', page: first.page }]
    if (needsClip) {
      drawn.unshift({ type: 'clip-push', page: first.page, x: cbX, y: first.y, w: cbW, h: cbH, radius: clipRadius })
      drawn.push({ type: 'clip-pop', page: first.page })
    }
    pushOnPages(ctx, spans, drawn)
    return
  }
  for (const { page, y: boxLy } of spans) {
    const imgLy = fit.y - (cbY - boxLy)
    if (needsClip) ctx.commands.push({ type: 'clip-push', page, x: cbX, y: boxLy, w: cbW, h: cbH, radius: clipRadius })
    ctx.commands.push(img.kind === 'raw'
      ? { type: 'raw-image', page, raw: img.raw, x: fit.x, y: imgLy, w: fit.w, h: fit.h, opacity, blend } as RawImageCommand
      : { type: 'image', page, src: img.src, format: img.format, x: fit.x, y: imgLy, w: fit.w, h: fit.h, opacity, blend } as ImageCommand)
    if (needsClip) ctx.commands.push({ type: 'clip-pop', page })
  }
}

// a <canvas> has no src: what it holds now is snapshotted, laid out in the content box as an <img> is
export function emitCanvas(el: HTMLCanvasElement, ctx: WalkerCtx): void {
  const domRect = el.getBoundingClientRect()
  if (domRect.width < 1 || domRect.height < 1) return

  const src = canvasSnapshot(el, ctx.raster)
  if (!src) return

  const cs = styleOf(el)
  const { x: cbX, y: cbY, w: cbW, h: cbH, radius: clipRadius } =
    insetBox('content-box', cs, domRectToPt(domRect, ctx.containerRect), parseBorderRadius(cs, el))
  if (cbW <= 0 || cbH <= 0) return

  const opacity = stackOpacity(ctx)
  for (const { page, y: ly } of paginateSpan(cbY, cbH, ctx)) {
    if (clipRadius) ctx.commands.push({ type: 'clip-push', page, x: cbX, y: ly, w: cbW, h: cbH, radius: clipRadius })
    ctx.commands.push({
      type: 'image', page, src, format: 'png',
      x: cbX, y: ly, w: cbW, h: cbH,
      opacity, blend: stackBlend(ctx),
    } as ImageCommand)
    if (clipRadius) ctx.commands.push({ type: 'clip-pop', page })
  }
}

// The presentation attributes a stylesheet can set that change how an SVG draws, and two that only its style carries
const PAINT_PROPS = [
  'color', 'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity',
  'stroke-dasharray', 'stroke-dashoffset', 'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit', 'paint-order',
  'vector-effect', 'opacity', 'visibility', 'display',
  'font-family', 'font-size', 'font-weight', 'font-style', 'font-variant', 'font-stretch', 'letter-spacing', 'word-spacing',
  'text-anchor', 'dominant-baseline', 'alignment-baseline', 'baseline-shift', 'text-decoration', 'direction', 'writing-mode',
  'marker-start', 'marker-mid', 'marker-end', 'clip-path', 'clip-rule', 'mask', 'filter',
  'flood-color', 'flood-opacity', 'lighting-color', 'mix-blend-mode', 'isolation',
]

// A computed value onto a clone, as its attribute, or in its style for the two that aren't presentation attributes
// (left out at their initial normal and auto)
function writePaint(clone: Element, prop: string, v: string): void {
  const style = (clone as SVGElement).style
  if (!v) return
  if (prop !== 'mix-blend-mode' && prop !== 'isolation') { clone.setAttribute(prop, v); style.removeProperty(prop) }
  else if (v === 'normal' || v === 'auto') style.removeProperty(prop)
  else style.setProperty(prop, v)
}

const GENERIC = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'math', 'emoji', 'fangsong',
  'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded'])
// the attribute a live SVG text element carries, while its clone is made, naming the families it draws with
const SVG_FONT = 'data-tpdf-svg-font'

// Faces for an SVG's text drawn as an image, which loads nothing: per family, a subset instanced where Chrome draws the
// text, with synthesized bold and oblique and the rule's size-adjust and overrides; marked elements go in `marked`
function svgFontFaces(svg: SVGSVGElement, ctx: WalkerCtx): { css: string; marked: Element[] } {
  const texts = new Map<Element, string>()
  const walker = svg.ownerDocument.createTreeWalker(svg, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement
    if (el?.closest('text')) texts.set(el, (texts.get(el) ?? '') + (node as Text).data)
  }
  if (!texts.size) return { css: '', marked: [] }
  // the engine keeps every export's fonts, so only a family this template declares is embedded: an SVG drawn as an
  // image can't see the page's fonts
  const doc = svg.ownerDocument, reg = ctx.registeredFonts
  const families = templateFamilies(doc, reg, svg.closest('[data-tpdf-scope]'))
  const instances = new Map<string, { name: string; family: string; font: FontRef; face: TextFace; cs: CSSStyleDeclaration; text: string }>()
  const marked: Element[] = []
  for (const [el, data] of texts) {
    const cs = getComputedStyle(el)
    const chars = applyTextTransform(data, cs.textTransform, '', textLocale(el))
    const names = familyList(cs.fontFamily).map(family => {
      const font = families.has(family.toLowerCase()) ? resolveFontRef(family, cs.fontWeight, cs.fontStyle, ctx.fontMap, reg) : null
      if (!font) return GENERIC.has(family) ? family : JSON.stringify(family)
      const face = textFace(doc, reg, font, cs, parseFloat(cs.fontSize) / PX_PER_PT * sizeAdjust(doc, reg, family, cs))
      const key = [family, font.name, font.style, font.weight, face.variations, face.bold, face.skew].join('\n')
      let inst = instances.get(key)
      if (!inst) instances.set(key, inst = { name: `daeepdf-svg-${instances.size + 1}`, family, font, face, cs, text: '' })
      inst.text += chars
      return inst.name
    })
    el.setAttribute(SVG_FONT, names.join(', '))
    marked.push(el)
  }
  const faces: string[] = []
  for (const { name, family, font, face, cs, text } of instances.values()) {
    // each SVG carries its own copy of its fonts
    const subset = subsetForText(font.name, font.style, font.weight, face.variations ?? '', text, ctx.fontBytes, ctx.raster.report)
    if (!subset) continue
    const metrics = faceMetrics(doc, reg, family, cs)
    faces.push(`@font-face{font-family:${name};src:url(${dataUri(subset.bytes, 'application/octet-stream')});` +
      `font-weight:${face.bold ? 400 : '1 1000'};font-style:${face.skew ? 'normal' : 'oblique -90deg 90deg'}${metrics ? `;${metrics}` : ''}}`)
  }
  return { css: faces.join('\n'), marked }
}

// CSS geometry properties (SVG 2), by the elements they place
const GEOMETRY: Record<string, string[]> = {
  rect: ['x', 'y', 'width', 'height', 'rx', 'ry'], circle: ['cx', 'cy', 'r'], ellipse: ['cx', 'cy', 'rx', 'ry'],
  image: ['x', 'y', 'width', 'height'], use: ['x', 'y', 'width', 'height'], svg: ['x', 'y', 'width', 'height'],
  foreignObject: ['x', 'y', 'width', 'height'], path: ['d'],
}

// An element's computed geometry and transform as attributes, its transform-origin folded into the matrix as
// transform-box places it; not the outer svg's own transform, which the page's layout applies (walk.ts)
function bakeGeometry(live: Element, clone: Element, outer: boolean): void {
  const cs = getComputedStyle(live), style = (clone as SVGElement).style
  for (const prop of own(GEOMETRY, live.localName) ?? []) {
    const v = cs.getPropertyValue(prop)
    if (!v || v === 'auto' || v === 'none') continue
    clone.setAttribute(prop, prop === 'd' ? pathData(v) : v)
    style?.removeProperty(prop)
  }
  if (outer) return
  // a 3D transform is drawn by its 2D part (a to f), as Chrome draws an SVG element's: no depth, no perspective
  const m = cs.transform && cs.transform !== 'none' ? new DOMMatrix(cs.transform) : null
  // Chrome resolves an element's transform to none without a layout box (a display:none sprite's): it stays as written
  if (!m && live.checkVisibility?.() === false) return
  for (const prop of ['transform', 'transform-origin', 'transform-box']) style?.removeProperty(prop)
  if (!m) { clone.removeAttribute('transform'); return }
  // the computed origin is in user space: a view-box reference box sits at its origin, whatever the viewBox's x and y
  let [ox, oy] = transformOrigin(cs)
  if (/fill-box|content-box|stroke-box|border-box/.test(cs.transformBox)) {
    try { const b = (live as SVGGraphicsElement).getBBox(); ox += b.x; oy += b.y } catch { /* not rendered: its origin as given */ }
  }
  clone.setAttribute('transform', `matrix(${pivotAffine([m.a, m.b, m.c, m.d, m.e, m.f], ox, oy).join(' ')})`)
}

// Elements drawn where they stand, inheriting from there, whatever references them
const RESOURCES = new Set(['linearGradient', 'radialGradient', 'pattern', 'marker', 'clipPath', 'mask', 'filter'])

// For each inherited paint property a value unlike its initial one, and color unlike fill's and stroke's; LIKE's font
// size is px as UNLIKE's is, so larger and smaller scale both alike
const LIKE = 'direction:ltr;font-size:16px'
const UNLIKE = 'fill:rgb(1,2,3);stroke:rgb(1,2,3);color:rgb(4,5,6);fill-opacity:.5;stroke-opacity:.5;fill-rule:evenodd;' +
  'clip-rule:evenodd;stroke-width:3px;stroke-dasharray:3px;stroke-dashoffset:3px;stroke-linecap:round;stroke-linejoin:round;' +
  'stroke-miterlimit:3;paint-order:stroke;visibility:hidden;font:italic small-caps 900 condensed 3px tpdf-probe;' +
  'letter-spacing:3px;word-spacing:3px;text-anchor:end;dominant-baseline:middle;direction:rtl;writing-mode:vertical-rl;marker:url(#tpdf-probe)'

const bolder = (w: number) => w < 350 ? 400 : w < 550 ? 700 : w < 900 ? 900 : w
const lighter = (w: number) => w < 100 ? w : w < 550 ? 100 : w < 750 ? 400 : 700
const roundTo = (v: number) => Math.round(v * 1e4) / 1e4

// A value the copies computed apart from their font sizes and weights, as what it is relative to: a font size in % of
// its parent's, another length in em of its own (each of a list), a weight bolder or lighter than the parent's, or null
function fontRelative(prop: string, a: CSSStyleDeclaration, b: CSSStyleDeclaration, pa: CSSStyleDeclaration, pb: CSSStyleDeclaration): string | null {
  if (prop === 'font-weight') {
    const [wa, wb, xa, xb] = [a, b, pa, pb].map(s => Number(s.fontWeight))
    return wa === bolder(xa!) && wb === bolder(xb!) ? 'bolder' : wa === lighter(xa!) && wb === lighter(xb!) ? 'lighter' : null
  }
  const size = prop === 'font-size', [fa, fb] = (size ? [pa, pb] : [a, b]).map(s => parseFloat(s.fontSize)) as [number, number]
  const la = a.getPropertyValue(prop).split(/,\s*/), lb = b.getPropertyValue(prop).split(/,\s*/)
  if (fa === fb || la.length !== lb.length) return null
  const fit = la.map((va, i) => {
    const vb = lb[i]!, pxa = /^-?[\d.]+(e-?\d+)?px$/.test(va) ? parseFloat(va) : NaN, pxb = /^-?[\d.]+(e-?\d+)?px$/.test(vb) ? parseFloat(vb) : NaN
    if (Number.isNaN(pxa) || Number.isNaN(pxb)) return va === vb ? va : null
    const k = (pxa - pxb) / (fa - fb), c = roundTo(pxa - k * fa), rel = `${roundTo(size ? k * 100 : k)}${size ? '%' : 'em'}`
    return c ? `calc(${rel} + ${c}px)` : rel
  })
  return fit.every(v => v !== null) ? fit.join(', ') : null
}

// What each element of a referenced root sets itself, in document order, and for a <use> the context it draws in
type Baked = Array<{ writes: Array<[string, string]>; context?: string }>
// Per capture (keyed by walkRoot's new font registry), as each probe costs a relayout and a rebuild of every <use> of
// its ids: each root's bake by context, the contexts each root is known to be drawn in, and each clone <use>'s context
interface OwnPaint {
  baked: WeakMap<Element, Map<string, Baked>>
  pending: WeakMap<Element, Set<string>> | null
  scope: Map<string, string> | null
  contexts: WeakMap<Element, string>
}
const ownPaints = new WeakMap<FontRegistry, OwnPaint>()

const scopeRoot = (el: Element): Element => el.closest('[data-tpdf-scope]') ?? el.ownerDocument.documentElement

// The custom properties of a computed style, which Chrome lists after every other property
function customProps(cs: CSSStyleDeclaration): Map<string, string> {
  const props = new Map<string, string>()
  for (let i = cs.length - 1; i >= 0 && cs[i]!.startsWith('--'); i--) props.set(cs[i]!, cs.getPropertyValue(cs[i]!))
  return props
}

// The custom-property context a <use> draws in, which a var() in its instance resolves against: what it has unlike the
// scope root, where probes stand ('' for nothing; one it lacks is initial)
function contextOf(use: Element, cs: CSSStyleDeclaration, own: OwnPaint): string {
  const scope = own.scope ??= customProps(getComputedStyle(scopeRoot(use))), props = customProps(cs), diff: string[][] = []
  for (const [name, v] of props) if (scope.get(name) !== v) diff.push([name, v])
  for (const name of scope.keys()) if (!props.has(name)) diff.push([name, 'initial'])
  return diff.length ? JSON.stringify(diff.sort()) : ''
}

const XLINK_NS = 'http://www.w3.org/1999/xlink'
// The element a <use> draws, as the page resolves its href
function useTarget(use: Element): Element | null {
  const href = use.getAttribute('href') ?? use.getAttributeNS(XLINK_NS, 'href')
  return href?.startsWith('#') ? use.ownerDocument.getElementById(href.slice(1)) : null
}

function addContext(pending: WeakMap<Element, Set<string>>, target: Element, context: string): void {
  let contexts = pending.get(target)
  if (!contexts) pending.set(target, contexts = new Set())
  contexts.add(context)
}

// Two copies stand alone (Chrome matches selectors within an instance) under LIKE and UNLIKE values and the context's
// properties: a value both agree on is set, one equal to its parent's inherited, another follows their color or size
function bakeOwnPaint(roots: Element[], clones: Element[], own: OwnPaint, context: string): void {
  const doc = roots[0]?.ownerDocument
  if (doc && roots.some(root => !own.baked.get(root)?.has(context))) {
    const scope = scopeRoot(roots[0]!)
    // the contexts of the <use>s standing in the page, read once
    if (!own.pending) {
      own.pending = new WeakMap()
      for (const use of scope.querySelectorAll('use')) {
        const target = use.closest('defs, symbol') ? null : useTarget(use)
        if (target) addContext(own.pending, target, contextOf(use, getComputedStyle(use), own))
      }
    }
    // with every other context the root is known to be drawn in
    const jobs = roots.flatMap(root => [...new Set([context, ...own.pending!.get(root) ?? []])]
      .flatMap(c => own.baked.get(root)?.has(c) ? [] : [[root, c] as const]))
    const host = scope.appendChild(doc.createElement('tpdf-probe'))
    host.setAttribute('style', 'display:none')
    try {
      const copies = jobs.map(([root, c]) => [LIKE, UNLIKE].map(values => {
        const wrap = host.appendChild(doc.createElement('tpdf-probe'))
        wrap.setAttribute('style', `all:initial;${values}`)
        for (const [name, v] of c ? JSON.parse(c) as string[][] : []) wrap.style.setProperty(name!, v!)
        const copy = wrap.appendChild(root.cloneNode(true)) as Element
        return [copy, ...copy.querySelectorAll('*')]
      }))
      jobs.forEach(([root, c], j) => {
        const [a, b] = copies[j]!
        let byContext = own.baked.get(root)
        if (!byContext) own.baked.set(root, byContext = new Map())
        byContext.set(c, a!.map((ea, i) => {
          const eb = b![i]!, csA = getComputedStyle(ea), csB = getComputedStyle(eb), writes: Array<[string, string]> = []
          const paA = getComputedStyle(ea.parentElement!), paB = getComputedStyle(eb.parentElement!)
          for (const prop of PAINT_PROPS) {
            const va = csA.getPropertyValue(prop), vb = csB.getPropertyValue(prop)
            if (va === vb) { writes.push([prop, va]); continue }
            // a value equal to each copy's own color (which differ) is currentColor, which each instance resolves
            if (prop !== 'color' && va === csA.color && vb === csB.color) { writes.push([prop, 'currentColor']); continue }
            if (va === paA.getPropertyValue(prop) && vb === paB.getPropertyValue(prop)) continue
            const rel = fontRelative(prop, csA, csB, paA, paB)
            if (rel) writes.push([prop, rel])
          }
          if (ea.localName !== 'use') return { writes }
          // a <use> in it draws in the context it has here
          const inner = contextOf(ea, csA, own), target = useTarget(ea)
          if (target) addContext(own.pending!, target, inner)
          return { writes, context: inner }
        }))
      })
    } finally {
      host.remove()
    }
  }
  roots.forEach((root, r) => {
    const targets = [clones[r]!, ...clones[r]!.querySelectorAll('*')]
    own.baked.get(root)!.get(context)!.forEach(({ writes, context: c }, i) => {
      for (const [prop, v] of writes) writePaint(targets[i]!, prop, v)
      if (c !== undefined) own.contexts.set(targets[i]!, c)
    })
  })
}

// Content drawn from elsewhere (a <defs>, a <symbol>, a sprite's element) in `context`, onto its clone: its geometry,
// what each element sets itself, and each resource whole
function bakeReferenced(live: Element, clone: Element, own: OwnPaint, context: string): void {
  const lives = [live, ...live.querySelectorAll('*')], clones = [clone, ...clone.querySelectorAll('*')]
  lives.forEach((e, i) => bakeGeometry(e, clones[i]!, false))
  // a <defs> itself draws nothing: each child stands alone
  const [roots, cloneRoots] = live.localName === 'defs' ? [[...live.children], [...clone.children]] : [[live], [clone]]
  const drawn = roots.flatMap((root, i) => RESOURCES.has(root.localName) ? [] : [[root, cloneRoots[i]!] as const])
  bakeOwnPaint(drawn.map(([root]) => root), drawn.map(([, c]) => c), own, context)
  lives.forEach((e, i) => { if (RESOURCES.has(e.localName)) bakeComputedPaint(e, clones[i]!, own) })
}

// Serializing drops stylesheet rules, so computed paint and geometry are written back as attributes; for content a
// <use> or a url() draws, as bakeReferenced does
function bakeComputedPaint(live: Element, clone: Element, own: OwnPaint, outer = false): void {
  if (live.localName === 'defs' || live.localName === 'symbol') { bakeReferenced(live, clone, own, ''); return }
  bakeGeometry(live, clone, outer)
  const cs = getComputedStyle(live)
  if (live.localName === 'use') own.contexts.set(clone, contextOf(live, cs, own))
  for (const prop of live.localName === 'stop' ? [...PAINT_PROPS, 'stop-color', 'stop-opacity'] : PAINT_PROPS) {
    writePaint(clone, prop, cs.getPropertyValue(prop))
  }
  for (let i = 0; i < live.children.length; i++) {
    const c = clone.children[i]
    if (c) bakeComputedPaint(live.children[i]!, c, own)
  }
}

// The ids an element points at: href="#id" (except a link's) and url(#id) in any attribute, style included
function refIds(el: Element): string[] {
  const ids: string[] = []
  for (const { localName, value } of Array.from(el.attributes)) {
    if (localName === 'href') { if (el.localName !== 'a' && value.startsWith('#')) ids.push(value.slice(1)) }
    else if (/url\(/i.test(value)) for (const { url } of cssUrls(value)) if (url.startsWith('#')) ids.push(url.slice(1))
  }
  return ids
}

// Most elements an SVG's copies in custom-property contexts may hold, as nested <use>s, each in its own, multiply them
const MAX_CONTEXT_COPIED = 5000

// A serialized clone lacks the targets its references reach elsewhere (a sprite, shared markers), so each is copied
// into its <defs>, a <use>'s own content first; a <use> in its own custom-property context draws a copy baked there
function copyRefTargets(live: SVGSVGElement, clone: SVGSVGElement, own: OwnPaint): void {
  const doc = live.ownerDocument, lives = [live, ...Array.from(live.querySelectorAll('*'))], els = [clone, ...Array.from(clone.querySelectorAll('*'))]
  // each id's first element in the clone, as a reference resolves it
  const first = new Map<string, number>()
  els.forEach((e, i) => { if (e.id && !first.has(e.id)) first.set(e.id, i) })
  const target = (id: string) => { const at = first.get(id); return at === undefined ? doc.getElementById(id) : lives[at]! }
  const done = new Set<string>()
  // each copy in a context by target id and context, and the ids its instance is drawn inside, its original one too
  const inContext = new Map<string, string>(), above = new Map<Element, string[]>()
  let defs: Element | null = null, contextDefs: Element | null = null, serial = 0, copied = 0
  const drawInContext = (use: Element, context: string) => {
    const id = (use.getAttribute('href') ?? use.getAttributeNS(XLINK_NS, 'href'))?.match(/^#(.+)/)?.[1]
    if (!id) return
    const inside: string[] = []
    for (let e: Element | null = use; e; e = e.parentElement) {
      const outer = above.get(e)
      if (outer) { inside.push(...outer); break }
      if (e.id) inside.push(e.id)
    }
    // a <use> of an element it is drawn inside is a reference cycle, which Chrome draws nothing for
    if (inside.includes(id)) { use.removeAttributeNS(XLINK_NS, 'href'); use.removeAttribute('href'); return }
    const key = `${id}\n${context}`, t = target(id)
    if (!inContext.has(key)) {
      // shortcut: past MAX_CONTEXT_COPIED a <use> draws as in the probes' context; raise it if real drawings need more
      if (t?.namespaceURI !== 'http://www.w3.org/2000/svg' || (copied += t.getElementsByTagName('*').length + 1) > MAX_CONTEXT_COPIED) return
      const copy = t.cloneNode(true) as Element
      bakeReferenced(t, copy, own, context)
      let copyId: string
      while (first.has(copyId = `${id}-tpdf-${++serial}`) || done.has(copyId));
      copy.id = copyId
      inContext.set(key, copyId)
      above.set(copy, [...inside, id])
      // after everything else, so its elements' ids name what they did
      contextDefs ??= clone.appendChild(doc.createElementNS('http://www.w3.org/2000/svg', 'defs'))
      contextDefs.appendChild(copy)
      els.push(copy, ...Array.from(copy.querySelectorAll('*')))
    }
    use.removeAttributeNS(XLINK_NS, 'href')
    use.setAttribute('href', `#${inContext.get(key)}`)
  }
  for (let i = 0; i < els.length; i++) {
    const context = own.contexts.get(els[i]!)
    if (context) drawInContext(els[i]!, context)
    for (const id of refIds(els[i]!)) {
      const at = first.get(id)
      if (done.has(id) || (at !== undefined && (els[i]!.localName !== 'use' || els[at]!.closest('defs, symbol')))) continue
      const t = target(id)
      if (t?.namespaceURI !== 'http://www.w3.org/2000/svg') continue
      const copy = t.cloneNode(true) as Element
      bakeReferenced(t, copy, own, '')
      defs ??= clone.insertBefore(doc.createElementNS('http://www.w3.org/2000/svg', 'defs'), clone.firstChild)
      defs.appendChild(copy)
      for (const e of [copy, ...Array.from(copy.querySelectorAll('*'))]) { done.add(e.id); els.push(e) }
    }
  }
}

export async function emitInlineSVG(el: SVGSVGElement, ctx: WalkerCtx): Promise<void> {
  const domRect = el.getBoundingClientRect()
  if (domRect.width < 1 || domRect.height < 1) return

  // its drawing fills the content box, its viewport, trimmed to it and its curve unless it overflows, as Chrome draws
  // it (walk.ts paints the box); a raster image never reaches past the box
  const cs     = styleOf(el)
  const border = domRectToPt(domRect, ctx.containerRect)
  const { x, y, w, h, radius } = insetBox('content-box', cs, border, parseBorderRadius(cs, el))
  if (w <= 0 || h <= 0) return
  const trim = (page: number, ly: number, drawn: DrawCommand[], vector = false): DrawCommand[] =>
    (radius || vector) && cs.overflow !== 'visible' ? [{ type: 'clip-push', page, x, y: ly, w, h, radius }, ...drawn, { type: 'clip-pop', page }] : drawn

  const svgStr = svgMarkup(el, cs, border, w, h, ctx)
  const opacity = stackOpacity(ctx)

  // drawn as vectors where svgvector.ts can draw it whole, else on the raster path below
  const currentColor = parseColorAlpha(cs.color) ?? [0, 0, 0, 255]
  const shapes = svgToVectorShapes(svgStr, x, y, w, h, currentColor)
  const spans = paginateSpan(y, h, ctx)
  // nothing drawn from an SVG that has shapes means the walk lost them; the raster won't. In a filter or mask, as in
  // emitImage, a drawing spanning pages goes as an image.
  if (shapes && (shapes.length || !/<(path|rect|circle|ellipse|line|polyline|polygon|use)\b/.test(svgStr)) &&
      (spans.length <= 1 || !ctx.rasterRoot)) {
    if (spans[0]) pushOnPages(ctx, spans, trim(spans[0].page, spans[0].y, vectorCommands(spans[0].page, shapes, spans[0].y - y, opacity, stackBlend(ctx)), true))
    return
  }
  // equal SVGs (a header's logo on every page) share one array
  const src = sharedContent(new TextEncoder().encode(svgStr))
  for (const { page, y: ly } of spans) {
    for (const c of trim(page, ly, [{ type: 'image', page, src, format: 'svg', x, y: ly, w, h, opacity, blend: stackBlend(ctx) } as ImageCommand])) ctx.commands.push(c)
  }
}

// Serializing drops inherited CSS, so inherited values go on the root (a currentColor icon keeps its color), and
// explicit sizes keep a %-sized or unsized SVG at its laid-out size, not 300 x 150
function svgMarkup(el: SVGSVGElement, cs: CSSStyleDeclaration, border: Box, w: number, h: number, ctx: WalkerCtx): string {
  const { css: faces, marked } = svgFontFaces(el, ctx)
  let clone: SVGSVGElement
  try {
    clone = el.cloneNode(true) as SVGSVGElement
    let own = ownPaints.get(ctx.registeredFonts)
    if (!own) ownPaints.set(ctx.registeredFonts, own = { baked: new WeakMap(), pending: null, scope: null, contexts: new WeakMap() })
    bakeComputedPaint(el, clone, own, true)
    copyRefTargets(el, clone, own)
    // a <use>'s copy of a text element too
    for (const e of Array.from(clone.querySelectorAll(`[${SVG_FONT}]`))) {
      e.setAttribute('font-family', e.getAttribute(SVG_FONT)!)
      ;(e as SVGElement).style.removeProperty('font-family')
      e.removeAttribute(SVG_FONT)
    }
  } finally {
    for (const e of marked) e.removeAttribute(SVG_FONT)
  }
  // the walker already applies the svg's own opacity (its opacity stack) and a clip-path shape it parses, and paints
  // its box: the clone is its content box alone, sized by the attributes below
  clone.removeAttribute('opacity')
  if (parseClipPath(cs.clipPath, border, cs, el.ownerDocument)) clone.removeAttribute('clip-path')
  for (const p of ['margin', 'border', 'padding', 'background', 'border-radius', 'box-shadow', 'outline', 'width', 'height']) clone.style.removeProperty(p)
  clone.style.color      = cs.color
  clone.style.fontFamily = cs.fontFamily
  clone.style.fontSize   = getComputedStyle(el).fontSize
  clone.setAttribute('width',  String(w * PX_PER_PT))
  clone.setAttribute('height', String(h * PX_PER_PT))
  // a zoomed drawing's px are zoomed too, as a viewBox scales them
  const z = el.currentCSSZoom ?? 1
  if (z !== 1 && z > 0 && !clone.hasAttribute('viewBox')) clone.setAttribute('viewBox', `0 0 ${w * PX_PER_PT / z} ${h * PX_PER_PT / z}`)
  if (faces) {
    const style = clone.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'style')
    style.textContent = faces
    clone.insertBefore(style, clone.firstChild)
  }
  return new XMLSerializer().serializeToString(clone)
}

// An SVG <mask> a CSS mask names by id, over a box w x h pt, as Chrome draws it: a white box it masks, serialized as an
// inline SVG is (its paint baked, what it references copied) beside el, where its styles resolve; null for no <mask>
export async function svgMaskImage(el: Element, id: string, w: number, h: number, ctx: WalkerCtx): Promise<({ img: CanvasSource } & Pick<BgImage, 'natural' | 'ratio'>) | null> {
  const doc = el.ownerDocument, mask = doc.getElementById(id), ns = 'http://www.w3.org/2000/svg'
  if (mask?.localName !== 'mask' || mask.namespaceURI !== ns) return null
  const svg = doc.createElementNS(ns, 'svg') as SVGSVGElement, rect = doc.createElementNS(ns, 'rect')
  svg.setAttribute('style', 'position:absolute;left:0;top:0')
  for (const [k, v] of [['width', w * PX_PER_PT], ['height', h * PX_PER_PT], ['fill', 'white'], ['mask', `url(#${id})`]] as const) rect.setAttribute(k, String(v))
  svg.append(rect)
  doc.body.append(svg)
  let markup: string
  try { markup = svgMarkup(svg, getComputedStyle(svg), { x: 0, y: 0, w, h }, w, h, ctx) } finally { svg.remove() }
  const img = new Image()
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`
  try { await img.decode() } catch { return null }
  return { img, natural: { w: w * PX_PER_PT, h: h * PX_PER_PT }, ratio: null }
}

// The <filter>s a CSS filter list names by url(), with their regions, in px off the border box of the element they
// filter (w x h px): a bounding-box region resolved against it; null where a url() names no <filter>
export function filterTargets(el: Element, filter: string, w: number, h: number): Array<{ target: Element; id: string; region: number[] }> | null {
  const out: Array<{ target: Element; id: string; region: number[] }> = []
  for (const m of filter.matchAll(/url\(\s*(['"]?)#([^'")]+)\1\s*\)/g)) {
    const target = el.ownerDocument.getElementById(m[2]!)
    if (target?.localName !== 'filter') return null
    const bbox = target.getAttribute('filterUnits') !== 'userSpaceOnUse'
    const side = (name: string, fallback: number, ref: number) => {
      const v = (target.getAttribute(name) ?? '').trim(), n = parseFloat(v)
      return !v || !Number.isFinite(n) ? fallback * ref : v.endsWith('%') ? n / 100 * ref : bbox ? n * ref : n
    }
    out.push({ target, id: m[2]!, region: [side('x', -0.1, w), side('y', -0.1, h), side('width', 1.2, w), side('height', 1.2, h)] })
  }
  return out
}

// `dpr` px a CSS px, the border box at `box`; each <filter> is copied with its region in user units. shortcut: a
// primitive in bounding-box units reads the raster's box, not the element's; upgrade if one bites
export async function svgFilterImage(el: Element, filter: string, painted: HTMLCanvasElement, dpr: number, box: Box, ctx: WalkerCtx): Promise<HTMLImageElement | null> {
  const doc = el.ownerDocument, ns = 'http://www.w3.org/2000/svg', bw = box.w / dpr, bh = box.h / dpr
  const targets = filterTargets(el, filter, bw, bh)
  if (!targets) return null
  const copies = targets.map(({ target, region }) => {
    const copy = target.cloneNode(true) as Element
    copy.id = `${target.id}-tpdf-filter`
    copy.setAttribute('filterUnits', 'userSpaceOnUse')
    ;['x', 'y', 'width', 'height'].forEach((k, i) => copy.setAttribute(k, String(region[i])))
    target.after(copy)
    return copy
  })
  const svg = doc.createElementNS(ns, 'svg') as SVGSVGElement, image = doc.createElementNS(ns, 'image')
  const w = painted.width / dpr, h = painted.height / dpr
  svg.setAttribute('style', 'position:absolute;left:0;top:0')
  svg.setAttribute('viewBox', `${-box.x / dpr} ${-box.y / dpr} ${w} ${h}`)
  for (const [k, v] of [['x', -box.x / dpr], ['y', -box.y / dpr], ['width', w], ['height', h], ['preserveAspectRatio', 'none'], ['href', painted.toDataURL('image/png')]] as const) image.setAttribute(k, String(v))
  let n = 0
  image.setAttribute('style', `filter:${filter.replace(/url\(\s*(['"]?)#([^'")]+)\1\s*\)/g, () => `url(#${copies[n++]!.id})`)}`)
  svg.append(image)
  doc.body.append(svg)
  let markup: string
  try { markup = svgMarkup(svg, getComputedStyle(svg), { x: 0, y: 0, w: w / PX_PER_PT, h: h / PX_PER_PT }, w / PX_PER_PT, h / PX_PER_PT, ctx) } finally {
    svg.remove()
    for (const c of copies) c.remove()
  }
  const img = new Image()
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`
  try { await img.decode() } catch { return null }
  return img
}

const _naturalSizeCache = new WeakMap<Uint8Array, Promise<{ w: number; h: number } | null>>()

async function getNaturalSize(bytes: Uint8Array): Promise<{ w: number; h: number } | null> {
  if (_naturalSizeCache.has(bytes)) return _naturalSizeCache.get(bytes)!
  const p = imageSize(bytes)
  _naturalSizeCache.set(bytes, p)
  return p
}

function nthCyclic(list: string[], i: number): string {
  return list[i % list.length]?.trim() ?? ''
}

function parseBgSize(
  sizeStr: string, boxW: number, boxH: number, naturalW: number, naturalH: number,
): { tileW: number; tileH: number } {
  const val = sizeStr || 'auto'
  if (val === 'cover' || val === 'contain') {
    if (!naturalW || !naturalH) return { tileW: boxW, tileH: boxH }
    const scale = val === 'cover'
      ? Math.max(boxW / naturalW, boxH / naturalH)
      : Math.min(boxW / naturalW, boxH / naturalH)
    return { tileW: naturalW * scale, tileH: naturalH * scale }
  }

  const parseComponent = (v: string | undefined, ref: number): number | null =>
    !v || v === 'auto' ? null : resolveLength(v, ref)

  const [wRaw, hRaw] = splitPositionPair(val)
  let tw = parseComponent(wRaw, boxW)
  let th = parseComponent(hRaw, boxH)

  if (tw === null && th === null)      { tw = naturalW || boxW; th = naturalH || boxH }
  else if (tw === null && th !== null) { tw = naturalW && naturalH ? (naturalW / naturalH) * th : boxW }
  else if (th === null && tw !== null) { th = naturalW && naturalH ? (naturalH / naturalW) * tw : boxH }

  return { tileW: tw ?? boxW, tileH: th ?? boxH }
}

type RepeatMode = 'repeat' | 'no-repeat' | 'round' | 'space'

function parseBgRepeat(repeatStr: string): { x: RepeatMode; y: RepeatMode } {
  const parts = (repeatStr || 'repeat').trim().split(/\s+/) as RepeatMode[]
  const v = parts[0] as string
  if (parts.length > 1) return { x: parts[0]!, y: parts[1]! }
  if (v === 'repeat-x') return { x: 'repeat', y: 'no-repeat' }
  if (v === 'repeat-y') return { x: 'no-repeat', y: 'repeat' }
  return { x: parts[0]!, y: parts[0]! }
}

// One axis of a background's tiling (CSS Backgrounds 3): round fits a whole number of tiles
// into the origin box; space spreads whole ones edge to edge, or doesn't repeat if under two fit.
function tileAxis(mode: RepeatMode, tile: number, start: number, len: number, pos: string | undefined): { size: number; step: number; ref: number; repeat: boolean } {
  if (mode === 'space' && tile > 0.01) {
    const count = Math.floor(len / tile)
    if (count >= 2) return { size: tile, step: tile + (len - count * tile) / (count - 1), ref: start, repeat: true }
    mode = 'no-repeat'
  }
  const size = mode === 'round' && tile > 0.01 ? len / Math.max(1, Math.round(len / tile)) : tile
  return { size, step: size, ref: start + parsePositionComponent(pos, len - size), repeat: mode !== 'no-repeat' }
}

export function tileAxes(
  sizeStr: string, repeatStr: string, positionStr: string,
  origin: { x: number; y: number; w: number; h: number }, naturalW: number, naturalH: number,
): { ax: ReturnType<typeof tileAxis>; ay: ReturnType<typeof tileAxis> } {
  const sized = parseBgSize(sizeStr, origin.w, origin.h, naturalW, naturalH)
  const modes = parseBgRepeat(repeatStr)
  const [posX, posY] = splitPositionPair(positionStr)
  const ax = tileAxis(modes.x, sized.tileW, origin.x, origin.w, posX)
  const ay = tileAxis(modes.y, sized.tileH, origin.y, origin.h, posY)
  // round on one axis with an auto size on the other keeps the image's aspect ratio
  const [sizeW = 'auto', sizeH = 'auto'] = /cover|contain/.test(sizeStr) ? [] : splitPositionPair(sizeStr)
  if (modes.x === 'round' && modes.y !== 'round' && sizeH === 'auto' && sized.tileW > 0.01) {
    ay.size = ay.step = sized.tileH * ax.size / sized.tileW
    ay.ref = origin.y + parsePositionComponent(posY, origin.h - ay.size)
  } else if (modes.y === 'round' && modes.x !== 'round' && sizeW === 'auto' && sized.tileH > 0.01) {
    ax.size = ax.step = sized.tileW * ay.size / sized.tileH
    ax.ref = origin.x + parsePositionComponent(posX, origin.w - ax.size)
  }
  return { ax, ay }
}

export interface TileRun { first: number; step: number; count: number; size: number }

// A background axis's tiles covering [from, to): just the anchored one when it doesn't repeat
function tileRun(a: ReturnType<typeof tileAxis>, from: number, to: number): TileRun {
  if (a.size <= 0.01 || !a.repeat) return { first: a.ref, step: a.size, count: 1, size: a.size }
  const first = a.ref - Math.ceil((a.ref - from) / a.step) * a.step
  return { first, step: a.step, count: Math.ceil((to - first) / a.step), size: a.size }
}

const MAX_TILE_DRAWS = 2000

// Where a tiling's images go (w × h each). Past MAX_TILE_DRAWS tiles, or the export's budget, each image is a block
// of tiles (block makes it from the tile's URL), so a tiny tile stays bounded and still covers the box.
export interface TileGrid { xs: number[]; ys: number[]; w: number; h: number; block: ((href: string) => Uint8Array) | null }

export function tileGrid(x: TileRun, y: TileRun, raster: RasterBudget): TileGrid {
  const max = Math.max(1, Math.min(MAX_TILE_DRAWS, raster.tiles))
  let kx = 1, ky = 1
  const n = (r: TileRun, k: number) => Math.ceil(r.count / k)
  // start near the balanced grid the loop settles on, so a count in the millions costs a few steps
  if (x.count * y.count > max) {
    const side = Math.sqrt(max)
    kx = Math.max(1, Math.floor(x.count / Math.max(side, max / y.count)))
    ky = Math.max(1, Math.floor(y.count / Math.max(side, max / x.count)))
  }
  while (n(x, kx) * n(y, ky) > max) { if (n(x, kx) >= n(y, ky)) kx++; else ky++ }
  raster.tiles -= n(x, kx) * n(y, ky)
  const at = (r: TileRun, k: number) => Array.from({ length: n(r, k) }, (_, i) => r.first + i * k * r.step)
  const w = (kx - 1) * x.step + x.size, h = (ky - 1) * y.step + y.size
  return {
    xs: at(x, kx), ys: at(y, ky), w, h,
    // an SVG pattern, which rasterizeSVGs turns into one image before export
    block: kx * ky === 1 ? null : href => new TextEncoder().encode(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">` +
      `<pattern id="t" patternUnits="userSpaceOnUse" width="${x.step}" height="${y.step}">` +
      `<image href="${href}" width="${x.size}" height="${y.size}" preserveAspectRatio="none"/></pattern>` +
      `<rect width="${w}" height="${h}" fill="url(#t)"/></svg>`),
  }
}

// natural: px; ratio: an SVG's width / height when it has that but no natural size
export interface BgImage { img: ResolvedImage; natural: { w: number; h: number } | null; ratio: number | null }

// An SVG's own size from its root width and height, one of them from the viewBox ratio when only the other is given;
// a viewBox alone gives only the ratio
function svgSize(bytes: Uint8Array): Pick<BgImage, 'natural' | 'ratio'> {
  const root = new DOMParser().parseFromString(new TextDecoder().decode(bytes), 'image/svg+xml').documentElement
  let { w, h, viewBox: vb } = svgRootSize(root)
  const ratio = vb.length === 4 && vb[2]! > 0 && vb[3]! > 0 ? vb[2]! / vb[3]! : null
  if (w && !h && ratio) h = w / ratio
  if (h && !w && ratio) w = h * ratio
  return w && h ? { natural: { w, h }, ratio: null } : { natural: null, ratio }
}

// What CSS sizes an url() image by (px): an SVG's size or ratio, else its pixels, over `res` (an image-set() option's)
async function naturalSize(img: ResolvedImage, res = 1): Promise<Pick<BgImage, 'natural' | 'ratio'>> {
  if (img.kind === 'bytes' && img.format === 'svg') {
    const { natural, ratio } = svgSize(img.src)
    return { natural: natural && { w: natural.w / res, h: natural.h / res }, ratio }
  }
  const px = img.kind === 'raw' ? { w: img.raw.width, h: img.raw.height } : await getNaturalSize(img.src)
  return { natural: px && { w: px.w / res, h: px.h / res }, ratio: null }
}

// An image's size in pt before background-size and the like: its natural size, or with only a ratio the largest that
// fits a w x h box (CSS Images 3, contain); 0 x 0 with neither
export function naturalPt(size: Pick<BgImage, 'natural' | 'ratio'>, w: number, h: number): { w: number; h: number } {
  if (size.ratio) { const fit = Math.min(w, h * size.ratio); return { w: fit, h: fit / size.ratio } }
  return { w: (size.natural?.w ?? 0) / PX_PER_PT, h: (size.natural?.h ?? 0) / PX_PER_PT }
}

type CanvasSource = HTMLImageElement | ImageBitmap
// each image's canvas source, made once per export: the export's budget is the key
const canvasSources = new WeakMap<RasterBudget, Map<Uint8Array, Promise<CanvasSource | null>>>()

// An image's canvas source, made once per export whoever draws it: a mask, a border image, or the replay of a filtered
// or masked element (rasterize.ts); `url` names it in a warning
export function canvasSource(img: ResolvedImage, raster: RasterBudget, url = ''): Promise<CanvasSource | null> {
  let sources = canvasSources.get(raster)
  if (!sources) canvasSources.set(raster, sources = new Map())
  let source = sources.get(img.src)
  if (!source) sources.set(img.src, source = decodeForCanvas(img, raster, url))
  return source
}

// An SVG as itself, else its pixels: the browser decodes a whole image at any drawn size, so one past the cap is
// skipped, and charged its header's pixels once per export (a PNG resolved here already was; a raw image when decoded)
async function decodeForCanvas(img: ResolvedImage, raster: RasterBudget, url: string): Promise<CanvasSource | null> {
  const svg = img.kind === 'bytes' && img.format === 'svg'
  if (img.kind === 'bytes' && !svg) {
    const jpeg = sniffFormat(img.src) === 'jpeg' ? parseImage(img.src) : null
    const px = jpeg ? jpeg.width * jpeg.height : pngPixels(img.src)
    if (px > MAX_IMAGE_PIXELS) { warnSkipped(raster.report, `over ${MAX_IMAGE_PIXELS / 1e6} megapixels to draw on a canvas`, url); return null }
    if (!px) return null
    if (chargedTo.get(img.src) !== raster) {
      if (!raster.take(px, true)) return null
      chargedTo.set(img.src, raster)
    }
  }
  const blob = new Blob([img.src as Uint8Array<ArrayBuffer>], { type: img.kind === 'bytes' ? MIME[img.format] : '' })
  // an SVG stays vectors, and an image cut short, which createImageBitmap refuses, shows as far as an <img> decodes it
  const bitmap = svg ? null : await createImageBitmap(blob).catch(() => null)
  if (bitmap) return bitmap
  const at = URL.createObjectURL(blob)
  const loaded = await loadImage(at)
  URL.revokeObjectURL(at)
  return loaded
}

// An url() image for a canvas (a mask or border image), drawn from the export's own bytes and sized as a background's,
// at `res` (an image-set() option's); null when it doesn't load
export async function canvasImage(url: string, ctx: Pick<WalkerCtx, 'images' | 'raster'>, res = 1): Promise<{ img: CanvasSource } & Pick<BgImage, 'natural' | 'ratio'> | null> {
  const resolved = await resolveImage(url, ctx)
  if (typeof resolved === 'string') { warnSkipped(ctx.raster.report, resolved, url); return null }
  const img = await canvasSource(resolved, ctx.raster, url)
  return img && { img, ...await naturalSize(resolved, res) }
}

// The option of an image-set() with the highest resolution, as print wants it. Chrome computes every form of it
// (-webkit-, strings, dpi) to options of url("...") <n>dppx, maybe with a type(); a gradient option has no url.
function imageSetPick(layer: string): { url: string; res: number } | null {
  let best: { url: string; res: number } | null = null
  for (const option of splitByTopLevelComma(layer.slice(layer.indexOf('(') + 1, layer.lastIndexOf(')')))) {
    const v = option.trim(), t = cssUrls(v)[0]
    if (!t?.url || !v.startsWith(t.token)) continue
    const res = parseFloat(/^\s*([\d.e+-]+)dppx/i.exec(v.slice(t.token.length))?.[1] ?? '1')
    if (res > 0 && (!best || res > best.res)) best = { url: t.url, res }
  }
  return best
}

// A CSS <image> as background-image, mask-image, border-image-source and list-style-image take it: an url() or an
// image-set()'s pick at its resolution, or a gradient; null for anything else
export type CssImage = { url: string; res: number } | { gradient: Gradient } | { conic: ConicGradient }
export function parseCssImage(value: string): CssImage | null {
  const v = value.trim()
  if (/^image-set\(/i.test(v)) return imageSetPick(v)
  const url = cssUrl(v)
  if (url) return { url, res: 1 }
  const gradient = parseCSSGradient(v)
  if (gradient) return { gradient }
  const conic = parseCSSConicGradient(v)
  return conic ? { conic } : null
}

// A url() image as CSS sizes it (a background layer, a list marker), at `res`; null, with a warning, if it can't draw
export async function resolveUrlImage(url: string, ctx: WalkerCtx, res = 1): Promise<BgImage | null> {
  const img = await resolveImage(url, ctx)
  if (typeof img === 'string') { warnSkipped(ctx.raster.report, img, url); return null }
  return { img, ...await naturalSize(img, res) }
}

// Every layer is drawn for each element and page and a class repeats its list on every element, as box-shadow's;
// past a few dozen, stacked layers can't be told apart
export const MAX_IMAGE_LAYERS = 32
const warnedLayers = new WeakSet<RasterBudget>()

// The layers of a background-image or mask-image list, top first: the first MAX_IMAGE_LAYERS, the rest dropped with
// one warning an export
export function imageLayers(value: string, raster: RasterBudget): string[] {
  if (!value || value === 'none') return []
  const layers = splitByTopLevelComma(value)
  if (layers.length > MAX_IMAGE_LAYERS && !warnedLayers.has(raster)) {
    warnedLayers.add(raster)
    raster.report.warn('limit-reached', `Layers past the first ${MAX_IMAGE_LAYERS} of a background-image or mask-image are skipped.`)
  }
  return layers.slice(0, MAX_IMAGE_LAYERS)
}

// Fetched up front, by layer index, so emitBox can paint each url() or image-set() layer in its own slot:
// above the background color and the layers below it, under the border.
export async function resolveBgImages(s: CSSStyleDeclaration, ctx: WalkerCtx): Promise<Map<number, BgImage> | undefined> {
  const layers = imageLayers(s.backgroundImage, ctx.raster)
  if (!layers.length) return undefined
  const out = new Map<number, BgImage>()
  await Promise.all(layers.map(async (layer, i) => {
    const image = parseCssImage(layer)
    if (image && 'url' in image) {
      const bg = await resolveUrlImage(image.url, ctx, image.res)
      if (bg) out.set(i, bg)
    } else if (!image && !/^(repeating-)?(linear|radial|conic)-gradient\(/i.test(layer)) {
      // nothing paints it (emitBox paints the gradients)
      ctx.raster.report.warn('image-skipped', /^(url|image-set)\(/i.test(layer) ? `Could not read background-image: ${layer}` : `Unsupported background-image skipped: ${layer}`)
    }
  }))
  return out.size ? out : undefined
}

// Each tiled layer's block by image and tiling: a box over many pages tiles the same on each
const blocks = new WeakMap<Uint8Array, Map<string, Uint8Array>>()

// blend: PDF's name for the mode
export interface BgLayout { size: string; position: string; repeat: string; origin: string; fixed: boolean; local: boolean; blend: string | undefined }

// The layout of each of an element's first `count` layers, every list cycled as CSS repeats it and split once
export function bgLayouts(cs: CSSStyleDeclaration, count: number): BgLayout[] {
  // top-level split only – min()/clamp()/calc() values carry their own commas
  const list = (v: string) => splitByTopLevelComma(v || '')
  const size = list(cs.backgroundSize), position = list(cs.backgroundPosition), repeat = list(cs.backgroundRepeat)
  const origin = list(cs.backgroundOrigin), attachment = list(cs.backgroundAttachment)
  const blend = list((cs as any).backgroundBlendMode)
  return Array.from({ length: count }, (_, i) => ({
    size: nthCyclic(size, i) || 'auto', position: nthCyclic(position, i) || '0% 0%', repeat: nthCyclic(repeat, i) || 'repeat',
    origin: nthCyclic(origin, i) || 'padding-box',
    fixed: nthCyclic(attachment, i) === 'fixed', local: nthCyclic(attachment, i) === 'local',
    blend: blend.length ? cssBlendToPdf(nthCyclic(blend, i)) : undefined,
  }))
}

// A background layer: an url() image, or a gradient, which has no natural size
export type BgLayer = BgImage | { gradient: Gradient } | { conic: ConicGradient }

// One layer on one page, in emitBox's geometry: `border` is the fragment's border box and `clip` its
// background-clip box, both page-local, so a box-decoration-break: clone fragment lays out anew
export function emitBgImage(
  cs: CSSStyleDeclaration, layout: BgLayout, layer: BgLayer, ctx: WalkerCtx, page: number,
  border: Box, clip: Box & { radius?: BorderRadius | undefined },
): void {
  if (clip.w <= 0 || clip.h <= 0) return
  // position and size resolve against the background-origin box (default padding-box), painting is confined to the
  // background-clip box (default border-box)
  if (!layout.fixed) return paintLayer(layout, layer, ctx, page, clip, insetBox(layout.origin, cs, border), clip)
  // fixed, in print: laid out on the exporting window's viewport at the top of each page, and painted only there
  const view = { x: 0, y: 0, ...ctx.viewport }
  const x0 = Math.max(clip.x, 0), y0 = Math.max(clip.y, 0), x1 = Math.min(clip.x + clip.w, view.w), y1 = Math.min(clip.y + clip.h, view.h)
  if (x1 <= x0 || y1 <= y0) return
  ctx.commands.push({ type: 'clip-push', page, ...view })
  paintLayer(layout, layer, ctx, page, clip, view, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 })
  ctx.commands.push({ type: 'clip-pop', page })
}

function paintLayer(layout: BgLayout, layer: BgLayer, ctx: WalkerCtx, page: number, clip: Box & { radius?: BorderRadius | undefined }, origin: Box, cover: Box): void {
  const { w: naturalW, h: naturalH } = 'img' in layer ? naturalPt(layer, origin.w, origin.h) : { w: 0, h: 0 }

  const { ax, ay } = tileAxes(layout.size, layout.repeat, layout.position, origin, naturalW, naturalH)
  const tileW = ax.size, tileH = ay.size
  if (tileW <= 0.01 || tileH <= 0.01) return

  const runX = tileRun(ax, cover.x, cover.x + cover.w), runY = tileRun(ay, cover.y, cover.y + cover.h)
  const png = (src: Uint8Array | null): ResolvedImage | null => src && { kind: 'bytes', src, format: 'png' }
  let img: ResolvedImage | null
  if ('img' in layer) img = layer.img
  else if ('conic' in layer) img = png(rasterizeConic(layer.conic, tileW, tileH, ctx.raster))
  else {
    // vector tiles within the export's tile budget, as an image's tiles are counted
    const g = resolveGradientBox(layer.gradient, tileW, tileH), tiles = runX.count * runY.count
    if (tiles <= Math.max(1, Math.min(MAX_TILE_DRAWS, ctx.raster.tiles))) {
      ctx.raster.tiles -= tiles
      return emitGradientTiles(g, runX, runY, ctx, page, clip, cover)
    }
    img = png(rasterizeGradient(g, tileW, tileH, ctx.raster))
  }
  if (!img) return
  const tiles = tileGrid(runX, runY, ctx.raster)
  let block: Uint8Array | null = null
  if (tiles.block) {
    let byTiling = blocks.get(img.src)
    if (!byTiling) blocks.set(img.src, byTiling = new Map())
    const key = [tiles.w, tiles.h, runX.step, runY.step, runX.size, runY.size].join()
    block = byTiling.get(key) ?? null
    if (!block) byTiling.set(key, block = tiles.block(img.kind === 'raw' ? dataUri(img.src, `image/${sniffFormat(img.src)}`) : dataUri(img.src, MIME[img.format])))
  }

  const opacity = stackOpacity(ctx)
  const blend   = stackBlend(ctx)
  const needsClip = ax.repeat || ay.repeat || !sameBox({ x: runX.first, y: runY.first, w: tileW, h: tileH }, clip) || !!clip.radius

  const yLo = Math.max(clip.y, 0), yHi = Math.min(clip.y + clip.h, ctx.pageH)
  if (needsClip) ctx.commands.push({ type: 'clip-push', page, x: clip.x, y: clip.y, w: clip.w, h: clip.h, radius: clip.radius })
  for (const tx of tiles.xs) {
    if (tx + tiles.w < clip.x || tx > clip.x + clip.w) continue
    for (const ly of tiles.ys) {
      if (ly + tiles.h < yLo || ly > yHi) continue
      ctx.commands.push(block
        ? { type: 'image', page, src: block, format: 'svg', x: tx, y: ly, w: tiles.w, h: tiles.h, opacity, blend } as ImageCommand
        : img.kind === 'raw'
        ? { type: 'raw-image', page, raw: img.raw, x: tx, y: ly, w: tiles.w, h: tiles.h, opacity, blend } as RawImageCommand
        : { type: 'image', page, src: img.src, format: img.format, x: tx, y: ly, w: tiles.w, h: tiles.h, opacity, blend } as ImageCommand)
    }
  }
  if (needsClip) ctx.commands.push({ type: 'clip-pop', page })
}

const sameBox = (a: Box, b: Box) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.w - b.w), Math.abs(a.h - b.h)) < 0.01

// A gradient layer over `cover` within its clip box: a lone tile as one rect, else one rect the gradient tiles (the PDF
// draws its shading in each tile), a no-repeat axis cutting it to its tile's band
function emitGradientTiles(gradient: Gradient, runX: TileRun, runY: TileRun, ctx: WalkerCtx, page: number, clip: Box & { radius?: BorderRadius | undefined }, cover: Box): void {
  const tile = { x: runX.first, y: runY.first, w: runX.size, h: runY.size }
  const one = runX.count === 1 && runY.count === 1
  const band = (r: TileRun, lo: number, len: number) => r.count === 1 ? [Math.max(lo, r.first), Math.min(lo + len, r.first + r.size)] : [lo, lo + len]
  const [x0, x1] = band(runX, cover.x, cover.w), [y0, y1] = band(runY, cover.y, cover.h)
  if (x1! - x0! <= 0.01 || y1! - y0! <= 0.01) return
  const rect = one ? tile : { x: x0!, y: y0!, w: x1! - x0!, h: y1! - y0! }, whole = sameBox(rect, clip)
  const clipped = !whole && (one || !!clip.radius)
  if (clipped) ctx.commands.push({ type: 'clip-push', page, x: clip.x, y: clip.y, w: clip.w, h: clip.h, radius: clip.radius })
  ctx.commands.push({
    type: 'rect', page, ...rect, fill: null, gradient, radius: whole ? clip.radius : undefined,
    tile: one ? undefined : { ...tile, stepX: runX.step, stepY: runY.step }, opacity: stackOpacity(ctx), blend: stackBlend(ctx),
  } as RectCommand)
  if (clipped) ctx.commands.push({ type: 'clip-pop', page })
}
