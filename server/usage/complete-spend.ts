/*
 * complete-spend — THE §A spend seam. One lane, one window, one definition of
 * "what a project has spent", at every grain any surface needs.
 *
 * ── WHY THIS IS THE ONLY PLACE ───────────────────────────────────────────────
 * "Project spend this month" used to be computed in five places from three
 * sources: `attribution_aggregate` (the project header + the /projects cards),
 * `attribution_record` (the team-contribution table, the activity donut, the
 * budget editor, the manager rollup) and `v_complete_usage` (the budget alert).
 * The consequences were all real: a page rendered a stale cron-refreshed
 * headline above a live table with nothing disclosing it; "Manage budget →"
 * walked the PM to a DIFFERENT number at the moment they decided whether to
 * extend; and the alert that paged them was computed on a third lane again.
 *
 * The worst of it was structural, not cosmetic. `attribution_aggregate` and
 * `attribution_record` carry OTel-EMITTED spend only. `v_complete_usage`
 * additionally carries arm 2 (the API−OTel reconciliation gap) and arm 3 (the
 * ingest-only lane). At today's adoption most consumption arrives via
 * reconciliation, so the project manager's headline was structurally the
 * SMALLEST number in the product, and a PM reporting cost-versus-profit from it
 * under-reported cost. The gap widens as adoption grows.
 *
 * So: every project figure on every surface comes from this module, reading
 * `v_resolved_usage` filtered on `project_id`. A second query that "agrees
 * today" is the defect, not the fix.
 *
 * ── THE LANE (mig 0101, resolved by mig 0200) ────────────────────────────────
 * `v_resolved_usage` is `v_complete_usage` with the Count everyone ladder
 * applied once (issue 676): a row the person tagged keeps its project; any
 * other row takes the project of the person's own default or of the assignment
 * that covers them that day, possibly as a split of several shares; the rest
 * stays on no project. `basis` says which (`own-tag`, `before-basis`,
 * `own-default`, `assigned`, `none`). The usage rollup is built from the same
 * view, so a figure is the same whether it is read live or from the rollup.
 *
 * WHAT A SPLIT MEANS FOR A QUERY: one source row can be several rows here, one
 * per share. Their dollars and tokens add back to the source row exactly, so a
 * SUM needs nothing. A COUNT of rows must count `share_rank = 1` only.
 *
 * The base view is three UNION ALL arms and their coverage is NOT uniform:
 *
 *   arm 1 `otel-emitted`   attribution_record. Carries project_id, activity,
 *                          model, token_type, identity_state.
 *   arm 2 `api-reconciled` unaccounted_usage (the API−OTel gap). Carries
 *                          project_id and activity — it is taggable in the same
 *                          needs-tagging flow. Since migs 0123/0124 the view
 *                          fans each fill row into its write-time MEASURED
 *                          per-model children plus at most ONE reason-typed
 *                          NULL-model remainder (07-model-axis D3/D4);
 *                          `token_type` stays 'unknown' on every arm-2 row.
 *   arm 3 `provider-usage` the ingest-only surfaces (non-Code Claude, the
 *                          coding-agent lane), and every tool of a person who
 *                          has never signed in (mig 0181). Nobody can tag it:
 *                          in the base view its `project_id`, `activity` and
 *                          `model` are NULL. It reaches a project ONLY through
 *                          an assignment or the person's own default (`basis`
 *                          `assigned` or `own-default`; an assignment may also
 *                          give it a kind of work).
 *
 * Two rules follow, and both are enforced by the functions below rather than
 * left to each caller:
 *   1. Arm-3 spend that nothing placed on a project is in no project total.
 *      That money must never be silently dropped and must never render as a
 *      zero — it gets an EXPLICIT, separately labelled bucket
 *      ({@link completeProjectMemberLaneExclusions}).
 *   2. The per-MODEL split of a project total covers arms 1+2: the reconciled
 *      arm's measured children fan out of the view (migs 0123/0124) and
 *      {@link completeProjectModelMix} keeps its reason-typed remainders as
 *      remainder ROWS (one per reason, `__`-sentinel keys) that the Top-models
 *      coverage footer prices — never category rows. Every project total still
 *      reports `reconciledUsd` — a PROVENANCE disclosure (how much of the
 *      headline was reconciled rather than emitted), no longer a claim that
 *      the reconciled share has no model axis.
 *
 * ── TOOL COMPLETENESS ────────────────────────────────────────────────────────
 * Copilot per-user usage does NOT reach `attribution_record` (native OTLP is
 * default-off), so any figure reading the ledger alone is silently blind to
 * Copilot: a Copilot-heavy project never trips its budget. Per-tool cost math
 * runs ONCE at ingest (azure-monitor-reader's computeCopilotCost vs token rate
 * cards), so `cost_usd` is uniform and readers must never re-implement per-tool
 * cost. There is no `tool` branching here or in any caller.
 *
 * ── PROVISIONAL SESSIONS ARE IN NO TOTAL ─────────────────────────────────────
 * `identity_state = 'provisional'` means the teammate/device binding is not yet
 * confirmed. Such usage adds to no total until it is confirmed (issue 676, spec
 * section 3a rule 2): `v_resolved_usage` leaves it out once, for every reader,
 * and so does the rollup. There is no option to include it and nothing to
 * disclose beside a project figure: confirming the device moves the rows to the
 * person and they count from then on. (This replaced a per-caller
 * `excludeProvisional` option and a `provisionalUsd` disclosure.)
 */
import { sql, type SQL } from 'drizzle-orm'
import { laneOnAnyProjectSql, laneOnProjectsSql, laneOwnOnProjectSql } from './ladder'
import { settledArm, splitBounds, type ProjectOwnGate, type RollupGate } from './rollup-gate'
import { liveCopyRows, liveRows } from './me-live-copy'
import { PROVIDER_ARCHIVE_FLOOR_SQL } from './provider-retention'
import { LEGACY_WIDE_DAYS, REFRESH_DAYS, SLICES_DEFERRED_KEY, WIDE_DAYS_KEY } from '../workers/usage-rollup'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { modelDriverKey, modelDriverLabel } from '../../shared/reports/model-attribution'
import type { ModelDaySpend, ProjectModelRow } from '../../shared/schemas/usage'
import { INGEST_ONLY_USAGE_TOOLS } from '../../shared/usage/surface'
import { laneListSql } from '../../shared/usage/vendor'
import type { M365Disclosure } from '../../shared/usage/microsoft-surface'
import { m365DisclosureOf, rollupLive, liveOf } from './m365-lane'

type AnyDb = PostgresJsDatabase<typeof schema> | PostgresJsDatabase<Record<string, unknown>>

/**
 * Half-open UTC window `[startIso, endIso)` — the one window semantics.
 *
 * Field names are deliberately IDENTICAL to `server/reporting/params.ts`'s
 * `UsageWindow`, so the two are structurally interchangeable and a reporting
 * window can be handed straight to a project-spend call. They used to differ
 * (`sinceIso`/`untilIso` here), which is a duplication of exactly the kind this
 * module exists to remove — and it silently mis-typed a caller in review.
 */
export interface SpendWindow {
  /** Inclusive lower bound (ISO instant). */
  startIso: string
  /** EXCLUSIVE upper bound (ISO instant). */
  endIso: string
}

export interface ProjectSpendOptions {
  /**
   * Restrict to these project ids. Omit (or pass null) for EVERY tagged
   * project — the budget-alert scan. An empty array returns an empty map
   * without a round-trip.
   */
  projectIds?: readonly string[] | null
  /**
   * Read whole settled days from the daily rollup and today live (issue 751). For the
   * /projects cards and My usage's project rows ONLY, which then show
   * {@link projectTotalsFreshness}; get it from {@link projectTotalsBasis}. Absent or null:
   * the live lane for the whole window, as every other caller reads.
   */
  rollup?: ProjectTotalsBasis | null
  ownLive?: { teammateId: string; gate: RollupGate | null }
  // why(invariant): the window bounds the read and a row counts when it falls in its own project's span, so one project's end never admits another's later days.
  spans?: readonly { projectId: string; startIso: string; endIso: string }[]
}

export interface ProjectSpendTotals {
  /** Σ cost_usd on the lane for this project in the window. THE project figure. */
  costUsd: number
  tokens: number
  /** Arm 1 share — the only part with a model / token-type axis. */
  otelUsd: number
  /** Arm 2 share — present on this lane, ABSENT from `attribution_aggregate`. */
  reconciledUsd: number
  /**
   * The part of `costUsd` an assignment placed here (`basis = 'assigned'`), from
   * `assignedPeople` people. The rest is the people's own: a tag or their default.
   */
  assignedUsd: number
  assignedPeople: number
  /**
   * How many of those people are in another Business Unit than the one that
   * leads the project, by their CURRENT placement ("includes N people from
   * other units" on a unit's project list).
   */
  assignedOtherUnitPeople: number
  /**
   * Microsoft 365 Copilot credits inside `costUsd` and how many are in a month
   * with no credit price (issue 709, spec D11). ABSENT when the figure holds no
   * Microsoft credits, which is always the case while the switch is off.
   * A budget read against a figure with `m365.unpricedMonths` is a lower bound:
   * show it as incomplete (m365IncompleteNote), never as the smaller number.
   */
  m365?: M365Disclosure
}

/**
 * One person's own contribution to a project — same lane, same window, finer
 * grain. Usage an assignment placed on the project is NOT here: it is never
 * shown per person (see {@link ProjectAssignedSpend}).
 */
export interface ProjectMemberSpend {
  teammateId: string
  displayName: string | null
  email: string
  costUsd: number
  tokens: number
  activeDays: number
  lastEvent: string | null
}

/**
 * What ONE assignment placed on a project in the window: a line of the
 * project's people table. Never broken down by person (spec section 4, "No new
 * view of individuals"); whether the amount may be shown at all for a small
 * group is the caller's rule to apply, on the server.
 */
export interface ProjectAssignedSpend {
  assignmentId: string
  /** People whose usage this assignment placed on the project in the window. */
  people: number
  costUsd: number
  tokens: number
  /** The latest instant of that usage (the page's data frontier counts it). */
  lastEvent: string | null
}

/** One activity slice of a project — same lane, same window, finer grain. */
export interface ProjectActivitySpend {
  /** NULL = tagged to the project but no activity claim (untagged WITHIN the project). */
  activity: string | null
  costUsd: number
  tokens: number
}

/**
 * The money of a project's own members that is on NO project: provider usage
 * nobody could tag and nothing (an assignment, their own default) has placed.
 * Rendered as its own labelled bucket — never folded into a project figure,
 * never allowed to look like zero.
 *
 * ── NOT ADDITIVE ACROSS PROJECTS ─────────────────────────────────────────────
 * These figures are keyed on MEMBERSHIP, not on allocation. A teammate on three
 * projects contributes their WHOLE unplaced arm-3 spend to all three, because
 * that money carries no project at all — there is nothing to divide it by.
 * So this is "what this project's people also spent", never "this project's
 * share", and summing it across projects multiplies the same dollars.
 *
 * That is why every field is prefixed `member`: a caller reaching for it to
 * build a total has to read the word first. Sum these across projects and the
 * answer is wrong; quote them per project, or ask at team/cost-centre scope
 * where the same money is counted exactly once.
 */
export interface ProjectLaneExclusions {
  /**
   * Arm 3 (`provider-usage`) spend by this project's members during their
   * membership window that is on no project (`project_id IS NULL`): nobody can
   * tag it, and no assignment or default has placed it. NON-ADDITIVE (see above).
   */
  memberIngestOnlyUsd: number
  /** The surfaces that money came from, so the label can name them. */
  memberIngestOnlyTools: string[]
}

/**
 * The reconciliation of a cost centre's own §A burn against the sum of its
 * projects' figures. The four residual terms are ≥ 0 and the identity is
 *
 *   burnUsd = Σ completeProjectSpend(the CC's projects)
 *           + ingestOnlyUsd + untaggedUsd + foreignProjectUsd
 *           − offCentreUsd
 *
 * `burnUsd` is returned WITH the terms rather than left for a caller to fetch
 * separately, because a reconciliation is only checkable against the thing it
 * reconciles to: a surface that renders the terms without the target cannot add
 * up, and the /me/cost-centres card shipped in exactly that state.
 *
 * `offCentreUsd` subtracts because it is money the PROJECT totals carry and the
 * CC burn does not (arm 2 rows carry a NULL `cost_owning_unit_id` by
 * construction), so it is present on the left of the identity and absent on the
 * right. Consistency contract §6.3 — the cost-centre→project node pair.
 *
 * ── THE BURN AXIS, AND WHY ONE TERM SITS OUTSIDE THE IDENTITY ────────────────
 * `cost_owning_unit_id` on the §A lane means "the cost centre of the PROJECT
 * this money was tagged to". Both writers set it that way and only that way —
 * `tag-session.ts` (`cou = p.cost_owning_unit_id`) and the ingest path in
 * `azure-monitor-reader.ts` (`cou = proj.cost_owning_unit_id`) — and both leave
 * it NULL when there is no project. So UNTAGGED money has no burn home on
 * EITHER arm; that is a property of the column's meaning, not of the
 * reconciliation arm.
 *
 * Which leaves a real hole: taggable spend that nobody has claimed for a
 * project is in the §A estate, in nobody's burn, and in none of the four terms
 * above. {@link CostCentreLaneResidual.memberUntaggedUsd} closes it on the only
 * dimension that money HAS — the person who spent it — and is therefore
 * reported OUTSIDE the identity, never summed into it. Mixing a teammate-home
 * figure into a project-home identity is how two axes become one wrong number.
 */
