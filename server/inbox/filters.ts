import { sql, type SQL } from 'drizzle-orm'
import {
  KNOWN_INBOX_CATEGORIES,
  categoriesInGroup,
  type InboxCategoryGroup,
} from '../../shared/inbox/categories'

export type InboxAckStateFilter =
  | 'unread' | 'read' | 'acknowledged' | 'dismissed' | 'resolved' | 'open' | 'closed'

export interface InboxFilters {
  ack_state?: InboxAckStateFilter
  category?: string
  group?: InboxCategoryGroup
  severity?: string
}

export function ackStateSql(state: InboxAckStateFilter | undefined): SQL {
  if (state === 'open') return sql`i.ack_state IN ('unread', 'read', 'acknowledged')`
  if (state === 'closed') return sql`i.ack_state IN ('dismissed', 'resolved')`
  if (state) return sql`i.ack_state = ${state}`
  return sql`TRUE`
}

export function kindFiltersSql(f: Pick<InboxFilters, 'category' | 'group' | 'severity'>): SQL {
  const categoryFilter = f.category ? sql`AND i.category = ${f.category}` : sql``
  const inList = (cats: readonly string[]) => sql.join(cats.map((c) => sql`${c}`), sql`, `)
  const groupFilter = !f.group
    ? sql``
    : f.group === 'other'
      ? sql`AND (i.category IN (${inList(categoriesInGroup('other'))}) OR i.category NOT IN (${inList(KNOWN_INBOX_CATEGORIES)}))`
      : sql`AND i.category IN (${inList(categoriesInGroup(f.group))})`
  const severityFilter = f.severity ? sql`AND i.severity = ${f.severity}` : sql``
  // why(rbac): the alert reaches managers only and its audience is written when the worker runs, so the read asks again; an item may list several projects (no single related project), so it stays while any of its lines is a project the reader still manages.
  const stillManages = sql`AND (i.category <> 'budget-ending' OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(COALESCE(i.body->'lines', '[]'::jsonb)) l
      JOIN project_assignment pa ON pa.project_id = (l->'facts'->>'projectId')::uuid
     WHERE pa.teammate_id = i.recipient_teammate_id
       AND pa.role = 'manager' AND pa.effective @> now()))`
  return sql`${categoryFilter} ${groupFilter} ${severityFilter} ${stillManages}`
}

const CURSOR_RE =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/

export interface InboxCursor { createdAt: string; id: string }

export function parseInboxCursor(raw: string): InboxCursor | null {
  const m = CURSOR_RE.exec(raw)
  if (!m) return null
  const d = new Date(m[1]!)
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 19) !== m[1]!.slice(0, 19)) return null
  return { createdAt: m[1]!, id: m[2]! }
}

export const CURSOR_SELECT_SQL = sql`to_char(i.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || '_' || i.id::text`

export function cursorSql(c: InboxCursor | null): SQL {
  return c ? sql`AND (i.created_at, i.id) < (${c.createdAt}::timestamptz, ${c.id}::uuid)` : sql``
}
