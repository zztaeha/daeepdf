import { sha256, sha384, sha512 } from './sha2.js'
import { aesCbcEncrypt, aesEcbEncryptBlock } from './aes.js'
import { concatBytes } from '../../shared/bytes.js'
import { PdfError } from '../../shared/report.js'

const _te = new TextEncoder()

// SASLprep (RFC 4013, tables from RFC 3454): spaces C.1.2, mapped to nothing B.1, prohibited C.1.2–C.9
const NON_ASCII_SPACE = /[\u00A0\u1680\u2000-\u200B\u202F\u205F\u3000]/g
const MAPPED_TO_NOTHING = /[\u00AD\u034F\u1806\u180B-\u180D\u200B-\u200D\u2060\uFE00-\uFE0F\uFEFF]/g
const PROHIBITED = /[\x00-\x1F\x7F-\xA0\u0340\u0341\u06DD\u070F\u1680\u180E\u2000-\u200F\u2028-\u202F\u205F-\u2063\u206A-\u206F\u2FF0-\u2FFB\u3000\uD800-\uF8FF\uFEFF\uFFF9-\uFFFD\u{1D173}-\u{1D17A}\u{E0001}\u{E0020}-\u{E007F}\u{F0000}-\u{10FFFF}]|\p{Noncharacter_Code_Point}/u
// D.1, right-to-left letters
const RAND_AL = /[\u05BE\u05C0\u05C3\u05D0-\u05EA\u05F0-\u05F4\u061B\u061F\u0621-\u063A\u0640-\u064A\u066D-\u066F\u0671-\u06D5\u06DD\u06E5\u06E6\u06FA-\u06FE\u0700-\u070D\u0710\u0712-\u072C\u0780-\u07A5\u07B1\u200F\uFB1D\uFB1F-\uFB28\uFB2A-\uFB36\uFB38-\uFB3C\uFB3E\uFB40\uFB41\uFB43\uFB44\uFB46-\uFBB1\uFBD3-\uFD3D\uFD50-\uFD8F\uFD92-\uFDC7\uFDF0-\uFDFC\uFE70-\uFE74\uFE76-\uFEFC]/
// shortcut: D.2 (left-to-right) as letters and spacing marks, not its 360 ranges; upgrade if a reader disagrees
const L_CAT = /[\p{L}\p{Mc}]/u

// ISO 32000-2 Algorithm 2.A: SASLprep, then UTF-8 cut to 127 bytes, so a full-width, no-break-space
// or decomposed password hashes as the reader prepares it
function preparePassword(pw: string): Uint8Array {
  const s = pw.replace(MAPPED_TO_NOTHING, '').replace(NON_ASCII_SPACE, ' ').normalize('NFKC')
  if (PROHIBITED.test(s)) throw new PdfError('invalid-password', '[daeepdf] The password has a control, private-use or other character SASLprep (RFC 4013) prohibits.')
  const cps = [...s]
  if (cps.some(c => RAND_AL.test(c)) &&
      (!RAND_AL.test(cps[0]!) || !RAND_AL.test(cps.at(-1)!) || cps.some(c => L_CAT.test(c) && !RAND_AL.test(c)))) {
    throw new PdfError('invalid-password', '[daeepdf] A password with right-to-left letters must start and end with one and have no left-to-right letters (SASLprep, RFC 4013).')
  }
  const b = _te.encode(s)
  return b.length > 127 ? b.slice(0, 127) : b
}

function randomBytes(n: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(n))
}

// ISO 32000-2 Algorithm 2.B, counting rounds from 1 as pdf.js and poppler do; veraPDF counts from 0, which can stop
// later, and `portable` says both agree. `extra`: the 48-byte U string for owner hashes, empty for the user's
function hardenedHash(password: Uint8Array, salt: Uint8Array, extra: Uint8Array): { hash: Uint8Array; portable: boolean } {
  let k: Uint8Array = sha256(concatBytes([password, salt, extra]))

  let round = 0
  let hash: Uint8Array | null = null
  for (;;) {
    const k1Unit = concatBytes([password, k, extra])
    const k1 = new Uint8Array(k1Unit.length * 64)
    for (let i = 0; i < 64; i++) k1.set(k1Unit, i * k1Unit.length)

    const aesKey = k.slice(0, 16)
    const iv     = k.slice(16, 32)
    const e = aesCbcEncrypt(aesKey, iv, k1, false)

    let sum = 0
    for (let i = 0; i < 16; i++) sum += e[i]!
    const mod3 = sum % 3
    k = mod3 === 0 ? sha256(e) : mod3 === 1 ? sha384(e) : sha512(e)

    round++
    const last = e[e.length - 1]!
    if (!hash && round >= 64 && last <= round - 32) hash = k.slice(0, 32)
    if (round >= 64 && last <= round - 33) {
      const alt = k.slice(0, 32)
      return { hash: hash!, portable: hash!.every((b, i) => b === alt[i]) }
    }
  }
}

// A fresh salt and its hash, drawn again in the ~1% of cases where readers that count rounds
// differently would compute different hashes and reject the file
function portableHash(password: Uint8Array, extra: Uint8Array): { salt: Uint8Array; hash: Uint8Array } {
  for (;;) {
    const salt = randomBytes(8)
    const { hash, portable } = hardenedHash(password, salt, extra)
    if (portable) return { salt, hash }
  }
}

export interface R6Security {
  fileKey:     Uint8Array // 32 bytes, the AES-256 key every object is encrypted with
  o:           Uint8Array // 48 bytes
  u:           Uint8Array // 48 bytes
  oe:          Uint8Array // 32 bytes
  ue:          Uint8Array // 32 bytes
  perms:       Uint8Array // 16 bytes
  permissions: number
}

// Revision 6 (ISO 32000-2): one random file key encrypts every object, wrapped in UE and OE by each password's hash,
// and /Perms seals the permissions under it
export function computeR6Security(userPw: string, ownerPw: string, permissions: number): R6Security {
  const userPassword  = preparePassword(userPw)
  const ownerPassword = preparePassword(ownerPw)
  const fileKey = randomBytes(32)

  const uValidation = portableHash(userPassword, new Uint8Array(0))
  const uKey        = portableHash(userPassword, new Uint8Array(0))
  const u = concatBytes([uValidation.hash, uValidation.salt, uKey.salt])
  const ue = aesCbcEncrypt(uKey.hash, new Uint8Array(16), fileKey, false)

  const oValidation = portableHash(ownerPassword, u)
  const oKey        = portableHash(ownerPassword, u)
  const o = concatBytes([oValidation.hash, oValidation.salt, oKey.salt])
  const oe = aesCbcEncrypt(oKey.hash, new Uint8Array(16), fileKey, false)

  // P as 8 little-endian bytes, the upper four set; 'T', as metadata is encrypted too; "adb"; 4 random bytes. Encrypted
  // with the file key, AES-256 ECB without padding
  const permsBlock = new Uint8Array(16)
  new DataView(permsBlock.buffer).setUint32(0, permissions >>> 0, true)
  permsBlock[4] = 0xFF; permsBlock[5] = 0xFF; permsBlock[6] = 0xFF; permsBlock[7] = 0xFF
  permsBlock[8] = 0x54 // 'T'
  permsBlock[9] = 0x61; permsBlock[10] = 0x64; permsBlock[11] = 0x62 // "adb"
  permsBlock.set(randomBytes(4), 12)
  const perms = aesEcbEncryptBlock(fileKey, permsBlock)

  return { fileKey, o, u, oe, ue, perms, permissions }
}
