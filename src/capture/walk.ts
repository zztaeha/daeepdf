import type { DrawCommand, Affine } from '../shared/index.js'
import { pivotAffine, transformBox, opsBounds, translateOps, pruneStructTree } from '../shared/index.js'
import {
  PHASE, paintOrder, setPhase, domRectToPt, paginate, paginateSpan, cssBlendToPdf, stackOpacity, stackBlend, PX_PER_PT, type WalkerCtx, type StackLayer, type FontBridgeMap,
  enterStruct, enterStructTag, exitStruct, tagStructContent, restoreStyleAttr, inlineComputedStyle, transformOrigin,
  isFlexOrGrid, clipsOverflow, BREAK_ATTR,
} from './types.js'
import { buildRegisteredFontMap } from './fonts.js'
import { canvasBox, canvasSource, standIns } from './pagecanvas.js'
import { DETAILS_LABELS } from './css/detailslabels.js'
import { contentInsets, parseBorderRadius, insetBorderRadius, insetBox, type Box, styleOf } from './css/css.js'
import { parseClipPath, parseCssClip, type ClipShape } from './css/clippath.js'
import { applyCounters, applyListItemCounter, authorCounterStyles, contentAlt, popCounters } from './css/counters.js'
import { loadBorderImage, emitBorderImage } from './css/borderimage.js'
import { hasTransform, transformMatrix, TRANSFORM_PROPS } from './css/transform.js'
import { hasFilter, emitFilteredElement } from './css/filters.js'
import { RasterBudget } from './raster/canvaspaint.js'
import { hasMask, emitMaskedElement } from './css/mask.js'
import { authorFeatureValues, emitBox, emitColumnRules, emitListMarker, pseudoContent, captureTextNode, captureVerticalTextNode, emitLinks, emitFormField, captureAnchor, captureHeading } from './emit.js'
import { emitImage, emitInlineSVG, emitCanvas, resolveBgImages } from './images.js'
import { collapsedBorders, partCells } from './tableborders.js'
import { InkOutlines } from './ink.js'

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'META', 'LINK', 'HEAD', 'TITLE', 'TEMPLATE'])

// Each page a clip-path's box spans holds its own copy of the path: how many segments a walk may copy so in all
const MAX_CLIP_COPIES = 1_000_000

// The shape to copy `copies` more times: past the walk's budget for copies of paths, a path's bounds stand in for it
function budgeted(shape: ClipShape, copies: number, ctx: WalkerCtx): ClipShape {
  if (shape.kind !== 'path' || copies < 1) return shape
  const cost = shape.ops.length * copies
  if (cost <= ctx.clipCopies.left) { ctx.clipCopies.left -= cost; return shape }
  if (ctx.clipCopies.left >= 0) ctx.raster.report.warn('limit-reached', `clip-path shapes repeated on the pages they span reached ${MAX_CLIP_COPIES} segments – later ones clip to their bounding boxes.`)
  ctx.clipCopies.left = -1
  return { kind: 'rect', ...opsBounds(shape.ops) }
}

const clipPush = (shape: ClipShape, page: number, dx: number, dy: number): DrawCommand => shape.kind === 'rect'
  ? { type: 'clip-push', page, x: shape.x + dx, y: shape.y + dy, w: shape.w, h: shape.h, radius: shape.radius }
  : { type: 'clip-push', page, path: translateOps(shape.ops, dx, dy), evenOdd: shape.evenOdd }

function captureAnyTextNode(node: Text, parent: Element, parentStyle: CSSStyleDeclaration, ctx: WalkerCtx): void {
  if (parentStyle.writingMode !== 'horizontal-tb') {
    captureVerticalTextNode(node, parentStyle, ctx)
  } else {
    captureTextNode(node, parent, parentStyle, ctx)
  }
}

// The content tagged to the innermost structure element (a command per page a run spans, or per word on the bidi and
// justify paths); the rest is marked as an artifact
const TEXT_CONTENT:   ReadonlySet<DrawCommand['type']> = new Set(['text'])
const FIGURE_CONTENT: ReadonlySet<DrawCommand['type']> = new Set(['image', 'raw-image', 'path', 'form'])
const MARKER_CONTENT: ReadonlySet<DrawCommand['type']> = new Set(['text', 'path'])

function tagContent(ctx: WalkerCtx, cmds: DrawCommand[], types: ReadonlySet<DrawCommand['type']>): void {
  if (!ctx.struct) return
  for (const cmd of cmds) {
    if (!types.has(cmd.type) || (cmd.type === 'text' && cmd.spill)) continue
    const tagged = tagStructContent(ctx, cmd.page)
    if (tagged) Object.assign(cmd, { mcid: tagged.mcid, structTag: tagged.tag })
  }
}

// Walks a capture root (content, header or footer) in a fresh context: its own box and counters first, as the
// template's body and :root styles land on it, then its content; nothing outlives the walk, so no counter pop.
export async function walkRoot(
  root: Element, pageW: number, pageH: number, fontMap: FontBridgeMap, extra: Partial<WalkerCtx> = {}, pageCount = 1,
): Promise<WalkerCtx> {
  const ctx: WalkerCtx = {
    containerRect:   root.getBoundingClientRect(),
    pageH,
    pageW,
    pageCount,
    viewport:        { w: innerWidth / PX_PER_PT, h: innerHeight / PX_PER_PT },
    commands:        [],
    anchors:         new Map(),
    headings:        [],
    fontMap,
    registeredFonts: buildRegisteredFontMap((standIns(root)?.html ?? root as HTMLElement).dataset['tpdfScope']),
    opacityStack:    [],
    blendStack:      [],
    counters:        new Map(),
    scopedCounters:  [],
    quoteDepth:      { n: 0 },
    counterStyles:   authorCounterStyles(root.ownerDocument),
    featureValues:   authorFeatureValues(root.ownerDocument),
    fieldCounter:    { n: 0 },
    fontBoxes:       new Map(),
    fontLines:       new Map(),
    clampBoxes:      new Map(),
    tableCells:      new Map(),
    fontBytes:       { n: 0 },
    clipCopies:      { left: MAX_CLIP_COPIES },
    images:          new Map(),
    ink:             new InkOutlines(),
    raster:          new RasterBudget(),
    blends:          new Map(),
    ...extra,
  }
  const s = styleOf(root)
  applyCounters(ctx.counters, s)
  const bg = await resolveBgImages(s, ctx)
  const borderImage = await loadBorderImage(root, s, ctx)
  const table = tableQueue(s)
  // paint containment clips the root's content to its padding box as any box's; its overflow is the viewport's, no clip
  const clipped = /paint|strict|content/.test(s.contain) || (s as any).contentVisibility === 'auto'
  emitQueuedBox(root, s, ctx, bg, !!borderImage, table)
  if (borderImage) emitBorderImage(root, s, ctx, borderImage)
  const restore = await paintCanvas(root, ctx)
  try {
    const clip = clipped ? paddingClip(root, s, ctx) : null
    const rootPaint = ctx.commands.length
    const clipSpans = clip ? paginateSpan(clip.y, Math.max(clip.h, 1e-3), ctx) : []
    for (const { page, y } of clipSpans) ctx.commands.push({ type: 'clip-push', page, x: clip!.x, y, w: clip!.w, h: clip!.h, radius: clip!.radius })
    if (!skipsContents(root.tagName.toUpperCase(), s)) {
      await paintTable(table, ctx, rootPaint, [], () => paintStackingContext(ctx, () => walkChildren(root, s, { ...ctx, rootStacking: ctx.stacking })))
    }
    for (const { page } of clipSpans) ctx.commands.push({ type: 'clip-pop', page })
    if (clip) dropUnclipped(ctx, rootPaint, clipSpans)
  } finally {
    restore()
  }
  return ctx
}

