import { SHARED_READ } from '../utils/render-reuse'

export interface MyProjectOption {
  id: string
  code: string
  display_name: string
  type: string
}

export function useMyProjects() {
  return useLazyFetch<{ projects: MyProjectOption[] }>('/api/v1/me/projects', {
    key: 'me-projects',
    default: () => ({ projects: [] }),
    ...SHARED_READ,
  })
}
