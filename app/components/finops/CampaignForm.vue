<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  AUDIENCE_KINDS,
  CAMPAIGN_CHECKPOINTS,
  LEVER_MEASURES,
  MEASURE_LABELS,
  MEASURE_UNIT,
  SECOND_MEASURE,
  type AudienceKind,
  type CampaignOptionsBody,
} from '#shared/finops/campaigns'
import { CAMPAIGN_MIN_AUDIENCE } from '#shared/finops/levers'
import { CAMPAIGN_ASK_MAX, CAMPAIGN_NAME_MAX } from '#shared/schemas/finops-campaign'
import UiButton from '../ui/Button.vue'
import { formatDay } from '../../utils/finops-format'
import {
  AUDIENCE_KIND_LABEL,
  CACHE_REUSE_NOTE,
  MEASURE_SOURCE_NOTE,
  MEMBERSHIP_NOTE,
  PROJECT_AUDIENCE_NOTE,
  targetText,
} from '../../utils/finops-campaign'
import { earliestDecisionDay, formErrors, parseTarget, type CampaignFormState } from '../../utils/finops-campaign-form'

const props = defineProps<{
  options: CampaignOptionsBody
  initial: CampaignFormState
  locked: boolean
  submitLabel: string
  saving: boolean
  error: string | null
  cancelTo: string
}>()
const emit = defineEmits<{ submit: [form: CampaignFormState] }>()

const form = ref<CampaignFormState>({ ...props.initial })
const tried = ref(false)
const errors = computed(() => formErrors(form.value))
const shown = (k: keyof CampaignFormState) => (tried.value ? errors.value[k] : undefined)

const leverMeasures = computed(() => {
  const l = form.value.lever
  if (!l) return []
  return props.options.levers.find((o) => o.lever === l)?.measures ?? [...LEVER_MEASURES[l]]
})
watch(
  () => form.value.lever,
  (l, before) => {
    if (props.locked || !l || l === before) return
    if (!form.value.measure || !leverMeasures.value.includes(form.value.measure)) form.value.measure = leverMeasures.value[0] ?? ''
  },
)
watch(
  () => form.value.audienceKind,
  (k, before) => {
    if (!props.locked && k !== before) form.value.audienceId = ''
  },
)

const unit = computed(() => (form.value.measure ? MEASURE_UNIT[form.value.measure] : 'share'))
const audienceChoices = computed<{ id: string; label: string; disabled?: boolean }[]>(() => {
  switch (form.value.audienceKind) {
    case 'region':
      return props.options.regions.map((r) => ({ id: r.id, label: r.name }))
    case 'unit':
      return props.options.units.map((u) => ({ id: u.id, label: `${u.name} (${u.regionName})` }))
    case 'project':
      return props.options.projects.map((p) => ({ id: p.id, label: `${p.code} ${p.name}` }))
    case 'group':
      return props.options.groups.map((g) => ({
        id: g.oid,
        label: `Reporting line of ${g.name}, ${g.people} ${g.people === 1 ? 'person' : 'people'}`,
        disabled: g.people < CAMPAIGN_MIN_AUDIENCE,
      }))
    default:
      return []
  }
})
const audienceSummary = computed(() => {
  const k = form.value.audienceKind
  if (k === 'organisation') return AUDIENCE_KIND_LABEL.organisation
  const c = audienceChoices.value.find((o) => o.id === form.value.audienceId)
  return c ? `${AUDIENCE_KIND_LABEL[k]}: ${c.label}` : AUDIENCE_KIND_LABEL[k]
})
const leverLabel = computed(() => {
  const name = props.options.levers.find((l) => l.lever === form.value.lever)?.name
  return name ? `${form.value.lever} ${name}` : form.value.lever
})
const lockedTarget = computed(() => {
  const v = parseTarget(form.value.measure, form.value.targetText)
  return form.value.measure && v !== null ? targetText(form.value.measure, { value: v, byDay: form.value.targetByDay }) : ''
})

function submit() {
  tried.value = true
  if (Object.keys(errors.value).length) return
  emit('submit', { ...form.value })
}

