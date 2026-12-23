import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const src = readFileSync(join(__dirname, '..', '..', '..', 'app', 'pages', 'usage', 'index.vue'), 'utf8')

describe('My usage refreshes the AI budget split with the usage response', () => {
  it('the visibility refresh and every tagging callback go through refreshUsage', () => {
    expect(src).toMatch(/useRefreshOnVisible\(\(\) => Promise\.all\(\[refreshUsage\(\), askBox\.value\?\.refresh\(\), worklist\.value\?\.refresh\(\), tools\.value\?\.refresh\(\)\]\)\)/)
    expect(src).toMatch(/const refreshUsage = \(\) => Promise\.all\(\[refresh\(\), ai\.on\.value \? ai\.read\(\) : Promise\.resolve\(\)\]\)/)
    for (const fn of ['onSaved']) {
      const body = src.slice(src.indexOf(`function ${fn}`), src.indexOf('\n}', src.indexOf(`function ${fn}`)))
      expect(body, fn).toContain('refreshUsage()')
      expect(body, fn).not.toMatch(/(^|[^\w.])refresh\(\)/)
    }
  })
})
