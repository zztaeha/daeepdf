// Strong right-to-left blocks (Hebrew, Arabic and its forms, Syriac, Thaana, N'Ko, Samaritan, Mandaic): enough to
// tell a paragraph that mixes directions, not a full UAX #9 class table
const RTL_RANGES: [number, number][] = [
  [0x0591, 0x08FF], // Hebrew through Arabic Extended-A
  [0xFB1D, 0xFDFF], // Hebrew + Arabic presentation forms-A
  [0xFE70, 0xFEFF], // Arabic presentation forms-B
]
export function isStrongRTL(cp: number): boolean {
  return RTL_RANGES.some(([a, b]) => cp >= a && cp <= b)
}

// digits and letters outside the RTL scripts run left to right even in RTL text; neutrals (null) take their neighbors'
export function charDirection(ch: string): 'ltr' | 'rtl' | null {
  // digits first: Arabic-Indic ones sit inside the RTL script ranges yet still run left to right
  if (/\p{Nd}/u.test(ch)) return 'ltr'
  if (isStrongRTL(ch.codePointAt(0)!)) return 'rtl'
  return /\p{L}/u.test(ch) ? 'ltr' : null
}
