import type { InternalCtx, PageAnnot } from './types.js'
import { hpf, _te, uriString, goTo } from './utils.js'

// annotation flag Print (ISO 32000-1 table 165): without it a field's value is left out
// of print, and PDF/A requires it on every annotation
const ANNOT_PRINT = 4

// A tagged annotation's key into the ParentTree, numbered after the pages' own keys
function putStructParent(ctx: InternalCtx, oid: number, ann: PageAnnot): void {
  if (ann.structAnnot === undefined || !ctx.structRoot) return
  const key = ctx.allPageBufs.length + ctx.annotStructs.size
  ctx.annotStructs.set(ann.structAnnot, { oid, key })
  ctx.out(`/StructParent ${key}`)
}

// A field's appearance, one form per state (a Btn's on and off, the others' one), uncompressed as it is a few operators
function putAppearanceStream(ctx: InternalCtx, w: number, h: number, body: string): number {
  const oid = ctx.newObject()
  ctx.putStream(`/Type /XObject /Subtype /Form /FormType 1 /BBox [0 0 ${hpf(w)} ${hpf(h)}] /Resources ${ctx.resourceDictObjId} 0 R`, _te.encode(body))
  ctx.out('endobj')
  return oid
}

// The appearance streams are written before the widget opens, as no object can be written inside another
function putFieldWidget(
  ctx: InternalCtx, oid: number, pageObjId: number, ann: PageAnnot,
  apIds: { onId: number; offId?: number | undefined },
): void {
  ctx.newObjectDeferredBegin(oid)
  ctx.out('<<')
  ctx.out('/Type /Annot')
  ctx.out('/Subtype /Widget')
  ctx.out(`/F ${ANNOT_PRINT}`)
  putStructParent(ctx, oid, ann)
  ctx.out(`/FT /${ann.fieldType}`)
  ctx.out(`/T ${ctx.strLit(ann.fieldName ?? '')}`)
  if (ctx.structRoot && ann.tooltip) ctx.out(`/TU ${ctx.strLit(ann.tooltip)} /Contents ${ctx.strLit(ann.tooltip)}`)
  ctx.out(`/P ${pageObjId} 0 R`)
  ctx.out(`/Rect [${hpf(ann.rect[0])} ${hpf(ann.rect[1])} ${hpf(ann.rect[2])} ${hpf(ann.rect[3])}]`)
  ctx.out('/Border [0 0 0]')
  if (ann.fieldDA) ctx.out(`/DA ${ctx.strLit(ann.fieldDA)}`)
  if (ann.fieldFlags) ctx.out(`/Ff ${ann.fieldFlags}`)

  if (ann.fieldType === 'Btn') {
    ctx.out(`/AP << /N << /On ${apIds.onId} 0 R /Off ${apIds.offId} 0 R >> >>`)
    ctx.out(`/AS /${ann.fieldChecked ? 'On' : 'Off'}`)
    ctx.out(`/V /${ann.fieldChecked ? 'On' : 'Off'}`)
  } else {
    ctx.out(`/AP << /N ${apIds.onId} 0 R >>`)
    // a multi-select's value is its chosen export values, with their indices in /Opt (ISO 32000-2 12.7.5.4)
    const values = ann.fieldExportValues ?? ann.fieldOptions ?? [], sel = ann.fieldSelected
    if (sel?.length) ctx.out(`/V [${sel.map(i => ctx.strLit(values[i] ?? '')).join(' ')}] /I [${sel.join(' ')}]`)
    else ctx.out(`/V ${ctx.strLit(ann.fieldValue ?? '')}`)
    if (ann.fieldType === 'Ch' && ann.fieldOptions) {
      // [export display] pairs when an option's value differs from what it shows
      const ev = ann.fieldExportValues
      const opt = ann.fieldOptions.map((o, i) => ev ? `[${ctx.strLit(ev[i] ?? o)} ${ctx.strLit(o)}]` : ctx.strLit(o))
      ctx.out(`/Opt [${opt.join(' ')}]`)
    }
  }

  ctx.out('>>')
  ctx.out('endobj')
}

