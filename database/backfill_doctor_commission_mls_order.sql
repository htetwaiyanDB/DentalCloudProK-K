-- ============================================================================
-- ONE-OFF BACKFILL: earliest-first MLS deduction for doctor commissions
-- ============================================================================
-- Run this in the Supabase SQL editor (no deployment required).
--
-- What it does
--   Re-applies the application's current MLS rule to the rows that already
--   exist in public.doctor_commission_entries:
--
--     * percentage rows keep their stored allocated_payment, commission_rate and
--       calculation_mode (historical rate snapshots are never rewritten);
--     * the visit's material + lab + special-doctor cost is recovered from the
--       EARLIEST collected payments first (payment_date, payment_id, then the
--       order in which the payment selected its treatments) instead of being
--       spread pro-rata over every payment;
--     * material_deduction, commission_base and earnings are rewritten, and
--       public.treatments.doctor_earnings is re-summed from the ledger;
--     * flat_visit rows are normalised to material_deduction = 0,
--       commission_base = allocated_payment, earnings = commission_rate.
--
-- How to run
--   1. Paste the whole file and run it with `v_apply := false` (the default).
--      Nothing is written: you only get a preview of what would change.
--   2. Change `v_apply := false` to `v_apply := true` in the last block and run
--      the file again to apply. Everything happens in one transaction.
--
-- Scope / limits
--   * Only patients that already have percentage ledger rows are touched.
--     Patients that were never recalculated since the ledger was installed still
--     need the application to build their ledger (open the patient's MLS page,
--     save a payment, or run scripts/recalculateAllCommissions.ts).
--   * Allocation amounts and commission rates are trusted from storage, so this
--     script does NOT re-solve payment allocation, doctor rate history or
--     special-doctor visit ownership. Use the Node script for a full rebuild.
--   * Requires public.doctor_commission_entries, public.audit_logs,
--     public.patient_material_costs (with cost_type) and treatments.cost.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Source data in scope
-- ----------------------------------------------------------------------------
CREATE TEMP TABLE bf_treat ON COMMIT DROP AS
SELECT
  t.id,
  t.patient_id,
  GREATEST(COALESCE(t.cost, 0), 0)::numeric AS cost
FROM public.treatments t
WHERE t.patient_id IN (
  SELECT DISTINCT e.patient_id
  FROM public.doctor_commission_entries e
  WHERE e.calculation_mode = 'percentage'
    AND e.allocated_payment > 0
);

CREATE TEMP TABLE bf_payment ON COMMIT DROP AS
SELECT
  p.id,
  p.patient_id,
  p.treatment_ids,
  p.receipt_snapshot
FROM public.payments p
WHERE p.patient_id IN (SELECT DISTINCT patient_id FROM bf_treat);

