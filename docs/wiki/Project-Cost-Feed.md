# Project Cost Feed

A read-only interface that a timesheet or project system pulls from: **AI cost per
project per day**, by tool and by kind of work, with the day the figures are settled
through. TokenScope is not a timesheet system, so the feed carries AI spend only. It has
no hours, no rates, no timesheets, and no rows about a person.

This page is for the administrator who sets it up and the developer who calls it. The
route is listed in the [API Reference](API-Reference.md#project-cost-feed-system-identities);
the security reasoning is in [Authentication & Security](Authentication-and-Security.md#system-identities-the-project-cost-feed).

## What you get

For each project in the caller's scope, for each UTC day in the window, two lists that are
never added together:

- **`attributed`**: what people's usage on that project cost, by **tool** and **kind of
  work** (a label from the activity types, such as `development`, `testing` or `support and
  operations`, in lower case; `other` when the person typed a label that is not one of the
  activity types, so free text never leaves TokenScope; `null` when the usage carries none). The activity types are chosen by your administrators and are sent to the system as their label (trimmed, in lower case), so do not name people or clients in an activity type. This is the "show me" figure, the same as the project page.
  It includes usage that no bill charges, such as a personal subscription or a pooled seat.
- **`billed`**: what was **charged** to the project, by **tool** only (the billed side has
  no kind of work). These are the project page's chargeback figures.

Attributed and billed are different questions. A system that adds them double counts.

When the installation reads AI agent run cost from Azure (the agent cost export is set up,
see the agent cost pages), a project that has agents linked to it also carries
**`agent_cost`**, a separate part beside `days`. It holds one **agent run cost** row per
agent per UTC day: the agent's name, its Foundry resource, no person, and `kind_of_work`
`null` (not given). This is the Azure figure. It is neither attributed nor billed and is
**never added into either**. It was put beside `days`, not into the `attributed` or `billed`
lists, so a consumer that sums those lists is unaffected. When the source is off, the key
is absent and the response is the same as it was before.

A caller whose scope is regions also gets **`not_on_a_project`** on the first unfiltered page: the
billed charges that sit on no project (Anthropic usage nobody tagged to a project, the
pooled GitHub Copilot charge, which is billed per Business Unit and never split by
project, and OpenAI's charge while an Admin has turned it on). TokenScope does not spread them over projects. They are there so the caller can
see what its project rows leave out.

## 1. An administrator creates a system identity

An Admin opens **Admin, System access** (`/admin/system-access`) and
chooses **New system identity**:

1. **Name** the system that will call (for example "Timesheet system"), with an optional
   note of up to 300 characters.
2. **Scope** it to **named regions** (every project in them, now and later) or **named
   projects** (only those). A scope is one kind, never both, and always names something:
   there is no "everything".
3. **Rate limit** in calls per minute (1 to 20, default 10). A nightly pull needs a handful of calls; the platform's own limits (section 5) sit well above 20 a minute.
4. Choose **Create**. The token (`tsk_` followed by 43 characters) is shown **once**.
   Copy it into the calling system's secret store. TokenScope keeps only a keyed hash of
   it, so a lost token cannot be shown again: revoke the identity and create another.

The page lists every identity with its scope, its last four token characters, who created
it, when it last read, and a **Revoke** button. **Revoking stops the identity on its very
next call.** The row stays in the list as revoked so the history is kept.

The same actions are the admin routes `GET` and `POST /api/v1/admin/system-clients` and
`POST /api/v1/admin/system-clients/{id}/revoke`.

## 2. The request

```
GET /api/v1/feed/project-costs?from=2026-10-26&to=2026-10-29
Authorization: Bearer tsk_<the token>
```

Send the token in the header and nowhere else. A token in a URL ends up in logs.

| Parameter | Meaning |
|---|---|
| `from` | First UTC day, `YYYY-MM-DD`. Required. |
| `to` | The first UTC day **left out**, so `from=2026-10-26&to=2026-10-29` is the 26th, 27th and 28th. Required. At least 1 and at most 62 days after `from`. |
| `project` | One project code, to read a single project of the scope. Optional. |
| `after` | A project code. Returns the projects after it, in code order. Pass the previous response's `next_after`. Optional. |
| `limit` | Projects per page. Default 200, at most 1000. Optional. |

Every day is a UTC day, because the providers report and bill in UTC. TokenScope does not
convert days to a local zone.

## 3. The response

A worked example, for an identity scoped to the APAC region. The data is fictional.

```json
{
  "window": { "from": "2026-10-26", "to": "2026-10-29" },
  "as_of": "2026-10-29T03:14:07.512Z",
  "settled_through": {
    "billed": { "anthropic": "2026-10-27", "github": null },
    "attributed_counted_through": "2026-10-29T03:00:12.480Z"
  },
  "projects": [
    {
      "code": "HBR-2041",
      "name": "Harbour Analytics",
      "region_code": "APAC",
      "days": [
        {
          "day": "2026-10-26",
          "attributed": [
            { "tool": "claude-code", "kind_of_work": "development", "cost_usd": "41.250000" },
            { "tool": "claude-code", "kind_of_work": "support and operations", "cost_usd": "6.100000" }
          ],
          "billed": [{ "tool": "claude-code", "cost_usd": "44.870000" }]
        },
        {
          "day": "2026-10-27",
          "attributed": [{ "tool": "claude-code", "kind_of_work": null, "cost_usd": "18.400000" }],
          "billed": [{ "tool": "claude-code", "cost_usd": "18.400000" }]
        }
      ]
    }
  ],
  "next_after": null,
  "not_on_a_project_reason": null,
  "not_on_a_project": {
    "anthropic_usd": "212.340000",
    "github_usd": "0.000000",
    "billed_usd": "212.340000",
    "github_chargeback_enabled": false,
    "github_partial_months": ["2026-10"]
  }
}
```

Reading it:

- **Costs are strings** with six decimals, in US dollars. Each cell is rounded to six
  decimals when it is written, so a sum of cells can differ from an unrounded total by
  a millionth of a dollar per cell; nothing is rounded after that. Parse them as decimals, not floats.
- **A day appears only when it has a figure.** On the billed side a cell that sums to zero is
  left out. On the attributed side a day with usage appears even when its cost is zero (for
  example Microsoft 365 credits that have no price yet). A project with no usage and no
  charge in the window is not in `projects` at all.
- **`agent_cost`** is on a project only when the installation reads agent run cost and the project has an agent linked in the
  window. `rows` has one row per agent per day from the day the agent was linked to the project
  (and to the day it was unlinked), up to the last settled day; each has `day`, `kind`
  (`agent-run-cost`), `agent`, `foundry_resource`, `kind_of_work` (`null`), `cost_usd` and
  `incomplete`. `foundry_resource` is the Foundry resource's own name, never its Azure resource id. A day Azure gave no US dollar figure for is a row with `cost_usd: null` and
  `incomplete: true`, never `0`. `incomplete` lists why the project's agent cost is a lower bound:
  `manual-agent` (an agent with no per-agent figure, such as a Copilot Studio or Microsoft 365
  agent, is linked and gives no rows), `not-delivered` (days Azure has not yet delivered: they are
  missing, not zero) and `not-usd` (days with no US dollar figure). A project that has only agent
  cost, and no attributed or billed day, still appears, with `days: []`. The Finance
  equality described below concerns the billed rows and does not include agent rows.
- **`agent_cost_coverage`** is on a project whenever the installation reads agent run cost and the project has an agent linked in the window (it is absent when the source is off or nothing is linked). It holds `delivered_through` (the last day Azure has delivered, or `null`), `still_filling_days` (the newest settled days, normally two, whose figures may still change) and `incomplete` (`true` when `agent_cost.incomplete` lists a reason). A project whose agent days are all inside the window and delivered reads `incomplete: false` with `still_filling_days` naming the days that may still move.
- **`dollars_incomplete`** is on a project when Microsoft 365 credits in the window have no
  credit price yet. Its dollars are then a lower bound, as the project page says ("dollars
  incomplete: no credit price for 2026-10"). It is absent otherwise.
- **`settled_through`** says how far each side can be trusted. The billed figures for
  Anthropic are settled through `2026-10-27` and GitHub has no settled day inside this window, so the
  28th is still filling. These are read for the window you asked for: the date is the last day
  of an unbroken run of settled days that starts on the window's first day, so a gap is never
  skipped, and a window whose first day is not settled reports `null`. The billed values are days. `attributed_counted_through` is not a day: it is a UTC timestamp
  (for example `2026-10-29T03:00:12.480Z`), the last moment up to which every recorded usage event was counted with
  nothing queued, or `null` if that has never happened. The figures are read live, so usage
  recorded after that moment may already be partly in them; treat it as still moving. It says nothing about the billed
  settlement above. Re-read a day after it settles; do not treat a recent day as final.
- **`as_of`** is the server's clock for this answer. The feed is read live, not cached.
- **`not_on_a_project`** is the billed money with no project, for the whole scope and
  window. In the example it is Anthropic only: GitHub's pooled charge is a monthly figure,
  so it is counted only for months wholly inside the window (`github_partial_months` names
  the months that are not), and only when GitHub chargeback is turned on
  (`github_chargeback_enabled`).
  While OpenAI is charged in the window it also has **`openai_usd`** and **`openai_complete`**; otherwise
  both keys are absent. `openai_usd` is `null` when none of the charge is known, which is unknown, not zero.
  `openai_complete: false` means that part of it has no price, or that OpenAI's bill was not read for a charged
  day in the window, so `openai_usd` and `billed_usd` are at least what they say. An unread day names no
  person, so it makes every region's figure incomplete. Project rows never hold OpenAI's charge. Usage OpenAI billed that matches no person has no
  region, so it is in no region's figure; Finance shows it under "No Business Unit".
- **`not_on_a_project_reason`** is always present. It is `null` when `not_on_a_project` has an
  amount. When `not_on_a_project` is `null`, the reason says why, and `null` never means zero:
  `project_scope` (the identity is scoped to named projects), `filtered` (the request named
  `project`) or `see_first_page` (the request has `after`; the amount is on the first page).

## 4. Paging

Projects are returned in code order, up to `limit` per page. When `next_after` is not
`null`, there is another page: repeat the request with `after=<next_after>`. Stop when it
is `null`. `not_on_a_project` carries its amount on the first page only (the request with no
`after`), so keep it from there; later pages have `not_on_a_project: null` and the reason `see_first_page`.

## 5. Errors

Errors use the product's problem shape (`type`, `title`, `status`, `detail`).

| Status | When | What to do |
|---|---|---|
| 400 | A parameter is missing or malformed, `to` is not after `from`, or the window is over 62 days. | Fix the request. |
| 401 | The token is missing, not recognised, or **revoked**. The response carries `WWW-Authenticate: Bearer`. | Ask an administrator for a new identity. Do not retry. |
| 429 | The identity went over its per-minute limit. The response carries `Retry-After` (seconds). | Wait that long. Calls over the limit still count, so a caller that keeps retrying stays refused for the rest of the minute. |
| 403 or 429 without the fields above | The platform's own limits: the app allows one token 1,200 calls and one address 3,000 per 5 minutes (counted on each app replica), and with Front Door its WAF blocks one address (403) at 6,000 per 5 minutes by default. Other callers behind your address count too. These answers are not in the problem shape above and carry no identity. | Slow down and retry after `Retry-After` where one is given. |

Page through a long window with one request per page and a pause, not a burst. The per-identity
limit is at most 20 a minute. A nightly pull needs a handful of calls.

## 6. What is audited

Every call that reaches the identity check is written to the audit log against the identity:
`system-client-read` for a successful read (with the window, project and page asked for), and
`system-client-denied` for a revoked token, a rate-limited call or a bad request, and
`system-client-failed` (outcome `failed`, the request and no error text) when the read itself fails, such as a statement timeout. One path is
not audited: a revoked token that is over its limit gets a 429 with no audit row. Creating and revoking an
identity are audited as `system-client-created` and `system-client-revoked`. A token that
matches no identity cannot be tied to anyone, so it is logged by the server but not written
to the audit table.

## What the feed does not promise

- **Agent run cost is not in a total.** `agent_cost` is the Azure figure for running an agent,
  a third thing beside attributed and billed. Keep it in its own column.
- **No person-level rows, ever.** The grain is project, day, tool and kind of work.
- **No hours, rates or timesheets**, in or out. TokenScope does not know what a person's
  time costs.
- **Billed rows are the project page's chargeback figures.** A project's billed rows add
  up to the chargeback total on its page for the same days. They are not an invoice, and
  they move as each provider settles (see `settled_through`).
- **Project rows and "not on a project" are by different homes.** A project's rows follow
  the project's region. The Finance view homes spend by the **person's** region. A region
  scope's project rows plus `not_on_a_project` therefore equal the Finance total for that
  region only when the people and the projects sit in the same regions (a ruling by the product owner, not a bug). Where they do
  not, the two differ by exactly the spend that crosses a region boundary.
- **A project-scoped identity gets `not_on_a_project: null`** with the reason `project_scope`. The money with no project
  has no project boundary to total over, so it is only given to a region scope. The same
  is true of any request that names `project` (reason `filtered`) or `after` (reason `see_first_page`).
- **"Not on a project" is billed money only.** There is no attributed counterpart, because
  attributed usage with no project is no project's cost.
- **Not a snapshot.** A figure for a past day can change when a provider corrects it, and
  the feed shows the figure as it stands now. Keep what you need for a closed period
  in your own system.
- **The shape may change when the first consuming system tells us what it needs.** What a
  given timesheet or project system wants (fields, grain, how it names a project) is not
  settled; the feed identifies a project by its code and name, and nothing else.

A runnable client is in [`examples/project-cost-feed`](../../examples/project-cost-feed/README.md).
