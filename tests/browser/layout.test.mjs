// Layout on real layout: structure tags, counter styles, tables split over pages and loads that never finish, against
// Chrome's print where it has one. One page runs every capture but the stalled loads, which get a short deadline
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { browserUnavailable, devtools, hasTestFont, runSuitePage } from '../helpers/browser.mjs'
import { readPdf } from '../helpers/pdfread.mjs'
import { POPPLER, VERAPDF, poppler, raster, verapdf } from '../helpers/tools.mjs'
import { ROOT } from '../helpers/fixtures.mjs'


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

// the structure tree as tag paths, a Figure's alt in parentheses and an element's own content as MCR
function tree(b64) {
  const pdf = readPdf(Buffer.from(b64, 'base64')), d = pdf.doc, paths = []
  const walk = (ref, at) => {
    const n = d.resolve(ref)
    if (!(n instanceof Map)) return
    if (n.get('Type')?.name === 'OBJR') { paths.push(`${at}>OBJR`); return }
    if (!n.get('S')) { if (n.get('Type')?.name === 'MCR') paths.push(`${at}>MCR`); return }
    const here = (at ? `${at}>` : '') + n.get('S').name + (n.get('Alt') ? '(alt)' : '')
    paths.push(here)
    for (const k of [d.resolve(n.get('K'))].flat()) {
      if (typeof k === 'number') paths.push(`${here}>MCR`)
      else walk(k, here)
    }
  }
  walk(pdf.catalogEntry('StructTreeRoot').get('K'), '')
  return paths
}

// Chrome's own print of a body (A4, no margins) as PDF bytes
async function chromePrint(body) {
  const [, pdf] = await devtools(`<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${body}</body></html>`, [
    ['Emulation.setEmulatedMedia', { media: 'print' }],
    ['Page.printToPDF', { paperWidth: 595.28 / 72, paperHeight: 841.89 / 72, marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0, printBackground: true }],
  ])
  return Buffer.from(pdf.data, 'base64')
}

// a PDF's words page by page ("1:[a b] 2:[c]")
const pageWords = bytes => poppler('pdftotext', ['-layout', bytes, '-']).toString().split('\f').slice(0, -1)
  .map((t, i) => `${i + 1}:[${t.split(/\s+/).filter(Boolean).join(' ')}]`).join(' ')

// where each of `words` first appears: its page and its glyphs' top and bottom in pt
function wordBoxes(bytes, words) {
  const out = {}
  let page = 0
  for (const m of poppler('pdftotext', ['-bbox', bytes, '-']).toString().matchAll(/<page |<word xMin="[\d.-]+" yMin="([\d.-]+)" xMax="[\d.-]+" yMax="([\d.-]+)">([^<]*)<\/word>/g)) {
    if (m[0] === '<page ') { page++; continue }
    if (words.includes(m[3]) && !out[m[3]]) out[m[3]] = { page, yMin: +m[1], yMax: +m[2] }
  }
  return out
}

// each page's pixel rows and columns (96 dpi) holding over 200 red pixels, as [from, to) runs: its horizontal and
// vertical red lines
function redLines(bytes) {
  const pages = +/Pages:\s+(\d+)/.exec(poppler('pdfinfo', [bytes]).toString())[1]
  const runs = counts => counts.reduce((out, n, i) => {
    if (n > 200) { if (out.at(-1)?.[1] === i) out.at(-1)[1] = i + 1; else out.push([i, i + 1]) }
    return out
  }, [])
  const out = { rows: [], cols: [] }
  for (let p = 1; p <= pages; p++) {
    const { width, height, px } = raster(bytes, ['-r', '96', '-f', `${p}`, '-l', `${p}`])
    const rows = new Array(height).fill(0), cols = new Array(width).fill(0)
    for (let y = 0; y < height; y++) {
      for (let x = 0, at = y * width * 3; x < width; x++, at += 3) if (px[at] > 200 && px[at + 1] < 80 && px[at + 2] < 80) { rows[y]++; cols[x]++ }
    }
    out.rows.push(runs(rows))
    out.cols.push(runs(cols))
  }
  return out
}

// two redLines results hold the same lines on the same pages, each within 2 px
const sameLines = (a, b) => [[a.rows, b.rows], [a.cols, b.cols]].every(([x, y]) => x.length === y.length &&
  x.every((page, p) => page.length === y[p].length && page.every(([at], i) => Math.abs(at - y[p][i][0]) <= 2)))

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=='

