import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildDeterministicCvAnalysis,
  extractGeminiResponse,
  normalizeCareerRecommendations,
  normalizeConversationDetail,
  normalizeConversationList,
  normalizeCvAnalysis,
  normalizeCvHistory,
  normalizeJobMatches,
  normalizeLearningRecommendations,
  normalizeSkillGaps,
  parseGeminiJson,
} from '../server/services/ai/responseSchemas.js'
import {
  classifyGeminiProviderError,
  DEFAULT_GEMINI_REQUEST_TIMEOUT_MS,
  MAX_GEMINI_TRANSIENT_RETRIES,
  parseGeminiRequestTimeout,
  requestGeminiJson,
  shouldTryNextGeminiModel,
} from '../server/services/ai/geminiJson.js'
import { buildCareerChatPrompt } from '../server/services/ai/careerChatPrompt.js'
import { createAiRouteHandlers } from '../server/services/ai/aiRouteHandlers.js'
import {
  calculateSkillGaps,
} from '../server/services/ai/aiScoringService.js'
import { createCareerRecommendationHandler } from '../server/services/ai/careerRecommendationHandler.js'
import { requestWithSessionRefresh } from '../src/utils/sessionRequest.js'

const jsonResponse = (payload, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  json: async () => payload,
})

const candidateResponse = (text) => ({
  responseId: 'response-123',
  modelVersion: 'gemini-test',
  candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }],
})

test('parses Gemini generateContent JSON and Interactions text with citations', () => {
  const generated = extractGeminiResponse(candidateResponse('```json\n{"message":"Hello","actions":[],"sources":[]}\n```'))
  assert.equal(parseGeminiJson(generated.text).message, 'Hello')
  assert.equal(generated.responseId, 'response-123')
  assert.equal(generated.model, 'gemini-test')

  const interaction = extractGeminiResponse({
    id: 'interaction-1',
    steps: [{
      type: 'model_output',
      content: [{
        type: 'text',
        text: '{"message":"Found a listing","actions":[],"sources":[]}',
        annotations: [{ type: 'url_citation', title: 'Source', url: 'https://example.com/job' }],
      }],
    }],
  })
  assert.equal(parseGeminiJson(interaction.text).message, 'Found a listing')
  assert.deepEqual(interaction.sources, [{ title: 'Source', url: 'https://example.com/job' }])
})

test('retries one malformed response with a correction prompt and validates the corrected schema', async () => {
  const prompts = []
  const result = await requestGeminiJson({
    prompt: 'Return a chat response.',
    validate: (value) => typeof value.message === 'string' ? { message: value.message } : null,
    send: async (prompt) => {
      prompts.push(prompt)
      return jsonResponse(candidateResponse(prompts.length === 1 ? 'not JSON' : '{"message":"Corrected"}'))
    },
  })

  assert.equal(prompts.length, 2)
  assert.match(prompts[1], /Correction:/)
  assert.deepEqual(result.value, { message: 'Corrected' })
  assert.equal(result.status, 'ok')
})

test('returns a safe invalid/unavailable status without exposing provider bodies', async () => {
  let calls = 0
  const invalid = await requestGeminiJson({
    prompt: 'Return JSON.',
    validate: () => null,
    send: async () => {
      calls += 1
      return jsonResponse(candidateResponse('invalid'))
    },
  })
  assert.equal(calls, 2)
  assert.equal(invalid.status, 'invalid')
  assert.equal(invalid.reason, 'invalid_json')

  calls = 0
  const unavailable = await requestGeminiJson({
    prompt: 'Return JSON.',
    validate: () => null,
    send: async () => {
      calls += 1
      return jsonResponse({ error: { status: 'UNAVAILABLE', message: 'private provider detail' } }, 503)
    },
  })
  assert.equal(calls, 1)
  assert.equal(unavailable.status, 'unavailable')
  assert.equal(unavailable.reason, 'provider_unavailable')
  assert.equal(unavailable.providerErrorCode, 'UNAVAILABLE')
  assert.equal(Object.hasOwn(unavailable, 'error'), false)
  assert.doesNotMatch(JSON.stringify(unavailable), /private provider detail/)
})

