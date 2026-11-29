<script setup lang="ts">
import { NIKON_SOFT_DEFAULTS, renderNikonSoft, releaseCanvas } from '~/utils/nikonSoft'

const { image, file, error, load } = useImageFile()

const previewCanvas = ref<HTMLCanvasElement | null>(null)
const busy = ref(false)
const exportError = ref('')
const showOriginal = ref(false)
const format = ref<'png' | 'jpeg'>('png')

const intensity = ref(Math.round(NIKON_SOFT_DEFAULTS.intensity * 100))
const softFocus = ref(Math.round(NIKON_SOFT_DEFAULTS.softFocus * 100))
const bloom = ref(Math.round(NIKON_SOFT_DEFAULTS.bloom * 100))
const bloomBoost = ref(Math.round(NIKON_SOFT_DEFAULTS.bloomBoost * 100))
const warmth = ref(Math.round(NIKON_SOFT_DEFAULTS.warmth * 100))
const lowContrast = ref(Math.round(NIKON_SOFT_DEFAULTS.lowContrast * 100))

const MAX_PREVIEW_EDGE = 1400
const MAX_EXPORT_PIXELS = 40_000_000
const MAX_EXPORT_EDGE = 16_000

const options = computed(() => ({
  intensity: intensity.value / 100,
  softFocus: softFocus.value / 100,
  bloom: bloom.value / 100,
  bloomBoost: bloomBoost.value / 100,
  warmth: warmth.value / 100,
  lowContrast: lowContrast.value / 100
}))

const previewSize = computed(() => {
  const img = image.value
  if (!img) return { width: 0, height: 0 }
  const scale = Math.min(1, MAX_PREVIEW_EDGE / Math.max(img.naturalWidth, img.naturalHeight))
  return {
    width: Math.max(1, Math.round(img.naturalWidth * scale)),
    height: Math.max(1, Math.round(img.naturalHeight * scale))
  }
})

const formatOptions = [
  { label: 'PNG (lossless)', value: 'png' },
  { label: 'JPEG (95%)', value: 'jpeg' }
]

let frame = 0

function renderPreview() {
  const img = image.value
  const canvas = previewCanvas.value
  if (!img || !canvas) return

  const width = previewSize.value.width
  const height = previewSize.value.height
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) return

  if (showOriginal.value) {
    context.imageSmoothingEnabled = true
    context.imageSmoothingQuality = 'high'
    context.drawImage(img, 0, 0, width, height)
    return
  }

  const rendered = renderNikonSoft(img, width, height, options.value)
  context.clearRect(0, 0, width, height)
  context.drawImage(rendered, 0, 0)
  releaseCanvas(rendered)
}

function schedulePreview() {
  if (!image.value) return
  if (frame) cancelAnimationFrame(frame)
  frame = requestAnimationFrame(() => {
    frame = 0
    renderPreview()
  })
}

watch([intensity, softFocus, bloom, bloomBoost, warmth, lowContrast, showOriginal], schedulePreview)
onBeforeUnmount(() => {
  if (frame) cancelAnimationFrame(frame)
})

async function onFile(event: Event) {
  const input = event.target as HTMLInputElement
  exportError.value = ''
  await load(input.files?.[0])
  if (image.value) schedulePreview()
}

function reset() {
  intensity.value = Math.round(NIKON_SOFT_DEFAULTS.intensity * 100)
  softFocus.value = Math.round(NIKON_SOFT_DEFAULTS.softFocus * 100)
  bloom.value = Math.round(NIKON_SOFT_DEFAULTS.bloom * 100)
  bloomBoost.value = Math.round(NIKON_SOFT_DEFAULTS.bloomBoost * 100)
  warmth.value = Math.round(NIKON_SOFT_DEFAULTS.warmth * 100)
  lowContrast.value = Math.round(NIKON_SOFT_DEFAULTS.lowContrast * 100)
  showOriginal.value = false
}

