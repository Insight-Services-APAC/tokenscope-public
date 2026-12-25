#!/usr/bin/env node
import { mkdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainModule } from './is-main.mjs'
import { resolveApiBase, configuredServerUrl, knownApiOrigins } from './api-base.mjs'
import { discoverMcpOrigin } from './mcp-origin.mjs'
import { resolveClaudeConfigDir } from './claude-config-dir.mjs'
import { staleInstall, staleInstallMessage } from './stale-install.mjs'
import {
  acceptApiBaseArg,
  assertConfinedPath,
  assertKnownFlag,
  flagValue,
  readHandoffCodeFromStdin,
} from './argv-guard.mjs'
import {
  resolveScriptsDir,
  httpsPostJson,
  realHome,
  trustedStateDir,
  claudeStateDir,
  writeDeviceStore,
  attrsInstance,
  assertStoreConsistent,
  casWriteFile,
  recordSettingsFile,
  recordIsolatedSettingsFile,
} from './plugin-runtime.mjs'
import { CONTENT_OFF_ENV, mergeClaudeSettings } from './env-builder.mjs'
import { emitEnvLabel } from './statusline.mjs'
import { assertSafeEndpoint, unsafeEndpointError } from './endpoint-guard.mjs'
import { applyDesktopEnv, desktopRestartAdvice, isNearDesktopSession, isTrustedDesktopSession } from './desktop-env.mjs'
import { rerunWithCleanEnv } from './clean-node.mjs'

// why(security): argv is model-composed under a prefix grant and this process spends a live single-use handoff code, so parsing is strict
function parseArgs(argv) {
  const out = {
    handoffCode: null,
    handoffStdin: false,
    apiBase: null,
    instanceId: null,
    settingsPath: null,
    stateDir: null,
  }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    switch (flag) {
      case '--handoff-code-stdin':
        out.handoffStdin = true
        break
      case '--handoff-code':
        out.handoffCode = flagValue(argv, ++i, flag, { allowLeadingDash: true })
        break
      case '--api-base':
        out.apiBase = flagValue(argv, ++i, flag)
        break
      case '--instance-id':
        out.instanceId = flagValue(argv, ++i, flag)
        break
      case '--state-dir':
        out.stateDir = assertConfinedPath(flagValue(argv, ++i, flag), { flag, refuseInsideRepo: true })
        break
      case '--settings-path':
        // why(security): --state-dir receives the emit endpoints and client id, so it is confined to the passwd home like --settings-path
        out.settingsPath = assertConfinedPath(flagValue(argv, ++i, flag), {
          flag,
          allowedBasenames: ['settings.json'],
          refuseInsideRepo: true,
        })
        break
      default:
        if (!flag.trim()) break
        assertKnownFlag(flag)
        if (out.handoffCode) throw new Error('unexpected extra argument')
        out.handoffCode = flag
    }
  }
  return out
}

const RETIRED_ENV_KEYS = [
  'TOKENSCOPE_SESSION_TOKEN',
  'TOKENSCOPE_READ_REFRESH_TOKEN',
  'TOKENSCOPE_READ_CLIENT_ID',
]

// why(security): the refresh token stays out of settings.json; its env block reaches every hook, Bash command and MCP server
export const STORE_ONLY_ENV_KEYS = ['TOKENSCOPE_OAUTH_REFRESH_TOKEN']

function buildClaudeDeviceEnv(claude, oauth) {
  if (!claude) return {}
  const env = {
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    OTEL_LOGS_EXPORTER: claude.OTEL_LOGS_EXPORTER ?? 'otlp',
    OTEL_METRICS_EXPORTER: claude.OTEL_METRICS_EXPORTER ?? 'none',
    ...CONTENT_OFF_ENV,
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: claude.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT ?? '',
    OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: claude.OTEL_EXPORTER_OTLP_LOGS_PROTOCOL ?? 'http/protobuf',
    OTEL_RESOURCE_ATTRIBUTES: claude.OTEL_RESOURCE_ATTRIBUTES ?? '',
    TOKENSCOPE_BEARER_ENDPOINT: claude.otel_headers_helper_url ?? '',
  }
  if (oauth && oauth.refresh_token && oauth.token_endpoint && oauth.client_id) {
    env.TOKENSCOPE_OAUTH_REFRESH_TOKEN = oauth.refresh_token
    env.TOKENSCOPE_OAUTH_TOKEN_ENDPOINT = oauth.token_endpoint
    env.TOKENSCOPE_OAUTH_CLIENT_ID = oauth.client_id
  }
  for (const k of RETIRED_ENV_KEYS) delete env[k]
  return env
}

