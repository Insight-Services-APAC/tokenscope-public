<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { fmtInstant } from '../../composables/useFormat'
import { useViewerZone } from '../../composables/useViewerZone'
import { adminMailErrorText } from '../../composables/useAdminMailError'

interface SecretRow {
  name: string
  usedFor: string
  set: boolean
  lastSetAt: string | null
  lastSetBy: string | null
  generatable: boolean
  rotateWarning: string | null
}
interface SecretsResp {
  writable: boolean
  reason: null | 'no-vault' | 'no-writer'
  secrets: SecretRow[]
}

const emit = defineEmits<{ changed: [] }>()

const { timeZone } = useViewerZone()
const data = ref<SecretsResp | null>(null)
const loadError = ref<unknown>(null)

async function load() {
  loadError.value = null
  try {
    data.value = await $fetch<SecretsResp>('/api/v1/admin/secrets')
  } catch (e) {
    loadError.value = e
  }
}
onMounted(load)
defineExpose({ refresh: load })

const whyReadOnly = computed(() => {
  const d = data.value
  if (!d || d.writable) return null
  return d.reason === 'no-writer'
    ? 'This deployment has no secret writer; see the install guide.'
    : 'Set by the deployment; cannot be changed here.'
})

function lastSet(r: SecretRow): { when: string; by: string } {
  if (!r.set) return { when: 'Not set', by: '' }
  const when = r.lastSetAt ? fmtInstant(r.lastSetAt, timeZone.value) : ''
  const by = r.lastSetBy === 'deploy' ? 'at deploy' : r.lastSetBy === 'outside' ? 'outside TokenScope' : r.lastSetBy ? `by ${r.lastSetBy}` : ''
  return { when, by }
}

const target = ref<SecretRow | null>(null)
const mode = ref<'generate' | 'paste'>('paste')
const pasted = ref('')
const submitting = ref(false)
const formError = ref<string | null>(null)
const done = ref<string | null>(null)
const unknownOutcome = ref<string | null>(null)
const panelRef = ref<HTMLElement | null>(null)
let opener: HTMLElement | null = null

async function open(r: SecretRow, ev: Event) {
  opener = ev.currentTarget as HTMLElement | null
  target.value = r
  mode.value = r.generatable ? 'generate' : 'paste'
  pasted.value = ''
  formError.value = null
  done.value = null
  unknownOutcome.value = null
  await nextTick()
  panelRef.value?.focus()
}
function cancel() {
  pasted.value = ''
  target.value = null
  formError.value = null
  opener?.focus()
}

async function submit() {
  const r = target.value
  if (!r || submitting.value) return
  // why(security): the pasted secret leaves the reactive field before the request, so no page state retains it.
  const value = pasted.value
  pasted.value = ''
  if (mode.value === 'paste' && value === '') {
    formError.value = 'Paste a value first.'
    return
  }
  submitting.value = true
  formError.value = null
  try {
    const res = await $fetch<{ recorded?: boolean } | null>(`/api/v1/admin/secrets/${encodeURIComponent(r.name)}`, {
      method: 'PUT',
      body: mode.value === 'generate' ? { generate: true } : { value },
    })
    done.value = res?.recorded === false
      ? 'Saved, but recording who changed it failed. Tell your platform team.'
      : `${r.name} ${r.set ? 'rotated' : 'set'}. The next email uses it.`
    target.value = null
    await load()
    emit('changed')
  } catch (e) {
    const x = e as { data?: { data?: { reason?: string }; reason?: string } }
    if ((x?.data?.data?.reason ?? x?.data?.reason) === 'outcome-unknown') {
      unknownOutcome.value = adminMailErrorText(e, 'We could not tell whether the secret was saved. Check Last set before trying again.')
      target.value = null
      await load()
    } else {
      formError.value = adminMailErrorText(e, 'The secret could not be saved')
    }
  } finally {
    pasted.value = ''
    submitting.value = false
  }
}
</script>

