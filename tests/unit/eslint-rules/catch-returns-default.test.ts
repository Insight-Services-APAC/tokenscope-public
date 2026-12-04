import { RuleTester, type Rule } from 'eslint'
import { describe, it } from 'vitest'
import rule from '../../../eslint-rules/catch-returns-default.mjs'

RuleTester.describe = describe
RuleTester.it = it
RuleTester.itOnly = it.only

const tester = new RuleTester({ languageOptions: { ecmaVersion: 2022, sourceType: 'module' } })
const E = [{ messageId: 'collapsed' as const }]

const bad = (ret: string) => ({ name: `returns ${ret || 'nothing'}`, code: `function f() { try { g() } catch { return${ret ? ' ' + ret : ''} } }`, errors: E })

tester.run('catch-returns-default', rule as unknown as Rule.RuleModule, {
  valid: [
    { name: 'rethrow', code: 'try { g() } catch (e) { throw e }' },
    { name: 'explicit error state', code: 'function f() { try { g() } catch (e) { return { ok: false, error: e } } }' },
    { name: 'logs then returns', code: 'function f() { try { g() } catch (e) { log(e); return null } }' },
    { name: 'returns a non-empty literal', code: 'function f() { try { g() } catch { return 1 } }' },
    { name: 'returns an identifier', code: 'function f() { try { g() } catch { return fallback } }' },
    { name: 'comment inside the catch', code: 'function f() { try { g() } catch {\n  // absent-ok: file may not exist yet\n  return null\n} }' },
    { name: 'comment on the line before', code: 'function f() {\n  try { g() }\n  // absent-ok: optional cache\n  catch { return [] }\n}' },
    { name: 'comment before the closing brace line', code: 'function f() {\n  try { g() } // absent-ok: ok\n  catch { return false }\n}' },
    { name: 'void of a call is not nothing', code: 'function f() { try { g() } catch { return void reportError() } }' },
    { name: 'void of an identifier is not nothing', code: 'function f() { try { g() } catch (e) { return void e } }' },
    { name: 'empty catch is another rule', code: 'try { g() } catch {}' },
  ],
  invalid: [
    bad('null'),
    bad('undefined'),
    bad('false'),
    bad('0'),
    bad("''"),
    bad('[]'),
    bad('{}'),
    bad('void 0'),
    bad(''),
    { name: 'arrow function body', code: 'const f = async () => { try { return await g() } catch (e) { return null } }', errors: E },
    { name: 'absent-ok with no reason', code: 'function f() { try { g() } catch { return null /* absent-ok: */ } }', errors: E },
    { name: 'absent-ok two lines above', code: 'function f() {\n  // absent-ok: x\n\n  try { g() } catch { return null }\n}', errors: E },
  ],
})
