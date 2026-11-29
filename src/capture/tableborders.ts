import type { DrawCommand, LineCommand } from '../shared/index.js'
import { PX_PER_PT, BREAK_ATTR, paginate, paginateSpan, stackOpacity, stackBlend, type WalkerCtx } from './types.js'
import { parseColorAlpha, styleOf } from './css/css.js'
import { DOUBLE_MIN_PX, border3dBands, border3dShades, combineOpacity, doubleStripes, splitColorAlpha } from './emit.js'
import { heldAbove, isJoinRow, isJunctionRow, isSpacerRow, repeatedFrom } from './breaks.js'

// A collapsed table's borders (CSS 2.1 17.6.2): each grid edge draws one, the winner among the parts meeting there,
// centered on the grid line as Chrome paints them; the parts draw none of their own (walk.ts)

interface Side { width: number; style: string; color: string }
type Edge = 'Top' | 'Right' | 'Bottom' | 'Left'

// ascending: the later of two equally wide borders wins
const STYLE_RANK = ['inset', 'groove', 'outset', 'ridge', 'dotted', 'dashed', 'solid', 'double']

function side(s: CSSStyleDeclaration | null | undefined, edge: Edge): Side | null {
  if (!s) return null
  const style = s.getPropertyValue(`border-${edge.toLowerCase()}-style`)
  return { style, width: parseFloat(s.getPropertyValue(`border-${edge.toLowerCase()}-width`)) || 0, color: s.getPropertyValue(`border-${edge.toLowerCase()}-color`) }
}

// hidden wins outright and none loses; then the widest, the higher style, and the earliest (cell before row before
// row group before column before column group before table, the top or left one first)
function resolve(candidates: Array<Side | null | undefined>): Side | null {
  if (candidates.some(c => c?.style === 'hidden')) return null
  let best: Side | null = null
  for (const c of candidates) {
    if (!c || c.style === 'none' || c.width <= 0) continue
    if (!best || c.width > best.width || (c.width === best.width && STYLE_RANK.indexOf(c.style) > STYLE_RANK.indexOf(best.style))) best = c
  }
  return best
}

const same = (a: Side | null, b: Side | null) => !!a && !!b && a.width === b.width && a.style === b.style && a.color === b.color

interface Row { el: Element; s: CSSStyleDeclaration; group: { el: Element; s: CSSStyleDeclaration } | null; top: number; bottom: number }

// How far relative positioning moves a box, which leaves the table's grid, and its borders, where they are
const shift = (s: CSSStyleDeclaration | null | undefined) =>
  s?.position === 'relative' ? { x: parseFloat(s.left) || 0, y: parseFloat(s.top) || 0 } : { x: 0, y: 0 }

