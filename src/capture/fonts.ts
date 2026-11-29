import { font_face, font_has_glyph, font_variations, get_glyph_ids, list_registered_fonts, subset_font_full } from '../daegun/index.js'
import { isColorFont } from '../daegun/colorfonts.js'
import { ExportReport, own, type FontRef } from '../shared/index.js'
import { PX_PER_PT, type FontBridgeMap } from './types.js'
import { zoomOf } from './css/css.js'

// One capture (a content walk, or a run of headers or footers) subsets at most this much font for SVG text and
// rasterized text, 16 MB inlined in SVGs as base64; past it that text draws in a fallback font
const MAX_SUBSET_BYTES = 12 << 20

// A registered font cut to the glyphs `text` needs, with the CSS style its face takes (a fontMap style can be any
// string), charged to the capture's `spent` bytes; null when the engine can't cut it, or past the cap (said once)
export function subsetForText(
  name: string, style: string, weight: number, variations: string, text: string, spent: { n: number }, report: ExportReport = new ExportReport(),
): { bytes: Uint8Array; style: 'italic' | 'normal' } | null {
  if (spent.n > MAX_SUBSET_BYTES) return null
  let bytes: Uint8Array
  try {
    const gids = get_glyph_ids([...new Set(text)].join(''), name, style, weight)
    const subset = subset_font_full(name, style, weight, variations, Uint16Array.from(new Set([0, ...gids])).sort())
    if (!subset) return null
    bytes = subset.fontBytes
  } catch { return null }
  if (spent.n + bytes.length > MAX_SUBSET_BYTES) {
    report.warn('limit-reached', `Fonts for SVG text and rasterized text reached the ${MAX_SUBSET_BYTES >> 20} MB limit – later such text draws in a fallback font.`)
    spent.n = Infinity
    return null
  }
  spent.n += bytes.length
  return { bytes, style: /italic|oblique/i.test(style) ? 'italic' : 'normal' }
}

// per (font, codepoint) glyph-coverage memo: a font's coverage never changes once registered, but fonts come
// and go with their templates, so this clears whenever a template registers its own
let _glyphCache = new Map<string, boolean>()

export function invalidateGlyphCache(): void {
  _glyphCache = new Map()
}

function hasGlyphCached(name: string, style: string, codepoint: number): boolean {
  const key = `${name}|${style}|${codepoint}`
  let hit = _glyphCache.get(key)
  if (hit === undefined) {
    hit = font_has_glyph(name, style, codepoint)
    _glyphCache.set(key, hit)
  }
  return hit
}

// The faces a capture may draw with, by lowercased CSS family; `prefix` makes a family the name the engine knows it by
export type FontRegistry = Map<string, string[]> & { prefix?: string }

// A template capture's own @font-face faces, which autoRegisterFonts registers under the template's scope id, so no
// other template's (an earlier export's, a header's) resolve; a capture outside any template has none
export function buildRegisteredFontMap(scope: string | undefined): FontRegistry {
  const prefix = scope ? `${scope}/` : ''
  const map: FontRegistry = Object.assign(new Map<string, string[]>(), { prefix })
  for (const entry of scope ? list_registered_fonts(prefix) : []) {
    const colon = entry.lastIndexOf(':')
    const family = entry.slice(prefix.length, colon)
    map.set(family, [...map.get(family) ?? [], entry.slice(colon + 1)])
  }
  return map
}

function cssWeightNum(w: string): number {
  if (w === 'bold')   return 700
  if (w === 'normal') return 400
  const n = parseInt(w, 10)
  return isNaN(n) ? 400 : n
}

