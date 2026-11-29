// Paint in a real layout engine: daeepdf's commands, rasters and PDFs, most against Chrome's own layout, paint or print
import { existsSync, readFileSync } from 'node:fs'
import zlib from 'node:zlib'
import { browserUnavailable, devtools, hasTestFont, runSuitePage } from '../helpers/browser.mjs'
import { png } from '../helpers/fontkit.mjs'
import { FONT, WASM } from '../helpers/fixtures.mjs'
import { readPdf } from '../helpers/pdfread.mjs'
import { POPPLER, pngRgb, poppler, raster } from '../helpers/tools.mjs'

const FACE = '<style>@font-face{font-family:T;src:url(font.ttf)}</style>'
// a Hebrew font without Latin punctuation, for RTL font fallback; macOS ships one, elsewhere its tests are skipped
const HEBREW = '/System/Library/Fonts/SFHebrew.ttf'
const A4 = { paperWidth: 595.28 / 72, paperHeight: 841.89 / 72, marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0, printBackground: true }
const pngFile = (w, h, rgba) => Buffer.from(png(w, h, rgba))
const pngUrl = (w, h, rgba) => `data:image/png;base64,${pngFile(w, h, rgba).toString('base64')}`
const DECO = 'text-decoration-color:rgb(255,0,0);text-decoration-thickness:3px;text-decoration-skip-ink:none'
// legacy rgb() and rgba(), as an SVG attribute carries them
const LEGACY = ['rgba(0,0,0,50%)', 'rgba(0,0,0,5%)', 'rgba(0,0,0,.5%)', 'rgb(300,0,0)', 'rgba(255, 0, 0, 0.5)', 'rgb(255 0 0 / 50%)', 'rgba(0,0,0,1e-1)', 'rgb(255,0,0)']

// The decoded content streams of a PDF Chrome printed
function chromeStreams(pdf) {
  const raw = pdf.toString('latin1'), out = []
  for (const m of raw.matchAll(/stream\r?\n/g)) {
    const at = m.index + m[0].length
    try { out.push(zlib.inflateSync(pdf.subarray(at, raw.indexOf('endstream', at))).toString('latin1')) } catch {}
  }
  return out
}

// The red rectangles Chrome's print fills, as [x, y, w, h] in CSS px (its page content is drawn at 4/3 of a pt)
const chromeRedRects = pdf => chromeStreams(pdf).flatMap(s => {
  let red = false
  const rects = []
  for (const m of s.matchAll(/(\S+) (\S+) (\S+) rg\b|(\S+) (\S+) (\S+) (\S+) re\s+f\b/g)) {
    if (m[1] !== undefined) red = +m[1] === 1 && +m[2] === 0 && +m[3] === 0
    else if (red) rects.push([+m[4], +m[5], +m[6], +m[7]])
  }
  return rects
})

// The text Chrome's print draws on its first page, line by line: each font's codes read through its ToUnicode map
function chromePrintText(pdf) {
  const raw = pdf.toString('latin1')
  const obj = n => raw.match(new RegExp(`(?:^|\\s)${n} 0 obj([\\s\\S]*?)endobj`))
  const stream = n => {
    const m = obj(n), at = m.index + m[0].indexOf('stream') + 6, start = at + raw.slice(at).match(/^\r?\n/)[0].length
    return zlib.inflateSync(pdf.subarray(start, raw.indexOf('endstream', start))).toString('latin1')
  }
  const page = raw.match(/\/Type \/Page\b[\s\S]*?endobj/)[0]
  const fonts = new Map([...page.match(/\/Font <<([\s\S]*?)>>/)[1].matchAll(/\/(\w+) (\d+) 0 R/g)].map(([, name, n]) => {
    const cmap = stream(obj(n)[1].match(/\/ToUnicode (\d+) 0 R/)[1]), map = new Map()
    const utf16 = h => String.fromCharCode(...h.match(/.{4}/g).map(x => parseInt(x, 16)))
    for (const [, block] of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) for (const [, a, b] of block.matchAll(/<(\w+)>\s*<(\w+)>/g)) map.set(parseInt(a, 16), utf16(b))
    for (const [, block] of cmap.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
      for (const [, a, b, c] of block.matchAll(/<(\w+)>\s*<(\w+)>\s*<(\w+)>/g)) for (let g = parseInt(a, 16); g <= parseInt(b, 16); g++) map.set(g, String.fromCharCode(parseInt(c, 16) + g - parseInt(a, 16)))
    }
    return [name, { map, digits: cmap.match(/<(\w+)>\s*<\w+>\s*endcodespacerange/)[1].length }]
  }))
  const lines = new Map()
  let font, y
  for (const m of stream(page.match(/\/Contents (\d+) 0 R/)[1]).matchAll(/\/(\w+) [\d.]+ Tf|1 0 0 -1 \S+ (\S+) Tm|<(\w*)> Tj/g)) {
    if (m[1]) font = fonts.get(m[1])
    else if (m[2]) y = Math.round(+m[2])
    else lines.set(y, (lines.get(y) ?? '') + (m[3].match(new RegExp(`.{${font.digits}}`, 'g')) ?? []).map(h => font.map.get(parseInt(h, 16)) ?? '?').join(''))
  }
  return [...lines.values()]
}

// [from, to] spans merged where they touch, to a tenth of a px
const runs = spans => spans.map(([a, b]) => [Math.round(a * 10) / 10, Math.round(b * 10) / 10]).sort((p, q) => p[0] - q[0])
  .reduce((all, [a, b]) => { const last = all.at(-1); if (last && a <= last[1] + 0.2) last[1] = Math.max(last[1], b); else all.push([a, b]); return all }, [])

// [x1, x2, y] decoration spans as each 40px line's runs
const byLine = spans => Object.fromEntries(Object.entries(Object.groupBy(spans, ([, , y]) => Math.floor(y / 40))).map(([k, v]) => [k, runs(v.map(([a, b]) => [a, b]))]))

// A baseline gray JPEG whose header declares width x height, every block flat (one-symbol Huffman tables), its entropy
// data cut to `dataBytes` as a truncated file's
function jpeg(width, height, dataBytes) {
  const u16 = v => [v >> 8 & 255, v & 255]
  const seg = (marker, body) => [0xFF, marker, ...u16(body.length + 2), ...body]
  const huff = cls => [cls << 4, 1, ...Array(15).fill(0), 0]
  return Buffer.concat([
    Buffer.from([0xFF, 0xD8]),
    Buffer.from(seg(0xDB, [0, ...Array(64).fill(1)])),
    Buffer.from(seg(0xC0, [8, ...u16(height), ...u16(width), 1, 1, 0x11, 0])),
    Buffer.from(seg(0xC4, [...huff(0), ...huff(1)])),
    Buffer.from(seg(0xDA, [1, 1, 0x00, 0, 63, 0])),
    Buffer.alloc(dataBytes),
    Buffer.from([0xFF, 0xD9]),
  ])
}

// The bounds [left, top, right, bottom] of the pixels in [x, y, w, h] that `is` picks, or null
function inkBox(img, is, [x0, y0, w, h]) {
  let l = Infinity, t = Infinity, r = -1, b = -1
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) if (is(img.at(x, y))) { l = Math.min(l, x); t = Math.min(t, y); r = Math.max(r, x + 1); b = Math.max(b, y + 1) }
  return r < 0 ? null : [l, t, r, b]
}

// Per window, the pixels two rasters differ at past antialiasing, or 0 up to `seam` (pdftoppm flattens curves inside
// Chrome's); `reach` takes a match that far off and skips edge blends, for the rasters pdftoppm resamples
const differing = (a, b, windows, seam = 2, reach = 0) => windows.map(([x0, y0, w, h]) => {
  let n = 0
  const same = (p, q) => p.every((v, i) => Math.abs(v - q[i]) <= 60)
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      if (reach && a.at(x, y).some(v => v > 60 && v < 195)) continue
      let found = false
      for (let dy = -reach; dy <= reach && !found; dy++) for (let dx = -reach; dx <= reach && !found; dx++) found = same(a.at(x, y), b.at(x + dx, y + dy))
      if (!found) n++
    }
  }
  return n > seam ? n : 0
})

const dark = ([r, g, b]) => r + g + b < 200
const isRed = ([r, g, b]) => r > 180 && g < 110 && b < 110
const close = (a, b, px) => !!a && !!b && a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= px)

// Cases laid out in the slots of a grid, each html in an absolutely placed box of its own
const place = (cases, slot) => Object.values(cases).map((html, i) => {
  const [x, y, w, h] = slot(i)
  return `<div style="position:absolute;left:${x}px;top:${y}px;width:${w}px;height:${h}px">${html}</div>`
}).join('')

// Each case's ink in its slot, daeepdf's against Chrome's: the ones off by more than px at the sides picked
const offInk = (p, cases, slot, is, sides, px) => Object.keys(cases).map((name, i) => [name, inkBox(p.ours, is, slot(i)), inkBox(p.chrome, is, slot(i))])
  .filter(([, a, b]) => !a || !b || sides.some(k => Math.abs(a[k] - b[k]) > px))
  .map(([n, a, b]) => `${n}: daeepdf ${JSON.stringify(a)}, Chrome ${JSON.stringify(b)}`)

// F-01: cases under an identity filter (and mask), against Chrome's pixels for each unfiltered, in 300px grid cells
const F01_RED = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="red"/></svg>')
const F01 = {
  svg: { html: '<svg width="100" height="100"><rect width="100" height="100" fill="red"/></svg>', wrap: false },
  opacity: { html: '<div style="opacity:0;width:100px;height:100px;background:red"></div>' },
  borderBottom: { html: '<div style="width:100px;height:100px;border-bottom:20px solid red"></div>' },
  borderTop: { html: '<div style="width:100px;height:100px;border-top:20px solid red"></div>' },
  rotate: { html: '<div style="padding:30px"><div style="transform:rotate(45deg);width:100px;height:100px;background:red"></div></div>' },
  overflow: { html: '<div style="overflow:hidden;width:100px;height:100px"><div style="width:300px;height:300px;background:red"></div></div>' },
  bgUrl: { html: `<div style="width:100px;height:100px;background:url('${F01_RED}')"></div>` },
  visibility: { html: '<div style="visibility:hidden;background:red"><div style="visibility:visible;width:100px;height:100px;background:red"></div></div>' },
  shadow: { html: '<div style="padding:20px"><div style="width:100px;height:100px;box-shadow:120px 0 0 red"></div></div>' },
  overflowOut: { html: '<div style="height:50px;width:100px"><div style="height:200px;background:red"></div></div>', wrap: false },
}
// F-24: column rules, [template, Chrome's print: each rule's band across and down in pt, left to right]
const rules = (x, n = 40) => `${FACE}<div style="margin:40px;width:300px;column-gap:20px;font:16px/20px T;${x}">${'word '.repeat(n)}</div>`
const F24 = {
  two: [rules('columns:2;column-rule:6px solid #00f'), '140.25-144.75 30-135'],
  padded: [rules('columns:2;padding:10px;border:2px solid #000;column-rule:6px solid #00f'), '149.25-153.75 39-144'],
  wide: [rules('columns:2;column-gap:4px;column-rule:12px solid #00f'), '138-147 30-135'],
  rtl: [rules('columns:3;column-rule:6px solid #00f;direction:rtl'), '100.5-105 30-135 | 180-184.5 30-135'],
  empty: [rules('column-count:3;column-fill:auto;height:200px;column-rule:4px solid #00f', 10), ''],
}

