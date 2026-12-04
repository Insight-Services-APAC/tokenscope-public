import { computed } from 'vue'
import { useRuntimeConfig } from '#imports'
import { classifyDeployEnv, isDemoCapableEnv } from '#shared/env/deploy-env'

export function useDemoFeatures() {
  const config = useRuntimeConfig()
  const env = computed(() =>
    classifyDeployEnv({
      deployEnv: config.public.authDevMode ? 'local' : (config.public.deployEnv as string),
      // why(security): nodeEnv is pinned so a missing deployEnv classifies as 'unknown' and hides the demo controls
      nodeEnv: 'production',
    }),
  )
  const demoCapable = computed(() => isDemoCapableEnv(env.value))
  const localOnly = computed(() => env.value === 'local')
  return { deployEnv: env, demoCapable, localOnly }
}
