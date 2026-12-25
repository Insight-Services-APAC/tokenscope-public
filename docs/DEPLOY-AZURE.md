# Deploy to Azure

TokenScope runs as one container on **Azure Container Apps**. Bicep in `infra/`
provisions everything around it: PostgreSQL, Redis, Key Vault, Container
Registry, Log Analytics with the OTLP ingest endpoint, a user-assigned managed
identity, scheduled worker jobs, and optionally a VNet with private endpoints
and Front Door.

Pick a posture. Each has an example parameter file:

| | **Sandbox** | **Staging / production** (VNet-integrated) |
|---|---|---|
| Use it for | Trying TokenScope on Azure: a developer or pilot environment | Anything people rely on |
| Parameters | `infra/parameters/example-sandbox.bicepparam` | `infra/parameters/example-vnetted.bicepparam` |
| Data plane | Public endpoints. Postgres admits any Azure-hosted client (the "Allow Azure services" rule) plus its password; Redis is public with its access key | Private endpoints on Key Vault, Postgres, Redis and the registry; nothing public |
| App ingress | Public (optionally behind Front Door Standard) | Internal only. **Recommended:** Azure Front Door Premium over Private Link, so the only public surface is Front Door's WAF. Alternative: your own WAF / application gateway |
| Deploy with | This guide by hand, or the example workflows | The example GitHub Actions workflows ([examples/github-actions/](../examples/github-actions/README.md)) |
| You provide | An Azure subscription and an Entra app registration | That, plus address space and a way to build images inside the network |
| Time to first sign-in | About an hour | Half a day, most of it waiting on Azure |

Every apply below uses the same command; the staging / production section only
adds steps.

## 1. Prerequisites

### Tools