function pickStyle(
  name:   string,
  weight: number,
  italic: boolean,
  reg:    FontRegistry,
): string | null {
  const styles = reg.get(name)
  if (!styles || !styles.length) return null
  if (styles.length === 1) return styles[0]!

  const isBold   = (x: string) => x.includes('bold') || x.includes('semi') || x.includes('medium') || x.includes('heavy')
  const isItalic = (x: string) => x.includes('italic') || x.includes('oblique')

  if (italic && weight >= 500) {
    const s = styles.find(x => isItalic(x) && isBold(x))
    if (s) return s
  }
  if (italic) {
    const s = styles.find(x => isItalic(x))
    if (s) return s
  }
  if (weight >= 500) {
    const s = styles.find(x => isBold(x) && !isItalic(x))
    if (s) return s
  } else {
    const s = styles.find(x => x === 'normal' || x === 'regular' || x === 'light' || x === 'thin')
    if (s) return s
  }
  // the engine names faces normal or italic and picks the weight itself, so an upright
  // request has to skip italic faces here or bold text prints slanted
  return (italic ? undefined : styles.find(x => !isItalic(x))) ?? styles[0]!
}

// A font the capture draws with, and the CSS family it was resolved from, whose @font-face rules laid the text out
export interface ResolvedFont extends FontRef { family: string }

function resolveOneFamily(
  fam:     string,
  weight:  number,
  italic:  boolean,
  fontMap: FontBridgeMap,
  reg:     FontRegistry,
): ResolvedFont | null {
  // an override may name one of the template's own families
  const override = own(fontMap, fam) ?? own(fontMap, fam.toLowerCase())
  if (override) {
    const name = reg.has(override.name.toLowerCase()) ? `${reg.prefix ?? ''}${override.name}` : override.name
    return { name, style: override.style, weight: override.weight, family: fam }
  }

  if (!fam || ['sans-serif','serif','monospace','system-ui','cursive','fantasy','math'].includes(fam.toLowerCase())) return null

  const lname = fam.toLowerCase()
  const style = pickStyle(lname, weight, italic, reg)
  return style !== null ? { name: `${reg.prefix ?? ''}${fam}`, style, weight, family: fam } : null
}

// A @font-face rule's descriptors that bear on how its face draws, each a range or null where the rule leaves it out
// (then the font's own, which clamps nothing); slopes are oblique angles, italic's 14
interface CssFace {
  family: string
  weight: Range | null
  stretch: Range | null
  slope: Range | null
  variations: string
  sizeAdjust: number
  // its size-adjust and metric overrides as declared ("size-adjust:90%;ascent-override:80%")
  metrics: string
  // the node whose stylesheet declares it; null for a face script added
  owner: Node | null
}
type Range = [number, number]

const METRICS = ['size-adjust', 'ascent-override', 'descent-override', 'line-gap-override']

const ITALIC_SLOPE = 14
const STRETCH: Record<string, number> = {
  'ultra-condensed': 50, 'extra-condensed': 62.5, condensed: 75, 'semi-condensed': 87.5,
  'semi-expanded': 112.5, expanded: 125, 'extra-expanded': 150, 'ultra-expanded': 200,
}

function range(value: string, read: (v: string) => number): Range | null {
  const parts = value.trim().split(/\s+/).filter(Boolean)
  if (!parts.length || parts[0] === 'auto') return null
  const [lo, hi = lo] = parts.map(read) as [number, number?]
  return Number.isFinite(lo) && Number.isFinite(hi) ? [Math.min(lo, hi!), Math.max(lo, hi!)] : null
}

// A rule's descriptors by name, '' for one it leaves out. Chrome reads font-stretch: normal as no range at all, unlike
// 100%, or normal for weight and style.
function readFace(get: (descriptor: string) => string, owner: Node | null): CssFace {
  const style = get('font-style').trim()
  const stretch = get('font-stretch').trim()
  const fvs = get('font-variation-settings').trim()
  return {
    family: familyList(get('font-family'))[0]?.toLowerCase() ?? '',
    weight: range(get('font-weight'), cssWeightNum),
    stretch: stretch === 'normal' ? null : range(stretch, v => STRETCH[v] ?? parseFloat(v)),
    slope: !style ? null : style === 'normal' ? [0, 0] : style === 'italic' || style === 'oblique' ? [ITALIC_SLOPE, ITALIC_SLOPE]
      : range(style.replace(/^oblique\s+/, ''), parseFloat),
    variations: fvs === 'normal' ? '' : fvs,
    sizeAdjust: parseFloat(get('size-adjust')) / 100 || 1,
    metrics: METRICS.flatMap(p => { const v = get(p).trim(); return v && v !== 'normal' ? [`${p}:${v}`] : [] }).join(';'),
    owner,
  }
}

