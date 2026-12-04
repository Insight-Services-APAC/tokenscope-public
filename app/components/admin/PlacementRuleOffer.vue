<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { consola } from 'consola'
import UiButton from '../ui/Button.vue'
import { apiErrorDetail } from '../../composables/useApiError'
import {
  REGION_ATTRIBUTE_KEYS,
  attributePrecedence,
  regionAttributeLabel,
  normalizeMatchValue,
} from '#shared/placement/region-attributes'

export interface RuleOfferRow {
  id: string
  department: string | null
  company_name: string | null
}

export interface RuleOfferExistingRule {
  attribute: string
  match_mode: string
  match_value: string
  match_value_raw: string
  org_unit_id: string | null
  org_unit_display_name: string | null
}

export interface RuleShadow {
  attribute: string
  label: string
  value: string
  targetName: string
  people: number
}

export interface RuleCandidate {
  attribute: string
  label: string
  value: string
  shadow: RuleShadow | null
}

const props = withDefaults(
  defineProps<{
    teammateIds: string[]
    rows: RuleOfferRow[]
    orgUnitId: string
    orgUnitName: string
    existingRules?: RuleOfferExistingRule[]
  }>(),
  { existingRules: () => [] },
)
const emit = defineEmits<{ dismiss: []; created: [summary: { attribute: string; value: string }] }>()

const ATTRIBUTE_READERS: Array<{ attribute: string; read: (r: RuleOfferRow) => string | null }> = [
  { attribute: 'companyName', read: (r) => r.company_name },
  { attribute: 'department', read: (r) => r.department },
]

const placedRows = computed(() => props.rows.filter((r) => props.teammateIds.includes(r.id)))

function existingRuleFor(attribute: string, rawValue: string | null): RuleOfferExistingRule | null {
  const norm = normalizeMatchValue(rawValue)
  if (!norm) return null
  const mine = props.existingRules.filter((r) => r.attribute === attribute)
  const exact = mine.find((r) => r.match_mode !== 'prefix' && r.match_value === norm)
  if (exact) return exact
  return (
    mine
      .filter((r) => r.match_mode === 'prefix' && norm.startsWith(r.match_value))
      .sort((a, b) => b.match_value.length - a.match_value.length)[0] ?? null
  )
}

function shadowFor(attribute: string): RuleShadow | null {
  const mine = attributePrecedence(attribute)
  for (const { attribute: higher, read } of ATTRIBUTE_READERS) {
    if (attributePrecedence(higher) >= mine) continue
    let rule: RuleOfferExistingRule | null = null
    let people = 0
    for (const row of placedRows.value) {
      const hit = existingRuleFor(higher, read(row))
      if (!hit || hit.org_unit_id === props.orgUnitId) continue
      rule = rule ?? hit
      if (hit.match_value === rule.match_value) people += 1
    }
    if (rule) {
      return {
        attribute: higher,
        label: regionAttributeLabel(higher),
        value: rule.match_value_raw,
        targetName: rule.org_unit_display_name ?? 'another Business Unit',
        people,
      }
    }
  }
  return null
}

const candidates = computed<RuleCandidate[]>(() => {
  const placed = placedRows.value
  if (placed.length === 0) return []
  const out: RuleCandidate[] = []
  for (const { attribute, read } of ATTRIBUTE_READERS) {
    const values = placed.map(read)
    if (values.some((v) => !normalizeMatchValue(v))) continue
    const norms = new Set(values.map((v) => normalizeMatchValue(v)))
    if (norms.size !== 1) continue
    out.push({
      attribute,
      label: regionAttributeLabel(attribute),
      value: String(values[0]).trim(),
      shadow: shadowFor(attribute),
    })
  }
  return out.sort((a, b) => REGION_ATTRIBUTE_KEYS.indexOf(b.attribute as never) - REGION_ATTRIBUTE_KEYS.indexOf(a.attribute as never))
})

