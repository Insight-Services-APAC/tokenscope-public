// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, dirname, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BU_LABEL } from '#shared/reports/vocabulary'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const ADMIN_DIRS = [join(ROOT, 'app', 'components', 'admin'), join(ROOT, 'app', 'pages', 'admin')]

function walk(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...walk(full))
    else if (full.endsWith('.vue') || full.endsWith('.ts')) out.push(full)
  }
  return out
}

const ALLOWED =
  /costCenter|cost_center|cost_owning|costCentre|couId|cou_owner|data-testid="[^"]*"|anchor="[^"]*"|id: 'cost-centre-owner'|tab=[a-z-]*|'cost-centres'|"cost-centres"|\/cost-centres|directory cost.centre|cost-owning/g

const PROSE = /cost[\s-]centre/i

function renderedText(src: string): string {
  return src
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^[ \t]*\/\/[^\n]*/gm, ' ')
    .replace(ALLOWED, ' ')
    .replace(/\s+/g, ' ')
}

describe('the admin surfaces say Business Unit', () => {
  it('no admin component or page calls a Business Unit a "cost centre"', () => {
    const offenders: string[] = []
    for (const dir of ADMIN_DIRS) {
      for (const file of walk(dir)) {
        const text = renderedText(readFileSync(file, 'utf8'))
        for (const m of text.matchAll(new RegExp(PROSE.source, 'gi'))) {
          const at = m.index ?? 0
          offenders.push(`${relative(ROOT, file)}  …${text.slice(Math.max(0, at - 60), at + 60).trim()}…`)
        }
      }
    }
    expect(offenders, `Say "${BU_LABEL}". A cost centre is the optional finance code tagged onto one:\n${offenders.join('\n')}`).toEqual([])
  })

  it('the label itself is still the word the ruling picked', () => {
    expect(BU_LABEL).toBe('Business Unit')
  })
})
