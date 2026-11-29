import { PdfError } from '../shared/index.js'
import type { DrawCommand, AnchorEntry, ExportReport, PDFMetadata, PDFSecurity, BookmarkEntry, HeadingEntry, StructNode } from '../shared/index.js'
import { own } from '../shared/index.js'
import type { CounterMap, CounterStyles } from './css/counters.js'
import type { RasterBudget } from './raster/canvaspaint.js'
import type { InkOutlines } from './ink.js'
import type { FeatureValues } from './emit.js'

export const PX_PER_PT = 96 / 72

// what the page-break pass (breaks.ts) adds to the layout: spacers, and the header and footer rows a table repeats
export const BREAK_ATTR = 'data-tpdf-break'
// An <img> a load wait gave up on keeps the URL it was loading, for the warning that it's left out
export const STOPPED_ATTR = 'data-tpdf-stopped'

export interface FontBridgeMap {
  [cssFontFamily: string]: {
    name:   string
    style:  string
    weight: number
  }
}

export interface HTMLCapture {
  commands:   DrawCommand[]
  pageCount:  number
  anchors:    Map<string, AnchorEntry>
  // only when tagged output was asked for (taggedPdf, pdfA, pdfUA); written as the Document element
  structRoot?: StructNode | undefined
  // a layout reaching past the page's right edge, which fromHTML lays out again (index.ts printWidth): how far, in px
  wider?:      number | undefined
  // the paper fromHTML laid the pages out for, from the config or the template's @page
  paper?:      { width: number; height: number } | undefined
  headings?:   HeadingEntry[] | undefined
  // the template's <html lang>
  lang?:       string | undefined
}

export interface HTMLToPDFOptions {
  metadata?:  PDFMetadata | undefined
  security?:  PDFSecurity | null | undefined
  // true: from the headings
  bookmarks?: BookmarkEntry[] | true | undefined
  // where the export's warnings go, and whether any of them fails it
  report?:    ExportReport | undefined
  strict?:    boolean | undefined
  // what stops the export, and how long it waits for each font and image, in ms
  signal?:      AbortSignal | undefined
  loadTimeout?: number | undefined
  // false: form fields print as they show, in the page's content, with nothing to fill
  fillable?:    boolean | undefined
  header?:    ((page: number, totalPages: number) => string) | undefined
  footer?:    ((page: number, totalPages: number) => string) | undefined
  // a structure tree (roles, reading order, alt text); pdfA and pdfUA imply it. A filtered or masked element's text
  // goes in as invisible, extractable text over its image, as a screen reader reads it; aria-hidden keeps it out
  taggedPdf?: boolean | undefined
  // PDF/A-4, tagged as well (with taggedPdf's text of filtered and masked elements)
  pdfA?:      boolean | undefined
  // PDF/UA-2 on top of taggedPdf (implied, with its text of filtered and masked elements); requires metadata.title
  pdfUA?:     boolean | undefined
}

export interface StackLayer { z: number; commands: DrawCommand[] }

// A table's cells' boxes in row order, their start edges (the right one in a right-to-left table), and their indexes
// sorted by start edge
export interface TableCells { rects: DOMRect[]; starts: number[]; byStart: number[]; rtl: boolean }

