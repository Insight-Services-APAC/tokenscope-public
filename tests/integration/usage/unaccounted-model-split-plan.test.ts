// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { createCapturingDb, type CapturedStatement } from '../volume/harness'
import { corroboratedOtelDaily } from '../../../server/usage/corroborated-otel'
import { reconcileUnaccountedUsage } from '../../../server/usage/unaccounted-reconciliation'

let t: TestDb

const DAY = '2026-06-10'
const PEOPLE = 300
const COPILOT_PEOPLE = 40
const MODELS_PER_PERSON = 3
const STATEMENT_LIMIT_MS = 20_000

const id = (n: number) => `9a1e0000-0000-4000-8000-${String(n).padStart(12, '0')}`
const idSql = (offset: number) => `('9a1e0000-0000-4000-8000-' || lpad((${offset} + n)::text, 12, '0'))::uuid`
const REGION = id(1)
const UNIT = id(2)
const PERSON = 1_000
const DEVICE = 5_000

const TABLES = [
  'actual_spend',
  'attribution_record',
  'provider_usage_fact',
  'reconciliation_record',
  'unaccounted_usage',
  'unaccounted_usage_model',
]

interface PlanNode {
  'Node Type': string
  'Parent Relationship'?: string
  'Relation Name'?: string
  'CTE Name'?: string
  'Plan Rows'?: number
  Plans?: PlanNode[]
}

const JOINS = ['Nested Loop', 'Hash Join', 'Merge Join']

function nodes(root: PlanNode): PlanNode[] {
  return [root, ...(root.Plans ?? []).flatMap(nodes)]
}

function reads(root: PlanNode, table: string): boolean {
  return nodes(root).some((n) => n['Relation Name']?.startsWith(table))
}

function joinsTelemetryToProviderFacts(n: PlanNode): boolean {
  if (!JOINS.includes(n['Node Type'])) return false
  const sides = n.Plans ?? []
  return sides.some((a) =>
    sides.some((b) => a !== b && reads(a, 'attribution_record') && reads(b, 'provider_usage_fact')),
  )
}

function searchesWantedPerRow(n: PlanNode): boolean {
  return n['Parent Relationship'] === 'SubPlan' && nodes(n).some((c) => c['CTE Name'] === 'wanted')
}

async function planOf(st: CapturedStatement): Promise<PlanNode> {
  const [row] = await t.client.unsafe<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }[]>(
    `EXPLAIN (FORMAT JSON) ${st.text}`,
    st.params as never[],
  )
  return row!['QUERY PLAN'][0]!.Plan
}

async function reconcileBounded(): Promise<CapturedStatement[]> {
  const worker = createCapturingDb(t.url, { statement_timeout: STATEMENT_LIMIT_MS })
  try {
    await reconcileUnaccountedUsage(worker.db, { startDate: DAY, endDate: DAY, sweepDismissals: false })
    return worker.drain().filter((st) => st.text.includes('api_model AS ('))
  } finally {
    await worker.end()
  }
}

type SplitRow = { id: string; model: string; cost_usd: string; tokens: string }

async function storedSplit(): Promise<SplitRow[]> {
  return [
    ...(await t.db.execute<SplitRow>(sql`
      SELECT m.unaccounted_usage_id::text AS id, m.model, m.cost_usd::text AS cost_usd, m.tokens::text AS tokens
        FROM unaccounted_usage_model m JOIN unaccounted_usage u ON u.id = m.unaccounted_usage_id
       WHERE u.day = ${DAY}::date
       ORDER BY 1, m.model COLLATE "C"`)),
  ]
}