function assertClaudeRedeemResponse(resp) {
  const claude = resp?.telemetry?.claude
  if (resp?.tool === 'copilot-cli' || (!claude && resp?.telemetry?.copilot)) {
    throw new Error(
      'Redeem returned a Copilot bundle — provision_emit was called with tool=copilot-cli. ' +
        'Use copilot-redeem.mjs, or re-run provision_emit with tool=claude-code.',
    )
  }
  if (!claude || !claude.otel_headers_helper_url || !claude.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT) {
    throw new Error(
      'Redeem did not return a usable Claude Code bundle (bundle=' +
        !!claude +
        ' bearer_endpoint=' +
        !!claude?.otel_headers_helper_url +
        ' logs_endpoint=' +
        !!claude?.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT +
        ').',
    )
  }
  // why(security): a server-supplied bundle is validated before persisting so a MITM'd response cannot plant a plaintext endpoint
  for (const [label, value] of [
    ['otel_headers_helper_url', claude.otel_headers_helper_url],
    ['OTEL_EXPORTER_OTLP_LOGS_ENDPOINT', claude.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT],
  ]) {
    try {
      assertSafeEndpoint(value, { allowLoopback: true })
    } catch (err) {
      throw unsafeEndpointError(`Redeem bundle's ${label}`, err)
    }
  }
  const attrs = claude.OTEL_RESOURCE_ATTRIBUTES
  if (typeof attrs !== 'string' || !/tokenscope\.instance_id=[^,\s]/.test(attrs)) {
    throw new Error(
      'Redeem bundle is missing a non-empty OTEL_RESOURCE_ATTRIBUTES tokenscope.instance_id — ' +
        'refusing to enrol a device that would emit unattributable telemetry.',
    )
  }
  for (const field of ['oauth_refresh_token', 'oauth_token_endpoint', 'oauth_client_id']) {
    if (!resp[field] || typeof resp[field] !== 'string') {
      throw new Error(`Redeem response missing ${field} — server may be out of date.`)
    }
  }
  try {
    assertSafeEndpoint(resp.oauth_token_endpoint, { allowLoopback: true })
  } catch (err) {
    throw unsafeEndpointError("Redeem response's oauth_token_endpoint", err)
  }
  assertStoreConsistent(
    'claude-code',
    claudeStoreFields(resp.oauth_refresh_token, {
      tokenEndpoint: resp.oauth_token_endpoint,
      bearerEndpoint: claude.otel_headers_helper_url,
      clientId: resp.oauth_client_id,
      logsEndpoint: claude.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT,
      resourceAttributes: attrs,
    }),
  )
  return {
    claude,
    oauth: {
      refresh_token: resp.oauth_refresh_token,
      token_endpoint: resp.oauth_token_endpoint,
      client_id: resp.oauth_client_id,
    },
  }
}

function bearerHost(env) {
  try {
    return new URL((env?.TOKENSCOPE_BEARER_ENDPOINT || '').trim()).host.toLowerCase()
  } catch {
    return ''
  }
}

function detectEnvChange(existing, newEnvBlock) {
  const oldHost = bearerHost(existing?.env)
  const newHost = bearerHost(newEnvBlock)
  const changed = Boolean(oldHost) && Boolean(newHost) && oldHost !== newHost
  return {
    changed,
    oldLabel: emitEnvLabel(existing?.env) ?? oldHost ?? null,
    newLabel: emitEnvLabel(newEnvBlock) ?? newHost ?? null,
  }
}

