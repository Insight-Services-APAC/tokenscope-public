// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { classify, simpleCommands, unmodelledForm } from '../../../scripts/check-no-upstream-backlinks.mjs'
import { isCommit, lintDecision } from '../../../scripts/check-commit-lint.mjs'
import { decide, isPush } from '../../../scripts/check-external-review.mjs'

type Verdicts = {
  commit: boolean
  push: boolean
  lint: string
  review: string
  links: string
}
type Row = { cmd: string } & Partial<Verdicts>

const BRANCH = 'feat'
const noAlias = () => null

function evaluate(cmd: string): Verdicts {
  const refusal = unmodelledForm(cmd, BRANCH, false, noAlias)
  const classified = simpleCommands(cmd)
    .map(classify)
    .filter(Boolean)
    .map((c: { tool: string; sub: string }) => `${c.tool} ${c.sub}`)
  const d = decide({ command: cmd, head: 'a', base: 'b', reviewed: new Set(), branch: BRANCH })
  const l = lintDecision(cmd, { branch: BRANCH, aliasOf: noAlias })
  return {
    commit: isCommit(cmd),
    push: isPush(cmd),
    lint: l?.refused ? 'refused' : l?.lint ? 'lint' : 'pass',
    review: !d.allow ? (d.unmodelled ? 'refused' : 'needs-review') : d.reason === 'not a push' ? 'pass' : 'skipped',
    links: refusal ? 'refused' : classified.join(',') || 'none',
  }
}

function disagreements(row: Row): Partial<Verdicts> {
  const actual = evaluate(row.cmd)
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(actual) as (keyof Verdicts)[]) {
    if (row[k] !== undefined && row[k] !== actual[k]) out[k] = actual[k]
  }
  return out
}

function runRow(row: Row, gaps: Record<string, Partial<Verdicts>> = KNOWN_GAPS) {
  expect(
    disagreements(row),
    `A gate disagrees with the corpus for ${JSON.stringify(row.cmd)}. Fix the shared parser in scripts/check-no-upstream-backlinks.mjs, not the gate.`,
  ).toEqual(gaps[row.cmd] ?? {})
}

const refused = { lint: 'refused', review: 'refused', links: 'refused' } as const
const plainPush = { commit: false, push: true, lint: 'pass', review: 'needs-review', links: 'git push' } as const
const plainCommit = { commit: true, push: false, lint: 'lint', review: 'pass', links: 'git commit' } as const
const notGit = { commit: false, push: false, lint: 'pass', review: 'pass', links: 'none' } as const
const refusedPush = { push: true, ...refused } as const