export interface CostCentreLaneResidual {
  /**
   * The cost centre's own §A burn in the window: Σ over rows whose
   * `cost_owning_unit_id` is this CC. The right-hand side of the identity.
   */
  burnUsd: number
  /**
   * Homed at this CC, arm 3 (provider usage) on no project: nobody can tag it
   * and nothing has placed it. Includes {@link notBrokenDownUsd}. Provider
   * usage an assignment or a default placed on a project is in that project's
   * figure instead (and in {@link foreignProjectUsd} when another centre leads
   * the project).
   */
  ingestOnlyUsd: number
  /**
   * The part of {@link ingestOnlyUsd} that is a taggable tool: Claude Code and
   * Copilot usage of people who have never signed in (mig 0181), from
   * {@link notBrokenDownPeople} people. Not broken down YET: it becomes
   * taggable when they sign in. The rest of `ingestOnlyUsd` never can be.
   */
  notBrokenDownUsd: number
  notBrokenDownPeople: number
  /**
   * Homed at this CC, taggable (arms 1-2), but carrying no project claim.
   *
   * SCHEMA-LEGAL AND UNREACHABLE TODAY: `project_id` and `cost_owning_unit_id`
   * are independently nullable, but no writer sets the CoU without also setting
   * a project (see the axis note above), so nothing in production produces this
   * shape. The term stays because it is the ONLY thing separating `ingestOnly`
   * from itself — the two differ by a single `usage_provenance` clause, and
   * without a row in this shape a term that swallowed the other returns the same
   * total and the mutation survives. Real unclaimed money is
   * {@link memberUntaggedUsd}, not this.
   */
  untaggedUsd: number
  /**
   * Homed at this CC but on a project led by a DIFFERENT cost centre: tagged
   * there, or placed there by an assignment or the person's default.
   */
  foreignProjectUsd: number
  /**
   * On one of THIS CC's projects but not homed here: arm 2's NULL CoU, an
   * untagged device row a default or an assignment placed (its CoU is NULL too),
   * and other centres' people assigned to the project.
   */
  offCentreUsd: number
  /**
   * Taggable §A spend (arms 1-2) carrying NEITHER a project claim NOR a burn
   * home, by teammates whose OWN home cost centre — the nearest cost-owning
   * ancestor of `teammate.org_unit_id` — is this one.
   *
   * OUTSIDE the identity above: it is measured on the teammate axis, not the
   * project-CoU axis, so adding it to a burn would be conflating two questions.
   * Reported because without it this money is in the §A total and in no cost
   * centre's anything — the estate's genuinely unaccounted middle. Disjoint from
   * {@link untaggedUsd} by construction (this term requires a NULL CoU, that one
   * requires a matching CoU), so the two can be shown side by side.
   *
   * Still not exhaustive, and honestly so: a teammate under no cost-owning
   * ancestor at all lands in neither. That population is the placement problem
   * `server/usage/unhomed-causes.ts` decomposes, not a spend-attribution one.
   */
  memberUntaggedUsd: number
}

// ── The one lane, the one window, the one option ─────────────────────────────

/**
 * The §A lane, resolved (mig 0200; see the module header). Named once so a
 * reader can grep every consumer of it.
 */
const LANE = liveOf('v_resolved_usage')

/**
 * The §A lane with each person's CURRENT placement (mig 0162,
 * docs/design/current-org-lens/00-design.md): for readers that clamp or group by
 * a Business Unit. Its cost_owning_unit_id is still the project's on tagged OTel
 * rows; only the person-placed rows move. An assignment never changes it:
 * assigned usage stays in the person's own Business Unit.
 */
const LANE_CURRENT = liveOf('v_resolved_usage_current')

/**
 * The day-grain rollup of the lane (migs 0136/0138/0200) — the PROJECT AXIS's
 * second source and nothing else's (usage-rollup-lane.md R5b.2). Content is
 * DEFINED as an aggregate of `v_resolved_usage`, so the axis's grouping,
 * ranking, cap and tail-fold read identically off it;
 * what differs is freshness (≤ one worker cadence behind the live view).
 * Read through the current-lens view: both callers are report-scoped and clamp
 * by placement or Business Unit (docs/design/current-org-lens/00-design.md).
 */
const ROLLUP = sql`v_usage_rollup_current`

const rollupCurrentLive = liveOf('v_usage_rollup_current')

/**
 * Which table the project axis scans (usage-rollup-lane.md R5b).
 *
 * CONSTRAINT — `'rollup'` is for the two report-scoped callers ONLY:
 * `fetchBudgetAxis` (server/reporting/engine/budget-axis.ts, the drivers
 * project axis) and `fetchCostCentreBurnDrivers`'s project axis
 * (server/reporting/cost-centres.ts, the Business-Unit page population read).
 * The rollup lags the live view by up to one worker cadence (R5b.4), so a
 * real-time consumer — budget alerting, anything that pages a human — must
 * NOT opt in; it stays on the default `'view'`.
 */
export type ProjectAxisSource = 'view' | 'rollup'

/*
 * Every query below aliases the lane `u`, so the predicates hard-code that
 * prefix rather than taking an alias parameter. One shape, no string building.
 */

/** Half-open `[startIso, endIso)` on `ts_event` — the one window predicate. */
function windowPredicate(w: SpendWindow): SQL {
  return sql`u.ts_event >= ${w.startIso}::timestamptz AND u.ts_event < ${w.endIso}::timestamptz`
}

/**
 * The rollup path swaps the `ts_event` window for a `day` range, and the two
 * are equivalent ONLY for exact-UTC-midnight bounds: the rollup's `day` is the
 * event's UTC day, so a mid-day bound would silently drop or admit part of a
 * day. Report windows come from `resolveReportWindow` and comply structurally;
 * a non-midnight caller is a programmer error and must THROW, never undercount
 * (usage-rollup-lane.md R5b.2).
 */
function assertUtcMidnight(iso: string, bound: 'startIso' | 'endIso', reader = 'projectAxisRows'): void {
  const d = new Date(iso)
  const midnight =
    !Number.isNaN(d.getTime()) &&
    d.getUTCHours() === 0 &&
    d.getUTCMinutes() === 0 &&
    d.getUTCSeconds() === 0 &&
    d.getUTCMilliseconds() === 0
  if (!midnight) {
    throw new Error(
      `${reader}: source 'rollup' requires exact UTC-midnight window bounds; ${bound} = ${iso}`,
    )
  }
}

/**
 * A bound's UTC calendar day MUST come from the PARSED instant, never from the
 * raw string's first ten characters: {@link assertUtcMidnight} validates the
 * instant, so an offset-formatted UTC midnight (2026-09-01T23:00:00-01:00 IS
 * 2026-09-02T00:00:00Z) passes it while its raw digits name the prior day —
 * a silent full-day window shift (usage-rollup-lane.md R5b.2).
 */
const utcDayOf = (iso: string): string => new Date(iso).toISOString().slice(0, 10)

/**
 * Half-open `[startIso, endIso)` translated to the rollup's `day` column.
 * Exact iff both bounds are UTC midnights ({@link assertUtcMidnight}): the
 * start midnight admits every event of its own UTC day, and the EXCLUSIVE end
 * midnight excludes its day on both representations (`ts_event < midnight`
 * admits no event of that day; `day < end::date` admits no such cell).
 */
function rollupWindowPredicate(w: SpendWindow): SQL {
  return sql`u.day >= ${utcDayOf(w.startIso)}::date AND u.day < ${utcDayOf(w.endIso)}::date`
}

/**
 * The Business Unit of the person behind an ASSIGNED row, by their CURRENT
 * placement (the rule for every figure about a unit's people): one join after
 * the lane `u`, to one row per person, so no row is added or lost. It shows the
 * statement two columns only, both named for this, so a scope written with a
 * bare column name (`org_unit_id`, `region_id`) still means the lane's.
 *
 * A JOIN, NOT A SUBQUERY PER ROW. As a correlated subquery inside the aggregate
 * this read `v_org_unit_cost_owner` (every unit's nearest Business Unit, worked
 * out from scratch) once for each usage row: 59,702 times, 25 seconds, on the
 * project page of a project that an assignment over 1,988 people counts
 * towards (the volume gate, 21 Nov 2026). A join lets the database work the
 * view out once and hash it; nothing here forces that plan, so the gate's time
 * ceiling on that page (tests/volume/routes.ts) is what holds it.
 */
const ASSIGNED_HOME_JOIN = sql`
      LEFT JOIN (
        SELECT ht.id AS asg_person_id, hc.cost_owning_unit_id AS asg_home_unit_id
          FROM teammate ht
          JOIN v_org_unit_cost_owner hc ON hc.org_unit_id = ht.org_unit_id
      ) asg_home ON u.basis = 'assigned' AND asg_home.asg_person_id = u.teammate_id`

/**
 * TRUE on a row an assignment placed on a project that another Business Unit
 * leads than the person's own. `projectCou` is the leading unit of the row's
 * project. The statement must carry {@link ASSIGNED_HOME_JOIN}.
 */
function assignedFromOtherUnit(projectCou: SQL): SQL {
  // `<>`, not IS DISTINCT FROM: a person with no Business Unit, or a project with none, is
  // not "from another unit" (the comparison is NULL, which FILTER and WHERE read as no).
  return sql`(u.basis = 'assigned' AND asg_home.asg_home_unit_id <> ${projectCou})`
}

/**
 * Provider usage of a tool that can never be tagged (the chat app, the coding
 * agent). Used on the NO-PROJECT bucket only: there it is usage nobody can tag
 * and nothing has placed.
 */
const NOT_TAGGABLE_USAGE = sql`u.usage_provenance = 'provider-usage' AND u.tool IN (${laneListSql(INGEST_ONLY_USAGE_TOOLS)})`
/**
 * Provider usage of a tool that CAN be tagged. The usage view carries a taggable
 * tool as provider usage only for a person who has never signed in and has no
 * confirmed device (mig 0181): usage that is not broken down yet.
 */
const NOT_BROKEN_DOWN_USAGE = sql`u.usage_provenance = 'provider-usage' AND u.tool NOT IN (${laneListSql(INGEST_ONLY_USAGE_TOOLS)})`


/**
 * The lane's rows on these projects, or on any project when the caller passes
 * none. For reads of {@link LANE} and {@link LANE_CURRENT} under the alias `u`
 * only: it carries the index pre-filter those views need (server/usage/ladder.ts),
 * which the rollup has no column for and no need of.
 */
function projectPredicate(ids: readonly string[] | null | undefined): SQL {
  return ids ? laneOnProjectsSql(ids) : laneOnAnyProjectSql()
}

const num = (v: unknown): number => Number(v ?? 0)

// ── One project's rows, for a page (issue 676) ───────────────────────────────

/**
 * Where a read of ONE project takes what ASSIGNMENTS placed on it.
 *
 * `'live'` (the default): the resolved lane, all of it. The budget alert, the
 * project cards and every caller that does not say otherwise.
 *
 * `'rollup'`: what the people put there themselves (a tag, their own default)
 * is still read live; what assignments placed is read from the daily rollup
 * (`usage_rollup_daily`, built from the same view, so the same money once the
 * rollup has caught up). For the two project pages and the team export ONLY.
 * Why: an assignment can cover a whole Business Unit, and the live lane works
 * out each of those people's rows one by one (2.6 s a read for 1,988 people in
 * CI's volume gate, three reads a page). The price is freshness: the assigned
 * part is as of the rollup's last run, and a change still being worked in is
 * not in it. A caller that opts in MUST show what
 * {@link projectAssignedFreshness} says next to the assigned figures and the
 * total (product owner, 21 Nov 2026). A reader that pages a human (the budget
 * alert) must not opt in.
 *
 * Every figure of one page takes the same source, or the page disagrees with
 * itself.
 */
export type ProjectAssignedSource = 'live' | 'rollup'

export interface OneProjectReadOptions {
  assigned?: ProjectAssignedSource
  /**
   * The project's member gate (issue 768; rollup-gate.ts, resolveProjectOwnGate): the
   * settled days of the OWN part of the members it proves current come from the rollup,
   * everything else live. Only with `assigned: 'rollup'`. Every reader of one page takes
   * the same gate, or the page disagrees with itself.
   */
  own?: ProjectOwnGate | null
  // why(invariant): the provider-lane proof asks for each day's money before the page's two-decimal rounding, so a difference smaller than a cent is not lost in the rounding.
  exact?: boolean
}

/** The option of the two project pages and the team export: see {@link ProjectAssignedSource}. */
export const ONE_PROJECT_PAGE: OneProjectReadOptions = { assigned: 'rollup' }

/**
 * One project's rows in a window as `{ rows, where, exact }`, for
 * `FROM ${rows} u .. WHERE ${where}`: the columns the one-project readers use
 * (`teammate_id`, `project_id`, `tool`, `ts_event`, `cost_usd`, `tokens`,
 * `model`, `usage_provenance`, `model_gap_reason`, `activity`, `basis`,
 * `assignment_id`), under either source.
 *
 * On `'rollup'` an assigned row is a DAY's cell: its `ts_event` is that UTC
 * day's first instant, so a count of days and a per-day series are exact and a
 * "latest instant" over assigned rows is a day, not a moment. The window must
 * be whole UTC days (the readers' windows are; a caller that is not is a
 * programmer error and throws, as on the project axis).
 *
 * With a member gate (`own`), a proven member's own rows on settled days are day cells
 * too. `exact` is the predicate that is TRUE on a row whose `ts_event` is a real instant:
 * a reader of a member's latest instant takes it from those rows, and for a member whose
 * latest day is a day cell looks that one day up live ({@link memberLastEventSql}).
 */
