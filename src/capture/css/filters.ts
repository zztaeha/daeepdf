import type { DrawCommand } from '../../shared/index.js'
import type { WalkerCtx } from '../types.js'
import { rasterizeElement } from '../raster/rasterize.js'
import { hasMask, maskCanvas } from './mask.js'
import { filterTargets, svgFilterImage } from '../images.js'

export function hasFilter(s: CSSStyleDeclaration): boolean {
  return !!s.filter && s.filter !== 'none'
}

// How far blur() and drop-shadow() paint outside the box, in px: a blur reaches about three
// standard deviations, a shadow its offset plus its own blur
function filterReach(filter: string): number {
  let reach = 0
  for (const m of filter.matchAll(/(blur|drop-shadow)\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g)) {
    const px = [...(m[2] ?? '').matchAll(/(-?[\d.]+)px/g)].map(n => Math.abs(parseFloat(n[1]!)))
    reach += m[1] === 'blur' ? 3 * (px[0] ?? 0) : Math.max(px[0] ?? 0, px[1] ?? 0) + 3 * (px[2] ?? 0)
  }
  return Math.ceil(reach)
}

// CSS filter has no PDF operator equivalent, so the element's drawing (rasterize.ts) is rasterized on a canvas
// grown by whatever the filter paints outside the box
export async function emitFilteredElement(el: Element, s: CSSStyleDeclaration, ctx: WalkerCtx, drawn: DrawCommand[]): Promise<void> {
  // a url() naming no <filter> passes the image through, as in Chrome's print
  const filter = s.filter.replace(/url\(\s*(['"]?)#([^'")]+)\1\s*\)/g, (ref, _, id: string) =>
    el.ownerDocument.getElementById(id)?.localName === 'filter' ? ref : '').trim() || 'none'
  // a <filter> paints over its region, as far past the box as that reaches
  const r = el.getBoundingClientRect(), named = /url\(/.test(filter) ? filterTargets(el, filter, r.width, r.height) : null
  const over = Math.max(0, ...(named ?? []).map(({ region: [x, y, w, h] }) => Math.max(-x!, -y!, x! + w! - r.width, y! + h! - r.height)))
  await rasterizeElement(el, drawn, ctx, filterReach(filter) + Math.ceil(over), true, async (painted, dpr, box) => {
    if (/url\(/.test(filter)) {
      const img = named && await svgFilterImage(el, filter, painted, dpr, box, ctx)
      const out = img ? el.ownerDocument.createElement('canvas') : painted
      if (img) {
        out.width = painted.width
        out.height = painted.height
        out.getContext('2d')!.drawImage(img, 0, 0, out.width, out.height)
      }
      return hasMask(s) ? maskCanvas(el, out, s, dpr, box, ctx) : out
    }
    // the filter applies to the element as a whole: painted unfiltered, then drawn through it in one drawImage
    const filtered  = el.ownerDocument.createElement('canvas')
    filtered.width  = painted.width
    filtered.height = painted.height
    const fctx = filtered.getContext('2d')!
    // canvas filter lengths are canvas pixels, which are dpr times smaller than CSS px here
    fctx.filter = filter.replace(/(-?[\d.]+)px/g, (_, n: string) => `${parseFloat(n) * dpr}px`)
    fctx.drawImage(painted, 0, 0)
    // CSS masks after filtering, so a mask also cuts what the filter painted outside the box
    return hasMask(s) ? maskCanvas(el, filtered, s, dpr, box, ctx) : filtered
  })
}
