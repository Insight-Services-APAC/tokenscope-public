import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import {
  allowanceFactsSql,
  automaticActivitySql,
  buildAllowanceAsk,
  openSpendOf,
  readAllowanceAsk,
  type OpenSpend,
  type SummaryRow,
} from '../../../server/usage/allowance-ask'
import { toolCoveredSql } from '../../../server/usage/ladder'
import {
  ALLOWANCE_STEP_COPY,
  allowanceAskLine,
  allowanceItemSteps,
  allowanceStepSentences,
  knownAllowanceSteps,
} from '../../../shared/usage/allowance-ask-copy'

const ANNA = '9a1e0000-0000-4000-8000-000000000001'
const BEN = '9a1e0000-0000-4000-8000-000000000002'
const NOW = '2026-12-22T10:00:00.000Z'
const SWITCH_ON = [{ key: 'work.detection_source', scope_type: 'platform', value: '1' }]

const row = (over: Partial<SummaryRow>): SummaryRow => ({
  activity: null,
  kind: 'session',
  dismissed: false,
  frozen: false,
  tool: 'claude-code',
  cost_usd: '10',
  covered: false,
  on_project: true,
  copilot_default: false,
  placing_switch: SWITCH_ON,
  ...over,
})
const open = (...rows: SummaryRow[]) => openSpendOf(ANNA, rows, NOW)
const sum = (o: OpenSpend) => o.byTool.reduce((a, t) => a + t.usd, 0)
const ask = (o: OpenSpend, over: Partial<Parameters<typeof buildAllowanceAsk>[0]> = {}) =>
  buildAllowanceAsk({ month: '2026-12', allowanceUsd: 100, totalUsd: '500.00', open: o, aiBudgetOn: true, ...over })
const claudeOf = (usd: string) => open(row({ cost_usd: usd }))

describe('open spend: what still needs an answer', () => {
  it('leaves out what the person answered: left off a project, or given an activity', () => {
    expect(sum(open(row({}), row({ dismissed: true }), row({ activity: 'Research' }), row({ kind: 'day', dismissed: true })))).toBe(10)
  })

  it('an activity set automatically is not an answer, one the person chose is', () => {
    const o = open(row({ activity: 'Build', automatic: true, cost_usd: '70' }), row({ activity: 'Build', automatic: false, cost_usd: '30' }))
    expect(sum(o)).toBe(70)
    expect(sum(open(row({ activity: 'Build', automatic: true, dismissed: true }), row({ activity: 'Build', automatic: true, covered: true })))).toBe(0)
  })

  it('leaves out money left on an ended project, which nobody can change', () => {
    expect(sum(open(row({}), row({ frozen: true })))).toBe(10)
  })

  it('leaves out a tool a rule covers today, and only that tool', () => {
    const o = open(row({ covered: true, cost_usd: '80' }), row({ tool: 'codex', cost_usd: '30' }))
    expect(o.byTool).toEqual([{ tool: 'codex', usd: 30 }])
  })

  it('keeps money with no session behind it until a rule covers its tool', () => {
    expect(sum(open(row({ kind: 'provider' })))).toBe(10)
    expect(sum(open(row({ kind: 'provider', covered: true })))).toBe(0)
  })

  it('a default Copilot project covers only the Copilot days it places, not a session, another Copilot tool or another provider', () => {
    const d = (over: Partial<SummaryRow>) => row({ copilot_default: true, kind: 'day', ...over })
    const o = open(
      d({ tool: 'copilot-cli', cost_usd: '40' }), d({ tool: 'copilot-agent', cost_usd: '30' }),
      d({ tool: 'copilot-app', cost_usd: '5' }), d({ tool: 'copilot-cli', kind: 'session', cost_usd: '7' }), d({}),
    )
    expect(o.byTool).toEqual([{ tool: 'copilot-app', usd: 5 }, { tool: 'copilot-cli', usd: 7 }, { tool: 'claude-code', usd: 10 }])
    expect(o.copilotDefaultHelps).toBe(false)
  })

  it('a default Copilot project covers nothing while auto-classification is off: it places nothing then', () => {
    const off = (placing_switch: SummaryRow['placing_switch']) => sum(open(row({ tool: 'copilot-cli', kind: 'day', copilot_default: true, placing_switch })))
    expect(off([])).toBe(10)
    expect(off([{ key: 'work.detection_source', scope_type: 'platform', value: '1' }, { key: 'work.detection_source', scope_type: 'region', value: '0' }])).toBe(10)
    expect(off([...SWITCH_ON, { key: 'work.detection_on_from', scope_type: 'platform', value: String(Date.parse(NOW) / 1000 + 60) }])).toBe(10)
    expect(off(SWITCH_ON)).toBe(0)
  })

  it('usage with no price adds nothing', () => {
    expect(sum(open(row({ cost_usd: '0' }), row({ tool: 'codex', cost_usd: '0' })))).toBe(0)
  })

  it('no usage at all is nothing open', () => {
    expect(ask(open(), { totalUsd: '0.00' })).toEqual({
      month: '2026-12', allowance_usd: '100.00', total_usd: '0.00', open_usd: '0.00', asked: false, tools: [], steps: [],
    })
  })
})

