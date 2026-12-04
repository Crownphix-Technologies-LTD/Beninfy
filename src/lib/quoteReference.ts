import { createHmac, timingSafeEqual, createHash } from 'crypto'

/**
 * Server-verifiable quote reference.
 *
 * A quote reference is a signed token that binds the exact authoritative fare the
 * customer reviewed to the pricing inputs that produced it. It lets booking
 * creation prove that the amount being charged is the amount the server previously
 * showed the customer — a Boolean acceptance cannot authorize an arbitrary amount.
 *
 * The token contains no secrets; the HMAC signature is the integrity boundary.
 */

export type QuoteInputs = {
  /** Route the fare is priced against (explicit or reverse-projected corridor). */
  pricingRouteId: string
  /** Vehicle category or fleet unit the fare is priced for. */
  pricingTargetId: string
  tripType: string
  passengers: number
  /** Departure calendar day (YYYY-MM-DD, UTC). */
  departureDay: string
  returnDay: string | null
  /** Normalized coupon code, or null. */
  couponCode: string | null
  /** Server-resolved Lagos pricing scope (never client-supplied). */
  pricingScope: string
  /**
   * Canonical pickup selection: normalized locality + rounded coordinates. Bound
   * so a quote is only valid for the exact address the customer reviewed, not just
   * the resulting pricing scope (two addresses in one zone still differ).
   */
  pickupKey?: string
  /** Canonical destination selection (see pickupKey). */
  destinationKey?: string
}

export type QuotePayload = {
  v: 1
  iat: number
  exp: number
  /** Authenticated customer the quote was issued to, or null for guest quotes. */
  sub: string | null
  /** Digest of the canonical pricing inputs. */
  fp: string
  subtotal: number
  discount: number
  total: number
  scope: string
}

export type VerifiedQuote =
  | { ok: true; payload: QuotePayload }
  | { ok: false; reason: 'invalid' | 'expired' }

export const QUOTE_REFERENCE_TTL_SECONDS = Number(
  process.env.QUOTE_REFERENCE_TTL_SECONDS ?? 15 * 60
)

const DEV_QUOTE_SECRET = 'beninfy-insecure-development-quote-secret'

function quoteSecret() {
  const secret =
    process.env.QUOTE_REFERENCE_SECRET ||
    process.env.MOBILE_AUTH_SECRET ||
    process.env.AUTH_SECRET
  if (secret) return secret
  // Production must configure a real secret; the fallback only keeps local
  // development and tests working and is never valid in production.
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'QUOTE_REFERENCE_SECRET, MOBILE_AUTH_SECRET, or AUTH_SECRET is required for quote references'
    )
  }
  return DEV_QUOTE_SECRET
}

function canonicalizeInputs(inputs: QuoteInputs): QuoteInputs {
  return {
    pricingRouteId: inputs.pricingRouteId,
    pricingTargetId: inputs.pricingTargetId,
    tripType: inputs.tripType,
    passengers: Math.max(1, Math.trunc(inputs.passengers)),
    departureDay: inputs.departureDay,
    returnDay: inputs.returnDay,
    couponCode: inputs.couponCode,
    pricingScope: inputs.pricingScope,
    pickupKey: inputs.pickupKey ?? '',
    destinationKey: inputs.destinationKey ?? '',
  }
}

export function quoteInputsFingerprint(inputs: QuoteInputs): string {
  const canonical = canonicalizeInputs(inputs)
  const ordered = [
    canonical.pricingRouteId,
    canonical.pricingTargetId,
    canonical.tripType,
    String(canonical.passengers),
    canonical.departureDay,
    canonical.returnDay ?? '',
    canonical.couponCode ?? '',
    canonical.pricingScope,
    canonical.pickupKey ?? '',
    canonical.destinationKey ?? '',
  ].join('\u0001')
  return createHash('sha256').update(ordered).digest('base64url')
}

/**
 * Canonicalizes a selected place into a stable comparison key. Rounding the
 * coordinates to ~11 m absorbs resolver jitter while still distinguishing two
 * different addresses in the same zone.
 */
