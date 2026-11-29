<script setup lang="ts">
import type { PdfCompressProgress, PdfCompressResult, PdfImageReport } from '~/utils/pdf/compress'

type PresetName = 'light' | 'balanced' | 'strong' | 'custom'

const presets: Record<Exclude<PresetName, 'custom'>, { dpi: number; quality: number; maxEdge: number; convertFlate: boolean }> = {
  light: { dpi: 200, quality: 0.86, maxEdge: 4096, convertFlate: false },
  balanced: { dpi: 150, quality: 0.72, maxEdge: 3200, convertFlate: true },
  strong: { dpi: 110, quality: 0.58, maxEdge: 1920, convertFlate: true }
}

const file = shallowRef<File | null>(null)
const result = shallowRef<PdfCompressResult | null>(null)
const busy = ref(false)
const error = ref('')
const cancelRequested = ref(false)
const progress = ref(0)
const stageText = ref('')
const dragOver = ref(false)

const preset = ref<PresetName>('balanced')
const dpi = ref(150)
const quality = ref(0.72)
const maxEdge = ref(3200)
const convertFlate = ref(true)

let applyingPreset = false

const presetOptions: { label: string; value: PresetName }[] = [
  { label: 'Light', value: 'light' },
  { label: 'Balanced', value: 'balanced' },
  { label: 'Strong', value: 'strong' },
  { label: 'Custom', value: 'custom' }
]

const dpiOptions = [
  { label: '96 DPI · Screen', value: 96 },
  { label: '150 DPI · Recommended', value: 150 },
  { label: '200 DPI · Print', value: 200 },
  { label: '300 DPI · High', value: 300 },
  { label: '600 DPI · Archive', value: 600 }
]

const maxEdgeOptions = [
  { label: 'No cap', value: 0 },
  { label: '1280 px', value: 1280 },
  { label: '1920 px', value: 1920 },
  { label: '2560 px', value: 2560 },
  { label: '3200 px', value: 3200 },
  { label: '4096 px', value: 4096 }
]

watch(preset, value => {
  if (value === 'custom') return
  applyingPreset = true
  const next = presets[value]
  dpi.value = next.dpi
  quality.value = next.quality
  maxEdge.value = next.maxEdge
  convertFlate.value = next.convertFlate
  result.value = null
  nextTick(() => {
    applyingPreset = false
  })
})

watch([dpi, quality, maxEdge, convertFlate], () => {
  if (applyingPreset) return
  preset.value = 'custom'
  result.value = null
})

const savedBytes = computed(() =>
  result.value ? Math.max(0, result.value.originalBytes - result.value.outputBytes) : 0
)

const savedPercent = computed(() => {
  if (!result.value || !result.value.originalBytes) return 0
  return (savedBytes.value / result.value.originalBytes) * 100
})

const savedLabel = computed(() => `${savedPercent.value.toFixed(1)}%`)

const topImages = computed(() => {
  const images = result.value?.images ?? []
  return [...images].sort((a, b) => b.originalBytes - a.originalBytes).slice(0, 12)
})

const resultNote = computed(() => {
  const value = result.value
  if (!value) return ''
  if (value.fellBackToOriginal) {
    return 'No smaller file was possible for these settings. The original PDF is kept unchanged.'
  }
  if (value.images.length === 0) {
    return 'No embedded images were found. Only the PDF structure was rewritten.'
  }
  if (value.optimized === 0) {
    return 'The embedded images are already efficient. Only the PDF structure was rewritten.'
  }
  return `Saved ${formatBytes(savedBytes.value)} (${savedPercent.value.toFixed(1)}%) by resampling embedded images.`
})

function setFile(next: File | undefined | null) {
  if (!next || busy.value) return
  if (next.type !== 'application/pdf' && !next.name.toLowerCase().endsWith('.pdf')) {
    error.value = 'Choose a PDF file.'
    return
  }
  error.value = ''
  result.value = null
  file.value = next
}

function onFile(event: Event) {
  const input = event.target as HTMLInputElement
  setFile(input.files?.[0])
}

function onDrop(event: DragEvent) {
  dragOver.value = false
  setFile(event.dataTransfer?.files?.[0])
}

function handleProgress(next: PdfCompressProgress) {
  if (next.stage === 'analyze') {
    progress.value = next.total ? 3 + (next.done / next.total) * 7 : 3
    stageText.value = `Analyzing pages ${next.done} / ${next.total}`
  } else if (next.stage === 'images') {
    const ratio = next.total ? next.done / next.total : 1
    progress.value = 10 + ratio * 80
    stageText.value = `Optimizing images ${next.done} / ${next.total}`
  } else if (next.stage === 'write') {
    progress.value = 94
    stageText.value = 'Writing PDF…'
  } else {
    progress.value = 99
    stageText.value = 'Verifying PDF…'
  }
}

