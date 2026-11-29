export const RESET_PASSWORD_PATH = '/reset-password'

export function parseRecoveryRedirect(hash = '', search = '', pathname = '') {
  const hashParams = new URLSearchParams(String(hash || '').replace(/^#/, ''))
  const searchParams = new URLSearchParams(String(search || '').replace(/^\?/, ''))
  const recoveryParams = [hashParams, searchParams]

  const errorCode = hashParams.get('error_code')
    || hashParams.get('error')
    || searchParams.get('error_code')
    || searchParams.get('error')
    || ''
  const hasRecoveryToken = recoveryParams.some((params) =>
    params.get('type') === 'recovery' && Boolean(params.get('access_token')),
  )
  const isResetRoute = String(pathname || '').replace(/\/+$/, '').endsWith(RESET_PASSWORD_PATH)
  const hasResetCode = isResetRoute && Boolean(searchParams.get('code'))

  return {
    isRecovery: hasRecoveryToken || hasResetCode,
    errorCode,
  }
}

export function buildResetPasswordRedirectUrl({ origin, baseUrl = '/', configuredSiteUrl = '' } = {}) {
  const currentOrigin = String(origin || '').replace(/\/+$/, '')

  if (!currentOrigin) {
    throw new Error('A site origin is required to build the password reset redirect URL.')
  }

  let basePath = `/${String(baseUrl || '/').replace(/^\/+/, '')}`.replace(/\/+$/, '')

  const configured = String(configuredSiteUrl || '').replace(/\/+$/, '')

  if (configured) {
    try {
      const configuredUrl = new URL(configured)
      const configuredPath = configuredUrl.pathname.replace(/\/+$/, '')
      const isLocalHost = ['localhost', '127.0.0.1', '[::1]'].includes(configuredUrl.hostname)

      if (configuredUrl.origin === currentOrigin || (!isLocalHost && ['http:', 'https:'].includes(configuredUrl.protocol))) {
        if (configuredPath) basePath = configuredPath
        return `${configuredUrl.origin}${basePath}${RESET_PASSWORD_PATH}`
      }
    } catch {
      // Ignore malformed configured values and fall back to the live origin.
    }
  }

  return `${currentOrigin}${basePath}${RESET_PASSWORD_PATH}`
}
