import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = fileURLToPath(new URL('../..', import.meta.url))

export const WASM = path.join(ROOT, 'src/daegun/daegun.wasm')

// The suite needs a real variable font to shape and subset against, and the
// repo deliberately ships no font assets – point DAEPDF_TEST_FONT at one.
export const FONT = process.env.DAEPDF_TEST_FONT
  ?? path.resolve(ROOT, '../../web-apps/beom-cv/public/fonts/inter-var.ttf')

export function requireFont() {
  if (existsSync(FONT)) return FONT
  throw new Error(
    `[daeepdf tests] Test font not found at ${FONT}\n` +
    `Set DAEPDF_TEST_FONT to a variable TTF/OTF, e.g.\n` +
    `  DAEPDF_TEST_FONT=/path/to/Inter-Variable.ttf node tests/run.mjs`,
  )
}

// A font past the 4,096 glyphs a fillable field's font carries whole: daegun's Source Han Sans, beside this repo
const CJK_FONT = process.env.DAEPDF_CJK_FONT
  ?? path.resolve(ROOT, '../daegun/engine/assets/test-fonts/source-han-sans/SourceHanSansJP-VF.otf')

export function requireCjkFont() {
  if (existsSync(CJK_FONT)) return CJK_FONT
  throw new Error(`[daeepdf tests] CJK test font not found at ${CJK_FONT}\nSet DAEPDF_CJK_FONT to Source Han Sans JP's OTF.`)
}
