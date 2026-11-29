import initEngine from './src/daegun/index.js'
import { triggerDownload, safeName } from './src/download.js'
import { renderHTMLtoPDF, previewHTML } from './src/capture/index.js'
import { ExportReport, PdfError, type BookmarkEntry, type PageConfig, type PageMargins, type PDFSecurity, type PdfWarning } from './src/shared/index.js'
import type { HTMLToPDFOptions } from './src/capture/index.js'

export { PdfError }
export type { PdfWarning, PdfWarningCode, PdfErrorCode } from './src/shared/index.js'

// Lengths are pt as numbers, or strings in mm, cm, in, pt or px, like "20mm"
export type Length = number | string
export type PageSize = 'A3' | 'A4' | 'A5' | 'Letter' | 'Legal' | 'Tabloid' | { width: Length; height: Length }
export type Band = string | ((at: { page: number; pages: number }) => string)
export type Permission = 'print' | 'copy' | 'edit' | 'annotate' | 'fill'
export interface Bookmark { title: string; target: string | { page: number; y?: Length }; children?: Bookmark[] }

export interface PdfOptions {
  /** The paper: a name or { width, height }. Default 'A4', or the template's @page size. */
  size?:         PageSize
  /** Turns the paper sideways. Default: the template's @page orientation, else portrait. */
  landscape?:    boolean
  /** Space around the content on every page, one length or per side. Default 0, or the template's @page margin. */
  margin?:       Length | { top?: Length; right?: Length; bottom?: Length; left?: Length }
  /** Scales content wider than the page down to fit it, as Chrome's print does. Default true. */
  shrinkToFit?:  boolean
  /** HTML at the top of every page, or a function of { page, pages } returning it. In the template's fonts. */
  header?:       Band
  /** HTML at the bottom of every page, or a function of { page, pages } returning it. In the template's fonts. */
  footer?:       Band
  /** The document's title, shown in the viewer's title bar. Required with pdfUA. */
  title?:        string
  author?:       string
  subject?:      string
  /** The app that made the document. */
  creator?:      string
  keywords?:     string[]
  /** The text's language, like 'en-US', for screen readers. Default: the template's <html lang>. */
  language?:     string
  /** true builds them from the h1 to h6 headings; or a list of { title, target, children }. Default none. */
  bookmarks?:    boolean | Bookmark[]
  /** Tags the structure, so screen readers can read it. Default true. */
  accessible?:   boolean
  /** PDF/A-4, for archiving. Default false. */
  pdfA?:         boolean
  /** PDF/UA-2, for accessibility; needs a title. Default false. */
  pdfUA?:        boolean
  /** AES-256 encryption: a password to open it, and what a viewer may do (all when allow is left out). Default none. */
  security?:     { password?: string; ownerPassword?: string; allow?: Permission[] }
  /** Form fields stay fillable; false prints them as they show. Default true. */
  fillable?:     boolean
  /** A TTF or OTF file's URL for text in no declared font, which is otherwise left out. */
  fallbackFont?: string
  /** The app page's own stylesheets apply to the template too. Default true. */
  useAppStyles?: boolean
  /** How long to wait for fonts, images and stylesheets to load, in ms; a font or image still loading is left out. Default 10000. */
  loadTimeout?:  number
  /** Throws a PdfError instead of finishing with warnings. Default false. */
  strict?:       boolean
  /** Stops the export: it throws a PdfError with the code 'aborted'. */
  signal?:       AbortSignal
}

export interface PdfFile {
  readonly bytes:    Uint8Array
  readonly pages:    number
  /** What the export left out or drew another way, each with a code. */
  readonly warnings: readonly PdfWarning[]
  blob(): Blob
  /** Saves the file; .pdf is added to a name without it. */
  download(filename: string): void
}

