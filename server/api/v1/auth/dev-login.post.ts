import { createError, defineEventHandler, readValidatedBody } from 'h3'
import { eq } from 'drizzle-orm'
import { DevLoginBody } from '../../../../shared/schemas/auth'
import { getPersona } from '../../../../shared/auth/roles'
import { assertSameOrigin } from '../../../auth/csrf'
import { tryAuth, isPersonaOverrideAllowed } from '../../../utils/auth'
import { setPersonaOverrideCookie } from '../../../utils/persona-override-cookie'
import { evaluatePersonaGate } from '../../../auth/persona-override'
import { currentServerDeployEnv, isDemoCapableEnv } from '../../../../shared/env/deploy-env'
import { getDb, schema } from '../../../db'
import { recordAuditEvent } from '../../../db/audit'
import { markSignedInBestEffort } from '../../../auth/first-use'

export default defineEventHandler(async (event) => {
  const caller = await tryAuth(event)
  const verdict = evaluatePersonaGate(
    {
      devMode: process.env.NUXT_OIDC_AUTH_DEV_MODE === 'true',
      allowOverride: isPersonaOverrideAllowed(),
      demoCapable: isDemoCapableEnv(currentServerDeployEnv()),
    },
    caller,
  )
  if (!verdict.allowed) {
    if (verdict.status === 401) {
      throw createError({
        statusCode: 401,
        statusMessage: 'Unauthenticated',
        data: {
          type: 'https://tokenscope.example.com/errors/unauthenticated',
          title: 'Unauthenticated',
          status: 401,
          detail: 'Persona override requires a signed-in admin session.',
        },
      })
    }
    if (verdict.status === 403) {
      throw createError({
        statusCode: 403,
        statusMessage: 'Forbidden',
        data: {
          type: 'https://tokenscope.example.com/errors/forbidden',
          title: 'Forbidden',
          status: 403,
          detail: 'Persona override is restricted to Admins.',
        },
      })
    }
    // why(security): refusals answer 404 with no reason so a probing client learns nothing.
    throw createError({ statusCode: 404, statusMessage: 'Not Found' })
  }

  assertSameOrigin(event)

  let impersonatorOid: string | undefined
  let impersonatorEmail: string | undefined
  let actorTeammateId: string | null = null

  if (verdict.mode === 'override' && caller) {
    const db = getDb()
    const [callerRow] = await db
      .select({ entraOid: schema.teammate.entraOid })
      .from(schema.teammate)
      .where(eq(schema.teammate.id, caller.teammateId))
      .limit(1)
    if (!callerRow) {
      throw createError({
        statusCode: 401,
        statusMessage: 'Stale session',
        data: {
          type: 'https://tokenscope.example.com/errors/stale-session',
          title: 'Stale session',
          status: 401,
          detail: 'Calling session refers to a teammate that no longer exists.',
        },
      })
    }
    impersonatorOid = caller.impersonatorOid ?? callerRow.entraOid
    impersonatorEmail = caller.impersonatorEmail ?? caller.email
    actorTeammateId = caller.teammateId
  }

  const body = await readValidatedBody(event, (data) => DevLoginBody.parse(data))
  const persona = getPersona(body.persona)
  if (!persona) {
    throw createError({ statusCode: 400, statusMessage: 'Unknown persona' })
  }

  const db = getDb()
  const [tm] = await db
    .select({
      id: schema.teammate.id,
      email: schema.teammate.email,
      displayName: schema.teammate.displayName,
      regionId: schema.teammate.regionId,
      orgUnitId: schema.teammate.orgUnitId,
    })
    .from(schema.teammate)
    .where(eq(schema.teammate.email, persona.email))
    .limit(1)
  if (!tm) {
    throw createError({
      statusCode: 500,
      statusMessage: 'Persona teammate row missing — run npm run db:seed',
    })
  }

  if (impersonatorOid && impersonatorEmail) {
    await recordAuditEvent(db, {
      eventType: 'persona-impersonation',
      actorTeammateId: actorTeammateId,
      actorSystem: 'dev-login',
      subjectKind: 'teammate',
      subjectId: tm.id,
      payload: {
        actualOid: impersonatorOid,
        actualEmail: impersonatorEmail,
        personaKey: persona.key,
        personaEmail: tm.email,
        personaRole: persona.role,
        env: process.env.NODE_ENV ?? 'unknown',
      },
    })
  } else {
    await recordAuditEvent(db, {
      eventType: 'dev-login',
      actorTeammateId: tm.id,
      actorSystem: 'dev-login',
      subjectKind: 'teammate',
      subjectId: tm.id,
      payload: { persona: persona.key, role: persona.role, mode: 'dev' },
    })
    await markSignedInBestEffort(db, tm.id)
  }

  setPersonaOverrideCookie(event, {
    targetTeammateId: tm.id,
    issuedAt: new Date().toISOString(),
    ...(impersonatorOid ? { impersonatorOid } : {}),
    ...(impersonatorEmail ? { impersonatorEmail } : {}),
  })

  return { authenticated: true, landing: persona.landing, role: persona.role }
})