// Every @font-face rule of a document, in rule order (a stylesheet it can't read has none), then the faces script added
// for families no rule names, whose normal weight and style can't be told from none
function cssFaces(doc: Document): CssFace[] {
  const faces: CssFace[] = []
  const walk = (rules: CSSRuleList, owner: Node | null) => {
    for (const rule of Array.from(rules)) {
      if (rule.type === CSSRule.FONT_FACE_RULE) { const d = (rule as CSSFontFaceRule).style; faces.push(readFace(p => d.getPropertyValue(p), owner)) }
      else if ('cssRules' in rule) walk((rule as CSSGroupingRule).cssRules, owner)
    }
  }
  for (const sheet of Array.from(doc.styleSheets)) { try { walk(sheet.cssRules, sheet.ownerNode) } catch { /* another origin's */ } }
  const ruled = new Set(faces.map(f => f.family))
  for (const f of Array.from(doc.fonts) as (FontFace & { sizeAdjust?: string })[]) {
    const descriptors: Record<string, string> = {
      'font-family': f.family, 'font-weight': f.weight === 'normal' ? '' : f.weight, 'font-stretch': f.stretch,
      'font-style': f.style === 'normal' ? '' : f.style, 'font-variation-settings': f.variationSettings, 'size-adjust': f.sizeAdjust ?? '',
      'ascent-override': f.ascentOverride, 'descent-override': f.descentOverride, 'line-gap-override': f.lineGapOverride,
    }
    const face = readFace(p => descriptors[p] ?? '', null)
    if (!ruled.has(face.family)) faces.push(face)
  }
  return faces
}

// Each capture's rules and the face each family, weight and style picks, read once: keyed by the font registry
// walkRoot builds anew for every capture
const faceCache = new WeakMap<FontRegistry, { faces: CssFace[]; picked: Map<string, CssFace | null>; drawn: Map<string, TextFace> }>()

function captureFaces(doc: Document, reg: FontRegistry) {
  let cache = faceCache.get(reg)
  if (!cache) faceCache.set(reg, cache = { faces: cssFaces(doc), picked: new Map(), drawn: new Map() })
  return cache
}

// The families (lowercased) a template root's own @font-face rules declare, never an earlier template's
export function templateFamilies(doc: Document, reg: FontRegistry, root: Element | null): Set<string> {
  return new Set(root ? captureFaces(doc, reg).faces.filter(f => f.owner && root.contains(f.owner)).map(f => f.family) : [])
}

// The rule Chrome draws a family in style s with: of the family's rules in the slant asked for (else any), the one
// nearest the weight, a later one winning a tie; null when it has none
function cssFace(doc: Document, reg: FontRegistry, family: string, s: CSSStyleDeclaration): CssFace | null {
  const cache = captureFaces(doc, reg)
  const key = `${family.toLowerCase()}\n${s.fontWeight}\n${s.fontStyle}`
  let face = cache.picked.get(key)
  if (face === undefined) {
    const faces = cache.faces.filter(f => f.family === family.toLowerCase())
    const italic = isSlanted(s.fontStyle), weight = cssWeightNum(s.fontWeight)
    const slanted = faces.filter(f => (f.slope?.[1] ?? 0) >= ITALIC_SLOPE === italic)
    let distance = Infinity
    face = null
    for (const f of slanted.length ? slanted : faces) {
      const [lo, hi] = f.weight ?? [400, 400]
      const d = Math.max(lo - weight, weight - hi, 0)
      if (d <= distance) { face = f; distance = d }
    }
    cache.picked.set(key, face)
  }
  return face
}

export function sizeAdjust(doc: Document, reg: FontRegistry, family: string, s: CSSStyleDeclaration): number {
  return cssFace(doc, reg, family, s)?.sizeAdjust ?? 1
}

