// why(security): the route's pattern, never the address, so no project code or id is kept with a page's time.
export default defineNuxtPlugin(() => {
  const event = useRequestEvent()
  if (!event) return
  useRouter().afterEach((to) => {
    event.context.pagePattern = to.matched.at(-1)?.path
  })
})
