<script setup lang="ts">
interface ImageItem {
  id: string
  file: File
}

type BwMode = 'grayscale' | 'threshold'
type PageSize = 'a4' | 'letter' | 'fit'

const MAX_IMAGES = 60

const items = shallowRef<ImageItem[]>([])
const mode = ref<BwMode>('grayscale')
const threshold = ref(160)
const pageSize = ref<PageSize>('a4')
const margin = ref(24)
const busy = ref(false)
const progress = ref(0)
const stage = ref('')
const error = ref('')
const lastResult = ref<{ pages: number; size: number } | null>(null)

const previewCanvas = ref<HTMLCanvasElement | null>(null)
let previewTimer: ReturnType<typeof setTimeout> | null = null
let previewToken = 0
let idCounter = 0

const modeOptions = [
  { label: 'Grayscale', value: 'grayscale' },
  { label: 'Pure black & white', value: 'threshold' }
]

const pageSizeOptions = [
  { label: 'A4', value: 'a4' },
  { label: 'Letter', value: 'letter' },
  { label: 'Fit image', value: 'fit' }
]

const marginOptions = [
  { label: 'None (0 pt)', value: 0 },
  { label: 'Small (12 pt)', value: 12 },
  { label: 'Standard (24 pt)', value: 24 },
  { label: 'Large (36 pt)', value: 36 }
]

const totalSize = computed(() => items.value.reduce((sum, item) => sum + item.file.size, 0))

function fileKey(file: File): string {
  return `${file.name}|${file.size}|${file.lastModified}`
}

function onFiles(event: Event) {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  if (!files.length) return

  error.value = ''
  lastResult.value = null
  const next = [...items.value]
  const seen = new Set(next.map(item => fileKey(item.file)))
  let rejected = 0

  for (const file of files) {
    if (!file.type.startsWith('image/')) {
      rejected++
      continue
    }
    if (next.length >= MAX_IMAGES) {
      error.value = `Up to ${MAX_IMAGES} images can be combined at once.`
      break
    }
    const key = fileKey(file)
    if (seen.has(key)) continue
    seen.add(key)
    next.push({ id: `image-${++idCounter}`, file })
  }

  if (!next.length && rejected) error.value = 'Only image files are supported.'
  items.value = next
  schedulePreview()
}

function move(index: number, offset: number) {
  const target = index + offset
  if (target < 0 || target >= items.value.length) return
  const next = [...items.value]
  const [item] = next.splice(index, 1)
  next.splice(target, 0, item!)
  items.value = next
  lastResult.value = null
  schedulePreview()
}

function remove(index: number) {
  const next = [...items.value]
  next.splice(index, 1)
  items.value = next
  lastResult.value = null
  schedulePreview()
}

function clearAll() {
  items.value = []
  error.value = ''
  lastResult.value = null
  stage.value = ''
  progress.value = 0
}

function releasePreview(canvas: HTMLCanvasElement) {
  canvas.width = 1
  canvas.height = 1
}

async function renderPreview() {
  const first = items.value[0]
  const target = previewCanvas.value
  if (!first || !target) return

  const token = ++previewToken
  try {
    const { renderBwPreview } = await import('~/utils/imagesToPdf')
    const rendered = await renderBwPreview(first.file, mode.value, threshold.value, 520)
    if (token !== previewToken) {
      releasePreview(rendered)
      return
    }
    const canvas = previewCanvas.value
    if (!canvas) {
      releasePreview(rendered)
      return
    }
    canvas.width = rendered.width
    canvas.height = rendered.height
    const context = canvas.getContext('2d')
    if (context) context.drawImage(rendered, 0, 0)
    releasePreview(rendered)
  } catch {
    // The preview is optional; conversion errors are reported on export.
  }
}

function schedulePreview() {
  if (previewTimer) clearTimeout(previewTimer)
  previewTimer = setTimeout(() => {
    previewTimer = null
    void renderPreview()
  }, 40)
}

watch([mode, threshold], schedulePreview)
watch([mode, threshold, pageSize, margin], () => {
  lastResult.value = null
})
onBeforeUnmount(() => {
  if (previewTimer) clearTimeout(previewTimer)
})

