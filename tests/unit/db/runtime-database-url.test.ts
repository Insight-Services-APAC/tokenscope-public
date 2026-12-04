import { describe, it, expect, afterEach } from 'vitest'
import { runtimeDatabaseUrl } from '../../../drizzle/connect'

const OWNER = 'postgresql://owner:pw@db.example:5432/tokenscope?sslmode=verify-full'
const APP = 'postgresql://tokenscope_app:pw@db.example:5432/tokenscope?sslmode=verify-full'

afterEach(() => {
  delete process.env.DATABASE_URL
  delete process.env.TOKENSCOPE_APP_DATABASE_URL
})

describe('runtimeDatabaseUrl', () => {
  it('is DATABASE_URL when the app URL is unset — today, and after a rollback', () => {
    process.env.DATABASE_URL = OWNER
    expect(runtimeDatabaseUrl()).toBe(OWNER)
  })

  it('prefers TOKENSCOPE_APP_DATABASE_URL when it is set — the cutover', () => {
    process.env.DATABASE_URL = OWNER
    process.env.TOKENSCOPE_APP_DATABASE_URL = APP
    expect(runtimeDatabaseUrl()).toBe(APP)
  })

  it('treats an empty or whitespace value as unset rather than connecting to ""', () => {
    process.env.DATABASE_URL = OWNER
    for (const blank of ['', '   ']) {
      process.env.TOKENSCOPE_APP_DATABASE_URL = blank
      expect(runtimeDatabaseUrl()).toBe(OWNER)
    }
  })

  it('is undefined when neither is set, so callers still raise their own error', () => {
    expect(runtimeDatabaseUrl()).toBeUndefined()
  })
})
