# Changelog

Reader-facing release notes for TokenScope. Each entry is one line: what
changed, as a user of the product would describe it. Entries accumulate under
`Unreleased`; each dated section below is one public snapshot. (Maintainers:
the publish tooling stamps the heading and a pre-PR gate reminds you to add
the line — see the internal `tools/publish/README.md`, which is not part of
the public mirror.)

## v1.0.16 — 2026-12-25 (snapshot 27a3397f)

**Fixes `/tokenscope:backfill`, which counted usage more than once and priced it too low. Do not run it before both steps below are done.**

- **Affected:** a server before this release, and the Claude Code plugin 0.1.71 and earlier. **Fixed in** this release and plugin 0.1.72. Usage that arrives by itself was not affected, only usage somebody sent afterwards with the backfill or the import.
- **1. Upgrade the server.** There is no database change and no new setting.
- **2. Then update the plugin on every device**, as upgrading the server does not do that: `claude plugin marketplace update tokenscope`, then `claude plugin update tokenscope@tokenscope`, and restart Claude Code. If your organisation gave its marketplace another name, use that name in both. `claude plugin list` then shows 0.1.72 or later.
- **What is already stored is not corrected:** usage that a backfill counted twice stays counted twice, and usage it priced too low stays too low.

**What changed:**

- **A request counts once.** The plugin sent one record per line of the session log, which is several for each request; it now sends one per request. The server leaves out a backfilled request it already has from the last 45 days, so an older plugin no longer adds a request that arrived live.
- **The right cost for cache writes kept for one hour**, which cost 1.6 times the five-minute price. Before, backfilled usage could come out about 10 percent too low. The import of earlier usage is corrected too.
- **Usage older than 47 hours is left out.** Azure gives such usage the time it arrives, so it landed on the wrong day.
- **The usage of helpers (subagents) is included.** The backfill left it out without saying so.
- A backfill of an older gap now shows on a device that is already sending again.
- The last 15 minutes are left out of a backfill, because that usage may still arrive by itself.

## v1.0.15 — 2026-12-25 (snapshot 18be0c94)

**Update the plugins on every device. This is a security fix.**

- **Affected:** the Claude Code plugin 0.1.69 and earlier, and the Copilot CLI plugin 0.1.43 and earlier. **Fixed in** 0.1.70 and 0.1.44. The Codex plugin and the server are not affected.
- **Upgrading the server does not update the plugins**, and by default neither tool updates them by itself. Each person runs the two commands for their tool, then restarts it. If your organisation gave its marketplace another name, use that name in both commands: in place of `tokenscope` in the first, and after the `@` in the second.
  - Claude Code: `claude plugin marketplace update tokenscope`, then `claude plugin update tokenscope@tokenscope`.
  - Copilot CLI: `copilot plugin marketplace update tokenscope`, then `copilot plugin update tokenscope-copilot@tokenscope`. If `copilot plugin list` shows it as `tokenscope`, run `copilot plugin update tokenscope` instead.
- **Check it:** `claude plugin list` shows 0.1.70 or later, and `copilot plugin list` shows 0.1.44 or later.
- **Run `/tokenscope:setup` once more in Claude Code** after the restart if the computer is Windows without Node.js, or if your company allows only managed hooks. Otherwise the program that signs usage stays the old one there.
- **If you keep your own copy of the plugins** in a private marketplace, update that copy first.

**What changed:**

- **Feedback from any page.** A button in the header lets everyone tell the Admins what is wrong or what they would like, see what became of it, write back, and delete it. Admins read and answer it under Admin, Feedback, and get a count and, if they ask for it, an email. The answer arrives in the sender's Inbox.
- **For installers:** sending feedback is on after the upgrade. Pictures start off: turn them on under Admin, Settings, Feedback settings. The button that opens a GitHub issue needs a repository set there. Closed feedback is deleted after 90 days, pictures 90 days after they were sent.
- **Every piece of feedback can become a GitHub issue by itself.** Off until an Admin turns it on in Feedback settings. Answers written in GitHub under a first line `To reporter:`, and closing or reopening the issue, reach the sender's Inbox within about 15 minutes. It needs a GitHub App with read and write access to issues on one private or internal repository, and its key as the new optional deployment secret `GH_APP_KEY_FEEDBACK` (`NUXT_GITHUB_APP_KEY_FEEDBACK`): see [docs/FEEDBACK-GITHUB.md](docs/FEEDBACK-GITHUB.md). The issue has the whole text (long lines are wrapped) and the sender's name. No new scheduled job.
- Plain buttons show their border again, so they look like buttons.
- The browser permission header now lets TokenScope's own pages ask to capture the tab, for the feedback picture; the browser still asks the person each time. Everything else in the header is as before.
- **The Claude Code and Copilot CLI plugins trust less of what a project folder brings with it**: not its programs, certificates, proxy or API address. Your own and your company's settings still apply. The hooks use the Node.js installed on the machine, so a `node` kept inside the project itself is not used.
- Setup turns Claude Code's logging of prompts and tool details off in so many words, on devices already set up too, unless you set it yourself. If git cannot say whether a file is tracked, the plugins treat it as tracked. In a folder that is no git repository, the Copilot plugin sends only sessions held on this machine.
- **A new Home, My usage, My projects and project page.** Home says how my month is going, against my budget and last month, and up to three things I can do about it. My usage shows any month, or all of them. A project page shows who used it, with which tools and what for. All of them work on a phone.
- **What my AI use really cost.** A person with a flat plan (their own Claude or ChatGPT plan, or a company Copilot seat) can see what the month cost beside what it would cost at full price. Budgets still count at full price, and no bill changes.
- **Codex on a ChatGPT plan can be declared** on My account, as a Claude plan can.
- **One list of a month's work, to search and correct.** My usage lists a month's sessions: search them, change the project or the kind of work of one or many, and undo it.
- Sort my work, in the header of every page: put work on a project or a kind of work a group at a time, check the labels set for you, and undo. The header counts what waits for a project.
- A session's details say when its repository put it on a project, not "you tagged".
- Each AI tool has one softer colour, the same on every personal page.
- **An amount that leaves out usage with no price is never treated as the whole.** It says "at least", or "Unknown" when nothing is priced, and gives no share, trend, pace or month end. This covers a Business Unit's forecast and budget, projects, work items, "Spend is faster than usual", budget alerts, the renewal average, and the team CSV. A budget that the priced part alone has used up is still said to be over.
- Codex usage whose price is $0 now reads $0.00 instead of "no price".
- Moving a session whose usage has no price off a budget now asks first, as moving a priced one does.
- The container image runs Node.js 26 (26.15.1), the current long-term support line; it was Node.js 24. If you build your own image, rebuild it from this version. Running from source still needs Node.js 24 or later.
- A project's page opens faster the first time after a quiet spell or an upgrade, because the comparison with the month before no longer reads every raw usage row.
- An install without private networking no longer shows a lasting "cannot reach one of the services it depends on" alert in Admin when everything answers. Deploy the templates of this version to get it. If the database, the cache or the Key Vault stops answering, the alert still comes. The Admin overview now says in plain words what is wrong.
- A request that sends 2 MB or more is now refused, including edits and uploads that do not say their size up front. (GET, HEAD and OPTIONS are not covered: the server never reads a body from them.)
- On a shared demo, the plugin source in Admin, Settings, Client connection can no longer be changed.
- On a shared demo, visitors can no longer lock out or move the demo's own sign-ins, change the tagging guidance, or get a token for sending usage.
- When a unit stops being a Business Unit, its owners' rights over its people, projects and reports pause until it is one again.
- An assignment can no longer be accepted when the person who asked for it has left or no longer has authority over everyone in it. Once it counts, its maker can confirm, change, end or delete it only while at least one of its people is still theirs.
- A Region admin can no longer make someone a unit owner when anyone in their reporting line is in another region. An Admin still can.
- A project member can bind only a repository that one of their own sessions has reported. Project managers and admins can bind any.
- Repository names on a project page show to project members and admins only. A Business Unit owner who isn't on the project sees one total.
- Names and labels can no longer hold invisible characters, and existing ones are removed before an AI agent reads them. A requested project name can't contain a web address.
- CSV downloads open correctly where the list separator is a semicolon.
- A made-up sign-in header no longer raises the request limit on pages that need no sign-in, and one IPv6 network counts as one caller.
- The privacy pages now say who sees a person's usage, that the signed-in Claude account address is kept, and which removals are planned but not running yet.
- Azure installs can choose how many days of database backups Azure keeps (`postgresBackupRetentionDays`, 7 to 35; as before when not set).
- Azure installs can set how many of their own proxies sit in front of the app (`trustedProxyHops`, default 1, as before), so the recorded address and the rate limit use the visitor's. With your own WAF that adds to `X-Forwarded-For`, set 2.

## v1.0.14 — 2026-12-23 (snapshot 2198443c)

**Before you upgrade:**

- **Installs without internet access:** turn off the daily price refresh first (`NUXT_RATE_REFRESH_ENABLED=false`, Bicep `rateRefreshEnabled = false`). With an outbound allow-list, allow `raw.githubusercontent.com`.
- **More people see names.** Holders of a finance or FinOps grant, and region admins, can read the new Microsoft 365 page and download its lists that name people. FinOps grant holders see people by name in the whole FinOps area, also if you had "Name people to FinOps" off. Region admins read every region's reports. Review the grants at Admin > Settings > Report access.
- **Some figures change, and no bill does.** GitHub Copilot token counts fall, because cached tokens were counted twice. AI budget figures about Claude fall where people also use Codex. With the AI budget preview on, a person's quota now counts every tool, so they can be over it from the day of the upgrade.
- **Figures that come later.** Stored Copilot counts are corrected in the background over the first hours. The FinOps savings and the new Practice page wait for that, and an OpenAI workspace's rows can be missing until the next daily read.
- **Going back:** with an OpenAI workspace, first read "Going back to an earlier version" in the Deployment and Operations page.

**Known faults:**

- Some figures still treat usage without a price as if it cost nothing: a Business Unit's forecast, "Spend is faster than usual" and the "nearly used" alert on a project, and the cost and rework share of work items. This is about OpenAI Codex models without a rate, and Microsoft 365 credits without a price. 1.0.13 does the same.
- The team CSV shows 0.00 for a person whose usage has no price. 1.0.13 does the same.

**What changed:**

- Home and My usage are simpler. Home says in one sentence what you have used this month and whether anything needs you, then shows your projects and your daily spend. My usage starts with where your usage went and lists every AI tool in one table; open a tool to see its models, sessions and days. Your to-do list and all activity are now on My usage. Home's daily chart now counts the days a provider recorded, such as GitHub Copilot's, as My usage does, so a day shows one amount on both pages; an opened day says how much of it came from such a record.
- The project page is simpler. It opens with one sentence: how much of the budget is used and where it will end. Below are the chart, the spend by tool and by kind of work, and the people. Open a tool to see its models, or a person to see their sessions, newest first; who can see whose sessions has not changed. Dates, print, export and Manage are under "More". The daily burn chart, the figure tiles and the single list of every session are gone. For API users: the project responses no longer carry the figures only those parts used.
- A day of Microsoft 365 Copilot usage is now named as that in Activity and in the list of undecided usage. It read "Claude Code" in one and "Copilot" in the other. No amount changes.
- Where the money goes, on FinOps Opportunities, now says "at least" when some usage has no price yet, such as an OpenAI Codex model without a rate or Microsoft 365 credits without a price set, and says the cost is unknown when none of it has one. It had counted that usage as $0.
- When you are the only person on a project, Home shows its whole budget as yours and warns again as you near or pass it. It had read as an even share, which never warns.
- Admin, Rate cards opens again on an install with a lot of usage. For a card that no usage was priced with yet, such as one the daily refresh had just made, it read the whole usage history first and could time out. The "In use" column that asked for this is gone; the Status column still says which card prices usage now.
- Upgrade note for an existing OpenAI workspace: after the upgrade, OpenAI's rows can be missing from Finance and the AI budget until the next daily read. An OpenAI amount marked "(incomplete)" can go up or down, because it is what is left after people OpenAI gave no price for. If you go back to the version before, run the statement under "Going back to an earlier version" in the Deployment and Operations page, or that version counts OpenAI's amounts as Anthropic's.
- An Admin with an OpenAI workspace on the Enterprise dollar plan can now see what OpenAI priced each day in Finance and the AI budget, and can charge it to Business Units with a switch in the workspace's Edit dialog. Nothing is charged until an Admin turns that on. OpenAI amounts with no price read "Unknown" or "at least", never $0. If you already have an OpenAI workspace, its rows may show under Anthropic for a short time while the upgrade itself is running.
- GitHub Copilot token counts are right again: tokens read from or written to the cache were counted twice, so a session that mostly reads from cache showed about twice its real count and half its real cache hit rate. Expect Copilot token counts to fall after the upgrade. No cost, credit, budget or alert changes. Usage stored before the upgrade is corrected in the background over the first hours, newest days first; days older than `LEDGER_ROLLUP_FREEZE_FLOOR_DAYS`, if you set it, keep the old counts. The first savings figures after the upgrade wait for the correction. A campaign about the cache that began before the upgrade can show a change that comes only from it.
- FinOps has a new page, Practice: how developers use Claude Code, GitHub Copilot and Codex. For each habit it shows the share of people with it, out of those who used the tool enough to judge, with 13 weeks of trend, and the cache hit rate per tool. It names nobody, gives a share only when at least five people can be judged, because fewer say little, and says so where TokenScope does not collect the data. The figures appear within hours of the upgrade, the older weeks last.
- A project's page no longer names a person as the cause of a rise when some usage had no price, such as an OpenAI Codex model without a rate. That person's change now reads "Not known", and "Ask them about it" is not offered.
- On FinOps, a person's page now speaks about that person ("98% of their spend") instead of to them, and "By Business Unit" shows its Top lever column in full on a 1440-pixel screen.
- The usage summary in Claude Code, GitHub Copilot and Codex now gives the number of sessions without a project as a plain fact. It explains how to tag them only when you ask, or when more than your base allowance still needs a project (plugin 0.1.68, Copilot plugin 0.1.41).
- With the Microsoft 365 Copilot preview on, there is a new Microsoft 365 page: Copilot seats by Business Unit with each unit's teams under it, seats over time, credits by service, by day and per active person by job function, credits by how they reached a project, and people at their Microsoft limit. It replaces the Microsoft page in Reporting, whose address now leads to it.
  **Upgrade note:** more people can read it. Region admins and holders of finance or FinOps report access now see the whole company on it and can download the lists that name people (idle seats, people at a limit). Before, a region admin saw their own region, and finance report access gave the figures without the lists. An admin of any region can also open "See who" on every Business Unit's page. Each download and each "See who" is recorded in the audit log, and so is each opening of the older idle seat list on the Reporting card. People who already hold a finance or FinOps grant get the names as soon as you upgrade, so review those grants first, at Admin > Settings > Report access.
