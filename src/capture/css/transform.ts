// CSS transforms as 2D affines; a 3D one (matrix3d, perspective) has no 2D form, and walk.ts leaves its element
// untransformed rather than risk a wrong projection

import { composeAffine, IDENTITY, type Affine } from '../../shared/affine.js'
import { resolveLength, splitPositionPair } from './css.js'
import { PX_PER_PT } from '../types.js'

// getComputedStyle(el).transform always resolves to this form for a 2D
// transform (browsers only emit matrix3d for anything with 3D components)
export function parseCSSMatrix(transformStr: string): Affine | null {
  const m = transformStr.match(/^matrix\(([^)]+)\)$/)
  if (!m) return null
  const parts = (m[1] ?? '').split(',').map(v => parseFloat(v.trim()))
  if (parts.length !== 6 || parts.some(Number.isNaN)) return null
  return parts as Affine
}

// CSS Transforms 2's individual properties apply before transform, in this order
export const TRANSFORM_PROPS = ['translate', 'rotate', 'scale', 'transform'] as const

const isSet = (v: string) => !!v && v !== 'none'

export const hasTransform = (s: CSSStyleDeclaration): boolean => TRANSFORM_PROPS.some(p => isSet(s.getPropertyValue(p)))

// e and f in pt, about transform-origin (the caller's pivot); percentages resolve against the border box; null for 3D
export function transformMatrix([translate, rotate, scale, transform]: string[], wPt: number, hPt: number): Affine | null {
  const steps: Affine[] = []
  if (isSet(translate!)) {
    const [x = '', y = '0px', z] = splitPositionPair(translate!)
    const tx = resolveLength(x, wPt), ty = resolveLength(y, hPt)
    if (z !== undefined || tx === null || ty === null) return null
    steps.push([1, 0, 0, 1, tx, ty])
  }
  if (isSet(rotate!)) {
    // a 2D rotation computes to a bare angle in deg; one about the x or y axis keeps its axis
    const deg = rotate!.match(/^(-?[\d.e+-]+)deg$/)
    if (!deg) return null
    const r = +deg[1]! * Math.PI / 180
    steps.push([Math.cos(r), Math.sin(r), -Math.sin(r), Math.cos(r), 0, 0])
  }
  if (isSet(scale!)) {
    const [sx = 1, sy = sx, sz] = scale!.split(/\s+/).map(Number)
    if (sz !== undefined) return null
    steps.push([sx, 0, 0, sy, 0, 0])
  }
  if (isSet(transform!)) {
    const m = parseCSSMatrix(transform!)
    if (!m) return null
    steps.push([m[0], m[1], m[2], m[3], m[4] / PX_PER_PT, m[5] / PX_PER_PT])
  }
  return steps.reduce((all, step) => composeAffine(all, step), IDENTITY)
}
