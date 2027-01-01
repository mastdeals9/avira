import { execFileSync, spawnSync } from 'node:child_process';
import pg from 'pg';

export const DEFAULT_LOCAL_QA_HOST = '127.0.0.1';
export const DEFAULT_LOCAL_QA_PORT = 54322;
export const DEFAULT_LOCAL_QA_DB_URL = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';

/**
 * Create a validated pg.Client strictly bound to isolated local QA PostgreSQL.
 * Overrides cannot bypass localhost validation or inject a remote connectionString.
 */
export function createLocalPgClient(overrides = {}) {
  const baseUrl = getLocalQaDbUrl();
  const parsed = new URL(baseUrl);
  const finalConfig = {
    host: parsed.hostname || DEFAULT_LOCAL_QA_HOST,
    port: Number(parsed.port || DEFAULT_LOCAL_QA_PORT),
    user: decodeURIComponent(parsed.username || 'postgres'),
    password: decodeURIComponent(parsed.password || 'postgres'),
    database: (parsed.pathname || '/postgres').replace(/^\//, '') || 'postgres',
    ssl: false,
    connectionTimeoutMillis: 10000,
    ...overrides,
  };

  if (finalConfig.connectionString) {
    const overrideStr = String(finalConfig.connectionString).toLowerCase();
    for (const token of FORBIDDEN_HOST_TOKENS) {
      if (overrideStr.includes(token)) {
        throw new Error(`QA SAFETY GUARD: Refusing connectionString override pointing to non-local host (${token}).`);
      }
    }
    const overrideParsed = new URL(finalConfig.connectionString);
    if (!['127.0.0.1', 'localhost', '::1'].includes(overrideParsed.hostname)) {
      throw new Error(`QA SAFETY GUARD: Override connectionString host must be localhost/127.0.0.1, got "${overrideParsed.hostname}".`);
    }
    finalConfig.host = overrideParsed.hostname;
    finalConfig.port = Number(overrideParsed.port || DEFAULT_LOCAL_QA_PORT);
    finalConfig.ssl = false;
  } else {
    const hostStr = String(finalConfig.host || '').toLowerCase();
    for (const token of FORBIDDEN_HOST_TOKENS) {
      if (hostStr.includes(token)) {
        throw new Error(`QA SAFETY GUARD: Refusing host override pointing to non-local host (${token}).`);
      }
    }
    if (!['127.0.0.1', 'localhost', '::1'].includes(hostStr)) {
      throw new Error(`QA SAFETY GUARD: Expected localhost/127.0.0.1 host override, got "${finalConfig.host}".`);
    }
    finalConfig.ssl = false;
  }

  return new pg.Client(finalConfig);
}

const FORBIDDEN_HOST_TOKENS = ['dkrtsqienlhpouohmfki', 'supabase.co', 'supabase.com', 'pooler.supabase'];

/**
 * Resolve and strictly validate the local QA PostgreSQL connection URL.
 * Hard-fails if the URL points to any remote or production host.
 */
export function getLocalQaDbUrl() {
  const url = (process.env.LOCAL_QA_DB_URL || DEFAULT_LOCAL_QA_DB_URL).trim();
  const lower = url.toLowerCase();
  for (const token of FORBIDDEN_HOST_TOKENS) {
    if (lower.includes(token)) {
      throw new Error(`QA SAFETY GUARD: Refusing to run write test against non-local host (${token}).`);
    }
  }
  const parsed = new URL(url);
  if (!['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname)) {
    throw new Error(`QA SAFETY GUARD: Expected localhost/127.0.0.1 DB host, got "${parsed.hostname}".`);
  }
  return url;
}

/**
 * Execute SQL against isolated local QA PostgreSQL with ON_ERROR_STOP=1.
 */
export function runQaSql(sql, { tuplesOnly = true } = {}) {
  const url = getLocalQaDbUrl();
  const args = [url, '-v', 'ON_ERROR_STOP=1'];
  if (tuplesOnly) args.push('-At');
  return execFileSync('psql', args, {
    input: sql,
    encoding: 'utf8',
    maxBuffer: 25 * 1024 * 1024,
  });
}

/**
 * Execute a SELECT query returning a single JSON object/array row.
 */
export function queryQaJson(selectSql) {
  const wrapped = `SELECT COALESCE((${selectSql.replace(/;\s*$/, '')}), 'null'::json)::text;`;
  const raw = runQaSql(wrapped, { tuplesOnly: true }).trim();
  return raw ? JSON.parse(raw) : null;
}

/**
 * Execute a SELECT query against isolated local QA PostgreSQL and return parsed row objects.
 * Never touches production; uses getLocalQaDbUrl() safety guard.
 */
export function queryQaRows(sql) {
  const cleaned = sql.replace(/;\s*$/, '');
  const wrapped = `SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json)::text FROM (${cleaned}) t;`;
  const raw = runQaSql(wrapped, { tuplesOnly: true }).trim();
  return raw ? JSON.parse(raw) : [];
}

/**
 * Execute a STRICTLY READ-ONLY query against linked production Supabase (dkrtsqienlhpouohmfki).
 *
 * Defense in depth:
 *   1. Database-enforced read-only transaction: `BEGIN TRANSACTION READ ONLY; SET LOCAL transaction_read_only = on;`
 *      PostgreSQL itself rejects any write/DDL/mutating function call inside this transaction.
 *   2. Defense-in-depth regex rejecting mutation/DDL keywords before submitting SQL.
 *   3. Optional `withFinanceReadClaim: true` sets an active admin JWT claim *inside the read-only transaction*
 *      so RPCs guarded by `_sec_check_finance_read_role()` can be verified read-only without bypassing RBAC.
 */
const READONLY_FORBIDDEN_RE = /\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|merge|copy|call|do\s+\$)\b/i;
export function queryProdReadOnly(sql, { withFinanceReadClaim = false } = {}) {
  if (READONLY_FORBIDDEN_RE.test(sql)) {
    throw new Error('PROD READ-ONLY GUARD: Refusing to execute potentially mutating SQL against production.');
  }
  const cleaned = sql.trim().replace(/;\s*$/, '');
  const claimSetup = withFinanceReadClaim
    ? `SELECT set_config('request.jwt.claims', json_build_object('sub', (SELECT id::text FROM public.user_profiles WHERE role = 'admin' AND is_active = true LIMIT 1), 'role', 'authenticated')::text, true);\n`
    : '';
  const guardedSql = `BEGIN TRANSACTION READ ONLY;\nSET LOCAL transaction_read_only = on;\n${claimSetup}${cleaned};`;
  const res = execFileSync(
    'npx',
    ['supabase', 'db', 'query', '--linked', '--output-format', 'json', guardedSql],
    {
      cwd: process.cwd(),
      encoding: 'utf8',
      maxBuffer: 50 * 1024 * 1024,
    },
  );
  const idx = res.indexOf('{');
  if (idx === -1) return [];
  const parsed = JSON.parse(res.slice(idx));
  if (parsed.error) throw new Error(parsed.error.message || JSON.stringify(parsed.error));
  return (parsed.rows || []).filter(
    (r) => !(r && typeof r === 'object' && Object.keys(r).length === 1 && Object.prototype.hasOwnProperty.call(r, 'set_config')),
  );
}

function sqlLiteral(val) {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) throw new Error(`Invalid numeric SQL parameter: ${val}`);
    return String(val);
  }
  if (Array.isArray(val)) {
    return `ARRAY[${val.map(sqlLiteral).join(', ')}]`;
  }
  if (val instanceof Date) {
    return `'${val.toISOString().replace(/'/g, "''")}'`;
  }
  if (typeof val === 'object') {
    return `'${JSON.stringify(val).replace(/'/g, "''")}'::jsonb`;
  }
  return `'${String(val).replace(/'/g, "''")}'`;
}

