<script setup lang="ts">
import { computed } from 'vue'
import { useAdminNav } from '../../composables/useAdminNav'
import { useAlertCounts } from '../../composables/useAlertCounts'
import { alertMenusForAdminNav, countOnlyKeysForAdminNav } from '#shared/alerts/menus'

defineEmits<{ navigate: [] }>()
const { groups } = useAdminNav()

const { countOf } = useAlertCounts()
function entryCount(tabs: { testid: string }[]): number {
  return tabs.reduce(
    (n, t) => n + [...alertMenusForAdminNav(t.testid), ...countOnlyKeysForAdminNav(t.testid)].reduce((m, key) => m + countOf(key), 0),
    0,
  )
}

const route = useRoute()
const isHelpActive = computed(() => route.path === '/admin/help')

const LINK_BASE =
  'flex items-center gap-2.5 px-3 py-1.5 rounded-lg text-carbon-2 no-underline transition-colors hover:bg-calm-1 hover:text-carbon focus-visible:outline-2 focus-visible:outline-brand-harmony focus-visible:outline-offset-1'
const LINK_ACTIVE =
  'bg-brand-harmony/10 text-brand-harmony font-semibold hover:bg-brand-harmony/10 hover:text-brand-harmony'
function linkClass(active: boolean) {
  return [LINK_BASE, active ? LINK_ACTIVE : '']
}
</script>

<template>
  <nav aria-label="Admin" class="text-sm" data-testid="admin-sidebar">
    <div v-for="(group, gi) in groups" :key="gi" class="mb-3 last:mb-0">
      <p
        v-if="group.label"
        class="px-3 mb-1 text-[10.5px] font-bold uppercase tracking-[1.2px] text-carbon-3"
      >
        {{ group.label }}
      </p>
      <ul class="list-none m-0 p-0 flex flex-col gap-0.5">
        <li v-for="item in group.entries" :key="item.testid">
          <NuxtLink
            v-if="!item.locked"
            :to="item.to"
            :aria-current="item.active ? 'page' : undefined"
            :data-testid="`admin-nav-${item.testid}`"
            :class="linkClass(item.active)"
            @click="$emit('navigate')"
          >
            <AdminNavIcon :name="item.icon" />
            <span>{{ item.label }}</span>
            <AlertsCountBadge :n="entryCount(item.tabs)" :testid="`admin-nav-count-${item.testid}`" class="ml-auto" />
          </NuxtLink>
          <span
            v-else
            aria-disabled="true"
            :title="item.lockHint ?? undefined"
            :data-testid="`admin-nav-${item.testid}-locked`"
            class="flex items-center gap-2.5 px-3 py-1.5 rounded-lg text-carbon-3/70 cursor-not-allowed"
          >
            <AdminNavIcon :name="item.icon" />
            <span>{{ item.label }}</span>
            <AdminNavIcon name="shield" class="ml-auto opacity-60" />
            <span class="sr-only">{{ item.lockHint }}</span>
          </span>
        </li>
      </ul>
    </div>

    <div class="mt-3 pt-3 border-t border-calm-2">
      <NuxtLink
        to="/admin/help"
        :aria-current="isHelpActive ? 'page' : undefined"
        data-testid="admin-nav-help"
        :class="linkClass(isHelpActive)"
        @click="$emit('navigate')"
      >
        <AdminNavIcon name="help" />
        <span>Roles &amp; terms</span>
      </NuxtLink>
    </div>
  </nav>
</template>
