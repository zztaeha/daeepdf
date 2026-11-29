// Pages in headless Chrome for suites needing a real layout engine: src bundled and served over http with its fixtures,
// one Chrome a run, each page in a browser context and window of its own (a UI language gets a Chrome of its own)
import { build } from 'esbuild'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { findChrome } from './chrome.mjs'
import { FONT, ROOT } from './fixtures.mjs'
import { chromeEnv, removeDir, stop, tempDir, track } from './tmp.mjs'


let bundle = null
async function bundleSrc() {
  bundle ??= build({
    stdin: {
      contents: [
        `export { fromHTML, fromDOM, previewHTML, renderHTMLtoPDF } from './src/capture/index.js'`,
        `export { rasterizeSVGs } from './src/draw/index.js'`,
        `export { ExportReport, PdfError } from './src/shared/index.js'`,
        `export { default as initEngine, list_registered_fonts } from './src/daegun/index.js'`,
        `export { default as pdf } from './index.js'`,
        `export { RasterBudget } from './src/capture/raster/canvaspaint.js'`,
      ].join('\n'),
      resolveDir: ROOT, loader: 'ts',
    },
    // ESM, so import.meta.url resolves the engine's default wasm location as in dist
    bundle: true, write: false, format: 'esm', target: 'es2022', logLevel: 'error',
  }).then(r => r.outputFiles[0].text)
  return bundle
}

// Why a suite skips, or null when it can run.
export function browserUnavailable() {
  if (!findChrome()) return 'no Chrome found (set CHROME_BIN)'
  if (typeof WebSocket === 'undefined') return 'needs a Node with global WebSocket (22+)'
  return null
}

export const hasTestFont = () => existsSync(FONT)

function serve(files) {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm', '.ttf': 'font/ttf', '.png': 'image/png', '.svg': 'image/svg+xml', '.css': 'text/css' }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x')
    const entry = files[url.pathname.slice(1)]
    if (entry === undefined) { res.writeHead(404); res.end(); return }
    const { body, type, delayMs } = typeof entry === 'object' && !(entry instanceof Uint8Array) && !Buffer.isBuffer(entry) ? entry : { body: entry }
    if (delayMs) await new Promise(r => setTimeout(r, delayMs))
    res.writeHead(200, { 'content-type': type ?? types[path.extname(url.pathname)] ?? 'application/octet-stream', 'cache-control': 'no-store' })
    res.end(body)
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)))
}

