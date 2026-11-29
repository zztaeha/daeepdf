// The template sanitizer and frame, checked by the DOM state they leave, then the font, CSS and preview items of the
// same template prep: the sanitizer injects into an inert document, where nothing a template carries can load or run
import { build } from 'esbuild'
import { existsSync, readFileSync } from 'node:fs'
import { browserUnavailable, hasTestFont, runSuitePage } from '../helpers/browser.mjs'
import { FONT, ROOT } from '../helpers/fixtures.mjs'
import { POPPLER, poppler, raster } from '../helpers/tools.mjs'

// L-3: template CSS the CSSOM writes back wrong, [as written, as it means]: a layered shorthand followed by a longhand
// as if its later layers took no value, a var() shorthand followed by one of its longhands as nothing
const l3 = css => '<!doctype html><html><head><meta charset="utf-8"><style>@font-face{font-family:T;src:url(font.ttf)}body{margin:0;font:16px/24px T}' +
  `:root{--m:30px;--f:20px/30px T}${css}</style></head><body><p class="c">Styled text</p><p>After</p></body></html>`
const L3 = {
  'a layered background with one size and repeat': [
    '.c{width:100px;height:60px;background:linear-gradient(red,red),linear-gradient(blue,blue);background-size:20px 20px;background-repeat:no-repeat}',
    '.c{width:100px;height:60px;background-image:linear-gradient(red,red),linear-gradient(blue,blue);background-size:20px 20px;background-repeat:no-repeat}'],
  'margin from a var() with one side after it': ['.c{margin:var(--m);margin-top:4px}', '.c{margin:4px 30px 30px}'],
  'font from a var() with a weight after it': ['.c{font:var(--f);font-weight:700}', '.c{font:700 20px/30px T}'],
}
// a Hebrew font without Latin, for per-glyph fallback; macOS ships one, elsewhere that check is skipped
const HEBREW = '/System/Library/Fonts/SFHebrew.ttf'

