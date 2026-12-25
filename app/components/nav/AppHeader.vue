<script setup lang="ts">
import KitPage from '../kit/KitPage.vue'

import { computed, ref, watch, onMounted, onBeforeUnmount } from 'vue'
import { consola } from 'consola'
import { withFinopsEntry, withReportingEntry } from '#shared/nav/reporting-entry'
import { isNavLinkActive, navPathFor } from '#shared/nav/active-link'
import { roleLabel } from '#shared/auth/roles'
import { alertMenusForNavLink, countOnlyKeysForNavLink, navLinkTarget } from '#shared/alerts/menus'
import { useInboxUnread } from '../../composables/useInboxUnread'
import { useSortMyWork } from '../../composables/useSortMyWork'
import SortMyWorkHost from '../sort/SortMyWorkHost.vue'
import FeedbackHost from '../feedback/FeedbackHost.vue'
import { useFeedbackButton, useFeedbackDrawer } from '../../composables/useFeedback'

const { session, devLogin, logout, stopImpersonating } = useSession()
const router = useRouter()

const { demoCapable } = useDemoFeatures()

const isImpersonating = computed(() => Boolean(session.value?.impersonatorEmail))
const impersonatorEmail = computed(() => session.value?.impersonatorEmail ?? '')

async function stopActing() {
  const result = await stopImpersonating()
  menuOpen.value = false
  await router.push(result?.landing ?? '/admin')
}

const menuOpen = ref(false)
const menuRef = ref<HTMLElement | null>(null)

const DEV_PERSONAS = [
  { key: 'developer', label: 'Developer', sub: 'Priya Iyer' },
  { key: 'manager', label: 'Manager', sub: 'Anil Verma' },
  { key: 'admin', label: 'Admin', sub: 'Lena Park' },
  { key: 'finance', label: 'Finance', sub: 'Mara Holloway' },
  { key: 'cc-owner', label: 'Business Unit owner', sub: 'Owen Cole' },
]

interface PersonaList { current: string | null; readers: Array<{ key: string; label: string; sub: string }> }
const servedPersonas = ref<PersonaList | null>(null)
const personasAsked = ref(false)
const personas = computed(() => servedPersonas.value?.readers ?? (personasAsked.value ? DEV_PERSONAS : []))

let personasRequest: Promise<void> | null = null
function loadPersonas() {
  if (!demoCapable.value) return
  personasRequest ??= $fetch<PersonaList>('/api/v1/auth/personas')
    .catch(() => null)
    .then((list) => {
      servedPersonas.value = list
      personasAsked.value = true
    })
}
onMounted(loadPersonas)
watch(menuOpen, (open) => {
  if (open) loadPersonas()
})

const switching = ref<string | null>(null)

async function switchPersona(persona: string) {
  if (switching.value) return
  switching.value = persona
  try {
    if (servedPersonas.value) {
      await $fetch('/api/v1/auth/dev-login', { method: 'POST', body: { persona } })
      window.location.assign('/')
      return
    }
    const result = await devLogin(persona)
    menuOpen.value = false
    if (result?.landing) await router.push(result.landing)
    else await router.push('/')
  } catch (err) {
    consola.warn('persona switch failed', err)
  } finally {
    switching.value = null
  }
}

async function signOut() {
  menuOpen.value = false
  await logout()
}

function handleClickOutside(ev: MouseEvent) {
  if (!menuRef.value) return
  if (!menuOpen.value) return
  if (menuRef.value.contains(ev.target as Node)) return
  menuOpen.value = false
}

function handleKeydown(ev: KeyboardEvent) {
  if (ev.key === 'Escape' && menuOpen.value) {
    menuOpen.value = false
  }
  if (ev.key === 'Escape' && navOpen.value) {
    navOpen.value = false
    navToggleRef.value?.focus()
  }
}

const navOpen = ref(false)
const navToggleRef = ref<HTMLButtonElement | null>(null)

