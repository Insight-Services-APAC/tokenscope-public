<script setup lang="ts">
import { computed } from 'vue'
import InfoDot from '../ui/InfoDot.vue'
import { clientMeta, fmtUsd } from '../../composables/useFormat'
import type { ClaudeEngagement, ContextResidencyDetail } from '#shared/usage/by-tool'

const props = defineProps<{ claude: ClaudeEngagement; residency: ContextResidencyDetail | null; noShares?: boolean }>()

const SURFACE_COLOURS = ['bg-brand-hunger', 'bg-lane-claude-ai', 'bg-brand-zeal', 'bg-calm-2']
const claudeSurfaces = computed(() => {
  const c = props.claude
  const total = c.surfaces.reduce((a, s) => a + Number(s.usd), 0)
  if (total <= 0) return []
  return c.surfaces.map((s, i) => ({
    tool: s.tool,
    usd: s.usd,
    pct: (Number(s.usd) / total) * 100,
    colour: SURFACE_COLOURS[i % SURFACE_COLOURS.length],
  }))
})

const RESIDENCY_COLOURS = ['bg-brand-harmony', 'bg-rag-amber', 'bg-brand-zeal', 'bg-calm-2']
const residencySegments = computed(() => {
  const r = props.residency
  if (!r || r.totalUsd === null || r.totalUsd <= 0) return []
  const total = r.totalUsd
  return r.segments.map((s, i) => ({
    ...s,
    pct: (s.costUsd / total) * 100,
    colour: RESIDENCY_COLOURS[i % RESIDENCY_COLOURS.length],
  }))
})
const residencyRemainderPct = computed(() => {
  const r = props.residency
  if (!r?.remainder || r.totalUsd === null || r.totalUsd <= 0) return 0
  return (r.remainder.costUsd / r.totalUsd) * 100
})
const residencyPremium = computed(() => {
  const segs = residencySegments.value
  if (segs.length < 2) return null
  const usd = segs.slice(1).reduce((a, s) => a + s.costUsd, 0)
  const pct = segs.slice(1).reduce((a, s) => a + s.pct, 0)
  return { usd, pct, bands: segs.slice(1).map((s) => s.band).join(' + ') }
})
// why(invariant): the card shows only when it has something to say: a band split, or why part of it is missing.
const showResidency = computed(() => {
  const r = props.residency
  return !!r && ((r.totalUsd ?? 0) > 0 || !!r.detailNote || !!r.remainder)
})
</script>

