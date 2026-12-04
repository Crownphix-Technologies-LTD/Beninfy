import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { prisma } from '../src/lib/prisma'
import { ensureDefaultPricingZones, invalidatePricingZoneCache } from '../src/lib/pricingZones'
import { issueMobileTokens } from '../src/lib/mobile/auth'
import { calculateRouteBorderFeeNGN } from '../src/lib/borderFeeCatalog'

const base = process.env.PRICING_HTTP_BASE_URL
const database = process.env.PRICING_HTTP_DATABASE_URL

// Management-confirmed per-passenger border fees.
const APPROVED: Record<string, { oneWay: number; roundTrip: number; city: string; country: string; routeId: string }> = {
  'Lagos–Cotonou': { oneWay: 5000, roundTrip: 10000, city: 'Cotonou', country: 'BJ', routeId: 'lagos-cotonou' },
  'Lagos–Lomé': { oneWay: 15400, roundTrip: 30800, city: 'Lomé', country: 'TG', routeId: 'lagos-togo' },
  'Lagos–Accra': { oneWay: 41400, roundTrip: 82800, city: 'Accra', country: 'GH', routeId: 'lagos-ghana' },
}

test(
  'confirmed border fees across surfaces, directions, trip types, 1-8 passengers',
  { skip: !base || !database, timeout: 600000 },
  async () => {
    assert.ok(base && database)
    assert.equal(process.env.DATABASE_URL, database)
    await ensureDefaultPricingZones(prisma)
    invalidatePricingZoneCache()

    const vehicleId = 'bf-sedan'
    await prisma.vehicle.upsert({
      where: { id: vehicleId },
      update: { capacity: 8, available: true },
      create: { id: vehicleId, name: 'Border fee sedan', capacity: 8, available: true },
    })
    const fleetIds: string[] = []
    for (let i = 0; i < 120; i += 1) {
      const u = await prisma.fleetVehicle.create({
        data: { id: `bfu-${randomUUID().slice(0, 8)}-${i}`, vehicleId, label: `BF ${i}`, plateNumber: `BF-${randomUUID().slice(0, 8)}-${i}`, status: 'available' },
      })
      fleetIds.push(u.id)
    }
    const createdPrices: string[] = []
    for (const { routeId, city } of Object.values(APPROVED)) {
      for (const scope of ['default']) {
        const row = await prisma.routePrice.upsert({
          where: { routeId_vehicleId_pricingScope: { routeId, vehicleId, pricingScope: scope } },
          update: { amountNGN: 200000 },
          create: { routeId, vehicleId, pricingScope: scope, amountNGN: 200000 },
        })
        createdPrices.push(row.id)
      }
      void city
    }

    const suffix = randomUUID().slice(0, 8)
    const customers: string[] = []
    async function makeCustomer(i: number) {
      const u = await prisma.user.create({
        data: {
          email: `bf-${suffix}-${i}@example.test`,
          name: `BF ${i}`,
          phone: `+2348${Math.floor(Math.random() * 1e9)}`.slice(0, 14),
          emailVerified: new Date(),
          role: 'user',
        },
      })
      customers.push(u.id)
      const t = await issueMobileTokens({
        user: u,
        principalType: 'CUSTOMER',
        device: { deviceId: `bf-${suffix}-${i}`, platform: 'android', appVersion: 't' },
      })
      return { user: u, auth: { Authorization: `Bearer ${t.accessToken}` } }
    }

    const bookings: string[] = []
    try {
      let idx = 0
      for (const [label, spec] of Object.entries(APPROVED)) {
        // Confirm the server's per-passenger fee matches the approved schedule.
        for (const [trip, expectedPer] of [['one-way', spec.oneWay], ['round-trip', spec.roundTrip]] as const) {
          const srv = await calculateRouteBorderFeeNGN({ routeId: spec.routeId, tripType: trip, passengerCount: 1 })
          assert.ok(srv.ok)
          assert.equal(srv.perPassengerNGN, expectedPer, `${label} ${trip} per-passenger`)
        }

        // Full sweep (pax 1..8) by default. BORDER_PAX_LIST can narrow the sweep
        // for a bounded run; the approved schedule is asserted for every case.
        const paxCounts = process.env.BORDER_PAX_LIST
          ? process.env.BORDER_PAX_LIST.split(',').map((p) => Number(p.trim()))
          : [1, 2, 3, 4, 5, 6, 7, 8]
        for (const direction of ['outbound', 'inbound'] as const) {
          for (const trip of ['one-way', 'round-trip'] as const) {
            for (const pax of paxCounts) {
              const { user, auth } = await makeCustomer(idx++)
              const date = new Date(Date.UTC(2028, 0, 1 + idx)).toISOString()
              const returnDate = trip === 'round-trip' ? new Date(Date.UTC(2028, 0, 3 + idx)).toISOString() : undefined
              const lagos = direction === 'outbound' ? 'Lagos' : spec.city
              const other = direction === 'outbound' ? spec.city : 'Lagos'
              const pickupCity = direction === 'outbound' ? 'Ikeja' : spec.city
              const pickupCC = direction === 'outbound' ? 'NG' : spec.country
              const destCity = direction === 'outbound' ? spec.city : 'Ikeja'
              const destCC = direction === 'outbound' ? spec.country : 'NG'

              const quoteBody = {
                // from/to let the backend resolve the correct directional route
                // (explicit outbound vs reverse projection inbound).
                from: lagos,
                to: other,
                routeId: spec.routeId,
                vehicleId,
                tripType: trip,
                departureDate: date,
                returnDate,
                passengers: pax,
                pickupCity,
                pickupCountryCode: pickupCC,
                destinationCity: destCity,
                destinationCountryCode: destCC,
              }
              const qRes: Response = await fetch(`${base}/api/mobile/v1/pricing/quote`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...auth },
                body: JSON.stringify(quoteBody),
              })
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const quote: any = await qRes.json()
              assert.ok(qRes.ok && quote.quote, `${label} ${direction} ${trip} pax${pax} quote: ${JSON.stringify(quote).slice(0, 180)}`)

              const expectedPerPassenger = trip === 'one-way' ? spec.oneWay : spec.roundTrip
              const expectedTotal = expectedPerPassenger * pax
              // Quote: per-passenger × pax, and TOTAL includes it exactly once.
              assert.equal(quote.quote.pricing.borderFee.perPassenger.value, expectedPerPassenger)
              assert.equal(quote.quote.pricing.borderFee.passengerCount, pax)
              assert.equal(quote.quote.pricing.borderFee.total.value, expectedTotal)
              assert.equal(quote.quote.pricing.borderFees.value, expectedTotal)

              // Booking creation persists the same total.
              const bRes: Response = await fetch(`${base}/api/mobile/v1/customer/bookings`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...auth },
                body: JSON.stringify({
                  from: lagos,
                  to: other,
                  date,
                  returnDate,
                  tripType: trip,
                  vehicleId,
                  passengers: pax,
                  pickupCity,
                  pickupCountryCode: pickupCC,
                  destinationCity: destCity,
                  destinationCountryCode: destCC,
                  passengerName: user.name,
                  quoteRef: quote.quote.quoteRef,
                }),
              })
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const bk: any = await bRes.json()
              assert.ok(bRes.ok && bk.booking, `${label} ${direction} ${trip} pax${pax} booking: ${JSON.stringify(bk).slice(0, 200)}`)
              bookings.push(bk.booking.id)
              const breakdown = bk.booking.pricingBreakdown
              assert.equal(breakdown.borderFeePerPassenger, expectedPerPassenger)
              assert.equal(breakdown.passengerCount, pax)
              assert.equal(breakdown.borderFeeTotal, expectedTotal, `booking borderFeeTotal ${label} ${direction} ${trip} pax${pax}`)
              // Vehicle fare must be independent of passenger count: legCount × zone fare.
              assert.equal(
                breakdown.vehicleFare,
                (breakdown.oneWayDropoffFare ?? 0) * (breakdown.legCount ?? 1),
                'vehicle fare independent of passengers'
              )

              // Details + receipt carry the same persisted total.
              const dRes: Response = await fetch(`${base}/api/mobile/v1/customer/bookings/${bk.booking.id}`, { headers: auth })
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const det: any = await dRes.json()
              assert.equal(det.booking.pricingBreakdown.borderFeeTotal, expectedTotal)

              const rRes: Response = await fetch(`${base}/api/mobile/v1/customer/bookings/${bk.booking.id}/receipt`, { headers: auth })
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const rc: any = await rRes.json()
              assert.equal(rc.receipt.pricingBreakdown.borderFeeTotal, expectedTotal)
              // Receipt booking total equals ride fare + border fee × pax − discount.
              assert.equal(
                rc.receipt.totals.bookingTotalNGN,
                breakdown.vehicleFare + expectedTotal - (breakdown.discount ?? 0)
              )
            }
          }
        }
      }
    } finally {
      if (bookings.length) {
        await prisma.bookingLeg.deleteMany({ where: { bookingId: { in: bookings } } })
        await prisma.payment.deleteMany({ where: { bookingId: { in: bookings } } })
        await prisma.booking.deleteMany({ where: { id: { in: bookings } } })
      }
      if (createdPrices.length) await prisma.routePrice.deleteMany({ where: { id: { in: createdPrices } } })
      await prisma.fleetVehicle.deleteMany({ where: { id: { in: fleetIds } } })
      await prisma.vehicle.deleteMany({ where: { id: vehicleId } })
      await prisma.mobileSession.deleteMany({ where: { userId: { in: customers } } })
      await prisma.user.deleteMany({ where: { id: { in: customers } } })
      await prisma.$disconnect()
    }
  }
)
