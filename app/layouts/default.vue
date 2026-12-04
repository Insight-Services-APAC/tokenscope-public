<template>
  <div class="min-h-screen flex flex-col bg-paper">
    <a
      href="#main-content"
      class="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:top-2 focus:left-2 focus:px-4 focus:py-2 focus:rounded-md focus:bg-brand-harmony focus:text-white focus:font-semibold"
    >Skip to content</a>
    <NavAppHeader />
    <UiRateLimitNotice />
    <main id="main-content" class="flex-1 min-w-0">
      <slot />
    </main>
    <NavAppFooter />
  </div>
</template>
