<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { fmtInstant } from '../../composables/useFormat'
import { useViewerZone } from '../../composables/useViewerZone'
import { adminMailErrorText, mailMissingLabel } from '../../composables/useAdminMailError'

type Route = 'off' | 'smtp' | 'acs'
interface Settings {
  route: Route
  smtpHost: string
  smtpPort: 587 | 465
  smtpUsername: string
  acsEndpoint: string
  fromAddress: string
  fromName: string
  dailyLimit: number | null
  summaryHourUtc: number
  weeklyDay: number
}
type Status =
  | { state: 'on'; lastSentAt: string | null }
  | { state: 'off' }
  | { state: 'incomplete'; missing: string[] }
  | { state: 'vault-unreachable' }
interface MailResp {
  source: 'admin' | 'deployment'
  settings: Settings
  status: Status
  password: { set: boolean; lastSetAt: string | null; lastSetBy: string | null }
  updatedBy: string | null
  updatedAt: string | null
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const HOURS = Array.from({ length: 24 }, (_, h) => h)

const { timeZone } = useViewerZone()

const loaded = ref<MailResp | null>(null)
const loadError = ref<unknown>(null)
const form = reactive<Settings>({
  route: 'off', smtpHost: '', smtpPort: 587, smtpUsername: '', acsEndpoint: '',
  fromAddress: '', fromName: '', dailyLimit: null, summaryHourUtc: 21, weeklyDay: 0,
})
const limitText = ref('')

function adopt(r: MailResp, keepEdits = false) {
  if (keepEdits && loaded.value && dirty.value) {
    loaded.value = r
    return
  }
  loaded.value = r
  Object.assign(form, r.settings)
  limitText.value = r.settings.dailyLimit == null ? '' : String(r.settings.dailyLimit)
}

async function load() {
  loadError.value = null
  try {
    adopt(await $fetch<MailResp>('/api/v1/admin/mail'), true)
  } catch (e) {
    loadError.value = e
  }
}
onMounted(load)
defineExpose({ refresh: load })

const statusText = computed(() => {
  const s = loaded.value?.status
  if (!s) return ''
  if (s.state === 'on') {
    return s.lastSentAt ? `On, last sent ${fmtInstant(s.lastSentAt, timeZone.value)}` : 'On, nothing sent yet'
  }
  if (s.state === 'off') return 'Off. Nobody is offered email and nothing is sent.'
  if (s.state === 'incomplete') return `Not ready, missing: ${s.missing.map(mailMissingLabel).join(', ')}`
  return 'Cannot reach the secret store, so email status is unknown. Try again shortly.'
})
const statusTone = computed(() => {
  const s = loaded.value?.status.state
  return s === 'on' ? 'text-rag-green' : s === 'incomplete' || s === 'vault-unreachable' ? 'text-brand-hunger' : 'text-carbon-2'
})

const dirty = computed(() => {
  const l = loaded.value?.settings
  if (!l) return false
  const t = limitText.value.trim()
  const limit = t === '' ? null : Number(t)
  return (Object.keys(l) as (keyof Settings)[]).some((k) => (k === 'dailyLimit' ? limit : form[k]) !== l[k])
})

const passwordText = computed(() => {
  const p = loaded.value?.password
  const st = loaded.value?.status
  if (st?.state === 'incomplete' && st.missing.includes('passwordForOtherRelay')) return mailMissingLabel('passwordForOtherRelay')
  if (!p || !p.set) return 'not set'
  const when = p.lastSetAt ? fmtInstant(p.lastSetAt, timeZone.value) : null
  if (p.lastSetBy === 'deploy') return 'set at deploy'
  if (p.lastSetBy === 'outside') return 'set outside TokenScope'
  if (when && p.lastSetBy) return `set ${when} by ${p.lastSetBy}`
  return when ? `set ${when}` : 'set'
})

function toSecrets() {
  const el = document.getElementById('admin-secrets-card')
  if (!el) return
  el.scrollIntoView({ behavior: 'smooth', block: 'start' })
  el.focus({ preventScroll: true })
}

const saving = ref(false)
const saved = ref(false)
const saveError = ref<string | null>(null)
async function save() {
  saving.value = true
  saved.value = false
  saveError.value = null
  const t = limitText.value.trim()
  const dailyLimit = t === '' ? null : Number(t)
  if (dailyLimit !== null && !Number.isInteger(dailyLimit)) {
    saveError.value = 'Most emails a day must be a whole number, or empty for no limit.'
    saving.value = false
    return
  }
  try {
    adopt(await $fetch<MailResp>('/api/v1/admin/mail', {
      method: 'PUT',
      body: { ...form, smtpPort: Number(form.smtpPort), summaryHourUtc: Number(form.summaryHourUtc), weeklyDay: Number(form.weeklyDay), dailyLimit },
    }))
    saved.value = true
  } catch (e) {
    saveError.value = adminMailErrorText(e, 'Save failed')
  } finally {
    saving.value = false
  }
}

const testing = ref(false)
const testResult = ref<{ ok: boolean; text: string } | null>(null)
async function sendTest() {
  testing.value = true
  testResult.value = null
  try {
    const r = await $fetch<{ ok: true; to: string } | { ok: false; error: string }>('/api/v1/admin/mail/test', { method: 'POST' })
    testResult.value = r.ok ? { ok: true, text: `Test email sent to ${r.to}` } : { ok: false, text: r.error }
  } catch (e) {
    const status = (e as { statusCode?: number; status?: number })?.statusCode ?? (e as { status?: number })?.status
    testResult.value = {
      ok: false,
      text: status === 429 ? 'Too many test emails. Wait a minute and try again.' : adminMailErrorText(e, 'The test email could not be sent'),
    }
  } finally {
    testing.value = false
  }
}

const field = 'w-full max-w-[22rem] rounded-md border border-calm px-2.5 py-1.5 text-sm text-carbon bg-white'
</script>

<template>
  <UiCard accent="harmony" data-testid="admin-email-card">
    <UiEyebrow>Email</UiEyebrow>
    <h2 class="text-lg font-bold text-carbon mt-1 mb-1">Alert email</h2>
    <p class="text-sm text-carbon-2 mb-3" data-testid="admin-email-purpose">
      How this installation sends service alerts and summaries. While the route is Off, or its settings are incomplete, nothing is sent and nobody is offered email.
    </p>

