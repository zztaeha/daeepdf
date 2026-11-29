// The public API, `pdf` and its options object, and the export under it, checked from what the files hold and
// against Chrome's print of the same page. Every daeepdf export runs on one page; each Chrome print on its own
import { existsSync, readFileSync } from 'node:fs'
import { browserUnavailable, devtools, hasTestFont, runSuitePage } from '../helpers/browser.mjs'
import { png } from '../helpers/fontkit.mjs'
import { FONT } from '../helpers/fixtures.mjs'
import { readPdf } from '../helpers/pdfread.mjs'
import { VERAPDF, poppler, raster, verapdf } from '../helpers/tools.mjs'

const page = (css, body) => '<!doctype html><html><head><meta charset="utf-8"><style>@font-face{font-family:T;src:url(font.ttf)}' +
  `body{margin:0;font:12pt/18pt T}p{margin:0 0 6pt}${css}</style></head><body>${body}</body></html>`
const paragraphs = n => Array.from({ length: n }, (_, i) => `<p id="p${i + 1}">Paragraph ${i + 1}</p>`).join('')
const ARIAL = '/System/Library/Fonts/Supplemental/Arial.ttf'

const info = (pdf, password) => poppler('pdfinfo', [...password ? ['-upw', password] : [], pdf]).toString()
// each page's words, [text, x, y] in pt
const words = pdf => poppler('pdftotext', ['-bbox', pdf, '-']).toString().split('<page ').slice(1)
  .map(p => [...p.matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)"[^>]*>([^<]*)/g)].map(m => [m[3], +m[1], +m[2]]))
const pageSize = pdf => /Page size:\s+([\d.]+) x ([\d.]+)/.exec(info(pdf)).slice(1).map(v => Math.round(+v)).join(' x ')
const firsts = w => JSON.stringify(w.map(p => p[0] && [p[0][0], +p[0][1].toFixed(1), +p[0][2].toFixed(1), p.length]))

// the mean of each 4 px block's largest channel difference on page p at 96 dpi
function blocks(a, b, p) {
  const [x, y] = [a, b].map(pdf => raster(pdf, ['-r', '96', '-f', `${p}`, '-l', `${p}`]))
  let sum = 0, n = 0
  for (let r = 0; r + 4 <= Math.min(x.height, y.height); r += 4) for (let c = 0; c + 4 <= Math.min(x.width, y.width); c += 4, n++) {
    let d = 0
    for (let ch = 0; ch < 3; ch++) {
      let sa = 0, sb = 0
      for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) { sa += x.px[((r + i) * x.width + c + j) * 3 + ch]; sb += y.px[((r + i) * y.width + c + j) * 3 + ch] }
      d = Math.max(d, Math.abs(sa - sb) / 16)
    }
    sum += d
  }
  return sum / n
}

// an export's bytes, or its error thrown
const pdfOf = x => {
  if (!x?.b64) throw new Error(x?.error ?? 'no export')
  return Buffer.from(x.b64, 'base64')
}

