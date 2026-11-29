import { applyToPDF, rasterizeSVGs, decodeCmykJpegs, PDFA_SECURITY_ERROR, PDFUA_TITLE_ERROR } from '../draw/index.js'
import initEngine from '../daegun/index.js'
import { releaseFonts, type ManifestEntry } from '../daegun/fonts.js'
import { resolvePageSize, isStructNode, isMcrRef, pruneStructTree, MIN_PAGE_PT } from '../shared/index.js'
import { ExportReport, PdfError } from '../shared/index.js'
import type { PageConfig, DocDefinition, DrawCommand, TransformCommand, ClipCommand, ArtifactCommand, AnchorEntry, BookmarkEntry, StructNode, StructKid } from '../shared/index.js'
import { PX_PER_PT, layoutSize, pageLimit, restoreStyleAttr, isInlineLevel, isInlineTag, type FontBridgeMap, type HTMLCapture, type HTMLToPDFOptions, type WalkerCtx } from './types.js'
import { clipsContent, fixedClips, holdsFixed, walkRoot } from './walk.js'
import { autoRegisterFonts } from './prep.js'
import { LOAD_WAIT_MS, attached, snapshotHost, applyHost, createPageFrame, settledCapture, shrinkFrame, waitForLayout, type HostSnapshot } from './frame.js'
import { applyPageBreaks, undoPageBreaks } from './breaks.js'
import { bandTemplate, captureChrome, parseTemplate, layTemplate, type ChromeCapture, type PageChromeFn, type Template } from './bands.js'
import { RasterBudget } from './raster/canvaspaint.js'
import { prefetchImages } from './images.js'
import { InkOutlines } from './ink.js'
import { pageBox } from './pagebox.js'

export type { FontBridgeMap, HTMLToPDFOptions }

// How many annotations the copies of position:fixed links and fields may add per capture; an export (known by its
// raster budget) is warned once
const MAX_FIXED_ANNOTS = 50_000
const fixedWarned = new WeakSet<RasterBudget>()

// What a copy of these links and fields costs: a link refers to its action and description, written once, while a
// field writes its value, options and name again, charged per 100 characters of them
function annotCost(slice: DrawCommand[] = []): number {
  let cost = 0
  for (const c of slice) {
    if (c.type === 'link') cost += 1
    else if (c.type === 'field') {
      const chars = [c.name, c.value, c.display, c.tooltip, ...c.options ?? [], ...c.exportValues ?? []].reduce((n, s) => n + (s?.length ?? 0), 0)
      cost += 1 + Math.floor(chars / 100)
    }
  }
  return cost
}

export async function fromDOM(
  el:        HTMLElement,
  config:    PageConfig,
  fonts:     FontBridgeMap = {},
  taggedPdf: boolean = false,
  images:    WalkerCtx['images'] = new Map(),
  raster:    RasterBudget = new RasterBudget(),
): Promise<HTMLCapture> {
  const paper = resolvePageSize(config.size, config.orientation)
  return captureDOM(el, layoutSize(paper), fonts, taggedPdf, images, raster, false, false, paper.height)
}

// size: the layout page in pt (Chrome's, or what the bands leave); own: daeepdf laid el out (fromHTML), so it may stop
// what still loads in it, never a caller's element; shown: how far below the content's top the paper goes, in pt
async function captureDOM(
  el: HTMLElement, size: { width: number; height: number }, fonts: FontBridgeMap, taggedPdf: boolean,
  images: WalkerCtx['images'], raster: RasterBudget, own: boolean, shrinks = false, shown = size.height,
): Promise<HTMLCapture> {
  prefetchImages(el, images, raster.wait)
  // a capture made again refunds the first one's rasters and tile draws, not what it decoded for the next to reuse (as
  // fromHTML's passes)
  const rasterLeft = raster.left, heldBefore = raster.held, tiles = raster.tiles
  return settledCapture(el, own, () => {
    raster.left = rasterLeft - (raster.held - heldBefore)
    raster.tiles = tiles
    return captureLaidOut(el, size, fonts, taggedPdf, images, raster, shrinks, shown)
  })
}