// For HTML text or a quoted attribute value; & goes first, or the entities below would be escaped again
function escape(text: string): string {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const SIZES = ['A3', 'A4', 'A5', 'Letter', 'Legal', 'Tabloid']
const PERMISSIONS: Permission[] = ['print', 'copy', 'edit', 'annotate', 'fill']
const UNIT_PT: Record<string, number> = { pt: 1, px: 0.75, in: 72, cm: 72 / 2.54, mm: 72 / 25.4 }

const show = (v: unknown): string => typeof v === 'string' ? JSON.stringify(v) : typeof v === 'function' ? 'a function' : Array.isArray(v) ? 'an array' : String(v)
const fail = (message: string): never => { throw new PdfError('invalid-option', `[daeepdf] ${message}`) }
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

// The closest of `names` to a misspelled one, within a third of its letters
function closest(name: string, names: string[]): string | undefined {
  const distance = (a: string, b: string): number => {
    let row = Array.from({ length: b.length + 1 }, (_, j) => j)
    for (let i = 1; i <= a.length; i++) {
      const next = [i]
      for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
      row = next
    }
    return row[b.length]!
  }
  const best = names.map(n => [n, distance(name.toLowerCase(), n.toLowerCase())] as const).sort((a, b) => a[1] - b[1])[0]
  return best && best[1] <= Math.max(1, Math.round(name.length / 3)) ? best[0] : undefined
}

function onlyKeys(value: Record<string, unknown>, keys: string[], what: string): void {
  for (const key of Object.keys(value)) {
    if (keys.includes(key)) continue
    const near = closest(key, keys)
    fail(`${what} has no "${key}"${near ? ` – did you mean "${near}"?` : `. It takes ${keys.map(k => `"${k}"`).join(', ')}.`}`)
  }
}

function length(value: unknown, name: string): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  const m = typeof value === 'string' ? /^\s*(\d+(?:\.\d+)?|\.\d+)\s*(mm|cm|in|pt|px)\s*$/i.exec(value) : null
  if (!m) return fail(`${name} must be a number of pt or a length with mm, cm, in, pt or px, like "20mm" – got ${show(value)}.`)
  return +m[1]! * UNIT_PT[m[2]!.toLowerCase()]!
}

const bool = (v: unknown, name: string) => { if (typeof v !== 'boolean') fail(`${name} must be true or false – got ${show(v)}.`) }
const text = (v: unknown, name: string) => { if (typeof v !== 'string') fail(`${name} must be a string – got ${show(v)}.`) }
const band = (v: unknown, name: string) => { if (typeof v !== 'string' && typeof v !== 'function') fail(`${name} must be HTML or a function ({ page, pages }) returning HTML – got ${show(v)}.`) }

