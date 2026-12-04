import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { prisma } from '../src/lib/prisma'
import { openPaymentSession } from '../src/lib/paymentSession'
import { markPaymentPaidAndReserveBooking } from '../src/lib/paymentSettlement'

const url = process.env.PRICING_ZONES_TEST_DATABASE_URL

test(
  'payment session concurrency and immutability on PostgreSQL',
  { skip: !url, timeout: 60000 },
  async (t) => {
    assert.ok(url)
    assert.equal(process.env.DATABASE_URL, url)
    const target = new URL(url!)
    assert.ok(['localhost', '127.0.0.1'].includes(target.hostname))
    assert.match(target.pathname, /^\/beninfy_pricing_test/)

    const suffix = randomUUID().slice(0, 8)
    const vehicleId = `pay-test-veh-${suffix}`
    await prisma.vehicle.create({
      data: { id: vehicleId, name: 'Payment test vehicle', capacity: 4 },
    })
    const makeBooking = async (priceNGN = 165000) =>
      prisma.booking.create({
        data: {
          from: 'Lagos',
          to: 'Cotonou',
          date: new Date('2030-01-01T09:00:00.000Z'),
          tripType: 'one_way',
          vehicleId,
          passengers: 1,
          priceNGN,
          passengerEmail: `pay-${randomUUID()}@example.test`,
        },
      })

    const bookingIds: string[] = []
    try {
      await t.test(
        'concurrent initialization opens exactly one active pending payment',
        async () => {
          const booking = await makeBooking()
          bookingIds.push(booking.id)
          const attempts = Array.from({ length: 12 }, (_, i) =>
            openPaymentSession({
              bookingId: booking.id,
              provider: 'paystack',
              amountNGN: booking.priceNGN,
              currencyCode: 'NGN',
              reference: `race-${booking.id.slice(-6)}-${i}-${randomUUID().slice(0, 6)}`,
              expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            })
          )
          const results = await Promise.all(attempts)
          const createdCount = results.filter((r) => r.created).length
          const pending = await prisma.payment.findMany({
            where: { bookingId: booking.id, status: 'pending' },
          })
          assert.equal(createdCount, 1, 'exactly one caller creates the session')
          assert.equal(pending.length, 1, 'only one pending payment row exists')
          const references = new Set(results.map((r) => r.payment.reference))
          assert.equal(references.size, 1, 'all callers share one reference')
          assert.equal(pending[0].amountNGN, booking.priceNGN)
          assert.equal(pending[0].checkoutAmount, booking.priceNGN)
        }
      )

      await t.test('a live pending session is reused, not duplicated', async () => {
        const booking = await makeBooking()
        bookingIds.push(booking.id)
        const first = await openPaymentSession({
          bookingId: booking.id,
          provider: 'paystack',
          amountNGN: booking.priceNGN,
          currencyCode: 'NGN',
          reference: `first-${randomUUID()}`,
          expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        })
        const second = await openPaymentSession({
          bookingId: booking.id,
          provider: 'paystack',
          amountNGN: booking.priceNGN,
          currencyCode: 'NGN',
          reference: `second-${randomUUID()}`,
          expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        })
        assert.equal(first.created, true)
        assert.equal(second.created, false)
        assert.equal(second.payment.id, first.payment.id)
        assert.equal(
          await prisma.payment.count({ where: { bookingId: booking.id, status: 'pending' } }),
          1
        )
      })

      await t.test('an expired pending session is failed and replaced', async () => {
        const booking = await makeBooking()
        bookingIds.push(booking.id)
        const expired = await prisma.payment.create({
          data: {
            bookingId: booking.id,
            amountNGN: booking.priceNGN,
            status: 'pending',
            reference: `expired-${randomUUID()}`,
            provider: 'paystack',
            currencyCode: 'NGN',
            expiresAt: new Date(Date.now() - 60 * 1000),
          },
        })
        const fresh = await openPaymentSession({
          bookingId: booking.id,
          provider: 'paystack',
          amountNGN: booking.priceNGN,
          currencyCode: 'NGN',
          reference: `fresh-${randomUUID()}`,
          expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        })
        assert.equal(fresh.created, true)
        const expiredAfter = await prisma.payment.findUniqueOrThrow({ where: { id: expired.id } })
        assert.equal(expiredAfter.status, 'failed')
        assert.equal(
          await prisma.payment.count({ where: { bookingId: booking.id, status: 'pending' } }),
          1
        )
      })

      await t.test(
        'provider switching supersedes the prior session so only one is payable',
        async () => {
          const booking = await makeBooking()
          bookingIds.push(booking.id)
          const paystack = await openPaymentSession({
            bookingId: booking.id,
            provider: 'paystack',
            amountNGN: booking.priceNGN,
            currencyCode: 'NGN',
            reference: `ps-${randomUUID()}`,
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
          })
          const payonus = await openPaymentSession({
            bookingId: booking.id,
            provider: 'payonus',
            amountNGN: booking.priceNGN,
            currencyCode: 'NGN',
            reference: `pu-${randomUUID()}`,
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
          })
          assert.equal(paystack.created, true)
          assert.equal(payonus.created, true)
          assert.notEqual(paystack.payment.id, payonus.payment.id)
          // Exactly one live payable session exists; the superseded one is failed
          // so it cannot be paid twice.
          const pending = await prisma.payment.findMany({
            where: { bookingId: booking.id, status: 'pending' },
          })
          assert.equal(pending.length, 1)
          assert.equal(pending[0].provider, 'payonus')
          const superseded = await prisma.payment.findUniqueOrThrow({
            where: { id: paystack.payment.id },
          })
          assert.equal(superseded.status, 'failed')
          assert.equal(superseded.failureCode, 'PAYMENT_SUPERSEDED')
        }
      )

      await t.test(
        'concurrent cross-provider initialization leaves exactly one payable session',
        async () => {
          const booking = await makeBooking()
          bookingIds.push(booking.id)
          const callers = Array.from({ length: 10 }, (_, i) =>
            openPaymentSession({
              bookingId: booking.id,
              provider: i % 2 === 0 ? 'paystack' : 'payonus',
              amountNGN: booking.priceNGN,
              currencyCode: 'NGN',
              reference: `race-${i}-${randomUUID()}`,
              expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            })
          )
          await Promise.all(callers)
          const pending = await prisma.payment.findMany({
            where: { bookingId: booking.id, status: 'pending' },
          })
          assert.equal(pending.length, 1, 'exactly one payable session across providers')
        }
      )

      await t.test(
        'a paid session prevents opening a competing provider session',
        async () => {
          const booking = await makeBooking()
          bookingIds.push(booking.id)
          const first = await openPaymentSession({
            bookingId: booking.id,
            provider: 'paystack',
            amountNGN: booking.priceNGN,
            currencyCode: 'NGN',
            reference: `paid-${randomUUID()}`,
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
          })
          // Mark the first as paid; then request the other provider.
          await prisma.payment.update({
            where: { id: first.payment.id },
            data: { status: 'paid' },
          })
          const second = await openPaymentSession({
            bookingId: booking.id,
            provider: 'payonus',
            amountNGN: booking.priceNGN,
            currencyCode: 'NGN',
            reference: `after-paid-${randomUUID()}`,
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
          })
          // Once a session is paid, no competing session may be opened on any
          // provider; the helper reports alreadyPaid and returns the paid row.
          const paid = await prisma.payment.findUniqueOrThrow({ where: { id: first.payment.id } })
          assert.equal(paid.status, 'paid')
          assert.equal(second.alreadyPaid, true)
          assert.equal(second.payment.id, first.payment.id)
          assert.equal(
            await prisma.payment.count({ where: { bookingId: booking.id, status: 'pending' } }),
            0
          )
        }
      )

      await t.test('concurrent settlement of one payment confirms the booking once', async () => {
        const booking = await makeBooking()
        bookingIds.push(booking.id)
        await prisma.bookingLeg.create({
          data: {
            bookingId: booking.id,
            direction: 'outbound',
            from: 'Lagos',
            to: 'Cotonou',
            departureDate: new Date('2030-01-01T09:00:00.000Z'),
            vehicleId,
            status: 'payment_pending',
          },
        })
        const session = await openPaymentSession({
          bookingId: booking.id,
          provider: 'paystack',
          amountNGN: booking.priceNGN,
          currencyCode: 'NGN',
          reference: `settle-${randomUUID()}`,
          expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        })
        const settle = () =>
          markPaymentPaidAndReserveBooking({
            paymentId: session.payment.id,
            bookingId: booking.id,
            paymentData: { providerReference: 'ref-1', paidAt: new Date() },
          })
        const results = await Promise.all([settle(), settle(), settle()])
        assert.ok(results.every((r) => r.ok))
        // Confirmed exactly once; the booking is not double-processed.
        const finalBooking = await prisma.booking.findUniqueOrThrow({ where: { id: booking.id } })
        assert.equal(finalBooking.status, 'confirmed')
        assert.equal(finalBooking.paymentId, session.payment.id)
        const legs = await prisma.bookingLeg.findMany({ where: { bookingId: booking.id } })
        assert.ok(legs.every((leg) => leg.status === 'reserved'))
      })
    } finally {
      const payments = await prisma.payment.findMany({
        where: { bookingId: { in: bookingIds } },
        select: { id: true },
      })
      await prisma.payment.deleteMany({ where: { id: { in: payments.map((p) => p.id) } } })
      await prisma.booking.deleteMany({ where: { id: { in: bookingIds } } })
      await prisma.vehicle.deleteMany({ where: { id: vehicleId } })
      await prisma.$disconnect()
    }
  }
)