<template>
  <UiCard id="admin-secrets-card" accent="vision" tabindex="-1" data-testid="admin-secrets-card">
    <UiEyebrow>Secrets</UiEyebrow>
    <h2 class="text-lg font-bold text-carbon mt-1 mb-1">Secrets this TokenScope uses</h2>
    <p class="text-sm text-carbon-2 mb-4">
      You can set or rotate these. Nobody can read them back here: not on this page, not through the API, not in any log.
      The relay password works only with the relay host, port and user name it was set for.
      A secret that is not set leaves the feature that needs it switched off.
      Other secrets (database, sign-in) are set only at deploy and are not listed.
    </p>

    <UiFetchErrorBanner v-if="loadError" :error="loadError" label="the secrets list" @retry="load" />
    <div v-else-if="!data" class="h-24 rounded bg-calm-1 animate-pulse" aria-hidden="true" data-testid="admin-secrets-loading" />
    <template v-else>
      <p v-if="whyReadOnly" class="text-sm text-carbon-2 mb-3" data-testid="admin-secrets-readonly">{{ whyReadOnly }}</p>
      <div class="overflow-x-auto">
        <table class="w-full text-sm">
          <thead>
            <tr class="text-left text-xs text-carbon-2 border-b border-calm-2">
              <th scope="col" class="py-2 pr-3 font-semibold">Secret</th>
              <th scope="col" class="py-2 pr-3 font-semibold">Used for</th>
              <th scope="col" class="py-2 pr-3 font-semibold">Last set</th>
              <th scope="col" class="py-2"><span class="sr-only">Action</span></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in data.secrets" :key="r.name" class="border-b border-calm-2 last:border-0" :data-testid="`admin-secret-${r.name}`">
              <td class="py-3 pr-3"><code class="font-mono text-xs bg-calm-1 rounded px-1.5 py-0.5">{{ r.name }}</code></td>
              <td class="py-3 pr-3 text-carbon">{{ r.usedFor }}</td>
              <td class="py-3 pr-3 text-carbon">
                {{ lastSet(r).when }}
                <span v-if="lastSet(r).by" class="block text-carbon-3 text-xs">{{ lastSet(r).by }}</span>
              </td>
              <td class="py-3 text-right">
                <UiButton
                  v-if="data.writable"
                  size="sm"
                  :aria-label="`${r.set ? 'Rotate' : 'Set'} ${r.name}`"
                  :data-testid="`admin-secret-open-${r.name}`"
                  @click="open(r, $event)"
                >{{ r.set ? 'Rotate' : 'Set' }}</UiButton>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <p v-if="unknownOutcome" role="alert" class="text-sm text-brand-hunger font-semibold mt-3" data-testid="admin-secrets-unknown">{{ unknownOutcome }}</p>
      <p v-if="done" role="status" class="text-sm text-rag-green mt-3" data-testid="admin-secrets-done">{{ done }}</p>

      <form
        v-if="target"
        ref="panelRef"
        tabindex="-1"
        role="group"
        aria-labelledby="secret-panel-title"
        class="mt-4 rounded-xl border-2 border-brand-harmony p-4"
        data-testid="admin-secret-panel"
        @submit.prevent="submit"
        @keydown.esc="cancel"
      >
        <h3 id="secret-panel-title" class="text-sm font-bold text-carbon mb-2">{{ target.set ? 'Rotate' : 'Set' }} {{ target.name }}</h3>

        <fieldset v-if="target.generatable" class="flex flex-wrap items-center gap-4 mb-3 text-sm">
          <legend class="sr-only">New value</legend>
          <label class="flex items-center gap-1.5"><input v-model="mode" type="radio" value="generate" data-testid="admin-secret-mode-generate"> Generate one for me</label>
          <label class="flex items-center gap-1.5"><input v-model="mode" type="radio" value="paste" data-testid="admin-secret-mode-paste"> Paste one</label>
        </fieldset>

        <div v-if="mode === 'paste'" class="mb-3">
          <label for="secret-value" class="block text-sm text-carbon-2 mb-1">New value</label>
          <input
            id="secret-value"
            v-model="pasted"
            type="password"
            autocomplete="new-password"
            spellcheck="false"
            :readonly="submitting"
            class="w-full max-w-[24rem] rounded-md border border-calm px-2.5 py-1.5 text-sm text-carbon bg-white"
            data-testid="admin-secret-value"
          >
        </div>

        <p v-if="target.rotateWarning" class="text-sm rounded-md bg-brand-hunger-sheer text-brand-heart px-3 py-2 mb-3" data-testid="admin-secret-warning">{{ target.rotateWarning }}</p>

        <p v-if="formError" role="alert" class="text-sm text-rag-red mb-3" data-testid="admin-secret-error">{{ formError }}</p>

        <div class="flex gap-2">
          <UiButton kind="primary" type="submit" data-testid="admin-secret-submit">{{ submitting ? 'Saving' : target.set ? 'Rotate' : 'Set' }}</UiButton>
          <UiButton data-testid="admin-secret-cancel" @click="cancel">Cancel</UiButton>
        </div>
        <p class="text-[11px] text-carbon-3 mt-3">
          Saved as a new version in the secret store, so it can be rolled back there. The page records who and when, never the value.
        </p>
      </form>
    </template>
  </UiCard>
</template>
