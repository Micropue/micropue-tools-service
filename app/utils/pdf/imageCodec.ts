import { decodePDFRawStream, PDFArray, PDFContext, PDFDict, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, PDFString } from 'pdf-lib'
import { inflateSync, unzlibSync, zlibSync } from 'fflate'

export type PdfColorKind = 'gray' | 'rgb' | 'cmyk' | 'indexed'

export interface PdfColorSpace {
  kind: PdfColorKind
  components: number
  /** For Indexed spaces: how many components each palette entry has. */
  paletteComponents?: number
  /** For Indexed spaces: palette bytes, `paletteSize * paletteComponents` long. */
  palette?: Uint8Array
  paletteSize?: number
  paletteBaseKind?: 'gray' | 'rgb' | 'cmyk'
}

export interface PdfImageSource {
  kind: 'jpeg' | 'samples' | 'unsupported'
  bytes: Uint8Array
  filters: string[]
  reason?: string
}

export interface DecodedPdfImage {
  canvas: HTMLCanvasElement
  width: number
  height: number
  colorKind: PdfColorKind
  /** Best lossless output mode after palette/CMYK conversion. */
  outKind: 'gray' | 'rgb'
  sourceKind: 'jpeg' | 'samples'
  filters: string[]
}

export type PdfImageDecodeResult =
  | { ok: true; image: DecodedPdfImage }
  | { ok: false; reason: string }

const MAX_IMAGE_PIXELS = 40_000_000
const MAX_IMAGE_EDGE = 20_000

function nameOf(value: PDFName): string {
  let name = value.asString()
  if (name.startsWith('/')) name = name.slice(1)
  return name
}

function numberOf(value: unknown): number | undefined {
  return value instanceof PDFNumber ? value.asNumber() : undefined
}

function resolve(context: PDFContext, value: unknown): unknown {
  return value instanceof PDFRef ? context.lookup(value) : value
}

export function getFilterNames(dict: PDFDict): string[] {
  const filter = dict.lookup(PDFName.of('Filter'))
  if (filter instanceof PDFName) return [nameOf(filter)]
  if (filter instanceof PDFArray) {
    const names: string[] = []
    for (let i = 0; i < filter.size(); i++) {
      const item = filter.lookup(i)
      if (item instanceof PDFName) names.push(nameOf(item))
    }
    return names
  }
  return []
}

function paramsAt(dict: PDFDict, index: number): PDFDict | undefined {
  const parms = dict.lookup(PDFName.of('DecodeParms'))
  if (parms instanceof PDFArray) return parms.lookupMaybe(index, PDFDict)
  return parms instanceof PDFDict ? parms : undefined
}

function asciiHexDecode(input: Uint8Array): Uint8Array | null {
  const out = new Uint8Array(Math.ceil(input.length / 2))
  let o = 0
  let high: number | null = null
  for (let i = 0; i < input.length; i++) {
    const code = input[i]!
    if (code === 62) break // >
    if (code <= 32) continue
    let value: number
    if (code >= 48 && code <= 57) value = code - 48
    else if (code >= 65 && code <= 70) value = code - 55
    else if (code >= 97 && code <= 102) value = code - 87
    else return null
    if (high === null) high = value
    else {
      out[o++] = (high << 4) | value
      high = null
    }
  }
  if (high !== null) out[o++] = high << 4
  return out.slice(0, o)
}