const SCRIPT = (exports, H) => `
const out = {}, H = ${JSON.stringify(H)}
// an export's file and warning codes, or its error, and a section's result, or its error: one failure fails its tests
const exp = async (html, config, options = {}) => {
  const report = new D.ExportReport()
  try { return { b64: toB64(await D.renderHTMLtoPDF(html, config, { security: null, ...options, report })), codes: report.warnings.map(w => w.code) } }
  catch (e) { return { error: String(e) } }
}
const section = async (name, fn) => { try { out[name] = await fn() } catch (e) { out[name] = { error: String(e && e.stack || e) } } }
for (const [name, [html, config, options]] of Object.entries(${JSON.stringify(exports)})) out[name] = await exp(html, config, options)

await section('bands', async () => {
  const pdf = async (html, header, footer) => toB64(await D.renderHTMLtoPDF(html, { size: 'A4' }, { security: null, header, footer }))
  return { headed: await pdf(H.headed, (p, n) => H.head, (p, n) => H.foot),
    own: await pdf(H.short, () => H.ownBand, () => H.ownBand), inherited: await pdf(H.short, () => H.band, () => H.band) }
})

// each card's first paragraph, header and footer, a line's top in pt from the card's top left, beside the PDF
await section('preview', async () => {
  const all = []
  for (const [html, config] of H.previews) {
    const header = (p, n) => H.top.replace('Top', 'Top ' + p), footer = (p, n) => H.end.replace('End', 'End ' + p)
    const box = document.body.appendChild(document.createElement('div'))
    await D.previewHTML(html, box, config, { header, footer })
    const cards = Array.from(box.querySelectorAll('[data-tpdf-page]'))
    const first = (card, frame, sel) => {
      if (!frame) return null
      const f = frame.getBoundingClientRect(), c = card.getBoundingClientRect()
      const el = Array.from(frame.contentDocument.querySelectorAll(sel)).find(e => { const r = e.getBoundingClientRect(); return r.top >= -0.5 && r.top < f.height - 1 })
      if (!el) return null
      const r = el.getBoundingClientRect()
      return [el.textContent.trim(), +((f.left - c.left + r.left) * 0.75).toFixed(2), +((f.top - c.top + r.top) * 0.75).toFixed(2)]
    }
    const pages = cards.slice(0, 3).map(card => {
      const frames = Array.from(card.querySelectorAll('iframe'))
      const band = which => frames.find(f => f.dataset.tpdfBand === which)
      return { p: first(card, frames.find(f => !f.dataset.tpdfBand), 'p'), head: first(card, band('header'), 'div'), foot: first(card, band('footer'), 'div') }
    })
    all.push({ cards: cards.length, pages, pdf: toB64(await D.renderHTMLtoPDF(html, config, { security: null, header, footer })) })
    box.remove()
  }
  return all
})

// exports run side by side, each with a report of its own
await section('warnings', async () => Object.fromEntries(await Promise.all(Object.entries(H.warnings).map(async ([name, [html, opts]]) => {
  const report = new D.ExportReport()
  try { await D.renderHTMLtoPDF(html, { size: 'A4' }, { security: null, ...opts, report }) } catch (e) { return [name, String(e)] }
  return [name, report.warnings]
}))))

await section('errors', async () => {
  const tries = {
    'margins-too-large': () => D.renderHTMLtoPDF(H.x, { size: 'A5', margin: { top: 300, right: 0, bottom: 300, left: 0 } }),
    'invalid-page-size': () => D.renderHTMLtoPDF(H.x, { size: { width: 1, height: 1 } }),
    'bands-too-tall': () => D.renderHTMLtoPDF(H.x, { size: 'A5' }, { security: null, header: () => '<div style="height:2000px"></div>' }),
    'invalid-password': () => D.renderHTMLtoPDF(H.x, { size: 'A4' }, { security: { userPassword: 'a\u0007b' } }),
  }
  const codes = {}
  for (const [want, run] of Object.entries(tries)) {
    try { await run(); codes[want] = 'no error' } catch (e) { codes[want] = e instanceof D.PdfError ? e.code : 'not a PdfError: ' + e }
  }
  return codes
})

// aborted a quarter of the way in, timed by messages, which a background tab doesn't throttle as it does timers
await section('abort', async () => {
  const run = signal => D.renderHTMLtoPDF(H.long, { size: 'A4' }, { security: null, signal })
  const fonts = () => JSON.stringify(D.list_registered_fonts()), registered = fonts()
  const t0 = performance.now(); await run(); const full = performance.now() - t0
  const during = new AbortController(), t1 = performance.now(), { port1, port2 } = new MessageChannel()
  port1.onmessage = () => performance.now() - t1 >= full / 4 ? during.abort() : port2.postMessage(null)
  port2.postMessage(null)
  let code
  try { await run(during.signal); code = 'no error' } catch (e) { code = e.code ?? String(e) }
  return { during: code, released: fonts() === registered }
})

// the abort lands as the writer reads the title, its last read
await section('abortWriting', async () => {
  let reads = 0, last = Infinity, ctl = null
  const metadata = { get title() { if (++reads === last) ctl.abort(); return 'T' } }
  await D.renderHTMLtoPDF(H.x, { size: 'A4' }, { security: null, metadata })
  last = reads; reads = 0; ctl = new AbortController()
  try { await D.renderHTMLtoPDF(H.x, { size: 'A4' }, { security: null, metadata, signal: ctl.signal }); return 'no error' } catch (e) { return e.code ?? String(e) }
})

await section('card', async () => {
  const box = document.body.appendChild(document.createElement('div'))
  await D.previewHTML(H.wide, box, { size: 'A4', shrinkToFit: false })
  const f = box.querySelector('[data-tpdf-page] iframe'), card = { transform: f?.style.transform ?? null, width: f?.style.width }
  box.remove()
  return card
})

// the default export, pdf: a case's result is what it returns, a file as { b64 }, an error as { error: code }
await section('pub', async () => {
  const pub = { bad: {} }, pdf = D.pdf
  const file = f => ({ b64: toB64(f.bytes), pages: f.pages, warnings: f.warnings, isBytes: f.bytes instanceof Uint8Array, blob: [f.blob().type, f.blob().size] })
  const caught = async fn => {
    try { return await fn() } catch (e) { return { error: e instanceof D.PdfError ? e.code : 'not a PdfError: ' + e, message: String(e.message), warnings: e.warnings?.length } }
  }
  const run = async (name, fn) => { pub[name] = await caught(fn) }
  const html = H.pub, nope = H.nope
  await run('plain', async () => file(await pdf.render(html)))
  await run('letter landscape', async () => file(await pdf.render(html, { size: 'Letter', landscape: true })))
  await run('custom size', async () => file(await pdf.render(html, { size: { width: '100mm', height: 400 } })))
  await run('margin 20mm', async () => file(await pdf.render(html, { margin: '20mm' })))
  await run('margin sides', async () => file(await pdf.render(html, { margin: { top: '1in', left: 30 } })))
  await run('info', async () => file(await pdf.render(html, { title: 'Q4 Report', author: 'Acme', subject: 'Sales', keywords: ['q4', 'sales'], creator: 'Tools', language: 'en-US' })))
  await run('bands', async () => file(await pdf.render(html, { header: '<div style="font:10pt T">Acme</div>', footer: ({ page, pages }) => '<div style="font:10pt T">Page ' + page + ' of ' + pages + '</div>' })))
  await run('outline', async () => file(await pdf.render(html, { bookmarks: [{ title: 'Start', target: '#p1', children: [{ title: 'Later', target: '#p40' }] }, { title: 'Two', target: { page: 2 } }] })))
  await run('not accessible', async () => file(await pdf.render(html, { accessible: false })))
  await run('allow print', async () => file(await pdf.render(html, { security: { allow: ['print'] } })))
  await run('password', async () => file(await pdf.render(html, { security: { password: 'open sesame' } })))
  await run('strict', async () => file(await pdf.render(nope, { strict: true })))
  await run('warned', async () => file(await pdf.render(nope)))
  await run('aborted', async () => { const c = new AbortController(); c.abort(); return file(await pdf.render(html, { signal: c.signal })) })
  await run('pdfUA without title', async () => file(await pdf.render(html, { pdfUA: true })))
  await run('pdfA and security', async () => file(await pdf.render(html, { pdfA: true, security: { allow: [] } })))

  ${Object.entries(H.bad).map(([name, opts]) => `pub.bad[${JSON.stringify(name)}] = await caught(() => pdf.render(${opts ? `'<p>x</p>', ${opts}` : '42'}))`).join('\n  ')}

  const click = HTMLAnchorElement.prototype.click, saved = []
  HTMLAnchorElement.prototype.click = function () { saved.push(this.download) }
  try {
    await run('named', async () => (await pdf.download('<p>x</p>', 'Invoice 42.pdf')).pages)
    await run('bare', async () => (await pdf.download('<p>x</p>', 'Invoice')).pages)
    await run('no name', () => pdf.download('<p>x</p>', ''))
  } finally { HTMLAnchorElement.prototype.click = click }
  pub.saved = saved

  const box = document.body.appendChild(document.createElement('div'))
  await run('preview', async () => {
    const options = { margin: '20mm', header: 'Head', title: 'Ignored here' }
    await pdf.preview(html, box, options)
    const card = box.querySelector('[data-tpdf-page]'), frames = Array.from(card.querySelectorAll('iframe'))
    return { cards: box.querySelectorAll('[data-tpdf-page]').length, pages: (await pdf.render(html, options)).pages,
      left: frames.find(f => !f.dataset.tpdfBand)?.style.left, bands: frames.filter(f => f.dataset.tpdfBand).map(f => f.dataset.tpdfBand) }
  })
  box.remove()
  await run('detached', () => pdf.preview('<p>x</p>', document.createElement('div')))

  class Mine extends Error {}
  await run('header', async () => { try { await pdf.render('<p>x</p>', { header: () => { throw new Mine('from the header') } }) } catch (err) { return { mine: err instanceof Mine, message: err.message } } })

  pub.escape = pdf.escape('O\\'Brien & <b>"x"</b>')
  pub.safeName = pdf.safeName('José / 2026')
  pub.keys = Object.keys(pdf).sort()
  await run('warmup', async () => (await pdf.warmup(), 'ready'))
  return pub
})

// A-1: a preview's signal, aborted before it starts and while it runs, over a one-page preview
await section('A1', async () => {
  const c = document.body.appendChild(document.createElement('div'))
  const shown = () => Array.from(c.children).filter(k => k.tagName !== 'STYLE' && k.style.display !== 'none').length
  const code = async p => { try { await p; return 'resolved' } catch (e) { return e.code ?? String(e) } }
  await D.pdf.preview(H.one, c)
  const early = await code(D.pdf.preview(H.three, c, { signal: AbortSignal.abort('stop') }))
  const ctl = new AbortController(), p = D.pdf.preview(H.three, c, { signal: ctl.signal })
  setTimeout(() => ctl.abort(), 0)
  const midway = await code(p)
  const after = shown()
  await D.pdf.preview(H.three, c)
  const then = shown()
  c.remove()
  return { early, midway, after, then }
})

// A-2: a bookmark's page past the last, and one left out whose children stay
await section('A2', async () => {
  const f = await D.pdf.render(H.one, { bookmarks: [
    { title: 'First', target: { page: 1 } },
    { title: 'Far', target: { page: 9 }, children: [{ title: 'Under far', target: '#a' }] },
    { title: 'Lost', target: '#nowhere', children: [{ title: 'Under lost', target: { page: 1 } }] },
  ] })
  return { b64: toB64(f.bytes), warnings: f.warnings.map(w => w.code + ': ' + w.message) }
})

await section('A3', async () => {
  try { await D.pdf.render(H.x, { pdfUA: true, title: ' \u00a0 ' }); return 'rendered' } catch (e) { return e.code ?? String(e) }
})

await section('A4', async () => {
  const f = await D.pdf.render(H.figures, { pdfUA: true, title: 'Figures' })
  return { b64: toB64(f.bytes), warnings: f.warnings.map(w => w.code) }
})

await section('A5', async () => {
  try { return [D.pdf.safeName(2026), D.pdf.safeName(' Q4 report ')] } catch (e) { return String(e) }
})

await section('A6', async () => {
  const out = []
  for (const thrown of ['no header', 42, new RangeError('bad page')]) {
    try { await D.pdf.render(H.x, { header: () => { throw thrown } }); out.push('rendered') }
    catch (e) { out.push(e === thrown ? 'as thrown' : (e?.code ?? String(e))) }
  }
  return out
})

await section('A7', async () => {
  const info = async keywords => toB64((await D.pdf.render(H.x, { keywords })).bytes)
  return [await info([]), await info(['', ' ', 'q4', ' sales '])]
})

// L-4: past 10 pages only the cards near the window get a frame, a detached container's cards near nothing
await section('L4', async () => {
  const code = async c => { try { await D.pdf.preview(H.fifteen, c); return 'resolved, ' + c.children.length + ' cards' } catch (e) { return e.code ?? String(e) } }
  const r = { 'never attached': await code(document.createElement('div')) }
  const gone = document.body.appendChild(document.createElement('div'))
  setTimeout(() => gone.remove(), 0)
  r['detached during the render'] = await code(gone)
  const late = document.createElement('div')
  setTimeout(() => document.body.append(late), 0)
  r['attached during the render'] = await code(late)
  late.remove()
  return r
})

// L-5: at loadTimeout an <img> still loading has its src taken away, and is still warned of
await section('L5', async () => (await D.pdf.render(H.stalledImage, { loadTimeout: 500 })).warnings.map(w => w.code + ': ' + w.message))

// A-8: the app's stylesheets, the font files and the template's images wait out one loadTimeout together; last, as the
// stalled stylesheet in this page would hold up every export after it
await section('A8', async () => {
  const l = document.head.appendChild(Object.assign(document.createElement('link'), { rel: 'stylesheet', href: 'stalled.css' }))
  try { return (await D.pdf.render(H.stalled, { loadTimeout: 500 })).warnings.map(w => w.code) } finally { l.remove() }
})

return out`

