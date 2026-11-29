import { loadAndRegisterFont, type ManifestEntry } from '../daegun/fonts.js'
import { BODY_STAND_IN, HTML_STAND_IN, PX_PER_PT } from './types.js'
import { invalidateGlyphCache, familyList } from './fonts.js'
import { cssUrls, splitByTopLevelComma } from './css/css.js'
import { readPageRule, type PageDecls } from './pagebox.js'
import { ExportReport } from '../shared/index.js'

// Chrome's print draws a content-visibility:auto box's contents wherever it lies, where a frame skips those off its
// viewport: each is shown, keeping auto's containment, wherever a template or a sheet may name the property
export function showAutoContents(root: Element): void {
  const named = (text: string) => text.includes('content-visibility')
  if (!named(root.innerHTML) && !Array.from(root.ownerDocument.styleSheets).some(sheet => {
    try { return Array.from(sheet.cssRules).some(rule => named(rule.cssText)) } catch { return true }
  })) return
  for (const el of Array.from(root.querySelectorAll<HTMLElement>('*'))) {
    const s = getComputedStyle(el)
    if ((s as any).contentVisibility !== 'auto') continue
    el.style.setProperty('content-visibility', 'visible', 'important')
    if (!/^(strict|content)$/.test(s.contain)) el.style.setProperty('contain', `${s.contain === 'none' ? '' : s.contain} layout style paint`.trim(), 'important')
  }
}

// Per-call @scope root marker, so a template's CSS only ever matches its own container,
// even with several containers alive in one document.
let scopeCounter = 0
export function nextScopeId(): string {
  scopeCounter += 1
  return `s${scopeCounter}${Math.random().toString(36).slice(2, 8)}`
}

export interface TemplateFace { family: string; src: string; css: string }

// A fallback font's file, and the families declared for the template beyond its own @font-face rules (a band's
// template's); FALLBACK_FAMILY is the family it is declared as
export interface Fallback { url: string; families: string[] }
export const FALLBACK_FAMILY = 'daeepdf-fallback'
const GENERIC = /^(serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-(serif|sans-serif|monospace|rounded)|math|emoji|fangsong)$/i

