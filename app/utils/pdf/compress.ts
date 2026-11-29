import {
  PDFArray,
  PDFBool,
  PDFContext,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef
} from 'pdf-lib'
import { collectImagePlacements, type PlacementScanResult } from './contentScan'
import {
  decodePdfImage,
  encodeFlateSamples,
  encodeJpeg,
  getFilterNames,
  pixelsPerInch,
  releaseCanvas,
  scaleCanvas,
  type DecodedPdfImage
} from './imageCodec'

export type PdfImageAction = 'optimized' | 'kept' | 'skipped'

export interface PdfImageReport {
  originalWidth: number
  originalHeight: number
  width: number
  height: number
  originalBytes: number
  outputBytes: number
  effectiveDpi: number | null
  filter: string
  action: PdfImageAction
  reason?: string
}

export type PdfCompressStage = 'analyze' | 'images' | 'write' | 'verify'

export interface PdfCompressProgress {
  stage: PdfCompressStage
  done: number
  total: number
}

export interface PdfCompressOptions {
  /** Target resolution for images, in DPI. */
  dpi?: number
  /** JPEG quality (0.2 - 0.95). */
  quality?: number
  /** Hard cap for the long edge, in pixels. 0 disables the cap. */
  maxEdge?: number
  /** Re-encode Flate/PNG-style images (without alpha) as JPEG. */
  convertFlateToJpeg?: boolean
  shouldCancel?: () => boolean
  onProgress?: (progress: PdfCompressProgress) => void
}

export interface PdfCompressResult {
  bytes: Uint8Array
  originalBytes: number
  outputBytes: number
  pageCount: number
  images: PdfImageReport[]
  optimized: number
  kept: number
  skipped: number
  /** True when re-saving would have been larger, so the input was returned untouched. */
  fellBackToOriginal: boolean
}

const MAX_INPUT_BYTES = 300 * 1024 * 1024
const MIN_IMAGE_BYTES = 4096
const MAX_PIXELS = 40_000_000

function nameOf(value: PDFName): string {
  const name = value.asString()
  return name.startsWith('/') ? name.slice(1) : name
}

function numberOf(value: unknown): number | undefined {
  return value instanceof PDFNumber ? value.asNumber() : undefined
}

function abortError(): Error {
  const error = new Error('Compression cancelled.')
  error.name = 'AbortError'
  return error
}

function isImageStream(stream: PDFRawStream): boolean {
  const subtype = stream.dict.lookup(PDFName.of('Subtype'))
  return subtype instanceof PDFName && nameOf(subtype) === 'Image'
}

function collectChildRefs(dict: PDFDict, key: string, target: Set<number>): void {
  const value = dict.get(PDFName.of(key))
  if (value instanceof PDFRef) {
    target.add(value.objectNumber)
    return
  }
  if (value instanceof PDFArray) {
    for (let i = 0; i < value.size(); i++) {
      const item = value.get(i)
      if (item instanceof PDFRef) target.add(item.objectNumber)
    }
  }
}

interface ImageEntry {
  ref: PDFRef
  stream: PDFRawStream
}

interface WriteImageOptions {
  jpeg: boolean
  colors: 1 | 3
  width: number
  height: number
}

function writeImageStream(
  context: PDFContext,
  entry: ImageEntry,
  bytes: Uint8Array,
  options: WriteImageOptions
): void {
  const dict = entry.stream.dict
  dict.set(PDFName.of('Width'), PDFNumber.of(options.width))
  dict.set(PDFName.of('Height'), PDFNumber.of(options.height))
  dict.set(PDFName.of('BitsPerComponent'), PDFNumber.of(8))
  dict.set(PDFName.of('ColorSpace'), PDFName.of(options.colors === 1 ? 'DeviceGray' : 'DeviceRGB'))
  dict.delete(PDFName.of('Decode'))
  dict.delete(PDFName.of('DecodeParms'))
  dict.delete(PDFName.of('ColorTransform'))

  if (options.jpeg) {
    dict.set(PDFName.of('Filter'), PDFName.of('DCTDecode'))
  } else {
    dict.set(PDFName.of('Filter'), PDFName.of('FlateDecode'))
    dict.set(
      PDFName.of('DecodeParms'),
      context.obj({
        Predictor: 15,
        Colors: options.colors,
        BitsPerComponent: 8,
        Columns: options.width
      })
    )
  }

  context.assign(entry.ref, PDFRawStream.of(dict, bytes))
}