export function collapsedBorders(table: Element, ctx: WalkerCtx): DrawCommand[] {
  const ts = styleOf(table)
  // columns run from the table's start side: a right-to-left table's first is on the right
  const rtl = ts.direction === 'rtl', dir = rtl ? -1 : 1
  const [START, END]: [Edge, Edge] = rtl ? ['Right', 'Left'] : ['Left', 'Right']
  // rows in the order they're laid out (a header group first), their groups, and the page breaks' spacer rows
  const rows: Array<Row | null> = []
  // how far each page break's spacer row lifted the row above it
  const lifted = new Map<number, number>()
  const visible = (el: Element) => { const s = styleOf(el); return s.display === 'none' ? null : s }
  // a page break's spacer row is a gap in the grid; a repeated header or footer row is a row of its thead or tfoot,
  // whose borders Chrome's print draws again as on page 1
  const addRow = (el: Element, s: CSSStyleDeclaration, group: Row['group']) => {
    const r = el.getBoundingClientRect(), dy = shift(s).y + shift(group?.s).y, from = repeatedFrom(el)
    // a repeated header and the row below it meet at the bottom of the junction row between them, a body row and the
    // repeated footer below it at the bottom of the join row
    if (isJunctionRow(el) || isJoinRow(el)) { if (rows.at(-1)) rows.at(-1)!.bottom = r.bottom - dy; return }
    if (from) group = { el: from, s: styleOf(from) }
    if (isSpacerRow(el)) lifted.set(rows.length, heldAbove(el))
    rows.push(isSpacerRow(el) ? null : { el, s, group, top: r.top - dy, bottom: r.bottom - dy })
  }
  const ordered: Array<{ top: number; row: () => void }> = []
  for (const child of Array.from(table.children)) {
    const s = visible(child)
    if (!s) continue
    if (s.display === 'table-row') ordered.push({ top: child.getBoundingClientRect().top, row: () => addRow(child, s, null) })
    else if (/^table-(row|header|footer)-group$/.test(s.display)) {
      for (const tr of Array.from(child.children)) {
        const rs = visible(tr)
        if (rs?.display === 'table-row') ordered.push({ top: tr.getBoundingClientRect().top, row: () => addRow(tr, rs, { el: child, s }) })
      }
    }
  }
  ordered.sort((a, b) => a.top - b.top).forEach(o => o.row())

  // Cells placed as the HTML table model spans them. The grid's columns are the stretches between the boundaries a
  // cell, column or column group edge falls on, their slots all alike: a colspan of 1000 is one column, not 1000
  const placed: Array<{ cell: Element; r: number; last: number; c: number; cols: number }> = []
  const cellStyle = new Map<Element, CSSStyleDeclaration>()
  const edgeX = new Map<number, number>()
  const held: Array<Array<[number, number]>> = rows.map(() => [])
  let width = 0
  rows.forEach((row, r) => {
    if (!row) return
    const taken = held[r]!.sort((a, b) => a[0] - b[0])
    let c = 0, t = 0
    for (const cell of Array.from(row.el.children)) {
      const s = visible(cell)
      if (s?.display !== 'table-cell') continue
      for (; t < taken.length && taken[t]![0] <= c; t++) c = Math.max(c, taken[t]![1])
      const span = cell as HTMLTableCellElement
      const cols = Math.max(1, span.colSpan || 1)
      // a span ends with its row group, as the browser lays it out, and rowspan 0 runs to there
      const rowSpan = span.rowSpan === 0 ? Infinity : span.rowSpan || 1
      let last = r
      for (let k = r + 1; k < r + rowSpan && rows[k]?.el.parentElement === row.el.parentElement; k++) { last = k; held[k]!.push([c, c + cols]) }
      placed.push({ cell, r, last, c, cols })
      cellStyle.set(cell, s)
      const rect = cell.getBoundingClientRect(), dx = shift(s).x + shift(row.s).x + shift(row.group?.s).x
      if (!edgeX.has(c)) edgeX.set(c, (rtl ? rect.right : rect.left) - dx)
      if (!edgeX.has(c + cols)) edgeX.set(c + cols, (rtl ? rect.left : rect.right) - dx)
      c += cols
      width = Math.max(width, c)
    }
  })
  if (!width) return []

  const colRanges: Array<{ s: CSSStyleDeclaration; from: number; to: number }> = [], groups: Array<{ s: CSSStyleDeclaration; first: number; last: number }> = []
  let c0 = 0
  for (const child of Array.from(table.children)) {
    const s = visible(child)
    if (s?.display === 'table-column') { colRanges.push({ s, from: c0, to: ++c0 }); continue }
    if (s?.display !== 'table-column-group') continue
    const cols = Array.from(child.children).filter(k => visible(k)?.display === 'table-column')
    const first = c0
    if (cols.length) for (const k of cols) colRanges.push({ s: styleOf(k), from: c0, to: c0 += Math.max(1, (k as HTMLTableColElement).span || 1) })
    else c0 += Math.max(1, (child as HTMLTableColElement).span || 1)
    groups.push({ s, first, last: c0 - 1 })
  }

  const bounds = new Set([0, width])
  for (const p of placed) bounds.add(p.c).add(p.c + p.cols)
  // a col span stays one stretch: a line inside it has an x only where a cell's edge falls, a boundary already
  for (const { from, to } of colRanges) for (const b of [from, to]) if (b <= width) bounds.add(b)
  for (const g of groups) for (const b of [g.first, g.last + 1]) if (b <= width) bounds.add(b)
  const columnAt = new Map([...bounds].sort((a, b) => a - b).map((b, k) => [b, k]))
  const C = columnAt.size - 1
  // a boundary's grid column, one past the grid's end for a boundary past the table's last cell
  const index = (b: number) => b > width ? C + 1 : columnAt.get(b)!

  // slots: the cell covering each row and grid column; the x of each column line; columns and groups, by column
  const grid: Array<Array<Element | undefined>> = rows.map(() => [])
  for (const { cell, r, last, c, cols } of placed) for (let k = r; k <= last; k++) for (let j = index(c); j < index(c + cols); j++) grid[k]![j] = cell
  const xs: Array<number | undefined> = []
  for (const [b, k] of columnAt) xs[k] = edgeX.get(b)
  const col: Array<CSSStyleDeclaration | undefined> = [], colGroup: Array<{ s: CSSStyleDeclaration; first: number; last: number } | undefined> = []
  for (const { s, from, to } of colRanges) for (let j = index(from); j < index(to) && j <= C; j++) col[j] = s
  for (const { s, first: f, last: l } of groups) {
    const first = index(f), last = index(l + 1) - 1
    for (let j = first; j <= last && j <= C; j++) colGroup[j] = { s, first, last }
  }

  const R = rows.length
  const cellAt = (r: number, c: number) => (r >= 0 && r < R && c >= 0 && c < C ? grid[r]![c] : undefined)
  // A row group's borders close its first and last rows, not a page break's cut nor where the rows a break repeats
  // meet it, as it goes on past them; a repeated header or footer opens and closes its own on each page
  const groupEdge = (r: number, next: number) => !!rows[r] && (repeated(r) || (rows[next] !== null && !repeated(next))) &&
    rows[next]?.group?.el !== rows[r]!.group?.el
  const firstRow = rows.findIndex(Boolean), lastRow = R - 1 - [...rows].reverse().findIndex(Boolean)
  // Rows a break repeats (breaks.ts) start or end their page as the table does, so the table's border closes them;
  // where they meet the body rows Chrome collapses neither side into the other, and draws both, the lower on top
  const repeated = (r: number) => !!rows[r]?.el.hasAttribute(BREAK_ATTR)
  const opens = (r: number) => r === firstRow || (rows[r - 1] === null && repeated(r))
  const closes = (r: number) => r === lastRow || (rows[r + 1] === null && repeated(r))
  const junction = (r: number) => !!rows[r - 1] && !!rows[r] && repeated(r - 1) !== repeated(r)
  // Across a page break Chrome draws a body row's border as the one it shares with the body row on the break's other
  // side, a repeated header's bottom as its own on page 1, and a repeated footer's top as its own on the last page
  const body = (r: number) => !!rows[r] && !repeated(r)
  const bodyAbove = (r: number) => { for (let k = r - 1; k >= 0; k--) if (body(k)) return k; return r - 1 }
  const bodyBelow = (r: number) => { for (let k = r; k < R; k++) if (body(k)) return k; return r }
  const ownLine = (k: number) => rows.reduce((line, row, i) => body(i) && row!.group?.el === rows[k]!.group?.el ? i + 1 : line, -1)
  // the borders meeting where row a's bottom faces row b's top, either one missing at the grid's edge or a gap
  const sides = (a: number, b: number, c: number) => {
    const above = rows[a], below = rows[b], up = above ? cellAt(a, c) : undefined, down = below ? cellAt(b, c) : undefined
    return {
      up, down,
      upper: [
        up && side(cellStyle.get(up), 'Bottom'), above && side(above.s, 'Bottom'),
        above && groupEdge(a, b) ? side(above.group?.s, 'Bottom') : null,
        closes(a) ? side(col[c], 'Bottom') : null, closes(a) ? side(colGroup[c]?.s, 'Bottom') : null,
        above && closes(a) ? side(ts, 'Bottom') : null,
      ],
      lower: [
        down && side(cellStyle.get(down), 'Top'), below && side(below.s, 'Top'),
        below && groupEdge(b, a) ? side(below.group?.s, 'Top') : null,
        opens(b) ? side(col[c], 'Top') : null, opens(b) ? side(colGroup[c]?.s, 'Top') : null,
        below && opens(b) ? side(ts, 'Top') : null,
      ],
    }
  }

  // the border row a's bottom and row b's top resolve to together, the upper first at a tie
  const between = (a: number, b: number, c: number) => { const { upper, lower } = sides(a, b, c); return resolve(upper.flatMap((u, k) => [u, lower[k]])) }

  // H[r][c]: the border above row r (r = R: below the last), its lower side's at a junction, whose upper side's is
  // U[r][c]; V[r][c]: before column c (c = C: after the last)
  const H: Array<Array<Side | null>> = [], U: Array<Array<Side | null>> = [], V: Array<Array<Side | null>> = []
  for (let r = 0; r <= R; r++) {
    H[r] = []
    U[r] = []
    const across = (rows[r - 1] === null || repeated(r - 1)) && body(r)
    const a = across ? bodyAbove(r) : r - 1, b = rows[r] === null && body(r - 1) ? bodyBelow(r) : r
    const head = junction(r) && body(r) ? ownLine(r - 1) : -1, foot = junction(r) && body(r - 1)
    // below a span a break cuts, which goes on there, Chrome's print draws no border along the rows' top
    const sliced = across && Array.from(rows[r]!.el.children).some(k => k.hasAttribute(BREAK_ATTR))
    for (let c = 0; c < C; c++) {
      // a junction's upper side: over a repeated footer, the body row's bottom as it meets the next past the break;
      // under a repeated header, its bottom as on page 1, or with no row in the table, as it meets the row below
      if (foot) U[r]![c] = between(r - 1, bodyBelow(r), c)
      else if (junction(r)) U[r]![c] = head >= 0 && head < r ? H[head]![c] ?? null : between(r - 1, r, c)
      if (sliced) { H[r]![c] = null; continue }
      const { up, down, upper, lower } = sides(a, b, c)
      // one cell, or one a break cuts, which goes on past it with no border there
      if (up && (up === down || down?.hasAttribute(BREAK_ATTR))) { H[r]![c] = null; continue }
      // a tie goes by type first, then the upper one: cell above, cell below, row above, row below, and so on
      H[r]![c] = resolve(junction(r) && !body(r) ? lower : upper.flatMap((u, k) => [u, lower[k]]))
    }
  }
  // a repeated footer's top, as the table's own footer has it once that line is resolved, or with none in the table (a
  // break's copy of it), as it meets the body row above
  for (let r = 1; r < R; r++) {
    if (!junction(r) || !body(r - 1)) continue
    const own = rows.findIndex((row, i) => body(i) && row!.group?.el === rows[r]!.group?.el)
    H[r] = own > r ? H[own]!.slice() : H[r]!.map((_, c) => between(r - 1, r, c))
  }
  // a row whose bottom border a spacer row hid ends where it did before the break, as in Chrome's print
  rows.forEach((row, r) => { if (row) row.bottom += lifted.get(r + 1) ?? 0 })
  for (let r = 0; r < R; r++) {
    V[r] = []
    const row = rows[r]
    for (let c = 0; c <= C; c++) {
      if (!row) { V[r]![c] = null; continue }
      const before = cellAt(r, c - 1), after = cellAt(r, c)
      if (before && before === after) { V[r]![c] = null; continue }
      const g = colGroup[c - 1], h = colGroup[c]
      V[r]![c] = resolve([
        before && side(cellStyle.get(before), END), after && side(cellStyle.get(after), START),
        c === 0 ? side(row.s, START) : c === C ? side(row.s, END) : null,
        c === 0 ? side(row.group?.s, START) : c === C ? side(row.group?.s, END) : null,
        side(col[c - 1], END), side(col[c], START),
        g && g.last === c - 1 ? side(g.s, END) : null, h && h.first === c ? side(h.s, START) : null,
        c === 0 ? side(ts, START) : c === C ? side(ts, END) : null,
      ])
    }
  }

  // the upper side of a junction first, then narrower borders first, so at a corner the wider one is on top, as
  // Chrome gives it the joint
  interface Segment { b: Side; x1: number; y1: number; x2: number; y2: number; layer: number; page?: number; half?: number | undefined }
  const segments: Segment[] = []
  const out: DrawCommand[] = []
  const left = ctx.containerRect.left, top = ctx.containerRect.top
  const opacity = stackOpacity(ctx), blend = stackBlend(ctx)
  // a border as lines centered on (x1, y1)-(x2, y2), its width across them, page by page; a horizontal one on its
  // row's page, and only the half on its row's side (half: -1 above the line, 1 below) where a page break cuts it
  const line = ({ b, x1, y1, x2, y2, page: on, half }: Segment) => {
    const ca = parseColorAlpha(b.color)
    if (!ca || !ca[3]) return
    const w = b.width / PX_PER_PT / (half ? 2 : 1), vertical = x1 === x2
    // a double border is two lines at its outer stripes (doubleStripes); a 3D one its collapsed bands, the side above
    // or left of the line taken as the outer one, as Chrome shades them
    const shades = /^(groove|ridge|inset|outset)$/.test(b.style) ? border3dShades(ca) : null
    const stripe = doubleStripes(b.width)[0] * w
    const strokes = b.style === 'double' && b.width >= DOUBLE_MIN_PX ? [stripe / 2 - w / 2, w / 2 - stripe / 2].map(o => ({ o, w: stripe, ca }))
      : shades ? border3dBands(b.style, 0, true).map(([f0, f1, dark]) => ({ o: ((f0 + f1) / 2 - 0.5) * w, w: (f1 - f0) * w, ca: dark ? shades.dark : shades.light }))
      : [{ o: 0, w, ca }]
    const lineStyle = b.style === 'dashed' || b.style === 'dotted' ? b.style : 'solid'
    const [ax1, ay1, ax2, ay2] = [(x1 - left) / PX_PER_PT, (y1 - top) / PX_PER_PT + (half ?? 0) * w / 2, (x2 - left) / PX_PER_PT, (y2 - top) / PX_PER_PT + (half ?? 0) * w / 2]
    for (const { o, w: sw, ca } of strokes) {
      const { color, alpha } = splitColorAlpha(ca)
      const spans = vertical ? paginateSpan(ay1, ay2 - ay1, ctx) : on ? [{ page: on, y: ay1 + o - (on - 1) * ctx.pageH }] : [paginate(ay1 + o, ctx.pageH)]
      for (const { page, y } of spans) {
        const dy = y - (vertical ? ay1 : ay1 + o)
        out.push({
          type: 'line', page,
          x1: ax1 + (vertical ? o : 0), y1: ay1 + (vertical ? 0 : o) + dy, x2: ax2 + (vertical ? o : 0), y2: ay2 + (vertical ? 0 : o) + dy,
          width: sw, color: color!, lineStyle,
          opacity: combineOpacity(opacity, alpha), blend,
        } as LineCommand)
      }
    }
  }
  const lineY = (r: number) => (r < R && rows[r] ? rows[r]!.top : rows[r - 1]!.bottom)
  // The page a line on a row's top or bottom edge is drawn on: that edge's, a px in (no further than the row's middle),
  // as the page-break pass can push a row a hair short of a page's top (atPageTop); a row a break cuts spans two
  const pageOf = (r: number, edge: 'top' | 'bottom') => {
    const { top: t, bottom: b } = rows[r]!, mid = (t + b) / 2
    return paginate(((edge === 'top' ? Math.min(t + 1, mid) : Math.max(b - 1, mid)) - top) / PX_PER_PT, ctx.pageH).page
  }
  const pageEdge = (page: number) => top + (page - 1) * ctx.pageH * PX_PER_PT
  // A joint (where row line r meets column line c) belongs to the strongest border meeting there, which runs through
  // it; the others stop at its edge, so none shows through a double or dashed one
  const joint = (r: number, c: number) => {
    const hs = [H[r]?.[c - 1], H[r]?.[c], U[r]?.[c - 1], U[r]?.[c]], vs = [V[r - 1]?.[c], V[r]?.[c]]
    const hw = Math.max(0, ...hs.map(b => b?.width ?? 0)) / 2, vw = Math.max(0, ...vs.map(b => b?.width ?? 0)) / 2
    return { owner: resolve([...hs, ...vs]), hw, vw }
  }
  // horizontal runs: through a joint they own, else stopping at its edge
  for (let r = 0; r <= R; r++) {
    if (!rows[r] && !rows[r - 1]) continue
    // a page break's cut shows the half of a border on its row's side, unless the table's border closes a repeated row
    const page = rows[r] ? pageOf(r, 'top') : pageOf(r - 1, 'bottom')
    const half = rows[r - 1] === null && !repeated(r) ? 1 : rows[r] === null && !repeated(r - 1) ? -1 : undefined
    for (const [layer, L] of [[0, U[r]!], [1, H[r]!]] as const) {
      for (let c = 0; c < C; c++) {
        const b = L[c] ?? null
        if (!b) continue
        let last = c
        while (last + 1 < C && same(L[last + 1] ?? null, b)) last++
        const grow = (k: number) => { const j = joint(r, k); return same(j.owner, b) ? j.vw : -j.vw }
        // the table's border over a repeated row at a cut stays whole on its page, as Chrome leaves it room
        const y = rows[r - 1] === null && repeated(r) ? Math.max(lineY(r), pageEdge(pageOf(r, 'top')) + b.width / 2)
          : rows[r] === null && repeated(r - 1) ? Math.min(lineY(r), pageEdge(pageOf(r - 1, 'bottom') + 1) - b.width / 2) : lineY(r)
        if (xs[c] !== undefined && xs[last + 1] !== undefined) {
          segments.push({ b, x1: xs[c]! - dir * grow(c), y1: y, x2: xs[last + 1]! + dir * grow(last + 1), y2: y, layer, page, half })
        }
        c = last
      }
    }
  }
  // vertical runs down each column line, the same way at their ends
  for (let c = 0; c <= C; c++) {
    if (xs[c] === undefined) continue
    for (let r = 0; r < R; r++) {
      const b = V[r]![c] ?? null
      if (!b) continue
      let last = r
      while (last + 1 < R && same(V[last + 1]![c] ?? null, b)) last++
      // at a page break's cut, no further than its row's page
      const grow = (k: number) => { const j = joint(k, c); return same(j.owner, b) ? j.hw : -j.hw }
      const y1 = rows[r - 1] === null ? Math.max(rows[r]!.top, pageEdge(pageOf(r, 'top'))) : rows[r]!.top - grow(r)
      const y2 = rows[last + 1] === null ? Math.min(rows[last]!.bottom, pageEdge(pageOf(last, 'bottom') + 1)) : rows[last]!.bottom + grow(last + 1)
      segments.push({ b, x1: xs[c]!, y1, x2: xs[c]!, y2, layer: 1 })
      r = last
    }
  }
  segments.sort((a, b) => a.layer - b.layer || a.b.width - b.b.width).forEach(line)
  return out
}

