<script setup lang="ts">
import { computed } from 'vue'
import { formatBuildStamp, type BuildInfo } from '#shared/build-info'
import { useRefreshOnVisible } from '../../composables/useRefreshOnVisible'
import { earlyFetchOption } from '../../utils/early-fetch'

const { data, refresh } = useFetch<BuildInfo>('/api/v1/meta/build', {
  lazy: true,
  server: false,
  $fetch: earlyFetchOption,
})

useRefreshOnVisible(refresh)

const stamp = computed(() => (data.value ? formatBuildStamp(data.value) : ''))
</script>

<template>
  <span v-if="stamp" class="font-mono" data-testid="build-stamp">{{ stamp }}</span>
</template>
