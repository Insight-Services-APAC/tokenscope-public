<script setup lang="ts">
export interface PersonalRemovalData {
  enabled: boolean
  retentionMonths: number
  refused: 'retention-too-short' | null
  cutoff: string | null
  perRunLimit: number
  wouldRemove: number
  alreadyRemoved: number
  kept: { key: string; label: string; count: number }[]
  lastRun: { finishedAt: string; removed: number; eligible: number } | null
}

defineProps<{ data: PersonalRemovalData }>()
</script>

<template>
  <div class="flex flex-col gap-3" data-testid="admin-personal-removal">
    <p class="text-xs text-carbon-3 max-w-2xl" data-testid="personal-removal-intro">
      A person who never signed in, has no confirmed device, holds no seat, role or grant, is gone from the directory and
      has had no use for {{ data.retentionMonths }} months loses their name, email and directory details. Their record
      stays, so no total, bill or Business Unit figure changes. Removal is
      <strong>{{ data.enabled ? 'on' : 'off' }}</strong>
      <span v-if="!data.enabled"> (switch it on with PERSONAL_FIELD_REMOVAL_ENABLED=true in the deployment settings: see Background Workers in the TokenScope guide)</span>.
    </p>
    <p class="text-xs text-carbon-3 max-w-2xl" data-testid="personal-removal-key-note">
      A pseudonymous key is kept so a returning person is matched to their row. The key is a keyed hash of their email
      and names nobody on its own. If their email changes, the signing key is rotated or lost, or they return only as a
      GitHub login, they are not matched and get a new row; nothing is lost or merged. A returning person is refilled
      when they sign in, when the directory lists them again, or when a bill or usage arrives for their email.
    </p>
    <p v-if="data.refused" class="text-sm text-rag-red" role="alert" data-testid="personal-removal-refused">
      The retention window is shorter than 12 months, so nobody is removed.
    </p>
    <template v-else>
      <p class="text-sm" data-testid="personal-removal-counts">
        <strong>{{ data.wouldRemove }}</strong>
        {{ data.wouldRemove === 1 ? 'person' : 'people' }} would be affected by the next run
        (up to {{ data.perRunLimit }} a run). {{ data.alreadyRemoved }} already removed.
        <span v-if="data.cutoff">Only people with no use since {{ data.cutoff }}.</span>
      </p>
      <p v-if="data.lastRun" class="text-xs text-carbon-3" data-testid="personal-removal-last-run">
        Last run {{ data.lastRun.finishedAt.slice(0, 10) }}: removed {{ data.lastRun.removed }} of
        {{ data.lastRun.eligible }} that qualified.
      </p>
      <div v-if="data.kept.length" data-testid="personal-removal-kept">
        <h3 class="text-sm font-bold text-carbon">Why everyone else is kept</h3>
        <p class="text-xs text-carbon-3">Each person is counted once, under the first reason that applies.</p>
        <ul class="divide-y divide-calm-2">
          <li
            v-for="k in data.kept"
            :key="k.key"
            class="py-1 flex gap-3 text-sm"
            :data-testid="`personal-removal-kept-${k.key}`"
          >
            <span class="font-mono w-14 shrink-0 text-right">{{ k.count }}</span>
            <span>{{ k.label }}</span>
          </li>
        </ul>
      </div>
    </template>
  </div>
</template>
