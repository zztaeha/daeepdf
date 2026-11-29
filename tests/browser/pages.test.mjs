// Pages in headless Chrome: page size and count, shrink to fit, clipping across pages and fixed elements' copies
import { browserUnavailable, devtools, hasTestFont, runSuitePage } from '../helpers/browser.mjs'
import { readPdf } from '../helpers/pdfread.mjs'
import { POPPLER, poppler, raster } from '../helpers/tools.mjs'

const doc = body => `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${body}</body></html>`
const T16 = '<style>@font-face{font-family:T;src:url(font.ttf)}body{margin:0;font:16px T}</style>'

// Chrome's print of `html` on A4, margins none, backgrounds printed
async function chromePrint(html) {
  const [, printed] = await devtools(html, [['Emulation.setEmulatedMedia', { media: 'print' }], ['Page.printToPDF', {
    paperWidth: 595.28 / 72, paperHeight: 841.89 / 72, marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0, printBackground: true }]], 60000)
  return Buffer.from(printed.data, 'base64')
}
const pageCount = pdf => +/Pages:\s+(\d+)/.exec(poppler('pdfinfo', [pdf]).toString())[1]

// A 100 px black ruler and a full-width red bar at the top, then the case and 1,500 px of nothing
const shrinkPage = extra => '<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0}</style></head><body>' +
  '<div style="width:100px;height:5px;background:#000"></div><div style="height:5px;background:rgb(255,0,0)"></div>' +
  `${extra}<div style="height:1500px"></div></body></html>`

// The scale (the ruler's printed width over 100 px), the width laid out (the bar's over the scale) and the page count
function geometry(pdf) {
  const { width, px } = raster(pdf, ['-r', '288', '-f', '1', '-l', '1'])
  const run = (y, hit) => { let n = 0; for (let x = 0; x < width; x++) { const i = (y * width + x) * 3; if (hit(px[i], px[i + 1], px[i + 2])) n++ } return n }
  const scale = run(6, (r, g, b) => r + g + b < 60) / 300
  // the bar's middle row, 7.5 px down shrunk with the page, at 3 rows a px
  const bar = run(Math.round(22.5 * scale), (r, g, b) => r > 200 && g < 60 && b < 60) / 3
  return { scale, width: bar / scale, pages: pageCount(pdf) }
}

// Each link's /Rect, rounded, as both writers leave them in plain text
const linkRects = pdf => Array.from(pdf.toString('latin1').matchAll(/\/Rect\s*\[([^\]]*)\]/g), m => m[1].trim().split(/\s+/).map(v => Math.round(+v)))

