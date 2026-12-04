import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { prisma } from '../src/lib/prisma'
import {
  ensureDefaultPricingZones,
  invalidatePricingZoneCache,
  loadPricingZoneConfig,
} from '../src/lib/pricingZones'
import {
  resolveRouteFareZones,
  type RouteServiceAreaMatch,
} from '../src/lib/mobile/routeLocationBoundary'
import { findPublicRouteByCities, routePricingId } from '../src/lib/routeCatalog'
import { calculateBookingPricing } from '../src/lib/bookingPricing'

const url = process.env.PRICING_ZONES_TEST_DATABASE_URL

const CORRIDORS = [
  { sourceId: 'lagos-cotonou', from: 'Lagos', to: 'Cotonou', toCountry: 'Benin', toCode: 'BJ' },
  { sourceId: 'lagos-togo', from: 'Lagos', to: 'Lomé', toCountry: 'Togo', toCode: 'TG' },
  { sourceId: 'lagos-ghana', from: 'Lagos', to: 'Accra', toCountry: 'Ghana', toCode: 'GH' },
]

const ZONE_FARES: Record<string, number> = {
  mainland: 160000,
  island: 175000,
  'extreme-mainland': 210000,
  'extreme-island': 225000,
}
const DEFAULT_FARE = 165000

function match(city: string, countryCode: string): RouteServiceAreaMatch {
  return {
    serviceArea: { city: 'Lagos', countryCode: 'NG' },
    resolvedLocality: city,
    resolvedCountry: null,
    resolvedCountryCode: countryCode,
  }
}

