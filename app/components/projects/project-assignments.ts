export interface ProjectAssignmentLine {
  id: string
  status: string
  changeOf: string | null
  pct: number
  units: string[]
  namedCount: number
  coveredCount: number
  fromDay: string
  toDay: string | null
  tools: string[] | null
}

export interface ProjectAssignmentsResp {
  projectId?: string
  lines: ProjectAssignmentLine[]
  more?: boolean
  canAssign: boolean
  runsProject: boolean
  projectEnded: boolean
}
