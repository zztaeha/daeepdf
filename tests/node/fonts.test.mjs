// Fonts: font loading, embedded programs and CIDFonts, outlines and their budgets, color glyphs
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { allText, readPdf } from '../helpers/pdfread.mjs'
import { WASM, requireFont } from '../helpers/fixtures.mjs'
import { colrV1, cpal, palettePng, staticCff2, tablesOf, u16, u32, withTables } from '../helpers/fontkit.mjs'

const i16 = v => u16(v & 0xFFFF)
const u24 = v => [v >> 16 & 255, v >> 8 & 255, v & 255]
const int32 = v => [29, ...u32(v)]
// a CFF INDEX, its offsets four bytes wide
const cffIndex = items => {
  if (!items.length) return [0, 0]
  const offsets = [1]
  for (const it of items) offsets.push(offsets.at(-1) + it.length)
  return [...u16(items.length), 4, ...offsets.flatMap(u32), ...items.flat()]
}
const RED = [255, 0, 0, 255], BLUE = [0, 0, 255, 255]

// In a worker (see inWorker): draws `text` in each font on one page and reports what the page shows
if (!isMainThread && workerData?.fonts) {
  const { load } = await import('../helpers/load.mjs')
  const { PdfDoc, initEngine, register_font_raw } = await load('tests/helpers/entry.ts')
  await initEngine(readFileSync(WASM))
  workerData.fonts.forEach((font, i) => register_font_raw(`W${i}`, font))
  const d = new PdfDoc(400, 200)
  workerData.fonts.forEach((_, i) => { d.set_font(`W${i}`, 'normal', 400); d.set_font_size(24); d.text(workerData.text, 20, 100, 'alphabetic') })
  const page = readPdf(d.output()).getPage(1)
  parentPort.postMessage({ drawn: / Do\b/.test(page.content()), text: page.text() })
}

// A runaway draw ends a worker with a heap limit and a deadline, not the suite
const inWorker = (fonts, text) => new Promise(resolve => {
  const w = new Worker(new URL(import.meta.url), { workerData: { fonts, text }, resourceLimits: { maxOldGenerationSizeMb: 256 } })
  const timer = setTimeout(() => { w.terminate(); resolve({ error: 'timed out' }) }, 20000)
  w.on('message', msg => { clearTimeout(timer); w.terminate(); resolve(msg) })
  w.on('error', e => { clearTimeout(timer); resolve({ error: e.code ?? e.message }) })
})
// what a worker's page shows, or how the worker ended
const shown = r => r.error ?? `${r.drawn ? 'drawn' : 'blank'} ${r.text}`

// COLRv1 with one base glyph: a chain of n PaintComposite nodes whose source and backdrop both
// point at the next node, ending in a solid; n + 1 nodes in the file, 2^n paths through them
function sharedChain(gid, n, mode, leafAlpha) {
  const paints = []
  for (let i = 0; i < n; i++) paints.push(32, ...u24(8), mode, ...u24(8))
  paints.push(2, ...u16(0), ...u16(Math.round(leafAlpha * 16384)))
  const baseList = [...u32(1), ...u16(gid), ...u32(10), ...paints]
  return [...u16(1), ...u16(0), ...u32(0), ...u32(0), ...u16(0), ...u32(34), ...u32(0), ...u32(0), ...u32(0), ...u32(0), ...baseList]
}

// A COLR table whose glyph `gid` is one linear gradient from (0, 0) to (1, 0) in font units, its color
// line `stops` long, so over the glyph's box it repeats (extend 1) thousands of times
function longGradient(gid, stops) {
  const line = [1, ...u16(stops)]
  for (let i = 0; i < stops; i++) line.push(...u16(Math.round(i / (stops - 1) * 16384)), ...u16(0), ...u16(16384))
  const paint = [4, ...u24(16), ...u16(0), ...u16(0), ...u16(1), ...u16(0), ...u16(0), ...u16(1), ...line]
  const baseList = [...u32(1), ...u16(gid), ...u32(10), ...paint]
  return [...u16(1), ...u16(0), ...u32(0), ...u32(0), ...u16(0), ...u32(34), ...u32(0), ...u32(0), ...u32(0), ...u32(0), ...baseList]
}

// A CFF table whose glyph `target` moves, calls global subr 10 and draws a line, where subr k
// calls subr k-1 `calls` times; extra[k] is appended to subr k's code
function subrTower(numGlyphs, target, calls, extra = {}) {
  const gsubrs = [[...(extra[0] ?? []), 11]]
  for (let k = 1; k <= 10; k++) gsubrs.push([...Array.from({ length: calls }, () => [k - 1 - 107 + 139, 29]).flat(), ...(extra[k] ?? []), 11])
  const cs = Array.from({ length: numGlyphs }, (_, g) => g === target ? [139, 139, 21, 10 - 107 + 139, 29, 139 + 100, 139, 5, 14] : [14])
  const head = [1, 0, 4, 4], names = cffIndex([[84]]), strings = [0, 0], global = cffIndex(gsubrs), charStrings = cffIndex(cs)
  const priv = [139, 20]
  const topDict = (csAt, privAt) => cffIndex([[...int32(csAt), 17, ...int32(priv.length), ...int32(privAt), 18]])
  const csAt = head.length + names.length + topDict(0, 0).length + strings.length + global.length
  return [...head, ...names, ...topDict(csAt, csAt + charStrings.length), ...strings, ...global, ...charStrings, ...priv]
}

// glyf data: a triangle, and a composite of one copy of each glyph in `parts`
const BOX = [...i16(0), ...i16(0), ...i16(100), ...i16(100)]
const triangle = [...i16(1), ...BOX, ...u16(2), ...u16(0), 1, 1, 1, ...i16(0), ...i16(100), ...i16(-50), ...i16(0), ...i16(100), ...i16(-100)]
const composite = parts => [...i16(-1), ...BOX, ...parts.flatMap((g, k) => [...u16(0x0002 | (k < parts.length - 1 ? 0x0020 : 0)), ...u16(g), 0, 0])]

// sbix with one strike at `ppem` holding images (gid -> PNG bytes)
function sbixStrike(numGlyphs, ppem, images) {
  const data = Array.from({ length: numGlyphs }, (_, g) => images.has(g) ? [...u16(0), ...u16(0), ...Buffer.from('png '), ...images.get(g)] : [])
  const offsets = []
  let at = 4 + (numGlyphs + 1) * 4
  for (let g = 0; g <= numGlyphs; g++) { offsets.push(at); if (g < numGlyphs) at += data[g].length }
  return [...u16(1), ...u16(1), ...u32(1), ...u32(12), ...u16(ppem), ...u16(72), ...offsets.flatMap(u32), ...data.flat()]
}

