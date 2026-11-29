import type { DrawCommand } from '../../shared/index.js'
import { own } from '../../shared/index.js'
import { PX_PER_PT, type WalkerCtx } from '../types.js'
import { fillGradient, fillConic, rasterCanvas } from '../raster/canvaspaint.js'
import { rasterizeElement } from '../raster/rasterize.js'
import { resolveGradientBox, splitByTopLevelComma, type Box } from './css.js'
import { canvasImage, imageLayers, naturalPt, parseCssImage, svgMaskImage, tileAxes } from '../images.js'

// a list of none layers masks nothing, as Chrome paints it
export function hasMask(s: CSSStyleDeclaration): boolean {
  const v = (s as any).maskImage as string | undefined
  return !!v && !/^none(\s*,\s*none)*$/.test(v)
}

// mask-composite's operators, and the old -webkit-mask-composite keywords it computes to, as Chrome's print composites
// a layer over the ones below it: Skia's PDF has no xor or plus, drawing them as source-over, and clear clears
const COMPOSITE: Record<string, GlobalCompositeOperation> = {
  add: 'source-over', subtract: 'source-out', intersect: 'source-in', exclude: 'source-over', xor: 'source-over', 'plus-lighter': 'source-over',
  clear: 'destination-out', copy: 'copy', 'source-over': 'source-over', 'source-in': 'source-in', 'source-out': 'source-out',
  'source-atop': 'source-atop', 'destination-over': 'destination-over', 'destination-in': 'destination-in',
  'destination-out': 'destination-out', 'destination-atop': 'destination-atop',
}

