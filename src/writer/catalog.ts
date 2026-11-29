import type { InternalCtx } from './types.js'
import type { StructNode } from '../shared/index.js'
import { goTo, xyzDest, structDest, toPdfName, bytesToHex, textStringBytes } from './utils.js'
import { zlib } from 'kokyu'
import { writeU16BE, writeU32BE } from '../shared/bytes.js'
import pkg from '../../package.json'

function putOutline(ctx: InternalCtx): number | null {
  if (!ctx.bookmarks.length) return null

  const bms   = ctx.bookmarks
  const n     = bms.length
  const NO    = -1

  const parent:     number[] = new Array(n).fill(NO)
  const prevSib:    number[] = new Array(n).fill(NO)
  const nextSib:    number[] = new Array(n).fill(NO)
  const firstChild: number[] = new Array(n).fill(NO)
  const lastChild:  number[] = new Array(n).fill(NO)
  const ancestry:   number[] = []

  for (const [i, bm] of bms.entries()) {
    // a level that skips one (an h1, then an h3) hangs one below the deepest ancestor there is, as no sibling list
    // would link it in otherwise
    let level = bm.level
    while (level > 0 && (level - 1 >= ancestry.length || ancestry[level - 1] === NO)) level--
    while (ancestry.length <= level) ancestry.push(NO)
    for (let l = level + 1; l < ancestry.length; l++) ancestry[l] = NO

    const par = level === 0 ? NO : ancestry[level - 1]!
    const prv = ancestry[level]!
    parent[i]  = par
    prevSib[i] = prv
    if (prv !== NO) nextSib[prv] = i
    if (par !== NO) {
      if (firstChild[par] === NO) firstChild[par] = i
      lastChild[par] = i
    }
    ancestry[level] = i
  }

  const topFirst = [...Array(n).keys()].find(i => parent[i] === NO) ?? NO
  const topLast  = [...Array(n).keys()].reverse().find(i => parent[i] === NO) ?? NO
  const topCount = [...Array(n).keys()].filter(i => parent[i] === NO).length

  // Every item is written closed, and a closed item's /Count is minus the number of items opening
  // it shows (ISO 32000-1 Table 153): its children, whose own children stay closed
  const childCount: number[] = new Array(n).fill(0)
  for (const par of parent) if (par !== NO) childCount[par] = childCount[par]! + 1

  const rootId  = ctx.newObjectDeferred()
  const objIds  = Array.from({ length: n }, () => ctx.newObjectDeferred())

  for (const [i, bm] of bms.entries()) {
    const parRef = parent[i] === NO ? `${rootId} 0 R` : `${objIds[parent[i]!]} 0 R`

    ctx.newObjectDeferredBegin(objIds[i]!)
    const titleLit = ctx.strLit(bm.title)
    ctx.out('<<')
    ctx.out(`/Title ${titleLit}`)
    ctx.out(`/Parent ${parRef}`)
    if (prevSib[i] !== NO) ctx.out(`/Prev ${objIds[prevSib[i]!]} 0 R`)
    if (nextSib[i] !== NO) ctx.out(`/Next ${objIds[nextSib[i]!]} 0 R`)
    if (firstChild[i] !== NO) {
      ctx.out(`/First ${objIds[firstChild[i]!]} 0 R`)
      ctx.out(`/Last ${objIds[lastChild[i]!]} 0 R`)
      ctx.out(`/Count -${childCount[i]}`)
    } else {
      ctx.out('/Count 0')
    }
    ctx.out(`/A ${goTo(ctx, bm.page, bm.y, bm.struct)}`)
    ctx.out('>>')
    ctx.out('endobj')
  }

  ctx.newObjectDeferredBegin(rootId)
  ctx.out('<<')
  ctx.out('/Type /Outlines')
  if (topFirst !== NO) {
    ctx.out(`/First ${objIds[topFirst]!} 0 R`)
    ctx.out(`/Last ${objIds[topLast]!} 0 R`)
  }
  ctx.out(`/Count ${topCount}`)
  ctx.out('>>')
  ctx.out('endobj')
  return rootId
}

