import { readU32BE, asciiTag } from '../shared/bytes.js'

export type SniffedFormat =
  | 'jpeg' | 'png' | 'tiff'
  | 'gif' | 'bmp' | 'ico' | 'webp' | 'avif' | 'svg'
  | 'unknown'

// SVG is markup, not a binary signature: a URL without an .svg extension still serves it
// comment bodies exclude "-->" so a run of comments can't backtrack exponentially (ReDoS)
const SVG_START = /^\s*(?:<\?xml[^>]*>\s*)?(?:<!--(?:[^-]|-(?!->))*-->\s*)*(?:<!DOCTYPE[^>]*>\s*)?<svg[\s>]/i

export function sniffFormat(b: Uint8Array): SniffedFormat {
  if (b.length >= 2 && b[0] === 0xFF && b[1] === 0xD8) return 'jpeg'
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return 'png'
  if (b.length >= 4 && ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2A && b[3] === 0x00)
                     || (b[0] === 0x4D && b[1] === 0x4D && b[2] === 0x00 && b[3] === 0x2A))) return 'tiff'
  if (b.length >= 4 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'gif'
  if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4D) return 'bmp'
  if (b.length >= 4 && b[0] === 0x00 && b[1] === 0x00 && b[2] === 0x01 && b[3] === 0x00) return 'ico'
  const tag = (o: number) => asciiTag(b, o)
  if (b.length >= 12 && tag(0) === 'RIFF' && tag(8) === 'WEBP') return 'webp'
  if (b.length >= 12 && tag(4) === 'ftyp') {
    // MIAF encoders often write a generic major brand (mif1) and list avif only among the compatible brands, which
    // follow the 4-byte minor_version at offset 16
    if (tag(8) === 'avif' || tag(8) === 'avis') return 'avif'
    const boxSize = readU32BE(b, 0)
    const end = boxSize > 0 ? Math.min(boxSize, b.length) : b.length
    for (let o = 16; o + 4 <= end; o += 4) {
      if (tag(o) === 'avif' || tag(o) === 'avis') return 'avif'
    }
  }
  if (SVG_START.test(new TextDecoder().decode(b.subarray(0, 1024)))) return 'svg'
  return 'unknown'
}
