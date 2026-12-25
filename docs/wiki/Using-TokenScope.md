# Using TokenScope

For the people who use TokenScope every day: what the words mean, and what
happens when. The same text is on the **How TokenScope works** page in the
product (account menu, or the link in the footer).

## The words

### Session

One working session in your AI coding tool. If you resume it later, it carries on as the same session. A session is what you tag to a project. Helpers the tool starts along the way count as part of it.

### Device

One tool on a computer, connected to TokenScope. Containers that use the same tool and share one home folder usually count as one device. You name and revoke your devices on My account.

A device reads Sending when TokenScope has recorded usage from it in the last 24 hours, Idle when none has been recorded for up to 30 days, and Not in use after that. A device connected in the last 30 days with no usage yet reads Idle. Cannot send means TokenScope is rejecting the credential the device sends with, and it is the only state that is a fault.

### Provider-recorded day

Usage your provider counted for a day beyond what was recorded from your devices. It has a date and an amount but no times, because the provider reports it by the day. You can tag it to a project the same way as a session.

### Unallocated

Usage that is not on a project. It counts under your Business Unit until you tag it to a project.

### Allowance

An amount of unallocated usage per person each month that TokenScope treats as normal. It is the same for everyone. Going past it shows on your own pages and to the owner of your Business Unit. It stops nothing.

### Budget

An amount set for a project. Budgets are for reporting: TokenScope enforces no limit and blocks nothing.

### Business Unit

The part of the organisation that usage is reported under. Each person is placed under one, and a Business Unit can have owners who can see its figures.

### Usage

The answer to "what did I, my project or my Business Unit use, and on what?" Usage comes from your devices and from the provider's own figures. Budgets read Usage figures.

### Totals as of

A project's total on My projects, and in the against-budget column of My usage, counts everyone's usage on the project. Its finished days are added up every 15 minutes, so the line above the cards says when: "Totals as of" a time. Today's usage is always counted at once. A card or row marked Updating has a change still being worked in, such as a new assignment; one marked Behind has not been added up for over half an hour. Each project's own page shows its members' usage the moment it arrives.

### Chargeback

The answer to "what does each Business Unit pay?" Chargeback figures come only from the provider's usage and billing data.

### Estimated

A figure that may still change. Chargeback figures read Estimated, then Settling, then Provisional, on each provider's own timetable. Usage marked indicative was worked out from the devices' own reports and may differ from what the provider records.

### Dismissed

An item you have decided to leave unallocated, so it stops asking for a decision. The usage stays in your unallocated total. You can restore it from the Dismissed list. If its cost later grows by more than $1, it comes back to your list of usage to tag.

### Why is my number not the provider's?

TokenScope shows two different things and keeps them apart. Usage is what your tools did, worked out from what your devices report and from the provider's per-day figures. Chargeback is what the provider bills, and it is what each Business Unit pays. Usage does not have to add up to a bill, and a bill does not have to add up to your usage.

For example, your devices report $40 for a day and the provider's own figure for you that day is $52. Your Usage shows $52, with the extra $12 listed as a provider-recorded day for you to tag. The provider's invoice can still read another amount, because it covers every person and tool on the account and is issued on the provider's own timetable.

### Estimated figures

Some figures are worked out by TokenScope and not read from the provider. Your devices report how many tokens were used, and TokenScope prices them from the provider's published rates. Usage from Copilot, usage sent again later to fill a gap, and usage from a Claude organisation TokenScope does not check against the provider's figures are marked indicative for this reason.

For example, a session of one million input tokens at a list rate of $3 per million reads $3.00. If your contract rate or a discount is different, the provider's figure for the same session will be different too.

### Figures not settled yet

A figure keeps changing for a while after its day ends. Devices send late, and each provider finishes its own figures on its own timetable: about 30 days after the day for Anthropic, and some time after the month ends for GitHub Copilot. A day that is still filling is drawn partial and left out of trends and averages, so it never looks like a dip.

