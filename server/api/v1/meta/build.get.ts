import { defineEventHandler } from 'h3'
import { useRuntimeConfig } from 'nitropack/runtime'
import { currentServerDeployEnv } from '../../../../shared/env/deploy-env'
import { shortCommit, type BuildInfo } from '../../../../shared/build-info'

export default defineEventHandler((): BuildInfo => {
  const config = useRuntimeConfig()
  return {
    environment: currentServerDeployEnv(),
    version: String(config.public.appVersion ?? ''),
    commit: shortCommit(process.env.GIT_COMMIT_SHA),
  }
})
