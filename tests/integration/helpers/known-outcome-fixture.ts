import type { TestDb } from './db'

export const KO_NOW = new Date('2026-05-15T12:00:00.000Z')

export const KO_MAY_WINDOW = {
  startIso: '2026-05-01T00:00:00.000Z',
  endIso: '2026-06-01T00:00:00.000Z',
}

export const KO_MAY_PARTIAL_WINDOW = {
  startIso: '2026-05-06T00:00:00.000Z',
  endIso: '2026-05-08T00:00:00.000Z',
}

export const KO_JUN_WINDOW = {
  startIso: '2026-06-01T00:00:00.000Z',
  endIso: '2026-07-01T00:00:00.000Z',
}

export const KO_MAR_WINDOW = {
  startIso: '2026-03-01T00:00:00.000Z',
  endIso: '2026-04-01T00:00:00.000Z',
}

export interface CostCentreSumBackIds {
  projAtlas: string
}

export const KO_MAR_ARM1_ACTIVITY = 'feature-dev'

export const KO_MAR_ARM2_ACTIVITY = 'reconciled-catchup'

export const KO_MAR_MEMBER_UNTAGGED_USD = 12

export interface KnownOutcomeIds {
  regionApac: string
  regionEmea: string
  uApac: string
  uApacCto: string
  uApacDelivery: string
  uEmea: string
  uEmeaDelivery: string
  alice: string
  bob: string
  carol: string
  dave: string
  projScholarship: string
  projDeliveryx: string
  projEmea: string
}

