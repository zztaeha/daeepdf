# daeepdf

HTML to PDF in the browser. No server, no headless Chrome, no screenshots.

The browser lays your template out as it lays out any page, and daeepdf reads where every box, line and glyph landed, then writes that as a real PDF. Text stays selectable and searchable in subsetted fonts, SVG becomes vector paths, JPEGs go in without being encoded again, and form fields stay fillable. Shaping and font subsetting run in daegun, a Rust engine compiled to WebAssembly.

**The documentation is at [zztaeha.dev/daepdf](https://zztaeha.dev/daepdf/).**

## Installation

```sh
npm i daeepdf
```

Nothing to set up: the engine loads itself the first time you make a PDF. Vite, webpack 5 and later, and the frameworks built on Vite ship its file with your build. Under esbuild, copy it yourself, as [Installing](https://zztaeha.dev/daepdf/#installing) shows.

## Quick start

Text prints only in a font your template declares with `@font-face`, so point one at a TTF or OTF file your app serves:

```ts
import pdf from 'daeepdf'

const html = `
  <style>
    @font-face { font-family: 'Inter'; src: url('/fonts/inter-var.ttf'); font-weight: 100 900; }
    .page { font-family: Inter; padding: 40pt; color: #111; }
    .page * { margin: 0; }
  </style>
  <div class="page">
    <h1>Hello, PDF</h1>
    <p>This is my first document.</p>
  </div>
`

await pdf.download(html, 'hello.pdf')
```

Run it in a browser and `hello.pdf` downloads: one A4 page of real text, in Inter cut down to the letters it uses. [`pdf.render()`](https://zztaeha.dev/daepdf/reference/calls/#call-render) hands you the file instead, and [`pdf.preview()`](https://zztaeha.dev/daepdf/reference/calls/#call-preview) shows its pages in your app. Paper size, margins, headers, bookmarks and the rest are [options](https://zztaeha.dev/daepdf/reference/options/) all three take.

## Why daeepdf

- **Your CSS, as Chrome prints it.** Flexbox, grid, multi-column, floats and tables land where the browser laid them out, and pages break where Chrome's print breaks them. daeepdf's output is measured against Chrome's own print of the same page.
- **Real text.** Selectable, searchable and copyable, in the fonts your template declares, with variable fonts, OpenType features, color emoji, right-to-left and vertical text.
- **Whole documents.** Any paper size and `@page` margins, repeated table headers, headers and footers, bookmarks from your headings, and links within the document.
- **Fillable forms** from `<input>`, `<textarea>` and `<select>`, or printed flat.
- **Standards.** PDF 2.0, tagged for screen readers by default, with PDF/A-4 and PDF/UA-2 checked by veraPDF, and AES-256 encryption with permissions when you ask for it.
- **Careful with templates.** A template is treated as input from a stranger: it's parsed with the browser's own `DOMParser` and stripped of scripts, and every cost it could run up has a limit.

## Good to know

- daeepdf runs only in a browser: on a desktop, on a phone or in an Electron or Tauri window. It doesn't run in Node.js, Bun or Deno, or during server-side rendering. See [Where it runs](https://zztaeha.dev/daepdf/#limitations) and [Frameworks](https://zztaeha.dev/daepdf/#frameworks).
- It ships as ES modules only, with no CommonJS build, and its types are included.
- Fonts are TTF, OTF or TTC. WOFF and WOFF2 aren't read.
- A PDF has no operator for a CSS `filter` or `mask-image`, so an element with either is drawn as an image, its text still selectable over it. See [Filters and masks](https://zztaeha.dev/daepdf/#filters-and-masks).
- Every error is a `PdfError` with a `code` you can switch on. See [Errors and warnings](https://zztaeha.dev/daepdf/#errors-and-warnings).

## Documentation

| | |
|---|---|
| [Overview](https://zztaeha.dev/daepdf/) | What daeepdf is and what it supports |
| [Getting started](https://zztaeha.dev/daepdf/#installing) | [Installing](https://zztaeha.dev/daepdf/#installing), [Your first PDF](https://zztaeha.dev/daepdf/#first-pdf), [Frameworks](https://zztaeha.dev/daepdf/#frameworks) |
| [Making documents](https://zztaeha.dev/daepdf/#templates) | [Templates](https://zztaeha.dev/daepdf/#templates), [Pages](https://zztaeha.dev/daepdf/#pages), [Headers, footers and bookmarks](https://zztaeha.dev/daepdf/#navigation), [Fonts](https://zztaeha.dev/daepdf/#fonts), [Images and SVG](https://zztaeha.dev/daepdf/#images), [CSS](https://zztaeha.dev/daepdf/#css), [Writing systems](https://zztaeha.dev/daepdf/#writing-systems), [Forms](https://zztaeha.dev/daepdf/#forms), [Accessibility and standards](https://zztaeha.dev/daepdf/#accessibility), [Security](https://zztaeha.dev/daepdf/#security), [The live preview](https://zztaeha.dev/daepdf/#preview) |
| [Using it well](https://zztaeha.dev/daepdf/#errors-and-warnings) | [Errors and warnings](https://zztaeha.dev/daepdf/#errors-and-warnings), [Patterns](https://zztaeha.dev/daepdf/#patterns), [Troubleshooting](https://zztaeha.dev/daepdf/#troubleshooting) |
| [Reference](https://zztaeha.dev/daepdf/reference/calls/) | [Calls](https://zztaeha.dev/daepdf/reference/calls/), [options](https://zztaeha.dev/daepdf/reference/options/), [types](https://zztaeha.dev/daepdf/reference/types/), [warnings](https://zztaeha.dev/daepdf/reference/warnings/), [errors](https://zztaeha.dev/daepdf/reference/errors/), [CSS properties](https://zztaeha.dev/daepdf/reference/css/) and [limits](https://zztaeha.dev/daepdf/reference/limits/), most with an example |

Release notes are in the [changelog](https://zztaeha.dev/daepdf/changelog/). To report a vulnerability, see [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).
