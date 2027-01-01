import { useEffect, useMemo, useState } from 'react';
import { Download, FileText } from 'lucide-react';
import * as XLSX from 'xlsx';
import { supabase } from '../../../lib/supabase';
import { useFinance } from '../../../contexts/FinanceContext';
import { sanitizeExportRows } from '../../../utils/csvSafe';
import { SectionCard, EmptyState } from './TaxUI';
import { formatFinancePeriod, formatFinancePeriodValue } from '../../../utils/financePeriod';
import { calculateRecognizedPPh } from '../../../utils/taxCalculations';

type ReportId =
  | 'pph_register'
  | 'pph_summary'
  | 'input_ppn'
  | 'output_ppn'
  | 'ppn_payable'
  | 'tax_payments'
  | 'outstanding'
  | 'monthly_summary'
  | 'faktur_register'
  | 'audit_trail';

interface Report {
  id: ReportId;
  label: string;
  description: string;
}

const REPORTS: Report[] = [
  { id: 'pph_register',    label: 'PPh Withholding Register (Detailed)', description: 'Itemized PPh 21/22/23/4(2) with Payee/Staff NIK, NPWP, DPP & Net' },
  { id: 'pph_summary',     label: 'PPh Monthly Summary',                 description: 'Consolidated PPh totals, remittances, and balance per period' },
  { id: 'input_ppn',       label: 'Input PPN Register',                  description: 'PPN Masukan from purchase invoices & expenses' },
  { id: 'output_ppn',      label: 'Output PPN Register',                 description: 'PPN Keluaran from sales invoices with Faktur Pajak' },
  { id: 'ppn_payable',     label: 'PPN Payable Report',                  description: 'Input vs Output vs Carry Forward per period' },
  { id: 'tax_payments',    label: 'Tax Payment Register',                description: 'All remittances with NTPN / Billing Code / Bank' },
  { id: 'outstanding',     label: 'Outstanding Tax',                     description: 'Unpaid balances by period + due date' },
  { id: 'monthly_summary', label: 'Monthly Tax Summary',                 description: 'Consolidated PPN + PPh per month' },
  { id: 'faktur_register', label: 'Faktur Pajak Register',                description: 'All Faktur Pajak issued with status' },
  { id: 'audit_trail',     label: 'Tax Audit Trail',                     description: 'audit_logs entries for tax mutations' },
];

interface Row { [k: string]: string | number | null; }

// Columns that carry ISO timestamps — format them as human-readable dates.
const TIMESTAMP_COLS = new Set([
  'created_at', 'updated_at', 'uploaded_at', 'reported_at', 'filed_at',
  'closed_at', 'reopened_at', 'matched_at', 'Timestamp',
]);
// Columns that are YYYY-MM period strings — use the Finance-wide "Jan-26" format.
const PERIOD_COLS = new Set(['month', 'period_label']);

function fmtCell(col: string, v: string | number | null): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number(v).toLocaleString('id-ID');
  if (TIMESTAMP_COLS.has(col) && typeof v === 'string' && v.length >= 10) {
    // "2026-01-01T00:00:00+00:00" → "1 Jan 2026, 00:00"
    // "2026-01-01" → "1 Jan 2026"
    const d = new Date(v);
    if (!isNaN(d.getTime())) {
      if (v.includes('T')) {
        return d.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
      }
      return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
    }
  }
  if (PERIOD_COLS.has(col) && typeof v === 'string' && /^\d{4}-\d{2}$/.test(v)) {
    return formatFinancePeriodValue(v);
  }
  return String(v);
}

