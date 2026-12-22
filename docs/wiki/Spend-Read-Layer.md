# Spend Read Layer

**What this page is for.** It says how a spend figure is read, and where what each
provider can report is written down. Read it before adding a report, card or
export that shows spend.

## The rule

Spend is read through the typed functions in `server/usage/spend`. What a provider
can report is a field in `shared/usage/provider-capabilities.ts`. A reader never
queries a spend table and never branches on a provider name; it extends the module
or the table. Two ratchets enforce it (`tests/unit/usage/spend-readers-ratchet.test.ts`
and `provider-capabilities-ratchet.test.ts`): a new file naming a spend table or
view fails, and so does any count that grows. Counts only go down, and the readers
not yet moved are listed in the baselines beside the tests as `to-migrate`.

## The functions

Each takes a scope, a half-open UTC window and the server's clock
(`now`, `today`, `settledThrough`, resolved once by the caller, never by the module).
Each returns rows plus the archive-floor disclosure.

| function | answers | batch form |
|---|---|---|
| `spendModelMix` | money by model; a row with no model stays one row per reason | one project, a person or a clamp |
| `spendModelSeries` | money by day and model | several windows in one read |
| `spendBySurface` | Copilot CLI / IDE, code review and coding agent; a day that cannot be split returns as `unsplit`; with `totalsOnly` the database adds the person-days up and only the totals come back | one project or a person |
| `spendDaily` | money per day, partial for a day after the settled day | many projects in one read |
| `spendByProject` | money per project; money on no project is its own row | many projects |
| `spendByActivity` | money by kind of work, with the source's default applied | one project or a person |
| `tierExposure` | money, tokens and interactions by model tier and, for Anthropic, context window; the archive floor and its disclosure; the reason a row has no model | one finance scope and window, one snapshot |
| `spendByToolBasis` | money by tool and how it reached the project (tagged by session, own default project, and the others) | one project |
| `spendModelSeriesWithTaggedDays` | the series of two windows, the money by model over the first and the days of the second that hold tagged money, in one scan when the bounds allow | one project |

The Region report's Top models card reads `spendModelMix` with a clamp scope, so Copilot money is named by canonical model on a billed day. A day whose model split TokenScope does not hold stays one row with the reason `provider-day-grain`. The tier card's copy (unit, whether money is banded, the day-grain note) comes from the capability table (`exposureKind`, `exposureUnit`, `exposureNote`), never from a provider name. Billed copy for a source nothing can be billed for (every connected GitHub organisation NFR) comes from `notChargeableNote` through `server/billed/github-chargeability.ts`: "No chargeable Copilot organisation is connected, so there is no billed Copilot amount." It replaces "no bill received yet" and "N days not settled yet"; no billed figure changes.

The SQL is `complete-spend.ts`'s: the same settled rollup plus live view split, the
same archive floor, the same assignment and member-gate options. The module adds a
shared grouped read over those sources, never a second definition of spend.

**Scope** carries the existing admission inputs as they are: `projectIds`,
`teammateId`, a region or Business Unit `clamp` (`UsageScope`) and `people`
(`projectPeopleScopeExpr`).

**A row** holds `usd` (unrounded), `tokens`, `interactions`, `measured`,
`unpricedTokens`, `gaps` (a list of `{reason, usd}`) and `sources`. A row grouped
without `model` keeps its gaps by reason, so nothing is folded silently.

**Rounding** happens once, at the edge: `toCents` rounds one list; `allocateHierarchy`
cuts a person-day's ledger amount into surfaces and each surface into models, with
ties broken by key, so a card by model, a breakdown by surface and a day panel show
one amount. `toDriverRows` maps rows to the report `DriverRow`, with copy chosen from
the row's own gap.

## The project page's reads

The project page, its outlook, the close-out, the report and the spend lines read
through these functions; `toModelRows`, `toSeriesRows` and `toKindRows` give the
page rows, rounded once at the edge. A model row of a remainder carries `note`, the
capability copy for its gap (`gapNote`), so the day-grain footer shows for rows whose
gap says the day had no model detail and names no provider. A model has one key, so
Copilot money merges display names and ids ("GPT-6.1 Terra" and `gpt-6.1-terra`), and
the review model is "Copilot code review".

`spendByToolBasis` keeps the lane's basis but moves the money the reconciliation
placed by the person's default (`project_basis = 'default-project'`) from "tagged by
session" to "own default project"; the lane alone collapses both to one basis. The
older tail of the outlook (before the 62-day refresh window) is read from the rollup
and gets the same two corrections (`moveDefaultPlaced`, `applyDefaultActivityMove`).

`spendBySurface` with `byActivity` keeps the lane row's kind of work in each
person-day cell, and with `sourceDays` reads the rows the spend lines list (the person's
own money on the project, OTel excluded). The spend lines cut each Copilot source-day
into surface lines from those cells and keep the exact-cents allocation of the
day; a day the module returns as `unsplit` is one line with no surface.

## What a surface can and cannot split

`spendBySurface` returns interactive money as the lane's Copilot CLI money less
measured code review. A person-day is **unsplit**, and labelled neither review nor
interactive, when the provider priced the person and only named the surfaces used,
or when review is ahead of a stale rollup. The unsplit amount comes back as its own
row with the reason (`app-priced-day`, `stale-rollup`).

`spendByActivity` applies a source's `defaultActivity` (Copilot code review: Review)
at read time, and only to measured code-review rows whose person gave no kind of
work and no assignment gave one. A day the provider priced for the person and only
named the surfaces of (an App label) has no measured split, so it stays "Kind of work
not given". Nothing is written to the ledger.

## The capability table

One entry per source: Claude Code, the non-code Claude tools, Copilot CLI / IDE,
Copilot code review, Copilot coding agent, Codex, and Microsoft 365 Copilot. Each
states what the source **can** report, as conditions: `moneyGrain`, `modelMoney`
(`yes`, `no` or `when-billed`), `surfaces`, `tokens`, `sessionCost`, `taggable`,
`defaultActivity`, `chargeable` (`never`, `per-org-mode` or `always`) and its copy.
What a given row actually has comes from the row (`gaps`) and the org's Copilot
mode. A GitHub connected only through an NFR organisation is attributed-only: its
spend is read like any other, and `notChargeableNote` says why it is not billed.

The views still carry their own tool lists. The table generates the lists new module
SQL uses (`providerDayGrainToolsSql`, `ingestOnlyToolsSql`), and
`tests/integration/usage/provider-capabilities-drift.test.ts` reads the live
definitions of `v_complete_usage` and `v_resolved_usage` and fails when their tool
lists differ from the table's.

## How it is proved

`tests/integration/usage/spend-equivalence.test.ts` seeds a billed Copilot day split
by surface and model, a fallback day, a revised day, a split assignment, unpriced
tokens, a billed-only amount and an NFR organisation, and asserts every function
against independently computed amounts per person, project, model, surface and day,
against the complete-spend function it generalises, and against the provider-day
detail for the same model on the same day.
