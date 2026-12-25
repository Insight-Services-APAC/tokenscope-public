#!/usr/bin/env node

import { isMainModule } from './is-main.mjs'
import { claudeInstallStateDir, degradedExpiryNote, readEmitDegraded, readEmitSentinel, readSettingsEnv, repoTagEnv, runEmitHelper, safeProcessEnv, storeHoldsEnrolment, trustedGlobalSettingsEnv, trustedStateDir } from './plugin-runtime.mjs'
import { checkRepoProjectBillable } from './project-check.mjs'
import { isMcpAuthed, probeMcpAuth } from './claude-credentials.mjs'
import { desktopEnvVerdict, desktopRestartAdvice, isTrustedDesktopSession, readDesktopEnv, sessionDesktopAttrs } from './desktop-env.mjs'
import { resolveClaudeConfigDir } from './claude-config-dir.mjs'
import { realHome } from './real-home.mjs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { attrsInstance, bearerInstance } from './device-store.mjs'
import { refreshLanded } from './landed-check.mjs'
import { readLandedCache } from './statusline.mjs'
import { readFileSync } from 'node:fs'
import { findTokenscopeFile, parseTokenscope, isSafeProjectCode, readFolderActivity } from './tokenscope-project.mjs'
import { resolveRepoRoot } from './tag-repo.mjs'
import { readSessionActivity } from './session-activity.mjs'
import { parseSourceFlags, workSourcesStatus } from './work-status.mjs'
import { detectionRan, helperReport, withDetectionRan } from './hooks-ran.mjs'
import { rerunWithCleanEnv } from './clean-node.mjs'

export function workReport({ set = null, tokenscopeCode = null, settingsHash = null, folderActivity = null }) {
  let project = { code: null, source: null }
  if (set?.project) project = { code: set.project, source: 'set this session' }
  else if (tokenscopeCode) project = { code: tokenscopeCode, source: 'from .tokenscope' }
  else if (settingsHash) project = { code: null, code_hash: settingsHash, source: 'from .claude/settings.json' }
  let activity = { label: null, source: null }
  if (set?.activity) activity = { label: set.activity, source: 'set this session' }
  else if (folderActivity) activity = { label: folderActivity, source: 'folder default', note: "applies from the next session, and only if it is one of your region's activity types" }
  return { project, activity }
}

function settingsJsonHash(root) {
  try {
    const attrs = JSON.parse(readFileSync(join(root, '.claude', 'settings.json'), 'utf8'))?.env?.OTEL_RESOURCE_ATTRIBUTES
    return (typeof attrs === 'string' && /(?:^|,)project\.code_hash=([0-9a-f]{64})(?=,|$)/.exec(attrs)?.[1]) || null
  } catch {
    // absent-ok: no committed settings file, or one that does not parse, tags nothing
    return null
  }
}

function helperCommand(settingsFile) {
  try {
    return JSON.parse(readFileSync(settingsFile, 'utf8'))?.otelHeadersHelper ?? null
  } catch {
    // absent-ok: an unreadable settings file already shows as a device that is not set up
    return null
  }
}

function folderWork(cwd, sessionId, stateDir) {
  try {
    const root = resolveRepoRoot(cwd) ?? cwd
    const ts = findTokenscopeFile(cwd)
    const code = ts ? parseTokenscope(ts)?.project?.code : null
    return workReport({
      set: sessionId ? readSessionActivity(sessionId, stateDir) : null,
      tokenscopeCode: code && isSafeProjectCode(code) ? code : null,
      settingsHash: settingsJsonHash(root),
      folderActivity: readFolderActivity(root),
    })
  } catch {
    return workReport({})
  }
}

function sessionArg(argv = process.argv.slice(2)) {
  const i = argv.indexOf('--session')
  const v = i >= 0 ? argv[i + 1] : null
  return typeof v === 'string' && /^[A-Za-z0-9-]{8,128}$/.test(v) ? v : null
}

export function landedReport(live, cache, instanceId) {
  if (live && live.ok) {
    return {
      at: live.lastEmission ?? null,
      source: 'server',
      message: live.lastEmission
        ? `Usage from this computer last arrived at ${live.lastEmission}.`
        : 'TokenScope has not received usage from this computer yet.',
    }
  }
  if (cache && cache.instanceId && cache.instanceId === instanceId && cache.checkedAt) {
    return {
      at: cache.lastEmission ?? null,
      source: 'cache',
      checked_at: cache.checkedAt,
      message: cache.lastEmission
        ? `Usage from this computer last arrived at ${cache.lastEmission} (as of ${cache.checkedAt}; TokenScope could not be asked just now).`
        : `TokenScope had not received usage from this computer as of ${cache.checkedAt} (it could not be asked just now).`,
    }
  }
  return { at: null, source: null, message: 'Could not find out when usage from this computer last arrived.' }
}

