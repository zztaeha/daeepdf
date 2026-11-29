import { PX_PER_PT, layoutSize } from './types.js'
import { MIN_PAGE_PT, PdfError, resolvePageSize, type PageConfig, type PageMargins, type PageSize } from '../shared/index.js'

// The template's @page declarations (size, margin-*) by property, the last one given winning
export type PageDecls = Record<string, string>

const PAGE_PROPS = ['size', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left']

// Takes a plain @page rule's declarations into `decls`; one under :first, :left or a page name isn't read
export function readPageRule(rule: CSSPageRule, decls: PageDecls): void {
  if (rule.selectorText.trim()) return
  for (const prop of PAGE_PROPS) {
    const value = rule.style.getPropertyValue(prop).trim()
    if (value) decls[prop] = value
  }
}

// CSS's page size keywords (CSS Paged Media 3), portrait, in pt
const SIZE_KEYWORDS: Record<string, [number, number]> = {
  a5: [419.53, 595.28], a4: [595.28, 841.89], a3: [841.89, 1190.55],
  b5: [498.9, 708.66], b4: [708.66, 1000.63], 'jis-b5': [515.91, 728.5], 'jis-b4': [728.5, 1031.81],
  letter: [612, 792], legal: [612, 1008], ledger: [792, 1224],
}

const UNIT_PT: Record<string, number> = { pt: 1, px: 0.75, in: 72, cm: 72 / 2.54, mm: 72 / 25.4, q: 18 / 25.4, pc: 12, em: 12, rem: 12 }

// A length in pt: an absolute unit, em and rem as the page context's 16 px, % of `percentOf`; null for anything else
export function lengthPt(value: string, percentOf = 0): number | null {
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)([a-z%]*)$/i.exec(value.trim())
  if (!m) return null
  const n = +m[1]!, unit = m[2]!.toLowerCase()
  if (unit === '%') return n * percentOf / 100
  if (!unit) return n === 0 ? 0 : null
  const per = UNIT_PT[unit]
  return per === undefined ? null : n * per
}

// @page size: a keyword (a size, an orientation or both) or one or two lengths; nothing for auto or what isn't read
export function pageRuleSize(value: string | undefined): { size?: PageSize; orientation?: 'portrait' | 'landscape' } {
  const parts = (value ?? '').toLowerCase().split(/\s+/).filter(Boolean)
  const out: { size?: PageSize; orientation?: 'portrait' | 'landscape' } = {}
  const lengths: number[] = []
  for (const part of parts) {
    if (part === 'landscape' || part === 'portrait') out.orientation = part
    else if (SIZE_KEYWORDS[part]) { const [width, height] = SIZE_KEYWORDS[part]!; out.size = { width, height } }
    else {
      const pt = lengthPt(part)
      if (pt === null || pt <= 0) return {}
      lengths.push(pt)
    }
  }
  if (lengths.length) out.size = { width: lengths[0]!, height: lengths[1] ?? lengths[0]! }
  return out
}

// @page's margins in pt, a percentage of the paper's width (left, right) or height (top, bottom); none given is 0
export function pageRuleMargins(decls: PageDecls, paper: { width: number; height: number }): PageMargins | undefined {
  const side = (prop: string, of: number) => Math.max(0, lengthPt(decls[prop] ?? '0', of) ?? 0)
  if (!PAGE_PROPS.slice(1).some(p => decls[p])) return undefined
  return { top: side('margin-top', paper.height), right: side('margin-right', paper.width), bottom: side('margin-bottom', paper.height), left: side('margin-left', paper.width) }
}

export interface PageArea { x: number; y: number; width: number; height: number }

// Chrome's page area under margins, in pt: the layout page less them rounded up to whole px, placed at them rounded
// to whole px
export function pageArea(paper: { width: number; height: number }, m: PageMargins | undefined): PageArea {
  const layout = layoutSize(paper)
  if (!m) return { x: 0, y: 0, ...layout }
  const side = (whole: number, a: number, b: number) => Math.ceil((whole - a - b) * PX_PER_PT - 1e-6) / PX_PER_PT
  return {
    x: Math.round(m.left * PX_PER_PT) / PX_PER_PT, y: Math.round(m.top * PX_PER_PT) / PX_PER_PT,
    width: side(layout.width, m.left, m.right), height: side(layout.height, m.top, m.bottom),
  }
}

export interface PageBox {
  paper:  { width: number; height: number }
  margin: PageMargins | undefined
  area:   PageArea
  // where the page area's bands end: the area's foot, or the bottom margin's top where that's higher
  bottom: number
}

// The paper, margins and page area of an export or preview: what the caller passes wins over the template's @page, size
// and orientation each on its own, as in Chrome's print
export function pageBox(config: PageConfig, page: PageDecls): PageBox {
  const ruled  = pageRuleSize(page['size'])
  const paper  = resolvePageSize(config.size ?? ruled.size, config.orientation ?? ruled.orientation)
  const margin = config.margin ?? pageRuleMargins(page, paper)
  if (margin && Math.min(paper.width - margin.left - margin.right, paper.height - margin.top - margin.bottom) < MIN_PAGE_PT) {
    const sides = [margin.top, margin.right, margin.bottom, margin.left].map(v => +v.toFixed(2)).join(', ')
    throw new PdfError('margins-too-large', `[daeepdf] The margins (${sides}pt) leave no room for content on a ${+paper.width.toFixed(2)} x ${+paper.height.toFixed(2)}pt page.`)
  }
  const area = pageArea(paper, margin)
  return { paper, margin, area, bottom: Math.min(area.y + area.height, paper.height - (margin?.bottom ?? 0)) }
}