async function compress() {
  if (!file.value || busy.value) return
  busy.value = true
  error.value = ''
  result.value = null
  cancelRequested.value = false
  progress.value = 0
  stageText.value = 'Reading file…'

  try {
    const { compressPdf } = await import('~/utils/pdf/compress')
    const bytes = new Uint8Array(await file.value.arrayBuffer())
    result.value = await compressPdf(bytes, {
      dpi: dpi.value,
      quality: quality.value,
      maxEdge: maxEdge.value,
      convertFlateToJpeg: convertFlate.value,
      shouldCancel: () => cancelRequested.value,
      onProgress: handleProgress
    })
    progress.value = 100
    stageText.value = 'Done.'
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      error.value = 'Compression cancelled.'
    } else {
      error.value = err instanceof Error ? err.message : 'Cannot compress this PDF.'
    }
    progress.value = 0
    stageText.value = ''
  } finally {
    busy.value = false
  }
}

function download() {
  const value = result.value
  if (!value || !file.value) return
  const buffer = value.bytes.buffer.slice(
    value.bytes.byteOffset,
    value.bytes.byteOffset + value.bytes.byteLength
  ) as ArrayBuffer
  const name = file.value.name.replace(/\.pdf$/i, '') || 'document'
  downloadBlob(new Blob([buffer], { type: 'application/pdf' }), `${name}-compressed.pdf`)
}

function changePercent(image: PdfImageReport) {
  if (!image.originalBytes) return '0%'
  const change = ((image.outputBytes - image.originalBytes) / image.originalBytes) * 100
  if (change <= -99.5) return '< -99%'
  if (change >= 99.5) return '> +99%'
  return `${change > 0 ? '+' : ''}${change.toFixed(0)}%`
}
</script>

<template>
  <div class="tool-ui">
    <p class="tool-hint">Files are processed locally in your browser and are never uploaded.</p>

    <div
      class="pdf-drop"
      :class="{ 'is-over': dragOver }"
      @dragover.prevent="dragOver = true"
      @dragleave="dragOver = false"
      @drop.prevent="onDrop"
    >
      <input type="file" accept="application/pdf,.pdf" :disabled="busy" @change="onFile" />
      <p v-if="file" class="tool-hint pdf-file-meta">
        {{ file.name }} · {{ formatBytes(file.size) }}
      </p>
      <p v-else class="tool-hint">Drop a PDF here or choose a file. Everything stays on this device.</p>
    </div>

    <div class="pdf-settings">
      <div class="pdf-field">
        <span class="tool-label">Preset</span>
        <Select v-model="preset" :options="presetOptions" option-label="label" option-value="value" size="small" :disabled="busy" />
      </div>
      <div class="pdf-field">
        <span class="tool-label">Target DPI</span>
        <Select v-model="dpi" :options="dpiOptions" option-label="label" option-value="value" size="small" :disabled="busy" />
      </div>
      <div class="pdf-field">
        <span class="tool-label">Max edge</span>
        <Select v-model="maxEdge" :options="maxEdgeOptions" option-label="label" option-value="value" size="small" :disabled="busy" />
      </div>
      <div class="pdf-field">
        <span class="tool-label">Quality</span>
        <InputNumber v-model="quality" :min="0.3" :max="0.95" :step="0.05" :max-fraction-digits="2" size="small" :disabled="busy" />
      </div>
    </div>

    <label class="pdf-check">
      <Checkbox v-model="convertFlate" binary :disabled="busy" />
      <span class="tool-hint">Convert PNG-like images to JPEG</span>
    </label>

    <div class="tool-actions">
      <TButton label="Compress PDF" icon="pi pi-file-pdf" :loading="busy" :disabled="!file" @click="compress" />
      <TButton v-if="busy" label="Cancel" severity="secondary" @click="cancelRequested = true" />
    </div>

    <div v-if="busy" class="pdf-progress">
      <div
        class="pdf-progress-track"
        role="progressbar"
        :aria-valuenow="Math.round(progress)"
        aria-valuemin="0"
        aria-valuemax="100"
      >
        <span class="pdf-progress-fill" :style="{ width: `${Math.min(100, progress)}%` }" />
      </div>
      <p class="tool-hint">{{ stageText }} <span v-if="progress">{{ Math.round(progress) }}%</span></p>
    </div>

    <p v-if="error" class="tool-hint pdf-error">{{ error }}</p>

    <template v-if="result">
      <div class="tool-stat-grid">
        <div class="tool-stat"><b>{{ formatBytes(result.originalBytes) }}</b><span>Original size</span></div>
        <div class="tool-stat"><b>{{ formatBytes(result.outputBytes) }}</b><span>Compressed size</span></div>
        <div class="tool-stat"><b>{{ savedLabel }}</b><span>Saved</span></div>
        <div class="tool-stat"><b>{{ result.pageCount }}</b><span>Pages</span></div>
        <div class="tool-stat"><b>{{ result.optimized }} / {{ result.images.length }}</b><span>Images</span></div>
      </div>

      <p class="tool-hint" :class="{ 'pdf-note': result.fellBackToOriginal }">{{ resultNote }}</p>

      <div class="tool-actions">
        <TButton label="Download PDF" icon="pi pi-download" @click="download" />
      </div>

      <div v-if="result.images.length" class="pdf-report">
        <div class="pdf-report-head">
          <span class="tool-label">Images</span>
          <span class="pdf-count"><b>{{ result.optimized }}</b> <span class="tool-label">Optimized</span></span>
          <span class="pdf-count"><b>{{ result.kept }}</b> <span class="tool-label">Kept</span></span>
          <span class="pdf-count"><b>{{ result.skipped }}</b> <span class="tool-label">Skipped</span></span>
        </div>

        <div class="pdf-image-list">
          <div v-for="(image, index) in topImages" :key="index" class="pdf-image">
            <div class="pdf-image-main">
              <span class="pdf-image-dims">
                {{ image.originalWidth }}×{{ image.originalHeight }}
                <template v-if="image.width !== image.originalWidth || image.height !== image.originalHeight">
                  → {{ image.width }}×{{ image.height }}
                </template>
              </span>
              <span class="pdf-image-bytes">
                {{ formatBytes(image.originalBytes) }} → {{ formatBytes(image.outputBytes) }}
                <b class="pdf-change">{{ changePercent(image) }}</b>
              </span>
            </div>
            <div class="pdf-image-meta">
              <span class="pdf-badge tool-label" :class="`is-${image.action}`">{{ image.action }}</span>
              <span v-if="image.effectiveDpi" class="tool-hint">{{ image.effectiveDpi }} DPI source</span>
              <span class="tool-hint">{{ image.filter }}</span>
              <span v-if="image.reason" class="tool-hint pdf-reason">{{ image.reason }}</span>
            </div>
          </div>
        </div>
        <p v-if="result.images.length > topImages.length" class="tool-hint">
          Showing the {{ topImages.length }} largest images of {{ result.images.length }}.
        </p>
      </div>
    </template>

    <div class="pdf-hints">
      <p class="tool-hint">Vector text, lines and shapes are copied unchanged. Only embedded images are resampled.</p>
      <p class="tool-hint">Encrypted PDFs, JPEG 2000, JBIG2 and CCITT images are skipped. Digital signatures are invalidated by any edit.</p>
      <p class="tool-hint">A lower target DPI makes the file smaller. 150 DPI is a good balance for on-screen and normal printing.</p>
    </div>
  </div>
