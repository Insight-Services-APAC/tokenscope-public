<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useAdminAccess } from '../../../composables/useAdminAccess'
import { apiErrorDetail } from '../../../composables/useApiError'
import {
  CLIENT_FIRST_RELEASE,
  CONNECT_CLIENTS,
  needsMcpRegistration,
  managedSettingsJson,
  type ConnectClient,
  type ConnectConfig,
} from '#shared/connect'

definePageMeta({ layout: 'admin', middleware: 'admin' })

const { isPlatform } = useAdminAccess()

interface PolicyResp {
  configured: boolean
  marketplace_source: string
  marketplace_ref: string | null
  marketplace_name: string
  claude_plugin: string
  copilot_plugin: string
  codex_plugin: string
  enabled_clients: ConnectClient[]
  support_url: string | null
  updated_at: string | null
}

const { data: policy, error: fetchError, refresh } = useLazyFetch<PolicyResp | null>(
  '/api/v1/admin/settings/client-connection',
  { server: false, default: () => null, immediate: isPlatform.value },
)
const { data: connect } = useLazyFetch<ConnectConfig | null>('/api/v1/connect/config', {
  server: false,
  default: () => null,
  immediate: isPlatform.value,
})

const CLIENT_NAMES: Record<ConnectClient, string> = {
  'claude-code': 'Claude Code (Desktop and CLI)',
  'copilot-cli': 'Copilot CLI',
  codex: 'OpenAI Codex',
}

const managedSettings = computed(() =>
  managedSettingsJson(connect.value?.claudeMarketplaceUrl ?? null, policy.value?.enabled_clients ?? []),
)

const source = ref('')
const pinnedRef = ref('')
const marketplaceName = ref('')
const claudePlugin = ref('')
const copilotPlugin = ref('')
const codexPlugin = ref('')
const clients = ref<ConnectClient[]>([])
const supportUrl = ref('')
const needsRelease = computed(() => (pinnedRef.value === '' ? undefined : clients.value.find((c) => CLIENT_FIRST_RELEASE[c])))
watch(
  policy,
  (v) => {
    if (!v) return
    source.value = v.marketplace_source
    pinnedRef.value = v.marketplace_ref ?? ''
    marketplaceName.value = v.marketplace_name
    claudePlugin.value = v.claude_plugin
    copilotPlugin.value = v.copilot_plugin
    codexPlugin.value = v.codex_plugin
    clients.value = [...v.enabled_clients]
    supportUrl.value = v.support_url ?? ''
  },
  { immediate: true },
)

const saving = ref(false)
const saveError = ref<string | null>(null)
const saved = ref(false)
async function save() {
  saving.value = true
  saveError.value = null
  try {
    await $fetch('/api/v1/admin/settings/client-connection', {
      method: 'PUT',
      body: {
        marketplace_source: source.value,
        marketplace_ref: pinnedRef.value || null,
        marketplace_name: marketplaceName.value,
        claude_plugin: claudePlugin.value,
        copilot_plugin: copilotPlugin.value,
        codex_plugin: codexPlugin.value,
        enabled_clients: clients.value,
        support_url: supportUrl.value || null,
      },
    })
    saved.value = true
    setTimeout(() => (saved.value = false), 3000)
    await refresh()
  } catch (e: unknown) {
    saveError.value = apiErrorDetail(e, 'Save failed')
  } finally {
    saving.value = false
  }
}

const inputClass =
  'mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony'
</script>