// why(invariant): the split written out as the plain left join it stands for; telemetry carries no surface, so only an interactive row has it subtracted.
async function splitByLeftJoin(): Promise<SplitRow[]> {
  return [
    ...(await t.db.execute<SplitRow>(sql`
      WITH otel AS MATERIALIZED (${corroboratedOtelDaily({
        startExpr: sql`${DAY}::date::timestamptz`,
        endExpr: sql`(${DAY}::date + 1)::timestamptz`,
        withTool: true,
        withTokens: true,
        withModel: true,
      })}),
      api AS MATERIALIZED (
        SELECT u.id, u.teammate_id, u.day, u.tool, u.surface, u.cost_usd AS r_usd, u.tokens AS r_tok, btrim(f.model) AS model,
               SUM(f.cost_usd) AS api_usd,
               SUM(COALESCE(f.input_tokens, 0) + COALESCE(f.output_tokens, 0)) FILTER (WHERE f.cost_type IS NULL) AS api_tokens
          FROM unaccounted_usage u
          JOIN provider_usage_fact f ON f.teammate_id = u.teammate_id AND f.date = u.day AND f.tool = u.tool
           AND (f.provider <> 'github' OR f.cost_type IS NULL OR f.cost_type = 'ai-credits-billed:' || u.surface)
         WHERE u.day = ${DAY}::date AND f.model IS NOT NULL
         GROUP BY u.id, btrim(f.model)
      ),
      floored AS (
        SELECT a.id, a.model, a.r_usd, a.r_tok,
               GREATEST(0, COALESCE(a.api_usd, 0) - COALESCE(o.otel_usd, 0)) AS f_usd,
               GREATEST(0, COALESCE(a.api_tokens, 0) - COALESCE(o.otel_tokens, 0)) AS f_tok
          FROM api a
          LEFT JOIN otel o ON a.surface = 'interactive'
           AND o.teammate_id = a.teammate_id AND o.day = a.day AND o.tool = a.tool AND o.model = a.model
      ),
      alloc AS (
        SELECT id, model,
               LEAST(f_usd, GREATEST(0, r_usd - COALESCE(SUM(f_usd) OVER by_usd, 0)))::numeric(14, 6) AS cost_usd,
               LEAST(f_tok, GREATEST(0, r_tok - COALESCE(SUM(f_tok) OVER by_tok, 0)))::bigint AS tokens
          FROM floored
        WINDOW by_usd AS (PARTITION BY id ORDER BY f_usd DESC, model ASC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),
               by_tok AS (PARTITION BY id ORDER BY f_tok DESC, model ASC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)
      )
      SELECT id::text AS id, model, cost_usd::text AS cost_usd, tokens::text AS tokens
        FROM alloc WHERE cost_usd > 0 OR tokens > 0
       ORDER BY 1, model COLLATE "C"`)),
  ]
}

async function splitOf(person: number, tool: string, surface: string): Promise<Array<[string, number, number]>> {
  const rows = await t.client<{ model: string; cost_usd: string; tokens: string }[]>`
    SELECT m.model, m.cost_usd::text AS cost_usd, m.tokens::text AS tokens
      FROM unaccounted_usage u JOIN unaccounted_usage_model m ON m.unaccounted_usage_id = u.id
     WHERE u.teammate_id = ${id(PERSON + person)}::uuid AND u.day = ${DAY}::date AND u.tool = ${tool} AND u.surface = ${surface}
     ORDER BY m.model`
  return rows.map((r) => [r.model, Number(r.cost_usd), Number(r.tokens)])
}

// why(perf): autovacuum is off before the first row lands, so nothing below has statistics until a test runs ANALYZE itself.
async function neverAnalyzed(): Promise<void> {
  const leaves = await t.client<{ name: string }[]>`
    SELECT c.relname AS name FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
       AND (c.relname::text = ANY(${TABLES}::text[]) OR c.relname IN ('attribution_record_2026_06', 'provider_usage_fact_2026_06'))`
  for (const { name } of leaves) await t.client.unsafe(`ALTER TABLE ${name} SET (autovacuum_enabled = false)`)
}

