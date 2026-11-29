// Templates lay out inside a same-origin iframe whose viewport is the page, so @media,
// vw/vh and srcset resolve against the PDF page instead of the host window.
import { STOPPED_ATTR, restoreStyleAttr } from './types.js'
import { facesToLay, showAutoContents, type TemplateFace } from './prep.js'
import { PdfError } from '../shared/index.js'

type HostSheet =
  | { kind: 'link'; href: string; media: string; crossOrigin: string | null; referrerPolicy: string }
  | { kind: 'style'; css: string; media: string }

export interface HostSnapshot {
  key:         string
  htmlAttrs:   [string, string][]
  bodyAttrs:   [string, string][]
  colorScheme: string | null
  sheets:      HostSheet[]
  // what the export's waits gave up on, which its frames and font fetches share (gaveUp below)
  gaveUp:      Set<string>
  // how long its waits are, in ms, and what ends them early
  wait:        number
  signal?:     AbortSignal | undefined
  // what an export loads beside its frames, its font files, which its layouts' waits take in too
  ready?:      Promise<unknown> | undefined
}

const HOST_MARK = 'data-tpdf-host'
const appliedKey = new WeakMap<Document, string>()

// overflow:hidden keeps a classic scrollbar from shrinking the viewport below the page width
const BASE_CSS = 'html{overflow:hidden!important}html,body{margin:0!important;padding:0!important;background:transparent!important}'

// Host CSS themes templates through these: theme classes, color-mode data attributes, custom
// properties set inline. Template CSS can read what is mirrored, so a user or tenant id stays out.
const MIRRORED = /^(?:class|style|lang|dir|data-(?:[\w-]+-)?(?:theme|scheme|mode))$/
const attrsOf = (el: Element | null): [string, string][] =>
  el ? Array.from(el.attributes).filter(a => MIRRORED.test(a.name)).map(a => [a.name, a.value]) : []

function sheetText(sheet: CSSStyleSheet | null, fallback: string): string {
  try {
    // CSSOM, not textContent: CSS-in-JS libraries insertRule() into an empty <style>
    return sheet ? Array.from(sheet.cssRules, r => r.cssText).join('\n') : fallback
  } catch {
    return fallback
  }
}

// Templates use the app's CSS (framework classes, theme variables): its stylesheets, <html> and <body> attributes and
// color scheme are mirrored into every frame unless `appStyles` is false; taken once per render, shared by its frames
export function snapshotHost({ appStyles = true, wait = LOAD_WAIT_MS, signal }: { appStyles?: boolean; wait?: number | undefined; signal?: AbortSignal | undefined } = {}): HostSnapshot {
  if (!appStyles) return { key: JSON.stringify([[], null]), htmlAttrs: [], bodyAttrs: [], colorScheme: null, sheets: [], gaveUp: new Set(), wait, signal }
  const sheets: HostSheet[] = []
  for (const el of Array.from(document.querySelectorAll<HTMLLinkElement | HTMLStyleElement>('link[rel~="stylesheet"][href], style'))) {
    // a disabled link has no sheet at all, so its own flag is what says so
    if (el.sheet?.disabled || (el instanceof HTMLLinkElement && el.disabled)) continue
    if (el instanceof HTMLLinkElement) {
      sheets.push({ kind: 'link', href: el.href, media: el.media, crossOrigin: el.crossOrigin, referrerPolicy: el.referrerPolicy })
    } else {
      sheets.push({ kind: 'style', css: sheetText(el.sheet, el.textContent), media: el.media })
    }
  }
  for (const sheet of document.adoptedStyleSheets ?? []) {
    if (!sheet.disabled) sheets.push({ kind: 'style', css: sheetText(sheet, ''), media: sheet.media.mediaText })
  }
  const colorScheme = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')?.content ?? null
  const htmlAttrs = attrsOf(document.documentElement)
  const bodyAttrs = attrsOf(document.body)
  return { key: JSON.stringify([sheets, colorScheme]), htmlAttrs, bodyAttrs, colorScheme, sheets, gaveUp: new Set(), wait, signal }
}

function syncAttrs(target: Element, attrs: [string, string][]): void {
  const keep = new Set(attrs.map(([n]) => n))
  for (const { name } of Array.from(target.attributes)) if (!keep.has(name)) target.removeAttribute(name)
  for (const [n, v] of attrs) if (target.getAttribute(n) !== v) target.setAttribute(n, v)
}

