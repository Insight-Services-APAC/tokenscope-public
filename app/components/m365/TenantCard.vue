<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import UiCard from '../ui/Card.vue'
import UiButton from '../ui/Button.vue'
import UiBadge from '../ui/Badge.vue'
import PreviewBadge from './PreviewBadge.vue'
import { useM365 } from '../../composables/useM365'
import { apiErrorDetail } from '../../composables/useApiError'
import { fmtInstant } from '../../composables/useFormat'
import { useViewerZone } from '../../composables/useViewerZone'
import type { M365TenantBody, M365ReadState } from './types'

const TENANT_URL: string = '/api/v1/m365/tenant'
const { data, absent, ready, failed, refresh } = useM365<M365TenantBody>(TENANT_URL)
const { timeZone } = useViewerZone()

const tenantId = ref('')
watch(
  () => data.value?.signInTenantId,
  (id) => {
    if (id && !tenantId.value) tenantId.value = id
  },
  { immediate: true },
)
const displayName = ref('')
const busy = ref<string | null>(null)
const message = ref<{ kind: 'ok' | 'error'; text: string } | null>(null)
const confirmDisconnect = ref(false)
const backfillFrom = ref('')
const backfillTo = ref('')
const copied = ref(false)

const tenant = computed(() => data.value?.tenant ?? null)
const missing = computed(() => (data.value?.reads ?? []).filter((r) => r.permission === 'missing'))
const maxDay = computed(() => (data.value ? addDays(data.value.today, -1) : ''))
const minDay = computed(() => (data.value ? addDays(data.value.today, -396) : ''))

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

async function act(name: string, run: () => Promise<unknown>, ok: string) {
  busy.value = name
  message.value = null
  try {
    await run()
    message.value = { kind: 'ok', text: ok }
    await refresh()
  } catch (e) {
    message.value = { kind: 'error', text: apiErrorDetail(e, 'That did not work. Try again.') }
  } finally {
    busy.value = null
  }
}

const connect = () =>
  act(
    'connect',
    () => $fetch<unknown>(TENANT_URL, { method: 'POST', body: { tenantId: tenantId.value.trim(), ...(displayName.value.trim() ? { displayName: displayName.value.trim() } : {}) } }),
    'Connected. Check the permissions next.',
  )
const verify = () => act('verify', () => $fetch<unknown>(`${TENANT_URL}/verify`, { method: 'POST' }), 'Permissions checked.')
const backfill = () =>
  act('backfill', () => $fetch<unknown>(`${TENANT_URL}/backfill`, { method: 'POST', body: { from: backfillFrom.value, to: backfillTo.value } }), 'Backfill requested. The hourly pull reads it, newest days first.')
const disconnect = () =>
  act(
    'disconnect',
    async () => {
      await $fetch<unknown>(TENANT_URL, { method: 'DELETE' })
      confirmDisconnect.value = false
    },
    'Disconnected. Stored figures are kept and come back if you connect again.',
  )

async function copyRequest() {
  if (!data.value) return
  try {
    await navigator.clipboard.writeText(data.value.itRequest)
    copied.value = true
  } catch {
    message.value = { kind: 'error', text: 'Copy failed: select the text below and copy it.' }
  }
}

const permissionLabel: Record<M365ReadState['permission'], string> = { granted: 'granted', missing: 'missing', error: 'could not check', unknown: 'not checked' }
const permissionKind = (p: M365ReadState['permission']) => (p === 'granted' ? 'rag-green' : p === 'missing' ? 'rag-red' : p === 'error' ? 'rag-amber' : 'neutral')
</script>

