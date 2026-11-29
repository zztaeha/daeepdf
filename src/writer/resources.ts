import type { Affine } from '../shared/affine.js'
import type { InternalCtx, GradDef, ShadPat } from './types.js'
import { fmtNum, hpf, _te, bytesToHex } from './utils.js'
import { IDENTITY, composeAffine } from '../shared/affine.js'
import { clamp01 } from '../shared/color.js'
import type { Stop5 } from './stops.js'

// An image's own ICC profile, embedded once per distinct profile: without it the pixels
// would be read as plain sRGB, and a P3 or Adobe RGB photo would print off-color
function putIccProfile(ctx: InternalCtx, icc: Uint8Array, components: number, written: Map<string, number>): number {
  const key = `${components}:${bytesToHex(icc)}`
  const known = written.get(key)
  if (known !== undefined) return known
  const oid = ctx.newObject()
  ctx.putStream(`/N ${components} /Alternate /${components === 1 ? 'DeviceGray' : components === 4 ? 'DeviceCMYK' : 'DeviceRGB'}`, icc)
  ctx.out('endobj')
  written.set(key, oid)
  return oid
}

export function putImages(ctx: InternalCtx): void {
  const profiles = new Map<string, number>()
  for (const img of ctx.images) {
    const components = img.colorSpace === 'DeviceGray' ? 1 : img.colorSpace === 'DeviceCMYK' ? 4 : 3
    const colorSpace = img.icc ? `[/ICCBased ${putIccProfile(ctx, img.icc, components, profiles)} 0 R]` : `/${img.colorSpace}`

    let smaskObjId = 0
    if (img.smask) {
      smaskObjId = ctx.newObject()
      ctx.putStream(`/Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode`, img.smask)
      ctx.out('endobj')
    }

    const oid = ctx.newObject()
    img.objectNumber = oid
    // Adobe CMYK JPEGs carry inverted channel values – flip them back per component
    const decode = img.decodeInvert ? ' /Decode [1 0 1 0 1 0 1 0]' : ''
    ctx.putStream(`/Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace ${colorSpace} /BitsPerComponent 8 ` +
      `/Filter ${img.filter}${decode}${smaskObjId ? ` /SMask ${smaskObjId} 0 R` : ''}`, img.data)
    ctx.out('endobj')
  }
}

type GradGeom = { x: number; y: number; w: number; h: number; pageH: number }

// Stops are padded to span [0, 1], as the functions run over all of it, and kept strictly increasing for /Bounds (a
// double-position stop repeats one): 1e-6 apart, a 2,000-stop repeating gradient still fits, with room to spare
const BOUND_MIN_GAP = 1e-6
const boundFmt = (n: number): string => fmtNum(n, 6)

export function normalizeStops(rawStops: Stop5[]): Stop5[] {
  const sp: Stop5[] = rawStops.map(st => [...st] as Stop5)
  let prev = 0
  for (const st of sp) {
    st[0] = Math.max(prev, clamp01(st[0]))
    prev = st[0]
  }
  const head = sp[0]
  if (head && head[0] > 0) sp.unshift([0, head[1], head[2], head[3], head[4]])
  const tail = sp.at(-1)
  if (tail && tail[0] < 1) sp.push([1, tail[1], tail[2], tail[3], tail[4]])
  // each interior stop lies a gap past the one before, wide enough for boundFmt's six decimals, and under a ceiling
  // leaving room for the stops after it, so /Bounds never decreases
  const last = sp.length - 1
  for (let k = 1; k < last; k++) {
    const cur = sp[k]!, before = sp[k - 1]!
    const ceiling = 1 - (last - k) * BOUND_MIN_GAP
    const floor   = before[0] + BOUND_MIN_GAP
    cur[0] = Math.min(Math.max(cur[0], floor), ceiling)
  }
  return sp
}

