import {
  decodePDFRawStream,
  PDFArray,
  PDFBool,
  PDFContext,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFPage,
  PDFPageLeaf,
  PDFRawStream,
  PDFRef,
  PDFStream
} from 'pdf-lib'

/**
 * Finds out how large each image is actually drawn on the page. This lets the
 * compressor downsample to a target DPI instead of guessing from pixel size.
 *
 * The scanner interprets only the graphics-state operators that affect the
 * image matrix (q, Q, cm) plus XObject invocations (Do). Everything else is
 * skipped, so malformed or exotic content streams degrade gracefully.
 */

type Matrix = [number, number, number, number, number, number]

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0]
const SQUARE_POINTS_PER_INCH = 72 * 72

export interface PlacementScanOptions {
  shouldCancel?: () => boolean
  onProgress?: (scannedPages: number, totalPages: number) => void
}

export interface PlacementScanResult {
  /** Largest plotted area in square inches, keyed by image object number. */
  areasIn2: Map<number, number>
  /** Largest page area in square inches; used when placement is unknown. */
  fallbackAreaIn2: number
  pageCount: number
}

const latin1 = new TextDecoder('latin1')

function nameOf(value: PDFName): string {
  let name = value.asString()
  if (name.startsWith('/')) name = name.slice(1)
  return name.replace(/#([0-9A-Fa-f]{2})/g, (_, hex: string) =>
    String.fromCharCode(parseInt(hex, 16))
  )
}

function decodeNameToken(token: string): string {
  return token.replace(/#([0-9A-Fa-f]{2})/g, (_, hex: string) =>
    String.fromCharCode(parseInt(hex, 16))
  )
}

function numberOf(value: PDFObjectLike): number | undefined {
  if (value instanceof PDFNumber) return value.asNumber()
  return undefined
}

type PDFObjectLike = unknown

function skipComment(text: string, index: number): number {
  let i = index + 1
  while (i < text.length) {
    const code = text.charCodeAt(i)
    if (code === 13 || code === 10) break
    i++
  }
  return i
}

function isWhiteCode(code: number): boolean {
  return code === 0 || code === 9 || code === 10 || code === 12 || code === 13 || code === 32
}

function isDelimiterCode(code: number): boolean {
  return (
    code === 40 || // (
    code === 41 || // )
    code === 60 || // <
    code === 62 || // >
    code === 91 || // [
    code === 93 || // ]
    code === 123 || // {
    code === 125 || // }
    code === 47 || // /
    code === 37 // %
  )
}

function isDelimOrWhite(code: number): boolean {
  return isWhiteCode(code) || isDelimiterCode(code)
}

function isNumberStart(code: number): boolean {
  return (code >= 48 && code <= 57) || code === 43 || code === 45 || code === 46
}

function skipLiteralString(text: string, start: number): number {
  let depth = 1
  let i = start + 1
  while (i < text.length) {
    const code = text.charCodeAt(i)
    if (code === 92) {
      i += 2
      continue
    }
    if (code === 40) depth++
    else if (code === 41) {
      depth--
      if (depth === 0) return i + 1
    }
    i++
  }
  return i
}

function skipHexString(text: string, start: number): number {
  let i = start + 1
  while (i < text.length && text.charCodeAt(i) !== 62) i++
  return i < text.length ? i + 1 : i
}

function skipArray(text: string, start: number): number {
  let depth = 1
  let i = start + 1
  while (i < text.length && depth > 0) {
    const code = text.charCodeAt(i)
    if (isWhiteCode(code)) {
      i++
      continue
    }
    if (code === 37) {
      i = skipComment(text, i)
      continue
    }
    if (code === 40) {
      i = skipLiteralString(text, i)
      continue
    }
    if (code === 60) {
      i = text.charCodeAt(i + 1) === 60 ? skipDict(text, i) : skipHexString(text, i)
      continue
    }
    if (code === 91) {
      depth++
      i++
      continue
    }
    if (code === 93) {
      depth--
      i++
      continue
    }
    i++
  }
  return i
}