async function fetchReport(id: ReportId, startDate: string, endDate: string): Promise<Row[]> {
  const { data: selectedPeriods } = await supabase
    .from('tax_periods')
    .select('id, tax_type, fiscal_year, period_month, period_start, period_end')
    .lte('period_start', endDate)
    .gte('period_end', startDate);
  const periodIds = (selectedPeriods ?? []).map(period => period.id);
  const ppnPeriodIds = (selectedPeriods ?? []).filter(period => period.tax_type === 'PPN').map(period => period.id);

  switch (id) {
    case 'input_ppn': {
      let query = supabase
        .from('vw_input_ppn_report')
        .select('*')
        .order('expense_date');
      query = ppnPeriodIds.length > 0
        ? query.or(`tax_period_id.in.(${ppnPeriodIds.join(',')}),and(tax_period_id.is.null,expense_date.gte.${startDate},expense_date.lte.${endDate})`)
        : query.is('tax_period_id', null).gte('expense_date', startDate).lte('expense_date', endDate);
      const { data } = await query;
      return ((data ?? []) as any[]).map(r => {
        const hasSupplier = Boolean(r.supplier && r.supplier !== '-');
        const supplierLabel = hasSupplier
          ? r.supplier
          : r.document_type === 'PIB Import'
            ? 'Missing Statutory Payee / Supplier (PIB Import)'
            : 'Missing Supplier Relationship';
        return {
          'Period': (() => { const d = String(r.expense_date ?? ''); return formatFinancePeriod(Number(d.slice(0,4)), Number(d.slice(5,7))); })(),
          'Document Type': r.document_type ?? '',
          'Document': r.reference ?? r.voucher_number ?? r.invoice_number ?? '',
          'Date': r.expense_date ?? '',
          'Supplier': supplierLabel,
          'Supplier NPWP': r.supplier_npwp ?? '-',
          'DPP (Rp)': Number(r.dpp_amount ?? 0),
          'Input PPN (Rp)': Number(r.ppn_amount ?? r.input_ppn ?? r.tax_amount ?? 0),
        };
      });
    }
    case 'output_ppn': {
      let query = supabase
        .from('vw_output_ppn_report')
        .select('*')
        .order('invoice_date');
      query = ppnPeriodIds.length > 0
        ? query.or(`tax_period_id.in.(${ppnPeriodIds.join(',')}),and(tax_period_id.is.null,invoice_date.gte.${startDate},invoice_date.lte.${endDate})`)
        : query.is('tax_period_id', null).gte('invoice_date', startDate).lte('invoice_date', endDate);
      const { data } = await query;
      return ((data ?? []) as any[]).map(r => ({
        'Period': (() => { const d = String(r.invoice_date ?? ''); return formatFinancePeriod(Number(d.slice(0,4)), Number(d.slice(5,7))); })(),
        'Invoice': r.invoice_number ?? '',
        'Date': r.invoice_date ?? '',
        'Output PPN (Rp)': Number(r.ppn_amount ?? r.output_ppn ?? r.tax_amount ?? 0),
      }));
    }
    case 'ppn_payable': {
      const { data } = await supabase
        .from('vw_ppn_net_by_period')
        .select('*')
        .gte('period_end', startDate)
        .lte('period_start', endDate)
        .order('fiscal_year', { ascending: false })
        .order('period_month', { ascending: false });
      return ((data ?? []) as any[]).map(r => ({
        'Period': formatFinancePeriod(Number(r.fiscal_year), Number(r.period_month)),
        'Input PPN (Rp)': Number(r.input_ppn ?? r.input_ppn_amount ?? 0),
        'Output PPN (Rp)': Number(r.output_ppn ?? r.output_ppn_amount ?? 0),
        'Carry Forward In (Rp)': Number(r.carry_forward_in ?? 0),
        'Carry Forward Out (Rp)': Number(r.carry_forward_out ?? 0),
        'PPN Payable / (Credit) (Rp)': Number(r.ppn_payable ?? r.net_ppn ?? r.net_amount ?? 0),
        'Status': r.payment_status ?? r.status ?? 'open',
      }));
    }
    case 'pph_register': {
      // 1. Fetch payment-level PPh allocations falling in date range or associated with selected periods
      const [allocRes, feRes, importRes] = await Promise.all([
        supabase
          .from('finance_expense_pph_allocations')
          .select(`
            id, expense_id, tax_period_id, payment_source, payment_date, payment_amount, recognized_pph_amount, is_reversed, notes,
            tax_period:tax_period_id(fiscal_year, period_month, tax_type)
          `)
          .gte('payment_date', startDate)
          .lte('payment_date', endDate)
          .eq('is_reversed', false),
        supabase
          .from('finance_expenses')
          .select(`
            id, voucher_number, expense_date, amount, pph_amount, pph_dpp_amount, pph_treatment, ppn_amount, stamp_duty_amount, bank_charges_amount, paid_amount,
            tax_period_id, pph_tax_period_id, description, payment_method, expense_category, approval_status,
            pph_code:pph_code_id(code, tax_type, rate),
            suppliers:supplier_id(company_name, npwp),
            staff:staff_id(full_name, employee_code, nik, npwp),
            payees:payee_id(full_name, nik, npwp, business_role)
          `)
          .gt('pph_amount', 0),
        supabase
          .from('finance_expenses')
          .select(`
            id, voucher_number, expense_date, amount, pib_pph_amount, 
            tax_period_id, pph_tax_period_id, description, expense_category, approval_status,
            suppliers:supplier_id(company_name, npwp)
          `)
          .in('expense_category', ['pib_import', 'pph_import'])
          .gte('expense_date', startDate)
          .lte('expense_date', endDate),
      ]);

      const allocations = (allocRes.data ?? []) as any[];
      const allocatedExpenseIds = new Set(allocations.map(a => a.expense_id));
      const feData = (feRes.data ?? []) as any[];
      const feMap = new Map<string, any>(feData.map(e => [e.id, e]));

      // 2. Lines from payment-level allocations
      const allocationRows = allocations.map((alloc: any) => {
        const r = feMap.get(alloc.expense_id) || {};
        const pDate = String(alloc.payment_date || '');
        const periodLabel = pDate ? formatFinancePeriod(Number(pDate.slice(0,4)), Number(pDate.slice(5,7))) : '';
        const partyName = r.payees?.full_name ?? r.staff?.full_name ?? r.suppliers?.company_name ?? '—';
        const partyType = r.payees ? 'Payee / Individual' : r.staff ? 'Staff / Employee' : r.suppliers ? 'Supplier' : 'Other';
        const nik = r.payees?.nik ?? r.staff?.nik ?? null;
        const npwp = r.payees?.npwp ?? r.staff?.npwp ?? r.suppliers?.npwp ?? null;
        const idStatus = npwp ? 'NPWP' : nik ? 'NIK' : 'Missing';
        const gross = Number(alloc.payment_amount || r.amount || 0);
        const pphType = alloc.tax_period?.tax_type || r.pph_code?.tax_type || 'PPh21';
        const pph = Number(alloc.recognized_pph_amount || 0);
        let dpp = gross;
        if (pphType === 'PPh21' || r.expense_category === 'non_permanent_employee_fee') {
          dpp = Math.round(gross * 0.5);
        }
        const net = gross - pph;
        const pphCode = r.pph_code?.code || '—';

        return {
          'Period': periodLabel,
          'Voucher No': r.voucher_number || '—',
          'Date': alloc.payment_date || r.expense_date || '—',
          'Tax Type': pphType,
          'Tax Code': pphCode,
          'Recipient Name': partyName,
          'Recipient Type': partyType,
          'ID Type': idStatus,
          'NIK (Citizen ID)': nik || '',
          'NPWP (Tax ID)': npwp || '',
          'Gross Amount (Rp)': gross,
          'DPP (Rp)': dpp,
          'PPh Withheld (Rp)': pph,
          'Net Paid (Rp)': net,
          'Payment Method': alloc.payment_source || r.payment_method || '—',
          'Status': 'Disbursed (Allocated)',
          'Filing Readiness': (npwp || nik) ? 'Ready' : '⚠️ Missing NIK/NPWP',
          'Notes': alloc.notes || r.description || '',
        };
      });

      // 3. Lines from legacy expenses without allocation rows (where pph_tax_period falls in range or expense_date falls in range)
      const legacyExpenses = feData
        .filter((r: any) => {
          if (allocatedExpenseIds.has(r.id)) return false; // Prevent double-counting!
          if (periodIds.length > 0 && r.pph_tax_period_id) {
            return periodIds.includes(r.pph_tax_period_id);
          }
          const d = String(r.expense_date ?? '');
          return d >= startDate && d <= endDate && r.pph_tax_period_id;
        })
        .map((r: any) => {
          const d = String(r.expense_date ?? '');
          const periodLabel = d ? formatFinancePeriod(Number(d.slice(0,4)), Number(d.slice(5,7))) : '';
          const partyName = r.payees?.full_name ?? r.staff?.full_name ?? r.suppliers?.company_name ?? '—';
          const partyType = r.payees ? 'Payee / Individual' : r.staff ? 'Staff / Employee' : r.suppliers ? 'Supplier' : 'Other';
          const nik = r.payees?.nik ?? r.staff?.nik ?? null;
          const npwp = r.payees?.npwp ?? r.staff?.npwp ?? r.suppliers?.npwp ?? null;
          const idStatus = npwp ? 'NPWP' : nik ? 'NIK' : 'Missing';
          const gross = Number(r.amount || 0);
          const pphType = r.pph_code?.tax_type || 'PPh21';
          const pphInfo = calculateRecognizedPPh(r);
          const pph = pphInfo.recognizedPph;
          let dpp = r.pph_dpp_amount ? Number(r.pph_dpp_amount) : gross;
          if (!r.pph_dpp_amount && (pphType === 'PPh21' || r.expense_category === 'non_permanent_employee_fee')) {
            dpp = Math.round(gross * 0.5);
          }
          const net = gross - pph;
          const pphCode = r.pph_code?.code || '—';

          let status = r.approval_status === 'approved' ? 'Approved' : 'Pending';
          if (!pphInfo.isPaid) {
            status = 'Unpaid (Withholding Pending)';
          } else if (pphInfo.status === 'partial') {
            status = `Partially Paid (${Math.round(pphInfo.paymentRatio * 100)}%)`;
          }

          return {
            'Period': periodLabel,
            'Voucher No': r.voucher_number || '—',
            'Date': r.expense_date || '—',
            'Tax Type': pphType,
            'Tax Code': pphCode,
            'Recipient Name': partyName,
            'Recipient Type': partyType,
            'ID Type': idStatus,
            'NIK (Citizen ID)': nik || '',
            'NPWP (Tax ID)': npwp || '',
            'Gross Amount (Rp)': gross,
            'DPP (Rp)': dpp,
            'PPh Withheld (Rp)': pph,
            'Net Paid (Rp)': net,
            'Payment Method': r.payment_method || '—',
            'Status': status,
            'Filing Readiness': (npwp || nik) ? 'Ready' : '⚠️ Missing NIK/NPWP',
            'Notes': r.description || '',
          };
        });

      const imports = (importRes.data ?? []).map((r: any) => {
        const d = String(r.expense_date ?? '');
        const periodLabel = d ? formatFinancePeriod(Number(d.slice(0,4)), Number(d.slice(5,7))) : '';
        const gross = Number(r.amount || 0);
        const pph = r.expense_category === 'pib_import' ? Number(r.pib_pph_amount || 0) : gross;
        const net = gross - pph;
        const npwp = r.suppliers?.npwp || null;
        return {
          'Period': periodLabel,
          'Voucher No': r.voucher_number || '—',
          'Date': r.expense_date || '—',
          'Tax Type': 'PPh22',
          'Tax Code': 'PPh22 Import (Prepaid)',
          'Recipient Name': r.suppliers?.company_name || '—',
          'Recipient Type': 'Supplier / Bea Cukai',
          'ID Type': npwp ? 'NPWP' : 'Missing',
          'NIK (Citizen ID)': '',
          'NPWP (Tax ID)': npwp || '',
          'Gross Amount (Rp)': gross,
          'DPP (Rp)': gross,
          'Tax Classification': 'Prepaid / Advance Tax (Kredit Pajak PPh 22)',
          'PPh Amount (Rp)': pph,
          'Net Paid (Rp)': net,
          'Payment Method': 'Bank Transfer (PIB)',
          'Status': r.approval_status === 'approved' ? 'Approved (Paid at Customs)' : 'Pending Approval',
          'Filing Readiness': 'Annual Return (SPT Tahunan PPh Badan)',
          'Notes': r.description || '',
        };
      });

      return [...allocationRows, ...legacyExpenses, ...imports];
    }
    case 'pph_summary': {
      const startYM = startDate.slice(0, 7); // "YYYY-MM"
      const endYM   = endDate.slice(0, 7);
      const { data } = await supabase
        .from('vw_pph_by_period_type')
        .select('tax_period_id, fiscal_year, period_month, tax_type, pph_total, pph_paid_total, pph_outstanding, pph_overpaid, status, payment_due_date, filing_due_date')
        .gte('fiscal_year', Number(startYM.slice(0, 4)))
        .lte('fiscal_year', Number(endYM.slice(0, 4)))
        .order('fiscal_year', { ascending: false })
        .order('period_month', { ascending: false })
        .order('tax_type');
      const rows = ((data ?? []) as Row[]).filter(r => {
        const ym = `${r.fiscal_year}-${String(r.period_month).padStart(2, '0')}`;
        return ym >= startYM && ym <= endYM;
      });
      return rows.map(r => ({
        'Period':           formatFinancePeriod(Number(r.fiscal_year), Number(r.period_month)),
        'PPh Type':         r.tax_type === 'PPh_Unifikasi'
          ? 'Internal Consolidated PPh Summary (Do Not Sum With Individual Types)'
          : (r.tax_type as string),
        'PPh Total (Rp)':   Number(r.pph_total ?? 0),
        'Actual Payment (Rp)': Number(r.pph_paid_total ?? 0),
        'Outstanding (Rp)': Number(r.pph_outstanding ?? 0),
        'Overpaid / Credit (Rp)': Number(r.pph_overpaid ?? 0),
        'Status':           (r.payment_status ?? r.status ?? 'open') as string,
        'Payment Due':      (r.payment_due_date as string) ?? '',
        'Filing Due':       (r.filing_due_date as string) ?? '',
      }));
    }
    case 'tax_payments': {
      if (periodIds.length === 0) return [];
      const { data } = await supabase
        .from('tax_payments')
        .select('payment_date, tax_period_id, tax_type, amount, billing_code, ntpn, payment_reference, government_reference, status, journal_entry_id, notes, bank_accounts:bank_account_id(alias, bank_name, account_name)')
        .in('tax_period_id', periodIds)
        .order('payment_date', { ascending: false });
      const periodMap = new Map((selectedPeriods ?? []).map(p => [p.id, p]));
      return ((data ?? []) as Array<Record<string, unknown>>).map(r => {
        const bank = r.bank_accounts as { alias?: string; bank_name?: string; account_name?: string } | null;
        const bankLabel = bank ? (bank.alias || `${bank.bank_name ?? ''} - ${bank.account_name ?? ''}`) : '';
        const period = periodMap.get(r.tax_period_id as string) as any;
        return {
          'Payment Date':   r.payment_date as string,
          'Reference':      (r.payment_reference || r.government_reference || r.ntpn || r.billing_code || '') as string,
          'Tax Period':     period ? formatFinancePeriod(period.fiscal_year, period.period_month) : '',
          'Tax Type':       r.tax_type as string,
          'Amount (Rp)':    Number(r.amount ?? 0),
          'Bank':           bankLabel,
          'NTPN':           (r.ntpn as string) ?? '',
          'Billing Code':   (r.billing_code as string) ?? '',
          'Payment Ref':    (r.payment_reference as string) ?? '',
          'Gov Ref':        (r.government_reference as string) ?? '',
          'Status':         r.status as string,
          'Reconciliation': r.status as string,
          'Notes':          (r.notes as string) ?? '',
        };
      });
    }
    case 'outstanding': {
      if (periodIds.length === 0) return [];
      const { data } = await supabase.from('vw_tax_period_status').select('*').in('id', periodIds);
      return ((data ?? []) as any[])
        .filter(r => Number(r.outstanding_amount ?? 0) > 0.01 || Number(r.overpaid_amount ?? 0) > 0.01)
        .map(r => ({
          'Period': formatFinancePeriod(Number(r.fiscal_year), Number(r.period_month)),
          'Tax Type': r.tax_type,
          'Tax Total (Rp)': Number(r.tax_type === 'PPN' ? (r.net_ppn ?? 0) : (r.pph_total ?? 0)),
          'Actual Payment (Rp)': Number(r.paid_amount ?? 0),
          'Outstanding (Rp)': Number(r.outstanding_amount ?? 0),
          'Overpaid / Credit (Rp)': Number(r.overpaid_amount ?? 0),
          'Status': r.payment_status ?? 'open',
          'Payment Due': r.payment_due_date ?? '',
        }));
    }
    case 'monthly_summary': {
      const { data, error } = await supabase
        .from('vw_monthly_tax_summary')
        .select('*')
        .gte('month', startDate.slice(0, 7))
        .lte('month', endDate.slice(0, 7))
        .order('month', { ascending: false });
      if (error) throw error;
      const LABEL_MAP: Record<string, string> = {
        month: 'Period',
        fiscal_year: 'Fiscal Year',
        period_month: 'Period Month',
        period_label: 'Period',
        input_ppn: 'Input PPN (Rp)',
        output_ppn: 'Output PPN (Rp)',
        net_ppn: 'Net PPN (Rp)',
        ppn_payable: 'PPN Payable (Rp)',
        pph_total: 'PPh Total (Rp)',
        total_tax: 'Total Tax (Rp)',
      };
      return ((data ?? []) as Row[]).map(raw => {
        const out: Row = {};
        for (const [k, v] of Object.entries(raw)) {
          if (k === 'fiscal_year' || k === 'period_month') continue;
          const label = LABEL_MAP[k] || k.replace(/_/g, ' ').replace(/\b\w/g, ch => ch.toUpperCase());
          out[label] = k === 'month' && typeof v === 'string' && /^\d{4}-\d{2}$/.test(v)
            ? formatFinancePeriodValue(v)
            : v;
        }
        return out;
      });
    }
    case 'faktur_register': {
      let query = supabase
        .from('faktur_pajak')
        .select('faktur_number, issue_date, tax_period_id, status, dpp_amount, ppn_amount, reported_at, sales_invoice:sales_invoice_id(invoice_number, customer:customer_id(company_name, npwp))')
        .order('issue_date', { ascending: false });
      // Include Faktur Pajak records whose tax_period_id is NULL by falling back to issue_date range
      query = ppnPeriodIds.length > 0
        ? query.or(`tax_period_id.in.(${ppnPeriodIds.join(',')}),and(tax_period_id.is.null,issue_date.gte.${startDate},issue_date.lte.${endDate})`)
        : query.is('tax_period_id', null).gte('issue_date', startDate).lte('issue_date', endDate);
      const { data, error } = await query;
      if (error) throw error;
      return ((data ?? []) as Array<Record<string, unknown>>).map(r => {
        const inv = r.sales_invoice as { invoice_number?: string; customer?: { company_name?: string; npwp?: string } } | null;
        const cust = inv?.customer;
        return {
          'Faktur Number':  r.faktur_number as string,
          'Issue Date':     r.issue_date as string,
          'Period Link':    r.tax_period_id ? 'Assigned' : 'Unassigned Period',
          'Invoice #':      inv?.invoice_number ?? '',
          'Customer':       cust?.company_name || '',
          'NPWP':           cust?.npwp ?? '',
          'DPP (Rp)':       Number(r.dpp_amount ?? 0),
          'PPN (Rp)':       Number(r.ppn_amount ?? 0),
          'Status':         r.status as string,
          'Reported At':    (r.reported_at as string) ?? '',
        };
      });
    }
    case 'audit_trail': {
      const { data } = await supabase
        .from('audit_logs')
        .select('created_at, user_id, table_name, action_type, record_id, new_values')
        .in('table_name', ['tax_payments','tax_periods','faktur_pajak'])
        .gte('created_at', startDate)
        .lte('created_at', endDate + 'T23:59:59')
        .order('created_at', { ascending: false })
        .limit(1000);
      return ((data ?? []) as Row[]).map(r => ({
        'Timestamp':  r.created_at as string,
        'Table':      r.table_name as string,
        'Action':     r.action_type as string,
        'Record ID':  r.record_id as string,
        'User ID':    r.user_id as string,
        'Details':    JSON.stringify(r.new_values ?? {}),
      }));
    }
    default:
      return [];
  }
}