function ascii85Decode(input: Uint8Array): Uint8Array | null {
  const out = new Uint8Array(input.length * 2 + 16)
  let o = 0
  let group: number[] = []
  let i = 0

  while (i < input.length && input[i]! <= 32) i++
  if (input[i] === 60 && input[i + 1] === 126) i += 2

  const flush = (count: number) => {
    let value = 0
    for (const digit of group) value = value * 85 + digit
    if (value > 0xffffffff) return false
    const bytes = [
      Math.floor(value / 0x1000000) & 0xff,
      Math.floor(value / 0x10000) & 0xff,
      Math.floor(value / 0x100) & 0xff,
      value & 0xff
    ]
    for (let k = 0; k < count; k++) out[o++] = bytes[k]!
    return true
  }

  for (; i < input.length; i++) {
    const code = input[i]!
    if (code === 126) break // ~>
    if (code <= 32) continue
    if (code === 122 && group.length === 0) {
      if (o + 4 > out.length) return null
      out[o++] = 0
      out[o++] = 0
      out[o++] = 0
      out[o++] = 0
      continue
    }
    if (code < 33 || code > 117) return null
    group.push(code - 33)
    if (group.length === 5) {
      if (o + 4 > out.length) return null
      if (!flush(4)) return null
      group = []
    }
  }

  if (group.length > 1) {
    const count = group.length - 1
    while (group.length < 5) group.push(84)
    if (o + count > out.length) return null
    if (!flush(count)) return null
  } else if (group.length === 1) {
    return null
  }

  return out.slice(0, o)
}

function runLengthDecode(input: Uint8Array): Uint8Array | null {
  let out = new Uint8Array(Math.max(256, input.length * 2))
  let o = 0
  let i = 0
  const ensure = (extra: number) => {
    if (o + extra <= out.length) return
    const next = new Uint8Array(Math.max(out.length * 2, o + extra))
    next.set(out.subarray(0, o))
    out = next
  }

  while (i < input.length) {
    const length = input[i++]!
    if (length === 128) break
    if (length < 128) {
      const count = length + 1
      if (i + count > input.length) return null
      ensure(count)
      out.set(input.subarray(i, i + count), o)
      o += count
      i += count
    } else {
      if (i >= input.length) return null
      const count = 257 - length
      ensure(count)
      out.fill(input[i++]!, o, o + count)
      o += count
    }
  }
  return out.slice(0, o)
}

function paeth(left: number, up: number, upLeft: number): number {
  const prediction = left + up - upLeft
  const pLeft = Math.abs(prediction - left)
  const pUp = Math.abs(prediction - up)
  const pUpLeft = Math.abs(prediction - upLeft)
  if (pLeft <= pUp && pLeft <= pUpLeft) return left
  if (pUp <= pUpLeft) return up
  return upLeft
}

function applyPredictor(
  data: Uint8Array,
  params: PDFDict | undefined,
  geometry: { width: number; height: number; components: number; bpc: number }
): Uint8Array | null {
  if (!params) return data
  const predictor = numberOf(params.lookup(PDFName.of('Predictor'))) ?? 1
  if (predictor === 1) return data

  const colors = numberOf(params.lookup(PDFName.of('Colors'))) ?? Math.max(1, geometry.components)
  const bits = numberOf(params.lookup(PDFName.of('BitsPerComponent'))) ?? geometry.bpc
  const columns = numberOf(params.lookup(PDFName.of('Columns'))) ?? geometry.width
  if (colors <= 0 || bits <= 0 || columns <= 0) return null

  const rowBytes = Math.ceil((colors * bits * columns) / 8)
  const bytesPerPixel = Math.max(1, Math.ceil((colors * bits) / 8))

  if (predictor === 2) {
    // TIFF predictor: only meaningful for 8-bit samples in practice.
    if (bits !== 8) return null
    if (rowBytes * geometry.height > data.length) return null
    const out = new Uint8Array(rowBytes * geometry.height)
    for (let row = 0; row < geometry.height; row++) {
      const start = row * rowBytes
      for (let i = 0; i < rowBytes; i++) {
        const left = i >= bytesPerPixel ? out[start + i - bytesPerPixel]! : 0
        out[start + i] = (data[start + i]! + left) & 0xff
      }
    }
    return out
  }

  if (predictor < 10) return null

  const withTags = (rowBytes + 1) * geometry.height
  const withoutTags = rowBytes * geometry.height
  // Some writers emit a PNG filter tag for every row even with a fixed
  // predictor (10-14); others do not. The encoded length reveals which.
  const tagged = predictor >= 15 || data.length >= withTags
  const fixedFilter = predictor >= 15 ? 0 : predictor - 10
  const expected = tagged ? withTags : withoutTags
  if (expected > data.length) return null

  const out = new Uint8Array(rowBytes * geometry.height)
  let source = 0
  for (let row = 0; row < geometry.height; row++) {
    let filter = fixedFilter
    if (tagged) filter = data[source++]!
    const rowStart = row * rowBytes
    const prevStart = rowStart - rowBytes

    for (let i = 0; i < rowBytes; i++) {
      const raw = data[source + i]!
      const left = i >= bytesPerPixel ? out[rowStart + i - bytesPerPixel]! : 0
      const up = row > 0 ? out[prevStart + i]! : 0
      const upLeft = row > 0 && i >= bytesPerPixel ? out[prevStart + i - bytesPerPixel]! : 0
      let value: number
      switch (filter) {
        case 0:
          value = raw
          break
        case 1:
          value = raw + left
          break
        case 2:
          value = raw + up
          break
        case 3:
          value = raw + ((left + up) >> 1)
          break
        case 4:
          value = raw + paeth(left, up, upLeft)
          break
        default:
          return null
      }
      out[rowStart + i] = value & 0xff
    }
    source += rowBytes
  }
  return out
}

