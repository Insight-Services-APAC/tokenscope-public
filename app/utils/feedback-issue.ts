import { FEEDBACK_ISSUE_URL_MAX } from '#shared/schemas/feedback'

export interface IssueHandover {
  url: string
  copy: string | null
}

// why(invariant): GitHub may refuse a long address, so past the limit the text goes by the clipboard and the address keeps the title only.
export function issueHandover(repository: string, title: string, body: string): IssueHandover {
  const base = `${repository}/issues/new?title=${encodeURIComponent(title)}`
  const full = `${base}&body=${encodeURIComponent(body)}`
  return full.length > FEEDBACK_ISSUE_URL_MAX ? { url: base, copy: body } : { url: full, copy: null }
}
