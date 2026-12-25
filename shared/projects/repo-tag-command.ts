// why(invariant): the plugin's `project` MCP prompt takes no argument: it lists the person's projects and writes the `.tokenscope` file for the one they pick. Account's "Tag a repo's project" shows the same command.
export const REPO_TAG_COMMAND = '/plugin:tokenscope:tokenscope:project'
// why(invariant): codex-plugin/skills/tokenscope-codex-project writes the same `.tokenscope` file; Codex invokes a skill by `$name`.
export const CODEX_REPO_TAG_COMMAND = '$tokenscope-codex-project'
// why(invariant): plugin/commands/activity.md takes the kind of work, then an optional work item.
export const ACTIVITY_TAG_EXAMPLE = '/tokenscope:activity development PROJ-42'
