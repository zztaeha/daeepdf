// The PDF writer on real layout: tags and destinations PDF/UA-2 asks for, form fields, images, gradients and shadows,
// read from the file and against Chrome's print. Every daeepdf export runs on one page
import { readFileSync } from 'node:fs'
import { browserUnavailable, devtools, hasTestFont, runSuitePage } from '../helpers/browser.mjs'
import { png } from '../helpers/fontkit.mjs'
import { FONT } from '../helpers/fixtures.mjs'
import { gradientAt, readPdf } from '../helpers/pdfread.mjs'
import { POPPLER, VERAPDF, poppler, raster, verapdf } from '../helpers/tools.mjs'

// 8×8 red, as ImageMagick writes it in CMYK with -strip: Adobe APP14, no ICC profile
const CMYK_JPEG = Buffer.from('/9j/7gAOQWRvYmUAZAAAAAAC/9sAQwACAQEBAQECAQEBAgICAgIEAwICAgIFBAQDBAYFBgYGBQYGBgcJCAYHCQcGBggLCAkKCgoKCgYICwwLCgwJCgoK/9sAQwECAgICAgIFAwMFCgcGBwoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoK/8AAFAgACAAIBAERAAIRAQMRAQQRAP/EABUAAQEAAAAAAAAAAAAAAAAAAAgJ/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/EABUBAQEAAAAAAAAAAAAAAAAAAAgK/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAA4EAQACEQMRBAAAPwBmFYn/AF/H/9k=', 'base64')

const pdfOf = b64 => readPdf(Buffer.from(b64, 'base64'))

// each widget's name, /DA and appearance stream (a checkbox's, its states' dictionary, reads empty)
function widgets(b64) {
  const page = pdfOf(b64).getPage(1), d = page.doc
  return (d.resolve(page.dict.get('Annots')) ?? []).map(ref => {
    const a = d.resolve(ref), ap = d.resolve(d.resolve(a.get('AP'))?.get('N'))
    return { name: d.resolve(a.get('T'))?.str.toString('latin1'), da: d.resolve(a.get('DA'))?.str.toString('latin1'), ap: ap && !(ap instanceof Map) ? d.stream(ap).toString('latin1') : '' }
  })
}

// the page's image XObjects
function pageImages(b64) {
  const page = pdfOf(b64).getPage(1), d = page.doc
  const xobjects = d.resolve(d.resolve(page.dict.get('Resources'))?.get('XObject')) ?? new Map()
  return [...xobjects.values()].map(ref => d.resolve(ref)).filter(x => d.resolve(x.dict.get('Subtype'))?.name === 'Image')
}

// the page's one image as RGBA at (fx, fy), fractions of its width and height
function imagePixel(b64, fx, fy) {
  const d = pdfOf(b64).doc, [img] = pageImages(b64)
  const w = d.resolve(img.dict.get('Width')), h = d.resolve(img.dict.get('Height')), at = Math.floor(fy * h) * w + Math.floor(fx * w)
  const rgb = d.stream(img), mask = img.dict.get('SMask') ? d.stream(d.resolve(img.dict.get('SMask'))) : null
  return [rgb[at * 3], rgb[at * 3 + 1], rgb[at * 3 + 2], mask ? mask[at] : 255]
}

// the file's image XObjects, wherever they are drawn from
function imageCounts(b64) {
  const raw = Buffer.from(b64, 'base64').toString('latin1')
  return { cmyk: (raw.match(/\/DeviceCMYK/g) ?? []).length, dct: (raw.match(/\/DCTDecode/g) ?? []).length, all: (raw.match(/\/Subtype \/Image/g) ?? []).length }
}

// Two SVGs of one length whose contentKey collides: the class names differ in "Aa"/"BB" pairs, which leave the
// second hash alone, and the pair is picked where the first hash meets. Only the first one's rect is red.
function collidingSvgs() {
  const prefix = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" class="c'
  let state = 5381
  for (const ch of prefix) state = (state * 33) ^ ch.charCodeAt(0)
  const block = bits => Array.from({ length: 18 }, (_, k) => bits >> k & 1 ? 'BB' : 'Aa').join('')
  const seen = new Map()
  for (let bits = 0; ; bits++) {
    let h = state
    for (const ch of block(bits)) h = (h * 33) ^ ch.charCodeAt(0)
    if (!seen.has(h)) { seen.set(h, bits); continue }
    const [a, b] = [block(seen.get(h)), block(bits)]
    return [a, b].map(x => `${prefix}${x}"/><style>.c${a}{fill:red}</style></svg>`)
  }
}

