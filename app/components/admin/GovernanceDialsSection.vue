<script setup lang="ts">
import AdminResultToast from './AdminResultToast.vue'
import { useResultToast } from '../../composables/useResultToast'
import { ref, computed, watch } from 'vue'
import UiCard from '../ui/Card.vue'
import UiEyebrow from '../ui/Eyebrow.vue'
import UiBadge from '../ui/Badge.vue'
import UiButton from '../ui/Button.vue'
import UiAuxFetchError from '../ui/AuxFetchError.vue'
import { apiErrorDetail } from '../../composables/useApiError'
import {
  GOVERNANCE_SETTING_META,
  displayToStored,
  formatGovernanceValue,
  governanceValueProblem,
  storedToDisplay,
  type GovernanceMetaKey,
  type GovernanceUnit,
} from '#shared/governance/settings-meta'

export interface GovernanceDialsData {
  keys: string[]
  switch_keys?: string[]
  platform_only_keys?: string[]
  platform: { key: string; value: number; updated_at: string }[]
  region_overrides: {
    key: string
    region_id: string
    region_code: string
    value: number
    updated_at: string
  }[]
}

export interface GovernanceRegionOption {
  id: string
  code: string
  display_name: string
}

const props = defineProps<{
  data: GovernanceDialsData | null
  regions: GovernanceRegionOption[]
  orgWide: boolean
  regionId: string | null
  regionCode: string | null
  regionsError?: unknown
}>()

const emit = defineEmits<{ saved: []; retryRegions: []; 'update:dirty': [boolean] }>()

const DIAL_META: Record<string, { label: string; explanation: string; suffix: string }> = {
  'velocity.spike_threshold': {
    label: 'Spending fast',
    explanation:
      "Alert a person when this week's spend is this much higher than the average of their last four weeks.",
    suffix: '% above',
  },
  'reconciliation.gap_threshold': {
    label: 'Usage not recorded',
    explanation:
      'Alert a person when this share of what Anthropic reports for them this month has no recorded session, or when their recorded sessions exceed it by this share.',
    suffix: '%',
  },
  'reconciliation.epsilon_usd': {
    label: 'Amounts treated as equal',
    explanation: "A difference of this much or less between our figure and the provider's counts as a match.",
    suffix: 'US dollars',
  },
  'reconciliation.lag_buffer_hours': {
    label: 'Wait before comparing',
    explanation:
      "Providers report late. Where our figure is above the provider's, a day counts as final only once it ended this many hours ago.",
    suffix: 'hours',
  },
  'placement.default_unit_warn_threshold': {
    label: 'Catch-all unit warning',
    explanation:
      'How many people may sit in a region’s catch-all unit, without reporting to its owner, before the region page warns. It differs by organisation.',
    suffix: 'people',
  },
  'projects.pm_own_region_only': {
    label: 'Project Managers create only in their own region',
    explanation:
      'When on, someone on the Project managers list can create projects only in the region they are placed in now. Admins and approved project requests are not affected.',
    suffix: '',
  },
  'work.assistant_source': {
    label: 'Let the assistant say what the work is (opt in)',
    explanation:
      "TokenScope's tools ask the person's AI model to record the kind of work and work item as it changes. About 2 US cents per call made on its own turn. Each person can turn it off for their own sessions from /tokenscope:status.",
    suffix: '',
  },
  'work.detection_source': {
    label: 'Detect the kind of work from git and commands',
    explanation:
      'The plugin reads branch names, commit subjects, file paths and command names, never prompts or code, and records the kind of work. No model, no tokens. On by default; when it starts, and your own rules, are on Settings, Classification. Each person can turn it off for their own sessions from /tokenscope:status.',
    suffix: '',
  },
}

// why(invariant): the date the detection switch turns on from belongs to the Classification page, where the switch and the date change together.
const DETECTION_ON_FROM_KEY = 'work.detection_on_from'
const KIND_OF_WORK_KEYS: readonly string[] = ['work.assistant_source', 'work.detection_source']

const COMPANY = 'company default'
const selectedScope = ref<string>('platform')
const scopeKey = computed<string>(() => {
  if (!props.orgWide) return props.regionId ?? 'none'
  return selectedScope.value
})

function regionName(regionId: string): string {
  const r = props.regions.find((x) => x.id === regionId)
  if (r) return r.display_name
  return regionId === props.regionId && props.regionCode ? props.regionCode : 'this region'
}

function metaOf(key: string) {
  return GOVERNANCE_SETTING_META[key as GovernanceMetaKey] ?? null
}

interface Original {
  platform: number | null
  override: number | null
  effective: number | null
  locked: boolean
}

