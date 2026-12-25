<script setup lang="ts">
import { computed, ref, useId } from 'vue'
import { fmtUsd, fmtUtcDay } from '../../composables/useFormat'
import { REPO_TAG_COMMAND } from '#shared/projects/repo-tag-command'
import type { GettingStarted } from '#shared/projects/getting-started'

const props = defineProps<{ strip: GettingStarted; projectName: string }>()
const emit = defineEmits<{ 'open-members': []; 'open-budget': [] }>()

const dollars = (s: string) => s.replace(/\$(\d+(?:\.\d+)?)/g, (_m, n: string) => fmtUsd(n))
const days = (s: string) => s.replace(/(\d{4}-\d{2}-\d{2})/g, (_m, d: string) => fmtUtcDay(d))
const words = (s: string) => dollars(days(s))
const done = computed(() => props.strip.checks.filter((c) => c.ok).length)
const open = ref(false)
const stepsId = useId()
</script>

<template>
  <section aria-labelledby="getting-started-h" class="rounded-2xl bg-white px-4 py-2.5 sm:px-5" style="box-shadow: var(--shadow-kit)" data-testid="getting-started">
    <div class="flex flex-wrap items-center gap-x-4 gap-y-1">
      <h2 id="getting-started-h" class="m-0 text-[14px] font-bold text-carbon">Getting started</h2>
      <p class="m-0 mr-auto text-[13px] text-carbon-2" data-testid="getting-started-count">{{ done }} of {{ strip.checks.length }} set up · day {{ strip.day }} of {{ strip.days }}</p>
      <button type="button" class="text-[13px] font-semibold text-brand-harmony underline" :aria-expanded="open" :aria-controls="open ? stepsId : undefined" data-testid="getting-started-open" @click="open = !open">
        {{ open ? 'Hide the steps' : 'Show the steps' }}
      </button>
    </div>
    <div v-if="open" :id="stepsId">
      <ul class="grid grid-cols-1 gap-3 mt-2 list-none p-0 m-0 sm:grid-cols-2 lg:grid-cols-4">
        <li
          v-for="c in strip.checks"
          :key="c.key"
          class="rounded-md border px-3 py-2"
          :class="c.ok ? 'border-calm-2' : 'border-brand-hunger/40 bg-brand-hunger-sheer'"
          :data-testid="`getting-started-${c.key}`"
          :data-ok="c.ok"
        >
          <div class="text-[13px] font-bold text-carbon">
            <span aria-hidden="true">{{ c.ok ? '\u2713' : '\u25CB' }}</span>
            <span class="sr-only">{{ c.ok ? 'Done: ' : 'Not done yet: ' }}</span>
            {{ words(c.title) }}
          </div>
          <p v-if="c.detail" class="text-[12px] text-carbon-2 mt-0.5">{{ words(c.detail) }}</p>
          <button
            v-if="c.action === 'set-budget'"
            type="button"
            class="mt-1 text-[12px] font-semibold text-brand-harmony underline"
            data-testid="getting-started-set-budget"
            @click="emit('open-budget')"
          >
            Set a budget
          </button>
          <button
            v-else-if="c.action === 'open-members'"
            type="button"
            class="mt-1 text-[12px] font-semibold text-brand-harmony underline"
            data-testid="getting-started-see-members"
            @click="emit('open-members')"
          >
            See the members
          </button>
          <UiCodeBlock v-else-if="c.action === 'copy-command'" class="mt-2" :code="REPO_TAG_COMMAND" data-testid="getting-started-command" />
        </li>
      </ul>
      <p class="text-[11px] text-carbon-3 mt-2">
        Shown to this project's managers for its first {{ strip.days }} UTC days, or until all four are done. Each check reads the
        live figures, so one that comes undone inside the window shows again.
      </p>
    </div>
  </section>
</template>