function inflateStream(bytes: Uint8Array): Uint8Array | null {
  try {
    return unzlibSync(bytes)
  } catch {
    try {
      return inflateSync(bytes)
    } catch {
      return null
    }
  }
}

export function decodeImageSource(
  stream: PDFRawStream,
  geometry: { width: number; height: number; components: number; bpc: number }
): PdfImageSource {
  const filters = getFilterNames(stream.dict)
  let bytes = stream.contents

  if (!filters.length) {
    return { kind: 'samples', bytes, filters }
  }

  for (let index = 0; index < filters.length; index++) {
    const filter = filters[index]!

    if (filter === 'DCTDecode' || filter === 'DCT') {
      if (index !== filters.length - 1) {
        return { kind: 'unsupported', bytes, filters, reason: 'Unexpected filter after JPEG data.' }
      }
      return { kind: 'jpeg', bytes, filters }
    }

    if (filter === 'FlateDecode' || filter === 'Fl') {
      const inflated = inflateStream(bytes)
      if (!inflated) {
        return { kind: 'unsupported', bytes, filters, reason: 'Cannot decompress image data.' }
      }
      const predicted = applyPredictor(inflated, paramsAt(stream.dict, index), geometry)
      if (!predicted) {
        return { kind: 'unsupported', bytes, filters, reason: 'Unsupported image predictor.' }
      }
      bytes = predicted
      continue
    }

    if (filter === 'ASCII85Decode' || filter === 'A85') {
      const decoded = ascii85Decode(bytes)
      if (!decoded) {
        return { kind: 'unsupported', bytes, filters, reason: 'Cannot decode ASCII85 image data.' }
      }
      bytes = decoded
      continue
    }

    if (filter === 'ASCIIHexDecode' || filter === 'AHx') {
      const decoded = asciiHexDecode(bytes)
      if (!decoded) {
        return { kind: 'unsupported', bytes, filters, reason: 'Cannot decode ASCII hex image data.' }
      }
      bytes = decoded
      continue
    }

    if (filter === 'RunLengthDecode' || filter === 'RL') {
      const decoded = runLengthDecode(bytes)
      if (!decoded) {
        return { kind: 'unsupported', bytes, filters, reason: 'Cannot decode run-length image data.' }
      }
      bytes = decoded
      continue
    }

    if (filter === 'JPXDecode') {
      return { kind: 'unsupported', bytes, filters, reason: 'JPEG 2000 images are not supported.' }
    }
    if (filter === 'CCITTFaxDecode' || filter === 'CCF') {
      return { kind: 'unsupported', bytes, filters, reason: 'CCITT fax images are not supported.' }
    }
    if (filter === 'JBIG2Decode') {
      return { kind: 'unsupported', bytes, filters, reason: 'JBIG2 images are not supported.' }
    }
    if (filter === 'LZWDecode' || filter === 'LZW') {
      return { kind: 'unsupported', bytes, filters, reason: 'LZW images are not supported.' }
    }

    return { kind: 'unsupported', bytes, filters, reason: `Unsupported image filter: ${filter}.` }
  }

  return { kind: 'samples', bytes, filters }
}

