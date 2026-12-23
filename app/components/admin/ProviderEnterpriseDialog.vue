<script setup lang="ts">
import { ref, computed, watch, type Ref } from 'vue'
import { consola } from 'consola'
import UiButton from '../ui/Button.vue'
import { useModalA11y } from '../../composables/useModalA11y'
import { apiErrorDetail } from '../../composables/useApiError'
import { fmtUtcDayLong } from '../../composables/useFormat'
import { OPENAI_BILLING_PLANS, type OpenaiBillingPlan } from '#shared/admin/openai-billing-plan'
import { openaiBillingPlanWords, openaiModeWords } from '#shared/admin/provider-words'

export interface EnterpriseEditTarget {
  id: string
  provider: 'anthropic' | 'github' | 'openai'
  externalId: string
  displayName: string
  reconciliationMode: string
  billing: string
  credentialSecretName: string | null
  flatSeatPriceUsd: number | null
  includedAllowanceUsd: number | null
  overageAllocationPolicy: string
  githubAppId: string | null
  openaiBillingPlan?: OpenaiBillingPlan | null
  openaiChargedFrom?: string | null
}

const props = defineProps<{
  target: EnterpriseEditTarget | null
  open: boolean
  // why(invariant): the first day of this UTC month by the server's clock, from which the charging switch acts.
  chargingMonthStart?: string | null
}>()
const emit = defineEmits<{ close: []; saved: [] }>()

const CRED_RE = /^[a-z0-9-]{3,64}$/
const APP_ID_RE = /^\d+$/
const WORKSPACE_ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

const provider = ref<EnterpriseEditTarget['provider']>('github')
const openaiBillingPlan = ref<OpenaiBillingPlan>('unconfirmed')
const externalId = ref('')
const displayName = ref('')
const reconciliationMode = ref<'reconciled' | 'indicative'>('indicative')
const billing = ref<'billed' | 'tracked'>('tracked')
const credentialSecretName = ref('')
const flatSeatPriceUsd = ref('')
const includedAllowanceUsd = ref('')
const overageAllocationPolicy = ref<'consumption-share' | 'excess-share' | 'excess-equal' | 'seat-share'>('consumption-share')
const githubAppId = ref('')
const saving = ref(false)
const error = ref<string | null>(null)
// why(invariant): the month the server gave when it refused a save because the month had moved since the list was read.
const movedMonth = ref<string | null>(null)

const firstField = ref<HTMLElement | null>(null)
const dialogEl = ref<HTMLElement | null>(null)
const titleId = 'provider-enterprise-title'

const isEdit = computed(() => props.target !== null)

useModalA11y({
  isOpen: () => props.open,
  dialogEl,
  firstField: firstField as Ref<HTMLElement | null>,
  onClose: () => emit('close'),
})

watch(
  () => props.open,
  (open) => {
    if (!open) return
    const t = props.target
    provider.value = t?.provider ?? 'github'
    externalId.value = t?.externalId ?? ''
    displayName.value = t?.displayName ?? ''
    reconciliationMode.value = (t?.reconciliationMode as 'reconciled' | 'indicative') ?? 'indicative'
    billing.value = (t?.billing as 'billed' | 'tracked') ?? 'tracked'
    credentialSecretName.value = t?.credentialSecretName ?? ''
    flatSeatPriceUsd.value = t?.flatSeatPriceUsd != null ? String(t.flatSeatPriceUsd) : ''
    includedAllowanceUsd.value = t?.includedAllowanceUsd != null ? String(t.includedAllowanceUsd) : ''
    overageAllocationPolicy.value =
      (t?.overageAllocationPolicy as 'consumption-share' | 'excess-share' | 'excess-equal' | 'seat-share') ?? 'consumption-share'
    githubAppId.value = t?.githubAppId ?? ''
    openaiBillingPlan.value = t?.openaiBillingPlan ?? 'unconfirmed'
    error.value = null
    movedMonth.value = null
  },
  { immediate: true },
)

