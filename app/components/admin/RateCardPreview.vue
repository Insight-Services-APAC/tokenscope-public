<script setup lang="ts">
import { computed } from 'vue'
import {
  leadParts,
  monthName,
  previewChange,
  previewUsd,
  type RateCardPreviewResponse,
} from '#shared/admin/rate-card-preview'

const props = defineProps<{
  preview: RateCardPreviewResponse | null
  loading: boolean
  error: string | null
}>()

const lead = computed(() =>
  props.preview
    ? leadParts({
        nowUsd: props.preview.now_usd,
        newUsd: props.preview.new_usd,
        changeUsd: props.preview.change_usd,
        changePct: props.preview.change_pct,
      })
    : null,
)
const month = computed(() => (props.preview ? monthName(props.preview.month) : ''))
</script>

<template>
  <section
    class="mt-5 rounded-lg border border-calm-2 bg-calm/30 px-4 py-3"
    aria-labelledby="rc-preview-eyebrow"
    data-testid="rc-preview"
  >
    <p id="rc-preview-eyebrow" class="text-[11px] font-bold uppercase tracking-[1.4px] text-brand-harmony">
      New rate card · before you create it
    </p>
    <div aria-live="polite" :aria-busy="loading">
      <p v-if="error" class="text-xs text-rag-red mt-2" role="alert" data-testid="rc-preview-error">
        {{ error }}
      </p>
      <p v-else-if="loading && !preview" class="text-sm text-carbon-2 mt-2" data-testid="rc-preview-loading">
        Estimating from last month's usage…
      </p>
      <template v-else-if="preview && lead">
        <p v-if="preview.not_priced" class="text-sm text-carbon mt-2" data-testid="rc-preview-not-priced">
          <b>Nothing to compare.</b>
          <span class="text-carbon-3"> Rate cards don't price this tool's usage, so there is nothing to compare.</span>
        </p>
        <p v-else-if="!preview.has_usage" class="text-sm text-carbon mt-2" data-testid="rc-preview-empty">
          <b>No usage to compare.</b>
          <span class="text-carbon-3"> This tool had no settled usage in {{ month }} for this region.</span>
        </p>
        <template v-else>
          <p class="text-sm text-carbon mt-2" :class="{ 'opacity-60': loading }" data-testid="rc-preview-lead">
            On last month's usage this card would cost <b>{{ lead.newText }}</b> where the current card costs
            {{ lead.nowText }}: <b>{{ lead.changeText }}</b>.
          </p>
          <table class="w-full text-sm mt-2" data-testid="rc-preview-table">
            <caption class="sr-only">Cost of {{ month }} usage under the current card and the new card</caption>
            <thead>
              <tr class="text-left text-[11px] text-carbon-3 border-b border-calm-2">
                <th scope="col" class="py-1 font-semibold">Line</th>
                <th scope="col" class="py-1 font-semibold text-right">Now</th>
                <th scope="col" class="py-1 font-semibold text-right">New card</th>
                <th scope="col" class="py-1 font-semibold text-right">Change</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="l in preview.lines" :key="`${l.model}|${l.token_type}`" class="border-b border-calm-2/60">
                <th scope="row" class="py-1 font-normal text-left">{{ l.label }}</th>
                <td class="py-1 text-right font-mono">{{ previewUsd(l.now_usd) }}</td>
                <td class="py-1 text-right font-mono">{{ previewUsd(l.new_usd) }}</td>
                <td class="py-1 text-right font-mono">{{ previewChange(l.change_usd) }}</td>
              </tr>
              <tr v-if="preview.other" data-testid="rc-preview-other">
                <th scope="row" class="py-1 font-normal text-left">Everything else</th>
                <td class="py-1 text-right font-mono">{{ previewUsd(preview.other.now_usd) }}</td>
                <td class="py-1 text-right font-mono">{{ previewUsd(preview.other.new_usd) }}</td>
                <td class="py-1 text-right font-mono">{{ previewChange(preview.other.change_usd) }}</td>
              </tr>
            </tbody>
          </table>
          <p v-if="preview.unpriced_now || preview.unpriced_new" class="text-[12px] text-carbon-2 mt-2" data-testid="rc-preview-unpriced">
            Some usage has no price on {{ preview.unpriced_now && preview.unpriced_new ? 'either card' : preview.unpriced_now ? 'the current card' : 'this card' }} and counts as $0 here.
          </p>
          <p class="text-[12px] text-carbon-3 mt-2" data-testid="rc-preview-note">
            An estimate from {{ month }}'s settled usage. Usage already costed keeps the card it was costed with.
          </p>
        </template>
      </template>
    </div>
  </section>
</template>
