<script setup lang="ts">
import { computed } from 'vue'
import { REPO_TAG_COMMAND, CODEX_REPO_TAG_COMMAND } from '#shared/projects/repo-tag-command'
import { useConnectConfig } from '../../composables/useConnectConfig'

defineProps<{ code: string; name: string; opened?: boolean }>()

const { isEnabled } = useConnectConfig()
const claude = computed(() => isEnabled('claude-code'))
const copilot = computed(() => isEnabled('copilot-cli'))
const codex = computed(() => isEnabled('codex'))
</script>

<template>
  <details class="rounded-lg border border-calm-2 bg-white px-4 py-2.5" :open="opened" data-testid="use-in-repo">
    <summary class="cursor-pointer text-sm font-semibold text-carbon">Use in a repo</summary>
    <p class="text-sm text-carbon-2 mt-1">
      To put a repo's AI work on {{ name }}, run the command for your tool in the repo and pick
      <strong>{{ name }}</strong> (code <code class="text-[11px] bg-calm/40 px-1 rounded" data-testid="use-in-repo-code">{{ code }}</code>).
      It writes a committable <code class="text-[11px] bg-calm/40 px-1 rounded">.tokenscope</code> file and tags the repo.
      Work counts to this project only for people who are members of it, and only in sessions started after
      a restart, once the tag has been applied.
    </p>
    <div v-if="claude" class="mt-2" data-testid="use-in-repo-claude">
      <p class="text-[12px] font-semibold text-carbon">Claude Code</p>
      <UiCodeBlock class="mt-1" :code="REPO_TAG_COMMAND" data-testid="use-in-repo-command" />
    </div>
    <div v-if="copilot" class="mt-2" data-testid="use-in-repo-copilot">
      <p class="text-[12px] font-semibold text-carbon">Copilot CLI</p>
      <p class="text-[12px] text-carbon-2 mt-1">Type <code class="text-[11px] bg-calm/40 px-1 rounded">/</code> and run the TokenScope <strong>project</strong> skill.</p>
    </div>
    <div v-if="codex" class="mt-2" data-testid="use-in-repo-codex">
      <p class="text-[12px] font-semibold text-carbon">OpenAI Codex</p>
      <UiCodeBlock class="mt-1" :code="CODEX_REPO_TAG_COMMAND" data-testid="use-in-repo-command-codex" />
    </div>
  </details>
</template>
