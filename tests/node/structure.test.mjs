// Document structure: the tag tree and its parent tree, outlines, destinations and links, as a reader finds them
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { readPdf } from '../helpers/pdfread.mjs'
import { WASM, requireFont } from '../helpers/fixtures.mjs'
import { removeDir, tempDir } from '../helpers/tmp.mjs'

const NS = 'http://iso.org/pdf2/ssn'

export default async function ({ test, eq, ok, load }) {
  const { PdfDoc, applyToPDF, initEngine, register_font_raw } = await load('tests/helpers/entry.ts')
  await initEngine(readFileSync(WASM))
  register_font_raw('Inter', new Uint8Array(readFileSync(requireFont())))
  const str = v => v?.str?.toString('latin1')
  // a PDF text string, UTF-16BE after its BOM, else ASCII
  const readText = v => {
    const b = Buffer.from(v.str)
    return b[0] === 0xFE && b[1] === 0xFF ? b.subarray(2).swap16().toString('utf16le') : b.toString('latin1')
  }
  // a document of `nodes`, each marking one line of text on page 1, top to bottom
  const tagged = (nodes, setup = () => {}) => {
    const d = new PdfDoc(200, 300)
    d.set_font('Inter', 'normal', 400); d.set_font_size(12)
    nodes.forEach((n, i) => { d.begin_marked_content(n.tag, i); d.text('x', 10, 20 + 40 * i, 'alphabetic'); d.end_marked_content() })
    setup(d)
    d.set_struct_tree({ tag: 'Root', kids: nodes })
    const bytes = d.output(), pdf = readPdf(bytes), r = pdf.doc
    return { bytes, pdf, r, get: (v, k) => r.resolve(r.resolve(v).get(k)) }
  }
  const reader = bytes => { const pdf = readPdf(bytes), r = pdf.doc; return { pdf, r, get: (v, k) => r.resolve(r.resolve(v).get(k)) } }

  // The tag tree
  test('a tagged document is one Document element, every element in the PDF 2.0 namespace', () => {
    const { pdf, get } = tagged([{ tag: 'P', kids: [{ mcid: 0, page: 1 }] }])
    const root = pdf.catalogEntry('StructTreeRoot'), doc = get(root, 'K')
    eq(doc.get('S').name, 'Document')
    const p = get(doc, 'K')
    eq(p.get('S').name, 'P')
    eq([doc, p].map(e => str(get(e, 'NS').get('NS'))).join(), `${NS},${NS}`)
    eq(get(root, 'Namespaces').map(ns => str(get(ns, 'NS'))).join(), NS)
  })

  test('an L carries its ListNumbering', () => {
    const { pdf, get } = tagged([{ tag: 'L', listNumbering: 'UpperRoman', kids: [{ mcid: 0, page: 1 }] }])
    const a = get(get(get(pdf.catalogEntry('StructTreeRoot'), 'K'), 'K'), 'A')
    eq(`${a.get('O').name} ${a.get('ListNumbering').name}`, 'List UpperRoman')
  })

  test('S2-11: a ListNumbering value is written as a PDF name, whatever it holds', () => {
    const d = new PdfDoc(100, 100)
    d.begin_marked_content('L', 0); d.rect(10, 10, 20, 20); d.end_marked_content()
    d.set_struct_tree({ tag: 'Root', kids: [{ tag: 'L', listNumbering: 'a b/c', kids: [{ mcid: 0, page: 1 }] }] })
    const { pdf, get } = reader(d.output())
    eq(get(get(get(pdf.catalogEntry('StructTreeRoot'), 'K'), 'K'), 'A').get('ListNumbering').name, 'a b/c')
  })

  // `count` paragraphs, each one marked line on page 1, the first with alt text and a language
  const paragraphs = (count, setup = () => {}) => {
    const d = new PdfDoc(200, 300)
    d.set_font('Inter', 'normal', 400); d.set_font_size(12)
    const nodes = Array.from({ length: count }, (_, i) => ({ tag: 'P', kids: [{ mcid: i, page: 1 }] }))
    Object.assign(nodes[0], { alt: 'Step → 図', lang: 'ja' })
    nodes.forEach((n, i) => { d.begin_marked_content('P', i); d.text('x', 10, 20 + i, 'alphabetic'); d.end_marked_content() })
    setup(d)
    d.set_struct_tree({ tag: 'Root', kids: nodes })
    return d.output()
  }
  const packedTree = (bytes, password) => {
    const raw = Buffer.from(bytes).toString('latin1'), pdf = readPdf(bytes, { password }), r = pdf.doc
    eq((raw.match(/\d+ 0 obj\s*<<\s*\/Type \/StructElem/g) ?? []).length, 0, 'structure elements written as plain objects')
    eq((raw.match(/\d+ 0 obj\s*\[\d+ 0 R/g) ?? []).length, 0, 'parent tree arrays written as plain objects')
    const root = pdf.catalogEntry('StructTreeRoot'), kids = r.resolve(r.resolve(root.get('K')).get('K'))
    eq(kids.length, 200)
    const byMcid = r.resolve(r.resolve(root.get('ParentTree')).get('Nums')[1])
    ok(byMcid.every((ref, i) => ref.num === kids[i].num), 'the parent tree maps each MCID to its paragraph')
    const first = r.resolve(kids[0])
    eq(`${readText(first.get('Alt'))} ${readText(first.get('Lang'))}`, 'Step → 図 ja')
  }

  test('X-7: structure elements and the parent tree go in object streams, as the fonts do', () => packedTree(paragraphs(200)))

  test('X-7: under encryption a packed element\'s strings read back, the stream encrypting them once', () =>
    packedTree(paragraphs(200, d => d.set_security('', 'owner', -3904))))

  test('O-29: an MCR on a page past the last is left out, so the ParentTree keys stay unique and below the next key', () => {
    // two pages, an MCR on page 9, and seven tagged links whose keys (2..8) follow the pages'
    const d = new PdfDoc(200, 300)
    d.set_font('Inter', 'normal', 400); d.set_font_size(12)
    d.begin_marked_content('P', 0); d.text('a', 10, 20, 'alphabetic'); d.end_marked_content()
    d.set_page(2); d.begin_marked_content('P', 0); d.text('b', 10, 20, 'alphabetic'); d.end_marked_content(); d.set_page(1)
    const links = Array.from({ length: 7 }, (_, i) => { d.add_link_annotation(10, 40 + i * 20, 50, 10, `https://e.com/${i}`, i); return { annot: i, page: 1 } })
    d.set_struct_tree({ tag: 'Document', kids: [{ tag: 'P', kids: [{ mcid: 0, page: 1 }, { mcid: 0, page: 2 }, { mcid: 1, page: 9 }] }, { tag: 'Link', kids: links }] })
    const doc = readPdf(d.output()), r = doc.doc
    const root = r.resolve(doc.root.get('StructTreeRoot')), nums = r.resolve(r.resolve(root.get('ParentTree')).get('Nums'))
    const keys = nums.filter((_, i) => i % 2 === 0)
    eq(keys.join(), '0,1,2,3,4,5,6,7,8', 'ParentTree keys')
    eq(r.resolve(root.get('ParentTreeNextKey')), 9)
    // each MCR's MCID has its element in its page's ParentTree array
    const pages = r.resolve(r.resolve(doc.root.get('Pages')).get('Kids')).map(k => k.num)
    const pRef = r.resolve(r.resolve(root.get('K')).get('K'))[0]
    const mcrs = r.resolve(r.resolve(pRef).get('K')).map(k => r.resolve(k))
    eq(mcrs.map(k => `${pages.indexOf(k.get('Pg').num) + 1}:${k.get('MCID')}`).join(), '1:0,2:0')
    for (const k of mcrs) {
      const page = pages.indexOf(k.get('Pg').num), arr = r.resolve(nums[keys.indexOf(page) * 2 + 1])
      eq(arr[k.get('MCID')]?.num, pRef.num, `page ${page + 1}'s ParentTree entry`)
    }
  })

  // Outlines
  test('B-33: a closed outline item counts the children opening it shows, not every descendant', () => {
    const d = new PdfDoc(100, 100)
    for (const [title, level] of [['A', 0], ['A1', 1], ['A1a', 2], ['A1b', 2], ['A2', 1], ['B', 0]]) d.add_bookmark(title, 1, 0, level)
    const doc = readPdf(d.output()), r = doc.doc
    const counts = []
    const walk = ref => {
      for (let item = r.resolve(ref); item instanceof Map; item = r.resolve(item.get('Next'))) {
        counts.push(`${r.resolve(item.get('Title')).str.toString('latin1')}:${r.resolve(item.get('Count'))}`)
        if (item.get('First')) walk(item.get('First'))
      }
    }
    const root = r.resolve(doc.root.get('Outlines'))
    walk(root.get('First'))
    eq(counts.join(' '), 'A:-2 A1:-2 A1a:0 A1b:0 A2:0 B:0')
    eq(r.resolve(root.get('Count')), 2)
  })

  // Destinations
  test('a link, a PDF/UA named destination and the open action name their element', () => {
    const h = { tag: 'H1', kids: [{ mcid: 1, page: 1 }] }
    const { pdf, r, get } = tagged([{ tag: 'P', kids: [{ mcid: 0, page: 1 }] }, h], d => {
      d.set_pdfua('en')
      d.add_goto_annotation(10, 10, 20, 10, 1, 60, undefined, 'to the heading', h)
      d.add_named_dest('heading', 1, 60, h)
    })
    const docRef = pdf.catalogEntry('StructTreeRoot').get('K'), heading = get(docRef, 'K')[1]
    const page1 = get(pdf.root.get('Pages'), 'Kids')[0]
    const action = get(r.resolve(pdf.getPage(1).dict.get('Annots'))[0], 'A')
    eq(r.resolve(action.get('D'))[0].num, page1.num, 'the page destination stays, for older readers')
    eq(r.resolve(action.get('SD'))[0].num, heading.num)
    const named = r.resolve(get(get(pdf.catalogEntry('Names'), 'Dests'), 'Names')[1])
    eq(`${r.resolve(named.get('D'))[0].num} ${r.resolve(named.get('SD'))[0].num}`, `${page1.num} ${heading.num}`)
    const open = r.resolve(pdf.catalogEntry('OpenAction'))
    eq(`${r.resolve(open.get('D'))[0].num} ${r.resolve(open.get('SD'))[0].num}`, `${page1.num} ${docRef.num}`)
  })

  test('a PDF/UA named destination opens at its page in a reader, which follows its /D', () => {
    const h = { tag: 'H1', kids: [{ mcid: 1, page: 1 }] }
    const { bytes } = tagged([{ tag: 'P', kids: [{ mcid: 0, page: 1 }] }, h], d => { d.set_pdfua('en'); d.add_named_dest('heading', 1, 60, h) })
    const dir = tempDir('dests')
    try {
      const file = path.join(dir, 'dests.pdf')
      writeFileSync(file, bytes)
      const dests = execFileSync('pdfinfo', ['-dests', file]).toString()
      ok(/^\s*1 \[ XYZ .*"heading"$/m.test(dests), `poppler's destinations:\n${dests}`)
    } finally { removeDir(dir) }
  })

  test('a named destination stays a page destination outside PDF/UA', () => {
    const h = { tag: 'H1', kids: [{ mcid: 0, page: 1 }] }
    const { pdf, r, get } = tagged([h], d => d.add_named_dest('heading', 1, 60, h))
    const dest = r.resolve(get(get(pdf.catalogEntry('Names'), 'Dests'), 'Names')[1])
    eq(dest[0].num, get(pdf.root.get('Pages'), 'Kids')[0].num)
  })

  const textAt = (page, mcid, y) => ({ type: 'text', page, text: 'x', x: 10, y, font: 'Inter', style: 'normal', weight: 400, size: 12, color: [0, 0, 0], maxWidth: 100, mcid, structTag: 'P' })

  test('a bookmark lands on the first tagged content at or below its spot', () => {
    const nodes = [0, 1, 2].map(mcid => ({ tag: 'P', kids: [{ mcid, page: 1 }] }))
    const { pdf, r, get } = reader(applyToPDF([textAt(1, 0, 50), textAt(1, 1, 150), textAt(1, 2, 250)], {
      config: { size: 'A4' }, security: null,
      bookmarks: [{ title: 'Middle', page: 1, y: 120 }, { title: 'Past the last', page: 1, y: 400 }],
    }, undefined, { tag: 'Root', kids: nodes }))
    const elems = get(get(pdf.catalogEntry('StructTreeRoot'), 'K'), 'K').map(e => e.num)
    const first = get(pdf.catalogEntry('Outlines'), 'First'), next = get(first, 'Next')
    const sd = item => r.resolve(get(item, 'A').get('SD'))[0].num
    eq([sd(first), sd(next)].join(), [elems[1], elems[2]].join())
  })

  test('a destination whose element isn\'t in the tree names the tagged content at its spot, on a blank page the nearest', () => {
    // page 1: A; page 2 blank; page 3: B1 above B2; page 4 blank
    const nodes = [[1, 0], [3, 0], [3, 1]].map(([page, mcid]) => ({ tag: 'P', kids: [{ mcid, page }] }))
    const anchors = new Map([['pruned', { page: 1, y: 30, struct: { tag: 'P', kids: [] } }], ['untagged', { page: 3, y: 200 }]])
    const link = (page, href) => ({ type: 'link', page, x: 10, y: 10, w: 50, h: 10, href })
    const { pdf, r, get } = reader(applyToPDF([textAt(1, 0, 50), textAt(3, 0, 100), textAt(3, 1, 300), link(1, '#pruned'), link(1, '#untagged')], {
      config: { size: 'A4' }, security: null, pdfUA: true, metadata: { title: 'T' },
      bookmarks: [{ title: 'Blank, content after', page: 2 }, { title: 'Blank, content before', page: 4 }],
    }, anchors, { tag: 'Root', kids: nodes }, 4))
    const [a, b1, b2] = get(get(pdf.catalogEntry('StructTreeRoot'), 'K'), 'K').map(e => e.num)
    const sd = action => r.resolve(r.resolve(action).get('SD'))?.[0]?.num
    const links = r.resolve(pdf.getPage(1).dict.get('Annots')).map(l => sd(get(l, 'A')))
    eq(links.join(), [a, b2].join(), 'the links name A and B2')
    const first = get(pdf.catalogEntry('Outlines'), 'First')
    eq([sd(get(first, 'A')), sd(get(get(first, 'Next'), 'A'))].join(), [b1, b2].join(), 'the bookmarks name B1 and B2')
    const names = get(get(pdf.catalogEntry('Names'), 'Dests'), 'Names')
    eq([names[1], names[3]].map(n => r.resolve(r.resolve(n).get('SD'))[0].num).join(), [a, b2].join(), 'the named destinations name A and B2')
  })

  test('H-20: outlines, named destinations, links and tags point at a page in range with /XYZ', () => {
    const d = new PdfDoc(200, 300)
    d.set_font('Inter', 'normal', 400); d.set_font_size(12)
    d.begin_marked_content('P', 0); d.text('a', 10, 20, 'alphabetic'); d.end_marked_content()
    d.set_page(2); d.text('b', 10, 20, 'alphabetic'); d.set_page(1)
    d.add_goto_annotation(10, 40, 50, 20, 2, 100); d.add_goto_annotation(10, 70, 50, 20, 5, 100)
    d.add_bookmark('Two', 2, 50, 0); d.add_bookmark('Past the end', 7, 60, 0)
    d.add_named_dest('two', 2, 80); d.add_named_dest('before', 0, 90)
    d.set_struct_tree({ tag: 'Document', kids: [{ tag: 'P', kids: [{ mcid: 0, page: 1 }, { mcid: 1, page: 9 }] }] })
    const { pdf: doc, r, get } = reader(d.output())
    const pages = get(doc.root.get('Pages'), 'Kids').map(k => k.num)
    const pageOf = ref => ref?.num === undefined ? JSON.stringify(ref) : pages.indexOf(ref.num) + 1
    const dest = arr => { const [pg, xyz, ...rest] = r.resolve(arr); return `${pageOf(pg)} ${xyz} ${rest.map(v => v ?? 'null').join(' ')}` }
    const annots = r.resolve(doc.getPage(1).dict.get('Annots')).map(a => dest(get(get(a, 'A'), 'D')))
    eq(annots.join(' | '), '2 /XYZ null 200 null | 2 /XYZ null 200 null')
    const first = get(doc.root.get('Outlines'), 'First')
    eq([dest(get(get(first, 'A'), 'D')), dest(get(get(get(first, 'Next'), 'A'), 'D'))].join(' | '), '2 /XYZ null 250 null | 2 /XYZ null 240 null')
    const names = get(get(doc.root.get('Names'), 'Dests'), 'Names')
    eq([dest(names[1]), dest(names[3])].join(' | '), '1 /XYZ null 210 null | 2 /XYZ null 220 null')
    // the MCR on page 9 of 2 is left out (O-29), so one kid remains
    const p = get(get(doc.root.get('StructTreeRoot'), 'K'), 'K')
    eq([r.resolve(p.get('K'))].flat().map(k => pageOf(r.resolve(k).get('Pg'))).join(), '1')
  })

  test('H2-V04: bookmarks, links and the open action are one go-to action, with /SD only where the element was written', () => {
    const h = { tag: 'H1', kids: [{ mcid: 0, page: 1 }] }, lost = { tag: 'P', kids: [] }
    const d = new PdfDoc(200, 300)
    d.set_font('Inter', 'normal', 400); d.set_font_size(12)
    d.begin_marked_content('H1', 0); d.text('a', 10, 20, 'alphabetic'); d.end_marked_content()
    d.add_goto_annotation(10, 40, 50, 20, 1, 100, undefined, undefined, h)
    d.add_goto_annotation(10, 70, 50, 20, 1, 120)
    d.add_bookmark('Heading', 1, 20, 0, h); d.add_bookmark('Plain', 1, 150, 0); d.add_bookmark('Unwritten', 1, 160, 0, lost)
    d.set_struct_tree({ tag: 'Document', kids: [h] })
    const { pdf: doc, r, get } = reader(d.output())
    const shapeOf = a => { a = r.resolve(a); return `${a.get('S')?.name} ${r.resolve(a.get('D'))?.slice(1, 3).map(v => v?.name ?? String(v)).join(' ')}${a.has('SD') ? ' SD' : ''}` }
    const links = r.resolve(doc.getPage(1).dict.get('Annots')).map(a => shapeOf(get(a, 'A')))
    eq(links.join(' | '), 'GoTo XYZ null SD | GoTo XYZ null')
    const items = []
    for (let item = get(doc.root.get('Outlines'), 'First'); item; item = get(item, 'Next')) items.push(item.has('Dest') ? 'Dest' : shapeOf(item.get('A')))
    eq(items.join(' | '), 'GoTo XYZ null SD | GoTo XYZ null | GoTo XYZ null')
    eq(shapeOf(doc.root.get('OpenAction')), 'GoTo FitH null SD')
  })

  // Links
  test('B-V01: a link keeps the percent escapes its href already has', () => {
    const link = href => ({ type: 'link', page: 1, href, x: 10, y: 10, w: 50, h: 10 })
    const hrefs = ['https://e.com/a%20b/caf%C3%A9?q=x%2Fy', 'mailto:a@b.se?subject=Hello%20World', 'https://e.com/raw café']
    const urls = readPdf(applyToPDF(hrefs.map(link), { config: { size: 'A4' }, security: null })).getPage(1).annotations().map(a => a.url)
    eq(urls.join(' '), 'https://e.com/a%20b/caf%C3%A9?q=x%2Fy mailto:a@b.se?subject=Hello%20World https://e.com/raw%20caf%C3%A9')
  })
}
