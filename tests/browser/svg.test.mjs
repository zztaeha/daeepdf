// SVG in a real layout engine: the vector converter in a page, and daeepdf's print of each case against Chrome's
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import zlib from 'node:zlib'
import { browserUnavailable, devtools, hasTestFont, runPage, runSuitePage } from '../helpers/browser.mjs'
import { staticCff2, tablesOf } from '../helpers/fontkit.mjs'
import { FONT, ROOT } from '../helpers/fixtures.mjs'
import { allText, hash2B, readPdf } from '../helpers/pdfread.mjs'
import { POPPLER, raster, verapdf } from '../helpers/tools.mjs'

// a src module the suite's bundle doesn't export, as a file a page imports
const bundle = async rel => ({
  body: (await build({ entryPoints: [path.join(ROOT, rel)], bundle: true, write: false, format: 'esm', target: 'es2022', logLevel: 'error' })).outputFiles[0].text,
  type: 'text/javascript',
})

const PAINTS = ['fill="url(#g)"', 'fill="URL(#g)"', 'fill=" url(#g) "', 'style="fill:URL(#g)"', 'stroke="Url(#g)" fill="none"', 'fill="URL(#g) red"']

const VECTOR = `
const HAS_FONT = ${hasTestFont()}
const S = await import('./sv.js')
const svg = body => '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ' + body + '</svg>'
const out = {}
const section = async (name, fn) => { try { out[name] = await fn() } catch (e) { out[name] = { error: String(e && e.stack || e) } } }
// one value of a section, so a throw fails only the tests reading it
const guard = async f => { try { return await f() } catch (e) { return 'THROWS ' + String(e).slice(0, 200) } }
// the x, y, w, h extent of every shape's points, rounded; null when nothing converted
const extent = shapes => {
  if (!shapes || !shapes.length) return null
  const xs = shapes.flatMap(sh => sh.ops.flatMap(o => o.args.filter((_, i) => i % 2 === 0)))
  const ys = shapes.flatMap(sh => sh.ops.flatMap(o => o.args.filter((_, i) => i % 2 === 1)))
  const r = v => Math.round(v * 100) / 100
  return [r(Math.min(...xs)), r(Math.min(...ys)), r(Math.max(...xs) - Math.min(...xs)), r(Math.max(...ys) - Math.min(...ys))]
}
// Chrome's own pixels for an SVG drawn as a w x h image, and one of them as [r, g, b, a]
const pixels = async (str, w, h) => {
  const img = new Image()
  img.src = URL.createObjectURL(new Blob([str], { type: 'image/svg+xml' }))
  await img.decode()
  const c = document.createElement('canvas'); c.width = w; c.height = h
  const x = c.getContext('2d'); x.drawImage(img, 0, 0, w, h)
  return x.getImageData(0, 0, w, h).data
}
const at = (p, w, x, y) => Array.from(p.slice((y * w + x) * 4, (y * w + x) * 4 + 4))
// getAttribute(name) calls while fn runs
const reads = (name, fn) => {
  const real = Element.prototype.getAttribute
  let n = 0
  Element.prototype.getAttribute = function (a) { if (a === name) n++; return real.call(this, a) }
  try { return { value: fn(), reads: n } } finally { Element.prototype.getAttribute = real }
}

// S-04: groups that each use the one below three times reach 3^12 rects from a 1 KB file
await section('s04', () => {
  let defs = '<g id="a1">' + '<rect width="1" height="1"/>'.repeat(3) + '</g>'
  for (let i = 2; i <= 12; i++) defs += '<g id="a' + i + '">' + ('<use href="#a' + (i - 1) + '"/>').repeat(3) + '</g>'
  const shapes = S.svgToVectorShapes(svg('viewBox="0 0 9 9"><defs>' + defs + '</defs><use href="#a12"/>'), 0, 0, 100, 100)
  const flat = S.svgToVectorShapes(svg('viewBox="0 0 9 9">' + '<rect width="1" height="1"/>'.repeat(10000)), 0, 0, 100, 100)
  return { bomb: shapes && shapes.length, flat: flat && flat.length }
})

// <use> depth: n <use>s, each drawing the next, down to one red square
await section('use', async () => {
  const chain = n => svg('width="100" height="100"><defs><rect id="u0" width="100" height="100" fill="red"/>' +
    Array.from({ length: n - 1 }, (_, i) => '<g id="u' + (i + 1) + '"><use href="#u' + i + '"/></g>').join('') + '</defs><use href="#u' + (n - 1) + '"/>')
  const drawn = (await D.fromHTML('<img style="width:100px;height:100px" src="data:image/svg+xml,' + encodeURIComponent(chain(40)) + '">', { size: 'A4' }))
    .commands.filter(c => c.page === 1 && /image|path/.test(c.type)).map(c => c.type)
  return { 12: S.svgToVectorShapes(chain(12), 0, 0, 100, 100)?.length ?? null, 13: S.svgToVectorShapes(chain(13), 0, 0, 100, 100), img: drawn }
})

// S-N02: the walk reads an element's transform once per visit, so a spy on it counts visits
await section('sn02', () => {
  const real = Element.prototype.getAttribute
  const visits = fn => {
    const seen = new Map()
    Element.prototype.getAttribute = function (name) { if (name === 'transform') seen.set(this, (seen.get(this) ?? 0) + 1); return real.call(this, name) }
    try { const shapes = fn(); return { shapes: shapes && shapes.length, most: Math.max(0, ...seen.values()) } }
    finally { Element.prototype.getAttribute = real }
  }
  const conv = body => S.svgToVectorShapes(svg('viewBox="0 0 10 10">' + body), 0, 0, 100, 100)
  // ten <use> per level over t0, so levels = 3 is 1,000 instances of it
  const fan = (levels, t0, defs = '') => {
    for (let l = 1; l <= levels; l++) t0 += '<g id="t' + l + '">' + ('<use href="#t' + (l - 1) + '"/>').repeat(10) + '</g>'
    return conv('<defs>' + defs + t0 + '</defs><use href="#t' + levels + '"/>')
  }
  const words = n => 'transform="' + 'a'.repeat(n) + '"'
  const stops = '<linearGradient id="gr">' + '<stop offset="0"/><stop offset="1" stop-color="#f00"/>'.repeat(1000) + '</linearGradient>'
  return {
    long: [16000, 64000].map(n => extent(conv('<g ' + words(n) + '><rect width="1" height="1"/></g>'))),
    lists: ['translate(5) foo', 'translate(5),', 'translate(5),,scale(2)', 'translate(5),scale(2)', 'translate(5)scale(2)', ' translate (5) , scale(2) ']
      .map(t => extent(conv('<rect width="1" height="1" transform="' + t + '"/>'))),
    control: visits(() => fan(3, '<g id="t0" transform="translate(0)"><rect width="1" height="1"/></g>')),
    words: visits(() => fan(3, '<g id="t0" ' + words(1000) + '><rect width="1" height="1"/></g>')),
    style: visits(() => fan(4, '<g id="t0" style="' + 'x:y;'.repeat(16000) + '"><rect width="1" height="1"/></g>')),
    symbol: visits(() => fan(4, '<symbol id="t0" style="' + 'x:y;'.repeat(16000) + '"><rect width="1" height="1"/></symbol>')),
    stops: visits(() => fan(4, '<g id="t0"><rect width="1" height="1" fill="url(#gr)"/></g>', stops)),
  }
})

// B-19: an arrowhead marker has no vector equivalent here, so the SVG goes raster
await section('b19', () => S.svgToVectorShapes(svg('viewBox="0 0 80 20"><defs><marker id="m" markerWidth="10" markerHeight="10" refX="5" refY="5">' +
  '<path d="M0 0L10 5L0 10Z"/></marker></defs><line x1="0" y1="10" x2="60" y2="10" stroke="#000" marker-end="url(#m)"/>'), 0, 0, 80, 20))

// B-V02: closed shapes end in closepath, so their start corner gets a join when stroked
await section('bv02', () => ['<rect width="5" height="5"/>', '<polygon points="0,0 5,0 5,5"/>', '<circle cx="5" cy="5" r="4"/>', '<polyline points="0,0 5,0 5,5"/>']
  .map(el => S.svgToVectorShapes(svg('viewBox="0 0 10 10" stroke="#000">' + el), 0, 0, 10, 10)[0].ops.at(-1).op))

// B-V03: a symbol used without a size fills the use's box from the symbol's own size, else the
// viewport; boxes in pt, Chrome's own layout of the same markup in px times 0.75
await section('bv03', () => {
  const sym = (attrs, svgAttrs, use = '') => extent(S.svgToVectorShapes(svg(svgAttrs + '><defs><symbol id="s" viewBox="0 0 24 24" ' + attrs + '>' +
    '<path d="M0 0H24V24H0Z"/></symbol></defs><use href="#s" ' + use + '/>'), 0, 0, 72, 72))
  return {
    sprite: extent(S.svgToVectorShapes(svg('width="16" height="16"><defs><symbol id="s" viewBox="0 0 24 24"><path d="M0 0H24V24H0Z"/></symbol></defs><use href="#s"/>'), 0, 0, 12, 12)),
    viewBox: extent(S.svgToVectorShapes(svg('width="96" height="48" viewBox="0 0 200 100"><defs><symbol id="s" viewBox="0 0 24 24"><path d="M0 0H24V24H0Z"/></symbol></defs><use href="#s"/>'), 0, 0, 72, 36)),
    ownSize: sym('width="8" height="8"', 'width="96" height="96"'),
    percent: sym('width="50%"', 'width="96" height="96"', 'x="10"'),
  }
})

// D-10: a symbol's preserveAspectRatio applies as the root's does (Chrome: none fills 80x40 px,
// xMaxYMin sits 40x40 at the right), and the root's own still does
await section('d10', () => {
  const par = p => extent(S.svgToVectorShapes(svg('width="96" height="96"><defs><symbol id="s" viewBox="0 0 10 10" preserveAspectRatio="' + p + '">' +
    '<path d="M0 0H10V10H0Z"/></symbol></defs><use href="#s" width="80" height="40"/>'), 0, 0, 72, 72))
  return { none: par('none'), xMaxYMin: par('xMaxYMin meet'),
    root: extent(S.svgToVectorShapes(svg('viewBox="0 0 10 10" preserveAspectRatio="xMaxYMax"><path d="M0 0H10V10H0Z"/>'), 0, 0, 200, 100)) }
})

// H-07, B-21: compact number lists read as Chrome reads them, and shape lengths resolve %
// and absolute units against the viewport (viewBox units are pt here: the box is its size)
await section('h07b21', () => {
  const conv = body => S.svgToVectorShapes(svg('viewBox="0 0 100 100">' + body), 0, 0, 100, 100)
  const wide = body => S.svgToVectorShapes(svg('viewBox="0 0 200 100">' + body), 0, 0, 200, 100)
  return {
    h07: {
      transform: extent(conv('<rect width="10" height="10" transform="translate(10-5) scale(2.5.5)"/>')),
      points: conv('<polygon points="0,0 50-5 100,0 50,50"/>')?.[0].ops.slice(0, 4).map(o => o.args),
      viewBox: extent(S.svgToVectorShapes(svg('viewBox="-5-5 10 10"><rect x="-5" y="-5" width="10" height="10"/>'), 0, 0, 100, 100)),
      symbol: extent(conv('<defs><symbol id="s" viewBox="-5-5 10 10"><rect x="-5" y="-5" width="10" height="10"/></symbol></defs><use href="#s" width="20" height="20"/>')),
      dash: conv('<line x2="100" stroke="#000" stroke-dasharray="5.5.5"/>')?.[0].dashArray,
    },
    b21: {
      percent: extent(wide('<rect width="50%" height="25%"/>')),
      units: extent(conv('<rect x="1in" width="10mm" height="2pc"/>')),
      radius: extent(wide('<circle r="10%"/>')),
      use: extent(wide('<defs><rect id="r" width="10" height="10"/></defs><use href="#r" x="25%" y="1cm"/>')),
      em: conv('<rect width="2em" height="10"/>'),
    },
  }
})

// O-34: an SVG image without a viewBox: a 40x20 rect at (10, 10) in a box of w x h pt
await section('o34', () => {
  const rect = (attrs, w, h) => extent(S.svgToVectorShapes(svg(attrs + '><rect x="10" y="10" width="40" height="20"/>'), 0, 0, w, h))
  return [rect('', 150, 75), rect('width="100%" height="100%"', 150, 75), rect('width="2in" height="1in"', 144, 72), rect('width="100" height="50"', 150, 150),
    rect('width="50%" height="50%"', 150, 75), rect('width="100"', 150, 75), rect('width="2em" height="10"', 150, 75), rect('width="0" height="50"', 150, 75)]
})

// O-35: stroke lengths with units, in a 200 x 100 box of viewBox 0 0 200 100, so a user unit is a pt
await section('o35', () => {
  const line = attrs => S.svgToVectorShapes(svg('viewBox="0 0 200 100"><line x2="100" stroke="#000" ' + attrs + '/>'), 0, 0, 200, 100)?.[0] ?? null
  const r2 = v => Math.round(v * 100) / 100
  return {
    width: ['2mm', '3pt', '5%', '4', 'thin'].map(w => r2(line('stroke-width="' + w + '"').strokeWidth)),
    styled: r2(line('style="stroke-width:2mm"').strokeWidth),
    em: line('stroke-width="1em"'),
    dash: line('stroke-dasharray="10mm 5mm"').dashArray.map(r2),
  }
})

// B2-V06: a dash list summing to zero is none, and one with a negative length is invalid, so the inherited one stays
await section('b2v06', async () => {
  const dash = body => S.svgToVectorShapes(svg('viewBox="0 0 10 10">' + body), 0, 0, 100, 100).map(s => s.dashArray ?? null)
  const line = d => '<line x1="0" y1="5" x2="10" y2="5" stroke="#f00" stroke-dasharray="' + d + '"/>'
  return {
    lists: await guard(() => ['0', '0 0', '0px, 0', '20 -5 10', '0 2', '1'].map(d => dash(line(d))[0])),
    inherited: await guard(() => dash('<g stroke-dasharray="2">' + line('20 -5 10') + line('0') + '</g>')),
    inlinePdf: await guard(async () => toB64(await D.renderHTMLtoPDF('<svg width="200" height="20"><line x1="0" y1="10" x2="200" y2="10" stroke="red" stroke-width="4" stroke-dasharray="0"/></svg>', { size: 'A4' }, { security: null }))),
  }
})

// B-20: a bounding-box linear gradient keeps its ends, its skew on a non-square box and the
// element's own transform: angle and stops as the downstream angle model draws them
await section('b20', () => {
  const grad = (attrs, rect) => {
    const shapes = S.svgToVectorShapes(svg('width="200" height="100" viewBox="0 0 200 100"><defs><linearGradient id="g" ' + attrs + '>' +
      '<stop offset="0" stop-color="#f00"/><stop offset="1" stop-color="#00f"/></linearGradient></defs><rect fill="url(#g)" ' + rect + '/>'), 0, 0, 200, 100)
    const g = shapes[0].gradient
    return [Math.round(g.angle * 100) / 100, g.stops.map(st => [Math.round(st.position * 1e6) / 1e6, st.color.join()])]
  }
  return {
    partial: grad('x1="0.25" x2="0.75"', 'width="100" height="100"'),
    diagonal: grad('x2="1" y2="1"', 'width="200" height="100"'),
    rotated: grad('', 'width="100" height="100" transform="rotate(90 50 50)"'),
  }
})

// O2-07: a radial gradient carries its own radius, which gradientTransform's scale stretches with its center (O3-18)
await section('o207', () => {
  const g = S.svgToVectorShapes(svg('viewBox="0 0 10 10"><defs><radialGradient id="r" gradientTransform="scale(2)">' +
    '<stop offset="0" stop-color="#f00"/><stop offset="1" stop-color="#00f"/></radialGradient></defs><rect width="10" height="10" fill="url(#r)"/>'), 0, 0, 100, 100)[0].gradient
  return [g.cx, g.cy, g.rx, g.ry]
})

// O-33: a gradient fill the vector path can't paint, repeating or taking attributes through href, goes raster
await section('o33', () => {
  const fill = (tag, attrs, defs = '') => {
    const shapes = S.svgToVectorShapes(svg('viewBox="0 0 100 100"><defs>' + defs + '<' + tag + ' id="g" ' + attrs + '><stop offset="0" stop-color="#f00"/>' +
      '<stop offset="1" stop-color="#00f"/></' + tag + '></defs><rect width="100" height="100" fill="url(#g)"/>'), 0, 0, 100, 100)
    return shapes === null ? 'raster' : shapes[0]?.gradient ? 'vector' : 'lost'
  }
  const other = '<linearGradient id="o" x2="0.25" spreadMethod="repeat"><stop offset="0"/><stop offset="1" stop-color="#fff"/></linearGradient>'
  return {
    repeat: fill('linearGradient', 'x2="0.25" spreadMethod="repeat"'), reflect: fill('linearGradient', 'x2="0.25" spreadMethod="reflect"'),
    radial: fill('radialGradient', 'r="0.25" spreadMethod="repeat"'), xlink: fill('linearGradient', 'xlink:href="#o"', other),
    href: fill('linearGradient', 'href="#o"', other), pad: fill('linearGradient', 'x2="0.25" spreadMethod="pad"'), plain: fill('radialGradient', 'r="0.25"'),
  }
})

// url() paint: a fill or stroke of a user-space gradient, which only the raster path paints, and URL(#g) on a plain one
await section('paint', () => {
  const grad = (units, paint) => svg('width="100" height="100"><defs><linearGradient id="g"' + units + '><stop offset="0" stop-color="red"/>' +
    '<stop offset="1" stop-color="blue"/></linearGradient></defs><rect width="100" height="100" ' + paint + '/>')
  const user = ' gradientUnits="userSpaceOnUse" x1="0" x2="100"'
  return {
    user: Object.fromEntries(${JSON.stringify(PAINTS)}.map(p => [p, S.svgToVectorShapes(grad(user, p), 0, 0, 100, 100)])),
    bbox: S.svgToVectorShapes(grad('', 'fill="URL(#g)"'), 0, 0, 100, 100)?.map(s => !!s.gradient),
  }
})

// C-08: a gradient reads its own stops, once each, as Chrome paints it
await section('c08', async () => {
  // n gradients, each nested in the one before, with two stops of its own
  const nest = n => {
    let open = ''
    for (let i = 0; i < n; i++) open += '<linearGradient id="n' + i + '"><stop offset="0"/><stop offset="1" stop-color="#fff"/>'
    return svg('viewBox="0 0 10 10"><defs>' + open + '</linearGradient>'.repeat(n) + '</defs><rect width="10" height="10" fill="url(#n0)"/>')
  }
  const cost = [10, 100].map(n => { const r = reads('offset', () => S.svgToVectorShapes(nest(n), 0, 0, 10, 10)); return [r.reads, r.value?.length] })
  const nested = svg('width="200" height="100" viewBox="0 0 200 100"><defs><linearGradient id="g1"><stop offset="0" stop-color="#f00"/>' +
    '<linearGradient id="g2"><stop offset="0" stop-color="#0f0"/><stop offset="1" stop-color="#ff0"/></linearGradient>' +
    '<stop offset="1" stop-color="#00f"/></linearGradient></defs><rect width="100" height="100" fill="url(#g1)"/><rect x="100" width="100" height="100" fill="url(#g2)"/>')
  const p = await pixels(nested, 200, 100)
  const childOnly = svg('width="100" height="100" viewBox="0 0 100 100"><defs><linearGradient id="g1"><linearGradient id="g2">' +
    '<stop offset="0" stop-color="#0f0"/><stop offset="1" stop-color="#ff0"/></linearGradient></linearGradient></defs><rect width="100" height="100" fill="url(#g1)"/>')
  return {
    cost,
    chrome: [at(p, 200, 1, 50), at(p, 200, 98, 50), at(p, 200, 101, 50), at(p, 200, 198, 50)],
    stops: S.svgToVectorShapes(nested, 0, 0, 200, 100)?.map(s => s.gradient?.stops.map(st => st.color)),
    childOnly: [at(await pixels(childOnly, 100, 100), 100, 50, 50)[3], S.svgToVectorShapes(childOnly, 0, 0, 100, 100)],
  }
})

// C-09: a style attribute's declarations as Chrome reads them: Chrome's center pixel and the vector fill, per case
await section('c09', async () => {
  const cases = {
    twice: 'style="fill:red;fill:blue"', importantFirst: 'style="fill:blue !important;fill:red"', important: 'style="fill:blue !important"',
    upper: 'style="FILL: blue"', comment: 'style="/*fill:red;*/fill:blue"', invalid: 'fill="blue" style="fill:bogus"',
  }
  const r = {}
  for (const [name, attrs] of Object.entries(cases)) {
    const doc = svg('width="10" height="10" viewBox="0 0 10 10"><rect width="10" height="10" ' + attrs + '/>')
    r[name] = [at(await pixels(doc, 10, 10), 10, 5, 5).slice(0, 3), S.svgToVectorShapes(doc, 0, 0, 10, 10)?.[0]?.fill]
  }
  return r
})

// H2-V03: SVG's paint opacities take a percentage as opacity does; an unparseable one keeps the fallback
await section('h2v03', () => {
  const first = body => S.svgToVectorShapes(svg('viewBox="0 0 10 10">' + body), 0, 0, 100, 100)[0]
  const grad = '<defs><linearGradient id="g"><stop offset="0" stop-color="#00f" stop-opacity="50%"/><stop offset="1" stop-color="#00f"/></linearGradient></defs>'
  return [
    first('<rect width="10" height="10" fill="#f00" fill-opacity="50%"/>').opacity,
    first('<rect width="10" height="10" fill="none" stroke="#f00" stroke-opacity="50%"/>').opacity,
    first(grad + '<rect width="10" height="10" fill="url(#g)"/>').gradient.stops[0].color[3],
    first('<rect width="10" height="10" fill="#f00" fill-opacity="%"/>').opacity,
    first('<rect width="10" height="10" fill="#f00" opacity="%"/>').opacity,
    first('<rect width="10" height="10" fill="#f00" fill-opacity="0.5"/>').opacity,
  ]
})

// C-10: a stylesheet's filter function or basic-shape clip-path on an SVG child: what the export draws, its raster's
// alpha across the middle row at x = 10, 17, 25 and 50 (of 100), and Chrome's own there
await section('c10', async () => {
  const cap = async html => (await D.fromHTML(html, { size: 'A4' })).commands
  const kinds = cmds => cmds.filter(c => c.type === 'path' || c.type === 'image').map(c => c.type + (c.format ? ':' + c.format : ''))
  const rect = '<rect class="x" x="20" y="20" width="60" height="60" fill="#f00"/>'
  const row = (d, w) => [10, 17, 25, 50].map(x => d[(Math.floor(w / 2) * w + Math.floor(x * w / 100)) * 4 + 3])
  const r = {}
  for (const [name, css] of Object.entries({ blur: '.x{filter:blur(4px)}', inset: '.x{clip-path:inset(10px)}' })) {
    const cmds = await cap('<style>' + css + '</style><svg width="100" height="100" viewBox="0 0 100 100">' + rect + '</svg>')
    r[name] = { kinds: kinds(cmds) }
    const img = cmds.find(c => c.type === 'image')
    if (img) {
      await D.rasterizeSVGs(cmds)
      const bmp = await createImageBitmap(new Blob([img.src], { type: 'image/png' }))
      const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height
      c.getContext('2d').drawImage(bmp, 0, 0)
      r[name].raster = row(c.getContext('2d').getImageData(0, 0, c.width, c.height).data, c.width)
    }
    r[name].chrome = row(await pixels(svg('width="100" height="100" viewBox="0 0 100 100"><style>' + css + '</style>' + rect), 100, 100), 100)
  }
  // the same in an SVG file's own style attribute, and a clip-path on the svg element itself, which the walker clips to
  r.file = S.svgToVectorShapes(svg('viewBox="0 0 100 100"><rect width="60" height="60" style="filter:blur(4px)"/>'), 0, 0, 100, 100)
  r.root = kinds(await cap('<style>svg{clip-path:inset(10px)}</style><svg width="100" height="100" viewBox="0 0 100 100">' + rect + '</svg>'))
  return r
})

// S2-11: names that template text supplies and Object.prototype has are unknown names, as in the browser
await section('s211', async () => {
  const shapes = body => S.svgToVectorShapes(svg('viewBox="0 0 10 10">' + body), 0, 0, 100, 100)
  const svgImg = body => '<img src="data:image/svg+xml,' + encodeURIComponent(svg(body)) + '">'
  const T = '<style>@font-face{font-family:T;src:url(font.ttf)}</style>'
  const keys = ['constructor', '__proto__', 'toString']
  return {
    capJoin: await guard(() => keys.map(k => shapes('<path d="M1 1L9 9" stroke="#000" stroke-linecap="' + k + '" stroke-linejoin="' + k + '"/>')
      .map(s => [s.lineCap ?? 0, s.lineJoin ?? 0]))),
    fill: await guard(() => keys.map(k => shapes('<rect width="5" height="5" fill="' + k + '"/>').map(s => s.fill))),
    unit: await guard(() => ['constructor', 'foo'].map(u => shapes('<rect width="5' + u + '" height="5"/>'))),
    imgPdf: await guard(async () => toB64(await D.renderHTMLtoPDF(svgImg('viewBox="0 0 10 10"><path d="M1 1L9 9" stroke="#000" stroke-linecap="constructor"/>'), { size: 'A4' }, { security: null }))),
    listPdf: await guard(async () => toB64(await D.renderHTMLtoPDF(T + '<ol style="list-style-type:constructor;font-family:T"><li>one</li></ol>', { size: 'A4' }, { taggedPdf: true, security: null }))),
    inlineSvg: await guard(async () => (await D.fromHTML('<svg width="50" height="50"><constructor/><rect width="10" height="10"/></svg>', { size: 'A4' })).commands.length),
    family: await guard(async () => {
      const fonts = async fam => (await D.fromHTML(T + '<p style="font-family:' + fam + '">x</p>', { size: 'A4' })).commands
        .filter(c => c.type === 'text').map(c => JSON.stringify([c.font, c.style, c.weight]))
      return { proto: await fonts('__proto__'), ctor: await fonts('constructor'), unknown: await fonts('nosuchfamily') }
    }),
  }
})

// C-11: @font-face rule reads (fromDOM walks this page's realm) for n SVGs with text under a template of eleven faces
await section('c11', async () => {
  const desc = Object.getOwnPropertyDescriptor(CSSFontFaceRule.prototype, 'style')
  const faceReads = async n => {
    const box = document.createElement('div')
    box.dataset.tpdfScope = 'c11'
    box.innerHTML = '<style>' + Array.from({ length: 10 }, (_, i) => '@font-face{font-family:F' + i + ';src:url(font.ttf)}').join('') +
      '@font-face{font-family:Sub;src:url(font.ttf)}</style>' + '<svg width="40" height="20"><text y="15" font-family="Sub">a</text></svg>'.repeat(n)
    document.body.appendChild(box)
    let reads = 0
    Object.defineProperty(CSSFontFaceRule.prototype, 'style', { configurable: true, get() { reads++; return desc.get.call(this) } })
    try { await D.fromDOM(box, { size: 'A4' }, { Sub: { name: 'Sub', style: 'normal', weight: 400 } }) }
    finally { Object.defineProperty(CSSFontFaceRule.prototype, 'style', desc); box.remove() }
    return reads
  }
  const r = { reads: [await faceReads(50), await faceReads(100)] }
  if (!HAS_FONT) return r
  // a family the template declares is embedded in SVG text; one that only the fonts option maps onto its face is not
  const html = '<style>@font-face{font-family:Sub;src:url(font.ttf)}</style><svg width="40" height="20"><text y="15" font-family="Sub">a</text></svg>' +
    '<svg width="40" height="20"><text y="15" font-family="Other">b</text></svg>'
  const cmds = (await D.fromHTML(html, { size: 'A4' }, { Other: { name: 'Sub', style: 'normal', weight: 400 } })).commands
  r.embedded = cmds.filter(c => c.type === 'image' && c.format === 'svg').map(c => new TextDecoder().decode(c.src).includes('@font-face'))
  r.registered = D.list_registered_fonts()
  return r
})

// F-06: an id two gradients share names the first in the document, as getElementById does: what Chrome paints at the
// center of a 10px square filled with it, and the color daeepdf's vector shape starts its gradient with
await section('f06', async () => {
  const red = '<stop stop-color="#f00"/><stop offset="1" stop-color="#f00"/>', blue = '<stop stop-color="#00f"/><stop offset="1" stop-color="#00f"/>'
  const docs = {
    twoLinear: '<linearGradient id="g">' + red + '</linearGradient><linearGradient id="g">' + blue + '</linearGradient>',
    linearThenRadial: '<linearGradient id="g">' + red + '</linearGradient><radialGradient id="g">' + blue + '</radialGradient>',
  }
  const r = {}
  for (const [name, defs] of Object.entries(docs)) {
    const doc = svg('width="10" height="10"><defs>' + defs + '</defs><rect width="10" height="10" fill="url(#g)"/>')
    const path = (await D.fromHTML(doc, { size: 'A4' })).commands.find(c => c.type === 'path')
    r[name] = { chrome: at(await pixels(doc, 10, 10), 10, 5, 5).slice(0, 3), ours: path?.gradient?.stops[0].color.slice(0, 3) ?? path?.fill }
  }
  return r
})

// F-07: a shape placed by CSS (style attribute or the template's sheet), in an inline SVG and in an SVG file: where
// Chrome lays the red shape out, and where daeepdf's vectors or raster put red, both in pt from the svg's corner
await section('f07', async () => {
  const shape = attrs => '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200" viewBox="0 0 200 200"><rect width="40" height="40" fill="red" ' + attrs + '/></svg>'
  const cases = {
    styleXY: { css: '', svg: shape('style="x:100px;y:100px"') },
    styleTransform: { css: '', svg: shape('style="transform:translate(100px,100px)"') },
    sheetXY: { css: '.r{x:100px;y:100px}', svg: shape('class="r"') },
    sheetTransform: { css: '.r{transform:translate(100px,100px)}', svg: shape('class="r"') },
    sheetRotate: { css: '.r{transform:rotate(45deg);transform-origin:center;transform-box:fill-box}', svg: shape('class="r" x="100" y="100"') },
    sheetPath: { css: '.p{d:path("M100 100 h40 v40 h-40 z")}', svg: '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><path class="p" fill="red"/></svg>' },
    fileXY: { file: true, css: '', svg: shape('style="x:100px;y:100px"') },
    fileTransform: { file: true, css: '', svg: shape('style="transform:translate(100px,100px)"') },
  }
  const redBox = async commands => {
    let box = null
    const add = (x0, y0, x1, y1) => { box = box ? [Math.min(box[0], x0), Math.min(box[1], y0), Math.max(box[2], x1), Math.max(box[3], y1)] : [x0, y0, x1, y1] }
    for (const c of commands) {
      if (c.type === 'path' && c.fill && c.fill[0] === 255 && c.fill[1] === 0) {
        const xs = c.ops.flatMap(o => o.args.filter((_, i) => i % 2 === 0)), ys = c.ops.flatMap(o => o.args.filter((_, i) => i % 2 === 1))
        add(Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys))
      } else if (c.type === 'image' || c.type === 'raw-image') {
        const src = c.type === 'image' && c.format !== 'svg' ? c.src : null
        const bmp = await createImageBitmap(src ? new Blob([src], { type: 'image/png' }) : await (async () => {
          const img = new Image(); img.src = URL.createObjectURL(new Blob([c.src], { type: 'image/svg+xml' })); await img.decode(); return img })())
        const g = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d')
        g.drawImage(bmp, 0, 0)
        const d = g.getImageData(0, 0, bmp.width, bmp.height).data
        for (let p = 0; p < d.length; p += 4) if (d[p] > 200 && d[p + 1] < 80 && d[p + 3] > 128) {
          const px = p / 4 % bmp.width, py = Math.floor(p / 4 / bmp.width)
          add(c.x + px * c.w / bmp.width, c.y + py * c.h / bmp.height, c.x + (px + 1) * c.w / bmp.width, c.y + (py + 1) * c.h / bmp.height)
        }
      }
    }
    return box && box.map(v => Math.round(v))
  }
  const r = {}
  for (const [name, c] of Object.entries(cases)) {
    // Chrome's layout of the shape, inline in this page
    const host = document.body.appendChild(document.createElement('div'))
    host.innerHTML = '<style>' + c.css + '</style>' + c.svg
    const svg = host.querySelector('svg'), at = svg.getBoundingClientRect(), b = svg.firstElementChild.getBoundingClientRect()
    const chrome = [b.left - at.left, b.top - at.top, b.right - at.left, b.bottom - at.top].map(v => Math.round(v * 72 / 96))
    host.remove()
    const html = '<style>' + c.css + '</style>' + (c.file ? '<img src="data:image/svg+xml,' + encodeURIComponent(c.svg) + '">' : c.svg)
    r[name] = { chrome, ours: await redBox((await D.fromHTML('<div style="margin:0">' + html + '</div>', { size: 'A4' })).commands) }
  }
  return r
})

// Not SVG, fixed beside it: an owner password

// O-30: security without an ownerPassword leaves it to applySecurity
await section('o30', async () => {
  const files = []
  for (let i = 0; i < 2; i++) files.push(toB64((await D.pdf.render('<p>x</p>', { security: { allow: ['print', 'copy'] } })).bytes))
  return files
})

return out
`

