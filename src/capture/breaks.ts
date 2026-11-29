// The page breaks: marked spacers in the laid-out container, so the browser reflows the real layout, all reverted by
// undoPageBreaks, as fromDOM may be given the caller's live element
import { restoreStyleAttr, inlineComputedStyle, isFlexOrGrid, isBlockContainer, isStandIn, BREAK_ATTR, MAX_PAGES } from './types.js'
import { isTransparentColor } from './css/css.js'
import { defaultSummary, shownChildren } from './walk.js'
import { canvasBox, canvasSource, standIns } from './pagecanvas.js'
import { ExportReport } from '../shared/index.js'

const MARGIN_ATTR = 'data-tpdf-break-margin'
// Every fix lays the document out again, so fixes are bounded by its pages: plain text needs one a page
const MAX_FIXES   = 300
const FIXES_PER_PAGE = 30
// A thead or tfoot of more elements isn't repeated, and a document's repeats clone at most MAX_HEADER_CLONES in all:
// every later fix lays the clones out again
const MAX_HEADER_ELEMENTS = 200
const MAX_HEADER_CLONES   = 10000

interface Violation {
  top:  number
  fix:  () => boolean
}

// What a walk measured of a box, from the container's top: its top and bottom, how low its subtree reaches, and the run
// of its first children it found wholly above the settled line, up to `from` (its top `at`)
interface Seen { top: number; bottom: number; sub: number; lead?: { from: Element; at: number; settled: number; sub: number } | undefined }
// what a walk returns for a box in the flow it leaves out, more than a page below the topmost violation found
const PAST = Number.MAX_VALUE

function isOutOfFlow(cs: CSSStyleDeclaration): boolean {
  return cs.position === 'absolute' || cs.position === 'fixed'
}

// the forced page breaks; legacy page-break-*: always already computes to page
const FORCED_BREAKS = new Set(['page', 'left', 'right', 'recto', 'verso'])

function wantsBreakBefore(cs: CSSStyleDeclaration): boolean {
  return FORCED_BREAKS.has((cs as any).breakBefore)
}

function wantsBreakAfter(cs: CSSStyleDeclaration): boolean {
  return FORCED_BREAKS.has((cs as any).breakAfter)
}

// Forced breaks fall between block-level boxes in flow (CSS Fragmentation 3), and Chrome's print takes no other's: not
// an inline-level box's, a float's or display: contents' (a table cell's falls at its row: breakingRow)
const BLOCK_LEVEL = /^(block|list-item|flow-root|table|flex|grid|-webkit-box|table-(row|row-group|header-group|footer-group|caption))(\s|$)/
const takesForcedBreak = (cs: CSSStyleDeclaration): boolean => BLOCK_LEVEL.test(cs.display) && cs.cssFloat === 'none'

function avoidsBreakInside(cs: CSSStyleDeclaration): boolean {
  const v = (cs as any).breakInside
  return v === 'avoid' || v === 'avoid-page'
}

const REPLACED_TAGS = new Set(['IMG', 'CANVAS', 'SVG'])
const ATOMIC_TAGS   = new Set([...REPLACED_TAGS, 'TR'])

// Pushed whole when crossing a boundary, as browser print does. One too tall to move is entered instead; only replaced
// elements and writing-mode roots are true leaves.
function isAtomic(el: Element, cs: CSSStyleDeclaration): boolean {
  return ATOMIC_TAGS.has(el.tagName.toUpperCase()) || avoidsBreakInside(cs) || isWritingModeRoot(el, cs)
}

// A box in a writing mode other than its parent box's, which Blink doesn't break inside (LayoutBox::IsMonolithic):
// Chrome's print moves it whole, or slices it across pages. shortcut: a table cell's is left to its row
function isWritingModeRoot(el: Element, cs: CSSStyleDeclaration): boolean {
  if (cs.display === 'contents' || cs.display.startsWith('table-')) return false
  let parent = el.parentElement
  while (parent && getComputedStyle(parent).display === 'contents') parent = parent.parentElement
  return !!parent && getComputedStyle(parent).writingMode !== cs.writingMode
}

// A sibling spacer between flex/grid children becomes an item of its own and
// moves nothing, except down a flex column.
function siblingSpacerMoves(parent: Element): boolean {
  const cs = getComputedStyle(parent)
  if (!isFlexOrGrid(cs.display)) return true
  return cs.display.endsWith('flex') && cs.flexDirection.startsWith('column')
}

function pushHeight(top: number, containerTop: number, pageHPx: number): number {
  const rel = top - containerTop
  const next = (Math.floor(rel / pageHPx) + 1) * pageHPx
  return next - rel
}

// How far past a page's end a box or line may end and still fit: Chrome moves whatever ends past it by a layout unit
// (1/64 px), so only a rounding's worth more. A top keeps 0.5px of slack, for where a push lands.
const SLACK = 1 / 32

// A spacer sets the author's styles aside, so no rule for rows, cells, divs or spans paints the gap (Chrome's print
// leaves it blank) or resizes it; its height is a later declaration, so it stands
const SPACER = 'all:revert!important;visibility:hidden!important;'

// a spacer row, told apart from the header and footer rows a break repeats, which carry the author's cells; a junction
// row is the spacer between a repeated collapsed header and the row below it, where the two meet
export const isSpacerRow = (el: Element): boolean => /^(spacer|junction|join)$/.test(el.getAttribute(BREAK_ATTR) ?? '')
export const isJunctionRow = (el: Element): boolean => el.getAttribute(BREAK_ATTR) === 'junction'
// the spacer between a body row and the repeated collapsed footer below it, which meet at its bottom
export const isJoinRow = (el: Element): boolean => el.getAttribute(BREAK_ATTR) === 'join'

// the thead or tfoot a row a break repeats stands for, which it is marked with; null for any other row
export function repeatedFrom(row: Element): HTMLTableSectionElement | null {
  const from = row.getAttribute(BREAK_ATTR), table = row.closest('table')
  return from === 'thead' ? table?.tHead ?? null : from === 'tfoot' ? table?.tFoot ?? null : null
}

function makeSpacer(doc: Document, forTag: string, heightPx: number): Element {
  if (forTag === 'TR') {
    const tr = doc.createElement('tr')
    tr.setAttribute(BREAK_ATTR, 'spacer')
    tr.style.cssText = SPACER
    const td = doc.createElement('td')
    td.colSpan = 100
    td.style.cssText = `${SPACER}padding:0!important;height:${heightPx}px!important`
    tr.appendChild(td)
    return tr
  }
  const div = doc.createElement('div')
  div.setAttribute(BREAK_ATTR, '')
  div.style.cssText = `${SPACER}height:${heightPx}px!important`
  return div
}

// How far a spacer row lifted the bottom of the body row above it by hiding its border, which tableborders.ts puts back
const HELD_ATTR = 'data-tpdf-break-held'
export const heldAbove = (spacer: Element): number => parseFloat(spacer.getAttribute(HELD_ATTR) ?? '') || 0

// A spacer row before `tr` at a page break. In a collapsed table its hidden top takes the body row above's border out
// of the layout, so no space is lost to it, and its bottom gives `tr` its half of the one they share, as Chrome's print
function gapRow(tr: Element, h: number): HTMLElement {
  const table = tr.closest('table'), collapsed = !!table && getComputedStyle(table).borderCollapse === 'collapse'
  let above = collapsed ? tr.previousElementSibling ?? (tr.parentElement !== table ? tr.parentElement!.previousElementSibling?.lastElementChild : null) : null
  while (above && getComputedStyle(above).display === 'none') above = above.previousElementSibling
  if (above?.hasAttribute(BREAK_ATTR) || (above && getComputedStyle(above).display !== 'table-row')) above = null
  const bottom = above?.getBoundingClientRect().bottom ?? 0
  const spacer = makeSpacer(tr.ownerDocument, 'TR', h) as HTMLElement
  tr.before(spacer)
  if (!collapsed) return spacer
  const cell = spacer.firstElementChild as HTMLElement
  if (above) {
    cell.style.setProperty('border-top', 'hidden', 'important')
    spacer.setAttribute(HELD_ATTR, `${bottom - above.getBoundingClientRect().bottom}`)
  }
  shareAbove(cell, tr)
  return spacer
}

const shownRow = (row: Element) => !row.hasAttribute(BREAK_ATTR) && getComputedStyle(row).display === 'table-row'
const bodyRows = (table: HTMLTableElement) => Array.from(table.rows).filter(row => BODY.test(row.parentElement!.tagName) && shownRow(row))

// The body row in flow above `tr`, across a break's rows and into the row group before
function rowAbove(tr: Element): Element | null {
  const section = tr.parentElement!
  const above = asRow(firstInFlow(tr.previousSibling, true)) ??
    (section !== tr.closest('table') ? asRow(firstInFlow(section.previousElementSibling?.lastChild ?? null, true)) : null)
  return above && getComputedStyle(above).display === 'table-row' ? above : null
}

// The widest of these sides of boxes, a collapsed table's border along them, a hidden or missing one counting none
function sideWidth(sides: Array<[Element | null | undefined, 'top' | 'bottom']>): number {
  return Math.max(0, ...sides.filter(([box]) => !!box).map(([box, side]) => {
    const s = getComputedStyle(box!)
    return /^(none|hidden)$/.test(s.getPropertyValue(`border-${side}-style`)) ? 0 : parseFloat(s.getPropertyValue(`border-${side}-width`)) || 0
  }))
}

const withCells = (row: Element | null | undefined, side: 'top' | 'bottom'): Array<[Element, 'top' | 'bottom']> =>
  row ? [row, ...Array.from(row.children)].map(box => [box, side]) : []

// `tr`'s half of the border it shares with the body row above it across a break, from the widest on that row's bottom,
// as the bottom of the spacer or junction row (`cell`) right above it
function shareAbove(cell: HTMLElement, tr: Element): void {
  const above = rowAbove(tr)
  const w = sideWidth(withCells(above, 'bottom'))
  if (w) cell.style.setProperty('border-bottom', `${w}px solid transparent`, 'important')
}

// Above a repeated collapsed footer's first clone, Chrome's print lays out the row's half of the border it shares
// with `tr`, then the footer's half of its top: a join row holds the first, the clone's cells' padding the second
function footJoin(first: HTMLTableRowElement, tr: Element): HTMLElement | null {
  const table = tr.closest('table') as HTMLTableElement, above = rowAbove(first)
  if (!above || getComputedStyle(table).borderCollapse !== 'collapse') return null
  const last = bodyRows(table).at(-1), foot = table.tFoot, footRow = Array.from(foot?.rows ?? []).find(shownRow)
  const shared = sideWidth([...withCells(above, 'bottom'), ...withCells(tr, 'top')])
  const own = sideWidth([...withCells(last, 'bottom'), [last?.parentElement !== table ? last?.parentElement : null, 'bottom'], [foot, 'top'], ...withCells(footRow, 'top')])
  const join = makeSpacer(tr.ownerDocument, 'TR', shared / 2) as HTMLElement
  join.setAttribute(BREAK_ATTR, 'join')
  for (const side of ['top', 'bottom']) (join.firstElementChild as HTMLElement).style.setProperty(`border-${side}`, 'hidden', 'important')
  first.before(join)
  for (const cell of Array.from(first.cells)) cell.style.setProperty('padding-top', `${(parseFloat(cell.style.paddingTop) || 0) + own / 2}px`, 'important')
  return join
}

// Pushes a target to the next page top, or to `to`, through set(h) (a spacer's height or a margin), then corrects once
// by its shortfall; a push that moves nothing is undone, one that lands a little off is left to a later pass.
function pushToPageTop(
  top: () => number, containerTop: number, pageHPx: number, set: (h: number) => void, undo: () => void, to?: number,
): boolean {
  const startTop = top()
  const h = to === undefined ? pushHeight(startTop, containerTop, pageHPx) : to - startTop
  // to a target, as far as a whole page: a forced break after an empty box at a page's top
  if (h <= 0.5 || h >= pageHPx + (to === undefined ? 0 : 1)) return false
  set(h)
  const moved = top() - startTop
  if (moved < 0.5 || 2 * h - moved <= 0.5) { undo(); return false }
  if (Math.abs(h - moved) > SLACK) set(2 * h - moved)
  return true
}

