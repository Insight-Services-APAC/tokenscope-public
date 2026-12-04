#!/usr/bin/env node
 
import { createHash, createHmac } from 'node:crypto'
import { resolveTimeoutMs } from './lib/dispatch-timeout.mjs'
import { classifyDispatchResponse } from './lib/dispatch-outcome.mjs'

const name = process.env.WORKER_NAME
const base = (process.env.TOKENSCOPE_BASE_URL ?? '').replace(/\/+$/, '')
const key = process.env.NUXT_INTERNAL_WORKER_HMAC_KEY
const timeoutMs = resolveTimeoutMs(process.env.CRON_TRIGGER_TIMEOUT_MS, 200000)

if (!name || !base || !key) {
  console.error('cron-trigger: missing WORKER_NAME / TOKENSCOPE_BASE_URL / NUXT_INTERNAL_WORKER_HMAC_KEY')
  process.exit(2)
}

const path = `/api/v1/internal/run-worker/${name}`
const body = JSON.stringify(process.env.DEEP_RESCAN === 'true' ? { deepRescan: true } : {})
const ts = Math.floor(Date.now() / 1000)
const bodySha = createHash('sha256').update(body).digest('hex')
const sig = createHmac('sha256', key).update(`${ts}\nPOST\n${path}\n${bodySha}`).digest('hex')

const ac = new AbortController()
const timer = setTimeout(() => ac.abort(), timeoutMs)
try {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Internal-Timestamp': String(ts),
      'X-Internal-Signature': sig,
    },
    body,
    signal: ac.signal,
  })
  const text = await res.text()
  const { exitCode, skipped } = classifyDispatchResponse(res.status, text)
  const verdict = skipped ? 'SKIPPED (already running)' : exitCode === 0 ? 'ok' : 'FAILED'
  console.log(`[cron-trigger] ${name} -> HTTP ${res.status} ${verdict} ${text.slice(0, 400)}`)
  process.exit(exitCode)
} catch (err) {
  console.error(`[cron-trigger] ${name} failed:`, err instanceof Error ? err.message : err)
  process.exit(1)
} finally {
  clearTimeout(timer)
}
