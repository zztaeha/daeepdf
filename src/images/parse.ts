import { unzlib, unzlibInto } from 'kokyu'
import type { ParsedImage } from '../shared/engine.js'
import { readU16BE, readU32BE, asciiTag, concatBytes } from '../shared/bytes.js'
import { findChunk, forEachChunk, hasIhdr } from './pngchunks.js'

// Image buffers grow with the pixel count, at worst ~16 bytes a pixel for a browser-decoded one
// (bitmap, canvas, ImageData, pixels, mask): 50 MP keeps one under ~800 MB and fits a page at 600 dpi
export const MAX_IMAGE_PIXELS = 50_000_000

// A JPEG passes through as DCT with its EXIF orientation, a plain PNG is inflated here with its alpha byte-exact; WebP,
// AVIF and what this refuses are decoded by the browser (decode.ts), other formats skipped (capture/images.ts)
export function parseImage(bytes: Uint8Array): ParsedImage | null {
  if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xD8) return parseJpeg(bytes)
  return parsePng(bytes)
}

// Per byte array (the renderer keeps one per image), since answering decodes a PNG
const native = new WeakMap<Uint8Array, boolean>()
export function parsesNatively(bytes: Uint8Array): boolean {
  let ok = native.get(bytes)
  if (ok === undefined) native.set(bytes, ok = parseImage(bytes) !== null)
  return ok
}

function matchAscii(b: Uint8Array, o: number, s: string): boolean {
  return asciiTag(b, o, s.length) === s
}

function isSofMarker(m: number): boolean {
  return m === 0xC0 || m === 0xC1 || m === 0xC2 || m === 0xC3 || m === 0xC5 || m === 0xC6 || m === 0xC7
      || m === 0xC9 || m === 0xCA || m === 0xCB || m === 0xCD || m === 0xCE || m === 0xCF
}

// The orientation tag (0x0112) in IFD0 of an Exif segment's TIFF structure, `tiff` starting at its byte-order mark
function exifOrientation(tiff: Uint8Array): number | null {
  let le: boolean
  if (tiff.length >= 2 && tiff[0] === 0x49 && tiff[1] === 0x49) le = true
  else if (tiff.length >= 2 && tiff[0] === 0x4D && tiff[1] === 0x4D) le = false
  else return null

  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength)
  const u16 = (o: number): number | null => o + 2 <= tiff.length ? view.getUint16(o, le) : null
  const u32 = (o: number): number | null => o + 4 <= tiff.length ? view.getUint32(o, le) : null

  if (u16(2) !== 42) return null
  const ifd0 = u32(4)
  if (ifd0 === null) return null
  const count = u16(ifd0)
  if (count === null) return null

  for (let e = 0; e < Math.min(count, 512); e++) {
    const entry = ifd0 + 2 + e * 12
    const tag = u16(entry)
    if (tag === null) return null
    if (tag === 0x0112) {
      const v = u16(entry + 8)
      return v !== null && v >= 1 && v <= 8 ? v : null
    }
  }
  return null
}

// An ICC profile is usable only when its color space has the image's channel count (ISO 15076-1, byte 16)
function matchingProfile(icc: Uint8Array | null, colorSpace: string): Uint8Array | null {
  if (!icc || icc.length < 132) return null
  const want = colorSpace === 'DeviceGray' ? 'GRAY' : colorSpace === 'DeviceCMYK' ? 'CMYK' : 'RGB '
  return matchAscii(icc, 16, want) ? icc : null
}

function parseJpeg(bytes: Uint8Array): ParsedImage | null {
  const dims = parseJpegDims(bytes)
  if (!dims) return null
  return {
    width: dims.width, height: dims.height, colorSpace: dims.colorSpace,
    data: bytes, smask: null, isJpeg: true,
    decodeInvert: dims.invert, orientation: dims.orientation,
    icc: matchingProfile(dims.icc, dims.colorSpace),
  }
}

