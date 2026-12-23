import { useState, useEffect, useCallback } from 'react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import { useLanguage } from '../contexts/LanguageContext';
import { CheckCircle, XCircle, Clock, Eye, AlertCircle, Filter, RefreshCw } from 'lucide-react';
import { Modal } from '../components/Modal';
import { FloatingField, FLOAT_TEXTAREA } from '../components/finance/FloatingField';
import { SapRow } from '../components/finance/SapLayout';
import { formatCurrency, resolveTransactionCurrency } from '../utils/currency';
import { approveFinanceExpense } from '../services/financeCommands';
import { emitErpSync } from '../utils/erpSyncBus';
import { showToast } from '../components/ToastNotification';
import { showConfirm } from '../components/ConfirmDialog';

type ApprovalTransactionType =
  | 'sales_order'
  | 'delivery_challan'
  | 'expense'
  | 'petty_cash'
  | 'material_return'
  | 'stock_rejection'
  | 'purchase_invoice'
  | 'purchase_approval'
  | 'expense_approval';

interface UnifiedApprovalItem {
  id: string;
  workflowId?: string | null;
  transaction_type: ApprovalTransactionType;
  transaction_id: string;
  reference_number: string;
  party_or_title: string;
  requested_by_name: string;
  requested_by_email?: string;
  amount: number;
  currency: string;
  quantity?: number | null;
  status: 'pending' | 'approved' | 'rejected';
  rejection_reason?: string | null;
  required_role: 'admin' | 'manager';
  created_at: string;
  notes?: string | null;
  metadata?: Record<string, unknown> | null;
  raw?: Record<string, unknown>;
}

const getApprovalCurrency = (meta?: Record<string, unknown> | null): string =>
  resolveTransactionCurrency({
    transaction_currency: meta?.transaction_currency as string | undefined,
    currency_code: meta?.currency_code as string | undefined,
    payment_currency: meta?.payment_currency as string | undefined,
    bank_account_currency: meta?.bank_account_currency as string | undefined,
    currency: meta?.currency as string | undefined,
  });