</template>

<style scoped>
.pdf-drop {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  padding: 0.35rem;
  border-radius: 12px;
  transition: background-color 0.15s ease, box-shadow 0.15s ease;
}

.pdf-drop.is-over {
  background: color-mix(in srgb, var(--p-text-color) 7%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--p-text-color) 30%, transparent);
}

.pdf-file-meta {
  padding: 0 0.75rem 0.35rem;
  overflow-wrap: anywhere;
}

.pdf-settings {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: 0.8rem;
}

.pdf-field {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 0.35rem;
}

.pdf-field :deep(.p-select),
.pdf-field :deep(.p-inputnumber) {
  width: 100%;
}

.pdf-check {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  font-size: 0.82rem;
  color: var(--p-text-muted-color);
  cursor: pointer;
}

.pdf-progress {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
}

.pdf-progress-track {
  height: 6px;
  overflow: hidden;
  border-radius: 999px;
  background: color-mix(in srgb, var(--p-text-color) 10%, transparent);
}

.pdf-progress-fill {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--p-text-color);
  transition: width 0.18s ease;
}

.pdf-error {
  color: #ef4444;
}

.pdf-note {
  font-weight: 600;
  color: var(--p-text-color);
}

.pdf-report {
  display: flex;
  flex-direction: column;
  gap: 0.7rem;
}

.pdf-report-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0.75rem;
}

.pdf-count {
  display: inline-flex;
  align-items: baseline;
  gap: 0.25rem;
  font-size: 0.72rem;
  color: var(--p-text-muted-color);
}

.pdf-count b {
  font-size: 0.82rem;
  color: var(--p-text-color);
  font-variant-numeric: tabular-nums;
}

.pdf-image-list {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.pdf-image {
  padding: 0.6rem 0.75rem;
  border: 1px solid color-mix(in srgb, var(--p-text-color) 12%, transparent);
  border-radius: 9px;
}

.pdf-image-main {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.35rem 1rem;
  font-size: 0.82rem;
}

.pdf-image-dims {
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--p-text-color);
}

.pdf-image-bytes {
  font-size: 0.76rem;
  color: var(--p-text-muted-color);
  font-variant-numeric: tabular-nums;
}

.pdf-change {
  margin-left: 0.15rem;
  color: var(--p-text-color);
}

.pdf-image-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.25rem 0.6rem;
  margin-top: 0.3rem;
}

.pdf-badge {
  padding: 0.12rem 0.45rem;
  border: 1px solid color-mix(in srgb, var(--p-text-color) 20%, transparent);
  border-radius: 999px;
  font-size: 0.6rem;
}

.pdf-badge.is-optimized {
  border-color: var(--p-text-color);
  background: var(--p-text-color);
  color: var(--p-content-background, #fff);
}

.pdf-badge.is-skipped {
  border-style: dashed;
  opacity: 0.7;
}

.pdf-reason {
  flex-basis: 100%;
}

.pdf-hints {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  padding-top: 0.4rem;
  border-top: 1px solid color-mix(in srgb, var(--p-text-color) 10%, transparent);
}
</style>
