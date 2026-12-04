---
description: Connect GitHub Copilot CLI to TokenScope and provision emitting (one OAuth consent authenticates + provisions; the durable secret is redeemed locally, never via chat)
---
<!-- generated from docs/skills/tokenscope/tokenscope-setup.md: edit that file, then run npm run sync:skill-prompts -->

# tokenscope-setup — Connect & Provision Emitting (Copilot CLI)

Connect GitHub Copilot CLI to TokenScope and turn on token attribution for this device.
One OAuth consent both **authenticates** you (so the read/tag tools work) and
**provisions emitting** (so your sessions attribute spend). The durable emit
credential never passes through this conversation — a local helper redeems it
process-to-process.

## When to Use

- First time using Copilot CLI with TokenScope on this device.
- Your sessions stopped emitting and you want to re-provision.
- After re-installing the plugin or moving to a new host.

## Workflow

### 1. Ensure the MCP connection is authenticated

The TokenScope MCP server is a remote HTTP server registered by the plugin's
`.mcp.json`.

Call the `my_usage` tool. If it returns data (or an empty-but-valid usage
summary), auth is good. If it reports "Not authenticated", let the client
complete the browser OAuth consent and retry.

### 2. Read any existing device id (idempotency — SAME ENVIRONMENT **AND SAME TOOL** ONLY)

Get this host's current `tokenscope.instance_id` if it has one, so re-running
against the **same deployment** rotates the existing credential instead of minting
a new one. The device-identity helper prints only non-secret fields.

```bash
sh -c 's=$(ls -d "$HOME"/.copilot/installed-plugins/*/tokenscope-copilot/scripts/device-id.mjs 2>/dev/null | grep -v "/installed-plugins/_direct/" | sort -V | tail -n1); [ -n "$s" ] || s=$(for d in "$HOME"/.copilot/installed-plugins/_direct/*/; do [ -f "${d}scripts/device-id.mjs" ] && node -e "try{process.exit(JSON.parse(require(\"fs\").readFileSync(process.argv[1],\"utf8\")).name===\"tokenscope\"?0:1)}catch(e){process.exit(1)}" "${d}plugin.json" 2>/dev/null && echo "${d}scripts/device-id.mjs"; done | sort -V | tail -n1);
  [ -n "$s" ] || { echo "device-id.mjs not found — is the tokenscope plugin installed?" >&2; exit 1; }
  exec node "$s" --tool copilot-cli'
```

It prints `{"enrolled":…,"tool":…,"instance_id":…,"bearer_host":…,"reason":…}`
and nothing else. Use `instance_id` only when `enrolled` is `true`; anything else
(including `enrolled: false`) → treat this as a fresh device and omit the id.

> **Never go looking for the id yourself.** The device store that carries it also
> carries this device's **durable emit credential** as a neighbouring key, so
> opening it copies a long-lived secret into this conversation. The helper reads
> the store out-of-process and prints only the non-secret fields — use it, and
> only it. That includes the other tool's settings file, a `last-landed.json` and
> any status or health cache.
>
> **Ask it for the tool you are provisioning.** Instances are per-**HOST** but
> bound to ONE emit tool, and the helper reads only the store belonging to
> `--tool`, so it never hands you the other tool's id on a host running both. When
> that store holds no instance, or one bound to another tool, it reports
> `enrolled: false` (`reason: "no-enrolment"` / `"tool-mismatch"`) instead of an id
> you would misuse. That matters because a cross-tool re-provision revokes the other
> tool's credential and **breaks its emitting**, silently. The server refuses it
> with HTTP 409 before any rotation, but pass the right id, or none.
>
> **`--tool copilot-cli` is required**: omitted, the helper reads the Claude Code
> store. If Copilot has never been set up here it reports `enrolled: false`, so omit
> `instance_id` and mint a fresh one.

