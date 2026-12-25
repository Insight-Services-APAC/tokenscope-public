// ── TokenScope — Sandbox example parameters ──────────────────────────────
//
// Public endpoints, no VNet, no private endpoints; Front Door optional. Fast to
// stand up for a pilot. Walkthrough: docs/DEPLOY-AZURE.md §Sandbox.
//
// Secrets are read from environment variables at apply time (below).

using '../main.bicep'

param env = 'sandbox'
param location = 'australiaeast'   // your Azure region; delete this line to use your resource group's
// CHANGE THIS. Key Vault, ACR, Postgres and Redis names derive from
// projectName-env-region and must be globally unique; the default is taken.
param projectName = 'tokenscope'
param imageTag = 'latest'

// Grants the app's managed identity AcrPull, Key Vault Secrets User and the
// monitoring roles. Needs Owner (or User Access Administrator) on the resource
// group. Without it the app cannot pull its image or read its secrets.
param deployRbac = true

// Optional: the amount above which a top-up shows a red warning (USD). The top-up is still
// allowed. This is the install default; a platform admin can change it in Admin, Settings,
// Thresholds & lifecycle (the project lifecycle page).
param topupWarnUsd = 50000

// Optional: the month the financial year starts in (1 to 12; default 1 = January). "This quarter" and
// "Year to date" follow it. This is the install default; a platform admin can change it in Admin, Settings.
// param fyStartMonth = 7

// Optional: once a day the app reads list prices from a public price file on the internet and keeps the
// organisation rate cards up to date. Turn it off, or point it at your own copy of the file.
// param rateRefreshEnabled = false
// param rateRefreshUrl = 'https://<host>/<path>/model_prices_and_context_window.json'

// ── Secrets: read from the environment, never written here ───────────────
// Source your secrets file first (docs/DEPLOY-AZURE.md §Secrets). A missing
// required variable stops the apply with an error naming it.
param pgAdminLogin = readEnvironmentVariable('PG_ADMIN_LOGIN')
param pgAdminPassword = readEnvironmentVariable('PG_ADMIN_PASSWORD')
param sessionSecret = readEnvironmentVariable('SESSION_SECRET')
param hmacSessionKey = readEnvironmentVariable('HMAC_SESSION_KEY')
param internalWorkerHmacKey = readEnvironmentVariable('INTERNAL_WORKER_HMAC_KEY')
param oidcSessionSecret = readEnvironmentVariable('OIDC_SESSION_SECRET')
param oidcAuthSessionSecret = readEnvironmentVariable('OIDC_AUTH_SESSION_SECRET')
param oidcTokenKey = readEnvironmentVariable('OIDC_TOKEN_KEY')
param entraIdClientSecret = readEnvironmentVariable('ENTRA_CLIENT_SECRET')
// Optional provider credentials: empty = not configured.
param anthropicApiKey = readEnvironmentVariable('ANTHROPIC_API_KEY', '')
// GitHub: up to three PATs and one GitHub App key. Register each GitHub
// enterprise in Admin, Reconciliation under its slot's credential name:
// GH_PAT_1 and GH_APP_KEY_1 -> github-1, GH_PAT_2 -> github-2, GH_PAT_3 -> github-3.
param githubPat1 = readEnvironmentVariable('GH_PAT_1', '')
param githubPat2 = readEnvironmentVariable('GH_PAT_2', '')
param githubPat3 = readEnvironmentVariable('GH_PAT_3', '')
param githubAppKey1 = readEnvironmentVariable('GH_APP_KEY_1', '')
// The key of the App that sends in-app feedback to GitHub as issues: docs/FEEDBACK-GITHUB.md.
// Set GH_APP_KEY_FEEDBACK on every apply: one without it takes the key away from the app.
param githubAppKeyFeedback = readEnvironmentVariable('GH_APP_KEY_FEEDBACK', '')
// DEPRECATED: the earlier, named GitHub secrets (and their GITHUB_* spelling).
// Still read for now so a deployment that set them keeps reconciling under its
// old credential names; CHANGELOG.md says how to move to the slots above and
// when these stop being read.
param githubPatPartnerDemo = readEnvironmentVariable('GH_PAT_PARTNER_DEMO', readEnvironmentVariable('GITHUB_PAT_PARTNER_DEMO', ''))
param githubPatProduction = readEnvironmentVariable('GH_PAT_PRODUCTION', readEnvironmentVariable('GITHUB_PAT_PRODUCTION', ''))
param githubPatApacNfr = readEnvironmentVariable('GH_PAT_ENTERPRISE_NFR', readEnvironmentVariable('GITHUB_PAT_APAC_NFR', ''))
param githubAppKeyPartnerDemo = readEnvironmentVariable('GH_APP_KEY_PARTNER_DEMO', readEnvironmentVariable('GITHUB_APP_KEY_PARTNER_DEMO', ''))

