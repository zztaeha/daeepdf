// A template's canvas, as Chrome prints a document's: the background html takes, else body's (CSS Backgrounds 3), over
// every page
import { BODY_STAND_IN, HTML_STAND_IN } from './types.js'
import { isTransparentColor, styleOf } from './css/css.js'

// The template's html and body stand-ins in a page root; null for a root holding no template (fromDOM's own element)
export function standIns(root: Element): { html: HTMLElement; body: HTMLElement | null } | null {
  const html = root.querySelector<HTMLElement>(`:scope > ${HTML_STAND_IN}`)
  return html && { html, body: html.querySelector<HTMLElement>(`:scope > ${BODY_STAND_IN}`) }
}

// Containment of any kind, from contain, content-visibility or a size container
export const isContained = (s: CSSStyleDeclaration): boolean =>
  s.contain !== 'none' || /^(auto|hidden)$/.test((s as any).contentVisibility ?? '') || /size/.test(s.getPropertyValue('container-type'))

const painted = (s: CSSStyleDeclaration) => !isTransparentColor(s.backgroundColor) || s.backgroundImage !== 'none'

// Whose background the canvas takes: html's, else body's where neither is contained (CSS Containment 2); null for none
export function canvasSource(html: HTMLElement, body: HTMLElement | null): HTMLElement | null {
  const hs = styleOf(html)
  if (painted(hs)) return html
  const bs = body && styleOf(body)
  return bs && painted(bs) && !isContained(hs) && !isContained(bs) ? body : null
}

// attachment stays scroll: Chrome's print lays the canvas out the same when html's or body's is fixed
const LAYER_PROPS = ['image', 'position', 'size', 'repeat', 'blend-mode']

// Chrome lays the layers out on html's border box moved to the page's origin, `root`'s top left, whatever html's margin
// or background-origin: the box's padding box is that, its transparent border reaching `area` (client coordinates)
export function canvasBox(source: HTMLElement, html: HTMLElement, root: Element, area: DOMRect, into: HTMLElement): HTMLElement {
  const s = styleOf(source), r = html.getBoundingClientRect(), o = root.getBoundingClientRect(), at = into.getBoundingClientRect()
  const box = new DOMRect(o.left, o.top, r.width, r.height)
  const left = Math.min(area.left, box.left), top = Math.min(area.top, box.top)
  const right = Math.max(area.right, box.right), bottom = Math.max(area.bottom, box.bottom)
  const el = into.ownerDocument.createElement('div')
  el.style.cssText = 'all:revert!important;position:absolute!important;box-sizing:content-box!important;margin:0!important;padding:0!important;' +
    `left:${left - at.left}px!important;top:${top - at.top}px!important;width:${box.width}px!important;height:${box.height}px!important;` +
    `border:solid transparent!important;border-width:${box.top - top}px ${right - box.right}px ${bottom - box.bottom}px ${box.left - left}px!important;` +
    `background-origin:padding-box!important;background-clip:border-box!important;background-color:${s.backgroundColor}!important`
  for (const p of LAYER_PROPS) el.style.setProperty(`background-${p}`, s.getPropertyValue(`background-${p}`), 'important')
  return el
}
