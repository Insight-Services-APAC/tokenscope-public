<script setup lang="ts">
import { computed, ref } from 'vue'
import ConnectClientDialog from '../connect/ConnectClientDialog.vue'
import { clientMeta } from '../../composables/useFormat'
import { useConnectConfig } from '../../composables/useConnectConfig'
import type { ConnectGuideKind } from '#shared/connect'

// why(invariant): the amount is null when the person has usage and no part of this month's can be stated.
defineProps<{ usage: { amount: string | null; unpriced: boolean } | null }>()

const guide = ref<ConnectGuideKind | null>(null)
const { isEnabled } = useConnectConfig()
const CHOICES: { kind: ConnectGuideKind; client: 'claude-code' | 'copilot-cli' | 'codex'; label: string }[] = [
  { kind: 'claude-desktop', client: 'claude-code', label: 'Connect Claude Desktop' },
  { kind: 'claude-cli', client: 'claude-code', label: 'Connect Claude Code CLI' },
  { kind: 'copilot-cli', client: 'copilot-cli', label: 'Connect Copilot' },
  { kind: 'codex', client: 'codex', label: 'Connect Codex' },
]
const TESTID: Record<string, string> = {
  'claude-desktop': 'onboarding-connect-desktop',
  'claude-cli': 'onboarding-connect-claude',
  'copilot-cli': 'onboarding-connect-copilot',
  codex: 'onboarding-connect-codex',
}
const offered = computed(() => CHOICES.filter((c) => isEnabled(c.client)))
</script>

<template>
  <UiCard accent="harmony" data-testid="onboarding-cta">
    <h2 v-if="usage" class="text-lg font-bold text-carbon" data-testid="onboarding-headline-provider-only">
      We can see your usage from your provider, but nothing is being emitted from your machine yet.
    </h2>
    <h2 v-else class="text-lg font-bold text-carbon" data-testid="onboarding-headline-new">
      Connect a tool and your usage shows here by itself.
    </h2>
    <p v-if="usage" class="text-sm text-carbon-2 mt-1.5">
      <template v-if="usage.amount">Your provider reports {{ usage.amount }} this month, so your spend is already counted.</template>
      <template v-else-if="usage.unpriced">Your provider reports usage this month that has no price yet.</template> What is missing is the
      session detail (which project, which model, which conversation), and that only arrives once you connect a client on
      this machine.
    </p>
    <div class="flex flex-wrap items-center gap-2 mt-3">
      <UiButton v-for="c in offered" :key="c.kind" kind="secondary" size="sm" :data-testid="TESTID[c.kind]" @click="guide = c.kind">
        <Icon :name="clientMeta(c.client).icon" class="text-base" aria-hidden="true" />
        {{ c.label }}
      </UiButton>
    </div>
    <p class="text-sm text-carbon-2 mt-3">
      Full step-by-step guides live on your
      <NuxtLink to="/account" class="text-brand-harmony font-semibold hover:underline">account page</NuxtLink>.
    </p>
    <ConnectClientDialog :kind="guide" @close="guide = null" />
  </UiCard>
</template>
