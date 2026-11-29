import initEngine, { register_font_raw, register_font_ttc, unregister_fonts } from './index.js'
import { readU32BE } from '../shared/bytes.js'
import { LOAD_WAIT_MS } from '../capture/frame.js'

// released: the export it was loaded for has let its fonts go, so a fetch that ends after registers nothing
export type ManifestEntry = { path: string; name: string; ttcIndex?: number; released?: boolean }

const _fetchCache  = new Map<string, Promise<Uint8Array>>()

// Past this a font is refused as it arrives: fetch decodes a compressed body, so its size shows only in the reading
const MAX_FONT_BYTES = 64 << 20

// a fetch that fails or times out is forgotten, so the next export asks again
function _fetchFont(path: string, wait: number): Promise<Uint8Array> {
  if (!_fetchCache.has(path)) {
    const p = fetch(path, { signal: AbortSignal.timeout(wait) }).then(async r => {
      if (!r.ok) throw new Error(`Failed to fetch font ${path}: ${r.status}`)
      const reader = r.body?.getReader(), parts: Uint8Array[] = []
      let size = 0
      while (reader) {
        const { done, value } = await reader.read()
        if (done) break
        if ((size += value.length) > MAX_FONT_BYTES) {
          void reader.cancel()
          throw new Error(`Font ${path} is over ${MAX_FONT_BYTES >> 20} MB, more than daeepdf embeds.`)
        }
        parts.push(value)
      }
      const bytes = new Uint8Array(size)
      let at = 0
      for (const part of parts) { bytes.set(part, at); at += part.length }
      return bytes
    })
    p.catch(() => _fetchCache.delete(path))
    _fetchCache.set(path, p)
  }
  return _fetchCache.get(path)!
}

export async function loadAndRegisterFont(entry: ManifestEntry, wait = LOAD_WAIT_MS): Promise<void> {
  await initEngine()
  const bytes = await _fetchFont(entry.path, wait)
  if (entry.released) return

  const sig = bytes.length >= 4 ? readU32BE(bytes, 0) : 0
  if (sig === 0x74746366) { // 'ttcf' collection
    register_font_ttc(entry.name, bytes, entry.ttcIndex ?? 0)
    return
  }
  if (sig === 0x00010000 || sig === 0x4F54544F || sig === 0x74727565) {
    register_font_raw(entry.name, bytes)
    return
  }

  // Named, since a compressed font is the usual cause and the fix is plain: point src at the uncompressed file
  const label = sig === 0x774F4632 ? 'WOFF2' : sig === 0x774F4646 ? 'WOFF' : 'an unrecognized format'
  throw new Error(
    `Font ${entry.path} is ${label}. daeepdf embeds TTF, OTF and TTC only \u2013 point src at the uncompressed font.`,
  )
}

// Forgets their files too, so the next export fetches them afresh
export function releaseFonts(entries: ManifestEntry[]): void {
  for (const e of entries) e.released = true
  unregister_fonts(entries.map(e => e.name))
  for (const e of entries) _fetchCache.delete(e.path)
}
