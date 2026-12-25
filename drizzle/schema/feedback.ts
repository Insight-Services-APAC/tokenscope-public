import { sql } from 'drizzle-orm'
import { bigint, boolean, customType, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { teammate } from './identity'

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' })

export const feedback = pgTable(
  'feedback',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    teammateId: uuid('teammate_id')
      .notNull()
      .references(() => teammate.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    text: text('text').notNull(),
    pagePath: text('page_path').notNull(),
    pageName: text('page_name').notNull(),
    senderRole: text('sender_role').notNull(),
    appVersion: text('app_version').notNull(),
    browser: text('browser').notNull(),
    state: text('state').notNull().default('new'),
    stateSetAt: timestamp('state_set_at', { withTimezone: true }).notNull(),
    issueUrl: text('issue_url'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    index('feedback_by_person').on(t.teammateId, t.createdAt),
    index('feedback_by_state').on(t.state, t.createdAt),
  ],
)

export const feedbackMessage = pgTable(
  'feedback_message',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    feedbackId: uuid('feedback_id')
      .notNull()
      .references(() => feedback.id, { onDelete: 'cascade' }),
    seq: bigint('seq', { mode: 'number' }).generatedAlwaysAsIdentity(),
    authorTeammateId: uuid('author_teammate_id').references(() => teammate.id, { onDelete: 'set null' }),
    fromAdmin: boolean('from_admin').notNull(),
    text: text('text').notNull(),
    toGithub: boolean('to_github').notNull().default(false),
    githubCommentId: bigint('github_comment_id', { mode: 'number' }),
    githubLogin: text('github_login'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    index('feedback_message_by_feedback').on(t.feedbackId, t.seq),
    uniqueIndex('feedback_message_by_comment').on(t.githubCommentId).where(sql`github_comment_id IS NOT NULL`),
  ],
)

export const feedbackPicture = pgTable('feedback_picture', {
  feedbackId: uuid('feedback_id')
    .primaryKey()
    .references(() => feedback.id, { onDelete: 'cascade' }),
  type: text('type').notNull(),
  bytes: bytea('bytes').notNull(),
})

export const feedbackSetting = pgTable('feedback_setting', {
  key: text('key').primaryKey().default('policy'),
  enabled: boolean('enabled').notNull(),
  pictures: boolean('pictures').notNull(),
  repository: text('repository'),
  issues: boolean('issues').notNull().default(false),
  appId: text('app_id'),
  updatedBy: uuid('updated_by').references(() => teammate.id),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export const feedbackIssue = pgTable(
  'feedback_issue',
  {
    feedbackId: uuid('feedback_id')
      .primaryKey()
      .references(() => feedback.id, { onDelete: 'cascade' }),
    repository: text('repository').notNull(),
    linkOrigin: text('link_origin'),
    number: integer('number'),
    queuedAt: timestamp('queued_at', { withTimezone: true }).notNull(),
    busyUntil: timestamp('busy_until', { withTimezone: true }),
    tries: integer('tries').notNull().default(0),
    problem: text('problem'),
    seenState: text('seen_state').notNull().default('open'),
    seenAt: timestamp('seen_at', { withTimezone: true }),
    stateFromGithubAt: timestamp('state_from_github_at', { withTimezone: true }),
    checkedAt: timestamp('checked_at', { withTimezone: true }),
    stopped: text('stopped'),
  },
  (t) => [index('feedback_issue_by_number').on(t.number)],
)

export const feedbackGithub = pgTable('feedback_github', {
  repository: text('repository').primaryKey(),
  issuesReadTo: timestamp('issues_read_to', { withTimezone: true }).notNull(),
  commentsReadTo: timestamp('comments_read_to', { withTimezone: true }).notNull(),
  waitUntil: timestamp('wait_until', { withTimezone: true }),
  problem: text('problem'),
  problemSince: timestamp('problem_since', { withTimezone: true }),
})
