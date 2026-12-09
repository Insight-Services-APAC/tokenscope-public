import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const config = readFileSync(resolve(__dirname, '../../../nuxt.config.ts'), 'utf8')

describe('cold load: fewer requests in the first wave', () => {
  it('prefetches no chunk on load', () => {
    expect(config).toContain("'build:manifest'(manifest) {\n      for (const file of Object.values(manifest)) file.prefetch = false")
  })

  it('links still fetch their page code on pointer or focus', () => {
    expect(config).toContain('prefetchOn: { visibility: false, interaction: true }')
  })

  it('leaves chunking to the bundler: a merged shared chunk made the first load after a deploy slower', () => {
    expect(config).not.toContain('codeSplitting')
  })
})