// A cell's padding box, inside the half of each collapsed border its layout takes
function paddingRect(cell: Element): DOMRect {
  const r = cell.getBoundingClientRect()
  return new DOMRect(r.left + cell.clientLeft, r.top + cell.clientTop, cell.clientWidth, cell.clientHeight)
}

// Whole cells, as Chrome paints it: a row's, a row group's rows' (not a break's), a column's or column group's starting
// in it, repeated rows too; undefined for other boxes. inside: a part moved off the grid shows in cells' padding boxes
export function partCells(el: Element, s: CSSStyleDeclaration, ctx: Pick<WalkerCtx, 'tableCells'>, inside = false): DOMRect[] | undefined {
  if (inside && s.display === 'table-cell') return [paddingRect(el)]
  if (!/^table-(row|row-group|header-group|footer-group|column|column-group)$/.test(s.display)) return undefined
  if (s.backgroundImage === 'none' && !parseColorAlpha(s.backgroundColor)?.[3]) return undefined
  const kids = (p: Element, display: RegExp) => Array.from(p.children).filter(k => display.test(styleOf(k).display))
  const cells = (row: Element) => kids(row, /^table-cell$/).map(c => inside ? paddingRect(c) : c.getBoundingClientRect())
  if (s.display === 'table-row') return cells(el)
  if (!s.display.startsWith('table-column')) return kids(el, /^table-row$/).filter(r => !r.hasAttribute(BREAK_ATTR)).flatMap(cells)
  const parent = el.parentElement!
  const table = s.display === 'table-column' && styleOf(parent).display === 'table-column-group' ? parent.parentElement! : parent
  // the table's cells are read once for all its columns, which each take those starting in them by binary search
  let all = ctx.tableCells.get(table)
  if (!all) {
    const rows = kids(table, /^table-(row|row-group|header-group|footer-group)$/).flatMap(k => styleOf(k).display === 'table-row' ? [k] : kids(k, /^table-row$/))
    const rtl = styleOf(table).direction === 'rtl'
    const rects = rows.filter(r => !isSpacerRow(r)).flatMap(cells)
    const starts = rects.map(c => rtl ? c.right : c.left)
    all = { rects, starts, rtl, byStart: rects.map((_, i) => i).sort((a, b) => starts[a]! - starts[b]!) }
    ctx.tableCells.set(table, all)
  }
  // a cell starts in the column its start edge falls in
  const { rects, starts, byStart, rtl } = all, box = el.getBoundingClientRect()
  let lo = 0
  for (let hi = byStart.length; lo < hi;) { const mid = (lo + hi) >> 1; if (starts[byStart[mid]!]! < box.left - 0.5) lo = mid + 1; else hi = mid }
  const mine: number[] = []
  for (let k = lo; k < byStart.length && starts[byStart[k]!]! <= box.right + 0.5; k++) {
    const i = byStart[k]!, c = rects[i]!
    if (rtl ? c.right > box.left + 0.5 && c.right <= box.right + 0.5 : c.left >= box.left - 0.5 && c.left < box.right - 0.5) mine.push(i)
  }
  return mine.sort((a, b) => a - b).map(i => rects[i]!)
}