function claudeStoreFields(oauthRefreshToken, endpoints = {}) {
  const attrs = endpoints.resourceAttributes ?? ''
  return {
    version: 2,
    tool: 'claude-code',
    instance_id: attrsInstance(attrs),
    bearer_endpoint: endpoints.bearerEndpoint ?? '',
    oauth_token_endpoint: endpoints.tokenEndpoint ?? '',
    oauth_client_id: endpoints.clientId ?? '',
    logs_endpoint: endpoints.logsEndpoint ?? '',
    oauth_refresh_token: oauthRefreshToken,
    otel_resource_attributes: attrs,
  }
}

function writeSharedCredentialStore(oauthRefreshToken, dir, endpoints = {}, helperRecord = undefined) {
  if (!oauthRefreshToken) return
  const fields = assertStoreConsistent('claude-code', {
    ...claudeStoreFields(oauthRefreshToken, endpoints),
    ...(helperRecord ? { helper: helperRecord } : {}),
  })
  const canon = (d) => {
    try {
      return realpathSync(d)
    } catch {
      return resolve(d)
    }
  }
  const underVitest = typeof globalThis.__vitest_worker__ === 'object' && globalThis.__vitest_worker__ !== null
  const realStore = canon(join(realHome(), '.tokenscope'))
  if (underVitest && (canon(dir) === realStore || canon(dir).startsWith(realStore + sep))) {
    throw new Error(
      'refusing to write the REAL credential store from a test — pass an explicit dir',
    )
  }
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeDeviceStore('claude-code', fields, dir)
  } catch (err) {
    throw new Error(
      `TokenScope: could not write the device credential store in ${dir}. The emit helper ` +
        'reads the durable credential only from that store, so this device would not emit. ' +
        'Enrolment is NOT complete: make the directory writable (mode 0700) and re-run setup.',
      { cause: err },
    )
  }
}

function writeClaudeSettings(
  settingsPath,
  helper,
  envBlock,
  credentialStoreDir = trustedStateDir(),
  { sessionScoped = false, indexDir = trustedStateDir() } = {},
) {
  assertStoreConsistent('claude-code', claudeStoreFields(envBlock.TOKENSCOPE_OAUTH_REFRESH_TOKEN, {
    tokenEndpoint: envBlock.TOKENSCOPE_OAUTH_TOKEN_ENDPOINT,
    bearerEndpoint: envBlock.TOKENSCOPE_BEARER_ENDPOINT,
    clientId: envBlock.TOKENSCOPE_OAUTH_CLIENT_ID,
    logsEndpoint: envBlock.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT,
    resourceAttributes: envBlock.OTEL_RESOURCE_ATTRIBUTES,
  }))
  let envChange = null
  const result = casWriteFile(settingsPath, (raw) => {
    let existing = null
    if (raw !== null) {
      try {
        existing = JSON.parse(raw)
      } catch {
        throw new Error(
          `Existing ${settingsPath} is not valid JSON — refusing to overwrite. Fix or move it, then re-run.`,
        )
      }
    }
    envChange = detectEnvChange(existing, envBlock)
    const merged = mergeClaudeSettings(existing, helper, envBlock, {
      replaceEnv: envChange.changed,
    })
    if (merged.env) for (const k of [...RETIRED_ENV_KEYS, ...STORE_ONLY_ENV_KEYS]) delete merged.env[k]
    return JSON.stringify(merged, null, 2) + '\n'
  })
  if (result.reason === 'contended') {
    throw new Error(
      `${settingsPath} kept changing while the enrolment was being written — nothing was saved. Re-run setup.`,
    )
  }
  writeSharedCredentialStore(envBlock.TOKENSCOPE_OAUTH_REFRESH_TOKEN, credentialStoreDir, {
    tokenEndpoint: envBlock.TOKENSCOPE_OAUTH_TOKEN_ENDPOINT,
    bearerEndpoint: envBlock.TOKENSCOPE_BEARER_ENDPOINT,
    clientId: envBlock.TOKENSCOPE_OAUTH_CLIENT_ID,
    logsEndpoint: envBlock.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT,
    resourceAttributes: envBlock.OTEL_RESOURCE_ATTRIBUTES,
  }, helper?.record)
  if (sessionScoped) {
    try {
      recordSettingsFile('claude-code', credentialStoreDir, settingsPath)
    } catch {
      console.error(
        `[tokenscope] WARN: could not list ${settingsPath} in ${credentialStoreDir}; a plugin update will not migrate its helper command. Re-run setup after updating.`,
      )
    }
    if (canonDir(indexDir) !== canonDir(credentialStoreDir)) {
      if (underVitestWorker() && canonDir(indexDir) === canonDir(join(realHome(), '.tokenscope'))) {
        throw new Error('refusing to write the REAL settings index from a test — pass an explicit indexDir')
      }
      try {
        mkdirSync(indexDir, { recursive: true, mode: 0o700 })
        recordIsolatedSettingsFile('claude-code', indexDir, settingsPath, credentialStoreDir)
      } catch {
        console.error(
          `[tokenscope] WARN: could not index ${settingsPath} in ${indexDir}; a plugin update will not migrate its helper command. Re-run setup after updating.`,
        )
      }
    }
  }
  return envChange
}