const ROWS: Row[] = [
  { cmd: 'git push', ...plainPush },
  { cmd: 'git push origin HEAD', ...plainPush },
  { cmd: 'git push origin feat', ...plainPush },
  { cmd: 'git push -u origin HEAD', ...plainPush },
  { cmd: 'git push --force-with-lease', ...plainPush },
  { cmd: 'git commit -m x', ...plainCommit },
  { cmd: 'git commit -am x', ...plainCommit },
  { cmd: 'git commit --amend --no-edit', ...plainCommit },
  { cmd: 'git status && echo push', ...notGit },
  { cmd: 'git log --grep push', ...notGit },
  { cmd: 'npm run lint', ...notGit },
  { cmd: 'git commit -m "fix git push docs"', ...plainCommit },
  { cmd: "git commit -m 'a; git push'", ...plainCommit },
  { cmd: 'git commit -m x && git push', commit: true, push: true, review: 'needs-review', links: 'git commit,git push' },
  { cmd: 'echo hi; git push', ...plainPush },
  { cmd: 'true || git push', ...plainPush },
  { cmd: 'git push 2>&1', ...plainPush },
  { cmd: 'git push | tee log', ...plainPush },
  { cmd: 'git push;git push', ...plainPush, links: 'git push,git push' },
  { cmd: 'git status\ngit push', ...plainPush },
  { cmd: '\\git push', ...plainPush },
  { cmd: "g''it push", ...plainPush },

  { cmd: 'FOO=1 git push', ...refusedPush },
  { cmd: 'GIT_DIR=x git push', ...refusedPush },
  { cmd: 'FOO=1 git commit -m x', commit: true, ...refused },
  { cmd: 'SKIP_EXTERNAL_REVIEW=1 git push', commit: false, push: true, lint: 'pass', review: 'skipped', links: 'git push' },
  { cmd: 'echo SKIP_EXTERNAL_REVIEW=1 git push', ...notGit },
  { cmd: 'echo SKIP_EXTERNAL_REVIEW=1 git push | sh', ...refusedPush },
  { cmd: 'SKIP_EXTERNAL_REVIEW=1 sh -c "git push"', ...refusedPush },

  { cmd: 'git -C dir push', ...refusedPush },
  { cmd: 'git -Cdir push', ...refusedPush },
  { cmd: 'git -C dir commit -m x', commit: true, ...refused },
  { cmd: 'git -C dir add f && git -C dir commit -m x', commit: true, ...refused },
  { cmd: 'git -c x=y commit -m x', commit: true, ...refused },
  { cmd: 'git -c x=y push', ...refusedPush },
  { cmd: 'git --config-env=x=Y commit -m x', commit: true, ...refused },
  { cmd: 'git --config-env x=Y push', ...refusedPush },
  { cmd: 'git --git-dir=x push', ...refusedPush },
  { cmd: 'git --no-pager push', ...refusedPush },

  { cmd: 'command git push', ...refusedPush },
  { cmd: 'command -p git push', ...refusedPush },
  { cmd: 'exec git push', ...refusedPush },
  { cmd: 'time git push', ...refusedPush },
  { cmd: 'nohup git push', ...refusedPush },
  { cmd: 'env git push', ...refusedPush },
  { cmd: 'env FOO=1 git commit -m x', ...refused },
  { cmd: 'sudo git push', ...refusedPush },
  { cmd: 'xargs git push', ...refusedPush },
  { cmd: '/usr/bin/git push', ...refusedPush },
  { cmd: 'cd x && git commit -m y', commit: true, ...refused },
  { cmd: 'cd x && git push', ...refusedPush },
  { cmd: "bash -c 'git push'", ...refusedPush },
  { cmd: "sh -c 'git commit -m x'", ...refused },
  { cmd: "FOO=1 sh -c 'git push'", ...refusedPush },
  { cmd: "eval 'git push'", ...refusedPush },
  { cmd: 'eval git push', ...refusedPush },
  { cmd: 'echo $(git push)', ...refusedPush },
  { cmd: 'echo `git commit -m x`', ...refused },
  { cmd: 'echo git push | sh', ...refusedPush },
  { cmd: "printf 'git push\\n' | sh", ...refusedPush },
  { cmd: '(git push)', ...refusedPush },
  { cmd: '{ git push; }', ...refusedPush },
  { cmd: 'git push &', ...refusedPush },
  { cmd: 'GIT=git; $GIT push', ...refusedPush },

  { cmd: 'git commit -m "$(cat f)"', commit: true, ...refused },
  { cmd: 'echo x | git commit -F -', commit: true, ...refused },
  { cmd: 'git commit -F - <<EOF\nmsg\nEOF', commit: true, ...refused },

  { cmd: 'git push origin feature:main', ...refusedPush },
  { cmd: 'git push origin HEAD:refs/heads/x', ...refusedPush },
  { cmd: 'git push origin HEAD:refs/for/main', ...refusedPush },
  { cmd: 'git push origin HEAD:feat', ...refusedPush },
  { cmd: 'git push origin HEAD~1:feat', ...refusedPush },
  { cmd: 'git push origin refs/heads/*:refs/heads/*', ...refusedPush },
  { cmd: 'git push origin +HEAD', ...refusedPush },
  { cmd: 'git push origin :feature', ...refusedPush },
  { cmd: 'git push origin main', ...refusedPush },
  { cmd: 'git push origin v1', ...refusedPush },
  { cmd: 'git push https://example.com/x.git HEAD', ...refusedPush },
  { cmd: 'git push --all', ...refusedPush },
  { cmd: 'git push --mirror', ...refusedPush },
  { cmd: 'git push origin HEAD --mirror', ...refusedPush },
  { cmd: 'git push --tags', ...refusedPush },
  { cmd: 'git push --follow-tags', ...refusedPush },
  { cmd: 'git push --delete origin x', ...refusedPush },
  { cmd: 'git push --prune origin', ...refusedPush },
  { cmd: 'git push --atomic', ...refusedPush },
  { cmd: 'git push --dry-run', ...refusedPush },
  { cmd: 'git push -o x', ...refusedPush },
  { cmd: 'git push -- origin HEAD:main', ...refusedPush },
  { cmd: 'SKIP_EXTERNAL_REVIEW=1 git push origin feature:main', commit: false, push: true, lint: 'refused', review: 'skipped', links: 'refused' },

  { cmd: "echo 'git push'", ...notGit },
  { cmd: 'echo "git commit -m x"', ...notGit },
  { cmd: 'echo "git push" > notes.txt', ...notGit },
  { cmd: 'grep "git push" f', ...notGit },
  { cmd: "cat <<'EOF'\ngit push\nEOF", ...notGit },
  { cmd: 'cat <<EOF\ngit commit -m x\nEOF', ...notGit },
  { cmd: 'cat <<EOF\ngh pr create --body x\nEOF', ...notGit },
  { cmd: 'echo "gh pr create"', ...notGit },
  { cmd: 'grep -n "git push" f | head -3', ...notGit },
  { cmd: "cat <<-'EOF'\n\tgit push\n\tEOF", ...notGit },
  { cmd: "cat <<'A' <<'B'\ngit push\nA\ngit commit -m x\nB", ...notGit },
  { cmd: "cat <<'EOF' > notes.md\ngit push\nEOF\ngit status", ...refusedPush },
  { cmd: "cat <<'EOF' > .git/hooks/post-commit\ngit push\nEOF\ngit commit -m x", commit: true, ...refused },
  { cmd: "cat <<'EOF' > notes.md\ngit push\nEOF\ncat notes.md", ...notGit },
  { cmd: "cat <<'EOF' > notes.md\nbody\nEOF\ngit push", ...plainPush },
  { cmd: "cat <<<'git push'", ...notGit },
  { cmd: "bash <<'EOF'\ngit push\nEOF", ...refusedPush },
  { cmd: 'cat <<EOF | sh\ngit push\nEOF', ...refusedPush },
  { cmd: 'echo "git push" | cat | sh', ...refusedPush },
  { cmd: 'cat <<EOF\n$(git push)\nEOF', ...refusedPush },
  { cmd: 'echo "$(git push)"', ...refusedPush },
  { cmd: 'sed -n p <<EOF\ngit push\nEOF', ...refusedPush },
  { cmd: "printf -v X 'git push'", ...refusedPush },
  { cmd: "echo 'git push' | tee >(sh)", ...refusedPush },
  { cmd: "printf 'git push\\n' > run.sh; sh run.sh", ...refusedPush },
  { cmd: "echo 'git push' | tee run.sh; sh run.sh", ...refusedPush },
  { cmd: "echo 'git push' > notes.txt; git status", ...refusedPush },
  { cmd: '<<EOF\n$(git push)\nEOF', ...refusedPush },
  { cmd: "echo 'git push' >&run.sh; sh run.sh", ...refusedPush },
  { cmd: "echo 'git push' >&2; npm test", ...notGit },
  { cmd: 'cat <<"E\\\\OF"\nbody\nE\\OF\ngit push', ...refusedPush },
  { cmd: 'cat <<EOF\nE\\\nOF\ngit push\nEOF', ...refusedPush },
  { cmd: 'g\'\'it "$SUB"', ...refused },
  { cmd: 'g\\it $SUB', ...refused },
  { cmd: "echo 'git push' 2>&1; npm test", ...notGit },
  { cmd: 'cat <<E\\ OF\nharmless\nE OF\ngit push', ...plainPush },
  { cmd: 'cat <<"E OF"\ngit push\nE OF', ...notGit },
  { cmd: "cat <<'EOF'\ngit push", ...refusedPush },
  { cmd: "cat <<$'EOF'\ngit push\nEOF", ...refusedPush },
  { cmd: "rg 'git push' scripts", ...notGit },
  { cmd: "rg --pre sh 'git push' scripts", ...refusedPush },
  { cmd: 'printf -v GIT_DIR x; git push', ...refusedPush },
  { cmd: 'printf -vPATH /tmp/bin; git commit -m x', commit: true, ...refused },
  { cmd: 'read GIT_DIR < f; git push', ...refusedPush },

  { cmd: '$GIT push', review: 'refused', links: 'refused' },
  { cmd: '"$GIT" push', review: 'refused', links: 'refused' },
  { cmd: '$GIT commit -m x', lint: 'refused', links: 'refused' },
  { cmd: 'git $SUB', ...refused },
  { cmd: 'git "$SUB" -m x', ...refused },
  { cmd: 'git pu* origin HEAD', ...refused },
  { cmd: 'g* push', review: 'refused', links: 'refused' },
  { cmd: 'gh $SUB create', links: 'refused' },
  { cmd: 'git log $REF', ...notGit },

  { cmd: 'gh pr create --body-file b.md', links: 'gh pr' },
  { cmd: 'gh pr create --body-file=b.md', links: 'gh pr' },
  { cmd: 'gh pr create --body-file b.md --title t', links: 'gh pr' },
  { cmd: 'gh pr create -F b.md', links: 'gh pr' },
  { cmd: 'gh pr create --fill', links: 'gh pr' },
  { cmd: 'gh pr create --body x', links: 'gh pr' },
  { cmd: 'gh pr create --body-file $F', links: 'refused' },
  { cmd: 'gh pr create --body-file -', links: 'gh pr' },
  { cmd: 'gh pr comment 1 --body hi', links: 'gh pr' },
  { cmd: 'gh issue create --title t', links: 'gh issue' },
  { cmd: 'gh release create v1 --notes-file n.md', links: 'gh release' },
  { cmd: 'gh gist create a.md', links: 'gh gist' },
  { cmd: 'gh api repos/a/b/issues -f body=x', links: 'gh api' },
  { cmd: 'gh api repos/a/b/issues -F body=@b.md', links: 'gh api' },
  { cmd: 'gh api -X POST repos/a/b/issues/1/comments -F body=@c.md', links: 'gh api' },
  { cmd: 'gh api repos/a/b/issues --input b.json', links: 'gh api' },
  { cmd: 'gh api graphql -f query=$Q', links: 'refused' },
  { cmd: 'gh -R a/b pr create --body-file b.md', links: 'gh pr' },
  { cmd: 'gh --repo a/b issue comment 1 --body-file b.md', links: 'gh issue' },
  { cmd: 'gh issue list | head', links: 'gh issue' },
  { cmd: 'gh myalias', links: 'refused' },
  { cmd: "bash -c 'gh pr create --body x'", links: 'refused' },
  { cmd: 'xargs gh pr create', links: 'refused' },
  { cmd: 'echo x | gh pr create -F -', links: 'refused' },
  { cmd: 'gh pr create <<EOF\nbody\nEOF', links: 'refused' },
  { cmd: 'command gh pr create', links: 'refused' },
  { cmd: 'cd x && gh pr create --body-file b.md', links: 'refused' },
]