<template>
  <UiCard v-if="!absent && (ready || failed)" accent="zeal" class="mb-6" data-testid="m365-tenant-card">
    <div class="flex items-center gap-2 mb-1">
      <h3 class="text-base font-bold text-carbon">Microsoft 365 tenant</h3>
      <PreviewBadge />
    </div>
    <p class="text-xs text-carbon-3 mb-4">
      Reads Microsoft 365 Copilot credits, the prepaid balance and Copilot seat use with the sign-in app registration. Read-only: TokenScope changes nothing in Microsoft 365.
    </p>

    <p v-if="failed" class="text-sm text-rag-red" role="alert">The Microsoft 365 connection could not be read. Reload the page to try again.</p>

    <template v-else-if="data && !tenant">
      <form class="grid gap-3 max-w-lg" data-testid="m365-connect-form" @submit.prevent="connect">
        <label class="text-sm font-semibold text-carbon" for="m365-tenant-id">Directory (tenant) id</label>
        <input id="m365-tenant-id" v-model="tenantId" required class="rounded-md border border-calm px-3 py-2 text-sm font-mono" autocomplete="off" :placeholder="'00000000-0000-0000-0000-000000000000'" aria-describedby="m365-tenant-hint">
        <p id="m365-tenant-hint" class="text-xs text-carbon-3">
          <template v-if="data.signInTenantId">The tenant people sign in from: {{ data.signInTenantId }}.</template>
          <template v-else>The tenant people sign in to TokenScope from.</template>
        </p>
        <label class="text-sm font-semibold text-carbon" for="m365-tenant-name">Display name (optional)</label>
        <input id="m365-tenant-name" v-model="displayName" maxlength="120" class="rounded-md border border-calm px-3 py-2 text-sm">
        <div><UiButton kind="primary" size="sm" type="submit" :disabled="busy !== null" data-testid="m365-connect">Connect</UiButton></div>
      </form>
    </template>

    <template v-else-if="data && tenant">
      <p class="text-sm text-carbon mb-3">
        Connected: <span class="font-semibold">{{ tenant.displayName ?? tenant.tenantId }}</span>
        <span class="font-mono text-xs text-carbon-3"> {{ tenant.tenantId }}</span>
        <span class="text-xs text-carbon-3"> since {{ fmtInstant(tenant.connectedAt, timeZone) }}</span>
      </p>

      <table class="w-full text-sm mb-3" data-testid="m365-permissions">
        <caption class="sr-only">Microsoft 365 reads and their permissions</caption>
        <thead>
          <tr class="text-left text-[11px] uppercase tracking-wide text-carbon-3">
            <th scope="col" class="py-1 pr-3">Read</th>
            <th scope="col" class="py-1 pr-3">Permission</th>
            <th scope="col" class="py-1 pr-3">Status</th>
            <th scope="col" class="py-1">Last good read</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in data.reads" :key="r.read" class="border-t border-calm-2" :data-testid="`m365-read-${r.read}`">
            <td class="py-1.5 pr-3">{{ r.gives }}</td>
            <td class="py-1.5 pr-3 font-mono text-xs">{{ r.permissionName }}</td>
            <td class="py-1.5 pr-3">
              <UiBadge :kind="permissionKind(r.permission)">{{ permissionLabel[r.permission] }}</UiBadge>
              <span v-if="r.stale" class="block text-xs text-rag-red mt-0.5">Microsoft changed this report; its figures are the last good ones.</span>
              <span v-else-if="r.retryAfter" class="block text-xs text-carbon-3 mt-0.5">Microsoft asked us to wait until {{ fmtInstant(r.retryAfter, timeZone) }}.</span>
            </td>
            <td class="py-1.5 text-xs text-carbon-3">{{ fmtInstant(r.lastGoodAt, timeZone) }}</td>
          </tr>
        </tbody>
      </table>

      <div v-if="missing.length" class="rounded-md border border-rag-amber/40 bg-rag-amber/10 px-3 py-2 mb-3 text-sm" data-testid="m365-it-request">
        <p class="font-semibold mb-1">Ask IT to grant admin consent for: {{ [...new Set(missing.map((m) => m.permissionName))].join(', ') }}</p>
        <pre class="whitespace-pre-wrap text-xs font-mono bg-white/60 rounded p-2 mb-2">{{ data.itRequest }}</pre>
        <UiButton size="sm" data-testid="m365-copy-it-request" @click="copyRequest">{{ copied ? 'Copied' : 'Copy request for IT' }}</UiButton>
      </div>

      <div class="flex flex-wrap items-end gap-3 mb-3">
        <UiButton size="sm" :disabled="busy !== null" data-testid="m365-verify" @click="verify">Check permissions</UiButton>
        <form class="flex flex-wrap items-end gap-2" data-testid="m365-backfill-form" @submit.prevent="backfill">
          <label class="text-xs text-carbon-3">From <input v-model="backfillFrom" type="date" required :min="minDay" :max="maxDay" class="block rounded-md border border-calm px-2 py-1 text-sm"></label>
          <label class="text-xs text-carbon-3">To <input v-model="backfillTo" type="date" required :min="minDay" :max="maxDay" class="block rounded-md border border-calm px-2 py-1 text-sm"></label>
          <UiButton size="sm" type="submit" :disabled="busy !== null" data-testid="m365-backfill">Backfill</UiButton>
        </form>
        <span v-if="tenant.backfill" class="text-xs text-carbon-3" data-testid="m365-backfill-pending">Backfill waiting: {{ tenant.backfill.from }} to {{ tenant.backfill.to }}</span>
      </div>

      <div v-if="!confirmDisconnect"><UiButton size="sm" kind="ghost" data-testid="m365-disconnect" @click="confirmDisconnect = true">Disconnect</UiButton></div>
      <div v-else class="flex flex-wrap items-center gap-2 text-sm" role="group" aria-label="Confirm disconnect">
        <span>Microsoft 365 Copilot credits leave every total and report until you reconnect. Stored figures are kept.</span>
        <UiButton size="sm" kind="primary" :disabled="busy !== null" data-testid="m365-disconnect-confirm" @click="disconnect">Disconnect</UiButton>
        <UiButton size="sm" kind="ghost" @click="confirmDisconnect = false">Cancel</UiButton>
      </div>
    </template>

    <p v-if="message" :class="message.kind === 'ok' ? 'text-brand-harmony' : 'text-rag-red'" class="text-xs mt-3" role="status" data-testid="m365-tenant-message">{{ message.text }}</p>
  </UiCard>
</template>