// page 1's red channel at 96 dpi, one CSS px a pixel
const gray = bytes => { const { at } = raster(bytes, ['-r', '96', '-f', '1', '-l', '1']); return (x, y) => at(x, y)[0] }

// Each box's words top to bottom (px boxes at 96 dpi), a * after one drawn on gray
function listBoxes(bytes, boxes) {
  const px = gray(bytes)
  const words = [...poppler('pdftotext', ['-bbox', bytes, '-']).toString()
    .matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="[\d.]+" yMax="([\d.]+)">([^<]*)<\/word>/g)]
    .map(m => ({ x: +m[1] * 4 / 3, y: (+m[2] + +m[3]) * 2 / 3, text: m[4] }))
  return boxes.map(([left, top, right, bottom]) => words.filter(w => w.x >= left && w.x < right && w.y >= top && w.y < bottom)
    .sort((a, b) => a.y - b.y).map(w => w.text + (px(right - 10, Math.round(w.y)) < 230 ? '*' : '')).join(' ')).join(' | ')
}

// the structure tree as tag paths, and each element by its object number
function tree(b64) {
  const pdf = pdfOf(b64), d = pdf.doc, paths = [], byNum = new Map()
  const walk = (ref, path) => {
    const n = d.resolve(ref)
    if (!n?.get || n.get('Type')?.name === 'MCR' || n.get('Type')?.name === 'OBJR' || !n.get('S')) return
    const here = path ? `${path}>${n.get('S').name}` : n.get('S').name
    paths.push(here)
    if (ref.num !== undefined) byNum.set(ref.num, here)
    for (const k of [d.resolve(n.get('K'))].flat()) if (k && typeof k === 'object') walk(k, here)
  }
  walk(pdf.catalogEntry('StructTreeRoot').get('K'), '')
  return { pdf, d, paths, byNum }
}

