import type { InternalCtx, DocFont } from './types.js'
import { toPdfName, bboxToPdf, widthsToPdf, w2ToPdf, _te } from './utils.js'
import { toUnicodeCmap } from './cmap.js'
import {
  font_default, get_advance_widths, get_glyph_ids, get_vertical_advance, subset_font_full,
} from '../daegun/index.js'
import { writeU16BE, asciiTag } from '../shared/bytes.js'

// A subset's PostScript name starts with six uppercase letters and a plus (ISO 32000-1
// 9.6.4); derived from the font's id and glyphs, so each subset gets its own name
function subsetTag(id: string, gids: Uint16Array): string {
  let h = 0x811C9DC5
  for (const c of id) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193)
  for (const g of gids) h = Math.imul(h ^ g, 0x01000193)
  let tag = ''
  for (let i = 0; i < 6; i++) { tag += String.fromCharCode(65 + (h >>> 0) % 26); h = Math.imul(h ^ i, 0x01000193) }
  return tag
}

// Upright glyphs' vertical origins across them (/W2's v1x), in thousandths: the middle of each one's default instance's
// advance, whatever the location, as Chrome places upright glyphs
export function uprightOrigins(font: DocFont, gids: ArrayLike<number>): number[] {
  const plain = get_advance_widths(font.fontName, font.style, font.weight, font_default(font.fontName, font.style, font.weight), Uint16Array.from(gids))
  return Array.from(gids, (_, i) => Math.round(plain[i]! / 2))
}

// A field's font carries every glyph its character map reaches, so what a viewer types shows. Past this many (a CJK
// font, megabytes whole) it carries Latin, and other characters typed show only where the document drew them
export const MAX_FIELD_FONT_GLYPHS = 4_096
const EVERY = [[0x20, 0xD7FF], [0xE000, 0x2FFFF]] as const
const LATIN = [[0x20, 0x7E], [0xA0, 0x17F], [0x2010, 0x203A], [0x20AC, 0x20AC]] as const

function mappedGlyphs(font: DocFont, ranges: readonly (readonly [number, number])[]): Map<number, number> {
  const glyphs = new Map<number, number>()
  for (const [lo, hi] of ranges) {
    for (let at = lo; at <= hi; at += 4096) {
      const cps = Array.from({ length: Math.min(hi, at + 4095) - at + 1 }, (_, i) => at + i)
      const gids = get_glyph_ids(String.fromCodePoint(...cps), font.fontName, font.style, font.weight)
      gids.forEach((gid, i) => { if (gid && !glyphs.has(gid)) glyphs.set(gid, cps[i]!) })
    }
  }
  return glyphs
}

function addFieldGlyphs(ctx: InternalCtx, font: DocFont): void {
  let glyphs = mappedGlyphs(font, EVERY)
  if (glyphs.size > MAX_FIELD_FONT_GLYPHS) {
    glyphs = mappedGlyphs(font, LATIN)
    ctx.report.warn('limit-reached', `Form fields in ${font.fontName} carry only its Latin characters, as it has more than ` +
      `${MAX_FIELD_FONT_GLYPHS.toLocaleString('en-US')} glyphs to embed whole: other characters typed into a field ` +
      'show only where the document already uses them.')
  }
  for (const [gid, cp] of glyphs) {
    font.glyphIds.add(gid)
    if (!font.glyphToUnicode.has(gid)) font.glyphToUnicode.set(gid, [cp])
  }
}