describe('asked: over the allowance in whole cents', () => {
  it('exactly the allowance is not asked, one cent over is', () => {
    expect(ask(claudeOf('100.00')).asked).toBe(false)
    expect(ask(claudeOf('100.004')).asked).toBe(false)
    expect(ask(claudeOf('100.01')).asked).toBe(true)
  })

  it('is not lost to float error across tools', () => {
    expect(ask(open(row({ cost_usd: '0.1' }), row({ tool: 'codex', cost_usd: '0.2' }), row({ tool: 'copilot-cli', cost_usd: '99.7' }))).asked).toBe(false)
    expect(ask(claudeOf('33.34'), { allowanceUsd: 33.33 }).asked).toBe(true)
  })

  it('an allowance of 0 never asks', () => {
    const a = ask(claudeOf('5000'), { allowanceUsd: 0 })
    expect(a).toMatchObject({ asked: false, steps: [], open_usd: '5000.00' })
  })

  it('counts every tool together', () => {
    const a = ask(open(row({ cost_usd: '60' }), row({ tool: 'copilot-cli', cost_usd: '50' })))
    expect(a).toMatchObject({ asked: true, open_usd: '110.00' })
  })

  it('everything answered, then a small new item, then a large one', () => {
    const done = row({ dismissed: true, cost_usd: '900' })
    expect(ask(open(done))).toMatchObject({ asked: false, open_usd: '0.00', total_usd: '500.00' })
    expect(ask(open(done, row({ cost_usd: '4' })))).toMatchObject({ asked: false, open_usd: '4.00' })
    expect(ask(open(done, row({ cost_usd: '101' })))).toMatchObject({ asked: true, open_usd: '101.00' })
  })

  it('lists the open tools, largest first, one row a tool family, none at zero', () => {
    const a = ask(open(
      row({ cost_usd: '20' }),
      row({ tool: 'claude-chat', kind: 'provider', cost_usd: '25' }),
      row({ tool: 'copilot-cli', cost_usd: '70' }),
      row({ tool: 'codex', cost_usd: '0.001' }),
    ))
    expect(a.tools).toEqual([{ tool: 'github-copilot', open_usd: '70.00' }, { tool: 'claude', open_usd: '45.00' }])
  })
})

