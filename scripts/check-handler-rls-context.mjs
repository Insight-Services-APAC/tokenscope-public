#!/usr/bin/env node
import { readFileSync, readdirSync } from 'node:fs'
import { resolve, dirname, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const API_DIR = resolve(root, 'server/api')

export const ALLOWLIST = new Map([
  [
    'server/api/health.get.ts',
    'Anonymous ACA liveness probe; `SELECT 1` names no table, so no policy applies.',
  ],

  // why(rls): the teammate is resolved by the oauth_token lookup RLS would gate; auth-plumbing tables are outside the FORCE set
  [
    'server/api/v1/oauth/token.post.ts',
    '§5 chicken-and-egg: the identity IS the result of the oauth_auth_code / oauth_token lookup.',
  ],
  [
    'server/api/v1/oauth/revoke.post.ts',
    '§5 chicken-and-egg, plus RFC 7009 §2.2 — "invisible" and "absent" must stay indistinguishable.',
  ],
  [
    'server/api/v1/oauth/register.post.ts',
    '§5: the first call of the flow, before any consent — no teammate exists yet.',
  ],
  [
    'server/api/v1/setup/enroll.post.ts',
    'Identity is the caller-supplied, deliberately-unverified `claimed_email`; adopting it would let a caller choose its own RLS scope. Needs a bounded enrolment identity (design decision). See the file header.',
  ],
  [
    'server/api/v1/mail/stop.get.ts',
    'Signed-out by design (spec §4: the stop link works with no sign-in), so there is no identity to carry: a refused link reads only whether this install sends mail, and answers that one yes or no, so the page offers My account, Email only when it exists.',
  ],
  [
    'server/api/v1/mail/stop.post.ts',
    'Signed-out by design (spec §4: the stop link works with no sign-in): the identity is the HMAC-signed link, verified before any query; the write goes through the SECURITY DEFINER alert_mail_stop() (mig 0195), and the audit row names that person.',
  ],
  [
    'server/api/v1/auth/dev-login.post.ts',
    'Login endpoint: the persona teammate is the identity being MINTED, not one presented. 404s off {local, sandbox} (isDemoCapableEnv), so absent wherever FORCE runs.',
  ],
  [
    'server/api/v1/instances/[instanceId]/bearer.get.ts',
    'Bearer bootstrap + the 401 CATCH path, which by construction has no identity (the credential was refused). The authenticated path runs in withMachineRls. See the file header for the phase-2 `teammate` LEFT JOIN hazard.',
  ],
  [
    'server/api/v1/instances/[instanceId]/claude-sessions.post.ts',
    'Bearer bootstrap only — the token→teammate lookup that RESOLVES the identity (§5 lane). All handler work runs in withMachineRls.',
  ],
  [
    'server/api/v1/instances/[instanceId]/end.post.ts',
    'Bearer bootstrap only — the token→teammate lookup that RESOLVES the identity (§5 lane). All handler work runs in withMachineRls.',
  ],
  [
    'server/api/v1/instances/[instanceId]/health.get.ts',
    'Bearer bootstrap only — the token→teammate lookup that RESOLVES the identity (§5 lane). All handler work runs in withMachineRls.',
  ],
  [
    'server/api/v1/instances/[instanceId]/project-resolve.get.ts',
    'Bearer bootstrap only — the token→teammate lookup that RESOLVES the identity (§5 lane). All handler work runs in withMachineRls.',
  ],

  // why(rls): the rows are not the caller's; each needs a SECURITY DEFINER function scoped to the email claim
  [
    'server/api/v1/me/provisional-instances.get.ts',
    'Cross-identity read: aggregates the SHADOW teammate\'s attribution_record. Wrong under FORCE either way; needs a SECURITY DEFINER reader.',
  ],
  [
    'server/api/v1/me/provisional-instances/[instanceId]/confirm.post.ts',
    'Cross-identity merge: re-points the SHADOW teammate\'s attribution_record. Under the confirmer\'s context it would silently move FEWER rows; failing loudly is safer.',
  ],

  // why(rls): the stall verdict is estate-wide; a viewer-lane read would give two regions different verdicts
  [
    'server/api/v1/me/home.get.ts',
    'Main payload on withRequestRls; getDb() feeds only the attribution-stall leg, a global signal a region-clamped lane would misreport.',
  ],
  [
    'server/api/v1/me/usage.get.ts',
    'Main payload on withRequestRls; getDb() feeds only the attribution-stall leg, a global signal a region-clamped lane would misreport.',
  ],

  // why(rls): a request transaction must not span third-party HTTP; these need the worker-lane restructure
  [
    'server/api/v1/admin/reconciliation/github/health.get.ts',
    'Verify ladder interleaves DB reads with GitHub HTTP; needs the §2 worker-lane restructure, not a wrapper.',
  ],
  [
    'server/api/v1/admin/reconciliation/github/unresolved.get.ts',
    'Same probe shape as github/health — DB reads interleaved with GitHub HTTP.',
  ],

])

const DIRECT_CALL_RE = /\bgetDb\s*(\?\.)?\s*\(/
const DB_IMPORT_RE = /import\s*(?:type\s*)?\{[^}]*\bgetDb\b[^}]*\}\s*from\s*['"][^'"]*\bdb(?:\/index)?['"]/

export function walkTsFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name)
    if (entry.isDirectory()) {
      walkTsFiles(full, out)
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full)
    }
  }
  return out
}

export function callsGetDbDirectly(source) {
  return DIRECT_CALL_RE.test(source) || DB_IMPORT_RE.test(source)
}

function main() {
  const files = walkTsFiles(API_DIR)
  const seen = new Set()
  let failed = false

  for (const [path, reason] of ALLOWLIST) {
    if (typeof reason !== 'string' || reason.trim().length === 0) {
      console.error(`✗ ALLOWLIST entry ${path} has no reason. Every entry must say WHY it has no RLS lane.`)
      failed = true
    }
  }

  for (const file of files) {
    const rel = relative(root, file).split(sep).join('/')
    const body = readFileSync(file, 'utf8')
    if (!callsGetDbDirectly(body)) continue
    seen.add(rel)
    if (!ALLOWLIST.has(rel)) {
      console.error(
        `✗ ${rel}: calls getDb() directly, so its queries carry NO RLS context. Put it on a lane — ` +
          `withRequestRls (server/db/request-rls.ts) for a cookie session, withMachineRls ` +
          `(server/db/machine-rls.ts) for a credential-authenticated device, or withRlsContext ` +
          `(server/db/rls.ts) when you hold an identity directly. If it genuinely has no identity ` +
          `to carry, add it to ALLOWLIST in scripts/check-handler-rls-context.mjs WITH A REASON, ` +
          `and say so in the handler's header too. See docs/design/rls-enforcement.md.`,
      )
      failed = true
    }
  }

  const stale = [...ALLOWLIST.keys()].filter((f) => !seen.has(f))
  if (stale.length > 0) {
    console.log(
      `ℹ ${stale.length} allowlist entr${stale.length === 1 ? 'y' : 'ies'} no longer call(s) getDb() directly — safe to drop (regenerate with: grep -rl 'getDb(' server/api/ | sort):`,
    )
    for (const f of stale) console.log(`  - ${f}`)
  }

  if (failed) {
    process.exit(1)
  }
  console.log(
    `✓ every server/api/** handler carries an RLS lane, except ${ALLOWLIST.size} explicitly-reasoned entries ` +
      `(see ALLOWLIST in this file / docs/design/rls-enforcement.md).`,
  )
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main()
}
