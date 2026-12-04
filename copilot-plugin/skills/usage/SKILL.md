---
description: Show your month-to-date Copilot CLI token spend split by project budget, unallocated, and activity
---
<!-- generated from docs/skills/tokenscope/usage.md: edit that file, then run npm run sync:skill-prompts -->

# tokenscope-usage — Show Your Month-to-Date Usage

Show current-month TokenScope usage, split per budget, plus unallocated and
tagged (off-budget, categorised) spend. Covers Copilot CLI and any other AI tool
attributed to TokenScope.

## When to Use

- You want a quick read on where your token spend went this month.
- You want to see how much is sitting unallocated (and needs tagging).
- You want a breakdown by project and activity.

## Workflow

### Step 1: Fetch usage

Call the **`my_usage`** tool. It returns a usage summary with this shape:

```json
{
  "month_to_date": "2026-06",
  "total_cost_usd": "760.27",
  "total_tokens": 1903724896,
  "total_allocation_usd": "1000.00",
  "base_allowance_usd": "100.00",
  "total_quota_usd": "1100.00",
  "buckets": [
    { "project_code": "TokenScope-MVP", "display_name": "TokenScope MVP", "cost_usd": "760.27", "tokens": 1903724896, "allocation_total_usd": "1000.00", "is_active_now": true, "source": "assigned", "ended": false }
  ],
  "unallocated": {
    "total_cost_usd": "322.32", "tagged_cost_usd": "289.69", "untagged_cost_usd": "23.32",
    "needs_tagging_count": 8, "untaggable_cost_usd": "9.30",
    "soft_cap_usd": "100.00", "over_soft_cap": true
  },
  "tagged_spend": [
    { "activity": "Presentations", "cost_usd": "184.22", "tokens": 460000000, "sessions": 3 }
  ],
  "freshness_minutes_ago": 3,
  "note": "Updated from attribution_record."
}
```

### Step 2: Render three sections

**1. Budgeted (project) spend** — a markdown table from `buckets`:

```
| Project | Cost (USD) | Tokens | % of total |
|---------|-----------:|-------:|-----------:|
```

Sort by `cost_usd` desc; `% of total` is against `total_cost_usd`. Flag any
bucket whose `ended` is true as **(ended)** next to its name.

**2. Unallocated** (spend not on a project budget) — from `unallocated`: one line
`Unallocated: <total_cost_usd> / soft cap <soft_cap_usd>` and flag **OVER** when
`over_soft_cap` is true; then
`tagged <tagged_cost_usd> · untagged <untagged_cost_usd> · <needs_tagging_count> need tagging`,
adding `· no session <untaggable_cost_usd>` when that is above `0.00` — usage the
providers reported with no session behind it (Claude Chat, the Copilot coding
agent, the other non-Code surfaces). It counts toward the total and the soft cap
like every other dollar; there is just no session on it to tag, so it is never in
the tagging queue and must not be included in any "needs tagging" nudge.
Omit the section if `total_cost_usd` is `0.00`.

**3. Tagged spend** (categorised by activity, off-budget) — a table from
`tagged_spend`, sorted by cost desc; skip if empty:

```
| Activity | Cost (USD) | Sessions |
|----------|-----------:|---------:|
```

### Step 3: Footer + nudges

Footer line: `Updated <freshness_minutes_ago> min ago`.

> **Note:** Copilot CLI spend is **indicative** (telemetry-only) in v1 — priced
> from emitted AI-credit value (1 credit = $0.01 USD), not yet reconciled against
> GitHub billing. Expect a match within a few percent.

If `needs_tagging_count > 0`, nudge the user to tag those sessions
(`tag_session` MCP tool for a specific session, `project` skill to bind
the repo, or in the web app). **This is the landed-but-UNBOUND signal**: that spend
emitted and landed but binds to **no project** (and, multi-org, no tenant) — landing
is not attribution. `unallocated.needs_tagging_count` is the same figure the
`status` skill reads to decide landed-AND-attributed vs landed-but-unbound;
a non-zero count means status is **not** healthy until those sessions are bound.

If `buckets` is empty: "No attribution data yet — sessions appear ~5 minutes after
they complete (OTLP ingest lag), and the repo must have a `.tokenscope` file for
spend to attribute to a project."

If `my_usage` reports an authentication error, run the `tokenscope-setup` skill to
connect.
