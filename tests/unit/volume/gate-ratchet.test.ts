import { describe, it, expect } from 'vitest'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import {
  ASSIGNED_FIRST_LOAD,
  ASSIGNED_GATE_ROUTES,
  GATED_FILES,
  GATED_FOLDERS,
  GATE_ROUTES,
  M365_GATE_ROUTES,
  NOT_GATED,
  OPERATOR_GATE_ROUTES,
  PAGE_FIRST_LOAD,
  pageRoutes,
  M365_FIRST_LOAD,
  PREVIEW_FIRST_LOAD,
  PREVIEW_GATE_ROUTES,
  TODAY_HEAVY_GATE_ROUTES,
} from '../../volume/routes'
import { seedVolumeSources, volumeSeedSteps, resolveVolumeParams, bulkTables, CI_VOLUME, TODAY_HEAVY_PAST_DAYS, TODAY_HEAVY_ROWS } from '../../volume/seed'

const ROOT = join(__dirname, '..', '..', '..')
const ISSUE = /^#\d+$/

function getRoutesUnder(folder: string): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      if (statSync(full).isDirectory()) walk(full)
      else if (name.endsWith('.get.ts')) out.push(relative(ROOT, full).split('\\').join('/'))
    }
  }
  walk(join(ROOT, folder))
  return out.sort()
}

