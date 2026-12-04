import { createError, defineEventHandler } from 'h3'
import { AiBudgetUnitsQuery } from '../../../../shared/schemas/ai-budget-views'
import { copilotFinanceMode } from '../../../reports/copilot-mode'
import { buildUnits, UnitNotVisible } from '../../../ai-budget/units'
import { getValidated } from '../../../utils/validated-body'
import { withAiBudget, writeUnitPeopleAudit } from '../../../ai-budget/request'

export default defineEventHandler(async (event) => {
  const q = await getValidated(event, AiBudgetUnitsQuery)
  const year = q.month ? Number(q.month.slice(0, 4)) : q.year
  const out = await withAiBudget(event, { allowOwner: true, year }, async (c) => {
    try {
      const r = await buildUnits(c.tx, {
        now: c.now,
        year: c.year,
        month: q.month ?? null,
        unit: q.unit ?? null,
        audience: c.audience,
        copilotMode: copilotFinanceMode(),
        microsoftOn: c.microsoftOn,
        people: { limit: q.people_limit, cursor: q.people_cursor ?? null, q: q.people_q ?? null },
      })
      return { ...r, session: c.session }
    } catch (e) {
      if (e instanceof UnitNotVisible) throw createError({ statusCode: 404, statusMessage: 'Not Found' })
      throw e
    }
  })
  if (out.peopleAudit) await writeUnitPeopleAudit(event, out.session, { ...out.peopleAudit, via: 'screen' })
  return out.body
})
