const CHAT_ACTION_ROUTES = [
  '/student/career',
  '/student/skills/gaps',
  '/student/jobs',
  '/student/interview-prep',
  '/student/profile',
  '/student/modules',
  '/student/learning',
  '/student/applications',
  '/student/portfolio',
]

function boundedNames(value, maximum = 5) {
  return Array.isArray(value)
    ? value.filter((item) => typeof item === 'string' && item.trim()).slice(0, maximum).map((item) => item.slice(0, 100))
    : []
}

function compactChatContext(summary, needsLiveJobs) {
  const context = {
    targetCareer: typeof summary?.targetCareer === 'string' ? summary.targetCareer.slice(0, 120) : null,
    currentSkills: boundedNames(summary?.currentSkills, 8),
    strongSkills: boundedNames(summary?.strongSkills),
    missingSkills: boundedNames(summary?.missingSkills),
  }

  if (needsLiveJobs) {
    const profile = summary?.profile || {}
    context.location = [profile.district, profile.country]
      .filter((value) => typeof value === 'string' && value.trim())
      .map((value) => value.slice(0, 80))
    context.relatedJobs = (Array.isArray(summary?.relatedJobs) ? summary.relatedJobs : [])
      .filter((job) => job && typeof job.title === 'string')
      .slice(0, 3)
      .map((job) => ({
        title: job.title.slice(0, 120),
        location: typeof job.location === 'string' ? job.location.slice(0, 80) : null,
        employment_type: typeof job.employment_type === 'string' ? job.employment_type.slice(0, 60) : null,
      }))
  }

  return context
}

function compactConversationHistory(history) {
  return (Array.isArray(history) ? history : [])
    .filter((item) => (
      item
      && ['user', 'assistant'].includes(item.sender)
      && typeof item.message === 'string'
    ))
    .slice(-4)
    .map((item) => ({
      sender: item.sender,
      message: item.message.slice(0, 1000),
    }))
}

export function buildCareerChatPrompt({
  question,
  summary,
  conversationHistory = [],
  needsLiveJobs = false,
  currentDate,
}) {
  const instructions = [
    "You are SkillBridge Malawi's assistant. Answer the user's actual question clearly and concisely.",
    'Use supplied profile context only when relevant. Never invent personal facts, qualifications, job listings, or outcomes.',
    'Separate general advice from verified SkillBridge data.',
    needsLiveJobs
      ? `Search for current opportunities, prioritize Malawi unless the user specifies otherwise, and cite original URLs. Do not claim an unverified or expired posting is active. Current date: ${currentDate || new Date().toISOString().slice(0, 10)}.`
      : 'For general questions, answer normally. Suggest SkillBridge resources only when relevant.',
    `Return only JSON: {"message":"...","actions":[{"label":"...","to":"/student/career"}],"sources":[{"title":"...","url":"https://..."}]}. Use empty arrays when not relevant. Allowed action routes: ${CHAT_ACTION_ROUTES.join(', ')}.`,
  ]

  return [
    'Instructions:',
    ...instructions.map((instruction) => `- ${instruction}`),
    '',
    'User question:',
    question,
    '',
    'Relevant verified context:',
    JSON.stringify(compactChatContext(summary, needsLiveJobs)),
    '',
    'Recent conversation (oldest first):',
    JSON.stringify(compactConversationHistory(conversationHistory)),
  ].join('\n')
}
