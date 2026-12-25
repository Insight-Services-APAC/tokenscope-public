# Configuration

TokenScope is configured entirely by environment variables (no secrets in the
tree). Locally they live in `.env` (copy `.env.example`); in Azure they are
container-app env vars, with secrets sourced from Key Vault. This page groups the
variables by concern. **Required-to-boot** variables are marked ⛔.

> Runtime overlay: secrets and per-environment values are not baked into the
> build — `nuxt.config.ts` declares placeholders and Nuxt overlays the real values
> from the environment at boot, so the same image runs in every environment. The
> one exception is `NUXT_OIDC_AUTH_DEV_MODE`, which is also read at **build** time
> (it decides whether the OIDC module is enabled and which rate-limit profile
> applies). Build production images with it unset.

## Core / boot ⛔

| Variable                                     | Purpose                                                                                                                                  |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL` ⛔                            | PostgreSQL connection string. Also used by the worker CLI.                                                                               |
| `REDIS_URL`                                  | Redis connection string (ephemeral state).                                                                                               |
| `NUXT_SESSION_SECRET` ⛔                     | Signs the app session.                                                                                                                   |
| `NUXT_HMAC_SESSION_KEY` ⛔                   | HMAC key for session integrity (≥32 chars).                                                                                              |
| `NUXT_INTERNAL_WORKER_HMAC_KEY` ⛔           | HMAC key the external scheduler signs worker calls with (≥32 chars). Separate from the session key.                                      |
| `NUXT_DEPLOY_ENV` / `NUXT_PUBLIC_DEPLOY_ENV` | `local` \| `sandbox` \| `dev` \| `staging` \| `production`. Drives the demo-capable allowlist (only `local`/`sandbox` are demo-capable). |
| `NUXT_PRIVATE_NETWORKING` | Set by the templates from `enablePrivateNetworking`. `false` tells the network check that the database, Key Vault and Azure Monitor have public addresses. Any other value, or none, expects private ones. |

## Auth / OIDC (Microsoft Entra)

Optional during first bring-up (dev mode); required for real sign-in.

| Variable                                                                                                                                                                 | Purpose                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `NUXT_OIDC_AUTH_DEV_MODE`                                                                                                                                                | `true` locally disables real OIDC and enables the persona cookie. **Must be unset or `false` in production, both at build and at run time.** |
| `NUXT_OIDC_PROVIDERS_ENTRA_CLIENT_ID` / `_CLIENT_SECRET` / `_REDIRECT_URI` / `_AUTHORIZATION_URL` / `_TOKEN_URL` / `_TENANT_ID` / `_LOGOUT_URL` / `_LOGOUT_REDIRECT_URI` | Entra OIDC app registration wiring.                                                                      |
| `NUXT_OIDC_SESSION_SECRET` / `NUXT_OIDC_AUTH_SESSION_SECRET` / `NUXT_OIDC_TOKEN_KEY`                                                                                     | OIDC module encryption keys — **must stay stable across revisions** or every session breaks on redeploy. Floors: the two session secrets ≥ 48 characters; the token key a base64-encoded 32 bytes (44 characters). A value set below its floor (or with low entropy) logs a warning at boot; it does not stop the app. |
| `NUXT_ALLOW_PERSONA_OVERRIDE`                                                                                                                                            | Demo persona impersonation gate. **Must be `false` in production.**                                      |
| `NUXT_BOOTSTRAP_ADMIN_EMAIL`                                                                                                                                             | First Entra sign-in whose mail/UPN the directory confirms for that account becomes `platform-admin` on JIT creation. Unset it once an admin exists. While the directory can't be reached, that first sign-in is refused and creates nothing; a later try succeeds. The check runs only when the row is created: if the first admin signed in as a developer, set their `teammate.role` to `platform-admin` in the database. When exclusion patterns exist, the sign-in token must carry a UPN claim or the sign-in is refused. |
| `NUXT_ENROLLMENT_SECRET`                                                                                                                                                 | Optional bootstrap secret for the unauthenticated emit-on-install enrol endpoint (`POST /api/v1/setup/enroll`): a plugin presenting it may enrol. Unset = only secrets in the `enrollment_secret` table are accepted. The normal OAuth setup path does not need it. The plugin's start-of-session hook does the enrolling: where Claude Code's managed settings set `allowManagedHooksOnly`, force-enable the plugin there (`"enabledPlugins": { "tokenscope@tokenscope": true }`), or no device ever connects. |
| `NUXT_OAUTH_CLIENT_ID`                                                                                                                                                   | Optional; normally unset. MCP clients register dynamically and the redeem response carries each device's real client id. If set, it is only copied into the Copilot provisioning bundle. |

## Telemetry read path (Azure Log Analytics)

| Variable                            | Purpose                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `NUXT_TELEMETRY_READER`             | Which telemetry store the read-joiner queries. `log-analytics` in Azure; unset (the default, `local`) reads the local collector at `NUXT_AZURE_MONITOR_ENDPOINT`. |
| `NUXT_LOG_ANALYTICS_WORKSPACE_ID`   | The workspace the read-joiner queries.                                                                                                                                                                                                                                                                                               |
| `NUXT_AZURE_MI_CLIENT_ID`           | User-assigned managed identity client id (query + ingest auth).                                                                                                                                                                                                                                                                      |
| `NUXT_AZURE_MONITOR_AUTH`           | `mi` for managed identity.                                                                                                                                                                                                                                                                                                           |
| `NUXT_AZURE_MONITOR_LOGS_ENDPOINT`  | Full DCR OTLP-logs ingest URL (the Data Collection Endpoint URL). The server hands it to devices at provision time; devices send OTLP there directly.                                                                                                                                                                                                                                                                                                       |
| `NUXT_AZURE_MONITOR_ENDPOINT`       | Local/dev collector endpoint the reader queries; also the logs-ingest fallback when `_LOGS_ENDPOINT` is unset.                                                                                                                                                                                                                       |
| `NUXT_AZURE_MONITOR_QUERY_ENDPOINT` | Log Analytics query endpoint override. Leave unset: the SDK default (`api.loganalytics.io`) also works when the query path is private (`monitorQueryPrivateOnly`). |
| `NUXT_JOINER_INSTANCE_CAP`          | Max instances scanned per read tick (default 500). Raise this — not the liveness window — if `worker_run.result->>'selectionCapHit'` is non-null.                                                                                                                                                                                    |
| `NUXT_JOINER_LIVE_BEARER_HOURS`     | How recently an open instance must have minted an ingest bearer to count as live and be re-scanned, regardless of enrolment age (default 336 = 14 days; min 1, max 2160 = 90 days). Widening is safe but enlarges the selection against `NUXT_JOINER_INSTANCE_CAP`; out-of-range values fall back to the default or clamp, and warn. |
| `NUXT_AZURE_DCR_RESOURCE_ID`        | ARM resource id of the Data Collection Rule, for the ingest-coverage metrics probe (needs Monitoring Reader on the DCR; Bicep sets both). Unset = the probe reports unknown. |
| `TELEMETRY_DAILY_CAP_GB`            | The telemetry workspace's daily ingestion cap in GB. Bicep sets it from the value that sets the cap. The `telemetry-cap` ops alert raises a critical at 80% of it; unset, empty or not positive = the alert cannot decide and stays indeterminate. |
| `NUXT_COPILOT_NATIVE_OTEL`          | `true` enables the native Copilot GenAI read-side (default off).                                                                                                                                                                                                                                                                     |

## Directory placement (Microsoft Graph)

| Variable                    | Purpose                                                                            |
| --------------------------- | ---------------------------------------------------------------------------------- |
| `NUXT_GRAPH_DIRECTORY_MODE` | `graph` to place teammates into Business Units from Entra (directory attributes + manager chain); empty = mock. |
| `NUXT_GRAPH_BASE_URL`       | Microsoft Graph base URL.                                                          |

Placement precedence, highest first: a directory-attribute rule naming a
**unit**; a manager-chain **unit** owner; a manager-chain **region** leader; a
directory-attribute **region rule**. The chain is walked up to 12 managers. The
attribute-rule step lets each tenant map a
region-correlated directory field (company name, country, office location,
state, or department) to a region, curated in the admin **Region rules**
surface — so directories where region tracks an attribute rather than the
manager chain still place correctly.

**Placement check** (Admins only) compares every teammate's
current region and Business Unit with what the directory derives now. "Start
check" begins a new read of everyone's directory record and manager chain;
each "Run another pass" reads the next batch while some remain, and "Retry failed"
re-reads the people whose lookup failed in this check. Verdicts are worked out on each page load
against the current rules, owners and Region leaders, so a new rule or owner
shows without another check. Select rows and Apply to move them: a region move
signs the person out of the web app, usage already recorded stays where it is,
and people an admin placed by hand need a second confirmation. The Region rules
page has a Preview that lists who a draft rule would move, based on the last
check.

## Providers

| Variable                                                     | Purpose                                                                                                                                 |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `NUXT_ANTHROPIC_API_ENDPOINT`                                | `https://api.anthropic.com` on reconciled envs; empty = poller no-op.                                                                   |
| `NUXT_ANTHROPIC_KEY_<SUFFIX>`                                | Admin API key for the Anthropic analytics poller (per-org).                                                                             |
| `NUXT_OPENAI_ADMIN_KEY_<SUFFIX>`                             | OpenAI workspace Admin key with Daily Usage and workspace user read access. The credential name `openai-1` maps to `NUXT_OPENAI_ADMIN_KEY_OPENAI_1`. See [Codex provider setup](wiki/Codex-Client.md#connect-an-enterprise-workspace). |
| `NUXT_GITHUB_PAT_<SUFFIX>`                                   | Classic GitHub PAT for Copilot reconciliation: `manage_billing:enterprise`, plus `read:org` (and SSO-authorised for each SAML org) so GitHub logins can be joined to directory emails. Name derived from the provider's `credential_secret_name`. |
| `NUXT_GITHUB_APP_KEY_<SUFFIX>`                               | GitHub App private key (base64 PEM) for App-mode reconciliation.                                                                        |
| `NUXT_GITHUB_CHARGEBACK_EXEMPT_ENTERPRISES` / `_EXEMPT_ORGS` | Pooled-chargeback exemptions.                                                                                                           |
| `NUXT_COPILOT_CHARGEBACK_ENABLED`                            | Gate Copilot §B chargeback (default off → usage-vs-pool showback).                                                                      |

## Alert email (optional, off by default)

Alerts are counts on the pages where the work is done, and an inbox of items about the person;
email is an extra a person opts into (a summary, or "at once" for a few kinds). With no route
set, no email setting is shown and nothing is sent. Setup:
[DEPLOY-AZURE.md, Alert email](DEPLOY-AZURE.md#optional-alert-email).

**Admin, System is where it is set.** An Admin saves the route, relay host, port
(587 STARTTLS or 465 TLS), user name, sender address and name, the most emails a day, and the
summary hour and weekday on the Email card; they are stored in the database and used by the
next email, with no restart. "Send a test email to me" sends only to the signed-in admin.
The relay password and the stop-link key are set on the Secrets card: write-only (a value is
never shown or logged), written straight to Key Vault as a new version. Admin, Diagnostics
names anything missing (never its value).

**The variables below are the deployment seed** for those settings (Bicep parameters
`mailRoute` and the like set them on Azure). They apply until an admin saves the Email card;
after that the saved settings win.

| Variable                     | Purpose                                                                                                         |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `NUXT_MAIL_ROUTE`            | `acs` (Azure Communication Services Email), `smtp` (a mail relay over authenticated SMTP), or unset (no email). |
| `NUXT_MAIL_FROM_ADDRESS`     | The sender address. ACS: the connected domain's "MailFrom" address. SMTP: an address your relay permits.       |
| `NUXT_MAIL_ACS_ENDPOINT`     | `acs`: the Communication Services endpoint (the resource's Keys page, "Endpoint").                             |
| `NUXT_MAIL_SMTP_HOST`        | `smtp`: the relay's host name.                                                                                  |
| `NUXT_MAIL_SMTP_PORT`        | `smtp`: `587` (STARTTLS, the default) or `465` (implicit TLS). Mail is never sent without TLS.                 |
| `NUXT_MAIL_SMTP_USERNAME`    | `smtp`: the relay account.                                                                                      |
| `NUXT_MAIL_FROM_NAME`        | `smtp`: the sender's display name; default `TokenScope`.                                                        |
| `NUXT_MAIL_SUMMARY_HOUR_UTC` | The UTC hour (0-23) summaries go out at; default 21 (07:00 Brisbane). Set it to your people's morning.         |
| `NUXT_MAIL_WEEKLY_DAY`       | The weekly summary's day, `sunday` to `saturday`; default `sunday`.                                           |
| `APP_PUBLIC_ORIGIN`          | Also needed for mail: the address the links in an email open.                                                 |

**Two secrets, kept in Key Vault** (not environment variables on Azure): `mail-smtp-password`
(the relay account's password) and `mail-stop-link-secret` (signs the "stop these emails" links,
at least 32 characters). The app reads them from the vault fresh, with its own identity
(`AZURE_CLIENT_ID`, vault `AZURE_KEYVAULT_URL`, both set by the template), and writes a new
version with a second identity used only for that (`NUXT_SECRET_WRITER_CLIENT_ID`), whose custom
role can only set those two secrets and read nothing. A deploy creates each secret **only if it
does not exist** and never writes it again: seed them with `MAIL_SMTP_PASSWORD` and
`MAIL_STOP_LINK_SECRET` (secrets file or GitHub secrets, the user name as `MAIL_SMTP_USERNAME`),
or set them in Admin, and rotate them only in Admin. An empty stop-link seed is replaced by a
generated key on the first deploy; an empty password leaves a placeholder the app reports as not
set. Rotating the stop-link key breaks only links in mail already delivered. Without Key Vault
(local development) the settings still work, the two secrets come from the environment
(`NUXT_MAIL_SMTP_PASSWORD`, `NUXT_MAIL_STOP_LINK_SECRET`), and the Secrets card says they are set
by the deployment and cannot be changed there. The Azure role setup, and the manual steps when
the template is applied with `deployRbac = false`, are in
[DEPLOY-AZURE.md](DEPLOY-AZURE.md#optional-alert-email).

With `acs` the app's managed identity sends (no password). With `smtp` TokenScope signs in to
the relay with the account above, over TLS only: a relay that does not offer STARTTLS on 587 is
refused, not spoken to in plain text. The `alert-mail` worker runs every 15 minutes.

When the route answers "not now" (SMTP 421 or 452, ACS 429 or 503) the mail waits for the next
run and uses up none of its three tries. When it says so about one address only, that mail waits an
hour and the others go out; five such answers in a row stop the run's sending. A refused login, a refused sender or a relay TokenScope
cannot reach stops the run's sending at once, and Admin, Diagnostics names which. Mail still
unsent two days after it was queued is dropped rather than sent late.

## Optional: agent run cost (Foundry)

Shows what the AI agents of a project cost to run, beside what the people on it cost, and lets an
admin attach each agent to a project. **Off unless `NUXT_AGENT_COST_EXPORT_CONTAINER_URL` is set.**
Off means: the worker makes no network call, every agent route answers 404, nothing about agents
appears in the app, and every project figure is exactly what it was without the feature.

The route is a **daily Azure Cost Management export** of actual cost to a blob container you
own. TokenScope reads the files under its own Azure identity (the managed identity on the Azure
install paths, a service principal elsewhere), never a person's sign-in. The Cost Management
Query API is not used. You create the export in Azure: the steps and the role to grant are in
[DEPLOY-AZURE.md, Agent run cost](DEPLOY-AZURE.md#optional-agent-run-cost); what it shows and
cannot show is in [Agent Run Cost](wiki/Agent-Run-Cost.md), and the admin side is in
[Agent Run Cost, admin](wiki/Agent-Run-Cost-Admin.md).

| Variable                                                    | Purpose                                                                                                                                                                                                    |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NUXT_AGENT_COST_EXPORT_CONTAINER_URL`                      | The container the export writes to: `https://<account>.blob.core.windows.net/<container>`. No credentials, query or fragment. Unset = the feature is off. Bicep parameter `agentCostExportContainerUrl`.   |
| `NUXT_AGENT_COST_EXPORT_PATH`                               | The folder inside the container that holds the export or exports, for example `foundry`. Each export writes `<export name>/<month folder>/...` below it; TokenScope reads every export it finds there, counts a charge two overlapping exports both carry once (taking the figure from the export that ran last), and uses an export's newest run only when every file its manifest lists is there. An export that has not run for over 3 days stops counting toward delivery. Bicep parameter `agentCostExportPath`. |
| `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_CLIENT_SECRET` | Outside Azure only: a service principal that has Storage Blob Data Reader on the export container. On Azure the app's managed identity is used and you do not set these.                                  |

Bicep also takes `agentCostExportContainerId`, the full resource id of the export container
(`/subscriptions/<id>/resourceGroups/<rg>/providers/Microsoft.Storage/storageAccounts/<account>/blobServices/default/containers/<container>`;
it may be in another resource group or subscription, and the container must exist). With
`deployRbac = true` the template grants the app identity Storage Blob Data Reader on that
container; left empty, you grant the role yourself.

## Tuning (all optional, sensible defaults)

`NUXT_RECONCILIATION_GAP_PCT` / `_GAP_USD`, `NUXT_HEARTBEAT_GRACE_MINUTES` /
`_LOOKBACK_DAYS`, `NUXT_BASE_ALLOWANCE_USD`, `LEDGER_ROLLUP_FREEZE_FLOOR_DAYS`,
`MAX_PROVISIONAL_INSTANCES` / `_PER_EMAIL`, `MAX_LIVE_EMIT_INSTANCES` /
`_PER_TEAMMATE`, `NUXT_TOPUP_WARN_USD`, `NUXT_FY_START_MONTH`,
`NUXT_RATE_REFRESH_ENABLED`, `NUXT_RATE_REFRESH_URL`.

`NUXT_BASE_ALLOWANCE_USD` is the default base allowance (US dollars per person per
month of usage on no project; default `100`). An Admin can set another figure on
Admin, Detection thresholds; the saved figure applies straight away and replaces this
default until they choose "Back to the default".

`NUXT_TOPUP_WARN_USD` is the install default for "Warn when a top-up is more than"
(whole US dollars, 1 to 1,000,000; default `50000`; Bicep parameter
`topupWarnUsd`). A top-up above it is still allowed: the person sees a red warning
first and the choice is written to the audit log. An Admin can change the
amount in Admin, Settings, Thresholds & lifecycle (the project lifecycle page); that saved value wins over the
install default. The 1,000,000 maximum for one top-up is not configurable.

**Feedback** needs no environment variable. An Admin sets it in Admin, Settings, Feedback
settings: whether people can send feedback (on by default), whether they can add a picture
(off by default; tell your privacy team before you turn it on), and the GitHub repository an
Admin can open an issue in (none by default, and the button needs one). TokenScope can also make
an issue for every piece of feedback by itself (off by default). That needs a GitHub App, and its
private key in `NUXT_GITHUB_APP_KEY_FEEDBACK` (base64 PEM; Bicep parameter
`githubAppKeyFeedback`): see [Send feedback to GitHub as issues](FEEDBACK-GITHUB.md).

`NUXT_FY_START_MONTH` is the install default for the month the financial year starts in
(a number from 1 to 12; default `1`, January; Bicep parameter `fyStartMonth`). "This quarter"
and "Year to date" on every screen follow it, and the quarters are counted from it: a July start
makes October to December "Q2 FY27". Days stay UTC. An Admin can change the month in
Admin, Settings, Thresholds & lifecycle; that saved value wins over the install default. A value
outside 1 to 12 is logged once and January is used.

`NUXT_RATE_REFRESH_ENABLED` and `NUXT_RATE_REFRESH_URL` control the daily `rate-refresh` worker,
which keeps the organisation rate cards for Claude Code, Codex and Copilot at list price from a
public price file. It is **on** by default; any value other than `true` turns it off (Bicep
parameter `rateRefreshEnabled`), and then the worker makes no network call. **An install with no
internet access must turn it off**, or the worker fails every day. The address is the public
LiteLLM price file
(`https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json`)
unless you set your own (Bicep parameter `rateRefreshUrl`): an https address of a file in the same
format, with no credentials, query or fragment. A redirect is not followed. The request carries
nothing about your install.

The file is read as data and checked before use. The worker never changes a price a person set, and
never writes a region or Business Unit card, or an organisation card whose price type is negotiated
or from invoices. A price of zero or less, or one that more than doubled or halved, waits for an
Admin on Admin, Rate cards, where the card's row says "1 price needs a look" (not on the Copilot
card, whose prices are for reference). A failed read changes nothing: the prices already on the
cards stay, and the page, Admin, Workers and Admin, Health say so.

`PERSONAL_FIELD_REMOVAL_ENABLED` switches on the second step of the daily
`soft-purge` worker. It is **off** unless it is `true`. Off, each run only
counts the people the next run would affect, and the admin Workers page shows
the count and why everyone else is kept. On, a person who never signed in, has
no confirmed device, holds no seat, role or grant, is not in the directory at its
last read and has had no use for `PROVIDER_LANE_RETENTION_MONTHS` months (13 by
default, never less than 12) loses their name, email and directory details,
up to 500 people a run. Each person is re-checked under a lock just before the
change, and anyone whose unconfirmed install shares their email is kept (the
usage views hide that install by matching the email). Their record keeps its id and directory object id, so no total, bill or
Business Unit figure moves. A pseudonymous key is kept so a returning person is
matched to their row: a keyed hash of their email, using a key derived from
`NUXT_HMAC_SESSION_KEY`. A changed email, or a rotated or lost
`NUXT_HMAC_SESSION_KEY`, means a returning person is not matched and gets a new
row; nothing is lost or merged. A person known only by a GitHub login is not
matched either, because their login mappings are deleted. A returning person
is refilled when they sign in, when the directory read lists their directory id
again, or when a bill or Microsoft 365 usage arrives for their email; a key
match never lands on a row that holds a different directory id. Removal does
not edit stored records, so these still carry an email: audit event payloads,
`actual_spend.raw_payload`, `provider_usage_fact.actor_ref`,
`attribution_record.emitting_email`, resolved inbox items, alert condition and
notice facts, `m365_seat_activity.upn`, bills older than the retention window
in `pending_placement`, and other people's `manager_email` in the directory
roster.

`PROVIDER_LANE_ARCHIVE_ENABLED` / `PROVIDER_LANE_RETENTION_MONTHS` set the
provider-data retention of the `archive-provider-lane` worker (monthly). It is
**off** unless `PROVIDER_LANE_ARCHIVE_ENABLED=true`. Off, each run still checks
months older than the window and the admin Workers page shows, per month, either
"Ready" or the reason it is not (which report, which Business Unit, which day,
how much). On, it removes person-level provider rows older than
`PROVIDER_LANE_RETENTION_MONTHS` (13 by default, never less than 12), one month
at a time and only a ready month: one where every report that reads the provider
data returns the same figures without it, to the cent. The check is repeated
under a lock just before the rows go. Totals by Business Unit, region and
provider are not affected. Only the provider rows are removed: the rollup,
per-unit tables, bill rows, `actual_spend.raw_payload`, audit records and seat
rosters stay, and no person's name or email is touched. Provider data that
arrives later for a retired day is logged and shown to admins as "arrived after
archive", never applied. Schedule the worker like the others (the Azure template
does); set the variable on the web app, not on the job.

The four `MAX_*_INSTANCES*` caps come in pairs, one pair per provisioning door:
`MAX_PROVISIONAL_*` bounds the unauthenticated enrol path
(`server/auth/enroll-provision.ts`), `MAX_LIVE_EMIT_*` bounds the authenticated
one (`server/auth/emit-provision.ts`). Each pair is a per-identity bound plus a
global DoS backstop. Note that one human who uses BOTH Claude Code and Copilot
CLI on one host consumes TWO instances, since an instance is bound to a single
emit tool, so size the per-identity caps for tools-per-person, not people.

## Request rate limit and client address

TokenScope limits how fast one caller can send requests. A caller that presents
a sign-in (the `nuxt-oidc-auth` session cookie, or its configured name, or an `Authorization` header such as an app or
device token) is counted on that sign-in, so people who share an office address
do not share one allowance. A caller with no sign-in (the login page, the OAuth
endpoints, dynamic client registration) is counted on its address. The health
check and the hashed `/_nuxt/` assets are not counted. Counts are kept in memory
by each app replica, so a limit applies per replica.

| Variable                           | Default | Purpose                                                                                                                                |
| ---------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `RATE_LIMIT_WINDOW_SECONDS`        | `300`   | Length of the counting window.                                                                                                         |
| `RATE_LIMIT_ANONYMOUS`             | `150`   | Requests per window from one address with no sign-in.                                                                                  |
| `RATE_LIMIT_SIGNED_IN`             | `1200`  | Requests per window for one sign-in (one session or one token). One page view makes about 20 requests, so this allows about 60 page views in the window. |
| `RATE_LIMIT_SIGNED_IN_PER_ADDRESS` | `3000`  | Ceiling on all signed-in requests from one address. It stops a caller who invents sign-ins; raise it for a very large shared office. |

Registering an OAuth client is also limited to 20 per address per hour (counted per replica), and an
anonymous registration writes no audit row (the client's own row records it, and
the server log carries a running count).

**Which address is trusted.** One helper (`server/utils/client-address.ts`) gives
the caller's address to the limiter and to the audit rows that record an address. With Front Door
enforced (`AZURE_FRONT_DOOR_ID` set), it is the `X-Azure-SocketIP` header, which
Front Door overwrites on every request. Otherwise it uses `TRUSTED_PROXY_HOPS`
(integer 0 to 5, default `1`): the `X-Forwarded-For` entry that many places from
the right, since each proxy you trust appends the address it saw and anything to
the left of those entries is supplied by the caller and never used. If the
header has fewer entries than that, or the setting is `0`, the socket peer is
used. An invalid value falls back to `1` and logs a warning at startup. The Azure
templates set it from the Bicep param `trustedProxyHops` (default `1`).

| Setup                                                                            | `TRUSTED_PROXY_HOPS` |
| -------------------------------------------------------------------------------- | -------------------- |
| The shipped Azure templates without Front Door (Container Apps ingress in front) | `1` (default)        |
| Another proxy or WAF that sets `X-Forwarded-For` sits in front of the ingress    | `2`                  |
| Nothing in front of the app (for example local compose)                          | `0`                  |

With the default `1` and nothing in front of the app (it is reachable directly),
a caller can send their own `X-Forwarded-For` and so choose their address: set
`0` there. Set too high, callers can likewise choose their own address, which
defeats the per-address limit and falsifies the address on audit rows that record one. Set too low, everyone
shares the proxy's address and so one anonymous bucket. Sign-ins are keyed on the session either way.

The settings are read once at startup, and the counts are kept in each replica's
memory, so every limit applies per replica.

`NUXT_SECURITY_RATE_LIMITER_IP_HEADER` is no longer read; the Azure template still
sets it harmlessly. In dev mode (`NUXT_OIDC_AUTH_DEV_MODE=true`) all limits are
5000 per second.

## Azure-injected (set by the deploy, not by you)

`APP_PUBLIC_ORIGIN`, `AZURE_FRONT_DOOR_ID`, `AZURE_CLIENT_ID`,
`AZURE_KEYVAULT_URL`, `APPLICATIONINSIGHTS_CONNECTION_STRING`, `GIT_COMMIT_SHA`,
`NITRO_PORT`, `NODE_ENV`, `NUXT_SECURITY_RATE_LIMITER_IP_HEADER`
(`x-azure-socketip` only when Front Door is enforced).

`CONTAINER_APP_NAME`, `CONTAINER_APP_ENV_DNS_SUFFIX` and
`CONTAINER_APP_HOSTNAME` are injected by the Container Apps platform itself (no
Bicep entry). The MCP transport answers to the app's own Container Apps FQDNs
(derived from them) plus its public host (`APP_PUBLIC_ORIGIN` when set); any other
`Host` gets `Invalid Host header`.

`MCP_ALLOWED_HOSTS` (Bicep param `mcpAllowedHosts`, empty by default) is a
**break-glass** comma-separated list of EXTRA hostnames the MCP transport should
answer to, for a fronting topology the derivation above does not model (custom
backend domain, private DNS alias, traffic-label FQDN). Reach for it when MCP
returns `Invalid Host header` on a deployment you cannot immediately re-derive;
prefer fixing the derivation afterwards.

## Workers / scheduler

Workers are triggered by an **external scheduler** POSTing to an HMAC-signed
endpoint — there is no in-app cron:

```
POST /api/v1/internal/run-worker/{name}
X-Internal-Timestamp: <unix seconds>
X-Internal-Signature: hex(HMAC-SHA256(key, `${ts}\n${method}\n${path}\n${sha256(body)}`))
```

Key = `NUXT_INTERNAL_WORKER_HMAC_KEY`; replay window ±300 s. The **source of
truth for worker names and cadences is `server/workers/registry.ts`** (each entry
carries a `recommendedCron`). The Azure deploy ships Container Apps Jobs
(`scripts/cron-trigger.mjs`) to drive them; locally, run one directly with
`npm run worker -- <name>` (or `--list`).