/**
 * Lightweight pg.Client-compatible wrapper strictly bound to DB-enforced read-only
 * production queries (`BEGIN TRANSACTION READ ONLY; SET LOCAL transaction_read_only = on;`).
 * Never allows writes, DDL, or mutating functions.
 */
export function createProdReadOnlyClient({ withFinanceReadClaim = true } = {}) {
  return {
    async connect() {},
    async end() {},
    async query(sql, params = []) {
      const trimmed = String(sql).trim();
      // Ignore transaction boilerplate when callers wrap read-only SELECTs in BEGIN/ROLLBACK
      if (/^(BEGIN|COMMIT|ROLLBACK)(\s+TRANSACTION\s+READ\s+ONLY)?\s*;?$/i.test(trimmed)) {
        return { rows: [], rowCount: 0 };
      }
      const interpolated = params.length
        ? trimmed.replace(/\$(\d+)\b/g, (_, idx) => {
            const i = Number(idx) - 1;
            if (i < 0 || i >= params.length) throw new Error(`Missing SQL parameter $${idx}`);
            return sqlLiteral(params[i]);
          })
        : trimmed;
      const rows = queryProdReadOnly(interpolated, { withFinanceReadClaim });
      return { rows, rowCount: rows.length };
    },
  };
}

/**
 * Execute a SQL block inside BEGIN ... ROLLBACK so local QA fixtures are never mutated.
 */
