import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { clearCondition, notify, removeNotice, reportCondition } from '../alerts'
import {
  FEEDBACK_KIND_LABELS,
  FEEDBACK_STATE_LABELS,
  adminFeedbackHref,
  feedbackHref,
  type FeedbackKind,
  type FeedbackNoticeFacts,
  type FeedbackState,
} from '../../shared/schemas/feedback'
import { answerStart, feedbackName, givenName } from './wording'

type Db = PostgresJsDatabase<Record<string, unknown>>

const subjectKey = (id: string) => `feedback:${id}`

// why(security): the fact line reaches emails and rows kept after the feedback is deleted, so it holds the kind and nothing the person wrote.
export async function countAsNew(db: Db, id: string, kind: FeedbackKind): Promise<void> {
  await reportCondition(db, 'feedback-new', { key: subjectKey(id) }, {
    line: `New feedback: ${FEEDBACK_KIND_LABELS[kind]}`,
    href: adminFeedbackHref(id),
  })
}

export async function stopCountingAsNew(db: Db, id: string): Promise<void> {
  await clearCondition(db, 'feedback-new', subjectKey(id))
}

export async function tellSender(
  db: Db,
  f: { id: string; senderId: string; text: string },
  news: { by: string; answer: string | null; state: FeedbackState | null },
): Promise<void> {
  const who = givenName(news.by)
  const facts: FeedbackNoticeFacts = {
    line:
      news.answer === null && news.state !== null
        ? `${who} set your feedback to ${FEEDBACK_STATE_LABELS[news.state]}`
        : `${who} answered your feedback`,
    href: feedbackHref(f.id),
    wrote: feedbackName(f.text),
    answer: news.answer === null ? null : answerStart(news.answer),
    state: news.state,
    relatedEntityKind: 'feedback',
    relatedEntityId: f.id,
  }
  // why(invariant): the earlier notice goes first, so one feedback has one notice and a later answer is unread again.
  await forgetNotice(db, f.id, f.senderId)
  await notify(db, 'feedback-answered', f.senderId, subjectKey(f.id), { ...facts })
}

export async function forgetNotice(db: Db, id: string, senderId: string): Promise<void> {
  await removeNotice(db, 'feedback-answered', senderId, subjectKey(id), id)
}
