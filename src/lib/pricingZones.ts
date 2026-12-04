import type { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'

type PrismaClientLike = typeof prisma | Prisma.TransactionClient

/**
 * The four authoritative Lagos pricing zone identifiers. This list is closed:
 * Admin configuration can assign approved localities to a zone but cannot invent
 * new zones or new geographic coverage.
 */
export const PRICING_ZONE_CODES = ['mainland', 'island', 'extreme-mainland', 'extreme-island'] as const
export type PricingZoneCode = (typeof PRICING_ZONE_CODES)[number]

export type PricingZoneDefinition = {
  code: PricingZoneCode
  label: string
  labelFr: string | null
  sortOrder: number
}

export type GeoPoint = { latitude: number; longitude: number }
export type GeoPolygon = GeoPoint[]

export type PricingLocalityBoundary = {
  zone: PricingZoneCode
  name: string
  polygons: GeoPolygon[]
  properties?: Record<string, unknown>
}

export type PricingZoneConfig = {
  zones: PricingZoneDefinition[]
  /** normalized locality name or alias -> zone code */
  localityZoneIndex: Map<string, PricingZoneCode>
  /** coordinate polygons, extreme localities first */
  localityBoundaries: PricingLocalityBoundary[]
  /** true when loaded from the database rather than the built-in snapshot */
  fromDatabase: boolean
}

export const PRICING_ZONE_SEED: PricingZoneDefinition[] = [
  { code: 'mainland', label: 'Mainland', labelFr: 'Terre ferme', sortOrder: 10 },
  { code: 'island', label: 'Island', labelFr: 'Île', sortOrder: 20 },
  { code: 'extreme-mainland', label: 'Extreme Mainland', labelFr: 'Terre ferme extrême', sortOrder: 30 },
  { code: 'extreme-island', label: 'Extreme Island', labelFr: 'Île extrême', sortOrder: 40 },
]

/**
 * Standard localities that are already part of the approved service area. These
 * reproduce the current code-level classification as database configuration.
 *
 * The bare "Lagos" locality is intentionally not seeded: a generic Lagos address
 * does not carry enough evidence to choose a zone and must be clarified instead
 * of silently defaulting to Mainland.
 */
export const STANDARD_LOCALITY_SEED: Array<{ name: string; zone: PricingZoneCode; aliases?: string[] }> = [
  { name: 'Ikeja', zone: 'mainland' },
  { name: 'Badagry', zone: 'mainland' },
  { name: 'Yaba', zone: 'mainland' },
  { name: 'Surulere', zone: 'mainland' },
  { name: 'Gbagada', zone: 'mainland' },
  { name: 'Maryland', zone: 'mainland' },
  { name: 'Ikorodu', zone: 'mainland' },
  { name: 'Lekki', zone: 'island' },
  { name: 'Victoria Island', zone: 'island', aliases: ['VI'] },
  { name: 'Ikoyi', zone: 'island' },
  { name: 'Lagos Island', zone: 'island' },
  { name: 'Ajah', zone: 'island' },
  { name: 'Oniru', zone: 'island' },
  { name: 'Banana Island', zone: 'island' },
]

/**
 * The seven approved Extreme localities, supplied by the business owner. Names
 * are exact; no aliases, boundaries, or fares are invented here. The Extreme
 * route/vehicle fares are configured separately by management. Admins may manage
 * aliases for these localities through the existing Admin pricing interface.
 */
export const APPROVED_EXTREME_LOCALITIES: Array<{
  name: string
  zone: Extract<PricingZoneCode, 'extreme-mainland' | 'extreme-island'>
}> = [
  { name: 'Sangotedo', zone: 'extreme-island' },
  { name: 'Awoyaya', zone: 'extreme-island' },
  { name: 'Lakowe', zone: 'extreme-island' },
  { name: 'Magodo', zone: 'extreme-mainland' },
  { name: 'Sango Otta', zone: 'extreme-mainland' },
  { name: 'Berger', zone: 'extreme-mainland' },
  { name: 'Mowe', zone: 'extreme-mainland' },
]

const APPROVED_EXTREME_LOCALITY_ZONE = new Map<string, PricingZoneCode>(
  APPROVED_EXTREME_LOCALITIES.map((locality) => [
    normalizeLocalityName(locality.name),
    locality.zone,
  ])
)

/**
 * The approved zone for an acknowledged Extreme locality, or null if the name is
 * not one of the seven approved Extreme localities. Used so that a deactivated
 * Extreme locality fails closed instead of silently downgrading to a cheaper
 * standard/geometric zone.
 */
export function approvedExtremeZoneForLocality(
  localityName: string | null | undefined
): PricingZoneCode | null {
  const normalized = normalizeLocalityName(localityName)
  if (!normalized) return null
  return APPROVED_EXTREME_LOCALITY_ZONE.get(normalized) ?? null
}

/**
 * Folds a locality name into a stable comparison key: diacritics removed,
 * punctuation and hyphens collapsed to spaces, trimmed and lower-cased.
 */
export function normalizeLocalityName(value: string | null | undefined): string {
  return (value ?? '')
    .trim()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .toLowerCase()
}

/** Zones ordered so Extreme takes precedence over standard classification. */
const ZONE_PRECEDENCE: Record<PricingZoneCode, number> = {
  'extreme-island': 0,
  'extreme-mainland': 0,
  island: 1,
  mainland: 1,
}

export function isExtremePricingZone(code: PricingZoneCode): boolean {
  return code === 'extreme-mainland' || code === 'extreme-island'
}

export function isPricingZoneCode(value: unknown): value is PricingZoneCode {
  return typeof value === 'string' && (PRICING_ZONE_CODES as readonly string[]).includes(value)
}

export function pricingZoneDefinition(
  code: PricingZoneCode,
  zones: PricingZoneDefinition[] = PRICING_ZONE_SEED
): PricingZoneDefinition {
  return zones.find((zone) => zone.code === code) ?? PRICING_ZONE_SEED.find((zone) => zone.code === code)!
}

type LocalitySnapshotInput = {
  name: string
  zone: string
  aliases: string[]
  boundary?: PricingLocalityBoundary['polygons']
  properties?: Record<string, unknown>
}

function buildSnapshot(
  zones: PricingZoneDefinition[],
  localities: LocalitySnapshotInput[],
  fromDatabase: boolean
): PricingZoneConfig {
  const index = new Map<string, PricingZoneCode>()
  const localityBoundaries: PricingLocalityBoundary[] = []
  for (const locality of localities) {
    if (!isPricingZoneCode(locality.zone)) continue
    const keys = [locality.name, ...locality.aliases]
    for (const key of keys) {
      const normalized = normalizeLocalityName(key)
      if (!normalized || index.has(normalized)) continue
      index.set(normalized, locality.zone)
    }
    if (locality.boundary && locality.boundary.length > 0) {
      localityBoundaries.push({
        zone: locality.zone,
        name: locality.name,
        polygons: locality.boundary,
        properties: locality.properties,
      })
    }
  }
  localityBoundaries.sort((a, b) => ZONE_PRECEDENCE[a.zone] - ZONE_PRECEDENCE[b.zone])
  return { zones, localityZoneIndex: index, localityBoundaries, fromDatabase }
}

export function defaultPricingZoneConfig(): PricingZoneConfig {
  return buildSnapshot(
    PRICING_ZONE_SEED,
    [
      ...STANDARD_LOCALITY_SEED.map((locality) => ({
        name: locality.name,
        zone: locality.zone,
        aliases: locality.aliases ?? [],
      })),
      ...APPROVED_EXTREME_LOCALITIES.map((locality) => ({
        name: locality.name,
        zone: locality.zone,
        aliases: [],
      })),
    ],
    false
  )
}

const CACHE_TTL_MS = 10_000
let cachedConfig: PricingZoneConfig | null = null
let cachedAt = 0

export function getCachedPricingZoneConfig(): PricingZoneConfig {
  return cachedConfig ?? defaultPricingZoneConfig()
}

/** Publishes a freshly loaded configuration and refreshes the cache timestamp. */
export function setPricingZoneCache(config: PricingZoneConfig) {
  cachedConfig = config
  cachedAt = Date.now()
}

export function invalidatePricingZoneCache() {
  cachedConfig = null
  cachedAt = 0
}

function parseLocalityBoundary(raw: unknown): GeoPolygon[] | undefined {
  if (!raw || !Array.isArray(raw)) return undefined
  const polygons: GeoPolygon[] = []
  for (const candidate of raw) {
    if (!Array.isArray(candidate)) continue
    const polygon: GeoPoint[] = []
    for (const point of candidate) {
      if (!point || typeof point !== 'object') continue
      const { latitude, longitude } = point as { latitude?: unknown; longitude?: unknown }
      if (typeof latitude !== 'number' || typeof longitude !== 'number') continue
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) continue
      polygon.push({ latitude, longitude })
    }
    if (polygon.length >= 3) polygons.push(polygon)
  }
  return polygons.length > 0 ? polygons : undefined
}

