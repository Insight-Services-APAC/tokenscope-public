<script setup lang="ts">
import { computed, ref } from 'vue'
import { useAdminAccess } from '../../composables/useAdminAccess'
import { adminMailErrorText, mailMissingLabel } from '../../composables/useAdminMailError'
import { fmtTimeAgo } from '../../composables/useFormat'
import { mailStopReasonText, type MailStopReason } from '#shared/alerts/mail'

interface MailDiag {
  status: 'not-configured' | 'not-supported' | 'incomplete' | 'configured' | 'vault-unreachable'
  route: string | null
  missing: string[]
  relay: { host: string; port: number; tls: 'starttls' | 'implicit' } | null
  schedule: { summaryHourUtc: number; weeklyDay: string } | null
  lastRun: {
    at: string | null
    status: string
    people: number | null
    queued: number
    sent: number | null
    failed: number | null
    heldByCap: number | null
    heldByDailyLimit?: number | null
    deferred: number | null
    setAside?: number | null
    peopleSkipped?: number | null
    expired: number | null
    stoppedBy: { reason: MailStopReason; detail: string; route: 'acs' | 'smtp' } | null
  } | null
}

const props = withDefaults(defineProps<{ part?: 'all' | 'status' | 'support' }>(), { part: 'all' })

const { data, error, refresh } = useLazyFetch<MailDiag | null>('/api/v1/admin/diagnostics/mail', {
  server: false,
  default: () => null,
  immediate: props.part !== 'support',
})

interface WriterCheck {
  state: 'not-configured' | 'ok' | 'too-broad' | 'error'
  checks: { check: string; ok: boolean; detail: string }[]
}
const { isPlatform } = useAdminAccess()
const writer = ref<WriterCheck | null>(null)
const writerBusy = ref(false)
const writerError = ref<string | null>(null)
async function checkWriter() {
  writerBusy.value = true
  writerError.value = null
  writer.value = null
  try {
    writer.value = await $fetch<WriterCheck>('/api/v1/admin/diagnostics/secret-writer', { method: 'POST' })
  } catch (e) {
    writer.value = null
    writerError.value = adminMailErrorText(e, 'The check could not run')
  } finally {
    writerBusy.value = false
  }
}
const writerLine = computed(() => {
  const w = writer.value
  if (!w) return null
  if (w.state === 'not-configured') return 'Secret writer: not configured. Secrets are set at deploy only.'
  if (w.state === 'ok') return 'Secret writer: checked. It cannot read secrets or write any name off the list.'
  if (w.state === 'too-broad') return 'Secret writer: too much access. It can read a secret or write a name off the list.'
  return 'Secret writer: the check could not run.'
})
const writerBad = computed(() => writer.value?.state === 'too-broad' || writer.value?.state === 'error')

