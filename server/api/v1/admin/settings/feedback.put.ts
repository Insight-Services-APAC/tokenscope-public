import { defineEventHandler } from 'h3'
import { recordAuditEvent } from '../../../../db/audit'
import { clearCondition } from '../../../../alerts'
import { withRequestRls } from '../../../../db/request-rls'
import { requestClock } from '../../../../utils/request-clock'
import { readValidated } from '../../../../utils/validated-body'
import { askedFrom, refusal, requireFeedbackAdmin } from '../../../../feedback/guard'
import { cleanRepository } from '../../../../feedback/issue'
import { connectionProblem } from '../../../../feedback/github/check'
import { startReading } from '../../../../feedback/github/queue'
import { feedbackSettings, saveFeedbackSettings } from '../../../../feedback/settings'
import { FeedbackSettingsBody, type FeedbackSettings } from '../../../../../shared/schemas/feedback'

export default defineEventHandler(async (event): Promise<FeedbackSettings> => {
  const admin = await requireFeedbackAdmin(event)
  const body = await readValidated(event, FeedbackSettingsBody)
  const repository = body.repository === null ? null : cleanRepository(body.repository)
  if (body.repository !== null && repository === null) {
    throw refusal(400, 'Bad Request', 'That is not the address of a repository: https://host/owner/repository.')
  }
  const after: FeedbackSettings = { ...body, repository }

  const was = await withRequestRls(event, (tx) => feedbackSettings(tx))
  const connects = after.issues && !(was.issues && was.repository === after.repository && was.app_id === after.app_id)
  // why(invariant): GitHub is asked before the transaction that saves, so no database connection waits for it.
  const problem = connects ? await connectionProblem(after) : null
  if (problem !== null) throw refusal(400, 'Bad Request', problem)

  return withRequestRls(event, async (tx) => {
    const before = await feedbackSettings(tx)
    await saveFeedbackSettings(tx, after, admin.teammateId)
    if (connects) {
      await startReading(tx, after.repository!, requestClock(event).now)
      await recordAuditEvent(tx, {
        eventType: 'feedback-github-on',
        actorTeammateId: admin.teammateId,
        subjectKind: 'platform',
        payload: { repository: after.repository, app_id: after.app_id },
        ...askedFrom(event),
      })
    }
    if (connects || !after.issues) await clearCondition(tx, 'feedback-github', 'connection')
    await recordAuditEvent(tx, {
      eventType: 'feedback-settings-updated',
      actorTeammateId: admin.teammateId,
      subjectKind: 'platform',
      payload: { before, after },
      ...askedFrom(event),
    })
    return after
  })
})
