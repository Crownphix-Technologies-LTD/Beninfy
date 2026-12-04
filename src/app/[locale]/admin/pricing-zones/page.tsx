'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AdminModal,
  AdminPageHeader,
  AdminStatusBadge,
  adminInputClass,
  adminLabelClass,
  adminPrimaryButtonClass,
  adminSecondaryButtonClass,
} from '@/components/admin/AdminUI'

type ZoneRow = {
  code: string
  label: string
  labelFr: string | null
  sortOrder: number
  active: boolean
}

type LocalityRow = {
  id: string
  name: string
  normalized: string
  zoneCode: string
  active: boolean
  notes: string | null
  aliases: Array<{ id: string; alias: string }>
}

type PreviewResult = {
  resolvedZone: string | null
  pricingScope: string | null
  matchedBy: 'coordinates' | 'locality' | null
  matchedLocality: string | null
  requiresClarification: boolean
}

type FormState = {
  id?: string
  name: string
  zone: string
  aliases: string
  notes: string
  active: boolean
}

function emptyForm(zone = 'mainland'): FormState {
  return { name: '', zone, aliases: '', notes: '', active: true }
}

export default function AdminPricingZonesPage() {
  const [zones, setZones] = useState<ZoneRow[]>([])
  const [localities, setLocalities] = useState<LocalityRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [form, setForm] = useState<FormState | null>(null)
  const [saving, setSaving] = useState(false)
  const [preview, setPreview] = useState<PreviewResult | null>(null)
  const [previewLocality, setPreviewLocality] = useState('')
  const [previewLatitude, setPreviewLatitude] = useState('')
  const [previewLongitude, setPreviewLongitude] = useState('')

  const load = useCallback(
    () =>
      fetch('/api/admin/pricing-zones')
        .then((res) => res.json().then((data) => ({ ok: res.ok, data })))
        .then(({ ok, data }) => {
          if (!ok || !data) throw new Error(data?.error ?? 'Could not load pricing zones')
          setZones(data.zones ?? [])
          setLocalities(data.localities ?? [])
          setError(null)
        })
        .catch((err) => {
          setZones([])
          setLocalities([])
          setError(err instanceof Error ? err.message : 'Could not load pricing zones')
        })
        .finally(() => setLoading(false)),
    []
  )

  useEffect(() => {
    load()
  }, [load])

  const grouped = useMemo(() => {
    return zones.map((zone) => ({
      zone,
      localities: localities.filter((locality) => locality.zoneCode === zone.code),
    }))
  }, [zones, localities])

  const openCreate = () => setForm(emptyForm(zones[0]?.code ?? 'mainland'))

  const openEdit = (locality: LocalityRow) =>
    setForm({
      id: locality.id,
      name: locality.name,
      zone: locality.zoneCode,
      aliases: locality.aliases.map((alias) => alias.alias).join(', '),
      notes: locality.notes ?? '',
      active: locality.active,
    })

  const closeForm = () => {
    setForm(null)
    setSaving(false)
  }

  const save = async () => {
    if (!form) return
    if (!form.name.trim()) {
      setError('A locality name is required')
      return
    }
    setSaving(true)
    setError(null)
    try {
      const payload = {
        name: form.name.trim(),
        zone: form.zone,
        aliases: form.aliases
          .split(',')
          .map((alias) => alias.trim())
          .filter(Boolean),
        notes: form.notes.trim() || null,
        active: form.active,
      }
      const res = await fetch(
        form.id ? `/api/admin/pricing-zones/${form.id}` : '/api/admin/pricing-zones',
        {
          method: form.id ? 'PATCH' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }
      )
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error ?? 'Could not save locality')
      closeForm()
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save locality')
      setSaving(false)
    }
  }

  const runPreview = async () => {
    setError(null)
    setPreview(null)
    try {
      const latitude = previewLatitude.trim() === '' ? null : Number(previewLatitude)
      const longitude = previewLongitude.trim() === '' ? null : Number(previewLongitude)
      const res = await fetch('/api/admin/pricing-zones', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          locality: previewLocality.trim() || null,
          latitude: Number.isFinite(latitude) ? latitude : null,
          longitude: Number.isFinite(longitude) ? longitude : null,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error ?? 'Preview failed')
      setPreview(data)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Preview failed')
    }
  }

  return (
    <div className="space-y-5">
      <AdminPageHeader
        eyebrow="Pricing"
        title="Pricing zones"
        description="Manage the Lagos localities that resolve to each pricing zone. Extreme locality matches always take precedence, and an address without sufficient evidence requires clarification instead of silently defaulting to Mainland."
        icon="map"
        actions={
          <button type="button" className={adminPrimaryButtonClass} onClick={openCreate}>
            <span className="material-symbols-outlined text-[18px]">add_location_alt</span>
            Add locality
          </button>
        }
      />

      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {error}
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-4">
        {zones.map((zone) => {
          const count = localities.filter((locality) => locality.zoneCode === zone.code).length
          return (
            <div key={zone.code} className="rounded-2xl border border-white/70 bg-white p-4 shadow-sm">
              <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-gray-400">
                {zone.code}
              </p>
              <p className="mt-1 text-lg font-bold text-[#3e004c]">{zone.label}</p>
              <p className="mt-1 text-xs text-gray-500">{count} locality{count === 1 ? '' : 'ies'}</p>
            </div>
          )
        })}
      </div>

      <div className="overflow-hidden rounded-2xl border border-white/70 bg-white shadow-sm">
        <div className="border-b border-gray-100 bg-[#fbf7fc] px-4 py-3">
          <p className="text-sm font-semibold text-gray-900">Locality assignments</p>
          <p className="mt-0.5 text-xs text-gray-500">
            Changing a locality or alias invalidates the pricing cache immediately.
          </p>
        </div>
        {loading ? (
          <p className="px-4 py-8 text-sm text-gray-500">Loading localities…</p>
        ) : localities.length === 0 ? (
          <p className="px-4 py-8 text-sm text-gray-500">No localities configured yet.</p>
        ) : (
          <div className="divide-y divide-gray-100">
            {grouped.map(({ zone, localities: zoneLocalities }) => (
              <div key={zone.code}>
                <div className="flex items-center justify-between bg-[#fdf9fe] px-4 py-2">
                  <span className="text-xs font-bold uppercase tracking-[0.14em] text-[#3e004c]">
                    {zone.label}
                  </span>
                  <span className="text-xs text-gray-400">{zone.code}</span>
                </div>
                {zoneLocalities.length === 0 ? (
                  <p className="px-6 py-3 text-xs text-gray-400">No localities assigned.</p>
                ) : (
                  zoneLocalities.map((locality) => (
                    <div
                      key={locality.id}
                      className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-gray-900">
                          {locality.name}{' '}
                          {!locality.active && <AdminStatusBadge status="inactive" />}
                        </p>
                        <p className="mt-0.5 text-xs text-gray-500">
                          {locality.aliases.length > 0
                            ? `Aliases: ${locality.aliases.map((alias) => alias.alias).join(', ')}`
                            : 'No aliases'}
                        </p>
                        {locality.notes && (
                          <p className="mt-0.5 text-xs text-gray-400">{locality.notes}</p>
                        )}
                      </div>
                      <button
                        type="button"
                        className={adminSecondaryButtonClass}
                        onClick={() => openEdit(locality)}
                      >
                        Edit
                      </button>
                    </div>
                  ))
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="rounded-2xl border border-white/70 bg-white p-4 shadow-sm">
        <p className="text-sm font-semibold text-gray-900">Resolved zone preview</p>
        <p className="mt-0.5 text-xs text-gray-500">
          Verify which pricing zone a selected address resolves to before relying on it.
        </p>
        <div className="mt-3 grid gap-3 md:grid-cols-3">
          <div>
            <label className={adminLabelClass}>Locality / alias</label>
            <input
              className={adminInputClass}
              value={previewLocality}
              onChange={(event) => setPreviewLocality(event.target.value)}
              placeholder="e.g. Lekki"
            />
          </div>
          <div>
            <label className={adminLabelClass}>Latitude</label>
            <input
              className={adminInputClass}
              value={previewLatitude}
              onChange={(event) => setPreviewLatitude(event.target.value)}
              placeholder="6.4474"
            />
          </div>
          <div>
            <label className={adminLabelClass}>Longitude</label>
            <input
              className={adminInputClass}
              value={previewLongitude}
              onChange={(event) => setPreviewLongitude(event.target.value)}
              placeholder="3.4723"
            />
          </div>
        </div>
        <div className="mt-3">
          <button type="button" className={adminPrimaryButtonClass} onClick={runPreview}>
            Preview zone
          </button>
        </div>
        {preview && (
          <div className="mt-3 rounded-xl border border-gray-200 bg-[#fbf7fc] px-4 py-3 text-sm">
            {preview.requiresClarification ? (
              <p className="font-semibold text-amber-700">
                Insufficient evidence — customer must clarify or choose a more precise address.
              </p>
            ) : (
              <p className="font-semibold text-[#3e004c]">
                Resolves to {preview.resolvedZone} ({preview.pricingScope})
              </p>
            )}
            <p className="mt-1 text-xs text-gray-500">
              Matched by {preview.matchedBy ?? 'none'}
              {preview.matchedLocality ? ` — ${preview.matchedLocality}` : ''}
            </p>
          </div>
        )}
      </div>

      <AdminModal
        open={form !== null}
        title={form?.id ? 'Edit locality' : 'Add locality'}
        eyebrow="Pricing zones"
        icon="map"
        description="Assign a normalized locality name and aliases to one of the four pricing zones."
        onClose={closeForm}
        footer={
          <div className="flex justify-end gap-2">
            <button type="button" className={adminSecondaryButtonClass} onClick={closeForm}>
              Cancel
            </button>
            <button
              type="button"
              className={adminPrimaryButtonClass}
              onClick={save}
              disabled={saving}
            >
              {saving ? 'Saving…' : 'Save locality'}
            </button>
          </div>
        }
      >
        {form && (
          <div className="space-y-4">
            <div>
              <label className={adminLabelClass}>Locality name</label>
              <input
                className={adminInputClass}
                value={form.name}
                onChange={(event) => setForm({ ...form, name: event.target.value })}
                placeholder="e.g. Victoria Island"
              />
            </div>
            <div>
              <label className={adminLabelClass}>Pricing zone</label>
              <select
                className={adminInputClass}
                value={form.zone}
                onChange={(event) => setForm({ ...form, zone: event.target.value })}
              >
                {zones.map((zone) => (
                  <option key={zone.code} value={zone.code}>
                    {zone.label} ({zone.code})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={adminLabelClass}>Aliases (comma separated)</label>
              <input
                className={adminInputClass}
                value={form.aliases}
                onChange={(event) => setForm({ ...form, aliases: event.target.value })}
                placeholder="e.g. VI, V.I."
              />
              <p className="mt-1 text-xs text-gray-400">
                Aliases are normalized and must be globally unique across localities.
              </p>
            </div>
            <div>
              <label className={adminLabelClass}>Notes</label>
              <textarea
                className={adminInputClass}
                rows={3}
                value={form.notes}
                onChange={(event) => setForm({ ...form, notes: event.target.value })}
                placeholder="Internal note for operations"
              />
            </div>
            <label className="flex items-center gap-2 text-sm text-gray-700">
              <input
                type="checkbox"
                checked={form.active}
                onChange={(event) => setForm({ ...form, active: event.target.checked })}
              />
              Active
            </label>
          </div>
        )}
      </AdminModal>
    </div>
  )
}