export async function seedKnownOutcomeCompany(t: TestDb): Promise<KnownOutcomeIds> {
  const c = t.client

  const mkRegion = async (code: string, name: string) => {
    await c`INSERT INTO region (code, display_name) VALUES (${code}, ${name})`
    const [r] = await c<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code=${code}`
    return r!.id
  }
  const regionApac = await mkRegion('apac', 'APAC')
  const regionEmea = await mkRegion('emea', 'EMEA')

  const mkUnit = async (region: string, path: string, code: string, name: string) => {
    await c`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${region}::uuid, ${path}::ltree, ${code}, ${name}, 'bu', true)`
    const [r] = await c<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE region_id=${region}::uuid AND code=${code}`
    return r!.id
  }
  const uApac = await mkUnit(regionApac, 'apac', 'apac', 'APAC (default)')
  const uApacCto = await mkUnit(regionApac, 'apac.cto', 'apac-cto', 'CTO APAC')
  const uApacDelivery = await mkUnit(regionApac, 'apac.delivery', 'apac-delivery', 'APAC Delivery')
  const uEmea = await mkUnit(regionEmea, 'emea', 'emea', 'EMEA (default)')
  const uEmeaDelivery = await mkUnit(regionEmea, 'emea.delivery', 'emea-delivery', 'EMEA Delivery')

  const mkTeammate = async (region: string, orgUnitId: string, email: string) => {
    await c`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      VALUES ('oid-'||${email}, ${email}, ${email}, ${region}::uuid, ${orgUnitId}::uuid, true)`
    const [r] = await c<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${email}`
    return r!.id
  }
  const alice = await mkTeammate(regionApac, uApacCto, 'alice@ko.test')
  const bob = await mkTeammate(regionApac, uApacDelivery, 'bob@ko.test')
  const carol = await mkTeammate(regionEmea, uEmeaDelivery, 'carol@ko.test')
  const dave = await mkTeammate(regionApac, uApac, 'dave@ko.test')

  const mkInstance = async (teammateId: string, region: string, orgUnitId: string) => {
    await c`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
      VALUES (gen_random_uuid(), 'p', ${teammateId}::uuid, 'claude-code', ${region}::uuid, ${orgUnitId}::uuid, 'h', 'P')`
    const [r] = await c<{ id: string }[]>`SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${teammateId}::uuid LIMIT 1`
    return r!.id
  }
  const aliceInst = await mkInstance(alice, regionApac, uApacCto)
  const bobInst = await mkInstance(bob, regionApac, uApacDelivery)
  const carolInst = await mkInstance(carol, regionEmea, uEmeaDelivery)

  const mkProject = async (code: string, name: string, region: string, cou: string) => {
    await c`INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
      VALUES (${code}, 'hash-'||${code}, ${name}, 'billable', ${region}::uuid, ${cou}::uuid)`
    const [r] = await c<{ id: string }[]>`SELECT id::text AS id FROM project WHERE code=${code}`
    return r!.id
  }
  const projScholarship = await mkProject('PROJ-SCHOLARSHIP', 'Scholarship', regionApac, uApacCto)
  const projDeliveryx = await mkProject('PROJ-DELIVERYX', 'Delivery X', regionApac, uApacDelivery)
  const projEmea = await mkProject('PROJ-EMEA', 'EMEA Project', regionEmea, uEmeaDelivery)

  await c`INSERT INTO audit_event (event_type, actor_system, payload) VALUES ('seed', 'test', '{}'::jsonb)`
  const [{ id: auditId }] = await c<{ id: string }[]>`SELECT id::text AS id FROM audit_event ORDER BY ts_recorded DESC LIMIT 1`
  const mkAlloc = async (projectId: string, budget: number) => {
    await c`INSERT INTO allocation (scope_type, scope_id, budget_usd, effective, allocation_kind, audit_event_id)
      VALUES ('project', ${projectId}::uuid, ${budget}, tstzrange('2020-01-01', NULL, '[)'), 'baseline', ${auditId}::uuid)`
  }
  await mkAlloc(projScholarship, 500)
  await mkAlloc(projDeliveryx, 1000)
  await mkAlloc(projEmea, 1000)

  const ar = async (
    inst: string,
    tm: string,
    region: string,
    cou: string,
    projectId: string,
    cost: number,
    tokens: number,
    day: string,
  ) => {
    await c`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES (${inst}::uuid, ${tm}::uuid, ${region}::uuid, ${cou}::uuid, ${cou}::uuid, ${projectId}::uuid, 'claude-code', 'claude-sonnet-4-6', 'input', ${tokens}, ${cost}, 'tier-1', 'estimated', ${day}::timestamptz, ${'conv-' + tm + '-' + day})`
  }
  await ar(aliceInst, alice, regionApac, uApacCto, projScholarship, 100, 200_000, '2026-05-05T00:00:00Z')
  await ar(aliceInst, alice, regionApac, uApacDelivery, projDeliveryx, 250, 500_000, '2026-05-05T01:00:00Z')
  await ar(bobInst, bob, regionApac, uApacDelivery, projDeliveryx, 300, 600_000, '2026-05-06T00:00:00Z')
  await ar(carolInst, carol, regionEmea, uEmeaDelivery, projEmea, 200, 400_000, '2026-05-07T00:00:00Z')

  const asp = async (tm: string, cost: number, tok: number, day: string) => {
    await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
      VALUES (${tm}::uuid, ${day}::date, 'claude-code', ${tok}, ${tok}, ${cost}, 'anthropic-analytics-api', false)`
  }
  await asp(alice, 350, 350_000, '2026-05-05')
  await asp(bob, 300, 300_000, '2026-05-06')
  await asp(carol, 200, 200_000, '2026-05-07')
  await asp(dave, 50, 50_000, '2026-05-08')

  const uu = async (
    tm: string,
    region: string,
    orgUnitId: string,
    tool: string,
    cost: number,
    tokens: number,
    day: string,
  ) => {
    await c`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source)
      VALUES (${tm}::uuid, ${region}::uuid, ${orgUnitId}::uuid, ${day}::date, ${tool}, ${cost}, ${tokens}, 'api-reconciled')`
  }
  await uu(dave, regionApac, uApac, 'claude-code', 50, 100_000, '2026-05-08')
  await uu(alice, regionApac, uApacCto, 'copilot-cli', 5, 10_000, '2026-05-10')
  await uu(bob, regionApac, uApacDelivery, 'copilot-cli', 10, 20_000, '2026-05-11')

  await c`INSERT INTO provider_enterprise (provider, external_id, display_name)
    VALUES ('github', 'ko-ent', 'KO Enterprise')`
  const [{ id: entId }] = await c<{ id: string }[]>`SELECT id::text AS id FROM provider_enterprise WHERE external_id='ko-ent'`
  await c`INSERT INTO provider_org (provider, external_org_id, display_name, provider_enterprise_id, cost_owning_unit_id)
    VALUES ('github', 'ko-org', 'KO Org', ${entId}::uuid, ${uApacDelivery}::uuid)`
  const [{ id: orgId }] = await c<{ id: string }[]>`SELECT id::text AS id FROM provider_org WHERE external_org_id='ko-org'`
  await c`INSERT INTO copilot_pool_bill (month, provider_enterprise_id, provider_org_id, cost_owning_unit_id, seats, license_net_usd, overage_net_usd, included_allowance_usd, usage_gross_usd)
    VALUES ('2026-05-01'::date, ${entId}::uuid, ${orgId}::uuid, ${uApacDelivery}::uuid, 2, 40, 0, 100, 15)`

  return {
    regionApac,
    regionEmea,
    uApac,
    uApacCto,
    uApacDelivery,
    uEmea,
    uEmeaDelivery,
    alice,
    bob,
    carol,
    dave,
    projScholarship,
    projDeliveryx,
    projEmea,
  }
}

