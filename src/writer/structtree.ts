import type { InternalCtx } from './types.js'
import type { StructNode } from '../shared/index.js'
import { isMcrRef, isStructNode } from '../shared/index.js'
import { pageRef, toPdfName } from './utils.js'

// Each StructNode's object id, the walker's root as the one Document element (PDF/UA-2 wants it),
// allocated before the pages are written so a link's structure destination can name its element
export function assignStructIds(ctx: InternalCtx): void {
  const root = ctx.structRoot
  if (!root || root.kids.length === 0) return
  const assign = (node: StructNode): void => {
    ctx.structIds.set(node, ctx.newObjectDeferred())
    for (const kid of node.kids) if (isStructNode(kid)) assign(kid)
  }
  assign(root)
}

export function putStructTree(ctx: InternalCtx): number | null {
  const root = ctx.structRoot
  if (!root || root.kids.length === 0) return null
  const ids = ctx.structIds
  const structTreeRootId = ctx.newObjectDeferred()
  // every element in the PDF 2.0 namespace, as PDF/UA-2 asks of the Document root
  const nsId = ctx.newObject()
  ctx.out(`<< /Type /Namespace /NS ${ctx.strLit('http://iso.org/pdf2/ssn')} >>`)
  ctx.out('endobj')

  // page (1-based) -> StructElem id array, indexed by that page's own mcid
  const perPage = new Map<number, number[]>()
  // an annotation's /StructParent key -> the StructElem holding its OBJR
  const annotParents: [number, number][] = []
  // a form's /StructParents key -> its StructElem id array, indexed by mcid; the keys follow the annotations'
  const perForm = new Map<number, number[]>()
  let nextKey = ctx.pageObjIds.length + ctx.annotStructs.size

  const writeNode = (node: StructNode, parentRef: string): void => {
    const id = ids.get(node)!
    const kidStrs: string[] = []
    for (const kid of node.kids) {
      if (isMcrRef(kid)) {
        // content on a page the document doesn't have is left out, as a missing annotation is below
        if (kid.page < 1 || kid.page > ctx.pageObjIds.length) continue
        const f = ctx.formMcids.get(`${kid.page} ${kid.mcid}`), form = f === undefined ? undefined : ctx.forms[f]
        if (form) {
          form.objectNumber ||= ctx.newObjectDeferred()
          form.structParents ??= nextKey++
        }
        kidStrs.push(`<< /Type /MCR /Pg ${pageRef(ctx, kid.page)} /MCID ${kid.mcid}${form ? ` /Stm ${form.objectNumber} 0 R` : ''} >>`)
        const [all, key] = form ? [perForm, form.structParents!] : [perPage, kid.page]
        let arr = all.get(key)
        if (!arr) { arr = []; all.set(key, arr) }
        arr[kid.mcid] = id
      } else if (isStructNode(kid)) {
        kidStrs.push(`${ids.get(kid)} 0 R`)
      } else {
        // an annotation the writer never created (a link to a missing anchor) is left out
        const annot = ctx.annotStructs.get(kid.annot)
        if (!annot) continue
        kidStrs.push(`<< /Type /OBJR /Obj ${annot.oid} 0 R /Pg ${pageRef(ctx, kid.page)} >>`)
        annotParents.push([annot.key, id])
      }
    }

    // in an object stream, as thousands of near-identical elements compress to a fraction of their size
    const dict = [`/Type /StructElem /S /${node === root ? 'Document' : toPdfName(node.tag)} /P ${parentRef} /NS ${nsId} 0 R`,
      kidStrs.length === 1 ? `/K ${kidStrs[0]}` : `/K [${kidStrs.join(' ')}]`]
    if (node.alt)  dict.push(`/Alt ${ctx.strLit(node.alt, true)}`)
    if (node.lang) dict.push(`/Lang ${ctx.strLit(node.lang, true)}`)
    if (node.scope) dict.push(`/A << /O /Table /Scope /${node.scope} >>`)
    if (node.listNumbering) dict.push(`/A << /O /List /ListNumbering /${toPdfName(node.listNumbering)} >>`)
    ctx.queueForObjStm(`<< ${dict.join(' ')} >>`, id)

    for (const kid of node.kids) if (isStructNode(kid)) writeNode(kid, `${id} 0 R`)
  }

  writeNode(root, `${structTreeRootId} 0 R`)

  const numsParts: string[] = []
  // Array.from visits holes (map skips them), so a gap in the MCIDs would still keep every index
  const putArray = (arr: number[]): number =>
    ctx.queueForObjStm(`[${Array.from(arr, id => id === undefined ? 'null' : `${id} 0 R`).join(' ')}]`)
  // a page's /StructParents is its 0-based index (pages.ts)
  for (const [page, arr] of [...perPage.entries()].sort((a, b) => a[0] - b[0])) numsParts.push(`${page - 1} ${putArray(arr)} 0 R`)
  // annotation keys follow the page keys and form keys theirs, so the /Nums stay sorted
  for (const [key, id] of annotParents.sort((a, b) => a[0] - b[0])) numsParts.push(`${key} ${id} 0 R`)
  for (const [key, arr] of [...perForm.entries()].sort((a, b) => a[0] - b[0])) numsParts.push(`${key} ${putArray(arr)} 0 R`)
  const parentTreeId = ctx.newObject()
  ctx.out(`<< /Nums [${numsParts.join(' ')}] >>`)
  ctx.out('endobj')

  ctx.newObjectDeferredBegin(structTreeRootId)
  ctx.out('<<')
  ctx.out('/Type /StructTreeRoot')
  ctx.out(`/K ${ids.get(root)} 0 R`)
  ctx.out(`/Namespaces [${nsId} 0 R]`)
  ctx.out(`/ParentTree ${parentTreeId} 0 R`)
  ctx.out(`/ParentTreeNextKey ${nextKey}`)
  ctx.out('>>')
  ctx.out('endobj')

  return structTreeRootId
}
