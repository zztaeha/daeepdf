// Bands are callbacks (page, totalPages) => html: a static one is one line, and per-page logic needs no placeholders
import type { DrawCommand, ExportReport } from '../shared/index.js'
import type { ManifestEntry } from '../daegun/fonts.js'
import { PX_PER_PT, type FontBridgeMap, type WalkerCtx } from './types.js'
import { walkRoot } from './walk.js'
import { parseSafeHTML, safeInjectParsed, createHiddenContainer, autoRegisterFonts, facesToLay, nextScopeId, showAutoContents, propagateOverflow, type Fallback, type TemplateFace } from './prep.js'
import { LOAD_WAIT_MS, gaveUpIn, layFaces, settledCapture } from './frame.js'
import { prefetchImages } from './images.js'
import type { PageDecls } from './pagebox.js'

export type PageChromeFn = (page: number, totalPages: number) => string

// fallback: the font text in no declared font takes
export interface Template { parsed: Document; scopeId: string; faces: TemplateFace[]; page: PageDecls; fallback?: string | undefined }

export function parseTemplate(html: string, scopeId = nextScopeId(), report?: ExportReport, fallback?: Fallback): Template {
  const faces: TemplateFace[] = [], page: PageDecls = {}
  return { parsed: parseSafeHTML(html, scopeId, faces, page, report, fallback), scopeId, faces, page, fallback: fallback?.url }
}

export function layTemplate(template: Template, doc: Document, widthPt: number, heightPt?: number): HTMLDivElement {
  const container = createHiddenContainer(doc, widthPt, heightPt)
  const html = safeInjectParsed(template.parsed, container, template.scopeId)
  // in the html stand-in, where its rules are the template's own (fonts.ts templateFamilies)
  const faces = facesToLay(template.faces, gaveUpIn(doc))
  if (faces.length) {
    const style = Object.assign(doc.createElement('style'), { textContent: faces.map(f => f.css).join('\n') })
    layFaces(style, faces)
    html.prepend(style)
  }
  // after attaching: a stylesheet's content-visibility only resolves on an attached node
  showAutoContents(container)
  propagateOverflow(container)
  return container
}

export interface ChromeCapture { commands: DrawCommand[]; height: number }

// A band laid out in its template's fonts and fallback, its own @font-face rules after them, so they win for a family
// both name
export function bandTemplate(html: string, parent: Pick<Template, 'faces' | 'fallback'>, scopeId?: string, report?: ExportReport): Template {
  const inherited = parent.faces
  const band = parseTemplate(html, scopeId, report, parent.fallback ? { url: parent.fallback, families: inherited.map(f => f.family) } : undefined)
  return inherited.length ? { ...band, faces: [...inherited.filter(f => !band.faces.some(o => o.css === f.css)), ...band.faces] } : band
}

// One page's header or footer at its own (0, 0), walked with its height as the page's, so page 1 holds all of it
// (index.ts moves it into place); bands with the same @font-face rules share a scope from `scopes`, the export's
export async function captureChrome(
  fn: PageChromeFn, page: number, totalPages: number, pageWidthPt: number, fonts: FontBridgeMap, doc: Document, owned: ManifestEntry[],
  scopes: Map<string, string>, shared: Partial<WalkerCtx> = {}, parent: Pick<Template, 'faces' | 'fallback'> = { faces: [] },
): Promise<ChromeCapture> {
  // every page is asked, so a page without one skips the layout
  const html = fn(page, totalPages)
  if (!html) return { commands: [], height: 0 }
  const report = shared.raster?.report
  let template = bandTemplate(html, parent, undefined, report)
  const faces = template.faces.map(f => f.css).join('\n'), scope = scopes.get(faces)
  if (scope) template = bandTemplate(html, parent, scope, report)
  else {
    scopes.set(faces, template.scopeId)
    await autoRegisterFonts(template.faces, template.scopeId, owned, gaveUpIn(doc), report, shared.raster?.wait)
  }
  const container = layTemplate(template, doc, pageWidthPt)
  if (shared.images) prefetchImages(container, shared.images, shared.raster?.wait ?? LOAD_WAIT_MS)
  try {
    // the frame is new per export: its fonts and images may still be loading on first use
    return await settledCapture(container, true, async () => {
      const height = container.scrollHeight / PX_PER_PT
      // nothing to draw, and a zero page height would divide by zero in pagination
      if (!height) return { commands: [], height }
      const { commands } = await walkRoot(container, pageWidthPt, height, fonts, shared)
      // paginate() puts what lies below its height (hidden by a clip or containment) on a later page at that page's
      // y, which on page 1 lands in the band; it goes, as paginateSpan already drops a box that starts there
      return { commands: commands.filter(cmd => cmd.page === 1), height }
    })
  } finally {
    container.remove()
  }
}
