// Layout: page sizes and limits, pagination, CSS counters, and page breaks in Chrome
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { findChrome } from '../helpers/chrome.mjs'
import { chromeEnv, removeDir, tempDir } from '../helpers/tmp.mjs'
import { ROOT } from '../helpers/fixtures.mjs'


const throws = (fn, re) => {
  try { fn() } catch (e) { return re.test(e.message) }
  return false
}

// counter styles loop while subtracting or dividing, so a non-finite counter could never end: a worker keeps a hang
// from taking the suite with it
function callWithTimeout(fn, args, ms = 2000) {
  const src = `
    import { parentPort, workerData } from 'node:worker_threads'
    import { load } from '${new URL('../helpers/load.mjs', import.meta.url).pathname}'
    const c = await load('src/capture/css/counters.ts')
    parentPort.postMessage(String(c[workerData.fn](...workerData.args)))
  `
  return new Promise(resolve => {
    const w = new Worker(src, { eval: true, workerData: { fn, args } })
    const t = setTimeout(() => { w.terminate(); resolve({ hung: true }) }, ms)
    w.on('message', v => { clearTimeout(t); w.terminate(); resolve({ value: v }) })
    w.on('error', e => { clearTimeout(t); resolve({ error: e.message }) })
  })
}

// Page breaks, run in Chrome. data-whole: must end up on one page; data-top: must start a page; data-text: no line cut
const PAGE_H = 841.89 * 96 / 72
const PAGE_W = 595.28 * 96 / 72
const IMG = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="black"/></svg>')
const para = n => Array.from({ length: n }, (_, i) => `<p data-text>Line ${i} lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor.</p>`).join('')
const grid = inner => `<div style="display:grid;grid-template-columns:1fr 1fr;gap:24px;align-items:start">${inner}</div>`
const card = h => `<div class="card" style="height:${h}px"></div>`
const FIXTURES = [
  { name: 'issue #1: tall grid, image inside a cell',
    html: grid(card(400) + card(400) + card(300) + `<div class="card"><img data-whole width="360" height="800" src="${IMG}"></div>` + card(300) + card(300)),
    expect: { spacers: 1, margins: 0 } },
  { name: 'tall flex column wrapper with an image',
    html: `<div style="display:flex;flex-direction:column;gap:16px"><div style="height:900px"></div><img data-whole width="300" height="400" src="${IMG}">${para(6)}</div>`,
    expect: { spacers: 0, margins: 1 } },
  { name: 'image as the grid item itself',
    html: grid(card(400) + card(400) + card(300) + `<img data-whole width="360" height="800" src="${IMG}">` + card(300) + card(300)),
    expect: { spacers: 0, margins: 1 } },
  // Chrome's print splits a grid's empty cards, and a fixed-height flex card, across a page's end
  { name: 'short grid crossing the boundary splits its cards',
    html: `<div style="height:900px"></div><div style="display:grid;grid-template-columns:1fr 1fr;gap:24px">${card(300)}${card(300)}</div>`,
    expect: { spacers: 0, margins: 0 } },
  { name: 'flex card inside a tall grid splits',
    html: grid(card(400) + card(400) + card(300) + `<div class="card" style="display:flex;flex-direction:column;height:800px"><span>caption</span></div>` + card(300) + card(300)),
    expect: { spacers: 0, margins: 0 } },
  // the break falls before the item's row, both its items moved
  { name: 'break-before: page on a grid item',
    html: grid(card(200) + card(200) + `<div class="card" data-top style="break-before:page;height:200px"></div>` + card(200)),
    expect: { spacers: 0, margins: 2 } },
  { name: 'two-column flex row with paragraphs',
    html: `<div style="display:flex;gap:24px"><div style="width:200px;height:1500px"></div><div style="flex:1">${para(60)}</div></div>`,
    expect: { margins: 0 } },
  { name: 'plain block-flow image',
    html: `<div style="height:900px"></div><img data-whole width="300" height="400" src="${IMG}">`,
    expect: { spacers: 1, margins: 0 } },
]

