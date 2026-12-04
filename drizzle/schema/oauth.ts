import { sql } from 'drizzle-orm'
import { pgTable, uuid, text, timestamp, boolean } from 'drizzle-orm/pg-core'
import { teammate } from './identity'
import { instanceAttestation } from './instance-attestation'

export const oauthClient = pgTable('oauth_client', {
  clientId: uuid('client_id').primaryKey().default(sql`gen_random_uuid()`),
  clientSecretHash: text('client_secret_hash').notNull(),
  clientName: text('client_name').notNull().default('MCP Client'),
  redirectUris: text('redirect_uris').array().notNull(),
  internal: boolean('internal').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const oauthAuthCode = pgTable('oauth_auth_code', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  codeHash: text('code_hash').notNull().unique(),
  clientId: uuid('client_id')
    .notNull()
    .references(() => oauthClient.clientId, { onDelete: 'cascade' }),
  teammateId: uuid('teammate_id')
    .notNull()
    .references(() => teammate.id, { onDelete: 'cascade' }),
  redirectUri: text('redirect_uri').notNull(),
  codeChallenge: text('code_challenge').notNull(),
  codeChallengeMethod: text('code_challenge_method').notNull(),
  scope: text('scope').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  tokenIssuedAt: timestamp('token_issued_at', { withTimezone: true }),
  sessionIssuedAt: timestamp('session_issued_at', { withTimezone: true }),
})

export const oauthToken = pgTable('oauth_token', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  accessTokenHash: text('access_token_hash').notNull().unique(),
  refreshTokenHash: text('refresh_token_hash').notNull().unique(),
  clientId: uuid('client_id')
    .notNull()
    .references(() => oauthClient.clientId, { onDelete: 'cascade' }),
  teammateId: uuid('teammate_id')
    .notNull()
    .references(() => teammate.id, { onDelete: 'cascade' }),
  scope: text('scope').notNull(),
  accessIssuedAt: timestamp('access_issued_at', { withTimezone: true }).notNull().defaultNow(),
  accessExpiresAt: timestamp('access_expires_at', { withTimezone: true }).notNull(),
  refreshIssuedAt: timestamp('refresh_issued_at', { withTimezone: true }).notNull().defaultNow(),
  refreshExpiresAt: timestamp('refresh_expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  prevAccessTokenHash: text('prev_access_token_hash'),
  prevValidUntil: timestamp('prev_valid_until', { withTimezone: true }),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  instanceId: uuid('instance_id').references(() => instanceAttestation.instanceId, {
    onDelete: 'set null',
  }),
})

export const emitHandoff = pgTable('emit_handoff', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  codeHash: text('code_hash').notNull().unique(),
  teammateId: uuid('teammate_id')
    .notNull()
    .references(() => teammate.id, { onDelete: 'cascade' }),
  instanceId: uuid('instance_id')
    .notNull()
    .references(() => instanceAttestation.instanceId, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
})
