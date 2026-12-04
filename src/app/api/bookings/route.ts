import { NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'
import { z } from 'zod'
import type { Session } from 'next-auth'
import { auth } from '@/lib/auth'
import { requireCustomer } from '@/lib/customer'
import { isAdminRole } from '@/lib/roles'
import { prisma } from '@/lib/prisma'
import { vehicles as catalogVehicles } from '@/data/vehicles'
import { calculateBookingPricing } from '@/lib/bookingPricing'
import { findPublicRouteByCities, routePricingId } from '@/lib/routeCatalog'
import { validateRouteLocationBoundaries } from '@/lib/mobile/routeLocationBoundary'
import {
  assertFleetVehicleAvailable,
  assertVehicleTypeAvailable,
  findAvailableFleetVehicle,
} from '@/lib/availability'
import { normalizeCouponCode, validateCouponCode, lockCouponCodes } from '@/lib/coupons'
import { loadPricingZoneConfig } from '@/lib/pricingZones'
import {
  canonicalPlaceKey,
  evaluatePriceAcceptance,
  signQuoteReference,
  utcDay,
  type QuoteInputs,
} from '@/lib/quoteReference'
import { notifyAutoAccountCreated, notifyBookingCreatedPending } from '@/lib/notifications'
import { refreshStalePayments } from '@/lib/paymentMaintenance'
import { checkRateLimit, requestIp } from '@/lib/rateLimit'

const createSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  date: z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'Invalid date'),
  returnDate: z
    .string()
    .refine((s) => !Number.isNaN(Date.parse(s)), 'Invalid return date')
    .optional(),
  tripType: z.enum(['one-way', 'round-trip']).default('one-way'),
  vehicleId: z.string().min(1),
  fleetVehicleId: z.string().min(1).optional(),
  passengers: z.number().int().positive().max(50),
  // Optional price assertion. Never authoritative; only a cross-check. Mobile
  // clients omit it (server-authoritative), web clients send their displayed total.
  priceNGN: z.number().int().nonnegative().optional(),
  // Server-signed reference to the exact quote the customer reviewed. Required to
  // authorize a fare the customer saw before a re-price; a Boolean cannot.
  quoteRef: z.string().trim().max(4096).optional(),
  // Legacy price assertion from released web clients. Honored only on exact match.
  quotedPriceNGN: z.number().int().nonnegative().optional(),
  // Deprecated: a Boolean acceptance never authorizes an amount. Accepted only so
  // older clients do not crash; it is ignored for authorization.
  acceptChangedPrice: z.boolean().optional().default(false),
  passengerName: z.string().trim().max(100).optional(),
  passengerEmail: z.string().trim().email().optional().or(z.literal('')),
  passengerPhone: z.string().trim().max(40).optional(),
  passportId: z.string().trim().max(80).optional(),
  nationality: z.string().trim().max(80).optional(),
  travelers: z
    .array(
      z.object({
        fullName: z.string().trim().min(1).max(100),
        email: z.string().trim().email().optional().or(z.literal('')),
        phone: z.string().trim().max(40).optional().or(z.literal('')),
        passportId: z.string().trim().min(1).max(80),
        nationality: z.string().trim().min(1).max(80),
        lead: z.boolean().optional(),
        sequence: z.number().int().positive().optional(),
      })
    )
    .max(50)
    .optional(),
  pickupAddress: z.string().trim().max(240).optional(),
  pickupLatitude: z.number().min(-90).max(90).optional().nullable(),
  pickupLongitude: z.number().min(-180).max(180).optional().nullable(),
  pickupCity: z.string().trim().max(80).optional().nullable(),
  pickupCountry: z.string().trim().max(80).optional().nullable(),
  pickupCountryCode: z.string().trim().max(3).optional().nullable(),
  dropoffAddress: z.string().trim().max(240).optional(),
  dropoffLatitude: z.number().min(-90).max(90).optional().nullable(),
  dropoffLongitude: z.number().min(-180).max(180).optional().nullable(),
  dropoffCity: z.string().trim().max(80).optional().nullable(),
  dropoffCountry: z.string().trim().max(80).optional().nullable(),
  dropoffCountryCode: z.string().trim().max(3).optional().nullable(),
  destinationCity: z.string().trim().max(80).optional().nullable(),
  destinationCountry: z.string().trim().max(80).optional().nullable(),
  destinationCountryCode: z.string().trim().max(3).optional().nullable(),
  specialRequirements: z.string().trim().max(1000).optional(),
  // Optional, untrusted zone hints. All canonical zones are accepted so clients
  // can echo state, but pricing uses only the authoritative resolved zone.
  pickupArea: z.enum(['mainland', 'island', 'extreme-mainland', 'extreme-island']).optional(),
  destinationArea: z
    .enum(['mainland', 'island', 'extreme-mainland', 'extreme-island'])
    .optional()
    .nullable(),
  couponCode: z.string().trim().max(60).optional(),
})

