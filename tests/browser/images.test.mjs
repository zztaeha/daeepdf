// Images in a real layout engine: where daeepdf draws them against Chrome's pixels, how they decode, and what they cost
import zlib from 'node:zlib'
import { browserUnavailable, devtools, hasTestFont, runSuitePage } from '../helpers/browser.mjs'
import { png as solidPng } from '../helpers/fontkit.mjs'
import { readPdf } from '../helpers/pdfread.mjs'

// Each color's bounding box [x0, y0, x1, y1] in CSS px from its cell's corner, cases side by side: Chrome's from one
// screenshot of all cells, daeepdf's from each case alone (paths, rects and lines by geometry, images by pixels)
const CELL = 300
const spot = i => ({ left: i % 3 * CELL, top: Math.floor(i / 3) * CELL })
const COLORS = `const COLORS = { red: (r, g, b) => r > 200 && g < 90 && b < 90, blue: (r, g, b) => b > 200 && r < 90 && g < 90, green: (r, g, b) => g > 100 && r < 90 && b < 90 }
const grow = (box, b) => box ? [Math.min(box[0], b[0]), Math.min(box[1], b[1]), Math.max(box[2], b[2]), Math.max(box[3], b[3])] : b
const pixelBoxes = (data, width, x0, y0, w, h, sx = 1, sy = 1, ox = 0, oy = 0) => {
  const out = {}
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) {
    const p = (y * width + x) * 4
    if (data[p + 3] < 128) continue
    for (const [name, is] of Object.entries(COLORS)) if (is(data[p], data[p + 1], data[p + 2])) out[name] = grow(out[name], [ox + (x - x0) * sx, oy + (y - y0) * sy, ox + (x - x0 + 1) * sx, oy + (y - y0 + 1) * sy])
  }
  return out
}
const named = c => Object.entries(COLORS).find(([, is]) => c && is(c[0], c[1], c[2]))?.[0]
const capturedBoxes = async commands => {
  const k = 96 / 72, out = {}
  const add = (name, b) => { if (name) out[name] = grow(out[name], b) }
  const walk = async (list, dy) => {
    for (const c of list) {
      if (c.type === 'form') await walk(c.commands, c.dy)
      else if (c.type === 'path') {
        const xs = c.ops.flatMap(s => s.args.filter((_, i) => i % 2 === 0)), ys = c.ops.flatMap(s => s.args.filter((_, i) => i % 2))
        add(named(c.fill), [Math.min(...xs), Math.min(...ys) + dy, Math.max(...xs), Math.max(...ys) + dy])
      } else if (c.type === 'rect') for (const color of [c.fill, c.stroke]) add(named(color), [c.x, c.y + dy, c.x + c.w, c.y + dy + c.h])
      else if (c.type === 'line') {
        const t = c.width / 2, flat = c.y1 === c.y2 ? 1 : 0
        add(named(c.color), [Math.min(c.x1, c.x2) - t * (1 - flat), Math.min(c.y1, c.y2) - t * flat + dy, Math.max(c.x1, c.x2) + t * (1 - flat), Math.max(c.y1, c.y2) + t * flat + dy])
      } else if (c.type === 'image') {
        const img = new Image()
        img.src = URL.createObjectURL(new Blob([c.src], { type: c.format === 'svg' ? 'image/svg+xml' : 'image/' + (c.format === 'jpg' ? 'jpeg' : 'png') }))
        await img.decode()
        const w = Math.max(1, Math.round(c.w * k)), h = Math.max(1, Math.round(c.h * k)), g = new OffscreenCanvas(w, h).getContext('2d')
        g.drawImage(img, 0, 0, w, h)
        for (const [name, b] of Object.entries(pixelBoxes(g.getImageData(0, 0, w, h).data, w, 0, 0, w, h, c.w / w, c.h / h, c.x, c.y + dy))) add(name, b)
      }
    }
  }
  await walk(commands.filter(c => c.page === 1), 0)
  return Object.fromEntries(Object.entries(out).map(([name, b]) => [name, b.map(v => v * k)]))
}`

// The two sides of each case, Chrome's and daeepdf's
async function compare(test, item, cases) {
  let shot = null
  try {
    const [{ data }] = await devtools(`<!doctype html><body style="margin:0">${Object.values(cases).map((html, i) =>
      `<div style="position:absolute;left:${spot(i).left}px;top:${spot(i).top}px;width:${CELL}px">${html}</div>`).join('')}`,
    [['Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width: 3 * CELL, height: Math.ceil(Object.keys(cases).length / 3) * CELL, scale: 1 } }]])
    shot = Buffer.from(data, 'base64')
  } catch (e) {
    test(`${item}: Chrome paints the cases`, () => { throw e })
    return null
  }
  return runSuitePage(test, { files: { 'shot.png': shot }, script: `${COLORS}
    const CELL = ${CELL}
    const bitmap = await createImageBitmap(await (await fetch('shot.png')).blob())
    const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')
    g.drawImage(bitmap, 0, 0)
    const { data, width } = g.getImageData(0, 0, bitmap.width, bitmap.height)
    const out = {}
    for (const [i, [name, html]] of Object.entries(${JSON.stringify(cases)}).entries()) {
      const { left, top } = (${spot.toString()})(i)
      out[name] = { chrome: pixelBoxes(data, width, left, top, ${CELL}, ${CELL}), ours: await capturedBoxes((await D.fromHTML(html, { size: 'A4' })).commands) }
    }
    return out` })
}

// Each color's box as Chrome paints it, to a px and a half
function sameBoxes({ chrome, ours }, colors = ['red']) {
  return colors.every(k => (chrome[k] === undefined) === (ours[k] === undefined) && (!chrome[k] || chrome[k].every((v, i) => Math.abs(v - ours[k][i]) <= 1.5)))
}
const shown = ({ chrome, ours }) => JSON.stringify({ chrome, ours: Object.fromEntries(Object.entries(ours).map(([k, b]) => [k, b.map(v => Math.round(v * 10) / 10)])) })

// A second preimage for `key` (`target`'s length and key, starting with `start`): 7 base-31 digits fix the linear hash,
// then a 16-byte window of moves keeping it (+t at j, -31t at j+1) is searched meet-in-the-middle
function secondPreimage(target, start, key) {
  const state = (b, n, h1 = 5381, h2 = 52711) => { for (let i = 0; i < n; i++) { h1 = Math.imul(h1, 33) ^ b[i]; h2 = (Math.imul(h2, 31) + b[i]) | 0 } return [h1, h2] }
  const pow31 = k => { let r = 1; for (let i = 0; i < k; i++) r = Math.imul(r, 31); return r >>> 0 }
  const inv = a => { let x = a; for (let i = 0; i < 5; i++) x = Math.imul(x, 2 - Math.imul(a, x)); return x >>> 0 }
  const L = target.length, W = 16, D = 7, base = 232, out = new Uint8Array(L)
  out.set(start)
  out.fill(0x41, start.length, L - W - D)
  out.fill(base, L - W)
  const [H1, H2] = state(target, L), [, a2] = state(out, L - W - D)
  let rest = Math.imul(a2, pow31(D + W))
  for (let j = 0; j < W; j++) rest = (rest + Math.imul(base, pow31(W - 1 - j))) | 0
  let R = Math.imul((H2 - rest) | 0, inv(pow31(W))) >>> 0
  for (let k = D - 1; k >= 0; k--) { out[L - W - D + k] = R % 31; R = Math.floor(R / 31) }
  const [b1] = state(out, L - W), inv33 = inv(33), byte = (tj, tprev) => base + tj - 31 * tprev
  for (let t7 = 0; t7 < 8; t7++) {
    const fwd = new Map()
    for (let v = 0; v < 8 ** 7; v++) {
      let h = b1, prev = 0
      for (let j = 0; j < 8; j++) { const tj = j < 7 ? (v >> (3 * j)) & 7 : t7; h = Math.imul(h, 33) ^ byte(tj, prev); prev = tj }
      fwd.set(h, v)
    }
    for (let v = 0; v < 8 ** 7; v++) {
      let h = H1
      for (let j = 15; j >= 8; j--) h = Math.imul(h ^ byte(j === 15 ? 0 : (v >> (3 * (j - 8))) & 7, j === 8 ? t7 : (v >> (3 * (j - 9))) & 7), inv33)
      const f = fwd.get(h)
      if (f === undefined) continue
      const t = [...Array.from({ length: 7 }, (_, j) => (f >> (3 * j)) & 7), t7, ...Array.from({ length: 7 }, (_, j) => (v >> (3 * j)) & 7), 0]
      for (let j = 0; j < W; j++) out[L - W + j] = byte(t[j], j ? t[j - 1] : 0)
      if (key(out) === key(target)) return out
    }
  }
  return null
}

// A PNG of w x h RGBA pixels from rgba(x, y), for images that aren't one color
function png(w, h, rgba) {
  const chunk = (type, data) => {
    const td = Buffer.concat([Buffer.from(type), data]), o = Buffer.alloc(8 + data.length + 4)
    o.writeUInt32BE(data.length); td.copy(o, 4); o.writeUInt32BE(zlib.crc32(td), 8 + data.length)
    return o
  }
  const rows = Buffer.from(Array.from({ length: h }, (_, y) => [0, ...Array.from({ length: w }, (_, x) => rgba(x, y)).flat()]).flat())
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(rows, { level: 1 })), chunk('IEND', Buffer.alloc(0))])
}

