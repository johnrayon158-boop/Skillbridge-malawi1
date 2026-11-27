export async function requestWithSessionRefresh({ getToken, refreshToken, request }) {
  const token = await getToken()
  const response = await request(token)
  if (response.status !== 401) return response

  const refreshedToken = await refreshToken()
  return refreshedToken ? request(refreshedToken) : response
}
