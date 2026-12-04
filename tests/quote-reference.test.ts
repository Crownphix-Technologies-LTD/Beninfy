import test from 'node:test'
import assert from 'node:assert/strict'
import {
  canonicalPlaceKey,
  evaluatePriceAcceptance,
  quoteInputsFingerprint,
  signQuoteReference,
  verifyQuoteReference,
  type QuoteInputs,
} from '../src/lib/quoteReference'

const SECRET = 'final-integrity-test-secret'
process.env.QUOTE_REFERENCE_SECRET = SECRET

const inputs: QuoteInputs = {
  pricingRouteId: 'lagos-cotonou',
  pricingTargetId: 'saloon',
  tripType: 'one-way',
  passengers: 2,
  departureDay: '2026-12-20',
  returnDay: null,
  couponCode: null,
  pricingScope: 'mainland',
  pickupKey: canonicalPlaceKey({ city: 'Ikeja', countryCode: 'NG', latitude: 6.6018, longitude: 3.3515 }),
  destinationKey: canonicalPlaceKey({ city: 'Cotonou', countryCode: 'BJ', latitude: 6.3703, longitude: 2.3912 }),
}

const totals = { subtotal: 170000, discount: 0, total: 170000 }

function sign(overrides: Partial<typeof totals> = {}, subject: string | null = null) {
  return signQuoteReference({
    inputs,
    subtotal: overrides.subtotal ?? totals.subtotal,
    discount: overrides.discount ?? totals.discount,
    total: overrides.total ?? totals.total,
    subject,
  })
}

test('a valid, unexpired quote reference authorizes its exact fare', () => {
  const { quoteRef } = sign()
  const result = evaluatePriceAcceptance({ quoteRef, inputs, ...totals })
  assert.equal(result.ok, true)
})

test('a Boolean acceptance alone can never authorize an amount', () => {
  const result = evaluatePriceAcceptance({
    acceptChangedPrice: true,
    clientPriceNGN: 1,
    inputs,
    ...totals,
  })
  assert.deepEqual(result, { ok: false, reason: 'missing_acceptance' })
})

test('acceptance is refused when the fare changes again after review', () => {
  const { quoteRef } = sign()
  // The quote authorized 170000; the authoritative fare is now 185000.
  const result = evaluatePriceAcceptance({
    quoteRef,
    inputs,
    subtotal: 185000,
    discount: 0,
    total: 185000,
  })
  assert.deepEqual(result, { ok: false, reason: 'price_changed' })
})

test('a modified/re-signed token with different inputs is rejected as inputs_changed', () => {
  const otherInputs: QuoteInputs = { ...inputs, passengers: 5 }
  const { quoteRef } = sign()
  const result = evaluatePriceAcceptance({
    quoteRef,
    inputs: otherInputs,
    ...totals,
  })
  assert.deepEqual(result, { ok: false, reason: 'inputs_changed' })
})

test('tampered or malformed references are invalid', () => {
  const { quoteRef } = sign()
  const [body, signature] = quoteRef.split('.')
  const tamperedBody = Buffer.from(
    JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), total: 1 })
  ).toString('base64url')
  const tampered = `${tamperedBody}.${signature}`
  assert.deepEqual(
    evaluatePriceAcceptance({ quoteRef: tampered, inputs, subtotal: 1, discount: 0, total: 1 }),
    { ok: false, reason: 'invalid' }
  )
  assert.deepEqual(
    evaluatePriceAcceptance({ quoteRef: 'not-a-token', inputs, ...totals }),
    { ok: false, reason: 'invalid' }
  )
})

test('expired references are rejected', () => {
  const now = Date.now()
  const { quoteRef } = signQuoteReference({
    inputs,
    subtotal: totals.subtotal,
    discount: 0,
    total: totals.total,
    ttlSeconds: 60,
    now,
  })
  const later = now + 61 * 1000
  assert.deepEqual(
    evaluatePriceAcceptance({ quoteRef, inputs, ...totals, now: later }),
    { ok: false, reason: 'expired' }
  )
  // Still valid just before expiry.
  assert.equal(
    evaluatePriceAcceptance({ quoteRef, inputs, ...totals, now: now + 30 * 1000 }).ok,
    true
  )
})