const chosen = ref<string>('')
watch(
  candidates,
  (list) => {
    if (list.some((c) => c.attribute === chosen.value)) return
    chosen.value = (list.find((c) => !c.shadow) ?? list[0])?.attribute ?? ''
  },
  { immediate: true },
)
const chosenCandidate = computed(() => candidates.value.find((c) => c.attribute === chosen.value) ?? null)
const chosenShadow = computed(() => chosenCandidate.value?.shadow ?? null)

const saving = ref(false)
const error = ref<string | null>(null)

async function createRule() {
  const c = chosenCandidate.value
  if (!c) return
  saving.value = true
  error.value = null
  try {
    await $fetch('/api/v1/admin/directory-region-rules', {
      method: 'POST',
      body: {
        attribute: c.attribute,
        match_mode: 'exact',
        match_value: c.value,
        org_unit_id: props.orgUnitId,
      },
    })
    emit('created', { attribute: c.attribute, value: c.value })
  } catch (e) {
    consola.warn('placement rule create failed', e)
    error.value = apiErrorDetail(e, 'Could not save the rule.')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div
    v-if="candidates.length"
    class="mb-5 p-4 rounded-lg bg-brand-harmony-sheer border border-brand-harmony/30"
    data-testid="placement-rule-offer"
  >
    <div class="text-sm font-bold text-carbon">Stop this cluster coming back?</div>
    <p class="text-sm text-carbon-2 mt-1 leading-relaxed">
      Every one of the {{ teammateIds.length }}
      {{ teammateIds.length === 1 ? 'teammate' : 'teammates' }} you just placed shares a
      directory value. A standing rule places the <strong>next</strong> person with that
      value into <strong>{{ orgUnitName }}</strong> automatically — nobody has to notice
      them on the unplaced worklist first, unless a broader rule already decides them.
    </p>

    <div class="mt-3 flex flex-col gap-1.5">
      <label
        v-for="c in candidates"
        :key="c.attribute"
        class="flex items-start gap-2 text-sm text-carbon-2 cursor-pointer"
        :data-testid="`rule-offer-option-${c.attribute}`"
      >
        <input v-model="chosen" type="radio" :value="c.attribute" class="mt-1" :name="`rule-offer-${orgUnitId}`">
        <span>
          When <strong>{{ c.label }}</strong> is “<strong>{{ c.value }}</strong>”, place them in
          {{ orgUnitName }}.
          <span v-if="c.shadow" class="text-rag-amber">— already decided by a broader rule</span>
        </span>
      </label>
    </div>

    <p v-if="candidates.length > 1" class="text-[11px] text-carbon-3 mt-2 leading-relaxed">
      They share more than one value. Pick the one that really describes this Business Unit —
      a rule on a company name routes everyone at that company here, not just this team.
    </p>

    <div
      v-if="chosenShadow"
      class="mt-3 p-3 rounded-md bg-rag-amber/10 border border-rag-amber/40"
      data-testid="rule-offer-shadow"
    >
      <div class="text-sm font-bold text-carbon">This rule would not decide them.</div>
      <p class="text-sm text-carbon-2 mt-1 leading-relaxed">
        A rule on <strong>{{ chosenShadow.label }}</strong> “<strong>{{ chosenShadow.value }}</strong>”
        already exists and sends people to <strong>{{ chosenShadow.targetName }}</strong>. Placement
        checks the broader attribute first, so it wins for
        {{ chosenShadow.people }} of the {{ teammateIds.length }} you just placed — creating this
        rule changes nothing for them. Re-point that rule instead, or pick an attribute it does
        not cover.
      </p>
    </div>

    <p v-if="error" class="text-xs text-rag-red mt-2" data-testid="rule-offer-error" role="alert">{{ error }}</p>

    <div class="flex gap-2 mt-3">
      <UiButton kind="primary" size="sm" :disabled="saving || !chosen" data-testid="rule-offer-create" @click="createRule">
        {{ saving ? 'Saving…' : 'Create the rule' }}
      </UiButton>
      <UiButton kind="ghost" size="sm" data-testid="rule-offer-dismiss" @click="emit('dismiss')">
        Not now
      </UiButton>
    </div>
    <p class="text-[11px] text-carbon-3 mt-2">
      Declining changes nothing — the {{ teammateIds.length }} you placed stay placed.
    </p>
  </div>
</template>
