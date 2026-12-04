import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { REQUEST_STATEMENT_TIMEOUT_MS } from '../../../server/db/index'

const ROOT = resolve(__dirname, '../../..')
const read = (p: string) => readFileSync(resolve(ROOT, p), 'utf8')

describe('request pool statement timeout', () => {
  it('starts at 30 seconds', () => {
    expect(REQUEST_STATEMENT_TIMEOUT_MS).toBe(30_000)
  })

  it('is set on every connection of the request pool', () => {
    const src = read('server/db/index.ts')
    const pool = src.match(/client = createDbClient\(url, \{[\s\S]*?\n {2}\}\)/)?.[0] ?? ''
    expect(pool).toMatch(/connection:\s*\{[^}]*statement_timeout:\s*REQUEST_STATEMENT_TIMEOUT_MS[^}]*\}/)
  })

  it('is what the volume gate runs its routes under', () => {
    const gate = read('tests/integration/volume/volume-gate.test.ts')
    expect(gate).toMatch(/capture = createCapturingDb\(t\.url, \{ statement_timeout: REQUEST_STATEMENT_TIMEOUT_MS \}\)/)
  })
})
