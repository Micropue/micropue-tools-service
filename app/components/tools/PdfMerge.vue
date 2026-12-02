<script setup lang="ts">
interface PdfItem {
  id: string
  file: File
}

const MAX_FILES = 50
const MAX_TOTAL_BYTES = 300 * 1024 * 1024

const items = shallowRef<PdfItem[]>([])
const outputName = ref('merged')
const busy = ref(false)
const progress = ref(0)
const stage = ref('')
const error = ref('')
const cancelRequested = ref(false)
const lastResult = ref<{ files: number; pages: number; size: number } | null>(null)
let idCounter = 0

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
  let size = next.reduce((sum, item) => sum + item.file.size, 0)
  let rejected = 0

  for (const file of files) {
    const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name)
    if (!isPdf) {
      rejected++
      continue
    }
    if (next.length >= MAX_FILES) {
      error.value = `Up to ${MAX_FILES} PDF files can be merged at once.`
      break
    }
    const key = fileKey(file)
    if (seen.has(key)) continue
    if (size + file.size > MAX_TOTAL_BYTES) {
      error.value = 'The selected files exceed 300 MB in total. Remove some files and try again.'
      break
    }
    seen.add(key)
    size += file.size
    next.push({ id: `pdf-${++idCounter}`, file })
  }

  if (!next.length && rejected) error.value = 'Only PDF files are supported.'
  items.value = next
}

function move(index: number, offset: number) {
  const target = index + offset
  if (target < 0 || target >= items.value.length) return
  const next = [...items.value]
  const [item] = next.splice(index, 1)
  next.splice(target, 0, item!)
  items.value = next
  lastResult.value = null
}

function remove(index: number) {
  const next = [...items.value]
  next.splice(index, 1)
  items.value = next
  lastResult.value = null
  error.value = ''
}

function clearAll() {
  items.value = []
  error.value = ''
  stage.value = ''
  progress.value = 0
  lastResult.value = null
}

async function merge() {
  if (!items.value.length || busy.value) return

  busy.value = true
  error.value = ''
  lastResult.value = null
  cancelRequested.value = false
  progress.value = 0
  stage.value = 'Reading PDFs…'

  try {
    const { mergePdfFiles } = await import('~/utils/pdfMerge')
    const result = await mergePdfFiles(
      items.value.map(item => item.file),
      {
        shouldCancel: () => cancelRequested.value,
        onProgress: (done, total, name) => {
          if (done >= total) {
            progress.value = 95
            stage.value = 'Writing PDF…'
            return
          }
          progress.value = total ? (done / total) * 90 : 0
          stage.value = `Merging ${name} (${done + 1}/${total})`
        }
      }
    )

    progress.value = 100
    stage.value = 'Done.'
    lastResult.value = {
      files: result.fileCount,
      pages: result.pageCount,
      size: result.bytes.length
    }

    const buffer = result.bytes.buffer.slice(
      result.bytes.byteOffset,
      result.bytes.byteOffset + result.bytes.byteLength
    ) as ArrayBuffer
    const base = outputName.value
      .trim()
      .replace(/\.pdf$/i, '')
      .replace(/[\\/:*?"<>|]/g, '_') || 'merged'
    downloadBlob(new Blob([buffer], { type: 'application/pdf' }), `${base}.pdf`)
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      error.value = 'Merge cancelled.'
    } else {
      error.value = err instanceof Error ? err.message : 'Cannot merge these PDF files.'
    }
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
      Select two or more PDFs. They are merged in the order listed, and every page keeps its
      original size and orientation. Files are processed locally.
    </p>

    <input type="file" accept="application/pdf,.pdf" multiple @change="onFiles" />

    <div class="tool-actions">
      <TButton size="small" severity="secondary" label="Clear" :disabled="!items.length || busy" @click="clearAll" />
      <span v-if="items.length" class="tool-hint">{{ items.length }} files · {{ formatBytes(totalSize) }}</span>
    </div>

    <div v-if="items.length" class="merge-list">
      <div v-for="(item, index) in items" :key="item.id" class="merge-item">
        <span class="merge-order">{{ index + 1 }}</span>
        <span class="merge-name" :title="item.file.name">{{ item.file.name }}</span>
        <span class="merge-size">{{ formatBytes(item.file.size) }}</span>
        <div class="merge-actions">
          <TButton size="small" severity="secondary" label="Move up" :disabled="index === 0 || busy" @click="move(index, -1)" />
          <TButton size="small" severity="secondary" label="Move down" :disabled="index === items.length - 1 || busy" @click="move(index, 1)" />
          <TButton size="small" severity="secondary" label="Remove" :disabled="busy" @click="remove(index)" />
        </div>
      </div>
    </div>

    <div class="merge-field">
      <span class="tool-label">Output name</span>
      <InputText v-model="outputName" size="small" placeholder="merged" :disabled="busy" />
    </div>

    <div class="tool-actions">
      <TButton label="Merge PDFs" icon="pi pi-file-export" :loading="busy" :disabled="!items.length" @click="merge" />
      <TButton v-if="busy" label="Cancel" severity="secondary" @click="cancelRequested = true" />
    </div>

    <div v-if="busy" class="merge-progress">
      <div class="merge-progress-track">
        <span class="merge-progress-fill" :style="{ width: `${Math.min(100, progress)}%` }" />
      </div>
      <p class="tool-hint">{{ stage }}</p>
    </div>

    <p v-if="lastResult" class="tool-hint">
      Merged {{ lastResult.files }} files · {{ lastResult.pages }} pages · {{ formatBytes(lastResult.size) }}
    </p>
    <p v-if="error" class="tool-hint merge-error">{{ error }}</p>

    <div class="merge-hints">
      <p class="tool-hint">Encrypted PDFs must be unlocked first. Bookmarks, form fields and digital signatures are not carried over.</p>
      <p class="tool-hint">Up to 50 files or 300 MB in total. Each PDF is read and copied locally in the browser.</p>
    </div>
  </div>
</template>

<style scoped>
.merge-list {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  max-height: 300px;
  overflow: auto;
  padding: 0.5rem;
  border: 1px solid color-mix(in srgb, var(--p-text-color) 12%, transparent);
  border-radius: 10px;
}

.merge-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem 0.75rem;
  padding: 0.35rem 0.45rem;
  border-radius: 7px;
  background: color-mix(in srgb, var(--p-text-color) 3%, transparent);
}

.merge-order {
  flex: none;
  width: 1.3rem;
  font-family: var(--font-code, ui-monospace, monospace);
  font-size: 0.72rem;
  color: var(--p-text-muted-color);
  font-variant-numeric: tabular-nums;
}

.merge-name {
  flex: 1 1 180px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 0.82rem;
  color: var(--p-text-color);
}

.merge-size {
  flex: none;
  font-size: 0.72rem;
  color: var(--p-text-muted-color);
  font-variant-numeric: tabular-nums;
}

.merge-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.3rem;
}

.merge-field {
  display: flex;
  max-width: 280px;
  flex-direction: column;
  gap: 0.35rem;
}

.merge-field :deep(.p-inputtext) {
  width: 100%;
}

.merge-progress {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
}

.merge-progress-track {
  height: 6px;
  overflow: hidden;
  border-radius: 999px;
  background: color-mix(in srgb, var(--p-text-color) 10%, transparent);
}

.merge-progress-fill {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--p-text-color);
  transition: width 0.18s ease;
}

.merge-error {
  color: #ef4444;
}

.merge-hints {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  padding-top: 0.4rem;
  border-top: 1px solid color-mix(in srgb, var(--p-text-color) 10%, transparent);
}
</style>