class BookingAvailabilityError extends Error {
  status: number

  constructor(message: string, status = 409) {
    super(message)
    this.status = status
  }
}

class BookingPriceChangedError extends Error {
  status = 409
  details: {
    quotedPriceNGN: number | null
    serverPriceNGN: number
    subtotalNGN: number
    discountNGN: number
    currencyCode: 'NGN'
    requiresReview: true
    reason?: string
    /** A freshly signed reference for the new amount the customer must review. */
    quoteRef?: string
    quoteExpiresAt?: string
  }

  constructor(args: {
    quotedPriceNGN: number | null
    serverPriceNGN: number
    subtotalNGN: number
    discountNGN: number
    reason?: string
    quoteRef?: string
    quoteExpiresAt?: string
  }) {
    super('The fare changed since your quote. Review the updated amount before paying.')
    this.details = {
      quotedPriceNGN: args.quotedPriceNGN,
      serverPriceNGN: args.serverPriceNGN,
      subtotalNGN: args.subtotalNGN,
      discountNGN: args.discountNGN,
      currencyCode: 'NGN',
      requiresReview: true,
      ...(args.reason ? { reason: args.reason } : {}),
      ...(args.quoteRef ? { quoteRef: args.quoteRef } : {}),
      ...(args.quoteExpiresAt ? { quoteExpiresAt: args.quoteExpiresAt } : {}),
    }
  }
}

function dateKey(date: Date) {
  return date.toISOString().slice(0, 10)
}

/**
 * Builds a 409 error that also carries a freshly signed reference for the newly
 * reviewed amount, so a legitimate client can re-consent exactly once and retry.
 */
function priceChangedError({
  reason,
  quotedPriceNGN,
  subtotalNGN,
  discountNGN,
  total,
  inputs,
  subject,
}: {
  reason: string
  quotedPriceNGN: number | null
  subtotalNGN: number
  discountNGN: number
  total: number
  inputs: QuoteInputs
  subject: string | null
}) {
  const fresh = signQuoteReference({
    inputs,
    subtotal: subtotalNGN,
    discount: discountNGN,
    total,
    subject,
  })
  return new BookingPriceChangedError({
    quotedPriceNGN,
    serverPriceNGN: total,
    subtotalNGN,
    discountNGN,
    reason,
    quoteRef: fresh.quoteRef,
    quoteExpiresAt: fresh.quoteExpiresAt,
  })
}