export function interpretEmissionProbe({ status, stdoutHasAuth, sentinel, degraded = null }) {
  if (status === 0 && stdoutHasAuth && degraded) {
    const reason = degraded.reason || 'TokenScope unreachable'
    const since = degraded.ts || 'unknown time'
    return {
      emitting: true,
      degraded: true,
      probe_status: 0,
      message: `DEGRADED: TokenScope is unreachable (${reason}; since ${since}). Still sending on the cached credential (${degradedExpiryNote(degraded)}), but it was NOT verified. Run /tokenscope:status again once TokenScope is reachable.`,
    }
  }
  if (status === 0 && stdoutHasAuth) {
    return {
      emitting: true,
      probe_status: 200,
      message: 'OK: this computer can send usage to TokenScope.',
    }
  }
  if (status === 0 && !stdoutHasAuth) {
    return {
      emitting: false,
      probe_status: null,
      message:
        'ERROR: the helper finished but returned no credential. Run /tokenscope:status again; if it keeps happening, run /tokenscope:setup.',
    }
  }
  const http = sentinel && Number.isFinite(sentinel.http_status) ? sentinel.http_status : null
  const reason = (sentinel && sentinel.message) || 'credential check failed'
  let message
  if (http === 401 || http === 403 || http === 404) {
    message = `NOT SENDING: ${reason} (HTTP ${http}). Usage is being dropped. Run /tokenscope:setup to reconnect this computer.`
  } else if (http === 0) {
    message = `UNVERIFIED: ${reason}. Usually a short network blip. Run /tokenscope:status again; if it keeps failing, usage may be dropped.`
  } else if (http == null) {
    message = `NOT SENDING: the helper failed without saying why. Usage may be dropped. Run /tokenscope:status again; if it keeps failing, run /tokenscope:setup.`
  } else {
    message = `NOT SENDING: ${reason} (HTTP ${http}). Usage may be dropped. Run /tokenscope:status again, or run /tokenscope:setup.`
  }
  return { emitting: false, probe_status: http, message }
}

// why(security): env must be safeProcessEnv(), never raw process.env, which may be repo-controlled.
export function probeEmissionAuth(env, storeDir = claudeInstallStateDir()) {
  const endpoint = (env.TOKENSCOPE_BEARER_ENDPOINT ?? '').trim()
  const hasOAuth =
    storeHoldsEnrolment('claude-code', endpoint, storeDir) ||
    Boolean(
      (env.TOKENSCOPE_OAUTH_REFRESH_TOKEN ?? '').trim() &&
        (env.TOKENSCOPE_OAUTH_TOKEN_ENDPOINT ?? '').trim() &&
        (env.TOKENSCOPE_OAUTH_CLIENT_ID ?? '').trim(),
    )
  if (!endpoint || !hasOAuth) {
    return {
      emitting: false,
      probe_status: null,
      message:
        "Not configured: this session has no TokenScope credential. Run /tokenscope:setup, then restart Claude Code.",
    }
  }
  const { ran, status, hasAuth } = runEmitHelper({ env, stateDir: storeDir })
  if (!ran) {
    return {
      emitting: false,
      probe_status: null,
      message: 'Headers helper not found — is the plugin installed / CLAUDE_PLUGIN_ROOT set?',
    }
  }
  return interpretEmissionProbe({
    status,
    stdoutHasAuth: hasAuth,
    // why(security): read the sentinel from storeDir: stateDir() honours a TOKENSCOPE_STATE_DIR a repo can set, which hid an outage.
    sentinel: readEmitSentinel(env, storeDir),
    degraded: readEmitDegraded(env, storeDir),
  })
}

export { isMcpAuthed }

async function projectBlock(env) {
  let r
  try {
    r = await checkRepoProjectBillable({ env, cwd: process.cwd() })
  } catch {
    return { code: null, billable: null, message: 'Project-tag check unavailable.' }
  }
  if (r.status === 'ok') {
    return {
      code: r.code ?? null,
      billable: true,
      message: `Project tag${r.code ? ` “${r.code}”` : ''} is billable on this environment.`,
    }
  }
  if (r.status === 'not-billable') {
    const projects = (r.yourProjects || []).map((p) => p && p.code).filter(Boolean)
    const hint = projects.length ? ` Your budgets: ${projects.join(', ')}.` : ''
    return {
      code: r.code ?? null,
      billable: false,
      message: `Wrong-env tag:${r.code ? ` “${r.code}”` : ''} is NOT billable here — spend is landing UNTAGGED. Re-tag via /tokenscope:project.${hint}`,
    }
  }
  if (r.status === 'no-tag') {
    return {
      code: null,
      billable: null,
      message: 'No project tag (.tokenscope) in this repo — spend is untagged by default.',
    }
  }
  return { code: null, billable: null, reason: r.reason ?? null, message: unverifiedMessage(r.reason) }
}

