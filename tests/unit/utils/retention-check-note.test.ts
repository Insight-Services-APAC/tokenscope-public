import { describe, expect, it } from 'vitest'
import { retentionCheckFailed, retentionCheckNote, retentionCheckOutcome, retentionCheckStarted, retentionCheckWindowOver } from '../../../app/utils/retention-check-note'

describe('the outcome line after "Check months now"', () => {
  it('a finished dry run reads as checked, even though the archiver returns an empty skipped array', () => {
    expect(retentionCheckNote({ verdicts: [{}, {}], eligible: ['2025-06-01', '2025-07-01'], refused: 'disabled', skipped: [] })).toEqual({
      ok: true,
      text: 'Checked 2 of 2 months. Nothing was retired.',
    })
  })

  it('says to check again when the run stopped before every month', () => {
    const note = retentionCheckNote({ verdicts: [{}, {}, {}], eligible: ['a', 'b', 'c', 'd', 'e'], refused: 'disabled', skipped: [] })
    expect(note.text).toBe('Checked 3 of 5 months. Nothing was retired. Check again for the rest: each check takes the months checked longest ago.')
  })

  it('no month past the window yet: checked 0 of 0', () => {
    expect(retentionCheckNote({ verdicts: [], eligible: [], refused: 'disabled', skipped: [] }).text).toBe('Checked 0 of 0 months. Nothing was retired.')
  })

  it('a worker an admin turned off is named as such', () => {
    expect(retentionCheckNote({ skipped: true, reason: 'disabled-by-admin' })).toEqual({
      ok: false,
      text: 'Not checked: the worker is turned off above.',
    })
  })

  it('a retention window under 12 months is refused, not reported as checked', () => {
    expect(retentionCheckNote({ verdicts: [], eligible: [], refused: 'retention-too-short', skipped: [] })).toEqual({
      ok: false,
      text: 'Not checked: the retention window is shorter than 12 months.',
    })
  })
})

describe('when the check outlives the page or cannot start', () => {
  it('a gateway time-out is a sentence that says the check carries on, never the raw request', () => {
    const note = retentionCheckFailed(504)
    expect(note.text).toBe('The check is taking longer than the page can wait. It carries on; reload in a minute to see the result.')
    expect(note.text).not.toMatch(/POST|api\/v1|\d{3}/)
  })

  it('a bad gateway, an unavailable server or no answer does not claim the check started', () => {
    for (const code of [502, 503, undefined]) {
      expect(retentionCheckFailed(code).text).toBe('The check may not have started. Reload in a minute: if no month changed, press it again.')
    }
  })

  it('when the page stops watching, the note no longer says the check is running', () => {
    expect(retentionCheckWindowOver().text).not.toMatch(/Checking now/)
  })

  it('a check already running is not an error', () => {
    expect(retentionCheckFailed(409).ok).toBe(true)
  })

  it('any other refusal says to refresh, without the status', () => {
    expect(retentionCheckFailed(500)).toEqual({ ok: false, text: 'The check could not start. Refresh the page and try again.' })
  })

  it('a started check says the list updates as months are recorded', () => {
    expect(retentionCheckStarted().text).toMatch(/^Checking now\./)
  })
})

describe('the page leaves "Checking" when the check it started has ended', () => {
  const other = '9a1e0000-0000-4000-8000-000000000001'
  const mine = '9a1e0000-0000-4000-8000-000000000002'

  it('stays busy while its own run is not the newest, or is still running', () => {
    expect(retentionCheckOutcome(mine, { id: other, status: 'success', result: {} })).toBeNull()
    expect(retentionCheckOutcome(mine, { id: mine, status: 'running', result: null })).toBeNull()
    expect(retentionCheckOutcome(mine, null)).toBeNull()
  })

  it('never takes another run for its own, and without a run id waits out the window', () => {
    expect(retentionCheckOutcome(null, { id: other, status: 'success', result: {} })).toBeNull()
  })

  it('its finished run ends the busy state with how many months it checked', () => {
    expect(retentionCheckOutcome(mine, { id: mine, status: 'success', result: { verdicts: [{}, {}, {}], eligible: ['a', 'b', 'c'], refused: 'disabled', skipped: [] } })).toEqual({
      ok: true,
      text: 'Checked 3 of 3 months. Nothing was retired.',
    })
  })

  it('a failed run ends the busy state with a sentence, not the error', () => {
    const note = retentionCheckOutcome(mine, { id: mine, status: 'failure', result: null })
    expect(note?.ok).toBe(false)
    expect(note?.text).toMatch(/^The check stopped with an error\./)
  })

  it('a run skipped because the worker is off says so', () => {
    expect(retentionCheckOutcome(mine, { id: mine, status: 'skipped', result: { skipped: true, reason: 'disabled-by-admin' } })?.text).toBe(
      'Not checked: the worker is turned off above.',
    )
  })
})