test('classifies Gemini authentication, permission, quota, and transient errors without exposing messages', async () => {
  const cases = [
    [401, 'UNAUTHENTICATED', 'provider_authentication'],
    [403, 'PERMISSION_DENIED', 'provider_permission'],
    [429, 'RESOURCE_EXHAUSTED', 'provider_rate_limit'],
    [402, 'RESOURCE_EXHAUSTED', 'provider_quota'],
    [429, 'RATE_LIMIT_EXCEEDED', 'provider_rate_limit'],
    [404, 'MODEL_NOT_FOUND', 'model_not_found'],
    [503, 'UNAVAILABLE', 'provider_unavailable'],
  ]

  for (const [status, code, reason] of cases) {
    assert.equal(classifyGeminiProviderError(status, code), reason)
    const result = await requestGeminiJson({
      prompt: 'Return JSON.',
      validate: () => null,
      send: async () => jsonResponse({ error: { status: code, message: 'sensitive detail' } }, status),
    })
    assert.equal(result.reason, reason)
    assert.equal(result.providerErrorCode, code)
    assert.doesNotMatch(JSON.stringify(result), /sensitive detail/)
  }
})

test('tries another Gemini model after transient transport failures but not permanent errors', () => {
  assert.equal(shouldTryNextGeminiModel({ httpStatus: null, reason: 'timeout' }), true)
  assert.equal(shouldTryNextGeminiModel({ httpStatus: null, reason: 'network_error' }), true)
  assert.equal(shouldTryNextGeminiModel({ httpStatus: 404, reason: 'model_not_found' }), true)
  assert.equal(shouldTryNextGeminiModel({ httpStatus: 503, reason: 'provider_unavailable' }), true)
  assert.equal(shouldTryNextGeminiModel({ httpStatus: 503, reason: 'provider_quota' }), false)
  assert.equal(shouldTryNextGeminiModel({ httpStatus: 401, reason: 'provider_authentication' }), false)
  assert.equal(shouldTryNextGeminiModel({ httpStatus: 429, reason: 'provider_quota' }), false)
})

test('refreshes an expired session once after an API 401 and retries with the new token', async () => {
  const tokens = []
  let refreshCount = 0
  const response = await requestWithSessionRefresh({
    getToken: async () => 'expired-token',
    refreshToken: async () => {
      refreshCount += 1
      return 'fresh-token'
    },
    request: async (token) => {
      tokens.push(token)
      return { status: token === 'expired-token' ? 401 : 200 }
    },
  })

  assert.equal(response.status, 200)
  assert.deepEqual(tokens, ['expired-token', 'fresh-token'])
  assert.equal(refreshCount, 1)
})

test('does not refresh or retry successful API requests', async () => {
  let refreshCount = 0
  let requestCount = 0
  const response = await requestWithSessionRefresh({
    getToken: async () => 'current-token',
    refreshToken: async () => {
      refreshCount += 1
      return 'fresh-token'
    },
    request: async () => {
      requestCount += 1
      return { status: 200 }
    },
  })

  assert.equal(response.status, 200)
  assert.equal(requestCount, 1)
  assert.equal(refreshCount, 0)
})

test('preserves the original 401 if session refresh fails', async () => {
  let requestCount = 0
  const unauthorized = { status: 401 }
  const response = await requestWithSessionRefresh({
    getToken: async () => 'expired-token',
    refreshToken: async () => null,
    request: async () => {
      requestCount += 1
      return unauthorized
    },
  })

  assert.equal(response, unauthorized)
  assert.equal(requestCount, 1)
})

test('classifies network timeouts separately from other transport failures', async () => {
  const timeout = await requestGeminiJson({
    prompt: 'Return JSON.',
    validate: () => null,
    send: async () => { throw Object.assign(new Error('private request details'), { name: 'TimeoutError' }) },
  })
  const network = await requestGeminiJson({
    prompt: 'Return JSON.',
    validate: () => null,
    send: async () => { throw Object.assign(new Error('private request details'), { code: 'ECONNRESET' }) },
  })
  assert.equal(timeout.reason, 'timeout')
  assert.equal(network.reason, 'network_error')
  assert.doesNotMatch(JSON.stringify(timeout), /private request details/)
})

