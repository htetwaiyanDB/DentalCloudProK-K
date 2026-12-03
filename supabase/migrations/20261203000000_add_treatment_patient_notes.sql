-- Keep the clinical note on the treatment row so it follows the specific
-- treatment (including records split by tooth) in patient history.
ALTER TABLE public.treatments
  ADD COLUMN IF NOT EXISTS patient_note TEXT;

ALTER TABLE public.treatments
  ADD CONSTRAINT treatments_patient_note_length_check
  CHECK (patient_note IS NULL OR char_length(patient_note) <= 2000);

-- The existing recording function remains available for treatments without a
-- note. This wrapper adds the note in the same transaction as that function.
CREATE OR REPLACE FUNCTION public.record_treatment_with_note_atomic(
  p_location_id UUID,
  p_patient_id UUID,
  p_doctor_id UUID,
  p_treatment_type_id UUID,
  p_teeth INTEGER[],
  p_description TEXT,
  p_cost NUMERIC,
  p_standard_cost NUMERIC,
  p_discount_amount NUMERIC,
  p_pricing_note TEXT,
  p_medications JSONB,
  p_treatment_date DATE,
  p_patient_note TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_result JSONB;
  v_record JSONB;
  v_note TEXT := NULLIF(btrim(p_patient_note), '');
BEGIN
  IF v_note IS NULL OR char_length(v_note) > 2000 THEN
    RAISE EXCEPTION 'Patient note must be between 1 and 2000 characters';
  END IF;

  v_result := public.record_treatment_atomic(
    p_location_id, p_patient_id, p_doctor_id, p_treatment_type_id,
    p_teeth, p_description, p_cost, p_standard_cost, p_discount_amount,
    p_pricing_note, p_medications, p_treatment_date
  );

  UPDATE public.treatments
  SET patient_note = v_note
  WHERE id = (v_result -> 'record' ->> 'id')::UUID
    AND patient_id = p_patient_id
    AND location_id = p_location_id
  RETURNING to_jsonb(treatments) INTO v_record;

  IF v_record IS NULL THEN
    RAISE EXCEPTION 'Recorded treatment could not be updated with patient note';
  END IF;

  RETURN jsonb_set(
    v_result,
    '{record}',
    v_record || jsonb_build_object('doctor_name', v_result -> 'record' -> 'doctor_name')
  );
END;
$$;

REVOKE ALL ON FUNCTION public.record_treatment_with_note_atomic(UUID, UUID, UUID, UUID, INTEGER[], TEXT, NUMERIC, NUMERIC, NUMERIC, TEXT, JSONB, DATE, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_treatment_with_note_atomic(UUID, UUID, UUID, UUID, INTEGER[], TEXT, NUMERIC, NUMERIC, NUMERIC, TEXT, JSONB, DATE, TEXT) TO anon, authenticated;
