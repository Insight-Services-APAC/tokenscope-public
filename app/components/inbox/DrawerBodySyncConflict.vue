<script setup lang="ts">

import UiCard from '../ui/Card.vue'

const props = defineProps<{
  body: Record<string, unknown>
}>()

function str(k: string, fallback: string): string {
  const v = props.body[k]
  return typeof v === 'string' ? v : fallback
}

const field = str('field', 'Business Unit')
const manualVal = str('manual', '—')
const syncVal = str('sync', '—')
const source = str('source', 'sync source')
</script>

<template>
  <section class="space-y-5">
    <div class="grid grid-cols-2 gap-3">
      <UiCard class="!p-4">
        <div class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 mb-2">
          Manual
        </div>
        <div class="text-sm font-semibold text-carbon">{{ manualVal }}</div>
        <div class="text-[11px] text-carbon-3 mt-2">{{ field }}</div>
      </UiCard>
      <UiCard accent="vision" class="!p-4">
        <div class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 mb-2">
          {{ source }}
        </div>
        <div class="text-sm font-semibold text-carbon">{{ syncVal }}</div>
        <div class="text-[11px] text-carbon-3 mt-2">{{ field }}</div>
      </UiCard>
    </div>
    <div>
      <div class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 mb-2">
        What to do
      </div>
      <p class="text-sm text-carbon-2 leading-relaxed">
        Decide which value is right with the owner of the connected system, and
        correct it there. TokenScope has no screen that settles a sync conflict,
        and correcting the value does not mark the conflict settled either.
        Resolving or dismissing this item changes neither value; while the
        conflict is pending, the next check raises a new item.
      </p>
    </div>
  </section>
</template>