const KNOWN_GAPS: Record<string, Partial<Verdicts>> = {}

describe('hook command corpus', () => {
  it('has no duplicate rows', () => {
    const cmds = ROWS.map((r) => r.cmd)
    expect(new Set(cmds).size).toBe(cmds.length)
  })

  for (const row of ROWS) {
    it(`${JSON.stringify(row.cmd)}`, () => {
      runRow(row)
    })
  }

  it('every known gap names a row, and differs from what that row requires', () => {
    for (const [cmd, now] of Object.entries(KNOWN_GAPS)) {
      const row = ROWS.find((r) => r.cmd === cmd)
      expect(row, `KNOWN_GAPS entry without a row: ${JSON.stringify(cmd)}`).toBeDefined()
      for (const [k, v] of Object.entries(now)) {
        expect(row![k as keyof Verdicts], `${JSON.stringify(cmd)} ${k}: the gap equals the requirement`).not.toBe(v)
      }
    }
  })

  it('negative control: a wrong expectation is caught, and so is a stale gap entry', () => {
    expect(() => runRow({ cmd: 'git push', review: 'pass' })).toThrow()
    expect(() => runRow({ cmd: 'git commit -m x', lint: 'refused' })).toThrow()
    expect(() => runRow({ cmd: 'git push', review: 'needs-review' }, { 'git push': { review: 'refused' } })).toThrow()
    expect(() => runRow({ cmd: 'git push', review: 'needs-review' })).not.toThrow()
  })
})