export function buildFunction(stops: Stop5[], pick: (s: Stop5) => number[]): string {
  const comps = (s: Stop5) => pick(s).map(hpf).join(' ')
  if (stops.length <= 1) {
    const c = comps(stops[0] ?? [0, 0, 0, 0, 0])
    return `/Function << /FunctionType 2 /Domain [0 1] /C0 [${c}] /C1 [${c}] /N 1 >>`
  }
  if (stops.length === 2) {
    const s0 = stops[0]!, s1 = stops[1]!
    return `/Function << /FunctionType 2 /Domain [0 1] /C0 [${comps(s0)}] /C1 [${comps(s1)}] /N 1 >>`
  }
  const n      = stops.length
  const bounds = stops.slice(1, n - 1).map(s => boundFmt(s[0])).join(' ')
  const encode = Array.from({ length: n - 1 }, () => '0 1').join(' ')
  const funcs  = stops.slice(0, n - 1).map((s0, j) => {
    const s1 = stops[j + 1]!
    return `<< /FunctionType 2 /Domain [0 1] /C0 [${comps(s0)}] /C1 [${comps(s1)}] /N 1 >>`
  }).join(' ')
  return `/Function << /FunctionType 3 /Domain [0 1] /Bounds [${bounds}] /Encode [${encode}] /Functions [${funcs}] >>`
}

type Matrix = Affine

// The geometry a color shading and its alpha mask share; an ellipse is a unit circle mapped onto the box by `matrix`
export function shadingGeometry(def: GradDef, pat: GradGeom): { lines: [string, string]; matrix?: Matrix } {
  const cx  = pat.x + pat.w / 2
  const cyp = pat.pageH - pat.y - pat.h / 2

  if (def.gradType === 0) {
    // CSS angle direction in screen coords is (sin, -cos); PDF's y axis points up,
    // so the vertical component flips to +cos – with -cos, to-bottom gradients invert
    const rad = def.angle * Math.PI / 180
    const dx = Math.sin(rad), dy = Math.cos(rad)
    const hw = pat.w / 2, hh = pat.h / 2
    const projs = [-hw*dx - hh*dy, hw*dx - hh*dy, -hw*dx + hh*dy, hw*dx + hh*dy]
    const tMin  = Math.min(...projs), tMax = Math.max(...projs)
    return { lines: [
      '/ShadingType 2',
      `/Coords [${hpf(cx+tMin*dx)} ${hpf(cyp+tMin*dy)} ${hpf(cx+tMax*dx)} ${hpf(cyp+tMax*dy)}]`,
    ] }
  }
  const gcx  = pat.x + pat.w * def.cx
  const gcyp = pat.pageH - (pat.y + pat.h * def.cy)
  if (def.rx !== undefined && def.ry !== undefined) {
    const rx = Math.max(1e-3, pat.w * def.rx), ry = Math.max(1e-3, pat.h * def.ry)
    // the focal point in the unit circle's own space
    const fu = pat.w * (def.fx - def.cx) / rx
    const fv = -pat.h * (def.fy - def.cy) / ry
    return { lines: ['/ShadingType 3', `/Coords [${hpf(fu)} ${hpf(fv)} 0 0 0 1]`], matrix: [rx, 0, 0, ry, gcx, gcyp] }
  }
  // farthest-corner, the CSS default ending-shape size, measured from the real center
  const dxMax = Math.max(gcx - pat.x, pat.x + pat.w - gcx)
  const dyMax = Math.max((pat.pageH - pat.y) - gcyp, gcyp - (pat.pageH - pat.y - pat.h))
  const r = Math.hypot(dxMax, dyMax)
  // the 0-radius inner circle, at the center unless an SVG focal point moves it
  const gfx  = pat.x + pat.w * def.fx
  const gfyp = pat.pageH - (pat.y + pat.h * def.fy)
  return { lines: [
    '/ShadingType 3',
    `/Coords [${hpf(gfx)} ${hpf(gfyp)} 0 ${hpf(gcx)} ${hpf(gcyp)} ${hpf(r)}]`,
  ] }
}

export const matrixStr = (m: Matrix) => m.map(hpf).join(' ')

export function putShadingPatterns(ctx: InternalCtx): void {
  if (!ctx.shadPats.length) return

  for (const pat of ctx.shadPats) {
    const def = ctx.gradDefs[pat.defIdx]
    if (!def) continue
    if (pat.tiled) { putTileShading(ctx, def, pat); continue }
    const oid = ctx.newObject()
    pat.objId = oid

    const stops = normalizeStops(def.stops)
    const geom  = shadingGeometry(def, pat)

    ctx.out('<<')
    ctx.out('/PatternType 2')
    ctx.out(`/Matrix [${matrixStr(composeAffine(pat.ctm, geom.matrix ?? IDENTITY))}]`)
    ctx.out('/Shading <<')
    ctx.out('/ColorSpace /DeviceRGB')
    ctx.out('/Extend [true true]')
    for (const line of geom.lines) ctx.out(line)
    ctx.out(buildFunction(stops, s => [s[1], s[2], s[3]]))
    ctx.out('>>')
    ctx.out('>>')
    ctx.out('endobj')
  }
}