const SCRIPT = (fonts, hebrew) => `
const P = await import('./internals.js')
const inert = document.implementation.createHTMLDocument('')
const parse = html => P.parseSafeHTML(html, P.nextScopeId())
const sanitize = html => {
  const id = P.nextScopeId(), box = inert.createElement('div')
  P.safeInjectParsed(P.parseSafeHTML(html, id), box, id)
  return box
}
const out = {}
const section = async (name, fn) => { try { out[name] = await fn() } catch (e) { out[name] = { error: String(e && e.stack || e) } } }

// Fonts, first: no export before them has registered anything
if (${fonts}) {
  await section('S-N01', async () => {
    const evil = await D.fromHTML('<style>p{--z: @font-face { font-family: Evil; src: url(font.ttf) }}</style><p style="font-family:Evil">x</p>', { size: 'A4' })
    return { registered: D.list_registered_fonts().filter(f => f.includes('evil')), text: evil.commands.filter(c => c.type === 'text').length }
  })

  await section('S-N06', async () => {
    const texts = async html => (await D.fromHTML(html, { size: 'A4' })).commands.filter(c => c.type === 'text')
    const face = (family, src = 'font.ttf') => '<style>@font-face{font-family:' + family + ';src:url(' + src + ')}</style>'
    const fonts = {}
    // a family an earlier export declared, named by a later template that doesn't declare it
    await D.renderHTMLtoPDF(face('SecretCo') + '<p style="font-family:SecretCo">Alpha</p>', { size: 'A4' }, { security: null })
    fonts.later = [(await texts('<p style="font-family:SecretCo">Bravo</p>')).length, D.list_registered_fonts().filter(f => f.includes('secretco'))]
    // a capture leaves its fonts registered for the PDF writer, still out of another template's reach
    await texts(face('Kept') + '<p style="font-family:Kept">Charlie</p>')
    fonts.kept = (await texts('<p style="font-family:Kept">Delta</p>')).length
    // fallback inside one word: Hebrew after Latin, which the test font lacks
    if (${hebrew}) {
      await texts(face('HebCo', 'he.ttf') + '<p style="font-family:HebCo">שלום</p>')
      fonts.fallback = [...new Set((await texts(face('Mine') + '<p style="font-family:Mine">abcשלום</p>')).map(c => c.font.split('/').pop().toLowerCase()))]
    }
    return fonts
  })

  await section('O-09', async () => {
    const face = '<style>@font-face{font-family:T;src:url(font.ttf)}</style>'
    const text = 'Hamburgefonstiv 0123'
    const widths = async html => (await D.fromHTML(face + html, { size: 'A4' })).commands.filter(c => c.type === 'text').map(c => +c.maxWidth.toFixed(2))
    const all = [
      ...await widths('<span style="font-family:T;font-size:32px;white-space:nowrap">' + text + '</span>'),
      ...await widths('<span style="font:32px T;white-space:nowrap">' + text + '</span>'),
      ...await widths('<style>.t{font:32px T}</style><span class="t" style="white-space:nowrap">' + text + '</span>'),
      ...await widths('<style>.t{font:32px T!important}</style><span class="t" style="white-space:nowrap">' + text + '</span>'),
      ...await widths('<style>body{font-family:T;font-size:32px;white-space:nowrap}</style>' + text),
    ]
    // a pseudo-element with a font shorthand of its own, in a laid-out template
    const pv = document.createElement('div'); document.body.appendChild(pv)
    const pseudos = ['::before', '::after', '::first-letter', '::first-line', '::marker']
    const css = pseudos.map(p => 'li' + p + '{font:32px T;content:"x"}').join('')
    await D.previewHTML(face + '<style>' + css + '</style><ol><li>Ham</li></ol>', pv, { size: 'A4' })
    const li = pv.querySelector('iframe').contentDocument.querySelector('[data-tpdf-scope] li')
    const shown = pseudos.map(p => getComputedStyle(li, p).fontOpticalSizing)
    pv.remove()
    return { widths: all, pseudos: shown }
  })
}

await section('s01', () => {
  const framesets = ['<frameset><frame src="javascript:void 0"><noframes>n</noframes></frameset>',
    '<div id="lost"></div><frameset><frame src="javascript:void 0"></frameset>']
  return {
    bodies: framesets.map(h => parse(h).body?.localName ?? null),
    frames: framesets.map(h => sanitize(h).querySelectorAll('frame, frameset, noframes').length),
    kept: sanitize('<p id="k">kept</p>').querySelector('#k')?.textContent ?? null,
  }
})

// the scheme as the URL parser reads it: it drops tabs and newlines and leading control characters
await section('s02', () => {
  const bad = ['java&#9;script:void 0', 'java&#10;script:void 0', 'java&#13;script:void 0', '&#1;javascript:void 0',
    '&#31; JaVa&#9;ScRiPt:void 0', 'javascript:void 0', ' vbscript:x', 'vb&#9;script:x', 'data:text/html,x', 'da&#10;ta:text/html,x']
  const good = ['https://example.com/', '/path', 'rel.html', '#frag', 'mailto:a@example.com', 'tel:+46123', 'ftp://example.com/x', '']
  const png = 'data:image/png;base64,iVBORw0KGgo='
  const box = sanitize(bad.map((h, i) => '<a id="b' + i + '" href="' + h + '">b</a>').join('') +
    good.map((h, i) => '<a id="g' + i + '" href="' + h + '">g</a>').join('') +
    '<svg><a id="sx" xlink:href="java&#9;script:void 0"/><a id="sh" href="java&#10;script:void 0"/><a id="sk" xlink:href="https://example.com/"/>' +
    '<image id="si" href="' + png + '"/><image id="sxi" xlink:href="' + png + '"/><use id="su" href="da&#9;ta:image/svg+xml,x"/></svg>')
  const href = id => {
    const el = box.querySelector('#' + id)
    return el.getAttribute('href') ?? el.getAttributeNS('http://www.w3.org/1999/xlink', 'href')
  }
  return { bad: bad.map((_, i) => href('b' + i)), good: good.map((_, i) => href('g' + i)),
    svg: ['sx', 'sh', 'sk', 'si', 'sxi', 'su'].map(href).map(v => v === png ? 'png' : v) }
})

// a form only submits by a click or Enter in the preview: nothing says where to
await section('s03', () => {
  const png = 'data:image/png;base64,iVBORw0KGgo='
  const box = sanitize('<form id="f" action="javascript:void 0" target="_top" method="post"><input id="q" name="q" value="v">' +
    '<input id="s" type="submit" formaction="java&#9;script:void 0" formtarget="_top"><input id="im" type="image" src="https://example.com/i.png" formaction="javascript:void 0">' +
    '<button id="b" formaction="javascript:void 0">go</button><select name="c"><option>o</option></select><textarea name="t">t</textarea></form>' +
    '<a id="a" href="https://example.com/" target="_blank">x</a><img id="i1" src="java&#10;script:void 0"><img id="i2" src="' + png + '"><img id="i3" src="https://example.com/x.png">')
  const attrs = id => Array.from(box.querySelector('#' + id).attributes, a => a.name).sort().join()
  return { form: attrs('f'), submit: attrs('s'), image: attrs('im'), button: attrs('b'), link: attrs('a'),
    srcs: ['i1', 'i2', 'i3'].map(id => box.querySelector('#' + id).getAttribute('src')).map(v => v === png ? 'png' : v),
    controls: box.querySelectorAll('input, select, textarea, button').length }
})

// SMIL animation could set a link's href once the content is live; the PDF never animates
await section('sv01', () => {
  const box = sanitize('<svg width="10" height="10"><a id="a" href="https://example.com/"><set attributeName="href" to="javascript:void 0"/>' +
    '<animate attributeName="href" values="javascript:void 0"/><rect width="10" height="10"/></a>' +
    '<rect id="r" width="5" height="5"><animateTransform attributeName="transform" type="rotate" to="90"/><animateMotion path="M0 0H5"/></rect></svg>')
  return { smil: box.querySelectorAll('set, animate, animateTransform, animateMotion').length,
    href: box.querySelector('#a').getAttribute('href'), rects: box.querySelectorAll('rect').length }
})

// the template body's background is the canvas's, as the browser prints it: under every page, once
await section('b06', async () => {
  const tall = '<div style="height:2500px"></div>'
  const c = document.createElement('canvas'); c.width = c.height = 4
  c.getContext('2d').fillRect(0, 0, 4, 4)
  const color = await D.fromHTML('<style>body{background:rgb(1,2,3);border-top:6px solid rgb(250,0,0)}</style>' + tall, { size: 'A4' })
  const tiled = await D.fromHTML('<style>:root{background:url(' + c.toDataURL() + ') 0 0/20px 20px}</style>' + tall, { size: 'A4' })
  const pagesOf = cmds => [...new Set(cmds.map(cm => cm.page))].sort()
  // each page's fills of the color, and whether each covers the page
  return { pages: color.pageCount,
    fills: color.commands.filter(cm => cm.type === 'rect' && cm.fill?.join() === '1,2,3')
      .map(cm => [cm.page, cm.x <= 0 && cm.y <= 0 && cm.x + cm.w >= 595 && cm.y + cm.h >= 841]).sort((a, b) => a[0] - b[0]),
    // a box over pages draws its shape on each, the page cutting it: the border shows where its points fall on the page
    border: pagesOf(color.commands.filter(cm => JSON.stringify(cm).includes('250,0,0') && cm.ops.some(o => o.args.some((v, i) => i % 2 && v >= 0 && v <= 842)))),
    tiles: pagesOf(tiled.commands.filter(cm => cm.type === 'image' || cm.type === 'raw-image')) }
})

// which probe boxes a capture painted, by their red channel
const painted = async (html, reds) => {
  const fills = (await D.fromHTML(html, { size: 'A4' })).commands.filter(cm => cm.type === 'rect' && cm.fill)
  return reds.filter(red => fills.some(cm => cm.fill.join() === red + ',0,0'))
}

// template CSS stays inside its @scope, and can't read the host's non-theme html/body attributes
await section('s15', async () => {
  const text = parse('<style>.a{color:red}} html .esc{color:red} .b{content:"}"} @media print{.c{color:red}}} body .esc2{color:red}</style>')
    .querySelector('style').textContent
  const sheet = new CSSStyleSheet()
  sheet.replaceSync(text)
  const root = document.documentElement
  const set = { 'data-user': 'alice', 'data-theme': 'dark', 'data-bs-theme': 'dark', class: 'host-x' }
  for (const [k, v] of Object.entries(set)) root.setAttribute(k, v)
  document.body.setAttribute('data-tenant', 'acme')
  try {
    const css = '[data-user="alice"] :scope .leak{background:rgb(41,0,0)} [data-tenant="acme"] :scope .leak2{background:rgb(42,0,0)}' +
      '[data-theme="dark"] :scope .theme{background:rgb(43,0,0)} [data-bs-theme="dark"] :scope .bs{background:rgb(44,0,0)} .host-x :scope .cls{background:rgb(45,0,0)}'
    const divs = ['leak', 'leak2', 'theme', 'bs', 'cls'].map(c => '<div class="' + c + '" style="height:10px"></div>').join('')
    return { topLevel: [...sheet.cssRules].map(rule => rule.constructor.name),
      probed: await painted('<style>' + css + '</style>' + divs, [41, 42, 43, 44, 45]),
      mirrored: P.snapshotHost().htmlAttrs.map(a => a[0]).sort() }
  } finally {
    for (const k of Object.keys(set)) root.removeAttribute(k)
    document.body.removeAttribute('data-tenant')
  }
})

// the template's html/body selectors reach its root in chains and in minified nested blocks
await section('b22', async () => {
  const css = 'html body .b1{background:rgb(51,0,0)}html>body .b2{background:rgb(52,0,0)}@media screen{body .b3{background:rgb(53,0,0)}}' +
    ':root .b4{background:rgb(54,0,0)}body{margin:0}@media screen{html body>.b5{background:rgb(55,0,0)}}html , body .b6{background:rgb(56,0,0)}'
  return painted('<style>' + css + '</style>' + [1, 2, 3, 4, 5, 6].map(n => '<div class="b' + n + '" style="height:10px"></div>').join(''), [51, 52, 53, 54, 55, 56])
})

// the template's own <html> and <body> attributes apply to it, in the export and the preview
await section('b07', async () => {
  const html = '<html dir="rtl" lang="de" class="t"><head><style>body.dark .p{background:rgb(61,0,0)} .q:lang(de){background:rgb(62,0,0)}' +
    ' html.t .r{background:rgb(63,0,0)}</style></head><body class="dark" style="padding-top:40px"><div class="p" style="width:100px;height:10px"></div>' +
    '<div class="q" style="height:10px"></div><div class="r" style="height:10px"></div></body></html>'
  const fills = (await D.fromHTML(html, { size: 'A4' })).commands.filter(cm => cm.type === 'rect' && cm.fill && cm.fill[0] > 60 && cm.fill[0] < 64)
  const pv = document.createElement('div'); document.body.appendChild(pv)
  try {
    await D.previewHTML(html, pv, { size: 'A4' })
    const fd = pv.querySelector('iframe').contentDocument
    // html's attributes on the scope root, body's on the body stand-in inside it
    const scope = fd.querySelector('[data-tpdf-scope]'), body = scope.querySelector(':scope > tpdf-body'), p = fd.querySelector('.p')
    return { exportP: fills.filter(cm => cm.fill[0] === 61).map(cm => [Math.round(cm.x * 100) / 100, cm.y]), exportRed: fills.map(cm => cm.fill[0]).sort(),
      preview: [scope.dir, scope.lang, scope.className, body.className, getComputedStyle(body).paddingTop, getComputedStyle(p).direction,
        getComputedStyle(p).backgroundColor, Math.round(p.getBoundingClientRect().right)] }
  } finally {
    pv.remove()
  }
})

// a multi-format @font-face registers a file daeepdf can embed (only the .ttf, .otf and bare k5 files are served)
await section('b10', async () => {
  const srcs = {
    K1: 'url(k1.ttf) format("truetype"), url(k1.woff2) format("woff2")',
    K2: 'url(k2.eot);src:url(k2.eot?#iefix) format("embedded-opentype"),url(k2.woff2) format("woff2"),url(k2.ttf) format("truetype")',
    K3: 'url(k3.otf) format("opentype"), url(k3.woff) format("woff")',
    K4: 'url(k4.woff2), url(k4.ttf?v=2)',
    K5: 'url(k5)',
  }
  const drawn = []
  for (const [family, src] of Object.entries(srcs)) {
    const cmds = (await D.fromHTML('<style>@font-face{font-family:' + family + ';src:' + src + '}</style><p style="font:16px ' + family + '">Text</p>', { size: 'A4' })).commands
    if (cmds.some(cm => cm.type === 'text')) drawn.push(family)
  }
  return drawn
})

// a long word stays whole, as Chrome keeps it (its print shrinks the page to fit), unless the template breaks it
await section('b23', async () => {
  const face = '@font-face{font-family:T;src:url(font.ttf)}', FONT = '<style>' + face + '</style>'
  document.head.appendChild(document.createElement('style')).textContent = face
  await document.fonts.load('16px T')
  const probe = document.createElement('span')
  probe.style.cssText = 'font:16px T;white-space:pre'
  document.body.appendChild(probe)
  const width = t => { probe.textContent = t; return probe.getBoundingClientRect().width }
  const email = 'accounts.payable@examplecorp.se'
  // room for "Write to " and 25 characters of the address, or the address alone, not for both
  const w = Math.ceil(Math.max(width('Write to ' + email.slice(0, 25)), width(email))) + 2
  const fits = w < width('Write to ' + email)
  probe.remove()
  const texts = async (style, text) => (await D.fromHTML(FONT + '<div style="font:16px T;' + style + '">' + text + '</div>', { size: 'A4' }))
    .commands.filter(cm => cm.type === 'text')
  const token = 'abcdefghij'.repeat(4)
  const narrow = await texts('width:100px', token)
  const pv = document.createElement('div'); document.body.appendChild(pv)
  await D.previewHTML(FONT + '<p>' + token + '</p>', pv, { size: 'A4' })
  const card = pv.querySelector('iframe').contentDocument.querySelector('[data-tpdf-scope]')
  const preview = [getComputedStyle(card).overflowWrap, card.querySelectorAll('wbr').length]
  pv.remove()
  const authored = await texts('width:100px;overflow-wrap:break-word', token)
  return { fits, near: (await texts('width:' + w + 'px', 'Write to ' + email)).map(cm => cm.text.trim()),
    narrow: [new Set(narrow.map(cm => cm.y)).size, narrow.some(cm => cm.x + cm.maxWidth > 75.5)],
    authored: [new Set(authored.map(cm => cm.y)).size > 1, authored.every(cm => cm.x + cm.maxWidth <= 75.5)], preview }
})

// a host stylesheet link that is disabled, by attribute or by property, doesn't style templates
await section('b27', async () => {
  const link = href => {
    const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = href
    return l
  }
  const byAttr = link('b27-attr.css'), byProp = link('b27-prop.css'), on = link('b27-on.css')
  byAttr.setAttribute('disabled', '')
  await Promise.all([byProp, on].map(l => new Promise(res => { l.onload = l.onerror = res; document.head.appendChild(l) })))
  document.head.appendChild(byAttr)
  byProp.disabled = true
  try {
    return await painted([1, 2, 3].map(n => '<div class="d' + n + '" style="height:10px"></div>').join(''), [71, 72, 73])
  } finally {
    for (const l of [byAttr, byProp, on]) l.remove()
  }
})

// a } in an @font-face's quoted url or comment keeps the face whole, in the export and the preview
await section('d12', async () => {
  const css = '@font-face{font-family:BraceUrl;src:url("brand}v2.ttf")}.after{background:rgb(81,0,0)}' +
    '@font-face{font-family:BraceNote;/* } */src:url(note.ttf)}.after2{background:rgb(82,0,0)}'
  // the faces the sanitizer takes out of the CSS, which the preview writes into its frames' heads
  const found = []
  const text = P.parseSafeHTML('<style>' + css + '</style>', P.nextScopeId(), found).querySelector('style').textContent
  const faces = found.map(f => f.css)
  const sheet = new CSSStyleSheet()
  sheet.replaceSync(text)
  const cmds = (await D.fromHTML('<style>' + css + '</style><div class="after" style="height:10px"></div><div class="after2" style="height:10px"></div>' +
    '<p style="font:16px BraceUrl">Brace</p><p style="font:16px BraceNote">Note</p>', { size: 'A4' })).commands
  return { faces: faces.map(f => /brand\\}v2\\.ttf|note\\.ttf/.exec(f)?.[0] ?? f), preview: [...sheet.cssRules].map(rule => rule.constructor.name),
    painted: [81, 82].filter(red => cmds.some(cm => cm.type === 'rect' && cm.fill?.join() === red + ',0,0')),
    text: cmds.filter(cm => cm.type === 'text').map(cm => cm.text) }
})

// a <meta> after body content acts on the document it lands in; a referrer policy would leak the host URL
await section('s14', () => {
  const box = sanitize('<p>x</p><meta id="m1" http-equiv="refresh" content="0;url=https://example.com/"><meta id="m2" name="referrer" content="unsafe-url">' +
    '<meta id="m3" name=" Referrer " content="unsafe-url"><meta id="m4" http-equiv="Content-Security-Policy" content="img-src *">' +
    '<meta id="k1" itemprop="name" content="Invoice"><meta id="k2" name="description" content="d">' +
    '<img id="i" src="https://example.com/x.png" referrerpolicy="unsafe-url"><a id="a" href="https://example.com/" referrerpolicy="unsafe-url">a</a>')
  return { metas: [...box.querySelectorAll('meta')].map(m => m.id),
    policies: ['i', 'a'].map(id => box.querySelector('#' + id).getAttribute('referrerpolicy')), src: box.querySelector('#i').getAttribute('src') }
})

// a class, lang, id or data attribute on the template html/body matches as a selector's first compound
await section('O-02', async () => {
  const red = async (html, n) => (await D.fromHTML(html, { size: 'A4' })).commands.some(c => c.type === 'rect' && c.fill?.join() === n + ',0,0')
  const x = '<div class="x" style="height:10px"></div>'
  return [
    await red('<html><body class="dark"><style>.dark .x{background:rgb(21,0,0)}</style>' + x + '</body></html>', 21),
    await red('<html><body class="dark"><style>.dark > .x{background:rgb(22,0,0)}</style>' + x + '</body></html>', 22),
    await red('<html class="theme"><body><style>.theme .x{background:rgb(23,0,0)}</style>' + x + '</body></html>', 23),
    await red('<html lang="de"><body><style>:lang(de) .x{background:rgb(24,0,0)}</style>' + x + '</body></html>', 24),
    await red('<html><body class="page"><style>.page{background:rgb(25,0,0)}</style><p>x</p></body></html>', 25),
    await red('<html><body id="app"><style>#app .x{background:rgb(26,0,0)}</style>' + x + '</body></html>', 26),
    await red('<html data-theme="dark"><body><style>[data-theme=dark] .x{background:rgb(27,0,0)}</style>' + x + '</body></html>', 27),
    // a sibling of the root is no part of the template, and a namespace prefix stays valid
    await red('<html><body class="dark"><style>.dark + .x{background:rgb(28,0,0)}</style>' + x + '</body></html>', 28),
    await red('<html><body class="dark"><style>*|*.dark .x, html .x{background:rgb(29,0,0)}</style>' + x + '</body></html>', 29),
  ]
})

// The preview, checked by the frames it leaves
await section('S-N05', async () => {
  document.documentElement.className = 'probe'
  const card = async html => {
    const box = document.createElement('div'); document.body.appendChild(box)
    await D.previewHTML(html, box, { size: 'A4' })
    const doc = box.querySelector('iframe').contentDocument
    const shown = { fonts: Array.from(doc.head.querySelector('[data-tpdf-fonts]').sheet.cssRules, r => r.constructor.name),
      outline: getComputedStyle(doc.documentElement).outlineStyle }
    box.remove()
    return shown
  }
  try {
    return [
      await card('<style>a { &::before { content: "@font-face {" } }\\nhtml.probe { outline: 3px solid rgb(1, 2, 3) }</style><p>hello</p>'),
      await card('<style>@font-face { font-family: T; src: url(font.ttf) } html.probe { outline: 3px solid rgb(1, 2, 3) }</style><p>hello</p>'),
    ]
  } finally {
    document.documentElement.className = ''
  }
})

await section('O-01', async () => {
  const block = '<div style="height:20px;background:rgb(1,0,0)"></div>'
  const rect = async html => (await D.fromHTML(html, { size: 'A4' })).commands.filter(c => c.type === 'rect' && c.fill?.join() === '1,0,0')
    .map(c => [+c.x.toFixed(2), +c.w.toFixed(2)])[0]
  const pv = document.createElement('div'); document.body.appendChild(pv)
  await D.previewHTML('<style>body{padding:40px}</style>' + block, pv, { size: 'A4' })
  const preview = Math.round(pv.querySelector('iframe').contentDocument.querySelector('[data-tpdf-scope]').getBoundingClientRect().width)
  pv.remove()
  return { css: await rect('<style>body{padding:40px}</style>' + block), inline: await rect('<html><body style="padding:40px">' + block + '</body></html>'),
    border: await rect('<style>body{border:10px solid}</style>' + block), preview,
    pages: (await D.fromHTML('<style>body{padding:20mm}</style><p>One line</p>', { size: 'A4' })).pageCount }
})

await section('O-04', async () => {
  const pv = document.createElement('div'); document.body.appendChild(pv)
  await D.previewHTML('<form><input name="q" value="v"><button>Go</button></form>', pv, { size: 'A4' })
  const win = pv.querySelector('iframe').contentWindow
  let prevented = null
  // runs after any capturing listener, and cancels the submission itself so this page never navigates
  win.addEventListener('submit', e => { prevented = e.defaultPrevented; e.preventDefault() })
  win.document.querySelector('form').requestSubmit()
  pv.remove()
  return prevented
})

await section('O-03', async () => {
  const box = '<div style="width:10rem;height:10px;background:rgb(3,0,0)"></div>'
  const width = async html => (await D.fromHTML(html, { size: 'A4' })).commands.find(c => c.type === 'rect' && c.fill?.join() === '3,0,0')?.w
  const pv = document.createElement('div'); document.body.appendChild(pv)
  await D.previewHTML('<style>html{font-size:10px}</style>' + box, pv, { size: 'A4' })
  const shown = pv.querySelector('iframe').contentDocument.querySelector('[data-tpdf-scope] div').getBoundingClientRect().width
  pv.remove()
  return {
    rem: await width('<style>html{font-size:10px}</style>' + box),
    em: await width('<style>html{font-size:10px}body{font-size:80%}</style>' + box.replace('10rem', '10em')),
    list: await width('<style>html, body{font-size:10px}</style>' + box),
    media: await width('<style>@media screen{html{font-size:12px}}</style>' + box),
    variable: await width('<style>:root{--base:10px}html{font-size:var(--base)}</style>' + box),
    preview: shown * 0.75,
  }
})

if (${fonts}) await section('L-3', async () => {
  const pdfs = {}
  for (const [name, pages] of Object.entries(${JSON.stringify(Object.fromEntries(Object.entries(L3).map(([k, pair]) => [k, pair.map(l3)])))})) {
    pdfs[name] = []
    for (const html of pages) pdfs[name].push(toB64((await D.pdf.render(html)).bytes))
  }
  return pdfs
})

// last: it scrolls the page
await section('S-N12', async () => {
  // 30 lines of 37px fill an A4 page
  const page = '<p style="margin:0;height:37px">line</p>'.repeat(30)
  const counts = box => Array.from(box.querySelectorAll('iframe'), f => f.contentDocument.body.querySelectorAll('*').length)
  const preview = async pages => {
    const box = document.createElement('div'); document.body.prepend(box)
    await D.previewHTML(page.repeat(pages), box, { size: 'A4' })
    return box
  }
  const cards = {}
  for (const pages of [8, 16, 48]) {
    const box = await preview(pages)
    cards[pages] = { cards: box.querySelectorAll(':scope > [data-tpdf-page]').length, frames: counts(box) }
    box.remove()
  }
  // the last page, scrolled to, is filled as it comes into reach and the first lets its frame go; a new render
  // swaps the cards in reach at once, and the first page, scrolled back to, shows that render too
  const box = await preview(16)
  const all = box.querySelectorAll(':scope > [data-tpdf-page]'), last = all[15]
  const root = card => card.querySelector('iframe')?.contentDocument?.body.querySelector('[data-tpdf-scope]')
  const until = async done => { for (let i = 0; i < 100 && !done(); i++) await new Promise(r => setTimeout(r, 50)) }
  last.scrollIntoView()
  await until(() => root(last) && !all[0].querySelector('iframe'))
  cards.scrolled = { last: root(last) ? [root(last).querySelectorAll('p').length, Math.round(-parseFloat(root(last).parentElement.style.top) / (841.89 * 4 / 3))] : null,
    first: !!all[0].querySelector('iframe') }
  await D.previewHTML(page.replaceAll('line', 'next').repeat(16), box, { size: 'A4' })
  const text = card => root(card)?.querySelector('p').textContent ?? null
  cards.rendered = text(last)
  all[0].scrollIntoView()
  await until(() => root(all[0]))
  cards.back = [text(all[0]), !!last.querySelector('iframe')]
  box.remove()
  return cards
})

return out
`

