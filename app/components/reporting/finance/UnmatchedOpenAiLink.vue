<script setup lang="ts">
// why(rbac): as UnallocatedRemediationLink, only an admin can open the page. OpenAI accounts are matched to people by email address, so that is where a missing person is found or added.
withDefaults(defineProps<{ canFix?: boolean }>(), { canFix: false })
</script>

<template>
  <NuxtLink
    v-if="canFix"
    to="/admin/users"
    class="text-[11px] font-semibold text-brand-harmony hover:underline whitespace-nowrap"
    data-testid="unmatched-openai-link"
  >Match accounts by email →</NuxtLink>
</template>
