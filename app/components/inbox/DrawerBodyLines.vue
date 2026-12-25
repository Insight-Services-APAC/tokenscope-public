<script setup lang="ts">
import { computed } from 'vue'
import { appPath } from './drawer-copy'

const props = defineProps<{ body: Record<string, unknown> }>()

interface Line {
  key: string
  text: string
  to: string | null
  note: string | null
  wrote: string | null
}

const lines = computed<Line[]>(() => {
  const raw = Array.isArray(props.body.lines) ? props.body.lines : []
  return raw.map((l, i) => {
    const entry = (l ?? {}) as { conditionId?: string | null; noticeId?: string | null; legacyItemId?: string | null; facts?: Record<string, unknown> }
    const facts = entry.facts ?? {}
    const said = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v : null)
    return {
      key: entry.conditionId ?? entry.noticeId ?? entry.legacyItemId ?? String(i),
      text: said(facts.line) ?? 'Something needs a look',
      to: appPath(typeof facts.href === 'string' ? facts.href : typeof facts.actionHref === 'string' ? facts.actionHref : null),
      note: said(facts.note) ?? said(facts.answer),
      wrote: said(facts.wrote),
    }
  })
})
</script>

<template>
  <ul class="divide-y divide-calm-2" data-testid="drawer-lines">
    <li v-for="l in lines" :key="l.key" class="py-3 text-sm" data-testid="drawer-line">
      <NuxtLink v-if="l.to" :to="l.to" class="font-semibold text-carbon hover:text-brand-harmony underline-offset-2 hover:underline">
        {{ l.text }}
      </NuxtLink>
      <span v-else class="font-semibold text-carbon">{{ l.text }}</span>
      <p v-if="l.note" class="mt-1 text-xs text-carbon-2 whitespace-pre-line" data-testid="drawer-line-note">“{{ l.note }}”</p>
      <p v-if="l.wrote" class="mt-1 break-words text-xs text-carbon-3" data-testid="drawer-line-wrote">You wrote: “{{ l.wrote }}”</p>
    </li>
  </ul>
</template>