export async function seedCostCentreProjectSumBack(
  t: TestDb,
  ids: KnownOutcomeIds,
): Promise<CostCentreSumBackIds> {
  const c = t.client
  const { alice, bob, carol, regionApac, uApacCto, uApacDelivery, projDeliveryx, projScholarship } =
    ids

  const inst = async (teammateId: string) => {
    const [r] = await c<{ id: string }[]>`
      SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${teammateId}::uuid LIMIT 1`
    return r!.id
  }
  const aliceInst = await inst(alice)
  const bobInst = await inst(bob)
  const carolInst = await inst(carol)

  await c`INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
    VALUES ('PROJ-ATLAS', 'hash-PROJ-ATLAS', 'Atlas', 'billable', ${regionApac}::uuid, ${uApacDelivery}::uuid)`
  const [{ id: projAtlas }] = await c<{ id: string }[]>`SELECT id::text AS id FROM project WHERE code='PROJ-ATLAS'`

  const ar = async (
    instId: string,
    tm: string,
    cou: string | null,
    projectId: string | null,
    cost: number,
    day: string,
    conv: string,
    activity: string | null = null,
  ) => {
    await c`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id, activity)
      VALUES (${instId}::uuid, ${tm}::uuid, ${regionApac}::uuid, ${uApacDelivery}::uuid,
              ${cou}::uuid, ${projectId}::uuid, 'claude-code', 'claude-sonnet-4-6', 'input',
              ${cost * 2000}, ${cost}, 'tier-1', 'estimated', ${day}::timestamptz, ${conv}, ${activity})`
  }

  await ar(bobInst, bob, uApacDelivery, projDeliveryx, 120, '2026-03-03T09:00:00Z', 'ko-mar-deliveryx-bob', KO_MAR_ARM1_ACTIVITY)
  await ar(aliceInst, alice, uApacDelivery, projAtlas, 80, '2026-03-04T09:00:00Z', 'ko-mar-atlas-alice')
  await ar(carolInst, carol, uApacDelivery, projScholarship, 27, '2026-03-07T09:00:00Z', 'ko-mar-foreign-carol')
  await ar(bobInst, bob, uApacDelivery, null, 18, '2026-03-08T09:00:00Z', 'ko-mar-untagged-bob')
  await c`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${aliceInst}::uuid, ${alice}::uuid, ${regionApac}::uuid, ${uApacCto}::uuid,
            ${uApacCto}::uuid, ${projScholarship}::uuid, 'claude-code', 'claude-sonnet-4-6', 'input',
            128000, 64, 'tier-1', 'estimated', '2026-03-09T09:00:00Z'::timestamptz, 'ko-mar-scholarship-alice')`

  await c`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, project_id, activity, source)
    VALUES (${bob}::uuid, ${regionApac}::uuid, ${uApacDelivery}::uuid, '2026-03-05'::date,
            'claude-code', 45, 90000, ${projDeliveryx}::uuid, ${KO_MAR_ARM2_ACTIVITY}, 'api-reconciled')`

  await c`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, project_id, source)
    VALUES (${bob}::uuid, ${regionApac}::uuid, ${uApacDelivery}::uuid, '2026-03-10'::date,
            'claude-code', 12, 24000, NULL, 'api-reconciled')`

  await c`INSERT INTO actual_spend
      (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt,
       region_id, org_unit_id, cost_owning_unit_id, dimension_source)
    VALUES (${bob}::uuid, '2026-03-06'::date, 'claude-cowork', 33000, 33000, 33,
            'anthropic-analytics-api', false,
            ${regionApac}::uuid, ${uApacDelivery}::uuid, ${uApacDelivery}::uuid, 'ingest-snapshot')`

  return { projAtlas }
}

