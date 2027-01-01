import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

import { getLocalQaDbUrl } from './helpers/localQaDb.mjs';

function runPsql(sql) {
  return execFileSync('psql', [getLocalQaDbUrl(), '-v', 'ON_ERROR_STOP=1', '-At'], {
    input: sql,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
}

test('non-container landed cost automatically syncs FIFO layers, COGS, return COGS, profitability, and stays idempotent', () => {
  const output = runPsql(`
BEGIN;

DO $$
DECLARE
  v_admin uuid; v_cust uuid; v_supp uuid; v_prod uuid; v_batch uuid;
  v_pi uuid; v_pii uuid; v_pira uuid; v_pi_je uuid; v_acc_2110 uuid;
  v_so uuid; v_so_item uuid; v_dc uuid; v_dc_item uuid;
  v_si uuid; v_si_item uuid; v_cn_res jsonb; v_cn_id uuid;
  v_exp_id uuid; v_acc_5100 uuid; v_acc_1130 uuid; v_cogs_je uuid;
  v_unbal int; v_je_before int; v_je_after int;
  v_unit numeric; v_stock numeric; v_close_val numeric; v_si_cogs numeric;
  v_net_cogs_gl numeric; v_layer_lc numeric; v_layer_unit numeric;
  v_prof jsonb; v_ret_cogs numeric; v_net_prod_cost numeric; v_gp numeric;
BEGIN
  SELECT id INTO v_admin FROM public.user_profiles WHERE role = 'admin' LIMIT 1;
  SELECT id INTO v_cust FROM public.customers LIMIT 1;
  SELECT id INTO v_supp FROM public.suppliers LIMIT 1;
  SELECT id INTO v_acc_5100 FROM public.chart_of_accounts WHERE code = '5100';
  SELECT id INTO v_acc_1130 FROM public.chart_of_accounts WHERE code = '1130';
  SELECT id INTO v_acc_2110 FROM public.chart_of_accounts WHERE code = '2110';

  IF v_admin IS NULL OR v_cust IS NULL OR v_supp IS NULL THEN
    RAISE EXCEPTION 'Missing baseline local QA users/parties';
  END IF;

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin::text, 'role', 'authenticated')::text, true);

  -- Ensure an open accounting period covers 2027-02 (rolled back with test transaction)
  INSERT INTO public.accounting_periods (fiscal_year, period_month, start_date, end_date, status)
  SELECT 2027, 2, '2027-02-01', '2027-02-28', 'open'
  WHERE NOT EXISTS (
    SELECT 1 FROM public.accounting_periods
    WHERE fiscal_year = 2027 AND period_month = 2
  );

  -- Isolated synthetic product/PI/batch/FIFO layer in Feb 2027 (rolled back cleanly)
  INSERT INTO public.products (product_name, product_code, category, unit, is_active)
  VALUES ('QA Isolated LC Lifecycle', 'QA-LC-LIFE-01', 'api', 'kg', true)
  RETURNING id INTO v_prod;

  INSERT INTO public.journal_entries (entry_number, entry_date, source_module, reference_number, description, total_debit, total_credit, is_posted, created_by)
  VALUES ('JE-QA-PI-LC-LIFE', '2027-02-01', 'purchase_invoice', 'PI-QA-LC-LIFE', 'QA isolated PI 50 kg @ 60,000', 3000000, 3000000, true, v_admin)
  RETURNING id INTO v_pi_je;
  INSERT INTO public.journal_entry_lines (journal_entry_id, account_id, line_number, debit, credit, description)
  VALUES (v_pi_je, v_acc_1130, 1, 3000000, 0, 'Inventory in 50kg @ 60k'),
         (v_pi_je, v_acc_2110, 2, 0, 3000000, 'AP 50kg @ 60k');

  INSERT INTO public.purchase_invoices (invoice_number, supplier_id, invoice_date, due_date, currency, exchange_rate, subtotal, tax_amount, total_amount, status, journal_entry_id, created_by)
  VALUES ('PI-QA-LC-LIFE', v_supp, '2027-02-01', '2027-03-01', 'IDR', 1, 3000000, 0, 3000000, 'unpaid', v_pi_je, v_admin)
  RETURNING id INTO v_pi;

  INSERT INTO public.purchase_invoice_items (purchase_invoice_id, product_id, quantity, unit_price, line_total)
  VALUES (v_pi, v_prod, 50, 60000, 3000000)
  RETURNING id INTO v_pii;

  PERFORM set_config('app.canonical_stock_engine', 'on', true);
  INSERT INTO public.batches (batch_number, product_id, import_date, import_quantity, current_stock, import_price, cost_per_unit, landed_cost_per_unit, is_active)
  VALUES ('QA-LC-LIFE-B01', v_prod, '2027-02-02', 50, 50, 60000, 60000, 60000, true)
  RETURNING id INTO v_batch;
  PERFORM set_config('app.canonical_stock_engine', 'off', true);

  INSERT INTO public.purchase_invoice_receiving_allocations (purchase_invoice_id, purchase_invoice_item_id, batch_id, received_quantity, status, received_at, operation_id)
  VALUES (v_pi, v_pii, v_batch, 50, 'received', '2027-02-02T08:00:00Z', gen_random_uuid())
  RETURNING id INTO v_pira;

  INSERT INTO public.purchase_batch_cost_layers (receiving_allocation_id, purchase_invoice_id, purchase_invoice_item_id, batch_id, quantity, currency, exchange_rate, transaction_unit_cost, functional_unit_cost, functional_total_cost, landed_cost_amount, final_functional_unit_cost, created_at)
  VALUES (v_pira, v_pi, v_pii, v_batch, 50, 'IDR', 1, 60000, 60000, 3000000, 0, 60000, '2027-02-02T08:00:00Z');

  -- Sell 20 kg via canonical SO -> DC -> SI
  INSERT INTO public.sales_orders (so_number, so_date, customer_id, customer_po_number, customer_po_date, currency, subtotal_amount, tax_amount, total_amount, status, created_by, approved_by)
  VALUES ('SO-QA-LC-TEST', '2027-02-05', v_cust, 'PO-LC-TEST', '2027-02-05', 'IDR', 2000000, 220000, 2220000, 'approved', v_admin, v_admin) RETURNING id INTO v_so;
  INSERT INTO public.sales_order_items (sales_order_id, product_id, quantity, unit_price, tax_percent, tax_amount, line_total)
  VALUES (v_so, v_prod, 20, 100000, 11, 220000, 2000000) RETURNING id INTO v_so_item;
  INSERT INTO public.delivery_challans (challan_number, challan_date, customer_id, delivery_address, sales_order_id, approval_status, created_by)
  VALUES ('DC-QA-LC-TEST', '2027-02-10', v_cust, 'Jl. QA Test No. 1, Jakarta', v_so, 'pending_approval', v_admin) RETURNING id INTO v_dc;
  INSERT INTO public.delivery_challan_items (challan_id, product_id, batch_id, sales_order_item_id, quantity, pack_size, number_of_packs)
  VALUES (v_dc, v_prod, v_batch, v_so_item, 20, 25, 1) RETURNING id INTO v_dc_item;
  UPDATE public.delivery_challans SET approval_status='approved', approved_by=v_admin, approved_at='2027-02-10T10:00:00Z', approval_operation_id=gen_random_uuid() WHERE id = v_dc;
  INSERT INTO public.sales_invoices (invoice_number, invoice_date, due_date, customer_id, sales_order_id, subtotal, tax_amount, total_amount, payment_status, created_by)
  VALUES ('SI-QA-LC-TEST', '2027-02-10', '2027-03-10', v_cust, v_so, 2000000, 220000, 2220000, 'pending', v_admin) RETURNING id INTO v_si;
  INSERT INTO public.sales_invoice_items (invoice_id, product_id, batch_id, delivery_challan_item_id, quantity, unit_price, tax_rate, cogs_unit_cost, cogs_total_cost)
  VALUES (v_si, v_prod, v_batch, v_dc_item, 20, 100000, 11, 60000, 1200000) RETURNING id INTO v_si_item;
  INSERT INTO public.journal_entries (entry_number, entry_date, source_module, reference_id, reference_number, description, total_debit, total_credit, is_posted, created_by)
  VALUES ('JE-QA-SI-LC-TEST', '2027-02-10', 'sales_cogs', v_si, 'SI-QA-LC-TEST', 'QA initial COGS 20 kg @ 60,000', 1200000, 1200000, true, v_admin) RETURNING id INTO v_cogs_je;
  INSERT INTO public.journal_entry_lines (journal_entry_id, account_id, line_number, debit, credit, description)
  VALUES (v_cogs_je, v_acc_5100, 1, 1200000, 0, 'COGS 20kg @ 60k'),
         (v_cogs_je, v_acc_1130, 2, 0, 1200000, 'Inventory out 20kg @ 60k');

  -- Return 5 kg (saleable)
  v_cn_res := public.create_credit_note_atomic(
    jsonb_build_object('credit_note_date','2027-02-14','customer_id',v_cust,'original_invoice_id',v_si,'original_invoice_number','SI-QA-LC-TEST','reason','QA 5kg return','currency','IDR','subtotal',500000,'tax_amount',55000,'total_amount',555000,'credit_note_type','physical_return','business_case','partial_physical_return','stock_disposition','saleable'),
    jsonb_build_array(jsonb_build_object('product_id',v_prod,'batch_id',v_batch,'original_invoice_item_id',v_si_item,'quantity',5,'unit_price',100000,'tax_rate',11,'line_total',500000))
  );
  v_cn_id := (v_cn_res->>'credit_note_id')::uuid;
  UPDATE public.credit_notes SET status='approved', approved_by=v_admin, approval_date='2027-02-14T12:00:00Z' WHERE id=v_cn_id;

  -- S1: Approve Rp 500,000 freight (NO manual FIFO layer update)
  INSERT INTO public.finance_expenses (
    voucher_number, expense_date, expense_category, amount, ppn_amount, pph_amount, stamp_duty_amount,
    bank_charges_amount, description, supplier_id, batch_id, include_in_landed_cost, approval_status, created_by
  ) VALUES (
    'EXP-QA-LC-500K-T', '2027-02-16', 'freight_import', 500000, 0, 0, 0,
    0, 'QA post-sale capitalizable freight', v_supp, v_batch, true, 'pending_approval', v_admin
  ) RETURNING id INTO v_exp_id;
  PERFORM public.approve_finance_expense(v_exp_id, v_admin);

  SELECT landed_cost_per_unit, current_stock INTO v_unit, v_stock FROM public.batches WHERE id = v_batch;
  SELECT landed_cost_amount, final_functional_unit_cost INTO v_layer_lc, v_layer_unit FROM public.purchase_batch_cost_layers WHERE batch_id = v_batch;
  SELECT cogs_total_cost INTO v_si_cogs FROM public.sales_invoice_items WHERE id = v_si_item;
  SELECT COALESCE(SUM(jel.debit - jel.credit), 0) INTO v_net_cogs_gl
    FROM public.journal_entry_lines jel JOIN public.journal_entries je ON je.id = jel.journal_entry_id JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
   WHERE coa.code = '5100' AND je.is_posted AND NOT COALESCE(je.is_reversed, false) AND je.entry_date BETWEEN '2027-02-01' AND '2027-02-28';
  v_prof := public.get_sales_profitability_summary('2027-02-01'::date, '2027-02-28'::date);
  v_ret_cogs := (v_prof->'company'->>'return_cogs')::numeric;
  v_net_prod_cost := (v_prof->'company'->>'net_product_cost')::numeric;
  v_gp := (v_prof->'company'->>'gross_profit')::numeric;
  v_close_val := ROUND(v_stock * v_unit, 2);

  ASSERT v_unit = 70000 AND v_layer_lc = 500000 AND v_layer_unit = 70000, 'S1 layer/unit mismatch';
  ASSERT v_close_val = 2450000 AND v_si_cogs = 1400000 AND v_ret_cogs = 350000, 'S1 valuation/COGS mismatch';
  ASSERT v_net_cogs_gl = 1050000 AND v_net_prod_cost = 1050000 AND v_gp = 450000, 'S1 net COGS/GP mismatch';
  ASSERT (v_close_val + v_net_cogs_gl) = 3500000, 'S1 conservation mismatch';

  -- S2: 500k -> 750k
  UPDATE public.finance_expenses SET amount = 750000 WHERE id = v_exp_id;
  SELECT landed_cost_per_unit, current_stock INTO v_unit, v_stock FROM public.batches WHERE id = v_batch;
  v_prof := public.get_sales_profitability_summary('2027-02-01'::date, '2027-02-28'::date);
  ASSERT v_unit = 75000 AND ROUND(v_stock * v_unit, 2) = 2625000 AND (v_prof->'company'->>'gross_profit')::numeric = 375000, 'S2 failed';

  -- S3: 750k -> 500k
  UPDATE public.finance_expenses SET amount = 500000 WHERE id = v_exp_id;
  SELECT landed_cost_per_unit INTO v_unit FROM public.batches WHERE id = v_batch;
  ASSERT v_unit = 70000, 'S3 failed';

  -- S4: Exclude (0)
  UPDATE public.finance_expenses SET include_in_landed_cost = false WHERE id = v_exp_id;
  SELECT landed_cost_per_unit INTO v_unit FROM public.batches WHERE id = v_batch;
  ASSERT v_unit = 60000, 'S4 failed';

  -- S5: Re-enable (500k)
  UPDATE public.finance_expenses SET include_in_landed_cost = true WHERE id = v_exp_id;
  SELECT landed_cost_per_unit INTO v_unit FROM public.batches WHERE id = v_batch;
  ASSERT v_unit = 70000, 'S5 failed';

  -- S6: 3x idempotency
  SELECT COUNT(*) INTO v_je_before FROM public.journal_entries WHERE is_posted AND NOT COALESCE(is_reversed, false);
  PERFORM public.recalculate_batch_landed_cost(v_batch);
  PERFORM public.recalculate_batch_landed_cost(v_batch);
  PERFORM public.recalculate_batch_landed_cost(v_batch);
  SELECT COUNT(*) INTO v_je_after FROM public.journal_entries WHERE is_posted AND NOT COALESCE(is_reversed, false);
  ASSERT v_je_after = v_je_before, 'S6 duplicate JEs posted';

  -- S7: Zero unbalanced JEs
  SELECT COUNT(*) INTO v_unbal FROM public.journal_entries
   WHERE is_posted AND NOT COALESCE(is_reversed, false) AND ABS(total_debit - total_credit) > 0.01;
  ASSERT v_unbal = 0, 'S7 unbalanced JE detected';

  RAISE NOTICE 'LANDED_COST_LIFECYCLE_OK';
END $$;

ROLLBACK;
`);

  assert.match(output, /BEGIN/);
  assert.match(output, /ROLLBACK/);
});