// Undoes what took `el` to a page's top after `from` (the spacers, repeated rows and split lines between them, and the
// margins cut up to el's first content), as the break falls before or inside `from` instead
function undoBetween(from: Element, el: Element): void {
  let end: Node = el
  for (let n = firstInFlow(el.firstChild); n; n = n.nodeType === Node.ELEMENT_NODE ? firstInFlow(n.firstChild) : null) end = n
  const walker = el.ownerDocument.createTreeWalker(el.ownerDocument.documentElement, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
  const spacers: Element[] = [], tails: Text[] = [], cut: Element[] = [], holds = from.contains(el)
  walker.currentNode = from
  for (let n = walker.nextNode(); n; n = n === end ? null : walker.nextNode()) {
    if (!holds && from.contains(n)) continue
    if (n.nodeType === Node.TEXT_NODE) { if (splitTails.has(n as Text)) tails.push(n as Text) }
    else if ((n as Element).hasAttribute(BREAK_ATTR)) spacers.push(n as Element)
    else if ((n as Element).hasAttribute(MARGIN_ATTR)) cut.push(n as Element)
  }
  for (const n of spacers) n.remove()
  for (const t of tails) mergeTail(t)
  for (const n of cut) restoreStyle(n)
}

function insertSpacer(node: Node, targetRect: () => DOMRect, containerTop: number, pageHPx: number, to?: number): boolean {
  const parent = node.parentNode
  if (!parent) return false
  // a spacer before a details' summary would lay out after it, in the details' content: the details moves, as Chrome
  // moves a box whose first content goes
  if ((parent as Element).localName === 'details' && (parent as Element).querySelector(':scope > summary') === node) {
    return insertSpacer(parent, () => (parent as Element).getBoundingClientRect(), containerTop, pageHPx, to)
  }
  if (node.nodeType === Node.ELEMENT_NODE && parent.nodeType === Node.ELEMENT_NODE
      && isFlexOrGrid(getComputedStyle(parent as Element).display)) {
    return pushByMargin(node as HTMLElement, () => targetRect().top, containerTop, pageHPx, to)
  }
  // a cell with no row starts an anonymous one: a spacer row pushes it, where a block would join that row as a cell
  const forTag = node.nodeType !== Node.ELEMENT_NODE ? '' : getComputedStyle(node as Element).display === 'table-cell' ? 'TR'
    : (node as Element).tagName.toUpperCase()
  let spacer: HTMLElement | null = null
  return pushToPageTop(() => targetRect().top, containerTop, pageHPx, h => {
    if (!spacer && forTag === 'TR') spacer = gapRow(node as Element, h)
    else if (!spacer) {
      spacer = makeSpacer(node.ownerDocument ?? document, forTag, h) as HTMLElement
      parent.insertBefore(spacer, node)
    } else (forTag === 'TR' ? spacer.firstElementChild as HTMLElement : spacer).style.setProperty('height', `${h}px`, 'important')
  }, () => spacer?.remove(), to)
}

// Pushes `el` by its margin-top, as a sibling spacer would become a flex or grid item (the row or line grows to fit, as
// in print), or a caption by its margin-bottom, moving the table under it. Inline !important beats author !important.
function pushByMargin(
  el: HTMLElement, top: () => number, containerTop: number, pageHPx: number, to?: number, side: 'top' | 'bottom' = 'top',
): boolean {
  const stashed = el.hasAttribute(MARGIN_ATTR)
  const base = parseFloat(getComputedStyle(el).getPropertyValue(`margin-${side}`)) || 0
  const apply = (px: number) => el.style.setProperty(`margin-${side}`, `${px}px`, 'important')
  const moved = pushToPageTop(top, containerTop, pageHPx, h => {
    if (!el.hasAttribute(MARGIN_ATTR)) el.setAttribute(MARGIN_ATTR, el.getAttribute('style') ?? '')
    apply(base + h)
  }, () => stashed ? apply(base) : restoreStyle(el), to)
  if (moved && side === 'top') addMargin(el, base)
  return moved
}

// Moves `el` up to `end`, a page's top in its top margin, as Chrome truncates margins at an unforced break: its margin
// set so its border box starts there, below `gapTop` (where the margins collapsing with it start), negative if need be
function truncateMargin(el: HTMLElement, end: number, gapTop: number): boolean {
  const stashed = el.hasAttribute(MARGIN_ATTR)
  const base = parseFloat(getComputedStyle(el).marginTop) || 0
  if (!stashed) el.setAttribute(MARGIN_ATTR, el.getAttribute('style') ?? '')
  const set = (px: number) => el.style.setProperty('margin-top', `${px}px`, 'important')
  set(0)
  const rest = el.getBoundingClientRect().top - gapTop, want = end - gapTop
  let margin = want >= rest ? want : want - rest
  for (let i = 0; i < 3; i++) {
    set(margin)
    const off = el.getBoundingClientRect().top - end
    if (Math.abs(off) <= SLACK) return true
    margin -= off
  }
  if (stashed) set(base)
  else restoreStyle(el)
  return false
}

// Whether a break between `prev` and `el` takes one of `values` (forced, or avoided): a break-after on prev or the last
// boxes it ends with, a break-before on el or the first boxes it starts with
function breakBetween(prev: Node | null, el: Element, values: Set<string>): boolean {
  for (let n: Node | null = prev; n?.nodeType === Node.ELEMENT_NODE; n = firstInFlow(n.lastChild, true)) if (values.has((getComputedStyle(n as Element) as any).breakAfter)) return true
  for (let n: Node | null = el; n?.nodeType === Node.ELEMENT_NODE; n = firstInFlow(n.firstChild)) if (values.has((getComputedStyle(n as Element) as any).breakBefore)) return true
  return false
}
const forcedBetween = (prev: Node | null, el: Element): boolean => breakBetween(prev, el, FORCED_BREAKS)
const AVOID_BREAKS = new Set(['avoid', 'avoid-page'])

// A page's end above a block box's content: in its top margin after another box, the margin is truncated; under its
// parent's border or padding, the parent moves whole (`whole`) unless it starts its page, which truncates the margin
type LeadBreak = { el: Element; end: number; gapTop: number; whole: boolean }
const isBlockFlow = (cs: CSSStyleDeclaration) => /^(block|list-item|flow-root)$/.test(cs.display)
const isBlockLevel = (cs: CSSStyleDeclaration) => /^(block|list-item|flow-root|flex|grid|table)$/.test(cs.display) && cs.cssFloat === 'none' && !isOutOfFlow(cs)

// Puts a forced break before `el` at `end`, where Chrome's print starts el's top margin, kept after a forced break: a
// spacer ends there, its negative margin cutting one past it. A flex or grid item goes down by its margin instead.
function breakAt(el: HTMLElement, end: number, containerTop: number, pageHPx: number): boolean {
  const parent = el.parentElement!, top = el.getBoundingClientRect().top
  if (isFlexOrGrid(getComputedStyle(parent).display)) {
    const margin = parseFloat(getComputedStyle(el).marginTop) || 0
    return top - margin < end - 0.5 && !el.hasAttribute(MARGIN_ATTR) &&
      pushByMargin(el, () => el.getBoundingClientRect().top - margin, containerTop, pageHPx, end)
  }
  const spacer = makeSpacer(el.ownerDocument, 'DIV', 1) as HTMLElement
  parent.insertBefore(spacer, el)
  // corrected as growing moves what it sits in: a middle- or bottom-aligned cell's content, until the content fills it
  for (let i = 0, h = 1; i < 4; i++) {
    const off = end - spacer.getBoundingClientRect().bottom
    if (Math.abs(off) <= 0.5) break
    h += off
    spacer.style.setProperty('height', `${Math.max(1, h)}px`, 'important')
    spacer.style.setProperty('margin-top', `${Math.min(0, h - 1)}px`, 'important')
  }
  if (Math.abs(el.getBoundingClientRect().top - top) >= 0.5) return true
  spacer.remove()
  return false
}

// The style attribute pushByMargin or freezeRow stashed ('' for none), put back through the attribute, not cssText, so
// the caller's own serialization survives
function restoreStyle(el: Element): void {
  added.delete(el)
  const original = el.getAttribute(MARGIN_ATTR) ?? ''
  el.removeAttribute(MARGIN_ATTR)
  restoreStyleAttr(el, original || null)
}

// Plain <tr>s, since a real <thead> is hoisted (CSS 2.1 §17.5.2); as in Chrome's print, empty rows and groups over a
// quarter page don't repeat; a collapsed header keeps `room`, its offset below its table's top, above it on each page
interface Repeat { rows: DocumentFragment; height: number; size: number; gap: number; room?: number }

function groupRows(section: HTMLTableSectionElement, pageHPx: number): Repeat | null {
  const height = section.getBoundingClientRect().height
  if (height > pageHPx / 4) return null
  const frag = section.ownerDocument.createDocumentFragment()
  const group = getComputedStyle(section)
  const rows = Array.from(section.rows), shown = rows.map(row => row.getBoundingClientRect().height > 0)
  let elements = 0
  for (const [r, row] of rows.entries()) {
    if (!shown[r]) continue
    elements += row.getElementsByTagName('*').length + 1
    if (elements > MAX_HEADER_ELEMENTS) return null
    const clone = row.cloneNode(true) as HTMLTableRowElement
    clone.setAttribute(BREAK_ATTR, section.localName)
    inlineComputedStyle(getComputedStyle(row), clone)
    const rs = getComputedStyle(row)
    if (isTransparentColor(rs.backgroundColor)) {
      clone.style.setProperty('background-color', group.backgroundColor, 'important')
    }
    if (rs.backgroundImage === 'none') clone.style.setProperty('background-image', group.backgroundImage, 'important')
    Array.from(row.cells).forEach((cell, i) => {
      inlineComputedStyle(getComputedStyle(cell), clone.cells[i]!)
      // as the browser ends a span with its section (rowspan 0 runs to its end), a clone's ends with the clones
      if (cell.rowSpan !== 1) clone.cells[i]!.rowSpan = shown.slice(r, cell.rowSpan ? r + cell.rowSpan : undefined).filter(Boolean).length
    })
    frag.appendChild(clone)
  }
  // a collapsed group's own borders reach the clones in tableborders.ts, which resolves them as the group's rows
  const table = section.parentElement as HTMLTableElement, ts = getComputedStyle(table)
  const gap = ts.borderCollapse === 'collapse' ? 0 : parseFloat(ts.borderSpacing.split(' ').at(-1)!) || 0
  if (!elements) return null
  const repeat: Repeat = { rows: frag, height, size: elements, gap }
  if (ts.borderCollapse === 'collapse' && section === table.tHead) {
    // the table's own top border (half the widest along its top), from the top of its grid: below a caption above it
    const caption = table.caption, cs = caption && getComputedStyle(caption)
    const top = cs && cs.display !== 'none' && cs.captionSide !== 'bottom' ? caption!.getBoundingClientRect().bottom + parseFloat(cs.marginBottom)
      : table.getBoundingClientRect().top
    repeat.room = rows[shown.indexOf(true)]!.getBoundingClientRect().top - top
  }
  return repeat
}

// The room a row a page's end splits keeps clear around it (`end`), for its table's footer above and header below, and
// whether the row grew by it yet
interface Band { end: number; top: number; bottom: number; held?: boolean }

// Each thead's and tfoot's repeated rows, how many elements the document's pushes may still clone, and each split row's
// bands and height without its breaks
interface RepeatedRows {
  groups: Map<Element, Repeat | null>; left: number; bands: Map<Element, Band[]>; heights: Map<Element, number>
  // each band's wrapper and its table, given what shows under it once the layout is settled (underlay)
  wraps: [HTMLElement, HTMLTableElement][]
}

function repeatOf(section: HTMLTableSectionElement | null | undefined, repeats: RepeatedRows, pageHPx: number): Repeat | null {
  if (!section) return null
  if (!repeats.groups.has(section)) repeats.groups.set(section, groupRows(section, pageHPx))
  return repeats.groups.get(section)!
}

const BODY = /^(tbody|table)$/i

// Chrome's print ends each page a table breaks from with its tfoot, right after the last row: a body row leaving it no
// room is pushed and the footer takes its place, or, as the table's first row, moves the whole table along
function footerRoom(
  tr: Element, rect: DOMRect, containerTop: number, pageHPx: number, repeats: RepeatedRows, pushing = false,
): { footer: Repeat | null; table: Element | null } | null {
  const section = tr.parentElement
  if (!section || !BODY.test(section.tagName)) return null
  const table = (section.tagName.toUpperCase() === 'TABLE' ? section : section.parentElement) as HTMLTableElement | null
  const footer = repeatOf(table?.tFoot, repeats, pageHPx)
  if (!table || !footer) return null
  const page = Math.floor((rect.top - containerTop + 0.5) / pageHPx)
  const end = containerTop + (page + 1) * pageHPx
  // the walk looks for rows leaving no room; a push places the footer either way
  if (rect.bottom + footer.gap + footer.height <= end + SLACK && !pushing) return null
  let above = tr.previousElementSibling ?? section.previousElementSibling?.lastElementChild
  while (above && !above.hasAttribute(BREAK_ATTR) && !above.getBoundingClientRect().height) above = above.previousElementSibling
  if (above?.tagName.toUpperCase() === 'TR' && BODY.test(above.parentElement!.tagName)) {
    // after the rows a push left, this row starts its page: no footer goes before it
    const fits = !above.hasAttribute(BREAK_ATTR) && above.getBoundingClientRect().top - containerTop > page * pageHPx - 0.5 &&
      rect.top + footer.height <= end + SLACK
    return { footer: fits ? footer : null, table: null }
  }
  // moving helps only when the table's start, this row and the footer fit a page
  const start = table.getBoundingClientRect().top
  return { footer: null, table: rect.bottom - start + footer.gap + footer.height <= pageHPx ? table : null }
}

// A spacer row costs its table's border-spacing too, so it can't push a row by less than that: an empty one pushes the
// row just past the boundary instead
function pushPast(tr: Element, rect: () => DOMRect, end: number): boolean {
  if (splitBefore(tr, rect, end)) return true
  const spacer = gapRow(tr, 0)
  if (rect().top > end - 0.5) return true
  spacer.remove()
  return false
}

// A row group split by the break pass, and the hidden row keeping its rows' parity
const SPLIT_ATTR = 'data-tpdf-break-split'

// For a push under a gap row's border spacing: an empty row group before the row takes the room, as groups add no
// spacing, the rows' new group keeping their parity. shortcut: structural selectors see the split; upgrade if one bites
function splitBefore(tr: Element, rect: () => DOMRect, end: number): boolean {
  const group = tr.parentElement!, doc = tr.ownerDocument
  if (getComputedStyle(group).display !== 'table-row-group') return false
  const gap = doc.createElement('tbody')
  gap.setAttribute(BREAK_ATTR, '')
  gap.style.cssText = `${SPACER}display:table-row-group!important;height:0px!important`
  if (tr.previousElementSibling) {
    const rest = group.cloneNode(false) as HTMLElement, before = Array.from(group.children).indexOf(tr)
    rest.setAttribute(SPLIT_ATTR, '')
    if (before % 2) {
      const partner = doc.createElement('tr')
      partner.setAttribute(SPLIT_ATTR, '')
      partner.style.display = 'none'
      rest.append(partner)
    }
    const moving: ChildNode[] = []
    for (let n: ChildNode | null = tr; n; n = n.nextSibling) moving.push(n)
    rest.append(...moving)
    group.after(gap, rest)
  } else group.before(gap)
  for (let i = 0, h = 0; i < 4; i++) {
    const off = end - rect().top
    if (Math.abs(off) <= SLACK) return true
    h = Math.max(0, h + off)
    gap.style.setProperty('height', `${h}px`, 'important')
  }
  if (Math.abs(end - rect().top) <= 0.5) return true
  gap.remove()
  unsplit(tr.parentElement!)
  return false
}

// A copy of a box a multi-column split cut, holding the rest of it, which merges back into the box before it
const COLUMNS_ATTR = 'data-tpdf-break-columns'

// Columns filled to the end, as Chrome's print fragments them, the overflow moved into a sliced copy on the next page.
// shortcut: horizontal writing only; column-span, counters and ::first-letter act as on a new box
function splitColumns(box: HTMLElement, end: number): boolean {
  const cs = getComputedStyle(box), rect = box.getBoundingClientRect(), top = rect.top + parseFloat(cs.borderTopWidth) + parseFloat(cs.paddingTop)
  if (!cs.writingMode.startsWith('horizontal') || end - top < 1) return false
  const rest = box.cloneNode(false) as HTMLElement
  slice(box, 'bottom')
  box.style.setProperty('box-sizing', 'content-box', 'important')
  box.style.setProperty('height', `${end - top}px`, 'important')
  box.style.setProperty('column-fill', 'auto', 'important')
  const at = overflowAt(box, cs.direction === 'rtl')
  if (!at) { restoreStyle(box); return false }
  let moving = from(at.node.nodeType === Node.TEXT_NODE && at.offset ? (at.node as Text).splitText(at.offset) : at.node)
  if (at.offset && at.node.nodeType === Node.TEXT_NODE) splitTails.add(moving[0] as Text)
  for (let parent = moving[0]!.parentElement!; parent !== box; parent = parent.parentElement!) {
    const copy = parent.cloneNode(false) as HTMLElement
    slice(parent, 'bottom')
    copy.append(...moving)
    continues(copy, parent)
    moving = [copy, ...from(parent.nextSibling)]
  }
  rest.append(...moving)
  continues(rest, box)
  box.after(rest)
  return true
}

const from = (n: Node | null): ChildNode[] => { const out: ChildNode[] = []; for (; n; n = n.nextSibling) out.push(n as ChildNode); return out }

// Where `side` of a box a page's end cuts goes: none, as box-decoration-break: slice draws it
function slice(el: HTMLElement, side: 'top' | 'bottom'): void {
  if (!el.hasAttribute(MARGIN_ATTR)) el.setAttribute(MARGIN_ATTR, el.getAttribute('style') ?? '')
  for (const p of [`margin-${side}`, `padding-${side}`, `border-${side}-width`]) el.style.setProperty(p, '0px', 'important')
}

// A copy holding the rest of a cut box, its content moved in: its top sliced, its first line no first line, a list
// counting on from the box, a split item no new item
function continues(copy: HTMLElement, box: Element): void {
  copy.removeAttribute('id')
  copy.removeAttribute(MARGIN_ATTR)
  copy.setAttribute(COLUMNS_ATTR, '')
  for (const p of ['margin-top', 'padding-top', 'border-top-width', 'text-indent']) copy.style.setProperty(p, '0px', 'important')
  if (box instanceof box.ownerDocument.defaultView!.HTMLOListElement) {
    copy.setAttribute('start', String(box.start + box.querySelectorAll(':scope > li').length * (box.reversed ? -1 : 1)))
  }
  if (copy.localName === 'li') {
    copy.style.setProperty('list-style-type', 'none', 'important')
    copy.style.setProperty('counter-increment', 'list-item 0', 'important')
  }
}

// The first content of a multi-column box that its columns can't hold, laid in a column past its last (past its left
// edge, right to left): a node, or an offset into a text node
function overflowAt(box: Element, rtl: boolean): { node: Node; offset: number } | null {
  const cs = getComputedStyle(box), r = box.getBoundingClientRect()
  const edge = rtl ? r.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft) : r.right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight)
  const past = (x: number) => rtl ? edge - x : x - edge
  const firstOver = (n: Node): number | null => {
    const range = n.ownerDocument!.createRange()
    range.selectNodeContents(n)
    const first = (i: number) => { range.setStart(n, i); const q = range.getClientRects()[0]; return !!q && past((q.left + q.right) / 2) > 0 }
    let lo = 0, hi = (n as Text).length
    while (lo < hi) { const mid = (lo + hi) >> 1; if (first(mid)) hi = mid; else lo = mid + 1 }
    return lo < (n as Text).length ? lo : null
  }
  const walk = (parent: Node): { node: Node; offset: number } | null => {
    for (let n = parent.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === Node.TEXT_NODE) {
        const i = (n.textContent ?? '').trim() ? firstOver(n) : null
        if (i !== null) return { node: n, offset: i }
        continue
      }
      if (n.nodeType !== Node.ELEMENT_NODE || n.nodeName === 'BR') continue
      const el = n as Element, ecs = getComputedStyle(el), b = el.getBoundingClientRect()
      if (ecs.display === 'none' || isOutOfFlow(ecs) || past(rtl ? b.left : b.right) <= 0.5) continue
      if (past(rtl ? b.right : b.left) >= -0.5 || isAtomic(el, ecs) || /^inline-|^(flex|grid|table)$/.test(ecs.display)) return { node: el, offset: 0 }
      const inner = walk(el)
      if (inner) return inner
    }
    return null
  }
  return walk(box)
}

