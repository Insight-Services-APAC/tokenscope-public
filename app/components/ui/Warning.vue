<template>
  <div
    role="alert"
    class="flex items-start gap-2 rounded-md border border-brand-hunger/40 bg-brand-hunger-sheer px-3 py-2 text-xs text-brand-heart"
  >
    <span aria-hidden="true" class="font-bold">&#9888;</span>
    <p class="leading-relaxed"><span class="font-bold">Warning:</span> <slot /></p>
  </div>
</template>