function skipDict(text: string, start: number): number {
  let depth = 1
  let i = start + 2
  while (i < text.length && depth > 0) {
    const code = text.charCodeAt(i)
    if (isWhiteCode(code)) {
      i++
      continue
    }
    if (code === 37) {
      i = skipComment(text, i)
      continue
    }
    if (code === 40) {
      i = skipLiteralString(text, i)
      continue
    }
    if (code === 60) {
      if (text.charCodeAt(i + 1) === 60) {
        depth++
        i += 2
      } else {
        i = skipHexString(text, i)
      }
      continue
    }
    if (code === 62 && text.charCodeAt(i + 1) === 62) {
      depth--
      i += 2
      continue
    }
    i++
  }
  return i
}

function skipNumber(text: string, start: number): number {
  let i = start
  const code = text.charCodeAt(i)
  if (code === 43 || code === 45) i++
  while (i < text.length && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) i++
  if (text.charCodeAt(i) === 46) {
    i++
    while (i < text.length && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) i++
  }
  return i > start ? i : start + 1
}

function readNumber(text: string, start: number): { value: number; next: number } | null {
  let i = start
  const code = text.charCodeAt(i)
  if (code === 43 || code === 45) i++
  let digits = 0
  while (i < text.length && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) {
    i++
    digits++
  }
  if (text.charCodeAt(i) === 46) {
    i++
    while (i < text.length && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) {
      i++
      digits++
    }
  }
  if (!digits) return null
  const value = Number.parseFloat(text.slice(start, i))
  return Number.isFinite(value) ? { value, next: i } : null
}

/** Skips `BI ... ID <binary> EI` so binary image bytes are never interpreted as operators. */
function skipInlineImage(text: string, start: number): number {
  let i = start
  while (i < text.length) {
    const code = text.charCodeAt(i)
    if (isWhiteCode(code)) {
      i++
      continue
    }
    if (code === 37) {
      i = skipComment(text, i)
      continue
    }
    if (code === 47) {
      i++
      while (i < text.length && !isDelimOrWhite(text.charCodeAt(i))) i++
      continue
    }
    if (code === 40) {
      i = skipLiteralString(text, i)
      continue
    }
    if (code === 60) {
      i = text.charCodeAt(i + 1) === 60 ? skipDict(text, i) : skipHexString(text, i)
      continue
    }
    if (code === 91) {
      i = skipArray(text, i)
      continue
    }
    if (isNumberStart(code)) {
      i = skipNumber(text, i)
      continue
    }

    const opStart = i
    while (i < text.length && !isDelimOrWhite(text.charCodeAt(i))) i++
    const op = text.slice(opStart, i)
    if (op === 'ID') {
      if (i < text.length) i++
      while (i < text.length - 1) {
        if (text.charCodeAt(i) === 69 && text.charCodeAt(i + 1) === 73) {
          const before = i > 0 ? text.charCodeAt(i - 1) : 32
          const after = i + 2 < text.length ? text.charCodeAt(i + 2) : 32
          if (
            (isWhiteCode(before) || isDelimiterCode(before)) &&
            (isWhiteCode(after) || isDelimiterCode(after))
          ) {
            return i + 2
          }
        }
        i++
      }
      return text.length
    }
  }
  return text.length
}

function multiply(m: Matrix, n: Matrix): Matrix {
  return [
    m[0] * n[0] + m[1] * n[2],
    m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2],
    m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4],
    m[4] * n[1] + m[5] * n[3] + n[5]
  ]
}

function readMatrix(value: unknown): Matrix | null {
  if (!(value instanceof PDFArray) || value.size() < 6) return null
  const result: number[] = []
  for (let i = 0; i < 6; i++) {
    const number = numberOf(value.lookup(i))
    if (number === undefined) return null
    result.push(number)
  }
  return result as Matrix
}