- A checkout of the latest [release](https://github.com/Insight-Services-APAC/tokenscope-public/releases)
  (`git checkout v<version>`), not `main`: its notes say which of these
  postures it passed on Azure before it was tagged, and anything to do before
  upgrading
- Azure CLI 2.60+ with a current Bicep (`az bicep install` or `az bicep upgrade`), signed in with `az login`
- `openssl` (to generate secrets)
- VNet posture only: Docker, on a machine that can reach the private registry

### Azure

- A subscription and an empty resource group in the target region.
- **Owner** (or Contributor + User Access Administrator) on that resource group.
  The template assigns the app's managed identity its roles, which needs
  permission to create role assignments, and creates one custom role (the
  secret writer, see Alert email), which needs
  `Microsoft.Authorization/roleDefinitions/write`. "Role Based Access Control
  Administrator" alone is not enough.
- These resource providers registered on the subscription:

  ```bash
  for ns in Microsoft.App Microsoft.OperationalInsights Microsoft.Insights \
            Microsoft.Monitor Microsoft.KeyVault Microsoft.ContainerRegistry \
            Microsoft.DBforPostgreSQL Microsoft.Cache Microsoft.ManagedIdentity \
            Microsoft.Network Microsoft.Cdn; do
    az provider register --namespace "$ns"
  done
  ```

  If your organisation will not register `Microsoft.Monitor`, set
  `deployAzureMonitorWorkspace = false` (nothing reads that workspace today).
  `Microsoft.Cdn` is only needed for Front Door.
- **Unique names.** Key Vault, Container Registry, Postgres and Redis names are
  derived from `projectName-env-region` and must be globally unique. Change
  `projectName` if the default is taken. Short region codes exist only for
  `australiaeast` and `westus3`; other regions use the full name, and the Key
  Vault name is truncated to 24 characters.

### Entra ID app registration

One app registration serves both sign-in and the directory lookups (people
picker, manager chain). Create it in **Entra ID → App registrations → New
registration**:

1. **Supported account types:** single tenant.
2. **Redirect URI:** leave empty for now. You add it once you know the app's
   public host (sandbox step 5, VNet step 7).
3. **Certificates & secrets:** create a client secret. Note its value; you
   pass it as `entraIdClientSecret`.
4. **API permissions** (Microsoft Graph):
   - Delegated: `openid`, `profile`, `email`, `offline_access`. `User.Read` is
     added by default; keep it.
   - Application: `User.Read.All`. The server calls Graph app-only with this
     registration's credentials to search users and read managers. Deployed
     environments always use real Graph, so this is not optional.
   - **Grant admin consent** for the tenant. `User.Read.All` requires it, and
     tenants that restrict user consent need it for the delegated scopes too.
     Without consent the deployment still works; what fails is visible:
     sign-in stops at Entra's "Approval required" (or "Need admin approval")
     page when users may not consent themselves, and without `User.Read.All`
     the people picker and manager lookups return errors. Developer enrolment, telemetry and
     reporting do not depend on it.
5. **Token configuration:** add the optional claim `email` to the ID token.
   Sign-in needs an email, and the bootstrap admin is matched on it.
6. Note the **Directory (tenant) ID** and **Application (client) ID**.

If "Assignment required" is on for the enterprise application, assign the
users or groups who should sign in. Conditional Access policies apply as for
any other web app. TokenScope has no Entra app roles: roles live in its own
database, and the first admin is bootstrapped by email (below).

Nothing needs registering for the developer plugins. The MCP and device OAuth
clients are created by the server itself.

### Secrets

Generate these once per environment, keep them in a gitignored file (the
repo ignores `*secrets.env`), and load the same file for every apply. Changing
them later signs everyone out or, for the Postgres password, rotates the
database login.

```bash
SECRETS=.azure-sandbox-secrets.env      # one file per environment
cat > "$SECRETS" <<EOF
PG_ADMIN_LOGIN='tsadmin'
PG_ADMIN_PASSWORD='$(openssl rand -base64 24)Aa1!'
SESSION_SECRET='$(openssl rand -base64 48)'
HMAC_SESSION_KEY='$(openssl rand -base64 48)'
INTERNAL_WORKER_HMAC_KEY='$(openssl rand -base64 48)'
OIDC_SESSION_SECRET='$(openssl rand -base64 36)'
OIDC_AUTH_SESSION_SECRET='$(openssl rand -base64 36)'
OIDC_TOKEN_KEY='$(openssl rand -base64 32)'
EOF
chmod 600 "$SECRETS"
```

Then add the client secret from the app registration to the file,
single-quoted: `ENTRA_CLIENT_SECRET='<value>'`.

The example parameter files read every secret from these environment
variables (`readEnvironmentVariable`), so secrets never appear on a command
line, and an apply without the file loaded stops with an error naming the
missing variable. Keep the file out of anything you share: `.gitignore` and
`.dockerignore` both exclude `*secrets.env`.

The session and HMAC keys must be at least 32 high-entropy characters; weaker
values make the app reject sign-ins and worker calls. The three `OIDC_*` values keep sign-in sessions valid
across restarts and replicas: without them every roll signs users out and
sign-in can loop.

### Optional provider credentials

Each is a variable in the same secrets file, read by the parameter file;
remove it from the file and the next apply unhooks it from the app.

- **Anthropic** (Claude spend reconciliation): an Admin API key or an
  Enterprise Analytics key. Add `ANTHROPIC_API_KEY='<key>'` to the secrets file
  and uncomment `anthropicApiEndpoint` in the parameter file. The app reads it
  under the credential name `main`; use that name when you register the
  organisation under **Admin → Reconciliation**.
- **OpenAI** (managed Codex usage): create a workspace Admin key with the
  `enterprise.analytics.usage.read` and `chatgpt.enterprise.user.read` scopes.
  Use credential slot `openai-1` or `openai-2`. If IT already maintains
  `openai-admin-key-1` or `openai-admin-key-2` in Key Vault, enable the matching
  `hasOpenAiAdminKey1` or `hasOpenAiAdminKey2` infrastructure parameter.
  The infrastructure deployment also accepts the key as a secure parameter
  `openAiAdminKey1` or `openAiAdminKey2`. Verify and diagnose the connection
  in the [TokenScope Admin app](wiki/Codex-Client.md#connect-an-enterprise-workspace).
- **GitHub** (Copilot usage and billing): a classic PAT with
  `manage_billing:enterprise` and `read:org`, or a GitHub App private key
  (for pooled Copilot billing, and for each person's Copilot money split by
  surface, the App also needs the enterprise permission
  **Enterprise billing: read**, accepted on its enterprise installation)
  (base64-encoded PEM). The template has three PAT slots and one App key
  slot, each tied to the credential name you then use when registering the
  enterprise:

  | Secrets-file variable | Credential name |
  |---|---|
  | `GH_PAT_1` | `github-1` |
  | `GH_PAT_2` | `github-2` |
  | `GH_PAT_3` | `github-3` |
  | `GH_APP_KEY_1` (App key) | `github-1` |

  An App key and a PAT can share a credential name: the enterprise's GitHub
  App id decides which one it uses. Any other credential name needs a template
  change (`infra/modules/container-app.bicep`). Upgrading from a release that
  used the earlier named GitHub secrets: see the upgrade note in
  [CHANGELOG.md](../CHANGELOG.md). See [PROVIDERS.md](PROVIDERS.md).

Both can be added later: add the value and apply again.

One more optional key, `GH_APP_KEY_FEEDBACK`, sends in-app feedback to GitHub as issues:
[Send feedback to GitHub as issues](FEEDBACK-GITHUB.md).

## 2. The apply command

Every step that says "apply" runs this (swap in your parameter and secrets
files for each environment):

```bash
RG=<your-resource-group>
PARAMS=infra/parameters/my.bicepparam
SECRETS=./.azure-sandbox-secrets.env
set -a; . "$SECRETS"; set +a

az deployment group create --resource-group "$RG" \
  --template-file infra/main.bicep --parameters "$PARAMS" --no-wait
infra/scripts/approve-front-door-private-link.sh "$RG"
```

The script waits for the deployment and exits non-zero with Azure's error if it
fails. It exits 3 when the only failure is a new Container App's missing
image (`MANIFEST_UNKNOWN`), which is how a first apply ends: build the image,
then apply again. It exits 4 when only Azure's platform failed (every failed
resource reports an error such as `InternalError`, a timeout, `Conflict` or
`AnotherOperationInProgress`), when a new Container App's only failure is the
registry's firewall refusing Azure's image check (`client with IP … is not
allowed access`; on a first apply with private networking the next apply
normally stops at `MANIFEST_UNKNOWN` instead), or when the deployment succeeded but Front Door
still does not serve the app after 30 minutes: run the same apply again (the
template is idempotent; the example infra workflow does this up to twice). Any
other error names the template or your parameters, and applying again would
fail the same way. With Front Door Premium on a VNet deployment it also approves Front
Door's Private Link request while the apply runs: Front Door does not finish
until that request is approved. Front Door files one request per origin, so
the script approves it only when it is the only one. If another request
carries the same message, one is already approved, or the request was already
waiting before the script started, the script approves none and stops. It
lists each request with the command that approves it. Neither the order nor
the message shows which request is Front Door's. Its private endpoint is in a
Microsoft-managed subscription, while an outsider's is in their own. Reject
any request that is not Front Door's, approve Front Door's with the printed
command (an approval in the portal replaces the message the script looks
for), and run the script again. For every other posture it only waits.

Preview any apply with `az deployment group what-if` and the same `--parameters`.

## 3. Sandbox

The sandbox has no private endpoint, so its PostgreSQL server carries the
`AllowAzureServices` firewall rule: any Azure-hosted address, in any tenant, can
reach the database port, and only the admin password and the database roles stand
in the way. That is acceptable for a pilot with a strong generated password. For
anything that holds real data, use the VNet-integrated example (§4), where the
database has a private endpoint and no public rule.

1. **Copy and edit the parameters.**

   ```bash
   cp infra/parameters/example-sandbox.bicepparam infra/parameters/my.bicepparam
   ```

   Set `location`, a unique `projectName`, `entraIdTenantId`,
   `entraIdClientId` and `bootstrapAdminEmail` (your own email; the first
   sign-in with it becomes an Admin). Leave `entraIdRedirectUri`,
   `appPublicOrigin` and `workerBaseUrl` empty for now.

2. **First apply.** It creates every resource. The Container App is **expected
   to fail** with `MANIFEST_UNKNOWN`, because the new registry has no image
   yet, so the script exits 3 and says so. The resources that depend on the
   app (alerts, worker jobs) are skipped until the next apply.

3. **Build the image into the new registry.**

   ```bash
   # The registry the Container App from step 2 pulls from (it exists, failing):
   APP=$(az containerapp list -g "$RG" --query "[0].name" -o tsv)
   ACR=$(az containerapp show -g "$RG" -n "$APP" --query "properties.configuration.registries[0].server" -o tsv)
   ACR=${ACR%%.*}
   az acr build --registry "$ACR" --image tokenscope:latest \
     --build-arg GIT_COMMIT_SHA="$(git rev-parse HEAD)" --file Dockerfile .
   ```

   This builds in Azure (no local Docker). Never pass
   `NUXT_OIDC_AUTH_DEV_MODE` to a build: it disables real sign-in in the image.

4. **Apply again.** The Container App now provisions. Its public host is the
   `containerAppUrl` deployment output:

   ```bash
   az deployment group show -g "$RG" -n main \
     --query properties.outputs.containerAppUrl.value -o tsv
   ```

   Optional: `param topupWarnUsd = 50000` (already in the example files) sets the
   install default for "Warn when a top-up is more than" (whole US dollars, 1 to
   1,000,000). Change it to your own amount; an Admin can still change it
   later in Admin, Settings, Thresholds & lifecycle (the project lifecycle page).

   Optional: `param fyStartMonth` (commented in the example files, shown there as `7` for a
   July start) sets the install default for the month the financial year starts in (1 to 12;
   left out, it is 1, January). Quarters and year to date follow it; an Admin can
   still change it later in Admin, Settings, Thresholds & lifecycle.

   Optional: `param rateRefreshEnabled = false` turns off the daily read of list prices from a
   public price file on the internet, and `param rateRefreshUrl` points it at your own copy
   ([CONFIGURATION.md, Tuning](CONFIGURATION.md#tuning-all-optional-sensible-defaults)).

5. **Wire the public host, sign-in and the workers.** In `my.bicepparam` set:

   ```
   param appPublicOrigin = 'https://<containerAppUrl>'
   param entraIdRedirectUri = 'https://<containerAppUrl>/auth/entra/callback'
   param workerBaseUrl = 'https://<containerAppUrl>'
   ```

   `appPublicOrigin` is what the app puts in developer enrolments; without it
   (and without Front Door) it refuses to enrol devices. It is also the server
   URL the Connect dialog shows developers: without it the dialog says the
   deployment has no pinned public origin and shows no URL, rather than
   guessing one. What the dialog tells developers to install is set in
   **Admin → Settings → Client connection** (admins).

   In the app registration, add two **Web** redirect URIs:
   `https://<containerAppUrl>/auth/entra/callback` and
   `https://<containerAppUrl>/login` (the post-logout page).

6. **Apply again.** The worker jobs are created and sign-in is live.

7. **Check it.** `curl https://<containerAppUrl>/api/health` returns 200. Sign
   in with the bootstrap email; you land as an Admin.

### Optional: Front Door

With Front Door enforced (`frontDoorId` set), the rate limiter and the audit rows
use the client address Front Door overwrites (`X-Azure-SocketIP`). Without it they
use the `X-Forwarded-For` entry set by the Container Apps ingress
(`TRUSTED_PROXY_HOPS`, Bicep param `trustedProxyHops`, default `1`; use `2` if another proxy or WAF that sets
`X-Forwarded-For` sits in front of the ingress; `0` if nothing is in front, since
at `1` a direct caller could choose their own address). On a publicly reachable
Front Door origin (the Standard sandbox), a direct caller who knows the Front
Door ID can send their own `X-Azure-SocketIP`; that only selects their
rate-limit bucket and audit address. The private-link (Premium, VNet) shape
closes it; the posture is described under "Network - edge & ingress" in
[Authentication and Security](wiki/Authentication-and-Security.md). See "Request rate limit and
client address" in [CONFIGURATION.md](CONFIGURATION.md) for the limits and how to
change them.

Front Door (Standard + WAF; `frontDoorSku = 'Premium'` adds Microsoft's
managed rule sets) goes in front of the public app in three applies, because
each side needs the other's identity:

1. With `enableFrontDoor = false`: done above.
2. Set `enableFrontDoor = true` and apply. Note the `frontDoorEndpointFqdn` and
   `frontDoorInstanceId` outputs.
3. Set `frontDoorId = '<frontDoorInstanceId>'` and move the public host to Front
   Door: `appPublicOrigin`, `entraIdRedirectUri` and `workerBaseUrl` use
   `https://<frontDoorEndpointFqdn>`, and the two redirect URIs in Entra change
   to match. Devices enrolled before this point hold the old address; re-run
   setup on them. Apply. The app now rejects requests that lack this Front
   Door's `X-Azure-FDID` header (except `/api/health`), which is why the
   workers must call Front Door too.

With Standard the app's own address stays public, and the header check is the
only thing keeping callers on Front Door. Between applies 2 and 3 there is no
check at all: the app answers on its own address and the WAF can be walked
around. After apply 3 the ID it checks is not a secret, so this deters casual
bypass of the WAF but is not a network boundary; a caller who skips Front Door
also picks the address the rate limiter counts against. App sign-in still
applies either way. That is fine for a sandbox; for production use the VNet
posture with Front Door Premium, where the app has no public address at all.

The WAF also blocks (403) any one address that makes more than
`frontDoorRateLimitPerIpPer5Min` requests in 5 minutes (default 6,000, page
assets included; a cold Home load is about 96). It is there to stop a flood,
not to limit people: per-person limits are the app's `RATE_LIMIT_*` settings.
Everyone behind one NAT address shares it, so raise it if many people reach
TokenScope from one office address.

## 4. Staging and production (VNet-integrated)

The app, its jobs and every data plane live in your VNet: Key Vault, Postgres,
Redis and the registry are private endpoints, and the Container Apps
environment is internal. Deploy it with the example GitHub Actions workflows
([examples/github-actions/](../examples/github-actions/README.md)); the steps
below are what they run, and work by hand too.

### Choose the entry point

- **(b) Azure Front Door Premium over Private Link (recommended).** Front Door
  reaches the internal environment through a private endpoint in Microsoft's
  network, so the only public surface is Front Door and its WAF (with
  Microsoft's managed rule sets, logging by default:
  `frontDoorWafManagedRuleAction = 'Block'` once the logs are clean). No DNS
  zone of your own, no inbound rule, no proxy to run. Front Door Premium has a
  base fee of about USD 330 a month, billed hourly.
- **(a) Your own WAF or application gateway** in front of the internal app,
  when your organisation already runs one. You also create the environment's
  private DNS zone (below).

Front Door Standard cannot reach an internal environment; the template refuses
that combination before deploying anything.

### Additional prerequisites

- **Outbound traffic.** The app and its worker jobs call Entra ID, Azure
  Monitor, the provider APIs, the public price file
  (`raw.githubusercontent.com`, unless `rateRefreshEnabled = false`) and (with
  Front Door Premium) the Front Door endpoint; the build subnet reaches GitHub and base-image registries. Azure is
  retiring default outbound access for new subnets, so give the Container Apps
  and build subnets a NAT gateway (`natGatewayId`) or a route through your
  firewall (`subnetRouteTableId`). A landing-zone NSG goes in
  `subnetNetworkSecurityGroupId`. Set these in the parameter file rather than
  on the subnets: the template lists the VNet's subnets and their attachments,
  so the next apply clears anything attached by hand.
- **Address space** from your IPAM, at least a /24: a Container Apps subnet
  (/27), a private-endpoint subnet (/28), and a build subnet (`buildSubnetPrefix`,
  e.g. /27) if you build images inside the VNet. The example uses `10.0.0.0/24`.
  Declare every subnet in the parameter file: the template lists the VNet's
  subnets, so the next apply removes one added by hand.
- **A way to build images inside the network.** The registry accepts no public
  traffic, so `az acr build` cannot push to it. Either a self-hosted runner (a
  VM in `snet-build`, at least 8 GB of RAM) or an ACR Tasks agent pool in
  `snet-build` (preview, not offered in every region). The build subnet needs
  outbound internet: Azure is retiring default outbound access for new
  subnets, so plan a NAT gateway or a firewall route.
  [examples/github-actions/README.md](../examples/github-actions/README.md#building-for-a-private-registry-vnet)
  has both.
- **DNS.** The template creates and links the privatelink zones for Key Vault,
  Postgres, Redis and the registry and registers every record. If a central
  team owns private DNS in a hub subscription, use the commented "central DNS"
  variant in the parameter file and give that team the record list.

### Steps (Front Door Premium)

1. **Copy and edit the parameters.**

   ```bash
   cp infra/parameters/example-vnetted.bicepparam infra/parameters/staging.bicepparam
   ```

   Commit it if you deploy with the workflows (names starting `my` are
   gitignored). Fill in `env`, `location`, a unique `projectName`, the subnet
   prefixes and `buildSubnetPrefix`, `entraIdTenantId`, `entraIdClientId` and
   `bootstrapAdminEmail`. Leave `appPublicOrigin`, `entraIdRedirectUri`,
   `workerBaseUrl` and `enableFrontDoor` as they are for now. Generate a
   secrets file for this environment and set `SECRETS` to it.

2. **First apply.** The VNet, private endpoints, zones and data planes are
   created; the Container App fails with `MANIFEST_UNKNOWN`, as in the
   sandbox, because the registry is empty. If it fails instead with the
   registry refusing a `client with IP` (the script exits 4), the private
   path was not ready yet: apply again.

3. **Build and push the image from inside the VNet**, with the deploy
   workflow (`docker` on your runner, or `acr-agent-pool`) or by hand:

   ```bash
   # The registry the Container App from step 2 pulls from (it exists, failing):
   APP=$(az containerapp list -g "$RG" --query "[0].name" -o tsv)
   ACR=$(az containerapp show -g "$RG" -n "$APP" --query "properties.configuration.registries[0].server" -o tsv)
   ACR=${ACR%%.*}
   # agent pool (created once; see examples/github-actions/README.md)
   az acr build --registry "$ACR" --agent-pool tokenscope-builds \
     --image tokenscope:latest --build-arg GIT_COMMIT_SHA="$(git rev-parse HEAD)" --file Dockerfile .
   ```

   The deploy workflow also rolls the app, so the Container App from step 2
   comes up without another apply. By hand, apply again instead.

4. **Turn on Front Door.** Set `enableFrontDoor = true` and
   `frontDoorSku = 'Premium'`, and apply. The approval script in the apply
   command approves Front Door's Private Link request while the apply runs.
   Note the `frontDoorEndpointFqdn` and `frontDoorInstanceId` outputs. A new
   Premium endpoint can keep answering Front Door's own 404 for a while after
   the apply; the script waits for it to serve the app and re-approves the
   connection meanwhile, which has cleared it in testing.

5. **Move everything to the Front Door host.** Set
   `frontDoorId = '<frontDoorInstanceId>'`, and `appPublicOrigin`,
   `entraIdRedirectUri` and `workerBaseUrl` on `https://<frontDoorEndpointFqdn>`
   (the worker jobs reach it through the environment's outbound access). Add
   the two redirect URIs to the app registration
   (`/auth/entra/callback` and `/login` on that host). Apply. From now on the
   app refuses any request that did not come through this Front Door (except
   `/api/health`).

6. **Check it.** `https://<frontDoorEndpointFqdn>/api/health` returns 200 and
   `/api/v1/meta/build` reports your commit; the bootstrap email signs in as
   an Admin. The deploy workflow checks each deploy through the app's
   public origin (`appPublicOrigin`), so it verifies Front Door end to end.

7. **Tune the WAF, then block.** Premium's managed rule sets start in Log
   mode. Front Door's WAF log goes to the deployment's Log Analytics
   workspace; review what the managed rules would have blocked:

   ```bash
   WS=$(az monitor log-analytics workspace list -g "$RG" --query "[0].customerId" -o tsv)
   az monitor log-analytics query -w "$WS" -o table --analytics-query \
     "AzureDiagnostics | where Category == 'FrontDoorWebApplicationFirewallLog'
      | where TimeGenerated > ago(7d) and action_s == 'Log'
      | summarize hits=count() by ruleName_s, requestUri_s | order by hits desc"
   ```

   When the matches are all attacks rather than your developers' traffic, set
   `frontDoorWafManagedRuleAction = 'Block'` and apply. Block is the intended
   production end state.

**Custom domains** are not part of the template. If you add one to Front Door
(`az afd custom-domain create`), also add it to the WAF security policy
(`az afd security-policy update`), and repeat that after every apply: the
template declares the policy with the default endpoint only, so an apply drops
the custom domain's WAF coverage.

### Steps (your own WAF)

As above, with these differences: leave `enableFrontDoor = false`; set
`appPublicOrigin` and `entraIdRedirectUri` to your public hostname in step 1
and register the redirect URIs then; and replace steps 4 and 5 with:

- **Create the Container Apps environment's DNS zone** so your proxy (and the
  worker jobs) can resolve the internal app:

  ```bash
  ENV_NAME=$(az containerapp env list -g "$RG" --query "[0].name" -o tsv)
  DOMAIN=$(az containerapp env show -g "$RG" -n "$ENV_NAME" --query properties.defaultDomain -o tsv)
  IP=$(az containerapp env show -g "$RG" -n "$ENV_NAME" --query properties.staticIp -o tsv)
  VNET=$(az network vnet list -g "$RG" --query "[0].id" -o tsv)
  az network private-dns zone create -g "$RG" -n "$DOMAIN"
  az network private-dns record-set a add-record -g "$RG" -z "$DOMAIN" -n '*' -a "$IP"
  az network private-dns record-set a add-record -g "$RG" -z "$DOMAIN" -n '@' -a "$IP"
  az network private-dns link vnet create -g "$RG" -z "$DOMAIN" -n app-vnet \
    -v "$VNET" -e false
  ```

  Link it to your proxy's network too.
- **Point your proxy at the app** (`https://<containerAppUrl>`, sending that
  FQDN as the backend host header), set
  `workerBaseUrl = 'https://<containerAppUrl>'` (the internal address: the jobs
  run inside the environment and usually cannot reach your proxy), and apply.

**Private Log Analytics query** (`monitorQueryPrivateOnly`, off in the example)
routes the app's telemetry reads through an Azure Monitor Private Link Scope.
Before turning it on, create the `privatelink.monitor.azure.com`,
`privatelink.oms.opinsights.azure.com`, `privatelink.ods.opinsights.azure.com`
and `privatelink.blob.core.windows.net` zones with the AMPLS endpoint's
records. Turning it on without them cuts the app off from its own telemetry.
By default it also moves the platform's own logs (console, system, diagnostic
settings) to a second workspace, `log-ops-<name>`, which stays queryable from
the portal (`separateOpsWorkspace`). The OTel telemetry stays private.
On an existing deployment the security audit-write alert is recreated as
`alert-security-audit-write-ops-<name>`, because Azure cannot move a log alert
to another workspace; delete the old `alert-security-audit-write-<name>`, which
no longer receives logs.

### Check that telemetry arrives

Once a developer has enrolled (next section) and run one Claude Code turn, the
rows appear in Log Analytics within a few minutes, and in the app after the next
`azure-monitor-read` run (every 5 minutes):

```bash
WS=$(az monitor log-analytics workspace list -g "$RG" --query "[0].customerId" -o tsv)
az monitor log-analytics query -w "$WS" -o table --analytics-query \
  "OTelLogs | where TimeGenerated > ago(1h)
   | project TimeGenerated, event=tostring(Attributes['event.name']),
             instance=tostring(ResourceAttributes['tokenscope.instance_id'])"
```

`az containerapp job execution list -g "$RG" -n caj-ts-azure-monitor-read`
shows the join job's runs.

## 5. After the first sign-in

- **Workers.** `workerBaseUrl` creates the scheduled jobs (Container Apps
  Jobs). They join telemetry every 5 minutes and roll up dashboards every 15.
  An empty value means dashboards stay at $0.
- **People.** New sign-ins are created as `developer`, unplaced, in the
  alphabetically first region. Place them into Business Units under **Admin**.
- **Developers.** Onboard Claude Code or Copilot CLI through the plugin: see
  [PROVIDERS.md](PROVIDERS.md). Telemetry goes from each device straight to the
  deployment's OTLP ingest endpoint; no collector runs anywhere.
- **Providers and settings:** [CONFIGURATION.md](CONFIGURATION.md).

### Optional: alert email

Off unless you turn it on; nobody gets email they did not choose. Two routes:
Azure Communication Services Email (below), or a mail relay your organisation
already runs, over authenticated SMTP ([SMTP relay](#alert-email-through-an-smtp-relay)).

**Everything can be set in the app.** After the deploy, an admin opens
Admin, System, fills in the Email card (route, host, port, user name, sender,
daily limit, summary hour and day), sets the relay password and the stop-link
key on the Secrets card, and presses "Send a test email to me". Nothing below
is required at deploy time except, for Communication Services, the role in
step 3. The parameters and secrets in this guide only **seed** the first
values, so a deployment can come up with mail already on.

**What seeding does, and does not.** A secret is written from your secrets file
only when it is created, on the first apply that deploys the Key Vault. Later
applies never write `mail-smtp-password` or `mail-stop-link-secret` again, so a
value an admin set or rotated in the app is never overwritten, and a value you
add to the secrets file after the first apply is ignored: rotate it in Admin,
System instead. The non-secret settings (host, port, sender, route) are seeds
the same way: once an admin saves the Email card, the saved values are used.

**What the template creates.** Every apply with `deployRbac = true` also
creates a second managed identity (`id-<name>-secretwriter`), used only by the
web app to write a new version of those two secrets, and a custom role holding
the single data action `Microsoft.KeyVault/vaults/secrets/setSecret/action`,
assigned on each of the two secrets (not on the vault). That identity cannot
read any secret and cannot write any other. The app reads the secrets with its
normal identity (`AZURE_CLIENT_ID`, vault `AZURE_KEYVAULT_URL`) and writes with
the writer (`NUXT_SECRET_WRITER_CLIENT_ID`).

**What the deploying identity needs.** Creating that role needs
`Microsoft.Authorization/roleDefinitions/write` on the resource group:
**Owner**, or Contributor plus User Access Administrator. The built-in
"Role Based Access Control Administrator" is **not** enough (it can assign
roles but not create one). With `deployRbac = false` none of this is created
and Admin shows the two secrets as "set at deploy only"; the
[manual steps](#alert-email-without-deployrbac) below enable it by hand.

#### Alert email through Communication Services

For Communication Services you need an
Azure Communication Services resource with an Email service and a connected
domain (Azure's own managed domain works to start with; a domain of yours needs
its DNS records verified first). This section has not yet been run end to end
against Azure: if a step differs from what you see, the Azure portal's own
pages for these resources are the authority.

1. Create the resources in one geography (a domain can only be connected to a
   Communication Services resource whose data location is in the same
   geography), and connect a managed domain:

   ```bash
   az communication create --name <acs-name> --resource-group <rg> --location global --data-location <e.g. Australia>
   az communication email create --name <email-name> --resource-group <rg> --location global --data-location <the same>
   az communication email domain create --domain-name AzureManagedDomain --email-service-name <email-name> --resource-group <rg> --location global --domain-management AzureManaged
   az communication update --name <acs-name> --resource-group <rg> \
     --linked-domains "$(az communication email domain show --domain-name AzureManagedDomain --email-service-name <email-name> --resource-group <rg> --query id -o tsv)"
   ```

   If `az` says the `communication` commands are not found, add them with
   `az extension add --name communication`.

2. Note two values from the portal:
   - **Endpoint:** the Communication Services resource, Keys page, "Endpoint"
     (an `https://` address). That is `mailAcsEndpoint`.
   - **Sender:** the Email service, the domain, "MailFrom addresses". A managed
     domain's sender cannot be changed (`DoNotReply@<the domain>`). That is
     `mailFromAddress`.

3. Let the app's identity send. Give the user-assigned identity the deployment
   created (its principal id is the `identityPrincipalId` output of the last
   apply, a deployment Azure names `main` after the template) a role on the
   Communication Services resource:

   ```bash
   az role assignment create --role "Communication and Email Service Owner" \
     --assignee-object-id "$(az deployment group show -g "$RG" -n main --query properties.outputs.identityPrincipalId.value -o tsv)" \
     --assignee-principal-type ServicePrincipal \
     --scope "$(az communication show --name <acs-name> --resource-group <rg> --query id -o tsv)"
   ```

   That built-in role is wider than sending needs. Microsoft's managed-identity
   sample uses a custom role with only `Microsoft.Communication/CommunicationServices/Read`
   and `/Write`, which is the narrowest it documents; use that if your
   organisation creates custom roles.

4. Choose where the values go (any one is enough):
   - **In the app, after the deploy:** nothing to add now. Admin, System, Email
     card: route Azure Communication Services, endpoint, sender. The stop-link
     key is generated on the first apply; no password is needed with this route.
   - **At deploy, with a parameter file:** uncomment the Alert email block's
     `mailRoute = 'acs'` lines in your parameter file and replace the
     placeholders: `mailAcsEndpoint` and `mailFromAddress` from step 2, and the
     summary hour and day for your people's morning. Apply. Optionally set your
     own stop-link key first (`MAIL_STOP_LINK_SECRET`, at least 32 characters:
     `printf 'MAIL_STOP_LINK_SECRET=%q\n' "$(openssl rand -base64 48)" >> "$SECRETS"`, then
     `set -a; . "$SECRETS"; set +a`) and uncomment the `mailStopLinkSecret` line;
     without it the first apply generates one.
   - **At deploy, with GitHub Actions:** the same parameter file block, plus the
     optional `MAIL_STOP_LINK_SECRET` GitHub secret
     ([examples/github-actions](../examples/github-actions/README.md)).

5. Check: in Admin, System, the Email card says it is on, and "Send a test
   email to me" reaches you. Then opt in yourself under My account, Email, and
   wait for the next run (every 15 minutes) or the summary hour.

Every email carries a link that stops it with no sign-in (it opens a page with
one button, because mail scanners open every link), and the
`List-Unsubscribe` headers for the mail client's own unsubscribe. Whether a
client shows that one-click unsubscribe depends on the client; it has not been
checked against real ACS mail yet. Rotating the stop-link key changes how new
links are signed; only links in mail already delivered stop working.

#### Alert email through an SMTP relay

If your organisation already has a mail relay for applications, TokenScope can
send through it instead of Communication Services. The relay must take
authenticated SMTP with TLS: STARTTLS on port 587, or implicit TLS on 465.
TokenScope never sends without TLS.

1. **Get from whoever runs the relay:** the host name, the port (587 or 465),
   an account (user name and password) that may send as the sender address you
   want (for example `tokenscope-noreply@<your domain>`), and the relay's
   sending limits. If outbound traffic from your Container Apps environment is
   restricted, allow TCP to the relay on that port.

2. **Choose where the values go** (any one is enough; the first password can
   always be typed in the app):
   - **In the app, after the deploy:** nothing to add now. Admin, System, Email
     card: route mail relay, host, port, user name, sender. Secrets card: set
     `mail-smtp-password` (paste it). The stop-link key is generated on the
     first apply; "Generate one for me" replaces it.
   - **At deploy, with a parameter file:** add the account and password to
     your secrets file, load it, uncomment the Alert email block's SMTP lines
     (and the two `readEnvironmentVariable` lines under "Seeds"), replace the
     placeholders (host, port, sender), and apply:

     ```bash
     read -r  -p 'Relay account: ' u
     read -rs -p 'Relay password (not echoed): ' p; echo
     printf 'MAIL_SMTP_USERNAME=%q\nMAIL_SMTP_PASSWORD=%q\n' "$u" "$p" >> "$SECRETS"
     unset u p
     set -a; . "$SECRETS"; set +a
     ```

     `read -rs` keeps the password out of the shell history, and `%q` quotes
     it so a `$`, backtick or quote survives when the file is sourced. Do the
     same for a `MAIL_STOP_LINK_SECRET` you paste rather than generate.

     `MAIL_STOP_LINK_SECRET` is optional (32+ characters); unset, the first
     apply generates one.
   - **At deploy, with GitHub Actions:** the same parameter file block, and
     these GitHub secrets in the environment: `MAIL_SMTP_USERNAME`,
     `MAIL_SMTP_PASSWORD`, and optionally `MAIL_STOP_LINK_SECRET`
     ([examples/github-actions](../examples/github-actions/README.md)). The
     example workflow passes whichever are set; an unset one is empty, which
     is fine.

3. If someone else holds the password, they can set it in the app (step 2,
   first option), or leave it out here: the vault gets a placeholder until it
   is set.

4. Check: in Admin, System, the Email card says it is on, and "Send a test
   email to me" reaches you. If the relay refuses the login, refuses the
   sender, or cannot be reached, the test shows the relay's reply code, when there is one, and what it means. Opt in
   yourself under My account, Email. When the relay asks TokenScope to wait
   (its sending limit), mail waits for the next run; mail still unsent after
   two days is dropped rather than sent late.

A password set in Admin is bound to the relay host, port and user name it was
set for (host and user name in any letter case): change any of them and set the
password again. A password seeded at deploy is bound to the deployment's own
host, port and user name the same way.

To change the password later, rotate it in Admin, System, Secrets: the next
email uses it, with no restart or redeploy. Do not put a new value in the
secrets file for this; a later apply ignores it.

#### Alert email without deployRbac

With `deployRbac = false` the template does not create the writer identity,
its role or its assignments (it cannot, without permission to create roles),
and Admin shows the two secrets as "set at deploy only". To let admins set
them in the app, someone with Owner (or Contributor plus User Access
Administrator) on the resource group does this once. The role JSON and
assignments are the same as the template's:

```bash
RG=<your resource group>
SUB=$(az account show --query id -o tsv)
KV=$(az deployment group show -g "$RG" -n main --query properties.outputs.keyVaultName.value -o tsv)
APP=$(az deployment group show -g "$RG" -n main --query properties.outputs.containerAppName.value -o tsv)
ROLE="TokenScope Manual Secret Writer ($RG)"

cat > secret-writer-role.json <<EOF
{
  "Name": "$ROLE",
  "IsCustom": true,
  "Description": "Write a new version of a Key Vault secret. Cannot read secrets.",
  "Actions": [],
  "DataActions": ["Microsoft.KeyVault/vaults/secrets/setSecret/action"],
  "AssignableScopes": ["/subscriptions/$SUB/resourceGroups/$RG"]
}
EOF
az role definition create --role-definition @secret-writer-role.json

az identity create -g "$RG" -n id-tokenscope-secretwriter
WRITER_ID=$(az identity show -g "$RG" -n id-tokenscope-secretwriter --query id -o tsv)
WRITER_CLIENT=$(az identity show -g "$RG" -n id-tokenscope-secretwriter --query clientId -o tsv)
WRITER_PRINCIPAL=$(az identity show -g "$RG" -n id-tokenscope-secretwriter --query principalId -o tsv)

# The secrets must exist first (an apply creates both). One assignment per secret, not on the vault:
for s in mail-smtp-password mail-stop-link-secret; do
  az role assignment create --role "$ROLE" \
    --assignee-object-id "$WRITER_PRINCIPAL" --assignee-principal-type ServicePrincipal \
    --scope "$(az keyvault show -n "$KV" --query id -o tsv)/secrets/$s"
done

# Attach the writer to the web app and tell it which identity to write with:
az containerapp identity assign -g "$RG" -n "$APP" --user-assigned "$WRITER_ID"
az containerapp update -g "$RG" -n "$APP" --set-env-vars NUXT_SECRET_WRITER_CLIENT_ID="$WRITER_CLIENT"
```

Two cautions. The app's own identity must still be able to read the vault
(Key Vault Secrets User on the vault, which `deployRbac = false` also leaves to
you). And every later apply rewrites the Container App from the template, which
drops the attached identity and the env var: repeat the last two commands after
each apply, or move to `deployRbac = true`.

Before switching to `deployRbac = true`, remove the manual role and its
assignments (the template creates its own, and two writers confuse the
self-check):

```bash
for s in mail-smtp-password mail-stop-link-secret; do
  az role assignment delete --role "$ROLE" --assignee "$WRITER_PRINCIPAL" \
    --scope "$(az keyvault show -n "$KV" --query id -o tsv)/secrets/$s"
done
az role definition delete --name "$ROLE"
az containerapp identity remove -g "$RG" -n "$APP" --user-assigned "$WRITER_ID"
az identity delete -g "$RG" -n id-tokenscope-secretwriter
```

**A soft-deleted secret fails the apply.** If a mail secret was deleted from
the vault earlier, the apply fails with `Conflict` (the name is held for the
retention period). Recover or purge it first:

```bash
az keyvault secret recover --vault-name "$KV" --name mail-smtp-password
# or: az keyvault secret purge --vault-name "$KV" --name mail-smtp-password
```

Same for `mail-stop-link-secret`. The vault has purge protection on, so
recovering is the usual route; purging is refused until the retention period
ends.

### Optional: agent run cost

Off unless you turn it on; with nothing set the app makes no call and shows nothing about
agents. It shows what Foundry agents cost to run, per project (see
[Agent Run Cost](wiki/Agent-Run-Cost.md)). **The route is a daily Cost Management export.** The
Cost Management Query API is not used. Settings, and what "off" means:
[CONFIGURATION.md](CONFIGURATION.md#optional-agent-run-cost-foundry).

This was built and tested against recorded export files only. Your first live install is the
first time it meets a real export: after the first export has run (allow 8 to 24 hours), open
the agent list in Admin and report anything unexpected.

**1. A storage account and container for the export.** The account can be in the app's
resource group, another resource group or another subscription, and need not be in the scope
the export reads. **Create the container first** (for example `cost-exports`): the template's
role grant is on the container and fails if it does not exist. If the account has a firewall, allow trusted
Azure services (Cost Management writes through that exception) and make sure the app can reach
the account's blob endpoint. The `Microsoft.CostManagementExports` resource provider must be
registered on the subscription that holds the account.

**2. Create the export.** You need Cost Management Contributor (or Owner) at each scope you
read. In the Azure portal, Cost Management, Exports, Create:

- Scope: the subscription or resource group that holds your Foundry resources.
- Export type: Cost and usage details, **actual cost** (not amortized).
- Frequency: daily export of month-to-date costs.
- Format: CSV. Compression may be on (gzip). Parquet is not read.
- Destination: the storage account and container above, with a directory (for example
  `foundry`). Azure writes the export under `<directory>/<export name>/`; the directory is
  what you give TokenScope as the path in step 3 (`foundry` below).

The same from the command line, with the `costmanagement` extension. **This command was not
run when these docs were written**; check the flags with `az costmanagement export create --help`,
and use the portal if they differ:

```bash
az costmanagement export create \
  --name foundry-actual-cost \
  --type ActualCost \
  --scope "subscriptions/<subscription id>" \
  --storage-account-id "<the storage account resource id>" \
  --storage-container cost-exports \
  --storage-directory foundry \
  --timeframe MonthToDate \
  --recurrence Daily \
  --recurrence-period from="<today, yyyy-mm-ddT00:00:00Z>" to="<a date years ahead>" \
  --schedule-status Active
```

The command line leaves the format and compression to the service default; choose gzip in the
portal. To cover Foundry resources in several subscriptions or resource groups, create one export per
scope into the same container and directory, each with its own export name. TokenScope reads every
export under the directory; a charge that two overlapping exports both carry is counted once, and
the read status warns that two exports cover the same resources. Use "Run now" on the export so you do not
wait for the schedule.

**3. Tell the app, and grant read access.** In your parameter file (the example files carry
these lines, commented out):

```bicep
param agentCostExportContainerUrl = 'https://<account>.blob.core.windows.net/cost-exports'
param agentCostExportPath = 'foundry'
param agentCostExportContainerId = '/subscriptions/<id>/resourceGroups/<rg>/providers/Microsoft.Storage/storageAccounts/<account>/blobServices/default/containers/<container>'
```

With `deployRbac = true` the apply gives the app's managed identity **Storage Blob Data Reader**
on the export container (read only: list and read blobs, nothing else; no other container of the
account). The container must already exist. When its account is in another resource group or
subscription, the deploying identity needs Owner (or User Access Administrator) there too.

**Without deployRbac.** The apply still sets the two app settings but cannot grant the role.
Someone with Owner or User Access Administrator on the container's account does it once. Leave
`agentCostExportContainerId` empty so the template does not try:

```bash
PRINCIPAL=$(az deployment group show -g "$RG" -n main --query properties.outputs.identityPrincipalId.value -o tsv)
az role assignment create --role "Storage Blob Data Reader" \
  --assignee-object-id "$PRINCIPAL" --assignee-principal-type ServicePrincipal \
  --scope "<the container resource id, the value of agentCostExportContainerId>"
```

A role assignment can take a few minutes to apply.

**Outside Azure** (the container image run elsewhere): set the two settings, plus
`AZURE_CLIENT_ID`, `AZURE_TENANT_ID` and `AZURE_CLIENT_SECRET` for a service principal, and
grant that principal the same role on the container. [RUN-LOCALLY.md](RUN-LOCALLY.md#optional-agent-run-cost)
shows where they go.

### Optional: a read-only identity for automation

Off unless you turn it on. Use it when a workflow (yours, or your automation's)
should be able to see what is deployed and read the app's recent logs without
anyone holding a standing Azure role. Set the subject of the GitHub OIDC token
that may sign in, for example a GitHub environment used only by such a workflow:

```bicep
param readIdentityGithubSubject = 'repo:<org>/<repo>:environment:read'
```

With `deployRbac = true` the template creates a user-assigned identity with that one
federated credential and one role, Log Analytics Reader on the resource group. It can
read every resource's settings, tags and revisions and query every workspace in the
group. It cannot read keys or secrets (Reader is not used because it also reads a
workspace's shared keys, which would let the holder write logs) or change resources;
like any Log Analytics Reader it can open Azure support tickets.

Know what that reaches before you turn it on:

- **Every workspace in the group, telemetry included.** With one workspace, or with the
  telemetry workspace queryable from the internet (`monitorQueryPrivateOnly = false`),
  the identity can read the usage telemetry too, not only the app's logs. With private
  query on and the separate ops workspace (`separateOpsWorkspace`), a workflow on a
  GitHub-hosted runner reaches only the ops workspace.
- **Whoever can run a job in that environment.** The credential trusts any job that names
  the subject's environment, from any branch. Create the environment before you deploy
  the identity, set its deployment branches to your main branch only, and put no
  secrets in it.
- **Whoever can read the workflow's runs.** A run log that prints app log lines shows
  them to everyone who can read the repository.

The deploy outputs `readIdentityClientId` and `readIdentityWorkspaceId` are what the
workflow signs in and queries with: `azure/login` with that client id, then
`az monitor log-analytics query -w <workspace id>` (an az extension: on a runner, run
`az config set extension.use_dynamic_install=yes_without_prompt` first). The output names
the workspace that holds the app's container logs: the ops workspace when
`separateOpsWorkspace` is on, otherwise the one workspace. Azure decides the console log
table's schema, not the template: it is `ContainerAppConsoleLogs` (column `Log`) or
`ContainerAppConsoleLogs_CL` (column `Log_s`), so query both:

```kusto
union isfuzzy=true
  (ContainerAppConsoleLogs | project TimeGenerated, Log),
  (ContainerAppConsoleLogs_CL | project TimeGenerated, Log = Log_s)
| where TimeGenerated > ago(1h)
| order by TimeGenerated desc
```

### Optional: owner tags on the resource group

Off unless you set them. Many organisations want two named people on every resource
group, so whoever investigates an alert or a security finding can reach an owner and
check with a second one. Set both:

```bicep
param resourceGroupOwner = 'first.owner@example.com'
param resourceGroupOwnerSecondary = 'second.owner@example.com'
```

The template writes them as the group's `owner` and `owner-secondary` tags and keeps
every other tag the group has when the apply starts, so a group your platform team
created and tagged keeps its own tags. Azure tag names ignore case, so an existing
`Owner` or `owner-secondary` tag in any casing is replaced by yours. Setting only one
of the two fails the deployment. Each apply writes them again, so a redeploy restores
them. Writing
a group's tags needs `Microsoft.Resources/tags/write` on the group, which Owner and
Contributor on it both include. If your Azure Policy names owner tags differently, set
those through the policy or by hand and leave these two empty.

### Deploying with GitHub Actions

Two example workflows automate this guide: infra (`what-if` and apply) and
deploy (build, roll, health check, roll back). Copy them from
[`examples/github-actions/`](../examples/github-actions/README.md) into your
fork; that README covers the federated deployment identity, the GitHub
environment and the order to run them in.

## 6. Shipping a new version

The deploy workflow does this for you. By hand: build under a unique tag, roll
the app to it, check it, and only then move `latest` (the worker jobs, and every
re-apply, use `tokenscope:latest`, so it should only ever point at a build that
works).

```bash
TAG=$(git rev-parse --short HEAD)
APP=$(az containerapp list -g "$RG" --query "[0].name" -o tsv)   # one TokenScope app per group
# The registry the app pulls from (a group can also hold an older registry):
ACR=$(az containerapp show -g "$RG" -n "$APP" --query "properties.configuration.registries[0].server" -o tsv)
ACR=${ACR%%.*}

# Sandbox: build in Azure
az acr build --registry "$ACR" --image "tokenscope:$TAG" \
  --build-arg GIT_COMMIT_SHA="$(git rev-parse HEAD)" --file Dockerfile .
# VNet: build inside the network instead (runner or agent pool; see the examples README)

az containerapp update -g "$RG" -n "$APP" --image "$ACR.azurecr.io/tokenscope:$TAG"

# Check https://<public-host>/api/v1/meta/build reports $TAG, then:
az acr import --name "$ACR" --source "$ACR.azurecr.io/tokenscope:$TAG" \
  --image tokenscope:latest --force
```

On boot the container migrates the database and applies its idempotent seeds.
Re-run the apply command only when parameters or infrastructure change.

## Troubleshooting

| Symptom | Cause |
|---|---|
| Container App `Failed` with `MANIFEST_UNKNOWN` | No image in the registry yet. Build it, then apply again. |
| First apply with private networking: Container App `Failed` with `DENIED: client with IP '…' is not allowed access` | Usually Azure checking the image from a public address before the registry's private path is ready. Apply again (the GitHub Actions workflow does, up to twice); the next apply normally stops at `MANIFEST_UNKNOWN`, the expected end of a first apply. If it still fails, check the registry's private endpoint and that its private DNS zone (`privatelink.azurecr.io`) is linked to the app's network. |
| The apply that creates the worker jobs fails on one job: `Secret "caj-ts-<job>--msi" not found` | A known Azure-side failure when that job is created, root cause not yet understood: the other jobs, on the same identity, are created, and the app is unaffected. Applying again has failed on the same job, so that one worker does not run until this is resolved. |
| Revision fails pulling the image (401) or resolving secrets (403) | `deployRbac` is false, or the deploying identity cannot create role assignments. |
| Key Vault name conflict on a redeploy | A soft-deleted vault with that name exists. Set `keyVaultCreateMode = 'recover'`, or change `projectName`. |
| Sign-in redirects back to the login page, or signs out on every deploy | The `OIDC_*` secrets changed between applies, or `OIDC_TOKEN_KEY` is not base64 of 32 bytes. |
| Apply stops with `Environment variable "…" does not exist` | The secrets file was not loaded into this shell, or lacks that variable. |
| Developer enrolment fails with an error asking for `APP_PUBLIC_ORIGIN` | `appPublicOrigin` is empty on a deployment without Front Door. |
| Sign-in error about the redirect URI | The URI in `entraIdRedirectUri` is not registered on the app registration, or the `/login` one is missing. |
| People picker / manager lookups fail | `User.Read.All` (Application) is missing or not admin-consented. |
| Dashboards stay at $0 while developers are enrolled | `workerBaseUrl` is empty, or points at a host the jobs cannot reach. |
| VNet with your own WAF: the app FQDN does not resolve | The Container Apps environment's DNS zone is missing or not linked to the querying network. |
| Front Door Premium apply sits on the origin for many minutes | Its Private Link request is waiting for approval; run the apply with the approval script (§2). |
| Front Door endpoint answers its own `404` "Page not found" after a successful apply | Front Door is not routing to the Private Link origin yet. The approval script waits 30 minutes for it, re-approving the connection meanwhile, then exits 4; run the apply again (the example infra workflow retries it twice). |
| Apply fails with `InternalError` and "Sorry, it looks like there was an error on our end" | An Azure platform fault. The approval script exits 4; apply again. The example infra workflow retries it twice. |
| Apply fails with `ServerIsBusy` on a Postgres setting | Two writes reached the server at once. Current templates write them one at a time; apply again. |
| A self-hosted build runner goes offline mid-build | It ran out of memory; the build needs at least 8 GB of RAM. |
| Apply fails before creating anything: "Front Door Standard cannot reach a VNet" | Standard cannot reach an internal environment: set `frontDoorSku = 'Premium'`, or use your own WAF. |