For example, on the 3rd of the month, last month's chargeback still reads Estimated. The same month read after the provider has settled can be higher or lower, and that later figure is the one to compare with the bill.

### Days are UTC

Every day in TokenScope runs from 00:00 to 24:00 UTC, because the providers report and bill in UTC days. A month and a budget period follow the same days. The time of a single event, such as when a session ran, shows in your own time; only the days are UTC.

For example, work you finish at 9am on 1 December in Sydney (UTC+11) happened at 22:00 on 30 November UTC, so it counts on 30 November and in the November total.

## What happens when

### I go over a budget

Nothing stops you or your tools. The project reads Over on My projects. Its managers and the owners of its Business Unit see it counted on My projects and on their Business Unit, as it nears and passes its budget; nobody gets an inbox item for it.

### I see a suggested project on a row

A row in your list of usage to tag can carry a suggestion: a project name with an Accept button. It appears only when at least 3 of your sessions on the same device were tagged in the last 30 days and at least 70% of them went to one project that you are a member of today. Provider-recorded days work the same way, using your own earlier tags for the same tool. A fixed rule decides this, not a model, and a project that has ended or that you have left is never suggested.

Nothing is tagged until you click. Hover the suggestion to read why ("8 of your 9 sessions tagged in the last 30 days on this device went to this project"). Accept tags that one row. "Accept these" at the top tags the suggested rows listed (up to the 100 the list shows per kind) and nothing else, one project at a time, and tells you how many went to each project. A wrong tag is changed the way any tag is.

### My work is placed and labelled without me tagging it

Unless your organisation switched it off, the plugin labels your work as you go, and TokenScope places it in a project when one of the sources below names it. Nothing is guessed: work that matches no rule stays unlabelled, and you can tag it as before.

**The label** (an activity, sometimes a use case) comes from fixed rules on your machine. They look at your branch name, your commit subjects, the commands you run and the paths of the files you edit:

- Edits in the repository, commits and builds are Development.
- A test run is Testing, except inside a session that has only read so far, where it is part of the review. A deploy or a publish is Release.
- Comments, ready and merge on a pull request, and replies to review threads, are Coordination.
- Reading CI logs or service logs, and health checks, are Support and operations.
- Fixing after a review or a failed check is Rework.
- A session that only read and searched is Review from its start, decided when it ends.
- Reading files keeps the label you are in. Any other command that matches nothing ends it: the work after it stays unlabelled until something matches again.

Your organisation's own rules (Admin, Settings, Classification) are used before these. The plugin never sends code, prompts, command text, file paths or the repository's address. It sends the label, the work item from the branch (such as `web-app#42`) and a one-way hash of the repository's remote address.

**The project** comes from the first of these that answers:

1. your own tag, "Not on a project" included;
2. the repository's committed `.tokenscope` file;
3. your organisation's binding of the repository to a project (you must be a member of that project);
4. the project your tool was launched for (`TOKENSCOPE_PROJECT`);
5. for Copilot days nothing else placed, your default Copilot project (set on Account; My usage asks for it when your usage with no project is over your allowance).

Anything still unplaced is listed on My usage under "My sessions", filtered by "No project"; in Sort my work it is grouped by repository. A member of a project can bind a repository to it from there, which places their waiting sessions from it and the work of every member after it.

Your tag wins over everything after it in that list. You can turn labelling off for yourself in your tool's status command. Your sessions are then still placed by a binding your organisation made.

### I tag a session from my AI tool

Ask your AI tool to tag the session. If your tool supports forms (Claude Code
does), TokenScope asks with a form: pick one of your own budgets, "Not on a
project", or "Not listed: request a new budget", and an activity. If the session
is already on a budget, it tells you how much would move from each place it sits
now (spend on no project included) and where it goes, and moves nothing until you
confirm. That holds for "Not on a project" too. A direct tag from the tool, where
it names a budget, asks the same; naming no project directly (a null project) is
taken as your explicit answer and is applied without a question. A new budget request goes to an
admin as it would from the website. The name of a requested project cannot hold a
web address (`://` or `www.`). Tools without forms ask the same questions
in the conversation. Ask "how do we attribute here?" to see your region's
activity types and any guidance your admins have written.

