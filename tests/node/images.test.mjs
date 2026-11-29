// Images: PNG and JPEG parsing, the decoders' caps and the raster budget, and placement
import zlib from 'node:zlib'
import { readPdf } from '../helpers/pdfread.mjs'
import { png, u32 } from '../helpers/fontkit.mjs'

// fontkit's png() is one solid RGBA image; these need other color types, chunks and data
const chunk = (type, data) => {
  const td = Buffer.concat([Buffer.from(type, 'latin1'), Buffer.from(data)])
  return Buffer.concat([Buffer.from(u32(data.length)), td, Buffer.from(u32(zlib.crc32(td)))])
}
// a PNG of its IHDR fields and the chunks between IHDR and IEND
const pngOf = ([width, height, depth, type, interlace = 0], ...chunks) => {
  const ihdr = Buffer.from([...u32(width), ...u32(height), depth, type, 0, 0, interlace])
  return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), ...chunks, chunk('IEND', Buffer.alloc(0))]))
}
const idat = raw => chunk('IDAT', zlib.deflateSync(raw))

// the lengths of every typed array of this kind constructed while fn runs
function allocations(type, fn) {
  const sizes = [], real = globalThis[type]
  globalThis[type] = new Proxy(real, { construct: (T, args) => { const a = new T(...args); sizes.push(a.length); return a } })
  try { fn() } finally { globalThis[type] = real }
  return sizes
}

