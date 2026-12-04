import type { RoutePriceScope } from '@/data/pricing'

export const ROUTE_PRICE_SCOPE_OPTIONS: Array<{ value: RoutePriceScope; label: string }> = [
  { value: 'default', label: 'Standard route fare' },
  { value: 'mainland', label: 'Mainland' },
  { value: 'island', label: 'Island' },
  { value: 'extreme-mainland', label: 'Extreme Mainland' },
  { value: 'extreme-island', label: 'Extreme Island' },
]

export function routePriceScopeLabel(scope: string | null | undefined) {
  return ROUTE_PRICE_SCOPE_OPTIONS.find((option) => option.value === scope)?.label ?? 'Standard route fare'
}