test(
  'bidirectional Lagos pricing resolves the zone from whichever end is Lagos',
  { skip: !url, timeout: 60000 },
  async (t) => {
    assert.ok(url)
    assert.equal(process.env.DATABASE_URL, url)
    const target = new URL(url!)
    assert.ok(['localhost', '127.0.0.1'].includes(target.hostname))
    assert.match(target.pathname, /^\/beninfy_pricing_test/)

    const suffix = randomUUID().slice(0, 8)
    const vehicleId = `dir-veh-${suffix}`
    await prisma.vehicle.create({ data: { id: vehicleId, name: 'Directional sedan', capacity: 4 } })

    const createdPrices: string[] = []
    // Guarantee isolation: no extreme rows exist for the seed localities.
    try {
      await ensureDefaultPricingZones()
      const config = await loadPricingZoneConfig(prisma, { force: true })

      // Use the already-seeded operational corridors so city resolution matches.
      for (const corridor of CORRIDORS) {
        const route = await prisma.route.findFirst({
          where: {
            from: { equals: corridor.from, mode: 'insensitive' },
            to: { equals: corridor.to, mode: 'insensitive' },
            available: true,
          },
          select: { id: true },
        })
        assert.ok(route, `seeded corridor ${corridor.from}->${corridor.to} exists`)
        for (const [scope, amount] of [
          ...Object.entries(ZONE_FARES),
          ['default', DEFAULT_FARE],
        ] as const) {
          // Upsert-free: guarantee a known test-only row per scope on this vehicle.
          const existing = await prisma.routePrice.findFirst({
            where: { routeId: route!.id, vehicleId, pricingScope: scope },
            select: { id: true },
          })
          const price = existing
            ? await prisma.routePrice.update({
                where: { id: existing.id },
                data: { amountNGN: amount },
              })
            : await prisma.routePrice.create({
                data: { routeId: route!.id, vehicleId, pricingScope: scope, amountNGN: amount },
              })
          createdPrices.push(price.id)
        }
      }

      // Outbound: Lagos origin classifies the zone; inbound: Lagos destination does.
      for (const corridor of CORRIDORS) {
        const forward = await findPublicRouteByCities(corridor.from, corridor.to, prisma)
        assert.ok(forward)
        assert.equal(forward!.id, corridor.sourceId)
        const reverse = await findPublicRouteByCities(corridor.to, corridor.from, prisma)
        assert.ok(reverse)
        assert.equal(reverse!.direction, 'reverse_projection')
        // Reverse projection reuses the source corridor pricing id.
        assert.equal(reverse!.pricingRouteId, corridor.sourceId)

        for (const [locality, scope] of [
          ['Ikeja', 'mainland'],
          ['Lekki', 'island'],
          ['Sangotedo', 'extreme-island'],
          ['Mowe', 'extreme-mainland'],
        ] as const) {
          // Outbound: Lagos pickup.
          const outboundZones = resolveRouteFareZones({
            route: forward!,
            pickup: match(locality, 'NG'),
            destination: match(corridor.to, corridor.toCode),
            config,
          })
          assert.equal(outboundZones.pickupFareZone?.pricingScope, scope)
          assert.equal(outboundZones.destinationFareZone, null)
          assert.equal(outboundZones.applicableFareZone?.pricingScope, scope)
          assert.equal(outboundZones.pricingEnd, 'pickup')

          const outbound = await calculateBookingPricing({
            routeId: forward!.id,
            pricingRouteId: routePricingId(forward!),
            vehicleId,
            vehicleName: 'Directional sedan',
            tripType: 'one-way',
            passengerCount: 1,
            pricingZone: outboundZones.applicableFareZone?.pricingScope,
          })
          assert.equal(outbound.ok, true)
          if (outbound.ok) assert.equal(outbound.oneWayDropoffFare, ZONE_FARES[scope], `${locality} outbound`)

          // Inbound: Lagos destination. The zone must come from the destination.
          const inboundZones = resolveRouteFareZones({
            route: reverse!,
            pickup: match(corridor.to, corridor.toCode),
            destination: match(locality, 'NG'),
            config,
          })
          assert.equal(inboundZones.pickupFareZone, null)
          assert.equal(inboundZones.destinationFareZone?.pricingScope, scope)
          assert.equal(inboundZones.applicableFareZone?.pricingScope, scope)
          assert.equal(inboundZones.pricingEnd, 'destination')

          const inbound = await calculateBookingPricing({
            routeId: reverse!.id,
            pricingRouteId: routePricingId(reverse!),
            vehicleId,
            vehicleName: 'Directional sedan',
            tripType: 'one-way',
            passengerCount: 1,
            pricingZone: inboundZones.applicableFareZone?.pricingScope,
          })
          assert.equal(inbound.ok, true)
          if (inbound.ok) {
            // Inbound uses the same zone fare, never the default corridor fare.
            assert.equal(inbound.oneWayDropoffFare, ZONE_FARES[scope], `${locality} inbound`)
            assert.notEqual(inbound.oneWayDropoffFare, DEFAULT_FARE)
          }
        }
      }

      await t.test('an Extreme zone with no price row fails inbound and outbound', async () => {
        const forward = await findPublicRouteByCities('Lagos', 'Cotonou', prisma)
        const reverse = await findPublicRouteByCities('Cotonou', 'Lagos', prisma)
        await prisma.routePrice.deleteMany({
          where: { routeId: forward!.id, vehicleId, pricingScope: 'extreme-island' },
        })
        for (const route of [forward!, reverse!]) {
          const priced = await calculateBookingPricing({
            routeId: route.id,
            pricingRouteId: routePricingId(route),
            vehicleId,
            vehicleName: 'Directional sedan',
            tripType: 'one-way',
            passengerCount: 1,
            pricingZone: 'extreme-island',
          })
          assert.equal(priced.ok, false)
          if (!priced.ok) assert.equal(priced.code, 'PRICE_NOT_CONFIGURED')
        }
      })

      await t.test('a deactivated locality stops resolving to a zone', async () => {
        const sangotedo = await prisma.pricingLocality.findFirst({ where: { name: 'Sangotedo' } })
        assert.ok(sangotedo)
        await prisma.pricingLocality.update({ where: { id: sangotedo!.id }, data: { active: false } })
        try {
          invalidatePricingZoneCache()
          const isolated = await loadPricingZoneConfig(prisma, { force: true })
          const forward = await findPublicRouteByCities('Lagos', 'Cotonou', prisma)
          const zones = resolveRouteFareZones({
            route: forward!,
            pickup: match('Sangotedo', 'NG'),
            destination: match('Cotonou', 'BJ'),
            config: isolated,
          })
          assert.equal(zones.applicableFareZone, null)

          // Even with coordinates inside the broad Lagos polygon, a deactivated
          // approved Extreme locality must fail closed (never fall back to a cheaper
          // geometric mainland/island zone).
          const withCoords = resolveRouteFareZones({
            route: forward!,
            pickup: {
              serviceArea: { city: 'Lagos', countryCode: 'NG' },
              resolvedLocality: 'Sangotedo',
              resolvedCountry: null,
              resolvedCountryCode: 'NG',
              latitude: 6.55,
              longitude: 3.4,
            },
            destination: match('Cotonou', 'BJ'),
            config: isolated,
          })
          assert.equal(withCoords.applicableFareZone, null, 'deactivated Extreme fails closed')
        } finally {
          await prisma.pricingLocality.update({ where: { id: sangotedo!.id }, data: { active: true } })
          invalidatePricingZoneCache()
        }
      })
    } finally {
      // Only delete the test-only prices and vehicle; the operational routes are
      // seeded data and must not be removed.
      if (createdPrices.length) {
        await prisma.routePrice.deleteMany({ where: { id: { in: createdPrices } } })
      }
      await prisma.vehicle.deleteMany({ where: { id: vehicleId } })
      invalidatePricingZoneCache()
      await prisma.$disconnect()
    }
  }
)
