<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { AllowanceAsk } from '#shared/usage/allowance-ask'
import type { CopilotDefaultProject } from '#shared/projects/repo-group'
import type { TagTarget } from '../home/TagSessionDialog.vue'
import CopilotDefaultProjectOffer from '../home/CopilotDefaultProjectOffer.vue'
import RepoGroupOffer from '../home/RepoGroupOffer.vue'
import type { WorklistSummary } from '../home/NeedsTaggingPanel.vue'
import Worklist from './Worklist.vue'
import { useMyProjects } from '../../composables/useMyProjects'
import { useWorklist } from '../../composables/useWorklist'
import { fmtUsd } from '../../composables/useFormat'

// why(invariant): the server says whether the person is asked and which steps in which order; this renders them and computes nothing.
const props = defineProps<{ ask: AllowanceAsk; summary: WorklistSummary; openList?: boolean; atLeast?: boolean }>()
const emit = defineEmits<{ tag: [target: TagTarget]; 'provider-day': [id: string]; changed: [] }>()

const { data: myProjects, refresh: refreshProjects } = useMyProjects()
const projects = computed(() => myProjects.value?.projects ?? [])
const { worklist, unaccounted, refresh: refreshWorklist } = useWorklist()
const { data: copilotDefault, refresh: refreshCopilotDefault } = useLazyFetch<CopilotDefaultProject | null>(
  '/api/v1/me/copilot-default-project',
  { server: false, default: () => null, immediate: props.ask.steps.includes('copilot-default') },
)
const copilotDays = computed(() => unaccounted.value.filter((d) => d.tool.startsWith('copilot')).length)

// why(invariant): "every item" is said only when there is a list of items to answer.
const hasItems = computed(
  () => props.ask.steps.includes('tag-items') && (props.summary.needs_tagging_count > 0 || Number(props.summary.untagged_cost_usd) > 0),
)
const goes = computed(() => {
  const when = [
    ...(props.ask.steps.includes('default-project') ? ['a default project is set'] : []),
    ...(hasItems.value ? ['every item is answered'] : []),
  ]
  return when.length ? ` This goes once ${when.join(' or ')}.` : ''
})

const choosing = ref(props.openList === true)
watch(() => props.openList, (open) => {
  if (open) choosing.value = true
})
const list = ref<InstanceType<typeof Worklist> | null>(null)
const refresh = () => Promise.all([refreshWorklist(), refreshProjects(), list.value?.refresh() ?? Promise.resolve()])
async function changed() {
  await Promise.all([refresh(), props.ask.steps.includes('copilot-default') ? refreshCopilotDefault() : Promise.resolve()])
  emit('changed')
}
defineExpose({ refresh })
</script>

<template>
  <UiCard v-if="ask.asked" accent="harmony" data-testid="allowance-ask">
    <h2 class="text-[15px] font-bold text-carbon">
      {{ atLeast ? 'At least ' : '' }}{{ fmtUsd(ask.open_usd) }} still needs a project, over your {{ fmtUsd(ask.allowance_usd) }} allowance.
    </h2>
    <p class="text-[12px] text-carbon-3 mt-0.5">Allowance: what you can use without a project each month. Going over blocks nothing.</p>
    <ol class="mt-3 space-y-3 text-sm text-carbon-2">
      <li v-for="step in ask.steps" :key="step" :data-testid="`ask-step-${step}`">
        <CopilotDefaultProjectOffer
          v-if="step === 'copilot-default'"
          :projects="projects"
          :current="copilotDefault"
          :copilot-days="copilotDays"
          @changed="changed"
        />
        <p v-else-if="step === 'default-project'">
          Usage you do not tag counts there:
          <NuxtLink to="/usage#default-project" class="text-brand-harmony font-semibold hover:underline">Set a default project</NuxtLink>
        </p>
        <p v-else-if="step === 'ask-assignment'">{{ step === ask.steps[0] ? 'Ask' : 'Or ask' }} a project's manager to assign your usage.</p>
        <RepoGroupOffer
          v-else-if="step === 'bind-repo'"
          :groups="worklist?.repo_groups ?? []"
          :projects="projects"
          :sessions="worklist?.sessions ?? []"
          @changed="changed"
        />
        <p v-else-if="step === 'ask-to-be-added'">
          To join a project, ask its manager.
          <NuxtLink to="/projects/request" class="text-brand-harmony font-semibold hover:underline">Ask for a new project</NuxtLink>
        </p>
        <template v-else-if="step === 'tag-items'">
          <p>
            {{ step === ask.steps[0] ? 'Accept' : 'Then: accept' }} suggestions, leave items off a project (they stay with your Business Unit) or choose for each.
            <button
              type="button"
              class="ml-1 text-brand-harmony font-semibold hover:underline"
              :aria-expanded="choosing"
              data-testid="ask-choose"
              @click="choosing = !choosing"
            >Choose for each</button>
          </p>
          <Worklist
            v-if="choosing"
            ref="list"
            class="mt-3"
            :summary="summary"
            @tag="emit('tag', $event)"
            @provider-day="emit('provider-day', $event)"
            @changed="changed"
          />
        </template>
      </li>
    </ol>
    <p class="text-[12px] text-carbon-3 mt-3">
      Nothing is blocked.{{ goes }}
    </p>
  </UiCard>
</template>