function streamBytes(stream: PDFStream): Uint8Array | null {
  try {
    if (stream instanceof PDFRawStream) return decodePDFRawStream(stream).decode()
    return stream.getContents()
  } catch {
    return null
  }
}

function pageContentText(page: PDFPageLeaf): string {
  const contents = page.Contents()
  if (!contents) return ''
  const streams: PDFStream[] = []
  if (contents instanceof PDFArray) {
    for (let i = 0; i < contents.size(); i++) {
      const item = contents.lookup(i)
      if (item instanceof PDFStream) streams.push(item)
    }
  } else if (contents instanceof PDFStream) {
    streams.push(contents)
  }

  const parts: string[] = []
  for (const stream of streams) {
    const bytes = streamBytes(stream)
    if (!bytes) continue
    parts.push(latin1.decode(bytes))
  }
  return parts.join('\n')
}

class PlacementScanner {
  readonly areasIn2 = new Map<number, number>()
  fallbackAreaIn2 = 0
  private readonly formContent = new Map<number, string | null>()
  private readonly context: PDFContext

  constructor(doc: PDFDocument, private readonly shouldCancel?: () => boolean) {
    this.context = doc.context
  }

  record(ref: PDFRef, ctm: Matrix, userUnit: number): void {
    const areaPt2 = Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2])
    if (!Number.isFinite(areaPt2) || areaPt2 <= 0) return
    const areaIn2 = (areaPt2 * userUnit * userUnit) / SQUARE_POINTS_PER_INCH
    const previous = this.areasIn2.get(ref.objectNumber) ?? 0
    if (areaIn2 > previous) this.areasIn2.set(ref.objectNumber, areaIn2)
  }

  scanPage(page: PDFPage): void {
    if (this.shouldCancel?.()) return
    const leaf = page.node
    const resources = leaf.Resources()
    if (!resources) return

    const xobjects = resources.lookup(PDFName.of('XObject'))
    if (!(xobjects instanceof PDFDict) || xobjects.keys().length === 0) return

    const content = pageContentText(leaf)
    if (!content) return

    const userUnitValue = leaf.lookup(PDFName.of('UserUnit'))
    const userUnit = numberOf(userUnitValue) ?? 1
    const width = page.getWidth()
    const height = page.getHeight()
    const pageAreaIn2 = (width * height * userUnit * userUnit) / SQUARE_POINTS_PER_INCH
    if (Number.isFinite(pageAreaIn2) && pageAreaIn2 > this.fallbackAreaIn2) {
      this.fallbackAreaIn2 = pageAreaIn2
    }

    this.scanContent(content, resources, IDENTITY, 0, new Set<number>(), userUnit)
  }

  private scanContent(
    text: string,
    resources: PDFDict | undefined,
    initialCtm: Matrix,
    depth: number,
    formPath: Set<number>,
    userUnit: number
  ): void {
    if (depth > 10) return

    let ctm = initialCtm
    const stack: Matrix[] = []
    let operands: Array<number | string> = []
    let i = 0

    while (i < text.length) {
      const code = text.charCodeAt(i)

      if (isWhiteCode(code)) {
        i++
        continue
      }
      if (code === 37) {
        i = skipComment(text, i)
        continue
      }
      if (code === 47) {
        const start = i + 1
        i = start
        while (i < text.length && !isDelimOrWhite(text.charCodeAt(i))) i++
        operands.push(decodeNameToken(text.slice(start, i)))
        continue
      }
      if (code === 40) {
        i = skipLiteralString(text, i)
        operands = []
        continue
      }
      if (code === 60) {
        i = text.charCodeAt(i + 1) === 60 ? skipDict(text, i) : skipHexString(text, i)
        operands = []
        continue
      }
      if (code === 91) {
        i = skipArray(text, i)
        operands = []
        continue
      }
      if (code === 93 || code === 62 || code === 123 || code === 125) {
        i++
        continue
      }
      if (isNumberStart(code)) {
        const parsed = readNumber(text, i)
        if (parsed && parsed.next > i) {
          operands.push(parsed.value)
          i = parsed.next
          continue
        }
        i++
        continue
      }

      const opStart = i
      while (i < text.length && !isDelimOrWhite(text.charCodeAt(i))) i++
      const op = text.slice(opStart, i)

      if (op === 'BI') {
        i = skipInlineImage(text, i)
        operands = []
        continue
      }

      if (op === 'q') {
        stack.push(ctm)
      } else if (op === 'Q') {
        ctm = stack.pop() ?? ctm
      } else if (op === 'cm') {
        if (operands.length >= 6) {
          const last = operands.slice(-6)
          if (last.every(value => typeof value === 'number')) {
            ctm = multiply(last as Matrix, ctm)
          }
        }
      } else if (op === 'Do') {
        const name = operands[operands.length - 1]
        if (typeof name === 'string') {
          this.invokeXObject(name, resources, ctm, depth, formPath, userUnit)
        }
      }

      operands = []
    }
  }

  private invokeXObject(
    name: string,
    resources: PDFDict | undefined,
    ctm: Matrix,
    depth: number,
    formPath: Set<number>,
    userUnit: number
  ): void {
    if (!resources) return
    const xobjects = resources.lookup(PDFName.of('XObject'))
    if (!(xobjects instanceof PDFDict)) return

    const entry = xobjects.get(PDFName.of(name))
    if (!(entry instanceof PDFRef)) return
    const object = this.context.lookup(entry)
    if (!(object instanceof PDFRawStream)) return

    const subtype = object.dict.lookup(PDFName.of('Subtype'))
    if (!(subtype instanceof PDFName)) return
    const kind = nameOf(subtype)

    if (kind === 'Image') {
      const mask = object.dict.lookup(PDFName.of('ImageMask'))
      if (mask instanceof PDFBool && mask.asBoolean()) return
      this.record(entry, ctm, userUnit)
      return
    }

    if (kind !== 'Form' || depth >= 10) return
    if (formPath.has(entry.objectNumber)) return

    const matrix = readMatrix(object.dict.lookup(PDFName.of('Matrix'))) ?? IDENTITY
    const formResources = object.dict.lookup(PDFName.of('Resources'))
    const nextResources = formResources instanceof PDFDict ? formResources : resources

    let content = this.formContent.get(entry.objectNumber)
    if (content === undefined) {
      const bytes = streamBytes(object)
      content = bytes ? latin1.decode(bytes) : null
      this.formContent.set(entry.objectNumber, content)
    }
    if (!content) return

    const nextPath = new Set(formPath)
    nextPath.add(entry.objectNumber)
    this.scanContent(content, nextResources, multiply(matrix, ctm), depth + 1, nextPath, userUnit)
  }
}

export async function collectImagePlacements(
  doc: PDFDocument,
  options: PlacementScanOptions = {}
): Promise<PlacementScanResult> {
  const pages = doc.getPages()
  const scanner = new PlacementScanner(doc, options.shouldCancel)
  const total = pages.length

  for (let index = 0; index < total; index++) {
    if (options.shouldCancel?.()) {
      const error = new Error('Compression cancelled.')
      error.name = 'AbortError'
      throw error
    }
    try {
      scanner.scanPage(pages[index]!)
    } catch {
      // A malformed page should not block compression; its images simply keep
      // the conservative fallback sizing.
    }
    options.onProgress?.(index + 1, total)
    if (index % 20 === 19) await new Promise(resolve => setTimeout(resolve, 0))
  }

  return {
    areasIn2: scanner.areasIn2,
    fallbackAreaIn2: scanner.fallbackAreaIn2,
    pageCount: total
  }
}
