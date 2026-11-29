import type { ConicGradient, Gradient, GradientStop } from '../../shared/index.js'
import { RASTER_SCALE, ExportReport } from '../../shared/index.js'
import { base64ToBytes } from '../../shared/bytes.js'
import { parsePositionComponent, tileStops } from '../css/css.js'
import { paintStops, type Stop5 } from '../../writer/stops.js'
import { LOAD_WAIT_MS } from '../frame.js'

// a budget, not a size: an element-sized canvas at full scale takes GBs for a 5,000 px element
const MAX_RASTER_PIXELS = 16_000_000
// the longest side every browser backs a canvas at (Firefox and WebKit; Chrome 65,535): past it a canvas has no pixels
const MAX_CANVAS_SIDE = 32767

// Pixels one export may rasterize and browser-decode (a repeated small filtered SVG alone could take GBs); held: kept
// past the layout pass. It also carries the export to every part it reaches: its report, signal, load wait, flat fields
export class RasterBudget {
  left = 64_000_000
  held = 0
  // tile draws left (images.ts tileGrid): every layer of every element on every page tiles anew
  tiles = 100_000
  readonly report: ExportReport
  readonly signal: AbortSignal | undefined
  readonly wait: number
  readonly flatForms: boolean

  constructor({ report = new ExportReport(), signal, wait = LOAD_WAIT_MS, flatForms = false }: Partial<Pick<RasterBudget, 'report' | 'signal' | 'wait' | 'flatForms'>> = {}) {
    this.report = report
    this.signal = signal
    this.wait = wait
    this.flatForms = flatForms
  }

  take(px: number, held = false): boolean {
    if (px <= this.left) {
      this.left -= px
      if (held) this.held += px
      return true
    }
    this.report.warn('limit-reached', `This export's 64 MP raster budget is spent – filters, masks, conic gradients, border images, canvases, rasterized SVGs, PNG images and browser-decoded images past it are skipped, and color bitmap glyphs draw their outline.`)
    return false
  }
}

// A canvas for w × h units at `scale` px per unit, scaled down to fit MAX_RASTER_PIXELS and MAX_CANVAS_SIDE, and null
// when the budget can't cover it; `scale` comes back as the px per unit it got
export function rasterCanvas(
  budget: RasterBudget, w: number, h: number, scale = RASTER_SCALE, doc: Document = document,
): { canvas: HTMLCanvasElement; scale: number } | null {
  const k = Math.min(scale, Math.sqrt(MAX_RASTER_PIXELS / Math.max(w * h, 1e-9)), MAX_CANVAS_SIDE / Math.max(w, h, 1e-9))
  const cw = Math.max(1, Math.round(w * k)), ch = Math.max(1, Math.round(h * k))
  if (!budget.take(cw * ch)) return null
  const canvas = doc.createElement('canvas')
  canvas.width  = cw
  canvas.height = ch
  return { canvas, scale: k }
}

// A page's <canvas> as drawn, or null when tainted, past the raster cap or the budget: reading one makes
// Chrome allocate all of it, even one never drawn on, as a template's always is (its scripts are stripped)
export function canvasSnapshot(el: HTMLCanvasElement, budget: RasterBudget): Uint8Array | null {
  const px = el.width * el.height
  if (px <= MAX_RASTER_PIXELS) return px && budget.take(px) ? canvasToPngBytes(el, budget.report) : null
  budget.report.warn('image-skipped', `A ${el.width}x${el.height} <canvas> is past the 16 MP raster cap – skipped.`)
  return null
}

