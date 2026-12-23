import { sql, type SQL } from 'drizzle-orm'
import { buildLaneRegistry, type AdapterLaneId } from './lanes'
import { claudeSurfaceAdapter, CLAUDE_CODE_TOOL } from './surface'
import { githubSurfaceAdapter, COPILOT_CLI_TOOL, COPILOT_AGENT_TOOL } from './github-surface'
import { microsoftSurfaceAdapter, M365_COPILOT_TOOL } from './microsoft-surface'

import { openaiSurfaceAdapter, CODEX_TOOL, OPENAI_BILL_PRODUCTS, OPENAI_LANE } from './openai-surface'

const REGISTRY = buildLaneRegistry([claudeSurfaceAdapter, githubSurfaceAdapter, microsoftSurfaceAdapter, openaiSurfaceAdapter])

export type Vendor =
  | AdapterLaneId<typeof claudeSurfaceAdapter>
  | AdapterLaneId<typeof githubSurfaceAdapter>
  | AdapterLaneId<typeof microsoftSurfaceAdapter>
  | AdapterLaneId<typeof openaiSurfaceAdapter>
  | 'other'

export const VENDOR_LANES: readonly Vendor[] = [...REGISTRY.laneIds, 'other']

export function vendorProvider(lane: Vendor): string | null {
  return lane === 'other' ? null : (REGISTRY.laneProvider[lane] ?? null)
}

export const VENDOR_LABELS: Readonly<Record<Vendor, string>> = {
  ...REGISTRY.labels,
  other: 'Other',
}

export const SECTION_A_USAGE_TOOLS = [
  CLAUDE_CODE_TOOL,
  COPILOT_CLI_TOOL,
  COPILOT_AGENT_TOOL,
  M365_COPILOT_TOOL,
  CODEX_TOOL,
] as const

const TOOL_TO_LANE: Readonly<Record<string, Vendor>> = REGISTRY.toolToLane
const LANED_TOOLS: readonly string[] = REGISTRY.lanedTools

export function toolToVendor(tool: string | null): Vendor {
  return (tool && TOOL_TO_LANE[tool]) || 'other'
}

const LANE_SELF: Readonly<Record<string, Vendor>> = Object.fromEntries(
  VENDOR_LANES.map((lane) => [lane, lane]),
)

// why(invariant): OpenAI's bill has products no usage carries, so they join the lane only when a charge is read, never in the usage lane SQL.
const BILL_ONLY_LANE: Readonly<Record<string, Vendor>> = Object.fromEntries(OPENAI_BILL_PRODUCTS.map((p) => [p, OPENAI_LANE]))

export function chargeToVendor(value: string | null): Vendor {
  return (value && (LANE_SELF[value] ?? TOOL_TO_LANE[value] ?? BILL_ONLY_LANE[value])) || 'other'
}

export function laneListSql(lanes: readonly string[]): SQL {
  return sql.join(
    lanes.map((l) => sql`${l}`),
    sql.raw(', '),
  )
}

// why(security): costCol is interpolated into SQL, so callers pass a code constant, never user input.
export function vendorCostSql(costCol = 'ar.cost_usd'): Record<Vendor, SQL> {
  const qualifier = costCol.includes('.') ? costCol.slice(0, costCol.lastIndexOf('.') + 1) : ''
  const cost = sql.raw(costCol)
  const tool = sql.raw(`${qualifier}tool`)
  const toolsByLane = new Map<Vendor, string[]>()
  for (const [toolId, lane] of Object.entries(TOOL_TO_LANE)) {
    const bucket = toolsByLane.get(lane)
    if (bucket) bucket.push(toolId)
    else toolsByLane.set(lane, [toolId])
  }
  const lanes = Object.fromEntries(
    [...toolsByLane].map(([lane, tools]) => [
      lane,
      sql`COALESCE(SUM(${cost}) FILTER (WHERE ${
        tools.length === 1
          ? sql`${tool} = ${tools[0]!}`
          : sql`${tool} IN (${sql.join(
              tools.map((t) => sql`${t}`),
              sql.raw(', '),
            )})`
      }), 0)`,
    ]),
  ) as Record<Vendor, SQL>
  const lanedList = sql.join(
    LANED_TOOLS.map((t) => sql`${t}`),
    sql.raw(', '),
  )
  lanes.other = sql`COALESCE(SUM(${cost}) FILTER (WHERE ${tool} NOT IN (${lanedList}) OR ${tool} IS NULL), 0)`
  for (const lane of VENDOR_LANES) {
    if (!(lane in lanes)) lanes[lane] = sql`0`
  }
  return lanes
}