// A template's canvas under every page (pagecanvas.ts); html's own box then paints none of it, nor body's where the
// canvas took body's. Returns what puts their styles back
async function paintCanvas(root: Element, ctx: WalkerCtx): Promise<() => void> {
  const stands = standIns(root)
  if (!stands) return () => undefined
  const { html, body } = stands, source = canvasSource(html, body)
  if (source) {
    const r = ctx.containerRect
    const box = root.appendChild(canvasBox(source, html, root, new DOMRect(r.left, r.top, r.width, ctx.pageCount * ctx.pageH * PX_PER_PT), root as HTMLElement))
    try {
      const s = styleOf(box)
      emitBox(box, s, ctx, await resolveBgImages(s, ctx), 'background')
    } finally {
      box.remove()
    }
  }
  const muted = source === body && body ? [html, body] : [html], saved = muted.map(el => el.getAttribute('style'))
  for (const el of muted) el.style.setProperty('background', 'none', 'important')
  return () => muted.forEach((el, i) => restoreStyleAttr(el, saved[i]!))
}

export async function walkChildren(
  parent:      Element,
  parentStyle: CSSStyleDeclaration,
  ctx:         WalkerCtx,
): Promise<void> {
  // counters a child resets stay in scope for its following siblings, so they pop when this parent's children end
  const childCounters: string[] = [], inScope = new Set<string>()
  if (parent.localName === 'details' && !parent.querySelector(':scope > summary')) await walkDefaultSummary(parent, parentStyle, ctx)
  for (const child of shownChildren(parent)) {
    if (child.nodeType === Node.TEXT_NODE) {
      const startIdx = ctx.commands.length
      captureAnyTextNode(child as Text, parent, parentStyle, ctx)
      tagContent(ctx, ctx.commands.slice(startIdx), TEXT_CONTENT)
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      ctx.siblingCounters = inScope
      for (const name of await walkChild(child as Element, parentStyle, ctx)) { childCounters.push(name); inScope.add(name) }
    }
  }
  popCounters(ctx.counters, childCounters)
}

// A <details> without a <summary> shows its shadow tree's default one, out of the walk's reach: a real one, labeled as
// Chrome labels it in English, stands in while it's walked, gone before the children are, so no selector sees it
async function walkDefaultSummary(details: Element, s: CSSStyleDeclaration, ctx: WalkerCtx): Promise<void> {
  const summary = defaultSummary(details)
  try { await walkChild(summary, s, ctx) } finally { summary.remove() }
}

// A <details>' default summary as a real one in its place, for as long as the caller needs its box
export function defaultSummary(details: Element): HTMLElement {
  const doc = details.ownerDocument
  ensurePseudoOffRule(doc)
  const summary = doc.createElement('summary')
  summary.textContent = defaultLabel(doc)
  summary.setAttribute(PSEUDO_ATTR, 'before after summary')
  stands.add(summary)
  details.prepend(summary)
  return summary
}

// Chrome's default summary label is in its UI language, which no page can read: of its translations, the one whose
// summary lays out as the default one does, else the English, found once
let label: string | undefined
function defaultLabel(doc: Document): string {
  if (label !== undefined) return label
  const box = doc.createElement('div')
  box.style.cssText = 'all:initial!important;display:block!important;position:absolute!important;visibility:hidden!important;font-size:64px!important'
  const probe = (text?: string) => {
    const details = box.appendChild(doc.createElement('details'))
    details.style.cssText = 'all:revert!important;display:block!important;width:max-content!important'
    if (text === undefined) return details
    const summary = details.appendChild(doc.createElement('summary'))
    summary.setAttribute(PSEUDO_ATTR, 'before after summary')
    summary.textContent = text
    return details
  }
  const own = probe(), probes = DETAILS_LABELS.map(probe)
  doc.documentElement.appendChild(box)
  const size = (el: Element) => { const r = el.getBoundingClientRect(); return [r.width, r.height] as const }
  const [w, h] = size(own)
  label = DETAILS_LABELS.find((_, i) => { const [pw, ph] = size(probes[i]!); return Math.abs(pw - w) < 0.01 && Math.abs(ph - h) < 0.01 }) ?? 'Details'
  box.remove()
  return label
}

// A closed <details> shows only its summary: Chrome hides the rest, its ::details-content, with content-visibility:
// hidden, read from that pseudo-element where the engine has one (an author can show it)
export function shownChildren(parent: Element): ChildNode[] {
  const all = Array.from(parent.childNodes)
  if (parent.localName !== 'details') return all
  const cv = (styleOf(parent, '::details-content') as any).contentVisibility
  if (cv ? cv !== 'hidden' : (parent as HTMLDetailsElement).open) return all
  const summary = parent.querySelector(':scope > summary')
  return all.filter(n => n === summary)
}

// Positioned elements, and flex or grid items with a z-index, paint in a layer of the
// enclosing stacking context rather than in place; null means normal flow
function paintLayerZ(el: Element, parentStyle: CSSStyleDeclaration): number | null {
  const s = styleOf(el)
  const z = parseInt(s.zIndex, 10)
  if (!isNaN(z) && (s.position !== 'static' || isFlexOrGrid(parentStyle.display))) return z
  // a stacking context paints at 0 among the positioned boxes, in tree order, as Blink's z-order list paints it
  return s.position !== 'static' || isStackingContext(el, s) ? 0 : null
}

// What a page break adds (breaks.ts) counts toward no counter: Chrome's print paints a repeated header or footer row,
// or a cut cell's rest, as the same box again
const counts = (el: Element) => !el.closest(`[${BREAK_ATTR}]`)

// The layer is registered before the walk, so layers keep tree order within a z
async function walkChild(el: Element, parentStyle: CSSStyleDeclaration, ctx: WalkerCtx): Promise<string[]> {
  const scopedFrom = ctx.scopedCounters?.length ?? 0
  try {
    return await walkChildBody(el, parentStyle, ctx)
  } finally {
    // the instances it nested inside a style containment end with it
    popCounters(ctx.counters, ctx.scopedCounters?.splice(scopedFrom) ?? [])
  }
}

async function walkChildBody(el: Element, parentStyle: CSSStyleDeclaration, ctx: WalkerCtx): Promise<string[]> {
  const fixedFrom = ctx.fixedElements?.length ?? 0
  const z = ctx.stacking ? paintLayerZ(el, parentStyle) : null
  if (z === null) {
    const counters = await walkElement(el, ctx)
    markFixed(ctx, ctx.absLayers ?? ctx.stacking, fixedFrom, 0)
    return counters
  }
  const layer: StackLayer = { z, commands: [] }
  paintsAsOne.add(el)
  const escapes = ctx.absLayers && /^(absolute|fixed)$/.test(styleOf(el).position)
  const layers = escapes ? ctx.absLayers! : ctx.stacking!
  layers.push(layer)
  // a positioned table part still queues its box on its table: Chrome keeps collapsed borders over it too
  partBoxes.set(layer.commands, partBoxes.get(ctx.commands) ?? null)
  // one escaping a group keeps the group's opacity and blend, and those around it
  const stacks = escapes && ctx.escapeStacks ? stacksAround(ctx) : { opacity: [...ctx.opacityStack], blend: [...ctx.blendStack] }
  const counters = await walkElement(el, { ...ctx, commands: layer.commands, opacityStack: stacks.opacity, blendStack: stacks.blend,
    ...escapes && { escapeStacks: undefined } })
  markFixed(ctx, layers, fixedFrom, z)
  return counters
}

// A fixed box in a stacking context or clip below the root's has no mark of its own: its copies paint just after the
// outermost such box around it in the root's order (Chrome's print), at a mark as captureFixedElement leaves
function markFixed(ctx: WalkerCtx, layers: StackLayer[] | undefined, from: number, z: number): void {
  if (!layers || layers !== ctx.rootStacking) return
  for (const fixed of ctx.fixedElements?.slice(from) ?? []) {
    if (fixed.at) continue
    fixed.at = { type: 'form', page: 1, dy: 0, commands: [] }
    layers.push({ z, commands: [fixed.at] })
  }
}

