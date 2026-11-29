export type Color      = [number, number, number]
export type ColorAlpha = [number, number, number, number]

export const clamp01 = (v: number): number => Math.max(0, Math.min(1, v))

// h runs along the horizontal edge and v along the vertical: border-radius: 20px / 40px is h 20, v 40
export interface Corner {
  h: number
  v: number
}

export interface BorderRadius {
  // every corner circular at this radius
  all?:          number
  topLeft?:      Corner
  topRight?:     Corner
  bottomRight?:  Corner
  bottomLeft?:   Corner
}

export interface BoxShadow {
  x:       number
  y:       number
  blur:    number
  spread?: number | undefined
  color:   ColorAlpha
  inset?:  boolean
}

export interface GradientStop {
  color:    ColorAlpha
  position: number
  // a length stop, in pt: its fraction waits for the gradient line's length, known once the box is painted
  posPt?:   number
  // a color hint ("red, 30%, blue"): where its neighbors' blend is halfway, made into stops by css.ts
  hint?:    boolean
}

// straightAlpha: stops interpolate unpremultiplied, as browsers paint SVG gradients; CSS gradients are premultiplied,
// so a fade to transparent keeps its hue
export type Gradient =
  | { type: 'linear'; angle: number; corner?: string | undefined; repeating?: boolean | undefined; straightAlpha?: boolean | undefined; stops: GradientStop[] }
  // fx/fy: SVG's focal point, the inner circle's center (CSS has none, so cx/cy). rx/ry: radii as fractions of the box;
  // a CSS gradient keeps its size and position tokens until the box is known
  | { type: 'radial'; cx?: number; cy?: number; fx?: number; fy?: number; rx?: number; ry?: number
      circle?: boolean | undefined; size?: string[] | undefined; position?: [string, string] | undefined
      repeating?: boolean | undefined; straightAlpha?: boolean | undefined; stops: GradientStop[] }

// PDF shadings have no conic type, so a conic gradient is painted on a canvas, outside the Gradient union
export interface ConicGradient {
  fromDeg:    number
  // computed-style center ("50% 50%", "10px 20%"), resolved against the painted box
  position?:  [string, string] | undefined
  repeating?: boolean | undefined
  stops:      GradientStop[]
}
