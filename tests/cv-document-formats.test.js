import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CV_DOCUMENT_ACCEPT,
  CV_DOCUMENT_MIME_TYPES,
  getCvDocumentFormat,
} from '../src/utils/cvDocumentFormats.js'

test('recognizes supported CV document extensions and canonical MIME types', () => {
  assert.deepEqual(getCvDocumentFormat('resume.PDF', 'application/pdf'), {
    extension: '.pdf',
    mimeType: 'application/pdf',
  })
  assert.deepEqual(getCvDocumentFormat('resume.rtf', 'text/rtf'), {
    extension: '.rtf',
    mimeType: 'application/rtf',
  })
  assert.deepEqual(getCvDocumentFormat('resume.jpeg', 'image/jpeg'), {
    extension: '.jpeg',
    mimeType: 'image/jpeg',
  })
  assert.equal(getCvDocumentFormat('resume.odt', 'application/octet-stream')?.mimeType, 'application/vnd.oasis.opendocument.text')
  assert.equal(getCvDocumentFormat('resume.pdf', 'text/plain'), null)
  assert.equal(getCvDocumentFormat('resume.pages', 'application/octet-stream'), null)
})

test('publishes the accepted file picker formats and saved-history MIME types', () => {
  assert.match(CV_DOCUMENT_ACCEPT, /\.pdf/)
  assert.match(CV_DOCUMENT_ACCEPT, /\.doc/)
  assert.match(CV_DOCUMENT_ACCEPT, /\.odt/)
  assert.match(CV_DOCUMENT_ACCEPT, /\.png/)
  assert.match(CV_DOCUMENT_ACCEPT, /\.jpeg/)
  assert.equal(CV_DOCUMENT_MIME_TYPES.includes('application/rtf'), true)
  assert.equal(CV_DOCUMENT_MIME_TYPES.includes('image/jpeg'), true)
})