// A tiled gradient's shading in its tile's own space, which each tile draws moved into place: its color, or gray, its
// alpha for the mask
function putTileShading(ctx: InternalCtx, def: GradDef, pat: ShadPat): void {
  const gray = !!pat.tiled?.gray
  const geom = shadingGeometry(def, { x: 0, y: 0, w: pat.w, h: pat.h, pageH: pat.h })
  pat.objId = ctx.newObject()
  ctx.out('<<')
  ctx.out(gray ? '/ColorSpace /DeviceGray' : '/ColorSpace /DeviceRGB')
  ctx.out('/Extend [true true]')
  for (const line of geom.lines) ctx.out(line)
  ctx.out(buildFunction(normalizeStops(def.stops), s => gray ? [s[4]] : [s[1], s[2], s[3]]))
  ctx.out('>>')
  ctx.out('endobj')
}

// Each tiled translucent gradient's mask: its alpha tiles as a luminosity group (white opaque, black clear) drawn with
// the pages' resources, and the ExtGState that sets it
export function putTileMasks(ctx: InternalCtx): void {
  for (const m of ctx.tileMasks) {
    const form = ctx.newObject()
    ctx.putStream(`/Type /XObject /Subtype /Form /FormType 1 /BBox [${m.box.map(hpf).join(' ')}] ` +
      `/Group << /Type /Group /S /Transparency /CS /DeviceGray >> /Resources ${ctx.resourceDictObjId} 0 R`, _te.encode(m.body), true)
    ctx.out('endobj')
    m.objId = ctx.newObject()
    ctx.out(`<< /Type /ExtGState /SMask << /Type /Mask /S /Luminosity /G ${form} 0 R >> >>`)
    ctx.out('endobj')
  }
}

// A translucent gradient's mask: its alpha as a gray shading of the same geometry, painted by a transparency group
// form that an ExtGState's luminosity /SMask takes (white opaque, black clear)
export function putGradientSoftMasks(ctx: InternalCtx): void {
  for (const [i, sm] of ctx.gradSoftMasks.entries()) {
    const def = ctx.gradDefs[sm.defIdx]
    if (def) sm.objId = putAlphaMask(ctx, def, sm, `ShM${i}`)
  }
}

function putAlphaMask(ctx: InternalCtx, def: GradDef, box: GradGeom, name: string): number {
  const stops = normalizeStops(def.stops)
  const geom  = shadingGeometry(def, box)

  const shadingOid = ctx.newObject()
  ctx.out('<<')
  for (const line of geom.lines) ctx.out(line)
  ctx.out('/ColorSpace /DeviceGray')
  ctx.out('/Extend [true true]')
  ctx.out(buildFunction(stops, s => [s[4]]))
  ctx.out('>>')
  ctx.out('endobj')

  const yp = box.pageH - box.y - box.h
  const formOid = ctx.newObject()
  ctx.putStream(`/Type /XObject /Subtype /Form /FormType 1 /BBox [${hpf(box.x)} ${hpf(yp)} ${hpf(box.x + box.w)} ${hpf(yp + box.h)}] ` +
    `/Group << /Type /Group /S /Transparency /CS /DeviceGray >> /Resources << /Shading << /${name} ${shadingOid} 0 R >> >>`,
    _te.encode(geom.matrix ? `q ${matrixStr(geom.matrix)} cm /${name} sh Q` : `/${name} sh`))
  ctx.out('endobj')

  const gsOid = ctx.newObject()
  ctx.out('<<')
  ctx.out('/Type /ExtGState')
  ctx.out(`/SMask << /Type /Mask /S /Luminosity /G ${formOid} 0 R >>`)
  ctx.out('>>')
  ctx.out('endobj')
  return gsOid
}

