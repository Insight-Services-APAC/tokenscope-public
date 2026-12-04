<script setup lang="ts">
import { computed } from 'vue'
import { useAdminNav } from '../../composables/useAdminNav'
import { useAlertCounts } from '../../composables/useAlertCounts'
import { alertMenusForAdminNav, countOnlyKeysForAdminNav } from '#shared/alerts/menus'

const { groups } = useAdminNav()
const { countOf } = useAlertCounts()

const entry = computed(() => groups.value.flatMap((g) => g.entries).find((e) => e.active) ?? null)
const tabs = computed(() => (entry.value && entry.value.tabs.length > 1 ? entry.value.tabs : []))

function tabCount(testid: string): number {
  return [...alertMenusForAdminNav(testid), ...countOnlyKeysForAdminNav(testid)].reduce((n, m) => n + countOf(m), 0)
}
</script>

<template>
  <nav
    v-if="tabs.length"
    :aria-label="`${entry!.label} sections`"
    class="flex gap-1 border-b border-calm-2 overflow-x-auto [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    data-testid="admin-section-tabs"
  >
    <NuxtLink
      v-for="t in tabs"
      :key="t.testid"
      :to="t.to"
      :aria-current="t.active ? 'page' : undefined"
      :data-testid="`admin-section-tab-${t.testid}`"
      class="px-[18px] py-3 text-sm font-semibold no-underline border-b-2 -mb-px tracking-tight whitespace-nowrap hover:text-brand-harmony"
      :class="t.active ? 'text-brand-harmony border-brand-harmony font-bold' : 'text-carbon-2 border-transparent'"
    >
      {{ t.label }}
      <span v-if="tabCount(t.testid) > 0" class="ml-2 text-carbon-3 font-medium" :data-testid="`admin-section-tab-count-${t.testid}`">{{ tabCount(t.testid) }}</span>
    </NuxtLink>
  </nav>
</template>