    <UiFetchErrorBanner v-if="loadError" :error="loadError" label="the email settings" @retry="load" />
    <div v-else-if="!loaded" class="space-y-3" aria-hidden="true" data-testid="admin-email-loading">
      <div class="h-5 w-64 rounded bg-calm-1 animate-pulse" />
      <div class="h-40 rounded bg-calm-1 animate-pulse" />
    </div>
    <template v-else>
      <p class="text-sm mb-3" data-testid="admin-email-status">
        <span class="text-carbon-2">Status: </span>
        <span class="font-semibold" :class="statusTone">{{ statusText }}</span>
      </p>
      <p class="text-[12px] text-carbon-3 mb-3" data-testid="admin-email-source">
        {{ loaded.source === 'admin' ? 'Set in admin.' : 'From the deployment. Save to manage it here.' }}
      </p>

      <form class="text-sm" @submit.prevent="save">
        <div class="grid grid-cols-[10rem_1fr] items-center gap-x-4 gap-y-2.5">
          <label for="mail-route" class="text-carbon-2">Route</label>
          <select id="mail-route" v-model="form.route" :class="field" data-testid="admin-email-route">
            <option value="off">Off</option>
            <option value="smtp">Mail relay (SMTP)</option>
            <option value="acs">Azure Communication Services</option>
          </select>

