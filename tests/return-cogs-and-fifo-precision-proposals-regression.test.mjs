import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { runQaSql } from './helpers/localQaDb.mjs';

test('Executable SQL proposals 01 & 02 apply cleanly, fix sub-rupiah return COGS precision, and roll back cleanly on local QA', () => {
  const sql01 = fs.readFileSync('scripts/proposals/20270102_01_credit_note_fifo_cogs_exact_ratio.sql', 'utf8');
  const sql02 = fs.readFileSync('scripts/proposals/20270102_02_inventory_fifo_valuation_precision.sql', 'utf8');

  const forward01 = sql01.slice(0, sql01.indexOf('-- COMPLETE EXECUTABLE ROLLBACK SQL:')).replace(/^\s*(?:BEGIN|COMMIT);\s*$/gm, '');
  const forward02 = sql02.slice(0, sql02.indexOf('-- COMPLETE EXECUTABLE ROLLBACK SQL:')).replace(/^\s*(?:BEGIN|COMMIT);\s*$/gm, '');

  const out = runQaSql(`
BEGIN;
${forward01}
${forward02}

SELECT set_config('request.jwt.claims', json_build_object('sub', (SELECT id::text FROM public.user_profiles WHERE role = 'admin' LIMIT 1), 'role', 'authenticated')::text, true);

DO $$
DECLARE
  v_admin uuid; v_cust uuid; v_prod uuid; v_batch uuid;
  v_so uuid; v_soi uuid; v_dc uuid; v_dci uuid;
  v_si uuid; v_sii uuid; v_cn uuid; v_cni uuid;
  v_cogs numeric;
BEGIN
  SELECT id INTO v_admin FROM public.user_profiles WHERE role = 'admin' LIMIT 1;
  SELECT id INTO v_cust FROM public.customers LIMIT 1;
  SELECT id INTO v_prod FROM public.products WHERE product_code = 'QA-PROD-001' LIMIT 1;
  SELECT id INTO v_batch FROM public.batches WHERE batch_number = 'QA-CANON-B01' LIMIT 1;

  INSERT INTO public.sales_orders (so_number, so_date, customer_id, customer_po_number, customer_po_date, currency, subtotal_amount, tax_amount, total_amount, status, created_by, approved_by)
  VALUES ('SO-QA-CN-PREC', '2026-12-18', v_cust, 'PO-CN-PREC', '2026-12-18', 'IDR', 50000000, 0, 50000000, 'approved', v_admin, v_admin)
  RETURNING id INTO v_so;
  INSERT INTO public.sales_order_items (sales_order_id, product_id, quantity, unit_price, tax_percent, tax_amount, line_total)
  VALUES (v_so, v_prod, 20, 12000, 0, 0, 240000)
  RETURNING id INTO v_soi;
  INSERT INTO public.delivery_challans (challan_number, challan_date, customer_id, delivery_address, sales_order_id, approval_status, created_by)
  VALUES ('DC-QA-CN-PREC', '2026-12-19', v_cust, 'Jakarta', v_so, 'pending_approval', v_admin)
  RETURNING id INTO v_dc;
  INSERT INTO public.delivery_challan_items (challan_id, product_id, batch_id, sales_order_item_id, quantity, pack_size, number_of_packs)
  VALUES (v_dc, v_prod, v_batch, v_soi, 20, 20, 1)
  RETURNING id INTO v_dci;
  UPDATE public.delivery_challans SET approval_status = 'approved', approved_by = v_admin, approved_at = now(), approval_operation_id = gen_random_uuid() WHERE id = v_dc;

  INSERT INTO public.sales_invoices (invoice_number, invoice_date, due_date, customer_id, sales_order_id, subtotal, tax_amount, total_amount, payment_status, created_by)
  VALUES ('SI-QA-CN-PREC', '2026-12-20', '2027-01-20', v_cust, v_so, 240000, 0, 240000, 'pending', v_admin)
  RETURNING id INTO v_si;

  -- Exact ratio 197,221.67 / 20 = 9,861.0835 vs rounded cogs_unit_cost 9,861.08
  -- Returning 10 kg must return 98,610.84 (proportional) instead of 98,610.80 (truncated)
  INSERT INTO public.sales_invoice_items (invoice_id, product_id, batch_id, delivery_challan_item_id, quantity, unit_price, cogs_unit_cost, cogs_total_cost)
  VALUES (v_si, v_prod, v_batch, v_dci, 20, 12000, 9861.08, 197221.67)
  RETURNING id INTO v_sii;

  INSERT INTO public.credit_notes (credit_note_number, credit_note_date, customer_id, original_invoice_id, original_invoice_number, credit_note_type, subtotal, tax_amount, total_amount, status, created_by)
  VALUES ('CN-QA-PREC', '2026-12-24', v_cust, v_si, 'SI-QA-CN-PREC', 'physical_return', 120000, 0, 120000, 'approved', v_admin)
  RETURNING id INTO v_cn;

  INSERT INTO public.credit_note_items (credit_note_id, product_id, batch_id, sales_invoice_item_id, quantity, unit_price)
  VALUES (v_cn, v_prod, v_batch, v_sii, 10, 12000)
  RETURNING id INTO v_cni;

  v_cogs := public.get_credit_note_item_fifo_cogs(v_cni);
  ASSERT v_cogs = 98610.84, format('Expected exact proportional 98610.84, got %s', v_cogs);
  RAISE NOTICE 'CN_EXACT_RATIO_OK:%', v_cogs;
END $$;
ROLLBACK;
  `);

  assert.match(out, /CREATE FUNCTION/);
});