export function putCatalog(
  ctx:             InternalCtx,
  structTreeRootId: number | null,
  conformance:      { outputIntentId: number | null; metadataId: number } | null,
): number | null {
  // Info is deprecated in 2.0 and PDF/A-4 forbids it, but PDFium and poppler still read the title there
  let infoId: number | null = null
  if (!ctx.pdfA) {
    infoId = ctx.newObject()
    ctx.out('<<')
    ctx.out(`/Producer ${ctx.strLit(`daeepdf ${pkg.version}`)}`)
    ctx.out(`/CreationDate ${ctx.strLit(ctx.creationDate)}`)
    // the document language is a catalog entry, not document information
    for (const [k, v] of ctx.metadata) if (k !== 'Lang') ctx.out(`/${toPdfName(k)} ${ctx.strLit(v)}`)
    ctx.out('>>')
    ctx.out('endobj')
  }

  let namesObjId: number | null = null
  if (ctx.namedDests.length) {
    const oid = ctx.newObjectDeferred()
    // a name tree's keys must be sorted, by their bytes as written; readers binary-search them
    const key = (s: string) => textStringBytes(s)
    const byKey = (a: Uint8Array, b: Uint8Array) => {
      for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! - b[i]!
      return a.length - b.length
    }
    const sorted = [...ctx.namedDests].sort((a, b) => byKey(key(a[0]), key(b[0])))
    // PDF/UA-2 wants a structure destination: as /SD in a dictionary, beside the page one in /D that readers follow
    const dest = (page: number, y: number, struct: StructNode | undefined) => {
      const sd = ctx.pdfUA && structDest(ctx, page, y, struct)
      return sd ? `<< /D ${xyzDest(ctx, page, y)} /SD ${sd} >>` : xyzDest(ctx, page, y)
    }
    const pairs = sorted.map(([name, page, y, struct]) => `${ctx.strLit(name)} ${dest(page, y, struct)}`)
    ctx.newObjectDeferredBegin(oid)
    ctx.out('<<')
    ctx.out('/Type /Names')
    ctx.out(`/Names [${pairs.join(' ')}]`)
    ctx.out('>>')
    ctx.out('endobj')
    namesObjId = oid
  }

  const outlineId = putOutline(ctx)
  const rootId    = ctx.rootDictObjId

  ctx.newObject()
  ctx.out('<<')
  ctx.out('/Type /Catalog')
  ctx.out(`/Pages ${rootId} 0 R`)
  // PDF/UA-2 wants a structure destination; /D stays for readers older than 2.0
  ctx.out(`/OpenAction ${goTo(ctx, 1, 0, ctx.structRoot, '/FitH null')}`)
  ctx.out('/PageLayout /OneColumn')
  if (namesObjId !== null) ctx.out(`/Names << /Dests ${namesObjId} 0 R >>`)
  if (outlineId !== null) {
    ctx.out(`/Outlines ${outlineId} 0 R`)
    ctx.out('/PageMode /UseOutlines')
  }
  // a document with nothing to tag doesn't claim to be tagged (putStructTree gave null)
  if (structTreeRootId !== null) {
    ctx.out('/MarkInfo << /Marked true >>')
    ctx.out(`/StructTreeRoot ${structTreeRootId} 0 R`)
  }
  // PDF/A and PDF/UA want a document language even when the caller never set one
  const lang = ctx.metadata.find(([k]) => k === 'Lang')?.[1] ?? (ctx.pdfA || ctx.pdfUA ? ctx.pdfaLang ?? 'en-US' : undefined)
  if (lang) ctx.out(`/Lang ${ctx.strLit(lang)}`)
  if (conformance) {
    ctx.out(`/Metadata ${conformance.metadataId} 0 R`)
    if (conformance.outputIntentId !== null) ctx.out(`/OutputIntents [${conformance.outputIntentId} 0 R]`)
  }
  // PDF/UA: viewers show the document's title, not its file name
  if (ctx.pdfUA) ctx.out('/ViewerPreferences << /DisplayDocTitle true >>')
  // /DR is the resource dict every page shares; each field has its own appearance, so
  // nothing asks a viewer to make one (NeedAppearances is deprecated in 2.0)
  if (ctx.formFieldObjIds.length) {
    ctx.out(`/AcroForm << /Fields [${ctx.formFieldObjIds.map(id => `${id} 0 R`).join(' ')}] /DR ${ctx.resourceDictObjId} 0 R >>`)
  }
  ctx.out('>>')
  ctx.out('endobj')
  return infoId
}

