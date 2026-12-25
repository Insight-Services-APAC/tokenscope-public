<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import UiButton from '../ui/Button.vue'
import UnitForecastChart from './UnitForecastChart.vue'
import UnitBillableShare from './UnitBillableShare.vue'
import UnitChangeSplit from './UnitChangeSplit.vue'
import UnitEndingProjects from './UnitEndingProjects.vue'
import UnitProjectPath from './UnitProjectPath.vue'
import {
  CHANGES_HEADING,
  askSummary,
  dayMonth,
  reminderSummary,
  toolUsdText,
  type AskManagerResult,
  type ReminderResult,
  type UnitNeed,
  type UnitOpeningDetail,
  type UnitOpeningHead,
} from '#shared/ai-budget/unit-opening'

// why(rbac): a 404 means the Budget switch is off and a 403 means this person may not read the unit; either way the section is simply absent.
const props = defineProps<{ unitId: string }>()
const base = computed(() => `/api/v1/ai-budget/unit-opening/${props.unitId}`)

const head = ref<UnitOpeningHead | null>(null)
const detail = ref<UnitOpeningDetail | null>(null)
const absent = ref(false)
const headError = ref(false)
const detailError = ref(false)
let seq = 0

// why(invariant): a response is drawn only when its shape is whole; anything else shows the error line, never a throw.
function wholeHead(r: unknown): r is UnitOpeningHead {
  const h = r as Partial<UnitOpeningHead> | null
  return !!h && typeof h.sentence === 'string' && typeof h.chartSentence === 'string' && Array.isArray(h.byTool) && Array.isArray(h.notes) && Array.isArray(h.days) && Array.isArray(h.lastMonthCumulative)
}
function wholeDetail(r: unknown): r is UnitOpeningDetail {
  const d = r as Partial<UnitOpeningDetail> | null
  return !!d && Array.isArray(d.needs) && !!d.changes && Array.isArray(d.changes.movers) && Array.isArray(d.changes.usageMovers)
}

async function load(): Promise<void> {
  const mine = ++seq
  head.value = null
  detail.value = null
  absent.value = false
  headError.value = false
  detailError.value = false
  let h: Promise<UnitOpeningHead>
  let d: Promise<UnitOpeningDetail>
  try {
    h = $fetch<UnitOpeningHead>(base.value, { retry: false })
    d = $fetch<UnitOpeningDetail>(`${base.value}/detail`, { retry: false })
  } catch {
    headError.value = true
    return
  }
  try {
    const r = await h
    if (!wholeHead(r)) throw new Error('unit head malformed')
    if (mine === seq) head.value = r
  } catch (e) {
    if (mine !== seq) return
    const code = (e as { statusCode?: number }).statusCode
    if (code === 404 || code === 403) absent.value = true
    else headError.value = true
    d.catch(() => undefined)
    return
  }
  try {
    const r = await d
    if (!wholeDetail(r)) throw new Error('unit detail malformed')
    if (mine === seq) detail.value = r
  } catch {
    if (mine === seq) detailError.value = true
  }
}
watch(() => props.unitId, load, { immediate: true })

const sentence = computed(() => {
  if (!head.value) return ''
  const tail = detail.value?.changes.sentence
  return tail ? `${head.value.sentence} ${tail}` : head.value.sentence
})

interface Limits {
  atOrOver: number
  asOf: string
}
const limits = ref<Limits | null>(null)
const limitPeople = ref<{ teammateId: string; name: string; credits: number; limit: number | null }[] | null>(null)
watch(
  () => detail.value?.canSeeLimits === true,
  async (on) => {
    limits.value = null
    limitPeople.value = null
    if (!on) return
    try {
      const r = await $fetch<{ count: { atOrOver: number; asOf: string } | null }>(`/api/v1/m365/limits/units/${props.unitId}`, { retry: false })
      limits.value = r.count && r.count.atOrOver > 0 ? r.count : null
    } catch {
      limits.value = null
    }
  },
)
async function seeWho(): Promise<void> {
  try {
    limitPeople.value = (await $fetch<{ rows: NonNullable<typeof limitPeople.value> }>(`/api/v1/m365/limits/units/${props.unitId}/people`, { retry: false })).rows
  } catch {
    limitPeople.value = []
  }
}