export function pointInGeoPolygon(point: GeoPoint, polygon: GeoPolygon) {
  let inside = false
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].longitude
    const yi = polygon[i].latitude
    const xj = polygon[j].longitude
    const yj = polygon[j].latitude
    const intersects =
      yi > point.latitude !== yj > point.latitude &&
      point.longitude < ((xj - xi) * (point.latitude - yi)) / (yj - yi) + xi
    if (intersects) inside = !inside
  }
  return inside
}

/**
 * Resolves a coordinate to the most specific configured locality. Approved Extreme
 * locality boundaries are checked first so they always take precedence over the
 * standard zone classification.
 */
export function resolveCoordinatePricingZone(
  point: GeoPoint | null | undefined,
  config: PricingZoneConfig = getCachedPricingZoneConfig()
): LocalityZoneResolution | null {
  if (!point) return null
  if (!Number.isFinite(point.latitude) || !Number.isFinite(point.longitude)) return null
  if (point.latitude < -90 || point.latitude > 90) return null
  if (point.longitude < -180 || point.longitude > 180) return null
  for (const locality of config.localityBoundaries) {
    if (locality.polygons.some((polygon) => pointInGeoPolygon(point, polygon))) {
      return { zone: locality.zone, matchedLocality: locality.name, matchedByAlias: false }
    }
  }
  return null
}