// A collapsed table paints its parts' backgrounds, then their borders, then its content (CSS 2.1 Appendix E), as Chrome
// does: parts painting into its list, or a layer in it, queue their boxes there; a null entry paints them in place
interface PartBoxes { backgrounds: DrawCommand[]; borders: DrawCommand[] }
const partBoxes = new WeakMap<DrawCommand[], PartBoxes | null>()
const TABLE_PART = /^table-(?!caption)/

// A table's own queue, null when its borders are separated; undefined for any other box
function tableQueue(s: CSSStyleDeclaration): PartBoxes | null | undefined {
  if (!/^(inline-)?table$/.test(s.display)) return undefined
  return s.borderCollapse === 'collapse' ? { backgrounds: [], borders: [] } : null
}

// Boxes walked with their transform switched off (captureTransformedElement), which their style no longer shows
const untransformed = new WeakSet<Element>()

// A table part moved off its table's grid, by itself, its row or its group: relatively by an offset, or transformed
function offGrid(el: Element): boolean {
  for (let at: Element | null = el; at; at = at.parentElement) {
    const s = styleOf(at)
    if (/^(inline-)?table$/.test(s.display)) return false
    if ((s.position === 'relative' && (parseFloat(s.left) || parseFloat(s.top))) || s.transform !== 'none' || untransformed.has(at)) return true
  }
  return false
}

// A collapsed table's borders and its parts' are resolved and drawn by the table (tableborders.ts)
function emitQueuedBox(
  el: Element, s: CSSStyleDeclaration, ctx: WalkerCtx, bg: Parameters<typeof emitBox>[3], borderImage: boolean, queue: PartBoxes | null | undefined,
): void {
  const table = /^(inline-)?table$/.test(s.display)
  const collapsed = s.borderCollapse === 'collapse' && (table || TABLE_PART.test(s.display))
  const cells = partCells(el, s, ctx, collapsed && !table && offGrid(el))
  if (!queue) return emitBox(el, s, ctx, bg, borderImage || collapsed ? 'no-border' : 'all', cells)
  emitBox(el, s, { ...ctx, commands: queue.backgrounds }, bg, 'no-border', cells)
  if (table) for (const line of collapsedBorders(el, ctx)) queue.borders.push(line)
}

// paint() with a table's queue open on ctx's list, then the queued boxes put back at `at`, ahead of what it painted:
// the backgrounds under a copy of the table's own overflow clip (`clip`, its pushes), the borders outside it, as Chrome
async function paintTable(
  table: PartBoxes | null | undefined, ctx: WalkerCtx, at: number, clip: DrawCommand[], paint: () => Promise<void>,
  phase: number = PHASE.block,
): Promise<void> {
  const outer = partBoxes.get(ctx.commands)
  if (table !== undefined) partBoxes.set(ctx.commands, table)
  await paint()
  if (table !== undefined) partBoxes.set(ctx.commands, outer ?? null)
  if (!table) return
  const content = ctx.commands.splice(at)
  // the parts' boxes and the collapsed borders are the table's own painting, in its phase (Appendix E)
  setPhase(table.backgrounds, 0, phase)
  setPhase(table.borders, 0, phase)
  const pops: DrawCommand[] = table.backgrounds.length ? clip.map(c => ({ type: 'clip-pop', page: c.page })) : []
  const pushes = pops.length ? clip.map(c => ({ ...c })) : []
  for (const list of [pushes, table.backgrounds, pops, table.borders, content]) for (const c of list) ctx.commands.push(c)
}

// The will-change names Chrome makes a containing block for, as it would for a filter or a transform
const WILL_FILTER = new Set(['filter', '-webkit-filter', 'backdrop-filter'])
const WILL_TRANSFORM = new Set(['transform', '-webkit-transform', 'translate', 'rotate', 'scale', 'perspective', '-webkit-perspective',
  'transform-style', 'offset', 'offset-path', 'offset-position'])

// No box, or an inline box that isn't atomic (a ruby box too), which no transform or containment applies to (CSS
// Transforms 1, CSS Containment 2)
const inlineBox = (s: CSSStyleDeclaration) => s.display === 'contents' || /^(inline( list-item)?|ruby(-[a-z]+)*)$/.test(s.display)
// Replaced elements and a fieldset: Chrome lays these out as one box whatever their display
const ATOMIC_TAGS = new Set(['IMG', 'SVG', 'CANVAS', 'VIDEO', 'AUDIO', 'IFRAME', 'OBJECT', 'EMBED', 'FIELDSET'])
const transforms = (tag: string, s: CSSStyleDeclaration) => hasTransform(s) && (!inlineBox(s) || ATOMIC_TAGS.has(tag))
// Containment and overflow apply to none of those inline boxes, nor to an internal table box but a cell
const contains = (s: CSSStyleDeclaration) => !inlineBox(s) && !/^table-(row|column|header|footer)/.test(s.display)
// Overflow clips by axis ("hidden auto" clips too); paint containment clips the same boxes (CSS Containment 2), as
// content-visibility:auto implies it
export const clipsContent = (s: CSSStyleDeclaration) => contains(s) &&
  (clipsOverflow(s.overflowX) || clipsOverflow(s.overflowY) || /paint|strict|content/.test(s.contain) || (s as any).contentVisibility === 'auto')
// Browsers clip descendants to the padding box, rect and radius both inset by the border: the outer curve alone lets a
// square child corner paint over the border ring
const paddingClip = (el: Element, s: CSSStyleDeclaration, ctx: WalkerCtx) =>
  insetBox('padding-box', s, domRectToPt(el.getBoundingClientRect(), ctx.containerRect), parseBorderRadius(s, el))
// How far past the page an axis a clip leaves open reaches, in pt
const OPEN = 10000
// What a box's overflow clips to (CSS Overflow 4): overflow: clip on one axis leaves the other open, its edge grown by
// overflow-clip-margin from the box it names; paint containment cuts both axes at the padding box
function overflowClip(el: Element, s: CSSStyleDeclaration, ctx: WalkerCtx) {
  const contained = /paint|strict|content/.test(s.contain) || (s as any).contentVisibility === 'auto'
  const openX = !contained && !clipsOverflow(s.overflowX), openY = !contained && !clipsOverflow(s.overflowY)
  let box = paddingClip(el, s, ctx)
  if (!contained && (s.overflowX === 'clip' || s.overflowY === 'clip')) {
    const [, edge = 'padding-box', length = '0px'] = /^(?:(content-box|padding-box|border-box)\s*)?([\d.]+px)?$/
      .exec(String((s as any).overflowClipMargin ?? '').trim()) ?? []
    const m = parseFloat(length) / PX_PER_PT || 0
    const at = insetBox(edge, s, domRectToPt(el.getBoundingClientRect(), ctx.containerRect), parseBorderRadius(s, el))
    box = { x: at.x - m, y: at.y - m, w: at.w + 2 * m, h: at.h + 2 * m, radius: insetBorderRadius(at.radius, -m, -m, -m, -m) }
  }
  return openX || openY ? { ...box, x: openX ? -OPEN : box.x, w: openX ? ctx.pageW + 2 * OPEN : box.w, radius: undefined, openY } : { ...box, openY }
}
// content-visibility:hidden, as Chrome prints it: the box but none of its contents, on a box containment applies to or
// a replaced one, not on a table
const skipsContents = (tag: string, s: CSSStyleDeclaration) =>
  (s as any).contentVisibility === 'hidden' && (contains(s) || ATOMIC_TAGS.has(tag)) && !/table$/.test(s.display)
