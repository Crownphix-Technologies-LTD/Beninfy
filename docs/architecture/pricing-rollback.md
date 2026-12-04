# Pricing Release — Non-Destructive Rollback Procedure

> Border fee policy is **management-confirmed** (corridor × trip-type per-passenger × pax;
> Lagos↔Cotonou ₦5,000/₦10,000, Lagos↔Lomé ₦15,400/₦30,800, Lagos↔Accra ₦41,400/₦82,800).
> This is a calculation/config concern only — no schema impact on the rollback below.

Migration: `20261202120000_pricing_zones_and_snapshots` (additive).

## What the migration changes

- Creates `PricingZone`, `PricingLocality`, `PricingLocalityAlias` (new tables only).
- Adds `Booking.pricingSnapshot` — a **nullable** `JSONB` column, no default, no backfill.
- No existing column is altered, renamed or dropped; no `NOT NULL` is added to an
  existing column; no rows are rewritten.

## Application rollback (routine, non-destructive)

Routine rollback is **application-only**. Re-deploy the previous application commit;
leave the database schema as-is.

This is safe because the change is purely additive:

1. Existing bookings are untouched. `pricingSnapshot` stays `NULL` for every booking
   created before the rollout; historical receipts keep displaying the recorded total.
2. The previous application's Prisma client models only the columns/tables it knows.
   It queries `Booking` by its modeled fields and ignores the extra nullable column,
   and it never references the three new tables. It therefore runs unchanged against
   the additive schema.
3. Payment records, coupon records, admin-configured localities and fares, audit
   records all remain in place; nothing is deleted.

**Do not** drop `Booking.pricingSnapshot`, the `PricingZone` / `PricingLocality` /
`PricingLocalityAlias` tables, or any populated pricing configuration as the routine
rollback. Dropping them discards admin-entered locality configuration and every
persisted pricing snapshot — that is data loss, not rollback.

## Forward-recovery preference

If the pricing code must be withdrawn after bookings have been created and payments
taken, prefer **forward fixes**: ship a corrected application against the same
schema. The schema is backward- and forward-compatible; there is no need to reverse
the migration.

## If a schema reversal is ever unavoidable (exceptional, requires approval)

Only as a last resort, and only after exporting the new tables, may an operator
reverse the additive change. Capture first, then reverse:

```bash
# 1. Export the additive data before any reversal (read-only dump).
pg_dump "$DIRECT_URL" \
  --table='"PricingZone"' \
  --table='"PricingLocality"' \
  --table='"PricingLocalityAlias"' \
  --data-only --column-inserts > pricing_config_backup.sql
pg_dump "$DIRECT_URL" \
  --table='"Booking"' --data-only --column-inserts \
  > booking_backup.sql    # preserves pricingSnapshot values too

# 2. Reverse ONLY the additive objects (never touch pre-existing columns/rows).
psql "$DIRECT_URL" <<'SQL'
ALTER TABLE "Booking" DROP COLUMN IF EXISTS "pricingSnapshot";
DROP TABLE IF EXISTS "PricingLocalityAlias";
DROP TABLE IF EXISTS "PricingLocality";
DROP TABLE IF EXISTS "PricingZone";
SQL

# 3. Remove the migration record so a future migrate deploy can re-apply cleanly.
DELETE FROM "_prisma_migrations"
 WHERE "migration_name" = '20261202120000_pricing_zones_and_snapshots';
```

This is **not** the routine rollback and must not be run against production without
explicit approval. It permanently loses any pricing snapshots/locality configuration
not captured by step 1.

## Backup / restore verification (pre-deployment, no production writes)

1. Take a pre-deployment logical backup:
   `pg_dump "$DIRECT_URL" -Fc -f pre_pricing_release.dump`.
2. Restore it into an isolated disposable PostgreSQL and apply the migration there:
   `pg_restore -d "$DISPOSABLE_URL" pre_pricing_release.dump && prisma migrate deploy`.
3. Assert on the disposable restore:
   - row counts for `Booking`, `Payment`, `Coupon`, `AuditLog` are unchanged;
   - `Booking.pricingSnapshot` is `NULL` for all pre-existing rows;
   - the three new tables exist and are empty before seeding;
   - a representative historical receipt still renders its recorded total.
4. Roll the **previous application commit** against the migrated disposable DB and
   confirm it boots and serves booking/receipt reads (proves old-app compatibility).

## Irreversible operational effects

- Payment provider state (Paystack/PayOnUs transactions) is outside the database and
  is never rolled back by any of the above.
- Once an admin activates an Extreme locality and customers transact, the only
  irreversible effect is external money movement already captured in `Payment` rows;
  those rows are never deleted by rollback (they would be flagged for the
  duplicate/refund recovery process if relevant).
- `pricingSnapshot` written on new bookings is the only new per-row data; it is
  preserved by application rollback and only lost by the exceptional schema reversal.
