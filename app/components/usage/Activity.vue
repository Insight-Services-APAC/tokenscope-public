<script setup lang="ts">
import { ref } from 'vue'
import ActivityCard from '../me/ActivityCard.vue'
import type { TagTarget } from '../home/TagSessionDialog.vue'

const emit = defineEmits<{ 'open-session': [id: string]; 'open-provider-day': [id: string]; retag: [target: TagTarget] }>()

// why(perf): the list and its flags are read only when asked for, or when the address already filters it.
const route = useRoute()
const open = ref(Object.keys(route.query).some((k) => k.startsWith('activity_')))
const { data: quarantined, execute: readFlags } = useLazyFetch<{ sessions: { session_id: string; instance_id: string; cost_usd: string }[] }>(
  '/api/v1/me/quarantined-spend',
  { default: () => ({ sessions: [] }), immediate: open.value },
)
function toggle() {
  open.value = !open.value
  if (open.value) void readFlags()
}

const card = ref<InstanceType<typeof ActivityCard> | null>(null)
defineExpose({ refresh: () => card.value?.refresh() ?? Promise.resolve() })
</script>

<template>
  <div>
    <button
      type="button"
      class="text-sm text-brand-harmony font-semibold hover:underline"
      :aria-expanded="open"
      data-testid="activity-open"
      @click="toggle"
    >{{ open ? 'Close activity' : 'See all activity' }}</button>
    <ActivityCard
      v-if="open"
      ref="card"
      class="mt-3"
      :quarantined="quarantined?.sessions ?? []"
      @open-session="emit('open-session', $event)"
      @open-provider-day="emit('open-provider-day', $event)"
      @retag="emit('retag', $event)"
    />
  </div>
</template>