/**
 * Resolves a full address: coordinate evidence wins, otherwise a specific
 * locality/alias name is required. A bare "Lagos" with no evidence resolves to
 * null so callers must request clarification instead of defaulting to Mainland.
 */
export function resolvePricingZoneFromAddress(
  input: { locality?: string | null; point?: GeoPoint | null },
  config: PricingZoneConfig = getCachedPricingZoneConfig()
): LocalityZoneResolution | null {
  return (
    resolveCoordinatePricingZone(input.point, config) ??
    resolveLocalityPricingZone(input.locality, config)
  )
}

/**
 * Loads the database-backed zone configuration. Falls back to the built-in
 * snapshot when the tables are unavailable so the pricing engine always has a
 * closed, non-invented configuration.
 */
export async function loadPricingZoneConfig(
  client: PrismaClientLike = prisma,
  { force = false }: { force?: boolean } = {}
): Promise<PricingZoneConfig> {
  if (!force && cachedConfig && Date.now() - cachedAt < CACHE_TTL_MS) return cachedConfig

  const [zones, localities] = await Promise.all([
    client.pricingZone.findMany({
      orderBy: { sortOrder: 'asc' },
      select: { code: true, label: true, labelFr: true, sortOrder: true, active: true },
    }),
    client.pricingLocality.findMany({
      where: { active: true },
      select: {
        name: true,
        zoneCode: true,
        aliases: { select: { alias: true } },
        boundary: true,
      },
    }),
  ])

  const activeZones = zones
    .filter((zone) => zone.active && isPricingZoneCode(zone.code))
    .map((zone) => ({
      code: zone.code as PricingZoneCode,
      label: zone.label,
      labelFr: zone.labelFr,
      sortOrder: zone.sortOrder,
    }))

  const config =
    activeZones.length > 0
      ? buildSnapshot(
          activeZones,
          localities
            .filter((locality) => isPricingZoneCode(locality.zoneCode))
            .map((locality) => ({
              name: locality.name,
              zone: locality.zoneCode,
              aliases: locality.aliases.map((entry) => entry.alias),
              boundary: parseLocalityBoundary(locality.boundary),
            })),
          true
        )
      : defaultPricingZoneConfig()

  cachedConfig = config
  cachedAt = Date.now()
  return config
}

export type LocalityZoneResolution = {
  zone: PricingZoneCode
  matchedLocality: string
  matchedByAlias: boolean
}

/**
 * Resolves a locality name (or alias) to a pricing zone. More specific localities
 * win, so an approved Extreme locality always resolves to its Extreme zone.
 */
