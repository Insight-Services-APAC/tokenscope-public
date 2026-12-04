#!/usr/bin/env node

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { resolveStorePath } from './device-store.mjs'
import { emitHelperSpawn, helperScriptName } from './emit-helper-spawn.mjs'
import { fileURLToPath } from 'node:url'
import { isMainModule } from './is-main.mjs'
import { spawnSync } from 'node:child_process'
import { refreshLanded, stateDir } from './landed-check.mjs'
import { detectManagedTelemetry } from './managed-telemetry.mjs'
import { legacyForwarderActive, effectiveCopilotSettings, extensionsOn } from './copilot-emit.mjs'
import { copilotSettingsPath } from './copilot-redeem.mjs'
import { readUsageDrift, SPOOL_DIRNAME } from './copilot-usage.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))

function readJson(p) {
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

function readEmitSentinel(stateD, tool = 'copilot-cli') {
  return readJson(join(stateD, `emit-failure.${tool}.json`))
}

function readEmitDegraded(stateD, tool = 'copilot-cli') {
  return readJson(join(stateD, `emit-degraded.${tool}.json`))
}

export function degradedExpiryNote(degraded, nowSec = Math.floor(Date.now() / 1000)) {
  const exp = Number(degraded && degraded.expires_at)
  if (!Number.isFinite(exp) || exp <= 0) return 'cached bearer expiry unknown'
  const iso = new Date(exp * 1000).toISOString()
  return exp <= nowSec
    ? `cached bearer EXPIRED at ${iso} — exports are probably being refused`
    : `cached bearer valid until ${iso}`
}

export function interpretEmissionProbe({ status, stdoutHasAuth, sentinel, degraded = null }) {
  if (status === 0 && stdoutHasAuth && degraded) {
    const reason = degraded.reason || 'TokenScope unreachable'
    const since = degraded.ts || 'unknown time'
    return {
      emitting: true,
      degraded: true,
      probe_status: 0,
      message: `DEGRADED: TokenScope is unreachable (${reason}; since ${since}). Still sending on the cached credential (${degradedExpiryNote(degraded)}), but it was NOT verified. Run the TokenScope status skill again once TokenScope is reachable.`,
    }
  }
  if (status === 0 && stdoutHasAuth) {
    return {
      emitting: true,
      probe_status: 200,
      message:
        'OK: this computer can send usage to TokenScope. This checks the credential only; the landed check below says whether usage arrived.',
    }
  }
  if (status === 0 && !stdoutHasAuth) {
    return {
      emitting: false,
      probe_status: null,
      message:
        'ERROR: the helper finished but returned no credential. Run the TokenScope status skill again; if it keeps happening, run the tokenscope-setup skill.',
    }
  }
  const http = sentinel && Number.isFinite(sentinel.http_status) ? sentinel.http_status : null
  const reason = (sentinel && sentinel.message) || 'credential check failed'
  let message
  if (http === 401 || http === 403 || http === 404) {
    message = `NOT SENDING: ${reason} (HTTP ${http}). Usage is being dropped. Run the tokenscope-setup skill to reconnect this computer.`
  } else if (http === 0) {
    message = `UNVERIFIED: ${reason}. Usually a short network blip. Run the TokenScope status skill again; if it keeps failing, usage may be dropped.`
  } else if (http == null) {
    message = `NOT SENDING: the helper failed without saying why. Usage may be dropped. Run the TokenScope status skill again; if it keeps failing, run the tokenscope-setup skill.`
  } else {
    message = `NOT SENDING: ${reason} (HTTP ${http}). Usage may be dropped. Run the TokenScope status skill again, or run the tokenscope-setup skill.`
  }
  return { emitting: false, probe_status: http, message }
}

export function interpretLanded(result) {
  if (result && result.ok) {
    if (result.revoked) {
      return {
        landed: false,
        state: 'revoked',
        last_emission: result.lastEmission ?? null,
        message:
          'Instance is REVOKED/ended on the server — re-provision emit via the tokenscope-setup skill to start a fresh device.',
      }
    }
    if (result.lastEmission && !result.silent) {
      return {
        landed: true,
        state: 'landed',
        last_emission: result.lastEmission,
        message: `A record landed — last attribution at ${result.lastEmission} (server-confirmed).`,
      }
    }
    return {
      landed: false,
      state: 'silent',
      last_emission: result.lastEmission ?? null,
      message: result.lastEmission
        ? `No RECENT record — last landed ${result.lastEmission} but the device looks silent now. Records appear ~5 min after a session (OTLP ingest lag); if you've used Copilot recently and this persists, check emission above.`
        : 'No record has landed yet for this device. Records appear ~5 min after a session completes (OTLP ingest lag); run a Copilot session, then re-check.',
    }
  }
  const reason = (result && result.reason) || 'unknown'
  let message
  if (reason === 'not-configured') {
    message =
      'Landed check unavailable — no ~/.tokenscope/config.copilot-cli.json (run the tokenscope-setup skill first).'
  } else if (reason === 'no-token') {
    message =
      'Landed check unavailable — no cached emit access token yet. The emission probe mints one; re-run after it succeeds.'
  } else if (reason === 'fetch-failed' || reason.startsWith('http-')) {
    message = `Landed check UNCONFIRMED — could not reach the health endpoint (${reason}). Often transient/offline; emission auth above is the primary signal.`
  } else {
    message = `Landed check UNCONFIRMED (${reason}).`
  }
  return { landed: false, state: 'unconfirmed', last_emission: null, message }
}

export function parseNeedsTaggingCount(raw) {
  const s = (raw ?? '').toString().trim()
  if (s === '') return null
  const n = Number(s)
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) return null
  return n
}

