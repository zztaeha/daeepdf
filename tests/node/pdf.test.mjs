// The PDF writer: numbers, streams, metadata, PDF/A and PDF/UA, form fields, wavy lines, shadows
import { readFileSync } from 'node:fs'
import { allText, readPdf } from '../helpers/pdfread.mjs'
import { WASM, requireFont } from '../helpers/fixtures.mjs'
import { colrV1, cpal, u16, withTables } from '../helpers/fontkit.mjs'
import { verapdf } from '../helpers/tools.mjs'

const square = { tl: { h: 0, v: 0 }, tr: { h: 0, v: 0 }, br: { h: 0, v: 0 }, bl: { h: 0, v: 0 } }

// The alpha a page's fills stack to at (x, y), y down: each fill's /ca over every rect or path it covers
// (nonzero, or even-odd for f*), a path taken as the polygon of its on-curve points; clips are not applied
function stackedAlpha(pdf, x, y) {
  const text = Buffer.from(pdf).toString('latin1')
  const ca = new Map([...text.matchAll(/\/(GS\d+) << \/Type \/ExtGState \/ca ([\d.]+)/g)].map(m => [m[1], +m[2]]))
  const page = readPdf(pdf).getPage(1), H = page.doc.resolve(page.dict.get('MediaBox'))[3], Y = H - y
  let alpha = 1, clear = 1, rects = [], poly = []
  const close = () => {
    let odd = false
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i], [xj, yj] = poly[j]
      if ((yi > Y) !== (yj > Y) && x < (xj - xi) * (Y - yi) / (yj - yi) + xi) odd = !odd
    }
    if (poly.length > 2) rects.push(odd)
    poly = []
  }
  for (const m of page.content().matchAll(/\/(GS\d+) gs|(-?[\d.]+) (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) re|(-?[\d.]+) (-?[\d.]+) [mlc]\b|\bh\b|\b(f\*|f|n)(?=\s|$)/g)) {
    if (m[1]) { alpha = ca.get(m[1]); continue }
    if (m[2]) { const [rx, ry, rw, rh] = m.slice(2, 6).map(Number); rects.push(x >= rx && x <= rx + rw && Y >= Math.min(ry, ry + rh) && Y <= Math.max(ry, ry + rh)); continue }
    if (m[6]) { if (m[0].endsWith('m')) close(); poly.push([+m[6], +m[7]]); continue }
    close()
    if (!m[8]) continue
    const inside = rects.filter(Boolean).length
    if (m[8] === 'f' ? inside > 0 : m[8] === 'f*' && inside % 2) clear *= 1 - alpha
    rects = []
  }
  return 1 - clear
}

