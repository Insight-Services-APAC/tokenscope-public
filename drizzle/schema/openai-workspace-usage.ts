import {
  bigint,
  boolean,
  date,
  foreignKey,
  index,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core'
import { providerEnterprise } from './governance'
import { teammate } from './identity'

export const openaiWorkspaceUser = pgTable(
  'openai_workspace_user',
  {
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => providerEnterprise.id, { onDelete: 'cascade' }),
    providerUserId: text('provider_user_id').notNull(),
    teammateId: uuid('teammate_id').references(() => teammate.id, { onDelete: 'set null' }),
    activeMember: boolean('active_member').notNull(),
    identityConflict: boolean('identity_conflict').notNull().default(false),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.connectionId, t.providerUserId] }),
    index('openai_workspace_user_teammate_idx').on(t.teammateId),
  ],
)

export const openaiWorkspaceUsageDay = pgTable(
  'openai_workspace_usage_day',
  {
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => providerEnterprise.id, { onDelete: 'cascade' }),
    usageDay: date('usage_day').notNull(),
    billingPlan: text('billing_plan').notNull(),
    pulledAt: timestamp('pulled_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.connectionId, t.usageDay] })],
)

export const openaiWorkspaceDailyUsage = pgTable(
  'openai_workspace_daily_usage',
  {
    connectionId: uuid('connection_id').notNull(),
    usageDay: date('usage_day').notNull(),
    providerUserId: text('provider_user_id').notNull(),
    clientId: text('client_id').notNull(),
    identityHeld: boolean('identity_held').notNull().default(false),
    credits: numeric('credits'),
    costUsd: numeric('cost_usd'),
    estimatedCostUsd: numeric('estimated_cost_usd'),
    uncachedInputTokens: bigint('uncached_input_tokens', { mode: 'number' }),
    cachedInputTokens: bigint('cached_input_tokens', { mode: 'number' }),
    outputTokens: bigint('output_tokens', { mode: 'number' }),
    totalTokens: bigint('total_tokens', { mode: 'number' }),
    messages: bigint('messages', { mode: 'number' }),
    chats: bigint('chats', { mode: 'number' }),
  },
  (t) => [
    primaryKey({ columns: [t.connectionId, t.usageDay, t.providerUserId, t.clientId] }),
    foreignKey({
      columns: [t.connectionId, t.usageDay],
      foreignColumns: [openaiWorkspaceUsageDay.connectionId, openaiWorkspaceUsageDay.usageDay],
    }).onDelete('cascade'),
  ],
)

export const openaiWorkspaceBillDay = pgTable(
  'openai_workspace_bill_day',
  {
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => providerEnterprise.id, { onDelete: 'cascade' }),
    usageDay: date('usage_day').notNull(),
    providerUserId: text('provider_user_id').notNull(),
    billingPlan: text('billing_plan').notNull(),
    totalCostUsd: numeric('total_cost_usd'),
    codexCostUsd: numeric('codex_cost_usd'),
    otherCostUsd: numeric('other_cost_usd'),
    charged: boolean('charged').notNull().default(false),
    pulledAt: timestamp('pulled_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.connectionId, t.usageDay, t.providerUserId] }),
    index('openai_workspace_bill_day_day_idx').on(t.usageDay),
    index('openai_workspace_bill_day_user_idx').on(t.connectionId, t.providerUserId),
  ],
)