// A load that never settles (a server that sends its headers and holds the body) must not hold the export forever:
// every network wait gives up after this long
export const LOAD_WAIT_MS = 10000

// Waits for `load` until the deadline, `wait` ms, where `cancel` stops what is still loading, so it can't land in a
// capture later; an abort ends the wait at once, for the export to stop at its next step
async function deadline(load: Promise<unknown>, cancel: () => void, { wait, signal }: Waits): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined, onAbort: (() => void) | undefined
  const late = await Promise.race([
    load.then(() => false, () => false),
    new Promise<boolean>(resolve => {
      timer = setTimeout(resolve, wait, true)
      signal?.addEventListener('abort', onAbort = () => resolve(true), { once: true })
    }),
  ])
  clearTimeout(timer)
  if (onAbort) signal?.removeEventListener('abort', onAbort)
  if (late) cancel()
}

// Resolves once every mirrored <link> has loaded or failed, or at the deadline, where an export's frame (`cancel`)
// drops those still loading; stylesheets are rebuilt only when the host's set changed since this document's last sync
export function applyHost(doc: Document, host: HostSnapshot, cancel = false): Promise<void> {
  syncAttrs(doc.documentElement, host.htmlAttrs)
  syncAttrs(doc.body, host.bodyAttrs)
  if (appliedKey.get(doc) === host.key) return Promise.resolve()
  appliedKey.set(doc, host.key)

  for (const old of Array.from(doc.head.querySelectorAll(`[${HOST_MARK}]`))) old.remove()
  const anchor = doc.head.querySelector('[data-tpdf-base]')
  const loads: Promise<void>[] = [], loading = new Set<HTMLLinkElement>()
  const add = (node: HTMLElement) => { node.setAttribute(HOST_MARK, ''); doc.head.insertBefore(node, anchor) }

  if (host.colorScheme !== null) {
    const meta = doc.createElement('meta')
    meta.name = 'color-scheme'
    meta.content = host.colorScheme
    add(meta)
  }
  for (const s of host.sheets) {
    if (s.kind === 'style') {
      const style = doc.createElement('style')
      if (s.media) style.media = s.media
      style.textContent = s.css
      add(style)
      continue
    }
    const link = doc.createElement('link')
    link.rel = 'stylesheet'
    // the host's live media, not its markup: the media="print" onload="this.media='all'"
    // async-CSS pattern has already flipped it, and on* attributes are never copied
    if (s.media) link.media = s.media
    if (s.crossOrigin !== null) link.crossOrigin = s.crossOrigin
    if (s.referrerPolicy) link.referrerPolicy = s.referrerPolicy
    loading.add(link)
    loads.push(new Promise<void>(resolve => { link.onload = link.onerror = () => { loading.delete(link); resolve() } }))
    link.href = s.href
    add(link)
  }
  return deadline(Promise.all(loads), () => { if (cancel) for (const link of loading) link.remove() }, host)
}

// WebKit shrinks a frame's viewport with any ancestor zoom (the README scales the preview so), so the frame cancels the
// inherited zoom and is scaled down visually instead, by its shrink too (shrinkFrame)
function cancelAncestorZoom(frame: HTMLIFrameElement): void {
  let zoom = 1
  for (let el = frame.parentElement; el; el = el.parentElement) zoom *= parseFloat(getComputedStyle(el).zoom) || 1
  const scale = zoom * (shrinks.get(frame) ?? 1)
  frame.style.zoom      = zoom === 1 ? '' : String(1 / zoom)
  frame.style.transform = scale === 1 ? '' : `scale(${scale})`
}

// A preview card's frame showing a page laid out wider than the paper, shrunk onto it as the export shrinks it
const shrinks = new WeakMap<HTMLIFrameElement, number>()
export function shrinkFrame(frame: HTMLIFrameElement, shrink: number): void {
  shrinks.set(frame, shrink)
  cancelAncestorZoom(frame)
}

export interface PageFrame {
  frame: HTMLIFrameElement
  doc:   Document
}

export function attached(container: HTMLElement): void {
  if (!container.isConnected) throw new PdfError('container-detached', '[daeepdf] The preview container must be attached to the document.')
}

