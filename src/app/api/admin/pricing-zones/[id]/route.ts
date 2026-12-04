import { NextResponse } from 'next/server'
import { z } from 'zod'
import { requireAdminPermission } from '@/lib/admin'
import { writeAuditLog } from '@/lib/auditLog'
import { prisma } from '@/lib/prisma'
import {
  PRICING_ZONE_CODES,
  invalidatePricingZoneCache,
  loadPricingZoneConfig,
  normalizeLocalityName,
} from '@/lib/pricingZones'

const patchSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  zone: z.enum(PRICING_ZONE_CODES).optional(),
  aliases: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
  notes: z.string().trim().max(500).nullable().optional(),
  active: z.boolean().optional(),
})

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const guard = await requireAdminPermission('pricing')
  if (!guard.ok) return guard.response
  const { id } = await params
  const body = await req.json().catch(() => null)
  const parsed = patchSchema.safeParse(body)
  if (!parsed.success)
    return NextResponse.json({ error: 'Invalid input', issues: parsed.error.flatten() }, { status: 400 })

  const current = await prisma.pricingLocality.findUnique({
    where: { id },
    include: { aliases: true },
  })
  if (!current) return NextResponse.json({ error: 'Locality not found' }, { status: 404 })

  const name = parsed.data.name ?? current.name
  const normalized = normalizeLocalityName(name)
  if (!normalized) return NextResponse.json({ error: 'Locality name is invalid' }, { status: 400 })

  if (normalized !== current.normalized) {
    const nameConflict =
      (await prisma.pricingLocality.findUnique({ where: { normalized } })) ??
      (await prisma.pricingLocalityAlias.findUnique({ where: { normalized } }))
    if (nameConflict) {
      return NextResponse.json(
        { error: 'A locality or alias already uses this name' },
        { status: 409 }
      )
    }
  }

  const aliasInputs = (parsed.data.aliases ?? current.aliases.map((alias) => alias.alias))
    .map((alias) => alias.trim())
    .filter(Boolean)
    .map((alias) => ({ alias, normalized: normalizeLocalityName(alias) }))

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
    const owner = await prisma.pricingLocalityAlias.findUnique({
      where: { normalized: alias.normalized },
    })
    if (owner && owner.localityId !== id) {
      return NextResponse.json(
        { error: `Alias "${alias.alias}" is already assigned to another locality` },
        { status: 409 }
      )
    }
  }

  try {
    const locality = await prisma.$transaction(async (tx) => {
      await tx.pricingLocality.update({
        where: { id },
        data: {
          name,
          normalized,
          zoneCode: parsed.data.zone ?? current.zoneCode,
          notes: Object.hasOwn(parsed.data, 'notes') ? parsed.data.notes : current.notes,
          active: parsed.data.active ?? current.active,
        },
      })

      await tx.pricingLocalityAlias.deleteMany({ where: { localityId: id } })
      const uniqueAliases = aliasInputs.filter(
        (alias) => alias.normalized && alias.normalized !== normalized
      )
      if (uniqueAliases.length > 0) {
        await tx.pricingLocalityAlias.createMany({
          data: uniqueAliases.map((alias) => ({
            localityId: id,
            alias: alias.alias,
            normalized: alias.normalized,
          })),
          skipDuplicates: true,
        })
      }

      return tx.pricingLocality.findUniqueOrThrow({
        where: { id },
        include: { aliases: true },
      })
    })

    invalidatePricingZoneCache()
    await loadPricingZoneConfig(prisma, { force: true })

    await writeAuditLog({
      session: guard.session,
      req,
      action: 'update',
      entityType: 'pricing_locality',
      entityId: locality.id,
      metadata: {
        before: {
          name: current.name,
          zone: current.zoneCode,
          aliases: current.aliases.map((alias) => alias.alias),
          active: current.active,
        },
        after: {
          name: locality.name,
          zone: locality.zoneCode,
          aliases: locality.aliases.map((alias) => alias.alias),
          active: locality.active,
        },
      },
    })

    return NextResponse.json({ locality })
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'P2002') {
      return NextResponse.json({ error: 'A locality or alias already uses this name' }, { status: 409 })
    }
    throw error
  }
}
