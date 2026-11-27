import { extractGeminiResponse, parseGeminiJson } from './responseSchemas.js'

export const DEFAULT_GEMINI_REQUEST_TIMEOUT_MS = 25000
export const MAX_GEMINI_REQUEST_TIMEOUT_MS = 30000
export const MIN_GEMINI_REQUEST_TIMEOUT_MS = 5000

export const MAX_GEMINI_TRANSIENT_RETRIES = 2
const RETRY_BASE_DELAY_MS = 250
const RETRY_MAX_DELAY_MS = 1500

function getProviderErrorCode(payload) {
  const value = payload?.error?.status ?? payload?.error?.code
  const code = typeof value === 'string' ? value : ''
  return /^[A-Za-z0-9_.-]{1,60}$/.test(code) ? code : null
}

function getRetryAfterMs(response) {
  const header = response.headers?.get?.('retry-after')
  if (!header) return null

  const seconds = Number(header)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)

  const date = Date.parse(header)
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null
}

function getRetryDelayMs(response, retryCount) {
  const retryAfterMs = getRetryAfterMs(response)
  if (retryAfterMs !== null) {
    return retryAfterMs <= RETRY_MAX_DELAY_MS ? retryAfterMs : null
  }
  return Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * (2 ** retryCount))
}

function waitForRetry(delayMs, signal) {
  if (signal?.aborted) return Promise.resolve(false)
  if (delayMs <= 0) return Promise.resolve(true)

  return new Promise((resolve) => {
    let timer
    const finish = (completed) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', handleAbort)
      resolve(completed)
    }
    const handleAbort = () => finish(false)
    timer = setTimeout(() => finish(true), delayMs)
    signal?.addEventListener('abort', handleAbort, { once: true })
    if (signal?.aborted) finish(false)
  })
}

export function parseGeminiRequestTimeout(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_GEMINI_REQUEST_TIMEOUT_MS
  const timeoutMs = Number(value)
  return Number.isInteger(timeoutMs)
    && timeoutMs >= MIN_GEMINI_REQUEST_TIMEOUT_MS
    && timeoutMs <= MAX_GEMINI_REQUEST_TIMEOUT_MS
    ? timeoutMs
    : null
}

export function classifyGeminiProviderError(status, providerCode = '') {
  const code = providerCode.toLowerCase()
  if (status === 401 || /authentication|unauthenticated/.test(code)) return 'provider_authentication'
  if (status === 403 || /permission_denied|permissiondenied/.test(code)) return 'provider_permission'
  if (status === 429) return 'provider_rate_limit'
  if (status === 402 || /quota|resource_exhausted/.test(code)) return 'provider_quota'
  if (/rate_limit|too_many_requests/.test(code)) return 'provider_rate_limit'
  if (status === 404 || /model_not_found|not_found/.test(code)) return 'model_not_found'
  if ([408, 504].includes(status) || /deadline_exceeded|timeout/.test(code)) return 'timeout'
  if (status >= 500 || /service_unavailable|unavailable/.test(code)) return 'provider_unavailable'
  return 'provider_error'
}

export function shouldTryNextGeminiModel(result) {
  return ['model_not_found', 'timeout', 'network_error', 'provider_unavailable'].includes(result.reason)
}