// The cases needing no Chrome of their own, one page for all: a section that throws records its error, sinking no other
const SCRIPT = `
const FONT = ${JSON.stringify(FACE)}
const HAS_FONT = ${hasTestFont()}
const cap = async (html, extra) => (await D.fromHTML(html, { size: 'A4' }, {}, extra)).commands
const imgs = cmds => cmds.filter(c => c.type === 'image' || c.type === 'raw-image')
const pixels = async png => {
  const bmp = await createImageBitmap(new Blob([png], { type: 'image/png' }))
  const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height
  const x = c.getContext('2d'); x.drawImage(bmp, 0, 0)
  const d = x.getImageData(0, 0, c.width, c.height).data
  return { w: c.width, h: c.height, data: d, at: (px, py) => Array.from(d.slice((py * c.width + px) * 4, (py * c.width + px) * 4 + 4)) }
}
// a PNG's width x height, from its header
const pngPixels = b => { const v = new DataView(b.buffer, b.byteOffset); return v.getUint32(16) * v.getUint32(20) }
// the pixel count of every canvas read back while fn runs
const canvasReads = async fn => {
  const seen = [], toDataURL = HTMLCanvasElement.prototype.toDataURL, toBlob = HTMLCanvasElement.prototype.toBlob
  HTMLCanvasElement.prototype.toDataURL = function (...a) { seen.push(this.width * this.height); return toDataURL.apply(this, a) }
  HTMLCanvasElement.prototype.toBlob = function (...a) { seen.push(this.width * this.height); return toBlob.apply(this, a) }
  try { return { result: await fn(), seen } } finally {
    HTMLCanvasElement.prototype.toDataURL = toDataURL
    HTMLCanvasElement.prototype.toBlob = toBlob
  }
}
// an export's budget with its pixels or tile draws cut, so inputs that spend it stay small
const budget = (key, value) => Object.assign(new D.RasterBudget(), { [key]: value })
// console.warn's messages while fn runs
const warnings = async fn => {
  const warns = [], warn = console.warn
  console.warn = (...a) => warns.push(a.join(' '))
  try { return { result: await fn(), warns } } finally { console.warn = warn }
}
const ONE_PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=='
const out = {}
const section = async (name, fn) => { try { out[name] = await fn() } catch (e) { out[name] = { error: String(e && e.stack || e) } } }

// S2-12: hrefs the URL parser reads as a fragment, on a host page whose address has a query; first, before any export
// could keep the page's address
await section('S212', async () => {
  history.replaceState(null, '', '/page.html?token=SECRET123#view')
  try {
    const body = [' #total', '&#1;#total', '#to&#10;tal', ' ', '#total'].map(h => '<p><a href="' + h + '">link</a></p>').join('') +
      '<div style="height:1200px"></div><h2 id="total">Total</h2>'
    return { links: (await cap(body)).filter(c => c.type === 'link').map(c => c.href), pdf: toB64(await D.renderHTMLtoPDF(body, { size: 'A4' }, { security: null })) }
  } finally {
    history.replaceState(null, '', '/page.html')
  }
})

// S-08: a border-image fill of 1px tiles on a box two pages tall
await section('S08border', async () => {
  const fill = imgs(await cap('<div style="width:600px;height:2000px;border:1px solid;border-image:url(red3.png) 1 fill / 1px round"></div>'))
  return { count: fill.length, offPage: fill.filter(c => c.y >= 841.89 || c.y + c.h <= 0).length }
})
// a 20px tile on a 794x1100px box is 2,200 tiles
await section('S08bg', async () => {
  const cmds = await cap('<div style="width:794px;height:1100px;background:url(red.png) 0 0/20px 20px"></div>')
  const bg = imgs(cmds)
  const r = { count: bg.length, right: Math.max(...bg.map(c => c.x + c.w)), bottom: Math.max(...bg.map(c => c.y + c.h)) }
  await D.rasterizeSVGs(cmds)
  r.formats = [...new Set(imgs(cmds).map(c => c.format))]
  const first = imgs(cmds)[0]
  if (first?.format === 'png') { const p = await pixels(first.src); r.pixel = p.at(Math.floor(p.w / 2), Math.floor(p.h / 4)) }
  return r
})
// a 0.5px mask tile on a 600px box
await section('S08mask', async () => {
  let draws = 0
  const drawImage = CanvasRenderingContext2D.prototype.drawImage
  CanvasRenderingContext2D.prototype.drawImage = function (...a) { draws++; return drawImage.apply(this, a) }
  try {
    const m = imgs(await cap('<div style="width:600px;height:600px;background:#00f;mask:url(red.png) 0 0/0.5px 0.5px;-webkit-mask:url(red.png) 0 0/0.5px 0.5px"></div>'))[0]
    const p = m && await pixels(m.src)
    return { draws, farCorner: p?.at(p.w - 3, p.h - 3)[3] }
  } finally {
    CanvasRenderingContext2D.prototype.drawImage = drawImage
  }
})
await section('S08fixed', async () =>
  imgs(await cap('<div style="position:fixed;top:0;left:0;width:600px;height:600px;border:1px solid;border-image:url(red3.png) 1 fill / 1px round"></div>')).length)

// D-05: CSS Color 4 paint in inline and <img> SVG vectors
await section('D05', async () => {
  const cmds = await cap('<div style="color:oklch(0.6 0.2 30)"><svg width="40" height="20" viewBox="0 0 40 20">' +
    '<rect width="20" height="20" fill="currentColor"/><path d="M25 0V20" stroke="currentColor" stroke-width="4" fill="none"/></svg>' +
    '<div style="width:10px;height:10px;background:currentColor"></div><div style="width:10px;height:10px;background:lab(50% 40 30)"></div>' +
    '<img style="width:20px;height:20px" src="data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="lab(50% 40 30)"/></svg>') + '"></div>')
  const rects = cmds.filter(c => c.type === 'rect' && c.fill).map(c => c.fill)
  return { paths: cmds.filter(c => c.type === 'path').map(c => ({ fill: c.fill, stroke: c.stroke })), oklch: rects[0], lab: rects[1] }
})

// D-V02: the corners of filter and mask rasters
await section('DV02', async () => {
  // alpha of the element's raster at CSS px (x, y), the raster being cssW CSS px wide
  const alphaAt = async (html, x, y, cssW) => {
    const p = await pixels((await cap(html)).find(c => c.type === 'image').src), k = p.w / cssW
    return p.at(Math.round(x * k), Math.round(y * k))[3]
  }
  return {
    circle: await alphaAt('<div style="width:200px;height:200px;background:#00f;border-radius:50%;filter:grayscale(0.01)"></div>', 20, 20, 200),
    percent: await alphaAt('<div style="width:300px;height:100px;background:#00f;border-radius:10%;filter:grayscale(0.01)"></div>', 12, 1, 300),
    elliptic: await alphaAt('<div style="width:300px;height:100px;background:#00f;border-radius:30px / 10px;filter:grayscale(0.01)"></div>', 5, 8, 300),
    masked: await alphaAt('<div style="width:200px;height:200px;background:#00f;border-radius:50%;mask:linear-gradient(#000,#000);-webkit-mask:linear-gradient(#000,#000)"></div>', 20, 20, 200),
    img: await alphaAt('<img src="red.png" style="width:200px;height:200px;border-radius:50%;filter:grayscale(1)">', 5, 5, 200),
    imgCenter: await alphaAt('<img src="red.png" style="width:200px;height:200px;border-radius:50%;filter:grayscale(1)">', 100, 100, 200),
  }
})

// H-01: url() in backgrounds, border images, masks, @font-face and SVG paint refs
await section('H01', async () => {
  const apos = String.fromCharCode(39)
  const svg = "data:image/svg+xml,%3csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3e%3cpath fill='none' stroke='%23343a40' stroke-width='2' d='M2 5l6 6 6-6'/%3e%3c/svg%3e"
  const box = css => cap('<style>.x{width:40px;height:40px;' + css + '}</style><div class="x"></div>')
  const r = {
    bgSvg: imgs(await box('background:url("' + svg + '") no-repeat')).length,
    bgParen: imgs(await box('background:url("photo (1).png") no-repeat')).length,
    bgApos: imgs(await box('background:url("it' + apos + 's.png") no-repeat')).length,
    borderImage: imgs(await box('border:10px solid;border-image:url("' + svg + '") 4 fill')).length,
    mask: imgs(await box('background:#00f;mask:url("' + svg + '");-webkit-mask:url("' + svg + '")')).length,
  }
  const paint = async html => (await cap(html)).filter(c => c.type === 'path').map(c => c.gradient ? 'gradient' : JSON.stringify(c.fill))
  const grad = id => '<defs><linearGradient id="' + id + '"><stop offset="0" stop-color="red"/><stop offset="1" stop-color="blue"/></linearGradient></defs>'
  r.svgStyle = await paint('<svg width="20" height="20" viewBox="0 0 10 10">' + grad('gA') + '<rect width="10" height="10" style="fill:url(#gA)"/></svg>')
  r.svgClass = await paint('<style>.bar{fill:url(#gB)}</style><svg width="20" height="20" viewBox="0 0 10 10">' + grad('gB') + '<rect class="bar" width="10" height="10"/></svg>')
  r.imgStyle = await paint('<img style="width:20px;height:20px" src="data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">' +
    grad('g') + '<rect width="10" height="10" style="fill: url(&quot;#g&quot;);"/></svg>') + '">')
  if (HAS_FONT) {
    const text = async (src, family) => (await cap('<style>@font-face{font-family:' + family + ';src:url("' + src + '")}</style><p style="font:16px ' + family + '">Hello</p>'))
      .filter(c => c.type === 'text').map(c => c.text).join()
    r.fontSpace = await text('Brand Regular.ttf', 'BrandSpace')
    r.fontParen = await text('brand(v2).ttf', 'BrandParen')
    const svgText = (await cap('<style>@font-face{font-family:BrandSvg;src:url("brand(v2).ttf")}</style><svg width="60" height="20"><text y="15" font-family="BrandSvg">Hi</text></svg>'))
      .find(c => c.type === 'image')
    r.svgFontInlined = !!svgText && new TextDecoder().decode(svgText.src).includes(';base64,')
  }
  return r
})

// S-10: an export draws images as they are now, and only its own template's fonts
await section('S10', async () => {
  const realFetch = window.fetch
  let color = 'red'
  window.fetch = (input, init) => realFetch(String(input).endsWith('swap.png') ? color + '.png' : input, init)
  try {
    const html = '<img src="swap.png" style="width:8px;height:8px"><div style="width:8px;height:8px;background:url(swap.png)"></div>'
    const px = async cmds => Promise.all(imgs(cmds).map(async c => (await pixels(c.src)).at(0, 0).slice(0, 3).join()))
    const first = await px(await cap(html))
    color = 'blue'
    const second = await px(await cap(html))
    // a template declaring a font for its SVG text, then one that doesn't
    const svgFace = async html => new TextDecoder().decode((await cap(html)).find(c => c.type === 'image')?.src ?? new Uint8Array()).includes('@font-face')
    const ownFontFace = await svgFace('<style>@font-face{font-family:SecretCo;src:url(secret.ttf)}</style><svg width="60" height="20"><text y="15" font-family="SecretCo">A</text></svg>')
    const laterFontFace = await svgFace('<svg width="60" height="20"><text y="15" font-family="SecretCo">B</text></svg>')
    return { first, second, ownFontFace, laterFontFace }
  } finally {
    window.fetch = realFetch
  }
})

// S-11: raster fallbacks past the 16 MP cap, on a page holding each box whole so it rasterizes once, and an SVG sliver
await section('S11', async () => {
  const raster = async (html, size = { width: 1900, height: 1900 }) => {
    const { commands } = await D.fromHTML(html, { size })
    await D.rasterizeSVGs(commands)
    return imgs(commands).map(c => c.format === 'png' ? pngPixels(c.src) : -1)
  }
  const big = 'width:2400px;height:2400px;'
  const r = {
    filter: await raster('<div style="' + big + 'background:#00f;filter:blur(1px)"></div>'),
    mask: await raster('<div style="' + big + 'background:#00f;mask:linear-gradient(#000,transparent);-webkit-mask:linear-gradient(#000,transparent)"></div>'),
    conic: await raster('<div style="' + big + 'background:conic-gradient(red,blue)"></div>'),
    svgText: await raster('<svg style="' + big + '" viewBox="0 0 10 10"><text y="8" font-size="8">A</text></svg>'),
    borderImage: Math.max(...await raster('<div style="' + big + 'border:600px solid;border-image:linear-gradient(red,blue) 30% fill"></div>', 'A4')),
  }
  // an <img> SVG with text (raster fallback) drawn far under a pt tall
  const sliver = encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="10000" height="1"><text y="1" font-size="1">A</text><rect width="10000" height="1" fill="red"/></svg>')
  r.sliver = await raster('<img style="width:200px;height:200px;object-fit:contain" src="data:image/svg+xml,' + sliver + '">', 'A4')
  return r
})

// B-12: text-overflow: ellipsis is the block's, wherever its text sits
if (HAS_FONT) await section('B12', async () => {
  const t = async inner => (await cap(FONT + '<div style="width:120px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font:16px T">' + inner + '</div>'))
    .filter(c => c.type === 'text').map(c => c.text).join('|')
  const text = 'A very long line of text that overflows'
  return { direct: await t(text), span: await t('<span>' + text + '</span>'), link: await t('<a href="#x">' + text + '</a>') }
})

// B-18: an icon used from a sprite elsewhere in the page
await section('B18', async () => {
  const sprite = '<svg style="display:none"><symbol id="phone" viewBox="0 0 10 10"><path d="M0 0H10V10H0Z" fill="#f00"/></symbol></svg>'
  const cmds = await cap(sprite + '<svg width="20" height="20" viewBox="0 0 10 10"><use href="#phone"/></svg>')
  const switched = imgs(await cap('<svg width="20" height="20" viewBox="0 0 10 10"><switch><rect width="10" height="10" fill="red"/></switch></svg>')).length
  return { paths: cmds.filter(c => c.type === 'path').map(c => c.fill), switched }
})

// B-V04: an SVG background tiles at its own size, or contain-sized from its viewBox ratio
await section('BV04', async () => {
  const bg = async (svg, w, h) => imgs(await cap('<div style="width:' + w + 'px;height:' + h + 'px;background:url(&quot;data:image/svg+xml,' +
    encodeURIComponent(svg).replace(/'/g, '%27') + '&quot;)"></div>')).map(c => [c.w, c.h].join('x'))
  return {
    sized: await bg("<svg xmlns='http://www.w3.org/2000/svg' width='20' height='20'><circle cx='10' cy='10' r='5'/></svg>", 200, 100),
    ratio: await bg("<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 20 10'><rect width='20' height='10'/></svg>", 200, 200),
  }
})

// B-V05: a data: URL with a bare % (an SVG's width='100%')
await section('BV05', async () => {
  const svg = "<svg xmlns='http://www.w3.org/2000/svg' width='100%' height='100%' viewBox='0 0 10 10'><rect width='10' height='10' fill='red'/></svg>"
  const cmds = await cap('<img style="width:20px;height:20px" src="data:image/svg+xml,' + svg + '"><div style="width:20px;height:20px;background:url(&quot;data:image/svg+xml,' + svg + '&quot;)"></div>')
  return { img: cmds.filter(c => c.type === 'path').map(c => c.fill), bg: imgs(cmds).length }
})

// B-V08: hyphens: auto adds a hyphen only where hyphenation broke a word
if (HAS_FONT) await section('BV08', async () => {
  const words = async (css, text) => (await cap(FONT + '<p lang="en" style="margin:0;width:60px;font:16px T;hyphens:auto;' + css + '">' + text + '</p>'))
    .filter(c => c.type === 'text').map(c => c.text)
  return {
    hard: await words('', 'state-of-the-art E-Mail-Adresse'),
    emergency: await words('overflow-wrap:anywhere', 'billing@example.com'),
    dictionary: await words('', 'hyphenation extraordinary'),
  }
})

// D-06: transparent text on every text path stays as invisible text
if (HAS_FONT) await section('D06', async () => {
  const texts = async html => (await cap(FONT + '<div style="font:16px T">' + html + '</div>')).filter(c => c.type === 'text' && c.opacity !== 0).map(c => c.text + ':' + c.color)
  return {
    horizontal: await texts('<p style="color:transparent">abc</p>'),
    vertical: await texts('<p style="writing-mode:vertical-rl;color:transparent">abc</p>'),
    verticalFill: await texts('<p style="writing-mode:vertical-rl;-webkit-text-fill-color:transparent">abc</p>'),
    firstLetter: await texts('<style>.fl::first-letter{color:transparent}</style><p class="fl" style="color:#00f">Hello</p>'),
    firstLine: await texts('<style>.fn::first-line{color:transparent}</style><p class="fn" style="width:60px">one two three</p>'),
    marker: await texts('<style>.m li::marker{color:transparent}</style><ol class="m"><li>item</li></ol>'),
    field: (await cap(FONT + '<input value="x" style="font:16px T;color:transparent">')).filter(c => c.type === 'field').map(c => !!c.font + '|' + c.size + '|' + c.blank),
  }
})

// D-07: a clone-fragmented block's url() background on every fragment
await section('D07', async () => {
  const cmds = await cap('<div style="box-decoration-break:clone;-webkit-box-decoration-break:clone;height:1500px;border:4px solid #000;background:#eee url(red.png) no-repeat"></div>')
  return [1, 2].map(p => {
    const fill = cmds.find(c => c.page === p && c.type === 'rect' && c.fill)
    return imgs(cmds).filter(c => c.page === p).map(c => +(c.y - fill.y).toFixed(2))
  })
})

// D-08: filtered and masked rasters capitalize like the page does
if (HAS_FONT) await section('D08', async () => {
  const raster = async (css, text) => (await pixels(imgs(await cap(FONT + '<div style="width:200px;font:32px T;' + css + '">' + text + '</div>'))[0].src)).data
  const diff = (a, b) => { let n = 0; for (let i = 3; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) > 64) n++; return n }
  const r = {}
  for (const [k, css] of [['filter', 'filter:grayscale(0.01)'], ['mask', 'mask:linear-gradient(#000,#000);-webkit-mask:linear-gradient(#000,#000)']]) {
    const capitalized = await raster(css + ';text-transform:capitalize', 'hello world')
    r[k] = { vsCapitalized: diff(capitalized, await raster(css, 'Hello World')), vsSource: diff(capitalized, await raster(css, 'hello world')) }
  }
  return r
})

// D-V03: no-break, narrow and ideographic spaces against Chrome's widths for them
if (HAS_FONT) await section('DV03', async () => {
  // the last word's offset from the first: Chrome's, and the PDF's (command x plus the drawn prefix)
  const offset = async (css, text) => {
    const html = '<p style="margin:0;font:16px T;' + css + '">' + text + '</p>'
    const cmds = (await cap(FONT + html)).filter(c => c.type === 'text')
    const host = document.createElement('div')
    host.innerHTML = FONT + html
    document.body.appendChild(host)
    await document.fonts.load('16px T')
    const t = host.querySelector('p').firstChild, words = [...t.textContent.matchAll(/\\S+/g)]
    const left = m => { const r = document.createRange(); r.setStart(t, m.index); r.setEnd(t, m.index + m[0].length); return r.getBoundingClientRect().left }
    const chrome = left(words.at(-1)) - left(words[0])
    host.remove()
    const c2d = document.createElement('canvas').getContext('2d')
    c2d.font = '16px T'
    const last = words.at(-1)[0], cmd = cmds.findLast(c => c.text.includes(last))
    const pdf = (cmd.x - cmds[0].x) * 4 / 3 + c2d.measureText(cmd.text.slice(0, cmd.text.lastIndexOf(last))).width
    return [Math.round(chrome * 10) / 10, Math.round(pdf * 10) / 10]
  }
  return {
    nbspRun: await offset('', 'A&nbsp;&nbsp;&nbsp;&nbsp;B'),
    narrow: await offset('width:200px;text-align:right', '1\u202f234\u202f567,50 kr'),
    ideographic: await offset('', 'A　B'),
    lone: (await cap(FONT + '<p style="font:16px T">10&nbsp;kg and more</p>')).filter(c => c.type === 'text').map(c => c.text),
  }
})

// D-17: a rounded multi-color border with square corners
await section('D17', async () => {
  const paths = (await cap('<div style="width:100px;height:50px;border:4px solid;border-color:red blue green orange;border-radius:10px 0 10px 0"></div>'))
    .filter(c => c.type === 'path')
  return { paths: paths.length, degenerate: paths.flatMap(p => p.ops).filter(o => o.op === 'c' && o.args.every((v, i) => v === o.args[i % 2])).length }
})

// D-18: list markers numbered through counterText
if (HAS_FONT) await section('D18', async () => {
  const marker = async (type, start) => (await cap(FONT + '<ol style="font:16px T;list-style-type:' + type + '" start="' + start + '"><li>x</li></ol>'))
    .filter(c => c.type === 'text' && c.text !== 'x').map(c => c.text).join()
  return [await marker('upper-roman', 14), await marker('decimal-leading-zero', 7), await marker('lower-greek', 3),
    await marker('lower-alpha', 28), await marker('upper-latin', 0), await marker('decimal', 12)].join(' ')
})

// D-V07: an element with a filter and a mask, the mask clipping the filter's overflow
await section('DV07', async () => {
  const cmds = imgs(await cap('<div style="margin:40px;width:100px;height:100px;background:#00f;filter:drop-shadow(0 0 4px #f00);' +
    'mask:linear-gradient(#000,transparent);-webkit-mask:linear-gradient(#000,transparent)"></div>'))
  const p = await pixels(cmds[0].src), a = (fx, fy) => p.at(Math.floor(p.w * fx), Math.floor(p.h * fy))[3]
  // the raster spans the box and the shadow's reach: samples inside the box near its top and bottom, and just outside
  return { count: cmds.length, top: a(0.5, 0.2), bottom: a(0.5, 0.85), outside: a(0.02, 0.5) }
})

// S-N04: a border-image slice past its 1x1 source, and a never-drawn 8000x8000 canvas
await section('SN04', async () => {
  const border = await canvasReads(async () => imgs(await cap('<div style="width:200px;height:200px;border:20px solid #000;' +
    'border-image-source:url(' + ONE_PX + ');border-image-slice:8000"></div>')).length)
  // the frame's canvas has the frame's own prototype, out of the hook's reach: its snapshot shows in the PNG
  const canvas = imgs(await cap('<canvas width="8000" height="8000" style="width:100px;height:100px"></canvas>')).map(c => pngPixels(c.src))
  return { border, canvas }
})

// S-N07: a 200-layer box-shadow on 20 boxes, and a 400-layer text-shadow on three lines
await section('SN07', async () => {
  const list = (n, blur) => Array.from({ length: n }, (_, j) => (j % 7) + 'px ' + (j % 5) + 'px ' + blur + ' rgba(0,0,0,0.' + (10 + j % 80) + ')').join(',')
  const boxes = await cap('<style>i{display:block;width:20px;height:20px;margin:2px;border-radius:4px;box-shadow:' + list(200, '120px') + '}</style>' + '<i></i>'.repeat(20))
  const shadows = boxes.filter(c => c.shadow).map(c => c.shadow.length)
  // a sharp shadow is a path of the glyphs' outlines
  const lines = HAS_FONT ? await cap(FONT + '<p style="font:16px T;text-shadow:' + list(400, '0px') + '">a<br>b<br>c</p>') : null
  const text = lines && lines.filter(c => c.type === 'path').length + ' + ' + lines.filter(c => c.type === 'text').length
  return { shadows: shadows.length + ' x ' + [...new Set(shadows)], text }
})

// S-N10: one 64 MP budget for an export: three 16 MP conic gradients and three 16 MP filtered SVGs; and five 1 MP
// WebPs, which only the browser decodes, under a budget cut to 4 MP
await section('SN10', async () => {
  const colors = ['rgb(255,0,0)', 'rgb(0,128,0)', 'rgb(0,0,255)']
  const html = colors.map(c => '<div style="width:2400px;height:2400px;background:conic-gradient(' + c + ',' + c + ')"></div>').join('') +
    colors.map((c, i) => '<svg width="1777" height="1777"><filter id="f' + i + '"><feFlood flood-color="' + c + '"/></filter>' +
      '<rect width="1777" height="1777" filter="url(#f' + i + ')"/></svg>').join('')
  const rasters = (await canvasReads(() => D.renderHTMLtoPDF(html, { size: 'A4' }, { security: null }))).seen
  const webp = []
  for (let i = 0; i < 5; i++) {
    const c = document.createElement('canvas'); c.width = c.height = 1000
    const x = c.getContext('2d'); x.fillStyle = 'rgb(' + (40 * i) + ',90,200)'; x.fillRect(0, 0, 1000, 1000)
    const blob = await new Promise(r => c.toBlob(r, 'image/webp'))
    webp.push(await new Promise(r => { const f = new FileReader(); f.onload = () => r(f.result); f.readAsDataURL(blob) }))
  }
  const decoded = (await D.fromHTML(webp.map(u => '<img src="' + u + '" style="width:40px;height:40px">').join(''), { size: 'A4' }, {}, {}, false, [], budget('left', 4e6)))
    .commands.filter(c => c.type === 'raw-image').map(c => c.raw.width * c.raw.height)
  return { rasters, decoded }
})

// O-15: a border-image that fails to load, and one on the template root
await section('O15', async () => {
  const red = cmds => cmds.filter(c => (c.type === 'rect' && String(c.stroke) === '255,0,0') || (c.type === 'path' && String(c.fill) === '255,0,0')).length
  const box = src => cap('<div style="width:100px;height:60px;border:6px solid rgb(255,0,0);border-image:' + src + ' 3"></div>')
  return {
    missing: red(await box('url(missing.png)')),
    loaded: red(await box('url(blue3.png)')),
    root: imgs(await cap('<style>body{border:6px solid rgb(255,0,0);border-image:url(blue3.png) 1 fill / 6px;height:200px}</style><p>x</p>')).length,
  }
})

// O-20: list markers and counter() in CSS counter styles and the template's own @counter-style rules;
// a marker's runs left to right, a right-to-left one marked <
if (HAS_FONT) await section('O20', async () => {
  const rules = '<style>@counter-style stars{system:cyclic;symbols:"*" "+";suffix:" ) "}' +
    '@counter-style paren{system:extends lower-roman;prefix:"(";suffix:") "}' +
    '@counter-style wide{system:extends decimal;pad:100000000 "x"}@counter-style e1{system:extends e2;suffix:"1 "}' +
    '@counter-style e2{system:extends e1;prefix:"2"}@media print{@counter-style stars{system:cyclic;symbols:P}}</style>'
  const markers = async (type, values, dir = 'ltr') => {
    const cmds = await cap(FONT + rules + '<ol dir="' + dir + '" style="font:16px T;list-style-type:' + type + '">' +
      values.map(v => '<li value="' + v + '">x</li>').join('') + '</ol>')
    const lines = []
    for (const c of cmds.filter(c => c.type === 'text' && c.text !== 'x')) {
      let line = lines.find(l => Math.abs(l.y - c.y) < 1)
      if (!line) lines.push(line = { y: c.y, runs: [] })
      line.runs.push({ x: c.x, text: (c.direction === 'rtl' ? '<' : '') + c.text })
    }
    return lines.map(l => l.runs.sort((a, b) => a.x - b.x).map(r => r.text).join('|')).join(' ')
  }
  return {
    ltr: [await markers('hebrew', [42, 1000]), await markers('cjk-decimal', [42]), await markers('stars', [1, 2]),
      await markers('paren', [42, 4000]), await markers('upper-greek', [42])].join(' / '),
    rtl: [await markers('decimal', [7], 'rtl'), await markers('hebrew', [42], 'rtl'), await markers('cjk-decimal', [42], 'rtl'),
      await markers('paren', [3], 'rtl')].join(' / '),
    edges: [await markers('wide', [7]), await markers('e1', [1]), await markers('e2', [1])].join(' / '),
    content: (await cap(FONT + rules + '<style>p{counter-reset:c 2}p::before{content:counter(c, stars) counter(c, cjk-decimal) counter(c, none)}</style>' +
      '<p style="font:16px T">x</p>')).filter(c => c.type === 'text').map(c => c.text).join('|'),
    // fromDOM copies the page's sheets, and a cross-origin one's rules can't be read
    crossOrigin: await (async () => {
      const link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: 'http://localhost:' + location.port + '/plain.css' })
      await new Promise(done => { link.onload = link.onerror = done; document.head.append(link) })
      const host = document.createElement('div')
      host.innerHTML = '<ol style="font:16px T;list-style-type:lower-greek"><li>x</li></ol>'
      document.body.append(host)
      try {
        // a live element has no template fonts of its own: it draws with the engine's T that a capture left registered
        const t = (await cap(FONT + '<p style="font:16px T">x</p>')).find(c => c.type === 'text')
        const fonts = { T: { name: t.font, style: t.style, weight: t.weight } }
        return (await D.fromDOM(host, { size: 'A4' }, fonts)).commands.filter(c => c.type === 'text' && c.text !== 'x').map(c => c.text).join('|')
      } catch (e) { return String(e) } finally { host.remove(); link.remove() }
    })(),
  }
})

// O-22: line ends as Chrome draws them
if (HAS_FONT) await section('O22', async () => {
  const lines = async (w, text) => (await cap(FONT + '<p lang="en" style="margin:0;width:' + w + 'px;font:16px T;hyphens:auto">' + text + '</p>'))
    .filter(c => c.type === 'text').map(c => c.text).join(' / ')
  return {
    missing: await lines(85, 'extraordinary billing@example.com'),
    extra: await lines(55, 'hyphenation https://example.com/very/long/path/name'),
    first: await lines(100, 'hyphenation https://example.com/very/long/path/name'),
  }
})

// O-16: a transparent block's ::first-letter and ::first-line in their own color
if (HAS_FONT) await section('O16', async () => {
  const texts = async html => (await cap(FONT + '<div style="font:16px T">' + html + '</div>')).filter(c => c.type === 'text' && c.opacity !== 0).map(c => c.text + ':' + c.color)
  return {
    letter: await texts('<style>.t::first-letter{color:#f00}</style><p class="t" style="color:transparent">Hello</p>'),
    line: await texts('<style>.u::first-line{color:#f00}</style><p class="u" style="color:transparent;width:60px">one two three</p>'),
    ellipsis: await texts('<style>.e::first-line{color:#f00}</style><p class="e" style="color:transparent;width:60px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">one two three</p>'),
  }
})

// O-18: a sliced inline lays its backgrounds out on one strip of its line fragments, each showing its own part
if (HAS_FONT) await section('O18', async () => {
  const html = bg => FONT + '<p style="margin:0;width:170px;font:16px/30px T"><span style="background:' + bg + '">aaa bbb ccc ddd eee fff ggg hhh iii</span></p>'
  const tops = async bg => (await cap(html(bg))).filter(c => c.type === 'image').map(c => c.y * 4 / 3)
  // the fragments' own widths, from a plain fill's rect on each
  const frags = (await cap(html('#0f0'))).filter(c => c.type === 'rect' && c.fill).map(c => c.w * 4 / 3)
  return {
    frags: frags.length, strip: frags.reduce((a, b) => a + b, 0),
    tiles: await tops('url(red8.png)'), right: await tops('url(red8.png) no-repeat right center'),
    gradients: (await cap(html('linear-gradient(to right, red, blue)'))).filter(c => c.gradient).map(c => c.w * 4 / 3),
  }
})

// O-19: border-image-width: auto, for an image and for a gradient
await section('O19', async () => {
  const corner = async source => {
    const c = imgs(await cap('<div style="width:120px;height:120px;border:10px solid;border-image:' + source + ' 30 / auto"></div>'))[0]
    return c && [c.w, c.h].map(v => +(v * 4 / 3).toFixed(2)).join('x')
  }
  return { image: await corner('url(q90.png)'), gradient: await corner('linear-gradient(red, blue)') }
})

// H2-04: legacy rgb() and rgba() as Chrome computes them, and an SVG fill with a percentage alpha
await section('H204', async () => {
  const computed = ${JSON.stringify(LEGACY)}.map(c => { const d = document.body.appendChild(document.createElement('div')); d.style.color = c; const v = getComputedStyle(d).color; d.remove(); return v })
  const svg = encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="rgba(255,0,0,50%)"/></svg>')
  return { computed, paths: (await cap('<img src="data:image/svg+xml,' + svg + '">')).filter(c => c.type === 'path').map(c => [...c.fill, c.opacity]) }
})

// B2-16: CSS Color 4's predefined spaces and none components, in sRGB gamut: Chrome's computed value, its own
// conversion of it (a canvas fill) and the background daeepdf paints
await section('B216', async () => {
  const colors = ['color(rec2020 0.5 0.4 0.3)', 'color(a98-rgb 0.5 0.4 0.3)', 'color(prophoto-rgb 0.5 0.4 0.3)', 'color(xyz-d65 0.3 0.25 0.2)',
    'color(xyz-d50 0.3 0.25 0.2)', 'color(xyz 0.3 0.25 0.2)', 'color-mix(in xyz, red, blue)', 'rgb(255 none 0)', 'color(display-p3 0.5 none 0.3)',
    'oklch(0.6 none 30)', 'lab(50 none 20)', 'color(srgb 1 0 0)']
  const out = [], g = new OffscreenCanvas(1, 1).getContext('2d')
  for (const c of colors) {
    const d = document.body.appendChild(document.createElement('div'))
    d.style.backgroundColor = c
    g.clearRect(0, 0, 1, 1)
    g.fillStyle = c
    g.fillRect(0, 0, 1, 1)
    const rect = (await cap('<div style="width:10px;height:10px;background:' + c + '"></div>')).find(k => k.type === 'rect')
    out.push({ c, computed: getComputedStyle(d).backgroundColor, chrome: [...g.getImageData(0, 0, 1, 1).data], fill: rect?.fill ?? null })
    d.remove()
  }
  return out
})

// O2-04: a list box with its first and third options chosen, the third's value apart from its text, and a one-pick one
if (HAS_FONT) await section('O204', async () => {
  const select = (multiple, picks) => '<select ' + (multiple ? 'multiple' : 'size="3"') + ' name="' + (multiple ? 'many' : 'one') + '" style="font:16px T;width:120px;height:80px">' +
    ['A', 'B', 'C'].map((t, i) => '<option' + (i === 2 ? ' value="c"' : '') + (picks.includes(i) ? ' selected' : '') + '>' + t + '</option>').join('') + '</select>'
  return toB64(await D.renderHTMLtoPDF(FONT + select(true, [0, 2]) + select(false, [2]), { size: 'A4' }, { security: null }))
})

// S3-03: accessible names from aria-labelledby and aria-label (a field needs a registered font, as any text does)
if (HAS_FONT) await section('S303', async () => {
  const name = async html => (await cap(FONT + html)).find(c => c.type === 'field').tooltip
  const ids = Array.from({ length: 40 }, (_, i) => 'l' + i)
  return {
    repeated: (await name('<div id="t">' + 'a'.repeat(2000) + '</div><input aria-labelledby="' + 't '.repeat(50) + '">')).length,
    once: await name('<span id="a">A</span><span id="b">B</span><input aria-labelledby="a b a b">'),
    first: await name(ids.map(id => '<span id="' + id + '">' + id + '</span>').join('') + '<input aria-labelledby="' + ids.join(' ') + '">'),
    long: (await name('<input aria-label="' + 'b'.repeat(5000) + '">')).length,
  }
})

// S3-04: 40 background layers, and 60 boxes of 2,000 tiles each past a tile budget cut to 10,000
await section('S304', async () => {
  const dot = 'url(' + ONE_PX + ')'
  const layers = (n, layer) => Array(n).fill(layer).join(',')
  const box = 'width:100px;height:100px;'
  const { result: urls, warns } = await warnings(async () =>
    (await cap(('<div style="' + box + 'background:' + layers(40, dot + ' no-repeat') + '"></div>').repeat(2))).filter(c => c.type === 'image').length)
  const gradients = (await cap('<div style="' + box + 'background-image:' + layers(40, 'linear-gradient(red, blue)') + '"></div>')).filter(c => c.type === 'rect' && c.gradient).length
  const tiled = (await D.fromHTML(('<div style="width:400px;height:500px;background:' + dot + ' 0 0 / 10px 10px"></div>').repeat(60), { size: 'A4' }, {}, {}, false, [],
    budget('tiles', 10000))).commands.filter(c => c.type === 'image')
  return { urls, layerWarns: warns.filter(w => /background/.test(w)).length, gradients, tiled: tiled.length,
    area: tiled.reduce((sum, c) => sum + c.w * c.h, 0), blocks: tiled.filter(c => c.format === 'svg').length }
})

// S3-V02: a mask JPEG whose header says 64 MP
await section('S3V02', async () => {
  const { result, warns } = await warnings(async () =>
    (await cap('<div style="width:4px;height:4px;background:red;mask-image:url(big.jpg);mask-size:1px 1px"></div>')).filter(c => c.type === 'image').length)
  return { big: result, warns }
})

// D3-02: a 2.9px border computes to 2px, floored to whole px: under 3px, a box (its four sides one band, one path), a
// collapsed table and a column rule draw it solid (under zoom the zoomed width counts, as in Chrome's print: X-1)
await section('D302', async () => {
  const box = await cap('<div style="width:100px;height:40px;border:2.9px double #000"></div>')
  const table = await cap('<table style="border-collapse:collapse"><tr><td style="border:2.9px double #000;width:40px;height:20px"></td></tr></table>')
  const rule = await cap('<div style="columns:2;column-rule:2.9px double #000;width:200px;height:40px;column-fill:auto"><div style="height:80px"></div></div>')
  return { box: box.filter(c => c.type === 'path' || c.type === 'line').length, table: table.filter(c => c.type === 'line').length, rule: rule.filter(c => c.type === 'line').length }
})

if (HAS_FONT) await section('C314', async () =>
  (await cap(FONT + '<ol start="11" style="font:40px T"><li>x</li></ol>')).filter(c => c.type === 'text').map(c => c.text))

// C3-16: a 2000 x 2000 JPEG (and an 8 x 8 one) as an element's mask and as the image inside it, which the masked
// element's replay draws
await section('C316', async () => {
  const jpeg = n => { const c = Object.assign(document.createElement('canvas'), { width: n, height: n }); const g = c.getContext('2d'); g.fillStyle = '#c00'; g.fillRect(0, 0, n, n); return c.toDataURL('image/jpeg', 0.5) }
  let decodes = 0
  const cib = window.createImageBitmap
  window.createImageBitmap = function (src, ...rest) { if (src instanceof Blob || src instanceof HTMLImageElement) decodes++; return cib.call(this, src, ...rest) }
  try {
    const both = src => '<div style="width:4px;height:4px;mask-image:url(' + src + ');mask-size:1px 1px"><img src="' + src + '" style="display:block;width:4px;height:4px"></div>'
    const capture = async src => {
      decodes = 0
      const b = new D.RasterBudget(), start = b.left
      await D.fromHTML(both(src), { size: 'A4' }, {}, {}, false, [], b)
      return { charged: start - b.left, decodes }
    }
    return { mid: await capture(jpeg(2000)), tiny: await capture(jpeg(8)) }
  } finally {
    window.createImageBitmap = cib
  }
})

// 40 url() layers: the walk draws the first 32 (S3-04), so the prefetch (O3-03) asks for no more
await section('prefetch', async () => {
  performance.clearResourceTimings()
  await cap('<div style="width:20px;height:20px;background-image:' + Array.from({ length: 40 }, (_, i) => 'url(l' + i + '.png)').join(',') + '"></div>')
  return new Set(performance.getEntriesByType('resource').map(e => e.name).filter(n => /\\/l\\d+\\.png$/.test(n))).size
})

// a field named title keeps its name, as nothing reads form.title
if (HAS_FONT) await section('fieldNames', async () =>
  (await cap(FONT + '<form><input name="title" id="title" value="a"></form>')).filter(c => c.type === 'field').map(c => c.name))

// 30 boxes of 200 tiles each (6,000 of a tile budget cut to 10,000) and a header that grows on page 2, so fromHTML
// throws its first pass away; against a header 60px tall from the start, which lays the content out in one pass
await section('tileRefund', async () => {
  const box = '<div style="width:10px;height:80px;break-inside:avoid;background:url(' + ONE_PX + ') 0 0/2px 2px"></div>'
  const tiles = async header => (await D.fromHTML(box.repeat(30), { size: 'A4' }, {}, { header }, false, [], budget('tiles', 10000)))
    .commands.filter(c => c.type === 'image' && c.w < 2).length
  return [await tiles(page => '<div style="height:' + (page > 1 ? 60 : 10) + 'px">h</div>'), await tiles(() => '<div style="height:60px">h</div>')]
})

// F-01: each case's red area in CSS px² under an identity filter and mask; a page's own canvas, drawn by its script,
// under a filter; and a link under one
await section('F01', async () => {
  const red = async src => {
    const p = await pixels(src)
    let n = 0
    for (let i = 0; i < p.data.length; i += 4) if (p.data[i] > 200 && p.data[i + 1] < 80 && p.data[i + 3] > 200) n++
    return { n, w: p.w }
  }
  const r = { areas: {} }
  for (const [name, c] of Object.entries(${JSON.stringify(F01)})) {
    r.areas[name] = {}
    for (const effect of ['filter:brightness(1);', 'mask-image:linear-gradient(#000,#000);']) {
      const html = c.wrap === false ? c.html.replace(/^<(\\w+)/, '<$1 style="' + effect + '"').replace('style="' + effect + '" style="', 'style="' + effect)
        : '<div style="' + effect + 'width:280px">' + c.html + '</div>'
      let area = 0
      for (const img of (await cap(html)).filter(c => c.type === 'image')) {
        // canvas px per CSS px
        const { n, w } = await red(img.src), k = w / (img.w * 96 / 72)
        area += n / (k * k)
      }
      r.areas[name][effect.startsWith('filter') ? 'filter' : 'mask'] = Math.round(area)
    }
  }
  const root = document.body.appendChild(document.createElement('div'))
  root.innerHTML = '<div style="filter:brightness(1);width:120px"><canvas width="100" height="100"></canvas></div>'
  const g = root.querySelector('canvas').getContext('2d')
  g.fillStyle = 'red'
  g.fillRect(0, 0, 100, 100)
  r.canvas = await Promise.all((await D.fromDOM(root, { size: 'A4' })).commands.filter(c => c.type === 'image').map(async c => (await red(c.src)).n))
  root.remove()
  r.links = (await cap('<div style="filter:brightness(1)"><a href="https://example.com/">link</a></div>')).filter(c => c.type === 'link').length
  return r
})

// F-17: Chrome's print resolves a border-image-width percentage against the border image area, outset included: 40% of
// a 100px box grown by 10px each way is a 48px corner (CSS Backgrounds 3)
await section('F17', async () => {
  const corner = async css => {
    const images = (await cap('<div style="margin:40px;width:80px;height:80px;border:10px solid;' + css + '"></div>')).filter(c => c.type === 'image')
    const x0 = Math.min(...images.map(c => c.x)), y0 = Math.min(...images.map(c => c.y))
    const c = images.find(c => c.x === x0 && c.y === y0)
    return [c.w, c.h].map(n => +(n * 96 / 72).toFixed(2))
  }
  return { outset: await corner('border-image:linear-gradient(red,red) 30 / 40% / 10px'), none: await corner('border-image:linear-gradient(red,red) 30 / 40%') }
})

// F-22: Chrome's print dashes a square outline side by side from its outer corners, as it does a border
await section('F22', async () => (await cap('<div style="margin:40px;width:200px;height:60px;outline:6px dashed rgb(0,0,255)"></div>'))
  .filter(c => c.type === 'line' || c.type === 'rect' && c.stroke).map(c => c.type === 'line' ? [c.lineStyle, c.x1, c.y1, c.x2, c.y2].join() : 'rect'))

// F-24: each column rule's band across and down in pt, left to right, and a groove rule's two shades
if (HAS_FONT) await section('F24', async () => {
  const r = {}
  for (const [name, [html]] of Object.entries(${JSON.stringify(F24)})) {
    r[name] = (await cap(html)).filter(c => c.type === 'line' && c.x1 === c.x2).sort((a, b) => a.x1 - b.x1)
      .map(c => [c.x1 - c.width / 2, c.x1 + c.width / 2, c.y1, c.y2].map(n => Math.round(n * 4) / 4)).map(([a, b, c, d]) => a + '-' + b + ' ' + c + '-' + d).join(' | ')
  }
  r.groove = (await cap(${JSON.stringify(rules('columns:2;column-rule:12px groove rgb(0,0,200)'))})).filter(c => c.type === 'line').sort((a, b) => a.x1 - b.x1).map(c => c.color[2]).join()
  return r
})

return out
`