const line = computed(() => {
  const d = data.value
  if (!d) return null
  if (d.status === 'not-configured') return 'Mail: not configured. Nobody is offered email and nothing is sent.'
  if (d.status === 'not-supported') return `Mail: the route "${d.route}" is not supported by this version. Nothing is sent.`
  if (d.status === 'vault-unreachable') return 'Mail: the secret store could not be reached, so mail status is unknown. Nothing is sent until it can be.'
  if (d.status === 'incomplete') return `Mail: not ready, these settings are missing: ${d.missing.map(mailMissingLabel).join(', ')}. Nothing is sent.`
  const hh = String(d.schedule!.summaryHourUtc).padStart(2, '0')
  const via = d.relay
    ? ` through the relay ${d.relay.host}:${d.relay.port} (${d.relay.tls === 'implicit' ? 'TLS' : 'STARTTLS'})`
    : d.route === 'acs'
      ? ' through Communication Services'
      : ''
  return `Mail: configured${via}. Summaries go out at ${hh}:00 UTC (weekly on ${d.schedule!.weeklyDay.charAt(0).toUpperCase()}${d.schedule!.weeklyDay.slice(1)}).`
})
const run = computed(() => {
  const r = data.value?.lastRun
  if (!r || data.value?.status !== 'configured') return null
  const parts = [`${r.people ?? '?'} people opted in`, `${r.queued} queued`, `${r.sent ?? '?'} sent`]
  if (r.failed) parts.push(`${r.failed} could not be sent`)
  if (r.heldByCap) parts.push(`${r.heldByCap} held by the five-a-day limit`)
  if (r.heldByDailyLimit) parts.push(`${r.heldByDailyLimit} held by the daily limit`)
  if (r.deferred) parts.push(`${r.deferred} waiting for the next run`)
  if (r.setAside) parts.push(`${r.setAside} waiting an hour before the next try`)
  if (r.peopleSkipped) parts.push(`mail for ${r.peopleSkipped} ${r.peopleSkipped === 1 ? 'person' : 'people'} could not be written`)
  if (r.expired) parts.push(`${r.expired} dropped after waiting two days`)
  return `Last run ${r.at ? fmtTimeAgo(r.at) : 'not finished'}: ${parts.join(', ')}.`
})
const stop = computed(() => {
  const d = data.value
  const s = d?.lastRun?.stoppedBy
  if (!s || d?.status !== 'configured') return null
  const relay = s.route === 'smtp' ? d.relay : null
  return `Sending stopped: ${mailStopReasonText(s.reason, s.route, relay)}${s.detail ? ` (${s.detail})` : ''}`
})
</script>

<template>
  <div :class="part === 'all' ? 'mb-4 text-sm text-carbon-2' : 'text-sm text-carbon-2'" :data-testid="part === 'support' ? 'diag-mail-support' : 'diag-mail'">
    <template v-if="part !== 'support'">
    <UiFetchErrorBanner :error="error" label="the mail status" @retry="refresh" />
    <p v-if="!data && !error" class="h-5 w-80 max-w-full rounded bg-calm-1 animate-pulse" aria-hidden="true" />
    <template v-else-if="line">
      <p data-testid="diag-mail-status">{{ line }}</p>
      <p v-if="run" class="text-[12px] text-carbon-3" data-testid="diag-mail-run">{{ run }}</p>
      <p v-if="stop" class="text-[12px] font-semibold text-brand-hunger" role="status" data-testid="diag-mail-stopped">{{ stop }}</p>
    </template>
    </template>
    <div v-if="isPlatform && part !== 'status'" :class="part === 'all' ? 'mt-2' : ''" data-testid="diag-secret-writer-box">
      <p v-if="part === 'support'" class="mb-1 text-[12px] text-carbon-3">
        Secrets set from the Settings page are saved by a separate account. This checks it cannot read a secret back or write a name that is not on the allowed list.
      </p>
      <UiButton size="sm" :disabled="writerBusy" data-testid="diag-secret-writer-run" @click="checkWriter">{{ writerBusy ? 'Checking' : 'Check the secret writer' }}</UiButton>
      <p class="text-[11px] text-carbon-3 mt-1">Each check tries one write the writer should be refused.</p>
      <p v-if="writerError" role="alert" class="text-[12px] text-rag-red mt-1" data-testid="diag-secret-writer-error">{{ writerError }}</p>
      <p v-if="writerLine" role="status" class="text-[12px] mt-1" :class="writerBad ? 'font-semibold text-brand-hunger' : 'text-carbon-3'" data-testid="diag-secret-writer">
        {{ writerLine }}
        <template v-if="writer && writer.state !== 'not-configured'">
          <span v-for="c in writer.checks" :key="c.check" class="block" data-testid="diag-secret-writer-check">{{ c.ok ? 'Pass' : 'Fail' }}: {{ c.check }}{{ c.detail ? ` (${c.detail})` : '' }}</span>
        </template>
      </p>
    </div>
  </div>
</template>
