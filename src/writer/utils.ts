import type { InternalCtx } from './types.js'
import type { StructNode } from '../shared/index.js'

export const _te = new TextEncoder()

// Every number the document writes passes through here: `toFixed` writes NaN and Infinity as is and goes
// exponential past 1e21, none a PDF number, and a reader silently drops the operator that holds one.
const PDF_NUMBER_LIMIT = 1e15

export function fmtNum(n: number, digits: number): string {
  if (!Number.isFinite(n)) return '0'
  const clamped = Math.max(-PDF_NUMBER_LIMIT, Math.min(PDF_NUMBER_LIMIT, n))
  return clamped.toFixed(digits).replace(/\.?0+$/, '').replace(/^-0$/, '0')
}

export function hpf(n: number): string {
  return fmtNum(n, 3)
}

// Three decimals: at two, a box and text in the same subtle shade can encode to visibly different
// grays (1/255 is about 0.004)
export function encodeColor(r: number, g: number, b: number, isStroke: boolean): string {
  const opG = isStroke ? 'G' : 'g'
  const opC = isStroke ? 'RG' : 'rg'
  const fmt = (v: number) => fmtNum(v / 255, 3)
  if (r === g && g === b) return `${fmt(r)} ${opG}`
  return `${fmt(r)} ${fmt(g)} ${fmt(b)} ${opC}`
}

// A name's regular characters are 0x21-0x7E but the delimiters and '#'; any other byte of its UTF-8 is written #XX
const NAME_DELIMITERS = '()<>[]{}/%#'

export function toPdfName(s: string): string {
  let out = ''
  for (const byte of _te.encode(s)) {
    const c = String.fromCharCode(byte)
    if (byte < 0x21 || byte > 0x7E || NAME_DELIMITERS.includes(c)) {
      out += '#' + byte.toString(16).toUpperCase().padStart(2, '0')
    } else {
      out += c
    }
  }
  return out
}

// An end-of-line inside a literal string reads back as one LF, so a raw CR or CRLF would change the value
export function pdfEscape(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
          .replace(/\r/g, '\\r').replace(/\n/g, '\\n')
}

// A text string is PDFDocEncoding, which ASCII is as it stands, or UTF-16BE after a BOM: the string's code units
export function textStringBytes(s: string): Uint8Array {
  if (/^[\x00-\x7F]*$/.test(s)) return _te.encode(s)
  const out = new Uint8Array(2 + s.length * 2)
  out[0] = 0xFE; out[1] = 0xFF
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    out[2 + i * 2] = c >> 8
    out[3 + i * 2] = c & 0xFF
  }
  return out
}

// /URI is an ASCII byte string, never UTF-16: any other byte of the address's UTF-8 is percent-encoded
export function uriString(s: string): string {
  let out = ''
  for (const b of _te.encode(s)) {
    out += (b < 0x21 || b > 0x7E)
      ? '%' + b.toString(16).toUpperCase().padStart(2, '0')
      : String.fromCharCode(b)
  }
  return out
}

// /W at the widths' own precision, as a reader's glyph box is the width: one rounded short reads letter-spaced text's
// gaps as word breaks where Chrome's print's, exact, read whole
export function widthsToPdf(widths: [number, number][]): string {
  let s = '['
  for (const [i, [cid, w]] of widths.entries()) {
    if (i > 0) s += ' '
    s += `${cid} [${hpf(w)}]`
  }
  return s + ']'
}

// /W2: [w1y v1x v1y] for each CID, in /W's list form
export function w2ToPdf(entries: [number, number, number, number][]): string {
  let s = '['
  for (const [i, [cid, w1y, v1x, v1y]] of entries.entries()) {
    if (i > 0) s += ' '
    s += `${cid} [${w1y} ${v1x} ${v1y}]`
  }
  return s + ']'
}

// a 1-based page number as a reference to its page object, clamped to the pages there are
export function pageRef(ctx: InternalCtx, page: number): string {
  return `${ctx.pageObjIds[Math.min(Math.max(0, page - 1), ctx.pageObjIds.length - 1)] ?? 0} 0 R`
}

// a destination's view: scrolled to y (from the page top), zoom unchanged
const xyz = (ctx: InternalCtx, y: number): string => `/XYZ null ${hpf(ctx.formatH - y)} null`

export function xyzDest(ctx: InternalCtx, page: number, y: number): string {
  return `[${pageRef(ctx, page)} ${xyz(ctx, y)}]`
}

// The element a destination names: its own if written, else what tagged content names there (PDF/UA-2 wants one
// always)
function structId(ctx: InternalCtx, page: number, y: number, struct: StructNode | undefined): number | undefined {
  const own = struct && ctx.structIds.get(struct)
  if (own) return own
  const near = ctx.landing?.(page, y)
  return near && ctx.structIds.get(near)
}

// The same spot named by its structure element (PDF 2.0); null when the document has none
export function structDest(ctx: InternalCtx, page: number, y: number, struct: StructNode | undefined): string | null {
  const id = structId(ctx, page, y, struct)
  return id ? `[${id} 0 R ${xyz(ctx, y)}]` : null
}

// A go-to action: the page destination, with the structure destination PDF 2.0 adds when the document has
// one; both take `view`, by default the spot y from the page top
export function goTo(ctx: InternalCtx, page: number, y: number, struct: StructNode | undefined, view = xyz(ctx, y)): string {
  const id = structId(ctx, page, y, struct)
  return `<< /S /GoTo /D [${pageRef(ctx, page)} ${view}]${id ? ` /SD [${id} 0 R ${view}]` : ''} >>`
}

export function bboxToPdf(bbox: number[]): string {
  return '[' + bbox.map(hpf).join(' ') + ']'
}

export const hex4 = (n: number): string => n.toString(16).padStart(4, '0')

// two ASCII digits a byte, written into one buffer: a string per byte would take up to 60 times the input
const HEX_DIGITS = _te.encode('0123456789abcdef')
export function bytesToHex(bytes: Uint8Array): string {
  const out = new Uint8Array(bytes.length * 2)
  for (let i = 0; i < bytes.length; i++) {
    out[i * 2] = HEX_DIGITS[bytes[i]! >> 4]!
    out[i * 2 + 1] = HEX_DIGITS[bytes[i]! & 15]!
  }
  return new TextDecoder().decode(out)
}

export function pdfDate(): string {
  const d = new Date()
  const p = (n: number, w = 2) => n.toString().padStart(w, '0')
  return `D:${d.getUTCFullYear()}${p(d.getUTCMonth()+1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}+00'00'`
}
