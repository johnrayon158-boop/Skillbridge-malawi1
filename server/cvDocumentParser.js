import { mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import WordExtractor from 'word-extractor'
import { Unzip, UnzipInflate, UnzipPassThrough } from 'fflate'

const MAX_EXPANDED_DOCUMENT_SIZE = 4 * 1024 * 1024
const MAX_OCR_PDF_PAGES = 8
const MAX_PDF_TEXT_PAGES = 50
const MIN_PDF_TEXT_BEFORE_OCR = 300
const MAX_IMAGE_PIXELS = 18_000_000
const MAX_OCR_PAGE_DIMENSION = 2600
const OCR_CACHE_PATH = path.join(tmpdir(), 'skillbridge-tesseract')

export class CvDocumentParseError extends Error {
  constructor(message, options) {
    super(message, options)
    this.name = 'CvDocumentParseError'
  }
}

let ocrWorkerPromise

function decodeXmlEntities(text) {
  const namedEntities = { amp: '&', apos: "'", gt: '>', lt: '<', quot: '"' }
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|apos|gt|lt|quot);/gi, (entity, value) => {
    if (!value.startsWith('#')) return namedEntities[value.toLowerCase()] || entity
    const codePoint = value[1].toLowerCase() === 'x'
      ? Number.parseInt(value.slice(2), 16)
      : Number.parseInt(value.slice(1), 10)
    return Number.isInteger(codePoint) && codePoint <= 0x10ffff
      ? String.fromCodePoint(codePoint)
      : ''
  })
}

function xmlToText(xml, paragraphTags, tabTags, lineBreakTags) {
  const paragraphPattern = new RegExp(`<\\/(?:${paragraphTags})\\s*>`, 'gi')
  const tabPattern = new RegExp(`<(?:(?:${tabTags})|(?:${tabTags})\\b[^>]*)\\s*\\/?>`, 'gi')
  const lineBreakPattern = new RegExp(`<(?:(?:${lineBreakTags})|(?:${lineBreakTags})\\b[^>]*)\\s*\\/?>`, 'gi')
  return decodeXmlEntities(xml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<text:s\b[^>]*text:c="(\d+)"[^>]*\/>/gi, (_, count) => ' '.repeat(Math.min(Number(count), 100)))
    .replace(tabPattern, '\t')
    .replace(lineBreakPattern, '\n')
    .replace(paragraphPattern, '\n')
    .replace(/<[^>]+>/g, ''))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function docxXmlToText(xml) {
  return xmlToText(xml, 'w:p', 'w:tab', 'w:br')
}

function odtXmlToText(xml) {
  return xmlToText(xml, 'text:p|text:h', 'text:tab', 'text:line-break')
}

function extractZipEntry(fileBuffer, entryName) {
  if (fileBuffer.subarray(0, 2).toString('ascii') !== 'PK') {
    return Promise.reject(new CvDocumentParseError('The uploaded file is not a valid DOCX or ODT document.'))
  }

  return new Promise((resolve, reject) => {
    const chunks = []
    let entryFound = false
    let settled = false
    let entrySize = 0
    const fail = (error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    const unzip = new Unzip((file) => {
      if (file.name !== entryName) return
      entryFound = true
      file.ondata = (error, chunk, final) => {
        if (settled) return
        if (error) {
          fail(error)
          return
        }
        entrySize += chunk.length
        if (entrySize > MAX_EXPANDED_DOCUMENT_SIZE) {
          file.terminate()
          fail(new CvDocumentParseError('The document content is too large to analyze.'))
          return
        }
        chunks.push(Buffer.from(chunk))
        if (final) {
          settled = true
          resolve(Buffer.concat(chunks).toString('utf8'))
        }
      }
      try {
        file.start()
      } catch (error) {
        fail(error)
      }
    })
    unzip.register(UnzipPassThrough)
    unzip.register(UnzipInflate)
    try {
      unzip.push(fileBuffer, true)
      if (!entryFound) fail(new CvDocumentParseError('The document content could not be found.'))
    } catch (error) {
      fail(error)
    }
  })
}

function extractTextFile(fileBuffer) {
  let text
  if (fileBuffer.subarray(0, 2).equals(Buffer.from([0xff, 0xfe]))) {
    text = fileBuffer.subarray(2).toString('utf16le')
  } else if (fileBuffer.subarray(0, 2).equals(Buffer.from([0xfe, 0xff]))) {
    const littleEndian = Buffer.from(fileBuffer.subarray(2))
    for (let index = 0; index + 1 < littleEndian.length; index += 2) {
      const firstByte = littleEndian[index]
      littleEndian[index] = littleEndian[index + 1]
      littleEndian[index + 1] = firstByte
    }
    text = littleEndian.toString('utf16le')
  } else {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(fileBuffer)
    } catch {
      text = new TextDecoder('windows-1252').decode(fileBuffer)
    }
  }

  if (text.includes('\0')) throw new CvDocumentParseError('The uploaded TXT document contains invalid text data.')
  return text.replace(/^\uFEFF/, '')
}

