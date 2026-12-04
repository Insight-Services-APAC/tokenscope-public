<script setup lang="ts">
import { REPO_TAG_COMMAND } from '#shared/projects/repo-tag-command'

defineProps<{ code: string; name: string }>()
</script>

<template>
  <UiCard data-testid="use-in-repo">
    <UiEyebrow>Use in a repo</UiEyebrow>
    <p class="text-sm text-carbon-2 mt-1">
      To put a repo's AI work on {{ name }}, run this in the repo in Claude Code and pick
      <strong>{{ name }}</strong> (code <code class="text-[11px] bg-calm/40 px-1 rounded" data-testid="use-in-repo-code">{{ code }}</code>).
      It writes a committable <code class="text-[11px] bg-calm/40 px-1 rounded">.tokenscope</code> file and tags the repo.
      Work counts to this project only for people who are members of it, and only in Claude Code sessions started after
      a restart, once the tag has been applied.
    </p>
    <UiCodeBlock class="mt-2" :code="REPO_TAG_COMMAND" data-testid="use-in-repo-command" />
  </UiCard>
</template>