const showCopilotBilling = computed(() => provider.value === 'github')
const isOpenai = computed(() => provider.value === 'openai')
const canCharge = computed(() => openaiBillingPlan.value === 'enterprise-usd')
const charges = computed({
  get: () => canCharge.value && billing.value === 'billed',
  set: (on: boolean) => {
    billing.value = on ? 'billed' : 'tracked'
  },
})
const wasCharging = computed(() => props.target?.billing === 'billed')
const shownMonth = computed(() => movedMonth.value ?? props.chargingMonthStart ?? null)
const switchesCharging = computed(() => isOpenai.value && isEdit.value && charges.value !== wasCharging.value)
const chargingNote = computed(() => {
  const month = shownMonth.value ? fmtUtcDayLong(shownMonth.value) : 'the first day of this month'
  if (wasCharging.value && charges.value) {
    return props.target?.openaiChargedFrom ? `Charged from ${fmtUtcDayLong(props.target.openaiChargedFrom)}.` : 'Charged.'
  }
  if (wasCharging.value && !canCharge.value) return 'Stops charging from the day you save this plan. Earlier days keep what they were charged.'
  if (wasCharging.value) return `Stops charging from ${month}. Earlier months keep what they were charged.`
  return `Charges from ${month}. Earlier months don't change.`
})
const openaiIdInvalid = computed(
  () => isOpenai.value && externalId.value.trim().length > 0 && !WORKSPACE_ID_RE.test(externalId.value.trim()),
)

function moneyInvalid(v: string | number): boolean {
  const t = String(v ?? '').trim()
  if (t === '') return false
  const n = Number(t)
  return !Number.isFinite(n) || n < 0
}
const flatInvalid = computed(() => showCopilotBilling.value && moneyInvalid(flatSeatPriceUsd.value))
const allowanceInvalid = computed(() => showCopilotBilling.value && moneyInvalid(includedAllowanceUsd.value))
function moneyOrNull(v: string | number): number | null {
  const t = String(v ?? '').trim()
  return t === '' ? null : Number(t)
}

const githubSlugWarn = computed(
  () =>
    provider.value === 'github' &&
    externalId.value.length > 0 &&
    externalId.value !== externalId.value.toLowerCase(),
)
const credInvalid = computed(
  () => credentialSecretName.value.length > 0 && !CRED_RE.test(credentialSecretName.value),
)
const appIdInvalid = computed(
  () => provider.value === 'github' && githubAppId.value.trim().length > 0 && !APP_ID_RE.test(githubAppId.value.trim()),
)

const canSubmit = computed(() => {
  if (saving.value) return false
  if (!externalId.value.trim() || !displayName.value.trim()) return false
  if (githubSlugWarn.value || openaiIdInvalid.value) return false
  if (credInvalid.value) return false
  if (flatInvalid.value || allowanceInvalid.value) return false
  if (appIdInvalid.value) return false
  return true
})

watch(
  [
    provider,
    externalId,
    displayName,
    credentialSecretName,
    githubAppId,
    reconciliationMode,
    billing,
    flatSeatPriceUsd,
    includedAllowanceUsd,
    overageAllocationPolicy,
    openaiBillingPlan,
  ],
  () => {
    if (error.value) error.value = null
  },
)

function movedTo(e: unknown): string | null {
  const month = (e as { data?: { data?: { chargingMonthStart?: unknown } } } | null)?.data?.data?.chargingMonthStart
  return typeof month === 'string' ? month : null
}

