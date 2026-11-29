// Encryption: the hashes and ciphers against published vectors and Node's crypto, AES-256 R6 security as a reader
// checks it, the permissions written, and encrypted output
import crypto, { createCipheriv, createHash, randomBytes } from 'node:crypto'
import { hash2B } from '../helpers/pdfread.mjs'

// Whether a reader counting Algorithm 2.B's rounds from 0, as veraPDF does, stops at the round ISO 32000-2 stops at
function countsAgree(pw, salt, extra) {
  let k = createHash('sha256').update(Buffer.concat([pw, salt, extra])).digest()
  for (let round = 1; ; round++) {
    const c = createCipheriv('aes-128-cbc', k.subarray(0, 16), k.subarray(16, 32))
    c.setAutoPadding(false)
    const e = Buffer.concat([c.update(Buffer.concat(Array(64).fill(Buffer.concat([pw, k, extra])))), c.final()])
    k = createHash(['sha256', 'sha384', 'sha512'][e.subarray(0, 16).reduce((a, b) => a + b, 0) % 3]).update(e).digest()
    if (round >= 64 && e.at(-1) <= round - 32) return e.at(-1) < round - 32
  }
}

const unwrap = (key, data) => {
  const d = crypto.createDecipheriv('aes-256-cbc', key, Buffer.alloc(16))
  d.setAutoPadding(false)
  return Buffer.concat([d.update(data), d.final()])
}
// whether a password validates as the file's user (U) or owner (O) password
const opensAsUser = (sec, pw) => hash2B(Buffer.from(pw), Buffer.from(sec.u.subarray(32, 40)), Buffer.alloc(0)).equals(Buffer.from(sec.u.subarray(0, 32)))
const opensAsOwner = (sec, pw) => hash2B(Buffer.from(pw), Buffer.from(sec.o.subarray(32, 40)), Buffer.from(sec.u)).equals(Buffer.from(sec.o.subarray(0, 32)))

