import type { InternalCtx } from './types.js'
import { buildSRGBProfile } from './icc.js'
import pkg from '../../package.json'

// the characters XML 1.0 can't hold (C0 controls but tab, LF and CR; U+FFFE and U+FFFF) are left out
function xmlEscape(s: string): string {
  return s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

// The XMP packet stays uncompressed so tools can read it; PDF/A also gets an /OutputIntent with the sRGB profile
export function putConformanceExtras(ctx: InternalCtx): { outputIntentId: number | null; metadataId: number } | null {
  if (!ctx.pdfA && !ctx.pdfUA) return null

  let outputIntentId: number | null = null
  if (ctx.pdfA) {
    const profile = buildSRGBProfile()
    const iccId = ctx.newObject()
    ctx.putStream('/N 3', profile)
    ctx.out('endobj')

    outputIntentId = ctx.newObject()
    ctx.out('<<')
    ctx.out('/Type /OutputIntent')
    ctx.out('/S /GTS_PDFA1')
    ctx.out(`/OutputConditionIdentifier ${ctx.strLit('sRGB IEC61966-2.1')}`)
    ctx.out(`/Info ${ctx.strLit('sRGB IEC61966-2.1')}`)
    ctx.out(`/DestOutputProfile ${iccId} 0 R`)
    ctx.out('>>')
    ctx.out('endobj')
  }

  // the document information, which PDF/A-4 keeps here alone, the dates as the same instant
  const lang = ctx.pdfaLang ?? 'en-US'
  const info = (key: string) => ctx.metadata.find(([k]) => k === key)?.[1]
  const alt  = (v: string) => `<rdf:Alt><rdf:li xml:lang="x-default">${xmlEscape(v)}</rdf:li></rdf:Alt>`
  const title = info('Title'), author = info('Author'), subject = info('Subject')
  const keywords = info('Keywords'), creator = info('Creator')
  const infoXml = [
    title    ? `<dc:title>${alt(title)}</dc:title>` : '',
    author   ? `<dc:creator><rdf:Seq><rdf:li>${xmlEscape(author)}</rdf:li></rdf:Seq></dc:creator>` : '',
    subject  ? `<dc:description>${alt(subject)}</dc:description>` : '',
    keywords ? `<pdf:Keywords>${xmlEscape(keywords)}</pdf:Keywords>` : '',
    creator  ? `<xmp:CreatorTool>${xmlEscape(creator)}</xmp:CreatorTool>` : '',
  ].join('')
  const created = ctx.creationDate.replace(/^D:(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)([+-])(\d\d)'(\d\d)'$/, '$1-$2-$3T$4:$5:$6$7$8:$9')

  const xmp = `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:pdf="http://ns.adobe.com/pdf/1.3/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/" xmlns:pdfuaid="http://www.aiim.org/pdfua/ns/id/">
${infoXml}<dc:language><rdf:Bag><rdf:li>${xmlEscape(lang)}</rdf:li></rdf:Bag></dc:language>
<pdf:Producer>${xmlEscape(`daeepdf ${pkg.version}`)}</pdf:Producer>
<xmp:CreateDate>${created}</xmp:CreateDate>
${ctx.pdfA ? '<pdfaid:part>4</pdfaid:part>\n<pdfaid:rev>2020</pdfaid:rev>\n' : ''}${ctx.pdfUA ? '<pdfuaid:part>2</pdfuaid:part>\n<pdfuaid:rev>2024</pdfuaid:rev>\n' : ''}</rdf:Description>
</rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`

  const xmpBytes = new TextEncoder().encode(xmp)
  const metadataId = ctx.newObject()
  ctx.putStream('/Type /Metadata /Subtype /XML', xmpBytes)
  ctx.out('endobj')

  return { outputIntentId, metadataId }
}