export function resolveLocalityPricingZone(
  localityName: string | null | undefined,
  config: PricingZoneConfig = getCachedPricingZoneConfig()
): LocalityZoneResolution | null {
  const normalized = normalizeLocalityName(localityName)
  if (!normalized) return null
  const zone = config.localityZoneIndex.get(normalized)
  if (!zone) return null
  return {
    zone,
    matchedLocality: normalized,
    matchedByAlias: config.localityZoneIndex.get(normalized) !== undefined,
  }
}

/** Sorts two coincident zone matches so the Extreme classification wins. */
export function preferredPricingZone(
  a: PricingZoneCode | null,
  b: PricingZoneCode | null
): PricingZoneCode | null {
  if (!a) return b
  if (!b) return a
  return ZONE_PRECEDENCE[a] <= ZONE_PRECEDENCE[b] ? a : b
}

export type PricingZoneSeedConflict = {
  name: string
  expectedZone: PricingZoneCode
  existingZone: string
  kind: 'zone_mismatch' | 'alias_taken'
}

export type PricingZoneSeedResult = {
  zonesCreated: number
  localitiesCreated: number
  aliasesCreated: number
  /** Existing configuration that differs from the approved seed. Never overwritten. */
  conflicts: PricingZoneSeedConflict[]
}

/**
 * Seeds the four zones and the approved localities. Idempotent and
 * non-destructive: existing rows (including administrator-managed records) are
 * preserved. When an approved locality already exists under a different zone, it
 * is reported as a conflict instead of being silently overwritten.
 */
export async function ensureDefaultPricingZones(
  client: PrismaClientLike = prisma
): Promise<PricingZoneSeedResult> {
  let zonesCreated = 0
  for (const zone of PRICING_ZONE_SEED) {
    const existing = await client.pricingZone.findUnique({ where: { code: zone.code } })
    if (existing) continue
    await client.pricingZone.create({
      data: {
        code: zone.code,
        label: zone.label,
        labelFr: zone.labelFr,
        sortOrder: zone.sortOrder,
      },
    })
    zonesCreated += 1
  }

  const localities = [
    ...STANDARD_LOCALITY_SEED.map((locality) => ({
      name: locality.name,
      zone: locality.zone,
      aliases: locality.aliases ?? [],
      notes: 'Seeded from approved Beninfy Lagos locality configuration',
    })),
    ...APPROVED_EXTREME_LOCALITIES.map((locality) => ({
      name: locality.name,
      zone: locality.zone,
      aliases: [] as string[],
      notes: 'Seeded from the approved Extreme locality configuration',
    })),
  ]

  let localitiesCreated = 0
  let aliasesCreated = 0
  const conflicts: PricingZoneSeedConflict[] = []
  for (const locality of localities) {
    const normalized = normalizeLocalityName(locality.name)
    if (!normalized) continue
    const existing = await client.pricingLocality.findUnique({ where: { normalized } })
    if (existing) {
      // Preserve the administrator-managed record; report a zone mismatch rather
      // than silently overwriting it.
      if (existing.zoneCode !== locality.zone) {
        conflicts.push({
          name: locality.name,
          expectedZone: locality.zone,
          existingZone: existing.zoneCode,
          kind: 'zone_mismatch',
        })
      }
      continue
    }
    const created = await client.pricingLocality.create({
      data: {
        name: locality.name,
        normalized,
        zoneCode: locality.zone,
        notes: locality.notes,
      },
    })
    localitiesCreated += 1
    for (const alias of locality.aliases) {
      const aliasNormalized = normalizeLocalityName(alias)
      if (!aliasNormalized || aliasNormalized === normalized) continue
      const taken = await client.pricingLocalityAlias.findUnique({
        where: { normalized: aliasNormalized },
      })
      if (taken) {
        conflicts.push({
          name: locality.name,
          expectedZone: locality.zone,
          existingZone: taken.localityId,
          kind: 'alias_taken',
        })
        continue
      }
      await client.pricingLocalityAlias.create({
        data: { localityId: created.id, alias, normalized: aliasNormalized },
      })
      aliasesCreated += 1
    }
  }

  if (zonesCreated || localitiesCreated || aliasesCreated) invalidatePricingZoneCache()
  if (conflicts.length > 0) {
    console.warn('Pricing zone seed conflicts (existing records preserved)', conflicts)
  }
  return { zonesCreated, localitiesCreated, aliasesCreated, conflicts }
}