function getMaskStream(context: PDFContext, dict: PDFDict): PDFRawStream | null {
  const value = dict.get(PDFName.of('SMask'))
  if (!(value instanceof PDFRef)) return null
  const resolved = context.lookup(value)
  if (!(resolved instanceof PDFRawStream) || !isImageStream(resolved)) return null
  return resolved
}

function maskRef(dict: PDFDict): PDFRef | null {
  const value = dict.get(PDFName.of('SMask'))
  return value instanceof PDFRef ? value : null
}

export async function compressPdf(
  input: Uint8Array,
  options: PdfCompressOptions = {}
): Promise<PdfCompressResult> {
  const dpi = Math.min(600, Math.max(48, options.dpi ?? 150))
  const quality = Math.min(0.95, Math.max(0.2, options.quality ?? 0.72))
  const maxEdge = Math.max(0, options.maxEdge ?? 3200)
  const convertFlateToJpeg = options.convertFlateToJpeg ?? true
  const shouldCancel = options.shouldCancel

  if (input.length > MAX_INPUT_BYTES) {
    throw new Error('This PDF is larger than 300 MB, which is too much for browser memory.')
  }
  if (input.length < 8) {
    throw new Error('This does not look like a PDF file.')
  }
  const header = new TextDecoder('latin1').decode(input.subarray(0, Math.min(1024, input.length)))
  if (!header.includes('%PDF-')) {
    throw new Error('This does not look like a PDF file.')
  }

  const checkCancel = () => {
    if (shouldCancel?.()) throw abortError()
  }

  let doc: PDFDocument
  try {
    doc = await PDFDocument.load(input, {
      ignoreEncryption: true,
      updateMetadata: false,
      throwOnInvalidObject: false
    })
  } catch {
    throw new Error('Cannot read this PDF. It may be damaged or use an unsupported format.')
  }

  if (doc.isEncrypted) {
    throw new Error('This PDF is encrypted. Remove the password protection first, then compress it.')
  }

  const pageCount = doc.getPageCount()
  const context = doc.context

  const entries = context.enumerateIndirectObjects()
  const allImages: ImageEntry[] = []
  const childRefs = new Set<number>()

  for (const [ref, object] of entries) {
    if (!(object instanceof PDFRawStream) || !isImageStream(object)) continue
    allImages.push({ ref, stream: object })
    collectChildRefs(object.dict, 'SMask', childRefs)
    collectChildRefs(object.dict, 'Mask', childRefs)
  }

  let placements: PlacementScanResult = {
    areasIn2: new Map(),
    fallbackAreaIn2: 0,
    pageCount
  }
  if (allImages.length) {
    options.onProgress?.({ stage: 'analyze', done: 0, total: pageCount })
    placements = await collectImagePlacements(doc, {
      shouldCancel,
      onProgress: (done, total) => options.onProgress?.({ stage: 'analyze', done, total })
    })
  }
  checkCancel()

  const images = allImages.filter(entry => !childRefs.has(entry.ref.objectNumber))
  const total = images.length
  const reports: PdfImageReport[] = []

  for (let index = 0; index < images.length; index++) {
    checkCancel()
    options.onProgress?.({ stage: 'images', done: index, total })

    const entry = images[index]!
    const dict = entry.stream.dict
    const width = numberOf(dict.lookup(PDFName.of('Width')))
    const height = numberOf(dict.lookup(PDFName.of('Height')))
    const originalBytes = entry.stream.contents.length
    const smaskRef = maskRef(dict)
    const mask = getMaskStream(context, dict)
    const maskBytes = mask?.contents.length ?? 0
    const filterLabel = getFilterNames(dict).join(' + ') || 'Raw'
    const areaIn2 = placements.areasIn2.get(entry.ref.objectNumber)
    const effectiveDpi = width && height ? pixelsPerInch(width, height, areaIn2 ?? 0) : null

    const skip = (reason: string) => {
      reports.push({
        originalWidth: width ?? 0,
        originalHeight: height ?? 0,
        width: width ?? 0,
        height: height ?? 0,
        originalBytes: originalBytes + maskBytes,
        outputBytes: originalBytes + maskBytes,
        effectiveDpi: effectiveDpi ? Math.round(effectiveDpi) : null,
        filter: filterLabel,
        action: 'skipped',
        reason
      })
    }

    if (!width || !height || width <= 0 || height <= 0) {
      skip('Image has no valid dimensions.')
      continue
    }

    const maskFlag = dict.lookup(PDFName.of('ImageMask'))
    if (maskFlag instanceof PDFBool && maskFlag.asBoolean()) {
      skip('Stencil masks are left untouched.')
      continue
    }
    const smaskValue = dict.get(PDFName.of('SMask'))
    if (smaskValue && !(smaskValue instanceof PDFRef)) {
      skip('Images with an inline soft mask are left untouched.')
      continue
    }
    if (smaskRef && !mask) {
      skip('The soft mask of this image is missing or unsupported.')
      continue
    }
    if (dict.get(PDFName.of('Mask'))) {
      skip('Images with an explicit mask are left untouched.')
      continue
    }
    const decodeArray = dict.lookup(PDFName.of('Decode'))
    if (decodeArray instanceof PDFArray && decodeArray.size() > 0) {
      skip('Images with a custom Decode array are left untouched.')
      continue
    }
    if (mask && mask.dict.lookup(PDFName.of('Matte'))) {
      skip('Images with a matte soft mask are left untouched.')
      continue
    }
    if (mask) {
      const maskFlag = mask.dict.lookup(PDFName.of('ImageMask'))
      const maskDecode = mask.dict.lookup(PDFName.of('Decode'))
      if (
        (maskFlag instanceof PDFBool && maskFlag.asBoolean()) ||
        (maskDecode instanceof PDFArray && maskDecode.size() > 0)
      ) {
        skip('Images with a custom soft mask are left untouched.')
        continue
      }
    }
    if (originalBytes + maskBytes < MIN_IMAGE_BYTES) {
      reports.push({
        originalWidth: width,
        originalHeight: height,
        width,
        height,
        originalBytes: originalBytes + maskBytes,
        outputBytes: originalBytes + maskBytes,
        effectiveDpi: effectiveDpi ? Math.round(effectiveDpi) : null,
        filter: filterLabel,
        action: 'kept',
        reason: 'Small image.'
      })
      continue
    }
    if (width * height > MAX_PIXELS) {
      skip('Image is too large to decode in the browser.')
      continue
    }

    const decodedResult = await decodePdfImage(entry.stream, context)
    if (!decodedResult.ok) {
      skip(decodedResult.reason)
      continue
    }
    const decoded = decodedResult.image
    const canvases: HTMLCanvasElement[] = [decoded.canvas]

    try {
      let maskImage: DecodedPdfImage | null = null
      let maskDecodeFailed = false
      if (mask) {
        const maskResult = await decodePdfImage(mask, context)
        if (maskResult.ok) {
          maskImage = maskResult.image
          canvases.push(maskImage.canvas)
        } else {
          maskDecodeFailed = true
        }
      }

      const pixelWidth = decoded.width
      const pixelHeight = decoded.height
      let scale = 1
      if (areaIn2 && areaIn2 > 0) {
        const targetPixels = areaIn2 * dpi * dpi
        const candidate = Math.sqrt(targetPixels / (pixelWidth * pixelHeight))
        if (Number.isFinite(candidate) && candidate > 0) scale = Math.min(scale, candidate)
      }
      if (maxEdge > 0) {
        const edgeScale = maxEdge / Math.max(pixelWidth, pixelHeight)
        if (Number.isFinite(edgeScale) && edgeScale > 0) scale = Math.min(scale, edgeScale)
      }
      if (maskDecodeFailed) scale = 1
      if (scale > 0.995) scale = 1

      let targetWidth = Math.max(1, Math.round(pixelWidth * scale))
      let targetHeight = Math.max(1, Math.round(pixelHeight * scale))
      if (Math.max(targetWidth, targetHeight) < 8) {
        const factor = 8 / Math.max(targetWidth, targetHeight)
        targetWidth = Math.max(1, Math.round(targetWidth * factor))
        targetHeight = Math.max(1, Math.round(targetHeight * factor))
      }

      const scaled = scaleCanvas(decoded.canvas, targetWidth, targetHeight)
      canvases.push(scaled)

      const hasAlpha = !!mask
      const useJpeg = decoded.sourceKind === 'jpeg' || (!hasAlpha && convertFlateToJpeg)

      let jpegBytes: Uint8Array | null = null
      let flateBytes: Uint8Array | null = null
      let colors: 1 | 3 = 3

      if (useJpeg) {
        jpegBytes = await encodeJpeg(scaled, quality)
        colors = 3
      } else {
        const encoded = encodeFlateSamples(scaled, decoded.outKind)
        flateBytes = encoded.bytes
        colors = encoded.colors
      }

      let maskFlate: Uint8Array | null = null
      if (maskImage) {
        const maskScaled = scaleCanvas(maskImage.canvas, targetWidth, targetHeight)
        canvases.push(maskScaled)
        maskFlate = encodeFlateSamples(maskScaled, 'gray').bytes
      }

      checkCancel()

      const newBaseBytes = jpegBytes?.length ?? flateBytes!.length
      const replaceMask =
        !!maskFlate &&
        (targetWidth !== pixelWidth || targetHeight !== pixelHeight || maskFlate.length < maskBytes)
      const newMaskBytes = replaceMask ? maskFlate!.length : maskBytes
      const originalTotal = originalBytes + maskBytes
      const newTotal = newBaseBytes + newMaskBytes
      const improved = newTotal < originalTotal * 0.99

      if (!improved) {
        reports.push({
          originalWidth: pixelWidth,
          originalHeight: pixelHeight,
          width: pixelWidth,
          height: pixelHeight,
          originalBytes: originalTotal,
          outputBytes: originalTotal,
          effectiveDpi: effectiveDpi ? Math.round(effectiveDpi) : null,
          filter: filterLabel,
          action: 'kept',
          reason: 'Re-encoding would not make this image smaller.'
        })
        continue
      }

      writeImageStream(context, entry, jpegBytes ?? flateBytes!, {
        jpeg: !!jpegBytes,
        colors,
        width: targetWidth,
        height: targetHeight
      })

      if (replaceMask && mask) {
        writeImageStream(
          context,
          { ref: smaskRef!, stream: mask },
          maskFlate!,
          {
            jpeg: false,
            colors: 1,
            width: targetWidth,
            height: targetHeight
          }
        )
      }

      reports.push({
        originalWidth: pixelWidth,
        originalHeight: pixelHeight,
        width: targetWidth,
        height: targetHeight,
        originalBytes: originalTotal,
        outputBytes: newTotal,
        effectiveDpi: effectiveDpi ? Math.round(effectiveDpi) : null,
        filter: filterLabel,
        action: 'optimized'
      })
    } catch (error) {
      skip(error instanceof Error ? error.message : 'Cannot process this image.')
    } finally {
      for (const canvas of canvases) releaseCanvas(canvas)
    }
  }

  checkCancel()
  options.onProgress?.({ stage: 'write', done: 0, total: 1 })

  const saved = await doc.save({
    useObjectStreams: true,
    addDefaultPage: false,
    updateFieldAppearances: false
  })

  options.onProgress?.({ stage: 'verify', done: 0, total: 1 })
  try {
    const verified = await PDFDocument.load(saved, {
      ignoreEncryption: true,
      updateMetadata: false,
      throwOnInvalidObject: false
    })
    if (pageCount > 0 && verified.getPageCount() !== pageCount) {
      throw new Error('Page count changed.')
    }
  } catch {
    throw new Error('The compressed PDF could not be verified. The original file was not replaced.')
  }

  const fellBackToOriginal = saved.length >= input.length
  const bytes = fellBackToOriginal ? input : saved

  if (fellBackToOriginal) {
    for (const report of reports) {
      if (report.action !== 'optimized') continue
      report.action = 'kept'
      report.width = report.originalWidth
      report.height = report.originalHeight
      report.outputBytes = report.originalBytes
      report.reason = 'Discarded: the rebuilt PDF was not smaller than the original.'
    }
  }

  const optimized = reports.filter(report => report.action === 'optimized').length
  const kept = reports.filter(report => report.action === 'kept').length
  const skipped = reports.filter(report => report.action === 'skipped').length

  options.onProgress?.({ stage: 'verify', done: 1, total: 1 })

  return {
    bytes,
    originalBytes: input.length,
    outputBytes: bytes.length,
    pageCount,
    images: reports,
    optimized,
    kept,
    skipped,
    fellBackToOriginal
  }
}
