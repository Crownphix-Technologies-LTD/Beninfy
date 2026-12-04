import { NextResponse } from 'next/server'
import { z } from 'zod'
import { randomBytes } from 'crypto'
import type { Session } from 'next-auth'
import { auth } from '@/lib/auth'
import { isAdminRole } from '@/lib/roles'
import { prisma } from '@/lib/prisma'
import {
  getPaymentConfigurationError,
  getPayOnUsBusinessId,
  getPayOnUsEnvironment,
  normalizePayOnUsPhone,
  paymentsEnabled,
} from '@/lib/payonus'
import {
  getPaystackConfigurationError,
  getPaystackSecret,
  initializePaystackTransaction,
} from '@/lib/paystack'
import { checkRateLimit, requestIp } from '@/lib/rateLimit'
import { openPaymentSession } from '@/lib/paymentSession'

export const runtime = 'nodejs'

const PAYMENT_SESSION_TTL_MS = 30 * 60 * 1000

const initSchema = z.object({
  bookingId: z.string().min(1),
  locale: z.enum(['en', 'fr']).default('en'),
  passengerName: z.string().trim().max(100).optional(),
  passengerEmail: z.string().trim().email().optional().or(z.literal('')),
  passengerPhone: z.string().trim().max(40).optional(),
  currencyCode: z.literal('NGN').default('NGN'),
  provider: z.enum(['paystack', 'payonus']).default('paystack'),
})

