import { PDFDocument } from 'pdf-lib'

export type BwMode = 'grayscale' | 'threshold'
export type PdfPageSize = 'a4' | 'letter' | 'fit'

export interface ImagesToPdfOptions {
  mode: BwMode
  /** Black/white cutoff for pure black-and-white mode, 0-255. */
  threshold: number
  pageSize: PdfPageSize
  /** Page margin in PDF points. */
  margin: number
  /** JPEG quality for grayscale pages, 0-1. */
  quality?: number
  onProgress?: (done: number, total: number, name: string) => void
}

export interface ImagesToPdfResult {
  bytes: Uint8Array
  pageCount: number
}

const A4: [number, number] = [595.28, 841.89]
const LETTER: [number, number] = [612, 792]
const FIT_LONG_EDGE = 842
const MAX_PIXELS = 40_000_000
const MAX_EDGE = 16_000

function loadImage(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob)
    const image = new Image()
    image.onload = () => {
      URL.revokeObjectURL(url)
      resolve(image)
    }
    image.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('Cannot read one of the images.'))
    }
    image.src = url
  })
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      blob => (blob ? resolve(blob) : reject(new Error('Cannot encode one of the images.'))),
      type,
      quality
    )
  })
}

function releaseCanvas(canvas: HTMLCanvasElement): void {
  canvas.width = 1
  canvas.height = 1
}

function toBlackAndWhite(
  image: HTMLImageElement,
  mode: BwMode,
  threshold: number,
  maxEdge = MAX_EDGE
): HTMLCanvasElement {
  const naturalWidth = image.naturalWidth
  const naturalHeight = image.naturalHeight
  if (!naturalWidth || !naturalHeight) throw new Error('An image has no valid dimensions.')

  let scale = Math.min(1, maxEdge / Math.max(naturalWidth, naturalHeight))
  if (naturalWidth * naturalHeight * scale * scale > MAX_PIXELS) {
    scale = Math.min(scale, Math.sqrt(MAX_PIXELS / (naturalWidth * naturalHeight)))
  }

  const width = Math.max(1, Math.round(naturalWidth * scale))
  const height = Math.max(1, Math.round(naturalHeight * scale))
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Canvas 2D is not available in this browser.')

  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, width, height)
  context.imageSmoothingEnabled = true
  context.imageSmoothingQuality = 'high'
  context.drawImage(image, 0, 0, width, height)

  const pixels = context.getImageData(0, 0, width, height)
  const data = pixels.data
  const cutoff = Math.min(255, Math.max(0, threshold))

  for (let index = 0; index < data.length; index += 4) {
    const luma = 0.299 * data[index]! + 0.587 * data[index + 1]! + 0.114 * data[index + 2]!
    if (mode === 'threshold') {
      const value = luma >= cutoff ? 255 : 0
      data[index] = value
      data[index + 1] = value
      data[index + 2] = value
    } else {
      const value = Math.round(luma)
      data[index] = value
      data[index + 1] = value
      data[index + 2] = value
    }
    data[index + 3] = 255
  }

  context.putImageData(pixels, 0, 0)
  return canvas
}

function pageDimensions(
  imageWidth: number,
  imageHeight: number,
  pageSize: PdfPageSize
): [number, number] {
  if (pageSize === 'fit') {
    const aspect = imageWidth / imageHeight
    return aspect >= 1
      ? [FIT_LONG_EDGE, FIT_LONG_EDGE / aspect]
      : [FIT_LONG_EDGE * aspect, FIT_LONG_EDGE]
  }

  const base = pageSize === 'a4' ? A4 : LETTER
  return imageWidth > imageHeight ? [base[1], base[0]] : [base[0], base[1]]
}

export async function renderBwPreview(
  file: Blob,
  mode: BwMode,
  threshold: number,
  maxEdge = 520
): Promise<HTMLCanvasElement> {
  const image = await loadImage(file)
  try {
    return toBlackAndWhite(image, mode, threshold, maxEdge)
  } finally {
    image.src = ''
  }
}

export async function createImagesPdf(
  files: Blob[],
  options: ImagesToPdfOptions
): Promise<ImagesToPdfResult> {
  if (!files.length) throw new Error('Choose at least one image.')

  const pdf = await PDFDocument.create()
  pdf.setTitle('Black and white images')
  pdf.setCreator('MICROPUE Tools')
  pdf.setProducer('MICROPUE Tools')

  const margin = Math.min(72, Math.max(0, options.margin))
  const quality = Math.min(0.98, Math.max(0.5, options.quality ?? 0.9))

  for (let index = 0; index < files.length; index++) {
    const file = files[index]!
    const name = (file as File).name || `Image ${index + 1}`
    options.onProgress?.(index, files.length, name)

    const image = await loadImage(file)
    const canvas = toBlackAndWhite(image, options.mode, options.threshold)
    image.src = ''

    try {
      const blob =
        options.mode === 'threshold'
          ? await canvasToBlob(canvas, 'image/png')
          : await canvasToBlob(canvas, 'image/jpeg', quality)
      const bytes = new Uint8Array(await blob.arrayBuffer())
      const embedded =
        options.mode === 'threshold' ? await pdf.embedPng(bytes) : await pdf.embedJpg(bytes)

      const [pageWidth, pageHeight] = pageDimensions(canvas.width, canvas.height, options.pageSize)
      const contentWidth = Math.max(1, pageWidth - margin * 2)
      const contentHeight = Math.max(1, pageHeight - margin * 2)
      const scale = Math.min(contentWidth / canvas.width, contentHeight / canvas.height)
      const drawWidth = canvas.width * scale
      const drawHeight = canvas.height * scale
      const page = pdf.addPage([pageWidth, pageHeight])
      page.drawImage(embedded, {
        x: (pageWidth - drawWidth) / 2,
        y: (pageHeight - drawHeight) / 2,
        width: drawWidth,
        height: drawHeight
      })
    } finally {
      releaseCanvas(canvas)
    }

    options.onProgress?.(index + 1, files.length, name)
    if (index % 3 === 2) await new Promise(resolve => setTimeout(resolve, 0))
  }

  const bytes = await pdf.save({ useObjectStreams: true })
  return { bytes, pageCount: files.length }
}
