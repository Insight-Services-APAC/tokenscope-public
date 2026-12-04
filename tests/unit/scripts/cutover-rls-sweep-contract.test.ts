// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(__dirname, '../../..')
const sweep = readFileSync(resolve(ROOT, 'drizzle/cutover-rls-sweep.ts'), 'utf8')
const provision = readFileSync(resolve(ROOT, 'drizzle/provision-app-role.ts'), 'utf8')
const binding = readFileSync(resolve(ROOT, 'drizzle/rls-binding.ts'), 'utf8')
const gate = readFileSync(resolve(ROOT, 'drizzle/assert-runtime-rls-safe.ts'), 'utf8')

describe('the sweep is one script with one opt-in', () => {
  it('is dormant unless its OWN flag is set — not provisioning’s, not a ledger’s', () => {
    expect(sweep).toContain("process.env.TOKENSCOPE_RLS_CUTOVER_SWEEP !== 'true'")
    expect(sweep, 'the provisioning opt-in must not gate the sweep').not.toContain('TOKENSCOPE_PROVISION_APP_ROLE')
    expect(sweep, 'nor the password, which the sweep has no use for').not.toContain('TOKENSCOPE_APP_DB_PASSWORD')
  })

  it('is the ONLY script in the boot path that changes RLS posture', () => {
    const rlsDdl = /ALTER TABLE[^\n]*ROW LEVEL SECURITY/i
    const codeLines = (src: string): string[] =>
      src
        .split('\n')
        .filter((line) => !/^\s*(\*|\/\*|\/\/)/.test(line))
        .filter((line) => rlsDdl.test(line))
    expect(codeLines(sweep).length, 'the sweep issues exactly one kind of RLS statement').toBeGreaterThan(0)
    expect(codeLines(provision), 'provisioning creates a role and nothing else').toEqual([])
  })

  it('only ever DISABLEs — it can never enable or force, so re-running converges', () => {
    const enabling = sweep
      .split('\n')
      .filter((line) => !/^\s*(\*|\/\*|\/\/)/.test(line))
      .filter((line) => /ALTER TABLE[^\n]*(ENABLE|FORCE) ROW LEVEL SECURITY/i.test(line))
      // `LOCK TABLE … IN ACCESS EXCLUSIVE MODE` is not an ALTER; `NO FORCE`
      // appears only inside the refusal message an operator is told to run.
      .filter((line) => !line.includes('conflictMessage') && !line.includes('NO FORCE'))
    expect(
      enabling,
      'a step that can enable as well as disable can oscillate; this one is monotone, which is what makes the flag safe to leave on',
    ).toEqual([])
  })
})

describe('the FORCE rule is unconditional', () => {
  it('is one predicate over the catalog, not a branch inside the apply loop', () => {
    const plan = sweep.slice(sweep.indexOf('function planSweep('), sweep.indexOf('async function readSweptVersion('))
    expect(plan, 'FORCEd tables never enter toDisable').toContain('if (!t.forced) plan.toDisable.push(t.relname)')
    expect(plan, 'a FORCEd bootstrap table is the conflict, not a sweep target').toContain(
      'else if (bootstrap.has(t.relname)) plan.conflicts.push(t.relname)',
    )
    expect(plan, 'and a FORCEd table outside the set belongs to a phase').toContain(
      'else plan.leftForced.push(t.relname)',
    )
    expect(plan, 'the ledger has no say in WHAT may be swept').not.toContain('VERSION')
  })

  it('reads relrowsecurity AND relforcerowsecurity, because FORCE is sticky', () => {
    expect(binding).toContain('c.relrowsecurity      AS enabled')
    expect(binding).toContain('c.relforcerowsecurity AS forced')
  })

  it('shares the binding predicate with the runtime gate instead of copying it', () => {
    expect(sweep).toContain("from './rls-binding'")
    expect(sweep, 'verify() uses the shared predicate').toContain(
      'const { bootstrapStillEnabled, bindingUnvetted } = bindingHazards(await readPosture(sql))',
    )
    expect(sweep, 'no second posture query in the sweep').not.toContain('FROM pg_class c JOIN pg_namespace n')
    expect(gate, 'the gate calls the shared assertion rather than re-deriving it').toContain(
      'assertRuntimeRlsSafe',
    )
  })

  it('re-reads the posture UNDER the lock before acting, so a phase cannot lose a race', () => {
    const apply = sweep.slice(sweep.indexOf('async function applySweep('), sweep.indexOf('async function verify('))
    const lockAt = apply.indexOf('LOCK TABLE %I IN ACCESS EXCLUSIVE MODE')
    const rereadAt = apply.indexOf('const under = await readPosture(tx)')
    const alterAt = apply.indexOf('ALTER TABLE %I DISABLE ROW LEVEL SECURITY')
    expect(lockAt, 'the plan is locked first').toBeGreaterThan(-1)
    expect(rereadAt, 'then re-read').toBeGreaterThan(lockAt)
    expect(alterAt, 'and only then applied').toBeGreaterThan(rereadAt)
    expect(apply, 'the locked set includes every bootstrap table, whatever its current posture').toContain(
      '...RLS_BOOTSTRAP_TABLE_NAMES',
    )
  })
})

