import { consola } from 'consola'
import { defineEventHandler } from 'h3'
import { tryAuth } from '../../../utils/auth'
import { DEMO_PERSONAS, isPlatformAdmin } from '../../../../shared/auth/roles'
import { withRequestRls } from '../../../db/request-rls'
import {
  reportingNavFromRoleAlone,
  resolveFinopsNav,
  resolveReportingNav,
  type ReportingNav,
} from '../../../auth/nav-visibility'

export default defineEventHandler(async (event) => {
  const session = await tryAuth(event)
  if (!session) return { authenticated: false as const }

  // why(security): these are the answers when the read below fails, so a grant that cannot be read opens nothing.
  let nav: { reporting: ReportingNav; finops: boolean } = {
    reporting: reportingNavFromRoleAlone(session.role) ?? { visible: false, scope: null },
    finops: isPlatformAdmin(session.role),
  }
  if (!isPlatformAdmin(session.role)) {
    try {
      nav = await withRequestRls(event, async (tx) => ({
        reporting: await resolveReportingNav(event, tx, session.teammateId, session.role, session.regionId),
        finops: await resolveFinopsNav(event, tx, session),
      }))
    } catch (err) {
      consola.error(
        '[auth/me] reporting and FinOps menu verdict failed — degrading closed',
        err instanceof Error ? err : String(err),
      )
    }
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
    reporting: nav.reporting,
    finops: nav.finops,
    ...(session.impersonatorEmail ? { impersonatorEmail: session.impersonatorEmail } : {}),
    ...(session.impersonatedAt ? { impersonatedAt: session.impersonatedAt } : {}),
  } as const
})