async function save() {
  if (!canSubmit.value) return
  saving.value = true
  error.value = null
  const cred = credentialSecretName.value.trim() ? credentialSecretName.value.trim() : null
  const flat = showCopilotBilling.value ? moneyOrNull(flatSeatPriceUsd.value) : null
  const allowance = showCopilotBilling.value ? moneyOrNull(includedAllowanceUsd.value) : null
  const appId =
    provider.value === 'github' && githubAppId.value.trim() ? githubAppId.value.trim() : null
  const body = {
    externalId: isOpenai.value ? externalId.value.trim().toLowerCase() : externalId.value.trim(),
    displayName: displayName.value.trim(),
    reconciliationMode: reconciliationMode.value,
    credentialSecretName: cred,
    flatSeatPriceUsd: flat,
    includedAllowanceUsd: allowance,
    overageAllocationPolicy: showCopilotBilling.value ? overageAllocationPolicy.value : undefined,
    githubAppId: appId,
    ...(isOpenai.value ? { openaiBillingPlan: openaiBillingPlan.value } : {}),
    ...(!isOpenai.value ? { billing: billing.value } : isEdit.value ? { billing: charges.value ? 'billed' : 'tracked' } : {}),
    ...(switchesCharging.value && canCharge.value && shownMonth.value ? { chargingMonthStart: shownMonth.value } : {}),
  }
  try {
    if (isEdit.value && props.target) {
      await $fetch(`/api/v1/admin/reconciliation/enterprises/${props.target.id}`, {
        method: 'PATCH',
        body,
      })
    } else {
      await $fetch('/api/v1/admin/reconciliation/enterprises', {
        method: 'POST',
        body: { ...body, provider: provider.value },
      })
    }
    emit('saved')
  } catch (e: unknown) {
    const moved = movedTo(e)
    if (moved) {
      movedMonth.value = moved
      error.value = `A new month has started, so nothing was saved. OpenAI's bill would now ${charges.value ? 'be charged' : 'stop being charged'} from ${fmtUtcDayLong(moved)}. Save again to confirm.`
      return
    }
    error.value = apiErrorDetail(e, isEdit.value ? 'Enterprise update failed.' : 'Enterprise creation failed.')
    consola.warn('provider-enterprise save failed', e)
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div
    v-if="open"
    class="fixed inset-0 z-50 flex items-center justify-center bg-carbon/40 p-4"
    data-testid="provider-enterprise-dialog"
    @click.self="emit('close')"
  >
    <div
      ref="dialogEl"
      class="w-full max-w-lg bg-white rounded-xl shadow-xl max-h-[90vh] overflow-y-auto"
      role="dialog"
      aria-modal="true"
      :aria-labelledby="titleId"
    >
      <div class="px-6 py-4 border-b border-calm-2 flex items-start justify-between gap-4">
        <div>
          <p class="text-xs font-bold uppercase tracking-[1.4px] text-brand-harmony">
            {{ isEdit ? 'Edit enterprise' : 'New enterprise' }}
          </p>
          <h2 :id="titleId" class="text-lg font-bold text-carbon mt-0.5">
            {{ isEdit ? displayName || 'Enterprise' : 'Register a provider enterprise' }}
          </h2>
        </div>
        <UiButton kind="ghost" size="sm" data-testid="provider-enterprise-close" @click="emit('close')">Close</UiButton>
      </div>

      <div class="px-6 py-4">
        <p v-if="isOpenai" class="text-[12px] text-carbon-2 mb-3">
          Register a ChatGPT Enterprise workspace. You can save its settings before adding the OpenAI Admin API key.
        </p>
        <p v-else class="text-[12px] text-carbon-2 mb-3">
          GitHub enterprise credentials are managed here. Anthropic keys are managed on each org.
        </p>

        <div class="grid grid-cols-2 gap-3">
          <div>
            <label for="pe-provider" class="text-[12px] font-semibold text-carbon">Provider</label>
            <select
              id="pe-provider"
              ref="firstField"
              v-model="provider"
              :disabled="isEdit"
              class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md bg-white focus:border-brand-harmony disabled:bg-calm/30"
              data-testid="pe-provider"
            >
              <option value="github">github</option>
              <option value="anthropic">anthropic</option>
              <option value="openai">OpenAI</option>
            </select>
            <p v-if="isEdit" class="text-[11px] text-carbon-3 mt-1">Provider can't change after creation.</p>
          </div>
          <div>
            <label for="pe-external-id" class="text-[12px] font-semibold text-carbon">
              <template v-if="isOpenai">Workspace ID</template>
              <template v-else>
                External id <span class="text-carbon-3 font-normal">({{ provider === 'github' ? 'slug, lowercase' : 'org id' }})</span>
              </template>
            </label>
            <input
              id="pe-external-id"
              v-model="externalId"
              type="text"
              :placeholder="isOpenai ? 'Workspace UUID' : provider === 'github' ? 'acme-corp' : 'org-abc123'"
              :disabled="isOpenai && isEdit"
              class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md font-mono focus:border-brand-harmony disabled:bg-calm/30"
              data-testid="pe-external-id"
            >
            <p v-if="githubSlugWarn" class="text-[11px] text-rag-red mt-1" data-testid="pe-slug-warn">
              GitHub slugs must be lowercase.
            </p>
            <p v-if="openaiIdInvalid" class="text-[11px] text-rag-red mt-1">Enter the workspace UUID from OpenAI.</p>
          </div>
        </div>

        <div class="mt-3">
          <label for="pe-display-name" class="text-[12px] font-semibold text-carbon">Display name</label>
          <input
            id="pe-display-name"
            v-model="displayName"
            type="text"
            :placeholder="isOpenai ? 'Example workspace' : 'Acme Corp (GitHub Enterprise)'"
            class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
            data-testid="pe-display-name"
          >
        </div>

        <div class="grid grid-cols-2 gap-3 mt-3">
          <div>
            <label for="pe-mode" class="text-[12px] font-semibold text-carbon">{{ isOpenai ? 'Usage source' : 'Reconciliation mode' }}</label>
            <select
              id="pe-mode"
              v-model="reconciliationMode"
              class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md bg-white focus:border-brand-harmony"
              data-testid="pe-mode"
            >
              <option value="indicative">{{ isOpenai ? openaiModeWords('indicative') : 'indicative' }}</option>
              <option value="reconciled">{{ isOpenai ? openaiModeWords('reconciled') : 'reconciled' }}</option>
            </select>
          </div>
          <div v-if="isOpenai">
            <label for="pe-openai-plan" class="text-[12px] font-semibold text-carbon">Billing plan</label>
            <select
              id="pe-openai-plan"
              v-model="openaiBillingPlan"
              class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md bg-white focus:border-brand-harmony"
              data-testid="pe-openai-plan"
            >
              <option v-for="plan in OPENAI_BILLING_PLANS" :key="plan" :value="plan">{{ openaiBillingPlanWords(plan) }}</option>
              <option value="business" disabled>Business (unsupported in this release)</option>
            </select>
            <p class="text-[11px] text-carbon-3 mt-1">
              Business Standard, Premium and legacy plans are unsupported. Select Unconfirmed if you have yet to verify the workspace contract.
            </p>
          </div>
          <div v-else>
            <label for="pe-billing" class="text-[12px] font-semibold text-carbon">Billing</label>
            <select
              id="pe-billing"
              v-model="billing"
              class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md bg-white focus:border-brand-harmony"
              data-testid="pe-billing"
            >
              <option value="tracked">tracked</option>
              <option value="billed">billed</option>
            </select>
            <p v-if="provider === 'github'" class="text-[11px] text-carbon-3 mt-1" data-testid="pe-billing-authoritative-note">
              The authoritative chargeability setting for every org under this enterprise — GitHub bills the
              enterprise, not the org.
            </p>
          </div>
        </div>

        <div v-if="isOpenai && isEdit" class="mt-3 rounded-md border border-calm-2 px-3 py-2.5" data-testid="pe-openai-charging">
          <label for="pe-openai-charge" class="flex items-start gap-2.5 text-[13px] font-semibold text-carbon">
            <input
              id="pe-openai-charge"
              v-model="charges"
              type="checkbox"
              role="switch"
              :disabled="!canCharge"
              aria-describedby="pe-openai-charge-note"
              class="mt-0.5 h-5 w-5 shrink-0 accent-brand-harmony"
              data-testid="pe-openai-charge"
            >
            Charge OpenAI's bill to Business Units
          </label>
          <p id="pe-openai-charge-note" class="mt-1 text-[12px] text-carbon-2" data-testid="pe-openai-charge-note">
            {{ chargingNote }} Only for the Enterprise dollar plan.
          </p>
        </div>

        <div class="mt-3">
          <label for="pe-cred" class="text-[12px] font-semibold text-carbon">
            Credential secret name <span class="text-carbon-3 font-normal">(optional)</span>
          </label>
          <input
            id="pe-cred"
            v-model="credentialSecretName"
            type="text"
            :placeholder="isOpenai ? 'example-openai-admin-key' : 'acme-github-pat'"
            class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md font-mono focus:border-brand-harmony"
            data-testid="pe-cred"
          >
          <p v-if="isOpenai" class="text-[11px] text-carbon-3 mt-1">
            Enter the name for the stored Admin API key, using 3–64 lowercase letters, digits or hyphens.
            Save the workspace before using Verify from its Actions menu.
          </p>
          <p v-else class="text-[11px] text-carbon-3 mt-1">
            Names the env var that holds the key (never the key itself). Lowercase, digits, hyphen — 3–64 chars.
          </p>
          <p v-if="credInvalid" class="text-[11px] text-rag-red mt-1" data-testid="pe-cred-warn">
            Must match ^[a-z0-9-]{3,64}$.
          </p>
        </div>

        <div v-if="provider === 'github'" class="mt-3">
          <label for="pe-app-id" class="text-[12px] font-semibold text-carbon">
            GitHub App id <span class="text-carbon-3 font-normal">(optional — opts into App auth)</span>
          </label>
          <input
            id="pe-app-id"
            v-model="githubAppId"
            type="text"
            inputmode="numeric"
            placeholder="1234567"
            class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md font-mono focus:border-brand-harmony"
            data-testid="pe-app-id"
          >
          <p class="text-[11px] text-carbon-3 mt-1">
            Set this to authenticate Copilot reads via a GitHub App (installation tokens) instead of a classic PAT.
            The credential secret name then holds the App private key (base64 PEM) under <code>NUXT_GITHUB_APP_KEY_…</code>.
            Leave blank to use the classic PAT path.
          </p>
          <p v-if="appIdInvalid" class="text-[11px] text-rag-red mt-1" data-testid="pe-app-id-warn">
            Must be a positive integer (the GitHub App id).
          </p>
        </div>

        <div v-if="showCopilotBilling" class="mt-5 pt-4 border-t border-calm-2" data-testid="pe-copilot-billing">
          <p class="text-[12px] font-bold uppercase tracking-[1.2px] text-brand-harmony">Copilot billing</p>
          <p class="text-[12px] text-carbon-2 mt-1">
            Copilot's AI-credit allowance <strong>pools at the ORG level</strong> — an individual exceeding
            their own share costs nothing while the pool holds; overage only accrues once the whole org's
            pool is exhausted. The figures below are a <strong>forecast / showback
            reference only</strong> — they drive the projected per-seat display and never reconstruct a
            charge. The <strong>actual bill net</strong> (read straight from the enterprise billing usage
            report) is always the authoritative cost of record, for both the seat licence and any overage.
          </p>
          <p class="text-[12px] text-carbon-2 mt-2">
            These are the <strong>current</strong> values. Rates are effective-dated: a change
            here does not itself re-cost a closed month. Manage dated rate-plan history — including future
            scheduled changes — from this enterprise's row action on
            <strong>Data → Providers &amp; reconciliation → Provider governance</strong>.
          </p>

          <div class="grid grid-cols-2 gap-3 mt-3">
            <div>
              <label for="pe-flat" class="text-[12px] font-semibold text-carbon">Flat seat price (USD / month)</label>
              <input
                id="pe-flat"
                v-model="flatSeatPriceUsd"
                type="number"
                min="0"
                step="0.01"
                inputmode="decimal"
                placeholder="e.g. 39"
                class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
                data-testid="pe-flat"
              >
              <p class="text-[11px] text-carbon-3 mt-1">Per seat, whole month — a seat active any day owes the full price. Forecast reference; the bill's own SKU net is what's actually charged.</p>
              <p v-if="flatInvalid" class="text-[11px] text-rag-red mt-1" data-testid="pe-flat-warn">Enter a number ≥ 0, or leave blank.</p>
            </div>
            <div>
              <label for="pe-allowance" class="text-[12px] font-semibold text-carbon">Included allowance (USD / org pool)</label>
              <input
                id="pe-allowance"
                v-model="includedAllowanceUsd"
                type="number"
                min="0"
                step="0.01"
                inputmode="decimal"
                placeholder="e.g. 70"
                class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
                data-testid="pe-allowance"
              >
              <p class="text-[11px] text-carbon-3 mt-1">Per-seat contribution to the ORG pool — not a per-user cap. Overage accrues only once the pool (seats × allowance) is exhausted.</p>
              <p v-if="allowanceInvalid" class="text-[11px] text-rag-red mt-1" data-testid="pe-allowance-warn">Enter a number ≥ 0, or leave blank.</p>
            </div>
          </div>

          <div class="mt-3">
            <label for="pe-overage-policy" class="text-[12px] font-semibold text-carbon">Overage allocation policy</label>
            <select
              id="pe-overage-policy"
              v-model="overageAllocationPolicy"
              class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md bg-white focus:border-brand-harmony"
              data-testid="pe-overage-policy"
            >
              <option value="consumption-share">consumption-share (Insight default) — split by usage</option>
              <option value="excess-share">excess-share — split by excess above the per-seat share</option>
              <option value="excess-equal">excess-equal — equal split among everyone over</option>
              <option value="seat-share">seat-share — equal split across every active seat</option>
            </select>
            <p class="text-[11px] text-carbon-3 mt-1">
              How a PAID pooled overage (real money already on the bill) is DISTRIBUTED across Business
              Units. Never derives or creates a charge — when the pool holds, this allocates
              zero, no matter which policy is set.
            </p>
          </div>
        </div>

        <p v-if="error" class="text-xs text-rag-red mt-3" data-testid="provider-enterprise-error" role="alert">
          {{ error }}
        </p>

        <div class="flex justify-end gap-2 mt-5">
          <UiButton kind="ghost" data-testid="provider-enterprise-cancel" @click="emit('close')">Cancel</UiButton>
          <UiButton kind="primary" :disabled="!canSubmit" data-testid="pe-submit" @click="save">
            {{ saving ? (isEdit ? 'Saving…' : 'Creating…') : isEdit ? 'Save changes' : 'Create enterprise' }}
          </UiButton>
        </div>
      </div>
    </div>
  </div>
</template>