- The AI budget no longer counts OpenAI Codex usage as Claude's: people active on Claude, the frontier-model and model-mix figures, and a Business Unit's typical spend per person on Claude Code now hold only Claude's own tools. These figures can go down for organisations that use Codex.
- The base allowance now counts every AI tool together and asks you to act only when more than the allowance still needs a project and you can do something about it (no longer at 80%). "Over your base allowance" replaces "Near your base allowance" in the inbox. **With the AI budget preview on, your quota on My usage now counts every tool, not only Claude, so you can go from inside your quota to over it on the day of the upgrade.** Copilot CLI plugin 0.1.40.
- Reclassifying a session now labels its work up to that moment only; what it does later is labelled as before. The upgrade corrects sessions already affected: work done after the reclassify shows as "Kind of work not given" until it is labelled again. Claude Code plugin 0.1.67.
- The `nodemailer` package, which sends the summary emails on an install that uses SMTP, is at 10.6.11. It fixes three high and four medium severity advisories: a specially written email address could send a mail to another domain than it seems to name, which helps an attacker where an app trusts how an address ends. TokenScope does that nowhere, and it writes only to people who have signed in, at the address their sign-in gives; this was read in the code, not tried (GHSA-ppgq-hq5v-jvjg, GHSA-88gx-fmgj-xx9h, GHSA-2rr7-3r8j-j22f, GHSA-x4pp-6hmm-9gm8, GHSA-f2c2-38w6-2hm2, GHSA-wwx8-gmvg-m95h, GHSA-7j7x-qp4q-rwj3).
- Admin, Diagnostics has "Page and request times": how long each page and API route takes to answer, compared between the last two builds and by hour with the background jobs of that hour, and the last 24 hours' server errors by type. It keeps route names and counts for 28 days, never who asked or for what. `NUXT_SERVER_TIMING=off` stops the recording. Migration 0274 adds two small tables.
- Rate cards now update themselves once a day from a public price list, so a new Claude Code, Codex or GitHub Copilot model gets its list price without an upgrade. A price an Admin set never changes. **An install with no internet access should turn this off** (`NUXT_RATE_REFRESH_ENABLED=false`, Bicep `rateRefreshEnabled = false`); one with an outbound allow-list must allow `raw.githubusercontent.com`.
- FinOps access is now a third report access permission, "FinOps reporting (whole company)", beside Operational and Finance: it opens everything those two open, plus the FinOps tab, and is granted, given an end date and revoked at Admin > Settings > Report access. The FinOps role is retired: the upgrade gives each person who had it the grant with no end date and makes them a Developer, so anyone can now hold FinOps access beside their own role, such as Manager. FinOps grant holders and Admins see people by name everywhere in the FinOps area; the "Name people to FinOps" switch and the folding of groups under five people are gone. Opening a person is still recorded, and My usage always says "Your organisation's Admins and FinOps team can see your practice insights".
  **Upgrade note:** if you had the switch off, your existing FinOps people see names after this upgrade. To stop that, revoke their FinOps grant at Admin > Settings > Report access.
- Region admins now see every region's reports, starting on their own region, including every Business Unit and the all-regions view. What they can change in Admin stays their own region, and the finance pack still needs a grant.
- A GitHub usage backfill now stops at the last finished day (UTC) instead of failing over today. If GitHub does not return a finished day whole, the message names the days.
- OpenAI Codex usage with no price now reads "at least" or "Unknown", not $0.00, in the list of a person's sessions on a project, the project's agents headline, the budget editor, and the close-out and statement by kind of work, model and member, with their CSV.
- With the Microsoft 365 Copilot preview on, TokenScope now keeps the number of Copilot seats and idle seats in each Business Unit for every day it reads them, because Microsoft keeps no history of them. The history starts when you upgrade; earlier days cannot be filled in. The new Microsoft 365 page shows it.
- When Microsoft's usage report comes back empty, idle Copilot seats now read as not counted. Before, every seat was called idle, with its cost.
- One bad item no longer holds up a background job. An address the mail server refuses for now waits an hour while everyone else's alert mail goes out; before, it could hold up all of it for two days. In the same way one failing day, person, group, seat or account no longer stops the rest of the Microsoft 365, Claude, GitHub Copilot and agent cost reads; Admin > Workers shows what failed, and a GitHub seat that can't be read marks the seat list as incomplete. A device's token count, cost or credit amount too large to be real is dropped. A pooled Copilot bill that names one organisation in two ways (after a rename) is saved as one.
- My usage loads faster for a person with tens of thousands of requests in a day. No amount changes.
- `/tokenscope:status` in Claude Code (plugin 0.1.68) now says when work detection is switched on but has not run, and when the program that signs usage is missing or belongs to an older plugin version. The plugin README explains what stops when an organisation allows only managed hooks (`allowManagedHooksOnly`), and the managed setting that lets this plugin's hooks run.
- Admin > Client connection says that Codex installs only from TokenScope 1.0.12 or later when a fixed branch or tag is set, since an older one makes the Codex guide's first command fail. The small coloured text in the Claude connect guides is darker, so it is readable.
- Admins now get the worker alert when a scheduled job finishes but part of its work keeps failing, for example a Copilot bill it cannot save. Before, such a run counted as a success and raised nothing.

## v1.0.13 — 2026-12-22 (snapshot f960a325)

- A campaign's guardrail now judges active developers only. GitHub's per-person report leaves out pull requests merged on days the person did not use Copilot, so merged pull requests could seem to fall while the work held.
- Your quota on Home and My usage no longer counts the whole budget of every project you are on. It counts your part: the amount the project's manager set for you or, when nobody has split the budget, an even share between its members (shown as a guide, with no "exhausted" warning). A person a split leaves out has no part until a manager sets one or approves a budget request from them.
- The project page loads faster for a project with thousands of people or many GitHub Copilot days. No amount changes.
- A month's pooled GitHub Copilot bill now saves when GitHub reports its licence quantity as a fraction, as it can when seats are added or removed part way through the month. TokenScope refused such a quantity, so that whole month's licence and overage were missing from Finance, or stayed at older figures, and the daily `copilot-pool-bill` run warned "save code 22P02". The next daily run fills the current and previous month; re-pull an older month under Provider governance, "Historical bill re-pull".
- An agent's Foundry resource now shows its own name, not its full Azure resource id, on the project page and in the project cost feed: `foundry_resource` in the feed changes from the id to the name, so a consumer that matched on the id needs updating. Admins still see the full id as a tooltip. A new rate card's "Effective to" may be left blank for no end date.
- A project's total now reads "at least $30.08" and "at least 30%" of its budget when anyone's OpenAI Codex usage on it has no price yet, on My usage, the project page and its outlook, the project list, the budget editor, the close-out and statement, and the Business Unit owner's table, with no pace or on-track colour. A Codex request that raised credits but reported no tokens now counts as unpriced usage too; before, it read as a priced $0.
- The usage reconciliation no longer stalls now and then on a day with thousands of people: splitting provider usage by model now takes about the same time whatever the database guesses about that day. No amount changes.
- Changing a project's budget no longer rewrites months that are over: an approved budget request is added from the month it is approved in, and a new amount saved in the budget editor applies from this month, with the earlier months keeping the amount they had. The approver sees the month it starts from before deciding.
- The container image runs Node.js 24.24.0, Node's security release of 9 December 2026 (it was a 24 build from November). Among its fixes: a server TokenScope calls could crash the app with a crafted response. If you build your own image, rebuild it from this version.
- The `undici` package is at 8.14.1, which fixes high severity advisories. If you set a proxy for sign-in, update: earlier versions could skip a certificate check when a request through the proxy was redirected (GHSA-fgj4-8x8v-fqhm). Without a sign-in proxy TokenScope does not use the package at run time.
- A session that cost a fraction of a cent (a few requests on a cheap model) now reads "under $0.01" in the session drawer instead of $0.00, which read as free.
- The campaign chart's lines now run across weekends and other gaps of up to three days with no usage, instead of breaking every week. A longer gap still breaks the line.
- FinOps Opportunities and Project opportunities have a new layout: levers beside Business Units, long lists cut to ten rows with Show all, and the project's campaigns and savings beside its members. Start a campaign from either page with the region or project filled in, and see the largest saving a campaign has measured.
- FinOps Opportunities has a new panel, Where the money goes: spend a month, share and people for writing code, code review, coding agents and knowledge work across every connected tool, with one line on what to do about each. A GitHub Copilot day that GitHub gives as one amount is shown as not split.

## v1.0.12 — 2026-12-20 (snapshot 07c10d8e)