export default async function ({ test, eq, ok, load }) {
  const { PdfDoc, applyToPDF, initEngine, register_font_raw, get_glyph_ids } = await load('tests/helpers/entry.ts')
  const utils = await load('src/writer/utils.ts')
  await initEngine(readFileSync(WASM))
  const inter = new Uint8Array(readFileSync(requireFont()))
  register_font_raw('Inter', inter)
  const [A, O] = get_glyph_ids('AO', 'Inter', 'normal', 400)
  const latin1 = bytes => Buffer.from(bytes).toString('latin1')

  // Numbers and strings
  test('D-13: every PDF number writer turns non-finite values to 0 and keeps huge ones out of exponent form', async () => {
    const colr = await load('src/writer/colr.ts'), resources = await load('src/writer/resources.ts')
    const odd = [NaN, Infinity, -Infinity, -1e22, 3.8e22]
    eq(odd.map(colr.num).join(' '), '0 0 0 -1000000000000000 1000000000000000')
    eq(odd.map(colr.coord).join(' '), '0 0 0 -1000000000000000 1000000000000000')
    eq(odd.map(utils.hpf).join(' '), '0 0 0 -1000000000000000 1000000000000000')
    eq(utils.bboxToPdf([NaN, 1e22, 1.5, -2]), '[0 1000000000000000 1.5 -2]')
    eq(utils.encodeColor(NaN, Infinity, 255, false), '0 0 1 rg')
    const fn = resources.buildFunction([[0, 0, 0, 0, 1], [0.5, 0, 0, 0, 1], [1e22, 0, 0, 0, 1], [1, 0, 0, 0, 1]], s => [s[1]])
    ok(fn.includes('/Bounds [0.5 1000000000000000]'), fn)
    eq([colr.num(12.3456789), colr.coord(12.3456789), utils.hpf(12.3456789), utils.hpf(-0.0001), colr.coord(-0.001)].join(' '), '12.345679 12.35 12.346 0 0')
    // nor does a document take one in through a line width, a path, an alpha or a font size
    const d = new PdfDoc(200, 200)
    d.set_line_width(NaN); d.line(10, 10, 50, 50)
    d.rect(NaN, 10, 50, NaN)
    d.set_alpha(NaN); d.rect(0, 0, 10, 10)
    d.set_font('Inter', 'normal', 400); d.set_font_size(1e22); d.text('x', 10, 10, 'alphabetic')
    const hit = allText(d.output()).match(/(?:^|[\s[(<])(NaN|-?Infinity|[\d.]+e[+-]\d+)(?=[\s\]>)]|$)/m)
    ok(!hit, `emitted a non-number token: ${hit?.[1]}`)
  })

  test('encodeColor writes a gray as g or G, any other color as rg', () => {
    eq(utils.encodeColor(255, 255, 255, false), '1 g')
    eq(utils.encodeColor(0, 0, 0, true), '0 G')
    eq(utils.encodeColor(255, 0, 0, false), '1 0 0 rg')
  })

  test('H-V05: colors always take three decimals, so a COLR v0 layer matches the text color beside it', () => {
    eq(utils.encodeColor(200, 100, 50, false), '0.784 0.392 0.196 rg')
    eq(utils.encodeColor(17, 17, 17, true), '0.067 G')
  })

  test('H-08: an opacity outside [0, 1] reaches the ExtGState clamped', () => {
    const d = new PdfDoc(100, 100)
    d.set_alpha(-0.5, 'Multiply'); d.rect(0, 0, 10, 10)
    d.set_alpha(1.5, 'Screen'); d.rect(0, 0, 10, 10)
    const states = [...latin1(d.output()).matchAll(/\/GS\d+ << \/Type \/ExtGState \/ca (\S+) \/CA (\S+) \/BM \/(\w+)/g)].map(m => m.slice(1).join(' '))
    eq(states.join(', '), '0 0 Multiply, 1 1 Screen')
  })

  test('S3-03 guard: bytesToHex writes every byte as two lowercase hex digits', () => {
    const all = Uint8Array.from({ length: 256 }, (_, i) => i)
    eq(utils.bytesToHex(all), Buffer.from(all).toString('hex'))
    eq(utils.bytesToHex(new Uint8Array(0)), '')
  })

  // The file and its streams
  test('the header is %PDF-2.0', () => {
    for (const security of [false, true]) {
      const d = new PdfDoc(200, 200)
      if (security) d.set_security('', 'owner', 0xFFFFFFFC)
      d.rect(0, 0, 10, 10)
      ok(latin1(d.output()).startsWith('%PDF-2.0\n'), security ? 'encrypted' : 'plain')
    }
  })

  test('H-16: every stream\'s /Length is the bytes that follow it', () => {
    // each stream's /Length (the last before its stream keyword), checked against where endstream starts
    const lengths = bytes => {
      const s = latin1(bytes)
      const starts = [...s.matchAll(/>>\s*stream\n/g)].map(m => m.index + m[0].length)
      eq(starts.length, s.split('endstream').length - 1, 'stream keywords')
      return starts.filter(at => !s.startsWith('\nendstream', at + +/\/Length (\d+)/.exec(s.slice(s.lastIndexOf('/Length ', at)))[1]))
    }
    // a font and its two maps, an image with a soft mask, a JPEG with an ICC profile, a gradient's soft mask,
    // COLR mesh shading and form, a field appearance, page content and the object stream
    const sweep = { format: 10, gid: O, paint: { format: 8, line: { stops: [[0, 0, 1], [1, 1, 1]] }, center: [300, 300], start: 0, end: 360 } }
    register_font_raw('Sweep', withTables(inter, { COLR: colrV1({ base: [[A, sweep]] }), CPAL: cpal([[255, 0, 0, 255], [0, 0, 255, 255]]) }))
    const icc = Buffer.alloc(200, 7); icc.writeUInt32BE(200, 0); icc.write('RGB ', 16, 'ascii')
    const app2 = Buffer.concat([Buffer.from('ICC_PROFILE\0', 'ascii'), Buffer.from([1, 1]), icc])
    const jpeg = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE2, ...u16(app2.length + 2)]), app2, Buffer.from([0xFF, 0xC0, 0, 17, 8, 0, 4, 0, 4, 3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1])])
    const d = new PdfDoc(300, 300)
    d.set_security('', 'owner', -4)
    d.set_font('Inter', 'normal', 400); d.set_font_size(12); d.text('Hi', 10, 20, 'alphabetic')
    d.draw_image(d.embed_raw_image({ width: 2, height: 2, colorSpace: 'DeviceRGB', data: new Uint8Array(12).fill(9), smask: new Uint8Array(4).fill(128) }), 10, 30, 20, 20)
    d.draw_image(d.embed_image(new Uint8Array(jpeg)), 40, 30, 20, 20)
    d.fill_with_gradient(d.add_gradient(0, 90, new Float64Array([0, 255, 0, 0, 255, 1, 0, 0, 255, 0])), 70, 30, 40, 40)
    d.add_form_field(10, 80, 100, 20, 'Tx', 'f', 'Inter', 'normal', 400, 12, [0, 0, 0], 'v', undefined, undefined)
    d.set_font('Sweep', 'normal', 400); d.set_font_size(30); d.text('A', 10, 150, 'alphabetic')
    const enc = d.output(), text = latin1(enc)
    for (const k of ['/Length1 ', '/ICCBased', '/SMask', '/CS /DeviceGray', '/ShadingType 6', '/Subtype /Form', '/ObjStm']) ok(text.includes(k), k)
    eq(lengths(enc).join(' | '), '')
    // PDF/A's output intent profile and XMP metadata
    const a = new PdfDoc(100, 100)
    a.set_pdfa('en'); a.set_font('Inter', 'normal', 400); a.set_font_size(12); a.text('Hi', 10, 20, 'alphabetic')
    const pdfa = a.output()
    ok(/\/Subtype \/XML/.test(latin1(pdfa)), 'XMP metadata')
    eq(lengths(pdfa).join(' | '), '')
  })

  test('O3-30: past 65,535 objects queued for object streams, every one still resolves to its own', () => {
    // the xref stream gives a member's index in two bytes
    const d = new PdfDoc(100, 100)
    d.set_page(1)
    const oids = Array.from({ length: 70_000 }, (_, i) => d.queueForObjStm(`<< /N ${i} >>`))
    const doc = readPdf(d.output()).doc
    const wrong = oids.filter((oid, i) => doc.get(oid)?.get('N') !== i)
    eq(`${wrong.length} wrong`, '0 wrong', wrong.slice(0, 2).map(oid => `object ${oid} reads /N ${doc.get(oid)?.get('N')}`).join(', '))
  })

  test('D-V05: a color or font is written once, follows q and Q, and is set again on a new page and in a field\'s appearance', () => {
    const d = new PdfDoc(300, 300)
    d.set_font('Inter', 'normal', 400); d.set_font_size(12)
    d.set_fill_color(255, 0, 0); d.save_graphics_state(); d.set_fill_color(0, 0, 255); d.restore_graphics_state()
    d.set_fill_color(0, 0, 255); d.set_fill_color(0, 0, 255)
    d.text('a', 10, 20, 'alphabetic')
    d.add_form_field(10, 40, 100, 20, 'Tx', 'f', 'Inter', 'normal', 400, 12, [0, 0, 0], 'v', undefined, undefined)
    d.text('b', 10, 80, 'alphabetic')
    d.set_page(2); d.text('c', 10, 20, 'alphabetic'); d.set_page(1); d.text('d', 10, 100, 'alphabetic')
    const doc = readPdf(d.output()), r = doc.doc
    const ops = p => doc.getPage(p).content().split('\n').filter(l => /( Tf| rg| g|^q|^Q)$/.test(l)).join(' | ')
    eq(ops(1), '1 0 0 rg | q | 0 0 1 rg | Q | 0 0 1 rg | /F1 12 Tf | 0 g | /F1 12 Tf | 0 g')
    eq(ops(2), '/F1 12 Tf | 0 g')
    const widget = r.resolve(r.resolve(doc.getPage(1).dict.get('Annots'))[0])
    ok(/\/F1 12 Tf/.test(r.stream(r.resolve(r.resolve(widget.get('AP')).get('N'))).toString('latin1')), 'the appearance sets its own font')
  })

  test('B2-V06: the writer strokes solid where a dash array is all zero as written', () => {
    const d = new PdfDoc(100, 100)
    for (const dash of [[0], [0, 0], [0.0001, 0.0002], [0, 2]]) d.set_line_dash(dash)
    eq(JSON.stringify(readPdf(d.output()).getPage(1).content().match(/\[[^\]]*\] 0 d/g)), JSON.stringify(['[] 0 d', '[] 0 d', '[] 0 d', '[0 2] 0 d']))
  })

  test('S-N09: a wavy line draws the bumps over the page, and a page\'s worth at most under any transform', () => {
    // the line Chrome lays out for two letters at its letter-spacing ceiling: 49,152 pt in waves of 5.25 pt (Blink's
    // 7px), cut to the line by a clip, the wave's start just after it
    const wave = 5.25, A4 = [595.28, 841.89]
    const wavy = (x1, x2) => ({ type: 'line', page: 1, x1, y1: 100, x2, y2: 100, width: 0.6, color: [0, 0, 0], lineStyle: 'wavy' })
    const under = (matrix, cmd) => [{ type: 'transform-push', page: 1, matrix }, cmd, { type: 'transform-pop', page: 1 }]
    const draw = cmds => {
      const pdf = applyToPDF(cmds, { config: { size: 'A4' }, security: null })
      const ops = readPdf(pdf).getPage(1).content().split('\n')
      return { kb: pdf.length / 1024, start: ops.find((l, i) => / m$/.test(l) && ops[i - 1] === 'W n'), cubics: ops.filter(l => / c$/.test(l)) }
    }
    const long = draw([wavy(20, 20 + 49152)])
    ok(long.cubics.length < 1000 && long.kb < 20, `${long.cubics.length} cubics, ${long.kb.toFixed(0)} KB`)
    // the bumps it draws are the ones a line ending inside the page has, in the same places
    const short = draw([wavy(20, 560)])
    eq(short.cubics.length, Math.ceil(540 / wave) + 1)
    eq(long.cubics.slice(0, short.cubics.length).join('\n'), short.cubics.join('\n'))
    ok(+long.cubics.at(-1).split(' ').at(-3) >= A4[0], 'the drawn part stops short of the page edge')
    // moved 10,000 pt left, the bumps from x = 10,000 on are the ones over the page
    const moved = draw(under([1, 0, 0, 1, -10000, 0], wavy(20, 20 + 49152)))
    const [x0] = moved.start.split(' ').map(Number), x1 = +moved.cubics.at(-1).split(' ').at(-3)
    ok(x0 <= 10000 && x0 > 10000 - 2 * wave && x1 >= 10000 + A4[0] && moved.cubics.length <= A4[0] / wave + 4, `${moved.cubics.length} cubics from ${x0} to ${x1}`)
    // scaled to a thousandth, the whole line is over the page: at most twice the waves the page's sides hold
    const scaled = draw(under([0.001, 0, 0, 0.001, 0, 0], wavy(20, 20 + 49152)))
    ok(scaled.cubics.length <= 2 * (A4[0] + A4[1]) / wave + 1, `${scaled.cubics.length} cubics`)
  })

  test('the file is PDF 2.0, which defines AES-256, with no extension declared for it', () => {
    const d = new PdfDoc(200, 200)
    d.set_security('', 'owner', 0xFFFFFFFC)
    d.rect(0, 0, 10, 10)
    eq(readPdf(d.output()).catalogEntry('Extensions'), undefined)
  })

  // PDF/A and PDF/UA
  const pdfa = (() => {
    const d = new PdfDoc(300, 300)
    d.set_pdfa('en-GB')
    d.set_font('Inter', 'normal', 400); d.set_font_size(12)
    d.text('PDF/A content', 20, 50, 'alphabetic')
    return d.output()
  })()
  const s = allText(pdfa)

  // PDF/A-4 has no level A, B or U; only its F and E variants name one
  test('the writer claims no conformance level', () => ok(!/pdfaid:conformance/.test(s), 'no pdfaid:conformance'))

  const rect = [{ type: 'rect', page: 1, x: 0, y: 0, w: 10, h: 10, fill: [0, 0, 0] }]

  test('the document information is in XMP alone, as PDF/A-4 has no Info dictionary', () => {
    const meta = { title: 'T', author: 'A', subject: 'S', keywords: ['k1', 'k2'], creator: 'C' }
    const out = latin1(applyToPDF(rect, { config: { size: 'A4' }, pdfA: true, metadata: meta }))
    const xmp = out.match(/<x:xmpmeta[\s\S]*?<\/x:xmpmeta>/)?.[0] ?? ''
    for (const tag of ['dc:title', 'dc:creator', 'dc:description', 'pdf:Keywords', 'xmp:CreatorTool']) ok(xmp.includes('<' + tag + '>'), tag)
    ok(xmp.includes('k1, k2'), 'keywords joined')
    ok(/<xmp:CreateDate>\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00</.test(xmp), 'a creation date')
    ok(!/\/Info \d+ 0 R/.test(out) && !/\/Producer \(/.test(out), 'no Info dictionary')
    ok(/\/Info \d+ 0 R/.test(latin1(applyToPDF(rect, { config: { size: 'A4' }, security: null }))), 'a plain file keeps one')
  })

  test('O3-31: metadata holding characters XML 1.0 can\'t leaves them out of the XMP packet, which stays well-formed', () => {
    // a NUL, a vertical tab, an escape, U+FFFF and a unit separator; tab, LF and CR are XML characters
    const odd = 'A\u0000B\u000BC\u001BD\uFFFFE\u001F\tF\nG\rH'
    const metadata = { title: `Title ${odd}`, author: `Author ${odd}`, subject: `Subject ${odd}`, keywords: [`k ${odd}`], creator: `Tool ${odd}`, language: 'en' }
    // one tagged paragraph
    const text = [{ type: 'text', page: 1, text: 'Hello', x: 50, y: 50, font: 'Inter', style: 'normal', weight: 400, size: 12, color: [0, 0, 0], maxWidth: 100, mcid: 0, structTag: 'P' }]
    const files = {}, xmp = {}
    for (const mode of ['pdfA', 'pdfUA']) {
      const root = { tag: 'Root', kids: [{ tag: 'P', kids: [{ page: 1, mcid: 0 }] }] }
      const bytes = applyToPDF(text, { config: { size: 'A4' }, metadata, security: null, [mode]: true }, undefined, root)
      xmp[mode] = /<\?xpacket begin[\s\S]*?<\?xpacket end="w"\?>/.exec(Buffer.from(bytes).toString('utf8'))[0]
      files[`o331${mode}`] = Buffer.from(bytes).toString('base64')
    }
    // per packet the characters XML 1.0 forbids, whether the title kept every other one, and veraPDF's verdicts
    const got = Object.entries(xmp).map(([mode, packet]) => `${mode} ${[...packet.matchAll(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g)].length} forbidden`)
    got.push(`title ${xmp.pdfA.includes('<rdf:li xml:lang="x-default">Title ABCDE\tF\nG\rH</rdf:li>') ? 'kept' : 'changed'}`)
    const v = verapdf('4', { o331pdfA: files.o331pdfA }), ua = verapdf('ua2', { o331pdfUA: files.o331pdfUA })
    if (v) got.push(`veraPDF ${JSON.stringify({ ...v, ...ua })}`)
    eq(got.join(' | '), ['pdfA 0 forbidden', 'pdfUA 0 forbidden', 'title kept', ...v ? ['veraPDF {"o331pdfA":"PASS","o331pdfUA":"PASS"}'] : []].join(' | '))
  })

  // Form fields
  // the capture skips a text field when no font is registered at all, so the writer never names one it can't embed
  test('B-01: the writer takes no text or choice field without a font', () => {
    const d = new PdfDoc(300, 300)
    for (const [type, options] of [['Tx', undefined], ['Ch', ['a', 'b']]]) {
      let threw = false
      try { d.add_form_field(10, 10, 120, 20, type, 'n', '', '', 400, 12, [0, 0, 0], 'a', undefined, options) } catch { threw = true }
      ok(threw, `a ${type} field without a font was written`)
    }
  })

  test('S-13: same-named fields get unique names, 10,000 of them too', () => {
    const d = new PdfDoc(300, 300)
    const add = name => d.add_form_field(10, 10, 20, 20, 'Btn', name, '', '', 400, 0, [0, 0, 0], undefined, false, undefined)
    for (const name of ['q', 'q', 'q_2', 'q']) add(name)
    for (let i = 0; i < 10000; i++) add('a')
    const names = d.pageAnnots[0].map(a => a.fieldName)
    eq(names.slice(0, 4).join(','), 'q,q_2,q_2_2,q_3')
    eq(names.at(-1), 'a_10000')
    eq(new Set(names).size, names.length)
  })

  test('B-24: a textarea appearance wraps at the field width and stops at its height', () => {
    // the glyph count of each line an appearance draws
    const lines = value => {
      const d = new PdfDoc(400, 400)
      d.add_form_field(10, 10, 150, 64, 'Tx', 't', 'Inter', 'normal', 400, 9, [0, 0, 0], value, undefined, undefined, { flags: 1 << 12 })
      return d.pageAnnots[0][0].fieldApOn.split('BT').slice(1).map(b => [...b.matchAll(/<([0-9a-f]+)>/g)].reduce((n, m) => n + m[1].length / 4, 0))
    }
    const text = 'This is a long paragraph that certainly wraps inside the text area in Chrome because it is far wider than the field.'
    const para = lines(text)
    ok(para.length > 2, `${para.length} line(s) for a paragraph three fields wide`)
    eq(para.reduce((a, b) => a + b, 0), text.length, 'every character drawn once')
    ok(lines('W'.repeat(60)).length > 1, 'a word wider than the field was not broken')
    eq(lines('one\ntwo').join(','), '3,3')
    const tall = lines(Array(40).fill(text).join(' '))
    ok(tall.length <= 7, `${tall.length} lines drawn in a box seven lines tall`)
  })

  test('S2-05: a textarea wraps measuring each word once, and finds a long word\'s break in log steps', async () => {
    const { wrapLines } = await load('src/writer/index.ts')
    // a monospace face one unit a character, counting the characters measured
    let measured = 0
    const measure = str => { measured += str.length; return str.length }
    eq(JSON.stringify(wrapLines('the quick brown fox jumps over', 10, 9, measure)), '["the quick ","brown fox ","jumps over"]')
    // a value that fits on one line (a tiny font, or a box 60,000px wide)
    const words = 'abcd '.repeat(4000)
    measured = 0
    eq(wrapLines(words, 1e9, 3, measure).join(''), words)
    ok(measured < 4 * words.length, `${measured} characters measured to wrap ${words.length}`)
    // one word three boxes wide breaks twice
    measured = 0
    eq(wrapLines('x'.repeat(20000), 7000, 9, measure).map(l => l.length).join(), '7000,7000,6000')
    ok(measured < 40 * 20000, `${measured} characters measured to break a word of 20,000`)
    // a word longer than the lines left stops at the last one
    eq(wrapLines('x'.repeat(100), 7, 3, measure).map(l => l.length).join(), '7,7,7')
    eq(JSON.stringify(wrapLines('', 7, 3, measure)), '[""]')
  })

  // Shadows
  const { emitShadows } = await load('src/draw/shadows.ts')
  test('D2-V03: a blurred box-shadow falls off as the replay\'s Gaussian does, and an inset one covers the box past its offset', () => {
    const shadow = (sh, opacity) => {
      const d = new PdfDoc(400, 300)
      emitShadows(d, [{ x: 0, y: 0, color: [0, 0, 0, 255], inset: false, ...sh }], 50, 50, 150, 75, square, opacity)
      return d.output()
    }
    // box-shadow: 0 0 20px #000, sigma 10px: Chrome +0/+2/+5/+10/+20px 0.48/0.40/0.29/0.14/0.004, the replay 0.45
    // at +2px
    const phi = z => 1 / (1 + Math.exp(-1.702 * z))
    const px = 0.75, outer = shadow({ blur: 20 * px })
    for (const d of [0.5, 2, 5, 10, 15, 25]) {
      const got = stackedAlpha(outer, 200 + d * px, 87.5), want = phi(-d / 10)
      ok(Math.abs(got - want) <= 0.09, `+${d}px right of the card: alpha ${got.toFixed(3)}, the Gaussian ${want.toFixed(3)}`)
    }
    ok(Math.abs(stackedAlpha(shadow({ blur: 20 * px }, 0.5), 200.5, 87.5) - 0.25) <= 0.05, 'the element\'s opacity halves the shadow')
    // inset 10px 10px 0 #000: the box past its offset copy, an L along the top and left
    const inset = shadow({ x: 10 * px, y: 10 * px, blur: 0, inset: true })
    eq([[55, 87.5], [120, 53], [120, 87.5], [195, 120]].map(([x, y]) => stackedAlpha(inset, x, y).toFixed(2)).join(), '1.00,1.00,0.00,0.00')
    // inset 0 0 20px #000 mirrors the outer falloff inside the box
    const blurred = shadow({ blur: 20 * px, inset: true })
    for (const d of [0.5, 5, 10, 25]) {
      const got = stackedAlpha(blurred, 200 - d * px, 87.5), want = phi(-d / 10)
      ok(Math.abs(got - want) <= 0.09, `${d}px inside the card: alpha ${got.toFixed(3)}, the Gaussian ${want.toFixed(3)}`)
    }
  })

  test('S-N07: one document draws a bounded number of shadow steps', async () => {
    const css = await load('src/capture/css/css.ts')
    const d = new PdfDoc(600, 800)
    let ops = 0
    for (const m of ['rect', 'rounded_rect', 'border_ring']) {
      const drawn = d[m].bind(d)
      d[m] = (...a) => { ops++; return drawn(...a) }
    }
    // 32 layers of 45 steps on 100 boxes: 144,000 steps unbounded
    const shadows = css.parseCSSBoxShadow(Array.from({ length: 32 }, (_, j) => `rgba(0, 0, 0, 0.${10 + j % 80}) ${j % 7}px ${j % 5}px 120px 0px`).join(', '))
    for (let i = 0; i < 100; i++) emitShadows(d, shadows, 10, 10, 20, 20, square)
    ok(ops <= 50_000 + 100 * 32, `${ops} shadow paths`)
  })
}
