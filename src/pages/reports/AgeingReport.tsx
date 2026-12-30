import { useEffect, useRef, useState } from 'react';
import { getLocalDateString } from '../../utils/dateFormat';
import { supabase } from '../../lib/supabase';
import { FALLBACK_COMPANY } from '../../types/company';
import { FileDown, ChevronDown, ChevronUp, AlertTriangle, Mail, CheckSquare, X, Send, Loader, MessageCircle } from 'lucide-react';
import { useLanguage } from '../../contexts/LanguageContext';
import { useAuth } from '../../contexts/AuthContext';
import { useFinance } from '../../contexts/FinanceContext';
import { FloatingField, FLOAT_INPUT, FLOAT_TEXTAREA } from '../../components/finance/FloatingField';
import { SapRow } from '../../components/finance/SapLayout';
import { showToast } from '../../components/ToastNotification';
import {
  AGEING_BUCKET_LABELS,
  classifyAgeingBucket,
  computeDaysPastDue,
  type AgeingBucketKey,
} from '../../utils/historicalAgeing';

interface InvoiceDetail {
  id: string;
  invoice_number: string;
  invoice_date: string;
  due_date: string;
  total_amount: number;
  paid_amount: number;
  balance: number;
  days_overdue: number | null;
}

interface CustomerAgeing {
  customer_id: string;
  customer_name: string;
  customer_email: string;
  customer_phone: string;
  total_outstanding: number;
  invoice_count: number;
  oldest_overdue_days: number;
  invoices: InvoiceDetail[];
}

interface ReminderModal {
  customer: CustomerAgeing;
}

interface TaskModal {
  customer: CustomerAgeing;
}

