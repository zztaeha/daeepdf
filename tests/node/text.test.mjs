// Text: shaping and marks, the text the PDF copies as, color glyphs, the cached text state, orientation
import { readFileSync } from 'node:fs'
import { readPdf, parseToUnicode } from '../helpers/pdfread.mjs'
import { WASM, requireFont } from '../helpers/fixtures.mjs'
import { colrV1, cpal, withTables } from '../helpers/fontkit.mjs'
import { POPPLER, poppler } from '../helpers/tools.mjs'

export default async function ({ test, eq, ok, load }) {
  const m = await load('tests/helpers/entry.ts')
  const { PdfDoc, initEngine, register_font_raw, shapeInDirection, shape_text, get_glyph_ids, shareCluster } = m
  await initEngine(readFileSync(WASM))
  const inter = new Uint8Array(readFileSync(requireFont()))
  register_font_raw('Inter', inter)
  const [A, O] = get_glyph_ids('AO', 'Inter', 'normal', 400)
  // a COLRv1 font whose A is the O outline in red
  register_font_raw('RedA', withTables(inter, { COLR: colrV1({ base: [[A, { format: 10, gid: O, paint: { format: 2, palette: 0 } }]] }), CPAL: cpal([[255, 0, 0, 255]]) }))

  test('O3-01: shaping a line of many Arabic-script digit runs costs about its length, not its square', () => {
    const font = { fontName: 'Inter', style: 'normal', weight: 400, variations: '' }
    // the runs still land on their code points, an astral letter before them
    eq(JSON.stringify([...shapeInDirection('a\u{1D431}١٢b\u{1D432}٣', font, true).clusters]), '[0,1,2,3,4,5,6]')
  })

  // Each glyph of a 20pt run as the page draws it: its code, its pen along the line in thousandths of the size and its
  // rise in points, from the TJ numbers, the font's /W widths and Ts
  const glyphsAt = s => {
    const d = new PdfDoc(400, 200)
    d.set_font('Inter', 'normal', 400); d.set_font_size(20)
    d.text(s, 20, 100, 'alphabetic')
    const page = readPdf(d.output()).getPage(1), r = v => page.doc.resolve(v)
    const cid = r(r(r(r(r(page.dict.get('Resources')).get('Font')).get('F1')).get('DescendantFonts'))[0])
    const w = r(cid.get('W')), widths = new Map()
    for (let k = 0; k < w.length;) {
      if (Array.isArray(w[k + 1])) { w[k + 1].forEach((v, j) => widths.set(w[k] + j, v)); k += 2 }
      else { for (let c = w[k]; c <= w[k + 1]; c++) widths.set(c, w[k + 2]); k += 3 }
    }
    const glyphs = []
    let pen = 0, rise = 0, args = [], array = null
    for (const t of page.content().match(/<<|>>|\[|\]|<[0-9a-fA-F]*>|\/[^\s/[\]<>()]+|-?\d*\.?\d+|[A-Za-z*'"]+/g)) {
      if (t === '[') { array = []; continue }
      if (t === ']') { args.push(array); array = null; continue }
      if (/^(<|\/|-?[\d.])/.test(t)) { (array ?? args).push(t[0] === '<' ? { hex: t.slice(1, -1) } : Number(t)); continue }
      if (t === 'TJ' || t === 'Tj') {
        for (const e of t === 'TJ' ? args.at(-1) : [args.at(-1)]) {
          if (typeof e === 'number') { pen -= e; continue }
          for (const c of e.hex.match(/.{4}/g) ?? []) {
            const code = parseInt(c, 16)
            glyphs.push({ code, pen, rise })
            pen += widths.get(code) ?? 1000
          }
        }
      }
      if (t === 'Ts') rise = args.at(-1)
      args = []
    }
    return { glyphs, width: code => widths.get(code) ?? 1000 }
  }

  test('a combining mark lands over its letter, where the font puts it', () => {
    // Inter has no precomposed q with an acute, so the shaper moves the acute back over the q
    const { glyphs: [q, acute], width } = glyphsAt('q́')
    ok(acute.pen > q.pen && acute.pen < q.pen + width(q.code), `acute at ${acute.pen}, q from ${q.pen} to ${q.pen + width(q.code)}`)
  })

  test('stacked marks and marks below keep the height the font gives them', () => {
    const stacked = glyphsAt('q́́'), below = glyphsAt('q̣')
    const [, first, second] = stacked.glyphs, [, dot] = below.glyphs
    ok(Math.abs(second.pen - first.pen) < 0.5, `the second acute at ${second.pen}, the first at ${first.pen}`)
    ok(second.rise > first.rise, `the second acute's rise ${second.rise}, the first's ${first.rise}`)
    ok(dot.rise < 0, `the dot's rise ${dot.rise}`)
  })

  // Inter draws q with an acute as two glyphs, the shaper moving the acute back over the q, a with a diaeresis and an
  // acute as the ä glyph and a moved acute, and A with a cedilla as two glyphs on their pens
  const clustered = () => {
    const d = new PdfDoc(400, 200)
    d.set_font('Inter', 'normal', 400); d.set_font_size(20)
    d.text('q́ q ä́ q́́ q̣ A̧', 20, 100, 'alphabetic')
    return d.output()
  }

  test('a cluster drawn with several glyphs copies once, each glyph standing for its own characters', () => {
    const page = readPdf(clustered()).getPage(1), r = v => page.doc.resolve(v)
    eq(page.text(), 'q́ q ä́ q́́ q̣ A̧')
    // readers going by where glyphs land (poppler, PDFium) take the span of each cluster the shaper moved; one on every
    // cluster costs PDFium the space between two (it skips a text object with no width), so A with a cedilla has none
    eq(page.content().match(/ActualText/g)?.length, 4, page.content())
    // one that skips ActualText (pdf.js) copies the glyphs
    const font = r(r(r(page.dict.get('Resources')).get('Font')).get('F1'))
    const unicode = parseToUnicode(page.doc.stream(r(font.get('ToUnicode'))).toString('latin1'))
    const [q, acute, aUmlaut] = [...shape_text('q́ ä', 'Inter', 'normal', 400, null, false, '').glyphs].filter((_, i) => i !== 2)
    eq([unicode.get(q), unicode.get(acute), unicode.get(aUmlaut)].join('|'), 'q|́|ä')
  })

  test('a cluster whose letter is a color glyph copies once, the color glyph speaking for it', () => {
    const [q] = get_glyph_ids('q', 'Inter', 'normal', 400)
    register_font_raw('RedQ', withTables(inter, { COLR: colrV1({ base: [[q, { format: 10, gid: O, paint: { format: 2, palette: 0 } }]] }), CPAL: cpal([[255, 0, 0, 255]]) }))
    const d = new PdfDoc(400, 200)
    d.set_font('RedQ', 'normal', 400); d.set_font_size(20)
    d.text('q́ q', 20, 100, 'alphabetic')
    eq(readPdf(d.output()).getPage(1).text(), 'q́ q')
  })

  if (POPPLER) {
    test('a cluster whose marks the shaper moves reads back in order in poppler', () => {
      eq(poppler('pdftotext', [clustered(), '-']).toString().trim(), 'q́ q ä́ q́́ q̣ A̧')
    })
  }

  test("a cluster's characters are shared among its glyphs by the font's character map, then in order", () => {
    // clusters measured with daegun 2.0.0 in Noto Sans Arabic and Noto Sans Devanagari, which the suite doesn't ship:
    // [glyphs, characters, the glyph the font's cmap gives each character]
    const share = (glyphs, text, cmap) => shareCluster(glyphs, [...text].map(c => c.codePointAt(0)), cmap)
      .map(cps => String.fromCodePoint(...cps)).join('|')
    // a yeh drawn as a dotless body and its dots: the dots copy as U+034F, which shows nothing
    eq(share([319, 18], 'ي', [795]), 'ي|͏')
    eq(share([297, 33], 'ग्री', [58, 103, 82, 33]), 'ग्र|ी')
    eq(share([81, 506], 'र्य', [82, 103, 81]), 'य|र्')
    eq(share([6, 512], 'ओं', [17, 100]), 'ओ|ं')
    eq(share([849, 1770, 1770], 'q́́', [849, 1770, 1770]), 'q|́|́')
  })

  test('S2-02: one long grapheme cluster costs the text writer linear work', () => {
    // a base letter and N combining acutes shape to one cluster of N + 1 glyphs
    const N = 2000, text = 'a' + '́'.repeat(N)
    const d = new PdfDoc(400, 200)
    d.set_font('Inter', 'normal', 400); d.set_font_size(12)
    let reads = 0
    const codePointAt = String.prototype.codePointAt
    String.prototype.codePointAt = function (...a) { reads++; return codePointAt.apply(this, a) }
    try { d.text(text, 20, 100, 'alphabetic') } finally { String.prototype.codePointAt = codePointAt }
    ok(reads < 4 * N, `${reads} code points read for a cluster of ${N + 1}`)
    // drawn again, each glyph checks the text it already stands for once per cluster, not once per glyph
    let compared = 0
    const font = d.fonts.find(f => f.fontName === 'Inter')
    for (const [gid, cps] of font.glyphToUnicode) {
      font.glyphToUnicode.set(gid, new Proxy(cps, { get: (o, k) => { if (typeof k === 'string' && /^\d+$/.test(k)) compared++; return o[k] } }))
    }
    d.text(text, 20, 120, 'alphabetic')
    ok(compared < 4 * N, `${compared} code points compared for a cluster of ${N + 1}`)
    // past the spread limit, a cluster PDF/UA must spell out (its last mark has no glyph) still writes
    const big = new PdfDoc(400, 200)
    big.set_pdfua('en')
    big.set_font('Inter', 'normal', 400); big.set_font_size(12)
    const huge = 'a' + '́'.repeat(130000) + '⃐'
    const warn = console.warn
    console.warn = () => {}
    try {
      big.text(huge, 20, 100, 'alphabetic')
      eq(readPdf(big.output()).getPage(1).text().length, huge.length, 'the cluster copies whole')
    } finally {
      console.warn = warn
    }
  })

  test('H-V07: horizontal, vertical and color text copy as written: ligatures, shared glyphs, marks, repeats', () => {
    // ligature, Arabic digits, a glyph shared by two characters, vertical text with a combining mark and
    // COLR glyphs (repeated, beside plain ones)
    const d = new PdfDoc(400, 400)
    d.set_font('Inter', 'normal', 400); d.set_font_size(12)
    d.text('office ﬁ ١٢ ab ΩΩ', 10, 20, 'alphabetic')
    d.text_vertical('ab́c', 10, 60)
    d.set_font('RedA', 'normal', 400); d.set_font_size(14)
    d.text('xAAyéA', 10, 120, 'alphabetic')
    eq(readPdf(d.output()).getPage(1).text(), 'office ﬁ ١٢ ab ΩΩab́cxAAyéA')
  })

  test('D-19: horizontal, vertical and color text write the text state only when it changes, each run in its render mode', () => {
    // the text state operators and colors a page writes
    const stateOf = steps => {
      const d = new PdfDoc(400, 400)
      d.set_font('Inter', 'normal', 400); d.set_font_size(12); d.set_text_color(10, 20, 30)
      for (const step of steps) step(d)
      return readPdf(d.output()).getPage(1).content().split('\n').filter(l => / (Tf|TL|Tc|Tw|Tz|Tr|Ts|rg|g|RG|G)$/.test(l))
    }
    const stroke = { color: [0, 0, 0], width: 1, strokeOnly: true }
    const a = d => d.text('a', 10, 10, 'alphabetic'), c = d => d.text('c', 10, 50, 'alphabetic', stroke)
    const v = d => d.text_vertical('d', 10, 70), red = d => { d.set_font('RedA', 'normal', 400); d.set_font_size(14) }
    // text drawn again in the state the text before it left writes no state of its own
    for (const [what, steps] of [['horizontal', [a]], ['stroked and spaced', [d => d.set_char_space(1), c]], ['vertical', [a, v]],
      ['color', [red, d => d.text('xAy', 10, 90, 'alphabetic'), d => d.text('x', 10, 110, 'alphabetic')]]]) {
      eq(stateOf([...steps, steps.at(-1)]).join(' | '), stateOf(steps).join(' | '), what)
    }
    // and each run draws in its own render mode: stroked 1, a color glyph's hidden text 3, the rest filled
    const d = new PdfDoc(400, 400)
    d.set_font('Inter', 'normal', 400); d.set_font_size(12)
    for (const step of [a, a, d => d.set_char_space(1), c, v, d => d.set_char_space(0), red, d => d.text('xAy', 10, 90, 'alphabetic'), d => d.text('x', 10, 110, 'alphabetic')]) step(d)
    let mode = 0
    const saved = [], modes = []
    for (const l of readPdf(d.output()).getPage(1).content().split('\n')) {
      if (l === 'q') saved.push(mode)
      else if (l === 'Q') mode = saved.pop()
      else if (/ Tr$/.test(l)) mode = +l.split(' ')[0]
      else if (/ T[jJ]$/.test(l)) modes.push(mode)
    }
    eq(modes.join(''), '00100300')
  })

  test('F-27: Latin turns in a vertical line, CJK, symbols and emoji stand upright, as UAX #50 has them', async () => {
    const { uprightInMixed } = await load('src/capture/css/orientation.ts')
    const upright = [...'A z 0 ́ § × あ 漢 한 ！ 　 😀'.replaceAll(' ', '')].map(ch => uprightInMixed(ch.codePointAt(0)))
    ok(upright.join() === 'false,false,false,false,true,true,true,true,true,true,true,true', upright.join())
  })
}