export async function seedAbDecompositionPlantings(t: TestDb, ids: KnownOutcomeIds): Promise<void> {
  const c = t.client
  const { alice, bob, carol, regionApac, uApacCto, uApacDelivery, projScholarship, projDeliveryx } = ids

  const [{ id: aliceInst }] = await c<{ id: string }[]>`SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${alice}::uuid LIMIT 1`
  const [{ id: bobInst }] = await c<{ id: string }[]>`SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${bob}::uuid LIMIT 1`

  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${alice}::uuid, '2026-05-05'::date, 'claude-ai', 120000, 120000, 120, 'anthropic-analytics-api', false)`
  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${bob}::uuid, '2026-05-06'::date, 'claude-cowork', 80000, 80000, 80, 'anthropic-analytics-api', false)`

  const quarantineConvId = 'quarantined-conv-alice'
  await c`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${aliceInst}::uuid, ${alice}::uuid, ${regionApac}::uuid, ${uApacCto}::uuid, ${uApacCto}::uuid, ${projScholarship}::uuid, 'claude-code', 'claude-sonnet-4-6', 'input', 150000, 75, 'tier-1', 'estimated', '2026-05-09T10:00:00Z'::timestamptz, ${quarantineConvId})`
  await c`INSERT INTO session_quarantine
      (conversation_id, instance_id, teammate_id, region_id, org_unit_id, session_ts_start, session_ts_end, instance_ts_start, cost_usd, tokens, reason)
    VALUES (${quarantineConvId}, ${aliceInst}::uuid, ${alice}::uuid, ${regionApac}::uuid, ${uApacCto}::uuid, '2026-05-09T10:00:00Z'::timestamptz, '2026-05-09T11:00:00Z'::timestamptz, '2026-05-01T00:00:00Z'::timestamptz, 75, 150000, 'api-uncorroborated')`

  const bobConv0512 = `conv-${bob}-2026-05-12T00:00:00Z`
  await c`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${bobInst}::uuid, ${bob}::uuid, ${regionApac}::uuid, ${uApacDelivery}::uuid, ${uApacDelivery}::uuid, ${projDeliveryx}::uuid, 'claude-code', 'claude-sonnet-4-6', 'input', 120000, 60, 'tier-1', 'estimated', '2026-05-12T00:00:00Z'::timestamptz, ${bobConv0512})`
  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${bob}::uuid, '2026-05-12'::date, 'claude-code', 45000, 45000, 45, 'anthropic-analytics-api', false)`

  await c`UPDATE copilot_pool_bill
    SET overage_net_usd = 8, unclassified_net_usd = 3
    WHERE month = '2026-05-01'::date`

  const rr = async (tm: string, usd: number, day: string, category: string) =>
    c`INSERT INTO reconciliation_record
        (teammate_id, provider, enterprise_ref, period_date, category, scope, actual_usd, otel_attributed_usd, delta_usd, spend_class, disposition, status)
      VALUES (${tm}::uuid, 'github', 'ent-ab-decomp', ${day}::date, ${category}, 'teammate', ${usd}, 0, ${usd}, 'indicative', 'ingest_only', 'proposed')`
  await rr(carol, 12, '2026-05-18', 'copilot_coding_agent')
  await rr(carol, 7, '2026-05-18', 'copilot_interactive')

  const resolvedConv = 'resolved-conv-bob'
  await c`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${bobInst}::uuid, ${bob}::uuid, ${regionApac}::uuid, ${uApacDelivery}::uuid, ${uApacDelivery}::uuid, ${projDeliveryx}::uuid, 'claude-code', 'claude-sonnet-4-6', 'input', 100000, 50, 'tier-1', 'estimated', '2026-05-14T00:00:00Z'::timestamptz, ${resolvedConv})`
  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${bob}::uuid, '2026-05-14'::date, 'claude-code', 50000, 50000, 50, 'anthropic-analytics-api', false)`
  await c`INSERT INTO session_quarantine
      (conversation_id, instance_id, teammate_id, region_id, org_unit_id, session_ts_start, session_ts_end, instance_ts_start, cost_usd, tokens, reason, resolved_at)
    VALUES (${resolvedConv}, ${bobInst}::uuid, ${bob}::uuid, ${regionApac}::uuid, ${uApacDelivery}::uuid, '2026-05-14T00:00:00Z'::timestamptz, '2026-05-14T01:00:00Z'::timestamptz, '2026-05-01T00:00:00Z'::timestamptz, 50, 100000, 'api-uncorroborated', '2026-05-15T00:00:00Z'::timestamptz)`

  const otherReasonConv = 'otherreason-conv-bob'
  await c`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${bobInst}::uuid, ${bob}::uuid, ${regionApac}::uuid, ${uApacDelivery}::uuid, ${uApacDelivery}::uuid, ${projDeliveryx}::uuid, 'claude-code', 'claude-sonnet-4-6', 'input', 60000, 30, 'tier-1', 'estimated', '2026-05-16T00:00:00Z'::timestamptz, ${otherReasonConv})`
  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${bob}::uuid, '2026-05-16'::date, 'claude-code', 30000, 30000, 30, 'anthropic-analytics-api', false)`
  await c`INSERT INTO session_quarantine
      (conversation_id, instance_id, teammate_id, region_id, org_unit_id, session_ts_start, session_ts_end, instance_ts_start, cost_usd, tokens, reason)
    VALUES (${otherReasonConv}, ${bobInst}::uuid, ${bob}::uuid, ${regionApac}::uuid, ${uApacDelivery}::uuid, '2026-05-16T00:00:00Z'::timestamptz, '2026-05-16T01:00:00Z'::timestamptz, '2026-05-01T00:00:00Z'::timestamptz, 30, 60000, 'no-covering-heartbeat')`

  await c`INSERT INTO region (code, display_name) VALUES ('orphanregion', 'Orphan Region')`
  const [{ id: regionOrphan }] = await c<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='orphanregion'`
  await c`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionOrphan}::uuid, 'orphan'::ltree, 'orphan', 'Orphan BU (no cost-owning ancestor)', 'bu', false)`
  const [{ id: uOrphan }] = await c<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='orphan'`
  await c`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
    VALUES ('oid-erin@ko.test', 'erin@ko.test', 'erin@ko.test', ${regionOrphan}::uuid, ${uOrphan}::uuid, true)`
  const [{ id: erin }] = await c<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email='erin@ko.test'`
  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${erin}::uuid, '2026-05-20'::date, 'claude-code', 17000, 17000, 17, 'anthropic-analytics-api', false)`
  await c`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source)
    VALUES (${erin}::uuid, ${regionOrphan}::uuid, ${uOrphan}::uuid, '2026-05-20'::date, 'claude-code', 17, 34000, 'api-reconciled')`

  const aliceQuarantinedConv = 'quarantined-with-api-alice'
  await c`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${aliceInst}::uuid, ${alice}::uuid, ${regionApac}::uuid, ${uApacCto}::uuid, ${uApacCto}::uuid, ${projScholarship}::uuid, 'claude-code', 'claude-sonnet-4-6', 'input', 56000, 28, 'tier-1', 'estimated', '2026-05-24T10:00:00Z'::timestamptz, ${aliceQuarantinedConv})`
  await c`INSERT INTO session_quarantine
      (conversation_id, instance_id, teammate_id, region_id, org_unit_id, session_ts_start, session_ts_end, instance_ts_start, cost_usd, tokens, reason)
    VALUES (${aliceQuarantinedConv}, ${aliceInst}::uuid, ${alice}::uuid, ${regionApac}::uuid, ${uApacCto}::uuid, '2026-05-24T10:00:00Z'::timestamptz, '2026-05-24T11:00:00Z'::timestamptz, '2026-05-01T00:00:00Z'::timestamptz, 28, 56000, 'api-uncorroborated')`
  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${alice}::uuid, '2026-05-24'::date, 'claude-code', 28000, 28000, 28, 'anthropic-analytics-api', false)`
  await c`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source)
    VALUES (${alice}::uuid, ${regionApac}::uuid, ${uApacCto}::uuid, '2026-05-24'::date, 'claude-code', 28, 56000, 'api-reconciled')`

  const bobConvJune = `conv-${bob}-2026-06-10T00:00:00Z`
  await c`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${bobInst}::uuid, ${bob}::uuid, ${regionApac}::uuid, ${uApacDelivery}::uuid, ${uApacDelivery}::uuid, ${projDeliveryx}::uuid, 'claude-code', 'claude-sonnet-4-6', 'input', 80000, 40, 'tier-1', 'estimated', '2026-06-10T00:00:00Z'::timestamptz, ${bobConvJune})`

  const bobConvTz = `conv-${bob}-2026-06-15T22:00:00Z`
  await c`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${bobInst}::uuid, ${bob}::uuid, ${regionApac}::uuid, ${uApacDelivery}::uuid, ${uApacDelivery}::uuid, ${projDeliveryx}::uuid, 'claude-code', 'claude-sonnet-4-6', 'input', 18000, 9, 'tier-1', 'estimated', '2026-06-15T22:00:00Z'::timestamptz, ${bobConvTz})`
  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${bob}::uuid, '2026-06-15'::date, 'claude-code', 9000, 9000, 9, 'anthropic-analytics-api', false)`

  const bobConvJun30 = `conv-${bob}-2026-06-30T12:00:00Z`
  await c`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${bobInst}::uuid, ${bob}::uuid, ${regionApac}::uuid, ${uApacDelivery}::uuid, ${uApacDelivery}::uuid, ${projDeliveryx}::uuid, 'claude-code', 'claude-sonnet-4-6', 'input', 14000, 7, 'tier-1', 'estimated', '2026-06-30T12:00:00Z'::timestamptz, ${bobConvJun30})`
  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${bob}::uuid, '2026-06-30'::date, 'claude-code', 7000, 7000, 7, 'anthropic-analytics-api', false)`

  await c`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source)
    VALUES (${carol}::uuid, ${regionApac}::uuid, ${uApacDelivery}::uuid, '2026-05-26'::date, 'claude-code', 11, 22000, 'api-reconciled')`

  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${carol}::uuid, '2026-05-22'::date, 'claude-code', 23000, 23000, 23, 'anthropic-analytics-api', false)`

  await c`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${aliceInst}::uuid, ${alice}::uuid, ${regionApac}::uuid, ${uApacCto}::uuid, ${uApacCto}::uuid, ${projScholarship}::uuid, 'copilot-cli', 'gpt-5', 'input', 12000, 6, 'tier-1', 'estimated', '2026-05-18T00:00:00Z'::timestamptz, 'copilot-otel-conv-alice')`

  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${carol}::uuid, '2026-05-24'::date, 'claude-code', 31000, 31000, 31, 'anthropic-analytics-api', true)`
  await c`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source)
    VALUES (${carol}::uuid, ${regionApac}::uuid, ${uApacDelivery}::uuid, '2026-05-24'::date, 'claude-code', 31, 62000, 'api-reconciled')`

  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${alice}::uuid, '2026-05-24'::date, 'claude-ai', 19000, 19000, 19, 'anthropic-analytics-api', true)`
  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${bob}::uuid, '2026-05-24'::date, 'copilot-cli', 13000, 13000, 13, 'github-billing-api', true)`

}

