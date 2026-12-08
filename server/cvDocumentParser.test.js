import assert from 'node:assert/strict'
import test from 'node:test'
import { strToU8, zipSync } from 'fflate'
import { extractCvText } from './cvDocumentParser.js'

function createOfficeArchive(entryName, documentXml) {
  return Buffer.from(zipSync({
    [entryName]: strToU8(documentXml),
  }, { level: 6 }))
}

function createPdf(content) {
  const objects = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj\n',
    '4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n',
    `5 0 obj << /Length ${Buffer.byteLength(content)} >> stream\n${content}\nendstream\nendobj\n`,
  ]
  let document = '%PDF-1.4\n'
  const offsets = [0]
  for (const object of objects) {
    offsets.push(Buffer.byteLength(document))
    document += object
  }
  const xrefOffset = Buffer.byteLength(document)
  document += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  document += offsets.slice(1).map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
  document += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`
  return Buffer.from(document)
}

test('extracts paragraph, tab, and line-break text from DOCX', async () => {
  const document = createOfficeArchive('word/document.xml',
    '<w:document><w:body><w:p><w:r><w:t>First &amp; foremost</w:t></w:r></w:p>'
    + '<w:p><w:r><w:t>Second</w:t><w:tab/><w:t>line</w:t></w:r><w:br/><w:t>Next</w:t></w:p>'
    + '</w:body></w:document>',
  )

  assert.equal(await extractCvText(document, '.docx'), 'First & foremost\nSecond\tline\nNext')
})

test('extracts text from ODT, TXT, and RTF CVs', async () => {
  const odt = createOfficeArchive(
    'content.xml',
    '<office:document-content><text:p>OpenDocument &amp; CV</text:p><text:h>Experience</text:h></office:document-content>',
  )
  const rtf = Buffer.from(String.raw`{\rtf1\ansi{\fonttbl{\f0 Arial;}}\f0 Jane Doe\par Skills: Java, Python\par Unicode: \u233?}`)

  assert.equal(await extractCvText(odt, '.odt'), 'OpenDocument & CV\nExperience')
  assert.equal(await extractCvText(Buffer.from('Plain text CV\nExperience and skills'), '.txt'), 'Plain text CV\nExperience and skills')
  assert.equal(await extractCvText(rtf, '.rtf'), 'Jane Doe\nSkills: Java, Python\nUnicode: é')
})

test('rejects invalid legacy DOC binary files', async () => {
  await assert.rejects(extractCvText(Buffer.from('not a DOC file'), '.doc'), /valid DOC/)
})

test('OCR processes PNG images and scanned PDFs through the local recognizer', async () => {
  const png = Buffer.alloc(24)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png)
  png.writeUInt32BE(200, 16)
  png.writeUInt32BE(300, 20)
  const recognizedText = 'Jane Doe\nSkills: Java, Python\nExperience: software development'
  let imageOcrCalls = 0

  assert.equal(await extractCvText(png, '.png', {
    recognizeText: async () => {
      imageOcrCalls += 1
      return recognizedText
    },
  }), recognizedText)
  assert.equal(imageOcrCalls, 1)

  let pdfOcrCalls = 0
  const scannedPdf = createPdf('BT /F1 12 Tf 72 720 Td (A scanned page) Tj ET')
  const pdfText = await extractCvText(scannedPdf, '.pdf', {
    recognizeText: async (image) => {
      assert.equal(image.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
      pdfOcrCalls += 1
      return recognizedText
    },
  })
  assert.match(pdfText, /Skills: Java, Python/)
  assert.equal(pdfOcrCalls, 1)
})

test('extracts text-based PDFs without invoking OCR', async () => {
  const expectedText = 'Professional CV summary with skills and experience.'
  const textLines = Array.from({ length: 8 }, (_, index) => (
    `${index ? '0 -18 Td ' : ''}(${expectedText}) Tj`
  )).join(' ')
  const pdf = createPdf(`BT /F1 12 Tf 72 720 Td ${textLines} ET`)
  let ocrCalls = 0
  const extractedText = await extractCvText(pdf, '.pdf', {
    recognizeText: async () => {
      ocrCalls += 1
      return 'OCR was used'
    },
  })

  assert.match(extractedText, /Professional CV summary/)
  assert.ok(extractedText.length >= 300)
  assert.equal(ocrCalls, 0)
})

test('rejects invalid DOCX archives and archives without a document body', async () => {
  await assert.rejects(extractCvText(Buffer.from('not a zip'), '.docx'), /valid DOCX or ODT/)
  const missingBody = createOfficeArchive('[Content_Types].xml', '<Types/>')
  await assert.rejects(extractCvText(missingBody, '.docx'), /document content could not be found/)
})

test('rejects oversized expanded DOCX document XML', async () => {
  const oversizedDocument = createOfficeArchive('word/document.xml', `<w:document><w:t>${'A'.repeat(4 * 1024 * 1024 + 1)}</w:t></w:document>`)
  await assert.rejects(extractCvText(oversizedDocument, '.docx'), /too large to analyze/)
})

test('rejects unsupported and invalid PDF inputs', async () => {
  await assert.rejects(extractCvText(Buffer.from('document'), '.pdf'), /valid PDF/)
  await assert.rejects(extractCvText(Buffer.from('document'), '.unknown'), /Choose a PDF, DOC/)
})
