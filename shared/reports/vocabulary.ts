export const BUDGET_LABEL = 'Budget'

export const BUDGET_LABEL_PLURAL = `${BUDGET_LABEL}s`

export const UNALLOCATED_BUDGET_LABEL = `Not yet attributed to a ${BUDGET_LABEL.toLowerCase()}`

export const UNALLOCATED_BUDGET_KEY = '__unallocated_budget'

export const BU_LABEL = 'Business Unit'

export const BU_LABEL_PLURAL = `${BU_LABEL}s`

export const BU_LABEL_LOWER = BU_LABEL.toLowerCase()

export const BU_LABEL_LOWER_PLURAL = BU_LABEL_PLURAL.toLowerCase()

export const NO_PROJECT_ROW_KEY = '__no_project'
export const NO_PROJECT_ROW_LABEL = 'Not on a project'
export const NO_PROJECT_ROW_NOTE = 'Chat and agent usage that cannot be put on a project'

export const NOT_BROKEN_DOWN_ROW_KEY = '__not_broken_down'
export const NOT_BROKEN_DOWN_ROW_LABEL = 'Not broken down yet'

export const OWN_NO_PROJECT_LABEL = NO_PROJECT_ROW_LABEL
export const OWN_NO_PROJECT_NOTE = 'Your own answer. It overrides your default project and any assignment.'

export const ASSIGNED_TAG_GROUP_LABEL = 'Through an assignment'
export const ASSIGNED_TAG_NOTE =
  'You are not a member of this budget: an assignment lets you tag this usage to it. Your own tag overrides your default project and any assignment.'
export const ASSIGNED_TAG_NOTE_BULK =
  'You are not a member of this budget: an assignment lets you tag usage to it on the days and tools it covers you. If any selected item has usage outside them, nothing is changed.'
export const ASSIGNED_TAG_FAILED_NOTE = "Couldn't load the budgets your assignments offer."

export function driverCsvLabel(row: { label: string; note?: string }): string {
  if (!row.note) return row.label
  return `${row.label} (${row.note.charAt(0).toLowerCase()}${row.note.slice(1)})`
}

export function notBrokenDownNote(people: number): string {
  return people === 1
    ? 'From 1 person who has not signed in'
    : `From ${people.toLocaleString('en-GB')} people who have not signed in`
}