// shrinks: a layout reaching past the page's right edge comes back uncaptured, with how far it reaches (`wider`)
async function captureLaidOut(
  el: HTMLElement, size: { width: number; height: number }, fonts: FontBridgeMap, taggedPdf: boolean,
  images: WalkerCtx['images'], raster: RasterBudget, shrinks: boolean, shown: number,
): Promise<HTMLCapture> {
  if (shrinks) {
    const wider = printWidth(el, size.width * PX_PER_PT)
    if (wider) return { commands: [], pageCount: 0, anchors: new Map(), wider }
  }
  // the page-break pass adds marked spacers, as print moves lines and rows whole; always undone, as el may be the
  // caller's live element
  applyPageBreaks(el, size.height * PX_PER_PT, () => contentBottom(el), raster.report)
  try {
    // counted before the walk: an element draws once for every page it spans
    const pageCount = contentPages(el, size.height * PX_PER_PT)

    // the walk's root, written as the document's one Document element
    const structRoot = { tag: 'Root', kids: [] }
    const ctx = await walkRoot(el, size.width, size.height, fonts, {
      struct: taggedPdf
        ? { root: structRoot, stack: [structRoot], mcidCounters: new Map(), artifactDepth: 0, annotCount: 0 }
        : undefined,
      fixedElements: [],
      images,
      raster,
      shownH: Math.min(size.height, shown),
    }, pageCount)

    // what paginate put past the last page (overflow a clip hides) goes, or set_page would make a page of it; a clip's
    // push and pop share a page, so they go together
    const content = ctx.commands.filter(c => c.page <= pageCount)

    // position:fixed content repeats on every page as Paged Media does, its drawing one form each copy shows (written
    // once); a copy paints as an artifact, since each page numbers its own mcids, and tagAnnotations tags its links
    const untagged = (cmd: DrawCommand, page: number): DrawCommand => {
      const clone = { ...cmd, page } as typeof cmd & { mcid?: number; structTag?: string; structAnnot?: number }
      delete clone.mcid
      delete clone.structTag
      delete clone.structAnnot
      // a group's content is tagged in its form, so a copy draws an untagged form of its own
      if (clone.type === 'form' && clone.group) clone.commands = clone.commands.map(c => untagged(c, c.page))
      return clone
    }
    const forms = new Map<DrawCommand[], DrawCommand[]>()
    const copyOf = (page: number, cmds: DrawCommand[] = [], annots: boolean): DrawCommand[] => {
      let drawn = forms.get(cmds)
      if (!drawn) forms.set(cmds, drawn = cmds.filter(c => c.type !== 'link' && c.type !== 'field').map(c => untagged(c, c.page)))
      const copy: DrawCommand[] = drawn.length ? [{ type: 'form', page, dy: 0, commands: drawn }] : []
      if (annots) for (const cmd of cmds) if (cmd.type === 'link' || cmd.type === 'field') copy.push(untagged(cmd, page))
      return copy
    }
    // a group with a mark paints in its place, every page's part there; the others after the page's content
    const placed = new Map<DrawCommand, DrawCommand[]>()
    let annotsLeft = MAX_FIXED_ANNOTS
    for (const { commands: group, at } of ctx.fixedElements ?? []) {
      const out: DrawCommand[] = at ? [] : content
      if (at) placed.set(at, out)
      if (!group.length) continue
      const naturalPage = group.reduce((min, c) => Math.min(min, c.page), Infinity)
      if (naturalPage > pageCount) continue
      const slices = new Map<number, DrawCommand[]>()
      for (const cmd of group) {
        const slice = slices.get(cmd.page)
        if (slice) slice.push(cmd)
        else slices.set(cmd.page, [cmd])
      }
      // the copies of a group's links and fields fit the export's budget all together, or stay on their own page
      const cost = annotCost(slices.get(naturalPage)) * (pageCount - naturalPage) +
        annotCost(slices.get(naturalPage + 1)) * Math.max(0, pageCount - naturalPage - 1)
      const annots = cost <= annotsLeft
      if (annots) annotsLeft -= cost
      else if (!fixedWarned.has(raster)) {
        fixedWarned.add(raster)
        raster.report.warn('limit-reached', `Links and form fields in position:fixed content, copied to every page, reached ${MAX_FIXED_ANNOTS} annotations – later ones stay on their own page.`)
      }
      // what a page shows of the copy laid out from page `from`, cut as that copy is
      const clips = fixedClips.get(group)
      const place = (page: number, from: number, piece: DrawCommand[]) => {
        const cut = clips && piece.length ? clips(from, page) : []
        for (const list of [cut, piece, cut.map((): DrawCommand => ({ type: 'clip-pop', page }))]) for (const c of list) out.push(c)
      }
      // Chrome's print lays each page's copy out as on page 1, over the run-on of the one above, so slice n shows only
      // from page n down; leaving further run-ons out keeps a P-page element at about 3P slices, not P²
      for (let page = 1; page <= pageCount; page++) {
        place(page, naturalPage, slices.get(page) ?? [])
        if (page > naturalPage + 1) place(page, page - 1, copyOf(page, slices.get(naturalPage + 1), annots))
        if (page > naturalPage) place(page, page, copyOf(page, slices.get(naturalPage), annots))
      }
    }
    const commands = placed.size ? content.flatMap(c => placed.get(c) ?? c) : content

    if (taggedPdf) {
      // a link the writer makes no annotation for leaves the tree, so no Link is written without one
      const dead = new Set(commands.flatMap(c => c.type === 'link' && c.structAnnot !== undefined && !reaches(c.href, ctx.anchors) ? [c.structAnnot] : []))
      pruneStructTree(structRoot, kid => kid.page <= pageCount && !('annot' in kid && dead.has(kid.annot)))
      unwrapBlockLinks(structRoot)
      wrapInlineRuns(structRoot)
    }

    const root = taggedPdf ? structRoot : undefined
    return { commands: tagAnnotations(root, commands, ctx.anchors), pageCount, anchors: ctx.anchors, structRoot: root, headings: ctx.headings }
  } finally {
    undoPageBreaks(el)
  }
}

// How many pages Chrome's print gives el's content (pageHPx tall): every page its layout reaches into, a hair past an
// end adding one, and each fixed element's first page (the page holding it), as it repeats from there
function contentPages(el: HTMLElement, pageHPx: number): number {
  const fixed = fixedBoxes(el)
  const top = el.getBoundingClientRect().top
  const starts = fixed.reduce((most, e) => Math.max(most, Math.floor((e.getBoundingClientRect().top - top) / pageHPx) + 1), 1)
  return withoutFixed(el, fixed, () => {
    // scrollHeight is rounded to a whole px: half a px either side of a page end, the boxes and text themselves decide
    const rounded = el.scrollHeight, below = Math.ceil((rounded - 0.5) / pageHPx), above = Math.ceil((rounded + 0.49) / pageHPx)
    const flow = below === above ? below : Math.ceil((contentBottom(el) - 1e-3) / pageHPx)
    return pageLimit(Math.max(flow, starts))
  })
}

// el's position:fixed boxes, which repeat on every page, the page holding them (not an ancestor)
function fixedBoxes(el: HTMLElement): HTMLElement[] {
  return Array.from(el.querySelectorAll('*')).filter(e => {
    if (getComputedStyle(e).position !== 'fixed') return false
    for (let a = e.parentElement; a && a !== el; a = a.parentElement) if (holdsFixed(getComputedStyle(a))) return false
    return true
  }) as HTMLElement[]
}

// What `measure` reads of el's layout with its fixed boxes out of it, as the container holding them isn't their page
function withoutFixed<T>(el: HTMLElement, fixed: HTMLElement[], measure: () => T): T {
  const saved = fixed.map(e => e.getAttribute('style')), own = el.getAttribute('style')
  // Hiding adjacent out-of-flow boxes one by one costs Chrome the square of their count: hidden while el is out of the
  // layout (a style flush), they go with it at once, and el comes back without them
  if (fixed.length) {
    el.style.setProperty('display', 'none', 'important')
    void getComputedStyle(el).display
    for (const e of fixed) e.style.setProperty('display', 'none', 'important')
    restoreStyleAttr(el, own)
  }
  try {
    return measure()
  } finally {
    // fromDOM may be measuring the caller's live element
    fixed.forEach((e, i) => restoreStyleAttr(e, saved[i]!))
  }
}

