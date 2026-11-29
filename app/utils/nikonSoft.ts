export interface NikonSoftOptions {
  /** Master blend between the original and the processed result, 0-1. */
  intensity: number
  /** Strength of the blurred layer blended over the original, 0-1. */
  softFocus: number
  /** Strength of the highlight glow, 0-1. */
  bloom: number
  /** Multiplier for the bloom pass, roughly 0.5-3. */
  bloomBoost: number
  /** Warm channel balance, 0-1. */
  warmth: number
  /** Contrast reduction and shadow lift, 0-1. */
  lowContrast: number
}

export const NIKON_SOFT_DEFAULTS: NikonSoftOptions = {
  intensity: 0.72,
  softFocus: 0.58,
  bloom: 0.45,
  bloomBoost: 2,
  warmth: 0.26,
  lowContrast: 0.44
}

const MAX_HIGHLIGHT_EDGE = 1200

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

function createCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width))
  canvas.height = Math.max(1, Math.round(height))
  return canvas
}

function context2d(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Canvas 2D is not available in this browser.')
  return context
}

function drawSource(
  source: CanvasImageSource,
  width: number,
  height: number
): HTMLCanvasElement {
  const canvas = createCanvas(width, height)
  const context = context2d(canvas)
  context.imageSmoothingEnabled = true
  context.imageSmoothingQuality = 'high'
  context.drawImage(source, 0, 0, canvas.width, canvas.height)
  return canvas
}

function cloneCanvas(source: HTMLCanvasElement): HTMLCanvasElement {
  const canvas = createCanvas(source.width, source.height)
  context2d(canvas).drawImage(source, 0, 0)
  return canvas
}

export function releaseCanvas(canvas: HTMLCanvasElement): void {
  canvas.width = 1
  canvas.height = 1
}

let filterSupport: boolean | null = null

function supportsCanvasFilter(): boolean {
  if (filterSupport !== null) return filterSupport
  const canvas = document.createElement('canvas')
  canvas.width = 1
  canvas.height = 1
  const context = canvas.getContext('2d')
  if (!context) return (filterSupport = false)
  context.filter = 'blur(1px)'
  filterSupport = context.filter === 'blur(1px)'
  return filterSupport
}

/** Gaussian blur using the browser's Canvas filter, with a downscale fallback. */
function blurCanvas(source: HTMLCanvasElement, radius: number): HTMLCanvasElement {
  const safeRadius = Math.max(0.5, radius)

  if (supportsCanvasFilter()) {
    const canvas = createCanvas(source.width, source.height)
    const context = context2d(canvas)
    context.filter = `blur(${safeRadius}px)`
    context.drawImage(source, 0, 0)
    context.filter = 'none'
    return canvas
  }

  const factor = Math.max(2, Math.round(safeRadius / 2))
  const smallWidth = Math.max(1, Math.round(source.width / factor))
  const smallHeight = Math.max(1, Math.round(source.height / factor))
  const small = createCanvas(smallWidth, smallHeight)
  const smallContext = context2d(small)
  smallContext.imageSmoothingEnabled = true
  smallContext.imageSmoothingQuality = 'high'
  smallContext.drawImage(source, 0, 0, smallWidth, smallHeight)

  const canvas = createCanvas(source.width, source.height)
  const context = context2d(canvas)
  context.imageSmoothingEnabled = true
  context.imageSmoothingQuality = 'high'
  context.drawImage(small, 0, 0, canvas.width, canvas.height)
  releaseCanvas(small)
  return canvas
}

/**
 * Keeps only the bright areas of the image and fades the rest to black.
 * The result is intentionally smaller than the source: bloom is low-frequency,
 * so this saves memory without visible loss.
 */
function extractHighlights(source: HTMLCanvasElement, threshold: number): HTMLCanvasElement {
  const scale = Math.min(1, MAX_HIGHLIGHT_EDGE / Math.max(source.width, source.height))
  const width = Math.max(1, Math.round(source.width * scale))
  const height = Math.max(1, Math.round(source.height * scale))
  const canvas = createCanvas(width, height)
  const context = context2d(canvas)
  context.imageSmoothingEnabled = true
  context.imageSmoothingQuality = 'high'
  context.drawImage(source, 0, 0, width, height)

  const image = context.getImageData(0, 0, width, height)
  const data = image.data
  const cutoff = clamp01(threshold) * 255
  const span = Math.max(1, 255 - cutoff)

  for (let index = 0; index < data.length; index += 4) {
    const red = data[index]!
    const green = data[index + 1]!
    const blue = data[index + 2]!
    const alpha = data[index + 3]!
    const luma = 0.2126 * red + 0.7152 * green + 0.0722 * blue
    let weight = (luma - cutoff) / span
    if (weight <= 0) {
      data[index] = 0
      data[index + 1] = 0
      data[index + 2] = 0
    } else {
      weight = Math.min(1, weight)
      weight = Math.pow(weight, 1.5)
      const lift = 32 * weight * weight
      data[index] = Math.min(255, Math.round(red * weight + lift))
      data[index + 1] = Math.min(255, Math.round(green * weight + lift))
      data[index + 2] = Math.min(255, Math.round(blue * weight + lift))
    }
    data[index + 3] = alpha
  }

  context.putImageData(image, 0, 0)
  return canvas
}

