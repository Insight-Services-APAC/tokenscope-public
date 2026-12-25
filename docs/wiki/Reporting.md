# Reporting — showback, chargeback, and what every number means

> **Status:** as-built reference + the bar new reporting work is audited
> against. Canonical model: §A / §B (see [Data Flow](Data-Flow.md)). Governing
> decisions: [ADR-0010](Design-Decisions.md#adr-0010--showback-and-chargeback) (showback vs chargeback) and [ADR-0011](Design-Decisions.md#adr-0011--provider-governance-is-data-not-configuration) (governance is data,
> not config).
>
> **Not everything here is built.** Anything not yet in the code is tagged
> inline as **[DESIGNED — not built]**. Treat a tagged row as the contract to
> build against, not as behaviour you can rely on today.

**If you are adding or changing a report, this page is the contract.** Views
are audited against it.

## 1. The two lenses

Every figure in TokenScope belongs to exactly one of two lenses. They answer
different questions for different audiences and **must never be summed
together**.

|           | **§A — Usage / attributed / showback**                                                                                                                                | **§B — Chargeback / billed**                                                                                                                  |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Question  | "What did we consume?"                                                                                                                                                | "What do we cross-charge?"                                                                                                                    |
| Audience  | Practice managers, region leaders, developers                                                                                                                         | Finance                                                                                                                                       |
| Includes  | **Everything genuine** — NFR, demo, exempt, personal subscriptions, every vendor and surface (mig 0101: every metered surface — see §6). Personal declarations add self-reported §A context without changing §B. | Only spend the organisation pays _and_ cross-charges                                                                                                   |
| Excludes  | Only quarantined telemetry ([ADR-0010](Design-Decisions.md#adr-0010--showback-and-chargeback) rule 2)                                                                                                                          | NFR / tracked provider spend; self-declared personal costs never enter the provider ledger                                                     |
| Source    | `v_complete_usage`                                                                                                                                                    | `v_finance_bill_chargeback` (Anthropic, per-teammate, daily) + `v_finance_copilot_pool_chargeback` (Copilot, pooled per Business Unit, monthly) |
| UI toggle | `Usage · attributed`                                                                                                                                                  | `Chargeback · billed`                                                                                                                         |

### The invariant

> **§A(metered) ≥ §B(metered), per lane.**

Within a **metered** lane, §A is provider usage truth and §B is a filtered
subset of money actually charged for that same consumption, so it is
arithmetically impossible for chargeable to exceed attributed usage. **If a
screen ever shows chargeable > attributed within a metered lane, that is a bug
in the views, not a data quirk** — it means §B is counting something §A cannot
see.

**The global form of this invariant is false, and must not be tested.** §B also
carries _fixed_ charges — `copilot-license` most importantly — which have no §A
consumption counterpart at all. An idle licensed seat legitimately yields §A = 0
and §B > 0. A global `§A ≥ §B` assertion therefore either fails permanently on
healthy data or, far worse, gets "fixed" by suppressing genuine licence cost,
which is real money disappearing from the books to satisfy a bad test.

So: compare **metered against metered**, excluding licence lanes, and guard it
with a test rather than with vigilance.

### What the `Chargeback · billed` toggle moves — including Top drivers

The toggle re-lenses the KPI hero, the §B cards and **Top drivers**:
`/reports/region/drivers?lane=chargeback` answers the selected lane, and every
response declares the lane of every money measure in `measureLanes` (the
CSV export stamps `lane=` in its header for the same reason — a spreadsheet
outlives the page).

| Drivers axis | `lane=usage` reads | `lane=chargeback` reads |
| --- | --- | --- |
| teammate · Business Unit (practice) · surface · model | `v_complete_usage` | `provider_usage_fact`, **per provider** |
| **budget** (`axis=project`) | `usage_rollup_daily` (mig 0138 — same seam SQL, rollup-sourced; ≤ one cadence behind the live view, item 13) | **`usage_rollup_daily` — same source both lanes, declared `attributed`** |

(`axis=model` is served but is not in the Top-drivers axis picker — it is the
dedicated Top models card's own fetch; see §2 Axis 1.)

**`region` is not a usage-lane drivers axis.** The whole-company view answers
"which region" once, in its own Regions cards; a saved `?axis=region` URL falls
back to `project` rather than 400-ing (`server/reporting/across-regions.ts`).
Only the billed lane carries a region axis — the billed engine (`BILLED_AXES`)
and the pooled-chargeback arm both group by `region_id`, which is what the
chargeback-by-region ranking is built on.

**The budget axis does not move.** It ranks projects on attributed usage in
both lanes. `provider_usage_fact` has no project column and the provider API has
no concept of a project (`target-state-data-architecture.md` §3 — only OTel
carries the session). The axis sums the tags the shipped attribution already
carries: OTel sessions **and** provider-recorded days (shadow fill, one row per
`(teammate, day, tool)` carrying one tagging decision). It names the unallocated
remainder, and an untagged teammate-day lands there **whole**.

**A project's bill-based figure lives on the project page.** Its
`Chargeback` lens reads `v_finance_project_overlay` (mig 0146). Per
`(teammate, UTC day, tool)`, the chargeable Anthropic bill `B` is split by
tagged share:

    charge(P) = B × weight(P) / Σ weights

- **Weights:** OTel tagged to P, untagged OTel, and worklist days tagged to P.
- **Weight population:** the same as the needs-tagging residual subtracts.
- **Untagged weight** stays untagged and is never charged to a project.

Every row is a bill dollar, and one cell's rows sum to `B`. Exempt bill and
Copilot (pooled per Business Unit) never reach a project.

**A billed figure is discriminated by provider before anything is summed.**
`provider_usage_fact.cost_usd` is BILLED money on an Anthropic row and gross AI
credit CONSUMPTION on a GitHub one (mig 0120's table comment). A billed axis
therefore returns one arm per provider, and the only cross-arm total published
is `billedLane.billedUsd`, which sums the billed-measure arms alone; consumption
rides `billedLane.consumptionUsd` beside it, never inside it, and renders muted.
`shared/reports/provider-measure.ts` is the single authority for which is which.

## 2. The three axes

A single dollar carries three independent properties. Every §A surface must
keep them distinguishable; conflating them drops genuine spend from showback
(see §6).

### Axis 1 — Provenance (how we learned of the spend)

| Value          | Meaning                                               | Example                                           |
| -------------- | ----------------------------------------------------- | ------------------------------------------------- |
| OTel-emitted   | A client emitted it to us directly                    | Claude Code from an enrolled instance             |
| API-reconciled | A provider API told us                                | GitHub Copilot `users-1-day`; Anthropic Analytics |
| Both           | Emitted _and_ corroborated — the healthy steady state | Claude Code under Claude Enterprise               |
| Provider-usage (mig 0101) | Genuine provider usage truth for a tool that can **never** be OTel-emitted or reconciled into a taggable record — the non-Code Claude surfaces, `copilot-agent` | Claude Chat, Claude Cowork; the GitHub coding agent |

`v_complete_usage` is built from this axis, as three `UNION ALL` arms carrying an
explicit `usage_provenance` column (`otel-emitted` \| `api-reconciled` \|
`provider-usage`): `attribution_record` (OTel) `UNION ALL` `unaccounted_usage`
(the API-minus-OTel gap, `max(0, API − OTel)` per teammate/day/tool) `UNION ALL`
the **ingest-only completeness arm** (mig 0101, reading `v_teammate_usage_daily`
filtered to the tools that can never reach the first two arms). The union
recovers usage **for every lane a provider API meters per teammate/day/tool**,
so §A reaches provider truth for all three provenances.

**The §A model split: every attributed dollar with a provider-reported model
wears it**, whatever its provenance. Arm 1 carries OTel's wire model per event.
Arm 2's residual carries the **stored subtraction split**: the reconciliation
writer computes `cap(max(0, API_model − OTel_model))` per model from
`provider_usage_fact` against the corroborated-OTel operand and stores it as
`unaccounted_usage_model` children (migs 0123/0124), which the view emits as
named-model rows. Arm 3 fans out against the provider's own
`provider_usage_fact` cost rows for the same (teammate, day, tool) key — a
whole-day observed read, no subtraction.

What cannot be named is a **reason-typed remainder**: one NULL-model row per
key, carrying `model_gap_reason` —

| reason | meaning |
|---|---|
| `provider-day-grain` | the key's money is a provider's and TokenScope holds only the day's total for it (for Copilot, read from the metrics report; GitHub billing, which prices each model, was not read for the day) |
| `awaiting-provider-detail` | no cost-bearing provider facts have landed for the key yet — transient, heals on the next hourly fact refresh |
| `unmodelled-provider-cost` | provider cost the source reported without a model left `Σ children < parent` |
| `surface-remainder` | an ingest-only day's unfanned remainder after its models are named |
| `provider-revision-drift` | stale facts momentarily exceed the day's authoritative total; the key is emitted whole and unfanned until the next refresh — transient |

Remainders keep the sum-back invariant (Σ rows = the headline for every axis)
but are **never a category row**: the Top models card (`ModelSplitPanel`) ranks
real models only and renders remainder money as a one-line **coverage footer**
("Models named for $X · N% of attributed usage", plus the day-grain /
awaiting-detail figures when present). The footer's tooltip is the row's `note`,
the capability copy for its gap, and the day-grain segment shows only for rows whose
gap is `provider-day-grain`; a row with no note falls back to the per-reason sentences
from `shared/reports/model-attribution.ts`. A model has one row whatever name the
provider used (Copilot's display names and ids merge), and a surface with no model
family keeps the server's label ("Copilot code review"). A reader must treat any unrecognised
reason as a plain remainder, never a category. Top drivers does not offer a
`model` axis — the dedicated Top models card beside it is the single model
surface (the endpoint keeps accepting `axis=model`; that is the card's own
fetch, and a saved `?axis=model` drivers URL is normalised to the default
client-side). The Region model axis reads through the spend read layer, so
rows are canonical model ids (display names fold into them) and a billed
Copilot day is named by model; only a day-total day stays a `provider-day-grain`
remainder.

The provenance axis is exposed on driver rows, not only used internally to
pick a model label: `DriverRow`
(`shared/reports/types.ts`) carries an optional `provenanceBreakdown` — a
blended row (e.g. a teammate with OTel-emitted Claude Code AND structurally
provider-usage Claude Chat) states the split rather than averaging it away,
with a native tooltip on the driver label in `DriversTable.vue`. An
`indicative` `SpendClass` row says why in `DriverRow.indicativeReason`
(`'usage-not-yet-billed' | 'no-attributable-usage'`) — a REPORTING-DISPLAY-ONLY
reason, distinct from `server/reconciliation/types.ts`'s frozen
`IndicativeReason` (never imported into it). `pooled-usage` carries no reason.

**A source that is OTel-only and can never be corroborated is not automatically
suspicious** — a personal Claude Max subscription is structurally uncorroborable.
That case is declared via a teammate-level `personal_subscription_declaration`
row ([ADR-0011](Design-Decisions.md#adr-0011--provider-governance-is-data-not-configuration) D3/D4, migration 0105), which is the only sanctioned exemption
from the rule-2 corroboration requirement (`server/usage/over-emission-detection.ts`'s
`material_no_bill` carve-out) — scoped precisely to the declared (teammate,
tool) contract. A teammate declares it themselves via
`PUT /api/v1/me/personal-subscription` (`app/pages/account.vue`). The
prompting half is built too: when a declarable Claude tool shows large usage
with no provider bill on a settled day, the over-emission detector sends the
teammate a `personal-subscription-prompt` inbox item that links to the
declaration. Nothing is classified automatically; the teammate declares or not.

### Axis 2 — Billing status (whose money)

Stored on `provider_org.billing` (Anthropic — the org is its own billing unit,
[ADR-0011](Design-Decisions.md#adr-0011--provider-governance-is-data-not-configuration) D11) / `provider_enterprise.billing` (GitHub — the enterprise is the
billing unit; `provider_org.billing` is ignored/hidden for GitHub, see below).
**This field is authoritative** ([ADR-0011](Design-Decisions.md#adr-0011--provider-governance-is-data-not-configuration) D1) — chargeability is never inferred
from an org's name, **once the governance cutover is activated** (§6b).

`provider_org.billing` /
`provider_enterprise.billing` are constrained to `billed | tracked` (migration
`0009_provider_org.sql`) — `personal` is never a value here; it is the
teammate-level declaration above ([ADR-0011](Design-Decisions.md#adr-0011--provider-governance-is-data-not-configuration) D3, amended). Until the governance
cutover is **activated** (§6b), GitHub money paths read the legacy name/env
heuristic (the pre-activation rollback seam); Anthropic paths are
unconditionally chargeable (there is no Anthropic heuristic). Once activated,
every money path reads `billing` and the heuristic is not consulted — see
`server/governance/verdict.ts`.

| Status                        | Whose money                                                                  | §A showback        | §B chargeback |
| ------------------------------ | ---------------------------------------------------------------------------- | ------------------ | ------------- |
| `billed`                      | The organisation pays and cross-charges                                      | included           | **included**  |
| `tracked`                     | The organisation pays or receives free; not cross-charged (NFR, demo, partner-funded) | included | excluded      |
| `personal` (teammate-level, not a `billing` value) | The individual pays; no organisation money             | included, labelled | excluded      |

A row whose governance key (`provider_org_id` / `provider_enterprise_id`,
migration 0103) cannot be resolved is **governance-unresolved**: always
showback-visible, never chargeable, surfaced on the platform-admin
`governance-unresolved` diagnostic with a recheck action — never silently
defaulted either way. See §6b.

### Axis 3 — Vendor / lane

The `tool` column. Adding a lane means updating the registry
(`shared/usage/`), **not** hand-editing predicates in individual views.

| Vendor    | §A usage lanes                                                                                                                                           | §B chargeback lanes                                                            |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Anthropic | `claude-code`, and the non-Code surfaces `claude-ai`, `claude-cowork`, `claude-office`, `claude-chrome`, `claude-design`, `claude-slack`, `claude-other` | same, via `actual_spend`                                                       |
| GitHub    | `copilot-cli`, `copilot-agent`                                                                                                                           | `copilot`, `copilot-license`, `copilot-usage`, `copilot-unclassified` (pooled) |

**The billed lane returns one arm per provider, and the arms measure different
things.** `shared/reports/provider-measure.ts` is the single authority for which
is which; `server/reporting/engine/billed-axis.ts` applies it, so a billed axis
discriminates before it sums:

| Billed-lane arm | What its money is | Foots the chargeback headline? |
| --- | --- | --- |
| `anthropic` (`provider_usage_fact`) | what the provider **charged** for the (model, cost-type) — measure `billed` | yes — sums into `billedLane.billedUsd`, renders as a hard dollar |
| `github` (`provider_usage_fact`) | gross AI-credit **consumption** before the pooled allowance — measure `consumption` | no — rides `billedLane.consumptionUsd` **beside** the billed total, never inside it; renders muted (`pooled-usage`) |
| Copilot pooled invoice (`copilot_pool_bill`) | the actual **net Copilot charge**, pooled per (org, SKU, month) — measure `pooled-chargeback` | yes — at the axes that home it (cost-owning unit); it cannot be re-grouped onto per-teammate dimensions |

**Taggable ≠ reportable.** Only `claude-code` and `copilot-cli` are _taggable_
(a developer can assign them to a project — they have sessions). The non-Code
Claude surfaces and `copilot-agent` have no sessions and are **untaggable**, but
they are still **genuine consumption and must appear in §A**. Excluding a lane
from the taggable worklist must never exclude it from showback (§6).

This axis is also a first-class **driver axis** — `surface` — on Across (`ACROSS_DRIVER_AXES`), Regional
(`REGIONAL_DRIVER_AXES`) and Business Unit (`COST_CENTRE_DRILL_AXES`): one row
per registry lane, in canonical registry order (never magnitude-sorted — a
composition read, like the provider split), labels via `VENDOR_LABELS`. The
`teammate` axis also carries a per-surface `surfaceBreakdown` on each row (not
JSON in `dims`) so a teammate's spend is never discarded into one blended
total — see `ChartRankedBar`'s optional stacked-segment mode and
`DriversTable`'s "Surface mix" column.

**A driver row's NAME is an affordance, and which one depends on the axis.**
`DriversTable` takes a `drillable(row)` decision function, supplied by each view
from `drill-contract.ts` — the Across top-drivers card, the Regional drivers
table, the Business Unit budgets + people tables, and the finance project and
teammate overlays. A **teammate** row opens `/reporting/teammate/{id}`, a
**project** row opens `/projects/{code}`, the **practice** row keeps its in-page
drill, and every other axis — surface, provenance, model, and any aggregate or
`__null` row naming no subject — is plain text, because there is nothing to
open. The card surfaces outside the table (Business Unit over-cap rows, regional
signals rows, Business Unit project rows) reach the same decision through the same
module. Whether a name renders as a link or as plain text is decided by grant,
never by axis alone: see rule 8.

### OpenAI Codex usage

OpenAI Codex conversations from enrolled clients appear in the attributed Usage lens and keep
their project, model and token counts. The amount can be Codex-reported USD, a Codex estimate,
or a dated rate-card estimate. Where no amount is available, measured tokens still count and
the usage view reflects missing prices or partial coverage. Each thread-use increase belongs
to its UTC observation day. For a single-model interval, the cost belongs to that model.
When several models contributed and Codex gave one amount, Reporting shows the money in
**Codex · mixed models** and preserves the original model token counts. Activity filters and
exports use the tool key `codex`.

The attributed provider and tool splits, regional reports and CSV trend, Business Unit spend
breakdown and Business Unit usage forecast use a dedicated OpenAI Codex bucket. Its priced
amounts are part of the corresponding usage headline. The Business Unit opening labels
the combined amount **attributed usage**. My usage and Session Detail show pricing provenance.
The project outlook shows one Codex
total across attributed sources. Observed native dollars are project attribution under §A.
Provider chargeability under §B comes from the provider API lane.

An Enterprise connection can add a provider-recorded day to §A for a mapped teammate,
including someone with no enrolled device. It appears in Needs tagging and can be assigned to a
project through the usual membership checks. Native USD contributes to dollar totals. Native
OpenAI credits stay in their own unit on the recorded day and do not increase USD budgets. A
later provider refresh preserves project and activity assignments.

Matched workspace usage is the local operand of the provider comparison. A known different
workspace stays separate. Local usage with insufficient evidence holds the overlapping provider
amount, so the same work cannot appear twice. When local telemetry arrives after a day has
already been pulled, TokenScope recalculates its remainder from the retained provider slice.
Pausing a workspace removes its remainder from active attribution and preserves the raw days
and assignments for re-enablement.

OpenAI chargeback is §B and separate from this usage. An Admin can turn it on for
a workspace on the Enterprise dollar plan; it then applies from the first day of
that UTC month. Each matched person's amount goes to their Business Unit. The
rest of the day's bill is **not matched to a person**, sits in no Business Unit
and stays in company totals. Where OpenAI gave no price the amount is incomplete
or unknown, never $0: the figure is null with `chargeIncomplete` set, exports say
`unknown`, and the Business Units CSV gains a `charge_state` column (`complete`,
`at least` or `unknown`) while any amount lacks a price. `chargeIncomplete` is `true`
when the amount can only rise ("at least") and `'may-fall'` when it can also fall
("incomplete"): the unmatched part of a day whose workspace total is known, less a
person whose own total is not. The two cancel, so a company total for such a day is
exact and carries no flag. In the Finance ledger an OpenAI row's `settling_state` is
`not-invoiced` (every price is known; it is priced usage, never compared with an
invoice), `at-least`, `incomplete` or `unknown`. The other providers keep their own
values. Finance keeps OpenAI out of "Chargeback total = bill",
because TokenScope reads OpenAI's priced usage, not its invoice.

On screen, Finance shows OpenAI on its own line under that check. Its table has an
OpenAI column only while OpenAI is charged, and the **No Business Unit** row says how
much of it is not matched to a person, with a link to **Admin → Users**, where the
email of an account can be compared. A Business Unit's page lists OpenAI beside
Anthropic and GitHub Copilot in its charge; on the credits plan it says "credits plan,
not charged". Amounts without a price read "Unknown", "at least" or "(incomplete)", and no chart
draws them as $0. They can change until the end of the next month.

A day TokenScope never read, for example while the key was broken for more than two
months, is unknown too. Finance then says "at least" for what was read, names the days
and never says that nothing is missing; the ledger's OpenAI line lists them. Moving the workspace to
another plan or to local usage only keeps those days unknown up to the day of the switch. The charge
on a Business Unit's or region's page, the trends and the recorded months stay what was
charged and don't mark such days.

## 3. Rules for any new report

1. **Declare the lens.** Every query reads §A sources or §B sources. Never both
   in one number.
2. **Never sum across lenses.** If a card shows both, they are separate figures
   with separate labels and a visible marker saying so.
3. **Lane filters come from the registry**, never from a literal list pasted
   into SQL. A new lane must appear automatically.
4. **Chargeability is read from `billing`**, at chargeback time, in the
   chargeback run only ([ADR-0010](Design-Decisions.md#adr-0010--showback-and-chargeback) rule 5). Not at ingest, not from config, not
   from a name.
5. **The caption must be true.** If a figure omits a vendor, a lane, or a
   settlement state, the on-screen caption says so. "Attributed usage" that
   silently omits a vendor is a lie, not a simplification.
6. **Show the split.** Any §A total spanning more than one vendor exposes the
   vendor split; the user cannot interpret a blended number.

   A vendor slice covers **every surface that vendor ships**, not its flagship
   tool. The classifier binds the registry-composed tool sets
   (`CLAUDE_FAMILY_TOOLS`, `GITHUB_USAGE_TOOLS`), so a newly registered surface
   classifies from its first row, and the Anthropic slice is labelled
   *"Anthropic"* rather than after one of its tools. `other` stays a live
   catch-all (`NOT IN (…) OR IS NULL`) so nothing can vanish from the total.
   One shared fragment serves every surface that draws the split, so the
   region view and the Business Unit drill cannot drift apart.
7. **Pin the invariant.** New §A/§B pairs get a test asserting §A(metered) ≥
   §B(metered), scoped to the metered lanes only. Never assert the global form
   (see §1) — fixed licence charges have no §A counterpart and will break it on
   correct data.
8. **Every teammate/project name is a real link or plain text, BY GRANT.**
   Never a live-looking dead button. The decision is made in one place
   (`app/components/reporting/drill-contract.ts`) and delegates to two exported
   policy rules that are deliberately NOT one:
   - `namedContributionRow(viewer, subject, projectCtx)` — may this subject be
     NAMED in a row, or must they fold into the aggregate remainder?
   - `teammateDrillAdmission(viewer, subject, scopePredicate, window)` — may
     this viewer OPEN the subject's page? Its conjuncts are the `teammate`
     grant, a scope frame the viewer holds, ≥1 in-window row already inside
     that frame (judged by where the subject sits **now**) and
     `teammate.is_active`.

   A name can be named by the first rule and plain text by the second — a named
   row is not automatically a door. A row that cannot name a target id (an
   aggregate remainder, a `__null` key) is plain text by construction.

   Both rules read the `teammate` and `project` grant columns, which sit in the
   same WHO-SEES-WHAT matrix as every other scope and reach the client through
   `/reports/meta`'s `drill` leg — see
   [Report access grants](Authentication-and-Security.md#report-access-grants).

   **Back restores the entry report exactly.** A drill link carries `?src=`
   (the entry scope token) plus the entry window in the report vocabulary
   (`month` XOR `from`/`to`); the target echoes both and reconstructs the entry
   URL for its breadcrumb from that state — never `history.back()`, which
   breaks on refresh and on a shared link.

   **A named-individual page is recorded and can refuse.** Opening
   `/reporting/teammate/{id}` writes a `report-teammate-viewed` audit row (ids
   and counts only) and the page discloses it; exporting its TokenSheet writes
   a separate `report-teammate-export` event. Past the provider-freshness
   threshold the endpoint WITHHOLDS the figures rather than caveating them —
   on a governance surface about a named individual that is the difference
   between a finding and a defamation.

10. **A ranked card ranks the constituents OF ITS OWN SCOPE, and states its
    denominator and its lane.** The ladder is company → **regions** → Business
    Units → **projects**; a Business Unit has no child org node, so its
    children are its projects and its people. Two consequences that are easy to
    get wrong:
    - A card that ranks the dimension its page is already ABOUT is a category
      error, not a captioning bug: on the Business Unit page, a ranking of Business
      Units reads as unscoped. Ranking Business Units belongs to the Region
      scope's children table, and it lives there once: two places rendering
      one fact eventually diverge, with the reader unable to tell which is
      wrong.
    - The rows rank on the figure in the page's OWN frame — same axis, lane and
      window as the KPI strip above them. A ranking whose figure cannot foot to
      the number above it is a second answer wearing the first one's heading.

    Where the list is sorted matters as much as what it ranks: the Business Unit
    endpoint sorts by §A burn only, so a card offering a chargeback lens re-sorts
    on the client. Dropping that sort would leave "ranked by chargeback" showing
    burn order.

11. **The Business Unit page is ALWAYS ONE BUSINESS UNIT.** There is no unscoped
    state. A reader lands on their own BU (the server resolves it — their
    owned BU where they hold one, else the first visible), the crumb is the
    way back up, and the selector is grant-scoped: it offers only the BUs
    they hold, and a reader with exactly one gets no selector at all, just the
    name. One option is not a selector, it is a label.

    The scope label is **server-derived**, from the same resolver that built the
    clamp — a view composing its own from the URL can name a scope the server
    did not serve.

    **The owner's two lists, side by side, neither truncated.** A BU
    owner owns exactly two axes — what the money went to (**Projects**, called
    *Budgets* in the product's vocabulary) and who spent it (**People**) — and
    wants both on screen at once, so this scope offers no pivot selector. At one
    BU the list IS the population: a top-N would hide the budget or the
    person the owner opened the page to find.

    The two lists have DIFFERENT denominators by construction and each states
    its own. Projects is clamped on the project's own cost-owning unit and adds
    a second, disjoint arm for burn homed here with **no project on it** — the
    *"Not on a project"* row. People foots to the BU's burn. Neither is
    footed against the other's number.

    Each sum-back therefore **names its own base**, and neither may say
    "headline". `DriversTable` takes a `sumbackLabel` (default `'headline'`,
    correct on every scope whose rows do sum to the figure at the top): Projects
    passes *"these projects' own totals"* because its rows carry each project's
    total across **every** BU, and People passes its own denominator
    label, *"business unit burn"* — which is the headline under the usage lens and
    is **not** under chargeback, where the caveat above the tables already says
    the two do not add up to the charge.

    What that row holds is worth stating exactly, because it is narrower than it
    sounds. It is the **ingest-only** arm: provider-reported usage, homed at a
    BU by its dimension snapshot and carrying no project because it is
    **untaggable**. It is not the taggable spend somebody simply has not put on a
    project yet — both §A writers derive the cost-owning unit FROM the project
    and leave it NULL when there is none, so that money has no project-derived
    home at all. Its only home is the **spender's** BU, and it is reported on
    its own dimension as `member_untagged_usd` (the BU P&L card) and
    ranked per person by the over-the-soft-cap card. Folding a teammate-homed
    figure into a project-homed denominator is how two axes become one wrong
    number, so the page keeps them apart and names both.

    The lane toggle is **present** on this scope, and it moves a real figure. A
    BU owner is accountable for a budget, so both halves of the job are
    on the page: *am I on track* is answered by what the BU is **charged**
    (§B), *what is driving it* by what its people **consumed** (§A).

    In the usage lane the headline is the §A **burn**: usage tagged to a
    project counts toward the project's Business Unit, and provider-reported
    usage toward the Business Unit its person sits in now. Untagged usage the
    client emitted and API-reconciled usage carry no Business Unit, so they are
    in region and person totals but not in any burn. It matches the tracker row. In the chargeback lane
    it is the §B **charge**, the same figure that BU's card carries in the
    list — one shared fetcher serves both, so the list and the drill cannot
    disagree. The two are never summed and never shown together (rule 1).

    The tables below the headline stay on attributed usage in both lanes: there
    is no chargeback breakdown of who drove a charge. The page says so rather
    than implying the rows foot to the §B figure.

    The Copilot pool is billed **monthly**, so on a window that is not
    month-aligned it cannot be sliced and is excluded from the charge. The drill
    states that as a property of the window — it does not know whether a given
    BU has a pool row at all.

12. **Report GETs are served through a short-TTL response cache** — except the
   named-individual family, which is `no-store` on the browser layer (rule 8:
   a browser-cache hit never reaches the handler, so it would neither audit nor
   re-check freshness). The region,
   Business Unit and finance report responses may be up to **60 seconds** stale
   (`server/reporting/report-cache.ts`; browser side, `Cache-Control: private,
   max-age=60` makes back-navigation instant). What this does and does not
   mean:
   - **Authorization is never cached server-side.** Every request that
     reaches the server re-resolves its grants and scope against live rows
     before the cache is consulted — a revoked grant 403s on its next server
     round-trip. The one bounded exception is the browser's own copy: a
     response fetched ≤60 s ago can be re-rendered from the local HTTP cache
     without a server round-trip — same user, same data they already held,
     never longer than the `max-age`. Only the computed figures can be ≤60 s
     stale, which sits far inside the settlement-state tolerances of §4.
   - **The cache key is per-caller.** It includes the caller's effective
     identity and resolved grants/scope (plus route params, query, UTC day and
     `copilot.mode`), so one caller's body can never be served to another —
     that would be a security defect, and the key is test-pinned against it.
   - A new report GET should wrap its computation in `withReportCache` with
     the same key discipline; `/reports/meta` (the live grant probe) and
     `/reports/export` stay uncached server-side by design.

13. **Region report figures are served from `usage_rollup_daily`**, the
   day-grain rollup of `v_complete_usage` written by the `usage-rollup` worker
   (mig 0136), not recomputed from the live lane per request. `/api/v1/me/usage`
   reads it too, but only for SETTLED days and only behind a gate that refuses
   unless the rollup is provably complete AND current for that caller and
   window; today is always live there, and a refusal puts the whole window back
   on the view. So the freshness below describes the region reports; the My
   usage page either matches the live lane or says which basis it used
   (`page_freshness.settled_source`). What the lag means for the reports:
   - A figure may lag the live §A lane by up to the worker cadence
     (**15 minutes**) — plus, for retroactive mutations that change history
     with no timestamp (a quarantine flip), however many runs the
     `usage_rollup_refresh` queue takes to reach the request: the drain is
     capped per run, so a mass change clears in batches across successive
     15-minute ticks rather than on the very next one. A placement change is
     not one of these: reports read where people sit at query time, so it shows
     within the report cache's minute. All of it sits far inside the settlement-state tolerances of §4,
     which are hours-grain.
   - A region report row and a drill that reads the live view can therefore
     disagree by ≤ one cadence on the still-filling day. Transient and
     self-healing — never a reconciliation finding.
   - **§B is never rollup-fed.** Chargeback and every billed figure read the
     bill lane directly; the rollup serves §A region reads only. (The one
     §A read the chargeback lens shares is the project/budget drivers axis
     above — attributed by declaration, rollup-sourced like the rest of §A.)
   - **The project (budget) drivers axis and the Business-Unit population
     read are rollup-sourced too** (mig 0138): `identity_state` joined the
     rollup grain so the seam's provisional-exclusion filter applies
     identically on either source, and the seam only accepts the rollup for
     exact UTC-midnight windows. The drivers DRILL still reads the live
     view, so a drill can disagree with the axis row that opened it by ≤ one
     cadence — same transient class as the region rows above.

## 3a. The clock — what "today" means on a report

**The day is UTC, everywhere.** Not a preference: all three sources bill and
report in UTC days. Anthropic's Analytics API is pulled at `bucket_width=1d`
over `[day 00:00:00Z, next day 00:00:00Z)`; GitHub Copilot's `ai_credit/usage`
reports per UTC day; OTel emits timezone-free instants, which we bucket
explicitly `AT TIME ZONE 'UTC'`.

A local-day product would make every one of our days straddle two provider
days, so `Σ(our days)` could never equal the provider's figures — which breaks
both reconciliation contracts the product rests on (§B's Σ = bill, and §A's
API-minus-OTel subtraction at `(teammate, day, tool)` grain). Re-bucketing
provider data to a local day is not possible anyway: providers only ever report
UTC-day totals, so we would have to fabricate a split the source never gave us.

Months and budget periods follow, for the same reason. **State this plainly to
finance before they read it off a screen:** a Sydney reader's "August" closes at
10:00 on 1 September local time.

**Instants convert; day buckets never do.** A session start, "last active",
"2h ago" or a settlement timestamp is a real moment — rendered in the viewer's
local time, and nothing reconciles against it. A chart day, a month total, a
budget frame is a *provider fact* — it stays UTC.

### The settled edge

Three quantities, and they are **not** the same:

| quantity | what it is | where it is used |
|---|---|---|
| `now` | the server instant | relative ages, "as at" stamps |
| `today` | the UTC day `now` falls in — **still filling** | drawn partial, never an axis edge |
| `settledThrough` | the **last complete UTC day** | the right edge of every day-grain chart |

A fourth, kept separate: `asOfDate` is `MAX(event_date)` — the last day we hold
*data* for. `settledThrough` is a *coverage* fact. A settled day with genuinely
no spend is a measured zero and belongs on the chart; a day we have not finished
observing is not a zero and must not be drawn as one.

The server resolves all three **once per request** and ships them
(`GET /api/v1/clock`; `ServerClock` in `shared/reports/clock.ts`). Clock-sensitive
controls — the period pickers, the rolling trend windows, the chart axes —
consume that answer. **No `new Date()` in any windowing or labelling path**, on
the server or in the browser, and no `CURRENT_DATE` in a series frontier. That
is an *ownership* rule rather than a timezone one: two clocks that both do
correct UTC arithmetic still disagree across a midnight, and the gap between
them draws as a false dip.

*Deferred and disclosed:* provider lag as a **distinct** cause of a shorter edge.
`settledThrough` is today's last complete UTC day; it does not yet narrow
further for a provider whose pull is behind.

### The partial day

At 09:00 in Sydney the current UTC day is three hours old. That is neither a
data problem nor a timezone problem — it is a day still filling. So:

- charts run to `settledThrough`;
- `today` is drawn **beyond** that edge, faded, and **only when it actually
  carries data** — an empty partial day is silence, not a zero bar;
- the partial day is excluded from trend lines, 7-day trailing means and any
  peak/max label.

The morning gap is presentation, not arithmetic. A low final bar means "not
finished", never "spend collapsed".

## 4. Settlement state

§A and §B settle at different speeds — Anthropic's Analytics API lags, and
`unaccounted_usage` is only written once reconciliation runs. Two figures from
different settlement states shown side by side **must carry a marker**;
`meta.providerStates` exists for this.

An in-progress month is `Estimated`. A closed, fully-reconciled month is not.
The difference is material to finance and must never be implicit.

The Region tab (both "All regions" and one region) and the Business Units tab
carry **one** header chip that states the least-settled state across
`meta.providerStates` (usage/anthropic/github); opening it shows a
`SettlingStateChip` **per vendor** (`ReportHeaderNotes.vue`,
`cost-centre/CcHeaderNotes.vue`). The per-vendor detail is there because the hero
on these tabs shows the §A attributed figure ADJACENT to a §B chargeable figure
(e.g. "≈ $X will be charged"), so the header must carry both clocks, not just
usage's. Finance shows one consolidated "least-settled-of-the-three" chip,
because Finance is §B end to end.

## 5. Copilot's structural difference

Anthropic bills **per user**, so §B is per-teammate. GitHub Copilot bills a
**pooled** enterprise allowance per (org, sku) with **no user field**, so §B is
**per Business Unit** — the org's pooled net, homed via
`provider_org.cost_owning_unit_id`.

### The pooled credit model

Each Copilot seat carries a flat monthly licence (currently **$39**) and an
included AI-Credit allowance (currently **$70**). **Credits pool at org level:**

```
pooled allowance = Σ active seats × included allowance
overage          = max(0, Σ org AIC usage − pooled allowance)
```

An individual exceeding their $70 costs the organisation **nothing** while the
pool holds. For example, an org of 133 seats with several users past $70 can
still be under the pool, so the overage is **zero**. This is _why_ per-user overage is not a
charge: it is not money.

Per-user AIC consumption is still **displayed** — that is the point of
showback — and users above the per-seat average may be flagged, provided it is
never rendered as cost. _Showing ≠ charging._

**Rate terms are effective-dated** ([ADR-0011](Design-Decisions.md#adr-0011--provider-governance-is-data-not-configuration) D9, migration 0106). The $39/$70 plan is time-bounded; every computation selects
the plan in force **for the period being computed** — `copilot_rate_plan`,
non-overlapping per enterprise, resolved by `server/governance/copilot-rate-
plan.ts`'s `resolveCopilotRatePlan(db, { providerEnterpriseId, periodMonth })`
— so a plan change never re-costs a closed month. The scalar
`provider_enterprise.flat_seat_price_usd` / `included_allowance_usd` columns
are still readable and writable, but do not drive any period-aware computation
when a rate-plan row covers the queried period; migration 0106 backfilled an
open-ended plan for every enterprise that existed then. Admin API/UI: `GET`/`POST
.../enterprises/{id}/copilot-rate-plans`.

### Allocating pooled overage

**If the pool holds, nothing is charged beyond the seat** — the organisation
paid nothing extra, however many individuals went over. This is the common case.

When the pool _is_ exhausted, the overage `O` actually billed is distributed to
Business Units by a configurable per-enterprise policy ([ADR-0011](Design-Decisions.md#adr-0011--provider-governance-is-data-not-configuration) D10). **The
default policy is `consumption-share`**: weight `usage`, normalised so
`Σ allocations == O` exactly.

The rationale is organisational, not mathematical. It suits an organisation
whose AI function exists to **share cost, not to recover it** — when overage is paid, the bill is split
across everyone who consumed, in proportion to consumption. Each person's share
is then almost always _far less than they consumed_, because the pooled
allowance absorbs most of the total. That is the intended outcome: the pool is a
collective benefit and the residual is a collective cost.

A causal alternative (`excess-share`, weighting by `max(0, usage − allowance)`)
is supported for organisations that want overage borne by whoever triggered it —
`O = Σ excess − Σ unused headroom`, so excess is the causal driver. Both
conserve `O`; they differ only in who bears it. `excess-equal` and `seat-share`
are also available.

This is **not** the rejected per-user overage model: the money is real and taken
from the bill, and consumption is used only as a weight. When the pool holds,
the allocation is zero.

**Where it lives (migrations 0106/0107).**
`provider_enterprise.overage_allocation_policy` is the per-enterprise switch
(default `consumption-share`); `copilot_overage_allocation` is the persisted
grain — `(provider_enterprise_id, month, cost_owning_unit_id)`, recipients are
the **seat-holder's own cost-owning unit** where they sit when the split is
computed (not the org's mapped CoU; none when their unit has no cost-owning
ancestor, which is the unallocated bucket), which is
the point of the mechanism: a single shared GitHub org's overage can split
across every practice that actually consumed. `server/governance/copilot-
overage-allocation.ts`'s `persistCopilotOverageAllocation` is idempotent
delete-and-replace under the same enterprise/month advisory lock the
copilot-pool-bill worker's bill rewrite takes, and asserts cent-exact
conservation from a post-persistence read-back. A month that has been recorded
is NOT special: the provider is the record of truth, its corrected bill lands,
and the difference surfaces as a delta against that month's snapshot. `v_finance_copilot_pool_chargeback`'s `copilot-usage` lane reads this
allocation once it exists for an (enterprise, month) — replacing, never
alongside, the org-homed `overage_net_usd` fallback (structurally mutually
exclusive; same total either way). The existing informational per-teammate
Overage-Drivers panel (`fetchOverageDrivers`, §7) is a **separate**
display — it remains labelled "informational... never a charge" and is not
this persisted mechanism.

### Three per-user numbers — never conflate them

| Number                       | Example value | What it is                                                      |
| ---------------------------- | ------------- | --------------------------------------------------------------- |
| Seat licence                 | $39/mo        | **Real cost**, charged every month regardless of usage          |
| Included AI-Credit allowance | $70/user      | **Pool contribution** — exceeding it individually costs nothing |
| Budget cap                   | $200/user     | **Guardrail only** — a GitHub spend control, never money        |

A user at $717 against a $1,000 cap has incurred **no** overage cost while the
org pool holds. Never render a budget where a cost is expected.

**Budgets are not allowances.** GitHub-side budgets (a $200/user universal
budget, a $1,000 personal budget, "stop usage: yes") are **spend controls**.
They cap consumption and never appear as money in §A or §B. Do not display a
budget where a cost is expected.

### Three wrong models

Explicitly rejected; never implement them ([ADR-0010](Design-Decisions.md#adr-0010--showback-and-chargeback) Correction):

1. Per-user Copilot overage (`usage − allowance`) booked as a per-teammate
   charge — the allowance **pools**, so this is not money.
2. Licence cost computed as `seats × $39` **as the cost of record** — the
   "Copilot Enterprise" SKU **net** must be read from the bill. (`seats × $39`
   is legitimate as a _forecast_ input only.)
3. "My usage" reflecting only OTel-emitted usage.

## 6. Untaggable lanes stay in §A

A lane excluded from **tagging** must never be excluded from **reporting**.
Two kinds of lane have no sessions and so cannot be tagged: the seven non-Code
Claude surfaces, which emit no OTel, and `copilot-agent`, which is
OTel-invisible. Both are genuine consumption, and §B bills the non-Code Claude
surfaces from `actual_spend`, so leaving them out of §A would make §B > §A and
break the invariant (§1) and [ADR-0010](Design-Decisions.md#adr-0010--showback-and-chargeback) rule 3 ("showback shows ALL genuine
usage… the only thing absent is quarantined telemetry").

### 6.1 How they reach §A

`v_teammate_usage_daily` is the complete per-(teammate, day, tool) usage truth,
and `v_complete_usage` carries a third, non-taggable union arm for these lanes
(`drizzle/migrations/0101_usage_completeness_ingest_only_arm.sql`). The arm
does not read `actual_spend`, because `actual_spend` cannot cover
`copilot-agent`, whose usage truth is `reconciliation_record`. The mechanism is
provider-neutral: `shared/usage/surface.ts`'s `INGEST_ONLY_USAGE_TOOLS` lists
every surface that is "§A-visible, never taggable" (the non-Code Claude
surfaces AND `copilot-agent`), and `server/usage/unaccounted-reconciliation.ts`
is the one place that reads it to keep the needs-tagging worklist clean.

The arm cannot become a worklist item because the worklist reads
`unaccounted_usage`, not `v_complete_usage` — pinned by
`tests/integration/reports/complete-usage-view.test.ts` and
`tests/integration/usage/unaccounted-reconciliation.test.ts`.

### 6.2 Models on these rows

These rows carry real model names wherever the provider reported one: the arm
fans out against `provider_usage_fact` for the same (teammate, day, tool) key
(mig 0124). What remains is a reason-typed NULL-model remainder
(`provider-day-grain` for `copilot-agent` money, `surface-remainder` otherwise —
§2 Axis 1) rendered as the Top-models coverage footer, never as an
"Unattributed" row.

## 6a. Coverage — the completeness we did not collect

§6 is about usage we _collect_. Coverage is about usage that never arrived, which is more dangerous because it is
invisible by construction: an org whose telemetry we cannot see looks exactly
like an org that spent nothing.

GitHub Apps install **per-org**, so an enterprise is only as observable as its
least-covered org. Each enterprise carries a **coverage set** classifying every
org (`server/reconciliation/coverage.ts` + `github-coverage.ts` +
`coverage-store.ts`).

The classification is a **precedence-ordered truth table** of seven states —
`connected`, `not-installed`, `suspended`, `not-onboarded`, `stale`,
`mislinked` and `coverage-unknown` — evaluated against a specific target
enterprise and the reconciliation App's own id. Precedence matters because the
conditions overlap (a suspended installation on an unhomed org satisfies two of
them), and `mislinked` / `coverage-unknown` catch configurations the others
miss (a `provider_org` row pointing at a different enterprise, an installation
of a different App, a failed capability probe).

**The reporting obligation:** any enterprise-scoped total must be presented with
its coverage denominator — _"covers 12 of 15 orgs"_ — and must not be described
as complete while any org is unconnected. A figure that silently omits three
orgs is not a smaller number; it is a **wrong** one, and the reader has no way
to tell. This is [ADR-0010](Design-Decisions.md#adr-0010--showback-and-chargeback) rule 3 applied one stage earlier: rule 3 obliges us to
show all genuine usage, and where we could not acquire it, to say so. The
`across`/`regional`/`cost-centre`/`finance` report routes carry a
`meta.coverage` marker (`applicable`/`denominator`/`connected`/`nonConnected`/
`stale`) built the same way: the denominator is `null` whenever **any** relevant
GitHub enterprise's own census is unavailable/capped/stale — the weakest link
governs the aggregate claim, exactly like a single enterprise's own denominator
(never a partial "N of M" that quietly excludes the enterprise it could not
classify). `CoverageMarker.vue` renders this marker on all four scope
headers — an honest "covers N of M GitHub orgs" when the denominator is known,
an explicit amber "coverage unknown"/"coverage stale" marker (never a
fabricated ratio) otherwise.

Coverage gaps are an **operator defect, not a reporting nuance** — they raise a
run warning (`run-warnings.ts`'s `nonConnectedOrgs`/`censusUnknownEnterprises`
probes), a Verify-ladder stage (a cheap, persisted-only read — never a live
re-probe, to respect the ladder's tight per-attempt deadline budget), and an
admin banner (the Reconciliation → Providers tab), because the remedy is an
action (run the bulk installer / Discover Copilot orgs, unsuspend in GitHub, home
the org to a cost-owning unit via the existing Edit dialog), not a footnote. A
scheduled `github-coverage-sweep` worker (hourly) detects gaps without an admin
visit, dispatching a deduplicated admin inbox alert exactly on a transition into
a non-connected state or a capability loss (the prior-vs-new observation
comparison IS the dedup key), and auto-resolving on recovery. An admin can also
force an immediate live recheck per enterprise
(`POST /api/v1/admin/reconciliation/github/coverage-recheck`) rather than wait
for the next scheduled sweep.

## 6b. Governance cutover and reporting snapshots

Two mechanisms: the cutover makes the `billing` setting the read authority for
money, and snapshots record what a month read when it was reported.

**Governance cutover** (`governance_cutover_state`, singleton row) is a
one-way-until-rolled-back state machine: `not_started → preflight_verified →
activated (→ rolled_back)`. Before `preflight` runs, GitHub money paths read the
legacy name/env heuristic (`server/reconciliation/legacy-chargeback-heuristic.ts`
— kept there as the pre-activation rollback seam; Anthropic has no heuristic and
is unconditionally chargeable in every state). `preflight` computes that legacy verdict for every registered
unit, detects **mixed GitHub enterprises** (orgs that disagree — a hard abort,
a human decision required, nothing written), writes **both sides explicitly**
(`billed`/`tracked` on every unit, never left at the implicit default), and
verifies the freshly-written data reproduces the exact same verdict before
recording success. `activate` re-verifies against current data (catching drift
since preflight) and then — and only then — every money path switches to
reading `billing` authoritatively; the heuristic is not consulted
(`server/governance/verdict.ts`). `rollback` is allowed only before any recorded
month has used the new regime. Admin surface:
`/admin/policies/provider-governance` (platform-admin only); API:
`/api/v1/admin/governance-cutover/{preflight,activate,rollback}`.

**Reporting snapshots** (`reporting_snapshot`, one row per calendar month once
recorded) write down what a month READ when it was reported, and by whom:
`attributedUsd`, `chargeableUsd`, `exemptUsd`, the `basis` it was read on, and
the actor. Recording a month is refused a second time — silently replacing what
was reported the first time is the one thing a snapshot exists to prevent.

**A snapshot is not a lock, and this is deliberate** (mig 0128). It writes nothing to `actual_spend`, holds no trigger and
refuses no later write. TokenScope is not the billing system of record: we
record a month at +2 days, the provider corrects its rows at +6, the invoice
lands at +10. A product that refuses the bill because of a state it set itself
does not protect the month — it guarantees the month stays wrong. Governance
recompute reaches a recorded month for the same reason: a rule change matters
most on the month somebody actually read.

What a snapshot buys is the DELTA. `reportingSnapshotDelta` reports the month
against what was recorded — chargeable movement, a verdict flip that moves
nothing on its own (`chargeable` down by exactly what `exempt` gains) — so a
finance reader is told when a reported month has moved instead of discovering
it. It **refuses to subtract across a `basis` change**: a month recorded
`project-homed` and read `person-placed` has not moved by the difference, the
difference is what changing the question costs. Both figures are returned and
only the arithmetic is withheld.

Since mig 0233 a recorded month also stores what each Business Unit and lane read
(`reporting_snapshot_charge`, flagged by `reporting_snapshot.units_recorded`). The
Finance scope uses it for "Changed since recorded": the stored rows and the live
rows go through the same aggregation (`couRowsFromCharges`), and a unit is listed
only when its figure or a lane moved by at least a whole cent. A month recorded
before that migration has no per-unit record and shows nothing. Where OpenAI gave no
price for part of the month, the record keeps that (`chargeable_complete`, and
`complete` and `unpriced` per unit), the page says "at least" or "Unknown", and the
chargeable difference is withheld.

Recording serialises on the period via the `reportingSnapshot` advisory lock +
`SELECT ... FOR UPDATE`, so a concurrent governance recompute can never be
half-captured. `chargeback_exempt`'s provenance stays explicit on the row via
`governance_verdict_source` (`legacy-heuristic` | `governance:billed` |
`governance:tracked` | `unresolved`).

## 7. Where the numbers live

One page, three tabs: **Region · Business Units · Finance**. The Region tab owns
both widths behind its own region selector — "All regions" is the whole-company
answer, one region is the regional answer — so no view is reachable from two
tabs.

| Surface                              | Scope                | Lens                           |
| ------------------------------------ | -------------------- | ------------------------------ |
| `/reporting` → Region, "All regions" | whole company        | both, via the lane toggle      |
| `/reporting` → Region, one region    | one region           | both                           |
| `/reporting` → Business Units        | one Business Unit    | both                           |
| `/reporting` → Finance               | finance              | §B, with `copilot.mode` gating |
| `/reporting/teammate/{id}`           | the entry `?src=` frame | §A — contribution against budgets only |
| `/projects/{code}` (reports depth)   | the viewer's project grant | §A: the budget sentence and its splits + named rows + ONE remainder |

The last two are **drill targets**, reachable only from a row on one of the
three tabs (rule 8). The teammate drill has no scope tab of its own on purpose:
it always answers within the scope it was opened from, and a contribution figure
with no scope is not a smaller answer, it is a different one.

`server/reports/copilot-mode.ts` gates whether Finance renders Copilot pooled
chargeback as a **charge** (`NUXT_COPILOT_CHARGEBACK_ENABLED`, default off →
`pool-utilisation`, UI shows "Copilot pending"). This is a **rendering** gate
only — `copilot-pool-bill` writes `copilot_pool_bill` regardless.

Report access grants are layered on top by
`shared/auth/report-visibility.ts` — the
documented exception to the "every handler has `requireRole`" rule.


## Placement: reports follow where people sit now

Every report groups and scopes a person's usage, history included, by where that
person sits **now** (`teammate.region_id`, `teammate.org_unit_id`, and the
nearest active cost-owning ancestor of that unit for their Business Unit). Move
someone in Placement, the placement check or the Teammates page and every report
reflects it within the report cache's minute; nothing is rewritten.

- Readers go through `v_usage_rollup_current`, `v_complete_usage_current` and
  `v_provider_usage_fact_current` (mig 0162), which project current placement
  over the stamped sources, and scope by the set of people who sit in a region or
  subtree now (`currentPlacementTeammates`, `server/reporting/engine/scope.ts`).
- On Business Unit pages, usage tagged to a project counts toward the
  **project's** Business Unit and provider-reported usage toward the person's
  current one. Untagged usage the client emitted and API-reconciled usage carry
  no Business Unit (as before the lens), so they count in region and person
  totals but in no Business Unit's burn. A region total therefore differs from
  the sum of its Business Units.
- A row with no teammate keeps its recorded dimensions: whole-company views that
  group by region or Business Unit place it there, and a region- or unit-scoped
  view, which scopes by the people who sit in it, leaves it out. A person whose
  unit has no cost-owning ancestor has no Business Unit; nothing invents one, and
  they still count in the region they sit in.
- Each usage row still records where its person sat when it was written (its
  *recorded placement*), and nothing edits it or reports on it.
- What a month read when it was reported is finance's export. The reporting
  snapshot holds company totals only, so it does not flag a restructure that
  moves money between regions or Business Units.
- The one persisted split is the Copilot overage allocation: the current and
  previous month follow a restructure on the next daily run; an older month keeps
  its split until it is re-pulled.

## The Business Unit

The reported unit is a **Business Unit (BU)**. "Cost centre" is a different
object in this product — an optional finance code tag carried on a BU, set in
admin config and unused today — so the two words are never interchangeable.

There is no per-region word for it: every surface renders `BU_LABEL` from
`shared/reports/vocabulary.ts`, "Business Unit". Wire keys,
routes, columns and `data-testid`s still say `costCentre` / `cost-centre` and
are unaffected.

A BU owner is a member of the BU they own, and owns at most one.

### The BU drill's empty state

It names the BU and reports what was measured. It **never states a cause**: burn
is project-homed, so a BU with no-one placed in it still has usage if a tagged
project homes to it, and a fully staffed BU shows nothing when its people's
projects home elsewhere. Roster size does not determine the total in either
direction.

When the rolling band below carries spend over its own (different) window, the
empty state says so rather than being suppressed — the month figure is true, and
the two windows are reconciled instead of one being hidden.

### Project spend keeps the project's Business Unit

`attribution_record.cost_owning_unit_id` is the project's Business Unit, stamped at
write time. Re-homing a
project changes future usage only, so a project row can show a real total beside
`$0.00 from this Business Unit`; the row says so. An admin applies the change to
recorded usage with **Migrate** (`API-Reference.md`).

### Broken down by (preview)

While the `ai-budget` preview is on, the Business Units list and each unit's
page say how the usage of the unit's **people** was broken down
(`peopleUsage` on both routes; `server/reporting/unit-people.ts`, words in
`shared/reports/unit-people.ts`):

- **Tagged by the person**: a tag, their repository's project, or their own
  "not on a project". Usage on a project from before bases were recorded counts
  here.
- **Their default**: the person's own default project placed it.
- **Assigned by a manager**: an assignment placed it.
- **Not broken down yet**: nobody has placed it.

The four add up to the people's total, beside "N of M signed in". Three things
hold it honest:

- **It is about people, not projects.** It follows where each person sits now,
  so a person's usage stays in their own Business Unit whatever project it
  counts towards. Assigning one unit's people to another unit's project moves
  nothing between units; only project figures move.
- **It is a different number from the unit's burn and from its projects list**
  and is never added to either. The projects list is a project figure: a
  project there shows its full total, with the assigned part marked and how many
  of those people sit in other units.
- **Assigned is never counted as tagged.** The coverage headline counts the
  person's own tags and defaults only, so a blanket assignment cannot make
  adoption look done.

Finance's project overlay is unchanged: it weights the bill by people's own
tags only. Assigned usage is not chargeback.

## What makes up a budget's spend

On the project page, opening a person's row under "Who and what" lists the lines that add up to that person's spend for the page's window, newest first: the newest five, then the rest behind "N earlier". A person can open their own row, the budget's project manager everyone's, and a reports manager everyone the page may name, so each can see whether spend is on the right budget. The lines are read when the row is opened, never with the page.

- **Two kinds of line.** A *session* line is one session's spend on this budget (rows with no session id are grouped per device instead). A *source-day* line is spend with no session: a provider-reported or reconciled day, for example GitHub Copilot billing, one line per person, tool, source, basis and UTC day, with the Copilot surface (CLI / IDE, Code review, Coding agent) named; a Copilot day split by surface is one line per surface, each with its own amount, and the lines add to the day exactly. Session lines read the telemetry ledger; source-day lines read the same lane the project page reads, so the lines and the page agree to the cent.
- **How it got here.** Each line says in plain words how it landed on the budget, from the row's recorded project basis: tagged by the person, the repository's `.tokenscope` file, a repository bound to the budget, the project code the session started with, the person's default budget, the person's default for Copilot days with no repository, or placed before TokenScope kept the reason. A Copilot day with no session reads "GitHub's usage report for <person>'s seat (gross), <surface>": gross usage at list price, not what was billed. A line with more than one basis is labelled by its largest part, prefixed "Mostly:". A session's lifetime cost reaches back at most 13 months (retention). The budget's project manager sees everyone's lines on it on either route.
- **This window and all time.** Cost and tokens are in the window. A session that also ran in another month shows what it has cost this budget in all.
- **Usage with no price.** A line, an activity or the total that leaves out OpenAI Codex usage with no price yet reads "at least" and is rounded down, or "Unknown" when nothing in it is priced. A line that is priced and cost a fraction of a cent reads "under $0.01".
- **Activity.** Each line names its kind of work; a line with more than one gives the amount of each.
- **Who sees what.** A member sees only their own lines. A viewer with a report grant that admits the project sees the people the project page names, under the same admission and people scope; the rest of the spend is in the total but not listed. A person's list is cut at the newest 500 lines and says so; the total covers every line.
- **Not here.** Spend placed by an assignment is not a person's own and has its own lines on the page; agent run cost is its own section.

## Splits by project type and by kind of work

The region report, the across-regions report and each Business Unit page can
split usage by **Project type** (billable, pursuit, internal) and by **Kind of
work** (the activity a session was tagged with). Pick one in the drivers table;
the choice rides the URL as `axis=project-type` or `axis=activity`, so a link
keeps it. A link naming an axis the report does not offer opens on projects.

- **Project type** has an **On no project** row for usage that sits on no project,
  and a **Projects** count on every other row (distinct projects with usage in the
  window). A project whose type is not known shows as **Project type not known**,
  never inside On no project.
- **Kind of work** counts a tag from a budget's activity preset as the standard tag it rolls up to (Bug Fix as Development), so budgets on different presets add up; see Data-Model, activity_preset.
- **Kind of work** has a **Not set** row for usage with no activity. When no usage
  in the window carries one, the table says where an admin defines the list
  (Admin, Activity tags). Spelling and case differences fold into one row.
- **Both are attributed usage.** They read the same rollup and the same clamp as the
  other drivers, so the rows add up to the table headline. On the chargeback lens
  the table carries the usual gap note: no provider bills by project type or kind of
  work, so these rows are never added to the chargeback headline.
- **A Business Unit page** shows them under **Burn split**, and the rows add up to
  the unit's burn. The drill route returns both splits as `splits` so switching
  needs no new request.
- **CSV.** Every report CSV that has project rows ends with `wbs_code` and
  `project_type`, blank on rows that are not projects (the driver exports, the
  per-person token sheet and the finance project overlay). The finance drill table
  shows both columns.

## Who sees the Reporting menu entry

Reporting shows in the menu exactly when `GET /api/v1/reports/meta` would list at
least one tab; both use `reportTabsFor` (`shared/nav/report-tabs.ts`). A developer
in a real region has their own region tab, so they see the entry. A developer with
no region (placed in the system holding region) and no Business Unit, grant or role
that gives another tab sees no entry, so nothing leads to an empty report. Managers
and admins always have a tab and the menu skips the query for them.

One case shows the entry with no tab: a person with people under them in the
directory. Reporting then holds only "My team", which needs no grant, and the
"no access" message is not shown.

## Spend by reporting line

Under the drivers on the Region tab, on the All regions report, on a Business
Unit's page and, for anyone with people under them, first on Reporting ("My team"), a card groups the same
spend by **manager** or by **job function**. It works in both lenses on the
Region tab, on All regions and on a Business Unit's page. All regions is the
company-wide view, so it is where the top of the manager chain shows; it is
offered only to people whose access already covers every region. "My team" is a view of
usage, so under chargeback it says so instead. In the billed lens
the groups read the same chargeable bill as the report's headline.

- **Manager.** One row per person at the top of a chain, each carrying that
  person's whole chain: their own usage plus everyone below them. A name that
  has people under it can be opened, one level at a time, with a trail back up.
  Inside a level the manager's own usage is its own row ("Name (own spend)").
- **Job function.** One row per value of one directory field (job title unless an
  Admin picks another: job title, department, division, company name,
  office location or the directory code (costCenter), set in Admin, Policies, Directory).
- **By today's reporting lines.** All spend, past included, is grouped by the
  manager chain and job function each person has in the directory now. The
  directory keeps no history, so when someone changes manager their past spend
  moves with them. Anyone the directory has no manager
  for is shown as a person at the top of a chain. People with a TokenScope account the directory
  does not hold (they have left, or were never in it) are **Not in today's directory**; guests
  are **Guest accounts**; identities known only from billing or a first enrolment are matched to the directory by
  email (an address counts when exactly one non-guest directory person holds it, across mail and
  sign-in name together, ignoring case and surrounding blanks; two people, or only a guest, is no match), and those
  who match none are **Not yet
  matched to a directory account**; spend of people whose whole chain lies outside what the report covers is
  **Chain outside this report**; in the job-function grouping, people whose field is empty are
  **No job function**. Each row says its own reason.
- **The groups add up.** Every row, with the special rows, adds to the report's
  total. In the billed lens a **Not tied to a person** row holds charges that
  belong to no person (GitHub's pooled bill when it is in the figure); it shows at the top of the chart only.
- **A loop in the directory** (A manages B, B manages A) puts the people in the loop
  at the top of the chart (whoever reports to one of them stays under them), so nobody is
  counted twice.
- **Who sees what.** The Region, All regions and Business Unit cards read exactly what those
  reports already show the same person; they add no name or amount. A manager
  without report access sees only their own chain on My usage, and asking for a
  manager outside it answers 404.
- **How it is built.** At each directory refresh the roster's manager links and
  job-function field are turned into two small tables (a person per row, and every
  ancestor and descendant pair), in the same transaction that replaces the roster.
  Reports read those tables and the usage rollups only; they never call the
  directory. Changing the job-function field rebuilds them at once from the stored
  roster. Upgrade: migration 0213 adds two roster columns, so the next directory
  read starts again from the first page, and job titles appear after it.

## The AI budget tab (preview)

While the `ai-budget` preview is on (Admin, Settings, Preview features: one switch
that turns on Count everyone and One AI budget together), Reporting has an
**AI budget** tab. With the switch off there is no tab, every AI budget route
answers 404, My usage is what it was, and no budget alert is raised. The tab
reads the billed figures only (`server/ai-budget/**`, `server/billed/**`).

### Who sees what

- **Admins and finance report readers** see the company, every tool and every
  Business Unit, and may set company and tool budgets.
- **A Business Unit owner** sees only their own unit: its budget, its spend per
  tool and its people. They set that unit's budget. They see no company or
  per-tool totals, and no month forecast (it would be built from company-wide
  figures); the status shows only whether spend so far is over budget.
- Everyone else gets 403. Opening a unit's people list is audited with ids and
  counts, never names or dollars.

### Setting budgets

Budgets are set for a calendar year at three levels: the **company** (all
tools), a **tool** (Claude, GitHub Copilot, Microsoft 365 Copilot, OpenAI Codex)
and a **Business Unit**. A year amount is split evenly over the twelve months, with
the remainder on December, or you can give each month. The levels need not add
up: a company budget below its tools' budgets is allowed, and the tab says by
how much they differ. A unit budget has no tool. Microsoft 365 Copilot can be
given a tool budget only while the `m365-copilot` preview is also on.

### Usage with no price

OpenAI Codex usage on a model with no rate, and Microsoft 365 credits with no price,
make an amount a floor. It is rounded down, reads "at least" ("Unknown" when nothing in
it has a price), and no pace, change, share, average or forecast is made from it:

- A Business Unit month has no forecast and no day it passes its budget. Its budget card
  shows no share or status, except "Over budget" when what is priced already exceeds it.
  The CSV adds a `burn_state` column (`at-least` or `unknown`) when any unit has one.
- A week holding such usage is never compared for "spending faster than usual".
- A project's budget alerts still say a budget was reached, with "at least" and no
  month-end pace.
- Renewal advice on an ending budget gives no monthly average when one of the months it
  would average holds such usage.

### How the forecast works

The rules are fixed, not settings, and are stated under the chart.

- **Settled** is per tool: a day is settled once two full UTC days have passed
  after it and that tool's pull from its provider succeeded for that day (every
  connected Claude source and every reconciled GitHub enterprise must have
  answered; a GitHub pull of older months does not cover the recent ones). The
  chart, the forecast and the alerts use this one rule. A day that is not
  settled is drawn as such and left out of the forecast. A day inside the
  month that no pull covered is forecast at the mean, not counted as spend, and
  listed as an incomplete input. "Settled through" names the latest day every
  tool has settled, and is left out while a tool has none.
- **This month**: the mean of the last 14 settled, complete days times the days
  remaining. **Later months**: the mean of the last 3 complete months, or of
  the complete months there are if fewer, with the basis named. A closed month
  is complete when none of its bill rows is flagged incomplete and its last day
  was covered by a successful pull; an incomplete month is named and left out.
- **Seats are fixed**: the current seat count at the current price, once for
  each month not yet billed, so a seat is never counted twice.
- Closed months count as billed. A tool with fewer than 14 settled days has no
  forecast; the company forecast leaves it out and names it.
- "What is driving the forecast" lists up to three lines from fixed rules, the
  largest dollar effect first.

### Billed, usage and Microsoft estimated

- **Billed** is what the providers bill: Claude as the Business Unit it is
  charged to, GitHub Copilot as the pooled figure, and the totals and budgets
  on the tab use it.
- **Usage** is what people used, whether or not it is billed. Projects, people
  and "This month by kind of work" are usage, are labelled so, and will not
  equal the billed total.
- **Microsoft 365 Copilot** dollars are estimated: credits at your price,
  indicative per Business Unit, and never part of a billed or chargeable total.
  They appear only while the `m365-copilot` preview is on. Buying a prepaid
  pool is not spend.
- **OpenAI Codex**, once an OpenAI bill with a price is read for the year, shows
  that bill in place of the indicative amount below, never both: it is in the
  billed total, has its own forecast from settled days, and the CSV column is
  `openai_billed_usd`. Amounts that lack a price carry `spend_incomplete`, and a
  day with no price at all stays out of the forecast's average. A month with Codex
  usage before the first month a bill was read is unknown, so the year reads "at
  least" with one note ("OpenAI's bill is read from November 2026"); a month with no
  Codex usage is not. Days not read after that first month make their month and the
  year "at least" too, with their own note, and are listed by month in the CSV. By unit
  marks the units whose people used Codex on such a day, and gives every unit owner the note. A year with
  nothing read yet and a day unread is unknown for OpenAI. A day is settled once a
  workspace read it after it ended and no other workspace still being read missed it. While OpenAI has no settled day, or no
  workspace is read any more, it does not hold back the other tools' settled day. A bill that is read but has
  no price yet is said to be that (`bill_unpriced`). Until a price is read its figure is the Codex usage TokenScope
  attributed to people, at its own rates, labelled indicative. It is left out
  of the billed total, the forecast and the spend chart. A month with only
  unpriced Codex usage reads Unknown, not $0, and usage with no price is never
  in the figure; a month holding any is flagged, even when the rest of that
  day's usage of the same model was priced. Codex figures always read in
  cents; a flagged figure reads "at least $N", rounded down to the cent
  (Unknown under a cent), on the card, the month line and the month tables.
  A Codex tool budget reads over once that usage passes it.
  The CSV carries it as `openai_codex_indicative_usd`. Model-tier exposure has
  a Codex block from the same usage; mixed-model and unpriced usage is shown
  outside every tier.
- **Model-tier exposure for GitHub Copilot** bands billed per-model money by
  tier and counts use in interactions. The sentence that a day's money is
  reported whole shows only when the window holds day-total rows; a window of
  per-model rows has no note. Anthropic's context-window bands are unchanged.
- When every connected GitHub Copilot organisation is NFR, the billed screens
  (AI budget, the Region and Business Unit heroes) say that no chargeable
  Copilot organisation is connected and that chargeable is Anthropic only,
  in place of "no bill received yet". With a chargeable organisation, or none
  connected, the copy is the no-bill copy.
- Per tool, the units plus one unallocated line (what the bill does not home
  to a unit) equal the tool's total. A unit without its own budget shows no
  status and gets no alert.

### Unused seats

A paid seat is unused when it shows no activity for 30 days (GitHub Copilot)
or 28 days (Microsoft 365 Copilot). A GitHub seat with no activity date counts
only if it was created more than 30 days ago. The list shows the person, the
last activity and the monthly cost, and removes nothing. The named list is for
Admins; a finance report reader sees the counts and the monthly cost
without names.

### Budget alerts

Alerts go to the inbox of admins and finance report readers who have signed
in: a tool or the company forecast over its year's budget, a Business Unit over
its own month budget (also to that unit's owner), and unused seats. Each is
raised once per alert per month, closes itself when the condition clears, and
all close when the switch goes off. They are evaluated after each usage rollup
on current figures only. An alert is never built on incomplete inputs: a tool
whose forecast has an uncovered day or an incomplete month raises nothing, the
company forecast alert waits until every tool has a forecast and none has an
incomplete input, and a Business Unit with an incomplete figure raises nothing.
An alert already open for such a subject closes until its inputs are complete.
OpenAI is the one exception: what is missing of its bill can only add, so when that is
the only gap, no day had to be filled in (none without a price or never read since the first of the 14 days
the forecast averages), and the forecast is already over, the alert
is raised, and the screen says "over" without an amount.

### My usage

My usage reads its money through the spend read layer (`server/usage/spend`; see
Spend-Read-Layer). **Top models** is `spendModelMix`: Copilot money is named by
canonical model, a display name and an id one row. **Daily spend** and the totals
beside it (`by model` legend, window total) come from the same read as the tools
(`spendByToolOverTwo`), over the last 30 or 90 UTC days to the request's own now, so the chart holds
telemetry and the provider's days, and its window total equals the attributed
headline for the same window; a day after the settled day is drawn partial. **Copilot:
where it was spent** is `spendBySurface`: the amount per surface, and a person-day
GitHub prices only as a whole is its own "Not split by surface" amount. The session
drawer's cost note for a credit-billed session with no credits reads the source's
`sessionCost` capability: "priced at the day", never `$0.00`. The session's cost itself
stays the telemetry ledger's, since a session is a telemetry grain.

Every tool's row on My usage shows its amount and days and opens to its models,
sessions and days, with the switch on or off. With the switch on, one line above the
rows states the person's quota for all tools together, for the current month, and an
opened row also states what is left where the tool's own provider sets a limit
(GitHub Copilot's included allowance when the rate plan states one; Microsoft's limit
when `m365-copilot` is on). A tool with no limit shows
spend only. A Codex row with usage that has no price reads "at least $N"
(rounded down to the cent), or Unknown when under a cent is priced, and says
so on the card; a month total of $0 with unpriced Codex usage reads Unknown.
The route flags it with `unpriced: true` on the `codex` tool, which it keeps
even when nothing is priced, and sends the flagged amount already rounded
down. "Where it went" follows the person's chosen range across tools; its
`by_tool` Codex entry carries the same `unpriced` flag and rounded-down amount.
The route is `GET /api/v1/me/ai-budget`.

### "day N of M"

Read from the server clock (`Forecast.dayOfMonth`), not from the data.
`daysElapsed` anchors the RUN-RATE on the latest event and falls back to the
month start when a scope has no usage yet, which is correct for the projection
and wrong for the caption.

## Project budgets

A project's budget is its **pool**: the `baseline` and `top-up` allocation rows
in force now that carry no `teammate_id`. Burst rows are excluded. A
per-developer cap is one member's share of that pool, sitting over the pool's
exact period ([Data Model](Data-Model.md#allocation)), so it is never added to
the total. Budgets block nothing: they are figures to report against.

Every project budget figure reads the pool the same way: the project page, the
My projects cards, My usage's per-project rows, the project at reports depth,
the Business Unit pages (each project's budget and the unit's total), the
budget drivers axis and the teammate drill's TokenSheet.

The per-project figure on Home and in `my_usage` is the viewer's own: their cap
in force now; else, when a pool baseline is in force, the pool rows overlapping
the month; else their caps overlapping the month; else the pool rows
overlapping it.

**Budget coverage.** The note under the region, whole-company and Business Unit
heroes (usage lens only) splits the window's usage into four parts:

- **on a budget**: tagged to a project that has a pool row over $0 whose period
  overlaps the window;
- **tagged, no budget**: tagged to a project without one;
- **untagged**: no project, from a source that can be tagged;
- **untaggable**: no project, provider-reported usage.

The parts foot to the hero's total. Only pool rows make a project budgeted: a
cap with no pool behind it does not. Coverage answers "was there a budget for
it", not "was it within budget".

**The budget alert.** The hourly `budget-alert` worker compares each project's
month-to-date complete spend (Claude and Copilot) with the project's budget,
read by the project page's own reader at the run's instant. A project with no
budget is never over. A project over its budget gets one `over-budget` inbox
item per month ([Background Workers](Background-Workers.md)). Before that, a
project whose spend reaches 80% of its budget gets one `budget-nearly-used`
item per month, to the same people; never after an `over-budget` item that
month, and nothing is blocked at either.