<template>
  <div class="space-y-4">
        <div data-testid="engagement-claude">
          <UiEyebrow>Claude: what the spend was</UiEyebrow>
            <p class="text-sm text-carbon-2 mt-2" data-testid="engagement-claude-lede">
              <template v-if="claude.sessions > 0">
                {{ claude.sessions }} session{{ claude.sessions === 1 ? '' : 's' }} ·
                {{ claude.active_days }} active day{{ claude.active_days === 1 ? '' : 's' }} ·
                <template v-if="claude.web_searches === null">web searches not kept</template>
                <template v-else>{{ claude.web_searches }} web search{{ claude.web_searches === 1 ? '' : 'es' }}</template>
              </template>
              <span v-else-if="claudeSurfaces.length" data-testid="engagement-claude-no-sessions">
                No sessions behind this spend: it arrived as provider-recorded days,
                which carry no session to count.
              </span>
              <span v-else data-testid="engagement-claude-no-spend">
                No sessions and no spend recorded in this window.
              </span>
            </p>
            <!-- why(invariant): the retention note shows whatever the session count, so a range with no sessions still says the web-search count is not kept. -->
            <p v-if="claude.web_searches_note" class="text-[11px] text-carbon-3 mt-1" data-testid="engagement-web-searches-note">
              Web searches not kept. {{ claude.web_searches_note }}
            </p>
            <template v-if="claudeSurfaces.length">
              <div class="flex items-center gap-2 mt-3">
                <span class="text-[10px] font-bold uppercase tracking-wide text-carbon-3 w-[64px]">Surface</span>
                <span class="flex-1 flex h-[12px] rounded overflow-hidden">
                  <span
                    v-for="s in claudeSurfaces"
                    :key="s.tool"
                    :class="s.colour"
                    :style="{ width: `${s.pct}%` }"
                    :title="clientMeta(s.tool).name"
                  />
                </span>
              </div>
              <div class="flex flex-wrap gap-x-4 gap-y-1 mt-1.5 ml-[72px] text-[11px] text-carbon-2">
                <span v-for="s in claudeSurfaces" :key="s.tool">
                  <span class="inline-block w-2 h-2 rounded-full align-middle mr-1" :class="s.colour" />
                  {{ clientMeta(s.tool).name }} {{ noShares ? fmtUsd(s.usd) : `${Math.round(s.pct)}%` }}
                </span>
              </div>
            </template>
        </div>
        <div v-if="showResidency" data-testid="context-residency-card">
          <UiEyebrow>Where your context lived</UiEyebrow>
          <p class="text-[11px] text-carbon-3 mt-0.5">
            Spend by context-window band
            <InfoDot label="About context-window residency">
              The provider reports the dimension itself: <code>context_window</code> rides every
              Anthropic row. The larger band bills premium input rates; a fresh session resets the
              window.
            </InfoDot>
          </p>
          <template v-if="residency && residency.totalUsd !== null && residency.totalUsd > 0">
            <div class="flex h-[22px] rounded overflow-hidden mt-3" aria-hidden="true">
              <div
                v-for="s in residencySegments"
                :key="s.band"
                :class="s.colour"
                :style="{ width: `${s.pct}%` }"
                :title="`${s.band} · ${fmtUsd(s.costUsd)}`"
              />
              <div
                v-if="residencyRemainderPct > 0"
                class="bg-calm"
                :style="{ width: `${residencyRemainderPct}%` }"
                :title="residency.remainder?.label"
              />
            </div>
            <div class="flex flex-wrap gap-x-4 gap-y-1 mt-2 text-[11px] text-carbon-2">
              <span v-for="s in residencySegments" :key="s.band" :data-testid="`residency-band-${s.band}`">
                <span class="inline-block w-2 h-2 rounded-full align-middle mr-1" :class="s.colour" />
                {{ s.band }} · {{ fmtUsd(s.costUsd) }}{{ noShares ? '' : ` · ${Math.round(s.pct)}%` }}
              </span>
            </div>
            <p class="text-[11px] text-carbon-3 mt-3 pt-2 border-t border-calm-2" data-testid="residency-footer">
              <template v-if="residencyPremium && residencyPremium.usd > 0">
                <b class="text-carbon-2">{{ noShares ? fmtUsd(residencyPremium.usd) : `${Math.round(residencyPremium.pct)}%` }} in {{ residencyPremium.bands }}</b>
                : the premium band<template v-if="residency.remainder"> · </template>
              </template>
              <template v-else-if="!residency.remainder && !noShares">nearly all in the standard window</template>
              <span v-if="residency.remainder" data-testid="residency-remainder">
                {{ fmtUsd(residency.remainder.costUsd) }} {{ residency.remainder.label }}
              </span>
            </p>
          </template>
          <!-- why(provider): this card reads only the Anthropic API-billing lane; OTel-only Claude usage never appears in it, so an empty lane is not no Claude spend -->
          <p v-else class="text-xs text-carbon-3 italic py-6 text-center" data-testid="residency-empty">
            <template v-if="residency?.detailNote">{{ residency.detailNote }}</template>
            <template v-else>
              Context-window bands aren't available for this window: your Anthropic
              spend is counted, it just isn't split by band yet.
            </template>
          </p>
          <p v-if="residency?.detailNote && residency.segments.length > 0" class="text-[11px] text-carbon-3 mt-2" data-testid="residency-detail-note">{{ residency.detailNote }}</p>
        </div>
  </div>
</template>
