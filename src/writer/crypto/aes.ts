// AES (FIPS 197). The S-box is derived from its GF(2^8) definition, as a wrong byte in a typed-out table would hide
// until a known-answer test

import { readU32BE, writeU32BE } from '../../shared/bytes.js'

function gmul(a: number, b: number): number {
  let p = 0
  for (let i = 0; i < 8; i++) {
    if (b & 1) p ^= a
    const hi = a & 0x80
    a = (a << 1) & 0xff
    if (hi) a ^= 0x1b
    b >>= 1
  }
  return p
}

function gf256Inverse(a: number): number {
  if (a === 0) return 0
  for (let x = 1; x < 256; x++) if (gmul(a, x) === 1) return x
  return 0
}

function affineTransform(b: number): number {
  let out = 0
  for (let i = 0; i < 8; i++) {
    const bit = ((b >> i) & 1) ^ ((b >> ((i+4)%8)) & 1) ^ ((b >> ((i+5)%8)) & 1)
              ^ ((b >> ((i+6)%8)) & 1) ^ ((b >> ((i+7)%8)) & 1) ^ ((0x63 >> i) & 1)
    out |= bit << i
  }
  return out
}

const SBOX = new Uint8Array(256)
for (let i = 0; i < 256; i++) SBOX[i] = affineTransform(gf256Inverse(i))

const RCON = new Uint8Array(15)
{
  let r = 1
  for (let i = 1; i <= 14; i++) { RCON[i] = r; r = gmul(r, 2) }
}

const sbox = (b: number): number => SBOX[b & 0xff]!

function subWord(w: number): number {
  return (sbox(w >>> 24) << 24) | (sbox(w >>> 16) << 16)
       | (sbox(w >>> 8) << 8) | sbox(w)
}

function rotWord(w: number): number {
  return ((w << 8) | (w >>> 24)) >>> 0
}

// nk: the key's 32-bit words (4 or 8); nr: its rounds (10 or 14), as FIPS 197 names them
function keyExpansion(key: Uint8Array, nk: number, nr: number): Uint32Array {
  const nb = 4
  const w = new Uint32Array(nb * (nr + 1))
  const view = new DataView(key.buffer, key.byteOffset, key.byteLength)
  for (let i = 0; i < nk; i++) w[i] = view.getUint32(i * 4, false)
  for (let i = nk; i < w.length; i++) {
    let temp = w[i - 1]!
    if (i % nk === 0) {
      temp = (subWord(rotWord(temp)) ^ (RCON[i / nk]! << 24)) >>> 0
    } else if (nk > 6 && i % nk === 4) {
      temp = subWord(temp)
    }
    w[i] = (w[i - nk]! ^ temp) >>> 0
  }
  return w
}

// T-tables fold SubBytes, ShiftRows and MixColumns into four lookups per column: TE0[x] is
// the column (2·S[x], S[x], S[x], 3·S[x]) as a big-endian word, TE1..TE3 its byte rotations
const xtime = (b: number): number => ((b << 1) ^ (b & 0x80 ? 0x1b : 0)) & 0xff
const TE0 = new Uint32Array(256), TE1 = new Uint32Array(256), TE2 = new Uint32Array(256), TE3 = new Uint32Array(256)
for (let i = 0; i < 256; i++) {
  const s = SBOX[i]!, s2 = xtime(s)
  const t = ((s2 << 24) | (s << 16) | (s << 8) | (s2 ^ s)) >>> 0
  TE0[i] = t
  TE1[i] = ((t >>> 8) | (t << 24)) >>> 0
  TE2[i] = ((t >>> 16) | (t << 16)) >>> 0
  TE3[i] = ((t >>> 24) | (t << 8)) >>> 0
}


