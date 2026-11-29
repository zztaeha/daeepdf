// CSS values and paint: colors, urls, shadows, radii, clip paths and path data, transforms, gradients, dashes
import { allText, gradientAt, readPdf } from '../helpers/pdfread.mjs'
import { verapdf } from '../helpers/tools.mjs'

export default async function ({ test, eq, ok, load }) {
  const css = await load('src/capture/css/css.ts')
  const clip = await load('src/capture/css/clippath.ts')
  const counters = await load('src/capture/css/counters.ts')
  const types = await load('src/shared/index.ts')
  const { PdfDoc, applyToPDF } = await load('tests/helpers/entry.ts')
  const r2 = v => Math.round(v * 100) / 100
  const path2 = ops => ops.map(o => `${o.op} ${o.args.map(r2).join(',')}`).join(' | ')
  const path = d => path2(clip.parseSvgPath(d))
  // each channel of `got` within 3 (of 255) of `want`
  const near = (got, want, msg) => ok(got.every((v, k) => Math.abs(v - want[k]) <= 3), `${msg}: ${got} for ${want}`)

  // Colors
  test('B2-16: color() with a space name off Object.prototype is no color, not a crash', () =>
    eq(['color(constructor 1 0 0)', 'color(__proto__ 1 0 0)', 'color(srgb 1 none 0)'].map(c => JSON.stringify(css.parseColorAlpha(c))).join(), 'null,null,[255,0,0,255]'))

  // Values, urls and strings
  test('H-12: pxToPtOrNull tells 0px from a value that is not a px length', () => {
    eq(JSON.stringify([css.resolveLength('12px', 0), css.pxToPt('auto')]), '[9,0]')
    eq(JSON.stringify(['12px', '0px', '-3px', 'auto', '1em', ''].map(v => css.pxToPtOrNull(v))), '[9,0,-2.25,null,null,null]')
  })

  test('H-01: one url() reader takes quoted, escaped and bare forms', () => {
    const u = v => String(css.cssUrl(v))
    eq(u(`url("data:image/svg+xml,%3csvg xmlns='http://www.w3.org/2000/svg'%3e%3c/svg%3e")`), "data:image/svg+xml,%3csvg xmlns='http://www.w3.org/2000/svg'%3e%3c/svg%3e")
    eq(u(`url("photo (1).png")`), 'photo (1).png')
    eq(u(`url('it\\'s.png')`), "it's.png")
    eq(u(`url("a\\"b\\\\c.png")`), 'a"b\\c.png')
    eq(u('url(  plain.png  )'), 'plain.png')
    eq(u('url(a\\)b.png)'), 'a)b.png')
    eq(u('url(\\31 x.png)'), '1x.png')
    eq([u('url(a b)'), u('url("a") b'), u('linear-gradient(red, blue)'), u('url()')].join(), 'null,null,null,null')
    eq(JSON.stringify(css.cssUrls(`src: local(X), url("Brand Regular.ttf") format("truetype"), url("b(v2).ttf")`).map(t => t.url)),
      JSON.stringify(['Brand Regular.ttf', 'b(v2).ttf']))
  })
  test('H-01: background layers split around quoted commas and parentheses', () =>
    eq(css.splitByTopLevelComma(`url("a)b,c.png"), linear-gradient(red, blue)`).join(' | '), 'url("a)b,c.png") | linear-gradient(red, blue)'))

  test('S-N01: an unclosed url() of escapes that read two ways is scanned in linear time', () => {
    // a backtracking scan takes about a second on this, four times longer with each two escapes more
    eq(css.cssUrl('url(' + '\\1'.repeat(26) + '"'), null)
    eq(css.cssUrl('url(' + '\\41'.repeat(100000) + ')'), 'A'.repeat(100000))
  })

  test('D2-11: a url() body, quoted or bare, and a string decode a hex escape and the whitespace after it as CSS does', () => {
    for (const ws of [' ', '\t', '\n', '\r', '\f', '\r\n']) {
      const body = `\\41${ws}B`
      eq(JSON.stringify([css.cssUrl(`url("${body}")`), css.cssUrl(`url(${body})`), counters.cssString(`"${body}"`)]), '["AB","AB","AB"]', JSON.stringify(ws))
    }
  })

  test('B2-14: capitalize leaves a word begun before the text, or before a combining mark, as it is', () => {
    const cap = (text, before) => css.applyTextTransform(text, 'capitalize', before)
    eq([cap('duct line', 'pro'), cap('duct line', ' '), cap('duct line'), cap('orld peace', 'w'), cap('s bar', 'café')].join('|'),
      'duct Line|Duct Line|Duct Line|orld Peace|s Bar')
    eq(cap('cafés don\'t'), 'Cafés Don\'t')
  })

  test('H-25: text and its bytes share one content digest, and sRGB decodes by its transfer function', async () => {
    const lin = v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
    eq(Array.from({ length: 256 }, (_, i) => css.srgbToLinear(i / 255) === lin(i / 255)).every(Boolean), true)
    const images = await load('src/capture/images.ts')
    const text = 'x'.repeat(40) + 'éÿ'
    eq(images.contentKey(text), images.contentKey(Uint8Array.from(text, ch => ch.charCodeAt(0))))
  })

  test('S-08: a tile grid over millions of tiles is found in a few steps and stays under the cap', async () => {
    const images = await load('src/capture/images.ts')
    const { RasterBudget } = await load('src/capture/raster/canvaspaint.ts')
    const run = count => ({ first: 0, step: 0.01, count, size: 0.01 })
    for (const [cx, cy] of [[2.5e9, 2.5e9], [2.5e9, 1], [10, 2.5e9], [3000, 3000], [60, 40]]) {
      const g = images.tileGrid(run(cx), run(cy), new RasterBudget())
      ok(g.xs.length * g.ys.length <= 2000 && g.xs.length * g.ys.length > 1000, `${cx} × ${cy}: ${g.xs.length} × ${g.ys.length} blocks`)
    }
  })

  // Shadows
  test('S-N07: box-shadow and text-shadow keep at most 32 layers', () => {
    const layers = Array.from({ length: 200 }, (_, j) => `rgba(0, 0, 0, 0.${10 + j % 80}) ${j % 7}px ${j % 5}px 120px 0px`).join(', ')
    eq(css.parseCSSBoxShadow(layers).length, 32)
  })

  // Radii and boxes
  test('H-09: radii inset and clamp to their box, and a corner rounds or grows by one rule', () => {
    eq(JSON.stringify(css.insetBorderRadius({ all: 10 }, 4, 12, 0, 2)), JSON.stringify({ topLeft: { h: 8, v: 6 }, topRight: { h: 0, v: 6 }, bottomRight: { h: 0, v: 10 }, bottomLeft: { h: 8, v: 10 } }))
    eq(JSON.stringify(css.clampRadiusToBox({ topLeft: { h: 30, v: 30 }, topRight: { h: 30, v: 30 } }, 40, 100)),
      JSON.stringify({ topLeft: { h: 20, v: 20 }, topRight: { h: 20, v: 20 }, bottomRight: { h: 0, v: 0 }, bottomLeft: { h: 0, v: 0 } }))
    eq([{ h: 4, v: 4 }, { h: 4, v: 0 }, { h: 0, v: 4 }].map(c => types.rounds(c)).join(), 'true,false,false')
    eq(JSON.stringify([types.growCorner({ h: 2, v: 4 }, -3), types.growCorner({ h: 0, v: 5 }, 3), types.growCorner({ h: 2, v: 4 }, 3)]),
      '[{"h":0,"v":1},{"h":0,"v":0},{"h":5,"v":7}]')
  })

  test('H2-10: a whole radius grows or shrinks through one helper', () => {
    const rr = { tl: { h: 10, v: 10 }, tr: { h: 10, v: 0 }, br: { h: 0, v: 0 }, bl: { h: 3, v: 6 } }
    eq(JSON.stringify(types.growRadius(rr, -4)), JSON.stringify({ tl: { h: 6, v: 6 }, tr: { h: 0, v: 0 }, br: { h: 0, v: 0 }, bl: { h: 0, v: 2 } }))
    eq(JSON.stringify(types.growRadius(rr, 5).br), JSON.stringify({ h: 0, v: 0 }), 'a square corner stays square')
  })

  test('H-11: one reader for an element\'s four border, padding and margin sides', () => {
    const s = { borderTopWidth: '4px', borderRightWidth: '8px', borderBottomWidth: '0px', borderLeftWidth: '12px',
      paddingTop: '16px', paddingRight: '0px', paddingBottom: '4px', paddingLeft: '8px', marginTop: '8px' }
    // in pt, 0.75 per px
    eq(JSON.stringify(css.insetBox('content-box', s, { x: 0, y: 0, w: 100, h: 100 })), JSON.stringify({ x: 15, y: 15, w: 79, h: 82, radius: undefined }))
    eq(JSON.stringify([css.boxSides(s, 'border'), css.boxSides(s, 'padding'), css.boxSides(s, 'margin'), css.contentInsets(s)]),
      JSON.stringify([[3, 6, 0, 9], [12, 0, 3, 6], [6, 0, 0, 0], [15, 6, 3, 15]]))
  })

  test('D-17: a rounded clip draws the one rounded-rect path a border band uses', () => {
    const rr = { tl: { h: 10, v: 6 }, tr: { h: 0, v: 0 }, br: { h: 8, v: 8 }, bl: { h: 5, v: 0 } }
    const rounded = new PdfDoc(200, 200), band = new PdfDoc(200, 200)
    rounded.set_clip_rounded_rect(10, 20, 100, 50, rr.tl, rr.tr, rr.br, rr.bl)
    band.set_clip_path(types.roundedRectOps(10, 20, 100, 50, rr), false)
    eq(rounded.allPageBufs.flat().filter(l => l !== 'h').join(' | '), band.allPageBufs.flat().join(' | '))
  })

  // Clip paths and path data
  const noBorder = { borderTopWidth: '0px', paddingTop: '0px', marginTop: '0px' }

  test('D-09: inset() round radii expand like border-radius, three values included', () => {
    const radii = v => {
      const r = clip.parseClipPath(v, { x: 0, y: 0, w: 300, h: 300 }, noBorder).radius
      return ['topLeft', 'topRight', 'bottomRight', 'bottomLeft'].map(k => `${r[k].h * 4 / 3}/${r[k].v * 4 / 3}`).join(' ')
    }
    eq(radii('inset(0px round 10px 20px 30px)'), '10/10 20/20 30/30 20/20')
    eq(radii('inset(0px round 10px 20px 30px / 5px 6px 7px)'), '10/5 20/6 30/7 20/6')
    eq(radii('inset(0px round 10px 20px)'), '10/10 20/20 10/10 20/20')
    eq(radii('inset(0px round 10px 20px 30px 40px)'), '10/10 20/20 30/30 40/40')
  })

  test('D3-04: inset() round radii scale down together where adjacent ones overlap, as border-radius does', () => {
    // a 200 x 40 px box
    const radii = v => {
      const r = clip.parseClipPath(v, { x: 0, y: 0, w: 150, h: 30 }, noBorder).radius
      return ['topLeft', 'topRight', 'bottomRight', 'bottomLeft'].map(k => `${+(r[k].h * 4 / 3).toFixed(3)}/${+(r[k].v * 4 / 3).toFixed(3)}`).join(' ')
    }
    eq(radii('inset(0px round 9999px)'), '20/20 20/20 20/20 20/20')
    eq(radii('inset(0px round 24px)'), '20/20 20/20 20/20 20/20')
    eq(radii('inset(0px round 60px 0px)'), '40/40 0/0 40/40 0/0')
  })

  test('D-15: circle() and ellipse() extents are the radial-gradient ones', () => {
    const box = v => { const r = clip.parseClipPath(v, { x: 0, y: 0, w: 200, h: 100 }, noBorder); return [r.w / 2, r.h / 2].map(r2).join() }
    eq(box('circle(at 30% 30%)'), '30,30')
    eq(box('circle(farthest-side at 30% 30%)'), '140,140')
    eq(box('ellipse(closest-side farthest-side at 30% 30%)'), '60,70')
    eq(box('ellipse(closest-corner farthest-corner at 30% 30%)'), '84.85,98.99')
  })

  test('H-17: one translate and one bounds for path segments', () => {
    eq(path2(clip.parseClipPath('polygon(0px 0px, 100% 0px, 0px 100%)', { x: 10, y: 20, w: 30, h: 40 }, noBorder).ops), 'm 10,20 | l 40,20 | l 10,60')
    const ops = [{ op: 'm', args: [1, 2] }, { op: 'c', args: [5, -1, 7, 9, 3, 4] }]
    eq(path2(types.translateOps(ops, 10, 100)), 'm 11,102 | c 15,99,17,109,13,104')
    eq(JSON.stringify(types.opsBounds(ops)), JSON.stringify({ x: 1, y: -1, w: 6, h: 10 }))
  })

  test('B-09: S and T after a move or a line start from the current point', () => {
    eq(path('M0 0 C0 0 10 0 10 10 L20 10 S30 30 30 30'), 'm 0,0 | c 0,0,10,0,10,10 | l 20,10 | c 20,10,30,30,30,30')
    eq(path('M0 0 C0 0 10 0 10 10 H20 S30 30 30 30'), 'm 0,0 | c 0,0,10,0,10,10 | l 20,10 | c 20,10,30,30,30,30')
    eq(path('M0 0 C0 0 10 0 10 10 M20 10 S30 30 30 30'), 'm 0,0 | c 0,0,10,0,10,10 | m 20,10 | c 20,10,30,30,30,30')
    eq(path('M0 0 Q5 10 10 0 L20 0 T30 0'), 'm 0,0 | c 3.33,6.67,6.67,6.67,10,0 | l 20,0 | c 20,0,23.33,0,30,0')
    eq(path('M0 0 Q5 10 10 0 V5 T20 5'), 'm 0,0 | c 3.33,6.67,6.67,6.67,10,0 | l 10,5 | c 10,5,13.33,5,20,5')
    // a curve of the same kind still reflects
    eq(path('M0 0 C0 0 10 0 10 10 S30 30 30 30'), 'm 0,0 | c 0,0,10,0,10,10 | c 10,20,30,30,30,30')
  })

  test('B-31: an arc whose end point is its start point is omitted', () => {
    eq(path('M10 10 A5 5 0 0 1 10 10 l5 0'), 'm 10,10 | l 15,10')
    eq(path('M10 10 a5 5 0 1 0 0 0 L20 20'), 'm 10,10 | l 20,20')
  })

  test('B2-20: path data that does not open with a moveto is in error from its start and draws nothing', () => {
    eq(['L 10 10 L 90 90', '10 10 M 0 0 L 5 5', ',M 0 0 L 5 5'].map(d => clip.parseSvgPath(d).length).join(), '0,0,0')
    eq(JSON.stringify(clip.parseSvgPath(' \n m 1 1 l 2 2')), JSON.stringify([{ op: 'm', args: [1, 1] }, { op: 'l', args: [3, 3] }]))
  })

  // the segments parsed, each an op and its rounded numbers; every expectation is Chrome's computed d for the same data
  const segs = d => clip.parseSvgPath(d).map(s => `${s.op}${s.args.map(r2).join(',')}`).join(' ')
  test('O3-16: path data draws up to its first error, the command in error and all after it dropped', () => {
    eq(segs('M 0 0 L 10 10 X 20 20 L 30 30'), 'm0,0 l10,10')
    eq(segs('M 0 0 L 10 10 20'), 'm0,0 l10,10')
    eq(segs('M0 0L5'), 'm0,0')
    eq(segs('M 0 0 Z 5 5'), 'm0,0 h')
    eq(segs('M 0 0 H 10 10 V'), 'm0,0 l10,0 l10,0')
    eq(segs('M 0 0 A 5 5 0 2 0 10 10'), 'm0,0')
    eq(segs('M 0 0 L 1e39 0'), 'm0,0')
    for (const d of ['M 0,,0 L 5 5', 'M 1. 2 L 3 3', 'M 1e 2', 'M 1e+ 2', 'M,0 0']) eq(segs(d), '', d)
  })
  test('O3-16: separators, signs, dots and exponents read as Chrome reads them', () => {
    eq(segs('M 0 0 L 10 10 , L 5 5'), 'm0,0 l10,10 l5,5')
    eq(segs('M 0 0 L 10 10,'), 'm0,0 l10,10')
    eq(segs('M 0 0 L .5.5 L 1-2 L+5+5 L 1e1 2E-1'), 'm0,0 l0.5,0.5 l1,-2 l5,5 l10,0.2')
    // a dot with no digit after it, a second comma, and an e that starts a unit end the data
    for (const d of ['M 0 0 L 1. 2', 'M 0 0 L 5,,5', 'M 0 0 L 1em 2']) eq(segs(d), 'm0,0', d)
    eq(segs('M10 10 l 5 5 m 1 1 2 2'), 'm10,10 l15,15 m16,16 l18,18')
    eq(segs(' M 1 1 '), 'm1,1')
    eq(JSON.stringify(clip.parseSvgPath('M0 0A7 7 0 105 9.3').at(-1).args.slice(-2)), JSON.stringify([5, 9.3]), 'arc flags run together')
  })

  test('S3-01: pathData on a path( value that never closes runs in linear time', () => {
    // a backtracking scan takes seconds on this
    const open = 'path(' + ' '.repeat(1200)
    eq(clip.pathData(open), open)
    eq(clip.pathData('path( "M 0 0 L 10 10" )'), 'M 0 0 L 10 10')
  })

  test('H-07: an SVG number list splits at signs, second dots, commas and spaces', () =>
    eq(JSON.stringify(clip.svgNumbers('10-5 1.5.5,1e-5 -.5 +2')), JSON.stringify([10, -5, 1.5, 0.5, 0.00001, -0.5, 2])))

  test('B-V02: Z closes the subpath, and the writer strokes it closed with h', () => {
    const ops = clip.parseSvgPath('M10 10H60V60H10Z')
    eq(JSON.stringify(ops.at(-1)), JSON.stringify({ op: 'h', args: [] }))
    const d = new PdfDoc(100, 100)
    d.draw_path(ops, false, undefined, undefined, { color: [0, 0, 0], width: 10 })
    const text = allText(d.output())
    ok(/10 90 m\s+60 90 l\s+60 40 l\s+10 40 l\s+h\s+S/.test(text), text.match(/10 90 m[^]*?S/)?.[0])
  })

  test('B3-06: a path command 0 wide strokes nothing in the PDF, where 0 w is a hairline', () => {
    const square = [{ op: 'm', args: [10, 10] }, { op: 'l', args: [90, 10] }, { op: 'l', args: [90, 90] }, { op: 'h', args: [] }]
    const pdf = applyToPDF([{ type: 'path', page: 1, ops: square, fill: [0, 0, 255], stroke: [255, 0, 0], strokeWidth: 0 }], { config: { size: 'A4' }, security: null })
    const lines = readPdf(pdf).getPage(1).content().split('\n')
    ok(lines.includes('f') && !lines.some(l => /^(B\*?|S|0 w)$/.test(l)), lines.join(' | '))
  })

  // Transforms
  test('H-10: a matrix maps a point, and a box to the bounds of its mapped corners', async () => {
    const { applyAffine, transformBox } = await load('src/shared/affine.ts')
    eq(applyAffine([2, 0, 0, 3, 10, 20], 1, 1).join(), '12,23')
    // a quarter turn: x' = -y, y' = x
    eq(transformBox([0, 1, -1, 0, 0, 0], [0, 0, 2, 1]).join(), '-1,0,0,2')
  })

  test('H2-11: pivotAffine is translate(o) · m · translate(-o)', async () => {
    const { pivotAffine, applyAffine } = await load('src/shared/affine.ts')
    // a quarter turn about (10, 20) keeps the origin and turns what lies right of it to below it
    const m = pivotAffine([0, 1, -1, 0, 0, 0], 10, 20)
    eq(JSON.stringify([applyAffine(m, 10, 20), applyAffine(m, 11, 20)]), JSON.stringify([[10, 20], [10, 21]]))
  })

  // Gradients from CSS
  test('O-24: a px gradient stop is read in pt by the shared px reader, and still resolves against its box', () => {
    const stops = css.parseCSSGradient('linear-gradient(rgb(255,0,0) 30px, rgb(0,0,255))')?.stops
    eq(JSON.stringify(stops?.map(st => st.posPt)), JSON.stringify([22.5, undefined]))
    const box = css.resolveGradientBox(css.parseCSSGradient('linear-gradient(90deg, rgb(255,0,0) 30px, rgb(0,0,255) 60px)'), 75, 10)
    eq(JSON.stringify(box.stops.map(st => +st.position.toFixed(4))), JSON.stringify([0.3, 0.6]))
  })

  test('B2-V08: a color hint moves the blend\'s midpoint along CSS Images 4\'s curve', () => {
    const at = (value, t) => {
      const gradient = css.resolveGradientBox(css.parseCSSGradient(value), 200, 100)
      const rect = { type: 'rect', page: 1, x: 0, y: 0, w: 200, h: 100, gradient }
      return gradientAt(applyToPDF([rect], { config: { size: 'A4' }, security: null }), t).over
    }
    // Chrome: 102,0,152 / 65,0,189 / 38,0,217 at 30%, 50% and 70%
    const hinted = 'linear-gradient(90deg, rgb(255, 0, 0), 20%, rgb(0, 0, 255))'
    near(at(hinted, 0.2), [128, 0, 128], 'at the hint')
    near(at(hinted, 0.3), [103, 0, 152], 'at 30%')
    near(at(hinted, 0.5), [66, 0, 189], 'at 50%')
    near(at(hinted, 0.7), [36, 0, 219], 'at 70%')
    // a hint at a stop jumps to the far color there
    near(at('linear-gradient(90deg, rgb(255, 0, 0) 40%, 40%, rgb(0, 0, 255) 60%)', 0.45), [0, 0, 255], 'a hint at the first stop')
    // conic hints are angles or percentages of the turn
    const conic = css.parseCSSConicGradient('conic-gradient(rgb(255, 0, 0), 72deg, rgb(0, 0, 255))')
    eq(JSON.stringify(conic.stops.find(st => Math.abs(st.position - 0.2) < 1e-9)?.color), '[127.5,0,127.5,255]')
  })

  // Gradients in the PDF: stops are flat quintuples of position, r, g, b, a (channels 0-255)
  const fill = (type, stops, { angle = 0, straight = false } = {}) => {
    const d = new PdfDoc(300, 300)
    d.fill_with_gradient(d.add_gradient(type, angle, Float64Array.from(stops.flat()), 0.5, 0.5, 0.5, 0.5, undefined, undefined, straight), 20, 20, 200, 100)
    return d.output()
  }

  test('B2-06: the writer interpolates CSS stops premultiplied and cuts a list running past an end at its color there', () => {
    // a 200×100 linear fill at 90deg, sampled along its shading
    const linear = (stops, straight) => fill(0, stops, { angle: 90, straight })
    // rgba(255,0,0,.5) to blue, premultiplied: [128,64,191] over white at the middle (Chrome [125,63,192])
    const half = linear([[0, 255, 0, 0, 128], [1, 0, 0, 255, 255]])
    near(gradientAt(half, 0.5).over, [128, 64, 191], 'translucent red to blue at 50%')
    near(gradientAt(half, 0.25).over, [191, 96, 159], 'at 25% (Chrome [188,94,159])')
    // red -50% to blue 150%: the box shows the middle half of the ramp
    const past = linear([[-0.5, 255, 0, 0, 255], [1.5, 0, 0, 255, 255]])
    near(gradientAt(past, 0).over, [191, 0, 64], 'red -50%, blue 150% at 0')
    near(gradientAt(past, 1).over, [64, 0, 191], 'at 1')
    // a fade past the end to transparent: half-strength red where the box ends, red not black
    near(gradientAt(linear([[0, 255, 0, 0, 255], [2, 0, 0, 0, 0]]), 1).over, [255, 128, 128], 'red to transparent at 200%, at 1')
    // SVG (straight) cuts at the straight color: half red, half black
    near(gradientAt(linear([[0, 255, 0, 0, 255], [2, 0, 0, 0, 0]], true), 1).over, [191, 128, 128], 'straight, at 1')
    // a repeating gradient's 2,000 tiny spans aren't sampled: the functions stay about as long as the stop list
    const tiled = Array.from({ length: 2000 }, (_, i) => i % 2 ? [i / 1999, 0, 0, 255, 255] : [i / 1999, 255, 0, 0, 128])
    const pieces = (Buffer.from(linear(tiled)).toString('latin1').match(/\/FunctionType 2/g) ?? []).length
    ok(pieces < 2 * 2300, `${pieces} function pieces for 2,000 stops`)
  })

  // A background gradient tiled: its shading in tile space, drawn in each tile moved there (a tiling pattern's cells
  // drift by whole device pixels in viewers), the tiles one group composited once, a translucent one's alpha one mask
  {
    const tiled = (stops, w, h, tw, th) => {
      const d = new PdfDoc(300, 300)
      d.set_pdfa()
      d.fill_with_gradient(d.add_gradient(0, 90, Float64Array.from(stops)), 10, 10, w, h, { x: 10, y: 10, w: tw, h: th, stepX: tw, stepY: th })
      return d.output()
    }
    const opaque = tiled([0, 255, 0, 0, 255, 1, 0, 0, 255, 255], 100, 60, 25, 20), clear = tiled([0, 255, 0, 0, 204, 1, 0, 0, 255, 51], 100, 60, 25, 20)
    const many = tiled([0, 255, 0, 0, 255, 1, 0, 0, 255, 255], 280, 280, 3, 3)
    // what the page draws, and what its group draws: one tile's placement per tile (12 here) or per block of tiles
    const drawn = bytes => {
      const page = readPdf(bytes).getPage(1), doc = page.doc, res = doc.resolve(page.dict.get('Resources'))
      const forms = [...(doc.resolve(res.get('XObject')) ?? new Map()).values()].map(ref => doc.stream(doc.resolve(ref)).toString('latin1'))
      return { page: page.content(), forms, shadings: doc.resolve(res.get('Shading'))?.size ?? 0, masks: [...doc.resolve(res.get('ExtGState') ?? new Map()).keys()].length }
    }
    const placements = body => (body.match(/ cm 0 -\S+ \S+ \S+ re W n /g) ?? []).length
    test('A tiled gradient: one shading drawn once per tile, all in one group', () => {
      const o = drawn(opaque)
      eq(`${o.shadings} shading, ${o.forms.length} form, page ${/\/Fm\d+ Do/.test(o.page) ? 'draws it' : o.page}, ${placements(o.forms[0] ?? '')} tiles`,
        '1 shading, 1 form, page draws it, 12 tiles')
    })
    test('A tiled translucent gradient: its alpha one mask over the group, drawn the same way', () => {
      const c = drawn(clear)
      eq(`${c.shadings} shadings, ${c.masks} mask, page ${/\/TM\d+ gs\n\/Fm\d+ Do/.test(c.page) ? 'masks the group' : c.page}`,
        '2 shadings, 1 mask, page masks the group')
    })
    // the walker holds a tiling to its tile budget, so the writer draws every tile it's given
    test('A gradient tiled past 2,000 tiles draws every tile', () => {
      const m = drawn(many)
      eq(`${m.shadings} shading, ${m.forms.length} form, ${placements(m.forms[0] ?? '')} tiles`, '1 shading, 1 form, 8836 tiles')
    })
    const v = verapdf('4', { opaque: Buffer.from(opaque).toString('base64'), clear: Buffer.from(clear).toString('base64'), many: Buffer.from(many).toString('base64') })
    if (v) test('Tiled gradients pass PDF/A-4', () => eq(JSON.stringify(v), JSON.stringify({ opaque: 'PASS', clear: 'PASS', many: 'PASS' })))
  }

  // Dash patterns: where each dash or dot starts along a stroke `length` long from `from`, in pt
  const starts = (style, width, length, from) => {
    const p = types.dashPattern(style, width, length)
    const out = [], period = p.dash[0] + p.dash[1]
    for (let at = p.inset; at <= length - p.inset + 1e-6; at += period) out.push(+(from + at - (p.round ? width / 2 : 0)).toFixed(2))
    return out
  }
  const within = (got, want) => got.length === want.length && got.every((v, i) => Math.abs(v - want[i]) <= 0.3)

  // Chrome's print, measured: each dash's or dot's left edge along a border's top side, in pt
  test('F-22: a dashed 8px border\'s top, 162pt long, dashes as Chrome', () => {
    const got = starts('dashed', 6, 162, 30)
    ok(within(got, [30, 48.75, 67.5, 86.25, 105, 123.75, 142.5, 161.25, 180]), got.join())
  })
  test('F-22: a 150pt one too, its gaps stretched to end on a dash', () => {
    const got = starts('dashed', 6, 150, 30)
    ok(within(got, [30, 47.25, 64.5, 81.75, 99, 116.25, 133.5, 150.75, 168]), got.join())
  })
  test('F-22: a dashed 2px border, three widths long with two-width gaps, as Chrome', () => {
    const got = starts('dashed', 1.5, 153, 30)
    ok(got.length === 21 && within(got.slice(0, 6), [30, 37.5, 44.75, 52.25, 59.75, 67]) && Math.abs(got.at(-1) - 178.5) <= 0.3, got.join())
  })
  test('F-22: a dotted 6px border, round dots a width apart, the first at the corner, as Chrome', () => {
    const p = types.dashPattern('dotted', 4.5, 159)
    const got = starts('dotted', 4.5, 159, 30)
    ok(p.round && got.length === 18 && within(got.slice(0, 4), [30, 39.09, 48.18, 57.26]) && Math.abs(got.at(-1) - 184.5) <= 0.3, got.join())
  })
  test('F-22: a dotted 2px border, square dots', () => {
    const p = types.dashPattern('dotted', 1.5, 100)
    ok(!p.round && p.dash[0] === 1.5 && Math.abs(p.dash[1] - 1.5) < 0.1, JSON.stringify(p))
  })
  test('F-22: a stroke too short for two dashes is solid, as Chrome', () => ok(types.dashPattern('dashed', 6, 20) === null))
  test('F-22: a dotted stroke with room for one dot has a finite pattern', () => {
    const p = types.dashPattern('dotted', 4.5, 9)
    ok(p.dash.every(Number.isFinite), JSON.stringify(p))
  })
}
