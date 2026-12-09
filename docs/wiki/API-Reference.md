# API Reference

This is the as-built HTTP API of the running TokenScope app — a Nuxt 4 / Nitro
service whose server routes live under `server/api/v1/**`. It is the contract
the dashboard, the Claude Code plugin, and the background scheduler actually
call today. It covers the routes clients and operators use; the route files
under `server/api/v1/**` are the complete list. Surfaces that were designed but
not yet built are listed separately at the end and clearly marked.

Every application route is published under an explicit `/api/v1/...` prefix —
there is no implicit-v1 fallback and no v2. The single exception is
`GET /api/health`, which is non-versioned by convention because it describes
infrastructure rather than the app contract.

## Auth model in one paragraph

TokenScope mixes four authentication schemes by surface. **Browser calls** ride
a `nuxt-oidc-auth` cookie session (Entra OIDC), decrypted and DB-enriched lazily
via `requireAuth`/`tryAuth`; every state-changing browser method additionally
requires a same-origin CSRF check (`assertSameOrigin` — GET/HEAD/OPTIONS pass,
an Origin/Referer mismatch is 403'd, and a both-absent request from a CLI or
server is allowed because it cannot ride a stolen cookie). **MCP / CLI** clients
authenticate over **OAuth 2.1**: a client-initiated PKCE consent (the
`/api/v1/oauth/*` flow + the `/api/v1/mcp` server) grants `tokenscope.read` +
`tokenscope.tag` for the MCP tools, and the read-scoped `provision_emit` tool
returns a short-TTL one-time handoff code redeemed locally at
`/api/v1/setup/redeem` for the durable emit credential (the secret never crosses
the LLM). **Emission telemetry** (the bearer-refresh and session-lifecycle
endpoints) authenticates with a short-lived OAuth `tokenscope.emit` access token
as an `Authorization: Bearer <token>`; the Azure Monitor ingest token it returns
is an app-level **Managed Identity** token, not per-developer OAuth.
**The internal worker trigger** is machine-to-machine **HMAC-SHA-256**, with a
key isolated from the session HMAC. RBAC is enforced on top via
`requireRole(event, ...roles)` and region clamping via `requireRegionScope`.
A front-door middleware rejects any request lacking a matching `X-Azure-FDID`
header when `AZURE_FRONT_DOOR_ID` is set (`/api/health` excepted). In a
VNet-integrated deployment the ACA environment is internal behind an upstream
WAF, so that env is unset and the middleware is inert — the VNet perimeter is the
edge control.

**RBAC roles** (`shared/auth/roles.ts`):
`developer | manager | admin | platform-admin`. The enum also holds `finance`
and `global-finops`, which cannot be assigned (they are not in
`SELECTABLE_ROLES`); they exist so stored rows still render a label. `platform-admin` (label "Admin") is the one admin role: cross-region, the
ONLY org-wide role, and it satisfies every `requireRole` gate. `admin` (label
"Region admin (retired)") can no longer be granted (`canAssignRole` refuses it, so
`POST /admin/teammates` and `PATCH /admin/users/{id}` answer 403 `role-grant`); a
remaining holder is a region-scoped admin, bounded by `requireRegionScope`.
"Global finance" is the label of the unassignable `global-finops`, not of the
super-admin. Company-wide reporting reach is a per-teammate
`report_access_grant` and needs no role at all.

## Errors

All handlers throw `createError(...)` carrying an **RFC-9457 Problem Details**
body under `data`: `{ type, title, status, detail }`. Type URIs use the
`https://tokenscope.example.com/errors/<slug>` namespace (e.g.
`.../errors/not-a-member`). The h3 dispatcher writes the response envelope.

See also: [Authentication & Security](Authentication-and-Security.md),
[Data Model](Data-Model.md).

---

## MCP server & OAuth 2.1 (the client backbone)

The Claude Code attribution path is an **MCP-first OAuth** flow. The plugin
registers a remote MCP server at `/api/v1/mcp`; one browser PKCE consent grants
`tokenscope.read` + `tokenscope.tag` for the tools, and device emit is
provisioned via a secret-isolating handoff (`provision_emit` →
`/api/v1/setup/redeem`). Both shipped clients use it: the Claude Code plugin
(CLI and the Claude Desktop Code tab) and the Copilot plugin
(`copilot-plugin/.mcp.json`). Other MCP clients are
unvalidated.

