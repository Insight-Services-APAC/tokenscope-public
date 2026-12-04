<script setup lang="ts">
import { computed } from 'vue'
import { HELP_TERMS, HELP_WHAT_HAPPENS } from '#shared/help/using-tokenscope'
import { HELP_ALERTS_INTRO, HELP_ALERT_COUNTS, HELP_ALERT_INBOX } from '#shared/help/alerts'
import { previewHelpTerms } from '#shared/help/preview-terms'

const { data: capabilities } = useFetch<{ features?: string[] } | null>('/api/v1/me/capabilities', {
  key: 'me-capabilities',
  default: () => null,
})
const terms = computed(() => [...HELP_TERMS, ...previewHelpTerms(capabilities.value?.features ?? [])])
</script>

<template>
  <div class="max-w-[1000px] mx-auto px-10 py-8 pb-20" data-testid="help-page">
    <UiPageHead
      eyebrow="Guide"
      title="How TokenScope works"
      sub="What the words mean, and what happens when."
    />

    <section aria-labelledby="h-words" class="mb-10">
      <h2 id="h-words" class="text-lg font-bold text-carbon mb-3">The words</h2>
      <dl class="grid gap-3">
        <div
          v-for="t in terms"
          :id="t.id"
          :key="t.id"
          class="p-4 rounded-lg border border-calm-2 scroll-mt-24"
          :data-testid="`help-term-${t.id}`"
        >
          <dt class="text-sm font-bold text-carbon mb-1">{{ t.term }}</dt>
          <dd class="text-sm text-carbon-2 leading-relaxed m-0">
            <p v-for="(b, i) in t.body" :key="i" :class="i > 0 ? 'mt-2' : ''">{{ b }}</p>
          </dd>
        </div>
      </dl>
    </section>

    <section aria-labelledby="h-what-happens">
      <h2 id="h-what-happens" class="text-lg font-bold text-carbon mb-3">What happens when</h2>
      <dl class="grid gap-3">
        <div
          v-for="t in HELP_WHAT_HAPPENS"
          :id="t.id"
          :key="t.id"
          class="p-4 rounded-lg border border-calm-2 scroll-mt-24"
          :data-testid="`help-when-${t.id}`"
        >
          <dt class="text-sm font-bold text-carbon mb-1">{{ t.term }}</dt>
          <dd class="text-sm text-carbon-2 leading-relaxed m-0">
            <p v-for="(b, i) in t.body" :key="i" :class="i > 0 ? 'mt-2' : ''">{{ b }}</p>
          </dd>
        </div>
      </dl>
    </section>

    <section aria-labelledby="h-alerts" class="mt-10" data-testid="help-alerts">
      <h2 id="h-alerts" class="text-lg font-bold text-carbon mb-3">Alerts</h2>
      <p v-for="(b, i) in HELP_ALERTS_INTRO" :key="i" class="text-sm text-carbon-2 leading-relaxed mb-2">{{ b }}</p>
      <h3 id="h-alerts-counts" class="mt-5 mb-2 text-sm font-bold text-carbon">Counts on the pages</h3>
      <dl class="grid gap-3">
        <div v-for="t in HELP_ALERT_COUNTS" :id="t.id" :key="t.id" class="p-4 rounded-lg border border-calm-2 scroll-mt-24">
          <dt class="text-sm font-bold text-carbon mb-1">{{ t.term }}</dt>
          <dd class="text-sm text-carbon-2 leading-relaxed m-0">
            <p v-for="(b, i) in t.body" :key="i" :class="i > 0 ? 'mt-2' : ''">{{ b }}</p>
          </dd>
        </div>
      </dl>
      <h3 id="h-alerts-inbox" class="mt-5 mb-2 text-sm font-bold text-carbon">In your inbox</h3>
      <dl class="grid gap-3">
        <div v-for="t in HELP_ALERT_INBOX" :id="t.id" :key="t.id" class="p-4 rounded-lg border border-calm-2 scroll-mt-24">
          <dt class="text-sm font-bold text-carbon mb-1">{{ t.term }}</dt>
          <dd class="text-sm text-carbon-2 leading-relaxed m-0">
            <p v-for="(b, i) in t.body" :key="i" :class="i > 0 ? 'mt-2' : ''">{{ b }}</p>
          </dd>
        </div>
      </dl>
    </section>
  </div>
</template>