const SCRIPT = H => `
const out = {}, H = ${JSON.stringify(H)}
const section = async (name, fn) => { try { out[name] = await fn() } catch (e) { out[name] = { error: String(e && e.stack || e) } } }
const pdf = (html, options = {}) => D.renderHTMLtoPDF(html, { size: 'A4' }, { security: null, ...options }).then(toB64)
const F = '<style>@font-face{font-family:T;src:url(font.ttf)}</style>'

await section('fields', async () => {
  const fields = {}
  // a control keeps Chrome's own font (Arial) unless the author repeats font-family on it
  fields.own = await pdf(F + '<div style="font:16px T;padding:20px"><input name="plain" value="Anna Berg"> <select name="pick"><option>Stockholm</option></select> <textarea name="note">Hej</textarea></div>')
  // no font registered at all: the text fields go, as the text does, with a warning; the checkbox draws without one
  const warn = console.warn, warned = []
  console.warn = (...a) => warned.push(a.join(' '))
  try { fields.none = { pdf: await pdf('<div style="padding:20px"><input name="plain" value="Anna"> <select name="pick"><option>A</option></select> <input type="checkbox" name="tick" checked></div>'), warned } }
  finally { console.warn = warn }
  // text that paints nothing: an empty appearance, the /DA naming the font a viewer types in
  fields.clear = await pdf(F + '<div style="font:16px T;padding:20px"><input name="clear" value="hidden" style="font:16px T;color:transparent"></div>')
  return fields
})

// SVG clamps opacity, fill-opacity and stroke-opacity before multiplying them
await section('opacity', async () => (await D.fromHTML('<img src="opacity.svg" style="width:40px;height:40px">', { size: 'A4' })).commands.filter(c => c.type === 'path').map(c => c.opacity))

await section('images', async () => {
  // a CMYK JPEG without a profile, as an image and as a background
  const cmyk = '<style>@font-face{font-family:T;src:url(font.ttf)}body{font:14px T}</style><p>Photo</p>' +
    '<img src="cmyk.jpg" alt="red" width="80" height="60"><div style="width:80px;height:60px;background:url(cmyk.jpg)"></div>'
  return { pdfA: await pdf(cmyk, { pdfA: true, metadata: { title: 'T' } }), plain: await pdf(cmyk) }
})

// CSS gradients painted on a canvas (every conic one, any under a filter) and by the writer; a color hint on the canvas
await section('gradients', async () => {
  const box = 'width:200px;height:200px'
  return {
    conic: await pdf('<div style="' + box + ';background:conic-gradient(red, transparent)"></div>'),
    filter: await pdf('<div style="' + box + ';filter:brightness(1);background:linear-gradient(red, transparent)"></div>'),
    repeat: await pdf('<div style="' + box + ';background:repeating-linear-gradient(red 10%, blue 40%)"></div>'),
    radial: (await D.fromHTML('<div style="' + box + ';background:radial-gradient(circle 50px, red 0, blue 100px)"></div>', { size: 'A4' })).commands.find(c => c.gradient)?.gradient,
    hint: await pdf('<div style="' + box + ';background:conic-gradient(red, 20%, blue)"></div>'),
  }
})

await section('fixed', async () => {
  const fixed = {}
  for (const [k, v] of Object.entries(H.fixed)) fixed[k] = await pdf(v, { pdfA: true, metadata: { title: 'T' } })
  // the two SVGs, rasterized at one size, and the color each PNG shows
  const cmds = H.svgs.map(svg => ({ type: 'image', page: 1, format: 'svg', src: new TextEncoder().encode(svg), x: 0, y: 0, w: 20, h: 20 }))
  await D.rasterizeSVGs(cmds, new D.RasterBudget())
  fixed.svg = []
  for (const c of cmds) {
    const bitmap = await createImageBitmap(new Blob([c.src], { type: 'image/png' }))
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height), g = canvas.getContext('2d')
    g.drawImage(bitmap, 0, 0)
    fixed.svg.push([c.format, ...g.getImageData(bitmap.width >> 1, bitmap.height >> 1, 1, 1).data].join())
  }
  return fixed
})

await section('shadows', async () => {
  const shadows = {}
  for (const [k, v] of Object.entries(H.shadows)) shadows[k] = await pdf('<style>body{margin:0}</style>' + v)
  return shadows
})

await section('listbox', () => pdf('<style>@font-face{font-family:T;src:url(font.ttf)}body{margin:0}</style>' + H.listbox))

await section('proto', async () => {
  const proto = {}
  for (const [k, v] of Object.entries(H.proto)) for (const mode of ['pdfUA', 'pdfA']) {
    proto[k + mode] = await pdf(v, { metadata: { title: 'S2-11 ' + k, language: 'en' }, [mode]: true })
  }
  return proto
})

await section('tags', async () => {
  const ua = (html, extra) => pdf('<style>@font-face{font-family:T;src:url(font.ttf)}body{font:14px T}</style>' + html, { pdfUA: true, metadata: { title: 'T' }, ...extra })
  return {
    inline: await ua('<p>Some <b>bold</b> and <i>italic</i> text</p>'),
    // generated images: alt text, an empty alt, none, and alt over a string and an image
    generated: await ua('<style>.a::before{content:url(red.png) / "Red square"}.b::before{content:url(red.png) / ""}.c::before{content:url(red.png)}' +
      '.d::before{content:"Go " url(red.png) / "Next"}.e::before{content:"Skip " / ""}</style><p>A <span class="a">x</span></p><p>B <span class="b">y</span></p>' +
      '<p>C <span class="c">z</span></p><p>D <span class="d">w</span></p><p>E <span class="e">v</span></p>'),
    phrase: await ua('<p>Some <strong>strong</strong>, <em>stressed</em>, <b>bold</b> and <i>italic</i> text</p><strong>Alone</strong><p><em>a <strong>nested</strong> one</em></p>'),
    loose: await ua('<h1>Form</h1><label>Name <input value="A"></label> <a href="#end">jump</a><p id="end">End</p>'),
    lists: await ua('<ul><li>a</li></ul><ol style="list-style-type:upper-roman"><li>b</li></ol><ul style="list-style-type:\\'→ \\'"><li>c</li></ul>'),
    // targets with no element of their own in the tree: an empty anchor, an empty box, one on a blank page 3
    empty: await ua('<p><a href="#later">later</a> <a href="#gap">gap</a> <a href="#end">end</a></p><p>One</p><div style="height:300px"></div>' +
      '<a id="later"></a><p>Later</p><div id="gap" style="height:30px"></div><p>After</p><div style="height:2600px"></div><div id="end"></div>',
      { bookmarks: [{ title: 'Blank', page: 3 }] }),
  }
})

return out`