// Device pixels per CSS px: pdftoppm smears an embedded image over about a device pixel, which is half a CSS px here
const K = 2
const PRINT = { paperWidth: 595.28 / 72, paperHeight: 841.89 / 72, marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0, printBackground: true }

// A page of a PDF at 96 * K dpi, cut to its top left 310 x h CSS px, which every check stays within
const pixels = (pdf, page, h) => raster(pdf, ['-r', String(96 * K), '-f', String(page), '-l', String(page), '-W', String(310 * K), '-H', String(h * K)])
// read in place, not through raster's at(): a check reads up to 300,000 device pixels of each print
const isRed = (r, x, y) => {
  if (x < 0 || y < 0 || x >= r.width || y >= r.height) return false
  const i = (y * r.width + x) * 3
  return r.px[i] > 200 && r.px[i + 1] < 100 && r.px[i + 2] < 100
}

// The red device pixels of each print in the CSS px box [x0, y0, x1, y1), and how many of them have no red within a
// pixel in the other: what antialiasing and an image's resampling can't explain
function redDiff(ours, chrome, box) {
  const [x0, y0, x1, y1] = box.map(v => v * K)
  const near = (r, x, y) => [-1, 0, 1].some(dy => [-1, 0, 1].some(dx => isRed(r, x + dx, y + dy)))
  let a = 0, b = 0, only = 0
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const p = isRed(ours, x, y), q = isRed(chrome, x, y)
    a += p; b += q
    if ((p && !near(chrome, x, y)) || (q && !near(ours, x, y))) only++
  }
  return { ours: a, chrome: b, only }
}
const sameRed = (d, label) => {
  if (d.only > 10 + 0.02 * Math.max(d.ours, d.chrome)) throw new Error(`${label}: red px ours ${d.ours}, Chrome ${d.chrome}, in one only ${d.only}`)
}
const checkRed = (p, keys, box = [0, 0, 220, 220]) => { for (const k of keys) sameRed(redDiff(p[k].ours, p[k].chrome, box), k) }
// The box the red pixels of a print fill in the CSS px box `area`, as [left, top, right, bottom] in CSS px
function redBox(r, area) {
  const [x0, y0, x1, y1] = area.map(v => v * K), box = [Infinity, Infinity, -Infinity, -Infinity]
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    if (isRed(r, x, y)) box.splice(0, 4, Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x), Math.max(box[3], y))
  }
  return box.map(v => v / K)
}
// each side of the red's box within `by` CSS px of Chrome's: rasterized and printed text differ in ink, not extent
const sameExtent = (p, label, by = 2, area = [0, 0, 220, 220]) => {
  const a = redBox(p.ours, area), c = redBox(p.chrome, area)
  if (a.some((v, i) => !(Math.abs(v - c[i]) <= by))) throw new Error(`${label}: red ink ours ${a.join()}, Chrome ${c.join()}`)
}
// each channel of the pixel at CSS px (x, y) within `by` of Chrome's
const sameColor = (p, x, y, label, by = 12) => {
  const a = p.ours.at(x * K, y * K), b = p.chrome.at(x * K, y * K)
  if (a.some((v, i) => Math.abs(v - b[i]) > by)) throw new Error(`${label} at ${x},${y}: ours ${a.join()}, Chrome ${b.join()}`)
}
// the same, at the middle of each 25 px cell of a 200 px square
const sameColors = (p, label, by) => { for (let y = 12; y < 200; y += 25) for (let x = 12; x < 200; x += 25) sameColor(p, x, y, label, by) }

