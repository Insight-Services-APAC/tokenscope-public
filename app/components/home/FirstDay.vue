<script setup lang="ts">
import KitCard from '../kit/KitCard.vue'
import HomeConnect, { type ConnectDevice } from './Connect.vue'

defineProps<{ devices: readonly ConnectDevice[] | null }>()
</script>

<template>
  <KitCard data-testid="first-day">
    <h2 class="mb-3 text-lg font-bold">Connect a tool and my usage shows here by itself.</h2>
    <HomeConnect :devices="devices" large />
    <p class="mt-3 text-carbon-2">After that, use the tool as usual: its cost arrives here a few minutes later, ready to put on a project.</p>
  </KitCard>
</template>
