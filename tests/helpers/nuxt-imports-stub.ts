import { ref, type Ref } from 'vue'

export function useRuntimeConfig(): Record<string, unknown> {
  return { app: { baseURL: '/' }, public: {} }
}

export function useState<T>(_key: string, init?: () => T): Ref<T> {
  return ref(init ? init() : undefined) as Ref<T>
}

export function useCookie<T>(_name: string, _opts?: unknown): Ref<T | null> {
  return ref(null) as Ref<T | null>
}
