// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, onErrorCaptured, ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import MicrosoftPage from '../../../app/pages/finops/microsoft.vue'
import OldPage from '../../../app/pages/reporting/microsoft.vue'
import type { MicrosoftCreditsBody, MicrosoftPageBody } from '../../../shared/reports/microsoft-page'
import { creditDays, creditsBody, dayAfter, pageBody, seatRow } from '../m365/microsoft-page-fixture'

const PAGE = '/api/v1/m365/microsoft'
const CREDITS = '/api/v1/m365/microsoft/credits'

type Reply = { body: unknown } | { code: number } | 'pending'
let replies: Record<string, Reply>
let finops: boolean
let features: string[]
const refreshed: string[] = []

beforeEach(() => {
  replies = { [PAGE]: { body: pageBody() }, [CREDITS]: { body: creditsBody() } }
  finops = true
  features = ['m365-copilot']
  refreshed.length = 0
  const caps = () => ({ data: ref({ features }), error: ref(null), status: ref('success'), refresh: async () => {} })
  vi.stubGlobal('definePageMeta', () => undefined)
  vi.stubGlobal('useHead', () => undefined)
  vi.stubGlobal('createError', (e: { statusCode: number }) => Object.assign(new Error('page error'), e))
  vi.stubGlobal('useSession', () => ({ session: ref({ finops }) }))
  vi.stubGlobal('useFetch', async () => caps())
  vi.stubGlobal('useLazyFetch', (url: string) => {
    if (url === '/api/v1/me/capabilities') return caps()
    const r = replies[url]!
    return {
      data: ref(typeof r === 'object' && 'body' in r ? r.body : null),
      error: ref(typeof r === 'object' && 'code' in r ? { statusCode: r.code } : null),
      status: ref(r === 'pending' ? 'pending' : 'body' in r ? 'success' : 'error'),
      refresh: async () => {
        refreshed.push(url)
      },
    }
  })
})
afterEach(() => vi.unstubAllGlobals())

const NuxtLink = { props: ['to'], template: '<a :href="to"><slot /></a>' }

async function open(over: { page?: Partial<MicrosoftPageBody>; credits?: Partial<MicrosoftCreditsBody> } = {}) {
  if (over.page) replies[PAGE] = { body: pageBody(over.page) }
  if (over.credits) replies[CREDITS] = { body: creditsBody(over.credits) }
  let error: { statusCode?: number } | null = null
  const Parent = defineComponent({
    components: { MicrosoftPage },
    setup() {
      onErrorCaptured((e) => {
        error = e
        return false
      })
    },
    template: '<Suspense><MicrosoftPage /></Suspense>',
  })
  const w = mount(Parent, { global: { stubs: { NuxtLink } } })
  await flushPromises()
  refreshed.length = 0
  return { w, get: (id: string) => w.get(`[data-testid="${id}"]`), has: (id: string) => w.find(`[data-testid="${id}"]`).exists(), text: () => w.text().replace(/\s+/g, ' '), error: () => error }
}

const cells = (row: { findAll: (s: string) => { text: () => string }[] }) => row.findAll('th, td').map((c) => c.text())

