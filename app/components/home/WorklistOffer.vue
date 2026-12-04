<script setup lang="ts">
import { computed } from 'vue'
import UiButton from '../ui/Button.vue'

// why(invariant): null means "not known or not offered here" (still loading, failed, or the feature is off on this install), and an unknown step is never offered as missing. Whether a repo is tagged is not offered at all: a repo tag lives in the repo on the person's device and nothing the server stores says reliably that one exists.
const props = defineProps<{
  projectCount: number
  hasDefaultProject: boolean | null
}>()

const shown = computed(() => props.projectCount > 0 && props.hasDefaultProject === false)
</script>

<template>
  <div v-if="shown" class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2" data-testid="worklist-offer">
    <p class="text-xs text-carbon-2" data-testid="worklist-offer-line">
      To keep this list empty, set a default project: usage you do not tag then counts there.
    </p>
    <UiButton kind="secondary" size="sm" to="/usage" data-testid="worklist-offer-default">
      Set a default project
    </UiButton>
  </div>
</template>