export default async function ({ test, eq, ok, load }) {
  const { parseImage } = await load('src/images/parse.ts')
  const { applyToPDF } = await load('tests/helpers/entry.ts')

  test('S-07: a PNG past the pixel cap is refused before its buffers are allocated', () => {
    const bomb = pngOf([8000, 8000, 8, 2], idat(Buffer.alloc(64)))
    let parsed
    const sizes = allocations('Uint8Array', () => { parsed = parseImage(bomb) })
    ok(parsed === null, 'parseImage refuses it')
    ok(sizes.every(n => n < 1 << 20), `allocated a ${Math.max(...sizes)}-byte buffer`)
  })

  // the inflater's caps: an IDAT past its pixels' size fails in their buffer, a profile past 4 MiB is dropped, its
  // buffer bounded too
  const pixels = idat(Buffer.alloc(10 * 31))
  const iccp = n => { const p = Buffer.alloc(n); p.write('RGB ', 16, 'latin1'); return chunk('iCCP', Buffer.concat([Buffer.from('p\0\0'), zlib.deflateSync(p)])) }
  test('S-07: an IDAT inflating past its pixels is refused, nothing allocated for the rest', () => {
    let parsed
    const sizes = allocations('Uint8Array', () => { parsed = parseImage(pngOf([10, 10, 8, 2], idat(Buffer.alloc(50 << 20)))) })
    ok(parsed === null, 'parseImage refuses it')
    ok(sizes.every(n => n < 1 << 20), `allocated a ${Math.max(...sizes)}-byte buffer`)
  })
  test('S-07: an iCCP profile inflating past 4 MiB is dropped, the image kept, its buffer bounded', () => {
    let parsed
    const sizes = allocations('Uint8Array', () => { parsed = parseImage(pngOf([10, 10, 8, 2], iccp(64 << 20), pixels)) })
    ok(parsed !== null && parsed.icc === null, 'the image parses without the profile')
    ok(sizes.every(n => n <= 12 << 20), `allocated a ${Math.max(...sizes)}-byte buffer`)
    ok(parseImage(pngOf([10, 10, 8, 2], iccp((4 << 20) + 1), pixels)).icc === null, 'a profile a byte past the cap is dropped')
    eq(parseImage(pngOf([10, 10, 8, 2], iccp(4 << 20), pixels)).icc.length, 4 << 20)
  })

  test('H-13: big-endian reads and writes round-trip, and EXIF orientation reads in either byte order', async () => {
    const { readU16BE, readU32BE, writeU16BE, writeU32BE } = await load('src/shared/bytes.ts')
    const b = new Uint8Array(6)
    writeU32BE(b, 0, 0xDEADBEEF); writeU16BE(b, 4, 0xCAFE)
    eq(Buffer.from(b).toString('hex'), 'deadbeefcafe')
    eq([readU32BE(b, 0), readU16BE(b, 4)].join(), [0xDEADBEEF, 0xCAFE].join())
    // one IFD0 entry: orientation (0x0112), SHORT, 6
    const be = [0x4D, 0x4D, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0]
    const le = [0x49, 0x49, 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0]
    const exifSof = [0xFF, 0xC0, 0, 17, 8, 0, 4, 0, 6, 3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1]
    const jpeg = tiff => {
      const body = [...Buffer.from('Exif\0\0', 'latin1'), ...tiff]
      return new Uint8Array([0xFF, 0xD8, 0xFF, 0xE1, (body.length + 2) >> 8, (body.length + 2) & 255, ...body, ...exifSof])
    }
    eq(JSON.stringify([be, le].map(t => { const p = parseImage(jpeg(t)); return [p.orientation, p.width, p.height] })), '[[6,6,4],[6,6,4]]')
  })

  test('H-14: bytes join in order, and image data split over IDAT chunks reads as one chunk', async () => {
    const { concatBytes } = await load('src/shared/bytes.ts')
    eq([...concatBytes([Uint8Array.of(1, 2), new Uint8Array(0), Uint8Array.of(3)])].join(), '1,2,3')
    // the image data split over three IDAT chunks reads as the one chunk does
    const data = zlib.deflateSync(Buffer.from([0, 255, 0, 0, 0, 255, 0, 0, 0, 0, 255, 9, 9, 9]))
    const split = parts => parseImage(pngOf([2, 2, 8, 2], ...parts.map(p => chunk('IDAT', p))))
    const show = p => Object.entries(p).map(([k, v]) => `${k}:${v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v}`).join(' ')
    const one = split([data]), three = split([data.subarray(0, 5), data.subarray(5, 9), data.subarray(9)])
    ok(one !== null && show(three) === show(one), `${show(one)} / ${three && show(three)}`)
  })

  test('H-V04: a PNG chunk is found only before the image data, and IHDR needs its 13 bytes', async () => {
    const { findChunk, hasIhdr } = await load('src/images/pngchunks.ts')
    const file = pngOf([1, 1, 8, 3], chunk('PLTE', [1, 2, 3]), idat(Buffer.from([0, 0])), chunk('tRNS', [0]))
    eq([...findChunk(file, 'PLTE')].join(), '1,2,3')
    ok(findChunk(file, 'tRNS') === null, 'a tRNS after IDAT is not a palette alpha')
    ok(hasIhdr(file) && !hasIhdr(file.subarray(0, 32)), 'IHDR needs its 13 data bytes')
  })

  test('D-V06: encoded and browser-decoded images share one placement: cached, tagged, with alpha and blend', () => {
    const src = new Uint8Array(png(2, 2)), raw = { width: 2, height: 2, colorSpace: 'DeviceRGB', data: new Uint8Array(12).fill(200), smask: null }
    const placed = { x: 10, y: 10, w: 20, h: 20, opacity: 0.5, blend: 'multiply', mcid: 0, structTag: 'Figure' }
    const cmds = [{ type: 'image', page: 1, src, format: 'png', ...placed }, { type: 'image', page: 1, src, format: 'png', ...placed, mcid: 1 },
      { type: 'raw-image', page: 1, raw, ...placed, mcid: 2 }, { type: 'raw-image', page: 1, raw, ...placed, w: 0.001, mcid: 3 }]
    const doc = readPdf(applyToPDF(cmds, { config: { size: 'A4' }, security: null }))
    const lines = doc.getPage(1).content().split('\n').filter(l => / (BDC|gs|Do)$|^EMC$/.test(l))
    eq(lines.join(' | '), ['/Figure << /MCID 0 >> BDC | /GS0 gs | /Im0 Do | /GS1 gs | EMC', '/Figure << /MCID 1 >> BDC | /GS0 gs | /Im0 Do | /GS1 gs | EMC',
      '/Figure << /MCID 2 >> BDC | /GS0 gs | /Im1 Do | /GS1 gs | EMC'].join(' | '))
  })

  test('O3-23: the spent-budget warning names color bitmap glyphs, which draw their outline instead', async () => {
    const { RasterBudget } = await load('src/capture/raster/canvaspaint.ts')
    const warns = [], warn = console.warn
    console.warn = (...a) => warns.push(a.join(' '))
    try {
      const budget = new RasterBudget()
      budget.left = 0
      budget.take(1)
      budget.take(1)
    } finally { console.warn = warn }
    ok(warns.length === 1 && /color bitmap glyphs draw their outline/.test(warns[0]), warns.join('\n'))
  })
}
