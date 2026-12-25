<template>
  <!-- why(invariant): one page width: the header and each page take the same side padding, so the logo lines up with the content. -->
  <div class="px-[max(3vw,16px,calc((100vw_-_1760px)/2))]">
    <slot />
  </div>
</template>