export default async function ({ test, eq, ok, hex, bytes, load }) {
  const { sha256, sha384, sha512 } = await load('src/writer/crypto/sha2.ts')
  const { aesCbcEncrypt, aesEcbEncryptBlock } = await load('src/writer/crypto/aes.ts')
  const { computeR6Security } = await load('src/writer/crypto/r6.ts')
  const { applySecurity } = await load('src/draw/finalize.ts')
  const utils = await load('src/writer/utils.ts')
  const { PdfDoc } = await load('tests/helpers/entry.ts')
  const utf8 = s => new TextEncoder().encode(s)

  // FIPS 180-4 example digests: one block, none, and two blocks for each block size
  const one = 'abc', two256 = 'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'
  const two512 = 'abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu'
  const digests = [
    ['sha256', sha256, one, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    ['sha256', sha256, '', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    ['sha256', sha256, two256, '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'],
    ['sha384', sha384, one, 'cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7'],
    ['sha384', sha384, '', '38b060a751ac96384cd9327eb1b1e36a21fdb71114be07434c0cc7bf63f6e1da274edebfe76f65fbd51ad2f14898b95b'],
    ['sha384', sha384, two512, '09330c33f71147e83d192fc782cd1b4753111b173b3b05d22fa08086e3b0f712fcc7c71a557e2db966c3e9fa91746039'],
    ['sha512', sha512, one, 'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f'],
    ['sha512', sha512, '', 'cf83e1357eefb8bdf1542850d66d8007d620e4050b5715dc83f4a921d36ce9ce47d0d13c5d85f2b0ff8318d2877eec2f63b931bd47417a81a538327af927da3e'],
    ['sha512', sha512, two512, '8e959b75dae313da8cf4f72814fc143f8f7779c6eb9f7fa17299aeadb6889018501d289e4900f7e4331b99dec4b5433ac7d329eeb6dd26545e96e55b874be909'],
  ]
  for (const [name, fn, message, digest] of digests) {
    test(`${name} of ${JSON.stringify(message.length > 3 ? `${message.slice(0, 8)}…` : message)} is FIPS 180-4's digest`, () => eq(fn(utf8(message)), bytes(digest)))
  }

  // off-by-ones live at the padding boundaries: 55/56/64 for SHA-256, 111/112/128 for SHA-384 and SHA-512
  const data = Uint8Array.from({ length: 300 }, (_, i) => (i * 131 + 7) & 0xFF)
  for (const [name, fn] of [['sha256', sha256], ['sha384', sha384], ['sha512', sha512]]) {
    test(`${name} matches Node's crypto for every length 0..300`, () => {
      for (let n = 0; n <= 300; n++) eq(fn(data.subarray(0, n)), createHash(name).update(data.subarray(0, n)).digest(), `${name} length ${n}`)
    })
  }

  // FIPS-197 Appendix C and SP 800-38A F.2, at the key sizes R6 uses: 128 in Algorithm 2.B, 256 for the file
  const pt = bytes('00112233445566778899aabbccddeeff')
  test('AES-128 ECB is FIPS-197 C.1', () => eq(aesEcbEncryptBlock(bytes('000102030405060708090a0b0c0d0e0f'), pt), bytes('69c4e0d86a7b0430d8cdb78070b4c55a')))
  test('AES-256 ECB is FIPS-197 C.3', () => eq(
    aesEcbEncryptBlock(bytes('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f'), pt), bytes('8ea2b7ca516745bfeafc49904b496089')))
  const iv = bytes('000102030405060708090a0b0c0d0e0f')
  const plain = bytes('6bc1bee22e409f96e93d7e117393172aae2d8a571e03ac9c9eb76fac45af8e5130c81c46a35ce411e5fbc1191a0a52eff69f2445df4f9b17ad2b417be66c3710')
  test('AES-128 CBC is SP 800-38A F.2.1', () => eq(aesCbcEncrypt(bytes('2b7e151628aed2a6abf7158809cf4f3c'), iv, plain, false),
    bytes('7649abac8119b246cee98e9b12e9197d5086cb9b507219ee95db113a917678b273bed6b8e3c1743b7116e69e222295163ff1caa1681fac09120eca307586e1a7')))
  test('AES-256 CBC is SP 800-38A F.2.5', () => eq(aesCbcEncrypt(bytes('603deb1015ca71be2b73aef0857d77811f352c073b6108d72d9810a30914dff4'), iv, plain, false),
    bytes('f58c4c04d6e5f1ba779eabfb5f7bfbd69cfc4e967edb808d679f777bc6702c7d39f23369a9d9bacfa530e26304231461b2eb05e2c39be9fcda6c19078c6a9d1b')))

  test('AES-CBC matches Node\'s crypto on random keys, IVs and data, with and without PKCS#7 padding', () => {
    for (let i = 0; i < 200; i++) {
      // Uint8Array copies: a Buffer's slice() is a view, not the copy the library relies on
      const rand = n => new Uint8Array(randomBytes(n))
      const pad = i % 4 < 2, key = rand(i % 2 ? 32 : 16), iv = rand(16), plain = rand(pad ? i % 49 : 16 * (1 + i % 9))
      const c = createCipheriv(key.length === 32 ? 'aes-256-cbc' : 'aes-128-cbc', key, iv)
      c.setAutoPadding(pad)
      eq(aesCbcEncrypt(key, iv, plain, pad), Buffer.concat([c.update(plain), c.final()]), `vector ${i}: ${key.length * 8}-bit key, ${plain.length} bytes${pad ? ', padded' : ''}`)
    }
  })

  const userPw = '', ownerPw = 'owner-secret-123', perms = -3904
  const s = computeR6Security(userPw, ownerPw, perms)

  test('U is 48 bytes, O is 48, UE/OE 32, Perms 16', () => {
    eq(s.u.length, 48); eq(s.o.length, 48)
    eq(s.ue.length, 32); eq(s.oe.length, 32)
    eq(s.perms.length, 16); eq(s.fileKey.length, 32)
  })
  test('a reader validating the user password accepts U', () => ok(opensAsUser(s, userPw), 'U validation hash'))
  test('a reader validating the owner password accepts O', () => ok(opensAsOwner(s, ownerPw), 'O validation hash'))
  test('a reader recovers the file key from UE', () => {
    const ik = hash2B(Buffer.from(userPw), Buffer.from(s.u.subarray(40, 48)), Buffer.alloc(0))
    eq(unwrap(ik, Buffer.from(s.ue)), Buffer.from(s.fileKey), 'UE unwrap')
  })
  test('a reader recovers the file key from OE', () => {
    const ik = hash2B(Buffer.from(ownerPw), Buffer.from(s.o.subarray(40, 48)), Buffer.from(s.u))
    eq(unwrap(ik, Buffer.from(s.oe)), Buffer.from(s.fileKey), 'OE unwrap')
  })
  test('Perms decrypts to P + FFFFFFFF + T + adb', () => {
    const d = crypto.createDecipheriv('aes-256-ecb', Buffer.from(s.fileKey), null)
    d.setAutoPadding(false)
    const p = Buffer.concat([d.update(Buffer.from(s.perms)), d.final()])
    eq(p.readInt32LE(0), perms, 'permissions round-trip')
    eq(hex(p.subarray(4, 8)), 'ffffffff')
    eq(String.fromCharCode(...p.subarray(8, 12)), 'Tadb')
  })
  test('two runs use different salts and keys', () => {
    const a = computeR6Security(userPw, ownerPw, perms)
    ok(hex(a.fileKey) !== hex(s.fileKey), 'file key must be random per document')
    ok(hex(a.u) !== hex(s.u), 'salts must be random per document')
  })

  test('a salt the two ways of counting disagree on is drawn again', () => {
    // the user validation salt of a file veraPDF rejected ("could not be processed")
    const bad = Buffer.from('b78435d877831a6c', 'hex')
    ok(!countsAgree(Buffer.alloc(0), bad, Buffer.alloc(0)), 'the salt really is one they disagree on')
    const web = globalThis.crypto, real = web.getRandomValues.bind(web)
    let served = false
    Object.defineProperty(web, 'getRandomValues', { configurable: true, value: arr => {
      if (!served && arr.length === 8) { served = true; arr.set(bad); return arr }
      return real(arr)
    } })
    try {
      const r = computeR6Security('', 'owner', perms)
      ok(served && !Buffer.from(r.u.subarray(32, 40)).equals(bad), 'the disagreeing salt was not kept')
    } finally { delete web.getRandomValues }
  })

  test('custom permissions without an owner password can\'t be lifted with an empty one', () => {
    const d = new PdfDoc(100, 100)
    applySecurity(d, { userPassword: '', permissions: { print: false } })
    ok(!opensAsOwner(d.security, ''), 'the empty password opens the file as its owner')
  })

  test('S-09: an empty owner password is replaced, so it never opens a user-password file as owner', () => {
    const d = new PdfDoc(100, 100)
    applySecurity(d, { userPassword: 'secret', ownerPassword: '' })
    ok(opensAsUser(d.security, 'secret'), 'the user password no longer opens the file')
    ok(!opensAsOwner(d.security, ''), 'the empty password opens the file as its owner')
  })

  test('B-29: passwords go through SASLprep before hashing, and one it prohibits is refused', () => {
    // typed as full-width letters and digits with an ideographic space; a soft hyphen and a no-break
    // space; an accent typed as a combining mark
    for (const [typed, prepared] of [['ｐａｓｓ　１２３', 'pass 123'], ['pa\u00adss\u00a0word', 'pass word'], ['cafe\u0301', 'café']]) {
      const sec = computeR6Security(typed, typed, -3904)
      ok(opensAsUser(sec, prepared) && opensAsOwner(sec, prepared), `${JSON.stringify(typed)} does not open as ${JSON.stringify(prepared)}`)
    }
    const refused = pw => { try { computeR6Security(pw, 'owner', -3904); return false } catch (e) { return /SASLprep/.test(e.message) } }
    for (const pw of ['bell\u0007', 'private\ue000', 'abcא', 'אב123']) ok(refused(pw), `${JSON.stringify(pw)} was not refused`)
    ok(!refused('אב 12 ג'), 'a right-to-left password was refused')
  })

  // the permissions applySecurity writes for an owner-password file, as an unsigned P
  const P = permissions => { const d = new PdfDoc(100, 100); applySecurity(d, { ownerPassword: 'o', permissions }); return d.security.permissions >>> 0 }

  test('S-16: modify: false also takes away assembling, so a locked file keeps its pages', () => {
    eq(P({ print: false, copy: false, modify: false, annotate: false, fillForms: false }).toString(16), 'fffffac0', 'the locked preset')
    eq(P({ print: true, copy: true, modify: false, annotate: false, fillForms: false }).toString(16), 'fffffad4', 'the read-only preset')
    eq([P({}) & 0x400, P({ modify: true }) & 0x400].join(), '1024,1024', 'assembling stays allowed with modify')
  })

  test('S-N14: fillForms: false withholds filling even with annotate: true', () => {
    // bit 6 (0x20) grants filling as well as annotating; bit 9 (0x100) grants filling alone
    const bits = permissions => { const p = P(permissions); return `${p & 0x20 ? 'annotate' : '-'} ${p & 0x100 ? 'fill' : '-'}` }
    const got = [bits({ fillForms: false }), bits({ annotate: true, fillForms: false }), bits({ annotate: true }), bits({ annotate: false, fillForms: true })]
    eq(got.join(' | '), '- - | - - | annotate fill | - fill')
    eq(P({ print: true, copy: true, modify: false, annotate: false, fillForms: true }).toString(16), 'fffffbd4', 'the fillable preset')
  })

  test('H-V06: an encrypted string decrypts with the file key and its own IV to the text string', () => {
    const d = new PdfDoc(100, 100)
    d.set_security('', 'owner', -4)
    const raw = Buffer.from(d.strLit('Grüße ✓').slice(1, -1), 'hex')
    const decipher = crypto.createDecipheriv('aes-256-cbc', d.security.fileKey, raw.subarray(0, 16))
    eq(Buffer.concat([decipher.update(raw.subarray(16)), decipher.final()]).toString('hex'), Buffer.from(utils.textStringBytes('Grüße ✓')).toString('hex'))
  })

  test('encryptedLength matches what encryption produces', () => {
    const d = new PdfDoc(200, 200)
    d.set_security('', 'owner', -3904)
    const key = new Uint8Array(32).fill(7)
    const bad = []
    for (const n of [0, 1, 15, 16, 17, 31, 32, 33, 100, 4096]) {
      const real = 16 + aesCbcEncrypt(key, new Uint8Array(16), new Uint8Array(n), true).length
      const declared = d.encryptedLength(n)
      if (real !== declared) bad.push(`len ${n}: declared ${declared}, real ${real}`)
    }
    ok(bad.length === 0, bad.join(' | '))
  })

  test('an encrypted document declares the Standard handler, V5, R6 and AESV3', () => {
    const d = new PdfDoc(200, 200)
    d.set_security('', 'pw', -3904)
    d.rect(0, 0, 10, 10)
    const out = Buffer.from(d.output()).toString('latin1')
    ok(out.includes('/Filter /Standard'), 'standard security handler')
    ok(/\/V 5\b/.test(out) && /\/R 6\b/.test(out), 'V5/R6')
    ok(out.includes('/AESV3'), 'AESV3 crypt filter')
  })
}