function unsplit(rest: Element): void {
  if (!rest.hasAttribute(SPLIT_ATTR)) return
  rest.querySelector(`:scope > tr[${SPLIT_ATTR}]`)?.remove()
  rest.previousElementSibling!.append(...Array.from(rest.childNodes))
  rest.remove()
}

// A cell cut at a page break keeps its rowspan and style attributes here, as JSON, for undoPageBreaks
const SPAN_ATTR = 'data-tpdf-break-span'

// So rows a push puts before `tr` fall outside every span (else later cells move a column), each cell spanning into it
// is cut there, a placeholder carrying the span on; returns the undo, or the top cell's row where a cut won't hold
function splitSpans(tr: Element, end: number): (() => void) | Element {
  const top = tr.getBoundingClientRect().top
  const rtl = getComputedStyle(tr.closest('table') ?? tr).direction === 'rtl'
  const start = (r: DOMRect) => rtl ? -r.right : r.left
  const spanning: Array<{ cell: HTMLTableCellElement; at: number }> = []
  for (const cell of Array.from(tr.parentElement!.querySelectorAll<HTMLTableCellElement>(':scope > tr > :is(td, th)[rowspan]'))) {
    if (tr.compareDocumentPosition(cell) & Node.DOCUMENT_POSITION_FOLLOWING) break
    const r = cell.getBoundingClientRect()
    if (cell.rowSpan !== 1 && r.top < top - 0.5 && r.bottom > top + 0.5) spanning.push({ cell, at: start(r) })
  }
  if (!spanning.length) return () => {}
  // in document order, so the first starts in the topmost row
  const first = spanning[0]!.cell.parentElement!
  const own = Array.from(tr.children).filter(c => c.getClientRects().length).map(c => ({ c, at: start(c.getBoundingClientRect()) }))
  const undo: Array<() => void> = [], placed: Array<{ ph: Element; at: number }> = []
  for (const { cell, at } of spanning.sort((a, b) => a.at - b.at)) {
    // the rows it spans above `tr`, as the browser counts them
    let above = 0
    for (let row: Element | null = cell.parentElement; row && row !== tr; row = row.nextElementSibling) {
      if (getComputedStyle(row).display !== 'none') above++
    }
    const ph = tr.ownerDocument.createElement(cell.localName) as HTMLTableCellElement
    ph.setAttribute(BREAK_ATTR, '')
    inlineComputedStyle(getComputedStyle(cell), ph)
    for (const [prop, value] of [['height', 'auto'], ['padding-top', '0'], ['padding-bottom', '0'], ['border-top-style', 'none']]) {
      ph.style.setProperty(prop!, value!, 'important')
    }
    ph.colSpan = cell.colSpan
    ph.rowSpan = cell.rowSpan && cell.rowSpan - above
    // empty of the author's generated content too, which stays with the cell; the rule travels with the placeholder
    ph.append(Object.assign(tr.ownerDocument.createElement('style'), {
      textContent: `:is(td,th)[${BREAK_ATTR}]::before,:is(td,th)[${BREAK_ATTR}]::after{content:none!important}`,
    }))
    tr.insertBefore(ph, own.find(o => o.at > at + 0.5)?.c ?? null)
    placed.push({ ph, at })
    const rowspan = cell.getAttribute('rowspan')!, style = cell.getAttribute('style')
    const stash = !cell.hasAttribute(BREAK_ATTR) && !cell.hasAttribute(SPAN_ATTR)
    // the author's style, which freezeRow may have stashed already
    if (stash) cell.setAttribute(SPAN_ATTR, JSON.stringify([rowspan, cell.hasAttribute(MARGIN_ATTR) ? cell.getAttribute(MARGIN_ATTR) || null : style]))
    cell.rowSpan = above
    cell.style.setProperty('border-bottom-style', 'none', 'important')
    undo.push(() => {
      ph.remove()
      cell.setAttribute('rowspan', rowspan)
      restoreStyleAttr(cell, style)
      if (stash) cell.removeAttribute(SPAN_ATTR)
    })
  }
  const revert = () => undo.forEach(u => u())
  if (tr.getBoundingClientRect().top <= Math.max(top, end - 0.5) &&
    placed.every(({ ph, at }) => Math.abs(start(ph.getBoundingClientRect()) - at) <= 0.5)) return revert
  revert()
  return first
}

function spanningInto(row: HTMLTableRowElement): HTMLTableCellElement[] {
  const top = row.getBoundingClientRect().top
  return Array.from(row.parentElement!.querySelectorAll<HTMLTableCellElement>(':scope > tr > :is(td, th)[rowspan]')).filter(c =>
    c.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING && c.parentElement !== row && c.getBoundingClientRect().bottom > top + 0.5)
}

const isAligned = (cell: Element) => /^(middle|bottom)$/.test(getComputedStyle(cell).verticalAlign)

// The cells of a row a page's end splits whose content Chrome's print places by vertical-align: the row's middle- and
// bottom-aligned cells, and those spanning into it from above
function alignedCells(row: HTMLTableRowElement): HTMLTableCellElement[] {
  return [...Array.from(row.cells), ...spanningInto(row)].filter(isAligned)
}

// Whether Chrome's print splits a body row a page's end cuts at `end` rather than moving it whole: each cell the end
// cuts keeps its first content above it, the row's own middle- and bottom-aligned cells topped as a split row has them
function rowSplits(row: HTMLTableRowElement, end: number, pageHPx: number): boolean {
  if (avoidsBreakInside(getComputedStyle(row)) || row.getBoundingClientRect().top >= end - 0.5) return false
  const topped = Array.from(row.cells).filter(isAligned), styles = topped.map(c => c.getAttribute('style'))
  topped.forEach(c => c.style.setProperty('vertical-align', 'top', 'important'))
  const splits = [...Array.from(row.cells), ...spanningInto(row)].every(c => {
    const r = c.getBoundingClientRect(), cs = getComputedStyle(c)
    // a break can't fall in a cell's padding or border
    return r.bottom <= end + SLACK || (r.bottom - parseFloat(cs.paddingBottom) - parseFloat(cs.borderBottomWidth) > end + SLACK && keepsFirst(c, end, pageHPx))
  })
  topped.forEach((c, i) => restoreStyleAttr(c, styles[i]!))
  return splits
}

// Whether a box keeps its first content above `end`: all of its first run's lines or as many as orphans ask, else its
// first block's (a monolithic one whole, a row split or whole); an empty box keeps its top
function keepsFirst(box: Element, end: number, pageHPx: number): boolean {
  const first = blockRuns(box).runs[0]!
  if (first.length) {
    const lines = linesOf(first), kept = lines.filter(l => l.bottom <= end + SLACK).length
    return kept === lines.length || kept >= keepTogether(getComputedStyle(box)).orphans
  }
  for (let n = box.firstChild; n; n = n.nextSibling) {
    if (n.nodeType !== Node.ELEMENT_NODE || (n as Element).hasAttribute(BREAK_ATTR)) continue
    const el = n as Element, cs = getComputedStyle(el), r = el.getBoundingClientRect()
    // with no line before it, an inline box is empty
    if (cs.display === 'none' || cs.display.startsWith('inline') || isOutOfFlow(cs) || cs.cssFloat !== 'none' || (r.height < 0.5 && cs.display !== 'contents')) continue
    if (el.tagName.toUpperCase() === 'TR') return r.bottom <= end + SLACK || rowSplits(el as HTMLTableRowElement, end, pageHPx)
    if (isAtomic(el, cs)) return r.bottom <= end + SLACK || (r.height >= pageHPx && r.top < end - 0.5)
    return keepsFirst(el, end, pageHPx)
  }
  const r = box.getBoundingClientRect()
  return r.height < 0.5 || r.top < end - 0.5
}

// Breaks growing the row leave its cells' content where Chrome's print puts it: each top-aligned (style saved) under a
// spacer its offset tall, aligned above `end` if the row fits there, else topped; a multi-row span stays put
function freezeRow(row: HTMLTableRowElement, cells: HTMLTableCellElement[], end: number): boolean {
  const align = cells.map(c => getComputedStyle(c).verticalAlign === 'middle' ? 0.5 : 1)
  const probes = cells.map(c => { const p = makeSpacer(row.ownerDocument, 'DIV', 0) as HTMLElement; c.prepend(p); return p })
  const breaks = breaksIn(row, probes)
  const { top, height, at } = unbroken(breaks, () => ({ ...row.getBoundingClientRect().toJSON(), at: probes.map(p => p.getBoundingClientRect().top) }))
  for (const c of cells) {
    if (!c.hasAttribute(MARGIN_ATTR)) c.setAttribute(MARGIN_ATTR, c.getAttribute('style') ?? '')
    c.style.setProperty('vertical-align', 'top', 'important')
  }
  const fits = height <= end - top + 0.5
  cells.forEach((c, i) => {
    const offset = at[i]! - probes[i]!.getBoundingClientRect().top
    const own = c.parentElement === row && c.rowSpan === 1
    const h = !own ? offset : fits && !breaks.some(b => c.contains(b)) ? offset + (end - top - height) * align[i]! : 0
    probes[i]!.style.setProperty('height', `${Math.max(0, h)}px`, 'important')
  })
  return true
}

// What the pass added to an item's top margin, moving it or holding it: a row lies where its author's margins put it
let added = new Map<Element, number>()
const addMargin = (el: Element, base: number) => added.set(el, (added.get(el) ?? 0) + (parseFloat(getComputedStyle(el).marginTop) || 0) - base)

// A flex or grid container's in-flow items by row, top to bottom: items whose margin boxes overlap down the page share
// one, as a flex line's or a grid row's do, so a column flex's items each lie in their own
interface ItemRow { top: number; bottom: number; items: { el: HTMLElement; top: number }[] }
function itemRows(container: Element): ItemRow[] {
  const items = Array.from(container.children).flatMap(el => {
    const cs = getComputedStyle(el)
    if (el.hasAttribute(BREAK_ATTR) || cs.display === 'none' || isOutOfFlow(cs)) return []
    const r = el.getBoundingClientRect(), margin = (parseFloat(cs.marginTop) || 0) - (added.get(el) ?? 0)
    return [{ el: el as HTMLElement, top: r.top - margin, bottom: r.bottom + (parseFloat(cs.marginBottom) || 0) }]
  }).sort((a, b) => a.top - b.top)
  const rows: ItemRow[] = []
  for (const it of items) {
    const row = rows.at(-1)
    if (row && it.top < row.bottom - 0.5) { row.items.push(it); row.bottom = Math.max(row.bottom, it.bottom) }
    else rows.push({ top: it.top, bottom: it.bottom, items: [it] })
  }
  return rows
}

// Whether an item a page's end cuts at `end` keeps its first content above it, as a table cell does; a monolithic one
// can't, unless taller than a page
function itemKeepsFirst(el: Element, end: number, pageHPx: number): boolean {
  const r = el.getBoundingClientRect()
  return isAtomic(el, getComputedStyle(el)) ? r.bottom <= end + SLACK || (r.height >= pageHPx && r.top < end - 0.5) : keepsFirst(el, end, pageHPx)
}