test('a quote signed for one account cannot be replayed by another', () => {
  const { quoteRef } = sign({}, 'user-a')
  const asOther = evaluatePriceAcceptance({
    quoteRef,
    inputs,
    ...totals,
    subject: 'user-b',
  })
  assert.deepEqual(asOther, { ok: false, reason: 'subject_mismatch' })
  // Same subject succeeds.
  assert.equal(
    evaluatePriceAcceptance({ quoteRef, inputs, ...totals, subject: 'user-a' }).ok,
    true
  )
})

test('guest quotes (no subject) remain valid after sign-in', () => {
  const { quoteRef } = sign({}, null)
  assert.equal(
    evaluatePriceAcceptance({ quoteRef, inputs, ...totals, subject: 'user-new' }).ok,
    true
  )
})

test('legacy assertion path honors only an exact match and never weakens', () => {
  // Released web client sends the displayed total exactly: accepted.
  assert.equal(
    evaluatePriceAcceptance({ clientPriceNGN: totals.total, inputs, ...totals }).ok,
    true
  )
  // Released mobile client sends no price at all: server-authoritative.
  assert.equal(evaluatePriceAcceptance({ inputs, ...totals }).ok, true)
  // Any differing assertion is refused.
  assert.deepEqual(
    evaluatePriceAcceptance({ clientPriceNGN: 1, inputs, ...totals }),
    { ok: false, reason: 'price_changed' }
  )
})

test('fingerprint changes when any bound pricing input changes', () => {
  const base = quoteInputsFingerprint(inputs)
  const variants: Array<Partial<QuoteInputs>> = [
    { pricingRouteId: 'cotonou-togo' },
    { pricingTargetId: 'suv' },
    { tripType: 'round-trip' },
    { passengers: 3 },
    { departureDay: '2026-12-21' },
    { returnDay: '2026-12-27' },
    { couponCode: 'SAVE10' },
    { pricingScope: 'island' },
  ]
  for (const variant of variants) {
    assert.notEqual(quoteInputsFingerprint({ ...inputs, ...variant }), base)
  }
})

test('an address change within the same zone invalidates the reference', () => {
  const { quoteRef } = signQuoteReference({ inputs, ...totals })

  // Different pickup address, same mainland zone.
  const sameZone: QuoteInputs = {
    ...inputs,
    pickupKey: canonicalPlaceKey({
      city: 'Yaba',
      countryCode: 'NG',
      latitude: 6.5158,
      longitude: 3.3899,
    }),
  }
  assert.equal(quoteInputsFingerprint(sameZone) === quoteInputsFingerprint(inputs), false)
  assert.deepEqual(
    evaluatePriceAcceptance({ quoteRef, inputs: sameZone, ...totals }),
    { ok: false, reason: 'inputs_changed' }
  )

  // Destination address change is also bound.
  const destChanged: QuoteInputs = {
    ...inputs,
    destinationKey: canonicalPlaceKey({ city: 'Porto Novo', countryCode: 'BJ' }),
  }
  assert.deepEqual(
    evaluatePriceAcceptance({ quoteRef, inputs: destChanged, ...totals }),
    { ok: false, reason: 'inputs_changed' }
  )
})

test('an address change between zones also invalidates the reference', () => {
  const { quoteRef } = signQuoteReference({ inputs, ...totals })
  const betweenZones: QuoteInputs = {
    ...inputs,
    pricingScope: 'island',
    pickupKey: canonicalPlaceKey({
      city: 'Lekki',
      countryCode: 'NG',
      latitude: 6.4474,
      longitude: 3.4723,
    }),
  }
  assert.deepEqual(
    evaluatePriceAcceptance({ quoteRef, inputs: betweenZones, ...totals }),
    { ok: false, reason: 'inputs_changed' }
  )
})