export function putPages(ctx: InternalCtx): void {
  const pageCount = ctx.allPageBufs.length
  const rootId    = ctx.rootDictObjId
  const resId     = ctx.resourceDictObjId
  const fmtW      = ctx.formatW
  const fmtH      = ctx.formatH

  const pageObjIds:    number[] = []
  const contentObjIds: number[] = []
  for (let i = 0; i < pageCount; i++) {
    pageObjIds.push(ctx.newObjectDeferred())
    contentObjIds.push(ctx.newObjectDeferred())
  }
  ctx.pageObjIds = pageObjIds

  const annotObjIdsList: number[][] = []
  for (let n = 0; n < pageCount; n++) {
    const annots = ctx.pageAnnots[n] ?? []
    annotObjIdsList.push(annots.map(() => ctx.newObjectDeferred()))
  }

  // A link's URI action and description, each one object every annotation sharing it refers to: a link over many
  // lines, or a fixed one copied to every page, writes them once
  const actions = new Map<string, number>(), descriptions = new Map<string, number>()
  const shared = (objs: Map<string, number>, key: string): number => {
    let oid = objs.get(key)
    if (oid === undefined) objs.set(key, oid = ctx.newObjectDeferred())
    return oid
  }

  for (let n = 0; n < pageCount; n++) {
    const pageObjId = pageObjIds[n]!
    const contObjId = contentObjIds[n]!
    const annots    = ctx.pageAnnots[n] ?? []
    const annotIds  = annotObjIdsList[n] ?? []

    ctx.newObjectDeferredBegin(pageObjId)
    ctx.out('<</Type /Page')
    ctx.out(`/Parent ${rootId} 0 R`)
    ctx.out(`/Resources ${resId} 0 R`)
    ctx.out(`/MediaBox [0 0 ${hpf(fmtW)} ${hpf(fmtH)}]`)
    ctx.out(`/Contents ${contObjId} 0 R`)
    // every page has a ParentTree key when tagged, one without tagged content too, so the key is its index
    if (ctx.structRoot) ctx.out(`/StructParents ${n}`)
    if (annotIds.length) {
      ctx.out(`/Annots [${annotIds.map(id => `${id} 0 R`).join(' ')}]`)
      // tagged output: tab through the annotations in structure order
      if (ctx.structRoot) ctx.out('/Tabs /S')
    }
    ctx.out('>>')
    ctx.out('endobj')

    ctx.newObjectDeferredBegin(contObjId)
    ctx.putStream('', _te.encode((ctx.allPageBufs[n] ?? []).join('\n')), true)
    ctx.out('endobj')

    for (const [i, ann] of annots.entries()) {
      const oid = annotIds[i]!

      if (ann.fieldType) {
        const w = ann.rect[2] - ann.rect[0]
        const h = ann.rect[3] - ann.rect[1]
        const onId  = putAppearanceStream(ctx, w, h, ann.fieldApOn ?? '')
        const offId = ann.fieldType === 'Btn' ? putAppearanceStream(ctx, w, h, ann.fieldApOff ?? '') : undefined
        putFieldWidget(ctx, oid, pageObjId, ann, { onId, offId })
        ctx.formFieldObjIds.push(oid)
        continue
      }

      ctx.newObjectDeferredBegin(oid)
      ctx.out('<<')
      ctx.out('/Type /Annot')
      ctx.out('/Subtype /Link')
      ctx.out(`/F ${ANNOT_PRINT}`)
      putStructParent(ctx, oid, ann)
      if (ctx.structRoot && ann.contents) ctx.out(`/Contents ${shared(descriptions, ann.contents)} 0 R`)
      ctx.out(`/Rect [${hpf(ann.rect[0])} ${hpf(ann.rect[1])} ${hpf(ann.rect[2])} ${hpf(ann.rect[3])}]`)
      ctx.out('/Border [0 0 0]')
      if (ann.href !== undefined) {
        ctx.out(`/A ${shared(actions, ann.href)} 0 R`)
      } else if (ann.destPage !== undefined) {
        ctx.out(`/A ${goTo(ctx, ann.destPage, ann.destY ?? 0, ann.destStruct)}`)
      }
      ctx.out('>>')
      ctx.out('endobj')
    }
  }

  for (const [href, oid] of actions) {
    ctx.newObjectDeferredBegin(oid)
    ctx.out(`<</S /URI /URI ${ctx.strLit(uriString(href))}>>`)
    ctx.out('endobj')
  }
  for (const [text, oid] of descriptions) {
    ctx.newObjectDeferredBegin(oid)
    ctx.out(ctx.strLit(text))
    ctx.out('endobj')
  }

  ctx.newObjectDeferredBegin(rootId)
  ctx.out('<</Type /Pages')
  ctx.out(`/Kids [${pageObjIds.map(id => `${id} 0 R`).join(' ')}]`)
  ctx.out(`/Count ${pageCount}`)
  ctx.out('>>')
  ctx.out('endobj')
}
