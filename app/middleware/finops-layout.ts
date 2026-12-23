export default defineNuxtRouteMiddleware(() => {
  const { session } = useSession()
  if (session.value?.finops === true) setPageLayout('finops')
})