- The project page, My usage and the Region report now read spend through one shared layer, so a card on them can no longer disagree with the page total. Top models names GitHub Copilot money by model ("Copilot code review", "GPT-6.1 Terra"; GitHub's display names and model ids are one model), and says "day-grain" only for a day GitHub gave no model for. Copilot days placed by a person's own default project say so in "By tool, and how it got here", not "tagged by session". Measured Copilot code review that nobody gave a kind of work counts as Review in "What the money bought". My usage's daily by-model chart includes the money the providers reported and adds up to the page total. The Region tier card bands Copilot by model tier. A Copilot session with no credits reads "priced at the day" instead of $0.00. With only NFR GitHub organisations connected, the billed screens and the company forecast say no chargeable Copilot organisation is connected instead of "no bill received yet". No total changes. Tests stop a new report from querying spend tables or branching on a provider name outside the shared layer.
- GitHub Copilot money is split by surface for each person-day when the GitHub App has the Enterprise permission **Enterprise billing: read**: code review, CLI / IDE and the coding agent are separate lines, so code review is no longer counted inside CLI / IDE (one person's December was 94% code review). A day GitHub has not settled, answers empty or disagrees with its usage report beyond 1% keeps what was stored, and a split day is never put back to one line when a later read fails; the sync result counts split, held and unresolved days, and a missing permission is named in the log. A tag, dismissal or default project on a day that was one line carries to each new surface row, including the coding agent, and the old total is retired so nothing is counted twice. Closed months are not re-split. Without the permission nothing changes: each day stays one CLI / IDE line.
- GitHub Copilot money split by surface now carries GitHub's price for each model: the day panel, Top models and the model split show real per-model dollars (for example the code-review model on its own line), and a person-day's model amounts add up to its Copilot amount exactly. On the project page and in `explain_spend` a Copilot day is one line per surface, each with its own amount, and the lines still add up to the day. A day TokenScope read only from the usage report, without the billing permission, stays a day total and says so.
- Copilot CLI sessions started with `copilot -p` (scripted and review runs) are captured again on a device that was set up for the usage extension. Setup had turned the extension on with a mode that Copilot CLI 1.0.129 reads as off, and then rewrote it to `disabled` on the first such run, so those sessions, and interactive ones after them, sent nothing to TokenScope. Setup now sets no mode, and the forwarder stands down only for a session the extension has marked as captured, so a session Copilot did not let the extension join is still counted. Setup does not rewrite a `load_only` or `disabled` mode it cannot tell from your own choice: if you ran `copilot -p` since updating Copilot, open Copilot's `settings.json`, set `"extensions": { "enabled": true }`, delete any `"mode": "load_only"` or `"mode": "disabled"` under `extensions`, and start a new session.
- The project page has a new "What makes up this spend" section that lists the sessions and the provider-billed days (for example GitHub Copilot, with the surface and whose seat it was) that add up to the budget's spend, each with how it landed on the budget, its activities and its cost this month. A member sees their own; the budget's project manager, and anyone who can see the people on the project page, sees everyone's, so a session on the wrong budget can be found and the person asked to move it. The same breakdown is in Claude Code as the `explain_spend` tool: ask "what is this amount on my budget, and is it mine?". Filter by person, tool or activity, or click an activity in the Activity mix.
- When `reclassify_sessions` asks you to approve moves, pressing Accept with no group ticked (or an answer the server cannot read) now asks again instead of quietly moving nothing, and a declined group of moves is recorded in the audit log.
- The approval forms of `reclassify_sessions` and `tag_session` now offer each move as a choice of **Move** or **Leave where it is**, defaulting to Move, instead of a checkbox that Claude Code drew as already ticked. In `reclassify_sessions` the form is shown again at most twice (for an unreadable answer or amounts that changed), then what is still unanswered is reported as not confirmed and stays where it is, instead of the call repeating until it timed out. A group left where it was, declined or not confirmed, is recorded in the audit log.
- Reclassifying sessions from Claude Code (`reclassify_sessions`) and listing the week's sessions (`list_recent_sessions`) now read only the sessions they name, instead of every row the person ever had: a reclassify of a hundred sessions no longer times out.
- A device set up after its owner had already been using Claude Code can import that earlier usage: `/tokenscope:import` (or the operator script `plugin/scripts/import.mjs`, run as each user on a headless host) reads the 31 UTC days before setup from the transcripts on that device and sends them straight to TokenScope, which Azure Monitor cannot do for events older than two days. Each folder's `.tokenscope` file names the budget; a budget the person is not a member of leaves the usage unallocated. A dry run lists, per folder and budget, the sessions, tokens and an estimate before anything is sent. An import runs once per device, counts nothing twice, and the imported sessions carry a "backfilled" mark on My usage and in the session detail panel. Claude Code plugin 0.1.64.
- The OpenAI Codex cards on My usage and on the AI budget now read "at least $0.08" (rounded down to the cent) when some Codex usage has no price, or Unknown when under a cent is priced, and say so on the card; the AI budget showed Codex in whole dollars, so $0.08 read as $0, and now always shows cents, while My usage showed the figure as firm. My usage also keeps the Codex card when none of the usage is priced, its month total reads Unknown (not $0.00) when only unpriced Codex usage is in it and otherwise says it leaves that usage out, and "Where it went" no longer shows unpriced Codex as "OpenAI Codex $0.00".
- The "budget ends and nothing follows" alert now also warns the managers of a project with no end date, 14 UTC days before its last budget day, on the project page and in the Inbox. Renew on such a project sets a budget for the same length as the last one, starting at the first month start after it ends, at the same monthly rate (a whole-month budget renews for as many months). Projects with an end date are unchanged.
- Renew on the "budget ends and nothing follows" alert now sets the last budget's own amount a month (one-off top-ups are not carried over); before, it could post the whole period's total as a monthly budget. The alert is amber, "Set a different budget" and the budget editor ask for an amount a month, and the alert's small print reads as separate sentences. A project budget is an amount a month, in force in full in every UTC calendar month it touches, with no proration. The outlook over a project's life or a chosen range, the every-agent view and the AI budget Business Units year view used to read a budget as a total for its period and now read it as an amount a month (a $1,000 budget from 16 Jun to 31 Dec is $3,000 for October to December, not $1,000). Budgets entered as a total for a longer period now read as that amount every month: their owners may want to check them. A month's budget is the baseline set last that touches the month plus every top-up that touches it, so a baseline that starts or a top-up that ends mid-month counts for that whole month, and a budget changed mid-month reads as the new amount ($1,000 changed to $1,500 on 15 May makes May $1,500), on the outlook, the project page, the project budgets list, the budget alert and the Business Unit figures. The budget-ending alert's last day is the last day of the last month a budget touches (a budget ending 31 Dec 00:00 UTC ends on 31 Dec), Renew starts at the next month start, and its total counts whole months. Every form and Inbox line that sets or asks for a project budget, and every request amount shown, says "a month". Approving a request adds its amount in each month of the outlook that the budget in force covers, and the request prefill spreads the overshoot over those months. Over several months the outlook shows a budget line rising month by month, with its changes marked. The caps-over-pool warning on a budget reads its largest month's pool instead of adding every top-up once. The outlook reads a project's end date as exclusive, as the rest of the app does: a project ending 1 Jan has 31 Dec as its last day. A $0 budget that ends keeps its alert, without Renew, so it can be marked as meant to end.
- Admin > Rate cards shows what a card charges: each card's Lines button opens its lines, one row per model (the model-less fallback last as "Fallback for other models and units") with input, output, cache read and cache write prices in US dollars per 1M tokens, as stored. Retired cards open the same way, so past prices can be checked, and a region admin sees the lines of the cards the page lists for them.
- The default Claude Code rate card now prices Claude Opus 5.5, Sonnet 5.5, Haiku 5.5 and Fable 5.2 at Anthropic's list prices (read 2026-12-18) instead of the card's fallback price, so rate-card estimates and the token-type split of their cost are right, and model routing (R1) and subagents on a cheaper model (R9) price them. An install whose Admin replaced the default card with another organisation-wide list-price card gets the lines on its replacement; region, Business Unit, negotiated and invoice-derived cards, and any model an Admin already priced on the card, are left as they are. Each card that gained lines has an entry in the audit log listing them. Past sessions' token-type split on those cards now uses the new lines too, which were the list prices for those models' whole life. Haiku 5.5 is priced at its rate for prompts up to 100,000 tokens. R1, R9, insight trials and the AI budget's model changes now price a move to the newest Sonnet on the card (Sonnet 5.5) rather than the dearest (Sonnet 4.6), so moving off Opus 5.5 shows a 50% saving instead of 24%; a Sonnet is found by its family, so an id like `claude-3-7-sonnet-20250219` counts, and a Vertex id such as `claude-sonnet-4-6@20250929` reads as Sonnet 4.6.
- Admin > Rate cards now accepts up to 200 lines on a card, up from 20, so a card as large as the default Claude Code card (40 lines) can be saved.
- FinOps campaigns: the FinOps role and Admins can ask the whole organisation, a region, a Business Unit, a project or a reporting line to change one practice and see at day 30, 60 and 90 whether it moved against the 8 weeks before, with the rest of the organisation for reference, dollars avoided, people changed, a work guardrail and chart notes; people in a campaign see it, without names, on My usage.
- Model routing (R1) and subagents on a cheaper model (R9) now price each frontier model from its own rate card line against a real workhorse line, and leave a model with no line of its own unpriced instead of assuming an 80% saving; the AI budget's move-to-a-cheaper-model change and insight trials price the same way. FinOps Opportunities shows the basis under R1 on priced spend only, says "Not priced" and why when nothing is priced, compares savings with spend a month, says where an Admin sets a missing seat price or why a seat list cannot be used, and shows when history starts until the third night.
- Admin > Workers now says why a pooled Copilot billing month failed: the month, whether the credential, the read or the save failed, and the cause (HTTP status, schema field, database error code and object, or error type). A failed Copilot bill re-pull names the same reasons. A run in which no month could be read and saved now fails instead of passing with a warning, and a malformed credential for one enterprise no longer stops billing for the others.
- The AI budget and tier exposure now flag Codex usage TokenScope could not price even on a day that also had priced Codex usage of the same model, instead of counting that day as fully priced.
- Codex connects from the app: the account page has a Connect OpenAI Codex guide that installs from the repo marketplace, Home lists Codex, the company AI budget shows Codex usage as indicative (not billed), My usage has a Codex card and the Claude card counts only Claude sessions, and the session detail panel loads much faster for every tool.
- Codex attribution covers the interactive CLI, the IDE extension and the desktop app, whose threads the App Server labels `vscode`. A new conversation's first turn keeps its Codex-reported cost even when the first prompt comes minutes after the window opened, and an Enterprise estimate of zero no longer prices a turn at $0.00.
- The Codex status helper reports whether each TokenScope hook is approved in Codex, which silently skips hooks it has not approved. The Codex package's plugin manifest moves to `.codex-plugin/plugin.json`, where Codex reads it.
- New FinOps role and Opportunities screen: what the organisation, each Business Unit, each project and (when an Admin turns on named people) each person could save a month, as ranges by lever, with cache hit rate, model fit, anomaly cost and cost per active developer day, a nightly history and a FOCUS CSV export. Copilot and Codex spend in insights is now labelled with its own tool.
- On shared hosts the setup redeem helpers can read the single-use handoff code from stdin (`--handoff-code-stdin`) so it never appears in the process list. Claude Code plugin 0.1.63, Copilot CLI plugin 0.1.37 and the Codex helper support it.
- Codex avoids counting usage twice after a thread resumes or when a different USD source catches up on usage already priced. Monetary counters establish a new baseline after a gap in comparable readings.
- Releasing a Codex quarantine refreshes earlier UTC days affected by an observation that arrived while the release was waiting.
- Codex CLI project budgets can show Codex-reported usage cost from enrolled devices before an Enterprise provider key is configured. Codex ships its sync helpers in a standalone package. Claude Code plugin 0.1.62 removes the earlier Codex pilot files.
- Codex CLI users can install TokenScope skills, enrol through MCP and attribute filtered personal or Enterprise usage to projects. TokenScope uses configured Codex rate cards to estimate attributed cost. The shared enrolment helpers are included in Claude Code plugin 0.1.61 and Copilot CLI plugin 0.1.36.
- Admins can configure OpenAI Enterprise workspaces, verify usage and roster access, and run bounded provider pulls. Teammates can tag provider-recorded Codex days when there is no overlap with local usage.
- Codex provider days keep their amounts and project assignments after scheduled reconciliation. Activity CSV includes native OpenAI credits in a separate column, and Microsoft reports count only Microsoft credits.
- Codex provider days surface after a roster match, and quarantining a conversation refreshes its provider remainder. The joiner reconciles late telemetry even when the first workspace pull commits during the telemetry read. Business Unit reports label Codex USD as estimated when the total includes priced local usage.
- Security: Vite is now on a version without the dev-server remote code execution
  advisory (CVE-2026-140097), and `npm run dev` listens on `127.0.0.1` only. Set
  `TOKENSCOPE_DEV_HOST=0.0.0.0` when you run it in a container or VM that the host must
  reach. Deployed TokenScope never ran the dev server and was not affected.
- Operations alerts are now checked and recorded even with no push channel set up: they
  appear in the Admin inbox and audit log, and each run logs one `[ops-alert] state=`
  line that your own monitoring can watch.
- Auto-classification: work is placed in a project and split by activity without tagging.
  An organisation binds a repository to a project once (members can "bind for everyone"
  from Home or `/tokenscope:project`), and members' work in it lands there; launches can
  name a project with `TOKENSCOPE_PROJECT`; each person can pick a default project for
  Copilot days with no repository, shown as "default project". Admin > Policies >
  Classification holds the switch, the organisation's own rules (exact, prefix or glob,
  at most 200) and how much spend is placed and classified per tool. On by default for
  new installs. **Upgrade:** an existing install turns it on 7 days after the upgrade;
  admins see a banner until then and can keep it off. Each person can opt out from
  `/tokenscope:status`.
- Plugins: the Claude Code and Copilot plugins now classify your work on your machine
  (activity, use case and work item, from git, command names and file paths, never code
  or prompts), start each stretch at the request that chose the work, keep stretches the
  server could not take and send them once with the next turn, label a session that only
  read files and ran searches as one Review stretch when it ends, apply your
  organisation's own classification rules before the built-in ones, and send a one-way
  hash of the repository's remote (and of `TOKENSCOPE_PROJECT`) so the organisation's
  repo bindings and launches can place the work. `/tokenscope:project` offers
  "bind for everyone" beside committing a `.tokenscope` file. Plugins 0.1.60 (Claude
  Code) and 0.1.35 (Copilot CLI). Upgrade: restart Claude Code and Copilot.
- Cost per work item: say what the work is "from now on" in a session (an
  activity, a use case and a work item such as `a sibling project#1566`), and each
  request's cost lands in the stretch it fell in; earlier spend never moves.
  Four sources: you (`/tokenscope:activity`), any tool you run (`set_work` in
  MCP, or the plugin's `set-work.mjs`), and two opt-in automatic ones your admin
  turns on in Admin > Detection thresholds: your AI assistant, and detection from
  git and command names with no model. Turn either off for yourself from
  `/tokenscope:status`. The project page shows cost per work item by activity,
  rework share, completion rate and a by-use-case view with model mix. Admins
  add use cases under each activity, and an admin's AI client can create a
  project with `create_project` (new `tokenscope.admin` permission, asked for at
  sign-in). Upgrade: migration 0241 runs on start; nothing to configure.
- A region's own Design, Review, Rework or Coordination activity tag gives way to the standard one on upgrade (its use cases
  move across and spend keeps counting under the same activity name), and a region can no longer add a tag spelled like a
  standard activity. Upgrade: migration 0245 runs on start; nothing to do.
- Copilot: when GitHub corrects a day, TokenScope now takes the corrected day whole, so a surface GitHub no longer
  reports for a person stops counting; a person GitHub did not return in full keeps the day as it was. The 06:00 UTC
  sync re-reads the last four days. A provider backfill now fails with a count when GitHub did not return a day whole,
  and when it finishes it recomputes the overage split of each month it changed; a recorded month keeps its record
  and Finance shows the change under changed since recorded. Upgrade: migration 0248 runs on start. Days older than
  four days are corrected only by a backfill: an admin runs "Backfill provider usage" in Admin > Reconciliation for
  each GitHub enterprise over the days to correct.
- Copilot: a provider day is now split by surface (code review, coding agent, CLI / IDE).
  With the classic token each surface keeps its own money and can be tagged on its own;
  with the GitHub App the day says which surfaces were used. Coding agent days can be
  tagged to a project in months that are still open. Code review money that used to be
  hidden behind the interactive bill now shows on days where telemetry exceeded it. The
  project page adds a Copilot by surface card, and its By repository card now has a pooled
  line and a repository fill rate. Upgrade: migrations run on start. To split the days already read this
  month by surface, an admin runs "Backfill provider usage" in Admin >
  Reconciliation from the first day of the open month; later days split as they arrive.
- Bind a repository to a project: a project's managers and region admins add `owner/name` (or a git URL) under Manage >
  Repositories, or ask their AI client (`bind_repo`, `unbind_repo`). A repository belongs to one project at a time. For now
  the binding feeds only the By repository card on the project page, which shows Copilot spend named for it for each whole
  finished month it was bound; it moves no sessions and changes no totals. Upgrade: migration 0246 runs on start; nothing to configure.
- Deploy (optional): `resourceGroupOwner` and `resourceGroupOwnerSecondary` tag the
  resource group with two named owners (`owner`, `owner-secondary`) and keep its other
  tags. Off unless set; set both or neither; see DEPLOY-AZURE, "owner tags on the resource group".
- Deploy (optional): `readIdentityGithubSubject` creates a read-only identity for
  automation, signed in only from the GitHub OIDC subject you name, with Log
  Analytics Reader on the resource group (what is deployed and every workspace's
  logs; no keys, secrets or resource writes). Off unless set. Read what it reaches
  in DEPLOY-AZURE, "a read-only identity for automation", before turning it on.
- Faster: the project page and the reports that show GitHub coverage read it in
  one query instead of two more per enterprise, one after another.
- Fixed: a first deployment with private networking could fail when Azure
  checked the app's image before the registry's private path was ready. The
  approval script now exits 4 for it, with what to check if it persists, so
  apply again; the example infrastructure workflow does this by itself.
- Project page: the budget outlook now arrives with the page instead of
  loading after it, so the page is ready sooner.
- Project page: the Assignments card also arrives with the page, so nothing
  is left to load once the page shows.

## v1.0.11 — 2026-12-09 (snapshot 6cceef11)

- Fixed: after an upgrade, a browser that had used TokenScope before could
  show "Something went wrong" on Home until its cache was cleared. Each build
  now gives its scripts new names, so no cache clear is needed after this or
  any later upgrade. Returning users download the scripts again once after
  each upgrade.
- Region, All regions: the company view now opens with one sentence, like a
  single region: usage or chargeable so far, the change on last month, how many
  regions make up most of it, and active people.
- Business Unit page: "How usage found its project" now counts the unit's
  people's untagged work under No project, so the chart shows usage that landed
  nowhere, and its sentence no longer compares against a month whose usage
  was mostly recorded before the way was.
- Project page: a budget change on the chart's last day no longer draws a
  label over the axis; the list under the chart names it.
- Reports read the coverage check and the figures it governs in one snapshot,
  so a report can no longer show a figure its own check would have refused.
- Admin Diagnostics: the Microsoft 365 fold appears only where Microsoft 365
  Copilot is turned on. The Stop these emails page no longer points to email settings on
  an install that sends no email.
- Admins can set the month the financial year starts in (install default
  `NUXT_FY_START_MONTH`, else January). Quarters and a new Year to date follow
  it on every date range control; days stay UTC.
- Ending a pursuit project now asks how it ended (optional, changeable later),
  and Finance gains a cost of pursuit table by outcome for the financial year
  to date, by project and never by person, with CSV. A won pursuit that
  becomes billable keeps its outcome, and only its spend before the day of the
  change counts as pursuit cost.
- Rate cards: the new-card form shows what the card would change on the last
  settled month's usage before you create it. Nothing is written.
- Recording a reporting snapshot now shows a Ready to record? checklist (days
  settled, bills arrived, unmatched spend, waiting placements), each linking
  to where it is fixed. The checks advise and never block.
- Business Unit page: "Ending in the next 30 days" lists the unit's projects
  that end soon, the usage they carry a month, the people on them and what
  follows; "How usage found its project" shows six months of how the unit's
  usage reached a project, as a chart or a table.
- Region report opens with a sentence; unit count charts use whole-number axes,
  and "none recorded" replaces a comparison between zeros.
- The budget forecast's rate driver now says what an average settled day costs
  this month and last month, in dollars.
- Your day on My usage now shows when each session worked, not just when it was
  open. The "at once" peak counts working sessions, the busiest stretch always
  has a length, the table gains an Active column, and a click on a chart
  gridline now opens its day.
- A project's managers are told 14 days before its last budget day when the
  project carries on past it and no later budget exists: an alert on the project
  page and an Inbox item. Renew it in one click at the last budget's monthly rate
  through the project's end, with the total shown (the alert shows the project's
  own recent average beside it), set a different budget, or say it is meant to end.
  A top-up that runs past the budget counts as cover.
