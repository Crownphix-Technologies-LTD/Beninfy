# Pricing Contract

Pricing is backend-authoritative and backed by Prisma `RoutePrice`, `Route`, `BorderFee`, `Vehicle`, and `FleetVehicle` records.

Implemented endpoints:

| Endpoint                               | Status      | Notes                                                                                                                                   |
| -------------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/mobile/v1/pricing/quote`    | IMPLEMENTED | Returns server-calculated quote for route, date, passengers, backend-resolved pickup fare zone, vehicle/fleet choice. Requires completed customer onboarding. |
| `POST /api/mobile/v1/coupons/validate` | IMPLEMENTED | Validates coupon against the same server-side quote payload. Requires completed customer onboarding.                                    |

Final price precedence:

1. Fleet-vehicle route price for the resolved scope.
2. Vehicle/category route price for the resolved scope.
3. Explicit legacy static fallback only when `ALLOW_LEGACY_STATIC_PRICING_FALLBACK=true`.

If a Lagos locality resolves to a specific zone, the backend uses that zone's `RoutePrice` only. It never falls back to the standard `default` fare, which would silently reprice an authoritative zone (including Extreme) at a cheaper standard amount. When the zone's price row is absent the quote fails with `PRICE_NOT_CONFIGURED`.

Border fees come from `Route.borderFeeIds` and Prisma `BorderFee` records. They are per-passenger fees: the backend calculates `borderFeePerPassenger * passengers` and includes that total in the authoritative quote. Flutter must not multiply border fees locally.

**Management-confirmed per-passenger fees** (same in both directions):

| Corridor | One-way | Round-trip |
| --- | --- | --- |
| Lagos ↔ Cotonou | ₦5,000 | ₦10,000 |
| Lagos ↔ Lomé | ₦15,400 | ₦30,800 |
| Lagos ↔ Accra | ₦41,400 | ₦82,800 |

`pricing.borderFee.perPassenger` is the corridor/trip-type fee; `pricing.borderFee.total` (and legacy `pricing.borderFees`) is `perPassenger × passengers`, multiplied exactly once. Domestic journeys carry no border fee.

Bidirectional corridors:

- Explicit reverse route records use their own `RoutePrice` and `borderFeeIds`.
- Generated reverse projections reuse the source corridor `pricingRouteId`.
- The backend, not Flutter, decides whether a selected route ID is explicit or generated.
- Lagos pickup-area pricing applies only when the actual selected route origin is Lagos.
- Flutter must not let the customer choose the zone. The backend resolves the Lagos pickup fare zone from the selected pickup location metadata.

## Lagos four-zone compatibility

The backend supports exactly four Lagos pricing zone identifiers:

| `pricingScope`     | Zone `code`             | Label           |
| ------------------ | ----------------------- | --------------- |
| `mainland`         | `lagos_mainland`        | Mainland        |
| `island`           | `lagos_island`          | Island          |
| `extreme-mainland` | `lagos_extreme_mainland`| Extreme Mainland|
| `extreme-island`   | `lagos_extreme_island`  | Extreme Island  |

Rules Flutter must honor:

- Parse `code` (underscored) and `pricingScope` (hyphenated) both. Unknown identifiers must resolve to an "unknown/other" state, never to `mainland`.
- Do not send an authoritative `pickupArea`/`destinationArea`; it is display-only and the backend ignores it for pricing. The backend classification is authoritative.
- Extreme wins. If the backend resolves an Extreme zone, the customer cannot downgrade it to a cheaper standard zone.
- A generic Lagos address with no specific locality and no usable coordinates resolves to no zone. Flutter must prompt for a more precise address or zone clarification; the backend does not silently default to Mainland.

Zone resolution precedence (backend):

1. A specific configured locality boundary match (Extreme boundaries checked first).
2. A specific configured locality name or alias.
3. Geographic evidence inside the approved Lagos area (island polygon → island, otherwise mainland).
4. Otherwise no zone (`pickupFareZone: null`) requiring clarification.

Locality-to-zone assignments are managed in the backoffice (`/admin/pricing-zones`) and stored in `PricingLocality`/`PricingLocalityAlias`. The customer app must not ship a locality allow-list.

Quote request JSON:

```json
{
  "routeId": "lagos-cotonou",
  "vehicleId": "saloon",
  "fleetVehicleId": "optional-fleet-unit-id",
  "tripType": "one-way",
  "departureDate": "2026-08-20T09:00:00.000Z",
  "returnDate": null,
  "passengers": 2,
  "pickupCity": "Lagos",
  "pickupCountryCode": "NG",
  "destinationCity": "Cotonou",
  "destinationCountryCode": "BJ",
  "pickupArea": "mainland",
  "couponCode": "OPTIONAL"
}
```

`routeId` is preferred. `from` and `to` are accepted for compatibility with the web booking shape.

`pickupArea` is accepted only for backwards compatibility and is not authoritative. Quote calculation uses the backend-resolved `pickupFareZone.pricingScope`.

Route service-area validation runs before pickup-zone pricing and fare calculation. A quote is rejected if the pickup or destination location is outside the configured service area for the selected route endpoint, or if the country code conflicts.

Quote responses may include:

```json
{
  "pickupServiceArea": {
    "serviceArea": { "city": "Lagos", "countryCode": "NG" },
    "resolvedLocality": "Ikeja",
    "resolvedCountry": null,
    "resolvedCountryCode": "NG"
  },
  "destinationServiceArea": {
    "serviceArea": { "city": "Cotonou", "countryCode": "BJ" },
    "resolvedLocality": "Cotonou",
    "resolvedCountry": null,
    "resolvedCountryCode": "BJ"
  },
  "pickupFareZone": {
    "code": "lagos_mainland",
    "label": "Mainland",
    "pricingScope": "mainland"
  },
  "pricing": {
    "borderFee": {
      "perPassenger": {
        "currency": "NGN",
        "value": 5000,
        "minorUnit": "kobo",
        "minorValue": 500000,
        "formatted": "NGN 5,000"
      },
      "passengerCount": 2,
      "total": {
        "currency": "NGN",
        "value": 10000,
        "minorUnit": "kobo",
        "minorValue": 1000000,
        "formatted": "NGN 10,000"
      }
    }
  }
}
```

If `pickupFareZone` is `null`, Flutter should not show a Lagos fare-zone control. If it is present, Flutter may show it as read-only.

Mobile must treat the quote as display/pre-payment guidance. Booking creation and payment settlement still recheck price and fleet availability on the backend.

## Quote response fields

`POST /api/mobile/v1/pricing/quote` returns `quote` with:

- `pickupFareZone` / `fareZone` — `{ code, label, pricingScope }` or `null`.
- `pickupServiceArea` / `destinationServiceArea` — `{ serviceArea: { city, countryCode }, resolvedLocality, ... }`.
- `passengers`, `tripType`, `departureDate`, `returnDate`, `currency: "NGN"`.
- `pricing.oneWayDropoffFare`, `pricing.legCount`, `pricing.rideFare`, `pricing.borderFee.{ perPassenger, passengerCount, total }`, `pricing.borderFees` (legacy total), `pricing.subtotal`, `pricing.discount`, `pricing.total`.
- `coupon` — `{ code, description, discountType, discount }` or `null`.
- `quoteRef` — a server-signed reference to this exact fare (see below).
- `quoteExpiresAt` — ISO timestamp after which `quoteRef` is rejected.
- `availability`, `informationalOnly: true`.

Zone pricing applies at the **Lagos-origin end** only. For arrivals into Lagos (e.g. Cotonou→Lagos), the reverse projection reuses the source corridor's `default` fare and `pickupFareZone` is `null`; there is no separate reverse-zone price. `destinationFareZone` is reserved for future use and is not currently emitted.

All money values are `{ currency, value, minorUnit: "kobo", minorValue, formatted }`.

## Accepted-price booking request

`POST /api/mobile/v1/customer/bookings` (or web `POST /api/bookings`) accepts the same trip fields plus:

```json
{
  "routeId": "lagos-cotonou",
  "from": "Lagos",
  "to": "Cotonou",
  "date": "2026-12-20T09:00:00.000Z",
  "tripType": "one-way",
  "vehicleId": "saloon",
  "passengers": 2,
  "pickupCity": "Lagos",
  "pickupCountryCode": "NG",
  "pickupLatitude": 6.6018,
  "pickupLongitude": 3.3515,
  "destinationCity": "Cotonou",
  "destinationCountryCode": "BJ",
  "couponCode": "OPTIONAL",
  "quoteRef": "<quoteRef from the reviewed quote>"
}
```

`priceNGN` is optional and only a cross-check; it is never authoritative. Clients should send `quoteRef` whenever they displayed a fare. On success the response returns the booking with the persisted `pricingBreakdown`.

## Persisted fare breakdown

`GET /api/mobile/v1/customer/bookings/{id}` and `GET /api/mobile/v1/customer/bookings/{id}/receipt` include:

- `priceNGN`, `discountNGN` — the recorded authoritative total and discount.
- `pricingBreakdown` — the immutable pricing snapshot captured at booking creation, or `null` for historical bookings created before snapshots existed:

```json
{
  "currency": "NGN",
  "pricingScope": "extreme-island",
  "fareZone": { "code": "lagos_extreme_island", "label": "Extreme Island", "pricingScope": "extreme-island" },
  "vehicleFare": 210000,
  "oneWayDropoffFare": 210000,
  "legCount": 1,
  "passengerCount": 3,
  "borderFeePerPassenger": 5000,
  "borderFeeTotal": 15000,
  "subtotal": 225000,
  "discount": 0,
  "total": 225000
}
```

When `pricingBreakdown` is `null`, Flutter must display the recorded total only and must not invent component amounts. The snapshot is never rewritten after creation, so historical receipts stay accurate.

## Errors

| Condition                            | HTTP | `error.code`          |
| ------------------------------------ | ---- | --------------------- |
| No price row for the resolved zone   | 409  | `PRICE_NOT_CONFIGURED`|
| Pickup zone could not be resolved    | 400/409 | `PICKUP_AREA_REQUIRED` |
| Quote unavailable for other reasons  | 409  | `QUOTE_UNAVAILABLE`   |
| Fare changed between quote and booking | 409 | `PRICE_CHANGED`       |
| Booking no longer payable            | 409  | `BOOKING_NOT_PAYABLE` |
| Payment already satisfied            | 409  | `PAYMENT_ALREADY_COMPLETED` |

`PRICE_CHANGED.details` carries:

```json
{
  "quotedPriceNGN": 170000,
  "serverPriceNGN": 180000,
  "subtotalNGN": 180000,
  "discountNGN": 0,
  "currencyCode": "NGN",
  "requiresReview": true,
  "reason": "price_changed",
  "quoteRef": "<freshly signed reference for 180000>",
  "quoteExpiresAt": "2026-12-02T12:30:00.000Z"
}
```

`reason` is one of `missing_acceptance`, `invalid`, `expired`, `inputs_changed`, `subject_mismatch`, `price_changed`.

## Quote reference (accepted-price booking)

Booking authorization is bound to the exact fare the customer reviewed, proven by the signed `quoteRef` returned in the quote response. It is an HMAC token bound to:

- pricing route (explicit corridor or reverse projection source), fleet/category target;
- pickup/destination classification-derived `pricingScope`;
- trip type, passenger count, departure and return day;
- normalized coupon code;
- the exact `subtotal`, `discount`, and `total`, plus an expiry.

Rules:

- A Boolean acceptance flag **never** authorizes an amount. `acceptChangedPrice` is deprecated and ignored for authorization.
- On booking creation the server recomputes the authoritative fare and verifies the reference. If the fare changed again after review, it returns another `409 PRICE_CHANGED` with a fresh `quoteRef`.
- Expired, tampered, or mismatched references cannot authorize booking creation.
- When a reference is required and invalid, **no** booking, coupon redemption, availability hold, or payment is created (the transaction rolls back).

## Changed-price handling

1. Customer requests a quote. Server returns `pricing.*`, `quoteRef`, `quoteExpiresAt`.
2. Customer requests booking creation, sending `quoteRef` (and may echo `priceNGN`).
3. If the authoritative total still equals the referenced total, the booking is created at that exact amount.
4. If the total differs, booking returns `409 PRICE_CHANGED` with `details.quoteRef` for the new amount and persists nothing.
5. Flutter shows the new amount, requires explicit customer acceptance, then re-submits with the **new** `quoteRef` from `details`.
6. If it changes again before that re-submit, another `409 PRICE_CHANGED` is returned — repeat.

Payment initialization always charges `booking.priceNGN`; the client never supplies a charge amount. Flutter must never silently accept a higher amount.

### Legacy clients (released builds)

- A released client that sends **no** `quoteRef` and **no** price assertion is charged the server-authoritative amount (unchanged from the prior backend). Integrity is preserved because the server computes the fare itself.
- A released client that sends `priceNGN` is honored only on an exact match; a mismatch returns `PRICE_CHANGED` instead of silently charging a different amount.
- A deprecated `acceptChangedPrice: true` without a `quoteRef` no longer authorizes anything; such a request is treated as `missing_acceptance` and returns `PRICE_CHANGED`. Released web builds must adopt `quoteRef` to re-price; released mobile builds are unaffected because they never sent it.

## Passenger-count re-quotation

The quote is passenger-dependent because border fees are `perPassenger * passengers`. Any change to passengers, vehicle, route, trip type, or addresses invalidates the displayed quote. Flutter must request a fresh quote and block payment while the quote is stale or loading. The existing `pricing.borderFees` money field remains the total border fee for compatibility; prefer `pricing.borderFee` for the per-passenger breakdown.
