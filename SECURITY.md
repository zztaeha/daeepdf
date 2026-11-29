# Security Policy

## Supported Versions

Security fixes land on the latest published version on npm. Older versions do
not receive them.

## Reporting a Vulnerability

Please report security vulnerabilities privately through GitHub's
[private vulnerability reporting](https://github.com/zztaeha/daeepdf/security/advisories/new)
(Security tab → "Report a vulnerability") rather than opening a public issue.

This is a solo-maintained project. I'll acknowledge reports as quickly as I can,
generally within a few days, and aim to have a fix out within a reasonable window
depending on severity. There's no bug bounty, but real, responsibly-disclosed
reports are genuinely appreciated.

## How daeepdf runs

Worth knowing before reading the scope, because it shapes what a vulnerability
here can actually reach:

- **Everything runs in the browser**, in the calling page's own origin. There is
  no server component and no headless browser.
- **The only network requests are the ones your template asks for** – fonts named
  in `@font-face`, images referenced by `<img>`/`background-image` – plus the
  engine's own `.wasm`. No telemetry, no analytics, no other outbound calls.
- **The rendering engine is built from this repository.**
  `src/daegun/daegun.wasm` is compiled from `engine/`, a small Rust wrapper
  around [daegun](https://github.com/zztaeha/daegun) 2.0.0 from crates.io,
  pinned by `engine/Cargo.lock` (with its checksum) and `engine/rust-toolchain.toml`.
  The wrapper also rewrites a CFF2 font's subset as CFF (`engine/src/cff.rs`),
  since PDF embeds CFF, reading its outlines itself so every step counts: a glyph
  past 262,144 steps and a subset past 16,777,216 draw empty. The hints it carries
  are bounded too: a glyph keeps at most Type 2's 96 stems, each hint mask byte
  counts as a step, and a hint value past a number's range is left out.
  `engine/build.sh` rebuilds it with binaryen's `wasm-opt`;
  the build maps local paths out of the binary, so the shipped binary can be
  checked against its source. daegun has no dependencies and forbids unsafe code
  outside its C API, which the wrapper does not use.
- **One dependency, from me.** [kokyu](https://github.com/zztaeha/kokyu)
  compresses the PDF's streams and decompresses PNG data, each PNG capped at the
  size its pixels need and an ICC profile at 4 MB. It has no dependencies of its own.

## Scope

Things that count as a security issue here:

- **Sanitization bypass.** daeepdf parses your HTML with the browser's own
  `DOMParser` and never assigns to `innerHTML`. Before rendering it removes:
  - `<script>`, `<link>`, `<object>`, `<embed>`, `<iframe>`, `<frame>`,
    `<frameset>`, `<noframes>`, `<video>` and `<audio>` elements
  - SVG animation elements (`<animate>`, `<animateMotion>`, `<animateTransform>`,
    `<set>`)
  - `<meta http-equiv>` and referrer `<meta>` tags
  - every `on*` event handler attribute
  - form submission attributes (`action`, `formaction`, `formtarget`, a form's
    `target`) and `referrerpolicy`
  - any `href` or `src` whose scheme is `javascript:`, `vbscript:` or `data:`,
    judged by the browser's own URL parser, so whitespace or control characters
    can't hide one. SVG's `xlink:href` is checked the same way. `data:` stays
    allowed in `src` and in SVG `<image>`/`<feImage>`, which only display it.
    A value the URL parser can't read is removed too.

  A way to get script execution past that, in either the live preview or the
  exported PDF, is a real vulnerability rather than just a bug. The live preview
  matters as much as the export here: it injects into the calling page's live
  DOM.
- **Parser crashes or memory-safety issues in the WASM engine** – font
  (TTF/OTF/TTC) parsing that crashes, hangs, or exhibits undefined behavior on
  malformed or adversarial input. A font file over 64 MB is refused before it
  reaches the engine, arguments the engine has no room for are an error, and an
  engine instance that traps is dropped, never called again, for a fresh one.
- **Parser crashes in the TypeScript renderer** – image (JPEG/PNG) or SVG parsing
  that crashes or hangs on malformed or adversarial input. These run outside
  WASM, so the concern is a thrown exception, an unbounded allocation or a hang,
  not memory corruption. WebP and AVIF are handed to the browser's own decoder
  rather than parsed here.
- **Unbounded work or memory from a template.** Images daeepdf has to decode are
  skipped past 50 megapixels (a mask or border image JPEG by what its header
  says); a JPEG `<img>` or background goes in undecoded at any size. Raster
  fallbacks are scaled down to 16 megapixels each, and a `<canvas>` past that is
  skipped. Raster fallbacks, PNG images, browser-decoded
  images, images drawn under a filter or mask (at their full decoded size) and
  color bitmap glyphs share 64 megapixels per export, however many layout passes
  it takes. A document over 10,000 pages is refused,
  and color glyphs (their paint nested at most 128 deep), glyph outlines, SVGs,
  shadows, repeated table headers and footers, and `clip-path` copies across
  pages (1,000,000 path segments) each have a work budget. A background or mask
  draws at most 32 image layers, an export's background tiles past 100,000 draw
  as blocks, and a fixed element's links and fields are copied to at most
  50,000 annotations per export. An accessible name reads at most 32
  `aria-labelledby` ids and 1,000 characters, and a fillable field embeds its
  font whole only up to 4,096 glyphs, past which it carries its Latin characters.
  An export waits for its host stylesheets, its fonts and its images under one
  deadline, `loadTimeout` (10 seconds unless set), and what is still loading
  then is left out.
  A small template, image, SVG or font that still makes an export take
  unbounded time or memory is in scope.
- **Encryption flaws.** The AES-256 revision-6 standard security handler is a
  hand-rolled implementation (SHA-256/384/512, AES-CBC), not the browser's native
  WebCrypto. The test suite checks the primitives against the published FIPS
  180-4, FIPS-197 and SP 800-38A vectors and against Node's OpenSSL, and the
  handler against an independent reader built on OpenSSL: the user and owner
  passwords, the file key each one recovers, the permissions and encrypted
  strings. A flaw that weakens or bypasses PDF encryption is still in scope.
- **Supply chain** – anything suggesting the published npm package does not match
  this repository's source, or that the shipped `.wasm` does not match what its
  crate builds.

## Out of scope

- Issues that only reproduce with a template author's own unescaped interpolation
  of user input (see
  [Escaping HTML](https://zztaeha.dev/daepdf/#escaping-html) in the docs) –
  that's the caller's responsibility, not daeepdf's.
- **PDF permission flags being ignored by a viewer.** Permissions (print, copy,
  edit) are bound into the encryption, but nothing forces a reader to honor
  them, and any tool holding the owner password can lift them. They express
  intent; they are not a hard security boundary, and the PDF specification does
  not make them one. Leaving `'edit'` out of `allow` also withholds page
  assembly (inserting, deleting and rotating pages), and `'annotate'` allows
  filling forms too, since PDF's annotate permission grants it. An empty
  `ownerPassword` is replaced by a random one, as when none is given.
- **Text under a CSS filter or mask in tagged output.** With `accessible` on,
  the default, or with `pdfA` or `pdfUA`, the text of an element under a
  `filter` or `mask-image` is written as invisible text over its image, so it
  can be selected, searched and extracted, as a screen reader reads it in the
  page: a `blur()` hides nothing from the PDF. Mark such an element
  `aria-hidden="true"` to keep its text out. Text set to `opacity: 0` is in
  every export.
- The owner password appearing in memory or in a debugger. Everything runs
  client-side by design, so anything the page can compute, the user can inspect.
- Missing security headers or hardening on unrelated infrastructure (npm's own
  registry, GitHub itself, and so on) – report those upstream instead.
