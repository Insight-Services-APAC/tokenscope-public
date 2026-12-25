<script setup lang="ts">
import { computed } from 'vue'
import KitStatePill from '../../kit/KitStatePill.vue'
import type { ProjectState } from '../list/model'

const props = defineProps<{
  name: string
  period: string | null
  sub: string
  role: 'manager' | 'member'
  access: 'member' | 'cou-owner' | 'admin'
  managerName?: string | null
  standing: ProjectState | null
  rising: boolean
  // why(invariant): only said when the figures are not the usual usage ones.
  lens?: string | null
}>()

const roleLine = computed(() => {
  if (props.role === 'manager') return 'I manage this project'
  if (props.managerName) return `Managed by ${props.managerName}`
  if (props.access === 'member') return 'I am a member'
  return props.access === 'admin' ? 'I see this as an admin' : 'I see this through my Business Unit'
})
</script>

<template>
  <header id="manage" class="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2">
    <NuxtLink to="/projects" class="rounded-lg border border-rule bg-white px-3 py-1.5 text-[13px] font-semibold text-carbon hover:bg-paper print:hidden" data-testid="project-back">‹ My projects</NuxtLink>
    <div class="mr-auto min-w-0">
      <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h1 class="m-0 min-w-0 text-[26px] font-bold tracking-tight text-carbon">{{ name }}</h1>
        <KitStatePill v-if="rising" state="rising" />
        <KitStatePill v-if="standing" :state="standing.state" :label="standing.label" data-testid="project-state" />
        <p class="m-0 text-[14px] text-carbon-2">
          <span data-testid="project-role">{{ roleLine }}</span> <span class="text-[12px] text-carbon-3" data-testid="project-sub">{{ sub }}</span>
        </p>
      </div>
      <p v-if="period" class="m-0 text-[13px] text-carbon-2" data-testid="project-under">
        <span data-testid="project-period">{{ period }}</span><template v-if="lens"> · {{ lens }}</template>
      </p>
    </div>
    <div class="flex flex-wrap items-center justify-end gap-2">
      <slot />
    </div>
  </header>
</template>
