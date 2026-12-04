<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { deviceParts, healthAlertSentence, partitionHealthAlerts } from '#shared/alerts/admin-health-sentences'
import { ALERT_MENU_PAGES, type AlertListLine, type AlertMenu } from '#shared/alerts/menus'
import { refreshAlertCounts } from '../../composables/useAlertCounts'
import { fmtTimeAgo } from '../../composables/useFormat'
import type { MailPreferences } from '#shared/alerts/mail'

const props = withDefaults(defineProps<{ menu: AlertMenu; hideWhenEmpty?: boolean; kinds?: string[]; variant?: 'default' | 'health' }>(), {
  hideWhenEmpty: false,
  kinds: undefined,
  variant: 'default',
})

const page = computed(() => ALERT_MENU_PAGES[props.menu])
const { data, error, refresh, status } = useLazyFetch<{ title: string; lines: AlertListLine[] }>('/api/v1/me/alerts', {
  key: `alert-list-${props.menu}`,
  query: { menu: props.menu },
  server: false,
  default: () => ({ title: '', lines: [] }),
})
const lines = computed(() => {
  const all = data.value?.lines ?? []
  return props.kinds ? all.filter((l) => props.kinds!.includes(l.kind)) : all
})
const open = computed(() => new Set(lines.value.filter((l) => !l.clearedAt).map((l) => l.countKey)).size)
const visible = computed(() => !props.hideWhenEmpty || lines.value.length > 0 || !!error.value)

const { data: mailPrefs, refresh: refreshMailPrefs } = useLazyFetch<MailPreferences | null>('/api/v1/me/mail-preferences', {
  key: 'mail-prefs',
  server: false,
  default: () => null,
  immediate: false,
})
let prefsRequested = false
watch(
  open,
  (n) => {
    if (n > 0 && !prefsRequested) {
      prefsRequested = true
      void refreshMailPrefs()
    }
  },
  { immediate: true },
)
const showOffer = computed(() => mailPrefs.value?.available === true && !mailPrefs.value.offered && open.value > 0)
async function markOffered() {
  try {
    await $fetch('/api/v1/me/mail-preferences', { method: 'PUT', body: { offered: true } })
  } finally {
    await refreshMailPrefs()
  }
}

const sendingFor = ref<string | null>(null)
const sentNote = ref<string | null>(null)
const lineId = (l: AlertListLine) => `${l.kind}:${l.subjectKey}`

async function onSent(name: string) {
  sendingFor.value = null
  sentNote.value = `Sent to ${name}.`
  await refresh()
}

const health = computed(() => partitionHealthAlerts(lines.value))
const resolvedOpened = ref(false)
function onResolvedToggle(e: Event) {
  if ((e.target as HTMLDetailsElement).open) resolvedOpened.value = true
}

async function reload() {
  await Promise.all([refresh(), refreshAlertCounts()])
}
defineExpose({ reload })
</script>