export default async function ({ test, ok, eq }) {
  const why = browserUnavailable() ?? (hasTestFont() ? null : 'no test font')
  if (why) { console.log(`  browser/api: skipped, ${why}`); return }
  const font = readFileSync(FONT), files = { 'font.ttf': font }
  const fallback = existsSync(ARIAL)

  const probe = page('body{padding-top:40px}', '<p>Paragraph</p>')
  // a margin holds on every page, laid out and placed as Chrome's print does: the page minus its margins rounded up
  // to whole px, placed at the margins rounded to whole px
  const margins = { '72pt': '@page{margin:72pt}', '1in 2in .5in 3cm': '@page{margin:1in 2in .5in 3cm}', '10mm': '@page{margin:10mm}', '7.3pt 11.1pt': '@page{margin:7.3pt 11.1pt}' }
  const option = { size: 'A4', margin: { top: 72, right: 72, bottom: 72, left: 72 } }
  // the margin is the sheet's: the page background, a fixed box and content reaching into it stay inside the page area
  const clipped = page('@page{margin:72pt}html{background:rgb(255,0,0)}body{background:rgb(255,255,0)}',
    '<div style="margin-left:-60px;width:200px;height:40px;background:rgb(0,0,255)"></div>' +
    '<div style="position:fixed;bottom:0;right:0;width:30px;height:30px;background:rgb(0,160,0)"></div>' + paragraphs(60))
  const sized = page('@page{size:A5 landscape;margin:36pt}', paragraphs(40))
  const sizes = { 'size: letter': '612 x 792', 'size: 100mm 150mm': '283 x 425', 'size: landscape': '842 x 595', 'size: B5': '499 x 709' }
  const headings = page('h1,h2,h3,h4{font:bold 16pt/24pt T;margin:0 0 6pt}', '<h1>Intro</h1>' + paragraphs(5) + '<h2>Part A</h2>' + paragraphs(30) +
    '<h3>Detail</h3><p>x</p><h2 id="b">Part B</h2>' + paragraphs(5) + '<h1 style="break-before:page">End</h1><h4>Deep</h4>')
  const slowDoc = '<!doctype html><html><head><meta charset="utf-8"><style>@font-face{font-family:S;src:url(slow.ttf)}body{margin:0;font:12pt S}</style></head>' +
    '<body><p>Slow words</p><img src="slow.png" style="width:20px" alt="red"></body></html>'
  const wide = page('', '<div style="width:1200px;height:10px"></div><p>Paragraph</p>')
  const painted = page('', '<p class="paint">Painted</p>')
  const de = '<!doctype html><html lang="de"><head><meta charset="utf-8"><style>@font-face{font-family:T;src:url(font.ttf)}body{font:12pt T}</style></head><body><p>Hallo</p></body></html>'
  // fallbackFont against the same template with fb.ttf declared outright for each family the fallback stands in for
  const fbDoc = (css, body) => '<!doctype html><html><head><meta charset="utf-8"><style>@font-face{font-family:T;src:url(font.ttf)}' +
    `body{margin:0;font-size:12pt}${css}</style></head><body>${body}</body></html>`
  const fbBody = '<p class="a">Undeclared Arial</p><p class="g">Generic only</p><p style="font-family:Georgia">Inline Georgia</p><p class="t">Declared T</p><p>No family</p>'
  const form = page('input,textarea,select{font:12pt T;margin:0 0 8px;display:block}',
    '<input value="Ada Lovelace" style="width:200px"><textarea style="width:200px;height:40px">Two\nlines</textarea>' +
    '<select style="width:120px"><option>One</option><option selected>Two</option></select><input type="checkbox" checked><input type="checkbox">')
  // the 28th paragraph's line box ends at 1123 px, A4's layout page, and the 29th starts page 2
  const flush = page('body{padding-top:11px}p{line-height:32px;margin:0 0 8px}', paragraphs(40))

  const A4 = { size: 'A4' }
  const exports = {
    probe: [probe, A4],
    ...Object.fromEntries(Object.entries(margins).map(([name, css]) => [`margin ${name}`, [page(css, paragraphs(70)), A4]])),
    option: [page('', paragraphs(70)), option], optionWins: [page('@page{margin:10mm}', paragraphs(70)), option],
    clipped: [clipped, A4],
    sized: [sized, {}], sizedA4: [sized, A4], sizedPortrait: [sized, { size: 'A4', orientation: 'portrait' }],
    ...Object.fromEntries(Object.keys(sizes).map(decl => [decl, [page(`@page{${decl}}`, paragraphs(2)), {}]])),
    outline: [headings, A4, { bookmarks: true }],
    targets: [headings, A4, { bookmarks: [{ title: 'To B', target: 'b' }, { title: 'Lost', target: 'nowhere' }, { title: 'Page 2', page: 2 }] }],
    outlineUA: [headings, A4, { bookmarks: true, pdfUA: true, metadata: { title: 'Bookmarks' } }],
    wait500: [slowDoc, A4, { loadTimeout: 500 }], wait6000: [slowDoc, A4, { loadTimeout: 6000 }],
    shrunk: [wide, A4], unshrunk: [wide, { size: 'A4', shrinkToFit: false }],
    appStyles: [painted, A4], noAppStyles: [painted, { size: 'A4', useAppStyles: false }],
    langHtml: [de, A4], langMeta: [de, A4, { metadata: { language: 'fr' } }],
    ...fallback && {
      withFallback: [fbDoc('.a{font-family:Arial}.g{font-family:sans-serif}.t{font-family:T, sans-serif}', fbBody), { size: 'A4', fallbackFont: 'fb.ttf' }],
      declared: [fbDoc('@font-face{font-family:Arial;src:url(fb.ttf)}@font-face{font-family:Georgia;src:url(fb.ttf)}@font-face{font-family:F;src:url(fb.ttf)}' +
        '.a{font-family:Arial}.g{font-family:F}.t{font-family:T, sans-serif}body{font-family:F}', fbBody), A4],
    },
    fillable: [form, A4], flat: [form, A4, { fillable: false }], flatUA: [form, A4, { fillable: false, pdfUA: true, metadata: { title: 'Flat' } }],
    flush: [flush, A4],
  }

  const red = `data:image/png;base64,${Buffer.from(png(2, 2, [255, 0, 0, 255])).toString('base64')}`
  const square = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20"/></svg>')
  const textFont = '<style>@font-face{font-family:T;src:url(font.ttf)}</style>'
  const H = {
    x: page('', '<p>x</p>'), long: page('', paragraphs(400)), wide,
    headed: page('@page{margin:50pt 40pt}', paragraphs(70)), short: page('', paragraphs(3)),
    head: `${textFont}<div style="font:10pt/12pt T">HEAD</div>`, foot: `${textFont}<div style="font:10pt/12pt T">FOOT</div>`,
    // a band in the template's fonts, declared there and not again in the band
    ownBand: `${textFont}<div style="font:10pt/12pt T;text-align:right">Head line</div>`, band: '<div style="font:10pt/12pt T;text-align:right">Head line</div>',
    top: '<div style="font:12pt/18pt T">Top</div>', end: '<div style="font:12pt/18pt T">End</div>',
    previews: [['@page{margin:50pt 40pt}', A4], ['', { size: 'A4', margin: { top: 30, right: 20, bottom: 40, left: 60 } }], ['@page{size:A5 landscape;margin:20pt}', {}]]
      .map(([css, config]) => [page(css, paragraphs(70)), config]),
    warnings: {
      'stylesheet-removed': [page('', '<link rel="stylesheet" href="x.css"><p>a</p>'), {}],
      'image-skipped': [page('', '<img src="missing.png" alt="gone"><p>a</p>'), {}],
      'bookmark-target-missing': [page('', '<p>a</p>'), { bookmarks: [{ title: 'x', target: 'nope' }] }],
      'alt-missing': [page('', `<img src="${red}" style="width:20px"><p>a</p>`), { pdfUA: true, metadata: { title: 'T' } }],
      'glyph-missing': [page('', '<p>a 漢</p>'), { pdfA: true }],
      clean: [page('', '<p>a</p>'), {}],
    },
    pub: page('', paragraphs(60)), nope: page('', '<p style="font-family:Nope">a</p>'),
    one: page('', '<p id="a">One page</p>'), three: page('p{margin:0;height:900px}', '<p>1</p><p>2</p><p>3</p>'),
    fifteen: page('p{margin:0;height:900px}', paragraphs(15)),
    figures: page('', `<span id="l1">Labelled text</span><img src="${square}" alt="Alt one" aria-label="Aria one">` +
      `<img src="${square}" alt="Alt two" aria-labelledby="l1"><img src="${square}" title="Title three"><img src="${square}" alt="Alt four" title="Title four">`),
    stalledImage: page('', '<p>Before</p><img src="stalled.png" width="50" height="50">'),
    stalled: `${textFont}<style>@font-face{font-family:S;src:url(stalled.ttf)}body{font:16px T}.s{font-family:S,T}</style>` +
      '<p class="s">Slow font</p><img src="stalled.png" width="20" height="20">',
    // a misspelled option, a wrong type or a value outside what's listed throws at once, naming what was meant
    bad: {
      'lanscape': "{ lanscape: true }", 'landscape type': "{ landscape: 'yes' }", 'size name': "{ size: 'a4' }", 'size unit': "{ size: { width: '10furlongs', height: 100 } }",
      'margin unit': "{ margin: '20 bananas' }", 'margin side': "{ margin: { top: 10, middle: 5 } }", 'permission': "{ security: { allow: ['print', 'fly'] } }",
      'security key': "{ security: { allow: [], pasword: 'x' } }", 'bookmark': "{ bookmarks: [{ title: 'x' }] }", 'header': "{ header: 5 }",
      'timeout': "{ loadTimeout: -1 }", 'timeout past setTimeout': "{ loadTimeout: 2 ** 31 }", 'signal': "{ signal: 'stop' }", 'html': null,
    },
  }

  const chrome = async (html, params = {}) => {
    const [, printed] = await devtools(html, [['Emulation.setEmulatedMedia', { media: 'print' }],
      ['Page.printToPDF', { paperWidth: 595.28 / 72, paperHeight: 841.89 / 72, printBackground: true, ...params }]], 60000, files)
    return Buffer.from(printed.data, 'base64')
  }
  const noMargins = { marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0 }
  const prints = {
    probe: [probe, noMargins], ...Object.fromEntries(Object.entries(margins).map(([name, css]) => [`margin ${name}`, [page(css, paragraphs(70))]])),
    clipped: [clipped], sized: [sized, { preferCSSPageSize: true }], flush: [flush, noMargins],
  }
  const slow = { 'slow.png': { body: Buffer.from(png(4, 4, [255, 0, 0, 255])), delayMs: 1500, type: 'image/png' }, 'slow.ttf': { body: font, delayMs: 1500 } }
  // loads no export waits out
  const stalled = { 'stalled.png': { body: Buffer.from(png(4, 4)), delayMs: 30000, type: 'image/png' }, 'stalled.ttf': { body: font, delayMs: 30000 },
    'stalled.css': { body: 'p{color:#123}', type: 'text/css', delayMs: 30000 } }
  const [r, ...printed] = await Promise.all([
    runSuitePage(test, { script: SCRIPT(exports, H), head: '<style>.paint{color:rgb(255,0,0)}</style>', timeoutMs: 180000,
      files: { ...slow, ...stalled, ...fallback && { 'fb.ttf': readFileSync(ARIAL) } } }),
    ...Object.values(prints).map(([html, params]) => chrome(html, params)),
  ])
  if (!r) return
  const print = Object.fromEntries(Object.keys(prints).map((k, i) => [k, printed[i]]))
  // a section's result, or null once a failing test stands for its error
  const got = name => {
    if (r[name] && !r[name].error) return r[name]
    test(`${name}: page section runs`, () => { throw new Error(r[name]?.error ?? 'missing') })
    return null
  }

  // pdftotext takes a word's top from its font's ascent, which the two files embed differently: Chrome's `dy` lower.
  // `lead`: how far below its 12pt/18pt line's top daeepdf's PDF has a word's top, the line starting 40px = 30pt down
  const top = words(pdfOf(r.probe))[0][0][2], dy = words(print.probe)[0][0][2] - top, lead = top - 30
  // pages alike: the same words on each, each within 1 pt of where the other has it
  const same = (a, b) => a.length === b.length && a.every((p, i) => p.length === b[i].length &&
    p.every(([t, x, y], k) => t === b[i][k][0] && Math.abs(x - b[i][k][1]) <= 1 && Math.abs(y + dy - b[i][k][2]) <= 1))
  const asChrome = (ours, chromes) => { const [a, b] = [words(ours), words(chromes)]; ok(same(a, b), `daeepdf ${firsts(a)}, Chrome ${firsts(b)}`) }

  for (const name of Object.keys(margins)) test(`Margins: @page { margin: ${name} } on every page, as Chrome prints it`, () => asChrome(pdfOf(r[`margin ${name}`]), print[`margin ${name}`]))
  // the margin option does what @page does, and wins over it
  test('Margins: the option lays pages out as @page does', () => asChrome(pdfOf(r.option), print['margin 72pt']))
  test('Margins: the option wins over @page', () => asChrome(pdfOf(r.optionWins), print['margin 72pt']))
  for (const p of [1, 2]) test(`Margins: background, fixed box and overflow clipped to the page area, page ${p}, as Chrome prints them`, () => {
    const d = blocks(pdfOf(r.clipped), print.clipped, p)
    ok(d < 2.5, `mean block difference ${d.toFixed(2)}`)
  })

  // @page size sets the paper when no size is passed, as Chrome's print dialog takes it; a size passed wins
  test('@page size: A5 landscape sets the paper', () => eq(pageSize(pdfOf(r.sized)), '595 x 420'))
  test('@page size: pages laid out as Chrome prints them', () => asChrome(pdfOf(r.sized), print.sized))
  test('@page size: a size passed wins, the orientation still the template\'s', () => eq(pageSize(pdfOf(r.sizedA4)), '842 x 595'))
  test('@page size: an orientation passed wins', () => eq(pageSize(pdfOf(r.sizedPortrait)), '595 x 842'))
  for (const [decl, want] of Object.entries(sizes)) test(`@page size: ${decl}`, () => eq(pageSize(pdfOf(r[decl])), want))

  const bands = got('bands')
  if (bands) {
    // the header and footer bands sit inside the margins, the content between them
    const w = words(Buffer.from(bands.headed, 'base64')), at = (p, t) => w[p].find(x => x[0] === t)
    test('Margins: the header sits at the top margin, the content below it', () => {
      const head = at(1, 'HEAD'), first = at(1, 'Paragraph')
      ok(head && Math.abs(head[1] - 40) < 1 && head[2] > 49 && head[2] < 53 && first[2] > head[2] + 10, `page 2: ${JSON.stringify(w[1].slice(0, 3))}`)
    })
    test('Margins: the footer sits above the bottom margin', () => {
      const foot = at(1, 'FOOT')
      ok(foot && Math.abs(foot[1] - 40) < 1 && foot[2] > 841.89 - 50 - 14 && foot[2] < 841.89 - 50, `page 2: ${JSON.stringify(w[1].slice(-2))}`)
    })
    const heads = b64 => JSON.stringify(words(Buffer.from(b64, 'base64'))[0].filter(x => /^(Head|line)$/.test(x[0])).map(x => [x[0], +x[1].toFixed(1), +x[2].toFixed(1)]))
    test('Bands: a header and footer take the template\'s fonts, laid out as when they declare them', () => {
      const [own, inherited] = [heads(bands.own), heads(bands.inherited)]
      ok(inherited === own && own.length > 20, `own ${own}, inherited ${inherited}`)
    })
  }

  // the preview shows each page as the PDF has it, margins, header and footer included
  const previews = got('preview')
  if (previews) for (const [i, name] of ['@page margins', 'margin option', '@page size'].entries()) {
    const pv = previews[i], w = words(Buffer.from(pv.pdf, 'base64'))
    const near = (shown, word) => shown && word && shown[0].endsWith(word.n) && Math.abs(shown[1] - word.x) < 0.5 && Math.abs(shown[2] + lead - word.y) < 0.5
    const find = (p, t) => { const k = w[p]?.findIndex(x => x[0] === t) ?? -1; return k < 0 ? null : { x: w[p][k][1], y: w[p][k][2], n: w[p][k + 1]?.[0] } }
    test(`Preview, ${name}: as many cards as the PDF has pages`, () => eq(pv.cards, w.length))
    for (const p of [0, 1, 2]) test(`Preview, ${name}: card ${p + 1}'s content, header and footer where the PDF's page has them`, () => {
      const shown = pv.pages[p] ?? {}
      ok(near(shown.p, find(p, 'Paragraph')) && near(shown.head, find(p, 'Top')) && near(shown.foot, find(p, 'End')),
        `preview ${JSON.stringify(shown)}, PDF ${JSON.stringify({ p: find(p, 'Paragraph'), head: find(p, 'Top'), foot: find(p, 'End') })}, lead ${lead}`)
    })
  }

  {
    // bookmarks from the headings, nested by their rank, each pointing at its heading; or pointing at an element by id
    const shape = items => items.map(i => i.title + (i.items.length ? `[${shape(i.items)}]` : '')).join(' ')
    const flat = items => items.flatMap(i => [i, ...flat(i.items)])
    const outlineOf = x => x?.b64 ? readPdf(pdfOf(x)).outline ?? [] : [{ title: String(x?.error).slice(0, 120), items: [] }]
    test('Bookmarks from headings: nested by rank, as Chrome\'s outline is', () => eq(shape(outlineOf(r.outline)), 'Intro[Part A[Detail] Part B] End[Deep]'))
    // each heading's text the same few pt below where its bookmark points, the top of its line
    test('Bookmarks from headings: each points at its heading\'s line', () => {
      const w = words(pdfOf(r.outline))
      const gaps = flat(outlineOf(r.outline)).map(i => [i.title, i.page, +((w[i.page - 1]?.find(x => x[0] === i.title.split(' ')[0])?.[2] ?? NaN) - (841.89 - i.top)).toFixed(2)])
      ok(gaps.length === 6 && gaps.every(g => g[2] > 0 && g[2] < 8 && Math.abs(g[2] - gaps[0][2]) < 0.5), JSON.stringify(gaps))
    })
    test('Bookmarks: a target id points where its element is; one no element has is left out', () => {
      const b = outlineOf(r.targets), named = flat(outlineOf(r.outline)).find(i => i.title === 'Part B')
      ok(shape(b) === 'To B Page 2' && b[0].page === named?.page && Math.abs(b[0].top - named.top) < 0.01 && b[1].page === 2, JSON.stringify(b))
    })
  }

  const warned = got('warnings')
  if (warned) {
    // each export reports what it left out, every message once, with a code: two at once each keep their own
    for (const name of Object.keys(H.warnings).filter(n => n !== 'clean')) test(`Warnings: ${name} reported, once`, () => {
      const w = warned[name]
      ok(Array.isArray(w) && w.filter(x => x.code === name).length === 1 && w.every(x => x.message && !x.message.startsWith('[daeepdf]')), JSON.stringify(w))
    })
    test('Warnings: an export run beside others reports only its own', () => eq(JSON.stringify(warned.clean), '[]'))
  }

  // every error daeepdf throws for a caller to fix is a PdfError with a code
  const codes = got('errors')
  if (codes) for (const [want, code] of Object.entries(codes)) test(`Errors: ${want} is a PdfError with its code`, () => eq(code, want))

  // an aborted export stops with a PdfError and leaves no font registered
  const abort = got('abort')
  if (abort) {
    test('Abort: one aborted during it stops it', () => eq(abort.during, 'aborted'))
    test('Abort: an aborted export leaves no font registered', () => eq(abort.released, true))
  }
  test('Abort: one landing while the PDF is written rejects the export', () => eq(r.abortWriting, 'aborted'))

  {
    // loadTimeout: how long an export waits for its fonts and images, a slow one left out past it
    const images = x => (pdfOf(x).toString('latin1').match(/\/Subtype\s*\/Image/g) ?? []).length
    const text = x => words(pdfOf(x)).flat().map(w => w[0]).join(' ')
    test('Load timeout: a short one leaves the slow font and image out, without waiting for them', () =>
      ok(images(r.wait500) === 0 && text(r.wait500) === '' && r.wait500.codes.includes('font-not-loaded'), JSON.stringify(r.wait500.codes)))
    test('Load timeout: a long one waits for them', () =>
      ok(images(r.wait6000) >= 1 && text(r.wait6000) === 'Slow words' && !r.wait6000.codes.length, JSON.stringify({ codes: r.wait6000.codes, images: images(r.wait6000), text: text(r.wait6000) })))
  }

  {
    // shrinkToFit: false lays content wider than the page out at its own size, cut at the page's edge
    const width = x => {
      const m = /<word xMin="([\d.]+)" yMin="[\d.]+" xMax="([\d.]+)"[^>]*>Paragraph</.exec(poppler('pdftotext', ['-bbox', pdfOf(x), '-']).toString())
      return m ? +(m[2] - m[1]).toFixed(1) : null
    }
    test('Shrink to fit: off, wide content keeps its size', () => {
      const [shrunk, off] = [width(r.shrunk), width(r.unshrunk)]
      ok(shrunk && off && Math.abs(shrunk / off - 795 / 1200) < 0.02, `shrunk ${shrunk}, off ${off}`)
    })
    const card = got('card')
    if (card) test('Shrink to fit: off, the preview card isn\'t scaled', () => ok(!card.transform && parseFloat(card.width) === 795, JSON.stringify(card)))
  }

  // useAppStyles: false keeps the app's stylesheets, here .paint, from reaching the template
  const paints = x => /\b1 0 0 rg\b/.test(readPdf(pdfOf(x)).getPage(1).content())
  test('App styles: reach the template by default', () => eq(paints(r.appStyles), true))
  test('App styles: kept out with useAppStyles: false', () => eq(paints(r.noAppStyles), false))

  // the document's language: the template's <html lang>, unless metadata names one
  test('Language: from the template\'s <html lang>', () => eq(readPdf(pdfOf(r.langHtml)).catalogEntry('Lang'), 'de'))
  test('Language: metadata.language wins', () => eq(readPdf(pdfOf(r.langMeta)).catalogEntry('Lang'), 'fr'))

  if (fallback) {
    // fallbackFont: text in no declared font prints in it, laid out in it too; a declared font still wins
    const pos = x => JSON.stringify(words(pdfOf(x))[0].map(w => [w[0], +w[1].toFixed(1), +w[2].toFixed(1)]))
    test('Fallback font: undeclared text prints in it, laid out as if declared', () => eq(pos(r.withFallback), pos(r.declared)))
    test('Fallback font: nothing is left out', () => eq(JSON.stringify(r.withFallback.codes), '[]'))
  }

  {
    // fillable: false prints each form field as it shows, in the page's own content: no annotation, no form to fill
    const latin = x => pdfOf(x).toString('latin1')
    test('Flat forms: no field annotations and no AcroForm', () =>
      ok(!/\/Subtype\s*\/Widget/.test(latin(r.flat)) && !/\/AcroForm/.test(latin(r.flat)) && /\/AcroForm/.test(latin(r.fillable)), 'fields left'))
    test('Flat forms: the page looks as the fillable one does', () => { const d = blocks(pdfOf(r.flat), pdfOf(r.fillable), 1); ok(d < 0.5, `mean block difference ${d.toFixed(2)}`) })
    // pdfread reads the page's own content, not what annotations show
    test('Flat forms: the values are the page\'s own text', () => {
      const own = readPdf(pdfOf(r.flat)).getPage(1).text()
      ok(['Ada Lovelace', 'Two', 'lines'].every(t => own.includes(t)), JSON.stringify(own))
    })
  }

  // a box ending right on a page's end leaves the margin after it to that page, as Chrome truncates it at the break
  test('Breaks: a box ending right on a page\'s end leaves its margin to that page, as Chrome prints it', () => asChrome(pdfOf(r.flush), print.flush))

  const pub = got('pub')
  if (pub) {
    const bytes = x => x?.b64 ? Buffer.from(x.b64, 'base64') : Buffer.alloc(0)
    const plain = bytes(pub.plain)
    test('render: a PdfFile with the bytes, the page count, no warnings and a Blob', () =>
      ok(pub.plain?.isBytes && plain.toString('latin1', 0, 8) === '%PDF-2.0' && pub.plain.pages === 2 && /Pages:\s+2/.test(info(plain)) &&
        JSON.stringify(pub.plain.warnings) === '[]' && pub.plain.blob[0] === 'application/pdf' && pub.plain.blob[1] === plain.length, JSON.stringify({ ...pub.plain, b64: undefined })))
    test('render: A4, unencrypted and tagged by default', () => { const i = info(plain); ok(/Page size:\s+595\.\d+ x 841\.\d+/.test(i) && /Encrypted:\s+no/.test(i) && /Tagged:\s+yes/.test(i), i) })
    test('size and landscape', () => { const i = info(bytes(pub['letter landscape'])); ok(/Page size:\s+792 x 612/.test(i), i) })
    test('size in units', () => { const i = info(bytes(pub['custom size'])); ok(/Page size:\s+283\.\d+ x 400/.test(i), i) })
    test('margin in units, on every page', () => {
      const first = words(bytes(pub['margin 20mm'])).map(p => p[0])
      ok(first.length > 1 && first.every(w => w && Math.abs(w[1] - 57) < 0.5), JSON.stringify(first))
    })
    test('margin by side, the rest 0', () => { const w = words(bytes(pub['margin sides']))[0]?.[0]; ok(w && Math.abs(w[1] - 30) < 0.5 && w[2] > 72, JSON.stringify(w)) })
    test('title, author, subject, keywords, creator and language', () => {
      const i = info(bytes(pub.info)), lang = readPdf(bytes(pub.info)).catalogEntry('Lang')
      ok(/Title:\s+Q4 Report/.test(i) && /Author:\s+Acme/.test(i) && /Subject:\s+Sales/.test(i) && /Keywords:\s+q4, sales/.test(i) && /Creator:\s+Tools/.test(i) && lang === 'en-US', i + lang)
    })
    test('header as a string, footer as a function of the page', () => {
      const t = poppler('pdftotext', [bytes(pub.bands), '-']).toString()
      ok(t.includes('Acme') && t.includes('Page 1 of 2') && t.includes('Page 2 of 2'), t.slice(0, 200))
    })
    test('bookmarks: nested by children, at an id or a page', () => {
      const o = readPdf(bytes(pub.outline)).outline ?? []
      ok(o.length === 2 && o[0].title === 'Start' && o[0].items[0]?.title === 'Later' && o[0].items[0].page === 2 && o[1].page === 2, JSON.stringify(o))
    })
    test('accessible: false leaves the file untagged', () => { const i = info(bytes(pub['not accessible'])); ok(/Tagged:\s+no/.test(i), i) })
    test('security: only what allow lists is allowed', () => {
      const i = info(bytes(pub['allow print']))
      ok(/Encrypted:\s+yes/.test(i) && /print:yes/.test(i) && /copy:no/.test(i) && /change:no/.test(i), i)
    })
    test('security: a password opens the file, everything else allowed', () => {
      const p = bytes(pub.password)
      let refused = false
      try { info(p) } catch { refused = true }
      const i = info(p, 'open sesame')
      ok(refused && /copy:yes/.test(i) && /change:yes/.test(i), i)
    })
    test('warnings come back on the file', () => ok(pub.warned?.warnings?.length === 1 && pub.warned.warnings[0].code === 'font-not-declared', JSON.stringify(pub.warned)))
    test('strict: a warning throws a PdfError', () => eq(JSON.stringify([pub.strict?.error, pub.strict?.warnings]), '["strict",1]'))
    test('signal: an aborted export throws a PdfError', () => eq(pub.aborted?.error, 'aborted'))
    test('pdfUA needs a title', () => eq(pub['pdfUA without title']?.error, 'missing-title'))
    test('pdfA forbids security', () => eq(pub['pdfA and security']?.error, 'pdfa-encryption'))

    for (const name of Object.keys(H.bad)) test(`Options: ${name} throws invalid-option`, () => eq(pub.bad[name]?.error, 'invalid-option'))
    test('Options: a misspelled name suggests the right one', () => eq(pub.bad.lanscape?.message, '[daeepdf] The options object has no "lanscape" – did you mean "landscape"?'))
    test('Options: a size name lists the sizes', () => ok(/A4/.test(pub.bad['size name']?.message ?? '') && /Letter/.test(pub.bad['size name']?.message ?? ''), pub.bad['size name']?.message))

    // download: the file saved under its name, .pdf added when it has none; the same PdfFile back
    test('download: saves under the name given, .pdf added when missing', () => eq(JSON.stringify(pub.saved), '["Invoice 42.pdf","Invoice.pdf"]'))
    test('download: returns the PdfFile', () => ok(pub.named === 1 && pub.bare === 1, JSON.stringify([pub.named, pub.bare])))
    test('download: no name throws invalid-option', () => eq(pub['no name']?.error, 'invalid-option'))

    // preview: the same options object, margins and bands shown
    test('preview: takes the same options, margins and the header shown', () =>
      ok(pub.preview?.cards === pub.preview.pages && pub.preview.left === '76px' && JSON.stringify(pub.preview.bands) === '["header"]', JSON.stringify(pub.preview)))
    test('preview: a container not in the document throws container-detached', () => eq(pub.detached?.error, 'container-detached'))
    // an error a caller's own header or footer throws reaches the caller as it is, not wrapped
    test('header: its own error reaches the caller as it is', () => ok(pub.header?.mine === true && pub.header.message === 'from the header', JSON.stringify(pub.header)))

    test('escape', () => eq(pub.escape, 'O&#39;Brien &amp; &lt;b&gt;&quot;x&quot;&lt;/b&gt;'))
    test('safeName', () => eq(pub.safeName, 'José__2026'))
    test('warmup', () => eq(pub.warmup, 'ready'))
    test('pdf has these and nothing else', () => eq(pub.keys.join(' '), 'download escape preview render safeName warmup'))
  }

  const a1 = got('A1')
  if (a1) {
    test('A-1: a preview with an aborted signal throws \'aborted\'', () => ok(a1.early === 'aborted' && a1.midway === 'aborted', JSON.stringify(a1)))
    test('A-1: and leaves the preview it would have replaced', () => ok(a1.after === 1 && a1.then === 3, JSON.stringify(a1)))
  }
  const a2 = got('A2')
  if (a2) {
    const shape = items => items.map(i => i.title + (i.items.length ? `[${shape(i.items)}]` : '')).join(' ')
    const outline = shape(readPdf(Buffer.from(a2.b64, 'base64')).outline ?? [])
    test('A-2: a bookmark past the last page is left out with a \'bookmark-target-missing\' warning', () =>
      ok(a2.warnings.some(w => w.startsWith('bookmark-target-missing') && w.includes('page 9')), a2.warnings.join('; ')))
    test('A-2: a bookmark left out leaves its children a level up, not under the one before it', () => ok(outline === 'First Under far Under lost', outline))
  }
  const a3 = got('A3')
  if (a3) test('A-3: pdfUA with a title of only spaces throws \'missing-title\'', () => ok(a3 === 'missing-title', a3))
  const a4 = got('A4')
  if (a4) {
    const d = readPdf(Buffer.from(a4.b64, 'base64')).doc
    const text = v => v?.str ? (v.str[0] === 0xfe ? Buffer.from(v.str.subarray(2)).swap16().toString('utf16le') : v.str.toString('latin1')) : ''
    const alts = [...new Set([...d.offsets.keys(), ...d.inObjStm.keys()])].sort((a, b) => a - b).map(n => d.get(n))
      .filter(o => o instanceof Map && o.get('S')?.name === 'Figure').map(o => text(d.resolve(o.get('Alt'))))
    test('A-4: each figure\'s alternative text is its accessible name, as in Chrome\'s tagged print', () =>
      ok(alts.join(' | ') === 'Aria one | Labelled text | Title three | Alt four', alts.join(' | ')))
    test('A-4: so no figure is counted without it', () => ok(!a4.warnings.includes('alt-missing'), a4.warnings.join()))
  }
  const a5 = got('A5')
  if (a5) test('A-5: safeName reads a number as a string, as escape does', () => ok(JSON.stringify(a5) === '["2026","Q4_report"]', JSON.stringify(a5)))
  const a6 = got('A6')
  if (a6) test('A-6: a header\'s thrown string, number or error reaches the caller as it is', () => ok(a6.every(v => v === 'as thrown'), a6.join()))
  const a7 = got('A7')
  if (a7) {
    const [none, some] = a7.map(b64 => readPdf(Buffer.from(b64, 'base64')).info)
    test('A-7: keywords: [] writes no Keywords entry', () => ok(!('Keywords' in none), JSON.stringify(none)))
    test('A-7: and blank keywords are left out of the list', () => ok(some.Keywords === 'q4, sales', JSON.stringify(some)))
  }
  const a8 = got('A8')
  if (a8) test('A-8: a stalled font file and image are warned of beside a stalled stylesheet', () =>
    ok(a8.includes('font-not-loaded') && a8.includes('image-skipped'), a8.join()))
  const l4 = got('L4')
  if (l4) for (const [name, want] of [['never attached', 'container-detached'], ['detached during the render', 'container-detached'], ['attached during the render', 'resolved, 13 cards']]) {
    test(`L-4: a 13-page preview into a container ${name} ${want === 'container-detached' ? 'throws \'container-detached\'' : 'renders'}`, () => ok(l4[name] === want, l4[name]))
  }
  const l5 = got('L5')
  if (l5) test('L-5: an <img> still loading at loadTimeout is left out with an \'image-skipped\' warning naming it', () =>
    ok(l5.some(w => w.startsWith('image-skipped') && w.includes('stalled.png') && w.includes('0.5 s')), l5.join('; ') || 'no warning'))

  // one veraPDF run for the file
  const ua = { outline: r.outlineUA, flat: r.flatUA }
  const v = VERAPDF && verapdf('ua2', Object.fromEntries(Object.entries(ua).filter(([, x]) => x?.b64).map(([k, x]) => [k, x.b64])))
  if (v) {
    test('Bookmarks from headings: PDF/UA-2 passes', () => eq(v.outline ?? r.outlineUA?.error, 'PASS'))
    test('Flat forms: PDF/UA-2 passes', () => eq(v.flat ?? r.flatUA?.error, 'PASS'))
  } else console.log('  browser/api: veraPDF not found, PDF/UA-2 checks skipped')
}