export interface WalkerCtx {
  containerRect:   DOMRect
  pageH:           number
  pageW:           number
  // how much of a page shows, in pt: pageH cut where the paper ends (A4 lays out 1123 px on 1122.5 px of paper)
  shownH?:         number
  // the document's pages, counted before the walk: paginateSpan makes nothing past the last
  pageCount:       number
  // the window exporting, in pt: Chrome's print lays a fixed background out on its viewport, at the top of each page
  viewport:        { w: number; h: number }
  commands:        DrawCommand[]
  anchors:         Map<string, AnchorEntry>
  headings:        HeadingEntry[]
  fontMap:         FontBridgeMap
  registeredFonts: Map<string, string[]>
  opacityStack:    number[]
  blendStack:      string[]
  // shared by reference: counters advance in DOM order even where stacking reorders the paint
  counters:        CounterMap
  counterStyles:   CounterStyles
  // undefined when untagged, which then costs nothing
  struct?: undefined | {
    root:          StructNode
    stack:         StructNode[]
    mcidCounters:  Map<number, number>
    artifactDepth: number
    annotCount:    number
  }
  // the suffix for unnamed form controls, names being unique in a document; boxed, so the context's forks share it
  fieldCounter: { n: number }
  // each font's glyph box (fontBox): measured once with a probe, since a probe per text
  // node forces a relayout each time (quadratic in text nodes). Shared across forks.
  fontBoxes: Map<string, { ascent: number; height: number }>
  // the document's @font-feature-values, read once a walk, as a live document's may change between exports
  featureValues: FeatureValues
  // each font's em box bottom and own underline top at a location, in ems (fontLines): read from an engine copy
  fontLines: Map<string, { emBottom: number; underline: number | null } | null>
  // each element's -webkit-line-clamp box, asked by every text node below it; per capture,
  // since fromDOM may walk a live element whose styles change between exports
  clampBoxes: Map<Element, Element | null>
  // each table's cells for its columns' backgrounds (tableborders.ts partCells), collected once per capture
  tableCells: Map<Element, TableCells>
  // font bytes subset for SVG text and rasterized text so far (fonts.ts): per content walk, or shared by a run of
  // headers or footers
  fontBytes: { n: number }
  // clip-path segments the walk may still copy onto the pages a box spans (walk.ts); -1 once spent
  clipCopies: { left: number }
  // image bytes by URL, each fetched once per export: shared by its content, header and footer walks
  images: Map<string, Promise<Uint8Array | null>>
  // the glyph outlines skip-ink cuts decorations by: per content walk, or shared by a run of headers or footers
  ink: InkOutlines
  // the export's raster pixels, shared with its header and footer captures and its SVG rasterization
  raster: RasterBudget
  // header and footer rasters by what they're made of (rasterize.ts), shared by every page's capture of them
  rasters?: Map<string, Uint8Array | null> | undefined
  // positioned and z-indexed descendants of the stacking context being painted, collected
  // here so they paint above (or, at negative z, below) its normal flow; see walk.ts
  stacking?:       StackLayer[] | undefined
  // where an absolutely positioned or (held) fixed descendant registers its layer instead, when an overflow box
  // between it and its containing block would otherwise clip it: the stacking context outside that box's clip
  absLayers?:      StackLayer[] | undefined
  // counter names the element being walked's earlier siblings instantiated (walkChildren)
  siblingCounters?: ReadonlySet<string> | undefined
  // inside a style-contained element (counters.ts), each counter's instances at its start, and the names of those its
  // pseudo-elements and descendants nested for themselves, popped as each one ends
  counterFloor?:   ReadonlyMap<string, number> | undefined
  scopedCounters?: string[] | undefined
  // how deep generated quotes nest, in document order (counters.ts), a style-contained element's changes kept inside it
  quoteDepth?:     { n: number } | undefined
  // position:fixed content, repeated on every page as in print (walk.ts captureFixedElement, index.ts fromDOM), shared
  // by forks; undefined in a header or footer, which is per page already. `at`: where one in the root's context paints
  fixedElements?: Array<{ commands: DrawCommand[]; at: DrawCommand | undefined }> | undefined
  rootStacking?: StackLayer[] | undefined
  // the filtered or masked element being walked into its own list (walk.ts), whose own effects its caller applies
  rasterRoot?: Element
  // the isolating element walked into its own list as a group (walk.ts), whose opacity and blend its forms carry, and
  // the stacks around it, which a fixed descendant drawn outside it keeps
  groupRoot?: Element
  escapeStacks?: { opacity: number[]; blend: string[] } | undefined
  // whether anything under an element blends, read once a capture (walk.ts)
  blends: Map<Element, boolean>
}

// The computed transform-origin's x and y in px (Chrome serializes it absolute; a z part is left out)
export function transformOrigin(s: CSSStyleDeclaration): [number, number] {
  const [x, y] = s.transformOrigin.split(' ').map(parseFloat)
  return [x || 0, y || 0]
}

export function domRectToPt(r: DOMRect, cRect: DOMRect) {
  return {
    x: (r.left - cRect.left) / PX_PER_PT,
    y: (r.top  - cRect.top)  / PX_PER_PT,
    w: r.width  / PX_PER_PT,
    h: r.height / PX_PER_PT,
  }
}

export const MAX_PAGES = 10000

// Chrome's print lays a page out in whole CSS px: the paper rounded up to whole points, then to whole px (A4 is 795 x
// 1123 px, not 793.7 x 1122.5). The PDF keeps the paper's size and cuts what passes it, as Chrome's does.
export function layoutSize(paper: { width: number; height: number }): { width: number; height: number } {
  const side = (pt: number) => Math.ceil(Math.ceil(pt - 1e-6) * PX_PER_PT - 1e-6) / PX_PER_PT
  return { width: side(paper.width), height: side(paper.height) }
}