export function oneProjectRowsSql(
  projectId: string,
  window: SpendWindow,
  assigned: ProjectAssignedSource = 'live',
  own: ProjectOwnGate | null = null,
  fromFloorUp = false,
): { rows: SQL; where: SQL; exact: SQL } {
  if (assigned === 'live') {
    return { rows: LANE, where: sql`${projectPredicate([projectId])} AND ${windowPredicate(window)}`, exact: sql`TRUE` }
  }
  assertUtcMidnight(window.startIso, 'startIso', 'oneProjectRowsSql')
  assertUtcMidnight(window.endIso, 'endIso', 'oneProjectRowsSql')
  const startDay = utcDayOf(window.startIso)
  const lastWholeDay = utcDayOf(new Date(Date.parse(window.endIso) - 86_400_000).toISOString())
  /*
   * The member split (issue 768). The rollup arm serves whole settled days from the
   * window's start through the earlier of the gate's settled day and the window's last
   * day; the live arm leaves out exactly those rows of exactly those people. A window
   * starting before the span the gate proved reads live.
   */
  const ownTo = own && own.members.length > 0 && startDay >= own.spanStart
    ? (lastWholeDay < own.settledThrough ? lastWholeDay : own.settledThrough)
    : null
  const split = ownTo !== null && ownTo >= startDay ? { to: ownTo, members: own!.members } : null
  // One array parameter, not one per member: six readers share a batched statement, and a
  // placeholder per proven member would pass PostgreSQL's 65,535-parameter limit at a few
  // thousand contributors (as server/usage/rollup-rebuild.ts binds its people).
  const members = split ? sql`${sql.param([...split.members])}::uuid[]` : null
  // why(invariant): a model-grain read asks for the lane only from the archive floor up; the days below it come from the rollup, which keeps the model rows.
  // why(perf): with the gate's own read of the floor in hand, nothing archived means the floor clamps and the rollup arm below are left out, so the statement is the one it was before retirement existed; an archived floor goes in as a plain date, not a subselect the planner cannot see through.
  const floorExpr = own ? (own.archiveFloor === null ? null : sql`${own.archiveFloor}::date`) : PROVIDER_ARCHIVE_FLOOR_SQL
  const floorClamp = fromFloorUp && floorExpr !== null
  const floorTs = sql`((${floorExpr ?? sql`NULL`})::timestamp AT TIME ZONE 'UTC')`
  const liveFrom = split ? `${new Date(Date.parse(`${split.to}T00:00:00.000Z`) + 86_400_000).toISOString().slice(0, 10)}T00:00:00.000Z` : null
  return {
    rows: sql`(
      SELECT own.teammate_id, own.project_id, own.tool, own.ts_event, own.cost_usd, own.tokens,
             own.model, own.usage_provenance, own.model_gap_reason, own.activity,
             own.basis, own.assignment_id, own.credits, FALSE AS day_grain
        FROM ${LANE} own
       WHERE ${laneOwnOnProjectSql(projectId, sql`own`)}
         AND own.ts_event >= ${window.startIso}::timestamptz AND own.ts_event < ${window.endIso}::timestamptz${
           floorClamp ? sql` AND own.ts_event >= ${floorTs}` : sql``
         }${
           split
             ? sql`
         AND NOT (own.teammate_id = ANY(${members}) AND own.ts_event < ${liveFrom}::timestamptz)`
             : sql``
         }${
           split
             ? sql`
      UNION ALL
      SELECT ro.teammate_id, ro.project_id, ro.tool, (ro.day::timestamp AT TIME ZONE 'UTC') AS ts_event,
             ro.cost_usd, ro.tokens,
             ro.model, ro.usage_provenance, ro.model_gap_reason, ro.activity,
             ro.basis, ro.assignment_id, ro.credits, TRUE AS day_grain
        FROM ${rollupLive} ro
       WHERE ro.project_id = ${projectId}::uuid
         AND ro.basis <> 'assigned'
         AND ro.teammate_id = ANY(${members})
         AND ro.day >= ${startDay}::date AND ro.day <= ${split.to}::date`
             : sql``
         }${
           floorClamp
             ? sql`
      UNION ALL
      SELECT rf.teammate_id, rf.project_id, rf.tool, (rf.day::timestamp AT TIME ZONE 'UTC') AS ts_event,
             rf.cost_usd, rf.tokens,
             rf.model, rf.usage_provenance, rf.model_gap_reason, rf.activity,
             rf.basis, rf.assignment_id, rf.credits, TRUE AS day_grain
        FROM ${rollupLive} rf
       WHERE rf.project_id = ${projectId}::uuid
         AND rf.basis <> 'assigned'
         AND rf.day >= ${startDay}::date AND rf.day < ${utcDayOf(window.endIso)}::date
         AND rf.day < ${floorExpr}${
           split ? sql` AND NOT (rf.teammate_id = ANY(${members}) AND rf.day <= ${split.to}::date)` : sql``
         }`
             : sql``
         }
      UNION ALL
      SELECT rd.teammate_id, rd.project_id, rd.tool, (rd.day::timestamp AT TIME ZONE 'UTC') AS ts_event,
             rd.cost_usd, rd.tokens,
             rd.model, rd.usage_provenance, rd.model_gap_reason, rd.activity,
             rd.basis, rd.assignment_id, rd.credits, TRUE AS day_grain
        FROM ${rollupLive} rd
       WHERE rd.project_id = ${projectId}::uuid
         AND rd.basis = 'assigned'
         AND rd.day >= ${startDay}::date AND rd.day < ${utcDayOf(window.endIso)}::date
    )`,
    where: sql`TRUE`,
    exact: sql`NOT u.day_grain`,
  }
}

/**
 * A member's latest instant on the project, as SQL over a group of their own rows from
 * {@link oneProjectRowsSql} (`exactMax` is MAX(ts_event) over the rows `exact` marks,
 * `lastCellDay` MAX of the UTC day over the others, both of the group). A member's live
 * rows are always later than their day cells (the cells are settled days, the live rows
 * today), so the first wins when there is one. Otherwise the one day of the latest cell
 * is looked up in the lane for that person: the same instant the all-live read gives.
 */
function memberLastEventSql(projectId: string, teammate: SQL, exactMax: SQL, lastCellDay: SQL): SQL {
  return sql`COALESCE(${exactMax}, (
    SELECT MAX(l.ts_event) FROM ${LANE} l
     WHERE ${laneOwnOnProjectSql(projectId, sql`l`)}
       AND l.teammate_id = ${teammate}
       AND l.ts_event >= (${lastCellDay})::timestamp AT TIME ZONE 'UTC'
       AND l.ts_event < ((${lastCellDay}) + 1)::timestamp AT TIME ZONE 'UTC'))`
}

/** A run of the rollup older than this is no longer its routine lag (it runs every 15 minutes). */
export const ASSIGNED_BEHIND_AFTER_MINUTES = 35

/**
 * How current the ASSIGNED part of a project read on `'rollup'` is.
 *
 *  - `current`: the rollup ran lately and nothing is waiting for these people.
 *    The assigned figures are as of `asOf`.
 *  - `updating`: a change is not in the figures yet. A rebuild or refresh of the
 *    rollup is waiting for people an assignment places here (an assignment or a
 *    default made, changed or ended; the first build after an upgrade), or the
 *    rollup has never been built.
 *  - `behind`: the rollup's worker has not finished a run for
 *    {@link ASSIGNED_BEHIND_AFTER_MINUTES} minutes. Nothing says a change is
 *    coming; the figures are simply old.
 */
export interface ProjectAssignedFreshness {
  state: 'current' | 'updating' | 'behind'
  /** When the rollup's last successful run started; NULL when it has never run. */
  asOf: string | null
}

/**
 * The freshness of what assignments place on ONE project, for a page that
 * reads it on `'rollup'`. NULL when no assignment places anybody's usage there
 * IN THE WINDOW (by the effective rows whose days overlap it, or by what the
 * rollup holds for it): the page has no assigned figure to qualify. A waiting
 * rebuild counts only when its days overlap the window too; a waiting refresh
 * is a person's whole history, so it always does.
 *
 * A COVERED PERSON'S OWN TAG (PO, 21 Nov 2026) shows in their own line at once
 * and leaves the assigned line when the rollup rebuilds those days; until then
 * the two lines hold the same usage. Every write of a person's own answer on
 * days an assignment covers them therefore leaves a rebuild request for that
 * person and those days (own-choice.ts, rebuildSpanWhereAssigned), which is
 * read here as waiting work: the page says "updating" until the worker has
 * rebuilt them, so a total that is high by that usage is never shown as
 * settled.
 *
 * WHAT IT DOES NOT SEE:
 *  - New usage of a covered person since `asOf`: it is in no line until the
 *    next run. `asOf` is the disclosure, and it is the time of the last run,
 *    not a promise that every day was rebuilt in it.
 *  - The project REPORT's response is cached for a minute like every figure on
 *    it (server/reporting/report-cache.ts), figure and note together: a change
 *    shows there as "updating" within the minute. The personal project page
 *    and the export are not cached and say it at once.
 */
export async function projectAssignedFreshness(
  db: AnyDb,
  projectId: string,
  window: SpendWindow,
): Promise<ProjectAssignedFreshness | null> {
  const rows = await db.execute<{
    placed: boolean
    built: boolean
    pending: boolean
    as_of: string | null
    run_recent: boolean
  }>(sql`
    WITH placed AS MATERIALIZED (
      -- The people an assignment places here now, and those the rollup still
      -- holds here for the window (an assignment that has since ended).
      SELECT ef.teammate_id
        FROM usage_effective ef
       WHERE ef.shares @> jsonb_build_array(jsonb_build_object('p', ${projectId}::uuid, 'b', 'assigned'))
         AND ef.period && daterange(${utcDayOf(window.startIso)}::date, ${utcDayOf(window.endIso)}::date)
      UNION
      SELECT rd.teammate_id
        FROM ${rollupLive} rd
       WHERE rd.project_id = ${projectId}::uuid AND rd.basis = 'assigned'
         AND rd.day >= ${utcDayOf(window.startIso)}::date AND rd.day < ${utcDayOf(window.endIso)}::date
    ), run AS (
      SELECT MAX(started_at) AS as_of
        FROM worker_run
       WHERE worker_name = 'usage-rollup' AND status = 'success'
    )
    SELECT EXISTS (SELECT 1 FROM placed) AS placed,
           EXISTS (SELECT 1 FROM kv_store
                    WHERE mount = 'usage-rollup' AND key = 'backfill-complete') AS built,
           (EXISTS (SELECT 1 FROM usage_rollup_rebuild b
                     -- Its days still to do: from first_day (which moves forward as a
                     -- request for everyone is served), or from the day it was asked
                     -- to go back to.
                     WHERE LEAST(b.first_day, COALESCE(b.rewind_day, b.first_day)) < ${utcDayOf(window.endIso)}::date
                       AND b.last_day >= ${utcDayOf(window.startIso)}::date
                       AND (b.people IS NULL
                            OR b.people && ARRAY(SELECT p.teammate_id FROM placed p)))
            OR EXISTS (SELECT 1 FROM usage_rollup_refresh f
                        WHERE f.teammate_id IN (SELECT p.teammate_id FROM placed p))) AS pending,
           to_char(run.as_of AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS as_of,
           COALESCE(run.as_of > now() - make_interval(mins => ${ASSIGNED_BEHIND_AFTER_MINUTES}), FALSE) AS run_recent
      FROM run
  `)
  const r = [...rows][0]
  if (!r?.placed) return null
  // A worker that has stopped comes first: a waiting change will not be worked
  // in by a worker that is not running, so "updating" would promise too much.
  if (r.as_of !== null && !r.run_recent) return { state: 'behind', asOf: r.as_of }
  if (!r.built || r.pending || r.as_of === null) return { state: 'updating', asOf: r.as_of }
  return { state: 'current', asOf: r.as_of }
}

// ── Project totals for a list, from the rollup (issue 751) ───────────────────

/**
 * Whole project totals on the /projects cards (and their sparklines) and on My usage's
 * project rows read their SETTLED days from the daily rollup and today live, with a note
 * saying how current they are (the product owner's ruling on issue 751, 22 Nov 2026).
 *
 * Why: a project total spans everyone whose usage lands on the project, and the live lane
 * works out each of their rows one by one. In the volume gate that was 1.7 s for the totals
 * and 1.2 s more for the sparklines, with one person's default on one project; 12.5 s on
 * dev.
 *
 * The SAME money: the rollup's cells are sums of the lane's own rows at a grain that keeps
 * project, basis and day (server/workers/usage-rollup.ts, cellsSelect), so once it has
 * caught up the totals are the lane's to the cent, and the project page (which reads its
 * assigned part from the same rollup) agrees with the card.
 *
 * NOT A PROOF. No gate covers every contributor's rows (see {@link completeProjectSpend}),
 * so the figure is as of the rollup's last run, and a caller that opts in MUST show
 * {@link projectTotalsFreshness} beside it. A reader that pages a person (the budget alert)
 * or edits a budget must not opt in.
 *
 * `settledThrough` is always the day before the request's UTC day: today is still filling,
 * and is read live.
 */
export interface ProjectTotalsBasis {
  readonly settledThrough: string
  readonly todayUtc: string
}

/**
 * The basis for these windows, or null to read them live: the rollup has never been built,
 * or holds none of the window's settled days (a restored or truncated table keeps its marker until the worker sees
 * the wipe; it would simply be short), or a rebuild for EVERYONE is waiting on the
 * window's days (a Microsoft price set or changed: the live lane prices at read, the rollup
 * only once rebuilt, so a card would mix the two), or a window starts before the rollup's
 * refresh horizon (REFRESH_DAYS), beyond which nothing regenerates its days, or the window
 * has no whole settled day to take from it. One statement, asked once per request.
 */
// why(invariant): pastHorizon skips only the two horizon checks (the rest stand): an older day is kept current by the worker's write signals and rebuild requests (usage-rollup-lane.md R11/R12), as the report beside the owner's cards relies on, so cards that show projectTotalsFreshness may opt in; a reader that pages a person (the budget alert) or edits a budget must not.
export async function projectTotalsBasis(
  db: AnyDb,
  nowIso: string,
  window: SpendWindow,
  options?: { pastHorizon?: boolean },
): Promise<ProjectTotalsBasis | null> {
  const pastHorizon = options?.pastHorizon === true
  const todayUtc = utcDayOf(nowIso)
  const todayStart = Date.parse(`${todayUtc}T00:00:00.000Z`)
  const basis = { settledThrough: utcDayOf(new Date(todayStart - 86_400_000).toISOString()), todayUtc }
  const horizon = todayStart - REFRESH_DAYS * 86_400_000
  if (!pastHorizon && Date.parse(window.startIso) < horizon) return null
  const bounds = splitBounds(basis, window)
  if (!bounds || bounds.rollupTo === null) return null
  const insideSweep = pastHorizon
    ? sql`TRUE`
    : sql`${window.startIso}::timestamptz >= (${todayUtc}::date - LEAST(${REFRESH_DAYS}::int, COALESCE(
               (SELECT CASE WHEN value ~ '^[0-9]+$' THEN value::int END FROM kv_store
                 WHERE mount = 'usage-rollup' AND key = ${WIDE_DAYS_KEY}), ${LEGACY_WIDE_DAYS}::int)))::timestamp AT TIME ZONE 'UTC'`
  const [r] = [
    ...(await db.execute<{ usable: boolean }>(sql`
      SELECT EXISTS (SELECT 1 FROM kv_store WHERE mount = 'usage-rollup' AND key = 'backfill-complete')
         -- Inside the width the last sweep regenerated (WIDE_DAYS_KEY; absent = a sweep from
         -- before the width moved to REFRESH_DAYS), not only inside REFRESH_DAYS above.
         AND ${insideSweep}
         -- Holds any of the window's settled days. MIN from the window's start is answered
         -- from an index on day; an EXISTS over the range was
         -- planned as a sequential scan of the per-person table (volume gate, issue 751).
         AND (SELECT MIN(rd.day) FROM usage_rollup_daily rd WHERE rd.day >= ${bounds.rollupFrom}::date)
               <= ${bounds.rollupTo}::date
         AND NOT EXISTS (SELECT 1 FROM usage_rollup_rebuild b
                          WHERE b.people IS NULL
                            AND LEAST(b.first_day, COALESCE(b.rewind_day, b.first_day)) <= ${bounds.rollupTo}::date
                            AND b.last_day >= ${bounds.rollupFrom}::date) AS usable`)),
  ]
  return r?.usable ? basis : null
}

/**
 * The rows of these projects in a window as `{ rows, where }` for `FROM ${rows} u ..
 * WHERE ${where}`: the lane, or on a basis the rollup's settled cells plus today's live
 * rows. The columns are the ones the project readers use, as in {@link oneProjectRowsSql}.
 */