// An SVG document inline, and as an <img> of the given size
const svgUrl = svg => `url(data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')})`
const asImg = (svg, w, h) => `<img style="display:block" width="${w}" height="${h}" src="${svgUrl(svg).slice(4, -1)}">`
const inline = svg => svg.replace('<svg ', '<svg style="display:block" ')
const both = (svg, w, h) => ({ inline: inline(svg), img: asImg(svg, w, h) })
// Each case both ways, named case-inline and case-img
const forms = (cases, w = 200, h = 200) =>
  Object.fromEntries(Object.entries(cases).flatMap(([k, svg]) => [[`${k}-inline`, inline(svg)], [`${k}-img`, asImg(svg, w, h)]]))
const svg200 = (body, viewBox = '0 0 200 200') => `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200" viewBox="${viewBox}">${body}</svg>`
// drawn through the canvas replay a filter takes
const filtered = html => `<div style="filter:drop-shadow(0 0 0 transparent)">${html}</div>`

// The structure elements whose content is marked inside an isolated group's form, reached by an MCR's /Stm
function groupedContent(b64) {
  const pdf = readPdf(Buffer.from(b64, 'base64')), d = pdf.doc, tags = []
  const walk = (ref, tag) => {
    const n = d.resolve(ref)
    if (!(n instanceof Map)) return
    if (n.get('Type')?.name === 'MCR') {
      const stm = d.resolve(n.get('Stm'))
      if (stm?.dict.get('Group') && typeof stm.dict.get('StructParents') === 'number') tags.push(tag)
      return
    }
    for (const k of [d.resolve(n.get('K'))].flat()) if (k !== undefined && typeof k !== 'number') walk(k, n.get('S')?.name ?? tag)
  }
  walk(pdf.catalogEntry('StructTreeRoot').get('K'), '')
  return tags
}

