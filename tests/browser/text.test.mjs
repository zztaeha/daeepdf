// Text in a real layout engine: fonts, markers, spaces, decorations, vertical and bidi text, ruby, against Chrome's own
import { existsSync, readFileSync } from 'node:fs'
import { inflateSync } from 'node:zlib'
import { browserUnavailable, devtools, hasTestFont, runPage, runSuitePage } from '../helpers/browser.mjs'
import { axisFont, glyphOf, staticCff2, staticFont, widthVariants, withCharacters, withGsub, withTables } from '../helpers/fontkit.mjs'
import { FONT } from '../helpers/fixtures.mjs'
import { readPdf } from '../helpers/pdfread.mjs'
import { POPPLER, pngRgb, poppler, raster } from '../helpers/tools.mjs'

const HEBREW = '/System/Library/Fonts/SFHebrew.ttf'

// a format 4 cmap that maps no character at all
const EMPTY_CMAP = [0, 0, 0, 1, 0, 3, 0, 1, 0, 0, 0, 12, 0, 4, 0, 24, 0, 0, 0, 2, 0, 2, 0, 0, 0, 0, 255, 255, 0, 0, 255, 255, 0, 1, 0, 0]

// [font, @font-face descriptors, the line's style]
const CASES = [
  ['v', '', ''],
  ['v', '', 'font-optical-sizing:none'],
  ['v', '', 'font-size:20px'],
  ['v', 'size-adjust:50%', ''],
  ['v', '', 'font-weight:700'],
  ['v', '', 'font-stretch:150%'],
  ['v', '', 'font-stretch:50%'],
  ['v', '', 'font-style:oblique 10deg'],
  ['v', '', 'font-style:italic'],
  ['v', '', 'font-variant-caps:all-small-caps'],
  ['v', '', "font-weight:900;font-variation-settings:'wght' 100, 'wdth' 50"],
  ['v', 'font-weight:400 600;font-stretch:100% 150%;font-style:oblique 0deg 10deg', 'font-weight:900;font-stretch:200%;font-style:oblique 20deg'],
  ['v', 'font-stretch:normal', 'font-stretch:200%'],
  ['v', 'font-weight:normal', 'font-weight:700'],
  ['v', 'font-weight:100 550', 'font-weight:700'],
  ['v', 'font-style:italic', ''],
  ['v', "font-variation-settings:'wdth' 200", 'font-stretch:50%'],
  ['v', 'font-style:normal', 'font-style:italic'],
  ['v', 'font-style:normal', 'font-style:oblique 20deg'],
  ['s', '', 'font-style:italic'],
  ['s', 'font-style:normal', 'font-style:italic'],
  ['st', '', 'font-weight:700'],
  ['st', '', 'font-weight:550'],
  ['st', 'font-weight:500', 'font-weight:700'],
  ['st', '', 'font-style:italic'],
  ['st', '', 'font-weight:700;font-style:italic;font-synthesis:none'],
  ['st', 'font-style:oblique 0deg 20deg', 'font-style:italic'],
]

// A content stream's text objects in paint order, Chrome's showing a glyph at a time: the font each first shows in, its
// render mode and its text matrix's slant
function runs(content) {
  const out = [], stack = []
  let state = { font: '', mode: 0 }, skew = 0, shown = false
  const args = []
  for (const [token] of content.matchAll(/\/[^\s/[\]()<>]+|-?(?:\d+\.?\d*|\.\d+)|<[\da-fA-F\s]*>|\((?:\\.|[^\\)])*\)|[[\]]|[A-Za-z'"*]+/g)) {
    if (/^[/\-\d.<([\]]/.test(token)) { args.push(token); continue }
    if (token === 'q') stack.push({ ...state })
    else if (token === 'Q') state = stack.pop() ?? state
    else if (token === 'BT') { skew = 0; shown = false }
    else if (token === 'Tf') state.font = args.at(-2).slice(1)
    else if (token === 'Tr') state.mode = +args.at(-1)
    else if (token === 'Tm') skew = +args.at(-4)
    else if ((token === 'Tj' || token === 'TJ') && !shown) { out.push({ ...state, skew }); shown = true }
    args.length = 0
  }
  return out
}

// Chrome's print, which the suite's reader doesn't parse: its one page's text streams, and each font's Type3 box width
// (null for another type), read from the file's objects as written
function chromePdf(pdf) {
  const s = pdf.toString('latin1'), streams = []
  for (const m of s.matchAll(/(?<!end)stream\r?\n/g)) {
    try { streams.push(inflateSync(pdf.subarray(m.index + m[0].length, s.indexOf('endstream', m.index))).toString('latin1')) } catch {}
  }
  const type3 = name => {
    const dict = new RegExp(`\\b${new RegExp(`/${name} (\\d+) 0 R`).exec(s)?.[1]} 0 obj\\s*<<[^]*?>>`).exec(s)?.[0] ?? ''
    const box = /\/Subtype \/Type3[^]*\/FontBBox \[([^\]]*)\]|\/FontBBox \[([^\]]*)\][^]*\/Subtype \/Type3/.exec(dict)
    const [x0, , x1] = (box?.[1] ?? box?.[2] ?? '').trim().split(/\s+/).map(Number)
    return box ? x1 - x0 : null
  }
  return { content: streams.filter(t => /\bBT\b/.test(t)).join('\n'), type3 }
}

// A PDF's lines top to bottom (words with tops within 12 pt): text, width, and whether the first run slants and is
// bold, which daeepdf fills and strokes and Chrome draws in a Type3 font whose box is wider than an unemboldened one's
function lines(pdf, { content, type3 }) {
  const words = [...poppler('pdftotext', ['-bbox', pdf, '-']).toString()
    .matchAll(/<word xMin="([-\d.]+)" yMin="([-\d.]+)" xMax="([-\d.]+)"[^>]*>([^<]*)<\/word>/g)]
    .map(m => ({ x0: +m[1], y: +m[2], x1: +m[3], text: m[4] })).sort((a, b) => a.y - b.y)
  const rows = []
  for (const w of words) {
    const row = rows.at(-1)
    if (row && w.y - row[0].y < 12) row.push(w); else rows.push([w])
  }
  const shown = runs(content)
  const plain = Math.min(...shown.map(r => type3(r.font) ?? Infinity))
  return rows.map(row => {
    const width = Math.max(...row.map(w => w.x1)) - Math.min(...row.map(w => w.x0))
    return { text: row.sort((a, b) => a.x0 - b.x0).map(w => w.text).join(' '), width: +width.toFixed(2) }
  }).map((line, i) => {
    const run = shown[i], box = run && type3(run.font)
    return run ? { ...line, slanted: run.skew !== 0, bold: run.mode === 2 || box !== null && box > plain + 1 } : line
  })
}