function parseJpegDims(bytes: Uint8Array): {
  width: number; height: number
  colorSpace: 'DeviceGray' | 'DeviceRGB' | 'DeviceCMYK'
  invert: boolean; orientation: number; icc: Uint8Array | null
} | null {
  if (bytes.length < 4 || bytes[0] !== 0xFF || bytes[1] !== 0xD8) return null
  let i = 2
  let adobe = false
  let orientation = 1
  // APP2 "ICC_PROFILE": a profile split over numbered segments, joined in order
  const iccParts = new Map<number, Uint8Array>()
  let iccCount = 0
  const icc = (): Uint8Array | null => {
    if (!iccCount || iccParts.size !== iccCount) return null
    const parts = Array.from({ length: iccCount }, (_, k) => iccParts.get(k + 1))
    return parts.every((p): p is Uint8Array => p !== undefined) ? concatBytes(parts) : null
  }
  while (i + 3 < bytes.length) {
    if (bytes[i] !== 0xFF) return null
    // 0xFF fill bytes before a marker are legal padding – skip them
    while (i + 1 < bytes.length && bytes[i + 1] === 0xFF) i++
    if (i + 3 >= bytes.length) return null
    const marker = bytes[i + 1]!
    i += 2
    // standalone markers (no length field): EOI, RSTn, TEM
    if (marker === 0xD9 || (marker >= 0xD0 && marker <= 0xD7) || marker === 0x01) continue
    if (i + 1 >= bytes.length) return null
    const segLen = readU16BE(bytes, i)
    if (segLen < 2) return null
    // APP14 "Adobe": Adobe's encoders write CMYK and YCCK inverted, which a /Decode array flips back
    if (marker === 0xEE && matchAscii(bytes, i + 2, 'Adobe')) adobe = true
    // APP1 "Exif" – camera rotation lives in IFD0 tag 0x0112
    if (marker === 0xE1 && segLen >= 8 && matchAscii(bytes, i + 2, 'Exif\0\0')) {
      const o = exifOrientation(bytes.subarray(i + 8, Math.min(i + segLen, bytes.length)))
      if (o !== null) orientation = o
    }
    if (marker === 0xE2 && segLen >= 16 && matchAscii(bytes, i + 2, 'ICC_PROFILE\0')) {
      iccCount = bytes[i + 15]!
      iccParts.set(bytes[i + 14]!, bytes.subarray(i + 16, Math.min(i + segLen, bytes.length)))
    }
    if (isSofMarker(marker) && i + 8 < bytes.length) {
      const h = readU16BE(bytes, i + 3)
      const w = readU16BE(bytes, i + 5)
      const csByte = bytes[i + 7]!
      const colorSpace = csByte === 1 ? 'DeviceGray' : csByte === 4 ? 'DeviceCMYK' : 'DeviceRGB'
      return { width: w, height: h, colorSpace, invert: adobe && colorSpace === 'DeviceCMYK', orientation, icc: icc() }
    }
    if (i + segLen > bytes.length) return null
    i += segLen
  }
  return null
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

// A PLTE whose length isn't a multiple of 3 counts as absent, so the browser decodes the file
function readPlteChunk(b: Uint8Array): Uint8Array[] | null {
  const data = findChunk(b, 'PLTE')
  if (!data || data.length % 3 !== 0) return null
  const entries: Uint8Array[] = []
  for (let o = 0; o < data.length; o += 3) entries.push(data.subarray(o, o + 3))
  return entries
}

function collectIdat(b: Uint8Array): Uint8Array | null {
  const parts: Uint8Array[] = []
  forEachChunk(b, (type, data) => {
    if (type === 'IDAT') parts.push(data)
    return type === 'IEND'
  })
  return parts.length ? concatBytes(parts) : null
}

// The PNGs read here: 8-bit, non-interlaced gray or RGB, with or without alpha, and indexed. Any other gives null and
// the browser decodes it (decode.ts)
function pngHeader(bytes: Uint8Array) {
  const SIG = [137, 80, 78, 71, 13, 10, 26, 10]
  if (!hasIhdr(bytes) || SIG.some((v, k) => bytes[k] !== v)) return null

  const w = readU32BE(bytes, 16)
  const h = readU32BE(bytes, 20)
  if (w === 0 || h === 0) return null
  const bpc = bytes[24]
  const ct = bytes[25]
  if (bytes[28] !== 0) return null
  if (bpc !== 8) return null

  let chIn: number, chOut: number, colorSpace: 'DeviceGray' | 'DeviceRGB', hasAlpha: boolean
  if (ct === 0)      { chIn = 1; chOut = 1; colorSpace = 'DeviceGray'; hasAlpha = false }
  else if (ct === 2) { chIn = 3; chOut = 3; colorSpace = 'DeviceRGB';  hasAlpha = false }
  else if (ct === 3) { chIn = 1; chOut = 3; colorSpace = 'DeviceRGB';  hasAlpha = false }
  else if (ct === 4) { chIn = 2; chOut = 1; colorSpace = 'DeviceGray'; hasAlpha = true  }
  else if (ct === 6) { chIn = 4; chOut = 3; colorSpace = 'DeviceRGB';  hasAlpha = true  }
  else return null

  // tRNS on gray or RGB is a color key, which this path doesn't mask (and PNG forbids it beside an alpha channel);
  // on indexed color it is each entry's alpha, read below
  if (ct !== 3 && findChunk(bytes, 'tRNS')) return null

  let paletteRgb: Uint8Array[] | null = null
  let paletteAlpha: Uint8Array | null = null
  if (ct === 3) {
    paletteRgb = readPlteChunk(bytes)
    if (!paletteRgb || !paletteRgb.length) return null
    paletteAlpha = new Uint8Array(paletteRgb.length).fill(255)
    // tRNS gives the alpha of the palette's first entries; the rest stay opaque
    const trns = findChunk(bytes, 'tRNS')
    if (trns) {
      hasAlpha = false
      for (let idx = 0; idx < trns.length; idx++) {
        if (trns[idx] !== 255) hasAlpha = true
        if (idx < paletteAlpha.length) paletteAlpha[idx] = trns[idx]!
      }
    }
  }

  // IHDR's size is untrusted: it is capped before any buffer exists (a huge typed array crashes V8 outright)
  if (w * h > MAX_IMAGE_PIXELS) return null
  return { w, h, chIn, chOut, colorSpace, hasAlpha, paletteRgb, paletteAlpha }
}

export function pngPixels(bytes: Uint8Array): number {
  const head = pngHeader(bytes)
  return head ? head.w * head.h : 0
}

function parsePng(bytes: Uint8Array): ParsedImage | null {
  const head = pngHeader(bytes)
  const idat = head && collectIdat(bytes)
  if (!head || !idat || !idat.length) return null
  const { w, h, chIn, chOut, colorSpace, hasAlpha, paletteRgb, paletteAlpha } = head

  // `needed` is a hard limit: an IDAT inflating past it fails
  const stride = w * chIn
  const rowLen = stride + 1
  const needed = h * rowLen
  let raw: Uint8Array
  try { raw = unzlibInto(idat, new Uint8Array(needed)) } catch { return null }
  if (raw.length < needed) return null

  const pixels = new Uint8Array(w * h * chOut)
  let pixelsOff = 0
  const smask = hasAlpha ? new Uint8Array(w * h) : null
  let smaskOff = 0
  let prev = new Uint8Array(stride)
  let row  = new Uint8Array(stride)

  for (let r = 0; r < h; r++) {
    const base = r * rowLen
    const ft  = raw[base]
    const src = raw.subarray(base + 1, base + 1 + stride)
    if (ft === 0) {
      row.set(src)
    } else if (ft === 1) {
      for (let j = 0; j < stride; j++) {
        const a = j >= chIn ? row[j - chIn]! : 0
        row[j] = (src[j]! + a) & 0xFF
      }
    } else if (ft === 2) {
      for (let j = 0; j < stride; j++) row[j] = (src[j]! + prev[j]!) & 0xFF
    } else if (ft === 3) {
      for (let j = 0; j < stride; j++) {
        const a = j >= chIn ? row[j - chIn]! : 0
        row[j] = (src[j]! + ((a + prev[j]!) >> 1)) & 0xFF
      }
    } else if (ft === 4) {
      for (let j = 0; j < stride; j++) {
        const a = j >= chIn ? row[j - chIn]! : 0
        const c = j >= chIn ? prev[j - chIn]! : 0
        row[j] = (src[j]! + paethPredictor(a, prev[j]!, c)) & 0xFF
      }
    } else {
      row.set(src)
    }

    if (paletteRgb) {
      for (let j = 0; j < stride; j++) {
        const idx = row[j]!
        if (idx >= paletteRgb.length) return null // index beyond the palette – malformed, not guessable
        const rgb = paletteRgb[idx]!
        pixels[pixelsOff++] = rgb[0]!; pixels[pixelsOff++] = rgb[1]!; pixels[pixelsOff++] = rgb[2]!
        if (smask) smask[smaskOff++] = paletteAlpha![idx]!
      }
    } else if (chIn !== chOut) {
      for (let j = 0; j < stride; j += chIn) {
        for (let k = 0; k < chOut; k++) pixels[pixelsOff++] = row[j + k]!
        if (smask) smask[smaskOff++] = row[j + chIn - 1]!
      }
    } else {
      pixels.set(row, pixelsOff)
      pixelsOff += stride
    }

    const tmp = row; row = prev; prev = tmp
  }

  return { width: w, height: h, colorSpace, data: pixels, smask, isJpeg: false, decodeInvert: false, orientation: 1, icc: readIccp(bytes, colorSpace) }
}

// iCCP: a profile name, a NUL, a compression method (0), then the zlib-compressed profile;
// inflated under a cap no real profile comes near
function readIccp(b: Uint8Array, colorSpace: string): Uint8Array | null {
  const data = findChunk(b, 'iCCP')
  const nul = data ? data.indexOf(0) : -1
  if (!data || nul <= 0 || nul + 2 > data.length || data[nul + 1] !== 0) return null
  let icc: Uint8Array
  try { icc = unzlib(data.subarray(nul + 2), { maxSize: 4 * 1024 * 1024 }) } catch { return null }
  return matchingProfile(icc, colorSpace)
}