test('vehicle and coupon changes invalidate the reference', () => {
  const { quoteRef } = signQuoteReference({ inputs, ...totals })
  for (const variant of [
    { ...inputs, pricingTargetId: 'suv' },
    { ...inputs, couponCode: 'SAVE10' },
    { ...inputs, passengers: 3 },
    { ...inputs, tripType: 'round-trip' },
  ] satisfies QuoteInputs[]) {
    assert.deepEqual(
      evaluatePriceAcceptance({ quoteRef, inputs: variant, ...totals }),
      { ok: false, reason: 'inputs_changed' }
    )
  }
})

test('canonical place keys are stable across jitter and distinct across addresses', () => {
  const a = canonicalPlaceKey({ city: 'Ikeja', countryCode: 'NG', latitude: 6.6018, longitude: 3.3515 })
  // Sub-0.0001 coordinate jitter resolves to the same key.
  const jittered = canonicalPlaceKey({
    city: 'Ikeja',
    countryCode: 'NG',
    latitude: 6.60181,
    longitude: 3.35152,
  })
  assert.equal(a, jittered)
  const other = canonicalPlaceKey({ city: 'Ikeja', countryCode: 'NG', latitude: 6.6018, longitude: 3.35 })
  assert.notEqual(a, other)
})

test('price changing twice during checkout issues a fresh reference each time', () => {
  // 1. Customer reviews 170000 -> authorized.
  const first = sign()
  assert.equal(evaluatePriceAcceptance({ quoteRef: first.quoteRef, inputs, ...totals }).ok, true)

  // 2. Price changes to 185000 -> the old reference no longer matches.
  const changed = { subtotal: 185000, discount: 0, total: 185000 }
  const second = evaluatePriceAcceptance({ quoteRef: first.quoteRef, inputs, ...changed })
  assert.deepEqual(second, { ok: false, reason: 'price_changed' })

  // 3. Server re-issues a fresh reference for the new amount.
  const reissued = signQuoteReference({ inputs, ...changed })
  // 4. Price changes AGAIN to 205000 -> the re-issued reference is also refused.
  const third = evaluatePriceAcceptance({
    quoteRef: reissued.quoteRef,
    inputs,
    subtotal: 205000,
    discount: 0,
    total: 205000,
  })
  assert.deepEqual(third, { ok: false, reason: 'price_changed' })
  // 5. Accepting the second re-issue for 205000 is the only path to proceed.
  const finalRef = signQuoteReference({ inputs, subtotal: 205000, discount: 0, total: 205000 })
  assert.equal(
    evaluatePriceAcceptance({ quoteRef: finalRef.quoteRef, inputs, subtotal: 205000, discount: 0, total: 205000 }).ok,
    true
  )
})

test('only pricing-permitted admin roles may manage zones', async () => {
  const { adminRoleCan } = await import('../src/lib/roles')
  const permitted = ['super_admin', 'admin', 'pricing_admin', 'finance_admin']
  const forbidden = [
    'operations_admin',
    'fleet_admin',
    'support_admin',
    'content_admin',
    'user',
    'driver',
  ]
  for (const role of permitted) {
    assert.equal(adminRoleCan(role, 'pricing'), true, `${role} may manage pricing`)
  }
  for (const role of forbidden) {
    assert.equal(adminRoleCan(role, 'pricing'), false, `${role} must not manage pricing`)
  }
})

test('verifyQuoteReference rejects a token signed with a different secret', () => {
  const { quoteRef } = sign()
  process.env.QUOTE_REFERENCE_SECRET = 'a-different-secret'
  try {
    assert.deepEqual(verifyQuoteReference(quoteRef), { ok: false, reason: 'invalid' })
  } finally {
    process.env.QUOTE_REFERENCE_SECRET = SECRET
  }
})
