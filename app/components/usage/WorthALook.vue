<script setup lang="ts">
import KitCard from '../kit/KitCard.vue'
import { ACTION } from './my-usage'
import { findingWords } from './finding-titles'
import type { Finding } from '#shared/schemas/usage'

export interface PastLine {
  title: string
  detail: string
  action: string
}

// why(invariant): `running` names the trials, campaigns and unseen recap there are; with none there is no row for them.
defineProps<{ findings?: readonly Finding[]; past?: readonly PastLine[]; running?: readonly string[] }>()
const emit = defineEmits<{ open: []; see: [] }>()
</script>

<template>
  <KitCard title="Worth a look">
    <ul v-if="past?.length" class="divide-y divide-calm-2">
      <li v-for="(line, i) in past" :key="line.title" class="flex items-center justify-between gap-4 py-2" :data-testid="`past-${i}`">
        <span class="min-w-0"><b class="font-semibold">{{ line.title }}</b><span class="block text-[13px] text-carbon-3">{{ line.detail }}</span></span>
        <button type="button" :class="ACTION" @click="emit('see')">{{ line.action }}</button>
      </li>
    </ul>
    <template v-else>
      <ul v-if="findings?.length" class="divide-y divide-calm-2">
        <li v-for="f in findings.slice(0, 3)" :key="f.id" class="flex items-center justify-between gap-4 py-2" :data-testid="`advice-${f.id}`">
          <span class="min-w-0"><b class="font-semibold">{{ findingWords(f).title }}</b><span class="block text-[13px] text-carbon-3">{{ findingWords(f).detail }}</span></span>
          <button type="button" :class="ACTION" :aria-label="`See how: ${findingWords(f).title}`" @click="emit('open')">See how</button>
        </li>
      </ul>
      <p v-else-if="findings && !running?.length" class="py-2 text-carbon-2" data-testid="advice-quiet">Nothing stands out in my last 28 days. <NuxtLink to="/usage/playbook" :class="ACTION">Playbook</NuxtLink></p>
      <div v-if="running?.length" class="flex items-center justify-between gap-4 py-2" :class="findings?.length ? 'border-t border-calm-2' : ''" data-testid="advice-running">
        <span class="min-w-0"><b class="font-semibold">{{ running[0] }}</b><span v-if="running.length > 1" class="block text-[13px] text-carbon-3">{{ running.slice(1).join('. ') }}</span></span>
        <button type="button" :class="ACTION" data-testid="advice-open" @click="emit('open')">Show me</button>
      </div>
    </template>
    <p class="text-[12px] text-carbon-3" data-testid="finops-sees-insights">Your organisation's Admins and FinOps team can see your practice insights.</p>
  </KitCard>
</template>