const CASES = {
  'B2-V03': {
    divText: '<div>Hello</div>',
    divSpan: '<div><span>Hello</span> world</div>',
    divB: '<div>Hello <b>bold</b> and <a href="https://example.com/">a link</a></div>',
    nestedDiv: '<div><div>Hello</div></div>',
    sectionText: '<section>Hello</section>',
    divP: '<div><p>Hello</p></div>',
    label: '<form><label>Name <input value="x"></label></form>',
    card: '<div style="padding:10px;border:1px solid"><strong>Invoice</strong> #42<br>Due today<p>Thanks</p>Bye</div>',
    blockquote: '<blockquote>Quote</blockquote>',
    dl: '<dl><dt>Term</dt><dd>Definition</dd></dl>',
    figure: `<figure><img src="${PNG}" alt="Dot" width="9" height="9"><figcaption>Caption</figcaption></figure>`,
    pBlockSmall: '<p>Price <small style="display:block">incl. tax</small></p>',
    liDiv: '<ul><li><div>Item</div></li></ul>',
  },
  'B2-07': {
    last: '<div style="break-after:page">Cover</div><div style="display:contents"><h1>Chapter</h1><p>Text</p></div>',
    middle: '<div style="break-after:page">Cover</div><div style="display:contents"><h1>Chapter</h1><p>Text</p></div><p>Next</p>',
    nested: '<div style="break-after:page">Cover</div><div style="display:contents"><div style="display:contents"></div><div style="display:contents"><p>Deep</p></div></div><p>Next</p>',
    inside: '<div style="display:contents"><div style="break-after:page">Cover</div></div><p>Next</p>',
  },
  'B2-13': {
    set: '<ol><li>A</li><li style="counter-set:list-item 5">B</li><li>C</li></ol>',
    setZero: '<ol><li>A</li><li style="counter-set:list-item">B</li><li>C</li></ol>',
    reversed: '<ol reversed><li>A</li><li style="counter-set:list-item 7">B</li><li>C</li></ol>',
    overValue: '<ol><li>A</li><li value="9" style="counter-set:list-item 5">B</li><li>C</li></ol>',
    withIncrement: '<ol><li>A</li><li style="counter-increment:list-item 3;counter-set:list-item 5">B</li><li>C</li></ol>',
    value: '<ol><li>A</li><li value="5">B</li><li>C</li></ol>',
    onList: '<ol style="counter-set:list-item 10"><li>A</li><li>B</li></ol>',
  },
  'B2-V04': {
    caption: '<table><caption>Cap</caption><tr><td>a</td></tr></table>',
    captionBlock: '<table><caption><b>Bold</b> caption <p>with a paragraph</p></caption><tr><td>a</td></tr></table>',
  },
  'B2-V05': {
    linkP: '<a href="https://example.com/"><p>Paragraph link</p></a>',
    linkCard: '<a href="https://example.com/"><h3>Card title</h3><p>Card text</p></a>',
    hInLink: '<a href="https://example.com/"><h2>Title</h2></a>',
    divCard: '<a href="https://example.com/"><div><h3>Card title</h3><p>Card text</p></div></a>',
    mixed: '<a href="https://example.com/">Go <b>now</b><h3>Title</h3>after</a>',
    inItem: '<ul><li><a href="https://example.com/"><p>Item link</p></a></li></ul>',
    inCell: '<table><tr><td><a href="https://example.com/"><h4>Cell</h4><p>link</p></a></td></tr></table>',
    linkDiv: '<a href="https://example.com/"><div>Div link</div></a>',
  },
}
{
  // a row taller than a page, whose second cell's text starts low enough to straddle the page's end
  const cell = pad => `<table style="border-collapse:collapse;width:600px"><tr><td style="vertical-align:top;width:300px;padding:0"><div style="height:1400px;background:#eee"></div></td><td style="vertical-align:top;padding:${pad}px 0 0 0;font:16px/20px T">First words of the cell, second line of words here, third line of words in this cell to be sure it wraps a lot more.</td></tr></table>`
  CASES['B2-18'] = { first: cell(1112), later: cell(1072), inner: cell(1112).replace('First', '\n  <b>First</b>') }
  const red = 'border:4px solid rgb(255,0,0)'
  CASES['B2-V02'] = {
    tallRow: `<div style="height:500px"></div><table style="border-collapse:collapse;width:400px"><tr><td style="${red};height:40px">A</td></tr><tr><td style="${red};height:1300px">B</td></tr></table>`,
    threePages: `<table style="border-collapse:collapse;width:400px;margin-top:100px"><tr><td style="${red};height:2800px">B</td></tr><tr><td style="${red};height:40px">C</td></tr></table>`,
    tallLast: `<table style="border-collapse:collapse;width:400px;margin-top:100px"><tr><td style="${red};height:40px">A</td></tr><tr><td style="${red};height:2300px">B</td></tr></table>`,
    shortRows: `<div style="height:500px"></div><table style="border-collapse:collapse;width:400px"><tr><td style="${red};height:40px">A</td></tr><tr><td style="${red};height:300px">B</td></tr></table>`,
    // a row the page-break pass pushes after a tall one (Chrome's print leaves it): the tall row's sides run on page 2
    beforeCut: `<table style="border-collapse:collapse;width:400px;margin-top:100px"><tr><td style="${red};height:2000px">A</td></tr><tr><td style="${red};height:300px">B</td></tr></table>`,
  }
  // a repeated header row spanning every column as colspan="100", the span-all idiom, against a plain colspan
  const body = Array.from({ length: 30 }, (_, i) => `<tr><td>R${i}</td><td>x</td></tr>`).join('')
  const st = '<style>table{border-collapse:collapse;width:300px}td,th{height:60px;padding:0;border:1px solid rgb(0,0,0)}</style>'
  CASES['H2-07'] = {
    span2: `${st}<table><thead><tr><th colspan="2" style="${red}">Head</th></tr></thead><tbody>${body}</tbody></table>`,
    span100: `${st}<table><thead><tr><th colspan="100" style="${red}">Head</th></tr></thead><tbody>${body}</tbody></table>`,
    // the table's top border, which Chrome repeats above the title
    title: `${st}<table style="border-top:4px solid rgb(255,0,0)"><thead><tr><th colspan="100">Title</th></tr><tr><th>A</th><th>B</th></tr></thead><tbody>${body}</tbody></table>`,
  }
}
// the cases Chrome prints too, each exported with no body margin in the test font
const PRINTED = ['B2-07', 'B2-13', 'B2-18', 'B2-V02', 'H2-07']

