<script setup lang="ts">
import { computed } from 'vue'
import { fmtUsd } from '../../composables/useFormat'
import type { CopilotEngagement } from '#shared/usage/by-tool'

const props = defineProps<{ copilot: CopilotEngagement }>()

const LANG_COLOURS = ['bg-brand-vision', 'bg-brand-harmony', 'bg-brand-zeal', 'bg-calm-2']
const copilotLanguages = computed(() =>
  (props.copilot.languages ?? []).map((l, i) => ({
    ...l,
    colour: LANG_COLOURS[i % LANG_COLOURS.length],
  })),
)
const HARNESS_COLOURS = ['bg-brand-zeal', 'bg-calm-2']
const copilotHarnesses = computed(() =>
  (props.copilot.harnesses ?? []).map((h, i) => ({
    ...h,
    colour: HARNESS_COLOURS[i % HARNESS_COLOURS.length],
  })),
)
const copilotHasDetail = computed(() => {
  const c = props.copilot
  return (
    c.interactions != null ||
    (c.locKept != null && c.locSuggested != null) ||
    (c.locDeleted != null && c.locSuggestedToDelete != null) ||
    copilotLanguages.value.length > 0 ||
    copilotHarnesses.value.length > 0 ||
    c.ideActivityExcluded ||
    (c.surfaces?.items.length ?? 0) > 0
  )
})
const copilotNoSuggestions = computed(() => {
  const c = props.copilot
  return c.locSuggested === 0 && (c.locSuggestedToDelete == null || c.locSuggestedToDelete === 0)
})
function fmtLines(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}
</script>

<template>
        <div data-testid="engagement-copilot">
          <UiEyebrow>Copilot: what you got for it</UiEyebrow>
          <template v-if="copilotHasDetail">
            <p class="text-sm text-carbon-2 mt-2" data-testid="engagement-copilot-lede">
              <template v-if="copilot.interactions != null">{{ copilot.interactions }} {{ copilot.interactions === 1 ? 'interaction' : 'interactions' }}</template>
              <template v-if="copilotNoSuggestions">
                <template v-if="copilot.interactions != null"> · </template>
                No code suggestions were recorded in this period
              </template>
              <template v-else-if="copilot.locKept != null && copilot.locSuggested != null">
                <template v-if="copilot.interactions != null"> · </template>
                <b>{{ fmtLines(copilot.locKept) }} lines kept</b> of
                {{ fmtLines(copilot.locSuggested) }} suggested<template v-if="copilot.keptPct != null"> ({{ Math.round(copilot.keptPct) }}%)</template>
              </template>
            </p>
            <p
              v-if="!copilotNoSuggestions && copilot.locDeleted != null && copilot.locSuggestedToDelete != null"
              class="text-[11px] text-carbon-3 mt-1"
              data-testid="engagement-copilot-deleted"
            >
              {{ fmtLines(copilot.locDeleted) }} lines deleted of
              {{ fmtLines(copilot.locSuggestedToDelete) }} suggested deletions
            </p>
            <template v-if="copilotHarnesses.length">
              <div class="flex items-center gap-2 mt-3">
                <span class="text-[10px] font-bold uppercase tracking-wide text-carbon-3 w-[64px]">Harness</span>
                <span class="flex-1 flex h-[12px] rounded overflow-hidden" data-testid="engagement-copilot-harness-bar">
                  <span
                    v-for="h in copilotHarnesses"
                    :key="h.harness"
                    :class="h.colour"
                    :style="{ width: `${h.sharePct}%` }"
                    :title="`${h.harness} ${Math.round(h.sharePct)}% of requests`"
                  />
                </span>
                <span class="text-[10px] text-carbon-3 whitespace-nowrap">by requests</span>
              </div>
              <div
                class="flex flex-wrap gap-x-4 gap-y-1 mt-1.5 ml-[72px] text-[11px] text-carbon-2"
                data-testid="engagement-copilot-harness-legend"
              >
                <span v-for="h in copilotHarnesses" :key="h.harness">
                  <span class="inline-block w-2 h-2 rounded-full align-middle mr-1" :class="h.colour" />
                  {{ h.harness }} {{ Math.round(h.sharePct) }}%
                </span>
              </div>
            </template>
            <p
              v-if="copilot.ideActivityExcluded"
              class="text-[11px] text-carbon-3 mt-1"
              :class="copilotHarnesses.length ? 'ml-[72px]' : 'mt-3'"
              data-testid="engagement-copilot-harness-ide-note"
            >
              IDE activity reported on a different measure
            </p>
            <p
              v-if="copilot.surfaces?.mode === 'money'"
              class="text-[11px] text-carbon-2 mt-3"
              data-testid="engagement-copilot-surfaces"
            >
              <span class="text-[10px] font-bold uppercase tracking-wide text-carbon-3 mr-2">Where it was spent</span>
              <span v-for="(s, i) in copilot.surfaces.items" :key="s.surface" :data-testid="`engagement-copilot-surface-${s.surface}`">
                <template v-if="i > 0"> · </template>{{ s.label }} {{ fmtUsd(s.usd) }}
              </span>
            </p>
            <p
              v-else-if="copilot.surfaces?.mode === 'labels'"
              class="text-[11px] text-carbon-2 mt-3"
              data-testid="engagement-copilot-surfaces"
            >
              <span class="text-[10px] font-bold uppercase tracking-wide text-carbon-3 mr-2">Used</span>
              {{ copilot.surfaces.items.map((s) => s.label).join(', ') }}
              <span class="text-carbon-3">(GitHub prices the person, not each surface)</span>
            </p>
            <template v-if="copilotLanguages.length">
              <div class="flex items-center gap-2 mt-3">
                <span class="text-[10px] font-bold uppercase tracking-wide text-carbon-3 w-[64px]">Languages</span>
                <span class="flex-1 flex h-[12px] rounded overflow-hidden">
                  <span
                    v-for="l in copilotLanguages"
                    :key="l.language"
                    :class="l.colour"
                    :style="{ width: `${l.sharePct}%` }"
                    :title="l.language"
                  />
                </span>
              </div>
              <div class="flex flex-wrap gap-x-4 gap-y-1 mt-1.5 ml-[72px] text-[11px] text-carbon-2">
                <span v-for="l in copilotLanguages" :key="l.language">
                  <span class="inline-block w-2 h-2 rounded-full align-middle mr-1" :class="l.colour" />
                  {{ l.language }} {{ Math.round(l.sharePct) }}%
                </span>
              </div>
            </template>
          </template>
          <p
            v-else
            class="text-xs text-carbon-3 italic py-6 text-center"
            data-testid="engagement-copilot-nodetail"
          >
            No Copilot engagement detail in this window.
          </p>
        </div>
</template>