describe('the Microsoft page, as a whole', () => {
  it('stresses the idle seats inside the headline and keeps the sentence whole', async () => {
    const { get } = await open()
    expect(get('microsoft-headline').text()).toBe(pageBody().headline)
    expect(get('microsoft-headline').get('strong').text()).toBe(pageBody().headlineStrong)
  })

  it('shows the headline plain when no part of it is to be stressed', async () => {
    const { get } = await open({ page: { headline: 'Copilot seats have not been read yet.', headlineStrong: null } })
    expect(get('microsoft-headline').text()).toBe('Copilot seats have not been read yet.')
    expect(get('microsoft-headline').find('strong').exists()).toBe(false)
  })

  it('gives a FinOps viewer the FinOps heading, and anyone else a way back to Reporting', async () => {
    expect((await open()).has('microsoft-back')).toBe(false)
    finops = false
    const other = await open()
    expect(other.get('microsoft-back').attributes('href')).toBe('/reporting')
    expect(other.has('microsoft-download-idle')).toBe(true)
    expect(other.has('microsoft-download-limits')).toBe(true)
    expect(other.has('microsoft-export')).toBe(true)
  })

  it('is not found while Microsoft 365 is not offered', async () => {
    features = []
    const { error, has } = await open()
    expect(error()?.statusCode).toBe(404)
    expect(has('microsoft-page')).toBe(false)
  })

  it('says who can open it on a 403, and shows no figure', async () => {
    replies = { [PAGE]: { code: 403 }, [CREDITS]: { code: 403 } }
    const { get, has } = await open()
    expect(get('microsoft-no-access').text()).toContain('Admins, region admins and people with finance or FinOps report access')
    expect(has('microsoft-export')).toBe(false)
    expect(has('microsoft-seats')).toBe(false)
  })

  it('says it is not connected and nothing else', async () => {
    const { get, has } = await open({ page: { connected: false, headline: 'Microsoft 365 is not connected, so there is nothing to show here yet.', headlineStrong: null, seats: null } })
    expect(get('microsoft-not-connected').text()).toContain('is not connected')
    expect(has('microsoft-seats')).toBe(false)
    expect(has('microsoft-export')).toBe(false)
  })

  it('shows the seats while the credits are still being read, and when they fail', async () => {
    replies[CREDITS] = 'pending'
    const waiting = await open()
    expect(waiting.has('microsoft-credits-loading')).toBe(true)
    expect(waiting.has('microsoft-seat-table')).toBe(true)
    replies[CREDITS] = { code: 500 }
    const broken = await open()
    expect(broken.get('microsoft-credits-error').attributes('role')).toBe('alert')
    expect(broken.has('microsoft-seat-table')).toBe(true)
    await broken.get('microsoft-credits-error').get('button').trigger('click')
    await flushPromises()
    expect(refreshed).toEqual([CREDITS])
  })

  it('offers to read again when the page itself fails', async () => {
    replies[PAGE] = { code: 500 }
    const { get } = await open()
    await get('microsoft-error').get('button').trigger('click')
    await flushPromises()
    expect(refreshed).toEqual([PAGE])
  })

  it('claims no hours saved and holds no em dash', async () => {
    const { text } = await open()
    expect(text()).toContain('TokenScope does not estimate hours saved')
    expect(text()).not.toContain('\u2014')
  })
})

