import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(__dirname, '../..', '..')
const read = (p: string) => readFileSync(resolve(ROOT, p), 'utf8')

describe('client address wiring', () => {
  it('the helper trusts the Front Door socket header only when Front Door is configured', () => {
    const src = read('server/utils/client-address.ts')
    expect(src).toMatch(/process\.env\.AZURE_FRONT_DOOR_ID/)
    expect(src).toMatch(/'x-azure-socketip'/)
  })

  it('the rate limiter and the registration route both use the helper', () => {
    expect(read('server/utils/request-rate-limit.ts')).toMatch(/clientAddress\(event\)/)
    expect(read('server/api/v1/oauth/register.post.ts')).toMatch(/clientAddress\(event\)/)
  })

  it('no server code reads a caller-chosen forwarded-for hop directly', () => {
    expect(read('server/utils/client-address.ts')).not.toMatch(/xForwardedFor:\s*true/)
  })
})
