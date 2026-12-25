# Data Protection

For InfoSec / data-privacy review of TokenScope. What data the system holds,
where it lives, how it's protected, and the one property that matters most:
**TokenScope stores token-usage *metadata* only — never prompt or response
content.**

See also [Security Overview](Security-Overview.md)
([Authentication & Security](Authentication-and-Security.md) as-built),
[Architecture](Architecture.md), [Data Model](Data-Model.md), and
[Client telemetry filtering](Client-Telemetry-Filtering.md) for the Copilot and Codex device-side field lists.

Labels used throughout: **[Current]** = as-built and running; **[Planned]** =
designed, not yet enforced; **[VERIFY]** = needs deployment-owner confirmation.

---

## The headline: metadata, not content

> **TokenScope's hosted usage pipeline records counts and attribution metadata.**
> Its usage records exclude prompts, responses, file contents and native message bodies.

The Codex native exporter can include content in its device-local request. The
TokenScope loopback receiver rebuilds each outgoing usage record from the
allowlist and neither writes the raw request to disk nor sends it to Azure.
Copilot's usage extension also builds its outgoing records on the device.
[Client telemetry filtering](Client-Telemetry-Filtering.md) lists the fields
and explains the legacy Copilot trace file.

A valid live Codex completion from a ChatGPT workspace can carry
`tokenscope.openai_workspace_hash`, including for personal or unconfigured
workspaces. The receiver derives this deterministic SHA-256 hash locally from
the lowercase workspace UUID using the fixed TokenScope prefix. The usage
record carries no raw Codex account or workspace ID, email, or auth mode. The
hash can link records from the same workspace. TokenScope retains it in
Azure logs and attribution metadata, and matches it against the workspace
UUID that an administrator registered separately before using a completion
for Enterprise reconciliation. Unmatched usage remains eligible for project
attribution in the unknown billing lane. API-key usage and historical replay
omit the hash. [Workspace evidence](Client-Telemetry-Filtering.md#teammate-identity-and-workspace-evidence)

Claude Code emits OpenTelemetry `api_request` **log events** carrying token
**counts** — `input_tokens`, `output_tokens`, `cache_read_tokens`,
`cache_creation_tokens`, `cost_usd`, `model`, `request_id`, `duration_ms`.
There is **no message-body field** in the telemetry contract. The read joiner
records counts / cost / model / timestamp per session into `attribution_record`.

Confirmed against the as-built schema — `attribution_record`
(`drizzle/schema/attribution.ts`) has these columns and **no content column**:

| Carries | `tokens` (count) · `cost_usd` · `model` · `token_type` · `ts_event` · session/teammate/project/org FKs |
|---|---|
| **Does NOT carry** | prompt text · response text · file paths · code · message bodies |

This is the hosted usage pipeline's primary **data-minimisation** property:
conversation content stays outside the supported server telemetry contract.
(Sources: [Data Model](Data-Model.md) `attribution_record`;
[Claude Code Client](Claude-Code-Client.md#telemetry-contract).)

---

## Data classification

What TokenScope holds, ranked by sensitivity.

| Data | Class | Where stored | Retention |
|---|---|---|---|
| **Identity** — Entra OID, email (`teammate`, `instance_attestation.principal_email`, `teammate_identity_map`), the device name its owner sets (`instance_attestation.display_name`) | **PII** | Postgres | ~12 mo active, then soft-purge. Device fields: **[Current]**. Name and email of a person who never signed in: built, off by default. Of a person who signed in: **[Planned]** before 22 May 2027 (issue 1331) |
| **Claude account address** (`attribution_record.emitting_email`): the account signed in to Claude Code, which can be a personal one | **PII** | Postgres, with each Claude usage record; Log Analytics | no automated removal **[Current]** |
| **Feedback** (`feedback`, `feedback_message`, `feedback_picture`): what a person wrote to the Admins, the answers, and one picture if an Admin allowed pictures. In GitHub as issues too, if an Admin turned that on | Internal; can hold whatever the person typed or showed | Postgres | Sender deletes it at any time; picture 90 days; 90 days after Fixed or Not planned **[Current]** |
| **Emit handoff code** (`emit_handoff`, one-time device setup) | Secret | Postgres — **hashed** (HMAC-SHA-256, KV service key) | ~5 min, single-use; raw never stored |
| **OAuth access and refresh tokens** (`oauth_token`, the device's durable credential) | Secret | Postgres — **hashed** (HMAC-SHA-256, KV service key) | access 30 days; refresh 90 days, renewed while the device is in use; raw never stored |
| **Org / project metadata** — units, project codes, `raw_project_code`, client-facing name | Confidential (business) | Postgres | life of project (soft-retire) |
| **Telemetry-derived usage** — token counts, model, cost, timestamps, session id, token-type (`attribution_record`, `actual_spend`) | Internal (non-PII per row, but joins to a person) | Postgres | ~7 yr finance horizon **[VERIFY w/ finance]** |
| **Governance** — budgets, allocations, limits, tiers | Internal | Postgres | life of policy |
| **Audit log** (`audit_event`) | Internal — security record | Postgres (append-only) | indefinite **[Current]** |
| **Usage telemetry events** (`OTelLogs`) | Internal usage and attribution metadata, including pseudonymous Codex workspace hashes when available | Azure Log Analytics Workspace — **query private** (AMPLS PE, in-VNet only); **ingestion public** (DCE) | workspace-configured **[VERIFY]** |

> Telemetry rows are not content, but a row keyed to a `teammate` is
> *attributable to a person*. Treat the joined view as PII-adjacent; the raw
> count rows are not PII on their own.

---

## Data flow — PII vs non-PII at each hop

![With TokenScope's client settings no prompt or response text leaves the device, but Claude Code attaches the signed-in email to its events, and that email reaches Log Analytics and a column on attribution_record](images/data-protection-pii-hops.svg)

1. **Device → Azure Monitor.** Each `api_request` log event carries token counts, `cost_usd`, `model`, Claude's `session.id` and TokenScope's resource attributes (`tokenscope.instance_id`, `project.code_hash`, `tool`). Claude Code also attaches `user.email` and `organization.id`. TokenScope does not strip them. **[Current]**, strip/keep policy **[VERIFY / Planned]**.
2. **Azure Monitor → joiner.** `OTelLogs` keeps every attribute as emitted. The joiner's KQL reads `api_request` rows for one `tokenscope.instance_id` (`server/azure/reader.ts`) and takes the teammate from `instance_attestation`, never from the email.
3. **Joiner → Postgres.** It writes the ledger row to `attribution_record`, with the email canonicalised into `emitting_email` and the org id into `emitting_org_id` as evidence for the billing lane. Entra identity (OID, email) lives in `teammate`, `instance_attestation.principal_email` and `teammate_identity_map`.
4. **Postgres → dashboard.** Reads go through Entra OIDC and the application's role and scope checks (`requireRole`, the region and unit clamps). Row-level security policies exist but do not execute: the app connects as the table owner, which RLS does not restrict, and [ADR-0013](Design-Decisions.md#adr-0013--authorization-is-enforced-in-the-application) keeps it that way. This is where names and emails are shown back.
5. **Not emitted by default.** Setup writes `OTEL_LOG_USER_PROMPTS=0` and `OTEL_LOG_TOOL_DETAILS=0` into the Claude Code settings, so Claude Code sends no prompt text or tool parameters, whatever the shell says. A device connected earlier gets both at its next session start, unless its settings file already gives a value. This is a client setting, not an enforced boundary: a person or a repository that sets either variable to `1` in Claude Code settings would send that content, and the data collection rule stores every log event it receives. The joiner reads only `api_request` events.

*With the default client settings content stays on the device; identity does not, as `user.email` when Claude Code supplies it, and it is stored twice before anyone signs in to read it.*

---

## Encryption

| Layer | Posture | Status |
|---|---|---|
| **In transit — edge** | TLS 1.2+ at the upstream WAF (OWASP ruleset); HTTPS-only ingress. *(In a Front-Door-fronted topology the edge is Azure Front Door + WAF policy — optional, `enableFrontDoor`.)* | **[Current]** |
| **In transit — data plane** | Postgres, Redis, Key Vault reached over **private endpoints inside the VNet** (no public exposure / no TLS-over-internet hop) | **[Current]** |
| **In transit — telemetry** | TLS 443 to Azure Monitor's Data Collection Endpoint (`monitor.azure.com`) | **[Current]** |
| **At rest — Postgres** | Flexible Server platform-managed encryption | **[Current]** |
| **At rest — Key Vault** | HSM-backed; soft-delete + purge-protection for prod | **[Current]**, prod hardening **[Planned]** |
| **At rest — Log Analytics** | Azure platform-managed encryption | **[Current]** |
| **CMK (customer-managed keys)** | Available where data classification mandates | **[Planned / on demand]** |

"Platform defaults" = Azure-managed keys everywhere unless CMK is required.
(Source: `architecture.md` §Encryption posture; per-store settings in
[Deployment & Operations](Deployment-and-Operations.md).)

---

## PII handling & minimisation

- **The PII is emails and Entra OIDs** — held in `teammate`,
  `teammate_identity_map`, and denormalised onto `instance_attestation`
  (`principal_oid`, `principal_email` for audit display).
- **A device name is display only.** The name a teammate gives a device on My
  account (`instance_attestation.display_name`, mig 0171) is shown to them and
  to admins, never matched or attributed on, never sent on the telemetry wire,
  and never written into a report or export (the Activity CSV has no device
  column). Like the device's other personal fields, the purge clears it only
  once the device has ended; its owner can clear it at any time. Its rename
  audit event records that a name was set or cleared, not the name, so the
  audit log cannot keep it past the purge. **[Current]**
- **`raw_project_code` is audit/display only.** It can embed client identity
  (`PRJ-CLIENTX-RENEWAL`), so the canonical `code_hash` (SHA-256) is the value
  that crosses any AI-coaching boundary — the raw code and client name **never**
  do. **[Current]** for the hashing; the coach itself isn't built (see Planned).
- **Soft-purge over hard-delete.** A purge clears the PII fields
  (`principal_email`, `claimed_email`, `raw_project_code`, the owner's device
  name `display_name`, notes) and sets `ts_purged`, while
  *retaining* the row and `instance_id` so the
  `attribution_record → instance_attestation` FK stays valid across the much
  longer finance-audit horizon. Both halves are **[Current]**: the schema
  column, and the nightly `soft-purge` worker that enforces it (03:00 UTC,
  12-month window, one `session-pii-purged` audit event per row). It purges
  ENDED devices only: a device in use renews its life, and needs its identity
  columns while it is live.
- **Credentials are never stored raw.** The emit handoff code and the OAuth
  access and refresh tokens are stored only as an HMAC-SHA-256 hash (Key-Vault
  service key), so rotating the key invalidates them all at once. **[Current]**
- **k-anonymity suppression on the directory diagnostic.** The Region-rules
  "which directory attribute maps to region on my tenant?" diagnostic
  (`GET /api/v1/admin/directory/field-distribution`,
  `shared/placement/field-distribution.ts`) samples the directory and returns,
  per attribute, coverage + the top distinct values. It is **PII-safe by
  construction**: only attribute *values* (company / country / …) and counts —
  never names or emails — and a **k-anonymity floor of `MIN_CELL = 5`** suppresses
  any value cell seen fewer than 5 times (rare values fold into an "other"
  bucket), so a rare value + count can't de-anonymise one person. The endpoint is
  **global-roles-only** (`requireRole('platform-admin')`), the
  same posture as the region rules it feeds. **[Current]**

---

## Retention

| Item | Window | Status |
|---|---|---|
| Emit handoff code | ~5 min, single-use, hashed | **[Current]** |
| OAuth access / refresh token | 30 days / 90 days renewed in use, hashed | **[Current]** |
| `instance_attestation` PII | ~12 mo active → soft-purge (PII cleared, row kept) | **[Current]** — column + the nightly `soft-purge` worker |
| Feedback and its picture | 90 days after it was closed; picture 90 days after sending; at once when its sender deletes it | **[Current]**: the nightly `soft-purge` worker |
| `attribution_record` | ~7 yr finance-audit horizon | **[Current]** (no automated purge); ~7 yr **[VERIFY w/ finance]** |
| Vendors' raw per-person usage records | 13 months | `archive-provider-lane` is built and off by default; the copy kept with each spend record (`actual_spend.raw_payload`) is **[Planned]** before 22 May 2027 (issue 1331) |
| Name and email of a person who has left | ~12 to 13 months | Never signed in: `soft-purge`, off by default. Signed in: **[Planned]** before 22 May 2027 (issue 1331) |
| `audit_event` | indefinite, append-only (trigger-enforced) | **[Current]** |
| Log Analytics `OTelLogs` | workspace-configured | **[Current]**, value **[VERIFY]** |
| Coaching-nudge text | ~30 day purge | **[Planned]** — coach not built |

> **Two retention jobs run today, and the rest are still windows on paper.**
> The nightly `soft-purge` worker enforces the 12-month `instance_attestation`
> PII window. The nightly `session-gc` worker deletes used or expired handoff
> codes after a day, and revoked or refresh-expired OAuth tokens after 30 days;
> an expired code or token is refused at use before then. `archive-ledger`, which retires cold `attribution_record`
> partitions, is registered but not scheduled on any deployment, and does
> nothing unless `LEDGER_ARCHIVE_ENABLED=true`. Append-only audit retention is
> enforced by a DB trigger that denies UPDATE/DELETE. Everything else in the
> table above is a designed window with no job behind it yet.

---

## Data residency

- **Single-region deployment.** TokenScope deploys into one region and resource
  group (chosen via `location` / passed at `-g`); all stores live in that region.
  **[Current]**
- **Region and org-subtree scoping.** Multi-tenant tables carry `region_id` /
  `org_unit_id`, and every scoped surface clamps on them in-query through shared
  scope-predicate helpers. This is the authorization boundary; see
  [Authentication & Security](Authentication-and-Security.md). **[Current]**
- **Sovereignty posture:** all stores (Postgres, Key Vault, Log Analytics) are
  Azure PaaS within the deploying tenant and the single deployment region — data
  does not leave Azure / the deployment region. Cross-region data isolation is
  enforced by *single-region deployment* and the application's region checks;
  the RLS region policies do not execute ([ADR-0013](Design-Decisions.md#adr-0013--authorization-is-enforced-in-the-application)). **[VERIFY]** the tenant/region against the
  deployment owner's data-classification policy for the target dataset.

---

## Planned (not yet enforced) — summary for reviewers

| Control | State |
|---|---|
| Formal retention/expiry jobs (Log Analytics tiering; attribution beyond the archive worker) | **[Planned]** — `archive-ledger` (retires cold `attribution_record` partitions) is not scheduled and is off unless `LEDGER_ARCHIVE_ENABLED=true`; nothing tiers Log Analytics |
| Deployment-time region choice (residency) | **[Planned]** — a single region is fixed per deployment today (via `location`) |
| AI-coaching privacy boundary (hash-only, aggregates-only, 30 d purge) | **[Planned]** — coach not built; the privacy *contract* is documented as the bar any future build must meet |
| Strip/keep policy for Claude's own identity attrs in telemetry | **[VERIFY / Planned]** |

The coaching data-path contract (only aggregates + hashed `code_hash` cross the
boundary; raw code / client name / message content never do) is a **binding
design constraint** for the future feature, not shipped behaviour.