function originalAt(scope: string, key: string): Original {
  const d = props.data
  const platform = d?.platform.find((p) => p.key === key)?.value ?? null
  const platformOnly = d?.platform_only_keys?.includes(key) ?? false
  const regionScoped = scope !== 'platform'
  const override = regionScoped && !platformOnly
    ? d?.region_overrides.find((o) => o.key === key && o.region_id === scope)?.value ?? null
    : null
  return { platform, override, effective: override ?? platform, locked: regionScoped && platformOnly }
}

interface DialRow {
  key: string
  edit: string
  label: string
  explanation: string
  suffix: string
  unit: GovernanceUnit
  original: Original
  shown: number | null
  problem: string | null
  willClear: boolean
  changed: boolean
  inForce: string
  source: string
  kindOfWork: boolean
  companyNote: string | null
}

const edits = ref<Record<string, number | null>>({})
const clears = ref<Record<string, true>>({})

function dropEdit(k: string) {
  edits.value = Object.fromEntries(Object.entries(edits.value).filter(([key]) => key !== k))
}
function dropClear(k: string) {
  clears.value = Object.fromEntries(Object.entries(clears.value).filter(([key]) => key !== k)) as Record<string, true>
}
const editKey = (scope: string, key: string) => `${scope}::${key}`

function changedAt(scope: string, key: string): boolean {
  const k = editKey(scope, key)
  return k in edits.value || k in clears.value
}

const rows = computed<DialRow[]>(() => {
  const d = props.data
  if (!d) return []
  const scope = scopeKey.value
  return d.keys.filter((key) => key !== DETECTION_ON_FROM_KEY).map((key) => {
    const meta = DIAL_META[key] ?? { label: key, explanation: '', suffix: '' }
    const m = metaOf(key)
    const unit: GovernanceUnit = m?.unit ?? 'hours'
    const original = originalAt(scope, key)
    const k = editKey(scope, key)
    const willClear = k in clears.value
    const origShown = original.effective === null ? null : storedToDisplay(unit, original.effective)
    const shown = willClear
      ? (original.platform === null ? null : storedToDisplay(unit, original.platform))
      : k in edits.value ? edits.value[k]! : origShown
    const hasEdit = k in edits.value
    const regionLabel = scope !== 'platform' ? regionName(scope) : COMPANY
    const stored = (v: number | null) => (v === null ? 'not set' : formatGovernanceValue(unit, v))
    return {
      key,
      edit: k,
      label: meta.label,
      explanation: meta.explanation,
      suffix: meta.suffix,
      unit,
      original,
      shown: shown ?? null,
      problem: m && hasEdit ? governanceValueProblem(m, edits.value[k]) : null,
      willClear,
      changed: hasEdit || willClear,
      kindOfWork: KIND_OF_WORK_KEYS.includes(key),
      inForce: stored(original.effective),
      source: original.override !== null ? regionLabel : COMPANY,
      companyNote: original.override !== null && original.platform !== null
        ? `Company default: ${formatGovernanceValue(unit, original.platform)}`
        : null,
    }
  })
})

function setEdit(row: DialRow, raw: number | null) {
  const k = row.edit
  dropClear(k)
  const orig = row.original.effective === null ? null : storedToDisplay(row.unit, row.original.effective)
  if (raw !== null && raw === orig) {
    dropEdit(k)
  } else {
    edits.value[k] = raw
  }
}

function onNumberInput(row: DialRow, e: Event) {
  const text = (e.target as HTMLInputElement).value
  setEdit(row, text.trim() === '' ? null : Number(text))
}

function useCompanyDefault(row: DialRow) {
  dropEdit(row.edit)
  clears.value[row.edit] = true
}

function keepRegionValue(row: DialRow) {
  dropClear(row.edit)
}

function discard() {
  edits.value = {}
  clears.value = {}
}

interface Change {
  id: string
  scope: string
  key: string
  op: 'set' | 'clear'
  stored: number | null
  line: string
}

const changes = computed<Change[]>(() => {
  const d = props.data
  if (!d) return []
  const out: Change[] = []
  const scopes = new Set<string>()
  for (const k of [...Object.keys(edits.value), ...Object.keys(clears.value)]) scopes.add(k.split('::')[0]!)
  for (const key of d.keys) {
    for (const scope of scopes) {
      if (!changedAt(scope, key)) continue
      const meta = DIAL_META[key]
      const unit = metaOf(key)?.unit ?? 'hours'
      const orig = originalAt(scope, key)
      const where = scope === 'platform' ? 'company default' : regionName(scope)
      const label = meta?.label ?? key
      const id = editKey(scope, key)
      const from = orig.effective === null ? 'not set' : formatGovernanceValue(unit, orig.effective)
      if (id in clears.value) {
        const back = orig.platform === null ? 'the company default' : `the company default (${formatGovernanceValue(unit, orig.platform)})`
        out.push({ id, scope, key, op: 'clear', stored: null, line: `${label}, ${where}: from ${from} back to ${back}` })
      } else {
        const shown = edits.value[id]
        if (shown === null || shown === undefined) continue
        const stored = displayToStored(unit, shown)
        out.push({ id, scope, key, op: 'set', stored, line: `${label}, ${where}: from ${from} to ${formatGovernanceValue(unit, stored)}` })
      }
    }
  }
  return out
})