async function generate() {
  if (!items.value.length || busy.value) return

  busy.value = true
  error.value = ''
  lastResult.value = null
  progress.value = 0
  stage.value = 'Preparing…'

  try {
    const { createImagesPdf } = await import('~/utils/imagesToPdf')
    const result = await createImagesPdf(
      items.value.map(item => item.file),
      {
        mode: mode.value,
        threshold: threshold.value,
        pageSize: pageSize.value,
        margin: margin.value,
        onProgress: (done, total, name) => {
          progress.value = total ? (done / total) * 100 : 0
          stage.value = done < total ? `Converting ${name} (${done + 1}/${total})` : 'Writing PDF…'
        }
      }
    )

    progress.value = 100
    stage.value = 'Done.'
    lastResult.value = { pages: result.pageCount, size: result.bytes.length }

    const buffer = result.bytes.buffer.slice(
      result.bytes.byteOffset,
      result.bytes.byteOffset + result.bytes.byteLength
    ) as ArrayBuffer
    const base = items.value.length === 1
      ? items.value[0]!.file.name.replace(/\.[^.]+$/, '') || 'image'
      : 'images'
    downloadBlob(new Blob([buffer], { type: 'application/pdf' }), `${base}-bw.pdf`)
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Cannot create this PDF.'
    progress.value = 0
    stage.value = ''
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="tool-ui">
    <p class="tool-hint">
      Select one or more images. Each image becomes one page in a black-and-white PDF. Files are
      processed locally and never uploaded.
    </p>

    <input type="file" accept="image/*" multiple @change="onFiles" />

    <div class="tool-actions">
      <TButton size="small" severity="secondary" label="Clear" :disabled="!items.length" @click="clearAll" />
      <span v-if="items.length" class="tool-hint">{{ items.length }} images · {{ formatBytes(totalSize) }}</span>
    </div>

    <div v-if="items.length" class="bwp-list">
      <div v-for="(item, index) in items" :key="item.id" class="bwp-item">
        <span class="bwp-order">{{ index + 1 }}</span>
        <span class="bwp-name" :title="item.file.name">{{ item.file.name }}</span>
        <span class="bwp-size">{{ formatBytes(item.file.size) }}</span>
        <div class="bwp-actions">
          <TButton size="small" severity="secondary" label="Move up" :disabled="index === 0 || busy" @click="move(index, -1)" />
          <TButton size="small" severity="secondary" label="Move down" :disabled="index === items.length - 1 || busy" @click="move(index, 1)" />
          <TButton size="small" severity="secondary" label="Remove" :disabled="busy" @click="remove(index)" />
        </div>
      </div>
    </div>

    <div v-if="items.length" class="bwp-preview-wrap">
      <div class="bwp-preview-head">
        <span class="tool-label">Preview</span>
        <span class="tool-hint">first image</span>
      </div>
      <canvas ref="previewCanvas" class="bwp-preview" />
    </div>

    <div class="bwp-settings">
      <div class="bwp-field">
        <span class="tool-label">Conversion</span>
        <Select v-model="mode" :options="modeOptions" option-label="label" option-value="value" size="small" :disabled="busy" />
      </div>
      <div class="bwp-field">
        <span class="tool-label">Page size</span>
        <Select v-model="pageSize" :options="pageSizeOptions" option-label="label" option-value="value" size="small" :disabled="busy" />
      </div>
      <div class="bwp-field">
        <span class="tool-label">Margin</span>
        <Select v-model="margin" :options="marginOptions" option-label="label" option-value="value" size="small" :disabled="busy" />
      </div>
    </div>

    <div v-if="mode === 'threshold'" class="bwp-threshold">
      <div class="bwp-threshold-head">
        <span class="tool-label">Threshold</span>
        <b>{{ threshold }}</b>
      </div>
      <input v-model.number="threshold" type="range" min="0" max="255" step="1" :disabled="busy" />
    </div>

    <div class="tool-actions">
      <TButton label="Create PDF" icon="pi pi-file-pdf" :loading="busy" :disabled="!items.length" @click="generate" />
    </div>

    <div v-if="busy" class="bwp-progress">
      <div class="bwp-progress-track">
        <span class="bwp-progress-fill" :style="{ width: `${Math.min(100, progress)}%` }" />
      </div>
      <p class="tool-hint">{{ stage }}</p>
    </div>

    <p v-if="lastResult" class="tool-hint">
      Created {{ lastResult.pages }} page(s) · {{ formatBytes(lastResult.size) }}
    </p>
    <p v-if="error" class="tool-hint bwp-error">{{ error }}</p>

    <div class="bwp-hints">
      <p class="tool-hint">Images are written in the order listed. Use Move up / Move down to reorder; each image gets one page.</p>
      <p class="tool-hint">Grayscale keeps smooth tones. Pure black & white maps every pixel to black or white, which suits text scans.</p>
      <p class="tool-hint">Transparent areas become white. Large images are scaled down to stay within browser memory limits.</p>
    </div>
  </div>
</template>

<style scoped>
.bwp-list {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  max-height: 240px;
  overflow: auto;
  padding: 0.5rem;
  border: 1px solid color-mix(in srgb, var(--p-text-color) 12%, transparent);
  border-radius: 10px;
}

.bwp-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem 0.75rem;
  padding: 0.35rem 0.45rem;
  border-radius: 7px;
  background: color-mix(in srgb, var(--p-text-color) 3%, transparent);
}

.bwp-order {
  flex: none;
  width: 1.3rem;
  font-family: var(--font-code, ui-monospace, monospace);
  font-size: 0.72rem;
  color: var(--p-text-muted-color);
  font-variant-numeric: tabular-nums;
}

.bwp-name {
  flex: 1 1 180px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 0.82rem;
  color: var(--p-text-color);
}

.bwp-size {
  flex: none;
  font-size: 0.72rem;
  color: var(--p-text-muted-color);
  font-variant-numeric: tabular-nums;
}

.bwp-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.3rem;
}

.bwp-preview-wrap {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
}

.bwp-preview-head {
  display: flex;
  align-items: baseline;
  gap: 0.5rem;
}

.bwp-preview {
  display: block;
  max-width: 100%;
  max-height: 240px;
  border: 1px solid color-mix(in srgb, var(--p-text-color) 12%, transparent);
  border-radius: 10px;
  background: #fff;
}

.bwp-settings {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 0.8rem;
}

.bwp-field {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 0.35rem;
}

.bwp-field :deep(.p-select) {
  width: 100%;
}

.bwp-threshold {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
}

.bwp-threshold-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.75rem;
}

.bwp-threshold-head b {
  font-size: 0.8rem;
  color: var(--p-text-color);
  font-variant-numeric: tabular-nums;
}

.bwp-threshold input[type='range'] {
  width: 100%;
  accent-color: var(--p-text-color);
  cursor: pointer;
}

.bwp-progress {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
}

.bwp-progress-track {
  height: 6px;
  overflow: hidden;
  border-radius: 999px;
  background: color-mix(in srgb, var(--p-text-color) 10%, transparent);
}

.bwp-progress-fill {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--p-text-color);
  transition: width 0.18s ease;
}

.bwp-error {
  color: #ef4444;
}

.bwp-hints {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  padding-top: 0.4rem;
  border-top: 1px solid color-mix(in srgb, var(--p-text-color) 10%, transparent);
}
</style>
