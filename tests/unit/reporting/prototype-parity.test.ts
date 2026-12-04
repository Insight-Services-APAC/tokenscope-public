import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { SCOPE_ROOTS, scopeTree } from './component-graph'
import { PUBLIC_SNAPSHOT } from '../helpers/public-snapshot'

const DESIGN = resolve(process.cwd(), 'docs/design/reporting-consolidation')

interface Surface {
  kind: string
  title: string
  lanes: string[]
  states: string[]
  always: boolean
}
interface Inventory {
  source: string
  scopes: Record<string, { label: string; surfaces: Surface[] }>
}
interface Built {
  built: string | { text: string }
  lanes?: string[]
  laneReason?: string
}
type Entry = Built | { missing: string } | { waived: { reason: string; decision: string } }

const INVENTORY_JSON = resolve(DESIGN, 'inventory.json')
const PARITY_MAP_JSON = resolve(DESIGN, 'parity-map.json')
const CARRIES_PROTOTYPE = !PUBLIC_SNAPSHOT || existsSync(INVENTORY_JSON) || existsSync(PARITY_MAP_JSON)

const inventory: Inventory = CARRIES_PROTOTYPE
  ? JSON.parse(readFileSync(INVENTORY_JSON, 'utf8'))
  : { source: '', scopes: {} }
const parityMap: Record<string, Record<string, Entry>> = CARRIES_PROTOTYPE
  ? JSON.parse(readFileSync(PARITY_MAP_JSON, 'utf8'))
  : {}

const key = (s: Surface) => `${s.kind}:${s.title}`

describe.skipIf(!CARRIES_PROTOTYPE)('the built reporting scopes match the approved prototype', () => {
  it('every scope in the inventory has a root component and a parity map', () => {
    for (const scope of Object.keys(inventory.scopes)) {
      expect(SCOPE_ROOTS[scope], `no component root declared for scope "${scope}"`).toBeDefined()
      expect(parityMap[scope], `no parity map section for scope "${scope}"`).toBeDefined()
    }
  })

  for (const [scope, { surfaces }] of Object.entries(inventory.scopes)) {
    describe(scope, () => {
      const always = surfaces.filter((s) => s.always)

      it('answers for every surface the prototype ALWAYS draws', () => {
        const map = parityMap[scope] ?? {}
        const unmapped = always.filter((s) => !map[key(s)]).map((s) => key(s))
        expect(
          unmapped,
          `The approved prototype draws these on "${scope}" and parity-map.json does not answer for them.\n` +
            `Add an entry per surface: {"built": "Component"} | {"missing": "why"} | {"waived": {...}}\n` +
            unmapped.map((u) => `  "${u}": { "missing": "not built" },`).join('\n'),
        ).toEqual([])
      })

      it('has no stale map entries', () => {
        const live = new Set(surfaces.map(key))
        const stale = Object.keys(parityMap[scope] ?? {}).filter((k) => !live.has(k))
        expect(
          stale,
          `parity-map.json answers for surfaces the prototype no longer draws on "${scope}". ` +
            `Re-run scripts/emit-prototype-inventory.mjs and delete these:`,
        ).toEqual([])
      })

      it('wires in every surface the prototype ALWAYS draws, in the lanes it draws them', () => {
        const { root, stopAt } = SCOPE_ROOTS[scope]!
        const tree = scopeTree(root, stopAt)
        const map = parityMap[scope] ?? {}
        const failures: string[] = []

        for (const s of always) {
          const entry = map[key(s)]
          if (!entry) continue
          if ('missing' in entry) {
            failures.push(`${key(s)} — NOT BUILT (${entry.missing})`)
            continue
          }
          if ('waived' in entry) {
            if (!entry.waived?.reason?.trim() || !entry.waived?.decision?.trim()) {
              failures.push(`${key(s)} — waiver needs both a reason and a decision reference`)
            }
            continue
          }
          const declared = entry.lanes
          if (declared) {
            const missingLanes = s.lanes.filter((l) => !declared.includes(l))
            if (!missingLanes.length) {
              failures.push(`${key(s)} — declares \`lanes\` but shows in every lane the prototype does; drop it`)
            } else if (!entry.laneReason?.trim()) {
              failures.push(
                `${key(s)} — shown only in [${declared.join(', ')}] where the prototype draws [${s.lanes.join(', ')}]; needs \`laneReason\``,
              )
            }
          }
          const b = entry.built
          if (typeof b === 'string') {
            if (!tree.components.has(b)) {
              failures.push(`${key(s)} — mapped to <${b}>, which is not in the ${scope} component tree`)
            }
          } else if (!tree.source.includes(b.text)) {
            failures.push(`${key(s)} — mapped to text ${JSON.stringify(b.text)}, absent from the ${scope} tree`)
          }
        }

        expect(
          failures,
          `"${scope}" does not match the approved prototype (${inventory.source}):\n  ` + failures.join('\n  '),
        ).toEqual([])
      })
    })
  }
})