describe('seats by Business Unit', () => {
  it('opens a unit to its sub-units, whose figures add up to it, and closes it again', async () => {
    const { w, get, has } = await open()
    const button = get('microsoft-seat-row-data').get('button')
    expect(button.attributes('aria-expanded')).toBe('false')
    await button.trigger('click')
    expect(button.attributes('aria-expanded')).toBe('true')
    const num = (key: string, col: number) => Number(cells(get(`microsoft-seat-row-${key}`))[col]!.replace(/[$,]/g, ''))
    for (const col of [2, 4, 5]) expect(num('analytics', col) + num('direct:data', col)).toBe(num('data', col))
    expect(get('microsoft-seat-row-analytics').attributes('data-depth')).toBe('1')
    await get('microsoft-seat-row-analytics').get('button').trigger('click')
    expect(get('microsoft-seat-row-reporting').attributes('data-depth')).toBe('2')
    await button.trigger('click')
    expect(has('microsoft-seat-row-reporting')).toBe(false)
    expect(w.findAll('[data-testid="microsoft-seat-table"] tbody tr')).toHaveLength(4)
  })

  it('gives no button to a unit with nothing under it, a default unit or people in no unit', async () => {
    const { get } = await open()
    for (const key of ['cloud', 'apac', 'none']) expect(get(`microsoft-seat-row-${key}`).find('button').exists()).toBe(false)
  })

  it('ends with the whole company', async () => {
    const { get } = await open()
    expect(cells(get('microsoft-seat-total'))).toEqual(['Whole company', '', '600', '418 (70%)', '182', '$5,460'])
  })

  it('puts no count on the idle seats file, because the file reads the live directory', async () => {
    const { get } = await open()
    expect(get('microsoft-download-idle').text()).toBe('Download the idle seats')
  })

  it('says the day the seats were counted when it is not the day the usage report runs to', async () => {
    const seats = pageBody().seats!
    const late = await open({ page: { seats: { ...seats, licencesReadAt: '2026-12-03T23:30:00Z' } } })
    expect(late.get('microsoft-seat-cost').text()).toContain('Seats counted on 3 Dec 2026. Use in the 28 days to 12 Dec 2026.')
    expect(late.has('microsoft-seats-stale')).toBe(false)
    const same = await open({ page: { seats: { ...seats, licencesReadAt: '2026-12-12T02:00:00Z' } } })
    expect(same.has('microsoft-seats-counted')).toBe(false)
  })

  it('says these are the last good figures when Microsoft changed its usage report', async () => {
    const { get } = await open({ page: { seats: { ...pageBody().seats!, stale: true } } })
    expect(get('microsoft-seats-stale').text()).toContain('these are the last good figures')
  })

  it('reads as unknown, never zero, when the tenant hides names, and offers no list of names', async () => {
    const seats = pageBody().seats!
    const { get, has } = await open({
      page: { seats: { ...seats, namesHidden: true, idleIsEstimate: true, rows: [seatRow('cloud', 'unit', 'Cloud Platforms', 600, null)] } },
    })
    expect(cells(get('microsoft-seat-row-cloud')).slice(2)).toEqual(['600', 'Not known', 'Not known', 'Not known'])
    expect(cells(get('microsoft-seat-total'))[0]).toBe('Whole company (estimate)')
    expect(get('microsoft-names-hidden').text()).toContain('company estimate')
    expect(has('microsoft-download-idle')).toBe(false)
    expect(has('microsoft-export')).toBe(true)
  })

  it('says the last report was empty when nobody can be called idle', async () => {
    const seats = pageBody().seats!
    const { get, has } = await open({
      page: { seats: { ...seats, active: null, idle: null, idleMonthlyUsd: null, reportRefreshDate: null, rows: [seatRow('cloud', 'unit', 'Cloud Platforms', 600, null)] } },
    })
    expect(get('microsoft-idle-unknown').text()).toContain("Microsoft's last usage report was empty")
    expect(cells(get('microsoft-seat-total')).slice(2)).toEqual(['600', 'Not known', 'Not known', 'Not known'])
    expect(get('microsoft-seat-cost').text()).not.toContain('Idle cost')
    expect(has('microsoft-download-idle')).toBe(false)
  })

  it('shows no dollars without a seat price, and says where one is set', async () => {
    const seats = pageBody().seats!
    const { get, has } = await open({
      page: { seats: { ...seats, usdPerSeat: null, idleMonthlyUsd: null, rows: seats.rows.map((r) => ({ ...r, idleMonthlyUsd: null })) } },
    })
    expect(cells(get('microsoft-seat-row-cloud'))[5]).toBe('No price')
    expect(get('microsoft-seat-cost').text()).toContain('No seat price for December 2026')
    expect(get('microsoft-seats').text()).not.toMatch(/\$\d/)
    expect(has('microsoft-seat-price')).toBe(false)
  })

  it('tells seats not read yet from a company with none', async () => {
    const unread = await open({ page: { seats: null } })
    expect(unread.has('microsoft-seats-unread')).toBe(true)
    expect(unread.has('microsoft-across-none')).toBe(true)
    const none = await open({ page: { seats: { ...pageBody().seats!, total: 0, active: 0, idle: 0, idleMonthlyUsd: 0, rows: [] } } })
    expect(none.get('microsoft-seats-none').text()).toBe('Nobody holds a Copilot seat. Seats counted on 15 Dec 2026.')
    expect(none.has('microsoft-download-idle')).toBe(false)
  })
})