test('bounds Gemini retries to the remaining chat-generation deadline', async () => {
  let sendCount = 0
  const expired = await requestGeminiJson({
    prompt: 'Return JSON.',
    deadlineAt: Date.now() - 1,
    validate: () => null,
    send: async () => {
      sendCount += 1
      return jsonResponse({})
    },
  })

  assert.equal(expired.status, 'unavailable')
  assert.equal(expired.reason, 'timeout')
  assert.equal(sendCount, 0)

  let timeoutMs
  await requestGeminiJson({
    prompt: 'Return JSON.',
    deadlineAt: Date.now() + 5000,
    validate: () => null,
    send: async (_prompt, options) => {
      timeoutMs = options.timeoutMs
      return jsonResponse({ error: { status: 'UNAVAILABLE' } }, 503)
    },
  })
  assert.ok(timeoutMs > 0 && timeoutMs <= 5000)

  await requestGeminiJson({
    prompt: 'Return JSON.',
    deadlineAt: Date.now() + 40000,
    validate: () => null,
    send: async (_prompt, options) => {
      timeoutMs = options.timeoutMs
      return jsonResponse({ error: { status: 'UNAVAILABLE' } }, 503)
    },
  })
  assert.equal(timeoutMs, DEFAULT_GEMINI_REQUEST_TIMEOUT_MS)
})

test('bounds configurable Gemini timeouts to the supported range', () => {
  assert.equal(parseGeminiRequestTimeout(undefined), DEFAULT_GEMINI_REQUEST_TIMEOUT_MS)
  assert.equal(parseGeminiRequestTimeout('30000'), 30000)
  assert.equal(parseGeminiRequestTimeout('4999'), null)
  assert.equal(parseGeminiRequestTimeout('30001'), null)
  assert.equal(parseGeminiRequestTimeout('invalid'), null)
})

test('retries transient transport failures with bounded exponential backoff', async () => {
  const retryDelays = []
  let calls = 0
  const result = await requestGeminiJson({
    prompt: 'Return JSON.',
    maxRetries: MAX_GEMINI_TRANSIENT_RETRIES,
    validate: (value) => typeof value.message === 'string' ? value : null,
    onRetry: ({ delayMs }) => retryDelays.push(delayMs),
    send: async () => {
      calls += 1
      if (calls < 3) throw new TypeError('temporary network failure')
      return jsonResponse(candidateResponse('{"message":"Recovered"}'))
    },
  })

  assert.equal(result.status, 'ok')
  assert.equal(result.retryCount, 2)
  assert.equal(calls, 3)
  assert.deepEqual(retryDelays, [250, 500])
})

test('does not retry invalid credentials or ignore a long Retry-After', async () => {
  let calls = 0
  const unauthorized = await requestGeminiJson({
    prompt: 'Return JSON.',
    maxRetries: 2,
    validate: () => null,
    send: async () => {
      calls += 1
      return jsonResponse({ error: { status: 'UNAUTHENTICATED' } }, 401)
    },
  })
  assert.equal(unauthorized.reason, 'provider_authentication')
  assert.equal(calls, 1)

  calls = 0
  const rateLimited = await requestGeminiJson({
    prompt: 'Return JSON.',
    maxRetries: 2,
    validate: () => null,
    send: async () => {
      calls += 1
      return {
        ...jsonResponse({ error: { status: 'RATE_LIMIT_EXCEEDED' } }, 429),
        headers: { get: (name) => name === 'retry-after' ? '2' : null },
      }
    },
  })
  assert.equal(rateLimited.reason, 'provider_rate_limit')
  assert.equal(rateLimited.retryAfterMs, 2000)
  assert.equal(calls, 1)
})

test('retries temporary Gemini 429 responses only within the configured retry budget', async () => {
  const retryDelays = []
  let calls = 0
  const result = await requestGeminiJson({
    prompt: 'Return JSON.',
    maxRetries: 2,
    validate: (value) => typeof value.message === 'string' ? value : null,
    onRetry: ({ delayMs, reason }) => {
      retryDelays.push({ delayMs, reason })
    },
    send: async () => {
      calls += 1
      if (calls < 3) return jsonResponse({ error: { status: 'RESOURCE_EXHAUSTED' } }, 429)
      return jsonResponse(candidateResponse('{"message":"Recovered"}'))
    },
  })

  assert.equal(result.status, 'ok')
  assert.equal(result.retryCount, 2)
  assert.equal(calls, 3)
  assert.deepEqual(retryDelays, [
    { delayMs: 250, reason: 'provider_rate_limit' },
    { delayMs: 500, reason: 'provider_rate_limit' },
  ])
})

