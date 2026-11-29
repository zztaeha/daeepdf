export type PdfWarningCode =
  | 'font-not-declared'
  | 'font-not-loaded'
  | 'glyph-missing'            // characters no font covers, left out under PDF/A or PDF/UA
  | 'image-skipped'
  | 'stylesheet-removed'       // a <link> stylesheet or an @import, which templates can't use
  | 'unsupported-css'          // CSS drawn another way (3D transforms flat)
  | 'limit-reached'
  | 'alt-missing'
  | 'bookmark-target-missing'

export interface PdfWarning { code: PdfWarningCode; message: string }

export type PdfErrorCode =
  | 'invalid-option'
  | 'invalid-page-size'
  | 'margins-too-large'
  | 'bands-too-tall'
  | 'too-many-pages'
  | 'missing-title'
  | 'pdfa-encryption'
  | 'invalid-password'
  | 'container-detached'
  | 'strict'              // strict, and the export had warnings
  | 'aborted'
  | 'engine-not-loaded'
  | 'internal'            // a fault in daeepdf itself, the original as its cause

export class PdfError extends Error {
  override readonly name = 'PdfError'
  constructor(readonly code: PdfErrorCode, message: string, readonly warnings: PdfWarning[] = [], options?: { cause?: unknown }) {
    super(message, options)
  }
}

export class ExportReport {
  readonly warnings: PdfWarning[] = []
  pages = 0
  warn(code: PdfWarningCode, message: string, ...detail: unknown[]): void {
    if (this.warnings.some(w => w.message === message)) return
    this.warnings.push({ code, message })
    console.warn(`[daeepdf] ${message}`, ...detail)
  }
}
