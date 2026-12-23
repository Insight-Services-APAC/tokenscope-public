import { defineNitroPlugin, useRuntimeConfig } from 'nitropack/runtime'
import { consola } from 'consola'
import { wrapAppHandlerWithTiming, writeServerTiming } from '../observability/request-timing'
import { dropOldRequestRecord, saveRequestRecord, setServingBuild } from '../observability/request-record'
import { markDocumentRender } from '../observability/document-timing'

const SAVE_EVERY_MS = 60_000
const DROP_EVERY_SAVES = 60

export default defineNitroPlugin((nitroApp) => {
  nitroApp.h3App.handler = wrapAppHandlerWithTiming(
    nitroApp.h3App.handler,
  ) as typeof nitroApp.h3App.handler
  // why(perf): only a document the Nuxt renderer produced carries the page header; other non-API responses stay bare
  nitroApp.hooks.hook('render:before', (ctx) => {
    markDocumentRender(ctx.event)
  })
  nitroApp.hooks.hook('beforeResponse', (event) => {
    writeServerTiming(event)
  })

  const config = useRuntimeConfig()
  const build = `${config.public.appVersion || 'unknown'}+${String(config.app.buildId || 'unknown').slice(0, 8)}`
  setServingBuild(build)
  let saves = 0
  const save = async () => {
    try {
      const { getDb } = await import('../db')
      await saveRequestRecord(getDb(), build)
    } catch (err) {
      consola.warn('[request-times] not saved; the counts are kept for the next try', err instanceof Error ? err.name : 'unknown')
      return
    }
    if (saves++ % DROP_EVERY_SAVES !== 0) return
    try {
      const { getDb } = await import('../db')
      await dropOldRequestRecord(getDb())
    } catch (err) {
      consola.warn('[request-times] old hours not deleted; tried again within an hour or so', err instanceof Error ? err.name : 'unknown')
    }
  }
  // why(perf): one save at a time, or a stalled database would collect one waiting connection a minute from each server.
  let running: Promise<void> | null = null
  const timer = setInterval(() => {
    running ??= save().finally(() => { running = null })
  }, SAVE_EVERY_MS)
  timer.unref()
  nitroApp.hooks.hook('close', async () => {
    clearInterval(timer)
    await running
    await save()
  })
})
