<script setup lang="ts">
import { computed, ref, resolveComponent } from 'vue'
import ConnectClientDialog from '../connect/ConnectClientDialog.vue'
import { useConnectConfig } from '../../composables/useConnectConfig'
import { clientMeta, fmtUtcDay } from '../../composables/useFormat'
import { CONNECT_CLIENTS, type ConnectClient, type ConnectGuideKind } from '#shared/connect'
import { CONNECT_TOOLS } from '#shared/usage/provider-capabilities'

export interface ConnectDevice {
  tool: string
  state: string
  lastDay: string | null
}

const props = defineProps<{
  // why(invariant): null while the devices are not known, so no button claims a tool is or is not connected.
  devices: readonly ConnectDevice[] | null
  large?: boolean
}>()

const guide = ref<ConnectGuideKind | null>(null)
const link = resolveComponent('NuxtLink')
const { isEnabled } = useConnectConfig()

type State = 'connected' | 'not-connected' | 'stopped' | 'unknown'
interface Button {
  key: string
  state: State
  label: string
  icon: string
  to?: string
  guide?: ConnectGuideKind
  title: string
}

function buttonsOf(client: ConnectClient): Button[] {
  const row = CONNECT_TOOLS[client]
  const icon = clientMeta(row.tools[0]!).icon
  const mine = (props.devices ?? []).filter((d) => row.tools.includes(d.tool))
  const heard = mine.map((d) => d.lastDay).filter((d): d is string => !!d).sort().at(-1)
  const on = `${mine.length} ${mine.length === 1 ? 'device' : 'devices'}${heard ? `\nLast heard from ${fmtUtcDay(heard)}` : ''}`
  if (props.devices === null) return [{ key: client, state: 'unknown', label: row.label, icon, to: '/account#your-devices', title: 'My devices' }]
  if (mine.some((d) => d.state === 'cannot-send')) {
    return [{ key: client, state: 'stopped', label: `Fix ${row.label}`, icon, to: '/account#your-devices', title: `Stopped sending\n${on}` }]
  }
  if (mine.length) return [{ key: client, state: 'connected', label: row.label, icon, to: '/account#your-devices', title: `Connected on ${on}` }]
  // why(invariant): the large buttons of a first day name each way in; the header's one button goes to all of a client's guides when it has several.
  if (props.large) return row.guides.map((g) => ({ key: g.kind, state: 'not-connected', label: g.label, icon, guide: g.kind, title: 'Not connected yet' }))
  const only = row.guides.length === 1 ? row.guides[0]!.kind : undefined
  return [{ key: client, state: 'not-connected', label: `Connect ${row.label}`, icon, guide: only, to: only ? undefined : '/account#connect-a-tool', title: 'Not connected yet' }]
}

const buttons = computed(() => CONNECT_CLIENTS.filter((c) => isEnabled(c)).flatMap(buttonsOf))
</script>

<template>
  <div class="flex flex-wrap gap-2" data-testid="connect-buttons">
    <component
      :is="b.to ? link : 'button'"
      v-for="b in buttons"
      :key="b.key"
      :to="b.to"
      :type="b.to ? undefined : 'button'"
      class="inline-flex items-center gap-2 rounded-lg border bg-white font-semibold hover:bg-brand-harmony-sheer"
      :class="[large ? 'px-5 py-3.5 text-base' : 'px-3 py-1.5 text-sm', b.state === 'not-connected' ? 'border-dashed border-use-muted text-brand-harmony' : 'border-rule text-carbon']"
      :title="b.title"
      :data-state="b.state"
      :data-testid="`connect-${b.key}`"
      @click="b.guide && (guide = b.guide)"
    >
      <Icon :name="b.icon" :class="large ? 'text-xl' : 'text-base'" aria-hidden="true" />
      <span>{{ b.label }}</span>
      <template v-if="b.state === 'connected'">
        <svg class="h-4 w-4 text-rag-green" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="currentColor" /><path d="M4.7 8.3l2.2 2.2 4.4-4.8" fill="none" class="stroke-white" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" /></svg>
        <span class="sr-only">Connected</span>
      </template>
      <template v-else-if="b.state === 'stopped'">
        <svg class="h-4 w-4 text-rag-amber" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1l7.3 13.5H.7z" fill="currentColor" /><path d="M8 6v4" class="stroke-white" stroke-width="1.7" stroke-linecap="round" /><circle cx="8" cy="12.3" r="1" class="fill-white" /></svg>
        <span class="sr-only">Stopped sending</span>
      </template>
      <svg v-else-if="b.state === 'not-connected'" class="h-3.5 w-3.5" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5v11M2.5 8h11" stroke="currentColor" stroke-width="2" stroke-linecap="round" /></svg>
    </component>
    <ConnectClientDialog v-if="guide" :kind="guide" @close="guide = null" />
  </div>
</template>