// add_form's Form XObjects, drawing with the pages' resources (one holding marked content was numbered by
// putStructTree)
export function putForms(ctx: InternalCtx): void {
  for (const f of ctx.forms) {
    if (f.objectNumber) ctx.newObjectDeferredBegin(f.objectNumber)
    else f.objectNumber = ctx.newObject()
    const box = (f.box ?? [0, 0, ctx.formatW, ctx.formatH]).map(hpf).join(' ')
    const group = f.group ? ' /Group << /Type /Group /S /Transparency /I true >>' : ''
    const parents = f.structParents === undefined ? '' : ` /StructParents ${f.structParents}`
    ctx.putStream(`/Type /XObject /Subtype /Form /BBox [${box}]${group}${parents} /Resources ${ctx.resourceDictObjId} 0 R`, _te.encode(f.body), true)
    ctx.out('endobj')
  }
}

export function putResourceDictionary(ctx: InternalCtx): void {
  ctx.newObjectDeferredBegin(ctx.resourceDictObjId)
  ctx.out('<<')
  ctx.out('/Font <<')
  for (const font of ctx.fonts) {
    if (!ctx.usedFonts.has(font.id)) continue
    if (font.objectNumber > 0) ctx.out(`/${font.id} ${font.objectNumber} 0 R`)
    // the vertical Type0 has a name of its own, which a column's text selects
    if (font.usedVertically && font.verticalObjectNumber > 0) {
      ctx.out(`/${font.id}V ${font.verticalObjectNumber} 0 R`)
    }
  }
  ctx.out('>>')

  const colr = ctx.colrRes
  if (ctx.images.length || colr.forms.length || ctx.forms.length) {
    ctx.out('/XObject <<')
    for (const img of ctx.images) ctx.out(`/${img.name} ${img.objectNumber} 0 R`)
    for (const [i, f] of colr.forms.entries()) ctx.out(`/CFm${i} ${f.oid} 0 R`)
    for (const f of ctx.forms) ctx.out(`/${f.name} ${f.objectNumber} 0 R`)
    ctx.out('>>')
  }

  // object 0 heads the free list, so an entry never given an object is left out
  const patterns = ctx.shadPats.filter(p => p.objId && !p.tiled), shadings = ctx.shadPats.filter(p => p.objId && p.tiled)
  if (patterns.length) {
    ctx.out('/Pattern <<')
    for (const p of patterns) ctx.out(`/${p.patName} ${p.objId} 0 R`)
    ctx.out('>>')
  }
  if (shadings.length) {
    ctx.out('/Shading <<')
    for (const p of shadings) ctx.out(`/${p.patName} ${p.objId} 0 R`)
    ctx.out('>>')
  }

  if (ctx.extGStates.length || ctx.gradSoftMasks.length || ctx.tileMasks.length) {
    ctx.out('/ExtGState <<')
    for (const [i, st] of ctx.extGStates.entries()) {
      ctx.out(`/GS${i} << /Type /ExtGState /ca ${hpf(st.alpha)} /CA ${hpf(st.strokeAlpha)} /BM /${st.blend} >>`)
    }
    // a mask's form is referenced from its ExtGState, so it has no /XObject name
    for (const sm of [...ctx.gradSoftMasks, ...ctx.tileMasks]) {
      if (sm.objId) ctx.out(`/${sm.gsName} ${sm.objId} 0 R`)
    }
    ctx.out('>>')
  }

  ctx.out('>>')
  ctx.out('endobj')
}

// The xref stream gives a member's index in two bytes, so a stream holds well under 65,536 of them
const OBJSTM_MEMBERS = 10_000

export function packObjStm(ctx: InternalCtx): void {
  while (ctx.objStmQueue.length) {
    const items   = ctx.objStmQueue.splice(0, OBJSTM_MEMBERS)
    const hparts: string[] = []
    const bparts: string[] = []
    let boff = 0

    for (const { oid, content } of items) {
      hparts.push(`${oid} ${boff}`)
      boff += content.length + 1
      bparts.push(content)
    }

    const hstr   = hparts.join(' ')
    const body   = `${hstr}\n${bparts.join('\n')}`
    const stmId  = ctx.newObject()
    ctx.putStream(`/Type /ObjStm /N ${items.length} /First ${hstr.length + 1}`, _te.encode(body), true)
    ctx.out('endobj')

    for (const [qi, it] of items.entries()) {
      ctx.objStmMembers.push([it.oid, stmId, qi])
    }
  }
}
