import { describe, it, expect } from 'vitest'
import { execSync } from 'node:child_process'

const rg = process.env.AZURE_RESOURCE_GROUP
const skip = !rg || !process.env.RUN_DEPLOY_TESTS

describe.skipIf(skip)('infra-idempotency', () => {
  it('what-if on a freshly-applied RG reports no structural changes', () => {
    const raw = execSync(
      `az deployment group what-if --resource-group "${rg}" ` +
        `--template-file infra/main.bicep --no-pretty-print`,
      { encoding: 'utf-8', maxBuffer: 16 * 1024 * 1024 },
    )

    const lines = raw.split('\n')
    const changes = lines.filter((l) =>
      /^[~+-]\s/.test(l),
    )
    // why(provider): ARM what-if cannot diff @secure() values, so Key Vault secrets always show as Modify.
    const nonSecretChanges = changes.filter(
      (l) => !/Microsoft\.KeyVault\/vaults\/secrets\//.test(l),
    )

    expect(nonSecretChanges, `non-secret changes found:\n${nonSecretChanges.join('\n')}`).toHaveLength(0)
  })
})
