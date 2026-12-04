export const OAUTH_SCOPE_LABELS: Record<string, string> = {
  'tokenscope.read': 'Read your usage, projects and activity tags, and provision this device to send its usage',
  'tokenscope.tag': 'Tag your sessions to a budget or activity (no budget changes)',
  'tokenscope.emit': 'Ship usage telemetry from this device',
}

// why(security): an unknown scope never renders as its raw string, so a caller-chosen value cannot pass as an understood permission.
export function oauthScopeLabel(scope: string): string {
  return OAUTH_SCOPE_LABELS[scope] ?? 'Unrecognised permission'
}
