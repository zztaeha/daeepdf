// The suite's runner: each node/ and browser/ *.test.mjs default-exports a function given { test, eq, ok, hex, bytes,
// load }; an argument runs only the files whose paths hold it (`browser/`, `paint`)
import { readdirSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { load } from './helpers/load.mjs'

const HERE = path.dirname(new URL(import.meta.url).pathname)
let pass = 0, fail = 0, last = '(none yet)'
const failures = []
// a run cut off by an alarm (a per-file cutoff) says how far it got, else a hang leaves no trace
process.on('SIGALRM', () => {
  console.log(`\ncut off: ${pass} passed, ${fail} failed, the last test registered: ${last}`)
  for (const f of failures) console.log(`  ✗ ${f}`)
  process.exit(1)
})

const hex = b => Buffer.from(b).toString('hex')
const bytes = h => new Uint8Array(Buffer.from(h, 'hex'))

function makeCtx(file, pending) {
  const failed = (name, e) => { fail++; failures.push(`${file} › ${name}\n    ${e?.message ?? e}`) }
  return {
    hex, bytes, load,
    test(name, fn) {
      last = `${file} › ${name}`
      try {
        const r = fn()
        if (r instanceof Promise) pending.push(r.then(() => { pass++ }, e => failed(name, e)))
        else pass++
      } catch (e) { failed(name, e) }
    },
    // bytes compare as hex; any other object as JSON, since hex would read a string as 0 and wrap a number at 256
    eq(actual, expected, msg = '') {
      const bytes = actual instanceof Uint8Array || expected instanceof Uint8Array
      const show = v => bytes ? hex(v) : typeof v === 'object' ? JSON.stringify(ArrayBuffer.isView(v) ? Array.from(v) : v) : String(v)
      const a = show(actual), b = show(expected)
      if (a !== b) throw new Error(`${msg}\n    expected ${b}\n    actual   ${a}`)
    },
    ok(cond, msg = 'expected truthy') { if (!cond) throw new Error(msg) },
  }
}

const only = process.argv[2] ?? ''
const files = ['node', 'browser'].flatMap(dir => readdirSync(path.join(HERE, dir)).filter(name => name.endsWith('.test.mjs')).sort().map(name => `${dir}/${name}`))
for (const f of files) {
  if (only && !f.includes(only)) continue
  const pending = [], ctx = makeCtx(f.replace('.test.mjs', ''), pending)
  // a file that throws (a missing font, a page that never starts) fails as one test, and the run goes on
  try {
    await (await import(pathToFileURL(path.join(HERE, f)).href)).default(ctx)
  } catch (e) {
    ctx.test('(file)', () => { throw e })
  }
  await Promise.all(pending)
}

console.log(`\n${pass} passed, ${fail} failed`)
for (const f of failures) console.log(`  ✗ ${f}`)
process.exit(fail ? 1 : 0)
