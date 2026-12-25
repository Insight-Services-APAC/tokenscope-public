import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(__dirname, '../../..')
const read = (path: string) => readFileSync(resolve(ROOT, path), 'utf8')
const MAIN = read('infra/main.bicep')
const CONTAINER_APP = read('infra/modules/container-app.bicep')

const PARAM = /^@minValue\(0\)\n@maxValue\(5\)\nparam trustedProxyHops int = 1$/m

describe('TRUSTED_PROXY_HOPS comes from the trustedProxyHops parameter', () => {
  it('both templates default to 1 and take 0 to 5', () => {
    expect(MAIN).toMatch(PARAM)
    expect(CONTAINER_APP).toMatch(PARAM)
  })

  it('main.bicep hands it to the container app', () => {
    expect(MAIN).toMatch(/^\s*trustedProxyHops:\s*trustedProxyHops$/m)
  })

  it('the container app sets the env var the app reads', () => {
    expect(CONTAINER_APP).toMatch(/\{\s*name:\s*'TRUSTED_PROXY_HOPS',\s*value:\s*string\(trustedProxyHops\)\s*\}/)
    expect(read('server/utils/client-address.ts')).toContain('process.env.TRUSTED_PROXY_HOPS')
  })

  it('the own-WAF example sets 2', () => {
    expect(read('infra/parameters/example-vnetted.bicepparam')).toMatch(/^param trustedProxyHops = 2$/m)
  })
})