// Style containment, from contain or content-visibility (CSS Containment 2), which scopes counters
const containsStyle = (s: CSSStyleDeclaration) => /\b(style|strict|content)\b/.test(s.contain) || /^(auto|hidden)$/.test((s as any).contentVisibility ?? '')

// Holds its position:fixed descendants in place of the page (no copies, no page count of their own), as Chrome's
// print: a filter on any box, a transform or containment on all but an inline box, containment not on table rows
export function holdsFixed(s: CSSStyleDeclaration): boolean {
  const any = s as any, will = s.willChange.split(/,\s*/)
  if (s.display === 'contents') return false
  if (hasFilter(s) || (any.backdropFilter ?? 'none') !== 'none' || will.some(p => WILL_FILTER.has(p))) return true
  if (inlineBox(s)) return false
  if (hasTransform(s) || s.perspective !== 'none' || s.transformStyle === 'preserve-3d' || (any.offsetPath ?? 'none') !== 'none' ||
    will.some(p => WILL_TRANSFORM.has(p))) return true
  return contains(s) &&
    (/layout|paint|strict|content/.test(s.contain) || /^(auto|hidden)$/.test(any.contentVisibility ?? '') || will.includes('contain'))
}

function isStackingContext(el: Element, s: CSSStyleDeclaration): boolean {
  if (s.zIndex !== 'auto' && (s.position !== 'static' || isFlexOrGrid(styleOf(el.parentElement ?? el).display))) return true
  const any = s as any
  return s.position === 'fixed' || s.position === 'sticky' || parseFloat(s.opacity) < 1 ||
    s.mixBlendMode !== 'normal' || s.isolation === 'isolate' || (any.clipPath ?? 'none') !== 'none' ||
    (any.backdropFilter ?? 'none') !== 'none' || (contains(s) && /layout|paint|strict|content/.test(s.contain)) ||
    /opacity|isolation|mix-blend-mode|clip-path|mask|filter/.test(s.willChange) ||
    (!inlineBox(s) && (hasTransform(s) || s.perspective !== 'none' || /transform|perspective/.test(s.willChange)))
}

// CSS painting order (Appendix E): negative z layers, the flow in its phases (paintOrder), then positioned layers by z,
// ties in tree order. Layers come from any depth below the context.
export async function paintStackingContext(ctx: WalkerCtx, paint: () => Promise<void>): Promise<void> {
  const outer = ctx.stacking
  const layers: StackLayer[] = []
  ctx.stacking = layers
  const at = ctx.commands.length
  try {
    await paint()
  } finally {
    ctx.stacking = outer
  }
  layers.sort((a, b) => a.z - b.z)
  const flow = ctx.commands.splice(at), region: DrawCommand[] = []
  // each layer as one, painted as if a stacking context, below the flow or above it
  const add = (layer: StackLayer, phase: number) => { setPhase(layer.commands, 0, phase, true); for (const c of layer.commands) region.push(c) }
  for (const layer of layers) if (layer.z < 0) add(layer, PHASE.negative)
  for (const c of flow) region.push(c)
  for (const layer of layers) if (layer.z >= 0) add(layer, PHASE.positive)
  for (const c of paintOrder(region)) ctx.commands.push(c)
}

// Paints as one in its stacking context's flow (Appendix E, CSS Flexbox 4): a float in the float phase; an
// inline-block, flex or grid item in the inline one; null when its parts paint in their phases (positioned: a layer)
function paintUnit(el: Element, s: CSSStyleDeclaration): number | null {
  if (s.position !== 'static') return null
  const parent = el.parentElement && styleOf(el.parentElement).display
  if (parent && isFlexOrGrid(parent)) return PHASE.inline
  if (s.cssFloat !== 'none') return PHASE.float
  return /^inline-(block|flex|grid|table)$|^inline flow-root$/.test(s.display) ? PHASE.inline : null
}

// Boxes painted as one, a layer or a unit (paintUnit), whose own box goes under all they hold
const paintsAsOne = new WeakSet<Element>()

// A long walk hands the main thread back every SLICE_MS, so the page stays responsive and an abort lands mid-walk:
// through a message, which a background tab doesn't throttle as it does timers
const SLICE_MS = 25
let sliceStart = 0
async function breathe(ctx: WalkerCtx): Promise<void> {
  if (performance.now() - sliceStart > SLICE_MS) {
    await new Promise<void>(resolve => { const { port1, port2 } = new MessageChannel(); port1.onmessage = () => resolve(); port2.postMessage(null) })
    sliceStart = performance.now()
  }
  ctx.raster.signal?.throwIfAborted()
}

// Returns the counter names the element's own properties pushed, which its following siblings still see, so the parent
// pops them
async function walkElement(el: Element, ctx: WalkerCtx): Promise<string[]> {
  await breathe(ctx)
  const tag = el.tagName.toUpperCase()
  if (SKIP_TAGS.has(tag)) return []

  const s = styleOf(el)
  // display:none elements neither render nor affect counters, per spec
  if (s.display === 'none') return []

  // entered around the whole dispatch, so every return below leaves it balanced
  const structEntry = enterStruct(el, tag, s, ctx)
  // opacity:0 paints nothing, as Chrome's print skips it: its text, links and fields go, all it holds walked in place
  // (its counters and anchors stay)
  const unpainted = parseFloat(s.opacity) === 0 ? ctx.commands.length : -1
  if (unpainted >= 0) ctx = { ...ctx, absLayers: undefined, fixedElements: undefined }
  const unitAt = ctx.commands.length, unit = paintUnit(el, s)
  if (unit !== null) paintsAsOne.add(el)
  try {
    // position:fixed repeats on every page (captureFixedElement); a header or footer has no fixedElements, so there it
    // is walked in place
    if (s.position === 'fixed' && ctx.fixedElements) {
      return await captureFixedElement(el, tag, s, ctx)
    }

    // a transformed subtree is walked untransformed into its own list, which a cm places (captureTransformedElement)
    if (transforms(tag, s)) {
      return await captureTransformedElement(el, tag, s, ctx)
    }

    return await walkElementBody(el, tag, s, ctx)
  } finally {
    if (unpainted >= 0) dropUnclipped(ctx, unpainted, [])
    else if (unit !== null) setPhase(ctx.commands, unitAt, unit, true)
    exitStruct(ctx, structEntry)
  }
}

// Walked once, in place so its styles cascade as they are, into its own list, which fromDOM copies onto every page once
// the page count is known
async function captureFixedElement(el: Element, tag: string, s: CSSStyleDeclaration, ctx: WalkerCtx): Promise<string[]> {
  const subCtx: WalkerCtx = {
    ...ctx, commands: [], opacityStack: [...ctx.escapeStacks?.opacity ?? [], ...ctx.opacityStack],
    blendStack: [...ctx.escapeStacks?.blend ?? [], ...ctx.blendStack], escapeStacks: undefined,
  }
  const counters = transforms(tag, s)
    ? await captureTransformedElement(el, tag, s, subCtx)
    : await walkElementBody(el, tag, s, subCtx)
  // In the root's stacking context its layer (ctx draws there) takes a mark that fromDOM replaces with its copies, so
  // they paint in z and tree order with each page's content; deeper, a clip may be open, so markFixed marks it later
  const layers = ctx.absLayers ?? ctx.stacking
  const at: DrawCommand | undefined = layers && layers === ctx.rootStacking ? { type: 'form', page: 1, dy: 0, commands: [] } : undefined
  if (at) ctx.commands.push(at)
  const cut = fixedCuts(el, ctx)
  if (cut) fixedClips.set(subCtx.commands, cut)
  ctx.fixedElements!.push({ commands: subCtx.commands, at })
  return counters
}

// How fromDOM cuts the copies of a fixed element's drawing, by its list: the clip-pushes on `page` of the copy laid out
// from page `from` (a run-on of it lies a page or more below)
export const fixedClips = new WeakMap<DrawCommand[], (from: number, page: number) => DrawCommand[]>()