export function readColorSpace(context: PDFContext, value: unknown): PdfColorSpace | null {
  const resolved = resolve(context, value)

  if (resolved instanceof PDFName) {
    switch (nameOf(resolved)) {
      case 'DeviceGray':
      case 'G':
      case 'CalGray':
        return { kind: 'gray', components: 1 }
      case 'DeviceRGB':
      case 'RGB':
      case 'CalRGB':
        return { kind: 'rgb', components: 3 }
      case 'DeviceCMYK':
      case 'CMYK':
        return { kind: 'cmyk', components: 4 }
      default:
        return null
    }
  }

  if (!(resolved instanceof PDFArray)) return null

  const family = resolved.lookup(0)
  if (!(family instanceof PDFName)) return null

  if (nameOf(family) === 'ICCBased') {
    const profile = resolve(context, resolved.get(1))
    if (!(profile instanceof PDFStream)) return null
    const count = numberOf(profile.dict.lookup(PDFName.of('N')))
    if (count === 1) return { kind: 'gray', components: 1 }
    if (count === 3) return { kind: 'rgb', components: 3 }
    if (count === 4) return { kind: 'cmyk', components: 4 }
    return null
  }

  if (nameOf(family) === 'Indexed' || nameOf(family) === 'I') {
    const base = readColorSpace(context, resolved.get(1))
    if (!base || base.kind === 'indexed') return null
    const hival = numberOf(resolved.lookup(2)) ?? 255
    const paletteObject = resolve(context, resolved.get(3))
    let palette: Uint8Array | null = null
    if (paletteObject instanceof PDFString || paletteObject instanceof PDFHexString) {
      palette = paletteObject.asBytes()
    } else if (paletteObject instanceof PDFRawStream) {
      try {
        palette = decodePDFRawStream(paletteObject).decode()
      } catch {
        palette = null
      }
    }
    if (!palette) return null
    return {
      kind: 'indexed',
      components: 1,
      paletteComponents: base.components,
      palette,
      paletteSize: hival + 1,
      paletteBaseKind: base.kind
    }
  }

  if (nameOf(family) === 'CalGray') return { kind: 'gray', components: 1 }
  if (nameOf(family) === 'CalRGB') return { kind: 'rgb', components: 3 }

  return null
}

function paletteColor(space: PdfColorSpace, index: number): [number, number, number] {
  const palette = space.palette!
  const components = space.paletteComponents ?? 3
  const size = space.paletteSize ?? Math.floor(palette.length / components)
  if (index < 0 || index >= size) return [0, 0, 0]
  const offset = index * components
  if (offset + components > palette.length) return [0, 0, 0]

  const a = palette[offset]!
  if (components === 1 || space.paletteBaseKind === 'gray') return [a, a, a]
  const b = palette[offset + 1]!
  if (components === 3 && space.paletteBaseKind !== 'cmyk') return [a, b, palette[offset + 2]!]

  const m = palette[offset + 1]!
  const y = palette[offset + 2]!
  const k = palette[offset + 3]!
  return [
    255 - Math.min(255, a + k),
    255 - Math.min(255, m + k),
    255 - Math.min(255, y + k)
  ]
}

function cmykToRgb(c: number, m: number, y: number, k: number): [number, number, number] {
  return [
    255 - Math.min(255, c + k),
    255 - Math.min(255, m + k),
    255 - Math.min(255, y + k)
  ]
}