export function pageLimit(count: number): number {
  if (count > MAX_PAGES) throw new PdfError('too-many-pages', `[daeepdf] The document would have ${count} pages – more than the ${MAX_PAGES} allowed.`)
  return count
}

export function paginate(yPt: number, pageH: number): { page: number; y: number } {
  const page = Math.max(1, Math.floor(yPt / pageH) + 1)
  return { page, y: yPt - (page - 1) * pageH }
}

// CSS 2.1 Appendix E's phases in a stacking context, as Blink paints a layer: layers below 0, block backgrounds,
// floats, inline content, outlines, then the other layers; `root` is the own box of what paints as one, under all of it
export const PHASE = { root: -1, negative: 0, block: 1, float: 2, inline: 3, outline: 4, positive: 5 } as const
// a command's phase (inline content when it has none), and the commands drawn as one (a float, an inline-block)
const phases = new WeakMap<DrawCommand, number>(), units = new WeakMap<DrawCommand, object>()

// Gives cmds[from..] a phase: as one unit, ordered inside first (it paints as if a stacking context), or each that has
// none yet
export function setPhase(cmds: DrawCommand[], from: number, phase: number, unit = false): void {
  if (unit) {
    const ordered = paintOrder(cmds.slice(from)), token = {}
    cmds.length = from
    for (const c of ordered) { cmds.push(c); units.set(c, token); phases.set(c, phase) }
  } else for (let i = from; i < cmds.length; i++) if (!phases.has(cmds[i]!)) phases.set(cmds[i]!, phase)
}

// cmds in phase order, tree order within a phase, each drawn inside the clips, transforms and artifact marks that were
// open around it on its page (which close and open again between phases)
export function paintOrder(cmds: DrawCommand[]): DrawCommand[] {
  const items: { cmd: DrawCommand; phase: number; clips: DrawCommand[] }[] = [], open = new Map<number, DrawCommand[]>()
  let mixed = false
  for (const cmd of cmds) {
    const loose = !units.has(cmd)
    if (loose && cmd.type.endsWith('-push')) { open.set(cmd.page, [...open.get(cmd.page) ?? [], cmd]); continue }
    if (loose && cmd.type.endsWith('-pop')) { open.set(cmd.page, (open.get(cmd.page) ?? []).slice(0, -1)); continue }
    const phase = phases.get(cmd) ?? PHASE.inline
    mixed ||= !!items.length && phase !== items[0]!.phase
    items.push({ cmd, phase, clips: open.get(cmd.page) ?? [] })
  }
  if (!mixed) return cmds
  const out: DrawCommand[] = [], now = new Map<number, DrawCommand[]>()
  for (const { cmd, clips } of items.map((it, seq) => ({ ...it, seq })).sort((a, b) => a.phase - b.phase || a.seq - b.seq)) {
    const have = now.get(cmd.page) ?? []
    let k = 0
    while (k < have.length && k < clips.length && have[k] === clips[k]) k++
    for (let i = have.length; i > k; i--) out.push(popOf(have[i - 1]!))
    for (let i = k; i < clips.length; i++) out.push(clips[i]!)
    now.set(cmd.page, clips)
    out.push(cmd)
  }
  for (const have of now.values()) for (let i = have.length; i > 0; i--) out.push(popOf(have[i - 1]!))
  return out
}
const popOf = (push: DrawCommand): DrawCommand => ({ type: push.type.replace(/-push$/, '-pop'), page: push.page }) as DrawCommand

// Every page a vertical span [yPt, yPt+h) touches, up to the document's last: content an overflow clip hides can
// reach far past it. Each y is local to its page, so callers draw the full shape on every page and the page cuts it.
export function paginateSpan(yPt: number, h: number, { pageH, pageCount }: Pick<WalkerCtx, 'pageH' | 'pageCount'>): Array<{ page: number; y: number }> {
  const startPage = Math.max(1, Math.floor(yPt / pageH) + 1)
  const endYPt     = yPt + h
  const epsilon    = 1e-6
  const endPage    = Math.min(pageCount, Math.max(startPage, Math.floor((endYPt - epsilon) / pageH) + 1))

  const spans: Array<{ page: number; y: number }> = []
  for (let p = startPage; p <= endPage; p++) {
    spans.push({ page: p, y: yPt - (p - 1) * pageH })
  }
  return spans
}

