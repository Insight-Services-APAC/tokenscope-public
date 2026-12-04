<script setup lang="ts">
import UiButton from '../ui/Button.vue'
import { buildExportUrl, type ExportParams } from './export-url'

const props = defineProps<{
  endpoint: string
  params: ExportParams
  filename: string
}>()

function download() {
  if (!import.meta.client) return
  const url = buildExportUrl(props.endpoint, props.params)
  const a = document.createElement('a')
  a.href = url
  a.download = props.filename
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  a.remove()
}
</script>

<template>
  <UiButton
    kind="secondary"
    size="sm"
    class="print:hidden"
    data-testid="export-csv-button"
    :title="`Download ${filename}`"
    @click="download"
  >
    Export CSV
  </UiButton>
</template>
