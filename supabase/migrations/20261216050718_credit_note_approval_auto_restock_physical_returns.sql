CREATE OR REPLACE FUNCTION public.trg_credit_note_inventory_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_return_id uuid;
  v_item record;
  v_item_disp text;
  v_return_exists boolean := false;
BEGIN
  -- Commercial credit notes never move physical inventory.
  IF NEW.credit_note_type = 'commercial_credit' THEN
    RETURN NEW;
  END IF;

  -- Admin approval of a physical-return Credit Note is the single approval
  -- event because this business creates the Credit Note only after goods return.
  IF NEW.status = 'approved' AND OLD.status IS DISTINCT FROM 'approved' THEN
    v_return_id := COALESCE(NEW.material_return_id, NEW.goods_return_receipt_id);

    IF v_return_id IS NOT NULL THEN
      SELECT EXISTS (
        SELECT 1 FROM public.material_returns WHERE id = v_return_id
      ) INTO v_return_exists;

      IF v_return_exists THEN
        -- Complete the linked internal receipt automatically. Its existing
        -- canonical Inventory V1 trigger posts the stock movement exactly once.
        UPDATE public.material_returns
        SET status = 'approved',
            approved_by = COALESCE(NEW.approved_by, auth.uid()),
            restocked = true,
            updated_at = now()
        WHERE id = v_return_id
          AND (
            status NOT IN ('approved', 'completed')
            OR restocked IS DISTINCT FROM true
          );

        RETURN NEW;
      END IF;
    END IF;

    -- Legacy standalone physical Credit Notes use the canonical inventory
    -- posting path directly. A deterministic reference prevents duplicates.
    IF EXISTS (
      SELECT 1
      FROM public.inventory_transactions
      WHERE reference_type = 'credit_note'
        AND reference_id = NEW.id
    ) THEN
      RETURN NEW;
    END IF;

    FOR v_item IN
      SELECT *
      FROM public.credit_note_items
      WHERE credit_note_id = NEW.id
        AND batch_id IS NOT NULL
      ORDER BY id
    LOOP
      v_item_disp := COALESCE(v_item.disposition, NEW.stock_disposition, 'saleable');

      IF v_item_disp = 'saleable' THEN
        PERFORM public.post_inventory_movement(
          public.uuid_from_text('inventory-v1:credit-note:' || NEW.id || ':' || v_item.id),
          v_item.product_id,
          v_item.batch_id,
          'return',
          v_item.quantity,
          NEW.credit_note_date,
          NEW.credit_note_number,
          'credit_note',
          NEW.id,
          'Canonical Credit Note return: ' || NEW.credit_note_number,
          NEW.approved_by,
          NULL,
          NULL
        );
      ELSIF v_item_disp IN ('quarantine', 'damaged', 'scrap') THEN
        INSERT INTO public.inventory_transactions (
          id, product_id, batch_id, transaction_type, quantity,
          transaction_date, reference_number, reference_type, reference_id,
          notes, created_by, metadata
        ) VALUES (
          public.uuid_from_text('inventory-v1:credit-note-' || v_item_disp || ':' || NEW.id || ':' || v_item.id),
          v_item.product_id,
          v_item.batch_id,
          v_item_disp || '_return',
          v_item.quantity,
          NEW.credit_note_date,
          NEW.credit_note_number,
          'credit_note',
          NEW.id,
          'Credit Note return (' || v_item_disp || '): ' || NEW.credit_note_number,
          NEW.approved_by,
          jsonb_build_object(
            'disposition', v_item_disp,
            'canonical_engine_version', '1.0',
            'saleable_restocked', false
          )
        ) ON CONFLICT (id) DO NOTHING;
      END IF;
    END LOOP;
  END IF;

  RETURN NEW;
END;
$function$;

-- These two already-approved Credit Notes were created only after physical
-- receipt and inspection. Complete their internal linked return records now;
-- the existing Inventory V1 trigger will post one deterministic +25 kg each.
UPDATE public.material_returns mr
SET status = 'approved',
    approved_by = COALESCE(cn.approved_by, auth.uid()),
    restocked = true,
    updated_at = now()
FROM public.credit_notes cn
WHERE cn.id = mr.credit_note_id
  AND cn.status = 'approved'
  AND cn.credit_note_type = 'physical_return'
  AND cn.credit_note_number IN ('CN-26-0023', 'CN-26-0024')
  AND mr.return_number IN ('GRR-CN-26-0023', 'GRR-CN-26-0024')
  AND (
    mr.status NOT IN ('approved', 'completed')
    OR mr.restocked IS DISTINCT FROM true
  );
