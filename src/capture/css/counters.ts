// CSS counters: a reset's instance is in scope for its element, the descendants and the following siblings, so the
// parent pops it once its children are walked (walkChildren); increment and set change the innermost one in scope

import { readCssEscape, splitByTopLevelComma } from './css.js'

export type CounterMap = Map<string, number[]>

function parseCounterList(v: string | undefined, def: number): [string, number][] {
  if (!v || v === 'none') return []
  const out: [string, number][] = []
  const toks = v.trim().split(/\s+/)
  for (let i = 0; i < toks.length; i++) {
    const name = toks[i]!
    if (!/^[A-Za-z_-]/.test(name)) continue
    let val = def
    if (i + 1 < toks.length && /^-?\d+$/.test(toks[i + 1]!)) val = parseInt(toks[++i]!, 10)
    out.push([name, val])
  }
  return out
}

const NONE: ReadonlySet<string> = new Set()

// One an earlier sibling created is replaced, not nested, as browsers do (CSS Lists 3); true when it pushed one
function instantiate(counters: CounterMap, name: string, val: number, siblings: ReadonlySet<string>): boolean {
  const st = counters.get(name) ?? []
  counters.set(name, st)
  if (siblings.has(name) && st.length) { st[st.length - 1] = val; return false }
  st.push(val)
  return true
}

// Style containment (CSS Contain 2), as Chrome counts: inside a style-contained element (floor: each counter's
// instances at its start), changing one from outside nests an instance seen only inside (scoped: their names)
export interface Containment { floor?: ReadonlyMap<string, number> | undefined; scoped?: string[] | undefined }
const outside = (st: number[], name: string, { floor }: Containment) => !!floor && st.length <= (floor.get(name) ?? 0)
function nest(counters: CounterMap, name: string, val: number, { scoped }: Containment): void {
  counters.get(name)!.push(val)
  scoped?.push(name)
}

// Returns the names it pushed instances for, for the caller to pop at their scope's end; siblings: the names earlier
// siblings instantiated, still in scope here
export function applyCounters(counters: CounterMap, s: CSSStyleDeclaration, siblings: ReadonlySet<string> = NONE, within: Containment = {}): string[] {
  const pushed: string[] = [], own = new Set<string>()
  const push = (name: string, val: number) => {
    if (instantiate(counters, name, val, own.has(name) ? NONE : siblings)) { pushed.push(name); own.add(name) }
  }

  // reset, then increment, then set (CSS Lists 3)
  for (const [name, val] of parseCounterList(s.counterReset, 0)) push(name, val)
  for (const [name, val] of parseCounterList(s.counterIncrement, 1)) {
    const st = counters.get(name)
    if (st?.length && outside(st, name, within)) nest(counters, name, val, within)
    else if (st?.length) st[st.length - 1] = (st.at(-1) ?? 0) + val
    // increment with no counter in scope acts as reset-to-0 then increment, per spec
    else push(name, val)
  }
  for (const [name, val] of parseCounterList((s as any).counterSet, 0)) {
    const st = counters.get(name)
    if (st?.length && outside(st, name, within)) nest(counters, name, val, within)
    else if (st?.length) st[st.length - 1] = val
    else push(name, val)
  }
  return pushed
}

// HTML's rules for parsing integers, within 32 bits as Chrome keeps them: null for an absent or invalid
// attribute, which counts as absent. The IDL attributes can't tell value="0" from no value at all.
function htmlInteger(v: string | null): number | null {
  const m = v === null ? null : /^[\t\n\f\r ]*([-+]?\d+)/.exec(v)
  const n = m ? parseInt(m[1]!, 10) : NaN
  return n >= -2147483648 && n <= 2147483647 ? n : null
}

// Beside each list-item instance a list makes, the step its items take (-1 in a reversed list), under a
// name no CSS identifier can be
const STEP = ' list-item step'
const LIST = /^(OL|UL|MENU)$/
const mentions = (v: string | undefined) => !!v && /(^|\s)list-item(\s|$)/.test(v)

// The items a list numbers: list items under it, outside any list nested in it
function countItems(list: Element): number {
  let n = 0
  for (const child of Array.from(list.children)) {
    const display = getComputedStyle(child).display
    if (display === 'none') continue
    if (display === 'list-item') n++
    if (!LIST.test(child.tagName.toUpperCase())) n += countItems(child)
  }
  return n
}

