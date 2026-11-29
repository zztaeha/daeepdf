import type { ImageCommand } from '../../shared/index.js'
import { PX_PER_PT, domRectToPt, paginateSpan, stackOpacity, stackBlend, type WalkerCtx } from '../types.js'
import { boxSides, fourSides, pxToPtOrNull, resolveGradientBox, resolveLength, splitPositionPair } from './css.js'
import { canvasToPngBytes, fillConic, fillGradient, rasterCanvas, type RasterBudget } from '../raster/canvaspaint.js'
import { canvasImage, dataUri, naturalPt, parseCssImage, tileGrid, type TileRun } from '../images.js'

interface Sides { top: number; right: number; bottom: number; left: number }

// a calc() is one value, though it holds spaces
const parseSideValues = (v: string) => fourSides(splitPositionPair(v).filter(Boolean))

// border-image-slice: numbers in source px, percentages of the natural size, and a slice past the source
// takes all of it, as CSS has it; 'fill' can appear anywhere in the value
function parseSlice(v: string, naturalW: number, naturalH: number): Sides & { fill: boolean } {
  const fill = /\bfill\b/.test(v)
  const clean = v.replace(/\bfill\b/, '').trim()
  const [t, r, b, l] = parseSideValues(clean)
  const resolve = (tok: string, ref: number) => {
    const pctM = tok.match(/^(-?[\d.]+)%$/)
    return Math.min(ref, pctM ? +pctM[1]! / 100 * ref : parseFloat(tok) || 0)
  }
  return { top: resolve(t, naturalH), right: resolve(r, naturalW), bottom: resolve(b, naturalH), left: resolve(l, naturalW), fill }
}

// border-image-width: a bare number multiplies the matching border width (default 1), a percentage is of the border
// image area, and auto is the slice's own size (CSS px)
function parseWidth(v: string, borderW: Sides, slice: Sides, boxW: number, boxH: number): Sides {
  const [t, r, b, l] = parseSideValues(v)
  const resolve = (tok: string, side: number, sliced: number, ref: number) => {
    if (tok === 'auto') return sliced / PX_PER_PT
    const n = parseFloat(tok)
    return resolveLength(tok, ref) ?? (isNaN(n) ? side : n * side)
  }
  return {
    top: resolve(t, borderW.top, slice.top, boxH), right: resolve(r, borderW.right, slice.right, boxW),
    bottom: resolve(b, borderW.bottom, slice.bottom, boxH), left: resolve(l, borderW.left, slice.left, boxW),
  }
}

// border-image-outset: same numeric-multiple-of-border-width convention as width
function parseOutset(v: string, borderW: Sides): Sides {
  const [t, r, b, l] = parseSideValues(v)
  const resolve = (tok: string, side: number) => {
    const n = parseFloat(tok)
    return pxToPtOrNull(tok) ?? (isNaN(n) ? 0 : n * side)
  }
  return { top: resolve(t, borderW.top), right: resolve(r, borderW.right), bottom: resolve(b, borderW.bottom), left: resolve(l, borderW.left) }
}

type RepeatMode = 'stretch' | 'repeat' | 'round' | 'space'

function parseRepeat(v: string): [RepeatMode, RepeatMode] {
  const toks = v.trim().split(/\s+/)
  const h = (toks[0] as RepeatMode) || 'stretch'
  const w = (toks[1] as RepeatMode) || h
  return [h, w]
}

// w × h: the source's natural size, which slices measure in; scale: canvas px per natural px
export interface SourceCanvas { canvas: HTMLCanvasElement; w: number; h: number; scale: number }

// border-image-source on a canvas: an url() or image-set() image at its natural size, or a gradient over the border
// box, which is its natural size for slicing (in CSS px) since a gradient has none of its own
async function resolveSourceCanvas(source: string, wPt: number, hPt: number, ctx: Pick<WalkerCtx, 'images' | 'raster'>): Promise<SourceCanvas | null> {
  const budget = ctx.raster, css = parseCssImage(source)
  if (!css) return null
  if ('url' in css) {
    const image = await canvasImage(css.url, ctx, css.res)
    if (!image) return null
    // with no size of its own, the border box's (CSS Backgrounds 3)
    const natural = naturalPt(image, wPt, hPt), w = (natural.w || wPt) * PX_PER_PT, h = (natural.h || hPt) * PX_PER_PT
    const raster = rasterCanvas(budget, w, h, 1)
    if (!raster) return null
    const { canvas, scale } = raster
    canvas.getContext('2d')!.drawImage(image.img, 0, 0, canvas.width, canvas.height)
    return { canvas, w, h, scale }
  }

  const raster = rasterCanvas(budget, wPt, hPt)
  if (!raster) return null
  const { canvas, scale } = raster
  if ('gradient' in css) fillGradient(canvas.getContext('2d')!, resolveGradientBox(css.gradient, wPt, hPt), canvas.width, canvas.height)
  else fillConic(canvas.getContext('2d')!, css.conic, canvas.width, canvas.height, wPt, hPt)
  return { canvas, w: wPt * PX_PER_PT, h: hPt * PX_PER_PT, scale: scale / PX_PER_PT }
}

