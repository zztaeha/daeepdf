// The renderer names a font by family and style, the engine by handle, so the face registry lives here

import { noteColorFont, forgetColorFont } from './colorfonts.js'
import { parseVariations } from '../shared/index.js'

export interface ShapedRun {
  glyphs: Uint16Array
  advances: Float64Array
  clusters: Uint32Array
  // each glyph's offset from its pen, in thousandths of the em, y up: where a mark sits over or under its letter
  xOffsets: Float64Array
  yOffsets: Float64Array
}

export interface GlyphBitmap {
  png: Uint8Array
  ppem: number
  originX: number
  originY: number
}

export interface SubsetFontResult {
  fontBytes: Uint8Array
  glyphMap: Uint16Array
  isCff: boolean
  ascender: number
  descender: number
  capHeight: number
  bbox: [number, number, number, number]
  flags: number
  italicAngle: number
  fontName: string
}

// A variable font's axis, in user units (fvar's)
export interface FontAxis { tag: string; min: number; def: number; max: number }

interface Exports {
  memory: WebAssembly.Memory
  arg_buffer(len: number): number
  out_ptr(): number
  out_len(): number
  err_ptr(): number
  err_len(): number
  open(): number
  close(): number
  has_glyph(): number
  glyph_ids(): number
  shape(): number
  advance_widths(): number
  vertical_advance(): number
  underline_thickness(): number
  colr_layers(): number
  glyph_bitmap(): number
  measure_width(): number
  subset(): number
  feature_tags(): number
}

const OK = 0
const FAILED = 1

const utf8 = new TextEncoder()
const decoder = new TextDecoder()

// Mirrors engine/src/lib.rs: little-endian throughout, a u32 length or count before every variable part.
class Writer {
  #parts: Uint8Array[] = []
  #len = 0

  #push(part: Uint8Array): void {
    this.#parts.push(part)
    this.#len += part.length
  }

  u32(v: number): Writer {
    const b = new Uint8Array(4)
    new DataView(b.buffer).setUint32(0, v >>> 0, true)
    this.#push(b)
    return this
  }

  f64(v: number): Writer {
    const b = new Uint8Array(8)
    new DataView(b.buffer).setFloat64(0, v, true)
    this.#push(b)
    return this
  }

  bytes(v: Uint8Array): Writer {
    this.u32(v.length)
    this.#push(v)
    return this
  }

  string(v: string): Writer {
    return this.bytes(utf8.encode(v))
  }

  u16s(v: ArrayLike<number>): Writer {
    this.u32(v.length)
    const a = new Uint16Array(v.length)
    a.set(v)
    this.#push(new Uint8Array(a.buffer))
    return this
  }

  finish(): Uint8Array {
    const out = new Uint8Array(this.#len)
    let at = 0
    for (const p of this.#parts) {
      out.set(p, at)
      at += p.length
    }
    return out
  }
}

class Reader {
  #view: DataView
  #bytes: Uint8Array
  #at = 0

  constructor(source: Uint8Array) {
    this.#bytes = source
    this.#view = new DataView(source.buffer, source.byteOffset, source.byteLength)
  }

  u32(): number {
    const v = this.#view.getUint32(this.#at, true)
    this.#at += 4
    return v
  }

  f64(): number {
    const v = this.#view.getFloat64(this.#at, true)
    this.#at += 8
    return v
  }

  bytes(): Uint8Array {
    const n = this.u32()
    const v = this.#bytes.slice(this.#at, this.#at + n)
    this.#at += n
    return v
  }

  string(): string {
    return decoder.decode(this.bytes())
  }

  u16s(): Uint16Array {
    const n = this.u32()
    const v = new Uint16Array(n)
    for (let i = 0; i < n; i++) v[i] = this.#view.getUint16(this.#at + i * 2, true)
    this.#at += n * 2
    return v
  }

  u32s(): Uint32Array {
    const n = this.u32()
    const v = new Uint32Array(n)
    for (let i = 0; i < n; i++) v[i] = this.#view.getUint32(this.#at + i * 4, true)
    this.#at += n * 4
    return v
  }

  f64s(): Float64Array {
    const n = this.u32()
    const v = new Float64Array(n)
    for (let i = 0; i < n; i++) v[i] = this.#view.getFloat64(this.#at + i * 8, true)
    this.#at += n * 8
    return v
  }
}