export function putEncryptDict(ctx: InternalCtx): number | null {
  if (!ctx.security) return null
  const oid = ctx.newObject()
  ctx.out('<<')
  ctx.out('/Filter /Standard')
  ctx.out('/V 5')
  ctx.out('/R 6')
  ctx.out('/Length 256')
  ctx.out('/CF << /StdCF << /CFM /AESV3 /AuthEvent /DocOpen /Length 32 >> >>')
  ctx.out('/StmF /StdCF')
  ctx.out('/StrF /StdCF')
  ctx.out(`/O <${bytesToHex(ctx.security.o)}>`)
  ctx.out(`/U <${bytesToHex(ctx.security.u)}>`)
  ctx.out(`/OE <${bytesToHex(ctx.security.oe)}>`)
  ctx.out(`/UE <${bytesToHex(ctx.security.ue)}>`)
  ctx.out(`/Perms <${bytesToHex(ctx.security.perms)}>`)
  ctx.out(`/P ${ctx.security.permissions | 0}`)
  ctx.out('>>')
  ctx.out('endobj')
  return oid
}

export function buildXrefStream(ctx: InternalCtx, catalogId: number, encryptId: number | null, infoId: number | null): void {
  const xrefOffset = ctx.byteLen
  const xrefObjId  = ctx.objectNumber + 1
  const total      = xrefObjId + 1

  const stmMap = new Map<number, [number, number]>()
  for (const [oid, stmId, idx] of ctx.objStmMembers) stmMap.set(oid, [stmId, idx])

  const raw = new Uint8Array(total * 7)
  raw[5] = 0xFF; raw[6] = 0xFF

  for (let i = 1; i <= xrefObjId; i++) {
    const b = i * 7
    if (i === xrefObjId) {
      raw[b] = 1
      writeU32BE(raw, b + 1, xrefOffset)
    } else if (stmMap.has(i)) {
      const [stmId, idx] = stmMap.get(i)!
      raw[b] = 2
      writeU32BE(raw, b + 1, stmId)
      writeU16BE(raw, b + 5, idx)
    } else if (i < ctx.offsets.length) {
      const off = ctx.offsets[i]
      if (off && off !== Number.MAX_SAFE_INTEGER) {
        raw[b] = 1
        writeU32BE(raw, b + 1, off)
      }
    }
  }

  const comp    = zlib(raw)
  const idHex   = bytesToHex(ctx.fileId)
  const encPart = encryptId !== null ? `\n/Encrypt ${encryptId} 0 R` : ''

  const header = `${xrefObjId} 0 obj\n<<\n/Type /XRef\n/Size ${total}\n/W [1 4 2]\n/Filter /FlateDecode\n/Length ${comp.length}\n/Root ${catalogId} 0 R${encPart}${infoId === null ? '' : `\n/Info ${infoId} 0 R`}\n/ID [<${idHex}><${idHex}>]\n>>\nstream\n`
  ctx.write(header)
  ctx.writeBytes(comp)
  ctx.write(`\nendstream\nendobj\nstartxref\n${xrefOffset}\n%%EOF`)
}