### I dismiss an item

It leaves your list of usage to tag and moves to the Dismissed list. Its usage stays unallocated, and you can restore it.

### I open a day on My usage

Pick a day on the Daily spend chart, with the mouse or the arrow keys and Enter, to see that day session by session: one lane for each session across the 24 UTC hours, coloured by project, with the busiest stretch boxed and a table of the same sessions. Only you can see it. Nothing in a report or on a manager's page shows your day this way.

For example, if Tuesday cost $750, the lanes can show that four sessions ran at once between 14:10 and 15:40. A session that ran across midnight shows only its part of that UTC day, and its cost is the cost on that day.

### My project ends

You can no longer tag usage to it. On My projects it folds under Ended projects, unless it has usage in the month shown, when it stays listed above the fold. Under Last month, a project that ended during that month keeps its card.

### I stop using a device

After a day with no recorded usage it reads Idle, and after 30 days it moves under Not in use on My account. Neither is a warning. It may still be able to send, so revoke the devices you no longer have. Revoking takes away its credential for sending, and connecting a device again is quick.

### I use a personal subscription

Declare it on My account for the Claude tool, or Codex on a ChatGPT plan, that you pay for yourself. The usage stays visible in your Usage figures and is not flagged for having no company bill behind it. Declaring does not by itself change Chargeback.

## On the pages

### Sort my work

**Sort my work**, in the header of every page, holds what has no project, what has no kind of work, and the labels that were set for you. Its number is the sessions and days still waiting for a project. Answer a group once, or open it with "Look inside" and answer one at a time; every answer has Undo. Naming the project of a group that is one repository also places the new work from that repository there. That stays after an Undo. "Already sorted" shows what has an answer, to change it. "Not for a project" and "Dismiss" leave usage with your Business Unit. Nothing is blocked while you decide.

### The session drawer: "Against your typical session"

Open a session and the drawer says how it compares with your typical session that month: your median and your 90th percentile (p90), and whether this one is above either. It appears once you have at least 5 sessions that month, and says so below that. When cache writes make up half or more of a Claude Code session's cost, it links to the cache time limit tip.

### The project page

The page opens with one sentence: how much of the budget is used, and where the month (or the project) ends at this pace, for example "$1,204.75 of $2,500 used. At this pace, October ends at $1,334." Under it are a chart of spend against the budget and the same total split by tool and by kind of work. Open a tool to see its models and how the usage got to the project. When some usage has no price yet the sentence says "At least" and gives no month end. Going over a budget stops nothing.

A project with no end date is counted over the current month. A project with an end date is counted over its whole life; its people are still counted over the month, so that list names the month and has its own total.

"Who and what" lists the people, largest first, with their active days, their last use and the change against last month (the same number of settled days on both sides). With more than eight people it names five, with the rest on one line and a box to find someone. Open your own row to see your newest sessions here; the project's manager can open anyone's. When one person is more than half of a rise of 10% or more, a sentence says so, and managers get "Ask them about it", which puts a notice in that person's inbox ("Something was sent to you"), at most once a day per person. When some of a person's usage has no price yet, their change reads "Not known" and nobody is named, because the difference may only be the missing price.

**More** at the top holds the dates, Print, Export CSV and, for managers, Manage. Members of a running project see "Use in a repo" at the foot of the page, the steps that tag a repo to the project. "Request more budget", under the people, opens with the overshoot rounded up to the next $50 and a sentence with the figures, when a forecast shows one. A project with a Microsoft 365 Copilot month that has no monthly price says "At least" before what is used, gives no forecast, and says why.

