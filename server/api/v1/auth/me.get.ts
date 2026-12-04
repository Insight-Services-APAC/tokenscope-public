import { consola } from 'consola'
import { defineEventHandler } from 'h3'
import { tryAuth } from '../../../utils/auth'
import { DEMO_PERSONAS } from '../../../../shared/auth/roles'
import { withRequestRls } from '../../../db/request-rls'
import {
  reportingNavFromRoleAlone,
  resolveReportingNav,
  type ReportingNav,
} from '../../../auth/nav-visibility'

export default defineEventHandler(async (event) => {
  const session = await tryAuth(event)
  if (!session) return { authenticated: false as const }

  let reporting: ReportingNav = { visible: false, scope: null }
  try {
    reporting =
      reportingNavFromRoleAlone(session.role) ??
      (await withRequestRls(event, (tx) =>
        resolveReportingNav(event, tx, session.teammateId, session.role, session.regionId),
      ))
  } catch (err) {
    consola.error(
      '[auth/me] reporting-nav verdict failed — degrading closed',
      err instanceof Error ? err : String(err),
    )
  }

  const persona = DEMO_PERSONAS.find((p) => p.email === session.email)
  return {
    authenticated: true,
    teammateId: session.teammateId,
    email: session.email,
    displayName: session.displayName,
    role: session.role,
    regionId: session.regionId,
    orgPath: session.orgPath,
    landing: persona?.landing ?? '/',
    reporting,
    ...(session.impersonatorEmail ? { impersonatorEmail: session.impersonatorEmail } : {}),
    ...(session.impersonatedAt ? { impersonatedAt: session.impersonatedAt } : {}),
  } as const
})
