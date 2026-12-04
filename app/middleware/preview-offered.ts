export default defineNuxtRouteMiddleware(async () => {
  const fetcher = useRequestFetch()
  try {
    const caps = await fetcher<{ preview_features_offered?: boolean }>('/api/v1/me/capabilities')
    if (caps?.preview_features_offered === true) return
  } catch {
    // why(security): fail closed to not-found when capabilities cannot be read
  }
  return abortNavigation(createError({ statusCode: 404, statusMessage: 'Page not found' }))
})