test('cancels a transient retry during backoff and retries network failure while reading the body', async () => {
  const controller = new AbortController()
  let calls = 0
  const pending = requestGeminiJson({
    prompt: 'Return JSON.',
    maxRetries: 2,
    signal: controller.signal,
    validate: () => null,
    send: async () => {
      calls += 1
      throw new TypeError('temporary network failure')
    },
  })
  setTimeout(() => controller.abort(), 10)
  const cancelled = await pending
  assert.equal(cancelled.reason, 'cancelled')
  assert.equal(calls, 1)

  calls = 0
  const recovered = await requestGeminiJson({
    prompt: 'Return JSON.',
    maxRetries: 1,
    validate: (value) => typeof value.message === 'string' ? value : null,
    send: async () => {
      calls += 1
      if (calls === 1) {
        return {
          ...jsonResponse({}),
          json: async () => { throw Object.assign(new Error('body interrupted'), { code: 'ECONNRESET' }) },
        }
      }
      return jsonResponse(candidateResponse('{"message":"Recovered"}'))
    },
  })
  assert.equal(recovered.status, 'ok')
  assert.equal(calls, 2)
})

test('aborts a slow Gemini attempt and keeps concurrent retry budgets independent', async () => {
  const keepAlive = setTimeout(() => {}, 100)
  let slow
  try {
    slow = await requestGeminiJson({
      prompt: 'Return JSON.',
      timeoutMs: 20,
      validate: () => null,
      send: async (_prompt, { signal }) => new Promise((_resolve, reject) => {
        const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) abort()
      }),
    })
  } finally {
    clearTimeout(keepAlive)
  }
  assert.equal(slow.reason, 'timeout')
  assert.equal(slow.attempts, 1)

  const requestCalls = [0, 0]
  const concurrent = await Promise.all(requestCalls.map(async (_value, index) => requestGeminiJson({
    prompt: `Request ${index}`,
    maxRetries: 1,
    validate: (value) => typeof value.message === 'string' ? value : null,
    send: async () => {
      requestCalls[index] += 1
      if (requestCalls[index] === 1) throw new TypeError('temporary network failure')
      return jsonResponse(candidateResponse(`{"message":"Recovered ${index}"}`))
    },
  })))
  assert.deepEqual(requestCalls, [2, 2])
  assert.deepEqual(concurrent.map((result) => result.retryCount), [1, 1])
  assert.deepEqual(concurrent.map((result) => result.status), ['ok', 'ok'])
})

test('keeps Career Assistant prompts compact and excludes unrelated profile data', () => {
  const prompt = buildCareerChatPrompt({
    question: 'What should I learn next?',
    summary: {
      profile: { target_role: 'Developer', country: 'Malawi', email: 'private@example.test' },
      currentSkills: Array.from({ length: 12 }, (_, index) => `Skill ${index}`),
      strongSkills: ['Programming'],
      missingSkills: ['Testing'],
      relatedJobs: [{ title: 'Developer role' }],
    },
    conversationHistory: Array.from({ length: 7 }, (_, index) => ({
      sender: index % 2 ? 'assistant' : 'user',
      message: `History ${index} ${'x'.repeat(1200)}`,
    })),
  })

  assert.doesNotMatch(prompt, /private@example\.test/)
  assert.doesNotMatch(prompt, /Skill 11/)
  assert.doesNotMatch(prompt, /History 0/)
  assert.match(prompt, /History 6/)
  assert.ok(prompt.length < 7000)
})

test('normalizes deterministic AI feature schemas and rejects malformed results', () => {
  assert.ok(normalizeCareerRecommendations({
    recommendations: [{ career_id: 'career-1', title: 'Analyst', overall_score: 72 }],
  }))
  assert.equal(normalizeCareerRecommendations({ recommendations: [{ career_id: 'career-1', title: 'Analyst', overall_score: 'high' }] }), null)

  assert.ok(normalizeLearningRecommendations({ recommendations: [{ skill: 'SQL', reason: 'Practice' }] }))
  assert.equal(normalizeLearningRecommendations({ recommendations: [{ skill: 'SQL' }] }), null)

  assert.ok(normalizeJobMatches({ matches: [{ job_id: 'job-1', match_score: 80 }] }))
  assert.equal(normalizeJobMatches({ matches: [{ job_id: 'job-1', match_score: 120 }] }), null)

  assert.ok(normalizeSkillGaps({ gaps: [{ name: 'SQL' }] }))
  assert.equal(normalizeSkillGaps({ gaps: [{ skill: 'SQL' }] }), null)
})

