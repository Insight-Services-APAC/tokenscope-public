import { defineEventHandler, getQuery, getCookie, setCookie, deleteCookie, createError } from 'h3'
import { currentServerDeployEnv, isDemoCapableEnv } from '../../shared/env/deploy-env'
import { CLOCK_PIN_COOKIE, CLOCK_PIN_PARAM, resolveClockPin } from '../utils/clock-pin'

const CLOCK_PIN_COOKIE_MAX_AGE_SECONDS = 8 * 60 * 60

export default defineEventHandler((event) => {
  const raw = getQuery(event)[CLOCK_PIN_PARAM]
  const query = typeof raw === 'string' ? raw : undefined
  const cookie = getCookie(event, CLOCK_PIN_COOKIE)

  if (query === undefined && cookie === undefined) return
  if (event.method !== 'GET' && event.method !== 'HEAD') return

  const verdict = resolveClockPin({
    demoCapable: isDemoCapableEnv(currentServerDeployEnv()),
    query,
    cookie,
  })

  switch (verdict.action) {
    case 'none':
      return
    case 'clear':
      deleteCookie(event, CLOCK_PIN_COOKIE, { path: '/' })
      return
    case 'reject':
      throw createError({
        statusCode: 400,
        statusMessage: verdict.reason,
        data: {
          type: 'https://tokenscope.example.com/errors/bad-clock-pin',
          title: 'Bad clock pin',
          status: 400,
          detail: verdict.reason,
        },
      })
    case 'pin':
      event.context.serverClock = verdict.clock
      if (verdict.setCookie) {
        setCookie(event, CLOCK_PIN_COOKIE, verdict.clock.now, {
          path: '/',
          httpOnly: true,
          sameSite: 'lax',
          secure: true,
          maxAge: CLOCK_PIN_COOKIE_MAX_AGE_SECONDS,
        })
      }
      console.warn(`[clock-pin] request clock pinned to ${verdict.clock.now} (demo-capable env)`)
      return
  }
})
