import { drizzle } from 'drizzle-orm/postgres-js'
import { eq, sql } from 'drizzle-orm'
import { createDbClient } from './connect'
import * as schema from './schema'

const REGIONS = [
  { code: 'apac', displayName: 'APAC' },
  { code: 'emea', displayName: 'EMEA' },
  { code: 'north-america', displayName: 'North America' },
]

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL
  if (!url) {
    console.error('DATABASE_URL not set')
    process.exit(1)
  }
  const client = createDbClient(url, { max: 1, idle_timeout: 5 })
  const db = drizzle(client, { schema })

  try {
    if (process.env.SEED_REGIONS_IF_EMPTY === 'true') {
      const [{ n }] = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM region`)
      if (n > 0) {
        console.warn(`SEED_REGIONS_IF_EMPTY: ${n} region(s) already present — skipping.`)
        return
      }
    }
    for (const r of REGIONS) {
      await db.insert(schema.region).values({ code: r.code, displayName: r.displayName }).onConflictDoNothing()
      const [region] = await db
        .select({ id: schema.region.id })
        .from(schema.region)
        .where(eq(schema.region.code, r.code))
      if (!region) throw new Error(`seed-regions: ${r.code} region missing after upsert`)

      const existing = await db
        .select({ id: schema.orgUnit.id })
        .from(schema.orgUnit)
        .where(eq(schema.orgUnit.regionId, region.id))
        .limit(1)
      if (existing.length === 0) {
        await db.insert(schema.orgUnit).values({
          regionId: region.id,
          path: r.code.replace(/-/g, '_'),
          code: 'default',
          displayName: `${r.displayName} (default)`,
          unitType: 'bu',
          isCostOwningUnit: true,
        })
      }
      console.warn(`region ready: ${r.displayName} (${r.code})`)
    }

    if (process.env.SEED_INSIGHT_REGION_RULES === 'true') {
      const INSIGHT_COMPANY_RULES: Array<[string, string]> = [
        ['Insight Australia', 'apac'],
        ['Insight United Kingdom', 'emea'],
        ['Insight USA', 'north-america'],
        ['Insight Canada', 'north-america'],
      ]
      for (const [company, regionCode] of INSIGHT_COMPANY_RULES) {
        const [region] = await db
          .select({ id: schema.region.id })
          .from(schema.region)
          .where(eq(schema.region.code, regionCode))
        if (!region) {
          console.warn(`region-rule seed: region '${regionCode}' missing — skipping ${company}`)
          continue
        }
        await db
          .insert(schema.directoryRegionRule)
          .values({
            attribute: 'companyName',
            matchMode: 'exact',
            matchValue: company.trim().toLowerCase(),
            matchValueRaw: company,
            regionId: region.id,
          })
          .onConflictDoNothing()
      }
      console.warn('Insight companyName → region rules seeded (SEED_INSIGHT_REGION_RULES).')
    }
    console.warn('Clean-environment regions seeded. First Entra sign-in can now JIT-provision.')
  } finally {
    await client.end({ timeout: 5 })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