<template>
  <UiCard v-if="variant === 'health'" class="mb-5" :data-testid="`alert-list-${menu}`">
    <div class="flex items-baseline justify-between gap-3 flex-wrap">
      <UiEyebrow>Open now<template v-if="open > 0"> · {{ open }}</template></UiEyebrow>
      <span v-if="sentNote" class="text-[12px] text-carbon-2" role="status">{{ sentNote }}</span>
    </div>
    <p v-if="showOffer" class="mt-1 text-[13px] text-carbon-2" data-testid="mail-offer">
      Get these by email?
      <NuxtLink to="/account#email" class="font-semibold text-brand-harmony underline underline-offset-2" @click="markOffered">Choose in Settings</NuxtLink>
      <button type="button" class="ml-2 text-carbon-3 underline underline-offset-2" data-testid="mail-offer-dismiss" @click="markOffered">Dismiss</button>
    </p>
    <UiFetchErrorBanner :error="error" label="the open problems" @retry="refresh" />
    <p v-if="(status === 'idle' || status === 'pending') && !lines.length" class="mt-2 text-[13px] text-carbon-3">Loading…</p>
    <template v-else-if="!error">
      <p v-if="open === 0" class="mt-2 text-[14px] font-semibold text-rag-green" :data-testid="`alert-list-${menu}-empty`">
        Nothing needs attention right now.
      </p>
      <section class="mt-3" data-testid="health-open-devices">
        <h3 class="text-[11px] font-bold uppercase tracking-[0.8px] text-carbon-3">Devices</h3>
        <p v-if="!health.devices.length" class="mt-1 text-[13px] text-carbon-3">No device problems.</p>
        <ul v-else class="mt-1 divide-y divide-calm-2">
          <li v-for="l in health.devices" :key="lineId(l)" class="py-2.5" :data-testid="`alert-line-${l.kind}`">
            <div class="flex items-start justify-between gap-3 flex-wrap">
              <div class="min-w-0 text-[13.5px]">
                <NuxtLink v-if="l.href" :to="l.href" class="text-carbon font-semibold hover:text-brand-harmony">{{ healthAlertSentence(l) }}</NuxtLink>
                <span v-else class="text-carbon font-semibold">{{ healthAlertSentence(l) }}</span>
                <div class="mt-0.5 text-[12px] text-carbon-3">Since {{ fmtTimeAgo(l.openedAt) }}</div>
                <div v-if="l.sent.length" class="mt-0.5 text-[12px] text-carbon-3" data-testid="alert-line-sent">
                  Sent to {{ l.sent[0]!.to }}<template v-if="l.sent[0]!.by"> by {{ l.sent[0]!.by }}</template>,
                  {{ fmtTimeAgo(l.sent[0]!.at) }}<template v-if="l.sent.length > 1"> (and {{ l.sent.length - 1 }} more)</template>
                </div>
              </div>
              <UiButton
                v-if="page.sendable && sendingFor !== lineId(l)"
                kind="ghost"
                size="sm"
                :data-testid="`alert-line-send-${l.kind}`"
                @click="sendingFor = lineId(l); sentNote = null"
              >
                Send to {{ deviceParts(l).firstName }}
              </UiButton>
            </div>
            <AlertsSendToPerson
              v-if="sendingFor === lineId(l)"
              :kind="l.kind"
              :subject-key="l.subjectKey"
              :testid="`alert-send-${l.kind}`"
              :preset="l.teammateId ? { id: l.teammateId, name: deviceParts(l).owner, email: String(l.facts.teammate ?? '') } : undefined"
              @sent="onSent"
              @close="sendingFor = null"
            />
          </li>
        </ul>
      </section>
      <section class="mt-3" data-testid="health-open-service">
        <h3 class="text-[11px] font-bold uppercase tracking-[0.8px] text-carbon-3">Service</h3>
        <p v-if="!health.service.length" class="mt-1 text-[13px] text-carbon-3">No open service problems.</p>
        <ul v-else class="mt-1 divide-y divide-calm-2">
          <li v-for="l in health.service" :key="lineId(l)" class="py-2.5" :data-testid="`alert-line-${l.kind}`">
            <div class="flex items-start justify-between gap-3 flex-wrap">
              <div class="min-w-0 text-[13.5px]">
                <NuxtLink v-if="l.href" :to="l.href" class="text-carbon font-semibold hover:text-brand-harmony">{{ healthAlertSentence(l) }}</NuxtLink>
                <span v-else class="text-carbon font-semibold">{{ healthAlertSentence(l) }}</span>
                <div class="mt-0.5 text-[12px] text-carbon-3">
                  Since {{ fmtTimeAgo(l.openedAt) }}<template v-if="l.episodes > 1"> · <span data-testid="alert-line-episodes">{{ l.episodes }} times this week</span></template>
                </div>
                <div v-if="l.sent.length" class="mt-0.5 text-[12px] text-carbon-3" data-testid="alert-line-sent">
                  Sent to {{ l.sent[0]!.to }}<template v-if="l.sent[0]!.by"> by {{ l.sent[0]!.by }}</template>,
                  {{ fmtTimeAgo(l.sent[0]!.at) }}
                </div>
              </div>
              <UiButton
                v-if="page.sendable && sendingFor !== lineId(l)"
                kind="ghost"
                size="sm"
                :data-testid="`alert-line-send-${l.kind}`"
                @click="sendingFor = lineId(l); sentNote = null"
              >
                Send to a person
              </UiButton>
            </div>
            <AlertsSendToPerson
              v-if="sendingFor === lineId(l)"
              :kind="l.kind"
              :subject-key="l.subjectKey"
              :testid="`alert-send-${l.kind}`"
              @sent="onSent"
              @close="sendingFor = null"
            />
          </li>
        </ul>
      </section>
      <details class="mt-3 border-t border-calm-2 pt-2" data-testid="health-resolved" @toggle="onResolvedToggle">
        <summary class="cursor-pointer select-none text-[13px] font-semibold text-carbon-2">
          Resolved this week · {{ health.resolved.length }}
        </summary>
        <template v-if="resolvedOpened">
          <p v-if="!health.resolved.length" class="mt-1 text-[13px] text-carbon-3">Nothing was resolved this week.</p>
          <ul v-else class="mt-1 divide-y divide-calm-2">
            <li v-for="l in health.resolved" :key="lineId(l)" class="py-1.5 text-[13px] text-carbon-2" data-testid="alert-line-resolved">
              {{ healthAlertSentence(l) }}
              <span class="text-carbon-3">· healthy again {{ fmtTimeAgo(l.clearedAt!) }}</span>
            </li>
          </ul>
        </template>
      </details>
    </template>
  </UiCard>
  <UiCard v-else-if="visible" class="mb-4" :data-testid="`alert-list-${menu}`">
    <div class="flex items-baseline justify-between gap-3 flex-wrap">
      <UiEyebrow>{{ page.title }}<template v-if="open > 0"> · {{ open }}</template></UiEyebrow>
      <span v-if="sentNote" class="text-[12px] text-carbon-2" role="status">{{ sentNote }}</span>
    </div>
    <p v-if="showOffer" class="mt-1 text-[13px] text-carbon-2" data-testid="mail-offer">
      Get these by email?
      <NuxtLink to="/account#email" class="font-semibold text-brand-harmony underline underline-offset-2" @click="markOffered">Choose in Settings</NuxtLink>
      <button type="button" class="ml-2 text-carbon-3 underline underline-offset-2" data-testid="mail-offer-dismiss" @click="markOffered">Dismiss</button>
    </p>
    <UiFetchErrorBanner :error="error" :label="page.title.toLowerCase()" @retry="refresh" />
    <p v-if="(status === 'idle' || status === 'pending') && !lines.length" class="mt-2 text-[13px] text-carbon-3">Loading…</p>
    <p
      v-else-if="!error && !lines.length"
      class="mt-2 text-[13px] text-carbon-3"
      :data-testid="`alert-list-${menu}-empty`"
    >
      {{ page.empty }}
    </p>
    <ul v-else class="mt-2 divide-y divide-calm-2">
      <li
        v-for="l in lines"
        :key="lineId(l)"
        class="py-2.5"
        :data-testid="`alert-line-${l.kind}`"
      >
        <div class="flex items-start justify-between gap-3 flex-wrap">
          <div class="min-w-0 text-[13.5px]">
            <span class="text-[11px] font-bold uppercase tracking-[0.8px] text-carbon-3 mr-2">{{ l.label }}</span>
            <NuxtLink v-if="l.href" :to="l.href" class="text-carbon font-semibold hover:text-brand-harmony">{{ l.line }}</NuxtLink>
            <span v-else class="text-carbon font-semibold">{{ l.line }}</span>
            <div class="mt-0.5 text-[12px] text-carbon-3">
              <template v-if="l.clearedAt">
                <span class="text-rag-green font-semibold" :data-testid="`alert-line-healthy`">Healthy now</span>,
                since {{ fmtTimeAgo(l.clearedAt) }}
              </template>
              <template v-else>Since {{ fmtTimeAgo(l.openedAt) }}</template>
              <template v-if="page.history && l.episodes > 1">
                · <span :data-testid="`alert-line-episodes`">{{ l.episodes }} times this week</span>
              </template>
            </div>
            <div v-if="l.sent.length" class="mt-0.5 text-[12px] text-carbon-3" :data-testid="`alert-line-sent`">
              Sent to {{ l.sent[0]!.to }}<template v-if="l.sent[0]!.by"> by {{ l.sent[0]!.by }}</template>,
              {{ fmtTimeAgo(l.sent[0]!.at) }}<template v-if="l.sent.length > 1"> (and {{ l.sent.length - 1 }} more)</template>
            </div>
          </div>
          <UiButton
            v-if="page.sendable && sendingFor !== lineId(l)"
            kind="ghost"
            size="sm"
            :data-testid="`alert-line-send-${l.kind}`"
            @click="sendingFor = lineId(l); sentNote = null"
          >
            Send to a person
          </UiButton>
        </div>
        <AlertsSendToPerson
          v-if="sendingFor === lineId(l)"
          :kind="l.kind"
          :subject-key="l.subjectKey"
          :testid="`alert-send-${l.kind}`"
          @sent="onSent"
          @close="sendingFor = null"
        />
      </li>
    </ul>
  </UiCard>
</template>
