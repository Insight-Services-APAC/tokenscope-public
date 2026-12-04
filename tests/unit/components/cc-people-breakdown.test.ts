// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import CcPeopleBreakdownTable from '../../../app/components/reporting/cost-centre/CcPeopleBreakdownTable.vue'
import CcPeopleBreakdownCard from '../../../app/components/reporting/cost-centre/CcPeopleBreakdownCard.vue'
import BrokenDownBar from '../../../app/components/usage/BrokenDownBar.vue'
import type { CostCentreCard } from '../../../app/components/reporting/cost-centre/cost-centre-view-types'
import type { UnitPeopleUsage } from '#shared/reports/unit-people'

const global = {
  stubs: {
    NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
    InfoDot: { template: '<span><slot /></span>' },
  },
}

const people = (over: Partial<UnitPeopleUsage> = {}): UnitPeopleUsage => ({
  totalUsd: 48200,
  ownTagUsd: 4820,
  ownDefaultUsd: 2410,
  assignedUsd: 31330,
  notBrokenDownUsd: 9640,
  peopleWithUsage: 236,
  peopleSignedIn: 24,
  peopleNoAmount: 0,
  canAssign: false,
  ...over,
})

const FIN = '9a1e0000-0000-4000-8000-000000000001'
const SAL = '9a1e0000-0000-4000-8000-000000000002'
const OPS = '9a1e0000-0000-4000-8000-000000000003'

function card(id: string, code: string, displayName: string, peopleUsage?: UnitPeopleUsage): CostCentreCard {
  return {
    id,
    code,
    displayName,
    regionCode: 'apac',
    burnUsd: 10,
    chargeUsd: 0,
    allocationUsd: 0,
    utilisation: null,
    exhaustionDate: null,
    forecast: null,
    asOfDate: null,
    ...(peopleUsage ? { peopleUsage } : {}),
  }
}

const cards = (): CostCentreCard[] => [
  card(FIN, 'fin', 'Finance', people()),
  card(
    SAL,
    'sal',
    'Sales',
    people({
      totalUsd: 37600,
      ownTagUsd: 2000,
      ownDefaultUsd: 1000,
      assignedUsd: 0,
      notBrokenDownUsd: 34600,
      peopleWithUsage: 1140,
      peopleSignedIn: 31,
      canAssign: true,
    }),
  ),
]
const mountTable = (list: CostCentreCard[] = cards()) =>
  mount(CcPeopleBreakdownTable, { global, props: { cards: list, periodLabel: '2026-10' } })
const text = (w: { text(): string }) => w.text().replace(/\s+/g, ' ')