- A new project's page shows its managers a "Getting started" strip for the first
  14 days: budget set, members sending usage, a repo tagged, first tagged usage.
- A project's "Budget against time" chart now shows where the budget changed:
  the line steps up on the day a top-up was approved, a marker says the day and
  the amount (up or down), and the chart and its table name who asked and who
  approved. A top-up or an edit made directly says it had no request. A project whose budget did not change looks
  as before.
- On a project with agents (while agent run cost is on), "What the money bought"
  lists the agents' run cost as its own line so the lines add up to the headline,
  Top models says its share is of people's attributed spend, and the every-agent
  panel follows the month the page shows.
- Tag from the terminal: the `tag` prompt in Claude Code, and a new `tag` skill
  in the Copilot plugin (tokenscope-copilot 0.1.33), list what is waiting for a
  project grouped by the project TokenScope suggests (the same suggestions as
  Home), up to 100 at a time and saying when more is waiting, and accept them in
  one go once you say yes. Two new assistant tools,
  `list_untagged` and `accept_suggestions`, do the work with the permissions you
  already granted.
- Ask for more budget from the terminal: the new `request_budget` assistant tool
  shows a project's spend against its budget and files the same request as the
  project page, for members only.
- My usage: open any day on the daily spend chart to see it session by session,
  one lane per session across the 24 UTC hours, with the busiest stretch called
  out and a table view. Only you see it.
- My projects: the velocity note now compares the last 7 settled days with the
  weekly average of the 4 weeks before, so a week that has just started no
  longer reads as a drop.
- My usage: someone with no assignment and no default project now reads plainly
  where their untagged usage goes.
- Faster at scale: a project's own page, the usage reconciliation (one day of
  a large estate now takes about half the time) and My usage for a person with
  a very busy day stay quick on slower database hosts.
- Faster first visit: Home and My usage start loading their figures while the
  page itself is still arriving, and the app no longer fetches other pages'
  code in the background on load. Nothing to configure.
- Faster project suggestions on Home and My usage: settled days are read from
  the daily session summary instead of every usage record of the last 30 days.
  The suggestions now count whole UTC days, as the per-tool ones already did.
- My usage: This quarter and Year to date read settled days from the daily
  rollup, so they load in a few seconds instead of timing out, and the Your AI
  panel no longer holds them up. With any range
  other than one month, the page says "the selected range" rather than
  "month to date".
- Business Unit page: the unit cards for This quarter and Year to date read
  settled days from the daily rollup too.
- Ready to record? names each source that is still settling and the day it
  settles, for example "the usage feeds until 5 Jan, the Anthropic bill until
  31 Dec".
- Upgrading: migration 0236 adds joint statistics on the daily usage rollup's
  project and basis and analyses the table once. Nothing to configure.
- Upgrading: migrations 0237 to 0240 run on deploy. They add the budget-end
  acknowledgement, a lasting link from each allocation to the event that
  created it (backfilled where it can be proven), the financial year setting
  and the pursuit outcome. Optional: set `NUXT_FY_START_MONTH` (1 to 12) for
  the financial year's default start month (on Azure, the Bicep parameter
  `fyStartMonth`, which sets it); admins can change it in the app. No browser
  cache clear is needed after this upgrade.

## v1.0.10 — 2026-12-04 (snapshot 9d17f640)

- Business Unit opening, "Why the unit moved": use per person no longer counts
  cache reads (context read again from the cache), so more reuse no longer
  reads as more use. The third part is now "Price per token". Model lines in
  "Where the usage of the people in this unit moved" use display names.
- Usage tokens: on a day where telemetry has gaps, the provider's remainder no
  longer loses tokens to telemetry's cache reads and writes (it compares input
  and output with input and output). Token totals for such days can rise.
- Upgrading: migration 0235 adds a cache-read token count to the daily usage
  rollup. After the upgrade, the usage-rollup worker works the provider
  remainders of the last 100 days out again, then rebuilds those days of the
  rollup, by itself. Nothing to configure; "Why the unit moved" stays hidden
  until that repair is done.