export function canonicalPlaceKey(input: {
  city?: string | null
  countryCode?: string | null
  latitude?: number | null
  longitude?: number | null
  placeId?: string | null
}): string {
  const city = (input.city ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
  const country = (input.countryCode ?? '').trim().toUpperCase()
  const lat =
    typeof input.latitude === 'number' && Number.isFinite(input.latitude)
      ? input.latitude.toFixed(4)
      : ''
  const lng =
    typeof input.longitude === 'number' && Number.isFinite(input.longitude)
      ? input.longitude.toFixed(4)
      : ''
  const placeId = (input.placeId ?? '').trim()
  return [city, country, lat, lng, placeId].join('|')
}

export function signQuoteReference({
  inputs,
  subtotal,
  discount,
  total,
  subject = null,
  ttlSeconds = QUOTE_REFERENCE_TTL_SECONDS,
  now = Date.now(),
}: {
  inputs: QuoteInputs
  subtotal: number
  discount: number
  total: number
  subject?: string | null
  ttlSeconds?: number
  now?: number
}) {
  const issuedAt = Math.floor(now / 1000)
  const expiresAt = issuedAt + Math.max(1, Math.trunc(ttlSeconds))
  const payload: QuotePayload = {
    v: 1,
    iat: issuedAt,
    exp: expiresAt,
    sub: subject,
    fp: quoteInputsFingerprint(inputs),
    subtotal,
    discount,
    total,
    scope: canonicalizeInputs(inputs).pricingScope,
  }
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const signature = createHmac('sha256', quoteSecret()).update(body).digest('base64url')
  return {
    quoteRef: `${body}.${signature}`,
    quoteExpiresAt: new Date(expiresAt * 1000).toISOString(),
    payload,
  }
}

export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10)
}

export type PriceAcceptanceReason =
  | 'missing_acceptance'
  | 'invalid'
  | 'expired'
  | 'inputs_changed'
  | 'subject_mismatch'
  | 'price_changed'

export type PriceAcceptanceResult =
  | { ok: true }
  | { ok: false; reason: PriceAcceptanceReason }

/**
 * Decides whether booking creation may proceed at the authoritative total.
 *
 * A signed quote reference is the only way to authorize a total the customer has
 * already reviewed: it must verify, be unexpired, bind the same pricing inputs,
 * and match the recomputed subtotal/discount/total exactly. A Boolean "accept"
 * flag never authorizes anything on its own.
 *
 * Legacy clients that send neither a quote reference nor a price assertion are
 * accepted so they continue to be charged the server-authoritative amount (the
 * same behavior as the previously released backend). A client that asserts a
 * different price is never honored.
 */
export function evaluatePriceAcceptance({
  quoteRef,
  clientPriceNGN,
  acceptChangedPrice,
  inputs,
  subtotal,
  discount,
  total,
  subject = null,
  now = Date.now(),
}: {
  quoteRef?: string | null
  clientPriceNGN?: number | null
  acceptChangedPrice?: boolean
  inputs: QuoteInputs
  subtotal: number
  discount: number
  total: number
  subject?: string | null
  now?: number
}): PriceAcceptanceResult {
  if (quoteRef) {
    const verified = verifyQuoteReference(quoteRef, { now })
    if (!verified.ok) return { ok: false, reason: verified.reason }
    const payload = verified.payload
    // A quote signed for a specific account cannot be replayed by another. Guest
    // quotes (sub === null) remain valid when the customer later signs in.
    if (payload.sub && subject && payload.sub !== subject) {
      return { ok: false, reason: 'subject_mismatch' }
    }
    if (payload.fp !== quoteInputsFingerprint(inputs)) {
      return { ok: false, reason: 'inputs_changed' }
    }
    if (
      payload.subtotal !== subtotal ||
      payload.discount !== discount ||
      payload.total !== total
    ) {
      return { ok: false, reason: 'price_changed' }
    }
    return { ok: true }
  }

  // No quote reference. A Boolean acceptance must never authorize an amount.
  if (acceptChangedPrice) return { ok: false, reason: 'missing_acceptance' }

  // Legacy assertion path: honor only an exact match; an absent assertion is the
  // released-client behavior (server-authoritative).
  if (typeof clientPriceNGN === 'number' && clientPriceNGN !== total) {
    return { ok: false, reason: 'price_changed' }
  }
  return { ok: true }
}

export function verifyQuoteReference(
  token: string | null | undefined,
  { now = Date.now() }: { now?: number } = {}
): VerifiedQuote {
  if (!token || typeof token !== 'string') return { ok: false, reason: 'invalid' }
  const [body, signature] = token.split('.')
  if (!body || !signature) return { ok: false, reason: 'invalid' }

  const expected = createHmac('sha256', quoteSecret()).update(body).digest('base64url')
  const provided = Buffer.from(signature)
  const computed = Buffer.from(expected)
  if (provided.length !== computed.length || !timingSafeEqual(provided, computed)) {
    return { ok: false, reason: 'invalid' }
  }

  let payload: QuotePayload
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as QuotePayload
  } catch {
    return { ok: false, reason: 'invalid' }
  }
  if (
    !payload ||
    payload.v !== 1 ||
    typeof payload.exp !== 'number' ||
    typeof payload.fp !== 'string' ||
    typeof payload.total !== 'number'
  ) {
    return { ok: false, reason: 'invalid' }
  }
  if (Math.floor(now / 1000) > payload.exp) {
    return { ok: false, reason: 'expired' }
  }
  return { ok: true, payload }
}
