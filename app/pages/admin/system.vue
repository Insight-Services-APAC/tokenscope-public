<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useAdminAccess } from '../../composables/useAdminAccess'
import { policyLinkLabel, policyNavItemsFor } from '#shared/nav/admin-nav'
import { useAdminNavOffers } from '../../composables/useAdminNav'
import { shortCommit } from '#shared/build-info'
import {
  signInWords,
  sessionWords,
  databaseWords,
  featuresWords,
  regionWords,
} from '#shared/system/system-words'

definePageMeta({ layout: 'admin', middleware: 'admin' })

interface SettingsResp {
  auth: {
    devMode: boolean
    allowPersonaOverride: boolean
    bootstrapAdminConfigured: boolean
    deployEnv: string
    demoCapable: boolean
  }
  build: { commitSha: string | null }
  sessionStore: {
    driver: string
    durable: boolean
    reachable: boolean
    error: string | null
    sessions: number
    probes: number
    newestSessionAt: string | null
  }
  entra: { tenantId: string; clientId: string; signInCredentialSet: boolean; redirectUri: string }
  features: Record<string, boolean>
  region: { id: string; code: string; displayName: string } | null
  nodeEnv: string
}

const { isAdmin, isPlatform, role } = useAdminAccess()
const emailCard = ref<{ refresh: () => Promise<void> } | null>(null)
const navOffers = useAdminNavOffers()
const policyLinks = computed(() => policyNavItemsFor(role.value, navOffers.value))

const { data, error, refresh } = useLazyFetch<SettingsResp | null>('/api/v1/admin/settings', {
  server: false,
  default: () => null,
  immediate: isAdmin.value,
})

const { clock, error: clockError, refresh: refreshClock } = useServerClock()
const since24h = computed(() => {
  const now = clock.value?.now
  return now ? new Date(new Date(now).getTime() - 24 * 60 * 60 * 1000).toISOString() : ''
})
const { data: diag, error: diagError, refresh: refreshDiag } = useLazyFetch<{ postgres: { reachable: boolean } } | null>(
  '/api/v1/admin/diagnostics',
  { key: 'system-diag', server: false, default: () => null, immediate: isAdmin.value },
)
const { data: audit, error: auditError, refresh: refreshAudit } = useLazyFetch<{ total: number } | null>(
  () => (since24h.value ? `/api/v1/admin/audit?limit=1&since=${encodeURIComponent(since24h.value)}` : ''),
  { key: 'system-audit-24h', server: false, default: () => null, immediate: false, watch: false },
)
onMounted(() => {
  watch(
    since24h,
    (since) => {
      if (since && isAdmin.value) void refreshAudit()
    },
    { immediate: true },
  )
})
function retryFacts() {
  if (diagError.value) void refreshDiag()
  if (auditError.value) void refreshAudit()
  else if (!since24h.value) void refreshClock()
}
const postgresFact = computed(() => (diagError.value ? 'unknown' : diag.value ? (diag.value.postgres.reachable ? 'ok' : 'down') : '…'))
const auditFailed = computed(() => auditError.value ?? (since24h.value ? null : clockError.value ?? null))
const auditFact = computed(() => (auditFailed.value ? 'unknown' : audit.value ? audit.value.total.toLocaleString('en-AU') : '…'))

const flagBadge = (v: boolean) =>
  v ? { kind: 'rag-amber' as const, label: 'on' } : { kind: 'neutral' as const, label: 'off' }

const { data: build } = useLazyFetch<{ version?: string } | null>('/api/v1/meta/build', {
  key: 'system-build',
  server: false,
  default: () => null,
})

const signIn = computed(() => (data.value ? signInWords({ tenantId: data.value.entra.tenantId, clientIdSet: Boolean(data.value.entra.clientId), signInCredentialSet: data.value.entra.signInCredentialSet, devMode: data.value.auth.devMode && data.value.auth.demoCapable, personaOverride: data.value.auth.allowPersonaOverride && data.value.auth.demoCapable }) : null))
const sessions = computed(() => (data.value ? sessionWords(data.value.sessionStore) : null))
const featureText = computed(() => (data.value ? featuresWords(data.value.features) : ''))
const supportOpen = ref(false)
</script>