function checkBookmarks(v: unknown, name: string): void {
  if (typeof v === 'boolean') return
  if (!Array.isArray(v)) return fail(`${name} must be true, to build them from the headings, or a list of { title, target } – got ${show(v)}.`)
  v.forEach((b: unknown, i) => {
    const at = `${name}[${i}]`
    if (!isObject(b)) return fail(`${at} must be { title, target } – got ${show(b)}.`)
    onlyKeys(b, ['title', 'target', 'children'], at)
    text(b['title'], `${at}.title`)
    const target = b['target']
    if (isObject(target)) {
      onlyKeys(target, ['page', 'y'], `${at}.target`)
      if (!Number.isInteger(target['page']) || (target['page'] as number) < 1) fail(`${at}.target.page must be a page number from 1 – got ${show(target['page'])}.`)
      if (target['y'] !== undefined) length(target['y'], `${at}.target.y`)
    } else if (typeof target !== 'string' || !target.replace(/^#/, '')) fail(`${at}.target must be an element's id, like "#intro", or { page, y } – got ${show(target)}.`)
    if (b['children'] !== undefined) checkBookmarks(b['children'], `${at}.children`)
  })
}

const CHECKS: Record<keyof PdfOptions, (v: unknown, name: string) => void> = {
  size: (v, name) => {
    if (typeof v === 'string') { if (!SIZES.includes(v)) fail(`${name} ${show(v)} isn't a size: use ${SIZES.map(s => `"${s}"`).join(', ')}, or { width, height }.`); return }
    if (!isObject(v)) return fail(`${name} must be a size name or { width, height } – got ${show(v)}.`)
    onlyKeys(v, ['width', 'height'], name)
    length(v['width'], `${name}.width`)
    length(v['height'], `${name}.height`)
  },
  landscape: bool,
  margin: (v, name) => {
    if (!isObject(v)) { length(v, name); return }
    onlyKeys(v, ['top', 'right', 'bottom', 'left'], name)
    for (const [side, value] of Object.entries(v)) if (value !== undefined) length(value, `${name}.${side}`)
  },
  shrinkToFit: bool,
  header: band,
  footer: band,
  title: text,
  author: text,
  subject: text,
  creator: text,
  keywords: (v, name) => { if (!Array.isArray(v) || v.some(k => typeof k !== 'string')) fail(`${name} must be a list of strings – got ${show(v)}.`) },
  language: text,
  bookmarks: checkBookmarks,
  accessible: bool,
  pdfA: bool,
  pdfUA: bool,
  security: (v, name) => {
    if (!isObject(v)) return fail(`${name} must be { password?, ownerPassword?, allow? } – got ${show(v)}.`)
    onlyKeys(v, ['password', 'ownerPassword', 'allow'], name)
    if (v['password'] !== undefined) text(v['password'], `${name}.password`)
    if (v['ownerPassword'] !== undefined) text(v['ownerPassword'], `${name}.ownerPassword`)
    const allow = v['allow']
    if (allow === undefined) return
    if (!Array.isArray(allow)) return fail(`${name}.allow must be a list of ${PERMISSIONS.map(p => `"${p}"`).join(', ')} – got ${show(allow)}.`)
    for (const p of allow) {
      if (PERMISSIONS.includes(p)) continue
      const near = typeof p === 'string' ? closest(p, PERMISSIONS) : undefined
      fail(`${name}.allow has ${show(p)}, which isn't a permission${near ? ` – did you mean "${near}"?` : `: use ${PERMISSIONS.map(q => `"${q}"`).join(', ')}.`}`)
    }
  },
  fillable: bool,
  fallbackFont: text,
  useAppStyles: bool,
  // setTimeout's own limit: past it the wait ends at once
  loadTimeout: (v, name) => { if (typeof v !== 'number' || !(v >= 0 && v <= 2 ** 31 - 1)) fail(`${name} must be a number of ms from 0 to 2,147,483,647 – got ${show(v)}.`) },
  strict: bool,
  signal: (v, name) => { if (!(v instanceof AbortSignal)) fail(`${name} must be an AbortSignal, like controller.signal – got ${show(v)}.`) },
}

function checkOptions(options: unknown): PdfOptions {
  if (options === undefined) return {}
  if (!isObject(options)) return fail(`The options must be an object – got ${show(options)}.`)
  onlyKeys(options, Object.keys(CHECKS), 'The options object')
  for (const [key, value] of Object.entries(options)) if (value !== undefined) CHECKS[key as keyof PdfOptions](value, key)
  return options as PdfOptions
}

function checkHtml(html: unknown): string {
  return typeof html === 'string' ? html : fail(`The HTML must be a string – got ${show(html)}.`)
}

// What a caller's own header or footer threw, carried out to the caller as it is: a string or a number thrown can't be
// told apart from daeepdf's own faults any other way
class CallerThrow { constructor(readonly value: unknown) {} }

const toBand = (b: Band | undefined) => b === undefined ? undefined : typeof b === 'string' ? () => b : (page: number, pages: number) => {
  try { return String(b({ page, pages }) ?? '') } catch (e) { throw new CallerThrow(e) }
}

function toMargin(m: PdfOptions['margin']): PageMargins | undefined {
  if (m === undefined) return undefined
  if (!isObject(m)) { const all = length(m, 'margin'); return { top: all, right: all, bottom: all, left: all } }
  const side = (v: Length | undefined) => v === undefined ? 0 : length(v, 'margin')
  return { top: side(m.top), right: side(m.right), bottom: side(m.bottom), left: side(m.left) }
}

function toConfig(o: PdfOptions): PageConfig {
  const size = o.size === undefined || typeof o.size === 'string' ? o.size : { width: length(o.size.width, 'size.width'), height: length(o.size.height, 'size.height') }
  return {
    size, orientation: o.landscape === undefined ? undefined : o.landscape ? 'landscape' : 'portrait', margin: toMargin(o.margin),
    shrinkToFit: o.shrinkToFit, useAppStyles: o.useAppStyles, fallbackFont: o.fallbackFont,
  }
}

const toBookmarks = (items: Bookmark[], level = 0): BookmarkEntry[] => items.flatMap(b => [
  typeof b.target === 'string'
    ? { title: b.title, target: b.target.replace(/^#/, ''), level }
    : { title: b.title, page: b.target.page, y: b.target.y === undefined ? 0 : length(b.target.y, 'bookmark y'), level },
  ...toBookmarks(b.children ?? [], level + 1),
])

// What allow lists is allowed, all of it when it's left out; annotating lets a viewer fill fields too, as PDF ties them
function toSecurity(s: PdfOptions['security']): PDFSecurity | null {
  if (!s) return null
  const allow = new Set(s.allow ?? PERMISSIONS)
  return {
    userPassword: s.password ?? '', ...s.ownerPassword !== undefined && { ownerPassword: s.ownerPassword },
    permissions: { print: allow.has('print'), copy: allow.has('copy'), modify: allow.has('edit'), annotate: allow.has('annotate'), fillForms: allow.has('fill') || allow.has('annotate') },
  }
}

const loadEngine = (): Promise<void> => initEngine().then(() => undefined, e => {
  throw new PdfError('engine-not-loaded', `[daeepdf] The engine, daegun.wasm, couldn't be loaded – it must be served beside daeepdf's module (see Installation): ${e instanceof Error ? e.message : e}`, [], { cause: e })
})

// Every error is a PdfError with a code, a fault of daeepdf's own as 'internal' with the original as its cause; what a
// caller's header or footer threw is passed on as it is
async function guard<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (e) {
    if (e instanceof CallerThrow) throw e.value
    if (e instanceof PdfError) throw e
    throw new PdfError('internal', `[daeepdf] ${e instanceof Error ? e.message : String(e)}`, [], { cause: e })
  }
}

const defined = <T extends object>(o: T): { [K in keyof T]?: Exclude<T[K], undefined> } =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> }

const pdfName = (filename: unknown): string => {
  if (typeof filename !== 'string' || !filename.trim()) return fail(`The filename must be a non-empty string, like "invoice.pdf" – got ${show(filename)}.`)
  return /\.pdf$/i.test(filename.trim()) ? filename.trim() : `${filename.trim()}.pdf`
}

function render(html: string, options?: PdfOptions): Promise<PdfFile> {
  return guard(async () => {
    const source = checkHtml(html), o = checkOptions(options), report = new ExportReport()
    await loadEngine()
    const engine: HTMLToPDFOptions = {
      metadata: defined({ title: o.title, author: o.author, subject: o.subject, keywords: o.keywords, creator: o.creator, language: o.language }),
      security: toSecurity(o.security), bookmarks: o.bookmarks === true ? true : o.bookmarks ? toBookmarks(o.bookmarks) : undefined,
      header: toBand(o.header), footer: toBand(o.footer),
      taggedPdf: o.accessible !== false, pdfA: o.pdfA, pdfUA: o.pdfUA, fillable: o.fillable,
      report, strict: o.strict, signal: o.signal, loadTimeout: o.loadTimeout,
    }
    const bytes = await renderHTMLtoPDF(source, toConfig(o), engine)
    const warnings = Object.freeze([...report.warnings])
    return Object.freeze({
      bytes, pages: report.pages, warnings,
      blob: () => new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/pdf' }),
      download: (filename: string) => triggerDownload(bytes, pdfName(filename)),
    })
  })
}

const pdf = {
  render,

  download(html: string, filename: string, options?: PdfOptions): Promise<PdfFile> {
    return guard(async () => {
      const name = pdfName(filename)
      const file = await render(html, options)
      file.download(name)
      return file
    })
  },

  preview(html: string, container: HTMLElement, options?: PdfOptions): Promise<void> {
    return guard(async () => {
      const source = checkHtml(html), o = checkOptions(options)
      if (!(container instanceof Element)) fail(`The container must be an element of the page – got ${show(container)}.`)
      await previewHTML(source, container, toConfig(o), { header: toBand(o.header), footer: toBand(o.footer), loadTimeout: o.loadTimeout, signal: o.signal })
    })
  },

  warmup: (): Promise<void> => loadEngine(),
  escape,
  safeName,
}

export default pdf
