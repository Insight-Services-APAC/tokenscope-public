<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import UiButton from '../ui/Button.vue'
import UiCard from '../ui/Card.vue'
import UiEyebrow from '../ui/Eyebrow.vue'
import UiFetchErrorBanner from '../ui/FetchErrorBanner.vue'
import AdminPageSkeleton from './AdminPageSkeleton.vue'
import { apiErrorDetail } from '../../composables/useApiError'
import { refreshAlertCounts } from '../../composables/useAlertCounts'
import { FeedbackSettingsBody, type FeedbackConnectionResult, type FeedbackSettings } from '#shared/schemas/feedback'

const URL_ENDPOINT = '/api/v1/admin/settings/feedback'
const loaded = ref<FeedbackSettings | null>(null)
const loadError = ref<unknown>(null)
const form = reactive({ enabled: true, pictures: false, repository: '', issues: false, app_id: '' })
const saving = ref(false)
const saved = ref(false)
const saveError = ref<string | null>(null)

function adopt(r: FeedbackSettings) {
  loaded.value = r
  Object.assign(form, { enabled: r.enabled, pictures: r.pictures, repository: r.repository ?? '', issues: r.issues, app_id: r.app_id ?? '' })
}

async function load() {
  loadError.value = null
  try {
    adopt(await $fetch<FeedbackSettings>(URL_ENDPOINT))
  } catch (e) {
    loadError.value = e
  }
}
void load()

const body = computed(() => ({
  enabled: form.enabled,
  pictures: form.pictures,
  repository: form.repository.trim().replace(/\/+$/, '') || null,
  issues: form.issues,
  app_id: String(form.app_id).trim() || null,
}))

const checking = ref(false)
const connection = ref<FeedbackConnectionResult | null>(null)
watch(() => [body.value.repository, body.value.app_id], () => (connection.value = null))

function notValid(): string | null {
  const wrong = FeedbackSettingsBody.safeParse(body.value).error?.issues.map((i) => i.path[0])
  if (!wrong) return null
  return wrong.includes('app_id')
    ? 'The App id is a number. It is on the page of the App in GitHub.'
    : 'The repository must be an address like https://<host>/<owner>/<repository>.'
}

async function check() {
  if (checking.value) return
  const { repository, app_id } = body.value
  const wrong = notValid()
  if (wrong) {
    connection.value = { ok: false, reason: wrong }
    return
  }
  connection.value = null
  checking.value = true
  let result: FeedbackConnectionResult
  try {
    result = await $fetch<FeedbackConnectionResult>(`${URL_ENDPOINT}/check`, { method: 'POST', body: { repository, app_id } })
  } catch (e) {
    result = { ok: false, reason: apiErrorDetail(e, 'The check failed.') }
  }
  checking.value = false
  // why(invariant): an answer about an address that was changed meanwhile is not shown for the new one.
  if (repository === body.value.repository && app_id === body.value.app_id) connection.value = result
}

async function save() {
  saved.value = false
  saveError.value = null
  saveError.value = notValid()
  if (saveError.value) return
  saving.value = true
  try {
    adopt(await $fetch<FeedbackSettings>(URL_ENDPOINT, { method: 'PUT', body: body.value }))
    saved.value = true
    await refreshAlertCounts()
  } catch (e) {
    saveError.value = apiErrorDetail(e, 'Save failed')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <UiFetchErrorBanner v-if="loadError" :error="loadError" label="the feedback settings" @retry="load" />
  <AdminPageSkeleton v-else-if="!loaded" :rows="3" :toolbar="false" class="max-w-2xl" />
  <UiCard v-else class="max-w-2xl" data-testid="feedback-settings">
    <UiEyebrow>Feedback</UiEyebrow>
    <form class="mt-3 space-y-4 text-sm" @submit.prevent="save">
      <label class="flex items-start gap-2">
        <input v-model="form.enabled" type="checkbox" class="mt-1" data-testid="feedback-setting-enabled">
        <span>
          <span class="block font-semibold text-carbon">People can send feedback</span>
          <span class="block text-[13px] text-carbon-3">Off refuses new feedback and messages. People who sent some can still read and delete it.</span>
        </span>
      </label>
      <label class="flex items-start gap-2">
        <input v-model="form.pictures" type="checkbox" class="mt-1" data-testid="feedback-setting-pictures">
        <span>
          <span class="block font-semibold text-carbon">Pictures allowed</span>
          <span class="block text-[13px] text-carbon-3">Turning it off keeps the pictures already sent until their 90 days are over.</span>
        </span>
      </label>
      <div>
        <label for="feedback-repository" class="block font-semibold text-carbon">GitHub repository</label>
        <input
          id="feedback-repository"
          v-model="form.repository"
          type="text"
          placeholder="https://<host>/<owner>/<repository>"
          aria-describedby="feedback-repository-hint"
          class="mt-1 w-full rounded-md border border-calm-2 px-3 py-2"
          data-testid="feedback-setting-repository"
        >
        <p id="feedback-repository-hint" class="mt-1 text-[13px] text-carbon-3">Use a private repository. The text people write goes there. Empty: no GitHub button.</p>
      </div>
      <label class="flex items-start gap-2">
        <input v-model="form.issues" type="checkbox" class="mt-1" data-testid="feedback-setting-issues">
        <span>
          <span class="block font-semibold text-carbon">Make an issue for every piece of feedback</span>
          <span class="block text-[13px] text-carbon-3">
            Each issue has the text, the sender's name and role, the page and a link to the picture. Answers and states come back from GitHub within 15 minutes.
            It needs a GitHub App on the repository, and starts with the next feedback sent.
          </span>
        </span>
      </label>
      <div v-if="form.issues">
        <label for="feedback-app-id" class="block font-semibold text-carbon">GitHub App id</label>
        <input
          id="feedback-app-id"
          v-model="form.app_id"
          type="text"
          inputmode="numeric"
          aria-describedby="feedback-app-id-hint"
          class="mt-1 w-40 rounded-md border border-calm-2 px-3 py-2"
          data-testid="feedback-setting-app-id"
        >
        <p id="feedback-app-id-hint" class="mt-1 text-[13px] text-carbon-3">
          The App may read and write issues, and is installed on this repository. Its private key is the deployment secret NUXT_GITHUB_APP_KEY_FEEDBACK.
        </p>
        <UiButton class="mt-2" size="sm" :disabled="checking" data-testid="feedback-check" @click="check">{{ checking ? 'Checking' : 'Check the connection' }}</UiButton>
        <p v-if="connection" role="status" class="mt-2" :class="connection.ok ? 'text-rag-green' : 'text-rag-red'" data-testid="feedback-check-result">
          {{ connection.ok ? 'The connection works.' : connection.reason }}
        </p>
      </div>
      <p v-if="saveError" role="alert" class="text-rag-red">{{ saveError }}</p>
      <p v-if="saved" role="status" class="text-rag-green">Saved.</p>
      <UiButton kind="primary" type="submit" :disabled="saving" data-testid="feedback-setting-save">{{ saving ? 'Saving' : 'Save' }}</UiButton>
    </form>
  </UiCard>
</template>
