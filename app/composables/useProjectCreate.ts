import { ref } from 'vue'
import { apiErrorDetail, isConfirmedRejection } from './useApiError'

export interface ProjectCreateBody {
  code: string
  display_name: string
  type: string
  region_id: string
  cost_owning_unit_id: string
  wbs_code?: string
  end_date?: string
  pm_teammate_id?: string
  budget: { amount_usd: string; from: string; to: string }
}

export type ProjectCreateRoute = 'admin' | 'pmo'

export interface ProjectCreated {
  id: string
  code: string
  allocation_id: string
}

export function afterCreatePath(
  route: ProjectCreateRoute,
  created: ProjectCreated,
  who: { pmId: string | null; viewerId: string | null },
): string {
  if (route === 'admin') return `/allocations/${created.allocation_id}`
  if (who.pmId !== null && who.pmId === who.viewerId) return `/projects/${encodeURIComponent(created.code)}`
  return `/projects?created=${encodeURIComponent(created.code)}`
}

type PostFn =<T>(url: string, body: Record<string, unknown>) => Promise<T>

export const PROJECT_CREATE_URL: Record<ProjectCreateRoute, string> = {
  admin: '/api/v1/admin/projects',
  pmo: '/api/v1/projects',
}

export function useProjectCreate(deps?: { post?: PostFn }) {
  const post: PostFn =
    deps?.post ??
    (<T,>(url: string, body: Record<string, unknown>) =>
      $fetch<T>(url, { method: 'POST', body }) as Promise<T>)

  const submitting = ref(false)
  const error = ref<string | null>(null)
  const outcomeUnknown = ref(false)

  async function submit(route: ProjectCreateRoute, body: ProjectCreateBody): Promise<ProjectCreated | null> {
    if (submitting.value) return null
    submitting.value = true
    error.value = null
    outcomeUnknown.value = false
    try {
      return await post<ProjectCreated>(PROJECT_CREATE_URL[route], { ...body })
    } catch (err) {
      outcomeUnknown.value = !isConfirmedRejection(err)
      error.value = apiErrorDetail(err, 'Project create failed.')
      return null
    } finally {
      submitting.value = false
    }
  }

  return { submitting, error, outcomeUnknown, submit }
}