// Moves a row's items together `by` px, up or down, by their top margins, as a flex line or a grid row moves: false,
// nothing changed, where it won't move so
function moveRow(row: ItemRow, by: number): boolean {
  const els = row.items.map(it => it.el), stashed = els.map(el => el.hasAttribute(MARGIN_ATTR))
  const bases = els.map(el => parseFloat(getComputedStyle(el).marginTop) || 0)
  const set = (d: number) => els.forEach((el, i) => {
    if (!el.hasAttribute(MARGIN_ATTR)) el.setAttribute(MARGIN_ATTR, el.getAttribute('style') ?? '')
    el.style.setProperty('margin-top', `${bases[i]! + d}px`, 'important')
  })
  const top = () => els[0]!.getBoundingClientRect().top, to = top() + by
  let d = by
  for (let i = 0; i < 4; i++) {
    set(d)
    const off = top() - to
    if (Math.abs(off) <= 0.5) { els.forEach((el, i) => addMargin(el, bases[i]!)); return true }
    d -= off
  }
  els.forEach((el, i) => stashed[i] ? el.style.setProperty('margin-top', `${bases[i]}px`, 'important') : restoreStyle(el))
  return false
}

// Holds a split row's items that its size places (centered, end-aligned) where they are as breaks grow it, as Chrome's
// print keeps them: aligned to the row's start (style saved), their top margins taking up their offsets
function holdItems(els: HTMLElement[]): boolean {
  for (const el of els) {
    const before = el.getBoundingClientRect().top, base = parseFloat(getComputedStyle(el).marginTop) || 0
    if (!el.hasAttribute(MARGIN_ATTR)) el.setAttribute(MARGIN_ATTR, el.getAttribute('style') ?? '')
    el.style.setProperty('align-self', 'start', 'important')
    el.style.setProperty('margin-top', `${base}px`, 'important')
    el.style.setProperty('margin-top', `${base + before - el.getBoundingClientRect().top}px`, 'important')
    addMargin(el, base)
  }
  return true
}

const isHeld = (el: HTMLElement) => el.style.getPropertyValue('align-self') === 'start' && el.style.getPropertyPriority('align-self') === 'important'

// An item placed by its row's size: aligned other than stretched, by its own align-self or its container's align-items
function sizePlaced(el: Element, container: CSSStyleDeclaration): boolean {
  const own = getComputedStyle(el).alignSelf
  return !/^(normal|stretch)$/.test(own === 'auto' ? container.alignItems : own)
}

const BACKGROUND = ['color', 'image', 'position', 'size', 'repeat', 'origin', 'clip', 'attachment', 'blend-mode'].map(p => `background-${p}`)

// As Chrome's print paints under a band's table where its rows don't: the page's white, a template's canvas or a root's
// background, then each box's down to the table, as copies on boxes where theirs are, so images fall where they do
function underlay(wrap: HTMLElement, table: HTMLTableElement, root: HTMLElement): void {
  const doc = wrap.ownerDocument, at = wrap.getBoundingClientRect()
  const layer = (s: CSSStyleDeclaration, box: DOMRect) => {
    const ghost = doc.createElement('div')
    ghost.setAttribute(BREAK_ATTR, '')
    ghost.style.cssText = `all:revert!important;position:absolute!important;box-sizing:border-box!important;margin:0!important;left:${box.left - at.left}px!important;` +
      `top:${box.top - at.top}px!important;width:${box.width}px!important;height:${box.height}px!important;border-style:solid!important;` +
      `border-color:transparent!important;border-width:${s.borderTopWidth} ${s.borderRightWidth} ${s.borderBottomWidth} ${s.borderLeftWidth}!important;` +
      `border-radius:${s.borderRadius}!important`
    for (const p of BACKGROUND) ghost.style.setProperty(p, s.getPropertyValue(p), 'important')
    return ghost
  }
  const layers: HTMLElement[] = [], stands = standIns(root), source = stands && canvasSource(stands.html, stands.body)
  if (source) layers.push(canvasBox(source, stands!.html, root, at, wrap))
  else if (!stands) layers.push(layer(getComputedStyle(root), root.getBoundingClientRect()))
  layers.forEach(l => l.setAttribute(BREAK_ATTR, ''))
  const boxes: Element[] = []
  for (let el: Element | null = table; el && el !== root; el = el.parentElement) boxes.unshift(el)
  for (const el of boxes) {
    const s = getComputedStyle(el)
    // html's background and body's taken with it are the canvas's
    if (el !== stands?.html && el !== source && !/^(contents|inline)$/.test(s.display)) layers.push(layer(s, el.getBoundingClientRect()))
  }
  wrap.prepend(...layers)
}

// Copies of a table's columns into a copy of it, which lays its cells out as the table does
function copyColumns(table: Element, t: HTMLElement): void {
  const styled = (from: Element) => { const to = from.cloneNode(false) as HTMLElement; inlineComputedStyle(getComputedStyle(from), to); return to }
  for (const col of Array.from(table.children).filter(k => /^(col|colgroup)$/i.test(k.localName))) {
    const c = t.appendChild(styled(col))
    for (const inner of Array.from(col.children)) c.appendChild(styled(inner))
  }
}

// Chrome's print starts a separated table's header repeated at a page's top less than a spacing below the row before,
// where no row can sit: a copy of the table holding it lies there out of flow, and the row moves below it (splitBefore)
function headerOver(tr: HTMLTableRowElement, end: number, header: Repeat, repeats: RepeatedRows): boolean {
  const table = tr.closest('table')!
  if (header.size > repeats.left || !splitBefore(tr, () => tr.getBoundingClientRect(), end + header.height + header.gap)) return false
  repeats.left -= header.size
  const doc = tr.ownerDocument, box = table.getBoundingClientRect(), wrap = doc.createElement('div')
  wrap.setAttribute(BREAK_ATTR, '')
  wrap.style.cssText = `all:revert!important;position:absolute!important;margin:0!important;left:0!important;top:0!important;width:${box.width}px!important`
  // out of flow in the row's first cell, so it goes where the table goes, as a band's copies do (bandAt)
  ;(tr.cells[0] ?? table).append(wrap)
  const t = wrap.appendChild(doc.createElement('table'))
  inlineComputedStyle(getComputedStyle(table), t)
  // the table's own box, its borders and background, is the one under it, which runs on past the page's top
  for (const [prop, value] of [['margin', '0'], ['height', 'auto'], ['background', 'none'], ['border-color', 'transparent'], ['box-shadow', 'none'], ['outline-style', 'none']]) {
    t.style.setProperty(prop!, value!, 'important')
  }
  copyColumns(table, t)
  const group = t.appendChild(doc.createElement('thead'))
  inlineComputedStyle(getComputedStyle(table.tHead!), group)
  group.style.setProperty('background', 'none', 'important')
  group.append(...Array.from(header.rows.cloneNode(true).childNodes))
  const at = wrap.getBoundingClientRect(), first = group.firstElementChild!.getBoundingClientRect().top
  wrap.style.setProperty('left', `${box.left - at.left}px`, 'important')
  wrap.style.setProperty('top', `${end - first}px`, 'important')
  return true
}

// Repeats the footer above `end` and the header below it around a row the page's end splits, as Chrome's print does, in
// copies of the table laid over the row on what shows under it; their room is the row's band, none once clones run out.
function bandAt(row: HTMLTableRowElement, end: number, repeats: RepeatedRows, pageHPx: number): Band {
  const bands = repeats.bands.get(row) ?? [], had = bands.find(b => Math.abs(b.end - end) < 1)
  if (had) return had
  const table = row.closest('table')!, header = repeatOf(table.tHead, repeats, pageHPx), footer = repeatOf(table.tFoot, repeats, pageHPx)
  const band = { end, top: end, bottom: end }
  repeats.bands.set(row, [...bands, band])
  const size = (header?.size ?? 0) + (footer?.size ?? 0)
  if (!size || size > repeats.left) return band
  repeats.left -= size
  const doc = row.ownerDocument, ts = getComputedStyle(table), box = table.getBoundingClientRect()
  const wrap = doc.createElement('div')
  wrap.setAttribute(BREAK_ATTR, '')
  wrap.style.cssText = `all:revert!important;position:absolute!important;margin:0!important;left:0!important;top:0!important;width:${box.width}px!important;overflow:hidden!important;background:white!important`
  repeats.wraps.push([wrap, table])
  // in the row's first cell, out of its flow, so it goes wherever the table goes (also as the root): out of flow
  // anywhere else in a table, Chrome still gives it a row or column, and a border spacing
  ;(row.cells[0] ?? table).append(wrap)
  // a copy of the table holding a group's rows in a copy of the group, under copies of its columns, so their borders
  // resolve as the in-table clones' do; open where the page's end cuts it
  const styled = (from: Element, to: HTMLElement) => { inlineComputedStyle(getComputedStyle(from), to); return to }
  const copy = (repeat: Repeat, section: HTMLTableSectionElement, cut: 'top' | 'bottom') => {
    const t = wrap.appendChild(doc.createElement('table'))
    inlineComputedStyle(ts, t)
    // its background is the table's, under the wrapper (underlay)
    for (const [prop, value] of [['position', 'absolute'], ['left', '0'], ['top', '0'], ['margin', '0'], ['height', 'auto'], [`border-${cut}-style`, 'none'], [`padding-${cut}`, '0'], ['background', 'none']]) {
      t.style.setProperty(prop!, value!, 'important')
    }
    copyColumns(table, t)
    // the rows carry the group's background (groupRows), the group copy only its borders
    const group = t.appendChild(styled(section, doc.createElement(section.localName)))
    group.style.setProperty('background', 'none', 'important')
    group.append(...Array.from(repeat.rows.cloneNode(true).childNodes))
    // the body row the group meets at the table's end (its last for a footer, its first for a header), empty, of no
    // height and open on its far side, so the collapsed border between them resolves as Chrome draws the group's
    const edge = ts.borderCollapse === 'collapse' ? cut === 'top' ? body.at(-1) : body[0] : undefined
    if (edge) {
      const rows = edge.parentElement !== table ? styled(edge.parentElement!, doc.createElement(edge.parentElement!.localName)) : doc.createElement('tbody')
      const line = rows.appendChild(styled(edge, doc.createElement('tr')))
      for (const cell of Array.from(edge.cells)) line.appendChild(styled(cell, doc.createElement(cell.localName)) as HTMLTableCellElement).colSpan = cell.colSpan
      for (const part of [rows, line, ...Array.from(line.children) as HTMLElement[]]) {
        for (const [prop, value] of [['height', '0'], ['padding-top', '0'], ['padding-bottom', '0'], [`border-${cut}-style`, 'none'], ['background', 'none']]) {
          part.style.setProperty(prop!, value!, 'important')
        }
      }
      t.insertBefore(rows, cut === 'top' ? group : null)
    }
    return t
  }
  const body = bodyRows(table)
  const foot = footer && copy(footer, table.tFoot!, 'top'), head = header && copy(header, table.tHead!, 'bottom')
  // where a copy's group's first row starts in it, below a body row above a footer
  const first = (t: HTMLTableElement) => (t.tHead ?? t.tFoot)!.rows[0]!.getBoundingClientRect().top - t.getBoundingClientRect().top
  const at = wrap.getBoundingClientRect(), footH = foot ? foot.getBoundingClientRect().height - first(foot) : 0
  // a collapsed header ends at its last row's edge, where its bottom border's middle is and the row goes on
  const headFirst = head ? first(head) : 0, headBox = head?.getBoundingClientRect()
  const headH = head ? (head.tBodies[0]?.getBoundingClientRect().top ?? headBox!.bottom) - headBox!.top : 0
  // the row's part on the page ends at the footer's first row, its part on the next starts below the header's spacing;
  // a collapsed header sits as far below the page's top as below its table's top on page 1 (groupRows' room)
  band.top = end - footH
  const headTop = end + (header?.room ?? 0) - headFirst - band.top
  band.bottom = head ? band.top + headTop + headH : end
  // the wrapper shows a collapsed footer's top border and header's bottom whole, the halves past the band over the row
  const lead = foot?.tBodies[0]?.getBoundingClientRect().height ?? 0, tail = head?.tBodies[0]?.getBoundingClientRect().height ?? 0
  wrap.style.setProperty('left', `${box.left - at.left}px`, 'important')
  wrap.style.setProperty('top', `${band.top - lead - at.top}px`, 'important')
  wrap.style.setProperty('height', `${band.bottom - band.top + lead + tail}px`, 'important')
  if (foot) foot.style.setProperty('top', `${lead - first(foot)}px`, 'important')
  head?.style.setProperty('top', `${headTop + lead}px`, 'important')
  return band
}

// The break pass's elements in a row, but `keep` and a cut span's placeholder, a cell of its own
const breaksIn = (row: Element, keep: Element[] = []) =>
  Array.from(row.querySelectorAll<HTMLElement>(`[${BREAK_ATTR}]`)).filter(b => !keep.includes(b) && !/^t[dh]$/.test(b.localName))

// What `measure` reads with the row laid out without those breaks
function unbroken<T>(breaks: HTMLElement[], measure: () => T): T {
  const styles = breaks.map(b => b.style.cssText)
  breaks.forEach(b => b.style.setProperty('display', 'none', 'important'))
  try { return measure() } finally { breaks.forEach((b, i) => { b.style.cssText = styles[i]! }) }
}

// A split row goes on below its bands, as Chrome's print starts its part on the next page under the header it repeats:
// it's at least as tall as without the breaks plus the bands, a part past them the rest of its own height
function holdBands(row: HTMLTableRowElement, repeats: RepeatedRows): true {
  const bands = repeats.bands.get(row) ?? [], by = bands.reduce((sum, b) => sum + b.bottom - b.top, 0)
  bands.forEach(b => { b.held = true })
  if (by < 0.5) return true
  let base = repeats.heights.get(row)
  if (base === undefined) repeats.heights.set(row, base = unbroken(breaksIn(row), () => row.getBoundingClientRect().height))
  if (!row.hasAttribute(MARGIN_ATTR)) row.setAttribute(MARGIN_ATTR, row.getAttribute('style') ?? '')
  const want = base + by
  if (row.getBoundingClientRect().height >= want - 0.5) return true
  let set = want
  for (let i = 0; i < 3; i++) {
    row.style.setProperty('height', `${set}px`, 'important')
    const off = want - row.getBoundingClientRect().height
    if (Math.abs(off) <= 0.5) break
    set += off
  }
  return true
}

// Clones a group's rows before `tr` while the document's clone budget lasts
function insertRepeat(repeat: Repeat | null, tr: Element, repeats: RepeatedRows): Node[] {
  if (!repeat || repeat.size > repeats.left) return []
  repeats.left -= repeat.size
  const rows = Array.from(repeat.rows.cloneNode(true).childNodes)
  tr.before(...rows)
  return rows
}

