import { PdfDoc, runAdvance } from '../writer/index.js'
import type { DrawCommand, DocDefinition, AnchorEntry, StructNode, Gradient } from '../shared/index.js'
import { decodeToRaw, type RawImage } from '../images/decode.js'
import { parseImage } from '../images/parse.js'
import { PdfError, resolvePageSize, resolveRadius, anyRadius, cssToPdfMatrix, dashPattern, growRadius, roundedRectLength, LINK_SCHEMES, isMcrRef, isStructNode, opsBounds, pruneStructTree, waveReach } from '../shared/index.js'
import { emitShadows } from './shadows.js'
import { applyMetadata, applyBookmarks, applySecurity, resolveSecurityConfig, applyStructTree, applyPdfA, applyPdfUA } from './finalize.js'
import { RasterBudget } from '../capture/raster/canvaspaint.js'

export { rasterizeSVGs } from './svg.js'

export const PDFA_SECURITY_ERROR = '[daeepdf] PDF/A does not allow encryption – pass either `pdfA` or `security`, not both.'
export const PDFUA_TITLE_ERROR = '[daeepdf] PDF/UA requires a document title – pass `title` with `pdfUA`.'

// the commands that put marks on the page, which tagged output tags or marks as artifacts
const PAINTS = new Set<DrawCommand['type']>(['text', 'rect', 'line', 'path', 'image', 'raw-image', 'form'])

// Each list an export draws, once: the top level and every form's, however many pages show it
// (a Set's iterator visits what is added while it runs)
export function* commandLists(commands: DrawCommand[]): Generator<DrawCommand[]> {
  const lists = new Set([commands])
  for (const list of lists) {
    yield list
    for (const c of list) if (c.type === 'form') lists.add(c.commands)
  }
}

// PDF/A-4 allows DeviceCMYK only under a CMYK output intent, and its intent is sRGB: a CMYK JPEG without a
// profile of its own goes in as the browser decodes it, sRGB pixels, and past the export's budget not at all
export async function decodeCmykJpegs(commands: DrawCommand[], raster: RasterBudget): Promise<void> {
  // per bytes array: a picture drawn on many pages or in forms is decoded, and warned about, once
  const decoded = new Map<Uint8Array, RawImage | string | null>()
  for (const list of commandLists(commands)) {
    for (const [i, c] of list.entries()) {
      if (c.type !== 'image' || c.src[0] !== 0xFF || c.src[1] !== 0xD8) continue
      let raw = decoded.get(c.src)
      if (raw === undefined) {
        const img = parseImage(c.src)
        raw = img?.colorSpace !== 'DeviceCMYK' || img.icc ? null : await decodeToRaw(c.src, raster)
        if (typeof raw === 'string') raster.report.warn('image-skipped', `PDF/A: a CMYK JPEG without a color profile is skipped – ${raw}.`)
        decoded.set(c.src, raw)
      }
      if (raw === null) continue
      const { src, format, ...rest } = c
      list[i] = typeof raw === 'string' ? { ...c, src: new Uint8Array(0) } : { ...rest, type: 'raw-image', raw }
    }
  }
}

function addGradient(doc: PdfDoc, g: Gradient): number {
  const stops = new Float64Array(g.stops.flatMap(s => [s.position, s.color[0], s.color[1], s.color[2], s.color[3]]))
  if (g.type === 'linear') return doc.add_gradient(0, g.angle, stops, 0.5, 0.5, 0.5, 0.5, undefined, undefined, !!g.straightAlpha)
  const cx = g.cx ?? 0.5, cy = g.cy ?? 0.5
  return doc.add_gradient(1, 0, stops, cx, cy, g.fx ?? cx, g.fy ?? cy, g.rx, g.ry, !!g.straightAlpha)
}