// The list-item counter, absent from computed styles: a list resets it so its first item is `start` (reversed: from
// its item count down), each item steps it and its value sets it; author list-item properties replace what they cover
export function applyListItemCounter(
  counters: CounterMap, el: Element, s: CSSStyleDeclaration, siblings: ReadonlySet<string> = NONE, within: Containment = {},
): string[] {
  const pushed: string[] = []
  const push = (name: string, val: number) => { if (instantiate(counters, name, val, siblings)) pushed.push(name) }
  const tag = el.tagName.toUpperCase()
  if (LIST.test(tag) && !mentions(s.counterReset)) {
    const reversed = tag === 'OL' && (el as HTMLOListElement).reversed
    const step = reversed ? -1 : 1
    const first = (tag === 'OL' ? htmlInteger(el.getAttribute('start')) : null) ?? (reversed ? countItems(el) : 1)
    push('list-item', first - step)
    push(STEP, step)
  } else if (mentions(s.counterReset)) push(STEP, 1)
  if (s.display !== 'list-item') return pushed
  const items = counters.get('list-item')
  if (!items?.length) push('list-item', 0)
  else if (outside(items, 'list-item', within)) nest(counters, 'list-item', 0, within)
  const st = counters.get('list-item')!
  if (!mentions(s.counterIncrement)) st[st.length - 1]! += counters.get(STEP)?.at(-1) ?? 1
  // the item's own counter-set comes after the step, part of its counter-increment (CSS Lists 3), and over its value
  const set = parseCounterList((s as any).counterSet, 0).filter(([name]) => name === 'list-item').at(-1)
  const value = set ? set[1] : tag === 'LI' ? htmlInteger(el.getAttribute('value')) : null
  if (value !== null) st[st.length - 1] = value
  return pushed
}

export function popCounters(counters: CounterMap, pushed: string[]): void {
  for (const name of pushed) counters.get(name)?.pop()
}

// Counter styles (CSS Counter Styles 3): the predefined ones as Chrome draws them and the template's own
// @counter-style rules, through one engine. A value a style can't write comes from its fallback.
type Algorithm = (n: number) => string | null
type Range = [number, number][]
type System = 'cyclic' | 'fixed' | 'symbolic' | 'alphabetic' | 'numeric' | 'additive'

export interface CounterStyle {
  algorithm: Algorithm
  // null for a system that takes no negative sign (cyclic, fixed)
  negative: [string, string] | null
  range: Range
  // what range: auto means for a style extending this one
  autoRange: Range
  prefix: string
  suffix: string
  pad: [number, string]
  fallback: string
}

const ALL: Range = [[-Infinity, Infinity]]
const AUTO_RANGE: Record<System, Range> = {
  cyclic: ALL, fixed: ALL, numeric: ALL, symbolic: [[1, Infinity]], alphabetic: [[1, Infinity]], additive: [[0, Infinity]],
}
// Chrome writes at most 120 symbols (symbolic, additive) and pads to at most 120; past that, the fallback writes it
const MAX_LENGTH = 120

const cyclic = (s: string[]): Algorithm => n => s[((n - 1) % s.length + s.length) % s.length]!
const fixed = (s: string[], first = 1): Algorithm => n => s[n - first] ?? null
const symbolic = (s: string[]): Algorithm => n =>
  n < 1 || Math.ceil(n / s.length) > MAX_LENGTH ? null : s[(n - 1) % s.length]!.repeat(Math.ceil(n / s.length))

function alphabetic(s: string[]): Algorithm {
  return n => {
    let out = ''
    for (; n > 0; n = Math.floor(n / s.length)) out = s[--n % s.length] + out
    return out || null
  }
}

function numeric(s: string[]): Algorithm {
  return n => {
    let out = ''
    do { out = s[n % s.length] + out; n = Math.floor(n / s.length) } while (n > 0)
    return out
  }
}

// weights largest first, as additive-symbols lists them
function additive(symbols: [number, string][]): Algorithm {
  return n => {
    if (!n) return symbols.find(([w]) => !w)?.[1] ?? null
    let out = '', count = 0
    for (const [w, sym] of symbols) {
      const k = w ? Math.floor(n / w) : 0
      if ((count += k) > MAX_LENGTH) return null
      out += sym.repeat(k)
      n -= k * w
    }
    return n ? null : out
  }
}