// PNG bytes out of a canvas, synchronously (toDataURL, not toBlob) for the synchronous emit
// paths; null for a tainted canvas, or one the browser gave no pixels to ("data:,"), so callers skip it
export function canvasToPngBytes(canvas: HTMLCanvasElement, report: ExportReport = new ExportReport()): Uint8Array | null {
  let dataUrl: string
  try { dataUrl = canvas.toDataURL('image/png') } catch { return null }
  if (dataUrl === 'data:,') {
    report.warn('image-skipped', `A ${canvas.width}x${canvas.height} canvas is past what this browser can draw – skipped.`)
    return null
  }
  const comma = dataUrl.indexOf(',')
  return comma < 0 ? null : base64ToBytes(dataUrl.slice(comma + 1))
}

// A url() source for a canvas: CORS mode so a CORS-enabled host can be exported from the
// canvas; any other cross-origin image fails to load instead of tainting it
export function loadImage(url: string): Promise<HTMLImageElement | null> {
  return new Promise(resolve => {
    const img = new Image()
    const timer = setTimeout(() => { img.src = ''; resolve(null) }, LOAD_WAIT_MS)
    img.crossOrigin = 'anonymous'
    img.onload  = () => { clearTimeout(timer); resolve(img) }
    img.onerror = () => { clearTimeout(timer); resolve(null) }
    img.src = url
  })
}

// the writer's stops: a canvas interpolates straight as a PDF function does
function addStops(grad: CanvasGradient, stops: GradientStop[], straightAlpha?: boolean): void {
  const painted = paintStops(stops.map(st => [st.position, ...st.color.map(v => v / 255)] as Stop5), !!straightAlpha)
  for (const [p, r, g, b, a] of painted) grad.addColorStop(p, `rgba(${r * 255},${g * 255},${b * 255},${a})`)
}

// Canvas measures the start angle from +x, CSS from 12 o'clock; the center resolves against the wPt × hPt box
export function fillConic(c: CanvasRenderingContext2D, cg: ConicGradient, w: number, h: number, wPt: number, hPt: number): void {
  if (typeof c.createConicGradient !== 'function') return
  const cx = wPt > 0 ? parsePositionComponent(cg.position?.[0], wPt) / wPt : 0.5
  const cy = hPt > 0 ? parsePositionComponent(cg.position?.[1], hPt) / hPt : 0.5
  const grad = c.createConicGradient((cg.fromDeg - 90) * Math.PI / 180, cx * w, cy * h)
  addStops(grad, tileStops(cg.stops, cg.repeating))
  c.fillStyle = grad
  c.fillRect(0, 0, w, h)
}

// a box-resolved gradient (resolveGradientBox) in canvas y-down space; a radial ellipse is a circle of radius rx
// squashed to ry
export function fillGradient(c: CanvasRenderingContext2D, g: Gradient, w: number, h: number): void {
  c.save()
  if (g.type === 'linear') {
    const rad = g.angle * Math.PI / 180
    const dx = Math.sin(rad), dy = -Math.cos(rad)
    const half = Math.abs(w * dx) / 2 + Math.abs(h * dy) / 2
    const grad = c.createLinearGradient(w / 2 - dx * half, h / 2 - dy * half, w / 2 + dx * half, h / 2 + dy * half)
    addStops(grad, g.stops, g.straightAlpha)
    c.fillStyle = grad
    c.fillRect(0, 0, w, h)
  } else {
    const rx = Math.max(1e-3, w * (g.rx ?? 0.5)), ry = Math.max(1e-3, h * (g.ry ?? 0.5))
    const k = ry / rx, cx = w * (g.cx ?? 0.5), cy = h * (g.cy ?? 0.5)
    c.transform(1, 0, 0, k, cx, cy)
    // an SVG focal point starts the gradient off center
    const grad = c.createRadialGradient(w * (g.fx ?? g.cx ?? 0.5) - cx, (h * (g.fy ?? g.cy ?? 0.5) - cy) / k, 0, 0, 0, rx)
    addStops(grad, g.stops, g.straightAlpha)
    c.fillStyle = grad
    // the w×h box, expressed in the squashed space the transform set up
    c.fillRect(-cx, -cy / k, w, h / k)
  }
  c.restore()
}