// ── Auth (Entra ID OIDC) ─────────────────────────────────────────────────
// Deployed images have no dev-mode sign-in: until these are set, nobody can
// sign in. The redirect URI is known only after the first apply (step 5 of
// the walkthrough): https://<public-host>/auth/entra/callback.
param entraIdTenantId = ''
param entraIdClientId = ''
param entraIdRedirectUri = ''

// The app's public origin. Without Front Door it must be pinned, or the app
// refuses to hand developer devices an enrolment (it will not vouch for a Host
// header it cannot verify). Set after the first apply: https://<containerAppUrl>.
param appPublicOrigin = ''

// First Entra sign-in with this email is created as platform-admin.
param bootstrapAdminEmail = ''

// Demo-persona impersonation for admins. Needs the demo personas, which only
// the local seed (npm run db:seed) creates; a deployed sandbox has none.
param allowPersonaOverride = false

// ── Scheduled workers ────────────────────────────────────────────────────
// Empty = no worker jobs, so telemetry is never joined and dashboards stay at
// $0. Set after the first apply:
//   no Front Door:     https://<containerAppUrl output>
//   Front Door (ph.3): https://<frontDoorEndpointFqdn output>
param workerBaseUrl = ''

// ── Networking / Front Door ──────────────────────────────────────────────
param enablePrivateNetworking = false   // public endpoints, RBAC + firewall
param enableFrontDoor = false           // three-phase apply, docs/DEPLOY-AZURE.md
// param frontDoorSku = 'Standard'      // 'Premium' adds the managed WAF rule sets
// param frontDoorId = ''               // phase 3: the frontDoorInstanceId output

// ── Alert email (optional; docs/DEPLOY-AZURE.md, Alert email) ────────────
// Off unless mailRoute is set: no email setting is shown and nothing is sent.
// Two routes: Azure Communication Services Email ('acs') or a mail relay over
// authenticated SMTP with TLS ('smtp'). These values are only the FIRST value
// of the settings: an admin can change all of them in Admin, System after the
// deploy, and a redeploy never overwrites a secret that exists already. The
// password and the stop-link key are optional seeds read from your secrets file
// (an unset variable is fine: the secret is then created empty/generated and set
// in Admin instead).
// param mailRoute = 'acs'
// param mailAcsEndpoint = '<the resource Keys page, Endpoint>'
// param mailFromAddress = '<the domain MailFrom address, e.g. DoNotReply@...>'
// param mailSummaryHourUtc = '21'      // when summaries go out (UTC)
// param mailWeeklyDay = 'sunday'       // the weekly summary's day
// Or, for a mail relay ('smtp' instead of the ACS endpoint above):
// param mailRoute = 'smtp'
// param mailSmtpHost = '<your relay host, e.g. smtp.example.com>'
// param mailSmtpPort = '587'            // 587 STARTTLS, or 465 implicit TLS
// param mailSmtpUsername = readEnvironmentVariable('MAIL_SMTP_USERNAME', '')
// param mailFromAddress = '<a sender the relay permits, e.g. noreply@example.com>'
// param mailFromName = 'TokenScope'
// Seeds for the two Key Vault secrets (first creation only; later values are ignored):
// param mailSmtpPassword = readEnvironmentVariable('MAIL_SMTP_PASSWORD', '')
// param mailStopLinkSecret = readEnvironmentVariable('MAIL_STOP_LINK_SECRET', '')  // 32+ chars; empty = generated

// ── Agent run cost (optional; docs/DEPLOY-AZURE.md, Agent run cost) ─────
// Off unless the container URL is set. Reads a daily Cost Management export
// (actual cost, CSV) that you create in Azure; with deployRbac the app identity
// is granted Storage Blob Data Reader on the export's container.
// param agentCostExportContainerUrl = 'https://<account>.blob.core.windows.net/<container>'
// param agentCostExportPath = '<directory>'
// param agentCostExportContainerId = '/subscriptions/<id>/resourceGroups/<rg>/providers/Microsoft.Storage/storageAccounts/<account>/blobServices/default/containers/<container>'

// ── Optional ─────────────────────────────────────────────────────────────
// Azure Monitor Workspace needs the Microsoft.Monitor resource provider;
// set false if your subscription cannot register it.
// param deployAzureMonitorWorkspace = false
// param alertNotificationEmail = 'ops@example.com'
// Two named owners, written as the resource group's owner and owner-secondary tags:
// param resourceGroupOwner = 'first.owner@example.com'
// param resourceGroupOwnerSecondary = 'second.owner@example.com'
// param anthropicApiEndpoint = 'https://api.anthropic.com'   // with ANTHROPIC_API_KEY set

param keyVaultCreateMode = 'default'    // 'recover' to redeploy within KV soft-delete
