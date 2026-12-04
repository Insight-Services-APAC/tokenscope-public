<script setup lang="ts">
import { computed } from 'vue'
import ScopeAcrossRegions from './ScopeAcrossRegions.vue'
import ScopeRegional from './ScopeRegional.vue'
import { useReportState } from '../../composables/useReportState'
import { showsAllRegions } from './region-shell'

interface RegionMeta {
  region?: { landing: 'all-regions' | 'own-region' | null; allRegions: boolean }
}

const rs = useReportState()

const { data: meta } = await useFetch<RegionMeta>('/api/v1/reports/meta', { key: 'reports-meta', retry: false })

const isAllRegions = computed<boolean>(() =>
  showsAllRegions(rs.region.value, rs.ou.value, meta.value?.region?.landing),
)
</script>

<template>
  <ScopeAcrossRegions v-if="isAllRegions" />
  <ScopeRegional v-else />
</template>