export default async function ({ test, eq, ok }) {
  const why = browserUnavailable() ?? (hasTestFont() ? null : 'no test font')
  if (why) { console.log(`  browser/pdf: skipped, ${why}`); return }
  const font = readFileSync(FONT)
  const near = (got, want, msg) => ok(got.every((x, k) => Math.abs(x - want[k]) <= 4), `${msg}: ${got} for ${want}`)

  const head = '<style>@font-face{font-family:T;src:url(font.ttf)}body{font:14px T;margin:0}</style>'
  const text = '<p style="margin-top:60px">One</p><p style="margin-top:1200px">Two</p><p style="margin-top:1200px">Three</p>'
  const T = 'position:absolute;width:150px;font:16px T'
  const options = (prefix, n, chosen) => Array.from({ length: n }, (_, i) => `<option${chosen.includes(i) ? ' selected' : ''}>${prefix}${i + 1}</option>`).join('')
  const svgFor = body => 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">' + body + '</svg>')
  const face = '<style>@font-face{font-family:T;src:url(font.ttf)}body{font-family:T}</style>'
  const H = {
    // a fixed logo on three pages: the natural page draws it, the later ones through the fixed form
    fixed: {
      img: head + '<div style="position:fixed;top:0;left:0"><img src="cmyk.jpg" alt="logo" style="width:40px;height:40px"></div>' + text,
      bg: head + '<div style="position:fixed;top:0;left:0;width:40px;height:40px;background:url(cmyk.jpg)"></div>' + text,
    },
    svgs: collidingSvgs(),
    // a card laid out past the page's right edge, moved back by its transform; a blurred square box, a larger blur
    shadows: {
      transformed: '<div style="position:absolute;top:105px;left:50%;width:70%;height:100px;transform:translateX(-50%);box-shadow:0 0 0 10px #000"></div>',
      blur20: '<div style="position:absolute;top:100px;left:100px;width:200px;height:200px;background:#fff;box-shadow:0 0 20px #000"></div>',
      blur40: '<div style="position:absolute;top:100px;left:100px;width:200px;height:200px;background:#fff;box-shadow:0 0 40px #000"></div>',
    },
    // list boxes: a single choice in view, a multiple one, a single choice below the rows the box shows
    listbox: `<select size="4" style="${T};left:20px;top:20px">${options('Alpha', 6, [1])}</select>` +
      `<select multiple size="4" style="${T};left:220px;top:20px">${options('Two', 5, [1, 3])}</select>` +
      `<select size="3" style="${T};left:20px;top:150px">${options('A', 6, [4])}</select>`,
    // names Object.prototype has (constructor, __proto__, toString) as SVG paint, linecap and linejoin values, an
    // element, list-style-type and font-family
    proto: {
      img: `${face}<p>Line</p><img alt="A line" src="${svgFor('<path d="M1 1L9 9" stroke="#000" stroke-linecap="constructor"/>')}">`,
      list: `${face}<ol style="list-style-type:constructor"><li>one</li><li>two</li></ol><ul style="list-style-type:__proto__"><li>x</li></ul>`,
      family: `${face}<p style="font-family:__proto__, T">x</p><p style="font-family:constructor, T">y</p>`,
      inline: `${face}<p>Box</p><svg width="50" height="50" role="img" aria-label="Box"><constructor/><rect width="10" height="10" fill="toString" stroke="#000" stroke-linejoin="__proto__"/></svg>`,
    },
  }
  const opacity = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 10">' +
    '<rect width="10" height="10" fill-opacity="1.5" opacity="0.5"/><rect x="10" width="10" height="10" fill-opacity="-1" opacity="-1"/>' +
    '<rect x="20" width="10" height="10" fill="none" stroke="#000" stroke-opacity="2" opacity="0.4"/><rect x="30" width="10" height="10" opacity="-0.5"/></svg>'

  // Chrome's own print of a body (A4, no margins), the test font declared as T
  const chromePrint = async body => {
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>@font-face{font-family:T;src:url(font.ttf)}</style></head><body style="margin:0">${body}</body></html>`
    const [, printed] = await devtools(html, [['Emulation.setEmulatedMedia', { media: 'print' }],
      ['Page.printToPDF', { paperWidth: 595.28 / 72, paperHeight: 841.89 / 72, marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0, printBackground: true }]], 60000, { 'font.ttf': font })
    return Buffer.from(printed.data, 'base64')
  }
  const references = POPPLER ? [...Object.values(H.shadows), H.listbox] : []
  const [r, ...printed] = await Promise.all([
    runSuitePage(test, { script: SCRIPT(H), timeoutMs: 120000, files: {
      'cmyk.jpg': { body: CMYK_JPEG, type: 'image/jpeg' }, 'red.png': { body: Buffer.from(png(20, 20)), type: 'image/png' },
      'opacity.svg': { body: opacity, type: 'image/svg+xml' },
    } }),
    ...references.map(chromePrint),
  ])
  if (!r) return
  // a section's result, or null once a failing test stands for its error
  const got = name => {
    if (r[name] && !r[name].error) return r[name]
    test(`${name}: page section runs`, () => { throw new Error(r[name]?.error ?? 'missing') })
    return null
  }

  // one veraPDF run for the file: flavour 0 takes each file's own from its metadata, PDF/A-4 or PDF/UA-2
  const fixed = got('fixed'), proto = got('proto'), tags = got('tags')
  const v = VERAPDF ? verapdf('0', { ...fixed && { b302img: fixed.img, d301bg: fixed.bg }, ...proto,
    ...tags && { generated: tags.generated, phrase: tags.phrase, empty: tags.empty } }) : null
  if (!v) console.log('  browser/pdf: veraPDF not found, its checks skipped')

  const fields = got('fields')
  if (fields) {
    test('B-01: a control without its own font-family still shows its value, in the font around it', () => {
      const all = widgets(fields.own)
      eq(all.map(f => f.name).join(','), 'plain,pick,note')
      for (const f of all) {
        ok(/^\/F\d+ [\d.]+ Tf /.test(f.da ?? ''), `${f.name}: /DA ${f.da}`)
        ok(/T[jJ]\b/.test(f.ap), `${f.name}: the appearance draws no text: ${JSON.stringify(f.ap)}`)
      }
    })
    test('B-01: with no font registered at all, a text or choice field is skipped with a warning, no Helvetica in its place', () => {
      eq(widgets(fields.none.pdf).map(f => f.name).join(','), 'tick')
      ok(['plain', 'pick'].every(n => fields.none.warned.some(w => w.includes(`"${n}" is skipped`))), fields.none.warned.join('\n'))
      ok(!Buffer.from(fields.none.pdf, 'base64').toString('latin1').includes('Helvetica'), 'Helvetica named in the file')
    })
    test('B-01: a field whose text paints nothing draws an empty appearance, its /DA naming its font', () => {
      const [f] = widgets(fields.clear)
      ok(/^\/F\d+ 12 Tf /.test(f?.da ?? ''), `/DA ${f?.da}`)
      ok(!/T[jJ]\b/.test(f.ap), `the appearance draws text: ${JSON.stringify(f.ap)}`)
    })
  }
  test('H-08: an SVG image clamps each opacity before multiplying them', () => eq(JSON.stringify(r.opacity), '[0.5,0,0.4,0]'))

  const images = got('images')
  if (images) test('B2-02: PDF/A embeds a CMYK JPEG without a profile as the browser decodes it, never as DeviceCMYK', () => {
    const all = pageImages(images.pdfA)
    eq(all.length, 1, 'one decode for the image and the background')
    const img = all[0], d = pdfOf(images.pdfA).doc
    eq(d.resolve(img.dict.get('ColorSpace'))?.name, 'DeviceRGB')
    const px = d.stream(img).subarray(0, 3)
    ok(px[0] > 200 && px[1] < 60 && px[2] < 60, `decoded as ${[...px]}, not red`)
    // outside PDF/A the JPEG still goes in as it is
    eq(pageImages(images.plain).map(x => x.dict.get('Filter')?.name).join(), 'DCTDecode')
  })

  const g = got('gradients')
  if (g) {
    test('B2-06: CSS gradients paint premultiplied on a canvas, and a stop list past an end is cut at its color there', () => {
      // halfway to transparent is half-strength red, not half-strength dark red
      near(imagePixel(g.conic, 0.5, 0.9), [255, 0, 0, 128], 'conic red to transparent at 180deg')
      near(imagePixel(g.filter, 0.5, 0.5), [255, 0, 0, 128], 'a filtered linear red to transparent at 50%')
      // the first tile starts above the box: Chrome [81,0,174] at the top
      near(gradientAt(Buffer.from(g.repeat, 'base64'), 0).over, [85, 0, 170], 'repeating red 10%, blue 40% at the top')
      // a radial gradient's ending shape reaches its last stop, 100px
      eq(`${g.radial.rx} ${g.radial.stops.map(s => s.position)}`, '0.5 0,1')
    })
    test('B2-V08: a color hint moves the blend\'s midpoint, in the writer and on the canvas', () => {
      // Chrome at 30% of the turn, 108deg from the top: 102,0,152
      const a = 0.3 * 2 * Math.PI
      near(imagePixel(g.hint, 0.5 + 0.3 * Math.sin(a), 0.5 - 0.3 * Math.cos(a)), [103, 0, 152, 255], 'conic red, 20%, blue at 30%')
    })
  }

  if (fixed) {
    test('B3-02: PDF/A decodes a fixed CMYK JPEG drawn through the fixed form too, once for every page', () => {
      eq(pdfOf(fixed.img).numPages, 3)
      eq(JSON.stringify(imageCounts(fixed.img)), JSON.stringify({ cmyk: 0, dct: 0, all: 1 }), 'one sRGB image for the natural page and the form')
      if (v) eq(v.b302img, 'PASS', 'veraPDF PDF/A-4')
    })
    test('D3-01: PDF/A decodes a fixed CMYK JPEG background drawn through the fixed form', () => {
      eq(JSON.stringify(imageCounts(fixed.bg)), JSON.stringify({ cmyk: 0, dct: 0, all: 1 }))
      if (v) eq(v.d301bg, 'PASS', 'veraPDF PDF/A-4')
    })
    test('O3-07: two SVGs whose content key collides rasterize to their own pictures', () => eq(fixed.svg.join(' | '), 'png,255,0,0,255 | png,0,0,0,255'))
  }

  const shadows = got('shadows')
  if (shadows && POPPLER) {
    const pages = Object.fromEntries(Object.keys(H.shadows).map((k, i) => [k, { ours: gray(Buffer.from(shadows[k], 'base64')), chrome: gray(printed[i]) }]))
    test('D3-03: an outer shadow under a transform keeps the part past the untransformed page, as Chrome prints it', () => {
      const { ours, chrome } = pages.transformed
      const at = [[300, 100], [600, 100], [680, 150], [114, 150]]
      eq(at.map(([x, y]) => `${x},${y} ${ours(x, y)}`).join(' | '), at.map(([x, y]) => `${x},${y} ${chrome(x, y)}`).join(' | '))
    })
    test('D3-03: a blurred square box\'s shadow softens at the corners as Chrome prints it (O3-26)', () => {
      // the gray levels' mean distance from Chrome's over the quadrant past the bottom-right corner
      const off = (k, reach) => {
        const { ours, chrome } = pages[k]
        let sum = 0
        for (let y = 300; y < 300 + reach; y++) for (let x = 300; x < 300 + reach; x++) sum += Math.abs(ours(x, y) - chrome(x, y))
        return sum / reach / reach
      }
      const blur20 = off('blur20', 30), blur40 = off('blur40', 55)
      ok(blur20 < 4 && blur40 < 4, `mean gray difference from Chrome: blur 20px ${blur20.toFixed(1)}, 40px ${blur40.toFixed(1)}`)
    })
  }

  const listbox = got('listbox')
  if (listbox && POPPLER) {
    const boxes = [[20, 20, 170, 106], [220, 20, 370, 106], [20, 150, 170, 215]]
    test('O3-22: a list box shows its rows from the first choice scrolled into view, its choices on gray, as Chrome prints it', () =>
      eq(listBoxes(Buffer.from(listbox, 'base64'), boxes), listBoxes(printed.at(-1), boxes)))
  }

  if (proto && v) test('O3-29: S2-11\'s prototype-named templates pass veraPDF as PDF/UA-2 and PDF/A-4 (guard)', () => {
    const all = Object.fromEntries(Object.keys(proto).map(k => [k, v[k]]))
    eq(JSON.stringify(all), JSON.stringify(Object.fromEntries(Object.keys(proto).map(k => [k, 'PASS']))))
  })

  if (tags) {
    test('inline elements without a structure type of their own are Span, not Div', () => {
      const { paths } = tree(tags.inline)
      eq(paths.filter(p => p.startsWith('Document>P>')).join(), 'Document>P>Span,Document>P>Span')
      ok(!paths.some(p => p.includes('Div')), paths.join('\n'))
    })
    // the W3C's HTML mapping: <strong> is strong importance and <em> stress emphasis, <b> and <i> carry no meaning
    test('<strong> and <em> are Strong and Em, <b> and <i> Span, each in a P', () => {
      const { paths } = tree(tags.phrase)
      eq(paths.filter(p => p.startsWith('Document>P>')).join(),
        'Document>P>Strong,Document>P>Em,Document>P>Span,Document>P>Span,Document>P>Strong,Document>P>Em,Document>P>Em>Strong')
    })
    // alt text after content's slash names the generated content as a whole (HTML-AAM); an empty one, decoration
    test('generated content with alt text is a Figure with that Alt, its image its content; with an empty alt or none, no Figure', () => {
      const { d, pdf } = tree(tags.generated), figures = []
      const walk = ref => {
        const n = d.resolve(ref)
        if (!n?.get || !n.get('S')) return
        if (n.get('S').name === 'Figure') figures.push([d.resolve(n.get('Alt'))?.str.toString('latin1'), [d.resolve(n.get('K'))].flat().length > 0])
        for (const k of [d.resolve(n.get('K'))].flat()) if (k && typeof k === 'object') walk(k)
      }
      walk(pdf.catalogEntry('StructTreeRoot').get('K'))
      eq(JSON.stringify(figures), JSON.stringify([['Red square', true], ['Next', true]]))
    })
    test('generated text with an empty alt is decoration, out of the tags', () => {
      const tagged = poppler('pdfinfo', ['-struct-text', Buffer.from(tags.generated, 'base64')]).toString()
      ok(tagged.includes('"v"') && !tagged.includes('Skip'), tagged)
    })
    if (v) {
      test('generated content with alt text passes PDF/UA-2', () => eq(v.generated, 'PASS'))
      test('Strong and Em pass PDF/UA-2', () => eq(v.phrase, 'PASS'))
    }
    test('inline content straight in the body is a P under Document, as CSS makes it an anonymous block', () => {
      const { paths } = tree(tags.loose)
      ok(!paths.some(p => p === 'Document>Span'), paths.join('\n'))
      ok(paths.includes('Document>P>Span'), paths.join('\n'))
    })
    test('a #fragment link names the element it jumps to', () => {
      const { d, pdf, byNum } = tree(tags.loose)
      const link = d.resolve(d.resolve(pdf.getPage(1).dict.get('Annots'))).map(a => d.resolve(a)).find(a => d.resolve(a.get('A'))?.get('S')?.name === 'GoTo')
      const sd = d.resolve(d.resolve(link.get('A')).get('SD'))
      const docKids = d.resolve(d.resolve(pdf.catalogEntry('StructTreeRoot').get('K')).get('K'))
      eq(`${byNum.get(sd[0].num)} ${sd[0].num}`, `Document>P ${docKids.at(-1).num}`, 'the P holding End')
    })
    test('each list says how it is numbered', () => {
      const { d, pdf } = tree(tags.lists)
      const lists = d.resolve(d.resolve(pdf.catalogEntry('StructTreeRoot').get('K')).get('K')).map(ref => d.resolve(ref))
      eq(lists.map(l => `${l.get('S').name}:${d.resolve(l.get('A'))?.get('ListNumbering')?.name}`).join(), 'L:Disc,L:UpperRoman,L:Unordered')
    })
    test('a destination whose target has no element of its own names the content at its spot, so PDF/UA-2 8.8 holds', () => {
      const { d, pdf } = tree(tags.empty)
      const [, , later, after] = d.resolve(d.resolve(pdf.catalogEntry('StructTreeRoot').get('K')).get('K')).map(k => k.num)
      const sd = a => d.resolve(d.resolve(a).get('SD'))?.[0]?.num
      const links = d.resolve(pdf.getPage(1).dict.get('Annots')).map(a => sd(d.resolve(a).get('A')))
      const bookmark = sd(d.resolve(d.resolve(pdf.catalogEntry('Outlines')).get('First')).get('A'))
      eq(`${links} | ${bookmark}`, `${[later, after, after]} | ${after}`, 'the links name Later, After and After; the bookmark After')
      if (v) eq(v.empty, 'PASS')
    })
  }
}
