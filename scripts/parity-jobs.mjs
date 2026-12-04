export const DEFAULT_WIDTHS = [1120, 1600]

export const DEFAULT_STATES = ['mid', 'd1']

const DEVELOPER_SCOPES = new Set(['usage', 'projects', 'project', 'teammate'])

const PROTO_VIEWER = { usage: 'self', projects: 'self', project: 'cou', teammate: 'cou' }

export function dayOnePin(today) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) throw new Error(`today must be YYYY-MM-DD: ${today}`)
  return `${today.slice(0, 7)}-01T09:00:00.000Z`
}

function withParams(url, params) {
  const entries = Object.entries(params).filter(([, v]) => v != null && v !== '')
  if (entries.length === 0) return url
  const [base, hash = ''] = url.split('#')
  const sep = base.includes('?') ? '&' : '?'
  const qs = entries.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')
  return `${base}${sep}${qs}${hash ? `#${hash}` : ''}`
}

function appPath(scope, o) {
  switch (scope) {
    case 'region':
      return '/reporting'
    case 'cost-centres':
      return '/reporting?scope=cost-centre'
    case 'finance':
      return '/reporting?scope=finance'
    case 'usage':
      return '/usage'
    case 'projects':
      return '/projects'
    case 'project':
      return `/projects/${encodeURIComponent(o.projectCode)}`
    case 'teammate':
      return o.teammateId
        ? `/reporting/teammate/${o.teammateId}?src=${encodeURIComponent(o.drillSrc)}`
        : null
    default:
      return null
  }
}

export function buildJobs(o) {
  const widths = o.widths ?? DEFAULT_WIDTHS
  const states = o.states ?? DEFAULT_STATES
  const scopes = o.scopes ?? []
  const drillSrc = o.drillSrc ?? 'across'
  const projectCode = o.projectCode ?? 'tokenscope-public'
  const wantDevPages = scopes.some((s) => DEVELOPER_SCOPES.has(s))

  const jobs = []
  const push = (name, url, width, state, settle) =>
    jobs.push({ name, url, width, state, settle, file: `${name}-${width}-${state}.png` })

  for (const width of widths) {
    push('proto-full', `${o.protoBase}/prototype.html`, width, 'static', true)
  }
  if (wantDevPages) {
    for (const width of widths) {
      push('proto-devpages', `${o.proto2Base}/prototype.html`, width, 'static', true)
    }
  }

  for (const state of states) {
    const clock = state === 'd1' ? dayOnePin(o.today) : (o.clockMid ?? null)

    for (const width of widths) {
      if (wantDevPages) {
        const p2 = `${o.proto2Base}/prototype.html`
        for (const scope of scopes) {
          if (!DEVELOPER_SCOPES.has(scope)) continue
          const viewer = o.protoViewer ?? PROTO_VIEWER[scope]
          push(
            `proto-devpages-${scope}`,
            `${p2}?a=${scope}-${state}#p=${scope}&v=${viewer}&st=${state}`,
            width,
            state,
            true,
          )
        }
      }

      for (const scope of scopes) {
        const path = appPath(scope, { projectCode, teammateId: o.teammateId, drillSrc })
        if (path == null) {
          jobs.push({
            name: `app-${scope}`,
            url: null,
            width,
            state,
            settle: false,
            file: `app-${scope}-${width}-${state}.png`,
            skipped:
              scope === 'teammate'
                ? 'needs PARITY_TEAMMATE=<seeded teammate uuid>'
                : `unknown scope: ${scope}`,
          })
          continue
        }
        push(`app-${scope}`, withParams(`${o.appBase}${path}`, { clock }), width, state, true)
      }
    }
  }
  return jobs
}