export function TaxReportsPanel() {
  const { dateRange } = useFinance();
  const [reportId, setReportId] = useState<ReportId>('ppn_payable');
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const activeReport = useMemo(() => REPORTS.find(r => r.id === reportId)!, [reportId]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    fetchReport(reportId, dateRange.startDate, dateRange.endDate)
      .then(data => {
        if (!cancelled) setRows(data);
      })
      .catch((err: any) => {
        if (!cancelled) {
          console.error(err);
          setRows([]);
          setLoadError(err?.message || 'Failed to load tax report. Please retry.');
        }
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [reportId, dateRange.startDate, dateRange.endDate, reloadKey]);

  const columns = useMemo(() => {
    if (rows.length === 0) return [];
    return Object.keys(rows[0]);
  }, [rows]);

  function exportExcel() {
    const aoa: (string | number | null)[][] = [
      [activeReport.label],
      [`Period: ${dateRange.startDate} to ${dateRange.endDate}`],
      [`Created: ${new Date().toISOString().slice(0, 19).replace('T', ' ')}`],
      [`Rows: ${rows.length}`],
      [],
      columns,
      ...sanitizeExportRows(rows).map((r) => columns.map((c) => r[c] ?? null)),
    ];
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, activeReport.label.slice(0, 30));
    XLSX.writeFile(wb, `${activeReport.label.replace(/\s+/g, '_')}_${dateRange.startDate}_${dateRange.endDate}.xlsx`);
  }

  function exportPdf() {
    // Print-friendly HTML rendered in a new window. Users choose "Save as PDF"
    // from the browser print dialog. Reusing the browser's PDF engine keeps us
    // aligned with the existing "print to PDF" pattern used across Finance
    // reports without adding a new dependency.
    const w = window.open('', '_blank');
    if (!w) return;
    const rowsHtml = rows.map(r =>
      `<tr>${columns.map(c => {
        const v = r[c];
        const isNum = typeof v === 'number';
        const cell = fmtCell(c, v);
        return `<td style="border-bottom:1px solid #ddd;padding:4px 8px;${isNum ? 'text-align:right;' : ''}">${cell.replace(/</g,'&lt;')}</td>`;
      }).join('')}</tr>`
    ).join('');
    const html = `<!doctype html>
<html><head><title>${activeReport.label}</title>
<style>
  body{font-family:Arial,sans-serif;font-size:11px;margin:20px;color:#111}
  h1{font-size:18px;margin:0 0 4px}
  h2{font-size:12px;margin:0 0 16px;color:#555;font-weight:normal}
  table{border-collapse:collapse;width:100%}
  th{background:#f3f4f6;text-align:left;padding:6px 8px;border-bottom:2px solid #999;font-size:11px}
  .meta{color:#555;font-size:11px;margin-bottom:8px}
  .footer{margin-top:24px;font-size:9px;color:#999}
  @media print { @page { size: A4 landscape; margin: 10mm; } }
</style></head>
<body>
  <h1>${activeReport.label}</h1>
  <h2>${activeReport.description}</h2>
  <div class="meta">Period: <b>${dateRange.startDate}</b> to <b>${dateRange.endDate}</b> · Created ${new Date().toISOString().slice(0,19).replace('T',' ')} · Rows ${rows.length}</div>
  <table>
    <thead><tr>${columns.map(c => `<th>${c}</th>`).join('')}</tr></thead>
    <tbody>${rowsHtml}</tbody>
  </table>
  <div class="footer">Anzen ERP · Tax Compliance · CA-Quality Report</div>
  <script>window.onload=()=>window.print();</script>
</body></html>`;
    w.document.write(html);
    w.document.close();
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div className="flex items-center gap-2">
          <FileText className="w-4 h-4 text-gray-500" />
          <span className="text-xs text-gray-500 hidden md:inline">
            {dateRange.startDate} → {dateRange.endDate}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            onClick={exportExcel}
            disabled={loading || !!loadError || rows.length === 0}
            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs border rounded-md hover:bg-gray-50 disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5" /> Excel
          </button>
          <button
            onClick={exportPdf}
            disabled={loading || !!loadError || rows.length === 0}
            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs border rounded-md hover:bg-gray-50 disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5" /> PDF
          </button>
        </div>
      </div>

      {loadError && (
        <div className="bg-red-50 border border-red-200 rounded-lg px-3 py-2 flex items-center justify-between gap-3 text-xs text-red-800">
          <span><strong>Unable to load tax report:</strong> {loadError}</span>
          <button
            type="button"
            onClick={() => setReloadKey((k) => k + 1)}
            className="px-2.5 py-1 rounded bg-red-600 text-white font-medium hover:bg-red-700 shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-[240px_1fr] gap-2">
        <SectionCard className="overflow-hidden p-0">
          {REPORTS.map(r => (
            <button
              key={r.id}
              onClick={() => setReportId(r.id)}
              className={`w-full text-left px-2.5 py-1.5 border-b border-gray-100 last:border-b-0 hover:bg-gray-50 ${
                reportId === r.id ? 'bg-blue-50 border-l-2 border-l-blue-500' : 'border-l-2 border-l-transparent'
              }`}
            >
              <div className="text-xs font-medium">{r.label}</div>
              <div className="text-[11px] text-gray-500">{r.description}</div>
            </button>
          ))}
        </SectionCard>

        <div>
          <div className="mb-1.5 text-xs">
            <b>{activeReport.label}</b> — {activeReport.description}
          </div>
          {loading ? (
            <p className="text-gray-500">Loading…</p>
          ) : rows.length === 0 ? (
            <SectionCard><EmptyState icon={<FileText className="w-6 h-6" />} title="No rows in the selected date range" hint="Adjust the date range or pick another report." /></SectionCard>
          ) : (
            <SectionCard>
            <div className="overflow-x-auto">
              <table className="min-w-full text-xs">
                <thead className="bg-gray-50">
                  <tr>
                    {columns.map(c => (
                      <th key={c} className="text-left px-2 py-1.5 border-b whitespace-nowrap">{c}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.slice(0, 500).map((r, i) => (
                    <tr key={i} className="border-t">
                      {columns.map(c => {
                        const v = r[c];
                        const isNum = typeof v === 'number';
                        return (
                          <td
                            key={c}
                            className={`px-2 py-1 whitespace-nowrap ${isNum ? 'text-right tabular-nums' : ''}`}
                          >
                            {fmtCell(c, v)}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
              {rows.length > 500 && (
                <p className="text-[10px] text-gray-500 p-2">
                  Showing first 500 rows. Export to Excel for the full dataset ({rows.length} rows).
                </p>
              )}
            </div>
            </SectionCard>
          )}
        </div>
      </div>
    </div>
  );
}
