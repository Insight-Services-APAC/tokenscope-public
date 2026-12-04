
export interface LaneDef {
  readonly id: string
  readonly label: string
  readonly tools: readonly string[]
}

export interface ProviderSurfaceAdapter {
  readonly provider: string
  readonly lanes: readonly LaneDef[]
}

export type AdapterLaneId<A extends ProviderSurfaceAdapter> = A['lanes'][number]['id']

export interface LaneRegistry<L extends string = string> {
  readonly laneIds: readonly L[]
  readonly labels: Readonly<Record<L, string>>
  readonly toolToLane: Readonly<Record<string, L>>
  readonly laneProvider: Readonly<Record<L, string>>
  readonly lanedTools: readonly string[]
}

const registryError = (message: string): Error =>
  Object.assign(new Error(`lane registry: ${message}`), { code: 'LANE_REGISTRY_INVALID' })

export function buildLaneRegistry<const A extends readonly ProviderSurfaceAdapter[]>(
  adapters: A,
): LaneRegistry<AdapterLaneId<A[number]>> {
  type L = AdapterLaneId<A[number]>
  const laneIds: L[] = []
  const labels: Record<string, string> = {}
  const toolToLane: Record<string, L> = {}
  const laneProvider: Record<string, string> = {}
  const toolLane: Record<string, string> = {}
  for (const adapter of adapters) {
    for (const lane of adapter.lanes) {
      const id = lane.id as L
      if (laneProvider[id] !== undefined) {
        throw registryError(
          `lane id '${id}' declared by both '${laneProvider[id]}' and '${adapter.provider}'`,
        )
      }
      laneProvider[id] = adapter.provider
      laneIds.push(id)
      labels[id] = lane.label
      for (const tool of lane.tools) {
        if (toolLane[tool] !== undefined) {
          throw registryError(`tool '${tool}' claimed by both lane '${toolLane[tool]}' and lane '${id}'`)
        }
        toolLane[tool] = id
        toolToLane[tool] = id
      }
    }
  }
  return {
    laneIds,
    labels: labels as Record<L, string>,
    toolToLane,
    laneProvider: laneProvider as Record<L, string>,
    lanedTools: Object.keys(toolToLane),
  }
}
