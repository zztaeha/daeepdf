// Tables and the page breaks in and around them, as a real layout engine lays them out, most against Chrome's print
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { browserUnavailable, devtools, hasTestFont, runSuitePage } from '../helpers/browser.mjs'
import { FONT, ROOT } from '../helpers/fixtures.mjs'
import { POPPLER, pngRgb, poppler, raster } from '../helpers/tools.mjs'

const PAGE = 841.89 * 96 / 72
const FACE = '<style>@font-face{font-family:T;src:url(font.ttf)}</style>'

// Chrome's own prints of bodies (A4, no margins) with the test font as T, as PDF bytes: each body swapped into one page
async function chromePrints(bodies) {
  const load = `(async () => {
    document.fonts.add(await new FontFace('T', Uint8Array.from(atob('${readFileSync(FONT).toString('base64')}'), c => c.charCodeAt(0))).load())
    return true
  })()`
  const print = ['Page.printToPDF', { paperWidth: 595.28 / 72, paperHeight: 841.89 / 72, marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0, printBackground: true }]
  const out = await devtools('<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0"></body></html>', [
    ['Runtime.evaluate', { expression: load, awaitPromise: true }],
    ...bodies.flatMap(body => [['Runtime.evaluate', { expression: `void (document.body.innerHTML = ${JSON.stringify(body)})` }], print]),
  ], 300000)
  return out.slice(1).filter((_, i) => i % 2).map(pdf => Buffer.from(pdf.data, 'base64'))
}

// a PDF's words in reading order with their page and top-left corner in pt
function words(pdf) {
  const out = []
  let page = 0
  for (const m of poppler('pdftotext', ['-bbox', pdf, '-']).toString().matchAll(/<page |<word xMin="([\d.-]+)" yMin="([\d.-]+)"[^>]*>([^<]*)<\/word>/g)) {
    if (m[0] === '<page ') { page++; continue }
    out.push({ page, x: +m[1], y: +m[2], w: m[3] })
  }
  return out
}

// a PDF's words page by page ("1:[a b] 2:[c]")
const pageWords = pdf => poppler('pdftotext', ['-layout', pdf, '-']).toString()
  .split('\f').slice(0, -1).map((t, i) => `${i + 1}:[${t.split(/\s+/).filter(Boolean).join(' ')}]`).join(' ')

// each rowN with the number on its line
const numbers = pdf => {
  const ws = words(pdf)
  return ws.filter(w => /^row\d+$/.test(w.w))
    .map(w => `${w.w}=${ws.find(n => n.page === w.page && Math.abs(n.y - w.y) < 3 && /^\d+\.$/.test(n.w))?.w ?? '-'}`).join(' ')
}

// each word (its nth time) by its page and its top below the first word on page 1, in pt
const placed = pdf => {
  const ws = words(pdf), seen = {}
  return Object.fromEntries(ws.map(w => [`${w.w}#${seen[w.w] = (seen[w.w] ?? 0) + 1}`, { page: w.page, y: w.y - ws[0].y }]))
}

// page p's pixel at (x, y) at 96 dpi as [r, g, b], each page rendered once
const rasters = new WeakMap()
function pixel(pdf, p, x, y) {
  if (!rasters.has(pdf)) rasters.set(pdf, new Map())
  const pages = rasters.get(pdf)
  if (!pages.has(p)) pages.set(p, raster(pdf, ['-r', '96', '-f', `${p}`, '-l', `${p}`]))
  return pages.get(p).at(x, y)
}

const colorOf = (c, palette, by) => Object.keys(palette).find(k => palette[k].every((v, j) => Math.abs(v - c[j]) < by))

// The colors met scanning page p from (x, y) by (dx, dy) for n px at 96 dpi, a letter per run: W(hite) R(ed) B(lue)
// G(reen) P(urple), or `palette`'s; antialiased pixels between runs are left out
const PALETTE = { W: [255, 255, 255], R: [255, 0, 0], B: [0, 0, 255], G: [0, 128, 0], P: [128, 0, 128] }
function scan(pdf, p, [x, y], [dx, dy], n, palette = PALETTE) {
  let out = ''
  for (let i = 0; i < n; i++) {
    const k = colorOf(pixel(pdf, p, x + i * dx, y + i * dy), palette, 40)
    if (k && !out.endsWith(k)) out += k
  }
  return out
}

// The runs of `palette` colors met scanning page p down from (x, y) for n px at 96 dpi, as [letter, first px, length];
// any other color ends a run
function bands(pdf, p, [x, y], n, palette) {
  const out = []
  let prev = null
  for (let i = 0; i < n; i++) {
    const k = colorOf(pixel(pdf, p, x, y + i), palette, 60) ?? null
    if (k && k === prev) out.at(-1)[2]++
    else if (k) out.push([k, i, 1])
    prev = k
  }
  return out
}

// In a page: the fills down x on a page, by quarter pt, under clips of rects (a path is a run of rect subpaths), as
// runs of [color, from, to], red and blue named
const FILLS = `const fills = (commands, page, x) => {
  const out = new Array(842 * 4).fill(''), clips = []
  const rectsOf = path => path.reduce((all, s) => { if (s.op === 'm') all.push([]); all.at(-1)?.push(s.args); return all }, [])
    .map(pts => [Math.min(...pts.map(p => p[0])), Math.min(...pts.map(p => p[1])), Math.max(...pts.map(p => p[0])), Math.max(...pts.map(p => p[1]))])
  const shown = y => clips.every(cl => cl.some(([x0, y0, x1, y1]) => x >= x0 && x < x1 && y >= y0 && y < y1))
  for (const c of commands.filter(c => c.page === page)) {
    if (c.type === 'clip-push') clips.push(c.path ? rectsOf(c.path) : [[c.x, c.y, c.x + c.w, c.y + c.h]])
    else if (c.type === 'clip-pop') clips.pop()
    else if (c.type === 'rect' && c.fill && x >= c.x && x < c.x + c.w) {
      const name = { '255,0,0': 'red', '0,0,255': 'blue' }[c.fill.join()] ?? c.fill.join()
      for (let i = Math.max(0, Math.ceil(c.y * 4)); i < Math.min(out.length, (c.y + c.h) * 4); i++) if (shown(i / 4)) out[i] = name
    }
  }
  const runs = []
  out.forEach((v, i) => { if (v && runs.at(-1)?.[0] === v && runs.at(-1)[2] === i / 4) runs.at(-1)[2] = (i + 1) / 4; else if (v) runs.push([v, i / 4, (i + 1) / 4]) })
  return runs
}`

