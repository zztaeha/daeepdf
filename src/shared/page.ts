import { own } from './own.js'
import { PdfError } from './report.js'

export type PageSize =
  | 'A3' | 'A4' | 'A5'
  | 'Letter' | 'Legal' | 'Tabloid'
  | { width: number; height: number }

// Margins in pt, kept clear on every page
export interface PageMargins { top: number; right: number; bottom: number; left: number }

// Nothing given leaves the template's @page to decide, then A4 portrait without margins
export interface PageConfig {
  size?:        PageSize | undefined
  orientation?: 'portrait' | 'landscape' | undefined
  margin?:      PageMargins | undefined
  // false: content wider than the page keeps its size, cut at the page's edge, where Chrome's print shrinks it
  shrinkToFit?: boolean | undefined
  // false: the app's stylesheets, <html> and <body> attributes don't reach the template
  useAppStyles?: boolean | undefined
  // a font file text in no declared font is laid out and printed in, where it would be left out
  fallbackFont?: string | undefined
}

// PDF's own page size range (ISO 32000-1, Annex C), in pt
export const MIN_PAGE_PT = 3
const MAX_PAGE_PT = 14400

export function resolvePageSize(size: PageSize = 'A4', orientation?: 'portrait' | 'landscape'): { width: number; height: number } {
  let w: number, h: number
  if (typeof size === 'object') {
    w = size.width; h = size.height
    // A zero or NaN side would loop set_page() forever, and a tiny one multiplies the page count
    const inRange = (v: number) => Number.isFinite(v) && v >= MIN_PAGE_PT && v <= MAX_PAGE_PT
    if (!inRange(w) || !inRange(h)) {
      throw new PdfError('invalid-page-size', `[daeepdf] Invalid custom page size {width: ${w}, height: ${h}} – each side must be a number from ${MIN_PAGE_PT} to ${MAX_PAGE_PT} (pt).`)
    }
  } else {
    const A4: [number, number] = [595.28, 841.89]
    const presets: Record<string, [number, number]> = {
      A3:      [841.89, 1190.55],
      A4,
      A5:      [419.53,  595.28],
      Letter:  [612,     792],
      Legal:   [612,    1008],
      Tabloid: [792,    1224],
    }
    const [pw, ph] = own(presets, size) ?? A4
    w = pw; h = ph
  }
  if (orientation === 'landscape') return { width: Math.max(w, h), height: Math.min(w, h) }
  return { width: w, height: h }
}