function canonDir(d) {
  try {
    return realpathSync(d)
  } catch {
    return resolve(d)
  }
}

function underVitestWorker() {
  return typeof globalThis.__vitest_worker__ === 'object' && globalThis.__vitest_worker__ !== null
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.handoffStdin) {
    if (args.handoffCode) throw new Error('give the handoff code on stdin or as an argument, not both')
    args.handoffCode = await readHandoffCodeFromStdin()
  }

  if (!args.handoffCode) {
    console.error(
      '[tokenscope] handoff code is required (pass it as the first argument, via --handoff-code, or on stdin with --handoff-code-stdin)',
    )
    process.exit(1)
  }

  const stale = staleInstall({
    pluginRoot: fileURLToPath(new URL('..', import.meta.url)),
    configDir: resolveClaudeConfigDir({ home: realHome() }).dir,
  })
  if (stale) {
    console.error(staleInstallMessage(stale))
    process.exit(1)
  }

  const discovered = discoverMcpOrigin(fileURLToPath(new URL('.', import.meta.url)), {
    client: 'claude',
  })
  const configured = configuredServerUrl()
  const apiBase = resolveApiBase(
    acceptApiBaseArg(args.apiBase, {
      allowed: knownApiOrigins({ configured, discovered }),
      warn: (m) => console.error(m),
    }),
    { discovered, configured },
  )
  const redeemUrl = `${apiBase}/api/v1/setup/redeem`
  if (!redeemUrl.startsWith('http')) {
    console.error(
      '[tokenscope] Cannot resolve redeem URL — the API base needs an http(s):// scheme (check the tokenscope MCP server registered in your client config, or pass --api-base).',
    )
    process.exit(1)
  }

  console.log('[tokenscope] Redeeming handoff...')
  const reqBody = { handoff_code: args.handoffCode }
  if (args.instanceId) reqBody.instance_id = args.instanceId

  let resp
  try {
    resp = await httpsPostJson(redeemUrl, reqBody, { headers: { 'X-TokenScope-Setup-Mode': 'full' } })
  } catch (err) {
    console.error(`[tokenscope] Redeem failed: ${err.message}`)
    process.exit(1)
  }

  let claude, oauth
  try {
    ;({ claude, oauth } = assertClaudeRedeemResponse(resp))
  } catch (err) {
    console.error(`[tokenscope] ${err.message}`)
    process.exit(1)
  }

  const envBlock = buildClaudeDeviceEnv(claude, oauth)
  // why(security): the settings path is a trust sink; os.homedir() trusts HOME, so a planted HOME would receive a live refresh token
  const trustedHome = realHome()
  if (!args.settingsPath && trustedHome !== homedir()) {
    console.error(
      `[tokenscope] WARN: $HOME (${homedir()}) differs from your account's real home (${trustedHome}). ` +
        'Writing the credential to the real home; Claude Code reads $HOME, so emission may not start ' +
        'until HOME is corrected.',
    )
  }
  const configDir = resolveClaudeConfigDir({ home: trustedHome })
  if (!args.settingsPath && configDir.refused) {
    console.error(
      `[tokenscope] WARN: CLAUDE_CONFIG_DIR is set but was not used (${configDir.refused.reason}); writing ${join(configDir.dir, 'settings.json')} instead.`,
    )
  }
  const settingsPath = args.settingsPath ?? join(configDir.dir, 'settings.json')
  const storeDir = args.stateDir || (args.settingsPath ? trustedStateDir() : claudeStateDir(configDir.dir))
  const recordDir = args.stateDir || (storeDir !== trustedStateDir() ? storeDir : undefined)
  const helper = {
    record: { tool: 'claude-code', platform: process.platform, ...(recordDir ? { stateDir: recordDir } : {}) },
    scriptsDir: resolveScriptsDir(),
  }
  let envChange
  try {
    envChange = writeClaudeSettings(settingsPath, helper, envBlock, storeDir, {
      sessionScoped: Boolean(args.settingsPath),
    })
  } catch (err) {
    console.error(`[tokenscope] ${err.message}`)
    process.exit(1)
  }

  console.log('')
  if (envChange?.changed) {
    const from = envChange.oldLabel ?? 'previous'
    const to = envChange.newLabel ?? 'new'
    console.log(`[tokenscope] Environment changed: ${from} → ${to}. Old credentials and endpoints removed.`)
  }
  console.log('[tokenscope] ✓ Tracking is on for Claude Code on this computer.')
  const desktopLines = desktopSetupStep(resp.instance_id)
  for (const line of desktopLines) console.log(line)
  if (!desktopLines.some((l) => l.includes('Next:'))) {
    console.log('[tokenscope]   Next: restart Claude Code. Tracking starts in the new session.')
  }
  console.log('[tokenscope]   In a repo with a .tokenscope file, restart once more if you see a "superseded device enrolment" warning.')
  console.log('[tokenscope]   Then, to bill a repo to a project, run the `project` prompt in that repo.')
  console.log(`[tokenscope]   Saved to ${settingsPath} (device ${resp.instance_id}).`)
}