const note = rule => `<style>@font-face{font-family:T;src:url(font.ttf)}.note{font:16px T}.note::before{content:"Note: ";color:rgb(0,0,255)}${rule}</style><p class="note">Body <span>x</span></p>`
const headTable = rowBg => `<style>table{border-spacing:0;width:300px}thead{background:rgb(0,0,200)}thead tr{background-color:${rowBg}}td,th{height:60px;padding:0}</style><table><thead><tr><th>Head</th></tr></thead><tbody>` +
  Array.from({ length: 30 }, (_, i) => `<tr><td>R${i}</td></tr>`).join('') + '</tbody></table>'
const SPELLINGS = ['transparent', 'rgba(255,255,255,0)', '#fff0', 'oklch(0.5 0.1 20 / 0)', 'color-mix(in oklab, white 0%, transparent)']
// <img> and <form> names a document exposes over its own members, and an <img name>'s id; no script, no navigation
const NAMED = '<style>@font-face{font-family:T;src:url(font.ttf)}body{font:14px T}.n::before{content:"N "}</style>' +
  '<img name="createElement" alt=""><form name="fonts"></form><img name="logo" id="head" alt=""><form name="querySelector"></form>' +
  '<img name="logo2" alt=""><form name="defaultView"></form><p class="n">text</p>'

