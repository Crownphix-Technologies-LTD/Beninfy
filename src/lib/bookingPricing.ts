import type { Prisma } from '@prisma/client'
import {
  getRouteDropoffPrice as getLegacyRouteDropoffPrice,
  isExtremePickupArea,
  isLagosPickupArea,
  requiresLagosPickupArea,
  type LagosPickupArea,
  type RoutePriceScope,
} from '@/data/pricing'
import { calculateRouteBorderFeeNGN } from '@/lib/borderFeeCatalog'
import { prisma } from '@/lib/prisma'
import type { TripType } from '@/types'

type PrismaClientLike = typeof prisma | Prisma.TransactionClient

export type BookingPricingInput = {
  routeId: string
  pricingRouteId?: string
  tripType: TripType
  vehicleId: string
  vehicleName: string
  fleetVehicleId?: string | null
  fleetVehicleLabel?: string | null
  /**
   * Resolved Lagos pricing zone from whichever journey end is Lagos. This is the
   * authoritative scope; it is applied for both outbound and inbound journeys.
   */
  pricingZone?: LagosPickupArea
  /** Legacy alias for `pricingZone` (origin-only callers). */
  pickupArea?: LagosPickupArea
  pickupAreaRequired?: boolean
  passengerCount?: number
  client?: PrismaClientLike
}

export type BookingPricingResult =
  | {
      ok: true
      routeId: string
      pricingTargetId: string
      pricingTargetName: string
      pricingScope: RoutePriceScope
      oneWayDropoffFare: number
      legCount: number
      rideFareNGN: number
      borderFeePerPassengerNGN: number
      borderFeePassengerCount: number
      borderFeeNGN: number
      subtotalNGN: number
      source: 'database' | 'legacy-static'
    }
  | {
      ok: false
      code:
        | 'PICKUP_AREA_REQUIRED'
        | 'PRICE_NOT_CONFIGURED'
        | 'BORDER_FEE_NOT_CONFIGURED'
        | 'ROUTE_NOT_FOUND'
      message: string
      details?: unknown
    }

export function calculateFareBreakdown(input: {
  oneWayDropoffFare: number
  tripType: TripType
  borderFeeNGN: number
  borderFeePerPassengerNGN?: number
  borderFeePassengerCount?: number
}) {
  const legCount = input.tripType === 'round-trip' ? 2 : 1
  const rideFareNGN = input.oneWayDropoffFare * legCount
  const subtotalNGN = rideFareNGN + input.borderFeeNGN

  return {
    oneWayDropoffFare: input.oneWayDropoffFare,
    legCount,
    rideFareNGN,
    borderFeePerPassengerNGN: input.borderFeePerPassengerNGN ?? input.borderFeeNGN,
    borderFeePassengerCount: input.borderFeePassengerCount ?? 1,
    borderFeeNGN: input.borderFeeNGN,
    subtotalNGN,
  }
}

