export type TelemetryVerdict =
  | 'absent-from-ingest'
  | 'ingested-without-usage'
  | 'ingested-not-attributed'
  | 'attributed'
  | 'attributed-beyond-ingest-window'
  | 'unanswerable'

export interface VerdictInput {
  ingest: { records: number; usageRecords: number } | null
  attributedRecords: number
}

export interface VerdictOutcome {
  verdict: TelemetryVerdict
  side: 'client' | 'server' | 'none' | null
  interpretation: string
}

export function classifyTelemetry(input: VerdictInput): VerdictOutcome {
  const { ingest, attributedRecords } = input

  if (ingest === null) {
    return {
      verdict: 'unanswerable',
      side: null,
      interpretation:
        'The ingest store could not be read for this window, so client-side and server-side loss cannot be told apart. Fix the read path (Admin → Diagnostics → OTel telemetry) before drawing any conclusion — an unread probe is not evidence of an absent export.',
    }
  }

  if (ingest.records === 0) {
    if (attributedRecords > 0) {
      return {
        verdict: 'attributed-beyond-ingest-window',
        side: null,
        interpretation:
          'Spend was attributed for this window but ingest holds no matching records — usually the window reaches past Log Analytics retention, or the device stopped exporting part-way through it. Re-run with a shorter window before treating this as a fault.',
      }
    }
    return {
      verdict: 'absent-from-ingest',
      side: 'client',
      interpretation:
        'Nothing from this device reached ingest in the window, so there was nothing to attribute — the loss is CLIENT-side, not the joiner. Check the device: its plugin and CLI versions (reported on the mint), the OTLP transport, and the emit credential. Azure accepting an export is not the same as an export being made.',
    }
  }

  if (attributedRecords === 0) {
    if (ingest.usageRecords === 0) {
      return {
        verdict: 'ingested-without-usage',
        side: 'client',
        interpretation:
          'This device is exporting to ingest — records arrived — but none of them carry token usage, so there was nothing to attribute. The transport and credential are fine; the usage events are not being produced. Check the reported CLI version and the device’s telemetry configuration. A widened re-read will not help: there is nothing in ingest to join.',
      }
    }
    return {
      verdict: 'ingested-not-attributed',
      side: 'server',
      interpretation:
        'This device’s telemetry IS in ingest for the window but none of it became attributed spend — the loss is on OUR side, between ingest and attribution_record. The client is fine; recover the backlog with a widened re-read and investigate the joiner.',
    }
  }

  return {
    verdict: 'attributed',
    side: 'none',
    interpretation:
      'Telemetry is in ingest for this window and attributed spend exists for it. Any remaining shortfall is partial, not a stopped pipeline — compare the counts rather than treating this as an outage.',
  }
}