export default async function ({ test, eq, ok }) {
  const why = browserUnavailable()
  if (why) { console.log(`  browser/svg: skipped, ${why}`); return }
  // the pages are independent, so they run side by side, Chrome drawing each in a process of its own
  const jobs = []
  // Each group's cases, printed together at the end; its checks get each case's pixels, `h` CSS px of each page
  const groups = []
  const compare = (item, cases, checks, h = 250) => groups.push({ item, cases, checks, h })

  // The vector converter
  jobs.push((async () => {
    const r = await runSuitePage(test, { script: VECTOR, files: { 'sv.js': await bundle('src/draw/svgvector.ts') } })
    if (!r) return
    const sec = (name, fn) => () => { if (r[name]?.error) throw new Error(r[name].error); return fn(r[name]) }
    // each channel within `tol` of Chrome's
    const near = (a, b, tol = 12) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= tol)

    test('S-04: nested <use> fan-out past the work budget goes to the raster path', sec('s04', s => ok(s.bomb === null, `converted ${s.bomb} shapes`)))
    test('S-04: a flat 10,000-shape SVG still converts', sec('s04', s => eq(s.flat, 10000)))
    test('<use> depth: twelve nested uses still convert', sec('use', s => eq(s[12], 1)))
    test('<use> depth: a thirteenth goes to the raster path, not to nothing', sec('use', s => ok(s[13] === null, JSON.stringify(s[13]))))
    test('<use> depth: an <img> of one draws as an image', sec('use', s => ok(s.img.includes('image'), JSON.stringify(s.img))))

    test('S-N02: a long transform that is no function list parses as no transform', sec('sn02', s => {
      for (const extent of s.long) eq(JSON.stringify(extent), '[0,0,10,10]')
    }))
    test('S-N02: a transform list that does not parse is no transform, as in Chrome', sec('sn02', s =>
      eq(JSON.stringify(s.lists), JSON.stringify([[0, 0, 10, 10], [0, 0, 10, 10], [0, 0, 10, 10], [50, 0, 20, 20], [50, 0, 20, 20], [50, 0, 20, 20]]))))
    test('S-N02: 1,000 instances of a 1,000-character transform convert as valid ones do', sec('sn02', s =>
      eq(`${s.control.shapes} ${s.words.shapes}`, '1000 1000')))
    test('S-N02: a visit costs its attribute text and its gradient stops, so a <use> fan-out over them stops at the budget', sec('sn02', s => {
      // 500,000 units at 1,000 per visit of a 64,000-character style, and 2,000 per gradient-filled rect
      for (const [name, cap] of [['style', 500], ['symbol', 500], ['stops', 250]]) {
        const { most, shapes } = s[name]
        ok(most <= cap && shapes === null, `${name}: ${most} visits of one element, ${shapes} shapes`)
      }
    }))

    test('B-19: an SVG with markers takes the raster path', sec('b19', s => ok(s === null, `converted to ${JSON.stringify(s)}`)))
    test('B-V02: rects, polygons and circles close with h; polylines stay open', sec('bv02', s => eq(JSON.stringify(s), JSON.stringify(['h', 'h', 'h', 'l']))))
    test('B-V03: an unsized use fills the viewport with the symbol\'s viewBox', sec('bv03', s =>
      eq(JSON.stringify([s.sprite, s.viewBox]), JSON.stringify([[0, 0, 12, 12], [18, 0, 36, 36]]))))
    test('B-V03: an unsized use takes the symbol\'s own width and height, % of the viewport', sec('bv03', s =>
      eq(JSON.stringify([s.ownSize, s.percent]), JSON.stringify([[0, 0, 6, 6], [7.5, 18, 36, 36]]))))
    test('D-10: a symbol honors its preserveAspectRatio', sec('d10', s =>
      eq(JSON.stringify([s.none, s.xMaxYMin]), JSON.stringify([[0, 0, 60, 30], [30, 0, 30, 30]]))))
    test('D-10: the root viewBox keeps its alignment', sec('d10', s => eq(JSON.stringify(s.root), JSON.stringify([100, 0, 100, 100]))))
    test('H-07: compact transform arguments, points, viewBoxes and dash arrays split like path data', sec('h07b21', s =>
      eq(JSON.stringify(s.h07), JSON.stringify({ transform: [10, -5, 25, 5], points: [[0, 0], [50, -5], [100, 0], [50, 50]],
        viewBox: [0, 0, 100, 100], symbol: [0, 0, 20, 20], dash: [5.5, 0.5] }))))
    test('B-21: shape and use lengths resolve %, absolute units and the r diagonal', sec('h07b21', s =>
      eq(JSON.stringify([s.b21.percent, s.b21.units, s.b21.radius, s.b21.use]),
        JSON.stringify([[0, 0, 100, 25], [96, 0, 37.8, 32], [-15.81, -15.81, 31.62, 31.62], [50, 37.8, 10, 10]]))))
    test('B-21: a font-relative length sends the SVG to raster', sec('h07b21', s => ok(s.b21.em === null, JSON.stringify(s.b21.em))))
    // Chrome's own layout of each as an <img> of that box, in px times 0.75
    test('O-34: without a viewBox a user unit is a px of the root\'s size, stretched to the box as Chrome draws the image', sec('o34', s =>
      eq(JSON.stringify(s), JSON.stringify([[7.5, 7.5, 30, 15], [7.5, 7.5, 30, 15], [7.5, 7.5, 30, 15], [15, 30, 60, 60],
        [15, 15, 60, 30], [15, 7.5, 60, 15], null, null]))))
    // user units, in which Chrome draws 2mm 7.56, 3pt 4 and 5% (of the 158.1 diagonal) 7.91 wide; em goes raster
    test('O-35: stroke-width and stroke-dasharray take units and % of the viewport, as lengths do', sec('o35', s =>
      eq(JSON.stringify(s), JSON.stringify({ width: [7.56, 4, 7.91, 4, 1], styled: 7.56, em: null, dash: [37.8, 18.9] }))))
    test('B2-V06: an SVG dash list of zeros strokes solid; one with a negative length is ignored', sec('b2v06', s =>
      eq(JSON.stringify(s.lists), JSON.stringify([null, null, null, null, [0, 20], [10]]))))
    test('B2-V06: an ignored dash list keeps the inherited one, a zero list overrides it with none', sec('b2v06', s =>
      eq(JSON.stringify(s.inherited), JSON.stringify([[20], null]))))
    test('B2-V06: an inline SVG line with stroke-dasharray 0 is stroked without a dash operator', sec('b2v06', s => {
      ok(!s.inlinePdf.startsWith('THROWS'), s.inlinePdf)
      const text = allText(Buffer.from(s.inlinePdf, 'base64'))
      ok(!/\[[0 ]*\] 0 d/.test(text.replace(/\[\] 0 d/g, '')), (text.match(/\[[^\]]*\] 0 d/g) ?? []).join())
      ok(/\bS\b/.test(text), 'no stroke')
    }))

    test('B-20: a partial gradient vector pads its end colors outside 25%..75%', sec('b20', s =>
      eq(JSON.stringify(s.partial), JSON.stringify([90, [[0.25, '255,0,0,255'], [0.75, '0,0,255,255']]]))))
    test('B-20: a diagonal gradient on a 2:1 box keeps its bounding-box skew', sec('b20', s =>
      eq(JSON.stringify(s.diagonal), JSON.stringify([153.43, [[0, '255,0,0,255'], [1, '0,0,255,255']]]))))
    test('B-20: a gradient follows its element\'s rotation', sec('b20', s =>
      eq(JSON.stringify(s.rotated), JSON.stringify([180, [[0, '255,0,0,255'], [1, '0,0,255,255']]]))))
    test('O2-07: a radial gradient goes out with its own radius, which gradientTransform scales with its center', sec('o207', s =>
      eq(JSON.stringify(s), JSON.stringify([1, 1, 1, 1]))))
    test('O-33: a repeat or reflect gradient, or one taking attributes through href, goes raster; pad stays vector', sec('o33', s =>
      eq(JSON.stringify(s), JSON.stringify({ repeat: 'raster', reflect: 'raster', radial: 'raster', xlink: 'raster', href: 'raster', pad: 'vector', plain: 'vector' }))))
    for (const paint of PAINTS) {
      test(`url() paint: ${paint} on a user-space gradient goes to the raster path`, sec('paint', s => ok(s.user[paint] === null, JSON.stringify(s.user[paint]))))
    }
    test('url() paint: URL(#g) on a plain gradient converts, as a gradient', sec('paint', s => eq(JSON.stringify(s.bbox), '[true]')))
    test('C-08: n nested gradients of two stops each read each stop once', sec('c08', s =>
      eq(JSON.stringify(s.cost), JSON.stringify([[20, 1], [200, 1]]))))
    test('C-08: a gradient paints with its own stops, not those of a gradient nested in it, as Chrome does', sec('c08', ({ chrome, stops, childOnly }) => {
      eq(JSON.stringify(stops), JSON.stringify([[[255, 0, 0, 255], [0, 0, 255, 255]], [[0, 255, 0, 255], [255, 255, 0, 255]]]))
      // Chrome's ends of each ramp, a pixel in, are those stops
      ok(near(chrome[0], stops[0][0]) && near(chrome[1], stops[0][1]) && near(chrome[2], stops[1][0]) && near(chrome[3], stops[1][1]), JSON.stringify(chrome))
      // stops only in a nested gradient paint nothing in Chrome, which the raster path draws
      eq(JSON.stringify(childOnly), JSON.stringify([0, null]))
    }))
    test('C-09: a property declared twice in a style attribute takes the last value, as in Chrome', sec('c09', ({ twice: [chrome, fill] }) => {
      eq(JSON.stringify(fill), JSON.stringify(chrome))
      eq(JSON.stringify(fill), '[0,0,255]')
    }))
    test('C-09: !important, a comment, an uppercase name and an invalid value in a style attribute read as in Chrome', sec('c09', ({ twice, ...rest }) => {
      for (const [name, [chrome, fill]] of Object.entries(rest)) eq(JSON.stringify(fill), JSON.stringify(chrome), name)
    }))
    test('H2-V03: fill-, stroke- and stop-opacity percentages in an SVG file, and a bare % keeps the fallback', sec('h2v03', s =>
      eq(JSON.stringify(s), JSON.stringify([0.5, 0.5, 128, 1, 1, 0.5]))))

    test('C-10: a stylesheet filter function or basic-shape clip-path on an SVG child goes raster, drawn as Chrome draws it', sec('c10', c10 => {
      for (const name of ['blur', 'inset']) {
        const { kinds, raster, chrome } = c10[name]
        eq(JSON.stringify(kinds), '["image:svg"]', name)
        ok(near(raster, chrome, 32), `${name}: ${JSON.stringify(raster)} against Chrome's ${JSON.stringify(chrome)}`)
      }
      // the blur reaches past the rect's edge at 20, the inset cuts inside it at 25
      ok(c10.blur.chrome[1] > 0 && c10.inset.chrome[2] === 0 && c10.inset.chrome[3] === 255, JSON.stringify(c10))
    }))
    test('C-10: a filter in an SVG file\'s style attribute goes raster; a clip-path on the svg element itself stays vector', sec('c10', ({ file, root }) => {
      eq(JSON.stringify(file), 'null')
      eq(JSON.stringify(root), '["path"]')
    }))

    test('S2-11: an SVG linecap or linejoin named constructor, __proto__ or toString keeps the default', sec('s211', s =>
      eq(JSON.stringify(s.capJoin), JSON.stringify([[[0, 0]], [[0, 0]], [[0, 0]]]))))
    test('S2-11: an SVG fill named after a prototype member is invalid, so the inherited black paints', sec('s211', s =>
      eq(JSON.stringify(s.fill), JSON.stringify([[[0, 0, 0]], [[0, 0, 0]], [[0, 0, 0]]]))))
    test('S2-11: a length unit named constructor is unknown like any other, so the SVG goes raster', sec('s211', s =>
      eq(JSON.stringify(s.unit), JSON.stringify([null, null]))))
    test('S2-11: no function source reaches an SVG image\'s content stream', sec('s211', s => {
      ok(!s.imgPdf.startsWith('THROWS'), s.imgPdf)
      ok(!/native code|\[object Object\]/.test(allText(Buffer.from(s.imgPdf, 'base64'))), 'function source in the PDF')
    }))
    if (hasTestFont()) test('S2-11: list-style-type: constructor is an ordered list with a valid ListNumbering name', sec('s211', s => {
      ok(!s.listPdf.startsWith('THROWS'), s.listPdf)
      const text = allText(Buffer.from(s.listPdf, 'base64'))
      ok(!/native code/.test(text), 'function source in the PDF')
      ok(/\/ListNumbering \/Ordered\b/.test(text), (text.match(/\/ListNumbering[^>]*/) ?? ['no ListNumbering'])[0])
    }))
    test('S2-11: an inline SVG element named constructor captures', sec('s211', s =>
      ok(typeof s.inlineSvg === 'number' && s.inlineSvg > 0, String(s.inlineSvg))))
    test('S2-11: font-family __proto__ and constructor capture like any unknown family', sec('s211', ({ family }) => {
      ok(typeof family === 'object', String(family))
      eq(JSON.stringify([family.proto, family.ctor]), JSON.stringify([family.unknown, family.unknown]))
    }))

    test('C-11: a template\'s @font-face rules are read once per capture, not once per SVG with text', sec('c11', s => eq(JSON.stringify(s.reads), '[11,11]')))
    if (hasTestFont()) {
      test('C-11: SVG text embeds a family its template declares, not one only the fonts option maps', sec('c11', s =>
        eq(JSON.stringify(s.embedded), '[true,false]', JSON.stringify(s.registered))))
    }

    // the docs give the first gradient red, so the first is what Chrome must paint too
    for (const name of ['twoLinear', 'linearThenRadial']) test(`F-06: a gradient id shared ${name} paints the first, as Chrome does`, sec('f06', s =>
      ok(JSON.stringify(s[name].ours) === JSON.stringify(s[name].chrome) && s[name].chrome.join() === '255,0,0', JSON.stringify(s[name]))))
    for (const name of ['styleXY', 'styleTransform', 'sheetXY', 'sheetTransform', 'sheetRotate', 'sheetPath', 'fileXY', 'fileTransform']) {
      test(`F-07: ${name} draws where Chrome lays it out`, sec('f07', s => {
        const { chrome, ours } = s[name]
        ok(ours && chrome.every((v, i) => Math.abs(v - ours[i]) <= 1), `ours ${JSON.stringify(ours)}, Chrome ${JSON.stringify(chrome)}`)
      }))
    }

    // Not SVG
    test('O-30: print and copy allowed opens with no password, and as owner only with its own random one', sec('o30', s => {
      const files = s.map(b64 => { const d = readPdf(Buffer.from(b64, 'base64')).doc; return d.resolve(d.trailer.get('Encrypt')) })
      const owner = (enc, pw) => hash2B(Buffer.from(pw), enc.get('O').str.subarray(32, 40), enc.get('U').str).equals(enc.get('O').str.subarray(0, 32))
      eq(files.map(enc => `${(enc.get('P') >>> 0).toString(16)} ${owner(enc, '')}`).join(', '), 'fffffad4 false, fffffad4 false')
      ok(!files[0].get('O').str.equals(files[1].get('O').str), 'two files share an owner entry')
    }))
  })())

  // Path data
  {
    const square = 'M 0 0 H 100 V 100 H 0 Z'
    compare('S3-01', {
      ...Object.fromEntries(Object.entries(both(`<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><path d="path('${square}')" fill="red"/></svg>`, 100, 100)).map(([k, v]) => [`attr-${k}`, v])),
      css: `<svg width="100" height="100" style="display:block"><path style="d: path('${square}')" fill="red"/></svg>`,
    }, p => {
      test('S3-01: a d attribute holding path() is path data in error, which draws nothing, as in Chrome', () => {
        for (const k of ['attr-inline', 'attr-img']) sameRed(redDiff(p[k].ours, p[k].chrome, [0, 0, 100, 100]), k)
      })
      test('S3-01: guard: the CSS d property\'s path() still draws, as in Chrome', () => {
        const d = redDiff(p.css.ours, p.css.chrome, [0, 0, 100, 100])
        sameRed(d, 'css')
        ok(d.chrome > 9000, `Chrome drew ${d.chrome} red px`)
      })
    })
  }

  {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="100"><path d="M 10 10 H 90 V 90 H 10 Z M 110 10 X H 190 V 90 H 110 Z" fill="red"/>' +
      '<path d="M 210 10. H 290 V 90 H 210 Z" fill="red"/></svg>'
    compare('O3-16', both(svg, 300, 100), p => test('O3-16: an SVG with errors in its path data prints what Chrome prints, inline and as an <img>', () => {
      for (const k of ['inline', 'img']) sameRed(redDiff(p[k].ours, p[k].chrome, [0, 0, 300, 100]), k)
    }))
    const ds = ['M 0 0 L 10 10 X 20 20 L 30 30', 'M0 0L5', 'M 0 0 L 10 10 20', 'M 0 0 L 10 10 , L 5 5', 'M 0,,0 L 5 5', 'M 1. 2 L 3 3',
      'M 1e 2', 'M 0 0 L 1e39 0', 'M 0 0 Z 5 5', 'M0 0A7 7 0 105 9.3', 'M 0 0 A 5 5 0 2 0 10 10', 'M10 10 l 5 5 m 1 1 2 2', 'M,0 0',
      'M 0 0 L .5.5 L 1-2 L+5+5', 'M 0 0 H 10 10 V', 'M 0 0 C 1 1 2 2 3 3 4 4 5 5', 'M 0 0 Q 5 10 10 0 T 20 0 30', 'M 0 0 L 5 1e',
      'M 0 0 L 1. 2', 'M 0 0 L 5,,5', 'M 0 0 L 1em 2']
    jobs.push((async () => {
      const r = await runSuitePage(test, { files: { 'clip.js': await bundle('src/capture/css/clippath.ts') }, script: `
        const C = await import('./clip.js')
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
        document.body.append(svg)
        const round = ops => JSON.stringify(ops.map(s => [s.op, s.args.map(v => Math.round(v * 1000) / 1000)]))
        return ${JSON.stringify(ds)}.map(d => {
          const p = document.createElementNS('http://www.w3.org/2000/svg', 'path')
          p.setAttribute('d', d)
          svg.append(p)
          return [d, round(C.parseSvgPath(d)), round(C.parseSvgPath(C.pathData(getComputedStyle(p).d)))]
        })` })
      if (r) test('O3-16: each path data string reads as Chrome reads it (its computed d)', () => {
        for (const [d, ours, chrome] of r) eq(ours, chrome, d)
      })
    })())
  }

  // Strokes
  {
    const ring = attrs => svg200(`<circle cx="100" cy="100" r="80" fill="none" stroke="red" stroke-width="20" ${attrs}/>`)
    const quarter = 'stroke-dasharray="125.66 1000"'
    const cases = forms({
      quarter: ring(quarter),
      rotated: ring(`${quarter} transform="rotate(-90 100 100)"`),
      ellipse: svg200('<ellipse cx="100" cy="100" rx="80" ry="60" fill="none" stroke="red" stroke-width="20" stroke-dasharray="110 1000"/>'),
      offset: ring(`${quarter} stroke-dashoffset="62.83"`),
      negative: ring(`${quarter} stroke-dashoffset="-62.83"`),
      odd: ring('stroke-dasharray="40 20 10" stroke-dashoffset="-250"'),
      pathLength: ring('pathLength="100" stroke-dasharray="25 75"'),
      word: ring('stroke-dasharray="125.66 foo 1000"'),
      commas: ring('stroke-dasharray="125.66,,1000"'),
      trailing: ring('stroke-dasharray="125.66, 1000,"'),
      joined: svg200('<line x1="20" y1="100" x2="180" y2="100" stroke="red" stroke-width="20" stroke-dasharray="25+15"/>'),
      inherited: svg200(`<g ${quarter}><circle cx="100" cy="100" r="80" fill="none" stroke="red" stroke-width="20" stroke-dasharray="20 x"/></g>`),
    })
    cases['offset-filtered'] = filtered(cases['offset-inline'])
    const each = names => names.flatMap(n => [`${n}-inline`, `${n}-img`])
    compare('B3-03', cases, p => {
      test('B3-03: a dashed circle and ellipse start at 3 o\'clock and run clockwise, as in Chrome', () => checkRed(p, each(['quarter', 'rotated', 'ellipse']), [0, 0, 200, 200]))
      test('B3-03: stroke-dashoffset moves the pattern as in Chrome, negative and on an odd list too', () =>
        checkRed(p, [...each(['offset', 'negative', 'odd']), 'offset-filtered'], [0, 0, 200, 200]))
      test('B3-03: pathLength rescales the dashes, as in Chrome', () => checkRed(p, each(['pathLength']), [0, 0, 200, 200]))
      test('O3-17: a dash list with a token that is not a length is invalid, so the inherited one strokes, as in Chrome', () =>
        checkRed(p, each(['word', 'commas', 'trailing', 'inherited']), [0, 0, 200, 200]))
      test('O3-17: guard: lengths a sign runs together still dash, as in Chrome', () => checkRed(p, each(['joined']), [0, 0, 200, 200]))
    })
  }

  {
    const rect = (width, more = '') => svg200(`<rect x="20" y="20" width="160" height="160" fill="blue" stroke="red" stroke-width="${width}" ${more}/>`)
    const cases = forms({ zero: rect(0), zeroPx: rect('0px'), scaled: rect(5, 'stroke-linecap="round" transform="scale(0)"'), negative: rect(-5) })
    // drawn through the canvas replay a filter or a blur takes
    cases['zero-shadow'] = filtered(cases['zero-inline'])
    cases['zero-blur'] = `<div style="filter:blur(0.01px)">${cases['zero-inline']}</div>`
    compare('B3-06', cases, p => {
      test('B3-06: a stroke 0 wide paints nothing, as in Chrome, in a filter too', () =>
        checkRed(p, ['zero-inline', 'zero-img', 'zeroPx-inline', 'zeroPx-img', 'scaled-inline', 'scaled-img', 'zero-shadow', 'zero-blur'], [0, 0, 200, 200]))
      test('B3-06: a negative stroke-width is invalid, so the inherited width strokes, as in Chrome', () =>
        checkRed(p, ['negative-inline', 'negative-img'], [0, 0, 200, 200]))
    })
  }

  {
    // a 20-degree peak at (100, 20): a miter 5.76 stroke widths long, past SVG's limit of 4 and under PDF's 10
    const peak = more => svg200(`<polyline points="82.4,120 100,20 117.6,120" fill="none" stroke="red" stroke-width="10" ${more}/>`)
    const cases = forms({ initial: peak(''), one: peak('stroke-miterlimit="1"'), eight: peak('stroke-miterlimit="8"'), invalid: peak('stroke-miterlimit="0.5"') })
    cases.css = `<style>.m{stroke-miterlimit:8}</style>${cases['initial-inline'].replace('<polyline ', '<polyline class="m" ')}`
    cases.filtered = filtered(cases['initial-inline'])
    compare('B3-08', cases, p =>
      test('B3-08: a sharp miter join is beveled past stroke-miterlimit, 4 unless set, as in Chrome', () => checkRed(p, Object.keys(cases), [0, 0, 200, 200])))
  }

  {
    // a viewBox of 50 in 200 px, so a user unit is 4 px: a non-scaling stroke 2 wide is 2 px, not 8
    const nss = 'vector-effect="non-scaling-stroke"'
    const cases = forms({
      line: svg200(`<line x1="5" y1="25" x2="45" y2="25" stroke="red" stroke-width="2" ${nss}/>`, '0 0 50 50'),
      dashed: svg200(`<line x1="5" y1="25" x2="45" y2="25" stroke="red" stroke-width="2" stroke-dasharray="10 6" stroke-dashoffset="3" ${nss}/>`, '0 0 50 50'),
      // a shape stretched 4 to 1: its non-scaling stroke keeps one width all around
      stretched: svg200(`<rect x="2" y="10" width="8" height="30" fill="none" stroke="red" stroke-width="3" transform="scale(4 1)" ${nss}/>`, '0 0 50 50'),
      symbol: svg200(`<symbol id="s" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="none" stroke="red" stroke-width="1.5" ${nss}/></symbol>` +
        '<use href="#s" width="50" height="50"/>', '0 0 50 50'),
    })
    // an image drawn at four times its own size: a non-scaling stroke is in the px of the size it is drawn at
    cases.small = asImg(`<svg xmlns="http://www.w3.org/2000/svg" width="50" height="50" viewBox="0 0 50 50"><line x1="5" y1="25" x2="45" y2="25" stroke="red" stroke-width="2" ${nss}/></svg>`, 200, 200)
    cases.css = `<style>.n{vector-effect:non-scaling-stroke}</style>${cases['line-inline'].replace(` ${nss}`, ' class="n"')}`
    cases.filtered = filtered(cases['line-inline'])
    compare('C3-17', cases, p => {
      test('C3-17: a non-scaling stroke is as wide as stroke-width in CSS px, whatever the viewBox and transforms, as in Chrome', () =>
        checkRed(p, ['line-inline', 'line-img', 'stretched-inline', 'stretched-img', 'symbol-inline', 'symbol-img', 'small', 'css', 'filtered']))
      test('C3-17: a non-scaling stroke\'s dashes are in CSS px too, as in Chrome', () => checkRed(p, ['dashed-inline', 'dashed-img']))
    })
  }

  {
    // a viewBox of 50 in 200 px: a non-scaling stroke 2 wide is 2 CSS px; the text sends the SVG to the raster path
    const line = '<line x1="5" y1="25" x2="45" y2="25" stroke="red" stroke-width="2" vector-effect="non-scaling-stroke"/><text x="0" y="49" font-size="1">.</text>'
    const svg = size => `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 50 50">${line}</svg>`
    compare('C3-35', {
      inline: inline(svg(200)),
      img: asImg(svg(200), 200, 200),
      // drawn at four times its own size: in the px of the size it is drawn at
      small: asImg(svg(50), 200, 200),
      // through the canvas replay a filter takes, axis-aligned and turned
      filtered: filtered(inline(svg(200))),
      turned: `<div style="filter:drop-shadow(0 0 0 transparent);transform:rotate(10deg);width:200px">${asImg(svg(200), 200, 200)}</div>`,
    }, p => test('C3-35: a rasterized SVG\'s non-scaling stroke is stroke-width CSS px wide, as in Chrome', () =>
      checkRed(p, ['inline', 'img', 'small', 'filtered', 'turned'], [0, 0, 240, 240])))
  }

  {
    // a viewBox of 50 laid out at 200 px or 100 px: a non-scaling stroke 2 wide masks 2 CSS px
    const mask = svgUrl('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200" viewBox="0 0 50 50">' +
      '<line x1="5" y1="25" x2="45" y2="25" stroke="white" stroke-width="2" vector-effect="non-scaling-stroke"/></svg>')
    const masked = size => `<div style="width:200px;height:200px;background:red;-webkit-mask-image:${mask};mask-image:${mask};` +
      `-webkit-mask-size:${size};mask-size:${size}"></div>`
    compare('C3-56', { single: masked('200px 200px'), tiled: masked('100px 100px') }, p =>
      test('C3-56: an SVG mask image\'s non-scaling stroke masks stroke-width CSS px, one tile or many, as in Chrome', () => checkRed(p, ['single', 'tiled'])))
  }

  // Visibility and the viewport
  {
    // a red square top left, which Chrome hides in each case, and a blue one bottom right
    const svg = (root, red) => `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"${root}>${red}<rect x="100" y="100" width="100" height="100" fill="blue"/></svg>`
    const square = more => `<rect width="100" height="100" fill="red"${more}/>`
    const cases = {
      ...forms({
        group: svg('', `<g visibility="hidden">${square('')}</g>`),
        collapse: svg('', square(' visibility="collapse"')),
        root: svg(' visibility="hidden"', square('')),
        shown: svg('', `<g visibility="hidden">${square(' visibility="visible"')}</g>`),
        opacity: svg(' opacity="0.5"', square('')),
        switch: svg('', `<switch>${square(' systemLanguage="xx"').replace('red', 'lime')}<g>${square('')}</g></switch>`),
      }),
      styled: inline(svg('', square(' style="visibility:collapse"'))),
    }
    compare('B3-V02', cases, p => {
      test('B3-V02: visibility hidden or collapse on a shape, its group or the root hides it, as in Chrome', () =>
        checkRed(p, ['group-inline', 'group-img', 'collapse-inline', 'collapse-img', 'root-inline', 'root-img', 'styled', 'shown-inline', 'shown-img'], [0, 0, 200, 200]))
      test('B3-V02: an SVG image\'s root opacity applies to what it draws, as in Chrome', () => {
        for (const k of ['opacity-inline', 'opacity-img']) sameColor(p[k], 50, 50, k)
      })
      test('B3-V02: a <switch> draws its first child whose conditions pass, as in Chrome', () => checkRed(p, ['switch-inline', 'switch-img'], [0, 0, 200, 200]))
    })
  }

  {
    // a 100 px viewport whose red square runs 50 px past it, right and down
    const over = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="0 0 100 100"><rect x="50" y="50" width="100" height="100" fill="red"/></svg>'
    const cases = {
      ...forms({ over }, 100, 100),
      // letterboxed: the viewport is wider than the viewBox, and what lies between them shows
      wide: '<svg width="200" height="100" viewBox="0 0 100 100" style="display:block"><rect x="-50" y="25" width="200" height="50" fill="red"/></svg>',
      visible: over.replace('<svg ', '<svg style="display:block;overflow:visible" '),
      padded: over.replace('<svg ', '<svg style="display:block;padding:20px;border:5px solid blue" '),
      contain: `<img style="display:block;width:200px;height:100px;object-fit:contain" src="${svgUrl(over).slice(4, -1)}">`,
    }
    compare('O3-12', cases, p => {
      test('O3-12: an SVG on the vector path draws nothing past its viewport, inline or as an <img>, as in Chrome', () =>
        checkRed(p, ['over-inline', 'over-img', 'wide', 'padded', 'contain'], [0, 0, 250, 200]))
      test('O3-12: guard: an inline SVG with overflow: visible draws past it, as in Chrome', () => checkRed(p, ['visible'], [0, 0, 250, 200]))
    })
  }

  // Paint: gradients, opacity, blending
  {
    // a radial gradient on a 200 x 100 box, red at its center to blue at its edge
    const radial = (grad, rect = '') => svg200(`<radialGradient id="r" ${grad}><stop offset="0" stop-color="red"/><stop offset="1" stop-color="blue"/>` +
      `</radialGradient><rect y="50" width="200" height="100" fill="url(#r)" ${rect}/>`)
    const cases = forms({
      stretched: radial('gradientTransform="translate(.5 .5) scale(2 1) translate(-.5 -.5)"'),
      scaled: radial('gradientTransform="scale(2)"'),
      focal: radial('fx="0.3" gradientTransform="translate(.5 .5) scale(.5 1.5) translate(-.5 -.5)"'),
      turned: radial('gradientTransform="rotate(30 .5 .5)"'),
      skewed: radial('gradientTransform="skewX(30)"'),
      upright: radial('', 'transform="rotate(90 100 100)"'),
      tilted: radial('', 'transform="rotate(30 100 100)"'),
    })
    compare('O3-18', cases, p => {
      test('O3-18: gradientTransform scales a radial gradient\'s radius with its center, as in Chrome', () => {
        for (const k of ['stretched', 'scaled', 'focal']) for (const f of ['inline', 'img']) sameColors(p[`${k}-${f}`], `${k}-${f}`, 24)
      })
      test('O3-18: a radial gradient turned or skewed, by gradientTransform or the element\'s transform, draws as in Chrome', () => {
        for (const k of ['turned', 'skewed', 'upright', 'tilted']) for (const f of ['inline', 'img']) sameColors(p[`${k}-${f}`], `${k}-${f}`, 24)
      })
    })
  }

  {
    // a red-to-blue gradient over two squares side by side, set on what they inherit from
    const lg = '<defs><linearGradient id="lg"><stop offset="0" stop-color="red"/><stop offset="1" stop-color="blue"/></linearGradient></defs>'
    const squares = (more = '') => `<rect width="100" height="100"${more}/><rect x="100" width="100" height="100"${more}/>`
    const svg = (body, root = '') => `<svg width="200" height="100"${root}>${lg}${body}</svg>`
    const img = (body, root) => asImg(svg(body, root).replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" '), 200, 100)
    const inherited = {
      group: ['<g fill="url(#lg)">' + squares() + '</g>'],
      groupStyle: ['<g style="fill:url(#lg)">' + squares() + '</g>'],
      root: [squares(), ' fill="url(#lg)"'],
      use: ['<defs><rect id="r" width="100" height="100"/></defs><use href="#r" fill="url(#lg)"/><use href="#r" x="100" fill="url(#lg)"/>'],
      // over a group's color
      inner: ['<g fill="blue"><g fill="url(#lg)">' + squares() + '</g></g>'],
    }
    // what a square or a group under the gradient sets itself wins: a color, none
    const own = {
      color: ['<g fill="url(#lg)">' + squares(' fill="lime"') + '</g>'],
      none: ['<g fill="url(#lg)"><g fill="none">' + squares() + '</g></g>'],
    }
    const cases = Object.fromEntries([...Object.entries(inherited), ...Object.entries(own)].flatMap(([k, args]) =>
      [[`${k}Img`, img(...args)], [k, inline(svg(...args))]]))
    compare('C3-58', cases, p => {
      const colors = keys => { for (const k of keys) for (const [x, y] of [[25, 50], [75, 50], [125, 50], [175, 50]]) sameColor(p[k], x, y, k) }
      test('C3-58: a gradient fill on a group, the root or a <use> paints each shape under it over its own box, inline and as an <img>, as in Chrome', () =>
        colors(Object.keys(inherited).flatMap(k => [`${k}Img`, k])))
      test('C3-58: guard: a fill a shape or a group under the gradient sets itself wins over it, inline and as an <img>, as in Chrome', () =>
        colors(Object.keys(own).flatMap(k => [`${k}Img`, k])))
    })
  }

  {
    const rect = paint => svg200(`<rect x="20" y="20" width="160" height="160" stroke-width="20" ${paint}/>`)
    const cases = forms({
      faintFill: rect('fill="red" fill-opacity="0.2" stroke="blue"'),
      faintStroke: rect('fill="red" stroke="blue" stroke-opacity="0.3"'),
      rgbaStroke: rect('fill="red" stroke="rgba(0, 0, 255, 0.5)"'),
    })
    cases.filtered = filtered(cases['faintFill-inline'])
    compare('O3-19', cases, p => test('O3-19: a shape\'s fill and stroke each paint at their own opacity, as in Chrome', () => {
      // the stroke's outer half over the page, its inner half over the fill, and the fill
      for (const k of Object.keys(cases)) for (const [x, y] of [[15, 100], [25, 100], [100, 100]]) sameColor(p[k], x, y, k)
    }))
  }

  {
    // a blue square top left and a red one bottom right, overlapping in the middle
    const blue = '<rect width="150" height="150" fill="blue"/>', red = more => `<rect x="50" y="50" width="150" height="150" fill="red"${more}/>`
    // over the page's own blue: an inline SVG's blends reach it, an image's don't
    const onBlue = html => `<div style="background:blue;width:200px;height:200px">${html}</div>`
    const cases = {
      ...forms({
        multiply: svg200(blue + red(' style="mix-blend-mode:multiply"')),
        group: svg200(`${blue}<g style="mix-blend-mode:screen">${red('')}</g>`),
        // blended within an isolated group, over the blue it holds
        within: svg200(`<g style="isolation:isolate">${blue}${red(' style="mix-blend-mode:multiply"')}</g>`),
        // not a presentation attribute, so it blends nothing
        attr: svg200(blue + red(' mix-blend-mode="multiply"')),
      }),
      sheet: `<style>.m{mix-blend-mode:multiply}</style>${inline(svg200(blue + red(' class="m"')))}`,
      page: onBlue(inline(svg200(red(' style="mix-blend-mode:multiply"')))),
      filtered: filtered(inline(svg200(blue + red(' style="mix-blend-mode:multiply"')))),
      pageImg: onBlue(asImg(svg200(red(' style="mix-blend-mode:multiply"')), 200, 200)),
      isolated: onBlue(inline(svg200(`<g style="isolation:isolate">${red(' style="mix-blend-mode:multiply"')}</g>`))),
      faded: onBlue(inline(svg200(`<g opacity="0.9">${red(' style="mix-blend-mode:multiply"')}</g>`))),
      // nor is isolation, so it isolates nothing
      isolationAttr: onBlue(inline(svg200(`<g isolation="isolate">${red(' style="mix-blend-mode:multiply"')}</g>`))),
    }
    compare('C3-18', cases, p => {
      // the overlap, the red alone and the blue alone
      const colors = keys => { for (const k of keys) for (const [x, y] of [[100, 100], [175, 175], [25, 25]]) sameColor(p[k], x, y, k) }
      test('C3-18: mix-blend-mode on an SVG child blends it with what is drawn below, inline and as an <img>, as in Chrome', () =>
        colors(['multiply-inline', 'multiply-img', 'group-inline', 'group-img', 'within-inline', 'within-img', 'sheet', 'filtered']))
      test('C3-18: an inline SVG\'s blend reaches the page below it, as in Chrome', () => colors(['page', 'isolationAttr']))
      test('C3-18: guard: a blend stays within an image, or a group isolation or opacity isolates, and an attribute sets neither, as in Chrome', () =>
        colors(['pageImg', 'isolated', 'faded', 'attr-inline', 'attr-img']))
    })
  }

  // CSS on SVG content
  {
    const grad = (stops, style = '') => `<svg width="200" height="100" viewBox="0 0 200 100" style="display:block">${style}` +
      `<linearGradient id="g"><stop offset="0" ${stops[0]}/><stop offset="1" ${stops[1]}/></linearGradient><rect width="200" height="100" fill="url(#g)"/></svg>`
    const ring = '<circle cx="100" cy="100" r="80" fill="none" stroke="red" stroke-width="20" stroke-dasharray="125.66 1000" class="r"/>'
    // a 40-degree peak, which a miter limit of 4 lets through and 1 bevels; the text sends the SVG to the raster path
    const peak = '<polyline points="63.6,120 100,20 136.4,120" fill="none" stroke="red" stroke-width="10" class="m"/><text x="0" y="190" font-size="8">.</text>'
    compare('B3-07', {
      stopClass: `<style>.a{stop-color:red}.b{stop-color:blue}</style>${grad(['class="a"', 'class="b"'])}`,
      stopOwnStyle: grad(['class="a"', 'class="b"'], '<style>.a{stop-color:red}.b{stop-color:blue}</style>'),
      stopVar: `<div style="--brand:red">${grad(['style="stop-color:var(--brand)"', 'stop-color="blue"'])}</div>`,
      anchor: '<style>.l{text-anchor:middle}</style><svg width="200" height="100" style="display:block">' +
        '<text class="l" x="100" y="50" fill="red" font-family="sans-serif" font-size="20">Centered</text></svg>',
      dashoffset: `<style>.r{stroke-dashoffset:62.83}</style>${inline(svg200(ring))}`,
      miterlimit: `<style>.m{stroke-miterlimit:1}</style>${inline(svg200(peak))}`,
    }, p => {
      test('B3-07: stop colors set by the template\'s CSS, the SVG\'s own <style> or a variable print as in Chrome', () => {
        for (const k of ['stopClass', 'stopOwnStyle', 'stopVar']) { sameColor(p[k], 3, 50, k); sameColor(p[k], 196, 50, k) }
      })
      test('B3-07: text-anchor set by CSS places SVG text as in Chrome', () => sameExtent(p.anchor, 'anchor', 2, [0, 0, 200, 100]))
      test('B3-07: stroke-dashoffset and stroke-miterlimit set by CSS draw as in Chrome', () => checkRed(p, ['dashoffset', 'miterlimit'], [0, 0, 200, 200]))
    })
  }

  // <use>, <symbol> and sprites
  {
    // a ring a <use> draws from a symbol, dashed to its first quarter
    const ring = more => `<circle cx="100" cy="100" r="80" fill="none" stroke-width="20" stroke-dasharray="125.66 1000"${more}/>`
    const symbol = inner => `<symbol id="s" viewBox="0 0 200 200">${inner}</symbol>`
    const svg = (body, style = '') => `<svg width="200" height="200" style="display:block;${style}">${body}</svg>`
    // a sprite elsewhere in the page, which the drawing SVG's clone takes a copy of
    const sprite = (body, cls = 'sprite', style = '') => `<svg class="${cls}" width="0" height="0" style="position:absolute;${style}">${body}</svg>`
    const use = more => `<use href="#s" width="200" height="200"${more}/>`
    compare('C3-19', {
      offset: `<style>.p{stroke-dashoffset:62.83}</style>${svg(symbol(ring(' class="p" stroke="red"')) + use(''))}`,
      // the text sends it to the raster path
      raster: `<style>.p{stroke-dashoffset:62.83}</style>${svg(symbol(ring(' class="p" stroke="red"')) + use('') + '<text x="0" y="199" font-size="2">.</text>')}`,
      // a rule setting what the element would inherit where it stands still beats the <use>'s
      same: `<style>.p{stroke:black}</style>${svg(symbol(ring(' class="p"')) + use(' stroke="red"'))}`,
      onSymbol: `<style>#s{stroke:red}</style>${svg(symbol(ring('')) + use(' stroke="blue"'))}`,
      current: `<style>.p{stroke:currentColor}</style>${sprite(symbol(ring(' class="p"')), 'sprite', 'color:blue')}${svg(use(''), 'color:red')}`,
      group: `<style>.g{stroke:red}.c{stroke-dashoffset:62.83}</style>${svg(`<defs><g id="g" class="g">${ring(' class="c"')}</g></defs><use href="#g"/>`)}`,
      // a sprite's path drawn by a <use> inherits its fill from the <use>, not from where it stands
      path: sprite('<defs><path id="pp" d="M20 20 H180 V180 H20 Z"/></defs>') + svg('<use href="#pp" fill="red"/>'),
      // a marker draws where it stands, with what its stylesheet sets
      marker: `<style>.m{fill:red}</style>${svg('<defs><marker id="m" markerWidth="40" markerHeight="40" refX="20" refY="20" markerUnits="userSpaceOnUse">' +
        '<rect class="m" width="40" height="40"/></marker></defs><path d="M50 100 H150" stroke="blue" marker-start="url(#m)" marker-end="url(#m)"/>')}`,
      blend: `<style>.b{mix-blend-mode:multiply}</style>${svg(symbol('<rect width="150" height="150" fill="blue"/><rect class="b" x="50" y="50" width="150" height="150" fill="red"/>') + use(''))}`,
      // what the element inherits where it stands an instance takes from its own <use>
      inherited: `<style>.d{stroke:blue}.p{stroke-width:20}</style>${svg(`<defs class="d">${symbol(ring(' class="p"'))}</defs>` +
        '<use href="#s" width="100" height="200" stroke="red"/><use href="#s" x="100" width="100" height="200" stroke="lime"/>')}`,
      // Chrome matches no selector past the instance: not the sprite's class
      ancestor: `<style>.sprite .p{stroke:red}</style>${sprite(symbol(ring(' class="p"')))}${svg(use(' stroke="blue"'))}`,
    }, p => {
      test('C3-19: what a stylesheet sets on content a <use> draws from <defs>, a <symbol> or a sprite applies to the instance, as in Chrome', () =>
        checkRed(p, ['offset', 'raster', 'same', 'onSymbol', 'current', 'group', 'path', 'marker']))
      test('C3-19: a blend a stylesheet sets on a symbol\'s shape blends the instance, as in Chrome', () => sameColor(p.blend, 100, 100, 'blend'))
      test('C3-19: guard: an instance inherits from its own <use>, and no selector reaching past it applies, as in Chrome', () => {
        checkRed(p, ['inherited', 'ancestor'])
        for (const [x, y] of [[50, 25], [150, 25]]) sameColor(p.inherited, x, y, 'inherited')
      })
    })
  }

  {
    // a square drawn in place at the left, blue from its group, and by a <use> at the right
    const svg = (body, more = '') => `<svg width="200" height="200" style="display:block">${body}${more}</svg>`
    const square = more => `<rect id="r" width="80" height="80"${more}/>`
    compare('C3-36', {
      group: svg(`<g fill="blue">${square('')}</g><use href="#r" x="100" fill="red"/>`),
      // the text sends it to the raster path
      raster: svg(`<g fill="blue">${square('')}</g><use href="#r" x="100" fill="red"/>`, '<text x="0" y="199" font-size="2">.</text>'),
      // a rule matching only where the square stands
      child: `<style>g > .q{fill:blue}</style>${svg(`<g>${square(' class="q"')}</g><use href="#r" x="100" fill="red"/>`)}`,
      // a <use> in a symbol, and one a stylesheet paints
      nested: svg(`<g fill="blue">${square('')}</g><symbol id="s"><use href="#r" fill="red"/></symbol><use href="#s" x="100" width="100" height="100"/>`),
      sheet: `<style>.u{fill:red}</style>${svg(`<g fill="blue">${square('')}</g><use class="u" href="#r" x="100"/>`)}`,
      // what the square sets itself, by attribute or rule, its instance keeps
      own: svg(`<g fill="blue">${square(' fill="lime"')}</g><use href="#r" x="100" fill="red"/>`),
      ownRule: `<style>.q{fill:lime}</style>${svg(`<g fill="blue">${square(' class="q"')}</g><use href="#r" x="100" fill="red"/>`)}`,
    }, p => {
      const colors = keys => { for (const k of keys) for (const [x, y] of [[40, 40], [140, 40]]) sameColor(p[k], x, y, k) }
      test('C3-36: a <use> of content drawn in place inherits the <use>\'s paint, which stays as it is in place, as in Chrome', () =>
        colors(['group', 'raster', 'child', 'nested', 'sheet']))
      test('C3-36: guard: what content drawn in place sets itself its <use> instance keeps, as in Chrome', () => colors(['own', 'ownRule']))
    })
  }

  {
    const doc = body => `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200">${body}</svg>`
    const img = body => asImg(doc(body), 200, 200)
    // a symbol filling its box with currentColor, drawn by a <use> with a color of its own, in a black SVG
    const sym = '<symbol id="s" viewBox="0 0 10 10"><rect width="10" height="10" fill="currentColor"/></symbol>'
    const drawn = (use, more = '') => `<svg width="200" height="200" style="display:block;color:black">${sym}<use href="#s" width="200" height="200"${use}/>${more}</svg>`
    const cases = {
      useStyle: drawn(' style="color:red"'),
      useAttr: drawn(' color="red"'),
      useSheet: `<style>.u{color:red}</style>${drawn(' class="u"')}`,
      // the text sends it to the raster path
      useSheetRaster: `<style>.u{color:red}</style>${drawn(' class="u"', '<text x="0" y="199" font-size="2">.</text>')}`,
      imgGroup: img('<g color="red"><rect width="200" height="200" fill="currentColor"/></g>'),
      imgUse: img(`${sym}<use href="#s" width="200" height="200" style="color:red"/>`),
      imgStroke: img('<g style="color:red"><line x1="0" y1="100" x2="200" y2="100" stroke="currentColor" stroke-width="40"/></g>'),
      // currentColor inherits as itself, so the rect's own color paints it
      imgInherit: img('<g fill="currentColor" color="red"><rect width="200" height="200" color="lime"/></g>'),
      // a stop's is its color where it stands, not the shape's using the gradient
      imgStop: img('<defs><linearGradient id="g" color="red"><stop offset="0" stop-color="currentColor"/><stop offset="1" stop-color="currentColor"/></linearGradient></defs>' +
        '<rect width="200" height="200" fill="url(#g)" color="blue"/>'),
      // an image is a document of its own: the page's color doesn't reach it, its root's does
      imgPage: `<div style="color:red">${img('<rect width="200" height="200" fill="currentColor"/>')}</div>`,
      imgRoot: asImg(doc('<rect width="200" height="200" fill="currentColor"/>').replace('<svg ', '<svg color="lime" '), 200, 200),
    }
    compare('C3-37', cases, p => test('C3-37: currentColor resolves against the color the element has inside the SVG, inline and as an <img>, as in Chrome', () => {
      for (const k of Object.keys(cases)) sameColor(p[k], 100, 100, k)
    }))
  }

  {
    // a stylesheet rule on a symbol's content, which its instance resolves at the font size its <use> gives it (40px)
    const svg = (rule, inner, use = '') => `<style>${rule}</style><svg width="200" height="200" style="display:block;font-size:40px">` +
      `<symbol id="s" viewBox="0 0 200 200">${inner}</symbol><use href="#s" width="200" height="200"${use}/></svg>`
    const line = '<line class="p" x1="20" y1="100" x2="180" y2="100" stroke="red"/>'
    const text = '<text class="p" x="10" y="120" fill="red">Hamburg</text>'
    compare('C3-38', {
      em: svg('.p{stroke-width:0.5em}', line, ' stroke-width="2"'),
      percent: svg('.p{font-size:50%;stroke-width:1em}', line, ' stroke-width="2"'),
      calc: svg('.p{stroke-width:calc(0.25em + 5px)}', line, ' stroke-width="2"'),
      dashes: svg('.p{stroke-dasharray:1em 0.5em;stroke-width:20px}', line),
      bolder: svg('.p{font-weight:bolder}', text),
      larger: svg('.p{font-size:larger}', text),
      spacing: svg('.p{letter-spacing:0.25em}', text),
      // em of a font size the element sets itself
      own: svg('.p{font-size:10px;stroke-width:1em}', line, ' stroke-width="2"'),
    }, p => {
      test('C3-38: an em, %, calc() length or a dash list a stylesheet sets on a symbol\'s content is relative to the instance\'s font size, as in Chrome', () =>
        checkRed(p, ['em', 'percent', 'calc', 'dashes']))
      test('C3-38: bolder, larger and an em letter-spacing on a symbol\'s text are relative to what the instance inherits, as in Chrome', () => {
        for (const k of ['bolder', 'larger', 'spacing']) sameExtent(p[k], k)
      })
      test('C3-38: guard: an em of a font size the content sets itself, as in Chrome', () => checkRed(p, ['own']))
    })
  }

  {
    const sq = (x, y) => `<rect x="${x}" y="${y}" width="20" height="20" fill="red"/>`
    // each a red square or two, and a <use> that would draw them again inside what it is drawn in
    const cycles = {
      self: `<g id="g">${sq(0, 0)}<use href="#g" x="30"/></g>`,
      // through a second <use>, drawn by a third, and with the first drawn in place
      pair: `<defs><g id="a">${sq(0, 0)}<use href="#b" x="30"/></g><g id="b">${sq(0, 30)}<use href="#a" y="60"/></g></defs><use href="#a"/>`,
      inPlace: `<g id="a">${sq(0, 0)}<use href="#b" x="30"/></g><defs><g id="b">${sq(0, 30)}<use href="#a" y="60"/></g></defs>`,
      symbol: `<symbol id="s" width="200" height="200">${sq(0, 0)}<use href="#s" x="30"/></symbol><use href="#s"/>`,
      // a target that draws the <use> drawing it
      useBack: `<use id="u" href="#g"/><defs><g id="g">${sq(0, 0)}<use href="#u" x="30"/></g></defs>`,
      // the cycle in place, and a <use> of that group outside it, which draws it once
      twice: `<g id="g">${sq(0, 0)}<use href="#g" x="30"/></g><use href="#g" y="30"/>`,
      root: `${sq(0, 0)}<use href="#r" x="30"/>`,
    }
    // no cycle: two <use>s of a group of two <use>s of one square
    const chain = { chain: `<defs><g id="c1">${sq(0, 0)}</g><g id="c2"><use href="#c1"/><use href="#c1" x="30"/></g></defs><use href="#c2"/><use href="#c2" y="30"/>` }
    const inBoth = bodies => Object.fromEntries(Object.entries(bodies).flatMap(([k, body]) => {
      const svg = more => `<svg${more} id="${k === 'root' ? 'r' : 'top'}" width="200" height="200">${body}</svg>`
      return [[k, svg(' style="display:block"')], [`${k}Img`, asImg(svg(' xmlns="http://www.w3.org/2000/svg"'), 200, 200)]]
    }))
    compare('C3-57', { ...inBoth(cycles), ...inBoth(chain) }, p => {
      test('C3-57: a <use> of an element it is drawn inside, itself or through other <use>s, draws nothing, inline and as an <img>, as in Chrome', () =>
        checkRed(p, Object.keys(inBoth(cycles))))
      test('C3-57: guard: <use>s nested without a cycle draw every copy, inline and as an <img>, as in Chrome', () => checkRed(p, ['chain', 'chainImg']))
    })
  }

  {
    // a symbol's square filled by a rule's var(), which its instance resolves where its <use> stands
    const sym = (id = 's', rect = '<rect class="p" width="10" height="10"/>') => `<symbol id="${id}" viewBox="0 0 10 10">${rect}</symbol>`
    const svg = (body, style = '') => `<svg width="200" height="200" style="display:block;${style}">${body}</svg>`
    const drawn = (rule, style, use = '', more = '') => `<style>${rule}</style>${svg(`${sym()}<use href="#s" width="200" height="200"${use}/>${more}`, style)}`
    const fill = '.p{fill:var(--c)}'
    const contexts = {
      onSvg: drawn(fill, '--c:red'),
      onUse: drawn(fill, '', ' style="--c:red"'),
      onParent: `<div style="--c:red">${drawn(fill, '')}</div>`,
      fallback: drawn('.p{fill:var(--c, blue)}', '--c:red'),
      // the text sends it to the raster path
      raster: drawn(fill, '--c:red', '', '<text x="0" y="199" font-size="2">.</text>'),
      inlineStyle: svg(`${sym('s', '<rect style="fill:var(--c)" width="10" height="10"/>')}<use href="#s" width="200" height="200"/>`, '--c:red'),
      defs: `<style>${fill}</style>${svg('<defs><rect id="r" class="p" width="200" height="200"/></defs><use href="#r"/>', '--c:red')}`,
      // a symbol drawn by a <use> in another symbol
      nested: `<style>${fill}</style>${svg(`${sym('in')}<symbol id="out" viewBox="0 0 10 10"><use href="#in" width="10" height="10"/></symbol><use href="#out" width="200" height="200"/>`, '--c:red')}`,
    }
    // two <use>s of one symbol in one SVG, and in two SVGs of a sprite elsewhere, each red at left and blue at right
    const pairs = {
      twoUses: `<style>${fill}</style>${svg(`${sym()}<use href="#s" width="100" height="100" y="50" style="--c:red"/><use href="#s" x="100" y="50" width="100" height="100" style="--c:blue"/>`)}`,
      twoSvgs: `<style>${fill}</style><svg style="display:none">${sym('t')}</svg><div style="display:flex;padding-top:50px">` +
        ['red', 'blue'].map(c => `<svg width="100" height="100" style="--c:${c}"><use href="#t" width="100" height="100"/></svg>`).join('') + '</div>',
    }
    const line = `<style>.p{stroke-width:var(--w)}</style>${svg('<symbol id="l" viewBox="0 0 200 200"><line class="p" x1="20" y1="100" x2="180" y2="100" stroke="red"/></symbol><use href="#l" width="200" height="200"/>', '--w:20px')}`
    // a value the page's root gives, a fallback with nothing set, and a rule on the symbol's content setting it
    const guards = {
      onRoot: `<style>:root{--c:red}${fill}</style>${svg(`${sym()}<use href="#s" width="200" height="200"/>`)}`,
      noVar: drawn('.p{fill:var(--c, blue)}', ''),
      ruleSets: `<style>${fill}.q{--c:lime}</style>${svg(`${sym('s', '<g class="q"><rect class="p" width="10" height="10"/></g>')}<use href="#s" width="200" height="200"/>`, '--c:red')}`,
    }
    // an <img> SVG is a document of its own: a var() its declarations and attributes hold resolves in it
    const doc = (body, root = '') => asImg(`<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"${root}>${body}</svg>`, 200, 200)
    const square = more => `<rect width="200" height="200"${more}/>`
    const img = {
      useImg: doc('<symbol id="s" viewBox="0 0 10 10"><rect style="fill:var(--c)" width="10" height="10"/></symbol><use href="#s" width="200" height="200" style="--c:red"/>'),
      rootImg: doc(square(' style="fill:var(--c)"'), ' style="--c:red"'),
      groupImg: doc(`<g style="--c:red">${square(' style="fill:var(--c)"')}</g>`),
      fallbackImg: doc(square(' style="fill:var(--c, red)"')),
      attributeImg: doc(square(' fill="var(--c)"'), ' style="--c:red"'),
      // nothing shows: white
      opacityImg: doc(square(' fill="red" style="opacity:var(--o)"'), ' style="--o:0"'),
    }
    compare('C3-59', { ...contexts, ...pairs, line, ...guards, ...img }, p => {
      test('C3-59: a var() in what a <use> draws resolves where the <use> stands, as in Chrome', () => {
        for (const k of Object.keys(contexts)) sameColor(p[k], 100, 100, k)
        for (const k of Object.keys(pairs)) for (const x of [50, 150]) sameColor(p[k], x, 100, k)
        checkRed(p, ['line'])
      })
      test('C3-59: guard: a var() the page\'s root, a fallback or the drawn content itself sets, as in Chrome', () => {
        for (const k of Object.keys(guards)) sameColor(p[k], 100, 100, k)
      })
      test('C3-59: a var() in an <img> SVG, a <use>\'s custom property or its own, resolves as in Chrome', () => {
        for (const k of Object.keys(img)) sameColor(p[k], 100, 100, k)
      })
    })
  }

  // Text
  if (hasTestFont()) {
    // the suite font as a static CFF2 font whose every glyph is a box, which no fallback font draws
    const inter = new Uint8Array(readFileSync(FONT)), maxp = tablesOf(inter).find(([tag]) => tag === 'maxp')[1]
    const boxes = Object.fromEntries(Array.from({ length: maxp[4] << 8 | maxp[5] }, (_, gid) => [gid, [100, 0, 800, 1400]]))
    const face = `<style>@font-face{font-family:C;src:url(data:font/otf;base64,${Buffer.from(staticCff2(inter, boxes)).toString('base64')})}</style>`
    compare('O3-28', {
      text: `${face}<svg width="300" height="150" style="display:block"><text x="10" y="120" font-family="C" font-size="100" fill="red">HI</text></svg>`,
    }, p => test('O3-28: guard: SVG text in a CFF2 web font prints in that font through the raster path, as in Chrome', () => {
      const d = redDiff(p.text.ours, p.text.chrome, [0, 0, 300, 150])
      // two boxes of about 39 x 68 px each: Chrome drew the CFF2 font, not a fallback
      ok(d.chrome / K ** 2 > 5000, `Chrome drew ${d.chrome / K ** 2} red px`)
      // the raster's text sits on its own pixel grid, a third of a pt off the print's
      ok(Math.abs(d.ours - d.chrome) < 0.03 * d.chrome, `red px ours ${d.ours}, Chrome ${d.chrome}`)
      sameExtent(p.text, 'text', 1, [0, 0, 300, 150])
    }))
  }

  // Not SVG, fixed beside it: a font file's size cap, and blend groups in HTML
  if (hasTestFont()) jobs.push((async () => {
    // a font file a little past 64 MB, sent gzip-encoded, as 64 KB: fetch decodes it, so only reading it shows its size
    const big = Buffer.alloc((64 << 20) + 4096)
    big.writeUInt32BE(0x00010000)
    const gzipped = zlib.gzipSync(big)
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'font/ttf', 'content-encoding': 'gzip', 'access-control-allow-origin': '*' })
      res.end(gzipped)
    })
    await new Promise(done => server.listen(0, '127.0.0.1', done))
    try {
      const r = await runSuitePage(test, { files: { 'engine.js': await bundle('src/daegun/fonts.ts') }, script: `
        const E = await import('./engine.js')
        const load = path => E.loadAndRegisterFont({ path, name: path }).then(() => 'registered', e => e.message)
        return { big: await load('http://127.0.0.1:${server.address().port}/big.ttf'), font: await load('font.ttf') }` })
      if (r) test('S3-08: a font past 64 MB is refused as it arrives, a gzip-encoded one too, and one under it registers', () => {
        ok(/over 64 MB/.test(r.big), r.big)
        eq(r.font, 'registered')
      })
    } finally {
      server.close()
    }
  })())

  {
    // in a blue square, a red one at (50, 50) that multiplies, under the element each case is about
    const onBlue = (html, bg = 'blue') => `<div style="background:${bg};width:200px;height:200px">${html}</div>`
    const red = '<div style="mix-blend-mode:multiply;background:red;width:150px;height:150px"></div>'
    const under = style => onBlue(`<div style="${style};padding:50px 0 0 50px">${red}</div>`)
    const svgRed = '<rect x="50" y="50" width="150" height="150" fill="red" style="mix-blend-mode:multiply"/>'
    const cell = collapse => `<table style="border-collapse:${collapse};border-spacing:0;background:blue"><tr>` +
      '<td style="border:8px solid green;padding:0;width:100px;height:100px">a</td><td style="border:8px solid green;padding:0;' +
      `width:100px;height:100px;background:yellow;opacity:0.9">${red.replace('150px;height:150px', '100px;height:100px')}</td></tr></table>`
    // five boxes, the first n of them a group with a multiply under it, in a filtered element
    const filteredBoxes = n => filtered(Array.from({ length: 5 }, (_, i) =>
      under('opacity:0.9').replace('mix-blend-mode:multiply;', i < n ? 'mix-blend-mode:multiply;' : '')).join(''))
    const svg = (body, style = '') => `<svg width="200" height="200" style="display:block;${style}">${body}</svg>`
    const cases = {
      opacity: under('opacity:0.9'),
      isolation: under('isolation:isolate'),
      zindex: under('position:relative;z-index:0'),
      transform: under('transform:translateX(0)'),
      nested: under('mix-blend-mode:screen'),
      pseudo: '<style>.ps{opacity:0.9;width:200px;height:200px;position:relative}.ps::after{content:"";position:absolute;left:50px;top:50px;' +
        'width:150px;height:150px;background:red;mix-blend-mode:multiply}</style>' + onBlue('<div class="ps"></div>'),
      // a blue square and the red one overlapping in a half-opaque group over white: its opacity is the group's
      groupOpacity: onBlue('<div style="opacity:0.5;position:relative;width:200px;height:200px"><div style="background:blue;width:150px;height:150px"></div>' +
        '<div style="position:absolute;left:50px;top:50px;mix-blend-mode:multiply;background:red;width:150px;height:150px"></div></div>', 'white'),
      svgOpacity: onBlue(svg(svgRed, 'opacity:0.9')),
      svgNested: onBlue(svg(`<g style="mix-blend-mode:screen">${svgRed}</g>`)),
      filtered: filtered(under('opacity:0.9')),
      plain: under('color:black'),
      svgGroupOpacity: onBlue(svg(`<g opacity="0.5"><rect width="150" height="150" fill="blue"/>${svgRed}</g>`), 'white'),
      // a cell that groups, in a collapsed and a separated table: green borders, a yellow cell, a multiply under it
      collapsedCell: cell('collapse'),
      separateCell: cell('separate'),
      // five boxes in a filtered element, each with a group
      fiveGroups: filteredBoxes(5),
      // a fixed element in a group repeats on every page, with the group's opacity
      fixed: `<div style="position:relative;z-index:0;opacity:0.5"><div style="position:fixed;top:0;left:0;width:100px;height:50px;background:red"></div>` +
        `<div style="mix-blend-mode:multiply;height:1500px"></div></div>`,
    }
    // what replaying one box's group and five boxes' charges the raster budget
    const charged = runPage({ script: `
      const charged = async html => { const b = new D.RasterBudget(), start = b.left; await D.fromHTML(html, { size: 'A4' }, {}, {}, false, [], b); return start - b.left }
      return [await charged(${JSON.stringify(filteredBoxes(1))}), await charged(${JSON.stringify(filteredBoxes(5))})]` }).catch(e => e)
    jobs.push(charged)
    compare('C3-39', cases, p => {
      const colors = keys => { for (const k of keys) for (const [x, y] of [[100, 100], [175, 175], [25, 25], [175, 25]]) sameColor(p[k], x, y, k) }
      test('C3-39: a blend under an isolating element (opacity, isolation, z-index, a transform, a blend, its ::after\'s) mixes only with what it draws, as in Chrome', () =>
        colors(['opacity', 'isolation', 'zindex', 'transform', 'nested', 'pseudo', 'groupOpacity']))
      test('C3-39: a blend in an inline SVG with opacity, or in a blending SVG group, mixes only with what that draws, as in Chrome', () =>
        colors(['svgOpacity', 'svgNested']))
      test('C3-39: a blend under an isolating element in a filtered one mixes only with what that element draws, as in Chrome', () => colors(['filtered']))
      test('C3-39: a grouped table cell mixes as in Chrome, under a collapsed table\'s borders', () => {
        for (const [x, y] of [[112, 60], [170, 4], [170, 60], [170, 112]]) sameColor(p.collapsedCell, x, y, 'collapsedCell')
        for (const [x, y] of [[124, 4], [170, 60], [228, 60]]) sameColor(p.separateCell, x, y, 'separateCell')
      })
      test('C3-39: five groups in a filtered element mix as in Chrome, drawn on one layer in turn, so the budget pays for one', async () => {
        const spent = await charged
        if (spent instanceof Error) throw spent
        for (let i = 0; i < 5; i++) for (const [x, y] of [[100, 100], [175, 175]]) sameColor(p.fiveGroups, x, y + 200 * i, 'fiveGroups')
        ok(spent[0] > 0, 'the filtered element rasterized')
        eq(spent[1], spent[0])
      })
      // an SVG blend under nothing and an isolated SVG group are C3-18's
      test('C3-39: guard: a blend under nothing that isolates reaches the page, and an SVG group\'s opacity holds, as in Chrome', () =>
        colors(['plain', 'svgGroupOpacity']))
      test('C3-39: guard: a fixed element in a group repeats on every page with the group\'s opacity, as in Chrome', () => {
        sameColor(p.fixed, 50, 25, 'fixed page 1')
        sameColor(p.fixed.page(2), 50, 25, 'fixed page 2')
      })
    }, 1000)

    // tagged: what a group draws keeps its structure, reached through the group's form
    const T = '<style>@font-face{font-family:T;src:url(font.ttf)}body{font-family:T;margin:0}</style>'
    const body = T + '<div style="background:blue;padding:20px"><div style="opacity:0.9;background:white;padding:10px"><h1>Title</h1>' +
      '<p>Hello <a href="https://example.com">link</a></p><div style="mix-blend-mode:multiply;background:red;padding:10px">World</div>' +
      '<svg width="60" height="40" role="img" aria-label="Box"><g style="mix-blend-mode:screen"><rect width="60" height="40" fill="red" style="mix-blend-mode:multiply"/></g></svg></div></div>' +
      '<div style="position:fixed;bottom:0;opacity:0.8"><p>Fixed <span style="mix-blend-mode:multiply">blend</span></p></div><div style="height:1400px"></div>'
    if (hasTestFont()) jobs.push((async () => {
      const r = await runSuitePage(test, { script: `
        const out = {}
        for (const mode of ['pdfUA', 'pdfA']) out[mode] = toB64(await D.renderHTMLtoPDF(${JSON.stringify(body)}, { size: 'A4' }, { security: null, metadata: { title: 'Groups', language: 'en' }, [mode]: true }))
        return out` })
      if (r) test('C3-39: a tagged export with groups passes veraPDF as PDF/UA-2 and PDF/A-4, each group\'s content tagged in its form', () => {
        // each file's flavor read from its metadata, so one veraPDF run checks both
        const v = verapdf('0', { ua: r.pdfUA, a: r.pdfA })
        if (v) eq(v, { ua: 'PASS', a: 'PASS' })
        else console.log('  C3-39: veraPDF not found, its check skipped')
        const kids = groupedContent(r.pdfUA)
        for (const tag of ['H1', 'P', 'Link', 'Figure', 'Span']) ok(kids.includes(tag), `no ${tag} content in a group's form: ${kids.join(' ')}`)
      })
    })())
  }

  // Every group's cases printed: daeepdf's (renderHTMLtoPDF) and Chrome's (Page.printToPDF), A4 without margins, in
  // runs of 60 a page, the pages side by side
  const printGroups = async () => {
    const bodies = groups.flatMap(g => Object.values(g.cases))
    const runs = Array.from({ length: Math.ceil(bodies.length / 60) }, (_, i) => bodies.slice(i * 60, i * 60 + 60))
    const ready = `(async () => {
      await Promise.all([...document.images].map(i => i.decode().catch(() => {})))
      await document.fonts.ready
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
      return true
    })()`
    const printOurs = run => runPage({ timeoutMs: 300000, script: `
      const out = []
      for (const body of ${JSON.stringify(run)}) {
        try { out.push(toB64(await D.renderHTMLtoPDF('<style>body{margin:0}</style>' + body, { size: 'A4' }, { security: null }))) }
        catch (e) { out.push({ error: String(e && e.stack || e) }) }
      }
      return out` })
    const printChrome = run => devtools('<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0"></body></html>', run.flatMap(body => [
      ['Runtime.evaluate', { expression: `document.body.innerHTML = ${JSON.stringify(body)}; ${ready}`, awaitPromise: true }],
      ['Page.printToPDF', PRINT],
    ]), 300000)
    let ours, chrome
    try {
      [ours, chrome] = await Promise.all([printOurs, printChrome].map(print => Promise.all(runs.map(print)).then(r => r.flat())))
    } catch (e) {
      test('prints run', () => { throw e })
      return
    }
    let at = 0
    for (const { item, cases, checks, h } of groups) {
      const names = Object.keys(cases), first = at
      at += names.length
      try {
        checks(Object.fromEntries(names.map((name, i) => {
          const o = ours[first + i], c = chrome[(first + i) * 2 + 1]?.data
          if (typeof o !== 'string') throw new Error(`${name}: ${o.error}`)
          if (!c) throw new Error(`${name}: Chrome printed nothing`)
          const [a, b] = [o, c].map(b64 => Buffer.from(b64, 'base64'))
          return [name, { ours: pixels(a, 1, h), chrome: pixels(b, 1, h), page: n => ({ ours: pixels(a, n, h), chrome: pixels(b, n, h) }) }]
        })))
      } catch (e) {
        test(`${item}: pages run`, () => { throw e })
      }
    }
  }
  if (POPPLER) await printGroups()
  else console.log('  browser/svg: prints against Chrome skipped, needs poppler (pdftoppm)')
  await Promise.all(jobs)
}