// A destination with no element of its own in the tree (a bookmark, an empty target) names the first tagged content at
// or below its spot, else the last line above it; on a page with none, the first on a later page, else the last before
function landingElement(commands: DrawCommand[], root: StructNode): (page: number, y: number) => StructNode | undefined {
  const byMcid = new Map<string, StructNode>()
  const index = (node: StructNode): void => {
    for (const kid of node.kids) {
      if (isMcrRef(kid)) byMcid.set(`${kid.page}:${kid.mcid}`, node)
      else if (isStructNode(kid)) index(kid)
    }
  }
  index(root)
  // each page's tagged content, top to bottom (a group's is tagged inside its form)
  const byPage = new Map<number, [number, StructNode][]>()
  for (const c of [...commandLists(commands)].flat()) {
    const { mcid, y } = c as { mcid?: number; y?: number }
    const node = mcid !== undefined && y !== undefined ? byMcid.get(`${c.page}:${mcid}`) : undefined
    if (!node) continue
    const list = byPage.get(c.page) ?? []
    byPage.set(c.page, list)
    list.push([y!, node])
  }
  for (const list of byPage.values()) list.sort((a, b) => a[0] - b[0])
  const pages = [...byPage.keys()].sort((a, b) => a - b)
  return (page, y) => {
    const here = byPage.get(page)
    if (here) {
      const below = here.find(([cy]) => cy >= y)
      if (below) return below[1]
      const last = here.at(-1)![0]
      return here.find(([cy]) => cy === last)![1]
    }
    const after = pages.find(p => p > page), before = pages.filter(p => p < page).at(-1)
    if (after !== undefined) return byPage.get(after)![0]![1]
    return before === undefined ? undefined : byPage.get(before)!.at(-1)![1]
  }
}

// The box a paint's ink can reach in its own user space (y down), or null for one culled as it is written
function inkBox(c: DrawCommand): { x: number; y: number; w: number; h: number } | null {
  if (c.type === 'image' || c.type === 'raw-image') return c
  if (c.type === 'rect') {
    let [x0, y0, x1, y1] = [c.x, c.y, c.x + c.w, c.y + c.h]
    // an outer shadow reaches its offset, spread and blur past the box
    for (const s of c.shadow ?? []) {
      if (s.inset) continue
      const out = (s.spread ?? 0) + 2 * s.blur
      x0 = Math.min(x0, c.x + s.x - out); y0 = Math.min(y0, c.y + s.y - out)
      x1 = Math.max(x1, c.x + c.w + s.x + out); y1 = Math.max(y1, c.y + c.h + s.y + out)
    }
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
  }
  if (c.type === 'line') {
    const pad = c.width / 2 + (c.lineStyle === 'wavy' ? waveReach(c.width) : 0)
    const x = Math.min(c.x1, c.x2) - pad, y = Math.min(c.y1, c.y2) - pad
    return { x, y, w: Math.abs(c.x2 - c.x1) + 2 * pad, h: Math.abs(c.y2 - c.y1) + 2 * pad }
  }
  if (c.type === 'path') {
    // a miter join reaches half the stroke width times the miter limit (PDF's default 10)
    const b = opsBounds(c.ops), pad = c.stroke ? (c.strokeWidth ?? 1) / 2 * Math.max(1, c.miterLimit ?? 10) : 0
    return { x: b.x - pad, y: b.y - pad, w: b.w + 2 * pad, h: b.h + 2 * pad }
  }
  return null
}