function projectsRowsSql(
  ids: readonly string[] | null | undefined,
  window: SpendWindow,
  basis: ProjectTotalsBasis | null | undefined,
  ownLive?: ProjectSpendOptions['ownLive'],
): { rows: SQL; where: SQL } {
  const live = { rows: LANE, where: sql`${windowPredicate(window)} AND ${projectPredicate(ids)}` }
  // Every project (the budget alert's scan) never opts in; it is here for the type only.
  if (!ids) return live
  if (!basis) {
    // why(perf): with nothing settled yet (the first UTC day of a month) there is no rollup basis, but the window is all live, so the live arm still reads the caller's own rows from their resolved copy; the plain lane resolved a busy person's whole day row by row.
    const own = ownLive?.gate ? splitBounds(ownLive.gate, window) : null
    return own && own.rollupTo === null && own.liveFrom === window.startIso
      ? { rows: sql`(${liveProjectArm(ids, own.liveFrom, window.endIso, ownLive)})`, where: sql`TRUE` }
      : live
  }
  const bounds = splitBounds(basis, window)
  if (!bounds || bounds.rollupTo === null) return live
  return {
    rows: sql`(
      SELECT rd.teammate_id, rd.project_id, rd.tool, (rd.day::timestamp AT TIME ZONE 'UTC') AS ts_event,
             rd.cost_usd, rd.tokens, rd.model, rd.usage_provenance, rd.model_gap_reason, rd.activity,
             rd.basis, rd.assignment_id, rd.credits
        FROM ${rollupLive} rd
       WHERE rd.project_id = ANY(${uuidList(ids)})
         AND rd.day >= ${bounds.rollupFrom}::date AND rd.day <= ${bounds.rollupTo}::date
      UNION ALL
      ${liveProjectArm(ids, bounds.liveFrom, window.endIso, ownLive)}
    )`,
    where: sql`TRUE`,
  }
}

function liveProjectArm(
  ids: readonly string[],
  liveFrom: string,
  endIso: string,
  ownLive: ProjectSpendOptions['ownLive'],
): SQL {
  const arm = (from: SQL, who: SQL) => sql`
      SELECT lv.teammate_id, lv.project_id, lv.tool, lv.ts_event,
             lv.cost_usd, lv.tokens, lv.model, lv.usage_provenance, lv.model_gap_reason, lv.activity,
             lv.basis, lv.assignment_id, lv.credits
        FROM ${from} lv
       WHERE ${laneOnProjectsSql(ids, sql`lv`)}${who}
         AND lv.ts_event >= ${liveFrom}::timestamptz AND lv.ts_event < ${endIso}::timestamptz`
  const copy = ownLive ? liveCopyRows(ownLive.gate, ownLive.teammateId, liveFrom, endIso) : null
  if (!copy || !ownLive) return arm(LANE, sql``)
  // why(perf): a busy person is most of their projects' live rows; the copy already holds them resolved, so only the other members' rows go through the lane
  return sql`${arm(copy, sql``)}
      UNION ALL
      ${arm(LANE, sql` AND lv.teammate_id IS DISTINCT FROM ${ownLive.teammateId}::uuid`)}`
}

const uuidList = (ids: readonly string[]): SQL =>
  sql`ARRAY[${sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}]::uuid[]`

/**
 * How current each project's total read on a {@link ProjectTotalsBasis} is, by the rules of
 * {@link projectAssignedFreshness} applied to everybody whose usage is on the project, not
 * only assigned usage: `behind` when the rollup's worker has not finished a run for
 * ASSIGNED_BEHIND_AFTER_MINUTES, `updating` when the rollup was never built or a rebuild or
 * refresh is waiting for someone whose usage is on the project in the window (or for
 * everyone), else `current`. `asOf` is the start of the last successful run.
 *
 * Who counts: people the rollup holds on the project in the window, and people whose
 * default or assignment places usage there on those days. Somebody whose first usage on
 * the project came after the last run is in no line yet: that is the routine lag `asOf`
 * discloses, as on the project page.
 *
 * Also `updating`, for every project of the page, while the worker's last run left
 * signalled slices for the next (its SLICES_DEFERRED_KEY marker). The worker caps how many
 * slices a run rebuilds, so after a large re-pull of history a day can stay stale for
 * several runs while `asOf` moves on; without this the note would claim those days are as
 * of the later run. The marker is estate-wide: it cannot say which project the days touch.
 *
 * One statement for every project of the page. A project id absent from the map has no
 * note (none is asked for an empty list).
 */
// why(invariant): unitIds adds Business Units keyed by their own id (the rollup's people on the unit, and people placed in or below it), so a unit card that reads untagged usage is qualified too.
export async function projectTotalsFreshness(
  db: AnyDb,
  projectIds: readonly string[],
  window: SpendWindow,
  unitIds: readonly string[] = [],
): Promise<Map<string, ProjectAssignedFreshness>> {
  if (projectIds.length === 0 && unitIds.length === 0) return new Map()
  const from = utcDayOf(window.startIso)
  // The window's exclusive end as a day: a mid-day end (month to date) includes its own day.
  const end = new Date(window.endIso)
  const midnight = end.toISOString().slice(10) === 'T00:00:00.000Z'
  const toExclusive = utcDayOf(midnight ? window.endIso : new Date(end.getTime() + 86_400_000).toISOString())
  const rows = await db.execute<{
    project_id: string
    built: boolean
    pending: boolean
    as_of: string | null
    run_recent: boolean
  }>(sql`
    WITH ids AS (SELECT unnest(${uuidList([...projectIds, ...unitIds])}) AS pid),
    people AS MATERIALIZED (
      SELECT i.pid, ef.teammate_id
        FROM unnest(${uuidList(projectIds)}) AS i(pid)
        JOIN usage_effective ef ON ef.shares @> jsonb_build_array(jsonb_build_object('p', i.pid))
       WHERE ef.period && daterange(${from}::date, ${toExclusive}::date)
      UNION
      SELECT rd.project_id, rd.teammate_id
        FROM ${rollupLive} rd
       WHERE rd.project_id = ANY(${uuidList(projectIds)})
         AND rd.day >= ${from}::date AND rd.day < ${toExclusive}::date
      UNION
      SELECT rd.cost_owning_unit_id, rd.teammate_id
        FROM ${rollupLive} rd
       WHERE rd.cost_owning_unit_id = ANY(${uuidList(unitIds)})
         AND rd.day >= ${from}::date AND rd.day < ${toExclusive}::date
      UNION
      SELECT anc.id, t.id
        FROM org_unit anc
        JOIN org_unit tou ON anc.path @> tou.path AND tou.region_id = anc.region_id
        JOIN teammate t ON t.org_unit_id = tou.id
       WHERE anc.id = ANY(${uuidList(unitIds)})
    ), run AS (
      SELECT MAX(started_at) AS as_of
        FROM worker_run
       WHERE worker_name = 'usage-rollup' AND status = 'success'
    ), state AS (
      SELECT EXISTS (SELECT 1 FROM kv_store
                      WHERE mount = 'usage-rollup' AND key = 'backfill-complete') AS built,
             -- A request for everyone that still has days in the window.
             (EXISTS (SELECT 1 FROM usage_rollup_rebuild b
                       WHERE b.people IS NULL
                         AND LEAST(b.first_day, COALESCE(b.rewind_day, b.first_day)) < ${toExclusive}::date
                         AND b.last_day >= ${from}::date)
              OR EXISTS (SELECT 1 FROM kv_store
                          WHERE mount = 'usage-rollup' AND key = ${SLICES_DEFERRED_KEY})) AS everyone_pending
    )
    SELECT i.pid::text AS project_id,
           st.built,
           (st.everyone_pending
            OR EXISTS (SELECT 1 FROM usage_rollup_rebuild b
                        WHERE b.people IS NOT NULL
                          AND LEAST(b.first_day, COALESCE(b.rewind_day, b.first_day)) < ${toExclusive}::date
                          AND b.last_day >= ${from}::date
                          AND b.people && ARRAY(SELECT p.teammate_id FROM people p WHERE p.pid = i.pid))
            OR EXISTS (SELECT 1 FROM usage_rollup_refresh f
                        WHERE f.teammate_id IN (SELECT p.teammate_id FROM people p WHERE p.pid = i.pid))) AS pending,
           to_char(run.as_of AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS as_of,
           COALESCE(run.as_of > now() - make_interval(mins => ${ASSIGNED_BEHIND_AFTER_MINUTES}), FALSE) AS run_recent
      FROM ids i CROSS JOIN run CROSS JOIN state st
  `)
  const out = new Map<string, ProjectAssignedFreshness>()
  for (const r of [...rows]) {
    // The order of projectAssignedFreshness: a stopped worker will not work a waiting change in.
    const f: ProjectAssignedFreshness =
      r.as_of !== null && !r.run_recent
        ? { state: 'behind', asOf: r.as_of }
        : !r.built || r.pending || r.as_of === null
          ? { state: 'updating', asOf: r.as_of }
          : { state: 'current', asOf: r.as_of }
    out.set(r.project_id, f)
  }
  return out
}

/**
 * The page's one line (product owner, 22 Nov 2026): the least current of the projects
 * shown, so one current card cannot speak for a page with a card behind. `behind` before
 * `updating` before `current`; the instant is the rollup's last run, the same for all.
 * Null when there is nothing to qualify.
 */
export function pageTotalsFreshness(
  states: Iterable<ProjectAssignedFreshness>,
): ProjectAssignedFreshness | null {
  const rank = { behind: 2, updating: 1, current: 0 } as const
  let worst: ProjectAssignedFreshness | null = null
  for (const f of states) if (!worst || rank[f.state] > rank[worst.state]) worst = f
  return worst
}

// ── Grain 1: the project total (THE function) ────────────────────────────────

/**
 * Σ complete §A spend per project over a window, across ALL teammates.
 *
 * THE definition of "project spend" — the project header, the /projects cards,
 * the cost-centre owner's project list, the budget editor and the budget alert
 * all read this and nothing else. It includes what the people tagged, what
 * their own defaults place and what assignments place (`assignedUsd` says how
 * much of it is the last). Rows with a NULL `project_id` are excluded:
 * untagged, pooled and unplaced arm-3 spend belong to no project budget (see
 * {@link completeProjectMemberLaneExclusions} for how the last of those is
 * surfaced instead of dropped).
 *
 * Returns a Map keyed by project id. A project with no spend in the window is
 * ABSENT from the map — callers default to 0.
 */
/*
 * NO GATE PARAMETER, and the type is the enforcement.
 *
 * A RollupGate certifies ONE teammate's settled days. This function totals a
 * project across ALL of them, so no gate that exists can cover its rows: a
 * colleague's late write or pending re-home cannot close the caller's proof,
 * and a split read here would serve their stale rollup rows behind it.
 *
 * It briefly took one anyway, defaulted to null, with no caller passing it —
 * dead code holding the door open for a future caller to do the unsafe thing
 * under a proof that looked reassuring. Removed rather than documented: a
 * signature that cannot express the mistake is worth more than a comment
 * asking people not to make it.
 */
export async function completeProjectSpend(
  db: AnyDb,
  window: SpendWindow,
  opts: ProjectSpendOptions = {},
): Promise<Map<string, ProjectSpendTotals>> {
  if (opts.projectIds && opts.projectIds.length === 0) return new Map()
  const src = projectsRowsSql(opts.projectIds, window, opts.rollup, opts.ownLive)
  return projectSpendTotals(db, opts.spans ? { rows: src.rows, where: sql`${src.where} AND ${ownSpanPredicate(opts.spans)}` } : src, window)
}

// why(invariant): the three arrays travel as text parameters and are cast in SQL, so a list of any length is one statement with three parameters.
function ownSpanPredicate(spans: NonNullable<ProjectSpendOptions['spans']>): SQL {
  const ids = sql.param(spans.map((x) => x.projectId))
  const from = sql.param(spans.map((x) => x.startIso))
  const to = sql.param(spans.map((x) => x.endIso))
  return sql`EXISTS (
    SELECT 1 FROM unnest(${ids}::text[]::uuid[], ${from}::text[]::timestamptz[], ${to}::text[]::timestamptz[]) AS own_span(project_id, span_from, span_to)
     WHERE own_span.project_id = u.project_id AND u.ts_event >= own_span.span_from AND u.ts_event < own_span.span_to
  )`
}

/** {@link completeProjectSpend}'s one statement, over the rows it is given under the alias `u`. */
async function projectSpendTotals(
  db: AnyDb,
  src: { rows: SQL; where: SQL },
  window: SpendWindow,
): Promise<Map<string, ProjectSpendTotals>> {
  const rows = await db.execute<{
    project_id: string
    cost_usd: string
    tokens: string
    otel_usd: string
    reconciled_usd: string
    assigned_usd: string
    assigned_people: number
    assigned_other_people: number
    m365_credits: string | null
    m365_unpriced_credits: string | null
    m365_unpriced_months: string[] | null
  }>(sql`
    -- The Microsoft credit price once per month of the window, not once per row
    -- (issue 741): public.m365_credit_usd depends on the day's month only, and per row
    -- it ran up to three times on each of 66,000 rollup rows of one project. Every row
    -- this statement reads is inside the window, so every row's month is here.
    WITH spend_project AS MATERIALIZED (
      -- The projects' leading units once, hashed, not looked up per row.
      SELECT p.id, p.cost_owning_unit_id FROM project p
    ),
    m365_month AS MATERIALIZED (
      SELECT m::date AS month, public.m365_credit_usd(m::date) IS NULL AS unpriced
        FROM generate_series(date_trunc('month', ${window.startIso}::timestamptz AT TIME ZONE 'UTC'),
                             date_trunc('month', ${window.endIso}::timestamptz AT TIME ZONE 'UTC'),
                             interval '1 month') m
    )
    -- Summed per (project, month, person, basis, provenance) first, by hashing (issue
    -- 741): the people counts below need no finer grain and the price test depends on
    -- the month only, so every figure is the same as over the rows, money to the cent.
    -- Counting distinct people over the 67,000 raw rows sorted them all.
    , g AS (
      -- why(perf): byte order skips locale comparisons; under a deterministic database collation it forms the same groups
      SELECT u.project_id, mm.month, mm.unpriced, u.teammate_id,
             u.basis COLLATE "C" AS basis, u.usage_provenance COLLATE "C" AS usage_provenance,
             -- IS TRUE: a NULL comparison is "not from another unit", as FILTER reads it.
             (${assignedFromOtherUnit(sql`spend_p.cost_owning_unit_id`)}) IS TRUE AS other_unit,
             SUM(u.credits) AS credits,
             -- Only credits above zero can be unpriced (m365UnpricedCreditsSql).
             SUM(u.credits) FILTER (WHERE u.credits > 0) AS pos_credits,
             SUM(u.cost_usd) AS cost_usd,
             SUM(u.tokens) AS tokens
        FROM ${src.rows} u
        ${ASSIGNED_HOME_JOIN}
        -- The project's leading unit from one join, not a lookup per row.
        LEFT JOIN spend_project spend_p ON spend_p.id = u.project_id
        LEFT JOIN m365_month mm ON mm.month = date_trunc('month', (u.ts_event AT TIME ZONE 'UTC'))::date
       WHERE ${src.where}
       GROUP BY 1, 2, 3, 4, 5, 6, 7
    )
    SELECT g.project_id::text AS project_id,
           COALESCE(SUM(g.credits), 0)::text AS m365_credits,
           -- As m365UnpricedCreditsSql and m365UnpricedMonthSql, with the month's price looked up above.
           COALESCE(SUM(CASE WHEN g.pos_credits > 0 AND g.unpriced THEN g.pos_credits END), 0)::text AS m365_unpriced_credits,
           array_agg(DISTINCT to_char(g.month, 'YYYY-MM'))
             FILTER (WHERE g.pos_credits > 0 AND g.unpriced) AS m365_unpriced_months,
           COALESCE(SUM(g.cost_usd), 0)::text AS cost_usd,
           COALESCE(SUM(g.tokens), 0)::text AS tokens,
           COALESCE(SUM(g.cost_usd) FILTER (WHERE g.usage_provenance = 'otel-emitted'), 0)::text AS otel_usd,
           COALESCE(SUM(g.cost_usd) FILTER (WHERE g.usage_provenance = 'api-reconciled'), 0)::text AS reconciled_usd,
           COALESCE(SUM(g.cost_usd) FILTER (WHERE g.basis = 'assigned'), 0)::text AS assigned_usd,
           (COUNT(DISTINCT g.teammate_id) FILTER (WHERE g.basis = 'assigned'))::int AS assigned_people,
           (COUNT(DISTINCT g.teammate_id) FILTER (WHERE g.other_unit))::int AS assigned_other_people
      FROM g
     GROUP BY g.project_id
  `)
  return new Map(
    [...rows].map((r) => [
      r.project_id,
      {
        costUsd: num(r.cost_usd),
        tokens: num(r.tokens),
        otelUsd: num(r.otel_usd),
        reconciledUsd: num(r.reconciled_usd),
        assignedUsd: num(r.assigned_usd),
        assignedPeople: Number(r.assigned_people ?? 0),
        assignedOtherUnitPeople: Number(r.assigned_other_people ?? 0),
        ...optM365(m365DisclosureOf(r)),
      },
    ]),
  )
}

