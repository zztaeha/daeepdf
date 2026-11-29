// Font tables for tests, added to the suite font: the repo ships no font assets.
import zlib from 'node:zlib'

const u8 = v => [v & 255]
export const u16 = v => [v >> 8 & 255, v & 255]
const u24 = v => [v >> 16 & 255, v >> 8 & 255, v & 255]
export const u32 = v => [v >>> 24, v >> 16 & 255, v >> 8 & 255, v & 255]
const i32 = v => u32(v >>> 0)
const f2 = v => u16(Math.round(v * 16384) & 0xFFFF)
const words = vs => vs.flatMap(u16)

// The font's tables, each as [tag, bytes]
export function tablesOf(font) {
  const v = new DataView(font.buffer, font.byteOffset)
  return Array.from({ length: v.getUint16(4) }, (_, i) => {
    const o = 12 + i * 16, at = v.getUint32(o + 8)
    return [String.fromCharCode(...font.subarray(o, o + 4)), font.subarray(at, at + v.getUint32(o + 12))]
  })
}

// The font with tables added or replaced, and those in `drop` removed
export function withTables(font, add, drop = []) {
  const tables = tablesOf(font).filter(([tag]) => !(tag in add) && !drop.includes(tag))
  for (const [tag, data] of Object.entries(add)) tables.push([tag, data instanceof Uint8Array ? data : new Uint8Array(data)])
  tables.sort((a, b) => a[0] < b[0] ? -1 : 1)
  const size = 12 + tables.length * 16 + tables.reduce((n, [, d]) => n + ((d.length + 3) & ~3), 0)
  const out = new Uint8Array(size), v = new DataView(out.buffer)
  v.setUint32(0, 0x00010000); v.setUint16(4, tables.length)
  let at = 12 + tables.length * 16
  tables.forEach(([tag, data], i) => {
    for (let k = 0; k < 4; k++) out[12 + i * 16 + k] = tag.charCodeAt(k)
    v.setUint32(12 + i * 16 + 8, at); v.setUint32(12 + i * 16 + 12, data.length)
    out.set(data, at); at += (data.length + 3) & ~3
  })
  return out
}

// CPAL with one palette of [r, g, b, a] (0-255)
export function cpal(colors) {
  return [...u16(0), ...u16(colors.length), ...u16(1), ...u16(colors.length), ...u32(14), ...u16(0),
    ...colors.flatMap(([r, g, b, a]) => [b, g, r, a])]
}

// A paint and the subtables it points at, children after their parent (offsets are unsigned)
function paint(p) {
  const withChildren = (head, children) => {
    const out = [...head]
    for (const [at, child, size = 3] of children) {
      const off = out.length
      out.splice(at, size, ...(size === 3 ? u24(off) : u32(off)))
      for (const v of child) out.push(v)
    }
    return out
  }
  const line = (l, isVar) => [...u8(l.extend ?? 0), ...u16(l.stops.length),
    ...l.stops.flatMap(([off, pal, alpha, base]) => [...f2(off), ...u16(pal), ...f2(alpha), ...(isVar ? u32(base ?? 0xFFFFFFFF) : [])])]
  switch (p.format) {
    case 1: return [1, p.count, ...u32(p.first)]
    case 2: return [2, ...u16(p.palette), ...f2(p.alpha ?? 1)]
    case 3: return [3, ...u16(p.palette), ...f2(p.alpha ?? 1), ...u32(p.varBase)]
    case 4: return withChildren([4, 0, 0, 0, ...words(p.points)], [[1, line(p.line)]])
    case 6: return withChildren([6, 0, 0, 0, ...words(p.circles)], [[1, line(p.line)]])
    case 8: return withChildren([8, 0, 0, 0, ...words(p.center), ...f2(p.start / 180 - 1), ...f2(p.end / 180 - 1)], [[1, line(p.line)]])
    case 10: return withChildren([10, 0, 0, 0, ...u16(p.gid)], [[1, paint(p.paint)]])
    case 11: return [11, ...u16(p.gid)]
    case 12: return withChildren([12, 0, 0, 0, 0, 0, 0], [[1, paint(p.paint)], [4, p.matrix.flatMap(v => i32(Math.round(v * 65536)))]])
    case 14: return withChildren([14, 0, 0, 0, ...words(p.offset)], [[1, paint(p.paint)]])
    case 32: return withChildren([32, 0, 0, 0, p.mode, 0, 0, 0], [[1, paint(p.source)], [5, paint(p.backdrop)]])
  }
  throw new Error(`test encoder: paint format ${p.format}`)
}

