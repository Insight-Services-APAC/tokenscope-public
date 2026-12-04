# Pulling project costs from TokenScope

A small client for the read-only project cost feed: AI cost per project per UTC day, by
tool and kind of work. Python 3, standard library only. The full description of the feed,
its limits and what it leaves out is in
[Project Cost Feed](../../docs/wiki/Project-Cost-Feed.md).

## 1. Get a token

A platform administrator creates a **system identity** under **Admin, System access** in
your TokenScope, scoped to named regions or named projects. The token (it starts `tsk_`)
is shown once. Keep it in your secret store, not in a file in a repository.

## 2. Run it

```bash
export TOKENSCOPE_URL=https://tokenscope.example.com
export TOKENSCOPE_FEED_TOKEN=tsk_...      # from your secret store

# the 26th, 27th and 28th of October 2026: the end day is left out
python3 pull_project_costs.py 2026-10-26 2026-10-29

# one project only
python3 pull_project_costs.py 2026-10-26 2026-10-29 HBR-2041
```

The output, for fictional data:

```
HBR-2041 2026-10-26 attributed claude-code / development: 41.250000
HBR-2041 2026-10-26 attributed claude-code / support and operations: 6.100000
HBR-2041 2026-10-26 billed claude-code: 44.870000
HBR-2041 2026-10-27 attributed claude-code / (none given): 18.400000
HBR-2041 2026-10-27 billed claude-code: 18.400000
attributed on projects: 65.750000
billed on projects:     63.270000
billed, not on a project: 212.340000 (partial GitHub months left out: 2026-10)
settled through: {"billed": {"anthropic": "2026-10-27", "github": null}, "attributed_counted_through": "2026-10-28T03:00:12.480Z"}
```

Attributed and billed are printed apart and are never added: they answer different
questions. The "not on a project" line appears only for an identity scoped to regions.

## What the script does

- Sends the token in the `Authorization` header, never in the address.
- Follows `next_after` until it is empty, so a long list of projects arrives in pages.
- Keeps `not_on_a_project` from the first page, the only one that carries an amount (the others say `see_first_page`).
- Waits for `Retry-After` and tries again on a 429.
- Marks every attributed line of a project that carries `dollars_incomplete` (Microsoft 365 credits with no price yet) with "(dollars incomplete)", and prints a warning and an "at least" total, because those attributed dollars are a lower bound (billed lines come from the bill and are not affected).
- Prints an "agent run cost" line per agent and day when your TokenScope reads agent run cost from Azure (a project's `agent_cost` part), and a separate "agent run cost (Azure, separate)" total that is never added to attributed or billed. A day with no US dollar figure prints as incomplete, not 0. It also warns on stderr about days still filling, from the project's `agent_cost_coverage`. Against an instance with that source off the part is absent and the output is as above.
- Handles money as decimals, because the feed sends it as strings.

Treat the last days of a window as provisional: `settled_through` says how far each side
can be trusted. To keep a closed period, store what you pulled after it settles.
