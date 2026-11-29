import type { Corner, StructNode, Affine, PathSeg, McrRef, AnnotRef, GradientTile } from '../shared/index.js'
import { ExportReport, PdfError, IDENTITY, RASTER_SCALE, clamp01, composeAffine, growRadius, invertAffine, opsBounds, rounds, roundedRectOps, transformBox, waveClip, wavePath } from '../shared/index.js'
import type { RawImage } from '../images/decode.js'
import {
  get_glyph_ids, shape_text, get_advance_widths, measure_string_width,
  get_colr_layers, get_glyph_bitmap, get_vertical_advance, type ShapedRun,
} from '../daegun/index.js'
import { zlib } from 'kokyu'
import { parseImage as parse_image, pngPixels } from '../images/parse.js'
import type { InternalCtx } from './types.js'
import type { DocFont, DocForm, EmbedImage, GradDef, ShadPat, GradSoftMask, TileMask, Bookmark, PageAnnot, ObjStmItem } from './types.js'
import { _te, hpf, hex4, encodeColor, pdfEscape, pdfDate, bytesToHex, toPdfName, textStringBytes } from './utils.js'
import { computeR6Security, type R6Security } from './crypto/r6.js'
import { aesCbcEncrypt } from './crypto/aes.js'
import { concatArrays, concatBytes } from '../shared/bytes.js'
import { putPages } from './pages.js'
import { putFonts, uprightOrigins } from './fonts.js'
import { putImages, putShadingPatterns, putGradientSoftMasks, putTileMasks, putForms, putResourceDictionary, packObjStm, matrixStr, shadingGeometry } from './resources.js'
import { putCatalog, putEncryptDict, buildXrefStream } from './catalog.js'
import { assignStructIds, putStructTree } from './structtree.js'
import { ColrResources, colrGlyphForm, colrNeedsMask, putColrResources, num, type ColrEnv } from './colr.js'
import { colorFace, type ColorFace, type ColrGlyph } from '../daegun/colorfonts.js'
import { Outlines, subsetOutlines, type Outline } from './outlines.js'
import { charDirection } from '../shared/direction.js'
import { putConformanceExtras } from './pdfa.js'
import { paintStops, type Stop5 } from './stops.js'

// x0 y0 x1 y1 in PDF space
type Box = [number, number, number, number]

const meets = (a: Box, b: Box): boolean => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3]

// An outline's bounds, its control points' as a path's are, scaled by k
function outlineBounds(o: Outline, k: number): Box {
  const b: Box = [Infinity, Infinity, -Infinity, -Infinity]
  for (const c of o) for (const p of [c.start, ...c.segs]) for (let j = 0; j + 1 < p.length; j += 2) {
    b[0] = Math.min(b[0], p[j]! * k); b[1] = Math.min(b[1], p[j + 1]! * k); b[2] = Math.max(b[2], p[j]! * k); b[3] = Math.max(b[3], p[j + 1]! * k)
  }
  return b
}

// Right after BT the text matrix is the identity, so Td sets the position; a skew needs Tm
function textPosition(x: number, y: number, skew: number): string {
  return skew ? `1 0 ${hpf(skew)} 1 ${hpf(x)} ${hpf(y)} Tm` : `${hpf(x)} ${hpf(y)} Td`
}

// the characters CSS word-spacing widens, in Chrome and WebKit alike
export function isWordSeparator(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\u00A0'
}

// Chrome strokes text as Skia strokes, at a miter limit of 4; every other stroke here takes PDF's 10
const strokeMiter = (body: string, renderMode: number): string => renderMode ? `4 M\n${body}\n10 M` : body

// letter spacing per code point, word spacing per separator
export function runAdvance(
  text: string, font: string, style: string, weight: number, variations: string, size: number, ls = 0, ws = 0, features = '', bidi?: 'ltr' | 'rtl',
): number {
  const chars = [...text]
  return measure_string_width(text, font, style, weight, variations, size, features, bidi) + ls * chars.length + ws * chars.filter(isWordSeparator).length
}

// adjust(i): glyph i's shift after it in 1/1000s of the size, word spacing included (Tw never acts on Identity-H);
// skip(i): a left-out glyph's shift; spans: /ActualText clusters; offset(i): off its pen, across in 1/1000s, up in pt
function showGlyphs(
  gids: ArrayLike<number>, from: number, to: number, adjust: (i: number) => number,
  skip?: (i: number) => number | undefined, spans?: ClusterSpans, offset?: (i: number) => [number, number],
): string {
  const ops: string[] = []
  let parts: string[] = [], run = '', shift = 0, open: number | null = null, rise = 0
  const flushShow = () => {
    if (run) parts.push(`<${run}>`)
    if (parts.length) ops.push(parts.length === 1 ? `${parts[0]} Tj` : `[${parts.join(' ')}] TJ`)
    parts = []; run = ''
  }
  for (let i = from; i < to; i++) {
    const instead = skip?.(i)
    if (instead !== undefined) { shift += instead; continue }
    const cluster = spans?.cluster(i)
    if (open !== null && cluster !== open) { flushShow(); ops.push('EMC'); open = null }
    const actual = open === null && cluster !== undefined ? spans!.actualText(cluster) : undefined
    if (actual !== undefined) { flushShow(); ops.push(`/Span << /ActualText <${bytesToHex(textStringBytes(actual))}> >> BDC`); open = cluster! }
    // a move across folds into the TJ shift and is taken back after the glyph; one up needs a Ts of its own
    const [dx, up] = offset?.(i) ?? [0, 0]
    if (up !== rise) { flushShow(); ops.push(`${hpf(up)} Ts`); rise = up }
    shift -= dx
    if (Math.abs(shift) >= 0.5) {
      if (run) parts.push(`<${run}>`)
      parts.push(hpf(shift))
      run = ''
    }
    run += hex4(gids[i]!)
    shift = adjust(i) + dx
  }
  flushShow()
  if (rise) ops.push('0 Ts')
  if (open !== null) ops.push('EMC')
  return ops.join('\n')
}

interface ClusterSpans { cluster: (i: number) => number; actualText: (cluster: number) => string | undefined }

// a run's glyphs the clips hide, 1 each
type Hidden = Uint8Array

function shownText(chars: string[], clusters: ArrayLike<number>, hide: Hidden): string {
  const starts = [...new Set(Array.from(clusters))].sort((a, b) => a - b), shown = new Set<number>()
  for (let i = 0; i < clusters.length; i++) if (!hide[i]) shown.add(clusters[i]!)
  let at = 0, out = ''
  for (const [k, ch] of chars.entries()) {
    while (at + 1 < starts.length && starts[at + 1]! <= k) at++
    if (shown.has(starts[at]!)) out += ch
  }
  return out
}

// A textarea's first maxLines lines as Chrome wraps them: after spaces, which hang past the edge, and inside
// a word only where the word alone is wider than the box, its break found by a doubling, then halving, search
export function wrapLines(text: string, width: number, maxLines: number, measure: (s: string) => number): string[] {
  const out: string[] = []
  for (const hard of text.split(/\r?\n/)) {
    let line = '', lineW = 0
    for (const word of hard.split(/(?<= )/)) {
      if (out.length >= maxLines) return out
      const bare = word.trimEnd(), bareW = measure(bare)
      if (line && bare && lineW + bareW > width) { out.push(line); line = ''; lineW = 0 }
      if (line || bareW <= width) { line += word; lineW += bare === word ? bareW : measure(word); continue }
      const chars = [...word]
      let at = 0
      const fits = (n: number) => measure(chars.slice(at, at + n).join('').trimEnd()) <= width
      while (out.length < maxLines) {
        // the most characters that fit, at least one
        let lo = 1, hi = 2
        while (at + hi <= chars.length && fits(hi)) { lo = hi; hi *= 2 }
        hi = Math.min(hi, chars.length - at + 1)
        while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (fits(mid)) lo = mid; else hi = mid }
        if (at + lo >= chars.length) break
        out.push(chars.slice(at, at + lo).join(''))
        at += lo
      }
      line = chars.slice(at).join('')
      lineW = measure(line)
    }
    out.push(line)
  }
  return out.slice(0, maxLines)
}

// What each glyph copies as: the code points of its cluster, which runs to the next cluster's start
// (U+FFFD for one with none), read once per cluster and shared by its glyphs
function clusterCodepoints(clusters: Uint32Array, chars: string[]): (i: number) => number[] {
  const starts = [...new Set(clusters)].sort((a, b) => a - b)
  const end = new Map(starts.map((c, k) => [c, starts[k + 1] ?? chars.length]))
  const read = new Map<number, number[]>()
  return i => {
    const c = clusters[i]!
    let cps = read.get(c)
    if (!cps) {
      cps = chars.slice(c, end.get(c)).map(ch => ch.codePointAt(0)!)
      if (!cps.length) cps = [0xFFFD]
      read.set(c, cps)
    }
    return cps
  }
}

// A glyph's share of a several-glyph cluster: the character its cmap gives it, else the next one no glyph took, the
// last glyph taking any left; one left with none copies as U+034F, which shows and joins nothing (PDF/UA maps them all)
export function shareCluster(glyphs: number[], cps: number[], cmap: ArrayLike<number>): number[][] {
  const claims = new Map<number, number[]>()
  for (let k = cps.length - 1; k >= 0; k--) {
    const q = claims.get(cmap[k]!)
    if (q) q.push(k); else claims.set(cmap[k]!, [k])
  }
  const taken = new Uint8Array(cps.length)
  const share = glyphs.map(g => {
    const k = claims.get(g)?.pop()
    if (k === undefined) return null
    taken[k] = 1
    return [cps[k]!]
  })
  const rest = cps.filter((_, k) => !taken[k]), open = share.flatMap((s, j) => s ? [] : [j])
  open.forEach((j, n) => { share[j] = rest.slice(n, n === open.length - 1 ? undefined : n + 1) })
  return share.map(s => s!.length ? s! : [0x034F])
}

// String.fromCodePoint without a spread, which overflows the stack past ~120,000 code points
const fromCodePoints = (cps: number[]): string => cps.reduce((s, cp) => s + String.fromCodePoint(cp), '')

// Arabic-script digits and their separators: they run left to right, yet carry Arabic script
const ARABIC_DIGITS = /[\u0660-\u066C\u06F0-\u06F9]+/gu

