const documentFormats = {
  '.pdf': { mimeType: 'application/pdf', acceptedMimeTypes: ['application/pdf'] },
  '.doc': { mimeType: 'application/msword', acceptedMimeTypes: ['application/msword'] },
  '.docx': {
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    acceptedMimeTypes: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  },
  '.txt': { mimeType: 'text/plain', acceptedMimeTypes: ['text/plain'] },
  '.rtf': { mimeType: 'application/rtf', acceptedMimeTypes: ['application/rtf', 'text/rtf'] },
  '.odt': {
    mimeType: 'application/vnd.oasis.opendocument.text',
    acceptedMimeTypes: ['application/vnd.oasis.opendocument.text'],
  },
  '.png': { mimeType: 'image/png', acceptedMimeTypes: ['image/png'] },
  '.jpg': { mimeType: 'image/jpeg', acceptedMimeTypes: ['image/jpeg'] },
  '.jpeg': { mimeType: 'image/jpeg', acceptedMimeTypes: ['image/jpeg'] },
}

export const CV_DOCUMENT_MIME_TYPES = Object.freeze(
  [...new Set(Object.values(documentFormats).map(({ mimeType }) => mimeType))],
)

export const CV_DOCUMENT_ACCEPT = Object.keys(documentFormats).join(',')

export function getCvDocumentFormat(filename, fileType = '') {
  if (typeof filename !== 'string') return null
  const extension = filename.slice(filename.lastIndexOf('.')).toLowerCase()
  const format = documentFormats[extension]
  if (!format) return null
  if (fileType && fileType !== 'application/octet-stream' && !format.acceptedMimeTypes.includes(fileType)) return null
  return { extension, mimeType: format.mimeType }
}