function cropToPng(src: SourceCanvas, sx: number, sy: number, sw: number, sh: number, budget: RasterBudget): Uint8Array | null {
  if (sw <= 0 || sh <= 0) return null
  const k = src.scale
  const crop = rasterCanvas(budget, sw * k, sh * k, 1)
  if (!crop) return null
  crop.canvas.getContext('2d')!.drawImage(src.canvas, sx * k, sy * k, sw * k, sh * k, 0, 0, crop.canvas.width, crop.canvas.height)
  return canvasToPngBytes(crop.canvas, budget.report)
}

// A slice's tiling along one axis, in background-repeat's modes; an edge slice tiles only along its own edge
function tileRun(mode: RepeatMode, length: number, tileSize: number): TileRun {
  if (mode === 'stretch' || tileSize <= 0.01) return { first: 0, step: length, count: 1, size: length }
  if (mode === 'round') {
    const count = Math.max(1, Math.round(length / tileSize))
    return { first: 0, step: length / count, count, size: length / count }
  }
  // space spreads the leftover around the whole tiles, ends included; none fit, none drawn
  if (mode === 'space') {
    const count = Math.floor(length / tileSize)
    const gap = (length - count * tileSize) / (count + 1)
    return { first: gap, step: tileSize + gap, count, size: tileSize }
  }
  // repeat centers the tiling on the edge; the edge rect clips the partial tiles at both ends
  const first = (length - tileSize) / 2 - Math.ceil((length - tileSize) / 2 / tileSize) * tileSize
  return { first, step: tileSize, count: Math.ceil((length - first) / tileSize), size: tileSize }
}

// null when there is none or it fails to load, and the CSS border paints instead
export async function loadBorderImage(el: Element, s: CSSStyleDeclaration, ctx: WalkerCtx): Promise<SourceCanvas | null> {
  const source = (s as any).borderImageSource as string
  if (!source || source === 'none') return null
  // a collapsed table and its parts take none, as Chrome draws it
  if (s.borderCollapse === 'collapse' && /^(inline-)?table(?!-caption)/.test(s.display)) return null
  const { w, h } = domRectToPt(el.getBoundingClientRect(), ctx.containerRect)
  return w > 0 && h > 0 ? resolveSourceCanvas(source, w, h, ctx) : null
}

