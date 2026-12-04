# Pricing Architecture

Pricing is database-authoritative for production booking and mobile quote flows.

## Precedence

For a route, vehicle category, optional fleet unit, and pickup scope:

1. Fleet-vehicle `RoutePrice` for the requested scope.
2. Fleet-vehicle `RoutePrice` with `default` scope.
3. Vehicle/category `RoutePrice` for the requested scope.
4. Vehicle/category `RoutePrice` with `default` scope.
5. Legacy static fallback only when `ALLOW_LEGACY_STATIC_PRICING_FALLBACK=true`.

The fallback is explicit, logs a warning, and should not be enabled for normal production operation.

## Pickup-Area Pricing

Lagos has four pricing zones: `mainland`, `island`, `extreme-mainland`, `extreme-island`. The amounts are scoped `RoutePrice` rows keyed by `pricingScope`.

Locality→zone assignment is database-backed through `PricingZone`, `PricingLocality`, and `PricingLocalityAlias` (managed at `/admin/pricing-zones`), not code-level lists. Resolution precedence:

1. A specific configured locality boundary match; Extreme boundaries are checked first.
2. A specific configured locality name or alias (normalized: diacritics/punctuation stripped).
3. Geographic evidence inside the approved Lagos service area (`island` polygon → `island`, otherwise `mainland`).
4. Otherwise no zone — a generic Lagos address requires clarification instead of silently becoming Mainland.

An authoritative Extreme classification can never be downgraded to a cheaper standard zone: the resolver prefers Extreme, and `RoutePrice` lookup for an explicit zone never falls back to the `default` fare (`PRICE_NOT_CONFIGURED` instead).

### Additive locality policy

`STANDARD_LOCALITY_SEED` reproduces the existing approved standard localities. `APPROVED_EXTREME_LOCALITIES` is intentionally empty until product supplies the approved seven Extreme localities; no geographic coverage is invented. The admin configuration can only assign approved localities to one of the four fixed zones.

### Northern boundary

The Lagos service polygon stays at latitude `6.8`. Raising it toward `6.95` would newly authorize Ogun-state towns (e.g. Ogijo, Itoikin) that are outside the approved service area. This is enforced by a regression test.

## Border Fees

Routes reference border fees through `Route.borderFeeIds`.

Fee calculation (**management-confirmed**):

- one-way per passenger: sum `BorderFee.feePerPersonNGN` for the route's `borderFeeIds`;
- round-trip per passenger: sum `BorderFee.feeRoundTripNGN` for the route's `borderFeeIds`;
- **total border fee = applicable corridor × trip-type per-passenger fee × passenger count** (multiplied exactly once);
- the same fees apply in both travel directions (reverse corridors reuse the source fee ids);
- domestic journeys without international crossings have no `borderFeeIds` and attract no border fee;
- if a referenced fee is missing, quote/booking returns configuration failure instead of silently charging stale data.

Approved per-passenger border fees (confirmed by management):

| Corridor | One-way per passenger | Round-trip per passenger |
| --- | --- | --- |
| Lagos ↔ Cotonou | ₦5,000 | ₦10,000 |
| Lagos ↔ Lomé | ₦15,400 | ₦30,800 |
| Lagos ↔ Accra | ₦41,400 | ₦82,800 |

Configurable catalog behind these totals (do not replace with a universal ₦5,000):

| Border | One-way | Round-trip |
| --- | --- | --- |
| Nigeria–Benin | ₦5,000 | ₦10,000 |
| Benin–Togo | ₦10,400 | ₦20,800 |
| Togo–Ghana | ₦26,000 | ₦52,000 |

Corridor composition: Lagos↔Cotonou = Nigeria–Benin; Lagos↔Lomé = Nigeria–Benin + Benin–Togo; Lagos↔Accra = Nigeria–Benin + Benin–Togo + Togo–Ghana.

## Shared Fare Core

`src/lib/bookingPricing.ts` owns fare calculation for:

- mobile quote;
- mobile booking adapter through web booking creation;
- web booking creation;
- server-rendered payment confirmation fallback.

The booking write path recalculates price, coupon discount, border fee, and availability on the backend.

## Quote references

`src/lib/quoteReference.ts` signs an HMAC token binding the exact fare a customer reviewed to its pricing inputs (route/target, trip type, passenger count, dates, coupon, resolved `pricingScope`) and totals, with a TTL (`QUOTE_REFERENCE_TTL_SECONDS`, default 900s). Booking creation recomputes the fare and verifies the reference; a Boolean acceptance never authorizes an amount. Configure `QUOTE_REFERENCE_SECRET` (or reuse `MOBILE_AUTH_SECRET`/`AUTH_SECRET`) in production — there is no insecure fallback in production builds.

## Payment session concurrency

`src/lib/paymentSession.ts` opens at most one active pending payment per booking+provider using a Postgres transaction advisory lock (`pg_advisory_xact_lock`) around a get-or-create. Expired pending rows are marked failed and replaced. Both web and mobile payment initialization use it, so concurrent requests reuse one live checkout and all charge the immutable `booking.priceNGN`.

## Price consistency and immutable amounts

- Booking creation persists the authoritative breakdown in `Booking.pricingSnapshot` (one-way dropoff fare, leg count, border-fee per-passenger/total, subtotal, discount, total, `pricingScope`).
- If the customer-reviewed total differs from the server total, booking creation fails with `409 PRICE_CHANGED` (carrying a fresh signed `quoteRef`) and persists nothing. Re-submitting with that new `quoteRef` after the customer reviews is the only way to authorize the updated amount.
- Payment initialization always charges `booking.priceNGN`; no client-supplied amount is accepted, and an active pending payment is reused to prevent duplicate live checkouts.
- Existing bookings keep `pricingSnapshot = NULL` and are never backfilled, so historical receipts display the recorded total without invented component amounts.
