import type { Route } from '@/types'
import type { MobileErrorCode } from '@/lib/mobile/errors'
import type { LagosPickupArea } from '@/data/pricing'
import {
  approvedExtremeZoneForLocality,
  getCachedPricingZoneConfig,
  pricingZoneDefinition,
  resolveCoordinatePricingZone,
  resolveLocalityPricingZone,
  type PricingZoneCode,
  type PricingZoneConfig,
} from '@/lib/pricingZones'

export type RouteLocationBoundaryInput = {
  city?: string | null
  country?: string | null
  countryCode?: string | null
  latitude?: number | null
  longitude?: number | null
}

export type RouteLocationBoundaryResult =
  | { ok: true; metadata: RouteServiceAreaValidationMetadata }
  | {
      ok: false
      code: Extract<
        MobileErrorCode,
        'PICKUP_OUTSIDE_ROUTE_CITY' | 'DESTINATION_OUTSIDE_ROUTE_CITY' | 'LOCATION_CITY_UNRESOLVED'
      >
      message: string
      details: {
        field: 'pickup' | 'destination'
        expectedCity: string
        expectedCountry: string | null
        expectedCountryCode: string | null
        resolvedCity: string | null
        resolvedCountry: string | null
        resolvedCountryCode: string | null
      }
    }

export type RouteServiceArea = {
  city: string
  countryCode: string
  acceptedLocalities: string[]
  boundary?: GeoPolygon[]
  fareZones?: RouteFareZoneDefinition[]
}

export type RouteServiceAreaMatch = {
  serviceArea: {
    city: string
    countryCode: string
  }
  resolvedLocality: string
  resolvedCountry: string | null
  resolvedCountryCode: string | null
  latitude?: number | null
  longitude?: number | null
}

export type LagosPickupFareZone = {
  code: string
  label: string
  pricingScope: LagosPickupArea
}

type GeoPoint = {
  latitude: number
  longitude: number
}

type GeoPolygon = GeoPoint[]

type RouteFareZoneDefinition = LagosPickupFareZone & {
  boundary: GeoPolygon[]
}

export type RouteServiceAreaValidationMetadata = {
  pickupServiceArea: RouteServiceAreaMatch
  destinationServiceArea: RouteServiceAreaMatch
  /** Lagos zone when Lagos is the pickup endpoint (legacy, origin-specific). */
  pickupFareZone: LagosPickupFareZone | null
  /** Lagos zone when Lagos is the destination endpoint. */
  destinationFareZone: LagosPickupFareZone | null
  /** Authoritative zone actually used for pricing, from whichever endpoint is Lagos. */
  applicableFareZone: LagosPickupFareZone | null
  /** Which journey end supplied the authoritative zone. */
  pricingEnd: 'pickup' | 'destination' | null
}

export type RouteFareZoneResolution = {
  pickupFareZone: LagosPickupFareZone | null
  destinationFareZone: LagosPickupFareZone | null
  applicableFareZone: LagosPickupFareZone | null
  pricingEnd: 'pickup' | 'destination' | null
}

const CITY_ALIASES: Record<string, string> = {
  lome: 'lome',
  'porto novo': 'porto novo',
  portonovo: 'porto novo',
  'porto-novo': 'porto novo',
  kpalime: 'kpalime',
}

const LAGOS_ISLAND_BOUNDARY: GeoPolygon = [
  { latitude: 6.5, longitude: 3.33 },
  { latitude: 6.5, longitude: 4.22 },
  { latitude: 6.28, longitude: 4.22 },
  { latitude: 6.28, longitude: 3.33 },
]

const LAGOS_SERVICE_BOUNDARY: GeoPolygon = [
  { latitude: 6.8, longitude: 2.75 },
  { latitude: 6.8, longitude: 4.25 },
  { latitude: 6.25, longitude: 4.25 },
  { latitude: 6.25, longitude: 2.75 },
]

