import { defineEventHandler } from 'h3'
import { recordAuditEvent } from '../../../../../db/audit'
import { withRequestRls } from '../../../../../db/request-rls'
import { getPublicRequestURL } from '../../../../../utils/public-url'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import { readValidated } from '../../../../../utils/validated-body'
import { askedFrom, notFound, refusal, requireFeedbackAdmin } from '../../../../../feedback/guard'
import { issueInRepository } from '../../../../../feedback/issue'
import { byHandRefusal, giveUpIssue, lockIssueRow } from '../../../../../feedback/github/queue'
import { feedbackSettings } from '../../../../../feedback/settings'
import { adminFeedbackDetail, lockFeedback, setIssue } from '../../../../../feedback/store'
import { FeedbackIssueBody, type AdminFeedbackDetail } from '../../../../../../shared/schemas/feedback'

export default defineEventHandler(async (event): Promise<AdminFeedbackDetail> => {
  const admin = await requireFeedbackAdmin(event)
  const id = requireUuidParam(event, 'id', 'feedback id')
  const body = await readValidated(event, FeedbackIssueBody)

  return withRequestRls(event, async (tx) => {
    const found = await lockFeedback(tx, id)
    if (!found) throw notFound()
    const waiting = await lockIssueRow(tx, id)
    const refused = byHandRefusal((await feedbackSettings(tx)).issues, waiting)
    if (refused !== null) throw refusal(400, 'Bad Request', refused)
    // why(invariant): an issue that still waited is given up, or turning the setting on again would make a second.
    if (waiting) await giveUpIssue(tx, id)
    let url: string | null = null
    if (body.url !== null) {
      const { repository } = await feedbackSettings(tx)
      if (repository === null) throw refusal(400, 'Bad Request', 'No GitHub repository is set.')
      url = issueInRepository(repository, body.url)
      if (url === null) throw refusal(400, 'Bad Request', `That is not an issue in ${repository}.`)
    }
    if (url !== found.issue_url) {
      await setIssue(tx, id, url)
      await recordAuditEvent(tx, {
        eventType: 'feedback-issue-set',
        actorTeammateId: admin.teammateId,
        subjectKind: 'feedback',
        subjectId: id,
        payload: { set: url !== null, url },
        ...askedFrom(event),
      })
    }
    return (await adminFeedbackDetail(tx, id, getPublicRequestURL(event).origin))!
  })
})