// Repeats the header rows before `tr`, which starts the page `end` tops, as Chrome prints them: a collapsed one as on
// page 1, `room` below the page's top with its bottom border's half, and the row under it with only its own top half
function repeatHeader(tr: Element, end: number, repeats: RepeatedRows, pageHPx: number): boolean {
  // a header row must not repeat above itself
  const table = tr.closest('table')
  const header = tr.parentElement?.tagName.toUpperCase() === 'THEAD' ? null : repeatOf(table?.tHead, repeats, pageHPx)
  const clones = insertRepeat(header, tr, repeats) as HTMLTableRowElement[]
  const first = clones[0], spacer = first?.previousElementSibling
  if (!first || !spacer || header?.room === undefined || !isSpacerRow(spacer)) return clones.length > 0
  // the spacer's bottom border (a spacer draws none) gives the clones the top border Chrome's print leaves room for, or
  // hides their own; a junction row's hidden top border takes their bottom one out of the layout
  const cell = spacer.firstElementChild as HTMLElement
  cell.style.setProperty('border-bottom', header.room ? `${2 * header.room}px solid transparent` : 'hidden', 'important')
  const junction = makeSpacer(tr.ownerDocument, 'TR', 0) as HTMLElement
  junction.setAttribute(BREAK_ATTR, 'junction')
  ;(junction.firstElementChild as HTMLElement).style.setProperty('border-top', 'hidden', 'important')
  shareAbove(junction.firstElementChild as HTMLElement, tr)
  tr.before(junction)
  // the junction holds the row's top border's half, so the last clone row ends that much higher, its cells taking
  // what's left of their bottom border's half as padding, or giving padding up for a wider one, content kept in place
  const last = clones.at(-1)!, bottom = last.getBoundingClientRect().bottom, held = junction.getBoundingClientRect().height
  const ending = clones.flatMap(row => Array.from(row.cells)).filter(c => Math.abs(c.getBoundingClientRect().bottom - bottom) < 0.5)
    .map(c => [c, parseFloat(getComputedStyle(c).height) - parseFloat(c.style.height) - held] as const)
  const off = first.getBoundingClientRect().top - (end + header.room)
  cell.style.setProperty('height', `${Math.max(0, parseFloat(cell.style.height) - off)}px`, 'important')
  last.style.setProperty('height', `${parseFloat(last.style.height) - held}px`, 'important')
  for (const [c, left] of ending) if (left) c.style.setProperty('padding-bottom', `${Math.max(0, parseFloat(c.style.paddingBottom) + left)}px`, 'important')
  return true
}

// Pushes a <tr> to the next page top as Chrome's print does: its table's footer rows end the page in its place, which
// may already push it over, and the header rows start the next page; a hidden row keeps the rows' parity
function pushRow(tr: Element, footer: Repeat | null, repeats: RepeatedRows, containerTop: number, pageHPx: number): boolean {
  const rect = () => tr.getBoundingClientRect()
  const end = containerTop + (Math.floor((rect().top - containerTop + 0.5) / pageHPx) + 1) * pageHPx
  // spans that can't be cut at this row go whole with the rows from the first one's, when it starts on this page and
  // doesn't start the page already
  const unsplit = splitSpans(tr, end)
  if (typeof unsplit !== 'function') {
    const at = unsplit.getBoundingClientRect()
    return at.top >= end - pageHPx - 0.5 && !unsplit.previousElementSibling?.hasAttribute(BREAK_ATTR) &&
      pushRow(unsplit, footerRoom(unsplit, at, containerTop, pageHPx, repeats, true)?.footer ?? null, repeats, containerTop, pageHPx)
  }
  const placed = insertRepeat(footer, tr, repeats)
  const join = placed.length ? footJoin(placed[0] as HTMLTableRowElement, tr) : null
  if (rect().top <= end - 0.5 && !insertSpacer(tr, rect, containerTop, pageHPx) && !pushPast(tr, rect, end)) {
    join?.remove()
    if (placed.length) { placed.forEach(row => (row as Element).remove()); repeats.left += footer!.size }
    unsplit()
    return false
  }
  repeatHeader(tr, end, repeats, pageHPx)
  keepParity(tr)
  return true
}

// Repeats the header before a body row that starts its page with the row above it on the page before, a page's end
// falling between them, as Chrome's print repeats it there too
function headerAtPageStart(tr: Element, end: number, repeats: RepeatedRows, pageHPx: number): boolean {
  const header = repeatOf(tr.closest('table')?.tHead, repeats, pageHPx), collapsed = header?.room !== undefined
  if (header && !collapsed && tr.parentElement?.localName !== 'thead' && tr.getBoundingClientRect().top - end > 0.5) {
    return headerOver(tr as HTMLTableRowElement, end, header, repeats)
  }
  const spacer = collapsed ? gapRow(tr, 0) : null
  if (repeatHeader(tr, end, repeats, pageHPx)) { keepParity(tr); return true }
  spacer?.remove()
  return false
}

// A hidden row keeps the rows' parity past those a break inserted before `tr`
function keepParity(tr: Element): void {
  let inserted = 0
  for (let at = tr.previousElementSibling; at?.hasAttribute(BREAK_ATTR); at = at.previousElementSibling) inserted++
  if (inserted % 2) {
    const partner = tr.ownerDocument.createElement('tr')
    partner.setAttribute(BREAK_ATTR, '')
    partner.style.display = 'none'
    tr.before(partner)
  }
}

function crossesBoundary(rect: { top: number; bottom: number }, containerTop: number, pageHPx: number): boolean {
  const height = rect.bottom - rect.top
  if (height <= 0.5 || height >= pageHPx) return false
  const botRel = rect.bottom - containerTop
  // what reaches above the document's top (a turned box's corner) is on no page
  const topRel = Math.min(Math.max(0, rect.top - containerTop), botRel)
  return Math.floor((topRel + 0.5) / pageHPx) !== Math.floor((botRel - SLACK) / pageHPx)
}

// The first in-flow box or non-blank text from `node` on (back: from `node` back), inside display: contents boxes too.
// A float counts going on, as it moves with what follows a break, not going back: it doesn't stop a box being first.
function firstInFlow(node: Node | null, back = false): Node | null {
  for (let sib = node; sib; sib = back ? sib.previousSibling : sib.nextSibling) {
    if (sib.nodeType === Node.TEXT_NODE && (sib.textContent ?? '').trim()) return sib
    if (sib.nodeType !== Node.ELEMENT_NODE || (sib as Element).hasAttribute(BREAK_ATTR)) continue
    const cs = getComputedStyle(sib as Element)
    const inner = cs.display === 'contents' ? firstInFlow(back ? sib.lastChild : sib.firstChild, back) : null
    if (inner) return inner
    if (cs.display !== 'none' && cs.display !== 'contents' && !isOutOfFlow(cs) && !(back && cs.cssFloat !== 'none')) return sib
  }
  return null
}

// The row a cell sits in, through display: contents boxes; null where an anonymous row wraps it
function rowOf(cell: Element): Element | null {
  let parent = cell.parentElement
  while (parent && getComputedStyle(parent).display === 'contents') parent = parent.parentElement
  return parent && getComputedStyle(parent).display === 'table-row' ? parent : null
}

// A row, or a cell with no row standing for the anonymous one around its run of cells
const asRow = (node: Node | null): Element | null => {
  const display = node?.nodeType === Node.ELEMENT_NODE ? getComputedStyle(node as Element).display : ''
  return display === 'table-row' || (display === 'table-cell' && !rowOf(node as Element)) ? node as Element : null
}

function runEnd(cell: Element, start: boolean): Element {
  for (;;) {
    const next = firstInFlow(start ? cell.previousSibling : cell.nextSibling, start)
    if (next?.nodeType !== Node.ELEMENT_NODE || getComputedStyle(next as Element).display !== 'table-cell') return cell
    cell = next as Element
  }
}

// The row a forced break on `el` falls at: `el` as a row, a cell's row or the first (start) or last cell of its
// anonymous one, a body row group's first or last row, a header's last row for its break-after (rowBreaks takes none)
const breakingRow = (el: Element, display: string, start = true): Element | null =>
  display === 'table-row' ? el : display === 'table-cell' ? rowOf(el) ?? runEnd(el, start)
    : display === 'table-row-group' || (display === 'table-header-group' && !start) ? asRow(firstInFlow(start ? el.firstChild : el.lastChild, !start))
    : null

// The parents a break after a last child, or before a first, moves out of: block boxes, display: contents, which makes
// no box, and a cell
const CARRIES_BREAK = /^(block|flow-root|list-item|contents|table-cell)$/
const carriesBreak = (parent: Element): boolean => CARRIES_BREAK.test(getComputedStyle(parent).display)

// A row's table box, through its row group; null in an anonymous table, which cells or rows straight in a block make
const tableOf = (row: Element): Element | null => {
  const parent = row.parentElement!, table = /table$/.test(getComputedStyle(parent).display) ? parent : parent.parentElement
  return table && /table$/.test(getComputedStyle(table).display) ? table : null
}

// Whether Chrome's print takes a forced break at a row: not in an inline table, a header or a footer
const rowBreaks = (row: Element): boolean => getComputedStyle(tableOf(row)!).display === 'table' &&
  !/^table-(header|footer)-group$/.test(getComputedStyle(row.parentElement!).display)

// What a forced break before `row` pushes: the row, or its table when the row is the table's first and no caption tops
// it; null where Chrome's print takes none, as between a header and the first row of the first body group
function beforeRow(row: Element): Element | null {
  if (!rowBreaks(row)) return null
  if (asRow(firstInFlow(row.previousSibling, true))) return row
  const table = tableOf(row) as HTMLTableElement, parts = Array.from(table.children), display = (k: Element) => getComputedStyle(k).display
  const body = parts.find(k => /^table-(row|row-group|cell)$/.test(display(k)))
  if (body !== row && body !== row.parentElement) return row
  if (table.tHead && display(table.tHead) !== 'none') return null
  return parts.some(k => display(k) === 'table-caption' && getComputedStyle(k).captionSide !== 'bottom') ? row : table
}

// The row a table lays out after `row`: the next of its group, else the first of a later body group, else the footer's
function rowAfter(row: Element): Element | null {
  const next = asRow(firstInFlow(row.nextSibling))
  if (next) return next
  const table = tableOf(row)!, parts = Array.from(table.children), display = (k: Element) => getComputedStyle(k).display
  const later = parts.slice(parts.indexOf(row.parentElement === table ? row : row.parentElement!) + 1)
  for (const part of [...later.filter(k => /^table-(row|row-group|cell)$/.test(display(k))), ...parts.filter(k => display(k) === 'table-footer-group')]) {
    const first = /^table-(row|cell)$/.test(display(part)) ? part : asRow(firstInFlow(part.firstChild))
    if (first) return first
  }
  return null
}

const topCaption = (table: Element) => Array.from(table.children)
  .find(k => getComputedStyle(k).display === 'table-caption' && getComputedStyle(k).captionSide !== 'bottom') as HTMLElement | undefined

// What a forced break before `el` pushes: the outermost box it moves to, as a first child's goes to its parent, the row
// it falls at from a cell or the start of a cell's content, or that row's table; null where Chrome's print takes none
function beforeBreak(el: Element, root: Element): Element | null {
  for (let at = el; at !== root; at = at.parentElement!) {
    // a table's first header group passes its break-before to the table, or under a top caption breaks itself; a later
    // header group takes none
    if (getComputedStyle(at).display === 'table-header-group') {
      const parent = at.parentElement!, shown = (k: Element) => getComputedStyle(k).display
      if (parent === root || shown(parent) !== 'table' || Array.from(parent.children).find(k => shown(k) === 'table-header-group') !== at) return null
      if (topCaption(parent)) return at
      at = parent
    }
    const row = breakingRow(at, getComputedStyle(at).display), table = row && tableOf(row)
    // in an anonymous table (cells or rows straight in a block), the row breaks as the block it makes
    if (row && !table) at = row
    else if (row && table) {
      const to = beforeRow(row)
      if (to === root) return null
      if (to !== table) return to
      at = table
    }
    const parent = at.parentElement!
    // a flex row's or a grid's item breaks before its row, the first row before its container, as Chrome's print does
    if (parent !== root && !siblingSpacerMoves(parent)) {
      const rows = itemRows(parent), i = rows.findIndex(r => r.items.some(it => it.el === at))
      if (i > 0) return rows[i]!.items[0]!.el
      if (i === 0) continue
    }
    if (parent === root || firstInFlow(at.previousSibling, true) || !carriesBreak(parent)) return at
  }
  return null
}

// What a forced break after `el` pushes: its next in-flow sibling, text included, or a row's next row in its table; one
// after a last child moves to the end of its parent (CSS Fragmentation), after a table's last row to the table's end
function afterBreak(el: Element, root: Element): Node | null {
  for (let at = el; at !== root; at = at.parentElement!) {
    const row = breakingRow(at, getComputedStyle(at).display, false), table = row && tableOf(row)
    if (row && !table) at = row
    else if (row && table) {
      if (!rowBreaks(row)) return null
      const following = rowAfter(row)
      if (following || table === root) return following
      at = table
    }
    // after its row, the last row after its container
    const parent = at.parentElement
    if (parent && parent !== root && !siblingSpacerMoves(parent)) {
      const rows = itemRows(parent), i = rows.findIndex(r => r.items.some(it => it.el === at))
      if (i >= 0 && i < rows.length - 1) return rows[i + 1]!.items[0]!.el
      if (i >= 0) continue
    }
    const next = firstInFlow(at.nextSibling)
    if (next) return next
    if (!at.parentElement || !carriesBreak(at.parentElement)) return null
  }
  return null
}

// Whether a break moved `box`, which takes no room, where it is: grew its margin, or put a spacer before it or before
// the boxes taking none ahead of it, in its parents too
function breakMoved(box: Node, root: Node): boolean {
  for (let at: Node | null = box; at && at !== root; at = at.parentNode) {
    if ((at as Element).hasAttribute?.(MARGIN_ATTR)) return true
    for (let sib = at.previousSibling; sib; sib = sib.previousSibling) {
      const el = sib.nodeType === Node.ELEMENT_NODE ? sib as Element : null
      if (el?.hasAttribute(BREAK_ATTR) || el?.hasAttribute(MARGIN_ATTR)) return true
      if (el ? el.getBoundingClientRect().height >= 0.5 && !isOutOfFlow(getComputedStyle(el)) : sib.textContent?.trim()) return false
    }
  }
  return false
}

function nodeRect(node: Node): DOMRect {
  if (node.nodeType === Node.ELEMENT_NODE) return (node as Element).getBoundingClientRect()
  const range = node.ownerDocument!.createRange()
  range.selectNodeContents(node)
  return range.getBoundingClientRect()
}

// symmetric about the boundary: a push can land a hair short of it
function atPageTop(rect: DOMRect, containerTop: number, pageHPx: number, slack = 1): boolean {
  const rel = (rect.top - containerTop) % pageHPx
  return rel < slack || rel > pageHPx - slack
}