export function applyToPDF(
  commands:    DrawCommand[],
  def:         DocDefinition,
  anchors?:    Map<string, AnchorEntry>,
  structRoot?: StructNode,
  pageCount?:  number,
  // the export's, which color bitmap glyphs draw from like every other raster
  raster:      RasterBudget = new RasterBudget(),
): Uint8Array {
  if (def.pdfUA && !def.metadata?.title?.trim()) throw new PdfError('missing-title', PDFUA_TITLE_ERROR)
  const size = resolvePageSize(def.config.size, def.config.orientation)
  const doc  = new PdfDoc(size.width, size.height)
  doc.report = raster.report
  doc.raster = raster
  // before drawing: PDF/A changes how text is written (no .notdef glyphs)
  if (def.pdfA) applyPdfA(doc, def.metadata)
  if (def.pdfUA) applyPdfUA(doc, def.metadata)

  let currentPage = 1
  const imageCache = new Map<Uint8Array | RawImage, number>()
  // a form's XObject per clip it is drawn under (formClip), as the clip culls its content
  const formCache = new Map<DrawCommand[], Map<string, number>>()

  if (anchors) {
    for (const [id, entry] of anchors) {
      doc.add_named_dest(id, entry.page, entry.y, entry.struct)
    }
  }

  // Whether the clips hide all a paint's ink (text, forms, links and fields are culled as the writer writes them)
  const hidden = (c: DrawCommand): boolean => {
    const b = inkBox(c)
    return !!b && doc.hidden(b.x, b.y, b.w, b.h)
  }

  // No draw state is cached here: PdfDoc dedupes against the content stream itself, per page and q/Q region.
  // marked: what draws is already inside an artifact or a tagged sequence, or the output is untagged
  const paint = (c: DrawCommand, marked = true): void => {
    if (hidden(c)) return
    if (c.type === 'text') {
      const tagged = c.mcid !== undefined && c.structTag !== undefined
      doc.set_font(c.font, c.style, c.weight, c.variations)
      doc.set_font_size(c.size)
      doc.set_text_color(c.color[0], c.color[1], c.color[2])
      // a column advances down, against Tc's sign (ISO 32000-1 9.4.4), so its spacing is negative there
      if (c.letterSpacing) doc.set_char_space(c.vertical ? -c.letterSpacing : c.letterSpacing)
      if (c.wordSpacing) doc.set_word_spacing(c.wordSpacing)
      const hasTextGState = (c.opacity !== undefined && c.opacity < 1) || c.strokeOpacity !== undefined || !!c.blend
      // a run the clips hide entirely writes neither its marked content nor its graphics state
      const open = () => {
        if (tagged) doc.begin_marked_content(c.structTag!, c.mcid!)
        if (hasTextGState) doc.set_alpha(c.opacity ?? 1, c.blend, c.strokeOpacity)
      }
      // Chrome's print emboldens a synthetic bold glyph by an em/32 stroke, drawn here in the fill color; under a
      // text stroke it widens that one (shortcut: its inner edge lies em/32 deeper; PDF text can't offset an outline)
      const bold = c.bold ? c.size / 32 : 0
      const stroke = c.stroke ? { color: c.stroke, width: (c.strokeWidth ?? 0) + bold, strokeOnly: !!c.strokeOnly }
        : bold ? { color: c.color, width: bold, strokeOnly: false } : undefined
      let shown: boolean
      if (c.vertical) {
        // a column's x and y are its own anchor (TextCommand.vertical), so the RTL shift below doesn't apply
        shown = doc.text_vertical(c.text, c.x, c.y, stroke, c.features, open)
      } else {
        let px = c.x
        if (c.direction === 'rtl') {
          // RTL text ends at the right edge; Tc and word spacing both widen the run
          px = c.x + c.maxWidth - runAdvance(c.text, c.font, c.style, c.weight, c.variations ?? '', c.size, c.letterSpacing, c.wordSpacing, c.features, c.bidi)
        }
        doc.set_text_box(c.ascent !== undefined && c.descent !== undefined ? [c.ascent, c.descent] : null)
        doc.set_copied_text(c.copiedText ?? null)
        shown = doc.text(c.text, px, c.y, 'alphabetic', stroke, c.skew, c.direction, c.features, open, c.bidi)
        doc.set_text_box(null)
        doc.set_copied_text(null)
      }
      if (c.letterSpacing) doc.set_char_space(0)
      if (c.wordSpacing) doc.set_word_spacing(0)
      if (shown && hasTextGState) doc.set_alpha(1.0)
      if (shown && tagged) doc.end_marked_content()

    } else if (c.type === 'link') {
      if (c.href.startsWith('#')) {
        // fragments arrive percent-encoded ("#foo%20bar") but ids are raw
        let frag = c.href.slice(1)
        try { frag = decodeURIComponent(frag) } catch { /* keep raw */ }
        const dest = anchors?.get(frag) ?? anchors?.get(c.href.slice(1))
        if (dest) doc.add_goto_annotation(c.x, c.y, c.w, c.h, dest.page, dest.y, c.structAnnot, c.contents, dest.struct)
      } else {
        // the URL parser already escaped the href (encodeURI would escape its % again);
        // the writer escapes whatever is left outside ASCII
        if (LINK_SCHEMES.test(c.href.trimStart())) doc.add_link_annotation(c.x, c.y, c.w, c.h, c.href, c.structAnnot, c.contents)
      }

    } else if (c.type === 'rect') {
      // no radius resolves to {0, 0} corners, which every PdfDoc shape draws square
      const rr = resolveRadius(c.radius)
      const hasRadius = anyRadius(rr)
      const outerShadows = c.shadow?.filter(s => !s.inset) ?? []
      const insetShadows = c.shadow?.filter(s =>  s.inset) ?? []

      // Outer shadows – before fill so box paints on top
      if (outerShadows.length) {
        emitShadows(doc, outerShadows, c.x, c.y, c.w, c.h, rr, c.opacity ?? 1, c.blend)
      }

      const hasRectGState = (c.opacity !== undefined && c.opacity < 1) || !!c.blend
      if (hasRectGState) doc.set_alpha(c.opacity ?? 1, c.blend)
      if (c.gradient) {
        const gradId = addGradient(doc, c.gradient)
        if (hasRadius) {
          doc.fill_with_gradient_rounded(gradId, c.x, c.y, c.w, c.h, rr.tl, rr.tr, rr.br, rr.bl, c.tile)
        } else {
          doc.fill_with_gradient(gradId, c.x, c.y, c.w, c.h, c.tile)
        }
      } else if (c.fill) {
        doc.set_fill_color(c.fill[0], c.fill[1], c.fill[2])
        if (hasRadius) doc.rounded_rect(c.x, c.y, c.w, c.h, rr.tl, rr.tr, rr.br, rr.bl)
        else           doc.rect(c.x, c.y, c.w, c.h)
      }

      if (c.stroke) {
        if (c.strokeStyle === 'dashed' || c.strokeStyle === 'dotted') {
          // border_ring's fill can't carry a dash pattern, so the rounded path is stroked, centered on its band
          const sw = c.strokeWidth ?? 0.5
          const p = dashPattern(c.strokeStyle, sw, roundedRectLength(Math.max(0, c.w - sw), Math.max(0, c.h - sw), growRadius(rr, -sw / 2)), true)
          doc.set_draw_color(c.stroke[0], c.stroke[1], c.stroke[2])
          if (p?.round) doc.set_line_cap(1)
          doc.stroke_rounded_rect_dashed(c.x, c.y, c.w, c.h, rr.tl, rr.tr, rr.br, rr.bl, sw, p?.dash ?? [])
          if (p?.round) doc.set_line_cap(0)
        } else {
          // border_ring fills the band between two curves rather than stroking one, so it takes the fill color
          doc.set_fill_color(c.stroke[0], c.stroke[1], c.stroke[2])
          doc.border_ring(c.x, c.y, c.w, c.h, rr.tl, rr.tr, rr.br, rr.bl, c.strokeWidth ?? 0.5)
        }
      }

      // Inset shadows – after fill so the shadow layers paint over the box background
      if (insetShadows.length) {
        emitShadows(doc, insetShadows, c.x, c.y, c.w, c.h, rr, c.opacity ?? 1, c.blend)
      }

      if (hasRectGState) doc.set_alpha(1.0)

    } else if (c.type === 'line') {
      const hasLineGState = (c.opacity !== undefined && c.opacity < 1) || !!c.blend
      if (hasLineGState) doc.set_alpha(c.opacity ?? 1, c.blend)
      doc.set_draw_color(c.color[0], c.color[1], c.color[2])
      doc.set_line_width(c.width)
      const length = Math.hypot(c.x2 - c.x1, c.y2 - c.y1)
      const p = (c.lineStyle === 'dashed' || c.lineStyle === 'dotted') && length > 0 ? dashPattern(c.lineStyle, c.width, length) : null
      if (p) {
        const [ux, uy] = [(c.x2 - c.x1) / length * p.inset, (c.y2 - c.y1) / length * p.inset]
        doc.set_line_dash(p.dash)
        if (p.round) doc.set_line_cap(1)
        doc.line(c.x1 + ux, c.y1 + uy, c.x2 - ux, c.y2 - uy)
        if (p.round) doc.set_line_cap(0)
        doc.set_line_dash([])
      } else if (c.lineStyle === 'wavy') {
        doc.wavy_line(c.x1, c.y1, c.x2, c.y2, c.width)
      } else {
        doc.line(c.x1, c.y1, c.x2, c.y2)
      }
      if (hasLineGState) doc.set_alpha(1.0)

    } else if (c.type === 'clip-push') {
      doc.save_graphics_state()
      if (c.path) {
        doc.set_clip_path(c.path, !!c.evenOdd)
      } else if (c.x !== undefined && c.y !== undefined && c.w !== undefined && c.h !== undefined) {
        const cr = resolveRadius(c.radius)
        if (anyRadius(cr)) {
          doc.set_clip_rounded_rect(c.x, c.y, c.w, c.h, cr.tl, cr.tr, cr.br, cr.bl)
        } else {
          doc.set_clip_rect(c.x, c.y, c.w, c.h)
        }
      }

    } else if (c.type === 'clip-pop') {
      doc.restore_graphics_state()

    } else if (c.type === 'transform-push') {
      doc.save_graphics_state()
      const matrix = c.css && c.origin ? cssToPdfMatrix(c.css, c.origin[0], c.origin[1], size.height) : c.matrix
      if (matrix) doc.set_transform(matrix)

    } else if (c.type === 'transform-pop') {
      doc.restore_graphics_state()

    } else if (c.type === 'image' || c.type === 'raw-image') {
      if (c.type === 'image' && c.format === 'svg') return  // rasterizeSVGs() was not called before applyToPDF()
      if (c.w < 0.01 || c.h < 0.01) return  // degenerate cm matrix; some viewers reject it
      const key = c.type === 'image' ? c.src : c.raw
      let imageId = imageCache.get(key)
      if (imageId === undefined) {
        imageId = c.type === 'image' ? doc.embed_image(c.src) : doc.embed_raw_image(c.raw)
        if (imageId !== 0xFFFFFFFF) imageCache.set(key, imageId)
      }
      if (imageId === 0xFFFFFFFF) return
      const tagged = c.mcid !== undefined && c.structTag !== undefined
      if (tagged) doc.begin_marked_content(c.structTag!, c.mcid!)
      const hasGState = (c.opacity !== undefined && c.opacity < 1) || !!c.blend
      if (hasGState) doc.set_alpha(c.opacity ?? 1, c.blend)
      doc.draw_image(imageId, c.x, c.y, c.w, c.h)
      if (hasGState) doc.set_alpha(1.0)
      if (tagged) doc.end_marked_content()

    } else if (c.type === 'field') {
      const tagged = c.mcid !== undefined && c.structTag !== undefined
      if (tagged) doc.begin_marked_content(c.structTag!, c.mcid!)
      doc.add_form_field(
        c.x, c.y, c.w, c.h, c.fieldType, c.name,
        c.font, c.style, c.weight, c.size, c.color,
        c.value, c.checked, c.options,
        { flags: c.flags, display: c.display, exportValues: c.exportValues, selected: c.selected, structAnnot: c.structAnnot, tooltip: c.tooltip, blank: c.blank, flat: c.flat },
      )
      if (tagged) doc.end_marked_content()

    } else if (c.type === 'path') {
      const tagged = c.mcid !== undefined && c.structTag !== undefined
      if (tagged) doc.begin_marked_content(c.structTag!, c.mcid!)
      const hasPathGState = (c.opacity !== undefined && c.opacity < 1) || c.strokeOpacity !== undefined || !!c.blend
      if (hasPathGState) doc.set_alpha(c.opacity ?? 1, c.blend, c.strokeOpacity)
      let gradientFill: { gradientId: number; x: number; y: number; w: number; h: number } | undefined
      if (c.gradient && c.gradientBox) {
        const gradId = addGradient(doc, c.gradient)
        gradientFill = { gradientId: gradId, x: c.gradientBox.x, y: c.gradientBox.y, w: c.gradientBox.w, h: c.gradientBox.h }
      }
      // PDF's 0 w is the thinnest line a device can draw, where a stroke 0 wide paints nothing
      const stroke = c.stroke && c.strokeWidth !== 0
        ? { color: c.stroke, width: c.strokeWidth ?? 1, dash: c.dashArray, dashOffset: c.dashOffset, lineCap: c.lineCap, lineJoin: c.lineJoin, miterLimit: c.miterLimit }
        : undefined
      doc.draw_path(c.ops, !!c.evenOdd, c.fill, gradientFill, stroke)
      if (hasPathGState) doc.set_alpha(1.0)
      if (tagged) doc.end_marked_content()

    } else if (c.type === 'form') {
      // a group's content is marked in its form, unless all of it already is
      const open = !marked && !!c.group && c.mcid === undefined
      const clip = doc.formClip(c.dy), key = clip?.map(v => v.toFixed(2)).join(' ') ?? ''
      let forms = formCache.get(c.commands)
      if (!forms) formCache.set(c.commands, forms = new Map())
      let formId = forms.get(key)
      if (formId === undefined) forms.set(key, formId = doc.add_form(() => c.commands.forEach(cmd => open ? mark(cmd) : paint(cmd)), c.group, clip))
      const tagged = c.mcid !== undefined && c.structTag !== undefined
      if (tagged) doc.begin_marked_content(c.structTag!, c.mcid!)
      const hasFormGState = (c.opacity !== undefined && c.opacity < 1) || !!c.blend
      if (hasFormGState) doc.set_alpha(c.opacity ?? 1, c.blend)
      doc.draw_form(formId, c.dy)
      if (hasFormGState) doc.set_alpha(1.0)
      if (tagged) doc.end_marked_content()
    }
  }

  // Tagged output: drawing outside the structure tree (borders, backgrounds, decoration, repeated fixed content) is
  // an artifact; a group is marked inside its form
  const mark = (cmd: DrawCommand): void => {
    if (hidden(cmd)) return
    const decoration = PAINTS.has(cmd.type) && (cmd as { mcid?: number }).mcid === undefined && !(cmd.type === 'form' && cmd.group)
    if (decoration) doc.begin_artifact()
    paint(cmd, decoration)
    if (decoration) doc.end_marked_content()
  }

  // a header/footer group is a pagination artifact
  let paginationDepth = 0
  for (const cmd of commands) {
    if (cmd.page !== currentPage) {
      doc.set_page(cmd.page)
      currentPage = cmd.page
    }
    if (cmd.type === 'artifact-push' || cmd.type === 'artifact-pop') {
      if (!structRoot) continue
      if (cmd.type === 'artifact-push') { doc.begin_artifact(cmd.subtype); paginationDepth++ }
      else { doc.end_marked_content(); paginationDepth-- }
      continue
    }
    if (structRoot && paginationDepth === 0) mark(cmd)
    else paint(cmd)
  }

  // what the clips hid entirely leaves the structure tree; only then is it known which destinations lost their element
  // and land on the content at their spot instead
  if (structRoot) {
    pruneStructTree(structRoot, kid => doc.drew(kid))
    let land: ReturnType<typeof landingElement> | undefined
    doc.landing = (page, y) => (land ??= landingElement(commands, structRoot))(page, y)
  }

  // a page only exists once something is drawn on it, but the layout's trailing pages
  // (blank space, bottom padding) are pages too, in the preview and in print
  if (pageCount) doc.set_page(pageCount)

  if (def.metadata)  applyMetadata(doc, def.metadata)
  if (def.bookmarks) applyBookmarks(doc, def.bookmarks)
  if (structRoot)    applyStructTree(doc, structRoot)

  // PDF/A forbids encryption: the default security is skipped and an explicit one rejected
  if (def.pdfA && def.security) throw new PdfError('pdfa-encryption', PDFA_SECURITY_ERROR)
  const sec = def.pdfA ? null : resolveSecurityConfig(def.security)
  if (sec) applySecurity(doc, sec)

  return doc.output()
}
