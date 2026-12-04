import { getCurrentScope, onScopeDispose, ref } from 'vue'

export function useDebouncedSearch<T>(options: {
  search: (term: string) => Promise<T>
  apply: (result: T) => void
  onError: (err: unknown) => void
  delayMs?: number
}) {
  const delayMs = options.delayMs ?? 250
  const pending = ref(false)
  let timer: ReturnType<typeof setTimeout> | null = null
  let seq = 0

  function run(term: string) {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      const token = ++seq
      pending.value = true
      options
        .search(term)
        .then((result) => {
          if (token !== seq) return
          options.apply(result)
        })
        .catch((err: unknown) => {
          if (token !== seq) return
          options.onError(err)
        })
        .finally(() => {
          if (token === seq) pending.value = false
        })
    }, delayMs)
  }

  function cancel() {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    seq++
    pending.value = false
  }

  if (getCurrentScope()) onScopeDispose(cancel)

  return { run, cancel, pending }
}