**Re-provisioning against a DIFFERENT deployment? Do NOT reuse the old id.** When
you are moving this device from one TokenScope deployment to another (for example
from a sandbox to production), **omit** the existing `instance_id` so a fresh
instance is minted under the new deployment — passing the old id would try to
rotate an instance that belongs to the _other_ deployment. To tell, compare the
**`bearer_host`** the helper printed with the host of the TokenScope MCP server
this session is connected to. If the hosts differ, omit the old id. (The local
redeem helper also detects the change from the bearer host and replaces the old
environment's credentials and endpoints, so they are not left at rest.)

### 3. Provision emitting

Call the `provision_emit` tool, passing the existing `instance_id` from step 2
**only for a same-environment re-run** (omit it for a fresh device _or_ a
cross-environment move — see step 2).
Also pass `tool: "copilot-cli"`: it is **required**, so the server returns the
Copilot bundle and not the Claude one (the default).
It does **not** return the durable emit secret. It returns a short-TTL (~5 minute)
one-time **handoff code**, a per-instance **redeem URL**, and a `redeem_command`.

### 4. Redeem locally (process → process, NOT through this chat)

Run the local redeem helper, passing **only the handoff code** `provision_emit`
returned. Never call the redeem URL yourself (no POST, curl or fetch): its response
is the durable credential, and it would land in this chat.

Run the `redeem_command` exactly as `provision_emit` returned it: it locates the
script itself. To run it by hand, use this locator and do not guess the path (the
marketplace segment varies, so it is globbed; the plugin segment is the literal
`tokenscope-copilot`, so it is not). The code goes through `--handoff-code` because
it may begin with `-`:

```bash
sh -c 's=$(ls -d "$HOME"/.copilot/installed-plugins/*/tokenscope-copilot/scripts/copilot-redeem.mjs 2>/dev/null | grep -v "/installed-plugins/_direct/" | sort -V | tail -n1); [ -n "$s" ] || s=$(for d in "$HOME"/.copilot/installed-plugins/_direct/*/; do [ -f "${d}scripts/copilot-redeem.mjs" ] && node -e "try{process.exit(JSON.parse(require(\"fs\").readFileSync(process.argv[1],\"utf8\")).name===\"tokenscope\"?0:1)}catch(e){process.exit(1)}" "${d}plugin.json" 2>/dev/null && echo "${d}scripts/copilot-redeem.mjs"; done | sort -V | tail -n1);
  [ -n "$s" ] || { echo "copilot-redeem.mjs not found — is the tokenscope plugin installed?" >&2; exit 1; }
  exec node "$s" --handoff-code "$1"' tokenscope-redeem '<handoff_code>'
```

A relative `redeem_url` is normal. The helper resolves the server host itself, from
the MCP server registered in this client's config, then the other client's, then
the packaged default; do not supply one. If resolution fails, register the
TokenScope MCP server in `~/.copilot/mcp-config.json` (a file the user edits,
outside this chat) and re-run.

The helper redeems the handoff code and:

1. Writes this device's credential store (rotating the credential and endpoint
   fields in place on a same-environment re-run, writing a clean config on a
   cross-environment move).
2. Turns on Copilot's extensions feature (`enabledFeatureFlags.EXTENSIONS` in
   Copilot's `settings.json`, with `extensions.mode: load_only` unless the user chose
   a mode; the helper prints the mode in effect), so the plugin's usage extension
   captures each model call's usage. Tell the user, in these words or close to them:
   "Setup turned on Copilot extensions so TokenScope can see your usage. This also
   lets a repository you trust in Copilot run its own extensions, the same way it
   can already run its hooks."
3. Removes the `# >>> TokenScope >>>` block an earlier setup wrote into your shell
   rc, and the old forwarder's files from your projects.

**Do not** ask for, print, or store the durable credential in this conversation,
and do not read the settings back to check it.

### 5. Confirm

Call `my_usage` again to confirm the MCP connection still answers, then tell the
user, in these words or close to them (one short line each):

- **You're signed in** to TokenScope.
- **Tracking is on** for this computer. If the helper said it could not update
  Copilot's settings, say that instead and relay its one-line instruction.
- **Restart Copilot:** "Quit `copilot` and start it again. The next session is the
  first one that sends usage."
- **Check it works:** "After a few minutes of using Copilot, type `/` and run the
  TokenScope **status** skill. Green means you're done. Your usage shows in
  TokenScope about 5 minutes after you use Copilot."
- **Next:** "To bill a repo to a project, run the `project` skill in that repo.
  Usage anywhere else shows as untagged until you tag it."

Background for you (do not recite it; use it to answer questions):

- Telemetry config is read when a session starts, which is why the restart is
  needed.
- **`my_usage` confirms the sign-in, not sending.** It does not exercise the
  device-bound emit credential, and no client-side check proves a record landed:
  ingest is minutes downstream. Never present a clean setup as "telemetry arrived";
  landing is confirmed by `my_usage` (or the dashboard) after a few minutes of real
  usage.
- The `project` skill writes a `.tokenscope` file so the repo's sessions attribute
  to a budget instead of landing untagged.
- The `status` skill's `emission_healthy` and `usage_capture` say whether usage is
  captured: `enabled: false` means Copilot extensions are off, and only sessions
  from a terminal that still exports the old `COPILOT_OTEL_FILE_EXPORTER_PATH` are
  captured (by the legacy forwarder). The fix is to re-run setup.

## Troubleshooting

| Problem | Solution |
| --- | --- |
| `my_usage` says "Not authenticated" | Let the MCP client finish the browser OAuth consent, then retry. |
| `provision_emit` handoff expired before redeem | Handoff codes are ~5 min single-use — re-run `provision_emit` for a fresh one. |
| Redeem helper reports a network error (not a 401) | The local helper couldn't reach the server; check connectivity and the TokenScope server registered in your client config. |
| Sessions not appearing in TokenScope | Run the `status` skill. `usage_capture.enabled: false`: re-run setup (it enables Copilot extensions or says exactly what to change by hand), then restart copilot. `usage_capture.drift` set: Copilot's own totals and the recorded calls disagree, so report it. `usage_capture.backlog` over 24h old: records are not reaching the ingest endpoint (network); `usage_capture.backlog.error`: the spool directory cannot be read (check its permissions). |