// path ops (m) a PDF writes in all: every page's stream, and each form XObject once
function pathOps(b64) {
  const doc = readPdf(Buffer.from(b64, 'base64'))
  const count = s => (s.match(/ m$/gm) ?? []).length
  let n = doc.getPage(1).forms().reduce((sum, f) => sum + count(f), 0)
  for (let p = 1; p <= doc.numPages; p++) n += count(doc.getPage(p).content())
  return n
}

// D-11: PNGs the native parser refuses and the browser shows: an Adler-32 broken under a valid CRC, a cut-off file
const goodPng = Buffer.from(solidPng(8, 8)), badAdlerPng = Buffer.from(goodPng), truncatedPng = goodPng.subarray(0, goodPng.length - 20)
badAdlerPng[badAdlerPng.length - 17] ^= 0xFF
badAdlerPng.writeUInt32BE(zlib.crc32(badAdlerPng.subarray(37, badAdlerPng.length - 16)), badAdlerPng.length - 16)

const SCRIPT = `
const HAS_FONT = ${hasTestFont()}
const cap = async html => (await D.fromHTML(html, { size: 'A4' })).commands
const svgs = cmds => cmds.filter(c => c.type === 'image' && c.format === 'svg')
const text = c => new TextDecoder().decode(c.src)
const pixels = async png => {
  const bmp = await createImageBitmap(new Blob([png], { type: 'image/png' }))
  const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height
  const x = c.getContext('2d'); x.drawImage(bmp, 0, 0)
  return x.getImageData(0, 0, c.width, c.height).data
}
// a lossless WebP of any declared size, the browser showing it, in a few dozen bytes (one-symbol prefix codes)
const vp8l = (w, h) => {
  const bits = [], put = (v, n) => { for (let i = 0; i < n; i++) bits.push((v >> i) & 1) }
  put(0x2f, 8); put(w - 1, 14); put(h - 1, 14); put(1, 1); put(0, 3); put(0, 3)
  for (const s of [102, 51, 204, 255]) { put(1, 1); put(0, 1); put(1, 1); put(s, 8) }
  put(1, 1); put(0, 3)
  const data = new Uint8Array(Math.ceil(bits.length / 8)), pad = data.length & 1
  bits.forEach((bit, i) => { data[i >> 3] |= bit << (i & 7) })
  const file = new Uint8Array(20 + data.length + pad), dv = new DataView(file.buffer)
  file.set([82, 73, 70, 70]); dv.setUint32(4, 12 + data.length + pad, true); file.set([87, 69, 66, 80, 86, 80, 56, 76], 8)
  dv.setUint32(16, data.length, true); file.set(data, 20)
  return 'data:image/webp;base64,' + toB64(file)
}
// a 100 x 100 canvas filled with color, as a data: URL of the type
const solid = (type, color) => {
  const c = Object.assign(document.createElement('canvas'), { width: 100, height: 100 }), g = c.getContext('2d')
  g.fillStyle = color
  g.fillRect(0, 0, 100, 100)
  return c.toDataURL(type)
}
const out = {}
const section = async (name, fn) => { try { out[name] = await fn() } catch (e) { out[name] = { error: String(e && e.stack || e) } } }

// S-N11: SVG text carries a subset of its template's font, never a whole file or a file that isn't one
await section('SN11', async () => {
  const face = (file, family) => '<style>@font-face{font-family:"' + family + '";src:url(' + file + ')}</style>'
  const labels = (family, n, label = () => 'a') => Array.from({ length: n }, (_, i) =>
    '<svg width="40" height="20"><text x="' + i + '" y="15" font-family="' + family + '">' + label(i) + '</text></svg>').join('')
  const bytes = cmds => cmds.reduce((k, c) => k + c.src.length, 0)
  const r = { nonFont: bytes(svgs(await cap(face('big.ttf', 'Big') + labels('Big', 4)))) }
  if (!HAS_FONT) return r
  const own = svgs(await cap(face('font.ttf', 'Sub') + labels('Sub', 4)))
  r.subset = { count: own.length, maxBytes: Math.max(...own.map(c => c.src.length)), faces: own.filter(c => text(c).includes('@font-face')).length }
  r.shared = new Set(svgs(await cap(face('font.ttf', 'Sub') + '<svg width="40" height="20"><text y="15" font-family="Sub">a</text></svg>'.repeat(4))).map(c => c.src)).size
  // the subset draws as the whole font does at a regular and a bold weight, each at its optical size
  const one = svgs(await cap(face('font.ttf', 'Sub Face') + '<svg width="160" height="60"><text y="28" font-size="24" font-family="Sub Face">Hamburgefonts</text>' +
    '<text y="54" font-size="20" font-weight="700" font-family="Sub Face">Bold 0123</text></svg>'))[0]
  const whole = 'url(data:font/ttf;base64,' + toB64(new Uint8Array(await (await fetch('font.ttf')).arrayBuffer())) + ')'
  const pair = [one, { ...one, src: new TextEncoder().encode(text(one).replace(/url\\(data:[^)]*\\)/g, whole)) }]
  const fallback = { ...one, src: new TextEncoder().encode(text(one).replace(/<style>.*<\\/style>/s, '')) }
  await D.rasterizeSVGs([...pair, fallback])
  const [a, b, c] = await Promise.all([...pair, fallback].map(x => pixels(x.src)))
  const diff = (p, q) => { let n = 0; for (let i = 0; i < p.length; i++) if (Math.abs(p[i] - q[i]) > 32) n++; return n }
  r.vsWhole = diff(a, b)
  r.vsFallback = diff(a, c)
  // 100 SVGs of about 1,000 glyphs each (140 kB of font apiece, before base64): past the 12 MB cap, about the last ten
  // fall back instead
  const dense = Array.from({ length: 1200 }, (_, i) => String.fromCharCode(0xA1 + i)).join('')
  const warns = [], warn = console.warn
  console.warn = (...a) => warns.push(a.join(' '))
  let many
  try { many = svgs(await cap(face('font.ttf', 'Sub') + labels('Sub', 100, () => dense))) } finally { console.warn = warn }
  r.cap = { count: many.length, withFont: many.filter(c => text(c).includes('@font-face')).length,
    fontBytes: many.reduce((k, c) => k + (text(c).match(/base64,[^)]*/g) ?? []).reduce((n, m) => n + m.length, 0), 0),
    warnings: warns.filter(w => w.includes('SVG text')).length }
  return r
})

// S-N13 (O-37): an SVG's references resolve through one set of ids, every kind reaching a target elsewhere in the page
await section('SN13', async () => {
  // querySelector calls while fromDOM, which walks this page's own realm, exports n <use> with a missing target
  const qs = Element.prototype.querySelector
  let calls = 0
  Element.prototype.querySelector = function (...a) { calls++; return qs.apply(this, a) }
  const lookups = async n => {
    const box = document.createElement('div')
    box.innerHTML = '<svg width="10" height="10"><rect id="r" width="5" height="5"/>' + '<use href="#nope"/>'.repeat(n) + '</svg>'
    document.body.appendChild(box)
    calls = 0
    try { await D.fromDOM(box, { size: 'A4' }) } finally { box.remove() }
    return calls
  }
  const r = {}
  try { r.lookups = [await lookups(1000), await lookups(4000)] } finally { Element.prototype.querySelector = qs }
  const marker = id => '<marker id="' + id + '" markerWidth="10" markerHeight="10" refX="5" refY="5" orient="auto"><path d="M0 0L10 5L0 10Z" fill="#f00"/></marker>'
  const sprite = '<svg width="0" height="0" style="position:absolute"><defs>' + marker('m') +
    '<linearGradient id="g"><stop offset="0" stop-color="#f00"/><stop offset="1" stop-color="#00f"/></linearGradient></defs></svg>'
  const svg = body => '<svg width="200" height="60" viewBox="0 0 200 60">' + body + '</svg>'
  const line = attrs => '<line x1="10" y1="30" x2="150" y2="30" stroke="#000" stroke-width="4" ' + attrs + '/>'
  // red pixels in an SVG's raster
  const red = async c => { await D.rasterizeSVGs([c]); const p = await pixels(c.src); let n = 0; for (let i = 0; i < p.length; i += 4) if (p[i] > 200 && p[i + 1] < 80 && p[i + 3] > 200) n++; return n }
  const arrow = await cap(sprite + svg(line('marker-end="url(#m)"')))
  r.spriteMarker = await Promise.all(svgs(arrow).map(async c => text(c).includes('<marker') && await red(c) > 0))
  r.spriteGradient = (await cap(sprite + svg('<rect x="10" y="10" width="150" height="40" fill="url(#g)"/>'))).filter(c => c.type === 'path').map(c => !!c.gradient)
  const css = svgs(await cap('<style>.arr{marker-end:url(#cm)}</style>' + svg('<defs>' + marker('cm') + '</defs>' + line('class="arr"'))))
  r.cssMarker = await Promise.all(css.map(async c => /<line[^>]*marker-end="url\\([^"]*#cm/.test(text(c)) && await red(c) > 0))
  return r
})

// O-23: an export fetches each image URL once, for its content, headers and footers alike
await section('O23', async () => {
  const real = window.fetch
  let n = 0
  window.fetch = (u, i) => { if (String(u).endsWith('logo.png')) n++; return real(u, i) }
  const r = {}
  try {
    const html = '<img src="logo.png" style="width:8px;height:8px"><img src="logo.png" style="width:8px;height:8px">' +
      '<div style="width:8px;height:8px;background:url(logo.png)"></div><div style="width:8px;height:8px;background:url(logo.png)"></div>'
    const drawn = imgs => imgs.filter(c => c.type === 'image').length
    r.one = [drawn(await cap(html)), n]
    n = 0
    const paged = await D.fromHTML(html + '<div style="height:2400px"></div>', { size: 'A4' }, {}, { header: () => '<img src="logo.png" style="width:8px;height:8px">' })
    r.chrome = [paged.pageCount, drawn(paged.commands), n]
  } finally { window.fetch = real }
  return r
})

// O-36: a skipped image says why, and a data: URL is not printed whole
await section('O36', async () => {
  const gif = 'R0lGODlhAQABAIAAAP8AAP///yH5BAAAAAAALAAAAAABAAEAAAICRAEAOw=='
  const srcs = {
    gif: 'data:image/gif;base64,' + gif,
    bigWebp: vp8l(8192, 8192),
    junkPng: 'data:image/png;base64,' + toB64(new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4, 5, 6, 7, 8])),
    missing: 'missing.png',
    longGif: 'data:image/gif;base64,' + gif + 'A'.repeat(20000),
  }
  const warned = {}
  for (const [name, src] of Object.entries(srcs)) {
    for (const [kind, html] of [['img', '<img style="width:40px;height:40px" src="' + src + '">'], ['bg', '<div style="width:40px;height:40px;background:url(&quot;' + src + '&quot;)"></div>']]) {
      const warns = [], warn = console.warn
      console.warn = (...a) => warns.push(a.join(' '))
      try { await cap(html) } finally { console.warn = warn }
      warned[name + '.' + kind] = warns
    }
  }
  return warned
})

// F-02: what an export charges its raster budget for a PNG and a WebP of its own, laid out once or twice
await section('F02', async () => {
  const charged = async (color, chrome) => {
    const raster = new D.RasterBudget(), start = raster.left
    const html = '<img src="' + solid('image/png', color) + '"><img src="' + solid('image/webp', color) + '"><div style="height:2000px"></div>'
    await D.fromHTML(html, { size: 'A4' }, {}, chrome, false, [], raster)
    return start - raster.left
  }
  // a header that grows past page 1 lays the content out a second time
  const grows = { header: page => page > 1 ? '<div style="height:40px">header</div>' : '' }
  // again: the same images as an export before it, whose decodes this one holds too
  return { once: await charged('#f00', {}), twice: await charged('#0f0', grows), again: await charged('#f00', {}) }
})

// F-08: the line an export prints once its raster budget is spent, here by a PNG
await section('F08', async () => {
  const warns = [], warn = console.warn
  console.warn = (...a) => warns.push(a.join(' '))
  try {
    await D.fromHTML('<img src="' + solid('image/png', '#000') + '">', { size: 'A4' }, {}, {}, false, [], Object.assign(new D.RasterBudget(), { left: 100 }))
  } finally { console.warn = warn }
  return warns.find(w => w.includes('budget is spent')) ?? null
})

// C-12: the pixels one export charges its raster budget for natively embedded 100 x 100 images, what it draws, and
// the warnings for any it skips
await section('C12', async () => {
  const png = solid('image/png', '#c33'), jpeg = solid('image/jpeg', '#c33')
  const img = src => '<img src="' + src + '" style="width:50px;height:50px">'
  const spent = async (html, left = 64e6) => {
    const b = Object.assign(new D.RasterBudget(), { left })
    const cmds = (await D.fromHTML(html, { size: 'A4' }, {}, {}, false, [], b)).commands
    return [left - b.left, cmds.filter(c => c.type === 'image' || c.type === 'raw-image').map(c => c.format ?? c.type)]
  }
  const warns = [], warn = console.warn
  console.warn = (...a) => warns.push(a.join(' '))
  const r = {}
  try {
    r.png = await spent(img(png) + img(png) + '<div style="width:50px;height:50px;background:url(' + png + ')"></div>')
    r.jpeg = await spent(img(jpeg))
    r.over = await spent(img(png), 5000)
  } finally { console.warn = warn }
  r.warns = warns.filter(w => w.includes('Image skipped')).length
  return r
})

// D-11: an image the native parser refuses is browser-decoded rather than dropped from the PDF
await section('D11', async () => {
  const c = document.createElement('canvas'); c.width = 16; c.height = 16
  const x = c.getContext('2d'); x.fillStyle = '#c00'; x.fillRect(0, 0, 16, 16)
  const jpg = new Uint8Array(await (await new Promise(r => c.toBlob(r, 'image/jpeg'))).arrayBuffer())
  // two stray bytes after APP0, which decoders skip
  const app0End = 4 + ((jpg[4] << 8) | jpg[5])
  const stray = new Uint8Array(jpg.length + 2); stray.set(jpg.subarray(0, app0End)); stray.set(jpg.subarray(app0End), app0End + 2)
  // image XObjects, not counting soft masks: an RGBA PNG writes its alpha as one
  const images = async uri => {
    const pdf = await D.renderHTMLtoPDF('<img style="width:40px;height:40px" src="' + uri + '">', { size: 'A4' }, { security: null })
    let text = ''; for (const b of pdf) text += String.fromCharCode(b)
    return text.split('/Subtype /Image').length - text.split('/SMask ').length
  }
  return {
    good: await images('data:image/png;base64,${goodPng.toString('base64')}'),
    badAdler: await images('data:image/png;base64,${badAdlerPng.toString('base64')}'),
    truncated: await images('data:image/png;base64,${truncatedPng.toString('base64')}'),
    jpegStray: await images('data:image/jpeg;base64,' + toB64(stray)),
  }
})

// S-07: a browser-decoded image past the pixel cap is refused unread, and a background sized from its header
await section('S07', async () => {
  const real = window.createImageBitmap
  let calls = 0
  window.createImageBitmap = (...a) => { calls++; return real.apply(window, a) }
  const run = async html => { calls = 0; const cmds = (await D.fromHTML(html, { size: 'A4' })).commands; return { calls, cmds } }
  try {
    const big = await run('<img style="width:40px;height:40px" src="' + vp8l(8192, 8192) + '">')
    const small = await run('<img style="width:40px;height:20px" src="' + vp8l(200, 100) + '">')
    const bg = await run('<div style="width:400px;height:200px;background:url(bg.png) no-repeat"></div>')
    return {
      big: { calls: big.calls, raw: big.cmds.filter(c => c.type === 'raw-image').length },
      small: { calls: small.calls, raw: small.cmds.filter(c => c.type === 'raw-image').map(c => [c.raw.width, c.raw.height]) },
      bg: { calls: bg.calls, size: bg.cmds.filter(c => c.type === 'image').map(c => [c.w, c.h]) },
    }
  } finally { window.createImageBitmap = real }
})

return out
`