// Puts back a style attribute saved with getAttribute('style'), or none: Chrome serializes the attribute lazily, so
// it is read before removing, or an empty style="" stays behind
export function restoreStyleAttr(el: Element, saved: string | null): void {
  if (saved !== null) { el.setAttribute('style', saved); return }
  el.getAttribute('style')
  el.removeAttribute('style')
}

// Display and overflow values the walk, the paint and the page breaks all decide by; auto and scroll clip as hidden
// does, since a PDF has no scrollbars to show the rest
export const isFlexOrGrid = (display: string): boolean => /^(inline-)?(flex|grid)$/.test(display)
export const isBlockContainer = (display: string): boolean => /^(block|list-item|flow-root|table-cell)$/.test(display)

// A template's html and body, laid in its page root (prep.ts safeInjectParsed) under names no author type selector
// reaches but the ones its html, :root and body selectors become
export const HTML_STAND_IN = 'tpdf-html', BODY_STAND_IN = 'tpdf-body'
export const isStandIn = (node: Node | null): node is HTMLElement =>
  !!node && ((node as Element).localName === HTML_STAND_IN || (node as Element).localName === BODY_STAND_IN)
export const clipsOverflow = (value: string): boolean => /^(hidden|clip|auto|scroll)$/.test(value)

// Content means nothing on a real element, counters would count a copy twice, and animations or transitions would
// restart on it instead of keeping the computed frame
const NOT_COPIED = /^(content$|counter-|animation|transition)/

// A computed style set inline on a stand-in element (a pseudo-element's, a repeated table row), !important, as an
// author !important rule matching the stand-in would beat a plain copy
export function inlineComputedStyle(cs: CSSStyleDeclaration, to: HTMLElement): void {
  for (let i = 0; i < cs.length; i++) {
    const prop = cs[i]!
    if (!NOT_COPIED.test(prop)) to.style.setProperty(prop, cs.getPropertyValue(prop), 'important')
  }
}

export function stackOpacity(ctx: WalkerCtx): number | undefined {
  if (!ctx.opacityStack.length) return undefined
  const o = ctx.opacityStack.reduce((a, b) => a * b, 1)
  return o < 1 ? o : undefined
}

// PDF's /BM applies per painting op: the nearest ancestor's mode wins, within the isolated group (walk.ts) the op is in
const CSS_TO_PDF_BLEND: Record<string, string> = {
  'multiply': 'Multiply', 'screen': 'Screen', 'overlay': 'Overlay',
  'darken': 'Darken', 'lighten': 'Lighten',
  'color-dodge': 'ColorDodge', 'color-burn': 'ColorBurn',
  'hard-light': 'HardLight', 'soft-light': 'SoftLight',
  'difference': 'Difference', 'exclusion': 'Exclusion',
  'hue': 'Hue', 'saturation': 'Saturation', 'color': 'Color', 'luminosity': 'Luminosity',
}

export function cssBlendToPdf(v: string | undefined): string | undefined {
  return v ? CSS_TO_PDF_BLEND[v] : undefined
}

export function stackBlend(ctx: WalkerCtx): string | undefined {
  return ctx.blendStack.length ? ctx.blendStack[ctx.blendStack.length - 1] : undefined
}

