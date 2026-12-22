import { describe, expect, it } from 'vitest'
import { largestMeasured, latestAvoided } from '../../../server/finops/campaign-links'
import { campaignSeedLink, formErrors, seededForm } from '../../../app/utils/finops-campaign-form'
import type { CampaignResult } from '../../../shared/finops/campaigns'
import { detailBody } from './campaign-ui-fixture'

const A = '9a1e0000-0000-4000-8000-00000000a001'
const B = '9a1e0000-0000-4000-8000-00000000a002'

function result(avoided: (number | null)[], over: Partial<CampaignResult> = {}): CampaignResult {
  const base = detailBody().result
  return {
    ...base,
    checkpoints: base.checkpoints.map((c, i) => ({
      ...c,
      reached: i < avoided.length,
      primary: i < avoided.length ? base.checkpoints[0]!.primary : null,
      avoidedUsdPerMonth: avoided[i] ?? null,
    })),
    ...over,
  }
}

describe('savings measured by campaigns', () => {
  it('reads the latest checkpoint reached, not the best one', () => {
    expect(latestAvoided(result([4000, 2500]))).toEqual({ day: 60, usdPerMonth: 2500 })
  })

  it('gives nothing when the latest checkpoint has no saving, even if an earlier one had', () => {
    expect(latestAvoided(result([4000, null]))).toBeNull()
    expect(latestAvoided(result([4000, 0]))).toBeNull()
    expect(latestAvoided(result([]))).toBeNull()
    const unread = result([4000, 2500])
    unread.checkpoints[1]!.primary = null
    expect(latestAvoided(unread)).toBeNull()
  })

  it('quotes the largest campaign and how many there are, never their sum', () => {
    expect(
      largestMeasured([
        { id: A, name: 'One', result: result([1000]) },
        { id: B, name: 'Two', result: result([3000]) },
      ]),
    ).toEqual({ campaigns: 2, largest: { campaignId: B, name: 'Two', day: 30, usdPerMonth: 3000 } })
  })

  it('leaves out a campaign whose audience is gone or whose result cannot be read', () => {
    const gone = result([9000])
    expect(
      largestMeasured([
        { id: A, name: 'Gone', result: { ...gone, audience: { ...gone.audience, gone: true } } },
        { id: B, name: 'Unreadable', result: null },
      ]),
    ).toBeNull()
  })
})

describe('starting a campaign from a page', () => {
  const options = {
    clock: { today: '2026-12-18', settledThrough: '2026-12-17' },
    regions: [{ id: A, name: 'North' }],
    projects: [{ id: B, code: 'P-1', name: 'Portal' }],
  }

  it('opens the form on the project or region the link names', () => {
    expect(campaignSeedLink({ kind: 'project', id: B })).toBe(`/finops/campaigns/new?project=${B}`)
    expect(seededForm(options, { project: B })).toMatchObject({ form: { audienceKind: 'project', audienceId: B }, notOffered: null })
    expect(seededForm(options, { region: A })).toMatchObject({ form: { audienceKind: 'region', audienceId: A }, notOffered: null })
  })

  it('leaves the choice open when the project is not on offer, never the whole organisation', () => {
    expect(seededForm(options, { project: A })).toMatchObject({
      form: { audienceKind: 'project', audienceId: '' },
      notOffered: 'project',
    })
    const { form } = seededForm(options, { project: A })
    expect(formErrors(form, form).audienceId).toBe('Choose who the campaign is for.')
  })

  it('opens an ordinary empty form with no link', () => {
    expect(campaignSeedLink(null)).toBe('/finops/campaigns/new')
    expect(seededForm(options, {})).toMatchObject({ form: { audienceKind: 'organisation', startDay: '2026-12-18' }, notOffered: null })
  })
})
