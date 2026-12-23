import { and, eq, isNull, sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { z } from 'zod'
import type * as schema from '../../drizzle/schema'
import { rateCard, rateLine, rateRefreshHeld, rateRefreshStatus } from '../../drizzle/schema'
import { advisoryXactLock } from '../db/advisory-lock'
import { recordAuditEvent, type AuditActor } from '../db/audit'
import type { ServerClock } from '../../shared/reports/clock'
import type { RateRefreshFailure } from '../../shared/admin/rate-refresh'
import { decideLine, planCard, type CardLine, type HeldPrice, type PriceChange } from './plan'
import { RATE_REFRESH_SCOPES, type ListPrice } from './source'

type Db = PostgresJsDatabase<typeof schema>

const WORKER: AuditActor = { actorSystem: 'rate-refresh' }
const TOKENS_PER_LINE = '1000000'

export interface OrgCard {
  id: string
  basis: string
  lower: string | null
  upper: string | null
  startsToday: boolean
  lines: CardLine[]
}

export interface RefreshCounts {
  modelsRead: number
  cardsWritten: number
  rowsWritten: number
  pricesHeld: number
  modelsDropped: number
}

const StoredPrices = z.array(z.object({ scope: z.string(), model: z.string(), unit: z.string(), cost: z.string() }))

// why(invariant): a stored list that does not read whole is no list, so nothing is compared with half of one.
export function storedListPrices(raw: unknown): ListPrice[] {
  const parsed = StoredPrices.safeParse(raw)
  return parsed.success ? parsed.data : []
}

// why(invariant): the refresh and an Accept both write a card version, so each re-reads the card under this one lock and two never write two versions. A Dismiss takes it too, so an Accept already under way cannot apply a change dismissed meanwhile.
async function lockRefresh(tx: Db): Promise<void> {
  await tx.execute(advisoryXactLock('rateCard', 'refresh'))
}

async function orgCardInForce(tx: Db, scope: string, clock: ServerClock): Promise<OrgCard | null> {
  const [card] = await tx.execute<{ id: string; basis: string; lower: string | null; upper: string | null; starts_today: boolean }>(sql`
    SELECT id::text AS id, basis, lower(effective)::text AS lower, upper(effective)::text AS upper,
           COALESCE(lower(effective) >= ${clock.today}::date::timestamp AT TIME ZONE 'UTC', false) AS starts_today
      FROM rate_card
     WHERE scope_key = ${scope} AND region_id IS NULL AND cou_id IS NULL
       AND retired_at IS NULL AND effective @> ${clock.now}::timestamptz
     ORDER BY version DESC
     LIMIT 1
       FOR UPDATE`)
  if (!card) return null
  const lines = await tx.execute<{ model: string | null; unit: string; cost: string; auto: boolean }>(sql`
    SELECT model, unit, trim_scale(unit_cost_usd)::text AS cost,
           (hand_set_at IS NULL AND unit_qty = ${TOKENS_PER_LINE}::numeric) AS auto
      FROM rate_line WHERE rate_card_id = ${card.id}::uuid`)
  return { id: card.id, basis: card.basis, lower: card.lower, upper: card.upper, startsToday: card.starts_today, lines: [...lines] }
}

// why(invariant): a card holding the installer's own prices, and a tool whose card an Admin ended or retired, are left alone; only a tool that never had an organisation card gets one.
async function mayWrite(tx: Db, scope: string, card: OrgCard | null): Promise<boolean> {
  if (card) return card.basis === 'list'
  const [any] = await tx.execute<{ found: boolean }>(sql`
    SELECT EXISTS (SELECT 1 FROM rate_card WHERE scope_key = ${scope} AND region_id IS NULL AND cou_id IS NULL) AS found`)
  return any?.found === false
}

async function writeVersion(
  tx: Db,
  scope: string,
  card: OrgCard | null,
  changes: readonly PriceChange[],
  clock: ServerClock,
  createdBy: string | null,
): Promise<string> {
  // why(invariant): live cards of one scope never overlap, so the old card ends (or, begun today, retires) before the new one starts; days already priced keep the old card. A card the API began part way through today is replaced from that instant, as the card before it runs up to there.
  const from = card?.startsToday ? sql`${card.lower}::timestamptz` : sql`(${clock.today}::date::timestamp AT TIME ZONE 'UTC')`
  if (card?.startsToday) {
    await tx.update(rateCard).set({ retiredAt: sql`${clock.now}::timestamptz` }).where(eq(rateCard.id, card.id))
  } else if (card) {
    await tx.update(rateCard).set({ effective: sql`tstzrange(lower(effective), ${from})` }).where(eq(rateCard.id, card.id))
  }
  const [created] = await tx
    .insert(rateCard)
    .values({
      scopeKey: scope,
      effective: sql`tstzrange(${from}, ${card?.upper ?? null}::timestamptz)`,
      basis: 'list',
      provenance: { source: 'rate-refresh', ...(card ? { previous_card_id: card.id } : {}) },
      version: sql`(SELECT COALESCE(MAX(version), 0) + 1 FROM rate_card
                     WHERE scope_key = ${scope} AND region_id IS NULL AND cou_id IS NULL)`,
      createdBy,
    })
    .returning({ id: rateCard.id })
  const id = created!.id
  if (card) {
    await tx.execute(sql`
      INSERT INTO rate_line (rate_card_id, unit, unit_qty, unit_cost_usd, model, notes, hand_set_at)
      SELECT ${id}::uuid, unit, unit_qty, unit_cost_usd, model, notes, hand_set_at
        FROM rate_line WHERE rate_card_id = ${card.id}::uuid`)
  }
  await tx
    .insert(rateLine)
    .values(
      changes.map((c) => ({
        rateCardId: id,
        unit: c.unit,
        unitQty: TOKENS_PER_LINE,
        unitCostUsd: c.cost,
        model: c.model,
        notes: `List price, refreshed ${clock.today}`,
        handSetAt: null,
      })),
    )
    .onConflictDoUpdate({
      target: [rateLine.rateCardId, rateLine.unit, rateLine.model],
      set: { unitCostUsd: sql`excluded.unit_cost_usd`, notes: sql`excluded.notes` },
    })
  return id
}

const lineKey = (l: { model: string; unit: string }) => `${l.model} ${l.unit}`

// why(invariant): a held change keeps its row, and so its dismissal, while the source shows the same price, and a dismissal also outlasts days on which the source leaves that one price out; a different price is a new row with a new id, which an open page's old Accept cannot reach.
async function syncHeld(tx: Db, scope: string, held: readonly HeldPrice[], listedLines: ReadonlySet<string>): Promise<HeldPrice[]> {
  const rows = await tx.select().from(rateRefreshHeld).where(eq(rateRefreshHeld.scopeKey, scope))
  const fresh: HeldPrice[] = []
  const kept = new Set<string>()
  for (const h of held) {
    const row = rows.find((r) => r.model === h.model && r.unit === h.unit)
    if (row && Number(row.proposedCostUsd) === Number(h.cost)) {
      kept.add(row.id)
      await tx.update(rateRefreshHeld).set({ oldCostUsd: h.old, reason: h.reason }).where(eq(rateRefreshHeld.id, row.id))
    } else {
      fresh.push(h)
    }
  }
  for (const r of rows) {
    if (kept.has(r.id) || (r.dismissedAt && !listedLines.has(lineKey(r)))) continue
    await tx.delete(rateRefreshHeld).where(eq(rateRefreshHeld.id, r.id))
  }
  if (fresh.length > 0) {
    await tx.insert(rateRefreshHeld).values(
      fresh.map((h) => ({
        scopeKey: scope,
        model: h.model,
        unit: h.unit,
        oldCostUsd: h.old,
        proposedCostUsd: h.cost,
        reason: h.reason,
      })),
    )
  }
  return fresh
}

export async function applyListPrices(db: Db, prices: readonly ListPrice[], clock: ServerClock): Promise<RefreshCounts> {
  return await db.transaction(async (raw) => {
    const tx = raw as unknown as Db
    await lockRefresh(tx)
    const [before] = await tx.select().from(rateRefreshStatus).where(eq(rateRefreshStatus.id, 1))
    const previous = before?.lastSuccessAt ? storedListPrices(before.listPrices) : null
    const counts: RefreshCounts = {
      modelsRead: new Set(prices.map((p) => `${p.scope} ${p.model}`)).size,
      cardsWritten: 0,
      rowsWritten: 0,
      pricesHeld: 0,
      modelsDropped: 0,
    }

    for (const scope of RATE_REFRESH_SCOPES) {
      const listed = prices.filter((p) => p.scope === scope)
      const card = await orgCardInForce(tx, scope, clock)
      const plan = (await mayWrite(tx, scope, card))
        ? planCard(card?.lines ?? [], listed, previous && new Set(previous.filter((p) => p.scope === scope).map((p) => p.model)))
        : { changes: [], held: [], dropped: [] }

      let cardId = card?.id ?? null
      if (plan.changes.length > 0) {
        cardId = await writeVersion(tx, scope, card, plan.changes, clock, null)
        counts.cardsWritten += 1
        counts.rowsWritten += plan.changes.length
        await recordAuditEvent(tx, {
          ...WORKER,
          eventType: 'rate-refresh-applied',
          subjectKind: 'rate-card',
          subjectId: cardId,
          payload: { scope_key: scope, previous_card_id: card?.id ?? null, effective_from: clock.today, lines: plan.changes },
        })
      }
      const newlyHeld = await syncHeld(tx, scope, plan.held, new Set(listed.map(lineKey)))
      if (newlyHeld.length > 0) {
        counts.pricesHeld += newlyHeld.length
        await recordAuditEvent(tx, {
          ...WORKER,
          eventType: 'rate-refresh-held',
          subjectKind: 'rate-card',
          subjectId: cardId,
          payload: { scope_key: scope, lines: newlyHeld },
        })
      }
      if (plan.dropped.length > 0) {
        counts.modelsDropped += plan.dropped.length
        await recordAuditEvent(tx, {
          ...WORKER,
          eventType: 'rate-refresh-model-dropped',
          subjectKind: 'rate-card',
          subjectId: cardId,
          payload: { scope_key: scope, models: plan.dropped },
        })
      }
    }

    const at = new Date(clock.now)
    await tx
      .insert(rateRefreshStatus)
      .values({ id: 1, lastSuccessAt: at, listPrices: prices })
      .onConflictDoUpdate({ target: rateRefreshStatus.id, set: { lastSuccessAt: at, listPrices: prices } })
    return counts
  })
}

export async function recordRefreshFailure(db: Db, reason: RateRefreshFailure, clock: ServerClock): Promise<void> {
  const at = new Date(clock.now)
  await db
    .insert(rateRefreshStatus)
    .values({ id: 1, lastFailureAt: at, lastFailureReason: reason })
    .onConflictDoUpdate({ target: rateRefreshStatus.id, set: { lastFailureAt: at, lastFailureReason: reason } })
}

export interface RefreshDecider {
  teammateId: string
  ipAddress: string | null
  userAgent: string | null
}

const plainCost = (cost: string) => (cost.includes('.') ? cost.replace(/\.?0+$/, '') : cost)

const actor = (by: RefreshDecider) => ({ actorTeammateId: by.teammateId, ipAddress: by.ipAddress, userAgent: by.userAgent })

const waiting = (id: string) => and(eq(rateRefreshHeld.id, id), isNull(rateRefreshHeld.dismissedAt))

// why(invariant): an Accept writes only what the page showed: the held change still waiting, on an Auto line (or no line) still at the old price; anything else is refused (null) for the caller to look again.
export async function acceptHeldPrice(tx: Db, id: string, by: RefreshDecider, clock: ServerClock): Promise<{ cardId: string } | null> {
  await lockRefresh(tx)
  const [held] = await tx.select().from(rateRefreshHeld).where(waiting(id))
  if (!held || Number(held.proposedCostUsd) < 0) return null
  const card = await orgCardInForce(tx, held.scopeKey, clock)
  if (!(await mayWrite(tx, held.scopeKey, card))) return null

  const ofModel = (card?.lines ?? []).filter((l) => l.model === held.model)
  const line = ofModel.find((l) => l.unit === held.unit)
  if (line ? !line.auto : ofModel.some((l) => !l.auto)) return null
  if (line ? held.oldCostUsd === null || Number(held.oldCostUsd) !== Number(line.cost) : held.oldCostUsd !== null) return null

  const changes: PriceChange[] = [{ model: held.model, unit: held.unit, old: line?.cost ?? null, cost: plainCost(held.proposedCostUsd) }]
  if (ofModel.length === 0) {
    const [status] = await tx.select({ prices: rateRefreshStatus.listPrices }).from(rateRefreshStatus).where(eq(rateRefreshStatus.id, 1))
    for (const p of storedListPrices(status?.prices)) {
      if (p.scope !== held.scopeKey || p.model !== held.model || p.unit === held.unit) continue
      if (decideLine(null, p.cost) === 'apply') changes.push({ model: p.model, unit: p.unit, old: null, cost: p.cost })
    }
  }
  const cardId = await writeVersion(tx, held.scopeKey, card, changes, clock, by.teammateId)
  await tx.delete(rateRefreshHeld).where(eq(rateRefreshHeld.id, id))
  await recordAuditEvent(tx, {
    ...actor(by),
    eventType: 'rate-refresh-accepted',
    subjectKind: 'rate-card',
    subjectId: cardId,
    payload: { scope_key: held.scopeKey, previous_card_id: card?.id ?? null, effective_from: clock.today, reason: held.reason, lines: changes },
  })
  return { cardId }
}

export async function dismissHeldPrice(tx: Db, id: string, by: RefreshDecider, clock: ServerClock): Promise<boolean> {
  await lockRefresh(tx)
  const [held] = await tx
    .update(rateRefreshHeld)
    .set({ dismissedAt: new Date(clock.now) })
    .where(waiting(id))
    .returning()
  if (!held) return false
  await recordAuditEvent(tx, {
    ...actor(by),
    eventType: 'rate-refresh-dismissed',
    subjectKind: 'rate-card',
    subjectId: null,
    payload: {
      scope_key: held.scopeKey,
      reason: held.reason,
      lines: [{ model: held.model, unit: held.unit, old: held.oldCostUsd && plainCost(held.oldCostUsd), cost: plainCost(held.proposedCostUsd) }],
    },
  })
  return true
}