// The topmost violation in the container, or null when clean. Only the first
// one matters per iteration: fixing it reflows everything below it.
function findViolation(
  root: HTMLElement, containerTop: number, pageHPx: number, skip: Set<Node>, repeats: RepeatedRows, settled: number,
  seen: Map<Element, Seen>,
): Violation | null {
  let best: Violation | null = null
  // nothing moves during the walk, so each block's runs are measured once
  const measured = new Map<Element, Runs>()
  // a fix that fails leaves its node out of later passes
  const consider = (top: number, fix: () => boolean, node?: Node) => {
    if (node && skip.has(node)) return
    if (best === null || top < best.top - 0.5) {
      best = { top, fix: () => { const ok = fix(); if (!ok && node) skip.add(node); return ok } }
    }
  }
  // the bands of the split rows the walk is in
  let bands: Band[] = []
  const bandOf = (r: DOMRect) => bands.find(b => r.bottom > b.top + 0.5 && r.top < b.bottom - 0.5)
  // a row starting a page takes its table's footer and header along, so a pushed one starts below the rows they repeat
  const isRow = (node: Node) => (node as Element).tagName?.toUpperCase() === 'TR'
  const push = (node: Node, rectOf: () => DOMRect) => {
    if (isRow(node)) return () => pushRow(node as Element, footerRoom(node as Element, rectOf(), containerTop, pageHPx, repeats, true)?.footer ?? null, repeats, containerTop, pageHPx)
    // a spacer in a table renders below its header, so a header under a top caption moves by the caption's margin
    const caption = node.nodeType === Node.ELEMENT_NODE && getComputedStyle(node as Element).display === 'table-header-group' && topCaption(node.parentElement!)
    return caption ? () => pushByMargin(caption, () => rectOf().top, containerTop, pageHPx, undefined, 'bottom')
      : () => insertSpacer(node, rectOf, containerTop, pageHPx)
  }
  // nothing in flow precedes it on its page, so a forced break there takes no page: what comes before it ends on an
  // earlier page, or nothing does and only padding, borders and margins lie above it
  const startsPage = (node: Node, rect: DOMRect, slack?: number): boolean => {
    if (atPageTop(rect, containerTop, pageHPx, slack) || (isRow(node) && !!(node as Element).previousElementSibling?.hasAttribute(BREAK_ATTR))) return true
    const prev = firstInFlow(node.previousSibling, true)
    // first in the template's html or body is first in the document, as there
    if (!prev) return node.parentNode === root || (isStandIn(node.parentNode) && startsPage(node.parentNode, nodeRect(node.parentNode)))
    const page = Math.floor((rect.top - containerTop + 0.5) / pageHPx)
    return page > 0 && nodeRect(prev).bottom - containerTop <= page * pageHPx + SLACK
  }
  const pageEnd = (y: number) => containerTop + (Math.floor((y - containerTop + 0.5) / pageHPx) + 1) * pageHPx
  const leadBreak = (el: Element, cs: CSSStyleDeclaration, rect: DOMRect): LeadBreak | null => {
    const parent = el.parentElement
    if (!parent || !isBlockLevel(cs) || !isBlockFlow(getComputedStyle(parent))) return null
    const before = el.previousElementSibling
    const spacer = before?.hasAttribute(BREAK_ATTR) && before.nextSibling === el ? before : null
    const prev = spacer ?? firstInFlow(el.previousSibling, true)
    if (prev) {
      // the page end the gap starts on or crosses: a box ending right on one leaves its margin to the next page's top
      const gapTop = nodeRect(prev).bottom, end = Math.max(pageEnd(gapTop - 0.5 - SLACK), containerTop + pageHPx)
      return end < rect.top - 0.5 && (spacer || !forcedBetween(prev, el)) ? { el, end, gapTop, whole: false } : null
    }
    // first in its parent: past the parent's border and padding, or the parent's own, a margin it collapses through
    const ps = getComputedStyle(parent), border = parseFloat(ps.borderTopWidth) || 0, padding = parseFloat(ps.paddingTop) || 0
    if (ps.display !== 'flow-root' && ps.overflow === 'visible' && !border && !padding) return null
    const box = parent.getBoundingClientRect(), end = pageEnd(box.top)
    if (end > rect.top - 0.5 || forcedBetween(null, el)) return null
    if (parent !== root && !startsPage(parent, box)) return { el: parent, end, gapTop: box.top, whole: true }
    const gapTop = box.top + border + padding
    return end > gapTop + 0.5 ? { el, end, gapTop, whole: false } : null
  }
  // A forced break at `node`: a block box after something in flow starts its top margin at the top of the page after
  // the one that ends on, moved there once; a row, a cell, text, a float or a box first in flow goes to a page's top
  const forced = (node: Node) => {
    if (skip.has(node)) return
    // a flex row's or a grid's row starts the page after the one its previous row ends on
    const parent = node.parentElement
    if (parent && !siblingSpacerMoves(parent)) {
      const rows = itemRows(parent), i = rows.findIndex(r => r.items.some(it => it.el === node)), row = rows[i]
      const to = i > 0 ? pageEnd(rows[i - 1]!.bottom - 1) : 0
      if (row && i > 0 && row.top < to - 0.5) consider(row.top, () => moveRow(row, to - row.top), node)
      if (row && i > 0) return
    }
    const rect = nodeRect(node), prev = firstInFlow(node.previousSibling, true)
    const cs = node.nodeType === Node.ELEMENT_NODE ? getComputedStyle(node as Element) : null
    if (!prev || !cs || !takesForcedBreak(cs) || cs.display.startsWith('table-')) {
      if (!startsPage(node, rect)) consider(rect.top, push(node, () => nodeRect(node)), node)
      return
    }
    // an empty box counts too: on the page a break moved it to, which may leave it a hair above, else the one before at
    // a page's end
    const at = nodeRect(prev)
    const last = at.height >= 0.5 ? at.bottom - SLACK : breakMoved(prev, root) ? at.top + 1 : Math.max(at.top - 0.5, containerTop)
    const end = containerTop + (Math.floor((last - containerTop) / pageHPx) + 1) * pageHPx
    const margin = parseFloat(cs.marginTop) || 0
    // in a row it splits, below the header its table repeats there
    const row = (node as Element).parentElement?.closest('tr')
    const header = row && root.contains(row) && BODY.test(row.parentElement!.tagName) ? repeatOf(row.closest('table')?.tHead, repeats, pageHPx) : null
    const to = header ? end + (header.room ?? 0) + header.height + header.gap : end
    if (Math.abs(rect.top - margin - to) > 0.5) {
      consider(rect.top, () => { skip.add(node); return breakAt(node as HTMLElement, to, containerTop, pageHPx) }, node)
    }
  }
  // A page's end between two boxes that avoid a break there (break-before or -after: avoid) moves the break back to
  // the latest one on the page that doesn't, as Chrome's print does: between a box's last lines, or before a box
  const avoided = (el: Element, cs: CSSStyleDeclaration, rect: DOMRect) => {
    const parent = el.parentElement
    if (!parent || !(isRow(el) || (isBlockLevel(cs) && isBlockFlow(getComputedStyle(parent))))) return
    const prev = firstInFlow(el.previousSibling, true)
    if (prev?.nodeType !== Node.ELEMENT_NODE || !breakBetween(prev, el, AVOID_BREAKS) || forcedBetween(prev, el) || !startsPage(el, rect)) return
    const pageTop = pageEnd(rect.top - 1) - pageHPx
    for (let x: Element | null = prev as Element, n = 0; x && n < 100; n++) {
      // its deepest last box, between whose last lines a break can fall
      for (let last = firstInFlow(x.lastChild, true); !isRow(x) && !avoidsBreakInside(getComputedStyle(x)) && last?.nodeType === Node.ELEMENT_NODE &&
        isBlockLevel(getComputedStyle(last as Element)); last = firstInFlow(x.lastChild, true)) x = last as Element
      const xs = getComputedStyle(x)
      if (!isRow(x) && !avoidsBreakInside(xs)) {
        const { orphans, widows } = keepTogether(xs), lines = linesOf(blockRuns(x).runs.at(-1) ?? []), on = lines.filter(l => l.top >= pageTop - 0.5)
        if (on.length >= orphans + widows) {
          const line = lines[lines.length - widows]!, box = x
          consider(line.top, () => { undoBetween(box, el); return !!lineBreakAt(box, line.glyph, containerTop, pageHPx, undefined, line.top) }, el)
          return
        }
      }
      // else before it, or before the parent it starts, a table's first row before its table
      let at = x, before = firstInFlow(at.previousSibling, true)
      const table = !before && isRow(at) ? tableOf(at) : null
      if (table && beforeRow(at) === table) { at = table; before = firstInFlow(at.previousSibling, true) }
      while (!before && !isRow(at) && at.parentElement && at.parentElement !== root && carriesBreak(at.parentElement)) {
        at = at.parentElement
        before = firstInFlow(at.previousSibling, true)
      }
      if (!before || startsPage(at, nodeRect(at)) || nodeRect(at).top < pageTop - 0.5) return
      if (!breakBetween(before, at, AVOID_BREAKS)) {
        const target = at, moved = push(target, () => target.getBoundingClientRect())
        consider(nodeRect(target).top, () => { undoBetween(target, el); return moved() }, el)
        return
      }
      x = before.nodeType === Node.ELEMENT_NODE ? before as Element : null
    }
  }
  // A body row of a table repeating its header, which starts its page with the body row above it on the page before:
  // its top at most the table's row spacing below the page's
  const startsTablePage = (tr: Element, rect: DOMRect) => {
    const section = tr.parentElement!
    if (!BODY.test(section.tagName) || tr.previousElementSibling?.hasAttribute(BREAK_ATTR)) return false
    const header = repeatOf(((section.tagName.toUpperCase() === 'TABLE' ? section : section.parentElement) as HTMLTableElement | null)?.tHead, repeats, pageHPx)
    const rel = (rect.top - containerTop) % pageHPx
    if (!header || (rel > header.gap + 1 && rel < pageHPx - 1)) return false
    let above = tr.previousElementSibling ?? section.previousElementSibling?.lastElementChild
    while (above && !above.hasAttribute(BREAK_ATTR) && !above.getBoundingClientRect().height) above = above.previousElementSibling
    if (above?.tagName.toUpperCase() !== 'TR' || above.hasAttribute(BREAK_ATTR) || !BODY.test(above.parentElement!.tagName)) return false
    const page = (y: number) => Math.floor((y - containerTop) / pageHPx)
    return page(rect.top + 0.5) > page(above.getBoundingClientRect().bottom - SLACK)
  }
  const forcedTargets = (el: Element, cs: CSSStyleDeclaration): [Element | null, Node | null] =>
    (wantsBreakBefore(cs) || wantsBreakAfter(cs)) && (takesForcedBreak(cs) || !!breakingRow(el, cs.display))
      ? [wantsBreakBefore(cs) ? beforeBreak(el, root) : null, wantsBreakAfter(cs) ? afterBreak(el, root) : null] : [null, null]
  // A box a forced break falls inside, which Chrome's print splits there (a row, a box avoiding breaks inside, a flex
  // or grid container), is no longer moved whole
  const splitInside = (box: Element): boolean => {
    const holds = (el: Element): boolean => Array.from(el.children).some(child => {
      const cs = getComputedStyle(child)
      if (child.hasAttribute(BREAK_ATTR) || cs.display === 'none' || isOutOfFlow(cs)) return false
      return forcedTargets(child, cs).some(t => t && t !== box && box.contains(t)) || holds(child)
    })
    return holds(box)
  }

  // Chrome's print breaks a flex or grid container's rows as a table's: a gap a page's end falls in goes; a cut row
  // moves whole when an item at its top can't keep its first content above, else splits, size-placed items held
  const breakRows = (el: Element, cs: CSSStyleDeclaration) => {
    const rows = itemRows(el)
    rows.forEach((row, i) => {
      const prev = rows[i - 1], end = pageEnd(row.top), first = row.items[0]!.el
      const to = prev && pageEnd(prev.bottom)
      if (prev && to && prev.bottom < to - 0.5 && row.top > to + 0.5 && row.top < to + pageHPx && !skip.has(first)) {
        consider(to, () => moveRow(row, to - row.top), first)
        return
      }
      if (row.bottom <= end + SLACK || atPageTop(new DOMRect(0, row.top, 0, 0), containerTop, pageHPx) || skip.has(first)) return
      const cut = row.items.filter(it => it.el.getBoundingClientRect().bottom > end + SLACK && it.el.getBoundingClientRect().top < end - 0.5)
      if (cut.some(it => it.top < row.top + 0.5 && !itemKeepsFirst(it.el, end, pageHPx))) {
        consider(row.top, () => moveRow(row, end - row.top), first)
        return
      }
      const held = row.items.filter(it => !isHeld(it.el) && sizePlaced(it.el, cs)).map(it => it.el)
      if (held.length) consider(row.top, () => holdItems(held))
    })
  }

  // Returns how low the box's subtree reaches, Infinity or `PAST` where the walk left some of it out
  const walkEl = (el: Element): number => {
    // what the break pass added isn't walked
    if (el !== root && el.hasAttribute(BREAK_ATTR)) return -Infinity
    // nothing more than a page above the last fix moves, so a box an earlier walk found wholly there, still in place,
    // holds no violation
    const was = seen.get(el), rect = el.getBoundingClientRect()
    if (was && was.sub < settled && Math.abs(rect.top - containerTop - was.top) < 0.01 && Math.abs(rect.bottom - containerTop - was.bottom) < 0.01) return was.sub
    const cs = getComputedStyle(el)
    // the root is out of flow itself (createHiddenContainer, previewHTML), so the skip applies to its descendants only
    if (el !== root && (cs.display === 'none' || isOutOfFlow(cs))) return -Infinity
    // nor can one more than a page below the topmost violation found hold one above it, nor, where it lies in the flow,
    // any after it
    if (best && rect.top > best.top + pageHPx) return cs.position === 'static' && cs.cssFloat === 'none' && cs.transform === 'none' ? PAST : Infinity

    // a page's end before its first content starts it, or that content, on the next page
    const opening = el !== root && !skip.has(el) ? leadBreak(el, cs, rect) : null
    if (opening) consider(opening.end, opening.whole ? push(opening.el, () => opening.el.getBoundingClientRect())
      : () => truncateMargin(opening.el as HTMLElement, opening.end, opening.gapTop), opening.el)

    // A forced break needs only its target's top, so an empty element breaks too (the usual page-break markup)
    const [before, after] = forcedTargets(el, cs)
    if (before) forced(before)
    if (after) forced(after)

    if (el !== root && !skip.has(el)) avoided(el, cs, rect)

    // a default summary a page's end cuts moves its details, as a real one does (insertSpacer)
    if (el.localName === 'details' && !skip.has(el) && !el.querySelector(':scope > summary')) {
      const summary = defaultSummary(el), line = summary.getBoundingClientRect()
      summary.remove()
      if (crossesBoundary(line, containerTop, pageHPx) && !startsPage(el, rect)) consider(line.top, push(el, () => el.getBoundingClientRect()), el)
    }

    if (isAtomic(el, cs)) {
      const room = isRow(el) ? footerRoom(el, rect, containerTop, pageHPx, repeats) : null
      // a body row the page's end cuts, above its table's footer, goes whole unless it splits as Chrome's print does
      const body = isRow(el) && BODY.test(el.parentElement!.tagName) ? el as HTMLTableRowElement : null
      const footer = body ? repeatOf(body.closest('table')?.tFoot, repeats, pageHPx) : null
      const footRoom = footer ? footer.height + footer.gap : 0, cut = pageEnd(rect.top) - footRoom
      // a box avoiding breaks inside that a page can't hold goes to a page of its own first, as Chrome's print takes it
      const tall = !isRow(el) && !REPLACED_TAGS.has(el.tagName.toUpperCase()) && rect.height >= pageHPx && !startsPage(el, rect)
      const moves = body ? rect.bottom > cut + SLACK && !startsPage(body, rect, 0.5) && !rowSplits(body, cut, pageHPx)
        : crossesBoundary(rect, containerTop, pageHPx) || tall
      const table = room?.table
      if (table && moves && !skip.has(table)) {
        consider(rect.top, () => insertSpacer(table, () => table.getBoundingClientRect(), containerTop, pageHPx), table)
        return Infinity
      }
      // a box in a split row's band goes below it
      const band = bandOf(rect)
      if ((moves || band) && !skip.has(el) && !splitInside(el)) {
        consider(rect.top, band ? () => insertSpacer(el, () => el.getBoundingClientRect(), containerTop, pageHPx, band.bottom)
          : push(el, () => el.getBoundingClientRect()), el)
        // pushed whole, so the interior is never split
        return Infinity
      }
      // one a page's end falls right above takes its table's header along too
      if (isRow(el) && !skip.has(el) && startsTablePage(el, rect)) {
        const end = containerTop + Math.floor((rect.top - containerTop + 0.5) / pageHPx) * pageHPx
        consider(rect.top, () => headerAtPageStart(el, end, repeats, pageHPx), el)
      }
      // one a page's end splits takes its table's footer and header around it, and keeps its cells' content where
      // Chrome's print puts it, above the footer
      const page = Math.floor((rect.top - containerTop + 0.5) / pageHPx), last = Math.floor((rect.bottom + footRoom - containerTop - 0.5) / pageHPx)
      if (isRow(el) && page !== last) {
        const table = el.closest('table'), end = containerTop + (page + 1) * pageHPx
        const ends = Array.from({ length: last - page }, (_, i) => end + i * pageHPx), had = repeats.bands.get(el) ?? []
        const missing = BODY.test(el.parentElement!.tagName) && (table?.tHead || table?.tFoot) ? ends.find(e => !had.some(b => Math.abs(b.end - e) < 1)) : undefined
        // the bands first, then the cells' content placed by the band above it, then the row grown by them
        if (missing !== undefined) consider(rect.top, () => !!bandAt(el as HTMLTableRowElement, missing, repeats, pageHPx))
        const cells = alignedCells(el as HTMLTableRowElement)
        const above = had.find(b => Math.abs(b.end - end) < 1)?.top ?? end
        if (cells.length) consider(rect.top, () => freezeRow(el as HTMLTableRowElement, cells, above))
        const unheld = had.filter(b => !b.held)
        if (unheld.length) consider(rect.top, () => holdBands(el as HTMLTableRowElement, repeats))
      }
      // too tall to move whole, or unmovable: the walk continues into it so
      // what is inside is still protected, as browser print does
      if (REPLACED_TAGS.has(el.tagName.toUpperCase()) || isWritingModeRoot(el, cs)) {
        seen.set(el, { top: rect.top - containerTop, bottom: rect.bottom - containerTop, sub: rect.bottom - containerTop })
        return rect.bottom - containerTop
      }
    } else {
      // a box a band cuts with nothing of its own past its top (an empty one of fixed height) grows by the band, as the
      // rest of it starts below it
      const band = bandOf(rect)
      if (band && rect.top < band.top - 0.5 && !cs.display.startsWith('table') && !skip.has(el) && !Array.from(el.childNodes).some(n =>
        (n.nodeType === Node.TEXT_NODE ? !!n.textContent?.trim() : n.nodeType === Node.ELEMENT_NODE && !(n as Element).hasAttribute(BREAK_ATTR)) &&
        nodeRect(n).bottom > band.top + 0.5)) {
        consider(band.top, () => {
          skip.add(el)
          if (!el.hasAttribute(MARGIN_ATTR)) el.setAttribute(MARGIN_ATTR, el.getAttribute('style') ?? '')
          ;(el as HTMLElement).style.setProperty('height', `${parseFloat(cs.height) + band.bottom - band.top}px`, 'important')
          return true
        })
      }
    }

    if (isFlexOrGrid(cs.display) && !isAtomic(el, cs) && crossesBoundary(rect, containerTop, pageHPx)) breakRows(el, cs)

    // a multi-column box breaks its columns at the page's end, not the lines in them
    if ((cs.columnCount !== 'auto' || cs.columnWidth !== 'auto') && /^(block|flow-root|list-item)$/.test(cs.display) && !isAtomic(el, cs) &&
      rect.bottom > pageEnd(rect.top) + SLACK) {
      const end = pageEnd(rect.top)
      consider(end, () => splitColumns(el as HTMLElement, end), el)
      seen.set(el, { top: rect.top - containerTop, bottom: rect.bottom - containerTop, sub: rect.bottom - containerTop })
      return rect.bottom - containerTop
    }

    const outer = bands
    bands = bands.concat(repeats.bands.get(el) ?? [])
    // first children an earlier walk found wholly above the settled line stay so while the child after them is in place
    let child = el.firstChild, run = -Infinity, open = true, lead: Seen['lead']
    const from = was?.lead
    if (from && from.settled <= settled && from.from.parentNode === el && Math.abs(from.from.getBoundingClientRect().top - containerTop - from.at) < 0.01) {
      child = from.from
      run = from.sub
    }
    let sub = rect.bottom - containerTop
    // children laid out in source order, in a single column
    const inOrder = /^(block|flow-root|list-item|inline-block|inline|table-(cell|caption|row|row-group|header-group|footer-group))$/.test(cs.display) &&
      cs.columnCount === 'auto' && cs.columnWidth === 'auto'
    // a closed details' content doesn't print
    const shown = el.localName === 'details' ? new Set(shownChildren(el)) : null
    for (; child; child = child.nextSibling) {
      let low = -Infinity
      if (shown && !shown.has(child)) continue
      if (child.nodeType === Node.ELEMENT_NODE) {
        low = walkEl(child as Element)
      } else if (child.nodeType === Node.TEXT_NODE && (child.textContent ?? '').trim()) {
        low = walkText(child as Text, lineHeightOf(el))
      }
      if (open && low < settled) run = Math.max(run, low)
      else if (open) {
        open = false
        if (child.nodeType === Node.ELEMENT_NODE) lead = { from: child as Element, at: (child as Element).getBoundingClientRect().top - containerTop, settled, sub: run }
      }
      sub = Math.max(sub, low)
      if (low === PAST && inOrder) break
    }
    bands = outer
    sub = Math.max(sub, run)
    seen.set(el, { top: rect.top - containerTop, bottom: rect.bottom - containerTop, sub, lead })
    return sub
  }

  // Returns how low the text reaches. A line crosses a page end where its line box does, as Chrome breaks it.
  const walkText = (textNode: Text, lineHeight: number): number => {
    const rects = textRects(textNode)
    // a line in a split row's band goes below it
    const inBand = rects.find(r => bandOf(r)), band = inBand && bandOf(inBand)
    let lineTop = inBand?.top ?? rects.find(r => crossesBoundary(lineBox(r, lineHeight), containerTop, pageHPx))?.top ?? null
    // lines are counted only from a page above the last fix (nothing higher moved) down to the topmost violation
    // found so far (the only one this iteration fixes)
    const counted = rects.length && rects.at(-1)!.bottom - containerTop >= settled && !(best && rects[0]!.top > best.top)
    if (lineTop === null && counted) lineTop = leadingBreak(textNode, rects, lineHeight, containerTop, pageHPx, measured)
    if (lineTop !== null) {
      const top = lineTop
      // nothing has moved yet when the fix starts, so it can use what the walk measured
      consider(top, () => fixTextLineWithOrphansWidows(textNode, top, containerTop, pageHPx, measured, band?.bottom), textNode)
    }
    return rects.reduce((low, r) => Math.max(low, r.bottom - containerTop), -Infinity)
  }

  walkEl(root)
  return best
}