describe('the conflict is refused, not resolved', () => {
  it('exits 4 and says so, rather than picking a winner between §5 and §7', () => {
    expect(sweep).toContain('const EXIT_SWEEP_CONFLICT = 4')
    expect(sweep).toContain('process.exit(EXIT_SWEEP_CONFLICT)')
    expect(sweep, 'the §5 resolution').toContain('RLS_BOOTSTRAP_TABLE_NAMES in scripts/rls-roles.ts')
    expect(sweep, 'the §7 resolution').toContain('NO FORCE ROW LEVEL SECURITY')
    expect(sweep, 'the §7 resolution ships as a migration, not as SQL to run by hand').toContain(
      'drizzle/migrations/',
    )
  })

  it('never stamps the ledger on the path that refused', () => {
    const run = sweep.slice(sweep.indexOf('async function run('), sweep.indexOf('async function main('))
    const conflictThrow = run.indexOf('if (plan.conflicts.length > 0) throw new SweepConflictError')
    const commit = run.indexOf('await commitSweep(sql, plan)')
    expect(conflictThrow, 'the pre-transaction refusal').toBeGreaterThan(-1)
    expect(commit, 'the only path to the stamp').toBeGreaterThan(conflictThrow)
    const commitBody = sweep.slice(sweep.indexOf('async function commitSweep('), sweep.indexOf('async function run('))
    expect(commitBody, 'the stamp is inside the transaction').toContain('INSERT INTO seed_state')
    expect(commitBody, 'and so is the apply that can raise the conflict').toContain('await applySweep(tx, plan)')
    expect(sweep.slice(sweep.indexOf('async function applySweep('))).toContain('throw new SweepConflictError(conflicts')
  })

  it('recognises the conflict through a cause chain, not by instanceof alone', () => {
    expect(sweep).toContain('function isSweepConflict(')
    expect(sweep).toContain('if (isSweepConflict(err)) process.exit(EXIT_SWEEP_CONFLICT)')
    expect(sweep, 'a cause chain can be cyclic').toMatch(/hops < \d+/)
  })
})

describe('the deadline reaches the exit path', () => {
  it('rejects a race rather than exiting from inside the timer', () => {
    const budgetBlock = sweep.slice(sweep.indexOf('const budget = new Promise'), sweep.indexOf('await Promise.race'))
    expect(budgetBlock).toContain('reject(')
    expect(budgetBlock, 'exiting from a timer skips the finally and the conflict classification').not.toContain(
      'process.exit',
    )
  })

  it('can say "the outcome is unknown" for a deadline that lands mid-COMMIT', () => {
    expect(sweep).toContain('progress.txStarted = true')
    expect(sweep).toContain('OUTCOME IS UNKNOWN')
  })

  it('clears the in-flight flag as soon as the transaction settles, either way', () => {
    const body = sweep.slice(sweep.indexOf('async function commitSweep('), sweep.indexOf('async function run('))
    expect(body).toContain('progress.txStarted = true')

    const catchBlock = body.slice(body.indexOf('} catch (err) {'))
    expect(catchBlock, 'the in-flight flag clears on rejection').toContain('progress.txStarted = false')
    expect(catchBlock, 'and so does the one the exit code reads').toContain('progress.writesIssued = false')

    const txBody = body.slice(body.indexOf('sql.begin('), body.indexOf('} catch (err) {'))
    expect(txBody, 'the flag lives inside the transaction').toContain('progress.writesIssued = true')
    expect(
      txBody.indexOf('seed_state'),
      'and is set AFTER the ledger write, which is the last one',
    ).toBeLessThan(txBody.indexOf('progress.writesIssued = true'))

    const guard = sweep.slice(sweep.indexOf('progress.committed = true'))
    expect(guard.indexOf('progress.txStarted = false')).toBeGreaterThan(-1)
    expect(guard.indexOf('progress.txStarted = false')).toBeLessThan(guard.indexOf('progress.disabled ='))
  })
})
