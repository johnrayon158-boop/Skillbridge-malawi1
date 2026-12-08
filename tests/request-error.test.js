import assert from 'node:assert/strict'
import test from 'node:test'
import { classifyRequestError, createDebugReference, getSafeErrorMetadata } from '../src/utils/requestError.js'

test('classifies connection failures without exposing the underlying error text', () => {
  const error = new TypeError('Failed to fetch https://private-api.example/secret')
  const presentation = classifyRequestError(error)

  assert.equal(presentation.category, 'network')
  assert.match(presentation.message, /internet connection/)
  assert.doesNotMatch(presentation.message, /private-api|secret/)
})

test('distinguishes authentication and permission failures', () => {
  assert.equal(classifyRequestError(Object.assign(new Error('request failed'), { status: 401 })).category, 'authentication')
  assert.equal(classifyRequestError(Object.assign(new Error('request failed'), { code: '42501' })).category, 'permission')
})

test('provides a safe AI outage message and a debug reference', () => {
  const presentation = classifyRequestError(new Error('Gemini returned private provider details'))
  const referenceId = createDebugReference()
  const metadata = getSafeErrorMetadata(new Error('private response body'), 'service', referenceId)

  assert.equal(presentation.category, 'ai')
  assert.doesNotMatch(presentation.message, /private provider/)
  assert.match(referenceId, /^SB-/)
  assert.equal(metadata.referenceId, referenceId)
  assert.equal(Object.hasOwn(metadata, 'message'), false)
})

test('uses a safe fallback for server failures and marks AI outages by status', () => {
  const serverError = classifyRequestError(new Error('database connection string and query details'), {
    fallback: 'Dashboard data could not be loaded.',
  })
  const aiError = classifyRequestError(Object.assign(new Error('upstream response body'), {
    code: 'AI_UNAVAILABLE',
    status: 503,
  }))

  assert.equal(serverError.message, 'Dashboard data could not be loaded.')
  assert.doesNotMatch(serverError.message, /connection string|query details/)
  assert.equal(aiError.category, 'ai')
})

test('identifies non-JSON deployment responses and preserves their HTTP status', () => {
  const error = Object.assign(new Error('The API returned a page.'), {
    code: 'API_NON_JSON_RESPONSE',
    status: 503,
  })
  const presentation = classifyRequestError(error)
  const metadata = getSafeErrorMetadata(error, presentation.category, 'SB-TEST-REFERENCE')

  assert.equal(presentation.title, 'Deployment response problem')
  assert.match(presentation.message, /Vercel returned a web page/)
  assert.equal(metadata.status, 503)
  assert.equal(metadata.code, 'API_NON_JSON_RESPONSE')
})

test('identifies an invalid deployed API base instead of reporting a Gemini outage', () => {
  const error = Object.assign(new Error('Set VITE_API_BASE_URL to the deployed API URL.'), {
    code: 'API_CONFIGURATION_ERROR',
  })
  const presentation = classifyRequestError(error, { kind: 'ai' })

  assert.equal(presentation.category, 'configuration')
  assert.equal(presentation.title, 'Career Assistant is not connected')
  assert.match(presentation.message, /administrator must update/)
})

test('shows the API reason for CV-analysis client errors instead of a generic AI outage', () => {
  const error = Object.assign(new Error('We could not extract enough text from this CV.'), {
    status: 400,
  })
  const presentation = classifyRequestError(error, { kind: 'cv-analysis' })

  assert.equal(presentation.title, 'CV analysis request was rejected')
  assert.equal(presentation.message, error.message)
})