let wasm: Exports | null = null

function engine(): Exports {
  if (!wasm) throw new Error('daegun: initEngine() has not finished')
  return wasm
}

// Any call can grow linear memory, which detaches views taken before it, so each access re-reads
// the buffer. The buffer pointer is claimed on its own line for the same reason.
function bytes(): Uint8Array {
  return new Uint8Array(engine().memory.buffer)
}

// A trap aborts the engine with its state still borrowed, so every later call would trap too: the instance and its
// fonts go, and the next initEngine starts afresh
function entered<T>(run: () => T): T {
  try {
    return run()
  } catch (e) {
    for (const name of families.keys()) forgetColorFont(name)
    families.clear()
    opened.clear()
    wasm = null
    loading = null
    throw e
  }
}

function call(fn: () => number, args: Writer): Reader | null {
  const x = engine()
  const blob = args.finish()
  const at = entered(() => x.arg_buffer(blob.length))
  if (!at) throw new Error(`daegun: no room for ${blob.length} bytes of arguments`)
  bytes().set(blob, at)

  const status = entered(fn)
  if (status === FAILED) {
    const e = x.err_ptr()
    throw new Error(decoder.decode(bytes().slice(e, e + x.err_len())))
  }
  if (status !== OK) return null

  const o = x.out_ptr()
  return new Reader(bytes().slice(o, o + x.out_len()))
}

export type InitInput = BufferSource | Response | Promise<Response>

let loading: Promise<void> | null = null

// Concurrent callers share one instantiation: a second instance would replace the first and
// drop every font already registered on it. A failed load clears the way for a retry.
export default function initEngine(source?: InitInput): Promise<void> {
  if (wasm) return Promise.resolve()
  loading ??= (async () => {
    const from = source ?? new URL('./daegun.wasm', import.meta.url)
    const streaming = from instanceof URL || from instanceof Response || from instanceof Promise
    const instantiated = streaming
      ? await WebAssembly.instantiateStreaming(from instanceof URL ? fetch(from) : from, {})
      : await WebAssembly.instantiate(from, {})
    wasm = instantiated.instance.exports as unknown as Exports
  })().catch(e => { loading = null; throw e })
  return loading
}

interface Face {
  handle: number
  style: string
  // OS/2 usWeightClass; a variable face also answers anywhere in its wght range
  weight: number
  axes: FontAxis[]
  // the bytes and collection index it was opened from, and how many families hold it
  source: Uint8Array
  index: number
  users: number
}

// By lowercased family name, each family's faces sorted by style, then weight
const families = new Map<string, Face[]>()
// One engine font per bytes and collection index, however many families name it: fonts.ts hands every
// caller of a URL the same bytes, so a header's @font-face on every page opens its font once
const opened = new Map<Uint8Array, Face[]>()

const order = (a: string | number, b: string | number) => a < b ? -1 : a > b ? 1 : 0

function register(name: string, font: Uint8Array, index: number): boolean {
  const key = name.toLowerCase()
  const faces = families.get(key) ?? []
  let face = opened.get(font)?.find(f => f.index === index)
  if (face && faces.includes(face)) return false
  if (!face) {
    const r = call(() => engine().open(), new Writer().bytes(font).u32(index))!
    const handle = r.u32(), style = r.string(), weight = r.u32(), axes: FontAxis[] = []
    for (let n = r.u32(); n > 0; n--) axes.push({ tag: decoder.decode(r.bytes()), min: r.f64(), def: r.f64(), max: r.f64() })
    face = { handle, style, weight, axes, source: font, index, users: 0 }
    opened.set(font, [...opened.get(font) ?? [], face])
  }
  // the same style and weight again replaces the face, as a reloaded @font-face does
  const { style, weight } = face
  const old = faces.findIndex(f => f.style === style && f.weight === weight)
  if (old >= 0) release(faces.splice(old, 1)[0]!)
  face.users++
  faces.push(face)
  faces.sort((a, b) => order(a.style, b.style) || order(a.weight, b.weight))
  families.set(key, faces)
  return true
}

function release(face: Face): void {
  if (--face.users) return
  call(() => engine().close(), new Writer().u32(face.handle))
  const rest = opened.get(face.source)!.filter(f => f !== face)
  if (rest.length) opened.set(face.source, rest)
  else opened.delete(face.source)
}