function applyWarmth(canvas: HTMLCanvasElement, amount: number): void {
  const strength = clamp01(amount)
  if (strength <= 0.001) return

  const context = context2d(canvas)
  const image = context.getImageData(0, 0, canvas.width, canvas.height)
  const data = image.data
  const redGain = 0.11 * strength
  const greenGain = 0.025 * strength
  const blueGain = 0.09 * strength

  for (let index = 0; index < data.length; index += 4) {
    const red = data[index]!
    const green = data[index + 1]!
    const blue = data[index + 2]!
    data[index] = Math.round(red + (255 - red) * redGain)
    data[index + 1] = Math.round(green + (255 - green) * greenGain)
    data[index + 2] = Math.round(blue * (1 - blueGain))
  }

  context.putImageData(image, 0, 0)
}

function applyLowContrast(canvas: HTMLCanvasElement, amount: number): void {
  const strength = clamp01(amount)
  if (strength <= 0.001) return

  const context = context2d(canvas)
  const image = context.getImageData(0, 0, canvas.width, canvas.height)
  const data = image.data
  const curve = 1 - 0.34 * strength
  const lift = 16 * strength

  for (let index = 0; index < data.length; index += 4) {
    for (let channel = 0; channel < 3; channel++) {
      const value = data[index + channel]!
      const compressed = 128 + (value - 128) * curve
      data[index + channel] = Math.round(compressed + (1 - compressed / 255) * lift)
    }
  }

  context.putImageData(image, 0, 0)
}

/**
 * Composited Nikon-style soft filter. Each stage is independent:
 * soft-focus blend -> bloom screen -> warm tone -> low contrast -> master mix.
 */
export function renderNikonSoft(
  source: CanvasImageSource,
  width: number,
  height: number,
  options: NikonSoftOptions
): HTMLCanvasElement {
  const base = drawSource(source, width, height)
  const result = cloneCanvas(base)
  const resultContext = context2d(result)
  const shortEdge = Math.min(result.width, result.height)

  if (clamp01(options.softFocus) > 0.001) {
    const blurRadius = Math.max(1, shortEdge * 0.012)
    const blurred = blurCanvas(base, blurRadius)
    resultContext.globalAlpha = clamp01(options.softFocus) * 0.8
    resultContext.drawImage(blurred, 0, 0)
    resultContext.globalAlpha = 1
    releaseCanvas(blurred)
  }

  if (clamp01(options.bloom) > 0.001) {
    const highlights = extractHighlights(base, 0.62)
    const bloomScale = Math.min(1, MAX_HIGHLIGHT_EDGE / Math.max(base.width, base.height))
    const bloomRadius = Math.max(1, shortEdge * 0.045 * bloomScale)
    const glow = blurCanvas(highlights, bloomRadius)
    const boost = Math.min(3, Math.max(0.25, Number.isFinite(options.bloomBoost) ? options.bloomBoost : 1))
    let remaining = clamp01(options.bloom) * 0.95 * boost
    resultContext.globalCompositeOperation = 'screen'
    for (let pass = 0; pass < 3 && remaining > 0.001; pass++) {
      const alpha = Math.min(1, remaining)
      resultContext.globalAlpha = alpha
      resultContext.drawImage(glow, 0, 0, result.width, result.height)
      remaining -= alpha
    }
    resultContext.globalAlpha = 1
    resultContext.globalCompositeOperation = 'source-over'
    releaseCanvas(highlights)
    releaseCanvas(glow)
  }

  applyWarmth(result, options.warmth)
  applyLowContrast(result, options.lowContrast)

  const strength = clamp01(options.intensity)
  if (strength >= 0.999) {
    releaseCanvas(base)
    return result
  }

  const blendContext = context2d(base)
  blendContext.globalAlpha = strength
  blendContext.drawImage(result, 0, 0)
  blendContext.globalAlpha = 1
  releaseCanvas(result)
  return base
}
