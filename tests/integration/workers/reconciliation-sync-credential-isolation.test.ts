// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { runReconciliationSync } from '../../../server/workers/reconciliation-sync'

const APP_NOKEY_ENT = 'aaa-app-nokey-ent'
const PAT_ENT = 'zzz-pat-mode-ent'

const { pull, runCopilotBillWriter } = vi.hoisted(() => ({
  pull: vi.fn(async () => []),
  runCopilotBillWriter: vi.fn(async () => ({
    flatRowsWritten: 0,
    overageRowsWritten: 0,
    prunedRows: 0,
    seatsCarriedUnmapped: 0,
    seatPagesCapped: false,
    seatPageShort: false,
    seatOrgsUnavailable: 0,
    seatRosterIncomplete: false,
  })),
}))

vi.mock('../../../server/reconciliation/adapters/registry', () => ({
  ADAPTER_FACTORIES: { github: () => ({ pull }) },
}))

vi.mock('../../../server/workers/copilot-bill', async () => {
  const actual =
    await vi.importActual<typeof import('../../../server/workers/copilot-bill')>(
      '../../../server/workers/copilot-bill',
    )
  return { ...actual, runCopilotBillWriter }
})

let t: TestDb

beforeAll(async () => {
  t = await startTestDb()

  await t.client`
    INSERT INTO provider_enterprise (provider, external_id, display_name, reconciliation_mode, credential_secret_name, github_app_id)
    VALUES ('github', ${APP_NOKEY_ENT}, 'App No Key', 'reconciled', 'uf20-app-nokey', '4242')`

  await t.client`
    INSERT INTO provider_enterprise (provider, external_id, display_name, reconciliation_mode, credential_secret_name)
    VALUES ('github', ${PAT_ENT}, 'PAT Mode', 'reconciled', 'uf20-pat-mode')`
  process.env.NUXT_GITHUB_PAT_UF20_PAT_MODE = 'ghp_healthy_enterprise'
}, 180_000)

afterAll(async () => {
  delete process.env.NUXT_GITHUB_PAT_UF20_PAT_MODE
  await stopTestDb(t)
}, 30_000)

describe('reconciliation-sync — an unwired App key is isolated to its own enterprise', () => {
  it('the tick COMPLETES, counts the failure, and still reconciles the healthy enterprise', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const result = await runReconciliationSync(t.db, { now: new Date('2026-08-14T09:00:00Z') })

      expect(result.scopesConsidered).toBe(2)
      expect(result.scopesErrored).toBe(1)
      expect(result.scopesSkippedNoCredential).toBe(0)

      expect(result.scopesRun).toBe(1)
      expect(result.githubPatCredentialScopes).toBe(1)
      expect(result.githubAppCredentialScopes).toBe(0)
      expect(pull).toHaveBeenCalledTimes(1)

      const warned = warn.mock.calls.map((c) => String(c[0])).join('\n')
      expect(warned).toContain(APP_NOKEY_ENT)
      expect(warned).not.toContain(PAT_ENT)
    } finally {
      warn.mockRestore()
    }
  })

  it('a seat bill that fails is counted as a failed part, and the usage of that enterprise still counts as read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    runCopilotBillWriter.mockRejectedValueOnce(Object.assign(new Error('for nobody@example.com'), { code: 'ECONNRESET' }))
    try {
      const result = await runReconciliationSync(t.db, { now: new Date('2026-08-14T09:00:00Z') })
      expect(result).toMatchObject({ scopesRun: 1, partsFailed: 1 })
      expect(result.firstPartFailure).toBe(`Copilot seat bill of ${PAT_ENT}: code ECONNRESET`)
    } finally {
      warn.mockRestore()
    }
  })
})