// HTML tag → PDF structure type. role="presentation"/"none" or aria-hidden="true" leave the
// subtree out of the reading order, as decoration; an element without a type is Span inline, else Div
function structTagFor(el: Element, tag: string, display: string, parent: string | undefined, flatForms: boolean): string {
  const role = el.getAttribute('role')
  if (role === 'presentation' || role === 'none') return 'Artifact'
  if (el.getAttribute('aria-hidden') === 'true') return 'Artifact'
  // a table's header and footer rows repeated on a later page are pagination
  if (el.hasAttribute(BREAK_ATTR)) return 'Artifact'
  // an empty alt marks a decorative image, as in HTML
  if (tag === 'IMG' && el.getAttribute('alt') === '') return 'Artifact'
  switch (tag) {
    case 'H1': case 'H2': case 'H3': case 'H4': case 'H5': case 'H6': return tag
    case 'P':     return 'P'
    case 'UL': case 'OL': return 'L'
    case 'LI':    return 'LI'
    case 'TABLE': return 'Table'
    case 'CAPTION': return 'Caption'
    case 'THEAD': return 'THead'
    case 'TBODY': return 'TBody'
    case 'TFOOT': return 'TFoot'
    case 'TR':    return 'TR'
    case 'TD':    return 'TD'
    case 'TH':    return 'TH'
    case 'IMG': case 'SVG': return 'Figure'
    case 'A':     return 'Link'
    // a flat field is content, no widget for a Form to hold
    case 'INPUT': case 'SELECT': case 'TEXTAREA': return flatForms ? 'Span' : 'Form'
    case 'SPAN':  return 'Span'
    // strong importance and stress emphasis, as the W3C's HTML mapping and Chrome's tagged print have them; <b> and <i>
    // mean nothing more than Span
    case 'STRONG': return 'Strong'
    case 'EM':    return 'Em'
    // PDF/UA-2 takes no Div in a P, a heading or an inline element
    default:      return display.startsWith('inline') || /^(P|H[1-6])$/.test(parent ?? '') || isInlineTag(parent) ? 'Span' : 'Div'
  }
}

const LIST_NUMBERING: Record<string, string> = {
  'disc': 'Disc', 'circle': 'Circle', 'square': 'Square', 'decimal': 'Decimal',
  'upper-roman': 'UpperRoman', 'lower-roman': 'LowerRoman',
  'upper-alpha': 'UpperAlpha', 'upper-latin': 'UpperAlpha', 'lower-alpha': 'LowerAlpha', 'lower-latin': 'LowerAlpha',
}

// PDF/UA-2 wants it on any list with labels; a style PDF can't name is Ordered or Unordered
function listNumbering(type: string, tag: string): string {
  return own(LIST_NUMBERING, type) ?? (tag === 'OL' ? 'Ordered' : 'Unordered')
}

// The cells a TH heads: its own scope attribute, else its columns in a table head, else its
// row when the row also holds data cells
function headerScope(el: Element): 'Row' | 'Column' {
  const attr = el.getAttribute('scope')?.toLowerCase()
  if (attr === 'row' || attr === 'rowgroup') return 'Row'
  if (attr === 'col' || attr === 'colgroup') return 'Column'
  if (el.closest('thead')) return 'Column'
  return el.parentElement && Array.from(el.parentElement.children).some(c => c.tagName === 'TD') ? 'Row' : 'Column'
}

// The inline structure types, which PDF/UA-2 keeps out of the Document root and out of whose way a Div stays
export const isInlineTag = (tag: string | undefined): boolean => tag === 'Span' || tag === 'Strong' || tag === 'Em'

// Elements laid out inline-level, which with any inline type join the line of text around them (wrapInlineRuns)
const inlineLevel = new WeakSet<StructNode>()
export const isInlineLevel = (node: StructNode): boolean => isInlineTag(node.tag) || inlineLevel.has(node)

export const collapse = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim()

// An accessible name reads a bounded number of IDREFs, as accname implementations do, and is held to a length a
// tooltip can use: tagged output writes it twice per field
const MAX_LABEL_IDS = 32, MAX_NAME = 1000
export const capName = (s: string): string => s.length <= MAX_NAME ? s : s.slice(0, /[\uD800-\uDBFF]/.test(s[MAX_NAME - 1]!) ? MAX_NAME - 1 : MAX_NAME)

// Each label's text once per capture, keyed by its field counter (forks share it), as many fields may name one label
const labelTexts = new WeakMap<object, Map<Element, string>>()

// The text of an element without the form controls inside it (a select's options would otherwise read as part of its
// label)
export function labelText(el: Element, ctx: WalkerCtx): string {
  let read = labelTexts.get(ctx.fieldCounter)
  if (!read) labelTexts.set(ctx.fieldCounter, read = new Map())
  let text = read.get(el)
  if (text === undefined) {
    const copy = el.cloneNode(true) as Element
    for (const control of Array.from(copy.querySelectorAll('input, select, textarea, button'))) control.remove()
    read.set(el, text = capName(collapse(copy.textContent)))
  }
  return text
}

// The text of the elements an element's aria-labelledby names, the first source of its accessible name
export function labelledBy(el: Element, ctx: WalkerCtx): string {
  const ids = [...new Set((el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean))].slice(0, MAX_LABEL_IDS)
  return ids.map(id => el.ownerDocument.getElementById(id)).filter((e): e is HTMLElement => !!e).map(e => labelText(e, ctx)).join(' ')
}