test('My Career, learning, and jobs recompute deterministic results when injected scorers return malformed data', async () => {
  const responses = []
  const requiredCareer = {
    id: 'career-1',
    title: 'Data Analyst',
    career_skills: [{ skills: { name: 'SQL' }, required_level: 'advanced' }],
  }
  const studentData = {
    profile: { role: 'student', student_profiles: [] },
    skills: [{ name: 'SQL', level: 'intermediate' }],
    resources: [],
    assessments: [],
    projects: [],
    certificates: [],
    employment: [],
    education: [],
  }
  const handlers = createAiRouteHandlers({
    authenticate: async () => ({ id: 'student-1' }),
    getProfile: async () => ({ id: 'student-1', role: 'student' }),
    loadStudentData: async () => studentData,
    loadCareer: async () => requiredCareer,
    loadJob: async () => null,
    loadJobs: async () => [{
      id: 'job-1',
      title: 'Analyst',
      status: 'published',
      job_skills: [{ skills: { name: 'SQL' }, required_level: 'advanced' }],
    }],
    saveJobMatches: async () => {},
    loadOwnedApplication: async () => null,
    saveRecommendationFeedback: async () => ({}),
    getJsonBody: async (req) => req.body,
    sendJson: (_res, status, payload) => responses.push({ status, payload }),
    errorResponse: (error, statusCode) => ({ ok: false, error, statusCode }),
    scoring: {
      calculateSkillGaps,
      calculateLearningRecommendations: () => ({ recommendations: [{ broken: true }] }),
      calculateJobMatches: () => ({ matches: [{ job_id: 'job-1', match_score: 'invalid' }] }),
    },
  })

  await handlers['POST /api/ai/learning-recommendations']({ body: { targetCareerId: 'career-1' } }, {})
  const learning = responses.pop()
  assert.equal(learning.status, 200)
  assert.equal(learning.payload.data.recommendations[0].skill, 'SQL')

  await handlers['POST /api/ai/job-match']({ body: {} }, {})
  const jobs = responses.pop()
  assert.equal(jobs.status, 200)
  assert.equal(jobs.payload.data.matches[0].job_id, 'job-1')

  let careerResponse
  const careerHandler = createCareerRecommendationHandler({
    authenticate: async () => ({ id: 'student-1' }),
    loadData: async () => ({ profile: { role: 'student' }, careers: [] }),
    saveRecommendations: async () => {},
    sendJson: (_res, status, payload) => { careerResponse = { status, payload } },
    errorResponse: (error, statusCode) => ({ ok: false, error, statusCode }),
    scoreRecommendations: () => ({ recommendations: [{ malformed: true }] }),
  })
  await careerHandler({}, {})
  assert.equal(careerResponse.status, 200)
  assert.deepEqual(careerResponse.payload.data.recommendations, [])
})

test('builds deterministic CV guidance and safely repairs malformed history', () => {
  const deterministic = {
    score: 60,
    basis: {
      missingSkills: ['SQL'],
      matchedSkills: ['Excel'],
      sections: { skills: true, education: true, experience: false },
    },
  }
  const fallback = buildDeterministicCvAnalysis(deterministic)
  assert.match(fallback.summary, /60% deterministic/)
  assert.deepEqual(fallback.missingSkills, ['SQL'])
  assert.ok(normalizeCvAnalysis(fallback))

  assert.deepEqual(normalizeConversationList([null, {}, { id: 'conversation-1' }]).map((item) => item.id), ['conversation-1'])
  const detail = normalizeConversationDetail({
    conversation: { id: 'conversation-1' },
    messages: [
      { id: 'message-1', sender: 'assistant', message: 'Hello', metadata: { actions: [{ label: 'Go', to: 'https://bad.example' }] } },
      { id: 'broken', sender: 'system', message: 'Ignore me' },
    ],
  })
  assert.equal(detail.messages.length, 1)
  assert.deepEqual(detail.messages[0].metadata.actions, [])

  const history = normalizeCvHistory({
    documents: [
      null,
      { id: 'document-1', original_filename: 'cv.pdf', mime_type: 'application/pdf' },
      { id: 'document-2', original_filename: 'cv.doc', mime_type: 'application/msword' },
      { id: 'document-3', original_filename: 'cv.png', mime_type: 'image/png' },
    ],
    analyses: [{ id: 'analysis-1', target_title: 'Analyst', compatibility_score: 55, analysis_result: { summary: null } }],
  })
  assert.equal(history.documents.length, 3)
  assert.equal(history.analyses[0].analysis_result.status, 'fallback')
  assert.equal(history.analyses[0].analysis_result.score, 55)
})
