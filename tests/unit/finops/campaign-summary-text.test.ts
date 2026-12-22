import { describe, expect, it } from 'vitest'
import { campaignSummaryText } from '../../../app/utils/finops-campaign-summary'
import { EARLY_NOTE, MEMBERSHIP_NOTE, REFERENCE_FOOTNOTE } from '../../../app/utils/finops-campaign'
import type { CampaignDetailBody } from '../../../shared/finops/campaigns'
import { detailBody } from './campaign-ui-fixture'

describe('campaignSummaryText', () => {
  it('opens with the header facts the page shows', () => {
    const lines = campaignSummaryText(detailBody()).split('\n')
    expect(lines.slice(0, 11)).toEqual([
      'Sonnet by default for routine work',
      'What it asks: Use Sonnet for routine work and keep Opus for hard problems.',
      'Lever: R1 Model routing',
      'Audience: Cloud Platforms, 184 people',
      'Reference: The rest of the organisation, 228 people',
      'Owner: Isabel Moreno',
      'Started: 10 Nov 2026, day 33 of 90',
      'Target: Frontier model share of spend under 60% by day 90',
      'Decision: Keep or stop at day 90 (8 Feb)',
      'Measures: Frontier model share of spend; AI cost per active developer day',
      'Worked out through 13 Dec 2026 (UTC days)',
    ])
  })

  it('writes a reached day 30 with both groups, dollars and people, and marks it early', () => {
    const text = campaignSummaryText(detailBody())
    expect(text).toContain(
      'Day 30 (10 Dec 2026, early): Cloud Platforms 81% to 58%; The rest of the organisation 79% to 76%. About $4,100 a month avoided. 112 of 140 who had the finding changed (184 in the audience). ' +
        EARLY_NOTE,
    )
  })

  it('marks only day 30 as early, and says later checkpoints are ahead', () => {
    const text = campaignSummaryText(detailBody())
    expect(text.split(EARLY_NOTE).length - 1).toBe(1)
    expect(text).toContain('Day 60 (9 Jan 2027): ahead. Measured the same way once the day is settled.')
    expect(text).toContain('Day 90 (8 Feb 2027): ahead.')
  })

  it('ends with the second measure, the guardrail and both caveats', () => {
    const text = campaignSummaryText(detailBody())
    expect(text).toContain(
      'Second measure, AI cost per active developer day: Cloud Platforms $13.90 to $10.60; The rest of the organisation $11.80 to $11.40.',
    )
    expect(text).toContain('Guardrail: active developers 182 to 184 a week. Active developers did not fall.')
    expect(text.endsWith(`${REFERENCE_FOOTNOTE}\n${MEMBERSHIP_NOTE}`)).toBe(true)
  })

  it('names no reference for a whole-organisation audience', () => {
    const body = detailBody()
    body.result.audience = { kind: 'organisation', id: null, name: 'The whole organisation', members: 412 }
    body.result.reference = null
    const text = campaignSummaryText(body)
    expect(text).toContain('No reference: the audience is the whole organisation')
    expect(text).not.toContain('The rest of the organisation 79%')
  })

  it('gives the under-5 reason when the rest of the organisation is too small to show', () => {
    const body = detailBody()
    body.result.reference = null
    expect(campaignSummaryText(body)).toContain('No reference: fewer than 5 people are outside the audience')
  })

  it('ends the guardrail with its verdict, too small to judge before held or fell', () => {
    expect(campaignSummaryText(detailBody())).toContain('182 to 184 a week. Active developers did not fall.')
    const small = detailBody()
    small.result.guardrail.baselineDevelopers = 4
    expect(campaignSummaryText(small)).toContain('182 to 184 a week. Too small to judge:')
  })

  it('gives the reason in place of figures when the result is not known, never zeros', () => {
    const body: CampaignDetailBody = { ...detailBody(), result: null, resultUnknown: 'The stored result could not be read.' }
    const text = campaignSummaryText(body)
    expect(text).toContain('Audience: Business Unit\n')
    expect(text).toContain('Started: 10 Nov 2026, day 33 of 90')
    expect(text.endsWith('\n\nThe stored result could not be read.')).toBe(true)
    expect(text).not.toContain('Checkpoints')
    expect(text).not.toMatch(/\b0 people|\$0\b|\b0%/)
  })

  it("uses the server's label for a reporting line, and gives a project its members' spend", () => {
    const group = detailBody()
    group.result.audience = { kind: 'group', id: 'oid-1', name: 'A reporting line', members: 31 }
    expect(campaignSummaryText(group)).toContain('Audience: A reporting line, 31 people')
    const project = detailBody()
    project.result.audience = { kind: 'project', id: 'p', name: 'NWM-1187 Claims Portal Rebuild', members: 12 }
    expect(campaignSummaryText(project)).toContain("(members' spend, not only this project's tagged spend)")
  })

  it('says people changed is still being worked out, with the count pending', () => {
    const body = detailBody()
    body.result.checkpoints[0]!.peopleChanged = { available: false, pending: 7 }
    expect(campaignSummaryText(body)).toContain('People changed being worked out (7 pending).')
  })

  it('gives no dollar figure when nothing was avoided', () => {
    const body = detailBody()
    body.result.checkpoints[0]!.avoidedUsdPerMonth = null
    const text = campaignSummaryText(body)
    expect(text).toContain('No dollar estimate at this checkpoint.')
    expect(text).not.toContain('avoided')
  })

  it('labels an archived campaign with the day it was archived', () => {
    const body = detailBody()
    body.campaign.archivedAt = '2027-03-02T04:10:00.000Z'
    expect(campaignSummaryText(body)).toContain('Archived: figures as of 2 Mar 2027')
  })
})