describe('seats over time', () => {
  const history = (values: (number | null | undefined)[]) => ({
    since: '2026-12-01',
    days: values.flatMap((idle, i) => (idle === undefined ? [] : [{ day: dayAfter('2026-12-01', i), seats: 600, active: idle === null ? null : 600 - idle, idle }])),
  })

  it('runs the lines across three missing days and breaks them for longer', async () => {
    const short = await open({ page: { seatHistory: history([200, 199, undefined, undefined, undefined, 198, 197]) } })
    expect(short.w.findAll('[data-testid="microsoft-history-idle"]')).toHaveLength(1)
    const long = await open({ page: { seatHistory: history([200, 199, undefined, undefined, undefined, undefined, 198, 197]) } })
    expect(long.w.findAll('[data-testid="microsoft-history-idle"]')).toHaveLength(2)
    expect(long.w.findAll('[data-testid="microsoft-history-active"]')).toHaveLength(2)
  })

  it('draws a day alone between two breaks as a dot, so it is not lost', async () => {
    const gap = [undefined, undefined, undefined, undefined]
    const { w } = await open({ page: { seatHistory: history([200, 199, ...gap, 150, ...gap, 198, 197]) } })
    expect(w.findAll('[data-testid="microsoft-history-idle-dot"]')).toHaveLength(1)
  })

  it('says there is no line yet on the first day, and nothing at all before it', async () => {
    const one = await open({ page: { seatHistory: history([182]) } })
    expect(one.has('microsoft-history-idle')).toBe(false)
    expect(one.has('microsoft-history-idle-dot')).toBe(true)
    expect(one.get('microsoft-history-note').text()).toContain('there is no line yet')
    const none = await open({ page: { seatHistory: { since: null, days: [] } } })
    expect(none.has('microsoft-history-none')).toBe(true)
    expect(none.has('microsoft-history-chart')).toBe(false)
  })

  it('says use is not known when Microsoft never gave it, and draws no zero', async () => {
    const { get, has } = await open({ page: { seatHistory: history([null, null]) } })
    expect(get('microsoft-history-unknown').text()).toContain('600 on 2 Dec 2026')
    expect(has('microsoft-history-chart')).toBe(false)
  })

  it('names the last day use was known when later days have none', async () => {
    const { get } = await open({ page: { seatHistory: history([200, 199, null, null]) } })
    expect(get('microsoft-history-stale').text()).toContain('2 Dec 2026')
  })

  it('offers every day as a table', async () => {
    const { get } = await open({ page: { seatHistory: history([200, null]) } })
    await get('microsoft-seat-history').get('[data-testid="chart-view-table"]').trigger('click')
    expect(get('microsoft-history-table').findAll('tbody tr').map(cells)).toEqual([
      ['1 Dec 2026', '600', '400', '200'],
      ['2 Dec 2026', '600', 'Not known', 'Not known'],
    ])
  })
})

describe('credits', () => {
  it('shows the month to its last reported day, in dollars marked estimated', async () => {
    const { get } = await open()
    const total = get('microsoft-credits-total').text().replace(/\s+/g, ' ')
    expect(total).toContain('1.2M credits in December 2026, to 14 Dec')
    expect(total).toContain('$12,000 estimated')
  })

  it('never shows a zero for a month Microsoft has not reported', async () => {
    const { get } = await open({ credits: { month: '2027-01', asOf: null, total: 0, usd: null, services: [] } })
    expect(get('microsoft-credits-total').text()).toBe('Microsoft has reported no credits for January 2027 yet.')
    expect(get('microsoft-services').text()).toContain('No credits by service for January 2027 yet.')
  })

  it('says how many days of the month are missing, and leaves dollars out without a price', async () => {
    const { get } = await open({ credits: { missingDays: 1, usd: null, usdPerCredit: null } })
    expect(get('microsoft-credits-missing').text()).toBe('1 day of the month has no figure from Microsoft, so the real total may be higher.')
    expect(get('microsoft-credits-no-price').text()).toContain('No credit price for December 2026')
    expect(get('microsoft-credits-total').text()).not.toContain('$')
  })

  it('names every service, known or not, with its share', async () => {
    const services = Array.from({ length: 9 }, (_, i) => ({ serviceId: `s${i}`, name: `Service ${i}`, credits: i === 8 ? 1 : 1000 }))
    const { get } = await open({ credits: { services } })
    const items = get('microsoft-services').findAll('li').map((l) => l.text())
    expect(items).toHaveLength(9)
    expect(items[0]).toBe('Service 0 12%')
    expect(items[8]).toBe('Service 8 <1%')
  })

  it('draws a missing day as a gap said in words, a settling day hatched, and a real zero as a bar', async () => {
    const days = creditDays().map((d, i) => (i === 5 ? { ...d, credits: null } : i === 6 ? { ...d, credits: 0 } : d))
    const { w, get } = await open({ credits: { days } })
    expect(w.findAll('[data-testid="microsoft-day-gap"]')).toHaveLength(1)
    expect(w.findAll('[data-testid="microsoft-day-settling"]')).toHaveLength(2)
    expect(w.findAll('[data-testid="microsoft-day"]')).toHaveLength(53)
    expect(get('microsoft-days-key').text()).toContain('no figure for 1 of these 56 days (25 Oct)')
    expect(get('microsoft-days-key').text()).toContain('Still settling')
    await get('microsoft-credits').get('[data-testid="chart-view-table"]').trigger('click')
    const rows = get('microsoft-days-table').findAll('tbody tr').map(cells)
    expect(rows[5]).toEqual(['25 Oct 2026', 'No figure from Microsoft', ''])
    expect(rows[6]![1]).toBe('0 credits')
    expect(rows[14]![2]).toBe('Copilot champions launch')
    expect(rows[55]![2]).toBe('still settling')
  })

  it('lists every note by number beside its line, two on one day together', async () => {
    const markers = [
      { day: '2026-11-03', title: 'Copilot champions launch' },
      { day: '2026-11-03', title: 'Price change' },
      { day: '2026-11-04', title: 'New model' },
    ]
    const { w, get, has } = await open({ credits: { markers } })
    expect(get('microsoft-markers').findAll('li').map((l) => l.text().replace(/\s+/g, ' '))).toEqual(['1Copilot champions launch; Price change, 3 Nov', '2New model, 4 Nov'])
    expect(w.findAll('[data-testid="microsoft-marker"]')).toHaveLength(2)
    expect((await open({ credits: { markers: [] } })).has('microsoft-markers')).toBe(false)
    expect(has('microsoft-markers')).toBe(true)
  })

  it('says since when for a new connection, and draws no chart without a single figure', async () => {
    expect((await open({ credits: { days: creditDays(9), markers: [] } })).get('microsoft-credits').text()).toContain('Per day, since 20 Oct')
    const none = await open({ credits: { days: creditDays(3).map((d) => ({ ...d, credits: null })) } })
    expect(none.has('microsoft-days')).toBe(false)
    expect(none.get('microsoft-days-none').text()).toContain('no figure for any of these days')
    expect((await open({ credits: { days: [] } })).get('microsoft-days-none').text()).toBe('No day has been read from Microsoft yet.')
  })
})