onMounted(() => {
  if (import.meta.client) {
    document.addEventListener('click', handleClickOutside)
    document.addEventListener('keydown', handleKeydown)
  }
})
onBeforeUnmount(() => {
  if (import.meta.client) {
    document.removeEventListener('click', handleClickOutside)
    document.removeEventListener('keydown', handleKeydown)
  }
})

const role = computed(() => (session.value?.role ? roleLabel(session.value.role) : 'Guest'))
const userInitials = computed(() => {
  const name = session.value?.displayName ?? session.value?.email ?? '?'
  const parts = name.split(/[\s.@]+/).filter(Boolean)
  return ((parts[0]?.[0] ?? '?') + (parts[1]?.[0] ?? '')).toUpperCase()
})

const { unread: unreadCount, refresh: refreshInboxCount } = useInboxUnread()
const route = useRoute()

const { countOf, refresh: refreshAlertCountsHere } = useAlertCounts()
function linkCount(to: string): number {
  return [...alertMenusForNavLink(to), ...countOnlyKeysForNavLink(to)].reduce((a, m) => a + countOf(m), 0)
}
const linkTo = (to: string): string => navLinkTarget(to, linkCount(to))

const feedback = useFeedbackDrawer()
const feedbackButton = useFeedbackButton()
// why(security): nothing is sent in another person's name, so the button goes while acting as somebody else.
const feedbackShown = computed(() => Boolean(session.value) && !isImpersonating.value && feedbackButton.value !== 'none')
function openFeedbackFromMenu(ev: Event) {
  menuOpen.value = false
  // why(invariant): the menu line goes with the menu, so focus moves to what opened it and comes back there.
  ;(ev.currentTarget as HTMLElement).closest('.relative')?.querySelector<HTMLElement>('[data-testid="role-badge"]')?.focus()
  feedback.open()
}

const sortWork = useSortMyWork()
const waiting = computed(() => countOf('sort-my-work'))
// why(invariant): the server stops counting at 99.
const waitingText = computed(() => (waiting.value >= 99 ? '99+' : String(waiting.value)))
const sortLabel = computed(() => (waiting.value ? `Sort my work, ${waitingText.value} waiting for a project` : 'Sort my work'))
function openSortFromMenu() {
  navOpen.value = false
  // why(invariant): the menu entry goes with the menu, so focus moves to what opened the menu and comes back there.
  navToggleRef.value?.focus()
  sortWork.open()
}

watch(() => route.fullPath, () => {
  refreshInboxCount()
  refreshAlertCountsHere()
  navOpen.value = false
})

const isActive = (to: string) => isNavLinkActive(navPathFor(route.path, session.value?.finops === true), to)

const NAV_BY_ROLE: Record<string, Array<{ to: string; label: string; disabled?: boolean }>> = {
  developer: [
    { to: '/', label: 'Home' },
    { to: '/projects', label: 'My projects' },
    { to: '/usage', label: 'My usage' },
  ],
  manager: [
    { to: '/', label: 'Home' },
    { to: '/projects', label: 'My projects' },
    { to: '/usage', label: 'My usage' },
  ],
  admin: [
    { to: '/', label: 'Home' },
    { to: '/projects', label: 'My projects' },
    { to: '/usage', label: 'My usage' },
    { to: '/admin', label: 'Admin' },
  ],
  'platform-admin': [
    { to: '/', label: 'Home' },
    { to: '/projects', label: 'My projects' },
    { to: '/usage', label: 'My usage' },
    { to: '/admin', label: 'Admin' },
  ],
}

const navLinks = computed(() => {
  const r = session.value?.role ?? 'developer'
  const base = NAV_BY_ROLE[r] ?? NAV_BY_ROLE.developer ?? []

  return withReportingEntry(withFinopsEntry(base, session.value?.finops), session.value?.reporting)
})
</script>

