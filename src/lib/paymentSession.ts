import type { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'

type PrismaClientLike = typeof prisma | Prisma.TransactionClient

export type OpenedPaymentSession = {
  created: boolean
  /** A payment for this booking was already settled successfully. */
  alreadyPaid?: boolean
  payment: {
    id: string
    bookingId: string | null
    amountNGN: number
    status: string
    reference: string
    provider: string
    providerReference: string | null
    providerCheckoutUrl: string | null
    providerAccessCode: string | null
    currencyCode: string
    checkoutAmount: number | null
    expiresAt: Date | null
    paidAt: Date | null
    failureCode: string | null
    createdAt: Date
    updatedAt: Date
  }
}

/**
 * Gets or creates the single active pending payment row for a booking, across all
 * providers.
 *
 * Concurrent callers (double submit, retries, provider switching, multiple
 * instances) are serialized with a Postgres transaction advisory lock keyed by the
 * booking, so at most one *payable* session exists at a time:
 *  - same provider + live session  -> reuse it;
 *  - different provider + live pending session -> supersede it (marked failed with
 *    `PAYMENT_SUPERSEDED`) so the customer cannot be charged twice by two open
 *    checkouts, then open the new provider session.
 *
 * The lock is held only for the find-or-create step; provider network calls happen
 * afterwards.
 */
export async function openPaymentSession(
  {
    bookingId,
    provider,
    amountNGN,
    currencyCode,
    reference,
    expiresAt,
  }: {
    bookingId: string
    provider: string
    amountNGN: number
    currencyCode: string
    reference: string
    expiresAt: Date | null
  },
  client: PrismaClientLike = prisma
): Promise<OpenedPaymentSession> {
  if ('$transaction' in client) {
    return client.$transaction(
      (tx) => openPaymentSessionInTransaction(tx, { bookingId, provider, amountNGN, currencyCode, reference, expiresAt }),
      { isolationLevel: 'ReadCommitted' }
    )
  }
  return openPaymentSessionInTransaction(client, {
    bookingId,
    provider,
    amountNGN,
    currencyCode,
    reference,
    expiresAt,
  })
}

async function openPaymentSessionInTransaction(
  tx: Prisma.TransactionClient,
  {
    bookingId,
    provider,
    amountNGN,
    currencyCode,
    reference,
    expiresAt,
  }: {
    bookingId: string
    provider: string
    amountNGN: number
    currencyCode: string
    reference: string
    expiresAt: Date | null
  }
): Promise<OpenedPaymentSession> {
  // Serialize concurrent initialization for the whole booking (all providers).
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`pay:booking:${bookingId}`}, 0))`

  const now = new Date()

  // A booking already paid on any provider must never open another payable
  // session (this is the cross-provider double-charge guard).
  const paid = await tx.payment.findFirst({
    where: { bookingId, status: 'paid' },
    orderBy: { createdAt: 'desc' },
  })
  if (paid) {
    return { created: false, alreadyPaid: true, payment: paid }
  }

  // Any live pending session for this provider is reused as-is.
  const sameProviderPending = await tx.payment.findFirst({
    where: {
      bookingId,
      provider,
      status: 'pending',
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
    orderBy: { createdAt: 'desc' },
  })
  if (sameProviderPending) {
    return { created: false, payment: sameProviderPending }
  }

  // A different provider already has a live payable session for this booking.
  // Supersede it so provider switching cannot leave two payable checkouts open.
  await tx.payment.updateMany({
    where: {
      bookingId,
      status: 'pending',
      provider: { not: provider },
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
    data: { status: 'failed', failureCode: 'PAYMENT_SUPERSEDED' },
  })

  // Expire stale pending rows for this provider before opening a new one so
  // history stays truthful and stale sessions cannot be paid.
  await tx.payment.updateMany({
    where: {
      bookingId,
      provider,
      status: 'pending',
      expiresAt: { lte: now },
    },
    data: { status: 'failed', failureCode: 'PAYMENT_EXPIRED' },
  })

  const payment = await tx.payment.create({
    data: {
      bookingId,
      amountNGN,
      status: 'pending',
      reference,
      provider,
      currencyCode,
      checkoutAmount: amountNGN,
      expiresAt,
    },
  })
  return { created: true, payment }
}