describe('credits by job function', () => {
  it('shows every group however small, names the directory field and says the data is a preview', async () => {
    const { get, w } = await open()
    const text = get('microsoft-job-functions').text().replace(/\s+/g, ' ')
    expect(text).toContain('a preview, not yet seen on a real tenant')
    expect(text).toContain('the directory field "Job title"')
    expect(w.findAll('[data-testid="microsoft-job-function-row"]').at(-1)!.text().replace(/\s+/g, ' ')).toBe('No job function 1 person<1 credits each')
  })

  it('shows ten rows first, then all of them', async () => {
    const rows = Array.from({ length: 13 }, (_, i) => ({ key: `jf:${i}`, label: `Job ${i}`, people: 1, credits: 10, perPerson: 10 }))
    const { get, w } = await open({ credits: { jobFunctions: { fieldLabel: 'Job title', built: true, asOf: '2026-12-14', missingDays: 0, rows } } })
    expect(w.findAll('[data-testid="microsoft-job-function-row"]')).toHaveLength(10)
    expect(get('microsoft-job-functions-more').text()).toBe('Show all 13 job functions')
    await get('microsoft-job-functions-more').trigger('click')
    expect(w.findAll('[data-testid="microsoft-job-function-row"]')).toHaveLength(13)
  })

  it('tells job functions not read from nobody having used a credit', async () => {
    const unread = await open({ credits: { jobFunctions: { fieldLabel: 'Department', built: false, asOf: null, missingDays: 0, rows: [] } } })
    expect(unread.get('microsoft-job-functions-unread').text()).toContain('(the field "Department") have not been read')
    const nobody = await open({ credits: { jobFunctions: { fieldLabel: 'Department', built: true, asOf: '2026-12-14', missingDays: 0, rows: [] } } })
    expect(nobody.has('microsoft-job-functions-none')).toBe(true)
  })
})