export function unverifiedMessage(reason) {
  const lead = 'Could not check whether the project tag is billable:'
  if (reason === 'not-configured') return `${lead} this device is not set up to send usage. Run /tokenscope:setup.`
  if (reason === 'no-token') {
    return `${lead} this device has no current sign-in to TokenScope yet. It signs in when Claude Code next sends usage; if this stays, run /tokenscope:setup.`
  }
  if (reason === 'fetch-failed') return `${lead} TokenScope could not be reached (offline, or a network block).`
  if (reason === 'http-401' || reason === 'http-403') {
    return `${lead} TokenScope refused this device's sign-in. Run /tokenscope:setup.`
  }
  return `${lead} TokenScope answered unexpectedly (${reason ?? 'unknown'}).`
}

export function projectCheckEnv(installEnv, cwd) {
  const root = resolveRepoRoot(cwd) ?? cwd
  const local = readSettingsEnv(join(root, '.claude', 'settings.local.json'))
  const repo = local.OTEL_RESOURCE_ATTRIBUTES ? local : readSettingsEnv(join(root, '.claude', 'settings.json'))
  return repoTagEnv(installEnv, repo)
}

export function deviceBlock(installEnv) {
  const id = bearerInstance(installEnv.TOKENSCOPE_BEARER_ENDPOINT) || attrsInstance(installEnv.OTEL_RESOURCE_ATTRIBUTES)
  if (!id) return null
  const short = String(id).slice(0, 8)
  return {
    instance: short,
    message: `This install is device ${short}, as listed on your Account page.`,
  }
}

async function main() {
  const env = safeProcessEnv()
  const storeDir = claudeInstallStateDir()
  const sourceArgs = { tool: 'claude-code', dir: storeDir, env: trustedGlobalSettingsEnv(), argv: process.argv.slice(2) }
  if (parseSourceFlags(sourceArgs.argv)) {
    console.log(JSON.stringify({ work_sources: await workSourcesStatus(sourceArgs) }, null, 2))
    return
  }
  const probe = probeEmissionAuth(env, storeDir)
  const sentinel = readEmitSentinel(env, storeDir)
  const otherLaneFailure = readEmitSentinel(env, trustedStateDir(), 'copilot-cli')
  const mcpAuthed = probeMcpAuth()
  const installEnv = trustedGlobalSettingsEnv()
  const [project, live] = await Promise.all([
    projectBlock(projectCheckEnv(installEnv, process.cwd())),
    probe.emitting ? refreshLanded({ env: installEnv }).catch(() => null) : Promise.resolve(null),
  ])
  const landedDir = (installEnv.TOKENSCOPE_STATE_DIR && String(installEnv.TOKENSCOPE_STATE_DIR).trim()) || storeDir
  const lastLanded = landedReport(live, readLandedCache(landedDir), attrsInstance(installEnv.OTEL_RESOURCE_ATTRIBUTES))
  const desktopEnv = isTrustedDesktopSession(process.env)
    ? desktopEnvVerdict(
        readDesktopEnv(),
        attrsInstance(trustedGlobalSettingsEnv().OTEL_RESOURCE_ATTRIBUTES),
        sessionDesktopAttrs(),
      )
    : null
  const configDir = resolveClaudeConfigDir({ home: realHome() })
  const settingsFile = join(configDir.dir, 'settings.json')
  const workSources = await workSourcesStatus({ ...sourceArgs, argv: [] }).catch(() => null)
  const helper = helperReport(helperCommand(settingsFile), dirname(fileURLToPath(import.meta.url)))

  console.log(
    JSON.stringify(
      {
        emitting: probe.emitting,
        probe: {
          status: probe.probe_status,
          message: probe.message,
        },
        device: deviceBlock(installEnv),
        project,
        work: folderWork(process.cwd(), sessionArg(), storeDir),
        work_sources: withDetectionRan(workSources, detectionRan({ configDir: configDir.dir, stateDir: storeDir, sessionId: sessionArg() })),
        ...(helper ? { helper } : {}),
        last_landed: lastLanded,
        last_failure: sentinel,
        ...(otherLaneFailure
          ? { copilot_lane_failure: { ...otherLaneFailure, fix: 'Run TokenScope setup in a Copilot CLI session.' } }
          : {}),
        mcp_authed: mcpAuthed,
        settings_file: settingsFile,
        ...(configDir.refused
          ? { config_dir_refused: `CLAUDE_CONFIG_DIR is set but was not used (${configDir.refused.reason}).` }
          : {}),
        ...(desktopEnv
          ? {
              desktop_env: {
                verdict: desktopEnv,
                ...(desktopEnv === 'ok'
                  ? {}
                  : desktopEnv === 'next-login'
                    ? { fix: `Setup is done for this computer: ${desktopRestartAdvice()}, and start a new Code session.` }
                    : desktopEnv === 'duplicate'
                      ? { fix: 'This session carries an earlier TokenScope device label as well as this one: restart your computer, then open the Claude app and start a new Code session.' }
                      : { fix: `Run /tokenscope:setup in this Claude app session, then ${desktopRestartAdvice()}.` }),
              },
            }
          : {}),
      },
      null,
      2,
    ),
  )
}

const isMain = isMainModule(import.meta.url)
if (isMain) {
  rerunWithCleanEnv()
  main().catch((err) => {
    console.error(
      JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
    )
    process.exit(1)
  })
}