// in place, `s` as four big-endian column words (FIPS 197 §5.1)
function encryptWords(s: Uint32Array, w: Uint32Array, nr: number): void {
  let s0 = s[0]! ^ w[0]!, s1 = s[1]! ^ w[1]!, s2 = s[2]! ^ w[2]!, s3 = s[3]! ^ w[3]!
  let k = 4
  for (let round = 1; round < nr; round++, k += 4) {
    const t0 = TE0[s0 >>> 24]! ^ TE1[(s1 >>> 16) & 0xff]! ^ TE2[(s2 >>> 8) & 0xff]! ^ TE3[s3 & 0xff]! ^ w[k]!
    const t1 = TE0[s1 >>> 24]! ^ TE1[(s2 >>> 16) & 0xff]! ^ TE2[(s3 >>> 8) & 0xff]! ^ TE3[s0 & 0xff]! ^ w[k + 1]!
    const t2 = TE0[s2 >>> 24]! ^ TE1[(s3 >>> 16) & 0xff]! ^ TE2[(s0 >>> 8) & 0xff]! ^ TE3[s1 & 0xff]! ^ w[k + 2]!
    const t3 = TE0[s3 >>> 24]! ^ TE1[(s0 >>> 16) & 0xff]! ^ TE2[(s1 >>> 8) & 0xff]! ^ TE3[s2 & 0xff]! ^ w[k + 3]!
    s0 = t0; s1 = t1; s2 = t2; s3 = t3
  }
  s[0] = lastRound(s0, s1, s2, s3, w[k]!)
  s[1] = lastRound(s1, s2, s3, s0, w[k + 1]!)
  s[2] = lastRound(s2, s3, s0, s1, w[k + 2]!)
  s[3] = lastRound(s3, s0, s1, s2, w[k + 3]!)
}

// the final round: SubBytes and ShiftRows only, no MixColumns
function lastRound(a: number, b: number, c: number, d: number, rk: number): number {
  return (((SBOX[a >>> 24]! << 24) | (SBOX[(b >>> 16) & 0xff]! << 16) | (SBOX[(c >>> 8) & 0xff]! << 8) | SBOX[d & 0xff]!) ^ rk) >>> 0
}

// The schedule depends on the key alone, and callers encrypt many blocks under one, so it is cached by key identity
let cachedKey: Uint8Array | null = null
let cachedSchedule: Uint32Array | null = null
let cachedNr = 0

function scheduleFor(key: Uint8Array): { w: Uint32Array; nr: number } {
  if (cachedKey !== key) {
    const nk = key.length / 4
    cachedNr = nk + 6
    cachedSchedule = keyExpansion(key, nk, cachedNr)
    cachedKey = key
  }
  return { w: cachedSchedule!, nr: cachedNr }
}

// PKCS#7, as PDF's AES streams take it: a whole block of padding when the data already ends on one
function pkcs7Pad(data: Uint8Array): Uint8Array {
  const padLen = 16 - (data.length % 16)
  const out = new Uint8Array(data.length + padLen)
  out.set(data)
  out.fill(padLen, data.length)
  return out
}

export function aesCbcEncrypt(key: Uint8Array, iv: Uint8Array, data: Uint8Array, pad: boolean): Uint8Array {
  const input = pad ? pkcs7Pad(data) : data
  const out = new Uint8Array(input.length)
  const { w, nr } = scheduleFor(key)
  const s = new Uint32Array([readU32BE(iv, 0), readU32BE(iv, 4), readU32BE(iv, 8), readU32BE(iv, 12)])
  for (let off = 0; off + 16 <= input.length; off += 16) {
    for (let c = 0; c < 4; c++) s[c] = (s[c]! ^ readU32BE(input, off + c * 4)) >>> 0
    encryptWords(s, w, nr)
    for (let c = 0; c < 4; c++) writeU32BE(out, off + c * 4, s[c]!)
  }
  return out
}

// One block, ECB, no padding: the /Perms entry
export function aesEcbEncryptBlock(key: Uint8Array, block: Uint8Array): Uint8Array {
  const { w, nr } = scheduleFor(key)
  const s = new Uint32Array([readU32BE(block, 0), readU32BE(block, 4), readU32BE(block, 8), readU32BE(block, 12)])
  encryptWords(s, w, nr)
  const out = new Uint8Array(16)
  for (let c = 0; c < 4; c++) writeU32BE(out, c * 4, s[c]!)
  return out
}
