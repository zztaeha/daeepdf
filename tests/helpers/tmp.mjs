// The tests' temp folders, Chrome's profiles among them, named for the run's process and removed with it: a page's when
// it's done, all the run's when it exits (Ctrl-C too, its workers' included), a run killed outright's, with its Chrome,
// by the next run
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { isMainThread } from 'node:worker_threads'

const chromes = new Set()
export const removeDir = dir => rmSync(dir, { recursive: true, force: true, maxRetries: 5 })

export const tempDir = name => mkdtempSync(path.join(tmpdir(), `daeepdf-${process.pid}-${name}-`))

// The environment a Chrome runs in, its own temp files in `dir` too
export const chromeEnv = dir => ({ ...process.env, TMPDIR: dir })

// A Chrome process, killed if the run exits before it does
export function track(proc) {
  chromes.add(proc)
  proc.once('exit', () => chromes.delete(proc))
  return proc
}

// Ends a Chrome and waits for it, so its folder can go
export async function stop(proc) {
  if (proc.exitCode !== null || proc.signalCode !== null) return
  await new Promise(resolve => {
    proc.once('exit', resolve)
    proc.kill()
    setTimeout(() => proc.kill('SIGKILL'), 2000).unref()
  })
}

// The run's own folders by name, so a worker's (which shares its process and may be cut off) and one a Chrome helper
// made again after its page go too
const ofRun = text => +(text.split(path.join(tmpdir(), 'daeepdf-'))[1]?.match(/^(\d+)-/)?.[1] ?? NaN)
const ended = pid => { try { process.kill(pid, 0); return false } catch (e) { return e.code === 'ESRCH' } }
if (isMainThread) {
  process.on('exit', () => {
    for (const proc of chromes) proc.kill('SIGKILL')
    for (const name of readdirSync(tmpdir())) if (ofRun(path.join(tmpdir(), name)) === process.pid) removeDir(path.join(tmpdir(), name))
  })
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) process.once(signal, () => process.exit(code))

  // a run killed outright leaves its Chrome running, found by its folders in its command line, and the folders
  let ps = ''
  try { ps = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', maxBuffer: 64 << 20 }) } catch { /* no ps */ }
  for (const [, proc, command] of ps.matchAll(/^\s*(\d+)\s+(.*)$/gm)) {
    const run = ofRun(command)
    if (run && run !== process.pid && ended(run)) try { process.kill(+proc, 'SIGKILL') } catch { /* gone */ }
  }
  for (const name of readdirSync(tmpdir())) {
    const run = ofRun(path.join(tmpdir(), name))
    if (run && run !== process.pid && ended(run)) removeDir(path.join(tmpdir(), name))
  }
}