const message = ref<Record<string, string>>({})
const busy = ref<string | null>(null)
async function act(key: string, url: string, body: Record<string, string> | undefined, say: (r: never) => string): Promise<void> {
  busy.value = key
  try {
    const r = await $fetch(url, { method: 'POST', body, retry: false })
    message.value = { ...message.value, [key]: say(r as never) }
  } catch (e) {
    const code = (e as { statusCode?: number }).statusCode
    message.value = { ...message.value, [key]: code === 403 ? 'You cannot send this for this unit.' : 'That did not go through. Try again.' }
  } finally {
    busy.value = null
  }
}
const ask = (n: Extract<UnitNeed, { kind: 'project-over-budget' }>) =>
  act(n.projectId, `${base.value}/ask-manager`, { projectId: n.projectId }, (r: AskManagerResult) => askSummary(r))
const remind = () => act('remind', `${base.value}/remind`, undefined, (r: ReminderResult) => reminderSummary(r))
</script>

<template>
  <section v-if="!absent" class="mb-5 border border-line rounded-md p-4" data-testid="unit-opening" aria-label="Where this unit is heading">
    <p v-if="headError" class="text-[13px] text-carbon-2" role="alert">The forecast for this unit could not be loaded.</p>
    <div v-else-if="!head" class="text-[13px] text-carbon-2" role="status" data-testid="unit-opening-loading">Loading the forecast...</div>
    <template v-else>
      <p class="text-[17px] leading-snug text-carbon m-0 mb-3" data-testid="unit-opening-sentence">{{ sentence }}</p>
      <p v-for="n in head.notes" :key="n" class="text-[12.5px] text-carbon-2 m-0 mb-2">{{ n }}</p>
      <UnitEndingProjects :unit-id="unitId" />
      <UnitBillableShare v-if="head.billable" :billable="head.billable" />
      <UnitProjectPath :unit-id="unitId" />
      <UnitForecastChart :head="head" />

      <div class="grid gap-5 md:grid-cols-2 mt-4">
        <div data-testid="unit-changes">
          <h3 class="text-[13px] font-semibold m-0 mb-1" data-testid="unit-changes-heading">{{ CHANGES_HEADING }}</h3>
          <p v-if="detailError" class="text-[12.5px] text-carbon-2 m-0">This could not be loaded.</p>
          <p v-else-if="!detail" class="text-[12.5px] text-carbon-2 m-0" role="status">Loading...</p>
          <template v-else>
            <p v-if="detail.changes.movers.length === 0" class="text-[12.5px] text-carbon-2 m-0">{{ detail.changes.sentence }}</p>
            <ul v-else class="list-none p-0 m-0 text-[13px] grid gap-1">
              <li v-for="m in detail.changes.movers" :key="m.kind + m.key">
                {{ m.line }}
              </li>
            </ul>
            <p v-if="detail.changes.incompleteNote" class="text-[12.5px] text-carbon-2 m-0 mt-1" data-testid="unit-changes-incomplete">{{ detail.changes.incompleteNote }}</p>
            <div class="mt-3 pt-3 border-t border-line" data-testid="unit-usage-changes">
              <UnitChangeSplit v-if="detail.changes.split" :split="detail.changes.split" />
              <h4 class="text-[12.5px] font-semibold m-0 mb-1">Where the usage of the people in this unit moved, wherever it is tagged (without Microsoft 365 Copilot)</h4>
              <p v-if="detail.changes.usageMovers.length === 0" class="text-[12.5px] text-carbon-2 m-0">Nothing moved enough to name against the same days last month.</p>
              <template v-else>
                <p class="text-[12.5px] text-carbon-2 m-0 mb-1">{{ detail.changes.usageSentence }}</p>
                <ul class="list-none p-0 m-0 text-[13px] grid gap-1">
                  <li v-for="m in detail.changes.usageMovers" :key="m.kind + m.key">
                    {{ m.line }}
                  </li>
                </ul>
              </template>
            </div>
          </template>
        </div>
        <div data-testid="unit-by-tool">
          <h3 class="text-[13px] font-semibold m-0 mb-1" data-testid="unit-by-tool-heading">So far this month{{ head.settledThrough ? `, to ${dayMonth(head.settledThrough)}` : '' }}, by tool</h3>
          <ul class="list-none p-0 m-0 text-[13px] grid gap-1">
            <li v-for="t in head.byTool" :key="t.tool" class="flex justify-between gap-3">
              <span>
                {{ t.label }}<span v-if="t.basis === 'attributed'" class="text-carbon-2"> (attributed usage)</span>
                <span v-else-if="t.estimated" class="text-carbon-2"> (estimated)</span>
              </span>
              <span>{{ toolUsdText(t) }}</span>
            </li>
            <li v-if="head.byTool.length === 0" class="text-carbon-2">No settled spend yet this month.</li>
          </ul>
        </div>
      </div>

      <div v-if="detail && (detail.needs.length || limits)" class="mt-4" data-testid="unit-needs">
        <h3 class="text-[13px] font-semibold m-0 mb-2">Needs you</h3>
        <ul class="list-none p-0 m-0 grid gap-2">
          <li v-for="n in detail.needs" :key="n.kind + (n.kind === 'project-over-budget' ? n.projectId : '')" class="border border-line rounded p-3 text-[13px]">
            <p class="m-0 mb-2">{{ n.line }}</p>
            <template v-if="n.kind === 'project-over-budget'">
              <UiButton v-if="detail.canAct && n.askLabel" size="sm" :disabled="busy !== null" @click="ask(n)">{{ n.askLabel }}</UiButton>
              <span v-if="n.managerCount === 0" class="text-carbon-2">This project has no manager to ask.</span>
              <span v-if="message[n.projectId]" class="ml-2 text-carbon-2" role="status">{{ message[n.projectId] }}</span>
            </template>
            <template v-else-if="detail.canAct">
              <UiButton size="sm" class="mr-2" :disabled="busy !== null" @click="remind">Send the reminder</UiButton>
              <NuxtLink :to="n.assignHref" class="underline">Assign their work</NuxtLink>
              <span v-if="message.remind" class="ml-2 text-carbon-2" role="status">{{ message.remind }}</span>
            </template>
          </li>
          <li v-if="limits && detail.needs.length < 3" class="border border-line rounded p-3 text-[13px]" data-testid="unit-need-limits">
            <p class="m-0 mb-2">{{ limits.atOrOver }} {{ limits.atOrOver === 1 ? 'person is' : 'people are' }} at or over their Microsoft limit.</p>
            <UiButton v-if="!limitPeople" size="sm" @click="seeWho">See who</UiButton>
            <ul v-else class="list-none p-0 m-0">
              <li v-for="p in limitPeople" :key="p.teammateId">{{ p.name }}: {{ Math.round(p.credits).toLocaleString('en-US') }} credits<template v-if="p.limit !== null"> of {{ Math.round(p.limit).toLocaleString('en-US') }}</template></li>
              <li v-if="limitPeople.length === 0" class="text-carbon-2">Nobody could be listed.</li>
            </ul>
          </li>
        </ul>
      </div>
      <p v-else-if="detail" class="text-[12.5px] text-carbon-2 mt-4 mb-0" data-testid="unit-needs-empty">Nothing needs you on this unit right now.</p>
    </template>
  </section>
</template>