// A Chrome over DevTools' browser endpoint, its calls routed by id. Under a full run's load its start can stall, so it
// gives up after 30 s. Pages share it, so a background window must not be throttled
async function launch(lang) {
  const dir = tempDir('chrome')
  const ui = !lang ? [] : process.platform === 'darwin' ? ['-AppleLanguages', `(${lang})`] : [`--lang=${lang}`]
  const proc = track(spawn(findChrome(), [
    '--headless', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${path.join(dir, 'profile')}`,
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    ...ui,
  ], { stdio: ['ignore', 'ignore', 'pipe'], env: chromeEnv(dir) }))
  let timer
  try {
    const ws = await Promise.race([
      new Promise((resolve, reject) => {
        let log = ''
        proc.stderr.on('data', d => {
          log += d
          const m = log.match(/ws:\/\/\S+\/devtools\/browser\/\S+/)
          if (!m) return
          const ws = new WebSocket(m[0])
          ws.onopen = () => resolve(ws); ws.onerror = reject
        })
        proc.on('exit', () => reject(new Error(`Chrome exited before DevTools came up\n${log.slice(-500)}`)))
      }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Chrome's DevTools didn't come up within 30s")), 30000) }),
    ])
    const waiting = new Map()
    let id = 0
    ws.onmessage = e => {
      const m = JSON.parse(e.data), w = waiting.get(m.id)
      if (!w) return
      waiting.delete(m.id)
      // a page's call answers its result, undefined when it failed, as tests read; the browser's own calls must work
      if (m.error && !w.session) w.reject(new Error(`${w.method}: ${m.error.message}`))
      else w.resolve(m.result)
    }
    // a page whose main thread never yields never answers, so a call can give up at a deadline
    const send = (method, params = {}, session, deadline = Infinity) => new Promise((resolve, reject) => {
      const n = ++id
      waiting.set(n, { resolve, reject, method, session })
      if (deadline !== Infinity) setTimeout(() => { if (waiting.delete(n)) reject(new Error(`no answer to ${method} by its deadline`)) }, deadline - Date.now()).unref()
      ws.send(JSON.stringify({ id: n, method, params, ...session && { sessionId: session } }))
    })
    return { proc, dir, send }
  } catch (e) {
    await stop(proc)
    removeDir(dir)
    throw e
  } finally {
    clearTimeout(timer)
  }
}

let shared = null
function sharedChrome() {
  shared ??= launch().then(chrome => {
    chrome.proc.once('exit', () => { shared = null; removeDir(chrome.dir) })
    return chrome
  }, e => { shared = null; throw e })
  return shared
}

// `use` gets a send for a page at `url`, `width` × `height`, in a browser context of its own, gone after
async function onPage(url, width, height, lang, use) {
  const chrome = lang ? await launch(lang) : await sharedChrome()
  let context
  try {
    context = (await chrome.send('Target.createBrowserContext')).browserContextId
    const { targetId } = await chrome.send('Target.createTarget', { url, browserContextId: context, width, height, newWindow: true })
    const { sessionId } = await chrome.send('Target.attachToTarget', { targetId, flatten: true })
    return await use((method, params, deadline) => chrome.send(method, params, sessionId, deadline))
  } finally {
    if (lang) { await stop(chrome.proc); removeDir(chrome.dir) }
    else if (context) await chrome.send('Target.disposeBrowserContext', { browserContextId: context }).catch(() => undefined)
  }
}

// Runs `script`, an async function body seeing the bundle as `D` (engine ready unless `init`
// is false), on a page of `head`/`body`; `files` add fixtures, the test font is font.ttf.
export async function runPage({ script, head = '', body = '', files = {}, width = 1600, timeoutMs = 60000, init = true, lang }) {
  const page = `<!doctype html><html><head><meta charset="utf-8">
<script>window.onerror = (m, s, l, c, e) => { window.__result ??= { error: String(e && e.stack || m) } }</script>${head}</head><body>${body}
<script type="module">
import * as D from './daeepdf.js'
const toB64 = bytes => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s) }
;(async () => {
  // a fresh headless window can resize a few ms into this, and scripts read the viewport (fixed backgrounds): they
  // run once 100 ms pass with no resize
  await new Promise(resolve => { let t = setTimeout(resolve, 100); addEventListener('resize', () => { clearTimeout(t); t = setTimeout(resolve, 100) }) })
  ${init ? 'await D.initEngine()' : ''}
  ${script}
})().then(value => { window.__result = { value } }, e => { window.__result = { error: String(e && e.stack || e) } })
</script></body></html>`
  const server = await serve({
    'page.html': page,
    'daeepdf.js': await bundleSrc(),
    'daegun.wasm': readFileSync(path.join(ROOT, 'src/daegun/daegun.wasm')),
    ...(hasTestFont() ? { 'font.ttf': readFileSync(FONT) } : {}),
    ...files,
  })
  try {
    const result = await onPage(`http://127.0.0.1:${server.address().port}/page.html`, width, 1000, lang, async send => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const value = (await send('Runtime.evaluate', { expression: 'window.__result', returnByValue: true }, deadline))?.result?.value
        if (value) return value
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      throw new Error(`page produced no result within ${timeoutMs / 1000}s`)
    })
    if (result.error) throw new Error(result.error)
    return result.value
  } finally {
    server.close()
  }
}

// runPage for a suite: a page that throws becomes one failing test, not a crashed runner
export async function runSuitePage(test, options) {
  try {
    return await runPage(options)
  } catch (e) {
    test('browser page runs', () => { throw e })
    return null
  }
}

// What Chrome itself makes of `html` where a page script can't see it (::marker text, painted pixels): the DevTools
// calls ([method, params] each) run once the page has loaded and painted, fonts too, and their results come back. With
// `files` the page is served over http with them, else it is a data: URL; `lang` is Chrome's UI language
export async function devtools(html, calls, timeoutMs = 60000, files = null, lang = undefined) {
  const server = files && await serve({ 'page.html': html, ...files })
  const url = server ? `http://127.0.0.1:${server.address().port}/page.html` : `data:text/html;base64,${Buffer.from(html).toString('base64')}`
  try {
    return await onPage(url, 800, 600, lang, async send => {
      const deadline = Date.now() + timeoutMs
      // the window opens on about:blank before it reaches the page, which would read as loaded
      const painted = `location.href.startsWith(${JSON.stringify(url.slice(0, 24))}) && document.readyState === 'complete' &&
        document.fonts.ready.then(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))))`
      for (let tries = 0; !(await send('Runtime.evaluate', { expression: painted, awaitPromise: true, returnByValue: true }, deadline))?.result?.value; tries++) {
        if (tries > 300) throw new Error('page did not load within 30s')
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      const out = []
      for (const [method, params] of calls) out.push(await send(method, params, deadline))
      return out
    })
  } finally {
    server?.close()
  }
}