/** `{ m365 }` when there is a disclosure, else nothing: no key in a body without Microsoft. */
function optM365(d: M365Disclosure | undefined): { m365?: M365Disclosure } {
  return d ? { m365: d } : {}
}

/** One row of the PROJECT AXIS — a project, the untagged bucket, or the remainder. */
export interface ProjectAxisSpend {
  /**
   * The project, or NULL for the rows in scope that carry no project claim (the
   * "Untagged" bucket). Present only when the caller's scope admits NULL-project
   * rows: a scope expressed over `p` (e.g. `p.cost_owning_unit_id = …`) excludes
   * them by construction, so that shape never yields a null key.
   *
   * Also NULL on the REMAINDER row — distinguish the two on
   * {@link remainderProjects}, never on this field alone, or the remainder gets
   * labelled "Untagged" and the axis claims nobody tagged the money it folded.
   */
  projectId: string | null
  /** `display_name` (falling back to `code`); NULL on the untagged/remainder rows. */
  label: string | null
  /**
   * The project's own `code` — NULL on the untagged bucket and on the folded
   * remainder, which name no single project.
   *
   * It rides the axis because `/projects/{code}` is keyed on the CODE while this
   * axis keys on the id (developer pages D29): a driver row that cannot name its
   * target renders as plain text, and without the code EVERY project row would
   * be plain text on a surface whose whole point is that it drills.
   */
  code: string | null
  costUsd: number
  /**
   * How many ranked-out projects this row folds: 0 on a real project row and on
   * the untagged bucket, > 0 on the single remainder row. Label it with
   * {@link projectAxisRemainderLabel}.
   */
  remainderProjects: number
  /**
   * What the no-project bucket is made of (zero on every other row). The bucket
   * holds up to three different things and a reader can act on each differently:
   *
   *   {@link notTaggableUsd}    usage that can never be put on a project (the
   *                              chat app, the coding agent): nothing to do;
   *   {@link notBrokenDownUsd}  Claude Code and Copilot usage of people who have
   *                              never signed in (mig 0181), from
   *                              {@link notBrokenDownPeople} people: nobody can
   *                              tag it until they sign in or are assigned;
   *   the rest of `costUsd`      usage a signed-in person could tag and has not:
   *                              "untagged", the only part that word is for.
   */
  notTaggableUsd: number
  notBrokenDownUsd: number
  notBrokenDownPeople: number
  /**
   * On a project row: the part of `costUsd` assignments placed on it, from how
   * many people, and how many of those are in another Business Unit than the
   * one leading the project (see {@link ProjectSpendTotals}). Zero on the
   * no-project bucket and on the folded remainder.
   */
  assignedUsd: number
  assignedPeople: number
  assignedOtherUnitPeople: number
}

/**
 * Max PROJECT rows a driver axis returns before the tail is folded into ONE
 * explicit remainder row.
 *
 * The whole-company project axis has NO natural bound — it groups every project
 * in the estate — and it is now the DEFAULT axis on all three scopes, so the
 * largest scope became the unbounded one the moment the default flipped.
 * 50 is the driver table's main-body scale (the ranked-bar chart above it shows
 * 10), and it is the DEFAULT rather than an opt-in parameter: a bound that each
 * caller has to remember is a bound the next caller will not have.
 *
 * A READABILITY bound on a ranked list, not a restriction on what a caller may
 * see: the folded tail is written into the file as an explicit row, and the
 * surfaces whose job is to show the whole population read
 * `completeProjectAxisPopulation` instead.
 */
export const PROJECT_AXIS_ROW_CAP = 50

/** Stable row key for the folded tail — never a project id. */
export const PROJECT_AXIS_REMAINDER_KEY = '__all_other_projects__'

/**
 * The remainder row's label. One vocabulary, one place, so every surface that
 * folds a project tail says it in the same words.
 */
export function projectAxisRemainderLabel(projects: number): string {
  return `(all other — ${projects} project${projects === 1 ? '' : 's'})`
}

/**
 * Σ complete §A spend GROUPED BY project across an arbitrary scope — the
 * project DRIVER axis, at every reporting grain that has one.
 *
 * The sibling of {@link completeProjectSpend} for the axis question rather than
 * the budget question: it keys on the project but keeps the rows the budget
 * function deliberately drops, so a caller whose rows must SUM BACK to a scope
 * headline (consistency contract §6.3) gets the untagged remainder as an
 * explicit row instead of a silent shortfall.
 *
 * ── ONE COPY, THREE SCOPES, AND THE CLAMP IS THE WHOLE DIFFERENCE ────────────
 * `scope` is a code-constructed SQL predicate over the lane alias `u` AND/OR the
 * LEFT-JOINed `project` alias `p`. Which alias it names is not a stylistic
 * choice — it decides which arms of the lane survive (mig 0101):
 *
 *   over `u`  (region / org-unit / whole-company): every arm in scope. NULL
 *             `project_id` rows fall into the untagged bucket, so the rows sum
 *             back to the scope's own usage total.
 *   over `p`  (a cost centre's projects): the PROJECT's stable home, which is
 *             also the basis of the allocation denominator. Arm 2 rows carry a
 *             NULL `cost_owning_unit_id` BY CONSTRUCTION while carrying a real
 *             `project_id`, so clamping a cost centre on the USAGE row's
 *             `cost_owning_unit_id` instead would delete every reconciled dollar
 *             from the axis — at today's adoption, most of it.
 *
 * Rows sum back to whatever total the caller derives FROM THESE ROWS; they do
 * not sum back to a headline computed on a different clamp, and a caller that
 * pairs the `p` clamp with a `u`-clamped headline is asserting an identity that
 * does not hold (see `CostCentreLaneResidual` for the terms between them).
 *
 * ── RANKED AND CAPPED ────────────────────────────────────────────────────────
 * At most {@link PROJECT_AXIS_ROW_CAP} PROJECT rows come back; the rest are
 * folded into ONE named remainder row — see {@link projectAxisRows}. THIS is the
 * ranked seam every exploratory driver table reads, and its cap is what the
 * whole-company default axis depends on.
 *
 * A scope where the list IS the population (one cost centre) must NOT read this
 * with a bigger `limit` — it reads {@link completeProjectAxisPopulation}, so the
 * ranked seam keeps its meaning on every other surface.
 */
export async function completeProjectAxisSpend(
  db: AnyDb,
  window: SpendWindow,
  opts: { scope: SQL; limit?: number; source?: ProjectAxisSource },
): Promise<ProjectAxisSpend[]> {
  return projectAxisRows(db, window, {
    scope: opts.scope,
    limit: opts.limit ?? PROJECT_AXIS_ROW_CAP,
    source: opts.source,
  })
}

/**
 * Σ complete §A spend GROUPED BY project across a scope, **UNCAPPED** — every
 * project in the scope, no ranking cut, no folded remainder row.
 *
 * ── WHY THIS IS A SEPARATE FUNCTION AND NOT A BIGGER CAP ─────────────────────
 * {@link completeProjectAxisSpend} is a RANKED seam: its answer is "the projects
 * that are burning this scope, and one named row for everything else". That is
 * the right answer for a whole-company or regional driver table, where the axis
 * groups every project in the estate and the reader is exploring. Raising its
 * cap to serve one scope would change what the seam MEANS for every other
 * surface reading it — the largest scope would quietly become the unbounded one
 * again, which is the exact regression {@link PROJECT_AXIS_ROW_CAP} exists to
 * prevent.
 *
 * This variant answers a different question, and only where that question is
 * asked: at a single cost centre, the list **is** the population. A top-N there
 * hides the row the owner opened the page to find, and the folded "(all other —
 * N projects)" row is not a thing they can act on — they own each of those
 * projects individually. So: no cap, and the caller states on its face that the
 * list is complete.
 *
 * Bound in practice by the SCOPE, not by a limit: pass a predicate that clamps
 * to one cost centre (or an equally narrow set). Handing this a whole-company
 * clamp would ship the estate to render one table — use the ranked seam there.
 *
 * The untagged bucket (a NULL `projectId` row) still appears when the caller's
 * clamp admits NULL-project rows, exactly as in the ranked seam, so the rows
 * still sum back to the caller's own headline. `remainderProjects` is 0 on every
 * row this returns — there is no folded tail to name.
 */
export async function completeProjectAxisPopulation(
  db: AnyDb,
  window: SpendWindow,
  opts: { scope: SQL; source?: ProjectAxisSource },
): Promise<ProjectAxisSpend[]> {
  return projectAxisRows(db, window, { ...opts, limit: null })
}

/**
 * The one project-axis query, ranked-and-capped or uncapped.
 *
 * ── RANKED AND CAPPED IN SQL, WITH THE TAIL NAMED (limit != null) ────────────
 * At most `limit` PROJECT rows come back; the rest are folded into ONE remainder
 * row (`remainderProjects > 0`) so the axis still SUMS BACK to its headline.
 * Ranking and truncation happen in the DATABASE — the whole-company scope groups
 * every project in the estate, and shipping all of them to JS to render (or to
 * throw away) is the work of the estate to draw one table. The untagged bucket
 * is NEVER folded into the remainder: it is not a project, and "(all other — N
 * projects)" must not be the label on money nobody tagged.
 *
 * With `limit === null` the rank filter and the tail row are BOTH absent, not
 * merely widened — so a caller cannot end up with a remainder row of zero
 * projects, and `remainderProjects` is 0 everywhere.
 *
 * `source: 'rollup'` swaps only the FROM and the window translation
 * (usage-rollup-lane.md R5b.2). Both sources leave provisional sessions out
 * (the rollup is built from the resolved view), so there is no filter here to
 * keep equivalent. {@link ProjectAxisSource} says who may opt in.
 */
async function projectAxisRows(
  db: AnyDb,
  window: SpendWindow,
  opts: {
    scope: SQL
    limit: number | null
    source?: ProjectAxisSource
  },
): Promise<ProjectAxisSpend[]> {
  const source: ProjectAxisSource = opts.source ?? 'view'
  if (source === 'rollup') {
    assertUtcMidnight(window.startIso, 'startIso')
    assertUtcMidnight(window.endIso, 'endIso')
  }
  const axisLane = source === 'rollup' ? ROLLUP : LANE
  const axisWindow = source === 'rollup' ? rollupWindowPredicate(window) : windowPredicate(window)
  const limit = opts.limit
  // Both fragments are absent together: an uncapped run has no rank cut AND no
  // folded tail, so "capped" is one decision, not two that can disagree.
  const capFilter = limit != null ? sql`WHERE rn <= ${limit}` : sql``
  const tailRow =
    limit != null
      ? sql`
    UNION ALL
    -- The folded tail: one row, always last, carrying its own count so the
    -- label can name what it hides instead of a silent shortfall.
    SELECT NULL, NULL, NULL, COALESCE(SUM(cost_usd), 0)::text, COUNT(*)::int, 1,
           COALESCE(SUM(cost_usd), 0), '0', '0', 0, '0', 0, 0
      FROM ranked WHERE rn > ${limit}
     HAVING COUNT(*) > 0`
      : sql``
  const rows = await db.execute<{
    project_id: string | null
    label: string | null
    code: string | null
    cost_usd: string
    remainder_projects: number
    not_taggable_usd: string
    not_broken_down_usd: string
    not_broken_down_people: number
    assigned_usd: string
    assigned_people: number
    assigned_other_people: number
  }>(sql`
    WITH grouped AS (
      SELECT p.id AS project_id,
             COALESCE(p.display_name, p.code) AS label,
             p.code AS code,
             COALESCE(SUM(u.cost_usd), 0) AS cost_usd,
             -- What the no-project bucket is made of (mig 0181). Read on that
             -- bucket only: a project row reports zero below, whatever provider
             -- usage an assignment or a default placed on it.
             COALESCE(SUM(u.cost_usd) FILTER (WHERE ${NOT_TAGGABLE_USAGE}), 0) AS not_taggable_usd,
             COALESCE(SUM(u.cost_usd) FILTER (WHERE ${NOT_BROKEN_DOWN_USAGE}), 0) AS not_broken_down_usd,
             COUNT(DISTINCT u.teammate_id) FILTER (WHERE ${NOT_BROKEN_DOWN_USAGE}) AS not_broken_down_people,
             -- What assignments placed on the project (issue 676): shown as its
             -- own part of a project row, with the people from other units.
             COALESCE(SUM(u.cost_usd) FILTER (WHERE u.basis = 'assigned'), 0) AS assigned_usd,
             COUNT(DISTINCT u.teammate_id) FILTER (WHERE u.basis = 'assigned') AS assigned_people,
             COUNT(DISTINCT u.teammate_id) FILTER (
               WHERE ${assignedFromOtherUnit(sql`p.cost_owning_unit_id`)}) AS assigned_other_people
        FROM ${axisLane} u
        LEFT JOIN project p ON p.id = u.project_id
        ${ASSIGNED_HOME_JOIN}
       WHERE ${axisWindow}
         AND ${opts.scope}
       GROUP BY p.id, p.display_name, p.code, p.cost_owning_unit_id
    ),
    ranked AS (
      -- Ranked over PROJECTS only; the untagged bucket is excluded here and
      -- re-joined below so a cap can never swallow it.
      SELECT g.*,
             ROW_NUMBER() OVER (ORDER BY g.cost_usd DESC NULLS LAST, g.label, g.project_id) AS rn
        FROM grouped g
       WHERE g.project_id IS NOT NULL
    )
    SELECT project_id::text AS project_id, label, code, cost_usd::text AS cost_usd,
           0 AS remainder_projects, 0 AS tail, cost_usd AS sort_usd,
           '0' AS not_taggable_usd, '0' AS not_broken_down_usd, 0 AS not_broken_down_people,
           assigned_usd::text AS assigned_usd, assigned_people::int AS assigned_people,
           assigned_other_people::int AS assigned_other_people
      FROM ranked ${capFilter}
    UNION ALL
    SELECT NULL, NULL, NULL, cost_usd::text, 0, 0, cost_usd,
           not_taggable_usd::text, not_broken_down_usd::text, not_broken_down_people::int,
           '0', 0, 0
      FROM grouped WHERE project_id IS NULL${tailRow}
     -- sort_usd is the NUMERIC amount: ordering on the ::text cost_usd would rank
     -- "9.00" above "100.00" (lexicographic) and quietly mis-rank the whole axis.
     ORDER BY tail, sort_usd DESC NULLS LAST, label
  `)
  return [...rows].map((r) => ({
    projectId: r.project_id,
    label: r.label,
    code: r.code,
    costUsd: num(r.cost_usd),
    remainderProjects: Number(r.remainder_projects ?? 0),
    notTaggableUsd: num(r.not_taggable_usd),
    notBrokenDownUsd: num(r.not_broken_down_usd),
    notBrokenDownPeople: Number(r.not_broken_down_people ?? 0),
    assignedUsd: num(r.assigned_usd),
    assignedPeople: Number(r.assigned_people ?? 0),
    assignedOtherUnitPeople: Number(r.assigned_other_people ?? 0),
  }))
}

