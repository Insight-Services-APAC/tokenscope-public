import type { H3Event } from 'h3'
import type { Session } from '../../server/utils/auth'

export function injectTestSession(event: H3Event, session: Session): void {
  event.context = (event.context ?? {}) as H3Event['context']
  event.context['__tokenscope_session'] = session
}
