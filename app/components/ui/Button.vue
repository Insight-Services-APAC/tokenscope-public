<script setup lang="ts">
import { computed } from 'vue'

const props = withDefaults(
  defineProps<{
    kind?: 'primary' | 'secondary' | 'ghost' | 'cta'
    size?: 'sm' | 'md' | 'lg'
    type?: 'button' | 'submit' | 'reset'
    to?: string
  }>(),
  {
    kind: 'secondary',
    size: 'md',
    type: 'button',
    to: undefined,
  },
)

const buttonClass = computed(() => [
  'inline-flex items-center gap-2 rounded-lg font-bold tracking-tight whitespace-nowrap border no-underline hover:no-underline transition-[background-color,border-color,color,box-shadow] duration-150 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-harmony disabled:cursor-not-allowed disabled:bg-calm-2 disabled:text-carbon-3 disabled:border-transparent disabled:shadow-none',
  props.size === 'sm' && 'px-3 py-1.5 text-xs',
  props.size === 'md' && 'px-[18px] py-2.5 text-sm',
  props.size === 'lg' && 'px-6 py-3.5 text-[15px]',
  props.kind === 'primary' && 'border-transparent bg-brand-harmony text-white hover:bg-[#4a2161]',
  props.kind === 'secondary' &&
    'bg-white text-carbon border-calm hover:border-brand-harmony hover:text-brand-harmony',
  props.kind === 'ghost' &&
    'border-transparent bg-transparent text-carbon-2 hover:bg-brand-harmony-sheer hover:text-brand-harmony',
  props.kind === 'cta' && 'border-transparent bg-brand-hustle text-white hover:bg-[#b50848]',
])
</script>

<template>
  <NuxtLink v-if="to" :to="to" :class="buttonClass">
    <slot />
  </NuxtLink>
  <button v-else :type="type" :class="buttonClass">
    <slot />
  </button>
</template>