/** {@link completeProjectSpend} for ONE project, defaulted to a zero row. */
export async function completeOneProjectSpend(
  db: AnyDb,
  projectId: string,
  window: SpendWindow,
  opts: OneProjectReadOptions = {},
): Promise<ProjectSpendTotals> {
  const byProject =
    opts.assigned === 'rollup'
      ? await projectSpendTotals(db, oneProjectRowsSql(projectId, window, 'rollup', opts.own), window)
      : await completeProjectSpend(db, window, { projectIds: [projectId] })
  return (
    byProject.get(projectId) ?? {
      costUsd: 0,
      tokens: 0,
      otelUsd: 0,
      reconciledUsd: 0,
      assignedUsd: 0,
      assignedPeople: 0,
      assignedOtherUnitPeople: 0,
    }
  )
}

// ── Grain 2: per member ──────────────────────────────────────────────────────

/**
 * Per-person contribution to ONE project — the SAME lane and window as
 * {@link completeProjectSpend}. It covers what each person put there themselves
 * (a tag, their own default); what assignments placed is the other half of
 * {@link completeProjectPeople}, one line per assignment and never per
 * person. The two together foot to the headline above them:
 *   Σ members + Σ assigned lines = completeProjectSpend().costUsd.
 * Cost-per-active-day is derived by the caller from `activeDays` (AEUF's
 * intensity metric) rather than duplicated in SQL.
 */
export async function completeProjectSpendByMember(
  db: AnyDb,
  projectId: string,
  window: SpendWindow,
  opts: OneProjectReadOptions = {},
): Promise<ProjectMemberSpend[]> {
  const src = oneProjectRowsSql(projectId, window, opts.assigned, opts.own)
  const rows = await db.execute<{
    teammate_id: string
    display_name: string | null
    email: string
    cost_usd: string
    tokens: string
    active_days: string
    last_event: string | null
  }>(sql`
    SELECT u.teammate_id::text AS teammate_id,
           MAX(t.display_name) AS display_name,
           MAX(t.email) AS email,
           COALESCE(SUM(u.cost_usd), 0)::text AS cost_usd,
           COALESCE(SUM(u.tokens), 0)::text AS tokens,
           COUNT(DISTINCT (u.ts_event AT TIME ZONE 'UTC')::date)::text AS active_days,
           ${memberLastEventSql(
             projectId,
             sql`u.teammate_id`,
             sql`MAX(u.ts_event) FILTER (WHERE ${src.exact})`,
             sql`MAX((u.ts_event AT TIME ZONE 'UTC')::date) FILTER (WHERE NOT (${src.exact}))`,
           )}::text AS last_event
      FROM ${src.rows} u
      JOIN teammate t ON t.id = u.teammate_id
     WHERE ${src.where}
       AND u.basis <> 'assigned'
     GROUP BY u.teammate_id
     ORDER BY SUM(u.cost_usd) DESC
  `)
  return [...rows].map((r) => ({
    teammateId: r.teammate_id,
    displayName: r.display_name,
    email: r.email,
    costUsd: num(r.cost_usd),
    tokens: num(r.tokens),
    activeDays: num(r.active_days),
    lastEvent: r.last_event,
  }))
}

/**
 * A project's people table in ONE read: each person's own contribution (as
 * {@link completeProjectSpendByMember}) and what each assignment placed, one
 * line per assignment, largest first, no person in it. One read because the two
 * are one question about the same rows (who put this here, and how), and a
 * page's statements are a recorded budget (tests/volume/routes.ts).
 */
export async function completeProjectPeople(
  db: AnyDb,
  projectId: string,
  window: SpendWindow,
  opts: OneProjectReadOptions = {},
): Promise<{ members: ProjectMemberSpend[]; assigned: ProjectAssignedSpend[] }> {
  const src = oneProjectRowsSql(projectId, window, opts.assigned, opts.own)
  const rows = await db.execute<{
    kind: 'member' | 'assigned'
    id: string
    display_name: string | null
    email: string | null
    cost_usd: string
    tokens: string
    active_days: string | null
    last_event: string | null
    people: number | null
  }>(sql`
    WITH person_day AS (
      -- Per person and UTC day first, by hashing (issue 741): the active days are then a
      -- count of these groups, not a distinct count that sorted every raw row. The sums
      -- and the last event are the same over the groups as over the rows.
      SELECT u.teammate_id,
             (u.basis = 'assigned') AS assigned,
             CASE WHEN u.basis = 'assigned' THEN u.assignment_id END AS assignment_id,
             (u.ts_event AT TIME ZONE 'UTC')::date AS day,
             SUM(u.cost_usd) AS cost_usd,
             SUM(u.tokens) AS tokens,
             MAX(u.ts_event) AS last_event,
             -- A member's day cells from the member gate (issue 768) carry the day, not an
             -- instant: kept apart so the member line can look its instant up.
             MAX(u.ts_event) FILTER (WHERE ${src.exact}) AS last_exact,
             bool_or(NOT (${src.exact})) AS cell_day
        FROM ${src.rows} u
       WHERE ${src.where}
       GROUP BY u.teammate_id, 2, 3, 4
    ),
    cell AS MATERIALIZED (
      -- Per person, their own usage and each assignment's apart.
      SELECT teammate_id, assigned, assignment_id,
             COALESCE(SUM(cost_usd), 0) AS cost_usd,
             COALESCE(SUM(tokens), 0) AS tokens,
             COUNT(*) AS active_days,
             MAX(last_event) AS last_event,
             MAX(last_exact) AS last_exact,
             MAX(day) FILTER (WHERE cell_day) AS last_cell_day
        FROM person_day
       GROUP BY teammate_id, assigned, assignment_id
    )
    SELECT 'member' AS kind, c.teammate_id::text AS id, t.display_name, t.email,
           c.cost_usd::text AS cost_usd, c.tokens::text AS tokens,
           c.active_days::text AS active_days,
           ${memberLastEventSql(projectId, sql`c.teammate_id`, sql`c.last_exact`, sql`c.last_cell_day`)}::text AS last_event,
           NULL::int AS people, c.cost_usd AS sort_usd
      FROM cell c
      JOIN teammate t ON t.id = c.teammate_id
     WHERE NOT c.assigned
    UNION ALL
    SELECT 'assigned', c.assignment_id::text, NULL, NULL,
           SUM(c.cost_usd)::text, SUM(c.tokens)::text,
           NULL, MAX(c.last_event)::text,
           COUNT(DISTINCT c.teammate_id)::int, SUM(c.cost_usd)
      FROM cell c
     WHERE c.assigned
     GROUP BY c.assignment_id
     ORDER BY kind DESC, sort_usd DESC, id
  `)
  const members: ProjectMemberSpend[] = []
  const assigned: ProjectAssignedSpend[] = []
  for (const r of [...rows]) {
    if (r.kind === 'member')
      members.push({
        teammateId: r.id,
        displayName: r.display_name,
        email: r.email ?? '',
        costUsd: num(r.cost_usd),
        tokens: num(r.tokens),
        activeDays: num(r.active_days),
        lastEvent: r.last_event,
      })
    else
      assigned.push({
        assignmentId: r.id,
        people: Number(r.people ?? 0),
        costUsd: num(r.cost_usd),
        tokens: num(r.tokens),
        lastEvent: r.last_event,
      })
  }
  return { members, assigned }
}

/**
 * The UTC days in the window on which ONE project carries usage somebody TAGGED
 * to it (`basis` own-tag, or before-basis: tagged before bases were recorded).
 * For a reader that compares the lane with a source holding tagged usage only
 * (the OTel aggregate behind the burn card's advisory figure): a day that has
 * only usage an assignment or a default placed is not a day that source could
 * hold, so it must not count as one it is missing.
 */
export async function completeProjectTaggedDays(
  db: AnyDb,
  projectId: string,
  window: SpendWindow,
  opts: OneProjectReadOptions = {},
): Promise<Set<string>> {
  const src = oneProjectRowsSql(projectId, window, opts.assigned, opts.own)
  const rows = await db.execute<{ day: string }>(sql`
    SELECT DISTINCT (u.ts_event AT TIME ZONE 'UTC')::date::text AS day
      FROM ${src.rows} u
     WHERE ${src.where}
       AND u.basis IN ('own-tag', 'before-basis')
  `)
  return new Set([...rows].map((r) => r.day))
}

// ── Grain 3: per activity ────────────────────────────────────────────────────

/**
 * Per-activity mix for ONE project — same lane and window, so the donut foots
 * to the headline. `activity` reaches this lane on BOTH taggable arms (mig
 * 0113); a row that carries none (arm 3 always) takes the kind of work of the
 * assignment that placed it, when that assignment names one.
 */
export async function completeProjectSpendByActivity(
  db: AnyDb,
  projectId: string,
  window: SpendWindow,
  opts: OneProjectReadOptions = {},
): Promise<ProjectActivitySpend[]> {
  const src = oneProjectRowsSql(projectId, window, opts.assigned, opts.own)
  const rows = await db.execute<{ activity: string | null; cost_usd: string; tokens: string }>(sql`
    SELECT NULLIF(u.activity, '') AS activity,
           COALESCE(SUM(u.cost_usd), 0)::text AS cost_usd,
           COALESCE(SUM(u.tokens), 0)::text AS tokens
      FROM ${src.rows} u
     WHERE ${src.where}
     GROUP BY NULLIF(u.activity, '')
     ORDER BY SUM(u.cost_usd) DESC
  `)
  return [...rows].map((r) => ({
    activity: r.activity,
    costUsd: num(r.cost_usd),
    tokens: num(r.tokens),
  }))
}

// why(invariant): the project model readers read the lane from the archive floor up and the rollup, by the same project_id, below it.
function projectModelRowsSql(
  projectId: string,
  window: SpendWindow,
  assigned: ProjectAssignedSource | undefined,
  own: ProjectOwnGate | null | undefined,
): { rows: SQL; where: SQL } {
  if (assigned === 'rollup') {
    const src = oneProjectRowsSql(projectId, window, 'rollup', own ?? null, true)
    return { rows: src.rows, where: src.where }
  }
  const floorTs = sql`((${PROVIDER_ARCHIVE_FLOOR_SQL})::timestamp AT TIME ZONE 'UTC')`
  return {
    rows: sql`(
      SELECT l.ts_event, l.cost_usd, l.tokens, l.model, l.usage_provenance, l.model_gap_reason
        FROM ${LANE} l
       WHERE ${laneOnProjectsSql([projectId], sql`l`)}
         AND l.ts_event >= ${window.startIso}::timestamptz AND l.ts_event < ${window.endIso}::timestamptz
         AND l.ts_event >= ${floorTs}
      UNION ALL
      SELECT (r.day::timestamp AT TIME ZONE 'UTC'), r.cost_usd, r.tokens, r.model, r.usage_provenance, r.model_gap_reason
        FROM ${rollupLive} r
       WHERE r.project_id = ${projectId}::uuid
         AND r.day < ${PROVIDER_ARCHIVE_FLOOR_SQL}
         AND (r.day::timestamp AT TIME ZONE 'UTC') >= ${window.startIso}::timestamptz
         AND (r.day::timestamp AT TIME ZONE 'UTC') < ${window.endIso}::timestamptz
    )`,
    where: sql`TRUE`,
  }
}

// ── Grain 4: the model axis (the project page's mix + stacked series) ────────

/**
 * Per-model mix for ONE project over a RESOLVED window — the project page's
 * `mix.by_model`, reading THE lane (arms 1+2 via `project_id`) instead of the
 * OTel-only `attribution_aggregate` (07-model-axis D7): a tagged fill day's
 * measured models (mig 0123 children, fanned out by mig 0124) appear beside
 * the emitted ones, so the mix stops contradicting the headline it sits under.
 *
 * Two generalisations from the donut era (developer-pages W3 D27.4):
 *
 *  1. WINDOW (r1-H9): takes the page's resolved `[startIso, endIso)` bounds —
 *     month or custom, the same window as the hero — instead of a trailing
 *     30/90-day parameter, so the breakdown can never sit beside a
 *     differently-windowed headline.
 *  2. SHAPE: rows are REASON-TYPED, keyed/labelled through the ONE classifier
 *     (`modelDriverKey`/`modelDriverLabel`, shared/reports/model-attribution.ts)
 *     and folded by that key exactly like the reporting model axis — a named
 *     model merges across provenances; remainders stay one row PER REASON so
 *     the Top-models coverage footer can price each reason separately. The
 *     ONE-shared-bucket fold this replaces was the composition DONUT's
 *     contract ("this is a composition donut, not the Top-models card"); the
 *     donut dies under fix 3 and the Top-models treatment takes over.
 *     `ModelSplitPanel`'s classifier sends every `__`-sentinel key to the
 *     footer, so a remainder can never become a category row.
 *
 * Its Σ is the headline's: the same lane, so the same rows (r3-H2) — the panel
 * divides by the mix's own Σ, and a Σ that counted money the headline above it
 * does not would be two totals on one card.
 */
