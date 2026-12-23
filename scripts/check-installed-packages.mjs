import { existsSync, readFileSync } from 'node:fs'

const read = (path) => JSON.parse(readFileSync(path, 'utf8')).packages ?? {}

export function outdated(locked, installed) {
  return Object.entries(locked)
    .filter(([path, p]) => path.startsWith('node_modules/') && p.version && !p.link && installed[path] && installed[path].version !== p.version)
    .map(([path, p]) => `${path.slice('node_modules/'.length)} ${installed[path].version}, lockfile ${p.version}`)
}

export function missing(locked, installed) {
  return Object.entries(locked)
    .filter(([path, p]) => path.startsWith('node_modules/') && !p.optional && !p.devOptional && !p.peer && !installed[path])
    .map(([path]) => `${path.slice('node_modules/'.length)} not installed`)
}

if (process.argv[1]?.endsWith('check-installed-packages.mjs')) {
  const record = 'node_modules/.package-lock.json'
  if (!existsSync(record)) {
    console.error(`installed packages: ${record} is missing, so nothing says which versions are installed; run npm ci`)
    process.exit(1)
  }
  const locked = read('package-lock.json')
  const installed = read(record)
  const wrong = [...outdated(locked, installed), ...missing(locked, installed)]
  if (wrong.length > 0) {
    console.error(`installed packages: ${wrong.length} differ from package-lock.json, so checks here can disagree with CI; run npm ci in the checkout that owns node_modules`)
    for (const line of wrong.slice(0, 5)) console.error(`  ${line}`)
    process.exit(1)
  }
  console.log('installed packages: match package-lock.json')
}