const SCRIPT = `
const out = {}, C = ${JSON.stringify(CASES)}
const section = async (name, fn) => { try { out[name] = await fn() } catch (e) { out[name] = { error: String(e && e.stack || e) } } }
// pdfUA exports of HTML set in the test font, as base64
const F = '<style>@font-face{font-family:T;src:url(font.ttf)}body{font:14px T}</style>'
const ua = (html, options = { pdfUA: true }) => D.renderHTMLtoPDF(F + html, { size: 'A4' }, { security: null, metadata: { title: 'T' }, ...options }).then(toB64)
const each = async (cases, exp) => { const all = {}; for (const [k, v] of Object.entries(cases)) all[k] = await exp(v); return all }
const plain = html => D.renderHTMLtoPDF('<style>@font-face{font-family:T;src:url(font.ttf)}body{margin:0;font-family:T}</style>' + html, { size: 'A4' }, { security: null }).then(toB64)
for (const item of ${JSON.stringify(PRINTED)}) await section(item, () => each(C[item], plain))
for (const item of ['B2-V03', 'B2-V04', 'B2-V05']) await section(item, () => each(C[item], v => ua(v)))

await section('B2-05', async () => {
  const shadow = '<h1 style="filter:drop-shadow(2px 2px 2px #000)">Shadow title</h1><p>Body</p>'
  return {
    shadowH1: await ua(shadow),
    shadowPlain: await ua(shadow, {}),
    grayImg: await ua('<h1>Title</h1><img src="${PNG}" alt="Logo" width="40" height="40" style="filter:grayscale(1)">'),
    maskP: await ua('<h1>Title</h1><p style="mask-image:linear-gradient(#000,transparent)">Faded paragraph</p>'),
    card: await ua('<div style="filter:blur(1px)"><h2>Card</h2><p>Text <a href="https://example.com/">more</a></p><img src="${PNG}" alt="Dot" width="9" height="9"></div>'),
  }
})

// k @counter-style rules chained by fallback (each writes 1 only) or by extends (down to binary)
await section('S2-03', async () => {
  const rules = (kind, k) => Array.from({ length: k }, (_, i) => kind === 'fallback'
    ? '@counter-style c' + i + '{system:fixed;symbols:"a";fallback:' + (i + 1 < k ? 'c' + (i + 1) : 'decimal') + '}'
    : '@counter-style c' + i + '{system:' + (i + 1 < k ? 'extends c' + (i + 1) : 'numeric;symbols:"0" "1"') + '}').join('')
  const markers = async (kind, k) => {
    const html = '<style>@font-face{font-family:T;src:url(font.ttf)}' + rules(kind, k) + '</style><ol style="font:12px T;list-style-type:c0"><li>x</li><li>x</li><li>x</li><li>x</li><li>x</li></ol>'
    try {
      return (await D.fromHTML(html, { size: 'A4' })).commands.filter(c => c.type === 'text' && c.text.trim() !== 'x').map(c => c.text.trim()).join(' ')
    } catch (e) { return String(e).slice(0, 120) }
  }
  // reads of a rule's system descriptor while fromDOM resolves an extends chain in this document (a template's
  // rules live in a frame's realm, out of reach of this prototype)
  const desc = Object.getOwnPropertyDescriptor(CSSCounterStyleRule.prototype, 'system')
  let reads = 0
  Object.defineProperty(CSSCounterStyleRule.prototype, 'system', { ...desc, get() { reads++; return desc.get.call(this) } })
  const live = document.createElement('div')
  live.innerHTML = '<style>' + rules('extends', 400) + '</style><ol style="list-style-type:c0"><li>x</li><li>x</li></ol>'
  document.body.appendChild(live)
  await D.fromDOM(live, { size: 'A4' })
  const shortReads = reads
  Object.defineProperty(CSSCounterStyleRule.prototype, 'system', desc)
  live.remove()
  return { fallback: await markers('fallback', 6000), extends: await markers('extends', 6000), shortReads }
})

await section('S2-04', async () => {
  const table = (cols, bg, dir = 'ltr') => '<table dir="' + dir + '" style="border-collapse:collapse">' + Array.from({ length: cols }, (_, i) => '<col style="background:' + (bg ? bg[i % bg.length] : 'none') + '">').join('') +
    Array.from({ length: 20 }, () => '<tr>' + '<td style="padding:0;width:8px;height:8px"></td>'.repeat(cols) + '</tr>').join('') + '</table>'
  // getComputedStyle calls a capture makes
  const real = window.getComputedStyle
  let calls = 0
  window.getComputedStyle = function (...args) { calls++; return real.apply(this, args) }
  const count = async html => { calls = 0; await D.fromHTML(html, { size: 'A4' }); return calls }
  const plain = await count(table(50)), backgrounds = await count(table(50, ['#eee']))
  window.getComputedStyle = real
  // where each column's background shows: its clip's cells, by fill color
  const shown = async dir => {
    const cmds = (await D.fromHTML(table(3, ['#f00', '#0f0', '#00f'], dir), { size: 'A4' })).commands
    return cmds.flatMap((c, i) => c.type === 'rect' && c.fill && cmds[i - 1]?.type === 'clip-push' && cmds[i - 1].path
      ? [[c.fill.join(','), cmds[i - 1].path.filter(seg => seg.op === 'm').length, Math.round(Math.min(...cmds[i - 1].path.map(seg => seg.args[0] ?? Infinity)))]] : [])
  }
  return { plain, backgrounds, ltr: await shown('ltr'), rtl: await shown('rtl') }
})

await section('S2-08', async () => {
  // style reads while fromDOM resolves a collapsed table here, in this document's realm
  const real = CSSStyleDeclaration.prototype.getPropertyValue
  let reads = 0
  CSSStyleDeclaration.prototype.getPropertyValue = function (...args) { reads++; return real.apply(this, args) }
  const count = async span => {
    const live = document.body.appendChild(document.createElement('div'))
    live.innerHTML = '<table style="border-collapse:collapse"><tr>' + '<td style="border:1px solid;padding:0" colspan="' + span + '"></td>'.repeat(40) + '</tr>' +
      '<tr><td style="border:1px solid;padding:0"></td></tr>'.repeat(5) + '</table>'
    reads = 0
    const lines = (await D.fromDOM(live, { size: 'A4' })).commands.filter(c => c.type === 'line').length
    live.remove()
    return { reads, lines }
  }
  const narrow = await count(1), wide = await count(1000)
  CSSStyleDeclaration.prototype.getPropertyValue = real
  return { narrow, wide }
})

await section('B2-09', async () => {
  const rows = Array.from({ length: 90 }, (_, i) => '<tr><td>Row ' + i + '</td><td>' + i * 3 + '</td></tr>').join('')
  const html = '<style>td,th{padding:4px}</style><table><thead><tr><th>Name</th><th>Value</th></tr></thead><tbody>' + rows + '</tbody><tfoot><tr><td>Sum</td><td>x</td></tr></tfoot></table>'
  const cap = await D.fromHTML(F + html, { size: 'A4' }, {}, {}, true)
  return { pdf: await ua(html), pages: cap.pageCount,
    repeats: cap.commands.filter(c => c.type === 'text' && /^(Name|Value|Sum)$/.test(c.text.trim())).map(c => c.page + ':' + c.text.trim() + (c.mcid === undefined ? '' : '#')).join(' ') }
})

await section('D2-04', async () => {
  const pseudo = async html => (await D.fromHTML(html, { size: 'A4' })).commands.filter(c => c.type === 'text' && c.text.startsWith('Note'))
    .map(c => ({ color: c.color.join(), weight: c.weight, spacing: c.letterSpacing ?? 0 }))
  return {
    fill: await pseudo(${JSON.stringify(note('.note span{color:red!important;-webkit-text-fill-color:red!important}'))}),
    star: await pseudo(${JSON.stringify(note('.note > *{letter-spacing:6px!important;font-weight:700!important}'))}),
  }
})

await section('H2-06', async () => {
  const counts = {}
  for (const [bg, html] of ${JSON.stringify(SPELLINGS.map(bg => [bg, headTable(bg)]))}) {
    const { commands } = await D.fromHTML(html, { size: 'A4' })
    counts[bg] = commands.filter(c => c.page === 2 && c.type === 'rect' && c.fill?.join() === '0,0,200').length
  }
  return counts
})

// last: it counts every frame on the page
await section('O2-03', async () => {
  const named = {}
  try { named.texts = (await D.fromHTML(${JSON.stringify(NAMED)}, { size: 'A4' })).commands.filter(c => c.type === 'text').map(c => c.text).join('|') } catch (e) { named.texts = String(e) }
  const container = document.createElement('div')
  document.body.append(container)
  try { await D.previewHTML(${JSON.stringify(NAMED)}, container, { size: 'A4' }); named.preview = 'shown' } catch (e) { named.preview = String(e) }
  // each frame's document as the sanitizer and the preview leave it: the page cards' and the measuring frame's
  const state = d => ({
    own: typeof d.createElement === 'function' && d.fonts instanceof d.defaultView.FontFaceSet && d.head.localName === 'head' && typeof d.querySelector === 'function',
    names: Array.from(d.querySelectorAll('[name]'), e => e.getAttribute('name')).join(), head: !!d.getElementById('head'),
  })
  named.all = Array.from(document.querySelectorAll('iframe'), f => state(f.contentDocument).own)
  named.cards = Array.from(container.querySelectorAll('iframe'), f => state(f.contentDocument))
  return named
})

return out`