export async function completeProjectModelMix(
  db: AnyDb,
  projectId: string,
  window: SpendWindow,
  opts: OneProjectReadOptions = {},
): Promise<ProjectModelRow[]> {
  const src = projectModelRowsSql(projectId, window, opts.assigned, opts.own)
  const rows = await db.execute<{
    model: string | null
    usage_provenance: string | null
    gap_reason: string | null
    tokens: string
    cost_usd: string
  }>(sql`
    SELECT u.model, u.usage_provenance, u.model_gap_reason AS gap_reason,
           COALESCE(SUM(u.tokens), 0)::text AS tokens,
           COALESCE(SUM(u.cost_usd), 0)::text AS cost_usd
      FROM ${src.rows} u
     WHERE ${src.where}
     GROUP BY u.model, u.usage_provenance, u.model_gap_reason
  `)
  // FOLD BY DRIVER KEY (the engine/drivers.ts model-axis idiom): a named model
  // can arrive on more than one provenance and must be ONE row; remainder keys
  // are provenance+reason-scoped and never collide.
  const byKey = new Map<
    string,
    { key: string; label: string; usd: number; tokens: number; gap_reason: string | null }
  >()
  for (const r of [...rows]) {
    const key = modelDriverKey(r.model, r.usage_provenance, r.gap_reason)
    const cur = byKey.get(key)
    if (cur) {
      cur.usd += num(r.cost_usd)
      cur.tokens += num(r.tokens)
    } else {
      byKey.set(key, {
        key,
        label: modelDriverLabel(r.model, r.usage_provenance, r.gap_reason),
        usd: num(r.cost_usd),
        tokens: num(r.tokens),
        gap_reason: r.model ? null : (r.gap_reason ?? null),
      })
    }
  }
  return [...byKey.values()]
    .sort((a, b) => b.usd - a.usd || a.label.localeCompare(b.label))
    .map((r) => ({
      key: r.key,
      label: r.label,
      cost_usd: r.usd.toFixed(2),
      tokens: r.tokens,
      gap_reason: r.gap_reason,
    }))
}

/**
 * Per-day × per-model spend for ONE project — `series_by_model` (the daily
 * burn stack), same lane, same resolved window (r1-H9) and the SAME
 * reason-aware fold as {@link completeProjectModelMix}, so the stack's keys
 * are exactly the mix's labels (the page passes the mix's label order as
 * `keyOrder`; a key the mix does not name would be silently dropped from the
 * stack). Day-ordered like the aggregate read it replaced; gap days absent.
 *
 * The same rows as the mix and the headline (r3-H2/r4-H2): this stack is a
 * per-day DECOMPOSITION of the headline above it.
 */
export async function completeProjectModelSeries(
  db: AnyDb,
  projectId: string,
  window: SpendWindow,
  opts: OneProjectReadOptions = {},
): Promise<ModelDaySpend[]> {
  const src = projectModelRowsSql(projectId, window, opts.assigned, opts.own)
  const rows = await db.execute<{
    day: string
    model: string | null
    usage_provenance: string | null
    gap_reason: string | null
    cost_usd: string
  }>(sql`
    SELECT (u.ts_event AT TIME ZONE 'UTC')::date::text AS day,
           u.model, u.usage_provenance, u.model_gap_reason AS gap_reason,
           SUM(u.cost_usd)::text AS cost_usd
      FROM ${src.rows} u
     WHERE ${src.where}
     GROUP BY 1, u.model, u.usage_provenance, u.model_gap_reason
     ORDER BY 1
  `)
  // Fold per (day, label) with the reason-aware label, mirroring the mix's
  // fold. Insertion order preserves the SQL's day ordering.
  const byKey = new Map<string, { day: string; model: string; cost: number }>()
  for (const r of [...rows]) {
    const model = modelDriverLabel(r.model, r.usage_provenance, r.gap_reason)
    const key = `${r.day}\u0000${model}`
    const cur = byKey.get(key)
    if (cur) cur.cost += num(r.cost_usd)
    else byKey.set(key, { day: r.day, model, cost: num(r.cost_usd) })
  }
  return [...byKey.values()].map((r) => ({
    day: r.day,
    model: r.model,
    cost_usd: opts.exact ? String(r.cost) : r.cost.toFixed(2),
  }))
}

/**
 * {@link completeProjectModelSeries} over two windows in ONE read (issue 741): My project's
 * page window and its burn card's trailing window overlap almost entirely. The series is
 * per UTC day, so when both windows start and end on a UTC midnight, the series over
 * their span, cut by day, is row for row what each read alone returns. Any other window
 * (a custom range cut inside a day) reads twice, as before.
 */
export async function completeProjectModelSeriesPair(
  db: AnyDb,
  projectId: string,
  a: SpendWindow,
  b: SpendWindow,
  opts: OneProjectReadOptions = {},
): Promise<[ModelDaySpend[], ModelDaySpend[]]> {
  const midnight = (iso: string) => /T00:00:00(\.0+)?Z$/.test(iso)
  if (![a.startIso, a.endIso, b.startIso, b.endIso].every(midnight)) {
    return Promise.all([
      completeProjectModelSeries(db, projectId, a, opts),
      completeProjectModelSeries(db, projectId, b, opts),
    ])
  }
  const day = (iso: string) => iso.slice(0, 10)
  const span: SpendWindow = {
    startIso: day(a.startIso) <= day(b.startIso) ? a.startIso : b.startIso,
    endIso: day(a.endIso) >= day(b.endIso) ? a.endIso : b.endIso,
  }
  const all = await completeProjectModelSeries(db, projectId, span, opts)
  const cut = (w: SpendWindow) => all.filter((r) => r.day >= day(w.startIso) && r.day < day(w.endIso))
  return [cut(a), cut(b)]
}

/**
 * Per-model mix for ONE TEAMMATE over a RESOLVED window — the /usage
 * Top-models panel's rows (developer-pages W2 D20). Same lane, same
 * reason-typed remainder folding as {@link completeProjectModelMix}, scoped by
 * `teammate_id` over arms 1+2+3 (arm 3 carries a teammate even though it
 * carries no project), and taking the page's resolved `[startIso, endIso)`
 * bounds (r1-H9) so the panel and its denominator always follow the window.
 *
 * Returns the rows PLUS the mix's own Σ — the denominator every figure in the
 * panel divides by (`ModelSplitPanel.denominatorUsd` is "the RESPONSE's own
 * headline for this axis", never the page headline).
 */
export async function completeTeammateModelMix(
  db: AnyDb,
  teammateId: string,
  window: SpendWindow,
  gate: RollupGate | null = null,
): Promise<{ rows: ProjectModelRow[]; totalUsd: number }> {
  // Same aliased source swap as completeProjectSpend: model, usage_provenance
  // and model_gap_reason are all in the rollup grain, so the GROUP BY is
  // answerable on both arms and the query's meaning is untouched.
  const mb = gate ? splitBounds(gate, window) : null
  // why(invariant): below the provider archive floor the lane holds no model detail, so those days are read from the rollup, which keeps its model rows; the lane and the live view are read only from the floor up.
  const floorTs = sql`((${PROVIDER_ARCHIVE_FLOOR_SQL})::timestamp AT TIME ZONE 'UTC')`
  const archivedArm = sql`
        SELECT r.teammate_id, r.model, r.usage_provenance, r.model_gap_reason, r.tokens, r.cost_usd,
               (r.day::timestamp AT TIME ZONE 'UTC') AS ts_event
          FROM ${rollupLive} r
         WHERE r.teammate_id = ${teammateId}::uuid
           AND r.day < ${PROVIDER_ARCHIVE_FLOOR_SQL}
           AND (r.day::timestamp AT TIME ZONE 'UTC') >= ${window.startIso}::timestamptz
           AND (r.day::timestamp AT TIME ZONE 'UTC') <  ${window.endIso}::timestamptz`
  const mixSource = gate && mb
    ? sql`(
        ${settledArm(mb, sql`SELECT r.teammate_id, r.model, r.usage_provenance, r.model_gap_reason, r.tokens, r.cost_usd,
               (r.day::timestamp AT TIME ZONE 'UTC') AS ts_event
          FROM ${rollupLive} r
         WHERE r.day >= ${mb.rollupFrom}::date
           AND r.day <= ${mb.rollupTo}::date
           AND r.day >= ${PROVIDER_ARCHIVE_FLOOR_SQL}`)}
        SELECT v.teammate_id, v.model, v.usage_provenance, v.model_gap_reason, v.tokens, v.cost_usd, v.ts_event
          FROM ${liveRows(gate, teammateId, mb.liveFrom, window.endIso)} v
         WHERE v.ts_event >= ${mb.liveFrom}::timestamptz
           AND v.ts_event <  ${window.endIso}::timestamptz
           AND v.ts_event >= ${floorTs}
        UNION ALL${archivedArm}
      )`
    : sql`(
        SELECT v.teammate_id, v.model, v.usage_provenance, v.model_gap_reason, v.tokens, v.cost_usd, v.ts_event
          FROM ${LANE} v
         WHERE v.teammate_id = ${teammateId}::uuid
           AND v.ts_event >= ${floorTs}
        UNION ALL${archivedArm}
      )`
  const rows = await db.execute<{
    model: string | null
    usage_provenance: string | null
    gap_reason: string | null
    tokens: string
    cost_usd: string
  }>(sql`
    SELECT u.model, u.usage_provenance, u.model_gap_reason AS gap_reason,
           COALESCE(SUM(u.tokens), 0)::text AS tokens,
           COALESCE(SUM(u.cost_usd), 0)::text AS cost_usd
      FROM ${mixSource} u
     WHERE u.teammate_id = ${teammateId}::uuid
       -- On the BOUNDS, not the gate: see completeProjectSpend above.
       AND ${mb ? sql`TRUE` : windowPredicate(window)}
     GROUP BY u.model, u.usage_provenance, u.model_gap_reason
  `)
  // Fold by driver key (the engine/drivers.ts model-axis idiom): a named model
  // merges across provenances; remainder keys are provenance+reason-scoped and
  // never collide — one row PER REASON, so the coverage footer prices each.
  const byKey = new Map<
    string,
    { key: string; label: string; usd: number; tokens: number; gap_reason: string | null }
  >()
  for (const r of [...rows]) {
    const key = modelDriverKey(r.model, r.usage_provenance, r.gap_reason)
    const cur = byKey.get(key)
    if (cur) {
      cur.usd += num(r.cost_usd)
      cur.tokens += num(r.tokens)
    } else {
      byKey.set(key, {
        key,
        label: modelDriverLabel(r.model, r.usage_provenance, r.gap_reason),
        usd: num(r.cost_usd),
        tokens: num(r.tokens),
        gap_reason: r.model ? null : (r.gap_reason ?? null),
      })
    }
  }
  const folded = [...byKey.values()].sort(
    (a, b) => b.usd - a.usd || a.label.localeCompare(b.label),
  )
  return {
    rows: folded.map((r) => ({
      key: r.key,
      label: r.label,
      cost_usd: r.usd.toFixed(2),
      tokens: r.tokens,
      gap_reason: r.gap_reason,
    })),
    totalUsd: folded.reduce((a, r) => a + r.usd, 0),
  }
}

// ── Grain 5: per day (the /projects card sparklines) ─────────────────────────

/** One day of a project's windowed daily spend (gap days absent). */
export interface ProjectDaySpend {
  day: string
  costUsd: number
}

/**
 * Per-day §A spend for MANY projects in ONE round trip — the /projects card
 * sparklines (developer-pages W3 D26): the same lane and window
 * as the card's MTD figure ({@link completeProjectSpend}), so the shape
 * drawn under the number is the number's own shape, not the OTel-only
 * rollup's. A project with no spend in the window is absent from the map.
 */
export async function completeProjectDailySpend(
  db: AnyDb,
  window: SpendWindow,
  opts: ProjectSpendOptions = {},
): Promise<Map<string, ProjectDaySpend[]>> {
  if (opts.projectIds && opts.projectIds.length === 0) return new Map()
  const src = projectsRowsSql(opts.projectIds, window, opts.rollup, opts.ownLive)
  const rows = await db.execute<{ project_id: string; day: string; cost_usd: string }>(sql`
    SELECT u.project_id::text AS project_id,
           (u.ts_event AT TIME ZONE 'UTC')::date::text AS day,
           COALESCE(SUM(u.cost_usd), 0)::text AS cost_usd
      FROM ${src.rows} u
     WHERE ${src.where}
     GROUP BY u.project_id, 2
     ORDER BY 2
  `)
  const out = new Map<string, ProjectDaySpend[]>()
  for (const r of [...rows]) {
    const list = out.get(r.project_id) ?? []
    list.push({ day: r.day, costUsd: num(r.cost_usd) })
    out.set(r.project_id, list)
  }
  return out
}

export interface ProjectCostCell {
  projectId: string
  day: string
  tool: string
  kindOfWork: string | null
  costUsd: number
}

// why(invariant): same lane, window and rows as completeProjectSpend, so a project's cells sum to its costUsd; live lane, never the rollup.
export async function completeProjectCostCells(
  db: AnyDb,
  projectIds: readonly string[],
  window: SpendWindow,
): Promise<ProjectCostCell[]> {
  if (projectIds.length === 0) return []
  const src = projectsRowsSql(projectIds, window, null)
  const rows = await db.execute<{
    project_id: string
    day: string
    tool: string
    kind: string | null
    cost_usd: string
  }>(sql`
    SELECT u.project_id::text AS project_id,
           (u.ts_event AT TIME ZONE 'UTC')::date::text AS day,
           u.tool,
           -- why(security): only a label from the activity_type list leaves the building; free text a person typed could carry anything, so it goes out as 'other'.
           CASE
             WHEN NULLIF(btrim(u.activity), '') IS NULL THEN NULL
             WHEN EXISTS (
               SELECT 1 FROM activity_type at_k
                 JOIN project pk ON pk.id = u.project_id
                WHERE at_k.is_active
                  AND lower(btrim(at_k.label)) = lower(btrim(u.activity))
                  AND (at_k.region_id IS NULL OR at_k.region_id = pk.region_id)
             ) THEN lower(btrim(u.activity))
             ELSE 'other'
           END AS kind,
           COALESCE(SUM(u.cost_usd), 0)::text AS cost_usd
      FROM ${src.rows} u
     WHERE ${src.where}
     GROUP BY 1, 2, 3, 4
     ORDER BY 1, 2, 3, 4
  `)
  return [...rows].map((r) => ({
    projectId: r.project_id,
    day: r.day,
    tool: r.tool,
    kindOfWork: r.kind,
    costUsd: num(r.cost_usd),
  }))
}

// ── Grain 6: the caller's own contribution (the /projects list band) ─────────

/**
 * ONE teammate's per-project §A spend over a window (developer-pages W3 D25:
 * the "yours $X · N%" line and the list band's Σ). Same lane and window as the
 * project totals, so a caller's share cannot exceed the figure printed beside
 * it. It is the caller's OWN figure, so it includes what an assignment or their
 * default placed for them.
 * Projects none of the teammate's usage is on in the window are absent from the map.
 *
 * On a {@link ProjectTotalsBasis} (issue 751) it reads as the totals beside it do: settled
 * days from the rollup, today live. The share is then a slice of the very rows its total
 * sums, so it still cannot exceed it, and the page's "as of" covers both.
 */
