// why(security): true only while the error page itself is being drawn (rendered on the server or hydrated in the browser); it shows no data, and a session read there is refused again for a throttled person, turning their 429 page into a redirect. A later navigation is never covered: clearError navigates BEFORE it clears the error, so the error alone would let a signed-out person through.
export function isLoadingErrorPage(error: unknown, server: boolean, hydrating: boolean): boolean {
  return Boolean(error) && (server || hydrating)
}

export function loadingErrorPage(): boolean {
  return isLoadingErrorPage(useError().value, Boolean(import.meta.server), useNuxtApp().isHydrating === true)
}