// The engine guesses direction from a run's first strong character and reverses Arabic-script digits even in LTR text,
// so those runs are shaped reversed (exact, as digits never join). bidi: a direction forced whatever the characters say
export function shapeInDirection(
  text: string, font: { fontName: string; style: string; weight: number; variations: string }, ltr: boolean, features = '', bidi?: 'ltr' | 'rtl',
): ShapedRun | null {
  const shape = (t: string) => shape_text(t, font.fontName, font.style, font.weight, font.variations, false, features, bidi)
  if (bidi || !ltr || !/[\u0660-\u066C\u06F0-\u06F9]/u.test(text)) return shape(text)
  const chars = [...text], parts: ShapedRun[] = []
  // at: code points shaped so far; end: where the last run ended, in UTF-16 units
  let at = 0, end = 0
  const add = (seg: string[], reversed: boolean) => {
    const r = seg.length ? shape(reversed ? [...seg].reverse().join('') : seg.join('')) : null
    if (r) parts.push({ ...r, clusters: r.clusters.map(c => at + (reversed ? seg.length - 1 - c : c)) })
    at += seg.length
  }
  for (const m of text.matchAll(ARABIC_DIGITS)) {
    const start = at + [...text.slice(end, m.index)].length
    add(chars.slice(at, start), false)
    add([...m[0]], true)
    end = m.index + m[0].length
  }
  add(chars.slice(at), false)
  if (!parts.length) return null
  return {
    glyphs: concatArrays(Uint16Array, parts.map(p => p.glyphs)),
    advances: concatArrays(Float64Array, parts.map(p => p.advances)),
    clusters: concatArrays(Uint32Array, parts.map(p => p.clusters)),
    xOffsets: concatArrays(Float64Array, parts.map(p => p.xOffsets)),
    yOffsets: concatArrays(Float64Array, parts.map(p => p.yOffsets)),
  }
}

// What the current content stream last had written, so an unchanged operator isn't repeated: reset for
// each new stream, reverted by Q. Fill and text share the non-stroke operator (rg/g), so they share an entry.
interface Emitted {
  fontKey: string; fontSize: number; leading: number
  nonstroke: string; stroke: string; lineWidth: number
  // Tc, and Tr: 0 fill, 1 stroke, 2 fill and stroke
  charSpace: number; renderMode: number
}
// nothing known, so each operator is written again
const UNKNOWN: Emitted = { fontKey: '', fontSize: -1, leading: -1, nonstroke: '', stroke: '', lineWidth: -1, charSpace: -1, renderMode: -1 }

export class PdfDoc implements InternalCtx {
  buf:         Uint8Array[] = []
  byteLen      = 0
  objectNumber = 0
  offsets:     number[] = [0]

  fonts:           DocFont[] = []
  private fontMap: Map<string, number> = new Map()
  usedFonts:       Set<string> = new Set()

  images: EmbedImage[] = []

  gradDefs:      GradDef[] = []
  shadPats:      ShadPat[] = []
  gradSoftMasks: GradSoftMask[] = []
  tileMasks:     TileMask[] = []
  extGStates:    { alpha: number; strokeAlpha: number; blend: string }[] = []
  forms:         DocForm[] = []
  // the form each page's marked content is in, by "page mcid", when it is in one (structtree.ts)
  formMcids      = new Map<string, number>()
  // the marked content ("page mcid") and annotations (structAnnot) written, for the structure tree
  private marked    = new Set<string>()
  private annotated = new Set<number>()
  private formStack: number[] = []
  colrRes        = new ColrResources()
  colrWork       = { steps: 0, output: 0, outline: 0 }

  allPageBufs:           string[][] = []
  pageAnnots:            PageAnnot[][] = []
  private currentPageIdx = -1
  pageObjIds:            number[] = []
  formFieldObjIds:       number[] = []
  annotStructs = new Map<number, { oid: number; key: number }>()

  // while set (by captureAppearance), pageOut writes here instead of to the page, so a field's appearance is drawn by
  // set_font, text() and the rest
  private apBuf: string[] | null = null

  rootDictObjId:     number
  resourceDictObjId: number

  security: R6Security | undefined = undefined
  fileId:   Uint8Array

  metadata:   [string, string][] = []
  bookmarks:  Bookmark[] = []
  namedDests: [string, number, number, StructNode | undefined][] = []

  objStmQueue:          ObjStmItem[] = []
  objStmMembers:        [number, number, number][] = []
  private captureStack: string[][] = []

  structRoot: StructNode | undefined = undefined
  structIds = new Map<StructNode, number>()
  landing: ((page: number, y: number) => StructNode | undefined) | undefined = undefined
  pdfA        = false
  pdfUA       = false
  // PDF/A and PDF/UA forbid showing .notdef, so glyphs no registered font has are left out there
  private droppedGlyphs = 0
  // where the document's warnings go: the export's, set by applyToPDF
  report = new ExportReport()
  pdfaLang:   string | undefined = undefined

  formatW:      number
  formatH:      number
  creationDate: string

  private built           = false
  private builtBytes:     Uint8Array | null = null
  private activeFontKey   = ''
  private activeFontSize  = 16
  private activeCharSpace = 0
  private activeWordSpace = 0
  private textBox: [number, number] | null = null
  private copiedText: string | null = null
  private strokeColor     = '0 G'
  private textColor       = '0 g'
  private lineWidth       = 0.200025

  private emitted: Emitted = { ...UNKNOWN }

  // a bitmap glyph's image, embedded once however often it repeats, keyed by get_glyph_bitmap's inputs
  private glyphImageCache = new Map<string, number>()
  // the export's raster budget (RasterBudget), which each bitmap glyph's pixels are charged to once
  raster: { take(px: number): boolean } = { take: () => true }
  private fieldNames      = new Set<string>()
  private fieldSuffixes   = new Map<string, number>()

  // a font's COLR and bitmap coverage never changes, so the engine is asked once a glyph (and ppem), not per occurrence
  private colrCache   = new Map<string, { gid: number; r: number; g: number; b: number; isFg: boolean }[] | null>()
  private bitmapCache = new Map<string, { png: Uint8Array; ppem: number; originX: number; originY: number } | null>()
  // a COLR glyph's form per font and glyph (per text color only when it paints with it),
  // or that it needs a soft mask and so a form of its own wherever it's drawn
  private colrForms  = new Map<string, { masked: boolean; blank?: boolean; usesFg: boolean; names: Map<string, string | null> }>()
  private textRGB: [number, number, number] = [0, 0, 0]
  private outlineSets = new Map<string, Outlines | null>()
  // each font's glyph ink boxes and ascender, read once a clip cuts a run in it (glyphInks), under one outline budget
  private inks = new Map<string, { boxes: Map<number, Box | null>; ascender: number }>()
  private inkWork = { outline: 0 }

  // One per page: a clip or transform spanning pages pushes on each and pops in the same
  // order, so a shared stack would hand one page's Q the other page's saved state.
  private gsStacks: {
    ctm: Affine
    clip: Box | null
    activeKey: string; activeSize: number; textColor: string
    strokeColor: string; lineWidth: number
    activeCharSpace: number; activeWordSpace: number
    emitted: Emitted
  }[][] = []

  // an appearance stream being captured nests inside the current page's q/Q
  private get gsStack() {
    return this.gsStacks[this.currentPageIdx] ??= []
  }

  // what set_transform has concatenated on each page so far, for what cm doesn't reach
  private ctms: Affine[] = []
  private get ctm(): Affine {
    return this.ctms[this.currentPageIdx] ?? IDENTITY
  }

  // Bounds of what the clips set on each page let show, in the space of the page (or of the form or appearance
  // being written); null where nothing clips. A paint outside them is left out, as Chrome culls it.
  private clips: (Box | null)[] = []
  private get clip(): Box | null {
    return this.clips[this.currentPageIdx] ?? null
  }
  private narrowClip(b: Box): void {
    const m = transformBox(this.ctm, b), c = this.clip
    this.clips[this.currentPageIdx] = c ? [Math.max(c[0], m[0]), Math.max(c[1], m[1]), Math.min(c[2], m[2]), Math.min(c[3], m[3])] : m
  }
  // a box in user space, y down from the top, as every draw call takes it
  private userBox(x: number, y: number, w: number, h: number): Box {
    return transformBox(this.ctm, [x, this.formatH - y - h, x + w, this.formatH - y])
  }

  // user space, y down
  hidden(x: number, y: number, w: number, h: number): boolean {
    const c = this.clip
    return !!c && !meets(this.userBox(x, y, w, h), c)
  }

  // The clip bounds in the space of a form drawn dy pt down here; null where nothing clips
  formClip(dy: number): Box | null {
    const c = this.clip, inv = c && invertAffine(composeAffine(this.ctm, [1, 0, 0, 1, 0, -dy]))
    return inv ? transformBox(inv, c!) : null
  }

  constructor(width: number, height: number) {
    this.formatW      = width
    this.formatH      = height
    this.fileId       = crypto.getRandomValues(new Uint8Array(16))
    this.creationDate = pdfDate()

    this.write('%PDF-2.0\n')
    this.writeBytes(new Uint8Array([0x25, 0xBA, 0xDF, 0xAC, 0xE0, 0x0A]))

    this.rootDictObjId     = this.newObjectDeferred()
    this.resourceDictObjId = this.newObjectDeferred()

    this.addPageInternal()
  }

  private get ctx(): InternalCtx {
    return this
  }

  write(s: string): void {
    const enc = _te.encode(s)
    this.buf.push(enc)
    this.byteLen += enc.length
  }

  writeBytes(b: Uint8Array): void {
    this.buf.push(b)
    this.byteLen += b.length
  }

  newObjectDeferred(): number {
    this.objectNumber++
    while (this.offsets.length <= this.objectNumber) this.offsets.push(0)
    this.offsets[this.objectNumber] = Number.MAX_SAFE_INTEGER
    return this.objectNumber
  }

  newObjectDeferredBegin(oid: number): void {
    while (this.offsets.length <= oid) this.offsets.push(0)
    this.offsets[oid] = this.byteLen
    this.out(`${oid} 0 obj`)
  }

  newObject(): number {
    const oid = this.newObjectDeferred()
    this.newObjectDeferredBegin(oid)
    return oid
  }

  out(s: string): void {
    const top = this.captureStack.at(-1)
    if (top) top.push(s + '\n')
    else this.write(s + '\n')
  }

  outBytes(b: Uint8Array): void {
    const data = this.encBytes(b)
    this.writeBytes(data)
    this.write('\n')
  }

  // The dictionary precedes the data, so /Length is the encrypted size: the data plus a 16-byte IV
  // and 1–16 bytes of padding when encryption is on. Every stream goes through here for that.
  putStream(dict: string, data: Uint8Array, compress = false): void {
    const body = compress ? zlib(data) : data
    this.out(`<< ${dict ? `${dict} ` : ''}${compress ? '/Filter /FlateDecode ' : ''}/Length ${this.encryptedLength(body.length)} >>`)
    this.out('stream')
    this.outBytes(body)
    this.out('endstream')
  }

  encryptedLength(plainLen: number): number {
    if (!this.security) return plainLen
    const paddedLen = Math.ceil((plainLen + 1) / 16) * 16
    return 16 + paddedLen
  }

  beginCapture(): void {
    this.captureStack.push([])
  }

  endCapture(): string {
    return (this.captureStack.pop() ?? []).join('')
  }

  queueForObjStm(content: string, oid = this.newObjectDeferred()): number {
    this.objStmQueue.push({ oid, content })
    return oid
  }