describe('steps', () => {
  const copilot = (over: Partial<SummaryRow> = {}) => open(row({ tool: 'copilot-cli', kind: 'day', cost_usd: '200', ...over }))

  it('with the AI budget preview on: default project, assignment, repo, then tagging', () => {
    expect(ask(copilot()).steps).toEqual(['default-project', 'ask-assignment', 'bind-repo', 'tag-items'])
  })

  it('with it off and on a project', () => {
    expect(ask(copilot(), { aiBudgetOn: false }).steps).toEqual(['copilot-default', 'bind-repo', 'tag-items'])
    expect(ask(claudeOf('200'), { aiBudgetOn: false }).steps).toEqual(['bind-repo', 'tag-items'])
  })

  it('with it off and on no project: a default Copilot project could not be chosen, so it is not named', () => {
    expect(ask(copilot({ on_project: false }), { aiBudgetOn: false }).steps).toEqual(['ask-to-be-added', 'tag-items'])
  })

  it('never names a default Copilot project while auto-classification is off', () => {
    expect(ask(copilot({ placing_switch: [] }), { aiBudgetOn: false }).steps).toEqual(['bind-repo', 'tag-items'])
  })

  it('names a default Copilot project only when there is an open day it would place', () => {
    expect(ask(copilot({ kind: 'session' }), { aiBudgetOn: false }).steps).toEqual(['bind-repo', 'tag-items'])
    expect(ask(copilot({ tool: 'copilot-app' }), { aiBudgetOn: false }).steps).toEqual(['bind-repo', 'tag-items'])
  })

  it('with the preview on and no project: an assignment or a membership first, as a default and a repo tag need a project', () => {
    expect(ask(copilot({ on_project: false })).steps).toEqual(['ask-assignment', 'ask-to-be-added', 'tag-items'])
  })

  it('names tagging only when an open item waits in the worklist', () => {
    const none = [
      row({ kind: 'provider', tool: 'claude-ai', cost_usd: '200' }),
      row({ activity: 'Build', automatic: true, cost_usd: '200' }),
      row({ dismissed: true }), row({ frozen: true }), row({ covered: true }), row({ activity: 'Research' }), row({ cost_usd: '0' }),
    ]
    expect(ask(open(...none)).steps).toEqual(['default-project', 'ask-assignment', 'bind-repo'])
    expect(ask(open(...none, row({ cost_usd: '1' }))).steps).toContain('tag-items')
  })

  it('names a repo tag only for work done in a repo', () => {
    const chat = (on_project: boolean) => open(row({ kind: 'provider', tool: 'claude-ai', cost_usd: '200', on_project }))
    expect(ask(chat(true)).steps).toEqual(['default-project', 'ask-assignment'])
    expect(ask(chat(false)).steps).toEqual(['ask-assignment', 'ask-to-be-added'])
  })

  it('does not ask when no step would help, and still says how much is open', () => {
    const chat = (on_project: boolean) => open(row({ kind: 'provider', tool: 'claude-ai', cost_usd: '200', on_project }))
    expect(ask(chat(true), { aiBudgetOn: false })).toMatchObject({ asked: false, steps: [], open_usd: '200.00', total_usd: '500.00' })
    expect(ask(chat(true))).toMatchObject({ asked: true })
    expect(ask(chat(false), { aiBudgetOn: false })).toMatchObject({ asked: false, steps: [], open_usd: '200.00' })
    expect(ask(chat(false))).toMatchObject({ asked: true, steps: ['ask-assignment', 'ask-to-be-added'] })
    const repoOnly = open(row({ activity: 'Build', automatic: true, cost_usd: '200', on_project: false }))
    expect(ask(repoOnly, { aiBudgetOn: false })).toMatchObject({ asked: true, steps: ['ask-to-be-added'] })
  })

  it('never names the preview steps while it is off, and none when not asked', () => {
    for (const on_project of [true, false]) {
      const { steps } = ask(copilot({ on_project }), { aiBudgetOn: false })
      expect(steps).not.toContain('default-project')
      expect(steps).not.toContain('ask-assignment')
    }
    expect(ask(claudeOf('50'), { aiBudgetOn: false }).steps).toEqual([])
  })
})

describe('an ask with some usage unpriced', () => {
  it('rounds its amount down, as Home and My usage state "at least"', () => {
    const o = claudeOf('120.007')
    expect(ask(o).open_usd).toBe('120.01')
    expect(ask(o, { unpriced: true }).open_usd).toBe('120.00')
  })
})

describe('readAllowanceAsk', () => {
  const saved = process.env.NUXT_PREVIEW_FEATURES
  beforeEach(() => { process.env.NUXT_PREVIEW_FEATURES = 'ai-budget' })
  afterEach(() => {
    if (saved === undefined) delete process.env.NUXT_PREVIEW_FEATURES
    else process.env.NUXT_PREVIEW_FEATURES = saved
  })
  const tx = (ai_budget: boolean) => ({ execute: async () => [{ m365_copilot: false, ai_budget, updated_by: null, updated_at: null }] }) as never
  const args = { month: '2026-12', allowanceUsd: 100, totalUsd: '200.00', open: claudeOf('200') }

  it('takes the steps from the preview switch as stored', async () => {
    expect((await readAllowanceAsk(tx(true), ANNA, args)).steps[0]).toBe('default-project')
    expect((await readAllowanceAsk(tx(false), ANNA, args)).steps[0]).toBe('bind-repo')
  })

  it('fails rather than answer from a summary read without its open spend, or from another person', async () => {
    await expect(readAllowanceAsk(tx(true), ANNA, { ...args, open: null })).rejects.toThrow('without its open spend')
    await expect(readAllowanceAsk(tx(true), BEN, args)).rejects.toThrow('someone else')
  })

  it('a failed read of the switch fails the answer', async () => {
    const broken = { execute: async () => { throw new Error('gone') } } as never
    await expect(readAllowanceAsk(broken, ANNA, args)).rejects.toThrow('gone')
  })
})