// As Chrome's print, by Blink's clip tree: a clip on the copy's page cuts there; one off it or in a fixed box sits at
// the nearest page box's top left (an absolute one's: the page's), its overflow cutting nothing
function fixedCuts(el: Element, ctx: WalkerCtx): ((from: number, page: number) => DrawCommand[]) | undefined {
  const chain: Array<{ box: Box; first: number; last: number; shapes: ClipShape[]; overflow: ReturnType<typeof overflowClip> | null; position: string }> = []
  const root = el.closest('[data-tpdf-scope]')
  for (let a = el.parentElement; a && a !== root; a = a.parentElement) {
    const s = styleOf(a)
    if (s.display === 'contents') continue
    const box = domRectToPt(a.getBoundingClientRect(), ctx.containerRect)
    const shapes = [parseClipPath((s as any).clipPath ?? 'none', box, s, a.ownerDocument), parseCssClip(s, box), hasMask(s) ? { kind: 'rect' as const, ...box } : null]
      .filter((shape): shape is ClipShape => !!shape)
    // a box inside the innermost clip cuts nothing
    if (!chain.length && !shapes.length) continue
    const first = paginate(box.y, ctx.pageH).page, last = Math.max(first, paginate(box.y + box.h - 1e-6, ctx.pageH).page)
    const overflow = clipsContent(s) ? overflowClip(a, s, ctx) : null
    chain.unshift({ box, first, last, shapes, overflow, position: s.position })
  }
  if (!chain.length) return undefined
  type Cut = { shape: ClipShape; dx: number; dy: number }
  const cuts = new Map<number, Cut[]>()
  const cutFrom = (from: number): Cut[] => {
    let current: Cut[] = [], abs = current, fixed = current, ox = 0, oy = 0, inFixed = false, rootHeld = false, positioned = false
    for (const { box, first, last, shapes, overflow, position } of chain) {
      // fixed is cut as fixed, absolute as its containing block's content (on no page, with its flow, if root-held)
      if (position === 'fixed') { current = fixed; inFixed = true }
      else if (position === 'absolute') { current = abs; rootHeld = !positioned }
      // a box is on the pages it spans, in place on the first and from the top on the rest
      const here = !inFixed && !rootHeld && first <= from && from <= last, up = (from - 1) * ctx.pageH
      if (here) { ox = box.x; oy = from === first ? box.y - up : 0 }
      else if (position === 'absolute') ox = oy = 0
      if (shapes.length) abs = fixed = current = [...current, ...shapes.map(shape => ({ shape, dx: ox - box.x, dy: oy - box.y }))]
      if (overflow && here) {
        const { openY, ...rect } = overflow, page = openY ? { y: up - OPEN, h: ctx.pageH + 2 * OPEN } : {}
        current = [...current, { shape: { kind: 'rect', ...rect, ...page }, dx: 0, dy: -up }]
      }
      if (position !== 'static') { abs = current; positioned = true }
    }
    return fixed
  }
  return (from, page) => {
    let cut = cuts.get(from)
    if (!cut) cuts.set(from, cut = cutFrom(from))
    return cut.map(({ shape, dx, dy }) => clipPush(budgeted(shape, 1, ctx), page, dx, dy - (page - from) * ctx.pageH))
  }
}

// A transform moves paint, not layout: the subtree is walked with it switched off into its own list, which a cm of the
// CSS matrix then places
async function captureTransformedElement(
  el: Element, tag: string, s: CSSStyleDeclaration, ctx: WalkerCtx,
): Promise<string[]> {
  // read before the override below; transform-origin always resolves to absolute
  // "Npx Mpx" (a possible 3rd z-value is irrelevant for a 2D matrix)
  const values = TRANSFORM_PROPS.map(p => s.getPropertyValue(p))
  // the origin is in the reference box: content-box and fill-box name an HTML box's content box (CSS Transforms 1)
  const [it, , , il] = /^(content|fill)-box$/.test((s as any).transformBox ?? '') ? contentInsets(s) : [0, 0, 0, 0]
  const ox = transformOrigin(s)[0] + il * PX_PER_PT, oy = transformOrigin(s)[1] + it * PX_PER_PT
  // 3D has no 2D form: walked untransformed all the same, then drawn with no matrix rather than at a wrong projection
  if (!transformMatrix(values, 0, 0)) {
    ctx.raster.report.warn('unsupported-css', '3D transforms (matrix3d/perspective) are not supported – element rendered untransformed.')
  }

  // !important: an author !important rule would beat a plain inline override
  const style = (el as HTMLElement).style
  const savedStyle = el.getAttribute('style')
  for (const p of TRANSFORM_PROPS) style.setProperty(p, 'none', 'important')
  untransformed.add(el)
  // a transformed element holds its fixed and absolute descendants, which the override above hides from walkElementBody
  const subCtx: WalkerCtx = {
    ...ctx, commands: [], opacityStack: [...ctx.opacityStack], blendStack: [...ctx.blendStack], fixedElements: undefined, absLayers: undefined,
  }
  let cssMatrix: Affine | null, originX: number, originY: number, counters: string[]
  try {
    const box = domRectToPt(el.getBoundingClientRect(), ctx.containerRect)
    cssMatrix = transformMatrix(values, box.w, box.h)
    originX = box.x + ox / PX_PER_PT
    originY = box.y + oy / PX_PER_PT
    counters = await walkElementBody(el, tag, s, subCtx, true)
  } finally {
    // fromDOM may be walking the caller's live element
    restoreStyleAttr(el, savedStyle)
    untransformed.delete(el)
  }
  if (!cssMatrix) {
    for (const cmd of subCtx.commands) ctx.commands.push(cmd)
    return counters
  }

  // annotations sit outside the content stream, where the cm below never reaches them,
  // so their boxes go through the CSS matrix here (as the bounding box of the result)
  const pivoted = pivotAffine(cssMatrix, originX, originY)
  for (const cmd of subCtx.commands) {
    if (cmd.type !== 'link' && cmd.type !== 'field') continue
    const off = (cmd.page - 1) * ctx.pageH
    const [x0, y0, x1, y1] = transformBox(pivoted, [cmd.x, cmd.y + off, cmd.x + cmd.w, cmd.y + off + cmd.h])
    cmd.x = x0; cmd.w = x1 - x0
    cmd.y = y0 - off; cmd.h = y1 - y0
  }

  // each page the subtree reaches gets its own push and pop, in that page's coordinates, the pivot's too
  const pages = [...new Set(subCtx.commands.map(c => c.page))].sort((a, b) => a - b)
  for (const page of pages) {
    ctx.commands.push({ type: 'transform-push', page, css: cssMatrix, origin: [originX, originY - (page - 1) * ctx.pageH] })
  }
  for (const cmd of subCtx.commands) ctx.commands.push(cmd)
  for (const page of pages) ctx.commands.push({ type: 'transform-pop', page })

  return counters
}

// Each page is its own content stream, so a clip reaches only the pages its region touches: what was drawn
// since `from` on any other page lies outside the region, and goes with its marked content and annotations
function dropUnclipped(ctx: WalkerCtx, from: number, spans: ReadonlyArray<{ page: number }>): void {
  const pages = new Set(spans.map(span => span.page))
  const gone = new Set<string>()
  let kept = from
  for (let i = from; i < ctx.commands.length; i++) {
    const cmd = ctx.commands[i]!
    if (pages.has(cmd.page)) { ctx.commands[kept++] = cmd; continue }
    for (const c of drawnBy(cmd)) {
      const { mcid, structAnnot } = c as { mcid?: number; structAnnot?: number }
      if (mcid !== undefined) gone.add(`${c.page} ${mcid}`)
      if (structAnnot !== undefined) gone.add(`annot ${structAnnot}`)
    }
  }
  ctx.commands.length = kept
  // the element's own structure node, under which it tagged everything
  const node = ctx.struct?.stack.at(-1)
  if (gone.size && node) pruneStructTree(node, kid => !gone.has('mcid' in kid ? `${kid.page} ${kid.mcid}` : `annot ${kid.annot}`))
}

