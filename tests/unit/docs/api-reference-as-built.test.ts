// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const wiki = readFileSync(join(ROOT, 'docs', 'wiki', 'API-Reference.md'), 'utf8')
const gate = readFileSync(join(ROOT, 'server', 'usage', 'consumption.ts'), 'utf8')

const projectDepthRow =
  wiki.split('\n').find((l) => l.includes('| `/api/v1/reports/project/{code}` |')) ?? ''

describe('API-Reference member depth ↔ requireProjectMembership', () => {
  it('the gate really does admit a cost-centre owner who is not a member', () => {
    expect(gate).toMatch(/'member' ELSE 'cou-owner'/)
    expect(gate).toMatch(/FROM cou_owner co JOIN org_unit bu ON bu\.id = co\.org_unit_id\s+WHERE co\.org_unit_id = p\.cost_owning_unit_id/)
  })

  it('the wiki names that second arm instead of promising a universal 404', () => {
    expect(projectDepthRow).not.toBe('')
    expect(projectDepthRow).toContain('cou-owner')
    expect(projectDepthRow).not.toMatch(/membership-gated, 404 for a non-member/)
  })
})
