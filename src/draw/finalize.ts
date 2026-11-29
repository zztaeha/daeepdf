import type { PDFMetadata, PDFSecurity, BookmarkEntry, StructNode } from '../shared/index.js'
import type { PdfDoc } from '../writer/index.js'
import { bytesToHex } from '../writer/utils.js'

export function applyMetadata(doc: PdfDoc, m: PDFMetadata): void {
  // a blank keyword says nothing, and none at all writes no entry
  const keywords = m.keywords?.map(k => k.trim()).filter(Boolean)
  if (m.title)    doc.set_metadata('Title',    m.title)
  if (m.author)   doc.set_metadata('Author',   m.author)
  if (m.subject)  doc.set_metadata('Subject',  m.subject)
  if (keywords?.length) doc.set_metadata('Keywords', keywords.join(', '))
  if (m.creator)  doc.set_metadata('Creator',  m.creator)
  if (m.language) doc.set_metadata('Lang',     m.language)
}

export function applyBookmarks(doc: PdfDoc, bookmarks: BookmarkEntry[]): void {
  // putOutline indexes by level, so a negative, fractional or non-finite one would write "/Parent undefined 0 R"
  const safeLevel = (raw: number | undefined): number =>
    Number.isFinite(raw) ? Math.max(0, Math.floor(raw as number)) : 0
  for (const bm of bookmarks) if (bm.page !== undefined) doc.add_bookmark(bm.title, bm.page, bm.y ?? 0, safeLevel(bm.level), bm.struct)
}

const randomPassword = (): string => bytesToHex(crypto.getRandomValues(new Uint8Array(16)))

export function applySecurity(doc: PdfDoc, sec: PDFSecurity): void {
  const p = sec.permissions
  // every bit set but the two lowest, which are reserved 0
  let perm = 0xFFFFFFFC
  if (p?.print     === false) perm &= ~0x4
  // without bit 11 too, a reader could still insert, delete and rotate pages (assemble)
  if (p?.modify    === false) perm &= ~(0x8 | 0x400)
  if (p?.copy      === false) perm &= ~0x10
  if (p?.annotate  === false) perm &= ~0x20
  // bit 6 grants filling fields too: PDF has no annotate-only permission, so withholding filling wins
  if (p?.fillForms === false) perm &= ~(0x20 | 0x100)
  // an empty owner password opens the file with full rights, and without the user password too
  doc.set_security(sec.userPassword ?? '', sec.ownerPassword || randomPassword(), perm >>> 0)
}

export function applyStructTree(doc: PdfDoc, structRoot: StructNode): void {
  doc.set_struct_tree(structRoot)
}

// PDF/A-4: only the document language comes from the caller (XMP wants it too); the XMP
// packet and the sRGB OutputIntent are the writer's own
export function applyPdfA(doc: PdfDoc, metadata: PDFMetadata | undefined): void {
  doc.set_pdfa(metadata?.language)
}

// PDF/UA-2: identification and DisplayDocTitle; the structure itself is taggedPdf's
export function applyPdfUA(doc: PdfDoc, metadata: PDFMetadata | undefined): void {
  doc.set_pdfua(metadata?.language)
}

export function resolveSecurityConfig(security: PDFSecurity | null | undefined): PDFSecurity | null {
  if (security === undefined) {
    return {
      userPassword:  '',
      ownerPassword: randomPassword(),
      permissions: { print: true, copy: true, modify: false, annotate: false, fillForms: false },
    }
  }
  return security
}