describe('the SQL', () => {
  const text = (q: Parameters<PgDialect['sqlToQuery']>[0]) => new PgDialect().sqlToQuery(q)

  it('coverage: today, the tool\'s own rule over the one for every tool, a project that has not ended', () => {
    const q = text(toolCoveredSql(sql`${ANNA}::uuid`, sql`s.tool`, NOW))
    expect(q.sql).toMatch(/own\.tool = s\.tool\)\s+THEN s\.tool ELSE '\*' END/)
    expect(q.sql).toContain('ef.period @>')
    expect(q.sql).toMatch(/pr\.end_date IS NULL OR pr\.end_date >/)
    expect(q.params).toContain('2026-12-22')
  })

  it('an automatic activity: every stretch that names one was inferred, the person tagged none and no row has a label of its own, by person and session', () => {
    const q = text(automaticActivitySql(ANNA, sql`c.conv`, '2026-12-01T00:00:00.000Z'))
    expect(q.sql).toMatch(/bool_and\(ws\.source = ANY\(/)
    expect(q.sql).toContain('ws.activity IS NOT NULL')
    expect(q.sql).toMatch(/NOT EXISTS \(SELECT 1 FROM session_assignment own/)
    expect(q.sql).toMatch(/NOT EXISTS \(SELECT 1 FROM attribution_record ar[\s\S]+COALESCE\(ar\.activity, ''\) <> '' AND ar\.work_source IS NULL\)/)
    expect(q.sql.match(/claude_session_id = c\.conv/g)).toHaveLength(3)
    expect(q.params.filter((p) => p === ANNA)).toHaveLength(3)
    expect(q.params).toContain('2026-12-01T00:00:00.000Z')
    expect(q.params).toContainEqual(['assistant', 'detection'])
  })

  it('the facts are keyed on the person, never on what the connection may see', () => {
    const q = text(allowanceFactsSql(ANNA, NOW))
    expect(q.params.filter((p) => p === ANNA)).toHaveLength(4)
    expect(q.sql.match(/pa\.teammate_id = /g)).toHaveLength(2)
    expect(q.sql).toMatch(/copilot_default_project d WHERE d\.teammate_id = /)
  })
})

describe('the words', () => {
  it('has text for every step, none about a cost centre, no em dash, and a link inside the app', () => {
    for (const c of Object.values(ALLOWANCE_STEP_COPY)) {
      expect(c.text).toMatch(/^[a-z].*[^.]$/)
      expect(c.text).not.toMatch(/—|cost cent/i)
      if (c.link) expect(c.link.to).toMatch(/^\//)
    }
  })

  it('the item names the first two steps in order, then tagging last', () => {
    expect(allowanceItemSteps(['default-project', 'ask-assignment', 'bind-repo', 'tag-items'])).toEqual(['default-project', 'ask-assignment', 'tag-items'])
    expect(allowanceItemSteps(['ask-to-be-added', 'tag-items'])).toEqual(['ask-to-be-added', 'tag-items'])
    const line = allowanceAskLine({ open_usd: '1234.5', allowance_usd: '100.00', steps: ['copilot-default', 'bind-repo', 'tag-items'] })
    expect(line).toBe(
      '$1,234.50 of your usage this month still needs a project, over the $100.00 base allowance. Nothing is blocked. '
      + 'First, choose a default project for your Copilot usage. Then tag the repos you work in to their projects. '
      + 'Last, tag what is left in Sort my work, or say it is not for a project.',
    )
  })

  it('the item never adds tagging the server did not name', () => {
    expect(allowanceItemSteps(['ask-assignment', 'ask-to-be-added'])).toEqual(['ask-assignment', 'ask-to-be-added'])
    const line = allowanceAskLine({ open_usd: '130.00', allowance_usd: '100.00', steps: ['ask-assignment', 'ask-to-be-added'] })
    expect(line).toContain('First, ask your manager to assign your usage to a project. Then ask a project manager to add you to the project you work on.')
    expect(line).not.toContain('worklist')
  })

  it('a lone step stands on its own', () => {
    expect(allowanceStepSentences(['tag-items'])).toEqual(['Tag what is left in Sort my work, or say it is not for a project.'])
  })

  it('steps read back from an old or damaged item fall back to tagging', () => {
    expect(knownAllowanceSteps(undefined)).toEqual(['tag-items'])
    expect(knownAllowanceSteps(['toString', 3, 'gone'])).toEqual(['tag-items'])
    expect(knownAllowanceSteps(['bind-repo', 'gone', 'tag-items'])).toEqual(['bind-repo', 'tag-items'])
  })
})