function samplesToCanvas(
  data: Uint8Array,
  width: number,
  height: number,
  bpc: number,
  space: PdfColorSpace
): { canvas: HTMLCanvasElement; outKind: 'gray' | 'rgb' } | null {
  if (![1, 2, 4, 8, 16].includes(bpc)) return null
  if (width <= 0 || height <= 0) return null
  if (width > MAX_IMAGE_EDGE || height > MAX_IMAGE_EDGE) return null
  if (width * height > MAX_IMAGE_PIXELS) return null

  const components = space.kind === 'indexed' ? 1 : space.components
  const rowBytes = Math.ceil((components * bpc * width) / 8)
  if (rowBytes * height > data.length) return null

  const pixels = new Uint8ClampedArray(width * height * 4)
  const indexed = space.kind === 'indexed'
  const outKind: 'gray' | 'rgb' = indexed
    ? space.paletteBaseKind === 'gray' ? 'gray' : 'rgb'
    : space.kind === 'gray' ? 'gray' : 'rgb'

  const writePixel = (offset: number, r: number, g: number, b: number) => {
    pixels[offset] = r
    pixels[offset + 1] = g
    pixels[offset + 2] = b
    pixels[offset + 3] = 255
  }

  if (bpc === 8) {
    for (let y = 0; y < height; y++) {
      const rowStart = y * rowBytes
      let pixelOffset = y * width * 4
      for (let x = 0; x < width; x++) {
        if (indexed) {
          const [r, g, b] = paletteColor(space, data[rowStart + x]!)
          writePixel(pixelOffset, r, g, b)
        } else if (space.kind === 'gray') {
          const value = data[rowStart + x]!
          writePixel(pixelOffset, value, value, value)
        } else if (space.kind === 'rgb') {
          const offset = rowStart + x * 3
          writePixel(pixelOffset, data[offset]!, data[offset + 1]!, data[offset + 2]!)
        } else {
          const offset = rowStart + x * 4
          const [r, g, b] = cmykToRgb(data[offset]!, data[offset + 1]!, data[offset + 2]!, data[offset + 3]!)
          writePixel(pixelOffset, r, g, b)
        }
        pixelOffset += 4
      }
    }
  } else if (bpc === 16) {
    for (let y = 0; y < height; y++) {
      const rowStart = y * rowBytes
      let pixelOffset = y * width * 4
      for (let x = 0; x < width; x++) {
        if (indexed) {
          const [r, g, b] = paletteColor(space, data[rowStart + x * 2]!)
          writePixel(pixelOffset, r, g, b)
        } else if (space.kind === 'gray') {
          const value = data[rowStart + x * 2]!
          writePixel(pixelOffset, value, value, value)
        } else if (space.kind === 'rgb') {
          const offset = rowStart + x * 6
          writePixel(pixelOffset, data[offset]!, data[offset + 2]!, data[offset + 4]!)
        } else {
          const offset = rowStart + x * 8
          const [r, g, b] = cmykToRgb(data[offset]!, data[offset + 2]!, data[offset + 4]!, data[offset + 6]!)
          writePixel(pixelOffset, r, g, b)
        }
        pixelOffset += 4
      }
    }
  } else {
    const maxValue = (1 << bpc) - 1
    const readSample = (rowStart: number, sampleIndex: number): number => {
      const bitOffset = sampleIndex * bpc
      const byte = data[rowStart + (bitOffset >> 3)] ?? 0
      const shift = 8 - bpc - (bitOffset & 7)
      return (byte >> shift) & maxValue
    }

    for (let y = 0; y < height; y++) {
      const rowStart = y * rowBytes
      let pixelOffset = y * width * 4
      for (let x = 0; x < width; x++) {
        if (indexed) {
          const index = readSample(rowStart, x)
          const [r, g, b] = paletteColor(space, index)
          writePixel(pixelOffset, r, g, b)
        } else if (space.kind === 'gray') {
          const value = Math.round((readSample(rowStart, x) * 255) / maxValue)
          writePixel(pixelOffset, value, value, value)
        } else {
          const base = x * components
          const scale = 255 / maxValue
          const r = Math.round(readSample(rowStart, base) * scale)
          const g = Math.round(readSample(rowStart, base + 1) * scale)
          const b = Math.round(readSample(rowStart, base + 2) * scale)
          if (space.kind === 'cmyk') {
            const k = Math.round(readSample(rowStart, base + 3) * scale)
            const [cr, cg, cb] = cmykToRgb(r, g, b, k)
            writePixel(pixelOffset, cr, cg, cb)
          } else {
            writePixel(pixelOffset, r, g, b)
          }
        }
        pixelOffset += 4
      }
    }
  }

  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.putImageData(new ImageData(pixels, width, height), 0, 0)
  return { canvas, outKind }
}

