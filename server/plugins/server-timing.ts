import { defineNitroPlugin } from 'nitropack/runtime'
import { wrapAppHandlerWithTiming, writeServerTiming } from '../observability/request-timing'

export default defineNitroPlugin((nitroApp) => {
  nitroApp.h3App.handler = wrapAppHandlerWithTiming(
    nitroApp.h3App.handler,
  ) as typeof nitroApp.h3App.handler
  nitroApp.hooks.hook('beforeResponse', (event) => {
    writeServerTiming(event)
  })
})
