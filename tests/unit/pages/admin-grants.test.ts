import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(__dirname, '../../..')

const CLIENT_AUTHORED = ['client_name', 'clientName']

function confirmArgumentSources(src: string): string[] {
  const out: string[] = []
  for (const m of src.matchAll(/confirm\(\s*([A-Za-z_$][\w$]*)\s*\)/g)) {
    const ident = m[1]!
    const decl = new RegExp(`(?:const|let|var)\\s+${ident}\\s*=\\s*([\\s\\S]*?)\\n\\s*(?:if\\s*\\(|return|await|const |let )`)
    const d = src.match(decl)
    out.push(d?.[1] ?? '')
  }
  for (const m of src.matchAll(/confirm\(\s*([`'"][\s\S]*?)\)\s*\)?/g)) out.push(m[1]!)
  return out
}

describe('revoke confirm() never carries client-authored text', () => {
  for (const page of ['app/pages/admin/grants.vue', 'app/pages/account.vue']) {
    it(`${page}: confirm() argument references no client-authored field`, () => {
      const src = readFileSync(resolve(ROOT, page), 'utf8')
      const args = confirmArgumentSources(src)
      expect(args.length, `expected at least one confirm() call in ${page}`).toBeGreaterThan(0)
      for (const arg of args) {
        for (const field of CLIENT_AUTHORED) {
          expect(
            arg.includes(field),
            `${page}: confirm() argument interpolates client-authored \`${field}\`:\n${arg}`,
          ).toBe(false)
        }
      }
    })
  }
})

describe('admin grants row attests the grant by server-assigned identity', () => {
  const src = readFileSync(resolve(ROOT, 'app/pages/admin/grants.vue'), 'utf8')

  it('renders client_id in the row so a spoofed name cannot stand alone', () => {
    expect(src).toMatch(/\{\{\s*g\.client_id[^}]*\}\}/)
  })

  it('routes every rendered client_name through the display sanitizer', () => {
    const bare = [...src.matchAll(/\{\{\s*([^}]*client_name[^}]*)\}\}/g)].map((m) => m[1]!.trim())
    expect(bare.length, 'client_name should be rendered somewhere').toBeGreaterThan(0)
    for (const expr of bare) {
      expect(
        expr.includes('sanitizeClientNameForDisplay'),
        `unsanitized client_name in template: {{ ${expr} }}`,
      ).toBe(true)
    }
  })

  it('imports the sanitizer from the shared module rather than re-implementing it', () => {
    expect(src).toMatch(/import\s*\{[^}]*sanitizeClientNameForDisplay[^}]*\}\s*from\s*'#shared\/schemas\/oauth'/)
  })

  it('the shared module actually exports it', () => {
    const shared = readFileSync(resolve(ROOT, 'shared/schemas/oauth.ts'), 'utf8')
    expect(shared).toMatch(/export\s+(?:function|const)\s+sanitizeClientNameForDisplay\b/)
  })
})
