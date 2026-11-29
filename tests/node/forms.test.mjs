// A form field's font: what a viewer can type with it, where its glyphs run out, and what a flat field keeps
import { readFileSync } from 'node:fs'
import { readPdf, parseToUnicode } from '../helpers/pdfread.mjs'
import { WASM, requireFont, requireCjkFont } from '../helpers/fixtures.mjs'

export default async function ({ test, eq, load }) {
  const m = await load('tests/helpers/entry.ts')
  const { PdfDoc, initEngine, register_font_raw } = m
  await initEngine(readFileSync(WASM))
  register_font_raw('Inter', new Uint8Array(readFileSync(requireFont())))

  const withField = (name, value) => {
    const d = new PdfDoc(300, 300)
    d.rect(0, 0, 10, 10)
    d.add_form_field(10, 10, 120, 20, 'Tx', name,
                     'Inter', 'normal', 400, 12, [0, 0, 0],
                     value, undefined, undefined)
    return d
  }

  // X-8: what a viewer finds for a character typed into a field: the CID the field's /DA font's ToUnicode gives it, and
  // whether the font's program draws that CID (its CIDToGIDMap entry, where it has one)
  const drawnInField = (bytes, chars) => {
    const pdf = readPdf(bytes), r = pdf.doc
    const widget = r.resolve(pdf.getPage(1).dict.get('Annots')).map(a => r.resolve(a)).find(a => a.has('DA'))
    const id = /\/(\S+) [\d.]+ Tf/.exec(r.resolve(widget.get('DA')).str.toString('latin1'))[1]
    const t0 = r.resolve(r.resolve(r.resolve(r.resolve(pdf.catalogEntry('AcroForm')).get('DR')).get('Font')).get(id))
    const cids = new Map([...parseToUnicode(r.stream(r.resolve(t0.get('ToUnicode'))).toString('latin1'))].map(([cid, s]) => [s, cid]))
    const cidFont = r.resolve(r.resolve(t0.get('DescendantFonts'))[0]), map = cidFont.has('CIDToGIDMap') && r.stream(r.resolve(cidFont.get('CIDToGIDMap')))
    return [...chars].filter(ch => { const cid = cids.get(ch); return cid !== undefined && (!map || map.readUInt16BE(cid * 2) !== 0) }).join('')
  }
  const TYPED = 'Typed by pdf.js ÄÉßŁ€'

  test('X-8: a fillable field\'s font draws characters the document never used, so typing shows them', () => {
    const d = withField('who', 'Anna')
    eq(drawnInField(d.output(), TYPED), TYPED)
    eq(d.report.warnings.length, 0, JSON.stringify(d.report.warnings))
  })

  const cjk = (() => { try { return requireCjkFont() } catch { return null } })()
  if (cjk) test('X-8: a field\'s font past 4,096 glyphs carries Latin whole and warns, leaving out the rest', () => {
    register_font_raw('Han', new Uint8Array(readFileSync(cjk)))
    const d = new PdfDoc(300, 300)
    d.add_form_field(10, 10, 120, 20, 'Tx', 'who', 'Han', 'normal', 400, 12, [0, 0, 0], 'Anna', undefined, undefined)
    // Source Han Sans has no Ł
    eq(drawnInField(d.output(), `${TYPED}漢`), TYPED.replace('Ł', ''))
    eq(d.report.warnings.map(w => w.code).join(), 'limit-reached')
  })

  test('X-8: a flat field draws in the page, its font keeping only what it shows', () => {
    const d = new PdfDoc(300, 300)
    d.add_form_field(10, 10, 120, 20, 'Tx', 'who', 'Inter', 'normal', 400, 12, [0, 0, 0], 'Anna', undefined, undefined, { flat: true })
    const page = readPdf(d.output()).getPage(1), r = page.doc
    const [t0] = [...r.resolve(r.resolve(page.dict.get('Resources')).get('Font')).values()].map(f => r.resolve(f))
    eq([...parseToUnicode(r.stream(r.resolve(t0.get('ToUnicode'))).toString('latin1')).values()].sort().join(''), 'Aan')
  })
}
