import type { Affine } from '../shared/affine.js'
import type { ExportReport, StructNode } from '../shared/index.js'
import type { ColrResources } from './colr.js'
import type { R6Security } from './crypto/r6.js'

export interface DocFont {
  id:              string
  fontName:        string
  style:           string
  weight:          number
  // the location it draws at, as daegun's font_variations gives it ('' for a static font)
  variations:      string
  glyphIds:        Set<number>
  // a ligature glyph maps back to every character it stands for ("fi" copies as f and i)
  glyphToUnicode:  Map<number, number[]>
  objectNumber:    number
  // a font set in a column gets a second Type0 and CIDFont pair (Identity-V, /W2) over the same subset and descriptor
  usedVertically:        boolean
  verticalObjectNumber:  number
  // a fillable field's /DA names it, so it carries what a viewer types, not only what the document draws
  forFields:       boolean
}

export interface EmbedImage {
  name:         string
  width:        number
  height:       number
  colorSpace:   string
  filter:       string
  data:         Uint8Array
  // deflated
  smask:        Uint8Array | null
  decodeInvert: boolean
  orientation:  number
  objectNumber: number
  icc?:         Uint8Array | null | undefined
}

// a Form XObject: its content stream, and the area of it any page shows (its /BBox, PDF space); a group is an isolated
// transparency group, and one holding marked content has its own key into the ParentTree
export interface DocForm {
  name:         string
  body:         string
  box:          [number, number, number, number] | null
  objectNumber: number
  group:        boolean
  structParents?: number
}

export interface GradDef {
  gradType: number
  angle:    number
  cx:       number
  cy:       number
  // the focal point, SVG's 0-radius inner circle; cx and cy where there is none (CSS)
  fx:       number
  fy:       number
  // ending ellipse radii as fractions of the filled box; absent, the farthest-corner circle
  rx?:      number | undefined
  ry?:      number | undefined
  // [position, r, g, b, a] – all 0-1 normalized
  stops:    [number, number, number, number, number][]
}

export interface ShadPat {
  patName: string
  defIdx:  number
  x: number; y: number; w: number; h: number
  pageH:   number
  objId:   number
  // the CTM where it's used: a pattern lives in the page's default space, which cm doesn't move
  ctm:     Affine
  // tiled: a shading in the tile's own space (the box gives its size), which each tile draws moved into place; gray, a
  // translucent gradient's alpha for its mask
  tiled?:  { gray: boolean } | undefined
}

// A tiled translucent gradient's mask: a luminosity group drawing its alpha's tiles (`body`, over `box`), set by an
// ExtGState before its color's tiles
export interface TileMask {
  gsName: string
  body:   string
  box:    [number, number, number, number]
  objId:  number
}

// PDF shadings have no alpha, so a gradient with a translucent stop also paints a gray shading, the /SMask of an
// ExtGState set before its color shading
export interface GradSoftMask {
  gsName: string
  defIdx: number
  x: number; y: number; w: number; h: number
  pageH:  number
  objId:  number
}

export interface Bookmark {
  title: string
  page:  number
  y:     number
  level: number
  // the element it lands on, for a structure destination
  struct?: StructNode | undefined
}

export interface PageAnnot {
  rect:      [number, number, number, number]
  href?:     string
  destPage?: number
  // from the page top, as bookmarks and named destinations keep it
  destY?:    number
  // the target's structure element, for a structure destination
  destStruct?: StructNode | undefined
  // a field's: fieldApOn and fieldApOff are its appearances' content, made in add_form_field, where the font and the
  // caches are right
  fieldType?:    'Tx' | 'Btn' | 'Ch'
  fieldName?:    string
  fieldDA?:      string | undefined
  fieldValue?:   string | undefined
  fieldChecked?: boolean | undefined
  fieldOptions?: string[] | undefined
  fieldExportValues?: string[] | undefined
  fieldSelected?: number[] | undefined
  fieldFlags?:   number | undefined
  fieldApOn?:    string
  fieldApOff?:   string | undefined
  // its AnnotRef key in the structure tree, when tagged
  structAnnot?:  number | undefined
  // accessible descriptions for tagged output: a link's /Contents, a field's /TU
  contents?:     string | undefined
  tooltip?:      string | undefined
}

export interface ObjStmItem {
  oid:     number
  content: string
}

export interface InternalCtx {
  buf:               Uint8Array[]
  byteLen:           number
  objectNumber:      number
  offsets:           number[]
  fonts:             DocFont[]
  usedFonts:         Set<string>
  images:            EmbedImage[]
  gradDefs:          GradDef[]
  shadPats:          ShadPat[]
  gradSoftMasks:     GradSoftMask[]
  tileMasks:         TileMask[]
  extGStates:        { alpha: number; strokeAlpha: number; blend: string }[]
  forms:             DocForm[]
  formMcids:         Map<string, number>
  colrRes:           ColrResources
  allPageBufs:       string[][]
  pageAnnots:        PageAnnot[][]
  pageObjIds:        number[]
  rootDictObjId:     number
  resourceDictObjId: number
  security:          R6Security | undefined
  fileId:            Uint8Array
  creationDate:      string
  metadata:          [string, string][]
  bookmarks:         Bookmark[]
  namedDests:        [string, number, number, StructNode | undefined][]
  objStmQueue:       ObjStmItem[]
  objStmMembers:     [number, number, number][]
  formatW:           number
  formatH:           number
  structRoot:        StructNode | undefined
  // each StructElem's object number, set before the pages so links can point at elements
  structIds:         Map<StructNode, number>
  // the element tagged content names at a spot, for a destination whose own element isn't in the tree
  landing:           ((page: number, y: number) => StructNode | undefined) | undefined
  pdfA:              boolean
  pdfUA:             boolean
  // the document language for the XMP packet (PDF/A, PDF/UA)
  pdfaLang:          string | undefined
  // each field's object, set by putPages for the catalog's /AcroForm /Fields
  formFieldObjIds:   number[]
  // tagged annotations by AnnotRef key: the object and its /StructParent, set by putPages
  annotStructs:      Map<number, { oid: number; key: number }>
  report:            ExportReport

  write(s: string): void
  writeBytes(b: Uint8Array): void
  out(s: string): void
  newObject(): number
  newObjectDeferred(): number
  newObjectDeferredBegin(oid: number): void
  queueForObjStm(content: string, oid?: number): number
  beginCapture(): void
  endCapture(): string
  strLit(s: string, inObjStm?: boolean): string
  // a stream object's dictionary entries and data, deflated when compress is set
  putStream(dict: string, data: Uint8Array, compress?: boolean): void
}
