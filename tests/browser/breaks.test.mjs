// Page breaks a real layout engine decides, many against Chrome's print; then transforms, tags, fonts, content escapes
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
import { browserUnavailable, devtools, hasTestFont, runPage, runSuitePage } from '../helpers/browser.mjs'
import { FONT, ROOT } from '../helpers/fixtures.mjs'
import { readPdf } from '../helpers/pdfread.mjs'
import { POPPLER, poppler, raster } from '../helpers/tools.mjs'

const PAGE = 841.89 * 96 / 72
const FACE = '<style>@font-face{font-family:T;src:url(font.ttf)}</style>'
const FONT_FACE = '<style>@font-face{font-family:T;src:url(font.ttf)}body{margin:0;font-family:T}p{margin:0}</style>'

// Each body in daeepdf and in Chrome's print (A4, no margins, backgrounds printed as daeepdf paints them), both served
// the test font as T: one page each side, at once, Chrome's taking each body in turn
async function printAll(bodies) {
  const page = body => `<!doctype html><html><head><meta charset="utf-8">${FONT_FACE}</head><body>${body}</body></html>`
  const ours = runPage({ timeoutMs: 300000, script: `const out = []
    for (const page of ${JSON.stringify(bodies.map(page))}) out.push(toB64(await D.renderHTMLtoPDF(page, { size: 'A4' }, { security: null })))
    return out` })
  const print = ['Page.printToPDF', { paperWidth: 595.28 / 72, paperHeight: 841.89 / 72, marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0, printBackground: true }]
  const printed = devtools(page(''), [
    ['Emulation.setEmulatedMedia', { media: 'print' }],
    ['Runtime.evaluate', { expression: `document.fonts.load('16px T').then(() => true)`, awaitPromise: true }],
    ...bodies.flatMap(body => [['Runtime.evaluate', { expression: `void (document.body.innerHTML = ${JSON.stringify(body)})` }], print]),
  ], 300000, { 'font.ttf': readFileSync(FONT) })
  const [mine, theirs] = await Promise.all([ours, printed])
  return [mine.map(b64 => Buffer.from(b64, 'base64')), theirs.slice(2).filter((_, i) => i % 2).map(pdf => Buffer.from(pdf.data, 'base64'))]
}

// Each page of a PDF at 288 dpi (at 96 the two fonts' glyphs shade a px apart) in gray, only its left `width` CSS px
// when given
function grayPages(pdf, width) {
  const out = poppler('pdftoppm', ['-r', '288', '-gray', ...width ? ['-W', `${width * 3}`] : [], pdf]), pages = []
  for (let at = 0; at < out.length;) {
    const [head, w, h] = /^P5\s+(\d+)\s+(\d+)\s+\d+\s/.exec(out.toString('latin1', at, at + 64))
    pages.push({ w: +w, h: +h, d: out.subarray(at + head.length, at + head.length + w * h) })
    at += head.length + w * h
  }
  return pages
}

// The bands of rows with ink in a page's columns [x0, x0 + n), as [top, bottom] in CSS px
function inkBands({ w, h, d }, x0 = 0, n = w) {
  const bands = []
  for (let y = 0; y < h; y++) {
    let ink = false
    for (let x = x0; x < x0 + n && !ink; x++) ink = d[y * w + x] < 160
    if (ink && bands.at(-1)?.[1] === y) bands.at(-1)[1] = y + 1
    else if (ink) bands.push([y, y + 1])
  }
  return bands.map(([a, b]) => [a / 3, b / 3])
}

// every page's ink bands across its left 300 CSS px, which holds all a single-column case draws
const bandsOf = pdf => grayPages(pdf, 300).map(p => inkBands(p))

const sameBands = (a, b, tolerance = 1) => a.length === b.length && a.every((p, i) => p.length === b[i].length &&
  p.every((band, k) => Math.abs(band[0] - b[i][k][0]) <= tolerance && Math.abs(band[1] - b[i][k][1]) <= tolerance))
const show = pages => JSON.stringify(pages.map(p => p.map(b => b.map(v => +v.toFixed(1)))))