function pick(name: string, style: string, weight: number): Face | null {
  const faces = families.get(name.toLowerCase())
  if (!faces) return null
  const styled = faces.filter(f => f.style === style.toLowerCase())
  let best: Face | null = null, bestDistance = Infinity
  for (const f of styled.length ? styled : faces) {
    const wght = f.axes.find(a => a.tag === 'wght')
    const distance = wght ? Math.max(wght.min - weight, weight - wght.max, 0) : Math.abs(weight - f.weight)
    if (distance < bestDistance) {
      best = f
      bestDistance = distance
    }
  }
  return best
}

export function register_font_raw(name: string, raw_bytes: Uint8Array): void {
  if (register(name, raw_bytes, 0xFFFFFFFF)) noteColorFont(name, raw_bytes)
}

export function register_font_ttc(name: string, ttc_bytes: Uint8Array, index: number): void {
  if (register(name, ttc_bytes, index)) noteColorFont(name, ttc_bytes, index)
}

export function unregister_fonts(names: string[]): void {
  for (const name of names) {
    for (const face of families.get(name.toLowerCase()) ?? []) release(face)
    families.delete(name.toLowerCase())
    forgetColorFont(name)
  }
}

// "name:style", lowercased, one per face: the shape and casing the renderer parses
export function list_registered_fonts(prefix = ''): string[] {
  const out: string[] = []
  for (const name of [...families.keys()].filter(n => n.startsWith(prefix)).sort(order)) {
    for (const f of families.get(name)!) out.push(`${name}:${f.style}`)
  }
  return out
}

export function font_face(font_name: string, style: string, weight: number): { weight: number; italic: boolean; axes: FontAxis[] } | null {
  const face = pick(font_name, style, weight)
  return face && { weight: face.weight, italic: face.style === 'italic', axes: face.axes }
}

// One spelling per location, so it keys an instance; '' for a static face
export function font_variations(font_name: string, style: string, weight: number, variations: string): string {
  const face = pick(font_name, style, weight)
  if (!face?.axes.length) return ''
  const asked = parseVariations(variations)
  return face.axes.flatMap(a => {
    const v = asked.get(a.tag)
    return v === undefined ? [] : [`"${a.tag}" ${+Math.min(a.max, Math.max(a.min, v)).toFixed(3)}`]
  }).join(', ')
}

export function font_default(font_name: string, style: string, weight: number): string {
  return pick(font_name, style, weight)?.axes.map(a => `"${a.tag}" ${a.def}`).join(', ') ?? ''
}

// per face and script tag ('' for the one shaping falls back to), read once
const offered = new WeakMap<Face, Map<string, Set<string>>>()
export function font_features(font_name: string, style: string, weight: number, script: string): Set<string> {
  const face = pick(font_name, style, weight)
  if (!face) return new Set()
  let byScript = offered.get(face)
  if (!byScript) offered.set(face, byScript = new Map())
  let tags = byScript.get(script)
  if (!tags) byScript.set(script, tags = new Set(call(() => engine().feature_tags(), new Writer().u32(face.handle).string(script))!.string().split(' ').filter(Boolean)))
  return tags
}

// Calls that take no weight answer from the regular-weight face.
export function font_has_glyph(font_name: string, style: string, codepoint: number): boolean {
  const face = pick(font_name, style, 400)
  if (!face) return false
  return call(() => engine().has_glyph(), new Writer().u32(face.handle).u32(codepoint))!.u32() !== 0
}

export function get_glyph_ids(text: string, font_name: string, style: string, weight: number): Uint16Array {
  const face = pick(font_name, style, weight)
  if (!face) return new Uint16Array(0)
  return call(() => engine().glyph_ids(), new Writer().u32(face.handle).string(text))!.u16s()
}

// the weight's location, then `variations`, so a "wght" among them wins, as font-variation-settings does
const at = (weight: number, variations: string) => variations ? `"wght" ${weight}, ${variations}` : `"wght" ${weight}`

// The engine's flag for a bidi override's direction; 0 follows the characters
const forced = (direction?: 'ltr' | 'rtl') => direction === 'rtl' ? 2 : direction === 'ltr' ? 4 : 0

