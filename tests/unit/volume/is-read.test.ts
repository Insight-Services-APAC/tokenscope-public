import { describe, expect, it } from 'vitest'
import { isRead } from '../../integration/volume/harness'

describe('volume gate isRead', () => {
  it('counts plain SELECT and WITH reads', () => {
    expect(isRead('SELECT 1')).toBe(true)
    expect(isRead('  with x as (select 1) select * from x')).toBe(true)
  })

  it('counts reads that open with line or block comments', () => {
    expect(isRead('-- why: project spend\nSELECT 1')).toBe(true)
    expect(isRead('/* complete spend */ SELECT 1')).toBe(true)
    expect(isRead('/* a\n b */\n-- c\n  WITH x AS (SELECT 1) SELECT * FROM x')).toBe(true)
  })

  it('counts reads behind nested block comments, as PostgreSQL nests them', () => {
    expect(isRead('/* outer /* inner */ tail */ SELECT 1')).toBe(true)
    expect(isRead('/* outer /* inner */ SELECT 1')).toBe(false)
  })

  it('ends a line comment at a carriage return, as PostgreSQL does', () => {
    expect(isRead('-- note\rSELECT 1')).toBe(true)
    expect(isRead('-- note\r\nSELECT 1')).toBe(true)
  })

  it('does not count writes, settings or a bare comment', () => {
    expect(isRead('-- note\nINSERT INTO t VALUES (1)')).toBe(false)
    expect(isRead('/* ctx */ selection')).toBe(false)
    expect(isRead("SET LOCAL work_mem = '64MB'")).toBe(false)
    expect(isRead('-- only a comment')).toBe(false)
  })
})