export default async function ({ test, eq, ok }) {
  const why = browserUnavailable() ?? (hasTestFont() ? null : 'no test font')
  if (why) { console.log(`  browser/breaks: skipped, ${why}`); return }
  // what the public bundle doesn't export, as internals.js
  const internals = (await build({
    stdin: {
      contents: [
        `export { walkRoot } from './src/capture/walk.ts'`,
        `export { parseTemplate, layTemplate } from './src/capture/bands.ts'`,
        `export { applyPageBreaks } from './src/capture/breaks.ts'`,
      ].join('\n'),
      resolveDir: ROOT, loader: 'ts',
    },
    bundle: true, write: false, format: 'esm', target: 'es2022', logLevel: 'error',
  })).outputFiles[0].text
  const helpers = `const settle = p => p.then(() => 'resolved', e => e.message)
    // "page:text" for each text command of a template set in the test font
    const texts = async (html, size = 'A4') => (await D.fromHTML(${JSON.stringify(FACE)} + '<div style="font:16px/20px T">' + html + '</div>', { size })).commands
      .filter(c => c.type === 'text').map(c => c.page + ':' + c.text.trim())
  `
  const run = (item, script, timeoutMs = 120000) =>
    runSuitePage((name, fn) => test(`${item}: ${name}`, fn), { script: helpers + script, files: { 'internals.js': internals }, timeoutMs })
  // each body's [daeepdf's, Chrome's] PDF as `read` reads it, or null and a failed test when they don't come
  const pagesOf = async (suite, bodies, read) => {
    try {
      const [ours, chrome] = await printAll(bodies)
      return bodies.map((_, i) => [read(ours[i]), read(chrome[i])])
    } catch (e) {
      test(`${suite}: pages run`, () => { throw e })
      return null
    }
  }

  {
    // Line boxes: a line moves to the next page when its line box crosses the page end, its glyphs clear of it or not,
    // and lands with its line box at the page top; under a negative leading its glyphs may cross unmoved
    const lines = (n, from = 0) => Array.from({ length: n }, (_, i) => `L${from + i}`).join('<br>')
    const P = (style, body) => `<p style="font-size:20px;${style}">${body}</p>`
    // each starts a page, a spacer taking its paragraph to the page end
    const cases = {
      'a line box crossing, its glyphs above the end': [960, P('line-height:60px', lines(5))],
      'its glyphs crossing too': [967, P('line-height:60px', lines(5))],
      'a line box starting above the end, its glyphs below': [990, P('line-height:60px', lines(4))],
      'no orphans or widows to keep': [960, P('line-height:60px;orphans:1;widows:1', lines(5))],
      'a negative leading': [1105, P('line-height:10px', lines(6))],
      'a negative leading, no orphans or widows to keep': [1095, P('line-height:10px;orphans:1;widows:1', lines(7))],
      'a span with its own line-height': [960, P('line-height:20px', `${lines(3)}<br><span style="line-height:80px">L3</span><br>${lines(3, 4)}`)],
      'mixed font sizes': [1050, P('line-height:40px', 'L0 <span style="font-size:40px">B0</span><br>L1 <span style="font-size:10px">s1</span><br>L2<br>L3<br>L4')],
      // Chrome prints a line on every page its glyph box reaches: descenders past a page's end go on the next page too
      'descenders past the end': [1110, P('line-height:10px', 'Lgy0') + '<div style="height:40px"></div><p style="font-size:20px">next</p>'],
      'tall glyphs in a short line box': [1090, P('font-size:60px;line-height:20px', 'Hgj<br>x')],
      'an underline past the end': [1108, P('line-height:10px;text-decoration:underline;text-decoration-thickness:6px', 'LLL') + '<div style="height:40px"></div><p style="font-size:20px">next</p>'],
    }
    const html = Object.values(cases).map(([h, p]) => `<div style="break-before:page"><div style="height:${h}px"></div>${p}</div>`).join('')
    const r = POPPLER && await pagesOf('Line boxes', [html], bandsOf)
    if (r) {
      const [[ours, chrome]] = r
      Object.keys(cases).forEach((name, i) => {
        const [mine, theirs] = [ours.slice(2 * i, 2 * i + 2), chrome.slice(2 * i, 2 * i + 2)]
        test(`Line boxes: ${name}: the lines break and land as Chrome prints them`, () =>
          ok(chrome.length === 2 * Object.keys(cases).length && sameBands(mine, theirs), `daeepdf ${show(mine)}, Chrome ${show(theirs)}`))
      })
    }
    // the copy on the page a line reaches is an artifact: tagged output tags each line once
    const tags = await run('Line boxes', `
      const { commands } = await D.fromHTML(${JSON.stringify(FONT_FACE + '<div style="height:1090px"></div>' + P('line-height:10px;orphans:1;widows:1', 'Lgy0<br>Lgy1<br>Lgy2<br>Lgy3'))}, { size: 'A4' }, {}, {}, true)
      return commands.filter(c => c.type === 'text').map(c => c.text + '@' + c.page + (c.mcid === undefined ? '' : ':tagged')).join(' ')`)
    if (tags !== null) test('Line boxes: a line drawn again on the page its glyphs reach is an artifact there', () =>
      ok(/Lgy\d@2(?!:)/.test(tags) && ['Lgy0', 'Lgy1', 'Lgy2', 'Lgy3'].every(w => tags.split(' ').filter(t => t.startsWith(w + '@') && t.endsWith(':tagged')).length === 1), tags))
  }

  if (POPPLER) {
    // Page ends as Chrome finds them: a half-leading's whole px above the glyphs, the rest below (12px text in a 16.8px
    // line sits at its top), and whatever ends past a page's end by a layout unit moves. Each case is its own document.
    const P = (style, body) => `<p style="font-size:12px;line-height:16.8px;${style}">${body}</p>`
    const cases = {
      'a block starting a hair past the end': `<div style="height:1123.2px"></div>${P('', 'H0<br>H1')}`,
      'a block starting a hair past the end, a 20px line': `<div style="height:1123.3px"></div>${P('line-height:20px', 'H0<br>H1')}`,
      'a line box ending a hair past the end': `<div style="height:1106.8px"></div>${P('orphans:1;widows:1', 'H0<br>H1')}`,
      'paragraphs whose margin a page end truncates': Array.from({ length: 80 }, (_, i) => `<p style="font-size:12px;line-height:16.8px;margin:12px 0">Paragraph ${i + 1}</p>`).join(''),
      // Chrome compares in layout units: a line box or an image ending a fifth of a px past the end moves
      'a line box ending a fifth of a px past the end': `<div style="height:1106.4px"></div>${P('', 'H0<br>H1')}`,
      'an image ending a fifth of a px past the end': `<div style="height:1103.2px"></div><svg width="40" height="20" style="display:block"><rect width="40" height="20"/></svg>`,
      // what a turned box reaches above the document's top crosses no page's end
      'a turned image reaching above the top, two pages long': `<div style="transform:rotate(10deg);width:200px"><svg width="200" height="60" style="display:block"><rect width="200" height="60"/></svg></div><div style="height:1500px"></div>`,
    }
    const r = await pagesOf('Page ends', Object.values(cases), bandsOf)
    const ends = b => JSON.stringify(b.map(p => p.length ? [+p[0][0].toFixed(1), +p.at(-1)[1].toFixed(1)] : []))
    if (r) Object.keys(cases).forEach((name, i) => {
      const [mine, theirs] = r[i]
      test(`Page ends: ${name}: the lines break and land as Chrome prints them`, () => ok(sameBands(mine, theirs), `daeepdf ${ends(mine)}, Chrome ${ends(theirs)}`))
    })
  }

  if (POPPLER) {
    // Margin truncation: a page's end inside a box's top margin, with no forced break there, starts the box on the next
    // page, the margin cut, as Chrome prints it; after a forced break the margin stays. Each case starts a page.
    const P = (style, body) => `<p style="font-size:20px;line-height:30px;${style}">${body}</p>`
    const cases = {
      'a margin across the end': `<div style="height:1080px"></div>${P('margin-top:100px', 'M0<br>M1')}`,
      'a margin past the end': `<div style="height:1110px"></div>${P('margin-top:30px', 'M0<br>M1')}`,
      'a margin collapsed with its parent\'s': `<div style="height:1080px"></div><div style="margin-top:100px">${P('margin-top:60px', 'M0<br>M1')}</div>`,
      'a margin inside a padded parent': `<div style="height:1060px"></div><div style="padding-top:20px">${P('margin-top:100px', 'M0<br>M1')}</div>`,
      'a tall box\'s margin': `<div style="height:1080px"></div><div style="margin-top:100px;height:200px;border-top:4px solid">${P('', 'M0')}</div>`,
      'a bottom margin before a box': `<div style="height:1000px;margin-bottom:100px"></div>${P('', 'M0<br>M1')}`,
      'a margin after a forced break': `<div style="height:300px"></div><div style="break-after:page"></div>${P('margin-top:100px', 'M0<br>M1')}`,
      'a flex container\'s margin': `<div style="height:1080px"></div><div style="display:flex;margin-top:100px">${P('', 'M0<br>M1')}</div>`,
      'a grid container\'s margin': `<div style="height:1080px"></div><div style="display:grid;margin-top:100px">${P('', 'M0<br>M1')}</div>`,
      'a table\'s margin': `<div style="height:1080px"></div><table style="margin-top:100px;border-spacing:0"><tr><td style="padding:0">${P('', 'M0<br>M1')}</td></tr></table>`,
      // Chrome leaves no fragment of a box with none of its content: a page's end in its border, its padding or its
      // first child's margin under them breaks before the box, unless it starts its page
      'a bordered parent': `<div style="height:1060px"></div><div style="border-top:4px solid #ccc">${P('margin-top:100px', 'M0<br>M1')}</div>`,
      'padding across the end': `<div style="height:1110px"></div><div style="padding-top:40px">${P('margin-top:30px', 'M0<br>M1')}</div>`,
      'a padded parent starting its page': `<div style="padding-top:1080px">${P('margin-top:100px', 'M0<br>M1')}</div>`,
      'text before the margin in a padded parent': `<div style="height:1030px"></div><div style="padding-top:20px;font-size:20px;line-height:30px">T0${P('margin-top:100px', 'M0<br>M1')}</div>`,
    }
    const r = await pagesOf('Margin truncation', [Object.values(cases).map(c => `<div style="break-before:page">${c}</div>`).join('')], bandsOf)
    if (r) {
      const [[ours, chrome]] = r
      test('Margin truncation: the cases print as many pages as Chrome\'s print', () => ok(ours.length === chrome.length, `${ours.length} pages, Chrome ${chrome.length}`))
      Object.keys(cases).forEach((name, i) => {
        const [mine, theirs] = [ours.slice(2 * i, 2 * i + 2), chrome.slice(2 * i, 2 * i + 2)]
        test(`Margin truncation: ${name}: the box starts where Chrome prints it`, () => ok(sameBands(mine, theirs), `daeepdf ${show(mine)}, Chrome ${show(theirs)}`))
      })
    }
  }

  if (POPPLER) {
    // Row splitting: a row a page's end cuts splits as in Chrome's print, each cell breaking as block flow does, or
    // moves whole where a cell can't keep its first content above the end (or a repeated footer). Each starts a page.
    const sp = h => `<div style="height:${h}px"></div>`
    const T = (rows, style = '') => `<table style="border-spacing:0;font-size:20px;line-height:30px;${style}">${rows}</table>`
    const td = (body, style = '') => `<td style="padding:0;${style}">${body}</td>`
    const top = (body, style = '') => td(body, `vertical-align:top;${style}`)
    const L = (n, p = 'L') => Array.from({ length: n }, (_, i) => `${p}${i}`).join('<br>')
    const head = `<thead><tr>${top('H')}</tr></thead>`, foot = `<tfoot><tr>${top('F')}</tr></tfoot>`
    const cases = {
      'five lines, a middle-aligned cell topped': [sp(1050) + T(`<tr>${td(L(5))}${td('x')}</tr>`)],
      'two lines, orphans unmet (guard)': [sp(1080) + T(`<tr>${td(L(2))}${td('x')}</tr>`)],
      'three lines, widows given up for orphans': [sp(1050) + T(`<tr>${td(L(3))}${td('x')}</tr>`)],
      'four lines, widows kept': [sp(1020) + T(`<tr>${top(L(4))}${top('x')}</tr>`)],
      'no orphans or widows to keep': [sp(1080) + T(`<tr>${td(L(2))}${td('x')}</tr>`, 'orphans:1;widows:1')],
      'cells of uneven length': [sp(1050) + T(`<tr>${td(L(5))}${td(L(2, 'y'))}</tr>`)],
      'both cells cut': [sp(1050) + T(`<tr>${td(L(5))}${td(L(6, 'y'))}</tr>`)],
      'a row avoiding breaks inside (guard)': [sp(1050) + T(`<tr style="break-inside:avoid">${td(L(5))}${td('x')}</tr>`)],
      'a cell\'s block avoiding breaks inside': [sp(1050) + T(`<tr>${td(L(5))}${top(`<div style="break-inside:avoid">${L(3, 'y')}</div>`)}</tr>`)],
      'a row of explicit height, a bottom-aligned cell topped': [sp(1000) + T(`<tr style="height:200px">${top('L0')}${td('B0', 'vertical-align:bottom')}</tr>`)],
      'rows around it': [sp(990) + T(`<tr>${td('A0')}</tr><tr>${td(L(5))}${td('x')}</tr><tr>${td('Z0')}</tr>`)],
      'a cell\'s second paragraph moved whole': [sp(1020) + T(`<tr>${top(`<p>${L(2, 'P')}</p><p>${L(3)}</p>`)}${top('x')}</tr>`)],
      'a first line crossing (guard)': [sp(1110) + T(`<tr>${top(L(5))}${top('x')}</tr>`)],
      'padding above a crossing first line': [sp(1090) + T(`<tr>${top(L(5), 'padding-top:20px')}${top('x')}</tr>`)],
      'only a cell\'s padding crossing (guard)': [sp(1050) + T(`<tr>${top('P0', 'padding-bottom:60px')}${top('x')}</tr>`)],
      'a cell of explicit height under a repeated header': [sp(1000) + T(`${head}<tbody><tr>${td('E0', 'height:100px')}</tr><tr>${top('Z0')}</tr></tbody>`)],
      'a row taller than a page, its first line crossing': [sp(1110) + T(`<tr>${top(L(40))}${top('x')}</tr>`), 3],
      'a row taller than a page, orphans unmet': [sp(1080) + T(`<tr>${top(L(40))}${top('x')}</tr>`), 3],
      'a repeated footer\'s room': [sp(1000) + T(`${head}<tbody><tr>${top(L(6))}${top('x')}</tr></tbody>${foot}`)],
      'a repeated footer\'s room, orphans unmet (guard)': [sp(1030) + T(`${head}<tbody><tr>${top(L(3))}${top('x')}</tr></tbody>${foot}`)],
      // Chrome keeps the rows a cell spans at their unbroken heights, its pushed lines overflowing the row below (Z in
      // L4's 30 px line); daeepdf grows them, so they sit a few px lower: page 1 as Chrome has it, then Z below L4
      'a cell spanning two rows': [sp(1050) + T(`<tr>${top(L(5), '" rowspan="2')}${top('a')}</tr><tr>${top('b')}</tr><tr>${top('Z')}</tr>`), 2,
        (mine, theirs) => sameBands(mine.slice(0, 1), theirs.slice(0, 1)) && mine[1].length === 4 && theirs[1].length === 4 &&
          mine[1][3][0] - mine[1][2][0] >= 29 && theirs[1][3][0] - theirs[1][2][0] < 29],
      'a row a cell spans into': [sp(1020) + T(`<tr>${top('A0')}${top(L(6, 'S'), '" rowspan="2')}</tr><tr>${top(L(4))}</tr>`), 2, (mine, theirs) => sameBands(mine, theirs, 2)],
      'default spacing and padding (guard)': [sp(1040) + `<table style="font-size:20px;line-height:30px"><tr><td>A0</td></tr><tr><td>${L(5)}</td><td>x</td></tr></table>`],
    }
    const r = await pagesOf('Row splitting', [Object.values(cases).map(([c]) => `<div style="break-before:page">${c}</div>`).join('')], bandsOf)
    if (r) {
      const [[ours, chrome]] = r
      const want = Object.values(cases).reduce((n, [, pages = 2]) => n + pages, 0)
      test('Row splitting: the cases print the pages expected, as many as Chrome\'s print', () => ok(ours.length === want && chrome.length === want, `${ours.length} pages, Chrome ${chrome.length}, ${want} expected`))
      let at = 0
      for (const [name, [, pages = 2, same = sameBands]] of Object.entries(cases)) {
        const [mine, theirs] = [ours.slice(at, at + pages), chrome.slice(at, at + pages)]
        at += pages
        test(`Row splitting: ${name}: the row breaks as Chrome prints it`, () => ok(same(mine, theirs), `daeepdf ${show(mine)}, Chrome ${show(theirs)}`))
      }
    }
  }

  if (POPPLER) {
    // A repeated footer's shared border: Chrome's print draws the cut row's bottom as the border it shares with the
    // next body row, the footer's top as its own at the table's end, the footer's on top; each lays out its own half
    const rows = Array.from({ length: 60 }, (_, i) => `<tr><td>R${i + 1}</td><td>v</td></tr>`).join('')
    // rows of six lines, one of which page 1's end splits, its parts around a copy of the footer and header
    const tall = Array.from({ length: 20 }, (_, i) => `<tr><td>R${i + 1}a<br>b<br>c<br>d<br>e<br>f</td><td>v</td></tr>`).join('')
    const G = 'solid rgb(0,128,0)', R = 'solid rgb(255,0,0)'
    const table = (css, body = rows) => `<style>table{border-collapse:collapse;font:14px/20px T;margin:20px}td,th{border:1px solid rgb(0,0,255);padding:4px}${css}</style>` +
      `<table><thead><tr><th>Head</th><th>H2</th></tr></thead><tbody>${body}</tbody><tfoot><tr><td>Foot</td><td>F2</td></tr></tfoot></table>`
    const cases = {
      'plain (guard)': table(''),
      'body rows\' bottoms': table(`tbody td{border-bottom:6px ${G}}`),
      'body rows\' tops': table(`tbody td{border-top:6px ${G}}`),
      'the footer\'s top': table(`tfoot td{border-top:10px ${R}}`),
      'both, the body\'s wider': table(`tbody td{border-bottom:6px ${G}}tfoot td{border-top:4px ${R}}`),
      'the table\'s last row\'s bottom': table(`tbody tr:last-child td{border-bottom:10px ${G}}`),
      'a split row, body rows\' bottoms': table(`tbody td{border-bottom:6px ${G}}`, tall),
      'a split row, body rows\' tops': table(`tbody td{border-top:6px ${G}}`, tall),
    }
    // borders only: the two renderers place glyphs a sub-pixel apart
    const PAL = { B: [0, 0, 255], G: [0, 128, 0], R: [255, 0, 0] }
    // the color runs down columns 40 and 70 of a page from y, n px at 96 dpi, as [kind, top, length]; others left out
    const runs = (pdf, page, y, n) => {
      const crop = raster(pdf, ['-r', '96', '-f', `${page}`, '-l', `${page}`, '-x', '40', '-y', `${y}`, '-W', '31', '-H', `${n}`])
      return [0, 30].map(x => {
        const out = []
        for (let i = 0; i < n; i++) {
          const k = Object.entries(PAL).find(([, c]) => c.every((v, j) => Math.abs(v - crop.at(x, i)[j]) < 60))?.[0]
          if (k && out.at(-1)?.[0] === k && out.at(-1)[1] + out.at(-1)[2] === y + i) out.at(-1)[2]++
          else if (k) out.push([k, y + i, 1])
        }
        return out
      })
    }
    // down each column across page 1's end and page 2's top
    const edges = pdf => { const [a1, b1] = runs(pdf, 1, 1040, 82), [a2, b2] = runs(pdf, 2, 0, 90); return [a1, a2, b1, b2] }
    const near = (a, b) => a.length === b.length && a.every(([k, at, n], i) => k === b[i][0] && Math.abs(at - b[i][1]) <= 1 && Math.abs(n - b[i][2]) <= 1)
    const runsOf = r => r.map(([k, at, n]) => `${k}${n}@${at}`).join(' ')
    const r = await pagesOf('Footer junction', Object.values(cases), edges)
    if (r) Object.keys(cases).forEach((name, i) => {
      const [mine, theirs] = r[i]
      test(`Footer junction: ${name}: the borders draw and lie as in Chrome's print`, () =>
        ok(mine.every((m, k) => near(m, theirs[k])), `daeepdf ${mine.map(runsOf).join(' | ')}, Chrome ${theirs.map(runsOf).join(' | ')}`))
    })
  }

  if (POPPLER) {
    // A row a page break cuts keeps the line along its top on the page it starts on, however little of it is there:
    // Chrome's print draws every row line on every page, a cut row's included
    const td = 'border:1px solid #333'
    const html = `<table style="border-collapse:collapse;font:14px/20px T"><thead><tr><th style="${td}">Head</th><th style="${td}">H2</th></tr></thead><tbody>` +
      Array.from({ length: 20 }, (_, i) => `<tr><td style="${td}">R${i + 1}<br>b<br>c<br>d<br>e<br>f</td><td style="${td}">v</td></tr>`).join('') +
      `</tbody><tfoot><tr><td style="${td}">Foot</td><td style="${td}">F2</td></tr></tfoot></table>`
    // the top of each line across the first column, page by page at 96 dpi; text never darkens all of it
    const lines = pdf => [1, 2, 3].map(page => {
      const strip = raster(pdf, ['-r', '96', '-f', `${page}`, '-l', `${page}`, '-W', '40', '-H', '1123']), out = []
      let prev = false
      for (let y = 0; y < strip.height; y++) {
        const dark = [6, 12, 18, 24, 30].every(x => Math.max(...strip.at(x, y)) < 140)
        if (dark && !prev) out.push(y)
        prev = dark
      }
      return out
    })
    const r = await pagesOf('Cut rows', [html], lines)
    if (r) {
      const [[mine, theirs]] = r
      test('Cut rows: every row line draws on its page, as in Chrome\'s print', () =>
        ok(mine.every((p, i) => p.length === theirs[i].length && p.every((y, k) => Math.abs(y - theirs[i][k]) <= 1)), `daeepdf ${JSON.stringify(mine)}, Chrome ${JSON.stringify(theirs)}`))
    }
  }

  if (POPPLER) {
    // Flex and grid containers break as Chrome's print breaks them: rows (flex lines, grid rows, a column flex's items)
    // as a table's, each case a page end cutting its container, read per half page as two columns' ink bands
    const lines = (n, p = 'L') => Array.from({ length: n }, (_, i) => `${p}${i}`).join('<br>')
    const sp = h => `<div style="height:${h}px"></div>`
    const T = 'font-size:20px;line-height:30px'
    const item = (style, body) => `<div style="flex:1;${style}">${body}</div>`
    const row = (style, ...items) => `<div style="display:flex;${T};${style}">${items.join('')}</div>`
    const column = (style, ...items) => `<div style="display:flex;flex-direction:column;${T};${style}">${items.map(b => `<div>${b}</div>`).join('')}</div>`
    const grid = (style, ...items) => `<div style="display:grid;grid-template-columns:1fr 1fr;${T};${style}">${items.map(b => `<div>${b}</div>`).join('')}</div>`
    const wrap = (style, ...items) => `<div style="display:flex;flex-wrap:wrap;${T};${style}">${items.map(b => `<div style="width:50%">${b}</div>`).join('')}</div>`
    const tall = `<div style="line-height:40px">${lines(3)}</div>`
    const cases = {
      'a row whose top item keeps too few lines moves whole': sp(1050) + row('', item('', lines(6)), item('line-height:40px', lines(3))),
      'a row whose items all keep two lines splits': sp(1050) + row('', item('', lines(6)), item('', lines(6))),
      'a row whose short item ends above the end splits around it': sp(1050) + row('', item('', lines(6)), item('', lines(1))),
      'a row with an inline drawing at its top moves whole': sp(1050) + row('', item('', lines(6)), item('', '<svg width="40" height="120"><rect width="40" height="120"/></svg>')),
      'a row with an item avoiding breaks moves whole': sp(1050) + row('', item('', lines(6)), item('break-inside:avoid', lines(4))),
      'a row with an item\'s margin crossing moves whole': sp(1100) + row('', item('margin-top:40px', lines(2)), item('', lines(4))),
      'a centered item whose first line crosses starts the next page': sp(1050) + row('align-items:center', item('', lines(6)), item('', lines(4))),
      'a centered item past the end keeps its place': sp(1050) + row('align-items:center', item('', lines(6)), item('', lines(1))),
      'an end-aligned item past the end keeps its place': sp(1050) + row('align-items:flex-end', item('', lines(6)), item('', lines(1))),
      'bordered items split with their borders': sp(1050) + row('', item('border:2px solid', lines(6)), item('border:2px solid', lines(6))),
      'a column flex breaks between items': sp(1050) + column('', ...Array.from({ length: 5 }, (_, i) => `C${i}`)),
      'a column flex item keeps its orphans': sp(1050) + column('', lines(1), lines(4, 'M')),
      'a column flex drops a gap at the end': sp(1050) + column('gap:10px', ...Array.from({ length: 5 }, (_, i) => `C${i}`)),
      'a column flex keeps an item\'s margin at the end': sp(1055) + `<div style="display:flex;flex-direction:column;${T}"><div>${lines(2)}</div><div style="margin-top:20px">${lines(2, 'M')}</div></div>`,
      'a grid splits its items': sp(1050) + grid('', lines(5), lines(3)),
      'a grid row whose top item keeps too few lines moves whole': sp(1050) + grid('', lines(6), tall),
      'a grid splits its second row': sp(1000) + grid('', lines(1), lines(1), lines(4), lines(4)),
      'a grid drops a row gap at the end': sp(1050) + grid('row-gap:20px', lines(2), lines(2), lines(2), lines(2)),
      'a grid moving its first row leaves its border and padding': sp(1050) + grid('border:3px solid;padding:5px', lines(1), tall),
      'a wrapped flex splits its second line': sp(1000) + wrap('', lines(1), lines(1), lines(4), lines(4)),
      'a wrapped flex drops a row gap at the end': sp(1050) + wrap('row-gap:20px', lines(2), lines(2), lines(2), lines(2)),
    }
    const halves = pdf => grayPages(pdf).map(p => [0, p.w >> 1].map(x0 => inkBands(p, x0, p.w >> 1)))
    const r = await pagesOf('Flex and grid', [Object.values(cases).map(c => `<div style="break-before:page">${c}</div>`).join('')], halves)
    if (r) {
      const [[ours, chrome]] = r
      const columns = pages => JSON.stringify(pages.map(p => p.map(bands => bands.map(b => b.map(v => +v.toFixed(1))))))
      Object.keys(cases).forEach((name, i) => {
        const [mine, theirs] = [ours.slice(2 * i, 2 * i + 2), chrome.slice(2 * i, 2 * i + 2)]
        test(`Flex and grid: ${name}, as Chrome prints it`, () =>
          ok(chrome.length === 2 * Object.keys(cases).length && mine.length === 2 && mine.every((p, k) => sameBands(p, theirs[k])), `daeepdf ${columns(mine)}, Chrome ${columns(theirs)}`))
      })
    }
  }

  if (POPPLER) {
    // Breaks against Chrome's print: each page's words, and each word as far down its page in both but for a constant
    // (the two fonts give a word's box different heights)
    // a box h px tall, its F 40px down, so pdftotext keeps the F's top in both prints
    const fill = h => `<div style="height:${h}px;padding-top:40px;box-sizing:border-box">F</div>`
    const words = n => Array.from({ length: n }, (_, i) => 'w' + (i + 1)).join(' ')
    const flex = (items, css = '') => `<p>before</p><div style="display:flex;gap:10px;${css}">${items}</div><p>after</p>`
    const grid = items => `<p>before</p><div style="display:grid;grid-template-columns:1fr 1fr">${items}</div><p>after</p>`
    const head = (css = 'break-after:avoid') => `<h2 style="${css}">HEAD</h2>`
    const headed = Array.from({ length: 60 }, (_, i) => `<tr><td>row${i + 1}</td></tr>`).join('')
    const table = css => fill(40) + `<table style="${css}"><thead><tr><th>HEAD</th></tr></thead><tbody>${headed}</tbody></table>`
    // each word once, so a word pdftotext leaves out of one print's boxes can't pair with another
    const unique = (tag, n, k) => Array.from({ length: n }, (_, i) => `<${tag}>${Array.from({ length: k }, (_, j) => `i${i + 1}w${j + 1}`).join(' ')}</${tag}>`).join('')
    const groups = [
      // P-12: a forced break on a flex row's or a grid's item falls before or after its whole row, a first or last
      // row's at its container
      ['P-12', 'a forced break on a flex or grid item falls at its row', {
        'middle item': flex('<div>A1</div><div style="break-before:page">A2</div><div>A3</div>'),
        'first item': flex('<div style="break-before:page">B1</div><div>B2</div>'),
        'after, first item': flex('<div style="break-after:page">C1</div><div>C2</div>'),
        'after, last item': flex('<div>D1</div><div style="break-after:page">D2</div>'),
        'second line': flex('<div style="width:150px">E1</div><div style="width:150px">E2</div><div style="width:40px;break-before:page">E3</div>', 'flex-wrap:wrap;width:200px;gap:0'),
        'grid, first row': grid('<div>G1</div><div style="break-before:page">G2</div><div>G3</div><div>G4</div>'),
        'grid, second row': grid('<div>H1</div><div>H2</div><div>H3</div><div style="break-before:page">H4</div>'),
      }],
      // P-11: a break-inside: avoid box taller than a page moves to a page of its own first
      ['P-11', 'a box avoiding breaks inside, taller than a page, starts a page', {
        tall: fill(500) + `<div style="break-inside:avoid">${Array.from({ length: 60 }, (_, i) => `<p>L${i + 1}</p>`).join('')}</div>`,
      }],
      // P-10: break-before and break-after: avoid move the break back to the latest one that doesn't avoid, so a
      // heading goes on with what follows it
      ['P-10', 'a break between boxes that avoid one moves back', {
        after: fill(1080) + head() + `<p>${words(30)}</p>`,
        legacy: fill(1080) + head('page-break-after:avoid') + `<p>${words(30)}</p>`,
        'avoid-page': fill(1080) + head('break-after:avoid-page') + `<p>${words(30)}</p>`,
        chain: fill(1056) + '<h1 style="break-after:avoid">ONE</h1>' + head() + `<p>${words(30)}</p>`,
        'last child': fill(1080) + `<section>${head()}</section><p>${words(30)}</p>`,
        before: fill(1080) + head('') + `<p style="break-before:avoid">NEXT ${words(30)}</p>`,
        'before a box': fill(1080) + head() + '<div style="height:200px;background:#ccc">BOX</div>',
        orphans: fill(1056) + head() + `<p>${words(30)}</p>`,
        'last lines': fill(1000) + '<p>a1<br>a2<br>a3<br>a4</p><p style="break-before:avoid">NEXT<br>n2</p>',
        'too few lines': fill(1024) + '<p>a1<br>a2<br>a3</p><p style="break-before:avoid">NEXT<br>n2</p>',
        rows: fill(1080) + '<table><tr style="break-after:avoid"><td>R1</td></tr><tr><td>R2</td></tr><tr><td>R3</td></tr></table>',
      }],
      // P-14: a separated table's repeated header starts its page: a gap row adds a spacing of its own, and none fits
      // in the spacing a page's end falls in
      ['P-14', 'a repeated header starts its page', {
        'row crossing the page\'s end': table('border-spacing:10px 20px'),
        'page\'s end in the spacing': table('border-spacing:10px'),
      }],
      // L-6: a multi-column box crossing a page's end fills its columns up to the end and goes on below
      ['L-6', 'a multi-column box fills its columns to the page\'s end', {
        text: fill(700) + `<div style="columns:2;column-gap:20px">${words(400)}</div>`,
        paragraphs: fill(500) + `<div style="columns:3;column-gap:16px;border:2px solid;padding:8px">${unique('p', 60, 14)}</div><p>After</p>`,
        list: fill(800) + `<ol style="columns:2;margin:0">${unique('li', 60, 8)}</ol>`,
        pages: `<div style="columns:2">${words(2600)}</div>`,
      }],
    ]
    // X-4: a box in a writing mode other than its parent's moves whole to the next page, one taller than a page from
    // its top, sliced across pages as is a vertical line past its box; a column draws on every page it reaches
    const blue = 'background:#9cf'
    const turned = {
      'vertical-rl columns': fill(1000) + `<div style="writing-mode:vertical-rl;columns:2;height:200px;${blue}">${words(40)}</div>`,
      'vertical-lr columns': fill(1000) + `<div style="writing-mode:vertical-lr;columns:2;height:200px;${blue}">${words(40)}</div>`,
      'a plain vertical box': fill(1000) + `<div style="writing-mode:vertical-rl;height:200px;${blue}">${words(40)}</div>`,
      'a vertical flex box': fill(1000) + `<div style="writing-mode:vertical-rl;display:flex;height:200px;${blue}"><div>${words(10)}</div><div>${words(10)}</div></div>`,
      'a horizontal box in a vertical one': fill(1000) +
        `<div style="writing-mode:vertical-rl;height:200px;${blue}"><div style="writing-mode:horizontal-tb;width:100px">${words(30)}</div></div>`,
      'vertical columns taller than a page': fill(600) + `<div style="writing-mode:vertical-rl;columns:2;height:1400px;${blue}">${words(160)}</div>`,
      'a vertical box taller than a page': fill(1100) + `<div style="writing-mode:vertical-rl;height:1400px;${blue}">${words(60)}</div>`,
      'one at a page\'s top': `<div style="writing-mode:vertical-rl;height:1400px;${blue}">${words(60)}</div>`,
      'a line running on past its box': `<div style="writing-mode:vertical-rl;white-space:nowrap;height:100px;${blue}">${words(399)}</div>`,
    }
    const style = '<style>body{font:16px/24px T}h1,h2{margin:0;font:inherit}</style>'
    const same = pdf => pdf
    const [broken, sideways] = await Promise.all([
      pagesOf('Breaks like Chrome', groups.flatMap(([, , cases]) => Object.values(cases).map(body => style + body)), same),
      pagesOf('X-4', Object.values(turned).map(body => style + body + '<p style="margin:0;color:red">After</p>'), same),
    ])
    // each page's words, and the tops of those pdftotext -bbox keeps, as it leaves out one whose font box reaches above
    // the page
    const pages = pdf => {
      const plain = poppler('pdftotext', ['-layout', pdf, '-']).toString().split('\f').slice(0, -1)
      const boxed = poppler('pdftotext', ['-bbox', pdf, '-']).toString().split('<page ').slice(1)
      return plain.map((text, i) => ({ words: text.split(/\s+/).filter(Boolean),
        tops: [...(boxed[i] ?? '').matchAll(/yMin="([\d.]+)"[^>]*>([^<]*)</g)].map(m => ({ text: m[2], y: +m[1] })) }))
    }
    if (broken) {
      let at = 0
      for (const [item, what, cases] of groups) for (const name of Object.keys(cases)) {
        const [mine, chrome] = broken[at++]
        test(`${item}: ${what} (${name})`, () => {
          const [ours, theirs] = [pages(mine), pages(chrome)], show = p => p.map(x => x.words.join(' ')).join(' | ')
          ok(show(ours) === show(theirs), `daeepdf ${show(ours)}\n    Chrome ${show(theirs)}`)
          const offsets = ours.flatMap((p, i) => {
            const rest = [...theirs[i]?.tops ?? []]
            return p.tops.flatMap(w => { const j = rest.findIndex(t => t.text === w.text); return j < 0 ? [] : [w.y - rest.splice(j, 1)[0].y] })
          })
          ok(offsets.length, 'no word top in both prints')
          ok(Math.max(...offsets) - Math.min(...offsets) <= 1, `word tops off Chrome's by ${Math.min(...offsets).toFixed(1)} to ${Math.max(...offsets).toFixed(1)}pt`)
        })
      }
    }
    if (sideways) {
      // each page's box of blue background, red text and black text, in CSS px from pages drawn at 48 dpi
      const colorBoxes = pdf => Array.from({ length: +/Pages:\s+(\d+)/.exec(poppler('pdfinfo', [pdf]).toString())[1] }, (_, i) => {
        const { width, height, px } = raster(pdf, ['-r', '48', '-f', `${i + 1}`, '-l', `${i + 1}`]), boxes = {}
        for (let o = 0; o < width * height * 3; o += 3) {
          const [r, g, b] = [px[o], px[o + 1], px[o + 2]]
          const k = r > 200 && g < 90 && b < 90 ? 'red' : b > 200 && r < 190 && g > 170 ? 'blue' : r < 90 && g < 90 && b < 90 ? 'ink' : null
          if (!k) continue
          const x = (o / 3 % width) * 2, y = Math.floor(o / 3 / width) * 2, q = boxes[k] ??= [x, y, x, y]
          boxes[k] = [Math.min(q[0], x), Math.min(q[1], y), Math.max(q[2], x), Math.max(q[3], y)]
        }
        return boxes
      })
      // each page's words, in any order; pdftotext reads Chrome's vertical words backwards, a page's end cutting some
      const pageWords = (pdf, flip) => pages(pdf).map(p => p.words.map(w => flip && /^\d+w?$/.test(w) ? [...w].reverse().join('') : w).sort().join(' '))
      Object.keys(turned).forEach((name, i) => test(`X-4: a box in another writing mode breaks as Chrome's print breaks it (${name})`, () => {
        const [ours, theirs] = sideways[i], [a, b] = [colorBoxes(ours), colorBoxes(theirs)]
        const show = pages => pages.map((p, i) => `p${i + 1} ` + Object.entries(p).map(([k, q]) => `${k} ${q.join(',')}`).join(' ')).join(' | ')
        ok(a.length === b.length && a.every((p, i) => Object.keys(p).sort().join() === Object.keys(b[i]).sort().join() &&
          Object.entries(p).every(([k, q]) => q.every((v, j) => Math.abs(v - b[i][k][j]) <= 4))), `daeepdf ${show(a)}\n    Chrome ${show(b)}`)
        const [wa, wb] = [pageWords(ours, false), pageWords(theirs, true)]
        ok(wa.join(' | ') === wb.join(' | '), `words: daeepdf ${wa.join(' | ')}\n    Chrome ${wb.join(' | ')}`)
      }))
    }
  }

  {
    // L-1: plain text needs a fix a page, so the fix cap must grow past MAX_FIXES (300) with the pages, else every page
    // past it cuts a line in half: 1,000 lines make 334, and Chrome's print keeps 3 whole lines on each
    const html = `<!doctype html><html><head><meta charset="utf-8">${FONT_FACE}<style>body{font:16px/24px T}</style></head><body>` +
      Array.from({ length: 1000 }, (_, i) => `<p>Line ${i + 1}</p>`).join('') + '</body></html>'
    const print = ['Page.printToPDF', { paperWidth: 200 / 72, paperHeight: 60 / 72, marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0, printBackground: true }]
    const [ours, theirs] = await Promise.all([
      run('L-1', `const f = await D.pdf.render(${JSON.stringify(html)}, { size: { width: 200, height: 60 } }); return { pages: f.pages, warnings: f.warnings.map(w => w.code) }`, 300000),
      POPPLER && devtools(html, [['Emulation.setEmulatedMedia', { media: 'print' }], print], 300000, { 'font.ttf': readFileSync(FONT) })
        .then(([, printed]) => +/Pages:\s+(\d+)/.exec(poppler('pdfinfo', [Buffer.from(printed.data, 'base64')]).toString())[1], e => { test('L-1: Chrome prints', () => { throw e }); return null }),
    ])
    if (ours && theirs) test('L-1: 1,000 lines on 3-line pages make as many pages as Chrome\'s print', () => ok(theirs > 300 && ours.pages === theirs, `daeepdf ${ours.pages}, Chrome ${theirs}`))
    if (ours) test('L-1: and reach no limit', () => ok(!ours.warnings.includes('limit-reached'), ours.warnings.join()))
  }

  {
    const r = await run('S-12', `
      const tall = '<div style="height:1e9px;background:#f00"></div>'
      const pv = document.createElement('div'); document.body.appendChild(pv)
      const band = () => '<div style="height:600px"></div>'
      return {
        capture: await settle(D.fromHTML(tall, { size: 'A4' })),
        preview: await settle(D.previewHTML(tall, pv, { size: 'A4' })), frames: pv.querySelectorAll('iframe').length,
        bands: await settle(D.renderHTMLtoPDF('<p>x</p>', { size: 'A4' }, { security: null, header: band, footer: band })),
      }`)
    if (r) {
      test('S-12: a template past the page limit is refused before capture', () =>
        ok(/more than the 10000 allowed/.test(r.capture), r.capture))
      test('S-12: a preview past the page limit is refused before any page frame', () =>
        ok(/more than the 10000 allowed/.test(r.preview) && r.frames === 0, `${r.preview}, ${r.frames} frames`))
      test('S-12: a header and footer taller than the page are named in the error (B-34)', () =>
        ok(/header and footer/.test(r.bands) && !/custom page size/.test(r.bands), r.bands))
    }
  }

  {
    const r = await run('B-02', `
      const font = ${JSON.stringify(FACE)} + '<div style="font:16px/20px T">'
      const body = font + '<p style="margin:0">Page one</p><div style="height:1200px"></div><p style="margin:0">Page two</p></div>'
      // the header band is how far the content moves down: its transform on page 2
      const capture = async header => {
        const cmds = (await D.fromHTML(body, { size: 'A4' }, {}, { header })).commands
        return { band: -(cmds.find(c => c.type === 'transform-push' && c.page === 2)?.matrix?.[5] ?? 0),
          texts: cmds.filter(c => c.type === 'text').map(c => [c.page, c.text.trim(), Math.round(c.y)]) }
      }
      return {
        pageOneEmpty: await capture((p) => p === 1 ? '' : font + 'Annual report</div>'),
        tallerLater: await capture((p) => font + 'Report' + (p > 1 ? '<br>continued' : '') + '</div>'),
      }`)
    if (r) {
      const on = (cap, text, page) => cap.texts.find(([p, t]) => t === text && p === page)
      test('B-02: a header left out of page 1 still prints on the later pages, above the content', () => {
        const c = r.pageOneEmpty
        ok(on(c, 'Annual report', 2) && !on(c, 'Annual report', 1) && c.band >= 15, JSON.stringify(c))
      })
      test('B-02: a header that grows on later pages gets a band for all its lines', () => {
        const c = r.tallerLater, report = on(c, 'Report', 2), cont = on(c, 'continued', 2)
        ok(report && cont && cont[2] >= report[2] + 12 && c.band >= 30, JSON.stringify(c))
      })
    }
  }

  {
    const r = await run('B-03', `return {
      before: await texts('<p>Alpha</p><div style="page-break-before:always"></div><p>Beta</p>'),
      after: await texts('<p style="break-after:page">Alpha</p><div></div><p>Beta</p>'),
    }`)
    if (r) {
      test('B-03: an empty page-break-before element starts a new page', () => eq(r.before.join(' '), '1:Alpha 2:Beta'))
      test('B-03: a forced break before an empty element is kept', () => eq(r.after.join(' '), '1:Alpha 2:Beta'))
    }
  }

  {
    const r = await run('B-04', `
      const font = ${JSON.stringify(FACE)}
      const rows = Array.from({ length: 70 }, (_, i) => '<tr><td>R' + (i + 1) + '</td></tr>').join('')
      const table = (css, head) => font + '<style>table{border-collapse:collapse;width:300px;font:16px/20px T}td,th{padding:2px 4px}' +
        'tbody tr:nth-child(even) td{background:rgb(204,204,204)}' + css + '</style><table>' + head + '<tbody>' + rows + '</tbody></table>'
      // page 2's header cells (text color, fill behind) and its first body row (number, fill behind)
      const page2 = async html => {
        const cmds = (await D.fromHTML(html, { size: 'A4' })).commands.filter(c => c.page === 2)
        const fill = t => cmds.filter(c => c.type === 'rect' && c.fill && c.y <= t.y && t.y <= c.y + c.h).map(c => c.fill.join('.')).join(' ')
        const text = cmds.filter(c => c.type === 'text')
        const head = text.filter(t => t.text.startsWith('Head')).map(t => t.color.join('.') + ' on ' + fill(t))
        const first = text.find(t => /^R\\d+$/.test(t.text.trim()))
        return { head, first: first && [+first.text.trim().slice(1), fill(first)] }
      }
      return {
        cells: await page2(table('thead th{background:rgb(51,51,51);color:#fff}', '<thead><tr><th>Head</th></tr></thead>')),
        group: await page2(table('thead{background:rgb(51,51,51)}th{color:#fff}', '<thead><tr><th>Head</th></tr></thead>')),
        noHead: await page2(table('', '')),
        twoRows: await page2(table('', '<thead><tr><th>Head</th></tr><tr><th>Head2</th></tr></thead>')),
      }`)
    if (r) {
      test('B-04: a repeated header keeps its thead cell styling', () => eq(r.cells.head.join(), '255.255.255 on 51.51.51'))
      test('B-04: a repeated header keeps the thead\'s own background', () => eq(r.group.head.join(), '255.255.255 on 51.51.51'))
      // tr:nth-child(even) is gray, so a row's fill must follow its number's parity
      const striped = ([n, fill] = []) => n !== undefined && (n % 2 === 0) === /204/.test(fill)
      test('B-04: striping keeps its parity after a break in a table without thead', () => ok(striped(r.noHead.first), JSON.stringify(r.noHead.first)))
      test('B-04: striping keeps its parity after a break under a two-row thead', () => ok(striped(r.twoRows.first), JSON.stringify(r.twoRows.first)))
    }
  }

  {
    const r = await run('B-13', `
      // seven 20px lines with markup in each, starting fitAbove px above the page 1/2 boundary
      const para = fitAbove => '<div style="height:' + (841.89 * 96 / 72 - fitAbove) + 'px"></div><p style="margin:0">' +
        Array.from({ length: 7 }, (_, i) => 'L' + (i + 1) + 'start <b>bold</b> <a href="https://e.com/">link</a> end').join('<br>') + '</p>'
      const starts = async html => (await texts(html)).filter(t => /:L\\d+start$/.test(t)).map(t => t.replace('start', '')).join(' ')
      return { orphan: await starts(para(30)), widow: await starts(para(130)) }`)
    if (r) {
      test('B-13: one line left behind is an orphan even when it holds markup', () => eq(r.orphan, '2:L1 2:L2 2:L3 2:L4 2:L5 2:L6 2:L7'))
      test('B-13: one line carried over is a widow even when the lines hold markup', () => eq(r.widow, '1:L1 1:L2 1:L3 1:L4 1:L5 2:L6 2:L7'))
    }
  }

  {
    const r = await run('B-14', `return {
      lastChild: await texts('<div><p>RecOne</p><div style="page-break-after:always"></div></div><div><p>RecTwo</p></div>'),
      text: await texts('<div><p style="break-after:page">Alpha</p></div>Beta'),
      outOfFlow: await texts('<p style="break-after:page">Alpha</p><div style="position:absolute;top:0;right:0">Abs</div><p>Beta</p>'),
    }`)
    if (r) {
      test('B-14: a forced break after a last child breaks after its parent', () => eq(r.lastChild.join(' '), '1:RecOne 2:RecTwo'))
      test('B-14: a forced break pushes the text that follows', () => eq(r.text.join(' '), '1:Alpha 2:Beta'))
      test('B-14: a forced break pushes the next in-flow sibling, not a positioned one', () => eq(r.outOfFlow.filter(t => !t.endsWith('Abs')).join(' '), '1:Alpha 2:Beta'))
    }
  }

  {
    const r = await run('B-15', `
      const words = 'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor'.split(' ')
      const para = '<div style="height:' + (841.89 * 96 / 72 - 70) + 'px"></div><p style="margin:0;width:400px;text-align:justify">' +
        Array.from({ length: 120 }, (_, i) => words[i % words.length]).join(' ') + '</p>'
      const cmds = (await D.fromHTML(${JSON.stringify(FACE)} + '<div style="font:16px/20px T">' + para + '</div>', { size: 'A4' })).commands
      // the right edge of each line on page 1, in pt
      const right = new Map()
      for (const c of cmds) if (c.type === 'text' && c.page === 1) right.set(Math.round(c.y), Math.max(right.get(Math.round(c.y)) ?? 0, c.x + c.maxWidth))
      return [...right.values()].map(v => +v.toFixed(1))`)
    if (r) test('B-15: a justified paragraph keeps its last line before a page split justified', () =>
      ok(r.length >= 3 && r.every(v => Math.abs(v - 300) < 0.5), JSON.stringify(r)))
  }

  {
    const r = await run('D-16', `
      const PAGE = 841.89 * 96 / 72
      // seven lines whose superscripts rise above the first letter; six would fit at a 22px pitch
      const sup = '<div style="line-height:22px"><div style="height:' + (PAGE - 143) + 'px"></div><p style="margin:0">' +
        Array.from({ length: 7 }, (_, i) => 'L' + (i + 1) + 'start x<sup>2</sup> <sub>i</sub> end').join('<br>') + '</p></div>'
      const lines = (await texts(sup)).filter(t => /:L\\d+start/.test(t)).map(t => t.split('start')[0]).join(' ')
      // a flex item that moves less than its margin: corrected past a page and a half, refined by later passes
      const flex = (await D.fromHTML('<div style="display:flex;flex-direction:column;justify-content:space-evenly;height:2620px">' +
        '<div style="height:390px"></div><div style="height:1120px;break-inside:avoid;background:#f00"></div></div>', { size: 'A4' })).commands
        .filter(c => c.type === 'rect').map(c => (c.page - 1) * 841.89 + c.y)
      return { lines, flex: flex[0] }`)
    if (r) {
      test('D-16: a line pushed under a raised superscript keeps the rest of the paragraph on its page', () => eq(r.lines, '1:L1 1:L2 1:L3 1:L4 2:L5 2:L6 2:L7'))
      // within the break pass's 1px tolerance of the page 3 top
      test('D-16: a flex item pushed by margin still lands at a page top', () => ok(Math.abs(r.flex - 2 * 841.89) < 0.75, String(r.flex)))
    }
  }

  // "page:Ln" for each line of a template whose lines start "Ln" (or "An", "Nn"), and "page:wn" for words "wn"
  const STARTS = `const starts = async html => (await D.fromHTML(${JSON.stringify(FACE)} + html, { size: 'A4' })).commands
    .filter(c => c.type === 'text').flatMap(c => [...c.text.matchAll(/([LAN]\\d+)start|\\b(w\\d+)\\b/g)].map(m => c.page + ':' + (m[1] ?? m[2]))).join(' ')`
  const LINES = (prefix, n) => Array.from({ length: n }, (_, i) => prefix + (i + 1) + 'start words').join('<br>')
  // `inner` in 16px text, starting `above` px above the page 1/2 boundary
  const AT = (lineHeight, above, inner, width = '') => `<div style="font:16px/${lineHeight}px T;${width}"><div style="height:${PAGE - above}px"></div>${inner}</div>`

  {
    const r = await run('O-07', `${STARTS}
      return {
        orphan: await starts(${JSON.stringify(AT(40, 45, `<p style="margin:0">${LINES('L', 5)}</p>`))}),
        widow: await starts(${JSON.stringify(AT(40, 165, `<p style="margin:0">${LINES('L', 5)}</p>`))}),
        edge: await starts(${JSON.stringify(AT(20, 20, `<p style="margin:0">${LINES('L', 5)}</p>`))}),
        wrapped: await starts(${JSON.stringify(AT(40, 45, `<p style="margin:0">${Array.from({ length: 60 }, (_, i) => 'w' + i).join(' ')}</p>`, 'width:300px'))}),
      }`)
    if (r) {
      // how Chrome's print breaks the same templates
      test('O-07: a break in the leading above a paragraph\'s second line keeps orphans', () => eq(r.orphan, '2:L1 2:L2 2:L3 2:L4 2:L5'))
      test('O-07: a break in the leading above a paragraph\'s last line keeps widows', () => eq(r.widow, '1:L1 1:L2 1:L3 2:L4 2:L5'))
      test('O-07: a break exactly between two line boxes keeps orphans', () => eq(r.edge, '2:L1 2:L2 2:L3 2:L4 2:L5'))
      test('O-07: so does one in the leading of a wrapped paragraph', () => ok(/^2:w0 /.test(r.wrapped) && !/1:/.test(r.wrapped), r.wrapped))
    }
  }

  {
    const r = await run('O-13', `${STARTS}
      return {
        widow: await starts(${JSON.stringify(AT(20, 70, `<div>${LINES('A', 4)}<p style="margin:0">${LINES('N', 5)}</p></div>`))}),
        orphan: await starts(${JSON.stringify(AT(20, 90, `<div><p style="margin:0">${LINES('N', 3)}</p>${LINES('A', 3)}</div>`))}),
      }`)
    if (r) {
      // how Chrome's print breaks the same templates
      test('O-13: a nested block\'s lines don\'t count toward the widows of the text before it', () => eq(r.widow, '1:A1 1:A2 2:A3 2:A4 2:N1 2:N2 2:N3 2:N4 2:N5'))
      test('O-13: a nested block\'s lines don\'t count toward the orphans of the text after it', () => eq(r.orphan, '1:N1 1:N2 1:N3 2:A1 2:A2 2:A3'))
    }
  }

  {
    // a line pushed to page 2 whose larger span or raised sup sits above its first letter
    const lines = (n, line) => Array.from({ length: n }, (_, i) => 'L' + (i + 1) + 'start ' + line).join('<br>')
    const BIG = '<span style="font-size:32px">BIG</span> end'
    const r = await run('O-08', `
      // the preview carries the export's spacers: on page 2's card the page top is y = 0
      const cut = async html => {
        const pv = document.createElement('div'); document.body.appendChild(pv)
        await D.previewHTML(${JSON.stringify(FACE)} + html, pv, { size: 'A4' })
        const doc = pv.querySelectorAll('iframe')[1].contentDocument
        await doc.fonts.ready
        const boxes = [...doc.querySelectorAll('p span, p sup')].map(el => el.getBoundingClientRect())
        pv.remove()
        return { spans: boxes.length, crossing: boxes.filter(b => b.top < -0.5 && b.bottom > 0.5).map(b => [+b.top.toFixed(1), +b.bottom.toFixed(1)]) }
      }
      return {
        big: await cut(${JSON.stringify(AT(40, 100, `<p style="margin:0">${lines(5, BIG)}</p>`))}),
        // with no orphans or widows to keep, the larger span crossing first is still not where the line starts
        loose: await cut(${JSON.stringify(AT(40, 100, `<p style="margin:0;orphans:1;widows:1">${lines(5, BIG)}</p>`))}),
        sup: await cut(${JSON.stringify(AT(22, 143, `<p style="margin:0">${lines(7, 'x<sup style="font-size:14px;vertical-align:8px">(2)</sup> end')}</p>`))}),
      }`)
    if (r) {
      // a card with no span would pass as one with none crossing
      const below = c => ok(c.spans && !c.crossing.length, JSON.stringify(c))
      test('O-08: a line pushed to a page top keeps a larger span later in it below the boundary', () => below(r.big))
      test('O-08: the same with orphans and widows 1', () => below(r.loose))
      test('O-08: a line pushed to a page top keeps its raised superscript below the boundary', () => below(r.sup))
    }
  }

  {
    const WORDS = 'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore'.split(' ')
    const TEXT = Array.from({ length: 160 }, (_, i) => WORDS[i % WORDS.length]).join(' ')
    const r = await run('O-11', `
      document.head.appendChild(document.createElement('style')).textContent = '@font-face{font-family:T;src:url(font.ttf)}'
      await document.fonts.load('16px T')
      const live = html => { const el = document.createElement('div'); el.style.cssText = 'width:794px;font:16px/20px T'; el.innerHTML = html; document.body.appendChild(el); return el }
      // a spacer in a bottom-aligned flex item grows it upward: the pushed line doesn't move, so the push is undone
      const flex = live('<div style="display:flex;align-items:flex-end;height:1300px"><div id="item" style="width:300px">${TEXT}</div></div>')
      await D.fromDOM(flex, { size: 'A4' })
      // the caller's own text nodes side by side in a paragraph that keeps a push
      const para = live('<div style="height:${PAGE - 50}px"></div><p style="margin:0"></p>')
      const a = document.createTextNode('Hello there. '), b = document.createTextNode('${TEXT}')
      para.querySelector('p').append(a, b)
      await D.fromDOM(para, { size: 'A4' })
      return { undone: flex.querySelector('#item').childNodes.length, kept: [para.querySelector('p').childNodes.length, b.isConnected, a.data.length, b.data === '${TEXT}'] }`)
    if (r) {
      test('O-11: a text node split for a push that is undone is whole again', () => ok(r.undone === 1, JSON.stringify(r)))
      test('O-11: the caller\'s adjacent text nodes are not merged by the undo', () => ok(JSON.stringify(r.kept) === '[2,true,13,true]', JSON.stringify(r)))
    }
  }

  // Repeated headers

  {
    const r = await run('S-N08', `
      const B = await import('./internals.js')
      // what the break pass cloned into tbody under this thead, with rows of rowH px moving whole
      const pass = (head, rows, rowH, theadStyle = '') => {
        const box = document.createElement('div')
        box.style.cssText = 'position:absolute;top:0;left:0;width:794px'
        box.innerHTML = '<table><thead style="' + theadStyle + '">' + head + '</thead><tbody>' + ('<tr style="break-inside:avoid"><td style="height:' + rowH + 'px">row</td></tr>').repeat(rows) + '</tbody></table>'
        document.body.appendChild(box)
        B.applyPageBreaks(box, 1123)
        const n = sel => box.querySelectorAll('tbody ' + sel).length
        const out = { pushes: n('td[colspan]'), th: n('th'), hidden: n('.h') }
        box.remove()
        return out
      }
      const visible = '<tr><th>Head</th></tr>'
      return {
        hidden: pass('<tr style="display:none"><td class="h">h</td></tr>'.repeat(400) + visible, 80, 300),
        hiddenHead: pass(visible, 40, 300, 'display:none'),
      }`)
    if (r) {
      test('S-N08: display:none thead rows are not repeated', () =>
        ok(r.hidden.hidden === 0 && r.hidden.pushes >= 20 && r.hidden.th === r.hidden.pushes, JSON.stringify(r.hidden)))
      test('S-N08: a display:none thead is not repeated', () => ok(r.hiddenHead.pushes >= 10 && r.hiddenHead.th === 0, JSON.stringify(r.hiddenHead)))
    }
  }

  {
    const r = await run('O-14', `
      const rows = Array.from({ length: 70 }, (_, i) => '<tr><td>R' + (i + 1) + '</td></tr>').join('')
      const table = css => ${JSON.stringify(FACE)} + '<style>table{border-collapse:collapse;width:300px;font:16px/20px T}td,th{padding:2px 4px}' + css +
        '</style><table><thead><tr><th>Head</th></tr></thead><tbody>' + rows + '</tbody></table>'
      const capture = async css => (await D.fromHTML(table(css), { size: 'A4' })).commands
      // per page, the colors its collapsed border lines are drawn in
      const sides = [...new Set((await capture('thead{border-top:4px solid rgb(0,200,0);border-bottom:4px solid rgb(200,0,0);border-left:4px solid rgb(0,0,200)}'))
        .filter(c => c.type === 'line').map(c => c.page + ':' + c.color.join('.')))].sort()
      const important = (await capture('thead tr{background:rgb(51,51,51)}th{color:#fff}tbody tr{background:rgb(250,250,250)!important}')).filter(c => c.page === 2)
      const head = important.find(c => c.type === 'text' && c.text.trim() === 'Head')
      return { sides, fill: important.filter(c => c.type === 'rect' && c.fill && c.y <= head.y && head.y <= c.y + c.h).map(c => c.fill.join('.')).join() }`)
    if (r) {
      test('O-14: a repeated header keeps the collapsed thead\'s own borders', () =>
        ok(r.sides.join() === '1:0.0.200,1:0.200.0,1:200.0.0,2:0.0.200,2:0.200.0,2:200.0.0', r.sides.join()))
      test('O-14: a repeated header keeps its look under an !important tbody rule', () => ok(r.fill === '51.51.51', r.fill))
    }
  }

  // Pages past the last

  {
    const r = await run('S-N03', `
      const W = await import('./internals.js')
      const walk = async html => {
        const box = W.layTemplate(W.parseTemplate(html), document, 595.28, 841.89)
        // scrollHeight rounds the page-tall box up to a whole px
        const pages = Math.max(1, Math.ceil((box.scrollHeight - 0.5) / (841.89 * 96 / 72)))
        const { commands } = await W.walkRoot(box, 595.28, 841.89, {}, { fixedElements: [] }, pages)
        box.remove()
        return { pages, commands: commands.length, lastPage: commands.reduce((m, c) => Math.max(m, c.page), 0) }
      }
      // 33,000,000px tall, which Chromium still lays out, inside a 10px overflow:hidden box
      const clipped = inner => '<div style="position:relative;height:10px;overflow:hidden">' + inner + '</div>'
      const tall = 'display:block;position:absolute;top:0;width:10px;height:33000000px'
      return {
        box: await walk(clipped('<i style="' + tall + ';background:red"></i>')),
        svg: await walk(clipped('<svg style="' + tall + '" viewBox="0 0 10 10" preserveAspectRatio="none">' + '<rect width="1" height="1"/>'.repeat(40) + '</svg>')),
      }`)
    if (r) {
      const bounded = c => c.pages === 1 && c.lastPage === 1 && c.commands < 100
      test('S-N03: a box clipped far past the last page makes no command past it', () => ok(bounded(r.box), JSON.stringify(r.box)))
      test('S-N03: a clipped SVG\'s shapes are not repeated for pages past the last', () => ok(bounded(r.svg), JSON.stringify(r.svg)))
    }
  }

  // Transforms

  if (POPPLER) {
    // A 3D transform has no 2D form here, so the element prints where it would untransformed, as the warning says: its
    // text a line poppler reads and its box in place, not at Chrome's projection of each glyph and box
    const html = t => `<!doctype html><html><head><meta charset="utf-8">${FACE}<style>body{margin:0;font:16px/24px T}</style></head><body>` +
      `<div style="margin:40px;width:300px;background:#c00;transform:${t}">Tilted text</div></body></html>`
    const r = await run('3D transform', `return [
      toB64(await D.renderHTMLtoPDF(${JSON.stringify(html('none'))}, { size: 'A4' }, { security: null })),
      toB64(await D.renderHTMLtoPDF(${JSON.stringify(html('perspective(400px) rotateY(30deg)'))}, { size: 'A4' }, { security: null })),
    ]`)
    if (r) {
      const [flat, deep] = r.map(b64 => {
        const pdf = Buffer.from(b64, 'base64'), { width, height, at } = raster(pdf, ['-r', '72', '-f', '1', '-l', '1']), box = [width, height, -1, -1]
        const words = [...poppler('pdftotext', ['-bbox', pdf, '-']).toString().matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]*)</g)]
          .map(m => `${m[5]} ${m.slice(1, 5).map(v => (+v).toFixed(1)).join(' ')}`)
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
          const [cr, cg, cb] = at(x, y)
          if (cr > 150 && cg < 80 && cb < 80) [box[0], box[1], box[2], box[3]] = [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x), Math.max(box[3], y)]
        }
        return { words, box }
      })
      test('A 3D-transformed element prints its text where it would untransformed', () =>
        ok(flat.words.length === 2 && JSON.stringify(deep.words) === JSON.stringify(flat.words), `untransformed ${flat.words}; 3D ${deep.words}`))
      test('A 3D-transformed element prints its box where it would untransformed', () =>
        ok(flat.box[2] > 0 && JSON.stringify(deep.box) === JSON.stringify(flat.box), `untransformed ${flat.box}; 3D ${deep.box}`))
    }
  }

  {
    const r = await run('B-08', `
      // a 100x20px box: its rect (pt) and the CSS matrix it is drawn through
      const cap = async css => {
        const cmds = (await D.fromHTML('<div style="width:100px;height:20px;background:#f00;' + css + '"></div>', { size: 'A4' })).commands
        const rect = cmds.find(c => c.type === 'rect'), cm = cmds.find(c => c.type === 'transform-push')
        return JSON.stringify([rect && [+rect.w.toFixed(2), +rect.h.toFixed(2)], cm?.css?.map(v => +v.toFixed(4))])
      }
      return {
        rotate: await cap('rotate:45deg'), scale: await cap('scale:0.5'), translate: await cap('translate:50% 10px'),
        combined: await cap('translate:10px;rotate:90deg;transform:scale(2)'),
        layers: (await D.fromHTML('<div style="rotate:x 30deg;background:#00f;height:40px"><div style="position:relative;z-index:-1;background:#f00;height:20px"></div></div>', { size: 'A4' }))
          .commands.filter(c => c.type === 'rect').map(c => c.fill.join('.')).join(' '),
      }`)
    if (r) {
      test('B-08: rotate is drawn through a matrix, not as its bounding box', () => eq(r.rotate, '[[75,15],[0.7071,0.7071,-0.7071,0.7071,0,0]]'))
      test('B-08: scale is drawn through a matrix', () => eq(r.scale, '[[75,15],[0.5,0,0,0.5,0,0]]'))
      test('B-08: translate resolves percentages against the box', () => eq(r.translate, '[[75,15],[1,0,0,1,37.5,7.5]]'))
      test('B-08: translate, rotate, scale and transform compose in CSS order', () => eq(r.combined, '[[75,15],[0,2,-2,0,7.5,0]]'))
      test('B-08: an individual transform property makes a stacking context', () => eq(r.layers, '0.0.255 255.0.0'))
    }
  }

  {
    const r = await run('B-26', `
      const cap = async css => {
        const cmds = (await D.fromHTML('<style>.r{' + css + '}</style><div class="r" style="width:100px;height:20px;background:#f00"></div>', { size: 'A4' })).commands
        const rect = cmds.find(c => c.type === 'rect'), cm = cmds.filter(c => c.type === 'transform-push')
        return JSON.stringify([rect && [+rect.w.toFixed(2), +rect.h.toFixed(2)], cm.map(c => c.css.map(v => +v.toFixed(4)))])
      }
      const live = document.createElement('div')
      live.innerHTML = '<div style="width: 100px; height: 20px; transform: rotate(10deg) !important;"></div>'
      document.body.appendChild(live)
      await D.fromDOM(live, { size: 'A4' })
      return { transform: await cap('transform:rotate(45deg)!important'), rotate: await cap('rotate:45deg!important'), live: live.firstChild.getAttribute('style') }`)
    if (r) {
      const once = '[[75,15],[[0.7071,0.7071,-0.7071,0.7071,0,0]]]'
      test('B-26: an !important transform is measured untransformed and applied once', () => eq(r.transform, once))
      test('B-26: an !important rotate is measured unrotated and applied once', () => eq(r.rotate, once))
      test('B-26: a live element keeps its inline !important transform', () => eq(r.live, 'width: 100px; height: 20px; transform: rotate(10deg) !important;'))
    }
  }

  {
    const r = await run('O-10', `
      document.head.appendChild(document.createElement('style')).textContent = '.rot{transform:rotate(10deg);height:20px}.half{scale:.5;height:20px}'
      const live = document.createElement('div')
      live.innerHTML = '<div class="rot"></div><div class="half"></div><div class="rot" style="color: red;"></div>'
      document.body.appendChild(live)
      await D.fromDOM(live, { size: 'A4' })
      return live.innerHTML`)
    if (r) test('O-10: a transformed live element without a style attribute is left without one', () =>
      eq(r, '<div class="rot"></div><div class="half"></div><div class="rot" style="color: red;"></div>'))
  }

  // Tagging

  {
    const r = await run('B-25', `
      const ua = html => D.renderHTMLtoPDF(html, { size: 'A4' }, { security: null, pdfUA: true, metadata: { title: 'T' } }).then(toB64)
      return {
        fixed: await ua('<div style="position:fixed;bottom:0"><a href="https://e.com/footer">Footer</a></div><div style="height:1500px"></div>'),
        hidden: await ua('<p>Shown</p><div aria-hidden="true"><a href="https://e.com/hidden">Hidden</a></div><a aria-hidden="true" href="https://e.com/self">Self</a>'),
      }`)
    if (r) {
      // per link annotation: the structure element its /StructParent leads to, if that element holds it
      const links = b64 => {
        const pdf = readPdf(Buffer.from(b64, 'base64')), d = pdf.getPage(1).doc
        const nums = d.resolve(d.resolve(pdf.catalogEntry('StructTreeRoot')?.get('ParentTree'))?.get('Nums')) ?? []
        const out = []
        for (let n = 1; n <= pdf.numPages; n++) {
          for (const ref of d.resolve(pdf.getPage(n).dict.get('Annots')) ?? []) {
            const parent = d.resolve(ref).get('StructParent')
            const at = parent === undefined ? -1 : nums.findIndex((v, i) => i % 2 === 0 && Number(v) === Number(d.resolve(parent)))
            const elem = at >= 0 ? d.resolve(nums[at + 1]) : null
            const holds = ref.num !== undefined && [d.resolve(elem?.get('K'))].flat().some(k => d.resolve(k)?.get?.('Obj')?.num === ref.num)
            out.push(n + ':' + (holds ? elem.get('S').name : 'untagged'))
          }
        }
        return out.join(' ')
      }
      test('B-25: every copy of a fixed element\'s link sits in a Link element', () => eq(links(r.fixed), '1:Link 2:Link'))
      test('B-25: a link hidden from assistive technology still sits in a Link element', () => eq(links(r.hidden), '1:Link 1:Link'))
    }
  }

  // Fonts

  {
    const r = await run('B-V07', `
      const pv = document.createElement('div'); document.body.appendChild(pv)
      // the same span under the same family name, with that family's rule changed in between
      const width = async adjust => {
        await D.previewHTML('<style>@font-face{font-family:Body;src:url(font.ttf)' + adjust + '}</style><span style="font:20px Body;white-space:nowrap">Measure me</span>', pv, { size: 'A4' })
        const doc = pv.querySelector('iframe').contentDocument
        await doc.fonts.ready
        return Math.round(doc.querySelector('span').getBoundingClientRect().width)
      }
      return [await width(''), await width(';size-adjust:200%'), await width('')]`)
    if (r) test('B-V07: a preview uses the current template\'s @font-face, not one left by an earlier template', () =>
      ok(r[0] === r[2] && r[1] > r[0], JSON.stringify(r)))
  }

  {
    const r = await run('D-03', `
      const font = ${JSON.stringify(FACE)}
      // the test font has an opsz axis, which a 32px line takes in the content, a header and the preview alike
      const line = font + '<span style="font-family:T;font-size:32px;white-space:nowrap">Hamburgefonstiv 0123</span>'
      const widths = (await D.fromHTML(line, { size: 'A4' }, {}, { header: () => line })).commands
        .filter(c => c.type === 'text').map(c => +c.maxWidth.toFixed(2))
      const pv = document.createElement('div'); document.body.appendChild(pv)
      await D.previewHTML(line, pv, { size: 'A4' })
      const doc = pv.querySelector('iframe').contentDocument
      await doc.fonts.ready
      const preview = +(doc.querySelector('[data-tpdf-scope] span').getBoundingClientRect().width * 0.75).toFixed(2)
      const counter = font + '<style>body{counter-reset:n 7}.c{font:16px T}.c::before{content:"N" counter(n)}</style><div class="c"></div>'
      const counters = (await D.fromHTML(counter, { size: 'A4' }, {}, { footer: () => counter })).commands
        .filter(c => c.type === 'text').map(c => c.text.trim())
      return { widths, preview, counters }`)
    if (r) {
      test('D-03: a header is laid out at its optical size, like the content', () =>
        ok(r.widths.length === 2 && r.widths[0] === r.widths[1], JSON.stringify(r.widths)))
      test('D-03: the preview lays text out at the optical size the export draws', () =>
        ok(Math.abs(r.preview - r.widths[0]) < 0.5, JSON.stringify([r.preview, r.widths[0]])))
      test('D-03: a footer keeps its body-level counter-reset (D-V01)', () => eq(r.counters.join(' '), 'N7 N7'))
    }
  }

  // Content escapes

  {
    const r = await run('H-03', String.raw`
      const font = ${JSON.stringify(FACE)}
      const lines = async css => (await D.fromHTML(font + '<style>' + css + '</style><ul class="a"><li>x</li></ul>', { size: 'A4' })).commands
        .filter(c => c.type === 'text').map(c => c.text + '@' + Math.round(c.y))
      return {
        pseudo: await lines('.a{font:16px/20px T;white-space:pre;list-style:none}.a::before{content:"Line 1\\A Line 2"}'),
        marker: await lines('.a{font:16px/20px T}li::marker{content:"x\\9 "}'),
      }`)
    if (r) {
      // the drawn runs, joined per line: they carry their own spaces
      const byLine = list => Object.values(list.reduce((l, t) => { const [w, y] = t.split('@'); (l[y] ??= []).push(w); return l }, {})).map(ws => ws.join(''))
      test('H-03: a content string with \\A breaks the line instead of printing "a" (B-28)', () => eq(JSON.stringify(byLine(r.pseudo)), JSON.stringify(['Line 1', 'Line 2', 'x'])))
      test('H-03: a ::marker string decodes its escapes', () =>
        ok(r.marker.length === 2 && !r.marker.some(t => t.split('@')[0].includes('9')), JSON.stringify(r.marker)))
    }
  }
}