// A text fragment's line box: its glyph box grown by its line-height's leading, shrunk by a negative one. Chrome puts
// the whole px of the half-leading above the glyphs and the rest below (12px text in a 16.8px line sits at its top).
function lineBox(r: DOMRect, lineHeight: number): { top: number; bottom: number } {
  if (isNaN(lineHeight)) return { top: r.top, bottom: r.bottom }
  // a 1/128 px margin, as the computed line-height can fall a hair short of the layout unit Chrome floors
  const above = Math.floor((lineHeight - r.height) / 2 + 1 / 128)
  return { top: r.top - above, bottom: r.top - above + lineHeight }
}

// The px line-height of an element's lines, `normal` as its first font sets it (ascent, descent and line gap), measured
// once a pass per font
let normalHeights = new Map<string, number>()
function lineHeightOf(el: Element): number {
  const cs = getComputedStyle(el), px = parseFloat(cs.lineHeight)
  if (!isNaN(px) || cs.lineHeight !== 'normal') return px
  const font = `font-style:${cs.fontStyle};font-weight:${cs.fontWeight};font-stretch:${cs.fontStretch};font-size:${cs.fontSize};font-family:${cs.fontFamily}`
  let height = normalHeights.get(font)
  if (height === undefined) {
    const probe = el.ownerDocument.createElement('span')
    probe.style.cssText = `all:initial!important;position:absolute!important;visibility:hidden!important;display:block!important;` +
      `white-space:pre!important;line-height:normal!important;${font.replaceAll(';', '!important;')}!important`
    probe.textContent = 'x'
    el.appendChild(probe)
    height = probe.getBoundingClientRect().height
    probe.remove()
    normalHeights.set(font, height)
  }
  return height
}

// Splits the text at the line's start, a wrap point, so wrapping survives, and moves its line box to the next page's
// top as Chrome places a moved line; `top` is its highest glyph's, `box` its line box's top where the caller knows it
function fixTextLine(root: Node, top: number, containerTop: number, pageHPx: number, to?: number, box?: number): boolean {
  return !!lineBreakAt(root, top, containerTop, pageHPx, to, box)
}

// fixTextLine's work, handing back the spacer that moved the line
function lineBreakAt(root: Node, top: number, containerTop: number, pageHPx: number, to?: number, box?: number): HTMLElement | null {
  const doc    = root.ownerDocument!
  const range  = doc.createRange()
  const hit = lineStarts(root, [top])[0]
  if (!hit) return null

  const parent = hit.text.parentNode
  if (!parent) return null
  // text directly inside a grid or flex row is an anonymous item nothing can
  // push; it is left where it is rather than split for no gain
  if (parent.nodeType === Node.ELEMENT_NODE && !siblingSpacerMoves(parent as Element)) return null

  const target = hit.at > 0 ? hit.text.splitText(hit.at) : hit.text
  if (target !== hit.text) splitTails.add(target)
  const rectOf = () => {
    range.setStart(target, 0)
    range.setEnd(target, Math.min(1, target.length))
    return range.getBoundingClientRect()
  }
  const rise = Math.max(0, rectOf().top - top)
  // A full-width float drops the line below it and keeps a justified line above justified (a block would
  // make it a last line); a float that doesn't start the line moves nothing, so there a block splits it.
  let block: HTMLElement | null = null
  const above = box !== undefined ? rectOf().top - box : rise + hit.lead
  const ok = pushToPageTop(() => rectOf().top - above, containerTop, pageHPx, h => {
    if (block) { block.style.setProperty('height', `${h}px`, 'important'); return }
    const before = rectOf().top
    block = lineSpacer(doc, h)
    parent.insertBefore(block, target)
    if (rectOf().top - before < 0.5) block.style.cssText = `${SPACER}display:block!important;height:${h}px!important`
  }, () => block?.remove(), to)
  if (!ok && target !== hit.text) mergeTail(target)
  return ok ? block : null
}

// Where each line whose glyphs start at or below `tops` (ascending) begins, in one pass over the text under `root`: its
// first character's text node and offset, and how far its glyphs sit below its line box's top
function lineStarts(root: Node, tops: number[]): ({ text: Text; at: number; lead: number } | null)[] {
  const doc = root.ownerDocument!, range = doc.createRange(), walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const out: ({ text: Text; at: number; lead: number } | null)[] = []
  for (let node = root.nodeType === Node.TEXT_NODE ? root : walker.nextNode(); node && out.length < tops.length; node = walker.nextNode()) {
    const text = node as Text
    range.selectNodeContents(text)
    if (range.getBoundingClientRect().bottom < tops[out.length]! - 1) continue
    // a character's top only grows down a text node, so each line's first is searched for, past unseen (collapsed) ones
    const rect = (i: number) => { range.setStart(text, i); range.setEnd(text, i + 1); return range.getBoundingClientRect() }
    const seen = (i: number, end: number) => { for (; i < end; i++) { const r = rect(i); if (r.height > 0.5 || r.width > 0.1) return { i, r } } return null }
    for (let start = 0; out.length < tops.length;) {
      const top = tops[out.length]! - 1
      let lo = start, hi = text.length, hit = -1
      while (lo < hi) {
        const mid = (lo + hi) >> 1, at = seen(mid, hi)
        if (!at) hi = mid
        else if (at.r.top >= top) { hit = at.i; hi = mid }
        else lo = at.i + 1
      }
      if (hit < 0) break
      const cr = rect(hit)
      out.push({ text, at: hit, lead: cr.top - lineBox(cr, lineHeightOf(text.parentElement!)).top })
      start = hit + 1
    }
  }
  return tops.map((_, j) => out[j] ?? null)
}

// A full-width float `h` tall, which drops the line it starts below it
function lineSpacer(doc: Document, h: number): HTMLElement {
  const spacer = doc.createElement('span')
  spacer.setAttribute(BREAK_ATTR, '')
  spacer.style.cssText = `${SPACER}float:left!important;width:100%!important;height:${h}px!important`
  return spacer
}

