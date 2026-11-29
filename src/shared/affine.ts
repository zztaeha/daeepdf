// [a, b, c, d, e, f] maps x' = a*x + c*y + e, y' = b*x + d*y + f, as CSS matrix(), SVG transforms and PDF's cm do
export type Affine = [number, number, number, number, number, number]

export const IDENTITY: Affine = [1, 0, 0, 1, 0, 0]

export function applyAffine(m: Affine, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]
}

export function transformBox(m: Affine, [x0, y0, x1, y1]: readonly [number, number, number, number]): [number, number, number, number] {
  const ps = [applyAffine(m, x0, y0), applyAffine(m, x1, y0), applyAffine(m, x1, y1), applyAffine(m, x0, y1)]
  const xs = ps.map(p => p[0]), ys = ps.map(p => p[1])
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
}

// m1 applies first, then m2
export function composeAffine(m2: Affine, m1: Affine): Affine {
  const [a1, b1, c1, d1, e1, f1] = m1
  const [a2, b2, c2, d2, e2, f2] = m2
  return [
    a2 * a1 + c2 * b1,
    b2 * a1 + d2 * b1,
    a2 * c1 + c2 * d1,
    b2 * c1 + d2 * d1,
    a2 * e1 + c2 * f1 + e2,
    b2 * e1 + d2 * f1 + f2,
  ]
}

export function pivotAffine(m: Affine, ox: number, oy: number): Affine {
  return composeAffine([1, 0, 0, 1, ox, oy], composeAffine(m, [1, 0, 0, 1, -ox, -oy]))
}

export function invertAffine([a, b, c, d, e, f]: Affine): Affine | null {
  const det = a * d - b * c
  if (Math.abs(det) < 1e-12) return null
  return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det]
}

// css's e and f and the origin are in pt, y down; flipping y negates b, c and f, then the origin conjugates the whole
export function cssToPdfMatrix(css: Affine, originX: number, originY: number, pageH: number): Affine {
  const [a, b, c, d, e, f] = css
  return pivotAffine([a, -b, -c, d, e, -f], originX, pageH - originY)
}