// Pushes `el`'s structure node under the innermost one and returns it for the caller to pop;
// 'artifact' for a decorative subtree (a depth count, outside the tree), undefined when untagged
export function enterStruct(el: Element, tag: string, s: CSSStyleDeclaration, ctx: WalkerCtx): StructNode | 'artifact' | undefined {
  // the template's html and body are the document, its root node, as in Chrome's tagged print
  if (!ctx.struct || isStandIn(el)) return undefined
  const structTag = structTagFor(el, tag, s.display, ctx.struct.stack.at(-1)?.tag, ctx.raster.flatForms)
  if (structTag === 'Artifact') {
    ctx.struct.artifactDepth++
    return 'artifact'
  }
  const node: StructNode = { tag: structTag, kids: [] }
  if (s.display.startsWith('inline')) inlineLevel.add(node)
  // a figure's alternative text is its accessible name, in the order Chrome's tagged print takes it
  if (structTag === 'Figure') {
    const alt = labelledBy(el, ctx) || collapse(el.getAttribute('aria-label')) || el.getAttribute('alt') ||
      (tag === 'SVG' ? el.querySelector(':scope > title')?.textContent.trim() : undefined) || collapse(el.getAttribute('title'))
    if (alt) node.alt = alt
  }
  if (structTag === 'TH') node.scope = headerScope(el)
  // a flat checkbox or radio draws a mark, or none, which says nothing read aloud
  if (structTag === 'Span' && tag === 'INPUT' && /^(checkbox|radio)$/i.test((el as HTMLInputElement).type)) node.alt = (el as HTMLInputElement).checked ? '\u2611' : '\u2610'
  if (structTag === 'L') node.listNumbering = listNumbering(s.listStyleType, tag)
  const lang = (el as HTMLElement).lang
  if (lang) node.lang = lang
  ctx.struct.stack.at(-1)?.kids.push(node)
  ctx.struct.stack.push(node)
  return node
}

// A structure node with no element of its own (a list item's Lbl and LBody), under the
// innermost one; undefined when tagging is off or inside an artifact
export function enterStructTag(ctx: WalkerCtx, tag: string, inline = false): StructNode | undefined {
  if (!ctx.struct || ctx.struct.artifactDepth > 0) return undefined
  const node: StructNode = { tag, kids: [] }
  if (inline) inlineLevel.add(node)
  ctx.struct.stack.at(-1)?.kids.push(node)
  ctx.struct.stack.push(node)
  return node
}

export function exitStruct(ctx: WalkerCtx, entry: StructNode | 'artifact' | undefined): void {
  if (!ctx.struct || entry === undefined) return
  if (entry === 'artifact') { ctx.struct.artifactDepth--; return }
  ctx.struct.stack.pop()
  // an element with no tagged content in its subtree leaves the tree
  if (entry.kids.length === 0) {
    const parent = ctx.struct.stack.at(-1)
    const idx = parent?.kids.indexOf(entry) ?? -1
    if (parent && idx >= 0) parent.kids.splice(idx, 1)
  }
}

// Tags one page's slice of new content (a run, an image) to the innermost element: its MCID for the command, and the
// element's tag, which BDC names for legibility (the tree links by MCID); undefined when untagged or in an artifact
export function tagStructContent(ctx: WalkerCtx, page: number): { mcid: number; tag: string } | undefined {
  if (!ctx.struct || ctx.struct.artifactDepth > 0) return undefined
  const parent = ctx.struct.stack.at(-1)
  if (!parent) return undefined
  const mcid = ctx.struct.mcidCounters.get(page) ?? 0
  ctx.struct.mcidCounters.set(page, mcid + 1)
  parent.kids.push({ mcid, page })
  return { mcid, tag: parent.tag }
}

// Tagged PDF puts each link or field annotation in its structure element (an OBJR there, a /StructParent
// on it); returns the key pairing them, or none inside an artifact, where fromDOM gives it its own element
export function tagStructAnnot(ctx: WalkerCtx, page: number): number | undefined {
  if (!ctx.struct || ctx.struct.artifactDepth > 0) return undefined
  const parent = ctx.struct.stack.at(-1)
  if (!parent || parent.tag === 'Root') return undefined
  const annot = ctx.struct.annotCount++
  parent.kids.push({ annot, page })
  return annot
}