export default async function ({ test, eq, ok, load }) {
  const why = browserUnavailable()
  if (why) { console.log(`  browser/paint: skipped, ${why}`); return }
  const font = hasTestFont() ? readFileSync(FONT) : null
  const css = await load('src/capture/css/css.ts')
  const run = (script, options) => runSuitePage(test, { script, ...options })
  // what DevTools calls on html return in Chrome, with files served beside it; null after a failing test
  const chrome = async (html, calls, files) => {
    try { return await devtools(html, calls, 60000, files) } catch (e) {
      test('Chrome runs', () => { throw e })
      return null
    }
  }
  const withFont = (body, calls) => chrome(`<!doctype html><html><head><meta charset="utf-8">${FACE}</head><body style="margin:0">${body}</body></html>`, calls, { 'font.ttf': font })
  const chromePrint = async body => { const r = await withFont(body, [['Page.printToPDF', A4]]); return r && Buffer.from(r[0].data, 'base64') }
  const chromeShot = async (body, clip) => {
    const r = await withFont(body, [['Page.captureScreenshot', { format: 'png', clip: { ...clip, scale: 1 } }]])
    return r && Buffer.from(r[0].data, 'base64')
  }
  // Page 1 of Chrome's print of a body (A4, no margins) and of daeepdf's PDF of it, at 96 dpi (a CSS px a pixel), with
  // each [family, bytes, size-adjust] face in both; null without poppler
  const prints = async (body, faces = []) => {
    if (!POPPLER) return null
    const style = faces.map(([family, , adjust = '100%'], i) => `@font-face{font-family:${family};src:url(f${i}.ttf);size-adjust:${adjust}}`).join('')
    const files = Object.fromEntries(faces.map(([, bytes], i) => [`f${i}.ttf`, bytes]))
    const [printed, ours] = await Promise.all([
      chrome(`<!doctype html><html><head><meta charset="utf-8"><style>${style}</style></head><body style="margin:0">${body}</body></html>`, [['Page.printToPDF', A4]], files),
      run(`return toB64(await D.renderHTMLtoPDF(${JSON.stringify(`<style>${style}body{margin:0}</style>${body}`)}, { size: 'A4' }, { security: null }))`, { files }),
    ])
    const page1 = pdf => raster(pdf, ['-r', '96', '-f', '1', '-l', '1'])
    return printed && ours && { chrome: page1(Buffer.from(printed[0].data, 'base64')), ours: page1(Buffer.from(ours, 'base64')) }
  }
  const T = font && [['T', font]]
  // the comparisons below run three at a time, as each waits on pages of its own
  const jobs = [], job = fn => jobs.push(fn)

  // both run beside the comparisons with Chrome below
  const sections = run(SCRIPT, { timeoutMs: 180000, files: {
    'red.png': pngFile(8, 8), 'red3.png': pngFile(3, 3), 'blue.png': pngFile(8, 8, [0, 0, 255, 255]), 'swap.png': pngFile(8, 8),
    'photo%20(1).png': pngFile(8, 8), "it's.png": pngFile(8, 8), 'blue3.png': pngFile(3, 3, [0, 0, 255, 255]), 'plain.css': 'p{margin:0}',
    'red8.png': pngFile(8, 8), 'q90.png': pngFile(90, 90), 'big.jpg': jpeg(8000, 8000, 64),
    ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`l${i}.png`, pngFile(2, 2)])),
    ...font && { 'Brand%20Regular.ttf': font, 'brand(v2).ttf': font, 'secret.ttf': font },
  } })
  // F-01's cases unfiltered, each in a 300px cell of Chrome's screenshot
  const unfiltered = chrome(`<!doctype html><body style="margin:0">${Object.values(F01).map((c, i) =>
    `<div style="position:absolute;left:${i % 4 * 300}px;top:${Math.floor(i / 4) * 300}px;width:280px">${c.html}</div>`).join('')}`,
  [['Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width: 1200, height: 900, scale: 1 } }]])
  const N = 130000
  // a line of 130,000 words, a line-clamped one, a column of 130,000 characters and a cell combining them: more than a
  // call takes arguments. The column runs across pages, a character a page's end cuts drawn on both
  const longLines = font && run(`
    // Chrome measures a Range on one long line in time linear in the line, minutes for a node this long, so the layout
    // frame gives it a monospace geometry: offset i sits at the first character's rect moved i characters along
    new MutationObserver(records => { for (const r of records) for (const n of r.addedNodes) if (n.tagName === 'IFRAME') n.addEventListener('load', () => {
      const P = n.contentWindow.Range.prototype, bounds = P.getBoundingClientRect, rects = P.getClientRects
      const fake = range => {
        const t = range.startContainer
        if (t.nodeType !== 3 || t.length < ${N} || range.endContainer !== t) return null
        const probe = t.ownerDocument.createRange()
        probe.setStart(t, 0)
        probe.setEnd(t, 1)
        const b = t.first ??= bounds.call(probe), a = range.startOffset, e = range.endOffset
        return getComputedStyle(t.parentElement).writingMode.startsWith('vertical')
          ? new DOMRect(b.left, b.top + a * b.height, b.width, (e - a) * b.height)
          : new DOMRect(b.left + a * b.width, b.top, (e - a) * b.width, b.height)
      }
      P.getBoundingClientRect = function () { return fake(this) ?? bounds.call(this) }
      P.getClientRects = function () { const f = fake(this); return f ? [f] : rects.call(this) }
    }) }).observe(document.body, { childList: true, subtree: true })
    const FONT = ${JSON.stringify(FACE)}, out = {}
    for (const [name, style, text] of [
      ['line', 'white-space:nowrap', 'a '.repeat(${N})],
      ['clamp', 'white-space:nowrap;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:1;overflow:hidden', 'a '.repeat(${N})],
      ['column', 'white-space:nowrap;writing-mode:vertical-rl;height:100px', 'a'.repeat(${N})],
      ['combined cell', 'white-space:nowrap;writing-mode:vertical-rl;text-combine-upright:all;height:100px', 'a'.repeat(${N})],
    ]) {
      try {
        const texts = (await D.fromHTML(FONT + '<p style="font:16px T;margin:0;' + style + '">' + text + '</p>', { size: 'A4' })).commands.filter(c => c.type === 'text')
        out[name] = [texts.reduce((n, c) => n + c.text.replace(/[^a]/g, '').length, 0), new Set(texts.map(c => c.page)).size]
      } catch (e) { out[name] = String(e) }
    }
    return out`, { timeoutMs: 120000 })

  if (font) job(async () => {
    // white text with a red decoration, one 80px row of two 40px lines per case, the last one wrapping
    const rows = [
      `<a href="https://example.com/" style="color:#fff;text-decoration-line:underline;${DECO}">Read <span>the</span> docs</a>`,
      `<u style="${DECO}"><span>Alpha</span> <em>Beta</em></u>`,
      `<s style="${DECO}">one <span>two</span> <em>three</em> four</s>`,
      `<u style="${DECO}">Read the docs</u>`,
      `<u style="${DECO}">Read <span>the docs</span> and <span>the</span> guide</u>`,
    ]
    const html = rows.map(row => `<p style="font:32px/40px T;color:#fff;margin:0;padding:0 20px;width:300px;height:80px">${row}</p>`).join('')
    // one underlined text node over three columns of two lines: each column's lines share their heights
    const columns = `<div style="columns:3;column-gap:40px;column-fill:auto;width:520px;height:80px;font:24px/40px T;color:#fff">` +
      `<u style="${DECO}">one two three four five six seven</u></div>`
    const red = html => run(`return (await D.fromHTML(${JSON.stringify(FACE + html)}, { size: 'A4' })).commands
      .filter(c => c.type === 'line' && c.color.join() === '255,0,0').map(c => [c.x1, c.x2, c.y1].map(v => v * 4 / 3))`)
    const [printed, r, printedColumns, rColumns] = await Promise.all([chromePrint(html), red(html), chromePrint(columns), red(columns)])
    const chromeRuns = pdf => byLine(chromeRedRects(pdf).map(([x, y, w, h]) => [x, x + w, y + h / 2]))
    if (r && printed) test('B2-10: a decoration runs unbroken across the inline boxes and spaces in its box, as Chrome prints it', () =>
      eq(JSON.stringify(byLine(r)), JSON.stringify(chromeRuns(printed))))
    if (rColumns && printedColumns) test('B2-10: a line\'s decoration spans its own column, not the lines beside it at its height', () =>
      eq(JSON.stringify(byLine(rColumns)), JSON.stringify(chromeRuns(printedColumns))))
  })

  if (font) job(async () => {
    // one 100px row per list, white text; Chrome's markers from its layout, its painted disc from a screenshot
    const svg = attrs => `url('data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" ${attrs}><rect width="12" height="12" fill="blue"/></svg>`)}')`
    const cases = {
      content: '<style>.c li::marker{content:counter(list-item) \') \'}</style><ol class="c" style="padding-left:60px"><li>Alpha</li><li>Beta</li></ol>',
      contentNoType: '<style>.n li::marker{content:\'N \'}</style><ul class="n" style="padding-left:60px;list-style-type:none"><li>Alpha</li></ul>',
      discFont: '<style>.d li::marker{color:rgb(255,0,0);font-size:40px}</style><ul class="d" style="padding-left:60px"><li>Alpha</li></ul>',
      numberFont: '<style>.f li::marker{font-size:40px}</style><ol class="f" style="padding-left:80px"><li>Alpha</li></ol>',
      image: `<ul style="padding-left:60px;list-style-image:${svg('width="12" height="12"')}"><li>Alpha</li></ul>`,
      imageInside: `<ul style="padding-left:60px;list-style:inside ${svg('width="12" height="12"')}"><li>Alpha</li></ul>`,
      imageNoType: `<ul style="padding-left:60px;list-style:none ${svg('width="12" height="12"')}"><li>Alpha</li></ul>`,
      imageUnsized: `<ul style="padding-left:60px;font-size:40px;list-style-image:${svg('viewBox="0 0 12 12"')}"><li>Alpha</li></ul>`,
      imageMissing: '<ul style="padding-left:60px;list-style-image:url(missing.png)"><li>Alpha</li></ul>',
    }
    const row = (html, i) => `<div style="position:absolute;left:0;top:${i * 100}px;width:400px;height:100px;font:16px T;color:#fff">${html}</div>`
    const shot = await withFont(Object.values(cases).map(row).join(''), [
      ['DOMSnapshot.captureSnapshot', { computedStyles: ['font-size'] }],
      ['Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 400, height: Object.keys(cases).length * 100, scale: 1 } }],
    ])
    // Chrome's marker boxes by row: text, or an image's box, and the font size, in px within the row
    const chromeMarkers = {}
    if (shot) {
      const [{ documents: [doc], strings }] = shot
      doc.layout.nodeIndex.forEach((node, i) => {
        if (strings[doc.nodes.nodeName[node]] !== '::marker') return
        const [x, y, w, h] = doc.layout.bounds[i], name = Object.keys(cases)[Math.floor(y / 100)]
        const text = doc.layout.text[i] >= 0 ? strings[doc.layout.text[i]] : null
        ;(chromeMarkers[name] ??= []).push({ text, x, y: y % 100, w, h, size: strings[doc.layout.styles[i][0]] })
      })
    }
    const r = shot && await run(`
      const bitmap = await createImageBitmap(await (await fetch('shot.png')).blob())
      const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')
      g.drawImage(bitmap, 0, 0)
      const out = { ours: {} }
      const cases = ${JSON.stringify(cases)}
      for (const [i, [name, html]] of Object.entries(cases).entries()) {
        const commands = (await D.fromHTML(${JSON.stringify(FACE)} + '<div style="width:400px;height:100px;font:16px T;color:#fff">' + html + '</div>', { size: 'A4' })).commands
        const px = v => Math.round(v * 4 / 3 * 100) / 100
        out.ours[name] = commands.filter(c => !(c.type === 'text' && /^(Alpha|Beta)$/.test(c.text))).map(c =>
          c.type === 'text' ? { type: 'text', text: c.text, x: px(c.x), end: px(c.x + c.maxWidth), size: px(c.size) }
          : c.type === 'path' ? { type: 'path', x: px(Math.min(...c.ops.flatMap(o => o.args.filter((_, k) => k % 2 === 0)))), y: px(Math.min(...c.ops.flatMap(o => o.args.filter((_, k) => k % 2)))),
              x1: px(Math.max(...c.ops.flatMap(o => o.args.filter((_, k) => k % 2 === 0)))), y1: px(Math.max(...c.ops.flatMap(o => o.args.filter((_, k) => k % 2)))) }
          : { type: c.type, x: px(c.x), y: px(c.y), w: px(c.w), h: px(c.h) })
        if (name === 'discFont') {
          // Chrome's painted disc: the red pixels' bounds in its row
          const { data, width } = g.getImageData(0, i * 100, 400, 100)
          const xs = [], ys = []
          for (let p = 0; p < data.length; p += 4) if (data[p] > 200 && data[p + 1] < 90 && data[p + 2] < 90) { xs.push(p / 4 % width); ys.push(Math.floor(p / 4 / width)) }
          out.disc = [Math.min(...xs), Math.min(...ys), Math.max(...xs) + 1, Math.max(...ys) + 1]
        }
      }
      return out`, { files: { 'shot.png': Buffer.from(shot[1].data, 'base64') } })
    if (r) {
      const near = (a, b, tol, what) => ok(Math.abs(a - b) <= tol, `${what}: daeepdf ${a}, Chrome ${b}`)
      const box = name => chromeMarkers[name].find(m => m.text === null && m.h < 20)
      // Chrome sets a marker's digits tabular, daeepdf proportional, so a marker with digits is held to where it ends
      test('B2-12: ::marker content with counter() prints as Chrome lays it out', () => {
        const chromeText = chromeMarkers.content.filter(m => m.text).reduce((all, m) => { if (m.x < (all.at(-1)?.end ?? -1) + 0.5 && m.y === all.at(-1).y) { all.at(-1).text += m.text; all.at(-1).end = m.x + m.w } else all.push({ text: m.text, x: m.x, y: m.y, end: m.x + m.w }); return all }, [])
        eq(r.ours.content.map(c => c.text).join('|'), chromeText.map(m => m.text).join('|'))
        r.ours.content.forEach((c, i) => near(c.end, chromeText[i].end, 0.5, `marker ${i + 1} end`))
      })
      test('B2-12: ::marker content shows on a list item whose list-style-type is none', () => {
        eq(r.ours.contentNoType.map(c => c.text).join(), chromeMarkers.contentNoType.filter(m => m.text).map(m => m.text).join())
        near(r.ours.contentNoType[0].x, chromeMarkers.contentNoType[0].x, 0.5, 'x')
      })
      test('B2-12: a disc marker takes the ::marker\'s font size', () => {
        const [disc] = r.ours.discFont
        eq(disc.type, 'path')
        // the shape's em-based size and offsets approximate Chrome's ascent-based ones to a px or two
        ;['x', 'y', 'x1', 'y1'].forEach((k, i) => near(disc[k], r.disc[i], 2, k))
      })
      test('B2-12: a number marker is drawn in the ::marker\'s font size', () =>
        eq(r.ours.numberFont.map(c => `${c.text}@${c.size}px`).join(), `1.@${parseFloat(chromeMarkers.numberFont[0].size)}px`))
      for (const name of ['image', 'imageInside', 'imageNoType', 'imageUnsized']) {
        test(`B2-12: a list-style-image marker (${name}) is drawn where Chrome lays it out`, () => {
          const ours = r.ours[name], want = box(name)
          eq(ours.map(c => c.type).join(), 'image')
          for (const k of ['x', 'y', 'w', 'h']) near(ours[0][k], want[k], 0.5, k)
        })
      }
      test('B2-12: a list-style-image that fails to load falls back to the list-style-type', () => eq(r.ours.imageMissing.map(c => c.type).join(), 'path'))
    }
  })

  if (font) job(async () => {
    // capitalize after an inline boundary, a ::first-letter, a line break, a replaced box, a <wbr>, hidden text, an
    // inline block and a combining mark
    const img = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>')
    const paras = ['<span>pro</span>duct line', 'pro<span>duct</span> line', '<span class="fl">world peace</span>', 'a<br>b c', `x<img src="${img}">y z`,
      'un<wbr>believable story', 'pro<span style="display:none">x</span>duct', 'cafe&#769;s bar', "don't stop", '<span style="display:inline-block">pro</span>duct']
    const html = '<style>.fl::first-letter{color:rgb(200,0,0)}p{font:16px T;text-transform:capitalize;margin:0 0 4px}</style>' +
      paras.map(p => p.startsWith('<span class="fl">') ? `<p class="fl">${p.slice(17, -7)}</p>` : `<p>${p}</p>`).join('')
    const [printed, r] = await Promise.all([chromePrint(html),
      run(`return (await D.fromHTML(${JSON.stringify(FACE + html)}, { size: 'A4' })).commands.filter(c => c.type === 'text').map(c => [Math.round(c.y), c.text])`)])
    // daeepdf draws a space between nodes by position, not as text, so lines compare without their spaces
    const bare = lines => lines.map(t => t.replace(/\s+/g, '').normalize('NFC'))
    if (r && printed) test('B2-14: text-transform: capitalize starts a word where Chrome\'s print does', () =>
      eq(JSON.stringify(bare(Object.values(Object.groupBy(r, ([y]) => y)).map(line => line.map(([, t]) => t).join('')))), JSON.stringify(bare(chromePrintText(printed)))))
  })

  job(async () => {
    // a 90px source, blue at the sides and a 30px middle slice whose left half is red, filling the middle of a box
    // whose top and bottom slices and widths are 0, so the fill is drawn unscaled
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="90" height="90"><rect width="30" height="90" fill="blue"/><rect x="60" width="30" height="90" fill="blue"/><rect x="30" width="15" height="90" fill="red"/></svg>'
    const modes = ['repeat', 'round', 'space', 'stretch']
    const box = mode => `<div style="width:180px;height:90px;border-style:solid;border-width:0 30px;border-image:url('data:image/svg+xml,${encodeURIComponent(svg)}') 0 30 fill / 0 30px ${mode}"></div>`
    const html = modes.map((mode, i) => `<div style="position:absolute;left:20px;top:${20 + i * 120}px">${box(mode)}</div>`).join('')
    const shot = await chrome(`<!doctype html><body style="margin:0">${html}</body>`, [['Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 300, height: 500, scale: 1 } }]])
    const r = shot && await run(`
      const bitmap = await createImageBitmap(await (await fetch('shot.png')).blob())
      const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')
      g.drawImage(bitmap, 0, 0)
      const out = {}
      for (const [i, mode] of ${JSON.stringify(modes)}.entries()) {
        // Chrome's red runs across the box's middle row, and daeepdf's: the left half of each middle tile, clipped to
        // the middle
        const { data } = g.getImageData(0, 65 + i * 120, 300, 1), chrome = []
        for (let x = 0; x < 300; x++) {
          const red = data[x * 4] > 200 && data[x * 4 + 1] < 90 && data[x * 4 + 2] < 90
          if (red && chrome.at(-1)?.[1] === x) chrome.at(-1)[1]++
          else if (red) chrome.push([x, x + 1])
        }
        const tiles = (await D.fromHTML('<div style="position:absolute;left:20px;top:20px">' + ${JSON.stringify(box('MODE'))}.replace('MODE', mode) + '</div>', { size: 'A4' })).commands
          .filter(c => c.type === 'image').map(c => [c.x * 4 / 3, c.w * 4 / 3]).filter(([x, w]) => x + w > 50 && x < 230)
        out[mode] = { chrome, ours: tiles.map(([x, w]) => [Math.max(50, x), Math.min(230, x + w / 2)]).filter(([a, b]) => b > a).map(([a, b]) => [Math.round(a), Math.round(b)]) }
      }
      return out`, { files: { 'shot.png': Buffer.from(shot[0].data, 'base64') } })
    if (r) test('B2-19: a border-image fill with no top or bottom slice tiles at its natural size, as Chrome draws it', () =>
      eq(JSON.stringify(modes.map(m => r[m].ours)), JSON.stringify(modes.map(m => r[m].chrome))))
  })

  job(async () => {
    // a 12px 3D column rule between two block-filled columns, and the colors across it from left to right
    const styles = ['inset', 'outset', 'groove', 'ridge']
    const box = style => `<div style="columns:2;column-gap:60px;column-rule:12px ${style} rgb(0,128,255);column-fill:auto;width:300px;height:60px">` +
      '<div style="height:60px"></div><div style="height:60px"></div></div>'
    const html = styles.map((style, i) => `<div style="position:absolute;left:20px;top:${20 + i * 100}px">${box(style)}</div>`).join('')
    const shot = await chrome(`<!doctype html><body style="margin:0">${html}</body>`, [['Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 400, height: 420, scale: 1 } }]])
    const r = shot && await run(`
      const bitmap = await createImageBitmap(await (await fetch('shot.png')).blob())
      const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')
      g.drawImage(bitmap, 0, 0)
      const out = {}
      for (const [i, style] of ${JSON.stringify(styles)}.entries()) {
        // the rule spans x 164 to 176: Chrome's pixel at the middle of each half, and daeepdf's band there
        const at = x => [...g.getImageData(x, 50 + i * 100, 1, 1).data.slice(0, 3)].join()
        const lines = (await D.fromHTML('<div style="position:absolute;left:20px;top:20px">' + ${JSON.stringify(box('STYLE'))}.replace('STYLE', style) + '</div>', { size: 'A4' })).commands
          .filter(c => c.type === 'line').map(c => ({ from: (c.x1 - c.width / 2) * 4 / 3, to: (c.x1 + c.width / 2) * 4 / 3, color: c.color.join() }))
        const band = x => lines.find(l => x >= l.from && x < l.to)?.color
        out[style] = { chrome: [at(167), at(173)], ours: [band(167), band(173)] }
      }
      return out`, { files: { 'shot.png': Buffer.from(shot[0].data, 'base64') } })
    if (r) test('D2-06: inset and outset column rules shade as collapsed borders do, as Chrome draws them', () =>
      eq(JSON.stringify(styles.map(s => r[s].ours)), JSON.stringify(styles.map(s => r[s].chrome))))
  })

  if (font && existsSync(HEBREW)) job(async () => {
    // T has « but no Hebrew, H Hebrew but no «: an RTL paragraph's first letter «ש needs both
    const html = '<style>@font-face{font-family:T;src:url(font.ttf)}@font-face{font-family:H;src:url(he.ttf)}p{font:24px T, H;width:400px;margin:0}</style>'
    const para = '<p dir="rtl">«שלום עולם»</p>'
    const r = await run(`
      const html = ${JSON.stringify(html)}, para = ${JSON.stringify(para)}
      const runs = async extra => (await D.fromHTML(html + extra + para, { size: 'A4' })).commands.filter(c => c.type === 'text')
        .map(c => ({ text: c.text, font: c.font.split('/').pop(), from: Math.round(c.x * 4 / 3 * 10) / 10, to: Math.round((c.x + c.maxWidth) * 4 / 3 * 10) / 10 }))
      // Chrome's own layout of the paragraph: where it puts « and ש
      for (const [family, url] of [['T', 'font.ttf'], ['H', 'he.ttf']]) document.fonts.add(await new FontFace(family, await (await fetch(url)).arrayBuffer()).load())
      const host = document.body.appendChild(document.createElement('div'))
      host.innerHTML = html + para
      const p = host.querySelector('p'), range = document.createRange(), left = p.getBoundingClientRect().left
      const at = i => { range.setStart(p.firstChild, i); range.setEnd(p.firstChild, i + 1); const b = range.getBoundingClientRect(); return [b.left - left, b.right - left].map(v => Math.round(v * 10) / 10) }
      return { plain: await runs(''), first: await runs('<style>p::first-letter{color:rgb(200,0,0)}</style>'), chrome: [at(0), at(1)] }`,
    { files: { 'he.ttf': readFileSync(HEBREW) } })
    if (r) {
      test('D2-07: an RTL first letter falls back font by font, as the same text does without ::first-letter', () => {
        eq(r.first.slice(0, 2).map(c => `${c.text}:${c.font}`).join(), '«:T,ש:H')
        eq(r.plain.slice(0, 2).map(c => `${c.text}:${c.font}`).join(), '«:T,שלום:H')
      })
      test('D2-07: each run of an RTL first letter is drawn where Chrome lays it out', () =>
        r.first.slice(0, 2).forEach((c, i) => ok(Math.abs(c.from - r.chrome[i][0]) <= 0.5 && Math.abs(c.to - r.chrome[i][1]) <= 0.5,
          `${c.text}: daeepdf ${c.from}-${c.to}, Chrome ${r.chrome[i].join('-')}`)))
    }
  })

  if (font) job(async () => {
    // % and calc() in letter-spacing, word-spacing, text-decoration-thickness, text-underline-offset, column-gap and
    // border-image-width, each against Chrome: its own layout, its print and its paint
    const P = 'margin:0;color:#fff'
    const spacing = ['normal', '10%', 'calc(10% + 1px)', '4px']
    const words = ['20px', '50%', 'calc(25% + 10px)']
    const deco = 'text-decoration-color:rgb(255,0,0);text-decoration-skip-ink:none'
    const decos = [
      `<p style="font:40px T;${P}"><u style="${deco};text-decoration-thickness:25%">Hello</u></p>`,
      `<p style="font:40px T;${P}"><u style="${deco};text-decoration-thickness:calc(10% + 1px)">Hello</u></p>`,
      `<p style="font:40px T;${P}"><u style="${deco};text-decoration-thickness:10px">Hello</u></p>`,
      `<p style="font:20px T;${P}"><u style="${deco};text-underline-offset:calc(10% + 2px)">Hello</u></p>`,
      `<p style="font:20px T;${P}"><u style="${deco};text-underline-offset:20%">Hello</u></p>`,
      `<p style="font:20px T;${P}"><u style="${deco};text-underline-offset:4px">Hello</u></p>`,
    ]
    const gaps = ['20%', 'calc(10% + 30px)', '60px']
    const cols = gap => `<div style="columns:3;column-gap:${gap};column-rule:2px solid rgb(255,0,0);column-fill:auto;width:300px;height:40px">` +
      '<div style="height:40px"></div>'.repeat(3) + '</div>'
    const rows = [...decos, ...gaps.map(cols)].map(html => `<div style="height:80px">${html}</div>`).join('')
    // a 90px source whose top-left 30px slice is red, its corner as wide and tall as border-image-width makes it
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="90" height="90"><rect width="90" height="90" fill="blue"/><rect width="30" height="30" fill="red"/></svg>'
    const ring = `box-sizing:border-box;width:300px;height:150px;border:10px solid;border-image:url('data:image/svg+xml,${encodeURIComponent(svg)}') 30 / calc(10% + 5px)`
    const [printed, shot] = await Promise.all([chromePrint(rows),
      chrome(`<!doctype html><body style="margin:0"><div style="${ring}"></div></body>`, [['Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 400, height: 200, scale: 1 } }]])])
    const r = shot && await run(`
      const FONT = ${JSON.stringify(FACE)}, P = ${JSON.stringify(P)}
      const cap = async html => (await D.fromHTML(FONT + html, { size: 'A4' })).commands
      document.fonts.add(await new FontFace('T', await (await fetch('font.ttf')).arrayBuffer()).load())
      const host = document.body.appendChild(document.createElement('div'))
      const out = { spacing: {}, words: {} }
      for (const v of ${JSON.stringify(spacing)}) {
        host.innerHTML = '<span style="font:40px T;' + P + ';letter-spacing:' + v + '">Hello</span>'
        const ls = (await cap('<p style="font:40px T;' + P + ';letter-spacing:' + v + '">Hello</p>')).find(c => c.type === 'text').letterSpacing ?? 0
        out.spacing[v] = { chrome: host.firstChild.getBoundingClientRect().width, ours: ls * 4 / 3 }
      }
      for (const v of ${JSON.stringify(words)}) {
        host.innerHTML = '<p style="font:40px T;' + P + ';word-spacing:' + v + '">one two three</p>'
        const p = host.firstChild, range = document.createRange(), left = p.getBoundingClientRect().left
        const chrome = [0, 4, 8].map(i => { range.setStart(p.firstChild, i); range.setEnd(p.firstChild, i + 1); return Math.round((range.getBoundingClientRect().left - left) * 10) / 10 })
        const ours = (await cap('<p style="font:40px T;' + P + ';word-spacing:' + v + '">one two three</p>')).filter(c => c.type === 'text').map(c => Math.round(c.x * 4 / 3 * 10) / 10)
        out.words[v] = { chrome, ours }
      }
      out.lines = (await cap(${JSON.stringify(rows)})).filter(c => c.type === 'line' && c.color.join() === '255,0,0')
        .map(c => c.x1 === c.x2 ? { x: c.x1 * 4 / 3, y: c.y1 * 4 / 3 } : { y0: (c.y1 - c.width / 2) * 4 / 3, y1: (c.y1 + c.width / 2) * 4 / 3 })
      const corner = (await cap('<div style="' + ${JSON.stringify(ring)} + '"></div>')).filter(c => c.type === 'image').reduce((a, c) => c.x + c.y < a.x + a.y ? c : a)
      out.corner = [corner.w * 4 / 3, corner.h * 4 / 3].map(Math.round)
      const bitmap = await createImageBitmap(await (await fetch('shot.png')).blob())
      const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')
      g.drawImage(bitmap, 0, 0)
      const { data, width } = g.getImageData(0, 0, bitmap.width, bitmap.height), xs = [], ys = []
      for (let p = 0; p < data.length; p += 4) if (data[p] > 200 && data[p + 1] < 90 && data[p + 2] < 90) { xs.push(p / 4 % width); ys.push(Math.floor(p / 4 / width)) }
      out.chromeCorner = [Math.max(...xs) - Math.min(...xs) + 1, Math.max(...ys) - Math.min(...ys) + 1]
      return out`, { files: { 'shot.png': Buffer.from(shot[0].data, 'base64') } })
    if (r && printed) {
      const chromeLines = chromeRedRects(printed)
      const near = (a, b, what) => ok(Math.abs(a - b) <= 0.5, `${what}: daeepdf ${a}, Chrome ${b}`)
      test('H2-V01: a % or calc() letter-spacing is the font-size share Chrome spaces letters by', () => {
        for (const v of spacing) near(r.spacing[v].ours * 5, r.spacing[v].chrome - r.spacing.normal.chrome, v)
      })
      test('H2-V01: a % or calc() word-spacing places each word where Chrome does', () => {
        for (const v of words) eq(JSON.stringify(r.words[v].ours), JSON.stringify(r.words[v].chrome), v)
      })
      test('H2-V01, H2-05: a % or calc() decoration thickness and underline offset draw the underline where Chrome prints it', () => {
        const ours = r.lines.filter(l => l.y0 !== undefined), theirs = chromeLines.filter(([, , w, h]) => w > h)
        eq(ours.length, decos.length)
        ours.forEach((l, i) => { near(l.y0, theirs[i][1], `row ${i} top`); near(l.y1, theirs[i][1] + theirs[i][3], `row ${i} bottom`) })
      })
      test('H2-V01, B2-17: column rules sit in a % or calc() column-gap where Chrome prints them', () => {
        const ours = r.lines.filter(l => l.x !== undefined), theirs = chromeLines.filter(([, , w, h]) => h > w).map(([x, , w]) => x + w / 2)
        eq(ours.length, theirs.length)
        ours.forEach((l, i) => near(l.x, theirs[i], `rule ${i}`))
      })
      test('H2-05: a calc() border-image-width sizes the corners as Chrome paints them', () => eq(r.corner.join(), r.chromeCorner.join()))
    }
  })

  if (font) job(async () => {
    // a translucent -webkit-text-stroke on transparent text and over a blue fill, an opaque one as a control: the
    // alphas daeepdf's commands and PDF carry, and the stroke's color over white in Chrome's paint and daeepdf's raster
    const P = 'font:80px T;margin:0;line-height:100px'
    const cases = {
      strokeOnly: `${P};-webkit-text-fill-color:transparent;-webkit-text-stroke:12px rgba(255,0,0,0.3)`,
      overFill: `${P};color:rgb(0,0,255);-webkit-text-stroke:12px rgba(255,0,0,0.3)`,
      opaque: `${P};-webkit-text-fill-color:transparent;-webkit-text-stroke:12px rgb(255,0,0)`,
    }
    const rows = Object.values(cases).map((style, i) => `<p style="position:absolute;left:20px;top:${i * 100}px;${style}">I</p>`).join('')
    const shot = await chromeShot(rows, { x: 0, y: 0, width: 200, height: 300 })
    const r = shot && await run(`
      const cases = ${JSON.stringify(cases)}, FONT = ${JSON.stringify(FACE)}
      // the stroke's color over white: the most common reddish color across a row of a PNG
      const strokeColor = async (src, row) => {
        const bmp = await createImageBitmap(new Blob([src], { type: 'image/png' }))
        const g = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d')
        g.fillStyle = '#fff'
        g.fillRect(0, 0, bmp.width, bmp.height)
        g.drawImage(bmp, 0, 0)
        const { data } = g.getImageData(0, row(bmp.height), bmp.width, 1), seen = new Map()
        for (let i = 0; i < data.length; i += 4) if (data[i] > 200 && data[i + 1] < 230) {
          const key = \`\${data[i]},\${data[i + 1]},\${data[i + 2]}\`
          seen.set(key, (seen.get(key) ?? 0) + 1)
        }
        return [...seen].reduce((a, b) => b[1] > a[1] ? b : a, ['none', 0])[0]
      }
      const chrome = new Uint8Array(await (await fetch('shot.png')).arrayBuffer())
      const out = {}
      for (const [i, [name, style]] of Object.entries(cases).entries()) {
        const html = FONT + '<p style="' + style + '">I</p>'
        const text = (await D.fromHTML(html, { size: 'A4' })).commands.find(c => c.type === 'text')
        const img = (await D.fromHTML(FONT + '<div style="filter:brightness(1)"><p style="' + style + '">I</p></div>', { size: 'A4' })).commands.find(c => c.type === 'image')
        out[name] = {
          opacity: text.opacity ?? 1, strokeOpacity: text.strokeOpacity,
          chrome: await strokeColor(chrome, () => i * 100 + 50), raster: await strokeColor(img.src, h => Math.round(h / 2)),
          pdf: toB64(await D.renderHTMLtoPDF(html, { size: 'A4' }, { security: null })),
        }
      }
      return out`, { files: { 'shot.png': shot } })
    if (r) {
      const alpha = (css.parseColorAlpha('rgba(255, 0, 0, 0.3)')[3] / 255).toFixed(3)
      // the ExtGStates the page's content uses, as [ca, CA]
      const states = name => {
        const page = readPdf(Buffer.from(r[name].pdf, 'base64')).getPage(1), d = page.doc
        const gs = d.resolve(d.resolve(page.dict.get('Resources')).get('ExtGState')) ?? new Map()
        return [...gs.entries()].filter(([key]) => page.content().includes(`/${key} gs`)).map(([, v]) => d.resolve(v))
          .map(v => [d.resolve(v.get('ca')), d.resolve(v.get('CA'))].map(n => Math.round(n * 1000) / 1000))
      }
      test('H2-V02: a translucent text stroke carries its own alpha, apart from the fill\'s', () => {
        eq(r.strokeOnly.opacity.toFixed(3), alpha)
        eq(`${r.overFill.opacity} ${r.overFill.strokeOpacity?.toFixed(3)}`, `1 ${alpha}`)
        eq(`${r.opaque.opacity} ${r.opaque.strokeOpacity}`, '1 undefined')
      })
      test('H2-V02: the PDF fills the text at the fill\'s alpha and strokes it at the stroke\'s', () =>
        eq(JSON.stringify(states('overFill').filter(([ca, CA]) => ca !== CA)), JSON.stringify([[1, +alpha]])))
      test('H2-V02: the raster replay strokes translucent text as Chrome paints it', () => {
        for (const name of Object.keys(cases)) {
          const [ours, theirs] = [r[name].raster, r[name].chrome].map(c => c.split(',').map(Number))
          ok(ours.length === 3 && ours.every((v, i) => Math.abs(v - theirs[i]) <= 3), `${name}: daeepdf ${r[name].raster}, Chrome ${r[name].chrome}`)
        }
      })
    }
  })

  job(async () => {
    // path data that doesn't open with a moveto, inline and as an image, beside a blue control path
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">' +
      '<path d="L 10 10 L 90 90" stroke="rgb(255,0,0)" stroke-width="6" fill="none"/>' +
      '<path d="M 10 90 L 90 10" stroke="rgb(0,0,255)" stroke-width="6" fill="none"/></svg>'
    const html = `<div style="display:flex">${svg}<img src="data:image/svg+xml,${encodeURIComponent(svg)}"></div>`
    const shot = await chrome(`<!doctype html><body style="margin:0">${html}</body>`, [['Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 200, height: 100, scale: 1 } }]])
    const r = shot && await run(`
      const pdf = await D.renderHTMLtoPDF(${JSON.stringify(html)}, { size: 'A4' }, { security: null })
      const bitmap = await createImageBitmap(await (await fetch('shot.png')).blob())
      const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')
      g.drawImage(bitmap, 0, 0)
      const { data } = g.getImageData(0, 0, bitmap.width, bitmap.height)
      let red = 0, blue = 0
      for (let p = 0; p < data.length; p += 4) { if (data[p] > 200 && data[p + 2] < 90) red++; if (data[p + 2] > 200 && data[p] < 90) blue++ }
      return { pdf: toB64(pdf), red, blue }`, { files: { 'shot.png': Buffer.from(shot[0].data, 'base64') } })
    if (r) {
      const content = readPdf(Buffer.from(r.pdf, 'base64')).getPage(1).content()
      // line and curve operators with no current point, which a strict reader stops at
      let open = false, orphans = 0
      for (const tok of content.split(/\s+/)) {
        if (tok === 'm' || tok === 're') open = true
        else if (/^[lcvyh]$/.test(tok) && !open) orphans++
        else if (/^([SsfFn]|f\*|[Bb]\*?)$/.test(tok)) open = false
      }
      test('B2-20: path data without a leading moveto draws nothing, as in Chrome, and writes no operator without a current point', () => {
        ok(r.red === 0 && r.blue > 0, `Chrome: ${r.red} red, ${r.blue} blue pixels`)
        eq(`${orphans} ${content.includes('1 0 0 RG')} ${content.includes('0 0 1 RG')}`, '0 false true')
      })
    }
  })

  if (font) job(async () => {
    // a letter-spaced first letter of punctuation and a letter, red over white body text: the ink it spans in Chrome's
    // paint and in daeepdf's raster replay
    const para = '<style>p{font:24px T;margin:0;color:#fff}p::first-letter{font-size:48px;letter-spacing:12px;color:rgb(255,0,0)}</style><p>«Hello</p>'
    const shot = await chromeShot(para, { x: 0, y: 0, width: 300, height: 100 })
    const r = shot && await run(`
      const span = async (src, perPx) => {
        const bmp = await createImageBitmap(new Blob([src], { type: 'image/png' }))
        const g = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d')
        g.fillStyle = '#fff'
        g.fillRect(0, 0, bmp.width, bmp.height)
        g.drawImage(bmp, 0, 0)
        const { data } = g.getImageData(0, 0, bmp.width, bmp.height)
        let lo = Infinity, hi = -Infinity
        for (let p = 0; p < data.length; p += 4) if (data[p] > 150 && data[p + 1] < 150) { const x = p / 4 % bmp.width; lo = Math.min(lo, x); hi = Math.max(hi, x) }
        return (hi - lo + 1) / perPx(bmp.width)
      }
      const img = (await D.fromHTML(${JSON.stringify(FACE)} + '<div style="filter:brightness(1)">' + ${JSON.stringify(para)} + '</div>', { size: 'A4' })).commands.find(c => c.type === 'image')
      return { chrome: await span(new Uint8Array(await (await fetch('shot.png')).arrayBuffer()), () => 1), ours: await span(img.src, w => w / (img.w * 4 / 3)) }`,
    { files: { 'shot.png': shot } })
    if (r) test('O2-06: a letter-spaced first letter of two characters spans the ink Chrome paints it with', () =>
      ok(Math.abs(r.ours - r.chrome) <= 2, `daeepdf ${r.ours.toFixed(1)}px, Chrome ${r.chrome}px`))
  })

  job(async () => {
    // 12px double borders, square, rounded and translucent, each box's top-left corner and the middle of its top side
    const boxes = ['', 'border-radius:30px;', 'border-color:rgba(0,0,0,.5);']
    const p = await prints(boxes.map((extra, i) => `<div style="position:absolute;left:40px;top:${40 + i * 160}px;width:200px;height:100px;border:12px double #000;${extra}"></div>`).join(''))
    if (p) test('D3-02: a double border keeps two frames, round at the corners and painted once, as Chrome prints it', () =>
      eq(differing(p.chrome, p.ours, boxes.flatMap((_, i) => [[40, 40 + i * 160, 26, 26], [130, 40 + i * 160, 20, 12]])).join(), '0,0,0,0,0,0'))
  })

  job(async () => {
    // 12px outlines, double, groove, inset and a rounded double, their outer box 48px in: the middle of the top band
    // and the corner
    const styles = ['double', 'groove', 'inset', 'double;border-radius:20px']
    const p = await prints(styles.map((style, i) => `<div style="position:absolute;left:60px;top:${60 + i * 140}px;width:200px;height:60px;outline:12px ${style} rgb(0,128,255)"></div>`).join(''))
    if (p) test('D3-V03: an outline is painted by the border\'s side painter, double and 3D styles included, as Chrome prints it', () =>
      eq(differing(p.chrome, p.ours, styles.flatMap((_, i) => [[140, 48 + i * 140, 20, 12], [48, 48 + i * 140, 26, 26], [48, 96 + i * 140, 12, 36]])).join(), Array(12).fill(0).join()))
  })

  job(async () => {
    // a 200 x 40 red box clipped to a pill, to round corners larger than it is tall, and the pill under a filter
    const clips = ['inset(0 round 9999px)', 'inset(0 round 24px)', 'inset(0 round 9999px);filter:blur(0px)']
    const p = await prints(clips.map((c, i) => `<div style="position:absolute;left:40px;top:${40 + i * 80}px;width:200px;height:40px;background:#f00;clip-path:${c}"></div>`).join(''))
    if (p) test('D3-04: a rounded inset() clip is the pill Chrome prints, filtered too', () =>
      eq(differing(p.chrome, p.ours, clips.map((_, i) => [35, 35 + i * 80, 210, 50])).join(), '0,0,0'))
  })

  if (font) job(async () => {
    // one 250 x 200 slot a case: text-shadow on a first letter (inherited and its own), down a column and on a marker;
    // small caps on a first letter; letter-spacing down a column; decorations on a first letter and a column
    const P = 'font-family:T;font-size:18px;line-height:30px;margin:0;'
    const V = `${P}writing-mode:vertical-rl;text-orientation:upright;height:190px;margin-left:30px;`
    const cases = {
      inherited: `<style>.a{text-shadow:4px 4px 0 red}.a::first-letter{font-size:3em}</style><p class="a" style="${P}">Hello world</p>`,
      own: `<style>.b::first-letter{font-size:3em;text-shadow:4px 4px 0 red}</style><p class="b" style="${P}">Hello world</p>`,
      vertical: `<div style="${V}text-shadow:4px 4px 0 red">Hello</div>`,
      // an alphabetic counter: Chrome's tabular-nums digits are wider than the engine's in this font (O3-25)
      marker: `<ol style="${P}padding-left:60px;list-style-type:upper-alpha"><li style="text-shadow:4px 4px 0 red">Item</li></ol>`,
      smallCaps: `<style>.c{font-variant:small-caps}.c::first-letter{color:blue}</style><p class="c" style="${P}">hello world</p>`,
      unspaced: `<div style="${V}">ABCDE</div>`,
      spaced: `<div style="${V}letter-spacing:12px">ABCDE</div>`,
      underline: `<style>.d::first-letter{color:blue}</style><p class="d" style="${P}text-decoration:underline red">Hello world</p>`,
      ownUnderline: `<style>.e::first-letter{font-size:3em;text-decoration:underline blue}</style><p class="e" style="${P}">Hello world</p>`,
      underlined: `<div style="${V}text-decoration:underline red">Hello</div>`,
      overlined: `<div style="${V}text-decoration:overline red">Hello</div>`,
      struck: `<div style="${V}text-decoration:line-through red">Hello</div>`,
    }
    const slot = i => [10 + i % 3 * 260, 10 + Math.floor(i / 3) * 210, 250, 200]
    const p = await prints(place(cases, slot), T)
    if (p) {
      const blue = ([r, g, b]) => b > 180 && r < 110 && g < 110
      const box = (img, is, name) => inkBox(img, is, slot(Object.keys(cases).indexOf(name)))
      // two boxes within a px or two of each other
      const near = (a, b, what, tol = 2) => ok(close(a, b, tol), `${what}: daeepdf ${JSON.stringify(a)}, Chrome ${JSON.stringify(b)}`)
      const offset = (img, name) => { const r = box(img, isRed, name), d = box(img, dark, name); return r && d && r.map((v, i) => v - d[i]) }
      test('D3-06: a first letter casts its text-shadow, inherited or its own, as Chrome prints it', () => {
        near(box(p.ours, isRed, 'inherited'), box(p.chrome, isRed, 'inherited'), 'inherited shadow')
        near(box(p.ours, isRed, 'own'), box(p.chrome, isRed, 'own'), 'own shadow')
      })
      test('D3-06: a vertical column casts its text-shadow where Chrome does from its glyphs', () =>
        near(offset(p.ours, 'vertical'), offset(p.chrome, 'vertical'), 'shadow less text', 1))
      test('D3-06: a list marker casts its item\'s text-shadow, as Chrome prints it', () => near(box(p.ours, isRed, 'marker'), box(p.chrome, isRed, 'marker'), 'marker and item shadows'))
      test('D3-06: a first letter in small caps is a small capital, as Chrome prints it', () => {
        const height = img => { const b = box(img, blue, 'smallCaps'); return b && b[3] - b[1] }
        ok(Math.abs(height(p.ours) - height(p.chrome)) <= 1, `first letter ${height(p.ours)} px tall, Chrome ${height(p.chrome)}`)
      })
      test('D3-06: letter-spacing spaces a vertical column as Chrome does', () => {
        const grows = img => { const a = box(img, dark, 'unspaced'), b = box(img, dark, 'spaced'); return a && b && (b[3] - b[1]) - (a[3] - a[1]) }
        ok(Math.abs(grows(p.ours) - grows(p.chrome)) <= 2, `12px letter-spacing grows the column by ${grows(p.ours)} px, Chrome ${grows(p.chrome)}`)
      })
      test('O3-21: an inline first letter carries the block\'s decoration and its own, as Chrome prints them', () => {
        near(box(p.ours, isRed, 'underline'), box(p.chrome, isRed, 'underline'), 'block underline', 1)
        near(box(p.ours, blue, 'ownUnderline'), box(p.chrome, blue, 'ownUnderline'), 'own underline', 1)
      })
      test('D3-06: a vertical column draws its underline, overline and line-through where Chrome does', () => {
        for (const name of ['underlined', 'overlined', 'struck']) near(box(p.ours, isRed, name), box(p.chrome, isRed, name), name, 1)
      })
    }
  })

  if (font) job(async () => {
    // one <image> grammar wherever CSS takes an image: list markers, masks over a red box and border images, as
    // image-set() and gradients
    const red = pngUrl(10, 10), red2x = pngUrl(20, 20), black = pngUrl(10, 10, [0, 0, 0, 255])
    const P = 'font-family:T;font-size:16px;line-height:24px;margin:0;'
    const list = image => `<ul style="${P}padding-left:60px;list-style-image:${image}"><li>Alpha</li></ul>`
    const masked = mask => `<div style="width:120px;height:80px;margin:10px;background:red;${mask}"></div>`
    const cases = {
      markerSet: list(`image-set(url(${red}) 1x)`),
      markerSet2x: list(`image-set(url(${red2x}) 2x)`),
      markerLinear: list('linear-gradient(red,red)'),
      markerConic: list('conic-gradient(red,red)'),
      maskSet: masked(`mask-image:image-set(url(${black}) 1x);mask-size:30px 30px`),
      border: `<div style="width:100px;height:60px;margin:10px;border:15px solid;border-image:image-set(url(${red2x}) 2x) 5 fill / 15px repeat"></div>`,
    }
    const slot = i => [10 + i % 3 * 260, 10 + Math.floor(i / 3) * 160, 250, 150]
    // masks of two layers, a band over a column, under each mask-composite, against Chrome's print, which composites
    // inside each layer's tiles only
    const cross = 'mask-image:linear-gradient(#000,#000),linear-gradient(#000,#000);mask-size:100% 30%,30% 100%;mask-repeat:no-repeat;mask-position:top,right'
    const layered = {
      add: masked(cross),
      subtract: masked(`${cross};mask-composite:subtract`),
      intersect: masked(`${cross};mask-composite:intersect`),
      exclude: masked(`${cross};mask-composite:exclude`),
      // a none layer composites nothing, above or below, and only none is no mask
      none: masked(`mask-image:none,url(${black});mask-size:30px 30px`),
      noneAbove: masked(`mask-image:none,url(${black});mask-composite:intersect`),
      noneBelow: masked(`mask-image:url(${black}),none;mask-composite:intersect`),
      allNone: masked('mask-image:none,none'),
    }
    const [p, q] = await Promise.all([prints(place(cases, slot), T), prints(place(layered, slot))])
    if (p) {
      const at = name => slot(Object.keys(cases).indexOf(name))
      const markerBox = (img, name) => { const [x, y] = at(name); return inkBox(img, isRed, [x, y, 60, 60]) }
      for (const name of ['markerSet', 'markerSet2x', 'markerLinear', 'markerConic']) {
        test(`D3-V02: a list-style-image marker (${name}) is drawn as Chrome prints it`, () => {
          const ours = markerBox(p.ours, name), chrome = markerBox(p.chrome, name)
          ok(close(ours, chrome, 1), `daeepdf ${JSON.stringify(ours)}, Chrome ${JSON.stringify(chrome)}`)
        })
      }
      test('O3-14: an image-set() mask-image or border-image-source draws as Chrome prints it', () =>
        eq(differing(p.ours, p.chrome, ['maskSet', 'border'].map(at), 2, 1).join(), '0,0'))
    }
    if (q) {
      test('O3-15: a mask of several layers composites them by mask-composite as Chrome paints it', () =>
        eq(differing(q.ours, q.chrome, Object.keys(layered).map((_, i) => slot(i)), 2, 1).join(), '0,0,0,0,0,0,0,0'))
    }
  })

  job(async () => {
    // repeating radial gradients whose ending shape is smaller than the box, and one (a guard) that reaches its corner
    const cases = {
      circle: 'repeating-radial-gradient(circle 20px, red 0 10px, white 10px 20px)',
      closestSide: 'repeating-radial-gradient(closest-side, red 0 10%, white 10% 20%)',
      offCenter: 'repeating-radial-gradient(circle closest-side at 20% 30%, red 0 5px, white 5px 10px)',
      ellipse: 'repeating-radial-gradient(ellipse 30px 15px at 70% 40%, red 0 4px, white 4px 8px)',
      farthestCorner: 'repeating-radial-gradient(red 0 10px, white 10px 20px)',
    }
    const slot = i => [10 + i % 3 * 230, 10 + Math.floor(i / 3) * 130, 200, 100]
    const p = await prints(Object.values(cases).map((bg, i) => `<div style="position:absolute;left:${slot(i)[0]}px;top:${slot(i)[1]}px;width:200px;height:100px;background:${bg}"></div>`).join(''))
    if (p) {
      const red = (img, [x0, y0, w, h]) => { let n = 0; for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) if (isRed(img.at(x, y))) n++; return n }
      for (const [i, name] of Object.keys(cases).entries()) {
        test(`O3-13${name === 'farthestCorner' ? ' guard' : ''}: a repeating radial gradient (${name}) repeats to the box's corners as Chrome prints it`, () => {
          const ours = red(p.ours, slot(i)), chrome = red(p.chrome, slot(i))
          ok(Math.abs(ours - chrome) <= chrome * 0.05, `red px: daeepdf ${ours}, Chrome ${chrome}`)
        })
      }
    }
  })

  // list markers in slots of a two-column grid, each before a red H; a marker's ink [left, top, right, bottom] from the
  // H's left edge and baseline
  const H = '<li><span style="color:red">H</span></li>'
  const marker = (img, win) => {
    const red = inkBox(img, isRed, win), ink = inkBox(img, dark, win)
    return red && ink && [ink[0] - red[0], ink[1] - red[3], ink[2] - red[0], ink[3] - red[3]]
  }
  // the named cases' markers, daeepdf's against Chrome's within px
  const markersNear = (p, cases, slot, names, px) => {
    const off = names.map(name => { const win = slot(Object.keys(cases).indexOf(name)); return [name, marker(p.ours, win), marker(p.chrome, win)] })
      .filter(([, a, b]) => !close(a, b, px))
    ok(!off.length, off.map(([n, a, b]) => `${n}: daeepdf ${JSON.stringify(a)}, Chrome ${JSON.stringify(b)}`).join('; '))
  }

  if (font) job(async () => {
    // bullets at 120px, sized and placed from the font's ascent; a counter's suffix space (alphabetic, as tabular-nums
    // leaves letters be)
    const P = 'font-family:T;line-height:1.2;margin:0;'
    const shapes = {
      'shape disc': `<ul style="${P}font-size:120px;padding-left:150px">${H}</ul>`,
      'shape circle': `<ul style="${P}font-size:120px;padding-left:150px;list-style-type:circle">${H}</ul>`,
      'shape square': `<ul style="${P}font-size:120px;padding-left:150px;list-style-type:square">${H}</ul>`,
      'shape rtl': `<ul dir="rtl" style="${P}font-size:120px;padding:0 150px 0 0;width:80px">${H}</ul>`,
    }
    const suffixes = {
      'suffix outside': `<ol style="${P}font-size:40px;padding-left:150px;list-style-type:upper-alpha">${H}</ol>`,
      'suffix inside': `<ol style="${P}font-size:40px;padding-left:20px;list-style:upper-alpha inside">${H}</ol>`,
      'suffix rtl': `<ol dir="rtl" style="${P}font-size:40px;padding:0 150px 0 0;width:80px;list-style-type:upper-alpha">${H}</ol>`,
    }
    const cases = { ...shapes, ...suffixes }
    const slot = i => [10 + i % 2 * 390, 10 + Math.floor(i / 2) * 170, 380, 160]
    const p = await prints(place(cases, slot), T)
    if (p) {
      test('O3-25: a disc, circle or square marker takes its size and place from the font\'s ascent, as Chrome prints it', () =>
        markersNear(p, cases, slot, Object.keys(shapes), 1))
      test('O3-25: a counter marker ends its suffix with the font\'s space, as Chrome prints it', () =>
        markersNear(p, cases, slot, Object.keys(suffixes), 2))
    }
  })

  if (font) job(async () => {
    // upright columns in a font without vmtx (the test font), right to left and left to right, at three sizes
    const P = 'font-family:T;margin:0 0 0 60px;text-orientation:upright;height:330px;'
    const cases = {
      hello: `<div style="${P}writing-mode:vertical-rl;font-size:18px;line-height:30px">Hello</div>`,
      large: `<div style="${P}writing-mode:vertical-rl;font-size:40px">HHH</div>`,
      lr: `<div style="${P}writing-mode:vertical-lr;font-size:27px;line-height:60px">HiWo</div>`,
      mark: `<div style="${P}writing-mode:vertical-rl;font-size:40px">Ab\u0301cd</div>`,
    }
    const slot = i => [20 + i * 180, 20, 170, 340]
    const p = await prints(place(cases, slot), T)
    if (p) {
      // the named columns' ink measured by `f`, daeepdf's against Chrome's, within a px
      const agree = (names, f) => {
        const rows = names.map(name => { const i = Object.keys(cases).indexOf(name); return [name, inkBox(p.ours, dark, slot(i)), inkBox(p.chrome, dark, slot(i))] })
        ok(rows.every(([, a, b]) => a && b && Math.abs(f(a) - f(b)) <= 1), rows.map(([n, a, b]) => `${n}: daeepdf ${JSON.stringify(a)}, Chrome ${JSON.stringify(b)}`).join('; '))
      }
      test('C3-11: an upright glyph is centered across its column, as Chrome prints it', () => agree(Object.keys(cases), b => (b[0] + b[2]) / 2))
      test('C3-11: a font without vmtx steps a column by its ascent and descent, as Chrome prints it', () => agree(['hello', 'large', 'lr'], b => b[3] - b[1]))
      test('C3-11: a combining mark down a column takes no step of its own, as Chrome prints it', () => agree(['mark'], b => b[3] - b[1]))
    }
  })

  if (font) job(async () => {
    const P = 'font-family:T;line-height:1.2;margin:0;'
    const grid = i => [10 + i % 2 * 390, 10 + Math.floor(i / 2) * 130, 380, 125]
    // inside bullets and triangles in LTR at three sizes, start and center aligned
    const ltr = (type, size, align) =>
      `<ul style="${P}font-size:${size}px;padding-left:20px;width:300px;text-align:${align};list-style:${type} inside">${H}</ul>`
    const bullets = {
      disc: ltr('disc', 40, 'start'), circle: ltr('circle', 40, 'start'), square: ltr('square', 40, 'start'),
      'disc 20 centered': ltr('disc', 20, 'center'), 'square 80 centered': ltr('square', 80, 'center'), 'circle 80': ltr('circle', 80, 'start'),
      open: ltr('disclosure-open', 40, 'start'), closed: ltr('disclosure-closed', 40, 'start'),
      'open 80 centered': ltr('disclosure-open', 80, 'center'), 'closed 20 centered': ltr('disclosure-closed', 20, 'center'),
    }
    // inside markers in RTL, a counter, a bullet and an image, on lines at the start, centered and at the end
    const image = `url(${pngUrl(20, 20, [0, 0, 0, 255])})`
    const rtl = (tag, marker, align) =>
      `<${tag} dir="rtl" style="${P}font-size:40px;padding:0 20px 0 0;width:300px;text-align:${align};list-style:${marker} inside">${H}</${tag}>`
    const insides = {
      'counter at the start': rtl('ol', 'upper-alpha', 'start'), 'counter centered': rtl('ol', 'upper-alpha', 'center'), 'counter at the end': rtl('ol', 'upper-alpha', 'end'),
      'bullet at the start': rtl('ul', 'disc', 'start'), 'bullet centered': rtl('ul', 'disc', 'center'), 'bullet at the end': rtl('ul', 'disc', 'end'),
      'image at the start': rtl('ul', image, 'start'), 'image centered': rtl('ul', image, 'center'), 'image at the end': rtl('ul', image, 'end'),
    }
    // decimal markers at 40px, outside, inside and in RTL: Chrome sets a marker's digits in tabular figures
    const ol = (start, style) => `<ol start="${start}" style="${P}font-size:40px;${style}">${H}</ol>`
    const decimals = {
      one: ol(1, 'padding-left:150px'), seven: ol(7, 'padding-left:150px'), eleven: ol(11, 'padding-left:150px'),
      'eleven inside': ol(11, 'padding-left:20px;list-style-position:inside'),
      'eleven in RTL': ol(11, 'padding:0 150px 0 0;width:80px;direction:rtl'),
    }
    const [ltrPrints, rtlPrints, decimalPrints] = await Promise.all([bullets, insides, decimals].map(cases => prints(place(cases, grid), T)))
    if (ltrPrints) {
      const names = Object.keys(bullets)
      test('C3-12: an inside bullet in LTR starts its line, 1em + 1px before the content, as Chrome prints it', () => markersNear(ltrPrints, bullets, grid, names.slice(0, 6), 1))
      // the triangle's own shape is up to 2px off at 80px, outside too
      test('C3-12: an inside triangle in LTR starts its line, 1.06em before the content, as Chrome prints it', () => markersNear(ltrPrints, bullets, grid, names.slice(6), 2))
    }
    if (rtlPrints) test('C3-13: an inside marker in RTL starts its line wherever the line is aligned, as Chrome prints it', () => markersNear(rtlPrints, insides, grid, Object.keys(insides), 2))
    if (decimalPrints) test('C3-14: a counter marker sets its digits in tabular figures, as Chrome prints it', () => markersNear(decimalPrints, decimals, grid, Object.keys(decimals), 1))
  })

  job(async () => {
    // borders whose sides meet in one color: double and uneven solid, rounded and square, a translucent double and a
    // double beside solid sides; along each corner's miter, where Chrome's print is solid, daeepdf's is within a step
    const boxes = {
      double: 'border:12px double #000;border-radius:30px', uneven: 'border:solid #000;border-width:12px 6px;border-radius:30px',
      translucent: 'border:12px double rgba(0,0,0,.5);border-radius:30px', 'square double': 'border:12px double #000',
      'square uneven': 'border:solid #000;border-width:12px 6px', 'square inset': 'border:12px inset #888',
      'square mixed': 'border:12px solid #000;border-top-style:double',
    }
    const at = i => [40 + i % 3 * 250, 40 + Math.floor(i / 3) * 160]
    const p = await prints(Object.values(boxes).map((b, i) => `<div style="position:absolute;left:${at(i)[0]}px;top:${at(i)[1]}px;width:180px;height:100px;${b}"></div>`).join(''))
    if (p) {
      test('C3-15: sides of one color meet without an antialiasing seam, as Chrome prints them', () => {
        const off = []
        for (const [i, [name, css]] of Object.entries(boxes).entries()) {
          const [x0, y0] = at(i), side = css.includes('12px 6px') ? 6 : 12
          // the top-left and bottom-right miters, from the outer corner in
          for (const [cx, cy, dx, dy] of [[x0, y0, side / 12, 1], [x0 + 179 + 2 * side, y0 + 123, -side / 12, -1]]) {
            for (let t = 0; t < 30; t++) {
              const x = Math.floor(cx + t * dx), y = Math.floor(cy + t * dy), a = p.chrome.at(x, y), b = p.ours.at(x, y)
              const solid = Math.max(...a) - Math.min(...a) < 4 && [0, 52, 127, 221].some(v => Math.abs(a[0] - v) <= 4)
              if (solid && Math.abs(a[0] - b[0]) > 8) off.push(`${name} ${x - x0},${y - y0}: Chrome ${a[0]}, daeepdf ${b[0]}`)
            }
          }
        }
        ok(!off.length, off.join('; '))
      })
    }
  })

  if (font) job(async () => {
    // upright columns in a font without vmtx at five sizes, one left to right and one below a padding
    const P = 'font-family:T;margin:0 0 0 60px;text-orientation:upright;height:330px;'
    const cases = {
      ...Object.fromEntries([12, 18, 27, 40, 64].map(px => [`${px}px`, `<div style="${P}writing-mode:vertical-rl;font-size:${px}px">HHo</div>`])),
      lr: `<div style="${P}writing-mode:vertical-lr;font-size:30px;line-height:60px">Ab</div>`,
      padded: `<div style="${P}writing-mode:vertical-rl;font-size:30px;padding-top:40px">xg</div>`,
    }
    const slot = i => [20 + i % 4 * 190, 20 + Math.floor(i / 4) * 380, 180, 360]
    const p = await prints(place(cases, slot), T)
    if (p) {
      test('C3-31: an upright column\'s first glyph sits an ascent below the column\'s top, as Chrome prints it', () => {
        const off = offInk(p, cases, slot, dark, [1, 3], 1)
        ok(!off.length, off.join('; '))
      })
    }
  })

  if (font) job(async () => {
    // outside markers, each before a red H: on lines centered, at the end, indented or past a float, and on items with
    // a padding and a border of their own, in LTR and RTL
    const P = 'font-family:T;line-height:1.2;margin:0;font-size:20px;padding:0 60px;width:260px;'
    const image = `url(${pngUrl(20, 20, [0, 0, 0, 255])})`
    const list = (marker, style = '', li = '', tag = 'ul', lead = '') =>
      `<${tag} style="${P}list-style:${marker} outside;${style}"><li style="${li}">${lead}<span style="color:red">H</span></li></${tag}>`
    const cases = {
      'triangle centered': list('disclosure-open', 'text-align:center'), 'disc centered': list('disc', 'text-align:center'),
      'counter centered': list('decimal', 'text-align:center', '', 'ol'), 'image centered': list(image, 'text-align:center'),
      'disc at the end': list('disc', 'text-align:end'), 'disc indented': list('disc', 'text-indent:40px'),
      'disc past a float': list('disc', '', '', 'ul', '<span style="float:left;width:50px;height:20px"></span>'),
      'disc on a padded item': list('disc', '', 'padding-left:30px;border-left:5px solid #ccc'),
      'counter on a padded item': list('decimal', 'text-align:center', 'padding-left:30px', 'ol'),
      'disc in RTL on a padded item': list('disc', 'direction:rtl', 'padding-right:30px;border-right:5px solid #ccc'),
      'counter in RTL on a padded item': list('decimal', 'direction:rtl', 'padding-right:30px', 'ol'),
      'image in RTL on a padded item': list(image, 'direction:rtl;text-align:left', 'padding-right:30px'),
    }
    const slot = i => [10 + i % 2 * 390, 10 + Math.floor(i / 2) * 120, 380, 110]
    const p = await prints(place(cases, slot), T)
    if (p) {
      test('C3-32: an outside marker hangs from its item\'s border box wherever the line starts, as Chrome prints it', () => {
        const off = offInk(p, cases, slot, dark, [0, 1, 2, 3], 1)
        ok(!off.length, off.join('; '))
      })
    }
  })

  if (font) job(async () => {
    // ones in tabular figures (the test font's are wider, with a foot): a line, a span's, words spaced apart, a first
    // letter, a first letter's and a first line's own, small caps, RTL, an ellipsis cut and a column; and plain ones
    const P = 'font-family:T;line-height:1.2;margin:0;font-size:40px;'
    const TAB = `${P}font-variant-numeric:tabular-nums;`
    const cases = {
      proportional: `<p style="${P}">1111111</p>`,
      line: `<p style="${TAB}">1111111</p>`, span: `<p style="${TAB}">A<span>1111</span></p>`,
      words: `<p style="${TAB}word-spacing:10px">11 111 1</p>`,
      'first letter': `<style>.fl::first-letter{font-size:80px}</style><p class="fl" style="${TAB}">1111</p>`,
      'first letter\'s own': `<style>.flo::first-letter{font-variant-numeric:tabular-nums}</style><p class="flo" style="${P}">1111</p>`,
      'first line\'s own': `<style>.fln::first-line{font-variant-numeric:tabular-nums}</style><p class="fln" style="${P}">1111111</p>`,
      'small caps': `<p style="${TAB}font-variant-caps:small-caps">1a1a11</p>`, rtl: `<p dir="rtl" style="${TAB}">1111 11</p>`,
      ellipsis: `<p style="${TAB}white-space:nowrap;overflow:hidden;text-overflow:ellipsis;width:150px">1111111111</p>`,
      column: `<div style="${TAB}writing-mode:vertical-rl;text-orientation:upright;height:300px">1111</div>`,
    }
    const slot = i => i < 10 ? [10 + i % 2 * 390, 10 + Math.floor(i / 2) * 120, 380, 110] : [400, 610, 380, 330]
    const p = await prints(place(cases, slot), T)
    if (p) {
      const off = offInk(p, cases, slot, dark, [0, 1, 2, 3], 1)
      test('C3-33: text in font-variant-numeric: tabular-nums prints tabular figures, as Chrome prints them', () => {
        const tabular = off.filter(row => !row.startsWith('proportional:'))
        ok(!tabular.length, tabular.join('; '))
      })
      test('C3-33 guard: figures without tabular-nums stay proportional', () => ok(off.every(row => !row.startsWith('proportional:')), off[0]))
    }
  })

  job(async () => {
    // translucent rounded borders mixing a double with solid sides of one color: [style, widths top right bottom left]
    const boxes = {
      'double top': ['border:12px solid rgba(0,0,0,.5);border-top-style:double;border-radius:30px', [12, 12, 12, 12]],
      'double sides': ['border:12px double rgba(0,0,0,.5);border-top-style:solid;border-bottom-style:solid;border-radius:30px', [12, 12, 12, 12]],
      'uneven pill': ['border:solid rgba(0,0,255,.5);border-width:12px 12px 12px 6px;border-left-style:double;border-radius:50px', [12, 12, 12, 6]],
      elliptic: ['border:10px solid rgba(200,0,0,.4);border-right-style:double;border-radius:40px / 20px', [10, 10, 10, 10]],
    }
    const at = i => [40 + i % 3 * 250, 40 + Math.floor(i / 3) * 170]
    const p = await prints(Object.values(boxes).map(([style], i) =>
      `<div style="position:absolute;left:${at(i)[0]}px;top:${at(i)[1]}px;width:180px;height:100px;${style}"></div>`).join(''))
    if (p) {
      // the pixels along each corner's miter, from the outer corner past the inner one, darker (green) than the band
      // is in the middle of the solid bottom side: painted twice
      const twice = img => Object.entries(boxes).flatMap(([name, [, [t, r, b, l]]], i) => {
        const [x0, y0] = at(i), W = 180 + l + r, H = 100 + t + b, band = img.at(x0 + (W >> 1), y0 + H - 1 - (b >> 1))[1]
        return [[x0, y0, l, t], [x0 + W - 1, y0, -r, t], [x0 + W - 1, y0 + H - 1, -r, -b], [x0, y0 + H - 1, l, -b]].flatMap(([cx, cy, dx, dy]) => {
          const k = Math.max(Math.abs(dx), Math.abs(dy)), off = []
          for (let s = 0; s <= 2.5 * k; s++) {
            const x = Math.floor(cx + s * dx / k), y = Math.floor(cy + s * dy / k), v = img.at(x, y)[1]
            if (v < band - 2) off.push(`${name} ${x - x0},${y - y0}: ${v} (band ${band})`)
          }
          return off
        })
      })
      // and those down the box's middle, inside the border, that aren't white
      const inner = img => Object.keys(boxes).flatMap((name, i) => {
        const [x0, y0] = at(i), t = boxes[name][1][0], off = []
        for (let y = y0 + t + 20; y < y0 + t + 80; y++) if (img.at(x0 + 100, y)[1] < 250) off.push(`${name} 100,${y - y0}: ${img.at(x0 + 100, y)[1]}`)
        return off
      })
      test('C3-34: a translucent rounded border mixing styles in one color paints no pixel twice along its miters, as Chrome prints it', () => {
        const ours = [...twice(p.ours), ...inner(p.ours)], chrome = [...twice(p.chrome), ...inner(p.chrome)]
        ok(!ours.length && !chrome.length, `daeepdf: ${ours.join('; ')}; Chrome: ${chrome.join('; ')}`)
      })
    }
  })

  if (font) job(async () => {
    // a face scaled up (T, 200%) and down (U, 50%), and H's from a face of their own (S, 150%: a subset holding only H)
    // among an unscaled one's x's (V): lines, letter-spaced, a column, a marker, a first letter, filtered, a field
    const engine = await load('tests/helpers/entry.ts')
    await engine.initEngine(readFileSync(WASM))
    engine.register_font_raw('c352', new Uint8Array(font))
    const onlyH = engine.subset_font_full('c352', 'normal', 400, 0, new Uint16Array([0, ...engine.get_glyph_ids('H', 'c352', 'normal', 400)])).fontBytes
    const faces = [['T', font, '200%'], ['U', font, '50%'], ['S', onlyH, '150%'], ['V', font, '100%']]
    const P = 'margin:0;font-size:16px;font-family:'
    const cases = {
      lines: `<p style="${P}T">HUGE<br>line2</p>`, down: `<p style="${P}U;font-size:40px">HHHH</p>`,
      spaced: `<p style="${P}T;letter-spacing:4px">HHHH</p>`,
      column: `<div style="${P}T;writing-mode:vertical-rl;text-orientation:upright;height:300px;margin-left:100px">HHo</div>`,
      marker: `<ol style="${P}T;padding-left:60px"><li>H</li></ol>`,
      'first letter': `<style>.c352fl::first-letter{font-size:24px}</style><p class="c352fl" style="${P}T">Hello</p>`,
      fallback: `<p style="${P}S, V;font-size:30px">HxxH</p>`,
      filtered: `<p style="${P}T;filter:grayscale(1)">HUGE</p>`,
      field: `<input style="${P}T;border:0;padding:0;width:300px" value="HHHH">`,
    }
    const slot = i => [10 + i % 2 * 390, 10 + Math.floor(i / 2) * 200, 380, 190]
    const p = await prints(place(cases, slot), faces)
    if (p) {
      test('C3-52: text in a face with @font-face size-adjust prints its glyphs scaled, as Chrome prints them', () => {
        // a field's appearance insets its value a few px of its own, so only its height is Chrome's
        const { field, ...text } = cases
        const off = [...offInk(p, text, slot, dark, [0, 1, 2, 3], 1), ...offInk(p, { field }, () => slot(8), dark, [1, 3], 1)]
        ok(!off.length, off.join('; '))
      })
    }
  })

  if (font) job(async () => {
    // ones in tabular figures (the test font's are wider, with a foot) replayed on a canvas: a filtered line, a masked
    // one, a filtered list's marker (Chrome's ::marker sets them so) and filtered small caps; and plain ones filtered
    const P = 'font-family:T;line-height:1.2;margin:0;font-size:40px;'
    const TAB = `${P}font-variant-numeric:tabular-nums;`, filter = 'filter:grayscale(1);'
    const mask = '-webkit-mask-image:linear-gradient(#000,#000);mask-image:linear-gradient(#000,#000);'
    const cases = {
      proportional: `<p style="${P}${filter}">1111111</p>`,
      filtered: `<p style="${TAB}${filter}">1111111</p>`, masked: `<p style="${TAB}${mask}">1111111</p>`,
      marker: `<ol start="11" style="${P}${filter}padding-left:120px"><li>x</li></ol>`,
      'small caps': `<p style="${TAB}${filter}font-variant-caps:small-caps">1a1a11</p>`,
    }
    const slot = i => [10, 10 + i * 120, 760, 110]
    const p = await prints(place(cases, slot), T)
    if (p) {
      // across the line, where the figures' widths show: masked text prints up to 2 px below Chrome's, tabular or not
      const off = offInk(p, cases, slot, dark, [0, 2], 1)
      test('C3-53: a filtered or masked element replays tabular figures in tabular glyphs, as Chrome prints them', () => {
        const tabular = off.filter(row => !row.startsWith('proportional:'))
        ok(!tabular.length, tabular.join('; '))
      })
      test('C3-53 guard: filtered figures without tabular-nums stay proportional', () => ok(off.every(row => !row.startsWith('proportional:')), off[0]))
    }
  })

  if (font) job(async () => {
    // upright columns (the test font has no vmtx: a character steps 1.21em) replayed on a canvas: filtered at two
    // sizes, left to right with a line height, letter-spaced, in tabular figures, overflowing a short box, and masked
    const P = 'font-family:T;margin:0 0 0 60px;text-orientation:upright;height:330px;writing-mode:vertical-rl;'
    const filter = 'filter:grayscale(1);', mask = '-webkit-mask-image:linear-gradient(#000,#000);mask-image:linear-gradient(#000,#000);'
    const cases = {
      '40px': `<div style="${P}${filter}font-size:40px">HHo</div>`, '64px': `<div style="${P}${filter}font-size:64px">HHo</div>`,
      lr: `<div style="${P}${filter}writing-mode:vertical-lr;font-size:30px;line-height:60px">Ab</div>`,
      spaced: `<div style="${P}${filter}font-size:30px;letter-spacing:12px">HxH</div>`,
      tabular: `<div style="${P}${filter}font-size:40px;font-variant-numeric:tabular-nums">111</div>`,
      overflowing: `<div style="${P}${filter}font-size:40px;height:60px">HHHH</div>`,
      masked: `<div style="${P}${mask}font-size:40px">HHo</div>`,
    }
    const slot = i => [20 + i % 4 * 190, 20 + Math.floor(i / 4) * 380, 180, 360]
    const p = await prints(place(cases, slot), T)
    if (p) {
      test('C3-54: a filtered or masked upright column steps by its shaped vertical advances, as Chrome prints it', () => {
        // Chrome's masked print sits up to 2 px off its unmasked one (ours doesn't), so that column gets 2 px
        const { masked, ...rest } = cases
        const off = [...offInk(p, rest, slot, dark, [0, 1, 2, 3], 1), ...offInk(p, { masked }, () => slot(6), dark, [0, 1, 2, 3], 2)]
        ok(!off.length, off.join('; '))
      })
    }
  })

  if (font) job(async () => {
    // font-feature-settings: tnum, tnum off over tabular-nums (a marker's too, Chrome setting it tabular), sups, frac;
    // in a span, a first letter's and a first line's own, an ellipsis cut, a column and filtered
    const P = 'font-family:T;line-height:1.2;margin:0;font-size:40px;'
    const F = v => `font-feature-settings:${v};`, tnum = F("'tnum'")
    const cases = {
      tnum: `<p style="${P}${tnum}">1111111</p>`, off: `<p style="${P}font-variant-numeric:tabular-nums;${F("'tnum' 0")}">1111111</p>`,
      sups: `<p style="${P}${F("'sups'")}">1234</p>`, frac: `<p style="${P}${F("'frac'")}">1/2</p>`,
      'marker off': `<ol start="11" style="${P}${F("'tnum' 0")}padding-left:120px"><li>x</li></ol>`,
      span: `<p style="${P}">A<span style="${tnum}">1111</span></p>`,
      'first letter\'s own': `<style>.c355fl::first-letter{${tnum}}</style><p class="c355fl" style="${P}">1111</p>`,
      'first line\'s own': `<style>.c355fn::first-line{${tnum}}</style><p class="c355fn" style="${P}">1111111</p>`,
      ellipsis: `<p style="${P}${tnum}white-space:nowrap;overflow:hidden;text-overflow:ellipsis;width:150px">1111111111</p>`,
      filtered: `<p style="${P}${F("'tnum', 'sups'")}filter:grayscale(1)">11234</p>`,
      column: `<div style="${P}${tnum}writing-mode:vertical-rl;text-orientation:upright;height:300px">1111</div>`,
    }
    const slot = i => i < 10 ? [10 + i % 2 * 390, 10 + Math.floor(i / 2) * 120, 380, 110] : [410, 610, 370, 330]
    const p = await prints(place(cases, slot), T)
    if (p) {
      test('C3-55: text prints with the OpenType features font-feature-settings sets, as Chrome prints it', () => {
        const off = offInk(p, cases, slot, dark, [0, 1, 2, 3], 1)
        ok(!off.length, off.join('; '))
      })
    }
  })

  if (font && POPPLER) job(async () => {
    // Each case's PDF from pdf.render against Chrome's print, mostly by their pixels on page 1 at 96 dpi
    const doc = (css, body) => '<!doctype html><html><head><meta charset="utf-8"><style>@font-face{font-family:T;src:url(font.ttf)}' +
      `body{margin:0;font:16px/24px T}${css}</style></head><body>${body}</body></html>`
    const cases = [], add = (html, check, print = true) => cases.push({ html, check, print }), svgFiles = {}
    const page = (pdf, n = 1) => raster(pdf, ['-r', '96', '-f', `${n}`, '-l', `${n}`])
    const sample = (pdf, at) => { const img = page(pdf); return at.map(([x, y]) => img.at(x, y)) }
    const named = ([r, g, b]) => r > 200 && g < 80 && b < 80 ? 'red' : b > 200 && r < 80 && g < 80 ? 'blue' : r > 230 && g > 230 && b > 230 ? 'white' : `${r},${g},${b}`
    const grid = (x0, x1, y0, y1, step) => { const at = []; for (let x = x0; x < x1; x += step) for (let y = y0; y < y1; y += step) at.push([x, y]); return at }
    // the points where Chrome's pixel is more than `by` off daeepdf's and its four neighbors', as a glyph's edge may
    // fall a quarter px apart, as plain text's does
    const offNear = (ours, theirs, at, by) => {
      const [a, b] = [page(ours), page(theirs)]
      return at.filter(([x, y]) => [[0, 0], [0, -1], [0, 1], [-1, 0], [1, 0]].every(([dx, dy]) => a.at(x + dx, y + dy).some((v, k) => Math.abs(v - b.at(x, y)[k]) > by)))
    }
    const share = (off, at) => ok(off.length <= at.length * 0.01, `${off.length} of ${at.length} differ: ${off.slice(0, 12).join(' ')}`)

    {
      // P-1: CSS puts the first shadow listed on top
      const box = (left, shadow, extra = '') => `<div style="position:absolute;left:${left}px;top:40px;width:100px;height:100px;box-shadow:${shadow};${extra}"></div>`
      add(doc('', box(40, '20px 20px 0 red, 20px 20px 0 blue') + box(400, 'inset 0 0 0 30px red, inset 0 0 0 30px blue') +
        box(220, '20px 20px 0 red, 20px 20px 0 blue', 'filter:brightness(1)')), ours => {
        const got = sample(ours, [[150, 150], [415, 90], [330, 150]]).map(named)
        test('P-1: of two outer shadows, the first listed is on top', () => ok(got[0] === 'red', got[0]))
        test('P-1: of two inset shadows, the first listed is on top', () => ok(got[1] === 'red', got[1]))
        test('P-1: and under a filter too', () => ok(got[2] === 'red', got[2]))
      }, false)
    }
    {
      // P-16: a checked appearance: none checkbox or radio shows its CSS box, no field check mark over it; on the check
      // mark's stroke in each box, in px
      const at = [[16, 28], [16, 68]]
      add(doc('input{appearance:none;display:block;width:40px;height:40px;margin:0;border:2px solid blue;background:white}input:checked{background:blue}',
        '<input type="checkbox" name="c" checked><input type="radio" name="r" checked style="border-radius:50%">'), (ours, chrome) => {
        const [a, b] = [ours, chrome].map(pdf => sample(pdf, at).map(named))
        test('P-16: a checked appearance: none checkbox and radio show their CSS box alone, as in Chrome\'s print', () =>
          ok(b.every(c => c === 'blue') && a.join() === b.join(), `daeepdf ${a}\nChrome ${b}`))
      })
    }
    {
      // P-28: mask layers composite in their own tiles (exclude drawn as add); P-27: -webkit-mask-composite keywords
      const kinds = [['subtract'], ['intersect'], ['exclude'], ['source-out', '-webkit-'], ['destination-out', '-webkit-'], ['destination-in', '-webkit-'],
        ['xor', '-webkit-'], ['clear', '-webkit-']]
      // in the top layer's tile and outside it, on each box
      const at = kinds.flatMap((_, i) => [[40, i * 100 + 40], [150, i * 100 + 40]])
      add(doc('', kinds.map(([c, prefix = '']) => '<div style="width:200px;height:80px;background:red;margin-bottom:20px;' +
        `mask:linear-gradient(#000,#000) 20px 20px/40px 40px no-repeat,linear-gradient(#000,#000);${prefix}mask-composite:${c}"></div>`).join('')), (ours, chrome) => {
        const [a, b] = [ours, chrome].map(pdf => sample(pdf, at).map(named))
        test('P-27, P-28: mask-composite, old keywords too, composites inside each layer\'s tiles, as Chrome\'s print does', () =>
          ok(b.includes('white') && a.join() === b.join(), kinds.map(([c], i) => `${c}: daeepdf ${a[2 * i]}/${a[2 * i + 1]}, Chrome ${b[2 * i]}/${b[2 * i + 1]}`).join('; ')))
      })
    }
    {
      // L-7: a mask whose layers all fail draws the element unmasked, and an SVG <mask> by id masks; P-21: mask-mode:
      // luminance reads the layer's luminance, not its alpha
      const masks = ['mask-image:url(missing.png)', 'mask:url(#m)', 'mask:url(#m2)', 'mask-image:url(#nothing)',
        'mask-image:url(missing.png),linear-gradient(#000,#000);mask-size:auto,50% 100%;mask-repeat:no-repeat',
        'mask-image:linear-gradient(to right,#fff 50%,#000 50%);mask-mode:luminance']
      const at = masks.flatMap((_, i) => [[50, i * 100 + 40], [150, i * 100 + 40]])
      add(doc('', '<svg width="0" height="0" style="position:absolute"><defs><mask id="m"><rect width="100" height="80" fill="white"/></mask>' +
        '<mask id="m2" maskContentUnits="objectBoundingBox"><rect x="0.5" width="0.5" height="1" fill="white"/></mask></defs></svg>' +
        masks.map(m => `<div style="width:200px;height:80px;background:red;margin-bottom:20px;${m}"></div>`).join('')), (ours, chrome) => {
        const [a, b] = [ours, chrome].map(pdf => sample(pdf, at).map(named))
        test('L-7, P-21: failed, SVG and luminance masks mask as Chrome\'s print does', () =>
          ok(b.includes('white') && a.join() === b.join(), masks.map((c, i) => `${c.slice(0, 30)}: daeepdf ${a[2 * i]}/${a[2 * i + 1]}, Chrome ${b[2 * i]}/${b[2 * i + 1]}`).join('; ')))
      })
    }
    {
      // P-26: in a vertical writing mode, column rules run across the page between column bands; on each rule's middle
      // line and either side of its gap
      const words = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ')
      const at = [[100, 150], [100, 138], [100, 162], [10, 150], [100, 449], [100, 451], [100, 438]]
      add(doc('', `<div style="writing-mode:vertical-rl;width:200px;height:300px;columns:2;column-gap:20px;column-rule:4px solid red">${words}</div>` +
        `<div style="writing-mode:vertical-lr;width:200px;height:300px;columns:2;column-gap:20px;column-rule:6px double blue">${words}</div>`), (ours, chrome) => {
        const [a, b] = [ours, chrome].map(pdf => sample(pdf, at).map(named))
        test('P-26: column rules in a vertical writing mode run across, as in Chrome\'s print', () => ok(b[0] === 'red' && a.join() === b.join(), `daeepdf ${a}\nChrome ${b}`))
      })
    }
    {
      // P-22: transform-box on an HTML box: content-box and fill-box turn about the content box's origin
      const at = grid(0, 240, 40, 520, 20)
      add(doc('div{margin:60px;width:100px;height:50px;padding:20px;border:5px solid blue;background:red;transform-origin:0 0;transform:rotate(30deg)}',
        '<div style="transform-box:content-box"></div><div style="transform-box:fill-box"></div>'), (ours, chrome) => {
        const [a, b] = [ours, chrome].map(pdf => sample(pdf, at).map(named))
        // antialiased edges can differ by a sample or two
        const off = at.filter((_, i) => a[i] !== b[i] && ![a[i], b[i]].every(c => /^\d/.test(c)))
        test('P-22: transform-box: content-box and fill-box turn about the content box, as in Chrome\'s print', () =>
          ok(b.includes('red') && off.length <= 2, `${off.length} samples differ: ${off.slice(0, 8).map(p => p.join(',')).join(' ')}`))
      })
    }
    {
      // P-23: a stylesheet's 3D transform on an inline SVG shape draws its 2D part
      const at = [[50, 45], [50, 55], [60, 160], [75, 160], [60, 215], [75, 215]]
      add(doc('.t{transform:rotateX(60deg);transform-origin:0 0}.p{transform:perspective(200px) rotateY(45deg);transform-origin:0 0}',
        '<svg width="200" height="120" style="display:block"><rect class="t" width="100" height="100" fill="red"/></svg>' +
        '<svg width="200" height="120" style="display:block"><rect class="p" width="100" height="100" fill="blue"/></svg>'), (ours, chrome) => {
        const [a, b] = [ours, chrome].map(pdf => sample(pdf, at).map(named))
        test('P-23: a 3D transform on an SVG shape draws its 2D part, as in Chrome\'s print', () =>
          ok(b.join() === 'red,white,blue,white,blue,white' && a.join() === b.join(), `daeepdf ${a}\nChrome ${b}`))
      })
    }
    {
      // P-3: the flow paints block backgrounds, then floats, then inline content, a stacking context at 0 with the
      // positioned boxes; P-2: outlines paint over their box's content
      const at = grid(0, 240, 0, 700, 5).filter(([x]) => x % 10 === 0)
      add(doc('div{box-sizing:border-box}', '<div style="float:left;width:100px;height:80px;background:red"></div>' +
        '<div style="height:40px;background:blue"></div><div style="clear:both"></div>' +
        '<p style="margin:0;font-size:40px;line-height:40px;color:red">Text</p><div style="margin-top:-30px;height:40px;background:blue"></div>' +
        '<div style="margin-top:30px;width:200px;height:100px;outline:10px solid red;outline-offset:-20px"><div style="height:100px;background:blue"></div></div>' +
        '<div style="margin-top:40px;width:200px;height:60px;outline:10px solid red"></div><div style="margin-top:-15px;width:200px;height:60px;background:blue"></div>' +
        '<div style="margin-top:40px;overflow:hidden;width:150px;height:100px"><div style="margin:20px;width:200px;height:40px;outline:10px solid red"></div></div>' +
        '<div style="margin-top:20px;position:relative;height:40px;background:red"></div><div style="opacity:0.99;margin-top:-20px;height:40px;background:blue"></div>' +
        '<table style="margin-top:20px;position:relative;z-index:0;background:red;border-collapse:collapse;width:200px"><tr><td style="height:40px;padding:0">' +
        '<div style="position:relative;z-index:-1;height:20px;background:blue"></div></td></tr></table>'), (ours, chrome) => {
        const [a, b] = [ours, chrome].map(pdf => sample(pdf, at).map(named))
        // antialiased glyph and ring edges can differ by a few samples
        const off = at.filter((_, i) => a[i] !== b[i] && ![a[i], b[i]].some(c => /^\d/.test(c)))
        test('P-2, P-3: floats, inline content and outlines paint in CSS\'s phases, as in Chrome\'s print', () =>
          ok(off.length <= 4, `${off.length} samples differ: ${off.slice(0, 12).map(p => p.join(',')).join(' ')}`))
      })
    }
    {
      // P-2: outline-style: auto is Chrome's print's focus ring, not a square ring of the outline's width
      const box = css => `<div style="margin:30px;width:60px;height:30px;background:#ddd;${css}"></div>`
      const at = []
      for (const top of [30, 90, 150, 210]) {
        for (let y = top - 8; y < top + 4; y++) at.push([60, y])
        for (let x = 22; x < 34; x++) at.push([x, top + 15])
      }
      add(doc('body{background:#888}', box('outline:auto') + box('outline:5px auto red') + box('outline:auto red;border-radius:12px') +
        box('outline:1px auto blue;outline-offset:4px')), (ours, chrome) => {
        const [a, b] = [ours, chrome].map(pdf => sample(pdf, at)), off = at.filter((_, i) => a[i].some((v, k) => Math.abs(v - b[i][k]) > 60))
        test('P-2: outline-style: auto draws Chrome\'s print\'s focus ring', () => ok(!off.length, `${off.length} samples differ: ${off.slice(0, 12).map(p => p.join(',')).join(' ')}`))
      })
    }
    {
      // P-24: a sliced inline broken over lines casts the whole box's shadow, each piece showing its part
      const at = grid(30, 230, 40, 245, 4)
      add(doc('body{line-height:40px}', '<div style="width:150px;margin:40px"><span style="background:#ddd;box-shadow:12px 0 0 red">' +
        'aaaa bbbb cccc dddd</span></div><div style="width:150px;margin:40px"><span style="background:#ddd;box-shadow:inset -8px 0 0 blue">' +
        'aaaa bbbb cccc dddd</span></div>'), (ours, chrome) => {
        const [a, b] = [ours, chrome].map(pdf => sample(pdf, at).map(named))
        const off = at.filter((_, i) => a[i] !== b[i] && [a[i], b[i]].some(c => c === 'red' || c === 'blue'))
        test('P-24: a sliced inline\'s shadow is its whole box\'s, cut where the box is', () =>
          ok(off.length <= 2, `${off.length} samples differ: ${off.slice(0, 12).map(p => p.join(',')).join(' ')}`))
      })
    }
    {
      // P-25: a box-decoration-break: clone block over pages lays its background out on the whole box from each top
      const at = [[100, 5], [100, 300], [100, 370], [100, 1100]]
      add(doc('', '<div style="height:1500px;box-decoration-break:clone;-webkit-box-decoration-break:clone;background:linear-gradient(red,blue)"></div>'), (ours, chrome) => {
        const [a, b] = [ours, chrome].map(pdf => [1, 2].map(n => { const img = page(pdf, n); return at.map(([x, y]) => img.at(x, y)) }))
        test('P-25: a clone block\'s background is the whole box\'s on each page, from the part\'s top', () => {
          const off = a.flatMap((p, n) => p.flatMap((c, i) => c.some((v, k) => Math.abs(v - b[n][i][k]) > 16) ? [`p${n + 1} y=${at[i][1]}: ${c} vs ${b[n][i]}`] : []))
          ok(!off.length, off.join('; '))
        })
      })
    }
    {
      // P-5: an element with opacity or a blend composites as one group, so what it holds neither shows through itself
      // nor blends with itself
      const pair = (outer, a, b) => `<div style="position:relative;width:200px;height:100px;margin:20px;${outer}">` +
        `<div style="position:absolute;left:0;top:0;width:120px;height:100px;background:${a}"></div>` +
        `<div style="position:absolute;left:80px;top:0;width:120px;height:100px;background:${b}"></div></div>`
      const at = [[60, 70], [120, 70], [180, 70], [60, 210], [120, 210], [180, 210], [70, 360], [130, 360], [190, 360]]
      add(doc('', pair('opacity:0.5', 'red', 'blue') + pair('mix-blend-mode:multiply', 'yellow', 'cyan') +
        '<div style="background:#888;padding:10px;margin:20px">' + pair('mix-blend-mode:multiply;margin:0', 'yellow', 'cyan') + '</div>'), (ours, chrome) => {
        const [a, b] = [ours, chrome].map(pdf => sample(pdf, at))
        test('P-5: an element with opacity or a blend composites as one group, as in Chrome\'s print', () => {
          const off = at.flatMap((p, i) => a[i].some((v, k) => Math.abs(v - b[i][k]) > 12) ? [`${p}: ${a[i]} vs ${b[i]}`] : [])
          ok(!off.length, off.join('; '))
        })
      })
    }
    {
      // P-7: a text-shadow is a shape, blurred, not a copy of the text
      const at = [...grid(10, 160, 110, 230, 3), ...grid(10, 140, 250, 330, 2)]
      add(doc('', '<p style="margin:0 20px;font-size:20px;text-shadow:2px 2px red">Shadowed words</p>' +
        '<p style="margin:0 20px;font-size:100px;line-height:100px;height:220px;text-shadow:0 100px 6px blue">HI</p>' +
        '<p style="margin:0 20px;font-size:60px;line-height:80px;font-weight:bold;color:transparent;text-shadow:4px 4px 0 green">Hm</p>'), (ours, chrome) => {
        const count = pdf => poppler('pdftotext', [pdf, '-']).toString().match(/Shadowed/g)?.length ?? 0
        test('P-7: a text-shadow is a shape, so a reader gets each word once, as from Chrome\'s print', () =>
          ok(count(ours) === 1 && count(chrome) === 1, `${count(ours)} vs ${count(chrome)}`))
        test('P-7: a text-shadow is blurred as Chrome\'s print blurs it', () => share(offNear(ours, chrome, at, 40), at))
      })
    }
    {
      // P-18: an SVG stroke under an uneven scale takes the pen stretched with the shape
      const svg = (attrs, body) => `<svg xmlns="http://www.w3.org/2000/svg" style="display:block;margin:20px" ${attrs}>${body}</svg>`
      const stretched = svg('width="400" height="100" viewBox="0 0 100 100" preserveAspectRatio="none"', '<path d="M20 20 V80 H80" fill="none" stroke="blue" stroke-width="10"/>')
      const at = grid(20, 440, 20, 640, 4)
      add(doc('', stretched + svg('width="400" height="120"',
        '<g transform="scale(4 1)"><rect x="10" y="20" width="80" height="80" fill="yellow" stroke="red" stroke-width="8" stroke-dasharray="20 10"/></g>') +
        svg('width="300" height="200"', '<g transform="skewX(30)"><path d="M20 20 H120 V180" fill="none" stroke="green" stroke-width="12"/></g>') +
        '<img src="b.svg" style="display:block;margin:20px;width:400px;height:100px">'), (ours, chrome) => {
        const [a, b] = [page(ours), page(chrome)], off = at.filter(([x, y]) => a.at(x, y).some((v, k) => Math.abs(v - b.at(x, y)[k]) > 60))
        test('P-18: a stroke under an uneven scale takes the stretched pen, as in Chrome\'s print', () => share(off, at))
      })
      svgFiles['b.svg'] = stretched.replace(' style="display:block;margin:20px"', '')
    }
    {
      // P-17: paint-order puts a stroke under its fill, in an SVG and on text
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100" style="display:block;margin:20px">' +
        '<rect x="20" y="20" width="160" height="60" fill="blue" stroke="red" stroke-width="20" paint-order="stroke"/>' +
        '<g style="paint-order:stroke markers"><circle cx="100" cy="50" r="15" fill="yellow" stroke="green" stroke-width="10"/></g></svg>'
      const at = grid(30, 230, 30, 400, 3)
      add(doc('', svg + '<img src="a.svg" style="display:block;margin:20px">' +
        '<div style="margin:0 20px;font-size:100px;line-height:120px;color:blue;-webkit-text-stroke:12px red;paint-order:stroke">HO</div>'), (ours, chrome) =>
        test('P-17: paint-order puts a stroke under its fill, as in Chrome\'s print', () => share(offNear(ours, chrome, at, 60), at)))
      svgFiles['a.svg'] = svg.replace(' style="display:block;margin:20px"', '')
    }
    {
      // P-19: filter: url() draws the element through the <filter>
      const box = filter => `<div style="width:150px;height:60px;margin:30px;background:blue;filter:${filter}"></div>`
      const at = grid(4, 240, 4, 470, 4)
      add(doc('.fl{flood-color:orange}', '<svg width="0" height="0" style="position:absolute">' +
        '<filter id="shift"><feOffset dx="20" dy="10"/></filter>' +
        '<filter id="green"><feColorMatrix type="matrix" values="0 0 0 0 0 0 0 0 0 1 0 0 0 0 0 0 0 0 1 0"/></filter>' +
        '<filter id="blur" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="6"/></filter>' +
        '<filter id="flood"><feFlood class="fl" result="f"/><feComposite in="f" in2="SourceAlpha" operator="in"/></filter></svg>' +
        box('url(#shift)') + box('url("#green")') + box('url(#blur)') + box('url(#flood)') + box('url(#green) blur(2px)')), (ours, chrome) =>
        test('P-19: filter: url() draws through the <filter>, as Chrome\'s print does', () => share(offNear(ours, chrome, at, 40), at)))
    }
    {
      // P-19b: a filter list passes over a url() naming no <filter> and applies the rest; each box's middle, and a
      // blur's edge just inside and outside it
      const lists = ['url(#nope) grayscale(1)', 'grayscale(1) url(#nope)', 'url(#nope) blur(4px)', 'url(#shape)']
      const at = lists.flatMap((_, i) => [[70 + i * 120, 70], [18 + i * 120, 70], [22 + i * 120, 70]])
      add(doc('', '<svg width="0" height="0" style="position:absolute"><rect id="shape"/></svg>' + lists.map((f, i) =>
        `<div style="position:absolute;left:${20 + i * 120}px;top:20px;width:100px;height:100px;background:#f00;filter:${f}"></div>`).join('')), (ours, chrome) => {
        const [a, b] = [ours, chrome].map(pdf => sample(pdf, at))
        test('P-19b: a filter list passes over a url() naming no <filter>, as Chrome\'s print does', () => {
          const off = at.flatMap((p, i) => a[i].some((v, k) => Math.abs(v - b[i][k]) > 40) ? [`${p}: daeepdf ${a[i]}, Chrome ${b[i]}`] : [])
          ok(!off.length, off.join('; '))
        })
      })
    }
    {
      // P-8: under zoom Chrome computes lengths unzoomed but lays boxes out zoomed, so text, borders, shadows and
      // transforms print at their zoomed size
      const words = pdf => [...poppler('pdftotext', ['-bbox', pdf, '-']).toString().matchAll(/<word xMin="([\d.]+)" yMin="[\d.]+" xMax="([\d.]+)"[^>]*>([^<]*)</g)]
        .map(m => [m[3], +m[1], +m[2]])
      const show = ws => ws.map(([t, x0, x1]) => `${t} ${x0.toFixed(1)}-${x1.toFixed(1)}`).join('; ')
      const at = grid(12, 260, 60, 330, 3)
      add(doc('', '<div style="zoom:2;margin:10px">' +
        '<p style="margin:0;font-size:12px;text-decoration:underline">Zoomed text</p><p style="margin:0;letter-spacing:1px">Spaced</p>' +
        '<div style="width:80px;height:30px;border:3px solid red;border-radius:6px;box-shadow:4px 4px 0 blue;margin:8px 0"></div>' +
        '<div style="width:60px;height:20px;background:green;transform:translate(20px,5px)"></div>' +
        '<svg width="40" height="20" style="display:block"><rect x="5" y="5" width="30" height="10" fill="orange" stroke="black" stroke-width="2"/></svg>' +
        '<table style="border-collapse:collapse"><tr><td style="border:2px solid purple;padding:2px">cell</td></tr></table></div>'), (ours, chrome) => {
        // x only: two producers' fonts give a word's box different heights
        const [a, b] = [words(ours), words(chrome)]
        test('P-8: zoomed text is set at its zoomed size, as in Chrome\'s print', () =>
          ok(a.length === b.length && a.every(([t, x0, x1], i) => t === b[i][0] && Math.abs(x0 - b[i][1]) <= 1.5 && Math.abs(x1 - b[i][2]) <= 1.5),
            `daeepdf ${show(a)}\n    Chrome ${show(b)}`))
        test('P-8: zoomed borders, shadows and transforms paint as in Chrome\'s print', () => share(offNear(ours, chrome, at, 60), at))
      })
    }
    {
      // X-1: a double line's stripes take insets rounded to whole px, as Blink's, so a 4px double prints 1, 2 and 1px
      // wide: borders, outlines, column rules and collapsed cells, and an odd width under zoom, at 384 dpi
      const box = (i, css) => `<div style="position:absolute;left:${30 + (i % 4) * 130}px;top:${30 + Math.floor(i / 4) * 110}px;${css}"></div>`
      add(doc('', [4, 5, 7, 8].flatMap((w, i) => [
        box(i, `width:90px;height:60px;border:${w}px double #000`),
        box(i + 4, `width:90px;height:60px;outline:${w}px double #000;outline-offset:2px`),
        box(i + 8, `width:90px;height:60px;columns:2;column-gap:20px;column-rule:${8 - i % 2 * 4}px double #000;column-fill:auto"><div style="height:120px"></div><div`),
        `<table style="position:absolute;left:${30 + i * 130}px;top:370px;border-collapse:collapse"><tr><td style="border:${w}px double #000;width:60px;height:40px"></td></tr></table>`,
      ]).join('') + '<div style="position:absolute;left:30px;top:310px;zoom:1.5"><div style="width:90px;height:30px;border:2.9px double #000"></div></div>'), (ours, chrome) =>
        test('X-1: a double line\'s stripes round to whole px, as in Chrome\'s print', () => {
          const [a, b] = [ours, chrome].map(pdf => raster(pdf, ['-r', '384', '-gray', '-f', '1', '-l', '1']))
          let off = 0, all = 0
          for (let y = 0; y < 600 * 4; y += 2) for (let x = 0; x < 560 * 4; x += 2) {
            const p = a.px[y * a.width + x] < 128, q = b.px[y * b.width + x] < 128
            if (p || q) { all++; if (p !== q) off++ }
          }
          ok(off <= all * 0.03, `${off} of ${all} inked samples differ`)
        }))
    }
    const files = { 'font.ttf': font, ...svgFiles }
    const [ours, ...printed] = await Promise.all([
      run(`const out = []
        for (const html of ${JSON.stringify(cases.map(c => c.html))}) out.push(toB64((await D.pdf.render(html)).bytes))
        return out`, { files, timeoutMs: 300000 }),
      ...cases.map(c => c.print && chrome(c.html, [['Emulation.setEmulatedMedia', { media: 'print' }], ['Page.printToPDF', A4]], files)),
    ])
    if (ours) cases.forEach(({ check, print }, i) => { if (!print || printed[i]) check(Buffer.from(ours[i], 'base64'), print && Buffer.from(printed[i][1].data, 'base64')) })
  })

  const failed = e => test('a comparison runs', () => { throw e })
  await Promise.all(Array.from({ length: 3 }, async () => { while (jobs.length) await jobs.shift()().catch(failed) }))

  const long = await longLines
  if (long) for (const name of ['line', 'clamp', 'column', 'combined cell']) {
    test(`O2-02: a ${name} of ${N} words or characters is drawn whole, its extent folded without a spread`, () =>
      ok(Array.isArray(long[name]) && long[name][0] >= N && long[name][0] <= N + long[name][1] - 1, `${long[name]} (characters, pages)`))
  }

  const [r, shot] = await Promise.all([sections, unfiltered])
  if (!r) return
  const sec = (name, fn) => () => { if (r[name]?.error) throw new Error(r[name].error.split('\n')[0]); fn(r[name]) }
  const sum = list => list.reduce((a, b) => a + b, 0)

  if (shot) {
    const img = pngRgb(Buffer.from(shot[0].data, 'base64'))
    Object.keys(F01).forEach((name, i) => {
      // Chrome's red in the case's cell, in CSS px²
      let want = 0
      for (let y = Math.floor(i / 4) * 300; y < Math.floor(i / 4) * 300 + 300; y++) for (let x = i % 4 * 300; x < i % 4 * 300 + 300; x++) {
        const o = (y * img.w + x) * 3
        if (img.data[o] > 200 && img.data[o + 1] < 80) want++
      }
      test(`F-01: ${name} under a filter paints what Chrome paints unfiltered`, sec('F01', s =>
        ok(Math.abs(s.areas[name].filter - want) <= Math.max(150, want * 0.04), `filter ${s.areas[name].filter}, Chrome ${want}`)))
      // a mask's area is the border box, which cuts what overflows it
      if (name !== 'overflowOut') test(`F-01: ${name} under a mask paints what Chrome paints unmasked`, sec('F01', s =>
        ok(Math.abs(s.areas[name].mask - want) <= Math.max(150, want * 0.04), `mask ${s.areas[name].mask}, Chrome ${want}`)))
    })
  }
  test('F-01: a page\'s own canvas under a filter rasterizes with it', sec('F01', s => ok(s.canvas.length === 1 && s.canvas[0] > 1000, JSON.stringify(s.canvas))))
  test('F-01: a link under a filter stays a link', sec('F01', s => eq(s.links, 1)))
  test('F-17: a border-image-width percentage resolves against the area with its outset, Chrome\'s 48px corner', sec('F17', s => eq(s.outset.join(), '48,48')))
  test('F-17: and against the border box with none, 40px', sec('F17', s => eq(s.none.join(), '40,40')))
  test('F-22: a square dashed outline is four dashed lines, corner to corner (25.5 to 184.5pt along the top)', sec('F22', s =>
    ok(s.length === 4 && s.every(l => l.startsWith('dashed,')) && s[0] === 'dashed,25.5,27.75,184.5,27.75', s.join(' | '))))
  if (font) {
    const nums = t => t.split(/[ |-]+/).filter(Boolean).map(Number)
    for (const [name, [, want]] of Object.entries(F24)) {
      test(`F-24: column rules (${name}) are drawn where Chrome draws them${want ? ', ' + want : ', none: one column has content'}`, sec('F24', s =>
        ok(nums(s[name]).length === nums(want).length && nums(s[name]).every((v, i) => Math.abs(v - nums(want)[i]) <= 0.5), s[name])))
    }
    test('F-24: a groove rule is shaded dark then light from its start side, as Chrome (116, 255 for 200)', sec('F24', s => eq(s.groove, '116,255')))
  }

  test('S2-12: an href the URL parser reads as a fragment stays an internal jump, and a blank one makes no link', sec('S212', s =>
    eq(JSON.stringify(s.links), JSON.stringify(['#total', '#total', '#total', '#total']))))
  test('S2-12: the host page\'s address never reaches the PDF', sec('S212', s => {
    const annots = readPdf(Buffer.from(s.pdf, 'base64')).getPage(1).annotations().filter(a => a.subtype === 'Link')
    eq(annots.map(a => a.dest ?? a.url).join(), 'GoTo,GoTo,GoTo,GoTo')
  }))
  test('S-08: a border-image fill draws a bounded number of tiles, each on its own page', sec('S08border', s => {
    ok(s.count <= 12000, `${s.count} border-image draws`)
    eq(s.offPage, 0)
  }))
  test('S-08: a capped background tiling still covers the whole box', sec('S08bg', s => {
    ok(s.count <= 2000, `${s.count} background draws`)
    ok(s.right >= 595.5 - 0.5 && s.bottom >= 825 - 0.5, `tiles end at ${s.right}, ${s.bottom}; the box at 595.5, 825`)
    eq(s.formats.join(), 'png')
    eq(String(s.pixel?.slice(0, 3)), '255,0,0')
  }))
  test('S-08: a tiny mask tile is one pattern fill that covers the box', sec('S08mask', s => {
    ok(s.draws < 100, `${s.draws} drawImage calls`)
    eq(s.farCorner, 255)
  }))
  test('S-08: a tiled border-image inside position:fixed does not abort the capture', sec('S08fixed', s =>
    ok(s > 0, 'fixed element drawn')))
  test('D-05: SVG fill and stroke in CSS Color 4 paint as the CSS box does', sec('D05', s => {
    eq(JSON.stringify(s.paths), JSON.stringify([{ fill: s.oklch }, { stroke: s.oklch }, { fill: s.lab }]))
  }))
  test('D-V02: a filtered or masked raster takes percentage and elliptical corners like the box', sec('DV02', s => {
    eq([s.circle, s.percent, s.elliptic, s.masked].join(), '0,0,255,0')
  }))
  test('D-V02: a filtered <img> with border-radius is clipped round', sec('DV02', s => eq([s.img, s.imgCenter].join(), '0,255')))
  test('H-01: quoted url() values with quotes, parentheses or spaces reach background, border-image and mask', sec('H01', s =>
    eq([s.bgSvg, s.bgParen, s.bgApos, s.borderImage > 0, s.mask].join(), '1,1,1,true,1')))
  test('H-01: an SVG gradient fill from a style attribute or a stylesheet paints as a gradient', sec('H01', s =>
    eq([s.svgStyle, s.svgClass, s.imgStyle].join(' | '), 'gradient | gradient | gradient')))
  if (font) test('H-01: @font-face URLs with spaces or parentheses load, and reach SVG text', sec('H01', s =>
    eq([s.fontSpace, s.fontParen, s.svgFontInlined].join(' | '), 'Hello | Hello | true')))
  test('S-10: a second export fetches an image again instead of reusing the first one', sec('S10', s =>
    eq([...s.first, ...s.second].join(' | '), '255,0,0 | 255,0,0 | 0,0,255 | 0,0,255')))
  if (font) test('S-10: an SVG gets its own template\'s @font-face, never an earlier one\'s', sec('S10', s => eq([s.ownFontFace, s.laterFontFace].join(), 'true,false')))
  test('S-11: filter, mask, conic, SVG and border-image rasters stay within 16 megapixels', sec('S11', s => {
    for (const k of ['filter', 'mask', 'conic', 'svgText']) ok(s[k].length && s[k].every(n => n > 15e6 && n <= 16e6), `${k}: ${s[k]} px`)
    ok(s.borderImage > 0 && s.borderImage <= 16e6, `border-image crop ${s.borderImage} px`)
  }))
  test('S-11: an SVG under 0.17pt tall still rasterizes', sec('S11', s => ok(s.sliver.length === 1 && s.sliver[0] > 0, `sliver ${s.sliver}`)))
  if (font) test('B-12: text in a child inline of an ellipsized block gets the ellipsis', sec('B12', s => {
    ok(s.direct.endsWith('…'), s.direct)
    eq([s.span, s.link].join(' | '), [s.direct, s.direct].join(' | '))
  }))
  test('B-18: a <use> of a sprite symbol in another svg draws the icon', sec('B18', s => eq(JSON.stringify(s.paths), '[[255,0,0]]')))
  test('B-18: an SVG whose shapes the vector walk drops is rasterized instead', sec('B18', s => eq(s.switched, 1)))
  test('B-V04: an SVG background with width and height tiles at that size', sec('BV04', s =>
    eq(`${s.sized.length} ${[...new Set(s.sized)]}`, '50 15x15')))
  test('B-V04: an SVG background with only a viewBox sizes like contain', sec('BV04', s => eq([...new Set(s.ratio)].join(), '150x75')))
  test('B-V05: a non-base64 data: URL holding a literal % is drawn, as an <img> and as a background', sec('BV05', s =>
    eq(`${JSON.stringify(s.img)} ${s.bg}`, '[[255,0,0]] 1')))
  if (font) test('B-V08: a break at a hard hyphen gets no second one', sec('BV08', s =>
    eq(s.hard.join(' '), 'state- of-the- art E- Mail- Adresse')))
  if (font) test('B-V08: a break hyphenation did not make gets no hyphen, one it made keeps it', sec('BV08', s => {
    eq(s.emergency[0], 'billing@')
    ok(s.dictionary.filter(t => t.endsWith('-')).length >= 2, s.dictionary.join(' '))
  }))
  if (font) test('D-06: transparent vertical, first-letter, first-line, marker and field text paints nothing', sec('D06', s =>
    eq(JSON.stringify(s), JSON.stringify({ horizontal: [], vertical: [], verticalFill: [], firstLetter: ['ello:0,0,255'],
      firstLine: ['two:0,0,0', 'three:0,0,0'], marker: ['item:0,0,0'], field: ['true|12|true'] }))))
  test('D-07: a box-decoration-break: clone block paints its url() background on every page fragment', sec('D07', s =>
    eq(JSON.stringify(s), '[[3],[3]]')))
  if (font) test('D-08: text-transform: capitalize reaches filtered and masked rasters', sec('D08', s => {
    for (const k of ['filter', 'mask']) ok(s[k].vsCapitalized === 0 && s[k].vsSource > 0, `${k}: ${JSON.stringify(s[k])}`)
  }))
  if (font) test('D-V03: an &nbsp; run, a narrow and an ideographic space keep their width', sec('DV03', s => {
    for (const k of ['nbspRun', 'narrow', 'ideographic']) ok(Math.abs(s[k][0] - s[k][1]) < 0.75, `${k}: Chrome ${s[k][0]}px, PDF ${s[k][1]}px`)
  }))
  if (font) test('D-V03: a lone no-break space stays in the drawn text', sec('DV03', s => eq(s.lone.join('|'), '10\u00a0kg and more')))
  test('D-17: a rounded multi-color border draws no zero-length curve at its square corners', sec('D17', s =>
    eq(`${s.paths > 0} ${s.degenerate}`, 'true 0')))
  if (font) test('D-18: list markers number as counter() does, with a period', sec('D18', s =>
    eq(s, 'XIV. 07. γ. ab. 0. 12.')))
  test('D-V07: filter and mask-image on one element both apply', sec('DV07', s => {
    ok(s.count === 1 && s.top > 150 && s.bottom < 60 && s.outside === 0, JSON.stringify(s))
  }))
  test('S-N04: border-image slices past the source crop the source, nothing more', sec('SN04', s =>
    eq(`${s.border.result} ${s.border.seen}`, '4 1,1,1,1', 'four corners, each the whole 1x1 source')))
  test('S-N04: a canvas past the 16 MP raster cap is not snapshotted', sec('SN04', s => eq(`[${s.canvas}]`, '[]')))
  test('S-N07: a box keeps 32 of its shadow layers', sec('SN07', s => eq(s.shadows, '20 x 32')))
  if (font) test('S-N07: each line draws 32 text-shadow layers and itself', sec('SN07', s => eq(s.text, `${3 * 32} + 3`)))
  test('S-N10: an export rasterizes at most 64 MP in all', sec('SN10', s =>
    ok(s.rasters.length >= 4 && sum(s.rasters) <= 64e6, `${s.rasters.length} rasters, ${sum(s.rasters)} px`)))
  test('S-N10: browser-decoded images draw from the same budget', sec('SN10', s =>
    ok(s.decoded.length === 4 && sum(s.decoded) <= 4e6, `${s.decoded.length} decodes, ${sum(s.decoded)} px`)))
  test('O-15: a border-image that fails to load leaves the CSS border, one that loads replaces it', sec('O15', s =>
    eq(`${s.missing > 0} ${s.loaded}`, 'true 0')))
  test('O-15: the template root paints its border-image', sec('O15', s => ok(s.root > 0, `${s.root} images`)))
  test('O-19: border-image-width: auto draws each slice at its own size', sec('O19', s => eq(`${s.image} ${s.gradient}`, '30x30 30x30')))
  if (font) test('O-20: markers write CSS counter styles and @counter-style rules as Chrome does', sec('O20', s =>
    eq(s.ltr, '<מב|. <א׳|. / 四二、 / * ) + ) / (xlii) (4000) / 42.')))
  if (font) test('O-20: in a right-to-left list the suffix goes left, and a Hebrew value is shaped right to left', sec('O20', s =>
    eq(s.rtl, '.7 / <מב. / 、四二 / (iii)')))
  if (font) test('O-20: counter() writes a @counter-style rule, and none writes nothing', sec('O20', s => eq(s.content, '+二|x')))
  if (font) test('O-20: a pad past 120 falls back, and the styles of an extends cycle extend decimal', sec('O20', s =>
    eq(s.edges, '7. / 11 / 21.')))
  if (font) test('O-20: a cross-origin stylesheet on the page leaves fromDOM markers drawing', sec('O20', s => eq(s.crossOrigin, 'α.')))
  if (font) test('O-16: a transparent block paints a colored ::first-letter', sec('O16', s => eq(JSON.stringify(s.letter), '["H:255,0,0"]')))
  if (font) test('O-16: a transparent block paints a colored ::first-line, and its ellipsis', sec('O16', s => {
    eq(JSON.stringify(s.line), '["one:255,0,0"]')
    eq(JSON.stringify(s.ellipsis), '["one t…:255,0,0"]')
  }))
  if (font) test('O-18: every line fragment of a wrapped inline gets its url() tiles', sec('O18', s => {
    eq(s.frags, 2, 'the span wraps onto two lines')
    ok(s.tiles.some(y => y < 30) && s.tiles.some(y => y >= 30), `tile tops ${[...new Set(s.tiles.map(Math.round))]}`)
  }))
  if (font) test('O-18: a no-repeat right image sits at the end of the strip, in the last fragment', sec('O18', s =>
    ok(s.right.length === 1 && s.right[0] >= 30, `image tops ${s.right}`)))
  if (font) test('O-18: a gradient spans the strip, not each fragment', sec('O18', s =>
    eq(s.gradients.map(w => Math.abs(w - s.strip) < 0.5).join(), 'true,true', `${s.gradients} vs ${s.strip}`)))
  if (font) test('O-22: a hyphenation break after an emergency break keeps its hyphen', sec('O22', s =>
    eq(s.missing, 'ex- / traordinary / billing@ex- / ample.com')))
  if (font) test('O-22: emergency breaks in a URL get no hyphen, and its first hyphenation break keeps one', sec('O22', s => {
    ok(!/com\/v-|ery\/lon-|g\/path\/-/.test(s.extra), s.extra)
    ok(/ https:\/\/\w+- \//.test(s.first), s.first)
  }))
  test('H2-04: a legacy rgb() or rgba() reads as Chrome computes it, clamped, with a % or exponent alpha', sec('H204', s =>
    eq(JSON.stringify(LEGACY.map(c => css.parseColorAlpha(c, true))), JSON.stringify(s.computed.map(c => css.parseColorAlpha(c, true))))))
  test('H2-04: an SVG fill with a percentage alpha paints at that alpha', sec('H204', s => eq(JSON.stringify(s.paths), JSON.stringify([[255, 0, 0, 128 / 255]]))))
  {
    const off = (a, b) => !a || a.some((v, i) => Math.abs(v - b[i]) > 1)
    test('B2-16: color() in every predefined space, and a `none` component, parse to the color Chrome paints', sec('B216', s => {
      const wrong = s.filter(k => off(css.parseColorAlpha(k.computed), k.chrome)).map(k => `${k.computed}: ${css.parseColorAlpha(k.computed)} vs Chrome ${k.chrome}`)
      eq(wrong.join(' | '), '')
    }))
    test('B2-16: a background in those colors is painted', sec('B216', s => eq(s.filter(k => off(k.fill, k.chrome)).map(k => `${k.c}: ${k.fill}`).join(' | '), '')))
  }
  if (font) {
    const fields = () => {
      const page = readPdf(Buffer.from(r.O204, 'base64')).getPage(1), d = page.doc
      const byName = Object.fromEntries(d.resolve(page.dict.get('Annots')).map(a => d.resolve(a)).map(a => [d.resolve(a.get('T')).str.toString('latin1'), a]))
      const values = (field, key) => [d.resolve(field.get(key))].flat().filter(v => v !== undefined).map(v => d.resolve(v)).map(v => v.str ? v.str.toString('latin1') : +v)
      const ap = field => d.stream(d.resolve(d.resolve(field.get('AP')).get('N'))).toString('latin1')
      // the rows' text, and those on the selection gray
      const rows = field => `${ap(field).match(/\bBT\b/g)?.length ?? 0} ${ap(field).match(/\b0\.808 g\b/g)?.length ?? 0}`
      return { ...byName, values, rows }
    }
    test('O2-04: a multi-select writes every chosen option\'s export value as /V and their indices as /I', sec('O204', () => {
      const { many, values } = fields()
      eq(JSON.stringify([values(many, 'V'), values(many, 'I')]), JSON.stringify([['A', 'c'], [0, 2]]))
    }))
    test('O2-04: a one-pick list box keeps its single /V and no /I', sec('O204', () => {
      const { one, values } = fields()
      eq(JSON.stringify([values(one, 'V'), values(one, 'I')]), JSON.stringify([['c'], []]))
    }))
    test('O2-04: the multi-select\'s appearance shows every chosen option, the one-pick box its one', sec('O204', () => {
      const { many, one, rows } = fields()
      eq(`${rows(many)} ${rows(one)}`, '3 2 3 1')
    }))
    test('S3-03: an id repeated in aria-labelledby is read once, and the name stays within 1,000 characters', sec('S303', s => {
      ok(s.repeated <= 1000, `name of ${s.repeated} characters`)
      eq(s.once, 'A B')
    }))
    test('S3-03: at most 32 aria-labelledby ids are read', sec('S303', s => eq(s.first, Array.from({ length: 32 }, (_, i) => 'l' + i).join(' '))))
    test('S3-03: a name from an attribute is capped too', sec('S303', s => eq(s.long, 1000)))
  }
  test('S3-04: past 32 background layers the rest are dropped, with one warning per export', sec('S304', s => {
    eq(s.urls, 64)
    eq(s.gradients, 32)
    eq(s.layerWarns, 1)
  }))
  test('S3-04: tile draws share one budget per export, past which a layer draws its tiles as one block', sec('S304', s => {
    ok(s.tiled <= 10000 + 200, `${s.tiled} image commands for 60 boxes of 2,000 tiles`)
    // every box still painted in full, the later ones by blocks
    ok(s.blocks > 0 && s.area >= 60 * 300 * 375 - 1, `${s.blocks} blocks, ${Math.round(s.area)} pt² drawn`)
  }))
  test('S3-V02: a mask JPEG whose header is past the image cap is skipped, with a warning', sec('S3V02', s => {
    // a mask none of whose layers paints leaves the element unmasked, as one image, as Chrome's print shows it
    eq(s.big, 1)
    ok(s.warns.some(w => /megapixels/.test(w)), JSON.stringify(s.warns))
  }))
  test('D3-02: one 3px threshold makes a thin double border solid on a box, a collapsed table and a column rule', sec('D302', s =>
    eq(JSON.stringify(s), JSON.stringify({ box: 1, table: 4, rule: 1 }))))
  if (font) test('C3-14 guard: a marker stays one text command', sec('C314', s => ok(JSON.stringify(s) === '["11.","x"]', JSON.stringify(s))))
  test('C3-16: a JPEG both a mask and its element\'s replay draw is charged its pixels once per export', sec('C316', s =>
    ok(s.mid.charged - s.tiny.charged === 2000 * 2000 - 8 * 8, JSON.stringify(s))))
  test('C3-16: a JPEG both a mask and its element\'s replay draw is decoded once per export', sec('C316', s => ok(s.mid.decodes === 1, JSON.stringify(s))))
  test('review: the image prefetch asks only for the background layers the walk draws', sec('prefetch', s => eq(s, 32)))
  if (font) test('review: a form field named title keeps its name', sec('fieldNames', s => ok(s.includes('title'), JSON.stringify(s))))
  test('review: a capture pass thrown away gives its tile draws back', sec('tileRefund', s => ok(s[0] === s[1] && s[1] > 5000, JSON.stringify(s))))
}