// COLR v1: base gid -> paint, plus the LayerList, clip boxes [first, last, [x0, y0, x1, y1]] and an
// ItemVariationStore of regions (per axis [start, peak, end]) and one delta row per VarIndexBase + k
export function colrV1({ base, layers = [], clips = [], regions = [], deltas = [], axisCount = 0 }) {
  const entries = [...base].sort((a, b) => a[0] - b[0])
  const blob = (count, items, recordSize, record) => {
    const out = [...u32(count)]
    const bodies = items.map(paint)
    let at = 4 + count * recordSize
    items.forEach((_, i) => { out.push(...record(i, at)); at += bodies[i].length })
    return [...out, ...bodies.flat()]
  }
  const baseList = blob(entries.length, entries.map(e => e[1]), 6, (i, at) => [...u16(entries[i][0]), ...u32(at)])
  const layerList = blob(layers.length, layers, 4, (_, at) => u32(at))
  let clipList = []
  if (clips.length) {
    clipList = [1, ...u32(clips.length)]
    const boxesAt = 5 + clips.length * 7
    clips.forEach(([first, last], i) => clipList.push(...u16(first), ...u16(last), ...u24(boxesAt + i * 9)))
    for (const [, , box] of clips) clipList.push(1, ...words(box))
  }
  let store = []
  if (regions.length) {
    const regionList = [...u16(axisCount), ...u16(regions.length), ...regions.flatMap(r => r.flatMap(([s, p, e]) => [...f2(s), ...f2(p), ...f2(e)]))]
    const data = [...u16(deltas.length), ...u16(regions.length), ...u16(regions.length), ...regions.flatMap((_, i) => u16(i)), ...deltas.flatMap(row => row.flatMap(u16))]
    store = [...u16(1), ...u32(12), ...u16(1), ...u32(12 + regionList.length), ...regionList, ...data]
  }
  const head = 34
  const at = [head, head + baseList.length, head + baseList.length + layerList.length, head + baseList.length + layerList.length + clipList.length]
  return [...u16(1), ...u16(0), ...u32(0), ...u32(0), ...u16(0),
    ...u32(at[0]), ...u32(layers.length ? at[1] : 0), ...u32(clips.length ? at[2] : 0), ...u32(0), ...u32(regions.length ? at[3] : 0),
    ...baseList, ...layerList, ...clipList, ...store]
}