const SERVICE_AREAS: Record<string, RouteServiceArea> = {
  lagos: {
    city: 'Lagos',
    countryCode: 'NG',
    boundary: [LAGOS_SERVICE_BOUNDARY],
    fareZones: [
      {
        code: 'lagos_island',
        label: 'Island',
        pricingScope: 'island',
        boundary: [LAGOS_ISLAND_BOUNDARY],
      },
    ],
    acceptedLocalities: [
      'Lagos',
      'Ikeja',
      'Lekki',
      'Badagry',
      'Ikorodu',
      'Yaba',
      'Surulere',
      'Gbagada',
      'Maryland',
      'Victoria Island',
      'Ikoyi',
      'Lagos Island',
      'Ajah',
      'Oniru',
      'Banana Island',
    ],
  },
  cotonou: {
    city: 'Cotonou',
    countryCode: 'BJ',
    acceptedLocalities: ['Cotonou'],
  },
  'porto novo': {
    city: 'Porto Novo',
    countryCode: 'BJ',
    acceptedLocalities: ['Porto Novo', 'Porto-Novo'],
  },
  ouidah: {
    city: 'Ouidah',
    countryCode: 'BJ',
    acceptedLocalities: ['Ouidah'],
  },
  lome: {
    city: 'Lomé',
    countryCode: 'TG',
    acceptedLocalities: ['Lomé', 'Lome'],
  },
  aneho: {
    city: 'Aneho',
    countryCode: 'TG',
    acceptedLocalities: ['Aneho', 'Aného'],
  },
  kpalime: {
    city: 'Kpalime',
    countryCode: 'TG',
    acceptedLocalities: ['Kpalime', 'Kpalimé'],
  },
  accra: {
    city: 'Accra',
    countryCode: 'GH',
    acceptedLocalities: ['Accra'],
  },
}

export function lagosPickupFareZone(
  zone: PricingZoneCode,
  config?: PricingZoneConfig
): LagosPickupFareZone {
  const definition = pricingZoneDefinition(zone, config?.zones)
  return {
    code: `lagos_${zone.replace(/-/g, '_')}`,
    label: definition.label,
    pricingScope: zone,
  }
}

const ROUTE_COUNTRY_CODES: Record<string, string> = {
  nigeria: 'NG',
  benin: 'BJ',
  'benin republic': 'BJ',
  togo: 'TG',
  ghana: 'GH',
}

function fold(value: string | null | undefined) {
  return (value ?? '')
    .trim()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .toLowerCase()
}

export function normalizeSupportedRouteCity(value: string | null | undefined) {
  const normalized = fold(value)
  return CITY_ALIASES[normalized] ?? normalized
}

export function normalizeSupportedCountryCode({
  country,
  countryCode,
}: {
  country?: string | null
  countryCode?: string | null
}) {
  const code = countryCode?.trim().toUpperCase()
  if (code) return code
  const normalizedCountry = fold(country)
  return ROUTE_COUNTRY_CODES[normalizedCountry] ?? null
}

export function expectedCountryCodeForRouteCountry(country: string | null | undefined) {
  return normalizeSupportedCountryCode({ country })
}

export function getRouteServiceArea(city: string | null | undefined) {
  const key = normalizeSupportedRouteCity(city)
  return SERVICE_AREAS[key] ?? null
}