-- Treatments referenced by each payment, de-duplicated and kept in the order the
-- application sees them: payments.treatment_ids first, then receipt snapshot ids.
CREATE TEMP TABLE bf_link ON COMMIT DROP AS
WITH raw_links AS (
  SELECT p.id AS payment_id, p.patient_id, link.treatment_id, link.ord
  FROM bf_payment p
  CROSS JOIN LATERAL (
    SELECT ids.treatment_id, ids.ord
    FROM unnest(COALESCE(p.treatment_ids, '{}'::uuid[])) WITH ORDINALITY AS ids(treatment_id, ord)
    UNION ALL
    SELECT
      CASE
        WHEN (item.value ->> 'id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          THEN (item.value ->> 'id')::uuid
      END,
      1000000 + item.ord
    FROM jsonb_array_elements(
      CASE
        WHEN jsonb_typeof(p.receipt_snapshot -> 'treatments') = 'array'
          THEN p.receipt_snapshot -> 'treatments'
        ELSE '[]'::jsonb
      END
    ) WITH ORDINALITY AS item(value, ord)
  ) AS link
  WHERE link.treatment_id IS NOT NULL
)
SELECT DISTINCT ON (payment_id, treatment_id)
  payment_id,
  patient_id,
  treatment_id,
  ord
FROM raw_links
ORDER BY payment_id, treatment_id, ord;

-- MLS (material + lab + special doctor) totals recorded on each payment.
CREATE TEMP TABLE bf_payment_cost ON COMMIT DROP AS
SELECT
  a.source_id AS payment_id,
  SUM(c.total_amount)::numeric AS total_amount
FROM public.audit_logs a
JOIN public.patient_material_costs c ON c.audit_log_id = a.id
WHERE a.source_type = 'payment'
  AND a.source_id IN (SELECT id FROM bf_payment)
GROUP BY a.source_id
HAVING SUM(c.total_amount) > 0;

-- The application spreads a payment's MLS over the treatments it selected, by
-- treatment cost weight, with the last one taking the rounding remainder.
CREATE TEMP TABLE bf_treat_material ON COMMIT DROP AS
WITH linked AS (
  SELECT
    l.payment_id,
    l.treatment_id,
    l.ord,
    t.cost,
    pc.total_amount,
    COUNT(*) OVER (PARTITION BY l.payment_id) AS link_count,
    SUM(t.cost) OVER (PARTITION BY l.payment_id) AS total_weight,
    MAX(l.ord) OVER (PARTITION BY l.payment_id) AS last_ord
  FROM bf_link l
  JOIN bf_payment_cost pc ON pc.payment_id = l.payment_id
  JOIN bf_treat t ON t.id = l.treatment_id AND t.patient_id = l.patient_id
),
rounded AS (
  SELECT
    payment_id,
    treatment_id,
    ord,
    last_ord,
    total_amount,
    ROUND(
      total_amount * CASE
        WHEN total_weight > 0 THEN cost / total_weight
        ELSE 1::numeric / link_count
      END,
      2
    ) AS share
  FROM linked
),
with_running AS (
  SELECT
    payment_id,
    treatment_id,
    ord,
    last_ord,
    total_amount,
    share,
    COALESCE(
      SUM(CASE WHEN ord = last_ord THEN 0 ELSE share END) OVER (
        PARTITION BY payment_id
        ORDER BY ord
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
      ),
      0
    ) AS allocated_before
  FROM rounded
)
SELECT
  treatment_id,
  ROUND(SUM(final_share), 2) AS material_cost
FROM (
  SELECT
    treatment_id,
    CASE WHEN ord = last_ord THEN ROUND(total_amount - allocated_before, 2) ELSE share END AS final_share
  FROM with_running
) shares
GROUP BY treatment_id;

-- ----------------------------------------------------------------------------
-- 2. Percentage ledger rows and their visit MLS pools
-- ----------------------------------------------------------------------------
CREATE TEMP TABLE bf_pct ON COMMIT DROP AS
SELECT
  e.id,
  e.payment_id,
  e.treatment_id,
  e.visit_key,
  e.payment_date,
  e.allocated_payment::numeric AS allocated_payment,
  e.commission_rate::numeric AS commission_rate,
  ROUND(GREATEST(COALESCE(m.material_cost, 0), 0), 2) AS material_cost
FROM public.doctor_commission_entries e
LEFT JOIN bf_treat_material m ON m.treatment_id = e.treatment_id
WHERE e.calculation_mode = 'percentage'
  AND e.allocated_payment > 0;

-- A visit pools its MLS only when every percentage row on that visit uses the
-- same rate; mixed-rate visits keep a per-treatment deduction instead.
CREATE TEMP TABLE bf_visit_pool ON COMMIT DROP AS
SELECT
  visit_rows.visit_key,
  ROUND(SUM(visit_rows.material_cost), 2) AS pooled_material
FROM (
  SELECT DISTINCT p.visit_key, p.treatment_id, p.material_cost
  FROM bf_pct p
) visit_rows
JOIN (
  SELECT p.visit_key
  FROM bf_pct p
  GROUP BY p.visit_key
  HAVING COUNT(DISTINCT p.commission_rate) = 1
) single_rate ON single_rate.visit_key = visit_rows.visit_key
GROUP BY visit_rows.visit_key;

-- ----------------------------------------------------------------------------
-- 3. Earliest-first deduction walk
-- ----------------------------------------------------------------------------
CREATE TEMP TABLE bf_computed (
  id uuid PRIMARY KEY,
  material_deduction numeric(12, 2) NOT NULL,
  commission_base numeric(12, 2) NOT NULL,
  earnings numeric(12, 2) NOT NULL
) ON COMMIT DROP;

CREATE TEMP TABLE bf_remaining (
  treatment_id uuid PRIMARY KEY,
  remaining numeric(12, 2) NOT NULL
) ON COMMIT DROP;

INSERT INTO bf_remaining (treatment_id, remaining)
SELECT p.treatment_id, MAX(p.material_cost)
FROM bf_pct p
GROUP BY p.treatment_id;

DO $$
DECLARE
  rec record;
  v_visit_key text;
  v_visit_remaining numeric;
  v_treatment_remaining numeric;
  v_deduction numeric;
  v_base numeric;
  v_earnings numeric;
BEGIN
  FOR rec IN
    SELECT
      p.id,
      p.visit_key,
      p.treatment_id,
      p.payment_date,
      p.payment_id,
      p.allocated_payment,
      p.commission_rate,
      vp.pooled_material
    FROM bf_pct p
    LEFT JOIN bf_visit_pool vp ON vp.visit_key = p.visit_key
    LEFT JOIN bf_link l ON l.payment_id = p.payment_id AND l.treatment_id = p.treatment_id
    ORDER BY
      p.visit_key,
      p.payment_date,
      p.payment_id,
      CASE WHEN l.ord IS NULL THEN 1 ELSE 0 END,
      COALESCE(l.ord, 0),
      p.treatment_id
  LOOP
    IF rec.pooled_material IS NOT NULL THEN
      IF v_visit_key IS DISTINCT FROM rec.visit_key THEN
        v_visit_key := rec.visit_key;
        v_visit_remaining := rec.pooled_material;
      END IF;
      v_deduction := LEAST(GREATEST(v_visit_remaining, 0), rec.allocated_payment);
      v_visit_remaining := ROUND(v_visit_remaining - v_deduction, 2);
    ELSE
      SELECT r.remaining INTO v_treatment_remaining FROM bf_remaining r WHERE r.treatment_id = rec.treatment_id;
      v_treatment_remaining := COALESCE(v_treatment_remaining, 0);
      v_deduction := LEAST(GREATEST(v_treatment_remaining, 0), rec.allocated_payment);
      UPDATE bf_remaining
      SET remaining = ROUND(v_treatment_remaining - v_deduction, 2)
      WHERE treatment_id = rec.treatment_id;
    END IF;

    v_base := ROUND(GREATEST(rec.allocated_payment - v_deduction, 0), 2);
    v_earnings := ROUND(v_base * rec.commission_rate / 100, 2);

    INSERT INTO bf_computed (id, material_deduction, commission_base, earnings)
    VALUES (rec.id, ROUND(v_deduction, 2), v_base, v_earnings);
  END LOOP;
END $$;

-- ----------------------------------------------------------------------------
-- 4. Preview (read-only): check this before applying
-- ----------------------------------------------------------------------------
SELECT
  COUNT(*) AS percentage_rows_examined,
  COUNT(*) FILTER (
    WHERE c.material_deduction <> e.material_deduction
       OR c.commission_base <> e.commission_base
       OR c.earnings <> e.earnings
  ) AS rows_changing,
  COUNT(DISTINCT e.patient_id) AS patients_examined,
  ROUND(SUM(c.earnings) - SUM(e.earnings), 2) AS total_earnings_delta
FROM bf_computed c
JOIN public.doctor_commission_entries e ON e.id = c.id;

SELECT
  e.patient_id,
  e.doctor_id,
  e.visit_key,
  e.payment_id,
  e.treatment_id,
  e.allocated_payment,
  e.material_deduction AS old_material_deduction,
  c.material_deduction AS new_material_deduction,
  e.commission_base AS old_commission_base,
  c.commission_base AS new_commission_base,
  e.earnings AS old_earnings,
  c.earnings AS new_earnings
FROM bf_computed c
JOIN public.doctor_commission_entries e ON e.id = c.id
WHERE c.material_deduction <> e.material_deduction
   OR c.commission_base <> e.commission_base
   OR c.earnings <> e.earnings
ORDER BY ABS(c.earnings - e.earnings) DESC, e.visit_key, e.payment_date, e.payment_id
LIMIT 50;

-- ----------------------------------------------------------------------------
-- 5. Apply
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_apply boolean := false;  -- <<< change to true to write the backfill
  v_ledger_rows integer := 0;
  v_flat_rows integer := 0;
  v_treatment_rows integer := 0;
BEGIN
  IF NOT v_apply THEN
    RAISE NOTICE 'Dry run only. Review the preview above, then set v_apply := true and run the file again.';
    RETURN;
  END IF;

  EXECUTE 'CREATE TABLE IF NOT EXISTS public.doctor_commission_entries_backup AS TABLE public.doctor_commission_entries';

  UPDATE public.doctor_commission_entries e
  SET material_deduction = c.material_deduction,
      commission_base = c.commission_base,
      earnings = c.earnings
  FROM bf_computed c
  WHERE e.id = c.id
    AND (
      e.material_deduction IS DISTINCT FROM c.material_deduction
      OR e.commission_base IS DISTINCT FROM c.commission_base
      OR e.earnings IS DISTINCT FROM c.earnings
    );
  GET DIAGNOSTICS v_ledger_rows = ROW_COUNT;

  UPDATE public.doctor_commission_entries
  SET material_deduction = 0,
      commission_base = allocated_payment,
      earnings = commission_rate
  WHERE calculation_mode = 'flat_visit'
    AND (
      material_deduction <> 0
      OR commission_base <> allocated_payment
      OR earnings <> commission_rate
    );
  GET DIAGNOSTICS v_flat_rows = ROW_COUNT;

  -- Re-sum only treatments that already appear in the ledger, so records the
  -- ledger has never covered keep whatever the application stored for them.
  UPDATE public.treatments t
  SET doctor_earnings = totals.total_earnings
  FROM (
    SELECT e.treatment_id, ROUND(SUM(e.earnings), 2) AS total_earnings
    FROM public.doctor_commission_entries e
    GROUP BY e.treatment_id
  ) totals
  WHERE t.id = totals.treatment_id
    AND t.doctor_earnings IS DISTINCT FROM totals.total_earnings;
  GET DIAGNOSTICS v_treatment_rows = ROW_COUNT;

  RAISE NOTICE 'Applied: % ledger row(s) updated, % flat row(s) normalised, % treatment(s) re-summed.',
    v_ledger_rows, v_flat_rows, v_treatment_rows;
END $$;

COMMIT;

-- ----------------------------------------------------------------------------
-- 6. Post-run checks (read-only, run automatically after COMMIT)
-- ----------------------------------------------------------------------------
-- 6a. Treatments whose stored earnings no longer match the ledger.
SELECT
  t.id AS treatment_id,
  t.patient_id,
  t.doctor_earnings AS stored_earnings,
  ledger.total_earnings
FROM public.treatments t
JOIN (
  SELECT e.treatment_id, ROUND(SUM(e.earnings), 2) AS total_earnings
  FROM public.doctor_commission_entries e
  GROUP BY e.treatment_id
) ledger ON ledger.treatment_id = t.id
WHERE t.doctor_earnings IS DISTINCT FROM ledger.total_earnings
ORDER BY ABS(t.doctor_earnings - ledger.total_earnings) DESC
LIMIT 50;

-- 6b. Patients that have payments but no commission ledger at all: these still
--     need a recalculation from the application / Node script.
SELECT
  p.patient_id,
  COUNT(*) AS payment_count,
  MIN(p.payment_date) AS first_payment,
  MAX(p.payment_date) AS last_payment
FROM public.payments p
WHERE COALESCE(p.cleared_amount, p.amount, 0) > 0
  AND NOT EXISTS (
    SELECT 1 FROM public.doctor_commission_entries e WHERE e.patient_id = p.patient_id
  )
GROUP BY p.patient_id
ORDER BY COUNT(*) DESC
LIMIT 50;