const dirty = computed(() => Object.keys(edits.value).length + Object.keys(clears.value).length > 0)
watch(dirty, (v) => emit('update:dirty', v), { immediate: true })

const invalid = computed(() =>
  Object.keys(edits.value).some((k) => {
    const m = metaOf(k.split('::')[1]!)
    return !!m && governanceValueProblem(m, edits.value[k]) !== null
  }),
)

const { toast, flashToast, dismissToast } = useResultToast()
const saving = ref(false)

async function save() {
  if (!dirty.value || invalid.value || saving.value) return
  if (!props.orgWide && !props.regionId) {
    flashToast('err', 'No region assigned to this session.')
    return
  }
  saving.value = true
  const done: string[] = []
  const failed: string[] = []
  const pending = [...changes.value]
  try {
    for (const c of pending) {
      try {
        if (c.op === 'clear') {
          await $fetch('/api/v1/admin/governance-settings', {
            method: 'DELETE',
            query: { key: c.key, region_id: c.scope },
          })
          dropClear(c.id)
        } else {
          await $fetch('/api/v1/admin/governance-settings', {
            method: 'PUT',
            body: c.scope === 'platform'
              ? { key: c.key, scope_type: 'platform', value: c.stored }
              : { key: c.key, scope_type: 'region', region_id: c.scope, value: c.stored },
          })
          dropEdit(c.id)
        }
        done.push(c.line)
      } catch (err) {
        failed.push(`${c.line}: ${apiErrorDetail(err, 'Save refused.')}`)
      }
    }
  } finally {
    saving.value = false
  }
  if (done.length > 0) emit('saved')
  if (failed.length > 0) {
    flashToast(
      'err',
      `${done.length > 0 ? `${done.length} saved. ` : ''}Not saved: ${failed.join('; ')}`,
    )
  } else {
    flashToast('ok', done.length === 1 ? 'Saved 1 change.' : `Saved ${done.length} changes.`)
  }
}

const scopeLabel = computed(() => {
  if (!props.orgWide) return props.regionCode ? `your region (${props.regionCode})` : 'your region'
  if (selectedScope.value === 'platform') return 'the company default'
  return regionName(selectedScope.value)
})
</script>