export default async function ({ test, eq, ok }) {
  const why = browserUnavailable()
  if (why) { console.log(`  browser/pages: skipped, ${why}`); return }
  const page = options => runSuitePage(test, options)

  {
    // what reaches right counts, up to 1.5 times the page; what reaches left, a clip hides or is fixed doesn't
    const blue = 'height:10px;background:rgb(0,0,255)'
    const cases = {
      'content that fits': '',
      'a block 900 px wide': `<div style="width:900px;${blue}"></div>`,
      'a block 2,200 px wide, past 1.5 times the page': `<div style="width:2200px;${blue}"></div>`,
      'an absolute box past the right edge': `<div style="position:absolute;left:1400px;top:40px;width:100px;${blue}"></div>`,
      'an absolute box past the left edge': `<div style="position:absolute;left:-700px;top:40px;width:100px;${blue}"></div>`,
      'overflow hidden on body': `<style>body{overflow-x:hidden}</style><div style="width:1500px;${blue}"></div>`,
      'a wrapper clipping it': `<div style="overflow:hidden"><div style="width:1500px;${blue}"></div></div>`,
      'a line that doesn\'t wrap': '<p style="margin:0;white-space:nowrap;font:20px monospace">' + 'word '.repeat(80) + '</p>',
      'a box moved right by a transform': `<div style="transform:translateX(1000px);width:100px;${blue}"></div>`,
      'a fixed box past the right edge': `<div style="position:fixed;left:1400px;top:40px;width:100px;${blue}"></div>`,
      'a flex item that doesn\'t shrink': `<div style="display:flex"><div style="flex:none;width:1500px;${blue}"></div></div>`,
      // a word too long for its line stays whole, as Chrome keeps it, unless the template lets it break
      'a word too long for its line': `<p style="margin:0;font:20px monospace">see https://example.com/${'a'.repeat(90)} there</p>`,
      'a long word in a narrow box': `<div style="width:200px;font:20px monospace">${'x'.repeat(90)}</div>`,
      'a long word the template breaks': `<div style="width:200px;font:20px monospace;overflow-wrap:break-word">${'x'.repeat(90)}</div>`,
    }
    const pages = Object.fromEntries(Object.entries(cases).map(([name, extra]) => [name, shrinkPage(extra)]))
    // links and fields, annotations no drawing transform reaches, shrink with the page: a link where Chrome puts it, a
    // field 1.5 times as wide as the page shrunk to 2/3, its text too (Chrome prints fields flat)
    pages.link = shrinkPage('<a href="https://example.com/" style="position:absolute;left:600px;top:300px;width:300px;height:60px;display:block"></a>' +
      `<div style="width:1200px;${blue}"></div>`)
    const form = hasTestFont() && shrinkPage('<style>@font-face{font-family:T;src:url(font.ttf)}</style>' +
      '<input value="x" style="position:absolute;left:600px;top:300px;width:300px;height:60px;box-sizing:border-box;font:24px T">' +
      `<div style="width:2000px;${blue}"></div>`)
    // the preview shows the pages the PDF has, each card's frame laid out as wide and shrunk onto the card
    const r = await page({ timeoutMs: 300000, script: `
      const pdf = async html => {
        try { return toB64(await D.renderHTMLtoPDF(html, { size: 'A4' }, { security: null })) } catch (e) { return { error: String(e && e.stack || e) } }
      }
      const out = { pdfs: {}, preview: {} }
      for (const [k, html] of Object.entries(${JSON.stringify(pages)})) out.pdfs[k] = await pdf(html)
      out.form = ${JSON.stringify(form)} && await pdf(${JSON.stringify(form)})
      for (const [k, w] of [['wide', 1500], ['fits', 500]]) {
        const box = document.body.appendChild(document.createElement('div'))
        await D.previewHTML(${JSON.stringify(shrinkPage(''))}.replace('</body>', '<div style="width:' + w + 'px;height:10px"></div></body>'), box, { size: 'A4' })
        const frames = Array.from(box.querySelectorAll('[data-tpdf-page] iframe'))
        out.preview[k] = { cards: box.querySelectorAll('[data-tpdf-page]').length, transform: frames[0]?.style.transform ?? null, width: frames[0]?.style.width }
        box.remove()
      }
      out.wide = await pdf(${JSON.stringify(shrinkPage('<div style="width:1500px;height:10px"></div>'))})
      return out` })
    if (r) {
      const ours = k => { const v = r.pdfs[k]; if (v.error) throw new Error(v.error); return Buffer.from(v, 'base64') }
      const chrome = POPPLER && Object.fromEntries(await Promise.all(Object.entries(pages).map(([k, html]) => chromePrint(html).then(pdf => [k, pdf], e => [k, e]))))
      const theirs = k => { if (chrome[k] instanceof Error) throw chrome[k]; return chrome[k] }
      if (POPPLER) for (const name of Object.keys(cases)) test(`Shrink to fit: ${name} is laid out and shrunk as Chrome prints it`, () => {
        const a = geometry(ours(name)), b = geometry(theirs(name))
        ok(Math.abs(a.scale - b.scale) < 0.01 && Math.abs(a.width - b.width) < 3,
          `daeepdf ${a.scale.toFixed(3)} of ${a.width.toFixed(1)} px, Chrome ${b.scale.toFixed(3)} of ${b.width.toFixed(1)} px`)
        eq(a.pages, b.pages)
      })
      if (POPPLER) test('Shrink to fit: a link\'s rectangle shrinks with the page, as Chrome prints it', () => {
        const [a] = linkRects(ours('link')), [b] = linkRects(theirs('link'))
        ok(a && b && a.every((v, k) => Math.abs(v - b[k]) <= 1), `daeepdf ${JSON.stringify(a)}, Chrome ${JSON.stringify(b)}`)
      })
      if (r.form) test('Shrink to fit: a field\'s rectangle and text shrink with the page', () => {
        if (r.form.error) throw new Error(r.form.error)
        const pdf = Buffer.from(r.form, 'base64'), widget = readPdf(pdf).getPage(1).annotations().find(a => a.subtype === 'Widget')
        eq(JSON.stringify(widget?.rect.map(v => Math.round(v * 10) / 10)), '[300,661.9,450,691.9]')
        eq(/\/DA\s*\([^)]*?([\d.]+) Tf/.exec(pdf.toString('latin1'))?.[1], '12')
      })
      test('Shrink to fit: the preview shows as many pages as the PDF has', () => {
        if (r.wide.error) throw new Error(r.wide.error)
        eq(r.preview.wide.cards, readPdf(Buffer.from(r.wide, 'base64')).numPages)
      })
      test('Shrink to fit: a preview card lays out 1.5 times as wide and shrinks onto the paper', () =>
        ok(/^scale\(0\.66/.test(r.preview.wide.transform) && parseFloat(r.preview.wide.width) === 795 * 1.5, JSON.stringify(r.preview.wide)))
      test('Shrink to fit: a preview card that fits isn\'t scaled', () =>
        ok(!r.preview.fits.transform && parseFloat(r.preview.fits.width) === 795, JSON.stringify(r.preview.fits)))
    }
  }
  {
    const flow = h => `<div style="height:${h}px"></div>`
    const abs = b => `<div style="position:absolute;top:${b - 10}px;left:0;width:10px;height:10px"></div>`
    const fixedAt = t => `<div style="height:100px"></div><div style="position:fixed;top:${t}px;left:0;width:10px;height:10px"></div>`
    // [template, paper, Chrome's print's page count]: an A4 page lays out 1123 px tall, a 301 x 304 pt one 406 px
    const cases = {
      fills: [flow(1123), 'A4', 1], hair: [flow(1123.02), 'A4', 2], px: [flow(1124), 'A4', 2], twoFill: [flow(2246), 'A4', 2], three: [flow(3370), 'A4', 4],
      absHair: [abs(1123.2), 'A4', 2], fixedAbove: [fixedAt(1122.9), 'A4', 1], fixedAt: [fixedAt(1123.02), 'A4', 2],
      customFills: [flow(406), [301, 304], 1], customHair: [flow(406.05), [301, 304], 2],
    }
    // 20 blocks 297 mm tall, a rule at each top: Chrome's 1123 px pages put block 10's rule 838.65 pt down page 10
    const drift = Array.from({ length: 20 }, () => '<div style="height:1122.52px"><div style="height:4px;background:rgb(255,0,0)"></div></div>').join('')
    const r = await page({ timeoutMs: 180000, script: `
      const out = {}
      for (const [k, [html, size]] of Object.entries(${JSON.stringify(cases)})) {
        const cap = await D.fromHTML(${JSON.stringify(T16)} + html, { size: typeof size === 'string' ? size : { width: size[0], height: size[1] } })
        const preview = document.createElement('div')
        document.body.append(preview)
        await D.previewHTML(${JSON.stringify(T16)} + html, preview, { size: typeof size === 'string' ? size : { width: size[0], height: size[1] } })
        out[k] = [cap.pageCount, preview.querySelectorAll(':scope > [data-tpdf-page]').length]
        preview.remove()
      }
      const cap = await D.fromHTML(${JSON.stringify(T16)} + ${JSON.stringify(drift)}, { size: 'A4' })
      out.rule10 = cap.commands.filter(c => c.type === 'rect' && c.page === 10 && c.fill?.join() === '255,0,0').map(c => +c.y.toFixed(2))
      out.width = (await D.fromHTML(${JSON.stringify(T16)} + '<div style="height:10px;background:rgb(255,0,0)"></div>', { size: 'A4' })).commands.find(c => c.type === 'rect').w
      return out` })
    if (r) {
      test('R4-05: an A4 page lays out 795 px wide and 1123 px tall, as Chrome\'s print does', () => {
        ok(Math.abs(r.width - 596.25) < 0.01, `full width ${r.width} pt, Chrome 596.25`)
        ok(r.rule10.some(y => Math.abs(y - 838.65) < 0.5), `page 10's rules at ${r.rule10}, Chrome 838.65`)
      })
      test('R4-05: the export and the preview count pages as Chrome\'s print does, a hair past a page end making one', () => {
        const off = Object.keys(cases).filter(k => r[k][0] !== cases[k][2] || r[k][1] !== cases[k][2])
        ok(!off.length, off.map(k => `${k}: ${r[k]}, Chrome ${cases[k][2]}`).join(' | '))
      })
    }
  }
  {
    // a fixed element taller than the flow and one placed low: the preview's cards, the export's pages, Chrome's print
    const cases = {
      tall: '<div style="position:fixed;top:0;left:0;width:100px;height:2800px;background:rgb(255,0,0)"></div><p>x</p>',
      low: '<div style="position:fixed;top:1500px;left:0;width:100px;height:100px;background:rgb(255,0,0)"></div><p>x</p>',
    }
    const r = POPPLER && await page({ script: `
      const out = {}
      for (const [k, v] of Object.entries(${JSON.stringify(cases)})) {
        const container = document.body.appendChild(document.createElement('div'))
        await D.previewHTML(v, container, { size: 'A4' })
        out[k] = { cards: container.querySelectorAll(':scope > [data-tpdf-page]').length, pages: (await D.fromHTML(v, { size: 'A4' })).pageCount }
        container.remove()
      }
      return out` })
    if (r) {
      let chrome = null
      try { chrome = Object.fromEntries(await Promise.all(Object.entries(cases).map(async ([k, v]) => [k, pageCount(await chromePrint(doc(v)))]))) } catch (e) {
        test('D3-V01: Chrome prints the cases', () => { throw e })
      }
      if (chrome) test('D3-V01: the preview has as many pages as the export and Chrome\'s print, a fixed element counting only where it starts', () => {
        eq(JSON.stringify(r), JSON.stringify({ tall: { cards: chrome.tall, pages: chrome.tall }, low: { cards: chrome.low, pages: chrome.low } }))
      })
    }
  }
  {
    // a link's area takes each edge at the nearest whole CSS px of the page, as Chrome's print does (daeepdf's page is
    // 841.89 pt tall, Chrome's 841.92, so its y edges sit 0.03 pt lower)
    const links = [[100.4, 200.6, 150.3, 20.2], [33.5, 50.5, 40.5, 10.5], [10.7, 300.2, 60.6, 12.4]]
    const html = '<!doctype html><html><body style="margin:0">' + links.map(([l, t, w, h]) =>
      `<a href="https://example.com/${l}" style="position:absolute;left:${l}px;top:${t}px;width:${w}px;height:${h}px;display:block"></a>`).join('') + '</body></html>'
    const rects = pdf => Array.from(pdf.toString('latin1').matchAll(/\/Rect\s*\[([^\]]*)\]/g), m => m[1].trim().split(/\s+/).map(Number))
    const r = await page({ script: `return toB64(await D.renderHTMLtoPDF(${JSON.stringify(html)}, { size: 'A4' }, { security: null }))` })
    let chrome = null
    if (r) try { chrome = rects(await chromePrint(html)) } catch (e) { test('R4-09: Chrome prints the links', () => { throw e }) }
    if (chrome) test('R4-09: a link\'s area has its edges at whole px, as Chrome\'s print sets them', () => {
      const ours = rects(Buffer.from(r, 'base64'))
      ok(ours.length === links.length && chrome.length === links.length && ours.every((r, i) => r.every((v, k) => Math.abs(v - chrome[i][k]) < 0.05)),
        `daeepdf ${JSON.stringify(ours)}, Chrome ${JSON.stringify(chrome)}`)
    })
  }
  {
    const r = await page({ script: `
      // what each page draws: a fixed element's copies are a form on each
      const drawn = commands => commands.flatMap(c => c.type === 'form' ? c.commands.map(k => ({ ...k, page: c.page })) : [c])
      // a fixed element as tall as a document of P pages: its own spans grow with the pages
      const tall = async pages => {
        const { pageCount, commands } = await D.fromHTML('<div style="position:fixed;top:0;left:0;width:10px;height:' + pages * 1122 + 'px;background:red"></div><div style="height:' + pages * 1122 + 'px"></div>', { size: 'A4' })
        // every page shows it from the top, as Chrome's print does
        const shown = Array.from({ length: pageCount }, (_, i) => drawn(commands).some(c => c.page === i + 1 && c.type === 'rect' && c.y <= 0 && c.y + c.h >= 841)).every(Boolean)
        return { pageCount, commands: commands.length, shown }
      }
      // red over its first page, green below: Chrome's print draws each page's own copy over the run-on
      // of the copy a page above, so every page starts red
      const { pageCount, commands } = await D.fromHTML('<div style="position:fixed;top:0;left:0;width:10px"><div style="height:1000px;background:rgb(255,0,0)"></div><div style="height:1800px;background:rgb(0,255,0)"></div></div><div style="height:3300px"></div>', { size: 'A4' })
      const tops = Array.from({ length: pageCount }, (_, i) => drawn(commands).filter(c => c.page === i + 1 && c.type === 'rect' && c.y <= 1 && c.y + c.h >= 1).at(-1)?.fill?.join(','))
      return { small: await tall(8), large: await tall(16), tops }` })
    if (r) {
      test('C-01: a fixed element spanning P pages makes about 3P commands, not P²', () =>
        ok(r.small.pageCount === 8 && r.large.pageCount === 16 && r.small.commands <= 3 * 8 && r.large.commands <= 3 * 16, JSON.stringify(r)))
      test('C-01: it still shows on every page', () => ok(r.small.shown && r.large.shown, JSON.stringify(r)))
      test('C-01: each page draws its own copy over the run-on from the page above', () =>
        ok(r.tops.length === 3 && r.tops.every(t => t === '255,0,0'), JSON.stringify(r.tops)))
    }
  }
  {
    // [template, Chrome's print: its pages, those it draws the box on]: a fixed box adds the page its top falls on, not
    // those its height runs into, and each page's copy draws from that page down
    const fixed = style => '<div style="position:fixed;left:0;width:40px;background:#f00;' + style + '"></div>'
    const cases = {
      tallAtTop: [fixed('top:0;height:2800px') + '<p style="margin:0">x</p>', [1, [1]]],
      startsOnPage2: [fixed('top:1500px;height:100px') + '<p style="margin:0">x</p>', [2, [2]]],
      startsOnPage3: [fixed('top:2300px;height:10px') + '<p style="margin:0">x</p>', [3, [3]]],
      belowContent: [fixed('top:1500px;height:100px') + '<div style="margin-left:100px;width:40px;height:3300px;background:#00f"></div>', [3, [2, 3]]],
    }
    // over three pages, under an ancestor that holds it in place of the page, which Chrome's print draws once
    const box = '<div style="position:fixed;top:0;left:0;width:40px;height:40px;background:#f00"></div>'
    const held = {
      transform: '<div style="transform:translateX(0)">' + box + '</div>', willChange: '<div style="will-change:transform">' + box + '</div>',
      perspective: '<div style="perspective:100px">' + box + '</div>', none: '<div>' + box + '</div>',
    }
    const r = await page({ script: `
      // the page count and the pages red is drawn on, a fixed element's copies being a form on each
      const red = async html => {
        const { commands, pageCount } = await D.fromHTML(html, { size: 'A4' })
        const shown = commands.flatMap(c => c.type === 'form' ? c.commands.map(k => ({ ...k, page: c.page })) : [c])
        return [pageCount, [...new Set(shown.filter(c => c.type === 'rect' && c.fill?.join() === '255,0,0').map(c => c.page))].sort()]
      }
      const out = { cases: {}, held: {} }
      for (const [k, [html]] of Object.entries(${JSON.stringify(cases)})) out.cases[k] = await red(html)
      for (const [k, html] of Object.entries(${JSON.stringify(held)})) out.held[k] = (await red(html + '<div style="height:3000px"></div>'))[1]
      return out` })
    if (r) {
      for (const [name, [, chrome]] of Object.entries(cases)) {
        test(`F-09: ${name} makes the pages Chrome's print makes`, () => eq(r.cases[name][0], chrome[0]))
        test(`F-10: ${name} draws on the pages Chrome's print draws it on`, () => eq(JSON.stringify(r.cases[name][1]), JSON.stringify(chrome[1])))
      }
      for (const name of ['transform', 'willChange', 'perspective']) {
        test(`F-19: a fixed element under ${name} draws once, as Chrome's print draws it`, () => eq(JSON.stringify(r.held[name]), '[1]'))
      }
      test('F-19: a fixed element the page holds still draws on every page', () => eq(JSON.stringify(r.held.none), '[1,2,3]'))
    }
  }
  {
    const r = await page({ script: `
      const capture = (html, tagged = false) => D.fromHTML('<style>@font-face{font-family:T;src:url(font.ttf)}</style><div style="font:16px/20px T">' + html + '</div>', { size: 'A4' }, {}, {}, tagged)
      // the clipped content as "page:type": red boxes and text with HIDDEN in it
      const drawn = async html => (await capture(html)).commands
        .filter(c => (c.type === 'rect' && c.fill?.join() === '255,0,0') || (c.type === 'text' && c.text.includes('HIDDEN')) || c.type === 'clip-push')
        .map(c => c.page + ':' + c.type).join(' ')
      const flow = '<div style="height:3300px"></div>'
      const red = h => '<div style="height:' + h + 'px;background:rgb(255,0,0)"></div>'
      // what the structure tree points at, as "page:mcid" or "page:annot", and whether each mcid is drawn
      const tagged = await capture('<p>Shown</p><div style="height:10px;overflow:hidden"><div style="height:1500px"></div><p><a href="https://e.com/h">HIDDEN</a></p></div>' + flow, true)
      const refs = []
      const walk = node => { for (const kid of node.kids) 'tag' in kid ? walk(kid) : refs.push(kid) }
      walk(tagged.structRoot)
      return {
        box: await drawn('<div style="height:10px;overflow:hidden">' + red(5000) + '</div>' + flow),
        text: await drawn('<div style="height:10px;overflow:hidden"><div style="height:1500px"></div>HIDDEN</div>' + flow),
        straddle: await drawn('<div style="height:1000px"></div><div style="height:300px;overflow:hidden">' + red(3000) + '</div>' + flow),
        clipPath: await drawn('<div style="clip-path:inset(0 0 calc(100% - 10px) 0)">' + red(5000) + '</div>'),
        // no box, so nothing to clip to
        contents: await drawn('<div style="display:contents;overflow:hidden">' + red(2000) + '</div>') + ' | ' +
          await drawn('<div style="display:contents;clip-path:inset(0 0 50% 0)">' + red(2000) + '</div>'),
        refs: refs.map(k => k.page + ':' + ('mcid' in k ? 'mcid' : 'annot')).join(' '),
        dangling: refs.filter(k => 'mcid' in k && !tagged.commands.some(c => c.page === k.page && c.mcid === k.mcid)).length,
      }` })
    if (r) {
      test('C-02: an overflow clip hides its content on the pages it never reaches', () => ok(r.box === '1:clip-push 1:rect', r.box))
      // text needs a registered font: without one nothing is drawn, hidden or not
      if (hasTestFont()) test('C-02: the same for text placed by paginate()', () => ok(r.text === '1:clip-push', r.text))
      test('C-02: a clip across two pages keeps both and hides the third', () =>
        ok(r.straddle === '1:clip-push 2:clip-push 1:rect 2:rect', r.straddle))
      // Chrome's print clips each page's fragment on its own, so the top 10px shows on every page
      test('C-02: the same for a clip-path, clipped page by page', () =>
        ok(r.clipPath === '1:clip-push 2:clip-push 3:clip-push 4:clip-push 5:clip-push 1:rect 2:rect 3:rect 4:rect 5:rect', r.clipPath))
      test('C-02: a display:contents element clips nothing', () => ok(r.contents === '1:rect 2:rect | 1:rect 2:rect', r.contents))
      if (hasTestFont()) test('C-02: the structure tree leaves out the hidden text and link', () =>
        ok(r.refs === '1:mcid' && r.dangling === 0, JSON.stringify(r)))
    }
  }
  {
    // the red each A4 page shows of a 2600px clip-pathed box 200px down, [top, bottom] in pt or null: Chrome's print
    // clips each page's fragment on its own, its reference box the whole box's size topped at the fragment's top
    const chrome = {
      'inset(10px 0 0 0)': [[157, 842], [7, 842], [7, 416]],
      'inset(0 0 10px 0)': [[150, 842], [0, 842], [0, 416]],
      'inset(10% 0 10% 0)': [[344, 842], [194, 842], [194, 416]],
      'circle(50px at 50% 50%)': [null, null, null],
      'polygon(0 0, 100% 0, 100% 50%, 0 50%)': [[150, 842], [0, 842], [0, 416]],
    }
    const r = await page({ script: `
      const out = {}
      for (const clip of ${JSON.stringify(Object.keys(chrome))}) {
        const { commands, pageCount } = await D.fromHTML('<div style="height:200px"></div><div style="clip-path:' + clip + ';width:100px;height:2600px;background:#f00"></div>', { size: 'A4' })
        const pages = Array.from({ length: pageCount }, () => null)
        // each page's stream has its own clips
        const clips = new Map()
        for (const c of commands) {
          if (!clips.has(c.page)) clips.set(c.page, [])
          const stack = clips.get(c.page)
          if (c.type === 'clip-push') stack.push(c.path ? (() => { const ys = c.path.flatMap(o => o.args.filter((_, i) => i % 2)); return [Math.min(...ys), Math.max(...ys)] })() : [c.y, c.y + c.h])
          else if (c.type === 'clip-pop') stack.pop()
          else if (c.type === 'rect' && c.fill?.join() === '255,0,0') {
            const top = Math.max(c.y, 0, ...stack.map(k => k[0])), bottom = Math.min(c.y + c.h, 841.89, ...stack.map(k => k[1]))
            if (bottom > top) pages[c.page - 1] = [Math.round(top), Math.round(bottom)]
          }
        }
        out[clip] = pages
      }
      return out` })
    if (r) for (const [clip, want] of Object.entries(chrome)) {
      test(`F-14: clip-path ${clip} clips each page as Chrome's print does`, () =>
        ok(r[clip].length === 3 && r[clip].every((got, i) => got === null ? want[i] === null : want[i] && got.every((v, j) => Math.abs(v - want[i][j]) <= 1)), JSON.stringify(r[clip])))
    }
  }
  if (hasTestFont()) {
    const r = await page({ script: `
      const FACE = '<style>@font-face{font-family:T;src:url(font.ttf)}</style>'
      // the text a header or footer draws; HIDDEN sits 1000px below a 20px box whose paint containment hides it
      const band = '<div style="height:20px;contain:paint;font:16px/20px T">Title<div style="height:1000px"></div>HIDDEN</div>'
      const { commands } = await D.fromHTML(FACE + '<div style="font:16px/20px T">Body</div>', { size: 'A4' }, {}, { header: () => FACE + band, footer: () => FACE + band })
      return commands.filter(c => c.type === 'text').map(c => c.page + ':' + c.text.trim()).join(' ')` })
    if (r !== null) test('C-03: a header or footer draws nothing from below its own height in its band', () => ok(r === '1:Body 1:Title 1:Title', r))
  }
}
