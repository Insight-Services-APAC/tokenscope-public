// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { resolveEnterpriseCredential } from '../../../server/reconciliation/credentials'

let t: TestDb
const ENT = 'acme-partner-demo'

process.env.NUXT_GITHUB_PAT_PARTNER_DEMO = 'stub-pat-not-used'

beforeAll(async () => {
  t = await startTestDb()
  await t.client`
    INSERT INTO provider_enterprise (provider, external_id, display_name, reconciliation_mode, credential_secret_name)
    VALUES ('github', ${ENT}, 'Acme Partner Demo', 'reconciled', 'partner-demo')`
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('enterprise-key canonical casing (mig 0062)', () => {
  it('rejects a mixed-case external_id INSERT (CHECK constraint)', async () => {
    await expect(
      t.client`
        INSERT INTO provider_enterprise (provider, external_id, display_name, reconciliation_mode)
        VALUES ('github', 'Insight-MixedCase', 'Mixed Case', 'reconciled')`,
    ).rejects.toThrow(/provider_enterprise_external_id_lower_ck|check constraint/i)
  })

  it('rejects the same slug in two casings (case-insensitive unique index)', async () => {
    await expect(
      t.client`
        INSERT INTO provider_enterprise (provider, external_id, display_name, reconciliation_mode)
        VALUES ('github', 'acme-partner-demo', 'Dup Casing', 'reconciled')`,
    ).rejects.toThrow()
  })

  it('resolves the credential when the caller passes the canonical (lowercase) casing', async () => {
    const cred = await resolveEnterpriseCredential(t.db, { provider: 'github', externalId: ENT })
    expect(cred).not.toBeNull()
    expect(cred!.secretName).toBe('partner-demo')
    expect(cred!.value).toBe('stub-pat-not-used')
  })

  it('resolves the credential when the caller passes a NON-canonical (mixed) casing', async () => {
    const cred = await resolveEnterpriseCredential(t.db, { provider: 'github', externalId: 'acme-partner-demo' })
    expect(cred).not.toBeNull()
    expect(cred!.secretName).toBe('partner-demo')
  })

  it('returns null for an unknown enterprise (no false positive from the lower() match)', async () => {
    const cred = await resolveEnterpriseCredential(t.db, { provider: 'github', externalId: 'no-such-enterprise' })
    expect(cred).toBeNull()
  })
})
