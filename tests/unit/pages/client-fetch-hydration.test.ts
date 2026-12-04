import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const ROOT = resolve(__dirname, '../../..')

function vueFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...vueFiles(p))
    else if (name.endsWith('.vue')) out.push(p)
  }
  return out
}

function clientOnlyBindingNames(src: string, key: 'status' | 'pending', opts: { skipNotImmediate?: boolean } = {}): string[] {
  const names: string[] = []
  const re = /const\s*\{([^}]*)\}\s*=\s*use(?:Lazy)?Fetch\s*(?:<[^>]*>)?\s*\(/g
  let m: RegExpExecArray | null
  while ((m = re.exec(src))) {
    let depth = 1
    let i = re.lastIndex
    for (; i < src.length && depth > 0; i++) {
      if (src[i] === '(') depth += 1
      else if (src[i] === ')') depth -= 1
    }
    const call = src.slice(re.lastIndex, i)
    if (!/\bserver\s*:\s*false\b/.test(call)) continue
    if (opts.skipNotImmediate && /\bimmediate\s*:\s*false\b/.test(call)) continue
    const binding = m[1]!.split(',').map((s) => s.trim()).find((s) => new RegExp(`^${key}\\b`).test(s))
    if (!binding) continue
    names.push(binding.includes(':') ? binding.split(':')[1]!.trim() : key)
  }
  return names
}

function clientOnlyStatusNames(src: string): string[] {
  return clientOnlyBindingNames(src, 'status')
}

function pendingRefUses(src: string): string[] {
  const names = clientOnlyBindingNames(src, 'pending', { skipNotImmediate: true })
  const template = src.slice(src.indexOf('<template'))
  const out: string[] = []
  for (const name of names) {
    const re = new RegExp(`(?<![.\\w])${name}(?![\\w])`, 'g')
    if (re.test(template)) out.push(name)
  }
  return out
}

function pendingOnlyExpressions(src: string, names: string[]): string[] {
  const template = src.slice(src.indexOf('<template'))
  const out: string[] = []
  for (const name of names) {
    const attr = new RegExp(`"([^"]*(?<![.\\w])${name}\\s*===\\s*'pending'[^"]*)"`, 'g')
    let m: RegExpExecArray | null
    while ((m = attr.exec(template))) {
      if (!m[1]!.includes("'idle'")) out.push(m[1]!)
    }
  }
  return out
}

describe('client-only reads hydrate without a mismatch', () => {
  it('recognises the shape it guards', () => {
    const bad = `<script setup>
const { data, status } = useLazyFetch('/x', { server: false, default: () => null })
</script>
<template><p v-if="status === 'pending'">Loading</p></template>`
    expect(pendingOnlyExpressions(bad, clientOnlyStatusNames(bad))).toEqual(["status === 'pending'"])
    const good = bad.replace(`"status === 'pending'"`, `"status === 'idle' || status === 'pending'"`)
    expect(pendingOnlyExpressions(good, clientOnlyStatusNames(good))).toEqual([])
    const ssr = bad.replace('server: false, ', '')
    expect(clientOnlyStatusNames(ssr)).toEqual([])
    const row = bad.replace(`"status === 'pending'"`, `"r.status === 'pending'"`)
    expect(pendingOnlyExpressions(row, clientOnlyStatusNames(row))).toEqual([])
  })

  it('recognises a drawn pending ref', () => {
    const bad = `<script setup>
const { data, pending: netPending } = useLazyFetch('/x', { server: false, default: () => null })
</script>
<template><button :disabled="netPending">{{ netPending ? 'Refreshing' : 'Refresh' }}</button></template>`
    expect(pendingRefUses(bad)).toEqual(['netPending'])
    const good = bad.replace('pending: netPending', 'pending: netLoading')
    expect(pendingRefUses(good)).toEqual([])
    expect(pendingRefUses(bad.replace('server: false,', 'server: false, immediate: false,'))).toEqual([])
    expect(pendingRefUses(bad.replace('server: false, ', ''))).toEqual([])
    expect(pendingRefUses(bad.replace(/"netPending"|netPending \?/g, (m) => m.replace('netPending', 'r.netPending')))).toEqual([])
  })

  it('no .vue file draws a client-only read\'s pending ref', () => {
    const offenders: string[] = []
    for (const f of vueFiles(resolve(ROOT, 'app'))) {
      const src = readFileSync(f, 'utf8')
      for (const name of pendingRefUses(src)) offenders.push(`${relative(ROOT, f)}: ${name}`)
    }
    expect(offenders).toEqual([])
  })

  it('no .vue file draws its loading state on pending alone for a client-only read', () => {
    const offenders: string[] = []
    for (const f of vueFiles(resolve(ROOT, 'app'))) {
      const src = readFileSync(f, 'utf8')
      const names = clientOnlyStatusNames(src)
      if (!names.length) continue
      for (const expr of pendingOnlyExpressions(src, names)) offenders.push(`${relative(ROOT, f)}: ${expr}`)
    }
    expect(offenders).toEqual([])
  })
})