// Declared families, then the fallback, then generics: an undeclared family goes, or the browser would lay the text out
// in an installed font the PDF can't draw; a keyword or var() stays as written, the root's fallback reaching it
function withFallback(style: CSSStyleDeclaration, declared: Set<string>): void {
  const list = style.getPropertyValue('font-family')
  if (!list || /^(inherit|initial|unset|revert|revert-layer)$/i.test(list.trim()) || /var\(/i.test(list) || list.includes(FALLBACK_FAMILY)) return
  const names = familyList(list)
  const kept = names.filter(n => declared.has(n.toLowerCase())).map(n => JSON.stringify(n))
  style.setProperty('font-family', [...kept, `"${FALLBACK_FAMILY}"`, ...names.filter(n => GENERIC.test(n))].join(', '), style.getPropertyPriority('font-family'))
}

function declaredFamilies(doc: Document): string[] {
  const out: string[] = []
  const walk = (group: CSSStyleSheet | CSSGroupingRule): void => {
    for (const rule of Array.from(group.cssRules)) {
      if (rule instanceof CSSFontFaceRule) out.push(faceFamily(rule).toLowerCase())
      else if (rule instanceof CSSGroupingRule) walk(rule)
    }
  }
  for (const s of Array.from(doc.querySelectorAll('style'))) {
    const sheet = new CSSStyleSheet()
    try { sheet.replaceSync(s.textContent.replace(/@import\b[^;]*;?/g, '')) } catch { continue }
    walk(sheet)
  }
  return out
}

// The fallback font as a face of the template's, and the family of its root, under any rule of the template's own
const fallbackFace = (url: string): TemplateFace => ({
  family: FALLBACK_FAMILY, src: `url(${JSON.stringify(url)})`,
  css: `@font-face{font-family:"${FALLBACK_FAMILY}";src:url(${JSON.stringify(url)})}:where([data-tpdf-scope]){font-family:"${FALLBACK_FAMILY}"}`,
})

// One @scope on the html stand-in, which the browser's parse must find all of the CSS inside, so a stray } can't close
// it. Rules keep their own text, which the CSSOM can lose (a shorthand, then one of its longhands)
function scopeTemplateCSS(css: string, scopeId: string, faces: TemplateFace[], page: PageDecls, declared?: Set<string>): string {
  const at = `[data-tpdf-scope="${scopeId}"]`
  const scope = (rules: (faces: TemplateFace[], page: PageDecls, roots: FrameRoot) => string[]) => {
    const found = { faces: [] as TemplateFace[], page: {} as PageDecls, roots: { at: `:root:has(${at})`, sizes: [], vars: [] } as FrameRoot }
    const inner = rules(found.faces, found.page, found.roots)
    const scoped = inner.length ? `@scope (${at}) {\n${inner.join('\n')}\n}` : ''
    // the custom properties only go along when a font-size needs them
    const top = found.roots.sizes.length ? [...found.roots.vars, ...found.roots.sizes] : []
    return { ...found, css: [...top, scoped].filter(Boolean).join('\n'), count: top.length + (scoped ? 1 : 0) }
  }
  let done = scope((f, p, r) => scopeRules(sourceRules(css + eofTail(css)), f, p, r, [], declared))
  const check = new CSSStyleSheet()
  check.replaceSync(done.css)
  if (check.cssRules.length !== done.count) done = scope((f, p, r) => {
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(css)
    rescope(sheet, f, p, r, [], declared)
    return Array.from(sheet.cssRules, rule => rule.cssText)
  })
  faces.push(...done.faces)
  Object.assign(page, done.page)
  return done.css
}

interface SourceRule { prelude: string; block: string | null }

const IDENT_CHAR = /[\w\-\\\u0080-\uffff]/

// As CSS's tokenizer reads it: a comment, string, escape, unquoted url() or bracketed block (only its own closer ends
// it) is one component. What the text ends inside goes to `open` as the text closing it, innermost first
function pastComponent(css: string, i: number, open: string[]): number {
  const c = css[i]!
  if (c === '/' && css[i + 1] === '*') {
    const end = css.indexOf('*/', i + 2)
    if (end >= 0) return end + 2
    open.push('*/')
    return css.length
  }
  // an escape at the very end escapes a space, so what closes the text isn't escaped
  if (c === '\\') {
    if (i + 1 >= css.length) open.push(' ')
    return i + 2
  }
  if (c === '"' || c === "'") {
    for (let j = i + 1; j < css.length; j++) {
      const d = css[j]
      if (d === '\\') { if (j + 1 >= css.length) open.push(' '); j++ }
      else if (d === c) return j + 1
      // an unescaped newline ends it, as an invalid string
      else if (d === '\n' || d === '\r' || d === '\f') return j
    }
    open.push(c)
    return css.length
  }
  if (css.slice(i, i + 4).toLowerCase() === 'url(' && !IDENT_CHAR.test(css[i - 1] ?? '')) {
    let j = i + 4
    while (/\s/.test(css[j] ?? '')) j++
    if (css[j] !== '"' && css[j] !== "'") {
      for (; j < css.length; j++) {
        if (css[j] === '\\') { if (j + 1 >= css.length) open.push(' '); j++ }
        else if (css[j] === ')') return j + 1
      }
      open.push(')')
      return css.length
    }
  }
  const close = c === '(' ? ')' : c === '[' ? ']' : c === '{' ? '}' : ''
  if (!close) return i + 1
  let j = i + 1
  while (j < css.length && css[j] !== close) j = pastComponent(css, j, open)
  if (j < css.length) return j + 1
  open.push(close)
  return css.length
}

// What the text ends inside, closed as the browser closes it at a sheet's end, so nothing added after falls into it
function eofTail(css: string): string {
  const open: string[] = []
  for (let i = 0; i < css.length;) i = pastComponent(css, i, open)
  return open.join('')
}

// A rule list's rules where CSS's parser splits them; whitespace, comments and <!-- --> between them go
function sourceRules(css: string): SourceRule[] {
  const rules: SourceRule[] = [], open: string[] = []
  const gap = /(?:\s|\/\*[\s\S]*?\*\/|<!--|-->)*/y
  for (let i = 0; i < css.length;) {
    gap.lastIndex = i
    gap.exec(css)
    i = gap.lastIndex
    if (i >= css.length) break
    let j = i
    while (j < css.length && css[j] !== '{' && !(css[j] === ';' && css[i] === '@')) j = pastComponent(css, j, open)
    const prelude = css.slice(i, j).trim()
    if (css[j] !== '{') {
      if (css[i] === '@') rules.push({ prelude, block: null })
      i = j + 1
      continue
    }
    let k = j + 1
    while (k < css.length && css[k] !== '}') k = pastComponent(css, k, open)
    rules.push({ prelude, block: css.slice(j + 1, k) })
    i = k + 1
  }
  return rules
}

const REWRITTEN = ['font-family', 'font-size']

// Each rule as the browser parses it alone decides what it becomes: a style rule keeps its block, with rescope's
// selectors and the font declarations rescope changed after it; a group holding a rule list goes the same way
function scopeRules(
  rules: SourceRule[], faces: TemplateFace[], page: PageDecls, roots: FrameRoot, chain: (string | null)[], declared?: Set<string>,
): string[] {
  const out: string[] = []
  for (const { prelude, block } of rules) {
    const whole = block === null ? `${prelude};` : `${prelude}{${block}}`
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(whole)
    const rule = sheet.cssRules.length === 1 ? sheet.cssRules[0]! : null
    if (!rule || rule instanceof CSSNamespaceRule) continue
    if (rule instanceof CSSStyleRule) {
      const before = REWRITTEN.map(p => rule.style.getPropertyValue(p))
      rescope(sheet, faces, page, roots, chain, declared)
      for (const r of Array.from(sheet.cssRules) as CSSStyleRule[]) {
        const changed = REWRITTEN.filter((p, i) => r.style.getPropertyValue(p) !== before[i])
          .map(p => `${p}:${r.style.getPropertyValue(p)}${r.style.getPropertyPriority(p) ? '!important' : ''}`)
        out.push(`${r.selectorText}{${block}\n;${changed.join(';')}}`)
      }
    }
    else if (rule instanceof CSSMediaRule || rule instanceof CSSSupportsRule || rule instanceof CSSLayerBlockRule || rule instanceof CSSContainerRule) {
      out.push(`${prelude}{\n${scopeRules(sourceRules(block!), faces, page, roots, [...chain, atRule(rule)], declared).join('\n')}\n}`)
    }
    // an @scope or @starting-style block can hold declarations beside its rules, which the CSSOM tells apart
    else if (rule instanceof CSSFontFaceRule || rule instanceof CSSPageRule || rule instanceof CSSGroupingRule) {
      rescope(sheet, faces, page, roots, chain, declared)
      out.push(...Array.from(sheet.cssRules, r => r.cssText))
    }
    else out.push(whole)
  }
  return out
}

// rem is the font size of the frame's own root, which template CSS never reaches: a template's html or :root
// font-size goes there too, with the custom properties it may use, while its container is in the frame
interface FrameRoot { at: string; sizes: string[]; vars: string[] }

const isRootSelector = (s: string): boolean => /^(?:html|:root)$/i.test(s)

// The at-rule a group's rules sit in, from CSSOM: its text can hold a { in a string or a block. Null for a
// group the frame's root can't be in
function atRule(group: CSSGroupingRule): string | null {
  if (group instanceof CSSMediaRule) return `@media ${group.media.mediaText}`
  if (group instanceof CSSSupportsRule) return `@supports ${group.conditionText}`
  if (group instanceof CSSLayerBlockRule) return `@layer ${group.name}`
  return null
}

// Takes out @font-face and @page and rewrites root selectors, down through @media, @supports and @layer; a
// nested style rule is left alone, its selector being relative to the rule around it
function rescope(
  group: CSSStyleSheet | CSSGroupingRule, faces: TemplateFace[], page: PageDecls, roots: FrameRoot, chain: (string | null)[], declared?: Set<string>,
): void {
  for (let i = 0; i < group.cssRules.length;) {
    const rule = group.cssRules[i]!
    if (rule instanceof CSSFontFaceRule) {
      faces.push({ family: faceFamily(rule), src: rule.style.getPropertyValue('src'), css: rule.cssText })
      group.deleteRule(i)
      continue
    }
    if (rule instanceof CSSPageRule) {
      // the page prints, so an @page under screen-only media is no template's
      if (chain.every(at => at !== null && (!at.startsWith('@media') || /\b(print|all)\b/i.test(at)))) readPageRule(rule, page)
      group.deleteRule(i)
      continue
    }
    if (rule instanceof CSSStyleRule) {
      if (declared) withFallback(rule.style, declared)
      let list = selectors(rule.selectorText)
      const size = rule.style.getPropertyValue('font-size'), priority = rule.style.getPropertyPriority('font-size')
      // a list that mixes in other selectors keeps them in a copy of the rule
      if (size && list.some(isRootSelector) && !list.every(isRootSelector)) {
        group.insertRule(rule.cssText, i + 1)
        ;(group.cssRules[i + 1] as CSSStyleRule).selectorText = list.filter(s => !isRootSelector(s)).join(', ')
        list = list.filter(isRootSelector)
      }
      const props = list.every(isRootSelector) && !chain.includes(null) ? Array.from(rule.style).filter(p => p === 'font-size' || p.startsWith('--')) : []
      if (props.length) {
        const decls = props.map(p => `${p}:${rule.style.getPropertyValue(p)}${rule.style.getPropertyPriority(p) ? '!important' : ''}`).join(';')
        ;(size ? roots.sizes : roots.vars).push(chain.reduceRight<string>((inner, at) => `${at}{${inner}}`, `${roots.at}{${decls}}`))
        // and the container takes it back
        if (size) rule.style.setProperty('font-size', '1rem', priority)
      }
      rule.selectorText = list.map(retarget).join(', ')
    }
    else if (rule instanceof CSSGroupingRule) rescope(rule, faces, page, roots, [...chain, atRule(rule)], declared)
    i++
  }
}

function selectors(list: string): string[] {
  const out: string[] = []
  let from = 0
  for (const comma of [...topLevel(list, ','), list.length]) {
    out.push(list.slice(from, comma).trim())
    from = comma + 1
  }
  return out
}

// html and :root become :scope, the html stand-in, and body its body stand-in, wherever they name an element (html
// body, :is(html, body) .x), outside strings and attribute selectors; a selector naming neither may stand on html
function retarget(selector: string): string {
  let out = ''
  for (let i = 0; i < selector.length;) {
    const c = selector[i]!, close = c === '"' || c === "'" ? c : c === '[' ? ']' : ''
    if (c === '\\' || close) {
      const end = c === '\\' ? i + 2 : selector.indexOf(close, i + 1) + 1 || selector.length
      out += selector.slice(i, end)
      i = end
      continue
    }
    const name = /^(?:html|body|:root)(?![\w\\-])/i.exec(selector.slice(i))?.[0]
    if (name && (name.toLowerCase() === ':root' || /^$|[\s>+~(,]$/.test(selector.slice(0, i).slice(-1)))) {
      out += name.toLowerCase() === 'body' ? BODY_STAND_IN : ':scope'
      i += name.length
      continue
    }
    out += c
    i++
  }
  return onRootToo(out)
}

// A first compound with no type selector (.dark .x, :lang(de) .x, .page) may stand on html, the scope's root, so it
// matches there too (in the scope, it reaches body); :where() adds no specificity, and a sibling isn't the template's
function onRootToo(selector: string): string {
  if (!/^(?:[.#[:]|\*(?!\|))/.test(selector) || selector.startsWith('::') || /:scope|&/.test(selector)) return selector
  const end = topLevel(selector, ' ')[0] ?? selector.length
  if (/^ [+~]/.test(selector.slice(end))) return selector
  const star = selector.startsWith('*') ? 1 : 0
  return `${selector}, ${selector.slice(0, star)}:where(:scope)${selector.slice(star)}`
}

function topLevel(text: string, ch: string): number[] {
  const at: number[] = []
  let depth = 0, quote = ''
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '\\') i++
    else if (quote) { if (c === quote) quote = '' }
    else if (c === '"' || c === "'") quote = c
    else if (c === '(' || c === '[') depth++
    else if (c === ')' || c === ']') depth--
    else if (c === ch && !depth) at.push(i)
  }
  return at
}

const SVG_NS = 'http://www.w3.org/2000/svg'

// Judged by the browser's own URL parser, so the tabs, newlines and leading control characters
// it ignores (java&#9;script:) can't hide a scheme; a value it can't parse goes too
function isScriptURL(value: string, allowData: boolean): boolean {
  try {
    const { protocol } = new URL(value, document.baseURI)
    return protocol === 'javascript:' || protocol === 'vbscript:' || (!allowData && protocol === 'data:')
  } catch {
    return true
  }
}

// daeepdf never submits a form, while a click or Enter key in the live preview would, to wherever these
// say (a form's own target goes too, a link's stays); a referrer policy would send the host's full URL
const DROPPED = new Set(['action', 'formaction', 'formtarget', 'referrerpolicy'])

// The elements a form lists by name and id (HTML's listed elements; <object> is removed)
const LISTED = new Set(['button', 'fieldset', 'input', 'output', 'select', 'textarea'])
// Members daeepdf reads by attribute, never as a property, so a field named after one (title, say) keeps its name
const UNREAD = new Set(['title', 'role', 'prefix', 'dir', 'hidden', 'slot'])

// DOMParser strips script/event-handler injection without executing anything; the template's
// @font-face rules go to `faces` and its @page declarations to `page`, out of its CSS
export function parseSafeHTML(
  html: string, scopeId: string, faces: TemplateFace[] = [], page: PageDecls = {}, report = new ExportReport(), fallback?: Fallback,
): Document {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  // a <frameset> before any template text makes a frameset document, its <frame>s in place of a body
  if (doc.body?.localName !== 'body') doc.body = doc.createElement('body')
  // a linked stylesheet is removed with a warning, as it would vanish without a trace otherwise
  doc.querySelectorAll('link[rel="stylesheet"]').forEach(l => {
    report.warn('stylesheet-removed', `<link rel="stylesheet" href="${l.getAttribute('href')}"> is not supported and was removed – use an inline <style> block instead.`)
  })
  // SVG animation could write a script URL into a link's href once live, after this pass; a <meta>
  // acts on the document it lands in (http-equiv refresh navigates it, referrer loosens its policy)
  doc.querySelectorAll('script, link, object, embed, iframe, frame, frameset, noframes, video, audio, ' +
    'svg animate, svg animateMotion, svg animateTransform, svg set, meta[http-equiv], meta[name*="referrer" i]').forEach(s => s.remove())
  const declared = fallback && new Set([...fallback.families.map(f => f.toLowerCase()), ...declaredFamilies(doc)])
  doc.querySelectorAll('style').forEach(s => {
    const css = s.textContent
    for (const imp of css.match(/@import\b[^;]*/g) ?? []) {
      report.warn('stylesheet-removed', `"${imp.trim()}" is not supported and was removed – inline the imported stylesheet's contents instead.`)
    }
    s.textContent = scopeTemplateCSS(css.replace(/@import\b[^;]*;?/g, ''), scopeId, faces, page, declared)
  })
  if (fallback && declared) {
    doc.querySelectorAll<HTMLElement>('[style]').forEach(el => withFallback(el.style, declared))
    faces.push(fallbackFace(fallback.url))
  }
  // A document's named properties win over its own members: an <img> or <form> named fonts or createElement, or an
  // <img name> with such an id, would stand in for the frame's own. The name shows nothing, so it goes.
  const member = (value: string | null) => !!value && value in Object.getPrototypeOf(doc)
  // A form's named properties win over its members, which the walk reads on it: a control or image in it named, or with
  // an id, like an element member (children, getBoundingClientRect) loses that; one like a form-only member stays
  const formMember = (value: string | null) => !!value && value in HTMLElement.prototype && !UNREAD.has(value)
  doc.querySelectorAll('*').forEach(el => {
    // an SVG image only displays its source, so an embedded data: image stays
    const svgImage = el.namespaceURI === SVG_NS && (el.localName === 'image' || el.localName === 'feImage')
    // previews are live, where a script-scheme link is clickable; by local name, SVG's legacy
    // xlink:href (href in the XLink namespace) is checked with plain href
    for (const attr of Array.from(el.attributes)) {
      const name = attr.localName
      if (name.startsWith('on') || DROPPED.has(name) || (name === 'target' && el.localName === 'form') ||
          ((name === 'href' || name === 'src') && isScriptURL(attr.value, svgImage || name === 'src'))) el.removeAttributeNode(attr)
    }
    if ((el.localName === 'img' || el.localName === 'form') && (member(el.getAttribute('name')) || (el.localName === 'img' && member(el.id)))) {
      el.removeAttribute('name')
    }
    const form = LISTED.has(el.localName) ? (el as HTMLInputElement).form : el.localName === 'img' ? el.closest('form') : null
    if (form) for (const attr of ['name', 'id']) if (formMember(el.getAttribute(attr))) el.removeAttribute(attr)
  })
  return doc
}

// The template's own <html> or <body> attributes a selector or the layout reads, on its stand-in; the style as the
// browser serialized it
function copyRootAttributes(from: HTMLElement, to: HTMLElement): void {
  for (const { name, value } of Array.from(from.attributes)) {
    if (/^(dir|lang|class|id)$/.test(name) || (name.startsWith('data-') && !name.startsWith('data-tpdf'))) to.setAttribute(name, value)
  }
  if (from.style.cssText) to.setAttribute('style', from.style.cssText)
}

// html and body as their stand-ins display: blocks, as low in the cascade as the user agent's sheet (a first layer)
const STAND_IN_CSS = `@layer tpdf-ua{${HTML_STAND_IN},${BODY_STAND_IN}{display:block}}`

// The template in its page root as Chrome lays a document out: an html stand-in, the root scopeTemplateCSS's @scope
// matches, holding the head's styles (DOMParser hoists <style> there) and a body stand-in holding the body
export function safeInjectParsed(doc: Document, container: HTMLElement, scopeId: string): HTMLElement {
  const target = container.ownerDocument
  const html = target.createElement(HTML_STAND_IN), body = target.createElement(BODY_STAND_IN)
  copyRootAttributes(doc.documentElement, html)
  copyRootAttributes(doc.body, body)
  html.dataset['tpdfScope'] = scopeId
  for (const style of Array.from(doc.head.querySelectorAll('style'))) html.appendChild(target.importNode(style, true))
  for (const node of Array.from(doc.body.childNodes)) body.appendChild(target.importNode(node, true))
  html.appendChild(body)
  const ua = target.createElement('style')
  ua.textContent = STAND_IN_CSS
  container.replaceChildren(ua, html)
  return html
}

// body's overflow is the viewport's while html's is visible, and html's always (CSS Overflow 3): neither clips nor
// makes a formatting context there, unless containment on either keeps body's its own
export function propagateOverflow(container: HTMLElement): void {
  const html = container.querySelector<HTMLElement>(`:scope > ${HTML_STAND_IN}`), body = html?.querySelector<HTMLElement>(`:scope > ${BODY_STAND_IN}`)
  if (!html) return
  const hs = getComputedStyle(html), bs = body && getComputedStyle(body)
  const visible = (s: CSSStyleDeclaration) => s.overflowX === 'visible' && s.overflowY === 'visible'
  const contained = (s: CSSStyleDeclaration) => s.contain !== 'none' || /^(auto|hidden)$/.test((s as any).contentVisibility ?? '')
  const fromBody = !!bs && visible(hs) && !contained(hs) && !contained(bs)
  if (!visible(hs)) html.style.setProperty('overflow', 'visible', 'important')
  if (fromBody && !visible(bs)) body!.style.setProperty('overflow', 'visible', 'important')
}

// Lives in a page frame (frame.ts), a border box the page's size. translateZ(0) makes it the containing block for
// position:fixed content, and pageHPt (omitted for header/footer) anchors bottom-fixed elements to the page height.
export function createHiddenContainer(doc: Document, pageWPt: number, pageHPt?: number): HTMLDivElement {
  const div = doc.createElement('div')
  const height = pageHPt !== undefined ? `${pageHPt * PX_PER_PT}px` : 'auto'
  div.style.cssText = `position:absolute;top:0;left:0;box-sizing:border-box;width:${pageWPt * PX_PER_PT}px;height:${height};overflow:visible;transform:translateZ(0);`
  doc.body.appendChild(div)
  return div
}

const faceFamily = (rule: CSSFontFaceRule): string => familyList(rule.style.getPropertyValue('font-family'))[0] ?? ''

// daeepdf embeds TTF, OTF and TTC only: from the src the browser uses, the first url() a format()
// or extension marks as one, else the first url()
function embeddableSrc(src: string): string | null {
  const urls: { url: string; format: string }[] = []
  for (const entry of splitByTopLevelComma(src)) {
    const t = cssUrls(entry)[0]
    if (t && entry.startsWith(t.token)) urls.push({ url: t.url, format: /^\s*format\(\s*['"]?([^'")]+)/i.exec(entry.slice(t.token.length))?.[1] ?? '' })
  }
  const pick = urls.find(u => /^(?:truetype|opentype|collection)/i.test(u.format) || /\.(?:ttf|otf|ttc)(?:[?#]|$)/i.test(u.url)) ?? urls[0]
  return pick?.url ?? null
}

const stalledFile = (url: string | null): string => `font file ${url}`

// A template's faces go to the engine under its scope id, so only its own capture resolves them; `owned` collects them
// for releaseFonts once the export's PDF is written. A file the export's fetch gave up on (`gaveUp`) isn't asked again.
export async function autoRegisterFonts(
  faces: TemplateFace[], scopeId: string, owned: ManifestEntry[], gaveUp?: Set<string>, report = new ExportReport(), wait?: number,
): Promise<void> {
  const fonts = faces.flatMap(f => { const path = embeddableSrc(f.src); return f.family && path ? [{ family: f.family, path }] : [] })
  if (!fonts.length) return
  await Promise.all(fonts.map(f => {
    if (gaveUp?.has(stalledFile(f.path))) return
    const entry = { path: f.path, name: `${scopeId}/${f.family}` }
    owned.push(entry)
    return loadAndRegisterFont(entry, wait).catch((e) => {
      // the fetch's AbortSignal.timeout, which a browser without abort reasons reports as an AbortError
      if (/^(Timeout|Abort)Error$/.test(e?.name)) gaveUp?.add(stalledFile(f.path))
      report.warn('font-not-loaded', `Could not load font "${f.family}" from ${f.path}: ${e instanceof Error ? e.message : e}`, e)
    })
  }))
  invalidateGlyphCache()
}

// The faces a frame lays a template out with: none whose file the export gave up on, which the PDF can't draw, so the
// layout takes its fallback, waits on it no more, and can't change when it arrives after the page-break pass
export function facesToLay(faces: TemplateFace[], gaveUp?: Set<string>): TemplateFace[] {
  return gaveUp ? faces.filter(f => !gaveUp.has(stalledFile(embeddableSrc(f.src)))) : faces
}