const inputClass = 'mt-1 w-full px-3 py-2 text-sm border rounded-md bg-white focus:border-brand-harmony'
const border = (k: keyof CampaignFormState) => (shown(k) ? 'border-rag-red' : 'border-calm-2')
const kindLabel = (k: AudienceKind) => AUDIENCE_KIND_LABEL[k]
</script>

<template>
  <form class="space-y-6" novalidate data-testid="campaign-form" @submit.prevent="submit">
    <UiCard>
      <h2 class="text-lg font-bold text-carbon m-0 mb-4">The campaign</h2>
      <div class="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-4">
        <div>
          <label for="cf-name" class="text-[12px] font-semibold text-carbon">Name</label>
          <input id="cf-name" v-model="form.name" type="text" :maxlength="CAMPAIGN_NAME_MAX" :class="[inputClass, border('name')]" :aria-invalid="!!shown('name')" aria-describedby="cf-name-error" data-testid="campaign-form-name">
          <p id="cf-name-error" class="text-xs text-rag-red m-0 mt-1">{{ shown('name') }}</p>
        </div>
        <div>
          <label for="cf-owner" class="text-[12px] font-semibold text-carbon">Owner</label>
          <select id="cf-owner" v-model="form.ownerTeammateId" :class="[inputClass, border('ownerTeammateId')]" :aria-invalid="!!shown('ownerTeammateId')" aria-describedby="cf-owner-error" data-testid="campaign-form-owner">
            <option value="" disabled>Choose the owner</option>
            <option v-for="o in options.owners" :key="o.teammateId" :value="o.teammateId">{{ o.name }}</option>
          </select>
          <p id="cf-owner-error" class="text-xs text-rag-red m-0 mt-1">{{ shown('ownerTeammateId') }}</p>
        </div>
        <div class="md:col-span-2">
          <label for="cf-ask" class="text-[12px] font-semibold text-carbon">What it asks people to do</label>
          <textarea id="cf-ask" v-model="form.ask" rows="2" :maxlength="CAMPAIGN_ASK_MAX" :class="[inputClass, border('ask')]" :aria-invalid="!!shown('ask')" aria-describedby="cf-ask-hint cf-ask-error" data-testid="campaign-form-ask" />
          <p id="cf-ask-hint" class="text-xs text-carbon-2 m-0 mt-1">People in the audience read this on My usage.</p>
          <p id="cf-ask-error" class="text-xs text-rag-red m-0">{{ shown('ask') }}</p>
        </div>
      </div>
    </UiCard>

    <UiCard v-if="locked" data-testid="campaign-form-locked">
      <h2 class="text-lg font-bold text-carbon m-0">What it measures, for whom and when</h2>
      <p class="text-sm text-carbon-2 m-0 mt-1 mb-4" data-testid="campaign-form-locked-why">
        These are locked because the campaign started on {{ formatDay(form.startDay) }}. Changing them now would compare different things before and after the start. To measure something else, start a new campaign.
      </p>
      <dl class="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-3 m-0 text-sm">
        <div><dt class="text-[11px] font-bold uppercase tracking-[0.8px] text-carbon-2">Lever</dt><dd class="m-0 font-semibold text-carbon">{{ leverLabel }}</dd></div>
        <div><dt class="text-[11px] font-bold uppercase tracking-[0.8px] text-carbon-2">Target</dt><dd class="m-0 font-semibold text-carbon">{{ lockedTarget }}</dd></div>
        <div><dt class="text-[11px] font-bold uppercase tracking-[0.8px] text-carbon-2">Start</dt><dd class="m-0 font-semibold text-carbon">{{ formatDay(form.startDay) }}</dd></div>
        <div><dt class="text-[11px] font-bold uppercase tracking-[0.8px] text-carbon-2">Decision</dt><dd class="m-0 font-semibold text-carbon">{{ formatDay(form.decisionDay) }}</dd></div>
        <div class="md:col-span-2"><dt class="text-[11px] font-bold uppercase tracking-[0.8px] text-carbon-2">Audience</dt><dd class="m-0 font-semibold text-carbon">{{ audienceSummary }}</dd></div>
      </dl>
    </UiCard>

    <template v-else>
      <UiCard>
        <h2 class="text-lg font-bold text-carbon m-0 mb-4">What it measures</h2>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-4">
          <div>
            <label for="cf-lever" class="text-[12px] font-semibold text-carbon">Lever</label>
            <select id="cf-lever" v-model="form.lever" :class="[inputClass, border('lever')]" :aria-invalid="!!shown('lever')" aria-describedby="cf-lever-error" data-testid="campaign-form-lever">
              <option value="" disabled>Choose a lever</option>
              <option v-for="l in options.levers" :key="l.lever" :value="l.lever">{{ l.lever }} {{ l.name }}</option>
            </select>
            <p id="cf-lever-error" class="text-xs text-rag-red m-0 mt-1">{{ shown('lever') }}</p>
          </div>
          <fieldset class="m-0 p-0 border-0" aria-describedby="cf-measure-hint cf-measure-error">
            <legend class="text-[12px] font-semibold text-carbon">Measure</legend>
            <p v-if="!form.lever" class="text-sm text-carbon-2 m-0 mt-2">Choose a lever first.</p>
            <label v-for="m in leverMeasures" :key="m" class="flex items-center gap-2 text-sm text-carbon mt-2">
              <input v-model="form.measure" type="radio" name="cf-measure" :value="m" :data-testid="`campaign-form-measure-${m}`">
              {{ MEASURE_LABELS[m] }}
            </label>
            <p id="cf-measure-hint" class="text-xs text-carbon-2 m-0 mt-1">
              <template v-if="form.measure && form.measure !== SECOND_MEASURE">{{ MEASURE_LABELS[SECOND_MEASURE] }} is shown beside it as the second measure.</template>
              <template v-if="form.measure === 'cache-reuse'"> {{ CACHE_REUSE_NOTE }}</template>
            </p>
            <p id="cf-measure-error" class="text-xs text-rag-red m-0">{{ shown('measure') }}</p>
          </fieldset>
          <div>
            <label for="cf-target" class="text-[12px] font-semibold text-carbon">Target</label>
            <div class="flex items-center gap-2">
              <span v-if="unit === 'usd'" class="text-sm text-carbon-2 mt-1" aria-hidden="true">$</span>
              <input
                id="cf-target"
                v-model="form.targetText"
                type="text"
                inputmode="decimal"
                :class="[inputClass, border('targetText')]"
                :aria-invalid="!!shown('targetText')"
                aria-describedby="cf-target-hint cf-target-error"
                data-testid="campaign-form-target"
              >
              <span v-if="unit === 'share'" class="text-sm text-carbon-2 mt-1" aria-hidden="true">%</span>
            </div>
            <p id="cf-target-hint" class="text-xs text-carbon-2 m-0 mt-1">{{ unit === 'share' ? 'A percentage.' : 'Dollars per active developer day.' }} {{ lockedTarget }}</p>
            <p id="cf-target-error" class="text-xs text-rag-red m-0">{{ shown('targetText') }}</p>
          </div>
          <div>
            <label for="cf-by" class="text-[12px] font-semibold text-carbon">Reached by</label>
            <select id="cf-by" v-model.number="form.targetByDay" :class="[inputClass, 'border-calm-2']" data-testid="campaign-form-by-day">
              <option v-for="d in CAMPAIGN_CHECKPOINTS" :key="d" :value="d">Day {{ d }}</option>
            </select>
          </div>
        </div>
        <p class="text-xs text-carbon-2 m-0 mt-4">{{ MEASURE_SOURCE_NOTE }}</p>
      </UiCard>

      <UiCard>
        <h2 class="text-lg font-bold text-carbon m-0 mb-4">When</h2>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-4">
          <div>
            <label for="cf-start" class="text-[12px] font-semibold text-carbon">Start (UTC day)</label>
            <input id="cf-start" v-model="form.startDay" type="date" :class="[inputClass, border('startDay')]" :aria-invalid="!!shown('startDay')" aria-describedby="cf-start-hint cf-start-error" data-testid="campaign-form-start">
            <p id="cf-start-hint" class="text-xs text-carbon-2 m-0 mt-1">The 8 weeks before it are the baseline. What it measures and for whom lock on this day.</p>
            <p id="cf-start-error" class="text-xs text-rag-red m-0">{{ shown('startDay') }}</p>
          </div>
          <div>
            <label for="cf-decision" class="text-[12px] font-semibold text-carbon">Decision date (UTC day)</label>
            <input id="cf-decision" v-model="form.decisionDay" type="date" :min="form.startDay ? earliestDecisionDay(form.startDay, form.targetByDay) : undefined" :class="[inputClass, border('decisionDay')]" :aria-invalid="!!shown('decisionDay')" aria-describedby="cf-decision-hint cf-decision-error" data-testid="campaign-form-decision">
            <p id="cf-decision-hint" class="text-xs text-carbon-2 m-0 mt-1">When to keep or stop it: at least 30 days after the start. Checkpoints fall on days 30, 60 and 90.</p>
            <p id="cf-decision-error" class="text-xs text-rag-red m-0">{{ shown('decisionDay') }}</p>
          </div>
        </div>
      </UiCard>

      <UiCard>
        <fieldset class="m-0 p-0 border-0">
          <legend class="text-lg font-bold text-carbon mb-3">Who it is for</legend>
          <div class="flex flex-wrap gap-x-5 gap-y-2">
            <label v-for="k in AUDIENCE_KINDS" :key="k" class="flex items-center gap-2 text-sm text-carbon">
              <input v-model="form.audienceKind" type="radio" name="cf-audience-kind" :value="k" :data-testid="`campaign-form-audience-${k}`">
              {{ kindLabel(k) }}
            </label>
          </div>
        </fieldset>
        <div v-if="form.audienceKind !== 'organisation'" class="mt-4 max-w-xl">
          <label for="cf-audience" class="text-[12px] font-semibold text-carbon">{{ kindLabel(form.audienceKind) }}</label>
          <select id="cf-audience" v-model="form.audienceId" :class="[inputClass, border('audienceId')]" :aria-invalid="!!shown('audienceId')" aria-describedby="cf-audience-hint cf-audience-error" data-testid="campaign-form-audience-id">
            <option value="" disabled>Choose one</option>
            <option v-for="c in audienceChoices" :key="c.id" :value="c.id" :disabled="c.disabled">{{ c.label }}{{ c.disabled ? `, too small (fewer than ${CAMPAIGN_MIN_AUDIENCE})` : '' }}</option>
          </select>
          <p id="cf-audience-error" class="text-xs text-rag-red m-0 mt-1">{{ shown('audienceId') }}</p>
        </div>
        <p id="cf-audience-hint" class="text-xs text-carbon-2 m-0 mt-3">
          <template v-if="form.audienceKind === 'project'">A project audience counts its {{ PROJECT_AUDIENCE_NOTE }}. </template>
          <template v-if="form.audienceKind === 'group'">A reporting line is the manager and everyone under them. </template>
          {{ MEMBERSHIP_NOTE }} An audience needs at least {{ CAMPAIGN_MIN_AUDIENCE }} people.
        </p>
      </UiCard>
    </template>

    <p v-if="error" class="text-sm text-rag-red m-0" role="alert" data-testid="campaign-form-error">{{ error }}</p>
    <p v-else-if="tried && Object.keys(errors).length" class="text-sm text-rag-red m-0" role="alert" data-testid="campaign-form-invalid">Some fields need attention: see the messages above.</p>
    <div class="flex justify-end gap-2">
      <UiButton kind="ghost" :to="cancelTo" data-testid="campaign-form-cancel">Cancel</UiButton>
      <UiButton kind="primary" type="submit" :disabled="saving" data-testid="campaign-form-submit">{{ saving ? 'Saving…' : submitLabel }}</UiButton>
    </div>
  </form>
</template>