export default function Approvals() {
  const { user, profile: userProfile } = useAuth();
  const { t } = useLanguage();
  const [approvals, setApprovals] = useState<UnifiedApprovalItem[]>([]);
  const [statusFilter, setStatusFilter] = useState<string>('pending');
  const [typeFilter, setTypeFilter] = useState<string>('all');
  const [showDetailsModal, setShowDetailsModal] = useState(false);
  const [selectedApproval, setSelectedApproval] = useState<UnifiedApprovalItem | null>(null);
  const [transactionDetails, setTransactionDetails] = useState<Record<string, unknown> | null>(null);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [actionLoadingId, setActionLoadingId] = useState<string | null>(null);
  const [rejectionReason, setRejectionReason] = useState('');

  const isAdmin = userProfile?.role === 'admin';
  const isManager = userProfile?.role === 'manager' || isAdmin;

  const fetchApprovals = useCallback(async () => {
    try {
      setLoading(true);
      const [
        wfRes,
        soRes,
        dcRes,
        expRes,
        pcRes,
        mrRes,
        srRes,
        piRes,
      ] = await Promise.all([
        supabase
          .from('approval_workflows')
          .select(`
            *,
            requested_by_profile:user_profiles!requested_by(full_name, email),
            approved_by_profile:user_profiles!approved_by(full_name)
          `)
          .order('created_at', { ascending: false })
          .limit(100),
        supabase
          .from('sales_orders')
          .select('id, so_number, status, total_amount, currency, created_at, notes, rejection_reason, customers(company_name)')
          .in('status', ['pending_approval', 'rejected'])
          .order('created_at', { ascending: false })
          .limit(50),
        supabase
          .from('delivery_challans')
          .select('id, challan_number, approval_status, created_at, notes, rejection_reason, customers(company_name)')
          .in('approval_status', ['pending_approval', 'rejected'])
          .order('created_at', { ascending: false })
          .limit(50),
        supabase
          .from('finance_expenses')
          .select('id, voucher_number, description, expense_category, amount, transaction_currency, currency, approval_status, created_at, rejection_reason, fixed_asset_account_id')
          .in('approval_status', ['pending_approval', 'rejected'])
          .order('created_at', { ascending: false })
          .limit(50),
        supabase
          .from('petty_cash_transactions')
          .select('id, voucher_number, description, amount, transaction_type, approval_status, created_at, rejection_reason, fund_transfer_id')
          .is('fund_transfer_id', null)
          .in('approval_status', ['pending_approval', 'rejected'])
          .order('created_at', { ascending: false })
          .limit(50),
        supabase
          .from('material_returns')
          .select('id, return_number, status, return_type, return_reason, total_amount, created_at, notes, customer:customers(company_name)')
          .in('status', ['pending_approval', 'rejected'])
          .order('created_at', { ascending: false })
          .limit(50),
        supabase
          .from('stock_rejections')
          .select('id, rejection_number, status, quantity_rejected, rejection_reason, rejection_details, created_at, notes, product:products(product_name, product_code), batch:batches(batch_number)')
          .in('status', ['pending_approval', 'rejected'])
          .order('created_at', { ascending: false })
          .limit(50),
        supabase
          .from('purchase_invoices')
          .select('id, invoice_number, receiving_approval_status, total_amount, currency, created_at, supplier:suppliers(company_name)')
          .eq('receiving_approval_status', 'pending_approval')
          .order('created_at', { ascending: false })
          .limit(50),
      ]);

      const items: UnifiedApprovalItem[] = [];
      const workflowByTxKey = new Map<string, string>();
      const seenKeys = new Set<string>();

      for (const wf of (wfRes.data || []) as Array<Record<string, unknown>>) {
        const txType = String(wf.transaction_type || '') as ApprovalTransactionType;
        const txId = String(wf.transaction_id || '');
        const key = `${txType}:${txId}`;
        if (txId) workflowByTxKey.set(key, String(wf.id));
        const meta = (wf.metadata || {}) as Record<string, unknown>;
        const reqProfile = wf.requested_by_profile as { full_name?: string; email?: string } | null;
        const wfStatus = wf.status === 'approved' ? 'approved' : wf.status === 'rejected' ? 'rejected' : 'pending';
        if (txType === 'purchase_approval' || txType === 'expense_approval' || wfStatus === 'approved') {
          seenKeys.add(key);
          items.push({
            id: `wf:${String(wf.id)}`,
            workflowId: String(wf.id),
            transaction_type: txType,
            transaction_id: txId,
            reference_number: String(meta.reference_number || txId.slice(0, 8)),
            party_or_title: String(meta.description || meta.party_name || txType),
            requested_by_name: reqProfile?.full_name || 'Staff',
            requested_by_email: reqProfile?.email || undefined,
            amount: Number(wf.amount || 0),
            currency: getApprovalCurrency(meta),
            quantity: wf.quantity != null ? Number(wf.quantity) : null,
            status: wfStatus,
            rejection_reason: (wf.rejection_reason as string | null) || null,
            required_role: meta.required_role === 'admin' ? 'admin' : 'manager',
            created_at: String(wf.created_at),
            notes: (wf.notes as string | null) || null,
            metadata: meta,
          });
        }
      }

      for (const so of (soRes.data || []) as Array<Record<string, unknown>>) {
        const cust = so.customers as { company_name?: string } | Array<{ company_name?: string }> | null;
        const custName = Array.isArray(cust) ? cust[0]?.company_name : cust?.company_name;
        const st = so.status === 'rejected' ? 'rejected' : 'pending';
        items.push({
          id: `so:${String(so.id)}`,
          workflowId: workflowByTxKey.get(`sales_order:${String(so.id)}`) || null,
          transaction_type: 'sales_order',
          transaction_id: String(so.id),
          reference_number: String(so.so_number || String(so.id).slice(0, 8)),
          party_or_title: custName || 'Sales Order',
          requested_by_name: custName || 'Sales Order',
          amount: Number(so.total_amount || 0),
          currency: String(so.currency || 'IDR'),
          status: st,
          rejection_reason: (so.rejection_reason as string | null) || null,
          required_role: 'admin',
          created_at: String(so.created_at),
          notes: (so.notes as string | null) || null,
          raw: so,
        });
      }

      for (const dc of (dcRes.data || []) as Array<Record<string, unknown>>) {
        const cust = dc.customers as { company_name?: string } | Array<{ company_name?: string }> | null;
        const custName = Array.isArray(cust) ? cust[0]?.company_name : cust?.company_name;
        const st = dc.approval_status === 'rejected' ? 'rejected' : 'pending';
        items.push({
          id: `dc:${String(dc.id)}`,
          workflowId: workflowByTxKey.get(`delivery_challan:${String(dc.id)}`) || null,
          transaction_type: 'delivery_challan',
          transaction_id: String(dc.id),
          reference_number: String(dc.challan_number || String(dc.id).slice(0, 8)),
          party_or_title: custName || 'Delivery Challan',
          requested_by_name: custName || 'Delivery Challan',
          amount: 0,
          currency: 'IDR',
          status: st,
          rejection_reason: (dc.rejection_reason as string | null) || null,
          required_role: 'admin',
          created_at: String(dc.created_at),
          notes: (dc.notes as string | null) || null,
          raw: dc,
        });
      }

      for (const exp of (expRes.data || []) as Array<Record<string, unknown>>) {
        const st = exp.approval_status === 'rejected' ? 'rejected' : 'pending';
        items.push({
          id: `exp:${String(exp.id)}`,
          workflowId: workflowByTxKey.get(`expense:${String(exp.id)}`) || null,
          transaction_type: 'expense',
          transaction_id: String(exp.id),
          reference_number: String(exp.voucher_number || String(exp.id).slice(0, 8)),
          party_or_title: String(exp.description || exp.expense_category || 'Expense'),
          requested_by_name: String(exp.expense_category || 'Expense'),
          amount: Number(exp.amount || 0),
          currency: resolveTransactionCurrency({
            transaction_currency: exp.transaction_currency as string | undefined,
            currency: exp.currency as string | undefined,
          }),
          status: st,
          rejection_reason: (exp.rejection_reason as string | null) || null,
          required_role: 'admin',
          created_at: String(exp.created_at),
          raw: exp,
        });
      }

      for (const pc of (pcRes.data || []) as Array<Record<string, unknown>>) {
        const st = pc.approval_status === 'rejected' ? 'rejected' : 'pending';
        items.push({
          id: `pc:${String(pc.id)}`,
          workflowId: workflowByTxKey.get(`petty_cash:${String(pc.id)}`) || null,
          transaction_type: 'petty_cash',
          transaction_id: String(pc.id),
          reference_number: String(pc.voucher_number || String(pc.id).slice(0, 8)),
          party_or_title: String(pc.description || 'Petty Cash'),
          requested_by_name: String(pc.transaction_type || 'Petty Cash'),
          amount: Number(pc.amount || 0),
          currency: 'IDR',
          status: st,
          rejection_reason: (pc.rejection_reason as string | null) || null,
          required_role: 'admin',
          created_at: String(pc.created_at),
          raw: pc,
        });
      }

      for (const mr of (mrRes.data || []) as Array<Record<string, unknown>>) {
        const key = `material_return:${String(mr.id)}`;
        if (seenKeys.has(key)) continue;
        const cust = mr.customer as { company_name?: string } | Array<{ company_name?: string }> | null;
        const custName = Array.isArray(cust) ? cust[0]?.company_name : cust?.company_name;
        const st = mr.status === 'rejected' ? 'rejected' : 'pending';
        items.push({
          id: `mr:${String(mr.id)}`,
          workflowId: workflowByTxKey.get(key) || null,
          transaction_type: 'material_return',
          transaction_id: String(mr.id),
          reference_number: String(mr.return_number || String(mr.id).slice(0, 8)),
          party_or_title: custName || String(mr.return_type || 'Material Return'),
          requested_by_name: custName || 'Material Return',
          amount: Number(mr.total_amount || 0),
          currency: 'IDR',
          status: st,
          rejection_reason: st === 'rejected' ? (mr.notes as string | null) || null : null,
          required_role: 'manager',
          created_at: String(mr.created_at),
          notes: (mr.return_reason as string | null) || null,
          raw: mr,
        });
      }

      for (const sr of (srRes.data || []) as Array<Record<string, unknown>>) {
        const key = `stock_rejection:${String(sr.id)}`;
        if (seenKeys.has(key)) continue;
        const prod = sr.product as { product_name?: string } | Array<{ product_name?: string }> | null;
        const prodName = Array.isArray(prod) ? prod[0]?.product_name : prod?.product_name;
        const st = sr.status === 'rejected' ? 'rejected' : 'pending';
        items.push({
          id: `sr:${String(sr.id)}`,
          workflowId: workflowByTxKey.get(key) || null,
          transaction_type: 'stock_rejection',
          transaction_id: String(sr.id),
          reference_number: String(sr.rejection_number || String(sr.id).slice(0, 8)),
          party_or_title: prodName || 'Stock Rejection',
          requested_by_name: prodName || 'Stock Rejection',
          amount: 0,
          currency: 'IDR',
          quantity: sr.quantity_rejected != null ? Number(sr.quantity_rejected) : null,
          status: st,
          rejection_reason: st === 'rejected' ? (sr.notes as string | null) || null : null,
          required_role: 'manager',
          created_at: String(sr.created_at),
          notes: (sr.rejection_reason as string | null) || null,
          raw: sr,
        });
      }

      for (const pi of (piRes.data || []) as Array<Record<string, unknown>>) {
        const sup = pi.supplier as { company_name?: string } | Array<{ company_name?: string }> | null;
        const supName = Array.isArray(sup) ? sup[0]?.company_name : sup?.company_name;
        items.push({
          id: `pi:${String(pi.id)}`,
          workflowId: null,
          transaction_type: 'purchase_invoice',
          transaction_id: String(pi.id),
          reference_number: String(pi.invoice_number || String(pi.id).slice(0, 8)),
          party_or_title: supName || 'Purchase Invoice (Receiving)',
          requested_by_name: supName || 'Receiving Approval',
          amount: Number(pi.total_amount || 0),
          currency: String(pi.currency || 'IDR'),
          status: 'pending',
          required_role: 'manager',
          created_at: String(pi.created_at),
          raw: pi,
        });
      }

      items.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
      setApprovals(items);
    } catch (error: unknown) {
      console.error('Error fetching approvals:', error);
      const msg = error instanceof Error ? error.message : 'Error fetching approvals';
      showToast({ type: 'error', title: 'Error', message: msg });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchApprovals();
  }, [fetchApprovals]);

  const filteredApprovals = approvals.filter((a) => {
    if (statusFilter !== 'all' && a.status !== statusFilter) return false;
    if (typeFilter !== 'all' && a.transaction_type !== typeFilter) return false;
    return true;
  });

  const canApprove = (approval: UnifiedApprovalItem) => {
    if (approval.status !== 'pending') return false;
    if (approval.required_role === 'admin') return isAdmin;
    return isManager;
  };

  const fetchTransactionDetails = async (approval: UnifiedApprovalItem): Promise<Record<string, unknown> | null> => {
    try {
      switch (approval.transaction_type) {
        case 'sales_order': {
          const { data } = await supabase
            .from('sales_orders')
            .select('so_number, order_date, total_amount, currency, status, notes, rejection_reason, customers(company_name), sales_order_items(quantity, unit, unit_price, products(product_name))')
            .eq('id', approval.transaction_id)
            .maybeSingle();
          return (data as Record<string, unknown>) || null;
        }
        case 'delivery_challan': {
          const { data } = await supabase
            .from('delivery_challans')
            .select('challan_number, challan_date, approval_status, notes, rejection_reason, customers(company_name), delivery_challan_items(quantity, unit, products(product_name), batches(batch_number))')
            .eq('id', approval.transaction_id)
            .maybeSingle();
          return (data as Record<string, unknown>) || null;
        }
        case 'expense': {
          const { data } = await supabase
            .from('finance_expenses')
            .select('voucher_number, expense_date, expense_category, description, amount, transaction_currency, currency, payment_method, approval_status, fixed_asset_account_id, rejection_reason')
            .eq('id', approval.transaction_id)
            .maybeSingle();
          return (data as Record<string, unknown>) || null;
        }
        case 'petty_cash': {
          const { data } = await supabase
            .from('petty_cash_transactions')
            .select('voucher_number, transaction_date, transaction_type, description, amount, approval_status, rejection_reason')
            .eq('id', approval.transaction_id)
            .maybeSingle();
          return (data as Record<string, unknown>) || null;
        }
        case 'material_return': {
          const { data } = await supabase
            .from('material_returns')
            .select('*, customer:customers(company_name)')
            .eq('id', approval.transaction_id)
            .maybeSingle();
          return (data as Record<string, unknown>) || null;
        }
        case 'stock_rejection': {
          const { data } = await supabase
            .from('stock_rejections')
            .select('*, product:products(product_name, product_code), batch:batches(batch_number)')
            .eq('id', approval.transaction_id)
            .maybeSingle();
          return (data as Record<string, unknown>) || null;
        }
        case 'purchase_invoice': {
          const { data } = await supabase
            .from('purchase_invoices')
            .select('invoice_number, invoice_date, total_amount, currency, receiving_approval_status, supplier:suppliers(company_name)')
            .eq('id', approval.transaction_id)
            .maybeSingle();
          return (data as Record<string, unknown>) || null;
        }
        default:
          return null;
      }
    } catch {
      return null;
    }
  };

  const handleViewDetails = async (approval: UnifiedApprovalItem) => {
    setSelectedApproval(approval);
    setRejectionReason('');
    setShowDetailsModal(true);
    setDetailsLoading(true);
    try {
      const details = await fetchTransactionDetails(approval);
      setTransactionDetails(details);
    } finally {
      setDetailsLoading(false);
    }
  };

  const handleApprove = async (approval: UnifiedApprovalItem) => {
    if (!canApprove(approval) || !user?.id) {
      showToast({ type: 'error', title: 'Permission Denied', message: 'You do not have permission to approve this request.' });
      return;
    }

    const ok = await showConfirm({
      title: `Approve ${getTypeLabel(approval.transaction_type)}?`,
      message: `Approve ${approval.reference_number} (${approval.party_or_title})?`,
      variant: 'warning',
    });
    if (!ok) return;

    setActionLoadingId(approval.id);
    try {
      // Execute the authoritative underlying transaction lifecycle FIRST.
      // Never mark approval_workflows approved if the underlying transaction fails.
      switch (approval.transaction_type) {
        case 'sales_order': {
          const { data: reserveResult, error } = await supabase.rpc('approve_sales_order_product_reservation_v2', {
            p_so_id: approval.transaction_id,
            p_approved_by: user.id,
          });
          if (error) throw error;
          const result = Array.isArray(reserveResult) ? reserveResult[0] : null;
          emitErpSync('sales_orders', 'approved', { entityId: approval.transaction_id });
          emitErpSync('inventory', 'updated');
          if (result && !result.success) {
            showToast({
              type: 'warning',
              title: 'Approved with Shortage',
              message: result.message || 'Sales order approved with stock shortage.',
            });
          } else {
            showToast({ type: 'success', title: 'Approved', message: `Sales Order ${approval.reference_number} approved.` });
          }
          break;
        }
        case 'delivery_challan': {
          const operationId = crypto.randomUUID();
          const { error } = await supabase
            .from('delivery_challans')
            .update({
              approval_status: 'approved',
              approval_operation_id: operationId,
              approved_by: user.id,
              approved_at: new Date().toISOString(),
            })
            .eq('id', approval.transaction_id);
          if (error) throw error;
          emitErpSync('delivery_challans', 'approved', { entityId: approval.transaction_id });
          emitErpSync('sales_orders', 'updated');
          emitErpSync('inventory', 'updated');
          showToast({ type: 'success', title: 'Approved', message: `Delivery Challan ${approval.reference_number} approved.` });
          break;
        }
        case 'expense': {
          const rawExp = approval.raw;
          if (rawExp?.expense_category === 'fixed_asset' && !rawExp?.fixed_asset_account_id) {
            throw new Error('Fixed Asset account is missing. Open the expense in Expenses, assign the GL account, save, then approve.');
          }
          await approveFinanceExpense(approval.transaction_id, userProfile?.id || user.id);
          emitErpSync('expenses', 'approved', { entityId: approval.transaction_id });
          showToast({ type: 'success', title: 'Approved', message: `Expense ${approval.reference_number} approved.` });
          break;
        }
        case 'petty_cash': {
          const { error } = await supabase
            .from('petty_cash_transactions')
            .update({
              approval_status: 'approved',
              approved_by: userProfile?.id || user.id,
              approved_at: new Date().toISOString(),
            })
            .eq('id', approval.transaction_id);
          if (error) throw error;
          emitErpSync('petty_cash', 'approved', { entityId: approval.transaction_id });
          showToast({ type: 'success', title: 'Approved', message: `Petty Cash ${approval.reference_number} approved.` });
          break;
        }
        case 'material_return': {
          const { error } = await supabase
            .from('material_returns')
            .update({ status: 'approved', approved_by: user.id })
            .eq('id', approval.transaction_id);
          if (error) throw error;
          showToast({ type: 'success', title: 'Approved', message: `Material Return ${approval.reference_number} approved.` });
          break;
        }
        case 'stock_rejection': {
          const { error } = await supabase
            .from('stock_rejections')
            .update({ status: 'approved', approved_by: user.id })
            .eq('id', approval.transaction_id);
          if (error) throw error;
          showToast({ type: 'success', title: 'Approved', message: `Stock Rejection ${approval.reference_number} approved.` });
          break;
        }
        case 'purchase_invoice': {
          const { error } = await supabase.rpc('approve_purchase_invoice_for_receiving', {
            p_purchase_invoice_id: approval.transaction_id,
          });
          if (error) throw error;
          emitErpSync('purchases', 'updated', { entityId: approval.transaction_id });
          showToast({ type: 'success', title: 'Approved', message: `Purchase Invoice ${approval.reference_number} approved for receiving.` });
          break;
        }
        default: {
          if (!approval.workflowId) {
            throw new Error(`Unsupported approval type: ${approval.transaction_type}`);
          }
          break;
        }
      }

      if (approval.workflowId) {
        const { error: wfErr } = await supabase
          .from('approval_workflows')
          .update({ status: 'approved', approved_by: user.id })
          .eq('id', approval.workflowId);
        if (wfErr) throw wfErr;
      }

      setShowDetailsModal(false);
      setSelectedApproval(null);
      setTransactionDetails(null);
      await fetchApprovals();
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Error approving request';
      showToast({ type: 'error', title: 'Approval Failed', message: msg });
    } finally {
      setActionLoadingId(null);
    }
  };

  const handleReject = async (approval: UnifiedApprovalItem) => {
    if (!canApprove(approval) || !user?.id) {
      showToast({ type: 'error', title: 'Permission Denied', message: 'You do not have permission to reject this request.' });
      return;
    }
    const reason = rejectionReason.trim();
    if (!reason) {
      showToast({ type: 'error', title: 'Reason Required', message: t('pleaseProvideReason') || 'Please provide a reason for rejection.' });
      return;
    }

    setActionLoadingId(approval.id);
    try {
      const nowIso = new Date().toISOString();
      switch (approval.transaction_type) {
        case 'sales_order': {
          const { error } = await supabase
            .from('sales_orders')
            .update({
              status: 'rejected',
              rejected_by: user.id,
              rejected_at: nowIso,
              rejection_reason: reason,
              updated_at: nowIso,
            })
            .eq('id', approval.transaction_id);
          if (error) throw error;
          emitErpSync('sales_orders', 'rejected', { entityId: approval.transaction_id });
          emitErpSync('inventory', 'updated');
          break;
        }
        case 'delivery_challan': {
          const { error } = await supabase
            .from('delivery_challans')
            .update({
              approval_status: 'rejected',
              rejected_by: user.id,
              rejected_at: nowIso,
              rejection_reason: reason,
            })
            .eq('id', approval.transaction_id);
          if (error) throw error;
          emitErpSync('delivery_challans', 'rejected', { entityId: approval.transaction_id });
          break;
        }
        case 'expense': {
          const { error } = await supabase
            .from('finance_expenses')
            .update({
              approval_status: 'rejected',
              approved_by: userProfile?.id || user.id,
              approved_at: nowIso,
              rejection_reason: reason,
            })
            .eq('id', approval.transaction_id);
          if (error) throw error;
          emitErpSync('expenses', 'rejected', { entityId: approval.transaction_id });
          break;
        }
        case 'petty_cash': {
          const { error } = await supabase
            .from('petty_cash_transactions')
            .update({
              approval_status: 'rejected',
              approved_by: userProfile?.id || user.id,
              approved_at: nowIso,
              rejection_reason: reason,
            })
            .eq('id', approval.transaction_id);
          if (error) throw error;
          emitErpSync('petty_cash', 'rejected', { entityId: approval.transaction_id });
          break;
        }
        case 'material_return': {
          const { error } = await supabase
            .from('material_returns')
            .update({ status: 'rejected', notes: reason })
            .eq('id', approval.transaction_id);
          if (error) throw error;
          break;
        }
        case 'stock_rejection': {
          const { error } = await supabase
            .from('stock_rejections')
            .update({ status: 'rejected', notes: reason })
            .eq('id', approval.transaction_id);
          if (error) throw error;
          break;
        }
        case 'purchase_invoice': {
          throw new Error('Rejecting a Purchase Invoice receiving request must be performed in Purchase Invoices.');
        }
        default: {
          if (!approval.workflowId) {
            throw new Error(`Unsupported rejection type: ${approval.transaction_type}`);
          }
          break;
        }
      }

      if (approval.workflowId) {
        const { error: wfErr } = await supabase
          .from('approval_workflows')
          .update({
            status: 'rejected',
            approved_by: user.id,
            rejection_reason: reason,
          })
          .eq('id', approval.workflowId);
        if (wfErr) throw wfErr;
      }

      showToast({ type: 'success', title: 'Rejected', message: `${approval.reference_number} rejected.` });
      setShowDetailsModal(false);
      setSelectedApproval(null);
      setTransactionDetails(null);
      setRejectionReason('');
      await fetchApprovals();
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Error rejecting request';
      showToast({ type: 'error', title: 'Rejection Failed', message: msg });
    } finally {
      setActionLoadingId(null);
    }
  };

  const getStatusBadge = (status: string) => {
    const styles = {
      pending: 'bg-yellow-100 text-yellow-800',
      approved: 'bg-green-100 text-green-800',
      rejected: 'bg-red-100 text-red-800',
    };
    const icons = {
      pending: <Clock className="w-3 h-3 mr-1" />,
      approved: <CheckCircle className="w-3 h-3 mr-1" />,
      rejected: <XCircle className="w-3 h-3 mr-1" />,
    };
    return (
      <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium ${styles[status as keyof typeof styles] || 'bg-gray-100 text-gray-800'}`}>
        {icons[status as keyof typeof icons]}
        {status.toUpperCase()}
      </span>
    );
  };

  const getTypeLabel = (type: string) => {
    const labels: Record<string, string> = {
      sales_order: 'Sales Order',
      delivery_challan: 'Delivery Challan',
      expense: 'Expense',
      petty_cash: 'Petty Cash',
      material_return: t('materialReturn') || 'Material Return',
      stock_rejection: t('stockRejection') || 'Stock Rejection',
      purchase_invoice: 'Purchase Invoice (Receiving)',
      purchase_approval: t('purchaseApproval') || 'Purchase Approval',
      expense_approval: t('expenseApproval') || 'Expense Approval',
    };
    return labels[type] || type;
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="text-sm text-gray-600">{t('loading') || 'Loading...'}</div>
      </div>
    );
  }

  if (!isManager) {
    return (
      <div className="flex items-center justify-center h-64 px-4">
        <div className="text-center">
          <AlertCircle className="w-12 h-12 text-red-500 mx-auto mb-3" />
          <h2 className="text-lg font-semibold text-gray-900 mb-1">
            {t('accessDenied') || 'Access Denied'}
          </h2>
          <p className="text-sm text-gray-600">
            {t('managerAccessRequired') || 'Manager or Admin access required to view approvals'}
          </p>
        </div>
      </div>
    );
  }

  const pendingCount = approvals.filter((a) => a.status === 'pending').length;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-gray-200">
        <h1 className="text-lg sm:text-xl font-bold text-gray-900 tracking-tight">
          {t('approvalManagement') || 'Approval Management'}
        </h1>
        <div className="flex items-center gap-2 text-xs">
          <span className="px-2.5 py-0.5 bg-yellow-100 text-yellow-800 rounded-full font-semibold">
            {pendingCount} {t('common.pending') || 'Pending'}
          </span>
          <button
            type="button"
            onClick={() => { void fetchApprovals(); }}
            className="inline-flex items-center gap-1 px-2.5 py-1 border border-gray-300 rounded-lg hover:bg-gray-50 text-gray-700"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Refresh
          </button>
        </div>
      </div>

      <div className="bg-white rounded-lg shadow-sm border border-gray-200 p-3 sm:p-4">
        <div className="flex flex-col sm:flex-row gap-2.5 mb-3">
          <div className="flex items-center gap-2">
            <Filter className="w-4 h-4 text-gray-400 shrink-0" />
            <select
              name="status_filter"
              aria-label="Status Filter"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="flex-1 sm:flex-none px-3 py-2 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500"
            >
              <option value="all">{t('allStatuses') || 'All Statuses'}</option>
              <option value="pending">{t('pending') || 'Pending'}</option>
              <option value="rejected">{t('rejected') || 'Rejected'}</option>
            </select>
          </div>

          <select
            name="type_filter"
            aria-label="Type Filter"
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value)}
            className="px-3 py-2 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500"
          >
            <option value="all">{t('allTypes') || 'All Types'}</option>
            <option value="sales_order">Sales Orders</option>
            <option value="delivery_challan">Delivery Challans</option>
            <option value="expense">Expenses</option>
            <option value="petty_cash">Petty Cash</option>
            <option value="material_return">{t('nav.materialReturns') || 'Material Returns'}</option>
            <option value="stock_rejection">{t('nav.stockRejections') || 'Stock Rejections'}</option>
            <option value="purchase_invoice">Purchase Invoices (Receiving)</option>
          </select>
        </div>

        {/* Mobile Approval Cards */}
        <div className="block md:hidden space-y-2.5">
          {filteredApprovals.map((approval) => {
            const busy = actionLoadingId === approval.id;
            const eligible = canApprove(approval);
            return (
              <div
                key={approval.id}
                className="rounded-xl border border-gray-200 bg-white p-3 shadow-2xs space-y-2.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="font-mono text-xs font-bold text-blue-700">{approval.reference_number}</span>
                      <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 text-[10px] font-medium">
                        {getTypeLabel(approval.transaction_type)}
                      </span>
                    </div>
                    <div className="text-xs text-gray-700 mt-1 truncate">{approval.party_or_title}</div>
                  </div>
                  <div className="shrink-0">{getStatusBadge(approval.status)}</div>
                </div>

                <div className="grid grid-cols-2 gap-2 rounded-lg bg-slate-50 border border-slate-100 p-2 text-xs">
                  <div>
                    <span className="block text-[10px] uppercase tracking-wide text-gray-500">Amount</span>
                    <span className="font-semibold text-gray-900">
                      {approval.amount > 0 ? formatCurrency(approval.amount, approval.currency) : '—'}
                    </span>
                  </div>
                  <div>
                    <span className="block text-[10px] uppercase tracking-wide text-gray-500">Requested</span>
                    <span className="text-gray-700">{new Date(approval.created_at).toLocaleDateString()}</span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <button
                    type="button"
                    onClick={() => { void handleViewDetails(approval); }}
                    className="flex-1 min-h-[38px] inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50"
                  >
                    <Eye className="w-4 h-4" />
                    View
                  </button>
                  {eligible && (
                    <>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => { void handleApprove(approval); }}
                        className="flex-1 min-h-[38px] inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold bg-green-600 text-white rounded-lg hover:bg-green-700 disabled:opacity-50"
                      >
                        <CheckCircle className="w-4 h-4" />
                        {busy ? '…' : 'Approve'}
                      </button>
                      {approval.transaction_type !== 'purchase_invoice' && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => { void handleViewDetails(approval); }}
                          className="flex-1 min-h-[38px] inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold bg-red-600 text-white rounded-lg hover:bg-red-700 disabled:opacity-50"
                        >
                          <XCircle className="w-4 h-4" />
                          Reject
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>
            );
          })}
          {filteredApprovals.length === 0 && (
            <div className="text-center py-8 text-sm text-gray-500">
              {t('noApprovalsFound') || 'No approvals found'}
            </div>
          )}
        </div>

        {/* Desktop Table */}
        <div className="hidden md:block overflow-x-auto">
          <table className="w-full">
            <thead className="bg-gray-50 border-b border-gray-200">
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Reference</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Type</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Party / Details</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Amount</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Date</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Status</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Actions</th>
              </tr>
            </thead>
            <tbody className="bg-white divide-y divide-gray-200">
              {filteredApprovals.map((approval) => (
                <tr key={approval.id} className="hover:bg-gray-50">
                  <td className="px-4 py-3 text-sm font-mono font-medium text-blue-700">{approval.reference_number}</td>
                  <td className="px-4 py-3 text-sm text-gray-900">{getTypeLabel(approval.transaction_type)}</td>
                  <td className="px-4 py-3 text-sm text-gray-700">{approval.party_or_title}</td>
                  <td className="px-4 py-3 text-sm text-gray-900">
                    {approval.amount > 0 ? formatCurrency(approval.amount, approval.currency) : '—'}
                  </td>
                  <td className="px-4 py-3 text-sm text-gray-600">
                    {new Date(approval.created_at).toLocaleDateString()}
                  </td>
                  <td className="px-4 py-3 text-sm">{getStatusBadge(approval.status)}</td>
                  <td className="px-4 py-3 text-sm">
                    <button
                      type="button"
                      onClick={() => { void handleViewDetails(approval); }}
                      className="text-blue-600 hover:text-blue-800 inline-flex items-center"
                    >
                      <Eye className="w-4 h-4 mr-1" />
                      View
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {filteredApprovals.length === 0 && (
            <div className="text-center py-8 text-gray-500">
              {t('noApprovalsFound') || 'No approvals found'}
            </div>
          )}
        </div>
      </div>

      {showDetailsModal && selectedApproval && (
        <Modal
          isOpen={showDetailsModal}
          onClose={() => {
            setShowDetailsModal(false);
            setSelectedApproval(null);
            setTransactionDetails(null);
            setRejectionReason('');
          }}
          title={`${getTypeLabel(selectedApproval.transaction_type)} — ${selectedApproval.reference_number}`}
        >
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3 text-sm">
              <div>
                <span className="block text-xs text-gray-500">Party / Summary</span>
                <p className="font-medium text-gray-900">{selectedApproval.party_or_title}</p>
              </div>
              <div>
                <span className="block text-xs text-gray-500">Request Date</span>
                <p className="text-gray-900">{new Date(selectedApproval.created_at).toLocaleString()}</p>
              </div>
              <div>
                <span className="block text-xs text-gray-500">Amount</span>
                <p className="font-semibold text-gray-900">
                  {selectedApproval.amount > 0 ? formatCurrency(selectedApproval.amount, selectedApproval.currency) : '—'}
                </p>
              </div>
              <div>
                <span className="block text-xs text-gray-500">Status</span>
                <div className="mt-0.5">{getStatusBadge(selectedApproval.status)}</div>
              </div>
            </div>

            {detailsLoading && (
              <div className="text-xs text-gray-500 py-2">Loading transaction details…</div>
            )}

            {!detailsLoading && transactionDetails && (
              <div className="border-t pt-3 space-y-1.5 text-xs bg-gray-50 rounded-lg p-3">
                {selectedApproval.transaction_type === 'material_return' && (
                  <>
                    <div><strong>Return #:</strong> {String(transactionDetails.return_number || '—')}</div>
                    <div><strong>Type:</strong> {String(transactionDetails.return_type || '—')}</div>
                    <div><strong>Reason:</strong> {String(transactionDetails.return_reason || '—')}</div>
                  </>
                )}
                {selectedApproval.transaction_type === 'stock_rejection' && (
                  <>
                    <div><strong>Rejection #:</strong> {String(transactionDetails.rejection_number || '—')}</div>
                    <div><strong>Quantity Rejected:</strong> {String(transactionDetails.quantity_rejected || '—')}</div>
                    <div><strong>Reason:</strong> {String(transactionDetails.rejection_reason || '—')}</div>
                  </>
                )}
                {selectedApproval.transaction_type === 'expense' && (
                  <>
                    <div><strong>Voucher #:</strong> {String(transactionDetails.voucher_number || '—')}</div>
                    <div><strong>Category:</strong> {String(transactionDetails.expense_category || '—')}</div>
                    <div><strong>Description:</strong> {String(transactionDetails.description || '—')}</div>
                  </>
                )}
                {selectedApproval.transaction_type === 'petty_cash' && (
                  <>
                    <div><strong>Voucher #:</strong> {String(transactionDetails.voucher_number || '—')}</div>
                    <div><strong>Type:</strong> {String(transactionDetails.transaction_type || '—')}</div>
                    <div><strong>Description:</strong> {String(transactionDetails.description || '—')}</div>
                  </>
                )}
                {selectedApproval.transaction_type === 'sales_order' && (
                  <>
                    <div><strong>SO #:</strong> {String(transactionDetails.so_number || '—')}</div>
                    <div><strong>Order Date:</strong> {String(transactionDetails.order_date || '—')}</div>
                    <div><strong>Notes:</strong> {String(transactionDetails.notes || '—')}</div>
                  </>
                )}
                {selectedApproval.transaction_type === 'delivery_challan' && (
                  <>
                    <div><strong>DC #:</strong> {String(transactionDetails.challan_number || '—')}</div>
                    <div><strong>Challan Date:</strong> {String(transactionDetails.challan_date || '—')}</div>
                    <div><strong>Notes:</strong> {String(transactionDetails.notes || '—')}</div>
                  </>
                )}
                {selectedApproval.transaction_type === 'purchase_invoice' && (
                  <>
                    <div><strong>Invoice #:</strong> {String(transactionDetails.invoice_number || '—')}</div>
                    <div><strong>Invoice Date:</strong> {String(transactionDetails.invoice_date || '—')}</div>
                  </>
                )}
              </div>
            )}

            {selectedApproval.status === 'rejected' && selectedApproval.rejection_reason && (
              <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-xs">
                <p className="font-semibold text-red-900 mb-0.5">Rejection Reason</p>
                <p className="text-red-700">{selectedApproval.rejection_reason}</p>
              </div>
            )}

            {selectedApproval.status === 'pending' && canApprove(selectedApproval) && (
              <div className="border-t pt-3 space-y-3">
                {selectedApproval.transaction_type !== 'purchase_invoice' && (
                  <SapRow>
                    <FloatingField
                      label="Rejection Reason (if rejecting)"
                      textarea
                      filled={!!rejectionReason.trim()}
                      span={12}
                    >
                      <textarea
                        name="rejection_reason"
                        aria-label="Rejection Reason"
                        value={rejectionReason}
                        onChange={(e) => setRejectionReason(e.target.value)}
                        rows={3}
                        placeholder="Provide reason for rejection..."
                        className={FLOAT_TEXTAREA}
                      />
                    </FloatingField>
                  </SapRow>
                )}

                <div className="flex flex-wrap justify-end gap-2">
                  {selectedApproval.transaction_type !== 'purchase_invoice' && (
                    <button
                      type="button"
                      onClick={() => { void handleReject(selectedApproval); }}
                      disabled={actionLoadingId === selectedApproval.id}
                      className="min-h-[40px] px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 disabled:opacity-50 inline-flex items-center text-sm font-medium"
                    >
                      <XCircle className="w-4 h-4 mr-1.5" />
                      Reject
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => { void handleApprove(selectedApproval); }}
                    disabled={actionLoadingId === selectedApproval.id}
                    className="min-h-[40px] px-4 py-2 bg-green-600 text-white rounded-lg hover:bg-green-700 disabled:opacity-50 inline-flex items-center text-sm font-medium"
                  >
                    <CheckCircle className="w-4 h-4 mr-1.5" />
                    Approve
                  </button>
                </div>
              </div>
            )}

            {selectedApproval.status === 'pending' && !canApprove(selectedApproval) && (
              <div className="bg-yellow-50 border border-yellow-200 rounded-lg p-3 flex items-start text-xs text-yellow-800">
                <AlertCircle className="w-4 h-4 text-yellow-600 mr-2 flex-shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold">Insufficient Permissions</p>
                  <p className="mt-0.5">
                    {selectedApproval.required_role === 'admin'
                      ? 'This request requires admin approval.'
                      : 'This request requires manager or admin approval.'}
                  </p>
                </div>
              </div>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}
