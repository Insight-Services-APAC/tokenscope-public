import { execSync } from 'node:child_process'

const DESIGN_GLOBS = [/^docs\/design\/reporting-consolidation\/prototype\.html$/]
const CODE_GLOBS = [/^app\//, /^server\//, /^shared\//, /^drizzle\//]

const base = process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : 'origin/main'

let changed = []
try {
  const mergeBase = execSync(`git merge-base ${base} HEAD`, { encoding: 'utf8' }).trim()
  changed = execSync(`git diff --name-only ${mergeBase}`, { encoding: 'utf8' })
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
} catch {
  console.log(`check-prototype-frozen: no comparable base (${base}) — skipped.`)
  process.exit(0)
}

const artefact = changed.filter((f) => DESIGN_GLOBS.some((re) => re.test(f)))
const code = changed.filter((f) => CODE_GLOBS.some((re) => re.test(f)))

if (artefact.length && code.length) {
  if (process.env.ALLOW_PROTOTYPE_WITH_CODE === '1') {
    console.log('check-prototype-frozen: OVERRIDDEN by ALLOW_PROTOTYPE_WITH_CODE=1.')
    process.exit(0)
  }
  const more = code.length > 6 ? ` (+${code.length - 6} more)` : ''
  console.error(
    [
      'The approved prototype changed in the same PR as implementation code.',
      '',
      `  artefact: ${artefact.join(', ')}`,
      `  code:     ${code.slice(0, 6).join(', ')}${more}`,
      '',
      'Split them. A design change is approved on its own; the build that follows is',
      'measured against the approved result. PR #238 did both at once, dropped a card',
      'from the build, left it in the prototype, and nobody could see the difference.',
      '',
      'Deliberate combined change? Set ALLOW_PROTOTYPE_WITH_CODE=1 and say why in the PR.',
    ].join('\n'),
  )
  process.exit(1)
}

console.log('check-prototype-frozen: ok.')