// Filter and mask have no PDF operators: the element is walked as usual into a list of its own, which rasterize.ts
// draws on a canvas as one image, an element with both filtered first. Its links and fields stay live above the image.
async function walkRasterized(el: Element, tag: string, s: CSSStyleDeclaration, ctx: WalkerCtx): Promise<void> {
  const figure = !!ctx.struct && !ctx.struct.artifactDepth && ctx.struct.stack.at(-1)?.tag === 'Figure'
  // a mask, unlike a filter, holds no fixed descendant (Chrome repeats one, unmasked): it leaves with the stacks around
  // el. An absolute one stays in el's stacking context, masked and cut by an overflow box around el, as in Chrome
  const sub: WalkerCtx = {
    ...ctx, commands: [], opacityStack: [], blendStack: [], struct: figure ? undefined : ctx.struct, stacking: undefined, absLayers: undefined,
    rasterRoot: el, escapeStacks: stacksAround(ctx),
  }
  await walkElementBody(el, tag, s, sub, true)
  const drawn = sub.commands.filter(c => c.type !== 'link' && c.type !== 'field')
  const at = ctx.commands.length
  if (hasFilter(s)) await emitFilteredElement(el, s, ctx, drawn)
  else await emitMaskedElement(el, s, ctx, drawn)
  // tagged, a Figure's content is the image; anything else keeps its structure: its text drawn again invisibly over the
  // image (an OCR text layer), and an image or SVG in it an empty mark, as its pixels are in the image (a group's too)
  const all = drawn.flatMap(c => [...drawnBy(c)])
  if (figure) tagContent(ctx, ctx.commands.slice(at), FIGURE_CONTENT)
  else if (all.some(cmd => (cmd as { mcid?: number }).mcid !== undefined)) {
    for (const cmd of all) {
      const { mcid, structTag } = cmd as { mcid?: number; structTag?: string }
      if (cmd.type === 'text' && mcid !== undefined) ctx.commands.push({ ...cmd, opacity: 0, strokeOpacity: 0 })
      else if (mcid !== undefined) ctx.commands.push({ type: 'path', page: cmd.page, ops: [], mcid, structTag: structTag! })
      else if (/-(push|pop)$/.test(cmd.type)) ctx.commands.push({ ...cmd })
    }
  }
  // a Figure's annotations each get an element of their own, as fromDOM gives an artifact's
  for (const cmd of sub.commands) {
    if (cmd.type !== 'link' && cmd.type !== 'field') continue
    if (figure) {
      cmd.structAnnot = ctx.struct!.annotCount++
      ctx.struct!.stack.at(-1)!.kids.push({ tag: cmd.type === 'link' ? 'Link' : 'Form', kids: [{ annot: cmd.structAnnot, page: cmd.page }] })
    }
    ctx.commands.push(cmd)
  }
}

// The opacity and blend stacks around an element walked into a list of its own, then its own: what a fixed descendant
// drawn outside that list keeps
const stacksAround = (ctx: WalkerCtx, opacity: number[] = [], blend: string[] = []): NonNullable<WalkerCtx['escapeStacks']> => ({
  opacity: [...ctx.escapeStacks?.opacity ?? [], ...ctx.opacityStack, ...opacity],
  blend: [...ctx.escapeStacks?.blend ?? [], ...ctx.blendStack, ...blend],
})

function* drawnBy(cmd: DrawCommand): Generator<DrawCommand> {
  yield cmd
  if (cmd.type === 'form') for (const c of cmd.commands) yield* drawnBy(c)
}

// Whether anything under el blends: an element, an HTML element's ::before or ::after, what a <use> draws
function blendsBelow(el: Element, ctx: WalkerCtx): boolean {
  let v = ctx.blends.get(el)
  if (v !== undefined) return v
  // a <use> cycle reads as no blend
  ctx.blends.set(el, false)
  const blends = (e: Element, pseudo?: string) => !!cssBlendToPdf(styleOf(e, pseudo).mixBlendMode)
  const use = el.localName === 'use' ? el.ownerDocument.getElementById((el.getAttribute('href') ?? el.getAttribute('xlink:href') ?? '').slice(1)) : null
  v = (el.namespaceURI === 'http://www.w3.org/1999/xhtml' && (blends(el, '::before') || blends(el, '::after'))) ||
    [...el.children, ...(use ? [use] : [])].some(c => blends(c) || blendsBelow(c, ctx))
  ctx.blends.set(el, v)
  return v
}

// A stacking context with opacity or a blend, or a blend under it, is an isolated group (CSS Compositing 1), a form a
// page; its annotations, fixed descendants and absolute ones no overflow box around it clips go out with their stacks
async function walkGroup(el: Element, tag: string, s: CSSStyleDeclaration, ctx: WalkerCtx, ownContext: boolean): Promise<string[]> {
  const own = parseFloat(s.opacity), ownBlend = cssBlendToPdf(s.mixBlendMode)
  const escapeStacks = stacksAround(ctx, own < 1 ? [own] : [], ownBlend ? [ownBlend] : [])
  const sub: WalkerCtx = { ...ctx, commands: [], opacityStack: [], blendStack: [], groupRoot: el, escapeStacks }
  const counters = await walkElementBody(el, tag, s, sub, ownContext)
  const opacity = (stackOpacity(ctx) ?? 1) * (own < 1 ? own : 1), blend = ownBlend ?? stackBlend(ctx)
  const pages = new Map<number, DrawCommand[]>(), annots: DrawCommand[] = []
  for (const cmd of sub.commands) {
    if (cmd.type === 'link' || cmd.type === 'field') { annots.push(cmd); continue }
    const list = pages.get(cmd.page)
    if (list) list.push(cmd)
    else pages.set(cmd.page, [cmd])
  }
  // a collapsed table's borders paint over its parts, so a part's group goes in with their backgrounds, as in Chrome
  const into = (TABLE_PART.test(s.display) ? partBoxes.get(ctx.commands)?.backgrounds : undefined) ?? ctx.commands
  for (const [page, commands] of pages) into.push({ type: 'form', page, dy: 0, commands, group: true, opacity: opacity < 1 ? opacity : undefined, blend })
  for (const cmd of annots) ctx.commands.push(cmd)
  return counters
}

