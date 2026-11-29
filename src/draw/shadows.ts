import type { BoxShadow, Corner, ResolvedRadius } from '../shared/index.js'
import { anyRadius, growRadius, rounds } from '../shared/index.js'
import type { PdfDoc } from '../writer/index.js'

// Blur steps (one path each) a document draws in all, about a second and a few MB: past them a
// layer draws in one step, so a template repeating blurred shadows costs a path per layer, not 60
const SHADOW_STEPS = 50_000
const stepsLeft = new WeakMap<PdfDoc, number>()

// opacity and blend: the element's own, which apply to its shadows as to the rest of it
export function emitShadows(
  doc: PdfDoc,
  shadows: BoxShadow[],
  x: number, y: number, w: number, h: number,
  rr: ResolvedRadius,
  opacity = 1, blend?: string,
): void {
  const rounded = anyRadius(rr)
  // the first shadow listed is on top, so the last is drawn first
  for (const sh of [...shadows].reverse()) {
    const sx  = x + sh.x, sy = y + sh.y
    const ext = sh.spread ?? 0
    // 60 at most (120 pt of blur), well past where another band shows, and no more than the document has left
    const left  = stepsLeft.get(doc) ?? SHADOW_STEPS
    const steps = Math.max(1, Math.min(60, Math.ceil(sh.blur / 2), left))
    stepsLeft.set(doc, left - steps)
    // Layer k of n ends where the canvas's Gaussian (sigma half the blur) falls to (k - 1/2)/n, a logistic
    // standing in for the probit, so wherever k layers reach they stack to alpha·k/n
    const alpha = opacity * sh.color[3] / 255
    const reach = (level: number) => sh.blur / 2 / 1.702 * Math.log((1 - level) / level)
    const edge = (k: number) => reach((k - 0.5) / steps)
    const layerAlpha = (k: number) => 1 - (1 - alpha * k / steps) / (1 - alpha * (k - 1) / steps)
    // past anything a layer reaches: an outer shadow's clip spans it, and an inset shadow (the box minus its offset
    // copy shrunk by the spread) is a frame this wide around that hole, filled up to the hole shrunk by each edge
    const far = w + h + Math.abs(sh.x) + Math.abs(sh.y) + Math.abs(ext) + 2 * sh.blur + 1

    if (sh.inset) {
      doc.save_graphics_state()
      if (rounded) {
        doc.set_clip_rounded_rect(x, y, w, h, rr.tl, rr.tr, rr.br, rr.bl)
      } else {
        doc.set_clip_rect(x, y, w, h)
      }
    } else {
      // an outer shadow never shows under its border box, where a translucent background would reveal it
      doc.save_graphics_state()
      doc.set_clip_outside_rounded_rect(x, y, w, h, rr.tl, rr.tr, rr.br, rr.bl, far)
    }

    doc.set_fill_color(sh.color[0], sh.color[1], sh.color[2])
    for (let k = 1; k <= steps; k++) {
      const e = edge(k), grow = sh.inset ? far - ext - e : ext + e
      const gw = w + grow * 2, gh = h + grow * 2
      if (gw <= 0 || gh <= 0) continue
      doc.set_alpha(layerAlpha(k), blend)
      // a rounded box's shadow follows the rounded silhouette; the radius grows with each layer
      const g = growRadius(rr, grow)
      if (sh.inset) {
        doc.border_ring(sx - grow, sy - grow, gw, gh, g.tl, g.tr, g.br, g.bl, far)
      } else {
        // At a square corner the Gaussian is the two sides' falloffs multiplied, so a layer's corner rounds to
        // cross the diagonal where each falls to the root of the layer's level
        const r = Math.min(Math.max(0, (e - reach(Math.sqrt((k - 0.5) / steps))) / (1 - Math.SQRT1_2)), gw / 2, gh / 2)
        const blurred = (c: Corner, grown: Corner) => rounds(c) ? grown : { h: r, v: r }
        doc.rounded_rect(sx - grow, sy - grow, gw, gh, blurred(rr.tl, g.tl), blurred(rr.tr, g.tr), blurred(rr.br, g.br), blurred(rr.bl, g.bl))
      }
    }
    doc.set_alpha(1.0)

    doc.restore_graphics_state()
  }
}