export async function calculateBookingPricing(
  input: BookingPricingInput
): Promise<BookingPricingResult> {
  const client = input.client ?? prisma
  const pricingRouteId = input.pricingRouteId ?? input.routeId
  const pricingTargetId = input.fleetVehicleId ?? input.vehicleId
  const pricingTargetName = input.fleetVehicleLabel ?? input.vehicleName
  const passengerCount = Math.max(1, Math.trunc(input.passengerCount ?? 1))
  const resolvedZone = input.pricingZone ?? input.pickupArea
  const needsPickupArea =
    input.pickupAreaRequired ??
    requiresLagosPickupArea(pricingRouteId, pricingTargetId, pricingTargetName)

  if (needsPickupArea && !resolvedZone) {
    return {
      ok: false,
      code: 'PICKUP_AREA_REQUIRED',
      message: 'Pickup fare zone is required for this route and vehicle',
    }
  }

  const pricingScope = normalizePricingScope(resolvedZone)
  const price = await lookupDatabaseDropoffFare({
    client,
    routeId: pricingRouteId,
    vehicleId: input.vehicleId,
    fleetVehicleId: input.fleetVehicleId,
    pricingScope,
  })

  let oneWayDropoffFare = price?.amountNGN ?? null
  let source: 'database' | 'legacy-static' = 'database'

  if (oneWayDropoffFare === null && legacyStaticPricingFallbackEnabled()) {
    console.warn('Using legacy static pricing fallback', {
      routeId: input.routeId,
      pricingRouteId,
      vehicleId: input.vehicleId,
      fleetVehicleId: input.fleetVehicleId,
      pricingScope,
    })
    oneWayDropoffFare = getLegacyRouteDropoffPrice(
      pricingRouteId,
      pricingTargetId,
      pricingTargetName,
      resolvedZone
    )
    source = 'legacy-static'
  }

  if (oneWayDropoffFare === null) {
    return {
      ok: false,
      code: 'PRICE_NOT_CONFIGURED',
      message: 'Fare quote is unavailable for this route and vehicle',
    }
  }

  const borderFee = await calculateRouteBorderFeeNGN({
    routeId: pricingRouteId,
    tripType: input.tripType,
    passengerCount,
    client,
  })
  if (!borderFee.ok) {
    return {
      ok: false,
      code: borderFee.code,
      message:
        borderFee.code === 'ROUTE_NOT_FOUND'
          ? 'Route not found'
          : 'Border fee is not configured for this route',
      details: 'missing' in borderFee ? borderFee.missing : undefined,
    }
  }

  return {
    ok: true,
    routeId: input.routeId,
    pricingTargetId,
    pricingTargetName,
    pricingScope,
    source,
    ...calculateFareBreakdown({
      oneWayDropoffFare,
      tripType: input.tripType,
      borderFeePerPassengerNGN: borderFee.perPassengerNGN,
      borderFeePassengerCount: borderFee.passengerCount,
      borderFeeNGN: borderFee.amountNGN,
    }),
  }
}

export async function getRouteStartingPriceNGN(routeId: string, client: PrismaClientLike = prisma) {
  const row = await client.routePrice.findFirst({
    where: {
      routeId,
      pricingScope: { in: ['default', 'mainland', 'island', 'extreme-mainland', 'extreme-island'] },
    },
    orderBy: { amountNGN: 'asc' },
    select: { amountNGN: true },
  })
  return row?.amountNGN ?? null
}

async function lookupDatabaseDropoffFare(input: {
  client: PrismaClientLike
  routeId: string
  pricingRouteId?: string
  vehicleId: string
  fleetVehicleId?: string | null
  pricingScope: RoutePriceScope
}) {
  // An authoritative Extreme zone must never fall back to the standard or
  // `default` fare: the exact Extreme scope is required, otherwise the quote fails
  // with PRICE_NOT_CONFIGURED. Standard zones (mainland/island) may fall back to
  // an explicitly configured `default` corridor fare, preserving legacy behavior
  // for corridors that are not zone-priced.
  const scopes =
    input.pricingScope === 'default'
      ? ['default']
      : isExtremePickupArea(input.pricingScope)
        ? [input.pricingScope]
        : [input.pricingScope, 'default']
  const targetIds = input.fleetVehicleId
    ? [input.fleetVehicleId, input.vehicleId]
    : [input.vehicleId]

  const rows = await input.client.routePrice.findMany({
    where: {
      routeId: input.routeId,
      vehicleId: { in: targetIds },
      pricingScope: { in: scopes },
    },
    select: { vehicleId: true, pricingScope: true, amountNGN: true },
  })

  for (const vehicleId of targetIds) {
    for (const scope of scopes) {
      const match = rows.find((row) => row.vehicleId === vehicleId && row.pricingScope === scope)
      if (match) return match
    }
  }

  return null
}

function normalizePricingScope(pickupArea?: LagosPickupArea): RoutePriceScope {
  return isLagosPickupArea(pickupArea) ? pickupArea : 'default'
}

function legacyStaticPricingFallbackEnabled() {
  return process.env.ALLOW_LEGACY_STATIC_PRICING_FALLBACK === 'true'
}