export function emitBorderImage(el: Element, s: CSSStyleDeclaration, ctx: WalkerCtx, src: SourceCanvas): void {
  const { x, y, w, h } = domRectToPt(el.getBoundingClientRect(), ctx.containerRect)
  const [top, right, bottom, left] = boxSides(s, 'border')
  const borderW: Sides = { top, right, bottom, left }

  const slice  = parseSlice((s as any).borderImageSlice || '100%', src.w, src.h)
  const outset = parseOutset((s as any).borderImageOutset || '0', borderW)
  const [repeatH, repeatV] = parseRepeat((s as any).borderImageRepeat || 'stretch')

  const X = x - outset.left, Y = y - outset.top
  const W = w + outset.left + outset.right, H = h + outset.top + outset.bottom
  // a percentage width is of the border image area, outset included
  const width  = parseWidth((s as any).borderImageWidth || '1', borderW, slice, W, H)
  // widths that overlap across the border image area all shrink by one factor until they fit (CSS Backgrounds 3)
  const f = Math.min(1, W / (width.left + width.right), H / (width.top + width.bottom))
  const wt = width.top * f, wr = width.right * f, wb = width.bottom * f, wl = width.left * f
  const midW = Math.max(0, W - wl - wr), midH = Math.max(0, H - wt - wb)

  const sT = slice.top, sR = slice.right, sB = slice.bottom, sL = slice.left
  const srcMidW = Math.max(0, src.w - sL - sR), srcMidH = Math.max(0, src.h - sT - sB)

  // tileScaleX/Y: how much a tiled slice is scaled; an edge follows its own cross size
  interface Region {
    sx: number; sy: number; sw: number; sh: number; dx: number; dy: number; dw: number; dh: number
    repeatX?: RepeatMode; repeatY?: RepeatMode; tileScaleX?: number; tileScaleY?: number
  }
  const regions: Region[] = [
    { sx: 0, sy: 0, sw: sL, sh: sT, dx: X, dy: Y, dw: wl, dh: wt },
    { sx: src.w - sR, sy: 0, sw: sR, sh: sT, dx: X + W - wr, dy: Y, dw: wr, dh: wt },
    { sx: 0, sy: src.h - sB, sw: sL, sh: sB, dx: X, dy: Y + H - wb, dw: wl, dh: wb },
    { sx: src.w - sR, sy: src.h - sB, sw: sR, sh: sB, dx: X + W - wr, dy: Y + H - wb, dw: wr, dh: wb },
    { sx: sL, sy: 0, sw: srcMidW, sh: sT, dx: X + wl, dy: Y, dw: midW, dh: wt, repeatX: repeatH },
    { sx: sL, sy: src.h - sB, sw: srcMidW, sh: sB, dx: X + wl, dy: Y + H - wb, dw: midW, dh: wb, repeatX: repeatH },
    { sx: 0, sy: sT, sw: sL, sh: srcMidH, dx: X, dy: Y + wt, dw: wl, dh: midH, repeatY: repeatV },
    { sx: src.w - sR, sy: sT, sw: sR, sh: srcMidH, dx: X + W - wr, dy: Y + wt, dw: wr, dh: midH, repeatY: repeatV },
  ]
  if (slice.fill) {
    // the middle scales like the top edge across and the left edge down (bottom and right when those are 0 or
    // infinite, else unscaled: a source px, which slices measure in, is a CSS px), per CSS Backgrounds 3
    const factor = (a: number, b: number, c: number, d: number) =>
      Number.isFinite(a / b) && a / b > 0 ? a / b : Number.isFinite(c / d) && c / d > 0 ? c / d : 1 / PX_PER_PT
    regions.push({
      sx: sL, sy: sT, sw: srcMidW, sh: srcMidH, dx: X + wl, dy: Y + wt, dw: midW, dh: midH,
      repeatX: repeatH, repeatY: repeatV, tileScaleX: factor(wt, sT, wb, sB), tileScaleY: factor(wl, sL, wr, sR),
    })
  }

  const opacity = stackOpacity(ctx)
  for (const r of regions) {
    if (r.dw <= 0.01 || r.dh <= 0.01 || r.sw <= 0 || r.sh <= 0) continue
    const png = cropToPng(src, r.sx, r.sy, r.sw, r.sh, ctx.raster)
    if (!png) continue

    // an edge slice tiles at its own aspect, its cross size the border width
    const naturalTileW = r.repeatX ? r.sw * (r.tileScaleX ?? r.dh / r.sh) : r.dw
    const naturalTileH = r.repeatY ? r.sh * (r.tileScaleY ?? r.dw / r.sw) : r.dh

    const tiles = tileGrid(
      r.repeatX ? tileRun(r.repeatX, r.dw, naturalTileW) : { first: 0, step: r.dw, count: 1, size: r.dw },
      r.repeatY ? tileRun(r.repeatY, r.dh, naturalTileH) : { first: 0, step: r.dh, count: 1, size: r.dh }, ctx.raster)
    const block = tiles.block?.(dataUri(png, 'image/png'))

    const needsTileClip = !!(r.repeatX || r.repeatY)
    for (const { page, y: boxLy } of paginateSpan(r.dy, r.dh, ctx)) {
      if (needsTileClip) ctx.commands.push({ type: 'clip-push', page, x: r.dx, y: boxLy, w: r.dw, h: r.dh })
      for (const px of tiles.xs) {
        for (const py of tiles.ys) {
          if (boxLy + py >= ctx.pageH || boxLy + py + tiles.h <= 0) continue
          ctx.commands.push({
            type: 'image', page, src: block ?? png, format: block ? 'svg' : 'png',
            x: r.dx + px, y: boxLy + py, w: tiles.w, h: tiles.h,
            opacity, blend: stackBlend(ctx),
          } as ImageCommand)
        }
      }
      if (needsTileClip) ctx.commands.push({ type: 'clip-pop', page })
    }
  }
}