// past the ~120,000 arguments a spread can pass, each on a page of its own to run beside the others
const SPREAD = {
  'O2-01': `
    const live = document.body.appendChild(document.createElement('div'))
    live.innerHTML = '<table style="border-collapse:collapse"><tbody>' + '<tr><td style="padding:0"></td></tr>'.repeat(130000) + '</tbody></table>'
    try { await D.fromDOM(live, { size: 'A4' }); return 'captured' } catch (e) { return String(e).slice(0, 120) }`,
  'B2-V03': `
    const live = document.body.appendChild(document.createElement('div'))
    live.innerHTML = '<div style="line-height:0">' + '<img src="${PNG}" alt="x" width="1" height="1">'.repeat(130000) + '</div>'
    try { return (await D.fromDOM(live, { size: 'A4' }, {}, true)).structRoot.kids[0].kids.length } catch (e) { return String(e).slice(0, 120) }`,
}

// loads from a server that never finishes them, each export settled or still pending after s seconds
const STALLED = stall => `
const out = {}
const settle = (p, s) => Promise.race([p.then(() => 'settled', () => 'settled'), new Promise(r => setTimeout(() => r('pending'), s * 1000))])
const T = '<style>@font-face{font-family:T;src:url(font.ttf)}</style><p style="font:12px T">x</p>'
const exp = html => settle(D.renderHTMLtoPDF(html, { size: 'A4' }, { security: null }), 20)
// a face the host declares, which a template using it makes the frame load (fonts.ready), as no fetch of daeepdf's
document.head.appendChild(document.createElement('style')).textContent = '@font-face{font-family:H;src:url(${stall}/h.ttf)}'
const exports = {
  engineFont: exp('<style>@font-face{font-family:X;src:url(${stall}/x.ttf)}</style>' + T),
  // while the first fetch of the URL still waits
  sameFont: new Promise(r => setTimeout(r, 500)).then(() => exp('<style>@font-face{font-family:Y;src:url(${stall}/x.ttf)}</style>' + T)),
  fontsReady: exp(T + '<p style="font-family:H">h</p>'),
  background: exp(T + '<div style="width:10px;height:10px;background:url(${stall}/b.png)"></div>'),
  mask: exp(T + '<div style="width:10px;height:10px;background:#000;mask-image:url(${stall}/m.png)"></div>'),
}
for (const [k, p] of Object.entries(exports)) out[k] = await p
out.hiddenFrames = document.querySelectorAll('iframe').length
// the second preview queued while the first still waits
const box = document.body.appendChild(document.createElement('div'))
const first = settle(D.previewHTML(T + '<p style="font-family:H">h</p>', box, { size: 'A4' }), 20)
await new Promise(r => setTimeout(r, 500))
const second = settle(D.previewHTML(T, box, { size: 'A4' }), 20)
out.previews = (await first) + ' ' + (await second)
// last: a host stylesheet that never loads holds every later export to the deadline
document.head.appendChild(Object.assign(document.createElement('link'), { rel: 'stylesheet', href: '${stall}/host.css' }))
out.hostLink = await exp(T)
return out`

