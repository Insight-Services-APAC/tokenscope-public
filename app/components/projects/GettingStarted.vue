<script setup lang="ts">
import { fmtUsd, fmtUtcDay } from '../../composables/useFormat'
import { REPO_TAG_COMMAND } from '#shared/projects/repo-tag-command'
import type { GettingStarted } from '#shared/projects/getting-started'

defineProps<{ strip: GettingStarted; projectName: string }>()
const emit = defineEmits<{ 'open-members': []; 'open-budget': [] }>()

const dollars = (s: string) => s.replace(/\$(\d+(?:\.\d+)?)/g, (_m, n: string) => fmtUsd(n))
const days = (s: string) => s.replace(/(\d{4}-\d{2}-\d{2})/g, (_m, d: string) => fmtUtcDay(d))
const words = (s: string) => dollars(days(s))
</script>

<template>
  <section aria-labelledby="getting-started-h" data-testid="getting-started">
    <UiCard>
      <UiEyebrow id="getting-started-h">Getting started · day {{ strip.day }} of {{ strip.days }}</UiEyebrow>
      <ul class="grid gap-3 mt-2 list-none p-0 m-0 sm:grid-cols-2 lg:grid-cols-4">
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
    </UiCard>
  </section>
</template>