export async function POST(req: Request) {
  const session = (await auth()) as Session | null
  const sessionRole = (session?.user as { role?: string } | undefined)?.role
  if (isAdminRole(sessionRole)) {
    return NextResponse.json({ error: 'Use the backoffice for admin accounts' }, { status: 403 })
  }

  const body = await req.json().catch(() => null)
  const parsed = createSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid input', issues: parsed.error.flatten() },
      { status: 400 }
    )
  }
  const data = parsed.data
  const leadPassengerEmail = (data.passengerEmail || session?.user?.email || '')
    .trim()
    .toLowerCase()
  if (!leadPassengerEmail) {
    return NextResponse.json({ error: 'Lead passenger email is required' }, { status: 400 })
  }
  const leadPassengerName = data.passengerName || session?.user?.name || null
  const rateLimit = await checkRateLimit({
    scope: 'booking-create',
    identifier: session?.user?.id || `${leadPassengerEmail}:${requestIp(req)}`,
    limit: 8,
    windowMs: 15 * 60 * 1000,
  })
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: 'Too many booking attempts' },
      { status: 429, headers: { 'Retry-After': String(rateLimit.retryAfter) } }
    )
  }

  const existingLeadUser = !session?.user?.id
    ? await prisma.user.findUnique({
        where: { email: leadPassengerEmail },
        select: { id: true, role: true },
      })
    : null
  if (existingLeadUser && isAdminRole(existingLeadUser.role)) {
    return NextResponse.json(
      { error: 'Use a customer email address for booking checkout' },
      { status: 403 }
    )
  }
  const departureDate = new Date(data.date)
  const returnDate = data.returnDate ? new Date(data.returnDate) : null

  if (data.tripType === 'round-trip') {
    if (!returnDate) {
      return NextResponse.json(
        { error: 'Return date is required for round trips' },
        { status: 400 }
      )
    }
    if (returnDate < departureDate) {
      return NextResponse.json(
        { error: 'Return date must be on or after departure date' },
        { status: 400 }
      )
    }
  }

  let vehicle = await prisma.vehicle.findUnique({ where: { id: data.vehicleId } })
  if (!vehicle) {
    const fromCatalog = catalogVehicles.find((v) => v.id === data.vehicleId)
    if (!fromCatalog) {
      return NextResponse.json({ error: 'Vehicle not found' }, { status: 404 })
    }
    vehicle = await prisma.vehicle.create({
      data: {
        id: fromCatalog.id,
        name: fromCatalog.name,
        capacity: fromCatalog.capacity,
        available: fromCatalog.available,
      },
    })
  }

  if (data.passengers > vehicle.capacity) {
    return NextResponse.json(
      { error: `${vehicle.name} can only carry ${vehicle.capacity} passengers` },
      { status: 400 }
    )
  }
  if (data.travelers && data.travelers.length !== data.passengers) {
    return NextResponse.json(
      { error: 'Traveller manifest must match the passenger count' },
      { status: 400 }
    )
  }

  const matchedRoute = await findPublicRouteByCities(data.from, data.to)
  if (!matchedRoute) {
    return NextResponse.json({ error: 'This route is not available for booking' }, { status: 400 })
  }
  // Load the database-backed locality configuration so the authoritative write
  // path classifies addresses against the current admin configuration.
  await loadPricingZoneConfig(prisma).catch(() => null)
  const boundary = validateRouteLocationBoundaries({
    route: matchedRoute,
    pickup: {
      city: data.pickupCity,
      country: data.pickupCountry,
      countryCode: data.pickupCountryCode,
      latitude: data.pickupLatitude,
      longitude: data.pickupLongitude,
    },
    destination: {
      city: data.destinationCity ?? data.dropoffCity,
      country: data.destinationCountry ?? data.dropoffCountry,
      countryCode: data.destinationCountryCode ?? data.dropoffCountryCode,
      latitude: data.dropoffLatitude,
      longitude: data.dropoffLongitude,
    },
  })
  if (!boundary.ok) {
    return NextResponse.json(
      { error: boundary.message, code: boundary.code, details: boundary.details },
      { status: 400 }
    )
  }
  // Authoritative zone from whichever journey end is Lagos (origin or destination),
  // so inbound journeys into Lagos are zone-priced consistently with the website.
  const applicableArea = boundary.metadata.applicableFareZone?.pricingScope
  const selectedFleetVehicle = data.fleetVehicleId
    ? await prisma.fleetVehicle.findUnique({
        where: { id: data.fleetVehicleId },
        select: { id: true, vehicleId: true, label: true },
      })
    : null
  if (
    data.fleetVehicleId &&
    (!selectedFleetVehicle || selectedFleetVehicle.vehicleId !== vehicle.id)
  ) {
    return NextResponse.json(
      { error: 'Selected fleet unit does not belong to this vehicle category' },
      { status: 400 }
    )
  }
  const pricing = await calculateBookingPricing({
    routeId: matchedRoute.id,
    pricingRouteId: routePricingId(matchedRoute),
    vehicleId: vehicle.id,
    vehicleName: vehicle.name,
    fleetVehicleId: selectedFleetVehicle?.id,
    fleetVehicleLabel: selectedFleetVehicle?.label,
    tripType: data.tripType,
    passengerCount: data.passengers,
    pricingZone: applicableArea,
    pickupAreaRequired: false,
  })
  if (!pricing.ok) {
    return NextResponse.json(
      { error: pricing.message, code: pricing.code, details: pricing.details },
      { status: pricing.code === 'ROUTE_NOT_FOUND' ? 404 : 400 }
    )
  }
  const subtotalNGN = pricing.subtotalNGN
  const normalizedCouponCode = data.couponCode ? normalizeCouponCode(data.couponCode) : ''

  // Pricing inputs that a quote reference must bind to. Derived from the
  // server-resolved route/target/scope and the selected addresses, never from
  // client-supplied zone values.
  const pricingInputs: QuoteInputs = {
    pricingRouteId: routePricingId(matchedRoute),
    pricingTargetId: selectedFleetVehicle?.id ?? vehicle.id,
    tripType: data.tripType,
    passengers: data.passengers,
    departureDay: utcDay(departureDate),
    returnDay: returnDate ? utcDay(returnDate) : null,
    couponCode: normalizedCouponCode || null,
    pricingScope: pricing.pricingScope,
    pickupKey: canonicalPlaceKey({
      city: boundary.metadata.pickupServiceArea.resolvedLocality ?? data.pickupCity ?? null,
      countryCode: data.pickupCountryCode ?? null,
      latitude: data.pickupLatitude ?? null,
      longitude: data.pickupLongitude ?? null,
    }),
    destinationKey: canonicalPlaceKey({
      city:
        boundary.metadata.destinationServiceArea.resolvedLocality ??
        data.destinationCity ??
        data.dropoffCity ??
        null,
      countryCode: data.destinationCountryCode ?? data.dropoffCountryCode ?? null,
      latitude: data.dropoffLatitude ?? null,
      longitude: data.dropoffLongitude ?? null,
    }),
  }

  try {
    const booking = await prisma.$transaction(
      async (tx) => {
        const bookingUser = session?.user?.id
          ? await tx.user.update({
              where: { id: session.user.id },
              data: {
                name: session.user.name || leadPassengerName || undefined,
                phone: data.passengerPhone || undefined,
              },
            })
          : await tx.user.upsert({
              where: { email: leadPassengerEmail },
              update: {
                name: leadPassengerName || undefined,
                phone: data.passengerPhone || undefined,
              },
              create: {
                email: leadPassengerEmail,
                name: leadPassengerName,
                phone: data.passengerPhone || null,
              },
            })
        const datesToCheck =
          data.tripType === 'round-trip' && returnDate
            ? [departureDate, returnDate]
            : [departureDate]
        const availability = await assertVehicleTypeAvailable(vehicle.id, datesToCheck, tx)
        if (!availability.ok) {
          throw new BookingAvailabilityError(availability.error, availability.status)
        }

        if (selectedFleetVehicle) {
          const fleetAvailability = await assertFleetVehicleAvailable(
            selectedFleetVehicle.id,
            vehicle.id,
            datesToCheck,
            tx
          )
          if (!fleetAvailability.ok) {
            throw new BookingAvailabilityError(fleetAvailability.error, fleetAvailability.status)
          }
        }

        const reservedFleetVehicles = new Map<string, { id: string; label: string }>()
        for (const date of datesToCheck) {
          const key = dateKey(date)
          if (reservedFleetVehicles.has(key)) continue

          if (selectedFleetVehicle) {
            reservedFleetVehicles.set(key, selectedFleetVehicle)
            continue
          }

          const fleetVehicle = await findAvailableFleetVehicle(vehicle.id, date, tx)
          if (!fleetVehicle) {
            throw new BookingAvailabilityError(
              `All ${vehicle.name} units are booked on ${key}. Please choose another vehicle or date.`
            )
          }
          reservedFleetVehicles.set(key, fleetVehicle)
        }
        if (normalizedCouponCode) await lockCouponCodes([normalizedCouponCode], tx)
        const couponValidation = normalizedCouponCode
          ? await validateCouponCode(normalizedCouponCode, subtotalNGN, tx, { product: 'ride', userId: bookingUser.id })
          : null

        if (couponValidation && !couponValidation.ok) {
          throw new BookingAvailabilityError(couponValidation.error, 400)
        }

        const appliedCoupon = couponValidation?.ok ? couponValidation : null
        const discountNGN = appliedCoupon?.discountNGN ?? 0
        const priceNGN = Math.max(0, subtotalNGN - discountNGN)

        // Authorize only the exact fare the customer reviewed, proven by a signed
        // quote reference bound to these pricing inputs and totals. A Boolean
        // acceptance never authorizes an amount. Throwing rolls back the whole
        // transaction, so no booking, coupon redemption, or availability hold
        // persists when renewed acceptance is required.
        const acceptance = evaluatePriceAcceptance({
          quoteRef: data.quoteRef,
          clientPriceNGN: data.quotedPriceNGN ?? data.priceNGN ?? null,
          acceptChangedPrice: data.acceptChangedPrice,
          inputs: pricingInputs,
          subtotal: subtotalNGN,
          discount: discountNGN,
          total: priceNGN,
          subject: session?.user?.id ?? null,
        })
        if (!acceptance.ok) {
          throw priceChangedError({
            reason: acceptance.reason,
            quotedPriceNGN:
              typeof data.quotedPriceNGN === 'number'
                ? data.quotedPriceNGN
                : typeof data.priceNGN === 'number'
                  ? data.priceNGN
                  : null,
            subtotalNGN,
            discountNGN,
            total: priceNGN,
            inputs: pricingInputs,
            subject: session?.user?.id ?? null,
          })
        }

        if (appliedCoupon) {
          await tx.coupon.update({
            where: { id: appliedCoupon.coupon.id },
            data: { redeemedCount: { increment: 1 } },
          })
        }

        const pricingSnapshot = {
          version: 1,
          currency: 'NGN',
          tripType: data.tripType,
          pricingScope: pricing.pricingScope,
          pricingScopeLabel: pricing.pricingScope === 'default' ? null : pricing.pricingScope,
          pricingTargetId: pricing.pricingTargetId,
          oneWayDropoffFare: pricing.oneWayDropoffFare,
          legCount: pricing.legCount,
          vehicleFare: pricing.rideFareNGN,
          passengerCount: data.passengers,
          borderFeePerPassenger: pricing.borderFeePerPassengerNGN,
          borderFeePassengerCount: pricing.borderFeePassengerCount,
          borderFeeTotal: pricing.borderFeeNGN,
          subtotal: subtotalNGN,
          discount: discountNGN,
          total: priceNGN,
          couponCode: appliedCoupon?.coupon.code ?? null,
          pricingSource: pricing.source,
        }

        return tx.booking.create({
          data: {
            pricingSnapshot,
            userId: bookingUser.id,
            from: data.from,
            to: data.to,
            date: departureDate,
            returnDate,
            tripType: data.tripType === 'round-trip' ? 'round_trip' : 'one_way',
            passengerName: leadPassengerName,
            passengerEmail: leadPassengerEmail,
            passengerPhone: data.passengerPhone || null,
            passportId: data.passportId || null,
            nationality: data.nationality || null,
            travelers: data.travelers?.length ? data.travelers : undefined,
            pickupAddress: data.pickupAddress || null,
            pickupLatitude: data.pickupLatitude ?? null,
            pickupLongitude: data.pickupLongitude ?? null,
            dropoffAddress: data.dropoffAddress || null,
            dropoffLatitude: data.dropoffLatitude ?? null,
            dropoffLongitude: data.dropoffLongitude ?? null,
            specialRequirements: data.specialRequirements || null,
            vehicleId: vehicle.id,
            passengers: data.passengers,
            priceNGN,
            discountNGN,
            couponId: appliedCoupon?.coupon.id,
            couponCode: appliedCoupon?.coupon.code,
            legs: {
              create: [
                {
                  direction: 'outbound',
                  from: data.from,
                  to: data.to,
                  departureDate,
                  vehicleId: vehicle.id,
                  fleetVehicleId: reservedFleetVehicles.get(dateKey(departureDate))?.id,
                  status: 'payment_pending',
                },
                ...(data.tripType === 'round-trip' && returnDate
                  ? [
                      {
                        direction: 'return',
                        from: data.to,
                        to: data.from,
                        departureDate: returnDate,
                        vehicleId: vehicle.id,
                        fleetVehicleId: reservedFleetVehicles.get(dateKey(returnDate))?.id,
                        status: 'payment_pending',
                      },
                    ]
                  : []),
              ],
            },
          },
          include: { legs: true },
        })
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
    )

    await notifyBookingCreatedPending(booking.id)
    if (!session?.user?.id && !existingLeadUser && booking.userId) {
      await notifyAutoAccountCreated(booking.userId, booking.id)
    }

    return NextResponse.json({ booking }, { status: 201 })
  } catch (error) {
    if (error instanceof BookingPriceChangedError) {
      return NextResponse.json(
        { error: error.message, code: 'PRICE_CHANGED', details: error.details },
        { status: error.status }
      )
    }
    if (error instanceof BookingAvailabilityError) {
      return NextResponse.json({ error: error.message }, { status: error.status })
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') {
      return NextResponse.json(
        { error: 'Fleet availability changed while booking. Please try again.' },
        { status: 409 }
      )
    }
    throw error
  }
}

export async function GET(req: Request) {
  const customer = await requireCustomer()
  if (!customer.ok) return customer.response
  const { session } = customer
  await refreshStalePayments({ take: 50 })

  const url = new URL(req.url)
  const requestedLimit = Number(url.searchParams.get('limit') ?? 50)
  const limit = Number.isFinite(requestedLimit)
    ? Math.min(Math.max(Math.trunc(requestedLimit), 1), 100)
    : 50
  const cursor = url.searchParams.get('cursor') || undefined
  const bookings = await prisma.booking.findMany({
    where: { userId: session.user!.id },
    orderBy: { createdAt: 'desc' },
    take: limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    include: { legs: true },
  })
  const hasNextPage = bookings.length > limit
  const page = hasNextPage ? bookings.slice(0, limit) : bookings

  return NextResponse.json({
    bookings: page,
    pageInfo: {
      hasNextPage,
      nextCursor: hasNextPage ? (page.at(-1)?.id ?? null) : null,
    },
  })
}