describe('CcPeopleBreakdownTable: the list', () => {
  it('one row per Business Unit: its people\'s usage, the bar, and signed in of people with usage', () => {
    const w = mountTable()
    const fin = w.find('[data-testid="cc-people-row-fin"]')
    expect(text(fin)).toContain('Finance')
    expect(text(fin)).toContain('$48,200.00')
    expect(text(w.find('[data-testid="cc-people-signed-in-fin"]'))).toContain('24 of 236')
    expect(text(w.find('[data-testid="cc-people-signed-in-sal"]'))).toContain('31 of 1,140')
    const heads = w.findAll('thead th').map((h) => h.text())
    expect(heads).toEqual(['Business Unit', '2026-10', 'Broken down by', 'People signed in'])
  })

  it('ranks by the figure it shows, largest first', () => {
    const w = mountTable([cards()[1]!, cards()[0]!])
    expect(w.findAll('[data-testid^="cc-people-row-"]').map((r) => r.attributes('data-testid'))).toEqual([
      'cc-people-row-fin',
      'cc-people-row-sal',
    ])
  })

  it('each bar is the four parts as shares of that unit\'s own total, with one legend for the table', () => {
    const w = mountTable()
    const fin = w.find('[data-testid="cc-people-row-fin"]')
    const width = (key: string) => fin.find(`[data-segment="${key}"]`).attributes('style') ?? ''
    expect(width('own-tag')).toContain('width: 10%')
    expect(width('own-default')).toContain('width: 5%')
    expect(width('assigned')).toContain('width: 65%')
    expect(width('not-broken-down')).toContain('width: 20%')
    expect(w.find('[data-testid="cc-people-row-sal"] [data-segment="assigned"]').exists()).toBe(false)
    expect(fin.find('[data-legend]').exists()).toBe(false)
    expect(w.findAll('[data-testid="cc-people-legend"] [data-legend]').map((l) => l.text())).toEqual([
      'Tagged by the person',
      'Their default',
      'Assigned by a manager',
      'Not broken down yet',
    ])
  })

  it('the shared legend draws "not broken down yet" with the bar\'s own hatch', () => {
    const w = mountTable()
    const swatch = w.find('[data-testid="cc-people-legend"] [data-legend="not-broken-down"] span').attributes('style')
    const bar = mount(BrokenDownBar, {
      props: {
        segments: [{ key: 'x', label: 'Not broken down yet', usd: 1, colour: 'hatch' }],
        total: 1,
        label: 'x',
      },
    })
    const drawn = bar.find('[data-segment="x"]').attributes('style') ?? ''
    const gradient = (style: string | undefined) => /repeating-linear-gradient\(.*\)/.exec(style ?? '')?.[0]
    expect(gradient(swatch)).toBeTruthy()
    expect(gradient(swatch)).toBe(gradient(drawn))
  })

  it('the headline counts own tag and own default only, across the units shown', () => {
    expect(text(mountTable().find('[data-testid="cc-people-tagged-headline"]'))).toContain(
      '12% tagged by the people who did the work.',
    )
  })

  it('the headline does not move when an assignment places what nobody had claimed', () => {
    const before = mountTable()
    const assignedSales = cards()
    assignedSales[1]!.peopleUsage = { ...assignedSales[1]!.peopleUsage!, assignedUsd: 34600, notBrokenDownUsd: 0 }
    const after = mountTable(assignedSales)
    const headline = (w: ReturnType<typeof mountTable>) =>
      text(w.find('[data-testid="cc-people-tagged-headline"]')).split(' ')[0]
    expect(headline(after)).toBe(headline(before))
    expect(headline(after)).toBe('12%')
  })

  it('says assigned usage is not counted as tagged, and that this is not the burn below', () => {
    const w = mountTable()
    expect(text(w.find('[data-testid="cc-people-tagged-headline"]'))).toContain(
      'Usage a manager assigned is not counted as tagged.',
    )
    expect(text(w.find('[data-testid="cc-people-breakdown-what"]'))).toContain('The two are never added.')
  })

  it('"nobody has claimed": largest first, with the link only where the viewer may assign', () => {
    const w = mountTable()
    const lines = w.findAll('[data-testid^="cc-people-unclaimed-"]').map((l) => l.attributes('data-testid'))
    expect(lines).toEqual(['cc-people-unclaimed-sal', 'cc-people-unclaimed-fin'])
    expect(text(w.find('[data-testid="cc-people-unclaimed-sal"]'))).toBe(
      'Sales: $34,600.00 nobody has claimed. Put Sales people on a budget',
    )
    expect(w.find('[data-testid="cc-people-assign-sal"]').attributes('href')).toBe(
      `/assignments?assign=1&unit=${SAL}`,
    )
    expect(text(w.find('[data-testid="cc-people-unclaimed-fin"]'))).toBe('Finance: $9,640.00 nobody has claimed.')
    expect(w.find('[data-testid="cc-people-assign-fin"]').exists()).toBe(false)
  })

  it('a unit with nothing unclaimed gets no line; more than three are counted, not listed', () => {
    const many = ['a', 'b', 'c', 'd', 'e'].map((code, i) =>
      card(`9a1e0000-0000-4000-8000-00000000010${i}`, code, `Unit ${code}`, people({ notBrokenDownUsd: 100 - i, canAssign: true })),
    )
    many.push(card(OPS, 'ops', 'Operations', people({ assignedUsd: 40970, notBrokenDownUsd: 0 })))
    const w = mountTable(many)
    expect(w.findAll('[data-testid^="cc-people-unclaimed-"]').map((l) => l.attributes('data-testid'))).toEqual([
      'cc-people-unclaimed-a',
      'cc-people-unclaimed-b',
      'cc-people-unclaimed-c',
      'cc-people-unclaimed-more',
    ])
    expect(text(w.find('[data-testid="cc-people-unclaimed-more"]'))).toBe(
      '2 more Business Units have usage nobody has claimed. Open one to see it.',
    )
    expect(w.find('[data-testid="cc-people-unclaimed-ops"]').exists()).toBe(false)
  })

  it('nobody signed in reads "0 of N", never a blank', () => {
    const w = mountTable([card(FIN, 'fin', 'Finance', people({ peopleSignedIn: 0 }))])
    expect(text(w.find('[data-testid="cc-people-signed-in-fin"]'))).toContain('0 of 236')
  })

  it('a unit whose people have no usage says so: no bar, no "0 of 0", and no share claimed', () => {
    const none = people({
      totalUsd: 0, ownTagUsd: 0, ownDefaultUsd: 0, assignedUsd: 0, notBrokenDownUsd: 0, peopleWithUsage: 0, peopleSignedIn: 0,
    })
    const w = mountTable([card(OPS, 'ops', 'Operations', none)])
    const row = w.find('[data-testid="cc-people-row-ops"]')
    expect(row.find('[data-testid="broken-down-bar"]').exists()).toBe(false)
    expect(text(row)).toContain('No usage in this period')
    expect(text(w.find('[data-testid="cc-people-signed-in-ops"]'))).toBe('Nobody with usage')
    expect(text(row)).not.toContain('0 of 0')
    expect(w.find('[data-testid="cc-people-tagged-headline"]').exists()).toBe(false)
    expect(w.find('[data-testid="cc-people-tagged-headline-none"]').exists()).toBe(true)
    expect(w.find('[data-testid^="cc-people-unclaimed-"]').exists()).toBe(false)
  })

  it('people whose usage has no dollar amount are said in words, with or without a bar', () => {
    const noPrice = people({
      totalUsd: 0, ownTagUsd: 0, ownDefaultUsd: 0, assignedUsd: 0, notBrokenDownUsd: 0, peopleWithUsage: 12, peopleSignedIn: 3, peopleNoAmount: 12,
    })
    const w = mountTable([card(OPS, 'ops', 'Operations', noPrice), card(FIN, 'fin', 'Finance', people({ peopleNoAmount: 1 }))])
    expect(text(w.find('[data-testid="cc-people-no-amount-ops"]'))).toBe('12 people have usage with no dollar amount')
    expect(w.find('[data-testid="cc-people-no-usage-ops"]').exists()).toBe(false)
    expect(text(w.find('[data-testid="cc-people-signed-in-ops"]'))).toContain('3 of 12')
    expect(text(w.find('[data-testid="cc-people-no-amount-fin"]'))).toBe('1 person has usage with no dollar amount')
    expect(w.find('[data-testid="cc-people-row-fin"] [data-testid="broken-down-bar"]').exists()).toBe(true)
  })

  it('a card the server sent no figure for is left out; with none at all nothing is drawn', () => {
    const w = mountTable([cards()[0]!, card(OPS, 'ops', 'Operations')])
    expect(w.find('[data-testid="cc-people-row-fin"]').exists()).toBe(true)
    expect(w.find('[data-testid="cc-people-row-ops"]').exists()).toBe(false)
    expect(mountTable([card(OPS, 'ops', 'Operations')]).find('[data-testid="cc-people-breakdown"]').exists()).toBe(false)
  })

  it('opening a unit emits its id', async () => {
    const w = mountTable()
    await w.find('[data-testid="cc-people-open-sal"]').trigger('click')
    expect(w.emitted('select')).toEqual([[SAL]])
  })

  it('no em dash and no "cost centre" in anything a reader sees', () => {
    const shown = text(mountTable())
    expect(shown).not.toMatch(/[–—]/)
    expect(shown.toLowerCase()).not.toContain('cost centre')
  })
})