export function locationMatchesRouteServiceArea({
  field,
  expectedCity,
  expectedCountry,
  location,
}: {
  field: 'pickup' | 'destination'
  expectedCity: string
  expectedCountry: string | null
  location: RouteLocationBoundaryInput | null | undefined
}):
  | { ok: true; match: RouteServiceAreaMatch }
  | Extract<RouteLocationBoundaryResult, { ok: false }> {
  const serviceArea = getRouteServiceArea(expectedCity)
  const expectedCountryCode =
    serviceArea?.countryCode ?? expectedCountryCodeForRouteCountry(expectedCountry)
  const resolvedCity = location?.city?.trim() || null
  const resolvedCountry = location?.country?.trim() || null
  const resolvedCountryCode = normalizeSupportedCountryCode({
    country: location?.country,
    countryCode: location?.countryCode,
  })
  const coordinates = coordinatesFromLocation(location)
  const details = {
    field,
    expectedCity,
    expectedCountry,
    expectedCountryCode,
    resolvedCity,
    resolvedCountry,
    resolvedCountryCode,
  }

  if (expectedCountryCode && resolvedCountryCode && expectedCountryCode !== resolvedCountryCode) {
    return {
      ok: false,
      code: field === 'pickup' ? 'PICKUP_OUTSIDE_ROUTE_CITY' : 'DESTINATION_OUTSIDE_ROUTE_CITY',
      message:
        field === 'pickup'
          ? `Your pickup location must be within the ${expectedCity} service area`
          : `Your destination must be within the ${expectedCity} service area`,
      details,
    }
  }

  if (coordinates && serviceArea?.boundary) {
    const belongsToGeographicServiceArea = serviceArea.boundary.some((polygon) =>
      pointInPolygon(coordinates, polygon)
    )

    if (!belongsToGeographicServiceArea) {
      return {
        ok: false,
        code: field === 'pickup' ? 'PICKUP_OUTSIDE_ROUTE_CITY' : 'DESTINATION_OUTSIDE_ROUTE_CITY',
        message:
          field === 'pickup'
            ? `Your pickup location must be within the ${expectedCity} service area`
            : `Your destination must be within the ${expectedCity} service area`,
        details,
      }
    }

    return {
      ok: true,
      match: {
        serviceArea: {
          city: serviceArea.city,
          countryCode: expectedCountryCode ?? '',
        },
        resolvedLocality: resolvedCity ?? serviceArea.city,
        resolvedCountry,
        resolvedCountryCode,
        latitude: coordinates.latitude,
        longitude: coordinates.longitude,
      },
    }
  }

  if (!resolvedCity) {
    return {
      ok: false,
      code: 'LOCATION_CITY_UNRESOLVED',
      message:
        field === 'pickup'
          ? 'Pickup city could not be resolved'
          : 'Destination city could not be resolved',
      details,
    }
  }

  const normalizedResolvedCity = normalizeSupportedRouteCity(resolvedCity)
  const acceptedLocalities = serviceArea?.acceptedLocalities ?? [expectedCity]
  // A broadly-scoped service area (Lagos) is the union of its static allow-list
  // and the database-configured pricing localities (including approved Extreme
  // localities) that resolve to a Lagos zone. Other service areas stay closed.
  const isLagosServiceArea = normalizeSupportedRouteCity(expectedCity) === 'lagos'
  const belongsToDynamicLocalities =
    isLagosServiceArea && resolvedCity ? resolveLocalityPricingZone(resolvedCity) !== null : false
  const belongsToServiceArea =
    belongsToDynamicLocalities ||
    acceptedLocalities.map(normalizeSupportedRouteCity).includes(normalizedResolvedCity)

  if (!belongsToServiceArea) {
    return {
      ok: false,
      code: field === 'pickup' ? 'PICKUP_OUTSIDE_ROUTE_CITY' : 'DESTINATION_OUTSIDE_ROUTE_CITY',
      message:
        field === 'pickup'
          ? `Your pickup location must be within the ${expectedCity} service area`
          : `Your destination must be within the ${expectedCity} service area`,
      details,
    }
  }

  return {
    ok: true,
    match: {
      serviceArea: {
        city: serviceArea?.city ?? expectedCity,
        countryCode: expectedCountryCode ?? '',
      },
      resolvedLocality: resolvedCity,
      resolvedCountry,
      resolvedCountryCode,
      latitude: coordinates?.latitude ?? null,
      longitude: coordinates?.longitude ?? null,
    },
  }
}

export function resolveLagosPickupFareZone(
  location: RouteLocationBoundaryInput | RouteServiceAreaMatch | null | undefined,
  config: PricingZoneConfig = getCachedPricingZoneConfig()
): LagosPickupFareZone | null {
  const coordinates = coordinatesFromLocation(location)
  const locality = isServiceAreaMatch(location) ? location.resolvedLocality : location?.city

  // 1. Specific configured locality boundaries (Extreme first) take precedence
  //    over every standard classification.
  if (coordinates) {
    const byCoordinate = resolveCoordinatePricingZone(coordinates, config)
    if (byCoordinate) return lagosPickupFareZone(byCoordinate.zone, config)
  }

  // 2. A specific configured locality name or alias.
  const byName = resolveLocalityPricingZone(locality, config)
  if (byName) return lagosPickupFareZone(byName.zone, config)

  // 2b. An approved Extreme locality that is not active/allowed (e.g. deactivated
  //     or its fare not yet configured) must fail closed, never fall back to a
  //     cheaper geometric standard zone. This prevents a silent downgrade when the
  //     locality row is inactive.
  if (approvedExtremeZoneForLocality(locality)) {
    return null
  }

  // 3. Geographic evidence inside the approved Lagos service area. A point south
  //    of the island boundary is Island; any other in-service point is Mainland.
  if (coordinates) {
    const lagos = getRouteServiceArea('Lagos')
    const inIsland = lagos?.fareZones?.some((zone) =>
      zone.boundary.some((polygon) => pointInPolygon(coordinates, polygon))
    )
    if (inIsland) return lagosPickupFareZone('island', config)
    if (lagos?.boundary?.some((polygon) => pointInPolygon(coordinates, polygon))) {
      return lagosPickupFareZone('mainland', config)
    }
  }

  // 4. A generic Lagos address with no specific locality or usable coordinates is
  //    ambiguous. Fail closed so the caller requests a more precise address.
  return null
}

