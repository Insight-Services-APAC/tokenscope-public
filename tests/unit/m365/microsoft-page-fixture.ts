import type { MicrosoftCreditDay, MicrosoftCreditsBody, MicrosoftPageBody, MicrosoftSeatRow, MicrosoftSeatRowKind } from '../../../shared/reports/microsoft-page'

const SEAT_USD = 30

const idleUsd = (idle: number | null) => (idle === null ? null : idle * SEAT_USD)

export function seatRow(key: string, kind: MicrosoftSeatRowKind, name: string, seats: number, idle: number | null, children: MicrosoftSeatRow[] = []): MicrosoftSeatRow {
  return { key, kind, name, seats, idle, active: idle === null ? null : seats - idle, idleMonthlyUsd: idleUsd(idle), children }
}

export function dayAfter(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)
}

export function pageBody(over: Partial<MicrosoftPageBody> = {}): MicrosoftPageBody {
  const strong = '182 Copilot seats nobody used in 28 days: $5,460 a month'
  return {
    connected: true,
    month: '2026-12',
    headline: `The company pays for ${strong}. 37 people are at their Microsoft limit by TokenScope's count, and 22 of them are on projects with budget left.`,
    headlineStrong: strong,
    seats: {
      total: 600,
      active: 418,
      idle: 182,
      idleIsEstimate: false,
      namesHidden: false,
      usdPerSeat: SEAT_USD,
      idleMonthlyUsd: 5460,
      reportRefreshDate: '2026-12-12',
      licencesReadAt: '2026-12-15T02:10:00Z',
      stale: false,
      rows: [
        seatRow('cloud', 'unit', 'Cloud Platforms', 310, 92),
        seatRow('data', 'unit', 'Data and AI', 218, 65, [
          seatRow('analytics', 'unit', 'Analytics Engineering', 118, 35, [
            seatRow('reporting', 'unit', 'Reporting', 80, 25),
            seatRow('direct:analytics', 'direct', 'Directly in Analytics Engineering', 38, 10),
          ]),
          seatRow('direct:data', 'direct', 'Directly in Data and AI', 100, 30),
        ]),
        seatRow('apac', 'default', 'APAC, APAC', 60, 15),
        seatRow('none', 'none', 'Not in TokenScope yet', 12, 10),
      ],
    },
    seatHistory: {
      since: '2026-11-17',
      days: Array.from({ length: 28 }, (_, i) => ({ day: dayAfter('2026-11-17', i), seats: 600, active: 396 + Math.round(i * 0.8), idle: 204 - Math.round(i * 0.8) })),
    },
    credits: {
      asOf: '2026-12-14',
      missingDays: 0,
      credits: { assigned: 480_000, tagged: 270_000, none: 350_000, total: 1_100_000 },
      usdPerCredit: 0.01,
      usd: { assigned: 4800, tagged: 2700, none: 3500, total: 11_000 },
    },
    limits: { asOf: '2026-12-14', partial: false, atOrOver: 37, onProjectWithBudgetLeft: 22, notCountedMixed: 0 },
    acrossTools: { seatHoldersUsingClaudeCode: 142, idleInCopilot: 31, idleMonthlyUsd: 930 },
    ...over,
  }
}

const WEEK = [66_000, 68_000, 69_000, 67_000, 66_500, 15_000, 16_000]

export function creditDays(n = 56): MicrosoftCreditDay[] {
  return Array.from({ length: n }, (_, i) => ({ day: dayAfter('2026-10-20', i), credits: Math.round(WEEK[i % 7]! * (1 + i / 80)), settling: i >= n - 2 }))
}

export function creditsBody(over: Partial<MicrosoftCreditsBody> = {}): MicrosoftCreditsBody {
  return {
    connected: true,
    month: '2026-12',
    asOf: '2026-12-14',
    total: 1_200_000,
    usd: 12_000,
    usdPerCredit: 0.01,
    missingDays: 0,
    services: [
      { serviceId: 'cowork', name: 'Cowork', credits: 732_000 },
      { serviceId: 'copilotChat', name: 'Copilot Chat', credits: 264_000 },
      { serviceId: 'workIQ', name: 'Work IQ', credits: 132_000 },
      { serviceId: 'copilotStudio', name: 'Copilot Studio', credits: 72_000 },
    ],
    days: creditDays(),
    markers: [{ day: '2026-11-03', title: 'Copilot champions launch' }],
    jobFunctions: {
      fieldLabel: 'Job title',
      built: true,
      asOf: '2026-12-14',
      missingDays: 0,
      rows: [
        { key: 'jf:Finance', label: 'Finance', people: 24, credits: 100_800, perPerson: 4200 },
        { key: 'jf:Legal', label: 'Legal', people: 6, credits: 21_600, perPerson: 3600 },
        { key: 'jf:Sales', label: 'Sales', people: 61, credits: 176_900, perPerson: 2900 },
        { key: '__no_job_function', label: 'No job function', people: 1, credits: 0.4, perPerson: 0.4 },
      ],
    },
    ...over,
  }
}