<template>
  <header
    class="sticky top-0 z-30 bg-white/95 backdrop-blur-md border-b border-brand-harmony/10 print:hidden"
  >
    <KitPage class="h-16 flex items-center gap-2 sm:gap-4 xl:gap-8">
      <NuxtLink to="/" class="flex items-center gap-3 group shrink-0">
        <div
          class="w-8 h-8 rounded-lg flex items-center justify-center text-white font-extrabold text-sm tracking-tight shadow-[inset_0_-2px_8px_rgba(0,0,0,0.15)]"
          style="
            background: radial-gradient(circle at 30% 30%, var(--brand-vision), var(--brand-harmony) 70%);
          "
        >
          TS
        </div>
        <div class="flex flex-col leading-tight">
          <span class="font-sans font-extrabold text-base tracking-tight text-carbon"
            >TokenScope</span
          >
          <span class="hidden sm:inline font-slab italic text-[11px] text-carbon-3 tracking-[0.2px]"
            >an open-source tool</span
          >
        </div>
      </NuxtLink>

      <nav class="hidden lg:flex gap-1 flex-1 min-w-0" aria-label="Main">
        <template v-for="link in navLinks" :key="link.to">
          <span
            v-if="link.disabled"
            class="px-2.5 xl:px-3.5 py-2 rounded-lg text-sm font-semibold text-carbon-3/50 tracking-tight cursor-not-allowed select-none"
            title="Coming soon"
            aria-disabled="true"
          >
            {{ link.label }} <span class="sr-only">(coming soon)</span>
          </span>
          <NuxtLink
            v-else
            :to="linkTo(link.to)"
            class="px-2.5 xl:px-3.5 py-2 rounded-lg text-sm font-semibold tracking-tight whitespace-nowrap hover:bg-brand-harmony-sheer hover:text-brand-harmony transition-colors"
            :class="isActive(link.to) ? 'bg-brand-harmony-sheer text-brand-harmony' : 'text-carbon-2'"
            :aria-current="isActive(link.to) ? 'page' : undefined"
            active-class=""
            exact-active-class=""
          >
            {{ link.label }}<AlertsCountBadge :n="linkCount(link.to)" :testid="`nav-count-${link.to}`" />
          </NuxtLink>
        </template>
      </nav>

      <div class="flex-1 lg:hidden" />
      <button
        v-if="session"
        type="button"
        class="hidden md:inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-rule bg-white px-2.5 py-1.5 text-sm font-semibold text-brand-harmony whitespace-nowrap hover:bg-brand-harmony-sheer"
        :aria-label="sortLabel"
        aria-haspopup="dialog"
        data-testid="header-sort-my-work"
        @click="sortWork.open()"
      >
        Sort my work
        <span v-if="waiting" class="rounded-full bg-brand-harmony-sheer px-1.5 text-[13px]" data-testid="header-sort-count">{{ waitingText }}</span>
      </button>
      <button
        ref="navToggleRef"
        type="button"
        class="lg:hidden w-9 h-9 inline-flex items-center justify-center rounded-lg text-carbon-2 hover:bg-brand-harmony-sheer hover:text-brand-harmony transition-colors"
        :aria-expanded="navOpen"
        aria-controls="app-nav-mobile"
        aria-label="Menu"
        data-testid="app-nav-toggle"
        @click="navOpen = !navOpen"
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
          <path v-if="navOpen" d="M6 6l12 12M18 6 6 18" />
          <path v-else d="M4 7h16M4 12h16M4 17h16" />
        </svg>
      </button>

      <button
        v-if="feedbackShown"
        type="button"
        class="hidden sm:inline-flex shrink-0 items-center rounded-lg px-2 xl:px-2.5 py-1.5 text-sm font-semibold text-carbon-2 whitespace-nowrap hover:bg-brand-harmony-sheer hover:text-brand-harmony transition-colors focus-visible:outline-2 focus-visible:outline-brand-harmony"
        aria-haspopup="dialog"
        data-testid="header-feedback"
        @click="feedback.open()"
      >
        Feedback
      </button>

      <NuxtLink
        to="/inbox"
        title="Open inbox"
        :aria-label="unreadCount > 0 ? `Inbox, ${unreadCount} unread` : 'Inbox, no unread items'"
        data-testid="inbox-bell"
        class="relative shrink-0 w-9 h-9 inline-flex items-center justify-center rounded-lg text-carbon-2 hover:bg-brand-harmony-sheer hover:text-brand-harmony transition-colors"
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
          <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
        </svg>
        <span
          v-if="unreadCount > 0"
          class="absolute top-0 left-[calc(50%+4px)] min-w-[16px] h-4 px-1 rounded-lg bg-brand-hunger text-white text-[10px] leading-none font-bold inline-flex items-center justify-center border-2 border-white whitespace-nowrap"
          aria-hidden="true"
          data-testid="inbox-bell-badge"
        >
          {{ unreadCount > 99 ? '99+' : unreadCount }}
        </span>
      </NuxtLink>

      <div ref="menuRef" class="relative shrink-0">
        <button
          type="button"
          data-testid="role-badge"
          class="flex items-center gap-2 px-2 py-1 rounded-lg hover:bg-brand-harmony-sheer focus-visible:outline-2 focus-visible:outline-brand-harmony cursor-pointer transition-colors"
          :aria-expanded="menuOpen"
          aria-haspopup="menu"
          aria-label="Open user menu"
          @click="menuOpen = !menuOpen"
        >
          <div
            class="w-8 h-8 rounded-full bg-brand-harmony text-white inline-flex items-center justify-center text-xs font-bold"
            aria-hidden="true"
          >
            {{ userInitials }}
          </div>
          <div class="hidden sm:block lg:hidden xl:block leading-tight text-left">
            <div class="text-[13px] font-bold text-carbon">{{ role }}</div>
            <div
              v-if="isImpersonating"
              data-testid="acting-as"
              class="text-[11px] text-brand-hunger font-semibold"
              :title="`Acting as ${impersonatorEmail}`"
            >
              Acting as {{ impersonatorEmail }}
            </div>
            <div v-else class="text-[11px] text-carbon-3">{{ session?.displayName ?? session?.email ?? '' }}</div>
          </div>
          <svg
            class="w-3 h-3 text-carbon-3 ml-0.5"
            :class="menuOpen ? 'rotate-180' : ''"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <polyline points="6 9 12 15 18 9" />
          </svg>
        </button>

        <div
          v-if="menuOpen"
          role="menu"
          data-testid="user-menu"
          class="absolute right-0 mt-2 w-64 max-w-[calc(100vw-2rem)] bg-white border border-calm rounded-lg shadow-lg z-50 py-2"
        >
          <template v-if="feedbackShown">
            <button
              type="button"
              role="menuitem"
              aria-haspopup="dialog"
              data-testid="menu-feedback"
              class="sm:hidden w-full px-3 py-2 text-left text-[13px] font-bold text-carbon hover:bg-brand-harmony-sheer cursor-pointer transition-colors"
              @click="openFeedbackFromMenu"
            >
              Feedback
            </button>
            <div class="sm:hidden border-t border-calm-2 my-1" />
          </template>
          <template v-if="demoCapable">
            <div class="px-3 py-1.5 text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3">
              Switch persona
            </div>
            <button
              v-for="p in personas"
              :key="p.key"
              type="button"
              role="menuitem"
              :disabled="switching !== null"
              :data-testid="`menu-switch-${p.key}`"
              class="w-full px-3 py-2 text-left flex items-center justify-between hover:bg-brand-harmony-sheer disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer transition-colors"
              @click="switchPersona(p.key)"
            >
              <div class="leading-tight">
                <div class="text-[13px] font-bold text-carbon">{{ p.label }}</div>
                <div class="text-[11px] text-carbon-3">{{ p.sub }}</div>
              </div>
              <span
                v-if="servedPersonas ? servedPersonas.current === p.key : isImpersonating && (session?.role === p.key || (p.key === 'finance' && session?.role === 'platform-admin'))"
                class="text-[10px] font-bold uppercase tracking-wider text-brand-harmony"
              >Current</span>
              <span
                v-else-if="switching === p.key"
                class="text-[10px] text-carbon-3"
              >…</span>
            </button>
            <div class="border-t border-calm-2 my-1" />
          </template>
          <NuxtLink
            to="/account"
            role="menuitem"
            data-testid="menu-account"
            class="block px-3 py-2 text-left text-[13px] font-bold text-carbon hover:bg-brand-harmony-sheer cursor-pointer transition-colors"
            @click="menuOpen = false"
          >
            My account · identities
          </NuxtLink>
          <NuxtLink
            to="/help"
            role="menuitem"
            data-testid="menu-help"
            class="block px-3 py-2 text-left text-[13px] font-bold text-carbon hover:bg-brand-harmony-sheer cursor-pointer transition-colors"
            @click="menuOpen = false"
          >
            How TokenScope works
          </NuxtLink>
          <div class="border-t border-calm-2 my-1" />
          <button
            v-if="isImpersonating"
            type="button"
            role="menuitem"
            data-testid="menu-stop-acting"
            class="w-full px-3 py-2 text-left text-[13px] font-bold text-brand-hunger hover:bg-brand-harmony-sheer cursor-pointer transition-colors"
            @click="stopActing"
          >
            Stop acting (back to {{ impersonatorEmail }})
          </button>
          <button
            v-else
            type="button"
            role="menuitem"
            data-testid="menu-sign-out"
            class="w-full px-3 py-2 text-left text-[13px] font-bold text-carbon hover:bg-brand-harmony-sheer cursor-pointer transition-colors"
            @click="signOut"
          >
            Sign out
          </button>
        </div>
      </div>
    </KitPage>

    <nav
      v-if="navOpen"
      id="app-nav-mobile"
      aria-label="Main"
      class="lg:hidden border-t border-calm-2 bg-white px-4 py-2 flex flex-col"
      data-testid="app-nav-mobile"
    >
      <template v-for="link in navLinks" :key="link.to">
        <span
          v-if="link.disabled"
          class="px-3 py-2.5 rounded-lg text-sm font-semibold text-carbon-3/50 cursor-not-allowed select-none"
          aria-disabled="true"
        >
          {{ link.label }} <span class="sr-only">(coming soon)</span>
        </span>
        <NuxtLink
          v-else
          :to="linkTo(link.to)"
          class="px-3 py-2.5 rounded-lg text-sm font-semibold hover:bg-brand-harmony-sheer hover:text-brand-harmony transition-colors"
          :class="isActive(link.to) ? 'bg-brand-harmony-sheer text-brand-harmony' : 'text-carbon-2'"
          :aria-current="isActive(link.to) ? 'page' : undefined"
          active-class=""
          exact-active-class=""
          @click="navOpen = false"
        >
          {{ link.label }}<AlertsCountBadge :n="linkCount(link.to)" />
        </NuxtLink>
      </template>
      <button
        v-if="session"
        type="button"
        class="md:hidden px-3 py-2.5 rounded-lg text-left text-sm font-semibold text-brand-harmony hover:bg-brand-harmony-sheer"
        :aria-label="sortLabel"
        aria-haspopup="dialog"
        data-testid="menu-sort-my-work"
        @click="openSortFromMenu"
      >
        Sort my work<span v-if="waiting" class="ml-1.5 rounded-full bg-brand-harmony-sheer px-1.5 text-[13px]">{{ waitingText }}</span>
      </button>
    </nav>
    <SortMyWorkHost />
    <FeedbackHost v-if="session && !isImpersonating" />
  </header>
</template>