describe('CcPeopleBreakdownCard: the unit\'s own page', () => {
  const mountCard = (p: UnitPeopleUsage = people()) =>
    mount(CcPeopleBreakdownCard, {
      global,
      props: { unit: { id: FIN, displayName: 'Finance' }, people: p, periodLabel: '2026-10' },
    })

  it('shows the total, the tagged share, signed in, and the bar with its legend and amounts', () => {
    const w = mountCard()
    expect(text(w.find('[data-testid="cc-people-card-total"]'))).toBe('$48,200.00')
    expect(text(w.find('[data-testid="cc-people-card-tagged"]'))).toBe('15%')
    expect(text(w.find('[data-testid="cc-people-card-signed-in"]'))).toContain('24 of 236')
    const legend = (key: string) => text(w.find(`[data-legend="${key}"]`))
    expect(legend('own-tag')).toBe('Tagged by the person $4,820.00')
    expect(legend('own-default')).toBe('Their default $2,410.00')
    expect(legend('assigned')).toBe('Assigned by a manager $31,330.00')
    expect(legend('not-broken-down')).toBe('Not broken down yet $9,640.00')
    expect(text(w.find('[data-testid="cc-people-card-tagged-rule"]'))).toContain(
      'Usage a manager assigned is not counted as tagged.',
    )
  })

  it('the tagged share is the same before and after an assignment', () => {
    const before = mountCard(people({ assignedUsd: 0, notBrokenDownUsd: 40970 }))
    const after = mountCard(people({ assignedUsd: 40970, notBrokenDownUsd: 0 }))
    expect(text(after.find('[data-testid="cc-people-card-tagged"]'))).toBe(
      text(before.find('[data-testid="cc-people-card-tagged"]')),
    )
  })

  it('unclaimed money: the line, and the link only where the viewer may assign', () => {
    const cannot = mountCard()
    expect(text(cannot.find('[data-testid="cc-people-card-unclaimed"]'))).toBe('Finance: $9,640.00 nobody has claimed.')
    expect(cannot.find('[data-testid="cc-people-card-assign"]').exists()).toBe(false)

    const can = mountCard(people({ canAssign: true }))
    expect(text(can.find('[data-testid="cc-people-card-unclaimed"]'))).toBe(
      'Finance: $9,640.00 nobody has claimed. Put Finance people on a budget',
    )
    expect(can.find('[data-testid="cc-people-card-assign"]').attributes('href')).toBe(
      `/assignments?assign=1&unit=${FIN}`,
    )
  })

  it('nothing assigned yet: no assigned part in the bar, and the unclaimed line stands', () => {
    const w = mountCard(people({ assignedUsd: 0, notBrokenDownUsd: 40970, canAssign: true }))
    expect(w.find('[data-segment="assigned"]').exists()).toBe(false)
    expect(w.find('[data-legend="assigned"]').exists()).toBe(false)
    expect(text(w.find('[data-testid="cc-people-card-unclaimed"]'))).toContain('$40,970.00 nobody has claimed.')
  })

  it('everything broken down: says so, and offers nothing to do', () => {
    const w = mountCard(people({ assignedUsd: 40970, notBrokenDownUsd: 0, canAssign: true }))
    expect(w.find('[data-testid="cc-people-card-unclaimed"]').exists()).toBe(false)
    expect(w.find('[data-testid="cc-people-card-assign"]').exists()).toBe(false)
    expect(text(w.find('[data-testid="cc-people-card-all-broken-down"]'))).toBe('All of this usage has been broken down.')
  })

  it('nobody signed in: "0 of N" and a plain statement, with no cause given', () => {
    const w = mountCard(people({ peopleSignedIn: 0 }))
    expect(text(w.find('[data-testid="cc-people-card-signed-in"]'))).toContain('0 of 236')
    expect(text(w.find('[data-testid="cc-people-card-nobody-signed-in"]'))).toBe(
      'None of the people with usage here have signed in yet.',
    )
    expect(mountCard().find('[data-testid="cc-people-card-nobody-signed-in"]').exists()).toBe(false)
  })

  it('a unit whose people have no usage: one sentence, no bar, no figures', () => {
    const w = mountCard(
      people({ totalUsd: 0, ownTagUsd: 0, ownDefaultUsd: 0, assignedUsd: 0, notBrokenDownUsd: 0, peopleWithUsage: 0, peopleSignedIn: 0 }),
    )
    expect(text(w.find('[data-testid="cc-people-card-no-usage"]'))).toBe('No usage from Finance people in this period.')
    expect(w.find('[data-testid="broken-down-bar"]').exists()).toBe(false)
    expect(w.find('[data-testid="cc-people-card-total"]').exists()).toBe(false)
    expect(w.find('[data-testid="cc-people-card-tagged"]').exists()).toBe(false)
  })

  it('usage with no dollar amount: the people are counted, no bar and no share are drawn', () => {
    const w = mountCard(
      people({ totalUsd: 0, ownTagUsd: 0, ownDefaultUsd: 0, assignedUsd: 0, notBrokenDownUsd: 0, peopleWithUsage: 12, peopleSignedIn: 3, peopleNoAmount: 12 }),
    )
    expect(text(w.find('[data-testid="cc-people-card-no-amount"]'))).toBe('12 people have usage with no dollar amount.')
    expect(text(w.find('[data-testid="cc-people-card-signed-in"]'))).toContain('3 of 12')
    expect(w.find('[data-testid="broken-down-bar"]').exists()).toBe(false)
    expect(w.find('[data-testid="cc-people-card-tagged"]').exists()).toBe(false)
    expect(w.find('[data-testid="cc-people-card-all-broken-down"]').exists()).toBe(false)
  })

  it('says what the figure is and that it is not the burn', () => {
    expect(text(mountCard().find('[data-testid="cc-people-card-what"]'))).toContain('the two are never added')
  })

  it('no em dash and no "cost centre" in anything a reader sees', () => {
    const shown = text(mountCard(people({ canAssign: true, peopleNoAmount: 2 })))
    expect(shown).not.toMatch(/[–—]/)
    expect(shown.toLowerCase()).not.toContain('cost centre')
  })
})
