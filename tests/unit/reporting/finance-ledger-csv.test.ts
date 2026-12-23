import { describe, it, expect } from 'vitest'
import { financeLedgerToCsv, type FinanceCouRow } from '../../../server/reporting/finance'

const UNIT_A = '9a1e0000-0000-4000-8000-000000000001'
const UNIT_B = '9a1e0000-0000-4000-8000-000000000002'

function cou(couId: string | null, displayName: string): FinanceCouRow {
  return {
    couId, code: 'c', displayName, regionCode: 'apac', anthropicUsd: 10, copilotUsd: 0,
    copilotPending: false, chargeableUsd: 10, lanes: [],
  }
}

const meta = {
  month: '2026-11', asOfDate: null, anthropicState: 'settled', githubState: 'settled',
  check: { matched: true, chargebackUsd: 10, billUsd: 10 } as never,
}

describe('financeLedgerToCsv finance_code column', () => {
  it('keeps the existing columns in order and appends finance_code last', () => {
    const csv = financeLedgerToCsv([], { ...meta })
    expect(csv.split('\n')[1]).toBe('cost_centre,region,provider,month,charge_usd,chargeback_pending,settling_state,lane,finance_code')
  })

  it('prints the unit code when set, and empty when unset or for the unallocated row', () => {
    const csv = financeLedgerToCsv(
      [cou(UNIT_A, 'Set unit'), cou(UNIT_B, 'Unset unit'), cou(null, 'Unallocated')],
      { ...meta, financeCodes: new Map([[UNIT_A, '4410']]) },
    )
    expect(csv).toContain('Set unit,apac,anthropic,2026-11,10.00,false,settled,,4410\n')
    expect(csv).toContain('Unset unit,apac,anthropic,2026-11,10.00,false,settled,,\n')
    expect(csv).toContain('Unallocated,apac,anthropic,2026-11,10.00,false,settled,,\n')
  })

  it('writes an OpenAI amount with no price as unknown, and a part-priced one as at least', () => {
    const csv = financeLedgerToCsv(
      [{ ...cou(UNIT_A, 'A'), openaiUsd: null, openaiComplete: false }, { ...cou(UNIT_B, 'B'), openaiUsd: 4, openaiComplete: false }],
      { ...meta },
    )
    expect(csv).toContain('A,apac,openai,2026-11,unknown,false,unknown,,\n')
    expect(csv).toContain('B,apac,openai,2026-11,4.00,false,at-least,,\n')
  })

  it('prints empty for every unit when no codes are supplied', () => {
    const csv = financeLedgerToCsv([cou(UNIT_A, 'Set unit')], { ...meta })
    expect(csv).toContain('Set unit,apac,anthropic,2026-11,10.00,false,settled,,\n')
  })

  it('escapes a code with a comma or quote, and defuses a leading formula character', () => {
    const csv = financeLedgerToCsv(
      [cou(UNIT_A, 'A'), cou(UNIT_B, 'B')],
      { ...meta, financeCodes: new Map([[UNIT_A, '44,"10"'], [UNIT_B, '=SUM(A1)']]) },
    )
    expect(csv).toContain('A,apac,anthropic,2026-11,10.00,false,settled,,"44,""10"""\n')
    expect(csv).toContain("B,apac,anthropic,2026-11,10.00,false,settled,,'=SUM(A1)\n")
  })
})