// Chrome's print lays a document reaching past the page's right edge out again that wide, up to 1.5 pages, and shrinks
// it onto the paper: how far right el reaches past `pageWPx`, else 0 (what reaches left, is clipped or fixed: nothing)
const MAX_SHRINK = 1.5
function printWidth(el: HTMLElement, pageWPx: number): number {
  if (el.scrollWidth <= pageWPx) return 0
  const width = withoutFixed(el, fixedBoxes(el), () => el.scrollWidth)
  return width > pageWPx ? width : 0
}

// A capture laid out on pages `1 / s` times as large, each shrunk onto its page about its top left; links, fields and
// anchors, which no drawing transform reaches, scaled with it
function shrinkCapture(capture: HTMLCapture, s: number, paperH: number): HTMLCapture {
  const pages = new Map<number, DrawCommand[]>()
  for (const c of capture.commands) {
    const cmd = c.type === 'link' || c.type === 'field'
      ? { ...c, x: c.x * s, y: c.y * s, w: c.w * s, h: c.h * s, ...(c.type === 'field' ? { size: c.size * s } : {}) }
      : c
    const page = pages.get(cmd.page)
    if (page) page.push(cmd)
    else pages.set(cmd.page, [cmd])
  }
  const commands = [...pages].sort(([a], [b]) => a - b).flatMap(([page, cmds]): DrawCommand[] => [
    { type: 'transform-push', page, matrix: [s, 0, 0, s, 0, paperH * (1 - s)] } satisfies TransformCommand,
    ...cmds,
    { type: 'transform-pop', page } satisfies TransformCommand,
  ])
  const anchors = new Map(Array.from(capture.anchors, ([id, entry]) => [id, { ...entry, y: entry.y * s }]))
  return { ...capture, commands, anchors, headings: capture.headings?.map(h => ({ ...h, y: h.y * s })) }
}

