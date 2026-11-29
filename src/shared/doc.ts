import type { PageConfig } from './page.js'

export interface FontRef {
  name:   string
  style:  string
  weight: number
}

export interface PDFMetadata {
  title?:    string
  author?:   string
  subject?:  string
  keywords?: string[]
  creator?:  string
  language?: string
}

export interface PDFSecurity {
  userPassword?:  string
  // empty or absent: a random one, as an empty owner password would open the file with full rights
  ownerPassword?: string
  permissions?: {
    print?:     boolean
    copy?:      boolean
    // false also withholds page assembly (inserting, deleting and rotating pages)
    modify?:    boolean
    annotate?:  boolean
    // false also withholds annotate, since PDF's annotate permission grants form filling too
    fillForms?: boolean
  }
}

// struct: the element it lands on, when tagged
export interface BookmarkEntry {
  title:   string
  page?:   number | undefined
  y?:      number | undefined
  level?:  number | undefined
  target?: string | undefined
  struct?: StructNode | undefined
}

// rank 1 for h1; y is its top's
export type HeadingEntry = { title: string; rank: number; page: number; y: number }

// struct: the element the anchor sits in, for a structure destination when tagged
export type AnchorEntry = { page: number; y: number; struct?: StructNode | undefined }

// The structure tree the walker builds beside the draw commands; `tag` is a PDF structure type without its slash (H1,
// P, Figure), and a kid an element, a marked-content reference into a page's content or an annotation
export interface StructNode {
  tag:    string
  alt?:   string
  lang?:  string
  // a TH's /Scope attribute: which cells it heads
  scope?: 'Row' | 'Column'
  // an L's /ListNumbering attribute, from its list-style-type
  listNumbering?: string
  kids:   StructKid[]
}
export interface McrRef { mcid: number; page: number }
// an annotation (link or form field) the element owns, by its per-capture key
export interface AnnotRef { annot: number; page: number }
export type StructKid = StructNode | McrRef | AnnotRef

export function isStructNode(k: StructKid): k is StructNode {
  return 'tag' in k
}

export function isMcrRef(k: StructKid): k is McrRef {
  return 'mcid' in k
}

export function pruneStructTree(node: StructNode, keep: (kid: McrRef | AnnotRef) => boolean): void {
  node.kids = node.kids.filter(kid => isStructNode(kid) || keep(kid))
  for (const kid of node.kids) {
    if (isStructNode(kid)) pruneStructTree(kid, keep)
  }
  node.kids = node.kids.filter(kid => !isStructNode(kid) || kid.kids.length > 0)
}

export interface DocDefinition {
  config:     PageConfig
  metadata?:  PDFMetadata | undefined
  security?:  PDFSecurity | null | undefined
  bookmarks?: BookmarkEntry[] | undefined
  // PDF/A-4: XMP metadata and an OutputIntent; the tags come from the structRoot passed to applyToPDF
  pdfA?:      boolean
  // PDF/UA-2: identification, DisplayDocTitle and a required title
  pdfUA?:     boolean
}
