// The outside tools the suites check daeepdf against, poppler and veraPDF, and decoders for what they and Chrome return
import { execFileSync, spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { inflateSync } from 'node:zlib'
import { tempDir } from './tmp.mjs'

const dir = tempDir('tools')
let saved = 0
// a PDF goes in a file, not stdin, which stalls under a full run's load
const fileOf = pdf => { const file = path.join(dir, `${++saved}.pdf`); writeFileSync(file, pdf); return file }

export const POPPLER = ['pdftoppm', 'pdftotext', 'pdfinfo'].every(tool => spawnSync(tool, ['-v']).error?.code !== 'ENOENT')

// A poppler tool's output for `args`, where bytes stand for a PDF holding them
export const poppler = (tool, args) =>
  execFileSync(tool, args.map(a => a instanceof Uint8Array ? fileOf(a) : a), { maxBuffer: 1 << 30, timeout: 300000 })

// A page of `pdf` as pdftoppm draws it for `args` (PPM, or PGM with -gray): its size, channels and samples
export function raster(pdf, args) {
  const out = poppler('pdftoppm', [...args, pdf])
  const [head, kind, width, height] = /^P([56])\s+(\d+)\s+(\d+)\s+\d+\s/.exec(out.toString('latin1', 0, 64))
  const channels = kind === '6' ? 3 : 1, px = out.subarray(head.length), w = +width
  return { width: w, height: +height, channels, px, at: (x, y) => [...px.subarray((y * w + x) * channels, (y * w + x + 1) * channels)] }
}

// veraPDF's verdict per file for a flavour ("PASS", or the failed rules), or null without veraPDF; files are base64
export function verapdf(flavour, files) {
  const paths = Object.entries(files).map(([name, b64]) => {
    const file = path.join(dir, `${name}.pdf`)
    writeFileSync(file, Buffer.from(b64, 'base64'))
    return file
  })
  let out
  try {
    out = execFileSync('verapdf', ['--flavour', flavour, '--format', 'text', '-v', ...paths], { encoding: 'utf8', maxBuffer: 1 << 26 })
  } catch (e) {
    if (e.code === 'ENOENT') return null
    out = e.stdout ?? ''
  }
  const verdicts = {}
  let current = null
  for (const line of out.split('\n')) {
    const m = /^(PASS|FAIL) (\S+)/.exec(line)
    if (m) { current = path.basename(m[2], '.pdf'); verdicts[current] = m[1] === 'PASS' ? 'PASS' : []; continue }
    const rule = /^\s+FAIL (.+)$/.exec(line)
    if (rule && Array.isArray(verdicts[current])) verdicts[current].push(rule[1].trim())
  }
  return Object.fromEntries(Object.keys(files).map(k => [k, verdicts[k] === 'PASS' ? 'PASS' : (verdicts[k] ?? ['no verdict']).join('; ')]))
}

export const VERAPDF = spawnSync('verapdf', ['--version']).error?.code !== 'ENOENT'

// RGB rows of an 8-bit RGB or RGBA PNG, as Chrome's screenshots are
export function pngRgb(png) {
  let at = 8, w = 0, h = 0, bpp = 0
  const idat = []
  while (at < png.length) {
    const n = png.readUInt32BE(at), type = png.toString('latin1', at + 4, at + 8), body = png.subarray(at + 8, at + 8 + n)
    if (type === 'IHDR') { w = body.readUInt32BE(0); h = body.readUInt32BE(4); bpp = body[9] === 6 ? 4 : 3 }
    if (type === 'IDAT') idat.push(body)
    at += 12 + n
  }
  const raw = inflateSync(Buffer.concat(idat)), stride = w * bpp, out = Buffer.alloc(w * h * 3)
  let prev = Buffer.alloc(stride)
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)))
    for (let x = 0; x < stride; x++) {
      const l = x >= bpp ? line[x - bpp] : 0, u = prev[x], ul = x >= bpp ? prev[x - bpp] : 0, p = l + u - ul
      const paeth = Math.abs(p - l) <= Math.abs(p - u) && Math.abs(p - l) <= Math.abs(p - ul) ? l : Math.abs(p - u) <= Math.abs(p - ul) ? u : ul
      line[x] += [0, l, u, (l + u) >> 1, paeth][f]
    }
    for (let x = 0; x < w; x++) line.copy(out, (y * w + x) * 3, x * bpp, x * bpp + 3)
    prev = line
  }
  return { w, h, data: out }
}