// srcdoc with a doctype, as about:blank is in quirks mode, and no sandbox, in which WebKit drops the host's load
// listeners (templates are script-free anyway). Only an export's frame, one capture long, cuts loads off in time
export async function createPageFrame(
  parent:   HTMLElement,
  widthPx:  number,
  heightPx: number,
  host:     HostSnapshot,
  kind:     'export' | 'measure' | 'card' = 'export',
): Promise<PageFrame> {
  const preview = kind === 'card'
  attached(parent)
  const frame = document.createElement('iframe')
  frame.srcdoc = '<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>'
  frame.style.cssText = preview
    ? `display:block;width:${widthPx}px;height:${heightPx}px;border:0;transform-origin:0 0;`
    : `position:fixed;top:-99999px;left:-99999px;width:${widthPx}px;height:${heightPx}px;border:0;visibility:hidden;pointer-events:none;`
  await new Promise<void>(resolve => { frame.addEventListener('load', () => resolve(), { once: true }); parent.appendChild(frame) })

  cancelAncestorZoom(frame)
  // the frame's own resize event is what fires when an ancestor's zoom changes later
  frame.contentWindow!.addEventListener('resize', () => cancelAncestorZoom(frame))
  // a preview form has no action left, so a click or Enter would submit to the frame's own URL in the host page
  if (preview) frame.contentWindow!.addEventListener('submit', e => e.preventDefault(), true)

  const doc  = frame.contentDocument!
  const base = doc.createElement('base')
  base.href   = document.baseURI
  base.target = '_parent'
  doc.head.appendChild(base)
  const baseStyle = doc.createElement('style')
  baseStyle.dataset['tpdfBase'] = ''
  baseStyle.textContent = BASE_CSS
  doc.head.appendChild(baseStyle)

  // an export's frames, all made from its one host snapshot, share its record of what the export gave up on
  if (kind === 'export') gaveUp.set(doc, host.gaveUp)
  waits.set(doc, host)
  // an export's frame lays its template out while the app's stylesheets load, so one wait takes both (waitForLayout)
  const styled = applyHost(doc, host, kind === 'export')
  if (kind === 'export') hostLoads.set(doc, styled)
  else await styled
  return { frame, doc }
}

// Chrome keeps a <select>'s baseline from a layout made before its web font arrived, so the
// content is laid out again from scratch; the style attribute goes back exactly as it was
function relayout(root: Element): void {
  const el = root as HTMLElement
  const attr = el.getAttribute('style')
  el.style.setProperty('display', 'none', 'important')
  void el.offsetHeight
  restoreStyleAttr(el, attr)
}

// An <img> stops loading once nothing names a source for it: its <picture>'s sources, then its srcset and src
function stopLoading(img: HTMLImageElement): void {
  img.setAttribute(STOPPED_ATTR, img.currentSrc || img.src || img.srcset)
  if (img.parentElement?.localName === 'picture') for (const source of Array.from(img.parentElement.querySelectorAll('source'))) source.removeAttribute('srcset')
  img.removeAttribute('srcset')
  img.removeAttribute('src')
}

// What an export gave up waiting for, which its later waits (the next band, a relayout) stop or skip at once: <img>s by
// URL (as written with a srcset or <picture>, Chrome hiding the pick while one loads), font faces and files (prep.ts)
const gaveUp = new WeakMap<Document, Set<string>>()
type Waits = Pick<HostSnapshot, 'wait' | 'signal' | 'ready'>
const waits = new WeakMap<Document, Waits>()
const waitsOf = (doc: Document): Waits => waits.get(doc) ?? { wait: LOAD_WAIT_MS }
export const gaveUpIn = (doc: Document): Set<string> | undefined => gaveUp.get(doc)
const imgKey = (img: HTMLImageElement): string => {
  const picture = img.parentElement?.localName === 'picture' ? img.parentElement : null
  return picture || img.srcset ? (picture ?? img).outerHTML : img.src
}
const faceKey = (f: FontFace): string => `@font-face ${f.family}|${f.style}|${f.weight}|${f.stretch}|${f.unicodeRange}`

// An export frame's app stylesheets still loading, for its first layout's wait
const hostLoads = new WeakMap<Document, Promise<void>>()

// The template faces a frame's <style> lays out, so the ones whose files the export gave up on can be taken out
const laidFaces = new WeakMap<Element, TemplateFace[]>()
export const layFaces = (style: Element, faces: TemplateFace[]): void => void laidFaces.set(style, faces)