// A wasm module of the engine's shape: arg_buffer answers 1024, or 0 (no room) past 100 bytes, and open traps
function trappingEngine() {
  const name = str => [str.length, ...Buffer.from(str)]
  const section = (id, body) => [id, body.length, ...body]
  // local.get 0, i32.const 100, i32.gt_u, if (result i32) i32.const 0 else i32.const 1024 end
  const argBuffer = [0, 0x20, 0, 0x41, 0xe4, 0, 0x4b, 0x04, 0x7f, 0x41, 0, 0x05, 0x41, 0x80, 0x08, 0x0b, 0x0b]
  return new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    ...section(1, [2, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 0, 1, 0x7f]),
    ...section(3, [2, 0, 1]),
    ...section(5, [1, 0, 1]),
    ...section(7, [3, ...name('memory'), 2, 0, ...name('arg_buffer'), 0, 0, ...name('open'), 0, 1]),
    // open: unreachable
    ...section(10, [2, argBuffer.length, ...argBuffer, 3, 0, 0x00, 0x0b])])
}

// A copy of the engine binding of the test's own: load() shares one, which another suite may have started first
const freshBinding = async () => import(`data:text/javascript;base64,${Buffer.from((await build({
  entryPoints: [new URL('../../src/daegun/index.ts', import.meta.url).pathname], bundle: true, write: false, format: 'esm', logLevel: 'error',
})).outputFiles[0].text).toString('base64')}`)

// Each font program embedded on page 1, as [stream key, decoded bytes]
function fontPrograms(bytes) {
  const pdf = readPdf(bytes), at = v => pdf.doc.resolve(v)
  const fonts = at(at(pdf.pages[0].get('Resources')).get('Font'))
  return [...fonts.values()].flatMap(ref => {
    const descriptor = at(at(at(at(ref).get('DescendantFonts'))[0]).get('FontDescriptor'))
    return ['FontFile2', 'FontFile3'].filter(k => descriptor.get(k)).map(k => [k, new Uint8Array(pdf.doc.stream(at(descriptor.get(k))))])
  })
}

