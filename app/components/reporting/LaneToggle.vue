<script setup lang="ts">
import { computed } from 'vue'
import { PERSONAL_LENS_COPY, SPEND_LENSES } from '#shared/usage/lens'
import { REPORT_LANE_CAPTIONS } from './lane-captions'
import type { ReportLane } from '../../composables/useReportState'

const props = withDefaults(
  defineProps<{
    modelValue?: ReportLane
    captions?: Record<ReportLane, string>
    showCaption?: boolean
    showQualifier?: boolean
  }>(),
  { modelValue: undefined, captions: undefined, showCaption: true, showQualifier: true },
)
const emit = defineEmits<{ 'update:modelValue': [ReportLane] }>()

const rs = useReportState()

const LANES = SPEND_LENSES.map((key) => ({
  key,
  label: PERSONAL_LENS_COPY[key].label,
  qualifier: PERSONAL_LENS_COPY[key].qualifier,
}))

const active = computed<ReportLane>(() => props.modelValue ?? rs.lane.value)
const caption = computed(() => (props.captions ?? REPORT_LANE_CAPTIONS)[active.value])

function select(lane: ReportLane) {
  if (props.modelValue !== undefined) emit('update:modelValue', lane)
  else rs.lane.value = lane
}
</script>

<template>
  <div class="inline-flex flex-col gap-1.5 max-w-full print:hidden" data-testid="lane-toggle">
    <div
      class="inline-flex flex-wrap p-0.5 bg-calm-2 rounded-lg gap-0.5 w-fit max-w-full"
      role="group"
      aria-label="Report lens"
    >
      <button
        v-for="l in LANES"
        :key="l.key"
        type="button"
        :aria-pressed="active === l.key"
        class="px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap"
        :class="
          active === l.key
            ? 'bg-white text-brand-harmony shadow-sm'
            : 'text-carbon-2 hover:text-brand-harmony'
        "
        :data-testid="`lane-${l.key}`"
        @click="select(l.key)"
      >
        {{ l.label }}
        <span v-if="showQualifier" class="text-carbon-3 font-normal">· {{ l.qualifier }}</span>
      </button>
    </div>
    <p
      v-if="showCaption"
      class="text-[11px] leading-snug text-carbon-3 max-w-[22rem]"
      data-testid="lane-caption"
    >
      {{ caption }}
    </p>
  </div>
</template>
