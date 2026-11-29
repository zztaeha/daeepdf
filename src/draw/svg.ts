import type { DrawCommand, ImageCommand } from '../shared/index.js'
import { RasterBudget, rasterCanvas } from '../capture/raster/canvaspaint.js'
import { contentKey } from '../capture/images.js'
import { PX_PER_PT } from '../capture/types.js'
import { commandLists } from './index.js'

// empty bytes when the budget can't cover it, which has already said so
function svgToPng(svgBytes: Uint8Array, drawW: number, drawH: number, budget: RasterBudget): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const blob = new Blob([svgBytes as unknown as ArrayBuffer], { type: 'image/svg+xml' })
    const url  = URL.createObjectURL(blob)
    const img  = new Image()
    // onload runs after the executor returns, so a throw in it (toBlob on a canvas a <foreignObject> tainted)
    // would escape the promise: it is rejected instead, and one unloadable SVG doesn't end the export
    img.onload = () => {
      URL.revokeObjectURL(url)
      try {
        const canvas = rasterCanvas(budget, drawW, drawH)?.canvas
        if (!canvas) { resolve(new Uint8Array(0)); return }
        const ctx = canvas.getContext('2d')!
        // an SVG lays out at the size it's drawn, so at its CSS size and scaled from there a non-scaling stroke is in
        // CSS px
        const w = drawW * PX_PER_PT, h = drawH * PX_PER_PT
        ctx.scale(canvas.width / w, canvas.height / h)
        ctx.drawImage(img, 0, 0, w, h)
        canvas.toBlob(rasterized => {
          if (!rasterized) { reject(new Error('SVG rasterization failed')); return }
          rasterized.arrayBuffer().then(buf => resolve(new Uint8Array(buf))).catch(reject)
        }, 'image/png')
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    }
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('SVG load failed')) }
    img.src = url
  })
}

// must be awaited before applyToPDF if the command list may contain SVGs; the budget is the export's
export async function rasterizeSVGs(commands: DrawCommand[], budget = new RasterBudget()): Promise<void> {
  // one raster per SVG and size, the first command drawing it standing for the rest; contentKey can
  // collide, so a command shares a raster only with the very same bytes
  const byKey = new Map<string, ImageCommand[]>()
  const jobs: Array<{ cmd: ImageCommand; first: ImageCommand }> = []
  for (const list of commandLists(commands)) {
    for (const c of list) {
      if (c.type !== 'image' || c.format !== 'svg') continue
      const key = `${contentKey(c.src)}|${c.w}|${c.h}`
      const firsts = byKey.get(key) ?? []
      let first = firsts.find(f => f.src === c.src || (f.src.length === c.src.length && f.src.every((v, i) => v === c.src[i])))
      if (!first) { firsts.push(first = c); byKey.set(key, firsts) }
      jobs.push({ cmd: c, first })
    }
  }

  // four at a time, since each holds a canvas of up to the raster budget. One unloadable SVG
  // must not kill the export: empty bytes keep its format 'svg', and applyToPDF skips it
  const pngs = new Map<ImageCommand, Uint8Array>()
  const queue = [...byKey.values()].flat()
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let c = queue.shift(); c; c = queue.shift()) {
      pngs.set(c, await svgToPng(c.src, c.w, c.h, budget).catch(err => {
        budget.report.warn('image-skipped', 'SVG rasterization failed – image skipped.', err)
        return new Uint8Array(0)
      }))
    }
  }))

  for (const { cmd, first } of jobs) {
    const png = pngs.get(first)!
    if (png.length > 0) {
      ;(cmd as unknown as Record<string, unknown>)['src']    = png
      ;(cmd as unknown as Record<string, unknown>)['format'] = 'png'
    }
  }
}
