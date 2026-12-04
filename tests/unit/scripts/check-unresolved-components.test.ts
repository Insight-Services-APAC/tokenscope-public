// @vitest-environment node
import { describe, it, expect, afterEach } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const exec = promisify(execFile)
const ROOT = resolve(__dirname, '../../..')
const SCRIPT = join(ROOT, 'scripts/check-unresolved-components.mjs')

async function run(cwd: string): Promise<{ code: number; out: string }> {
  try {
    const r = await exec('node', [SCRIPT], { cwd })
    return { code: 0, out: r.stdout + r.stderr }
  } catch (e) {
    const err = e as { code: number; stdout: string; stderr: string }
    return { code: err.code, out: err.stdout + err.stderr }
  }
}

let dir: string | undefined
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

function realTree(pages: Record<string, string>): string {
  dir = mkdtempSync(join(tmpdir(), 'unresolved-'))
  cpSync(join(ROOT, 'app/components'), join(dir, 'app/components'), { recursive: true })
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'))
  for (const [rel, text] of Object.entries(pages)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true })
    writeFileSync(join(dir, rel), text)
  }
  return dir
}

function tree(files: Record<string, string>): string {
  dir = mkdtempSync(join(tmpdir(), 'unresolved-'))
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true })
    writeFileSync(join(dir, rel), text)
  }
  return dir
}

const empty = '<template><div /></template>\n'
const page = (...tags: string[]) => `<template>\n  <div>\n${tags.map((t) => `    ${t}\n`).join('')}  </div>\n</template>\n`

describe('check-unresolved-components', () => {
  it('the app is clean', async () => {
    const r = await run(ROOT)
    expect(r.out).toContain('every component tag resolves')
    expect(r.code).toBe(0)
  })

  it('fails on the real Admin, System page with the names it shipped with', async () => {
    const fixed = readFileSync(join(ROOT, 'app/pages/admin/system.vue'), 'utf8')
    const old = fixed.replace('<AdminEmailSettingsCard', '<EmailSettingsCard').replace('<AdminSecretsCard', '<SecretsCard')
    expect(old).not.toBe(fixed)
    const lines = old.split('\n')
    const at = (tag: string) => lines.findIndex((l) => l.includes(`<${tag}`)) + 1
    const r = await run(realTree({ 'app/pages/admin/system.vue': old }))
    expect(r.code).toBe(1)
    expect(r.out).toContain(`app/pages/admin/system.vue:${at('EmailSettingsCard')}  <EmailSettingsCard> names no component`)
    expect(r.out).toContain(`app/pages/admin/system.vue:${at('SecretsCard')}  <SecretsCard> names no component`)
  })

  it("follows Nuxt's naming: only the trailing folders the file name repeats are dropped", async () => {
    const files = {
      'app/components/admin/AdminDataTable.vue': empty,
      'app/components/admin/sub/AdminCard.vue': empty,
      'app/components/reporting/charts/ChartTrend.client.vue': empty,
      'app/components/usage/index.vue': empty,
    }
    const ok = await run(tree({ ...files, 'app/pages/a.vue': page('<AdminDataTable />', '<AdminSubAdminCard />', '<ReportingChartsChartTrend />', '<Usage />') }))
    expect(ok.out).toContain('every component tag resolves')
    const bad = await run(tree({ ...files, 'app/pages/a.vue': page('<AdminCard />') }))
    expect(bad.code).toBe(1)
    expect(bad.out).toContain('<AdminCard> names no component')
  })

  it('accepts imports, Lazy and kebab-case forms, real Nuxt UI names and tags in comments', async () => {
    const text = [
      '<script setup lang="ts">',
      "import LocalThing from './x.vue'",
      '</script>',
      '<template>',
      '  <div>',
      '    <LocalThing />',
      '    <LazyAdminSecretsCard />',
      '    <admin-secrets-card />',
      '    <UButton />',
      '    <LazyUButton />',
      '    <LazyNuxtLink to="/" />',
      '    <LazyIcon name="x" />',
      '    <NuxtLink to="/" />',
      '    <!-- <SecretsCard> in a comment is prose -->',
      '  </div>',
      '</template>',
      '',
    ].join('\n')
    const r = await run(realTree({ 'app/pages/a.vue': text }))
    expect(r.out).toContain('every component tag resolves')
    expect(r.code).toBe(0)
  })

  it('counts no commented-out or type-only import, and no Lazy alias of a local import', async () => {
    const text = [
      '<script setup lang="ts">',
      '// a comment',
      "// import SecretsCard from './SecretsCard.vue'",
      '/*',
      "import MailCard from './MailCard.vue'",
      '*/',
      "import type TypeOnly from './t'",
      "import { type BraceType, RealThing } from './u'",
      "import LocalThing from './x.vue'",
      '// a line comment with /* in it must not swallow the next import',
      "import AfterComment from './y.vue'",
      '/* a block that closes */',
      'const s = `',
      '</scripture>`',
      "import AfterString from './z.vue'",
      '</script>',
      page('<SecretsCard />', '<MailCard />', '<TypeOnly />', '<BraceType />', '<RealThing />', '<LazyLocalThing />', '<LazyTransition />', '<AfterComment />', '<AfterString />'),
    ].join('\n')
    const r = await run(realTree({ 'app/pages/a.vue': text }))
    expect(r.code).toBe(1)
    for (const tag of ['SecretsCard', 'MailCard', 'TypeOnly', 'BraceType', 'LazyLocalThing', 'LazyTransition']) expect(r.out).toContain(`<${tag}> names no component`)
    for (const tag of ['RealThing', 'AfterComment', 'AfterString']) expect(r.out).not.toContain(`<${tag}>`)
  })

  it('checks a <Script> or <style-panel> component inside the template, at column zero too, and skips script and style text', async () => {
    const text = [
      '<script setup>',
      "const x = '<NotATag />'",
      '</script>',
      '<template>',
      '<Script><MissingCard /></Script>',
      '<style-panel><OtherMissing /></style-panel>',
      '</template>',
      '<style>',
      '.a::after { content: "<NotATag2 />" }',
      '</style>',
      '',
    ].join('\n')
    const r = await run(realTree({ 'app/pages/a.vue': text }))
    expect(r.out).toContain('<MissingCard> names no component')
    expect(r.out).toContain('<OtherMissing> names no component')
    expect(r.out).toContain('app/pages/a.vue:5  <MissingCard> names no component')
    expect(r.out).not.toContain('NotATag')
  })

  it('rejects a misspelt Nuxt UI name and an unknown kebab-case tag', async () => {
    const r = await run(realTree({ 'app/pages/a.vue': page('<UButon />', '<secrets-card />') }))
    expect(r.code).toBe(1)
    expect(r.out).toContain('<UButon> names no component')
    expect(r.out).toContain('<secrets-card> names no component')
  })
})