// A solid RGBA PNG
export function png(width, height, rgba = [255, 0, 0, 255]) {
  const chunk = (type, data) => {
    const td = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(8 + data.length + 4)
    out.writeUInt32BE(data.length); td.copy(out, 4); out.writeUInt32BE(zlib.crc32(td), 8 + data.length)
    return out
  }
  const rows = Buffer.from(Array.from({ length: height }, () => [0, ...Array.from({ length: width }, () => rgba).flat()]).flat())
  return [...Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', Buffer.from([...u32(width), ...u32(height), 8, 6, 0, 0, 0])), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])]
}

// sbix with one strike: gid's PNG, offset from the glyph origin to the image's bottom-left corner
export function sbix(numGlyphs, gid, ppem, image, offsetX, offsetY) {
  const glyph = [...u16(offsetX & 0xFFFF), ...u16(offsetY & 0xFFFF), ...Buffer.from('png '), ...image]
  const offsets = Array.from({ length: numGlyphs + 1 }, (_, g) => 4 + (numGlyphs + 1) * 4 + (g > gid ? glyph.length : 0))
  return [...u16(1), ...u16(1), ...u32(1), ...u32(12), ...u16(ppem), ...u16(72), ...offsets.flatMap(u32), ...glyph]
}

// The suite font as a static CFF2 font: its metrics, mapping and layout kept, its outlines replaced by
// a CFF2 table where each glyph in `boxes` is a rectangle [x, y, width, height] and the rest are empty
export function staticCff2(font, boxes) {
  const maxp = tablesOf(font).find(([t]) => t === 'maxp')[1], numGlyphs = maxp[4] << 8 | maxp[5]
  const num = v => v >= -107 && v <= 107 ? [v + 139] : [28, ...u16(v & 0xFFFF)]
  const charstrings = Array.from({ length: numGlyphs }, (_, g) => {
    if (!boxes[g]) return []
    const [x, y, w, h] = boxes[g]
    return [...num(x), ...num(y), 21, ...num(w), ...num(0), 5, ...num(0), ...num(h), 5, ...num(-w), ...num(0), 5]
  })
  const index = items => {
    const offsets = [1]
    for (const it of items) offsets.push(offsets.at(-1) + it.length)
    return [...u32(items.length), 4, ...offsets.flatMap(u32), ...items.flat()]
  }
  const int5 = v => [29, ...u32(v)]
  const top = 13, charstringsAt = 5 + top + 4, strings = index(charstrings)
  const fdArrayAt = charstringsAt + strings.length, fdArray = index([[...int5(2), ...int5(fdArrayAt + 24), 18]])
  const cff2 = [2, 0, 5, ...u16(top), ...int5(charstringsAt), 17, ...int5(fdArrayAt), 12, 36, ...u32(0), ...strings, ...fdArray, ...num(50), 10]
  const out = withTables(font, { CFF2: cff2 }, ['glyf', 'loca', 'gvar', 'fvar', 'avar', 'HVAR', 'MVAR', 'STAT', 'cvt ', 'fpgm', 'prep', 'gasp'])
  out.set([0x4F, 0x54, 0x54, 0x4F])
  return out
}

// The variation and layout tables that name a font's axes by index, which a font with other axes can't keep
const AXIS_TABLES = ['gvar', 'fvar', 'avar', 'HVAR', 'VVAR', 'MVAR', 'STAT', 'cvar', 'GDEF', 'GSUB', 'GPOS']

// The suite font as a static font, its variations gone
export const staticFont = font => withTables(font, {}, AXIS_TABLES)

// The glyph a BMP character maps to, by the font's format 4 cmap
export function glyphOf(font, char) {
  const cmap = tablesOf(font).find(([t]) => t === 'cmap')[1], v = new DataView(cmap.buffer, cmap.byteOffset)
  const code = char.codePointAt(0)
  for (let i = 0; i < v.getUint16(2); i++) {
    const at = v.getUint32(8 + i * 8)
    if (v.getUint16(at) !== 4) continue
    const segs = v.getUint16(at + 6) / 2, ends = at + 14, starts = ends + segs * 2 + 2, deltas = starts + segs * 2, ranges = deltas + segs * 2
    for (let s = 0; s < segs; s++) {
      if (code > v.getUint16(ends + s * 2) || code < v.getUint16(starts + s * 2)) continue
      const range = v.getUint16(ranges + s * 2)
      const g = range ? v.getUint16(ranges + s * 2 + range + (code - v.getUint16(starts + s * 2)) * 2) : code
      return (g + v.getInt16(deltas + s * 2)) & 0xFFFF
    }
  }
  return 0
}

// The font with a cmap of only its printable ASCII and acute accent, and each character of `extra` in the glyph of its
// stand-in ({ 'א': 'a' }): a script the font lacks, drawn in letters whose order shows
export function withCharacters(font, extra) {
  const map = new Map([...[...Array(95)].map((_, i) => String.fromCharCode(32 + i)), '́'].map(c => [c.codePointAt(0), glyphOf(font, c)]))
  for (const [c, as] of Object.entries(extra)) map.set(c.codePointAt(0), glyphOf(font, as))
  const cps = [...map.keys()].filter(cp => map.get(cp)).sort((a, b) => a - b), seg = cps.length + 1
  const range = 2 ** Math.floor(Math.log2(seg)) * 2
  const sub = words([4, 16 + seg * 8, 0, seg * 2, range, Math.log2(range / 2), seg * 2 - range,
    ...cps, 0xFFFF, 0, ...cps, 0xFFFF, ...cps.map(cp => (map.get(cp) - cp) & 0xFFFF), 1, ...Array(seg).fill(0)])
  return withTables(font, { cmap: [...words([0, 1, 3, 1]), ...u32(12), ...sub] })
}

// GSUB with only the width variants text-combine-upright tries, hwid, twid and qwid, each turning every digit into the
// glyph of its character in `to` ({ hwid: 'n', ... }), for DFLT and latn
export function widthVariants(font, to) {
  const tags = ['hwid', 'qwid', 'twid'], digits = [...'0123456789'].map(d => glyphOf(font, d)).sort((a, b) => a - b)
  const lang = [0, 0xFFFF, 3, 0, 1, 2], script = [4, 0, ...lang]
  const scripts = [...words([2]), ...[...'DFLT'].map(c => c.charCodeAt(0)), ...u16(14), ...[...'latn'].map(c => c.charCodeAt(0)), ...u16(14), ...words(script)]
  const features = [...u16(3), ...tags.flatMap((t, i) => [...[...t].map(c => c.charCodeAt(0)), ...u16(20 + i * 6)]), ...tags.flatMap((_, i) => words([0, 1, i]))]
  const size = 8 + 6 + 4 + 4 * digits.length
  const lookups = [...words([3, 8, 8 + size, 8 + 2 * size]), ...tags.flatMap(t => {
    const sub = glyphOf(font, to[t])
    return words([1, 0, 1, 8, 2, 6 + 2 * digits.length, digits.length, ...digits.map(() => sub), 1, digits.length, ...digits])
  })]
  return [...words([1, 0, 10, 10 + scripts.length, 10 + scripts.length + features.length]), ...scripts, ...features, ...lookups]
}

// The suite font with axes ([tag, min, default, max] each) in place of its own, under which only `char`'s advance
// varies: each of `deltas` ([peak per axis, units]) a region from the default to that peak, moving gvar's right phantom
// point. A simple glyph's points are its contours' (the suite font's A is one).
export function axisFont(font, char, axes, deltas) {
  const tables = Object.fromEntries(tablesOf(font))
  const numGlyphs = tables.maxp[4] << 8 | tables.maxp[5], gid = glyphOf(font, char)
  const head = new DataView(tables.head.buffer, tables.head.byteOffset), long = head.getInt16(50) === 1
  const loca = new DataView(tables.loca.buffer, tables.loca.byteOffset)
  const at = long ? loca.getUint32(gid * 4) : loca.getUint16(gid * 2) * 2
  const glyph = new DataView(tables.glyf.buffer, tables.glyf.byteOffset + at), contours = glyph.getInt16(0)
  if (contours < 1) throw new Error(`axisFont: ${char} is not a simple glyph`)
  const right = glyph.getUint16(10 + (contours - 1) * 2) + 1 + 1
  const fixed = v => i32(Math.round(v * 65536))
  const fvar = [...u16(1), ...u16(0), ...u16(16), ...u16(2), ...u16(axes.length), ...u16(20), ...u16(0), ...u16(axes.length * 4 + 4),
    ...axes.flatMap(([tag, min, def, max], i) => [...[...tag].map(c => c.charCodeAt(0)), ...fixed(min), ...fixed(def), ...fixed(max), ...u16(0), ...u16(256 + i)])]
  // each tuple: an embedded peak and its own point list, the right phantom point moved by its units along x
  const point = [1, 0, right]
  const delta = units => units >= -128 && units <= 127 ? [0, units & 255] : [0x40, ...u16(units & 0xFFFF)]
  const tuples = deltas.map(([peaks, units]) => ({ peaks, data: [...point, ...delta(units), 0x80] }))
  const headers = tuples.flatMap(t => [...u16(t.data.length), ...u16(0x8000 | 0x2000), ...t.peaks.flatMap(f2)])
  const data = [...u16(tuples.length), ...u16(4 + headers.length), ...headers, ...tuples.flatMap(t => t.data)]
  if (data.length % 2) data.push(0)
  const start = 20 + (numGlyphs + 1) * 4
  const offsets = Array.from({ length: numGlyphs + 1 }, (_, g) => g > gid ? data.length : 0)
  const gvar = [...u16(1), ...u16(0), ...u16(axes.length), ...u16(0), ...u32(start), ...u16(numGlyphs), ...u16(1), ...u32(start),
    ...offsets.flatMap(u32), ...data]
  return withTables(font, { fvar, gvar }, AXIS_TABLES)
}

// The font with a GSUB of single substitutions only, under DFLT and latn: each feature in `features` ({ tag: [[from,
// to], ...] } in characters) swapping one character's glyph for another's
export function withGsub(font, features) {
  const tags = Object.keys(features).sort()
  const lookups = tags.map(tag => {
    const pairs = features[tag].map(([a, b]) => [glyphOf(font, a), glyphOf(font, b)]).sort((x, y) => x[0] - y[0])
    const coverage = [...u16(1), ...u16(pairs.length), ...pairs.flatMap(([g]) => u16(g))]
    const single = [...u16(2), ...u16(6 + pairs.length * 2), ...u16(pairs.length), ...pairs.flatMap(([, g]) => u16(g)), ...coverage]
    return [...u16(1), ...u16(0), ...u16(1), ...u16(8), ...single]
  })
  const list = (items, head) => {
    let at = head.length + items.length * 2
    const offsets = items.map(it => { const o = at; at += it.length; return o })
    return [...head, ...offsets.flatMap(u16), ...items.flat()]
  }
  const lookupList = list(lookups, u16(lookups.length))
  const featureTables = tags.map((_, i) => [...u16(0), ...u16(1), ...u16(i)])
  let at = 2 + tags.length * 6
  const featureList = [...u16(tags.length), ...tags.flatMap((tag, i) => {
    const o = at; at += featureTables[i].length
    return [...[...tag].map(c => c.charCodeAt(0)), ...u16(o)]
  }), ...featureTables.flat()]
  const langSys = [...u16(0), ...u16(0xFFFF), ...u16(tags.length), ...tags.flatMap((_, i) => u16(i))]
  const script = [...u16(4), ...u16(0), ...langSys]
  const scriptList = [...u16(2), ...[...'DFLT'].map(c => c.charCodeAt(0)), ...u16(14), ...[...'latn'].map(c => c.charCodeAt(0)), ...u16(14), ...script]
  const gsub = [...u16(1), ...u16(0), ...u16(10), ...u16(10 + scriptList.length), ...u16(10 + scriptList.length + featureList.length),
    ...scriptList, ...featureList, ...lookupList]
  return withTables(font, { GSUB: gsub }, ['GDEF', 'GPOS'])
}

// An 8-bit palette PNG, every pixel half transparent through tRNS: a byte a pixel once inflated
export function palettePng(w, h) {
  const chunk = (type, data) => {
    const td = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(8 + data.length + 4)
    out.writeUInt32BE(data.length); td.copy(out, 4); out.writeUInt32BE(zlib.crc32(td), 8 + data.length)
    return out
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 3
  return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
    chunk('PLTE', Buffer.from([200, 30, 30])), chunk('tRNS', Buffer.from([128])),
    chunk('IDAT', zlib.deflateSync(Buffer.alloc(h * (1 + w)), { level: 9 })), chunk('IEND', Buffer.alloc(0))]))
}
