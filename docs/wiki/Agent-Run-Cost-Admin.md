# Agent run cost: linking agents to projects

This page is for the administrator who keeps the list of agents. Turning the source on and
granting TokenScope read access to the cost export is on the setup page, [Agent Run Cost](Agent-Run-Cost.md). Once the
export is read, the agents it holds are listed at **Admin, Organisation, Projects, Agents**
(`/admin/agents`). Nothing about agents appears anywhere until the source is on.

## What the list shows

For each agent: its name, the Foundry resource it runs in, the first and last UTC day the cost
data names it, its cost so far in US dollars (the sum of the days that have a US dollar figure),
and the project it is on, or "No project".

Agents with no project come first, under **Agents with no project**. Their cost is on no project
and is never spread across projects; it stays in that list until you link them.

The page also says when the export was last read, and, when the last read failed, why (for
example that TokenScope cannot read the export container and needs read access granted on it).

Who sees what: an Admin sees every agent. A region admin sees an agent only when it has
never been on a project outside their own region, and can link an agent only to a project in their
own region. An agent that was once on another region's project stays hidden from them even after it
is unlinked or moved, and an agent added by hand is seen only in the region it was added in.

## Link an agent to a project

Choose **Link to a project**, pick the project and the day the link starts. The day starts as the
first day the agent was seen. Cost from that day on counts towards the project, and the project's
page shows it as run cost. A project can hold several agents; an agent is on one project on any
day.

Days are UTC days, the same as the cloud bill. TokenScope does not convert them to your time zone.

## Move an agent

**Move** opens the same dialog, from today by default. The current link ends the day before the
day you choose and the new one starts that day, so cost before that day stays on the old project
and only cost from then on moves. Use it when a name is reused for a different piece of work.

A move cannot start before a later link that has already begun, because that would erase a stretch
of history. TokenScope says which day is in the way; choose a day after it or move that later link
instead. A day in the future is refused. A project that ended before the day is refused.

**Unlink** takes an agent off its project from today. Earlier cost stays where it was and the agent
returns to the list of agents with no project.

Every link, move and unlink is written to the audit log, with the links before and after.

## Add an agent by hand

Copilot Studio agents and Microsoft 365 Copilot's own agents are not in the cost data, so
TokenScope cannot find them. **Add an agent by hand** takes a name, the kind, and a project. It
starts on that project today.

Microsoft does not report run cost per agent for these kinds, so such an agent shows as "no
per-agent figure". It is never shown as zero. A project that holds one shows its total and
forecast as incomplete, and no budget status or alert is worked out from an incomplete total.
Unlinking the agent removes that mark from today on.

**Remove** is offered only for agents added by hand, and only while the agent has never been on a
project. An agent that has been on a project cannot be removed: end its link instead, and its
history stays. A Foundry agent comes from the export and is not removed; unlink it instead.
Agents added by hand belong to the region of the admin who added them, and a name is unique
within a region and kind.

## Kinds of work and the parts of an agent's life

A project with agents shows its cost in parts: the agents' run cost, building and changing,
supporting and running, and kind of work not given. Which part a kind of work belongs to is set at
**Admin, Organisation, Activity tags**, in the column "Part of an agent's life" (shown only while
agent run cost is on): Building and changing, Supporting and running, or Not given.

The standard kinds start mapped: development, testing, release, documentation and research are
building and changing; support and operations and admin are supporting and running. A kind you add
has no part until you set one, and spend with no part, or with no kind of work, counts as "kind of
work not given". It is counted in the total, never dropped and never guessed into another part.
Changing a part is audited.

## What this does not cover

Calls an agent makes to a model in another Foundry resource, and Marketplace models, are not tagged
in the cost data and are not on the project. The project page says so.