async function decodeJpegCanvas(bytes: Uint8Array): Promise<HTMLCanvasElement | null> {
  const copy = new Uint8Array(bytes.length)
  copy.set(bytes)
  const blob = new Blob([copy.buffer], { type: 'image/jpeg' })

  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob, { imageOrientation: 'none' })
      if (
        bitmap.width <= 0 ||
        bitmap.height <= 0 ||
        bitmap.width > MAX_IMAGE_EDGE ||
        bitmap.height > MAX_IMAGE_EDGE ||
        bitmap.width * bitmap.height > MAX_IMAGE_PIXELS
      ) {
        bitmap.close()
        return null
      }
      const canvas = document.createElement('canvas')
      canvas.width = bitmap.width
      canvas.height = bitmap.height
      const ctx = canvas.getContext('2d')
      if (!ctx) {
        bitmap.close()
        return null
      }
      ctx.drawImage(bitmap, 0, 0)
      bitmap.close()
      return canvas
    } catch {
      // Fall through to an <img> decode.
    }
  }

  return await new Promise(resolve => {
    const url = URL.createObjectURL(blob)
    const image = new Image()
    image.onload = () => {
      URL.revokeObjectURL(url)
      if (
        !image.naturalWidth ||
        !image.naturalHeight ||
        image.naturalWidth > MAX_IMAGE_EDGE ||
        image.naturalHeight > MAX_IMAGE_EDGE ||
        image.naturalWidth * image.naturalHeight > MAX_IMAGE_PIXELS
      ) {
        resolve(null)
        return
      }
      const canvas = document.createElement('canvas')
      canvas.width = image.naturalWidth
      canvas.height = image.naturalHeight
      const ctx = canvas.getContext('2d')
      if (!ctx) {
        resolve(null)
        return
      }
      ctx.drawImage(image, 0, 0)
      resolve(canvas)
    }
    image.onerror = () => {
      URL.revokeObjectURL(url)
      resolve(null)
    }
    image.src = url
  })
}

export async function decodePdfImage(
  stream: PDFRawStream,
  context: PDFContext
): Promise<PdfImageDecodeResult> {
  const dict = stream.dict
  const width = numberOf(dict.lookup(PDFName.of('Width')))
  const height = numberOf(dict.lookup(PDFName.of('Height')))
  if (!width || !height || width <= 0 || height <= 0) {
    return { ok: false, reason: 'Image has no valid dimensions.' }
  }

  const filters = getFilterNames(dict)
  const bpc = numberOf(dict.lookup(PDFName.of('BitsPerComponent'))) ?? 8
  const space = readColorSpace(context, dict.get(PDFName.of('ColorSpace')))
  const source = decodeImageSource(stream, {
    width,
    height,
    components: space?.components ?? 3,
    bpc
  })
  if (source.kind === 'unsupported') {
    return { ok: false, reason: source.reason ?? 'Unsupported image encoding.' }
  }

  if (source.kind === 'jpeg') {
    const canvas = await decodeJpegCanvas(source.bytes)
    if (!canvas) return { ok: false, reason: 'Cannot decode this JPEG image.' }
    return {
      ok: true,
      image: {
        canvas,
        width: canvas.width,
        height: canvas.height,
        colorKind: 'rgb',
        outKind: 'rgb',
        sourceKind: 'jpeg',
        filters
      }
    }
  }

  if (!space) return { ok: false, reason: 'Unsupported image color space.' }
  const decoded = samplesToCanvas(source.bytes, width, height, bpc, space)
  if (!decoded) return { ok: false, reason: 'Cannot decode this image.' }
  return {
    ok: true,
    image: {
      canvas: decoded.canvas,
      width,
      height,
      colorKind: space.kind,
      outKind: decoded.outKind,
      sourceKind: 'samples',
      filters
    }
  }
}