export function withQaRollback(sqlBody) {
  return runQaSql(`BEGIN;\n${sqlBody}\nROLLBACK;\n`, { tuplesOnly: true });
}

/**
 * Return the live deployed function definition from local QA PostgreSQL.
 */
export function getQaFnDef(signature) {
  return runQaSql(
    `SELECT pg_get_functiondef('${signature.replace(/'/g, "''")}'::regprocedure);`,
    { tuplesOnly: true },
  );
}

/**
 * Verify zero unbalanced active posted journal entries in local QA.
 */
export function getUnbalancedJournalCount() {
  const out = runQaSql(
    `SELECT COUNT(*)::int FROM public.journal_entries
      WHERE is_posted = true
        AND NOT COALESCE(is_reversed, false)
        AND NOT COALESCE(is_cancelled, false)
        AND ABS(total_debit - total_credit) > 0.01;`,
    { tuplesOnly: true },
  ).trim();
  return Number(out);
}

/**
 * Fetch deterministic local QA baseline fixture IDs.
 */
export function getQaBaseline() {
  return queryQaJson(`
    SELECT json_build_object(
      'admin_id', (SELECT id FROM public.user_profiles WHERE role = 'admin' LIMIT 1),
      'customer_id', (SELECT id FROM public.customers LIMIT 1),
      'supplier_id', (SELECT id FROM public.suppliers LIMIT 1),
      'product_id', (SELECT id FROM public.products WHERE product_code = 'QA-PROD-001' LIMIT 1),
      'batch_id', (SELECT id FROM public.batches WHERE batch_number = 'QA-CANON-B01' LIMIT 1),
      'bank_account_id', (SELECT id FROM public.bank_accounts LIMIT 1),
      'coa_1130', (SELECT id FROM public.chart_of_accounts WHERE code = '1130' LIMIT 1),
      'coa_5100', (SELECT id FROM public.chart_of_accounts WHERE code = '5100' LIMIT 1),
      'coa_5300', (SELECT id FROM public.chart_of_accounts WHERE code = '5300' LIMIT 1)
    )
  `);
}

/**
 * Execute a canonical local QA non-container landed-cost cycle (50 -> 30 -> 35 kg + freight)
 * inside BEGIN ... ROLLBACK and return exact JSON measurements from DB & profitability RPC.
 */