const PAGE = `<!doctype html><meta charset="utf-8">
<style>body{margin:0;font:16px/24px sans-serif}.card{border:1px solid #ccc;box-sizing:border-box}.card img{display:block;max-width:100%}</style>
<pre id="out"></pre><script src="breaks.js"></script><script>
const PAGE_H = ${PAGE_H}, FIXTURES = ${JSON.stringify(FIXTURES.map(f => f.html))}
const pageOf = (rel) => Math.floor(rel / PAGE_H)
function violations(root, top) {
  const bad = []
  for (const el of root.querySelectorAll('[data-whole]')) {
    const r = el.getBoundingClientRect()
    if (pageOf(r.top - top + 0.5) !== pageOf(r.bottom - top - 0.5)) bad.push('cut ' + el.tagName + ' ' + (r.top - top).toFixed(1) + '-' + (r.bottom - top).toFixed(1))
  }
  for (const el of root.querySelectorAll('[data-top]')) {
    const rel = (el.getBoundingClientRect().top - top) % PAGE_H
    if (rel >= 1 && rel <= PAGE_H - 1) bad.push('not at page top ' + rel.toFixed(1))
  }
  for (const el of root.querySelectorAll('[data-text]')) {
    const range = document.createRange()
    range.selectNodeContents(el)
    for (const r of range.getClientRects()) {
      if (r.height > 0.5 && pageOf(r.top - top + 0.5) !== pageOf(r.bottom - top - 0.5)) { bad.push('cut line ' + (r.top - top).toFixed(1)); break }
    }
  }
  return bad
}
const results = []
for (const html of FIXTURES) {
  const root = document.createElement('div')
  root.style.cssText = 'position:fixed;top:0;left:0;width:${PAGE_W}px;overflow:visible;transform:translateZ(0)'
  root.innerHTML = html
  document.body.appendChild(root)
  const before = root.innerHTML
  const warnings = []
  const warn = console.warn
  console.warn = (...a) => warnings.push(a.join(' '))
  Breaks.applyPageBreaks(root, PAGE_H)
  console.warn = warn
  const bad = violations(root, root.getBoundingClientRect().top)
  const spacers = root.querySelectorAll('[data-tpdf-break]').length
  const margins = root.querySelectorAll('[data-tpdf-break-margin]').length
  Breaks.undoPageBreaks(root)
  results.push({ bad, spacers, margins, warnings, undoClean: root.innerHTML === before })
  root.remove()
}
document.getElementById('out').textContent = JSON.stringify(results)
</script>`

async function breaksInChrome(chrome) {
  const dir = tempDir('breaks')
  const bundle = await build({
    entryPoints: [path.join(ROOT, 'src/capture/breaks.ts')],
    bundle: true, write: false, format: 'iife', globalName: 'Breaks', target: 'es2022', logLevel: 'error',
  })
  writeFileSync(path.join(dir, 'breaks.js'), bundle.outputFiles[0].text)
  writeFileSync(path.join(dir, 'page.html'), PAGE)
  let dom
  try {
    dom = execFileSync(chrome, [
      '--headless', '--disable-gpu', '--no-sandbox', '--window-size=1200,1200', `--user-data-dir=${path.join(dir, 'profile')}`,
      '--virtual-time-budget=3000', '--dump-dom', `file://${dir}/page.html`,
    ], { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20, env: chromeEnv(dir) }).toString()
  } catch (e) {
    // under load Chrome can exit 2 after printing the DOM, which still counts when it holds the results
    dom = e.stdout?.toString() ?? ''
    if (!/<pre id="out">[^<]/.test(dom)) throw e
  } finally {
    removeDir(dir)
  }
  const m = dom.match(/<pre id="out">([\s\S]*?)<\/pre>/)
  if (!m) throw new Error('page produced no results')
  return JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'))
}