// Weights 1 to 9, 10 to 90, 100 to 900, … for symbols in that order, largest first
const decimalWeights = (symbols: string[]): [number, string][] =>
  symbols.map((sym, i): [number, string] => [(i % 9 + 1) * 10 ** Math.floor(i / 9), sym]).reverse()

// Armenian's 36 letters from `first`; Chrome writes ten thousand times one with a circumflex above
function armenian(first: number): [number, string][] {
  const letters = Array.from({ length: 36 }, (_, i) => String.fromCodePoint(first + i))
  return [...decimalWeights(letters.map(l => l + '\u0302')).map(([w, l]): [number, string] => [w * 10000, l]), ...decimalWeights(letters)]
}

const GEORGIAN = String.fromCodePoint(0x10D0, 0x10D1, 0x10D2, 0x10D3, 0x10D4, 0x10D5, 0x10D6, 0x10F1, 0x10D7,
  0x10D8, 0x10D9, 0x10DA, 0x10DB, 0x10DC, 0x10F2, 0x10DD, 0x10DE, 0x10DF, 0x10E0, 0x10E1, 0x10E2, 0x10F3, 0x10E4, 0x10E5,
  0x10E6, 0x10E7, 0x10E8, 0x10E9, 0x10EA, 0x10EB, 0x10EC, 0x10ED, 0x10EE, 0x10F4, 0x10EF, 0x10F0, 0x10F5)