// How low el's layout reaches, to the fraction scrollHeight rounds away: its boxes and text, as far as the overflow
// boxes around them let them (a fixed element out of the layout reaches nowhere)
function contentBottom(el: HTMLElement): number {
  const top = el.getBoundingClientRect().top, range = el.ownerDocument.createRange()
  let bottom = el.getBoundingClientRect().bottom - top
  const walk = (parent: Element, clip: number): void => {
    for (const child of Array.from(parent.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        range.selectNodeContents(child)
        for (const r of Array.from(range.getClientRects())) bottom = Math.max(bottom, Math.min(clip, r.bottom - top))
        continue
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue
      const s = getComputedStyle(child as Element)
      if (s.display === 'none') continue
      const r = (child as Element).getBoundingClientRect(), b = Math.min(clip, r.bottom - top)
      bottom = Math.max(bottom, b)
      walk(child as Element, clipsContent(s) ? b : clip)
    }
  }
  walk(el, Infinity)
  return bottom
}

// The templates' fonts stay registered for the PDF writer, collected in `owned` for releaseFonts
export async function fromHTML(
  html:      string,
  config:    PageConfig,
  fonts:     FontBridgeMap = {},
  chrome:    { header?: PageChromeFn | undefined; footer?: PageChromeFn | undefined } = {},
  taggedPdf: boolean = false,
  owned:     ManifestEntry[] = [],
  raster:    RasterBudget = new RasterBudget(),
): Promise<HTMLCapture> {
  const template  = parseTemplate(html, undefined, raster.report, config.fallbackFont ? { url: config.fallbackFont, families: [] } : undefined)
  const host      = snapshotHost({ appStyles: config.useAppStyles !== false, wait: raster.wait, signal: raster.signal })
  // the font files load beside the first layout's stylesheets, images and faces, under its one wait
  host.ready = autoRegisterFonts(template.faces, template.scopeId, owned, host.gaveUp, raster.report, raster.wait)
  const { paper, margin, area, bottom } = pageBox(config, template.page)
  // each image URL fetched once for the whole export: every content pass, header and footer
  const images: WalkerCtx['images'] = new Map()
  // a header or footer drawn alike on many pages is rasterized once
  const rasters: WalkerCtx['rasters'] = new Map()
  const bandScopes = new Map<string, string>()

  // one frame serves every page's header and footer, not one per capture
  const chromeFrame = chrome.header || chrome.footer
    ? await createPageFrame(document.body, area.width * PX_PER_PT, area.height * PX_PER_PT, host)
    : null
  try {
    const capturePages = async (fn: PageChromeFn | undefined, totalPages: number): Promise<ChromeCapture[]> => {
      const pages: ChromeCapture[] = []
      const shared = { fontBytes: { n: 0 }, ink: new InkOutlines(), images, raster, rasters }
      for (let page = 1; fn && page <= totalPages; page++) {
        raster.signal?.throwIfAborted()
        pages.push(await captureChrome(fn, page, totalPages, area.width, fonts, chromeFrame!.doc, owned, bandScopes, shared, template))
      }
      return pages
    }
    const tallest = (pages: ChromeCapture[]) => Math.max(0, ...pages.map(p => p.height))
    // The content lays out on what the bands leave of the page (else Chrome's layout page); they grow once from page
    // 1's to the tallest page's, clipped past it, and the pass thrown away then refunds its rasters but not its decodes
    const rasterLeft = raster.left, heldBefore = raster.held, tiles = raster.tiles
    let headerH = tallest(await capturePages(chrome.header, 1))
    let footerH = tallest(await capturePages(chrome.footer, 1))
    // the content laid out on pages 1 / shrink times the paper's: a first layout reaching past its right edge sets it
    let shrink = 1
    const captureContent = async (page: { width: number; height: number }): Promise<HTMLCapture> => {
      const content = { width: page.width / shrink, height: page.height / shrink }
      const frame = await createPageFrame(document.body, content.width * PX_PER_PT, content.height * PX_PER_PT, host)
      try {
        const top = margin || headerH || footerH ? area.y + headerH : 0
        return await captureDOM(layTemplate(template, frame.doc, content.width, content.height), content, fonts, taggedPdf, images, raster, true,
          shrink === 1 && config.shrinkToFit !== false, (paper.height - top) / shrink)
      } finally {
        frame.frame.remove()
      }
    }
    for (let pass = 1; ; pass++) {
      raster.left = rasterLeft - (raster.held - heldBefore)
      raster.tiles = tiles
      if (bottom - area.y - headerH - footerH < MIN_PAGE_PT) {
        throw new PdfError('bands-too-tall', `[daeepdf] The header and footer are ${+(headerH + footerH).toFixed(2)}pt tall together, which leaves no room for content on a ${paper.height}pt page${margin ? ' within its margins' : ''}.`)
      }
      const content = { width: area.width, height: headerH || footerH ? bottom - area.y - headerH - footerH : area.height }
      raster.signal?.throwIfAborted()
      let capture = await captureContent(content)
      if (capture.wider) {
        shrink = content.width * PX_PER_PT / Math.min(capture.wider, content.width * PX_PER_PT * MAX_SHRINK)
        capture = await captureContent(content)
      }
      if (shrink < 1) capture = shrinkCapture(capture, shrink, paper.height)
      const headers = chromeFrame ? await capturePages(chrome.header, capture.pageCount) : []
      const footers = chromeFrame ? await capturePages(chrome.footer, capture.pageCount) : []
      if (pass === 1 && (tallest(headers) > headerH || tallest(footers) > footerH)) {
        headerH = Math.max(headerH, tallest(headers))
        footerH = Math.max(footerH, tallest(footers))
        continue
      }
      const placed = margin || headerH || footerH
        ? placePages(capture, headers, footers, { x: area.x, y: area.y, width: area.width, headerH, footerH, contentH: content.height })
        : capture
      return { ...placed, paper, lang: template.parsed.documentElement.lang || undefined }
    }
  } finally {
    chromeFrame?.frame.remove()
  }
}

function nextAnnotKey(root: StructNode): number {
  let max = -1
  const walk = (node: StructNode): void => {
    for (const kid of node.kids) {
      if (isStructNode(kid)) walk(kid)
      else if ('annot' in kid) max = Math.max(max, kid.annot)
    }
  }
  walk(root)
  return max + 1
}

// What PDF/UA-2 takes none of in a Link: a paragraph, heading, list, table, caption or field, or a Div holding one
const notInLink = (kid: StructKid): boolean =>
  isStructNode(kid) && (/^(P|H[1-6]|L|Table|Caption|Form)$/.test(kid.tag) || (kid.tag === 'Div' && kid.kids.some(notInLink)))

// A Link around blocks (an <a> around a card) leaves them to its parent, the inline content between kept in Links;
// its annotations go in the first kid when that's such a Link, around its text when a P, heading or caption, else alone
function unwrapBlockLinks(node: StructNode): void {
  const kids: StructKid[] = []
  for (const link of node.kids) {
    if (isStructNode(link)) unwrapBlockLinks(link)
    if (!isStructNode(link) || link.tag !== 'Link') { kids.push(link); continue }
    const annots = link.kids.filter(kid => !isStructNode(kid) && !isMcrRef(kid))
    // an <a> with no annotation (no href, a dropped scheme, a missing target) is no link: its content stays in place
    if (!annots.length) { for (const kid of link.kids) kids.push(kid); continue }
    if (!link.kids.some(notInLink)) { kids.push(link); continue }
    const from = kids.length
    let run: StructNode | null = null
    for (const kid of link.kids) {
      if (annots.includes(kid)) continue
      if (notInLink(kid)) { run = null; kids.push(kid); continue }
      if (!run) kids.push(run = { tag: 'Link', kids: [] })
      run.kids.push(kid)
    }
    const first = kids[from]
    if (first && isStructNode(first) && first.tag === 'Link') first.kids.unshift(...annots)
    else if (first && isStructNode(first) && /^(P|H[1-6]|Caption)$/.test(first.tag)) first.kids = [{ tag: 'Link', kids: [...annots, ...first.kids] }]
    else kids.splice(from, 0, { tag: 'Link', kids: annots })
  }
  node.kids = kids
}

// Inline content straight under the root, or in a Div under it (a grouping element, which PDF/UA-2 checks against
// the root), is CSS's anonymous block, so a P: Document holds no inline element and no bare content
function wrapInlineRuns(node: StructNode): void {
  const kids: StructKid[] = []
  let run: StructKid[] = []
  const flush = () => {
    if (run.some(kid => !isStructNode(kid) || isInlineTag(kid.tag))) kids.push({ tag: 'P', kids: run })
    else for (const kid of run) kids.push(kid)
    run = []
  }
  for (const kid of node.kids) {
    if (isStructNode(kid) ? isInlineLevel(kid) : isMcrRef(kid)) { run.push(kid); continue }
    flush()
    if (isStructNode(kid) && kid.tag === 'Div') wrapInlineRuns(kid)
    kids.push(kid)
  }
  flush()
  node.kids = kids
}

// Tagged output puts every link and field annotation in a Link or Form element (PDF/UA 7.18.5); one the
// walk left untagged (a fixed element's copy, a hidden one, a header's or footer's) gets its own under the root.
function tagAnnotations(root: StructNode | undefined, cmds: DrawCommand[], anchors: Map<string, AnchorEntry>): DrawCommand[] {
  if (!root) return cmds
  let key = nextAnnotKey(root)
  return cmds.map(cmd => {
    if ((cmd.type !== 'link' && cmd.type !== 'field') || cmd.structAnnot !== undefined) return cmd
    if (cmd.type === 'link' && !reaches(cmd.href, anchors)) return cmd
    root.kids.push({ tag: cmd.type === 'link' ? 'Link' : 'Form', kids: [{ annot: key, page: cmd.page }] })
    return { ...cmd, structAnnot: key++ }
  })
}

// Whether the writer makes a link's annotation: to a fragment, only when the export has that id, looked up as
// applyToPDF does (Chrome's print makes no link to a missing anchor either)
function reaches(href: string, anchors: Map<string, AnchorEntry>): boolean {
  if (!href.startsWith('#')) return true
  let frag = href.slice(1)
  try { frag = decodeURIComponent(frag) } catch { /* keep raw */ }
  return anchors.has(frag) || anchors.has(href.slice(1))
}

// Links and form fields are annotations outside the content stream, where the translate that moves content into
// place inside the margins, under a header or into the footer band never reaches; they move with it.
function shiftAnnotation(cmd: DrawCommand, dx: number, dy: number): DrawCommand {
  return (dx || dy) && (cmd.type === 'link' || cmd.type === 'field') ? { ...cmd, x: cmd.x + dx, y: cmd.y + dy } : cmd
}

// Where a page's parts go: the page area's top left and width, the bands' heights and the content's between them
interface Placement { x: number; y: number; width: number; headerH: number; footerH: number; contentH: number }

function placePages(capture: HTMLCapture, headers: ChromeCapture[], footers: ChromeCapture[], at: Placement): HTMLCapture {
  const { x, width, headerH, footerH, contentH } = at
  const pages = Array.from(new Set(capture.commands.map(c => c.page))).sort((a, b) => a - b)
  const out: DrawCommand[] = []
  const part = (page: number, y: number, h: number, cmds: Iterable<DrawCommand>, artifact?: 'Header' | 'Footer') => {
    if (x || y) out.push({ type: 'transform-push', page, matrix: [1, 0, 0, 1, x, -y] } satisfies TransformCommand)
    out.push({ type: 'clip-push', page, x: 0, y: 0, w: width, h } satisfies ClipCommand)
    if (artifact) out.push({ type: 'artifact-push', page, subtype: artifact } satisfies ArtifactCommand)
    for (const c of cmds) { if (artifact) c.page = page; out.push(shiftAnnotation(c, x, y)) }
    if (artifact) out.push({ type: 'artifact-pop', page } satisfies ArtifactCommand)
    out.push({ type: 'clip-pop', page } satisfies ClipCommand)
    if (x || y) out.push({ type: 'transform-pop', page } satisfies TransformCommand)
  }
  // a shape spanning pages is drawn whole on each (paginateSpan) for the page to cut; the content's part is shorter
  // than the page, so its clip cuts it instead, or it would bleed into the margin or the footer
  const top = at.y + headerH
  for (const page of pages) part(page, top, contentH, capture.commands.filter(c => c.page === page))
  for (let page = 1; page <= capture.pageCount; page++) {
    // each band clipped to itself, which only a page that grew after the content's last layout outruns
    const header = headers[page - 1]?.commands ?? [], footer = footers[page - 1]?.commands ?? []
    if (header.length) part(page, at.y, headerH, header, 'Header')
    if (footer.length) part(page, top + contentH, footerH, footer, 'Footer')
  }

  // anchors and headings were taken from the content's own top, so they move down with it
  const anchors = new Map<string, AnchorEntry>()
  for (const [id, entry] of capture.anchors) {
    anchors.set(id, top ? { ...entry, y: entry.y + top } : entry)
  }
  const headings = capture.headings?.map(h => ({ ...h, y: h.y + top }))

  // a header or footer is a pagination artifact, but its links and fields still need elements
  return { commands: tagAnnotations(capture.structRoot, out, anchors), pageCount: capture.pageCount, anchors, structRoot: capture.structRoot, headings }
}

const PAGE_GAP_PX = 24

interface PreviewQueue { latest: number; chain: Promise<void> }
const previewQueues = new WeakMap<HTMLElement, PreviewQueue>()

// One render at a time per container, and only the newest waiting call runs. Resolves when
// this call's pages are on screen, or as soon as a newer call has replaced it.
export function previewHTML(
  html:      string,
  container: HTMLElement,
  config:    PageConfig,
  chrome:    PreviewChrome = {},
): Promise<void> {
  const queue = previewQueues.get(container) ?? { latest: 0, chain: Promise.resolve() }
  previewQueues.set(container, queue)
  const token = ++queue.latest
  const run = queue.chain.then(() => token === queue.latest ? renderPreview(html, container, config, chrome) : undefined)
  queue.chain = run.catch(() => undefined)
  return run
}

// a frame reloads (and loses its setup) whenever it is moved in the DOM; mid-reload its
// document can be half parsed, with no head yet
function frameDoc(frame: HTMLIFrameElement | null | undefined): Document | null {
  const doc = frame?.contentDocument
  return doc?.head?.querySelector('[data-tpdf-base]') ? doc : null
}

function addPreviewStyle(doc: Document): void {
  const style = doc.createElement('style')
  style.dataset['tpdfFonts'] = ''
  doc.head.appendChild(style)
}

// Brings a frame up to date: page size, host CSS, and only this template's @font-face rules (an earlier
// template's can't win), rewritten in the frame head only when they change so fonts aren't refetched
async function prepareFrame(frame: HTMLIFrameElement, wPx: number, hPx: number, host: HostSnapshot, fontBlocks: string[]): Promise<void> {
  const doc = frame.contentDocument!
  frame.style.width  = `${wPx}px`
  frame.style.height = `${hPx}px`
  await applyHost(doc, host)
  const fontsEl = doc.head.querySelector('[data-tpdf-fonts]')!
  const css = fontBlocks.join('\n')
  if (fontsEl.textContent !== css) fontsEl.textContent = css
}

// Measuring uses a hidden frame in the host body, not a page card: WebKit scales layout
// inside a frame under a zoomed ancestor, and the README recommends zooming the preview.
const measureFrames = new Map<HTMLElement, HTMLIFrameElement>()

async function measureFrameFor(container: HTMLElement, wPx: number, hPx: number, host: HostSnapshot): Promise<HTMLIFrameElement> {
  for (const [owner, frame] of measureFrames) {
    if (!owner.isConnected) { frame.remove(); measureFrames.delete(owner) }
  }
  const existing = measureFrames.get(container)
  if (frameDoc(existing)) return existing!
  existing?.remove()
  const { frame, doc } = await createPageFrame(document.body, wPx, hPx, host, 'measure')
  addPreviewStyle(doc)
  measureFrames.set(container, frame)
  return frame
}

// Past this many pages only the cards in or near the window hold a frame with the content: each card holds all of
// it, so filling every card costs pages times content
const EAGER_PAGES = 10

// loadTimeout: how long the preview waits for fonts, images and stylesheets, in ms, as the export does
type PreviewChrome = {
  header?: PageChromeFn | undefined; footer?: PageChromeFn | undefined; loadTimeout?: number | undefined; signal?: AbortSignal | undefined
}
// A band of every card, `top` px down from the card's top, `height` px tall, each page's HTML
interface PreviewBand { top: number; height: number; html: string[] }

// A container's latest render, which a card filled later shows too: wPx × hPx is the content's layout page, shrunk onto
// a card by `shrink` at `left`, `top`, beside bands `bandW` px wide; a card is the paper's size and cuts what passes it
interface PreviewRender {
  wPx: number; hPx: number; shrink: number; host: HostSnapshot; fontBlocks: string[]
  template: Template; measured: Node[]; lazy: boolean
  left: number; top: number; bandW: number; header?: PreviewBand | undefined; footer?: PreviewBand | undefined
}
const renders = new WeakMap<HTMLElement, PreviewRender>()
const observers = new WeakMap<HTMLElement, IntersectionObserver>()
// the render each card shows, and each card's frame work in order, so a frame is never removed mid-load
const shown = new WeakMap<HTMLDivElement, PreviewRender>()
const cardWork = new WeakMap<HTMLDivElement, Promise<unknown>>()

function onCard(card: HTMLDivElement, work: () => Promise<void> | void): Promise<void> {
  const next = (cardWork.get(card) ?? Promise.resolve()).then(work)
  cardWork.set(card, next.catch(() => undefined))
  return next
}

const pageCards = (container: HTMLElement): HTMLDivElement[] =>
  Array.from(container.querySelectorAll<HTMLDivElement>(':scope > [data-tpdf-page]'))

// a page-sized card, created hidden: the swap reveals it
function addPageCard(container: HTMLElement, wPx: number, hPx: number): HTMLDivElement {
  const card = document.createElement('div')
  card.dataset['tpdfPage'] = ''
  card.style.cssText = `position:relative;width:${wPx}px;height:${hPx}px;overflow:hidden;flex-shrink:0;background:white;box-shadow:0 2px 8px rgba(0,0,0,0.15);display:none;`
  return container.appendChild(card)
}

const cardPart = (card: HTMLDivElement, band?: 'header' | 'footer'): HTMLIFrameElement | null =>
  card.querySelector(band ? `:scope > iframe[data-tpdf-band="${band}"]` : ':scope > iframe:not([data-tpdf-band])')

// A frame of the card, made when it has none or lost its setup, brought up to its size, host CSS and fonts and placed
async function placeFrame(card: HTMLDivElement, r: PreviewRender, band: 'header' | 'footer' | undefined, w: number, h: number, left: number, top: number): Promise<void> {
  let frame = cardPart(card, band)
  if (!frame || !frameDoc(frame)) {
    frame?.remove()
    frame = (await createPageFrame(card, w, h, r.host, 'card')).frame
    if (band) frame.dataset['tpdfBand'] = band
    addPreviewStyle(frame.contentDocument!)
  }
  await prepareFrame(frame, w, h, r.host, r.fontBlocks)
  Object.assign(frame.style, { position: 'absolute', left: `${left}px`, top: `${top}px` })
  return void (band ? undefined : shrinkFrame(frame, r.shrink))
}

function cardFrame(card: HTMLDivElement, r: PreviewRender): Promise<void> {
  return onCard(card, async () => {
    await placeFrame(card, r, undefined, r.wPx, r.hPx, r.left, r.top)
    for (const which of ['header', 'footer'] as const) {
      const band = r[which]
      if (band) await placeFrame(card, r, which, r.bandW, band.height, r.left, band.top)
      else cardPart(card, which)?.remove()
    }
  })
}

function fillCard(card: HTMLDivElement, p: number, r: PreviewRender): void {
  const pageDocument = frameDoc(cardPart(card))
  if (!pageDocument) return
  // the page root, as tall as a page for what sizes itself by it, holding the measured html stand-in moved up to page p
  const inner = pageDocument.createElement('div')
  inner.style.cssText = `position:absolute;top:${-(p * r.hPx)}px;left:0;width:100%;height:${r.hPx}px;margin:0;box-sizing:border-box;`
  for (const node of r.measured) inner.appendChild(pageDocument.importNode(node, true))
  pageDocument.body.replaceChildren(inner)
  for (const which of ['header', 'footer'] as const) {
    const band = r[which], doc = frameDoc(cardPart(card, which))
    if (!band || !doc) continue
    doc.body.replaceChildren()
    if (band.html[p]) layTemplate(bandTemplate(band.html[p]!, { faces: [], fallback: r.template.fallback }), doc, r.bandW / PX_PER_PT)
  }
  shown.set(card, r)
}

function emptyCard(card: HTMLDivElement): void {
  shown.delete(card)
  if (card.querySelector('iframe')) void onCard(card, () => card.querySelectorAll('iframe').forEach(f => f.remove()))
}

// The cards in or near the window where the swap shows them, up to a window's height or width past each edge
function nearCards(cards: HTMLDivElement[]): Set<HTMLDivElement> {
  const hidden = cards.filter(c => c.style.display === 'none')
  for (const c of hidden) c.style.display = ''
  const near = new Set(cards.filter(c => {
    const b = c.getBoundingClientRect()
    return b.height > 0 && b.bottom > -innerHeight && b.top < 2 * innerHeight && b.right > -innerWidth && b.left < 2 * innerWidth
  }))
  for (const c of hidden) c.style.display = 'none'
  return near
}

// A long preview's cards as the window moves: the ones coming into reach get the latest render, the rest let it go
function syncCards(container: HTMLElement): void {
  const r = renders.get(container)
  if (!r?.lazy) return
  const cards = pageCards(container)
  const near = nearCards(cards)
  cards.forEach((card, p) => {
    if (!near.has(card)) { emptyCard(card); return }
    if (shown.get(card) === r && frameDoc(cardPart(card))) return
    shown.set(card, r)
    cardFrame(card, r).then(() => { if (renders.get(container) === r) fillCard(card, p, r) }, () => undefined)
  })
}

// An aborted preview stops before its pages are swapped in, so the container keeps the one before it
async function renderPreview(html: string, container: HTMLElement, config: PageConfig, chrome: PreviewChrome): Promise<void> {
  try {
    chrome.signal?.throwIfAborted()
    await layPreview(html, container, config, chrome)
  } catch (e) {
    if (chrome.signal?.aborted) throw new PdfError('aborted', '[daeepdf] The preview was aborted.', [], { cause: chrome.signal.reason })
    throw e
  }
}

async function layPreview(html: string, container: HTMLElement, config: PageConfig, chrome: PreviewChrome): Promise<void> {
  container.dataset['tpdfPreview'] = ''

  const host     = snapshotHost({ appStyles: config.useAppStyles !== false, wait: chrome.loadTimeout, signal: chrome.signal })
  const template = parseTemplate(html, undefined, undefined, config.fallbackFont ? { url: config.fallbackFont, families: [] } : undefined)
  const { paper, margin, area, bottom } = pageBox(config, template.page)
  const fontBlocks = template.faces.map(f => f.css)
  const areaWPx  = area.width * PX_PER_PT

  // measured with word breaks and page-break spacers, laid out again wider where it reaches past the page as the export
  // does, then cloned into each page, so the preview matches the PDF page for page (@font-face rules: the frame heads)
  const measureFrame = await measureFrameFor(container, areaWPx, area.height * PX_PER_PT, host)
  // a band's height in pt as the export finds it, laid out alone in the measuring frame; the same HTML once
  const heights = new Map<string, number>()
  const bandHeight = async (html: string): Promise<number> => {
    if (!html) return 0
    if (!heights.has(html)) {
      await prepareFrame(measureFrame, areaWPx, area.height * PX_PER_PT, host, fontBlocks)
      const band = layTemplate(bandTemplate(html, { faces: [], fallback: template.fallback }), frameDoc(measureFrame)!, area.width)
      try {
        await waitForLayout(band)
        heights.set(html, band.scrollHeight / PX_PER_PT)
      } finally {
        band.remove()
      }
    }
    return heights.get(html)!
  }
  const bands = (fn: PageChromeFn | undefined, pages: number) => fn ? Array.from({ length: pages }, (_, i) => fn(i + 1, pages)) : []
  const tallest = async (htmls: string[]) => { let h = 0; for (const b of htmls) h = Math.max(h, await bandHeight(b)); return h }
  // the bands grow once from page 1's to the tallest page's, as the export's do
  let headerH = await tallest(bands(chrome.header, 1)), footerH = await tallest(bands(chrome.footer, 1))
  let shrink = 1, pageCount: number, measured: Node[], contentH: number, headers: string[], footers: string[]
  for (let pass = 1; ; pass++) {
    contentH = headerH || footerH ? bottom - area.y - headerH - footerH : area.height
    if (contentH < MIN_PAGE_PT) {
      throw new PdfError('bands-too-tall', `[daeepdf] The header and footer are ${+(headerH + footerH).toFixed(2)}pt tall together, which leaves no room for content on a ${paper.height}pt page${margin ? ' within its margins' : ''}.`)
    }
    const pageWPx = areaWPx, pageHPx = contentH * PX_PER_PT
    shrink = 1
    for (;;) {
      chrome.signal?.throwIfAborted()
      await prepareFrame(measureFrame, pageWPx / shrink, pageHPx / shrink, host, fontBlocks)
      // a page tall, as the export lays it: a last margin past the page's end then adds no page
      const measure = layTemplate({ ...template, faces: [] }, frameDoc(measureFrame)!, area.width / shrink, contentH / shrink)
      try {
        await waitForLayout(measure)
        const wider = shrink === 1 && config.shrinkToFit !== false && printWidth(measure, pageWPx)
        if (wider) {
          shrink = pageWPx / Math.min(wider, pageWPx * MAX_SHRINK)
          continue
        }
        applyPageBreaks(measure, pageHPx / shrink, () => contentBottom(measure))
        pageCount = contentPages(measure, pageHPx / shrink)
        measured = Array.from(measure.childNodes).map(n => n.cloneNode(true))
        break
      } finally {
        measure.remove()
      }
    }
    headers = bands(chrome.header, pageCount)
    footers = bands(chrome.footer, pageCount)
    const [h, f] = [await tallest(headers), await tallest(footers)]
    if (pass === 1 && (h > headerH || f > footerH)) {
      headerH = Math.max(headerH, h)
      footerH = Math.max(footerH, f)
      continue
    }
    break
  }

  const px = (pt: number) => pt * PX_PER_PT, top = area.y + headerH
  const r: PreviewRender = {
    wPx: px(area.width) / shrink, hPx: px(contentH) / shrink, shrink, host, fontBlocks, template, measured, lazy: pageCount > EAGER_PAGES,
    left: px(area.x), top: px(top), bandW: px(area.width),
    header: headerH ? { top: px(area.y), height: px(headerH), html: headers } : undefined,
    footer: footerH ? { top: px(top + contentH), height: px(footerH), html: footers } : undefined,
  }

  // checked where the cards go in, so a container attached while the template is laid out works: past EAGER_PAGES no
  // card may make a frame, the one other place that checks
  attached(container)
  const cards = pageCards(container)
  const paperWPx = paper.width * PX_PER_PT, paperHPx = paper.height * PX_PER_PT
  while (cards.length < pageCount) cards.push(addPageCard(container, paperWPx, paperHPx))
  const pages = cards.slice(0, pageCount)
  const filled = r.lazy ? nearCards(pages) : new Set(pages)
  await Promise.all(Array.from(filled, card => cardFrame(card, r)))
  chrome.signal?.throwIfAborted()

  // Atomic swap: every page in reach fills in the same task, so nothing flashes between renders
  renders.set(container, r)
  pages.forEach((card, p) => {
    if (filled.has(card)) fillCard(card, p, r)
    else emptyCard(card)
    card.style.width  = `${paperWPx}px`
    card.style.height = `${paperHPx}px`
    card.style.display = ''
    card.style.marginBottom = p < pageCount - 1 ? `${PAGE_GAP_PX}px` : ''
  })
  const observer = observers.get(container), keep = new Set<Element>(pages)
  for (const child of Array.from(container.children)) {
    if (keep.has(child) || child.tagName === 'STYLE') continue
    observer?.unobserve(child)
    child.remove()
  }
  if (!r.lazy) return
  if (!observer) observers.set(container, new IntersectionObserver(() => syncCards(container)))
  for (const card of pages) observers.get(container)!.observe(card)
  syncCards(container)
}

// From the headings, each a level below the nearest higher-ranked one before it, as Chrome's; or the caller's, a target
// id taking its element's page and y. One no element has, or past the last page, goes, the ones under it moving up
function resolveBookmarks(bookmarks: BookmarkEntry[] | true, capture: HTMLCapture, report: ExportReport): BookmarkEntry[] {
  if (bookmarks === true) {
    const open: number[] = []
    return (capture.headings ?? []).map(h => {
      while (open.length && open.at(-1)! >= h.rank) open.pop()
      open.push(h.rank)
      return { title: h.title, page: h.page, y: h.y, level: open.length - 1 }
    })
  }
  const out: BookmarkEntry[] = [], dropped: number[] = []
  for (const b of bookmarks) {
    const level = b.level ?? 0
    while (dropped.length && dropped.at(-1)! >= level) dropped.pop()
    const at = b.target === undefined ? undefined : capture.anchors.get(b.target)
    const missing = b.target !== undefined ? !at && `#${b.target}, which no element has`
      : (b.page ?? 1) > capture.pageCount && `page ${b.page}, past the document's last, ${capture.pageCount}`
    if (missing) {
      report.warn('bookmark-target-missing', `The bookmark "${b.title}" points at ${missing} – left out.`)
      dropped.push(level)
      continue
    }
    out.push({ ...b, ...at && { page: at.page, y: at.y, struct: at.struct }, level: level - dropped.length })
  }
  return out
}

// PDF/UA wants alternative text on every figure; that is the template's markup to fix
function warnFiguresWithoutAlt(root: StructNode, report: ExportReport): void {
  let missing = 0
  const walk = (node: StructNode): void => {
    if (node.tag === 'Figure' && !node.alt) missing++
    for (const kid of node.kids) if (isStructNode(kid)) walk(kid)
  }
  walk(root)
  if (missing) report.warn('alt-missing', `PDF/UA: ${missing} image(s) have no alternative text – add alt (or alt="" for decoration), aria-label, or an SVG <title>.`)
}

export async function renderHTMLtoPDF(
  html:    string,
  config:  PageConfig,
  options: HTMLToPDFOptions = {},
  fonts:   FontBridgeMap   = {},
): Promise<Uint8Array> {
  // PDF/A forbids encryption, which the caller learns at once
  if (options.pdfA && options.security) throw new PdfError('pdfa-encryption', PDFA_SECURITY_ERROR)
  if (options.pdfUA && !options.metadata?.title?.trim()) throw new PdfError('missing-title', PDFUA_TITLE_ERROR)
  await initEngine()
  const taggedPdf = !!(options.taggedPdf || options.pdfA || options.pdfUA)
  // the templates' fonts, which no later export may draw with
  const owned: ManifestEntry[] = []
  const report = options.report ?? new ExportReport()
  const raster = new RasterBudget({ report, signal: options.signal, wait: options.loadTimeout ?? LOAD_WAIT_MS, flatForms: options.fillable === false })
  try {
    raster.signal?.throwIfAborted()
    const capture = await fromHTML(
      html, config, fonts, { header: options.header, footer: options.footer }, taggedPdf, owned, raster,
    )
    const { commands, anchors, structRoot, pageCount } = capture
    report.pages = pageCount
    raster.signal?.throwIfAborted()
    await rasterizeSVGs(commands, raster)
    if (options.pdfA) await decodeCmykJpegs(commands, raster)
    raster.signal?.throwIfAborted()
    if (options.pdfUA && structRoot) warnFiguresWithoutAlt(structRoot, report)

    const shim: DocDefinition = {
      config:    { size: capture.paper },
      // the document's language is the template's <html lang> unless the metadata names one
      metadata:  capture.lang && !options.metadata?.language ? { ...options.metadata, language: capture.lang } : options.metadata,
      security:  options.security,
      bookmarks: options.bookmarks && resolveBookmarks(options.bookmarks, capture, report),
      pdfA:      !!options.pdfA,
      pdfUA:     !!options.pdfUA,
    }

    const pdf = applyToPDF(commands, shim, anchors, structRoot, pageCount, raster)
    // the writer runs through without a break, so an abort during it lands here
    raster.signal?.throwIfAborted()
    if (options.strict && report.warnings.length) {
      throw new PdfError('strict', `[daeepdf] Strict: the export had ${report.warnings.length} warning(s) – ${report.warnings.map(w => w.message).join(' ')}`, report.warnings)
    }
    return pdf
  } catch (e) {
    if (options.signal?.aborted) throw new PdfError('aborted', '[daeepdf] The export was aborted.', report.warnings, { cause: options.signal.reason })
    throw e
  } finally {
    releaseFonts(owned)
  }
}