export async function seedUnhomedCausePlantings(t: TestDb, ids: KnownOutcomeIds): Promise<void> {
  const c = t.client
  const { alice, bob, carol, dave, regionApac, regionEmea } = ids

  const { makePlacementStore } = await import('../../../server/reconciliation/placement-store')
  const { unplacedOrgUnitIdForRegion } = await import('../../../server/auth/placement-home')
  const store = makePlacementStore(t.db)

  const globalUnplaced = await store.unplacedOrgUnitId()
  await c`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
    VALUES ('oid-frank@ko.test', 'frank@ko.test', 'Frank Unplaced',
            (SELECT region_id FROM org_unit WHERE id = ${globalUnplaced}::uuid),
            ${globalUnplaced}::uuid, true)`
  const [{ id: frank }] = await c<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email='frank@ko.test'`
  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${frank}::uuid, '2026-05-21'::date, 'claude-code', 41000, 41000, 41, 'anthropic-analytics-api', false)`
  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${frank}::uuid, '2026-05-21'::date, 'claude-ai', 5000, 5000, 5, 'anthropic-analytics-api', false)`

  const apacUnplaced = await unplacedOrgUnitIdForRegion(t.db, regionApac)
  await c`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
    VALUES ('oid-grace@ko.test', 'grace@ko.test', 'Grace Unplaced', ${regionApac}::uuid, ${apacUnplaced}::uuid, true)`
  const [{ id: grace }] = await c<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email='grace@ko.test'`
  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${grace}::uuid, '2026-05-21'::date, 'claude-code', 34000, 34000, 34, 'anthropic-analytics-api', false)`

  const [{ id: uOrphan }] = await c<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='orphan'`
  const [{ id: regionOrphan }] = await c<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='orphanregion'`
  await c`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
    VALUES ('oid-heidi@ko.test', 'heidi@ko.test', 'Heidi Orphan', ${regionOrphan}::uuid, ${uOrphan}::uuid, true)`
  const [{ id: heidi }] = await c<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email='heidi@ko.test'`
  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${heidi}::uuid, '2026-05-21'::date, 'claude-code', 9000, 9000, 9, 'anthropic-analytics-api', false)`

  const [{ id: entId }] = await c<{ id: string }[]>`SELECT id::text AS id FROM provider_enterprise WHERE external_id='ko-ent'`
  await c`INSERT INTO provider_org (provider, external_org_id, display_name, provider_enterprise_id, cost_owning_unit_id)
    VALUES ('github', 'ko-org-unhomed', 'KO Org (unhomed)', ${entId}::uuid, NULL)`
  const [{ id: unhomedOrgId }] = await c<{ id: string }[]>`SELECT id::text AS id FROM provider_org WHERE external_org_id='ko-org-unhomed'`
  await c`INSERT INTO copilot_pool_bill (month, provider_enterprise_id, provider_org_id, cost_owning_unit_id, seats, license_net_usd, overage_net_usd, included_allowance_usd, usage_gross_usd)
    VALUES ('2026-05-01'::date, ${entId}::uuid, ${unhomedOrgId}::uuid, NULL, 1, 29, 6, 0, 0)`
  await c`INSERT INTO copilot_overage_allocation (provider_enterprise_id, month, cost_owning_unit_id, policy, weight, allocated_usd, overage_net_usd)
    VALUES (${entId}::uuid, '2026-05-01'::date, NULL, 'consumption-share', 0, 8, 8)`

  await c`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
    SELECT 'oid-jun-nr-' || g, 'jun-nr-' || g || '@ko.test', 'June Unplaced ' || g,
           (SELECT region_id FROM org_unit WHERE id = ${globalUnplaced}::uuid),
           ${globalUnplaced}::uuid, true
    FROM generate_series(1, 25) g`
  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    SELECT t.id, '2026-06-11'::date, 'claude-code', 1000, 1000, 90 + g, 'anthropic-analytics-api', false
    FROM generate_series(1, 25) g
    JOIN teammate t ON t.email = 'jun-nr-' || g || '@ko.test'`

  const emeaUnplaced = await unplacedOrgUnitIdForRegion(t.db, regionEmea)
  const junHolding: [string, string, number][] = [
    ['jun-apac-a', apacUnplaced, 12],
    ['jun-apac-b', apacUnplaced, 11],
    ['jun-apac-c', apacUnplaced, 10],
    ['jun-emea-a', emeaUnplaced, 9],
    ['jun-emea-b', emeaUnplaced, 8],
  ]
  for (const [slug, unitId, usd] of junHolding) {
    await c`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      VALUES (${`oid-${slug}@ko.test`}, ${`${slug}@ko.test`}, ${`June Holding ${slug}`},
              (SELECT region_id FROM org_unit WHERE id = ${unitId}::uuid), ${unitId}::uuid, true)`
    await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
      SELECT id, '2026-06-11'::date, 'claude-code', 1000, 1000, ${usd}, 'anthropic-analytics-api', false
      FROM teammate WHERE email = ${`${slug}@ko.test`}`
  }

  await c`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit, retired_at)
    VALUES (${regionOrphan}::uuid, 'retired'::ltree, 'retired-root', 'Retired Cost Centre', 'bu', true, now())`
  const [{ id: uRetiredRoot }] = await c<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='retired-root'`
  await c`INSERT INTO org_unit (region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionOrphan}::uuid, ${uRetiredRoot}::uuid, 'retired.child'::ltree, 'retired-child',
            'Team under a retired cost centre', 'bu', false)`
  const [{ id: uRetiredChild }] = await c<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='retired-child'`
  await c`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
    VALUES ('oid-ivan@ko.test', 'ivan@ko.test', 'Ivan Retired-Ancestor', ${regionOrphan}::uuid, ${uRetiredChild}::uuid, true)`
  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    SELECT id, '2026-06-11'::date, 'claude-code', 1000, 1000, 13, 'anthropic-analytics-api', false
    FROM teammate WHERE email = 'ivan@ko.test'`

  await c`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionOrphan}::uuid, 'inverted'::ltree, 'inverted-parent',
            'Team ABOVE its own cost centre', 'bu', false)`
  const [{ id: uInvertedParent }] = await c<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='inverted-parent'`
  await c`INSERT INTO org_unit (region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionOrphan}::uuid, ${uInvertedParent}::uuid, 'inverted.child'::ltree, 'inverted-child',
            'Cost centre BELOW the team', 'bu', true)`
  await c`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
    VALUES ('oid-nina@ko.test', 'nina@ko.test', 'Nina Above-Her-Cost-Centre',
            ${regionOrphan}::uuid, ${uInvertedParent}::uuid, true)`
  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    SELECT id, '2026-06-11'::date, 'claude-code', 1000, 1000, 124, 'anthropic-analytics-api', false
    FROM teammate WHERE email = 'nina@ko.test'`

  await c`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionOrphan}::uuid, 'orphanb'::ltree, 'orphan-b', 'Second Orphan BU', 'bu', false)`
  const [{ id: uOrphanB }] = await c<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='orphan-b'`
  await c`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
    VALUES ('oid-oscar@ko.test', 'oscar@ko.test', 'Oscar Orphan-B',
            ${regionOrphan}::uuid, ${uOrphanB}::uuid, true)`
  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    SELECT id, '2026-06-11'::date, 'claude-code', 1000, 1000, 98, 'anthropic-analytics-api', false
    FROM teammate WHERE email = 'oscar@ko.test'`

  await c`INSERT INTO org_unit (region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionApac}::uuid, (SELECT id FROM org_unit WHERE code='apac'),
            'apac.holding_team'::ltree, 'apac-holding-team',
            'APAC Unplaced (under a cost centre)', 'holding', false)`
  await c`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
    VALUES ('oid-pia@ko.test', 'pia@ko.test', 'Pia Homed-But-Unplaced', ${regionApac}::uuid,
            (SELECT id FROM org_unit WHERE code='apac-holding-team'), true)`
  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    SELECT id, '2026-06-11'::date, 'claude-code', 1000, 1000, 77, 'anthropic-analytics-api', false
    FROM teammate WHERE email = 'pia@ko.test'`

  await c`INSERT INTO copilot_overage_allocation (provider_enterprise_id, month, cost_owning_unit_id, policy, weight, allocated_usd, overage_net_usd)
    VALUES (${entId}::uuid, '2026-06-01'::date, (SELECT id FROM org_unit WHERE code='apac-delivery'),
            'consumption-share', 1, 21, 21)`

  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${frank}::uuid, '2026-03-10'::date, 'claude-code', 1000, 1000, 60, 'anthropic-analytics-api', false)`
  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${bob}::uuid, '2026-03-10'::date, 'claude-code', 1000, 1000, -60, 'anthropic-analytics-api', false)`

  await c`INSERT INTO cou_owner (org_unit_id, teammate_id, revoked_at)
    VALUES ((SELECT id FROM org_unit WHERE code='apac-cto'), ${bob}::uuid, now())`
  await c`INSERT INTO cou_owner (org_unit_id, teammate_id)
    VALUES (${uRetiredRoot}::uuid, ${carol}::uuid)`

  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${dave}::uuid, '2026-01-15'::date, 'claude-code', 12000, 12000, 12, 'anthropic-analytics-api', true)`

  await c`INSERT INTO reporting_snapshot (period_month, closed_at, closed_by, basis, snapshot_version)
    VALUES ('2026-04-01'::date, now(), ${alice}::uuid, 'project-homed', 1)`
}