export default async function ({ test, eq, ok }) {
  const why = browserUnavailable() ?? (hasTestFont() ? null : 'no test font')
  if (why) { console.log(`  browser/tables: skipped, ${why}`); return }
  // what the public bundle doesn't export, as internals.js
  const internals = (await build({
    stdin: { contents: `export { applyPageBreaks, undoPageBreaks } from './src/capture/breaks.ts'`, resolveDir: ROOT, loader: 'ts' },
    bundle: true, write: false, format: 'esm', target: 'es2022', logLevel: 'error',
  })).outputFiles[0].text
  const run = (item, script) => runSuitePage((name, fn) => test(`${item}: ${name}`, fn), { script, files: { 'internals.js': internals }, timeoutMs: 180000 })
  const prints = (item, bodies) => chromePrints(bodies).catch(e => { test(`${item}: Chrome prints`, () => { throw e }); return null })
  // each case as [daeepdf's export, Chrome's print], with the test font as T and no body margin, as PDF bytes
  const both = async (item, cases) => {
    if (!POPPLER) return null
    const [r, chrome] = await Promise.all([run(item, `
      const out = {}
      for (const [k, v] of Object.entries(${JSON.stringify(cases)})) out[k] = toB64(await D.renderHTMLtoPDF(${JSON.stringify(FACE + '<style>body{margin:0}</style>')} + v, { size: 'A4' }, { security: null }))
      return out`), prints(item, Object.values(cases))])
    return r && chrome && Object.fromEntries(Object.keys(cases).map((k, i) => [k, [Buffer.from(r[k], 'base64'), chrome[i]]]))
  }
  // each case's and guard's words page by page against Chrome's print, all after the same head
  const samePages = async (item, name, head, cases, guards = {}) => {
    const r = await both(item, Object.fromEntries(Object.entries({ ...cases, ...guards }).map(([k, v]) => [k, head + v])))
    for (const [k, [ours, chrome]] of Object.entries(r ?? {})) {
      test(`${item}: ${k in guards ? 'guard: ' : ''}${name}, as in Chrome's print (${k})`, () => eq(pageWords(ours), pageWords(chrome)))
    }
    return r
  }

  {
    // 16 rows of cells A, B and C (or `cols`) about 100px tall, the A4 boundary inside row 11; spans: { A: [10, 3,
    // attrs, inner] } starts a rowspan of 3 in column A at row 10
    const body = (spans, cols = 'ABC') => Array.from({ length: 16 }, (_, i) => `<tr>${[...cols].map(c => {
      const [from, n, attrs = '', inner = ''] = spans[c] ?? []
      if (i === from) return `<td rowspan="${n}"${attrs}>${c}${i}${inner}</td>`
      return i > from && i < from + n ? '' : `<td>${c}${i}</td>`
    }).join('')}</tr>`).join('')
    const rows = body({ A: [10, 3, ' class="x"'] })
    const head = '<thead><tr><th>HA</th><th>HB</th><th>HC</th></tr></thead>'
    const st = 'td{width:150px;height:96px;padding:2px;vertical-align:top}.x{background:rgb(0,200,0)}'
    const sep = `table{border-spacing:0;font:14px T}${st}`
    const cases = {
      plain: `<style>${sep}</style><table>${rows}</table>`,
      thead: `<style>${sep}</style><table>${head}<tbody>${rows}</tbody></table>`,
      collapsed: `<style>table{border-collapse:collapse;font:14px T}${st}td{height:94px}td,th{border:1px solid rgb(0,0,0)}.x{border:4px solid rgb(255,0,0)}</style><table>${head}<tbody>${rows}</tbody></table>`,
      rtl: `<style>${sep}</style><table dir="rtl">${head}<tbody>${rows}</tbody></table>`,
      middle: `<style>${sep}</style><table>${head}<tbody>${body({ B: [10, 3], C: [10, 2] })}</tbody></table>`,
      // content the rows above the break can't hold, or a short row a placeholder can't reach the column in: the cell
      // isn't cut, its rows go to the next page whole
      tall: `<style>${sep}</style><table>${head}<tbody>${body({ A: [10, 3, ' class="x"', '<div style="height:250px"></div>'] })}</tbody></table>`,
      short: `<style>${sep}</style><table>${body({ C: [10, 3] }, 'ABCD').replace('<td>B11</td>', '').replace('<td>D11</td>', '')}</table>`,
      // generated content stays with the cut cell
      pseudo: `<style>${sep}td::after{content:"Z"}</style><table>${rows}</table>`,
    }
    const r = await both('B3-01', cases)
    if (r) {
      // each cell word's x in pt, a header word's for each time on each page
      const xs = pdf => {
        const out = {}
        for (const { w, x, page } of words(pdf)) {
          if (!/^[A-D]\d+$|^H[ABC]$/.test(w)) continue
          let key = w.startsWith('H') ? `${w}@p${page}` : w
          while (key in out) key += "'"
          out[key] = Math.round(x)
        }
        return out
      }
      for (const [k, [ours, chrome]] of Object.entries(r)) {
        test(`B3-01: the rows after a break inside a rowspan keep their columns, as Chrome prints them (${k})`, () => {
          const [a, b] = [xs(ours), xs(chrome)]
          const off = Object.keys({ ...a, ...b }).filter(w => !(Math.abs(a[w] - b[w]) <= 2)).map(w => `${w} ${a[w]} vs ${b[w]}`)
          eq(off.join(', '), '', 'daeepdf x vs Chrome x')
        })
        if (k === 'pseudo') {
          test('B3-01: the cut cell\'s rest shows none of its generated content, as in Chrome\'s print', () => {
            const stray = pdf => words(pdf).filter(w => w.w === 'Z').map(w => `p${w.page}x${Math.round(w.x)}`).join()
            eq(stray(ours), stray(chrome))
          })
        }
        // the spanning cell's green on page 1 in row 10, and on page 2 below the header through rows 11 and 12
        if (!['plain', 'thead', 'collapsed'].includes(k)) continue
        const at = pdf => [[1, 1060], ...(k === 'plain' ? [40, 140] : [60, 160]).map(y => [2, y])].map(([p, y]) => pixel(pdf, p, 60, y).join('.')).join(' ')
        test(`B3-01: the spanning cell continues on the next page, as Chrome prints it (${k})`, () => {
          eq(at(ours), at(chrome))
          eq(at(ours), '0.200.0 0.200.0 0.200.0')
        })
      }
    }
    const live = await run('B3-01', `
      const { applyPageBreaks, undoPageBreaks } = await import('./internals.js')
      const box = document.createElement('div')
      box.style.cssText = 'position:absolute;top:0;left:0;width:794px'
      box.innerHTML = ${JSON.stringify(`<style>table{border-spacing:0;font:14px sans-serif}${st}</style><table>${head}<tbody>${rows}</tbody></table>`)}
      document.body.append(box)
      const before = box.innerHTML
      const at = id => Math.round([...box.querySelectorAll('td,th')].find(c => c.textContent === id).getBoundingClientRect().left)
      const cols = () => ['B11', 'C11', 'B12', 'C12', 'A13'].map(at).join()
      const unbroken = cols()
      applyPageBreaks(box, 841.89 * 96 / 72)
      const broken = cols(), spans = [...box.querySelectorAll('[rowspan]')].map(c => c.rowSpan).join()
      undoPageBreaks(box)
      return { unbroken, broken, spans, undone: box.innerHTML === before }`)
    if (live) {
      test('B3-01: the split cell spans the rows above the break, a placeholder the rest', () => eq(`${live.broken} | ${live.spans}`, `${live.unbroken} | 1,2`))
      test('B3-01: guard: undoPageBreaks gives the split cell back its rowspan, byte for byte', () => ok(live.undone))
    }
  }

  {
    const r = await run('S3-07', `
      // style reads while fromDOM resolves a collapsed table here, in this document's realm
      const real = CSSStyleDeclaration.prototype.getPropertyValue
      let reads = 0
      CSSStyleDeclaration.prototype.getPropertyValue = function (...args) { reads++; return real.apply(this, args) }
      // 10 cols of span 1000 over 10 cells of colspan 1000 and 5 one-cell rows, the cols bordered or not
      const count = async colBorder => {
        const live = document.body.appendChild(document.createElement('div'))
        live.innerHTML = '<table style="border-collapse:collapse">' + '<col span="1000"' + (colBorder ? ' style="border-left:1px solid"' : '') + '>'.repeat(10) +
          '<tr>' + '<td style="border:1px solid;padding:0" colspan="1000"></td>'.repeat(10) + '</tr>' + '<tr><td style="border:1px solid;padding:0"></td></tr>'.repeat(5) + '</table>'
        reads = 0
        await D.fromDOM(live, { size: 'A4' })
        live.remove()
        return reads
      }
      const plain = await count(false), bordered = await count(true)
      CSSStyleDeclaration.prototype.getPropertyValue = real
      return { plain, bordered }`)
    if (r) {
      test('S3-07: a bordered col span stays one stretch of the grid, under twice the style reads of an unbordered one', () =>
        ok(r.bordered < 2 * r.plain, `${r.bordered} style reads with the col border, ${r.plain} without`))
    }
    // a col span's start border at each column of its span where cells meet, and in a short row's empty slots
    const html = '<style>table{border-collapse:collapse;margin:20px}td{width:60px;height:40px;padding:0;border:1px solid rgb(0,0,255)}col{border-left:4px solid rgb(255,0,0)}</style>' +
      '<table><col span="4"><tr><td></td><td></td><td></td><td></td></tr><tr><td colspan="4"></td></tr><tr><td></td></tr><tr><td colspan="2"></td><td colspan="2"></td></tr></table>'
    const lines = await both('S3-07', { html })
    if (lines) {
      // where a scan across the middle of each row meets red, in px at 96 dpi
      const red = pdf => [40, 81, 122, 163].map(y => {
        const xs = Array.from({ length: 320 }, (_, x) => x).filter(x => { const [r, g, b] = pixel(pdf, 1, x, y); return r >= 200 && g < 80 && b < 80 })
        return xs.filter((x, i) => xs[i - 1] !== x - 1)
      })
      // Chrome: all four column starts, the wide cell's start, all four again in the short row, the two cells' starts
      test('S3-07: guard: the col span\'s border still draws at each of its columns where Chrome\'s print draws it', () => {
        const [ours, theirs] = lines.html.map(red)
        ok(theirs.map(row => row.length).join() === '4,1,4,2' &&
          ours.every((row, i) => row.length === theirs[i].length && row.every((x, k) => Math.abs(x - theirs[i][k]) <= 1)),
        `daeepdf ${JSON.stringify(ours)}, Chrome ${JSON.stringify(theirs)}`)
      })
    }
  }

  {
    // one counter-reset of M names on 40 siblings, each showing the last name's counter
    const r = await run('S3-V03', `
      const texts = async m => {
        const names = Array.from({ length: m }, (_, i) => 'c' + i).join(' ')
        const html = ${JSON.stringify(FACE)} + '<style>body{font:12px T}.x{counter-reset:' + names + '}.x::before{content:counter(c' + (m - 1) + ')}</style>' +
          '<div class="x">a</div>'.repeat(40)
        return (await D.fromHTML(html, { size: 'A4' })).commands.filter(c => c.type === 'text').length
      }
      return [await texts(500), await texts(4000)]`)
    if (r) test('S3-V03: guard: each sibling still shows its reset counter', () => eq(r.join(' '), '80 80'))
  }

  {
    // 40 numbered rows of 50px over two pages, the header (and footer) repeated
    const rows = Array.from({ length: 40 }, (_, i) => `<tr><td class="n"></td><td>row${i + 1}</td></tr>`).join('')
    const st = 'table{font:14px T;border-spacing:0}td,th{height:46px;padding:2px}td.n::before{content:counter(n) "."}tbody tr{counter-increment:n}'
    const r = await both('B3-04', {
      thead: `<style>${st}</style><table><thead><tr><th>No</th><th>Item</th></tr></thead><tbody>${rows}</tbody></table>`,
      theadTfoot: `<style>${st}</style><table><thead><tr><th>No</th><th>Item</th></tr></thead><tbody>${rows}</tbody>` +
        '<tfoot><tr><td>Sum</td><td>x</td></tr></tfoot></table>',
    })
    for (const [k, [ours, chrome]] of Object.entries(r ?? {})) {
      test(`B3-04: a repeated header or footer row counts toward no counter, as in Chrome's print (${k})`, () => eq(numbers(ours), numbers(chrome)))
    }
  }

  {
    // forced breaks on boxes Chrome's print takes none on: inline-level ones, a float, display: contents
    await samePages('B3-V03', 'a forced break on a box that isn\'t block-level in flow is ignored', '<style>body{font:14px T}</style>', {
      inlineSpan: '<p>Alpha <span style="break-before:page">Beta</span> Gamma</p>',
      inlineAfter: '<p>Alpha <span style="break-after:page">Beta</span> Gamma</p>',
      inlineBlock: '<p>Alpha <span style="display:inline-block;break-before:page">Beta</span> Gamma</p>',
      inlineTable: '<p>Alpha <span style="display:inline-table;break-after:page">Beta</span> Gamma</p>',
      emptySpanBetween: '<p>First paragraph.</p><span style="page-break-after:always"></span><p>Second paragraph.</p>',
      brBefore: '<p>Line one<br style="page-break-before:always">Line two</p>',
      strongInText: '<p>Some text and <strong style="break-before:page">bold</strong> after.</p><p>Next para</p>',
      floatBefore: '<p>One</p><div style="float:left;break-before:page">Two</div><p>Three</p>',
      floatAfter: '<p>One</p><div style="float:left;break-after:page">Two</div><p>Three</p>',
      contentsAfter: '<p>One</p><div style="display:contents;break-after:page"><p>Two</p></div><p>Three</p>',
    })
  }

  {
    // a collapsed table's header, repeated on page 2, whose borders compete with its row's, the body's and a column's
    const table = (css, cols = '', head = '<thead><tr><th></th></tr></thead>', foot = '') => `<style>table{border-collapse:collapse;width:300px;margin:20px}` +
      `th{height:30px;padding:0}td{height:40px;padding:0}${css}</style><table>${cols}${head}<tbody>` + '<tr><td></td></tr>'.repeat(70) + `</tbody>${foot}</table>`
    const foot = (css, cols) => table(css, cols, '', '<tfoot><tr><td></td></tr></tfoot>')
    const r = await both('D3-05', {
      equalWidth: table('thead{border-top:6px double rgb(255,0,0)}thead tr{border-top:6px solid rgb(255,0,0)}'),
      hidden: table('thead{border-top:hidden}thead tr{border-top:2px solid rgb(0,0,255)}'),
      sides: table('thead{border-left:2px solid rgb(0,0,255)}tbody{border-left:4px solid rgb(0,128,0)}'),
      colTop: table('col{border-top:4px solid rgb(128,0,128)}', '<col>'),
      // a footer repeated at the bottom of page 1
      footEqualWidth: foot('tfoot{border-bottom:6px double rgb(255,0,0)}tfoot tr{border-bottom:6px solid rgb(255,0,0)}'),
      footColBottom: foot('col{border-bottom:4px solid rgb(128,0,128)}', '<col>'),
    })
    // down through the header's top edge and across its start side, on pages 1 and 2; down page 1's bottom through a
    // footer's bottom edge (Chrome cuts the row above, so its footer ends lower: the white around is left out)
    const at = (pdf, k) => (k.startsWith('foot') ? [scan(pdf, 1, [100, 900], [0, 1], 222)]
      : [scan(pdf, 1, [100, 5], [0, 1], 40), scan(pdf, 2, [100, 0], [0, 1], 25), scan(pdf, 1, [5, 35], [1, 0], 40), scan(pdf, 2, [5, 15], [1, 0], 40)])
      .map(run => run.replace(/^W|W$/g, '') || '-').join(' ')
    for (const [k, [ours, chrome]] of Object.entries(r ?? {})) {
      test(`D3-05: a repeated header's or footer's collapsed borders are those Chrome's print repeats (${k})`, () => eq(at(ours, k), at(chrome, k)))
    }
  }

  {
    // author rules a <span> stand-in for a pseudo-element matches: Chrome's pseudo-element takes none of them
    const f = 'body{font:14px T}'
    const rows = Array.from({ length: 40 }, (_, i) => `<tr><td class="n"></td><td>row${i + 1}</td></tr>`).join('')
    const text = pdf => words(pdf).map(w => w.w).join('')
    const r = await both('C3-01', {
      counter: `<style>${f}body{counter-reset:n}div span{counter-increment:n 100}div::after{content:"x"}p::before{content:"n=" counter(n)}</style><div>a</div><p>v</p>`,
      // the table's counter after a header cell's span and pseudo-element, read as B3-04's
      header: `<style>table{font:14px T;border-spacing:0;counter-reset:n}td,th{height:46px;padding:2px}td.n::before{content:counter(n) "."}` +
        `tbody tr{counter-increment:n}th span{counter-increment:n 100}th::after{counter-increment:n 1000;content:""}</style>` +
        `<table><thead><tr><th><span>No</span></th><th>Item</th></tr></thead><tbody>${rows}</tbody></table>`,
      stray: `<style>${f}.x>span::after{content:"Z"}.x::before{content:"A"}</style><div class="x">b</div>`,
      shift: `<style>${f}.x>span::before{content:"WWWW"}.x::before{content:"A"}</style><div class="x">b</div>`,
      image: `<style>${f}.x>span{content:linear-gradient(red,red)}.x::before{content:"A"}</style><div class="x">b</div>`,
    })
    for (const [k, [ours, chrome]] of Object.entries(r ?? {})) {
      test(`C3-01: a pseudo-element's stand-in takes no author rule meant for a span, as Chrome prints it (${k})`, () =>
        k === 'header' ? eq(numbers(ours), numbers(chrome)) : eq(text(ours), text(chrome)))
    }
    // a <span>'s pseudo-element whose rule matches its stand-in too, and one whose !important beats the rule switching
    // it off: fromDOM walks them here, where a span made past the 100th throws, as the stand-ins would nest without end
    const nested = {
      span: `<style>${f}span::before{content:"x"}</style><p><span>a</span> b</p>`,
      important: `<style>${f}#r span::after{content:"y"!important}</style><p id="r">c<span>d</span></p>`,
    }
    const texts = POPPLER && await run('C3-01', `
      // a live element has no template fonts of its own: it draws with the T a capture leaves registered
      const t = (await D.fromHTML(${JSON.stringify(FACE)} + '<p style="font:14px T">x</p>', { size: 'A4' })).commands.find(c => c.type === 'text')
      const fonts = { T: { name: t.font, style: t.style, weight: t.weight } }
      const real = Document.prototype.createElement
      let spans = 0
      Document.prototype.createElement = function (tag, ...rest) {
        if (String(tag).toLowerCase() === 'span' && ++spans > 100) throw new Error('a 101st span: the stand-ins nest without end')
        return real.call(this, tag, ...rest)
      }
      const out = {}
      for (const [k, html] of Object.entries(${JSON.stringify(nested)})) {
        const live = document.body.appendChild(real.call(document, 'div'))
        live.innerHTML = ${JSON.stringify(FACE)} + html
        spans = 0
        try { out[k] = (await D.fromDOM(live, { size: 'A4' }, fonts)).commands.filter(c => c.type === 'text').map(c => c.text).join('') } catch (e) { out[k] = e.message }
        live.remove()
      }
      Document.prototype.createElement = real
      return out`)
    const chrome = texts && await prints('C3-01', Object.values(nested))
    if (chrome) {
      Object.keys(nested).forEach((k, i) => test(`C3-01: a span's pseudo-element is drawn once, its stand-in having none of its own (${k})`, () =>
        eq(texts[k].replace(/\s/g, ''), text(chrome[i]))))
    }
  }

  {
    // a header or footer cell whose rowspan runs past its one or two rows, over 40 body rows: the browser ends it with
    // its section, and so must the clone a break repeats, which sits among the body rows
    const rows = Array.from({ length: 40 }, (_, i) => `<tr><td>a${i}</td><td>b${i}</td></tr>`).join('')
    const table = (head, foot = '') => `<style>table{font:14px T;border-spacing:0}td,th{height:46px;padding:2px;width:100px}</style>` +
      `<table>${head}<tbody>${rows}</tbody>${foot}</table>`
    const r = await both('C3-02', {
      head: table('<thead><tr><th rowspan="2">HA</th><th>HB</th></tr></thead>'),
      headZero: table('<thead><tr><th rowspan="0">HA</th><th>HB</th></tr></thead>'),
      twoRows: table('<thead><tr><th rowspan="3">HA</th><th>HB</th></tr><tr><th>HC</th></tr></thead>'),
      footZero: table('', '<tfoot><tr><td rowspan="0">FA</td><td>FB</td></tr></tfoot>'),
      foot: table('<thead><tr><th>HA</th><th>HB</th></tr></thead>', '<tfoot><tr><td rowspan="3">FA</td><td>FB</td></tr></tfoot>'),
    })
    // each word's x in pt, a header's or footer's for each time it is drawn on each page
    const xs = pdf => {
      const out = {}
      for (const { w, x, page } of words(pdf)) {
        let key = /^[HF]/.test(w) ? `${w}@p${page}` : w
        while (key in out) key += "'"
        out[key] = Math.round(x)
      }
      return out
    }
    for (const [k, [ours, chrome]] of Object.entries(r ?? {})) {
      test(`C3-02: a repeated header or footer cell spans no row past its section's, as Chrome prints it (${k})`, () => {
        const [a, b] = [xs(ours), xs(chrome)]
        const off = Object.keys({ ...a, ...b }).filter(w => !(Math.abs(a[w] - b[w]) <= 2)).map(w => `${w} ${a[w]} vs ${b[w]}`)
        eq(off.join(', '), '', 'daeepdf x vs Chrome x')
      })
    }
  }

  {
    // a collapsed grid of 62 x 32px cells at (20, 20) px, each border 2px red: rowspan 0 spans to the end of its row
    // group, as Chrome lays it out, so no line runs through it and the column beside it keeps all of its own
    const st = '<style>table{border-collapse:collapse;margin:20px}td{width:60px;height:30px;padding:0;border:2px solid rgb(255,0,0)}</style>'
    // down columns A and B, and across the middle of each row
    const lines = (pdf, ys) => [scan(pdf, 1, [50, 0], [0, 1], 200), scan(pdf, 1, [112, 0], [0, 1], 200),
      ...ys.map(y => scan(pdf, 1, [0, y], [1, 0], 250))].map(run => run.replace(/^W|W$/g, '') || '-').join(' ')
    const zero = await both('C3-03', {
      zero: `${st}<table><tbody><tr><td rowspan="0"></td><td></td></tr><tr><td></td></tr><tr><td></td></tr></tbody></table>`,
      // in a header, followed by a body row
      head: `${st}<table><thead><tr><td rowspan="0"></td><td></td></tr><tr><td></td></tr></thead><tbody><tr><td></td><td></td></tr></tbody></table>`,
    })
    for (const [k, [ours, chrome]] of Object.entries(zero ?? {})) {
      test(`C3-03: rowspan 0 spans its row group in the collapsed border grid, as Chrome prints it (${k})`, () => eq(lines(ours, [35, 67, 99]), lines(chrome, [35, 67, 99])))
    }
    // a rowspan running past its row group's last row, which Chrome ends there, into the next group
    const two = '<tr><td></td><td></td></tr>'
    const past = await both('C3-04', {
      across: `${st}<table><tbody>${two}<tr><td rowspan="3"></td><td></td></tr></tbody><tbody>${two}${two}</tbody></table>`,
      head: `${st}<table><thead><tr><td rowspan="2"></td><td></td></tr></thead><tbody>${two}${two}</tbody></table>`,
      foot: `${st}<table><tbody>${two}<tr><td rowspan="2"></td><td></td></tr></tbody><tfoot>${two}</tfoot></table>`,
    })
    for (const [k, [ours, chrome]] of Object.entries(past ?? {})) {
      test(`C3-04: a rowspan ends with its row group in the collapsed border grid, as Chrome prints it (${k})`, () =>
        eq(lines(ours, [35, 67, 99, 131]), lines(chrome, [35, 67, 99, 131])))
    }
  }

  {
    // forced breaks in tables, each case's words page by page against Chrome's print
    const head = '<thead><tr><th>H</th></tr></thead>'
    const tr = (...cells) => `<tr>${cells.map(c => c.startsWith('<td') ? c : `<td>${c}</td>`).join('')}</tr>`
    const after = text => `<td style="break-after:page">${text}</td>`, before = text => `<td style="break-before:page">${text}</td>`
    // a CSS table: rows of cells, each its text or [text, 'before' | 'after']
    const css = (...rows) => `<div style="display:table">${rows.map(r => `<div style="display:table-row">${r.map(c => [c].flat())
      .map(([text, edge]) => `<div style="display:table-cell${edge ? `;break-${edge}:page` : ''}">${text}</div>`).join('')}</div>`).join('')}</div>`
    // a cell's forced break, or one at its content's start or end, falls before or after its row
    const carried = {
      afterCell: `<table>${tr(after('One'), 'Two')}${tr('Three')}</table>`,
      afterSecondCell: `<table>${tr('One', after('Two'))}${tr('Three')}</table>`,
      beforeCell: `<table>${tr('One')}${tr(before('Two'), 'x')}</table>`,
      beforeSecondCell: `<table>${tr('One')}${tr('Two', before('x'))}</table>`,
      afterBlock: `<table>${tr('<td><div style="break-after:page">One</div></td>', 'Two')}${tr('Three')}</table>`,
      afterNested: `<table>${tr('<td><div><p style="break-after:page;margin:0">One</p></div></td>', 'Two')}${tr('Three')}</table>`,
      afterLastBlock: `<table>${tr('<td>Zero<div style="break-after:page">One</div></td>', 'Two')}${tr('Three')}</table>`,
      beforeBlock: `<table>${tr('One')}${tr('<td><div style="break-before:page">Two</div>more</td>', 'x')}</table>`,
      emptyCell: `<table>${tr(after(''), 'One')}${tr('Two')}</table>`,
      // after the cell's own row; at the top, as daeepdf keeps a cut cell's content above the cut, where Chrome
      // centers it
      rowspan: `<table>${tr('<td rowspan="2" style="break-after:page;vertical-align:top">A</td>', 'One')}${tr('Two')}${tr('Three', 'x')}</table>`,
      both: `<table>${tr(after('One'))}${tr(before('Two'))}${tr('Three')}</table>`,
      cssAfter: css([['One', 'after'], 'Two'], ['Three']),
      cssBefore: css(['One'], [['Two', 'before']]),
      // past the row: the next row group's first row, the footer, or what follows the table; a break before the table's
      // first row falls under its caption
      lastRow: `<table>${tr('One')}${tr(after('Two'))}</table><p>After</p>`,
      bodyEnd: `<table><tbody>${tr('One')}${tr(after('Two'))}</tbody><tbody>${tr('Three')}</tbody></table>`,
      beforeFoot: `<table><tbody>${tr('One')}${tr(after('Two'))}</tbody><tfoot>${tr('F')}</tfoot></table><p>After</p>`,
      footFirstInDom: `<table><tfoot>${tr('F')}</tfoot><tbody>${tr('One')}${tr(after('Two'))}</tbody></table><p>After</p>`,
      inDiv: `<div><table>${tr(after('One'))}</table></div><p>After</p>`,
      nestedTable: `<table>${tr(`<td><table>${tr(after('In'))}</table></td>`, 'Two')}${tr('Three')}</table>`,
      cssLastRow: css(['One'], [['Two', 'after']]) + '<p>After</p>',
      caption: `<p>Before</p><table><caption>Cap</caption>${tr(before('One'))}${tr('Two')}</table>`,
      hiddenHead: `<p>P</p><table><thead style="display:none">${tr('H')}</thead><tbody>${tr(before('One'))}</tbody></table>`,
      emptyFirstBody: `<p>P</p><table>${head}<tbody></tbody><tbody>${tr(before('One'))}</tbody></table>`,
      underHeadLater: `<p>P</p><table>${head}<tbody>${tr('One')}${tr(before('Two'))}</tbody></table>`,
    }
    // a row's own break the same way: past its group or its table, and before its table when it is the first row
    const rows = {
      rowLast: `<table>${tr('One')}<tr style="break-after:page"><td>Two</td></tr></table><p>After</p>`,
      rowBodyEnd: `<table><tbody>${tr('One')}<tr style="break-after:page"><td>Two</td></tr></tbody><tbody>${tr('Three')}</tbody></table>`,
      rowFirst: `<table><tr style="break-before:page"><td>One</td></tr>${tr('Two')}</table>`,
    }
    // where Chrome's print takes none: in a header or footer, between the header and the body's first row, in an
    // inline table
    const none = {
      rowUnderHead: `<table>${head}<tbody><tr style="break-before:page"><td>One</td></tr>${tr('Two')}</tbody></table>`,
      headRow: `<table><thead><tr style="break-after:page"><th>H1</th></tr>${tr('H2')}</thead><tbody>${tr('One')}</tbody></table>`,
      footRow: `<table><tbody>${tr('One')}</tbody><tfoot><tr style="break-before:page"><td>F</td></tr></tfoot></table>`,
    }
    const guards = {
      headCell: `<table><thead><tr><th style="break-after:page">H</th></tr></thead><tbody>${tr('One')}${tr('Two')}</tbody></table>`,
      headBlock: `<table><thead><tr><th><div style="break-after:page">H</div></th></tr></thead><tbody>${tr('One')}</tbody></table>`,
      footCell: `<table><tbody>${tr('One')}</tbody><tfoot>${tr(after('F'))}</tfoot></table><p>After</p>`,
      underHead: `<table>${head}<tbody>${tr(before('One'))}${tr('Two')}</tbody></table>`,
      headLaterInDom: `<p>P</p><table><tbody>${tr(before('One'))}</tbody>${head}</table>`,
      inlineTable: `<p>a <span style="display:inline-table"><span style="display:table-row"><span style="display:table-cell;break-after:page">One</span></span>` +
        '<span style="display:table-row"><span style="display:table-cell">Two</span></span></span> b</p>',
      // before the table's first row, where nothing precedes the table on its page
      firstRow: `<table>${tr('One', before('Two'))}${tr('Three')}</table>`,
      // inside a cell's content, the break stays there
      midBlock: `<table>${tr('<td><div style="break-after:page">One</div><div>Two</div></td>', 'x')}${tr('Three')}</table>`,
    }
    const font = '<style>body{font:14px T}</style>'
    const r = await both('C3-05', Object.fromEntries(Object.entries({ ...carried, ...rows, ...none, ...guards }).map(([k, v]) => [k, font + v])))
    for (const [k, [ours, chrome]] of Object.entries(r ?? {})) {
      const name = k in carried ? 'a cell\'s forced break, or its content\'s at its start or end, falls at its row'
        : k in rows ? 'a row\'s forced break falls past its group or table, or before the table, as a block\'s'
        : k in none ? 'no forced break falls in a header or footer, nor under the header' : 'guard: a forced break falls where daeepdf put it'
      test(`C3-05: ${name}, as in Chrome's print (${k})`, () => eq(pageWords(ours), pageWords(chrome)))
    }
  }

  {
    // a collapsed table's header over 60 rows, at 20px from the page top: Chrome's print sets it as far below the top
    // of each later page as below the table's top on page 1, room for the top border it draws whole there
    const rows = Array.from({ length: 60 }, (_, i) => `<tr><td>R${i + 1}</td><td>v</td></tr>`).join('')
    const table = (css, cols = '') => `<style>table{border-collapse:collapse;font:14px/20px T;margin:20px}td,th{border:1px solid rgb(0,0,255);padding:4px}${css}</style>` +
      `<table>${cols}<thead><tr><th>Head</th><th>H2</th></tr></thead><tbody>${rows}</tbody></table>`
    const r = await both('C3-06', {
      head3: table('thead{border-top:3px solid rgb(255,0,0)}'),
      head8: table('thead{border-top:8px solid rgb(255,0,0)}'),
      odd: table('thead{border-top:5px double rgb(255,0,0)}'),
      table: table('table{border-top:6px solid rgb(255,0,0)}'),
      col: table('col{border-top:10px solid rgb(255,0,0)}', '<col><col>'),
      cell: table('th{border-top:6px solid rgb(255,0,0)}'),
      // no top border to make room for, the row's own hidden by the group's
      hidden: table('thead{border-top:hidden}thead tr{border-top:3px solid rgb(255,0,0)}'),
      // nor any collapsed one
      separate: table('table{border-collapse:separate;border-spacing:0}thead{border-top:8px solid rgb(255,0,0)}'),
    })
    // how far the header's text on page 2 sits above where it sits on page 1, in pt
    const rise = pdf => {
      const ws = words(pdf), at = page => ws.find(w => w.page === page && w.w === 'Head')?.y
      return at(1) - at(2)
    }
    for (const [k, pdfs] of Object.entries(r ?? {})) {
      const name = k === 'separate' ? 'guard: a repeated separated header sits where it did, as in Chrome\'s print'
        : 'a repeated collapsed header leaves its top border the room Chrome\'s print leaves it'
      test(`C3-06: ${name} (${k})`, () => {
        const [ours, chrome] = pdfs.map(rise)
        ok(Math.abs(ours - chrome) < 0.3, `page 2's header ${ours.toFixed(2)} pt above page 1's, Chrome ${chrome.toFixed(2)} pt`)
      })
    }
  }

  {
    // a forced break-before on a box with nothing in flow above it on its page: only its ancestors' top padding and
    // borders, or margins, lie between it and the page's top, so Chrome's print takes none there
    const F = '<style>body{font:14px/20px T}p{margin:0}</style>'
    const before = 'break-before:page'
    const r = await samePages('C3-20', 'a forced break with only padding, borders or margins above it on its page takes no page', F, {
      padded: `<div style="padding-top:10px"><h1 style="${before};margin:0">One</h1><p>Two</p></div>`,
      margin: `<div style="${before};margin-top:20px">One</div><p>Two</p>`,
      border: `<div style="border-top:5px solid"><div style="${before}">One</div></div><p>Two</p>`,
      margins: `<div style="margin-top:20px"><div style="${before};margin-top:30px">One</div></div><p>Two</p>`,
      listItem: `<ul style="padding-top:10px;margin:0"><li style="${before}">One</li></ul>`,
      outOfFlow: `<div style="padding-top:10px;position:relative"><div style="position:absolute">A</div><div style="${before}">One</div></div>`,
      float: `<div style="padding-top:10px"><div style="float:left">F</div><div style="${before}">One</div></div>`,
      // through C3-05's carry from a table's first row to the table
      tableCell: `<div style="padding-top:10px"><table><tr><td style="${before}">One</td></tr></table></div>`,
      // on a later page: its wrapper starts the page after a break or the page's end
      both: `<p>Zero</p><div style="${before};padding-top:10px"><div style="${before}">One</div></div>`,
      afterWrapper: `<p style="break-after:page">Zero</p><div style="padding-top:10px"><div style="${before}">One</div></div>`,
      pageEnd: `<div style="height:1123px"></div><div style="padding-top:10px"><div style="${before}">One</div></div>`,
      marginAtEnd: `<div style="height:1113px"></div><div style="${before};margin-top:30px">One</div>`,
      // taken before the wrapper, a float in it moves along
      floatSibling: `<p>Zero</p><div style="padding-top:10px"><div style="float:left">F</div><div style="${before}">One</div></div>`,
    }, {
      text: `<div style="padding-top:10px">lead<div style="${before}">One</div></div>`,
      sibling: `<p>Zero</p><div style="padding-top:10px"><div style="${before}">One</div></div>`,
    })
    if (r) {
      // where taken, it goes before the wrapper it moves to, which keeps its padding over the box on the new page:
      // One's top on page 2 below Zero's on page 1, both 14px text, in pt
      const drop = pdf => { const ws = words(pdf), at = (p, w) => ws.find(x => x.page === p && x.w === w)?.y; return at(2, 'One') - at(1, 'Zero') }
      test('C3-20: a forced break taken under a wrapper\'s top padding moves the wrapper, padding and all, as in Chrome\'s print', () => {
        const [ours, chrome] = r.sibling.map(drop)
        ok(Math.abs(ours - chrome) < 0.75, `One ${ours.toFixed(2)} pt below Zero, Chrome ${chrome.toFixed(2)} pt`)
      })
    }
  }

  {
    // a forced break in the middle of a box's content that the page breaks move whole (a table row, a box avoiding
    // breaks inside, a flex or grid container): Chrome's print splits the box there, not moving it to the next page
    const mid = 'lead<div style="break-after:page">Two</div>tail'
    await samePages('C3-21', 'a forced break inside a box moved whole splits the box there', '<style>body{font:14px T}</style>', {
      rowAfter: `<table><tr><td>One</td></tr><tr><td>${mid}</td><td>x</td></tr><tr><td>Three</td></tr></table>`,
      rowBefore: `<table><tr><td>One</td></tr><tr><td>lead<div style="break-before:page">Two</div></td><td>x</td></tr></table>`,
      nested: `<table><tr><td>One</td></tr><tr><td><table><tr><td>${mid}</td></tr></table></td><td>x</td></tr><tr><td>Three</td></tr></table>`,
      avoidRow: `<table><tr><td>One</td></tr><tr style="break-inside:avoid"><td>${mid}</td><td>x</td></tr><tr><td>Three</td></tr></table>`,
      avoid: `<p>One</p><div style="break-inside:avoid">${mid}</div><p>Three</p>`,
      flex: `<p>One</p><div style="display:flex"><div>${mid}</div><div>x</div></div><p>Three</p>`,
      grid: `<p>One</p><div style="display:grid;grid-template-columns:1fr 1fr"><div>${mid}</div><div>x</div></div><p>Three</p>`,
      column: `<p>One</p><div style="display:flex;flex-direction:column"><div>${mid}</div><div>x</div></div><p>Three</p>`,
      // a break on an item of the box itself
      item: `<p>One</p><div style="display:flex;flex-direction:column"><div>A</div><div style="break-before:page">B</div></div><p>Three</p>`,
      gridItem: `<p>One</p><div style="display:grid"><div>A</div><div style="break-before:page">B</div></div><p>Three</p>`,
      itemInRow: `<table><tr><td>One</td></tr><tr><td><div style="display:grid"><div>A</div><div style="break-before:page">B</div></div></td><td>x</td></tr><tr><td>Three</td></tr></table>`,
      // a row the page's end crosses with a forced break inside: split there too, not moved first
      crossingRow: `<table><tr><td>One</td></tr><tr><td>${mid}</td><td><div style="height:1100px">x</div>y</td></tr><tr><td>Three</td></tr></table>`,
    }, {
      // a row the page's end crosses still moves whole
      crossing: `<div style="height:1110px"></div><table><tr><td>One<br>Two</td><td>x</td></tr></table>`,
    })
  }

  {
    // CSS table cells with no row element of their own: an anonymous row wraps each run of them, and a cell's forced
    // break, or its content's at its start or end, falls before or after that row, as at a real one
    const cell = (text, edge) => `<div style="display:table-cell${edge ? `;break-${edge}:page` : ''}">${text}</div>`
    const row = (...cells) => `<div style="display:table-row">${cells.join('')}</div>`
    const table = (...parts) => `<div style="display:table">${parts.join('')}</div>`
    await samePages('C3-22', 'a cell with no row element breaks at its anonymous row', '<style>body{font:14px T}</style>', {
      before: `<p>One</p>${table(cell('Two', 'before'), cell('x'))}<p>Three</p>`,
      after: `<p>One</p>${table(cell('Two', 'after'), cell('x'))}<p>Three</p>`,
      contentAfter: `<p>One</p>${table(cell('<div style="break-after:page">Two</div>'), cell('x'))}<p>Three</p>`,
      secondCell: `<p>One</p>${table(cell('Two'), cell('x', 'before'))}<p>Three</p>`,
      afterRow: `${table(row(cell('One')), cell('Two', 'before'), cell('x'))}<p>Three</p>`,
      beforeRow: `${table(cell('One', 'after'), cell('x'), row(cell('Two')))}<p>Three</p>`,
      twoRuns: `${table(cell('One'), row(cell('R')), cell('Two', 'before'))}<p>Three</p>`,
      rowGroup: `<p>One</p><div style="display:table"><div style="display:table-row-group">${cell('Two', 'before')}${cell('x')}</div></div><p>Three</p>`,
      // a row through display: contents is the cell's row
      contents: `<p>One</p>${table(row(`<div style="display:contents">${cell('Two', 'before')}</div>`, cell('x')))}<p>Three</p>`,
      // cells straight in a block, which an anonymous table wraps too
      block: `<p>One</p><div>${cell('Two', 'before')}${cell('x')}</div><p>Three</p>`,
      blockAfter: `<p>One</p><div>${cell('Two', 'after')}${cell('x')}</div><p>Three</p>`,
    }, { contentBefore: `<p>One</p>${table(cell('<div style="break-before:page">Two</div>'), cell('x'))}<p>Three</p>` })
  }

  {
    // a body row group's own forced break falls at its first or last row, so none between a displayed header and the
    // first body group, and a break past a later group repeats the header; a header's break-after lands there too
    const head = '<thead><tr><th>H</th></tr></thead>', foot = '<tfoot><tr><td>F</td></tr></tfoot>'
    const body = (rows, edge) => `<tbody${edge ? ` style="break-${edge}:page"` : ''}>${rows.map(r => `<tr><td>${r}</td></tr>`).join('')}</tbody>`
    await samePages('C3-23', 'a body row group\'s own forced break falls at its rows', '<style>body{font:14px T}</style>', {
      underHead: `<table>${head}${body(['One', 'Two'], 'before')}</table>`,
      secondUnderHead: `<table>${head}${body(['One'])}${body(['Two'], 'before')}</table>`,
      afterUnderHead: `<table>${head}${body(['One'], 'after')}${body(['Two'])}</table>`,
      lastGroupAfter: `<table>${body(['One'], 'after')}</table><p>After</p>`,
      headAfter: `<table><thead style="break-after:page"><tr><th>H</th></tr></thead>${body(['One', 'Two'])}</table>`,
    }, {
      first: `<p>P</p><table>${body(['One'], 'before')}</table>`,
      second: `<table>${body(['One'])}${body(['Two'], 'before')}</table>`,
      next: `<table>${body(['One'], 'after')}${body(['Two'])}</table>`,
      beforeFoot: `<table>${body(['One'], 'after')}${foot}</table><p>After</p>`,
      empty: `<table>${body(['One'])}<tbody style="break-before:page"></tbody>${body(['Two'])}</table>`,
      caption: `<p>P</p><table><caption>C</caption>${body(['One'], 'before')}</table>`,
      hiddenHead: `<p>P</p><table><thead style="display:none"><tr><th>H</th></tr></thead>${body(['One'], 'before')}</table>`,
      footBefore: `<table>${body(['One'])}<tfoot style="break-before:page"><tr><td>F</td></tr></tfoot></table>`,
    })
  }

  {
    // a collapsed table's header repeated over 60 rows: Chrome's print lays it out as on page 1, with the half of its
    // bottom border it had there, and the row under it with only its own top border's half, both drawn where they meet
    const rows = Array.from({ length: 60 }, (_, i) => `<tr><td>R${i + 1}</td><td>v</td></tr>`).join('')
    const table = css => `<style>table{border-collapse:collapse;font:14px/20px T;margin:20px}td,th{border:1px solid rgb(0,0,255);padding:4px}${css}</style>` +
      `<table><thead><tr><th>Head</th><th>H2</th></tr></thead><tbody>${rows}</tbody></table>`
    const guards = {
      // a page's end inside a row, not between two (C3-25)
      plain: table('table{margin:12px}'),
      bodyTop: table('tbody td{border-top:6px solid rgb(0,128,0)}'),
      separate: table('table{border-collapse:separate;border-spacing:0}thead tr{border-bottom:8px solid rgb(255,0,0)}'),
    }
    const r = await both('C3-24', {
      rowBottom: table('thead tr{border-bottom:8px solid rgb(255,0,0)}'),
      rowBottom7: table('thead tr{border-bottom:7px solid rgb(255,0,0)}'),
      rowBottom3: table('thead tr{border-bottom:3px solid rgb(255,0,0)}'),
      double: table('thead{border-bottom:6px double rgb(255,0,0)}thead tr{border-bottom:6px solid rgb(0,0,255)}'),
      cellBottom: table('th{border-bottom:8px solid rgb(255,0,0)}'),
      // the header's bottom from its group's border or the first body row's top, which its layout keeps from page 1
      groupBottom: table('thead{border-bottom:8px solid rgb(255,0,0)}'),
      firstRowTop: table('tbody tr:first-child td{border-top:10px solid rgb(0,128,0)}'),
      groupTop: table('tbody{border-top:9px solid rgb(0,0,255)}'),
      tall: table('thead tr{border-bottom:8px solid rgb(255,0,0)}th{height:60px}'),
      ...guards,
    })
    // on page 2, the first row's text below the header's, and the header's rise against page 1, in pt
    const measure = pdf => {
      const ws = words(pdf), at = (p, w) => ws.find(x => x.page === p && x.w === w)?.y
      const row = ws.find(x => x.page === 2 && /^R\d+$/.test(x.w))
      return { gap: row.y - at(2, 'Head'), rise: at(1, 'Head') - at(2, 'Head') }
    }
    for (const [k, pdfs] of Object.entries(r ?? {})) {
      test(`C3-24: ${k in guards ? 'guard: ' : ''}the row under a repeated collapsed header sits as in Chrome's print (${k})`, () => {
        const [ours, chrome] = pdfs.map(measure)
        ok(Math.abs(ours.gap - chrome.gap) < 0.5, `page 2's row ${ours.gap.toFixed(2)} pt below its header, Chrome ${chrome.gap.toFixed(2)} pt`)
        ok(Math.abs(ours.rise - chrome.rise) < 0.5, `page 2's header ${ours.rise.toFixed(2)} pt above page 1's, Chrome ${chrome.rise.toFixed(2)} pt`)
      })
    }
  }

  {
    // a page's end falling exactly between two rows of a table that repeats its header: Chrome's print repeats it on
    // the next page too, as where a row is pushed
    const rows = Array.from({ length: 60 }, (_, i) => `<tr><td>R${i + 1}</td><td>v</td></tr>`).join('')
    const head = '<thead><tr><th>Head</th><th>H2</th></tr></thead>'
    const r = await both('C3-25', {
      collapsed: `<style>table{border-collapse:collapse;font:14px/20px T;margin:20px}td,th{border:1px solid rgb(0,0,255);padding:4px}</style><table>${head}<tbody>${rows}</tbody></table>`,
      // the page's end in the border spacing between two rows
      spacing: `<style>table{border-spacing:0 10px;font:14px/20px T}td,th{height:30px;padding:0 6px}</style><table>${head}<tbody>${rows}</tbody></table>`,
    })
    // from page 2 on, each page's header, if any, and first row, with the row's distance below the header and the
    // header's rise against page 1's, in pt
    const pages = pdf => {
      const ws = words(pdf), out = [], first = ws.find(w => w.page === 1 && w.w === 'Head')
      for (let p = 2; ws.some(w => w.page === p); p++) {
        const h = ws.find(w => w.page === p && w.w === 'Head'), row = ws.find(w => w.page === p && /^R\d+$/.test(w.w))
        out.push({ at: `${h ? 'Head ' : ''}${row.w}`, gap: h ? row.y - h.y : 0, rise: h ? first.y - h.y : 0 })
      }
      return out
    }
    for (const [k, pdfs] of Object.entries(r ?? {})) {
      test(`C3-25: a table's header repeats where a page's end falls between rows, as in Chrome's print (${k})`, () => {
        const [ours, chrome] = pdfs.map(pages)
        eq(ours.map(p => p.at).join(' | '), chrome.map(p => p.at).join(' | '))
        ours.forEach((p, i) => ok(Math.abs(p.gap - chrome[i].gap) < 0.5, `page ${i + 2}'s row ${p.gap.toFixed(2)} pt below its header, Chrome ${chrome[i].gap.toFixed(2)} pt`))
        // a separated table's header sits up to its border spacing lower, which can't be cut away at the page's end
        if (k === 'collapsed') ours.forEach((p, i) => ok(Math.abs(p.rise - chrome[i].rise) < 0.75, `page ${i + 2}'s header ${p.rise.toFixed(2)} pt above page 1's, Chrome ${chrome[i].rise.toFixed(2)} pt`))
      })
    }
  }

  {
    // an author !important content rule for a pseudo-element, more specific than the rule switching it off while its
    // stand-in is laid out, or in a cascade layer: the stand-in still takes the pseudo-element's place, as in Chrome
    const F = 'body{font:14px T}'
    // an ::after's live box, after its stand-in, moves nothing
    const guards = {
      plain: `<style>${F}#r span::before{content:" WW "}</style><p id="r">c<span>d</span>e</p>`,
      after: `<style>${F}#r span::after{content:" WW "!important}</style><p id="r">c<span>d</span>e</p>`,
    }
    const r = await both('C3-26', {
      specific: `<style>${F}#r span::before{content:" WW "!important}</style><p id="r">c<span>d</span>e</p>`,
      layered: `<style>${F}@layer a{span::before{content:" WW "!important}}</style><p>c<span>d</span>e</p>`,
      ...guards,
    })
    const at = pdf => words(pdf).map(w => `${w.w}@${Math.round(w.x)}`).join(' ')
    for (const [k, [ours, chrome]] of Object.entries(r ?? {})) {
      test(`C3-26: ${k in guards ? 'guard: ' : ''}a pseudo-element's stand-in sits in its place, as in Chrome's print (${k})`, () => eq(at(ours), at(chrome)))
    }
  }

  {
    // a box a forced break moves keeps its top margin on the new page, as Chrome's print keeps the margins after a
    // forced break, and loses the margin before it; an unforced break still cuts the margin
    const F = '<style>body{font:14px/20px T}p{margin:0}</style>'
    const B = 'break-before:page'
    const cases = {
      marginMid: `<p>Zero</p><div style="${B};margin-top:30px">One</div>`,
      afterThenMargin: `<p style="break-after:page">Zero</p><div style="margin-top:40px">One</div>`,
      h1: `<p>Zero</p><h1 style="${B};font-size:14px">One</h1>`,
      marginBefore: `<p style="margin-bottom:50px">Zero</p><div style="${B};margin-top:30px">One</div>`,
      marginBeforePastEnd: `<p>Zero</p><div style="height:1077px;margin-bottom:50px"></div><div style="${B};margin-top:30px">One</div>`,
      childMargin: `<p>Zero</p><div style="${B}"><h1 style="margin:25px 0 0;font-size:14px">One</h1></div>`,
      toParent: `<p>Zero</p><div style="margin-top:20px"><div style="${B};margin-top:30px">One</div></div>`,
      withPadding: `<p>Zero</p><div style="margin-top:30px;padding-top:10px"><div style="${B}">One</div></div>`,
      // what precedes it ends on page 1, the box itself already starts page 2, with part of its margin
      nearEnd: `<p>Zero</p><div style="height:1093px"></div><div style="${B};margin-top:30px">One</div>`,
      table: `<p>Zero</p><table style="${B};margin-top:30px"><tr><td>One</td></tr></table>`,
      // in a middle-aligned cell, whose content moves up as the break grows it
      inCell: `<p>Zero</p><table><tr><td>lead<div style="${B};margin-top:30px">One</div>more</td><td style="height:300px">h</td></tr></table>`,
      flexItem: `<div style="display:flex;flex-direction:column"><div>Zero</div><div style="${B};margin-top:30px">One</div></div>`,
      gridItem: `<div style="display:grid"><div>Zero</div><div style="${B};margin-top:30px">One</div></div>`,
    }
    const guards = {
      noMargin: `<p>Zero</p><div style="${B}">One</div>`,
      unforced: `<p>Zero</p><div style="height:1063px"></div><div style="margin-top:30px;break-inside:avoid">One<br>Two<br>Three</div>`,
      atEnd: `<p>Zero</p><div style="height:1103px"></div><div style="${B};margin-top:30px">One</div>`,
      // a flex item below the page's top already stays there, its margin box not pulled up
      flexBelow: `<div style="display:flex;flex-direction:column"><div style="height:1080px">Zero</div><div style="margin-bottom:80px">x</div><div style="${B};margin-top:30px">One</div></div>`,
    }
    const r = await both('C3-40', Object.fromEntries(Object.entries({ ...cases, ...guards }).map(([k, v]) => [k, F + v])))
    // One's page and its top below Zero's on page 1, both 14px text, in pt
    const drop = pdf => { const ws = words(pdf), one = ws.find(w => w.w === 'One'); return { page: one.page, y: one.y - ws.find(w => w.w === 'Zero').y } }
    for (const [k, [ours, chrome]] of Object.entries(r ?? {})) {
      test(`C3-40: ${k in guards ? 'guard: ' : ''}a box after a forced break keeps its top margin, as in Chrome's print (${k})`, () => {
        eq(pageWords(ours), pageWords(chrome))
        const [a, b] = [drop(ours), drop(chrome)]
        ok(a.page === b.page && Math.abs(a.y - b.y) < 0.75, `One on page ${a.page} ${a.y.toFixed(2)} pt below Zero, Chrome page ${b.page} ${b.y.toFixed(2)} pt`)
      })
    }
  }

  {
    // a split row's other cells: Chrome's print aligns its middle and bottom ones in its first part when a forced break
    // splits a row fitting there, tops them in one that doesn't, and keeps a cell spanning more rows where it was
    const F = '<style>body{font:14px/20px T}td{padding:1px 10px}</style>'
    const B = 'break-before:page', A = 'break-after:page', bottom = 'vertical-align:bottom'
    const lines = n => Array.from({ length: n }, (_, i) => `L${i}`).join('<br>')
    const at800 = n => `<div style="height:800px"></div><table><tr><td>lead<div style="${B}">Two</div>${lines(n)}</td><td style="${bottom}">y</td><td>m</td></tr></table>`
    const cases = {
      brief: `<table><tr><td>One</td></tr><tr><td>lead<div style="${B}">Two</div>more<br>more<br>more</td><td>x</td><td style="${bottom}">y</td><td style="vertical-align:top">z</td></tr><tr><td>Three</td></tr></table>`,
      twoBreaks: `<table><tr><td>One</td></tr><tr><td>a<div style="${A}">b</div><div>c</div><div style="${A}">d</div><div>e</div></td><td>x</td><td style="${bottom}">y</td></tr><tr><td>Three</td></tr></table>`,
      tallCell: `<table><tr><td>lead<div style="${B}">Two</div>more</td><td style="height:300px">h</td><td style="${bottom}">y</td></tr></table>`,
      linesAtBottom: `<table><tr><td>lead<div style="${B}">Two</div>more</td><td style="${bottom}">x<br>x2<br>x3</td></tr></table>`,
      lower: `<div style="height:600px"></div><table><tr><td>lead<div style="${B}">Two</div>more</td><td style="${bottom}">y</td><td>m</td></tr></table>`,
      collapsed: `<table style="border-collapse:collapse"><tr><td style="border:2px solid">lead<div style="${B}">Two</div>more</td><td style="border:2px solid;${bottom};padding:5px">y</td></tr></table>`,
      fitsPage: at800(13),
      overPage: at800(14),
      tallRow: `<table><tr><td>${lines(60)}</td><td style="${bottom}">y</td><td>m</td></tr></table>`,
      spanMiddle: `<table><tr><td>lead<div style="${B}">Two</div>more</td><td rowspan="2">y</td></tr><tr><td>next<br>n2<br>n3</td></tr></table>`,
      spanBottom: `<table><tr><td>lead<div style="${B}">Two</div>more</td><td rowspan="3" style="${bottom}">y</td></tr><tr><td>next</td></tr><tr><td>n3<br>n4<br>n5<br>n6</td></tr></table>`,
      spanInto: `<table><tr><td>first</td><td rowspan="2" style="${bottom}">y</td></tr><tr><td>lead<div style="${B}">Two</div>more</td></tr></table>`,
    }
    const guards = {
      baseline: `<table><tr><td>lead<div style="${B}">Two</div>more</td><td style="vertical-align:baseline">x</td><td style="vertical-align:top">z</td></tr></table>`,
      unsplit: `<table><tr><td>a<br>b<br>c</td><td>m</td><td style="${bottom}">y</td></tr></table>`,
    }
    const r = await both('C3-41', Object.fromEntries(Object.entries({ ...cases, ...guards }).map(([k, v]) => [k, F + v])))
    for (const [k, pdfs] of Object.entries(r ?? {})) {
      test(`C3-41: ${k in guards ? 'guard: ' : ''}a split row's cells sit as in Chrome's print (${k})`, () => {
        const [ours, chrome] = pdfs.map(placed)
        const off = Object.entries(chrome).filter(([w, c]) => ours[w]?.page !== c.page || Math.abs(ours[w].y - c.y) >= 0.75)
        ok(!off.length, off.map(([w, c]) => `${w} on page ${ours[w]?.page} at ${ours[w]?.y.toFixed(1)} pt, Chrome page ${c.page} at ${c.y.toFixed(1)} pt`).join('; '))
      })
    }
  }

  {
    // a row a page's end splits, by a forced break in it or by its height: Chrome's print ends the page with the
    // table's footer and starts the next with its header, the row going on below it
    const F = '<style>body{font:14px/20px T}td,th{padding:1px 10px}</style>'
    const B = 'break-before:page', A = 'break-after:page'
    const head = '<thead><tr><th>H</th></tr></thead>', foot = '<tfoot><tr><td>Foot</td></tr></tfoot>'
    const lines = n => Array.from({ length: n }, (_, i) => `L${i}`).join('<br>')
    const collapsed = (extra = '') => `<div style="height:10px"></div><table style="border-collapse:collapse">${head}<tbody><tr><td style="border:1px solid">${lines(70)}</td><td style="border:1px solid">x</td></tr></tbody>${extra}</table>`
    const cases = {
      tallHead: `<table>${head}<tbody><tr><td>One</td></tr><tr><td><div style="height:1200px">tall</div>end</td><td>x</td></tr><tr><td>Three</td></tr></tbody></table>`,
      splitHead: `<table>${head}<tbody><tr><td>One</td></tr><tr><td>lead<div style="${A}">Two</div>tail</td><td>x</td></tr><tr><td>Three</td></tr></tbody></table>`,
      blockHead: `<table>${head}<tbody><tr><td>One</td></tr><tr><td>lead<div style="${B}">Two</div>more</td><td>x</td></tr><tr><td>Three</td></tr></tbody></table>`,
      footRow: `<table><tbody><tr><td>One</td></tr><tr><td>lead<div style="${A}">Two</div>tail</td><td>x</td></tr><tr><td>Three</td></tr></tbody>${foot}</table>`,
      textHead: `<table>${head}<tbody><tr><td>${lines(70)}</td><td>x</td></tr><tr><td>Three</td></tr></tbody></table>`,
      textBoth: `<table>${head}<tbody><tr><td>${lines(70)}</td><td>x</td></tr><tr><td>Three</td></tr></tbody>${foot}</table>`,
      collapsed: collapsed(),
      collapsedFoot: collapsed(foot),
      // too tall to move, it isn't pushed to make room for the footer, which goes in its band
      tallAfterRow: `<table>${head}<tbody><tr><td>a</td><td>b</td></tr><tr><td>${lines(60)}</td><td>x</td></tr></tbody>${foot}</table>`,
    }
    const guards = {
      noHead: `<table><tbody><tr><td>${lines(70)}</td><td>x</td></tr></tbody></table>`,
      unsplit: `<table>${head}<tbody><tr><td>One</td></tr><tr><td>Two</td></tr></tbody>${foot}</table>`,
    }
    // the row goes on under the header, which shows the table's background over it there, not the row's
    const covered = `<table style="width:500px;background:rgb(255,255,136)">${head}<tbody><tr style="background:rgb(136,255,136)"><td>${lines(60)}</td><td>x</td></tr></tbody></table>`
    // under a background image, the band shows it as it lies under the table there, the table's own or an ancestor's
    const striped = 'repeating-linear-gradient(rgb(255,136,136) 0 12px,rgb(136,136,255) 12px 24px)'
    const row = `${head}<tbody><tr style="background:rgb(136,255,136)"><td>${lines(60)}</td><td>x</td></tr></tbody>`
    const images = {
      'the table\'s image': `<table style="width:500px;background:${striped}">${row}</table>`,
      'an ancestor\'s image': `<div style="padding-top:7px;background:${striped}"><table style="width:500px">${row}</table></div>`,
      'an image over a color': `<table style="width:500px;background:${striped},rgb(255,255,136)">${row}</table>`,
      'the page\'s image': `<style>body{background:${striped}}</style><table style="width:500px">${row}</table>`,
    }
    const r = await both('C3-42', Object.fromEntries(Object.entries({ ...cases, ...guards, covered, ...images }).map(([k, v]) => [k, F + v])))
    if (r) {
      for (const k of Object.keys({ ...cases, ...guards })) {
        const [ours, chrome] = r[k]
        // each word within a px and a half of Chrome's (pdftotext rounds the two fonts' boxes apart)
        test(`C3-42: ${k in guards ? 'guard: ' : ''}a split row takes its table's footer and header around the break, as in Chrome's print (${k})`, () => {
          eq(pageWords(ours), pageWords(chrome))
          const [a, b] = [placed(ours), placed(chrome)]
          const off = Object.entries(b).filter(([w, c]) => a[w]?.page !== c.page || Math.abs(a[w].y - c.y) >= 1.5)
          ok(!off.length, off.map(([w, c]) => `${w} on page ${a[w]?.page} at ${a[w]?.y.toFixed(1)} pt, Chrome page ${c.page} at ${c.y.toFixed(1)} pt`).join('; '))
        })
      }
      const palette = { Y: [255, 255, 136], G: [136, 255, 136] }
      test('C3-42: the repeated header covers the split row under it, as in Chrome\'s print', () => {
        const [ours, chrome] = r.covered.map(pdf => scan(pdf, 2, [320, 0], [0, 1], 60, palette))
        eq(ours, chrome)
      })
      // each change of color down page 2's first 60px, as [color, CSS px] at 384 dpi: a renderer's antialiased edge
      // shades a pixel apart at 96
      const down = pdf => {
        const column = raster(pdf, ['-r', '384', '-f', '2', '-l', '2', '-x', '1280', '-W', '1', '-H', '240']), out = []
        for (let y = 0; y < 240; y++) {
          const [r, g, b] = column.at(0, y)
          const c = g > r + 40 && g > b + 40 ? 'G' : r > b + 40 ? 'R' : b > r + 40 ? 'B' : ''
          if (c && c !== out.at(-1)?.[0]) out.push([c, y / 4])
        }
        return out
      }
      for (const k of Object.keys(images)) {
        test(`C3-42: the repeated header shows ${k} under it, as in Chrome's print`, () => {
          const [ours, chrome] = r[k].map(down)
          ok(ours.length === chrome.length && ours.every(([c, at], i) => c === chrome[i][0] && Math.abs(at - chrome[i][1]) <= 0.75),
            `daeepdf ${JSON.stringify(ours)}, Chrome ${JSON.stringify(chrome)}`)
        })
      }
    }
  }

  {
    // a table header's own break-before: Chrome's print breaks before the table, or under a caption on top before the
    // header, and takes none on a header group after the table's first
    const B = 'break-before:page', body = '<tbody><tr><td>One</td></tr></tbody>', head = (style, text = 'H') => `<thead style="${style}"><tr><th>${text}</th></tr></thead>`
    const guards = {
      atStart: `<table>${head(B)}${body}</table>`,
      hidden: `<p>P</p><table>${head(`${B};display:none`)}${body}</table>`,
      inline: `<p>P</p><table style="display:inline-table">${head(B)}${body}</table>`,
      avoidHead: `<div style="height:1095px"></div><table>${head('break-inside:avoid', 'H1<br>H2<br>H3')}${body}</table>`,
      avoidHeadCaption: `<div style="height:1075px"></div><table><caption>C</caption>${head('break-inside:avoid', 'H1<br>H2<br>H3')}${body}</table>`,
    }
    const all = {
      brief: `<p>P</p><table>${head(B)}${body}</table>`,
      afterBody: `<p>P</p><table>${body}${head(B)}</table>`,
      caption: `<p>P</p><table><caption>C</caption>${head(B)}${body}</table>`,
      captionBelow: `<p>P</p><table><caption style="caption-side:bottom">C</caption>${head(B)}${body}</table>`,
      captionFirst: `<table><caption>C</caption>${head(B)}${body}</table>`,
      wrapped: `<p>P</p><div><table>${head(B)}${body}</table></div>`,
      secondHead: `<p>P</p><table>${head('')}${head(B, 'H2')}${body}</table>`,
      cssTable: `<p>P</p><div style="display:table"><div style="display:table-header-group;${B}"><div style="display:table-row"><div style="display:table-cell">H</div></div></div><div style="display:table-row-group"><div style="display:table-row"><div style="display:table-cell">One</div></div></div></div>`,
      ...guards,
    }
    const r = await both('C3-43', Object.fromEntries(Object.entries(all).map(([k, v]) => [k, '<style>body{font:14px T}</style>' + v])))
    for (const [k, [ours, chrome]] of Object.entries(r ?? {})) {
      test(`C3-43: ${k in guards ? 'guard: ' : ''}a table header's break-before breaks as in Chrome's print (${k})`, () => eq(pageWords(ours), pageWords(chrome)))
    }
  }

  {
    // a collapsed table's borders across a break: a repeated header's bottom is its own on page 1, and the rows either
    // side of the break share theirs, in the layout too
    const rows = Array.from({ length: 60 }, (_, i) => `<tr><td>R${i + 1}</td><td>v</td></tr>`).join('')
    // a span across the break, continuing on page 2
    const spanned = rows.replace('<td>R31</td>', '<td rowspan="3">S31</td>').replace(/<td>R3[23]<\/td>/g, '')
    const G = 'solid rgb(0,128,0)', table = (css, head = true, body = rows) => `<style>table{border-collapse:collapse;font:14px/20px T;margin:20px}` +
      `td,th{border:1px solid rgb(0,0,255);padding:4px}${css}</style><table>${head ? '<thead><tr><th>Head</th><th>H2</th></tr></thead>' : ''}<tbody>${body}</tbody></table>`
    const guards = { plain: table('') }
    const r = await both('C3-44', {
      firstRowTop: table(`tbody tr:first-child td{border-top:10px ${G}}`),
      bodyBottom: table(`tbody td{border-bottom:6px ${G}}`),
      bodyTop: table(`tbody td{border-top:6px ${G}}`),
      noHeadBottom: table(`tbody td{border-bottom:6px ${G}}`, false),
      noHeadTop: table(`tbody td{border-top:6px ${G}}`, false),
      rowBottom: table(`tbody tr{border-bottom:6px ${G}}`),
      thick: table(`tbody td{border-bottom:10px ${G};border-top:4px ${G}}`),
      span: table(`tbody td{border-bottom:6px ${G}}`, true, spanned),
      spanNoHeadTop: table(`tbody td{border-top:6px ${G}}`, false, spanned),
      ...guards,
    })
    const palette = { B: [0, 0, 255], G: [0, 128, 0] }
    // down each column across page 1's end and page 2's top
    const edges = pdf => [24, 70].flatMap(x => [bands(pdf, 1, [x, 1083], 40, palette), bands(pdf, 2, [x, 0], 70, palette)])
    const near = (a, b) => a.length === b.length && a.every(([k, at, n], i) => k === b[i][0] && Math.abs(at - b[i][1]) <= 1 && Math.abs(n - b[i][2]) <= 1)
    const show = runs => runs.map(r => r.map(([k, at, n]) => `${k}${n}@${at}`).join(' ')).join(' | ')
    for (const [k, pdfs] of Object.entries(r ?? {})) {
      test(`C3-44: ${k in guards ? 'guard: ' : ''}collapsed borders across a break draw and lie as in Chrome's print (${k})`, () => {
        const [ours, chrome] = pdfs.map(edges)
        ok(ours.every((o, i) => near(o, chrome[i])), `${show(ours)}, Chrome ${show(chrome)}`)
      })
    }
  }

  {
    // an in-flow box before a forced break, empty or not, is content Chrome's print breaks after: an empty one on the
    // page a break moved it to, or the one before at a page's end
    const B = 'break-before:page'
    const guards = {
      hidden: `<div style="display:none"></div><div style="${B}">One</div>`,
      absolute: `<div style="position:absolute"></div><div style="${B}">One</div>`,
      float: `<div></div><div style="float:left;${B}">One</div>`,
      margin: `<div style="margin-top:20px"></div><div style="${B}">One</div>`,
      pageEnd: `<div style="height:1122px"></div><div></div><div style="${B}">One</div>`,
      thinAtEnd: `<div style="height:1121.52px"></div><div style="height:1px;background:#000"></div><div style="${B}">One</div>`,
    }
    const all = {
      brief: `<div></div><div style="${B}">One</div>`,
      twoEmpty: `<div></div><div></div><div style="${B}">One</div>`,
      inParent: `<div><div></div><div style="${B}">One</div></div>`,
      emptyInline: `<span></span><div style="${B}">One</div>`,
      breakAfter: `<div style="break-after:page"></div><div>One</div>`,
      table: `<div></div><table style="${B}"><tr><td>One</td></tr></table>`,
      flexItem: `<div style="display:flex;flex-direction:column"><div></div><div style="${B}">One</div></div>`,
      afterBreak: `<p>P</p><div style="${B}"></div><div style="${B}">One</div>`,
      twoAfterBreak: `<p>P</p><div style="${B}"></div><div></div><div style="${B}">One</div>`,
      ...guards,
    }
    const r = await both('C3-45', Object.fromEntries(Object.entries(all).map(([k, v]) => [k, '<style>body{font:14px T}</style>' + v])))
    for (const [k, [ours, chrome]] of Object.entries(r ?? {})) {
      test(`C3-45: ${k in guards ? 'guard: ' : ''}a forced break after an empty box breaks as in Chrome's print (${k})`, () => eq(pageWords(ours), pageWords(chrome)))
    }
  }

  {
    // the page-break pass reads styles in proportion to the document, not its pages times its length: each walk after a
    // fix covers only the pages around it
    const r = await run('C3-47', `
      const style = window.getComputedStyle, reads = {}
      let count = 0
      window.getComputedStyle = function (...a) { count++; return style.apply(this, a) }
      const kinds = {
        blocks: n => Array.from({ length: n }, (_, i) => '<div><p>Row ' + i + ' <span>text</span></p></div>').join(''),
        table: n => '<table>' + Array.from({ length: n }, (_, i) => '<tr><td>Row ' + i + '</td><td>text</td></tr>').join('') + '</table>',
      }
      for (const [kind, html] of Object.entries(kinds)) for (const n of [250, 1000]) {
        count = 0
        await D.renderHTMLtoPDF('<style>body{margin:0;font:14px sans-serif}</style>' + html(n), { size: 'A4' }, { security: null })
        reads[kind + n] = count
      }
      window.getComputedStyle = style
      return reads`)
    if (r) for (const kind of ['blocks', 'table']) {
      test(`C3-47: style reads grow with the document, not with its pages times its length (${kind})`, () =>
        ok(r[kind + 1000] / r[kind + 250] < 6, `${r[kind + 250]} reads for 250 rows, ${r[kind + 1000]} for 1000: x${(r[kind + 1000] / r[kind + 250]).toFixed(1)}`))
    }
  }

  // Collapsed borders and the backgrounds of a table's parts, against Chrome's paint and print

  {
    // F-15: collapsed tables in a grid, each color's bounding box in CSS px: Chrome's from a screenshot of them,
    // daeepdf's from its border lines, each a band its width across
    const gridCell = (st = '') => `<td style="width:60px;height:40px;padding:0;${st}"></td>`
    const T = (st, body) => `<table style="border-collapse:collapse;${st}">${body}</table>`
    const grid = {
      cells: T('', `<tr>${gridCell('border:8px solid #f00')}${gridCell('border:8px solid #f00')}</tr>`),
      winner: T('', `<tr style="border:12px solid #00f">${gridCell('border:4px solid #f00')}${gridCell()}</tr>`),
      thead: T('', `<thead style="border-bottom:8px solid #f00"><tr>${gridCell()}</tr></thead><tbody><tr>${gridCell()}</tr></tbody>`),
      tableWins: T('border:8px solid #00f', `<tr>${gridCell('border:2px solid #f00')}</tr>`),
      hidden: T('', `<tr>${gridCell('border:6px solid #f00')}${gridCell('border-left:hidden')}</tr>`),
      double: T('', `<tr>${gridCell('border:6px dashed #f00')}${gridCell('border:6px double #00f')}</tr>`),
      spans: T('', `<tr><td rowspan="2" style="border:6px solid #f00;width:60px;padding:0"></td>${gridCell('border:2px solid #00f')}</tr><tr>${gridCell('border:2px solid #00f')}</tr>`),
      rtl: `<table dir="rtl" style="border-collapse:collapse;border-left:10px solid #00f"><tr>${gridCell('border-right:8px solid #f00')}${gridCell('border:2px solid #f00')}</tr></table>`,
      cellOverRow: T('', `<tr style="border-bottom:4px solid #00f">${gridCell()}</tr><tr>${gridCell('border-top:4px solid #f00')}</tr>`),
    }
    const spot = i => [20 + i % 3 * 250, 20 + Math.floor(i / 3) * 200]
    // F-15: a collapsed table across a page break: the border at the cut shows its row's half on each side, and
    // repeated header and footer rows take the table's border and don't collapse into the body rows
    const cutRows = Array.from({ length: 60 }, (_, i) => `<tr><td style="border:2px solid #f00;width:60px">R${i + 1}</td></tr>`).join('')
    const cutStyle = '<style>@font-face{font-family:T;src:url(font.ttf)}table{border-collapse:collapse;font:16px/20px T;margin:20px}td{padding:4px}</style>'
    const cut = {
      cut: `${cutStyle}<table style="border:6px solid #00f">${cutRows}</table>`,
      head: `${cutStyle}<table style="border:6px solid #00f"><thead style="border-bottom:6px solid #0c0"><tr><td>H</td></tr></thead><tbody>${cutRows}</tbody></table>`,
      foot: `${cutStyle}<table style="border:6px solid #00f"><tfoot style="border-top:6px solid #0c0"><tr><td>F</td></tr></tfoot><tbody>${cutRows}</tbody></table>`,
    }
    // F-21: Chrome's print draws no border image on a collapsed table or its cells, and keeps their resolved borders
    const img = 'linear-gradient(rgb(0,150,0),rgb(0,150,0))', imageCell = st => `<td style="width:60px;height:40px;${st}"></td>`
    const borderImages = {
      table: `<table style="border-collapse:collapse;border:10px solid #00f;border-image:${img} 1"><tr>${imageCell('border:4px solid #f00')}${imageCell('border:4px solid #f00')}</tr></table>`,
      cell: `<table style="border-collapse:collapse"><tr>${imageCell(`border:10px solid #f00;border-image:${img} 1`)}${imageCell('border:4px solid #00f')}</tr></table>`,
      separate: `<table style="border-collapse:separate"><tr>${imageCell(`border:10px solid #f00;border-image:${img} 1`)}</tr></table>`,
    }
    // F-16: a table part's background against Chrome's print (pt, at x = 40 unless named): only behind the part's own
    // cells, each whole, so a page break's gap and the spacing between cells show the table's
    const partRows = n => Array.from({ length: n }, (_, i) => `<tr><td style="width:60px">R${i + 1}</td><td style="width:60px">x</td></tr>`).join('')
    const partStyle = '<style>@font-face{font-family:T;src:url(font.ttf)}table{font:16px/20px T;margin:20px;width:200px}td{padding:4px}</style>'
    const partCell = (x = '') => `<td style="width:60px;height:30px;padding:0;${x}"></td>`
    const P = (x, body) => `<table style="${x};background:#00f;margin:20px">${body}</table>`
    const parts = {
      tbody: partStyle + P('border-collapse:collapse', `<tbody style="background:#f00">${partRows(60)}</tbody>`),
      separate: partStyle + P('border-spacing:4px', `<tbody style="background:#f00">${partRows(60)}</tbody>`),
      col: partStyle + P('border-collapse:collapse', `<col style="background:#f00"><col>${partRows(60)}`),
      colgroup: partStyle + P('border-collapse:collapse', `<colgroup style="background:#f00"><col><col></colgroup>${partRows(60)}`),
      row: P('border-spacing:10px', `<tr style="background:#f00">${partCell()}${partCell()}</tr><tr>${partCell()}${partCell()}</tr>`),
      colspan: P('border-spacing:10px', `<col style="background:#f00"><col><tr><td colspan="2" style="height:30px;padding:0"></td></tr><tr>${partCell()}${partCell()}</tr>`),
      rowspan: P('border-spacing:10px', `<tr style="background:#f00"><td rowspan="2" style="width:60px;padding:0"></td>${partCell()}</tr><tr>${partCell()}</tr>`),
      short: P('border-collapse:collapse', `<tr style="background:#f00">${partCell()}</tr><tr>${partCell()}${partCell()}</tr>`),
    }
    // F-18: Chrome's print clips a collapsed table's part backgrounds to its overflow, not its collapsed borders, which
    // stay on the grid when a cell or row is moved by relative positioning (pt, at margin 40px)
    const movedCell = (x = '') => `<td style="width:60px;height:40px;padding:0;${x}"></td>`
    const moved = {
      cell: `<table style="border-collapse:collapse;overflow:hidden;margin:40px"><tr>${movedCell('background:#f00;position:relative;left:100px;border:4px solid #00f')}</tr></table>`,
      row: `<table style="border-collapse:collapse;overflow:hidden;margin:40px"><tr style="background:#f00;position:relative;left:100px">${movedCell()}</tr></table>`,
      rowDown: `<table style="border-collapse:collapse;margin:40px"><tr style="position:relative;top:30px">${movedCell('border:4px solid #00f')}</tr></table>`,
    }
    const [shot, r] = await Promise.all([
      devtools(`<!doctype html><body style="margin:0">${Object.values(grid).map((html, i) => `<div style="position:absolute;left:${spot(i)[0]}px;top:${spot(i)[1]}px">${html}</div>`).join('')}`,
        [['Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width: 800, height: 700, scale: 1 } }]])
        .then(([{ data }]) => pngRgb(Buffer.from(data, 'base64')), e => { test('F-15: Chrome paints the tables', () => { throw e }); return null }),
      run('F-15 to F-21', `${FILLS}
        const commands = async html => (await D.fromHTML(html, { size: 'A4' })).commands
        const out = { grid: {}, cut: {}, shades: {}, images: {}, parts: {}, moved: {} }
        for (const [name, html] of Object.entries(${JSON.stringify(grid)})) {
          const boxes = { red: null, blue: null }
          for (const c of await commands('<div style="margin:0">' + html + '</div>')) {
            if (c.type !== 'line') continue
            const k = c.color.join() === '255,0,0' ? 'red' : c.color.join() === '0,0,255' ? 'blue' : null
            if (!k) continue
            const h = c.width / 2, v = c.x1 === c.x2
            const box = [Math.min(c.x1, c.x2) - (v ? h : 0), Math.min(c.y1, c.y2) - (v ? 0 : h), Math.max(c.x1, c.x2) + (v ? h : 0), Math.max(c.y1, c.y2) + (v ? 0 : h)].map(n => n * 96 / 72)
            const b = boxes[k] ??= box
            b[0] = Math.min(b[0], box[0]); b[1] = Math.min(b[1], box[1]); b[2] = Math.max(b[2], box[2]); b[3] = Math.max(b[3], box[3])
          }
          out.grid[name] = boxes
        }
        // each page's horizontal bands at x = 40pt, top to bottom, as the page cuts them, in paint order
        for (const [name, html] of Object.entries(${JSON.stringify(cut)})) {
          const all = await commands(html)
          out.cut[name] = [1, 2].map(page => all.map((c, i) => ({ c, i })).filter(({ c }) => c.page === page && c.type === 'line' && c.y1 === c.y2 &&
            Math.min(c.x1, c.x2) < 40 && Math.max(c.x1, c.x2) > 40).map(({ c, i }) => ({
              color: c.color.join(), i, from: Math.max(0, c.y1 - c.width / 2), to: Math.min(841.89, c.y1 + c.width / 2),
            })).filter(b => b.to > b.from).sort((a, b) => a.from - b.from))
        }
        // the red of a collapsed 3D border's first two lines across and down
        for (const style of ['groove', 'ridge', 'inset', 'outset']) {
          const lines = (await commands('<table style="border-collapse:collapse"><tr><td style="border:12px ' + style + ' rgb(200,0,0);width:60px;height:40px"></td></tr></table>')).filter(c => c.type === 'line')
          const across = v => lines.filter(c => (c.x1 === c.x2) === v).sort((a, b) => v ? a.x1 - b.x1 : a.y1 - b.y1).slice(0, 2).map(c => c.color[0])
          out.shades[style] = { top: across(false), left: across(true) }
        }
        for (const [name, html] of Object.entries(${JSON.stringify(borderImages)})) {
          const all = await commands(html)
          out.images[name] = { images: all.filter(c => c.type === 'image').length, lines: [...new Set(all.filter(c => c.type === 'line').map(c => c.color.join()))].sort().join(' ') }
        }
        for (const [name, html] of Object.entries(${JSON.stringify(parts)})) {
          const all = await commands(html)
          out.parts[name] = { p1: fills(all, 1, { colspan: 100, short: 80, row: 70 }[name] ?? 40), p2: fills(all, 2, 40) }
        }
        for (const [name, html] of Object.entries(${JSON.stringify(moved)})) {
          const all = await commands(html), lines = all.filter(c => c.type === 'line')
          const half = (c, v) => (c.x1 === c.x2) === v ? c.width / 2 : 0
          out.moved[name] = {
            red: [100, 120, 140].flatMap(x => fills(all, 1, x)).filter(([c]) => c === 'red').length,
            lines: lines.length ? [Math.min(...lines.map(c => Math.min(c.x1, c.x2) - half(c, true))), Math.min(...lines.map(c => Math.min(c.y1, c.y2) - half(c, false))),
              Math.max(...lines.map(c => Math.max(c.x1, c.x2) + half(c, true))), Math.max(...lines.map(c => Math.max(c.y1, c.y2) + half(c, false)))].map(n => Math.round(n)) : null,
          }
        }
        return out`),
    ])
    if (r && shot) Object.keys(grid).forEach((name, i) => {
      // Chrome's boxes from the pixels around the table's spot
      const [left, top] = spot(i), chrome = { red: null, blue: null }
      for (let y = top - 10; y < top + 180; y++) for (let x = left - 10; x < left + 230; x++) {
        const o = (y * shot.w + x) * 3, [cr, cg, cb] = [shot.data[o], shot.data[o + 1], shot.data[o + 2]]
        const k = cr > 200 && cg < 60 && cb < 60 ? 'red' : cb > 200 && cr < 60 && cg < 60 ? 'blue' : null
        if (!k) continue
        const b = chrome[k] ??= [x - left, y - top, x - left + 1, y - top + 1]
        b[0] = Math.min(b[0], x - left); b[1] = Math.min(b[1], y - top); b[2] = Math.max(b[2], x - left + 1); b[3] = Math.max(b[3], y - top + 1)
      }
      const ours = r.grid[name]
      test(`F-15: collapsed borders (${name}) are resolved and centered on the grid as Chrome paints them`, () => {
        for (const k of ['red', 'blue']) {
          ok((chrome[k] === null) === (ours[k] === null), `${k}: ours ${JSON.stringify(ours[k])}, Chrome ${JSON.stringify(chrome[k])}`)
          if (chrome[k]) ok(chrome[k].every((v, i) => Math.abs(v - ours[k][i]) <= 1.5), `${k}: ours ${JSON.stringify(ours[k].map(Math.round))}, Chrome ${JSON.stringify(chrome[k])}`)
        }
      })
    })
    if (r) {
      const red = '255,0,0', blue = '0,0,255', green = '0,204,0', c = r.cut
      const near = (a, b) => Math.abs(a - b) <= 0.6
      test('F-15: at a page break, the border above the cut shows its upper half, Chrome\'s [828, 828.75]', () => {
        const last = c.cut[0].at(-1)
        ok(last.color === red && near(last.from, 828) && near(last.to, 828.75), JSON.stringify(c.cut[0].slice(-2)))
      })
      test('F-15: and the pushed row\'s top border starts the next page with its lower half, Chrome\'s [0, 0.75]', () => {
        const first = c.cut[1][0]
        ok(first.color === red && first.from === 0 && near(first.to, 0.75), JSON.stringify(c.cut[1].slice(0, 2)))
      })
      test('F-15: a repeated header takes the table\'s border, whole at the page top, Chrome\'s [0, 4.5]', () => {
        const first = c.head[1][0]
        ok(first.color === blue && first.from === 0 && near(first.to, 4.5), JSON.stringify(c.head[1].slice(0, 3)))
      })
      test('F-15: the row below a repeated header draws its own top border over the header\'s, as Chrome', () => {
        const g = c.head[1].find(b => b.color === green), under = c.head[1].find(b => b.color === red && b.from >= g.from && b.to <= g.to)
        ok(under && under.i > g.i, JSON.stringify(c.head[1].slice(0, 4)))
      })
      test('F-15: a repeated footer takes the table\'s border below it, Chrome\'s [829.5, 834]', () => {
        const g = c.foot[0].findLast(b => b.color === green), b = c.foot[0].at(-1)
        ok(g && b.color === blue && b.from > g.to && near(b.from, 829.5) && near(b.to, 834), JSON.stringify(c.foot[0].slice(-3)))
      })
      // Chrome's print shades a collapsed 3D border in two halves, the same way round on every line: for rgb(200,0,0),
      // groove and outset 116 then 255 down or across, ridge and inset 255 then 116
      for (const [style, first] of [['groove', 116], ['ridge', 255], ['inset', 255], ['outset', 116]]) {
        test(`F-15: a collapsed ${style} border is two shaded halves, as Chrome`, () => {
          const want = [first, first === 116 ? 255 : 116].join()
          eq(`${r.shades[style].top.join()} ${r.shades[style].left.join()}`, `${want} ${want}`)
        })
      }
      const im = r.images
      test('F-21: a collapsed table draws no border image, and its borders stay', () => ok(im.table.images === 0 && im.table.lines === '0,0,255 255,0,0', JSON.stringify(im.table)))
      test('F-21: nor does a collapsed cell', () => ok(im.cell.images === 0 && im.cell.lines === '0,0,255 255,0,0', JSON.stringify(im.cell)))
      test('F-21: a separated cell still does', () => ok(im.separate.images > 0, JSON.stringify(im.separate)))
      const p = r.parts, close = (a, b) => Math.abs(a - b) <= 0.75
      const show = runs => JSON.stringify(runs.map(([k, a, b]) => k + ' ' + a + '-' + b))
      for (const name of ['tbody', 'col', 'colgroup']) {
        test(`F-16: a ${name}'s background ends at the page's last row, Chrome's 834, the table's fills the gap`, () => {
          const [last, gap] = p[name].p1.slice(-2)
          ok(last[0] === 'red' && close(last[2], 834) && gap[0] === 'blue' && gap[2] > 841, show(p[name].p1.slice(-3)))
        })
      }
      test('F-16: in the separated model too, Chrome\'s 831, and the spacing between rows shows the table\'s, Chrome\'s [21, 24]', () => {
        const [last, gap] = p.separate.p1.slice(-2), between = p.separate.p2.find(([k, a]) => k === 'blue' && a > 10)
        ok(last[0] === 'red' && close(last[2], 831) && gap[0] === 'blue' && between && close(between[1], 21) && close(between[2], 24), show(p.separate.p1.slice(-2)) + show(p.separate.p2.slice(0, 3)))
      })
      test('F-16: a row\'s background shows behind its cells only, not the spacing between them (x = 70)', () => ok(!p.row.p1.some(([k]) => k === 'red'), show(p.row.p1)))
      test('F-16: a column\'s background covers the whole of a cell spanning out of it, as Chrome', () =>
        ok(p.colspan.p1.some(([k, a, b]) => k === 'red' && close(a, 22.5) && close(b, 45)), show(p.colspan.p1)))
      test('F-16: a row\'s background covers the whole of a cell spanning down out of it, as Chrome', () =>
        ok(p.rowspan.p1.some(([k, a, b]) => k === 'red' && close(a, 22.5) && close(b, 75)), show(p.rowspan.p1)))
      test('F-16: a row with fewer cells than the table shows the table\'s past them', () => ok(!p.short.p1.some(([k]) => k === 'red'), show(p.short.p1)))
      const m = r.moved
      test('F-18: a collapsed table\'s overflow clips a cell\'s background moved out of it', () => ok(m.cell.red === 0, JSON.stringify(m.cell)))
      test('F-18: and a row\'s', () => ok(m.row.red === 0, JSON.stringify(m.row)))
      test('F-18: a moved cell\'s collapsed borders stay on the grid, Chrome\'s [30, 30, 81, 66]', () => eq(m.cell.lines?.join(), '30,30,81,66'))
      test('F-18: so do a moved row\'s', () => eq(m.rowDown.lines?.join(), '30,30,81,66'))
    }
  }

  {
    // P-13: a table's background and border go around its grid, not its captions, as Chrome's print paints them
    const table = (collapse, side) => `<table style="margin:20px;border:4px solid blue;background:yellow;border-spacing:6px;` +
      `border-collapse:${collapse}"><caption style="caption-side:${side};margin:10px 0;height:40px"></caption><tr><td style="height:30px"></td></tr></table>`
    const r = await both('P-13', { captions: '<style>body{font:16px/24px T}</style>' + table('separate', 'top') + table('separate', 'bottom') + table('collapse', 'top') })
    if (r) {
      const [ours, chrome] = r.captions, at = Array.from({ length: 210 }, (_, i) => i * 2)
      // a sample on an edge can land either side of it
      const off = at.filter(y => pixel(ours, 1, 40, y).some((v, k) => Math.abs(v - pixel(chrome, 1, 40, y)[k]) > 60))
      test('P-13: a table paints its box around its grid, not its captions, as Chrome\'s print does', () =>
        ok(off.length <= 3, `${off.length} samples differ: ${off.slice(0, 12).map(y => '40,' + y).join(' ')}`))
    }
  }

  // Repeated headers and footers and the page's bottom gap, against what Chrome's print draws for the same template

  {
    const r = await run('C-04', `
      // per page, how many text commands of the template match re, as a string of digits
      const perPage = async (html, re) => {
        const { commands, pageCount } = await D.fromHTML(${JSON.stringify(FACE)} + html, { size: 'A4' })
        return Array.from({ length: pageCount }, (_, p) => commands.filter(c => c.page === p + 1 && c.type === 'text' && re.test(c.text)).length).join('')
      }
      const body = Array.from({ length: 30 }, (_, i) => '<tr><td style="height:100px">R' + (i + 1) + '</td></tr>').join('')
      const table = h => '<table style="font:16px T;border-spacing:0"><thead><tr><th style="height:' + h + 'px;padding:0">Head</th></tr></thead><tbody>' + body + '</tbody></table>'
      return { quarter: await perPage(table(${PAGE / 4}), /Head/), over: await perPage(table(${PAGE / 4 + 0.5}), /Head/) }`)
    if (r) {
      // Chrome's print: a 280.625px thead starts all 4 pages, a 281.125px one only page 1 of 3
      test('C-04: a thead of a quarter page is repeated', () => eq(r.quarter, '1111'))
      test('C-04: a thead taller than a quarter of the page is not repeated', () => eq(r.over, '100'))
    }
  }

  {
    const r = await run('C-05', `
      // page 1's paint order, each command as its color or the text it draws
      const order = async (css, rows) => (await D.fromHTML(${JSON.stringify(FACE)} + '<style>table{border-collapse:collapse;width:300px;font:16px/20px T}td,th{padding:2px 4px}' +
        css + '</style><table>' + rows + '</table>', { size: 'A4' })).commands
        .filter(c => c.page === 1).map(c => c.type === 'text' ? c.text.trim() : (c.fill ?? c.color ?? c.stroke ?? []).join('.'))
      return {
        head: await order('thead{border-top:4px solid rgb(0,200,0);border-bottom:4px solid rgb(200,0,0)}thead tr{background:rgb(51,51,51)}',
          '<thead><tr><th>Head</th></tr></thead>'),
        row: await order('tr{border-bottom:6px solid rgb(200,0,0)}td{background:rgb(255,255,255)}', '<tr><td>A</td></tr><tr><td>B</td></tr>'),
        table: await order('table{border:8px solid rgb(0,0,200)}td{background:rgb(128,128,128)}', '<tr><td>A</td></tr>'),
        sticky: await order('thead{border-bottom:24px solid rgb(200,0,0)}th{position:sticky;top:0;z-index:2;background:rgb(128,128,128)}',
          '<thead><tr><th>Head</th></tr></thead><tr><td>A</td></tr>'),
        clipped: (await D.fromHTML(${JSON.stringify(FACE)} + '<style>table{border-collapse:collapse;width:300px}tr{clip-path:inset(0 0 0 50%)}' +
          'td{background:rgb(200,0,0)}</style><table><tr><td>A</td></tr></table>', { size: 'A4' })).commands
          .filter(c => c.page === 1).map(c => c.type.startsWith('clip') ? c.type : (c.fill ?? []).join('.')),
      }`)
    if (r) {
      // Chrome's print shows each of these borders over every table background, and the cells' text over the borders
      const over = (seq, border, bg) => seq.includes(bg) && seq.indexOf(border) > seq.lastIndexOf(bg)
      test('C-05: a collapsed thead\'s borders paint over its row\'s background, under its text', () => ok(over(r.head, '0.200.0', '51.51.51') &&
        over(r.head, '200.0.0', '51.51.51') && r.head.indexOf('Head') > r.head.lastIndexOf('200.0.0'), r.head.join(' ')))
      test('C-05: a collapsed row\'s border paints over its cells\' backgrounds', () => ok(over(r.row, '200.0.0', '255.255.255'), r.row.join(' ')))
      test('C-05: a collapsed table\'s border paints over its cells\' backgrounds', () => ok(over(r.table, '0.0.200', '128.128.128'), r.table.join(' ')))
      test('C-05: so does a thead\'s under a sticky, z-indexed header cell', () => ok(over(r.sticky, '200.0.0', '128.128.128'), r.sticky.join(' ')))
      test('C-05: a cell\'s background stays inside its row\'s clip-path', () => {
        const at = r.clipped.indexOf('200.0.0'), before = r.clipped.slice(0, at)
        ok(at >= 0 && before.filter(t => t === 'clip-push').length > before.filter(t => t === 'clip-pop').length, r.clipped.join(' '))
      })
    }
  }

  {
    const rows = Array.from({ length: 70 }, (_, i) => '<tr><td>R' + (i + 1) + '</td></tr>').join('')
    const table = '<style>table{border-collapse:collapse;width:300px;font:16px/20px T}td{padding:2px 4px}</style><table>' + rows + '</table>'
    const list = '<div class="list" style="width:300px;font:16px/20px T">' +
      Array.from({ length: 70 }, (_, i) => '<div style="break-inside:avoid">R' + (i + 1) + '<br>line</div>').join('') + '</div>'
    const text = '<div style="height:' + (PAGE - 100) + 'px"></div><p style="width:300px;margin:0;font:16px/24px T">' +
      Array.from({ length: 400 }, (_, i) => 'w' + i).join(' ') + ' <span>x</span></p>'
    const r = await run('C-06', `
      const top = c => c.ops ? Math.min(...c.ops.map(o => o.args[1])) : c.y1 ?? c.y
      const red = c => [c.fill, c.stroke, c.color].some(v => v?.join() === '255,0,0')
      // on a page, the red commands drawn within it and the rows drawn there (by their text)
      const paint = async (css, html, page = 1) => {
        const cmds = (await D.fromHTML(${JSON.stringify(FACE)} + '<style>' + css + '</style>' + html, { size: 'A4' })).commands.filter(c => c.page === page)
        return [cmds.filter(c => red(c) && top(c) < 841.88).length, cmds.filter(c => c.type === 'text' && /^R\\d+$/.test(c.text.trim())).length]
      }
      // a collapsed table's borders are lines along its grid: how far down page 1 red reaches, and the last row's
      // baseline there, which a row's descent, padding and half its border end a few pt below
      const reach = async css => {
        const cmds = (await D.fromHTML(${JSON.stringify(FACE)} + '<style>' + css + '</style>' + ${JSON.stringify(table)}, { size: 'A4' })).commands.filter(c => c.page === 1)
        const bottom = Math.max(...cmds.filter(red).map(c => Math.max(c.y1, c.y2) + (c.y1 === c.y2 ? c.width / 2 : 0)))
        return [bottom, Math.max(...cmds.filter(c => c.type === 'text' && /^R\\d+$/.test(c.text.trim())).map(c => c.y))]
      }
      const { applyPageBreaks } = await import('./internals.js')
      // after the break pass, the rows a page boundary cuts and how far below its page top each pushed row starts
      const pass = css => {
        const box = document.createElement('div')
        box.style.cssText = 'position:absolute;top:0;left:0;width:794px'
        box.innerHTML = '<style>' + css + '</style><div style="height:20px"></div><table style="border-collapse:collapse">' + ${JSON.stringify(rows)} + '</table>'
        document.body.appendChild(box)
        applyPageBreaks(box, ${PAGE})
        const at = r => r.top - box.getBoundingClientRect().top
        const real = [...box.querySelectorAll('tr:not([data-tpdf-break])')]
        const out = {
          cut: real.map(tr => tr.getBoundingClientRect()).filter(r => Math.floor((at(r) + 0.5) / ${PAGE}) !== Math.floor((at(r) + r.height - 0.5) / ${PAGE})).length,
          pushed: real.filter(tr => tr.previousElementSibling?.hasAttribute('data-tpdf-break')).map(tr => +(at(tr.getBoundingClientRect()) % ${PAGE}).toFixed(1)),
        }
        box.remove()
        return out
      }
      return {
        td: await paint('tbody td{background:rgb(255,0,0)!important}', ${JSON.stringify(table)}),
        tr: await paint('tr:nth-child(n){background:rgb(255,0,0)}', ${JSON.stringify(table)}),
        border: await reach('td{border:3px solid rgb(255,0,0)!important}'),
        rowBorder: await reach('tr{border-bottom:3px solid rgb(255,0,0)}'),
        div: await paint('.list > div{background:rgb(255,0,0)}', ${JSON.stringify(list)}),
        span: (await Promise.all([1, 2, 3].map(page => paint('p span{background:rgb(255,0,0)}', ${JSON.stringify(text)}, page)))).map(p => p[0]),
        padding: pass('td{padding:10px!important}'),
        height: pass('tr{height:40px}'),
      }`)
    if (r) {
      // Chrome's print leaves each page's bottom gap blank: only rows paint red
      for (const k of ['td', 'tr', 'div']) {
        test(`C-06: a page's bottom gap takes no author style (${k})`, () => ok(r[k][0] === r[k][1], JSON.stringify(r[k])))
      }
      for (const k of ['border', 'rowBorder']) {
        test(`C-06: a page's bottom gap takes no author style (${k})`, () => ok(r[k][0] <= r[k][1] + 10, JSON.stringify(r[k])))
      }
      test('C-06: nor does the gap a pushed line of text leaves', () => eq(r.span.join(), '0,0,1'))
      test('C-06: author padding on cells leaves no row cut', () => eq(r.padding.cut, 0))
      // Chrome's print splits a 40px row whose line, topped, fits above the page's end
      test('C-06: author row heights split rows as Chrome\'s print splits them', () =>
        ok(r.height.cut >= 2 && !r.height.pushed.length, JSON.stringify(r.height)))
    }
  }

  {
    const rows = (n, from = 1, tag = 'R') => Array.from({ length: n }, (_, i) => '<tr><td>' + tag + (from + i) + '</td></tr>').join('')
    const head = '<thead><tr><th>Head</th></tr></thead>', foot = '<tfoot><tr><td>Foot</td></tr></tfoot>'
    const T = 'table{width:300px;font:16px/20px T}'
    const T0 = 'table{width:300px;font:16px/20px T;border-spacing:0}td,th{padding:0;height:20px}'
    const at = (css, above, table) => '<style>' + css + '</style><div style="height:' + (PAGE - above) + 'px"></div>' + table
    const r = await run('C-07', `
      // per page: header and footer counts, the first and last row, as Chrome's print is summed up
      const pages = async html => {
        const { commands, pageCount } = await D.fromHTML(${JSON.stringify(FACE)} + html, { size: 'A4' })
        return Array.from({ length: pageCount }, (_, p) => {
          const words = commands.filter(c => c.page === p + 1 && c.type === 'text').map(c => c.text.trim())
          const rows = words.filter(w => /^[RS]\\d+$/.test(w))
          return 'H' + words.filter(w => w === 'Head').length + ' ' + (rows[0] ?? '-') + '..' + (rows.at(-1) ?? '-') + ' F' + words.filter(w => w === 'Foot').length
        }).join(' | ')
      }
      const { commands } = await D.fromHTML(${JSON.stringify(FACE + '<style>' + T + '</style><table>' + head + foot + '<tbody>' + rows(70) + '</tbody></table>')}, { size: 'A4' })
      const y = text => commands.find(c => c.page === 1 && c.type === 'text' && c.text.trim() === text).y
      const live = document.createElement('div')
      live.innerHTML = ${JSON.stringify('<style>' + T + 'tr:nth-child(odd){background:#eee}tfoot td{background:rgb(0,0,255)}</style><table>' + head + foot + '<tbody>' + rows(70) + '</tbody></table>')}
      document.body.appendChild(live)
      const before = live.innerHTML
      const capture = await D.fromDOM(live, { size: 'A4' })
      // two caps: a tfoot of 201 elements isn't repeated, and every page's clones count against the 10,000 budget, over
      // rows moving whole
      const { applyPageBreaks } = await import('./internals.js')
      const pass = (cells, rowH) => {
        const box = document.createElement('div')
        box.style.cssText = 'position:absolute;top:0;left:0;width:794px'
        box.innerHTML = '<table><thead><tr>' + '<th class="h">C<b>x</b></th>'.repeat(99) + '</tr></thead><tfoot><tr>' + '<td class="f">F<b>x</b></td>'.repeat(cells) +
          '</tr></tfoot><tbody>' + ('<tr style="break-inside:avoid"><td style="height:' + rowH + 'px">row</td></tr>').repeat(120) + '</tbody></table>'
        document.body.appendChild(box)
        applyPageBreaks(box, ${PAGE})
        const n = sel => box.querySelectorAll('tbody ' + sel).length
        const out = { pushes: n('td[colspan]'), feet: n('tr:has(> .f)'), cloned: n('tr:has(> .h)') + n('.h') + n('.h *') + n('tr:has(> .f)') + n('.f') + n('.f *') }
        box.remove()
        return out
      }
      return {
        basic: await pages(${JSON.stringify('<style>' + T + '</style><table>' + head + foot + '<tbody>' + rows(70) + '</tbody></table>')}),
        three: await pages(${JSON.stringify('<style>' + T + '</style><table>' + head + foot + '<tbody>' + rows(110) + '</tbody></table>')}),
        last: await pages(${JSON.stringify(at(T0, 10 + 200, '<table>' + foot + '<tbody>' + rows(10) + '</tbody></table><p>after</p>'))}),
        tall: await pages(${JSON.stringify('<style>' + T + '</style><table><tfoot><tr><td style="height:290px">Foot</td></tr></tfoot><tbody>' + rows(70) + '</tbody></table>')}),
        spacing: await pages(${JSON.stringify('<style>table{width:300px;font:16px/20px T;border-spacing:10px}td,th{padding:0;height:20px}</style><table>' + head + foot + '<tbody>' + rows(60) + '</tbody></table>')}),
        forced: await pages(${JSON.stringify('<style>' + T + '</style><table>' + head + foot + '<tbody>' + rows(5) + '<tr style="break-before:page"><td>R6</td></tr>' + rows(3, 7) + '</tbody></table>')}),
        bodies: await pages(${JSON.stringify('<style>' + T + '</style><table>' + foot + '<tbody>' + rows(44) + '</tbody><tbody>' + rows(20, 1, 'S') + '</tbody></table>')}),
        moved: await pages(${JSON.stringify(at(T0, 50, '<table>' + head + foot + '<tbody>' + rows(40) + '</tbody></table>'))}),
        gap: +(y('Foot') - y('R44')).toFixed(1),
        undone: live.innerHTML === before,
        liveFeet: capture.commands.filter(c => c.type === 'rect' && c.fill?.join() === '0,0,255').map(c => c.page).sort().join(),
        big: pass(100, 300),
        budget: pass(99, 300),
      }`)
    if (r) {
      // each as Chrome's print draws it
      test('C-07: a tfoot ends each page its table breaks from', () => eq(r.basic, 'H1 R1..R44 F1 | H1 R45..R70 F1'))
      test('C-07: on every page of a longer table', () => eq(r.three, 'H1 R1..R44 F1 | H1 R45..R88 F1 | H1 R89..R110 F1'))
      test('C-07: right after the page\'s last row', () => eq(r.gap, 18))
      test('C-07: a last row leaving the footer no room starts the next page', () => eq(r.last, 'H0 R1..R9 F1 | H0 R10..R10 F1'))
      test('C-07: a tfoot taller than a quarter of the page is not repeated', () => eq(r.tall, 'H0 R1..R46 F0 | H0 R47..R70 F1'))
      test('C-07: under a border-spacing wider than the push it needs', () => eq(r.spacing, 'H1 R1..R35 F1 | H1 R36..R60 F1'))
      test('C-07: at a forced break, with the header, in one pass', () => eq(r.forced, 'H1 R1..R5 F1 | H1 R6..R9 F1'))
      test('C-07: where a page ends between two tbodies', () => eq(r.bodies, 'H0 R1..S1 F1 | H0 S2..S20 F1'))
      test('C-07: a table whose header, first row and footer don\'t fit moves whole', () => eq(r.moved, 'H0 -..- F0 | H1 R1..R40 F1'))
      test('C-07: fromDOM leaves the caller\'s table exactly as it was', () => ok(r.undone && r.liveFeet === '1,2', JSON.stringify(r)))
      test('C-07: a tfoot of more than 200 elements is not repeated', () => ok(r.big.pushes >= 30 && r.big.feet === 0, JSON.stringify(r.big)))
      test('C-07: footers and headers share the 10,000-element clone budget', () =>
        ok(r.budget.pushes >= 30 && r.budget.feet >= 20 && r.budget.cloned <= 10000, JSON.stringify(r.budget)))
    }
  }
}