async function exportImage() {
  const img = image.value
  if (!img || busy.value) return

  const width = img.naturalWidth
  const height = img.naturalHeight
  if (width * height > MAX_EXPORT_PIXELS || Math.max(width, height) > MAX_EXPORT_EDGE) {
    exportError.value = 'This image is too large to render safely in a browser canvas.'
    return
  }

  busy.value = true
  exportError.value = ''
  await new Promise(resolve => setTimeout(resolve, 30))

  try {
    const rendered = renderNikonSoft(img, width, height, options.value)
    let output = rendered
    if (format.value === 'jpeg') {
      output = document.createElement('canvas')
      output.width = rendered.width
      output.height = rendered.height
      const context = output.getContext('2d')
      if (!context) throw new Error('Canvas 2D is not available in this browser.')
      context.fillStyle = '#ffffff'
      context.fillRect(0, 0, output.width, output.height)
      context.drawImage(rendered, 0, 0)
      releaseCanvas(rendered)
    }
    const mime = format.value === 'png' ? 'image/png' : 'image/jpeg'
    const blob = await canvasToBlob(output, mime, format.value === 'jpeg' ? 0.95 : undefined)
    releaseCanvas(output)
    const extension = format.value === 'png' ? 'png' : 'jpg'
    const base = (file.value?.name ?? 'image').replace(/\.[^.]+$/, '') || 'image'
    downloadBlob(blob, `${base}-nikon-soft.${extension}`)
  } catch (err) {
    exportError.value = err instanceof Error ? err.message : 'Cannot export this image.'
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="tool-ui">
    <p class="tool-hint">
      Nikon-style soft focus: a blurred layer over the original, a highlight bloom, a warm tone and lower
      contrast. Everything is processed locally in the browser.
    </p>

    <input type="file" accept="image/*" @change="onFile" />
    <p v-if="error" class="tool-hint soft-error">{{ error }}</p>

    <template v-if="image">
      <canvas ref="previewCanvas" class="soft-preview" />

      <div class="soft-toolbar">
        <label class="soft-compare">
          <Checkbox v-model="showOriginal" binary />
          <span class="tool-hint">Show original</span>
        </label>
        <span class="tool-hint">
          {{ previewSize.width }} × {{ previewSize.height }} ·
          <span class="tool-label">Preview</span>
        </span>
      </div>

      <div class="tool-stat-grid">
        <div class="tool-stat"><b>{{ image.naturalWidth }} × {{ image.naturalHeight }}</b><span>Source</span></div>
        <div class="tool-stat"><b>{{ previewSize.width }} × {{ previewSize.height }}</b><span>Preview</span></div>
        <div class="tool-stat"><b>{{ formatBytes(file?.size ?? 0) }}</b><span>File size</span></div>
      </div>

      <div class="soft-controls">
        <div class="soft-control">
          <div class="soft-control-head">
            <span class="tool-label">Intensity</span>
            <b>{{ intensity }}%</b>
          </div>
          <input v-model.number="intensity" type="range" min="0" max="100" step="1" />
        </div>

        <div class="soft-module-grid">
          <div class="soft-control">
            <div class="soft-control-head"><span class="tool-label">Soft focus</span><b>{{ softFocus }}%</b></div>
            <input v-model.number="softFocus" type="range" min="0" max="100" step="1" />
          </div>
          <div class="soft-control">
            <div class="soft-control-head"><span class="tool-label">Bloom</span><b>{{ bloom }}%</b></div>
            <input v-model.number="bloom" type="range" min="0" max="100" step="1" />
            <div class="soft-control-head soft-subhead">
              <span class="tool-label">Glow boost</span><b>{{ bloomBoost }}%</b>
            </div>
            <input v-model.number="bloomBoost" type="range" min="50" max="300" step="5" />
          </div>
          <div class="soft-control">
            <div class="soft-control-head"><span class="tool-label">Warmth</span><b>{{ warmth }}%</b></div>
            <input v-model.number="warmth" type="range" min="0" max="100" step="1" />
          </div>
          <div class="soft-control">
            <div class="soft-control-head"><span class="tool-label">Contrast reduction</span><b>{{ lowContrast }}%</b></div>
            <input v-model.number="lowContrast" type="range" min="0" max="100" step="1" />
          </div>
        </div>
      </div>

      <div class="soft-export">
        <label>
          <span class="tool-label">Output format</span>
          <Select v-model="format" :options="formatOptions" option-label="label" option-value="value" size="small" />
        </label>
        <TButton label="Download" icon="pi pi-download" :loading="busy" @click="exportImage" />
        <TButton label="Reset" severity="secondary" @click="reset" />
      </div>

      <p v-if="exportError" class="tool-hint soft-error">{{ exportError }}</p>
      <p class="tool-hint">
        Preview is rendered at a reduced size for speed. The downloaded file is processed from the original
        resolution.
      </p>
    </template>

    <p v-else class="tool-hint">Choose a JPEG, PNG or WebP image to start.</p>

    <div class="soft-hints">
      <p class="tool-hint">The blurred layer keeps the original details visible; Bloom only adds the brightest areas back as a soft glow.</p>
      <p class="tool-hint">PNG keeps the result lossless. JPEG (95%) is smaller and still preserves most of the soft gradation.</p>
    </div>
  </div>
</template>

<style scoped>
.soft-preview {
  display: block;
  max-width: 100%;
  max-height: 480px;
  border: 1px solid color-mix(in srgb, var(--p-text-color) 12%, transparent);
  border-radius: 10px;
  background: #000;
}

.soft-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.6rem 1rem;
}

.soft-compare {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  cursor: pointer;
}

.soft-controls {
  display: flex;
  flex-direction: column;
  gap: 0.9rem;
}

.soft-module-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.8rem 1.3rem;
}

@media (max-width: 700px) {
  .soft-module-grid {
    grid-template-columns: 1fr;
  }
}

.soft-control-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.75rem;
  margin-bottom: 0.3rem;
}

.soft-control-head b {
  font-size: 0.8rem;
  font-weight: 600;
  color: var(--p-text-color);
  font-variant-numeric: tabular-nums;
}

.soft-subhead {
  margin-top: 0.55rem;
}

.soft-subhead .tool-label {
  font-size: 0.64rem;
}

.soft-control input[type='range'] {
  width: 100%;
  accent-color: var(--p-text-color);
  cursor: pointer;
}

.soft-export {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 0.75rem;
}

.soft-export label {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
}

.soft-export :deep(.p-select) {
  min-width: 170px;
}

.soft-error {
  color: #ef4444;
}

.soft-hints {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  padding-top: 0.4rem;
  border-top: 1px solid color-mix(in srgb, var(--p-text-color) 10%, transparent);
}
</style>
