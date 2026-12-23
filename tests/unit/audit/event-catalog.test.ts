import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  AUDIT_AREAS,
  AUDIT_EVENT_CATALOG,
  AUTOMATIC_EVENT_TYPES,
  auditPayloadFields,
  describeAuditEvent,
  redactAuditPayload,
} from '../../../shared/audit/event-catalog'

const ROOT = resolve(__dirname, '../../..')

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (p.endsWith('.ts')) out.push(p)
  }
  return out
}

const DYNAMIC_TYPES = [
  'worker-enabled',
  'worker-disabled',
  'worklist-dismissed',
  'worklist-restored',
  'usage-default-set',
  'usage-default-cleared',
  'report-teammate-viewed',
  'report-teammate-export',
  'ops-alert-delivered',
  'ops-alert-failed',
  'ops-alert-reminded',
  'ops-alert-recovered',
  'ops-alert-suppressed',
  'secret-set',
  'secret-rotated',
  'secret-write-failed',
  'secret-write-outcome-unknown',
]

function typesInSource(src: string, found: Set<string> = new Set()): Set<string> {
  for (const m of src.matchAll(/eventType:\s*'([a-z0-9_-]+)'/g)) found.add(m[1]!)
  for (const m of src.matchAll(/_EVENT\s*=\s*'([a-z0-9_-]+)'/g)) found.add(m[1]!)
  for (const m of src.matchAll(/\baudit(?:MicrosoftRead)?\([^'\n]*'([a-z][a-z0-9_]*-[a-z0-9_-]+)'/g)) found.add(m[1]!)
  return found
}

function writtenTypes(): Set<string> {
  const found = new Set<string>(DYNAMIC_TYPES)
  const files = [...walk(join(ROOT, 'server')), ...walk(join(ROOT, 'shared'))]
  for (const f of files) typesInSource(readFileSync(f, 'utf8'), found)
  return found
}

describe('audit event catalog (#840)', () => {
  it('has an entry for every event type the code writes', () => {
    const missing = [...writtenTypes()].filter((t) => !(t in AUDIT_EVENT_CATALOG)).sort()
    expect(missing).toEqual([])
  })

  it('flags a written type that has no entry (negative control)', () => {
    const written = typesInSource("await recordAuditEvent(tx, { eventType: 'zz-uncatalogued-event' })")
    expect([...written].filter((t) => !(t in AUDIT_EVENT_CATALOG))).toEqual(['zz-uncatalogued-event'])
  })

  it('finds the types it is meant to guard (the scan is live)', () => {
    const types = writtenTypes()
    expect(types.size).toBeGreaterThan(120)
    expect(types.has('attribution-org-unclassified')).toBe(true)
    expect(types.has('teammate-org-unit-changed')).toBe(true)
    expect(types.has('microsoft-idle-seats-opened')).toBe(true)
  })

  it('gives every entry a known area and a sentence that is plain text', () => {
    for (const [type, entry] of Object.entries(AUDIT_EVENT_CATALOG)) {
      expect(AUDIT_AREAS, type).toContain(entry.area)
      const text = entry.text({ actor: 'Sam Rivera', subject: 'Harbour Portal', payload: {} })
      expect(text.trim().length, type).toBeGreaterThan(5)
      expect(text, type).not.toMatch(/[—–]/)
      expect(text, type).not.toMatch(/cost ?centre/i)
      expect(text, type).not.toMatch(/undefined|null|\[object/)
      const blank = entry.text({ actor: null, subject: null, payload: {} })
      expect(blank, type).not.toMatch(/undefined|null|\[object|\s{2,}|\s$/)
    }
  })

  it('lists the automatic types, and they are all catalogued', () => {
    expect(AUTOMATIC_EVENT_TYPES).toContain('attribution-org-unclassified')
    expect(AUTOMATIC_EVENT_TYPES).not.toContain('teammate-role-changed')
    for (const t of AUTOMATIC_EVENT_TYPES) expect(t in AUDIT_EVENT_CATALOG).toBe(true)
  })
})

describe('describeAuditEvent', () => {
  it('words a person action with the actor first', () => {
    const r = describeAuditEvent({
      eventType: 'teammate-role-changed',
      automatic: false,
      actorName: 'Ada Lovelace',
      actorSystem: 'admin-ui',
      subjectName: 'Ali Sadreddini',
      payload: { previousRole: 'developer', newRole: 'manager' },
    })
    expect(r.line).toBe("Ada Lovelace changed Ali Sadreddini's role from developer to manager")
    expect(r.area).toBe('People')
    expect(r.generic).toBe(false)
  })

  it('never names a person on an automatic entry, even when a teammate is the recorded actor', () => {
    const r = describeAuditEvent({
      eventType: 'attribution-org-unclassified',
      automatic: true,
      actorName: 'Phil Hawkshaw',
      actorSystem: 'read-joiner',
      subjectName: 'Phil Hawkshaw',
      payload: { organization_id: 'org-1' },
    })
    expect(r.automatic).toBe(true)
    expect(r.line).toContain("Phil Hawkshaw's device")
    expect(r.line.startsWith('Usage from')).toBe(true)
  })

  it('names the cause, not a person, when a person-type entry has no actor', () => {
    const r = describeAuditEvent({
      eventType: 'teammate-role-changed',
      automatic: true,
      actorName: null,
      actorSystem: 'worker:identity-sync',
      subjectName: 'Ali Sadreddini',
      payload: {},
    })
    expect(r.line.startsWith('The identity sync job')).toBe(true)
  })

  it('words the rate lines an upgrade added to a rate card, naming the models', () => {
    const r = describeAuditEvent({
      eventType: 'rate-card-lines-added',
      automatic: true,
      actorName: null,
      actorSystem: 'migration:0260',
      subjectName: null,
      payload: { models: ['claude-opus-5-5', 'claude-sonnet-5-5'], lines: [] },
    })
    expect(r).toEqual({
      line: 'An upgrade added list prices for claude-opus-5-5, claude-sonnet-5-5 to a rate card',
      area: 'Usage and spend',
      automatic: true,
      generic: false,
    })
  })

  it('falls back to the generic label for a type with no entry, and says so', () => {
    const r = describeAuditEvent({
      eventType: 'brand-new-thing-happened',
      automatic: false,
      actorName: 'Sam Rivera',
      actorSystem: null,
      subjectName: null,
      payload: {},
    })
    expect(r.generic).toBe(true)
    expect(r.area).toBeNull()
    expect(r.line).toBe('Sam Rivera: Brand new thing happened')
  })

  it('reads a governance setting change with its before and after', () => {
    const r = describeAuditEvent({
      eventType: 'governance-setting-changed',
      automatic: false,
      actorName: 'Ada Lovelace',
      actorSystem: null,
      subjectName: 'APAC',
      payload: { key: 'drift_threshold', before: 25, after: 30 },
    })
    expect(r.line).toBe('Ada Lovelace set drift threshold for APAC to 30 (was 25)')
  })
})

describe('redactAuditPayload', () => {
  it('hides a value under a secret-looking key at any depth and keeps the rest', () => {
    const out = redactAuditPayload({
      name: 'anthropic-admin-key',
      versionId: 'v1',
      value: 'keep-visible',
      apiKey: 'sk-live-123',
      nested: { password: 'hunter2', smtp_password: 'x', okay: 1, list: [{ access_token: 'abc' }] },
      secretWasSet: true,
    }) as Record<string, unknown>
    expect(JSON.stringify(out)).not.toMatch(/sk-live-123|hunter2|abc"/)
    expect(out.name).toBe('anthropic-admin-key')
    expect(out.versionId).toBe('v1')
    expect(out.apiKey).toBe('[hidden]')
    expect((out.nested as Record<string, unknown>).okay).toBe(1)
    expect(out.secretWasSet).toBe(true)
  })

  it('hides a secret-named key whatever its value type, keeping booleans and null as flags', () => {
    const out = redactAuditPayload({
      token: { access: 'a1', refresh: 'r1' },
      apiKeys: ['k1', 'k2'],
      password: 123456,
      secretWasSet: true,
      tokenExpiry: null,
    }) as Record<string, unknown>
    expect(JSON.stringify(out)).not.toMatch(/a1|r1|k1|k2|123456/)
    expect(out.token).toBe('[hidden]')
    expect(out.apiKeys).toBe('[hidden]')
    expect(out.password).toBe('[hidden]')
    expect(out.secretWasSet).toBe(true)
    expect(out.tokenExpiry).toBeNull()
  })
})

describe('auditPayloadFields', () => {
  it('lays before and after, from and to, and previous and new out as changes, and keeps the rest as details', () => {
    const f = auditPayloadFields({
      key: 'drift',
      before: 25,
      after: 30,
      from: { path: 'a.b' },
      to: { path: 'a.c' },
      previousRole: 'developer',
      newRole: 'manager',
      sessionsRevoked: true,
    })
    expect(f.changes).toEqual(
      expect.arrayContaining([
        { label: 'Value', before: '25', after: '30' },
        { label: 'Path', before: 'a.b', after: 'a.c' },
        { label: 'Role', before: 'developer', after: 'manager' },
      ]),
    )
    expect(f.details).toEqual(
      expect.arrayContaining([
        { label: 'Key', value: 'drift' },
        { label: 'Sessions revoked', value: 'yes' },
      ]),
    )
  })

  it('drops nothing: an unpaired key still shows', () => {
    const f = auditPayloadFields({ odd_field: 'x', before: 'only-before' })
    const all = [...f.details.map((d) => d.value), ...f.changes.flatMap((c) => [c.before, c.after])]
    expect(all).toEqual(expect.arrayContaining(['x', 'only-before']))
  })
})