export default async function ({ test, eq, ok, load }) {
  const page = await load('src/shared/page.ts')
  const types = await load('src/capture/types.ts')
  const counters = await load('src/capture/css/counters.ts')

  // Pages
  test('S-12: a custom page size outside 3 to 14400 pt is refused', () => {
    for (const size of [{ width: 0.01, height: 0.01 }, { width: 1e-6, height: 100 }, { width: 2.9, height: 100 }, { width: 100, height: 14400.5 }, { width: '100', height: 100 }]) {
      ok(throws(() => page.resolvePageSize(size), /Invalid custom page size/), `accepted ${JSON.stringify(size)}`)
    }
    eq(JSON.stringify(page.resolvePageSize({ width: 3, height: 14400 })), JSON.stringify({ width: 3, height: 14400 }))
  })

  test('O2-10: a page size named after an Object.prototype member is an unknown preset, so A4', () => {
    const a4 = JSON.stringify(page.resolvePageSize('A4'))
    for (const size of ['constructor', '__proto__', 'toString']) eq(JSON.stringify(page.resolvePageSize(size)), a4, size)
  })

  test('S-12: a page count has a ceiling (D-22, H-23)', () => {
    eq(types.pageLimit(10000), 10000)
    ok(throws(() => types.pageLimit(10001), /10001 pages – more than the 10000 allowed/), 'no ceiling on the page count')
  })

  test('R4-05: a page lays out in whole px from the paper rounded up to whole pt, as Chrome\'s print does', () => {
    eq(JSON.stringify(types.layoutSize({ width: 595.28, height: 841.89 })), JSON.stringify({ width: 596.25, height: 842.25 }))
    eq(JSON.stringify(types.layoutSize({ width: 612, height: 792 })), JSON.stringify({ width: 612, height: 792 }))
    eq(JSON.stringify(types.layoutSize({ width: 301, height: 304 })), JSON.stringify({ width: 301.5, height: 304.5 }))
  })

  test('S-N03: paginateSpan stops at the last page', () => {
    const pages = (y, h) => types.paginateSpan(y, h, { pageH: 100, pageCount: 3 }).map(s => `${s.page}@${s.y}`).join(' ')
    eq(pages(50, 1e9), '1@50 2@-50 3@-150')
    eq(pages(250, 100), '3@50')
    eq(pages(300, 100), '')
  })

  // Counters and generated content
  test('B-32: roman numerals past 3999 fall back to decimal', () => {
    eq(counters.counterText(4000, 'upper-roman'), '4000')
    eq(counters.counterText(12345, 'lower-roman'), '12345')
  })

  // O-20: expected values are Chrome 157's marker text (its accessibility tree), suffix aside
  test('O-20: counterText writes every CSS Counter Styles 3 system and algorithm', () => {
    const text = (n, style) => counters.counterText(n, style)
    eq([text(42, 'hebrew'), text(1000, 'hebrew'), text(15, 'hebrew'), text(0, 'hebrew'), text(11000, 'hebrew')].join(' '), 'מב א׳ טו אפס יא׳')
    eq([text(42, 'armenian'), text(12345, 'armenian'), text(42, 'georgian'), text(20000, 'georgian')].join(' '), 'ԽԲ Ա̂ՍՅԽԵ მბ 20000')
    eq([text(1000, 'cjk-decimal'), text(42, 'arabic-indic'), text(42, 'thai'), text(100, 'hiragana'), text(13, 'cjk-earthly-branch')].join(' '), '一〇〇〇 ٤٢ ๔๒ いえ 一三')
    eq([text(42, 'japanese-informal'), text(-42, 'japanese-informal'), text(10000, 'japanese-informal'), text(1010, 'japanese-formal')].join(' '),
      '四十二 マイナス四十二 一〇〇〇〇 壱阡壱拾')
    eq([text(42, 'korean-hangul-formal'), text(12345, 'korean-hangul-formal'), text(12345, 'korean-hanja-informal'), text(1100000000, 'korean-hanja-informal')].join(' '),
      '사십이 일만 이천삼백사십오 萬 二千三百四十五 十億')
    eq([text(42, 'trad-chinese-formal'), text(10010, 'simp-chinese-informal'), text(100001, 'simp-chinese-informal'), text(123456789, 'cjk-ideographic')].join(' '),
      '肆拾貳 一万零十 十万零一 一億二千三百四十五萬六千七百八十九')
    eq([text(42, 'ethiopic-numeric'), text(100, 'ethiopic-numeric'), text(12345, 'ethiopic-numeric'), text(0, 'ethiopic-numeric')].join(' '), '፵፪ ፻ ፼፳፫፻፵፭ 0')
    eq([text(42, 'upper-greek'), text(-1, 'decimal-leading-zero'), text(3, 'decimal-leading-zero')].join(' '), '42 -1 03')
  })
  test('O-20: a marker takes its style\'s own prefix and suffix', () => {
    const marker = (n, style) => Object.values(counters.markerText(n, style)).join('')
    eq([marker(42, 'decimal'), marker(42, 'cjk-decimal'), marker(42, 'korean-hangul-formal'), marker(42, 'ethiopic-numeric'), marker(4000, 'cjk-earthly-branch')].join('|'),
      '42. |四二、|사십이, |፵፪/ |四〇〇〇、')
  })

  // k styles that write no value, each falling back to the next and the last to `end`
  const chain = (k, end) => {
    const styles = new Map(), calls = { n: 0 }
    const refuse = { algorithm: () => { calls.n++; return null }, negative: null, range: [[-Infinity, Infinity]], autoRange: [[-Infinity, Infinity]], prefix: '', suffix: '. ', pad: [0, ''] }
    for (let i = 0; i < k; i++) styles.set(`c${i}`, { ...refuse, fallback: i + 1 < k ? `c${i + 1}` : end })
    return { styles, calls }
  }
  test('S2-03: a fallback chain thousands of styles long is walked in a loop, a cycle ending at decimal', () => {
    const cycle = chain(20000, 'c0')
    eq(counters.counterText(5, 'c0', cycle.styles), '5')
    eq(cycle.calls.n, 20000, 'each style in the chain is asked once')
    eq(counters.counterText(5, 'c0', chain(20000, 'lower-alpha').styles), 'e')
  })
  test('S2-03: a value costs one step per style in its fallback chain, not the square of its length', () => {
    const { styles, calls } = chain(2000, 'decimal')
    for (let n = 2; n < 302; n++) counters.counterText(n, 'c0', styles)
    eq(calls.n, 300 * 2000)
  })

  const roman = await callWithTimeout('counterText', [Infinity, 'upper-roman'])
  test('upper-roman terminates on a non-finite counter', () =>
    ok(!roman.hung && !roman.error, `counterText(Infinity, 'upper-roman'): ${JSON.stringify(roman)}`))
  const alpha = await callWithTimeout('counterText', [Infinity, 'lower-alpha'])
  test('lower-alpha terminates on a non-finite counter', () =>
    ok(!alpha.hung && !alpha.error, `counterText(Infinity, 'lower-alpha'): ${JSON.stringify(alpha)}`))

  test('B-V06: counter-set applies after counter-increment', () => {
    const own = new Map()
    counters.applyCounters(own, { counterReset: 'c 5', counterIncrement: 'c 10', counterSet: 'c 1' })
    eq(own.get('c').join(), '1')
    const inherited = new Map([['section', [3]]])
    eq(counters.applyCounters(inherited, { counterReset: 'none', counterIncrement: 'section', counterSet: 'section 1' }).join(), '')
    eq(inherited.get('section').join(), '1')
    const fresh = new Map()
    eq(counters.applyCounters(fresh, { counterReset: 'none', counterIncrement: 'n', counterSet: 'n 7' }).join(), 'n', 'one instance, pushed once')
    eq(fresh.get('n').join(), '7')
  })

  // computed values serialize control characters as a hex escape and one space: "\A" reads back "\a "
  test('H-03: content strings decode CSS escapes (B-28)', () => {
    const content = v => counters.contentParts(v, new Map([['c', [1, 2]]])).join('')
    eq(JSON.stringify(content('"Line 1\\a Line 2"')), JSON.stringify('Line 1\nLine 2'))
    eq(JSON.stringify(content('"\\a "')), JSON.stringify('\n'))
    eq(JSON.stringify(content('"tab\\9 x" "\\"q\\" \\\\"')), JSON.stringify('tab\tx"q" \\'))
    eq(JSON.stringify(content('"\\1F600 x\\0 y"')), JSON.stringify('\u{1F600}x�y'))
    eq(JSON.stringify(content('counters(c, "\\a ")')), JSON.stringify('1\n2'))
  })

  test('H-03: one CSS string reader for either quote', () => {
    eq(counters.cssString("'it\\27 s'"), "it's")
    ok(counters.cssString('"a" "b"') === null, 'two strings are not one token')
    ok(counters.cssString('none') === null, 'not a string')
  })

  test('H-03: a clip-path path() string decodes its escapes', async () => {
    const { parseClipPath } = await load('src/capture/css/clippath.ts')
    const ops = v => JSON.stringify(parseClipPath(v, { x: 0, y: 0, w: 100, h: 100 }, {})?.ops)
    eq(ops('path("M 0 0\\a L 75 0\\a L 75 75 Z")'), ops('path("M 0 0 L 75 0 L 75 75 Z")'))
  })

  // Page breaks, in Chrome
  const chrome = findChrome()
  if (!chrome) console.log('  layout: page breaks skipped, no Chrome found (set CHROME_BIN)')
  else {
    const results = await breaksInChrome(chrome)
    FIXTURES.forEach((f, i) => test(f.name, () => {
      const r = results[i]
      eq(r.bad.join('; '), '', 'nothing may be cut')
      eq(r.warnings.join('; '), '', 'no fix-cap warning')
      ok(r.undoClean, 'undoPageBreaks must restore the DOM byte for byte')
      for (const [k, v] of Object.entries(f.expect)) eq(r[k], v, k)
    }))
  }
}