export async function POST(req: Request) {
  if (!paymentsEnabled()) {
    return NextResponse.json({ error: 'Payments are temporarily unavailable' }, { status: 503 })
  }

  const session = (await auth()) as Session | null
  const sessionRole = (session?.user as { role?: string } | undefined)?.role
  if (isAdminRole(sessionRole)) {
    return NextResponse.json({ error: 'Use the backoffice for admin accounts' }, { status: 403 })
  }

  const body = await req.json().catch(() => null)
  const parsed = initSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid input' }, { status: 400 })
  }
  const provider = parsed.data.provider

  const booking = await prisma.booking.findUnique({
    where: { id: parsed.data.bookingId },
    include: { user: { select: { role: true } } },
  })
  if (!booking) {
    return NextResponse.json({ error: 'Booking not found' }, { status: 404 })
  }
  if (!session?.user?.id && isAdminRole(booking.user?.role)) {
    return NextResponse.json({ error: 'Use a customer email address for booking checkout' }, { status: 403 })
  }
  const requestEmail = (parsed.data.passengerEmail ?? '').trim().toLowerCase()
  const bookingEmail = (booking.passengerEmail ?? '').trim().toLowerCase()
  const sessionOwnsBooking = Boolean(session?.user?.id && booking.userId === session.user.id)
  const emailOwnsBooking = Boolean(requestEmail && bookingEmail && requestEmail === bookingEmail)
  if (!sessionOwnsBooking && !emailOwnsBooking) {
    return NextResponse.json({ error: 'Booking not found' }, { status: 404 })
  }

  const rateLimit = await checkRateLimit({
    scope: 'payment-initiate',
    identifier: `${booking.id}:${bookingEmail || requestEmail}:${requestIp(req)}`,
    limit: 10,
    windowMs: 15 * 60 * 1000,
  })
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: 'Too many payment attempts' },
      { status: 429, headers: { 'Retry-After': String(rateLimit.retryAfter) } }
    )
  }

  const email = requestEmail || bookingEmail || `booking-${booking.id}@beninfy.com`
  const origin = new URL(req.url).origin
  const customerName = parsed.data.passengerName || booking.passengerName || session?.user?.name || 'Beninfy Customer'

  if (provider === 'paystack') {
    const configurationError = getPaystackConfigurationError()
    if (configurationError) {
      return NextResponse.json({ error: configurationError }, { status: 503 })
    }

    const secret = getPaystackSecret()
    if (!secret) return NextResponse.json({ error: 'Paystack secret key is not configured' }, { status: 503 })

    // Serialized per booking+provider: concurrent calls reuse one pending session
    // instead of each opening a separate live checkout.
    const paymentSession = await openPaymentSession({
      bookingId: booking.id,
      provider,
      amountNGN: booking.priceNGN,
      currencyCode: 'NGN',
      reference: `BFY-${booking.id.slice(-6).toUpperCase()}-${randomBytes(3).toString('hex').toUpperCase()}`,
      expiresAt: new Date(Date.now() + PAYMENT_SESSION_TTL_MS),
    })

    if (paymentSession.alreadyPaid) {
      return NextResponse.json(
        { error: 'Payment has already been completed', code: 'PAYMENT_ALREADY_COMPLETED' },
        { status: 409 }
      )
    }

    if (!paymentSession.created && paymentSession.payment.providerCheckoutUrl) {
      return NextResponse.json({
        mode: 'paystack_redirect',
        provider: 'paystack',
        reference: paymentSession.payment.reference,
        bookingId: booking.id,
        authorizationUrl: paymentSession.payment.providerCheckoutUrl,
        accessCode: paymentSession.payment.providerAccessCode,
        reused: true,
      })
    }

    const payment = paymentSession.payment
    let paystack: Awaited<ReturnType<typeof initializePaystackTransaction>>
    try {
      paystack = await initializePaystackTransaction({
        secret,
        email,
        amountNGN: payment.amountNGN,
        reference: payment.reference,
        callbackUrl: `${origin}/${parsed.data.locale}/rides/confirmed`,
        metadata: {
          bookingId: booking.id,
          paymentId: payment.id,
          provider: 'paystack',
          customerName,
        },
      })
    } catch (err) {
      await prisma.payment.update({
        where: { id: payment.id },
        data: { status: 'failed' },
      })
      return NextResponse.json(
        { error: err instanceof Error ? err.message : 'Paystack payment initialization failed' },
        { status: 502 }
      )
    }

    await prisma.payment.update({
      where: { id: payment.id },
      data: {
        providerReference: paystack.reference,
        providerCheckoutUrl: paystack.authorizationUrl,
        providerAccessCode: paystack.accessCode,
      },
    })

    return NextResponse.json({
      mode: 'paystack_redirect',
      provider: 'paystack',
      reference: payment.reference,
      bookingId: booking.id,
      authorizationUrl: paystack.authorizationUrl,
      accessCode: paystack.accessCode,
      reused: !paymentSession.created,
    })
  }

  const configurationError = getPaymentConfigurationError()
  if (configurationError) {
    return NextResponse.json({ error: configurationError }, { status: 503 })
  }

  const businessId = getPayOnUsBusinessId()
  if (!businessId) return NextResponse.json({ error: 'PayOnUs business ID is not configured' }, { status: 503 })

  const paymentSession = await openPaymentSession({
    bookingId: booking.id,
    provider,
    amountNGN: booking.priceNGN,
    currencyCode: 'NGN',
    reference: `BFY-${booking.id.slice(-6).toUpperCase()}-${randomBytes(3).toString('hex').toUpperCase()}`,
    expiresAt: new Date(Date.now() + PAYMENT_SESSION_TTL_MS),
  })

  if (paymentSession.alreadyPaid) {
    return NextResponse.json(
      { error: 'Payment has already been completed', code: 'PAYMENT_ALREADY_COMPLETED' },
      { status: 409 }
    )
  }

  return NextResponse.json({
    mode: 'payonus_checkout',
    provider: 'payonus',
    reference: paymentSession.payment.reference,
    bookingId: booking.id,
    reused: !paymentSession.created,
    checkout: {
      businessId,
      amount: paymentSession.payment.amountNGN,
      currency: 'NGN',
      customerEmail: email,
      customerName,
      customerPhone: normalizePayOnUsPhone(parsed.data.passengerPhone || booking.passengerPhone || ''),
      merchantCheckoutReference: paymentSession.payment.reference,
      countryCode: 'NG',
      notificationUrl: `${origin}/api/payments/webhook`,
      redirectUrl: `${origin}/${parsed.data.locale}/rides/confirmed`,
      environment: getPayOnUsEnvironment(),
      paymentMethods: ['card', 'bank', 'palmpay', 'opay'],
    },
  })
}
