import type { ProviderSurfaceAdapter } from './lanes'

export const COPILOT_CLI_TOOL = 'copilot-cli'
export const COPILOT_AGENT_TOOL = 'copilot-agent'

// why(provider): the wire splits App from CLI for tokens but not money, so copilot-app rides the copilot lane.
export const COPILOT_APP_TOOL = 'copilot-app'

// why(provider): these tools reach the reconciliation one row per person, day and surface, and a person's default Copilot project places those rows and nothing else.
export const COPILOT_SURFACE_VIEW_TOOLS: readonly string[] = [COPILOT_CLI_TOOL, COPILOT_AGENT_TOOL]

export const COPILOT_LICENSE_LANE = 'copilot-license'
export const COPILOT_USAGE_LANE = 'copilot-usage'
export const COPILOT_UNCLASSIFIED_LANE = 'copilot-unclassified'

export const GITHUB_ALL_CHARGEBACK_LANES = [
  COPILOT_LICENSE_LANE,
  COPILOT_USAGE_LANE,
  COPILOT_UNCLASSIFIED_LANE,
] as const

export type GithubChargebackLane = (typeof GITHUB_ALL_CHARGEBACK_LANES)[number]

export const GITHUB_CHARGEABLE_LANES = [COPILOT_LICENSE_LANE, COPILOT_USAGE_LANE] as const

export const githubSurfaceAdapter = {
  provider: 'github',
  lanes: [
    { id: 'copilot', label: 'Copilot', tools: [COPILOT_CLI_TOOL, COPILOT_APP_TOOL] },
    { id: 'copilot-agent', label: 'Copilot Coding Agent', tools: [COPILOT_AGENT_TOOL] },
    { id: COPILOT_LICENSE_LANE, label: 'Copilot License', tools: [] },
    { id: COPILOT_USAGE_LANE, label: 'Copilot Usage', tools: [] },
    { id: COPILOT_UNCLASSIFIED_LANE, label: 'Copilot (unclassified)', tools: [] },
  ],
} as const satisfies ProviderSurfaceAdapter

export const GITHUB_USAGE_TOOLS: readonly string[] = githubSurfaceAdapter.lanes.flatMap((l) => [
  ...l.tools,
])

export const GITHUB_USAGE_VIEW_TOOLS: readonly string[] = GITHUB_USAGE_TOOLS.filter(
  (t) => t !== COPILOT_APP_TOOL,
)

export const GITHUB_LANES: readonly string[] = githubSurfaceAdapter.lanes.map((l) => l.id)

export const GITHUB_FIREWALL_EXCLUSIONS: readonly string[] = [
  ...new Set<string>([...GITHUB_LANES, ...GITHUB_USAGE_TOOLS]),
]

export const GITHUB_USAGE_LANE_IDS: readonly string[] = githubSurfaceAdapter.lanes
  .filter((l) => l.tools.length > 0)
  .map((l) => l.id)