export async function completeTeammateProjectSpend(
  db: AnyDb,
  teammateId: string,
  window: SpendWindow,
  basis?: ProjectTotalsBasis | null,
): Promise<Map<string, number>> {
  const bounds = basis ? splitBounds(basis, window) : null
  const rows = await db.execute<{ project_id: string; cost_usd: string }>(
    bounds && bounds.rollupTo !== null
      ? sql`
    SELECT x.project_id::text AS project_id, COALESCE(SUM(x.cost_usd), 0)::text AS cost_usd
      FROM (
        SELECT rd.project_id, rd.cost_usd
          FROM ${rollupLive} rd
         WHERE rd.teammate_id = ${teammateId}::uuid
           AND rd.project_id IS NOT NULL
           AND rd.day >= ${bounds.rollupFrom}::date AND rd.day <= ${bounds.rollupTo}::date
        UNION ALL
        SELECT u.project_id, u.cost_usd
          FROM ${LANE} u
         WHERE u.teammate_id = ${teammateId}::uuid
           -- lane-project-ok: one person's rows, which the person filter already bounds
           AND u.project_id IS NOT NULL
           AND u.ts_event >= ${bounds.liveFrom}::timestamptz AND u.ts_event < ${window.endIso}::timestamptz
      ) x
     GROUP BY x.project_id`
      : sql`
    SELECT u.project_id::text AS project_id,
           COALESCE(SUM(u.cost_usd), 0)::text AS cost_usd
      FROM ${LANE} u
     WHERE u.teammate_id = ${teammateId}::uuid
       -- lane-project-ok: one person's rows, which the person filter already bounds
       AND u.project_id IS NOT NULL
       AND ${windowPredicate(window)}
     GROUP BY u.project_id
  `,
  )
  return new Map([...rows].map((r) => [r.project_id, num(r.cost_usd)]))
}

// ── The excluded bucket: what a project total cannot carry ───────────────────

/**
 * Arm-3 spend by ONE project's members, during their membership window, that is
 * on no project — the money that is genuinely theirs, that nobody can tag and
 * that no assignment or default has placed. (Placed arm-3 spend is in the
 * figure of the project it was placed on.)
 *
 * NOT ADDITIVE across projects — see {@link ProjectLaneExclusions}.
 *
 * EXISTS rather than a JOIN: overlapping assignment windows for one member must
 * not multiply the same row into a phantom total (the same rule
 * `fetchUntaggedPressure` follows). Note that this de-duplicates WITHIN one
 * project only; the same dollar legitimately appears under every project the
 * member belongs to, which is what makes the figure non-additive.
 */
export async function completeProjectMemberLaneExclusions(
  db: AnyDb,
  projectId: string,
  window: SpendWindow,
): Promise<ProjectLaneExclusions> {
  const rows = await db.execute<{ cost_usd: string; tools: string[] | null }>(sql`
    SELECT COALESCE(SUM(u.cost_usd), 0)::text AS cost_usd,
           -- ORDER BY, not just DISTINCT. array_agg's output order is unspecified;
           -- DISTINCT happens to sort today as an implementation detail of how it
           -- dedupes, and this array is rendered into a sentence, so relying on that
           -- would put a snapshot's stability on an unpromised behaviour.
           array_agg(DISTINCT u.tool ORDER BY u.tool) AS tools
      FROM ${LANE} u
     WHERE u.usage_provenance = 'provider-usage'
       AND u.project_id IS NULL
       AND ${windowPredicate(window)}
       -- The project's people as a list: the EXISTS below admits no one else, and a
       -- list reaches every arm of the lane as an index condition on the person,
       -- where the correlated EXISTS reached none, and each arm's whole window was
       -- read to keep a few people's rows (Microsoft's person-days and the
       -- unaccounted lane, volume gate, issue 709).
       AND u.teammate_id = ANY (ARRAY(
             SELECT DISTINCT pa.teammate_id FROM project_assignment pa
              WHERE pa.project_id = ${projectId}::uuid))
       AND EXISTS (
             SELECT 1 FROM project_assignment pa
              WHERE pa.teammate_id = u.teammate_id
                AND pa.project_id = ${projectId}::uuid
                AND pa.effective @> u.ts_event
           )
  `)
  const r = [...rows][0]
  return { memberIngestOnlyUsd: num(r?.cost_usd), memberIngestOnlyTools: r?.tools ?? [] }
}

const ZERO_RESIDUAL: CostCentreLaneResidual = {
  burnUsd: 0,
  ingestOnlyUsd: 0,
  notBrokenDownUsd: 0,
  notBrokenDownPeople: 0,
  untaggedUsd: 0,
  foreignProjectUsd: 0,
  offCentreUsd: 0,
  memberUntaggedUsd: 0,
}

interface ResidualSource {
  rows: SQL
  where: SQL
}

// why(perf): on a basis the two statements read the rollup's settled days (current lens for the first, stamped for the second) summed per person, project and unit, plus today's live rows, instead of the lane over the whole window; the sums are the lane's.
function residualSources(
  ccs: SQL,
  window: SpendWindow,
  rollup: ProjectTotalsBasis | null | undefined,
): { scopedSource: ResidualSource; memberSource: ResidualSource } {
  const bounds = rollup ? splitBounds(rollup, window) : null
  if (!bounds || bounds.rollupTo === null) {
    const where = windowPredicate(window)
    return { scopedSource: { rows: LANE_CURRENT, where }, memberSource: { rows: LANE, where } }
  }
  const liveWhere = sql`lv.ts_event >= ${bounds.liveFrom}::timestamptz AND lv.ts_event < ${window.endIso}::timestamptz`
  const days = sql`r.day >= ${bounds.rollupFrom}::date AND r.day <= ${bounds.rollupTo}::date`
  return {
    scopedSource: {
      rows: sql`(
        SELECT r.teammate_id, r.project_id, r.cost_owning_unit_id, r.tool, r.usage_provenance,
               SUM(r.cost_usd) AS cost_usd
          FROM ${rollupCurrentLive} r
         WHERE ${days}
           -- why(perf): a superset in the base table's own indexed columns (stored unit, project, person), so the planner can use the indexes; the view's current unit is a CASE no index serves, and the outer WHERE applies the exact test.
           AND (r.stamped_cost_owning_unit_id = ANY(${ccs})
                OR r.project_id = ANY(ARRAY(SELECT pp.id FROM project pp WHERE pp.cost_owning_unit_id = ANY(${ccs})))
                OR r.teammate_id = ANY(ARRAY(
                     SELECT pt.id FROM teammate pt
                       JOIN v_org_unit_cost_owner pc ON pc.org_unit_id = pt.org_unit_id
                      WHERE pc.cost_owning_unit_id = ANY(${ccs}))))
         GROUP BY r.teammate_id, r.project_id, r.cost_owning_unit_id, r.tool, r.usage_provenance
        UNION ALL
        SELECT lv.teammate_id, lv.project_id, lv.cost_owning_unit_id, lv.tool, lv.usage_provenance, lv.cost_usd
          FROM ${LANE_CURRENT} lv
         WHERE ${liveWhere}
      )`,
      where: sql`TRUE`,
    },
    memberSource: {
      rows: sql`(
        SELECT r.teammate_id, r.project_id, r.cost_owning_unit_id, r.usage_provenance,
               SUM(r.cost_usd) AS cost_usd
          FROM ${rollupLive} r
         WHERE ${days}
           AND r.project_id IS NULL AND r.cost_owning_unit_id IS NULL
           AND r.usage_provenance <> 'provider-usage'
         GROUP BY r.teammate_id, r.project_id, r.cost_owning_unit_id, r.usage_provenance
        UNION ALL
        SELECT lv.teammate_id, lv.project_id, lv.cost_owning_unit_id, lv.usage_provenance, lv.cost_usd
          FROM ${LANE} lv
         WHERE ${liveWhere}
      )`,
      where: sql`TRUE`,
    },
  }
}

/**
 * The cost-centre→project sum-back (consistency contract §6.3) for MANY cost
 * centres in ONE round trip. See {@link CostCentreLaneResidual} for the identity
 * it closes; pass the SAME window the project figures used, or the identity is
 * being asserted across two different questions.
 *
 * Batched because the P&L card renders every cost centre a person owns, and a
 * per-centre call made the response N× a lane scan for no reason: the terms are
 * a GROUP BY on a set of ids, not N independent questions.
 *
 * A cost centre with no §A activity is ABSENT from the map — callers default to
 * {@link zeroCostCentreResidual}.
 */
export async function completeCostCentreProjectResiduals(
  db: AnyDb,
  costOwningUnitIds: readonly string[],
  window: SpendWindow,
  rollup?: ProjectTotalsBasis | null,
): Promise<Map<string, CostCentreLaneResidual>> {
  if (costOwningUnitIds.length === 0) return new Map()
  const ccs = sql`ARRAY[${sql.join(
    costOwningUnitIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}]`
  const { scopedSource, memberSource } = residualSources(ccs, window, rollup)

  /*
   * ONE row can belong to TWO of these cost centres at once — homed at A while
   * tagged to a project B leads is `foreignProject` for A and `offCentre` for B
   * — so the row is fanned out over its (at most two) candidate centres by the
   * LATERAL below rather than being assigned to one. A plain `GROUP BY
   * u.cost_owning_unit_id` would silently drop the second half of every
   * cross-centre pair, which is the exact money these terms exist to name.
   */
  const rows = await db.execute<{
    cou_id: string
    burn: string
    ingest_only: string
    not_broken_down: string
    not_broken_down_people: number
    untagged: string
    foreign_project: string
    off_centre: string
  }>(sql`
    WITH scoped AS (
      SELECT u.cost_usd,
             u.usage_provenance,
             u.tool,
             u.teammate_id,
             u.project_id,
             u.cost_owning_unit_id AS home_cou,
             p.cost_owning_unit_id AS proj_cou
        FROM ${scopedSource.rows} u
        LEFT JOIN project p ON p.id = u.project_id
       WHERE ${scopedSource.where}
         AND (u.cost_owning_unit_id = ANY(${ccs}) OR p.cost_owning_unit_id = ANY(${ccs}))
    )
    SELECT c.cc::text AS cou_id,
      COALESCE(SUM(s.cost_usd) FILTER (WHERE s.home_cou = c.cc), 0)::text AS burn,
      -- Provider usage ON NO PROJECT. What an assignment or a default placed is
      -- a project figure: it falls under the project terms below, which is what
      -- keeps the identity closed when people are assigned.
      COALESCE(SUM(s.cost_usd) FILTER (
        WHERE s.home_cou = c.cc AND s.project_id IS NULL
          AND s.usage_provenance = 'provider-usage'), 0)::text AS ingest_only,
      -- The part of that which is a taggable tool: usage of people who have
      -- never signed in (mig 0181). Not broken down yet, rather than untaggable.
      COALESCE(SUM(s.cost_usd) FILTER (
        WHERE s.home_cou = c.cc AND s.project_id IS NULL
          AND s.usage_provenance = 'provider-usage'
          AND s.tool NOT IN (${laneListSql(INGEST_ONLY_USAGE_TOOLS)})), 0)::text AS not_broken_down,
      (COUNT(DISTINCT s.teammate_id) FILTER (
        WHERE s.home_cou = c.cc AND s.project_id IS NULL
          AND s.usage_provenance = 'provider-usage'
          AND s.tool NOT IN (${laneListSql(INGEST_ONLY_USAGE_TOOLS)})))::int AS not_broken_down_people,
      COALESCE(SUM(s.cost_usd) FILTER (
        WHERE s.home_cou = c.cc AND s.project_id IS NULL
          AND s.usage_provenance <> 'provider-usage'), 0)::text AS untagged,
      COALESCE(SUM(s.cost_usd) FILTER (
        WHERE s.home_cou = c.cc AND s.project_id IS NOT NULL
          AND s.proj_cou IS DISTINCT FROM c.cc), 0)::text AS foreign_project,
      COALESCE(SUM(s.cost_usd) FILTER (
        WHERE s.proj_cou = c.cc AND s.home_cou IS DISTINCT FROM c.cc), 0)::text AS off_centre
      FROM scoped s
      CROSS JOIN LATERAL (
        SELECT DISTINCT x AS cc
          FROM unnest(ARRAY[s.home_cou, s.proj_cou]) AS x
         WHERE x = ANY(${ccs})
      ) c
     GROUP BY c.cc
  `)

  /*
   * The teammate-axis term, deliberately its OWN statement. It keys on the
   * spender's home cost centre — a dimension the identity query never joins —
   * so folding it in would widen that query's WHERE and let teammate-homed rows
   * leak into the project-homed terms.
   */
  const memberRows = await db.execute<{ cou_id: string; member_untagged: string }>(sql`
    SELECT home.id::text AS cou_id,
           COALESCE(SUM(u.cost_usd), 0)::text AS member_untagged
      FROM ${memberSource.rows} u
      JOIN teammate t ON t.id = u.teammate_id
      JOIN org_unit tou ON tou.id = t.org_unit_id
      LEFT JOIN LATERAL (
        SELECT anc.id FROM org_unit anc
         WHERE anc.path @> tou.path
           AND anc.is_cost_owning_unit
           AND anc.region_id = tou.region_id
         ORDER BY nlevel(anc.path) DESC
         LIMIT 1
      ) home ON TRUE
     WHERE ${memberSource.where}
       AND u.project_id IS NULL
       AND u.cost_owning_unit_id IS NULL
       AND u.usage_provenance <> 'provider-usage'
       AND home.id = ANY(${ccs})
     GROUP BY home.id
  `)
  const memberByCc = new Map([...memberRows].map((r) => [r.cou_id, num(r.member_untagged)]))

  const out = new Map<string, CostCentreLaneResidual>()
  for (const r of [...rows]) {
    out.set(r.cou_id, {
      burnUsd: num(r.burn),
      ingestOnlyUsd: num(r.ingest_only),
      notBrokenDownUsd: num(r.not_broken_down),
      notBrokenDownPeople: Number(r.not_broken_down_people ?? 0),
      untaggedUsd: num(r.untagged),
      foreignProjectUsd: num(r.foreign_project),
      offCentreUsd: num(r.off_centre),
      memberUntaggedUsd: memberByCc.get(r.cou_id) ?? 0,
    })
  }
  // A centre whose ONLY §A money is untagged has no row in the identity query
  // (nothing is homed to it and no project of its leads spent) — it must still
  // report that money rather than be absent.
  for (const [ccId, usd] of memberByCc) {
    if (!out.has(ccId)) out.set(ccId, { ...ZERO_RESIDUAL, memberUntaggedUsd: usd })
  }
  return out
}

/** The all-zero residual — what a cost centre with no §A activity reconciles to. */
export function zeroCostCentreResidual(): CostCentreLaneResidual {
  return { ...ZERO_RESIDUAL }
}

/** {@link completeCostCentreProjectResiduals} for ONE cost centre. */
export async function completeCostCentreProjectResidual(
  db: AnyDb,
  costOwningUnitId: string,
  window: SpendWindow,
): Promise<CostCentreLaneResidual> {
  const byCc = await completeCostCentreProjectResiduals(db, [costOwningUnitId], window)

  return byCc.get(costOwningUnitId) ?? zeroCostCentreResidual()
}