export default async function ({ test, eq, ok }) {
  const why = browserUnavailable() ?? (hasTestFont() ? null : 'no test font')
  if (why) { console.log(`  browser/layout: skipped, ${why}`); return }

  // a server that sends its headers and holds the body, so every load from it stalls; cross-origin, CORS open
  const stall = http.createServer((req, res) => {
    res.writeHead(200, { 'access-control-allow-origin': '*', 'content-type': req.url.endsWith('.css') ? 'text/css' : 'application/octet-stream' })
    res.write(req.url.endsWith('.css') ? '/* held */' : 'x')
  })
  await new Promise(resolve => stall.listen(0, '127.0.0.1', resolve))
  const references = POPPLER ? PRINTED.flatMap(item => Object.entries(CASES[item]).map(([k, html]) => [`${item} ${k}`, html])) : []
  let r, s, spread, printed
  try {
    [[r, s, ...spread], printed] = await Promise.all([Promise.all([
      runSuitePage(test, { script: SCRIPT, timeoutMs: 180000 }),
      runSuitePage(test, { script: STALLED(`http://127.0.0.1:${stall.address().port}`), timeoutMs: 120000, files: { 'daeepdf.js': await bundleWaiting(2000) } }),
      ...Object.values(SPREAD).map(script => runSuitePage(test, { script, timeoutMs: 120000 })),
    ]), Promise.all(references.map(([, html]) => chromePrint(html)))])
  } finally {
    stall.closeAllConnections()
    stall.close()
  }
  const chrome = Object.fromEntries(references.map(([key], i) => [key, printed[i]]))
  const ua = {}

  if (s) {
    test('S2-06: a font fetch that never finishes gives up, and a second export of its URL does too', () => eq(`${s.engineFont} ${s.sameFont}`, 'settled settled'))
    test('S2-06: a face the layout is still loading gives up at the deadline', () => eq(s.fontsReady, 'settled'))
    test('S2-06: a background image and a mask image that never finish give up, their frames removed', () =>
      eq(`${s.background} ${s.mask} ${s.hiddenFrames}`, 'settled settled 0'))
    test('S2-06: a stuck preview gives up, and the one queued behind it in the container runs', () => eq(s.previews, 'settled settled'))
    test('O2-11: a host stylesheet that never finishes loading gives up at the deadline', () => eq(s.hostLink, 'settled'))
  }
  const [o201, figures] = spread
  if (o201 !== null) test('O2-01: a collapsed table of 130000 rows is captured, its column count taken without a spread', () => eq(o201, 'captured'))
  if (figures !== null) test('B2-V03: a run of 130000 inline figures stays in its Div, moved without a spread', () => eq(figures, 130000))
  if (!r) return
  // a section's result, or null once a failing test stands for its error
  const got = name => {
    if (r[name] !== undefined && !r[name]?.error) return r[name]
    test(`${name}: page section runs`, () => { throw new Error(r[name]?.error ?? 'missing') })
    return null
  }
  const bytes = b64 => Buffer.from(b64, 'base64')

  const b205 = got('B2-05')
  if (b205) {
    const text = b64 => readPdf(bytes(b64)).getPage(1).text()
    test('B2-05: a filtered heading keeps its H1 and its text', () => {
      const t = tree(b205.shadowH1)
      ok(t.includes('Document>H1>MCR') && t.includes('Document>P>MCR'), t.join('\n'))
      ok(text(b205.shadowH1).includes('Shadow title'), text(b205.shadowH1))
    })
    if (POPPLER) test('B2-05: the filtered heading looks the same tagged as untagged, its text drawn invisibly', () => {
      const [tagged, untagged] = [b205.shadowH1, b205.shadowPlain].map(b64 => poppler('pdftoppm', ['-r', '36', '-f', '1', '-l', '1', bytes(b64)]))
      ok(tagged.equals(untagged), 'page 1 differs from the untagged export')
    })
    test('B2-05: a filtered image keeps its Figure and alt, the raster its content', () => {
      const t = tree(b205.grayImg)
      ok(t.includes('Document>Figure(alt)>MCR'), t.join('\n'))
    })
    test('B2-05: a masked paragraph keeps its P and text', () => {
      const t = tree(b205.maskP)
      ok(t.includes('Document>P>MCR') && text(b205.maskP).includes('Faded paragraph'), t.join('\n'))
    })
    test('B2-05: a filtered container keeps its descendants\' structure', () => {
      const t = tree(b205.card)
      for (const p of ['Document>Div>H2>MCR', 'Document>Div>P>MCR', 'Document>Div>P>Link>OBJR', 'Document>Div>P>Link>MCR', 'Document>Div>Figure(alt)>MCR']) ok(t.includes(p), `${p} missing:\n${t.join('\n')}`)
    })
    ua['B2-05'] = { shadowH1: b205.shadowH1, grayImg: b205.grayImg, maskP: b205.maskP, card: b205.card }
  }

  const v03 = got('B2-V03')
  if (v03) {
    test('B2-V03: text straight in a div under the root is a P in the Div', () => {
      eq(tree(v03.divText).join(), 'Document,Document>Div,Document>Div>P,Document>Div>P>MCR')
      eq(tree(v03.nestedDiv).join(), 'Document,Document>Div,Document>Div>Div,Document>Div>Div>P,Document>Div>Div>P>MCR')
      eq(tree(v03.divP).join(), 'Document,Document>Div,Document>Div>P,Document>Div>P>MCR', 'a P of its own stays as it was')
    })
    test('B2-V03: a run of inline content keeps its links and spans in one P, block content splitting runs', () => {
      const t = tree(v03.divB)
      ok(t.includes('Document>Div>P>Span>MCR') && t.includes('Document>Div>P>Link>OBJR') && !t.some(p => /Div>(Span|Link|MCR)/.test(p)), t.join('\n'))
      const c = tree(v03.card).filter(p => /^Document>Div>[^>]+$/.test(p))
      eq(c.join(), 'Document>Div>P,Document>Div>P,Document>Div>P', 'the inline run, the P, the run after it')
    })
    test('B2-V03: a figure\'s image and caption sit in its Div, the caption\'s text in a P', () => {
      const t = tree(v03.figure)
      ok(t.includes('Document>Div>Figure(alt)>MCR') && t.includes('Document>Div>Div>P>MCR'), t.join('\n'))
    })
    test('B2-V03: an element without a type of its own is a Span in a P, whatever its display', () => {
      const t = tree(v03.pBlockSmall)
      ok(t.includes('Document>P>Span>MCR') && !t.some(p => p.includes('Div')), t.join('\n'))
    })
    ua['B2-V03'] = v03
  }

  const s203 = got('S2-03')
  if (s203) {
    test('S2-03: a fallback chain of 6000 rules hands values on to decimal instead of throwing', () => eq(s203.fallback, 'a. 2. 3. 4. 5.'))
    test('S2-03: an extends chain of 6000 rules resolves instead of throwing', () => eq(s203.extends, '1. 10. 11. 100. 101.'))
    test('S2-03: resolving an extends chain reads each rule a few times, not once per rule after it', () =>
      ok(s203.shortReads > 0 && s203.shortReads < 10 * 400, `${s203.shortReads} reads of system for 400 rules`))
  }

  const s204 = got('S2-04')
  if (s204) {
    test('S2-04: 50 column backgrounds over 1000 cells read the table\'s cells once, not once per column', () =>
      ok(s204.backgrounds - s204.plain < 3 * 1000, `${s204.backgrounds - s204.plain} more getComputedStyle calls with the backgrounds (${s204.plain} without)`))
    test('S2-04: each column\'s background still shows behind the cells starting in it, either direction', () => {
      const order = list => list.map(([color, cells]) => `${color}:${cells}`).join(' ')
      eq(order(s204.ltr), '255,0,0:20 0,255,0:20 0,0,255:20')
      eq(order(s204.rtl), '255,0,0:20 0,255,0:20 0,0,255:20')
      ok(s204.ltr[0][2] < s204.ltr[1][2] && s204.ltr[1][2] < s204.ltr[2][2] && s204.rtl[0][2] > s204.rtl[1][2] && s204.rtl[1][2] > s204.rtl[2][2], JSON.stringify(s204))
    })
  }


  const s208 = got('S2-08')
  if (s208) test('S2-08: a row of 40 cells spanning 1000 columns each resolves its borders per boundary, not per slot', () =>
    ok(s208.wide.reads < 2 * s208.narrow.reads, `${s208.wide.reads} style reads with colspan 1000, ${s208.narrow.reads} with colspan 1`))

  const printedCase = (item, k, check) => {
    const ours = got(item)
    if (ours && POPPLER) check(bytes(ours[k]), chrome[`${item} ${k}`])
  }
  for (const k of Object.keys(CASES['B2-07'])) printedCase('B2-07', k, (ours, theirs) =>
    test(`B2-07: a forced break-after beside a display:contents box breaks where Chrome's print does (${k})`, () => eq(pageWords(ours), pageWords(theirs))))

  const b209 = got('B2-09')
  if (b209) {
    test('B2-09: a table\'s repeated header and footer rows stay out of the structure tree', () => {
      const count = p => tree(b209.pdf).filter(x => x === p).length
      eq(`${count('Document>Table>THead>TR')} ${count('Document>Table>TBody>TR')} ${count('Document>Table>TFoot>TR')} ${count('Document>Table>TBody>TR>TH')}`, '1 90 1 0')
    })
    test('B2-09: only the authored header and footer text is tagged, the repeats drawn as artifacts', () => {
      ok(b209.pages >= 3, `${b209.pages} pages`)
      const tagged = b209.repeats.split(' ').filter(t => t.endsWith('#'))
      eq(tagged.join(' '), `1:Name# 1:Value# ${b209.pages}:Sum#`, b209.repeats)
    })
    ua['B2-09'] = { table: b209.pdf }
  }

  for (const k of Object.keys(CASES['B2-13'])) printedCase('B2-13', k, (ours, theirs) =>
    test(`B2-13: an item's counter-set on list-item numbers it as Chrome's print does (${k})`, () => eq(pageWords(ours), pageWords(theirs))))
  for (const k of Object.keys(CASES['B2-18'])) printedCase('B2-18', k, (ours, theirs) =>
    test(`B2-18: a cell's first lines too few for orphans move whole to the next page, uncut, as in Chrome's print (${k})`, () => {
      const [daeepdf, chromeFirst] = [ours, theirs].map(pdf => wordBoxes(pdf, ['First']).First)
      ok(daeepdf.page === chromeFirst.page && daeepdf.yMin > -0.5, `daeepdf ${JSON.stringify(daeepdf)}, Chrome ${JSON.stringify(chromeFirst)}`)
    }))
  printedCase('B2-V02', 'beforeCut', (ours, theirs) =>
    test('B2-V02: a tall row\'s sides run to its bottom when a pushed row follows it, as on Chrome\'s pages 1 and 2', () =>
      eq(JSON.stringify(redLines(ours).cols.slice(0, 2)), JSON.stringify(redLines(theirs).cols.slice(0, 2)))))
  for (const k of Object.keys(CASES['B2-V02']).filter(k => k !== 'beforeCut')) printedCase('B2-V02', k, (ours, theirs) =>
    test(`B2-V02: a collapsed table's lines around a row taller than a page print where Chrome's do (${k})`, () => {
      const [daeepdf, chromeLines] = [redLines(ours), redLines(theirs)]
      ok(sameLines(daeepdf, chromeLines), `daeepdf ${JSON.stringify(daeepdf)}, Chrome ${JSON.stringify(chromeLines)}`)
    }))

  const v04 = got('B2-V04')
  if (v04) {
    test('B2-V04: a table\'s caption is a Caption in the Table', () => {
      const t = tree(v04.caption)
      ok(t.includes('Document>Table>Caption>MCR') && !t.some(p => p.includes('Div')), t.join('\n'))
    })
    ua['B2-V04'] = v04
  }

  const v05 = got('B2-V05')
  if (v05) {
    test('B2-V05: a link around a heading and a paragraph puts its annotation and the heading\'s text in a Link in the heading', () =>
      eq(tree(v05.linkCard).join(), 'Document,Document>H3,Document>H3>Link,Document>H3>Link>OBJR,Document>H3>Link>MCR,Document>P,Document>P>MCR'))
    test('B2-V05: a link\'s inline content around its blocks stays in Links, its annotation in the first', () => {
      const t = tree(v05.mixed)
      const objr = t.map((p, i) => p.endsWith('>OBJR') ? i : -1).filter(i => i >= 0)
      ok(!t.some(p => /Link>(H3|P)\b/.test(p)) && objr.length && objr.every(i => i < t.indexOf('Document>H3')) && t.at(-1) === 'Document>Link>MCR', t.join('\n'))
    })
    test('B2-V05: a link around a div of text keeps it as before', () => eq(tree(v05.linkDiv).join(), 'Document,Document>Link,Document>Link>OBJR,Document>Link>Div,Document>Link>Div>MCR'))
    ua['B2-V05'] = v05
  }

  const d204 = got('D2-04')
  if (d204) {
    test('D2-04: an author !important rule for spans leaves a ::before\'s color alone, as in Chrome', () =>
      eq(JSON.stringify(d204.fill), JSON.stringify([{ color: '0,0,255', weight: 400, spacing: 0 }])))
    test('D2-04: an author !important rule for every child leaves a ::before\'s spacing and weight alone, as in Chrome', () =>
      eq(JSON.stringify(d204.star), JSON.stringify([{ color: '0,0,255', weight: 400, spacing: 0 }])))
  }

  test('H2-06: a repeated header row transparent in any spelling takes its thead\'s background on page 2', () =>
    eq(JSON.stringify(r['H2-06']), JSON.stringify(Object.fromEntries(SPELLINGS.map(bg => [bg, 1])))))

  for (const k of Object.keys(CASES['H2-07'])) printedCase('H2-07', k, (ours, theirs) =>
    test(`H2-07: a collapsed table's repeated header row prints its borders where Chrome's do (${k})`, () => {
      const [daeepdf, chromeLines] = [redLines(ours), redLines(theirs)]
      ok(sameLines(daeepdf, chromeLines), `daeepdf ${JSON.stringify(daeepdf)}, Chrome ${JSON.stringify(chromeLines)}`)
    }))

  const o203 = got('O2-03')
  if (o203) {
    test('O2-03: a template with <img> and <form> names of document members still renders', () => eq(o203.texts, 'N |text'))
    test('O2-03: and previews', () => eq(o203.preview, 'shown'))
    test('O2-03: every frame document keeps its own members', () => ok(o203.all.length >= 2 && o203.all.every(Boolean), JSON.stringify(o203.all)))
    test('O2-03: a page card keeps the other name and the id', () => eq(JSON.stringify(o203.cards), JSON.stringify([{ own: true, names: 'logo2', head: true }])))
  }

  // every file of a case list passes PDF/UA-2: one veraPDF run for the file
  const files = Object.fromEntries(Object.entries(ua).flatMap(([item, cases]) => Object.entries(cases).map(([k, b64]) => [`${item}_${k}`, b64])))
  const v = VERAPDF && verapdf('ua2', files)
  if (v) for (const item of Object.keys(ua)) test(`${item}: veraPDF passes every file as PDF/UA-2`, () => {
    const verdicts = Object.fromEntries(Object.keys(ua[item]).map(k => [k, v[`${item}_${k}`]]))
    eq(JSON.stringify(verdicts), JSON.stringify(Object.fromEntries(Object.keys(ua[item]).map(k => [k, 'PASS']))))
  })
  else console.log('  browser/layout: veraPDF not found, PDF/UA-2 checks skipped')
}