function extractRtfText(fileBuffer) {
  const source = fileBuffer.toString('latin1')
  if (!/^\s*\{\\rtf\d/.test(source)) {
    throw new CvDocumentParseError('The uploaded file is not a valid RTF document.')
  }

  const output = []
  const groupStack = []
  const skippedDestinations = new Set([
    'colortbl', 'datastore', 'filetbl', 'fonttbl', 'generator', 'info',
    'listtable', 'listoverridetable', 'object', 'pict', 'stylesheet',
  ])
  let skipGroup = false
  let unicodeFallback = 1
  let fallbackCharacters = 0
  const skipUnicodeFallback = () => {
    if (fallbackCharacters <= 0) return false
    fallbackCharacters -= 1
    return true
  }

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]
    if (character === '{') {
      groupStack.push(skipGroup)
      const groupHeader = source.slice(index + 1).match(/^\\(\*?)([a-zA-Z]+)/)
      if (groupHeader && (groupHeader[1] || skippedDestinations.has(groupHeader[2]))) skipGroup = true
      continue
    }
    if (character === '}') {
      skipGroup = groupStack.pop() || false
      continue
    }
    if (character !== '\\') {
      if (!skipGroup && !skipUnicodeFallback() && character !== '\r' && character !== '\n') output.push(character)
      continue
    }

    const next = source[index + 1]
    if (next === '\\' || next === '{' || next === '}') {
      if (!skipGroup && !skipUnicodeFallback()) output.push(next)
      index += 1
      continue
    }
    if (next === '\'') {
      const hex = source.slice(index + 2, index + 4)
      if (/^[0-9a-f]{2}$/i.test(hex) && !skipGroup && !skipUnicodeFallback()) {
        output.push(new TextDecoder('windows-1252').decode(Uint8Array.of(Number.parseInt(hex, 16))))
      }
      index += 3
      continue
    }
    if (next === '*') {
      skipGroup = true
      index += 1
      continue
    }

    const control = source.slice(index + 1).match(/^([a-zA-Z]+)(-?\d+)? ?/)
    if (control) {
      const [, word, number] = control
      index += control[0].length
      if (word === 'uc' && number) unicodeFallback = Number(number)
      if (skipGroup) continue
      if (word === 'u' && number) {
        const codePoint = Number(number) < 0 ? Number(number) + 65536 : Number(number)
        if (codePoint >= 0 && codePoint <= 0x10ffff) output.push(String.fromCharCode(codePoint))
        fallbackCharacters = unicodeFallback
      } else if (['par', 'line'].includes(word)) output.push('\n')
      else if (word === 'tab') output.push('\t')
      else if (word === 'emdash') output.push('—')
      else if (word === 'endash') output.push('–')
      else if (word === 'bullet') output.push('•')
      else if (word === 'lquote') output.push('‘')
      else if (word === 'rquote') output.push('’')
      else if (word === 'ldblquote') output.push('“')
      else if (word === 'rdblquote') output.push('”')
      continue
    }

    if (!skipGroup && next === '~') output.push(' ')
    else if (!skipGroup && next === '_') output.push('-')
    index += 1
  }

  return output.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

async function getOcrWorker() {
  if (!ocrWorkerPromise) {
    ocrWorkerPromise = import('tesseract.js').then(async ({ createWorker }) => {
      await mkdir(OCR_CACHE_PATH, { recursive: true })
      return createWorker('eng', 1, { cachePath: OCR_CACHE_PATH })
    })
  }
  try {
    return await ocrWorkerPromise
  } catch (error) {
    ocrWorkerPromise = null
    throw error
  }
}

async function recognizeImageText(imageBuffer) {
  const worker = await getOcrWorker()
  const result = await worker.recognize(imageBuffer)
  return result.data.text || ''
}

function getImageDimensions(fileBuffer, extension) {
  if (extension === '.png') {
    const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    if (fileBuffer.length < 24 || !fileBuffer.subarray(0, 8).equals(signature)) {
      throw new CvDocumentParseError('The uploaded file is not a valid PNG image.')
    }
    return { width: fileBuffer.readUInt32BE(16), height: fileBuffer.readUInt32BE(20) }
  }

  if (fileBuffer.length < 4 || fileBuffer[0] !== 0xff || fileBuffer[1] !== 0xd8) {
    throw new CvDocumentParseError('The uploaded file is not a valid JPG image.')
  }
  const frameMarkers = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf])
  let offset = 2
  while (offset + 3 < fileBuffer.length) {
    if (fileBuffer[offset] !== 0xff) {
      offset += 1
      continue
    }
    const marker = fileBuffer[offset + 1]
    offset += 2
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (offset + 2 > fileBuffer.length) break
    const segmentLength = fileBuffer.readUInt16BE(offset)
    if (segmentLength < 2 || offset + segmentLength > fileBuffer.length) break
    if (frameMarkers.has(marker) && segmentLength >= 7) {
      return {
        height: fileBuffer.readUInt16BE(offset + 3),
        width: fileBuffer.readUInt16BE(offset + 5),
      }
    }
    offset += segmentLength
  }
  throw new CvDocumentParseError('The uploaded JPG image dimensions could not be read.')
}