export function interpretAttribution({ landed, needsTaggingCount }) {
  if (!landed || landed.landed !== true) {
    return {
      attributed: null,
      state: 'n/a',
      needs_tagging_count: needsTaggingCount ?? null,
      message:
        'Attribution not evaluated — nothing has landed to attribute yet (see the landed check).',
    }
  }
  if (typeof needsTaggingCount === 'number' && needsTaggingCount > 0) {
    return {
      attributed: false,
      state: 'unbound',
      needs_tagging_count: needsTaggingCount,
      message: `Spend LANDED but is UNBOUND — ${needsTaggingCount} session${needsTaggingCount === 1 ? '' : 's'} need${needsTaggingCount === 1 ? 's' : ''} tagging. Landing is NOT attribution: this spend reconciles to no project (and, multi-org, to no tenant). Bind it with the tokenscope-project skill (commit a .tokenscope) or tag_session, then re-check.`,
    }
  }
  if (needsTaggingCount === 0) {
    return {
      attributed: true,
      state: 'attributed',
      needs_tagging_count: 0,
      message:
        'Spend landed AND attributed — no untagged sessions (my_usage needs_tagging_count = 0).',
    }
  }
  return {
    attributed: null,
    state: 'unknown',
    needs_tagging_count: null,
    message:
      'A span landed, but whether it ATTRIBUTED is UNKNOWN from this local probe — landing is not attribution. Call the `my_usage` MCP tool and read `unallocated.needs_tagging_count`: 0 = attributed/healthy; > 0 = spend is landing untagged (bind via the tokenscope-project skill).',
  }
}

export function interpretManagedTelemetry(managed) {
  if (managed.classification === 'hostile') {
    return {
      hostile: true,
      state: 'hostile',
      source: managed.source,
      message: `Enterprise-managed Copilot telemetry settings (source: ${managed.source}) are HOSTILE to the file exporter — Copilot itself may be told to disable telemetry, or to export to a different collector, regardless of a valid TokenScope credential. This is a POLICY block, not a credential problem; ask your GitHub enterprise admin about the managed telemetry configuration.`,
    }
  }
  if (managed.classification === 'benign') {
    return {
      hostile: false,
      state: 'benign',
      source: managed.source,
      message: `Enterprise-managed Copilot telemetry settings (source: ${managed.source}) are present but compatible with the file exporter (only resourceAttributes/serviceName/captureContent-shaped fields).`,
    }
  }
  if (managed.classification === 'none') {
    return { hostile: false, state: 'none', source: managed.source, message: 'No enterprise-managed Copilot telemetry setting found on this device (file-based and native-MDM channels checked).' }
  }
  return {
    hostile: null,
    state: 'unknown',
    source: managed.source,
    message: `Could not confirm whether an enterprise-managed Copilot telemetry setting is active (checked: ${managed.checkedPaths.join(', ') || 'none'}). ${managed.serverManagedNote}`,
  }
}

