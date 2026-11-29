import { MAX_IMAGE_PIXELS } from './parse.js'

export interface RawImage {
  width:      number
  height:     number
  colorSpace: 'DeviceRGB' | 'DeviceGray'
  data:       Uint8Array
  smask:      Uint8Array | null
}

// Keyed by the bytes images.ts shares among equal images, so each picture decodes once. Weak both ways: the bytes
// live while the decode is drawn, the decode while the bytes do
const _decodeCache = new WeakMap<Uint8Array, Promise<RawImage | string>>()
const _decodedFrom = new WeakMap<RawImage, Uint8Array>()
// the export each decode was last charged to: one that reuses another's decode holds it too
const _chargedTo = new WeakMap<RawImage, Budget>()

// an export's raster budget (canvaspaint.ts); held: the pixels stay in memory past the layout pass
interface Budget { take(px: number, held?: boolean): boolean }

const UNDECODABLE = 'could not be decoded'

// Charged to the export's raster budget once per export; a string says why there are no pixels
export async function decodeToRaw(bytes: Uint8Array, budget: Budget): Promise<RawImage | string> {
  let p = _decodeCache.get(bytes)
  if (!p) {
    p = decodeToRawUncached(bytes, budget).then(raw => {
      if (typeof raw !== 'string') { _decodedFrom.set(raw, bytes); _chargedTo.set(raw, budget) }
      return raw
    })
    _decodeCache.set(bytes, p)
  }
  const raw = await p
  if (typeof raw === 'string' || _chargedTo.get(raw) === budget) return raw
  if (!budget.take(raw.width * raw.height, true)) return "past the export's raster budget"
  _chargedTo.set(raw, budget)
  return raw
}

// An <img> reads the size from the header on load and decodes the pixels only when drawn
function loadImage(bytes: Uint8Array): Promise<HTMLImageElement | null> {
  return new Promise(resolve => {
    const url = URL.createObjectURL(new Blob([bytes as unknown as ArrayBuffer]))
    const img = new Image()
    img.onload = () => { URL.revokeObjectURL(url); resolve(img) }
    img.onerror = () => { URL.revokeObjectURL(url); resolve(null) }
    img.src = url
  })
}

export async function imageSize(bytes: Uint8Array): Promise<{ w: number; h: number } | null> {
  const img = await loadImage(bytes)
  return img && { w: img.naturalWidth, h: img.naturalHeight }
}

async function decodeToRawUncached(bytes: Uint8Array, budget: Budget): Promise<RawImage | string> {
  try {
    const img = await loadImage(bytes)
    const w = img?.naturalWidth ?? 0, h = img?.naturalHeight ?? 0
    if (!img || !w || !h) return UNDECODABLE
    if (w * h > MAX_IMAGE_PIXELS) return `over ${MAX_IMAGE_PIXELS / 1e6} megapixels`
    // a spent budget is this export's, not the image's: the next export decodes it afresh
    if (!budget.take(w * h, true)) { _decodeCache.delete(bytes); return "past the export's raster budget" }
    // unpremultiplied sRGB, as the browser shows it, since the PDF embeds DeviceRGB (P3 values would
    // print off-color); a file the decoder refuses, like a truncated PNG, is drawn as the <img> shows it
    const src = await createImageBitmap(new Blob([bytes as unknown as ArrayBuffer]), { premultiplyAlpha: 'none' }).catch(() => img)

    const canvas  = document.createElement('canvas')
    canvas.width  = w
    canvas.height = h
    const c2d = canvas.getContext('2d', { willReadFrequently: true })
    c2d?.drawImage(src, 0, 0)
    if (src instanceof ImageBitmap) src.close()
    if (!c2d) return UNDECODABLE
    const rgba = c2d.getImageData(0, 0, w, h).data

    const n = w * h
    let hasAlpha = false
    let isGray   = true
    for (let i = 0; i < n; i++) {
      const o = i * 4
      if (rgba[o + 3] !== 255) hasAlpha = true
      if (rgba[o] !== rgba[o + 1] || rgba[o + 1] !== rgba[o + 2]) isGray = false
      if (hasAlpha && !isGray) break
    }

    const data = new Uint8Array(isGray ? n : n * 3)
    for (let i = 0; i < n; i++) {
      const o = i * 4
      if (isGray) {
        data[i] = rgba[o]!
      } else {
        data[i * 3]     = rgba[o]!
        data[i * 3 + 1] = rgba[o + 1]!
        data[i * 3 + 2] = rgba[o + 2]!
      }
    }
    let smask: Uint8Array | null = null
    if (hasAlpha) {
      smask = new Uint8Array(n)
      for (let i = 0; i < n; i++) smask[i] = rgba[i * 4 + 3]!
    }

    return { width: w, height: h, colorSpace: isGray ? 'DeviceGray' : 'DeviceRGB', data, smask }
  } catch {
    return UNDECODABLE
  }
}