When agents or people mark their work with a work item (for example `app#1566`), the project page shows "Cost per work item" for the period. It starts as one line, for example "3 delivered, half cost about $63.00 or less"; open it for the rest. It appears only when some of the period's spend was placed on a work item or given a kind of work by an agent. The tiles are the delivered work items, the median cost per delivered item, the rework share, the completion rate (work items that started in the period and were delivered, with the spend on the ones that were not) and the Claude / Copilot split. Each row is one work item with a bar by kind of work, its cost, its rework share (in the warning colour above 20%) and whether it was delivered. A work item counts as delivered once it has Release spend, a Release stretch, or a call that marked it delivered. "Not tied to a work item" is the project's total for the period less the items above it, including Copilot usage that arrives only as daily totals. Open a row to see the item's spend by kind of work and use case, by harness and by model, and week by week (UTC weeks; the week still filling is dashed and today is left out). "By use case" shows each kind of work and use case with its cost, the number of work items and the model tiers it ran on, and marks a frontier share above half so routine work on frontier models stands out. Spend whose work item or kind of work came from detection or the assistant is inferred, and the footnote gives its share. The list shows the 50 costliest work items and says how many more there are; the tiles count them all. Where some usage has no price, its amounts read "at least" (or "Unknown" when nothing in them is priced), and no rework share, warning, model mix, frontier share or weekly trend is given for it.

On a running project, Manage has a Statement tab. Pick a From and To day (UTC) and you get the same statement as the close-out for those dates, with Print and Export CSV. Only settled days count: today is still filling, so it is left out and the page says so.

With Last month selected, the budget outlook at the top answers for that month too: how much of that month's budget was used, with no forecast. With a custom range it keeps the live frame (this month, or the project's life once it has an end date) and says which, for example "This answers for December 2026, not for the range chosen above."

When you create a project or ask for one, a hint under the budget says what similar ended projects spent a month, for example "about $1,200 a month (4 projects, $800 to $1,900)", with Use this. It appears only when at least 3 ended projects of the same type and region ran for 28 days or more, and it never fills the field for you.

An ended project opens on a close-out: type, WBS, dates, spend against budget over its life, people and sessions, usage on no project inside its dates, and the split by kind of work, model and member. Print gives the close-out alone (a long member list runs onto more pages); Export CSV gives the same rows. Sessions are the sessions of every tool tagged to the project, and "usage on no project" counts session-level usage only, not provider-reported days or Microsoft 365.

### The Business Unit page: "Who stands behind the spend?"