function desktopSetupStep(
  instanceId,
  env = process.env,
  apply = applyDesktopEnv,
  trusted = isTrustedDesktopSession,
  platform = process.platform,
) {
  if (isNearDesktopSession(env)) {
    return [`[tokenscope] WARN: CLAUDE_CODE_ENTRYPOINT is "${String(env.CLAUDE_CODE_ENTRYPOINT).trim().slice(0, 40)}", not the Claude app's "claude-desktop"; the Desktop step was skipped.`]
  }
  if (!trusted(env)) return []
  const desktop = apply(instanceId)
  if (!desktop.applied) {
    return [
      `[tokenscope] WARN: Desktop sessions will not be attributed: could not set your login environment (${desktop.reason}).`,
      '[tokenscope]   Next: quit the Claude app completely and open it again: usage is sent, but is not linked to you until that is fixed and setup is run again.',
    ]
  }
  const where = desktop.file ? ` (${desktop.file})` : ''
  const next = desktopRestartAdvice(platform)
  return [
    `[tokenscope] ✓ Claude Desktop: this device is set in your login environment${where}, so Desktop sessions are attributed.`,
    `[tokenscope]   Next: ${next.charAt(0).toUpperCase()}${next.slice(1)}. Tracking starts in the new session.`,
  ]
}

if (isMainModule(import.meta.url)) {
  rerunWithCleanEnv()
  main().catch((err) => {
    console.error('[tokenscope] Fatal:', err.message)
    process.exit(1)
  })
}

export {
  buildClaudeDeviceEnv,
  assertClaudeRedeemResponse,
  writeClaudeSettings,
  writeSharedCredentialStore,
  parseArgs,
  desktopSetupStep,
}
