import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { prisma } from '../src/lib/prisma'
import { ensureDefaultPricingZones, invalidatePricingZoneCache } from '../src/lib/pricingZones'
import { issueMobileTokens } from '../src/lib/mobile/auth'

const base = process.env.PRICING_HTTP_BASE_URL
const database = process.env.PRICING_HTTP_DATABASE_URL

// Test-only prices, deliberately round and unmistakable. They are NOT production
// fares and are removed on teardown.
const TEST_FARES: Record<string, number> = {
  default: 111000,
  mainland: 120000,
  island: 130000,
  'extreme-mainland': 140000,
  'extreme-island': 150000,
}

const LAGOS_LOCALITIES: Array<{ name: string; direction: 'island' | 'mainland' }> = [
  { name: 'Sangotedo', direction: 'island' },
  { name: 'Awoyaya', direction: 'island' },
  { name: 'Lakowe', direction: 'island' },
  { name: 'Magodo', direction: 'mainland' },
  { name: 'Sango Otta', direction: 'mainland' },
  { name: 'Berger', direction: 'mainland' },
  { name: 'Mowe', direction: 'mainland' },
]

test(
  'website and mobile HTTP pricing parity across zones, localities, directions, passengers',
  { skip: !base || !database, timeout: 280000 },
  async () => {
    assert.ok(base && database)
    assert.equal(process.env.DATABASE_URL, database)
    assert.match(new URL(database!).pathname, /^\/beninfy_http_parity_test/)

    await ensureDefaultPricingZones(prisma)
    invalidatePricingZoneCache()

    const suffix = randomUUID().slice(0, 8)

    // Seed test-only fares for the Lagos corridors on a capacity-8 vehicle.
    const vehicleId = 'parity-sedan'
    await prisma.vehicle.upsert({
      where: { id: vehicleId },
      update: { capacity: 8, available: true },
      create: { id: vehicleId, name: 'Parity sedan', capacity: 8, available: true },
    })
    // Enough physical units so many concurrent-dated bookings can each reserve one.
    const fleetUnitIds: string[] = []
    for (let i = 0; i < 60; i += 1) {
      const unit = await prisma.fleetVehicle.create({
        data: {
          id: `parity-unit-${suffix}-${i}`,
          vehicleId,
          label: `Parity unit ${i}`,
          plateNumber: `PRT-${suffix}-${i}`,
          status: 'available',
        },
      })
      fleetUnitIds.push(unit.id)
    }
    const corridors = ['lagos-cotonou', 'lagos-togo', 'lagos-ghana']
    const createdPrices: string[] = []
    for (const routeId of corridors) {
      for (const [scope, amountNGN] of Object.entries(TEST_FARES)) {
        const existing = await prisma.routePrice.findFirst({
          where: { routeId, vehicleId, pricingScope: scope },
        })
        const row =
          existing ??
          (await prisma.routePrice.create({
            data: { routeId, vehicleId, pricingScope: scope, amountNGN },
          }))
        createdPrices.push(row.id)
      }
    }

    const customerIds: string[] = []
    // A fresh customer per case keeps mobile booking rate limits (8/user) from
    // masking pricing assertions during the sweep.
    async function makeCustomer(index: number) {
      const customer = await prisma.user.create({
        data: {
          email: `parity-${suffix}-${index}@example.test`,
          name: `Parity Customer ${index}`,
          phone: `+23480${Math.floor(Math.random() * 1e8)}`.slice(0, 14),
          emailVerified: new Date(),
          role: 'user',
        },
      })
      customerIds.push(customer.id)
      const tokens = await issueMobileTokens({
        user: customer,
        principalType: 'CUSTOMER',
        device: {
          deviceId: `parity-device-${suffix}-${index}`,
          platform: 'android',
          appVersion: 'test',
        },
      })
      return { customer, authHeader: { Authorization: `Bearer ${tokens.accessToken}` } }
    }
    const bookingIds: string[] = []

    try {
      // Representative, complete-but-tractable matrix:
      //  - every approved locality, outbound + inbound, on the Cotonou corridor;
      //  - every corridor (Cotonou/Togo/Ghana) on one mainland + one island locality;
      //  - passengers 1..8 on one extreme-island locality, both directions.
      const cases: Array<{
        locality: string
        zone: 'island' | 'mainland'
        direction: 'outbound' | 'inbound'
        destination: string
        country: string
        passengers: number
        corridor: string
      }> = []
      const corridors = [
        { corridor: 'lagos-cotonou', city: 'Cotonou', country: 'BJ' },
        { corridor: 'lagos-togo', city: 'Lomé', country: 'TG' },
        { corridor: 'lagos-ghana', city: 'Accra', country: 'GH' },
      ]
      // All seven localities, both directions, Cotonou corridor.
      for (const locality of LAGOS_LOCALITIES) {
        for (const direction of ['outbound', 'inbound'] as const) {
          cases.push({
            locality: locality.name,
            zone: locality.direction,
            direction,
            destination: 'Cotonou',
            country: 'BJ',
            passengers: 2,
            corridor: 'lagos-cotonou',
          })
        }
      }
      // All three corridors for one island + one mainland locality, both directions.
      for (const corridor of corridors) {
        for (const locality of [LAGOS_LOCALITIES[0], LAGOS_LOCALITIES[3]]) {
          for (const direction of ['outbound', 'inbound'] as const) {
            cases.push({
              locality: locality.name,
              zone: locality.direction,
              direction,
              destination: corridor.city,
              country: corridor.country,
              passengers: 2,
              corridor: corridor.corridor,
            })
          }
        }
      }
      // Passenger sweep 1..8, both directions, extreme-island locality.
      for (let passengers = 1; passengers <= 8; passengers += 1) {
        for (const direction of ['outbound', 'inbound'] as const) {
          cases.push({
            locality: 'Sangotedo',
            zone: 'island',
            direction,
            destination: 'Cotonou',
            country: 'BJ',
            passengers,
            corridor: 'lagos-cotonou',
          })
        }
      }

      let caseIndex = 0
      const runCase = async (caseItem: (typeof cases)[number]) => {
        const index = caseIndex++
        // Distinct departure dates avoid fleet-inventory contention between cases.
        const date = new Date(Date.UTC(2027, 0, 1 + index)).toISOString()
        const { customer, authHeader } = await makeCustomer(index)
        const lagosCity = caseItem.locality
        const isOutbound = caseItem.direction === 'outbound'
        const from = isOutbound ? 'Lagos' : caseItem.destination
        const to = isOutbound ? caseItem.destination : 'Lagos'
        const pickupCity = isOutbound ? lagosCity : caseItem.destination
        const pickupCountryCode = isOutbound ? 'NG' : caseItem.country
        const destinationCity = isOutbound ? caseItem.destination : lagosCity
        const destinationCountryCode = isOutbound ? caseItem.country : 'NG'

        const common = {
          routeId: undefined,
          from,
          to,
          date,
          tripType: 'one-way',
          vehicleId,
          passengers: caseItem.passengers,
          pickupCity,
          pickupCountryCode,
          destinationCity,
          destinationCountryCode,
        }

        // --- Mobile quote ---
        const mobileQuoteRes: Response = await fetch(`${base}/api/mobile/v1/pricing/quote`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeader },
          body: JSON.stringify(common),
        })
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const mobileQuote: any = await mobileQuoteRes.json()
        const mobileQuoteOk = mobileQuoteRes.ok && mobileQuote.quote
        assert.ok(
          mobileQuoteOk,
          `mobile quote ${caseItem.locality} ${caseItem.direction}: ${JSON.stringify(mobileQuote).slice(0, 200)}`
        )

        // --- Website booking ---
        // The booking rate limiter is keyed by email+IP; use a per-case lead
        // email so the parity sweep exercises pricing, not the limiter.
        const webBody = {
          ...common,
          passengerEmail: `parity-case-${suffix}-${index}@example.test`,
          passengerName: customer.name,
          quotedPriceNGN: mobileQuoteOk ? mobileQuote.quote.pricing.total.value : undefined,
        }
        const webRes: Response = await fetch(`${base}/api/bookings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(webBody),
        })
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const webJson: any = await webRes.json()
        assert.ok(
          webRes.ok && webJson.booking,
          `website booking ${caseItem.locality} ${caseItem.direction} pax${caseItem.passengers}: ${JSON.stringify(webJson).slice(0, 240)}`
        )
        bookingIds.push(webJson.booking.id)

        // --- Mobile booking ---
        const mobileBookingRes: Response = await fetch(
          `${base}/api/mobile/v1/customer/bookings`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeader },
            body: JSON.stringify({
              ...common,
              passengerName: customer.name,
              quoteRef: mobileQuoteOk ? mobileQuote.quote.quoteRef : undefined,
            }),
          }
        )
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const mobileBooking: any = await mobileBookingRes.json()
        assert.ok(
          mobileBookingRes.ok && mobileBooking.booking,
          `mobile booking ${caseItem.locality} ${caseItem.direction} pax${caseItem.passengers}: ${JSON.stringify(mobileBooking).slice(0, 240)}`
        )
        bookingIds.push(mobileBooking.booking.id)

        // --- Parity assertions ---
        const webBooking = webJson.booking
        const mobBooking = mobileBooking.booking

        // Applicable zone parity.
        const expectedScope = isOutbound
          ? caseItem.zone === 'island'
            ? 'extreme-island'
            : 'extreme-mainland'
          : caseItem.zone === 'island'
            ? 'extreme-island'
            : 'extreme-mainland'
        assert.equal(mobileQuote.quote.applicableFareZone?.pricingScope, expectedScope)
        if (isOutbound) {
          assert.equal(mobileQuote.quote.pickupFareZone?.pricingScope, expectedScope)
          assert.equal(mobileQuote.quote.destinationFareZone, null)
        } else {
          assert.equal(mobileQuote.quote.pickupFareZone, null)
          assert.equal(mobileQuote.quote.destinationFareZone?.pricingScope, expectedScope)
        }

        // Fare parity: both surfaces persist the same one-way zone fare and totals.
        assert.equal(webBooking.priceNGN, mobBooking.priceNGN, 'total payable parity')
        const expectedFare = TEST_FARES[expectedScope]
        const webSnapshot = webBooking.pricingSnapshot
        assert.equal(webSnapshot.oneWayDropoffFare, expectedFare, 'web zone fare')
        assert.equal(webSnapshot.pricingScope, expectedScope)
        assert.equal(webSnapshot.passengerCount, caseItem.passengers)
        assert.equal(webSnapshot.borderFeePassengerCount, caseItem.passengers)
        // Border fee total is per-passenger * passengers.
        assert.equal(
          webSnapshot.borderFeeTotal,
          webSnapshot.borderFeePerPassenger * caseItem.passengers
        )
        // Subtotals match the mobile quote.
        assert.equal(
          mobileQuote.quote.pricing.oneWayDropoffFare.value,
          expectedFare,
          'mobile quote zone fare'
        )
        assert.equal(mobileQuote.quote.pricing.subtotal.value, webSnapshot.subtotal)
        assert.equal(mobileQuote.quote.pricing.total.value, webBooking.priceNGN)
        assert.equal(mobileQuote.quote.currency, 'NGN')

        // Persisted breakdown parity between web + mobile detail DTOs.
        assert.ok(mobBooking.pricingBreakdown, 'mobile detail exposes persisted breakdown')
        assert.equal(mobBooking.pricingBreakdown.total, webBooking.priceNGN)
        assert.equal(mobBooking.pricingBreakdown.pricingScope, expectedScope)

        // --- Payment initialization amount parity (payments disabled locally) ---
        const webPayRes: Response = await fetch(`${base}/api/payments/initiate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ bookingId: webBooking.id, passengerEmail: customer.email }),
        })
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const webPay: any = await webPayRes.json()
        const mobilePayRes: Response = await fetch(
          `${base}/api/mobile/v1/customer/bookings/${mobBooking.id}/payment`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeader },
            body: JSON.stringify({ provider: 'paystack' }),
          }
        )
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const mobilePay: any = await mobilePayRes.json()
        // When payments are disabled both refuse consistently; when enabled both
        // must charge the persisted booking amount.
        if (webPayRes.ok && webPay.mode === 'paystack_redirect') {
          assert.equal(mobilePayRes.ok, true)
          assert.equal(mobilePay.payment.amount.value, webBooking.priceNGN)
        } else {
          assert.equal(webPayRes.status, mobilePayRes.status === 200 ? 200 : mobilePayRes.status)
        }
      }

      // Run serially: booking creation uses a Serializable inventory transaction
      // (pre-existing), and this parity check is about pricing equivalence, not
      // concurrency stress (covered separately by the payment-session DB tests).
      const CONCURRENCY = 1
      for (let i = 0; i < cases.length; i += CONCURRENCY) {
        await Promise.all(cases.slice(i, i + CONCURRENCY).map((c) => runCase(c)))
      }
    } finally {
      if (bookingIds.length > 0) {
        const legs = await prisma.bookingLeg.findMany({
          where: { bookingId: { in: bookingIds } },
          select: { id: true },
        })
        await prisma.bookingLeg.deleteMany({ where: { id: { in: legs.map((l) => l.id) } } })
        await prisma.payment.deleteMany({ where: { bookingId: { in: bookingIds } } })
        await prisma.booking.deleteMany({ where: { id: { in: bookingIds } } })
      }
      await prisma.routePrice.deleteMany({ where: { id: { in: createdPrices } } })
      await prisma.fleetVehicle.deleteMany({ where: { id: { in: fleetUnitIds } } })
      await prisma.vehicle.deleteMany({ where: { id: vehicleId } })
      await prisma.mobileSession.deleteMany({ where: { userId: { in: customerIds } } })
      await prisma.user.deleteMany({ where: { id: { in: customerIds } } })
      await prisma.$disconnect()
    }
  }
)