// ownContext: the caller knows el is a stacking context even if s no longer shows it
async function walkElementBody(el: Element, tag: string, s: CSSStyleDeclaration, ctx: WalkerCtx, ownContext = false): Promise<string[]> {
  const grouped = ctx.groupRoot === el, own = parseFloat(s.opacity)
  if (!grouped && ctx.rasterRoot !== el && !hasFilter(s) && !hasMask(s) && s.display !== 'contents' && (ownContext || isStackingContext(el, s)) &&
    (own < 1 || !!cssBlendToPdf(s.mixBlendMode) || blendsBelow(el, ctx))) {
    return walkGroup(el, tag, s, ctx, ownContext)
  }
  // its fixed descendants stay in it, as absolute ones do, rather than repeat on every page
  if (ctx.fixedElements && holdsFixed(s)) ctx = { ...ctx, fixedElements: undefined }
  // an overflow box clips only what it, or a box inside it, holds (CSS 2.1 11.1.1)
  if (ctx.absLayers && (s.position !== 'static' || holdsFixed(s))) ctx = { ...ctx, absLayers: undefined }
  // visibility:hidden hides only the element's own painting; a visible descendant still shows
  const hiddenSelf = s.visibility === 'hidden' || s.visibility === 'collapse'

  // a raster root's counters, anchor, opacity, blend and clip-path were applied by the walk rasterizing it
  const detached = ctx.rasterRoot === el, counting = !detached && counts(el)
  const siblings = ctx.siblingCounters
  const within = { floor: ctx.counterFloor, scoped: ctx.scopedCounters }
  const ownCounters = counting ? applyCounters(ctx.counters, s, siblings, within) : []
  if (counting) ownCounters.push(...applyListItemCounter(ctx.counters, el, s, siblings, within))
  if (!detached) { captureAnchor(el, ctx); captureHeading(el, ctx) }

  const elOpacity    = parseFloat(s.opacity)
  const hasOwnOpacity = !detached && !grouped && !isNaN(elOpacity) && elOpacity < 1
  if (hasOwnOpacity) ctx.opacityStack.push(elOpacity)
  const ownBlend = detached || grouped ? undefined : cssBlendToPdf(s.mixBlendMode)
  if (ownBlend) ctx.blendStack.push(ownBlend)
  const popStacks = () => {
    if (hasOwnOpacity) ctx.opacityStack.pop()
    if (ownBlend) ctx.blendStack.pop()
  }

  // display:contents makes no box, so neither clip-path nor overflow applies (Chrome draws all of it)
  const boxed = s.display !== 'contents'

  // clip-path and an absolute box's clip cut the element's own box too, unlike overflow, so they're pushed before it
  // paints: each its own clip layer, composing with overflow, pushed outermost
  const shapeClips: Array<{ at: number; spans: Array<{ page: number }> }> = []
  const clipPathVal = (s as any).clipPath as string | undefined
  const clipped = (clipPathVal && clipPathVal !== 'none') || (s.clip !== 'auto' && (s.position === 'absolute' || s.position === 'fixed'))
  const box = !detached && boxed && clipped ? domRectToPt(el.getBoundingClientRect(), ctx.containerRect) : null
  // a box only moves down from one fragment to the next, so its shapes are parsed once
  const shapes = box ? [clipPathVal && clipPathVal !== 'none' ? parseClipPath(clipPathVal, box, s, el.ownerDocument) : null, parseCssClip(s, box)] : []
  for (const shape of shapes) {
    if (!shape) continue
    // Chrome's print clips each page's fragment on its own, its reference box as tall as the whole box but topped at
    // the fragment's top; the first fragment's shape also reaches the pages above it, the last's those below
    const frags = paginateSpan(box!.y, Math.max(box!.h, 1e-3), ctx)
    const { y: top, h } = shape.kind === 'rect' ? shape : opsBounds(shape.ops)
    const copies: Array<{ page: number; dy: number }> = []
    for (const [i, frag] of frags.entries()) {
      const down = i ? (frag.page - 1) * ctx.pageH - box!.y : 0
      for (const { page, y: ly } of paginateSpan(top + down, Math.max(h, 1e-3), ctx)) {
        if ((i && page < frag.page) || (i < frags.length - 1 && page > frag.page)) continue
        copies.push({ page, dy: ly - top })
      }
    }
    // a page the shape misses shows none of the element (dropUnclipped takes it all)
    shapeClips.push({ at: ctx.commands.length, spans: copies })
    const clip = budgeted(shape, copies.length - 1, ctx)
    for (const { page, dy } of copies) ctx.commands.push(clipPush(clip, page, 0, dy))
  }
  const popClipPath = () => {
    for (const { at, spans } of shapeClips.reverse()) {
      for (const { page } of spans) ctx.commands.push({ type: 'clip-pop', page })
      dropUnclipped(ctx, at, spans)
    }
  }

  // after the clip-path push, as CSS clips what the filter painted; a box-less element takes neither
  if (!detached && boxed && (hasFilter(s) || hasMask(s))) {
    await walkRasterized(el, tag, s, ctx)
    popClipPath()
    popStacks()
    return ownCounters
  }

  // a list item's marker goes in an Lbl, its content in an LBody
  const listItem = ctx.struct?.stack.at(-1)?.tag === 'LI'
  // the quotes a style containment's marker, pseudo-elements and descendants open stay inside it
  const quoteDepth = ctx.quoteDepth?.n ?? 0
  const table = tableQueue(s)
  // its marker, column rules, replaced content, pseudo-elements and children are its contents; its link is its box's
  const skipped = skipsContents(tag, s)
  if (!hiddenSelf) {
    const borderImage = await loadBorderImage(el, s, ctx)
    // a part's own clip-path must still clip its box, which the queue would move out of it
    const queue = table ?? (TABLE_PART.test(s.display) && !shapeClips.length ? partBoxes.get(ctx.commands) : null)
    // a box paints in the block phase, an inline one and its marker in the inline one (Appendix E), first in a unit
    const boxAt = ctx.commands.length, phase = paintsAsOne.has(el) ? PHASE.root : inlineBox(s) ? PHASE.inline : PHASE.block
    emitQueuedBox(el, s, ctx, await resolveBgImages(s, ctx), !!borderImage, queue)
    setPhase(ctx.commands, boxAt, phase)
    if (!skipped) {
      const lbl = listItem ? enterStructTag(ctx, 'Lbl') : undefined
      const markerAt = ctx.commands.length
      await emitListMarker(el, s, ctx)
      if (lbl) { tagContent(ctx, ctx.commands.slice(markerAt), MARKER_CONTENT); exitStruct(ctx, lbl) }
    }
    // in place of the CSS border, part of the element's own decoration, so before the overflow clip-push below
    const decorAt = ctx.commands.length
    if (borderImage) emitBorderImage(el, s, ctx, borderImage)
    if (!skipped) emitColumnRules(el, s, ctx)
    setPhase(ctx.commands, decorAt, phase)
  } else if (!skipped && s.display === 'list-item') {
    // a hidden item's marker draws nothing, its quotes nesting all the same
    pseudoContent(el, styleOf(el, '::marker'), ctx)
  }
  if (skipped) {
    if (tag === 'A' && !hiddenSelf) emitLinks(el as HTMLAnchorElement, ctx)
    popClipPath()
    popStacks()
    return ownCounters
  }

  // a replaced element: its own box painted above, its drawing in the content box
  if (tag === 'SVG') {
    if (!hiddenSelf) {
      const startIdx = ctx.commands.length
      await emitInlineSVG(el as SVGSVGElement, ctx)
      tagContent(ctx, ctx.commands.slice(startIdx), FIGURE_CONTENT)
    }
    popClipPath()
    popStacks()
    return ownCounters
  }

  const tableAt = ctx.commands.length

  // overflow applies to block, flex and grid containers, not to an inline, ruby or table row box (CSS Overflow 3)
  const needsClip = clipsContent(s)
  // each page is its own content stream, so a clip spanning pages is pushed and popped on every page it touches, at
  // that page's y, each stream's q and Q in pairs
  let clipSpans: Array<{ page: number; y: number }> | null = null
  const clipAt = ctx.commands.length
  const clipRegion = needsClip ? overflowClip(el, s, ctx) : null
  if (clipRegion && !clipRegion.openY) {
    clipSpans = paginateSpan(clipRegion.y, Math.max(clipRegion.h, 1e-3), ctx)
    for (const { page, y: ly } of clipSpans) {
      ctx.commands.push({
        type: 'clip-push', page, x: clipRegion.x, y: ly, w: clipRegion.w, h: clipRegion.h,
        radius: clipRegion.radius,
      })
    }
  }
  const popClips = () => {
    // open down the page, it cuts on each page what it holds reached, put in ahead of it there
    if (clipRegion?.openY) {
      const pages = [...new Set(ctx.commands.slice(clipAt).map(c => c.page))].sort((a, b) => a - b)
      ctx.commands.splice(clipAt, 0, ...pages.map(page => ({ type: 'clip-push' as const, page, x: clipRegion.x, y: -OPEN, w: clipRegion.w, h: ctx.pageH + 2 * OPEN })))
      for (const page of pages) ctx.commands.push({ type: 'clip-pop', page })
    }
    if (clipSpans) {
      for (const { page } of clipSpans) ctx.commands.push({ type: 'clip-pop', page })
      dropUnclipped(ctx, clipAt, clipSpans)
    }
    popClipPath()
  }

  if (tag === 'IMG') {
    if (!hiddenSelf) {
      const startIdx = ctx.commands.length
      await emitImage(el as HTMLImageElement, ctx)
      tagContent(ctx, ctx.commands.slice(startIdx), FIGURE_CONTENT)
    }
    popClips()
    popStacks()
    return ownCounters
  }

  if (tag === 'CANVAS') {
    if (!hiddenSelf) emitCanvas(el as HTMLCanvasElement, ctx)
    popClips()
    popStacks()
    return ownCounters
  }

  // a form control becomes a field (emitFormField says which inputs qualify), tagged in a Form element
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    if (!hiddenSelf) emitFormField(el, s, ctx)
    popClips()
    popStacks()
    return ownCounters
  }

  if (tag === 'A' && !hiddenSelf) emitLinks(el as HTMLAnchorElement, ctx)

  // an absolutely positioned descendant held outside this box paints in the stacking context outside its clip
  if (needsClip && s.position === 'static' && !holdsFixed(s)) ctx = { ...ctx, absLayers: ctx.absLayers ?? ctx.stacking }
  const paintContent = async () => {
    // style containment scopes what its pseudo-elements and descendants count, from the counters as they stand here
    const floor = ctx.counterFloor, contained = containsStyle(s)
    if (contained) ctx.counterFloor = new Map(Array.from(ctx.counters, ([name, st]) => [name, st.length]))
    try {
      await capturePseudo(el, '::before', s, ctx)
      await walkChildren(el, s, ctx)
      await capturePseudo(el, '::after', s, ctx)
    } finally {
      ctx.counterFloor = floor
      if (contained && ctx.quoteDepth) ctx.quoteDepth.n = quoteDepth
    }
  }
  const lbody = listItem ? enterStructTag(ctx, 'LBody') : undefined
  // a clip keeps the positioned descendants it holds, so they can't escape the clip-pop, and the table parts in it,
  // which paint in place (a null queue) instead of queueing on a table outside the clip
  const clips = !!clipSpans || shapeClips.length > 0
  await paintTable(table ?? (clips ? null : undefined), ctx, tableAt, ctx.commands.slice(clipAt, clipAt + (clipSpans?.length ?? 0)), () =>
    ownContext || clips || isStackingContext(el, s) ? paintStackingContext(ctx, paintContent) : paintContent(),
    paintsAsOne.has(el) ? PHASE.root : PHASE.block)
  exitStruct(ctx, lbody)

  popClips()
  popStacks()
  return ownCounters
}

