<script setup lang="ts">
defineProps<{
  windowLabel?: string
  basis?: string
  note?: string
}>()
</script>

<template>
  <section class="space-y-5">
    <div
      v-if="windowLabel"
      class="flex items-baseline gap-x-3 gap-y-1 flex-wrap pb-2 border-b-2 border-calm print:break-after-avoid"
    >
      <span
        class="text-[17px] font-extrabold tracking-[-0.2px] text-carbon"
        data-testid="report-band-window"
      >{{ windowLabel }}</span>
      <span
        v-if="basis"
        class="text-[12.5px] text-carbon-2"
        data-testid="report-band-basis"
      >{{ basis }}</span>
      <span
        v-if="note"
        class="ml-auto text-[11.5px] text-carbon-3"
        data-testid="report-band-note"
      >{{ note }}</span>
    </div>

    <div class="space-y-6">
      <slot />
    </div>
  </section>
</template>