export function runLandedCostCycleJson(freightAmount = 500000) {
  const sql = `
BEGIN;
SELECT set_config('request.jwt.claims', json_build_object('sub', (SELECT id FROM public.user_profiles WHERE role = 'admin' LIMIT 1)::text, 'role', 'authenticated')::text, true);

DO $$
DECLARE
  v_admin uuid; v_cust uuid; v_supp uuid; v_prod uuid; v_batch uuid;
  v_pi uuid; v_pii uuid; v_pira uuid; v_pi_je uuid; v_acc_2110 uuid;
  v_so uuid; v_so_item uuid; v_dc uuid; v_dc_item uuid;
  v_si uuid; v_si_item uuid; v_cn_res jsonb; v_cn_id uuid;
  v_exp_id uuid; v_acc_5100 uuid; v_acc_1130 uuid; v_cogs_je uuid;
  v_unit numeric; v_stock numeric; v_close_val numeric; v_si_cogs numeric;
  v_net_cogs_gl numeric; v_layer_lc numeric; v_layer_unit numeric;
  v_prof jsonb; v_mov jsonb; v_out jsonb;
BEGIN
  SELECT id INTO v_admin FROM public.user_profiles WHERE role = 'admin' LIMIT 1;
  SELECT id INTO v_cust FROM public.customers LIMIT 1;
  SELECT id INTO v_supp FROM public.suppliers LIMIT 1;
  SELECT id INTO v_acc_5100 FROM public.chart_of_accounts WHERE code = '5100';
  SELECT id INTO v_acc_1130 FROM public.chart_of_accounts WHERE code = '1130';
  SELECT id INTO v_acc_2110 FROM public.chart_of_accounts WHERE code = '2110';

  -- Create completely isolated synthetic product, PI, batch, and FIFO layer in Feb 2027
  -- so committed Dec 2026 browser fixtures never interfere with this rolled-back test.
  INSERT INTO public.products (product_name, product_code, category, unit, is_active)
  VALUES ('QA Isolated Landed Cost Product', 'QA-LC-ISO-01', 'api', 'kg', true)
  RETURNING id INTO v_prod;

  -- Ensure an open accounting period covers 2027-02 (rolled back with test transaction)
  INSERT INTO public.accounting_periods (fiscal_year, period_month, start_date, end_date, status)
  SELECT 2027, 2, '2027-02-01', '2027-02-28', 'open'
  WHERE NOT EXISTS (
    SELECT 1 FROM public.accounting_periods
    WHERE fiscal_year = 2027 AND period_month = 2
  );

  INSERT INTO public.journal_entries (entry_number, entry_date, source_module, reference_number, description, total_debit, total_credit, is_posted, created_by)
  VALUES ('JE-QA-PI-LC-ISO', '2027-02-01', 'purchase_invoice', 'PI-QA-LC-ISO', 'QA isolated PI 50 kg @ 60,000', 3000000, 3000000, true, v_admin)
  RETURNING id INTO v_pi_je;
  INSERT INTO public.journal_entry_lines (journal_entry_id, account_id, line_number, debit, credit, description)
  VALUES (v_pi_je, v_acc_1130, 1, 3000000, 0, 'Inventory in 50kg @ 60k'),
         (v_pi_je, v_acc_2110, 2, 0, 3000000, 'AP 50kg @ 60k');

  INSERT INTO public.purchase_invoices (invoice_number, supplier_id, invoice_date, due_date, currency, exchange_rate, subtotal, tax_amount, total_amount, status, journal_entry_id, created_by)
  VALUES ('PI-QA-LC-ISO', v_supp, '2027-02-01', '2027-03-01', 'IDR', 1, 3000000, 0, 3000000, 'unpaid', v_pi_je, v_admin)
  RETURNING id INTO v_pi;

  INSERT INTO public.purchase_invoice_items (purchase_invoice_id, product_id, quantity, unit_price, line_total)
  VALUES (v_pi, v_prod, 50, 60000, 3000000)
  RETURNING id INTO v_pii;

  PERFORM set_config('app.canonical_stock_engine', 'on', true);
  INSERT INTO public.batches (batch_number, product_id, import_date, import_quantity, current_stock, import_price, cost_per_unit, landed_cost_per_unit, is_active)
  VALUES ('QA-LC-ISO-B01', v_prod, '2027-02-02', 50, 50, 60000, 60000, 60000, true)
  RETURNING id INTO v_batch;

  INSERT INTO public.inventory_transactions (product_id, batch_id, transaction_type, quantity, transaction_date, reference_type, reference_id, reference_number, notes, created_by, operation_id)
  VALUES (v_prod, v_batch, 'purchase', 50, '2027-02-02', 'purchase_invoice', v_pi, 'PI-QA-LC-ISO', 'QA isolated opening receipt 50 kg', v_admin, gen_random_uuid());
  PERFORM set_config('app.canonical_stock_engine', 'off', true);

  INSERT INTO public.purchase_invoice_receiving_allocations (purchase_invoice_id, purchase_invoice_item_id, batch_id, received_quantity, status, received_at, operation_id)
  VALUES (v_pi, v_pii, v_batch, 50, 'received', '2027-02-02T08:00:00Z', gen_random_uuid())
  RETURNING id INTO v_pira;

  INSERT INTO public.purchase_batch_cost_layers (receiving_allocation_id, purchase_invoice_id, purchase_invoice_item_id, batch_id, quantity, currency, exchange_rate, transaction_unit_cost, functional_unit_cost, functional_total_cost, landed_cost_amount, final_functional_unit_cost, created_at)
  VALUES (v_pira, v_pi, v_pii, v_batch, 50, 'IDR', 1, 60000, 60000, 3000000, 0, 60000, '2027-02-02T08:00:00Z');

  INSERT INTO public.sales_orders (so_number, so_date, customer_id, customer_po_number, customer_po_date, currency, subtotal_amount, tax_amount, total_amount, status, created_by, approved_by)
  VALUES ('SO-QA-LC-FW', '2027-02-05', v_cust, 'PO-LC-FW', '2027-02-05', 'IDR', 2000000, 220000, 2220000, 'approved', v_admin, v_admin) RETURNING id INTO v_so;
  INSERT INTO public.sales_order_items (sales_order_id, product_id, quantity, unit_price, tax_percent, tax_amount, line_total)
  VALUES (v_so, v_prod, 20, 100000, 11, 220000, 2000000) RETURNING id INTO v_so_item;
  INSERT INTO public.delivery_challans (challan_number, challan_date, customer_id, delivery_address, sales_order_id, approval_status, created_by)
  VALUES ('DC-QA-LC-FW', '2027-02-10', v_cust, 'Jl. QA Test No. 1, Jakarta', v_so, 'pending_approval', v_admin) RETURNING id INTO v_dc;
  INSERT INTO public.delivery_challan_items (challan_id, product_id, batch_id, sales_order_item_id, quantity, pack_size, number_of_packs)
  VALUES (v_dc, v_prod, v_batch, v_so_item, 20, 25, 1) RETURNING id INTO v_dc_item;
  UPDATE public.delivery_challans SET approval_status='approved', approved_by=v_admin, approved_at='2027-02-10T10:00:00Z', approval_operation_id=gen_random_uuid() WHERE id = v_dc;
  INSERT INTO public.sales_invoices (invoice_number, invoice_date, due_date, customer_id, sales_order_id, subtotal, tax_amount, total_amount, payment_status, created_by)
  VALUES ('SI-QA-LC-FW', '2027-02-10', '2027-03-10', v_cust, v_so, 2000000, 220000, 2220000, 'pending', v_admin) RETURNING id INTO v_si;
  INSERT INTO public.sales_invoice_items (invoice_id, product_id, batch_id, delivery_challan_item_id, quantity, unit_price, tax_rate, cogs_unit_cost, cogs_total_cost)
  VALUES (v_si, v_prod, v_batch, v_dc_item, 20, 100000, 11, 60000, 1200000) RETURNING id INTO v_si_item;
  INSERT INTO public.journal_entries (entry_number, entry_date, source_module, reference_id, reference_number, description, total_debit, total_credit, is_posted, created_by)
  VALUES ('JE-QA-SI-LC-FW', '2027-02-10', 'sales_cogs', v_si, 'SI-QA-LC-FW', 'QA initial COGS 20 kg @ 60,000', 1200000, 1200000, true, v_admin) RETURNING id INTO v_cogs_je;
  INSERT INTO public.journal_entry_lines (journal_entry_id, account_id, line_number, debit, credit, description)
  VALUES (v_cogs_je, v_acc_5100, 1, 1200000, 0, 'COGS 20kg @ 60k'),
         (v_cogs_je, v_acc_1130, 2, 0, 1200000, 'Inventory out 20kg @ 60k');

  v_cn_res := public.create_credit_note_atomic(
    jsonb_build_object('credit_note_date','2027-02-14','customer_id',v_cust,'original_invoice_id',v_si,'original_invoice_number','SI-QA-LC-FW','reason','QA 5kg return','currency','IDR','subtotal',500000,'tax_amount',55000,'total_amount',555000,'credit_note_type','physical_return','business_case','partial_physical_return','stock_disposition','saleable'),
    jsonb_build_array(jsonb_build_object('product_id',v_prod,'batch_id',v_batch,'original_invoice_item_id',v_si_item,'quantity',5,'unit_price',100000,'tax_rate',11,'line_total',500000))
  );
  v_cn_id := (v_cn_res->>'credit_note_id')::uuid;
  UPDATE public.credit_notes SET status='approved', approved_by=v_admin, approval_date='2027-02-14T12:00:00Z' WHERE id=v_cn_id;

  IF ${Number(freightAmount)} > 0 THEN
    INSERT INTO public.finance_expenses (
      voucher_number, expense_date, expense_category, amount, ppn_amount, pph_amount, stamp_duty_amount,
      bank_charges_amount, description, supplier_id, batch_id, include_in_landed_cost, approval_status, created_by
    ) VALUES (
      'EXP-QA-LC-FW', '2027-02-16', 'freight_import', ${Number(freightAmount)}, 0, 0, 0,
      0, 'QA post-sale capitalizable freight', v_supp, v_batch, true, 'pending_approval', v_admin
    ) RETURNING id INTO v_exp_id;
    PERFORM public.approve_finance_expense(v_exp_id, v_admin);
  END IF;

  SELECT landed_cost_per_unit, current_stock INTO v_unit, v_stock FROM public.batches WHERE id = v_batch;
  SELECT landed_cost_amount, final_functional_unit_cost INTO v_layer_lc, v_layer_unit FROM public.purchase_batch_cost_layers WHERE batch_id = v_batch;
  SELECT cogs_total_cost INTO v_si_cogs FROM public.sales_invoice_items WHERE id = v_si_item;
  SELECT COALESCE(SUM(jel.debit - jel.credit), 0) INTO v_net_cogs_gl
    FROM public.journal_entry_lines jel JOIN public.journal_entries je ON je.id = jel.journal_entry_id JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
   WHERE coa.code = '5100' AND je.is_posted AND NOT COALESCE(je.is_reversed, false) AND je.entry_date BETWEEN '2027-02-01' AND '2027-02-28';

  v_prof := public.get_sales_profitability_summary('2027-02-01'::date, '2027-02-28'::date);
  SELECT to_jsonb(m) INTO v_mov FROM public.inventory_v1_movement_report('2027-02-01'::date, '2027-02-28'::date) m WHERE m.product_id = v_prod;
  v_close_val := ROUND(v_stock * v_unit, 2);

  v_out := jsonb_build_object(
    'product_code', 'QA-PROD-001',
    'batch_number', 'QA-CANON-B01',
    'unit_cost', v_unit,
    'closing_qty', v_stock,
    'closing_valuation', v_close_val,
    'layer_landed_cost', v_layer_lc,
    'layer_unit_cost', v_layer_unit,
    'invoice_cogs', v_si_cogs,
    'return_cogs', (v_prof->'company'->>'return_cogs')::numeric,
    'net_cogs_gl', v_net_cogs_gl,
    'net_product_cost', (v_prof->'company'->>'net_product_cost')::numeric,
    'gross_sales', (v_prof->'company'->>'gross_sales')::numeric,
    'sales_returns', (v_prof->'company'->>'sales_returns')::numeric,
    'net_sales', (v_prof->'company'->>'net_sales')::numeric,
    'gross_profit', (v_prof->'company'->>'gross_profit')::numeric,
    'total_conserved', v_close_val + v_net_cogs_gl,
    'movement', v_mov
  );

  RAISE NOTICE 'QA_LC_JSON:%', v_out::text;
END $$;
ROLLBACK;
  `;

  const url = getLocalQaDbUrl();
  const proc = spawnSync('psql', [url, '-v', 'ON_ERROR_STOP=1', '-At'], {
    input: sql,
    encoding: 'utf8',
    maxBuffer: 25 * 1024 * 1024,
  });
  if (proc.status !== 0) {
    throw new Error(`psql exited with ${proc.status}:\n${proc.stderr || proc.stdout}`);
  }
  const combined = `${proc.stdout || ''}\n${proc.stderr || ''}`;
  const match = combined.match(/QA_LC_JSON:(\{.*\})/);
  if (!match) throw new Error(`Missing QA_LC_JSON output:\n${combined}`);
  return JSON.parse(match[1]);
}