export default async function ({ test, eq, ok }) {
  const why = browserUnavailable()
  if (why) { console.log(`  browser/text: skipped, ${why}`); return }
  const font = hasTestFont() ? readFileSync(FONT) : null
  const hebrew = existsSync(HEBREW)

  {
    const lists = [
      '<ol><li value="0">x<li>x<li value="-3">x<li>x</ol>',
      '<ol reversed><li>x<li value="0">x<li>x</ol>',
      '<ol reversed start="abc"><li>x<li>x<li>x</ol>',
      '<ol start=" -2x"><li>x<li>x</ol>',
      '<ol><li value="7.9">x<li value="abc">x<li value="+3">x<li value="-0">x<li value="99999999999">x</ol>',
      '<ol style="list-style-type:lower-roman"><li value="0">x<li value="-2">x<li>x<li>x<li>x</ol>',
    ]
    // a 90px source whose top-left 30px slice alone is red, on boxes laid out in a grid on Chrome's page
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="90" height="90"><rect width="90" height="90"/><rect width="30" height="30" fill="red"/></svg>'
    const image = `url(data:image/svg+xml,${encodeURIComponent(svg)}) 30`
    const boxes = [
      `width:100px;height:100px;border-image:${image} / 80px`,
      `width:200px;height:100px;border-image:${image} / 30px 120px`,
      `width:100px;height:100px;border-image:${image} / 8`,
      `width:100px;height:100px;border-image:${image} / 80px / 10px`,
      `width:100px;height:100px;border-image:${image} / 20px`,
    ].map(b => `box-sizing:border-box;border:10px solid;${b}`)
    const spots = boxes.map((_, i) => ({ left: 20 + i % 3 * 260, top: 20 + Math.floor(i / 3) * 160 }))
    // a tagged reader takes a document's spaces from its content alone, so every space Chrome lays out is drawn: at a
    // node's edges and in lines set word by word, none hung at a wrap or for a node of whitespace alone
    const spaces = {
      'between styled runs': ['Some <b>bold</b>, <i>italic</i> and <span style="color:red">colored</span> text, <a href="#x">a link</a> and more.', 'Some bold, italic and colored text, a link and more.'],
      'in a justified line': ['<span style="display:block;text-align:justify;text-align-last:justify">Justified words <b>and bold</b> too</span>', 'Justified words and bold too'],
      'preserved': ['<span style="white-space:pre-wrap">pre  wrap   kept <b>bold</b> end</span>', 'pre  wrap   kept bold end'],
      'under word spacing': ['<span style="word-spacing:6px">spaced words <b>and bold</b> too</span>', 'spaced words and bold too'],
      'no-break': ['nbsp&nbsp;<b>edge</b>&nbsp;after and <b>bold</b>', 'nbsp\u00A0edge\u00A0after and bold'],
      'transformed': ['<span style="text-transform:uppercase">upper <b>case</b> run</span>', 'UPPER CASE RUN'],
      'none at a wrap': ['<span style="display:block;width:1px">alpha <b>beta</b> gamma</span>', 'alphabetagamma'],
      'none for a node of whitespace alone': ['<b>lead</b> space <i>then</i> <i>next</i>', 'lead space thennext'],
      // a right-to-left word's glyphs are stored in visual order, which a reader turns back
      ...hebrew && { 'right to left': ['<span dir="rtl">\u05E9\u05DC\u05D5\u05DD <b>\u05E2\u05D5\u05DC\u05DD</b> \u05D8\u05D5\u05D1</span>', '\u05DD\u05D5\u05DC\u05E9 \u05DD\u05DC\u05D5\u05E2 \u05D1\u05D5\u05D8'] },
    }
    const faces = '@font-face{font-family:T;src:url(font.ttf)}@font-face{font-family:H;src:url(he.ttf)}'
    const spacesPage = `<style>${faces}p{font:16px T, H;margin:0;break-after:page}</style>` +
      Object.values(spaces).map(([html]) => `<p>${html}</p>`).join('') + '<p id="x">End</p>'
    // a run set against its letters' direction (unicode-bidi: bidi-override) holds them in an order a reader's bidi
    // turns the wrong way, so it carries its text as written; a run set its letters' way carries none
    const he = '\u05E9\u05DC\u05D5\u05DD \u05E2\u05D5\u05DC\u05DD'
    const overridePage = `<style>${faces}p{font:16px T, H;margin:0;break-after:page}</style>` +
      '<p><span style="unicode-bidi:bidi-override;direction:rtl">over ride <b>bold</b> end</span></p>' +
      `<p><span style="unicode-bidi:bidi-override;direction:ltr">${he}</span></p><p dir="rtl">${he}</p>`
    const tagged = page => `toB64(await D.renderHTMLtoPDF(${JSON.stringify(page)}, { size: 'A4' }, { pdfUA: true, security: null, metadata: { title: 'T' } }))`
    // F-03: how lists number their items, wrapped in a div, reversed, nested, counted up by two or valued
    const f03 = [
      '<ol><li>x</li><div><li>x</li></div><li>x</li></ol>',
      '<ol reversed><li>x</li><div><li>x</li></div><li>x</li></ol>',
      '<ol reversed start="10"><li>x</li><li>x</li></ol>',
      '<ol><li>x<ol><li>x</li><li>x</li></ol></li><li>x</li></ol>',
      '<ol><li style="counter-increment:list-item 2">x</li><li>x</li></ol>',
      '<ol start="3"><li>x</li><li value="7">x</li><li>x</li></ol>',
      '<ol><li>x</li><li style="display:none">x</li><li>x</li></ol>',
      '<ol reversed><li>x</li><li>x<ol><li>x</li></ol></li><div><li>x</li></div></ol>',
      '<div style="display:list-item;list-style:decimal inside">x</div><div style="display:list-item;list-style:decimal inside">x</div>',
    ]
    // F-23: Chrome's print of 40px text on a 60px line 40px from the top, its baseline at 63pt: each decoration line's
    // band in pt, top to bottom
    const deco = x => `<style>@font-face{font-family:T;src:url(font.ttf)}</style><div style="margin:40px;font:40px/60px T;${x}">mmmm</div>`
    const f23 = {
      underline: [deco('text-decoration:underline'), '64.5-67.5'],
      thick: [deco('text-decoration:underline;text-decoration-thickness:10px'), '66.75-74.25'],
      rounded: [deco('text-decoration:underline;text-decoration-thickness:2.5px'), '64.5-66.75'],
      offset: [deco('text-decoration:underline;text-decoration-thickness:4px;text-underline-offset:5px'), '66.75-69.75'],
      overline: [deco('text-decoration:overline'), '30.75-33.75'],
      through: [deco('text-decoration:line-through'), '51.75-54.75'],
      double: [deco('text-decoration:underline double'), '64.5-67.5 68.25-71.25'],
      doubleOver: [deco('text-decoration:overline double'), '27-30 30.75-33.75'],
      small: [deco('text-decoration:underline;font-size:25px'), null],
    }
    // L-2: daeepdf measures a line's baseline with a span it sets beside the text, which a template's own span rules
    // must leave where it is: a page with them and without
    const spanBody = '<p style="margin:0">Top line</p><div style="display:flex;align-items:center;height:60px">Flex text</div>' +
      '<p dir="rtl">Right to left 42</p><div style="width:1200px">Wider than the page</div>'
    const spanPages = ['', 'span{position:absolute;top:0;left:0;font-size:40px;padding:10px;display:block}'].map(css =>
      `<!doctype html><html><head><meta charset="utf-8"><style>@font-face{font-family:T;src:url(font.ttf)}body{margin:0;font:16px/24px T}${css}</style></head><body>${spanBody}</body></html>`)
    // each list's ::marker text in Chrome's layout, in order
    const chromeMarkers = lists => devtools(lists.map(l => `<section>${l}</section>`).join(''), [['DOMSnapshot.captureSnapshot', { computedStyles: [] }]]).then(([{ documents: [doc], strings }]) => {
      const chrome = []
      doc.layout.nodeIndex.forEach((node, i) => {
        const name = strings[doc.nodes.nodeName[node]]
        if (name === 'SECTION') chrome.push([])
        else if (name === '::marker' && doc.layout.text[i] >= 0) chrome.at(-1).push(strings[doc.layout.text[i]].trim())
      })
      return chrome
    })

    const [r, markers, shot, f03Markers] = await Promise.all([
      runSuitePage(test, { files: { ...font && { 'empty.ttf': withTables(font, { cmap: EMPTY_CMAP }) }, ...hebrew && { 'he.ttf': readFileSync(HEBREW) } }, script: `
        const out = { corners: [] }
        for (const box of ${JSON.stringify(boxes)}) {
          // the top-left corner daeepdf draws, in px
          const images = (await D.fromHTML('<div style="' + box + '"></div>', { size: 'A4' })).commands.filter(c => c.type === 'image')
          const corner = images.reduce((a, c) => c.x + c.y < a.x + a.y ? c : a)
          out.corners.push([corner.w, corner.h].map(v => Math.round(v * 96 / 72 * 100) / 100))
        }
        if (${!!font}) {
          // E is the test font without a single mapped glyph, so all of its text falls back to T, the next family
          const FACES = '<style>@font-face{font-family:E;src:url(empty.ttf)}@font-face{font-family:T;src:url(font.ttf)}</style>'
          const fonts = async html => (await D.fromHTML(FACES + html, { size: 'A4' })).commands
            .filter(c => c.type === 'text').map(c => c.text + ':' + c.font.split('/').pop())
          out.fallback = [await fonts('<p style="font:16px E, T">Hello</p>'), await fonts('<p dir="rtl" style="font:16px E, T">Hello</p>'),
            await fonts('<p style="font:16px E, T;text-align:justify">Hello</p>')]
          out.firstLetter = await fonts('<style>p::first-letter{font:32px E, T}</style><p style="font:16px T">Hello</p>')
          out.marker = await fonts('<ol><li style="font:16px E, T"><span style="font:16px T">x</span></li></ol>')
          const markers = async lists => {
            const all = []
            for (const list of lists) {
              const { commands } = await D.fromHTML('<style>@font-face{font-family:T;src:url(font.ttf)}</style><div style="font:16px T">' + list + '</div>', { size: 'A4' })
              all.push(commands.filter(c => c.type === 'text' && c.text !== 'x').map(c => c.text))
            }
            return all
          }
          out.markers = await markers(${JSON.stringify(lists)})
          out.f03 = await markers(${JSON.stringify(f03)})
          out.decorations = {}
          for (const [name, [html]] of Object.entries(${JSON.stringify(f23)})) {
            const lines = (await D.fromHTML(html, { size: 'A4' })).commands.filter(c => c.type === 'line')
            out.decorations[name] = name === 'small' ? lines[0]?.width * 96 / 72
              : lines.map(c => [c.y1 - c.width / 2, c.y1 + c.width / 2].map(n => Math.round(n * 4) / 4).join('-')).sort((a, b) => parseFloat(a) - parseFloat(b)).join(' ')
          }
          out.spaces = ${tagged(spacesPage)}
          out.override = ${tagged(overridePage)}
          out.spans = []
          for (const html of ${JSON.stringify(spanPages)}) out.spans.push(toB64((await D.pdf.render(html)).bytes))
        }
        return out` }),
      font && chromeMarkers(lists).catch(e => test('C-14: Chrome reports its markers', () => { throw e })),
      devtools(`<body style="margin:0">${boxes.map((b, i) => `<div style="position:absolute;left:${spots[i].left}px;top:${spots[i].top}px;${b}"></div>`).join('')}`,
        [['Page.captureScreenshot', { format: 'png' }]]).then(([{ data }]) => pngRgb(Buffer.from(data, 'base64'))).catch(e => test('C-15: Chrome paints the boxes', () => { throw e })),
      font && chromeMarkers(f03).catch(e => test('F-03: Chrome reports its markers', () => { throw e })),
    ])

    if (r && font) {
      test('C-13: text that falls back to one other font throughout is drawn in that font', () =>
        eq(JSON.stringify(r.fallback), JSON.stringify([['Hello:T'], ['Hello:T'], ['Hello:T']])))
      if (markers) test('C-14: list markers follow HTML\'s ordinal rules for value, reversed and start, as Chrome draws them', () =>
        eq(JSON.stringify(r.markers), JSON.stringify(markers)))
      if (f03Markers) f03.forEach((list, i) => test(`F-03: list markers number as Chrome's do: ${list}`, () => eq(JSON.stringify(r.f03[i]), JSON.stringify(f03Markers[i]))))
      test('F-04: a first letter its font has no glyph for draws in the next family', () => eq(r.firstLetter[0], 'H:T'))
      test('F-05: a list marker its font has no glyphs for draws in the next family', () => eq(JSON.stringify(r.marker.filter(t => !t.startsWith('x:'))), '["1.:T"]'))
      for (const [name, [, want]] of Object.entries(f23)) if (want) test(`F-23: a text decoration (${name}) sits where Chrome draws it, ${want}pt`, () => eq(r.decorations[name], want))
      test('F-23: an auto decoration on 25px text is 2px thick, a tenth floored, as Chrome', () => ok(Math.abs(r.decorations.small - 2) < 0.01, String(r.decorations.small)))
      const pdf = readPdf(Buffer.from(r.spaces, 'base64'))
      Object.entries(spaces).forEach(([name, [, want]], i) => test(`Spaces ${name}, drawn as Chrome lays them out`, () => eq(pdf.getPage(i + 1).text(), want)))
      const override = readPdf(Buffer.from(r.override, 'base64')), actual = p => /\/ActualText/.test(override.getPage(p).content())
      test('Override: Latin set right to left reads as written', () => eq(override.getPage(1).text(), 'over ride bold end'))
      if (hebrew) {
        test('Override: Hebrew set left to right carries its text as written', () => eq(actual(2), true))
        test('Override: Hebrew set its own way carries no text of its own', () => eq(actual(3), false))
      }
      if (POPPLER) test('L-2: a template\'s span rules move no line daeepdf measures', () => {
        const [plain, styled] = r.spans.map(b64 => [...poppler('pdftotext', ['-bbox', Buffer.from(b64, 'base64'), '-']).toString()
          .matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]*)</g)].map(m => `${m[5]} ${m.slice(1, 5).map(v => (+v).toFixed(1)).join(' ')}`))
        ok(plain.length === 12 && JSON.stringify(styled) === JSON.stringify(plain), `without ${plain.join('; ')}\nwith ${styled.join('; ')}`)
      })
    }
    if (r && shot) {
      // the red corner's extent in Chrome's pixels around each box
      const chrome = spots.map(({ left, top }) => {
        const xs = [], ys = []
        for (let y = top - 20; y < top + 140; y++) for (let x = left - 20; x < left + 240; x++) {
          const at = (y * shot.w + x) * 3
          if (shot.data[at] > 200 && shot.data[at + 1] < 60 && shot.data[at + 2] < 60) { xs.push(x); ys.push(y) }
        }
        return xs.length ? [Math.max(...xs) - Math.min(...xs) + 1, Math.max(...ys) - Math.min(...ys) + 1] : null
      })
      test('C-15: border-image corners shrink with overlapping widths as Chrome draws them', () =>
        eq(JSON.stringify(r.corners), JSON.stringify(chrome)))
    }
  }

  if (font) {
    const inter = new Uint8Array(font)
    const peak = (axes, tag, v) => axes.map(([t]) => t === tag ? v : 0)
    const five = [['wght', 100, 400, 900], ['wdth', 50, 100, 200], ['slnt', -20, 0, 0], ['ital', 0, 0, 1], ['opsz', 8, 12, 72]]
    const two = [['wght', 100, 400, 900], ['slnt', -20, 0, 0]]
    // the test font with axes that move only the A's advance, each by its own amount, so a line of A's is as wide as
    // its location
    const files = {
      'v.ttf': axisFont(inter, 'A', five, [[peak(five, 'wght', 1), 200], [peak(five, 'wdth', 1), 800], [peak(five, 'wdth', -1), -500],
        [peak(five, 'slnt', -1), 400], [peak(five, 'ital', 1), 600], [peak(five, 'opsz', 1), 1200], [peak(five, 'opsz', -1), -200]]),
      's.ttf': axisFont(inter, 'A', two, [[peak(two, 'wght', 1), 200], [peak(two, 'slnt', -1), 400]]),
      'st.ttf': staticFont(inter),
    }
    // daeepdf's PDF of a page and Chrome's print of it, each line as wide as it prints
    const prints = async (page, served) => {
      const [ours, [, printed]] = await Promise.all([
        runPage({ files: served, script: `return toB64(await D.renderHTMLtoPDF(${JSON.stringify(page)}, { size: 'A4' }, { security: null }))` }),
        devtools(page, [
          ['Emulation.setEmulatedMedia', { media: 'print' }],
          ['Page.printToPDF', { paperWidth: 595.28 / 72, paperHeight: 841.89 / 72, marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0 }],
        ], 60000, served),
      ])
      const mine = Buffer.from(ours, 'base64'), theirs = Buffer.from(printed.data, 'base64')
      return [lines(mine, { content: readPdf(mine).getPage(1).content(), type3: () => null }), lines(theirs, chromePdf(theirs))]
    }

    await Promise.all([
      (async () => {
        // R4-06: a variable font drawn at the location Chrome's print draws it at, with the bold and oblique Chrome
        // synthesizes
        if (!POPPLER) return
        const page = '<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0}' +
          CASES.map(([file, face], i) => `@font-face{font-family:F${i};src:url(${file}.ttf);${face}}`).join('') + '</style></head><body>' +
          CASES.map(([, , style], i) => `<p style="margin:0;font:40px/40px F${i};${style}">AAAAAAAAAA</p>`).join('') + '</body></html>'
        let mine, theirs
        try { [mine, theirs] = await prints(page, files) } catch (e) { test('R4-06: pages run', () => { throw e }); return }
        test('R4-06: every case prints a line in both', () => ok(mine.length === CASES.length && theirs.length === CASES.length, `${mine.length} ${theirs.length}`))
        CASES.forEach(([file, face, style], i) => {
          const a = mine[i], b = theirs[i]
          test(`R4-06: ${file}.ttf {${face}} "${style}" draws as Chrome's print does`, () =>
            ok(a && b && Math.abs(a.width - b.width) < 0.3 && a.slanted === b.slanted && a.bold === b.bold, JSON.stringify({ daeepdf: a, chrome: b })))
        })
      })(),
      (async () => {
        // R4-07: each SVG text's length in daeepdf's image against Chrome's layout of the page's own, and the S lines'
        // ink (bold synthesized); the viewBox line has its own size, as Chrome shapes same-size SVG texts alike
        const css = '@font-face{font-family:V;src:url(v.ttf)}@font-face{font-family:VA;src:url(v.ttf);size-adjust:50%}@font-face{font-family:S;src:url(st.ttf)}'
        const a = 'AAAAAAAAAA'
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="440">
          <text x="0" y="40" font-family="V" font-size="40">${a}</text>
          <text x="0" y="80" font-family="V" font-size="20" font-weight="700">${a}</text>
          <svg x="0" y="90" width="600" height="60" viewBox="0 0 300 30"><text x="0" y="25" font-family="V" font-size="15">AAAAAAA</text></svg>
          <text x="0" y="200" font-family="V" font-size="40" font-stretch="150%">${a}</text>
          <text x="0" y="240" font-family="V" font-size="40" font-style="italic">${a}</text>
          <text x="0" y="280" font-family="VA" font-size="40">${a}</text>
          <text x="0" y="330" font-family="S" font-size="40">${a}</text>
          <text x="0" y="390" font-family="S" font-size="40" font-weight="700">${a}</text></svg>`
        const r = await runPage({ files, script: `
          const css = ${JSON.stringify(css)}, svg = ${JSON.stringify(svg)}
          const lengths = root => Array.from(root.querySelectorAll('text'), t => +t.getComputedTextLength().toFixed(1))
          const place = markup => { const host = document.body.appendChild(document.createElement('div')); host.innerHTML = markup; return host }
          const loaded = () => Promise.all([...document.fonts].map(f => f.load().catch(() => null)))
          document.head.insertAdjacentHTML('beforeend', '<style>' + css + '</style>')
          const original = place(svg)
          await loaded()
          const { commands } = await D.fromHTML('<style>' + css + '</style>' + svg, { size: 'A4' })
          const image = commands.find(c => c.type === 'image' && c.format === 'svg')
          const markup = new TextDecoder().decode(image.src)
          const copy = place(markup)
          await loaded()
          const img = new Image()
          img.src = URL.createObjectURL(new Blob([markup], { type: 'image/svg+xml' }))
          await img.decode()
          const g = new OffscreenCanvas(600, 440).getContext('2d')
          g.drawImage(img, 0, 0)
          const ink = (y0, y1) => { const d = g.getImageData(0, y0, 600, y1 - y0).data; let n = 0; for (let i = 3; i < d.length; i += 4) n += d[i]; return n }
          return { original: lengths(original), copy: lengths(copy), regular: ink(290, 340), bold: ink(350, 400) }` }).catch(e => ({ error: String(e) }))
        const names = ['opsz 40', 'weight 700 at 20', 'opsz by its unscaled size in a viewBox', 'stretch 150%', 'italic', 'size-adjust', 'static', 'static bold']
        names.forEach((name, i) => test(`R4-07: SVG text (${name}) is laid out in its image as in the page`, () =>
          ok(!r.error && Math.abs(r.copy[i] - r.original[i]) < 0.5, JSON.stringify(r.error ?? [r.original[i], r.copy[i]]))))
        test('R4-07: SVG text in a face without bold is emboldened in its image, as in the page', () =>
          ok(!r.error && r.bold > r.regular * 1.04, JSON.stringify(r.error ?? [r.regular, r.bold])))
      })(),
      (async () => {
        // R4-08: font-variant-* and font-kerning, and what Chrome synthesizes where a font lacks the feature: g has
        // every caps feature (each swapping a letter for one of another width), gs small caps only, the suite font none
        if (!POPPLER) return
        const kern = 'AVATAR To. Wa', calt = '-> => 1/2', nums = '0123456789 1/2', caps = 'Small Caps 1', pos = 'x2 H2O'
        const cases = [
          ['i', kern, ''], ['i', kern, 'font-kerning:none'], ['i', kern, 'letter-spacing:3px'],
          ['i', kern, 'text-rendering:optimizeSpeed'], ['i', kern, 'text-rendering:geometricPrecision'],
          ['i', calt, ''], ['i', calt, 'font-variant-ligatures:no-contextual'], ['i', calt, 'font-variant-ligatures:discretionary-ligatures'],
          ['i', calt, 'font-variant-ligatures:none'], ['i', calt, 'letter-spacing:3px'],
          ['i', nums, 'font-variant-numeric:tabular-nums'], ['i', nums, 'font-variant-numeric:diagonal-fractions'],
          ['i', nums, 'font-variant-numeric:slashed-zero ordinal'], ['i', nums, "font-variant-numeric:tabular-nums;font-feature-settings:'tnum' 0"],
          ['i', pos, 'font-variant-position:super'], ['i', pos, 'font-variant-position:sub'], ['st', pos, 'font-variant-position:super'],
          ['i', caps, 'font-variant-caps:small-caps'], ['i', caps, 'font-variant-caps:all-small-caps'], ['i', caps, 'font-variant-caps:petite-caps'],
          ['i', caps, 'font-variant-caps:unicase'], ['i', caps, 'font-variant-caps:titling-caps'],
          ['i', caps, 'font-variant-caps:small-caps;font-synthesis-small-caps:none'],
          ['i', 'Ab12 -> a', "font-feature-settings:'ss01', 'cv05'"], ['i', 'Ab12 a', 'font-variant-alternates:historical-forms'],
          ['i', 'case (H)', 'font-variant-east-asian:full-width'],
          ...['small-caps', 'all-small-caps', 'petite-caps', 'all-petite-caps', 'unicase', 'titling-caps'].map(v => ['g', caps, `font-variant-caps:${v}`]),
          ...['all-small-caps', 'petite-caps', 'all-petite-caps', 'unicase'].map(v => ['gs', caps, `font-variant-caps:${v}`]),
          ['g', caps, 'font-variant-caps:small-caps;font-synthesis-small-caps:none'], ['gs', caps, 'font-variant-caps:all-small-caps;font-synthesis-small-caps:none'],
        ]
        const page = '<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0}@font-face{font-family:i;src:url(i.ttf)}' +
          '@font-face{font-family:st;src:url(st.ttf)}@font-face{font-family:g;src:url(g.ttf)}@font-face{font-family:gs;src:url(gs.ttf)}</style></head><body>' +
          cases.map(([family, text, style]) => `<p style="margin:0;font:24px/28px ${family};white-space:pre;${style}">${text}</p>`).join('') + '</body></html>'
        const plain = staticFont(inter)
        const served = {
          ...files, 'i.ttf': inter,
          'g.ttf': withGsub(plain, { smcp: [['a', 'm'], ['l', 'w']], c2sc: [['S', 'W'], ['C', 'M']], pcap: [['a', 'x']], c2pc: [['S', 'Q']],
            unic: [['a', 'k'], ['S', 'K']], titl: [['S', 'O']] }),
          'gs.ttf': withGsub(plain, { smcp: [['a', 'm'], ['l', 'w'], ['s', 'q'], ['c', 'o']] }),
        }
        let a, b
        try { [a, b] = await prints(page, served) } catch (e) { test('R4-08: pages run', () => { throw e }); return }
        cases.forEach(([family, text, style], i) => test(`R4-08: ${family} "${text}" {${style}} is as wide as in Chrome's print`, () =>
          ok(a[i] && b[i] && Math.abs(a[i].width - b[i].width) < 0.3, JSON.stringify({ daeepdf: a[i], chrome: b[i] }))))
      })(),
      (async () => {
        // Decorations, vertical and bidi text, ruby and what a reader gets, against Chrome's print: each case's page
        // exported on one page, Chrome's beside it, each entry checking [daeepdf's PDF, what Chrome's calls returned]
        if (!POPPLER) return
        const A4 = { paperWidth: 595.28 / 72, paperHeight: 841.89 / 72, marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0, printBackground: true }
        const media = ['Emulation.setEmulatedMedia', { media: 'print' }], toPdf = ['Page.printToPDF', A4]
        const window = scale => ['Emulation.setDeviceMetricsOverride', { width: 800, height: 1123, deviceScaleFactor: scale, mobile: false }]
        // Chrome's print layout drawn at 4x, for a wave, which its print holds as a 72 dpi image
        const shot = height => [media, window(4), ['Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 800, height, scale: 1 } }]]
        const printed = out => Buffer.from(out.at(-1).data, 'base64'), screenshot = out => pngRgb(printed(out))
        const at384 = pdf => { const r = raster(pdf, ['-r', '384', '-f', '1', '-l', '1']); return { w: r.width, data: r.px } }
        const page = h => '<!doctype html><html><head><meta charset="utf-8"><style>' + h
        const pairs = []

        {
          // F-25: an underline or overline breaks where glyphs cross it, as Chrome's skip-ink cuts it, under the text:
          // per case, the runs of columns its blue covers at 96 dpi. B is T with CFF2 boxes reaching through each line
          const [a, g, l, m] = ['a', 'g', 'l', 'm'].map(c => glyphOf(inter, c))
          const files = { 'font.ttf': inter, 'b.ttf': staticCff2(inter, { [a]: [100, 0, 900, 1000], [g]: [300, -450, 500, 1450], [l]: [100, 0, 300, 2300], [m]: [-800, 200, 3600, 600] }) }
          const U = 'text-decoration:underline;', TEXT = 'aaaa gypsy jog'
          const cases = {
            plain: ['T', U, TEXT], thin: ['T', U + 'text-decoration-thickness:2px', TEXT],
            'thick, padded 13px at most': ['T', U + 'text-decoration-thickness:24px;text-underline-offset:0', TEXT],
            none: ['T', U + 'text-decoration-skip-ink:none', TEXT],
            'none in a span': ['T', U, 'aaaa g<span style="text-decoration-skip-ink:none">yps</span>y jog'],
            spaced: ['T', U + 'letter-spacing:6px;word-spacing:20px', 'aaaa gypsy'], rtl: ['T', U + 'direction:rtl', TEXT],
            double: ['T', U + 'text-decoration-style:double', TEXT], wavy: ['T', U + 'text-decoration-style:wavy', TEXT],
            'offset past the descenders': ['T', U + 'text-underline-offset:14px', TEXT],
            'first letter': ['T', U, '<span class="f25fl">g</span>aaa gypsy'], transparent: ['T', U + 'color:transparent', TEXT],
            'small caps': ['T', U + 'font-variant-caps:small-caps', TEXT], stroked: ['T', U + '-webkit-text-stroke:6px #f00', TEXT],
            cff: ['B', U, 'aaaa gag'], oblique: ['B', U + 'font-style:italic', 'aaaa gag'], bold: ['B', U + 'font-weight:700', 'aaaa gag'],
            overline: ['B', 'text-decoration:overline;', 'aaaa lal'],
            // m's cross an upright column's underline, which Chrome cuts no holes in: there the blue it leaves counts
            column: ['B', U + 'writing-mode:vertical-rl;text-orientation:upright;font-size:24px;height:100px', 'ama'],
          }
          const slot = i => [20 + i % 2 * 390, 20 + Math.floor(i / 2) * 105]
          const html = page('@font-face{font-family:T;src:url(font.ttf)}@font-face{font-family:B;src:url(b.ttf)}' +
            'body{margin:0}.f25fl{font-size:60px}p{position:absolute;margin:0;width:370px;font-size:40px;line-height:100px;color:#f00}</style></head><body>' +
            Object.values(cases).map(([family, style, text], i) =>
              `<p style="left:${slot(i)[0]}px;top:${slot(i)[1]}px;font-family:${family};${style};text-decoration-color:#00f">${text}</p>`).join('') + '</body></html>')
          const covered = pdf => {
            const { width: w, px: data } = raster(pdf, ['-r', '96', '-f', '1', '-l', '1'])
            const blue = (x, y) => { const o = (y * w + x) * 3; return data[o + 2] > 128 && data[o] < 128 && data[o + 1] < 128 }
            return Object.keys(cases).map((_, i) => {
              const [x0, y0] = slot(i), runs = []
              let count = 0
              for (let x = x0; x < x0 + 380; x++) {
                let hit = false
                for (let y = y0; y < y0 + 105; y++) if (blue(x, y)) { hit = true; count++ }
                if (hit && runs.at(-1)?.[1] === x) runs.at(-1)[1] = x + 1
                else if (hit) runs.push([x, x + 1])
              }
              return { runs: runs.map(([p, q]) => [p - x0, q - x0]), count }
            })
          }
          pairs.push({ name: 'F-25', html, files, calls: [media, toPdf], check: (pdf, chrome) => {
            const [ours, theirs] = [covered(pdf), covered(printed(chrome))]
            Object.keys(cases).forEach((name, i) => {
              if (name === 'column') {
                const [mine, chromes] = [ours[i].count, theirs[i].count]
                test('F-25: an upright column\'s underline is whole and under its glyphs, as Chrome paints it', () =>
                  ok(chromes > 100 && Math.abs(mine - chromes) <= chromes * 0.05, `${mine} blue px, Chrome ${chromes}`))
                return
              }
              const [mine, chromes] = [ours[i].runs, theirs[i].runs]
              test(`F-25: ${name}: the decoration breaks where Chrome's does`, () =>
                ok(chromes.length > 0 && mine.length === chromes.length && mine.every((r, k) => Math.abs(r[0] - chromes[k][0]) <= 1.5 && Math.abs(r[1] - chromes[k][1]) <= 1.5),
                  `daeepdf ${JSON.stringify(mine)}, Chrome ${JSON.stringify(chromes)}`))
            })
          } })
        }

        {
          // F-26: a wavy decoration is Blink's wave (a cubic a wavelength, sized by its thickness) off the solid line's
          // place, as Chrome sets it, down a column too: along each line, per quarter px, where its blue sits across it
          const cases = {
            underline: 'underline', overline: 'overline', 'line-through': 'line-through', thin: 'underline;text-decoration-thickness:2px',
            'column underline': 'underline;writing-mode:vertical-rl', 'column overline': 'overline;writing-mode:vertical-rl',
            'column line-through': 'line-through;writing-mode:vertical-rl',
            'solid column overline': 'overline;text-decoration-style:solid;writing-mode:vertical-rl',
            'solid column overline, even width': 'overline;text-decoration-style:solid;writing-mode:vertical-rl;font-size:36px',
            'solid column line-through': 'line-through;text-decoration-style:solid;writing-mode:vertical-rl',
          }
          const vertical = name => name.includes('column')
          const slot = (name, i) => vertical(name) ? [40 + (i - 4) * 120, 520] : [20, 40 + i * 115]
          const html = page('@font-face{font-family:T;src:url(font.ttf)}body{margin:0}' +
            'p{position:absolute;margin:0;font:40px T;color:#f00;text-decoration-style:wavy;text-decoration-color:#00f;text-decoration-skip-ink:none;' +
            'text-orientation:upright}</style></head><body>' + Object.entries(cases).map(([name, style], i) =>
              `<p style="left:${slot(name, i)[0]}px;top:${slot(name, i)[1]}px;text-decoration-line:${style}">aaaaa</p>`).join('') + '</body></html>')
          // per case, along its line, the mean position of the blue across it, in CSS px (null where none)
          const traced = ({ w, data }) => {
            const blue = (x, y) => { const o = (y * w + x) * 3; return data[o + 2] > 128 && data[o] < 128 && data[o + 1] < 128 }
            return Object.keys(cases).map((name, i) => {
              const [x0, y0] = slot(name, i), along = vertical(name) ? [y0 - 20, y0 + 240] : [x0 - 20, x0 + 140]
              const across = vertical(name) ? [x0 - 20, x0 + 80] : [y0 - 25, y0 + 70]
              const out = []
              for (let a = along[0] * 4; a < along[1] * 4; a++) {
                let sum = 0, n = 0
                for (let b = across[0] * 4; b < across[1] * 4; b++) if (vertical(name) ? blue(b, a) : blue(a, b)) { sum += b; n++ }
                out.push(n ? (sum / n + 0.5) / 4 : null)
              }
              return out
            })
          }
          pairs.push({ name: 'F-26', html, files: { 'font.ttf': inter }, calls: shot(800), check: (pdf, chrome) => {
            const [ours, theirs] = [traced(at384(pdf)), traced(screenshot(chrome))]
            Object.keys(cases).forEach((name, i) => {
              const [mine, chromes] = [ours[i], theirs[i]]
              const ends = list => [list.findIndex(v => v !== null), list.findLastIndex(v => v !== null)]
              const [[a0, a1], [b0, b1]] = [ends(mine), ends(chromes)]
              const off = mine.map((v, k) => v === null || chromes[k] === null ? 0 : Math.abs(v - chromes[k]))
              const worst = Math.max(...off), at = off.indexOf(worst)
              test(`F-26: ${name}: the line is where Chrome draws it`, () =>
                ok(b1 - b0 > 320 && Math.abs(a0 - b0) <= 1 && Math.abs(a1 - b1) <= 1 && worst <= 0.25,
                  `daeepdf ${a0}-${a1}, Chrome ${b0}-${b1} (quarter px); ${worst.toFixed(2)} px off at ${at / 4}: daeepdf ${mine.slice(at - 2, at + 3).map(v => v?.toFixed(2))}, ` +
                  `Chrome ${chromes.slice(at - 2, at + 3).map(v => v?.toFixed(2))}`))
            })
          } })
        }

        // Each case's <p> (style, inner HTML, ink to read, slack; vertical-rl at 40px by default) in Chrome and daeepdf
        // at 384 dpi, each side's ink within half a px of the other's: Chrome's glyphs land a quarter px off daeepdf's
        const inkLike = (item, cases, fonts = { T: inter }, wave = false) => {
          const files = Object.fromEntries(Object.entries(fonts).map(([family, bytes]) => [`${family}.ttf`, new Uint8Array(bytes)]))
          const slot = i => [30 + i % 6 * 125, 30 + Math.floor(i / 6) * 360]
          const html = page(Object.keys(fonts).map(family => `@font-face{font-family:${family};src:url(${family}.ttf)}`).join('') +
            'body{margin:0}p{position:absolute;margin:0;font:40px T;color:#000;writing-mode:vertical-rl;height:320px}</style></head><body>' +
            Object.values(cases).map(([style, text], i) => `<p style="left:${slot(i)[0]}px;top:${slot(i)[1]}px;${style}">${text}</p>`).join('') + '</body></html>')
          const inks = { dark: ([r, g, b]) => r + g + b < 200, red: ([r, g, b]) => r > 180 && g < 110 && b < 110, blue: ([r, g, b]) => b > 150 && r < 110 && g < 110 }
          const [W, H] = [125 * 4, 350 * 4]
          // per case, a mask of its ink in its slot of an image 4 px a CSS px
          const masks = ({ w, data }) => Object.values(cases).map(([, , kind = 'dark'], i) => {
            const [x0, y0] = slot(i), mask = new Uint8Array(W * H)
            for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
              const o = (((y0 - 10) * 4 + y) * w + (x0 - 30) * 4 + x) * 3
              mask[y * W + x] = inks[kind]([data[o], data[o + 1], data[o + 2]]) ? 1 : 0
            }
            return mask
          })
          // a's first ink with none of b's within `slack` device px, as [x, y] CSS px from the slot's text, or null
          const stray = (a, b, slack = 2) => {
            for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
              if (!a[y * W + x]) continue
              let near = false
              for (let dy = -slack; dy <= slack && !near; dy++) for (let dx = -slack; dx <= slack && !near; dx++) near = !!b[(y + dy) * W + x + dx]
              if (!near) return [x / 4 - 30, y / 4 - 10]
            }
            return null
          }
          pairs.push({ name: item, html, files, calls: wave ? shot(1100) : [media, window(1), toPdf], check: (pdf, chrome) => {
            const [ours, theirs] = [masks(at384(pdf)), masks(wave ? screenshot(chrome) : at384(printed(chrome)))]
            Object.entries(cases).forEach(([name, [, , , slack]], i) => {
              const [mine, chromes] = [ours[i], theirs[i]], [extra, missing] = [stray(mine, chromes, slack), stray(chromes, mine, slack)]
              test(`${item}: ${name}: drawn as Chrome draws it`, () =>
                ok(chromes.some(Boolean) && !extra && !missing, `daeepdf's ink with none of Chrome's near at ${extra}, Chrome's with none of daeepdf's at ${missing}`))
            })
          } })
        }

        // F-27: vertical text turned as Chrome turns it: under text-orientation: mixed, Latin a quarter clockwise and
        // symbols such as × and § upright (UAX #50), all of it under sideways, a turned run's shadow and underline too
        inkLike('F-27', {
          'vertical-rl': ['', 'Hello'], 'vertical-lr': ['writing-mode:vertical-lr', 'Hello'], descenders: ['', 'Hgjy'],
          'upright symbols': ['', 'A×B§C'], sideways: ['text-orientation:sideways', '§×Hi'], mark: ['', 'Aéc'],
          'letter-spacing': ['letter-spacing:6px', 'Hello'], shadow: ['text-shadow:6px 3px #f00', 'Hi', 'red'],
          underline: ['text-decoration:underline #00f', 'gypsy', 'blue'], upright: ['text-orientation:upright', 'Hi'],
        })

        // F-28: writing-mode sideways-rl and sideways-lr: every character turned, clockwise down columns right to left
        // or counter-clockwise up columns left to right, with the decorations, shadows and spacing of the turned line
        const rl = 'writing-mode:sideways-rl', lr = 'writing-mode:sideways-lr'
        inkLike('F-28', {
          'sideways-rl': [rl, 'Hello'], 'sideways-lr': [lr, 'Hello'], 'symbols turned too': [lr, 'A×B§C'],
          'text-orientation has no say': [`${rl};text-orientation:upright`, 'Hi'], 'columns, right to left': [`${rl};height:130px`, 'Hello world'],
          'columns, left to right': [`${lr};height:130px`, 'Hello world'], 'letter-spacing': [`${lr};letter-spacing:6px`, 'Hello'],
          // a shadow is the glyphs' outlines, where Chrome prints hinted glyphs a quarter px off them: one px more
          shadow: [`${lr};text-shadow:6px 3px #f00`, 'Hi', 'red', 3], underline: [`${lr};text-decoration:underline #00f`, 'gypsy', 'blue'],
          'overline and line-through': [`${rl};text-decoration:overline line-through #00f`, 'Hello', 'blue'], descenders: [lr, 'Hgjy'],
          italic: [`${lr};font-style:italic`, 'Hello'],
        })
        inkLike('F-28', {
          'wavy underline, sideways-rl': [`${rl};text-decoration:underline wavy #00f`, 'Hello', 'blue'],
          'wavy underline, sideways-lr': [`${lr};text-decoration:underline wavy #00f`, 'Hello', 'blue'],
        }, undefined, true)

        // F-30: right-to-left text in a column as Chrome's bidi orders it, a stretch of one direction inside a line of
        // the other each its own way. H is T with Hebrew letters drawn as Latin ones (U+05D0 on as a to z, U+05EA as H)
        const latin = 'abcdefghijklmnopqrstuvwxyz'
        const H = withCharacters(font, Object.fromEntries([...latin, 'H'].map((c, i) => [String.fromCharCode(0x5D0 + i), c])))
        const heb = text => [...text].map(c => c === 'H' ? 'ת' : latin.includes(c) ? String.fromCharCode(0x5D0 + latin.indexOf(c)) : c).join('')
        inkLike('F-30', {
          'sideways-lr': [`${lr};font-family:H`, heb('Hello')], 'sideways-rl': [`${rl};font-family:H`, heb('Hello')],
          'turned in vertical-rl': ['font-family:H', heb('Hello')], 'turned in vertical-lr': ['writing-mode:vertical-lr;font-family:H', heb('Hello')],
          'a stretch inside a line': ['font-family:H', `ab${heb('cde')}fg`], 'a stretch inside a sideways-lr line': [`${lr};font-family:H`, `ab${heb('cde')}fg`],
          'digits in a right-to-left line': [`${rl};font-family:H;direction:rtl`, `${heb('abc')} 123`],
          mark: [`${lr};font-family:H`, `${heb('He')}́${heb('l')}`], 'letter-spacing': [`${lr};font-family:H;letter-spacing:6px`, heb('Hello')],
          shadow: [`${lr};font-family:H;text-shadow:6px 3px #f00`, heb('Hello'), 'red'],
          'underline, sideways': [`${rl};font-family:H;text-decoration:underline #00f`, heb('gypsy'), 'blue'],
          'underline down a column': ['font-family:H;text-decoration:underline #00f', heb('gypsy'), 'blue'],
          upright: ['font-family:H;text-orientation:upright', heb('Hello')],
        }, { T: font, H })

        // F-29: text-combine-upright: all sets its text upright in one cell of the column, shaped with the first of
        // hwid, twid and qwid fitting 1.1em (1em under a line), else scaled; C turns digits into n, r and l by them
        const C = withTables(font, { GSUB: widthVariants(font, { hwid: 'n', twid: 'r', qwid: 'l' }) })
        const tcu = (text, style = '') => `A<span style="text-combine-upright:all;${style}">${text}</span>B`
        inkLike('F-29', {
          fits: ['', tcu('12')], scaled: ['', tcu('12345')], hwid: ['font-family:C', tcu('20')], twid: ['font-family:C', tcu('100')],
          qwid: ['font-family:C', tcu('12345')], 'none fits, scaled': ['font-family:C', tcu('123456')],
          'under an underline, 1em': ['font-family:C;text-decoration:underline #00f', tcu('20')],
          'the underline past it': ['font-family:C;text-decoration:underline #00f', tcu('20'), 'blue'],
          'overline and line-through past it': ['text-decoration:overline line-through #00f', tcu('12'), 'blue'],
          'a taller line': ['line-height:90px;text-decoration:underline #00f', tcu('12'), 'blue'],
          'vertical-lr': ['writing-mode:vertical-lr', tcu('12345')], 'a whole paragraph': ['text-combine-upright:all', '12'],
          'a whole paragraph, underlined': ['text-combine-upright:all;line-height:90px;text-decoration:underline #00f', '12', 'blue'],
          shadow: ['', tcu('12', 'text-shadow:3px 2px #f00'), 'red'], 'scaled, shadow': ['text-combine-upright:all;text-shadow:-30px 45px #f00', '12345', 'red'],
          'letter-spacing has no say': ['letter-spacing:6px', tcu('12')], italic: ['font-style:italic', tcu('12')],
          // a sideways line has no cells
          'not in sideways-rl': [rl, tcu('12')],
        }, { T: font, C })

        // F-31: decoration thickness as Blink has it: from-font the font's own, auto a tenth of the size, each floored
        // to whole px, an underline's gap half of it unrounded; authored, rounded first. Only the blue lines compare
        const decoration = (line, size, extra = '') => `writing-mode:horizontal-tb;font-size:${size}px;color:transparent;text-decoration:${line} #00f;${extra}`
        const ff = 'text-decoration-thickness:from-font'
        inkLike('F-31', {
          'from-font underline': [decoration('underline', 40, ff), 'He', 'blue'], 'from-font, its gap unrounded': [decoration('underline', 61, ff), 'He', 'blue'],
          'from-font, 1px at least': [decoration('underline', 12, ff), 'He', 'blue'], 'from-font line-through': [decoration('line-through', 40, ff), 'He', 'blue'],
          'from-font overline': [decoration('overline', 40, ff), 'He', 'blue'],
          'from-font at wght 900': [decoration('underline', 40, `${ff};font-variation-settings:'wght' 900`), 'He', 'blue'],
          'from-font at wght 100': [decoration('underline', 40, `${ff};font-variation-settings:'wght' 100`), 'He', 'blue'],
          'auto, its gap unrounded': [decoration('underline', 45), 'He', 'blue'], 'auto at 49px': [decoration('underline', 49), 'He', 'blue'],
          'authored, rounded first': [decoration('underline', 40, 'text-decoration-thickness:4.4px'), 'He', 'blue'],
          // down a column an underline grows away from the em box
          'from-font down a column': ['text-orientation:upright;color:transparent;text-decoration:underline #00f;' + ff, 'Hello', 'blue'],
          'from-font, sideways': ['writing-mode:sideways-rl;color:transparent;text-decoration:underline #00f;' + ff, 'Hello', 'blue'],
          'down a column, 3px under a taller line': ['text-orientation:upright;line-height:61px;text-decoration:underline #00f;text-decoration-thickness:3px', 'Hello', 'blue'],
          'down a column at 37px, 6px':
            ['text-orientation:upright;font-size:37px;line-height:70px;text-decoration:underline #00f;text-decoration-thickness:6px', 'Hello', 'blue'],
        })

        // F-32: a bidi override (bidi-override, isolate-override, U+202D and U+202E) sets its characters as Chrome's
        // bidi orders them, each piece shaped the way it runs: Latin right to left, Hebrew left to right
        const h = 'writing-mode:horizontal-tb', bdo = (dir, text) => `<bdo dir="${dir}">${text}</bdo>`
        inkLike('F-32', {
          'Latin overridden right to left': [h, bdo('rtl', 'Hello')], 'a block overridden': [`${h};unicode-bidi:bidi-override;direction:rtl`, 'Hi you'],
          'RLO in the text': [h, '\u202EHello\u202C'], 'LRO around Hebrew': [`${h};direction:rtl;font-family:H`, `\u202D${heb('Hello')}\u202C`],
          'isolate-override': [h, '<span style="unicode-bidi:isolate-override;direction:rtl">Hello</span>'],
          'part of a word': [h, `ab${bdo('rtl', 'cde')}fg`], 'with letter-spacing': [`${h};letter-spacing:4px`, bdo('rtl', 'Hello')],
          'underlined, skip-ink': [`${h};text-decoration:underline #00f`, bdo('rtl', 'gypsy'), 'blue'],
          'sideways-rl': [rl, bdo('rtl', 'Hello')], 'turned in vertical-rl': ['', bdo('rtl', 'Hello')],
          'Hebrew left to right, sideways-lr': [`${lr};font-family:H`, bdo('ltr', heb('Hello'))],
          'no override': [h, 'Hello'],
        }, { T: font, H })

        {
          // F-32 in a raster (under a filter): each glyph's columns within a px of Chrome's, as a raster's edges shade
          // differently at daeepdf's resolution and Chrome's
          const html = page('@font-face{font-family:T;src:url(T.ttf)}body{margin:0}' +
            'p{position:absolute;left:30px;top:30px;margin:0;font:40px T;filter:grayscale(1)}</style></head><body><p><bdo dir="rtl">Hello</bdo></p></body></html>')
          const spans = pdf => {
            const { width, height, at } = raster(pdf, ['-r', '384', '-f', '1', '-l', '1', '-x', '0', '-y', '0', '-W', '600', '-H', '400'])
            const inked = x => { for (let y = 0; y < height; y++) if (at(x, y).reduce((a, b) => a + b) < 300) return true; return false }
            const out = []
            for (let x = 0; x < width; x++) if (inked(x)) { const from = x; while (x < width && inked(x)) x++; out.push([from / 4, x / 4]) }
            return out
          }
          pairs.push({ name: 'F-32 raster', html, files: { 'T.ttf': inter }, calls: [media, window(1), toPdf], check: (pdf, chrome) => {
            const [ours, theirs] = [spans(pdf), spans(printed(chrome))]
            test('F-32: overridden text drawn in a raster, each glyph where Chrome draws it', () =>
              ok(ours.length === theirs.length && ours.every(([a, b], i) => Math.abs(a - theirs[i][0]) <= 1 && Math.abs(b - theirs[i][1]) <= 1),
                `daeepdf ${JSON.stringify(ours)}, Chrome ${JSON.stringify(theirs)}`))
          } })
        }

        {
          // Ruby: text where Chrome lays its characters out, spread by ruby-align, at 288 dpi (at 96 the fonts' small
          // glyphs shade a px apart): per band of inked rows (annotation, then base), its runs in CSS px
          const R = (base, rt, style = '') => `<ruby style="${style}">${base}<rt>${rt}</rt></ruby>`
          const cases = {
            'a wider base': R('HHHHHH', 'ab'), 'a wider annotation': R('ab', 'HHHHHHHHHHHH'), 'between words': `x${R('HI', 'aaaaaaaaaaaa')}x`,
            'space-around at a space': R('a b', 'HHHHHHHHHHHH'), center: R('a b', 'HHHHHHHHHHHH', 'ruby-align:center'),
            start: R('a b', 'HHHHHHHHHHHH', 'ruby-align:start'), 'space-between': R('a b c', 'HHHHHHHHHHHH', 'ruby-align:space-between'),
            'one letter': R('a', 'HHHHHH'), 'letter-spaced': R('ab', 'HHHHHHHHHH', 'letter-spacing:3px'),
            'a base in two nodes': R('a<b>b</b> c', 'HHHHHHHHHHHH'), 'two pairs': `<ruby>a<rt>HHHHHH</rt>b<rt>HHHHHH</rt></ruby>`,
            'an annotation spread': R('HHHHHHHHHH', 'a b c'),
          }
          const html = page('@font-face{font-family:T;src:url(font.ttf)}body{margin:0}div{position:absolute;left:20px;font:32px/80px T;white-space:nowrap}</style></head><body>' +
            Object.values(cases).map((c, i) => `<div style="top:${20 + i * 85}px">${c}</div>`).join('') + '</body></html>')
          const inked = pdf => {
            const { width: w, px: d } = raster(pdf, ['-r', '288', '-gray', '-f', '1', '-l', '1'])
            const dark = (x, y) => d[y * w + x] < 140
            return Object.keys(cases).map((_, i) => {
              const y0 = (20 + i * 85) * 3, rows = Array.from({ length: 85 * 3 }, (_, k) => { for (let x = 0; x < w; x++) if (dark(x, y0 + k)) return true; return false })
              const bands = []
              for (let k = 0; k < rows.length;) {
                if (!rows[k]) { k++; continue }
                let e = k
                while (e < rows.length && rows[e]) e++
                const runs = []
                for (let x = 0; x < w; x++) {
                  let any = false
                  for (let y = y0 + k; y < y0 + e && !any; y++) any = dark(x, y)
                  if (any && runs.at(-1)?.[1] === x) runs.at(-1)[1] = x + 1
                  else if (any) runs.push([x, x + 1])
                }
                bands.push(runs.map(([a, b]) => [a / 3, b / 3]))
                k = e
              }
              return bands
            })
          }
          pairs.push({ name: 'Ruby', html, files: { 'font.ttf': inter }, calls: [media, toPdf], check: (pdf, chrome) => {
            const [ours, theirs] = [inked(pdf), inked(printed(chrome))]
            const same = (a, b) => a.length === b.length && a.every((r, k) => Math.abs(r[0] - b[k][0]) <= 1 && Math.abs(r[1] - b[k][1]) <= 1)
            const show = bands => JSON.stringify(bands.map(b => b.map(r => r.map(v => +v.toFixed(1)))))
            Object.keys(cases).forEach((name, i) => test(`Ruby: ${name}: its text is where Chrome draws it`, () =>
              ok(theirs[i].length === 2 && ours[i].length === 2 && ours[i].every((band, k) => same(band, theirs[i][k])), `daeepdf ${show(ours[i])}, Chrome ${show(theirs[i])}`)))
          } })
        }

        // What a reader gets from pdf.render's file against Chrome's print: words with boxes in pt, a page at 96 dpi
        const doc = (css, body) => page(`@font-face{font-family:T;src:url(font.ttf)}body{margin:0;font:16px/24px T}${css}</style></head><body>${body}</body></html>`)
        const vsChrome = (name, html, check, files = { 'font.ttf': inter }) =>
          pairs.push({ name, html, files, pub: true, calls: [media, toPdf], check: (pdf, chrome) => check(pdf, printed(chrome)) })
        const wordBoxes = pdf => [...poppler('pdftotext', ['-bbox', pdf, '-']).toString()
          .matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]*)</g)].map(m => ({ text: m[5], box: m.slice(1, 5).map(Number) }))
        // x only: two producers' fonts give a word's box different heights
        const sameWords = (a, b, tol = 1) => a.length === b.length && a.every((w, i) => w.text === b[i].text && [0, 2].every(k => Math.abs(w.box[k] - b[i].box[k]) <= tol))
        const showWords = ws => ws.map(w => `${w.text} ${w.box.map(v => v.toFixed(1)).join(',')}`).join('; ')
        // words that touch merged into one, as two runs drawn side by side are one word to a reader
        const touching = ws => ws.reduce((out, w) => {
          const last = out.at(-1)
          if (last && Math.abs(w.box[0] - last.box[2]) < 0.5 && Math.abs(w.box[1] - last.box[1]) < 2) { last.text += w.text; last.box[2] = w.box[2] }
          else out.push({ text: w.text, box: [...w.box] })
          return out
        }, [])
        const at96 = pdf => raster(pdf, ['-r', '96', '-f', '1', '-l', '1'])
        // the share of points where Chrome's pixel is more than 60 off daeepdf's and its four neighbors', as a glyph's
        // edge may fall a quarter px apart
        const offNear = (pdf, chrome, at) => {
          const [a, b] = [at96(pdf), at96(chrome)]
          return at.filter(([x, y]) => [[0, 0], [0, -1], [0, 1], [-1, 0], [1, 0]].every(([dx, dy]) => a.at(x + dx, y + dy).some((v, k) => Math.abs(v - b.at(x, y)[k]) > 60)))
        }
        // daeepdf's words (touching ones merged unless `apart`) where Chrome's print has them, Chrome's passing `sane`
        const sameText = (item, name, html, sane = () => true, { files, apart = false } = {}) => vsChrome(item, html, (pdf, chrome) => {
          const read = apart ? wordBoxes : p => touching(wordBoxes(p)), [ours, theirs] = [read(pdf), read(chrome)]
          test(name, () => ok(sane(theirs) && sameWords(ours, theirs), `daeepdf ${showWords(ours)}\nChrome ${showWords(theirs)}`))
        }, files)

        {
          // T-4: text-transform cases text in the text's language, as Chrome does: Turkish i becomes İ
          const text = pdf => poppler('pdftotext', [pdf, '-']).toString().split(/\s*\n\s*/).filter(Boolean).join(' | ')
          vsChrome('T-4', doc('', '<p lang="tr" style="text-transform:uppercase">istanbul</p><p lang="tr" style="text-transform:lowercase">ISPARTA</p>' +
            '<p lang="tr" style="text-transform:capitalize">izmir iskelesi</p><p lang="en_US" style="text-transform:uppercase">bad tag</p>'), (pdf, chrome) => {
            const [ours, theirs] = [text(pdf), text(chrome)]
            test('T-4: text-transform cases text in its language, as Chrome\'s print does', () =>
              ok(ours === theirs && ours.startsWith('İSTANBUL | ısparta | Izmir Iskelesi'), `daeepdf ${ours}\nChrome ${theirs}`))
          })
        }
        // P-9: a right-to-left line of left-to-right letters is set by bidi, so the mark ending it goes on its left
        sameText('P-9', 'P-9: left-to-right words in a right-to-left line print where Chrome\'s print sets them',
          doc('', '<p dir="rtl">Latin text!</p><p dir="rtl">Two words, then (more)?</p>'), theirs => theirs[0]?.text === '!Latin')
        // P-6: font-size-adjust draws glyphs at the adjusted size
        sameText('P-6', 'P-6: font-size-adjust draws glyphs at the size Chrome\'s print gives them',
          doc('', '<p style="font-size-adjust:0.3">Hello wide world</p><p style="font-size-adjust:ex-height 0.7">Larger text</p>'), undefined, { apart: true })
        {
          // T-5: an ellipsis under any white-space, the space before the cut kept; right to left it goes on the left,
          // cutting what overflows there
          const box = 'width:150px;overflow:hidden;text-overflow:ellipsis'
          const cases = {
            pre: `<div style="${box};white-space:pre">pre text that is far too long</div>`,
            wrapping: `<div style="${box}">Averyveryverylongunbrokenword and more</div>`,
            'right to left, Latin': `<div dir="rtl" style="${box};white-space:nowrap">Latin words in a right to left box</div>`,
            'a right-to-left clamp': '<div dir="rtl" style="width:150px;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:1;' +
              'overflow:hidden">Latin words that wrap in a box</div>',
            ...hebrew && {
              'right to left, Hebrew': `<div dir="rtl" style="${box};white-space:nowrap;font-family:H">שלום עולם זה טקסט ארוך מאוד בעברית</div>`,
              'right to left, mixed': `<div dir="rtl" style="${box};white-space:nowrap;font-family:T, H">Words then מילים and more</div>`,
            },
          }
          const files = { 'font.ttf': inter, ...hebrew && { 'he.ttf': readFileSync(HEBREW) } }
          for (const [name, body] of Object.entries(cases)) {
            sameText(`T-5: ${name}`, `T-5: an ellipsis ${name} prints as Chrome's print sets it`, doc('@font-face{font-family:H;src:url(he.ttf)}body{padding-top:40px}', body),
              theirs => theirs.some(w => w.text.includes('…')), { files })
          }
        }
        {
          // P-4: opacity: 0 content is left out, its text and links too, as Chrome's print leaves it; T-3: transparent
          // text stays text, its link too
          const urls = pdf => poppler('pdfinfo', ['-url', pdf]).toString().match(/https?:\S+/g) ?? []
          const cases = {
            'P-4: opacity: 0 content, its link and an absolute child, is left out': '<p>Before</p><div style="position:relative;overflow:hidden">' +
              '<p style="opacity:0">Faded <a href="https://example.com/a">link A</a><span style="position:absolute;left:0;top:0">Abs</span></p></div><p>After</p>',
            'T-3: transparent text stays text, its link with it': '<p>Before</p><p style="color:transparent">Clear ' +
              '<a href="https://example.com/b" style="color:transparent">link B</a></p><p>After</p>',
          }
          for (const [name, body] of Object.entries(cases)) vsChrome(name, doc('', body), (pdf, chrome) => {
            const [ours, theirs] = [pdf, chrome].map(p => ({ words: touching(wordBoxes(p)), urls: urls(p) }))
            test(`${name}, as in Chrome's print`, () => ok(sameWords(ours.words, theirs.words) && ours.urls.join() === theirs.urls.join(),
              `daeepdf ${showWords(ours.words)} ${ours.urls}\nChrome ${showWords(theirs.words)} ${theirs.urls}`))
          })
        }
        {
          // T-6: the text culls a line just under a clip's edge; T-2: and a line-clamp's first hidden line. Off the
          // page's top edge, where pdftotext leaves out a word whose font box reaches past it
          const cases = {
            'T-6: a line just under an overflow clip is left out of the text': '<div style="height:24px;overflow:hidden">Line one<br>Line two</div><p>After</p>',
            'T-2: a line-clamp\'s first hidden line is left out of the text': '<div style="width:200px;display:-webkit-box;-webkit-box-orient:vertical;' +
              '-webkit-line-clamp:2;overflow:hidden">One two three four five six seven eight nine ten eleven twelve thirteen</div><p>After</p>',
          }
          for (const [name, body] of Object.entries(cases)) sameText(name, `${name}, as in Chrome's print`, doc('body{padding-top:40px}', body))
        }
        // T-1: synthesized small capitals copy as typed, set at 0.7 of the size rounded to whole px as Chrome sets them
        sameText('T-1', 'T-1: synthesized small capitals copy as the letters typed, set as wide as Chrome\'s print sets them',
          doc('', '<p style="font-size:24px;font-variant:small-caps">Caps and Small</p><p style="font-variant:all-small-caps">All Small</p>'),
          theirs => theirs.some(w => w.text === 'aps'))
        {
          // T-7: text-align-last justifies a last line, and font-variant-alternates shapes with the style sets and
          // variants @font-feature-values names
          const at = []
          for (let x = 16; x < 300; x += 2) for (let y = 70; y < 260; y += 2) at.push([x, y])
          vsChrome('T-7', doc('@font-feature-values T { @styleset { dis: 2; } @character-variant { tail: 5 1; } }',
            '<p style="width:320px;margin:20px;text-align-last:justify">one two three four five six seven eight nine ten eleven</p>' +
            '<p style="margin:20px;font-size:60px;line-height:80px;font-variant-alternates:styleset(dis)">Il1 Il1</p>' +
            '<p style="margin:20px;font-size:60px;line-height:80px;font-variant-alternates:character-variant(tail)">lll</p>'), (pdf, chrome) => {
            const line = p => wordBoxes(p).filter(w => /^(eleven|ten|nine)$/.test(w.text))
            test('T-7: text-align-last justifies the last line, as in Chrome\'s print', () =>
              ok(sameWords(line(pdf), line(chrome), 1), `daeepdf ${showWords(line(pdf))}\n    Chrome ${showWords(line(chrome))}`))
            test('T-7: font-variant-alternates\' named style sets and variants shape as in Chrome\'s print', () => {
              const off = offNear(pdf, chrome, at)
              ok(off.length <= at.length * 0.01, `${off.length} of ${at.length} differ: ${off.slice(0, 12).join(' ')}`)
            })
          })
        }
        {
          // T-7: text-underline-position by font size, as from-font's moves with Inter's optical size, each offset too;
          // in a column right, an offset moving the line away from the text, and Japanese, whose default is the right
          const rows = [13, 20, 33].flatMap(s => ['under', 'from-font', 'under;text-underline-offset:4px', 'from-font;text-underline-offset:4px'].map(p => [s, p]))
          const cols = [[13, 'right'], [30, 'right'], [30, 'right;text-underline-offset:4px'], [30, 'auto;text-underline-offset:4px'], [20, 'under right'],
            [30, 'auto', 'ja'], [30, 'left', 'ja']]
          const u = p => `<u style="text-underline-position:${p};text-decoration-color:#00f;color:#ddd">xxxx</u>`
          const html = doc('', rows.map(([s, p], i) => `<div style="position:absolute;left:${20 + i % 4 * 110}px;top:${20 + Math.floor(i / 4) * 80}px;` +
            `font-size:${s}px;line-height:${2 * s}px">${u(p)}</div>`).join('') + cols.map(([s, p, lang = 'en'], i) =>
            `<p lang="${lang}" style="position:absolute;margin:0;left:${20 + i * 75}px;top:300px;writing-mode:vertical-rl;font-size:${s}px;line-height:60px;width:60px;height:120px">${u(p)}</p>`).join(''))
          // each case's blue px along a strip across its line: down from a row's top, across a column from its left
          const strips = [
            ...rows.map(([s], i) => Array.from({ length: 4 * s }, (_, k) => [24 + i % 4 * 110, 20 + Math.floor(i / 4) * 80 + k])),
            ...cols.map((_, i) => Array.from({ length: 60 }, (_, k) => [20 + i * 75 + k, 310])),
          ]
          const blue = ([r, g, b]) => b > 200 && r < 80 && g < 80
          const lines = pdf => { const img = at96(pdf); return strips.map(at => at.flatMap((p, k) => blue(img.at(...p)) ? [k] : []).join(',')) }
          const names = [...rows.map(([s, p]) => `${s}px ${p}`), ...cols.map(([s, p, lang = '']) => `column ${s}px ${p} ${lang}`)]
          vsChrome('T-7 underline', html, (pdf, chrome) => {
            const [a, b] = [lines(pdf), lines(chrome)], off = names.flatMap((n, i) => a[i] !== b[i] || !b[i] ? [`${n}: daeepdf ${a[i]}, Chrome ${b[i]}`] : [])
            test('T-7: text-underline-position places an underline as Chrome\'s print does', () => ok(!off.length, off.join('\n    ')))
          })
        }
        {
          // X-5: each glyph's /W width is exact, so letter-spaced text reads whole and a one-glyph word is the glyph's
          // width. A margin above, as pdftotext leaves out a line whose font box reaches past the page's top
          const letters = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'].join(' '), n = letters.split(' ').length
          vsChrome('X-5', doc('', '<div style="margin:20px"><p style="margin:0;font-size:24px;line-height:1.5;letter-spacing:2px">Zoomed text</p>' +
            `<p style="margin:0;font-size:40px;line-height:1.5">${letters}</p></div>`), (pdf, chrome) => {
            const [ours, theirs] = [wordBoxes(pdf), wordBoxes(chrome)]
            test('X-5: letter-spaced "Zoomed text" reads as Chrome\'s print\'s does', () =>
              ok(ours.slice(0, 2).map(w => w.text).join(' ') === 'Zoomed text' && theirs.slice(0, 2).map(w => w.text).join(' ') === 'Zoomed text',
                `daeepdf ${showWords(ours.slice(0, 3))}\n    Chrome ${showWords(theirs.slice(0, 2))}`))
            test('X-5: a glyph\'s box is as wide as Chrome\'s print\'s, to a five-hundredth of a pt', () => {
              const width = w => w.box[2] - w.box[0], [a, b] = [ours.slice(-n), theirs.slice(-n)]
              const off = a.filter((w, k) => w.text !== b[k].text || Math.abs(width(w) - width(b[k])) > 0.002)
              ok(a.length === b.length && !off.length, off.map(w => `${w.text} ${width(w).toFixed(4)} vs ${width(b[a.indexOf(w)]).toFixed(4)}`).join('; '))
            })
          })
        }
        {
          // X-6: a clip culls a glyph by its outline's bounds, as Chrome's print does, not by its advance box from the
          // font's ascent to descent
          const wide = Array.from({ length: 60 }, (_, i) => `<div style="position:absolute;left:${i < 30 ? 20 : 120}px;top:${20 + i % 30 * 30}px;` +
            `width:${30 + i}px;overflow:hidden;white-space:nowrap;font-size:24px;line-height:30px">Wavy${i}</div>`)
          const tall = Array.from({ length: 30 }, (_, i) => `<div style="position:absolute;left:${230 + i % 5 * 75}px;top:${20 + Math.floor(i / 5) * 90}px;` +
            `width:70px;height:${30 + i}px;overflow:hidden;font-size:24px;line-height:30px">Top${i}<br>Jgy${i}</div>`)
          // each box's words, by where they lie in CSS px (a box cut short loses its label), a word by its middle, as
          // the two producers' fonts give its box different heights
          const perBox = ws => ws.reduce((out, w) => {
            const [x, y] = [w.box[0] / 0.75, (w.box[1] + w.box[3]) / 1.5]
            const key = x < 225 ? `wide ${(x < 115 ? 0 : 30) + Math.floor((y - 20) / 30)}` : `tall ${Math.floor((y - 20) / 90) * 5 + Math.floor((x - 225) / 75)}`
            out[key] = [...out[key] ?? [], w.text].sort()
            return out
          }, {})
          vsChrome('X-6', doc('', wide.join('') + tall.join('')), (pdf, chrome) => {
            const [ours, theirs] = [perBox(wordBoxes(pdf)), perBox(wordBoxes(chrome))]
            const keys = [...new Set([...Object.keys(ours), ...Object.keys(theirs)])], off = keys.filter(k => ours[k]?.join(' ') !== theirs[k]?.join(' '))
            test('X-6: a clip culls a glyph by its ink, as Chrome\'s print does', () =>
              ok(keys.length === 90 && !off.length, `${keys.length} boxes; ` + off.map(k => `${k}: daeepdf ${ours[k]}, Chrome ${theirs[k]}`).join('; ')))
          })
        }

        const [ours, ...theirs] = await Promise.all([
          runSuitePage(test, { files: Object.assign({}, ...pairs.map(p => p.files)), timeoutMs: 300000, script: `const out = []
            for (const [html, pub] of ${JSON.stringify(pairs.map(p => [p.html, !!p.pub]))})
              out.push(toB64(pub ? (await D.pdf.render(html)).bytes : await D.renderHTMLtoPDF(html, { size: 'A4' }, { security: null })))
            return out` }),
          ...pairs.map(p => devtools(p.html, p.calls, 120000, p.files).catch(e => { test(`${p.name}: Chrome runs`, () => { throw e }); return null })),
        ])
        if (ours) pairs.forEach((p, i) => {
          if (!theirs[i]) return
          try { p.check(Buffer.from(ours[i], 'base64'), theirs[i]) } catch (e) { test(`${p.name}: pages run`, () => { throw e }) }
        })
      })(),
    ])
  }
}