export function faceMetrics(doc: Document, reg: FontRegistry, family: string, s: CSSStyleDeclaration): string {
  return cssFace(doc, reg, family, s)?.metrics ?? ''
}

const clampTo = (v: number, r: Range | null | undefined): number => r ? Math.min(r[1], Math.max(r[0], v)) : v

// An oblique angle in style s, in degrees: italic's 14, normal's 0
function slopeOf(fStyle: string): number {
  if (fStyle === 'italic' || fStyle === 'oblique') return ITALIC_SLOPE
  return parseFloat(/^oblique\s+(-?[\d.]+)deg$/.exec(fStyle)?.[1] ?? '0')
}

export interface TextFace { variations?: string; bold?: true; skew?: number }

// As Chrome prints: weight, stretch and slant clamped to the rule's ranges (ital, else slnt), opsz by glyph size, then
// the rule's and s's settings; bold synthesized from 600 for a face below it, an oblique for a slant it can't reach
export function textFace(doc: Document, reg: FontRegistry, font: ResolvedFont, s: CSSStyleDeclaration, sizePt: number): TextFace {
  const cache = captureFaces(doc, reg)
  const key = [font.name, font.style, font.weight, font.family, sizePt, zoomOf(s), s.fontStyle, s.fontStretch, s.fontOpticalSizing,
    s.fontVariationSettings, s.fontSynthesisWeight, s.fontSynthesisStyle].join('\n')
  let drawn = cache.drawn.get(key)
  if (drawn) return drawn
  drawn = {}
  const info = font_face(font.name, font.style, font.weight)
  if (info) {
    const face = cssFace(doc, reg, font.family, s)
    const axis = (tag: string) => info.axes.find(a => a.tag === tag)
    const slnt = axis('slnt'), ital = s.fontStyle === 'italic' && !!axis('ital')
    const slope = clampTo(slopeOf(s.fontStyle), face?.slope ?? (slnt ? [-slnt.max, -slnt.min] : info.italic ? [ITALIC_SLOPE, ITALIC_SLOPE] : [0, 0]))
    const variations = font_variations(font.name, font.style, font.weight, [
      `"wght" ${clampTo(font.weight, face?.weight)}`,
      `"wdth" ${clampTo(parseFloat(s.fontStretch) || 100, face?.stretch)}`,
      ital ? '"ital" 1' : `"slnt" ${-slope}`,
      // the size as written: a zoom doesn't change the glyphs' optical size
      s.fontOpticalSizing === 'none' ? '' : `"opsz" ${sizePt * PX_PER_PT / zoomOf(s)}`,
      face?.variations,
      s.fontVariationSettings === 'normal' ? '' : s.fontVariationSettings,
    ].filter(Boolean).join(', '))
    if (variations) drawn.variations = variations
    if (font.weight >= 600 && (face?.weight?.[1] ?? axis('wght')?.max ?? info.weight) < 600 && s.fontSynthesisWeight !== 'none') drawn.bold = true
    if (isSlanted(s.fontStyle) && !ital && slope < ITALIC_SLOPE && s.fontSynthesisStyle !== 'none') drawn.skew = 0.25
  }
  cache.drawn.set(key, drawn)
  return drawn
}