describe('volume gate ratchet', () => {
  const gatedFiles = new Set(GATE_ROUTES.map((r) => r.file))

  it('every GET route in a gated folder is gated, or excused with a reason', () => {
    const missing = GATED_FOLDERS.flatMap((folder) => getRoutesUnder(folder)).filter(
      (file) => !gatedFiles.has(file) && !(file in NOT_GATED),
    )
    expect(
      missing,
      'add each route to GATE_ROUTES in tests/volume/routes.ts (or to NOT_GATED with the reason it reads nothing that grows with people)',
    ).toEqual([])
  })

  it('every gated single file is in the list', () => {
    expect(GATED_FILES.filter((file) => !gatedFiles.has(file))).toEqual([])
  })

  it('every entry points at a route file that exists', () => {
    expect(GATE_ROUTES.filter((r) => !existsSync(join(ROOT, r.file))).map((r) => r.file)).toEqual([])
    expect(Object.keys(NOT_GATED).filter((file) => !existsSync(join(ROOT, file)))).toEqual([])
  })

  it('every entry loads the handler of the file it names', () => {
    const wrong = GATE_ROUTES.filter((r) => !r.load.toString().includes(r.file.replace(/\.ts$/, '')))
    expect(wrong.map((r) => r.id)).toEqual([])
  })

  it('ids are unique', () => {
    const ids = GATE_ROUTES.map((r) => r.id)
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([])
  })

  it('an excused route has a reason and is not also gated', () => {
    for (const [file, reason] of Object.entries(NOT_GATED)) {
      expect(reason.trim().length, `${file} needs a reason`).toBeGreaterThan(10)
      expect(gatedFiles.has(file), `${file} is both gated and excused`).toBe(false)
    }
  })

  it('every expected failure names the issue that closes it', () => {
    for (const r of GATE_ROUTES) {
      for (const issue of Object.values(r.pending ?? {})) expect(issue, r.id).toMatch(ISSUE)
    }
  })

  it('every page has a recorded first load, and only real pages do', () => {
    const pages = new Set(GATE_ROUTES.map((r) => r.page))
    expect([...pages].filter((page) => !(page in PAGE_FIRST_LOAD))).toEqual([])
    expect(Object.keys(PAGE_FIRST_LOAD).filter((page) => !pages.has(page))).toEqual([])
    for (const [page, load] of Object.entries(PAGE_FIRST_LOAD)) {
      expect(pageRoutes(GATE_ROUTES, page).length, page).toBe(load.requests)
    }
  })

  it('the Microsoft page has a recorded first load, made of the routes it names', () => {
    for (const [page, load] of Object.entries(M365_FIRST_LOAD)) {
      expect(M365_GATE_ROUTES.filter((r) => r.page === page).length, page).toBe(load.requests)
    }
  })

  it('every gated export carries a ceiling, and only exports do (performance.md P10)', () => {
    const isExport = (file: string) => /(^|\/)export\.get\.ts$/.test(file)
    // why(invariant): an export behind a preview switch can only be driven with its switch on, so its gate entry lives in PREVIEW_GATE_ROUTES; the ceiling rule is the same.
    const gated = [...GATE_ROUTES, ...PREVIEW_GATE_ROUTES, ...M365_GATE_ROUTES]
    expect(gated.filter((r) => isExport(r.file) && !r.exportCeiling).map((r) => r.id)).toEqual([])
    expect(gated.filter((r) => !isExport(r.file) && r.exportCeiling).map((r) => r.id)).toEqual([])
    const everyExport = getRoutesUnder('server/api').filter(isExport)
    expect(everyExport.length).toBeGreaterThan(0)
    const listed = new Set(gated.map((r) => r.file))
    expect(everyExport.filter((f) => !listed.has(f))).toEqual([])
  })

  it('a sequential scan is allowed only where it is listed here, with a measured reason', () => {
    const allowed = GATE_ROUTES.filter((r) => r.allowSeqScan).map((r) => [r.id, r.allowSeqScan!.table])
    expect(allowed).toEqual([['reports/region/behaviour', 'provider_usage_fact']])
    for (const r of GATE_ROUTES.filter((x) => x.allowSeqScan)) {
      expect(r.allowSeqScan!.why.length, r.id).toBeGreaterThan(80)
      expect(r.pending?.seqScan, r.id).toBeUndefined()
    }
  })

  it('the routes run again with assigned usage are real routes, each with a recorded first load of its own', () => {
    const ids = [...GATE_ROUTES, ...ASSIGNED_GATE_ROUTES].map((r) => r.id)
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([])
    expect(ASSIGNED_GATE_ROUTES.filter((r) => !existsSync(join(ROOT, r.file))).map((r) => r.file)).toEqual([])
    expect(
      ASSIGNED_GATE_ROUTES.filter((r) => !r.load.toString().includes(r.file.replace(/\.ts$/, ''))).map((r) => r.id),
    ).toEqual([])
    expect(ASSIGNED_GATE_ROUTES.filter((r) => !gatedFiles.has(r.file)).map((r) => r.id)).toEqual([])
    const pages = new Set(ASSIGNED_GATE_ROUTES.map((r) => r.page))
    expect([...pages].filter((page) => page in PAGE_FIRST_LOAD)).toEqual([])
    expect([...pages].filter((page) => !(page in ASSIGNED_FIRST_LOAD))).toEqual([])
    expect(Object.keys(ASSIGNED_FIRST_LOAD).filter((page) => !pages.has(page))).toEqual([])
    for (const [page, load] of Object.entries(ASSIGNED_FIRST_LOAD)) {
      expect(ASSIGNED_GATE_ROUTES.filter((r) => r.page === page).length, page).toBe(load.requests)
    }
    expect(ASSIGNED_GATE_ROUTES.filter((r) => r.pending || r.allowSeqScan || r.statementRatchet).map((r) => r.id)).toEqual([])
  })

  it('the routes of the Count everyone screens are real routes, each with a recorded first load', () => {
    const ids = [...GATE_ROUTES, ...ASSIGNED_GATE_ROUTES, ...PREVIEW_GATE_ROUTES, ...OPERATOR_GATE_ROUTES].map((r) => r.id)
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([])
    expect(PREVIEW_GATE_ROUTES.filter((r) => !existsSync(join(ROOT, r.file))).map((r) => r.file)).toEqual([])
    expect(
      PREVIEW_GATE_ROUTES.filter((r) => !r.load.toString().includes(r.file.replace(/\.ts$/, ''))).map((r) => r.id),
    ).toEqual([])
    const pages = new Set(PREVIEW_GATE_ROUTES.map((r) => r.page))
    expect([...pages].filter((page) => page in PAGE_FIRST_LOAD || page in ASSIGNED_FIRST_LOAD)).toEqual([])
    expect([...pages].filter((page) => !(page in PREVIEW_FIRST_LOAD))).toEqual([])
    expect(Object.keys(PREVIEW_FIRST_LOAD).filter((page) => !pages.has(page))).toEqual([])
    for (const [page, load] of Object.entries(PREVIEW_FIRST_LOAD)) {
      expect(PREVIEW_GATE_ROUTES.filter((r) => r.page === page).length, page).toBe(load.requests)
    }
    const listed = new Set(PREVIEW_GATE_ROUTES.map((r) => r.file))
    const EXCUSED: Record<string, string> = {
      'server/api/v1/assignments/projects.get.ts': 'at most 25 projects by name, code or id: nothing in it grows with people',
    }
    expect(getRoutesUnder('server/api/v1/assignments').filter((f) => !listed.has(f) && !(f in EXCUSED))).toEqual([])
    // why(invariant): the AI budget routes run the forecast, which sends more than the default 12 statements by design; each named one carries its counted ratchet, and no other preview route may.
    const FORECAST_ROUTES = new Set([
      'ai-budget/summary (overview)',
      'ai-budget/tools (by tool)',
      'ai-budget/units (by unit)',
      'ai-budget/units (one unit opened)',
      'ai-budget/export (units csv)',
    ])
    const aiBudget = (r: { id: string }) => FORECAST_ROUTES.has(r.id)
    expect(PREVIEW_GATE_ROUTES.filter((r) => r.pending || r.allowSeqScan || (r.statementRatchet && !aiBudget(r))).map((r) => r.id)).toEqual([])
    expect(PREVIEW_GATE_ROUTES.filter((r) => aiBudget(r) && !r.statementRatchet).map((r) => r.id)).toEqual([])
  })

  it('the fleet operator routes add coverage: each is a gated route, with only a seqScan pending (issue 762)', () => {
    const gatedFiles = new Set([...GATE_ROUTES, ...M365_GATE_ROUTES].map((r) => r.file))
    expect(OPERATOR_GATE_ROUTES.filter((r) => !gatedFiles.has(r.file)).map((r) => r.id)).toEqual([])
    expect(OPERATOR_GATE_ROUTES.every((r) => r.explainReads && !r.allowSeqScan)).toBe(true)
    expect(OPERATOR_GATE_ROUTES.filter((r) => r.pending?.people || r.pending?.statements).map((r) => r.id)).toEqual([])
    for (const r of OPERATOR_GATE_ROUTES) {
      const base = r.id.replace(/ \(fleet operator\)$/, '')
      const heavy =
        GATE_ROUTES.find((g) => `${g.id} (fleet operator)` === r.id) ??
        M365_GATE_ROUTES.find((g) => g.id.startsWith(`${base} (`))
      expect(heavy, r.id).toBeDefined()
      expect(heavy?.file, r.id).toBe(r.file)
      expect(r.statementRatchet, r.id).toBe(heavy?.statementRatchet)
    }
  })

  it('only the per-person routes carry a statement ratchet', () => {
    const ratcheted = GATE_ROUTES.filter((r) => r.statementRatchet !== undefined).map((r) => r.id)
    expect(ratcheted).toEqual(['reports/teammate/[id]', 'me/usage', 'me/usage (whole seed range)', 'me/cost-centres (whole seed range)', 'me/home', 'me/sort', 'me/activity/export'])
  })
})

