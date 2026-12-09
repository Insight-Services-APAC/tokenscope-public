# Agent Run Cost

What the AI agents of a project cost to run, shown on the project beside what the people on it
cost. It is **optional and off** until an installer turns it on
([setup](../DEPLOY-AZURE.md#optional-agent-run-cost), [settings](../CONFIGURATION.md#optional-agent-run-cost-foundry)).
When it is off, nothing about agents appears anywhere. Admins link agents to projects: see
[Agent Run Cost, admin](Agent-Run-Cost-Admin.md).

## What it shows

- **Per project:** the cost of each linked agent per day, and the project's cost in parts: building
  and changing, supporting and running, the agents' run cost, and "kind of work not given". The parts add up to
  the project's total, and the project's budget and forecast cover all of them.
  On the project's page, "What the money bought" lists the agents' run cost as its own line beside the
  kinds of work, so the lines add up to the headline; "Top models" measures its share against people's
  attributed spend and says so (agents run no model a person chose); and "Every agent" shows the month
  the page shows, whether that is this month, last month or a month picked in the address.
- **Per agent, for admins:** the Microsoft Foundry agents found in the cost data, with their first
  and last day seen and cost so far, and the project each is linked to. An agent with no project
  is listed as such; its cost is on no project and is never spread across projects.
- **In US dollars.** The figure is the source's own US dollar cost. Where the source gives no US
  dollar figure for a day, that day adds nothing and the project says "agent run cost not in US
  dollars". TokenScope does not convert at a rate of its own.

## Where the figures come from

**A daily Azure Cost Management export.** Your administrator creates an export of actual cost in
Azure, once a day, to a storage container; TokenScope reads the files under its own Azure
identity (never a person's sign-in). Foundry tags each model charge an agent makes with the
agent's name, and the export carries that tag. The Cost Management Query API is not used.

An agent is identified by its Foundry resource and its name, so the same name in two Foundry
resources is two agents.

## How the files are read

TokenScope reads every export it finds under the configured directory and reads a month again
only when that month's run changed. Reading a month replaces what was stored for it, so a
correction that lowers or removes a charge is carried through, and a month with no tagged rows
is emptied. Where two exports carry the same day, resource and agent, the figure from the export
that ran last is used, and the charge is counted once.

What "delivered" means follows from these rules, and the run detail names each one that applies:

- **A run counts only when it is complete.** If a run's manifest lists a file that is not there
  (the export is still writing, or a file was lost), that run is ignored and the export's
  previous complete run for the month is used. The run detail says which run was ignored.
- **An export that stopped is left out.** An export is active when it ran within 3 days of the
  newest run of any export. Delivery runs only as far as the least-delivered active export. An
  active export that has run for earlier months but not yet for a later one holds delivery before
  that month. A stopped export is named ("Export <name> has not run since <day>; it no longer
  counts toward delivery").
- **A tagged row that cannot be read holds delivery.** Delivery stops the day before that row's
  day (the day before the month's first day if the row has no readable day). The count of such
  rows and the first day stay in the run detail on later runs until a new run replaces the month.

This was built and verified against recorded export files only. The first live install confirms
it against a real export.

## What it cannot show

- **No per-agent figure for Copilot Studio and Microsoft 365 agents.** Microsoft does not report
  run cost per agent for them, and Cost Management does not list them. An admin can add one to a
  project by hand; it then reads "<name>: no per-agent figure" and is never shown as zero. A project
  holding one has an incomplete total and forecast, and no budget status or alert is worked out from it.
- **Calls with no agent tag.** A call an agent makes to a model in another Foundry resource, and
  Marketplace models (Claude among them), are not tagged to the agent. They stay in Azure's
  direct model cost and are not on the project.
- **History starts at the first tagged day.** Foundry began tagging in November 2026. Earlier days
  are not marked incomplete: there was no agent cost to know. The first day is labelled on the project.
- **A delay of 8 to 24 hours.** Cost Management posts a day's cost the next day. The two newest
  settled days may still be filling, so they do not mark the project incomplete. An older day
  that has not been delivered marks the project incomplete for that day, and clears when the
  day arrives.
- **Nothing else about the agent:** no owner, no inventory, no prompts, no usage detail.

## Related

- [Reporting](Reporting.md) for how project figures and budgets are built.
- [Deployment & Operations](Deployment-and-Operations.md#optional-agent-run-cost) for the install pointer.
