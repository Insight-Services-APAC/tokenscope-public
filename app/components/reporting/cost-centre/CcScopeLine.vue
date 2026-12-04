<script setup lang="ts">
import { computed } from 'vue'
import type { CostCentreScope } from '#shared/reports/types'
import { BU_LABEL, BU_LABEL_LOWER } from '#shared/reports/vocabulary'

const props = defineProps<{
  scope?: CostCentreScope | null
  selectedCcId?: string | null
  windowLabel?: string
}>()

const emit = defineEmits<{ select: [ccId: string] }>()

const options = computed(() => props.scope?.options ?? [])
const selected = computed(() =>
  options.value.find((o) => o.id === props.selectedCcId) ?? null,
)
const label = computed(
  () => selected.value?.displayName ?? props.scope?.scopeLabel ?? null,
)
const regionCode = computed(() => selected.value?.regionCode ?? null)
const showSelector = computed(() => options.value.length > 1)

interface OptionGroup {
  id: string
  label: string
  options: CostCentreScope['options']
}
const groups = computed<OptionGroup[] | null>(() => {
  const opts = options.value
  if (new Set(opts.map((o) => o.regionCode)).size <= 1) return null
  const out: OptionGroup[] = []
  const owned = opts.filter((o) => o.owned)
  if (owned.length > 0) out.push({ id: 'yours', label: 'Yours', options: owned })
  const byRegion = new Map<string, OptionGroup>()
  for (const o of opts) {
    if (o.owned) continue
    let g = byRegion.get(o.regionCode)
    if (!g) {
      g = { id: `region-${o.regionCode}`, label: o.regionName ?? o.regionCode.toUpperCase(), options: [] }
      byRegion.set(o.regionCode, g)
      out.push(g)
    }
    g.options.push(o)
  }
  return out
})
</script>

<template>
  <div class="flex items-baseline gap-x-3 gap-y-1.5 flex-wrap" data-testid="cc-scope-line">
    <span class="text-[10px] font-bold uppercase tracking-[0.9px] text-carbon-3">
      {{ BU_LABEL }}
    </span>

    <select
      v-if="showSelector"
      class="text-[13px] font-semibold text-carbon-1 bg-white border border-calm-2 rounded-md px-2 py-1 hover:border-brand-harmony focus-visible:border-brand-harmony"
      :aria-label="BU_LABEL"
      data-testid="cc-scope-selector"
      :value="selected?.id ?? props.scope?.defaultCcId ?? ''"
      @change="emit('select', ($event.target as HTMLSelectElement).value)"
    >
      <template v-if="groups">
        <optgroup v-for="g in groups" :key="g.id" :label="g.label" :data-testid="`cc-scope-group-${g.id}`">
          <option v-for="o in g.options" :key="o.id" :value="o.id">{{ o.displayName }}</option>
        </optgroup>
      </template>
      <template v-else>
        <option v-for="o in options" :key="o.id" :value="o.id">
          {{ o.displayName }}{{ o.owned ? ' (yours)' : '' }}
        </option>
      </template>
    </select>

    <b v-else-if="label" class="text-[15px] text-carbon" data-testid="cc-scope-label">{{ label }}</b>

    <span v-else class="text-[13px] text-carbon-3 italic" data-testid="cc-scope-none">
      No {{ BU_LABEL_LOWER }} in your scope
    </span>

    <span v-if="regionCode" class="text-[11px] uppercase tracking-[0.6px] text-carbon-3">
      {{ regionCode }}
    </span>
    <span v-if="windowLabel" class="text-[12px] text-carbon-2">{{ windowLabel }}</span>
  </div>
</template>
