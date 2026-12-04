import { defineNitroPlugin } from 'nitropack/runtime'
import { getRequestHeader } from 'h3'
import { compressRenderedHtml } from '../utils/compress-html'

// invariant: register the render:response hook on the first request so it runs after every other hook; earlier hooks still rewrite the HTML string and would get a Buffer.
export default defineNitroPlugin((nitroApp) => {
  nitroApp.hooks.hookOnce('request', () => {
    nitroApp.hooks.hook('render:response', (response, { event }) => {
      compressRenderedHtml(response, getRequestHeader(event, 'accept-encoding'), event.path)
    })
  })
})
