import { createHash, randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { sql } from 'drizzle-orm'
import { createWorkerDb } from '../server/db/worker-db'
import { LocalCollectorReader } from '../server/azure/reader'
import { runReadJoiner } from '../server/workers/azure-monitor-reader'
import { runAggregateRollup } from '../server/workers/aggregate-rollup'
import { blankFact, upsertProviderUsageFact } from '../server/workers/provider-fact'
import { currentServerDeployEnv } from '../shared/env/deploy-env'

const sha256Hex = (s: string) => createHash('sha256').update(s).digest('hex')
const MARK = 'coverage-estate'
const DEMO_DAYS = 42

interface Persona {
  key: string
  name: string
  emits: boolean
  tagged: boolean
  priced: boolean
  tool: 'claude-code' | 'copilot-cli'
  lanes: 'all' | 'output-only'
  models: string[]
  todayPartial: boolean
  usdPerSpan: number
  spans: number
  apiRatio: number | null
  apiProvider: 'anthropic' | 'github'
  lifecycle: 'none' | 'joiner' | 'lapsed'
  altIdentities: Array<{ system: string; identifier: string; kind: string }>
}

const PERSONAS: Persona[] = [
  { key: 'otel-tagged',    name: 'Cov OTel Tagged',    emits: true,  tagged: true,  priced: true,  tool: 'claude-code', lanes: 'all',         models: ['claude-opus-4-5', 'claude-sonnet-5'], todayPartial: false, usdPerSpan: 0.50, spans: 40, apiRatio: null, apiProvider: 'anthropic', lifecycle: 'none', altIdentities: [] },
  { key: 'otel-untagged',  name: 'Cov OTel Untagged',  emits: true,  tagged: false, priced: true,  tool: 'claude-code', lanes: 'all',         models: ['claude-opus-4-5'],                   todayPartial: false, usdPerSpan: 0.25, spans: 40, apiRatio: null, apiProvider: 'anthropic', lifecycle: 'none', altIdentities: [] },
  { key: 'otel-estimated', name: 'Cov OTel Estimated', emits: true,  tagged: true,  priced: false, tool: 'claude-code', lanes: 'all',         models: ['claude-sonnet-5'],                   todayPartial: false, usdPerSpan: 0,    spans: 24, apiRatio: null, apiProvider: 'anthropic', lifecycle: 'none', altIdentities: [] },
  { key: 'otel-outputonly',name: 'Cov Output Only',    emits: true,  tagged: true,  priced: true,  tool: 'claude-code', lanes: 'output-only', models: ['claude-haiku-4-5'],                  todayPartial: false, usdPerSpan: 0.10, spans: 20, apiRatio: null, apiProvider: 'anthropic', lifecycle: 'none', altIdentities: [] },
  { key: 'copilot-otel',   name: 'Cov Copilot OTel',   emits: true,  tagged: true,  priced: true,  tool: 'copilot-cli', lanes: 'output-only', models: ['gpt-5.6-sol'],                       todayPartial: false, usdPerSpan: 0.20, spans: 20, apiRatio: null, apiProvider: 'github',    lifecycle: 'none', altIdentities: [] },
  { key: 'today-partial',  name: 'Cov Today Partial',  emits: true,  tagged: true,  priced: true,  tool: 'claude-code', lanes: 'all',         models: ['claude-opus-4-5'],                   todayPartial: true,  usdPerSpan: 0.30, spans: 16, apiRatio: null, apiProvider: 'anthropic', lifecycle: 'none', altIdentities: [] },
  { key: 'never-emitted',  name: 'Cov Never Emitted',  emits: false, tagged: false, priced: false, tool: 'claude-code', lanes: 'all',         models: [],                                    todayPartial: false, usdPerSpan: 0,    spans: 0,  apiRatio: null, apiProvider: 'github',    lifecycle: 'none', altIdentities: [] },

  { key: 'mixed-lanes',    name: 'Cov Mixed Lanes',    emits: true,  tagged: true,  priced: true,  tool: 'claude-code', lanes: 'all',         models: ['claude-opus-4-5'],                   todayPartial: false, usdPerSpan: 0.40, spans: 20, apiRatio: 1.25, apiProvider: 'anthropic', lifecycle: 'none', altIdentities: [] },
  { key: 'otel-over',      name: 'Cov OTel Over',      emits: true,  tagged: true,  priced: true,  tool: 'claude-code', lanes: 'all',         models: ['claude-sonnet-5'],                   todayPartial: false, usdPerSpan: 0.40, spans: 20, apiRatio: 0.70, apiProvider: 'anthropic', lifecycle: 'none', altIdentities: [] },

  { key: 'dual-identity',  name: 'Cov Dual Identity',  emits: true,  tagged: true,  priced: true,  tool: 'claude-code', lanes: 'all',         models: ['claude-opus-4-5'],                   todayPartial: false, usdPerSpan: 0.35, spans: 16, apiRatio: 1.10, apiProvider: 'anthropic', lifecycle: 'none',
    altIdentities: [
      { system: 'anthropic', identifier: 'cov.dual.personal@gmail.com', kind: 'email' },
      { system: 'entra',     identifier: 'dual-identity@coverage.local', kind: 'email' },
    ] },
  { key: 'copilot-two-orgs', name: 'Cov Copilot Two Orgs', emits: true, tagged: true, priced: true, tool: 'copilot-cli', lanes: 'output-only', models: ['gpt-5.6-sol'],                     todayPartial: false, usdPerSpan: 0.15, spans: 18, apiRatio: 1.00, apiProvider: 'github',    lifecycle: 'none',
    altIdentities: [
      { system: 'github', identifier: 'cov-two-orgs', kind: 'login' },
    ] },

  { key: 'lifecycle-joiner', name: 'Cov Joiner',      emits: true,  tagged: true,  priced: true,  tool: 'claude-code', lanes: 'all',         models: ['claude-opus-4-5'],                   todayPartial: false, usdPerSpan: 0.30, spans: 12, apiRatio: 1.60, apiProvider: 'anthropic', lifecycle: 'joiner', altIdentities: [] },
  { key: 'lifecycle-lapsed', name: 'Cov Lapsed',      emits: true,  tagged: true,  priced: true,  tool: 'claude-code', lanes: 'all',         models: ['claude-sonnet-5'],                   todayPartial: false, usdPerSpan: 0.30, spans: 12, apiRatio: 1.60, apiProvider: 'anthropic', lifecycle: 'lapsed', altIdentities: [] },
]

const LANES = ['input', 'output', 'cache-read', 'cache-write'] as const

interface Expect {
  persona: string
  email: string
  emits: boolean
  tagged: boolean
  spansEmitted: number
  expectedCostUsd: number | null
  expectedLanes: string[]
  expectedModels: string[]
  tool: string
}

async function main() {
  const dbUrl = process.env.DATABASE_URL
  const endpoint = process.env.NUXT_AZURE_MONITOR_ENDPOINT
  if (!dbUrl || !endpoint) {
    console.error('coverage-estate: DATABASE_URL and NUXT_AZURE_MONITOR_ENDPOINT required')
    process.exit(1)
  }
  // why(security): the reset fails closed: the deploy env must be local and the DATABASE_URL host loopback or a bare service name
  const env = currentServerDeployEnv()
  if (env !== 'local') {
    console.error(
      `\ncoverage-estate: REFUSING TO RUN.\n` +
        `  deploy env resolved to '${env}'; this estate is local-only. It deletes\n` +
        `  attribution rows for the demo personas and every @coverage.local row.\n`,
    )
    process.exit(1)
  }
  let dbHost: string
  try {
    dbHost = new URL(dbUrl).hostname.replace(/^\[|\]$/g, '')
  } catch {
    console.error('\ncoverage-estate: REFUSING TO RUN — DATABASE_URL is not a parseable URL.\n')
    process.exit(1)
    return
  }
  const loopback = dbHost === 'localhost' || /^127\./.test(dbHost) || dbHost === '::1'
  if (!loopback && (dbHost.includes('.') || dbHost.includes(':'))) {
    console.error(
      `\ncoverage-estate: REFUSING TO RUN.\n` +
        `  DATABASE_URL host '${dbHost}' is fully-qualified, which is what a managed\n` +
        `  Postgres looks like. Local dev is loopback or a compose service name.\n`,
    )
    process.exit(1)
  }
  const { client, db } = await createWorkerDb(dbUrl, { max: 1, idle_timeout: 5 })
  const reader = new LocalCollectorReader(endpoint)
  const expectations: Expect[] = []

  try {
    const [anchor] = await db.execute<{
      region_id: string; org_unit_id: string; cou: string | null
      project_id: string; project_code: string; project_code_hash: string
    }>(sql`
      SELECT t.region_id::text, t.org_unit_id::text,
             p.cost_owning_unit_id::text AS cou,
             p.id::text AS project_id, p.code AS project_code, p.code_hash AS project_code_hash
      FROM teammate t
      JOIN project p ON p.cost_owning_unit_id IS NOT NULL
      WHERE t.is_active AND t.region_id IS NOT NULL AND t.org_unit_id IS NOT NULL
      LIMIT 1`)
    if (!anchor) throw new Error('coverage-estate: no anchor teammate/project — run the base seed first')

    const ensureMembership = async (teammateId: string) => {
      await db.execute(sql`
        INSERT INTO project_assignment (project_id, teammate_id, effective, source, is_pinned)
        SELECT ${anchor.project_id}::uuid, ${teammateId}::uuid, tstzrange(NOW() - interval '90 days', NULL), ${MARK}, true
        WHERE NOT EXISTS (
          SELECT 1 FROM project_assignment
          WHERE project_id = ${anchor.project_id}::uuid AND teammate_id = ${teammateId}::uuid)`)
    }

    await db.execute(sql`
      DELETE FROM attribution_record WHERE teammate_id IN
        (SELECT id FROM teammate WHERE email LIKE '%@coverage.local')`)
    await db.execute(sql`
      DELETE FROM instance_attestation WHERE principal_email LIKE '%@coverage.local'`)
    await db.execute(sql`DELETE FROM provider_usage_fact WHERE source = ${MARK}`)
    await db.execute(sql`
      DELETE FROM attribution_record WHERE teammate_id IN
        (SELECT id FROM teammate WHERE email LIKE 'demo-%')
        AND instance_id IN (SELECT instance_id FROM instance_attestation
                             WHERE principal_oid LIKE 'oid-demo-%')`)
    await db.execute(sql`
      DELETE FROM instance_attestation WHERE principal_oid LIKE 'oid-demo-%'`)

    const sessionIds: string[] = []

    for (const p of PERSONAS) {
      const email = `${p.key}@coverage.local`
      let teammateId: string
      const [found] = await db.execute<{ id: string }>(
        sql`SELECT id::text FROM teammate WHERE lower(email) = ${email} AND NOT provisional LIMIT 1`)
      if (found) {
        teammateId = found.id
      } else {
        const [made] = await db.execute<{ id: string }>(sql`
          INSERT INTO teammate (entra_oid, email, display_name, is_active, region_id, org_unit_id, source, signed_in_at)
          VALUES (${`cov-oid-${p.key}`}, ${email}, ${p.name}, true,
                  ${anchor.region_id}::uuid, ${anchor.org_unit_id}::uuid, ${MARK},
                  -- Every persona here is a user of the product (mig 0180).
                  now())
          RETURNING id::text`)
        teammateId = made!.id
      }

      const exp: Expect = {
        persona: p.key, email, emits: p.emits, tagged: p.tagged,
        spansEmitted: 0, expectedCostUsd: p.priced ? 0 : null,
        expectedLanes: [], expectedModels: [...p.models], tool: p.tool,
      }

      if (p.tagged) await ensureMembership(teammateId)

      const perDayOtel = new Map<string, number>()

      if (p.emits) {
        const instanceId = randomUUID()
        const claudeSessionId = randomUUID()
        const lanes = p.lanes === 'all' ? [...LANES] : (['output'] as const)
        const spans: Record<string, unknown>[] = []
        for (let i = 0; i < p.spans; i++) {
          const lane = lanes[i % lanes.length]!
          const model = p.models[i % p.models.length]!
          const dayBack =
            p.lifecycle === 'joiner' ? 1 + (i % 2)
            : p.lifecycle === 'lapsed' ? 4 + (i % 2)
            : 1 + (i % 5)
          const ts = p.todayPartial
            ? new Date(Date.now() - 60 * 60 * 1000)
            : new Date(Date.now() - dayBack * 24 * 60 * 60 * 1000)
          const span: Record<string, unknown> = {
            tokens: 1000 + i * 37,
            tokenType: lane,
            model,
            tsEvent: ts.toISOString(),
            sourceRunId: `cov-${p.key}-${i}`,
            claudeSessionId,
          }
          if (p.tagged) span.projectCodeHash = anchor.project_code_hash
          if (p.priced) { span.lawCostUsd = p.usdPerSpan; exp.expectedCostUsd = (exp.expectedCostUsd ?? 0) + p.usdPerSpan }
          if (p.tool === 'copilot-cli') span.nanoAiu = Math.round((p.usdPerSpan / 1e-11))
          spans.push(span)
          const dayKey = ts.toISOString().slice(0, 10)
          perDayOtel.set(dayKey, (perDayOtel.get(dayKey) ?? 0) + (p.priced ? p.usdPerSpan : 0))
          if (!exp.expectedLanes.includes(lane)) exp.expectedLanes.push(lane)
        }
        exp.spansEmitted = spans.length

        const res = await fetch(`${endpoint}/admin/ingest`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ session_id: instanceId, usage: spans }),
        })
        if (!res.ok) throw new Error(`ingest failed for ${p.key}: ${res.status}`)

        await db.execute(sql`
          INSERT INTO instance_attestation
            (instance_id, principal_oid, principal_email, teammate_id, project_code_hash,
             raw_project_code, tool, session_token_hash, ts_start, region_id, org_unit_id,
             cost_owning_unit_id, attestation_state)
          VALUES (${instanceId}::uuid, ${`oid-${p.key}`}, ${email}, ${teammateId}::uuid,
                  ${p.tagged ? anchor.project_code_hash : null},
                  ${p.tagged ? anchor.project_code : null}, ${p.tool},
                  ${sha256Hex(`coverage:${instanceId}`)}, NOW(),
                  ${anchor.region_id}::uuid, ${anchor.org_unit_id}::uuid,
                  ${p.tagged ? anchor.cou : null},
                  ${p.tagged ? 'attested' : 'unassigned'})
          ON CONFLICT (instance_id) DO NOTHING`)
        sessionIds.push(instanceId)
      }
      if (p.apiRatio !== null) {
        const typicalDay = (p.usdPerSpan * p.spans) / 5
        for (let d = 1; d <= 5; d++) {
          const day = new Date(Date.now() - d * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
          const observed = perDayOtel.get(day) ?? 0
          const perDay = observed > 0 ? observed * p.apiRatio : typicalDay
          const fact = blankFact({
            source: MARK,
            provider: p.apiProvider,
            providerOrgId: null,
            providerEnterpriseId: null,
            teammateId,
            actorRef: email,
            date: day,
            tool: p.tool,
            // why(provider): GitHub reports money and model on separate rows; the grain constraint refuses a money row that carries a model
            model: p.apiProvider === 'github' ? null : (p.models[0] ?? null),
            costType: p.apiProvider === 'anthropic' ? 'tokens' : 'ai-credits',
            contextWindow: p.apiProvider === 'anthropic' ? (d % 3 === 0 ? '200k+' : '0-200k') : null,
            currency: 'USD',
          })
          fact.costUsd = Number(perDay.toFixed(6))
          await upsertProviderUsageFact(db, fact)
        }
      }

      for (const id of p.altIdentities) {
        await db.execute(sql`
          INSERT INTO teammate_identity_map
            (teammate_id, system, identifier, identifier_kind, is_canonical, source, is_pinned)
          VALUES (${teammateId}::uuid, ${id.system}, ${id.identifier}, ${id.kind}, false, ${MARK}, true)
          ON CONFLICT DO NOTHING`)
      }

      expectations.push(exp)
    }

    const [neverEmitted] = await db.execute<{ id: string }>(
      sql`SELECT id::text FROM teammate WHERE lower(email) = 'never-emitted@coverage.local' AND NOT provisional LIMIT 1`)
    if (neverEmitted) {
      const day = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
      const fact = blankFact({
        source: MARK, provider: 'github', providerOrgId: null, providerEnterpriseId: null,
        teammateId: neverEmitted.id, actorRef: 'never-emitted@coverage.local',
        date: day, tool: 'copilot-cli', model: null,
        costType: 'ai-credits',
        contextWindow: null, currency: 'USD',
      })
      fact.costUsd = 12.34
      fact.requests = 262
      await upsertProviderUsageFact(db, fact)
      expectations.push({
        persona: 'never-emitted-api', email: 'never-emitted@coverage.local',
        emits: false, tagged: false, spansEmitted: 0, expectedCostUsd: 12.34,
        expectedLanes: [], expectedModels: [], tool: 'copilot-cli',
      })
    }

    const [demoBudgetProject] = await db.execute<{
      project_id: string; project_code: string; project_code_hash: string
    }>(sql`
      SELECT id::text AS project_id, code AS project_code, code_hash AS project_code_hash
      FROM project WHERE code = 'CSL-AII' LIMIT 1`)
    const demoProject = demoBudgetProject ?? anchor
    const ensureDemoMembership = async (teammateId: string) => {
      await db.execute(sql`
        INSERT INTO project_assignment (project_id, teammate_id, effective, source, is_pinned)
        SELECT ${demoProject.project_id}::uuid, ${teammateId}::uuid, tstzrange(NOW() - interval '90 days', NULL), ${MARK}, true
        WHERE NOT EXISTS (
          SELECT 1 FROM project_assignment
          WHERE project_id = ${demoProject.project_id}::uuid AND teammate_id = ${teammateId}::uuid)`)
    }

    const demoTeammates = await db.execute<{ id: string; email: string }>(sql`
      SELECT id::text, email FROM teammate
       WHERE email LIKE 'demo-%' AND is_active AND NOT provisional
       ORDER BY email`)
    const demoSessionIds: string[] = []
    for (const [n, dt] of [...demoTeammates].entries()) {
      const instanceId = randomUUID()
      const spans: Record<string, unknown>[] = []
      const sessionByDay = new Map<number, string[]>()
      for (let d = 1; d <= DEMO_DAYS; d++) {
        sessionByDay.set(d, Array.from({ length: 2 + ((d + n) % 2) }, () => randomUUID()))
      }
      let seq = 0
      for (let d = DEMO_DAYS; d >= 1; d--) {
        const ts0 = new Date(Date.now() - d * 24 * 60 * 60 * 1000)
        const weekend = [0, 6].includes(ts0.getUTCDay())
        const perDay = weekend ? 1 : 2 + ((d + n) % 3)
        const daySessions = sessionByDay.get(d)!
        for (let k = 0; k < perDay; k++, seq++) {
          const ts = new Date(ts0.getTime() + (9 + k * 3) * 60 * 60 * 1000)
          spans.push({
            tokens: (900 + seq * 53 + n * 11) * 400,
            tokenType: LANES[seq % LANES.length],
            model: seq % 3 === 0 ? 'claude-sonnet-5' : 'claude-opus-4-5',
            tsEvent: ts.toISOString(),
            sourceRunId: `cov-demo-${n}-${seq}`,
            claudeSessionId: daySessions[k % daySessions.length]!,
            projectCodeHash: demoProject.project_code_hash,
            lawCostUsd: Number((4.2 + n * 0.5 + ((d * 7 + n * 3) % 5) * 2.1).toFixed(4)),
          })
        }
      }
      const r = await fetch(`${endpoint}/admin/ingest`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session_id: instanceId, usage: spans }),
      })
      if (!r.ok) throw new Error(`demo ingest failed for ${dt.email}: ${r.status}`)
      await ensureMembership(dt.id)
      await ensureDemoMembership(dt.id)
      await db.execute(sql`
        INSERT INTO instance_attestation
          (instance_id, principal_oid, principal_email, teammate_id, project_code_hash,
           raw_project_code, tool, session_token_hash, ts_start, region_id, org_unit_id,
           cost_owning_unit_id, attestation_state)
        VALUES (${instanceId}::uuid, ${`oid-demo-${n}`}, ${dt.email}, ${dt.id}::uuid,
                ${anchor.project_code_hash}, ${anchor.project_code}, 'claude-code',
                ${sha256Hex(`coverage:${instanceId}`)}, NOW(),
                ${anchor.region_id}::uuid, ${anchor.org_unit_id}::uuid,
                ${anchor.cou}, 'attested')
        ON CONFLICT (instance_id) DO NOTHING`)
      demoSessionIds.push(instanceId)
    }
    sessionIds.push(...demoSessionIds)

    const joined = await runReadJoiner(db, reader, { sessionIds })

    await runAggregateRollup(db, { lookbackDays: 40, backfillDays: 40 })

    const drift: string[] = []
    for (const exp of expectations) {
      if (exp.expectedCostUsd === null || !exp.emits || exp.spansEmitted === 0) continue
      const [row] = await db.execute<{ usd: string | null }>(sql`
        SELECT COALESCE(SUM(ar.cost_usd), 0)::text AS usd
          FROM attribution_record ar
          JOIN teammate t ON t.id = ar.teammate_id
         WHERE lower(t.email) = ${exp.email}`)
      const actual = Number(row?.usd ?? 0)
      if (Math.abs(actual - exp.expectedCostUsd) > 0.01) {
        drift.push(`${exp.persona}: emitted $${exp.expectedCostUsd.toFixed(2)}, joiner wrote $${actual.toFixed(2)}`)
      }
    }
    if (drift.length) {
      console.error('coverage-estate: THE ESTATE IS NOT WHAT IT CLAIMS —')
      for (const d of drift) console.error(`  ${d}`)
      throw new Error(`coverage-estate: ${drift.length} persona(s) drifted from their emitted total`)
    }

    writeFileSync('tmp/coverage-expect.json', JSON.stringify({ generatedFor: 'local only', expectations }, null, 1))

    console.warn(
      `coverage-estate: ${PERSONAS.length} personas, ${sessionIds.length} emitting; ` +
      `joiner wrote ${joined.attributionRowsWritten} rows (skipped ${joined.spansSkippedNoRateCard}); ` +
      `every priced persona's total matches what it emitted. ` +
      `expectations -> tmp/coverage-expect.json`)
  } finally {
    await client.end({ timeout: 5 })
  }
}

void main()