// Takes the faces whose files the export gave up on out of root's layout, as the PDF can't draw them; whether any went
function retireFaces(root: Element): boolean {
  const given = gaveUp.get(root.ownerDocument)
  let retired = false
  for (const style of Array.from(root.querySelectorAll('style'))) {
    const faces = laidFaces.get(style), kept = faces && given ? facesToLay(faces, given) : faces
    if (!faces || !kept || kept.length === faces.length) continue
    style.textContent = kept.map(f => f.css).join('\n')
    laidFaces.set(style, kept)
    retired = true
  }
  return retired
}

// Images and fonts under one deadline (an unloaded <img> lays out at zero width), where an <img> in a root daeepdf laid
// out (`cancel`) stops loading; returns whether a font, or an <img> it couldn't stop, has arrived since
export async function waitForLayout(root: Element, cancel = false): Promise<() => boolean> {
  const doc = root.ownerDocument
  const stale = cancel ? gaveUp.get(doc) ?? new Set<string>() : null
  const imgs = Array.from(root.querySelectorAll('img')).filter(img => {
    if (img.loading === 'lazy') img.loading = 'eager'
    if (img.complete) return false
    // stopped at once, as the earlier wait left it, so the layout stays the one measured before the break pass
    if (stale?.has(imgKey(img))) { stopLoading(img); return false }
    return true
  })
  const pending = imgs.map(img => new Promise(resolve => {
    img.addEventListener('load', resolve, { once: true })
    img.addEventListener('error', resolve, { once: true })
  }))
  // laid out first, so the fonts it needs are loading when fonts.ready is asked
  void root.getBoundingClientRect()
  // fonts.ready would wait on a face given up on as well, which CSS can't stop: with one of those loading, the other
  // loading faces are waited for
  const faces = Array.from(doc.fonts).filter(f => f.status === 'loading')
  const ready = faces.some(f => stale?.has(faceKey(f)))
    ? Promise.all(faces.filter(f => !stale!.has(faceKey(f))).map(f => f.loaded.catch(() => undefined)))
    : doc.fonts.ready
  const giveUp = () => {
    if (!stale) return
    gaveUp.set(doc, stale)
    for (const img of imgs) if (!img.complete) { stale.add(imgKey(img)); stopLoading(img) }
    for (const f of doc.fonts) if (f.status === 'loading') stale.add(faceKey(f))
  }
  // the app's stylesheets and the export's font files load beside the template's own, under the same deadline
  const host = hostLoads.get(doc), files = waitsOf(doc).ready
  hostLoads.delete(doc)
  await deadline(Promise.all([...pending, ready, host, files]), giveUp, waitsOf(doc))
  // a box an app stylesheet makes content-visibility:auto is shown as the template's are (propagateOverflow isn't run
  // again: it reads its own override as the template's)
  if (host) showAutoContents(root)
  if (stale) {
    await files
    if (retireFaces(root)) {
      // laid out first, so the faces the text falls back to have started loading; fonts.ready would wait on the retired
      relayout(root)
      void root.getBoundingClientRect()
      const fallbacks = Array.from(doc.fonts).filter(f => f.status === 'loading' && !stale.has(faceKey(f)))
      await deadline(Promise.all(fallbacks.map(f => f.loaded.catch(() => undefined))), giveUp, waitsOf(doc))
    }
  }
  relayout(root)
  await nextFrames()
  const fonts = Array.from(doc.fonts).filter(f => f.status === 'loading'), loading = imgs.filter(img => !img.complete)
  return () => fonts.some(f => f.status === 'loaded') || loading.some(img => img.complete)
}

// Captures `root` once it has laid out, and again once, with a warning, if a load the wait gave up on arrived
// meanwhile: the page breaks and the page count were taken from the layout before it
export async function settledCapture<T>(root: Element, cancel: boolean, capture: () => Promise<T>): Promise<T> {
  for (let pass = 1; ; pass++) {
    const late = await waitForLayout(root, cancel)
    const result = await capture()
    if (pass > 1 || !late()) return result
    console.warn(`[daeepdf] A font or image arrived after the ${waitsOf(root.ownerDocument).wait / 1000} s wait for it, while the page was being captured – it was captured again.`)
  }
}

// A hidden page (a background tab, a hidden webview) runs no frames until it is shown, though
// layout still works, so the wait is skipped there and ends if the page is hidden midway.
function nextFrames(): Promise<void> {
  if (document.hidden) return Promise.resolve()
  return new Promise(resolve => {
    const done = () => { document.removeEventListener('visibilitychange', done); resolve() }
    document.addEventListener('visibilitychange', done)
    requestAnimationFrame(() => requestAnimationFrame(done))
  })
}