export function scaleCanvas(source: HTMLCanvasElement, targetWidth: number, targetHeight: number): HTMLCanvasElement {
  const width = Math.max(1, Math.round(targetWidth))
  const height = Math.max(1, Math.round(targetHeight))
  if (width === source.width && height === source.height) return source

  let current = source
  let currentWidth = source.width
  let currentHeight = source.height

  while (currentWidth >= width * 2 && currentHeight >= height * 2) {
    const nextWidth = Math.max(width, Math.floor(currentWidth / 2))
    const nextHeight = Math.max(height, Math.floor(currentHeight / 2))
    const next = document.createElement('canvas')
    next.width = nextWidth
    next.height = nextHeight
    const ctx = next.getContext('2d')
    if (!ctx) return source
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(current, 0, 0, nextWidth, nextHeight)
    current = next
    currentWidth = nextWidth
    currentHeight = nextHeight
  }

  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) return source
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(current, 0, 0, width, height)
  return canvas
}

export function releaseCanvas(canvas: HTMLCanvasElement): void {
  canvas.width = 1
  canvas.height = 1
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      blob => (blob ? resolve(blob) : reject(new Error('Cannot encode the compressed image.'))),
      type,
      quality
    )
  })
}

export async function encodeJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Uint8Array> {
  const blob = await canvasToBlob(canvas, 'image/jpeg', Math.min(0.95, Math.max(0.2, quality)))
  return new Uint8Array(await blob.arrayBuffer())
}

export interface FlateEncoding {
  bytes: Uint8Array
  colors: 1 | 3
  columns: number
  predictor: 15
}

/** Lossless re-encode using Flate + PNG "Up" predictor. */
export function encodeFlateSamples(canvas: HTMLCanvasElement, mode: 'gray' | 'rgb'): FlateEncoding {
  const width = canvas.width
  const height = canvas.height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Cannot read image pixels.')
  const pixels = ctx.getImageData(0, 0, width, height).data

  const colors: 1 | 3 = mode === 'gray' ? 1 : 3
  const rowBytes = width * colors
  const previous = new Uint8Array(rowBytes)
  const current = new Uint8Array(rowBytes)
  const filtered = new Uint8Array((rowBytes + 1) * height)
  let offset = 0

  for (let y = 0; y < height; y++) {
    let target = 0
    for (let x = 0; x < width; x++) {
      const source = (y * width + x) * 4
      if (colors === 3) {
        current[target++] = pixels[source]!
        current[target++] = pixels[source + 1]!
        current[target++] = pixels[source + 2]!
      } else {
        current[target++] = pixels[source]!
      }
    }

    filtered[offset++] = 2 // Up
    for (let i = 0; i < rowBytes; i++) {
      filtered[offset++] = (current[i]! - previous[i]!) & 0xff
    }
    previous.set(current)
  }

  return {
    bytes: zlibSync(filtered, { level: 9 }),
    colors,
    columns: width,
    predictor: 15
  }
}

export function pixelsPerInch(pixelWidth: number, pixelHeight: number, areaIn2: number): number | null {
  if (!(areaIn2 > 0)) return null
  const dpi = Math.sqrt((pixelWidth * pixelHeight) / areaIn2)
  return Number.isFinite(dpi) ? dpi : null
}