  // encrypted, a string is hex: its bytes under the one file key, after a fresh IV (encBytes); in an object stream it's
  // written plain, as the stream is encrypted whole
  strLit(s: string, inObjStm = false): string {
    const bytes = textStringBytes(s)
    if (this.security && !inObjStm) return `<${bytesToHex(this.encBytes(bytes))}>`
    // UTF-16BE goes out as hex: its bytes include NUL and others a literal string can't carry
    if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) return `<${bytesToHex(bytes)}>`
    return `(${pdfEscape(s)})`
  }

  encBytes(data: Uint8Array): Uint8Array {
    if (!this.security) return data
    const iv = crypto.getRandomValues(new Uint8Array(16))
    return concatBytes([iv, aesCbcEncrypt(this.security.fileKey, iv, data, true)])
  }

  private pageOut(s: string): void {
    if (this.apBuf) { this.apBuf.push(s); return }
    this.allPageBufs[this.currentPageIdx]?.push(s)
  }

  // Draws into an appearance stream of its own, the page's state and caches left as they were; it starts with nothing
  // emitted, or its first Tf would be deduped against the page's. clip: its bounds in its own space (a field has none)
  private captureAppearance(draw: () => void, clip: Box | null = null): string {
    const saved = this.apBuf
    this.apBuf = []

    const emitted = this.emitted
    this.emitted = { ...UNKNOWN }

    this.save_graphics_state()
    this.clips[this.currentPageIdx] = clip
    draw()
    this.restore_graphics_state()

    this.emitted = emitted

    const result = this.apBuf.join('\n')
    this.apBuf = saved
    return result
  }

  private addPageInternal(): void {
    this.allPageBufs.push([])
    this.pageAnnots.push([])
    this.currentPageIdx = this.allPageBufs.length - 1

    // a new stream starts at Tc 0 and Tr 0 (fill); the stroke state is written out instead
    this.pageOut(`${hpf(this.lineWidth)} w`)
    this.pageOut(this.strokeColor)
    this.emitted = { ...UNKNOWN, charSpace: 0, renderMode: 0, lineWidth: this.lineWidth, stroke: this.strokeColor }
  }

  private getOrCreateFont(name: string, style: string, weight: number, variations = ''): DocFont {
    const key = `${name.toLowerCase()}|${style}:${weight}|${variations}`
    const existing = this.fontMap.get(key)
    if (existing !== undefined) return this.fonts[existing]!

    const id  = `F${this.fonts.length + 1}`
    const idx = this.fonts.length
    this.fonts.push({
      id,
      fontName:       name,
      style,
      weight,
      variations,
      glyphIds:       new Set([0]),
      glyphToUnicode: new Map(),
      objectNumber:   0,
      usedVertically:       false,
      verticalObjectNumber: 0,
      forFields:            false,
    })
    this.fontMap.set(key, idx)
    return this.fonts[idx]!
  }

  private get dropsNotdef(): boolean {
    return this.pdfA || this.pdfUA
  }

  // Wraps drawing in an /ActualText span, the text copying and screen readers take instead of
  // its glyphs: a run whose missing glyphs were left out, a color glyph, a run set against its letters' direction
  private spanActualText(text: string, needed: boolean, emit: () => void): void {
    if (needed) this.pageOut(`/Span << /ActualText <${bytesToHex(textStringBytes(text))}> >> BDC`)
    emit()
    if (needed) this.pageOut('EMC')
  }

  // Records each glyph's text for ToUnicode, and returns the clusters needing /ActualText: a .notdef, glyphs out of
  // order or standing for other text, or, unless a color glyph speaks it, one moved off its pen (readers go by place)
  private mapGlyphs(
    font: DocFont, gids: ArrayLike<number>, cluster: (i: number) => number, textOf: (i: number) => number[], hide?: Hidden,
    moved?: (i: number) => boolean, color?: (i: number) => boolean,
  ): ClusterSpans | undefined {
    const unspelled = new Map<number, number[]>()
    const same = (a: number[], b: number[]) => a === b || (a.length === b.length && a.every((v, k) => v === b[k]))
    // a cluster's glyphs run together, and a cluster can be thousands of marks long
    for (let i = 0; i < gids.length;) {
      const c = cluster(i), glyphs: number[] = []
      let moves = false, painted = false
      for (; i < gids.length && cluster(i) === c; i++) {
        if (!hide?.[i]) { glyphs.push(gids[i]!); moves ||= !!moved?.(i); painted ||= !!color?.(i) }
      }
      if (!glyphs.length) continue
      const cps = textOf(i - 1)
      const shares = glyphs.length === 1 ? [cps]
        : shareCluster(glyphs, cps, get_glyph_ids(fromCodePoints(cps), font.fontName, font.style, font.weight))
      let spelled = same(shares.flat(), cps) && (glyphs.length === 1 || painted || !moves)
      glyphs.forEach((gid, j) => {
        font.glyphIds.add(gid)
        const known = font.glyphToUnicode.get(gid)
        if (!known) font.glyphToUnicode.set(gid, shares[j]!)
        if (gid === 0 || (known && !same(known, shares[j]!))) spelled = false
      })
      if (!spelled) unspelled.set(c, cps)
    }
    if (!unspelled.size) return undefined
    return { cluster, actualText: c => { const cps = unspelled.get(c); return cps && fromCodePoints(cps) } }
  }

  // The TJ shift standing in for glyph i when the clips hide it, or it is a .notdef under PDF/A or PDF/UA:
  // the glyph's own displacement (its adjust, nominal advance and Tc letter spacing), kept as space
  private glyphSkip(gids: ArrayLike<number>, adjust: (i: number) => number, nominal: (i: number) => number, height: number, hide?: Hidden) {
    const tc = height > 0 ? this.activeCharSpace * 1000 / height : 0
    return (i: number): number | undefined => {
      if (hide?.[i]) return adjust(i) - nominal(i) - tc
      if (!this.dropsNotdef || gids[i] !== 0) return undefined
      this.droppedGlyphs++
      return adjust(i) - nominal(i) - tc
    }
  }

  // Which of n glyphs the clips hide, by their boxes (user space, y down): null for none, true for all, as Chrome's
  // print leaves out each glyph it can't see. A run the clips cut goes by each glyph's ink where `ink` gives it
  private culled(n: number, box: (i: number) => Box, ink?: () => (i: number) => Box | null): Hidden | true | null {
    const c = this.clip
    if (!c || !n) return null
    const pdf = ([x0, y0, x1, y1]: Box): Box => this.userBox(x0, y0, x1 - x0, y1 - y0)
    const boxes = Array.from({ length: n }, (_, i) => pdf(box(i)))
    const run: Box = [Math.min(...boxes.map(b => b[0])), Math.min(...boxes.map(b => b[1])), Math.max(...boxes.map(b => b[2])), Math.max(...boxes.map(b => b[3]))]
    if (c[0] <= run[0] && run[2] <= c[2] && c[1] <= run[1] && run[3] <= c[3]) return null
    const inkOf = ink?.()
    const hide = Uint8Array.from(boxes, (b, i) => { const k = inkOf?.(i); return meets(k ? pdf(k) : b, c) ? 0 : 1 })
    return hide.every(v => v) ? true : hide.some(v => v) ? hide : null
  }

  // A run's glyph i's ink, as Chrome's print culls a glyph, by its outline's bounds: thousandths of the em (y up), with
  // the font's ascender; null for one without ink or any in a color font, which its box culls instead
  private glyphInks(font: DocFont, gids: ArrayLike<number>): { ascender: number; of: (i: number) => Box | null } {
    let known = this.inks.get(font.id)
    const missing = [...new Set(Array.from(gids))].filter(g => !known?.boxes.has(g)).sort((a, b) => a - b)
    if (missing.length && !colorFace(font.fontName, font.style, font.weight)) {
      let copy: ReturnType<typeof subsetOutlines> = null
      try { copy = subsetOutlines(font, Uint16Array.from(missing), 1000, this.inkWork) } catch { /* no outlines */ }
      if (!known) this.inks.set(font.id, known = { boxes: new Map(), ascender: copy?.ascender ?? 0 })
      for (const gid of missing) {
        let outline: Outline | null = null
        try { outline = copy?.read(gid) ?? null } catch { /* too complex to read */ }
        known.boxes.set(gid, outline?.length ? outlineBounds(outline, 1000 / copy!.upem) : null)
      }
    }
    return { ascender: known?.ascender ?? 0, of: i => known?.boxes.get(gids[i]!) ?? null }
  }

  // variations: the location in a variable font, as daegun's font_variations gives it
  set_font(fontName: string, fontStyle: string, cssWeight: number, variations = ''): void {
    this.activeFontKey = this.getOrCreateFont(fontName, fontStyle, cssWeight, variations).id
  }

  set_font_size(size: number): void {
    this.activeFontSize = size
  }

  set_char_space(space: number): void {
    this.activeCharSpace = space
  }

  // applied by showGlyphs after each space and no-break space of horizontal text
  set_word_spacing(pt: number): void {
    this.activeWordSpace = pt
  }

  // the next text's own box above and below its baseline (pt), which a clip culls it by; null for an em-based guess
  set_text_box(box: [number, number] | null): void {
    this.textBox = box
  }

  // the characters the next text copies as, when its glyphs are other characters' (ActualText); null for its own
  set_copied_text(text: string | null): void {
    this.copiedText = text
  }

  set_draw_color(r: number, g: number, b: number): void {
    const c = encodeColor(r, g, b, true)
    this.strokeColor = c
    if (c !== this.emitted.stroke) { this.pageOut(c); this.emitted.stroke = c }
  }

  set_fill_color(r: number, g: number, b: number): void {
    const c = encodeColor(r, g, b, false)
    if (c !== this.emitted.nonstroke) { this.pageOut(c); this.emitted.nonstroke = c }
  }

  set_text_color(r: number, g: number, b: number): void {
    this.textColor = encodeColor(r, g, b, false)
    this.textRGB = [r / 255, g / 255, b / 255]
  }

  set_line_width(width: number): void {
    this.lineWidth = width
    if (width !== this.emitted.lineWidth) { this.pageOut(`${hpf(width)} w`); this.emitted.lineWidth = width }
  }

  // ISO 32000-2 8.4.3.6 wants the elements as written nonnegative and not all zero; anything else strokes solid.
  // The phase goes out within one pattern, which an odd list makes by running twice
  set_line_dash(dashArray: number[], phase = 0): void {
    const parts = dashArray.map(hpf)
    const valid = parts.some(p => p !== '0') && !parts.some(p => p.startsWith('-'))
    const period = dashArray.reduce((sum, v) => sum + v, 0) * (dashArray.length % 2 ? 2 : 1)
    this.pageOut(`[${valid ? parts.join(' ') : ''}] ${valid && phase ? hpf((phase % period + period) % period) : 0} d`)
  }

  // 0 butt, 1 round, 2 projecting square, in the order of SVG's stroke-linecap keywords
  set_line_cap(cap: number): void {
    this.pageOut(`${cap} J`)
  }

  // 0 miter, 1 round, 2 bevel, in the order of SVG's stroke-linejoin keywords
  set_line_join(join: number): void {
    this.pageOut(`${join} j`)
  }

  save_graphics_state(): void {
    this.gsStack.push({
      ctm: this.ctm, clip: this.clip,
      activeKey: this.activeFontKey, activeSize: this.activeFontSize, textColor: this.textColor,
      strokeColor: this.strokeColor, lineWidth: this.lineWidth,
      activeCharSpace: this.activeCharSpace, activeWordSpace: this.activeWordSpace,
      emitted: { ...this.emitted },
    })
    this.pageOut('q')
  }

  // Q reverts the font, size, colors and spacing to the matching q's, so the emission caches revert too, or the next
  // operator matching the inner value would be deduped away
  restore_graphics_state(): void {
    this.pageOut('Q')
    const st = this.gsStack.pop()
    if (st) {
      this.ctms[this.currentPageIdx] = st.ctm
      this.clips[this.currentPageIdx] = st.clip
      this.activeFontKey = st.activeKey; this.activeFontSize = st.activeSize; this.textColor = st.textColor
      this.strokeColor = st.strokeColor; this.lineWidth = st.lineWidth
      this.activeCharSpace = st.activeCharSpace; this.activeWordSpace = st.activeWordSpace
      this.emitted = st.emitted
    } else {
      this.emitted = { ...UNKNOWN }
    }
  }

  // /BM is always written, Normal too: an ExtGState without it keeps the blend mode set before
  set_alpha(opacity: number, blend?: string, strokeOpacity = opacity): void {
    const bm = blend ?? 'Normal'
    const alpha = clamp01(opacity), strokeAlpha = clamp01(strokeOpacity)
    const same = (a: number, b: number) => Math.round(a * 1000) === Math.round(b * 1000)
    let idx = this.extGStates.findIndex(v => same(v.alpha, alpha) && same(v.strokeAlpha, strokeAlpha) && v.blend === bm)
    if (idx < 0) { idx = this.extGStates.length; this.extGStates.push({ alpha, strokeAlpha, blend: bm }) }
    this.pageOut(`/GS${idx} gs`)
  }

  set_clip_rect(x: number, y: number, w: number, h: number): void {
    const yp = this.formatH - y - h
    this.pageOut(`${hpf(x)} ${hpf(yp)} ${hpf(w)} ${hpf(h)} re W n`)
    this.narrowClip([x, yp, x + w, yp + h])
  }

  // An even-odd clip to what lies outside the rounded rect, `margin` around it: CSS clips an outer box-shadow out of
  // the border box
  set_clip_outside_rounded_rect(x: number, y: number, w: number, h: number,
                                 tl: Corner, tr: Corner, br: Corner, bl: Corner, margin: number): void {
    this.pathRect(x - margin, y - margin, w + 2 * margin, h + 2 * margin)
    this.pathRoundedRect(x, y, w, h, tl, tr, br, bl)
    this.pageOut('W* n')
    this.narrowClip([x - margin, this.formatH - y - h - margin, x + w + margin, this.formatH - y + margin])
  }

  set_clip_rounded_rect(x: number, y: number, w: number, h: number,
                         tl: Corner, tr: Corner, br: Corner, bl: Corner): void {
    if (!rounds(tl) && !rounds(tr) && !rounds(br) && !rounds(bl)) { this.set_clip_rect(x, y, w, h); return }
    // built as every rounded rect is drawn, so a border's arc meets the clip's at the same radius
    this.pathRoundedRect(x, y, w, h, tl, tr, br, bl)
    this.pageOut('W n')
    this.narrowClip([x, this.formatH - y - h, x + w, this.formatH - y])
  }

  // the one place path ops turn from y down to PDF's y up
  private emitPathOps(ops: PathSeg[]): void {
    const ph = this.formatH
    for (const seg of ops) {
      const [a0 = 0, a1 = 0, a2 = 0, a3 = 0, a4 = 0, a5 = 0] = seg.args
      if (seg.op === 'm') this.pageOut(`${hpf(a0)} ${hpf(ph - a1)} m`)
      else if (seg.op === 'l') this.pageOut(`${hpf(a0)} ${hpf(ph - a1)} l`)
      else if (seg.op === 'h') this.pageOut('h')
      else this.pageOut(`${hpf(a0)} ${hpf(ph - a1)} ${hpf(a2)} ${hpf(ph - a3)} ${hpf(a4)} ${hpf(ph - a5)} c`)
    }
  }

  // clip-path: polygon() or path(); W and W* close an open subpath themselves
  set_clip_path(ops: PathSeg[], evenOdd: boolean): void {
    this.emitPathOps(ops)
    this.pageOut(evenOdd ? 'W* n' : 'W n')
    const b = opsBounds(ops)
    this.narrowClip([b.x, this.formatH - b.y - b.h, b.x + b.w, this.formatH - b.y])
  }

  // A gradient fill and a stroke draw the path twice: /Pattern cs is scoped to the fill by save_graphics_state, which
  // reverts the caches too, and the stroke state is set outside that scope, or Q would undo it behind the caches
  draw_path(
    ops: PathSeg[], evenOdd: boolean,
    fill?: [number, number, number],
    gradientFill?: { gradientId: number; x: number; y: number; w: number; h: number },
    stroke?: {
      color: [number, number, number]; width: number; dash?: number[] | undefined; dashOffset?: number | undefined
      lineCap?: number | undefined; lineJoin?: number | undefined; miterLimit?: number | undefined
    },
  ): void {
    const hasFill = fill !== undefined || gradientFill !== undefined
    const hasStroke = stroke !== undefined
    if (!hasFill && !hasStroke) return

    if (gradientFill) {
      this.save_graphics_state()
      const patName = `Sh${this.shadPats.length}`
      const gsOp = this.registerSoftMaskIfNeeded(
        gradientFill.gradientId, gradientFill.x, gradientFill.y, gradientFill.w, gradientFill.h,
      )
      if (gsOp) this.pageOut(gsOp.trimEnd())
      this.shadPats.push({
        patName, defIdx: gradientFill.gradientId,
        x: gradientFill.x, y: gradientFill.y, w: gradientFill.w, h: gradientFill.h,
        pageH: this.formatH, objId: 0, ctm: this.ctm,
      })
      this.pageOut('/Pattern cs')
      this.pageOut(`/${patName} scn`)
      this.emitPathOps(ops)
      this.pageOut(evenOdd ? 'f*' : 'f')
      this.restore_graphics_state()
    } else if (fill) {
      this.set_fill_color(fill[0], fill[1], fill[2])
      if (!hasStroke) {
        this.emitPathOps(ops)
        this.pageOut(evenOdd ? 'f*' : 'f')
      }
    }

    if (hasStroke) {
      this.set_draw_color(stroke.color[0], stroke.color[1], stroke.color[2])
      this.set_line_width(stroke.width)
      if (stroke.dash?.length) this.set_line_dash(stroke.dash, stroke.dashOffset)
      if (stroke.lineCap)  this.set_line_cap(stroke.lineCap)
      if (stroke.lineJoin) this.set_line_join(stroke.lineJoin)
      if (stroke.miterLimit !== undefined) this.pageOut(`${hpf(stroke.miterLimit)} M`)
      this.emitPathOps(ops)
      // a plain (non-gradient) fill shares the path with its stroke: one B/B* pass
      this.pageOut(fill && !gradientFill ? (evenOdd ? 'B*' : 'B') : 'S')
      if (stroke.dash?.length) this.set_line_dash([])
      // back to PDF's defaults, so a later stroke (a CSS border) doesn't take this one's
      if (stroke.lineCap)  this.set_line_cap(0)
      if (stroke.lineJoin) this.set_line_join(0)
      if (stroke.miterLimit !== undefined) this.pageOut('10 M')
    }
  }

  // matrix: a cm, already flipped and pivoted (cssToPdfMatrix); callers scope it with q and Q, as cm holds for the rest
  // of the page otherwise
  set_transform(matrix: number[]): void {
    this.pageOut(`${matrix.map(hpf).join(' ')} cm`)
    this.ctms[this.currentPageIdx] = composeAffine(this.ctm, matrix as Affine)
  }

  // Content the structure tree reaches by page and MCID; an inline << /MCID n >> needs no /Properties entry
  begin_marked_content(structTag: string, mcid: number): void {
    this.marked.add(`${this.currentPageIdx + 1} ${mcid}`)
    const form = this.formStack.at(-1)
    if (form !== undefined) this.formMcids.set(`${this.currentPageIdx + 1} ${mcid}`, form)
    this.pageOut(`/${toPdfName(structTag)} << /MCID ${mcid} >> BDC`)
  }

  end_marked_content(): void {
    this.pageOut('EMC')
  }

  // Tagged output: drawing outside the reading order (decoration, or a header/footer's
  // pagination) is marked as an artifact, so assistive technology skips it
  begin_artifact(subtype?: 'Header' | 'Footer'): void {
    this.pageOut(subtype ? `/Artifact << /Type /Pagination /Subtype /${subtype} >> BDC` : '/Artifact BMC')
  }

  // stroke: Tr 1 when strokeOnly, else 2; skew: a synthetic oblique's tan; features: as shape_text's. A hidden glyph
  // keeps its advance as space; open runs at the first write, so a run showing nothing writes nothing
  text(text: string, x: number, y: number, baseline: 'alphabetic' | 'middle',
       stroke?: { color: [number, number, number]; width: number; strokeOnly: boolean }, skew = 0, direction: 'ltr' | 'rtl' = 'ltr', features = '',
       open?: () => void, bidi?: 'ltr' | 'rtl'): boolean {
    if (!text) return false

    const height  = this.activeFontSize
    const descent = height * 0.15
    const adjY    = baseline === 'middle' ? y + height / 2 - descent : y

    const font = this.fonts.find(f => f.id === this.activeFontKey)
    if (!font) return false
    const textRenderMode = stroke ? (stroke.strokeOnly ? 1 : 2) : 0
    const posY   = this.formatH - adjY
    // a glyph's box between two pen positions: the text's own box (else the em) above and below the baseline, leaning
    // with an oblique. shortcut: ink past it (a stacked mark) is culled with it; read outlines if that shows
    const [up, down] = this.textBox ?? [height * 1.2, height * 0.5]
    const lean = Math.abs(skew) * up
    const glyphBox = (x0: number, x1: number): [number, number, number, number] =>
      [Math.min(x0, x1) - lean, adjY - up, Math.max(x0, x1) + lean, adjY + down]
    // glyph i's ink at its pen position moved by its offset (thousandths, y up), leaning with an oblique and grown by
    // a stroke
    const inkAt = (gids: ArrayLike<number>, pen: Float64Array, off?: ShapedRun) => () => {
      const inks = this.glyphInks(font, gids), k = height / 1000, pad = (stroke?.width ?? 0) / 2
      return (i: number): Box | null => {
        const e = inks.of(i)
        if (!e) return null
        const slant = Math.abs(skew) * Math.max(e[3], -e[1]) * k
        const dx = (off?.xOffsets[i] ?? 0) * k, dy = (off?.yOffsets[i] ?? 0) * k
        return [x + pen[i]! + dx + e[0] * k - slant - pad, adjY - dy - e[3] * k - pad,
          x + pen[i]! + dx + e[2] * k + slant + pad, adjY - dy - e[1] * k + pad]
      }
    }
    // after the visibility check, so a run showing nothing leaves no stray stroke color/width in the stream
    const begin = () => {
      open?.()
      if (stroke) {
        this.set_draw_color(stroke.color[0], stroke.color[1], stroke.color[2])
        this.set_line_width(stroke.width)
      }
      this.usedFonts.add(this.activeFontKey)
    }

    // The engine shapes (ligatures, kerning, complex scripts), but Identity-H advances by each glyph's /W width alone,
    // so TJ corrects each gap by the difference, in thousandths of the size
    const chars  = [...text]
    // word spacing as extra advance in thousandths of the font size
    const wsUnits = this.activeWordSpace && height > 0 ? this.activeWordSpace * 1000 / height : 0
    const tc = this.activeCharSpace
    let body: string | null = null
    // a run whose missing glyphs were left out carries its text as a whole (nothing else holds it), as does one forced
    // against its letters' own direction (unicode-bidi: bidi-override): a reader's bidi would read them back reversed
    let dropped = false, actual = text
    const reversed = !!bidi && chars.some(ch => (charDirection(ch) ?? bidi) !== bidi)
    const shaped = shapeInDirection(text, font, direction !== 'rtl', features, bidi)
    if (shaped && shaped.glyphs.length) {
      const gids = shaped.glyphs
      const spreadAt = (i: number) => wsUnits && isWordSeparator(chars[shaped.clusters[i]!]) ? wsUnits : 0
      const pen = new Float64Array(gids.length + 1)
      for (let i = 0; i < gids.length; i++) pen[i + 1] = pen[i]! + (shaped.advances[i]! + spreadAt(i)) * height / 1000 + tc
      const hidden = this.culled(gids.length, i => glyphBox(x + pen[i]!, x + pen[i + 1]!), inkAt(gids, pen, shaped))
      if (hidden === true) return false
      const hide = hidden ?? undefined
      begin()
      const hmtx = get_advance_widths(font.fontName, font.style, font.weight, font.variations, gids)
      const clusterOf = (i: number) => shaped.clusters[i]!
      const clusterText = clusterCodepoints(shaped.clusters, chars)
      dropped = this.dropsNotdef && gids.some((g, i) => g === 0 && !hide?.[i])
      if (hide) actual = shownText(chars, shaped.clusters, hide)

      // Color glyphs: a COLR paint drawn from outlines, the engine's v0 layers for a font the registry couldn't read,
      // or a bitmap strike (sbix, CBDT); the base glyph's outline is a placeholder that doesn't show as well
      interface ColrLayer { gid: number; r: number; g: number; b: number; isFg: boolean }
      const colrOf:   (ColrLayer[] | null)[] = new Array(gids.length).fill(null)
      const bitmapOf: ({ png: Uint8Array; ppem: number; originX: number; originY: number } | null)[] = new Array(gids.length).fill(null)
      const paintOf:  (ColrGlyph | null)[] = new Array(gids.length).fill(null)
      const face = colorFace(font.fontName, font.style, font.weight)
      let hasSpecial = false
      // the strike nearest the resolution every raster fallback uses
      const targetPpem = Math.max(1, Math.round(height * RASTER_SCALE))
      for (const [i, gid] of gids.entries()) {
        if (hide?.[i]) continue
        const paint = face?.glyph(gid, font.weight, font.variations)
        if (paint && this.outlinesFor(font, face!)) { paintOf[i] = paint; hasSpecial = true; continue }
        const colrKey = `${font.fontName}|${font.style}|${gid}`
        let layers = this.colrCache.get(colrKey)
        if (layers === undefined) {
          const layersRaw = get_colr_layers(font.fontName, font.style, gid)
          layers = layersRaw.length ? [] : null
          if (layers) {
            // 6 words per layer record; require a whole one to be present
            for (let k = 0; k + 5 < layersRaw.length; k += 6) {
              layers.push({ gid: layersRaw[k]!, r: layersRaw[k+1]!, g: layersRaw[k+2]!, b: layersRaw[k+3]!, isFg: layersRaw[k+5] !== 0 })
            }
          }
          this.colrCache.set(colrKey, layers)
        }
        if (layers) {
          colrOf[i] = layers
          hasSpecial = true
          continue
        }
        const bmKey = `${colrKey}|${targetPpem}`
        let bm = this.bitmapCache.get(bmKey)
        if (bm === undefined) {
          bm = get_glyph_bitmap(font.fontName, font.style, gid, targetPpem)
          this.bitmapCache.set(bmKey, bm)
        }
        if (bm && this.glyphImage(font, gid, bm) !== undefined) { bitmapOf[i] = bm; hasSpecial = true }
      }

      const spans = this.mapGlyphs(font, gids, clusterOf, clusterText, hide,
        i => shaped.xOffsets[i] !== 0 || shaped.yOffsets[i] !== 0, i => !!(paintOf[i] || colrOf[i] || bitmapOf[i]))
      if (!hasSpecial) {
        const adjust = (i: number) => (hmtx[i] ?? 0) - shaped.advances[i]! - spreadAt(i)
        const offset = (i: number): [number, number] => [shaped.xOffsets[i]!, shaped.yOffsets[i]! * height / 1000]
        body = showGlyphs(gids, 0, gids.length, adjust, this.glyphSkip(gids, adjust, i => hmtx[i] ?? 0, height, hide), spans, offset)
      } else {
        this.spanActualText(actual, dropped || reversed, () => this.emitColorGlyphRun(
          gids, hmtx, shaped, spreadAt, spans, clusterText, colrOf, bitmapOf, paintOf,
          font, height, x, adjY, posY, stroke, skew, hide,
        ))
        return true
      }
    }

    // a font the engine can't shape maps character by character; the weight still picks the face, so the gids match
    // the subset
    if (body === null) {
      const gidArr = get_glyph_ids(text, font.fontName, font.style, font.weight)
      const gids = Uint16Array.from(chars, (_, i) => gidArr[i] ?? 0)
      const hmtx = get_advance_widths(font.fontName, font.style, font.weight, font.variations, gids)
      const adjust = (i: number) => wsUnits && isWordSeparator(chars[i]) ? -wsUnits : 0
      const pen = new Float64Array(gids.length + 1)
      for (let i = 0; i < gids.length; i++) pen[i + 1] = pen[i]! + ((hmtx[i] ?? 0) - adjust(i)) * height / 1000 + tc
      const hidden = this.culled(gids.length, i => glyphBox(x + pen[i]!, x + pen[i + 1]!), inkAt(gids, pen))
      if (hidden === true) return false
      const hide = hidden ?? undefined
      begin()
      const spans = this.mapGlyphs(font, gids, i => i, i => [chars[i]!.codePointAt(0)!], hide)
      body = showGlyphs(gids, 0, gids.length, adjust, this.glyphSkip(gids, adjust, i => hmtx[i] ?? 0, height, hide), spans)
      dropped = this.dropsNotdef && gids.some((g, i) => g === 0 && !hide?.[i])
      if (hide) actual = chars.filter((_, i) => !hide[i]).join('')
    }
    if (!body) return true

    const result = `BT\n${this.textStateOps(this.activeFontKey, height, textRenderMode)}${textPosition(x, posY, skew)}\n${strokeMiter(body, textRenderMode)}\nET`
    // what it copies as is its own only when all of it shows
    const copied = this.copiedText !== null && actual === text ? this.copiedText : null
    this.spanActualText(copied ?? actual, dropped || reversed || copied !== null, () => this.pageOut(result))
    return true
  }


  private textStateOps(fontKey: string, height: number, renderMode: number): string {
    const leading = height * 1.15, e = this.emitted
    let ops = ''
    if (fontKey !== e.fontKey || height !== e.fontSize || leading !== e.leading) {
      ops += `/${fontKey} ${hpf(height)} Tf\n${hpf(leading)} TL\n`
      e.fontKey = fontKey; e.fontSize = height; e.leading = leading
    }
    if (this.textColor !== e.nonstroke) { ops += this.textColor + '\n'; e.nonstroke = this.textColor }
    if (this.activeCharSpace !== e.charSpace) { ops += `${hpf(this.activeCharSpace)} Tc\n`; e.charSpace = this.activeCharSpace }
    if (renderMode !== e.renderMode) { ops += `${renderMode} Tr\n`; e.renderMode = renderMode }
    return ops
  }

  // loaded once a color glyph shows up, as it instances the whole font
  private outlinesFor(font: DocFont, face: ColorFace): Outlines | null {
    let set = this.outlineSets.get(font.id)
    if (set === undefined) { set = Outlines.load(font, face, this.colrWork); this.outlineSets.set(font.id, set) }
    return set
  }

  private drawColr(font: DocFont, gid: number, glyph: ColrGlyph, height: number, x: number, y: number, skew: number): string | null {
    const face = colorFace(font.fontName, font.style, font.weight)
    const outlines = face && this.outlinesFor(font, face)
    if (!face || !outlines) return null
    const env: ColrEnv = {
      face, weight: font.weight, variations: font.variations, fg: this.textRGB, res: this.colrRes, outline: g => outlines.get(g),
      work: this.colrWork,
    }
    const s = height / face.upem
    const place: Affine = [s, 0, s * skew, s, x, y]
    const key = `${font.id}|${gid}`
    let entry = this.colrForms.get(key)
    if (!entry) {
      const masked = colrNeedsMask(glyph, env)
      entry = { masked: masked !== false, blank: masked === null, usesFg: false, names: new Map() }
      this.colrForms.set(key, entry)
    }
    if (entry.masked) {
      const inv = invertAffine(this.ctm)
      if (!inv || entry.blank) return null
      const made = colrGlyphForm(glyph, gid, env, composeAffine(this.ctm, place))
      // whether a glyph draws anything doesn't depend on where it goes, so a blank one isn't walked again
      if (!made) { entry.blank = true; return null }
      const reset = inv.some((v, k) => v !== IDENTITY[k]) ? `${inv.map(num).join(' ')} cm ` : ''
      return `q ${reset}/${made.name} Do Q`
    }
    const fg = this.textRGB.join(',')
    let name = entry.names.get(entry.usesFg ? fg : '')
    if (name === undefined) {
      const made = colrGlyphForm(glyph, gid, env, null)
      if (made && !entry.names.size) entry.usesFg = made.usesFg
      name = made?.name ?? null
      entry.names.set(entry.usesFg ? fg : '', name)
    }
    return name && `q ${place.map(num).join(' ')} cm /${name} Do Q`
  }

  // A shaped run holding color glyphs: the text state is set once, outside BT, as it is graphics state, and each run of
  // plain glyphs is a BT of its own, placed absolutely, since an image's Do can't sit in a text object
  private emitColorGlyphRun(
    gids: Uint16Array, hmtx: Float64Array,
    shaped: ShapedRun, spreadAt: (i: number) => number, spans: ClusterSpans | undefined,
    clusterText: (i: number) => number[],
    colrOf: ({ gid: number; r: number; g: number; b: number; isFg: boolean }[] | null)[],
    bitmapOf: ({ png: Uint8Array; ppem: number; originX: number; originY: number } | null)[],
    paintOf: (ColrGlyph | null)[],
    font: DocFont, height: number, x: number, adjY: number, posY: number,
    stroke?: { color: [number, number, number]; width: number; strokeOnly: boolean }, skew = 0, hide?: Hidden,
  ): void {
    const textRenderMode = stroke ? (stroke.strokeOnly ? 1 : 2) : 0
    const charSpace = this.activeCharSpace

    const setup = this.textStateOps(this.activeFontKey, height, textRenderMode)
    if (setup) this.pageOut(setup.replace(/\n$/, ''))

    let cum = 0
    const cumBefore = new Float64Array(gids.length)
    for (let i = 0; i < gids.length; i++) { cumBefore[i] = cum; cum += shaped.advances[i]! + spreadAt(i) }
    // each segment is placed absolutely, so the letter spacing Tc would have added is too; a color glyph also takes
    // its own offset, across and up
    const xAt = (i: number) => x + cumBefore[i]! * height / 1000 + i * charSpace
    const dx = (i: number) => shaped.xOffsets[i]! * height / 1000, up = (i: number) => shaped.yOffsets[i]! * height / 1000
    const offset = (i: number): [number, number] => [shaped.xOffsets[i]!, up(i)]

    const trackUnicode = (gid: number, clusterGid: number) => {
      font.glyphIds.add(gid)
      if (!font.glyphToUnicode.has(gid)) font.glyphToUnicode.set(gid, clusterText(clusterGid))
    }

    const buildRunBody = (from: number, to: number): string => {
      for (let i = from; i < to; i++) if (!hide?.[i]) trackUnicode(gids[i]!, i)
      const adjust = (i: number) => (hmtx[i] ?? 0) - shaped.advances[i]! - spreadAt(i)
      return showGlyphs(gids, from, to, adjust, this.glyphSkip(gids, adjust, i => hmtx[i] ?? 0, height, hide), spans, offset)
    }

    const clusterSpoken = new Set<number>()
    let runStart = -1
    // the pass at i === gids.length only flushes a run still open, so it must not keep accumulating
    for (let i = 0; i <= gids.length; i++) {
      const atEnd   = i >= gids.length
      const special = !atEnd && (colrOf[i] || bitmapOf[i] || paintOf[i])
      if (!special && !atEnd) { if (runStart < 0) runStart = i; continue }
      if (runStart >= 0) {
        const runBody = buildRunBody(runStart, i)
        if (runBody) this.pageOut(`BT\n${textPosition(xAt(runStart), posY, skew)}\n${strokeMiter(runBody, textRenderMode)}\nET`)
        runStart = -1
      }
      if (atEnd) break

      // a color glyph copies as its cluster's characters, once (nothing past a cluster's first glyph)
      const c0 = shaped.clusters[i]!
      const actual = clusterSpoken.has(c0) ? '' : fromCodePoints(clusterText(i))
      clusterSpoken.add(c0)
      // The art carries no text and not every reader honors ActualText, so the text goes under it
      // as the glyph drawn invisibly (Tr 3, scoped by q/Q), as OCR text layers do
      const speak = () => {
        if (!actual) return
        trackUnicode(gids[i]!, i)
        this.pageOut(`q\nBT\n3 Tr\n${textPosition(xAt(i) + dx(i), posY + up(i), skew)}\n<${hex4(gids[i]!)}> Tj\nET\nQ`)
      }
      const paint = paintOf[i]
      if (paint) {
        const ops = this.drawColr(font, gids[i]!, paint, height, xAt(i) + dx(i), posY + up(i), skew)
        if (ops) this.pageOut(ops)
        speak()
      } else if (colrOf[i]) {
        trackUnicode(gids[i]!, i)
        const lines = ['BT', textPosition(xAt(i) + dx(i), posY + up(i), skew)]
        for (const layer of colrOf[i]!) {
          trackUnicode(layer.gid, i)
          lines.push(layer.isFg ? this.textColor : encodeColor(layer.r, layer.g, layer.b, false))
          lines.push(`<${hex4(layer.gid)}> Tj`)
        }
        lines.push('ET')
        // every layer maps to the cluster's text, so the span stands in for all of them
        this.spanActualText(actual, true, () => this.pageOut(lines.join('\n')))
        // the last layer's color isn't the text color the next segment expects, so that is written again
        this.emitted.nonstroke = ''
      } else if (bitmapOf[i]) {
        const bm = bitmapOf[i]!
        font.glyphIds.add(gids[i]!)
        const imgId = this.glyphImage(font, gids[i]!, bm)!
        const img = this.images[imgId]
        if (img) {
          const scale = height / bm.ppem
          const wPt   = img.width  * scale
          const hPt   = img.height * scale
          const drawX = xAt(i) + dx(i) + bm.originX * scale
          const topY  = adjY - up(i) - bm.originY * scale - hPt
          this.draw_image(imgId, drawX, topY, wPt, hPt)
          speak()
        }
      }
    }
  }

  // A bitmap glyph's image, embedded once and charged to the export's raster budget then; undefined
  // past the budget or for a PNG the parser refuses, where the glyph draws its outline instead
  private glyphImage(font: DocFont, gid: number, bm: { png: Uint8Array; ppem: number }): number | undefined {
    const key = `${font.fontName}|${font.style}|${gid}|${bm.ppem}`
    let id = this.glyphImageCache.get(key)
    if (id === undefined) {
      id = this.raster.take(pngPixels(bm.png)) ? this.embed_image(bm.png) : 0xFFFFFFFF
      this.glyphImageCache.set(key, id)
    }
    return id === 0xFFFFFFFF ? undefined : id
  }

  // Draws `text` down a column from (x, yTop), x its middle: upright glyphs, which Identity-V and /W2 advance down the
  // page with no rotation (a run Chrome turns sideways comes as horizontal text under a quarter turn instead)
  text_vertical(text: string, x: number, yTop: number,
                stroke?: { color: [number, number, number]; width: number; strokeOnly: boolean }, features = '', open?: () => void): boolean {
    if (!text) return false
    const height  = this.activeFontSize

    const font = this.fonts.find(f => f.id === this.activeFontKey)
    if (!font) return false
    const textRenderMode = stroke ? (stroke.strokeOnly ? 1 : 2) : 0
    // its own font key ("F1V"), so switching orientation in one font re-emits Tf
    const vFontKey = `${this.activeFontKey}V`

    const chars = [...text]
    // its offsets go unused: down a column they're each glyph's vertical origin, which /W2 already places
    const shaped = shape_text(text, font.fontName, font.style, font.weight, font.variations, true, features)
    const vertical = !!(shaped && shaped.glyphs.length)
    const fallback = vertical ? null : get_glyph_ids(text, font.fontName, font.style, font.weight)
    const gids = vertical ? shaped!.glyphs : Uint16Array.from(chars, (_, i) => fallback![i] ?? 0)
    // a glyph's box down the column, between two pen positions (Tc is negative going down), an em wide around x
    const pen = new Float64Array(gids.length + 1)
    for (let i = 0; i < gids.length; i++) pen[i + 1] = pen[i]! + (vertical ? Math.abs(shaped!.advances[i]!) : 1000) * height / 1000 - this.activeCharSpace
    // an upright glyph's ink, its vertical origin (/W2's v1x and the ascender) at its pen position
    const ink = () => {
      const inks = this.glyphInks(font, gids), v1x = uprightOrigins(font, gids), k = height / 1000, pad = (stroke?.width ?? 0) / 2
      return (i: number): Box | null => {
        const e = inks.of(i)
        if (!e) return null
        const gx = x - v1x[i]! * k, gy = yTop + pen[i]! + inks.ascender * k
        return [gx + e[0] * k - pad, gy - e[3] * k - pad, gx + e[2] * k + pad, gy - e[1] * k + pad]
      }
    }
    const hidden = this.culled(gids.length, i => [x - height * 0.6, yTop + pen[i]! - height * 0.2, x + height * 0.6, yTop + pen[i + 1]! + height * 0.2], ink)
    if (hidden === true) return false
    const hide = hidden ?? undefined

    open?.()
    font.usedVertically = true
    if (stroke) {
      this.set_draw_color(stroke.color[0], stroke.color[1], stroke.color[2])
      this.set_line_width(stroke.width)
    }
    this.usedFonts.add(this.activeFontKey)

    let body: string
    if (vertical) {
      const vAdvs = Float64Array.from(gids, gid => get_vertical_advance(font.fontName, font.style, font.weight, font.variations, gid))
      const spans = this.mapGlyphs(font, gids, i => shaped!.clusters[i]!, clusterCodepoints(shaped!.clusters, chars), hide)
      // TJ corrects /W2's advance to the shaped one, a mark's 0 included; down a column a TJ number adds to the advance
      // (ty = (w1 - Tj/1000) * Tfs, w1 negative), the other way from across a line
      const adjust = (i: number) => shaped!.advances[i]! - (vAdvs[i] ?? 0)
      // vertical glyphs advance by -vAdv (w1y), so the nominal displacement is its negative
      body = showGlyphs(gids, 0, gids.length, adjust, this.glyphSkip(gids, adjust, i => -(vAdvs[i] ?? 0), height, hide), spans)
    } else {
      const spans = this.mapGlyphs(font, gids, i => i, i => [chars[i]!.codePointAt(0)!], hide)
      body = showGlyphs(gids, 0, gids.length, () => 0, this.glyphSkip(gids, () => 0, () => -1000, height, hide), spans)
    }
    const dropped = this.dropsNotdef && gids.some((g, i) => g === 0 && !hide?.[i])
    const actual = !hide ? text : vertical ? shownText(chars, shaped!.clusters, hide) : chars.filter((_, i) => !hide[i]).join('')
    if (!body) return true

    // the text position is a glyph's vertical origin, which /W2's v1y (the ascender) puts above its baseline: the
    // column's top, so the first baseline sits an ascent below it, as Chrome sets an upright glyph
    const posY = this.formatH - yTop

    const result = `BT\n${this.textStateOps(vFontKey, height, textRenderMode)}${hpf(x)} ${hpf(posY)} Td\n${strokeMiter(body, textRenderMode)}\nET`
    this.spanActualText(actual, dropped, () => this.pageOut(result))
    return true
  }

  private pathRect(x: number, y: number, w: number, h: number): void {
    this.pageOut(`${hpf(x)} ${hpf(this.formatH - y)} ${hpf(w)} ${hpf(-h)} re`)
  }

  private pathRoundedRect(x: number, y: number, w: number, h: number,
                           tl: Corner, tr: Corner, br: Corner, bl: Corner): void {
    if (!rounds(tl) && !rounds(tr) && !rounds(br) && !rounds(bl)) { this.pathRect(x, y, w, h); return }
    this.emitPathOps(roundedRectOps(x, y, w, h, { tl, tr, br, bl }))
    this.pageOut('h')
  }

  rect(x: number, y: number, w: number, h: number): void {
    this.pathRect(x, y, w, h)
    this.pageOut('f')
  }

  rounded_rect(x: number, y: number, w: number, h: number,
               tl: Corner, tr: Corner, br: Corner, bl: Corner): void {
    this.pathRoundedRect(x, y, w, h, tl, tr, br, bl)
    this.pageOut('f')
  }

  // A border as the band between two rounded rects, filled even-odd rather than stroked: its curves are built as a clip
  // at the same radius is, where a stroke's offset curve could part from the clip's by a hair
  border_ring(x: number, y: number, w: number, h: number,
              tl: Corner, tr: Corner, br: Corner, bl: Corner,
              strokeWidth: number): void {
    const sw = strokeWidth
    const ix = x + sw, iy = y + sw
    const iw = Math.max(0, w - 2 * sw), ih = Math.max(0, h - 2 * sw)

    this.pathRoundedRect(x, y, w, h, tl, tr, br, bl)
    if (iw > 0 && ih > 0) {
      const inner = growRadius({ tl, tr, br, bl }, -sw)
      this.pathRoundedRect(ix, iy, iw, ih, inner.tl, inner.tr, inner.br, inner.bl)
    }
    this.pageOut('f*')
  }

  // A dashed or dotted border or outline: a dash pattern needs a stroke, centered on the band border_ring fills, as a
  // straight dashed line's is
  stroke_rounded_rect_dashed(x: number, y: number, w: number, h: number,
                             tl: Corner, tr: Corner, br: Corner, bl: Corner,
                             strokeWidth: number, dashArray: number[]): void {
    const half = strokeWidth / 2
    const ix = x + half, iy = y + half
    const iw = Math.max(0, w - strokeWidth), ih = Math.max(0, h - strokeWidth)

    this.set_line_width(strokeWidth)
    this.set_line_dash(dashArray)
    const inner = growRadius({ tl, tr, br, bl }, -half)
    this.pathRoundedRect(ix, iy, iw, ih, inner.tl, inner.tr, inner.br, inner.bl)
    this.pageOut('S')
    this.set_line_dash([])
  }

  line(x1: number, y1: number, x2: number, y2: number): void {
    const ph = this.formatH
    this.pageOut(`${hpf(x1)} ${hpf(ph-y1)} m`)
    this.pageOut(`${hpf(x2)} ${hpf(ph-y2)} l`)
    this.pageOut('S')
  }

  // text-decoration-style: wavy, Blink's wave along the line (wavePath), cut square at its ends as Blink cuts it
  wavy_line(x1: number, y1: number, x2: number, y2: number, width: number): void {
    const inv = invertAffine(this.ctm)
    if (!inv) return
    // the cubics over the page, up to twice its sides' worth
    const ops = wavePath(x1, y1, x2, y2, width, transformBox(inv, [0, 0, this.formatW, this.formatH]), 2 * (this.formatW + this.formatH))
    if (!ops.length) return
    this.save_graphics_state()
    this.set_clip_path(waveClip(x1, y1, x2, y2, width), false)
    this.emitPathOps(ops)
    this.pageOut('S')
    this.restore_graphics_state()
  }

  add_gradient(gradType: number, angle: number, stops: Float64Array, cx = 0.5, cy = 0.5, fx = cx, fy = cy, rx?: number, ry?: number,
               straightAlpha = false): number {
    const parsed: Stop5[] = []
    for (let i = 0; i + 4 < stops.length; i += 5)
      parsed.push([stops[i]!, stops[i+1]!/255, stops[i+2]!/255, stops[i+3]!/255, stops[i+4]!/255])
    this.gradDefs.push({ gradType, angle, cx, cy, fx, fy, rx, ry, stops: paintStops(parsed, straightAlpha) })
    return this.gradDefs.length - 1
  }

  // PDF shadings have no alpha, so a translucent gradient also gets a soft mask (putGradientSoftMasks), set just
  // before its pattern fills; an opaque one costs nothing
  private registerSoftMaskIfNeeded(gradientId: number, x: number, y: number, w: number, h: number): string {
    const def = this.gradDefs[gradientId]
    if (!def || !def.stops.some(s => s[4] < 1)) return ''
    const gsName = `GSM${this.gradSoftMasks.length}`
    this.gradSoftMasks.push({ gsName, defIdx: gradientId, x, y, w, h, pageH: this.formatH, objId: 0 })
    return `/${gsName} gs\n`
  }

  private gradientFill(gradientId: number, x: number, y: number, w: number, h: number, tile?: GradientTile): string {
    if (tile) return this.tiledGradient(gradientId, x, y, w, h, tile)
    const patName = `Sh${this.shadPats.length}`
    const gsOp = this.registerSoftMaskIfNeeded(gradientId, x, y, w, h)
    this.shadPats.push({ patName, defIdx: gradientId, x, y, w, h, pageH: this.formatH, objId: 0, ctm: this.ctm })
    return `${gsOp}/Pattern cs\n/${patName} scn\n${hpf(x)} ${hpf(this.formatH - y - h)} ${hpf(w)} ${hpf(h)} re\nf`
  }

  // Each tile meeting the box draws the shading in tile space, as a tiling pattern's cells drift in viewers, reaching
  // under the next so antialiased joins leave no seam; one group composites them with the opacity, blend and alpha mask
  private tiledGradient(gradientId: number, x: number, y: number, w: number, h: number, t: GradientTile): string {
    // an ellipse is a unit circle its matrix maps onto the tile
    const ellipse = shadingGeometry(this.gradDefs[gradientId]!, { x: 0, y: 0, w: t.w, h: t.h, pageH: t.h }).matrix
    const shading = (gray: boolean) => {
      const patName = `Sh${this.shadPats.length}`
      this.shadPats.push({ patName, defIdx: gradientId, x: 0, y: 0, w: t.w, h: t.h, pageH: t.h, objId: 0, ctm: IDENTITY, tiled: { gray } })
      return `1 0 0 1 0 ${hpf(-t.h)} cm${ellipse ? ` ${matrixStr(ellipse)} cm` : ''} /${patName} sh`
    }
    const span = (from: number, to: number, at: number, step: number) => [Math.floor((from - at) / step), Math.ceil((to - at) / step)] as const
    const [i0, i1] = span(x, x + w, t.x, t.stepX), [j0, j1] = span(y, y + h, t.y, t.stepY)
    // each tile placed with its top left at its own (page space, y down), reaching under the next where they abut
    const rw = t.w + (t.stepX - t.w < 0.01 ? t.w : 0), rh = t.h + (t.stepY - t.h < 0.01 ? t.h : 0)
    const units = (gray: boolean) => {
      const draw = shading(gray), out: string[] = []
      for (let j = j0; j < j1; j++) for (let i = i0; i < i1; i++) {
        out.push(`q 1 0 0 1 ${hpf(t.x + i * t.stepX)} ${hpf(this.formatH - (t.y + j * t.stepY))} cm 0 ${hpf(-rh)} ${hpf(rw)} ${hpf(rh)} re W n ${draw} Q`)
      }
      return out.join('\n')
    }
    const box: [number, number, number, number] = [x, this.formatH - y - h, x + w, this.formatH - y]
    let gsOp = ''
    if (this.gradDefs[gradientId]!.stops.some(s => s[4] < 1)) {
      gsOp = `/TM${this.tileMasks.length} gs\n`
      this.tileMasks.push({ gsName: `TM${this.tileMasks.length}`, body: units(true), box, objId: 0 })
    }
    const body = units(false), name = `Fm${this.forms.length}`
    this.forms.push({ name, body, box, objectNumber: 0, group: true })
    return `${hpf(x)} ${hpf(box[1])} ${hpf(w)} ${hpf(h)} re W n\n${gsOp}/${name} Do`
  }

  fill_with_gradient(gradientId: number, x: number, y: number, w: number, h: number, tile?: GradientTile): void {
    if (gradientId < 0 || gradientId >= this.gradDefs.length) return
    this.pageOut(`q\n${this.gradientFill(gradientId, x, y, w, h, tile)}\nQ`)
  }

  fill_with_gradient_rounded(gradientId: number, x: number, y: number, w: number, h: number,
                              tl: Corner, tr: Corner, br: Corner, bl: Corner, tile?: GradientTile): void {
    if (!rounds(tl) && !rounds(tr) && !rounds(br) && !rounds(bl)) { this.fill_with_gradient(gradientId, x, y, w, h, tile); return }
    if (gradientId < 0 || gradientId >= this.gradDefs.length) return
    this.pageOut('q')
    this.pathRoundedRect(x, y, w, h, tl, tr, br, bl)
    this.pageOut('W n')
    this.pageOut(`${this.gradientFill(gradientId, x, y, w, h, tile)}\nQ`)
  }

  embed_image(bytes: Uint8Array): number {
    const raw = parse_image(bytes)
    if (!raw) return 0xFFFFFFFF
    const idx  = this.images.length
    const data = raw.isJpeg ? raw.data : zlib(raw.data)
    this.images.push({
      name:        `Im${idx}`,
      width:       raw.width,
      height:      raw.height,
      colorSpace:  raw.colorSpace,
      filter:      raw.isJpeg ? '/DCTDecode' : '/FlateDecode',
      data,
      // deflated now, not at output: an alpha channel held raw costs a byte per pixel until then
      smask:       raw.smask && zlib(raw.smask),
      decodeInvert: !!raw.decodeInvert,
      orientation:  raw.orientation || 1,
      objectNumber: 0,
      icc:          raw.icc,
    })
    return idx
  }

  // pixels the browser decoded, which parseImage doesn't read
  embed_raw_image(raw: RawImage): number {
    if (!raw.width || !raw.height || !raw.data.length) return 0xFFFFFFFF
    const idx = this.images.length
    this.images.push({
      name:        `Im${idx}`,
      width:       raw.width,
      height:      raw.height,
      colorSpace:  raw.colorSpace,
      filter:      '/FlateDecode',
      data:        zlib(raw.data),
      smask:       raw.smask && zlib(raw.smask),
      decodeInvert: false,
      orientation:  1,
      objectNumber: 0,
    })
    return idx
  }

  // EXIF orientation is applied by the cm, which maps the stored image's unit square so it shows upright: the box is
  // laid out upright already (naturalWidth honors EXIF), and a passed-through JPEG's pixels can't be turned
  draw_image(imageId: number, x: number, y: number, w: number, h: number): void {
    const img  = this.images[imageId]
    if (!img) return
    const yp   = this.formatH - y - h
    const o    = img.orientation
    const m: number[] =
      o === 2 ? [-w, 0, 0, h, x + w, yp] :
      o === 3 ? [-w, 0, 0, -h, x + w, yp + h] :
      o === 4 ? [w, 0, 0, -h, x, yp + h] :
      o === 5 ? [0, -h, -w, 0, x + w, yp + h] :
      o === 6 ? [0, -h, w, 0, x, yp + h] :
      o === 7 ? [0, h, w, 0, x, yp] :
      o === 8 ? [0, h, -w, 0, x + w, yp] :
                [w, 0, 0, h, x, yp]
    this.pageOut(`q\n${m.map(hpf).join(' ')} cm\n/${img.name} Do\nQ`)
  }

  // `draw`'s content as a Form XObject draw_form shows on any page (an isolated group if `group`), its patterns and
  // masks in its own space; clip: the bounds it is drawn under (formClip), which cull its content
  add_form(draw: () => void, group = false, clip: Box | null = null): number {
    const page = this.currentPageIdx, ctm = this.ctm
    const id = this.forms.push({ name: `Fm${this.forms.length}`, body: '', box: null, objectNumber: 0, group }) - 1
    this.ctms[page] = IDENTITY
    this.formStack.push(id)
    this.forms[id]!.body = this.captureAppearance(draw, clip)
    this.formStack.pop()
    this.ctms[page] = ctm
    return id
  }

  // A form moved dy pt down; its bounding box grows to cover what this page can see of it
  draw_form(id: number, dy: number): void {
    const form = this.forms[id]
    const inv = form && invertAffine(composeAffine(this.ctm, [1, 0, 0, 1, 0, -dy]))
    if (!inv) return
    const seen = transformBox(inv, [0, 0, this.formatW, this.formatH]), b = form.box ?? seen
    form.box = [Math.min(b[0], seen[0]), Math.min(b[1], seen[1]), Math.max(b[2], seen[2]), Math.max(b[3], seen[3])]
    this.pageOut(dy ? `q 1 0 0 1 0 ${hpf(-dy)} cm /${form.name} Do Q` : `/${form.name} Do`)
  }

  // structAnnot: the AnnotRef key placing the annotation in the structure tree (tagged PDF);
  // contents: its accessible description
  add_link_annotation(x: number, y: number, w: number, h: number, url: string, structAnnot?: number, contents?: string): void {
    const rect = this.linkRect(x, y, w, h, structAnnot)
    if (rect) this.pageAnnots[this.currentPageIdx]?.push({ rect, href: url, structAnnot, contents })
  }

  add_goto_annotation(x: number, y: number, w: number, h: number, destPage: number, destY: number, structAnnot?: number, contents?: string, destStruct?: StructNode): void {
    const rect = this.linkRect(x, y, w, h, structAnnot)
    if (rect) this.pageAnnots[this.currentPageIdx]?.push({ rect, destPage, destY, structAnnot, contents, destStruct })
  }

  // A link's area (the page's, whatever the transforms) as far as the clips show it, as Chrome cuts it; null when they
  // hide it all
  private linkRect(x: number, y: number, w: number, h: number, structAnnot: number | undefined): Box | null {
    const ph = this.formatH, c = this.clip
    let rect: Box = [x, ph - y - h, x + w, ph - y]
    if (c) {
      if (!meets(rect, c)) return null
      rect = [Math.max(rect[0], c[0]), Math.max(rect[1], c[1]), Math.min(rect[2], c[2]), Math.min(rect[3], c[3])]
    }
    if (structAnnot !== undefined) this.annotated.add(structAnnot)
    return rect
  }

  drew(kid: McrRef | AnnotRef): boolean {
    return 'mcid' in kid ? this.marked.has(`${kid.page} ${kid.mcid}`) : this.annotated.has(kid.annot)
  }

  // The appearances are drawn now, while the font registry and caches are right; pages.ts writes the widget
  add_form_field(
    x: number, y: number, w: number, h: number,
    fieldType: 'Tx' | 'Btn' | 'Ch', name: string,
    fontName: string, fontStyle: string, weight: number, size: number, color: [number, number, number],
    value: string | undefined, checked: boolean | undefined, options: string[] | undefined,
    extra: {
      flags?: number | undefined; display?: string | undefined; exportValues?: string[] | undefined
      selected?: number[] | undefined; structAnnot?: number | undefined; tooltip?: string | undefined; blank?: boolean | undefined
      flat?: boolean | undefined
    } = {},
  ): void {
    // a field takes its control's whole box, so one the clips hide only in part stays whole; like a link's, its box is
    // the page's, whatever the transforms
    const c = this.clip
    if (c && !meets([x, this.formatH - y - h, x + w, this.formatH - y], c)) return
    if (extra.structAnnot !== undefined) this.annotated.add(extra.structAnnot)
    const ph = this.formatH
    // viewers treat same-named fields as one, mirroring their values; probing resumes past the
    // last suffix a name got, so a thousand repeats don't each start again from _2
    let unique = name
    if (this.fieldNames.has(name)) {
      let n = this.fieldSuffixes.get(name) ?? 2
      while (this.fieldNames.has(unique = `${name}_${n}`)) n++
      this.fieldSuffixes.set(name, n + 1)
    }
    this.fieldNames.add(unique)
    const shown = extra.display ?? value ?? ''
    const multiline = ((extra.flags ?? 0) & (1 << 12)) !== 0
    // a choice field that isn't a combo box (Ff bit 18) is a list box
    const listBox = fieldType === 'Ch' && ((extra.flags ?? 0) & (1 << 17)) === 0

    let da: string | undefined
    let apOn: string, apOff: string | undefined
    if (fieldType === 'Btn') {
      // a checkmark drawn as a path takes no font, so no /DA
      const built = extra.blank ? { on: '', off: '' } : this.buildCheckboxAppearances(w, h, color)
      apOn = built.on; apOff = built.off
    } else {
      // its /DA names the font a viewer types in (ISO 32000-2 12.7.4.3), embedded as every font is
      if (!fontName) throw new Error('[daeepdf] A text or choice field needs a registered font.')
      const font = this.getOrCreateFont(fontName, fontStyle, weight), fontId = font.id
      this.usedFonts.add(fontId)
      if (!extra.flat) font.forFields = true
      da = `/${fontId} ${hpf(size)} Tf ${encodeColor(color[0], color[1], color[2], false)}`

      // the appearance's space is the field's box (BBox [0 0 w h]), so formatH is its height while text() flips y
      const savedFormatH = this.formatH
      this.formatH = h
      apOn = extra.blank ? '' : this.captureAppearance(() => {
        this.set_clip_rect(0, 0, w, h)
        this.set_font(fontName, fontStyle, weight)
        this.set_font_size(size)
        this.set_text_color(color[0], color[1], color[2])
        if (listBox) {
          // Chrome's rows, 1.2em and a pixel each in most fonts, fill the box; the first choice (indices ascend, as
          // /I's do; a lone one is found by its value) is scrolled into view, and each sits on Chrome's inactive gray
          const opts = options ?? [], rows = Math.max(1, Math.round((h - 1.5) / (size * 1.2 + 0.75))), rowH = (h - 1.5) / rows
          const chosen = extra.selected ?? [(extra.exportValues ?? opts).indexOf(value ?? '')].filter(i => i >= 0)
          const top = chosen.length ? Math.max(0, chosen[0]! - rows + 1) : 0
          for (let i = top; i < Math.min(opts.length, top + rows); i++) {
            const rowY = 0.75 + (i - top) * rowH
            if (chosen.includes(i)) { this.set_fill_color(206, 206, 206); this.rect(0.75, rowY, w - 1.5, rowH) }
            this.text(opts[i]!, 2, rowY + rowH / 2, 'middle')
          }
        } else if (multiline) {
          // lines past the box would be clipped, so they aren't drawn
          const maxLines = size > 0 ? Math.max(1, Math.ceil((h - 2) / (size * 1.15))) : 1
          const lines = wrapLines(shown, w - 4, maxLines, s => measure_string_width(s, fontName, fontStyle, weight, '', size))
          for (const [i, line] of lines.entries()) this.text(line, 2, 2 + size * (0.9 + i * 1.15), 'alphabetic')
        } else {
          this.text(shown, 2, h / 2, 'middle')
        }
      })
      this.formatH = savedFormatH
    }

    // a flat field is its appearance drawn into the page at its box, the checked one for a checkbox
    if (extra.flat) {
      const shown = fieldType === 'Btn' && !checked ? apOff : apOn
      if (shown) this.pageOut(`q 1 0 0 1 ${hpf(x)} ${hpf(ph - y - h)} cm\n${shown}\nQ`)
      return
    }
    this.pageAnnots[this.currentPageIdx]?.push({
      rect: [x, ph-y-h, x+w, ph-y],
      fieldType, fieldName: unique, fieldDA: da,
      fieldValue: value, fieldChecked: checked, fieldOptions: options,
      fieldExportValues: extra.exportValues, fieldSelected: extra.selected, fieldFlags: extra.flags,
      fieldApOn: apOn, fieldApOff: apOff, structAnnot: extra.structAnnot, tooltip: extra.tooltip,
    })
  }

  // A two-stroke checkmark in the field's own space, y up; the off appearance is empty
  private buildCheckboxAppearances(w: number, h: number, color: [number, number, number]): { on: string; off: string } {
    const stroke = encodeColor(color[0], color[1], color[2], true)
    const lw = Math.max(1, Math.min(w, h) * 0.12)
    const on = [
      'q', `${hpf(lw)} w`, stroke,
      `${hpf(w * 0.2)} ${hpf(h * 0.5)} m`,
      `${hpf(w * 0.42)} ${hpf(h * 0.25)} l`,
      `${hpf(w * 0.8)} ${hpf(h * 0.78)} l`,
      'S', 'Q',
    ].join('\n')
    return { on, off: '' }
  }

  add_named_dest(name: string, page: number, y: number, struct?: StructNode): void {
    this.namedDests.push([name, page, y, struct])
  }

  set_metadata(key: string, value: string): void {
    this.metadata.push([key, value])
  }

  add_bookmark(title: string, page: number, y: number, level: number, struct?: StructNode): void {
    this.bookmarks.push({ title, page, y, level, struct })
  }

  set_security(userPw: string, ownerPw: string, permissions: number): void {
    this.security = computeR6Security(userPw, ownerPw, permissions)
  }

  set_struct_tree(root: StructNode): void {
    this.structRoot = root
  }

  set_pdfa(lang: string | undefined): void {
    this.pdfA = true
    this.pdfaLang ??= lang
  }

  set_pdfua(lang: string | undefined): void {
    this.pdfUA = true
    this.pdfaLang ??= lang
  }

  // Pages are 1-based, made up to n as needed: content crossing a page end goes back to a page left earlier, whose
  // stream the emission caches don't describe
  set_page(n: number): void {
    // n < 1 would leave no current page
    if (!Number.isInteger(n) || n < 1) return
    while (this.allPageBufs.length < n) this.addPageInternal()
    if (this.currentPageIdx === n - 1) return
    this.currentPageIdx = n - 1
    this.emitted = { ...UNKNOWN }
  }

  output(): Uint8Array {
    // buildDocument appends, so a second call would write the document twice
    if (this.built) return this.builtBytes!
    if (this.pdfA && this.security) throw new PdfError('pdfa-encryption', '[daeepdf] A PDF/A document cannot be encrypted.')
    if (this.droppedGlyphs) {
      this.report.warn('glyph-missing', `PDF/A and PDF/UA: ${this.droppedGlyphs} character(s) have no glyph in any registered font and were left out – add a font that covers them with @font-face.`)
    }
    this.built = true
    this.buildDocument()
    this.builtBytes = concatBytes(this.buf)
    return this.builtBytes
  }

  private buildDocument(): void {
    const ctx = this.ctx
    assignStructIds(ctx)
    putPages(ctx)
    const structTreeRootId = putStructTree(ctx)
    const conformance      = putConformanceExtras(ctx)
    putImages(ctx)
    putFonts(ctx)
    putShadingPatterns(ctx)
    putGradientSoftMasks(ctx)
    putTileMasks(ctx)
    putColrResources(ctx)
    putForms(ctx)
    putResourceDictionary(ctx)
    packObjStm(ctx)
    const infoId    = putCatalog(ctx, structTreeRootId, conformance)
    const catalogId = ctx.objectNumber
    const encryptId = putEncryptDict(ctx)
    buildXrefStream(ctx, catalogId, encryptId, infoId)
  }
}
