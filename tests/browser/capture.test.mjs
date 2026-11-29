// Capture in headless Chrome: fixed elements, clipping, containment, generated content, backgrounds and load waits
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
import zlib from 'node:zlib'
import { browserUnavailable, devtools, hasTestFont, runPage, runSuitePage } from '../helpers/browser.mjs'
import { png } from '../helpers/fontkit.mjs'
import { FONT, ROOT } from '../helpers/fixtures.mjs'
import { readPdf } from '../helpers/pdfread.mjs'
import { POPPLER, VERAPDF, pngRgb, poppler, raster, verapdf } from '../helpers/tools.mjs'

const T14 = '<style>@font-face{font-family:T;src:url(font.ttf)}body{margin:0;font:14px T}</style>'
const T16 = '<style>@font-face{font-family:T;src:url(font.ttf)}body{margin:0;font:16px T}</style>'
const doc = body => `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${body}</body></html>`
const head = style => '<!doctype html><html><head><meta charset="utf-8"><style>@font-face{font-family:T;src:url(font.ttf)}' +
  `body{margin:0;font:16px/24px T}${style}</style></head><body>`
const latin1 = b64 => Buffer.from(b64, 'base64').toString('latin1')

// The src bundle with every network wait giving up after `ms`, so a load that never answers costs a test that long
async function bundleWaiting(ms) {
  const wait = /export const LOAD_WAIT_MS = \d+/
  const r = await build({
    stdin: { contents: `export { fromHTML, fromDOM, previewHTML, renderHTMLtoPDF } from './src/capture/index.js'\nexport { rasterizeSVGs } from './src/draw/index.js'\nexport { ExportReport, PdfError } from './src/shared/index.js'\nexport { default as initEngine } from './src/daegun/index.js'`, resolveDir: ROOT, loader: 'ts' },
    bundle: true, write: false, format: 'esm', target: 'es2022', logLevel: 'error',
    plugins: [{ name: 'wait', setup: b => b.onLoad({ filter: /[\\/]src[\\/]capture[\\/]frame\.ts$/ }, a => {
      const src = readFileSync(a.path, 'utf8')
      if (!wait.test(src)) throw new Error('frame.ts no longer declares LOAD_WAIT_MS')
      return { contents: src.replace(wait, `export const LOAD_WAIT_MS = ${ms}`), loader: 'ts' }
    }) }],
  })
  return r.outputFiles[0].text
}

// Chrome's print of `html` on paper 595.28 pt wide and `height` tall, margins none, backgrounds printed; `before` are
// DevTools calls made first, `files` serve the page over http
async function chromePrint(html, { height = 841.89, files = null, lang, before = [] } = {}) {
  const out = await devtools(html, [...before, ['Emulation.setEmulatedMedia', { media: 'print' }], ['Page.printToPDF', {
    paperWidth: 595.28 / 72, paperHeight: height / 72, marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0, printBackground: true }]], 60000, files, lang)
  return Buffer.from(out.at(-1).data, 'base64')
}

// daeepdf's PDF of each page, all exported on one page run `width` px wide: per key the bytes, or the error its export
// threw. A page is [html, paper height in pt, export options], 595.28 pt wide
async function exportEach(pages, { files = {}, width, lang } = {}) {
  const { viewport, out } = await runPage({ files, width, lang, timeoutMs: 300000, script: `
    const out = {}
    for (const [k, [html, height, options]] of Object.entries(${JSON.stringify(pages)})) {
      try { out[k] = toB64(await D.renderHTMLtoPDF(html, { size: { width: 595.28, height } }, { security: null, ...options })) }
      catch (e) { out[k] = { error: String(e && e.stack || e) } }
    }
    return { viewport: [innerWidth, innerHeight], out }` })
  return { viewport, pdfs: Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.error ? new Error(v.error) : Buffer.from(v, 'base64')])) }
}

// Each page (html, or [html, paper height]) through daeepdf and through Chrome's print, a document of its own each:
// per key [daeepdf's PDF, Chrome's] or the error. `viewport` prints in a window the size daeepdf's export saw
async function printEach(pages, { files = {}, width, lang, viewport = false } = {}) {
  files = { 'font.ttf': readFileSync(FONT), ...files }
  const all = Object.fromEntries(Object.entries(pages).map(([k, p]) => { const [html, height = 841.89] = [p].flat(); return [k, [html, height]] }))
  const { viewport: [vw, vh], pdfs } = await exportEach(all, { files, width, lang })
  const before = viewport ? [['Emulation.setDeviceMetricsOverride', { width: vw, height: vh, deviceScaleFactor: 1, mobile: false }]] : []
  return Object.fromEntries(await Promise.all(Object.entries(all).map(async ([k, [html, height]]) => {
    if (pdfs[k] instanceof Error) return [k, pdfs[k]]
    try { return [k, [pdfs[k], await chromePrint(html, { height, files, lang, before })]] } catch (e) { return [k, e] }
  })))
}
const pair = v => { if (v instanceof Error) throw v; return v }
const once = f => { let v; return () => v ??= f() }

const pageCount = pdf => +/Pages:\s+(\d+)/.exec(poppler('pdfinfo', [pdf]).toString())[1]
const at96 = (pdf, page = 1) => raster(pdf, ['-r', '96', '-f', `${page}`, '-l', `${page}`])
const pagesAt96 = pdf => Array.from({ length: pageCount(pdf) }, (_, i) => at96(pdf, i + 1))

// The box [x0, y0, x1, y1] of the pixels in rows [y0, y1) of an RGB raster for which hit(r, g, b), or null
function inkBox({ width, height, px }, hit, y0 = 0, y1 = height) {
  let box = null
  for (let y = y0; y < y1; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 3
    if (!hit(px[i], px[i + 1], px[i + 2])) continue
    box = box ? [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x + 1), Math.max(box[3], y + 1)] : [x, y, x + 1, y + 1]
  }
  return box
}
const redBoxes = pdf => pagesAt96(pdf).map(img => inkBox(img, (r, g, b) => r >= 200 && g <= 60 && b <= 60))
// within a pixel: glyphs land a pixel apart in the two PDFs wherever text is drawn
const near = (a, b) => a === b || (!!a && !!b && a.length === b.length && a.every((v, k) => Math.abs(v - b[k]) <= 1))
const nearPages = (a, b) => a.length === b.length && a.every((p, i) => near(p, b[i]))

// The mean over rows [y0, y1) of each 4 x 4 block's largest channel difference between two RGB rasters
function blockDiff(a, b, y0, y1, width = Math.min(a.width, b.width)) {
  let sum = 0, n = 0
  for (let y = y0; y + 4 <= y1; y += 4) for (let x = 0; x + 4 <= width; x += 4, n++) {
    let d = 0
    for (let c = 0; c < 3; c++) {
      let sa = 0, sb = 0
      for (let dy = 0; dy < 4; dy++) for (let dx = 0; dx < 4; dx++) {
        sa += a.px[((y + dy) * a.width + x + dx) * 3 + c]
        sb += b.px[((y + dy) * b.width + x + dx) * 3 + c]
      }
      d = Math.max(d, Math.abs(sa - sb) / 16)
    }
    sum += d
  }
  return sum / n
}

// Each case on a line of its own, tagged [n], and the text of each from a PDF of that page
const textPage = (cases, style) => head(`.case{margin:0 0 8px}${style}`) + Object.values(cases).map((c, i) => `<div class="case">[${i}] ${c}</div>`).join('') + '</body></html>'
function caseTexts(pdf) {
  const all = poppler('pdftotext', ['-layout', pdf, '-']).toString().split('\n').map(l => l.trim()).filter(Boolean).join(' ')
  return Object.fromEntries(all.split(/(?=\[\d+\])/).map(x => [x.match(/^\[(\d+)\]/)?.[1], x.replace(/^\[\d+\]\s*/, '').trim()]))
}
// Each case in a row `height` px tall, rows 20 px apart so no edge bleeds into the next, on paper as tall as the rows;
// from a PDF of it, the box of each row's strong ink on page 1, not a glyph's antialiased fringe
const inkPage = (cases, style, height) => [head(`.row{height:${height}px;margin-bottom:20px;overflow:hidden}${style}`) +
  Object.values(cases).map(c => `<div class="row">${c}</div>`).join('') + '</body></html>', Object.keys(cases).length * (height + 20) * 0.75]
const rowInk = (pdf, n, height) => { const img = at96(pdf); return Array.from({ length: n }, (_, i) => inkBox(img, (r, g, b) => r + g + b <= 300, i * (height + 20), i * (height + 20) + height)) }

// In the page: the pages (and the page count) a red fill is drawn on, a fixed box's copies being a form on each page
const RED_PAGES = `
  const red = c => (c.type === 'rect' || c.type === 'path') && c.fill?.join() === '255,0,0'
  const redPages = cap => [...new Set(cap.commands.flatMap(c => c.type === 'form' ? (c.commands.some(red) ? [c.page] : []) : red(c) ? [c.page] : []))].sort().join(',') + ' of ' + cap.pageCount`

// In the page: whether the red X (a z-index:-1 child) is drawn before the yellow block, so under it, as when the box
// holding the X makes no stacking context
const UNDER = `
  const under = cap => {
    const flat = cmds => cmds.flatMap(c => c.type === 'form' ? flat(c.commands) : [c])
    const at = f => flat(cap.commands).findIndex(f)
    return at(c => c.type === 'text' && c.text === 'X') < at(c => c.type === 'rect' && c.fill?.join() === '255,255,0')
  }`
const X = '<b style="position:relative;z-index:-1;color:rgb(255,0,0);font-size:60px">X</b>'
const stack = inner => `<div style="position:relative;z-index:0"><div style="background:rgb(255,255,0);height:100px">${inner}</div></div>`

// In the page: per page, the red it shows as [top, bottom, left, right] in pt, or null: each red fill cut by the clips
// open around it in its page's stream, a form (a fixed box's copy) drawn in place
const SHOWN = `
  const shown = cap => {
    const pages = Array.from({ length: cap.pageCount }, () => null), stacks = new Map()
    const bounds = (ops, dy) => { const xs = ops.flatMap(o => o.args.filter((_, i) => i % 2 === 0)), ys = ops.flatMap(o => o.args.filter((_, i) => i % 2)).map(y => y + dy); return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] }
    const draw = (c, page, dy, stack) => {
      if (c.type === 'clip-push') stack.push(c.path ? bounds(c.path, dy) : [c.x, c.y + dy, c.x + c.w, c.y + dy + c.h])
      else if (c.type === 'clip-pop') stack.pop()
      else if (c.type === 'form') { const inner = [...stack]; for (const d of c.commands) draw(d, page, dy + c.dy, inner) }
      else if ((c.type === 'rect' || c.type === 'path') && c.fill?.join() === '255,0,0') {
        const [x0, y0, x1, y1] = c.type === 'rect' ? [c.x, c.y + dy, c.x + c.w, c.y + dy + c.h] : bounds(c.ops, dy)
        const l = Math.max(x0, 0, ...stack.map(k => k[0])), t = Math.max(y0, 0, ...stack.map(k => k[1]))
        const r = Math.min(x1, 595.28, ...stack.map(k => k[2])), b = Math.min(y1, 841.89, ...stack.map(k => k[3]))
        const p = pages[page - 1]
        if (r > l && b > t) pages[page - 1] = p ? [Math.min(p[0], t), Math.max(p[1], b), Math.min(p[2], l), Math.max(p[3], r)] : [t, b, l, r]
      }
    }
    for (const c of cap.commands) { if (!stacks.has(c.page)) stacks.set(c.page, []); draw(c, c.page, 0, stacks.get(c.page)) }
    return pages.map(p => p && p.map(Math.round))
  }`
const shownAll = cases => `${SHOWN}
  const out = {}
  for (const [k, [html]] of Object.entries(${JSON.stringify(cases)})) out[k] = shown(await D.fromHTML(${JSON.stringify(T16)} + html, { size: 'A4' }))
  return out`

// The structure tree as tag paths, an element's own content as MCR and an annotation as OBJR
function tree(b64) {
  const pdf = readPdf(Buffer.from(b64, 'base64')), d = pdf.doc, paths = []
  const walk = (ref, at) => {
    const n = d.resolve(ref)
    if (!(n instanceof Map)) return
    if (n.get('Type')?.name === 'OBJR') { paths.push(`${at}>OBJR`); return }
    if (!n.get('S')) { if (n.get('Type')?.name === 'MCR') paths.push(`${at}>MCR`); return }
    const here = (at ? `${at}>` : '') + n.get('S').name
    paths.push(here)
    const K = d.resolve(n.get('K'))
    if (K === undefined || (Array.isArray(K) && !K.length)) paths.push(`${here}>(empty)`)
    for (const k of [K].flat()) {
      if (typeof k === 'number') paths.push(`${here}>MCR`)
      else if (k !== undefined) walk(k, here)
    }
  }
  walk(pdf.catalogEntry('StructTreeRoot').get('K'), '')
  return paths
}

// A struct tree's Link elements without an OBJR, its elements with no kids, and its Links with an OBJR
function linkCounts(b64) {
  const pdf = readPdf(Buffer.from(b64, 'base64')), d = pdf.doc, n = [0, 0, 0]
  const walk = ref => {
    const e = d.resolve(ref)
    if (!(e instanceof Map) || !e.get('S')) return
    const kids = [d.resolve(e.get('K'))].flat().filter(k => k !== undefined)
    if (!kids.length) n[1]++
    if (e.get('S').name === 'Link') n[kids.some(k => d.resolve(k)?.get?.('Type')?.name === 'OBJR') ? 2 : 0]++
    for (const k of kids) if (typeof k !== 'number') walk(k)
  }
  walk(pdf.catalogEntry('StructTreeRoot').get('K'))
  return n.join(' ')
}

// The structure types under the document element, depth first
function structTypes(bytes) {
  const pdf = readPdf(bytes), d = pdf.doc, out = []
  const walk = node => {
    node = d.resolve(node)
    if (Array.isArray(node)) return node.forEach(walk)
    if (!(node instanceof Map)) return
    const s = d.resolve(node.get('S'))
    if (s?.name) out.push(s.name)
    if (node.has('K')) walk(node.get('K'))
  }
  walk(pdf.catalogEntry('StructTreeRoot').get('K'))
  return out
}

// A 4 x 24 PNG, 12 red rows over 12 blue: fontkit's png is one color
function stripePng() {
  const rows = Buffer.concat(Array.from({ length: 24 }, (_, y) => Buffer.from([0, ...Array.from({ length: 4 }, () => y < 12 ? [255, 0, 0, 255] : [0, 0, 255, 255]).flat()])))
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(12 + data.length)
    out.writeUInt32BE(data.length); body.copy(out, 4); out.writeUInt32BE(zlib.crc32(body), 8 + data.length)
    return out
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(4); ihdr.writeUInt32BE(24, 4); ihdr.set([8, 6, 0, 0, 0], 8)
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}

