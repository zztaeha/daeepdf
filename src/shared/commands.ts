import type { Affine } from './affine.js'
import type { Color, Gradient, BorderRadius, Corner, BoxShadow } from './color.js'
import type { RawImage } from '../images/decode.js'

export interface TextCommand {
  type:           'text'
  page:           number
  text:           string
  x:              number
  y:              number
  font:           string
  style:          string
  weight:         number
  size:           number
  color:          Color
  maxWidth:       number
  opacity?:       number
  letterSpacing?: number
  wordSpacing?:   number
  direction?:     'ltr' | 'rtl'
  // the direction bidi-override, U+202D or U+202E forces, whatever its characters' own
  bidi?:          'ltr' | 'rtl'
  // tan of a synthetic oblique angle: italic asked for, but the face has no slant to give it
  skew?:          number
  // what a reader copies where the glyphs drawn stand for other characters (synthesized small capitals)
  copiedText?:    string
  // pt above and below the baseline as Chrome lays the text out, which a clip culls it by
  ascent?:        number
  descent?:       number
  // synthetic bold: bold asked for, but the face has none
  bold?:          boolean
  // "wght" 700, "opsz" 16, as font-variation-settings lists them, clamped to the font's axes
  variations?:    string
  // OpenType features as font-feature-settings lists them ("tnum", "liga" 0)
  features?:      string
  // -webkit-text-stroke: PDF text render mode 2 with the fill, 1 where the fill is transparent
  stroke?:        Color
  strokeWidth?:   number
  strokeOnly?:    boolean
  // the stroke's alpha where it differs from opacity, which is the fill's
  strokeOpacity?: number
  blend?:         string
  // drawn down a column by PdfDoc.text_vertical: x is then the column's middle, y its top (not a baseline) and
  // maxWidth its width
  vertical?:      boolean
  // the marked-content ID and structure type tying the run to its element; none when untagged, or outside every
  // tagged ancestor (aria-hidden, role=presentation)
  mcid?:          number
  structTag?:     string
  // drawn again where its glyphs reach this page from another, as Chrome prints it: an artifact
  spill?:         boolean
}

