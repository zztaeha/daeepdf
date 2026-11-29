import { readU32BE, asciiTag } from '../shared/bytes.js'

// IHDR comes first, with room for its 13 data bytes: the one check every PNG reader here makes
export function hasIhdr(b: Uint8Array): boolean {
  return b.length >= 33 && b[12] === 0x49 && b[13] === 0x48 && b[14] === 0x44 && b[15] === 0x52
}

// visit returns true to stop: it found what it needed, or reached a chunk it mustn't look past
export function forEachChunk(b: Uint8Array, visit: (type: string, data: Uint8Array) => boolean | void): void {
  if (!hasIhdr(b)) return
  const ihdrLen = readU32BE(b, 8)
  let pos = 8 + 4 + 4 + ihdrLen + 4
  while (pos + 8 <= b.length) {
    const clen = readU32BE(b, pos)
    const type = asciiTag(b, pos + 4)
    const dend = pos + 8 + clen
    if (dend > b.length) return
    if (visit(type, b.subarray(pos + 8, dend))) return
    pos = dend + 4
  }
}

// only chunks ahead of the image data
export function findChunk(b: Uint8Array, type: string): Uint8Array | null {
  let found: Uint8Array | null = null
  forEachChunk(b, (t, data) => {
    if (t === type) { found = data; return true }
    return t === 'IDAT' || t === 'IEND'
  })
  return found
}
