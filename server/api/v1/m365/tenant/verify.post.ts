import { defineEventHandler, createError } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { requireM365Preview } from '../../../../m365/gate'
import { withRequestRls } from '../../../../db/request-rls'
import { requestClock } from '../../../../utils/request-clock'
import * as m365 from '../../../../azure/m365-cost'
import { addDays } from '../../../../m365/days'
import { connectedTenant, readStates } from '../../../../m365/tenant'

type Probe = { read: m365.M365Read; run: () => Promise<m365.M365Outcome<unknown>> }

export default defineEventHandler(async (event) => {
  await requireM365Preview(event)
  await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const tenant = await withRequestRls(event, (tx) => connectedTenant(tx))
  if (!tenant) throw createError({ statusCode: 404, statusMessage: 'Not Found', data: { detail: 'No tenant is connected.' } })

  const today = requestClock(event).today
  const probes: Probe[] = [
    { read: 'service', run: () => m365.serviceUsage(addDays(today, -3)) },
    { read: 'funding', run: () => m365.funding(today.slice(0, 7)) },
    { read: 'balance', run: () => m365.balance() },
    { read: 'seat_report', run: () => m365.seatReport() },
  ]
  const people = m365.userUsageProbe(addDays(today, -3))
  const policies = m365.spendingPolicies()
  probes.push({ read: 'people', run: () => people }, { read: 'policies', run: () => policies })
  const results = await Promise.all(probes.map(async (p) => ({ read: p.read, out: await p.run() })))
  const [person] = await people.then((o) => (o.kind === 'ok' ? o.rows : []))
  const groupPolicy = await policies.then((o) => (o.kind === 'ok' ? o.rows.find((p) => p['@odata.type'] === '#microsoft.graph.selectedGroupsSpendingPolicy') : undefined))
  const later: Probe[] = []
  if (person) {
    later.push(
      { read: 'sessions', run: () => m365.userSessions(person.userId, addDays(today, -3)) },
      { read: 'person_balance', run: () => m365.userServiceBalances(person.userId) },
    )
  }
  if (groupPolicy) later.push({ read: 'policy_groups', run: () => m365.policyGroups(groupPolicy.id) })
  results.push(...(await Promise.all(later.map(async (p) => ({ read: p.read, out: await p.run() })))))
  return await withRequestRls(event, async (tx) => {
    for (const { read, out } of results) {
      const permission =
        out.kind === 'ok' || out.kind === 'missing' || out.kind === 'schema' ? 'granted' : out.kind === 'denied' ? 'missing' : 'error'
      const error =
        out.kind === 'denied' ? `HTTP ${out.status}` : out.kind === 'failed' ? out.detail : out.kind === 'throttled' ? 'throttled by Microsoft' : null
      await tx.execute(sql`
        INSERT INTO m365_read_status (read, permission, last_error, checked_at) VALUES (${read}, ${permission}, ${error}, now())
        ON CONFLICT (read) DO UPDATE SET permission = EXCLUDED.permission, last_error = EXCLUDED.last_error, checked_at = now()`)
    }
    return { reads: await readStates(tx) }
  })
})