- Admin, Projects: an Admin of all regions can list every region at once ("All
  regions", with a Region column). The go-live checklist's budget Fix opens it,
  so the list holds exactly the projects the line counts.
- Admin Overview: "Who has started using it" shows the 10 largest Business Units
  first, with "Show all" for the rest.
- Wording: the product says "base allowance" for the figure it called the soft
  cap, including the Business Unit download now named
  `tokenscope-business-unit-over-base-allowance-*.csv`.
- Inbox: "Near your base allowance" appears when your usage on no project reaches
  80% of the base allowance (and is reworded past 100%). It clears when you tag
  the usage to a project or the month ends.
- Admin, Thresholds: an Admin of all regions can set the base allowance in the
  app. A saved value applies at once, with no restart, and is in the audit log;
  "Back to the default" returns to `NUXT_BASE_ALLOWANCE_USD` (or the built-in
  $100). Region admins see it read-only. Nothing changes until someone saves.
- Home: last month's review compares you with the month before on three habits
  (usage counted on a project, context kept warm, lighter models) and suggests
  one thing to try. It shows on days 1 to 7 of a UTC month: in full on your
  first visit, then as one line. Only you see it.
- My usage: "I'm trying this" on an insight keeps a private before and after, so
  you can see whether the change worked. The Claude Code plugin's my_usage now
  returns your insights and what you are trying, in the same words.
- Insights: long thinking on routine work is flagged, and the playbook is ordered
  by your own dollars, with a lever for subagents.
- Home: you can connect another device after your first one is already sending.
- Projects: creating a project suggests a budget from similar projects when there
  is enough history. A running project's manager can produce a statement for any
  dates; it lists cost by model and by member and exports CSV.
- Project page: the outlook follows the month you are looking at, and the tiles
  compare the same days on both sides.
- Business Unit reports: "Why it moved" names the people and models behind a
  change, and the top of a unit shows its billable share.
- Finance: a month that changed after it was recorded says what changed.
- Finance ledger download: a new last column `finance_code` holds the Business
  Unit's finance code (empty when none is set). Admin can set the code per unit.
- Admin Overview: a go-live checklist under "Is the data flowing?" says what is
  done and links to each fix, and "Who has started using it" counts people per
  Business Unit (counts only, no names).
- Project Manage drawer: the tabs fit at desktop widths, the budgets note shows
  only on the budget tabs, and statements show model names. The statement and
  close-out CSVs end with a `model_id` column.
- Wording: the product says Business Unit throughout, including download names.
- Upgrading: migrations 0232 to 0234 run on deploy (trials, recorded-month
  charges, unit finance codes). Nothing to configure. If you parse the finance
  ledger CSV by column position, it gained one column at the end.
- Session drawer: "Against your typical session" says how a session compares
  with your median and 90th percentile that month, once you have at least 5
  sessions that month, and links to the cache time limit tip when cache writes
  dominate.
- Home: an empty worklist offers "Tag a repo" or "Set a default project" when
  those steps are still missing.
- Inbox: a "You were added to a project" notice reaches you when a manager adds
  you. The project page shows members a "Use in a repo" block while the project
  is running.
- Project page: the team table has a sortable "vs last month" column over the
  same number of settled days on both sides, and one sentence names the largest
  mover when one member is more than half of a rise of 10% or more. Managers get
  "Ask them about it" on that row, which puts a notice in that person's inbox.
- Project page: "Request more budget" opens with the overshoot rounded up to the
  next $50 and a reason sentence with the figures, when the outlook forecasts an
  overshoot. The request itself is unchanged.
- Ended projects open on a close-out: type, WBS, dates, spend against budget over
  its life, people and sessions, usage on no project inside its dates, and the
  split by kind of work, model and member. Print gives the close-out alone and Export CSV
  the same rows. Sessions count Claude Code and Copilot sessions tagged to the project.
- Reports can split usage by project type (with an "On no project" row and a
  Projects count) and by kind of work (with a "Not set" row), on the region
  report, the across-regions report and each Business Unit page. Attributed usage
  only; never added to the chargeback headline.
- Every report CSV with project rows now ends with `wbs_code` and `project_type`,
  blank on rows that are not project rows, and the finance drill shows both.
  Columns are appended, so anything reading these CSVs by position is unaffected.
- Business Unit page: "Who stands behind the spend?" names each project with no
  budget and its manager, with a Send to them button; a project with no manager
  says so and links to the project page. Asking a project's manager from a
  Business Unit now needs you to be able to open that project (a member, an owner
  of the project's Business Unit, or an admin of its region); otherwise it is a
  404.
- The Reporting menu entry shows exactly when the report has at least one tab for
  you. Developers in a region now see their own region report; developers with no
  region and no other tab no longer get an entry.
- The daily or weekly summary email opens with your own figures: your usage this
  month and its change on last month, untagged dollars waiting, and for project
  managers one line per project they run. Nothing changes for installs with mail
  off.
- Help answers "Why is my number not the provider's?" with sections on estimated
  figures, figures not settled yet and UTC days, and the info dots that name those
  ideas link to them.
- Removed the unused ForecastBanner component (no screen changes).
- Installers: a project's budget status, pace and month-end forecast are no
  longer shown when the Microsoft 365 Copilot credits of any month in the
  project's window have no monthly price. The outlook says "no budget status or
  forecast is shown" with the unpriced note, as Summary and the budget-alert
  worker already did. Installs with no Microsoft 365 data are unchanged.
- Claude Code resource attributes set in a repo's own settings (the way a tagged
  repo carries its project) were re-checked on Claude Code 2.1.332 and still
  reach the wire; the telemetry contract says so and names the session tag as
  the fallback if a later release stops honouring them.
- Development: the volume gate now explains every read, including a read whose
  SQL starts with a comment. No change for installers.
- Business Unit page: the "Needs you" card for work on no project now says that
  untagged work counts in no Business Unit until it is tagged, and the usage split
  shows "in no Business Unit until it is tagged" instead of a $0.00 that read as none.
- Budget alerts no longer claim "the last hourly check" while checks skip a project
  whose month total is incomplete; the alert line says later checks could not judge it.
- The Business Unit cards' Microsoft 365 "incomplete" warning now follows the people
  who moved unit, as their dollars already did.
- Optional: see what your Foundry AI agents cost to run, per project, from a daily Azure
  Cost Management export you create in Azure. It is off until you set
  `NUXT_AGENT_COST_EXPORT_CONTAINER_URL` (Bicep: `agentCostExportContainerUrl`, with
  `agentCostExportContainerId` to grant the read role); the deploy guide has the steps.
  Verified against recorded export files; your first live install confirms it.
- Your AI tool can now tag a session with a form instead of a typed id, where the
  tool supports MCP forms (Claude Code does): pick one of your budgets or ask for
  a new one, and moving a session off a budget, including by choosing "Not on a
  project" in the form, shows how much moves from each place and where it goes
  before anything changes (a direct tag naming no project is applied without a
  question). Tools without forms
  answer in text as before.
- TokenScope serves its instructions as MCP skills, including a new "how we
  attribute here" skill and prompt with your region's activity types and the
  tagging guidance admins can now write on the Activity tags page.
- Claude plugin 0.1.58 and Copilot plugin 0.1.32: the setup, project and usage
  instructions are now generated from the same source as the ones TokenScope
  serves over MCP, so the plugin and server copies can no longer drift apart.
  Update the plugins to get them.
- The separate practice page is retired: an old `/practice/<id>` link now opens
  the Region report drilled to that unit, which applies report permissions and
  audit.
- Claude plugin 0.1.57: `/tokenscope:backfill` finds sessions in your account's
  own home folder, as the rest of the plugin does, even when `HOME` points
  somewhere else. Update the plugin to get it.
- The request rate limit now counts signed-in people on their own session or token
  instead of one shared address, so an office behind one address no longer shares
  150 requests per 5 minutes. Each sign-in (one browser session or one token) gets
  1,200 requests per 5 minutes, about 60 page views, under the shared per-address
  ceiling. When a request is refused, the page says so in plain words and how long
  to wait, instead of showing empty figures. Anonymous routes keep the per-address limit, and the
  limits are set with `RATE_LIMIT_*` (see Configuration). Without Front Door the
  address is the `X-Forwarded-For` entry your proxy appends (`TRUSTED_PROXY_HOPS`,
  default 1, which fits the shipped Azure templates). If nothing sits in front of
  the app, set it to 0, or a caller can choose their own address. OAuth
  endpoints and client registration now reject over-long fields, and
  registration is limited per address from the first request.
- With Front Door, the WAF's per-address limit now defaults to 6,000 requests per
  5 minutes instead of 100, which blocked one person after about five page views.
  It still stops a flood from one address (about 20 requests a second), and it
  now covers IPv6 callers too, which skipped it before. Per-person limits stay
  with the app. To get it, re-run your infra apply; if you set
  `frontDoorRateLimitPerIpPer5Min` yourself, your value is kept. Raise it if
  many people reach TokenScope from one office address (see Deploy on Azure).
  If you relied on the old 100 (a small install, say), set
  `frontDoorRateLimitPerIpPer5Min` to the value you want before you apply. We
  checked the change by building the template, not with a live what-if, so
  read your own what-if: it should change only the rate-limit rule.
- Strict-Transport-Security is now one year, with subdomains.
- Outside local and sandbox installs, TokenScope now sends the Anthropic and
  Anthropic Enterprise admin keys only to an https endpoint, and posts ops
  alerts only to an https ntfy URL; an http one is refused.
- People who never signed in, hold nothing and have had no use for the whole
  retention window can now lose their name, email and directory details. It is
  off until `PERSONAL_FIELD_REMOVAL_ENABLED=true`, and the admin Workers page
  shows how many people the next run would affect and why each other person is
  kept. Their record stays, so totals do not change, and a person who returns
  with the same email or directory identity gets the same record back. If their
  email changed, the signing key was rotated or lost, or they return only as a
  GitHub login, they get a new record.
- Disconnecting Microsoft 365 now removes Microsoft 365 Copilot credits from every total and report, including My usage and the Business Unit and Region figures, until you reconnect. Stored figures are kept. Run-out alerts for prepaid credits now fire at 14 and 7 days, and the admin Diagnostics page shows the daily and funding reports added up.
- Upgrading builds one new index on the usage ledger, concurrently on each
  existing month, so usage keeps recording while it builds; the final step
  that joins them holds new usage writes briefly. It speeds up the check that decides whether a
  rollup is current. There is nothing to configure.
- Installations that switched the app to its own database role
  (`useAppRoleAtRuntime`) start again after upgrading. They were refused at
  startup because newer tables had row-level security switched on. The next
  boot with `runRlsCutoverSweep` on switches it off on those tables; if you
  turned that flag off after your cutover, set it on for one deploy.
- The admin sidebar is now 17 entries in five groups (People, Organisation,
  Data, Settings, Operations), and related pages are tabs of one entry. Every
  old admin address still opens the page it always did. A region admin sees
  only what they could open before.
- The admin Overview says what needs you (the same counts that badge the
  sidebar), whether data is flowing (usage last seen, each provider's last good
  read) and how many people use AI, with "Nothing needs you" when that is true.
  Database reachability and audit volume moved to System.
- The session drawer prices token lanes from the rate card when every model has
  lane rates, shows the credits line for Copilot only, and gives each harness
  row one plain label.
- "It is still right" on a budget assignment shows only from the confirmation
  date, or when the person who assigned it has left.
- Practice numbers change: Top models and the 14-week trend now read the same
  lane as the headline figure, with an always-shown "Model not reported" row,
  and a week that is still filling is drawn as partial. Expect different
  figures on the Practice pages after upgrade; nothing to configure.
- "Show N more" on people lists names the real remaining count, the stale
  screen-reader message is cleared, and an empty group shows one message.
- The reconciliation gap threshold, epsilon and lag buffer are company-wide
  only: a region value is refused and the editor offers the company scope.
- The usage rollup and the live read now treat a blank activity as no
  activity, so the two agree.
- A test that revokes a bearer token now revokes it clearly after issue, with
  the same assertion. No change for users.
- The delivery docs no longer mention a per-region unit word that was never
  built.
- The Copilot seat roster is kept for an organisation whose seat list came
  back empty without GitHub confirming zero seats; the monthly bill step no
  longer deletes those rows.
- Every background worker has a plain name and one line saying what it does,
  and schedules read in words; the code name stays, smaller.
- Worker run records show labelled, grouped fields, fold zero counters into one
  line and keep a "Show field names" switch for the raw keys.
- Diagnostics reads as Health: what is open now in plain sentences, what was
  resolved this week, healthy areas folded to one line each, and engineer
  checks under "For support".
- A Providers tab that reads in plain words: the coverage banner says what is
  wrong and has its own "Recheck now", and the Enterprises and Orgs tables fit
  at 1440 px with their actions in one menu.
- The Audit log shows one sentence per entry, with a People's actions or
  Automatic switch, area and person filters, a preset time range, and a side
  panel with before and after values. Secret-looking values are hidden.
- The System page is split into About this installation, Settings (each says
  what it does and what happens when unset) and a For support fold holding
  environment names, ids and hashes.
- Teammates rows are read only. Click a row to edit role, Business Unit and
  region with one Save; tick people to move them to a Business Unit or, for a
  platform admin, to a region, with each refusal reported. The list pages at 25
  and shows last used.
- Placement is one place with four tabs (Decisions, Rules, Check, Exclusions).
  The order in which a person is placed is written once at the top and proved
  against the resolver, and a directory read older than 48 hours shows a
  warning with Read now.
- Regions, projects, devices and activity tags show names instead of codes,
  regions have a readable address (`/admin/regions/<code>`; the old id address
  still works), and empty values show blank or None, never a dash.
- Detection thresholds are typed as percentages, hours and people in words,
  one row per setting with the value in force and where it comes from, one Save
  with a list of changes, and "Use the company default" to remove a region
  value. Project lifecycle follows the same pattern. Stored values are not
  changed.
- Rate cards, provider governance, client connection, report access, directory
  exclusions and the roles page are reworded in plain language (dates, "No end
  date", numbered setup steps, who is affected by a switch).
- The undecided list can suggest a project for a session from your own earlier
  tags (at least 3 tagged sessions on the same device in 30 days, at least 70%
  on one project you belong to), accepted with one click or all at once.
  Nothing is tagged without a click.
- Spend by manager and job function. The Region report, a Business Unit's page
  (both lenses) and My usage (for managers, Usage lens) gain a card that groups spend by
  manager, each person's whole chain, opened one level at a time, or by job
  function. Groups always add up to the report's total, with No manager, No job
  function and, in the billed lens, Not tied to a person. Spend is grouped by
  today's reporting lines. A platform admin can choose which directory field is
  the job function (job title unless changed). Upgrade: migration 0213 runs on
  deploy and adds job title and division to the directory read, so the next
  directory refresh starts from the first page; job functions fill after it.
  Nothing to configure.
- Project cost feed. A timesheet or project system can now pull AI cost per
  project per day, by tool and kind of work, from a read-only interface. A
  platform admin creates its credential under Admin, System access: it is shown
  once, scoped to named regions or projects, rate limited, audited and revoked
  with one click (the next call is refused). Attributed and billed figures are
  kept apart, and billed charges with no project come as one separate amount.
  No people, hours or rates are in it. "Support and operations" is a new
  standard kind of work. Upgrade: migration 0211 runs on deploy; nothing to
  configure. See `docs/wiki/Project-Cost-Feed.md` and `examples/project-cost-feed`.
- Provider data can be kept for 13 months, then retired (off by default). A new
  monthly worker (`archive-provider-lane`) checks each month past the window and the
  admin Workers page shows, per month, "Ready" or why not (which report, Business
  Unit, day and amount differ). A month is ready only when every report that reads
  the per-person provider rows (`provider_usage_fact`) returns the same figures
  without them, to the cent. With `PROVIDER_LANE_ARCHIVE_ENABLED=true` it removes
  ready months, oldest first; nothing else is removed: the rollup rows, the
  per-unit tables, the bill rows, the original provider payloads
  (`actual_spend.raw_payload`), audit records and seat rosters stay, and no person's
  name or email is touched. Totals by Business Unit, region and provider do not
  change. The billed Top drivers by model or person and the model tier card stop at
  13 months and say so. Archived months follow a person who moves Business Unit.
  Provider data that arrives for a retired day is logged and shown to admins as
  "arrived after archive", never applied. Upgrade: migration 0214 runs on deploy;
  the worker is scheduled by the infrastructure template, so re-apply it.
  `PROVIDER_LANE_RETENTION_MONTHS` (default 13, minimum 12) sets the window.

- One AI budget (preview, on the same `ai-budget` switch as Count everyone,
  off until an admin turns it on under Policies, Preview features, which now
  names both). Reporting gains an AI budget tab: budgets for the company, each
  tool and each Business Unit, a forecast with fixed rules, billed against
  usage, unused seats, and budget alerts to admins and finance readers (a unit
  owner sees their own unit). My usage gains a card per tool. Microsoft 365
  Copilot appears in it only while `m365-copilot` is also on. Upgrade:
  migrations 0207 to 0210 run on deploy. The billed figures fill on the first
  usage rollup runs after deploy (every month is marked to rebuild), so the tab
  can be thin for a short while. Nothing to configure.

- Plugins 0.1.56 (Claude Code) and 0.1.31 (Copilot CLI): code comments trimmed
  to the reasons that matter. Nothing changes for users, and there is nothing
  to do.

- Plugins 0.1.55 (Claude Code) and 0.1.30 (Copilot CLI): an internal tidy of
  how the plugins check for control characters. Nothing changes for users, and
  there is nothing to do.

- Microsoft 365 Copilot per person (preview, off unless your deployment
  offers `m365-copilot` and an admin switches it on). People see their own
  Copilot credits, the days, their biggest sessions to tag to a project, and
  their limit with Microsoft's own figure. Tagged sessions count against
  project budgets at your credit price. Business Unit and Region usage gain a
  Microsoft 365 Copilot lane, and a Business Unit page counts its people at
  their limit. Chargeback totals do not change. Before you switch it on, ask
  IT to grant four more Microsoft Graph application permissions
  (`CopilotCostManagement-UserData.Read.All`,
  `CopilotCostManagement-Policy.Read.All`,
  `CopilotCostManagement-Assignment.Read.All`, `GroupMember.Read.All`). Then
  set the ramp on Admin, Reconciliation: it starts at 1,000 new people a day.

- Report pages and the home page's list answer faster on a large estate. The
  app now asks PostgreSQL not to compile its query plans to machine code (the
  `jit` setting, off for the app's own connections only): for these reads the
  compiling took longer than the reading, up to 14 seconds on one report at
  14,000 people. Nothing to do on upgrade, and no server setting changes.
- More groundwork for preview features, and their screens, behind the same
  switch that is off and not offered by default. Nothing changes in a
  deployment that does not offer them: no page, menu entry, column or figure
  is added or altered. The daily directory read now also notes each person's licences;
  no new permission. Nothing to do on upgrade: tables are added. The
  infrastructure template gains one scheduled job (`usage-assignments`); it
  arrives with your next infrastructure apply and does nothing while the
  preview is off.
- Tagging: choosing "No budget" for a session is now remembered as your answer
  for that session, and adding only an activity no longer also says "No
  budget". A provider-recorded day that is on a budget which has ended can no
  longer be moved to another budget, as was already the rule for sessions; the
  message says which budget and why. Nothing to do on upgrade.
- Admin pages and lists of alerts no longer load with a page mismatch in the
  browser: what is still loading looks the same as the server drew it. The
  inbox now says what it holds: things about your own usage, devices and
  requests. A Reporting count opens the Business Units view where its list
  is. A device that is falling behind is named with its owner and links to it
  on Admin, Devices. Providers no longer repeats the "Needs attention" panel in
  a banner; each line there opens the Coverage column. Nothing to do on upgrade.
- Placing people in Business Units no longer asks the directory about one
  person at a time. The placement workers read the whole directory once a day
  and work from that: everyone new in a provider report is placed in one run,
  and someone whose manager or department changes is re-homed inside a day.
  Placements are decided by the same rules as before. No new permission. A
  large directory that does not fit in one run is read over several, each run
  continuing where the last stopped. If your directory refuses the bulk read,
  the workers carry on one person at a time, as they did. Nothing to do on
  upgrade: three small tables are added when the app starts.
- The "TokenScope has stopped reading the usage devices send" alert no longer
  fires when devices are sending only other events (hooks, tools, prompts)
  and nothing that could be token usage is waiting to be read. It still fires
  when usage is waiting, when storage holds clearly fewer rows than the source
  received, when the pipeline recorded a drop, and when the check itself
  cannot be read. Nothing to do on upgrade.
- Background work now does only what changed. The provider readers, the usage
  reconciliation and the usage rollup no longer rewrite rows that came back
  the same, and the rollup rebuilds only the tool and day that changed instead
  of the whole day for everyone. The usage reconciliation looks at the full 35
  days once a day and at changed days in between. Figures are the same, and
  so are the "how fresh is the provider data" readings, which now follow when
  each source was last read instead of when a row last changed. The workers do
  far less on a quiet run. Nothing to do on upgrade: three small tables are
  added by themselves when the app starts.
- Times in admin, budgets and the inbox (such as an alert's "Created") are
  written the same way by the server and your browser, so a page no longer
  loads with mismatched times; they switch to your own time zone once the
  page is open.
- New over-budget alerts show the amount in dollars and cents in their title,
  so a project a few cents over no longer reads "$0 over". Alerts raised
  before the upgrade keep their title.
- A database index made redundant by the faster device list is removed, so
  saving usage does one less index write. Nothing to do: it is dropped by
  itself when the app starts after upgrading.
- Usage from a device enrolled by the company, before its person signs in,
  is no longer counted twice in estate, region and Business Unit totals on
  days the provider already reported that person's usage. Devices confirmed
  before the upgrade are corrected by themselves after it.
- Groundwork for preview features, shipped behind a switch that is off and
  not offered by default. Nothing changes in a deployment that does not
  offer them.
- People who have never signed in no longer cost anything per person. Their
  Claude Code and Copilot usage is read straight from the provider's report:
  it stops being "untagged" (nobody could tag it) and shows in their Business
  Unit as "Not broken down yet", with the number of people it comes from.
  Company and region totals stay the same for every day that was already
  counted; a provider day of theirs that was missing from usage until now (an
  older day the reconciliation never reached) is now counted. A Business
  Unit's burn rises by the moved amount, because it now includes everyone the
  provider reports. When such a person signs in for the first time, their past
  days become theirs to tag. They get no inbox items until then.
- "Not on a project" now means only chat and agent usage that can never be put
  on a project. "Untagged" means only usage a signed-in person could tag and
  has not.
- Admin people lists show who uses TokenScope and who has not signed in, and
  can list either. The people picker for project members lists only people
  who have signed in, as its text always said.
- Faster with many people and many company-enrolled devices: the usage
  reconciliation and the reports' daily rollup no longer slow down with people
  who never sign in or with devices nobody has confirmed.
- Upgrading: the first start after the upgrade rebuilds the reports' daily
  rollup once (about a minute for a few hundred people; longer for more).
  Reports wait while it runs. Nothing to do.

## v1.0.9 — 2026-11-13 (snapshot 2edd6abb)

- Inbox alerts about a month or week close by themselves, with a note, once
  that period is over and the alert is at least a week old. Budget alerts follow a raised budget: a top-up closes the
  over-budget alert it answers, and a second overrun raises a new one. A
  closed alert no longer suggests what to do.
- Project budgets: one readable line per project, dates in words, and earlier
  budgets folded away. The budget editor shows the project's real status and
  its region's name, in plain words, with top-ups by period.
- One date and money style across admin, budgets and reporting
  ("12 Nov 2026, 19:05"), and "Sep" everywhere. Plainer words on the project
  page, the playbook and alert titles.
- Admin: the Business Unit picker groups units by region, Teammates rows fit
  the screen, and the reference pages lose their placeholders and internal
  wording.
- Activity on Home and My usage, and the device list on Home, load faster.
  The admin overview's Audit events tile no longer stays busy.

## v1.0.8 — 2026-11-11 (snapshot 60dbc8e2)

- Every inbox alert now says what happened, what it means and what to do,
  with one button to the fix. Select inbox items and mark them read, resolve
  or dismiss them in one go, or mark every unread item that matches a filter
  as read. Project managers get a warning at 80% of a budget, with the
  projected month-end.
- Name your devices on My account; the name shows wherever the device
  appears. Worklist sessions show when they ran and on which device. Filter
  Activity by project and dates. Home shows whether each tool is connected
  and sending, with Connect only where needed. My account is grouped into
  Devices, Connect and Tagging, and a read that fails says so with Retry.
- Admin Projects and Devices search and page through every row. Reports
  print cleanly: title, period and scope at the top, no navigation, no split
  cards. Personal charts can show their numbers as a table. Report hints only
  point at tabs you can open.
- Printed charts now fit the width of the page, with the last bar and axis
  labels readable, and section headings stay with their first chart. Settling
  dates read "1 Dec 2026".
- Devices you no longer use fold away on My account, with Revoke all, and a
  warning now means a real fault. Activity on Home and My usage loads faster.
- My projects: This month or Last month, and ended projects fold away. The
  worklist folds earlier months and can select them in one go. Activity rows
  lead with when a session ran.
- One model name and one date style across the product, plainer wording on My
  usage, and a new How TokenScope works guide for everyone.
- Upgrading: the sign-in library is updated, so you may be asked to sign in
  again once after upgrading.

## v1.0.7 — 2026-11-10 (snapshot 02bbfe51)

- Sign-in takes you back to the page you opened, not the home page. The sign-in
  page no longer says "Pilot", and the theme button that did nothing is gone.
- Admin actions that are hard to undo now ask first: changing a teammate's
  role, moving them to another region, activating governance, recording a
  month and removing a directory exclusion. Cancel leaves everything as it
  was. Results are written in plain words and announced to screen readers.
- The Provider governance page explains in plain words what activation,
  monthly snapshots and rate plans do, including that activation re-checks
  the billing settings and can change reported charges: some spend (such as
  spend we could not match to an account) may be counted differently, and a
  background job re-checks spend already recorded. Each rate plan says
  whether it is in effect this month, starts in a later month, has ended, is
  retired, or is never billed because its dates hold no 1st of a month.
- The inbox opens on Open items. It filters by six groups (Budgets, Requests,
  Projects, Data health, Copilot billing, Other) with counts. Every item has a
  readable label, and a line tells you when more items match than the 50
  shown.
- The Optimisation playbook and the project budget page say when something
  failed to load and offer Retry, instead of an empty answer or $0.00. A
  budget page tells "not found", "no access" and "didn't load" apart, and its
  spend card says when the figure is loading or was refused (with the
  server's reason).
- Accessibility: every table header tells screen readers its column, the
  Account and Teammates fields have names, and the inbox filter buttons say
  which one is selected.
- Housekeeping: two scratch files are removed from the published tree.

## v1.0.6 — 2026-11-10 (snapshot 4543ad09)

- Security: `@azure/identity` is updated to 4.14.1, which brings
  `@azure/msal-node` 7.1.2, outside the affected range of
  GHSA-xcx6-jx8p-x3h5 (high). The advisory is in MSAL's authorization code
  flow, which TokenScope does not use: it reaches Azure only through managed
  identity and the default Azure credential. Nothing changes in how you deploy
  or use TokenScope.

## v1.0.5 — 2026-11-03 (snapshot b497e515)

- Security: node-forge is updated to 1.4.1, which is outside the affected
  range of all 12 published node-forge advisories (6 high). node-forge is used
  only by the local development server (`nuxt dev`) to make its self-signed
  certificate. The deployed app never loads it, so no running deployment was
  exposed.
- Updated dependencies: Nuxt 4.6.3, nuxt-security 2.7.0 and the MCP SDK
  1.32.2. Nothing changes in how you deploy or use TokenScope.

## v1.0.4 — 2026-11-01 (snapshot 41782ff9)

- **Before upgrading:**
  - Region admin can no longer be granted; Admin is the one admin role. People
    who are Region admins today keep that role and still administer their own
    region; nobody gains or loses access in the upgrade.
  - The per-person report access "revoke" is removed, and existing revocations
    are deleted in the upgrade: anyone whose access was revoked sees reports
    again as their role and grants allow.
  - For anyone scripting against the API: the placement API now refuses a
    request that still sends `rehome` (400);
    `POST /api/v1/admin/users/{id}/placement-span` and the rollup endpoints
    `GET /api/v1/rollups/manager`, `GET /api/v1/rollups/org-tree` and
    `GET /api/v1/rollups/practice/{ouId}/velocity` are removed.
  - GitHub credentials have generic slots: secrets `GH_PAT_1`, `GH_PAT_2`,
    `GH_PAT_3` and `GH_APP_KEY_1`, read under the credential names `github-1`,
    `github-2`, `github-3` (and `github-1` for the App key). Nothing breaks if
    you do nothing: the earlier secrets (`GH_PAT_PARTNER_DEMO`,
    `GH_PAT_PRODUCTION`, `GH_PAT_ENTERPRISE_NFR`, `GH_APP_KEY_PARTNER_DEMO`) are still
    read, under their old credential names (`partner-demo`, `production`,
    `enterprise-nfr`). To move each enterprise without a gap: add the new secret
    next to the old one in your secrets file or GitHub environment, with the
    same value (`GH_PAT_PARTNER_DEMO` becomes `GH_PAT_1`, `GH_PAT_PRODUCTION`
    becomes `GH_PAT_2`, `GH_PAT_ENTERPRISE_NFR` becomes `GH_PAT_3`,
    `GH_APP_KEY_PARTNER_DEMO` becomes `GH_APP_KEY_1`); apply the infrastructure;
    change the enterprise's credential name under Admin, Reconciliation
    (`partner-demo` to `github-1`, `production` to `github-2`, `enterprise-nfr` to
    `github-3`); then delete the old secret and apply again. The old secret
    names are read in this release and at least the next; the release that
    stops reading them will say so here first.
- The `project` prompt now writes `.tokenscope` in the documented
  `project:` / `code:` form, and the setup and usage prompts name only commands
  that exist in the client reading them. Tagging a session by id says where the
  full id is (the session detail on My usage), and the device-limit message
  names the My account page. (Copilot plugin 0.1.29: the project skill's note
  on one-line files is corrected. Claude plugin 0.1.54: `/tokenscope:backfill`
  says plainly why the server refused a payload format.)
- The example deploy workflow rolls the Container App to the registry the app
  pulls from, not the first registry the resource group lists, and stops with
  a clear error when the group holds more than one Container App. A failed
  first deploy, with no earlier working build, no longer fails a second time
  trying to roll back. The manual steps in `docs/DEPLOY-AZURE.md` match.
- When an infrastructure apply fails, the example infra workflow now prints
  each failed resource and Azure's reason for it, not only the name of the
  module that failed.
- The example infra workflow applies again, up to twice, when an apply fails
  only on Azure's side (an `InternalError`, a timeout, a conflict) or Front
  Door Premium is not yet routing to the app 30 minutes after it deployed. An
  error that names the template or your parameters still fails at once.
- A project's Manage and Request more budget are now buttons at the top of its
  page, opening a side panel; Manage shows how many budget requests are
  waiting. A project's managers no longer see Request more budget.
- Sending a project request again, unchanged, after a lost connection no longer
  files it twice.
- `/tokenscope:activity research` tags the session you are in with an activity,
  with no session id to find (the Copilot plugin has an `activity` skill). The
  status line and `/tokenscope:status` show the project and activity a session
  is tagged with, and where each came from.
- Plugins (Claude 0.1.52, Copilot 0.1.28): `/tokenscope:status` now says when
  usage from this computer last arrived, not only that the credential works.
- The Claude and Copilot plugins on one computer no longer overwrite each
  other's "last arrived" record, so the status line stops flipping to unknown.
- A repo tagged with a one-line `.tokenscope` (just the project code, as the
  project prompt wrote it) is now tagged; it used to be read as untagged.
- The Copilot skills find a plugin installed straight from a folder, not only
  one installed from a marketplace.
- Setup stops, before using its one-time code, when the session started before
  a plugin update; restart Claude Code and run it again.
- Where one `~/.claude` is shared with containers, sessions on each side no
  longer break the other side's telemetry; the side the path does not suit says
  so and how to fix it. A plugin set up from a local checkout moves to the
  installed copy at the next session start.
- On Windows without Node, setup and `/tokenscope:status` now use the Claude
  app's own settings folder when it has one, so the app and the command-line
  Claude Code no longer share one TokenScope device.
- When telemetry is refused because the device store is missing, the message
  now says so and names the files it found.
- Plugin (Claude 0.1.53): when the Claude app and the Claude Code CLI on one
  computer work in the same tagged folder, a session is counted under the
  device it ran on, not whichever one tagged the folder last, once its session
  start has reached TokenScope (usage recorded before that stays where it
  was, and Windows without Node is not covered).
  `/tokenscope:status` names this install's device as the Account page shows
  it.
- `/tokenscope:status` checks whether the folder's project tag is billable on
  a computer that is online and signed in (it used to say "unverified"), and
  when it cannot check, it says why.
- A project tag set while that session's usage is arriving now applies to all
  of it; some rows could stay on the old project.
- A folder's default activity is applied to new sessions from it (only
  standard activity names count; anything else is ignored), and a tag made
  while that session's usage is still arriving is no longer lost.

- A project manager removed from a project while one of their changes was
  waiting can no longer complete it: removing or changing the role of a
  member, editing the budget and adding a top-up now check that they are
  still a manager after the wait, and a member removed meanwhile is no longer
  given a new role on their ended membership.
- Anyone can request a new project from My projects: name, type, Business
  Unit, budget, a suggested code and a proposed project manager. Admins approve
  (setting the final code) or decline it under Admin → Project requests, and the
  requester sees the outcome in their inbox and on My projects.
- Admins can put people on the Project managers list (Admin → Project
  managers). People on it create projects in any region without approval and
  manage them. A governance setting can limit them to their own region.
- A project's manager now runs that project whatever their role: they see its
  spend and who is spending, change or add to its budget, move its end date,
  and add or remove members. Only an admin can remove or demote a project's
  last open-ended manager. A manager assignment given an end date still lapses
  on that date.
- Project members can ask their manager for more budget from the project page.
  The manager approves (for the requested or a different amount) or declines,
  and approval adds to the project's budget. Budgets still block nothing.
- Projects that give each developer their own cap no longer count their budget
  twice in project and Business Unit totals.
- The admin devices list and an admin's force-end of a device follow the region
  the device's owner sits in now, not the region it was enrolled in, so a region
  admin sees and can end the devices of the people in their region.
- Every report now groups a person's usage, history included, by where they sit
  today: move someone to another region or Business Unit and their past usage
  moves with them within a minute. On Business Unit pages, usage tagged to a
  project still counts toward the project's Business Unit, and only
  provider-reported usage follows the person. A closed month's figures are the
  ones in the finance export.
- Finance figures keep a person in the region they sit in even when their unit
  has no Business Unit above it; they used to drop out of that region.
- Moving a person to another Business Unit no longer offers to move their
  recorded usage: reports follow where people sit now, so there is nothing to
  carry across. The "Repair history" button, the history checkbox and From
  date, and the "Check what would move" preview are gone from the Users page,
  Place teammates and the move confirmation.
- The placement API refuses a request that still sends `rehome` (400) instead
  of ignoring it, and `POST /api/v1/admin/users/{id}/placement-span` is removed.
  Bulk placement no longer reports a `historyRepaired` count.
- The practice page counts each person's usage, history included, under the
  practice and region they sit in now, in every panel: spend, people, top models,
  share of region, the 14-week trend and the sibling comparison.
- Admin diagnostics (pipeline freshness, costing rungs, attribution gaps, device
  diagnosis and telemetry recoveries) and escalated over-emission notices follow
  the region each person sits in now, not the region recorded when their usage
  or device was first seen.
- The Copilot overage split goes to the Business Unit each person sits in when
  it is computed. The current and previous month follow a restructure on the
  next daily run; an older month keeps its split until it is re-pulled from the
  Provider governance page, which now says so.
- Org setup now finds the top person in TokenScope when their account was first
  seen on a provider bill and they have not signed in yet (matched by directory
  email), instead of saying they are not a TokenScope user.
- Org setup's "Create a Business Unit" card now asks for the name first
  (prefilled with the manager's department, or "<name>'s team") and says which
  unit the new one will sit inside; nothing is created until you press Create.
- Org setup no longer says the person at the top of the organisation has no
  region, and no longer counts people an Admin placed by hand as having none.
  The overview shows where the top person sits in TokenScope today, with a link
  to change it on the Users page.
- Org setup flags someone who is above two or more of one region's leaders and
  has no leader above them, such as a newly hired head of that region, and opens
  the Regions step at them.
- A region card in Org setup names at most three leaders; a longer list folds
  behind "Show all".
- A new Business Unit always sits inside its region: one created with no parent
  goes under the region's default unit, and the Move dialog no longer offers
  "Top level" or the Unplaced holding node. The region's default unit and its
  Unplaced node cannot be moved.
- A Business Unit's code can now be changed from its Edit dialog. Projects,
  owners and directory rules follow the unit.
- The create dialog on a region page now defaults to a cost-owning Business
  Unit under the region's default unit, so the new unit can take an owner
  straight away.
- Redeploying no longer renames, re-marks or brings back Business Units in a
  region that has been set up; the built-in structure is only added to a region
  that has no units of its own yet.
- An empty region can now be deleted from its page (Admin → Regions → the
  region → Delete). A region with any people, projects, Business Units, leaders,
  rules or recorded spend cannot be deleted.
- Org setup no longer lists people nobody reports to on the Business Units step,
  and once everything has been moved the last step offers only the way back to
  the overview.
- Checkboxes no longer render as solid black squares when the computer is set
  to dark mode.
- The account menu says "Admin" for admins, and the Admin home talks about the
  organisation rather than "your region".
- A new Org setup page (Admin → Organisation → Org setup) places the whole
  organisation from a few decisions about managers. Pick the person at the top,
  read the directory, choose a region for each of their direct reports, tick the
  managers who should own a Business Unit, then review exactly who moves before
  moving them. Every count of what a choice changes comes from the directory
  read, and nobody moves until you confirm the last step. Afterwards the page
  lists what needs deciding (moves waiting, new teams, owners or leaders who
  left, people the directory cannot place), and the Admin home shows a card
  while anything does.
- There is one admin role, Admin; Region admin can no longer be granted.
- Once the top of the organisation is set in Org setup, TokenScope re-reads the
  directory automatically, monthly by default or weekly if you choose, and checks
  that every Business Unit owner and region leader is still in it.
- A new Placement check page for Admins shows everyone whose region or
  Business Unit differs from what the directory says today. Each row says why:
  the rule that decided it, or the manager chain with the owner or leader it
  reached. People with no unit owner above them are grouped by manager, and you
  can apply the proposed moves in bulk. Region rules have a Preview that lists
  who a rule would move before you save it.
- On the Placement check page, Read directory now reads everyone in one go,
  with a running count and a Stop button. Each pass is short enough to finish
  within Azure Front Door's request time-out (it returned 504 before).
- When a directory region rule and a person's manager chain disagree, the
  manager chain now wins, and the chain is followed up to 12 managers (was 5).
- A person's first sign-in now places them from the directory instead of in the
  first region alphabetically, falling back to that region only if the
  directory does not answer within 3 seconds.
- Security fixes from a full audit. Highlights:
  - A self-linked GitHub login no longer moves any of a billed Copilot
    overage onto a Business Unit until an admin confirms the binding. Shares
    now land on the Business Unit rather than the teammate's team node.
  - Only an Admin can set a region's leader.
  - Only an Admin can make someone who is not yet a teammate a
    Business Unit owner.
  - The Front Door Private Link approval script approves a request only when
    it is the only one, and otherwise stops and lists them for you to decide.
  - Removing your own GitHub link no longer removes bindings an admin or the
    directory made.
  - An authorisation code issued before an admin signed someone out no longer
    works, and the token revoke endpoint now revokes access tokens too.
- The per-person report access "revoke" option is removed. Report access
  follows the role and the operational and finance grants.
- The manager, org-tree and practice velocity rollup endpoints, which no page
  used, are removed.
- Back-dated budget top-ups now count towards the per-project top-up cap, and
  per-developer caps can be changed only through the split.
- The plugin keeps its refresh token out of the shared Claude Code settings
  file and removes copies an older version left there. It also warns when the
  server URL is not https.
- Claude Desktop and the CLI on one machine now keep separate TokenScope
  enrolments when setup runs with Node; re-run setup once in each to separate
  an existing install.
- A repository tagged to a project now holds only its project tag. When Claude
  Desktop and the CLI both open it, each authenticates with its own credential
  and both record usage under the device id in the tag, so opening it in both no
  longer warns about a superseded device enrolment.
- Impossible dates such as 2026-02-31 are rejected with a clear error instead
  of failing.
- The Front Door Private Link approval script approves only requests from
  Front Door's own private endpoint carrying the deployment's own message, and
  never re-approves a connection an operator rejected.
- The Reconciliation records ledger now shows each record's Business Unit, not
  the person's team.
- The GitHub connection check's seats line counts only logins bound by
  directory sync or an admin as matched, and shows logins claimed only by the
  teammate as a separate number.
- Signing an MCP client in from a container or over SSH no longer leaves a
  browser error page in front: the sign-in is handed over in a small popup that
  closes by itself, and when the client cannot be reached the consent page says
  to copy the URL and paste it at the client's prompt (Claude Code's `URL >`).
- A sign-in made while an admin changes your role or region, or ends your
  sessions, now has to sign in again like every other session, instead of
  keeping its token.

## v1.0.3 — 2026-10-14 (snapshot d358530b)

- Dependency updates within their current versions, including Nuxt 4.6.1,
  which builds the app with Vite on Rolldown.

## v1.0.2 — 2026-10-14 (snapshot d12dab88)

- Moving someone to another Business Unit, alone or in a bulk placement, now
  moves their devices too, so new spend lands on the new unit from the next
  attribution run, as a region move already did. A device set up or confirmed
  while a move is in progress now lands on the new placement.
- Escalated over-emission flags now reach the inbox of the admins of the flag's region, with the day's figures and a link to the teammate's usage.
- An admin whose report access is revoked is no longer sent inbox notices that
  carry report data (over-emission escalations and Copilot bill notices),
  cannot see ones already delivered, and cannot forward or be forwarded one.
- The wiki has a new page, Attributed and Billed, on the trust model: which
  figures are money and which are indicative, what a developer can and cannot
  change, the checks and who sees them, and the known limitations. Security
  Overview and Authentication & Security no longer say reconciliation deletes
  spend that does not match the provider; it flags it for review.
- The wiki has a Design Decisions page summarising each architecture decision
  as it stands, so the decisions the wiki refers to can be read publicly. The
  wiki now describes the system as it is, and several statements that no longer
  matched the code are corrected, notably that row-level security policies
  exist but do not run (the app enforces authorisation itself).
- Security fixes: provider-governance diagnostics (Anthropic org health, GitHub
  org discovery, backfill, cost drift) are now platform-admin only; self-claimed
  identities are capped at 10 per person; budget top-ups have an explicit role
  check, a 50-live-top-up cap per project and a $1,000,000 ceiling; resolving an
  over-emission flag can only quarantine usage inside the flagged day and tool;
  admins acting through persona override are recorded on audit rows; and seven
  vulnerable runtime dependencies are patched.
- Connecting Claude Code no longer needs Git, a GitHub account or a server-URL
  step: each TokenScope deployment serves its own plugin marketplace, already
  pointed at itself (Claude Code 2.1.224+). In a terminal, one
  `/plugin marketplace add https://<your-tokenscope>/api/v1/plugin/marketplace.json`
  is enough. Claude Desktop gets its own Connect guide: its marketplace form
  takes only Git hosts, so you paste a short prompt into a Code session that
  adds the marketplace to your settings, and signing in with `/mcp` works in
  the app (verified on macOS). In the app, setup also puts this computer in
  your login environment, because the app ignores the tracking labels in the
  settings file; without that, Desktop usage arrived but could not be linked to
  you. The admin Client connection page also shows
  the same keys for managed settings; that route is not yet tested.
  Installing from Git is still there as the CLI troubleshooting fallback.
- Claude Desktop with its own settings folder (`CLAUDE_CONFIG_DIR`, as some
  Claude app installs have) is now set up as itself: the Connect guide's paste,
  `/tokenscope:setup` and `/tokenscope:status` use that folder instead of
  `~/.claude`, so setup no longer writes the terminal CLI's settings and status
  no longer reports the CLI's sign-in as the app's. Claude Desktop on Linux is
  now linked to you after setup and one log out and back in. The Desktop guide
  also says to leave Auto mode before the paste (Auto mode refuses edits to
  Claude's own settings), and the marketplace entry keeps plugin updates on.
- A repo under your home folder with no `.tokenscope` of its own no longer
  reads TokenScope's own `~/.tokenscope` folder as its project tag, and on
  Windows the session-start hook's fallback search path works again.
- Claude Code and the Claude Desktop Code tab now report usage from Windows,
  and Windows users can set up without installing Node (emit-only, through
  Windows PowerShell); Copilot CLI and the Copilot App work on Windows too.
  The plugin connects to your own deployment — set its server URL in the
  plugin options — instead of a built-in host, a TokenScope deploy no longer
  interrupts telemetry, and granting someone a role no longer stops their
  devices reporting.
- The plugins' hooks and commands now run when the install path goes through
  a symlink or junction (for example a symlinked `~/.claude`); before, they
  exited without doing anything or reporting an error.
- Background workers now keep up as more people enrol: attribution reads
  devices three at a time in fair rotation, provider usage is written in bulk,
  and directory lookups are bounded and retried. New alerts warn when a worker
  nears its time budget and when telemetry approaches the workspace's daily cap.
  Behind Front Door the origin timeout default is now 240 s, so scheduled
  workers are no longer reported failed at 60 s.
- The daily re-read that recovers late telemetry no longer runs inside the
  attribution worker: it is queued once a day on the telemetry recovery queue
  and read one device-day at a time instead of a device's whole week at once.
  Attribution no longer pauses while it runs, and an operator's recovery is
  not blocked by it.
- With private telemetry query on, the platform's own logs (container console
  and system logs, diagnostic settings) now go to a separate workspace,
  `log-ops-<name>`, that you can query from the Azure portal; the usage
  telemetry stays private. In that workspace the console table is
  `ContainerAppConsoleLogs` with a `Log` column (previously
  `ContainerAppConsoleLogs_CL` with `Log_s`), so update saved queries.
- The app container's CPU and memory are configurable (`appCpu`, `appMemory`).
- New alerts fire when an app replica restarts more than once in 30 minutes, and
  when the platform-log workspace receives no container log for an hour.
- Connecting Claude Code or Copilot now takes four or five short steps in plain
  English, and on Windows the TokenScope helper gives up on a stalled server
  after 10 seconds instead of hanging.

## v1.0.1 — 2026-10-02 (snapshot f86a61cf)

- Project pages gain a chargeback toggle showing each project's share of the
  actual vendor bill, split by tagged share, alongside the attributed view.
- Security hardening:
  - Estate-wide billing configuration and creating directory unit rules are now
    platform-admin only.
  - Every device enrolment mints a fresh device and never touches an existing one.
  - Client registration has a hard cap and keys on the Front Door socket IP.
  - The client plugins keep the emit token off the command line.
- **Before upgrading:** a self-set `NUXT_ENROLLMENT_SECRET` weaker than the key
  strength floor (32+ characters of random text; generate one with
  `openssl rand -base64 48`) is now
  ignored, so enrolment with it fails closed. The Azure templates do not set it.
- Dependency updates, including undici, drizzle-orm, vue and nuxt-echarts.

## v1.0.0 — 2026-09-30 (snapshot 9f04b8d6)

- **1.0.0, the first release.** Public releases are now versioned tags with
  GitHub Release notes: a major version means the upgrade needs action (a
  removed or newly required template parameter, a renamed secret), minor and
  patch releases are a redeploy. Each release's notes say which deployment
  postures it passed on Azure before it was tagged; deploy a release rather
  than `main`.

- Worker jobs are created one at a time, and a new optional template parameter,
  `workerJobPrefix`, names them (default unchanged), so two deployments can
  share a resource group. The example deploy workflow retries a momentary
  Azure error while checking a new build instead of rolling it back.

## 2026-09-29 (snapshot 3d47ef59)

- `npm run dev:stack` no longer fails on a stock Docker host: the local
  telemetry collector could not write to its volume and exited.
- A Burstable Postgres apply no longer fails intermittently with
  `ServerIsBusy`: its configuration writes now always run one at a time.
- The example GitHub Actions workflows can be called from another workflow,
  take a parameter-file override and a `prebuilt` build mode for images pushed
  by your own pipeline, and a first apply now ends green with a notice instead
  of failing on the not-yet-built image. Several docs references were
  corrected (helper script paths, a removed setting) and are now checked on
  every change.

## 2026-09-29 (snapshot cba982b4)

- The deploy guide names the Anthropic credential the published template
  actually reads, so Claude spend reconciliation finds its key.
- Staging and production deployments can put Azure Front Door Premium in front
  of the VNet-integrated posture over Private Link, so nothing but Front Door's
  WAF is public; the template refuses Front Door Standard there. The apply
  approves Front Door's Private Link request while it runs, and an optional
  build subnet hosts a self-hosted runner or an ACR agent pool for building into
  the private registry.
- The public docs were checked end to end: installing the plugins and pointing
  them at your own deployment, configuration, the architecture and wiki pages
  now describe what the code does.
- Example GitHub Actions workflows (`examples/github-actions/`) deploy
  TokenScope from your fork: infrastructure with a what-if preview, and image
  rolls that only promote a build once it is verified serving, rolling back
  otherwise.

## 2026-09-29 (snapshot 0bc69c1f)

- Running locally and deploying to Azure now work as documented: the local
  stack is reachable from your machine and accepts real Claude Code telemetry,
  and the sandbox and VNet parameter files deploy, with a step-by-step guide
  covering the Entra app registration and every other prerequisite.

## 2026-09-26 (snapshot 678cdc99)

- Claude Code 2.1.283 warned at every startup that it ignores telemetry settings
  in a repository's `.claude/settings.local.json`. TokenScope's project tag no
  longer copies them there; they already apply from your user settings, and
  project attribution is unchanged. The local OTLP forwarder that worked around
  the chunked-upload bug in Claude Code 2.1.191-2.1.211 is removed; those
  versions are long superseded. Claude plugin 0.1.41.
- Copilot usage is now captured by a Copilot extension that reads Copilot's own
  per-call usage events, in both Copilot CLI and the GitHub Copilot App (which
  was not captured at all before). Setup no longer adds anything to your shell
  rc files (it removes the block earlier versions added) or writes span files
  into your repositories. Re-run TokenScope setup in Copilot once to switch over:
  from then on every session is captured by the extension, and setup removes the
  old forwarder's files from your projects. Installing or setting up the plugin
  turns on Copilot's extensions feature (in `load_only` mode unless you chose one);
  with it on, a repository you trust in Copilot can also run its own Copilot
  extensions, as it can already run repository hooks.
  Until then, capture carries on through
  the old forwarder. Copilot plugin 0.1.18.
- A failing Copilot CLI emitter no longer turns every Claude Code statusline on
  the same machine red (and vice versa): each tool reports its own emission
  health, and `/tokenscope:status` names the other tool's failure separately.
  Plugins 0.1.39 (Claude Code) and 0.1.17 (Copilot CLI).
- OAuth sign-in: approving access now hands the sign-in to desktop MCP clients
  such as the GitHub Copilot App automatically, instead of asking you to copy
  and paste a URL. If the client can't be reached (for example, it runs in a
  container) the page notices and offers the Copy URL fallback.

## 2026-09-23 (snapshot 51ce6e22)

- Security: `devalue` (used by Nuxt to serialise page payloads) updated to
  5.9.4, fixing a denial-of-service on malformed input (GHSA-9rgm-9g3h-6x36).

## 2026-09-23 (snapshot cfd2e137)

- Emitting devices no longer go red 90 days after setup ("Session ended") while
  in use: a device and its credential now last as long as they keep being used,
  and only go idle after 90 days without activity. Ending a device (revoke, admin,
  idle cleanup) now revokes its credential immediately, everywhere. `/tokenscope:backfill` (plugin 0.1.38) now works
  from inside a session instead of reporting "not enrolled".

## 2026-09-17 (snapshot 725be6e1)

- The "attribution stall" alert no longer pages when the estate simply goes
  quiet after activity (an overnight lull paged every night and cleared on the
  first message of the morning): rows the previous landing already wrote no
  longer count as a backlog. Unchanged: when the ingest metric cannot be read
  at all, the alert still errs toward paging while emission is recent. The inbox `read-path-stale` items from the same
  cause stop too.

## 2026-09-11 (snapshot e1d3321f)

- Dependency security update: the fourteen advisories GitHub reported against
  the lockfile (transitive packages under the MCP SDK, the Nuxt build tooling
  and Nuxt UI) are cleared; `npm audit` is clean. No behaviour change.

## 2026-09-11 (snapshot 9c3df90d)

- If you use both Claude Code and Copilot CLI on the same machine, they no
  longer overwrite each other's TokenScope enrolment. Each now keeps its own
  credentials, so setting up the second one stops silently switching off
  telemetry for the first. A device where this had already happened repairs
  itself the next time you start a session, with nothing to re-run: Claude Code
  falls back to the credentials in your own settings while it waits, so
  telemetry keeps flowing. If it ever cannot work out which enrolment is yours,
  it now stops with an explanation naming the file to fix rather than going
  quiet. Update to plugin 0.1.37 (Claude) / 0.1.15 (Copilot) to pick it up.

- Copilot CLI: a device whose TokenScope enrolment file is present but
  incomplete no longer re-attempts automatic enrolment on every launch (it
  could never succeed, and it sent the enrolment secret each time). Re-run the
  `tokenscope-setup` skill to repair such a device. Copilot plugin 0.1.16.

## 2026-09-10 (snapshot c5ba50b4)

- The "Global finance" role has been withdrawn. It was described as a
  reporting role but in practice granted the whole cross-region admin surface —
  including changing people's roles and granting report access. Nobody held it,
  and nothing is lost: company-wide report access is granted per person on the
  Report access screen and needs no role, while org-wide administration stays
  with Platform admin. It is also no longer offered when setting someone's role.

- The Claude and Copilot plugins are hardened against a hostile repository you
  merely open. A cloned repo could previously supply its own `PATH` and get its
  own `git` run on your machine at session start; point the plugin at a fake home
  and choose where your emit credential was sent; or ship a `.gitignore` symlink
  that corrupted your Claude settings and silently switched telemetry off. None
  of these needed you to run anything — opening the repo was enough. Update to
  plugin 0.1.36 (Claude) / 0.1.14 (Copilot) to pick the fixes up.

- The two "attribution has stalled" alerts now tell a real outage from an idle
  estate using an independent ingest-side signal — the count of rows the Azure
  Monitor pipeline physically received (a platform metric read straight from the
  data-collection rule, not a query over the stored data). An editor left open
  overnight no longer pages: nothing arrived, so nothing is stuck. A reader that
  quietly stops landing usage while rows keep arriving still pages, even if it
  returns "success", and no longer auto-resolves mid-outage while rows are still
  arriving. When the metric cannot be read the alerts fall back to the previous
  behaviour,
  which errs toward paging. Admin's diagnostics show the coverage verdict and the
  received/dropped counts next to each run. (Needs a Monitoring Reader role grant
  on the data-collection rule, shipped in infra; until it is applied the fallback
  keeps the alerts working.)
- Contributors: opening the repo in its devcontainer now gives you a working
  integration-test run out of the box — a local Postgres is installed and wired
  up, so `npm run test:integration` no longer needs Docker there.

## 2026-09-02 (snapshot 39578d5f)

- Re-running setup in a repo tagged for a project no longer leaves that session
  quietly reporting the wrong device. The repo keeps its own copy of the
  enrolment, and it is only refreshed once the session has already started, so
  the session that set things up carried on emitting under the previous device
  until it was restarted — its usage still counted, but it never appeared
  against the new one. Claude Code now says so at session start and tells you to
  restart. Repos without a project tag were never affected.

- The status line no longer shows a device that has never recorded anything as
  healthy. A brand-new enrolment is still given time to settle before anything
  is claimed, but one that has gone hours without a single record now reads as
  not landing rather than as an untroubling neutral state.

- Ops alerts stop paging for things you cannot act on at 3am. Only critical
  conditions reach the phone now; warnings are recorded in Admin's inbox
  instead. The "attribution has stalled" alert no longer fires just because a
  machine is switched on, and Admin's diagnostics now show the evidence behind
  it.

- My usage loads considerably faster. The page was re-reading your full spend
  history several times per view; it now reads finished days from a pre-computed
  daily summary and only today from the live records. The page checks the summary
  is complete and up to date before trusting it, and falls back to the old path
  automatically when it is not, so the two agree wherever the fast path is used.
  Admin's diagnostics show whether the job that maintains the summary is
  healthy.

- Admin's database check now shows whether per-statement recording is actually
  switched on, and whether it is storing statement text it should not be. It
  could previously report the instrument as loaded while it was recording
  nothing.

- Admin's database check now shows how far back its counts reach and when each
  table's statistics were last refreshed. A table can be read end-to-end simply
  because the planner has no figures to work from, and that was previously
  indistinguishable from a scan it chose deliberately. Indexes that enforce a
  constraint are no longer listed as unused.

- Pages now start drawing sooner. The header used to wait on three background
  requests before anything appeared, including two it made only to decide
  whether to show the Reporting link; that decision now arrives with your
  sign-in, and the unread-mail count fills in on its own.
- Admin's database diagnostics now show when each table's statistics were last
  refreshed. A table can be scanned end-to-end simply because the planner has no
  figures to work from — which is what a major database upgrade leaves behind —
  and that was previously indistinguishable from a scan it chose on purpose.

- The needs-tagging list could hide a session from you entirely. Sessions were
  ordered by their last activity with no tiebreaker, so when several shared the
  same timestamp the list showed a different, arbitrary selection each time you
  loaded it — and a session that kept losing the tie never appeared at all. The
  order is now stable, so the same sessions appear in the same order every time.

- Admin → Diagnostics can now answer "which database queries are slow?" on
  demand. A new Database performance check reports the heaviest statements,
  tables being scanned without an index, cache behaviour, indexes nothing uses,
  and the relevant server settings — so a slow page can be diagnosed from the
  admin pages instead of needing access to the cloud logging workspace. It runs
  only when you press the button, never on page load.

- Your usage page counted every Claude Code conversation as harness overhead.
  The lane each request came from was being compared against a label Claude
  Code has never actually sent, so real conversation tokens were filed as
  "auxiliary" — which is why the page could claim 100% of your volume was
  overhead and offer a large, wrong saving. Lanes are now read from the values
  the client really emits, and the overhead insight stays quiet when there is
  no conversation-lane signal to compare against rather than reporting 100%.
  Historical figures correct themselves on the next page load.

- Ops alerts now say why they fired. An alert page records the specific reason
  (a probe that timed out, a query that was refused, a worker streak) alongside
  the condition, and Admin → Workers shows each worker's slowest run and lets
  you open any run to read what it recorded — so an alert can be answered from
  the admin pages instead of reconstructed from timestamps. Alerts also wait for
  a second consecutive observation before paging, which stops a single slow
  check from raising a false alarm.

- Admin pages now change the moment you click a link and show a loading state
  while their data arrives, instead of appearing to do nothing until the
  slowest request had finished. The Diagnostics page loads its quick checks
  first and brings in its network/telemetry probes and cost checks separately,
  so the page is readable before the slow parts land. The Audit log's default
  view (newest first, no filters) also no longer waits for the whole log to be
  sorted before showing its first page.

- The Diagnostics worker card no longer shows a worker an admin has switched
  off as "failing" on failures from before it was disabled: a skipped run ends
  the failure streak the same way a successful one does (as the pager already
  did), and the worker now reads "disabled" rather than ok or failing.

- Scheduled workers no longer jam when many fire at the same minute. Each
  dispatch used to pin one database connection for its run-lock and then wait
  for a second from the same small pool, so a top-of-the-hour batch could wedge
  every worker at once — the telemetry reader stopped, the "attribution has not
  landed data" banner went up, and nothing recovered until a restart. The lock
  now lives on its own connections, so a large batch simply queues and finishes.

- The Diagnostics network card stops reporting failures nobody can fix: it no
  longer probes the Log Analytics agent endpoint (we run no agent, and the
  private endpoint has no such address), and it only dials the Azure Monitor
  hosts the app actually calls — the rest share one private endpoint, so their
  DNS answer is the evidence and a dial only invented red rows. Those two rows
  were also paging the operator as criticals every 15 minutes.

- TokenScope no longer competes with other teams for the shared Azure Monitor
  private-DNS records: dev reads telemetry through corporate IT's private-link
  scope instead of running a rival one, removing the conflict that silently took
  the read path down for 28 hours in August. The Diagnostics network card also
  stops calling a zone "working" on evidence it does not have — it can prove a
  zone is linked, not that it points at our own endpoint, and it now says so,
  and it no longer reports all-clear when a record fails to resolve at all.

- The last slow read on the reports page is gone: the Top-drivers project
  breakdown (and the Business-Unit population count behind it) now reads the
  same continuously pre-aggregated table as the rest of the region figures
  instead of rescanning the whole usage history on every request.
- TokenScope now pages its operator when the service degrades, instead of
  waiting to be looked at: a watchdog checks every 15 minutes that telemetry
  can actually be read, that attribution is landing data, and that the
  background workers are running, and pushes criticals to the operator's
  phone and email on first detection — with Azure-side alerts that still fire
  when the app itself is down. The usage pages now say when the figures may
  be missing recent spend: the freshness dot no longer shows green on data it
  cannot vouch for, and a banner appears while attribution is stalled.
- The Diagnostics network card no longer paints the deliberately-unused Dev
  redis as a failure: it shows a neutral "not mapped / not implemented"
  state, stays out of the failure counts, and never enters the copy-paste IT
  report.
- API responses now tell you where their time went (a Server-Timing header
  your browser's network tab shows: database vs app vs cache), admins can
  see how long each background worker ran over the last day, page assets
  download compressed, and the reporting rollup does a fraction of its
  former background work.

- Region reports open much faster: their figures are now pre-aggregated
  continuously in the background instead of being recomputed from full history
  on every request, so a page shows up in the time it takes to read one small
  table.
- The usage page and the reports open noticeably faster: every request now
  makes far fewer database roundtrips, connections stay warm between clicks,
  and the activity list does far less work per page — it builds full rows for
  only the sessions the page shows instead of every session you have ever
  had.

## 2026-08-19 (snapshot 74cf5c7c)

- Copilot usage now counts the tokens spent in the Copilot app, not just the
  Copilot CLI, and reports them as their own surface rather than folding them
  into CLI totals.
- Your usage page now shows how your Copilot work splits between the CLI and the
  Copilot app, and says when IDE activity cannot be shown on the same measure.
- The Copilot engagement card shows its language mix again. It had been blank
  for everyone, because it was weighted on a figure GitHub does not send.

## 2026-08-18 (snapshot ecd23e5b)

- The open-source mirror now publishes the engineering wiki to its own GitHub
  Wiki tab, instead of leaving it empty while the same pages sat in the repo
  tree, and its test suite no longer fails on files the mirror deliberately
  withholds.

## 2026-08-18 (snapshot 1358d845)

- The published open-source snapshot no longer ships an agent configuration
  whose hook pointed at tooling that is not part of the public tree, so running
  a coding agent against a public clone no longer fails on its first command.

## 2026-08-18 (snapshot cbedba50)

- Opening Reporting no longer shows "You don't have access to any reports" to
  people who do have access, and the page loads in place of the long wait that
  used to precede it.

- Administrators can now see, on the Diagnostics page and in the boot log,
  exactly how much of the database's row-level security is actually in force —
  which connection the app is using, how many tables are enforced, and whether
  the deployment can create the restricted database account the enforcement
  needs. Read-only: it reports, and changes nothing.
- Copilot per-seat showback no longer deletes valid rows when GitHub returns a
  partial seat roster: a response that is short, malformed, or smaller than the
  count GitHub itself reports now skips the clean-up instead of treating the
  missing seats as removed.
- Re-pulling a Copilot bill for a month is now restricted to finance
  administrators. It was open to regional administrators, who could trigger it
  for any enterprise, not just their own region's.
- GitHub Copilot reporting now works for an enterprise that has moved from a
  personal access token to the GitHub App: per-seat Copilot showback populates
  again, and "Discover Copilot orgs" lists the enterprise's organisations
  instead of failing. Both used to call an endpoint only a token can read, so
  an App-mode enterprise saw no seats and no orgs to onboard.
- Reconciliation keeps going when one GitHub enterprise's credentials are not
  wired up: previously that single misconfiguration stopped the hourly run
  before it reached anybody else's data.
- Budgets can no longer be recorded against a scope the product does not
  recognise, and a per-developer cap can only sit on a project or business-unit
  budget.

## 2026-08-15 (snapshot cd9e2ff0)

- The published repository's own test suite and checks now pass on a fresh
  clone. Four of them read files that are internal-only and therefore absent
  here, so they failed on every published snapshot; they now skip where the
  source they check does not exist, and still fail wherever it does.

## 2026-08-15 (snapshot 8cafda19)

- Security hardening round 2: a manager can no longer reach another region's
  projects or write allocations against them; a deactivated teammate now loses
  their API tokens as well as their browser session; the worker kill-switch is
  restricted to org-wide admins, matching the door that runs those workers; a
  malicious repository can no longer steer the plugin into writing your
  credential where it can read it, nor redirect where your telemetry is sent,
  and it can no longer choose which `curl` or `sh` the credential-refresh helper
  runs; and the setup helper ignores attempts to point it at another server.
- Attribution now raises an admin alert when the telemetry joiner hits its
  per-run device cap, instead of silently attributing only the busiest devices.
- Global finance and Platform admin see the whole company's reports by their
  role again, with no grant needed (Region admins are unchanged — still their
  own region); and an admin can now revoke one person's report access
  entirely — the "administer, no data" case — without changing their role.

## 2026-08-12 (snapshot 3c430d2f)

- The project site's landing page shows the six product screenshots (they were
  README-only, and the site builds from the docs folder where they never
  appeared).

## 2026-08-11 (snapshot 71467f44)

- Reporting access is now a per-teammate grant: an admin can give any user
  operational (company-wide regions and Business Units) or finance reporting
  without making them a platform admin — and platform roles no longer imply
  report access. Grants are revocable, can expire, and are fully audited.
- Public snapshots now carry these release notes, and code PRs are gated on
  adding their synopsis line.
- The README shows the product: six screenshots captured from the synthetic
  demo estate, and the demo data now uses canonical fictitious client names
  (Northwind Bank, Woodgrove Bank, Contoso League) with realistic per-developer
  spend generated through the real ingestion pipeline.