function embedFont(ctx: InternalCtx, font: DocFont): void {
  if (font.forFields) addFieldGlyphs(ctx, font)
  const gids   = new Uint16Array([...font.glyphIds].sort((a, b) => a - b))
  const result = subset_font_full(font.fontName, font.style, font.weight, font.variations, gids, true)

  if (!result) return
  const { fontBytes, glyphMap, isCff, ascender, descender, capHeight, bbox, flags, italicAngle } = result
  const fontName = `${subsetTag(font.id, gids)}+${result.fontName}`

  const rawAdvs  = get_advance_widths(font.fontName, font.style, font.weight, font.variations, gids)
  const widths: [number, number][] = Array.from(gids, (gid, i) => [gid, rawAdvs[i]!] as [number, number])

  const fontTableId = ctx.newObject()
  // a CFF-flavored OpenType file is labeled as one; a bare CFF table as CIDFontType0C
  ctx.putStream(isCff ? `/Subtype /${asciiTag(fontBytes, 0) === 'OTTO' ? 'OpenType' : 'CIDFontType0C'}` : `/Length1 ${fontBytes.length}`, fontBytes, true)
  ctx.out('endobj')

  // every missing character shares .notdef, so mapping it would copy them all as the first one
  const unicode = new Map(font.glyphToUnicode)
  unicode.delete(0)
  const cmapId = ctx.newObject()
  ctx.putStream('', _te.encode(toUnicodeCmap(unicode)), true)
  ctx.out('endobj')

  let cidToGidId = 0
  if (!isCff) {
    const maxCid   = gids.length ? Math.max(...gids) : 0
    const mapBytes = new Uint8Array((maxCid + 1) * 2)
    for (const orig of gids) {
      writeU16BE(mapBytes, orig * 2, orig < glyphMap.length ? glyphMap[orig]! : 0)
    }
    cidToGidId = ctx.newObject()
    ctx.putStream('', mapBytes, true)
    ctx.out('endobj')
  }

  ctx.beginCapture()
  ctx.out('<<')
  ctx.out('/Type /FontDescriptor')
  ctx.out(`/FontName /${toPdfName(fontName)}`)
  ctx.out(`/${isCff ? 'FontFile3' : 'FontFile2'} ${fontTableId} 0 R`)
  ctx.out(`/FontBBox ${bboxToPdf(Array.from(bbox))}`)
  ctx.out(`/Flags ${flags}`)
  ctx.out(`/StemV ${stemV(font.weight)}`)
  ctx.out(`/ItalicAngle ${italicAngle}`)
  ctx.out(`/Ascent ${ascender}`)
  ctx.out(`/Descent ${descender}`)
  ctx.out(`/CapHeight ${capHeight}`)
  ctx.out('>>')
  const fontDescriptorId = ctx.queueForObjStm(ctx.endCapture())

  // One writing mode's CIDFont and Type0 pair, both sharing the descriptor, program and CIDToGIDMap. Each
  // gives the program's widths as /W, which PDF/A holds a font dictionary to; vertical metrics are /W2 and /DW2
  const w = `/W ${widthsToPdf(widths)}`
  const putPair = (cmap: 'Identity-H' | 'Identity-V', metrics: string): number => {
    ctx.beginCapture()
    ctx.out('<<')
    ctx.out('/Type /Font')
    ctx.out(`/BaseFont /${toPdfName(fontName)}`)
    ctx.out(`/FontDescriptor ${fontDescriptorId} 0 R`)
    ctx.out(metrics)
    if (!isCff) ctx.out(`/CIDToGIDMap ${cidToGidId} 0 R`)
    ctx.out('/DW 1000')
    ctx.out(`/Subtype ${isCff ? '/CIDFontType0' : '/CIDFontType2'}`)
    ctx.out('/CIDSystemInfo')
    ctx.out('<<')
    ctx.out('/Supplement 0')
    ctx.out('/Registry (Adobe)')
    ctx.out('/Ordering (Identity)')
    ctx.out('>>')
    ctx.out('>>')
    const descendantId = ctx.queueForObjStm(ctx.endCapture())

    ctx.beginCapture()
    ctx.out('<<')
    ctx.out('/Type /Font')
    ctx.out('/Subtype /Type0')
    ctx.out(`/ToUnicode ${cmapId} 0 R`)
    // a CIDFontType0's Type0 is named after the CIDFont and the CMap (ISO 32000-2 9.7.6.1)
    ctx.out(`/BaseFont /${toPdfName(isCff ? `${fontName}-${cmap}` : fontName)}`)
    ctx.out(`/Encoding /${cmap}`)
    ctx.out(`/DescendantFonts [${descendantId} 0 R]`)
    ctx.out('>>')
    return ctx.queueForObjStm(ctx.endCapture())
  }

  font.objectNumber = putPair('Identity-H', w)

  // Identity-V: a glyph's vertical origin is uprightOrigins' at the ascender; every glyph used is in /W2, so /DW2
  // applies to none
  if (font.usedVertically) {
    const v1x = uprightOrigins(font, gids)
    const w2 = Array.from(gids, (gid, i): [number, number, number, number] =>
      [gid, -get_vertical_advance(font.fontName, font.style, font.weight, font.variations, gid), v1x[i]!, ascender])
    font.verticalObjectNumber = putPair('Identity-V', `${w}\n/W2 ${w2ToPdf(w2)}\n/DW2 [${ascender} -1000]`)
  }
}

// The dominant vertical stem, which readers synthesize bold from and preflight flags at 0: estimated from the weight
// (88 regular, 166 bold), as the outlines aren't measured
function stemV(weight: number): number {
  const w = Number.isFinite(weight) && weight > 0 ? weight : 400
  return Math.round(50 + (w / 65) ** 2)
}

export function putFonts(ctx: InternalCtx): void {
  for (const font of ctx.fonts) {
    if (ctx.usedFonts.has(font.id)) embedFont(ctx, font)
  }
}
