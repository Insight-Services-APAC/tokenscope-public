import 'dotenv/config'
import { createWorkerDb } from '../server/db/worker-db'
import { getWorker, listWorkerNames, WORKERS, type WorkerRunContext } from '../server/workers/registry'
import { workerOptsSchema } from '../server/workers/run-worker-opts'

async function main() {
  const args = process.argv.slice(2)
  if (args.length === 0 || args[0] === '--list' || args[0] === '-l') {
    process.stdout.write('Registered workers:\n')
    for (const w of WORKERS) {
      process.stdout.write(
        `  ${w.name.padEnd(24)} ${w.recommendedCron.padEnd(14)} ${w.description}\n`,
      )
    }
    return
  }
  const name = args[0]!
  const entry = getWorker(name)
  if (!entry) {
    console.error(`Unknown worker: ${name}`)
    console.error(`Known: ${listWorkerNames().join(', ')}`)
    process.exit(2)
  }
  let ctx: WorkerRunContext | undefined
  const optsFlag = args.indexOf('--opts')
  if (optsFlag !== -1) {
    const rawOpts = args[optsFlag + 1]
    if (!rawOpts) {
      console.error('--opts requires a JSON argument')
      process.exit(2)
    }
    let json: unknown
    try {
      json = JSON.parse(rawOpts)
    } catch (err) {
      console.error(`--opts is not valid JSON: ${err instanceof Error ? err.message : String(err)}`)
      process.exit(2)
    }
    const parsed = workerOptsSchema.safeParse(json)
    if (!parsed.success) {
      console.error(`--opts failed validation: ${parsed.error.message}`)
      process.exit(2)
    }
    ctx = { runId: null, opts: parsed.data }
  }
  const url = process.env.DATABASE_URL
  if (!url) {
    console.error('DATABASE_URL not set')
    process.exit(2)
  }
  // why(rls): the worker lane config carries the estate-wide app.user_role=global-finops identity; without it a run reads part of the estate
  // why(invariant): the pool stays at the default max 10 so nested statements do not deadlock.
  const { client, db } = await createWorkerDb(url)
  const startedAt = Date.now()
  try {
    const result = await entry.run(db, ctx)
    const durationMs = Date.now() - startedAt
    process.stdout.write(
      JSON.stringify({ worker: name, duration_ms: durationMs, result }, null, 2) + '\n',
    )
  } finally {
    await client.end()
  }
}

void main().catch((err) => {
  console.error('worker failed:', err)
  process.exit(1)
})
