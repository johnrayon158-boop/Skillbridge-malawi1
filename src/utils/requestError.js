function getErrorDetails(error) {
  const source = error && typeof error === 'object' ? error : null
  const message = typeof error === 'string' ? error : String(source?.message || '')
  const rawStatus = source?.status ?? source?.statusCode
  return {
    code: String(source?.code || ''),
    name: String(source?.name || ''),
    message,
    status: rawStatus === undefined || rawStatus === null ? null : Number(rawStatus),
  }
}

export function classifyRequestError(error, { fallback = 'We could not load this information. Please try again.', kind } = {}) {
  const { code, name, message, status } = getErrorDetails(error)
  const details = `${code} ${name} ${message}`.toLowerCase()

  if ([401, 419].includes(status) || /pgrst301|jwt expired|session (has )?expired|authsessionmissing|not authenticated|unauthorized/.test(details)) {
    return {
      category: 'authentication',
      title: 'Your session needs attention',
      message: 'Your session may have expired. Sign in again, then retry.',
    }
  }

  if (status === 403 || code === '42501' || /permission denied|row-level security|insufficient privilege|forbidden|not authorized/.test(details)) {
    return {
      category: 'permission',
      title: 'You do not have access to this information',
      message: 'Check that you are using the right account. If you believe this is a mistake, contact support.',
    }
  }

  if (code === 'AI_RATE_LIMIT') {
    return {
      category: 'ai',
      title: 'The assistant is busy',
      message: 'Please wait a moment, then try sending your message again.',
    }
  }

  if (code === 'AI_TIMEOUT') {
    return {
      category: 'ai',
      title: 'The assistant took too long to respond',
      message: 'Your message is still available in this chat. Please try again shortly.',
    }
  }

  if (name === 'TypeError' || status === 0 || /pgrst00[0-9]|failed to fetch|network error|network unavailable|connection (refused|reset|failed|lost|timed? out|problem)|cannot reach|econn|timed? out|load failed|offline|fetcherror/.test(details)) {
    return {
      category: 'network',
      title: 'Connection problem',
      message: 'SkillBridge could not be reached. Check your internet connection and try again.',
    }
  }

  if (code === 'API_NON_JSON_RESPONSE') {
    return {
      category: 'service',
      title: 'Deployment response problem',
      message: 'Vercel returned a web page instead of an API reply. Check the deployed API route or function status.',
    }
  }

  if (code === 'API_CONFIGURATION_ERROR') {
    return {
      category: 'configuration',
      title: 'Career Assistant is not connected',
      message: 'The site has an invalid API address. The site administrator must update its Vercel API URL settings and redeploy.',
    }
  }

  if (kind === 'cv-analysis' && status !== null && status >= 400) {
    return {
      category: 'service',
      title: status === 400 ? 'CV analysis request was rejected' : 'CV analysis could not be completed',
      message: message || fallback,
    }
  }

  if (kind === 'ai' || /^AI_/.test(code) || /ai service|ai_unavailable|ai_invalid_response|gemini|model unavailable|temporarily unavailable|unable to get an answer/.test(details)) {
    return {
      category: 'ai',
      title: 'AI service temporarily unavailable',
      message: 'Please try again shortly. Your saved information has not been changed.',
    }
  }

  return {
    category: 'service',
    title: 'Something went wrong',
    message: fallback,
  }
}

export function createDebugReference() {
  const randomPart = globalThis.crypto?.randomUUID?.().slice(0, 8)
    || Math.random().toString(36).slice(2, 10)
  return `SB-${Date.now().toString(36).toUpperCase()}-${randomPart.toUpperCase()}`
}

export function getSafeErrorMetadata(error, category, referenceId) {
  const { code, name, status } = getErrorDetails(error)
  return { referenceId, category, name: name || (typeof error === 'string' ? 'Error' : 'UnknownError'), code, status }
}