| Method | Path | Auth gate | Purpose |
|---|---|---|---|
| ANY | `/api/v1/mcp` | OAuth Bearer (`tokenscope.read`/`tag`) | The Streamable-HTTP MCP server. A request with no/invalid token → 401 + `WWW-Authenticate` pointing at the protected-resource metadata. Exposes tools (`list_my_projects`, `list_activity_types`, `my_usage` (which also returns the caller's own `insights` and `trials`, as on My usage), `tag_session`, `resolve_repo_project`, `provision_emit`) and prompts (`tokenscope-setup`, `tag`, `project`, `usage`). |
| GET | `/api/v1/oauth/authorize` | Entra cookie session | Gates the user's Entra session, validates `client_id`/`redirect_uri`, then 302s the browser to the consent page (`/oauth/authorize.vue`). |
| POST | `/api/v1/oauth/authorize` | cookie + CSRF (same-origin) | The consent grant: on `Accept: application/json` returns `{ redirect_url, outcome }` as data — the callback URL plus an explicit `outcome` (`code` with the raw `code`, `denied`, or `error` with `error`/`error_description`); consumers act on `outcome` and never parse the URL, since a registered redirect_uri may carry any query params; on a form post, 302s. Reuses `issueAuthCode` (teammate-bound, PKCE-carried). Handles deny. A session that is an **assumed identity** (persona override) is refused with a JSON `403 access_denied` before the client/`redirect_uri` lookup — so the refusal can never become a redirect, and no impersonator can mint a durable credential in the impersonated teammate's name. |
| POST | `/api/v1/oauth/code-status` | cookie + CSRF (same-origin) | `{ code }` → `{ redeemed }`: whether the caller's own auth code has yielded a token at `/oauth/token` (a failed exchange reads `false`). Polled by the consent page to detect an unreachable loopback redirect and fall back to paste-back. A code that is unknown or another teammate's reads `false` (no existence oracle). |
| POST | `/api/v1/oauth/token` | PKCE code / refresh token | Exchange an authorization code (+ verifier) or refresh token for an access token (RFC 6749 + 7636). Non-rotating refresh. |
| POST | `/api/v1/oauth/register` | none (RFC 7591) | Dynamic client registration; always writes a non-internal client. |
| POST | `/api/v1/oauth/revoke` | client-creds + raw token (RFC 7009) | Client-side token revocation (the machine path; the user-facing revoke is `/me/grants/{id}/revoke`). |
| POST | `/api/v1/setup/redeem` | handoff code = auth | Redeem the one-time, ~5-minute emit-provisioning handoff minted by `provision_emit` (atomic single-use, no cookie/CSRF) for the durable emit credential + the Claude OTel telemetry bundle. The durable secret is fetched here process→server, never over MCP. Optional `X-TokenScope-Setup-Mode: full | emit-only` (emit-only = the Windows PowerShell redeem without Node) is recorded as `instance_attestation.setup_mode`, diagnostics only. |
| GET | `/api/v1/connect/config` | cookie/OIDC | What the connect dialog shows for **this** deployment: the admin Client connection policy (defaults when unset), the deployment's public origin (pinned `APP_PUBLIC_ORIGIN`, else the trusted Front Door/loopback request origin; `origin: null` with a reason otherwise — the request Host is never echoed), the MCP URL, the plugins' built-in defaults, and `claudeMarketplaceUrl` (this deployment's own marketplace, or null when the routes below would refuse). `no-store`. |
| GET | `/api/v1/plugin/marketplace.json` | anonymous | This deployment's own Claude Code marketplace (`/plugin marketplace add <this URL>`): one `tokenscope` plugin with an `archive` source and its sha256 pin. Needs no Git on the client. The origin is the same server-vouched one as `connect/config`; `503` when it is unset, `http:` or loopback/link-local (Claude Code refuses those archive URLs), or when the plugin cannot be packaged. No database access. `no-store`. |
| GET | `/api/v1/plugin/tokenscope-<version>-<sha8>.zip` | anonymous | The plugin archive that marketplace.json pins: the image's `plugin/` directory, with this origin written into `server_url`'s default, the `.mcp.json` MCP URL (a literal, which Claude Desktop's `/mcp` Connect needs) and `DEFAULT_API_BASE`. Deterministic, so every replica of one image serves the same bytes. Any other name is `404` (a rollout cannot pair a pin with other bytes); `503` as above, or if `enrollment-secret.mjs` carries a value. `immutable`. |
| POST | `/api/v1/setup/enroll` | bundled enrollment secret = auth | The **no-login, emit-on-install** enroll path: a privately-distributed plugin bundles a rotatable enrollment secret and calls this on install (no OAuth, no human) to mint a durable emit-only credential + the OTel bundle, bound to a server-chosen instance and a **provisional** shadow teammate keyed on the claimed email. A bad/expired secret is the only 401 (no existence oracle); response shape is constant regardless of whether the email exists. Usage emits immediately as `identity_state=provisional` until the human signs in and confirms. Two capacity caps guard the create branch — a global one and a per-claimed-email one (`MAX_PROVISIONAL_INSTANCES` / `MAX_PROVISIONAL_INSTANCES_PER_EMAIL`) — and either returns `429`. Both count only **live** provisional instances: a row that has ended or been purged is not a device and consumes no quota. Every call mints a fresh provisional instance and credential, so each re-enrol takes a slot until its idle window ends; an existing instance's id or credential is never returned, revoked or rotated, because the caller is unauthenticated. |

Discovery metadata is served at the origin root:
`GET /.well-known/oauth-authorization-server` (RFC 8414) and
`GET /.well-known/oauth-protected-resource/...` (RFC 9728).

## Sessions

The instance (device) telemetry lifecycle: bearer refresh for ingest, delivery
self-check, and session teardown. The bearer/health/end endpoints authenticate
with the short-lived OAuth `tokenscope.emit` access token, not the cookie.

| Method | Path | Auth gate | Purpose |
|---|---|---|---|
| GET | `/api/v1/instances/{instanceId}/bearer` | OAuth emit Bearer | Mint/return an app-level Managed-Identity Azure Monitor ingest token for Claude's `otelHeadersHelper` (single-header `{ Authorization }` shape). Each mint is an authenticated heartbeat (owner-checked) and stamps grant activity. Response header `X-TokenScope-Bearer-Expires-At` (epoch seconds): the helper caches the bearer against it and reuses it while TokenScope is unreachable. Optional client headers `X-TokenScope-Plugin-Version`, `-Client-Version`, `-Client-Platform`, `-Client-Surface` are recorded on the device, diagnostics only. |
| GET | `/api/v1/instances/{instanceId}/health` | OAuth emit Bearer (instance-bound) | This device's own delivery beacon, so a client can answer "did my telemetry actually LAND?" with the credential it already holds. Returns `last_emission` (`MAX(attribution_record.ts_event)` for THIS instance — null until the read path delivers), `last_bearer_at`, `ts_start` (the enrolment's start, which is what lets a client tell a seconds-old enrolment whose first record is still in flight from one that has never landed at all), `silent` and `revoked`. Instance-scoped: another instance's records never count toward it. Runs in the machine RLS lane — the emit credential resolves the identity, since there is no cookie session. |
| POST | `/api/v1/instances/{instanceId}/end` | OAuth emit Bearer | End an instance (sets `ts_actual_end`); idempotent, returns 204. |
| POST | `/api/v1/instances/{instanceId}/claude-sessions` | OAuth emit Bearer | Body `{ "claudeSessionId": "<uuid>" }`: this Claude session runs on this instance (sent by the plugin's SessionStart hook). The read joiner books the session's usage to it when it is the same teammate's. Idempotent, 204; 400 for a malformed id; 404 for an instance you do not own; 401 for an ended one; 429 past 60 new sessions an hour. |
| GET | `/api/v1/instances/{instanceId}/project-resolve?code_hash=` | OAuth emit Bearer (instance-bound) | Is this project `code_hash` billable for the bearer's teammate on this deployment? The plugin uses it to warn when a repo's `.tokenscope` names a project that is not billable where it emits. |
| DELETE | `/api/v1/instances/{instanceId}` | cookie + CSRF + `admin` + region scope | Admin force-end of an instance, bound to the region its teammate sits in now (the same boundary `GET /admin/instances` lists by); returns 204. |

## Me / self-service

The signed-in user's own surface. All reads use `requireAuth` (cookie/OIDC);
state-changing methods add CSRF. Identity resolution spans the primary
`teammate.email` plus linked `teammate_identity_map` rows.

The needs-tagging worklist (`me/sessions/untagged` + `me/unaccounted/**` +
`me/worklist/bulk`) and the **Activity** list (`me/activity`) render on **both**
Home and **My usage** — Home is where tagging pressure lands, My usage is the
self-depth surface. One set of components serves both, so there is one
implementation of the tagging contract and the endpoints below are called
identically from either page.

The two lists answer different questions and both are needed. The **worklist is
a task list** — what still awaits a decision, so it filters `project_id IS
NULL`. **Activity is a record** — what happened, decided or not.

Worklist order is **newest activity first, with a unique tiebreaker** (session
id for the session queue, row id for the day queue). The tiebreaker is part of
the contract, not a detail: both queries are `LIMIT`-bounded, so without one,
rows sharing a timestamp order arbitrarily and an item can fall outside the
limit on some requests and not others — invisible on a list people work
through.

| Method | Path | Auth gate | Purpose |
|---|---|---|---|
| GET | `/api/v1/me/home` | cookie/OIDC | Month-to-date project-bucket split (cost, tokens, allocation, `is_active_now`, source, freshness) — the **Home** dashboard payload. Also carries `has_ever_emitted` — the onboarding CTA's operand, answered on the **OTel lane alone** (`EXISTS` over `attribution_record`, all-time and unfiltered). It is deliberately NOT "has any record": Activity is a union that includes API-reported provider days, so a Copilot-only teammate who has never emitted would otherwise read as an onboarded one. Carries `attribution_stall` (`{ since } \| null`) — non-null while people are emitting but attribution has landed no rows for the stall window (shared decision with the `ops-alert` worker, `server/usage/attribution-stall.ts`); the client renders the degradation banner from it. `freshness_minutes_ago` is `null` (never a fabricated `0`) for a teammate who has never emitted. |
| GET | `/api/v1/me/home/recent` | cookie/OIDC | Rolling-window (`window=7\|30\|90`, default 30) spend snapshot over `attribution_aggregate` for **Home**'s "recent spend" strip: `total_cost_usd`, `total_tokens`, `active_days`, `cost_per_active_day`, daily `series`, `by_model`. NO budget/quota framing (that stays month-to-date on `/me/home`). |
| GET | `/api/v1/me/projects` | cookie/OIDC | Projects the caller is a current member of (powers the quick-assign picker). |
| GET | `/api/v1/me/capabilities` | cookie/OIDC | `{ can_create_projects, pm_own_region_only, region_id }`: whether the caller is an active teammate holding a live Project managers list grant (the same holder check `POST /projects` makes, so the two agree), the `projects.pm_own_region_only` switch, and the caller's region. My projects uses it to offer **New project** or **Request a project**; `POST /projects` still makes its own check, including the own-region switch. |
| GET | `/api/v1/me/project-requests` | cookie/OIDC | The caller's own project requests: every pending one, oldest first, then the 50 most recent decided ones, newest first. Each row carries the proposal, the decision, and the created project's current code and name once approved. |
| POST | `/api/v1/me/project-requests` | cookie/OIDC + CSRF | Ask for a new project: `display_name`, `type`, `region_id`, `cost_owning_unit_id`, `budget: { amount_usd, from, to }` and `justification` are required; `suggested_code`, `wbs_code`, `end_date` and `proposed_pm_teammate_id` (default: the caller) are optional; unknown fields are 400. `idempotency_key` (optional, a UUID the client generates once per form fill) makes a resend safe: a repeat from the same caller with a key already used returns that request as it is now and files, audits and notifies nothing; the same key with different content is 422. Keys are scoped to the caller, so another person's key never matches. The Business Unit must be an active cost-owning unit in that region and the proposed PM an active, confirmed teammate (422 otherwise). A person may have at most 20 pending requests; another is 409 until one is decided or withdrawn. Audited `project-request-created`; sends a `project-request` inbox item to the Admins and any Region admin of that region. |
| POST | `/api/v1/me/project-requests/{id}/withdraw` | cookie/OIDC + CSRF | Withdraw the caller's own pending request. 409 when it is no longer pending; someone else's request is 404. Audited `project-request-withdrawn`. |
| GET | `/api/v1/me/activity` | cookie/OIDC | **Activity** — ONE list holding both kinds of record the platform can hold about the caller: OTel-observed **sessions** and **provider-recorded days** (`unaccounted_usage`), tagged or not, dismissed or not. Filters (`kind=all\|session\|provider-day`, `tool`, `project` = project CODE, `tagged=all\|tagged\|untagged`, `from`/`to` as inclusive **UTC** days, validated as REAL calendar days — `2026-02-31` is a `400`, not a `500`) and keyset paging (`cursor`, opaque; `limit` default 25, max 100). Both rows kinds sort on ONE key — the **UTC day** — and each branch of the union is bounded independently, so a heavy session user's provider-days can never be crowded out. **Grain:** a session row carries `ts_last` (a real instant, rendered in the viewer's zone); a provider-day row carries **no timestamp field at all** — no instant exists at day grain and a synthesised `00:00` would be a fabricated measurement. **Tokens may be `null`.** A provider-recorded day carries the token quantity the provider reported, and GitHub's `ai_credit/usage` reports none at all (Copilot is metered in ai-credits), so every Copilot day ships `tokens: null` — "not reported", never a measured `0`. A session row's tokens are OTel-observed and always a number. The response does **not echo the applied filters**; list/CSV parity comes from one shared filter schema. **The list claims non-duplication, not conservation, and returns NO total**: the two kinds are different quantities (a session's ledger cost vs. a day's reconciled residual `max(0, API day total − Σ OTel captured)`), so summing across them would mean nothing. Month totals stay on `/me/usage`. An unrecognised `cursor` is a `400`, never a silent restart. |
| GET | `/api/v1/me/activity/export` | cookie/OIDC | The same list as CSV under the **same filters** (`limit` default 1000, max 5000). The filter set is identical by construction; the ROW SET may be shorter — a match larger than `limit` is truncated to the newest `limit` rows. "Matches what you are looking at" is a claim about the filters, not about completeness, read through the same keyset walk so the file and the screen cannot disagree. Columns: `kind,id,day,when,tool,project_code,project_display_name,activity,tokens,cost_usd`; `when` is **empty** for a provider-recorded day. Formula-injection-escaped. The filename carries no date — the server owns the clock and this is not a windowing path. Note the routing: a static segment outranks a parameter, so `export` resolves here rather than at `/me/activity/{activity}`; the cost is that an activity label of exactly `export` is not reachable through the drill-down URL. |
| GET | `/api/v1/me/sessions/untagged` | cookie/OIDC | Caller's recent OTel sessions and provider-recorded days not yet attributed to a project (the retroactive-tagging worklist), plus the dismissed set. Separate from `/me/activity`: this is the TASK list (`project_id IS NULL` by definition), Activity is the RECORD. |
| GET | `/api/v1/me/sessions/suggestions` | cookie/OIDC | Read only. Suggested projects for the caller's worklist rows, by a fixed rule over the caller's OWN explicit tags (`project_basis` `person-tag`; a project placed automatically never counts) (no model): per device (sessions) and per tool (provider-recorded days), at least 3 tags in the last 30 days and at least 70% on one project the caller is a current member of and that has not ended. Returns `{ devices: [{ instance_id, project_id, project_code, project_name, matched, of }], tool_days: [{ tool, ... }] }`. Accepting is the ordinary `worklist/bulk` tag call, one per project. |
| POST | `/api/v1/me/sessions/{sid}/assign` | cookie/OIDC + CSRF | Retroactively tag an untagged session to a project (triple gate: project exists, caller is a member, session email is one of the caller's identities); attribution runs on the next scheduled tick. |
| GET | `/api/v1/me/unaccounted/{id}` | cookie/OIDC | Full drill-down for one of the caller's provider-recorded days (`ProviderDayDetail`) — the counterpart of `/me/sessions/{sid}` for the unit that has no session: model mix, token lanes, cost by model and requests, read from the provider's own `provider_usage_fact` rows for that (teammate, day, tool). Ownership is the query's `WHERE` — a foreign or unknown id 404s identically, so neither can be probed. |
| POST | `/api/v1/me/unaccounted/{id}/assign` | cookie/OIDC + CSRF | Tag a provider-recorded day (`{ project_id?, activity? }`, at least one present) — the same correction primitive as a session tag, membership-gated by the same rule; `project_id: null` returns the day to needs-tagging; `activity` omitted = preserved, `null` = cleared. Ownership + ended-budget + membership gates, then update + audit, atomically. |
| POST | `/api/v1/me/worklist/bulk` | cookie/OIDC + CSRF | Apply ONE decision (`tag` / `dismiss` / `restore`) to a set of needs-tagging items — conversations and/or provider-recorded days — in one atomic transaction: ownership pre-flight on every item, all gates first, nothing changed if any item fails. Dismissal changes no money: the spend stays unallocated and still charges to the caller's cost centre. `only_undecided: true` (what Accept sends) tags only items still undecided when the write happens and returns `skipped_decided`. |
| GET | `/api/v1/me/grants` | cookie/OIDC | The caller's own authorized OAuth connections (`oauth_token` rows): client name, plain-language scopes, derived state (active/inactive/revoked/expired), `created_at`, `last_used_at`, and `is_emit`. Owner-scoped. |
| POST | `/api/v1/me/grants/{id}/revoke` | cookie/OIDC + CSRF | Revoke one of the caller's own grants (404 if not theirs). Revoking an emit grant also ends its instance so the silence is expected. |
| GET | `/api/v1/me/quarantined-spend` | cookie/OIDC | The caller's sessions whose spend lacks covering emit-heartbeats ("unverified spend") pending reconciliation. |
| GET | `/api/v1/me/identities` | cookie/OIDC | Caller's primary email plus linked identity-map rows (with `verified`, `source`). |
| POST | `/api/v1/me/identities` | cookie/OIDC + CSRF | Self-link another identity (Claude/GitHub/client email) so its spend attributes to the caller; rows are `source='self'`, unverified, audited. At most 10 self-linked identities per teammate (409 beyond; unlink one first). |
| DELETE | `/api/v1/me/identities/{id}` | cookie/OIDC + CSRF | Unlink one of the caller's own self-linked (`source='self'`) identity rows; directory-sync and admin bindings 404 (only an admin removes them). The primary email is not a map row and cannot be removed here. |
| GET | `/api/v1/me/inbox` | cookie/OIDC | List the caller's inbox items, newest first (filters: `ack_state` incl. open/closed shorthand, `category`, `group`, `severity`, `limit` up to 200, default 50). `total` counts every match; `next_cursor` is set when more match than this page, and is passed back unchanged as `cursor` (same filters) for the next page; a cursor the server did not mint is 400. Also `group_counts` and `viewer_is_admin`. |
| PATCH | `/api/v1/me/inbox/{id}` | cookie/OIDC + CSRF | Change `ack_state` (read/acknowledged/dismissed/resolved) on one's own item; audited. |
| POST | `/api/v1/me/inbox/bulk` | cookie/OIDC + CSRF | Change several of one's own items at once. `{ ids (1-200), ack_state: read \| resolved \| dismissed }` changes those ids; Mark read changes only unread items. `{ all_unread: { category?, group?, severity? }, ack_state: 'read' }` marks every unread item matching those filters. Another teammate's id, or an item already in that state, is left as it is and listed in `not_changed`. One transaction, one `inbox-acked` audit row per changed item. Returns `{ ack_state, changed, not_changed }`. |
| POST | `/api/v1/me/inbox/{id}/route` | `admin`/`platform-admin` + CSRF | Forward an inbox item to another (active) recipient and resolve the source; audited. |
| GET | `/api/v1/me/usage` | cookie/OIDC | The caller's own usage-detail view — the **My usage** page (teammate-scoped). Accepts the report window vocabulary (`month=YYYY-MM` XOR `from`/`to`, resolved via `resolveReportWindow`) beside the trend card's own `window=30\|90`; `lane=usage\|chargeback` selects the lens. Payload: `headline`/`disclosure`, `hero_tiles` (the four window-scoped KPI tiles with same-elapsed MoM deltas and named delta-empty reasons — the page's only hero), `context_residency` (spend by provider-reported context-window band + reason-typed un-banded remainder), `session_economics` (OTel-arm conversation distribution: median/p90/top-3 share), `model_mix` (reason-typed Top-models rows + the mix's own denominator), `where_it_went` (per-project contribution rows with the PROJECT's window total + allocation, plus one untagged remainder), `engagement` (`claude` and `copilot` columns, each in its own vocabulary; `null` = empty state). `hero_tiles.window` echoes the resolved window and carries `spark_partial` — whether the tiles' sparks END on a still-filling day (the axis runs to `min(to, today)`). It is stated by the server because nothing else on the echo can distinguish a finished month from the current month's last day, and a client that guessed from the frame would draw the "still accruing" mark on completed days. Home also reads `disclosure`; /usage renders it behind the lane toggle's (i). Tagged-activity chips on the page open the activity drill-down. `page_freshness.settled_source` names which lane served the SETTLED days, **per basis** — `{ page, month_to_date, previous_period }`, each `rollup` (from `usage_rollup_daily`, with today always from the live view) or `view` (the gate declined, so everything came from `v_complete_usage`); `previous_period` is `null` when no comparison period was read. Three keys because the gate is resolved per basis and only the window's START decides the horizon check, so a page inside the 62-day sweep can be served from the rollup while a month-to-date or comparison window reaching behind it cannot. The gate declines on a stalled rollup worker, an incomplete backfill, a window past the horizon, or a settled day the rollup has not yet caught up with. Both values are correct: the gate opens only where the two bases agree as far as recorded write timestamps can show, and declines otherwise, so a `rollup` answer is never a stale one that anything could have detected. (The one case it cannot see is a source transaction that opens before a rollup rebuild and commits after it.) The field exists so a fallback is visible rather than silent. Beside `page_freshness` the payload carries `attribution_stall` (`{ since } \| null`, same shared decision as `/me/home`) — the page's degradation banner operand. |
| GET | `/api/v1/me/usage/day` | cookie/OIDC | One of the caller's own UTC days, session by session, for the day panel opened from My usage's Daily spend chart. `day=YYYY-MM-DD` must be a real UTC day no later than today and no earlier than the chart's 90-day range, else 400. Returns each session's first and last event on that day, project, device name, and its cost on that day (the Activity list's session sum, bounded to the day), plus `still_filling` for today and `truncated` past 300 sessions. It reads only the caller's own `teammate_id` (written in the SQL, not left to row security) and takes no teammate parameter, so no other role or report can read another person's day. |
| GET | `/api/v1/me/cost-centres` | cookie/OIDC | Cost centres the caller belongs to (self-scoped). |
| GET | `/api/v1/me/activity-types` | cookie/OIDC | Activity types visible to the caller (for self-tagging). |
| GET | `/api/v1/me/activity/{activity}` | cookie/OIDC | Tag/activity drill-down (`ActivityDetail`, `window=7\|30\|90`): the caller's spend on ONE activity label broken down by model, token lane, cache economics and fidelity, plus the session list carrying the tag (cost desc). Teammate-scoped ledger read (activity is not an aggregate dimension); an unused label returns an empty breakdown (no `404`). Surfaced by the **activity drill-down drawer**, whose session rows hand off to the session drawer. |
| GET | `/api/v1/me/recap` | cookie/OIDC | The caller's last-month review on Home. Days 1 to 7 of a UTC month only; otherwise `{ show: false, reason }`. When shown: `{ show: true, month, previous_month, first_view, total_usd, previous_total_usd, change_pct, thin, habits, tone, sentence, experiments }`. `first_view` is true until the browser reports the full review shown (`/recap/seen`); Home then shows one line below this month. `habits` are the caller's own shares against their previous month (`on-project`, `cache-reuse`, `right-sized`; a habit with no data is left out, and a month with fewer than 5 active days has none). `experiments` are the month's own insight findings as "when X, do Y" steps with a playbook link, largest estimated saving first; empty means nothing to change. A month the caller dismissed answers `show: false`. |
| POST | `/api/v1/me/recap/dismiss` | cookie/OIDC + CSRF | Dismisses the recap the person saw. Body `{ month: "YYYY-MM" }`, the recap's month; anything but the month before the server's today answers `409`, so a tab left open into the next month hides nothing. Returns `{ dismissed: true, month }`. |
| POST | `/api/v1/me/recap/seen` | cookie/OIDC + CSRF | Records that the person saw the full review, so later visits that month, on any device, get the one-line form. Body `{ month: "YYYY-MM" }`; anything but the month before the server's today answers `409`. Returns `{ seen: true, month }`. |
| GET | `/api/v1/me/projects/summary` | cookie/OIDC | Summary rollup across the caller's projects (MTD). Each card carries `mine_mtd_usd` (the caller's own slice, same lane/window/provisional option as the card total) and `spark` (same-window per-day series); the response carries `untagged_usd` — the caller's taggable-but-untagged MTD spend behind the list band's worklist pull-through. Card totals and sparklines take whole settled days from the daily rollup and today live (issue 751); `totals_freshness` (`state`: `current`, `updating` or `behind`; `as_of`: the rollup's last run) says how current they are, at the least current card, and a card carries its own `totals_freshness` only when it is not current. `null` when the month was read live (the rollup was never built, or the month starts beyond its refresh horizon). `/api/v1/me/usage` carries the same on `where_it_went` and its rows. |
| GET | `/api/v1/me/projects/{code}` | cookie/OIDC | Detail for one project, keyed by project code. Admits a current member (`viewer.access: 'member'`), an active `cou_owner` of the project's lead cost-owning unit (`'cou-owner'`), or `platform-admin` / the region admin of the project's region (`'admin'`, aggregates only, like a cost-centre owner); anyone else gets the same 404 as a missing project. `viewer.can_manage` is true for a current PM of the project or such an admin, and drives the page's **Manage** section. Windows on the report vocabulary (`?month=YYYY-MM` XOR `?from&to`; default = current month). Payload: `window` (bounds + `days_elapsed`/`days_in_window` pace operands), `budget.window_cost_usd`, `hero` (active/assigned member counts + per-tile MoM deltas paced on the data frontier, with a named `empty_reason` when withheld), reason-typed `mix.by_model` rows for the Top-models panel, `mix.by_activity`, windowed `series_by_model`, team, untagged pressure, and the chip-row operands (`providerStates`, `coverage`). **`?window=30\|90`** (default 30) governs the Daily-burn card ALONE: it returns `burn` — `window_days`, `from`/`settled_to`/`to`, a trailing `series_by_model`, `advisory_cost_usd` and `advisory_basis`. The bounds span `window_days` SETTLED days (`from`…`settled_to`) plus the still-filling `to` day beyond the settled edge, which is exactly the axis the chart draws — so a "30d" card spans 31 dates by design, the last one drawn partial and excluded from means. `advisory_cost_usd` is tier-2 / telemetry-only spend over that same trailing window (rendered as the chart's footer, omitted entirely at zero) and is **`null`, not `"0.00"`, when `attribution_aggregate` holds no row for the window** — an un-materialised rollup is not a measured zero. `advisory_uncovered_days` counts the window's SPENDING days the rollup provably has not covered (days the ledger series carries and the aggregate holds no row for) — non-zero means the figure is **not** a window total and the client must not present it as one. `advisory_basis` (`otel-aggregate-all-identities`) names the population that sum covers: the aggregate has no identity dimension, so unlike the chart above it the figure includes provisional identities, and it is OTel-only (no reconciliation or ingest-only arms). The trailing bounds are resolved from the request clock, so the series and its footer describe the same days; nothing else on the payload moves with it. `lane=usage\|chargeback` (default `usage`) is echoed as `lane`; `chargeback` skips every attributed read and returns `viewer`, `project`, `window`, `lane` and `chargeback` (`total_usd`, daily `series`, `contributors` named only for a member, Anthropic `settling`): the project's rows of `v_finance_project_overlay`, bill dollars only (the split is described in `Reporting.md` §1; type `shared/reports/project-chargeback.ts`). Members also get `team.change` (absent for a Business Unit owner who is not a member): `{ label, days, empty_reason, mover_sentence, mover_teammate_id, members: { <teammate_id>: { previous_usd, current_usd, change_pct, change_usd } }, can_ask }`. The current side is the selected window's settled UTC days; the previous side is the same number of days of the month before (month window) or just before the range (custom range). `change_pct` is null when the earlier side was 0. |
| GET | `/api/v1/me/projects/{code}/outlook` (and its reports-depth twin, `reports/project/{code}/outlook`) | cookie/OIDC (same door as the project page) | The project's budget status, pace and month-end forecast. Optional `month=YYYY-MM`, `from`, `to` (UTC days) follow the page window: a closed month is read whole against that month's budget (`frame.closed_month`, no forecast, no prefill, no pending requests); a custom range keeps the live frame and sets `frame.range_note`, which names the month or the project's life dates it answers for; this month and no parameter are unchanged. A malformed value is 400. `forecast_end_usd`, `used_pct`, `chart.forecast` and `chart.pace_end_usd` are null whenever `dollars_incomplete` is set (any month in the window with an unpriced Microsoft 365 Copilot credit price, or an agent-cost gap). `budget_request_prefill: { amount_usd, reason } \| null` is the amount (the overshoot rounded up to the next $50) and reason the "Request more budget" form opens with, or null when no overshoot is forecast. |
| POST | `/api/v1/me/projects/{code}/team/ask` | cookie/OIDC + CSRF (same-origin) | Body `{ teammate_id, month? \| from?, to? }`. "Ask them about it" on the team table. A manager of the project who is also a member only (a plain member or a Business Unit owner: 403; a stranger: 404). Puts one `sent-to-you` inbox notice per person per UTC day naming the project, window and change; the figures are recomputed on the server. 400 for asking oneself, 404 for a person not on the project, 422 for a person who has never signed in or whose usage did not rise. Returns `{ sent, created, alreadyAsked, name }`. Audit event `project-asked-member`. |
| GET | `/api/v1/me/projects/{code}/setup` | cookie/OIDC | The project page's two manager-only panels. A manager of the project or an admin of its region (a plain member: 403; a stranger: 404). Returns `{ today, settled_through, budget_end, getting_started }`: `budget_end` is the "budget ends and nothing follows" alert (`last_budget_day`, `project_last_day`, `days_left`, and `renewal`: `monthly_usd` (the last budget's rate), `total_usd` (that rate over the `months` renewed, the amount Renew posts, since a budget is a period total), `from` and `until` (the last budget's exclusive end and the project's end as stored, exclusive), `first_day` and `last_day` in UTC, and `recent`, the project's own average over its last settled months, or null) or null; `getting_started` is the first-14-days strip with its four checks or null. |
| POST | `/api/v1/projects/{id}/budget-end-ack` | cookie/OIDC + CSRF (same-origin) | Body `{ budget_end_day }`. A manager or region admin says the budget end is meant to end. 409 if that is no longer the project's last budget day. Stored per budget end and audited (`project-budget-end-acknowledged`). Returns `{ acknowledged }`. |
| GET | `/api/v1/me/projects/{code}/close-out` | cookie/OIDC (same door as the outlook) | The close-out of an ended project; 409 for a running one, 404 for a stranger. `{ project, window, spend { total_usd, people_usd, agent_run_usd, tokens, budget_usd, used_pct, sentence, dollars_incomplete? }, people { contributors, assigned_people, sessions }, untagged { conversations, cost_usd, tokens }, by_kind, by_model, members, assigned_usd, viewer { names_visible } }`. `members` is empty unless the viewer is a member of the project. |
| GET | `/api/v1/me/projects/{code}/close-out/export` | cookie/OIDC (same door) | CSV of the close-out, header `section,name,email,cost_usd,tokens,share_pct,count,model_id` (model rows: display name in `name`, raw id in `model_id`); sections `project`, `summary`, `untagged`, `kind`, `model`, `member`, `assigned`. The same rows and visibility as the JSON. |
| GET | `/api/v1/me/projects/{code}/statement?from=&to=` | cookie/OIDC (members, unit owners, region admins; 404 otherwise) | The close-out statement for any dates of a running (or ended) project, in the close-out's shape plus `window.settled_through` and `window.left_out_day`. Settled UTC days only: a `to` at or after today is cut at the last settled day and `left_out_day` names today. 400 for a bad or reversed day, no settled day in the range, or more than 1,830 days. Unit owners get totals without names. |
| GET | `/api/v1/me/projects/{code}/statement/export?from=&to=` | cookie/OIDC (same door) | CSV of the same statement, same header and sections as the close-out export, with a `summary` row naming the day left out. |
| GET | `/api/v1/me/projects/{code}/team/export` | cookie/OIDC | CSV of the project page's team-contribution table (member, cost, tokens, active days, $/active day, share, last activity), windowed like the page (`?month` XOR `?from&to`). Membership-gated: a non-member — including a cost-centre-owner observer, who never sees named member rows — gets the same `404` as a missing project. `lane=chargeback` exports the chargeback contributors (`member,email,charge_usd,share_pct`) under the same gate; the lane is echoed in the `x-spend-lane` header. |
| GET | `/api/v1/me/instances` | cookie/OIDC | The caller's own enrolled instances/devices, newest first (`limit` up to 500, `offset`). Each has its state, last usage and this month's spend; `spend=none` returns `spend_usd_mtd: null` and skips that sum, for a caller that shows state only. |
| PATCH | `/api/v1/me/instances/{instanceId}` | cookie/OIDC + CSRF | Name (or un-name) one of the caller's own devices. Body `{ "name": string \| null }`: trimmed, at most 40 characters, no control or formatting characters; empty or null clears it. Another teammate's device answers 404; a purged device 409. The name is display only and personal: never in a report or export, and cleared with the device's other personal fields by the 12-month soft purge, which clears ENDED devices only (a device still in use keeps its name). The owner can clear it at any time, revoked devices included. |
| POST | `/api/v1/me/instances/{instanceId}/revoke` | cookie/OIDC + CSRF | Self-service revoke of one of the caller's own devices: sets `ts_actual_end`, so its `/bearer` 401s and emission stops. |
| GET | `/api/v1/me/provisional-instances` · POST `/{instanceId}/confirm` | cookie/OIDC (+ CSRF on confirm) | Provisional (emit-on-install) devices that claimed the caller's email, and the explicit, audited confirm that merges one into the caller. |
| GET | `/api/v1/me/over-emission` · POST `/{id}/resolve` | cookie/OIDC (+ CSRF on resolve) | The caller's open over-emission flags (days where OTel-reported usage exceeds the provider API figure), with the day's sessions; resolve by quarantining a session, accepting the flag, or escalating it. An escalated flag reaches the inbox of the Admins and any remaining Region admin of its region (Admins only when it has no region) on the next `usage-reconciliation` run. |
| GET/PUT | `/api/v1/me/personal-subscription` · DELETE `/{tool}` | cookie/OIDC (+ CSRF on writes) | The caller's personal-subscription declarations per tool: list, declare/edit, revoke (history kept). Audited. |
| POST | `/api/v1/me/insights/{id}/ack` | cookie/OIDC + CSRF | Dismiss an insight card for the server's current UTC month. Also ends any trial of that insight. Unknown `id` → `400`. |
| POST · DELETE | `/api/v1/me/insights/{id}/try` | cookie/OIDC + CSRF | Start (POST) or stop (DELETE) trying an insight. POST records the server's UTC today as the start day and keeps an earlier start if one exists; returns `{ trying, started_on }`. DELETE returns `{ stopped }`. Unknown `id` → `400`. `GET /api/v1/me/usage` then leaves the insight out of `insights` and returns it in `trials`: `{ finding_id, title, started_on, settled_days, ready, measure, verdict, saved_usd }`. `ready` is true from 14 settled days; then `measure` is `{ label, unit: share\|count, better: down\|up, before, after }` over the 14 days before the start and the settled days since (the start day counts; at most the first 28 days, so a long trial settles on a fixed answer), `verdict` is `working`, `not-moved` or `worse`, and `saved_usd` is set only when working and the habit has a price. |
| GET | `/api/v1/me/sessions/{sid}` | cookie/OIDC | Full drill-down for one of the caller's own sessions (`SessionDetail`): model×token-type cost matrix, per-lane split (input/output/cache-read/cache-write), main-vs-aux (harness) split (the client labels each source in plain words: Your conversation, Subagents, Compacting the conversation, Summary while you were away, Prompt suggestions), cache economics (hit ratio + $ saved) and the estimated-vs-advisory fidelity split. `lane_pricing` (`recorded`, `rate-card`, `credits` or `whole-session`) and `lane_pricing_note` say whether the lanes carry money and why not: a Claude Code session whose every model has lane rates in the active Anthropic rate card is priced from it (`rate-card`); only Copilot gets the credits reason; any other unpriced session gets the whole-session line. The note is sent by the server. AR-based ownership → `404` for a foreign/unknown id. Surfaced by the **session drill-down drawer** (opened from any recent-session row). `typical` is the "Against your typical session" block: `{ month: "YYYY-MM", month_cost_usd, sessions, enough, median_usd \| null, p90_usd \| null, position: "above-p90" \| "above-median" \| "at-or-below-median" \| null, cache_write_dominates }`. `month` is the session's own UTC month (its first event) and `month_cost_usd` is what the session cost inside that month (its position is judged on that, not on its whole cost, when it ran into a later month; the drawer says so); `enough` is true from 5 sessions that month (all tools, the same rows as `session_economics` on `GET /api/v1/me/usage`); `cache_write_dominates` is true when cache writes are 50% or more of a priced Claude Code session's cost. |

## Allocations (governance)

CRUD for project budget pools. Two ways in: an org role (`manager`, `admin`,
`platform-admin`) with project/region/org-subtree scoping, or being a **current
PM of the allocation's project** (a `project_assignment` row with
`role = 'manager'` in force now), whatever the caller's org role. The PM arm
reaches only the projects that caller manages. Write methods add CSRF, lock the
project row first, and emit audit events that record which arm admitted the
caller (`via`). The org-role scope is the same on reads and writes: an `admin`
is bound to the project's region, a `manager` needs the project to be **in
their own region AND** its cost-owning unit inside their org subtree, and
`platform-admin` is unbounded. A project that fails either half gets the same
refusal, which does not say which.

| Method | Path | Auth gate | Purpose |
|---|---|---|---|
| GET | `/api/v1/allocations` | `manager`/`admin`/`platform-admin` | List budget lines in the caller's scope, paged by whole projects (`limit`/`offset` count projects; `total` projects, `total_lines` lines). Ordered by project name, newest period first. Each line carries `effective_from`/`effective_to`, `is_current` and the project's `project_budget_now` (the budget in force, as the project page shows it). |
| POST | `/api/v1/allocations` | org role in scope, or a current PM of `project_id`, + CSRF | Create the baseline budget pool (first allocation flips the project `is_onboarded`); overlapping baseline period returns a clean 409. Any other caller gets 403. |
| GET | `/api/v1/allocations/{id}` | org role in scope, or a current PM of the allocation's project | Focused row plus siblings, project metadata, assigned devs, top-up history, and last-5 audit trail. Siblings are the project's other pool rows (no `teammate_id`) whose period overlaps the focused row's. Out of scope reads as 404. |
| PATCH | `/api/v1/allocations/{id}` | org role in scope, or a current PM of the allocation's project, + CSRF | Edit a pool or top-up row (writes row plus audit event). A per-developer cap row is refused (400): caps are written only through `/split`. Changing a pool baseline's period moves the caps that share its old period to the new one. Out of scope reads as 404. |
| POST | `/api/v1/allocations/{id}/split` | org role in scope, or a current PM of the pool's project, + CSRF | Set allocation mode and per-developer caps on a pool baseline. Each cap gets the pool's exact period; caps that sum above the pool (the baseline plus the pool top-ups overlapping its period) are 422. Audited as `allocation-split-set` with the caps before and after. |
| POST | `/api/v1/allocations/{id}/topups` | `manager`/`admin`/`platform-admin`, or a current project manager of the allocation's project, + CSRF | Append a top-up row to the allocation's project pool. Any other caller gets 403. One top-up is at most $1,000,000 (400 above); a project may hold at most 50 top-ups that are live (not yet ended) or were recorded in the last 30 days (409 beyond), so back-dated top-ups count too. An approved budget request adds its top-up through the same insert, limit and audit. |

## Rollups & project reads

Aggregated read surfaces for managers. The plugin's project resolver and
repo-tagging run over MCP (`list_my_projects` and `resolve_repo_project` on the
`/api/v1/mcp` server), not REST. The finance pack is under
[Reports](#reports-the-reporting-shell) as `/api/v1/reports/finance`.

| Method | Path | Auth gate | Purpose |
|---|---|---|---|
| GET | `/api/v1/projects/{id}/consumption` | `manager`/`admin`/`platform-admin`, or a current PM of the project | MTD consumption for a project regardless of caller assignment. A current PM of the project gets its figures whatever their org role. Otherwise `admin` is bound to the project's region and `manager` to the org subtree (out-of-scope id returns 0); a caller with neither an org role nor PM standing gets 403, whether or not the project exists. |

## Projects: creating, managing and budget requests

Who may do what on a project. A **PM of a project** is a teammate with a
`project_assignment` row on it with `role = 'manager'` in force now, whatever
their org role. An **admin in scope** is `platform-admin`, or the region admin
of the project's region. The org role `manager` is neither. A **Project
managers list** holder (`project_manager_grant`) may create projects without
approval. Write methods add CSRF.

| Method | Path | Auth gate | Purpose |
|---|---|---|---|
| POST | `/api/v1/projects` | cookie/OIDC + CSRF + a live Project managers list grant | Create a project without approval, in one transaction: the project, its PM (`pm_teammate_id`, default the caller) and its baseline budget (`budget: { amount_usd, from, to }`, required). Also takes `code`, `display_name`, `type`, `region_id`, `cost_owning_unit_id`, optional `wbs_code` and `end_date`; unknown fields (including `allow_burned_code`) are 400. 403 when the caller holds no live grant, or when `projects.pm_own_region_only` is on and `region_id` is not the region the caller is placed in (or they are placed in none); the detail says which. Same validation as the admin create: the Business Unit must be an active cost-owning unit in that region and the PM an active, confirmed teammate (422), and a taken or burned code is 409. Audited `project-created` with `source: 'pmo'`. Returns `{ id, code, is_onboarded, allocation_id }`. |
| PATCH | `/api/v1/projects/{id}/timeline` | cookie/OIDC + CSRF + PM of the project or admin in scope | Set or clear the project's end date: `{ end_date: <ISO instant> \| null }`, the same value and write as the admin PATCH. Any other caller gets 403; an unknown project 404. Audited `project-updated` with before and after. |
| GET | `/api/v1/projects/{id}/budget-requests` | cookie/OIDC | `{ mine, pending, can_decide }`: the caller's own budget requests on the project (newest first, at most 20), and, for a PM of the project or an admin in scope, every pending request oldest first (`pending` is `null` for anyone else). This list, not the inbox, is the PM's work queue. 404 for an unknown project. |
| POST | `/api/v1/projects/{id}/budget-requests` | cookie/OIDC + CSRF + current member | Ask the project's managers for more budget: `{ amount_usd, reason }` (a positive dollar amount with at most two decimals, at most $1,000,000; reason 1..1000 characters). 403 for a non-member; 409 when the project has ended or the caller already has a pending request on it. Returns 201 with the row. Notifies the project's current PMs (`quota-request`), or, when it has none, the Admins and any Region admin of its region. Audited `budget-request-filed`. |
| POST | `/api/v1/projects/{id}/budget-requests/{reqId}/approve` | cookie/OIDC + CSRF + PM of the project or admin in scope | Approve a pending request, for the amount asked or `amount_usd`, with an optional `note`. Adds a `top-up` of that amount on the pool baseline in force, through the same insert, limit and audit as `POST /allocations/{id}/topups`; on a `per_dev_fixed` project it also raises the requester's cap with the pool's period by the same amount (a requester with no cap gets none). 409 when the request is no longer pending, the project has ended, the requester is no longer a member, the project has no pool baseline in force, or the top-up limit is reached. Audited `budget-request-approved`; resolves the managers' inbox items and sends the requester a `quota-request-decided` item. |
| POST | `/api/v1/projects/{id}/budget-requests/{reqId}/reject` | cookie/OIDC + CSRF + PM of the project or admin in scope | Decline a pending request with a required `note`. Allowed on an ended project. 409 when the request is no longer pending. Audited `budget-request-rejected`; notifies the requester. |
| POST | `/api/v1/projects/{id}/budget-requests/{reqId}/withdraw` | cookie/OIDC + CSRF + the requester | Withdraw one's own pending request. Someone else's request is 404; a request that is no longer pending is 409. Audited `budget-request-withdrawn`. |
| GET | `/api/v1/pickers/business-units` | cookie/OIDC | Every active cost-owning unit in every region (`id`, `display_name`, `path`, region id, code and name), plus `my_unit_id`, the caller's own Business Unit. For the request and create forms. |
| GET | `/api/v1/pickers/teammates?q=` | cookie/OIDC | Active, confirmed teammates whose name or email contains `q` (2..100 characters; `limit` default 10, max 25): `{ teammates: [{ id, display_name, email }] }`. Never provisions from the directory. For PM pickers and member adds. |
| GET | `/api/v1/pickers/similar-projects?name=` | cookie/OIDC | Up to 8 existing projects whose code or name contains a word (3+ characters) of `name` (3..200 characters), most shared words first: the duplicate hint on the request form. |
| GET | `/api/v1/pickers/suggested-budget?type=&region_id=` | cookie/OIDC | `{ suggestion: { count, median_usd, min_usd, max_usd } \| null }`: the median of each ended project's average monthly spend (people plus agents' run cost) over its own life (the earlier of creation and first spend, to its end day), for projects of that type and region that ran 28 days or more and ended on a settled day (the 60 most recently ended). Projects that never spent are left out. Null below 3 projects, or when the median rounds to $0. Whole-dollar strings; the form never pre-fills it. |

## Reports (the reporting shell)

The consolidated `/reporting` shell reads from `server/api/v1/reports/**`. Every
route is `requireAuth` (identity), then **scoped by report access** — each
caller's granted scopes are their role-shaped baseline (§RBAC; admin roles see
their region or the whole company by role) UNION whichever positive permissions
their ACTIVE `report_access_grant` rows buy (see
[Report access grants](Authentication-and-Security.md#report-access-grants)).
`GET /reports/meta` returns only the **granted** scopes and drives which tabs
render, plus `permissions` (the caller's held permission names) when
non-empty. The region route resolves both of its widths through
`resolveRegionRequest` — `?region=all` (the whole-company answer) requires the
`across` grant (an active `operational` permission), a single region the
`regional` scope; the finance routes enforce `requireReportScope('finance')`
(an active `finance` permission); the cost-centre routes take a
grant-computed `crossRegion` / `unbounded` flag. All reads hit the lane views
only (the lane firewall) — no `attribution_record`, no `attribution_aggregate`,
no raw `actual_spend`.

| Method | Path | Auth gate | Purpose |
|---|---|---|---|
| GET | `/api/v1/reports/meta` | `requireAuth` | Bootstrap: granted scopes (policy-derived), best-default scope, region default, month floors, provider settling states, copilot mode, and `drill` — the two grant columns (`teammate`, `project`) the client needs to decide link-or-plain-text on every reports row. |
| GET | `/api/v1/reports/region` (+ `/trend`, `/active-trend`, `/drivers`, `/seasonality`, `/behaviour`) | `requireAuth` + region scope (see above) | ONE route, two widths. `?region=all` is the whole-company view (`standard`: `platform-admin` only; loosened modes admit region admins / cost-centre owners); any other region is that region's view (cross-region roles, and admins under a loosened mode, may pass `?region=`). `/drivers` takes `?axis` (width-specific enums, including `project-type` and `activity`, the usage split by project type with an "On no project" row and by kind of work with a "Not set" row; attributed usage only, never added to the chargeback headline) and `?lane=usage\|chargeback`. Project-type rows carry `dims.project_count`; the response may carry `axisNote` (a string) when no usage has a kind of work. Project-axis rows carry `dims.wbs_code` and `dims.project_type`. The response `meta` carries `settledThrough` — the last SETTLED UTC day (`today − 1`) the payload's day series were cut on — so a consumer can tell whether a series' last point is a finished day or the still-filling one without opening a second `/api/v1/clock` request with its own instant. |
| GET | `/api/v1/reports/cost-centres` · `/{ccId}` | `requireAuth` + cost-centre scope | Cost-centre list + drill (owned-or-subtree under `standard`; all cost centres under a loosened `unbounded` grant). Both carry the centre's two lanes: `burnUsd` (§A usage: project-tagged usage on the project's Business Unit, provider-reported usage on the Business Unit its person sits in now) and `chargeUsd` (§B chargeable), from one shared fetcher so the list and the drill cannot disagree. Never summed. `copilotChargebackPartialMonth` is `true` when the pooled Copilot charge — billed monthly, so unsliceable — is excluded because the window is not month-aligned; it is a property of the WINDOW and does not assert that a given centre has a pool row. The drill's `vendor` split covers every surface a vendor ships, not its flagship tool. `/{ccId}` always returns `splits: { "project-type": { rows, headlineUsd }, "activity": { rows, headlineUsd } }` and `axisNote`; `?axis=project-type\|activity` serves that split as the drivers table. |
| GET | `/api/v1/reports/finance` · `/{couId}` | `requireAuth` + `requireReportScope('finance')` | Per-CoU finance/chargeback (all-regions grant required; region admins denied under `standard`, admitted under loosened modes). `GET /reports/finance` also returns `changedSinceRecorded`: `null`, or (for a single calendar month that was recorded, whose record holds per-unit figures, and whose figures have since moved in whole cents) `{ recordedAt, lastLandedAt, units: [{ couId, code, displayName, regionCode, thenUsd, nowUsd, diffUsd, lanes: [{ lane, label, thenUsd, nowUsd, diffUsd }] }], totalDiffUsd }`. `recordedAt` is the time the month was closed; `lastLandedAt` is the latest provider bill row pulled after it, or `null`. Units are ordered by size of change. A range, an unrecorded month and a month recorded before per-unit figures were kept (`reporting_snapshot.units_recorded` false) all return `null`. |
| GET | `/api/v1/reports/finance/trust` | `requireAuth` + `requireReportScope('finance')` | How much of each provider bill TokenScope explains, per source, whole company. Links into Admin are returned to admins only. |
| GET | `/api/v1/reports/teammate/{id}` (+ `/export`) | `requireAuth` + `teammateDrillAdmission` | The per-teammate **contribution view** (reports depth only). Requires `?src=` — the entry scope frame (`cc:{id}` / `region:{id}` / `across` / `finance`); a request with no frame is a `400` and a frame the caller does not hold is a `403`. Every subject figure is computed over the frame's predicate; the TokenSheet's "share of project" and budget state are whole-project figures over ALL members. Writes a `report-teammate-viewed` audit row on every request (the export writes `report-teammate-export`); both responses are `Cache-Control: no-store`. Withholds its figures behind `refusal: { reason: 'coverage-stale', … }` when the stalest provider feeding the subject's in-scope rows is past the freshness threshold. |
| GET | `/api/v1/reports/project/{code}` | `requireAuth` + the `project` grant | The project at **reports depth**, for a viewer admitted by a grant rather than by membership: total vs allocation + burn/day, top models, and contributors in the viewer's people-scope NAMED with ONE aggregate remainder so the rows foot to the project total over all members. Member depth is unchanged and stays at `/api/v1/me/projects/{code}`, which admits on THREE paths: current project membership (`access: 'member'`), an active `cou_owner` row on the project's lead cost-owning unit (`access: 'cou-owner'` — the P&L drill-through), or `platform-admin` / the region admin of the project's region (`access: 'admin'`). A caller with none of these is 404, indistinguishable from a missing project. An out-of-scope project and a nonexistent code return the SAME 403. `lane=usage\|chargeback` (default `usage`) is echoed as `lane` and is part of the cache key; `chargeback` returns `project`, `admitted_by`, `scope`, `window`, `lane` and `chargeback` (bill dollars from `v_finance_project_overlay`, contributors named by the same rule plus the one remainder, Anthropic `settling`). |
| GET | `/api/v1/reports/export` | `requireAuth` + the active scope's gate | Synchronous CSV export of the active report (the gate runs in the same request that streams the bytes — no generate-vs-download re-auth gap). Accepts the same `axis` values as `/drivers`. Driver CSVs, the teammate token sheet and the finance overlay end with `wbs_code,project_type` (blank on rows that are not project rows); the columns are appended, so readers by position are unaffected. `scope=finance` (the ledger, one month) has the columns `cost_centre,region,provider,month,charge_usd,chargeback_pending,settling_state,lane,finance_code`: `finance_code` is the unit's code, trailing and empty when none is set. `report=changed` (Finance scope) is its own download, `tokenscope-finance-changed-since-recorded-<month>.csv`: a `# tokenscope finance changed since recorded` line (`month`, `recorded_at`, `latest_data_received_at`, `total_change`) then `business_unit,region,lane,recorded_usd,now_usd,change_usd`, one `chargeable` row per unit and one row per lane that moved; when nothing moved, the line says so and only the header follows. The ledger itself stays one table. |

### `GET /api/v1/clock` — the one clock

| Method | Path | Auth gate | Purpose |
|---|---|---|---|
| GET | `/api/v1/clock` | `requireAuth` | The server's resolved clock: `{ now, today, settledThrough }`. `Cache-Control: no-store`. |

Deliberately trivial — no database, no scope, no per-caller variation: the day is
UTC for everyone. It exists because "today" on a chart is a **coverage** fact the
browser cannot know (see [Reporting §3a](Reporting.md#3a-the-clock--what-today-means-on-a-report)).
Every clock-sensitive client control consumes this rather than calling
`new Date()`; the server resolves it once per request (`requestClock(event)`) so
the SQL series frontier, the response-cache key and this payload are the same
instant.

**The clock pin (`?clock=`) — demo-capable environments only.** On a `local` or
`sandbox` deployment (the same structural allowlist that gates persona
impersonation — `shared/env/deploy-env.ts`), any GET or HEAD request may carry
`?clock=<ISO-8601 UTC instant>`; writes ignore the pin and its cookie and always
run on the wall clock. It pins that request's clock and sets a session
cookie so the browser's own `/api/v1/clock` fetch resolves to the same instant;
`?clock=off` clears it. A malformed value is a `400` rather than a silent
fallback — a screenshot filed as "day 1" that was really taken mid-month is worse
than a failed run. Outside `local`/`sandbox` the parameter and the cookie are
inert. It exists so the parity capture (`scripts/parity-shots.sh`) can shoot the
product on a real day 1, which is the only way that gate can see the month-start
states.

## Assignments and the default project (preview)

**Count everyone.** These routes exist only while the `ai-budget` preview is on
(Admin, Preview features); with it off every one answers 404 and every other
response is what it was. An *assignment* puts the usage of named people, or of
everyone in one or more Business Units, on one to five projects for a period.
A *default project* is a person's own standing answer for usage they did not
tag. Neither moves a person between Business Units, changes the bill, or gives
anyone access to a project. The screen is `/assignments`, one address for every
role; the list is scoped on the server.

Every write is same-origin checked and audited. The scope is written in each
query, never left to the database's row policies.

| Method | Path | Auth gate | Purpose |
|---|---|---|---|
| GET | `/api/v1/assignments` | `requireAuth`; the scope is in the query | The viewer's list: assignments over people they hold authority over, on projects they run, and the ones they made. `view=all\|mine\|waiting`, `status` (comma separated), `projectId`, `limit` (200 at most), `offset`. Answers `{ assignments, more }`. Someone with nothing in scope gets an empty list, not a refusal. |
| POST | `/api/v1/assignments` | a platform admin, a manager for their subtree, a Business Unit owner for their unit's people; checked for every person and unit named | Save an assignment: `shares` (one to five projects, whole percents), `people` and/or `units`, `fromDay`, `toDay` (or null), `tools` (or null for every tool), `note`. A share on a project the caller does not run waits for that project's manager; nothing counts until every share is accepted. 201 with the id and status. |
| GET | `/api/v1/assignments/options` | `requireAuth`; the scope is in the query | What the editor offers this viewer: `canAssign`, the units whose people they hold authority over with a head count each (5,000 units at most; `unitsMore` says the list was cut), the tools, the oldest day an assignment may start, and today. No person is named. |
| GET | `/api/v1/assignments/people?q=` | `requireAuth`; the scope is in the query | People the viewer may name, by name or email. Nobody needs to have signed in. Only people inside the viewer's authority, by the same test the save makes. |
| GET | `/api/v1/assignments/projects?q=` · `?id=` | `requireAuth` | Projects usage can be assigned to, by name or code; with no `q`, the projects the viewer runs; with `id`, that one project. Name, code, region and `runs` only. A project that has ended is never offered. |
| POST | `/api/v1/assignments/preview` | as the save | The estimate for a draft before saving. Writes nothing but its audit row. Amounts are returned only for five or more people, or to a caller who holds the people-scope report grant over all of them. |
| GET | `/api/v1/assignments/{id}` | inside the viewer's authority, else 404 | One assignment with the people it names, its state and `can`: what this viewer may do with it. |
| POST | `/api/v1/assignments/{id}/preview` | anyone who may see the assignment | The estimate for the assignment as it stands: what a project's manager reads before accepting. The same small-group rule. |
| PUT | `/api/v1/assignments/{id}` | its assigner, or an admin with authority over all its people | Change it. A change that adds people, days or tools, or changes percentages, needs acceptance again from every project the caller does not run, and waits beside the accepted assignment until then (`changeId`). The body carries the `version` the editor opened: 409 when it changed since. |
| DELETE | `/api/v1/assignments/{id}` | its assigner, or an admin with authority over all its people | Undo its whole period. Days on a project that has ended, and days below the retention floor, stay where they are. The id of a waiting change withdraws only that change. |
| POST | `/api/v1/assignments/{id}/decision` | a manager of one of its projects, or an admin of that project's region | `{ decision: 'accept' \| 'decline', version, note }`. One decline declines it all. 409 when it changed since. |
| POST | `/api/v1/assignments/{id}/end` | its assigner, anyone with authority over all its people, or a manager of one of its projects | `{ toDay? }`: stop it after a day, today at the latest. One that has not started is withdrawn. |
| POST | `/api/v1/assignments/{id}/confirm` | its assigner | Keep an open-ended assignment when the 90-day question is asked. |
| POST | `/api/v1/assignments/{id}/leave` | the person it covers, for themselves only | "Leave this assignment": takes all their own usage off it, past and future, except days on a project that has ended and days below the retention floor. 404 when it does not cover the caller. |
| GET | `/api/v1/me/assignments` | `requireAuth`, self only | The person's own notice: every assignment that covers them, who made it, and their own days inside it. |
| GET | `/api/v1/me/default-project` | `requireAuth`, self only | The person's default project(s): one for all tools and any set for a single tool, with the projects they may pick today. |
| PUT | `/api/v1/me/default-project` | `requireAuth`, self only | `{ shares \| null, tool? }`: set, change or clear it, from today. One project, or a split of two to five in whole percents. A default never backdates. |
| GET | `/api/v1/me/tag-projects` | `requireAuth`, self only | `?session=<session id>` or `?day=<provider-recorded day id>` (not both), or neither. The budgets the tag dialog offers beside the caller's memberships: projects they are not a member of that an assignment lets them tag that item to, which is every project an assignment covers them on for each day and tool the tag would move. With neither (several items at once): every project an assignment covers them on at all; the save still refuses an item with usage outside it and names the days. Never a project that has ended, and never one the caller is a member of (`/api/v1/me/projects` lists those, and stays the list a repository may be bound to). `{ projects: [{ id, code, display_name, type }] }`. |
| GET | `/api/v1/projects/{id}/assignments` | the project's current members, whoever runs it, or a platform admin; 403 otherwise | The project's assignments, one line each ("Everyone in Finance, 236 people, until 31 Oct"). No person is named. 200 lines at most, the accepted ones first; `more` says there are others. Also `canAssign`, `runsProject` and `projectEnded`. |

While the preview is on, these existing responses carry more, and nothing else
about them changes:

- `GET /api/v1/me/projects/{code}`, `reports/project/{code}` and the project's
  people export count the usage assignments placed in the project figure and
  say how much of it that is: `assigned_usd`, `assigned_people`, how current
  the figure is, and one line per assignment that names no person. A line
  carries its own amount when it covers five or more people, or the viewer
  holds the people-scope report grant over its people. A hidden amount cannot
  be worked out from the others: when a hidden line sits beside shown ones,
  the hidden lines are given as one amount (`assigned_other`) if together they
  cover five or more people, and otherwise no line carries an amount and the
  subtotal stands alone.

- `GET /api/v1/me/activity`, `me/sessions/{sid}` and `me/unaccounted/{id}` add
  `counts_towards` to each of the caller's own rows: the projects the row counts
  towards with a percentage each, and why (the person's own tag, their default,
  an assignment, or nothing yet).
- `GET /api/v1/me/usage` and `me/sessions/untagged` leave out of "needs tagging"
  the rows the person answered "not on a project" and rows a default or an
  assignment put on a project that has since ended, and report the second kind
  as their own figure (`frozen_cost_usd`, `frozen_count`).
- `GET /api/v1/reports/cost-centres` and `/{ccId}` add `peopleUsage`: the usage
  of the unit's people split into own tags, own defaults, assigned and not
  broken down yet, with the people who have usage and how many have signed in.
  It follows each person's current Business Unit, never the project's.
- `GET /api/v1/me/usage` and `me/home`, for a project the caller has never been
  a member of and an assignment names them on: the caller's own amount and
  nothing of the project's. On `me/usage` the `where_it_went` row carries
  `assigned: true` and no `project_total_usd` or `allocation_usd`, the budgeted
  tile adds `assigned_usd`, and `headline.quota` adds `counted` (`usd`,
  `assigned_usd`, `run_rate`): what the quota line measures once that usage is
  left out. On `me/home` the bucket carries `assigned_only: true` with
  `allocation_total_usd` "0.00", and the summary adds `assigned_cost_usd`. The
  caller's own totals still include the amount. The MCP `my_usage` tool answers
  the same way. This rule follows the stored assignments and does not turn off
  with the preview.
- `GET /api/v1/me/activity` and its export: the `project` and `tool` filters
  test what a row counts towards, not only its stored tag.
- `POST /api/v1/me/sessions/{sid}/assign`, `me/unaccounted/{id}/assign` and the
  MCP `tag_session` tool accept a project the caller is not a member of when an
  assignment covers them on every day and tool the tag would move. Where one
  covers them only in part, the refusal names the days that are not covered and
  nothing is changed.
- `GET` and `PUT /api/v1/admin/settings/preview-features` add `placements` for
  `ai-budget`: how many accepted assignments, people with a default project,
  and people covered are stored today. The `PUT` audit row records them when
  that switch changes. Turning the switch off stops assignments and defaults
  placing usage and resolves everyone again inside the save; nothing stored is
  removed.
- The MCP `list_my_projects` tool adds `assigned_projects`, and a note saying
  what the list is, when an assignment lets the caller tag to a project they
  are not a member of.

The `usage-assignments` worker ([Background Workers](Background-Workers.md))
runs the timers: a waiting assignment with no answer in 30 days lapses, an
open-ended one asks its assigner every 90 days whether it is still needed, and
the assigner is told seven days before an assignment stops.

### Business Unit opening: who stands behind the spend (preview)

Two routes behind the same `ai-budget` preview, for the Business Unit page's "Who stands behind the spend?" row.

| Method | Path | Auth gate | Purpose |
|---|---|---|---|
| GET | `/api/v1/ai-budget/unit-backing` | `requireAuth`; the scope is in the query | Each unit's `fix` gains `projects: [{ id, code, name, managers: string[] }]` (kind `ask` only; only projects the caller may open). `projectIds` lists the same projects. `managers` are the people a notice can reach; empty means "No manager set". |
| GET | `/api/v1/ai-budget/unit-opening/{ccId}` | `requireAuth` + the unit's reporting scope | The unit's opening head. Adds `billable` (optional, so an older response still draws): `{ month, throughDay, sentence, basis, months: [{ month, billableUsd, totalUsd, share, partial, incomplete }] }`, the six UTC calendar months ending with this one, oldest first. `share` (0 to 1, four decimals) is billable spend over all the unit's spend in the month, up to the last settled UTC day; it is `null` when the month has no spend or when `incomplete` is true (Microsoft 365 credit with no price in that month). `partial` is true for the current month only. Usage axis, not an invoice. |
| GET | `/api/v1/ai-budget/unit-opening/{ccId}/detail` | `requireAuth` + the unit's reporting scope | The unit's detail. `changes` gains `split` (optional): `null` unless the unit had 5 or more people with usage in both months and usage that carries a token count; otherwise `{ peopleThen, peopleNow, thenUsd, nowUsd, totalUsd, parts: [{ key: 'people' \| 'use' \| 'mix', label, usd, detail }], sentence, basis }`. The parts are a chained split (people, then use per person, then model mix, each at the earlier month's values) in whole cents that add up to `totalUsd`, which is `nowUsd - thenUsd`. It reads the same settled UTC days of each month as the rest of `changes`, on usage of the people placed in the unit, without Microsoft 365 Copilot. |
| POST | `/api/v1/ai-budget/unit-opening/{ccId}/ask-manager` | `requireAuth` + CSRF | Sends the project's managers a notice. 404 when the caller may not open the project (not a member, not an owner of the project's Business Unit, not an admin of its region, not a platform admin), the same as for a project of another unit. |

## Admin

The administrative surface, gated `requireRole('admin','platform-admin')`
(with `platform-admin` passing via the super-admin bypass); region-scoped
admins are clamped by `requireRegionScope` where noted. Write methods add CSRF
and emit audit events. Rows whose gate names another role or a PM of the
project (the `admin/projects/{id}/assignments` routes, directory search) are
the exceptions, gated as their row says.

| Method | Path | Auth gate | Purpose |
|---|---|---|---|
| GET | `/api/v1/admin/overview` | `admin`/`platform-admin` | The admin Overview in one read, in one scope (the viewer's region for an `admin`, every region for a `platform-admin`): `needs` (one row per counted list, from the same alert counts as the sidebar badges, plus the org setup decisions for a `platform-admin`, and a `finance-code` row, "N Business Units have no finance code", counting active cost-owning units in the viewer's scope that have none; omitted when none lacks one or when no unit in the deployment has one), `flow` (device usage last seen, each provider's oldest latest pull across every source it is expected to answer, the last finished UTC day, and a `flowing` verdict), `facts` (teammates, people using AI and spend this month, up to the settled day), `goLive` (the go-live checklist: `lines` of `{ key, label, done, action }` with `done` and `total`, computed from the same figures), `adoption` (per Business Unit: `people`, `device`, `usedAi`, `tagged`, counts only, with a final "No Business Unit" row so the rows add up to `facts.teammates`; the two usage counts are null before the month's first settled day) and the server's `checkedAt`. |
| GET | `/api/v1/admin/audit` | `admin`/`platform-admin` | Paginated `audit_event` reader. Query: `mode` (`people`, `automatic` or `all`, default `all`), `area` (an area from `shared/audit/event-catalog.ts`, or `other` for types it does not describe yet), `eventType`, `actorTeammateId`, `since`, `until`, `before` (keyset cursor from the previous reply's `nextCursor`; pages reach every older entry however far the count was capped), `countCap` (stop counting at that many rows; the reply then has `totalCapped`). Automatic means a type the catalog marks as the system's own work, or a row with no person behind it; such rows carry `automatic: true`, no actor name or email and the person they concern as `subjectName`. Each event carries `actorName`, `subjectName` and a `payload` with values under secret-looking keys replaced by `[hidden]`, and `impersonatorOid`: the Entra OID of the admin acting through persona override when the row was written (the actor fields then name the persona), else null. |
| GET | `/api/v1/admin/audit/facets` | `admin`/`platform-admin` | The people who acted in the last 90 days (name and email), scoped to the caller's region, for the Audit log's "Anyone" filter. |
| GET | `/api/v1/admin/diagnostics` | `admin`/`platform-admin` | Read-only operational health snapshot, DB-only: `postgres` (reachability, latency, active migration, plus a classified `error` + `errorCorrelationId` when the probe fails), `redis`/`queues` placeholders, `lastSync`, `pipeline` freshness, `workers` execution health — each row carrying `rowsAffected`, `sessionsProcessed`, `newEventsSeen` and `sourceCoverage` (+ `sourceRowsReceived`/`sourceRowsDropped`) from its latest run — the evidence behind the `attribution-stall` / `read-path-stale` alerts: `sourceCoverage` is what they gate on (the DCR ingest verdict — `rows-arrived` = the pipeline received rows the joiner did not land = the fault; `no-rows` = idle; `unknown` = the metric could not be read → the bearer fallback), `newEventsSeen` is the reader-side middle term (usage past the instance watermark), `sessionsProcessed` is the reader's selection size (an open editor keeps it at 1), and `null` means the run recorded no such figure, not zero — `dispatchBudgetMs`, `reads`, `nodeEnv`, `containerInfo`. **Four transactions, one per read** (the Postgres probe, `lastSync`, `pipeline`, `workers`), each with its own catch: a failed statement aborts the transaction it runs in, so reads that must survive each other cannot share one. A caught failure keeps that read's empty/unknown shape — and declares itself in `reads`, one `{ available }` entry per read carrying a classified `error` + `errorCorrelationId` when false, because an empty `workers` list from a failed query is otherwise the same bytes as an empty table. (`postgres` has no `reads` entry; it already reports `reachable: false` + `error`.) The network probes and the costing aggregates are the two endpoints below. |
| GET | `/api/v1/admin/diagnostics/probes` | `admin`/`platform-admin` | The network-bound probes: `services` (TCP reachability of each provisioned private endpoint, the boot pre-flight's probe) and `telemetryRead` (a bounded read through the configured telemetry reader). Both run concurrently, each raced against a 5 s budget; a probe that overruns reports its unreachable/errored shape (`errorClass: 'timeout'` / a classified `error` + `correlationId`) rather than failing the request. The handler itself reads no table — only the session/role gate touches the database. |
| GET | `/api/v1/admin/diagnostics/costing` | `admin`/`platform-admin` | The 7-day costing aggregates: `costDrift` (rate-card estimate vs provider figure, `v_cost_drift`; **`platform-admin` only**, as the view projects no region column. For a region `admin` the drift query is not run: `costDrift` is `null`, `reads` has no `costDrift` entry, and `costDriftScopedOut: { reason: 'platform-admin-only', detail }` says why) and `costingRungs` (which precedence-ladder rung priced real Claude Code spend, from `attribution_record.cost_basis`; region-scoped for `admin`). **Two transactions, one per query**, issued serially rather than concurrently: `costDrift` fails on its own on a pre-0045 database, and a failed statement aborts its transaction, so sharing one would blank the rungs card — the card the rate-card-fallback alert lives on — with a success-shaped zero. Each failure keeps its read's zero shape and declares itself in `reads.costDrift` / `reads.costingRungs` (`{ available: false, error, errorCorrelationId }`). |
| GET | `/api/v1/admin/grants` | `admin`/`platform-admin` | OAuth grants in the caller's region scope (`oauth_token` joined to `teammate` for region clamping). |
| POST | `/api/v1/admin/grants/{id}/revoke` | `admin`/`platform-admin` + CSRF + region scope | Revoke a teammate's grant (region-scoped via the teammate join; emit grants also end their instance). Audited. |
| GET | `/api/v1/admin/org-units` | `admin`/`platform-admin` | LTREE org-unit tree (region-scoped). Each node carries `finance_code` (`string \| null`). |
| GET | `/api/v1/admin/projects` | `admin`/`platform-admin` + region scope | Region-scoped projects list, ordered by code and paged with `limit` (default 50, at most 200) and `offset`. `q` searches code and display name; `status=active` or `status=ended` and `budget=none` filter. Filters narrow the rows and `total` alike. |
| POST | `/api/v1/admin/projects` | `admin`/`platform-admin` + CSRF | Register a project (region-clamped; the cost-owning unit must be an active Business Unit in the same region, else 422). Optional `pm_teammate_id` (an active, confirmed teammate, else 422), `end_date` and `budget: { amount_usd, from, to }`: with a budget the project is created onboarded with that baseline and the response adds `allocation_id`; without one it waits for its first allocation. Audited `project-created` with `source: 'admin'`. |
| POST | `/api/v1/admin/projects/{id}/assignments` | org role in scope, or a current PM of the project, + CSRF | Assign a teammate to a project, as `role: 'member'` (default) or `'manager'` (missing teammate returns 422 "add this teammate first"). A caller admitted only as the project's PM adds existing teammates by `teammate_id`: a directory pick (`oid`) or a `bill:` / `provisional:` placeholder teammate is 403. |
| DELETE | `/api/v1/admin/projects/{id}/assignments/{teammateId}` | org role in scope, or a current PM of the project, + CSRF | End an assignment (closes the effective range, preserving history) and drop that teammate's per-developer caps on the project. 409 when it would leave the project with no current, open-ended PM, unless the caller is `platform-admin` or the region admin of the project's region. |
| PATCH | `/api/v1/admin/projects/{id}/assignments/{teammateId}` | org role in scope, or a current PM of the project, + CSRF | Change a current member's role (`member` / `manager`). Demoting the last current, open-ended PM is 409 under the same rule as DELETE. Audited `project-member-role-changed`. |
| GET | `/api/v1/admin/project-managers` | `platform-admin` | The Project managers list: live grants with the holder's name, email, region, `is_active`, who granted it, when, and the note. |
| POST | `/api/v1/admin/project-managers` | `platform-admin` + CSRF | Add `{ teammate_id, note? }` to the list. 404 for an unknown teammate, 422 for an inactive or provisional one, 409 when they already hold a live grant. Audited `project-manager-granted`. |
| POST | `/api/v1/admin/project-managers/{id}/revoke` | `platform-admin` + CSRF | Revoke a grant (soft; the projects the holder created and their PM assignments are untouched). 409 if already revoked, 404 if unknown. Audited `project-manager-revoked`. |
| GET | `/api/v1/admin/project-requests` | `admin`/`platform-admin` | The project-request work queue, one page at a time: `?status=pending` (default) `\| decided \| all`, `limit` (1..500, default 200), `offset`. Pending requests first, oldest first, then decided ones newest first. Returns `{ requests, total, offset, limit, has_more }`. A region `admin` sees their own region's requests. |
| GET | `/api/v1/admin/project-requests/{id}` | `admin`/`platform-admin` + region scope | One request plus `similar_projects` (existing projects with similar names). Out of a region admin's scope reads as 404. |
| POST | `/api/v1/admin/project-requests/{id}/approve` | `admin`/`platform-admin` + CSRF + region scope | Approve a pending request: `code` is required, and any proposed field (`display_name`, `type`, `region_id`, `cost_owning_unit_id`, `wbs_code`, `end_date`, `pm_teammate_id`, `budget`) may be overridden; `note` is optional. A region admin must also be in scope of the final region (403). Creates the project, the PM's manager assignment and the baseline in one transaction with the decision, through the same validation as `POST /admin/projects` (422 / 409), and makes the requester a member when they are not the PM. 409 when the request is no longer pending. Audited `project-request-approved`. Returns `{ request, project: { id, code }, allocation_id }`. |
| POST | `/api/v1/admin/project-requests/{id}/reject` | `admin`/`platform-admin` + CSRF + region scope | Turn down a pending request with a required `note`. 409 when it is no longer pending. Audited `project-request-rejected`. |
| GET | `/api/v1/admin/region/{regionId}` | `admin`/`platform-admin` | Region-scoped admin landing payload. |
| GET | `/api/v1/admin/regions/by-code/{code}` | `admin`/`platform-admin` + region scope | Turns a region code into its id for the readable address `/admin/regions/{code}`; 404 for a region outside the caller's scope. |
| GET | `/api/v1/admin/regions` | `admin`/`platform-admin` | Region list for admin pickers. |
| GET | `/api/v1/admin/report-access` | `platform-admin` | List report-access grants (active + expired-but-not-revoked, each carrying holder, permission, granted-by, and expiry). Org-wide only — no region-admin read. |
| POST | `/api/v1/admin/report-access` | `platform-admin` + CSRF | Write one report-access row for one active, non-provisional teammate, with an optional future `expires_at`: a positive grant (`operational`/`finance`) that WIDENS. `409` on a live duplicate for the same (teammate, permission); an expired-but-unrevoked blocker is superseded automatically first (its own audited revoke). |
| DELETE | `/api/v1/admin/report-access/{id}` | `platform-admin` + CSRF | Soft-revoke a report-access row (history preserved; a later re-grant is a new row). `404` if no active row matches the id. |
| GET | `/api/v1/admin/report-access/teammate-search` | `platform-admin` | Company-wide typeahead over active, non-provisional teammates (`?q=` min 2 chars, `?limit=` max 25) for the grant dialog — the region-scoped `/admin/users` list cannot serve an org-wide picker. |
| GET | `/api/v1/admin/system-clients` | `platform-admin` | System identities for the project cost feed, active first then revoked: name, description, scope (the named regions or projects), rate limit, the last four characters of the token (`token_hint`), who created it, when, when it last read, and when it was revoked. Never the token or its hash. |
| POST | `/api/v1/admin/system-clients` | `platform-admin` + CSRF | Create a system identity: `name`, optional `description`, `scope_kind` (`regions` or `projects`, never both), the named `region_ids` (1 to 50) or `project_ids` (1 to 500), and `rate_limit_per_minute` (1 to 20, default 10). 400 when a named region or project does not exist. Returns the `tsk_...` token **once**; only its HMAC hash is stored. Audited `system-client-created` (the payload holds the hint, never the token). |
| POST | `/api/v1/admin/system-clients/{id}/revoke` | `platform-admin` + CSRF | Revoke an identity. The next call with its token is refused. Repeating it is harmless (`already_revoked: true`, no second audit row). 404 for an unknown id. Audited `system-client-revoked`. |
| GET | `/api/v1/admin/repos` | `admin`/`platform-admin` | Region-scoped repo-to-project mappings. |
| GET | `/api/v1/admin/settings` | `admin`/`platform-admin` | Read-only config summary (intentionally narrow). |
| GET | `/api/v1/admin/teammates` | `admin`/`platform-admin` | Region-scoped teammates grid (`region`, `limit`, `offset`). |
| GET | `/api/v1/admin/users` | `admin`/`platform-admin` + region scope | Teammates page list for `?region=` (default and page size 25, max 200; `q`, `role`, `uses` filters). Each row carries `regionName` and `lastUsedAt`, the UTC instant of that person's latest device session in the daily rollup, so it can trail the newest usage and is `null` for someone seen only on a provider's bill, looked up for the page rows only. `lastSyncAt` is still returned. |
| PATCH | `/api/v1/admin/users/{id}` | `admin`/`platform-admin` + CSRF | Change a teammate's role (region-clamped; last-admin guard). |
| POST | `/api/v1/admin/users/bulk-region` | `platform-admin` + CSRF | Move up to 200 teammates to one region: `{ teammate_ids, region_id }`. Each person runs in their own savepoint, so a refusal (404 unknown, 422 provisional) is reported as `failed` with `reason` and `status_code` and the others still move; a person already in that region is a `noop`. Returns `{ batch_id, region_id, moved, noop, failed, results }`. Same write as the single region PATCH (sign-out, interactive tokens revoked, devices follow, landed Unplaced in the new region); every audit event carries the one `batchId`. Bounded by the admin statement limit. |
| PATCH | `/api/v1/admin/users/{id}/region` | `platform-admin` + CSRF | Move a teammate to another region (org-wide op; region `admin` may not do it). Their live devices move with them. 422 for a provisional teammate. |
| GET | `/api/v1/admin/placement-check` | `platform-admin` | The placement check, one page at a time: every active, non-demo teammate with stored directory evidence is judged NOW against the live rules, unit owners and region leaders (a config change shows without a new check). Per row: current and derived home (region and unit separately; a region-only derivation has `orgUnitId: null`, `onHolding: true`), the deciding step, a verdict (`ok`, `unit-unverified`, `move-region`, `move-unit`, `place`, `needs-owner`, `ambiguous-owner`, `walk-incomplete`, `no-signal`, `lookup-failed`, `manual`), why (deciding rule, a region rule the reporting line overruled, owner, leader, ambiguous owners, the chain and how its walk ended), provenance, `seen` for Apply, and 30-day chargeable spend (`v_finance_bill_chargeback`, the per-teammate arm of the unhomed report; pooled Copilot is not per person). Plus the current cycle, `remaining` (not yet gathered in it; 0 with no cycle), `failedThisCycle` (this cycle's failed lookups: what `retryFailed` re-gathers), evidence age and a count/spend summary per verdict. The list is filtered and paged on the server: query `verdict` (`not-ok`, the default, `all`, or one verdict), `current` / `derived` (region ids), `currentUnit` / `derivedUnit` (unit ids, or `none`), `q` (part of a name or email), `limit` (at most 50; 25 by default) and `after` (the previous page's `people.nextCursor`; a cursor this list did not write, including one from another filter or search, is 400). `rows` is that page, ordered by spend, then email, then id; `people` states the whole filtered list (`total`, `matched`, `totalUsd`, `restUsd`, `nextCursor`, `checksum`). The summary, the filter menus (`options`), `unknownFilters` (a filter nobody has, which stays applied) and the needs-owner manager groups (the 25 largest, 10 names each; `moreManagers` counts the rest) are over everyone. |
| POST | `/api/v1/admin/placement-check/apply-set` | `platform-admin` + CSRF | Org setup's apply set: `{ groups: [{ verdict, from: { regionId, orgUnitId }, to: { regionId, orgUnitId } }], manualIds? }`. Returns `{ rows }`, one per person to move, each only `{ teammateId, verdict, current, derived, seen }` (region and unit ids): the live rows whose verdict and current and derived homes are one of the groups and that are applicable and not placed by hand, plus the `manual` rows among `manualIds`. Chosen by the same definition the page uses; every row still goes through Apply's seen-state guard. Writes nothing. |
| GET | `/api/v1/admin/placement-check/freshness` | `platform-admin` | How old the directory read behind Org setup, Region rules and the placement check is: `{ startedAt, remaining, now, stale, staleAfterHours }`. The read and the check are one cycle. `stale` is true with no cycle or when the cycle started more than `staleAfterHours` (48) before `now`; the server resolves `now`, the page never does. The placement pages show a warning with Read now when it is true. |
| POST | `/api/v1/admin/placement-check/cycle` | `platform-admin` + CSRF | Start a check cycle: everyone covered becomes due for a pass. Returns `{ id, startedAt }`; audited (`placement-check-started`). |
| POST | `/api/v1/admin/placement-check/pass` | `platform-admin` + CSRF | Run one `placement-check` worker pass through the worker dispatch (single-flight: a concurrent pass is 409; recorded in `worker_run`; audited as `admin-run-worker`). Up to 150 people not yet gathered in the cycle, oldest evidence first; no new person after 25 s, and no directory call after 35 s. The page repeats passes until none remain and waits out a pass still running after a 504. Every person considered is stored, a failed lookup as `graph-error` / `not-in-directory`. Body `{ retryFailed: true }` re-gathers only this cycle's failed lookups. Returns `{ checked, errors, remaining }`; 409 when no cycle has started or the worker is disabled. |
| POST | `/api/v1/admin/placement-check/preview` | `platform-admin` + CSRF | Preview a directory rule: the body and target are validated exactly as `POST /admin/directory-region-rules` does (400 / 422 alike). Decides every stored evidence row under the live rules and with the proposed rule upserted, and lists those whose derived home changes (`from` → `to`). `unchecked` counts people with no evidence or a failed lookup. Writes nothing. |
| POST | `/api/v1/admin/placement-check/apply` | `platform-admin` + CSRF | Apply placement-check proposals: `{ items: [{ teammateId, seen, target: { regionId, orgUnitId \| null }, confirmManual? }] }`, at most 200, each teammate once. `orgUnitId: null` targets the region's Unplaced node (a region-only derivation). Per item, under the teammate's lock and in its own savepoint, it refuses `changed-since-check` (region, unit or placement provenance differ from `seen`), `manual-not-confirmed` (an admin placed them and `confirmManual` is not set), `target-invalid` (a unit target that is not an active cost-owning unit in that region, a region-only target in the person's current region, or their current unit), `derivation-changed` (under the rules, owners and leaders read inside the lock, their stored evidence no longer derives exactly `target`, or its verdict is no longer an applicable one, e.g. now `ambiguous-owner` or `walk-incomplete`), `not-found` (unknown or deactivated), or `error` (anything else; that item alone rolls back). A cross-region move runs the region PATCH's write (sign-out, interactive tokens revoked, devices follow); a same-region move is the bulk-place write. Reports follow the new placement, history included; no usage row is rewritten. Each move writes one audit event carrying the response's `batchId`, `source: placement-check`, the deciding `step` and the provenance written, and records `placedVia: placement-check` with the deciding step. Refusals are reported, never retried. |
| GET | `/api/v1/admin/org-setup/settings` | `platform-admin` | Org setup settings: `{ top: { oid, name, email } \| null, readCadence: 'month' \| 'week', updatedAt }`. |
| PUT | `/api/v1/admin/org-setup/settings` | `platform-admin` + CSRF | Set the top of the organisation and/or the re-read cadence: `{ top?: { oid, name, email }, readCadence? }` (strict; a `bill:` or `provisional:` oid is 400). A top oid different from the stored one starts a check cycle in the same transaction (audited `placement-check-started`). Audited `org-setup-settings-changed` with the before and after values and the new cycle id. Returns the settings. |
| POST | `/api/v1/admin/org-setup/dismissals` | `platform-admin` + CSRF | Set an Org setup decision aside until the next check cycle: `{ kind: 'new-team' \| 'new-head' \| 'unit-under-other-region', subjectKey }`. Stored against the current cycle; 409 `placement-check-no-cycle` when none has started. Idempotent: a repeat returns `created: false` and writes and audits nothing. Audited `org-setup-decision-dismissed`. Returns `{ kind, subjectKey, cycleId, created }`. |
| GET | `/api/v1/admin/org-setup/tree` | `platform-admin` | The managers above TokenScope users and the users themselves (the leaves), built from the placement check's stored manager chains rooted at the Org setup top person (no directory read). Each node: oid, name, email, department (only from the node's own evidence), parent oid, users at or under them (the node included when a user), their current region counts, 30-day chargeable spend, the region they lead, the Business Units they own, and how many of the users under them each placement step decides (`none` when nothing does). Nodes come top first, then depth-first with larger branches first. `outsideTop` counts people whose complete walk never passes through the top person. `regions` is coverage from CURRENT homes, not from the tree: per region, `users` (every member of the placement check's population whose home is that region today — read or not, whatever their chain says), `inUnit` (of those, how many are not on a holding node) and `leaders` (every active `region_leader` row, with its id, whether or not the leader is in the tree). Plus the settings and the current read, and `topHome`: the top person's own home in TokenScope today (`{ kind: 'placed', teammateId, email, regionId, regionName, unitName }`, `{ kind: 'unassigned', teammateId, email, regionId }` on the system-wide unassigned bucket, or `{ kind: 'not-a-user' }` when no active teammate holds their oid and no `bill:` placeholder teammate has their directory email). No top set: no nodes and `topHome` null, but the regions still. |
| POST | `/api/v1/admin/org-setup/preview` | `platform-admin` + CSRF | What proposed region leaders (`{ oid, regionId \| null }`, null stops leading) and new Business Units (`{ key, ownerOid, regionId, name }`) would change, at most 500 of each. Every stored evidence row is decided under the live rules, owners and leaders with the proposal applied (a new unit for someone who already owns one is left out, as saving it is refused) and judged as the placement check judges it. Returns the moves Apply would make grouped by from → to and verdict (`groups`: everyone waiting under the proposal, moves that were already waiting included), counts of verdicts Apply does not move, people placed by hand whose derived home differs, and `byNode`: per chain member, the region and unit changes among the people at or under them that are the PROPOSAL's doing, i.e. whose derived home differs between the live config and the live config with the proposal applied. A move already waiting under the live config is in `groups` but in no node's count, so a row's "what this changes" is 0 for a choice that does not touch it. A new unit appears under its `key`. 400 on unknown fields or duplicate keys; 422 on an unknown region. Writes nothing. |
| POST | `/api/v1/admin/org-setup/units` | `platform-admin` + CSRF | Create Business Units with their owners: `{ items: [{ ownerOid, name, regionId, parentUnitId \| null }] }`, at most 50. Each item runs in its own savepoint through the same create and owner-assign code as `POST /admin/org-units` and `POST /admin/org-units/{id}/owners` (`server/db/org-unit-create.ts`, `server/db/org-unit-owner-assign.ts`): a cost-owning `bu` unit whose code is a slug of the name (`-2`, `-3`… when taken), under an active parent in the same region (`parentUnitId: null` means the region's `default` unit; never at or under the Unplaced holding node), and the owner found or provisioned from the directory by oid. Audited as `org-unit-created` and `cou-owner-assigned`. Per item: `created` with the unit id and code, or `refused` with a reason and detail: a refusal from the create or owner-assign code (`already-owns-a-bu` names the unit they own; `unprocessable` for a bad parent or region), `directory-user` (no directory user has that oid), `directory-error` (the lookup itself failed, with its message), `not-started` (the request's 20 s budget, `UNITS_REQUEST_BUDGET_MS`, ran out before this item: the lookups are sequential inside one transaction and the front door gives up at about 60 s, so no lookup runs past the budget and the Admin saves again for the rest) or `error` (a database error inside the item's savepoint, with its message). The owner lookups run one item at a time, so a failed one refuses that item alone; every refusal, whatever its kind, rolls back only its own savepoint, and the items created earlier in the same request are kept. Nobody moves. |
| GET | `/api/v1/admin/org-setup/decisions` | `platform-admin` | The Org setup overview's decision cards, built now from stored evidence under the live config: `moves-waiting` (people Apply would move, grouped), `new-team` (the highest manager under the top with at least 3 reports, every user at or under them on ONE region's holding node, and no unit owner at or above them; `regionId` is that region, or null when they all sit on the system-wide unassigned bucket, and a branch split across regions is no card; `parentUnitId` / `parentUnitName` name the region's `default` unit, where a unit made from the card sits), `new-head` (someone other than the top person, not a leader and with no leader above them, who is above two or more leaders of ONE region and of no other; only the highest such person in a branch; `regionId`, `regionName` and `count` of those leaders), `owner-left` / `leader-left` (an active owner or leader the current cycle's directory check did not find, carrying the id a replacement revokes: the owner's teammate id, the leader's `region_leader` row id), `no-placement` (people nothing places, by the top person's direct report above them; never the top person themself, never people placed by hand, and no card for someone who has a `new-head` card unless that card was dismissed), `not-read` (failed lookups and walks that stopped before the top), `outside-top`, and `unit-under-other-region` (an owner whose nearest region leader leads a different region than their unit's). `new-team`, `new-head` and `unit-under-other-region` cards an Admin dismissed in the current cycle are left out. Plus the current read. |
| POST | `/api/v1/admin/users/{id}/revoke-sessions` | `admin`/`platform-admin` + CSRF | Force-sign-out a teammate (region-clamped, audited). |
| PATCH | `/api/v1/admin/users/{id}/org-unit` | `admin`/`platform-admin` + CSRF + region scope | Move a teammate to another org-unit (clamped to the caller's region). Their live devices move with them, and reports follow the new placement, history included (see **Moving a person** below). A `rehome` field is refused (400). 422 for a provisional teammate. |
| POST | `/api/v1/admin/teammates` | `admin`/`platform-admin` + CSRF + region scope | Create/place a teammate (region admin bounded to their own region). |
| GET | `/api/v1/admin/instances` | `admin`/`platform-admin` + region scope | Region-scoped instances/devices grid: the devices of the people who sit in the region now, whatever region a device was enrolled in. Carries `last_bearer_at` — stamped by every `/bearer` mint, which Claude Code issues at startup and every ~29 minutes for the life of the process, so a fresh value means "a client is running", NOT "a client is emitting". It is the other half of the `attribution-stall` evidence. Paged with `limit` (default 100, at most 500) and `offset`; `q` searches the teammate's name and email, `status` is `active`, `silent` (no usage in 24 hours, as the row's badge) or `revoked`, and `tool` keeps one tool. Filters narrow the rows and `total` alike; `tools` lists the tools present in the region. |
| GET | `/api/v1/admin/activity-types` · POST · PATCH `/{id}` | `admin`/`platform-admin` (+ CSRF on writes) + region scope | Region-scoped activity-type catalogue: list, create, and edit (`is_standard` org-wide entries are global-only). |
| GET | `/api/v1/admin/directory-exclusions` · POST · DELETE `/{id}` | `admin`/`platform-admin` (+ CSRF on writes) | Directory-sync exclusion list: read, add, remove. |
| GET | `/api/v1/admin/directory/search` | `manager`/`admin`/`platform-admin` | Typeahead directory search (for placing/looking up teammates). |
| GET | `/api/v1/admin/directory-region-rules` · POST · DELETE `/{id}` | POST `platform-admin`; GET (`?region=`) and DELETE of a unit rule also `admin` in that rule's region (+ CSRF on writes) | Directory-attribute placement rules (region rules and unit rules): list, upsert, and hard-delete. Creating any rule is platform-admin only, because a unit rule decides the region of everyone it matches; writes audited. |
| GET | `/api/v1/admin/directory/field-distribution` | `platform-admin` | K-anonymity directory diagnostic (`?sample=`): per region-attribute coverage plus top distinct values as value/count only, suppressed below a k-anon floor of 5 (`MIN_CELL`). Powers the Region-rules Discover panel; GLOBAL roles only. |
| GET | `/api/v1/admin/governance-settings` · PUT · DELETE | `admin`/`platform-admin` (+ CSRF on write) + region scope | Read/set the governance settings for the caller's region. The GET also lists `switch_keys` (keys that hold only 0 or 1, edited as a yes/no switch) and `platform_only_keys` (keys with no region override); the three `reconciliation.*` dials and `projects.pm_own_region_only` are platform-only (no worker reads a region value for the dials), and `projects.pm_own_region_only` is also a switch. The GET also carries `base_allowance: { value_usd, setting, default_usd, from_setting }`, the read-only base allowance per person per month, the name of the setting that changes it (`NUXT_BASE_ALLOWANCE_USD`) and whether it came from that setting (soft: it alerts, it never blocks). Only `velocity.spike_threshold` and `placement.default_unit_warn_threshold` take a region value. The PUT refuses (400) a switch key set to anything but 0 or 1, and a region-scope write of a platform-only key. The platform row is `platform-admin` only. Stored values are unchanged by how the page shows them (a ratio such as `0.25` is typed as 25%); the PUT also refuses (400) a fraction for the whole-number keys (`reconciliation.lag_buffer_hours`, `placement.default_unit_warn_threshold`), the same limits the page enforces from `shared/governance/settings-meta.ts`. `DELETE ?key=…&region_id=…` removes one region value so the region reads the company default again (404 when there is none, 403 outside the caller's region; audited as `governance-setting-cleared`); the company default is never deleted. |
| PUT | `/api/v1/admin/base-allowance` · DELETE | `platform-admin` (+ CSRF) | Save the base allowance (`{ value_usd }`, 0 to 100000, whole cents) or remove the saved value so `NUXT_BASE_ALLOWANCE_USD` (else 100) applies again. Takes effect on the next read on every server (a cached report answer keeps the old figure until the report cache expires), no restart. Answers `{ base_allowance }` (the same reading the governance-settings GET carries: `value_usd`, `default_usd`, `built_in_usd`, `from_setting`, `saved_at`). Audited as `governance-setting-changed` / `governance-setting-cleared` with key `allowance.base_usd`; the generic governance-settings PUT refuses that key. |
| GET | `/api/v1/admin/settings/project-lifecycle` · PUT | GET `admin`/`platform-admin`; PUT `platform-admin` + CSRF | Org-wide project-lifecycle settings (the org-wide write is narrowed to `platform-admin`). |
| GET | `/api/v1/admin/settings/client-connection` · PUT | `platform-admin` (+ CSRF on PUT) | The Client connection policy behind the connect dialog (`client_connection_setting`): marketplace source/ref/name, plugin names, enabled clients, support link. PUT validates every field (values end up in pasted commands), upserts the single row and writes an `audit_event` with before/after. |
| POST | `/api/v1/admin/org-units` · DELETE/PATCH `/{id}` · POST `/{id}/move` · POST `/{id}/owners` · DELETE `/{id}/owners/{teammateId}` | `admin`/`platform-admin` + CSRF | Org-unit tree writes: create, edit, delete, re-parent (`move`), and owner add/remove. A region's only parentless units are its `default` unit and its Unplaced holding node: create with no `parent_id` puts the unit under `default`, a parent at or under the holding node is 422, and `move` refuses `new_parent_id: null`, moving `default` or the holding node, and any destination at or under the holding node (400). PATCH also takes `code` (same rules as create): the unit's path and its whole subtree's are rewritten in one statement; 409 when another unit in the region has that code, or when any other unit, active or retired, already holds the new path; the `default` unit's and the holding node's codes cannot change (422) and no unit takes `default` (409). PATCH also takes `finance_code` (string, trimmed, at most 64 characters, or `null`; an empty string clears it; not unique): the response carries it, and the `org-unit-updated` audit row records its old and new value when it changed. The `org-unit-updated` audit row records the old and new code and path. Adding an owner who is not yet a teammate is `platform-admin` only (403 for a region admin). Create and owner add share their checks and audit events with `POST /admin/org-setup/units`. (The read is `GET /api/v1/admin/org-units` above.) |
| DELETE/PATCH | `/api/v1/admin/projects/{id}` | `admin`/`platform-admin` + CSRF | Delete or edit a project (region-clamped). PATCH also accepts `migrate_spend` — see **Migrate** below. |
| POST | `/api/v1/admin/projects/{id}/migrate-preview` | `admin`/`platform-admin` + CSRF | Read-only: what a Migrate would move. See **Migrate** below. |
| GET | `/api/v1/admin/reporting-snapshots/{month}` | `admin`/`platform-admin` | What the month read when it was recorded, plus what it reads now and the movement. `null` = never recorded. |
| POST | `/api/v1/admin/reporting-snapshots/{month}/close` | `admin`/`platform-admin` + CSRF | Record the month. Refused if it has already been recorded. |
| GET | `/api/v1/admin/projects/{id}/assignments` | org role in scope, or a current PM of the project | List a project's teammate assignments (writes are the `assignments` POST/DELETE/PATCH rows above). All four share `assertProjectScopeOrManager`: the org-role arm is `assertProjectScope` (`admin` bound to the project's region, `manager` needs the project in their **own region and** its cost-owning unit in their org subtree, `platform-admin` unbounded), and a current PM of the project passes whatever their org role. The writes lock the project row before the gate. |
| GET | `/api/v1/admin/rate-cards` · POST · POST `/{id}/retire` | `admin`/`platform-admin` (+ CSRF on writes) | Rate-card registry: list, create-card-with-lines (atomic; region admins bounded to own region, a global card is `platform-admin`), and retire. No line-mutation endpoint by design — pricing changes mint a new card. (Distinct from the still-unbuilt bare `/api/v1/rate-cards`.) |
| POST | `/api/v1/admin/regions` · DELETE/PATCH `/{id}` | `platform-admin` + CSRF | Region create / edit / delete — cross-region acts reserved for the super-admin. Delete only takes an empty region (its own `default` and Unplaced units go with it) and 409s naming what is left otherwise. (The list `GET /api/v1/admin/regions` is above.) |
| GET | `/api/v1/admin/regions/{id}/leaders` · POST · DELETE `/{leaderId}` | GET `admin`/`platform-admin`; POST/DELETE `platform-admin` + CSRF | Region leaders: list, add, remove. Writes are platform-admin only: the manager walk that leaders feed is estate-wide. |
| GET/PUT/DELETE | `/api/v1/admin/regions/{id}/project-lifecycle` | `admin`/`platform-admin` (+ CSRF on writes) | Per-region project-lifecycle override: read, set, clear. |
| GET | `/api/v1/admin/reconciliation/**` | `admin`/`platform-admin` (+ CSRF on writes) | Provider-reconciliation admin subtree: `anthropic/{discover,health}`, `github/{coverage,coverage-recheck,discover-orgs,health,map,teammate-search,unresolved}`, `enterprises` (+ `/{id}` PATCH/DELETE, `/{id}/copilot-rate-plans` GET/POST), `orgs` (+ `/{id}` PATCH/DELETE), `backfill` (GET/POST), and `records` (GET). Configures and inspects the billing-reconciliation connectors. Estate-wide routes are `platform-admin` only, because provider configuration is estate config: a route that reads, probes or recomputes region-less provider-enterprise data is platform-admin only. They are: `enterprises` POST/PATCH/DELETE, `enterprises/{id}/copilot-rate-plans` GET/POST, `github/discover-orgs` POST (links orgs of every region), `github/health` GET and `github/unresolved` GET (live-probe one region-less enterprise), `github/coverage` GET and `github/coverage-recheck` POST (per-enterprise coverage; the recheck probes and persists), `backfill` GET/POST (requests target orgs/enterprises of every region), `anthropic/discover` POST (probes a key from the deployment-wide credential namespace), `anthropic/health` GET (lists and live-probes every region's anthropic org), any write to an unmapped org (`region_id` NULL, including creating or unmapping one), any assignment of `credentialSecretName`, and setting or changing `providerEnterpriseId` on an Anthropic org (an Anthropic org without its own key falls back to its enterprise's). Still open to a region `admin`: `orgs` GET/POST and `orgs/{id}` PATCH/DELETE (region-clamped), `records` GET (region-clamped), `github/map` POST and `github/teammate-search` GET (region-clamped), and `enterprises` GET, which returns a region admin only `{ id, provider, externalId, displayName }` per enterprise (`scope: 'picker'`, for the org dialog's GitHub enterprise picker) and an Admin the full record (`scope: 'full'`). The `orgs/{id}` and `enterprises/{id}` PATCH responses are `{ id, updated: true, governanceRecompute: { complete } }`. A `billing` edit recomputes the chargeback verdict of the rows that org or enterprise governs, newest rows first, inside the request for up to 10 s, and commits with the edit. `complete: false` means some rows were not recomputed in the request: the 10 s budget ran out, or a month the scope touches was locked elsewhere and the in-request recompute was skipped. The `governance-recompute` worker converges those rows; the edit itself is saved either way. `complete` is `true` when `billing` was not edited. |
| GET | `/api/v1/admin/diagnostics/network` | `platform-admin` | Network-reachability diagnostic snapshot: per provisioned private-link FQDN, DNS resolution + public/private classification + TCP reachability, plus a copy-paste IT report. Gated at `platform-admin` because it returns private IPs and internal host:port pairs. |
| GET | `/api/v1/admin/diagnostics/otel-logs` | `platform-admin` | Recent OTel log-ingest diagnostic (super-admin only). |
| GET | `/api/v1/admin/diagnostics/rls-posture` | `platform-admin` | Row-level-security posture and capability probe (super-admin only). Reports the connection in use, whether it can provision the non-owner app role (`rolsuper`, `rolcreaterole`, `azure_pg_admin` membership), whether that role exists with its grants, and per-table `relrowsecurity` / `relforcerowsecurity` / policy count / whether the policies actually filter the caller. Read-only — it provisions nothing. |
| GET | `/api/v1/admin/diagnostics/db-performance` | `platform-admin` | The database's own statistics views, read on the request lane so the connection measured is the one requests use. Sections: `statements` (pg_stat_statements top-N by total exec time, plus an `extension` block reporting `preloaded` / `installed` separately — the two are different failures with different fixes, and neither absence fails the probe), `sequentialScans` (with ANALYZE freshness per table — `lastAnalyzed`, `neverAnalyzed`, `rowsChangedSinceAnalyze`, so a scan the planner chose for want of statistics is distinguishable from one it chose correctly; a major-version upgrade leaves a server with none until ANALYZE runs. `lastAnalyzed` is WORST-CASE: for a partitioned table it is the least-recently-analysed partition, not the newest, since the table plans only as well as its stalest member), `cache`, `unusedIndexes`, `sizes`, `settings` (which include `pg_stat_statements.track` and `pg_stat_statements.track_utility` when the library is loaded — `track = 'none'` means the extension is installed and recording NOTHING, and `track_utility = 'on'` makes it store utility statements verbatim, which is why the bicep pins it off). Every section rolls partitions up to their partition ROOT (a partitioned parent reports zero bytes on its own). `statsWindow` names how far back the `pg_stat_user_*` counters reach — the last database-WIDE reset, with `available` distinguishing a failed read from a database that has never been reset. It is a floor, not an exact per-row window: a single table or index can be reset without moving it, and it does NOT describe the `statements` section, which has its own reset domain. `unusedIndexes` excludes unique, primary-key and exclusion-constraint indexes; extension readiness requires `pg_stat_statements.track` to be a collecting value, since `none` yields a readable view that records nothing. Optional `?top=` (zod, 1..50, default 10) is the only parameter — no caller-supplied SQL, no EXPLAIN, no counter reset. **Six transactions, one per section**, each with a transaction-local `statement_timeout` and a client-side race above it, and each declaring itself in `reads` (`{ available: false, error, errorCorrelationId }` when it failed) so an empty section and a failed one are distinguishable. Launched from a button on Admin → Diagnostics, never on page load. |
| GET | `/api/v1/admin/worker-runs` · `/{id}` | list `admin`/`platform-admin`; `/{id}` `platform-admin` (a stored result can carry every region's rows) | Background-worker run history (list + one run's detail); `?summary=24h` returns per-worker duty-cycle aggregates instead (runs/p50/max/busy over terminal runs started in the window — see Performance-Observability); admin-global, no region clamp. |
| POST | `/api/v1/admin/workers/{name}/run` | `platform-admin` + CSRF | Trigger a named worker from the admin UI (RBAC/cookie path). **Distinct from** the HMAC machine-to-machine `POST /api/v1/internal/run-worker/{name}` below — same worker registry, different auth (cookie+RBAC here vs. HMAC there). |
| GET | `/api/v1/admin/workers/enablement` | `admin`/`platform-admin` | The kill-switch state of the whole registry — every worker, its description, its live cron (null when it has no scheduled job), and whether it is enabled. An absent row means enabled, so the read returns the full fleet rather than a list of exceptions. |
| PUT | `/api/v1/admin/workers/enablement` | `platform-admin` + CSRF | Turn one scheduled worker on or off; takes effect on that worker's next tick. A disable requires a `reason`. `400` for an unknown worker name or one with no scheduled job. Attributed (`updated_by`/`at`) and audited as `worker-enabled` / `worker-disabled`. **Write is global-only, unlike the read**: `worker_enablement` has no region column and every worker it governs runs globally, so a toggle reaches past a region admin's scope — the admin card renders for a region `admin` but offers no toggle. |
| POST | `/api/v1/admin/region/{regionId}/re-resolve` | `admin`/`platform-admin` + region scope + CSRF | Re-apply the current placement configuration to the people already in one region. |
| GET | `/api/v1/admin/org-units/{id}/occupancy` | `admin`/`platform-admin` + region scope | Who sits in a unit without belonging to it, grouped by whose team they are. |
| GET | `/api/v1/admin/diagnostics/attribution-gaps` | `admin`/`platform-admin` | Devices that are emitting but whose spend is not being attributed. |
| GET | `/api/v1/admin/diagnostics/instance-telemetry?instanceId=&hours=` | `admin`/`platform-admin` + region scope | What telemetry one device actually sent, read from Log Analytics by the app — the next step after an attribution gap. |
| GET · POST | `/api/v1/admin/diagnostics/telemetry-recovery` | read `admin`/`platform-admin`; enqueue `platform-admin` + CSRF | Enqueue a widened re-read of already-ingested telemetry (beyond the joiner's default lookback) and read the queue's status. |
| GET | `/api/v1/admin/diagnostics/ab-decomposition` | `platform-admin` | Why chargeable (§B) differs from attributed (§A): the full decomposition. |
| GET · POST | `/api/v1/admin/diagnostics/governance-unresolved` · `/recheck` | `platform-admin` (+ CSRF on recheck) | Rows whose provider org / enterprise could not be resolved, and an on-demand resweep. |
| POST | `/api/v1/admin/diagnostics/provider-wire-shape` | `platform-admin` + CSRF | What the providers actually send: a stored-payload scan by default, live provider calls on request. |
| GET · POST | `/api/v1/admin/governance-cutover` · `/preflight` · `/activate` · `/rollback` | `platform-admin` (+ CSRF on writes) | Governance cutover: state, preflight, switch money paths to governance data, and roll back before any closed period uses it. |
| GET | `/api/v1/admin/governance/personal-subscriptions` | `platform-admin` | Reviewer view of teammate-declared personal subscriptions for a month. |

## Project cost feed (system identities)

A read-only interface a timesheet or project system pulls from. It is **not** a
session route: the caller presents a system token, created by a platform admin
under the admin rows above. Adopter guide with a worked example:
[Project Cost Feed](Project-Cost-Feed.md).

| Method | Path | Auth gate | Purpose |
|---|---|---|---|
| GET | `/api/v1/feed/project-costs` | `Authorization: Bearer tsk_...` (a system identity) | AI cost per project per UTC day, by tool and kind of work (attributed) and by tool (billed), for the projects in the identity's scope. Query: `from` and `to` (UTC days, `to` exclusive, 1 to 62 days apart), optional `project` (one code), `after` (the `next_after` of the previous page), `limit` (default 200, at most 1000). 401 for a missing, unknown or revoked token (`WWW-Authenticate: Bearer`), 400 for a bad query, 429 with `Retry-After` over the identity's per-minute limit. Every call is audited (`system-client-read`, or `system-client-denied` with a reason); a token that matches nothing is logged, not audited. When the agent cost export is configured, a project with a linked agent also carries `agent_cost` (agent run cost rows by day plus incomplete reasons), kept apart from attributed and billed, and `agent_cost_coverage` (`delivered_through`, `still_filling_days`, `incomplete`); both are absent when it is off. No person-level rows. |

## Internal (machine-to-machine)

The scheduler entrypoint for background workers, driven by the `caj-ts-*`
Container Apps cron jobs.

| Method | Path | Auth gate | Purpose |
|---|---|---|---|
| POST | `/api/v1/internal/run-worker/{name}` | HMAC-SHA-256 (internal) | Run a named background worker; `{name}` is resolved against a static registry (unknown names 404 before any worker loads). Returns `{ worker, duration_ms, result }`. |

Auth detail: headers `X-Internal-Signature` (=
`hex(HMAC-SHA256(key, "${timestamp}\n${METHOD}\n${path}\n${sha256hex(body)}"))`)
and `X-Internal-Timestamp` (unix seconds), replay window ±60s, uniform 401 on
any failure. The key (`NUXT_INTERNAL_WORKER_HMAC_KEY`) is separate from the
session HMAC for blast-radius isolation.

## Auth lifecycle

Session probe, logout, and the non-production persona-override controls (disabled in dev).

| Method | Path | Auth gate | Purpose |
|---|---|---|---|
| GET | `/api/v1/auth/me` | none (probe) | Current-session probe; always 200, returns `{ authenticated:false }` when unauthenticated. Authenticated responses carry `reporting: { visible, scope }` — the Reporting nav verdict (see below). |
| POST | `/api/v1/auth/logout` | cookie | Clear the persona-override sidecar cookie (the OIDC session itself is cleared by nuxt-oidc-auth's own logout route). |
| POST | `/api/v1/auth/stop-impersonating` | cookie | Clear the persona-override sidecar so the next request returns to the real OIDC identity. |
| POST | `/api/v1/auth/dev-login` | non-prod gate (else 404) | Non-production persona override only — **disabled in dev** (`allowPersonaOverride=false`); triple-gated on env + Entra-admin caller + non-production; mints an audited HMAC-signed `ts_persona_override` sidecar cookie. |

### The Reporting nav verdict

`/api/v1/auth/me` returns `reporting: { visible, scope }` on every authenticated
response. It is the server's single answer to "may this caller see the Reporting
nav entry, and where does it point". The nav renders it and does not re-derive
it.

- `visible` — true when the caller holds a reporting role (`manager`, `admin`,
  `platform-admin`), **or** has at least one report tab: it follows
  `GET /api/v1/reports/meta` and is true exactly when `scopes` is not empty
  (one shared rule, `shared/nav/report-tabs.ts`). A developer in a real region
  has their own region report; a person in the holding region with no
  cross-region grant and no other tab has no entry.
- `scope` — the literal scope code `'cost-centre'` for a Business-Unit owner
  without a reporting role, so the entry deep-links to their P&L; otherwise
  `null`, meaning link to bare `/reporting`
  and let the shell land on its own `defaultScope`.

A reporting role is resolved from the session alone and issues no query.
Resolver: `server/auth/nav-visibility.ts`.

## Health

| Method | Path | Auth gate | Purpose |
|---|---|---|---|
| GET | `/api/health` | none (edge-exempt) | Startup, readiness and Front Door origin probe (process up plus DB `SELECT 1`); 200 `{ status:'ok', checks:{db:'up'}, version }`, 503 `degraded` on DB-ping failure. `?probe=live` is the liveness probe: 200 `{ status:'ok', version }` without touching the database. Excluded from the front-door header check where that gate is applied, and from the app rate limiter (both match the path without its query). |
| GET | `/api/v1/meta/build` | none | What this instance is running (app version, short commit, deploy environment). Unauthenticated so the login page can show it; the example deploy workflow reads the commit from it. |
| GET | `/api/v1/governance/settings` | `requireAuth` | The resolved governance dials for the caller's region (region override over the platform row). |

---

## Planned / not yet implemented

The following surfaces are designed but **not built** — none exist in
`server/api/**` today. They are listed so the roadmap stays visible; do not
treat them as a live API.

- **Copilot OTLP bridge** — a separate ACA service receiving `POST /v1/{traces,logs,metrics}` from Copilot CLI, stamping attested identity and forwarding to Azure Monitor. *Not built.*
- **Attribution ledger reads** — `GET /api/v1/attribution/by-{teammate,project,cou,region,tool-model,session}`. *Not built; attribution is surfaced only via `/me/home`, `/me/usage` and the `/reports/**` aggregates today.*
- **Spill reconciliation reads** — `GET /api/v1/spill/by-cou`, `/spill/by-workspace`, `/spill/report`. *Not built.*
- **Retrospective claim workflow** — `POST/PATCH /api/v1/claims`, `GET /claims/unclaimed`, `GET /claims/by-teammate`, `POST /claims/{id}/override`. *Not built (the membership-gated `/me/sessions/{sid}/assign` partly meets the retroactive-tagging need by a different mechanism).*
- **Bare rate-card CRUD** — the top-level `GET/POST /api/v1/rate-cards`, `PATCH /rate-cards/{id}`, `POST /rate-cards/{id}/lines`, `DELETE /rate-cards/{id}`, `POST /rate-cards/recost`. *Not built.* Note: the **admin** rate-card surface (`GET/POST /api/v1/admin/rate-cards` + `POST /api/v1/admin/rate-cards/{id}/retire`) **is** built — see the Admin table. There is deliberately no line-mutation or recost endpoint (pricing changes mint a new card; mistakes retire).
- **Generic project registry CRUD** — bare `GET /api/v1/projects`, `PATCH /projects/{id}`, `GET/POST /api/v1/projects/repos`. *Not built. Projects are created through `POST /api/v1/admin/projects`, `POST /api/v1/projects` (Project managers list holders) and project-request approval; the only project field a PM can change is the end date (`PATCH /projects/{id}/timeline`).*
- **Limits / tiers / bursts** — CRUD under `/api/v1/limits`, `/api/v1/tiers`, `/api/v1/burst`. *Not built (only `/api/v1/allocations/*` exists).*
- **Additional admin writes** — `/api/v1/admin/identity-map`, `/api/v1/admin/recost`, `/api/v1/admin/connectors` (+ `/{id}/api-key`), `/api/v1/admin/inbox`, `/api/v1/admin/notification-rules`. *Not built.*
- **Financial connectors (FIN)** — the `FinancialConnector` interface, connector ingest `POST /api/v1/connectors/{id}/ingest`, and sync-conflict admin endpoints `/api/v1/admin/sync-conflicts`. *Not built; pilot config is manual. The outbound connector idea is replaced for cost data by the pull interface in [Project Cost Feed](Project-Cost-Feed.md).*
- **OpenAPI / v2 / deprecation** — `GET /api/v1/openapi.json`, any `/api/v2/...` surface, and `410 Gone` + `Deprecation`/`Sunset` (RFC 8594) machinery. *Not built.*


## Moving a person, and what reports do with their usage

Reports group and scope a person's usage by where they sit **now**
(docs/design/current-org-lens/00-design.md). So moving somebody, by hand, in bulk,
through the placement check or through Org setup, moves all of their usage in
every report within a minute (the report cache's lifetime), history included.
Nothing is rewritten: each usage row keeps the placement stamped when it was
recorded, and no report reads it.

`PATCH /admin/users/{id}/org-unit` and `POST /admin/users/bulk-place` take
`{ org_unit_id }` (bulk: `{ teammate_ids, org_unit_id }`). A request that still
carries `rehome` is refused with 400 ("Recorded usage no longer moves with a
person: reports follow where people sit now.") so a stale client fails loudly.
Usage tagged to a project stays with the project's Business Unit; moving that is
Migrate, below.

### `GET /api/v1/admin/reporting-snapshots/{month}`

`admin`/`platform-admin`. Returns `null` when the month was never recorded —
distinct from recorded-and-unchanged, which comes back with
`chargeableUnchanged: true`.

| field | meaning |
|---|---|
| `snapshot` | what the month read when it was recorded, and who recorded it |
| `current` | what it reads now |
| `deltaUsd` | the movement, or `null` when the two are not comparable |
| `incomparableReason` | `basis-changed` / `version-changed` — why the arithmetic was withheld |
| `chargeableUnchanged` · `attributedMoved` | the two questions a reader actually asks |

The delta is the point of the snapshot: the bill lands after the month is
reported, so the product's job is to surface the movement rather than refuse the
correction. It compares company-wide totals only, so a restructure that moves
money between regions or Business Units without changing those totals shows no
delta; finance's own export is its record of how a month was split. `chargeable` reads `v_finance_chargeback_month` (Anthropic ∪ Copilot
pooled, minus `copilot-unclassified`, which is counted and alerted but never
charged) — the same query that recorded it, so the delta cannot drift from what
it measures.

## Migrate — re-homing a project's recorded spend

`attribution_record.cost_owning_unit_id` is stamped when a usage row is written
and is never refreshed, so changing a project's Business Unit affects FUTURE
usage only. Migrate applies the change to usage already recorded.

Reachable only from these admin endpoints. Directory/graph placement never
re-homes recorded spend.

### `POST /api/v1/admin/projects/{id}/migrate-preview`

```jsonc
{
  "to_cost_owning_unit_id": "<uuid>",           // must be active, and in the project's region
  "range": { "from": "2026-08-01" }              // or { "from": "all", "confirm_unbounded": true }
}
```

Writes nothing. Returns:

| field | meaning |
|---|---|
| `affected[]` | `{ periodMonth, rows, usd }` per period that would change |
| `refused[]` | `{ periodMonth, rows, usd, reason }` — `archived` is the only reason; left alone and named |
| `fromCostOwningUnits[]` | every BU the rows are moving away from, with rows and dollars |
| `totalRows` / `totalUsd` | totals over `affected` only |
| `token` | binds this preview to the row set it described |

`from: "all"` means every recorded period and requires `confirm_unbounded: true`.
A month that has been snapshotted is still migrated: recording a month is a
snapshot, not a lock.

### `PATCH /api/v1/admin/projects/{id}`

Two additional optional fields, valid only together with `cost_owning_unit_id`:

```jsonc
{
  "cost_owning_unit_id": "<uuid>",
  "migrate_spend": { "from": "all", "confirm_unbounded": true },
  "migrate_expect_token": "<token from the preview>"   // required with migrate_spend
}
```

Without `migrate_spend`, the PATCH edits the project only; the response and
audit payload carry no migrate fields.

The migrate runs in the same transaction as the project update, holds a
`reportingSnapshot` advisory lock for each period it touches, bumps
`ts_recorded` so the rollup worker recomputes, and skips archived days. On
success the response carries `migrated` (`rows_updated`, `usd_moved`,
`periods_affected`, `periods_refused`). The report cache is dropped after
commit.

A stale `migrate_expect_token` returns **409** with the CURRENT plan in
`data.current_plan`, so the caller can re-confirm against what is true now. When
that plan is empty **and refuses nothing** the spend is already on the destination — the commonest cause
is a large migration whose transaction committed after the client stopped
waiting — and the 409 says so rather than blaming a concurrent write. Re-running
is safe: the write is a stamp move, never an increment.

**400** when `migrate_spend` is sent without `cost_owning_unit_id`, or without
`migrate_expect_token`.

The `project-updated` audit row carries `migrate_spend` carrying every source BU,
the target, the range, rows updated, dollars moved (measured from the rows that
moved) and dollars planned, the affected periods and days, and every refusal.