export async function requestGeminiJson({
  prompt,
  send,
  validate,
  deadlineAt,
  timeoutMs = DEFAULT_GEMINI_REQUEST_TIMEOUT_MS,
  maxRetries = 0,
  signal,
  onRetry,
}) {
  let currentPrompt = prompt
  let failureReason = 'empty_response'
  let lastMetadata = { model: null, responseId: null, httpStatus: null, providerErrorCode: null }
  let attempts = 0
  let retryCount = 0
  const retryLimit = Number.isInteger(maxRetries)
    ? Math.max(0, Math.min(MAX_GEMINI_TRANSIENT_RETRIES, maxRetries))
    : 0
  let schemaRetryCount = 0
  const startedAt = Date.now()
  const result = (value) => ({
    ...value,
    attempts,
    retryCount,
    durationMs: Date.now() - startedAt,
  })
  const retryTransient = async ({ reason, httpStatus, providerErrorCode, delayMs }) => {
    if (retryCount >= retryLimit) return false
    const retryDelayMs = delayMs ?? Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * (2 ** retryCount))
    if (deadlineAt !== undefined && Date.now() + retryDelayMs >= deadlineAt) return false
    if (!await waitForRetry(retryDelayMs, signal)) return signal?.aborted ? 'cancelled' : false
    retryCount += 1
    currentPrompt = prompt
    onRetry?.({
      attempt: attempts,
      delayMs: retryDelayMs,
      reason,
      httpStatus,
      providerErrorCode,
    })
    return true
  }

  while (true) {
    if (signal?.aborted) {
      return result({ value: null, status: 'unavailable', reason: 'cancelled', ...lastMetadata })
    }

    const configuredTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(timeoutMs, MAX_GEMINI_REQUEST_TIMEOUT_MS)
      : DEFAULT_GEMINI_REQUEST_TIMEOUT_MS
    const remainingMs = deadlineAt === undefined ? MAX_GEMINI_REQUEST_TIMEOUT_MS : deadlineAt - Date.now()
    const attemptTimeoutMs = Math.min(configuredTimeoutMs, MAX_GEMINI_REQUEST_TIMEOUT_MS, remainingMs)
    if (attemptTimeoutMs <= 0) {
      return result({ value: null, status: 'unavailable', reason: 'timeout', ...lastMetadata })
    }

    const attemptSignal = AbortSignal.timeout(attemptTimeoutMs)
    const requestSignal = signal ? AbortSignal.any([signal, attemptSignal]) : attemptSignal
    attempts += 1

    let response
    try {
      response = await send(currentPrompt, { timeoutMs: attemptTimeoutMs, signal: requestSignal })
    } catch (error) {
      const errorDetails = `${error?.name || ''} ${error?.code || ''}`
      const reason = signal?.aborted
        ? 'cancelled'
        : /timeout|abort|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT/i.test(errorDetails) ? 'timeout' : 'network_error'
      if (reason === 'cancelled') {
        return result({ value: null, status: 'unavailable', reason, ...lastMetadata })
      }

      const retry = reason === 'cancelled'
        ? false
        : await retryTransient({ reason, httpStatus: null })
      if (retry === true) continue
      if (retry === 'cancelled' || signal?.aborted) {
        return result({ value: null, status: 'unavailable', reason: 'cancelled', ...lastMetadata })
      }
      return result({ value: null, status: 'unavailable', reason, ...lastMetadata })
    }

    let payload = null
    try {
      payload = await response.json()
    } catch (error) {
      lastMetadata = {
        model: null,
        responseId: response.headers?.get?.('x-goog-request-id') || null,
        httpStatus: response.status,
        providerErrorCode: null,
      }
      if (signal?.aborted || requestSignal.aborted && !attemptSignal.aborted) {
        return result({ value: null, status: 'unavailable', reason: 'cancelled', ...lastMetadata })
      }
      if (attemptSignal.aborted) {
        const retry = await retryTransient({ reason: 'timeout', httpStatus: response.status })
        if (retry === true) continue
        if (retry === 'cancelled') {
          return result({ value: null, status: 'unavailable', reason: 'cancelled', ...lastMetadata })
        }
        return result({ value: null, status: 'unavailable', reason: 'timeout', ...lastMetadata })
      }
      if (!(error instanceof SyntaxError)) {
        const retry = await retryTransient({ reason: 'network_error', httpStatus: response.status })
        if (retry === true) continue
        if (retry === 'cancelled') {
          return result({ value: null, status: 'unavailable', reason: 'cancelled', ...lastMetadata })
        }
        return result({ value: null, status: 'unavailable', reason: 'network_error', ...lastMetadata })
      }
      failureReason = 'invalid_provider_json'
    }

    const extracted = extractGeminiResponse(payload)
    lastMetadata = {
      model: extracted.model,
      responseId: extracted.responseId || response.headers?.get?.('x-goog-request-id') || null,
      httpStatus: response.status,
      providerErrorCode: getProviderErrorCode(payload),
    }

    if (!response.ok) {
      const reason = classifyGeminiProviderError(response.status, lastMetadata.providerErrorCode || '')
      const retryable = ['timeout', 'provider_rate_limit', 'provider_unavailable'].includes(reason)
      const delayMs = retryable ? getRetryDelayMs(response, retryCount) : null
      if (retryable && delayMs !== null) {
        const retry = await retryTransient({
          reason,
          httpStatus: response.status,
          providerErrorCode: lastMetadata.providerErrorCode,
          delayMs,
        })
        if (retry === true) continue
        if (retry === 'cancelled') {
          return result({ value: null, status: 'unavailable', reason: 'cancelled', ...lastMetadata })
        }
      }
      return result({
        value: null,
        status: 'unavailable',
        reason,
        retryAfterMs: getRetryAfterMs(response),
        ...lastMetadata,
      })
    }

    if (payload) {
      const parsed = parseGeminiJson(extracted.text)
      const normalized = parsed ? validate(parsed) : null
      if (normalized) {
        return result({
          value: normalized,
          status: 'ok',
          reason: null,
          sources: extracted.sources,
          ...lastMetadata,
        })
      }
      failureReason = parsed ? 'invalid_schema' : (extracted.text ? 'invalid_json' : 'empty_response')
    }

    if (schemaRetryCount === 0 && !signal?.aborted) {
      currentPrompt = `${prompt}\n\nCorrection: Return one complete valid JSON object that exactly follows the original response schema. Do not include markdown, comments, or text outside the JSON object.`
      schemaRetryCount += 1
      continue
    }

    return result({ value: null, status: 'invalid', reason: failureReason, ...lastMetadata })
  }
}
