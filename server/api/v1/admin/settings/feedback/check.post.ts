import { defineEventHandler } from 'h3'
import { readValidated } from '../../../../../utils/validated-body'
import { refusal, requireFeedbackAdmin } from '../../../../../feedback/guard'
import { connectionProblem } from '../../../../../feedback/github/check'
import { cleanRepository } from '../../../../../feedback/issue'
import { FeedbackConnectionBody, type FeedbackConnectionResult } from '../../../../../../shared/schemas/feedback'

export default defineEventHandler(async (event): Promise<FeedbackConnectionResult> => {
  await requireFeedbackAdmin(event)
  const body = await readValidated(event, FeedbackConnectionBody)
  const repository = body.repository === null ? null : cleanRepository(body.repository)
  if (body.repository !== null && repository === null) {
    throw refusal(400, 'Bad Request', 'That is not the address of a repository: https://host/owner/repository.')
  }
  const reason = await connectionProblem({ repository, app_id: body.app_id })
  return reason === null ? { ok: true } : { ok: false, reason }
})
