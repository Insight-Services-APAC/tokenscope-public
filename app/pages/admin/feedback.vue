<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import FeedbackAdminDetail from '../../components/feedback/FeedbackAdminDetail.vue'
import KitSwitch from '../../components/kit/KitSwitch.vue'
import { useAdminAccess } from '../../composables/useAdminAccess'
import { refreshAlertCounts } from '../../composables/useAlertCounts'
import { useViewerZone } from '../../composables/useViewerZone'
import { fmtInstant } from '../../composables/useFormat'
import {
  FEEDBACK_KIND_LABELS,
  FEEDBACK_STATE_LABELS,
  type AdminFeedbackList,
} from '#shared/schemas/feedback'

definePageMeta({ layout: 'admin', middleware: 'admin' })

const PAGE = 50
const { isPlatform } = useAdminAccess()
const { timeZone } = useViewerZone()
const route = useRoute()
const router = useRouter()

const filter = ref('all')
const offset = ref(0)
watch(filter, () => (offset.value = 0))

const { data, error, status, refresh } = useLazyFetch<AdminFeedbackList | null>('/api/v1/admin/feedback', {
  server: false,
  immediate: isPlatform.value,
  default: () => null,
  query: computed(() => ({ state: filter.value, limit: PAGE, offset: offset.value })),
})

const filters = computed(() => [
  { key: 'all', label: 'All' },
  { key: 'new', label: data.value?.new_count ? `New (${data.value.new_count})` : 'New' },
  { key: 'noted', label: 'Noted' },
  { key: 'closed', label: 'Closed' },
])

const openId = computed(() => (typeof route.query.feedback === 'string' && route.query.feedback ? route.query.feedback : null))
function show(id: string) {
  void router.replace({ query: { ...route.query, feedback: id } })
}

async function changed() {
  await Promise.all([refresh(), refreshAlertCounts()])
}
</script>

<template>
  <div class="max-w-[1600px] mx-auto px-10 py-8 pb-20" data-testid="admin-feedback" data-admin-page="/admin/feedback">
    <UiPageHead eyebrow="Operations" title="Feedback" />
    <p v-if="!isPlatform" class="text-sm text-carbon-2">Only an Admin can read feedback.</p>
    <div v-else :class="openId ? 'grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,34rem)]' : ''">
      <div class="min-w-0">
        <p v-if="data?.github" role="status" class="mb-3 max-w-2xl text-sm text-carbon" data-testid="feedback-github-trouble">
          <span class="font-semibold">Feedback can't reach GitHub.</span>
          {{ data.github.reason }}
          <template v-if="data.github.waiting">{{ data.github.waiting }} {{ data.github.waiting === 1 ? 'piece of feedback waits' : 'pieces of feedback wait' }}.</template>
          <NuxtLink to="/admin/policies/feedback" class="font-semibold text-brand-harmony underline">Feedback settings</NuxtLink>
        </p>
        <KitSwitch v-model="filter" :options="filters" label="Filter by state" class="mb-3" />
        <UiFetchErrorBanner v-if="error" :error="error" label="the feedback" @retry="refresh" />
        <AdminPageSkeleton v-else-if="!data && (status === 'idle' || status === 'pending')" :rows="5" :toolbar="false" />
        <template v-else-if="data">
          <UiEmptyState
            v-if="!data.items.length"
            :headline="filter === 'all' ? 'No feedback yet' : 'Nothing in this view'"
            data-testid="feedback-admin-empty"
          />
          <UiCard v-else>
            <div class="overflow-x-auto">
              <table class="w-full text-left text-sm">
                <thead class="text-[11px] uppercase tracking-[1.2px] text-carbon-3">
                  <tr>
                    <th scope="col" class="py-2 pr-3">Feedback</th>
                    <th scope="col" class="py-2 pr-3">From</th>
                    <th scope="col" class="py-2 pr-3">Page</th>
                    <th scope="col" class="py-2">State</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="f in data.items" :key="f.id" class="border-t border-calm-2 hover:bg-paper" :class="openId === f.id ? 'bg-brand-harmony-sheer' : ''">
                    <td class="py-2 pr-3">
                      <button
                        type="button"
                        class="text-left font-semibold text-brand-harmony break-words hover:underline focus-visible:outline-2 focus-visible:outline-brand-harmony"
                        :aria-current="openId === f.id ? 'true' : undefined"
                        :data-testid="`feedback-row-${f.id}`"
                        @click="show(f.id)"
                      >
                        {{ f.name }}
                      </button>
                      <div class="text-[13px] text-carbon-3">
                        {{ FEEDBACK_KIND_LABELS[f.kind] }} · {{ fmtInstant(f.created_at, timeZone) }}<template v-if="f.has_picture"> · picture</template>
                      </div>
                    </td>
                    <td class="py-2 pr-3">{{ f.sender }}</td>
                    <td class="py-2 pr-3">{{ f.page_name }}</td>
                    <td class="py-2"><UiBadge>{{ FEEDBACK_STATE_LABELS[f.state] }}</UiBadge></td>
                  </tr>
                </tbody>
              </table>
            </div>
          </UiCard>
          <div v-if="data.total > PAGE || offset > 0" class="mt-3 flex items-center gap-3">
            <UiButton size="sm" :disabled="offset === 0" data-testid="feedback-newer" @click="offset = Math.max(0, offset - PAGE)">Previous</UiButton>
            <UiButton size="sm" :disabled="offset + PAGE >= data.total" data-testid="feedback-older" @click="offset += PAGE">Next</UiButton>
            <span class="text-[13px] text-carbon-3">{{ data.total ? offset + 1 : 0 }} to {{ Math.min(offset + PAGE, data.total) }} of {{ data.total }}</span>
          </div>
        </template>
      </div>
      <FeedbackAdminDetail v-if="openId" :id="openId" class="min-w-0 self-start" @changed="changed" />
    </div>
  </div>
</template>
