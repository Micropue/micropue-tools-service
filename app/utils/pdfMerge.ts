import { PDFDocument } from 'pdf-lib'

export interface PdfMergeOptions {
  onProgress?: (done: number, total: number, name: string) => void
  shouldCancel?: () => boolean
}

export interface PdfMergeResult {
  bytes: Uint8Array
  pageCount: number
  fileCount: number
}

function abortError(): Error {
  const error = new Error('Merge cancelled.')
  error.name = 'AbortError'
  return error
}

function fileLabel(file: File, index: number): string {
  return file.name || `PDF ${index + 1}`
}

export async function mergePdfFiles(
  files: File[],
  options: PdfMergeOptions = {}
): Promise<PdfMergeResult> {
  if (!files.length) throw new Error('Choose at least one PDF file.')

  const output = await PDFDocument.create()
  output.setTitle('Merged PDF')
  output.setCreator('MICROPUE Tools')
  output.setProducer('MICROPUE Tools')

  let pageCount = 0

  for (let index = 0; index < files.length; index++) {
    if (options.shouldCancel?.()) throw abortError()

    const file = files[index]!
    const name = fileLabel(file, index)
    options.onProgress?.(index, files.length, name)

    let source: PDFDocument
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      source = await PDFDocument.load(bytes, {
        ignoreEncryption: true,
        updateMetadata: false,
        throwOnInvalidObject: false
      })
    } catch {
      throw new Error(`Cannot read “${name}”. It may be damaged or not a PDF.`)
    }

    if (source.isEncrypted) {
      throw new Error(`“${name}” is encrypted. Remove the password protection first.`)
    }

    const pageIndices = source.getPageIndices()
    if (!pageIndices.length) {
      options.onProgress?.(index + 1, files.length, name)
      continue
    }

    try {
      const pages = await output.copyPages(source, pageIndices)
      for (const page of pages) output.addPage(page)
      pageCount += pages.length
    } catch {
      throw new Error(`Cannot copy pages from “${name}”.`)
    }

    options.onProgress?.(index + 1, files.length, name)
    await new Promise(resolve => setTimeout(resolve, 0))
  }

  if (options.shouldCancel?.()) throw abortError()
  if (pageCount === 0) throw new Error('The selected PDFs contain no pages.')

  const bytes = await output.save({
    useObjectStreams: true,
    addDefaultPage: false
  })

  return { bytes, pageCount, fileCount: files.length }
}
