<script setup lang="ts">
// why(rbac): /admin/** bounces non-admins, so the container passes isAdminRole and this renders nothing without it.
withDefaults(defineProps<{ canFix?: boolean }>(), { canFix: false })
</script>

<template>
  <NuxtLink
    v-if="canFix"
    to="/admin/reconciliation"
    class="text-[11px] font-semibold text-brand-harmony hover:underline whitespace-nowrap"
    data-testid="unallocated-remediation-link"
  >Fix org homing →</NuxtLink>
</template>
