import { onMounted, onUnmounted } from 'vue'

export function useRefreshOnVisible(refresh: () => unknown): void {
  function onVisibilityChange() {
    if (document.visibilityState === 'visible') void refresh()
  }
  onMounted(() => document.addEventListener('visibilitychange', onVisibilityChange))
  onUnmounted(() => document.removeEventListener('visibilitychange', onVisibilityChange))
}
