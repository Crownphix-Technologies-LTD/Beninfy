import { NextResponse } from 'next/server'
import { z } from 'zod'
import { requireAdminPermission } from '@/lib/admin'
import { writeAuditLog } from '@/lib/auditLog'
import { prisma } from '@/lib/prisma'
import {
  PRICING_ZONE_CODES,
  ensureDefaultPricingZones,
  invalidatePricingZoneCache,
  loadPricingZoneConfig,
  normalizeLocalityName,
  resolveCoordinatePricingZone,
  resolveLocalityPricingZone,
} from '@/lib/pricingZones'

const zoneCode = z.enum(PRICING_ZONE_CODES)

const createSchema = z.object({
  name: z.string().trim().min(1).max(80),
  zone: zoneCode,
  aliases: z.array(z.string().trim().min(1).max(80)).max(20).optional().default([]),
  notes: z.string().trim().max(500).nullable().optional(),
  active: z.boolean().optional().default(true),
})

export async function GET() {
  const guard = await requireAdminPermission('pricing')
  if (!guard.ok) return guard.response
  await ensureDefaultPricingZones()
  const [zones, localities] = await Promise.all([
    prisma.pricingZone.findMany({ orderBy: { sortOrder: 'asc' } }),
    prisma.pricingLocality.findMany({
      orderBy: [{ zoneCode: 'asc' }, { name: 'asc' }],
      include: { aliases: { select: { id: true, alias: true }, orderBy: { alias: 'asc' } } },
    }),
  ])
  return NextResponse.json({ zones, localities })
}

export async function POST(req: Request) {
  const guard = await requireAdminPermission('pricing')
  if (!guard.ok) return guard.response
  const body = await req.json().catch(() => null)
  const parsed = createSchema.safeParse(body)
  if (!parsed.success)
    return NextResponse.json({ error: 'Invalid input', issues: parsed.error.flatten() }, { status: 400 })

  const name = parsed.data.name.trim()
  const normalized = normalizeLocalityName(name)
  if (!normalized) return NextResponse.json({ error: 'Locality name is invalid' }, { status: 400 })

  const aliasInputs = parsed.data.aliases
    .map((alias) => alias.trim())
    .filter(Boolean)
    .map((alias) => ({ alias, normalized: normalizeLocalityName(alias) }))

  const conflict =
    (await prisma.pricingLocality.findUnique({ where: { normalized } })) ??
    (await prisma.pricingLocalityAlias.findUnique({ where: { normalized } }))
  if (conflict) {
    return NextResponse.json(
      { error: 'A locality or alias already uses this name', conflictingNormalized: normalized },
      { status: 409 }
    )
  }

  const seen = new Set<string>([normalized])
  for (const alias of aliasInputs) {
    if (!alias.normalized) continue
    if (seen.has(alias.normalized)) {
      return NextResponse.json(
        { error: `Duplicate alias "${alias.alias}" in request` },
        { status: 409 }
      )
    }
    seen.add(alias.normalized)
    const existing = await prisma.pricingLocalityAlias.findUnique({
      where: { normalized: alias.normalized },
    })
    if (existing) {
      return NextResponse.json(
        { error: `Alias "${alias.alias}" is already assigned to another locality` },
        { status: 409 }
      )
    }
  }

  try {
    const locality = await prisma.$transaction(async (tx) => {
      const created = await tx.pricingLocality.create({
        data: {
          name,
          normalized,
          zoneCode: parsed.data.zone,
          notes: parsed.data.notes ?? null,
          active: parsed.data.active,
        },
      })
      if (aliasInputs.length > 0) {
        await tx.pricingLocalityAlias.createMany({
          data: aliasInputs
            .filter((alias) => alias.normalized && alias.normalized !== normalized)
            .map((alias) => ({
              localityId: created.id,
              alias: alias.alias,
              normalized: alias.normalized,
            })),
          skipDuplicates: true,
        })
      }
      return tx.pricingLocality.findUniqueOrThrow({
        where: { id: created.id },
        include: { aliases: true },
      })
    })

    invalidatePricingZoneCache()
    await loadPricingZoneConfig(prisma, { force: true })

    await writeAuditLog({
      session: guard.session,
      req,
      action: 'create',
      entityType: 'pricing_locality',
      entityId: locality.id,
      metadata: {
        name: locality.name,
        normalized: locality.normalized,
        zone: locality.zoneCode,
        aliases: locality.aliases.map((alias) => alias.alias),
      },
    })

    return NextResponse.json({ locality }, { status: 201 })
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'P2002') {
      return NextResponse.json({ error: 'A locality or alias already uses this name' }, { status: 409 })
    }
    throw error
  }
}

const previewSchema = z.object({
  locality: z.string().trim().max(120).optional().nullable(),
  latitude: z.number().min(-90).max(90).optional().nullable(),
  longitude: z.number().min(-180).max(180).optional().nullable(),
})

/** Resolves the pricing zone an address would receive, for Admin verification. */
export async function PUT(req: Request) {
  const guard = await requireAdminPermission('pricing')
  if (!guard.ok) return guard.response
  const body = await req.json().catch(() => null)
  const parsed = previewSchema.safeParse(body)
  if (!parsed.success)
    return NextResponse.json({ error: 'Invalid input', issues: parsed.error.flatten() }, { status: 400 })

  const config = await loadPricingZoneConfig(prisma, { force: true })
  const point =
    typeof parsed.data.latitude === 'number' && typeof parsed.data.longitude === 'number'
      ? { latitude: parsed.data.latitude, longitude: parsed.data.longitude }
      : null
  const coordinateMatch = resolveCoordinatePricingZone(point, config)
  const localityMatch = resolveLocalityPricingZone(parsed.data.locality, config)
  // Mirror the production resolver: coordinates first, then a specific locality.
  const resolved = coordinateMatch ?? localityMatch

  return NextResponse.json({
    resolvedZone: resolved ? `lagos_${resolved.zone.replace(/-/g, '_')}` : null,
    pricingScope: resolved?.zone ?? null,
    matchedBy: coordinateMatch ? 'coordinates' : localityMatch ? 'locality' : null,
    matchedLocality: coordinateMatch?.matchedLocality ?? null,
    requiresClarification: resolved === null,
  })
}
