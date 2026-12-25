# Synthetic OpenAI workspace API

The local shim models two Enterprise workspaces using the published [OpenAI Admin
OpenAPI specification](https://admin.openai.com/public/admin/api-reference/openapi.json)
(version 2.5.51) and [Unified Daily Usage migration guide](https://learn.chatgpt.com/docs/enterprise/analytics-api-migration).
It handles the base Daily Usage report and active workspace member list. Usage
filters, plugin, skill and tool expansions, Codex turn feeds, Business plans and
write operations are outside the fixture's coverage.

Run the HTTP acceptance test from the repository root with Node.js 26.

```bash
node --test tools/synthetic-openai-api/contract.test.js
```

The command serves on ephemeral loopback ports with generated credentials and
checks both Enterprise plans over HTTP. The standalone service entry point
(`node tools/synthetic-openai-api/server.js`) stopped with
`MODULE_NOT_FOUND` before the shim was added.

## Run with the dev stack

Set `OPENAI_SHIM_ADMIN_KEY` in your local shell or `.env` to a generated
synthetic value, then run `npm run dev:stack`. The shim listens at
`http://127.0.0.1:8091` unless you set `TS_OPENAI_PORT`. You can also start the
standalone service using the entry point above, which defaults to port 8080.
Send the synthetic value as an Authorization Bearer token. Leave it unset if
you only need the health endpoint at `/`. The optional
`OPENAI_SHIM_MEMBER_KEY` and `OPENAI_SHIM_USAGE_KEY` simulate credentials with
one read scope each. Use a distinct synthetic value for each configured key.

| Workspace ID                           | Billing fixture    |
| -------------------------------------- | ------------------ |
| `9a1e0000-0000-4000-8000-000000000001` | Enterprise credits |
| `9a1e0000-0000-4000-8000-000000000002` | Enterprise USD     |

Get usage from `/v1/analytics/workspaces/{workspace_id}/usage` with
`start_time` and `end_time` as UTC Unix seconds. The bounds are inclusive and
exclusive, respectively. Set `limit=1` to exercise pagination. Follow
`next_page` as `page` with the same query until `has_more` is false. Set
`group=workspace` to see the aggregate, which includes a departed user's
usage. The real API requires the scope `enterprise.analytics.usage.read`.

Get active members from `/v1/manage/workspaces/{workspace_id}/users`.
Follow `last_id` as `after` while `has_more` is true, or use `email` alone
for exact lookup. The real API requires `chatgpt.enterprise.user.read`.

## Fixture scenarios

The first fixture day defaults to two UTC days before service startup. Set
`OPENAI_SHIM_FIRST_DAY=YYYY-MM-DD` for repeatable calendar dates. That day
contains mixed ChatGPT and Codex activity for `enrolled@example.test`, Codex
activity for `unenrolled@example.test`, a member with a stable ID and no email,
and an aggregate-only departed user. The second day has reported zero usage.
Later days have no rows. Credits and native USD are separate. Optional
estimates, cost, models and eligible token counters can be omitted, and
unavailable amounts can be null.

For the later reconciliation fixture, match the first two emails in the local
directory and emit local telemetry independently for the enrolled teammate.
For example, the USD workspace's first-day Codex CLI row has 1,200 uncached
input, 300 cached input and 450 output tokens. Emitting 600, 150 and 225
respectively exercises 50% token coverage if the workspace and comparison grain
are established. The shim provides the provider data. It does not emit OTel or
create TokenScope facts or assignments.

Restart with the same first day and `OPENAI_SHIM_REVISION=corrected` to return
higher native amounts under the same user and day keys. Set
`OPENAI_SHIM_USAGE_FAILURE=rate-limit-once` to get a 429 with
`Retry-After` on the first authorized usage request for each workspace, or
`continuation` to simulate an upstream 500 after a successful first page.
These switches control fixtures locally. The route paths, query parameters,
success response shapes, scope names and failure status meanings come from the
published API. Synthetic error bodies and continuation token encodings are
local examples.