<template>
  <UiCard accent="harmony" data-testid="settings-governance-dials">
    <UiEyebrow>Detection thresholds</UiEyebrow>
    <h2 class="text-lg font-bold text-carbon mt-1 mb-1">When TokenScope raises an alert</h2>
    <p class="text-xs text-carbon-3 mb-4 leading-relaxed">
      Spending fast, the catch-all unit warning and the two kind-of-work switches can be set for one
      region; a region value is used instead of the company default. The other settings apply
      company-wide. You are changing
      <span class="font-semibold">{{ scopeLabel }}</span>. Nothing is saved until you press Save.
    </p>

    <AdminResultToast :toast="toast" testid="settings-governance-toast" @dismiss="dismissToast" />

    <div v-if="orgWide" class="mb-4">
      <label for="governance-scope" class="text-[12px] font-semibold text-carbon block mb-1">
        Change settings for
      </label>
      <select
        id="governance-scope"
        v-model="selectedScope"
        :disabled="!!regionsError"
        class="px-3 py-2 text-sm border border-calm-2 rounded-md bg-white disabled:bg-calm/40 disabled:cursor-not-allowed"
        data-testid="settings-governance-scope"
      >
        <option value="platform">The whole company (default)</option>
        <option v-for="r in regions" :key="r.id" :value="r.id">
          {{ r.display_name }} only
        </option>
      </select>
      <UiAuxFetchError
        :error="regionsError"
        label="regions"
        testid="settings-governance-regions-error"
        @retry="emit('retryRegions')"
      />
    </div>

    <p v-if="!data" class="text-sm text-carbon-3 italic">Loading settings…</p>
    <div v-else class="divide-y divide-calm-2">
      <div
        v-for="(row, i) in rows"
        :key="row.key"
        class="py-4 first:pt-0 last:pb-0"
        :data-testid="`governance-dial-${row.key}`"
      >
        <template v-if="row.kindOfWork && !rows[i - 1]?.kindOfWork">
          <h3 class="text-sm font-bold text-carbon mb-1" data-testid="governance-kind-of-work-heading">Kind of work</h3>
          <p class="text-xs text-carbon-3 mb-3 leading-relaxed">
            Both are off until you turn them on, and a region can turn either on for itself. What a person says
            themselves always wins over both.
          </p>
        </template>
        <div class="grid gap-x-8 gap-y-2 md:grid-cols-[minmax(0,1fr)_minmax(0,240px)_minmax(0,300px)] items-start">
          <div class="min-w-0">
            <label v-if="!row.original.locked" class="block text-sm font-semibold text-carbon" :for="`governance-input-${row.key}`">{{ row.label }}</label>
            <div v-else class="text-sm font-semibold text-carbon">{{ row.label }}</div>
            <div class="text-xs text-carbon-3 leading-relaxed mt-0.5">{{ row.explanation }}</div>
          </div>

          <div class="text-xs min-w-0">
            <div class="flex flex-wrap items-center gap-2">
              <span
                class="text-sm font-bold text-carbon"
                :data-testid="`governance-effective-${row.key}`"
              >{{ row.inForce }}</span>
              <UiBadge
                :kind="row.original.override !== null ? 'rag-amber' : 'neutral'"
                :data-testid="`governance-source-${row.key}`"
              >{{ row.source }}</UiBadge>
            </div>
            <div
              v-if="row.companyNote"
              class="text-carbon-3 mt-1"
              :data-testid="`governance-company-${row.key}`"
            >{{ row.companyNote }}</div>
          </div>

          <div class="min-w-0">
            <p
              v-if="row.original.locked"
              class="text-xs text-carbon-3 italic"
              :data-testid="`governance-locked-${row.key}`"
            >
              This setting applies to the whole company. {{ orgWide ? 'Choose "The whole company" above to change it.' : 'Your admin for the whole company sets it.' }}
            </p>
            <template v-else>
              <label v-if="row.unit === 'switch'" class="flex items-center gap-2 text-sm text-carbon cursor-pointer">
                <input
                  :id="`governance-input-${row.key}`"
                  type="checkbox"
                  role="switch"
                  :checked="row.shown === 1"
                  :data-testid="`governance-input-${row.key}`"
                  @change="setEdit(row, ($event.target as HTMLInputElement).checked ? 1 : 0)"
                >
                {{ row.shown === 1 ? 'On' : 'Off' }}
              </label>
              <div v-else class="flex items-center gap-2">
                <input
                  :id="`governance-input-${row.key}`"
                  type="number"
                  step="any"
                  inputmode="decimal"
                  :value="row.shown ?? ''"
                  :disabled="row.willClear"
                  :aria-invalid="row.problem ? 'true' : undefined"
                  class="w-24 px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony disabled:bg-calm-1 disabled:text-carbon-3"
                  :data-testid="`governance-input-${row.key}`"
                  @input="onNumberInput(row, $event)"
                >
                <span class="text-sm text-carbon-2">{{ row.suffix }}</span>
              </div>
              <p v-if="row.problem" class="text-xs text-rag-red mt-1" role="alert" :data-testid="`governance-problem-${row.key}`">
                {{ row.problem }}
              </p>
              <div v-if="row.original.override !== null || row.willClear" class="mt-2">
                <button
                  v-if="!row.willClear"
                  type="button"
                  class="text-xs font-semibold text-brand-harmony underline focus-visible:outline-2 focus-visible:outline-brand-harmony"
                  :data-testid="`governance-use-default-${row.key}`"
                  @click="useCompanyDefault(row)"
                >Use the company default</button>
                <button
                  v-else
                  type="button"
                  class="text-xs font-semibold text-brand-harmony underline focus-visible:outline-2 focus-visible:outline-brand-harmony"
                  :data-testid="`governance-keep-region-${row.key}`"
                  @click="keepRegionValue(row)"
                >Keep the region value</button>
              </div>
            </template>
          </div>
        </div>
      </div>
    </div>

    <div
      v-if="data"
      class="mt-6 pt-4 border-t border-calm-2"
      data-testid="governance-save-bar"
    >
      <div v-if="changes.length > 0" data-testid="governance-changes">
        <div class="text-xs font-semibold text-carbon mb-1">
          {{ changes.length === 1 ? '1 change to save' : `${changes.length} changes to save` }}
        </div>
        <ul class="list-disc pl-5 text-xs text-carbon-2 space-y-0.5 mb-3">
          <li v-for="c in changes" :key="c.id">{{ c.line }}</li>
        </ul>
      </div>
      <p v-else class="text-xs text-carbon-3 mb-3">No changes yet.</p>
      <div class="flex items-center gap-3">
        <UiButton
          kind="primary"
          size="sm"
          :disabled="!dirty || invalid || saving"
          data-testid="governance-save"
          @click="save"
        >
          {{ saving ? 'Saving…' : 'Save' }}
        </UiButton>
        <UiButton
          v-if="dirty"
          kind="secondary"
          size="sm"
          :disabled="saving"
          data-testid="governance-discard"
          @click="discard"
        >
          Discard changes
        </UiButton>
      </div>
    </div>
  </UiCard>
</template>