const ROMAN: [number, string][] = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'],
  [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']]

// Chrome's own Hebrew, to 999,999: thousands before a geresh, and 15 and 16 as 9 + 6 and 9 + 7
function hebrew(n: number): string | null {
  if (n > 999999) return null
  if (!n) return 'אפס'
  const under1000 = (v: number): string => {
    let out = 'ת'.repeat(Math.floor(v / 400)) + (v % 400 >= 100 ? 'קרש'[Math.floor(v % 400 / 100) - 1] : '')
    v %= 100
    if (v === 15 || v === 16) return out + 'ט' + (v === 15 ? 'ו' : 'ז')
    if (v >= 10) out += 'יכלמנסעפצ'[Math.floor(v / 10) - 1]
    return out + (v % 10 ? 'אבגדהוזחט'[v % 10 - 1] : '')
  }
  return n >= 1000 ? under1000(Math.floor(n / 1000)) + '\u05F3' + under1000(n % 1000) : under1000(n)
}

// CSS Counter Styles 3 §7.2: two-digit groups from the right, each odd one but 0 marked ፻ and each even one
// but the rightmost ፼; a group's digits are left out when it is 0, or 1 and odd or leading
function ethiopic(n: number): string | null {
  if (n < 1) return null
  if (n === 1) return '፩'
  const groups: number[] = []
  for (; n > 0; n = Math.floor(n / 100)) groups.push(n % 100)
  let out = ''
  for (let i = groups.length - 1; i >= 0; i--) {
    const g = groups[i]!
    if (g > 1 || (g === 1 && i % 2 === 0 && i < groups.length - 1)) {
      out += (g >= 10 ? String.fromCodePoint(0x1371 + Math.floor(g / 10)) : '') + (g % 10 ? String.fromCodePoint(0x1368 + g % 10) : '')
    }
    if (i % 2) out += g ? '፻' : ''
    else if (i) out += '፼'
  }
  return out
}

// CJK longhand (§7.1, with Chrome's four-digit groups past 9,999): Chinese writes a zero where digits are
// skipped; informal styles drop a 1 before a marker, Chinese only in a group's 10 to 19
function cjk(digits: string, markers: string, groups: string[], o: { zeros?: boolean; drop?: 'teens' | 'ones'; sep?: string } = {}): Algorithm {
  return n => {
    if (!n) return digits[0]!
    const values: number[] = []
    for (; n > 0; n = Math.floor(n / 10000)) values.push(n % 10000)
    if (values.length > groups.length + 1) return null
    let out = '', zero = false
    for (let g = values.length - 1; g >= 0; g--) {
      const value = values[g]!
      if (!value) { zero ||= out !== ''; continue }
      let text = ''
      for (let p = 3; p >= 0; p--) {
        const d = Math.floor(value / 10 ** p) % 10
        if (!d) { zero ||= out + text !== ''; continue }
        if (zero && o.zeros) text += digits[0]!
        zero = false
        const drop = d === 1 && (o.drop === 'ones' ? p > 0 || g > 0 : o.drop === 'teens' && p === 1 && value < 20)
        text += (drop ? '' : digits[d]!) + (p ? markers[p - 1]! : '')
      }
      out += (out && (o.sep ?? '')) + text + (g ? groups[g - 1] : '')
      // a group's own trailing zeros end at its marker
      zero = false
    }
    return out
  }
}

function style(system: System, algorithm: Algorithm, o: Partial<CounterStyle> = {}): CounterStyle {
  return {
    algorithm, negative: system === 'cyclic' || system === 'fixed' ? null : ['-', ''], range: AUTO_RANGE[system],
    autoRange: AUTO_RANGE[system], prefix: '', suffix: '. ', pad: [0, ''], fallback: 'decimal', ...o,
  }
}

const digitsFrom = (zero: number): string[] => Array.from({ length: 10 }, (_, i) => String.fromCodePoint(zero + i))

const PREDEFINED = new Map<string, CounterStyle>()
const define = (names: string, s: CounterStyle): void => { for (const name of names.split(' ')) PREDEFINED.set(name, s) }

define('decimal', style('numeric', numeric(digitsFrom(0x30))))
define('decimal-leading-zero', style('numeric', numeric(digitsFrom(0x30)), { pad: [2, '0'] }))
for (const [names, zero] of [['arabic-indic', 0x660], ['bengali', 0x9E6], ['cambodian khmer', 0x17E0], ['devanagari', 0x966],
  ['gujarati', 0xAE6], ['gurmukhi', 0xA66], ['kannada', 0xCE6], ['lao', 0xED0], ['malayalam', 0xD66], ['mongolian', 0x1810],
  ['myanmar', 0x1040], ['oriya', 0xB66], ['persian', 0x6F0], ['tamil', 0xBE6], ['telugu', 0xC66], ['thai', 0xE50], ['tibetan', 0xF20]] as const) {
  define(names, style('numeric', numeric(digitsFrom(zero))))
}
define('cjk-decimal', style('numeric', numeric([...'〇一二三四五六七八九']), { range: [[0, Infinity]], suffix: '、' }))
define('lower-roman', style('additive', additive(ROMAN.map(([w, s]) => [w, s.toLowerCase()])), { range: [[1, 3999]] }))
define('upper-roman', style('additive', additive(ROMAN), { range: [[1, 3999]] }))
define('armenian upper-armenian', style('additive', additive(armenian(0x531)), { range: [[1, 99999999]] }))
define('lower-armenian', style('additive', additive(armenian(0x561)), { range: [[1, 99999999]] }))
define('georgian', style('additive', additive(decimalWeights([...GEORGIAN])), { range: [[1, 19999]] }))
define('hebrew', style('additive', hebrew))
define('lower-alpha lower-latin', style('alphabetic', alphabetic([...'abcdefghijklmnopqrstuvwxyz'])))
define('upper-alpha upper-latin', style('alphabetic', alphabetic([...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'])))
define('lower-greek', style('alphabetic', alphabetic([...'αβγδεζηθικλμνξοπρστυφχψω'])))
for (const [name, symbols] of [
  ['hiragana', 'あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわゐゑをん'],
  ['hiragana-iroha', 'いろはにほへとちりぬるをわかよたれそつねならむうゐのおくやまけふこえてあさきゆめみしゑひもせす'],
  ['katakana', 'アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワヰヱヲン'],
  ['katakana-iroha', 'イロハニホヘトチリヌルヲワカヨタレソツネナラムウヰノオクヤマケフコエテアサキユメミシヱヒモセス'],
]) define(name!, style('alphabetic', alphabetic([...symbols!]), { suffix: '、' }))
for (const [name, symbol] of [['disc', '•'], ['circle', '◦'], ['square', '■'], ['disclosure-open', '▾'], ['disclosure-closed', '▸']]) {
  define(name!, style('cyclic', cyclic([symbol!]), { suffix: ' ' }))
}
define('cjk-earthly-branch', style('fixed', fixed([...'子丑寅卯辰巳午未申酉戌亥']), { suffix: '、', fallback: 'cjk-decimal' }))
define('cjk-heavenly-stem', style('fixed', fixed([...'甲乙丙丁戊己庚辛壬癸']), { suffix: '、', fallback: 'cjk-decimal' }))
const longhand = (algorithm: Algorithm, negative: string, suffix: string): CounterStyle =>
  style('numeric', algorithm, { negative: [negative, ''], suffix, fallback: 'cjk-decimal' })
define('japanese-informal', longhand(cjk('〇一二三四五六七八九', '十百千', [], { drop: 'ones' }), 'マイナス', '、'))
define('japanese-formal', longhand(cjk('零壱弐参四伍六七八九', '拾百阡', []), 'マイナス', '、'))
define('korean-hangul-formal', longhand(cjk('영일이삼사오육칠팔구', '십백천', ['만', '억', '조'], { sep: ' ' }), '마이너스 ', ', '))
define('korean-hanja-informal', longhand(cjk('零一二三四五六七八九', '十百千', ['萬', '億', '兆'], { sep: ' ', drop: 'ones' }), '마이너스 ', ', '))
define('korean-hanja-formal', longhand(cjk('零壹貳參四五六七八九', '拾百仟', ['萬', '億', '兆'], { sep: ' ' }), '마이너스 ', ', '))
define('simp-chinese-informal', longhand(cjk('零一二三四五六七八九', '十百千', ['万', '亿', '万亿'], { zeros: true, drop: 'teens' }), '负', '、'))
define('simp-chinese-formal', longhand(cjk('零壹贰叁肆伍陆柒捌玖', '拾佰仟', ['万', '亿', '万亿'], { zeros: true }), '负', '、'))
define('trad-chinese-informal cjk-ideographic', longhand(cjk('零一二三四五六七八九', '十百千', ['萬', '億', '兆'], { zeros: true, drop: 'teens' }), '負', '、'))
define('trad-chinese-formal', longhand(cjk('零壹貳參肆伍陸柒捌玖', '拾佰仟', ['萬', '億', '兆'], { zeros: true }), '負', '、'))
define('ethiopic-numeric', style('numeric', ethiopic, { range: [[1, Infinity]], autoRange: [[1, Infinity]], suffix: '/ ' }))

const DECIMAL = PREDEFINED.get('decimal')!
// names an author rule can't take (CSS Counter Styles 3 §3)
const FIXED_NAMES = new Set(['decimal', 'disc', 'square', 'circle', 'disclosure-open', 'disclosure-closed'])

// A @counter-style descriptor's tokens: strings and identifiers as their text, integers as numbers;
// null for anything else, such as an image symbol
function tokens(v: string): (string | number)[] | null {
  const out: (string | number)[] = []
  for (let i = 0; i < v.length;) {
    if (/\s/.test(v[i]!)) { i++; continue }
    const str = readCssString(v, i)
    if (str) { out.push(str.value); i = str.end; continue }
    const word = /^(?:[^\s,"'\\()]|\\[\s\S])+/.exec(v.slice(i))?.[0]
    if (!word || v[i + word.length] === '(') return null
    out.push(/^[+-]?\d+$/.test(word) ? +word : cssString(`"${word}"`) ?? word)
    i += word.length
  }
  return out
}

const symbolsOf = (v: string): string[] | null => {
  const t = tokens(v)
  return t?.length && t.every(x => typeof x === 'string') ? t as string[] : null
}

// An author rule as a counter style, null when its symbols don't suit its system; extend gives the style
// an extends rule builds on
function fromRule(rule: CSSCounterStyleRule, extend: (name: string) => CounterStyle): CounterStyle | null {
  const [kind, arg] = tokens(rule.system || 'symbolic') ?? []
  const own: Partial<CounterStyle> = {}
  const prefix = symbolsOf(rule.prefix), suffix = symbolsOf(rule.suffix), negative = symbolsOf(rule.negative)
  if (prefix) own.prefix = prefix[0]!
  if (suffix) own.suffix = suffix[0]!
  if (rule.fallback) own.fallback = rule.fallback
  const pad = tokens(rule.pad)
  if (pad?.length === 2) own.pad = (typeof pad[0] === 'number' ? pad : [pad[1], pad[0]]) as [number, string]
  const range = rule.range && rule.range !== 'auto' ? splitByTopLevelComma(rule.range).map(part =>
    (tokens(part) ?? []).map((b, i) => typeof b === 'number' ? b : i ? Infinity : -Infinity) as [number, number]) : null

  if (kind === 'extends') {
    const base = extend(typeof arg === 'string' ? arg : 'decimal')
    // a range the rule leaves out is the base's own; range: auto is the base system's
    return {
      ...base, ...own, negative: base.negative && negative ? [negative[0]!, negative[1] ?? ''] : base.negative,
      range: range ?? (rule.range ? base.autoRange : base.range),
    }
  }
  const system = (kind ?? 'symbolic') as System
  if (!(system in AUTO_RANGE)) return null
  let algorithm: Algorithm | null = null
  if (system === 'additive') {
    const pairs = splitByTopLevelComma(rule.additiveSymbols).map(part => {
      const t = tokens(part) ?? []
      return (typeof t[0] === 'number' ? t : [t[1], t[0]]) as [number, string]
    })
    if (pairs.length && pairs.every(([w, sym]) => typeof w === 'number' && typeof sym === 'string')) algorithm = additive(pairs)
  } else {
    const symbols = symbolsOf(rule.symbols) ?? []
    const needs = system === 'alphabetic' || system === 'numeric' ? 2 : 1
    if (symbols.length >= needs) {
      algorithm = system === 'fixed' ? fixed(symbols, typeof arg === 'number' ? arg : 1)
        : { cyclic, symbolic, alphabetic, numeric }[system as 'cyclic'](symbols)
    }
  }
  if (!algorithm) return null
  const s = style(system, algorithm, own)
  if (s.negative && negative) s.negative = [negative[0]!, negative[1] ?? '']
  if (range) s.range = range
  return s
}

export type CounterStyles = ReadonlyMap<string, CounterStyle>

// A document's @counter-style rules as counter styles, read once per capture: by name, the last valid rule
// that applies, through the template's @scope, @layer and any @media or @supports that matches
export function authorCounterStyles(doc: Document): CounterStyles {
  const win = doc.defaultView
  const rules = new Map<string, CSSCounterStyleRule>()
  const visit = (list: CSSRuleList): void => {
    for (const rule of Array.from(list)) {
      if ('additiveSymbols' in rule) {
        const r = rule as CSSCounterStyleRule
        if (!FIXED_NAMES.has(r.name) && fromRule(r, () => DECIMAL)) rules.set(r.name, r)
      } else if ('cssRules' in rule && ('media' in rule ? win?.matchMedia((rule as CSSMediaRule).media.mediaText).matches
        : !('conditionText' in rule) || win?.CSS.supports((rule as CSSSupportsRule).conditionText))) {
        visit((rule as CSSGroupingRule).cssRules)
      }
    }
  }
  for (const sheet of Array.from(doc.styleSheets)) {
    if (sheet.disabled || (sheet.media.mediaText && !win?.matchMedia(sheet.media.mediaText).matches)) continue
    let list: CSSRuleList
    // a cross-origin sheet's rules can't be read
    try { list = sheet.cssRules } catch { continue }
    visit(list)
  }

  const target = (name: string): string | null => {
    const [kind, arg] = tokens(rules.get(name)?.system ?? '') ?? []
    return kind === 'extends' && typeof arg === 'string' ? arg : null
  }
  // Each rule's extends chain down to a style already known, resolved from its far end; §3.1.7: the styles of a
  // chain that comes back around each extend decimal. A loop, not recursion: a chain can be thousands of rules long.
  const styles = new Map<string, CounterStyle>()
  for (const name of rules.keys()) {
    const chain = new Map<string, number>()
    for (let n: string | null = name; n !== null && rules.has(n) && !styles.has(n) && !chain.has(n); n = target(n)) chain.set(n, chain.size)
    const names = [...chain.keys()], last = target(names.at(-1) ?? '')
    const cycle = last !== null && chain.has(last) ? chain.get(last)! : names.length
    for (let i = names.length - 1; i >= 0; i--) {
      styles.set(names[i]!, fromRule(rules.get(names[i]!)!, base => i >= cycle ? DECIMAL : counterStyle(base, styles))!)
    }
  }
  return styles
}

const counterStyle = (name: string, styles?: CounterStyles): CounterStyle => styles?.get(name) ?? PREDEFINED.get(name) ?? DECIMAL

// CSS Counter Styles 3 §2: past its range or what its algorithm can write, a style hands the value to its
// fallback, a fallback chain that comes back around ending at decimal; the negative sign counts toward pad
function represent(n: number, s: CounterStyle, styles: CounterStyles | undefined, name: string): string {
  for (const chain = new Set([name]); ;) {
    const negative = n < 0 ? s.negative : null
    const text = s.pad[0] <= MAX_LENGTH && s.range.some(([lo, hi]) => n >= lo && n <= hi) ? s.algorithm(negative ? -n : n) : null
    if (text !== null) {
      const [before, after] = negative ?? ['', '']
      return before + s.pad[1].repeat(Math.max(0, s.pad[0] - [...before + text + after].length)) + text + after
    }
    const next = s.fallback
    s = chain.has(next) ? DECIMAL : counterStyle(next, styles)
    chain.add(next)
  }
}

// Chrome keeps counters in 32 bits, which also keeps every loop above short
const counterValue = (n: number): number => Math.max(-2147483648, Math.min(2147483647, Math.trunc(n) || 0))

export function counterText(n: number, name = 'decimal', styles?: CounterStyles): string {
  if (name === 'none') return ''
  return represent(counterValue(n), counterStyle(name, styles), styles, name)
}

// ::marker text: counterText between the style's own prefix and suffix, which stay when its fallback writes it
export function markerText(n: number, name: string, styles?: CounterStyles): { prefix: string; text: string; suffix: string } {
  const s = counterStyle(name, styles)
  return { prefix: s.prefix, text: represent(counterValue(n), s, styles, name), suffix: s.suffix }
}

export function readCssString(s: string, i: number): { value: string; end: number } | null {
  const quote = s[i]
  if (quote !== '"' && quote !== "'") return null
  let value = ''
  for (let j = i + 1; j < s.length;) {
    const ch = s[j]!
    if (ch === quote) return { value, end: j + 1 }
    if (ch !== '\\') { value += ch; j++; continue }
    const esc = readCssEscape(s, j)
    value += esc.value
    j = esc.end
  }
  return null
}

export function cssString(token: string): string | null {
  const str = readCssString(token, 0)
  return str && str.end === token.length ? str.value : null
}

// Chrome's quotes for quotes: auto, by language, as its print draws them: the outer pair, then the inner. Languages not
// named, English among them, take “ ” ‘ ’.
const QUOTE_TABLE: [string, string][] = [
  ['„“‚‘', 'bs-cyrl cs de et hr sk sl'], ['«»“”', 'ca el es-us it pt-ao pt-ch pt-cv pt-gq pt-gw pt-lu pt-mo pt-mz pt-pt pt-st pt-tl'],
  ['«»‹›', 'am az-cyrl fa fr-ch'], ['”“’‘', 'ar ur'], ['„“„“', 'bg lt'], ['””’’', 'fi he sv'], ['«»«»', 'fr'], ['«»”“', 'fr-ca'],
  ['„”»«', 'hu'], ['「」『』', 'ja zh-hant'], ['«»‘’', 'nb nn no'], ['‘’‘’', 'nl'], ['„”«»', 'pl ro'], ['«»„“', 'ru uk'], ['„”’’', 'sr'],
]
const QUOTES = new Map(QUOTE_TABLE.flatMap(([marks, langs]) => langs.split(' ').map((lang): [string, string[]] => [lang, [...marks]])))

export function quotesForLanguage(lang: string): string[] {
  for (let tag = lang.toLowerCase().replace(/_/g, '-'); tag; tag = tag.slice(0, Math.max(0, tag.lastIndexOf('-')))) {
    const marks = QUOTES.get(tag)
    if (marks) return [...marks]
  }
  return ['“', '”', '‘', '’']
}

export function quoteMarks(value: string, lang: string): string[] {
  if (value === 'auto') return quotesForLanguage(lang)
  const marks: string[] = []
  for (let i = 0; i < value.length;) {
    const str = readCssString(value, i)
    if (!str) { i++; continue }
    marks.push(str.value)
    i = str.end
  }
  return marks.length % 2 ? marks.slice(0, -1) : marks
}

// A computed `content` list's alt text, after its top-level slash: its strings and counters run together; null for a
// list without one, or one that doesn't resolve
export function contentAlt(content: string, counters: CounterMap, styles?: CounterStyles): string | null {
  let depth = 0, quote = ''
  for (let i = 0; i < content.length; i++) {
    const c = content[i]!
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; continue }
    if (c === '"' || c === "'") quote = c
    else if (c === '(') depth++
    else if (c === ')') depth--
    else if (c === '/' && !depth) return contentParts(content.slice(i + 1), counters, styles)?.filter(p => typeof p === 'string').join('') ?? null
  }
  return null
}

// Quotes in a content list: the pseudo-element's marks, and the document's nesting depth, which they change
export interface Quoting { marks: string[]; depth: { n: number } }

// A computed `content` list's parts: its text (strings, counters, with `quoting` quotes at the depth they find and
// change) and images, alt text dropped; null when a term can't be resolved, as a partial render would leak raw CSS
export function contentParts(content: string, counters: CounterMap, styles?: CounterStyles, quoting?: Quoting): (string | { image: string })[] | null {
  const s = content.trim(), items: (string | { image: string })[] = []
  let out = ''
  let i = 0
  while (i < s.length) {
    if (s[i] === ' ') { i++; continue }
    if (s[i] === '/') break
    const keyword = quoting && /^(no-)?(open|close)-quote(?![\w-])/.exec(s.slice(i))
    if (keyword) {
      const { marks, depth } = quoting!, open = keyword[2] === 'open', pair = (n: number) => 2 * Math.min(n, marks.length / 2 - 1)
      if (open) { if (!keyword[1] && marks.length) out += marks[pair(depth.n)]!; depth.n++ }
      else if (depth.n > 0) { depth.n--; if (!keyword[1] && marks.length) out += marks[pair(depth.n) + 1]! }
      i += keyword[0].length
      continue
    }
    if (s[i] === '"' || s[i] === "'") {
      const str = readCssString(s, i)
      if (!str) return null
      out += str.value
      i = str.end
      continue
    }
    const image = /^[a-z-]+\(/i.test(s.slice(i)) && !/^counters?\(/.test(s.slice(i)) ? cssFunctionEnd(s, i) : -1
    if (image > 0) {
      if (out) items.push(out)
      items.push({ image: s.slice(i, image) })
      out = ''
      i = image
      continue
    }
    const fnM = s.slice(i).match(/^(counters?)\(/)
    if (!fnM) return null
    // the separator is a string, which may itself hold a comma or parenthesis
    const parts: string[] = []
    let cur = '', quote: string | null = null, close = -1
    for (let j = i + fnM[0].length; j < s.length; j++) {
      const ch = s[j]!
      if (quote) {
        cur += ch
        if (ch === '\\' && j + 1 < s.length) cur += s[++j]
        else if (ch === quote) quote = null
      } else if (ch === '"' || ch === "'") { quote = ch; cur += ch }
      else if (ch === ',') { parts.push(cur.trim()); cur = '' }
      else if (ch === ')') { parts.push(cur.trim()); close = j; break }
      else cur += ch
    }
    if (close < 0) return null
    const name  = parts[0]
    if (!name) return null
    const stack = counters.get(name)
    if (fnM[1] === 'counters') {
      const sep = cssString(parts[1] ?? '')
      if (sep === null) return null
      out += (stack?.length ? stack : [0]).map(v => counterText(v, parts[2], styles)).join(sep)
    } else {
      out += counterText(stack?.at(-1) ?? 0, parts[1], styles)
    }
    i = close + 1
  }
  if (out) items.push(out)
  return items
}

function cssFunctionEnd(s: string, i: number): number {
  let depth = 0
  for (let j = s.indexOf('(', i); j < s.length; j++) {
    const ch = s[j]!
    if (ch === '"' || ch === "'") {
      const str = readCssString(s, j)
      if (!str) return -1
      j = str.end - 1
    } else if (ch === '(') depth++
    else if (ch === ')' && --depth === 0) return j + 1
  }
  return -1
}
