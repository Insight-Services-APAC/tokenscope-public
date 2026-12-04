import { createHmac } from 'node:crypto'
import { createRequestStateCodec, type RequestStateCodec, type ServerContext } from '@modelcontextprotocol/server'
import { getHmacKey } from '../auth/hmac'

// why(security): the state goes through the client, so it is signed, bound to the method and the person, and ids and numbers only: the codec signs but does not encrypt
export type FlowState =
  | {
      k: 'confirm'
      s: string
      to: string | null
      setAct: boolean
      act: string | null
      src: Array<{ p: string | null; u: string; c: string }>
    }
  | { k: 'request'; t: 'tag_session' | 'request_project'; idem: string }

export const REQUEST_STATE_TTL_SECONDS = 600
const KEY_PURPOSE = 'tokenscope.mcp.request-state.v1'

export function requestStateKey(): string {
  return createHmac('sha256', getHmacKey()).update(KEY_PURPOSE).digest('hex')
}

function teammateIdOf(ctx: ServerContext): string {
  const t = ctx.http?.authInfo?.extra?.teammate as { teammateId?: string } | undefined
  return t?.teammateId ?? ''
}

export function createFlowStateCodec(key: string = requestStateKey()): RequestStateCodec<FlowState> {
  return createRequestStateCodec<FlowState>({
    key,
    ttlSeconds: REQUEST_STATE_TTL_SECONDS,
    bind: (ctx) => `${ctx.mcpReq.method}\0${teammateIdOf(ctx)}`,
  })
}