async function extractImageText(fileBuffer, extension, recognizeText) {
  const { width, height } = getImageDimensions(fileBuffer, extension)
  if (!width || !height || width * height > MAX_IMAGE_PIXELS) {
    throw new CvDocumentParseError('The image is too large to process. Resize it and upload it again.')
  }
  try {
    return await recognizeText(fileBuffer)
  } catch (error) {
    throw new CvDocumentParseError('OCR could not process this image. Try a clear PNG or JPG image.', { cause: error })
  }
}

async function extractPdfImageText(pdf, recognizeText) {
  if (pdf.numPages > MAX_OCR_PDF_PAGES) {
    throw new CvDocumentParseError(`Scanned PDFs longer than ${MAX_OCR_PDF_PAGES} pages cannot be OCR-processed. Upload a shorter copy or a text-based PDF.`)
  }
  const { createCanvas } = await import('@napi-rs/canvas')
  const pageTexts = []
  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
    const page = await pdf.getPage(pageNumber)
    const originalViewport = page.getViewport({ scale: 1 })
    const scale = Math.min(
      1.8,
      MAX_OCR_PAGE_DIMENSION / originalViewport.width,
      MAX_OCR_PAGE_DIMENSION / originalViewport.height,
    )
    const viewport = page.getViewport({ scale })
    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height))
    await page.render({
      canvas,
      canvasContext: canvas.getContext('2d'),
      viewport,
    }).promise
    pageTexts.push(await recognizeText(canvas.toBuffer('image/png')))
  }
  return pageTexts.join('\n')
}

async function extractPdfText(fileBuffer, recognizeText) {
  if (fileBuffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new CvDocumentParseError('The uploaded file is not a valid PDF.')
  }

  const loadingTask = getDocument({
    data: new Uint8Array(fileBuffer),
    isEvalSupported: false,
    useSystemFonts: true,
  })
  let pdf
  let extractedText = ''
  try {
    pdf = await loadingTask.promise
    if (pdf.numPages > MAX_PDF_TEXT_PAGES) {
      throw new CvDocumentParseError(`PDFs longer than ${MAX_PDF_TEXT_PAGES} pages are not supported.`)
    }
    const pageTexts = []
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
      const page = await pdf.getPage(pageNumber)
      const content = await page.getTextContent()
      pageTexts.push(content.items
        .map((item) => typeof item.str === 'string' ? item.str : '')
        .filter(Boolean)
        .join(' '))
    }
    extractedText = pageTexts.join('\n')
    if (extractedText.trim().length >= MIN_PDF_TEXT_BEFORE_OCR) return extractedText
    const ocrText = await extractPdfImageText(pdf, recognizeText)
    return [extractedText, ocrText].filter(Boolean).join('\n')
  } catch (error) {
    if (error instanceof CvDocumentParseError) throw error
    if (extractedText.trim().length >= 80) return extractedText
    throw new CvDocumentParseError('OCR could not process this scanned PDF. Try a text-based PDF or another supported format.', { cause: error })
  } finally {
    await loadingTask.destroy()
  }
}

async function extractDocumentText(fileBuffer, extension, recognizeText) {
  if (extension === '.pdf') return extractPdfText(fileBuffer, recognizeText)
  if (extension === '.docx') {
    const xml = await extractZipEntry(fileBuffer, 'word/document.xml')
    return docxXmlToText(xml)
  }
  if (extension === '.doc') {
    if (!fileBuffer.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))) {
      throw new CvDocumentParseError('The uploaded file is not a valid DOC document.')
    }
    const document = await new WordExtractor().extract(fileBuffer)
    return document.getBody()
  }
  if (extension === '.txt') return extractTextFile(fileBuffer)
  if (extension === '.rtf') return extractRtfText(fileBuffer)
  if (extension === '.odt') {
    const xml = await extractZipEntry(fileBuffer, 'content.xml')
    return odtXmlToText(xml)
  }
  if (extension === '.png' || extension === '.jpg' || extension === '.jpeg') {
    return extractImageText(fileBuffer, extension === '.jpeg' ? '.jpg' : extension, recognizeText)
  }
  throw new CvDocumentParseError('Choose a PDF, DOC, DOCX, TXT, RTF, ODT, PNG, or JPG CV file.')
}

export async function extractCvText(fileBuffer, extension, { recognizeText = recognizeImageText } = {}) {
  if (!Buffer.isBuffer(fileBuffer)) throw new CvDocumentParseError('The uploaded CV file could not be read.')
  try {
    return await extractDocumentText(fileBuffer, extension.toLowerCase(), recognizeText)
  } catch (error) {
    if (error instanceof CvDocumentParseError) throw error
    throw new CvDocumentParseError('We could not read this CV file. Check that it is a valid supported document.', { cause: error })
  }
}