export function familyList(family: string): string[] {
  return family.split(',').map(f => f.trim().replace(/^["']|["']$/g, '').trim())
}

// Chrome treats oblique from 14deg up as italic, both for face choice and for synthesis
export function isSlanted(fStyle: string): boolean {
  const m = fStyle.match(/^(italic|oblique)(?:\s+(-?[\d.]+)deg)?$/)
  return !!m && (m[2] === undefined || parseFloat(m[2]) >= 14)
}

export function resolveFontRef(
  family:  string,
  weight:  string,
  fStyle:  string,
  fontMap: FontBridgeMap,
  reg:     FontRegistry,
): ResolvedFont | null {
  const cssWeight = cssWeightNum(weight)
  const italic    = isSlanted(fStyle)
  const families  = familyList(family)

  for (const fam of families) {
    const ref = resolveOneFamily(fam, cssWeight, italic, fontMap, reg)
    if (ref) return ref
  }

  return null
}

function colorFontFor(
  codepoint: number, family: string, weight: string, fStyle: string, fontMap: FontBridgeMap, reg: FontRegistry,
): ResolvedFont | null {
  const cssWeight = cssWeightNum(weight), italic = isSlanted(fStyle)
  for (const fam of familyList(family)) {
    const ref = resolveOneFamily(fam, cssWeight, italic, fontMap, reg)
    if (ref && isColorFont(ref.name, ref.style) && hasGlyphCached(ref.name, ref.style, codepoint)) return ref
  }
  return null
}

// A font for a codepoint `primary` has no glyph for: the rest of the font-family list, each at its best style and
// weight, then the template's other families by name; null when none has it, and the primary's .notdef stays
function resolveGlyphFallback(
  codepoint: number,
  primary:   FontRef,
  family:    string,
  weight:    string,
  fStyle:    string,
  fontMap:   FontBridgeMap,
  reg:       FontRegistry,
): ResolvedFont | null {
  const cssWeight = cssWeightNum(weight)
  const italic    = isSlanted(fStyle)
  const families  = familyList(family)
  const sameAsPrimary = (ref: FontRef) =>
    ref.name.toLowerCase() === primary.name.toLowerCase() && ref.style === primary.style

  for (const fam of families) {
    const ref = resolveOneFamily(fam, cssWeight, italic, fontMap, reg)
    if (ref && !sameAsPrimary(ref) && hasGlyphCached(ref.name, ref.style, codepoint)) return ref
  }

  for (const [family, styles] of reg) {
    const name = `${reg.prefix ?? ''}${family}`
    for (const style of styles) {
      if (name.toLowerCase() === primary.name.toLowerCase() && style === primary.style) continue
      if (hasGlyphCached(name, style, codepoint)) return { name, style, weight: cssWeight, family }
    }
  }

  return null
}

export interface FontRun { text: string; font: ResolvedFont }

export function splitByFontCoverage(
  text:    string,
  primary: ResolvedFont,
  family:  string,
  weight:  string,
  fStyle:  string,
  fontMap: FontBridgeMap,
  reg:     FontRegistry,
): FontRun[] {
  const chars = [...text]
  const fontFor = new Map<number, ResolvedFont>()
  let allPrimary = true

  for (const ch of chars) {
    const cp = ch.codePointAt(0)!
    if (fontFor.has(cp)) continue
    if (hasGlyphCached(primary.name, primary.style, cp)) { fontFor.set(cp, primary); continue }
    allPrimary = false
    const fallback = resolveGlyphFallback(cp, primary, family, weight, fStyle, fontMap, reg)
    fontFor.set(cp, fallback ?? primary)
  }

  if (allPrimary) return [{ text, font: primary }]

  // With the emoji presentation selector after it (❤️), a character takes the family's first color font
  // that has it, as browsers do: Noto Color Emoji maps the selector only in a variation-sequence table
  const fonts = chars.map(ch => fontFor.get(ch.codePointAt(0)!)!)
  for (let i = 0; i + 1 < chars.length; i++) {
    if (chars[i + 1] !== '\uFE0F') continue
    const cp = chars[i]!.codePointAt(0)!, selector = fonts[i + 1]!
    const emoji = colorFontFor(cp, family, weight, fStyle, fontMap, reg)
      ?? (selector !== primary && hasGlyphCached(selector.name, selector.style, cp) ? selector : null)
    if (emoji) { fonts[i] = emoji; fonts[i + 1] = emoji }
  }

  const runs: FontRun[] = []
  let runStart = 0
  let runFont  = fonts[0]!
  const sameRef = (a: ResolvedFont, b: ResolvedFont) => a.name === b.name && a.style === b.style && a.weight === b.weight && a.family === b.family

  for (let i = 1; i <= chars.length; i++) {
    const nextFont = i < chars.length ? fonts[i]! : null
    if (nextFont && sameRef(nextFont, runFont)) continue
    runs.push({ text: chars.slice(runStart, i).join(''), font: runFont })
    runStart = i
    if (nextFont) runFont = nextFont
  }

  return runs
}
