<script setup lang="ts">
import { computed } from 'vue'
import { appPath } from './drawer-copy'

const props = defineProps<{ body: Record<string, unknown> }>()

interface Line {
  key: string
  text: string
  to: string | null
  note: string | null
}

const lines = computed<Line[]>(() => {
  const raw = Array.isArray(props.body.lines) ? props.body.lines : []
  return raw.map((l, i) => {
    const entry = (l ?? {}) as { conditionId?: string | null; noticeId?: string | null; legacyItemId?: string | null; facts?: Record<string, unknown> }
    const facts = entry.facts ?? {}
    const text = typeof facts.line === 'string' && facts.line.trim() !== '' ? facts.line : 'Something needs a look'
    const note = typeof facts.note === 'string' && facts.note.trim() !== '' ? facts.note : null
    return {
      key: entry.conditionId ?? entry.noticeId ?? entry.legacyItemId ?? String(i),
      text,
      to: appPath(typeof facts.href === 'string' ? facts.href : typeof facts.actionHref === 'string' ? facts.actionHref : null),
      note,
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
    </li>
  </ul>
</template>