describe('projects and people', () => {
  it('says how many days have no credits per person, by project and by job function, and nothing when none is missing', async () => {
    const none = await open()
    expect(none.has('microsoft-projects-missing')).toBe(false)
    expect(none.has('microsoft-job-functions-missing')).toBe(false)
    const some = await open({ page: { credits: { ...pageBody().credits, missingDays: 6 } }, credits: { jobFunctions: { ...creditsBody().jobFunctions, missingDays: 6 } } })
    for (const id of ['microsoft-projects-missing', 'microsoft-job-functions-missing']) {
      expect(some.get(id).text()).toBe('6 days of the month have no credits per person from Microsoft, so the real figures may be higher.')
    }
  })

  it('says to which day the credits per person run, each part by its own answer', async () => {
    const { get } = await open({ page: { credits: { ...pageBody().credits, asOf: '2026-12-09' } }, credits: { jobFunctions: { ...creditsBody().jobFunctions, asOf: '2026-12-10' } } })
    expect(get('microsoft-projects-total').text()).toContain('1.1M credits in December 2026, to 9 Dec.')
    expect(get('microsoft-job-functions').text()).toContain('Credits each in December 2026, to 10 Dec.')
  })

  it('reads as not known, never zero, while the company total shows but Microsoft gave no credits per person', async () => {
    const { get, has } = await open({ page: { credits: { asOf: null, missingDays: 14, credits: null, usdPerCredit: 0.01, usd: null } } })
    expect(get('microsoft-credits-total').text()).toContain('1.2M')
    expect(get('microsoft-projects-unknown').text()).toContain('Not known')
    expect(get('microsoft-projects').text()).not.toMatch(/\$|\b0\b/)
    expect(has('microsoft-credits-assigned')).toBe(false)
  })

  it('shows credits by how they reached a project, with the price used', async () => {
    const { get } = await open()
    expect(get('microsoft-credits-assigned').text()).toContain('480K · $4,800')
    expect(get('microsoft-credit-price').text()).toContain('at your credit price, $0.01.')
    const free = await open({ page: { credits: { ...pageBody().credits, usd: null, usdPerCredit: null } } })
    expect(free.get('microsoft-projects').text()).not.toContain('$')
    expect(free.get('microsoft-credit-price').text()).toContain('No credit price for December 2026')
  })

  it('says when limits could not be read, when some were left out, and offers the list only when it has people', async () => {
    expect((await open()).get('microsoft-download-limits').text()).toBe('Download the 22 people')
    expect((await open({ page: { limits: null } })).has('microsoft-limits-unreadable')).toBe(true)
    const partial = await open({ page: { limits: { asOf: '2026-12-14', partial: true, atOrOver: 1, onProjectWithBudgetLeft: 0, notCountedMixed: 1 } } })
    const text = partial.get('microsoft-limits').text().replace(/\s+/g, ' ')
    expect(text).toContain('1 person at their limit')
    expect(text).toContain('1 more person is under more than one limit and not counted.')
    expect(text).toContain('the count may be low')
    expect(partial.has('microsoft-download-limits')).toBe(false)
  })

  it('shows idle seats of Claude Code users as unknown when Microsoft hides names', async () => {
    const seats = { ...pageBody().seats!, namesHidden: true }
    const { get, has } = await open({ page: { seats, acrossTools: { seatHoldersUsingClaudeCode: 142, idleInCopilot: null, idleMonthlyUsd: null } } })
    expect(get('microsoft-across-idle-unknown').text()).toContain('Microsoft hides names here')
    expect(has('microsoft-across-idle')).toBe(false)
    expect(get('microsoft-across').text()).not.toContain('look at their seats first')
  })

  it('asks to look at nobody when none of them is idle', async () => {
    const { get } = await open({ page: { acrossTools: { seatHoldersUsingClaudeCode: 1, idleInCopilot: 0, idleMonthlyUsd: 0 } } })
    const text = get('microsoft-across').text().replace(/\s+/g, ' ')
    expect(text).toContain('1 person has a Copilot seat')
    expect(text).not.toContain('look at their seats first')
    expect(text).not.toContain('$0')
  })
})

describe('the old address', () => {
  it('/reporting/microsoft redirects to the one Microsoft page', async () => {
    const navigateTo = vi.fn(async () => undefined)
    vi.stubGlobal('navigateTo', navigateTo)
    mount(defineComponent({ components: { OldPage }, template: '<Suspense><OldPage /></Suspense>' }))
    await flushPromises()
    expect(navigateTo).toHaveBeenCalledWith('/finops/microsoft', { redirectCode: 302, replace: true })
  })
})