<template>
  <div class="max-w-[1600px] mx-auto px-10 py-8 pb-20" data-testid="admin-policy-client-connection" data-admin-page="/admin/policies/client-connection">
    <UiPageHead
      eyebrow="Settings"
      title="Client connection"
      sub="What the Connect dialog tells developers to install, for this deployment."
    />
    <p v-if="!isPlatform" class="text-sm text-carbon-2">Only an Admin can view or change the client connection policy.</p>
    <template v-else>
      <UiFetchErrorBanner v-if="fetchError" :error="fetchError" label="the client connection policy" @retry="refresh" />
      <AdminPageSkeleton v-else-if="policy == null" :rows="6" :toolbar="false" class="max-w-2xl" />
      <UiCard v-else accent="zeal" class="max-w-2xl" data-testid="admin-client-connection">
        <UiEyebrow>Server</UiEyebrow>
        <div v-if="connect?.origin" class="mt-2" data-testid="admin-client-connection-origin">
          <p class="text-sm">Developers connect to this address. It is set when TokenScope is installed, not on this page.</p>
          <UiCodeBlock class="mt-2" :code="connect.origin" />
        </div>
        <p v-else-if="connect" class="text-sm text-rag-red mt-2" role="alert" data-testid="admin-client-connection-origin-missing">
          {{ connect.originMissingReason }} Until then the Connect dialog cannot show a server address.
        </p>
        <p v-if="connect?.claudeMarketplaceUrl" class="text-[12px] text-carbon-3 mt-2" data-testid="admin-client-connection-claude-served">
          Claude Code installs from this deployment's own plugin list, and that plugin already points here. No Git is needed.
          Claude Desktop users add the same address to their settings file, because the app's own form accepts only Git hosts.
          The Git source below is the command-line fallback the dialog lists under troubleshooting.
        </p>
        <UiCodeBlock v-if="connect?.claudeMarketplaceUrl" class="mt-2" :code="connect.claudeMarketplaceUrl" />
        <p v-if="connect && needsMcpRegistration(connect, 'claude-code')" class="text-[12px] text-carbon-3 mt-2" data-testid="admin-client-connection-claude-step">
          <template v-if="connect.claudeBundledOrigin">The Claude Code plugin from Git connects to {{ connect.claudeBundledOrigin }}</template>
          <template v-else>The Claude Code plugin from Git ships without a server</template>, so the dialog's Git steps include one that points it at this server.
        </p>
        <p v-if="connect && connect.origin && needsMcpRegistration(connect, 'copilot-cli')" class="text-[12px] text-carbon-3 mt-2" data-testid="admin-client-connection-copilot-step">
          The default Copilot CLI plugin build connects to {{ connect.copilotBundledOrigin }}, so the dialog adds a step that registers this server for the user.
        </p>

        <UiEyebrow class="mt-5">Where the plugin comes from</UiEyebrow>
        <div class="space-y-3 text-sm mt-3">
          <div>
            <label for="cc-source" class="text-[12px] font-semibold text-carbon">Source: a GitHub repository (as owner/repo) or a full git address</label>
            <input id="cc-source" v-model.trim="source" type="text" :class="inputClass" data-testid="admin-client-connection-source">
          </div>
          <div>
            <label for="cc-ref" class="text-[12px] font-semibold text-carbon">Fixed branch or tag (optional, Claude Code and Codex)</label>
            <input id="cc-ref" v-model.trim="pinnedRef" type="text" :class="inputClass" :aria-describedby="needsRelease ? 'cc-ref-codex' : undefined" data-testid="admin-client-connection-ref">
            <p v-if="needsRelease" id="cc-ref-codex" class="text-[11px] text-carbon-2 mt-1" data-testid="admin-client-connection-ref-codex">
              {{ CLIENT_NAMES[needsRelease] }} can only be installed from TokenScope {{ CLIENT_FIRST_RELEASE[needsRelease] }} or later. If this branch or tag is older, choose a newer one or untick {{ CLIENT_NAMES[needsRelease] }} below.
            </p>
          </div>
          <div>
            <label for="cc-mname" class="text-[12px] font-semibold text-carbon">Plugin list name, as the plugin list itself calls it</label>
            <input id="cc-mname" v-model.trim="marketplaceName" type="text" :class="inputClass" data-testid="admin-client-connection-marketplace-name">
          </div>
          <div class="grid grid-cols-3 gap-3">
            <div>
              <label for="cc-claude" class="text-[12px] font-semibold text-carbon">Claude Code plugin</label>
              <input id="cc-claude" v-model.trim="claudePlugin" type="text" :class="inputClass" data-testid="admin-client-connection-claude-plugin">
            </div>
            <div>
              <label for="cc-copilot" class="text-[12px] font-semibold text-carbon">Copilot CLI plugin</label>
              <input id="cc-copilot" v-model.trim="copilotPlugin" type="text" :class="inputClass" data-testid="admin-client-connection-copilot-plugin">
            </div>
            <div>
              <label for="cc-codex" class="text-[12px] font-semibold text-carbon">Codex plugin</label>
              <input id="cc-codex" v-model.trim="codexPlugin" type="text" :class="inputClass" data-testid="admin-client-connection-codex-plugin">
            </div>
          </div>
          <p class="text-[11px] text-carbon-3">
            Plugin names are the names the plugin list installs them under. Their commands keep the plugin's own
            prefix unless your build renames the plugin itself.
          </p>

          <fieldset>
            <legend class="text-[12px] font-semibold text-carbon">Clients offered</legend>
            <label v-for="c in CONNECT_CLIENTS" :key="c" class="flex items-center gap-2 mt-1">
              <input v-model="clients" type="checkbox" :value="c" :data-testid="`admin-client-connection-client-${c}`">
              {{ CLIENT_NAMES[c] }}
            </label>
          </fieldset>

          <div>
            <label for="cc-support" class="text-[12px] font-semibold text-carbon">Support link (optional, https)</label>
            <input id="cc-support" v-model.trim="supportUrl" type="url" :class="inputClass" data-testid="admin-client-connection-support">
          </div>

          <p v-if="!policy.configured" class="text-[11px] text-carbon-3 italic">Not set up yet: the dialog uses these defaults.</p>
          <p v-if="saveError" class="text-xs text-rag-red" role="alert">{{ saveError }}</p>
          <p v-if="saved" class="text-xs text-brand-harmony" data-testid="admin-client-connection-saved">Saved.</p>
          <div class="flex justify-end">
            <UiButton kind="primary" size="sm" :disabled="saving" data-testid="admin-client-connection-save" @click="save">
              {{ saving ? 'Saving…' : 'Save' }}
            </UiButton>
          </div>
        </div>
      </UiCard>

      <UiCard v-if="managedSettings" class="max-w-2xl mt-5" data-testid="admin-client-connection-managed">
        <div class="flex items-center gap-2">
          <UiEyebrow>Install for everyone</UiEyebrow>
          <UiBadge kind="rag-amber" data-testid="admin-client-connection-untested">Untested</UiBadge>
        </div>
        <p class="text-sm mt-2" data-testid="admin-client-connection-untested-note">
          Untested means we have not tried this with TokenScope. Claude Code describes these settings as the way to
          install a plugin on every computer, but a known Claude Code issue
          (<a href="https://github.com/anthropics/claude-code/issues/16870" target="_blank" rel="noopener noreferrer" class="text-brand-harmony font-semibold hover:underline">read the report</a>)
          says some apps ignore them, including the Windows desktop app. Try one computer before you roll it out.
        </p>
        <ol class="list-decimal pl-5 text-sm mt-3 space-y-3" data-testid="admin-client-connection-managed-steps">
          <li>
            Copy these settings.
            <UiCodeBlock class="mt-2" :code="managedSettings" data-testid="admin-client-connection-managed-json" />
          </li>
          <li>
            Add them to the settings file your device management already deploys, or create it. The file lives in a different place on each system:
            <ul class="text-[12px] text-carbon-3 list-disc pl-5 mt-1 space-y-1">
              <li>macOS<UiCodeBlock class="mt-1" code="/Library/Application Support/ClaudeCode/managed-settings.json" /></li>
              <li>Windows<UiCodeBlock class="mt-1" code="C:\Program Files\ClaudeCode\managed-settings.json" /></li>
              <li>Linux<UiCodeBlock class="mt-1" code="/etc/claude-code/managed-settings.json" /></li>
            </ul>
          </li>
          <li>
            If a device already added TokenScope from Git, remove it first, because Claude Code refuses a second source with the same name:
            <UiCodeBlock class="mt-1" code="/plugin marketplace remove tokenscope" />
          </li>
          <li>
            Developers still sign in and run this once:
            <UiCodeBlock class="mt-1" code="/tokenscope:setup" />
          </li>
        </ol>
        <p class="text-[12px] text-carbon-3 mt-3">These settings do not limit which plugin lists developers may add.</p>
      </UiCard>
    </template>
  </div>
</template>
