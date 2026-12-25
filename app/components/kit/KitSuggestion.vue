<script setup lang="ts">
defineProps<{ title: string; detail?: string; action: string }>()
defineEmits<{ action: [] }>()
</script>

<template>
  <div class="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-0.5 rounded-xl bg-paper px-4 py-3.5">
    <strong class="col-start-1 font-bold">{{ title }}</strong>
    <p v-if="detail" class="col-start-1 text-[15px] text-carbon-2">{{ detail }}</p>
    <button type="button" class="col-start-2 row-span-2 row-start-1 whitespace-nowrap rounded-lg border border-rule bg-white px-3 py-1.5 text-[13px] font-semibold text-brand-harmony hover:bg-brand-harmony-sheer" @click="$emit('action')">
      {{ action }}
    </button>
  </div>
</template>
