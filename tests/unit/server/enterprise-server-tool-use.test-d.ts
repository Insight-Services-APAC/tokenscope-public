import type { EnterpriseUsageRow } from '../../../server/anthropic/enterprise-client'

declare const usage: EnterpriseUsageRow

const serverToolUse: { web_search_requests?: number | null } | null | undefined = usage.server_tool_use

const webSearchRequests: number | null | undefined = usage.server_tool_use?.web_search_requests

void serverToolUse
void webSearchRequests
