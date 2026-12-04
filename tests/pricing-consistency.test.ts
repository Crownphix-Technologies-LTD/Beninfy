import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { toPersistedPricingBreakdown } from '../src/lib/mobile/dtos'
import { mobileErrorFromCode } from '../src/lib/mobile/errors'

test('persisted pricing snapshot projects into the mobile breakdown contract', () => {
  const breakdown = toPersistedPricingBreakdown({
    version: 1,
    currency: 'NGN',
    pricingScope: 'extreme-island',
    oneWayDropoffFare: 210000,
    legCount: 1,
    vehicleFare: 210000,
    passengerCount: 3,
    borderFeePerPassenger: 5000,
    borderFeePassengerCount: 3,
    borderFeeTotal: 15000,
    subtotal: 225000,
    discount: 2500,
    total: 222500,
  })

  assert.ok(breakdown)
  assert.equal(breakdown?.currency, 'NGN')
  assert.equal(breakdown?.pricingScope, 'extreme-island')
  assert.equal(breakdown?.fareZone?.code, 'lagos_extreme_island')
  assert.equal(breakdown?.fareZone?.pricingScope, 'extreme-island')
  assert.equal(breakdown?.vehicleFare, 210000)
  assert.equal(breakdown?.borderFeeTotal, 15000)
  assert.equal(breakdown?.discount, 2500)
  assert.equal(breakdown?.total, 222500)
})

test('historical booking without a snapshot does not invent component amounts', () => {
  assert.equal(toPersistedPricingBreakdown(null), null)
  assert.equal(toPersistedPricingBreakdown(undefined), null)
  // A partially populated snapshot that lacks the authoritative total is refused.
  assert.equal(toPersistedPricingBreakdown({ currency: 'NGN', subtotal: 100 }), null)
})

test('PRICE_CHANGED and PRICE_NOT_CONFIGURED map to stable 409 mobile errors', async () => {
  const changed = mobileErrorFromCode('PRICE_CHANGED')
  assert.equal(changed.status, 409)
  const changedBody = await changed.json()
  assert.equal(changedBody.error.code, 'PRICE_CHANGED')

  const notConfigured = mobileErrorFromCode('PRICE_NOT_CONFIGURED')
  assert.equal(notConfigured.status, 409)
  const notConfiguredBody = await notConfigured.json()
  assert.equal(notConfiguredBody.error.code, 'PRICE_NOT_CONFIGURED')
})

test('booking creation persists the authoritative snapshot and refuses a silent reprice', () => {
  const source = readFileSync('src/app/api/bookings/route.ts', 'utf8')
  // Snapshot persisted alongside the booking.
  assert.match(source, /pricingSnapshot,/)
  assert.match(source, /oneWayDropoffFare: pricing\.oneWayDropoffFare/)
  assert.match(source, /borderFeeTotal: pricing\.borderFeeNGN/)
  assert.match(source, /total: priceNGN/)
  // A differing quote throws the review-required error rather than charging.
  assert.match(source, /class BookingPriceChangedError/)
  assert.match(source, /code: 'PRICE_CHANGED'/)
  // Integrity: authorization is via a verified quote reference, never a Boolean.
  assert.match(source, /evaluatePriceAcceptance\(\{/)
  assert.match(source, /quoteRef: data\.quoteRef/)
  assert.doesNotMatch(source, /if \(!data\.acceptChangedPrice\)/)
})

test('payment initialization uses the immutable persisted booking amount', () => {
  const webInitiate = readFileSync('src/app/api/payments/initiate/route.ts', 'utf8')
  const mobilePayments = readFileSync('src/lib/mobile/payments.ts', 'utf8')
  const sessionHelper = readFileSync('src/lib/paymentSession.ts', 'utf8')

  // Web: the initiate schema only accepts a bookingId, never an amount.
  assert.match(webInitiate, /bookingId: z\.string\(\)\.min\(1\)/)
  assert.doesNotMatch(webInitiate, /amountNGN: z\.number/)
  // Both providers charge the persisted booking amount via the serialized helper.
  const webCharged = webInitiate.match(/amountNGN: booking\.priceNGN/g) ?? []
  assert.ok(webCharged.length >= 2)
  assert.match(webInitiate, /openPaymentSession\(/)

  // The helper stores the amount immutably and serializes concurrency.
  assert.match(sessionHelper, /amountNGN,/)
  assert.match(sessionHelper, /checkoutAmount: amountNGN/)
  assert.match(sessionHelper, /pg_advisory_xact_lock/)

  // Mobile: every provider branch charges the persisted booking amount.
  const chargedAmounts = mobilePayments.match(/amountNGN: booking\.priceNGN/g) ?? []
  assert.ok(chargedAmounts.length >= 2)
  assert.match(mobilePayments, /openPaymentSession\(/)
  assert.doesNotMatch(mobilePayments, /amountNGN: body\./)
})

test('mobile booking adapter surfaces PRICE_CHANGED without collapsing to a generic 409', () => {
  const adapter = readFileSync('src/app/api/mobile/v1/customer/bookings/route.ts', 'utf8')
  assert.match(adapter, /data\?\.code === 'PRICE_CHANGED'/)
  assert.match(adapter, /mobileError\('PRICE_CHANGED'/)
})

test('admin pricing interface can configure all four zone fares', async () => {
  const { ROUTE_PRICE_SCOPE_OPTIONS } = await import('../src/lib/routePriceScopes')
  const values = ROUTE_PRICE_SCOPE_OPTIONS.map((o) => o.value)
  for (const scope of ['default', 'mainland', 'island', 'extreme-mainland', 'extreme-island']) {
    assert.ok(values.includes(scope as never), `scope option ${scope} present`)
  }
  // Both admin pricing endpoints accept Extreme scopes.
  const create = readFileSync('src/app/api/admin/route-prices/route.ts', 'utf8')
  const patch = readFileSync('src/app/api/admin/route-prices/[id]/route.ts', 'utf8')
  for (const src of [create, patch]) {
    assert.match(src, /'extreme-mainland'/)
    assert.match(src, /'extreme-island'/)
  }
})

test('released mobile clients are server-authoritative, not charged an unreviewed price', () => {
  const adapter = readFileSync('src/app/api/mobile/v1/customer/bookings/route.ts', 'utf8')
  // The adapter must not fabricate a price assertion; it forwards the client body
  // and lets the server compute the authoritative amount.
  assert.doesNotMatch(adapter, /priceNGN:\s*0/)
  assert.match(adapter, /passengerEmail: guard\.principal\.email/)

  // The mobile payment DTO exposes the server amount (payment.amountNGN ??
  // booking.priceNGN), so the payment surface always reviews the authoritative fare.
  const payments = readFileSync('src/lib/mobile/payments.ts', 'utf8')
  assert.match(payments, /payment\?\.amountNGN \?\? booking\.priceNGN/)
})