const PSEUDO_ATTR = 'data-tpdf-pseudo'
// Stand-ins get no pseudo-elements, not even from an author rule beating the switch-off: a pseudo-element has none
const stands = new WeakSet<Element>()

// An image in a pseudo-element's content as a box Chrome sizes as it does, painted as its background: a url() as the
// box's content, a gradient as wide as its containing block and as tall where definite. No author rule reaches it
function contentImage(doc: Document, image: string): HTMLElement {
  const box = doc.createElement('span')
  box.setAttribute(PSEUDO_ATTR, 'before after')
  stands.add(box)
  const size = /^url\(/i.test(image) ? `content:${image}!important` : 'display:inline-block!important;width:100%!important;height:100%!important'
  box.style.cssText = `all:revert!important;${size};background:${image} 0 0/100% 100% no-repeat!important`
  return box
}

function ensurePseudoOffRule(doc: Document): void {
  if (doc.head.querySelector('style[data-tpdf-pseudo-off]')) return
  const style = doc.createElement('style')
  style.dataset['tpdfPseudoOff'] = ''
  // a default <summary> (walkDefaultSummary) keeps only the user agent's styles, its marker's too, as its shadow tree
  const off = `[${PSEUDO_ATTR}~="before"]::before,[${PSEUDO_ATTR}~="after"]::after{content:none!important}` +
    `[${PSEUDO_ATTR}~="summary"],[${PSEUDO_ATTR}~="summary"]::marker{all:revert!important}`
  // the document's first cascade layer, whose !important beats any author's, however specific or layered; the copy
  // outside it serves an engine without layers as before
  style.textContent = `@layer tpdf-pseudo-off{${off}}${off}`
  doc.head.prepend(style)
}

// A pseudo-element has no node to measure, so it is captured as a real one: a span carrying
// its computed style and resolved content, in its place while the pseudo itself is switched off.
async function capturePseudo(el: Element, which: '::before' | '::after', s: CSSStyleDeclaration, ctx: WalkerCtx): Promise<void> {
  if (stands.has(el)) return
  const ps = styleOf(el, which)
  if (ps.display === 'none' || !ps.content || ps.content === 'none' || ps.content === 'normal') return

  // the pseudo's own counter-increment persists for later content; a reset it declares is
  // scoped to the pseudo alone
  const scopedFrom = ctx.scopedCounters?.length ?? 0
  const pushed = counts(el) ? applyCounters(ctx.counters, ps, undefined, { floor: ctx.counterFloor, scoped: ctx.scopedCounters }) : []
  try {
    // strings, counters, quotes and images resolve (attr() comes resolved); a term that doesn't drops it all, rather
    // than leak raw CSS into the output
    const parts = pseudoContent(el, ps, ctx)
    if (!parts) return

    const doc = el.ownerDocument
    ensurePseudoOffRule(doc)
    const stand = doc.createElement('span')
    inlineComputedStyle(ps, stand)
    // author rules matching a span give it no image for content, no counters past the pseudo's own (applied above)
    // and no pseudo-elements in the layout
    for (const [prop, value] of [['content', 'normal'], ['counter-reset', 'none'], ['counter-increment', 'none'], ['counter-set', 'none']]) {
      stand.style.setProperty(prop!, value!, 'important')
    }
    stand.setAttribute(PSEUDO_ATTR, 'before after')
    stands.add(stand)
    for (const part of parts) stand.append(typeof part === 'string' ? part : contentImage(doc, part.image))
    // alt text after a slash names the content as a whole (HTML-AAM): a Figure with it, its images the figure's; an
    // empty one makes it decoration
    const alt = contentAlt(ps.content, ctx.counters, ctx.counterStyles)
    const named = alt === null ? undefined : alt ? enterStructTag(ctx, 'Figure', ps.display.startsWith('inline')) : 'artifact' as const
    if (named === 'artifact' && ctx.struct) ctx.struct.artifactDepth++
    if (named && named !== 'artifact') named.alt = alt!
    const at = ctx.commands.length

    const side = which === '::before' ? 'before' : 'after'
    const prev = el.getAttribute(PSEUDO_ATTR)
    el.setAttribute(PSEUDO_ATTR, prev ? `${prev} ${side}` : side)
    if (which === '::before') el.insertBefore(stand, el.firstChild)
    else el.appendChild(stand)
    // an image with no size of its own takes its containing block's height where that's definite, so the stand keeps
    // the pseudo's authored height, which its live style reports with the pseudo off, not the used height copied above
    if (parts.some(part => typeof part !== 'string')) stand.style.setProperty('height', ps.height, 'important')
    try {
      ctx.siblingCounters = new Set()
      await walkChild(stand, s, ctx)
      if (named && named !== 'artifact') tagContent(ctx, ctx.commands.slice(at), FIGURE_CONTENT)
    } finally {
      exitStruct(ctx, named)
      stand.remove()
      if (prev === null) el.removeAttribute(PSEUDO_ATTR)
      else el.setAttribute(PSEUDO_ATTR, prev)
    }
  } finally {
    popCounters(ctx.counters, ctx.scopedCounters?.splice(scopedFrom) ?? [])
    popCounters(ctx.counters, pushed)
  }
}
