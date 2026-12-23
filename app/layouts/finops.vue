<script setup lang="ts">
import { computed } from 'vue'
import { isNavLinkActive } from '#shared/nav/active-link'
import { useM365Offered } from '../composables/useM365'

const route = useRoute()
const { offered: microsoftOffered } = useM365Offered()
const on = (to: string) => isNavLinkActive(route.path, to)
const links = computed(() => [
  { key: 'opportunities', to: '/finops', label: 'Opportunities', active: route.path === '/finops' || on('/finops/projects') || on('/finops/people') },
  { key: 'campaigns', to: '/finops/campaigns', label: 'Campaigns', active: on('/finops/campaigns') },
  { key: 'practice', to: '/finops/practice', label: 'Practice', active: on('/finops/practice') },
  ...(microsoftOffered.value ? [{ key: 'microsoft', to: '/finops/microsoft', label: 'Microsoft 365', active: on('/finops/microsoft') }] : []),
])
</script>

<template>
  <div class="min-h-screen flex flex-col bg-paper">
    <a
      href="#finops-main"
      class="sr-only print:hidden focus:not-sr-only focus:absolute focus:z-50 focus:top-2 focus:left-2 focus:px-4 focus:py-2 focus:rounded-md focus:bg-brand-harmony focus:text-white focus:font-semibold"
    >Skip to content</a>

    <NavAppHeader />

    <div class="flex flex-col lg:flex-row flex-1 w-full">
      <aside class="lg:w-60 shrink-0 border-b lg:border-b-0 lg:border-r border-calm-2 bg-paper print:hidden">
        <nav aria-label="FinOps" class="text-sm px-3 py-3 lg:py-4" data-testid="finops-sidebar">
          <p class="hidden lg:block px-3 mb-1 text-[10.5px] font-bold uppercase tracking-[1.2px] text-carbon-3">FinOps</p>
          <ul class="list-none m-0 p-0 flex flex-wrap lg:flex-nowrap lg:flex-col gap-0.5">
            <li v-for="l in links" :key="l.key">
              <NuxtLink
                :to="l.to"
                :aria-current="l.active ? 'page' : undefined"
                :data-testid="`finops-nav-${l.key}`"
                class="flex items-center gap-2.5 px-3 py-1.5 rounded-lg whitespace-nowrap text-carbon-2 no-underline transition-colors hover:bg-calm-1 hover:text-carbon focus-visible:outline-2 focus-visible:outline-brand-harmony focus-visible:outline-offset-1"
                :class="l.active ? 'bg-brand-harmony/10 text-brand-harmony font-semibold hover:bg-brand-harmony/10 hover:text-brand-harmony' : ''"
              >
                {{ l.label }}
              </NuxtLink>
            </li>
          </ul>
        </nav>
      </aside>

      <main id="finops-main" class="flex-1 min-w-0">
        <slot />
      </main>
    </div>

    <NavAppFooter class="print:hidden" />
  </div>
</template>