export default async function ({ test, eq, ok, load }) {
  // loaded here, as a worker running this file must not start veraPDF
  const { verapdf } = await import('../helpers/tools.mjs')
  const wasm = readFileSync(WASM)
  const inter = new Uint8Array(readFileSync(requireFont()))
  const json = JSON.stringify

  // The font loader (src/daegun/fonts.ts), over an engine of its own whose opens and closes are counted
  {
    const calls = { open: 0, close: 0 }
    let memory
    const instantiate = WebAssembly.instantiate
    WebAssembly.instantiate = async (...args) => {
      const r = await instantiate(...args)
      const x = r.instance.exports
      memory = x.memory
      const exports = { ...x, open: () => { calls.open++; return x.open() }, close: () => { calls.close++; return x.close() } }
      return { module: r.module, instance: { exports } }
    }
    let E
    try {
      E = await load('tests/helpers/font-loader.ts')
      await E.initEngine(wasm)
    } finally {
      WebAssembly.instantiate = instantiate
    }
    const served = { 'a.ttf': inter, 'copy.ttf': inter.slice(), 'b.woff2': Uint8Array.from([0x77, 0x4F, 0x46, 0x32, 0, 0, 0, 0]), 'c.bin': Uint8Array.from([1, 2]) }
    const fetched = []
    const fetch = globalThis.fetch
    globalThis.fetch = async path => { fetched.push(path); return new Response(served[path]) }
    const error = async entry => { try { await E.loadAndRegisterFont(entry); return null } catch (e) { return e.message?.match(/is (WOFF2|an unrecognized format)\./)?.[1] } }
    const since = start => ({ open: calls.open - start.open, close: calls.close - start.close })
    // each measurement on its own, so one that throws fails its test and not the rest
    const r = {}
    const step = async (key, fn) => { try { r[key] = await fn() } catch (e) { r[key] = { error: String(e) } } }
    try {
      await step('sameBytes', async () => {
        for (let i = 0; i < 5; i++) await E.loadAndRegisterFont({ path: 'a.ttf', name: 'Hdr' })
        return since({ open: 0, close: 0 })
      })
      await step('copy', async () => {
        await E.loadAndRegisterFont({ path: 'copy.ttf', name: 'Hdr' })
        return [since({ open: 0, close: 0 }), E.list_registered_fonts().filter(f => f.startsWith('hdr:'))]
      })
      await step('shared', async () => {
        const start = { ...calls }
        const names = Array.from({ length: 32 }, (_, i) => ({ path: 'a.ttf', name: `s1/f${i}` }))
        for (const entry of names) await E.loadAndRegisterFont(entry)
        const shared = since(start)
        E.releaseFonts(names.slice(1))
        const held = since(start)
        E.releaseFonts(names.slice(0, 1))
        return [shared, held, since(start), E.list_registered_fonts('s1/')]
      })
      await step('fetched', async () => {
        await E.loadAndRegisterFont({ path: 'a.ttf', name: 's2/f' })
        return fetched.filter(p => p === 'a.ttf').length
      })
      // export after export opens and closes its fonts: a closed font's engine slot is taken again, so once the
      // heap has settled the engine stops growing
      await step('cycled', async () => {
        let before = 0
        for (let i = 0; i < 2000; i++) {
          if (i === 500) before = memory.buffer.byteLength
          const entry = { path: 'a.ttf', name: `s3/f${i}` }
          await E.loadAndRegisterFont(entry)
          E.releaseFonts([entry])
        }
        return memory.buffer.byteLength - before
      })
      await step('formats', async () => [await error({ path: 'b.woff2', name: 'W' }), await error({ path: 'c.bin', name: 'J' })])
    } finally {
      globalThis.fetch = fetch
    }
    test('O-12: the same font file registered again keeps the face it opened; other bytes still replace it', () =>
      eq(json([r.sameBytes, r.copy]), json([{ open: 1, close: 0 }, [{ open: 2, close: 1 }, ['hdr:normal']]])))
    test('S-N06: families over one font file share one engine font, closed once the last is released', () =>
      eq(json(r.shared), json([{ open: 1, close: 0 }, { open: 1, close: 0 }, { open: 1, close: 1 }, []])))
    test('S-N06: a released font file is fetched again by the next export', () => eq(json(r.fetched), '2'))
    test('S-N06: exports that open and close their fonts stop growing engine memory', () => eq(json(r.cycled), '0'))
    test('O-38: a font\'s signature tells WOFF2 from a format it doesn\'t know', () =>
      eq(json(r.formats), json(['WOFF2', 'an unrecognized format'])))
  }

  test('S3-08: an argument buffer the engine has no room for is null, and later calls still answer', async () => {
    const x = (await WebAssembly.instantiate(wasm, {})).instance.exports
    eq(x.arg_buffer(2 ** 31), 0)
    ok(x.arg_buffer(16) > 0, 'arg_buffer after')
    eq(x.out_len(), 0)
  })
  test('S3-08: arguments the engine has no room for are refused, and a trap drops the engine so the next initEngine starts afresh', async () => {
    const g = await freshBinding()
    await g.default(trappingEngine())
    let refused = null, trapped = null
    try { g.register_font_raw('Big', new Uint8Array(200)) } catch (e) { refused = e }
    ok(/no room for 208 bytes/.test(refused?.message), String(refused))
    try { g.register_font_raw('Trap', new Uint8Array(16)) } catch (e) { trapped = e }
    ok(trapped instanceof WebAssembly.RuntimeError, String(trapped))
    await g.default(wasm)
    g.register_font_raw('Inter', inter)
    ok(g.measure_string_width('Hi', 'Inter', 'normal', 400, 0, 10) > 0, 'a font registers and measures on the new instance')
    eq(g.list_registered_fonts().join(), 'inter:normal')
  })

  // The shared engine, as the writer uses it
  const { PdfDoc, Outlines, applyToPDF, initEngine, register_font_raw, get_glyph_ids } = await load('tests/helpers/entry.ts')
  const { cffOutlines } = await load('src/writer/outlines.ts')
  const { familyList } = await load('src/capture/fonts.ts')
  const colr = await load('src/writer/colr.ts')
  await initEngine(wasm)
  register_font_raw('Inter', inter)
  const table = tag => tablesOf(inter).find(([t]) => t === tag)[1]
  const numGlyphs = table('maxp')[4] << 8 | table('maxp')[5]
  const [A, B, H, I, O] = get_glyph_ids('ABHIO', 'Inter', 'normal', 400)
  let fonts = 0
  const register = bytes => { const name = `F${++fonts}`; register_font_raw(name, bytes); return name }
  const colorFont = (spec, colors) => register(withTables(inter, { COLR: colrV1(spec), CPAL: cpal(colors) }))
  register_font_raw('Cff2', staticCff2(inter, { [H]: [150, 0, 1200, 1490], [I]: [150, 0, 300, 1490] }))
  // `text` in `font` at 24pt, and what the document and its page hold
  const draw = (font, text) => {
    const d = new PdfDoc(400, 200)
    d.set_font(font, 'normal', 400); d.set_font_size(24)
    d.text(text, 20, 100, 'alphabetic')
    const bytes = d.output(), page = readPdf(bytes).getPage(1), res = d.colrRes
    return { d, raw: Buffer.from(bytes).toString('latin1'), content: page.content(), art: page.forms().join('\n'), text: page.text(),
      held: `forms ${res.forms.length} gstates ${res.gstates.length} shadings ${res.shadings.length}` }
  }

  // Embedded programs
  test('the same face drawn twice embeds once', () => {
    const d = new PdfDoc(300, 300)
    d.set_font('Inter', 'normal', 400); d.set_font_size(12); d.text('a', 10, 10, 'alphabetic')
    d.set_font('Inter', 'normal', 400); d.set_font_size(12); d.text('b', 10, 30, 'alphabetic')
    eq((allText(d.output()).match(/\/FontFile2/g) ?? []).length, 1, 'one embed for one face used twice')
  })

  test('D2-10: embedded TrueType and CFF2-as-CFF programs keep only the PDF tables, each checksum balanced', () => {
    const sum = b => { let t = 0; for (let o = 0; o < b.length; o += 4) t = (t + (((b[o] ?? 0) << 24 | (b[o + 1] ?? 0) << 16 | (b[o + 2] ?? 0) << 8 | (b[o + 3] ?? 0)) >>> 0)) >>> 0; return t }
    for (const [name, tags] of [['Inter', 'OS/2,glyf,head,hhea,hmtx,loca,maxp,post'], ['Cff2', 'CFF ,OS/2,cmap,head,hhea,hmtx,maxp,name,post']]) {
      const d = new PdfDoc(300, 300)
      d.set_font(name, 'normal', 400); d.set_font_size(12); d.text('HIH', 20, 50, 'alphabetic')
      const [[, bytes]] = fontPrograms(d.output()), v = new DataView(bytes.buffer, bytes.byteOffset), tables = tablesOf(bytes)
      eq(tables.map(([t]) => t).join(), tags, name)
      ok(tables.every(([t, data], i) => v.getUint32(12 + i * 16 + 4) === (t === 'head' ? sum(data) - v.getUint32(v.getUint32(12 + i * 16 + 8) + 8) >>> 0 : sum(data))), `${name}: a record checksum`)
      eq(sum(bytes), 0xB1B0AFBA, `${name}: the file checksum`)
    }
  })

  // each page font as 'Encoding: Type0 BaseFont | CIDFont Subtype BaseFont', the subset tag left out
  const fontNames = bytes => {
    const page = readPdf(bytes).getPage(1), r = page.doc, name = n => n.name.replace(/^[A-Z]{6}\+/, '')
    return [...r.resolve(r.resolve(page.dict.get('Resources')).get('Font')).values()].map(ref => {
      const t0 = r.resolve(ref), cid = r.resolve(r.resolve(t0.get('DescendantFonts'))[0])
      return `${t0.get('Encoding').name}: ${name(t0.get('BaseFont'))} | ${cid.get('Subtype').name} ${name(cid.get('BaseFont'))}`
    }).sort()
  }

  test('O2-05: a CFF font\'s Type0 /BaseFont names its CMap after the CIDFont\'s (ISO 32000-2 9.7.6.1)', () => {
    const d = new PdfDoc(300, 300)
    d.set_font('Cff2', 'normal', 400); d.set_font_size(12)
    d.text('HI', 20, 50, 'alphabetic'); d.text_vertical('HI', 100, 50)
    d.set_font('Inter', 'normal', 400); d.text('HI', 20, 100, 'alphabetic')
    const names = fontNames(d.output())
    eq(names.map(n => n.split(' | ')[1].split(' ')[0]).sort().join(), 'CIDFontType0,CIDFontType0,CIDFontType2')
    for (const n of names) {
      const [encoding, type0, subtype, ps] = n.match(/^(\S+): (\S+) \| (\S+) (\S+)$/).slice(1)
      eq(type0, subtype === 'CIDFontType0' ? `${ps}-${encoding}` : ps, n)
    }
  })

  // each page font's encoding and its CIDFont as `key` reads it
  const cidFonts = (bytes, key) => {
    const page = readPdf(bytes).getPage(1), r = page.doc
    return [...r.resolve(r.resolve(page.dict.get('Resources')).get('Font')).values()].map(ref => {
      const t0 = r.resolve(ref), cid = r.resolve(r.resolve(t0.get('DescendantFonts'))[0])
      return [t0.get('Encoding').name, key(cid, r)]
    })
  }

  test('O2-09: one writer makes a font\'s CIDFont and Type0 pair, horizontal or vertical', () => {
    // both modes keep their own metrics and CMap
    const d = new PdfDoc(300, 300)
    d.set_font('Inter', 'normal', 400); d.set_font_size(12)
    d.text('HI', 20, 50, 'alphabetic'); d.text_vertical('HI', 100, 50)
    const modes = cidFonts(d.output(), cid => ['W', 'W2', 'DW2', 'DW', 'CIDToGIDMap'].filter(k => cid.has(k)).join(',')).map(e => e.join(' ')).sort()
    eq(modes.join(' | '), 'Identity-H W,DW,CIDToGIDMap | Identity-V W,W2,DW2,DW,CIDToGIDMap')
  })

  test('O3-11: a vertical CIDFont carries the program\'s widths, so vertical text passes PDF/A-4 in TrueType and CFF', () => {
    const files = {}, got = []
    for (const [name, font] of [['o311ttf', 'Inter'], ['o311cff', 'Cff2']]) {
      const d = new PdfDoc(300, 300)
      d.set_pdfa()
      d.set_font(font, 'normal', 400); d.set_font_size(12)
      d.text('HI', 20, 50, 'alphabetic'); d.text_vertical('HI', 100, 50)
      const bytes = d.output()
      // each mode's /W: the vertical CIDFont's as the horizontal one's, which are the program's
      const widths = Object.fromEntries(cidFonts(bytes, (cid, r) => json(r.resolve(cid.get('W')) ?? null)))
      got.push(`${name} vertical /W ${widths['Identity-V'] === widths['Identity-H'] ? 'as horizontal' : widths['Identity-V']}`)
      files[name] = Buffer.from(bytes).toString('base64')
    }
    const v = verapdf('4', files)
    if (v) got.push(`veraPDF ${json(v)}`)
    eq(got.join(' | '), ['o311ttf vertical /W as horizontal', 'o311cff vertical /W as horizontal', ...v ? ['veraPDF {"o311ttf":"PASS","o311cff":"PASS"}'] : []].join(' | '))
  })

  // Choosing a face
  // as Chrome serializes a computed font-family: the apostrophe is part of the name
  test('H-24: a font-family list splits at commas outside quotes, and its quotes come off', () =>
    eq(familyList(`"Foo Bar", "O'Brien Sans", serif`).join('|'), "Foo Bar|O'Brien Sans|serif"))

  // Outlines
  // CFF charstrings: operators past 99 are escaped (12 n), numbers in their shortest Type 2 form, 16.16 for a fraction
  const op = (...ops) => ops.flatMap(o => o >= 100 ? [12, o - 100] : [o])
  const n = v => Number.isInteger(v) && v >= -107 && v <= 107 ? [v + 139] : v === Math.trunc(v) ? [28, v >> 8 & 255, v & 255] : [255, ...new Uint8Array(Int32Array.of(Math.round(v * 65536)).buffer).reverse()]
  const cs = (...parts) => parts.flatMap(p => Array.isArray(p) ? p : n(p))
  const RMOVE = op(21), RLINE = op(5), END = op(14)

  // The CFF reader draws what FreeType, Chrome's CFF rasterizer, draws. A real operand from its scientific form, as
  // nibbles, and a FontMatrix of it
  const real = sci => {
    const nibs = []
    for (let i = 0; i < sci.length; i++) {
      if (sci.startsWith('E-', i)) { nibs.push(12); i++ } else nibs.push(sci[i] === '.' ? 10 : sci[i] === 'E' ? 11 : sci[i] === '-' ? 14 : +sci[i])
    }
    nibs.push(15)
    if (nibs.length % 2) nibs.push(15)
    return [30, ...nibs.flatMap((v, i) => i % 2 ? [] : [v << 4 | nibs[i + 1]])]
  }
  const matrix = scale => [...[scale, '0', '0', scale, '0', '0'].flatMap(v => v === '0' ? [139] : real(v)), 12, 7]
  // a CFF whose blocks follow its Top DICT in order; `top` gets their offsets, and its int32 offsets keep its size
  const cffOf = (top, blocks) => {
    const head = [1, 0, 4, 1], names = cffIndex([[84]]), rest = [...cffIndex([]), ...cffIndex([])]
    let at = head.length + names.length + cffIndex([top(blocks.map(() => 0))]).length + rest.length
    const offs = blocks.map(b => { const o = at; at += b.length; return o })
    const bytes = new Uint8Array([...head, ...names, ...cffIndex([top(offs)]), ...rest, ...blocks.flat()])
    return cffOutlines(new DataView(bytes.buffer), 1000)
  }
  const square = cs(0, 0, RMOVE, 1000, 0, RLINE, 0, 1000, RLINE, END)
  // glyph 1 in a CID-keyed font of one FD: ROS, FDArray, FDSelect and CharStrings, the Private DICT empty
  const cid = (topMatrix, fdMatrix) => cffOf(([fdArray, fdSelect, charStrings]) => [
    ...int32(391), ...int32(392), ...int32(0), 12, 30, ...(topMatrix ? matrix(topMatrix) : []),
    ...int32(fdArray), 12, 36, ...int32(fdSelect), 12, 37, ...int32(charStrings), 17,
  ], [cffIndex([[...(fdMatrix ? matrix(fdMatrix) : []), ...int32(0), ...int32(0), 18]]), [0, 0, 0], cffIndex([cs(END), square])])(1)
  const placed = size => [{ start: [0, 0], segs: [[size, 0], [size, size]] }]
  for (const [name, top, fd, size] of [
    ['an FD matrix alone', null, '1E-3', 1000],
    ['an FD matrix under an identity Top DICT matrix', '1', '1E-3', 1000],
    ['an FD matrix half the Top DICT\'s', '1E-3', '5E-4', 500],
    ['the Top DICT\'s matrix, the FD stating none', '1E-3', null, 1000],
  ]) test(`D2-08: a CID-keyed glyph placed by ${name}, as FreeType places it`, () => eq(json(cid(top, fd)), json(placed(size))))

  // A name-keyed font's accented glyph: endchar's four arguments draw the base and the accent by their StandardEncoding
  // codes, found through the charset, the accent moved by (adx, ady)
  const base = cs(0, 0, RMOVE, 100, 0, RLINE, 0, 100, RLINE, END), grave = cs(10, 10, RMOVE, 20, 0, RLINE, END)
  const named = (charset, glyphs) => cffOf(([charsetAt, charStrings]) => [...int32(charsetAt), 15, ...int32(charStrings), 17, ...int32(0), ...int32(0), 18],
    [charset, cffIndex(glyphs)])
  const accented = json([{ start: [0, 0], segs: [[100, 0], [100, 100]] }, { start: [60, 310], segs: [[80, 310]] }])
  // charset format 0: A is SID 34, grave 124, the accented glyph a custom 391
  test('D2-08: seac in endchar draws its base and accent, as FreeType does', () =>
    eq(json(named([0, 0, 34, 0, 124, 1, 135], [cs(END), base, grave, cs(500, 50, 300, 65, 193, END)])(3)), accented))
  test('D2-08: seac finds its glyphs through a range charset', () =>
    eq(json(named([1, 0, 124, 0, 0, 34, 0, 1, 135, 0], [cs(END), grave, base, cs(50, 300, 65, 193, END)])(3)), accented))
  test('D2-08: a seac naming a glyph the font lacks draws nothing', () =>
    eq(json(named([0, 0, 34, 1, 135], [cs(END), base, cs(50, 300, 65, 193, END)])(2)), '[]'))

  test('S-N15: outlines are read as CFF only, where blend and vsindex are reserved operators that clear the stack', () => {
    // a Top DICT naming a vstore of 65,535 regions, and glyph 1 running 2,000 blends before its moveto
    const charStrings = cffIndex([[14], [...Array(2000).fill([139, 16]).flat(), 10 + 139, 20 + 139, 21, 14]])
    const regions = [...u16(1), ...u16(1), ...u16(0), ...u16(16384), ...u16(16384)]
    const store = [...u16(1), ...u32(12), ...u16(1), ...u32(12 + regions.length), ...regions, ...u16(0), ...u16(0), ...u16(65535), ...new Array(131070).fill(0)]
    const head = [1, 0, 4, 4], names = cffIndex([[84]]), strings = [0, 0], global = cffIndex([]), priv = [139, 20]
    const top = (csAt, privAt, vsAt) => cffIndex([[...int32(csAt), 17, ...int32(priv.length), ...int32(privAt), 18, ...int32(vsAt), 24]])
    const csAt = head.length + names.length + top(0, 0, 0).length + strings.length + global.length, privAt = csAt + charStrings.length
    const cff = new Uint8Array([...head, ...names, ...top(csAt, privAt, privAt + priv.length), ...strings, ...global, ...charStrings, ...priv, 0, 0, ...store])
    eq(json(cffOutlines(new DataView(cff.buffer), 1000)(1)), '[{"start":[10,20],"segs":[]}]')
  })

  // The suite font with its outlines replaced by `glyphs` (gid -> glyf data, long loca), and `extra` tables
  const VAR = ['gvar', 'fvar', 'avar', 'HVAR', 'MVAR', 'STAT', 'cvt ', 'fpgm', 'prep', 'gasp']
  const withGlyphs = (glyphs, extra = {}) => {
    const glyf = [], loca = []
    for (let g = 0; g < numGlyphs; g++) { loca.push(...u32(glyf.length)); glyf.push(...(glyphs[g] ?? [])); while (glyf.length % 4) glyf.push(0) }
    loca.push(...u32(glyf.length))
    const head = new Uint8Array(table('head')); head[50] = 0; head[51] = 1
    return withTables(inter, { glyf, loca, head, ...extra }, VAR)
  }
  const outlinesOf = (bytes, face, work) => { const name = register(bytes); return Outlines.load({ id: name, fontName: name, style: 'normal', weight: 400, variations: '' }, face, work) }

  test('S-06: glyph outlines stop at a work budget instead of expanding composites and subroutines', () => {
    const face = { numGlyphs, upem: 2048, coords: () => [] }
    // gid 1 a triangle and gid g (2..levels+1) `copies` copies of gid g-1
    const tower = (copies, levels) => withGlyphs(Object.fromEntries([[1, triangle], ...Array.from({ length: levels }, (_, k) => [k + 2, composite(Array(copies).fill(k + 1))])]))
    const cffFont = (calls, extra) => {
      const bytes = withTables(inter, { 'CFF ': subrTower(numGlyphs, B, calls, extra) }, ['glyf', 'loca', ...VAR])
      bytes.set([0x4F, 0x54, 0x54, 0x4F])
      return bytes
    }
    // 5^8 = 390625 copies of a triangle from a few hundred bytes of glyphs
    ok(outlinesOf(tower(5, 8), face).get(9) === null, 'a composite of 390625 copies resolved')
    eq(outlinesOf(tower(3, 8), face).get(9)?.length, 6561, 'a deep composite within the budget')
    // 6^10 subroutine runs drawing one line
    ok(outlinesOf(cffFont(6), face).get(B) === null, 'a charstring running 6^10 subroutines resolved')
    eq(json(outlinesOf(cffFont(2), face).get(B)), '[{"start":[0,0],"segs":[[100,0]]}]', 'a charstring within the budget')
    // past the argument stack's limit (513 in CFF2, 48 in CFF) every roll moves the whole stack
    const dups = Array.from({ length: 40 }, () => [12, 27]).flat()
    const rolls = Array.from({ length: 40 }, () => [28, 0x7D, 0x00, 140, 12, 30]).flat()
    ok(outlinesOf(cffFont(3, { 1: [140, ...dups], 2: rolls }), face).get(B) === null, 'a charstring growing its stack past the limit resolved')
  })

  // COLR glyph A: one PaintGlyph per gid, filled at `alpha`, in PaintColrLayers of up to 255
  const layered = (gids, alpha) => {
    const groups = []
    for (let at = 0; at < gids.length; at += 255) groups.push({ format: 1, first: at, count: Math.min(255, gids.length - at) })
    return { COLR: colrV1({ base: [[A, { format: 1, first: gids.length, count: groups.length }]],
      layers: [...gids.map(gid => ({ format: 10, gid, paint: { format: 2, palette: 0, alpha } })), ...groups] }), CPAL: cpal([RED]) }
  }
  const GID = 1000, range = (from, count) => Array.from({ length: count }, (_, i) => from + i)

  test('O-28: outline reads stop at a document budget, so many distinct heavy glyphs cost one budget', async () => {
    ok(A < GID && GID + 600 < numGlyphs, `A is ${A} of ${numGlyphs} glyphs`)
    // 500 layers, each a distinct gid holding one tower of 5^7 triangles: every read runs past the outline budget
    const tower = { [GID]: triangle }
    for (let g = GID + 1; g <= GID + 7; g++) tower[g] = composite(Array(5).fill(g - 1))
    for (const g of range(GID + 8, 500)) tower[g] = composite([GID + 7])
    // one contour of 65,535 on-curve points at the origin, in repeat flags: about 500 bytes
    const flags = []
    for (let left = 65535; left > 0; left -= 256) flags.push(...(left > 1 ? [0x39, Math.min(256, left) - 1] : [0x31]))
    const dots = [...i16(1), ...BOX, ...u16(65534), ...u16(0), ...flags]
    // 40 distinct gids, each one copy of that contour, in four fonts drawn on one page: about 960 MB unbounded
    const heavy = withGlyphs({ [GID]: dots, ...Object.fromEntries(range(GID + 1, 40).map(g => [g, composite([GID])])) }, layered(range(GID + 1, 40), 0))
    const [cpu, memory] = await Promise.all([inWorker([withGlyphs(tower, layered(range(GID + 8, 500), 1))], 'A'), inWorker(Array(4).fill(heavy), 'A')])
    eq(`${shown(cpu)}, ${shown(memory)}`, 'blank A, blank AAAA')
    // read directly: two fonts sharing one document's budget keep at most 2^21 points between them
    const face = { numGlyphs, upem: 2048 }, work = { outline: 0 }
    const [first, second] = [outlinesOf(heavy, face, work), outlinesOf(heavy, face, work)]
    const read = range(GID + 1, 40).map(g => first.get(g)), kept = read.filter(Boolean)
    const points = kept.reduce((total, o) => total + o.reduce((k, c) => k + 1 + c.segs.length, 0), 0)
    ok(kept.length > 0 && kept.length < 40 && points <= 1 << 21, `${kept.length} of 40 outlines kept, ${points} points`)
    ok(second.get(GID + 1) === null, 'a second font read past the budget')
    ok(first.get(GID + 1) === read[0], 'an outline read before the budget ran out is still served')
  })

  test('O-28 (merge): a glyph whose contour ends don\'t increase has no outline, and builds no points from them', async () => {
    // ends alternating 65535 and 0 are charged one point by the last end, yet build 65,536 a contour: about 65M here
    const ends = [...i16(2000), ...BOX, ...Array(1000).fill([65535, 0]).flat().flatMap(u16), ...u16(0), 0x31]
    eq(shown(await inWorker([withGlyphs({ [GID]: ends }, layered([GID], 1))], 'A')), 'blank A')
  })

  // COLR glyphs
  {
    // A's layers: a gradient (a shading), a masking composite (group forms and a mask state), then a PaintColrGlyph
    // chain past the nesting cap, so its walk throws once the first two are registered; B is the first two alone
    const line = { stops: [[0, 0, 1], [1, 1, 1]] }
    const masked = { format: 32, mode: 5, source: { format: 2, palette: 0 }, backdrop: { format: 2, palette: 1 } }
    const chain = Array.from({ length: 200 }, (_, i) => [30000 + i, { format: 11, gid: 30001 + i }])
    const font = colorFont({
      base: [[A, { format: 1, first: 0, count: 3 }], [B, { format: 1, first: 0, count: 2 }], ...chain, [30200, { format: 2, palette: 0 }]],
      layers: [{ format: 10, gid: O, paint: { format: 4, line, points: [0, 0, 600, 0, 0, 600] } }, masked, { format: 11, gid: 30000 }],
    }, [RED, BLUE])
    test('C3-09: a COLR glyph whose walk gives up partway leaves none of what it registered in the PDF', () => {
      const r = draw(font, 'A')
      eq(`${r.held} | ${r.text}`, 'forms 0 gstates 0 shadings 0 | A')
      ok(!/\/Subtype \/Form|\/SMask/.test(r.raw), 'a form or soft mask written')
    })
    test('C3-09: a glyph drawn before or after one that gives up keeps what it registered, shared or not', () => {
      // B draws the gradient and the composite (its own form and two groups); A adds the same and more, then gives up
      const [alone, before, after] = [draw(font, 'B'), draw(font, 'BA'), draw(font, 'AB')]
      eq(`${alone.held} | ${before.held} | ${after.held} | ${before.text} ${after.text}`,
        'forms 3 gstates 1 shadings 1 | forms 3 gstates 1 shadings 1 | forms 3 gstates 1 shadings 1 | BA AB')
      for (const r of [before, after]) ok(r.art.includes(' sh '), 'B draws its gradient')
    })
  }

  // A COLR walk over a face of glyphs given as paints (gid -> paint), against a fresh document budget
  const colrEnv = glyphs => ({
    face: { upem: 1000, palette: [[1, 0, 0, 1], [0, 0, 1, 1], [0, 1, 0, 0.5]], coords: () => [], glyph: gid => glyphs.has(gid) ? { paint: glyphs.get(gid), clip: null } : null },
    weight: 400, variations: '', fg: [0, 0, 0], res: new colr.ColrResources(), outline: () => null, work: { steps: 0, output: 0 },
  })
  const red = { kind: 'solid', color: { index: 0, alpha: 1 } }, blue = { kind: 'solid', color: { index: 1, alpha: 1 } }

  {
    // A glyph of red, then a composite: what its walk registers, per mode, when the operand drawn through the other's
    // mask (the source for SRC_IN, SRC_OUT, SRC_ATOP and XOR's first half, else the backdrop) paints nothing
    const nothing = { kind: 'glyph', gid: 7, paint: blue }
    const walk = (mode, source, backdrop) => {
      const env = colrEnv(new Map()), res = env.res
      const made = colr.colrGlyphForm({ paint: { kind: 'layers', paints: [red, { kind: 'composite', mode, source, backdrop }] }, clip: null }, 1, env, null)
      const fills = (res.forms.at(-1).ops.match(/\S+ \S+ \S+ rg/g) ?? []).join(' ')
      return `${mode}: ${made ? 'drawn' : 'none'} forms ${res.forms.length} gstates ${res.gstates.length} ${fills}`
    }
    const SRC_SIDE = [5, 7, 9, 11]
    test('C3-29: a composite whose masked operand paints nothing registers no group or mask for it', () => {
      const modes = [5, 6, 7, 8, 9, 10, 11]
      const got = modes.map(mode => SRC_SIDE.includes(mode) ? walk(mode, nothing, blue) : walk(mode, blue, nothing))
      // only the glyph's own form; SRC_ATOP, DEST_ATOP and XOR still draw the other operand, plainly
      eq(got.join(' | '), modes.map(mode => `${mode}: drawn forms 1 gstates 0 1 0 0 rg${mode > 8 ? ' 0 0 1 rg' : ''}`).join(' | '))
    })
    test('C3-29 guard: with both operands painting, SRC_IN and SRC_OUT still draw through their masks', () => {
      eq(`${walk(5, blue, red)} | ${walk(7, blue, red)}`, '5: drawn forms 3 gstates 1 1 0 0 rg | 7: drawn forms 4 gstates 2 1 0 0 rg')
    })
  }

  test('C3-29: the PDF of such a glyph holds its own form alone, and no soft mask', () => {
    // A is red, then SRC_IN of a PaintGlyph on the space (no outline) over blue
    const [SPACE] = get_glyph_ids(' ', 'Inter', 'normal', 400)
    const r = draw(colorFont({
      base: [[A, { format: 1, first: 0, count: 2 }]],
      layers: [{ format: 2, palette: 0 }, { format: 32, mode: 5, source: { format: 10, gid: SPACE, paint: { format: 2, palette: 1 } }, backdrop: { format: 2, palette: 1 } }],
    }, [RED, BLUE]), 'A')
    eq(`forms ${r.d.colrRes.forms.length} gstates ${r.d.colrRes.gstates.length}`, 'forms 1 gstates 0')
    ok(!/\/SMask/.test(r.raw), 'a soft mask written')
  })

  // COLR budgets
  test('S-05: a COLR glyph sharing one paint under every parent draws in bounded time', () => {
    const palette = cpal([RED])
    // 2^28 walks of a transparent leaf: seconds of work for nothing drawn unless the walk is bounded
    eq(draw(register(withTables(inter, { COLR: sharedChain(A, 28, 2, 0), CPAL: palette })), 'A').text, 'A')
    // dest-over doubles the output per level: past the budget the glyph draws nothing, and still copies
    const doubled = draw(register(withTables(inter, { COLR: sharedChain(A, 18, 3, 1), CPAL: palette })), 'A')
    ok(!/ Do\b/.test(doubled.content), 'a form for 2^18 copies of the leaf was drawn')
    eq(doubled.text, 'A')
    // a masked glyph is built per occurrence, so one over the budget must not be walked again each time
    eq(draw(register(withTables(inter, { COLR: sharedChain(A, 18, 5, 1), CPAL: palette })), 'A'.repeat(300)).text, 'A'.repeat(300))
  })

  test('S-05: a color line costs its stops and periods, and masked glyphs share one budget per document', () => {
    const palette = cpal([RED, BLUE])
    // 2049 periods of 400 stops: 820,000 events from one gradient node
    ok(!/ Do\b/.test(draw(register(withTables(inter, { COLR: longGradient(A, 400), CPAL: palette })), 'A').content), 'a gradient of 820,000 color events was drawn')
    // each masked occurrence fits the glyph's budget, 100 of them don't fit the document's
    const masked = draw(register(withTables(inter, { COLR: sharedChain(A, 15, 5, 1), CPAL: palette })), 'A'.repeat(100))
    const drawn = masked.content.match(/ Do Q/g)?.length ?? 0
    ok(drawn > 0 && drawn < 100, `${drawn} of 100 masked occurrences drawn`)
  })

  test('S2-07: a COLR radial or sweep gradient costs the paint budget what it computes', () => {
    // calls to a Math function during one color glyph's walk, against the steps the walk was charged
    const work = (leaf, fn) => {
      // 60 layers of 60 layers of one leaf: 3,600 visits from 121 paints
      const F = 60, layers = [...Array(F).fill({ format: 1, count: F, first: F }), ...Array(F).fill(leaf)]
      const d = new PdfDoc(400, 200)
      d.set_font(colorFont({ base: [[A, { format: 1, count: F, first: 0 }]], layers }, [RED]), 'normal', 400); d.set_font_size(24)
      let calls = 0
      const real = Math[fn]
      Math[fn] = v => { calls++; return real(v) }
      try { d.text('A', 20, 100, 'alphabetic') } finally { Math[fn] = real }
      return { calls, steps: d.colrWork.steps }
    }
    const circles = [500, 500, 0, 500, 500, 400]
    // a radial solves a 33×33 grid (two square roots each) to find the circles over the glyph
    const none = work({ format: 6, circles, line: { stops: [] } }, 'sqrt')
    ok(none.calls <= 100 * none.steps, `a radial without stops: ${none.calls} square roots for ${none.steps} steps`)
    const radial = work({ format: 6, circles, line: { stops: [[0, 0, 1]] } }, 'sqrt')
    ok(radial.calls <= 100 * radial.steps, `${radial.calls} square roots for ${radial.steps} steps`)
    // a sweep draws a Coons patch, one tangent, per wedge of at most 5 degrees
    const sweep = work({ format: 8, center: [500, 500], start: 0, end: 360, line: { stops: [[0, 0, 1]] } }, 'tan')
    ok(sweep.calls <= 2 * sweep.steps, `${sweep.calls} wedges for ${sweep.steps} steps`)
  })

  test('O2-08: a COLR color past full alpha is clamped where it becomes a color', () => {
    // red at alpha 1.5 to blue at 0.5: F2DOT14 alphas, with variation deltas, reach about 2
    const { d } = draw(colorFont({ base: [[A, { format: 4, points: [0, 0, 1000, 0, 0, 1000], line: { stops: [[0, 0, 1.5], [1, 1, 0.5]] } }]] }, [RED, BLUE]), 'A')
    // every function the glyph's shadings run, color and alpha alike, stays within 0-1
    const values = d.colrRes.shadings.flatMap(sh => [...sh.dict.matchAll(/\/C[01] \[([^\]]*)\]/g)].flatMap(m => m[1].trim().split(/\s+/).map(Number)))
    ok(values.length > 0, 'the gradient drew no shading')
    ok(values.every(v => v >= 0 && v <= 1), `function values ${[...new Set(values)].join(' ')}`)
  })

  // glyphs 1 -> 2 -> ... -> count + 1 through PaintColrGlyph, the last painting `end`
  const chainTo = (count, end) => new Map([...Array.from({ length: count }, (_, i) => [i + 1, { kind: 'colrGlyph', gid: i + 2 }]), [count + 1, end]])

  test('S3-05: a PaintColrGlyph chain past the nesting cap draws nothing, its walk cut off there', () => {
    const deep = colrEnv(chainTo(200, red))
    ok(colr.colrGlyphForm(deep.face.glyph(1), 1, deep, null) === null, 'a 200-link chain draws')
    ok(deep.work.steps < 150, `${deep.work.steps} steps`)
    const shallow = colrEnv(chainTo(50, red))
    ok(colr.colrGlyphForm(shallow.face.glyph(1), 1, shallow, null), 'a 50-link chain draws')
  })

  test('S3-05: a color line costs the paint budget what its shading writes, sampled stops and mesh included (O3-06)', () => {
    // 20 layers of 20 layers of one leaf, its stops alternating color and alpha so every span is sampled
    const line = { extend: 0, stops: Array.from({ length: 8 }, (_, i) => ({ offset: i / 7, color: { index: i % 3, alpha: i % 2 ? 0.3 : 1 } })) }
    const leaves = {
      linear: { kind: 'linear', line, p0: [0, 0], p1: [1000, 0], p2: [0, 1000] },
      radial: { kind: 'radial', line, c0: [500, 500], r0: 0, c1: [500, 500], r1: 400 },
      sweep: { kind: 'sweep', line, center: [500, 500], start: 0, end: 360 },
    }
    for (const [kind, leaf] of Object.entries(leaves)) {
      const env = colrEnv(new Map([[1, { kind: 'layers', paints: Array(20).fill({ kind: 'layers', paints: Array(20).fill(leaf) }) }]]))
      // the shading bytes built and the numbers formatted, the bulk of a color line's work
      let bytes = 0, formatted = 0
      const shading = env.res.shading.bind(env.res), toFixed = Number.prototype.toFixed
      env.res.shading = (dict, data) => { bytes += dict.length + (data?.length ?? 0); return shading(dict, data) }
      Number.prototype.toFixed = function (digits) { formatted++; return toFixed.call(this, digits) }
      try { colr.colrGlyphForm(env.face.glyph(1), 1, env, null) } finally { Number.prototype.toFixed = toFixed }
      const steps = env.work.steps
      ok(bytes <= 64 * steps && formatted <= 4 * steps, `${kind}: ${bytes} shading bytes and ${formatted} numbers for ${steps} steps`)
    }
  })

  test('S3-05: a 20,000-link PaintColrGlyph chain draws nothing instead of failing the text', () => {
    const L = 20000
    const links = Array.from({ length: L - 1 }, (_, i) => [20000 + i, { format: 11, gid: 20001 + i }])
    const masked = { format: 32, mode: 5, source: { format: 2, palette: 0 }, backdrop: { format: 2, palette: 1 } }
    const bases = {
      // the mask walk meets the chain first: A -> 20000 -> ... -> a masking composite
      maskAtEnd: [[A, { format: 11, gid: 20000 }], ...links, [20000 + L - 1, masked]],
      // a masking composite at the root, so only the painter walks the chain under it
      maskAtRoot: [[A, { ...masked, source: { format: 11, gid: 20000 } }], ...links, [20000 + L - 1, { format: 2, palette: 0 }]],
    }
    // each font's color glyph forms and copied text, or what text() threw
    const outcomes = Object.entries(bases).map(([name, base]) => {
      const d = new PdfDoc(400, 200)
      d.set_font(colorFont({ base }, [RED, BLUE]), 'normal', 400); d.set_font_size(24)
      try { d.text('AA', 20, 100, 'alphabetic') } catch (e) { return `${name}: ${e}` }
      return `${name}: forms ${d.colrRes.forms.length}, text ${readPdf(d.output()).getPage(1).text()}`
    })
    eq(outcomes.join(' | '), 'maskAtEnd: forms 0, text AA | maskAtRoot: forms 0, text AA')
  })

  test('O-27: a repeating color line scaled past 2^53 periods, or to infinity, draws nothing instead of running away', async () => {
    // Fixed 16.16's largest scale nested: 3 deep puts the period index near -2^59, 34 deep makes it infinite
    const MAX = 0x7FFFFFFF / 65536
    const nest = (depth, m, leaf) => { let p = leaf; for (let i = 0; i < depth; i++) p = { format: 12, matrix: m, paint: p }; return p }
    const line = { extend: 1, stops: [[0, 0, 1], [1, 1, 1]] }
    const color = spec => withTables(inter, { COLR: colrV1(spec), CPAL: cpal([RED, BLUE]) })
    const linear = depth => color({ base: [[A, nest(depth, [1 / 65536, 0, 0, MAX, 0, 0], { format: 4, line, points: [0, 0, 1, 0, 0, 1] })]] })
    const [finite, infinite, control] = await Promise.all([
      inWorker([linear(3)], 'A'),
      inWorker([color({ base: [[A, nest(34, [MAX, 0, 0, 2 / 65536, 0, 0], { format: 6, line, circles: [0, 0, 2, 0, 0, 1] })]], clips: [[A, A, [-1, -4, 1, 4]]] })], 'A'),
      inWorker([linear(1)], 'A'),
    ])
    eq([finite, infinite].map(shown).join(', '), 'blank A, blank A')
    eq(shown(control), 'drawn A', 'a period index near -2^27 still draws')
  })

  // Bitmap glyphs
  test('S2-V02: color bitmap glyphs draw from the export raster budget, their alpha held deflated', async () => {
    const { RasterBudget } = await load('src/capture/raster/canvaspaint.ts')
    // six glyphs, each a 2048×2048 PNG (4.2 MP) from 4 KB of font data; the budget covers two
    const letters = 'ABCDEF'
    const image = palettePng(2048, 2048)
    const gids = Array.from(get_glyph_ids(letters, 'Inter', 'normal', 400))
    const font = register(withTables(inter, { sbix: sbixStrike(numGlyphs, 64, new Map(gids.map(g => [g, image]))) }))
    const budget = () => { const b = new RasterBudget(); b.left = 2 * 2048 * 2048 + 1000; return b }
    const warn = console.warn
    console.warn = () => {}
    try {
      const d = new PdfDoc(400, 200)
      d.raster = budget()
      d.set_font(font, 'normal', 400); d.set_font_size(24)
      d.text(letters, 20, 100, 'alphabetic')
      eq(d.images.length, 2, 'bitmap glyphs embedded')
      for (const img of d.images) ok(img.smask && img.smask.length < img.width * img.height / 100, `a ${img.width}×${img.height} alpha channel held as ${img.smask?.length} bytes`)
      const page = readPdf(d.output()).getPage(1)
      eq(page.text(), letters, 'the text past the budget')
      ok(/T[jJ]\b/.test(page.content().replace(/3 Tr[\s\S]*?ET/g, '')), 'glyphs past the budget draw no outline')

      // applyToPDF hands the export's budget to the writer
      const cmd = { type: 'text', page: 1, text: letters, x: 20, y: 100, font, style: 'normal', weight: 400, size: 24, color: [0, 0, 0], maxWidth: 300 }
      const out = readPdf(applyToPDF([cmd], { config: { size: 'A4' }, security: null }, undefined, undefined, 1, budget())).getPage(1), r = out.doc
      const xobjects = r.resolve(r.resolve(out.dict.get('Resources'))?.get('XObject')) ?? new Map()
      eq([...xobjects.values()].filter(ref => r.resolve(r.resolve(ref).dict.get('Subtype'))?.name === 'Image').length, 2, 'bitmap glyphs in the exported page')
    } finally {
      console.warn = warn
    }
  })
}