// Read before any line moved: the first line each page end below `end` cuts, or the one widows move it back to, and
// how far; an end between lines, or one orphans and widows can't both keep, is left to the pass measuring it
function laterBreaks(lines: Line[], from: number, end: number, pageHPx: number, { orphans, widows }: { orphans: number; widows: number }): { line: Line; h: number }[] {
  const out: { line: Line; h: number }[] = []
  let shift = end - lines[from]!.top, last = from, next = end + pageHPx
  for (let k = from + 1; k < lines.length; k++) {
    const l = lines[k]!
    if (l.bottom + shift <= next + SLACK) continue
    if (l.top + shift >= next - 0.5) break
    const at = lines.length - k < widows ? Math.max(last + orphans, lines.length - widows) : k
    const h = next - (lines[at]!.top + shift)
    if (at - last < orphans || at > k || h <= 0.5 || h >= pageHPx) break
    out.push({ line: lines[at]!, h })
    shift += h
    last = k = at
    next += pageHPx
  }
  return out
}

// Each break a copy of `first` as tall as it before its line (`starts`, read beforehand), last first so offsets hold:
// one layout serves all. Kept if the last line lands at a page's top below `end`, else all out
function placeBreaks(breaks: { line: Line; h: number }[], starts: ({ text: Text; at: number } | null)[], first: HTMLElement, end: number, pageHPx: number): void {
  const head = first.previousSibling, tail = first.nextSibling, spacers: HTMLElement[] = [], tails: Text[] = []
  let lastLine: Text | null = null
  for (let i = breaks.length - 1; i >= 0; i--) {
    const hit = starts[i]!
    let { text, at } = hit
    if (text === head && tail?.nodeType === Node.TEXT_NODE && at >= text.length) { at -= text.length; text = tail as Text }
    const parent = text.parentNode!
    const target = at > 0 ? text.splitText(at) : text
    if (target !== text) { splitTails.add(target); tails.push(target) }
    const spacer = first.cloneNode() as HTMLElement
    spacer.style.setProperty('height', `${breaks[i]!.h}px`, 'important')
    spacers.push(parent.insertBefore(spacer, target))
    lastLine ??= target
  }
  const range = first.ownerDocument.createRange(), last = breaks.at(-1)!.line
  range.setStart(lastLine!, 0)
  range.setEnd(lastLine!, Math.min(1, lastLine!.length))
  if (Math.abs(range.getBoundingClientRect().top - (end + breaks.length * pageHPx + last.glyph - last.top)) <= 1) return
  for (const spacer of spacers) spacer.remove()
  for (const t of tails) mergeTail(t)
}

// The text nodes fixTextLine split off, merged back into the node before them; normalize() would also merge
// text nodes the caller keeps side by side
const splitTails = new WeakSet<Text>()

function mergeTail(tail: Text): void {
  splitTails.delete(tail)
  const head = tail.previousSibling
  if (head?.nodeType !== Node.TEXT_NODE) return
  ;(head as Text).appendData(tail.data)
  tail.remove()
}

// the lines a block keeps together before and after a break
const keepTogether = (cs: CSSStyleDeclaration) =>
  ({ orphans: parseInt((cs as any).orphans, 10) || 2, widows: parseInt((cs as any).widows, 10) || 2 })

// A break in the leading between two lines cuts no glyph, yet orphans and widows still count the lines either side
// (each rect grown to its line box, plus a pixel): the top of the first line below when they move it, else null.
function leadingBreak(
  textNode: Text, rects: DOMRect[], lineHeight: number, containerTop: number, pageHPx: number, measured: Map<Element, Runs>,
): number | null {
  let b = NaN
  for (const r of rects) {
    const grow = Math.max(0, ((lineHeight || r.height) - r.height) / 2) + 1
    const page = Math.floor((r.top - grow - containerTop + 0.5) / pageHPx)
    if (page !== Math.floor((r.bottom + grow - containerTop - 0.5) / pageHPx)) { b = containerTop + (page + 1) * pageHPx; break }
  }
  const block = isNaN(b) ? null : findLineBlock(textNode)
  if (!block) return null
  const { orphans, widows } = keepTogether(getComputedStyle(block))
  if (!measured.has(block)) measured.set(block, blockRuns(block))
  const { lines } = lineBoxes(block, textNode, measured.get(block))
  // a line the boundary cuts is the crossing path's
  if (lines.some(l => l.top < b - 0.5 && l.bottom > b + SLACK)) return null
  const N = lines.length
  const K = lines.filter(l => l.bottom <= b + SLACK).length
  if (K === 0 || K === N) return null
  return K < orphans || (N - K < widows && Math.max(orphans, N - widows) < K) ? lines[K]!.glyph : null
}

// The nearest ancestor whose own rendering produces the line boxes that
// orphans/widows apply to, not merely the nearest block.
function findLineBlock(node: Node): Element | null {
  let el = node.parentElement
  while (el) {
    if (isBlockContainer(getComputedStyle(el).display)) return el
    el = el.parentElement
  }
  return null
}

// Enforces the run's orphans/widows on a break at the line starting at lineTop, one the boundary cuts or the first
// below a break between lines: the split may move earlier, or, when orphans can't be satisfied, the whole run goes.
function fixTextLineWithOrphansWidows(
  textNode: Text, lineTop: number, containerTop: number, pageHPx: number, measured?: Map<Element, Runs>, to?: number,
): boolean {
  const block = findLineBlock(textNode)
  if (!block) return fixTextLine(textNode, lineTop, containerTop, pageHPx, to)

  const cs = getComputedStyle(block)
  const { orphans, widows } = keepTogether(cs)
  const { lines, first } = lineBoxes(block, textNode, measured?.get(block))
  const N = lines.length
  // the crossing line: the last one starting at or above it (tight leading overlaps lines)
  const K = lines.filter(l => l.glyph <= lineTop + 1).length - 1
  if (K < 0) return fixTextLine(textNode, lineTop, containerTop, pageHPx, to)
  // the line a page's end breaks the run at, with the breaks the run's later lines take at the page ends below it,
  // placed first from this layout so the block lays out once for all of them
  const split = (at: number): boolean => {
    const line = lines[at]!, end = containerTop + (Math.floor((line.top - containerTop) / pageHPx) + 1) * pageHPx
    const later = to === undefined ? laterBreaks(lines, at, end, pageHPx, { orphans, widows }) : []
    const starts = later.length ? lineStarts(block, later.map(b => b.line.glyph)) : []
    const spacer = lineBreakAt(block, line.glyph, containerTop, pageHPx, to, line.top)
    if (spacer && later.length && starts.every(Boolean)) placeBreaks(later, starts, spacer, end, pageHPx)
    return !!spacer
  }
  // no lines to keep together: the crossing line goes as it is
  if (orphans <= 1 && widows <= 1) return split(K)

  if (K < orphans) {
    // too few lines would stay behind for orphans: the whole run goes, with its block when it starts it, or inside a
    // table cell from its first box, as a spacer beside the cell would be a cell of its own
    const whole = !first ? null : cs.display === 'table-cell' ? firstInFlow(block.firstChild) : block
    return whole ? insertSpacer(whole, () => nodeRect(whole), containerTop, pageHPx, to)
      : fixTextLine(block, lines[0]!.glyph, containerTop, pageHPx, to, lines[0]!.top)
  }

  // from the line's own start, which can be in another text node than the one that crossed
  return split((N - K < widows) ? Math.max(orphans, N - widows) : K)
}

function textRects(text: Node): DOMRect[] {
  const range = text.ownerDocument!.createRange()
  range.selectNodeContents(text)
  return Array.from(range.getClientRects()).filter(r => r.height > 0.5 && r.width > 0.1)
}

// Each block-level child starts a new run, as orphans and widows count each apart; a text fragment is its line box and
// its glyphs' top, an atomic inline one box, and `at` maps each to its run
interface Frag { top: number; bottom: number; glyph: number }
interface Runs { runs: Frag[][]; at: Map<Node, number> }
interface Line { top: number; bottom: number; glyph: number }
const textFrags = (text: Node): Frag[] => {
  const lineHeight = text.parentElement ? lineHeightOf(text.parentElement) : NaN
  return textRects(text).map(r => ({ ...lineBox(r, lineHeight), glyph: r.top }))
}

function blockRuns(block: Element): Runs {
  const runs: Frag[][] = [[]], at = new Map<Node, number>()
  const visit = (parent: Node): void => {
    for (const child of Array.from(parent.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        at.set(child, runs.length - 1)
        for (const frag of textFrags(child)) runs.at(-1)!.push(frag)
        continue
      }
      if (child.nodeType !== Node.ELEMENT_NODE || (child as Element).hasAttribute(BREAK_ATTR)) continue
      const cs = getComputedStyle(child as Element)
      if (cs.display === 'none' || isOutOfFlow(cs) || cs.cssFloat !== 'none') continue
      // an inline image or drawing is one box, as an inline-block
      if ((cs.display === 'inline' && !REPLACED_TAGS.has((child as Element).tagName.toUpperCase())) || cs.display === 'contents') visit(child)
      else if (cs.display.startsWith('inline')) {
        at.set(child, runs.length - 1)
        const r = (child as Element).getBoundingClientRect()
        runs.at(-1)!.push({ top: r.top, bottom: r.bottom, glyph: r.top })
      } else runs.push([])
    }
  }
  visit(block)
  return { runs, at }
}

// Fragments whose line boxes overlap by more than half the shorter share a line, whatever their font size: glyphs can
// overlap the next line's under a negative leading, line boxes can't
function lineBoxes(block: Element, node: Node, { runs, at }: Runs = blockRuns(block)): { lines: Line[]; first: boolean } {
  let mine = -1
  for (let n: Node | null = node; n && n !== block && mine < 0; n = n.parentNode) mine = at.get(n) ?? -1
  // text blockRuns can't reach, directly in a flex, grid or table box, is an anonymous block of its own
  return { lines: linesOf(mine >= 0 ? runs[mine]! : textFrags(node)), first: mine === 0 }
}

function linesOf(frags: Frag[]): Line[] {
  const lines: Line[] = []
  for (const f of [...frags].sort((a, b) => a.top - b.top)) {
    const line = lines.at(-1)
    if (line && Math.min(line.bottom, f.bottom) - f.top > Math.min(line.bottom - line.top, f.bottom - f.top) / 2) {
      line.bottom = Math.max(line.bottom, f.bottom)
      line.glyph = Math.min(line.glyph, f.glyph)
    } else lines.push({ ...f })
  }
  return lines
}

const BREAK_PROPS = /break-(?:before|after|inside)/

// The app's own stylesheets apply to templates too, so a forced break can come from them.
// An unreadable (cross-origin) sheet might hold one.
function sheetsMightBreak(doc: Document): boolean {
  return Array.from(doc.styleSheets).some(sheet => {
    try { return Array.from(sheet.cssRules).some(rule => BREAK_PROPS.test(rule.cssText)) } catch { return true }
  })
}

// Chrome's print lays a visibility: collapse row out at its content's height, no spacing after: in a collapsed table
// as a hidden row whose cells' borders the table draws, in a separated one as a spacer row less the spacing
function printCollapsedRows(root: HTMLElement): void {
  for (const row of Array.from(root.querySelectorAll('tr'))) {
    const table = row.closest('table')
    if (!table || getComputedStyle(row).visibility !== 'collapse') continue
    const parts = [row, ...Array.from(row.cells)]
    for (const el of parts) {
      el.setAttribute(MARGIN_ATTR, el.getAttribute('style') ?? '')
      el.style.setProperty('visibility', 'hidden', 'important')
      el.style.setProperty('height', 'auto', 'important')
    }
    const ts = getComputedStyle(table)
    if (ts.borderCollapse === 'collapse') continue
    const h = row.getBoundingClientRect().height, spacing = parseFloat(ts.borderSpacing.split(' ').at(-1)!) || 0
    for (const el of parts) restoreStyle(el)
    row.after(makeSpacer(root.ownerDocument, 'TR', Math.max(0, h - spacing)))
  }
}

// `bottom`: how low the content reaches, read when scrollHeight's rounding leaves it in doubt
export function applyPageBreaks(root: HTMLElement, pageHPx: number, bottom = () => root.scrollHeight, report = new ExportReport()): void {
  if (pageHPx <= 0) return
  printCollapsedRows(root)
  // a break-before, -after or -inside can break content of one page; a substring check is far cheaper than a style
  // walk, and CSS scoping never rewrites property names
  const rounded = root.scrollHeight
  const short = rounded <= pageHPx - 0.5 || (rounded <= pageHPx + 0.5 && bottom() <= pageHPx + SLACK)
  if (short && !BREAK_PROPS.test(root.innerHTML) && !sheetsMightBreak(root.ownerDocument)) return

  normalHeights = new Map()
  added = new Map()
  const skip = new Set<Node>()
  const repeats: RepeatedRows = { groups: new Map(), left: MAX_HEADER_CLONES, bands: new Map(), heights: new Map(), wraps: [] }
  const seen = new Map<Element, Seen>()
  let settled = -Infinity, fixes = 0
  for (;;) {
    const containerTop = root.getBoundingClientRect().top
    const violation = findViolation(root, containerTop, pageHPx, skip, repeats, settled, seen)
    if (!violation) break
    // past the page limit the export fails after this pass anyway
    const pages = Math.ceil(root.scrollHeight / pageHPx)
    if (pages > MAX_PAGES) break
    if (fixes++ >= Math.max(MAX_FIXES, FIXES_PER_PAGE * pages)) {
      report.warn('limit-reached', 'Page-break pass hit the fix cap – layout may still contain cut content.')
      break
    }
    violation.fix()
    settled = violation.top - containerTop - pageHPx
  }
  for (const [wrap, table] of repeats.wraps) if (wrap.isConnected) underlay(wrap, table, root)
}

export function undoPageBreaks(root: HTMLElement): void {
  for (const sp of Array.from(root.querySelectorAll(`[${BREAK_ATTR}]`))) sp.remove()
  // outermost first: a box's copy goes back into it, leaving each copy inside it after what it copies
  for (const copy of Array.from(root.querySelectorAll(`[${COLUMNS_ATTR}]`))) {
    ;(copy.previousSibling as Element).append(...Array.from(copy.childNodes))
    copy.remove()
  }
  // the last split first, so each group's rows go back into the one it split from
  for (const rest of Array.from(root.querySelectorAll(`[${SPLIT_ATTR}]:not(tr)`)).reverse()) unsplit(rest)
  const tails: Text[] = []
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let n = walker.nextNode(); n; n = walker.nextNode()) if (splitTails.has(n as Text)) tails.push(n as Text)
  for (const tail of tails) mergeTail(tail)

  for (const el of Array.from(root.querySelectorAll(`[${MARGIN_ATTR}]`))) restoreStyle(el)
  for (const el of Array.from(root.querySelectorAll(`[${SPAN_ATTR}]`))) {
    const [rowspan, style] = JSON.parse(el.getAttribute(SPAN_ATTR)!) as [string, string | null]
    el.removeAttribute(SPAN_ATTR)
    el.setAttribute('rowspan', rowspan)
    restoreStyleAttr(el, style)
  }
}