describe('volume seeder', () => {
  const params = { ...CI_VOLUME, anchorDay: '2026-11-17' }

  it('resolves the CI size: 14,000 people, 90 days, 5,000 enrolled devices, two in five unconfirmed', () => {
    const r = resolveVolumeParams(params)
    expect(r.people).toBe(14_000)
    expect(r.days).toBe(90)
    expect(r.firstDay).toBe('2026-08-20')
    expect(r.signedIn).toBe(700)
    expect(r.enrolledConfirmed).toBe(3_000)
    expect(r.enrolledProvisional).toBe(2_000)
    expect(r.lastDeviceN).toBe(5_700)
    expect(r.heavy).toBe(5)
    expect(r.heavyRows).toBe(600)
    expect(r.operatorRows).toBe(10_000)
    expect(r.operatorLongRows).toBe(8_000)
  })

  const activity = (p: typeof params & { weekends?: 'calendar' | 'anchor' }) =>
    volumeSeedSteps(p).find((s) => s.name === 'sessions')!.sql.split("WHERE p.class <> 'provider' AND ")[1]!.trim()
  const anchors = ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29', '2027-02-14']

  it.each(anchors)('anchor weekends idle the same day offsets whatever weekday the anchor is (%s)', (anchorDay) => {
    const sql = activity({ ...params, anchorDay, weekends: 'anchor' })
    expect(sql).toBe(activity({ ...params, anchorDay: '2026-11-27', weekends: 'anchor' }))
    expect(sql).toContain('(d % 7) < 5')
    expect(sql).not.toContain('ISODOW')
  })

  it.each(anchors)('calendar weekends, the default for demo and perf, stay on real Saturdays and Sundays (%s)', (anchorDay) => {
    expect(resolveVolumeParams({ ...params, anchorDay }).weekends).toBe('calendar')
    const sql = activity({ ...params, anchorDay })
    expect(sql).toBe(activity({ ...params, anchorDay, weekends: 'calendar' }))
    expect(sql).toContain(`EXTRACT(ISODOW FROM (DATE '${anchorDay}' - d)) < 6`)
    expect(sql).not.toContain('(d % 7)')
  })

  it('makes the last heavy person a fleet operator only when asked, active every weekday (issue 762)', () => {
    const on = volumeSeedSteps(params).find((s) => s.name === 'person map')!.sql
    expect(on).toContain('(n = 5 AND 10000 > 0) AS operator')
    expect(volumeSeedSteps(params).find((s) => s.name === 'sessions')!.sql).toContain('((p.operator OR ')
    expect(resolveVolumeParams({ ...params, operatorRowsPerDay: undefined }).operatorRows).toBe(0)
    expect(() => resolveVolumeParams({ ...params, heavyPeople: 1 })).toThrow(/fleet operator/)
    expect(() => resolveVolumeParams({ ...params, operatorRowsPerDay: 10_002 })).toThrow(/multiple of 4/)
  })

  it('gives the fleet operator long agent sessions and one-request ones, at the same rows a day (issue 768)', () => {
    const sessions = volumeSeedSteps(params).find((s) => s.name === 'sessions')!.sql
    expect(sessions).toContain('WHEN k <= 8000 THEN (k - 1) / 160')
    expect(sessions).toContain('ELSE 50 + (k - 8000 - 1) / 4 END AS i')
    expect(sessions).toContain('CASE WHEN NOT p.operator THEN (k - 1) / 4')
    expect(sessions).toContain("ELSE interval '0' END) + interval '2 minutes', (now() - interval '1 hour')),")
    expect(sessions).toContain('LEAST((((DATE ')
  })

  it('seeds one heavy person-day today only when asked, and only for a person with no other row today (issue 814)', () => {
    const on = { ...params, todayHeavyRows: TODAY_HEAVY_ROWS }
    expect(resolveVolumeParams(on).todayHeavyRows).toBe(70_000)
    expect(resolveVolumeParams(params).todayHeavyRows).toBe(0)
    const step = volumeSeedSteps(on).find((s) => s.name === 'today: one heavy person-day')!
    expect(step.bulk).toBe(true)
    expect(step.sql).toContain('generate_series(1, 70000) k')
    expect(step.sql).toContain('WHERE p.today_heavy')
    expect(volumeSeedSteps(on).find((s) => s.name === 'person map')!.sql).toContain('(n = 2 AND 70000 > 0) AS today_heavy')
    // why(invariant): the person is inactive on day 0 by the seed's own activity test, so no provider figure or other row lands on today.
    expect((2 * 31 + 0 * 17) % 100).toBeGreaterThanOrEqual(60)
    expect(() => resolveVolumeParams({ ...on, dayOffset: 1 })).toThrow(/dayOffset 0/)
    expect(() => resolveVolumeParams({ ...on, heavyPeople: 2 })).toThrow(/heavyPeople >= 3/)
  })

  it('gives the heavy person the same rows on the two days before today, written as they happened, only when asked (issue 814)', () => {
    const on = { ...params, todayHeavyRows: TODAY_HEAVY_ROWS, todayHeavyPastDays: TODAY_HEAVY_PAST_DAYS }
    expect(resolveVolumeParams(on).todayHeavyPastDays).toBe(2)
    expect(resolveVolumeParams({ ...params, todayHeavyRows: TODAY_HEAVY_ROWS }).todayHeavyPastDays).toBe(0)
    const step = volumeSeedSteps(on).find((s) => s.name === "today: the heavy person's days before")!
    expect(step.bulk).toBe(true)
    expect(step.sql).toContain('generate_series(1, 2) hd')
    expect(step.sql).toContain('generate_series(1, 70000) k')
    expect(step.sql).toContain("LEAST(ts.at + interval '2 minutes', now())")
    expect(step.sql).toContain('WHERE p.today_heavy')
    // why(invariant): the person is inactive on days 1 and 2 by the seed's own activity test, so no provider figure or other row lands there; day 3 would be active.
    for (const d of [1, 2]) expect((2 * 31 + d * 17) % 100).toBeGreaterThanOrEqual(60)
    expect((2 * 31 + 3 * 17) % 100).toBeLessThan(60)
    expect(() => resolveVolumeParams({ ...on, todayHeavyPastDays: 3 })).toThrow(/todayHeavyPastDays/)
    expect(() => resolveVolumeParams({ ...params, todayHeavyPastDays: 1 })).toThrow(/needs todayHeavyRows/)
  })

  it('the heavy live day routes are real routes that run as that person and carry no expected failure', () => {
    const ids = [...GATE_ROUTES, ...OPERATOR_GATE_ROUTES, ...TODAY_HEAVY_GATE_ROUTES].map((r) => r.id)
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([])
    expect(TODAY_HEAVY_GATE_ROUTES.map((r) => r.file).sort()).toEqual([
      'server/api/v1/me/alert-counts.get.ts',
      'server/api/v1/me/alert-counts.get.ts',
      'server/api/v1/me/home.get.ts',
      'server/api/v1/me/projects/summary.get.ts',
      'server/api/v1/me/sessions/index.get.ts',
      'server/api/v1/me/sessions/suggestions.get.ts',
      'server/api/v1/me/sessions/untagged.get.ts',
      'server/api/v1/me/sort.get.ts',
      'server/api/v1/me/usage.get.ts',
      'server/api/v1/me/usage/tool.get.ts',
    ])
    for (const r of TODAY_HEAVY_GATE_ROUTES) {
      expect(r.timeCeilingMs, r.id).toBeGreaterThan(0)
      expect(r.pending, r.id).toBeUndefined()
      expect(r.load.toString(), r.id).toContain(r.file.replace(/\.ts$/, ''))
    }
  })

  it('is deterministic: the same parameters give the same statements, with no random()', () => {
    const a = volumeSeedSteps(params).map((s) => s.sql)
    expect(volumeSeedSteps(params).map((s) => s.sql)).toEqual(a)
    expect(a.filter((sqlText) => /(^|[^_a-z])random\(\)/i.test(sqlText))).toEqual([])
  })

  it('names the tables its bulk steps load, so their indexes can be deferred (issue 745)', () => {
    expect(bulkTables(volumeSeedSteps(params)).sort()).toEqual([
      'actual_spend',
      'attribution_record',
      'provider_usage_fact',
      'reconciliation_record',
      'unaccounted_usage',
      'unaccounted_usage_model',
    ])
    expect(() => bulkTables([{ name: 'odd', sql: 'UPDATE x SET y = 1', bulk: true }])).toThrow(/inserts into no table/)
  })

  it('refuses sizes it cannot seed, before sending anything', async () => {
    const neverCalled = { unsafe: () => Promise.reject(new Error('sent a statement')) } as never
    await expect(seedVolumeSources(neverCalled, { ...params, people: 5 })).rejects.toThrow(/people/)
    await expect(seedVolumeSources(neverCalled, { ...params, projects: 201 })).rejects.toThrow(/multiple/)
    await expect(seedVolumeSources(neverCalled, { ...params, anchorDay: '17 Nov 2026' })).rejects.toThrow(/anchorDay/)
    await expect(seedVolumeSources(neverCalled, { ...params, provisionalShare: 2 })).rejects.toThrow(/provisionalShare/)
    await expect(
      seedVolumeSources(neverCalled, { ...params, signedInPeople: 10_000, enrolledPeople: 5_000 }),
    ).rejects.toThrow(/enrolledPeople/)
  })

  it('interpolates only validated numbers and the anchor day', () => {
    expect(() => resolveVolumeParams({ ...params, anchorDay: "2026-11-17'; DROP TABLE teammate; --" })).toThrow()
    expect(() => resolveVolumeParams({ ...params, days: 1.5 })).toThrow()
  })
})