function isServiceAreaMatch(
  location: RouteLocationBoundaryInput | RouteServiceAreaMatch | null | undefined
): location is RouteServiceAreaMatch {
  return Boolean(location && 'resolvedLocality' in location)
}

function coordinatesFromLocation(
  location: RouteLocationBoundaryInput | RouteServiceAreaMatch | null | undefined
) {
  if (!location || !('latitude' in location) || !('longitude' in location)) return null
  const latitude = location.latitude
  const longitude = location.longitude
  if (typeof latitude !== 'number' || typeof longitude !== 'number') return null
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return null
  return { latitude, longitude }
}

function pointInPolygon(point: GeoPoint, polygon: GeoPolygon) {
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
 * Resolves the Lagos pricing zone from whichever journey end is Lagos, in either
 * direction. The authoritative `applicableFareZone` prefers the Lagos pickup when
 * the origin is Lagos, otherwise the Lagos destination. Pickup and destination
 * zones are reported independently for client display and legacy compatibility.
 */
export function resolveRouteFareZones({
  route,
  pickup,
  destination,
  config = getCachedPricingZoneConfig(),
}: {
  route: Pick<Route, 'from' | 'fromCountry' | 'to' | 'toCountry'>
  pickup: RouteLocationBoundaryInput | RouteServiceAreaMatch | null | undefined
  destination: RouteLocationBoundaryInput | RouteServiceAreaMatch | null | undefined
  config?: PricingZoneConfig
}): RouteFareZoneResolution {
  const originIsLagos = normalizeSupportedRouteCity(route.from) === 'lagos'
  const destinationIsLagos = normalizeSupportedRouteCity(route.to) === 'lagos'

  const pickupFareZone = originIsLagos ? resolveLagosPickupFareZone(pickup, config) : null
  const destinationFareZone = destinationIsLagos
    ? resolveLagosPickupFareZone(destination, config)
    : null

  // The authoritative zone comes from the Lagos endpoint. When Lagos is the origin
  // it is authoritative; otherwise the Lagos destination supplies it.
  const applicableFareZone = pickupFareZone ?? destinationFareZone
  const pricingEnd: 'pickup' | 'destination' | null = pickupFareZone
    ? 'pickup'
    : destinationFareZone
      ? 'destination'
      : null

  return { pickupFareZone, destinationFareZone, applicableFareZone, pricingEnd }
}

/**
 * Legacy origin-only resolver. Retained for callers that intentionally price only
 * when Lagos is the pickup; new code should use {@link resolveRouteFareZones}.
 */
export function resolvePickupFareZoneForRoute({
  route,
  pickup,
}: {
  route: Pick<Route, 'from' | 'fromCountry'>
  pickup: RouteLocationBoundaryInput | RouteServiceAreaMatch | null | undefined
}) {
  if (normalizeSupportedRouteCity(route.from) !== 'lagos') return null
  return resolveLagosPickupFareZone(pickup)
}

export function validateRouteLocationBoundaries({
  route,
  pickup,
  destination,
}: {
  route: Pick<Route, 'from' | 'fromCountry' | 'to' | 'toCountry'>
  pickup?: RouteLocationBoundaryInput | null
  destination?: RouteLocationBoundaryInput | null
}): RouteLocationBoundaryResult {
  const pickupResult = locationMatchesRouteServiceArea({
    field: 'pickup',
    expectedCity: route.from,
    expectedCountry: route.fromCountry,
    location: pickup,
  })
  if (!pickupResult.ok) return pickupResult

  const destinationResult = locationMatchesRouteServiceArea({
    field: 'destination',
    expectedCity: route.to,
    expectedCountry: route.toCountry,
    location: destination,
  })
  if (!destinationResult.ok) return destinationResult

  const fareZones = resolveRouteFareZones({
    route,
    pickup: pickupResult.match,
    destination: destinationResult.match,
  })

  return {
    ok: true,
    metadata: {
      pickupServiceArea: pickupResult.match,
      destinationServiceArea: destinationResult.match,
      pickupFareZone: fareZones.pickupFareZone,
      destinationFareZone: fareZones.destinationFareZone,
      applicableFareZone: fareZones.applicableFareZone,
      pricingEnd: fareZones.pricingEnd,
    },
  }
}
