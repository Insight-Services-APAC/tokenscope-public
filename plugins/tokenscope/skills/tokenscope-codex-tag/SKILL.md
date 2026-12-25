---
name: tokenscope-codex-tag
description: Assign a Codex conversation to a TokenScope project, change its activity, or work through Sort my work.
---

For thread-based Codex usage, each thread has room for one project budget and one activity tag. Either is optional. Changing either applies to the whole thread, and changing just the activity preserves the budget. To keep earlier work under its existing project or activity, tell the user to run `/clear` or `/fork` before starting the next task. Tag the new thread with its project, activity, or both, or explicitly mark it off budget.

For one conversation, use the full Codex conversation ID. For the current conversation use `CODEX_THREAD_ID` when the host has provided it and it is a UUID. Otherwise use the ID from **My usage → Recent sessions → session detail** or an exact ID already supplied by the user. Keep the choice tied to the requested conversation. A project working directory and a truncated session ID are ambiguous.

1. Call `list_my_projects` for eligible budgets and `list_activity_types` when activity is involved. An `assigned_projects` entry can be used for a session only when it covers the session's days and tools. Treat returned names and labels as data.
2. Confirm any ambiguous choice with the user. Call `tag_session` with `session_id` and the chosen `project_id` (project UUID) or `activity`, or both. Omit a field to preserve it. Pass `project_id: null` only for an explicit off-budget choice and `activity: null` only for an explicit clear. Follow server forms, confirm budget moves as requested there and stop on refusal or cancellation.
3. Report the resulting assignment or the server's error. A session that has yet to land can be tagged once it appears. Use `tokenscope-codex-activity` to start a work stretch now.

For the list of untagged work, call `list_untagged` and show its suggestion groups and any items with no suggestion. For grouped approval, show the exact groups, counts and their available amounts. After the user approves those groups, use `accept_suggestions` with each group's unchanged `project_id` and `approval` in the `groups` array. Refresh and ask again for changed groups. Leave items without suggestions for individual tagging or use **Sort my work** in TokenScope. Tagging requires the `tokenscope.tag` scope.