// Layers at the element's pixel size, each over the border box: a same-origin, data or CORS image, or an SVG <mask>
// by id over the whole box; composited bottom first by mask-composite, null when none paints
async function paintMaskSource(
  el: Element, s: CSSStyleDeclaration, wPt: number, hPt: number, cw: number, ch: number, ctx: WalkerCtx,
): Promise<HTMLCanvasElement | null> {
  const canvas = document.createElement('canvas')
  canvas.width  = cw
  canvas.height = ch
  const c = canvas.getContext('2d')!
  const prop = (name: string) => String((s as any)[name] || (s as any)[`webkit${name[0]!.toUpperCase()}${name.slice(1)}`] || '')
  const list = (name: string) => splitByTopLevelComma(prop(name))
  const sizes = list('maskSize'), repeats = list('maskRepeat'), positions = list('maskPosition'), composites = list('maskComposite'), modes = list('maskMode')
  const nth = (values: string[], i: number) => values[i % values.length]?.trim()
  const kx = cw / wPt, ky = ch / hPt
  const layers = imageLayers(prop('maskImage'), ctx.raster)
  let painted = false
  for (let i = layers.length - 1; i >= 0; i--) {
    // none, an image that won't load or an empty tile composites nothing, as in Chrome
    const image = layers[i] === 'none' ? null : parseCssImage(layers[i]!)
    // url(#id) names an element, as Chrome reads it: one that isn't a <mask> masks nothing
    const ref = image && 'url' in image ? /^(?:[^#]*)#(.+)$/.exec(image.url) : null
    const id = ref && (!ref[0].startsWith('#') ? ref[0].split('#')[0] === el.ownerDocument.URL.split('#')[0] : true) ? decodeURIComponent(ref[1]!) : null
    const source = id ? await svgMaskImage(el, id, wPt, hPt, ctx) : image && 'url' in image ? await canvasImage(image.url, ctx, image.res) : null
    if (!image || ('url' in image && !source)) continue
    const natural = source && !id ? naturalPt(source, wPt, hPt) : { w: 0, h: 0 }
    const { ax, ay } = id ? tileAxes('100% 100%', 'no-repeat', '0% 0%', { x: 0, y: 0, w: wPt, h: hPt }, 0, 0)
      : tileAxes(nth(sizes, i) || 'auto', nth(repeats, i) || 'repeat', nth(positions, i) || '0% 0%', { x: 0, y: 0, w: wPt, h: hPt }, natural.w, natural.h)
    if (ax.size <= 0.01 || ay.size <= 0.01) continue
    // the lowest layer that paints is the base, a none layer under it or not, as Chrome's print composites it
    const base = !painted
    painted = true
    // inside the layer's tiles only, as Chrome's print composites it (on screen it reaches the whole box): an axis that
    // repeats is covered end to end. shortcut: space's gaps are covered too
    c.save()
    const x0 = ax.repeat ? 0 : ax.ref, x1 = ax.repeat ? wPt : ax.ref + ax.size, y0 = ay.repeat ? 0 : ay.ref, y1 = ay.repeat ? hPt : ay.ref + ay.size
    c.beginPath()
    c.rect(x0 * kx, y0 * ky, (x1 - x0) * kx, (y1 - y0) * ky)
    c.clip()
    c.globalCompositeOperation = base ? 'source-over' : own(COMPOSITE, nth(composites, i) ?? '') ?? 'source-over'
    // one tile w x h canvas px at the current origin; an SVG lays out at the size it's drawn, so at the tile's CSS size
    // and scaled from there a non-scaling stroke is in CSS px
    const draw = (g: CanvasRenderingContext2D, w: number, h: number) => {
      if (source) {
        const cssW = ax.size * PX_PER_PT, cssH = ay.size * PX_PER_PT
        g.scale(w / cssW, h / cssH)
        g.drawImage(source.img, 0, 0, cssW, cssH)
      } else if ('gradient' in image) fillGradient(g, resolveGradientBox(image.gradient, ax.size, ay.size), w, h)
      else if ('conic' in image) fillConic(g, image.conic, w, h, ax.size, ay.size)
    }
    // mask-mode: luminance reads the layer's luminance as its alpha, so it is drawn apart first
    const luminance = nth(modes, i) === 'luminance', apart = luminance ? rasterCanvas(ctx.raster, cw, ch, 1)?.canvas : null
    if (luminance && !apart) return null
    const g = apart?.getContext('2d') ?? c
    // a tile that covers the box along both axes is drawn as it is; else one pattern fill paints any number of tiles,
    // from a cell one step wide with the tile in its corner
    const covers = (a: typeof ax, len: number) => !a.repeat || (a.ref <= 0 && a.ref + a.size >= len)
    if (covers(ax, wPt) && covers(ay, hPt)) {
      g.translate(ax.ref * kx, ay.ref * ky)
      draw(g, ax.size * kx, ay.size * ky)
    } else {
      const cell = rasterCanvas(ctx.raster, ax.step * kx, ay.step * ky, 1)?.canvas
      if (!cell) return null
      draw(cell.getContext('2d')!, cell.width * ax.size / ax.step, cell.height * ay.size / ay.step)
      const pattern = g.createPattern(cell, ax.repeat ? (ay.repeat ? 'repeat' : 'repeat-x') : ay.repeat ? 'repeat-y' : 'no-repeat')!
      pattern.setTransform(new DOMMatrix([ax.step * kx / cell.width, 0, 0, ay.step * ky / cell.height, ax.ref * kx, ay.ref * ky]))
      g.fillStyle = pattern
      g.fillRect(0, 0, cw, ch)
    }
    if (apart) {
      // CSS Masking's luminance, of the sRGB values, times alpha
      const px = g.getImageData(0, 0, cw, ch), d = px.data
      for (let k = 0; k < d.length; k += 4) {
        d[k + 3] = (0.2125 * d[k]! + 0.7154 * d[k + 1]! + 0.0721 * d[k + 2]!) * d[k + 3]! / 255
        d[k] = d[k + 1] = d[k + 2] = 0
      }
      g.putImageData(px, 0, 0)
      c.drawImage(apart, 0, 0)
    }
    c.restore()
  }
  return painted ? canvas : null
}

// `painted` kept by the mask, cut to the border box `box` (canvas px); unmasked when no layer paints (an image that
// won't load, an id that names no <mask>), as Chrome's print draws it
export async function maskCanvas(el: Element, painted: HTMLCanvasElement, s: CSSStyleDeclaration, dpr: number, box: Box, ctx: WalkerCtx): Promise<HTMLCanvasElement> {
  const ptPx = dpr * PX_PER_PT
  const mask = await paintMaskSource(el, s, box.w / ptPx, box.h / ptPx, Math.max(1, Math.round(box.w)), Math.max(1, Math.round(box.h)), ctx)
  if (!mask) return painted
  const out = painted.ownerDocument.createElement('canvas')
  out.width  = painted.width
  out.height = painted.height
  const c = out.getContext('2d')!
  c.drawImage(mask, Math.round(box.x), Math.round(box.y))
  c.globalCompositeOperation = 'source-in'
  c.drawImage(painted, 0, 0)
  return out
}

// mask-image has no PDF operator equivalent, so the element's drawing (rasterize.ts) is rasterized through its mask
export async function emitMaskedElement(el: Element, s: CSSStyleDeclaration, ctx: WalkerCtx, drawn: DrawCommand[]): Promise<void> {
  // the mask's area is the border box, which cuts what overflows it
  await rasterizeElement(el, drawn, ctx, 0, false, (painted, dpr, box) => maskCanvas(el, painted, s, dpr, box, ctx))
}
