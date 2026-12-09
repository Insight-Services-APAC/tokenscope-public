import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { clientScriptFileNames, newBuildTag } from '../../../scripts/build/client-file-names'

const ROOT = resolve(__dirname, '../../..')

describe('browser script names never repeat across builds', () => {
  it('puts the build tag and the content hash in every chunk and entry name', () => {
    expect(clientScriptFileNames('/_nuxt/', 'a1b2c3d4')).toEqual({
      chunkFileNames: '_nuxt/[hash]-a1b2c3d4.js',
      entryFileNames: '_nuxt/[hash]-a1b2c3d4.js',
    })
  })

  it('gives two builds different names for the same content', () => {
    const a = newBuildTag()
    const b = newBuildTag()
    expect(a).toMatch(/^[0-9a-f]{8}$/)
    expect(a).not.toBe(b)
    expect(clientScriptFileNames('/_nuxt/', a).chunkFileNames).not.toBe(clientScriptFileNames('/_nuxt/', b).chunkFileNames)
  })

  it('follows an installer\'s own build assets folder', () => {
    expect(clientScriptFileNames('/assets/app/', 'a1b2c3d4').chunkFileNames).toBe('assets/app/[hash]-a1b2c3d4.js')
    expect(clientScriptFileNames('/', 'a1b2c3d4').chunkFileNames).toBe('[hash]-a1b2c3d4.js')
  })

  it('refuses a tag that could change the path or add a placeholder', () => {
    expect(() => clientScriptFileNames('/_nuxt/', '../x')).toThrow()
    expect(() => clientScriptFileNames('/_nuxt/', '[name]ab')).toThrow()
  })

  it('is wired into the client build, from one tag per build', () => {
    const config = readFileSync(resolve(ROOT, 'nuxt.config.ts'), 'utf8')
    expect(config).toMatch(/const BUILD_TAG = newBuildTag\(\)/)
    expect(config).toMatch(/\$client:\s*\{\s*build:\s*\{\s*rolldownOptions:\s*\{\s*output:\s*clientScriptFileNames\(/)
  })
})