export default async function ({ test, eq, ok }) {
  const why = browserUnavailable()
  if (why) { console.log(`  browser/sanitizer: skipped, ${why}`); return }
  const internals = (await build({
    stdin: { contents: `export * from './src/capture/prep.ts'\nexport * from './src/capture/frame.ts'`, resolveDir: ROOT, loader: 'ts' },
    bundle: true, write: false, format: 'esm', target: 'es2022', logLevel: 'error',
  })).outputFiles[0].text
  const fonts = hasTestFont(), hebrew = fonts && existsSync(HEBREW)
  const font = fonts ? readFileSync(FONT) : null
  // brand}v2.ttf arrives percent-encoded
  const faces = font ? Object.fromEntries(['k1.ttf', 'k2.ttf', 'k3.otf', 'k4.ttf', 'k5', 'brand%7Dv2.ttf', 'note.ttf'].map(f => [f, { body: font, type: 'font/ttf' }])) : {}
  const sheets = Object.fromEntries(['attr', 'prop', 'on'].map((k, i) => [`b27-${k}.css`, `.d${i + 1}{background:rgb(${71 + i},0,0)}`]))
  const r = await runSuitePage(test, { script: SCRIPT(fonts, hebrew), files: {
    'internals.js': internals, ...faces, ...sheets, ...hebrew && { 'he.ttf': readFileSync(HEBREW) },
  } })
  if (!r) return
  const json = v => JSON.stringify(v)

  test('S-01: a frameset template becomes an empty body, no frame reaches the page', () =>
    eq(json(r.s01), json({ bodies: ['body', 'body'], frames: [0, 0], kept: 'kept' })))
  test('S-02: a script scheme hidden by tabs, newlines or control characters loses its href; ordinary links stay', () =>
    eq(json(r.s02), json({ bad: Array(10).fill(null),
      good: ['https://example.com/', '/path', 'rel.html', '#frag', 'mailto:a@example.com', 'tel:+46123', 'ftp://example.com/x', ''],
      svg: [null, null, 'https://example.com/', 'png', 'png', null] })))
  test('S-03: forms lose action, formaction and their targets, script-scheme src goes; controls, link targets and data: images stay', () =>
    eq(json(r.s03), json({ form: 'id,method', submit: 'id,type', image: 'id,src,type', button: 'id', link: 'href,id,target',
      srcs: [null, 'png', 'https://example.com/x.png'], controls: 6 })))
  test('S-V01: SVG animation elements are removed, the link and shapes around them stay', () =>
    eq(json(r.sv01), json({ smil: 0, href: 'https://example.com/', rects: 2 })))
  test('B-06: the template body background covers every page once, its border stays on page 1', () =>
    eq(json(r.b06), json({ pages: 3, fills: [[1, true], [2, true], [3, true]], border: [1], tiles: [1, 2, 3] })))
  test('S-15: a stray } can\'t move a rule out of @scope; template CSS sees host theme attributes, not ids', () =>
    eq(json(r.s15), json({ topLevel: ['CSSScopeRule'], probed: [43, 44, 45], mirrored: ['class', 'data-bs-theme', 'data-theme'] })))
  test('S-15/B-22: html and body rules apply in chains, with child combinators and in minified @media', () =>
    eq(json(r.b22), json([51, 52, 53, 54, 55, 56])))
  test('S-15/B-07: the template\'s html/body dir, lang, class and style apply in the export and the preview', () =>
    eq(json(r.b07), json({ exportP: [[521.25, 30]], exportRed: [61, 62, 63],
      preview: ['rtl', 'de', 't', 'dark', '40px', 'rtl', 'rgb(61, 0, 0)', 795] })))
  if (fonts) test('B-10: the TTF/OTF in a multi-format src list is the one registered, the first url() otherwise', () =>
    eq(json(r.b10), json(['K1', 'K2', 'K3', 'K4', 'K5'])))
  if (fonts) test('B-23: a long word that fits the next line moves there whole; one too long stays whole, unless the template breaks it', () =>
    eq(json(r.b23), json({ fits: true, near: ['Write to', 'accounts.payable@examplecorp.se'], narrow: [1, true], authored: [true, true],
      preview: ['normal', 0] })))
  test('B-27: a disabled host stylesheet link doesn\'t style templates, an enabled one still does', () => eq(json(r.b27), json([73])))
  if (fonts) test('D-12: a } inside an @font-face url or comment keeps the face, its font and the rules after it', () =>
    eq(json(r.d12), json({ faces: ['brand}v2.ttf', 'note.ttf'], preview: ['CSSScopeRule'], painted: [81, 82], text: ['Brace', 'Note'] })))
  test('S-14: http-equiv and referrer <meta>s and referrerpolicy are removed; microdata and description metas stay', () =>
    eq(json(r.s14), json({ metas: ['k1', 'k2'], policies: [null, null], src: 'https://example.com/x.png' })))
  test('O-02: a class, lang, id or data attribute on the template html/body matches as a selector\'s first compound', () =>
    eq(json(r['O-02']), json([true, true, true, true, true, true, true, false, true])))

  // Fonts: a template reaches only the fonts it declares
  if (fonts) {
    test('S-N01: @font-face text inside a custom property registers no font', () => eq(json(r['S-N01']), json({ registered: [], text: 0 })))
    const n06 = r['S-N06']
    test('S-N06: a later template that never declares an earlier export\'s font draws nothing in it', () =>
      eq(json([n06.later, n06.kept]), json([[0, []], 0]), n06.error))
    if (hebrew) test('S-N06: a missing glyph falls back only to the template\'s own fonts', () => eq(json(n06.fallback), json(['mine']), n06.error))
    const o09 = r['O-09']
    test('O-09: a font shorthand, !important or not, and the root\'s own text lay out at one optical size, as the PDF draws them', () =>
      ok(o09.widths?.length === 5 && o09.widths.every(w => w === o09.widths[0]), json(o09)))
    test('O-09: a pseudo-element with its own font shorthand keeps its optical sizing, which the PDF draws', () =>
      eq(o09.pseudos?.join(), 'auto,auto,auto,auto,auto', o09.error))
  }

  // The preview
  test('S-N05: a preview frame\'s head holds only the template\'s own @font-face rules', () =>
    eq(json(r['S-N05']), json([{ fonts: [], outline: 'none' }, { fonts: ['CSSFontFaceRule'], outline: 'none' }])))
  const o01 = r['O-01']
  test('O-01: a template body padding is inside the page width, not added to it', () => eq(json([o01.css, o01.inline]), '[[30,536.25],[30,536.25]]', o01.error))
  test('O-01: a template body border is inside the page width', () => eq(json(o01.border), '[7.5,581.25]', o01.error))
  test('O-01: a preview page keeps the page width under a body padding', () => eq(o01.preview, 795, o01.error))
  test('O-01: a body padding adds no blank page', () => eq(o01.pages, 1, o01.error))
  test('O-04: a form in a preview never submits into the host page', () => eq(r['O-04'], true))
  const o03 = r['O-03']
  test('O-03: rem follows the template\'s html font-size, also in a list, in @media and through a custom property', () =>
    eq(json([o03.rem, o03.list, o03.media, o03.variable, o03.preview]), json([75, 75, 90, 75, 75]), o03.error))
  test('O-03: a body font-size percentage resolves against the template\'s html font-size', () => eq(o03.em, 60, o03.error))
  const n12 = r['S-N12']
  test('S-N12: up to ten pages every card is filled, as before', () => eq(json([n12[8]?.cards, n12[8]?.frames.length]), json([8, 8]), n12.error))
  // each filled card holds one copy of the content: 30 lines and a page-break spacer a page, and its wrappers
  test('S-N12: past ten pages only the cards in reach hold the content, however many pages there are', () =>
    ok(n12[16]?.cards === 16 && n12[48].cards === 48 && n12[16].frames.length <= 3 && n12[48].frames.length === n12[16].frames.length &&
      [[16, n12[16]], [48, n12[48]]].every(([pages, { frames }]) => frames.every(n => n <= pages * 31 + 10)), json([n12[16], n12[48], n12.error])))
  test('S-N12: a card scrolled into reach shows its page of the latest render, a card left behind lets its frame go', () =>
    eq(json([n12.scrolled, n12.rendered, n12.back]), json([{ last: [480, 15], first: false }, 'next', ['next', false]]), n12.error))

  // Template CSS: each form's words with their boxes and its blue pixels at 72 dpi, alike where both print alike
  if (fonts && POPPLER) {
    const printed = b64 => {
      const pdf = Buffer.from(b64, 'base64')
      const words = [...poppler('pdftotext', ['-bbox', pdf, '-']).toString().matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]*)</g)]
        .map(m => `${m[5]} ${m.slice(1, 5).map(v => (+v).toFixed(1)).join(' ')}`)
      const { px } = raster(pdf, ['-r', '72', '-f', '1', '-l', '1'])
      let blue = 0
      for (let o = 0; o < px.length; o += 3) if (px[o] < 80 && px[o + 1] < 80 && px[o + 2] > 150) blue++
      return `${words.join('; ')} | blue ${blue}`
    }
    for (const name of Object.keys(L3)) test(`L-3: ${name} prints as written`, () => {
      if (r['L-3'].error) throw new Error(r['L-3'].error)
      const [a, b] = r['L-3'][name].map(printed)
      ok(a === b, `written ${a}\nexpanded ${b}`)
    })
  }
}