export function AgeingReport() {
  const { t } = useLanguage();
  const { profile } = useAuth();
  const { dateRange } = useFinance();
  const [ageingData, setAgeingData] = useState<CustomerAgeing[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const loadSeqRef = useRef(0);
  const [asOfDate, setAsOfDate] = useState(dateRange.endDate);
  const [historicalMode, setHistoricalMode] = useState(false);
  const [historicalTab, setHistoricalTab] = useState<'ar' | 'ap'>('ar');
  const [historicalApRows, setHistoricalApRows] = useState<Array<{
    purchase_invoice_id: string;
    invoice_number: string;
    supplier_id: string;
    supplier_name: string;
    invoice_date: string;
    due_date: string;
    currency: string;
    invoice_total: number;
    paid_to_date: number;
    historical_balance: number;
    days_overdue: number | null;
    bucket: AgeingBucketKey;
  }>>([]);
  const [expandedCustomers, setExpandedCustomers] = useState<Set<string>>(new Set());
  const [expandedSuppliers, setExpandedSuppliers] = useState<Set<string>>(new Set());
  const [reminderModal, setReminderModal] = useState<ReminderModal | null>(null);
  const [taskModal, setTaskModal] = useState<TaskModal | null>(null);
  const [reminderSending, setReminderSending] = useState(false);
  const [taskSaving, setTaskSaving] = useState(false);
  const [companyName, setCompanyName] = useState(FALLBACK_COMPANY.company_name);
  const [reminderNote, setReminderNote] = useState('');
  const [taskTitle, setTaskTitle] = useState('');
  const [taskDeadline, setTaskDeadline] = useState('');
  const [taskPriority, setTaskPriority] = useState<'low' | 'medium' | 'high'>('high');

  useEffect(() => {
    loadAgeingData();
  }, [asOfDate, historicalMode, historicalTab]);

  // Keep the dedicated ageing report aligned with Finance's global reporting
  // period when the user changes the end date. The local control remains
  // available for an explicit as-of override within the report.
  useEffect(() => {
    setAsOfDate(dateRange.endDate);
  }, [dateRange.endDate]);

  useEffect(() => {
    supabase
      .from('company_profiles')
      .select('company_name')
      .lte('effective_from', getLocalDateString())
      .order('effective_from', { ascending: false })
      .limit(1)
      .maybeSingle()
      .then(({ data }) => { if (data?.company_name) setCompanyName(data.company_name); });
  }, []);

  const loadAgeingData = async () => {
    const seq = ++loadSeqRef.current;
    try {
      setLoading(true);
      setLoadError(null);

      // Fail-closed historical mode: NEVER silently fall back to current balances!
      if (historicalMode) {
        if (historicalTab === 'ap') {
          const { data: apRows, error: apErr } = await supabase.rpc('get_historical_ap_balances', {
            p_as_of_date: asOfDate,
          });
          if (seq !== loadSeqRef.current) return;
          if (apErr) {
            setHistoricalApRows([]);
            setAgeingData([]);
            setLoadError(`Historical AP point-in-time RPC unavailable: ${apErr.message}. Current balances are intentionally NOT shown as historical.`);
            return;
          }
          const rawAp = (apRows || []) as Array<any>;
          const supplierIds = Array.from(new Set(rawAp.map((r) => String(r.supplier_id || '')).filter(Boolean)));
          const supplierNameMap = new Map<string, string>();
          if (supplierIds.length > 0) {
            const { data: supps } = await supabase
              .from('suppliers')
              .select('id, company_name')
              .in('id', supplierIds);
            for (const s of (supps || []) as Array<{ id: string; company_name?: string | null }>) {
              if (s.company_name) supplierNameMap.set(s.id, s.company_name);
            }
          }
          setHistoricalApRows(rawAp.map((r) => {
            const signedDays = computeDaysPastDue(r.due_date, asOfDate);
            return {
              purchase_invoice_id: r.purchase_invoice_id,
              invoice_number: r.invoice_number,
              supplier_id: r.supplier_id,
              supplier_name: supplierNameMap.get(r.supplier_id) || 'Unknown Supplier',
              invoice_date: r.invoice_date,
              due_date: r.due_date,
              currency: r.currency || 'IDR',
              invoice_total: Number(r.invoice_total || 0),
              paid_to_date: Number(r.paid_to_date || 0),
              historical_balance: Number(r.historical_balance || 0),
              days_overdue: signedDays,
              bucket: classifyAgeingBucket(signedDays),
            };
          }));
          setAgeingData([]);
          return;
        }

        const { data: histRows, error: histErr } = await supabase.rpc('get_historical_ar_balances', {
          p_as_of_date: asOfDate,
        });
        if (seq !== loadSeqRef.current) return;
        if (histErr) {
          setAgeingData([]);
          setHistoricalApRows([]);
          setLoadError(`Historical AR point-in-time RPC unavailable: ${histErr.message}. Current balances are intentionally NOT shown as historical.`);
          return;
        }
        const rawAr = (histRows || []) as Array<{
          invoice_id: string;
          invoice_number: string;
          customer_id: string;
          invoice_date: string;
          due_date: string;
          invoice_total: number;
          paid_to_date: number;
          credited_to_date: number;
          historical_balance: number;
          days_overdue: number;
        }>;
        const customerIds = Array.from(new Set(rawAr.map((r) => String(r.customer_id || '')).filter(Boolean)));
        const customerMap = new Map<string, { name: string; email: string; phone: string }>();
        if (customerIds.length > 0) {
          // Do NOT filter is_active=true so inactive historical customers keep their real names.
          const { data: custs } = await supabase
            .from('customers')
            .select('id, company_name, email, phone')
            .in('id', customerIds);
          for (const c of (custs || []) as Array<{ id: string; company_name?: string | null; email?: string | null; phone?: string | null }>) {
            customerMap.set(c.id, {
              name: c.company_name || 'Unknown Customer',
              email: c.email || '',
              phone: c.phone || '',
            });
          }
        }
        const grouped = new Map<string, CustomerAgeing>();
        for (const r of rawAr) {
          const bal = Number(r.historical_balance || 0);
          if (bal <= 0.01) continue;
          const custInfo = customerMap.get(r.customer_id);
          const signedDays = computeDaysPastDue(r.due_date, asOfDate);
          const existing = grouped.get(r.customer_id) || {
            customer_id: r.customer_id,
            customer_name: custInfo?.name || 'Unknown Customer',
            customer_email: custInfo?.email || '',
            customer_phone: custInfo?.phone || '',
            total_outstanding: 0,
            invoice_count: 0,
            oldest_overdue_days: signedDays ?? -999,
            invoices: [],
          };
          existing.total_outstanding += bal;
          existing.invoice_count += 1;
          if (signedDays !== null) {
            existing.oldest_overdue_days = Math.max(existing.oldest_overdue_days, signedDays);
          }
          existing.invoices.push({
            id: r.invoice_id,
            invoice_number: r.invoice_number,
            invoice_date: r.invoice_date,
            due_date: r.due_date,
            total_amount: Number(r.invoice_total || 0),
            paid_amount: Number(r.paid_to_date || 0) + Number(r.credited_to_date || 0),
            balance: bal,
            days_overdue: signedDays,
          });
          grouped.set(r.customer_id, existing);
        }
        setHistoricalApRows([]);
        setAgeingData(Array.from(grouped.values()).sort((a, b) => b.total_outstanding - a.total_outstanding));
        return;
      }
      setHistoricalApRows([]);

      const { data: invoices, error } = await supabase
        .from('sales_invoices')
        .select('*, customers(company_name, email, phone)')
        .in('payment_status', ['pending', 'partial'])
        .lte('invoice_date', asOfDate)
        .order('due_date');

      if (error) throw error;

      const activePostedInvoices = (invoices || []).filter((inv: any) => {
        const docStatus = String(inv.document_status || 'posted').toLowerCase();
        if (['cancelled', 'draft', 'void', 'voided', 'reversed'].includes(docStatus)) return false;
        if (inv.is_draft) return false;
        if (inv.notes?.includes('[CANCELLED') || inv.notes?.toLowerCase().startsWith('cancelled')) return false;
        return true;
      });

      const invoicesWithBalances = (await Promise.all(
        activePostedInvoices.map(async (inv) => {
          const { data: paidData, error: paidError } = await supabase
            .rpc('get_invoice_paid_amount', { p_invoice_id: inv.id });
          if (paidError) throw paidError;

          const paidAmount = Number(paidData) || 0;
          const balance = Math.max(0, Number(inv.total_amount || 0) - paidAmount);
          if (balance <= 0) return null;

          const dueDate = new Date(inv.due_date);
          const today = new Date(asOfDate);
          const daysOverdue = Math.floor((today.getTime() - dueDate.getTime()) / (1000 * 60 * 60 * 24));

          return {
            id: inv.id,
            customer_id: inv.customer_id,
            customer_name: inv.customers?.company_name || 'Unknown',
            customer_email: inv.customers?.email || '',
            customer_phone: inv.customers?.phone || '',
            invoice_number: inv.invoice_number,
            invoice_date: inv.invoice_date,
            due_date: inv.due_date,
            total_amount: inv.total_amount,
            paid_amount: paidAmount,
            balance,
            days_overdue: daysOverdue
          };
        })
      )).filter((row): row is NonNullable<typeof row> => row !== null);

      const customerMap = new Map<string, CustomerAgeing>();

      invoicesWithBalances.forEach(inv => {
        const customerId = inv.customer_id;

        if (!customerMap.has(customerId)) {
          customerMap.set(customerId, {
            customer_id: customerId,
            customer_name: inv.customer_name,
            customer_email: inv.customer_email,
            customer_phone: inv.customer_phone,
            total_outstanding: 0,
            invoice_count: 0,
            oldest_overdue_days: -999,
            invoices: []
          });
        }

        const data = customerMap.get(customerId)!;
        data.total_outstanding += inv.balance;
        data.invoice_count += 1;
        data.oldest_overdue_days = Math.max(data.oldest_overdue_days, inv.days_overdue);
        data.invoices.push(inv);
      });

      const sortedData = Array.from(customerMap.values()).sort((a, b) => {
        if (a.oldest_overdue_days !== b.oldest_overdue_days) {
          return b.oldest_overdue_days - a.oldest_overdue_days;
        }
        return b.total_outstanding - a.total_outstanding;
      });

      if (seq !== loadSeqRef.current) return;
      setAgeingData(sortedData);
    } catch (error: any) {
      if (seq !== loadSeqRef.current) return;
      console.error('Error loading ageing data:', error);
      setAgeingData([]);
      setLoadError(error?.message || 'Failed to load ageing report. Please retry.');
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  };

  const toggleCustomer = (customerId: string) => {
    const newExpanded = new Set(expandedCustomers);
    if (newExpanded.has(customerId)) {
      newExpanded.delete(customerId);
    } else {
      newExpanded.add(customerId);
    }
    setExpandedCustomers(newExpanded);
  };

  const exportToCSV = () => {
    const rows: string[][] = [];
    rows.push(['Customer', 'Total Outstanding', 'Invoices', 'Oldest Overdue (Days)', 'Status']);

    ageingData.forEach(customer => {
      rows.push([
        customer.customer_name,
        customer.total_outstanding.toString(),
        customer.invoice_count.toString(),
        customer.oldest_overdue_days.toString(),
        customer.oldest_overdue_days > 90 ? 'CRITICAL' : customer.oldest_overdue_days > 0 ? 'OVERDUE' : 'CURRENT'
      ]);

      rows.push(['', 'Invoice #', 'Invoice Date', 'Due Date', 'Amount', 'Paid', 'Balance', 'Days Overdue']);
      customer.invoices.forEach(inv => {
        rows.push([
          '',
          inv.invoice_number,
          inv.invoice_date,
          inv.due_date,
          inv.total_amount.toString(),
          inv.paid_amount.toString(),
          inv.balance.toString(),
          inv.days_overdue === null ? 'Due Date Missing' : inv.days_overdue.toString()
        ]);
      });
      rows.push(['']);
    });

    const csvContent = rows.map(row => row.join(',')).join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ageing_report_${asOfDate}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const openReminderModal = (customer: CustomerAgeing) => {
    const overdueList = customer.invoices
      .filter(i => i.days_overdue !== null && i.days_overdue > 0)
      .map(i => `- Invoice ${i.invoice_number} (${i.days_overdue} days overdue, balance: Rp ${i.balance.toLocaleString('id-ID')})`)
      .join('\n');

    setReminderNote(
      `Dear ${customer.customer_name},\n\nThis is a payment reminder for the following outstanding invoices:\n\n${overdueList}\n\nTotal Outstanding: Rp ${customer.total_outstanding.toLocaleString('id-ID')}\n\nKindly arrange payment at your earliest convenience.\n\nThank you.`
    );
    setReminderModal({ customer });
  };

  const handleSendReminder = async () => {
    if (!reminderModal) return;

    const customerEmail = reminderModal.customer.customer_email;
    if (!customerEmail) {
      showToast({ type: 'warning', title: 'Missing email', message: 'This customer has no email address on file. Please update the customer record first.' });
      return;
    }

    setReminderSending(true);
    try {
      const { data: result, error } = await supabase.functions.invoke('send-app-notifications', {
        body: {
          type: 'payment_reminder',
          sender_user_id: profile?.id,
          data: {
            customer_email: customerEmail,
            customer_name: reminderModal.customer.customer_name,
            customer_id: reminderModal.customer.customer_id,
            reminder_body: reminderNote,
          }
        }
      });

      if (error) throw error;

      if (result?.result?.error) {
        throw new Error(result.result.error as string);
      }

      showToast({ type: 'success', title: 'Reminder sent', message: `Sent from ${result?.result?.sender ?? 'your Gmail account'}.` });
      setReminderModal(null);
      setReminderNote('');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      console.error('Failed to send reminder:', msg);
      showToast({ type: 'error', title: 'Failed to send reminder', message: `${msg} — check CRM → Gmail Settings.` });
    } finally {
      setReminderSending(false);
    }
  };

  const handleWhatsAppReminder = (customer: CustomerAgeing) => {
    if (!customer.customer_phone) {
      showToast({ type: 'warning', title: 'Missing phone', message: 'This customer has no phone number on file. Please update the customer record first.' });
      return;
    }

    const overdueInvoices = customer.invoices.filter(i => i.days_overdue !== null && i.days_overdue > 0);
    const invoiceLines = overdueInvoices
      .map(i => `• ${i.invoice_number} — Rp ${i.balance.toLocaleString('id-ID')} (${i.days_overdue}d overdue)`)
      .join('\n');

    const message = `Dear ${customer.customer_name},\n\nThis is a payment reminder for the following outstanding invoices:\n\n${invoiceLines}\n\nTotal Outstanding: Rp ${customer.total_outstanding.toLocaleString('id-ID')}\n\nKindly arrange payment at your earliest convenience.\n\nThank you,\n${companyName}`;

    const phone = customer.customer_phone.replace(/\D/g, '');
    const formattedPhone = phone.startsWith('0') ? `62${phone.slice(1)}` : phone.startsWith('62') ? phone : `62${phone}`;
    const url = `https://wa.me/${formattedPhone}?text=${encodeURIComponent(message)}`;
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  const openTaskModal = (customer: CustomerAgeing) => {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    setTaskTitle(`Follow up payment – ${customer.customer_name} (Rp ${customer.total_outstanding.toLocaleString('id-ID')} outstanding)`);
    setTaskDeadline(getLocalDateString(tomorrow));
    setTaskPriority(customer.oldest_overdue_days > 60 ? 'high' : 'medium');
    setTaskModal({ customer });
  };

  const handleCreateTask = async () => {
    if (!taskModal || !taskTitle.trim()) return;
    setTaskSaving(true);
    try {
      const { error } = await supabase.from('tasks').insert({
        title: taskTitle.trim(),
        description: `Outstanding balance: Rp ${taskModal.customer.total_outstanding.toLocaleString('id-ID')}\nOldest overdue: ${taskModal.customer.oldest_overdue_days} days\n\nInvoices:\n${taskModal.customer.invoices.map(i => `${i.invoice_number}: Rp ${i.balance.toLocaleString('id-ID')} (${i.days_overdue}d)`).join('\n')}`,
        deadline: taskDeadline ? new Date(taskDeadline).toISOString() : null,
        priority: taskPriority,
        status: 'pending',
        customer_id: taskModal.customer.customer_id,
        created_by: profile?.id,
        assigned_users: profile?.id ? [profile.id] : []
      });

      if (error) throw error;

      showToast({ type: 'success', title: 'Created', message: 'Follow-up task created.' });
      setTaskModal(null);
      setTaskTitle('');
    } catch (err) {
      console.error('Failed to create task:', err);
      showToast({ type: 'error', title: 'Failed to create task', message: 'Please try again.' });
    } finally {
      setTaskSaving(false);
    }
  };

  const getDaysOverdueColor = (days: number | null) => {
    if (days === null) return 'text-amber-700 font-medium';
    if (days < 0) return 'text-green-600';
    if (days === 0) return 'text-gray-600';
    if (days <= 30) return 'text-yellow-600';
    if (days <= 60) return 'text-orange-600';
    if (days <= 90) return 'text-red-600';
    return 'text-red-900 font-bold';
  };

  const getDaysOverdueBadge = (days: number | null) => {
    if (days === null) return { text: 'Due Date Missing', color: 'bg-amber-100 text-amber-800' };
    if (days < 0) return { text: t('not_due', 'Not Due'), color: 'bg-green-100 text-green-800' };
    if (days === 0) return { text: t('due_today', 'Due Today'), color: 'bg-gray-100 text-gray-800' };
    if (days <= 30) return { text: `${days}d ${t('overdue', 'Overdue')}`, color: 'bg-yellow-100 text-yellow-800' };
    if (days <= 60) return { text: `${days}d ${t('overdue', 'Overdue')}`, color: 'bg-orange-100 text-orange-800' };
    if (days <= 90) return { text: `${days}d ${t('overdue', 'Overdue')}`, color: 'bg-red-100 text-red-800' };
    return { text: `${days}d ${t('critical', 'CRITICAL')}`, color: 'bg-red-200 text-red-900 font-bold' };
  };

  const totalOutstanding = ageingData.reduce((sum, c) => sum + c.total_outstanding, 0);
  const totalInvoices = ageingData.reduce((sum, c) => sum + c.invoice_count, 0);
  const criticalCustomers = ageingData.filter(c => c.oldest_overdue_days > 90).length;

  const exportHistoricalApToCSV = () => {
    const headers = ['Supplier', 'Invoice #', 'Currency', 'Invoice Date', 'Due Date', 'Total', 'Paid to Date', 'Balance', 'Days Past Due', 'Bucket'];
    const rows = historicalApRows.map((r) => [
      `"${r.supplier_name.replace(/"/g, '""')}"`,
      r.invoice_number,
      r.currency,
      r.invoice_date,
      r.due_date,
      r.invoice_total.toFixed(2),
      r.paid_to_date.toFixed(2),
      r.historical_balance.toFixed(2),
      r.days_overdue === null ? '' : String(r.days_overdue),
      AGEING_BUCKET_LABELS[r.bucket],
    ]);
    const csv = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `historical_ap_ageing_${asOfDate}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const toggleSupplier = (key: string) => {
    setExpandedSuppliers((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const isHistoricalAp = historicalMode && historicalTab === 'ap';

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex min-h-14 flex-wrap items-center justify-between gap-3 bg-white rounded-lg border border-gray-200 px-4 py-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="text-xs font-medium text-gray-700">As of:</div>
          <input name="as_of_date" aria-label="As Of Date"
            type="date"
            value={asOfDate}
            onChange={(e) => setAsOfDate(e.target.value)}
            className="h-8 border border-gray-300 rounded-md px-2.5 text-xs focus:ring-1 focus:ring-blue-500"
          />
          <label className="inline-flex items-center gap-1.5 text-xs text-gray-700 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={historicalMode}
              onChange={(e) => setHistoricalMode(e.target.checked)}
              className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
            />
            <span>Historical point-in-time</span>
          </label>
          {historicalMode && (
            <div className="inline-flex rounded border border-gray-300 overflow-hidden text-xs">
              <button
                type="button"
                onClick={() => setHistoricalTab('ar')}
                className={`px-2 py-0.5 font-medium ${historicalTab === 'ar' ? 'bg-blue-600 text-white' : 'bg-white text-gray-700 hover:bg-gray-50'}`}
              >
                AR
              </button>
              <button
                type="button"
                onClick={() => setHistoricalTab('ap')}
                className={`px-2 py-0.5 font-medium ${historicalTab === 'ap' ? 'bg-blue-600 text-white' : 'bg-white text-gray-700 hover:bg-gray-50'}`}
              >
                AP
              </button>
            </div>
          )}
        </div>
        <button
          onClick={isHistoricalAp ? exportHistoricalApToCSV : exportToCSV}
          disabled={loading || !!loadError || (isHistoricalAp ? historicalApRows.length === 0 : ageingData.length === 0)}
          className="inline-flex min-h-[32px] items-center gap-2 bg-green-600 text-white px-3 py-1.5 rounded-md text-xs font-medium hover:bg-green-700 transition disabled:opacity-50"
        >
          <FileDown className="w-3.5 h-3.5" />
          {isHistoricalAp ? 'Export AP CSV' : t('export_csv', 'Export CSV')}
        </button>
      </div>

      {isHistoricalAp && !loadError && (
        <div className="space-y-3">
          {loading ? (
            <div className="bg-white border border-gray-200 rounded-lg p-8 text-center">
              <div className="inline-block animate-spin rounded-full h-6 w-6 border-b-2 border-blue-600" />
              <p className="mt-2 text-xs text-gray-500">Loading historical AP snapshot…</p>
            </div>
          ) : (() => {
            const byCurrency = new Map<string, {
              total: number;
              due_date_missing: number;
              not_yet_due: number;
              due_today: number;
              days_1_30: number;
              days_31_60: number;
              days_61_90: number;
              days_91_plus: number;
              count: number;
              suppliers: Set<string>;
            }>();
            const bySupplierCurrency = new Map<string, {
              key: string;
              supplier_id: string;
              supplier_name: string;
              currency: string;
              total: number;
              oldest_days: number | null;
              invoices: typeof historicalApRows;
            }>();
            for (const row of historicalApRows) {
              const cur = row.currency || 'IDR';
              const g = byCurrency.get(cur) || {
                total: 0, due_date_missing: 0, not_yet_due: 0, due_today: 0, days_1_30: 0, days_31_60: 0, days_61_90: 0, days_91_plus: 0, count: 0, suppliers: new Set<string>(),
              };
              g.total += row.historical_balance;
              g.count += 1;
              g[row.bucket] += row.historical_balance;
              g.suppliers.add(row.supplier_id);
              byCurrency.set(cur, g);

              const sk = `${row.supplier_id}::${cur}`;
              const sg = bySupplierCurrency.get(sk) || {
                key: sk, supplier_id: row.supplier_id, supplier_name: row.supplier_name, currency: cur, total: 0, oldest_days: row.days_overdue, invoices: [],
              };
              sg.total += row.historical_balance;
              if (row.days_overdue !== null) {
                sg.oldest_days = sg.oldest_days === null ? row.days_overdue : Math.max(sg.oldest_days, row.days_overdue);
              }
              sg.invoices.push(row);
              bySupplierCurrency.set(sk, sg);
            }
            const supplierList = Array.from(bySupplierCurrency.values()).sort((a, b) => a.currency.localeCompare(b.currency) || b.total - a.total);
            return (
              <>
                <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
                  <div className="px-3 py-2 bg-slate-50 border-b border-gray-200 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-slate-900">Historical Purchase Invoice AP as of {asOfDate} (Excludes Expense Bills)</span>
                    <span className="text-slate-500">purchase_invoices lacks cancelled_at; post-cutoff cancellations cannot be reconstructed automatically.</span>
                  </div>
                  {byCurrency.size === 0 ? (
                    <div className="p-6 text-center text-xs text-slate-500">No historical purchase-invoice AP balances open as of {asOfDate}.</div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs border-collapse">
                        <thead className="bg-slate-100 text-slate-700 border-b border-slate-200">
                          <tr>
                            <th className="px-2.5 py-1.5 text-left">Currency</th>
                            <th className="px-2.5 py-1.5 text-right">Suppliers</th>
                            <th className="px-2.5 py-1.5 text-right">Open PIs</th>
                            <th className="px-2.5 py-1.5 text-right">Due Date Missing</th>
                            <th className="px-2.5 py-1.5 text-right">Not Yet Due</th>
                            <th className="px-2.5 py-1.5 text-right">Due Today</th>
                            <th className="px-2.5 py-1.5 text-right">1–30d</th>
                            <th className="px-2.5 py-1.5 text-right">31–60d</th>
                            <th className="px-2.5 py-1.5 text-right">61–90d</th>
                            <th className="px-2.5 py-1.5 text-right">91+d</th>
                            <th className="px-2.5 py-1.5 text-right">Total Historical AP</th>
                          </tr>
                        </thead>
                        <tbody>
                          {Array.from(byCurrency.entries()).map(([cur, g]) => (
                            <tr key={cur} className="border-t border-slate-100">
                              <td className="px-2.5 py-1.5 font-semibold text-slate-900">{cur}</td>
                              <td className="px-2.5 py-1.5 text-right tabular-nums">{g.suppliers.size}</td>
                              <td className="px-2.5 py-1.5 text-right tabular-nums">{g.count}</td>
                              <td className="px-2.5 py-1.5 text-right tabular-nums text-amber-700">{g.due_date_missing.toLocaleString('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                              <td className="px-2.5 py-1.5 text-right tabular-nums">{g.not_yet_due.toLocaleString('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                              <td className="px-2.5 py-1.5 text-right tabular-nums">{g.due_today.toLocaleString('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                              <td className="px-2.5 py-1.5 text-right tabular-nums">{g.days_1_30.toLocaleString('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                              <td className="px-2.5 py-1.5 text-right tabular-nums">{g.days_31_60.toLocaleString('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                              <td className="px-2.5 py-1.5 text-right tabular-nums">{g.days_61_90.toLocaleString('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                              <td className="px-2.5 py-1.5 text-right tabular-nums">{g.days_91_plus.toLocaleString('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                              <td className="px-2.5 py-1.5 text-right tabular-nums font-bold text-slate-900">{g.total.toLocaleString('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                {supplierList.length > 0 && (
                  <div className="bg-white border border-gray-200 rounded-lg divide-y divide-gray-200 overflow-hidden">
                    {supplierList.map((sup) => {
                      const isOpen = expandedSuppliers.has(sup.key);
                      return (
                        <div key={sup.key}>
                          <button
                            type="button"
                            onClick={() => toggleSupplier(sup.key)}
                            className="w-full px-3 py-2 hover:bg-gray-50 flex items-center justify-between gap-3 text-left text-xs"
                          >
                            <span className="flex items-center gap-2 min-w-0">
                              {isOpen ? <ChevronUp className="w-3.5 h-3.5 text-gray-400 shrink-0" /> : <ChevronDown className="w-3.5 h-3.5 text-gray-400 shrink-0" />}
                              <span className="font-medium text-gray-900 truncate">{sup.supplier_name}</span>
                              <span className="text-gray-500 shrink-0">{sup.invoices.length} PI(s)</span>
                            </span>
                            <span className="font-bold tabular-nums text-gray-900 shrink-0">
                              {sup.currency} {sup.total.toLocaleString('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                            </span>
                          </button>
                          {isOpen && (
                            <div className="bg-gray-50 px-3 pb-2 overflow-x-auto">
                              <table className="w-full text-xs">
                                <thead className="border-b border-gray-300 text-[11px] text-gray-600">
                                  <tr>
                                    <th className="py-1 px-2 text-left">PI #</th>
                                    <th className="py-1 px-2 text-left">Invoice Date</th>
                                    <th className="py-1 px-2 text-left">Due Date</th>
                                    <th className="py-1 px-2 text-right">Total ({sup.currency})</th>
                                    <th className="py-1 px-2 text-right">Paid</th>
                                    <th className="py-1 px-2 text-right">Balance</th>
                                    <th className="py-1 px-2 text-center">Ageing</th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-gray-200">
                                  {sup.invoices.map((inv) => (
                                    <tr key={inv.purchase_invoice_id}>
                                      <td className="py-1 px-2 font-mono text-blue-700">{inv.invoice_number}</td>
                                      <td className="py-1 px-2">{inv.invoice_date}</td>
                                      <td className="py-1 px-2">{inv.due_date || 'Due Date Missing'}</td>
                                      <td className="py-1 px-2 text-right tabular-nums">{inv.invoice_total.toLocaleString('id-ID', { minimumFractionDigits: 2 })}</td>
                                      <td className="py-1 px-2 text-right tabular-nums text-green-700">{inv.paid_to_date.toLocaleString('id-ID', { minimumFractionDigits: 2 })}</td>
                                      <td className="py-1 px-2 text-right tabular-nums font-semibold">{inv.historical_balance.toLocaleString('id-ID', { minimumFractionDigits: 2 })}</td>
                                      <td className="py-1 px-2 text-center">
                                        {inv.days_overdue === null
                                          ? 'Due Date Missing'
                                          : inv.days_overdue < 0
                                            ? `Due in ${Math.abs(inv.days_overdue)}d`
                                            : inv.days_overdue === 0
                                              ? 'Due Today'
                                              : `${inv.days_overdue}d (${AGEING_BUCKET_LABELS[inv.bucket]})`}
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            );
          })()}
        </div>
      )}

      {loadError && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-3 flex items-center justify-between gap-3 text-xs text-red-800">
          <span><strong>Unable to load ageing report:</strong> {loadError}</span>
          <button
            type="button"
            onClick={loadAgeingData}
            className="px-2.5 py-1 rounded bg-red-600 text-white font-medium hover:bg-red-700 shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {/* AR Stats & Table — strictly mutually exclusive with Historical AP and loadError */}
      {!isHistoricalAp && !loadError && (
      <>
      {/* Stats */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div className="bg-white rounded-lg shadow-sm p-4 border-l-4 border-blue-500">
          <p className="text-[10px] text-gray-600">{t('total_outstanding', 'Total Outstanding')}</p>
          <p className="text-base font-bold text-gray-900 mt-0.5">
            Rp {totalOutstanding.toLocaleString('id-ID', { minimumFractionDigits: 2 })}
          </p>
        </div>
        <div className="bg-white rounded-lg shadow-sm p-4 border-l-4 border-gray-400">
          <p className="text-[10px] text-gray-600">{t('total_invoices', 'Total Invoices')}</p>
          <p className="text-base font-bold text-gray-900 mt-0.5">{totalInvoices}</p>
        </div>
        <div className="bg-white rounded-lg shadow-sm p-4 border-l-4 border-orange-500">
          <p className="text-[10px] text-gray-600">{t('nav.customers')}</p>
          <p className="text-base font-bold text-gray-900 mt-0.5">{ageingData.length}</p>
        </div>
        <div className="bg-white rounded-lg shadow-sm p-4 border-l-4 border-red-600">
          <p className="text-[10px] text-gray-600 flex items-center gap-1">
            <AlertTriangle className="w-3 h-3 text-red-600" />
            {t('critical_90_days', 'Critical (90+ days)')}
          </p>
          <p className="text-base font-bold text-red-900 mt-0.5">{criticalCustomers}</p>
        </div>
      </div>

      {/* Data Table */}
      <div className="bg-white rounded border border-gray-200 overflow-hidden">
        {loading ? (
          <div className="p-8 text-center">
            <div className="inline-block animate-spin rounded-full h-6 w-6 border-b-2 border-blue-600"></div>
            <p className="mt-2 text-sm text-gray-500">{t('loading', 'Loading ageing data')}...</p>
          </div>
        ) : ageingData.length === 0 ? (
          <div className="p-8 text-center text-gray-500">
            <p className="text-sm font-medium">{t('no_outstanding', 'No Outstanding Invoices')}</p>
            <p className="text-xs mt-1">{t('all_paid', 'All invoices are fully paid!')}</p>
          </div>
        ) : (
          <div className="divide-y divide-gray-200">
            {ageingData.map((customer) => {
              const isExpanded = expandedCustomers.has(customer.customer_id);
              const badge = getDaysOverdueBadge(customer.oldest_overdue_days);

              return (
                <div key={customer.customer_id}>
                  <div className="min-h-14 px-4 py-3 hover:bg-gray-50 flex items-center justify-between gap-3">
                    <div
                      className="flex-1 flex items-center gap-3 cursor-pointer"
                      onClick={() => toggleCustomer(customer.customer_id)}
                    >
                      <button className="text-gray-400 hover:text-gray-600 flex-shrink-0">
                        {isExpanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                      </button>
                      <div className="flex-1 min-w-0">
                        <p className="font-medium text-sm text-gray-900 truncate">{customer.customer_name}</p>
                        <p className="text-xs text-gray-500">{customer.invoice_count} {t('invoices', 'invoice(s)')}</p>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 flex-shrink-0">
                      <div className="text-right hidden sm:block">
                        <p className="font-bold text-sm text-gray-900">
                          Rp {customer.total_outstanding.toLocaleString('id-ID', { minimumFractionDigits: 2 })}
                        </p>
                      </div>
                      <div className="hidden md:block w-28">
                        <span className={`inline-flex h-6 items-center px-2.5 rounded-full text-xs font-semibold whitespace-nowrap ${badge.color}`}>
                          {badge.text}
                        </span>
                      </div>

                      {/* Action Buttons — hidden on historical snapshots */}
                      {!historicalMode && (
                        <>
                          <button
                            onClick={(e) => { e.stopPropagation(); openReminderModal(customer); }}
                            className="flex items-center gap-1 px-2 py-1 text-[11px] bg-blue-50 text-blue-700 rounded hover:bg-blue-100 transition border border-blue-200"
                            title="Send payment reminder via Gmail"
                          >
                            <Mail className="w-3 h-3" />
                            <span className="hidden sm:inline">Email</span>
                          </button>
                          <button
                            onClick={(e) => { e.stopPropagation(); handleWhatsAppReminder(customer); }}
                            className="flex items-center gap-1 px-2 py-1 text-[11px] bg-green-50 text-green-700 rounded hover:bg-green-100 transition border border-green-200"
                            title="Send payment reminder via WhatsApp"
                          >
                            <MessageCircle className="w-3 h-3" />
                            <span className="hidden sm:inline">WA</span>
                          </button>
                          <button
                            onClick={(e) => { e.stopPropagation(); openTaskModal(customer); }}
                            className="flex items-center gap-1 px-2 py-1 text-[11px] bg-orange-50 text-orange-700 rounded hover:bg-orange-100 transition border border-orange-200"
                            title="Create follow-up task"
                          >
                            <CheckSquare className="w-3 h-3" />
                            <span className="hidden sm:inline">Task</span>
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {isExpanded && (
                    <div className="bg-gray-50 px-3 pb-3">
                      <div className="block sm:hidden mb-2">
                        <p className="text-xs font-medium text-gray-700">
                          Total: Rp {customer.total_outstanding.toLocaleString('id-ID', { minimumFractionDigits: 2 })}
                          <span className={`ml-2 inline-flex h-6 items-center px-2.5 rounded-full text-xs font-semibold whitespace-nowrap ${badge.color}`}>
                            {badge.text}
                          </span>
                        </p>
                      </div>
                      <div className="overflow-x-auto">
                        <table className="w-full text-xs">
                          <thead className="border-b border-gray-300">
                            <tr className="text-[10px] text-gray-600">
                              <th className="text-left py-1.5 px-2">{t('invoice_number', 'Invoice #')}</th>
                              <th className="text-left py-1.5 px-2">{t('invoice_date', 'Invoice Date')}</th>
                              <th className="text-left py-1.5 px-2">{t('due_date', 'Due Date')}</th>
                              <th className="text-right py-1.5 px-2">{t('amount', 'Amount')}</th>
                              <th className="text-right py-1.5 px-2">{t('paid', 'Paid')}</th>
                              <th className="text-right py-1.5 px-2">{t('balance', 'Balance')}</th>
                              <th className="text-center py-1.5 px-2">{t('days_overdue', 'Days Overdue')}</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-gray-200">
                            {customer.invoices.map((invoice) => (
                              <tr key={invoice.id} className="hover:bg-gray-100">
                                <td className="py-1.5 px-2 font-mono text-blue-600">{invoice.invoice_number}</td>
                                <td className="py-1.5 px-2">{new Date(invoice.invoice_date).toLocaleDateString('id-ID')}</td>
                                <td className="py-1.5 px-2">{invoice.due_date ? new Date(invoice.due_date).toLocaleDateString('id-ID') : 'Due Date Missing'}</td>
                                <td className="py-1.5 px-2 text-right">
                                  Rp {invoice.total_amount.toLocaleString('id-ID', { minimumFractionDigits: 2 })}
                                </td>
                                <td className="py-1.5 px-2 text-right text-green-600">
                                  Rp {invoice.paid_amount.toLocaleString('id-ID', { minimumFractionDigits: 2 })}
                                </td>
                                <td className="py-1.5 px-2 text-right font-medium">
                                  Rp {invoice.balance.toLocaleString('id-ID', { minimumFractionDigits: 2 })}
                                </td>
                                <td className="py-1.5 px-2 text-center">
                                  <span className={`font-medium ${getDaysOverdueColor(invoice.days_overdue)}`}>
                                    {invoice.days_overdue === null ? 'Due Date Missing' : invoice.days_overdue < 0 ? `${t('due_in', 'Due in')} ${Math.abs(invoice.days_overdue)}d` : invoice.days_overdue === 0 ? t('today', 'Today') : `${invoice.days_overdue}d`}
                                  </span>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
      </>
      )}

      {/* Send Reminder Modal */}
      {reminderModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="bg-white rounded-xl shadow-2xl w-full max-w-lg">
            <div className="flex items-center justify-between p-4 border-b border-gray-200">
              <div className="flex items-center gap-2">
                <Mail className="w-4 h-4 text-blue-600" />
                <h3 className="font-semibold text-gray-900 text-sm">Send Payment Reminder</h3>
              </div>
              <button onClick={() => setReminderModal(null)} className="p-1 rounded hover:bg-gray-100">
                <X className="w-4 h-4 text-gray-500" />
              </button>
            </div>
            <div className="p-4 space-y-3">
              <div className="bg-blue-50 rounded-lg p-3 text-xs text-blue-800">
                <p className="font-medium">{reminderModal.customer.customer_name}</p>
                {reminderModal.customer.customer_email ? (
                  <p className="text-blue-600 mt-0.5">{reminderModal.customer.customer_email}</p>
                ) : (
                  <p className="text-red-600 mt-0.5">No email address on file</p>
                )}
                <p className="mt-1">Outstanding: <strong>Rp {reminderModal.customer.total_outstanding.toLocaleString('id-ID')}</strong></p>
              </div>
              <SapRow>
                <FloatingField label="Email Message" span={12} textarea filled={!!reminderNote}>
                  <textarea name="email_message" aria-label="Email Message"
                    value={reminderNote}
                    onChange={(e) => setReminderNote(e.target.value)}
                    rows={8}
                    className={FLOAT_TEXTAREA}
                  />
                </FloatingField>
              </SapRow>
            </div>
            <div className="flex justify-end gap-2 px-4 pb-4">
              <button
                onClick={() => setReminderModal(null)}
                className="px-3 py-1.5 text-xs border border-gray-300 rounded-lg hover:bg-gray-50"
              >
                Cancel
              </button>
              <button
                onClick={handleSendReminder}
                disabled={reminderSending || !reminderModal.customer.customer_email}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50"
              >
                {reminderSending ? <Loader className="w-3 h-3 animate-spin" /> : <Send className="w-3 h-3" />}
                {reminderSending ? 'Sending...' : 'Send Reminder'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Create Task Modal */}
      {taskModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="bg-white rounded-xl shadow-2xl w-full max-w-md">
            <div className="flex items-center justify-between p-4 border-b border-gray-200">
              <div className="flex items-center gap-2">
                <CheckSquare className="w-4 h-4 text-orange-600" />
                <h3 className="font-semibold text-gray-900 text-sm">Create Follow-up Task</h3>
              </div>
              <button onClick={() => setTaskModal(null)} className="p-1 rounded hover:bg-gray-100">
                <X className="w-4 h-4 text-gray-500" />
              </button>
            </div>
            <div className="p-4 space-y-3">
              <div className="bg-orange-50 rounded-lg p-3 text-xs text-orange-800">
                <p className="font-medium">{taskModal.customer.customer_name}</p>
                <p className="mt-0.5">Outstanding: <strong>Rp {taskModal.customer.total_outstanding.toLocaleString('id-ID')}</strong></p>
                <p className="mt-0.5">Oldest overdue: <strong>{taskModal.customer.oldest_overdue_days} days</strong></p>
              </div>
              <SapRow>
                <FloatingField label="Task Title" span={12} filled={!!taskTitle}>
                  <input name="task_title" aria-label="Task Title"
                    type="text"
                    value={taskTitle}
                    onChange={(e) => setTaskTitle(e.target.value)}
                    className={FLOAT_INPUT}
                  />
                </FloatingField>
                <FloatingField label="Deadline" span={6} filled={!!taskDeadline}>
                  <input name="deadline" aria-label="Deadline"
                    type="date"
                    value={taskDeadline}
                    onChange={(e) => setTaskDeadline(e.target.value)}
                    className={FLOAT_INPUT}
                  />
                </FloatingField>
                <FloatingField label="Priority" span={6} filled={!!taskPriority}>
                  <select name="priority" aria-label="Priority"
                    value={taskPriority}
                    onChange={(e) => setTaskPriority(e.target.value as 'low' | 'medium' | 'high')}
                    className={FLOAT_INPUT}
                  >
                    <option value="low">Low</option>
                    <option value="medium">Medium</option>
                    <option value="high">High</option>
                  </select>
                </FloatingField>
              </SapRow>
            </div>
            <div className="flex justify-end gap-2 px-4 pb-4">
              <button
                onClick={() => setTaskModal(null)}
                className="px-3 py-1.5 text-xs border border-gray-300 rounded-lg hover:bg-gray-50"
              >
                Cancel
              </button>
              <button
                onClick={handleCreateTask}
                disabled={taskSaving || !taskTitle.trim()}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-orange-600 text-white rounded-lg hover:bg-orange-700 disabled:opacity-50"
              >
                {taskSaving ? <Loader className="w-3 h-3 animate-spin" /> : <CheckSquare className="w-3 h-3" />}
                {taskSaving ? 'Creating...' : 'Create Task'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
