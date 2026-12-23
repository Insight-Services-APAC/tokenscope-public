import type { WorklistDay, WorklistM365Session, WorklistSession } from '#shared/schemas/worklist'
import type { TagTarget } from '../home/TagSessionDialog.vue'

export function sessionTarget(s: WorklistSession): TagTarget {
  return {
    session_id: s.session_id,
    instance_id: s.instance_id,
    device_name: s.device_name,
    tool: s.tool,
    cost_usd: s.cost_usd,
    price_incomplete: s.price_incomplete,
    tokens: s.tokens,
    first_event: s.session_first,
    last_event: s.session_last,
    project_id: null,
    activity: s.activity,
    by_model: s.by_model,
  }
}

export function m365Target(m: WorklistM365Session): TagTarget {
  return {
    session_id: m.id,
    instance_id: null,
    tool: m.tool,
    cost_usd: m.cost_usd,
    ...(m.dollars_incomplete ? { price_incomplete: true as const } : {}),
    tokens: null,
    ...(m.first_at ? { first_event: m.first_at } : {}),
    last_event: m.last_at ?? m.first_at ?? m.day,
    project_id: null,
    activity: null,
    assign_url: m.assign_url,
    subject_kind: 'session',
    subject_label: m.day,
    credits: m.credits,
  }
}

export function dayTarget(u: WorklistDay): TagTarget {
  return {
    session_id: u.id,
    instance_id: null,
    tool: u.tool,
    cost_usd: u.cost_usd,
    ...(u.dollars_incomplete && u.openai_credits === undefined ? { price_incomplete: true as const } : {}),
    tokens: u.tokens,
    last_event: u.day,
    project_id: null,
    activity: null,
    assign_url: `/api/v1/me/unaccounted/${u.id}/assign`,
    subject_kind: 'day',
    subject_label: u.day,
    openai_credits: u.openai_credits,
  }
}

export function bulkTarget(sel: { sessions: string[]; unaccounted: string[]; m365_sessions: string[]; cost_usd: number; price_incomplete?: true; openai_credits?: number }): TagTarget {
  return {
    session_id: '',
    instance_id: null,
    tool: 'claude-code',
    cost_usd: sel.cost_usd,
    price_incomplete: sel.price_incomplete,
    openai_credits: sel.openai_credits,
    tokens: 0,
    last_event: '',
    project_id: null,
    activity: null,
    subject_kind: 'bulk',
    bulk: {
      sessions: sel.sessions,
      unaccounted: sel.unaccounted,
      ...(sel.m365_sessions.length ? { m365_sessions: sel.m365_sessions } : {}),
    },
  }
}