beforeAll(async () => {
  t = await startTestDb()
  await neverAnalyzed()
  await t.client.unsafe(`
    INSERT INTO region (id, code, display_name) VALUES ('${REGION}', 'sp', 'Split plan');
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES ('${UNIT}', '${REGION}', 'sp'::ltree, 'sp-bu', 'Split BU', 'bu', true);
    INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id)
      SELECT ${idSql(PERSON)}, 'oid-sp-' || n, 'p' || n || '@split.test', '${REGION}', '${UNIT}' FROM generate_series(1, ${PEOPLE}) n;
    INSERT INTO instance_attestation (instance_id, principal_oid, principal_email, teammate_id, project_code_hash, raw_project_code,
        tool, session_token_hash, ts_start, region_id, org_unit_id, cost_owning_unit_id, display_name)
      SELECT ${idSql(DEVICE)}, 'oid-sp-' || n, 'p' || n || '@split.test', ${idSql(PERSON)}, 'h-sp', 'SP',
             'claude-code', 'hash-sp-' || n, '2026-01-01', '${REGION}', '${UNIT}', '${UNIT}', 'Laptop'
        FROM generate_series(1, ${PEOPLE}) n;

    INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source)
      SELECT ${idSql(PERSON)}, '${DAY}', 'claude-code', 1000, 500, 10, 'anthropic-analytics-api' FROM generate_series(1, ${PEOPLE}) n;
    INSERT INTO provider_usage_fact (source, provider, teammate_id, date, tool, model, cost_type, cost_usd, input_tokens, output_tokens)
      SELECT 'anthropic-analytics-api', 'anthropic', ${idSql(PERSON)}, '${DAY}', 'claude-code', f.model, f.cost_type, f.usd, f.inp, f.outp
        FROM generate_series(1, ${PEOPLE}) n
       CROSS JOIN (VALUES ('model-a', 'tokens', 6, NULL, NULL), (' model-b ', 'tokens', 3, NULL, NULL), ('model-c', 'tokens', 1, NULL, NULL),
                          ('model-a', NULL, NULL, 600, 300), ('model-b', NULL, NULL, 300, 150), ('model-c', NULL, NULL, 100, 50))
             AS f(model, cost_type, usd, inp, outp);

    INSERT INTO reconciliation_record (teammate_id, provider, enterprise_ref, period_date, category, scope, region_id, org_unit_id,
        actual_qty, actual_unit_type, actual_usd, otel_attributed_usd, delta_usd, spend_class, disposition, status)
      SELECT ${idSql(PERSON)}, 'github', 'split-ent', '${DAY}', c.category, 'teammate', '${REGION}', '${UNIT}',
             100, 'ai-credits', c.usd, 0, c.usd, 'indicative', 'untagged', 'applied'
        FROM generate_series(1, ${COPILOT_PEOPLE}) n
       CROSS JOIN (VALUES ('copilot_interactive', 2), ('copilot_code_review', 3)) AS c(category, usd);
    INSERT INTO provider_usage_fact (source, provider, teammate_id, date, tool, model, cost_type, cost_usd, requests)
      SELECT 'copilot-consumption:split-ent', 'github', ${idSql(PERSON)}, '${DAY}', 'copilot-cli', 'model-g', f.cost_type, f.usd, f.requests
        FROM generate_series(1, ${COPILOT_PEOPLE}) n
       CROSS JOIN (VALUES ('ai-credits-billed:interactive', 2, NULL), ('ai-credits-billed:code-review', 3, NULL), (NULL, NULL, 5))
             AS f(cost_type, usd, requests);

    INSERT INTO attribution_record (instance_id, claude_session_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id,
        tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, billing_lane, ts_event)
      SELECT ${idSql(DEVICE)}, 'sp-' || n || '-' || s.k, ${idSql(PERSON)}, '${REGION}', '${UNIT}', '${UNIT}',
             s.tool, s.model, 'output', s.tokens, s.usd, 'tier-1', 'estimated', s.lane, '${DAY}T10:00:00Z'::timestamptz + s.k * interval '1 minute'
        FROM generate_series(1, ${PEOPLE}) n
       CROSS JOIN (VALUES (1, 1, 'claude-code', 'model-a ', 60, 1.5, 'provider-billed'), (2, 1, 'claude-code', 'model-a', 40, 0.5, 'provider-billed'),
                          (3, 2, 'claude-code', 'model-b', 40, 4, 'provider-billed'), (4, 3, 'claude-code', 'telemetry-only', 10, 0.5, 'provider-billed'),
                          (5, 5, 'claude-code', 'model-c', 5, 0.25, 'unknown'), (6, 7, 'claude-code', 'model-a', 20, 1, 'self-billed'),
                          (7, 1, 'copilot-cli', 'model-g', 10, 0.5, 'provider-billed'))
             AS s(k, every, tool, model, tokens, usd, lane)
       WHERE n % s.every = 0 AND (s.tool = 'claude-code' OR n <= ${COPILOT_PEOPLE});
  `)
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

describe('the per-model split does not depend on the planner\'s estimate', () => {
  let statements: CapturedStatement[] = []
  let plans: PlanNode[] = []

  beforeAll(async () => {
    statements = await reconcileBounded()
    plans = await Promise.all(statements.map(planOf))
  }, 120_000)

  it('there are no statistics and the provider side is misjudged a hundredfold, as when the statement stalled', () => {
    expect(statements).toHaveLength(2)
    const guesses = nodes(plans[0]!)
      .filter((n) => n['Node Type'] === 'Aggregate' && reads(n, 'provider_usage_fact') && !reads(n, 'attribution_record'))
      .map((n) => n['Plan Rows'] ?? Infinity)
    expect(guesses.length).toBeGreaterThan(0)
    expect(Math.min(...guesses) * 100).toBeLessThan(PEOPLE * MODELS_PER_PERSON)
  })

  it('telemetry and provider rows are read by the same statement but never joined, so no plan can aggregate telemetry once per row', () => {
    expect(reads(plans[0]!, 'attribution_record') && reads(plans[0]!, 'provider_usage_fact')).toBe(true)
    for (const plan of plans) expect(nodes(plan).filter(joinsTelemetryToProviderFacts)).toEqual([])
  })

  it('the rows to delete are found without searching the wanted list per stored row', () => {
    for (const plan of plans) expect(nodes(plan).filter(searchesWantedPerRow)).toEqual([])
  })

  it('writes exactly the rows of the plain left join', async () => {
    const stored = await storedSplit()
    expect(stored.length).toBeGreaterThan(PEOPLE * 2)
    expect(stored).toEqual(await splitByLeftJoin())
  })

  it('subtracts telemetry per model, caps the tail, ignores a telemetry-only model and leaves code review whole', async () => {
    expect(await splitOf(1, 'claude-code', 'interactive')).toEqual([['model-a', 4, 800], ['model-b', 3, 450], ['model-c', 1, 150]])
    expect(await splitOf(2, 'claude-code', 'interactive')).toEqual([['model-a', 4, 800], ['model-b', 0, 410], ['model-c', 0, 150]])
    expect(await splitOf(3, 'claude-code', 'interactive')).toEqual([['model-a', 4, 800], ['model-b', 3, 450], ['model-c', 0.5, 140]])
    expect(await splitOf(1, 'copilot-cli', 'interactive')).toEqual([['model-g', 1.5, 0]])
    expect(await splitOf(1, 'copilot-cli', 'code-review')).toEqual([['model-g', 3, 0]])
  })

  it('a rerun with statistics removes only the stale rows and restores changed ones', async () => {
    const before = await storedSplit()
    await t.client.unsafe(`
      INSERT INTO unaccounted_usage_model (unaccounted_usage_id, model, cost_usd, tokens)
        SELECT id, 'retired-model', 1, 1 FROM unaccounted_usage WHERE day = '${DAY}';
      UPDATE unaccounted_usage_model SET cost_usd = cost_usd + 1 WHERE model = 'model-a';
      ANALYZE ${TABLES.join(', ')};
    `)
    expect(await storedSplit()).not.toEqual(before)
    await reconcileBounded()
    expect(await storedSplit()).toEqual(before)
    expect(await splitByLeftJoin()).toEqual(before)
  }, 120_000)
})