// features: as font-feature-settings lists them ("tnum", "liga" 0)
export function shape_text(
  text: string, font_name: string, style: string, weight: number, variations: string, vertical: boolean, features = '',
  direction?: 'ltr' | 'rtl',
): ShapedRun | null {
  const face = pick(font_name, style, weight)
  if (!face) return null
  const r = call(() => engine().shape(),
    new Writer().u32(face.handle).string(text).string(at(weight, variations)).u32(vertical ? 1 : forced(direction)).string(features))
  if (!r) return null
  return { glyphs: r.u16s(), advances: r.f64s(), clusters: r.u32s(), xOffsets: r.f64s(), yOffsets: r.f64s() }
}

export function get_advance_widths(
  font_name: string, style: string, weight: number, variations: string, glyph_ids: Uint16Array,
): Float64Array {
  const face = pick(font_name, style, weight)
  if (!face) return new Float64Array(0)
  return call(() => engine().advance_widths(),
    new Writer().u32(face.handle).string(at(weight, variations)).u16s(glyph_ids))!.f64s()
}

// vmtx's advance, else the height from the font's descender to its ascender.
export function get_vertical_advance(
  font_name: string, style: string, weight: number, variations: string, gid: number,
): number {
  const face = pick(font_name, style, weight)
  if (!face) return 0
  return call(() => engine().vertical_advance(),
    new Writer().u32(face.handle).string(at(weight, variations)).u32(gid))!.f64()
}

// in thousandths of an em; null for a font without one
export function get_underline_thickness(font_name: string, style: string, weight: number, variations: string): number | null {
  const face = pick(font_name, style, weight)
  if (!face) return null
  const v = call(() => engine().underline_thickness(), new Writer().u32(face.handle).string(at(weight, variations)))!.f64()
  return v < 0 ? null : v
}

// Six values per layer, flat, as PdfDoc unpacks them
export function get_colr_layers(font_name: string, style: string, gid: number): Uint32Array {
  const face = pick(font_name, style, 400)
  if (!face) return new Uint32Array(0)
  const r = call(() => engine().colr_layers(), new Writer().u32(face.handle).u32(gid))
  if (!r) return new Uint32Array(0)
  const n = r.u32()
  const out = new Uint32Array(n * 6)
  for (let i = 0; i < n * 6; i++) out[i] = r.u32()
  return out
}

// originX/originY: the image's bottom-left corner, in pixels at its ppem from the glyph origin, y up.
export function get_glyph_bitmap(
  font_name: string, style: string, gid: number, target_ppem: number,
): GlyphBitmap | null {
  const face = pick(font_name, style, 400)
  if (!face) return null
  const r = call(() => engine().glyph_bitmap(),
    new Writer().u32(face.handle).u32(gid).u32(target_ppem))
  if (!r) return null
  return { ppem: r.u32(), originX: r.f64(), originY: r.f64(), png: r.bytes() }
}

export function measure_string_width(
  text: string, font_name: string, style: string, weight: number, variations: string, font_size: number, features = '',
  direction?: 'ltr' | 'rtl',
): number {
  const face = pick(font_name, style, weight)
  if (!face) return 0
  return call(() => engine().measure_width(),
    new Writer().u32(face.handle).string(text).string(at(weight, variations)).f64(font_size).string(features).u32(forced(direction)))!.f64()
}

// forPdf: only the tables a PDF reads, and CFF in place of CFF2; otherwise the font a browser draws with
export function subset_font_full(
  font_name: string, style: string, weight: number, variations: string, glyph_ids: Uint16Array, forPdf = false,
): SubsetFontResult | null {
  const face = pick(font_name, style, weight)
  if (!face) return null
  const r = call(() => engine().subset(),
    new Writer().u32(face.handle).string(at(weight, variations)).u16s(glyph_ids).u32(forPdf ? 1 : 0))
  if (!r) return null
  const fontBytes = r.bytes()
  const glyphMap = r.u16s()
  const isCff = r.u32() !== 0
  const ascender = r.f64()
  const descender = r.f64()
  const capHeight = r.f64()
  const bbox: [number, number, number, number] = [r.f64(), r.f64(), r.f64(), r.f64()]
  const flags = r.u32()
  const italicAngle = r.f64()
  const fontName = r.string()
  return { fontBytes, glyphMap, isCff, ascender, descender, capHeight, bbox, flags, italicAngle, fontName }
}