          <template v-if="form.route === 'smtp'">
            <label for="mail-host" class="text-carbon-2">Relay host</label>
            <input id="mail-host" v-model="form.smtpHost" type="text" autocomplete="off" :class="field" data-testid="admin-email-host">
            <label for="mail-port" class="text-carbon-2">Port</label>
            <select id="mail-port" v-model.number="form.smtpPort" :class="field" data-testid="admin-email-port">
              <option :value="587">587, STARTTLS</option>
              <option :value="465">465, TLS</option>
            </select>
            <label for="mail-user" class="text-carbon-2">User name</label>
            <input id="mail-user" v-model="form.smtpUsername" type="text" autocomplete="off" :class="field" data-testid="admin-email-user">
            <span class="text-carbon-2">Password</span>
            <span class="flex flex-wrap items-center gap-2" data-testid="admin-email-password">
              <span class="text-carbon">{{ passwordText }}</span>
              <UiButton size="sm" data-testid="admin-email-to-secrets" @click="toSecrets">Change in Secrets</UiButton>
            </span>
          </template>
          <template v-else-if="form.route === 'acs'">
            <label for="mail-acs" class="text-carbon-2">Endpoint</label>
            <span>
              <input id="mail-acs" v-model="form.acsEndpoint" type="text" autocomplete="off" placeholder="https://<name>.<region>.communication.azure.com" aria-describedby="mail-acs-hint" :class="field" data-testid="admin-email-acs">
              <span id="mail-acs-hint" class="block text-[11px] text-carbon-3 mt-1">https://&lt;name&gt;.&lt;region&gt;.communication.azure.com (the Keys page, Endpoint)</span>
            </span>
          </template>

          <template v-if="form.route !== 'off'">
            <label for="mail-from" class="text-carbon-2">Sender address</label>
            <input id="mail-from" v-model="form.fromAddress" type="email" autocomplete="off" :class="field" data-testid="admin-email-from">
            <label for="mail-from-name" class="text-carbon-2">Sender name</label>
            <input id="mail-from-name" v-model="form.fromName" type="text" autocomplete="off" :class="field" data-testid="admin-email-from-name">
            <label for="mail-limit" class="text-carbon-2">Most emails a day</label>
            <span>
              <input
                id="mail-limit"
                v-model="limitText"
                type="text"
                inputmode="numeric"
                placeholder="No limit"
                aria-describedby="mail-limit-hint"
                :class="[field, 'max-w-[10rem]']"
                data-testid="admin-email-limit"
              >
              <span id="mail-limit-hint" class="block text-[11px] text-carbon-3 mt-1">Empty means no limit. Test emails are not counted.</span>
            </span>
            <label for="mail-hour" class="text-carbon-2">Summaries</label>
            <span class="flex flex-wrap items-center gap-2">
              <select id="mail-hour" v-model.number="form.summaryHourUtc" :class="[field, 'max-w-[8rem]']" aria-label="Summary hour, UTC" data-testid="admin-email-hour">
                <option v-for="h in HOURS" :key="h" :value="h">{{ String(h).padStart(2, '0') }}:00 UTC</option>
              </select>
              <select v-model.number="form.weeklyDay" :class="[field, 'max-w-[9rem]']" aria-label="Weekly summary day" data-testid="admin-email-day">
                <option v-for="(d, i) in WEEKDAYS" :key="d" :value="i">Weekly on {{ d }}</option>
              </select>
            </span>
          </template>
        </div>

        <div class="flex flex-wrap items-center gap-2 mt-5">
          <UiButton kind="primary" type="submit" data-testid="admin-email-save">{{ saving ? 'Saving' : 'Save' }}</UiButton>
          <UiButton data-testid="admin-email-test" :disabled="dirty || testing" @click="sendTest">{{ testing ? 'Sending' : 'Send a test email to me' }}</UiButton>
        </div>

        <p v-if="dirty" class="text-[12px] text-carbon-3 mt-2" data-testid="admin-email-test-hint">Save first: the test uses the saved settings.</p>
        <p v-if="saved" role="status" class="text-sm text-rag-green mt-3" data-testid="admin-email-saved">Saved. It applies from the next email.</p>
        <p v-if="saveError" role="alert" class="text-sm text-rag-red mt-3" data-testid="admin-email-save-error">{{ saveError }}</p>
        <p v-if="testResult" :role="testResult.ok ? 'status' : 'alert'" class="text-sm mt-3 break-words" :class="testResult.ok ? 'text-rag-green' : 'text-rag-red'" data-testid="admin-email-test-result">{{ testResult.text }}</p>
      </form>

      <p class="text-[11px] text-carbon-3 mt-4 leading-relaxed">
        The test goes to your own address and shows the relay's reply code and what it means if it fails. A change takes effect on the next email, no restart.
      </p>
    </template>
  </UiCard>
</template>