export function parseVariations(list: string): Map<string, number> {
  const out = new Map<string, number>()
  for (const m of list.matchAll(/(?:^|,)\s*(["']?)(\S{4})\1\s+(-?[\d.]+(?:e-?\d+)?)\s*(?=,|$)/g)) {
    const v = Number(m[3])
    if (Number.isFinite(v)) out.set(m[2]!, v)
  }
  return out
}

// the only schemes a link annotation may carry; a #fragment jumps within the document instead
export const LINK_SCHEMES = /^(https?|mailto|tel):/i

// Every raster fallback is 3 px per pt (216 dpi): at 2 (144 dpi) vector logos look soft in print
export const RASTER_SCALE = 3

export interface LinkCommand {
  type:   'link'
  page:   number
  x:      number
  y:      number
  w:      number
  h:      number
  href:   string
  // the AnnotRef key placing it in its structure element, when tagged
  structAnnot?: number
  // the link's accessible description (/Contents), written for tagged output
  contents?:    string
}

export interface GradientTile { x: number; y: number; w: number; h: number; stepX: number; stepY: number }

export interface RectCommand {
  type:         'rect'
  page:         number
  x:            number
  y:            number
  w:            number
  h:            number
  fill?:        Color | null
  gradient?:    Gradient
  tile?:        GradientTile
  stroke?:      Color | null
  strokeWidth?: number
  // dashed and dotted draw as a dashed stroke, not border_ring's fill: the only way a dash can follow a rounded corner
  strokeStyle?: 'solid' | 'dashed' | 'dotted'
  radius?:      BorderRadius
  shadow?:      BoxShadow[]
  opacity?:     number
  blend?:       string
}

export interface LineCommand {
  type:       'line'
  page:       number
  x1:         number
  y1:         number
  x2:         number
  y2:         number
  width:      number
  color:      Color
  lineStyle?: 'solid' | 'dashed' | 'dotted' | 'wavy'
  opacity?:   number
  blend?:     string
}

// 'm' starts a subpath and 'h' closes it, so a stroke joins its ends; points in pt, container-relative
export interface PathSeg {
  op:   'm' | 'l' | 'c' | 'h'
  args: number[]
}

// x and y alternate in every segment's args
export function translateOps(ops: PathSeg[], dx: number, dy: number): PathSeg[] {
  return ops.map(seg => ({ op: seg.op, args: seg.args.map((v, i) => v + (i % 2 ? dy : dx)) }))
}

// control points included
export function opsBounds(ops: PathSeg[]): { x: number; y: number; w: number; h: number } {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const seg of ops) {
    for (let i = 0; i + 1 < seg.args.length; i += 2) {
      const px = seg.args[i]!, py = seg.args[i + 1]!
      minX = Math.min(minX, px); maxX = Math.max(maxX, px)
      minY = Math.min(minY, py); maxY = Math.max(maxY, py)
    }
  }
  if (!Number.isFinite(minX)) return { x: 0, y: 0, w: 0, h: 0 }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
}

export interface ClipCommand {
  type:    'clip-push' | 'clip-pop'
  page:    number
  x?:      number
  y?:      number
  w?:      number
  h?:      number
  radius?: BorderRadius | undefined
  // a clip-path polygon() or path(), in place of the (rounded) rect
  path?:    PathSeg[]
  evenOdd?: boolean
}

export interface ImageCommand {
  type:     'image'
  page:     number
  src:      Uint8Array
  format:   'png' | 'jpg' | 'svg'
  x:        number
  y:        number
  w:        number
  h:        number
  opacity?: number
  blend?:   string
  mcid?:      number
  structTag?: string
}

// pixels the browser decoded, for formats the engine doesn't parse
export interface RawImageCommand {
  type:     'raw-image'
  page:     number
  raw:      RawImage
  x:        number
  y:        number
  w:        number
  h:        number
  opacity?: number
  blend?:   string
  mcid?:      number
  structTag?: string
}

// matrix: a cm. css and origin: a CSS transform and its origin (pt, y down), made a cm by the writer, which knows the
// page height it flips against
export interface TransformCommand {
  type:    'transform-push' | 'transform-pop'
  page:    number
  matrix?: number[]
  css?:    Affine
  origin?: [number, number]
}

// both field and widget in one object; its value is also drawn into an appearance stream, so it prints in a viewer
// without forms
export interface FieldCommand {
  type:      'field'
  page:      number
  x:         number
  y:         number
  w:         number
  h:         number
  fieldType: 'Tx' | 'Btn' | 'Ch'
  name:      string
  font:      string
  style:     string
  weight:    number
  size:      number
  color:     Color
  value?:    string   // Tx: the typed text. Ch: the selected <option>'s value or text
  checked?:  boolean  // Btn: each radio is a field of its own, as groups aren't modeled
  options?:  string[] // Ch: the <option> list as displayed, in DOM order
  exportValues?: string[] // Ch: each option's value, when any differs from its text
  selected?: number[] // Ch: a multi-select's chosen options, by index
  flags?:    number   // /Ff bits: multiline, password, combo, multi-select
  display?:  string   // drawn instead of value: a password's bullets, a select's option text
  blank?:    boolean  // paints nothing (transparent text, appearance: none); a Tx's /DA still names its font
  structAnnot?: number // as LinkCommand's
  tooltip?:  string   // the control's accessible name (/TU), written for tagged output
  flat?:     boolean  // drawn into the page as it shows, with no field to fill
  mcid?:     number   // a flat field's marked content, as a TextCommand's
  structTag?: string
}

// an SVG shape svgvector.ts resolved to page pt, y down; an SVG it can't draw whole is an ImageCommand instead
export interface PathCommand {
  type:         'path'
  page:         number
  ops:          PathSeg[]
  evenOdd?:     boolean
  fill?:        Color
  stroke?:      Color
  strokeWidth?: number
  dashArray?:   number[]
  dashOffset?:  number
  lineCap?:     number
  lineJoin?:    number
  // a miter join's limit where it isn't PDF's and canvas's 10 (SVG's is 4)
  miterLimit?:  number
  gradient?:    Gradient
  gradientBox?: { x: number; y: number; w: number; h: number }
  opacity?:     number
  // the stroke's alpha where it differs from opacity, which is the fill's
  strokeOpacity?: number
  blend?:       string
  mcid?:        number
  structTag?:   string
}

// drawn once as a Form XObject and shown dy pt down on each page with one of these, so a drawing repeated on many
// pages is written once; it holds no annotations
export interface FormCommand {
  type:       'form'
  page:       number
  dy:         number
  commands:   DrawCommand[]
  // an isolated transparency group: what it draws blends only within it, composited as one with its opacity and blend
  group?:     boolean
  opacity?:   number | undefined
  blend?:     string | undefined
  mcid?:      number
  structTag?: string
}

// Tagged PDF: a header or footer group is one pagination artifact, outside the reading order
export interface ArtifactCommand {
  type:     'artifact-push' | 'artifact-pop'
  page:     number
  subtype?: 'Header' | 'Footer'
}

export type DrawCommand =
  | TextCommand
  | RectCommand
  | LineCommand
  | ClipCommand
  | LinkCommand
  | ImageCommand
  | RawImageCommand
  | TransformCommand
  | FieldCommand
  | PathCommand
  | FormCommand
  | ArtifactCommand

export interface ResolvedRadius { tl: Corner; tr: Corner; br: Corner; bl: Corner }

export function resolveRadius(r: BorderRadius | undefined): ResolvedRadius {
  const a = r?.all ?? 0
  const c = (x?: Corner): Corner => x ? { h: x.h, v: x.v } : { h: a, v: a }
  return { tl: c(r?.topLeft), tr: c(r?.topRight), br: c(r?.bottomRight), bl: c(r?.bottomLeft) }
}

// CSS squares a corner when either radius is zero
export function rounds(c: Corner): boolean {
  return c.h > 0 && c.v > 0
}

export function anyRadius(rr: ResolvedRadius): boolean {
  return rounds(rr.tl) || rounds(rr.tr) || rounds(rr.br) || rounds(rr.bl)
}

// a rounded corner grows with the spread or offset; a square one stays square, as growing a zero radius would round it
export function growCorner(c: Corner, by: number): Corner {
  return rounds(c) ? { h: Math.max(0, c.h + by), v: Math.max(0, c.v + by) } : { h: 0, v: 0 }
}

export function growRadius(rr: ResolvedRadius, by: number): ResolvedRadius {
  return { tl: growCorner(rr.tl, by), tr: growCorner(rr.tr, by), br: growCorner(rr.br, by), bl: growCorner(rr.bl, by) }
}

// paint-order's listed parts first, then the rest in fill, stroke, markers order
export function strokeBeforeFill(order: string): boolean {
  const parts = order.trim() === 'normal' ? [] : order.trim().split(/\s+/)
  const all = [...parts, ...['fill', 'stroke', 'markers'].filter(p => !parts.includes(p))]
  return all.indexOf('stroke') < all.indexOf('fill')
}

// A dashed or dotted stroke `length` pt long in Blink's StrokeData geometry: its dash sizes, dots round past 3 px and
// inset half a width, gaps stretched so an open stroke starts and ends on a dash. null: too short for dashes, so solid
export function dashPattern(style: 'dashed' | 'dotted', width: number, length: number, closed = false): { dash: number[]; round: boolean; inset: number } | null {
  const px = width * 96 / 72
  const bestGap = (dash: number, gap: number) => {
    const fewest = Math.floor((closed ? length : length + gap) / (dash + gap)), gaps = (n: number) => closed ? n : n - 1
    const loose = (length - fewest * dash) / gaps(fewest), tight = (length - (fewest + 1) * dash) / gaps(fewest + 1)
    const best = tight <= 0 || Math.abs(loose - gap) < Math.abs(tight - gap) ? loose : tight
    // one dash alone has no gap to divide by: a gap of `length` puts the next past the end
    return Number.isFinite(best) ? best : length
  }
  if (style === 'dashed' || px <= 3) {
    const dash = style === 'dotted' ? width : width * (px >= 3 ? 2 : 3), gap = style === 'dotted' ? width : width * (px >= 3 ? 1 : 2)
    return length <= dash * 2 ? null : { dash: [dash, bestGap(dash, gap)], round: false, inset: 0 }
  }
  const inset = closed ? 0 : width / 2
  return { dash: [0, length < width * 2 ? width * 2 : bestGap(width, width) + width], round: true, inset }
}

// Blink's wave (MakeWave in decoration_line_painter.cc) for a line `width` pt thick, in pt: its wavelength and how far
// its cubics' control points sit off the centerline, each set in whole CSS px from the thickness, at least 1px
function wave(width: number): { length: number; cpd: number } {
  const t = Math.max(1, width * 4 / 3)
  return { length: (1 + 2 * Math.round(2 * t + 0.5)) * 0.75, cpd: (0.5 + Math.round(3 * t + 0.5)) * 0.75 }
}

// How far a wavy line's centerline reaches either side of it: its cubics' apex, √3/6 of their control point distance
export function waveReach(width: number): number {
  return wave(width).cpd * Math.sqrt(3) / 6
}

// as Blink draws it: a cubic per wavelength from the start, bending right of the line first, overrunning both ends for
// waveClip; only those over `box` are drawn, as letter-spacing can make a line pages long, coarser past `reach` pt
export function wavePath(x1: number, y1: number, x2: number, y2: number, width: number, box: readonly [number, number, number, number], reach: number): PathSeg[] {
  const len = Math.hypot(x2 - x1, y2 - y1), { length, cpd } = wave(width)
  const [dx, dy] = [(x2 - x1) / len, (y2 - y1) / len], [bx0, by0, bx1, by1] = box
  const along = [[bx0, by0], [bx1, by0], [bx0, by1], [bx1, by1]].map(([x, y]) => (x! - x1) * dx + (y! - y1) * dy)
  const i0 = Math.max(-1, Math.floor(Math.min(...along) / length) - 1), i1 = Math.min(Math.ceil(len / length), Math.ceil(Math.max(...along) / length) + 1)
  if (!(len > 0 && i1 > i0)) return []
  const at = (s: number, o: number): [number, number] => [x1 + s * dx - o * dy, y1 + s * dy + o * dx]
  const stride = Math.ceil((i1 - i0) * length / reach)
  const ops: PathSeg[] = [{ op: 'm', args: at(i0 * length, 0) }]
  for (let i = i0; i < i1; i += stride) {
    const s = i * length, w = Math.min(stride, i1 - i) * length
    ops.push({ op: 'c', args: [...at(s + w / 2, cpd), ...at(s + w / 2, -cpd), ...at(s + w, 0)] })
  }
  return ops
}

export function waveClip(x1: number, y1: number, x2: number, y2: number, width: number): PathSeg[] {
  const len = Math.hypot(x2 - x1, y2 - y1), r = waveReach(width) + width
  const [nx, ny] = [-(y2 - y1) / len * r, (x2 - x1) / len * r]
  return [{ op: 'm', args: [x1 + nx, y1 + ny] }, { op: 'l', args: [x2 + nx, y2 + ny] }, { op: 'l', args: [x2 - nx, y2 - ny] },
    { op: 'l', args: [x1 - nx, y1 - ny] }, { op: 'h', args: [] }]
}

// each corner a quarter ellipse, by Ramanujan's approximation
export function roundedRectLength(w: number, h: number, r: ResolvedRadius): number {
  const quarter = ({ h: a, v: b }: Corner) => Math.PI / 4 * (3 * (a + b) - Math.sqrt((3 * a + b) * (a + 3 * b)))
  return 2 * (w + h) + [r.tl, r.tr, r.br, r.bl].reduce((sum, c) => sum + quarter(c) - c.h - c.v, 0)
}

// A quarter circle's bezier handles, as a fraction of its radius (per axis for an ellipse)
export const KAPPA = 0.5523

// the one rounded-rect path, so a border and a clip at the same radius share their curves: y down, clockwise from the
// top left, a corner with either radius 0 square
export function roundedRectOps(x: number, y: number, w: number, h: number, r: ResolvedRadius): PathSeg[] {
  const K = KAPPA, sq = (c: Corner) => rounds(c) ? c : null
  const tl = sq(r.tl), tr = sq(r.tr), br = sq(r.br), bl = sq(r.bl)
  const ops: PathSeg[] = [{ op: 'm', args: [x + (tl?.h ?? 0), y] }, { op: 'l', args: [x + w - (tr?.h ?? 0), y] }]
  if (tr) ops.push({ op: 'c', args: [x + w - tr.h + tr.h * K, y, x + w, y + tr.v - tr.v * K, x + w, y + tr.v] })
  ops.push({ op: 'l', args: [x + w, y + h - (br?.v ?? 0)] })
  if (br) ops.push({ op: 'c', args: [x + w, y + h - br.v + br.v * K, x + w - br.h + br.h * K, y + h, x + w - br.h, y + h] })
  ops.push({ op: 'l', args: [x + (bl?.h ?? 0), y + h] })
  if (bl) ops.push({ op: 'c', args: [x + bl.h - bl.h * K, y + h, x, y + h - bl.v + bl.v * K, x, y + h - bl.v] })
  ops.push({ op: 'l', args: [x, y + (tl?.v ?? 0)] })
  if (tl) ops.push({ op: 'c', args: [x, y + tl.v - tl.v * K, x + tl.h - tl.h * K, y, x + tl.h, y] })
  return ops
}

export function quadToCubic(x0: number, y0: number, qx: number, qy: number, x: number, y: number): [number, number, number, number, number, number] {
  return [x0 + 2 / 3 * (qx - x0), y0 + 2 / 3 * (qy - y0), x + 2 / 3 * (qx - x), y + 2 / 3 * (qy - y), x, y]
}