Each project with no budget is named with its manager and a "Send to them" button. A project with no manager says "No manager set" and links to the project page. You can only ask about a project you can open (a member, an owner of the project's Business Unit, or an admin of its region).

A Business Unit's page opens with what share of the unit's spend is on billable projects this month so far, and the same share for the last six months. The share is of everything the unit's people used, including work on no project, on pursuit projects and on internal projects, so it is usage, not an invoice. A month with Microsoft 365 credit that has no price shows no share.

"Why the unit moved" splits the change since last month into more or fewer people, more or less use per person, and the mix of models, with the dollars on each. The three parts add up to the change. It appears only when the unit had at least 5 people using AI in both months, and it compares the same number of settled days of each month.

### Finance: "Changed since recorded"

A month is recorded when finance closes it, but provider data can still arrive afterwards. When a recorded month has moved, Finance shows each Business Unit that changed, with what it read when the month was recorded, what it reads now and the difference, and when the month was recorded. Nothing shows when nothing moved, for a date range, or for a month recorded before TokenScope began keeping the figures per Business Unit. The card has its own download with the same figures; the ledger download stays a single table for your finance system.

### Finance code for a Business Unit

An admin can give each Business Unit a finance code under Admin, Regions, Edit, "Finance code (optional)". It is the code your finance system uses for the unit, and it ends each row of the ledger download. A unit without one leaves it empty. The Admin Overview says how many Business Units have none.

### The summary email: "Your figures"

The daily or weekly summary opens with your own figures: your usage this month and its change on last month, the untagged dollars waiting, and for project managers one line per project they run. Nothing changes when mail is off.

### Home

Home answers three things: what you have left, what you can do, and where your usage went. At the top, one button for each tool you can connect shows whether it is connected, not connected, or has stopped sending. "My budget" gives this month's total against your budget with where it is heading, "Without a project" sits beside its allowance, and the chart compares the month with the last one. If you pay a flat price for a tool, or are not charged for it, a green line says what your use really cost; point at it to see what it is made of. A "+" beside a figure means some usage has no price or has not all arrived. Such an amount is rounded down and reads "No price yet" when nothing in it is priced; no month end, share or amount left is worked out from it.

"What I can do" offers at most three things, one action each: a budget you are over or heading over, usage without a project, a tool that stopped sending, usage with no kind of work, and unread inbox items. "Sort my work" is always there. "Nothing needs me" appears only when everything behind it has loaded and is clear.

"My projects" shows your part of each project, as cards (Details) or rows (Summary); your choice is remembered. Open one to see your tools, models and kinds of work there, or go to the project page. "By tool" shows each tool's use per day and its models; pick a tool to see where in it the use happened.

On days 1 to 7 of a month Home shows a review of last month. The first time you open Home that month it is in full: how much you spent, three habits against the month before (how much of your usage was counted on a project, how much of your cache spend reused context rather than rebuilding it, and how much of your spend ran on lighter models), and one experiment to try, with a link to the playbook that shows how. After that it folds to one line; "Show the review" opens it again, and Dismiss hides it for the month on every device. Only you see it.

### My usage: your day, session by session

Pick any day on the daily spend chart on My usage (by keyboard, the arrow keys move between days and Enter opens one) to see why that day cost what it did. The panel draws one lane for each session across the 24 UTC hours, coloured by project, calls out the busiest stretch ("You ran up to 4 sessions at once between 14:10 and 15:40") and offers the same sessions as a table. A session's cost is its cost on that UTC day, the same figure the Activity list sums; a session that ran across midnight shows only its part of the day. Today opens too and is labelled as still filling. Only you see it: it is read for your own account only and appears in no report.

### My usage: insights and "I'm trying this"

My usage gives one line of advice; open it to see up to three patterns from your own last 28 days, each with what it is likely costing you a month and a link to the playbook lever that helps. "I'm trying this" moves an insight into "What you're trying", which shows the UTC day you started and how many settled days have passed. After 14 settled days it compares the habit since you started (the start day counts, and at most the first 28 days) with the 14 days before (for example, the share of your spend on frontier models) and says whether it is working, with the saving so far where the habit has a price. "Stop trying" ends it; Dismiss hides an insight for the month and ends any trial of it. Being your manager opens neither your insights nor your trials. Your organisation's Admins and FinOps team, which can include a manager with FinOps access, can see your practice insights, and whether you have started a trial (yes or no, never which one). Each time they open them is recorded, and My usage always says so under the advice line.

The playbook lists its nine levers with the ones worth most in your own usage first, each with the same monthly figure as its insight on My usage. Levers your usage does not point to keep their usual order after them.

To set up another machine or tool, use the tool buttons at the top of Home.

### My usage: "Campaigns you're part of"

When your organisation's FinOps team runs a campaign that includes you (for example, "use Sonnet by default for routine work" for your Business Unit), My usage shows it, under its advice line, in "What you're trying": what it asks, the measure and its target, your group's figure before the start and the latest one, and the next checkpoint. The figures are for the whole group, never for you alone, and nobody is named. A group of fewer than 5 people gets no group figures, and the card says so; before the first night's result it says the figures are still to come. A campaign shows from the day it is created to 30 days after its decision date, and disappears when it is archived.

### FinOps: campaigns

People with FinOps access (granted by an Admin under Settings, Report access), and Admins, can run a campaign under FinOps, Campaigns: ask one group (the whole organisation, a region, a Business Unit, a project's members or a manager's reporting line) to change one practice, then see whether it moved. A campaign compares the group's last 14 settled UTC days at day 30, 60 and 90 with the 8 weeks before the start, and shows the rest of the organisation beside it for reference. Day 30 is marked early, because early results often fade. Each checkpoint says how many people who had the matching finding changed (a count, never names) and estimates the dollars avoided a month; the estimate is not proof of cause. A guardrail shows whether people kept working with AI: active developers a week. It says "Active developers did not fall" while they stay within 5% of the baseline, and "Too small to judge" when the 8 weeks before had fewer than 5 active developers. Merged pull requests are not judged, because GitHub's per-person report leaves out those merged on days the person did not use Copilot. A manager's reporting line is named after the manager. Membership is today's: people who moved are counted where they are now, before and after. Notes on the chart record anything else that changed, such as a price change. Once a campaign starts, what it measures, for whom and when are locked; its name, what it asks and its owner can still change. Campaigns are archived, never deleted. "Copy summary" copies the result as plain text, and "Export report (PDF)" opens your browser's print dialog, where you can save it as a PDF.

## Alerts

Work shows as a count on the menu entry of the page where it is done, and as a list on that page. The count falls as things are dealt with.

Your inbox holds only things about you: one item per kind, listing each thing, updated in place.

Email is off unless you choose it under My account, Email, and only when your TokenScope can send mail. You can choose a summary, daily or weekly, and to be emailed at once for a few kinds, at most five a day. Every email has a link that stops it.

### Counts on the pages

#### Over budget

A count on the menu for the project's managers and the owners of its Business Unit; a project with neither counts for its region's admins, and the administrators of the whole deployment. Nobody gets an inbox item for it.

Where it is listed: "Projects that need you" for managers, "Projects over budget or nearly used" for owners, "Projects with nobody to tell" for admins.

It stops counting when spend is back within the budget (the budget was raised, or the spend corrected), the project ends, or the month ends. Where some usage has no price, the figures read "at least": the budget has still been passed.

#### Budget nearly used

A count on the menu for the project's managers and the owners of its Business Unit; a project with neither counts for its region's admins, and the administrators of the whole deployment. Nobody gets an inbox item for it.

Where it is listed: "Projects that need you" for managers, "Projects over budget or nearly used" for owners, "Projects with nobody to tell" for admins.

It stops counting when the project goes over (then it counts as over budget), spend falls below 80% of the budget, the project ends, or the month ends. Where some usage has no price, the amount used reads "at least" and no month-end figure is worked out.

#### Budget request waiting

A count on the menu for the project's managers; a project with none counts for its region's admins, and the administrators of the whole deployment. Nobody gets an inbox item for it.

Where it is listed: "Projects that need you" for managers, "Requests waiting" for admins.

It stops counting when the request is approved, rejected or withdrawn.

#### Project request waiting

A count on the menu for the region's admins, and the administrators of the whole deployment. Nobody gets an inbox item for it.

Where it is listed: "Requests waiting".

It stops counting when the request is approved, rejected or withdrawn.

#### Escalated usage flag

A count on the menu for the region's admins, and the administrators of the whole deployment. Nobody gets an inbox item for it.

Where it is listed: "Usage flags".

It stops counting when an admin resolves the flag.

#### Sync conflict

A count on the menu for the region's admins, and the administrators of the whole deployment. Nobody gets an inbox item for it.

Where it is listed: "Needs attention".

It stops counting when the conflict is resolved.

#### Owed bills not placed

A count on the menu for the administrators of the whole deployment. Nobody gets an inbox item for it.

Where it is listed: "Needs attention".

It stops counting when no owed bill is past its grace period.

#### Copilot bill not settled

A count on the menu for the region's admins, and the administrators of the whole deployment. Nobody gets an inbox item for it.

Where it is listed: "Needs attention".

It stops counting when that month for that organisation or enterprise is settled.

#### Copilot spend unclassified

A count on the menu for the region's admins, and the administrators of the whole deployment. Nobody gets an inbox item for it.

Where it is listed: "Needs attention".

It stops counting when that month for that organisation or enterprise is classified.

#### GitHub coverage lost

A count on the menu for the administrators of the whole deployment. Nobody gets an inbox item for it.

Where it is listed: "Needs attention".

It stops counting when the organisation is connected again, or the enterprise regains its census.

#### Usage reading stalled

A count on the menu for the administrators of the whole deployment. Nobody gets an inbox item for it.

Where it is listed: "Data health this week".

It stops counting when the reader is healthy again.

#### Too many devices to read

A count on the menu for the administrators of the whole deployment. Nobody gets an inbox item for it.

Where it is listed: "Data health this week".

It stops counting when a run's selection fits its cap.

#### Device behind

A count on the menu for the administrators of the whole deployment. Nobody gets an inbox item for it.

Where it is listed: "Data health this week".

It stops counting when the device catches up, goes quiet or is closed.

#### Service alert

A count on the menu for the administrators of the whole deployment. Nobody gets an inbox item for it.

Where it is listed: "Data health this week".

It stops counting when the operations check sees the condition healthy.

#### New feedback

A count on the menu for the administrators of the whole deployment. Nobody gets an inbox item for it.

Where it is listed: "New feedback".

It stops counting when an admin gives the feedback another state, or it is deleted.

#### Feedback can't reach GitHub

A count on the menu for the administrators of the whole deployment. Nobody gets an inbox item for it.

Where it is listed: "New feedback".

It stops counting when feedback reaches GitHub again, or an admin turns off making issues by itself.

### In your inbox

#### Your usage is rising

One item in your inbox, listing each one. A line leaves when the week ends.

#### Your usage is below what the provider reports

One item in your inbox, listing each one. A line leaves when the gap closes or the month's figures settle.

#### Your usage is above what the provider reports

One item in your inbox, listing each one. A line leaves when the gap closes or the month's figures settle.

#### Over your base allowance

One item in your inbox, listing each one. A line leaves when the usage that still needs a project is at the allowance or below, nothing you can do would change it, or the month ends. Usage you gave an activity or said is not for a project needs none, and neither does a tool that a default project or an assignment covers. The allowance is one figure for everyone; an Admin sets it on Admin, Detection thresholds. Where some of that usage has no price, the amount reads "at least".

#### A device of yours cannot send usage

One item in your inbox, listing each one. A line leaves when the device signs in again.

#### A project of yours is ending

One item in your inbox, listing each one. A line leaves when the project ends, or its end date moves out of the warning window.

#### A project's budget ends and nothing follows

One item in your inbox, listing each one. A line leaves when a later budget is added, the end date moves, a manager says it is meant to end, or the project ends.

#### Is this a personal subscription?

One item in your inbox, listing each one. A line leaves when you answer the question.

#### Your project has ended

One item in your inbox, listing each one. It leaves your inbox 7 days after you read it, or 30 days after it arrived if you never do.

#### You were added to a project

One item in your inbox, listing each one. It leaves your inbox 7 days after you read it, or 30 days after it arrived if you never do.

#### Your project request was decided

One item in your inbox, listing each one. It leaves your inbox 7 days after you read it, or 30 days after it arrived if you never do.

#### Your budget request was decided

One item in your inbox, listing each one. It leaves your inbox 7 days after you read it, or 30 days after it arrived if you never do.

#### Your feedback was answered

One item in your inbox, listing each one. It leaves your inbox 7 days after you read it, or 30 days after it arrived if you never do.

#### Something was sent to you

One item in your inbox, listing each one. It leaves your inbox 7 days after you read it, or 30 days after it arrived if you never do.
