import { onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'

// why(perf): a section below the first screen is read when it comes near view; true for good once seen.
export function useInView(el: Ref<HTMLElement | null>): Ref<boolean> {
  const seen = ref(false)
  let observer: IntersectionObserver | null = null
  onMounted(() => {
    if (typeof IntersectionObserver === 'undefined') {
      seen.value = true
      return
    }
    observer = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return
      seen.value = true
      observer?.disconnect()
    }, { rootMargin: '300px' })
    watch(el, (node) => node && !seen.value && observer?.observe(node), { immediate: true, flush: 'post' })
  })
  onBeforeUnmount(() => observer?.disconnect())
  return seen
}
