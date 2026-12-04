import {
  pgTable,
  uuid,
  text,
  timestamp,
  jsonb,
} from 'drizzle-orm/pg-core'
import { region, orgUnit, teammate } from './identity'

export const instanceAttestation = pgTable('instance_attestation', {
  instanceId: uuid('instance_id').primaryKey(),
  principalOid: text('principal_oid').notNull(),
  principalEmail: text('principal_email'),
  teammateId: uuid('teammate_id')
    .notNull()
    .references(() => teammate.id),
  projectCodeHash: text('project_code_hash'),
  rawProjectCode: text('raw_project_code'),
  tool: text('tool').notNull(),
  sessionTokenHash: text('session_token_hash').unique(),
  tsStart: timestamp('ts_start', { withTimezone: true }).notNull().defaultNow(),
  tsExpectedEnd: timestamp('ts_expected_end', { withTimezone: true }),
  tsActualEnd: timestamp('ts_actual_end', { withTimezone: true }),
  tsPurged: timestamp('ts_purged', { withTimezone: true }),
  lastBearerAt: timestamp('last_bearer_at', { withTimezone: true }),
  regionId: uuid('region_id')
    .notNull()
    .references(() => region.id),
  orgUnitId: uuid('org_unit_id')
    .notNull()
    .references(() => orgUnit.id),
  costOwningUnitId: uuid('cost_owning_unit_id')
    .references(() => orgUnit.id),
  attestationState: text('attestation_state').notNull().default('attested'),
  identityState: text('identity_state').notNull().default('confirmed'),
  claimedEmail: text('claimed_email'),
  clientPluginVersion: text('client_plugin_version'),
  clientCliVersion: text('client_cli_version'),
  clientVersionAt: timestamp('client_version_at', { withTimezone: true }),
  clientPlatform: text('client_platform'),
  clientSurface: text('client_surface'),
  setupMode: text('setup_mode'),
  deploymentEnv: text('deployment_env'),
  joinerReadAt: timestamp('joiner_read_at', { withTimezone: true }),
  displayName: text('display_name'),
  notes: jsonb('notes'),
})