// why(security): never surface the bearer the helper mints; read only whether one was minted
export function probeEmissionAuth(stateD, spawnOpts = {}) {
  const cfg = readJson(resolveStorePath('copilot-cli', stateD))
  if (!cfg) {
    return {
      emitting: false,
      probe_status: null,
      message:
        'Not configured — no ~/.tokenscope/config.copilot-cli.json. Run the tokenscope-setup skill (provision_emit + local redeem), then re-check.',
    }
  }
  const hasCreds = Boolean(
    cfg.bearer_endpoint &&
    cfg.oauth_token_endpoint &&
    cfg.oauth_client_id &&
    cfg.oauth_refresh_token,
  )
  if (!hasCreds) {
    return {
      emitting: false,
      probe_status: null,
      message:
        'Not fully provisioned — config.copilot-cli.json is missing emit credentials (bearer_endpoint / oauth_*). Re-run the tokenscope-setup skill.',
    }
  }

  const platform = spawnOpts.platform ?? process.platform
  const helperPath = join(__dirname, helperScriptName(platform))
  if (!existsSync(helperPath)) {
    return {
      emitting: false,
      probe_status: null,
      message: 'Headers helper not found — is the plugin installed correctly?',
    }
  }

  const env = {
    ...process.env,
    TOKENSCOPE_BEARER_ENDPOINT: cfg.bearer_endpoint,
    TOKENSCOPE_OAUTH_TOKEN_ENDPOINT: cfg.oauth_token_endpoint,
    TOKENSCOPE_OAUTH_CLIENT_ID: cfg.oauth_client_id,
    TOKENSCOPE_OAUTH_REFRESH_TOKEN: cfg.oauth_refresh_token,
  }
  const spawn = emitHelperSpawn({
    helper: helperPath,
    stateDir: stateD,
    tool: 'copilot-cli',
    platform,
    env,
    powershell: spawnOpts.powershell,
  })
  if (!spawn) {
    return {
      emitting: false,
      probe_status: null,
      message: 'Windows PowerShell (powershell.exe) not found — the headers helper cannot run on this device.',
    }
  }
  const res = spawnSync(spawn.file, spawn.args, {
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let hasAuth = false
  try {
    hasAuth = Boolean(JSON.parse(res.stdout || '{}').Authorization)
  } catch {
    // Unparseable helper output → treat as no auth; `hasAuth` stays false.
  }
  return interpretEmissionProbe({
    status: res.status,
    stdoutHasAuth: hasAuth,
    sentinel: readEmitSentinel(stateD),
    degraded: readEmitDegraded(stateD),
  })
}

export const BACKLOG_STUCK_MS = 24 * 3600 * 1000

export function readSpoolBacklog(stateD, now = Date.now()) {
  const dir = join(stateD, SPOOL_DIRNAME)
  let names
  try {
    names = readdirSync(dir)
  } catch (err) {
    return err?.code === 'ENOENT' ? null : { files: null, oldest_age_ms: null, error: String(err?.code ?? 'unreadable') }
  }
  let files = 0
  let oldest = null
  for (const n of names) {
    if (!n.endsWith('.jsonl')) continue
    try {
      const m = statSync(join(dir, n)).mtimeMs
      files += 1
      oldest = oldest == null ? m : Math.min(oldest, m)
    } catch {
      /* raced with a send */
    }
  }
  return { files, oldest_age_ms: oldest == null ? null : Math.max(0, now - oldest) }
}

export function interpretUsageCapture({ env = {}, settings = null, drift = null, backlog = null } = {}) {
  const stuck = (backlog?.oldest_age_ms ?? 0) > BACKLOG_STUCK_MS || Boolean(backlog?.error)
  if (legacyForwarderActive(env)) {
    return {
      lane: 'forwarder',
      enabled: true,
      healthy: !drift && !stuck,
      drift,
      backlog,
      message:
        'Legacy file forwarder (this session was started with COPILOT_OTEL_FILE_EXPORTER_PATH). Re-run setup to move to the usage extension.' +
        (drift ? ` Usage extension sessions on this device reported drift (${drift.kind}).` : '') +
        (backlog?.error
          ? ` The usage spool cannot be read (${backlog.error}).`
          : stuck
            ? ` ${backlog.files} usage spool file(s) have been waiting over 24h to send.`
            : ''),
    }
  }
  const app = env.AI_AGENT === 'github_copilot_app_agent'
  const flagOn = settings?.enabledFeatureFlags?.EXTENSIONS === true
  const enabled = extensionsOn(app ? { ...settings, enabledFeatureFlags: { ...(settings?.enabledFeatureFlags ?? {}), EXTENSIONS: true } } : settings)
  return {
    lane: 'extension',
    enabled,
    healthy: enabled && !drift && !stuck,
    extensions_feature: app ? 'app-default' : flagOn ? 'on' : 'off',
    extension_mode: settings?.extensions?.mode ?? 'default',
    drift,
    backlog,
    message: !enabled
      ? 'The TokenScope usage extension does not load (Copilot extensions are off, extension mode is disabled, or it is switched off in /extensions): sessions are captured only from a terminal that still exports the old COPILOT_OTEL_FILE_EXPORTER_PATH (the legacy forwarder), and nothing else is. Re-run TokenScope setup (it says what to change by hand when it cannot), then restart copilot.'
      : drift
        ? `Usage extension reported drift (${drift.kind}) at ${drift.ts}: Copilot's own usage totals and the recorded calls disagree, so some usage may be missing or counted twice.`
        : backlog?.error
          ? `The usage spool cannot be read (${backlog.error}): its records can be neither checked nor sent.`
          : stuck
            ? `${backlog.files} usage spool file(s) have been waiting over 24h to send: check network access to the TokenScope ingest endpoint.`
          : 'Usage extension enabled; nothing reported missing.',
  }
}

export function composeStatus({ probe, landed, attribution, sentinel, managedTelemetry, usageCapture }) {
  const attr = attribution || interpretAttribution({ landed, needsTaggingCount: null })
  const managed = managedTelemetry || { hostile: null, state: 'unknown', source: 'unknown', message: 'Managed-telemetry check was not run.' }
  return {
    tool: 'copilot-cli',
    emitting: probe.emitting,
    probe: { status: probe.probe_status, message: probe.message },
    emission_healthy:
      probe.emitting === true &&
      (usageCapture?.lane === 'extension'
        ? usageCapture.healthy === true
        : managed.hostile !== true && usageCapture?.healthy !== false),
    usage_capture: usageCapture ?? null,
    managed_telemetry: {
      state: managed.state,
      source: managed.source,
      message: managed.message,
    },
    landed: landed.landed,
    landed_check: {
      state: landed.state,
      last_emission: landed.last_emission,
      message: landed.message,
    },
    attributed: attr.attributed,
    attribution: {
      state: attr.state,
      needs_tagging_count: attr.needs_tagging_count,
      message: attr.message,
    },
    last_failure: sentinel,
    mcp_authed: null,
    mcp_authed_note:
      'MCP-auth state is not script-readable for Copilot CLI — omitted. Confirm the query side by calling the `my_usage` MCP tool (data back = authed; "Not authenticated" = run the tokenscope-setup skill).',
  }
}

async function main() {
  const stateD = stateDir()
  const probe = probeEmissionAuth(stateD)

  let landedResult
  try {
    landedResult = await refreshLanded({ dir: stateD })
  } catch {
    landedResult = { ok: false, reason: 'fetch-failed' }
  }
  const landed = interpretLanded(landedResult)
  const sentinel = readEmitSentinel(stateD)
  const otherLaneFailure = readEmitSentinel(stateD, 'claude-code')
  const usageCapture = interpretUsageCapture({
    env: process.env,
    settings: effectiveCopilotSettings(copilotSettingsPath(process.env)),
    drift: readUsageDrift(stateD),
    backlog: readSpoolBacklog(stateD),
  })

  const needsTaggingCount = parseNeedsTaggingCount(process.env.TOKENSCOPE_NEEDS_TAGGING_COUNT)
  const attribution = interpretAttribution({ landed, needsTaggingCount })

  let managedTelemetry
  try {
    managedTelemetry = interpretManagedTelemetry(await detectManagedTelemetry())
  } catch (err) {
    managedTelemetry = { hostile: null, state: 'unknown', source: 'unknown', message: `managed-telemetry check failed: ${String(err)}` }
  }

  const status = composeStatus({ probe, landed, attribution, sentinel, managedTelemetry, usageCapture })
  if (otherLaneFailure) {
    status.claude_lane_failure = { ...otherLaneFailure, fix: 'Run /tokenscope:setup in a Claude Code session.' }
  }
  console.log(JSON.stringify(status, null, 2))
}

const isMain = isMainModule(import.meta.url)
if (isMain) {
  main().catch((err) => {
    console.error(
      JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
    )
    process.exit(1)
  })
}
