<script setup lang="ts">
import { REPO_TAG_COMMAND } from '#shared/projects/repo-tag-command'

defineProps<{ view: 'project' | 'kind' | 'check' }>()
</script>

<template>
  <details class="mt-4 rounded-xl bg-paper px-4 py-3" :open="view === 'check'" data-testid="sort-where-i-work">
    <summary class="cursor-pointer font-bold">Do it where I work</summary>
    <dl class="mt-2 space-y-2 text-[13px]">
      <template v-if="view === 'project'">
        <div><dt>Tie this repo to a project</dt><dd><code class="break-all font-mono font-semibold text-brand-harmony">{{ REPO_TAG_COMMAND }}</code></dd></div>
        <div><dt>Sort sessions in one go</dt><dd><code class="break-all font-mono font-semibold text-brand-harmony">/plugin:tokenscope:tokenscope:tag</code></dd></div>
      </template>
      <template v-else>
        <div><dt>Label what I'm doing now</dt><dd><code class="break-all font-mono font-semibold text-brand-harmony">/tokenscope:activity review</code></dd></div>
        <div><dt>Fix my last 7 days, in groups</dt><dd><code class="break-all font-mono font-semibold text-brand-harmony">/tokenscope:reclassify</code></dd></div>
      </template>
    </dl>
    <p v-if="view !== 'project'" class="mt-2 text-[13px] text-carbon-3">My own label always beats the automatic one.</p>
  </details>
</template>