export default async function ({ test, eq, ok }) {
  const why = browserUnavailable() ?? (hasTestFont() ? null : 'no test font')
  if (why) { console.log(`  browser/capture: skipped, ${why}`); return }
  if (!POPPLER) console.log('  browser/capture: no poppler, the checks reading rendered pages skipped')
  const page = options => runSuitePage(test, options)
  // the files each veraPDF test checks, by flavor, checked at the end in one run a flavor
  const conformance = {}

  // Fixed elements

  {
    const r = await page({ timeoutMs: 180000, script: `
      const warns = []
      const warn = console.warn
      console.warn = (...a) => { warns.push(String(a[0])); warn(...a) }
      // so many fixed elements of a link each, over so many pages: each link copied to every page
      const fixedLinks = async (groups, pages) => {
        const fixed = Array.from({ length: groups }, (_, i) => '<div style="position:fixed;top:0;left:0"><a href="https://e.x/' + i + '">x</a></div>').join('')
        const before = warns.length
        const cap = await D.fromHTML(fixed + '<div style="height:' + pages * 1122 + 'px"></div>', { size: 'A4' })
        return { pages: cap.pageCount, links: cap.commands.filter(c => c.type === 'link').length, warns: warns.slice(before).filter(w => /fixed/.test(w)).length }
      }
      const small = await fixedLinks(10, 21), mid = await fixedLinks(600, 101), big = await fixedLinks(600, 201)
      // a fixed field whose value is long: each copy writes it again
      const field = await D.fromHTML(${JSON.stringify(T14)} + '<div style="position:fixed;top:0"><input value="' + 'v'.repeat(100000) + '"></div><div style="height:' + 60 * 1122 + 'px"></div>', { size: 'A4' })
      const href = 'https://e.x/' + 'h'.repeat(2000)
      const pdf = async (html, options) => toB64(await D.renderHTMLtoPDF(${JSON.stringify(T14)} + html, { size: 'A4' }, { security: null, ...options }))
      const ua = { pdfUA: true, metadata: { title: 'T' } }
      return {
        small, mid, big,
        fieldCopies: field.commands.filter(c => c.type === 'field').length, fieldPages: field.pageCount,
        lines: await pdf('<div style="width:1px"><a href="' + href + '">' + 'a '.repeat(800) + '</a></div>', ua),
        fixedLink: await pdf('<div style="position:fixed;top:0"><a href="' + href + '">' + 'b '.repeat(10) + '</a></div><div style="height:' + 30 * 1122 + 'px"></div>', ua),
      }` })
    if (r) {
      test('S3-02: fixed links copied to every page stop at the export\'s annotation budget, with one warning', () => {
        eq(`${r.small.pages} ${r.small.links}`, '21 210', 'a few fixed links are on every page')
        eq(`${r.mid.pages} ${r.big.pages}`, '101 201')
        ok(r.mid.links <= 50000 + 600 && r.big.links <= 50000 + 600, `links ${r.mid.links} at 101 pages, ${r.big.links} at 201`)
        ok(r.big.links <= r.mid.links, `the count grows past the budget: ${r.mid.links} -> ${r.big.links}`)
        eq(`${r.small.warns} ${r.mid.warns} ${r.big.warns}`, '0 1 1', 'one warning for each export past it')
      })
      test('S3-02: a fixed field\'s copies are charged by what each writes again', () => {
        eq(`${r.fieldPages} ${r.fieldCopies}`, '60 1')
      })
      test('S3-02: a link\'s action is written once however many annotations share it', () => {
        for (const k of ['lines', 'fixedLink']) {
          const s = latin1(r[k])
          eq(s.split('h'.repeat(2000)).length - 1, 1, `${k}: the href`)
        }
        eq(latin1(r.lines).split('/Subtype /Link').length - 1, 800, 'a link annotation per line')
        eq(latin1(r.fixedLink).split('/Subtype /Link').length - 1, 30, 'a link annotation per page')
        const pdf = readPdf(Buffer.from(r.fixedLink, 'base64'))
        eq(pdf.getPage(30).annotations()[0].url, 'https://e.x/' + 'h'.repeat(2000))
      })
      test('S3-V01: a tagged link\'s description is written once, at most 1,000 characters', () => {
        const runs = latin1(r.lines).match(/(?:a ){100,}a?/g) ?? []
        eq(runs.length, 1, 'descriptions written')
        ok(runs[0].length <= 1000, `description ${runs[0].length} characters`)
        ok(latin1(r.fixedLink).split('b b b b b b b b b b').length - 1 === 1, 'the fixed link\'s description')
      })
      conformance['S3-02 guard: veraPDF passes every file (ua2)'] = { ua2: { lines: r.lines, fixedLink: r.fixedLink } }
    }
  }
  {
    // Chrome's print and daeepdf's export of each case, the same body without a margin
    const cases = {
      // a letterhead under the text on every page
      under: '<div style="position:fixed;top:0;left:0;width:300px;height:200px;background:rgb(0,0,255);z-index:-1"></div>' +
        '<p style="margin:0;padding:20px;font-size:20px;color:rgb(255,0,0)">Text over the letterhead</p>' +
        '<p style="break-before:page;margin:0;padding:20px;font-size:20px;color:rgb(255,0,0)">Second page text</p>',
      // a fixed box under a later box with a higher z-index
      over: '<div style="position:fixed;top:0;left:0;width:200px;height:200px;background:rgb(255,0,0)"></div>' +
        '<div style="position:relative;z-index:1;width:100px;height:100px;background:rgb(0,0,255)"></div>',
      // in a stacking context inside an overflow clip that doesn't hold it, a fixed element isn't clipped
      nested: '<div style="position:relative;z-index:0;overflow:hidden;height:50px"><div style="position:fixed;top:100px;left:0;width:100px;height:100px;background:rgb(255,0,0)"></div></div>',
    }
    const r = POPPLER && await page({ script: `
      const out = {}
      for (const [k, v] of Object.entries(${JSON.stringify(cases)})) out[k] = toB64(await D.renderHTMLtoPDF(${JSON.stringify(T14)} + v, { size: 'A4' }, { security: null }))
      return out` })
    let chrome = null
    if (r) {
      try { chrome = Object.fromEntries(await Promise.all(Object.entries(cases).map(async ([k, v]) => [k, await chromePrint(doc(v))]))) } catch (e) {
        test('B3-V01: Chrome prints the cases', () => { throw e })
      }
    }
    if (chrome) {
      const ours = Object.fromEntries(Object.entries(r).map(([k, b64]) => [k, Buffer.from(b64, 'base64')]))
      const red = ([r, g, b]) => r > 180 && g < 100 && b < 100, blue = ([r, g, b]) => r < 60 && g < 60 && b > 200
      // red and blue pixels in the top left w x h px of a page
      const count = (pdf, page, w, h) => {
        const img = at96(pdf, page)
        const n = { red: 0, blue: 0 }
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
          const px = img.at(x, y)
          if (red(px)) n.red++
          if (blue(px)) n.blue++
        }
        return n
      }
      test('B3-V01: a fixed letterhead with a negative z-index paints under the text on every page, as Chrome prints it', () => {
        for (const page of [1, 2]) {
          const theirs = count(chrome.under, page, 300, 200), mine = count(ours.under, page, 300, 200)
          ok(theirs.red > 0 && theirs.blue > 50000, `Chrome page ${page}: ${JSON.stringify(theirs)}`)
          ok(mine.red > 0 && mine.blue > 50000, `page ${page}: ${JSON.stringify(mine)} (Chrome ${JSON.stringify(theirs)})`)
        }
      })
      test('B3-V01: a fixed box paints under a later box with a higher z-index, as Chrome prints it', () => {
        const theirs = at96(chrome.over), mine = at96(ours.over)
        ok(blue(theirs.at(50, 50)) && red(theirs.at(150, 150)), `Chrome ${theirs.at(50, 50)}`)
        eq(mine.at(50, 50).join(), theirs.at(50, 50).join())
        eq(mine.at(150, 150).join(), theirs.at(150, 150).join())
      })
      test('B3-V01 guard: a fixed element in a stacking context inside a clip that doesn\'t hold it isn\'t clipped, as Chrome prints it', () => {
        const theirs = at96(chrome.nested).at(50, 150), mine = at96(ours.nested).at(50, 150)
        ok(red(theirs), `Chrome ${theirs}`)
        ok(red(mine), `daeepdf ${mine}`)
      })
    }
  }
  {
    // A red fixed box in a 50 px wrapper over three pages, or placed low (2000 px down, 1200 px tall): the pages it is
    // drawn on and the page count, each as Chrome's print (red pixels per page) has them
    const fixed = (tag, style = 'top:10px;height:20px') => `<${tag} style="position:fixed;left:10px;width:80px;${style};background:rgb(255,0,0)"></${tag}>`
    const tall = '<div style="height:3000px"></div>'
    const wrap = style => `<div style="height:50px;${style}">${fixed('div')}</div>${tall}`
    const inline = style => `<p>a <span style="${style}">b${fixed('span')}</span> c</p>${tall}`
    const low = style => `<div style="${style}">${fixed('div', 'top:2000px;height:1200px')}</div>`
    const cases = {
      containerInline: [wrap('container-type:inline-size'), '1,2,3 of 3'],
      containerSize: [wrap('container-type:size'), '1,2,3 of 3'],
      preserve3d: [wrap('transform-style:preserve-3d'), '1 of 3'],
      preserve3dFlex: [wrap('display:flex;transform-style:preserve-3d'), '1 of 3'],
      offsetPath: [wrap("offset-path:path('M0 0');offset-anchor:0 0;offset-rotate:0deg"), '1 of 3'],
      willOffsetPath: [wrap('will-change:offset-path'), '1 of 3'],
      willContain: [wrap('will-change:opacity, contain'), '1 of 3'],
      willOrigin: [wrap('will-change:transform-origin'), '1,2,3 of 3'],
      contentsPaint: [wrap('display:contents;contain:paint'), '1,2,3 of 3'],
      rowPaint: [wrap('display:table-row;contain:paint'), '1,2,3 of 3'],
      inlinePaint: [inline('contain:paint'), '1,2,3 of 3'],
      inlinePerspective: [inline('perspective:10px'), '1,2,3 of 3'],
      lowContainer: [low('container-type:inline-size'), '2 of 2'],
      lowPreserve3d: [low('transform-style:preserve-3d'), '2,3 of 3'],
      plain: [wrap(''), '1,2,3 of 3'],
      transform: [wrap('transform:translateZ(0)'), '1 of 3'],
      layout: [wrap('contain:layout'), '1 of 3'],
      willTransformStyle: [wrap('will-change:transform-style'), '1 of 3'],
      cellPaint: [`<div style="display:table"><div style="display:table-cell;height:50px;width:200px;contain:paint">${fixed('div')}</div></div>${tall}`, '1 of 3'],
      inlineBackdrop: [inline('backdrop-filter:blur(1px)'), '1 of 3'],
    }
    const r = await page({ timeoutMs: 120000, script: `${RED_PAGES}
      const out = {}
      for (const [k, [html]] of Object.entries(${JSON.stringify(cases)})) out[k] = redPages(await D.fromHTML(html, { size: 'A4' }))
      return out` })
    if (r) {
      const check = names => eq(names.map(k => `${k} ${r[k]}`).join(' | '), names.map(k => `${k} ${cases[k][1]}`).join(' | '))
      test('C3-28: a container query container holds no fixed box, which repeats on every page', () => check(['containerInline', 'containerSize']))
      test('C3-28: transform-style:preserve-3d and offset-path hold a fixed box, drawn once', () => check(['preserve3d', 'preserve3dFlex', 'offsetPath']))
      test('C3-28: will-change holds a fixed box for the properties that would, by their whole names', () =>
        check(['willOffsetPath', 'willContain', 'willOrigin']))
      test('C3-28: a box that takes no transform or containment holds none: display:contents, a table row, an inline', () =>
        check(['contentsPaint', 'rowPaint', 'inlinePaint', 'inlinePerspective']))
      test('C3-28: the page count counts a fixed box by the same rule', () => check(['lowContainer', 'lowPreserve3d']))
      test('C3-28 guard: no holder, a transform, layout containment, a cell\'s paint containment, an inline\'s backdrop-filter', () =>
        check(['plain', 'transform', 'layout', 'willTransformStyle', 'cellPaint', 'inlineBackdrop']))
    }
  }
  const same = (r, cases, names) => eq(names.map(k => `${k} ${r[k]}`).join(' | '), names.map(k => `${k} ${cases[k][1]}`).join(' | '))
  const tall3000 = '<div style="height:3000px"></div>'
  const fixed300 = tag => `<${tag} style="position:fixed;top:10px;left:300px;width:80px;height:20px;background:rgb(255,0,0)"></${tag}>`
  {
    const line = style => `<p style="margin:40px">aa <span style="${style}">WORD</span> bb</p>`
    const red = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="10"><rect width="40" height="10" fill="rgb(255,0,0)"/></svg>')
    // [template, Chrome's print]: how many transformed groups are drawn (and a link's top, in pt)
    const drawn = {
      rotate: [line('transform:rotate(90deg)'), 0], translate: [line('translate:100px 100px'), 0], scale: [line('scale:3'), 0],
      listItem: [line('display:inline list-item;transform:rotate(90deg)'), 0],
      ruby: ['<p style="margin:40px">aa <ruby style="transform:rotate(90deg)">BASE<rt>rt</rt></ruby> bb</p>', 0],
      rubyText: ['<p style="margin:40px">aa <ruby>base<rt style="transform:rotate(90deg)">TEXT</rt></ruby> bb</p>', 0],
      link: ['<p style="margin:40px">aa <a href="https://example.com/" style="transform:translate(0,200px)">LINKED</a> bb</p>', '0 link at 30'],
      inlineBlock: [line('display:inline-block;transform:rotate(90deg)'), 1],
      image: [`<p style="margin:40px">aa <img style="transform:translate(0,200px)" src="${red}"> bb</p>`, 1],
      row: ['<table style="margin:40px"><tr style="transform:translate(200px,0)"><td>ROW</td></tr></table>', 1],
    }
    // a fixed box in a transformed box, over three pages: the pages it is drawn on
    const held = {
      translate: [`<p>a <span style="translate:5px">b${fixed300('span')}</span> c</p>${tall3000}`, '1,2,3 of 3'],
      rotate: [`<p>a <span style="transform:rotate(0deg)">b${fixed300('span')}</span> c</p>${tall3000}`, '1,2,3 of 3'],
      inlineBlock: [`<p>a <span style="display:inline-block;transform:rotate(0deg)">b${fixed300('span')}</span> c</p>${tall3000}`, '1 of 3'],
    }
    // whether the box's z-index:-1 child draws under a block's background, as when the box makes no stacking context
    const stacked = {
      transform: [stack(`<span style="transform:rotate(0deg)">a${X}</span>`), true],
      translate: [stack(`<span style="translate:1px">a${X}</span>`), true],
      perspective: [stack(`<span style="perspective:100px">a${X}</span>`), true],
      willTransform: [stack(`<span style="will-change:transform">a${X}</span>`), true],
      willPerspective: [stack(`<span style="will-change:perspective">a${X}</span>`), true],
      ruby: [stack(`<ruby style="transform:rotate(0deg)">a${X}<rt>r</rt></ruby>`), true],
      block: [stack(`<div style="transform:rotate(0deg)">a${X}</div>`), false],
      blockWill: [stack(`<div style="will-change:transform">a${X}</div>`), false],
      row: [stack(`<table><tr style="transform:rotate(0deg)"><td>a${X}</td></tr></table>`), false],
      inlineOpacity: [stack(`<span style="opacity:0.99">a${X}</span>`), false],
    }
    const r = await page({ timeoutMs: 120000, script: `${RED_PAGES}${UNDER}
      const out = { drawn: {}, held: {}, stacked: {} }
      for (const [k, [html]] of Object.entries(${JSON.stringify(drawn)})) {
        const cap = await D.fromHTML(${JSON.stringify(T16)} + html, { size: 'A4' })
        const link = cap.commands.find(c => c.type === 'link')
        out.drawn[k] = cap.commands.filter(c => c.type === 'transform-push').length + (link ? ' link at ' + Math.round(link.y) : '')
      }
      for (const [k, [html]] of Object.entries(${JSON.stringify(held)})) out.held[k] = redPages(await D.fromHTML(${JSON.stringify(T16)} + html, { size: 'A4' }))
      for (const [k, [html]] of Object.entries(${JSON.stringify(stacked)})) out.stacked[k] = under(await D.fromHTML(${JSON.stringify(T16)} + html, { size: 'A4' }))
      return out` })
    if (r) {
      test('C3-48: a transform on an inline, inline list item, ruby or ruby text box is not drawn, nor moves a link', () =>
        same(r.drawn, drawn, ['rotate', 'translate', 'scale', 'listItem', 'ruby', 'rubyText', 'link']))
      test('C3-48: a fixed box in a transformed inline repeats on every page', () => same(r.held, held, ['translate', 'rotate']))
      test('C3-48: a transform, perspective or its will-change on an inline or ruby box makes no stacking context', () =>
        same(r.stacked, stacked, ['transform', 'translate', 'perspective', 'willTransform', 'willPerspective', 'ruby']))
      test('C3-48 guard: an inline block, an image and a table row are drawn transformed, hold a fixed box and stack', () => {
        same(r.drawn, drawn, ['inlineBlock', 'image', 'row'])
        same(r.held, held, ['inlineBlock'])
        same(r.stacked, stacked, ['block', 'blockWill', 'row', 'inlineOpacity'])
      })
    }
  }
  {
    const wrap = (style, inner = fixed300('div')) => `<div style="height:50px;${style}">wrap${inner}</div>`
    const mask = 'mask-image:linear-gradient(#000,#000)'
    // [template over three pages, Chrome's print]: the pages a red fill is drawn on as vectors and the pages with the
    // element as a raster, or the opacity each page's fixed box is drawn with, or the pages its link is on
    const cases = {
      mask: [wrap(mask), '1,2,3 of 3, raster on 1'],
      clearMask: [wrap('mask-image:linear-gradient(transparent,transparent)'), '1,2,3 of 3, raster on 1'],
      inOverflow: [`<div style="height:100px;overflow:hidden">${wrap(mask)}</div>`, '1,2,3 of 3, raster on 1'],
      opacity: [`<div style="opacity:0.5">${wrap(mask)}</div>`, '1:0.5 2:0.5 3:0.5'],
      link: [wrap(mask, '<a href="https://fixed.example/" style="position:fixed;top:10px;left:300px;width:80px;height:20px;display:block">L</a>'), 'links on 1,2,3'],
      // the fixed box drawn once, in the filtered element's raster
      filter: [wrap('filter:opacity(1)'), ' of 3, raster on 1'],
      maskFilter: [wrap(`filter:opacity(1);${mask}`), ' of 3, raster on 1'],
    }
    const r = await page({ timeoutMs: 120000, script: `${RED_PAGES}
      const out = {}
      for (const [k, [html]] of Object.entries(${JSON.stringify(cases)})) {
        const cap = await D.fromHTML(${JSON.stringify(T16)} + html + ${JSON.stringify(tall3000)}, { size: 'A4' })
        const flat = cap.commands.flatMap(c => c.type === 'form' ? c.commands.map(d => ({ ...d, page: c.page })) : [c])
        out[k] = k === 'opacity' ? flat.filter(red).map(c => c.page + ':' + c.opacity).join(' ')
          : k === 'link' ? 'links on ' + cap.commands.filter(c => c.type === 'link').map(c => c.page).join(',')
          : redPages(cap) + ', raster on ' + [...new Set(flat.filter(c => /image/.test(c.type)).map(c => c.page))].join(',')
      }
      return out` })
    if (r) {
      test('C3-51: a fixed box in a masked element repeats on every page, the mask not applying to it', () =>
        same(r, cases, ['mask', 'clearMask', 'inOverflow']))
      test('C3-51: its copies keep the opacity around the mask, and its links', () => same(r, cases, ['opacity', 'link']))
      test('C3-51 guard: a filter holds its fixed box, with or without a mask', () => same(r, cases, ['filter', 'maskFilter']))
    }
  }
  {
    const tall = '<div style="height:2600px"></div>'
    const fixed = (z = 'auto') => `<div style="position:fixed;top:10px;left:300px;width:80px;height:20px;z-index:${z};background:rgb(255,0,0)"></div>`
    const blue = (z = 'auto') => `<div style="position:absolute;top:10px;left:300px;width:80px;height:20px;z-index:${z};background:rgb(0,0,255)"></div>`
    const wrap = (style, inner) => `<div style="height:50px;${style}">wrap${inner}</div>`
    // [template, Chrome's print: the color on top on page 1]: a fixed red box in some box, a blue one exactly over it
    const cases = {
      opacity: [wrap('opacity:.99', fixed()) + blue() + tall, 'blue'],
      clipPath: [wrap('clip-path:inset(-100px)', fixed()) + blue() + tall, 'blue'],
      zIndexed: [wrap('position:relative;z-index:1', fixed()) + blue() + tall, 'red'],
      zIndexedUnder: [wrap('position:relative;z-index:1', fixed()) + blue(2) + tall, 'blue'],
      positionedOverflow: [wrap('position:relative;overflow:hidden', fixed()) + blue() + tall, 'blue'],
      ownZIndex: [wrap('opacity:.99', fixed(10)) + blue(5) + tall, 'blue'],
      earlierAbove: [blue(5) + wrap('opacity:.99', fixed()) + tall, 'blue'],
      nested: [wrap('opacity:.99', wrap('position:relative;z-index:3', fixed())) + blue(2) + tall, 'blue'],
    }
    const r = await page({ timeoutMs: 180000, script: `
      // the color a page's last fill over (250, 15) pt paints, a form's drawn in place
      const top = cap => {
        let last = null
        const draw = c => {
          if (c.page !== 1) return
          if (c.type === 'form') for (const d of c.commands) draw({ ...d, page: 1 })
          else if (c.type === 'rect' && c.fill && c.x <= 250 && c.x + c.w > 250 && c.y <= 15 && c.y + c.h > 15) last = { '255,0,0': 'red', '0,0,255': 'blue' }[c.fill.join()] ?? last
        }
        for (const c of cap.commands) draw(c)
        return last
      }
      const out = {}
      for (const [k, [html]] of Object.entries(${JSON.stringify(cases)})) out[k] = top(await D.fromHTML(${JSON.stringify(T16)} + html, { size: 'A4' }))
      return out` })
    if (r) {
      test('R4-04: a fixed box\'s copies paint where the stacking context or clip around it does, under later boxes above it', () => {
        const off = Object.keys(cases).filter(k => r[k] !== cases[k][1])
        ok(!off.length, off.map(k => `${k}: ${r[k]} on top, Chrome ${cases[k][1]}`).join(' | '))
      })
    }
  }

  // Clipping

  // each page's [top, bottom, left, right] within 1 pt of Chrome's, or null where Chrome's shows none
  const shownLike = (r, cases, names) => {
    const off = names.filter(k => r[k].length !== cases[k][1].length ||
      r[k].some((got, i) => { const want = cases[k][1][i]; return got === null || want === null ? got !== want : got.some((v, j) => Math.abs(v - want[j]) > 1) }))
    ok(!off.length, off.map(k => `${k}: ${JSON.stringify(r[k])}, Chrome ${JSON.stringify(cases[k][1])}`).join(' | '))
  }
  {
    const box = (top = 0, h = 1122) => `<div style="position:fixed;top:${top}px;left:300px;width:80px;height:${h}px;background:rgb(255,0,0)"></div>`
    const sp = h => `<div style="height:${h}px"></div>`
    const wrap = (h, inner, style = 'clip-path:inset(0)') => `<div style="height:${h}px;${style}">${inner}</div>`
    const MASK = 'mask-image:linear-gradient(#000,#000)', tall = sp(3000), red = [225, 285]
    // [template, Chrome's print]: a fixed box (a page tall unless sized) in a clip-path or masked wrapper
    const cases = {
      ownPage: [`${sp(100)}${wrap(50, box())}${tall}`, [[74, 113, ...red], [0, 38, ...red], [0, 38, ...red]]],
      maskPage2: [`${sp(1200)}${wrap(50, box(), MASK)}${tall}`, [[0, 38, ...red], [57, 96, ...red], [0, 38, ...red], [0, 38, ...red]]],
      span: [`${sp(1000)}${wrap(300, box())}${tall}`, [[749, 841, ...red], [0, 225, ...red], [0, 225, ...red], [0, 225, ...red]]],
      page2Top10: [`${sp(1200)}${wrap(50, box(10, 20), MASK)}${tall}`, [[7, 22, ...red], null, [7, 22, ...red], [7, 22, ...red]]],
      page2Top90: [`${sp(1200)}${wrap(50, box(90, 20), MASK)}${tall}`, [null, [67, 82, ...red], null, null]],
      clipOutside: [`${wrap(50, 'wrap' + box(200, 20), 'width:100px;clip-path:inset(0)')}${tall}`, [null, null, null]],
      maskOutside: [`${wrap(50, 'wrap' + box(200, 20), 'width:100px;' + MASK)}${tall}`, [null, null, null]],
      inOverflow: [`${sp(100)}<div style="height:20px;overflow:hidden">${wrap(50, box())}</div>${tall}`, [[74, 90, ...red], [0, 38, ...red], [0, 38, ...red]]],
      nested: [`${sp(100)}${wrap(20, wrap(50, box()))}${tall}`, [[74, 90, ...red], [0, 15, ...red], [0, 15, ...red]]],
      innerMissed: [`${sp(500)}<div style="height:1500px;clip-path:inset(0)">${sp(700)}${wrap(50, box())}</div>${tall}`,
        [[374, 413, ...red], [57, 96, ...red], [0, 38, ...red], [0, 38, ...red], [0, 38, ...red]]],
      missedX: [`${sp(1200)}${wrap(50, box(), 'margin-left:250px;width:100px;clip-path:inset(0)')}${tall}`, [null, [57, 96, 225, 262], null, null]],
      runOn: [`${wrap(1000, box(1000, 300))}${tall}`, [null, null, null, null]],
      // a fixed box at (100, 100) px clip-pathed, or holding a clip-path box, then one 5px down holding it
      fixedOwn: [`${tall}<div style="position:fixed;top:100px;left:100px;width:400px;height:20px;clip-path:inset(0)">${box(110, 40)}</div>`, [null, null, null]],
      fixedInner: [`${tall}<div style="position:fixed;top:100px;left:100px;width:400px;height:20px">${wrap(20, box(110, 40))}</div>`, [null, null, null]],
      fixedTop: [`${tall}<div style="position:fixed;top:5px;left:0;width:500px;height:20px">${wrap(20, box(10, 40))}</div>`, [[7, 15, ...red], [7, 15, ...red], [7, 15, ...red]]],
      overflowOnly: [`${sp(100)}<div style="height:20px;overflow:hidden">${box()}</div>${tall}`, [[0, 841, ...red], [0, 841, ...red], [0, 841, ...red]]],
    }
    // a fixed box whose top lies in the sliver past the last page the page count forgives, holding a clip around one
    const sliver = `<div style="height:1000px"></div><div style="position:fixed;top:1123px;width:500px;height:20px">${wrap(20, box(10, 20))}</div>`
    const r = await page({ timeoutMs: 120000, script: `${SHOWN}
      const out = {}
      for (const [k, [html]] of Object.entries(${JSON.stringify(cases)})) out[k] = shown(await D.fromHTML(${JSON.stringify(T16)} + html, { size: 'A4' }))
      const odd = (_, v) => typeof v === 'number' && !Number.isFinite(v) ? 'NOT FINITE' : v
      out.sliver = JSON.stringify((await D.fromHTML(${JSON.stringify(T16 + sliver)}, { size: 'A4' })).commands, odd).includes('NOT FINITE') ? 'not finite' : 'finite'
      return out` })
    if (r) {
      test('C3-60: a clip-path or masked box cuts a fixed box\'s copies at itself on its own pages, as if at the page top on the others', () =>
        shownLike(r, cases, ['ownPage', 'maskPage2', 'span', 'page2Top10', 'page2Top90']))
      test('C3-60: a fixed box outside its clip-path or masked box prints on no page', () => shownLike(r, cases, ['clipOutside', 'maskOutside']))
      test('C3-60: an overflow box around the clip cuts too on the clip\'s own page, clips nest, and a clip off its page sits at the box around it', () =>
        shownLike(r, cases, ['inOverflow', 'nested', 'innerMissed', 'missedX']))
      test('C3-60: a copy running on to the next page keeps the cut of the page it was laid out from', () => shownLike(r, cases, ['runOn']))
      test('C3-60: a clip on or in a fixed box sits at the top left of the box around the fixed one, on every page', () =>
        shownLike(r, cases, ['fixedOwn', 'fixedInner', 'fixedTop']))
      test('C3-60 guard: a fixed box past the last page, in the sliver the page count forgives, cuts at finite places', () => ok(r.sliver === 'finite', r.sliver))
      test('C3-60 guard: an overflow box alone does not cut a fixed box\'s copies', () => shownLike(r, cases, ['overflowOnly']))
    }
  }
  {
    const abs = (top = 10, z = 'auto') => `<div style="position:absolute;top:${top}px;left:300px;width:80px;height:20px;z-index:${z};background:rgb(255,0,0)">ABSBOX</div>`
    const CLEAR = 'mask-image:linear-gradient(transparent,transparent)'
    // an absolute box (its containing block outside the overflow box) in a masked or filtered box in an overflow box
    const nest = (ovH, effect, inner) => `<div style="position:relative"><div style="height:${ovH}px;overflow:hidden"><div style="height:50px;${effect}">wrap${inner}</div></div></div>`
    // [template, Chrome's print]: the red shown, none in each, the box masked away or cut by the overflow box
    const cases = {
      clear: [nest(100, CLEAR, abs()), [null]],
      clearBelow: [nest(100, CLEAR, abs(10, -1)), [null]],
      half: [nest(100, 'mask-image:linear-gradient(rgba(0,0,0,.5),rgba(0,0,0,.5))', abs()), [null]],
      opaqueCut: [nest(20, 'mask-image:linear-gradient(#000,#000)', abs(30)), [null]],
      noOverflow: [`<div style="position:relative"><div style="height:50px;${CLEAR}">wrap${abs()}</div></div>`, [null]],
      filter: [nest(20, 'filter:opacity(1)', abs(30)), [null]],
    }
    // [template, Chrome's print]: a red fixed box in a masked box, under or over a later positioned blue one on it
    const box = (pos, color, z) => `<div style="position:${pos};top:10px;left:300px;width:80px;height:20px;z-index:${z};background:rgb(${color})"></div>`
    const masked = inner => `<div style="height:50px;mask-image:linear-gradient(#000,#000)">wrap${inner}</div>`
    const order = {
      mask: [masked(box('fixed', '255,0,0', 'auto')) + box('absolute', '0,0,255', 'auto'), 'under'],
      zIndex: [masked(box('fixed', '255,0,0', 10)) + box('absolute', '0,0,255', 5), 'under'],
      inOverflow: [`<div style="height:100px;overflow:hidden">${masked(box('fixed', '255,0,0', 'auto'))}</div>` + box('absolute', '0,0,255', 'auto'), 'under'],
    }
    const r = await page({ timeoutMs: 120000, script: `${SHOWN}
      const out = {}
      for (const [k, [html]] of Object.entries(${JSON.stringify(cases)})) {
        const cap = await D.fromHTML(${JSON.stringify(T16)} + html, { size: 'A4' })
        out[k] = cap.commands.some(c => /image/.test(c.type)) ? shown(cap) : 'no raster'
      }
      for (const [k, [html]] of Object.entries(${JSON.stringify(order)})) {
        const flat = (await D.fromHTML(${JSON.stringify(T16)} + html, { size: 'A4' })).commands.filter(c => c.page === 1).flatMap(c => c.type === 'form' ? c.commands : [c])
        const [red, blue] = ['255,0,0', '0,0,255'].map(rgb => flat.findIndex(c => c.type === 'rect' && c.fill?.join() === rgb))
        out[k] = red < 0 || blue < 0 ? 'not drawn' : red < blue ? 'under' : 'over'
      }
      return out` })
    if (r) {
      test('C3-61: an absolute box in a masked box inside an overflow box stays in its raster, masked and cut with it', () =>
        shownLike(r, cases, ['clear', 'clearBelow', 'half', 'opaqueCut']))
      test('C3-61 guard: without an overflow box, or in a filter, the absolute box stays in the raster', () => shownLike(r, cases, ['noOverflow', 'filter']))
      const inOrder = names => ok(names.every(k => r[k] === order[k][1]), names.map(k => `${k} ${r[k]}, Chrome ${order[k][1]}`).join(' | '))
      test('C3-61: a fixed box leaving a masked box\'s raster paints where the masked box does, under a later positioned box', () => inOrder(['mask', 'zIndex']))
      test('C3-61 guard: so it does inside an overflow box', () => inOrder(['inOverflow']))
    }
  }
  {
    const red = 'background:rgb(255,0,0)', tall = '<div style="height:2600px"></div>'
    const abs = (clip, inner = '', bg = red) => `<div style="position:absolute;top:100px;left:300px;width:80px;height:100px;clip:${clip};${bg}">${inner}</div>`
    const filled = '<div style="position:fixed;top:0;left:0;width:595px;height:842px;background:rgb(255,0,0)"></div>'
    const at = (t, b, l, r) => [t, b, l, r], every = (n, v) => Array.from({ length: n }, () => v)
    // [template, Chrome's print]
    const cases = {
      abs: [abs('rect(0,80px,20px,0)'), [at(75, 90, 225, 285)]],
      autoEdges: [abs('rect(10px,auto,auto,20px)'), [at(82.5, 150, 240, 285)]],
      // an absolute child the clip holds, reaching past the box on every side
      beyond: [abs('rect(-20px,120px,140px,-10px)', `<div style="position:absolute;top:-30px;left:-30px;width:150px;height:200px;${red}"></div>`, ''), [at(60, 180, 217.5, 315)]],
      // clip applies to an absolute or fixed box only
      static: [`<div style="margin:100px 0 0 300px;width:80px;height:100px;clip:rect(0,80px,20px,0);${red}"></div>`, [at(75, 150, 225, 285)]],
      fixedOwn: [`<div style="position:fixed;top:100px;left:300px;width:80px;height:100px;clip:rect(0,80px,20px,0);${red}"></div>${tall}`, every(3, at(75, 90, 225, 285))],
      // a fixed box in a clipped absolute one the root holds: its copies cut at the page's top left
      fixedInside: [abs('rect(0,80px,20px,0)', filled, '') + tall, every(3, at(0, 15, 0, 60))],
    }
    const r = await page({ timeoutMs: 180000, script: shownAll(cases) })
    if (r) {
      test('R4-01: clip cuts an absolute or fixed box at its rect, auto at its own edges, and the absolute boxes it holds', () =>
        shownLike(r, cases, ['abs', 'autoEdges', 'beyond', 'static']))
      test('R4-01: clip cuts a fixed box\'s copies, and the fixed boxes it holds as clip-path does', () => shownLike(r, cases, ['fixedOwn', 'fixedInside']))
    }
  }
  {
    const tall = '<div style="height:2600px"></div>'
    // [template, Chrome's print: each page's text, then its links' [left, right] in pt]
    const cases = {
      overflow: ['<div style="height:30px;overflow:hidden;margin-top:100px"><p style="margin:0">VISIBLE</p><p style="margin:60px 0 0">CULLED TEXT</p></div>', [['VISIBLE'], [[]]]],
      clipPath: ['<div style="clip-path:inset(0 0 70px 0);height:100px;margin-top:100px"><p style="margin:0">TOPWORD</p><p style="margin:50px 0 0">GONEWORD</p></div>', [['TOPWORD'], [[]]]],
      // a glyph past the clip goes, the link's area is cut to it
      partial: ['<div style="margin:100px 0 0 100px;width:60px;height:30px;overflow:hidden"><a href="https://x.example/" style="white-space:nowrap">PARTIALLINKTEXT</a></div>', [['PARTIAL'], [[[75, 120]]]]],
      cssClip: ['<div style="position:absolute;top:100px;left:100px;width:300px;height:100px;clip:rect(0,300px,20px,0)"><a href="https://x.example/" style="display:block;margin-top:40px">HIDDEN LINK</a><a href="https://y.example/" style="display:block;position:absolute;top:0">SHOWN</a></div>', [['SHOWN'], [[[75, 122]]]]],
      // copied to pages the clip-path box is not on, where its cut sits at the page top
      fixedLink: [`<div style="height:50px;margin-top:100px;clip-path:inset(0)"><a href="https://f.example/" style="position:fixed;top:120px;left:20px">FIXEDLINK</a></div>${tall}`,
        [['FIXEDLINK', '', ''], [[[15, 76]], [], []]]],
      field: ['<div style="height:30px;overflow:hidden;margin-top:100px"><input value="shown" style="height:20px"><div style="height:40px"></div><input value="hidden" style="height:20px"></div>'],
    }
    const r = await page({ timeoutMs: 180000, script: `
      const out = {}
      for (const [k, [html]] of Object.entries(${JSON.stringify(cases)})) out[k] = toB64(await D.renderHTMLtoPDF(${JSON.stringify(T16)} + html, { size: 'A4' }, { security: null }))
      out.tagged = toB64(await D.renderHTMLtoPDF(${JSON.stringify(T16)} + ${JSON.stringify(cases.overflow[0])}, { size: 'A4' }, { security: null, taggedPdf: true, metadata: { title: 't', language: 'en' } }))
      return out` })
    if (r) {
      const pdf = k => Buffer.from(r[k], 'base64')
      // each page's text as pdftotext reads it, forms included, and its links' [left, right]
      const seen = k => {
        const d = readPdf(pdf(k)), texts = poppler('pdftotext', ['-layout', pdf(k), '-']).toString().split('\f').slice(0, -1).map(t => t.trim().replace(/\s+/g, ' '))
        return [texts, d.pages.map((_, i) => d.getPage(i + 1).annotations().filter(a => a.subtype === 'Link').map(a => [Math.round(a.rect[0]), Math.round(a.rect[2])]))]
      }
      const off = names => names.map(k => [k, seen(k)]).filter(([k, got]) => JSON.stringify(got) !== JSON.stringify(cases[k][1]))
        .map(([k, got]) => `${k}: ${JSON.stringify(got)}, Chrome ${JSON.stringify(cases[k][1])}`).join(' | ')
      if (POPPLER) {
        test('R4-02: text a clip hides wholly leaves the PDF, as Chrome culls it', () => eq(off(['overflow', 'clipPath']), ''))
        test('R4-02: glyphs past a clip leave the text and a link\'s area is cut to the clip, or goes with it', () => eq(off(['partial', 'cssClip']), ''))
        test('R4-02: a fixed link\'s copies go where its cut hides them', () => eq(off(['fixedLink']), ''))
      }
      test('R4-02: a form field a clip hides wholly makes no widget, one it shows keeps its widget', () => {
        const widgets = readPdf(pdf('field')).getPage(1).annotations().filter(a => a.subtype === 'Widget')
        eq(widgets.map(a => a.fieldValue), ['shown'])
      })
      test('R4-02: tagged, culled content leaves the structure tree', () => eq(structTypes(pdf('tagged')).filter(t => t === 'P').length, 1))
    }
  }
  {
    const fx = '<div style="position:fixed;top:0;left:0;width:595px;height:842px;background:rgb(255,0,0)"></div>'
    const cp = 'clip-path:inset(0 0 80px 0)', tall = '<div style="height:3600px"></div>'
    const at = (t, b, l, r) => [t, b, l, r], origin = at(0, 15, 0, 60)
    const pages = (n, ...first) => [...first, ...Array.from({ length: n - first.length }, () => origin)]
    // [template, Chrome's print]: a fixed box filling the page, in an 80x20 px clip-path box somewhere
    const cases = {
      // an absolute box the root holds is on no page, nor is its flow: its cut sits at the page's top left
      rootAbs: [`<div style="position:absolute;top:1300px;left:300px;width:80px;height:100px;${cp}">${fx}</div>${tall}`, pages(4)],
      rootAbsInClipWrap: [`<div style="margin:200px 0 0 100px;height:100px;clip-path:inset(-2000px)"><div style="position:absolute;top:50px;left:60px;width:80px;height:100px;${cp}">${fx}</div></div>${tall}`, pages(4)],
      staticInRootAbs: [`<div style="position:absolute;top:200px;left:100px;width:400px;height:300px"><div style="margin:50px 0 0 60px;width:80px;height:100px;${cp}">${fx}</div></div>${tall}`, pages(4)],
      relInRootAbs: [`<div style="position:absolute;top:200px;left:100px;width:400px;height:300px"><div style="position:relative;margin:50px 0 0 60px;width:80px;height:100px;${cp}">${fx}</div></div>${tall}`, pages(4)],
      clipInRootAbsClip: [`<div style="position:absolute;top:200px;left:100px;width:400px;height:300px;clip-path:inset(0)"><div style="margin:50px 0 0 60px;width:80px;height:100px;${cp}">${fx}</div></div>${tall}`, pages(4)],
      // an absolute box in one: on its page
      absInRootAbs: [`<div style="position:absolute;top:200px;left:100px;width:400px;height:300px"><div style="position:absolute;top:50px;left:60px;width:80px;height:100px;${cp}">${fx}</div></div>${tall}`, pages(4, at(187.5, 202.5, 120, 180))],
      // an absolute box off the page sits at the page's top left, not the box around it
      absOffPage: [`<div style="position:relative;margin:200px 0 0 100px;height:1300px"><div style="position:absolute;top:50px;left:60px;width:80px;height:100px;${cp}">${fx}</div></div>${tall}`, pages(5, at(187.5, 202.5, 120, 180))],
      // an in-flow one at the box around it on the page
      staticOffPage: [`<div style="margin:200px 0 0 100px;height:1300px"><div style="margin:50px 0 0 60px;width:80px;height:100px;${cp}">${fx}</div></div>${tall}`, pages(5, at(150, 165, 120, 180), at(0, 15, 75, 135))],
    }
    const r = await page({ timeoutMs: 180000, script: shownAll(cases) })
    if (r) {
      test('R4-03: a fixed box\'s copies cut at the page\'s top left by a clip in the flow of an absolute box the root holds', () =>
        shownLike(r, cases, ['rootAbs', 'rootAbsInClipWrap', 'staticInRootAbs', 'relInRootAbs', 'clipInRootAbsClip', 'absInRootAbs']))
      test('R4-03: an absolute clip box off the copy\'s page sits at the page\'s top left, an in-flow one at the box around it', () =>
        shownLike(r, cases, ['absOffPage', 'staticOffPage']))
    }
  }

  {
    // F-11: a box 500px below the 50px overflow:hidden box it sits in: Chrome lays it out and clips it only when its
    // containing block is the overflow box or inside it (CSS 2.1 11.1.1); whether daeepdf draws it
    const red = '<div style="position:absolute;top:500px;left:0;width:40px;height:40px;background:#f00"></div>'
    const held = {
      holderOutside: ['<div style="position:relative"><div style="overflow:hidden;height:50px">' + red + '</div></div>', true],
      holderOutsideDeep: ['<div style="position:relative"><div style="overflow:hidden;height:50px"><div style="overflow:hidden;height:20px"><div style="opacity:.9">' + red + '</div></div></div></div>', true],
      overflowHolds: ['<div style="overflow:hidden;height:50px;position:relative">' + red + '</div>', false],
      holderInside: ['<div style="position:relative"><div style="overflow:hidden;height:50px"><div style="position:relative">' + red + '</div></div></div>', false],
      transformHolds: ['<div style="position:relative"><div style="overflow:hidden;height:50px"><div style="transform:translateX(0)">' + red + '</div></div></div>', false],
      fixedHeader: ['<div style="overflow:hidden;height:50px"><div style="position:fixed;top:500px;left:0;width:40px;height:40px;background:#f00"></div></div>', true],
    }
    const r = await page({ script: `
      const out = { held: {} }
      for (const [name, [html]] of Object.entries(${JSON.stringify(held)})) {
        // red drawn, and not under a clip that excludes y 375pt
        const clips = []
        out.held[name] = false
        for (const cmd of (await D.fromHTML(html, { size: 'A4' })).commands) {
          if (cmd.type === 'clip-push') clips.push(cmd)
          else if (cmd.type === 'clip-pop') clips.pop()
          else if (cmd.type === 'rect' && cmd.fill?.join() === '255,0,0') out.held[name] ||= clips.every(k => k.y === undefined || (k.y <= 376 && k.y + k.h >= 404))
        }
      }
      // F-12: how tall the red daeepdf shows of a 300px inline-block, as CSS clips overflow on block, flex and grid
      // containers only, not on an inline box
      const visible = async html => {
        const clips = []
        let h = 0
        for (const c of (await D.fromHTML(html, { size: 'A4' })).commands) {
          if (c.type === 'clip-push') clips.push(c)
          else if (c.type === 'clip-pop') clips.pop()
          else if (c.type === 'rect' && c.fill?.join() === '255,0,0') {
            const top = Math.max(c.y, ...clips.map(k => k.y ?? -Infinity)), bottom = Math.min(c.y + c.h, ...clips.map(k => k.y === undefined ? Infinity : k.y + k.h))
            h = Math.max(h, bottom - top)
          }
        }
        return Math.round(h)
      }
      const block = '<span style="display:inline-block;width:40px;height:300px;background:#f00"></span>'
      out.inline = await visible('<span style="overflow:hidden">' + block + '</span>')
      out.block = await visible('<div style="overflow:hidden;height:30px">' + block + '</div>')
      return out` })
    if (r) {
      for (const [name, [, drawn]] of Object.entries(held)) test(`F-11: ${name}: the box is ${drawn ? 'drawn' : 'clipped'}, as Chrome draws it`, () => eq(r.held[name], drawn))
      test('F-12: overflow on an inline box clips nothing, as Chrome draws it', () => eq(r.inline, 225))
      test('F-12: overflow on a block still clips', () => eq(r.block, 23))
    }
  }
  if (POPPLER) {
    // P-15: overflow: clip on one axis, and overflow-clip-margin; P-20: clip-path's url(), a box alone and shape()
    const big = color => `<div style="width:300px;height:120px;background:${color}"></div>`
    const box = (clip, more = '') => `<div style="width:200px;height:100px;margin:20px;background:blue;clip-path:${clip};${more}"></div>`
    const pages = {
      'P-15': head('') + `<div style="width:100px;height:40px;overflow-x:clip">${big('red')}</div>` +
        `<div style="margin-top:100px;width:100px;height:40px;overflow:clip;overflow-clip-margin:20px">${big('blue')}</div>` +
        `<div style="margin-top:100px;width:100px;height:40px;padding:10px;overflow:clip;overflow-clip-margin:content-box 5px">${big('red')}</div></body></html>`,
      'P-20': head('') + '<svg width="0" height="0" style="position:absolute"><clipPath id="c"><circle cx="50" cy="50" r="40"/>' +
        '<rect x="100" y="0" width="40" height="40" transform="rotate(10 120 20)"/></clipPath>' +
        '<clipPath id="o" clipPathUnits="objectBoundingBox"><polygon points="0,0 1,0 0,1"/></clipPath></svg>' +
        box('url(#c)') + box('url("#o")') + box('padding-box', 'border:10px solid red;padding:10px;width:160px;height:60px;border-radius:30px') +
        box('shape(from 0 0, line to 100% 0, curve to 0 100% with 100% 100%, close)') +
        box('shape(evenodd from 10px 50px, arc to 190px 50px of 90px 40px cw, arc by -180px 0px of 90px 40px cw, close, move to 80px 30px, hline by 40px, vline by 40px, hline to 80px, close)') +
        '</body></html>',
    }
    let got = null
    try { got = await printEach(pages) } catch (e) { test('P-15, P-20: pages run', () => { throw e }) }
    if (got) {
      const named = ([r, g, b]) => r > 200 && g < 80 && b < 80 ? 'red' : b > 200 && r < 80 && g < 80 ? 'blue' : r > 230 && g > 230 && b > 230 ? 'white' : `${r},${g},${b}`
      // [x, y] in px: inside the first box, past its right edge, below it (y left open); in and past each margin
      const margins = [[50, 20], [150, 20], [50, 100], [110, 160], [130, 160], [110, 195], [110, 205], [50, 300], [113, 300], [117, 300], [50, 333], [50, 337]]
      test('P-15: a one-axis clip and overflow-clip-margin cut where Chrome\'s print cuts', () => {
        const [ours, theirs] = pair(got['P-15']).map(pdf => { const img = at96(pdf); return margins.map(([x, y]) => named(img.at(x, y))) })
        ok(theirs[2] === 'red' && ours.join() === theirs.join(), `daeepdf ${ours}\nChrome ${theirs}`)
      })
      const grid = []
      for (let x = 14; x < 236; x += 4) for (let y = 14; y < 720; y += 4) grid.push([x, y])
      test('P-20: clip-path\'s url(), a box alone and shape() clip as in Chrome\'s print', () => {
        const [ours, theirs] = pair(got['P-20']).map(at96)
        const off = grid.filter(([x, y]) => ours.at(x, y).some((v, k) => Math.abs(v - theirs.at(x, y)[k]) > 60))
        ok(off.length <= grid.length * 0.01, `${off.length} of ${grid.length} differ: ${off.slice(0, 12).join(' ')}`)
      })
    }
  }

  // Containment

  {
    // F-13: paint containment clips a box's content to its padding box, as overflow:clip does; Chrome's print draws
    // none of the red, 300px below a 20px box (or a fixed element it holds, in a box with no height)
    const r = await page({ script: `
      const shown = async html => {
        const clips = []
        let any = false
        for (const c of (await D.fromHTML(html, { size: 'A4' })).commands) {
          if (c.type === 'clip-push') clips.push(c)
          else if (c.type === 'clip-pop') clips.pop()
          else if (c.type === 'rect' && c.fill?.join() === '255,0,0') any ||= clips.every(k => k.y === undefined || (k.y < c.y + c.h && c.y < k.y + k.h))
        }
        return any
      }
      const red = '<div style="margin-top:300px;height:20px;background:#f00"></div>'
      return {
        paint: await shown('<div style="contain:paint;height:20px">' + red + '</div>'),
        strict: await shown('<div style="contain:strict;height:20px;width:100px">' + red + '</div>'),
        content: await shown('<div style="contain:content;height:20px">' + red + '</div>'),
        fixed: await shown('<div style="contain:paint"><div style="position:fixed;top:0;width:40px;height:40px;background:#f00"></div></div>'),
        none: await shown('<div style="height:20px">' + red + '</div>'),
      }` })
    if (r) {
      for (const name of ['paint', 'strict', 'content']) test(`F-13: contain:${name} clips its content, as Chrome draws it`, () => eq(r[name], false))
      test('F-13: contain:paint clips its content, a fixed element it holds too, as Chrome draws it', () => eq(r.fixed, false))
      test('F-13: without containment the content overflows, drawn', () => eq(r.none, true))
    }
  }
  {
    const M = '<div style="position:relative;top:100px">MOVED</div>', MI = '<span style="position:relative;top:100px">MOVED</span>'
    const row = style => `<div style="display:table"><div style="display:table-row;${style}"><div style="display:table-cell;height:30px">cell${M}</div></div></div>`
    const group = (display, style) => `<div style="display:table"><div style="display:${display};${style}"><div style="display:table-row"><div style="display:table-cell;height:30px">cell${M}</div></div></div></div>`
    // [template, Chrome's print]: how many clips are drawn
    const clips = {
      row: [row('contain:paint'), 0], rowStrict: [row('contain:strict'), 0], rowContent: [row('contain:content'), 0],
      rowAuto: [row('content-visibility:auto'), 0], rowGroup: [group('table-row-group', 'contain:paint'), 0],
      header: [group('table-header-group', 'contain:paint'), 0], footer: [group('table-footer-group', 'contain:paint'), 0],
      ruby: [`<p style="margin:0">a <ruby style="contain:paint">base<rt>kan</rt>${MI}</ruby></p>`, 0],
      rubyText: [`<p style="margin:0;font-size:40px">a <ruby>base<rt style="contain:paint">kan${MI}</rt></ruby></p>`, 0],
      listItem: [`<p style="margin:0">a <span style="display:inline list-item;contain:paint">b${MI}</span></p>`, 0],
      rowOverflow: [row('overflow:hidden'), 0],
      rubyOverflow: [`<p style="margin:0">a <ruby style="overflow:hidden">base<rt>kan</rt>${MI}</ruby></p>`, 0],
      cell: [`<div style="display:table"><div style="display:table-row"><div style="display:table-cell;height:30px;contain:paint">cell${M}</div></div></div>`, 1],
      caption: [`<div style="display:table"><div style="display:table-caption;height:30px;contain:paint">cap${M}</div><div style="display:table-row"><div style="display:table-cell">c</div></div></div>`, 1],
      table: [`<div style="display:table;height:30px;contain:paint"><div style="display:table-row"><div style="display:table-cell">cell${M}</div></div></div>`, 1],
      inlineBlock: [`<p style="margin:0">a <span style="display:inline-block;height:20px;contain:paint">b${MI}</span></p>`, 1],
      block: [`<div style="contain:paint;height:30px">cell${M}</div>`, 1],
    }
    const stacked = {
      row: [stack(`<table><tr style="contain:paint"><td>a${X}</td></tr></table>`), true],
      rowLayout: [stack(`<table><tr style="contain:layout"><td>a${X}</td></tr></table>`), true],
      rowAuto: [stack(`<table><tr style="content-visibility:auto"><td>a${X}</td></tr></table>`), true],
      rowGroup: [stack(`<table><tbody style="contain:paint"><tr><td>a${X}</td></tr></tbody></table>`), true],
      ruby: [stack(`<ruby style="contain:paint">a${X}<rt>r</rt></ruby>`), true],
      inline: [stack(`<span style="contain:paint">a${X}</span>`), true],
      inlineLayout: [stack(`<span style="contain:layout">a${X}</span>`), true],
      block: [stack(`<div style="contain:paint">a${X}</div>`), false],
    }
    const r = await page({ timeoutMs: 120000, script: `${UNDER}
      const out = { clips: {}, stacked: {} }
      for (const [k, [html]] of Object.entries(${JSON.stringify(clips)})) {
        out.clips[k] = (await D.fromHTML(${JSON.stringify(T16)} + html, { size: 'A4' })).commands.filter(c => c.type === 'clip-push').length
      }
      for (const [k, [html]] of Object.entries(${JSON.stringify(stacked)})) out.stacked[k] = under(await D.fromHTML(${JSON.stringify(T16)} + html, { size: 'A4' }))
      return out` })
    if (r) {
      test('C3-49: paint containment on a table row, row group, header or footer group, ruby box or inline list item clips nothing', () =>
        same(r.clips, clips, ['row', 'rowStrict', 'rowContent', 'rowAuto', 'rowGroup', 'header', 'footer', 'ruby', 'rubyText', 'listItem']))
      test('C3-49: overflow on a table row or a ruby box clips nothing either, applying to neither', () =>
        same(r.clips, clips, ['rowOverflow', 'rubyOverflow']))
      test('C3-49: containment on a table row, row group, ruby or inline box makes no stacking context', () =>
        same(r.stacked, stacked, ['row', 'rowLayout', 'rowAuto', 'rowGroup', 'ruby', 'inline', 'inlineLayout']))
      test('C3-49 guard: a cell, a caption, a table, an inline block and a block clip, and a contained block stacks', () => {
        same(r.clips, clips, ['cell', 'caption', 'table', 'inlineBlock', 'block'])
        same(r.stacked, stacked, ['block'])
      })
    }
  }
  {
    const CV = 'content-visibility:hidden'
    const red = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="10"><rect width="40" height="10" fill="rgb(255,0,0)"/></svg>')
    // [template, Chrome's print]: the words drawn, then what else is: images, red fills, fields and link targets
    const cases = {
      block: [`<div style="${CV};height:60px;background:rgb(255,0,0)"><p style="margin:0">SECRET</p></div><p>visible</p>`, 'visible red 1'],
      border: [`<div style="${CV};height:40px;border:5px solid rgb(0,0,255)">SECRET</div>`, 'blue 1'],
      pseudo: [`<style>.p::before{content:"BEFORE"}.p::after{content:"AFTER"}</style><div class="p" style="${CV}">SECRET</div>`, ''],
      marker: [`<ul style="color:rgb(255,0,0)"><li style="${CV};height:50px">SECRET</li></ul>`, ''],
      nested: [`<div style="${CV}"><div style="content-visibility:visible">SECRET</div><div style="visibility:visible">SECRET</div></div>`, ''],
      flex: [`<div style="display:flex;${CV}"><span>SECRET</span></div>`, ''],
      inlineBlock: [`<p>aa <span style="display:inline-block;${CV}">SECRET</span> bb</p>`, 'aa bb'],
      cell: [`<table><tr><td style="${CV}">SECRET</td><td>other</td></tr></table>`, 'other'],
      caption: [`<table><caption style="${CV}">SECRET</caption><tr><td>x</td></tr></table>`, 'x'],
      replacedInside: [`<div style="${CV}"><img src="${red}"><svg width="40" height="10"><rect width="40" height="10" fill="rgb(255,0,0)"/></svg><input value="SECRET"></div>`, ''],
      image: [`<img style="${CV};width:40px;height:10px" src="${red}">`, ''],
      svg: [`<svg style="${CV}" width="40" height="10"><rect width="40" height="10" fill="rgb(255,0,0)"/></svg>`, ''],
      field: [`<input style="${CV};width:100px;height:20px" value="SECRET"><textarea style="${CV}">SECRET</textarea>`, ''],
      links: [`<div style="${CV};height:30px"><a href="https://inside.example/">SECRET</a></div><a href="https://self.example/" style="display:block;height:30px;${CV}">SECRET</a>`, 'link https://self.example/'],
      positioned: [`<div style="${CV}"><div style="position:fixed;top:300px;width:80px;height:20px;background:rgb(255,0,0)">SECRET</div><div style="position:absolute;top:400px;background:rgb(255,0,0)">SECRET</div></div>`, ''],
      untilFound: ['<div hidden="until-found">SECRET</div><p>visible</p>', 'visible'],
      details: ['<details><summary>summary</summary><p>SECRET</p>SECRET</details><details open><summary>open</summary><p>shown</p></details>', 'summary open shown'],
      counters: [`<ol><li>one</li><div style="${CV}"><li>SECRET</li></div><li>three</li></ol><ol><li>one</li><li style="${CV}">SECRET</li><li>three</li></ol>`, '1. one 2. three 1. one 3. three'],
      inline: [`<p>aa <span style="${CV}">INLINE</span> bb</p>`, 'aa INLINE bb'],
      row: [`<table><tr style="${CV}"><td>ROW</td></tr><tr><td>GROUP</td></tr></table><table><tbody style="${CV}"><tr><td>BODY</td></tr></tbody></table>`, 'ROW GROUP BODY'],
      table: [`<table style="${CV}"><tr><td>TABLE</td></tr></table><p>aa <span style="display:inline-table;${CV}"><span style="display:table-cell">INLINE</span></span></p>`, 'TABLE aa INLINE'],
      ruby: [`<p>a <ruby style="${CV}">RUBY<rt>rt</rt></ruby> <span style="display:inline list-item;${CV}">ITEM</span></p>`, 'a RUBY rt ITEM'],
      contents: [`<div style="display:contents;${CV}"><p>CONTENTS</p></div>`, 'CONTENTS'],
      body: [`<style>body{${CV}}</style><p>SECRET</p><div style="position:fixed;top:0;width:50px;height:10px;background:rgb(255,0,0)"></div>`, ''],
      root: [`<style>:root{${CV}}</style><p>SECRET</p>`, ''],
    }
    const r = await page({ timeoutMs: 120000, script: `
      const out = {}
      for (const [k, [html]] of Object.entries(${JSON.stringify(cases)})) {
        const cs = (await D.fromHTML(${JSON.stringify(T16)} + html, { size: 'A4' })).commands.flatMap(c => c.type === 'form' ? c.commands : [c])
        const fill = c => (c.type === 'rect' || c.type === 'path') && (c.fill?.join() === '255,0,0' ? 'red' : c.stroke?.join() === '0,0,255' || c.fill?.join() === '0,0,255' ? 'blue' : null)
        const fills = [...new Set(cs.map(fill).filter(Boolean))].map(f => f + ' ' + cs.filter(c => fill(c) === f).length)
        out[k] = [...cs.filter(c => c.type === 'text').map(c => c.text.trim()), ...fills,
          ...cs.filter(c => /image/.test(c.type)).map(() => 'image'), ...cs.filter(c => c.type === 'field').map(() => 'field'),
          ...cs.filter(c => c.type === 'link').map(c => 'link ' + c.href)].filter(Boolean).join(' ')
      }
      return out` })
    if (r) {
      const at = names => same(r, cases, names)
      test('C3-50: a content-visibility:hidden box draws its own box and none of its contents', () =>
        at(['block', 'border', 'pseudo', 'marker', 'nested', 'flex', 'inlineBlock', 'cell', 'caption']))
      test('C3-50: nor its replaced content, its fields, its links or its positioned boxes', () =>
        at(['replacedInside', 'image', 'svg', 'field', 'links', 'positioned']))
      test('C3-50: hidden=until-found and a closed details draw none of their content', () => at(['untilFound', 'details']))
      test('C3-50: a counter in skipped content counts nothing; the skipped box itself still counts', () => at(['counters']))
      test('C3-50: a template whose body or :root is content-visibility:hidden draws none of its content', () => at(['body', 'root']))
      test('C3-50 guard: content-visibility:hidden on an inline, a ruby, a table row, a table or display:contents skips nothing', () =>
        at(['inline', 'row', 'table', 'ruby', 'contents']))
    }
  }

  // Headers, filters, forms, links and limits

  {
    // six pages, each with a header from the callback; the header's own @font-face, a drop-shadowed name in it, an
    // inline SVG logo with its own <style>
    const own = '<style>@font-face{font-family:H;src:url(font.ttf)}</style>'
    const shadowed = '<div style="font:12px H;filter:drop-shadow(2px 2px 2px #000);height:30px;width:200px">Header text</div>'
    const logo = '<svg width="50" height="50" viewBox="0 0 50 50"><style>.a{fill:red}</style><rect class="a" width="50" height="50"/></svg>'
    const headers = {
      textOwnFont: `() => ${JSON.stringify(own + shadowed)}`,
      svgStyle: `() => ${JSON.stringify(logo)}`,
      numbered: `(p, n) => ${JSON.stringify(own + shadowed + logo)} + '<div style="font:12px H">Page ' + p + ' of ' + n + '</div>'`,
    }
    const r = await page({ script: `
      const content = ${JSON.stringify(T14)} + '<p style="height:1000px">P</p>'.repeat(6)
      const out = {}
      ${Object.entries(headers).map(([k, fn]) => `out.${k} = toB64(await D.renderHTMLtoPDF(content, { size: 'A4' }, { security: null, header: ${fn} }))`).join('\n')}
      return out` })
    if (r) {
      // the image objects a PDF holds, and the fonts its pages use
      const images = b64 => latin1(b64).split('/Subtype /Image').length - 1
      const fonts = b64 => {
        const pdf = readPdf(Buffer.from(b64, 'base64')), d = pdf.doc, used = new Set()
        for (let p = 1; p <= pdf.numPages; p++) for (const ref of d.resolve(d.resolve(d.resolve(pdf.getPage(p).dict.get('Resources')).get('Font')) ?? new Map()).values()) used.add(ref.num)
        return used.size
      }
      const pages = b64 => readPdf(Buffer.from(b64, 'base64')).numPages
      test('B3-05: a header drawn alike on every page is rasterized once, its text in its own font included', () => {
        eq(pages(r.textOwnFont), 6)
        ok(images(r.textOwnFont) <= 2, `${images(r.textOwnFont)} image objects (a raster and its mask)`)
      })
      test('B3-05: an inline SVG logo with a <style> of its own is rasterized once', () => {
        ok(images(r.svgStyle) <= 2, `${images(r.svgStyle)} image objects`)
      })
      test('B3-05: a numbered header shares its fonts and its unchanged rasters across pages', () => {
        eq(pages(r.numbered), 6)
        ok(images(r.numbered) <= 4, `${images(r.numbered)} image objects for the shadowed name and the logo`)
        eq(fonts(r.numbered), 2, 'the content\'s font and the header\'s')
      })
    }
  }
  {
    // a filtered element's text drawn again invisibly over its raster, tagged, as the untagged export looks
    const outlined = '<div style="font-size:60px;filter:blur(6px);color:#fff;-webkit-text-stroke:3px rgba(255,0,0,.99)">Outlined</div>'
    const photo = '<div style="filter:blur(1px)"><p>Caption</p><img src="photo.png" alt="Photo" width="100" height="100"></div>'
    const secret = '<p style="filter:blur(4px)">Blurword</p><p style="filter:blur(4px)" aria-hidden="true">Hiddenword</p><p>Plainword</p>'
    const r = await page({ files: { 'photo.png': Buffer.from(png(64, 64, [0, 128, 0, 255])) }, script: `
      const pdf = (html, options) => D.renderHTMLtoPDF(${JSON.stringify(T14)} + html, { size: 'A4' }, { security: null, ...options }).then(toB64)
      const ua = { pdfUA: true, metadata: { title: 'T' } }
      return {
        outlined: await pdf(${JSON.stringify(outlined)}), outlinedTagged: await pdf(${JSON.stringify(outlined)}, { taggedPdf: true }),
        photo: await pdf(${JSON.stringify(photo)}), photoTagged: await pdf(${JSON.stringify(photo)}, ua),
        secret: await pdf(${JSON.stringify(secret)}, ua),
      }` })
    if (r) {
      // saturated red pixels on page 1 at 96 dpi
      const strongRed = b64 => {
        const { px } = at96(Buffer.from(b64, 'base64'))
        let n = 0
        for (let i = 0; i < px.length; i += 3) if (px[i] > 230 && px[i + 1] < 40 && px[i + 2] < 40) n++
        return n
      }
      const images = b64 => latin1(b64).split('/Subtype /Image').length - 1
      if (POPPLER) test('B3-09: the invisible text over a filtered element draws neither its fill nor its stroke', () => {
        eq(strongRed(r.outlined), 0, 'untagged')
        eq(strongRed(r.outlinedTagged), 0, 'tagged')
      })
      test('O3-24: an image under a filter is in the raster only, tagged or not, its Figure kept', () => {
        eq(images(r.photoTagged), images(r.photo), 'image objects tagged and untagged')
        ok(tree(r.photoTagged).includes('Document>Div>Figure>MCR'), tree(r.photoTagged).join('\n'))
      })
      test('S3-09 guard: tagged output carries a filtered element\'s text, aria-hidden keeps it out', () => {
        const text = readPdf(Buffer.from(r.secret, 'base64')).getPage(1).text()
        ok(text.includes('Blurword') && text.includes('Plainword') && !text.includes('Hiddenword'), text)
      })
      conformance['B3-09 guard: veraPDF passes every file (ua2)'] = { ua2: { photoTagged: r.photoTagged, secret: r.secret } }
    }
  }
  {
    // form controls named after members every element has, which a form's named properties would stand in for; the
    // sanitized DOM is read in an inert document, where nothing runs
    const form = '<form id="f"><input name="getBoundingClientRect" value="a"><input name="children" value="b">' +
      '<input id="lang" name="c" value="c"><select name="name"><option>d</option></select><input name="submit" value="e">' +
      '<img id="tagName" alt="" src="data:image/png;base64,iVBORw0KGgo="></form><input form="f" name="childNodes" value="g">'
    const internals = (await build({
      stdin: { contents: `export * from './src/capture/prep.ts'`, resolveDir: ROOT, loader: 'ts' },
      bundle: true, write: false, format: 'esm', target: 'es2022', logLevel: 'error',
    })).outputFiles[0].text
    const r = await page({ files: { 'internals.js': internals }, script: `
      const P = await import('./internals.js')
      const inert = document.implementation.createHTMLDocument('')
      const id = P.nextScopeId(), box = inert.createElement('div')
      P.safeInjectParsed(P.parseSafeHTML(${JSON.stringify(form)}, id), box, id)
      const attrs = Array.from(box.querySelectorAll('input, select, img'), el => [el.getAttribute('name'), el.getAttribute('id')].join('/'))
      const f = box.querySelector('form')
      const members = ['getBoundingClientRect', 'children', 'lang', 'tagName', 'childNodes'].filter(m => f[m] instanceof Element)
      let fields
      try {
        const cap = await D.fromHTML(${JSON.stringify(T14 + form)}, { size: 'A4' }, {}, {}, true)
        fields = cap.commands.filter(c => c.type === 'field').map(c => c.value ?? c.display).join()
      } catch (e) { fields = String(e).slice(0, 160) }
      return { attrs, members, fields }` })
    if (r) {
      test('O3-08: the sanitizer drops a control\'s or image\'s name or id that a form would show over an element member', () => {
        eq(JSON.stringify(r.attrs), JSON.stringify(['/', '/', 'c/', 'name/', 'submit/', '/', '/']))
        eq(r.members.join(), '', 'form members shadowed')
      })
      test('O3-08: such a form exports, tagged, with every field', () => eq(r.fields, 'a,b,c,d,e,g'))
    }
  }
  {
    // a filtered element wider than any browser backs a canvas at the raster's scale, a page canvas wider than Chrome's
    const r = await page({ script: `
      const warns = []
      const warn = console.warn
      console.warn = (...a) => { warns.push(String(a[0])); warn(...a) }
      const sizes = async html => {
        const out = []
        for (const c of (await D.fromHTML(html, { size: 'A4' })).commands.filter(c => c.type === 'image')) {
          const bitmap = c.src.length ? await createImageBitmap(new Blob([c.src], { type: 'image/png' })).catch(() => null) : null
          out.push(bitmap ? bitmap.width + 'x' + bitmap.height : c.src.length + ' bytes')
        }
        return out
      }
      return {
        filtered: await sizes('<div style="width:40000px;height:20px;background:rgb(255,0,0);filter:blur(1px)"></div>'),
        canvas: await sizes('<canvas width="70000" height="1" style="display:block;width:100px;height:10px"></canvas>'),
        warns: warns.filter(w => /canvas/.test(w)).length,
      }` })
    if (r) {
      test('O3-10: a filtered element wider than a canvas can be is rasterized smaller, not lost as an empty image', () => {
        eq(r.filtered.length, 1)
        const [w, h] = r.filtered[0].split('x').map(Number)
        ok(w > 0 && w <= 32767 && h > 0, r.filtered[0])
      })
      test('O3-10: a canvas the browser can\'t back is skipped with a warning, not drawn as an empty image', () => {
        eq(`${r.canvas.length} ${r.warns}`, '0 1')
      })
    }
  }
  {
    // one call argument per item, past the ~120,000 a call takes: body classes, fixed elements (display:none, so it's
    // fast), a hidden text node's lines stacked across page 1's end, and 131,401 border lines down 1,301 pages
    const r = await page({ timeoutMs: 300000, script: `
      const N = 130000, F = ${JSON.stringify(T14)}, out = {}
      const cases = {
        classes: '<style>body.c' + (N - 1) + ' p{color:rgb(255,0,0)}</style><body class="' + Array.from({ length: N }, (_, i) => 'c' + i).join(' ') + '"><p>x</p></body>',
        fixed: '<style>i{position:fixed;display:none}</style><p>x</p>' + '<i></i>'.repeat(N),
        lines: '<div style="margin-top:1112px;padding-top:10px;width:1px;font:4px monospace;line-height:0;visibility:hidden">' + 'a '.repeat(N) + '</div><p>x</p>',
        borders: '<p>x</p><table style="border-collapse:collapse"><tr>' + '<td style="padding:0;border-left:1px solid #000;width:5px;height:1460000px"></td>'.repeat(101) + '</tr></table>',
      }
      for (const [k, v] of Object.entries(cases)) {
        try {
          const cap = await D.fromHTML(F + v, { size: 'A4' })
          out[k] = [cap.pageCount, cap.commands.filter(c => c.type === 'line').length, ...cap.commands.filter(c => c.type === 'text').map(c => c.text + ' ' + c.color)].join()
        } catch (e) { out[k] = String(e).slice(0, 120) }
      }
      return out` })
    if (r) {
      test('O3-04: 130,000 classes on the template body reach its root', () => eq(r.classes, '1,0,x 255,0,0'))
      test('O3-04: 130,000 fixed elements are measured without a spread', () => eq(r.fixed, '1,0,x 0,0,0'))
      test('O3-04: a text node of 130,000 lines goes through the page-break pass', () => eq(r.lines, '2,0,x 0,0,0'))
      test('O3-04: a table\'s 131,401 border lines are queued without a spread', () => eq(r.borders, '1301,131401,x 0,0,0'))
    }
  }
  {
    // links to the document's own address with a fragment, as the page's base URL reads it, against Chrome's print of
    // the same links under a <base> of that address: an internal jump, and a /URI once the query or file differs
    const links = here => [`${here}#sec`, 'page.html#sec', '#sec', 'page.html?x=1#sec', 'other.html#sec']
    const target = '<div style="height:1200px"></div><h2 id="sec">Sec</h2>'
    const r = await page({ script: `
      const here = location.href.split('#')[0]
      if (!here.endsWith('/page.html')) throw new Error('served at ' + here)
      const out = {}
      for (const [i, href] of (${links.toString()})(here).entries()) {
        out[i] = toB64(await D.renderHTMLtoPDF(${JSON.stringify(T14)} + '<a href="' + href + '">go</a>' + ${JSON.stringify(target)}, { size: 'A4' }, { security: null }))
      }
      return out` })
    if (r) {
      let chrome = null
      try {
        chrome = await Promise.all(links('https://example.com/doc/page.html').map(async href => {
          const s = (await chromePrint(doc(`<base href="https://example.com/doc/page.html"><a href="${href}">go</a>${target}`))).toString('latin1')
          return /\/Dest\s*\/sec/.test(s) ? 'GoTo' : /\/URI \(https:\/\/example\.com\/doc\/(\S*?)\)/.exec(s)?.[1] ?? 'none'
        }))
      } catch (e) { test('O3-20: Chrome prints the links', () => { throw e }) }
      if (chrome) test('O3-20: a link to the document\'s own address and a fragment is an internal jump, as in Chrome\'s print', () => {
        const daeepdf = Object.values(r).map(b64 => {
          const [a] = readPdf(Buffer.from(b64, 'base64')).getPage(1).annotations()
          return a?.dest ?? a?.url?.replace(/^http:\/\/[^/]+\//, '') ?? 'none'
        })
        eq(JSON.stringify(daeepdf), JSON.stringify(chrome))
      })
    }
  }
  {
    // <a>s that get no annotation (no href, a dropped scheme, a missing id: Chrome's print links none) around blocks,
    // inline, in a fixed element and in a header, and two that get one
    const cases = {
      nameAroundH2: '<a name="x"><h2>Heading</h2></a><p>Body</p>',
      nameAroundP: '<a name="x"><p>Para one</p><div>tail</div></a>',
      missingTarget: '<a href="#nowhere"><p>Card text</p></a>',
      inlineName: '<p>See <a name="y">here</a> now</p>',
      nameAroundList: '<a name="x"><ul><li>Item</li></ul></a><p>Body</p>',
      nameAroundTable: '<a name="x"><table><tr><th>H</th></tr><tr><td>C</td></tr></table></a><p>Body</p>',
      droppedScheme: '<p>Go <a href="javascript:alert(1)">there</a></p>',
      droppedAroundList: '<a href="javascript:void 0"><ul><li>Item</li></ul></a>',
      fixedAndHeader: '<div style="position:fixed;top:0;left:0"><a href="#nowhere">fixed</a></div><p>Body</p><div style="height:1300px"></div><p>End</p>',
      hrefAroundList: '<a href="https://example.com/"><ul><li>Item</li></ul></a>',
      liveTarget: '<a href="#sec"><p>Go</p></a><h2 id="sec">Sec</h2>',
    }
    const r = await page({ script: `
      const out = {}
      for (const [k, v] of Object.entries(${JSON.stringify(cases)})) {
        const header = k === 'fixedAndHeader' ? { header: () => '<a href="#gone" style="font:10px T">head</a>' } : {}
        out[k] = toB64(await D.renderHTMLtoPDF(${JSON.stringify(T14)} + v, { size: 'A4' }, { security: null, pdfUA: true, metadata: { title: 'T' }, ...header }))
      }
      return out` })
    if (r) {
      test('O3-33: an <a> without an annotation is no Link, and no Link is written empty', () => {
        const expected = Object.fromEntries(Object.keys(cases).map(k => [k, k === 'hrefAroundList' || k === 'liveTarget' ? '0 0 1' : '0 0 0']))
        eq(JSON.stringify(Object.fromEntries(Object.entries(r).map(([k, b64]) => [k, linkCounts(b64)]))), JSON.stringify(expected))
      })
      conformance['O3-33 guard: veraPDF passes every file (ua2)'] = { ua2: r }
    }
  }
  {
    // a 40px box-shadow blur on a rasterized box: how far its ink reaches left of the box, against Chrome's print
    const box = '<div style="position:absolute;left:100px;top:100px;width:100px;height:100px;background:rgb(255,255,255);box-shadow:0 0 40px rgb(0,0,0);filter:brightness(1)"></div>'
    const r = POPPLER && await page({ script: `return toB64(await D.renderHTMLtoPDF(${JSON.stringify(T14)} + ${JSON.stringify(box)}, { size: 'A4' }, { security: null }))` })
    if (r) {
      // the first x left of the box, along its middle row, where the page isn't white
      const reach = pdf => { const img = at96(pdf); let x = 0; while (x < 100 && img.at(x, 150).every(v => v === 255)) x++; return 100 - x }
      let chrome = null
      try { chrome = reach(await chromePrint(doc(box))) } catch (e) { test('O3-34: Chrome prints the box', () => { throw e }) }
      if (chrome !== null) test('O3-34: a blurred box-shadow\'s raster reaches as far as Chrome draws it, past 1 x blur', () => {
        const daeepdf = reach(Buffer.from(r, 'base64'))
        ok(chrome > 44 && Math.abs(daeepdf - chrome) <= 3, `daeepdf ${daeepdf} px, Chrome ${chrome} px`)
      })
    }
  }

  // Load waits

  const W = 2000, waiting = await bundleWaiting(W)
  {
    // Loads that outlast the wait: a late <img> above the text, a late font, a late host stylesheet. A filtered image's
    // decodes (createImageBitmap held 2 s a call) keep the capture open while one lands
    const lines = n => Array.from({ length: n }, (_, i) => '<p style="margin:0;height:30px">Line' + (i + 1) + '</p>').join('')
    const r = await page({ timeoutMs: 120000, files: {
      'daeepdf.js': waiting,
      'tall.png': { body: Buffer.from(png(10, 600)), type: 'image/png', delayMs: W + 2000 },
      'bg.png': { body: Buffer.from(png(5, 5)), type: 'image/png', delayMs: W * 0.4 },
      'slow.ttf': { body: readFileSync(FONT), type: 'font/ttf', delayMs: W + 800 },
      'late.css': { body: 'p{color:rgb(255,0,0)!important;margin-top:30px!important}', type: 'text/css', delayMs: W + 2000 },
    }, script: `
      const warns = []
      const warn = console.warn
      console.warn = (...a) => { warns.push(String(a[0])); warn(...a) }
      const decode = window.createImageBitmap
      window.createImageBitmap = (...a) => new Promise(done => setTimeout(done, 2000)).then(() => decode.apply(window, a))
      const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=='
      const slowRaster = '<div style="filter:blur(1px)"><img src="' + PNG + '" width="20" height="20"></div>'
      const texts = cap => cap.commands.filter(c => c.type === 'text' && /^Line/.test(c.text))
      const out = {}

      // an unsized image served 2 s past the deadline above 30 lines, a background well before it
      const image = await D.fromHTML(${JSON.stringify(T14)} + '<img src="tall.png" style="display:block"><div style="width:50px;height:50px;background:url(bg.png)"></div>' + ${JSON.stringify(lines(30))}, { size: 'A4' })
      out.image = { pages: image.pageCount, lines: texts(image).length }

      // this page's own element, its font (three times the size) served 0.8 s after the wait gave up on it
      const style = document.createElement('style')
      style.textContent = '@font-face{font-family:X;src:url(slow.ttf);size-adjust:300%}'
      document.head.append(style)
      const root = document.createElement('div')
      root.style.cssText = 'width:400px'
      root.innerHTML = slowRaster + Array.from({ length: 40 }, (_, i) => '<div style="font:16px X, serif;background:rgb(0,0,255)">Row ' + i + '</div>').join('')
      document.body.append(root)
      void root.offsetHeight
      const before = warns.length
      const font = await D.fromDOM(root, { size: 'A4' })
      out.font = { pages: font.pageCount, rows: font.commands.filter(c => c.type === 'rect' && c.fill?.join() === '0,0,255').length, warns: warns.slice(before).filter(w => /again/.test(w)).length }
      root.remove()

      // a host stylesheet the export's frame gets 2 s past the deadline, turning text red; this page doesn't load it
      // (its type), so the frame's request isn't held behind its own
      const link = document.createElement('link')
      link.rel = 'stylesheet'
      link.type = 'text/plain'
      link.href = 'late.css'
      document.head.append(link)
      const sheet = await D.fromHTML(${JSON.stringify(T14)} + slowRaster + ${JSON.stringify(lines(30))}, { size: 'A4' })
      out.sheet = { lines: texts(sheet).length, red: texts(sheet).filter(c => c.color.join() === '255,0,0').length }
      link.remove()
      return out` })
    if (r) {
      test('B3-10: an image still loading at the deadline is stopped, so it can\'t move the text under the capture', () => {
        eq(`${r.image.pages} ${r.image.lines}`, '1 30')
      })
      test('B3-10: a font that arrives during the capture makes it capture again, with a warning', () => {
        // a row a page break splits paints a piece on each page
        ok(r.font.rows >= 40 && r.font.pages >= 3, `${r.font.rows} row pieces on ${r.font.pages} pages`)
        eq(r.font.warns, 1)
      })
      test('D3-07: a host stylesheet still loading at the deadline is dropped from the export\'s frame', () => {
        eq(`${r.sheet.lines} ${r.sheet.red}`, '30 0')
      })
    }
  }
  {
    // a header <img> whose first request never answers, later ones within the wait: the content moves down by the
    // header's height, plain being the header as the deadline leaves it, its <img> stopped
    let lateAsked = 0
    const r = await page({ files: {
      'daeepdf.js': waiting,
      'late.png': { body: Buffer.from(png(10, 300)), type: 'image/png', get delayMs() { return lateAsked++ ? 1000 : 600000 } },
    }, script: `
      const content = '<div style="height:1900px;background:rgb(0,0,255)"></div>'
      const headerH = cap => -cap.commands.find(c => c.type === 'transform-push')?.matrix[5]
      const plain = await D.fromHTML(content, { size: 'A4' }, {}, { header: () => '<div>H<img style="display:block"></div>' })
      const late = await D.fromHTML(content, { size: 'A4' }, {}, { header: () => '<div>H<img src="late.png" style="display:block"></div>' })
      return { headerH: headerH(late), plainH: headerH(plain), pages: late.pageCount, images: late.commands.filter(c => c.type === 'image').length }` })
    if (r) test('C3-07: a header <img> given up on stays out of every later band, which keeps the height measured before the break pass', () =>
      eq(`${r.headerH} ${r.pages} ${r.images}`, `${r.plainH} 2 0`))
  }
  {
    // late.ttf: S at twice the size, its first request (the engine's) never answered, later ones at once; T falls back
    let lateAsked = 0
    const r = await page({ files: {
      'daeepdf.js': waiting,
      'late.ttf': { body: readFileSync(FONT), type: 'font/ttf', get delayMs() { return lateAsked++ ? 0 : 600000 } },
    }, script: `
      const face = (family, url, more = '') => '<style>@font-face{font-family:' + family + ';src:url(' + url + ')' + more + '}</style>'
      const words = face('T', 'font.ttf') + '<p style="margin:0;width:300px;font:16px S, T">' + 'word '.repeat(40) + '</p>'
      const late = face('S', 'late.ttf', ';size-adjust:200%')
      const textAt = cap => cap.commands.filter(c => c.type === 'text').map(c => c.font.split('/').pop() + ' ' + Math.round(c.x) + ' ' + Math.round(c.y)).join('|')
      return {
        late: textAt(await D.fromHTML(late + words, { size: 'A4' })),
        fallback: textAt(await D.fromHTML(words, { size: 'A4' })),
        next: textAt(await D.fromHTML(late + words, { size: 'A4' })),
      }` })
    if (r) {
      test('C3-30: a face given up on lays out in its fallback, as the PDF draws it, though the frame\'s own request would answer', () =>
        eq(r.late, r.fallback))
      test('C3-30 guard: the next export asks for that face again and draws with it', () => ok(/^S /.test(r.next), r.next.slice(0, 40)))
    }
  }

  // Generated content and the root's boxes

  if (POPPLER) {
    // contain: style scopes counters (CSS Containment 2): an increment or set inside of a counter from outside nests an
    // instance only the element and its descendants see; the contained element's own counters stay outside
    const P = (cls, t) => `<span class="${cls}">${t}</span> `
    const box = (style, inner) => `<span style="display:inline-block;${style}">${inner}</span>`
    const around = inner => `<div style="counter-reset:c">${P('x', 'one')}${inner}${P('x', 'three')}</div>`
    const list = items => `<ol style="margin:0;padding:0;list-style-position:inside">${items}</ol>`
    const cases = {
      'contain: style': around(box('contain:style', P('x', 'two') + P('x', 'two-b'))),
      'counters() inside': `<div style="counter-reset:c">${P('y', 'one')}${box('contain:style', P('y', 'two'))}${P('y', 'three')}</div>`,
      'contain: content': around(box('contain:content', P('x', 'two'))),
      'contain: strict': around(box('contain:strict;width:80px;height:24px', P('x', 'two'))),
      'content-visibility: auto': around(box('content-visibility:auto', P('x', 'two'))),
      'contain: layout paint, which doesn\'t': around(box('contain:layout paint', P('x', 'two'))),
      'its own pseudo-element': around(`<span class="x" style="display:inline-block;contain:style">two</span> `),
      'a counter-set inside': around(box('contain:style', `<span style="counter-set:c 7">${P('x', 'two')}</span>`)),
      'a reset inside': around(box('contain:style', `<span style="counter-reset:c 5"></span>${P('x', 'two')}`)),
      'nested containment': around(box('contain:style', P('x', 'two') + box('contain:style', P('x', 'deep')) + P('x', 'two-b'))),
      'an inline span': around(`<span style="contain:style">${P('x', 'two')}</span>`),
      'a list item contained': list('<li>a</li><li style="contain:style">b</li><li>c</li>'),
      'a list item in a contained div': list('<li>a</li><div style="contain:style"><li>b</li></div><li>c</li>'),
      'a list inside': `<div style="contain:style">${list('<li>a</li><li>b</li>')}</div>`,
    }
    let ours = null, chrome = null
    try {
      const got = await printEach({ text: textPage(cases, '.x::before{counter-increment:c;content:counter(c) ". "}.y::before{counter-increment:c;content:counters(c, ".") " "}') })
      ;[ours, chrome] = pair(got.text).map(caseTexts)
    } catch (e) { test('Style containment: pages run', () => { throw e }) }
    if (ours) Object.keys(cases).forEach((name, i) => test(`Style containment: ${name} counts as Chrome prints it`, () => eq(ours[i], chrome[i])))
  }
  if (POPPLER) {
    // Quotes in content (CSS Generated Content 3): open-quote, close-quote and no- forms at one depth document-wide, a
    // style containment's changes kept inside it; auto's marks by language as Chrome has them, a <q>'s by its parent's
    const nest = '<q>a<q>b<q>c</q></q></q>'
    const cases = {
      'nested q': nest,
      'a close past the outermost': '<span class="c">x</span><q>y</q>',
      'no-open-quote and no-close-quote': '<span class="no">x</span><q>y</q><span class="nc">z</span><q>w</q>',
      'quotes: none': '<q style="quotes:none">a<q>b</q></q>',
      'the author\'s pairs, the last for deeper ones': `<q style="quotes:'<' '>' '[' ']'">${nest}</q>`,
      'a lang on the q': '<span lang="fr"><q lang="de">a<q>b</q></q></span>',
      'a lang on another element': '<span lang="fr"><span class="o" lang="de">x</span></span><span class="c"></span>',
      'a style containment': '<q>a<span style="display:inline-block;contain:style"><q>b</q><span class="o">c</span></span><q>d</q></q>',
      'with strings, attr() and a counter': '<ol style="margin:0;padding:0;list-style:none"><li class="mix" data-x="v">t</li></ol><span class="c"></span>',
      'in a ::marker, nesting with the document\'s': '<ul style="margin:0;padding:0 0 0 40px"><li class="mq">x<q>y</q></li></ul><span class="c"></span>',
      'in a hidden item\'s ::marker, which nests all the same': '<ul style="margin:0;padding:0 0 0 40px"><li class="mq" style="visibility:hidden">x</li></ul><q>z</q><span class="c"></span>',
      'in a style-contained item\'s ::marker, kept inside it': '<ul style="margin:0;padding:0 0 0 40px"><li class="mq" style="contain:style">x</li></ul><q>z</q>',
      ...Object.fromEntries('de fr fr-ch fr-ca it pt-ao pt-br es-us es ru bg pl hu sr-latn fi nb nl ar zh-hant-tw ja de_CH DE-AT x-foo'.split(' ')
        .map(lang => [`quotes: auto in ${lang}`, `<span lang="${lang}">${nest}</span>`])),
    }
    let ours = null, chrome = null
    try {
      const got = await printEach({ text: textPage(cases, '.o::before{content:open-quote}.c::after{content:close-quote}.no::before{content:no-open-quote}' +
        '.nc::after{content:no-close-quote}.mix::before{content:"<" attr(data-x) ">" open-quote counter(list-item)}.mq::marker{content:open-quote "a"}') })
      ;[ours, chrome] = pair(got.text).map(caseTexts)
    } catch (e) { test('Quotes: pages run', () => { throw e }) }
    // the marks only: the suite font has no CJK brackets, and each renderer falls back to its own font, spaced apart
    const marks = text => text.replace(/\s/g, '')
    if (ours) Object.keys(cases).forEach((name, i) => test(`Quotes: ${name}, as Chrome prints it`, () => eq(marks(ours[i]), marks(chrome[i]))))
  }
  if (POPPLER) {
    // Images in content as Chrome lays out a pseudo-element's: url() at its own size, a viewBox-only SVG and a gradient
    // as wide as their block and, where that's definite, as tall; a ::marker's sized one on the baseline, others none
    const svg = size => `<svg xmlns="http://www.w3.org/2000/svg" ${size}><rect width="30" height="20" fill="blue"/></svg>`
    const files = { 'red.png': Buffer.from(png(40, 16)), 'blue.svg': { body: svg('width="30" height="20"'), type: 'image/svg+xml' },
      'ratio.svg': { body: svg('viewBox="0 0 30 20"'), type: 'image/svg+xml' } }
    const before = { i: 'url(red.png)', t: '"ab" url(red.png) "cd"', a: 'url(red.png) / "alt"', two: 'url(red.png) url(blue.svg)', s: 'url(blue.svg)',
      r: 'url(ratio.svg)', m: 'url(missing.png)', g: 'linear-gradient(red,blue)', rg: 'radial-gradient(red,blue)', gt: '"ab" linear-gradient(red,blue) "cd"' }
    const marker = { mi: 'url(red.png)', mt: '"<" url(red.png) ">"', ms: 'url(blue.svg) "z"', mg: 'linear-gradient(red,blue)', mr: 'url(ratio.svg)' }
    const style = Object.entries(before).map(([cls, content]) => `.${cls}::before{content:${content}}`).join('') +
      Object.entries(marker).map(([cls, content]) => `.${cls}::marker{content:${content}}`).join('') +
      '.w{width:150px}.block::before{display:block}.tall::before{height:40px}.sized::before{display:inline-block;width:50px;height:30px}' +
      'ul{margin:0;padding:0 0 0 60px}.inside{list-style-position:inside}.big{font-size:32px}'
    const cases = {
      'an image': '<span class="i">x</span>',
      'an image between strings': '<span class="t">x</span>',
      'an image with alt text': '<span class="a">x</span>',
      'an image on a block pseudo-element': '<div class="i block">x</div>',
      'two images': '<span class="two">x</span>',
      'an SVG with a size': '<span class="s">x</span>',
      'an SVG with only a viewBox': '<div class="w"><span class="r">x</span></div>',
      'an image that fails to load': '<span class="m">x</span>',
      'a linear gradient in a block of definite height': '<span class="g">x</span>',
      'a radial gradient in a block of definite height': '<span class="rg">x</span>',
      'a gradient in a block of auto height': '<div class="w"><span class="g">x</span></div>',
      'a gradient on a block pseudo-element of auto height': '<div class="w"><div class="g block">x</div></div>',
      'a gradient on a block pseudo-element 40px tall': '<div class="w"><div class="g block tall">x</div></div>',
      'a gradient on a sized inline-block pseudo-element': '<span class="g sized">x</span>',
      'a gradient between strings': '<div class="w"><span class="gt">x</span></div>',
      'an image as a ::marker': '<ul><li class="mi">x</li></ul>',
      'an image between strings as a ::marker': '<ul><li class="mt">x</li></ul>',
      'an SVG and a string as a ::marker': '<ul><li class="ms">x</li></ul>',
      'an image as an inside ::marker': '<ul><li class="mi inside">x</li></ul>',
      'an image as a ::marker in a larger font': '<ul><li class="mi big">x</li></ul>',
      'a gradient as a ::marker': '<ul><li class="mg">x</li></ul>',
      'an SVG with only a viewBox as a ::marker': '<ul><li class="mr">x</li></ul>',
    }
    let ours = null, chrome = null
    try {
      const got = await printEach({ ink: inkPage(cases, style, 130) }, { files })
      ;[ours, chrome] = pair(got.ink).map(pdf => rowInk(pdf, Object.keys(cases).length, 130))
    } catch (e) { test('Images in content: pages run', () => { throw e }) }
    if (ours) Object.keys(cases).forEach((name, i) => test(`Images in content: ${name}, where Chrome prints it`, () =>
      ok(near(ours[i], chrome[i]), `daeepdf ${ours[i]}, Chrome ${chrome[i]}`)))
  }
  if (POPPLER) {
    // A <details> without a <summary> shows its shadow tree's default one, "Details" and its marker, which no author
    // rule reaches and no selector sees beside the details' own children
    const body = '<p style="margin:0">body</p>'
    const cases = {
      'closed': `<details>${body}</details>`,
      'open': `<details open>${body}</details>`,
      'with a summary not first': `<details open>${body}<summary>S</summary></details>`,
      'under author summary rules': `<div class="auth"><details open>${body}</details></div>`,
      'right to left': `<details dir="rtl">${body}</details>`,
      'with its first child hidden by :first-child': `<details open class="first">${body}<p style="margin:0">second</p></details>`,
      'with a summary deeper down, not its own': '<details open><div><summary>inner</summary></div></details>',
    }
    const style = '.auth summary{color:red;font-weight:bold}.auth summary::marker{content:"* "}.auth summary::before{content:"B "}' +
      '.first>:first-child{display:none}'
    let ours = null, chrome = null, inked = null
    try {
      const got = await printEach({ text: textPage(cases, style), ink: inkPage(cases, style, 60) })
      ;[ours, chrome] = pair(got.text).map(caseTexts)
      inked = pair(got.ink).map(pdf => rowInk(pdf, Object.keys(cases).length, 60))
    } catch (e) { test('Default summary: pages run', () => { throw e }) }
    if (ours) Object.keys(cases).forEach((name, i) => test(`Default summary: ${name}, as Chrome prints it`, () => {
      eq(ours[i], chrome[i])
      ok(near(inked[0][i], inked[1][i]), `daeepdf ${inked[0][i]}, Chrome ${inked[1][i]}`)
    }))
  }
  if (POPPLER) {
    // A default summary's label is in Chrome's UI language, as its own print shows it: of Chromium's translations, the
    // one laid out as the default summary is. Each language is a Chrome of its own, so they run side by side
    await Promise.all(['es', 'pl', 'ja'].map(async lang => {
      let texts = null
      try {
        const got = await printEach({ p: [head('') + '<details></details><p style="margin:0">after</p></body></html>', 300] }, { lang })
        texts = pair(got.p).map(pdf => poppler('pdftotext', [pdf, '-']).toString().replace(/\s+/g, ' ').trim())
      } catch (e) { test(`Default summary in Chrome's UI language (${lang}): pages run`, () => { throw e }) }
      // the suite font has no CJK, so each renderer draws a CJK label from a font of its own: only the text compares
      if (texts) test(`Default summary in Chrome's UI language (${lang}), as Chrome prints it`, () => eq(texts[0], texts[1]))
    }))
  }
  if (POPPLER) {
    // A default summary a page's end cuts starts the next page, as a real one's line does; the details' box stays,
    // its background running to the page's end
    const body = '<p style="margin:0">body</p>'
    const cases = {
      'closed': `<details>${body}</details>`,
      'open': `<details open>${body}</details>`,
      'with padding and a background': `<details open style="padding-top:6px;background:rgb(255,255,136)">${body}</details>`,
      'a real summary': `<details><summary>Details</summary>${body}</details>`,
      'a closed details\' forced break, in content that doesn\'t print': [`<details><summary>S</summary><div style="break-before:page">${body}</div></details>after`, 0],
    }
    // per page, the rows of its dark ink and of its yellow, [y0, y1] in CSS px at 96 dpi or null
    const bands = pdf => pagesAt96(pdf).map(img => [(r, g, b) => r + g + b < 300, (r, g, b) => r > 230 && g > 230 && b < 170]
      .map(hit => inkBox(img, hit)).map(box => box && [box[1], box[3]]))
    let got = null
    try {
      got = await printEach(Object.fromEntries(Object.entries(cases).map(([name, c]) => {
        const [html, gap = 390] = [c].flat()
        return [name, [head('') + `<div style="height:${gap}px"></div>` + html + '</body></html>', 300]]
      })))
    } catch (e) { test('Default summary at a page\'s end: pages run', () => { throw e }) }
    if (got) for (const name of Object.keys(cases)) test(`Default summary at a page's end: ${name}, as Chrome prints it`, () => {
      const [a, b] = pair(got[name]).map(bands)
      ok(a.length === b.length && a.every(([ink, fill], i) => near(ink, b[i][0]) && near(fill, b[i][1])), `daeepdf ${JSON.stringify(a)}, Chrome ${JSON.stringify(b)}`)
    })
  }
  if (POPPLER) {
    // A contained html or body keeps the body's background to the body's own box, not the page, an html background
    // staying the page's (CSS Containment 2); margins 0, as the template's root has none of the body's 8px
    const tall = h => `<div style="height:${h}px"></div>`
    const cases = {
      'no containment': ['', tall(20)],
      ...Object.fromEntries(['paint', 'layout', 'style', 'size', 'inline-size', 'content', 'strict'].map(c => [`contain: ${c}`, [`body{contain:${c}}`, tall(20)]])),
      'content-visibility: auto': ['body{content-visibility:auto}', tall(20)],
      'content-visibility: hidden': ['body{content-visibility:hidden}', tall(20)],
      'container-type: inline-size': ['body{container-type:inline-size}', tall(20)],
      'contain: paint on html': ['html{contain:paint}', tall(20)],
      'an html background, contained': ['html{contain:paint;background:rgb(255,0,0)}', tall(20)],
      'an auto height': ['body{contain:paint;height:auto}', tall(20)],
      'an auto height two pages tall': ['body{contain:paint;height:auto}', tall(1500)],
    }
    let got = null
    try {
      got = await printEach(Object.fromEntries(Object.entries(cases).map(([name, [css, body]]) =>
        [name, head(`body{margin:0;background:rgb(255,0,0);height:100px}${css}`) + body + '</body></html>'])))
    } catch (e) { test('Contained body background: pages run', () => { throw e }) }
    if (got) for (const name of Object.keys(cases)) test(`Contained body background: ${name}, where Chrome prints it`, () => {
      const [a, b] = pair(got[name]).map(redBoxes)
      ok(nearPages(a, b), `daeepdf ${JSON.stringify(a)}, Chrome ${JSON.stringify(b)}`)
    })
  }
  if (POPPLER) {
    // html and body are two boxes, as Chrome lays a document out: the page takes html's background, else body's, which
    // body's own box then leaves out; an image on it is placed on html's box and runs on across pages
    const colors = { R: [255, 0, 0], B: [0, 0, 255], G: [0, 255, 0] }
    // per page, the box of each color, [x0, y0, x1, y1] in CSS px at 96 dpi or null
    const boxesOf = pdf => pagesAt96(pdf).map(img => Object.fromEntries(Object.entries(colors)
      .map(([k, rgb]) => [k, inkBox(img, (...px) => rgb.every((v, j) => Math.abs(v - px[j]) < 60))]).filter(([, box]) => box)))
    const tall = (h, style = '') => `<div style="height:${h}px;${style}"></div>`
    const cases = {
      'html and body backgrounds': ['html{background:rgb(255,0,0)}body{margin:20px;height:100px;background:rgb(0,0,255)}', ''],
      'a body background alone': ['body{margin:20px;height:100px;background:rgb(255,0,0)}', ''],
      'an html background alone': ['html{background:rgb(255,0,0)}body{margin:20px;height:100px}', tall(50, 'background:rgb(0,0,255)')],
      'html\'s margin, border and padding around body': ['html{margin:10px;border:5px solid rgb(0,255,0);padding:15px;background:rgb(255,0,0)}' +
        'body{margin:0;height:60px;background:rgb(0,0,255)}', ''],
      'html\'s border over two pages': ['html{border:6px solid rgb(0,255,0)}body{margin:0}', tall(1500)],
      'body with padding, paint contained': ['body{margin:0;padding:20px;height:100px;contain:paint}', tall(300, 'background:rgb(255,0,0)')],
      'body\'s overflow hidden, the page\'s': ['body{margin:0;height:100px;overflow:hidden}', tall(300, 'background:rgb(255,0,0)')],
      'body\'s overflow hidden under html\'s': ['html{overflow:hidden}body{margin:0;height:100px;overflow:hidden}', tall(300, 'background:rgb(255,0,0)')],
      'html and body classes and ids': ['.h{background:rgb(255,0,0)}#b{margin:20px;height:50px;background:rgb(0,0,255)}', '', ' class="h"', ' id="b"'],
    }
    // a page image, red over blue every 24px, where page 2 picks it up: html's margin, border and padding, its
    // background-origin and body's margin move none of it (only its position)
    const images = {
      'body\'s image on the page': 'body{margin:0;background:url(s.png)}',
      'html\'s image on the page': 'html{background:url(s.png)}body{margin:0}',
      'html\'s image, html with margin, border and padding': 'html{margin-top:9px;border-top:3px solid transparent;padding:7px;background:url(s.png) content-box}body{margin:0}',
      'body\'s image, body with a margin, placed 3px down': 'body{margin:6px 0 0;background:url(s.png) 0 3px}',
    }
    // where the image's red and blue change down page 2 at 384 dpi (the PNG's rows are whole pixels), in CSS px
    const edges = pdf => {
      const { px } = raster(pdf, ['-r', '384', '-f', '2', '-l', '2', '-x', '2800', '-W', '1', '-H', '400']), out = []
      for (let y = 0, prev = ''; y < 400; y++, prev = out.at(-1)?.[0]) {
        const k = px[y * 3] > px[y * 3 + 2] ? 'R' : 'B'
        if (k !== prev) out.push([k, y / 4])
      }
      return out
    }
    let got = null
    try {
      got = await printEach({
        ...Object.fromEntries(Object.entries(cases).map(([name, [css, body, htmlAttrs = '', bodyAttrs = '']]) =>
          [name, head(css).replace('<html>', `<html${htmlAttrs}>`).replace('<body>', `<body${bodyAttrs}>`) + body + '</body></html>'])),
        ...Object.fromEntries(Object.entries(images).map(([name, css]) =>
          [name, head(css) + Array.from({ length: 80 }, () => '<div style="height:20px"></div>').join('') + '</body></html>'])),
      }, { files: { 's.png': stripePng() } })
    } catch (e) { test('html and body: pages run', () => { throw e }) }
    const nearColors = (a, b) => a.length === b.length && a.every((p, i) => Object.keys(colors).every(k => near(p[k] ?? null, b[i][k] ?? null)))
    if (got) for (const name of Object.keys(cases)) test(`html and body: ${name}, as Chrome prints it`, () => {
      const [a, b] = pair(got[name]).map(boxesOf)
      ok(nearColors(a, b), `daeepdf ${JSON.stringify(a)}, Chrome ${JSON.stringify(b)}`)
    })
    if (got) for (const name of Object.keys(images)) test(`html and body: ${name}, on page 2 as Chrome prints it`, () => {
      const [a, b] = pair(got[name]).map(edges)
      ok(a.length === b.length && a.every(([k, y], i) => k === b[i][0] && Math.abs(y - b[i][1]) <= 0.5),
        `daeepdf ${JSON.stringify(a.slice(0, 5))}…, Chrome ${JSON.stringify(b.slice(0, 5))}…`)
    })
  }
  if (POPPLER) {
    // Paint containment on html or body clips what overflows it to its box, as on any element (CSS Containment 2); a
    // red box 300px tall in a body 100px tall, and one placed past it
    const red = 'background:rgb(255,0,0)', tall = `<div style="height:300px;${red}"></div>`
    const cases = {
      'contain: paint': ['body{contain:paint}', tall], 'contain: content': ['body{contain:content}', tall],
      'contain: strict': ['body{contain:strict}', tall], 'contain: paint on html': ['html{contain:paint;height:100px}', tall],
      'an absolute box past it': ['body{contain:paint}', `<div style="position:absolute;left:20px;top:150px;width:40px;height:40px;${red}"></div>`],
      'contain: layout, unclipped': ['body{contain:layout}', tall], 'no containment, unclipped': ['', tall],
    }
    let got = null
    try { got = await printEach(Object.fromEntries(Object.entries(cases).map(([name, [css, body]]) => [name, head(`body{margin:0;height:100px}${css}`) + body + '</body></html>']))) } catch (e) {
      test('Contained root clip: pages run', () => { throw e })
    }
    if (got) for (const name of Object.keys(cases)) test(`Contained root clip: ${name}, as Chrome prints it`, () => {
      const [a, b] = pair(got[name]).map(redBoxes)
      ok(nearPages(a, b), `daeepdf ${JSON.stringify(a)}, Chrome ${JSON.stringify(b)}`)
    })
  }
  if (POPPLER) {
    // A collapsed table's part off the grid (offset or transformed, itself, its row or group) paints its background
    // inside its borders, which stay with the grid, as Chrome prints it; one in place, its border box. Gray borders
    const cell = (style, text = '') => `<td style="border:10px solid rgb(128,128,128);width:100px;height:60px;${style}">${text}</td>`
    const table = (row, rowStyle = '') => `<table style="border-collapse:collapse;margin:20px"><tr style="${rowStyle}">${row}</tr></table>`
    const red = 'background:rgb(255,0,0)'
    const cases = {
      'a moved cell': table(cell(`position:relative;left:30px;top:20px;${red}`) + cell('')),
      'a cell moved up and left': table(cell('') + cell(`position:relative;left:-25px;top:-15px;${red}`)),
      'a moved row': table(cell('') + cell(''), `position:relative;left:30px;top:20px;${red}`),
      'a cell in place': table(cell(red) + cell('')),
      'a cell under opacity, in place': table(cell(`opacity:0.99;${red}`) + cell('')),
      'a cell under an identity transform': table(cell(`transform:translateX(0);${red}`) + cell('')),
      'a sticky cell, in place': table(cell(`position:sticky;top:0;${red}`) + cell('')),
      'a relative cell not moved': table(cell(`position:relative;${red}`) + cell('')),
      'a row in place': table(cell('') + cell(''), red),
      'a cell in a moved row': table(cell(red) + cell(''), 'position:relative;left:30px;top:20px'),
      'a rotated cell': table(cell(`transform:rotate(10deg);${red}`) + cell('')),
      'a moved row group': `<table style="border-collapse:collapse;margin:20px"><tbody style="position:relative;left:30px;top:20px;${red}"><tr>${cell('')}${cell('')}</tr></tbody></table>`,
    }
    let got = null
    try { got = await printEach(Object.fromEntries(Object.entries(cases).map(([name, body]) => [name, head('body{margin:0}') + body + '</body></html>']))) } catch (e) {
      test('Moved collapsed part: pages run', () => { throw e })
    }
    if (got) for (const name of Object.keys(cases)) test(`Moved collapsed part: ${name}, its background where Chrome prints it`, () => {
      const [a, b] = pair(got[name]).map(redBoxes)
      ok(nearPages(a, b), `daeepdf ${JSON.stringify(a)}, Chrome ${JSON.stringify(b)}`)
    })
  }
  if (POPPLER) {
    // A visibility: collapse row takes no room on screen, but Chrome's print gives it its content's height (its own and
    // its cells' heights aside) and no spacing after it, its borders drawn in a collapsed table: the red row's place
    const red = '<tr style="background:rgb(255,0,0)"><td>c</td></tr>', gone = (td = '<td>b</td>') => `<tr style="visibility:collapse">${td}</tr>`
    const table = (rows, style = '') => `<table style="margin:20px;${style}"><tr><td>a</td></tr>${rows}${red}</table>`
    const cases = {
      'a collapsed row': table(gone()), 'its own height aside': table(gone('<td style="height:60px">b</td>')),
      'under wide spacing': table(gone(), 'border-spacing:10px'), 'two of them': table(gone() + gone()),
      'padded, two lines': table(gone('<td style="padding:20px">b<br>b</td>')), 'in a collapsed table': table(gone(), 'border-collapse:collapse'),
      'its borders in a collapsed table': `<table style="margin:20px;border-collapse:collapse"><tr><td>a</td></tr>` +
        `${gone('<td style="border:3px solid rgb(255,0,0)">b</td>')}<tr><td>c</td></tr></table>`,
      'none collapsed': table(''),
    }
    let got = null
    try { got = await printEach(Object.fromEntries(Object.entries(cases).map(([name, body]) => [name, head('body{margin:0;font:16px T}') + body + '</body></html>']))) } catch (e) {
      test('Collapsed row: pages run', () => { throw e })
    }
    if (got) for (const name of Object.keys(cases)) test(`Collapsed row: ${name}, as Chrome prints it`, () => {
      const [a, b] = pair(got[name]).map(redBoxes)
      ok(nearPages(a, b), `daeepdf ${JSON.stringify(a)}, Chrome ${JSON.stringify(b)}`)
    })
  }
  if (POPPLER) {
    // A ::marker mixing strings and images takes the order Chrome's bidi gives it in its box, right to left in a
    // right-to-left list; per row, where its red image and its dark text land
    const marker = { a: '"ab " url(red.png)', b: 'url(red.png) " ab"', c: '"<" url(red.png) ">"', d: 'counter(list-item) ". " url(red.png)',
      e: 'url(red.png) "1" url(red.png)' }
    const style = Object.entries(marker).map(([cls, content]) => `.${cls}::marker{content:${content}}`).join('') +
      'ul{margin:0;padding:0 80px}li{height:30px;margin-bottom:20px}'
    const list = (cls, dir) => `<ul dir="${dir}"><li class="${cls}">x</li></ul>`
    const cases = Object.fromEntries(Object.keys(marker).flatMap(cls => [[`${marker[cls]}, right to left`, list(cls, 'rtl')], [`${marker[cls]}, left to right`, list(cls, 'ltr')]]))
    const rows = pdf => {
      const img = at96(pdf)
      return Object.keys(cases).map((_, i) => ({
        red: inkBox(img, (r, g, b) => r > 200 && g < 60 && b < 60, i * 50, i * 50 + 30),
        dark: inkBox(img, (r, g, b) => r + g + b < 200, i * 50, i * 50 + 30),
      }))
    }
    let got = null
    try {
      const pdfs = await printEach({ list: head(style) + Object.values(cases).join('') + '</body></html>' }, { files: { 'red.png': Buffer.from(png(12, 10)) } })
      got = pair(pdfs.list).map(rows)
    } catch (e) { test('Marker order: pages run', () => { throw e }) }
    if (got) Object.keys(cases).forEach((name, i) => test(`Marker order: ${name}, as Chrome prints it`, () =>
      ok(near(got[0][i].red, got[1][i].red) && near(got[0][i].dark, got[1][i].dark), `daeepdf ${JSON.stringify(got[0][i])}, Chrome ${JSON.stringify(got[1][i])}`)))
  }

  // Backgrounds

  const g = 'linear-gradient(135deg, rgb(255,0,0), rgb(0,0,255))', h = 'linear-gradient(to right, rgb(255,0,0), rgb(0,0,255))'
  if (POPPLER) {
    // A background gradient is an image with no size of its own, sized, placed and tiled over its positioning area.
    // Chrome rasterizes tiled ones, so rows compare by mean 4 x 4 px block difference at 96 dpi; hard stops differ more
    const box = css => `<div style="width:200px;height:100px;${css}"></div>`
    const line = css => `<div style="width:160px;font-size:40px;line-height:50px"><span style="${css}">Text text text</span></div>`
    const smooth = {
      'repeated': box(`background:${g} 0 0/50px 50px`),
      'not repeated, centered': box(`background:${g} center/50px 50px no-repeat`),
      'rounded to fit': box(`background:${g} 0 0/60px 40px round`),
      'repeated across only': box(`background:${h} 0 0/50px 100% repeat-x`),
      'the padding box\'s size, repeated under the border': box(`border:10px dashed rgba(0,0,0,.3);background:${g}`),
      'the content box\'s half': box(`padding:10px;background:${g} content-box 0 0/50% 50%`),
      'auto by half the height': box(`background:${g} 0 0/auto 50%`),
      'cover, under a border': box(`border:8px dotted rgba(0,0,0,.3);background:${g} 0 0/cover`),
      'conic, repeated': box(`background:conic-gradient(rgb(255,0,0), rgb(0,0,255)) 0 0/40px 40px`),
      'clipped to the content box': box(`padding:10px;background:${g} 5px 5px/30px 30px;background-clip:content-box`),
      'placed from the right and bottom': box(`background:${g} right 10px bottom 5px/40px 40px no-repeat`),
      'repeated in a rounded box': box(`border-radius:30px;background:${g} 0 0/50px 50px`),
      'translucent, repeated over a color': box(`background:linear-gradient(rgba(255,0,0,.8), rgba(0,0,255,.2)) 0 0/50px 50px, rgb(0,255,0)`),
      'under opacity': box(`opacity:.5;background:${g} 0 0/50px 50px`),
      'on an inline box over lines': line(`background:${h} 0 0/30px 100%`),
      'on each line of a cloned inline box': line(`-webkit-box-decoration-break:clone;box-decoration-break:clone;background:${h} 0 0/30px 100%`),
      'an image moved past its clip box': box(`border:10px solid rgba(0,0,0,.2);background:url(r.png) 30px 0/100% 100% no-repeat;background-origin:border-box`),
      'under a filter': box(`filter:hue-rotate(90deg);background:${h} 0 0/50px 50px`),
      'under a filter, a tile wider than a canvas': box(`filter:hue-rotate(90deg);background:${h} 0 0/40000px 50px`),
    }
    const hard = {
      'spaced': box(`background:${g} 0 0/60px 40px space`),
      'dots': box(`background:radial-gradient(circle, rgb(255,0,0) 6px, transparent 7px) 0 0/20px 20px`),
      'stripes': box(`background:repeating-linear-gradient(45deg, rgb(255,0,0) 0 5px, rgb(0,0,255) 5px 10px) 0 0/40px 40px`),
      'dots over a gradient': box(`background:radial-gradient(circle, rgb(0,0,0) 4px, transparent 5px) 0 0/16px 16px, ${g} 0 0/60px 60px`),
    }
    const rows = { ...smooth, ...hard }
    // the page's canvas takes html's (or body's) gradient, tiled from the page's origin and running on across pages
    const pages = {
      'html\'s, repeated over the pages': `html{background:${g} 0 0/100px 100px}body{margin:0}`,
      'html\'s, html\'s size over the pages': `html{background:${g}}body{margin:0}`,
      'body\'s on the canvas, repeated': `body{margin:0;background:${g} 0 0/120px 90px}`,
    }
    // a local background on a scroll container lies on its scrollable area at scroll 0, painted inside its padding box
    // (never under the border); elsewhere it scrolls
    const v = 'linear-gradient(rgb(255,0,0), rgb(0,0,255))', more = '<div style="height:300px"></div>'
    const scroller = (css, inner = more) => `<div style="width:200px;height:100px;${css}">${inner}</div>`
    const locals = {
      'over what scrolls': scroller(`overflow:auto;background:${v} local`),
      'over what a hidden overflow holds': scroller(`overflow:hidden;background:${v} local`),
      'not under the border': scroller(`overflow:hidden;border:8px dashed rgba(0,0,0,.4);background:${v} local`),
      'from the border box out': scroller(`overflow:hidden;border:8px dashed rgba(0,0,0,.4);background:${v} local border-box`),
      'on the content box': scroller(`overflow:hidden;padding:10px;box-sizing:border-box;background:${v} local content-box`),
      'clipped to the content box': scroller(`overflow:hidden;padding:10px;box-sizing:border-box;background:${v} local;background-clip:content-box`),
      'at the bottom of what scrolls': scroller(`overflow:hidden;background:${v} local 0 100%/100% 50% no-repeat`),
      'across what scrolls': scroller(`overflow:hidden;background:${h} local`, '<div style="width:500px;height:50px"></div>'),
      'tiled up from the bottom of what scrolls': scroller(`overflow:auto;padding:5px;background:${g} local 0 100%/60px 60px`),
      'nothing to scroll, not under the border': scroller(`overflow:hidden;border:8px dashed rgba(0,0,0,.4);background:${v} local`, '<div style="height:20px"></div>'),
      'not a scroll container': scroller(`background:${v} local`),
    }
    const stacked = (cases, rowCss, step) => [head(`.row{${rowCss}}`) + Object.values(cases).map(c => `<div class="row">${c}</div>`).join('') + '</body></html>',
      Object.keys(cases).length * step * 0.75 + 20]
    let got = null
    try {
      got = await printEach({
        rows: stacked(rows, 'height:100px;margin:0 0 30px 10px', 130),
        locals: stacked(locals, 'height:130px;margin:0 0 20px 10px', 150),
        ...Object.fromEntries(Object.entries(pages).map(([name, css]) => [name, head(css) + '<div style="height:1500px"></div></body></html>'])),
      }, { files: { 'r.png': Buffer.from(png(4, 4)) } })
    } catch (e) { test('Background gradients: pages run', () => { throw e }) }
    const rasters = key => once(() => pair(got[key]).map(pdf => at96(pdf)))
    const rowsAt = rasters('rows'), localsAt = rasters('locals')
    if (got) Object.keys(rows).forEach((name, i) => test(`Background gradient ${name}, as Chrome prints it`, () => {
      const d = blockDiff(...rowsAt(), i * 130, i * 130 + 100)
      ok(d < (name in hard ? 6 : 2.6), `mean block difference ${d.toFixed(2)}`)
    }))
    if (got) for (const name of Object.keys(pages)) test(`Background gradient: ${name}, as Chrome prints both pages`, () => {
      const [a, b] = pair(got[name]), d = [1, 2].map(p => blockDiff(at96(a, p), at96(b, p), 0, 1120))
      ok(d.every(v => v < 5), `mean block difference ${d.map(v => v.toFixed(2)).join(', ')}`)
    })
    if (got) Object.keys(locals).forEach((name, i) => test(`Local background ${name}, as Chrome prints it`, () => {
      const d = blockDiff(...localsAt(), i * 150, i * 150 + 130)
      ok(d < 2.5, `mean block difference ${d.toFixed(2)}`)
    }))
  }
  if (POPPLER) {
    // a fixed background in Chrome's print: laid out on the window's viewport at the top of each page, and painted only
    // there; the canvas's as if it scrolled. Chrome prints from a window of the viewport daeepdf's export ran in
    const cases = {
      'tiled gradient': [1600, `<div style="height:1500px;margin:0 40px;background:${g} fixed 0 0/100px 100px"></div>`],
      // its many tiles' hard edges, which Chrome's raster softens, allow 6 as the hard rows do
      'tiled gradient on a box many viewports tall': [1600, `<div style="height:5000px;margin:0 40px;background:${g} fixed 0 0/40px 40px"></div>`, 6],
      'gradient at the viewport\'s size': [1600, `<div style="height:1500px;margin:0 40px;background:${h} fixed"></div>`],
      'image, centered': [1600, '<div style="height:1500px;margin:0 40px;background:url(r.png) fixed center/200px 100px no-repeat"></div>'],
      'html\'s, on the canvas': [1600, `<style>html{background:${h} fixed}</style><div style="height:1500px"></div>`],
      'html\'s, top to bottom, as if it scrolled': [1600, `<style>html{background:linear-gradient(rgb(255,0,0), rgb(0,0,255)) fixed}</style><div style="height:1500px"></div>`],
      'html\'s, tiled, as if it scrolled': [1600, `<style>html{background:${g} fixed 0 0/100px 100px}</style><div style="height:1500px"></div>`],
      'gradient, a narrow window': [500, `<div style="height:1500px;margin:0 40px;background:${h} fixed"></div>`],
    }
    const got = {}
    for (const width of [1600, 500]) {
      const these = Object.entries(cases).filter(([, [w]]) => w === width)
      try {
        Object.assign(got, await printEach(Object.fromEntries(these.map(([name, [, body]]) => [name, head('') + body + '</body></html>'])),
          { width, viewport: true, files: { 'r.png': Buffer.from(png(4, 4)) } }))
      } catch (e) { test(`Fixed background: pages run ${width} px wide`, () => { throw e }) }
    }
    for (const [name, [, , limit = 4]] of Object.entries(cases)) if (got[name]) test(`Fixed background: ${name}, as Chrome prints both pages`, () => {
      const [a, b] = pair(got[name]), d = [1, 2].map(p => blockDiff(at96(a, p), at96(b, p), 0, 1120))
      ok(d.every(v => v < limit), `mean block difference ${d.map(v => v.toFixed(2)).join(', ')}`)
    })
  }
  {
    // daeepdf's alone: tiles too small for Chrome's raster to resolve (it blurs 3px dots into a grid), billions of
    // tiles past the tile budget (one rasterized, tiled as an image), each background path in tagged and archival PDFs
    const t = 'linear-gradient(rgba(255,0,0,.8), rgba(0,0,255,.2))', every = head('') + `<p>Backgrounds</p>
      <div style="width:200px;height:100px;background:${t} 0 0/50px 50px, rgb(0,255,0)">tiled</div>
      <div style="width:200px;height:100px;background:${g}, rgb(255,255,0);background-blend-mode:multiply;opacity:.7">blended</div>
      <div style="width:200px;height:100px;overflow:auto;background:${g} local 0 100%/60px 60px"><div style="height:300px">local</div></div>
      <div style="height:900px;margin:0 40px;background:${g} fixed 0 0/80px 80px">fixed</div>
      <div style="width:200px;height:100px;background:conic-gradient(red, blue) 0 0/40px 40px">conic</div></body></html>`
    let got = null
    try {
      got = (await exportEach({
        tiny: [head('') + '<div style="width:300px;height:240px;background:radial-gradient(circle, rgb(255,0,0) 1px, transparent 1.5px) 0 0/3px 3px"></div></body></html>', 841.89],
        hostile: [head('') + '<div style="width:2000px;height:2000px;background:linear-gradient(red, blue) 0 0/0.03px 0.03px"></div></body></html>', 841.89],
        ua: [every, 841.89, { pdfUA: true, metadata: { title: 'T' } }],
        a: [every, 841.89, { pdfA: true, metadata: { title: 'T' } }],
      })).pdfs
    } catch (e) { test('Background gradient: daeepdf\'s pages run', () => { throw e }) }
    if (got && POPPLER) test('Background gradient: 8,000 tiny tiles, each dot where its tile puts it', () => {
      const img = raster(pair(got.tiny), ['-r', '384', '-f', '1', '-l', '1', '-W', '1200', '-H', '960'])
      let wrong = 0
      for (let ty = 0; ty < 80; ty++) for (let tx = 0; tx < 100; tx++) {
        const [r, gc] = img.at(tx * 12 + 6, ty * 12 + 6), [cr, cg] = img.at(tx * 12, ty * 12)
        if (!(r > 200 && gc < 80 && cr > 200 && cg > 200)) wrong++
      }
      eq(`${wrong} of 8000 tiles wrong`, '0 of 8000 tiles wrong')
    })
    if (got) test('Background gradient: billions of tiles export in bounded size', () => {
      const pdf = pair(got.hostile)
      ok(pdf.length < 2e6, `${pdf.length} bytes`)
    })
    if (got) {
      const b64 = k => pair(got[k]).toString('base64')
      try { conformance['Every background path passes PDF/UA-2 and PDF/A-4'] = { ua2: { ua: b64('ua') }, 4: { a: b64('a') } } } catch (e) {
        test('Every background path passes PDF/UA-2 and PDF/A-4', () => { throw e })
      }
    }
  }
  if (POPPLER) {
    // background-blend-mode: each layer blends with the color and layers under it, in a group the element's opacity and
    // mix-blend-mode apply to. Viewers disagree on Chrome's blended PDF layers, so a print screenshot is the reference
    const B = 'linear-gradient(rgb(0,0,255), rgb(0,0,255))'
    const box = css => `<div style="width:200px;height:100px;${css}"></div>`, m = `background:${h}, rgb(255,255,0);background-blend-mode:multiply`
    const cases = {
      'multiply over the color': box(`background:${B} 0 0/100px 100% no-repeat, rgb(255,255,0);background-blend-mode:multiply`),
      'over a red parent, blending only with its own layers': `<div style="background:rgb(255,0,0);padding:10px 0;width:200px">${box(`background:${B};background-blend-mode:multiply;height:80px`)}</div>`,
      'modes cycled over three layers': box(`background:${h} 0 0/100% 50% no-repeat, ${B} 0 100%/100% 50% no-repeat, url(y.png) 0 0/100% 100%;background-blend-mode:screen, difference`),
      'an image layer in screen': box(`background:url(y.png) 0 0/50% 100% no-repeat, rgb(0,0,255);background-blend-mode:screen`),
      'under opacity': box(`opacity:.5;${m}`),
      'under mix-blend-mode': `<div style="background:rgb(0,255,0);padding:10px 0;width:200px">${box(`mix-blend-mode:difference;${m};height:80px`)}</div>`,
      'normal, nothing blends': box(`background:${h}, rgb(255,255,0);background-blend-mode:normal`),
      'under a translucent border': box(`border:6px solid rgba(0,0,0,.4);${m}`),
      'under a dashed border with a radius': box(`border:6px dashed rgb(0,0,0);border-radius:20px;${m}`),
      'tiled': box(`background:${h} 0 0/50px 50px, rgb(255,255,0);background-blend-mode:multiply`),
      'on an inline box': `<span style="font-size:40px;line-height:60px;${m}">${'&nbsp;'.repeat(12)}</span>`,
    }
    const names = Object.keys(cases)
    const html = '<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0}.row{height:100px;margin:0 0 30px 10px}</style></head><body>' +
      names.map(n => `<div class="row">${cases[n]}</div>`).join('') + '</body></html>'
    const files = { 'y.png': Buffer.from(png(4, 4, [255, 255, 0, 255])) }
    let ours = null, chrome = null
    try {
      ours = at96(pair((await exportEach({ blend: [html, names.length * 130 * 0.75] }, { files })).pdfs.blend))
      const [, , shot] = await devtools(html, [['Emulation.setDeviceMetricsOverride', { width: 794, height: names.length * 130, deviceScaleFactor: 1, mobile: false }],
        ['Emulation.setEmulatedMedia', { media: 'print' }], ['Page.captureScreenshot', { format: 'png' }]], 60000, files)
      const { w, data } = pngRgb(Buffer.from(shot.data, 'base64'))
      chrome = { width: w, px: data }
    } catch (e) { test('Background blend: pages run', () => { throw e }) }
    if (ours && chrome) names.forEach((name, i) => test(`Background blend ${name}, as Chrome paints it`, () => {
      const d = blockDiff(ours, chrome, i * 130, i * 130 + 100, 400)
      ok(d < 2.5, `mean block difference ${d.toFixed(2)}`)
    }))
  }

  // veraPDF, one run a flavor for every file the tests above gave
  if (!VERAPDF) console.log('  browser/capture: no veraPDF, its checks skipped')
  else {
    const verdicts = {}
    for (const flavor of ['ua2', '4']) {
      const files = {}
      Object.values(conformance).forEach((c, i) => { for (const [k, b64] of Object.entries(c[flavor] ?? {})) files[`${i}-${k}`] = b64 })
      verdicts[flavor] = Object.keys(files).length ? verapdf(flavor, files) : {}
    }
    Object.entries(conformance).forEach(([name, c], i) => test(name, () => {
      const got = Object.entries(c).flatMap(([flavor, files]) => Object.keys(files).map(k => `${k} ${verdicts[flavor][`${i}-${k}`]}`))
      eq(got.join(' | '), Object.entries(c).flatMap(([, files]) => Object.keys(files).map(k => `${k} PASS`)).join(' | '))
    }))
  }
}