<template>
  <div class="max-w-[1600px] mx-auto px-10 py-8 pb-20" data-testid="admin-system" data-admin-page="/admin/system">
    <UiPageHead
      eyebrow="Operations"
      title="System"
      sub="What this installation is, and the few settings an admin can change here. A secret value is never shown."
    />

    <UiFetchErrorBanner v-if="error" :error="error" label="system info" @retry="refresh" />

    <section class="mb-8" aria-labelledby="system-about-h" data-testid="system-about">
      <h2 id="system-about-h" class="text-lg font-bold text-carbon mb-1">About this installation</h2>
      <p class="text-sm text-carbon-2 mb-4">Facts to read. Nothing in this section can be changed from here.</p>
      <dl class="rounded-xl border border-calm-2 divide-y divide-calm-2 text-sm max-w-3xl" data-testid="system-engineering-facts">
        <div v-if="build?.version" class="grid grid-cols-[11rem_1fr] gap-3 px-4 py-3" data-testid="system-fact-version">
          <dt class="text-carbon-2">Version</dt>
          <dd class="text-carbon">{{ build.version }}</dd>
        </div>
        <template v-if="data">
          <div class="grid grid-cols-[11rem_1fr] gap-3 px-4 py-3" data-testid="system-fact-region">
            <dt class="text-carbon-2">Region</dt>
            <dd class="text-carbon">{{ regionWords(data.region) }}</dd>
          </div>
          <div v-if="signIn" class="grid grid-cols-[11rem_1fr] gap-3 px-4 py-3" data-testid="system-fact-signin">
            <dt class="text-carbon-2">Sign-in</dt>
            <dd class="text-carbon">
              <span :class="signIn.ok ? '' : 'font-semibold'" data-testid="entra-not-set-text">{{ signIn.text }}</span>
              <span v-if="signIn.nextStep" class="block text-carbon-2 mt-1" data-testid="entra-not-set">{{ signIn.nextStep }}</span>
            </dd>
          </div>
        </template>
        <div class="grid grid-cols-[11rem_1fr] gap-3 px-4 py-3" data-testid="system-fact-mail">
          <dt class="text-carbon-2">Mail</dt>
          <dd class="text-carbon"><AdminMailStatusLine /></dd>
        </div>
        <div v-if="sessions" class="grid grid-cols-[11rem_1fr] gap-3 px-4 py-3" data-testid="system-fact-sessions">
          <dt class="text-carbon-2">Sessions</dt>
          <dd :class="sessions.ok ? 'text-carbon' : 'text-rag-red font-semibold'" data-testid="admin-session-store-status">{{ sessions.text }}</dd>
        </div>
        <div class="grid grid-cols-[11rem_1fr] gap-3 px-4 py-3" data-testid="system-fact-postgres">
          <dt class="text-carbon-2">Database</dt>
          <dd class="text-carbon">{{ databaseWords(postgresFact) }}</dd>
        </div>
        <div class="grid grid-cols-[11rem_1fr] gap-3 px-4 py-3" data-testid="system-fact-audit">
          <dt class="text-carbon-2">Audit events, last 24 hours</dt>
          <dd class="text-carbon tabular-nums">{{ auditFact === 'unknown' ? 'The count is unknown, it could not be read' : auditFact }}</dd>
        </div>
        <div v-if="data" class="grid grid-cols-[11rem_1fr] gap-3 px-4 py-3" data-testid="system-fact-features">
          <dt class="text-carbon-2">Optional features</dt>
          <dd class="text-carbon">{{ featureText }}</dd>
        </div>
      </dl>
      <button v-if="diagError || auditFailed" type="button" class="mt-3 text-sm text-brand-harmony underline" data-testid="system-facts-retry" @click="retryFacts">Retry the engineering facts</button>
      <AdminPageSkeleton v-if="data == null && !error" class="mt-4 max-w-3xl" :rows="3" :toolbar="false" />
    </section>

    <section class="mb-8" aria-labelledby="system-settings-h" data-testid="system-settings">
      <h2 id="system-settings-h" class="text-lg font-bold text-carbon mb-1">Settings</h2>
      <p v-if="isPlatform" class="text-sm text-carbon-2 mb-4" data-testid="system-settings-intro">
        The alert email says where service alerts and summaries go; until it is set, nothing is sent.
        Secrets are the passwords and keys this installation uses; each one that is not set leaves the feature that needs it switched off.
      </p>
      <p v-else class="text-sm text-carbon-2 mb-4" data-testid="system-settings-intro">
        The alert email and secrets are set by an admin. The other settings you can open are linked below.
      </p>

      <div class="mb-6 p-4 rounded-lg border border-calm-2 bg-calm-1/40 max-w-3xl" data-testid="system-policies-links">
        <p class="text-xs font-semibold text-carbon-2 mb-2">More settings are on other pages, under Settings, Data and Organisation in the side menu:</p>
        <div class="flex flex-wrap gap-x-4 gap-y-1 text-sm">
          <NuxtLink
            v-for="l in policyLinks"
            :key="l.to"
            :to="l.to"
            class="text-brand-harmony hover:underline"
            :data-testid="`system-policy-link-${l.testid}`"
          >{{ policyLinkLabel(l) }}</NuxtLink>
        </div>
        <p v-if="isPlatform && data != null" class="text-sm mt-3" data-testid="system-alert-email-link">
          <span class="text-xs font-semibold text-carbon-2">On this page:</span>
          <a href="#alert-email" class="ml-2 text-brand-harmony hover:underline">Alert email</a>
          <span class="text-carbon-3"> (settings, then the relay password under Secrets)</span>
        </p>
      </div>

      <div v-if="isPlatform && data != null" class="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <AdminEmailSettingsCard id="alert-email" ref="emailCard" class="scroll-mt-6" />
        <AdminSecretsCard @changed="emailCard?.refresh()" />
      </div>
    </section>

    <section v-if="data" aria-labelledby="system-support-h" data-testid="system-support">
      <h2 id="system-support-h" class="text-lg font-bold text-carbon mb-1">For support</h2>
      <p class="text-sm text-carbon-2 mb-3">Build and sign-in details to quote when you ask for help. Open it only when someone asks.</p>
      <button
        type="button"
        class="text-sm text-brand-harmony underline mb-4"
        :aria-expanded="supportOpen"
        aria-controls="system-support-body"
        data-testid="system-support-toggle"
        @click="supportOpen = !supportOpen"
      >{{ supportOpen ? 'Hide the support details' : 'Show the support details' }}</button>
      <div v-if="supportOpen" id="system-support-body" class="grid grid-cols-1 lg:grid-cols-2 gap-5" data-testid="system-support-body">
        <UiCard accent="harmony" data-testid="admin-settings-auth">
          <UiEyebrow>Auth</UiEyebrow>
          <h3 class="text-lg font-bold text-carbon mt-1 mb-4">Sign-in and persona</h3>
          <dl class="space-y-3 text-sm">
            <div class="flex items-center justify-between">
              <dt class="text-carbon-2">Dev mode</dt>
              <dd><UiBadge :kind="flagBadge(data.auth.devMode).kind">{{ flagBadge(data.auth.devMode).label }}</UiBadge></dd>
            </div>
            <div class="flex items-center justify-between">
              <dt class="text-carbon-2">Persona override</dt>
              <dd><UiBadge :kind="flagBadge(data.auth.allowPersonaOverride).kind">{{ flagBadge(data.auth.allowPersonaOverride).label }}</UiBadge></dd>
            </div>
            <div class="flex items-center justify-between">
              <dt class="text-carbon-2">Deploy env</dt>
              <dd class="font-mono text-xs text-carbon" data-testid="admin-settings-deploy-env">{{ data.auth.deployEnv }}</dd>
            </div>
            <div class="flex items-center justify-between">
              <dt class="text-carbon-2">Demo features</dt>
              <dd data-testid="admin-settings-demo-capable">
                <UiBadge :kind="data.auth.demoCapable ? 'rag-amber' : 'rag-green'">
                  {{ data.auth.demoCapable ? 'Demo-capable (local/sandbox)' : 'Locked down' }}
                </UiBadge>
              </dd>
            </div>
            <div class="flex items-center justify-between">
              <dt class="text-carbon-2">Bootstrap admin</dt>
              <dd class="font-mono text-xs text-carbon" data-testid="admin-settings-bootstrap-admin">
                {{ data.auth.bootstrapAdminConfigured ? 'configured' : 'not configured' }}
              </dd>
            </div>
            <div class="flex items-center justify-between">
              <dt class="text-carbon-2">NODE_ENV</dt>
              <dd class="font-mono text-xs text-carbon">{{ data.nodeEnv }}</dd>
            </div>
          </dl>
        </UiCard>

        <UiCard accent="vision" data-testid="admin-settings-entra">
          <UiEyebrow>Entra ID (public)</UiEyebrow>
          <h3 class="text-lg font-bold text-carbon mt-1 mb-4">OIDC provider</h3>
          <dl class="space-y-3 text-sm">
            <div>
              <dt class="text-carbon-2 mb-1">Tenant ID</dt>
              <dd v-if="data.entra.tenantId" class="font-mono text-xs text-carbon break-all">{{ data.entra.tenantId }}</dd>
              <dd v-else class="text-xs text-carbon-3 italic">Not set</dd>
            </div>
            <div>
              <dt class="text-carbon-2 mb-1">Client ID</dt>
              <dd v-if="data.entra.clientId" class="font-mono text-xs text-carbon break-all">{{ data.entra.clientId }}</dd>
              <dd v-else class="text-xs text-carbon-3 italic">Not set</dd>
            </div>
            <div>
              <dt class="text-carbon-2 mb-1">Redirect URI</dt>
              <dd v-if="data.entra.redirectUri" class="font-mono text-xs text-carbon break-all">{{ data.entra.redirectUri }}</dd>
              <dd v-else class="text-xs text-carbon-3 italic">Not set</dd>
            </div>
          </dl>
          <p class="text-[11px] text-carbon-3 mt-4 leading-relaxed italic">
            The client secret is held in Key Vault and never surfaced through this endpoint.
          </p>
        </UiCard>

        <UiCard accent="zeal" data-testid="admin-settings-region">
          <UiEyebrow>Region</UiEyebrow>
          <h3 class="text-lg font-bold text-carbon mt-1 mb-4">Your active region</h3>
          <dl v-if="data.region" class="space-y-3 text-sm">
            <div class="flex items-center justify-between">
              <dt class="text-carbon-2">Code</dt>
              <dd class="font-mono text-xs text-carbon">{{ data.region.code }}</dd>
            </div>
            <div class="flex items-center justify-between">
              <dt class="text-carbon-2">Display name</dt>
              <dd class="text-carbon">{{ data.region.displayName }}</dd>
            </div>
            <div>
              <dt class="text-carbon-2 mb-1">Region ID</dt>
              <dd class="font-mono text-[11px] text-carbon-3 break-all">{{ data.region.id }}</dd>
            </div>
          </dl>
          <p v-else class="text-sm text-carbon-3 italic">No region assigned to this session.</p>
        </UiCard>

        <UiCard accent="vision" data-testid="admin-settings-build">
          <UiEyebrow>Build</UiEyebrow>
          <h3 class="text-lg font-bold text-carbon mt-1 mb-4">Running revision</h3>
          <dl class="space-y-3 text-sm">
            <div>
              <dt class="text-carbon-2 mb-1">Commit SHA</dt>
              <dd
                class="font-mono text-xs break-all"
                :class="data.build.commitSha ? 'text-carbon' : 'text-carbon-3 italic'"
                data-testid="admin-settings-build-commit-sha"
              >{{ data.build.commitSha ?? 'unknown' }}</dd>
            </div>
            <div v-if="shortCommit(data.build.commitSha)">
              <dt class="text-carbon-2 mb-1">Short commit</dt>
              <dd class="font-mono text-xs text-carbon">{{ shortCommit(data.build.commitSha) }}</dd>
            </div>
          </dl>
          <p class="text-[11px] text-carbon-3 mt-4 leading-relaxed italic">
            Commit SHA is baked into the image at build time and may be overridden at deploy time
            via the GIT_COMMIT_SHA env var. <code class="font-mono">unknown</code> means neither path populated a value.
          </p>
        </UiCard>

        <UiCard
          :accent="data.sessionStore.durable && data.sessionStore.reachable ? 'harmony' : 'zeal'"
          data-testid="admin-session-store"
        >
          <UiEyebrow>Session store</UiEyebrow>
          <h3 class="text-lg font-bold text-carbon mt-1 mb-4">Sign-in durability</h3>
          <dl class="space-y-3 text-sm">
            <div>
              <dt class="text-carbon-2 mb-1">Driver</dt>
              <dd class="font-mono text-xs text-carbon" data-testid="admin-session-store-driver">
                {{ data.sessionStore.driver }}
              </dd>
            </div>
            <div>
              <dt class="text-carbon-2 mb-1">Live rows</dt>
              <dd class="text-carbon" data-testid="admin-session-store-rows">
                {{ data.sessionStore.sessions }} session{{ data.sessionStore.sessions === 1 ? '' : 's' }} ·
                {{ data.sessionStore.probes }} boot probe{{ data.sessionStore.probes === 1 ? '' : 's' }}
              </dd>
            </div>
            <div v-if="data.sessionStore.error">
              <dt class="text-carbon-2 mb-1">Error</dt>
              <dd class="text-xs text-rag-red break-all" data-testid="admin-session-store-error">
                {{ data.sessionStore.error }}
              </dd>
            </div>
          </dl>
          <p class="text-[11px] text-carbon-3 mt-4 leading-relaxed italic">
            Checked live on each load: a write and read-back through whatever driver is actually
            mounted, which reaches <code class="font-mono">kv_store</code> only when the Sessions line above
            says the database holds them. An in-memory fallback passes the round trip
            too, which is why it is reported separately rather than as one "healthy". Row counts come
            from <code class="font-mono">kv_store</code>; one boot probe row appears per replica that
            started recently, so this also shows how many replicas are serving.
          </p>
        </UiCard>

        <UiCard
          v-if="Object.keys(data.features).length > 0"
          accent="hunger"
          data-testid="admin-settings-features"
        >
          <UiEyebrow>Features</UiEyebrow>
          <h3 class="text-lg font-bold text-carbon mt-1 mb-4">Feature flags as written</h3>
          <dl class="space-y-2 text-sm">
            <div v-for="(v, k) in data.features" :key="k" class="flex items-center justify-between">
              <dt class="text-carbon-2 font-mono text-xs">{{ k }}</dt>
              <dd><UiBadge :kind="v ? 'rag-green' : 'neutral'">{{ v ? 'on' : 'off' }}</UiBadge></dd>
            </div>
          </dl>
        </UiCard>
      </div>
    </section>
  </div>
</template>
