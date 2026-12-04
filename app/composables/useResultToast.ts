import { onBeforeUnmount, ref } from 'vue'

export type ResultToastKind = 'ok' | 'err'
export interface ResultToast {
  kind: ResultToastKind
  message: string
  seq: number
}

export const OK_MS = 8000

export function useResultToast() {
  const toast = ref<ResultToast | null>(null)
  let timer: ReturnType<typeof setTimeout> | null = null
  let seq = 0

  function clearTimer() {
    if (timer) clearTimeout(timer)
    timer = null
  }

  function flashToast(kind: ResultToastKind, message: string) {
    clearTimer()
    toast.value = { kind, message, seq: ++seq }
    if (kind === 'ok') timer = setTimeout(() => { toast.value = null; timer = null }, OK_MS)
  }

  function dismissToast() {
    clearTimer()
    toast.value = null
  }

  onBeforeUnmount(clearTimer)

  return { toast, flashToast, dismissToast }
}