export default async function ({ test, eq, ok, load }) {
  const why = browserUnavailable()
  if (why) { console.log(`  browser/images: skipped, ${why}`); return }
  // the pages are independent, so they run side by side, Chrome drawing each in a process of its own
  const jobs = []

  jobs.push((async () => {
    // S2-01: a drawing repeated on every page it spans, at 2 and 6 pages: the commands a capture holds (each form's
    // list once), the path ops its PDF writes, the tile blocks a tiled background makes, a clip-path's copied segments
    const r = await runSuitePage(test, { timeoutMs: 300000, script: `
      const pageH = 1122.5, out = {}
      const rects = Array.from({ length: 200 }, (_, i) => '<rect x="' + (i % 10) * 10 + '" y="' + i * 5 + '" width="8" height="4" fill="red"/>').join('')
      const svg = style => '<svg viewBox="0 0 100 1000" preserveAspectRatio="none" style="' + style + '">' + rects + '</svg>'
      const tile = Object.assign(document.createElement('canvas'), { width: 4, height: 4 })
      tile.getContext('2d').fillRect(0, 0, 2, 2)
      const cases = {
        tall: p => svg('display:block;width:700px;height:' + (p * pageH - 10) + 'px'),
        fixed: p => svg('position:fixed;top:0;left:0;width:200px;height:200px') + '<div style="height:' + (p * pageH - 10) + 'px"></div>',
        bg: p => '<div style="height:' + (p * pageH - 10) + 'px;background:url(' + tile.toDataURL() + ') 0 0/1px 1px"></div>',
      }
      const stored = commands => commands.length + [...new Set(commands.filter(c => c.type === 'form').map(c => c.commands))].reduce((n, l) => n + l.length, 0)
      for (const [name, html] of Object.entries(cases)) {
        out[name] = {}
        for (const p of [2, 6]) {
          const { commands, pageCount } = await D.fromHTML(html(p), { size: 'A4' })
          out[name][p] = {
            pageCount, stored: stored(commands), dys: commands.filter(c => c.type === 'form').map(c => [c.page, Math.round(c.dy)]),
            blocks: new Set(commands.filter(c => c.type === 'image' && c.format === 'svg').map(c => c.src)).size,
            pdf: name === 'bg' ? null : toB64(await D.renderHTMLtoPDF(html(p), { size: 'A4' }, { security: null })),
          }
        }
      }
      // a clip-path polygon of n points over p pages: the path segments its clips hold, and the pages clipped
      const clip = async (p, n) => {
        const pts = Array.from({ length: n }, (_, i) => (i % 2 ? 100 : 0) + '% ' + (100 * i / n).toFixed(4) + '%').join(',')
        const warns = [], warn = console.warn
        console.warn = m => warns.push(String(m))
        try {
          const { commands } = await D.fromHTML('<div style="height:' + (p * pageH - 10) + 'px;background:#c00;clip-path:polygon(' + pts + ')"></div>', { size: 'A4' })
          const clips = commands.filter(c => c.type === 'clip-push')
          return { segments: clips.reduce((sum, c) => sum + (c.path?.length ?? 0), 0), pages: new Set(clips.map(c => c.page)).size, warns: warns.length }
        } finally { console.warn = warn }
      }
      out.clipSmall = await clip(3, 300)
      out.clipLarge = await clip(60, 20000)
      return out` })
    if (r) {
      for (const name of ['tall', 'fixed']) {
        const [a, b] = [r[name][2], r[name][6]]
        test(`S2-01: a ${name} SVG of 200 shapes over 6 pages holds no more than over 2, plus a command a page`, () =>
          ok(a.pageCount === 2 && b.pageCount === 6 && b.stored - a.stored <= 2 * 4, JSON.stringify([a.stored, b.stored])))
        test(`S2-01: a ${name} SVG's PDF writes its shapes once, not once a page`, () => {
          const [pa, pb] = [pathOps(a.pdf), pathOps(b.pdf)]
          ok(pb - pa <= 4 && pb < 2 * 200 + 10, `path ops at 2 pages ${pa}, at 6 ${pb}`)
        })
      }
      test('S2-01: each page shows the tall SVG moved up by the pages above it', () =>
        ok(JSON.stringify(r.tall[6].dys) === JSON.stringify([[1, 0], [2, -842], [3, -1684], [4, -2527], [5, -3369], [6, -4211]]), JSON.stringify(r.tall[6].dys)))
      test('S2-01: a tiled background makes its block once, not once a page', () => ok(r.bg[2].blocks === 1 && r.bg[6].blocks === 1, JSON.stringify(r.bg)))
      test('S2-01: a clip-path over 3 pages still clips each to its path', () =>
        ok(r.clipSmall.segments === 3 * 300 && r.clipSmall.pages === 3 && !r.clipSmall.warns, JSON.stringify(r.clipSmall)))
      test('S2-01: past a million copied segments, a clip-path over 60 pages clips each page to its bounds', () =>
        ok(r.clipLarge.segments <= 1_000_000 && r.clipLarge.pages === 60 && r.clipLarge.warns === 1, JSON.stringify(r.clipLarge)))
    }
  })())

  jobs.push((async () => {
    // B2-03: transforms in an SVG whose viewBox doesn't start at 0 0, as vectors and on the raster path (a pattern
    // sends it there), against Chrome's own pixels: they pivot about the user-space origin, not the viewBox's corner
    const svg = (vb, body) => `<svg width="100" height="100" viewBox="${vb}" style="display:block">${body}</svg>`
    const pattern = '<defs><pattern id="p" width="4" height="4" patternUnits="userSpaceOnUse"><rect width="2" height="2" fill="blue"/></pattern></defs><rect x="-50" y="-50" width="8" height="8" fill="url(#p)"/>'
    const cases = {
      rotate: svg('-50 -50 100 100', '<rect width="40" height="10" fill="red" transform="rotate(90)"/>'),
      scale: svg('-50 -50 100 100', '<rect width="20" height="20" fill="red" transform="scale(2)"/>'),
      raster: svg('-50 -50 100 100', `${pattern}<rect width="40" height="10" fill="red" transform="rotate(90)"/>`),
      nested: '<svg width="200" height="100" viewBox="0 0 200 100" style="display:block"><svg x="100" width="100" height="100" viewBox="-50 -50 100 100"><rect width="40" height="10" fill="red" transform="rotate(90)"/></svg></svg>',
      cssOrigin: svg('-50 -50 100 100', '<rect width="40" height="10" fill="red" style="transform-origin:10px 10px;transform:rotate(90deg)"/>'),
      zeroViewBox: svg('0 0 100 100', '<rect x="50" y="50" width="40" height="10" fill="red" transform="rotate(90 50 50)"/>'),
    }
    const r = await compare(test, 'B2-03', cases)
    if (r) for (const [name, c] of Object.entries(r)) test(`B2-03: an SVG transform (${name}) lands where Chrome draws it`, () => ok(sameBoxes(c), shown(c)))
  })())

  jobs.push((async () => {
    // B2-04: sprite icons whose parts carry transforms, against Chrome's pixels: a display:none sprite, one under a
    // display:none parent, a laid-out one, a CSS transform:none over an attribute; ids unique, as all share one page
    const use = id => `<svg width="100" height="100" style="display:block"><use href="#${id}"/></svg>`
    const symbol = (id, body) => `<symbol id="${id}" viewBox="0 0 10 10">${body}</symbol>`
    const path = '<path transform="translate(5 0)" d="M0 0H5V10H0Z" fill="red"/>'
    const cases = {
      spriteNone: `<svg style="display:none">${symbol('s1', path)}</svg>${use('s1')}`,
      spriteGroup: `<svg style="display:none">${symbol('s2', `<g transform="translate(5 0)"><path d="M0 0H5V10H0Z" fill="red"/></g>`)}</svg>${use('s2')}`,
      spriteParentNone: `<div style="display:none"><svg>${symbol('s3', path)}</svg></div>${use('s3')}`,
      spriteShown: `<svg width="0" height="0" style="position:absolute">${symbol('s4', path)}</svg>${use('s4')}`,
      cssNone: '<svg width="100" height="100" style="display:block"><rect transform="translate(50 0)" style="transform:none" width="50" height="100" fill="red"/></svg>',
    }
    const r = await compare(test, 'B2-04', cases)
    if (r) for (const [name, c] of Object.entries(r)) test(`B2-04: a sprite icon's transform (${name}) draws where Chrome draws it`, () => ok(sameBoxes(c), shown(c)))
  })())

  jobs.push((async () => {
    // S2-09: JPEGs under a filter, which the replay decodes: how often the browser decodes an encoded image, and what
    // the export's budget is charged
    const r = await runSuitePage(test, { script: `
      const jpeg = (w, h) => { const c = Object.assign(document.createElement('canvas'), { width: w, height: h }); const g = c.getContext('2d'); g.fillStyle = '#c00'; g.fillRect(0, 0, w, h); return c.toDataURL('image/jpeg', 0.5) }
      // a 64x64 JPEG whose SOF0 header claims 8000x8000 (64 MP)
      const b = Uint8Array.from(atob(jpeg(64, 64).split(',')[1]), ch => ch.charCodeAt(0))
      const sof = b.findIndex((v, i) => v === 0xFF && b[i + 1] === 0xC0)
      b.set([8000 >> 8, 8000 & 255, 8000 >> 8, 8000 & 255], sof + 5)
      const huge = 'data:image/jpeg;base64,' + toB64(b)
      let decodes = 0
      const cib = window.createImageBitmap
      window.createImageBitmap = function (src, ...rest) { if (src instanceof Blob) decodes++; return cib.call(this, src, ...rest) }
      const capture = async imgs => {
        decodes = 0
        const raster = new D.RasterBudget(), before = raster.left
        const { commands } = await D.fromHTML('<div style="filter:blur(1px)">' + imgs + '</div>', { size: 'A4' }, {}, {}, false, [], raster)
        // the filtered raster's red pixels: the JPEG in it
        const bitmap = await cib(new Blob([commands.find(c => c.type === 'image').src], { type: 'image/png' }))
        const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')
        g.drawImage(bitmap, 0, 0)
        const d = g.getImageData(0, 0, bitmap.width, bitmap.height).data
        let red = 0
        for (let i = 0; i < d.length; i += 4) if (d[i] > 150 && d[i + 1] < 60 && d[i + 3] > 200) red++
        return { decodes, charged: before - raster.left, red }
      }
      const small = jpeg(64, 64)
      return {
        huge: await capture('<img src="' + huge + '" width="100" height="100">'),
        sizes: await capture([20, 30, 40, 50, 60].map(s => '<img src="' + small + '" width="' + s + '" height="' + s + '">').join('')),
        big: await capture('<img src="' + jpeg(2000, 2000) + '" width="50" height="50">'),
      }` })
    if (r) {
      test('S2-09: a JPEG claiming 64 MP under a filter is never decoded', () => ok(r.huge.decodes === 0, JSON.stringify(r.huge)))
      test('S2-09: a JPEG drawn at five sizes under a filter is decoded once', () => ok(r.sizes.decodes === 1, JSON.stringify(r.sizes)))
      test('S2-09: a 2000x2000 JPEG drawn at 50px under a filter is charged its 4 MP', () => ok(r.big.charged >= 4_000_000, JSON.stringify(r.big)))
      test('S2-09: and still drawn in the raster', () => ok(r.big.red > 1000 && r.sizes.red > 1000, JSON.stringify([r.big, r.sizes])))
    }
  })())

  if (hasTestFont()) jobs.push((async () => {
    // S2-10: a wavy underline on nowrap lines letter-spaced to Chrome's ceiling (49,152 pt) under a filter or a mask:
    // the cubics the replay draws a line, and the writer's for the same line unfiltered
    const style = '<style>@font-face{font-family:T;src:url(font.ttf)} p{margin:0;font:8px T;white-space:nowrap;text-decoration:underline wavy red;letter-spacing:100000px}</style>'
    const r = await runSuitePage(test, { script: `
      let cubics = 0
      const bezier = Path2D.prototype.bezierCurveTo
      Path2D.prototype.bezierCurveTo = function (...a) { cubics++; return bezier.apply(this, a) }
      const out = {}
      for (const [name, effect] of Object.entries({ filter: 'filter:brightness(1)', mask: 'mask-image:linear-gradient(#000,#000)' })) {
        cubics = 0
        const { commands } = await D.fromHTML(${JSON.stringify(style)} + '<div style="' + effect + '"><p>ab</p><p>cd</p></div>', { size: 'Letter' })
        // the raster's red: the wave drawn
        const src = commands.find(c => c.type === 'image')?.src
        let red = 0
        if (src?.length) {
          const bitmap = await createImageBitmap(new Blob([src], { type: 'image/png' }))
          const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')
          g.drawImage(bitmap, 0, 0)
          const d = g.getImageData(0, 0, bitmap.width, bitmap.height).data
          for (let i = 0; i < d.length; i += 4) if (d[i] > 150 && d[i + 1] < 90 && d[i + 3] > 100) red++
        }
        out[name] = { perLine: cubics / 2, red }
      }
      out.pdf = toB64(await D.renderHTMLtoPDF(${JSON.stringify(style)} + '<p>ab</p>', { size: 'Letter' }, { security: null }))
      return out` })
    if (r) {
      const written = readPdf(Buffer.from(r.pdf, 'base64')).getPage(1).content().split('\n').filter(l => / c$/.test(l)).length
      for (const name of ['filter', 'mask']) {
        test(`S2-10: under a ${name}, a line's wave draws the writer's bumps over the page, not 32,768`, () =>
          ok(written > 150 && r[name].perLine === written, `replay ${r[name].perLine} a line, writer ${written}`))
      }
      test('S2-10: and the masked raster still shows the wave', () => ok(r.mask.red > 100, JSON.stringify(r.mask)))
    }
  })())

  jobs.push((async () => {
    // S2-13: one party's 64x64 blue logo, and another's 8x8 red PNG crafted (bytes after IEND) to share its length and
    // src's content key. While either capture is alive, the other export must still draw its own image.
    const { contentKey } = await load('src/capture/images.ts')
    const logo = png(64, 64, (x, y) => [(x * 7 + y * 13) % 17, 0, 255, 255])
    const crafted = secondPreimage(new Uint8Array(logo), solidPng(8, 8, [255, 0, 0, 255]), contentKey)
    test('S2-13: the crafted PNG shares the logo\'s key', () => ok(crafted && contentKey(crafted) === contentKey(logo) && !logo.equals(Buffer.from(crafted))))
    // a page each way round, the first capture held while the second exports: the second's width there, and in its PDF
    const exportAfter = (first, second) => crafted && runSuitePage(test, { files: { 'logo.png': { body: logo, type: 'image/png' }, 'crafted.png': { body: Buffer.from(crafted), type: 'image/png' } }, script: `
      const sizes = { 'logo.png': 64, 'crafted.png': 8 }, img = name => '<img src="' + name + '" width="' + sizes[name] + '" height="' + sizes[name] + '">'
      const held = await D.fromHTML(img('${first}'), { size: 'A4' })
      const pdf = new TextDecoder('latin1').decode(await D.renderHTMLtoPDF(img('${second}'), { size: 'A4' }, { security: null }))
      const capture = (await D.fromHTML(img('${second}'), { size: 'A4' })).commands.find(c => c.type === 'image').src[19]
      return { capture, pdf: [...pdf.matchAll(/\\/Subtype \\/Image \\/Width (\\d+)/g)].map(m => +m[1]), held: held.commands.length }` })
    const [logoAfter, craftedAfter] = [await exportAfter('crafted.png', 'logo.png'), await exportAfter('logo.png', 'crafted.png')]
    const drawn = (r, w) => r.capture === w && r.pdf.length > 0 && r.pdf.every(v => v === w)
    if (logoAfter) test('S2-13: with the crafted capture alive, the logo\'s export draws the logo', () => ok(drawn(logoAfter, 64), JSON.stringify(logoAfter)))
    if (craftedAfter) test('S2-13: with the logo\'s capture alive, the crafted export draws its own image', () => ok(drawn(craftedAfter, 8), JSON.stringify(craftedAfter)))
  })())

  jobs.push((async () => {
    // B2-08: an inline <svg> styled as a box (padding, border, background, a badge's border-radius) against Chrome's
    // own pixels, and the same box on a wrapping div; the background clipped to the padding box, where Chrome shows it
    const icon = (size, rect) => `<svg width="${size}" height="${size}" viewBox="0 0 10 10" style="display:block;STYLE">${rect}</svg>`
    const boxed = 'background:blue padding-box;padding:10px;border:5px solid rgb(0,160,0)'
    const cases = {
      boxed: icon(100, '<rect width="10" height="10" fill="red"/>').replace('STYLE', boxed),
      badge: icon(40, '<rect x="2" y="2" width="6" height="6" fill="red"/>').replace('STYLE', 'background:blue;border-radius:50%;padding:12px'),
      raster: icon(100, '<rect width="10" height="10" fill="red" style="filter:none" mask="url(#none)"/>').replace('STYLE', boxed),
      control: `<div style="display:inline-block;${boxed}">${icon(100, '<rect width="10" height="10" fill="red"/>').replace('STYLE', '')}</div>`,
    }
    const r = await compare(test, 'B2-08', cases)
    if (r) for (const [name, c] of Object.entries(r)) test(`B2-08: an <svg>'s own box (${name}) paints as Chrome paints it`, () => ok(sameBoxes(c, ['red', 'blue', 'green']), shown(c)))

    // a badge its drawing fills: Chrome trims the drawing to the content box's curve unless the svg's overflow is
    // visible. Its red px, and daeepdf's under an identity mask, whose raster draws the clips the PDF has
    for (const overflow of ['hidden', 'visible']) {
      const badge = `<svg width="40" height="40" viewBox="0 0 10 10" style="display:block;border-radius:50%;padding:12px;overflow:${overflow}"><rect width="10" height="10" fill="red"/></svg>`
      let shot = null
      try {
        shot = Buffer.from((await devtools(`<!doctype html><body style="margin:0">${badge}`,
          [['Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 100, height: 100, scale: 1 } }]]))[0].data, 'base64')
      } catch (e) { test('B2-08: Chrome paints the badge', () => { throw e }) }
      const red = shot && await runSuitePage(test, { files: { 'shot.png': shot }, script: `
        const redOf = async (blob, scale = 1) => {
          const bitmap = await createImageBitmap(blob), g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')
          g.drawImage(bitmap, 0, 0)
          const d = g.getImageData(0, 0, bitmap.width, bitmap.height).data
          let n = 0
          for (let i = 0; i < d.length; i += 4) if (d[i] > 200 && d[i + 1] < 90 && d[i + 2] < 90 && d[i + 3] > 128) n++
          return n / scale
        }
        const img = (await D.fromHTML('<div style="mask-image:linear-gradient(#000,#000);width:64px">' + ${JSON.stringify(badge)} + '</div>', { size: 'A4' })).commands.find(c => c.type === 'image')
        const bitmap = await createImageBitmap(new Blob([img.src], { type: 'image/png' }))
        const k = bitmap.width / (img.w * 96 / 72)
        return { chrome: await redOf(await (await fetch('shot.png')).blob()), ours: Math.round(await redOf(new Blob([img.src], { type: 'image/png' }), k * k)) }` })
      if (red) test(`B2-08: a badge's drawing (overflow ${overflow}) is trimmed to its content box's curve as Chrome trims it`, () =>
        ok(Math.abs(red.ours - red.chrome) <= Math.max(60, red.chrome * 0.04), JSON.stringify(red)))
    }
  })())

  jobs.push((async () => {
    // B2-15: image-set() forms against Chrome's pixels, a red 40px PNG at 1x and an 80 or 120px one at 2x or 3x: Chrome
    // on a 1x screen draws the 1x, daeepdf the highest at its pixels over its resolution, so the same 40px square
    const red = n => 'data:image/png;base64,' + Buffer.from(solidPng(n, n, [255, 0, 0, 255])).toString('base64')
    const box = bg => `<div style="width:100px;height:100px;background:${bg} no-repeat"></div>`
    const cases = {
      set: box(`image-set(url(${red(40)}) 1x, url(${red(80)}) 2x)`),
      webkit: box(`-webkit-image-set(url(${red(40)}) 1x, url(${red(80)}) 2x)`),
      strings: box(`image-set('${red(40)}' 1x, '${red(80)}' 192dpi)`),
      first: box(`image-set(url(${red(80)}) 2x, url(${red(40)}) 1x)`),
      typed: box(`image-set(url(${red(40)}) 1x type('image/png'), url(${red(120)}) 3x)`),
      control: box(`url(${red(40)})`),
    }
    const r = await compare(test, 'B2-15', cases)
    if (r) for (const [name, c] of Object.entries(r)) test(`B2-15: an image-set() background (${name}) draws where Chrome draws it`, () => ok(sameBoxes(c), shown(c)))
    // the image each draws (its PNG's width), and the warnings for a layer nothing paints
    const w = await runSuitePage(test, { script: `
      const widths = {}
      for (const [name, html] of Object.entries(${JSON.stringify(cases)})) {
        const src = (await D.fromHTML(html, { size: 'A4' })).commands.find(c => c.type === 'image')?.src
        widths[name] = src ? new DataView(src.buffer, src.byteOffset).getUint32(16) : null
      }
      const warns = {}, warn = console.warn
      for (const bg of ['image-set(linear-gradient(red, blue) 1x)', 'paint(nothing)', 'linear-gradient(red, blue)', 'image-set(url(${red(40)}) 1x)']) {
        const seen = []
        console.warn = (...a) => seen.push(a.join(' '))
        try { await D.fromHTML('<div style="width:100px;height:100px;background-image:' + bg + '"></div>', { size: 'A4' }) } finally { console.warn = warn }
        const d = document.body.appendChild(document.createElement('div'))
        d.style.backgroundImage = bg
        warns[bg.slice(0, 20)] = { computed: getComputedStyle(d).backgroundImage.slice(0, 20), seen: seen.filter(m => /background-image/.test(m)).length }
        d.remove()
      }
      return { widths, warns }` })
    if (w) {
      test('B2-15: each image-set() draws its highest resolution', () =>
        ok(JSON.stringify(w.widths) === JSON.stringify({ set: 80, webkit: 80, strings: 80, first: 80, typed: 120, control: 40 }), JSON.stringify(w.widths)))
      test('B2-15: a layer nothing paints warns, a gradient or an image-set() doesn\'t', () =>
        ok(JSON.stringify(Object.values(w.warns).map(v => v.seen)) === '[1,1,0,0]' && Object.values(w.warns).every(v => v.computed !== 'none'), JSON.stringify(w.warns)))
    }
  })())

  jobs.push((async () => {
    // B2-V01: a mirrored image (left half red, right half blue) under a filter or a mask, against Chrome's pixels; an
    // unmirrored one as the control
    const pic = 'data:image/png;base64,' + png(40, 20, x => x < 20 ? [255, 0, 0, 255] : [0, 0, 255, 255]).toString('base64')
    const img = (effect, transform) => `<div style="${effect};width:100px;padding:10px"><img src="${pic}" width="80" height="40" style="display:block;transform:${transform}"></div>`
    const cases = {
      filterX: img('filter:brightness(1)', 'scaleX(-1)'),
      maskX: img('mask-image:linear-gradient(#000,#000)', 'scaleX(-1)'),
      filterY: img('filter:brightness(1)', 'scaleY(-1) rotate(180deg)'),
      maskXY: img('mask-image:linear-gradient(#000,#000)', 'scale(-1,-1)'),
      filterNone: img('filter:brightness(1)', 'none'),
    }
    const r = await compare(test, 'B2-V01', cases)
    if (r) for (const [name, c] of Object.entries(r)) test(`B2-V01: an image (${name}) draws the way round Chrome draws it`, () => ok(sameBoxes(c, ['red', 'blue']), shown(c)))
  })())

  jobs.push((async () => {
    // B2-V09: a header banner under a filter or a mask, alike on every page: the pixels charged at 1 page and at 8, the
    // image arrays it draws, and the pages that show it, also on a budget of three banners
    const r = await runSuitePage(test, { script: `
      const out = {}
      for (const [name, effect] of Object.entries({ filter: 'filter:drop-shadow(2px 2px 2px #000)', mask: 'mask-image:linear-gradient(#000,transparent)' })) {
        const header = () => '<div style="' + effect + ';height:60px;background:red"></div>'
        const pages = async (n, left) => {
          const raster = new D.RasterBudget()
          if (left) raster.left = left
          const before = raster.left
          const { commands, pageCount } = await D.fromHTML('<div style="height:' + n * 1000 + 'px"></div>', { size: 'A4' }, {}, { header }, false, [], raster)
          const images = commands.filter(c => c.type === 'image')
          return { pageCount, shown: new Set(images.map(c => c.page)).size, arrays: new Set(images.map(c => c.src)).size, charged: before - raster.left }
        }
        const one = await pages(1)
        out[name] = { one, many: await pages(8), tight: await pages(8, 3 * one.charged) }
      }
      return out` })
    if (r) {
      for (const [name, { one, many, tight }] of Object.entries(r)) {
        test(`B2-V09: a ${name}ed header is one image on every page, charged once`, () =>
          ok(many.pageCount > 5 && many.shown === many.pageCount && many.arrays === 1 && one.charged > 0 && many.charged === one.charged, JSON.stringify({ one, many })))
        test(`B2-V09: and on a budget of three ${name}ed banners, every page still shows it`, () => ok(tight.shown === tight.pageCount, JSON.stringify(tight)))
      }
    }
  })())

  jobs.push((async () => {
    // H2-03 (D2-05, D2-V01): SVG sizes against Chrome's pixels: backgrounds in absolute units or a compact viewBox;
    // masks and a border image (sliced in px) whose SVG has only a viewBox, which CSS fits to the box, not to 300 x 150
    const svg = (attrs, body) => `url('data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" ${attrs}>${body}</svg>`)}')`
    const fill = '<rect width="100%" height="100%" fill="red"/>'
    const bg = (w, h, image) => `<div style="width:${w}px;height:${h}px;background:${image} no-repeat"></div>`
    const cases = {
      mm: bg(280, 140, svg('width="20mm" height="10mm" viewBox="0 0 20 10"', fill)),
      pt: bg(280, 140, svg('width="60pt" height="30pt" viewBox="0 0 60 30"', fill)),
      inch: bg(280, 140, svg('width="1in" height="0.5in" viewBox="0 0 2 1"', fill)),
      mmNoViewBox: bg(280, 140, svg('width="20mm" height="10mm"', fill)),
      compactViewBox: bg(280, 280, svg('viewBox="-10-10 100 50"', '<rect x="-10" y="-10" width="100" height="50" fill="red"/>')),
      px: bg(280, 140, svg('width="80" height="40"', fill)),
      maskRepeat: `<div style="width:280px;height:140px;background:red;mask-image:${svg('viewBox="0 0 20 10"', '<circle cx="10" cy="5" r="5"/>')}"></div>`,
      maskWidth: `<div style="width:280px;height:140px;background:red;mask:${svg('viewBox="0 0 24 24"', '<rect width="24" height="24"/>')} 0 0 / 50px auto no-repeat"></div>`,
      border: `<div style="width:60px;height:60px;border:30px solid transparent;border-image:${svg('viewBox="0 0 3 3"', '<rect width="0.5" height="0.5" fill="red"/>')} 40"></div>`,
    }
    const r = await compare(test, 'H2-03', cases)
    if (r) for (const [name, c] of Object.entries(r)) test(`H2-03: an SVG image (${name}) is the size Chrome gives it`, () => ok(sameBoxes(c), shown(c)))
  })())

  if (hasTestFont()) jobs.push((async () => {
    // H2-13 (D2-09, O2-12): filtered text drawn from a subset of its font: with a fontMap style of 'regular'; and 100
    // texts of ~1,200 distinct glyphs (~125 kB of subset each), just past what one capture's 12 MB font cap holds
    const font = '<style>@font-face{font-family:T;src:url(font.ttf)}</style>'
    const r = await runSuitePage(test, { script: `
      const inkOf = async src => {
        if (!src?.length) return 0
        const bitmap = await createImageBitmap(new Blob([src], { type: 'image/png' })), g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')
        g.drawImage(bitmap, 0, 0)
        const d = g.getImageData(0, 0, bitmap.width, bitmap.height).data
        let n = 0
        for (let i = 3; i < d.length; i += 4) if (d[i] > 128) n++
        return n
      }
      const out = { ink: {} }
      for (const style of ['normal', 'regular']) {
        const { commands } = await D.fromHTML(${JSON.stringify(font)} + '<p style="filter:brightness(1);font:24px T;margin:0">HELLO</p>', { size: 'A4' }, { T: { name: 'T', style, weight: 400 } })
        out.ink[style] = await inkOf(commands.find(c => c.type === 'image')?.src)
      }
      let bytes = 0
      const Face = FontFace, warn = console.warn, warns = []
      window.FontFace = function (family, src, descriptors) { bytes += src.byteLength; return new Face(family, src, descriptors) }
      console.warn = (...a) => warns.push(a.join(' '))
      try {
        const dense = Array.from({ length: 1200 }, (_, i) => String.fromCharCode(0xA1 + i)).join('')
        const texts = Array.from({ length: 100 }, (_, i) => '<p style="filter:brightness(1);font:2px T;margin:0">' + dense.slice(0, i) + dense.slice(i + 1) + '</p>').join('')
        const images = (await D.fromHTML(${JSON.stringify(font)} + texts, { size: 'A4' })).commands.filter(c => c.type === 'image')
        out.many = { images: images.length, lastInk: await inkOf(images.at(-1)?.src) }
      } finally { window.FontFace = Face; console.warn = warn }
      out.many.mb = Math.round(bytes / 1048576 * 10) / 10
      out.many.warnings = warns.filter(w => /fallback font/.test(w)).length
      return out` })
    if (r) {
      test('H2-13: text under a filter draws with a fontMap style of \'regular\' as with \'normal\'', () => ok(r.ink.normal > 100 && r.ink.regular === r.ink.normal, JSON.stringify(r.ink)))
      test('H2-13: one capture\'s raster text fonts stop at the cap, said once', () => ok(r.many.mb <= 12 && r.many.warnings === 1, JSON.stringify(r.many)))
      test('H2-13: and text past it still draws, in a fallback font', () => ok(r.many.images === 100 && r.many.lastInk > 0, JSON.stringify(r.many)))
    }
  })())

  // Fonts in SVG text, references across SVGs, fetches, skipped and damaged images and what images cost, on one page
  jobs.push((async () => {
    const r = await runSuitePage(test, { script: SCRIPT, timeoutMs: 180000,
      files: { 'big.ttf': Buffer.alloc(4 << 20, 65), 'logo.png': Buffer.from(solidPng(8, 8)), 'bg.png': Buffer.from(solidPng(300, 150)) } })
    if (!r) return
    const sec = (name, fn) => () => { if (r[name]?.error) throw new Error(r[name].error.split('\n')[0]); fn(r[name]) }

    test('S-N11: a large file named as the font is not copied into each SVG', sec('SN11', s =>
      ok(s.nonFont < 1e6, `${s.nonFont} bytes in 4 SVGs`)))
    if (hasTestFont()) {
      test('S-N11: each SVG carries a subset of the template font, not the whole file', sec('SN11', s => {
        eq(`${s.subset.count} ${s.subset.faces}`, '4 4')
        ok(s.subset.maxBytes < 20000, `${s.subset.maxBytes} bytes in one SVG`)
      }))
      test('S-N11: identical SVGs share one array', sec('SN11', s => eq(s.shared, 1)))
      // an instance rounds its outlines and advances to whole font units, so edge pixels of both lines (each at its
      // optical size) may shade differently
      test('S-N11: SVG text drawn with the subset matches the whole font', sec('SN11', s =>
        ok(s.vsWhole < 120 && s.vsFallback > 1000, `${s.vsWhole} values differ from the whole font, ${s.vsFallback} from the fallback`)))
      test('S-N11: one capture inlines at most 16 MB of font into SVG text, and says so once', sec('SN11', s => {
        ok(s.cap.count === 100 && s.cap.withFont > 50 && s.cap.withFont < 100, JSON.stringify(s.cap))
        ok(s.cap.fontBytes <= 16 << 20, `${s.cap.fontBytes} bytes of font`)
        eq(s.cap.warnings, 1)
      }))
    }
    test('S-N13: a <use> whose target is missing costs no scan of the clone', sec('SN13', s => {
      const [small, large] = s.lookups
      ok(large <= small + 2 && large < 50, `${small} querySelector calls for 1,000 <use>, ${large} for 4,000`)
    }))
    test('O-37: a marker-end whose <marker> sits in a sprite SVG draws its arrowhead', sec('SN13', s => eq(JSON.stringify(s.spriteMarker), '[true]')))
    test('O-37: a fill whose gradient sits in a sprite SVG paints the gradient', sec('SN13', s => eq(JSON.stringify(s.spriteGradient), '[true]')))
    test('O-37: a marker-end set from the stylesheet survives serialization', sec('SN13', s => eq(JSON.stringify(s.cssMarker), '[true]')))
    test('O-23: one export fetches an image URL once for two <img> and two backgrounds', sec('O23', s => eq(s.one.join(), '4,1')))
    test('O-23: a header on every page shares the export\'s one fetch', sec('O23', s => eq(s.chrome.join(), '3,7,1')))
    test('O-36: an <img> or background skipped for its format, size, bytes or fetch says which, in one line', sec('O36', s => {
      const reason = w => w.match(/skipped – (.*?): /)?.[1] ?? ''
      for (const kind of ['img', 'bg']) {
        const reasons = ['gif', 'bigWebp', 'junkPng', 'missing'].map(k => { eq(s[k + '.' + kind].length, 1, k + '.' + kind); return reason(s[k + '.' + kind][0]) })
        eq(new Set(reasons).size, 4, reasons.join(' | '))
      }
    }))
    test('O-36: a large data: URL is cut short in the warning', sec('O36', s => {
      for (const w of Object.values(s).flat()) ok(w.length <= 200, `${w.length} chars: ${w.slice(0, 80)}`)
    }))
    test('F-02: one layout pass charges a 100x100 PNG and WebP their pixels', sec('F02', s => eq(s.once, 20000)))
    test('F-02: a second layout pass still charges what the first decoded and keeps', sec('F02', s => eq(s.twice, 20000)))
    test('F-02: an export charges decodes an earlier export made and it reuses', sec('F02', s => eq(s.again, 20000)))
    test('F-08: the budget-spent warning names the PNG images it skips', sec('F08', s => ok(/PNG/.test(s), String(s))))
    test('C-12: a natively embedded PNG is charged its pixels once per export; a JPEG, passed through, is not', sec('C12', ({ png, jpeg }) => {
      eq(JSON.stringify(png), JSON.stringify([10000, ['png', 'png', 'png']]))
      eq(JSON.stringify(jpeg), JSON.stringify([0, ['jpg']]))
    }))
    test('C-12: a PNG past the export\'s raster budget is skipped, with a warning', sec('C12', ({ over, warns }) => {
      eq(JSON.stringify(over), JSON.stringify([0, []]))
      eq(warns, 1)
    }))
    test('D-11: PNGs and JPEGs the native parser refuses are browser-decoded, not dropped', sec('D11', s =>
      eq(JSON.stringify(s), JSON.stringify({ good: 1, badAdler: 1, truncated: 1, jpegStray: 1 }))))
    test('S-07: a browser-decoded image past the pixel cap is refused before any decode', sec('S07', s =>
      eq(JSON.stringify(s.big), JSON.stringify({ calls: 0, raw: 0 }))))
    test('S-07: one under the cap still decodes', sec('S07', s => eq(JSON.stringify(s.small), JSON.stringify({ calls: 1, raw: [[200, 100]] }))))
    test('S-07: a background image is sized from its header, not decoded', sec('S07', s =>
      eq(JSON.stringify(s.bg), JSON.stringify({ calls: 0, size: [[225, 112.5]] }))))
  })())
  await Promise.all(jobs)
}
