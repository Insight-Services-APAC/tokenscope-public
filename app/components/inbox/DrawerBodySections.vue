<script setup lang="ts">
import { computed } from 'vue'
import { drawerCopy } from './drawer-copy'
import { useViewerZone } from '../../composables/useViewerZone'

const props = defineProps<{
  category: string
  body: Record<string, unknown>
  deviceName?: string | null
  closed?: boolean
}>()

const { timeZone: viewerZone } = useViewerZone()

const copy = computed(() =>
  drawerCopy({ category: props.category, body: props.body, target_device_name: props.deviceName ?? null }, viewerZone.value),
)
</script>

<template>
  <section v-if="copy" class="space-y-5" data-testid="drawer-sections">
    <div v-for="s in copy.sections.filter((x) => !closed || x.heading !== 'What to do')" :key="s.heading">
      <h3 class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 mb-2">
        {{ s.heading }}
      </h3>
      <p v-if="s.text" class="text-sm text-carbon-2 leading-relaxed">{{ s.text }}</p>
      <ol v-if="s.steps" class="text-sm text-carbon-2 leading-relaxed space-y-2 list-none p-0">
        <li v-for="step in s.steps" :key="step.text">
          {{ step.text }}
          <code v-if="step.code" class="text-[12px] bg-calm-2 rounded px-1.5 py-0.5 font-mono">{{ step.code }}</code>
          <template v-if="step.after"> {{ step.after }}</template>
        </li>
      </ol>
    </div>
    <div v-if="copy.detail">
      <h3 class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 mb-2">
        Details from the check
      </h3>
      <p class="text-xs text-carbon-2 leading-relaxed whitespace-pre-line" data-testid="drawer-detail">{{ copy.detail }}</p>
    </div>
    <NuxtLink
      v-if="copy.link"
      :to="copy.link.to"
      class="inline-block text-sm font-semibold text-brand-harmony underline underline-offset-2"
      data-testid="drawer-body-link"
    >
      {{ copy.link.label }}
    </NuxtLink>
    <p v-if="copy.footnote" class="text-xs text-carbon-3 leading-relaxed" data-testid="drawer-footnote">
      {{ copy.footnote }}
    </p>
  </section>
</template>
