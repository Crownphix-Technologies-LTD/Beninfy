import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { prisma } from '../src/lib/prisma'
import {
  APPROVED_EXTREME_LOCALITIES,
  PRICING_ZONE_CODES,
  defaultPricingZoneConfig,
  ensureDefaultPricingZones,
  invalidatePricingZoneCache,
  loadPricingZoneConfig,
  normalizeLocalityName,
  preferredPricingZone,
  PRICING_ZONE_SEED,
} from '../src/lib/pricingZones'
import { resolveLagosPickupFareZone } from '../src/lib/mobile/routeLocationBoundary'

const url = process.env.PRICING_ZONES_TEST_DATABASE_URL

test(
  'Pricing zone locality management on PostgreSQL',
  { skip: !url, timeout: 60000 },
  async (t) => {
    assert.ok(url)
    assert.equal(process.env.DATABASE_URL, url)
    const target = new URL(url!)
    assert.ok(['localhost', '127.0.0.1'].includes(target.hostname))
    assert.match(target.pathname, /^\/beninfy_pricing_test/)

    const createdLocalities: string[] = []
    try {
      await t.test('seeds exactly the four approved zones and no invented coverage', async () => {
        await ensureDefaultPricingZones()
        const zones = await prisma.pricingZone.findMany({ orderBy: { sortOrder: 'asc' } })
        assert.deepEqual(
          zones.map((zone) => zone.code),
          [...PRICING_ZONE_CODES]
        )
        assert.deepEqual(
          zones.map((zone) => zone.code),
          PRICING_ZONE_SEED.map((zone) => zone.code)
        )
        // The approved Extreme localities list is supplied by product. Until it
        // is provided we must not seed any Extreme locality rows.
        if (APPROVED_EXTREME_LOCALITIES.length === 0) {
          const extremes = await prisma.pricingLocality.count({
            where: { zoneCode: { in: ['extreme-mainland', 'extreme-island'] } },
          })
          assert.equal(extremes, 0)
        }
      })

      await t.test('resolves standard localities to their zone and is idempotent', async () => {
        await ensureDefaultPricingZones()
        const config = await loadPricingZoneConfig(prisma, { force: true })
        assert.equal(config.fromDatabase, true)
        assert.equal(resolveLagosPickupFareZone({ city: 'Lekki' }, config)?.pricingScope, 'island')
        assert.equal(
          resolveLagosPickupFareZone({ city: 'Ikeja' }, config)?.pricingScope,
          'mainland'
        )
        assert.equal(resolveLagosPickupFareZone({ city: 'VI' }, config)?.pricingScope, 'island')

        const before = await prisma.pricingLocality.count()
        await ensureDefaultPricingZones()
        const after = await prisma.pricingLocality.count()
        assert.equal(after, before)
      })

      await t.test('bare Lagos address is not silently classified as Mainland', async () => {
        const config = await loadPricingZoneConfig(prisma, { force: true })
        assert.equal(resolveLagosPickupFareZone({ city: 'Lagos' }, config), null)
        assert.equal(resolveLagosPickupFareZone({ city: 'Lagos', countryCode: 'NG' }, config), null)
      })

      await t.test(
        'normalizes names and rejects duplicate/conflicting aliases',
        async () => {
          await ensureDefaultPricingZones()
          const suffix = randomUUID()
          const uniqueName = `Lekki Annex ${suffix}`

          const created = await prisma.pricingLocality.create({
            data: {
              name: uniqueName,
              normalized: normalizeLocalityName(uniqueName),
              zoneCode: 'island',
            },
          })
          createdLocalities.push(created.id)

          // Same name normalizes to the same key and cannot be duplicated.
          const duplicate = await prisma.pricingLocality
            .create({
              data: {
                name: uniqueName.toUpperCase(),
                normalized: normalizeLocalityName(uniqueName.toUpperCase()),
                zoneCode: 'mainland',
              },
            })
            .then(() => null)
            .catch((error: { code?: string }) => error.code)
          assert.equal(duplicate, 'P2002')

          const alias = await prisma.pricingLocalityAlias.create({
            data: {
              localityId: created.id,
              alias: `Lekki Annex Alias ${suffix}`,
              normalized: normalizeLocalityName(`Lekki Annex Alias ${suffix}`),
            },
          })
          const conflictingAlias = await prisma.pricingLocalityAlias
            .create({
              data: {
                localityId: created.id,
                alias: `Lekki Annex Alias ${suffix}`,
                normalized: normalizeLocalityName(`Lekki Annex Alias ${suffix}`),
              },
            })
            .then(() => null)
            .catch((error: { code?: string }) => error.code)
          assert.equal(conflictingAlias, 'P2002')
          assert.equal(alias.localityId, created.id)
        }
      )

      await t.test('extreme locality wins over a standard classification', async () => {
        await ensureDefaultPricingZones()
        const suffix = randomUUID()
        const extreme = await prisma.pricingLocality.create({
          data: {
            name: `Extreme Test Locality ${suffix}`,
            normalized: normalizeLocalityName(`Extreme Test Locality ${suffix}`),
            zoneCode: 'extreme-mainland',
          },
        })
        createdLocalities.push(extreme.id)
        invalidatePricingZoneCache()
        const config = await loadPricingZoneConfig(prisma, { force: true })

        const byName = resolveLagosPickupFareZone(
          // A standard locality-like name that also matches the extreme row.
          { city: `Extreme Test Locality ${suffix}` },
          config
        )
        assert.equal(byName?.pricingScope, 'extreme-mainland')
        assert.equal(byName?.code, 'lagos_extreme_mainland')

        assert.equal(preferredPricingZone('extreme-mainland', 'mainland'), 'extreme-mainland')
        assert.equal(preferredPricingZone('mainland', 'extreme-mainland'), 'extreme-mainland')
      })

      await t.test('cache invalidation reflects configuration changes', async () => {
        await ensureDefaultPricingZones()
        const suffix = randomUUID()
        const name = `Cache Locality ${suffix}`
        invalidatePricingZoneCache()
        const before = await loadPricingZoneConfig(prisma, { force: true })
        assert.equal(before.localityZoneIndex.has(normalizeLocalityName(name)), false)

        const row = await prisma.pricingLocality.create({
          data: { name, normalized: normalizeLocalityName(name), zoneCode: 'island' },
        })
        createdLocalities.push(row.id)
        invalidatePricingZoneCache()

        const after = await loadPricingZoneConfig(prisma, { force: true })
        assert.equal(after.localityZoneIndex.get(normalizeLocalityName(name)), 'island')
      })
    } finally {
      if (createdLocalities.length > 0) {
        await prisma.pricingLocalityAlias.deleteMany({
          where: { localityId: { in: createdLocalities } },
        })
        await prisma.pricingLocality.deleteMany({ where: { id: { in: createdLocalities } } })
      }
      invalidatePricingZoneCache()
      await prisma.$disconnect()
    }
  }
)

test('default pricing zone snapshot matches the closed four-zone vocabulary', () => {
  const config = defaultPricingZoneConfig()
  assert.deepEqual(config.zones.map((zone) => zone.code), [...PRICING_ZONE_CODES])
  assert.equal(config.fromDatabase, false)
  assert.equal(config.localityZoneIndex.get(normalizeLocalityName('Lekki')), 'island')
  assert.equal(config.localityZoneIndex.get(normalizeLocalityName('Ikeja')), 'mainland')
  assert.equal(config.localityZoneIndex.has('lagos'), false)
})
