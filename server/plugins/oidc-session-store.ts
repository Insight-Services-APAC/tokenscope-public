import { defineNitroPlugin, useStorage } from 'nitropack/runtime'
import { installOidcSessionStore } from '../storage/mount-oidc-session-store'

export default defineNitroPlugin(() => {
  void installOidcSessionStore(useStorage())
})
