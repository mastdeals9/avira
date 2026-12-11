CREATE OR REPLACE FUNCTION public.normalize_material_return_type_before_check()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_raw_type text := lower(regexp_replace(trim(coalesce(NEW.return_type, '')), '\s+', ' ', 'g'));
  v_context text;
BEGIN
  -- Keep already-supported database values unchanged (apart from casing/spacing).
  IF v_raw_type = ANY (ARRAY[
    'quality_issue',
    'wrong_product',
    'excess_quantity',
    'damaged',
    'expired',
    'other'
  ]) THEN
    NEW.return_type := v_raw_type;
    RETURN NEW;
  END IF;

  -- Some credit-note clients send the user's free-text reason as return_type.
  -- Convert that value to the canonical category while preserving return_reason.
  v_context := v_raw_type || ' ' || lower(coalesce(NEW.return_reason, ''));

  NEW.return_type := CASE
    WHEN v_context ~ '(wrong[ _-]*product|incorrect[ _-]*(product|item)|wrong[ _-]*item)' THEN 'wrong_product'
    WHEN v_context ~ '(excess[ _-]*quantity|over[ _-]*delivery|extra[ _-]*(quantity|qty))' THEN 'excess_quantity'
    WHEN v_context ~ '(expired|expiry|past[ _-]*expiry)' THEN 'expired'
    WHEN v_context ~ '(quality|defect|defective|contamination|specification|out[ _-]*of[ _-]*spec)' THEN 'quality_issue'
    WHEN v_context ~ '(damag|packag|broken|torn|leak|spill)' THEN 'damaged'
    ELSE 'other'
  END;

  -- If the client omitted the separate reason, retain its original text there.
  IF nullif(trim(coalesce(NEW.return_reason, '')), '') IS NULL
     AND v_raw_type <> '' THEN
    NEW.return_reason := trim(NEW.return_type || ': ' || v_raw_type);
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_normalize_material_return_type_before_check
  ON public.material_returns;

CREATE TRIGGER trg_normalize_material_return_type_before_check
BEFORE INSERT OR UPDATE OF return_type, return_reason
ON public.material_returns
FOR EACH ROW
EXECUTE FUNCTION public.normalize_material_return_type_before_check();
