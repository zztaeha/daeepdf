// Big-endian, as PNG, JPEG, zlib, AES and PDF's xref streams store integers; callers check bounds first

export const readU16BE = (b: Uint8Array, o: number): number => (b[o]! << 8) | b[o + 1]!

export const readU32BE = (b: Uint8Array, o: number): number =>
  ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0

export function writeU16BE(b: Uint8Array, o: number, v: number): void {
  b[o] = (v >>> 8) & 0xFF; b[o + 1] = v & 0xFF
}

export function writeU32BE(b: Uint8Array, o: number, v: number): void {
  b[o] = (v >>> 24) & 0xFF; b[o + 1] = (v >>> 16) & 0xFF; b[o + 2] = (v >>> 8) & 0xFF; b[o + 3] = v & 0xFF
}

export function asciiTag(b: Uint8Array, o: number, n = 4): string {
  return o + n <= b.length ? String.fromCharCode(...b.subarray(o, o + n)) : ''
}

export function concatArrays<T extends Uint8Array | Uint16Array | Uint32Array | Float64Array>(make: new (length: number) => T, parts: readonly ArrayLike<number>[]): T {
  const out = new make(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) { out.set(p, at); at += p.length }
  return out
}

export const concatBytes = (parts: readonly Uint8Array[]): Uint8Array => concatArrays(Uint8Array, parts)

export function base64ToBytes(text: string): Uint8Array {
  const bin = atob(text), out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
