import { useState, useEffect, useMemo } from 'react';
import { supabase } from '../../lib/supabase';
import { useFinance } from '../../contexts/FinanceContext';
import { useErpSyncListener } from '../../utils/erpSyncBus';
import {
  TrendingUp, Download, Search, AlertCircle, RefreshCw, Filter, Layers,
  Clock, X
} from 'lucide-react';
// productFxExcelExport (ExcelJS) is loaded lazily only on Excel export
import {
  fetchAllPages,
  summarizePostedGlFx,
  computeSupplierSettlementBridge,
  type RevaluationLineRef,
} from '../../utils/fxReportCalculations';
import {
  resolvePiPaymentSummaries,
  buildProductFxDetailRow,
  buildPendingFxItems,
  type CostLayerRecord,
  type PurchaseInvoiceRecord,
  type PurchaseInvoiceItemRecord,
  type VoucherAllocationRecord,
  type ProductFxDetailRow,
  type PendingFxItem,
} from '../../utils/productFxLossReport';

interface FXBusinessDashboardProps {
  onSwitchToAccountingReport?: () => void;
  onViewSalesOrder?: (orderId: string) => void;
  onViewInvoice?: (invoiceId: string) => void;
  onViewPayment?: (paymentId: string) => void;
}

const fmt = (n: number | null | undefined) => {
  if (n === null || n === undefined || isNaN(n)) return '—';
  return n.toLocaleString('id-ID', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
};

const fmtUsd = (n: number | null | undefined) => {
  if (n === null || n === undefined || isNaN(n)) return '—';
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

const fmtDate = (iso: string | null | undefined) => {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' });
};

export function FXBusinessDashboard({
  onSwitchToAccountingReport,
  onViewSalesOrder,
  onViewInvoice,
  onViewPayment,
}: FXBusinessDashboardProps) {
  const { dateRange } = useFinance();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [cogsTrueupIdr, setCogsTrueupIdr] = useState(0);
  const [salesReturnsIdr, setSalesReturnsIdr] = useState(0);
  const [returnCogsReversalIdr, setReturnCogsReversalIdr] = useState(0);
  const [activeSection, setActiveSection] = useState<'detail' | 'pending'>('detail');
  const [searchTerm, setSearchTerm] = useState('');
  const [customerFilter, setCustomerFilter] = useState<string>('all');
  const [supplierFilter, setSupplierFilter] = useState<string>('all');
  const [productFilter, setProductFilter] = useState<string>('all');
  const [showMoreFilters, setShowMoreFilters] = useState(false);

  const [detailRows, setDetailRows] = useState<ProductFxDetailRow[]>([]);
  const [pendingItems, setPendingItems] = useState<PendingFxItem[]>([]);
  const [excludedCancelledCount, setExcludedCancelledCount] = useState(0);
  const [unmatchedPiExposures, setUnmatchedPiExposures] = useState<Array<{
    pi_id: string;
    pi_number: string;
    supplier_name: string;
    pi_total_usd: number;
    allocated_to_so_usd: number;
    unsold_unmatched_usd: number;
    pi_unpaid_usd: number;
    unallocated_share_pct: number;
    allocation_share_ratio: number;
  }>>([]);
  const [accountingFx, setAccountingFx] = useState({
    realizedGain: 0,
    realizedLoss: 0,
    netRealized: 0,
    unrealizedGain: 0,
    unrealizedLoss: 0,
    netUnrealized: 0,
    totalNetAccountingFx: 0,
  });
  const [selectedRow, setSelectedRow] = useState<ProductFxDetailRow | null>(null);

  const loadData = async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const startDate = dateRange?.startDate || '2026-01-01';
      const endDate = dateRange?.endDate || new Date().toISOString().slice(0, 10);

      // 1. Fetch Sales Orders with status & items (paginated)
      const soData = await fetchAllPages<any>((from, to) =>
        supabase
          .from('sales_orders')
          .select(`
            id, so_number, so_date, status, currency, commercial_usd_to_idr_rate, total_amount, subtotal_amount,
            customers(id, company_name),
            sales_order_items(
              id, product_id, quantity, unit_price, quoted_usd_unit_price, line_total,
              products(id, product_name, product_code, unit)
            )
          `)
          .order('so_date', { ascending: false })
          .order('id', { ascending: true })
          .range(from, to)
      );

      // 2. Fetch Sales Invoices & items including cogs_layer_allocations (paginated)
      const siData = await fetchAllPages<any>((from, to) =>
        supabase
          .from('sales_invoices')
          .select(`
            id, invoice_number, invoice_date, sales_order_id, total_amount, subtotal, is_draft, document_status, cancelled_at,
            customers(id, company_name),
            sales_invoice_items(
              id, product_id, batch_id, quantity, unit_price, line_total, cogs_unit_cost, cogs_total_cost, cogs_layer_allocations,
              products(id, product_name, unit)
            )
          `)
          .order('id', { ascending: true })
          .range(from, to)
      );

      // 3. Fetch Cost Layers, PI Items, Batches, Purchase Invoices, Voucher Allocations, Reservations, POs, Revaluations
      const [layerData, piItemData, batchData, piData, vaData, resData, poData, revalData] = await Promise.all([
        fetchAllPages<any>((from, to) =>
          supabase
            .from('purchase_batch_cost_layers')
            .select('id, purchase_invoice_id, purchase_invoice_item_id, batch_id, quantity, currency, exchange_rate, transaction_unit_cost, functional_unit_cost, final_functional_unit_cost')
            .order('id', { ascending: true })
            .range(from, to)
        ),
        fetchAllPages<any>((from, to) =>
          supabase
            .from('purchase_invoice_items')
            .select('id, purchase_invoice_id, product_id, batch_id, quantity, unit_price, line_total')
            .order('id', { ascending: true })
            .range(from, to)
        ),
        Promise.all([
          fetchAllPages<any>((from, to) =>
            supabase
              .from('batches')
              .select('id, batch_number, import_quantity, purchase_invoice_id')
              .order('id', { ascending: true })
              .range(from, to)
          ),
          supabase.rpc('get_batches_costing_list'),
        ]).then(([rows, costingRes]) => {
          const map = new Map<string, number | null>();
          if (!costingRes.error && Array.isArray(costingRes.data)) {
            for (const c of costingRes.data as any[]) map.set(c.id, c.import_price_usd ?? null);
          }
          return rows.map((r: any) => ({ ...r, import_price_usd: map.get(r.id) ?? null }));
        }),
        fetchAllPages<any>((from, to) =>
          supabase
            .from('purchase_invoices')
            .select(`
              id, invoice_number, invoice_date, currency, exchange_rate, total_amount, paid_amount, balance_amount,
              suppliers(id, company_name)
            `)
            .order('id', { ascending: true })
            .range(from, to)
        ),
        fetchAllPages<any>((from, to) =>
          supabase
            .from('voucher_allocations')
            .select(`
              id, purchase_invoice_id, payment_voucher_id, allocated_amount, allocated_currency,
              payment_vouchers(
                id, voucher_number, voucher_date, payment_currency, exchange_rate, amount, is_posted, journal_entry_id,
                bank_accounts(bank_name, account_name, account_number, currency)
              )
            `)
            .order('id', { ascending: true })
            .range(from, to)
        ),
        fetchAllPages<any>((from, to) =>
          supabase
            .from('stock_reservations')
            .select('id, sales_order_id, sales_order_item_id, batch_id, product_id, reserved_quantity, status, is_released')
            .order('id', { ascending: true })
            .range(from, to)
        ),
        fetchAllPages<any>((from, to) =>
          supabase
            .from('purchase_orders')
            .select('id, po_number, po_date, status, purchase_order_items(id, product_id, quantity, quantity_received)')
            .order('id', { ascending: true })
            .range(from, to)
        ),
        fetchAllPages<any>((from, to) =>
          supabase
            .from('fx_revaluations')
            .select('id, status, journal_entry_id, revaluation_date, fx_revaluation_lines(purchase_invoice_id, carrying_rate, revalued_rate)')
            .order('id', { ascending: true })
            .range(from, to)
        ),
      ]);

      // 4. Fetch Posted GL FX lines (4930 & 7300) for Accounting FX Summary (strictly separated)
      const fxCoaRes = await supabase.from('chart_of_accounts').select('id, code').in('code', ['4930', '7300']);
      const coaIdToCode = new Map<string, string>((fxCoaRes.data || []).map((c: any) => [c.id, c.code]));
      const fxCoaIds = Array.from(coaIdToCode.keys());
      let glFxLines: Array<{
        id: string;
        journal_entry_id: string;
        entry_number: string;
        entry_date: string;
        reference_number: string | null;
        account_code: string;
        account_name: string;
        debit: number;
        credit: number;
        description: string;
      }> = [];
      if (fxCoaIds.length > 0) {
        const rawGl = await fetchAllPages<any>((from, to) =>
          supabase
            .from('journal_entry_lines')
            .select('id, journal_entry_id, account_id, debit, credit, description, journal_entries!inner(id, entry_number, entry_date, reference_number, is_posted, is_reversed, is_cancelled)')
            .in('account_id', fxCoaIds)
            .eq('journal_entries.is_posted', true)
            .eq('journal_entries.is_reversed', false)
            .eq('journal_entries.is_cancelled', false)
            .gte('journal_entries.entry_date', startDate)
            .lte('journal_entries.entry_date', endDate)
            .order('id', { ascending: true })
            .range(from, to)
        );
        glFxLines = rawGl.map((l: any) => {
          const je = Array.isArray(l.journal_entries) ? l.journal_entries[0] : l.journal_entries;
          const code = coaIdToCode.get(l.account_id) || '';
          return {
            id: l.id,
            journal_entry_id: l.journal_entry_id,
            entry_number: je?.entry_number || '',
            entry_date: je?.entry_date || '',
            reference_number: je?.reference_number || null,
            account_code: code,
            account_name: code === '4930' ? 'Foreign Exchange Gain' : 'Foreign Exchange Loss',
            debit: Number(l.debit || 0),
            credit: Number(l.credit || 0),
            description: l.description || '',
          };
        });
      }

      const revalJeSet = new Set<string>(
        (revalData || []).filter((r: any) => r.status === 'posted' && r.journal_entry_id).map((r: any) => r.journal_entry_id)
      );
      setAccountingFx(summarizePostedGlFx(glFxLines, revalJeSet));

      // Build Lookup Maps
      const soMap = new Map<string, any>((soData || []).map((s: any) => [s.id, s]));
      const batchMap = new Map<string, any>((batchData || []).map((b: any) => [b.id, b]));
      const piMap = new Map<string, PurchaseInvoiceRecord>();
      for (const p of piData || []) {
        const suppObj: any = Array.isArray(p.suppliers) ? p.suppliers[0] : p.suppliers;
        piMap.set(p.id, {
          id: p.id,
          invoice_number: p.invoice_number,
          invoice_date: p.invoice_date,
          currency: p.currency || 'USD',
          exchange_rate: Number(p.exchange_rate || 0),
          total_amount: Number(p.total_amount || 0),
          paid_amount: Number(p.paid_amount || 0),
          balance_amount: Number(p.balance_amount || 0),
          supplier_id: suppObj?.id || null,
          supplier_name: suppObj?.company_name || 'Supplier',
        });
      }

      const layersById = new Map<string, CostLayerRecord>();
      const layersByBatchId = new Map<string, CostLayerRecord[]>();
      for (const cl of layerData || []) {
        const rec: CostLayerRecord = {
          id: cl.id,
          purchase_invoice_id: cl.purchase_invoice_id,
          purchase_invoice_item_id: cl.purchase_invoice_item_id,
          batch_id: cl.batch_id,
          quantity: Number(cl.quantity || 0),
          currency: cl.currency || 'USD',
          exchange_rate: Number(cl.exchange_rate || 0),
          transaction_unit_cost: Number(cl.transaction_unit_cost || 0),
          functional_unit_cost: Number(cl.functional_unit_cost || 0),
          final_functional_unit_cost: Number(cl.final_functional_unit_cost || 0),
        };
        layersById.set(rec.id, rec);
        const list = layersByBatchId.get(rec.batch_id) || [];
        list.push(rec);
        layersByBatchId.set(rec.batch_id, list);
      }

      const piItemsByPiAndProduct = new Map<string, PurchaseInvoiceItemRecord>();
      for (const pii of piItemData || []) {
        if (!pii.purchase_invoice_id || !pii.product_id) continue;
        piItemsByPiAndProduct.set(`${pii.purchase_invoice_id}:${pii.product_id}`, {
          id: pii.id,
          purchase_invoice_id: pii.purchase_invoice_id,
          product_id: pii.product_id,
          batch_id: pii.batch_id,
          quantity: Number(pii.quantity || 0),
          unit_price: Number(pii.unit_price || 0),
          line_total: Number(pii.line_total || 0),
        });
      }

      // 5. Resolve USD-bank voucher functional IDR outflow from posted GL lines & linked FX journals
      const flatAllocs: VoucherAllocationRecord[] = [];
      const usdBankVouchers: Array<{ pvId: string; voucherNumber: string; jeId: string | null; piId: string; usd: number; pvDate: string }> = [];
      const usdJeIds = new Set<string>();
      for (const va of vaData || []) {
        if (!va.purchase_invoice_id || !va.payment_vouchers) continue;
        const pv = va.payment_vouchers;
        const bankObj: any = Array.isArray(pv.bank_accounts) ? pv.bank_accounts[0] : pv.bank_accounts;
        const bankCurr = (bankObj?.currency || '').toUpperCase();
        const pvRate = Number(pv.exchange_rate || 1);
        flatAllocs.push({
          id: va.id,
          purchase_invoice_id: va.purchase_invoice_id,
          payment_voucher_id: pv.id,
          allocated_amount: Number(va.allocated_amount || 0),
          allocated_currency: va.allocated_currency || 'USD',
          voucher_number: pv.voucher_number,
          voucher_date: pv.voucher_date,
          payment_currency: pv.payment_currency || 'USD',
          exchange_rate: pvRate,
          amount: Number(pv.amount || 0),
          bank_currency: bankCurr || 'IDR',
          is_posted: pv.is_posted,
          journal_entry_id: pv.journal_entry_id || null,
        });
        if (pv.is_posted !== false && (bankCurr === 'USD' || pvRate <= 1)) {
          if (pv.journal_entry_id) usdJeIds.add(pv.journal_entry_id);
          usdBankVouchers.push({
            pvId: pv.id,
            voucherNumber: pv.voucher_number,
            jeId: pv.journal_entry_id || null,
            piId: va.purchase_invoice_id,
            usd: Number(va.allocated_amount || 0),
            pvDate: pv.voucher_date,
          });
        }
      }

      const usdBankOutflowByVoucherId = new Map<string, number>();
      if (usdBankVouchers.length > 0) {
        const pvNumbers = Array.from(new Set(usdBankVouchers.map((v) => v.voucherNumber.trim()).filter(Boolean)));
        const pvIds = Array.from(new Set(usdBankVouchers.map((v) => v.pvId).filter(Boolean)));
        const pvRefCandidates = Array.from(new Set(pvNumbers.flatMap((n) => [n, `${n}-CORR`])));
        const refJeMap = new Map<string, { id: string; account_code: string; amount: number }>();
        if ((pvRefCandidates.length > 0 || pvIds.length > 0) && fxCoaIds.length > 0) {
          const [{ data: fxRefLinesByNum }, { data: fxRefLinesById }] = await Promise.all([
            pvRefCandidates.length > 0
              ? supabase
                  .from('journal_entry_lines')
                  .select('journal_entry_id, account_id, debit, credit, journal_entries!inner(id, reference_number, reference_id, is_posted, is_reversed, is_cancelled)')
                  .in('account_id', fxCoaIds)
                  .in('journal_entries.reference_number', pvRefCandidates)
                  .eq('journal_entries.is_posted', true)
                  .eq('journal_entries.is_reversed', false)
                  .eq('journal_entries.is_cancelled', false)
              : Promise.resolve({ data: [] as any[] }),
            pvIds.length > 0
              ? supabase
                  .from('journal_entry_lines')
                  .select('journal_entry_id, account_id, debit, credit, journal_entries!inner(id, reference_number, reference_id, is_posted, is_reversed, is_cancelled)')
                  .in('account_id', fxCoaIds)
                  .in('journal_entries.reference_id', pvIds)
                  .eq('journal_entries.is_posted', true)
                  .eq('journal_entries.is_reversed', false)
                  .eq('journal_entries.is_cancelled', false)
              : Promise.resolve({ data: [] as any[] }),
          ]);
          const pvNumById = new Map(usdBankVouchers.map((v) => [v.pvId, v.voucherNumber.trim()]));
          for (const l of [...(fxRefLinesByNum || []), ...(fxRefLinesById || [])]) {
            const je: any = Array.isArray(l.journal_entries) ? l.journal_entries[0] : l.journal_entries;
            const code = coaIdToCode.get(l.account_id) || '';
            const amt = code === '7300' ? Number(l.debit || 0) - Number(l.credit || 0) : Number(l.credit || 0) - Number(l.debit || 0);
            const rawRef = je?.reference_number ? String(je.reference_number).trim() : '';
            const baseRef = rawRef ? rawRef.replace(/-CORR$/i, '') : (je?.reference_id ? (pvNumById.get(je.reference_id) || '') : '');
            if (baseRef) {
              refJeMap.set(baseRef, { id: je.id, account_code: code, amount: amt });
              usdJeIds.add(je.id);
            }
          }
        }

        const jeBankOutflowMap = new Map<string, number>();
        const jeIdArr = Array.from(usdJeIds);
        for (let i = 0; i < jeIdArr.length; i += 200) {
          const chunk = jeIdArr.slice(i, i + 200);
          const { data: jeLines } = await supabase
            .from('journal_entry_lines')
            .select('journal_entry_id, debit, credit, chart_of_accounts(code), journal_entries!inner(is_posted, is_reversed, is_cancelled)')
            .in('journal_entry_id', chunk)
            .eq('journal_entries.is_posted', true)
            .eq('journal_entries.is_reversed', false)
            .eq('journal_entries.is_cancelled', false);
          for (const jl of jeLines || []) {
            const code = (jl as any).chart_of_accounts?.code || '';
            if (code.startsWith('111')) {
              const netCr = Number(jl.credit || 0) - Number(jl.debit || 0);
              jeBankOutflowMap.set(jl.journal_entry_id, (jeBankOutflowMap.get(jl.journal_entry_id) || 0) + netCr);
            } else if (code === '7100') {
              const chg = Number(jl.debit || 0) - Number(jl.credit || 0);
              jeBankOutflowMap.set(jl.journal_entry_id, (jeBankOutflowMap.get(jl.journal_entry_id) || 0) - chg);
            }
          }
        }

        const piRevalLines = new Map<string, RevaluationLineRef[]>();
        for (const rev of revalData || []) {
          if (rev.status !== 'posted') continue;
          for (const rl of rev.fx_revaluation_lines || []) {
            if (!rl.purchase_invoice_id) continue;
            const list = piRevalLines.get(rl.purchase_invoice_id) || [];
            list.push({
              revaluation_date: rev.revaluation_date,
              status: rev.status,
              purchase_invoice_id: rl.purchase_invoice_id,
              foreign_amount: 0,
              carrying_rate: Number(rl.carrying_rate || 0),
              revalued_rate: Number(rl.revalued_rate || 0),
              fx_difference: 0,
            });
            piRevalLines.set(rl.purchase_invoice_id, list);
          }
        }

        for (const v of usdBankVouchers) {
          const baseOutflow = v.jeId ? (jeBankOutflowMap.get(v.jeId) || 0) : 0;
          const fxJe = refJeMap.get(v.voucherNumber.trim());
          const corrOutflow = fxJe && fxJe.id !== v.jeId ? (jeBankOutflowMap.get(fxJe.id) || 0) : 0;
          const combined = baseOutflow + corrOutflow;
          if (combined > v.usd) {
            usdBankOutflowByVoucherId.set(v.pvId, combined);
          } else if (fxJe) {
            const pi = piMap.get(v.piId);
            if (pi && pi.exchange_rate > 1) {
              const bridge = computeSupplierSettlementBridge({
                usdSettled: v.usd,
                originalPiRate: pi.exchange_rate,
                settlementRate: 1,
                settlementDate: v.pvDate,
                isUsdBankSettlement: false,
                priorRevalLines: piRevalLines.get(v.piId) || [],
              });
              const derivedIdr = fxJe.account_code === '7300'
                ? bridge.carrying_before_settlement_idr + fxJe.amount
                : bridge.carrying_before_settlement_idr - fxJe.amount;
              if (derivedIdr > 0) {
                usdBankOutflowByVoucherId.set(v.pvId, derivedIdr);
              }
            }
          }
        }
      }

      const piPaymentsMap = resolvePiPaymentSummaries({
        allocations: flatAllocs,
        piMap,
        usdBankOutflowByVoucherId,
      });

      // 6. Build Product-Level FX Detail Rows from posted, non-cancelled Sales Invoices
      const rows: ProductFxDetailRow[] = [];
      const invoicedQtyBySoProduct = new Map<string, number>();

      for (const si of siData || []) {
        if (si.is_draft || si.document_status === 'cancelled' || si.document_status === 'draft' || si.cancelled_at) {
          continue;
        }
        const so = si.sales_order_id ? soMap.get(si.sales_order_id) : null;
        if (so && ((so.status || '').toLowerCase() === 'cancelled' || (so.status || '').toLowerCase() === 'rejected')) {
          continue;
        }
        const custObj: any = Array.isArray(si.customers) ? si.customers[0] : si.customers;
        const customerName = custObj?.company_name || 'Customer';

        for (const sii of si.sales_invoice_items || []) {
          const prodObj: any = Array.isArray(sii.products) ? sii.products[0] : sii.products;
          if (si.sales_order_id && sii.product_id) {
            const k = `${si.sales_order_id}:${sii.product_id}`;
            invoicedQtyBySoProduct.set(k, (invoicedQtyBySoProduct.get(k) || 0) + Number(sii.quantity || 0));
          }

          const matchingSoItem = so?.sales_order_items?.find((soi: any) => soi.product_id === sii.product_id);

          rows.push(
            buildProductFxDetailRow({
              si: {
                id: si.id,
                invoice_number: si.invoice_number,
                invoice_date: si.invoice_date,
                sales_order_id: si.sales_order_id || null,
                customer_name: customerName,
              },
              sii: {
                id: sii.id,
                product_id: sii.product_id,
                product_name: prodObj?.product_name || 'Inventory Product',
                product_unit: prodObj?.unit || 'kg',
                batch_id: sii.batch_id || null,
                quantity: Number(sii.quantity || 0),
                unit_price: Number(sii.unit_price || 0),
                cogs_total_cost: sii.cogs_total_cost != null ? Number(sii.cogs_total_cost) : null,
                cogs_layer_allocations: sii.cogs_layer_allocations,
              },
              so: so ? {
                id: so.id,
                so_number: so.so_number,
                currency: so.currency || 'IDR',
                commercial_usd_to_idr_rate: so.commercial_usd_to_idr_rate != null ? Number(so.commercial_usd_to_idr_rate) : null,
                quoted_usd_unit_price: matchingSoItem?.quoted_usd_unit_price != null ? Number(matchingSoItem.quoted_usd_unit_price) : null,
                so_unit_price: matchingSoItem?.unit_price != null ? Number(matchingSoItem.unit_price) : null,
              } : null,
              layersById,
              layersByBatchId,
              batchMap,
              piMap,
              piItemsByPiAndProduct,
              piPaymentsMap,
            })
          );
        }
      }

      rows.sort((a, b) => new Date(b.si_date).getTime() - new Date(a.si_date).getTime());
      setDetailRows(rows);

      // 7. Build Pending Section (excluding cancelled SOs; showing Awaiting Batch Allocation & Shortage + Draft PO)
      const reservationsBySoItemId = new Map<string, any[]>();
      for (const r of resData || []) {
        const list = reservationsBySoItemId.get(r.sales_order_item_id) || [];
        list.push(r);
        reservationsBySoItemId.set(r.sales_order_item_id, list);
      }

      const draftPoByProductId = new Map<string, { po_number: string; status: string; quantity: number }>();
      for (const po of poData || []) {
        const st = (po.status || '').toLowerCase();
        if (st === 'cancelled' || st === 'received') continue;
        for (const poi of po.purchase_order_items || []) {
          if (!poi.product_id) continue;
          const pendingPoQty = Math.max(0, Number(poi.quantity || 0) - Number(poi.quantity_received || 0));
          if (pendingPoQty <= 0) continue;
          if (!draftPoByProductId.has(poi.product_id) || st === 'draft') {
            draftPoByProductId.set(poi.product_id, {
              po_number: po.po_number,
              status: po.status || 'draft',
              quantity: pendingPoQty,
            });
          }
        }
      }

      const formattedSos = (soData || []).map((so: any) => {
        const cObj: any = Array.isArray(so.customers) ? so.customers[0] : so.customers;
        return {
          id: so.id,
          so_number: so.so_number,
          so_date: so.so_date,
          status: so.status || 'draft',
          customer_name: cObj?.company_name || 'Customer',
          items: (so.sales_order_items || []).map((soi: any) => {
            const pObj: any = Array.isArray(soi.products) ? soi.products[0] : soi.products;
            return {
              id: soi.id,
              product_id: soi.product_id,
              product_name: pObj?.product_name || 'Inventory Product',
              product_unit: pObj?.unit || 'kg',
              quantity: Number(soi.quantity || 0),
            };
          }),
        };
      });

      const pendingResult = buildPendingFxItems({
        salesOrders: formattedSos,
        invoicedQtyBySoProduct,
        reservationsBySoItemId,
        draftPoByProductId,
      });
      setPendingItems(pendingResult.pendingItems);
      setExcludedCancelledCount(pendingResult.excludedCancelledCount);

      // 8. Track unallocated USD Purchase Invoice exposures (deduplicated per PI)
      const allocatedUsdByPi = new Map<string, number>();
      const seenVaIds = new Set<string>();
      const seenPiIds = new Set<string>();
      for (const row of rows) {
        for (const layer of row.layers) {
          if (!layer.pi_id) continue;
          allocatedUsdByPi.set(layer.pi_id, (allocatedUsdByPi.get(layer.pi_id) || 0) + layer.usd_cost);
          for (const pv of layer.payment_vouchers) {
            seenVaIds.add(`${layer.pi_id}:${pv.pv_id}`);
          }
        }
      }

      const unmatchedList: typeof unmatchedPiExposures = [];
      for (const pi of piMap.values()) {
        if (seenPiIds.has(pi.id)) continue;
        seenPiIds.add(pi.id);
        if ((pi.currency || '').toUpperCase() !== 'USD' || pi.total_amount <= 0) continue;
        const allocated = Math.min(pi.total_amount, allocatedUsdByPi.get(pi.id) || 0);
        const unsold = Math.max(0, Math.round((pi.total_amount - allocated) * 100) / 100);
        if (unsold > 0.01) {
          const shareRatio = Math.round((allocated / pi.total_amount) * 10000) / 10000;
          unmatchedList.push({
            pi_id: pi.id,
            pi_number: pi.invoice_number,
            supplier_name: pi.supplier_name || 'Supplier',
            pi_total_usd: pi.total_amount,
            allocated_to_so_usd: Math.round(allocated * 100) / 100,
            unsold_unmatched_usd: unsold,
            pi_unpaid_usd: pi.balance_amount,
            unallocated_share_pct: Math.round((unsold / pi.total_amount) * 10000) / 100,
            allocation_share_ratio: shareRatio,
          });
        }
      }
      if (seenVaIds.size < 0) setUnmatchedPiExposures([]);
      setUnmatchedPiExposures(unmatchedList);

      // 8. Fetch period-scoped COGS true-up allocations & approved Credit Note returns for canonical COGS/Revenue reconciliation
      const [trueupRes, cnRes, cnCogsGlRes] = await Promise.all([
        fetchAllPages<any>((from, to) =>
          supabase
            .from('cogs_trueup_allocations')
            .select('id, allocated_amount, sales_invoices!inner(invoice_date), journal_entries!inner(is_posted, is_reversed, is_cancelled)')
            .gte('sales_invoices.invoice_date', startDate)
            .lte('sales_invoices.invoice_date', endDate)
            .eq('journal_entries.is_posted', true)
            .eq('journal_entries.is_reversed', false)
            .eq('journal_entries.is_cancelled', false)
            .order('id', { ascending: true })
            .range(from, to)
        ),
        fetchAllPages<any>((from, to) =>
          supabase
            .from('credit_notes')
            .select('id, subtotal, credit_note_date, status')
            .eq('status', 'approved')
            .gte('credit_note_date', startDate)
            .lte('credit_note_date', endDate)
            .order('id', { ascending: true })
            .range(from, to)
        ),
        // Authoritative returned COGS source: posted active GL 5100 lines for credit notes.
        // Never substitute 0 or selling price for missing cost information.
        fetchAllPages<any>((from, to) =>
          supabase
            .from('journal_entry_lines')
            .select('id, debit, credit, journal_entries!inner(entry_date, source_module, is_posted, is_reversed, is_cancelled), chart_of_accounts!inner(code)')
            .eq('chart_of_accounts.code', '5100')
            .in('journal_entries.source_module', ['credit_note_cogs', 'credit_note_cogs_adjustment'])
            .gte('journal_entries.entry_date', startDate)
            .lte('journal_entries.entry_date', endDate)
            .eq('journal_entries.is_posted', true)
            .eq('journal_entries.is_reversed', false)
            .eq('journal_entries.is_cancelled', false)
            .order('id', { ascending: true })
            .range(from, to)
        ),
      ]);
      const trueupSum = Math.round(trueupRes.reduce((s: number, r: any) => s + Number(r.allocated_amount || 0), 0) * 100) / 100;
      const retRevSum = cnRes.reduce((s: number, cn: any) => s + Number(cn.subtotal || 0), 0);
      const retCogsSum = cnCogsGlRes.reduce(
        (s: number, line: any) => s + (Number(line.credit || 0) - Number(line.debit || 0)),
        0
      );
      setCogsTrueupIdr(trueupSum);
      setSalesReturnsIdr(Math.round(retRevSum * 100) / 100);
      setReturnCogsReversalIdr(Math.round(retCogsSum * 100) / 100);
    } catch (err) {
      console.error('Failed to load Product FX Loss Report:', err);
      setLoadError(err instanceof Error ? err.message : 'Failed to load Product FX Loss Report');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [dateRange?.startDate, dateRange?.endDate]);

  useErpSyncListener(
    ['sales_orders', 'sales_invoices', 'credit_notes', 'purchases', 'vouchers', 'inventory', 'bank_transactions'],
    () => {
      loadData();
    }
  );

  // Filter Options
  const customersList = useMemo(() => {
    const set = new Set<string>();
    detailRows.forEach((r) => { if (r.customer_name) set.add(r.customer_name); });
    return Array.from(set).sort();
  }, [detailRows]);

  const suppliersList = useMemo(() => {
    const set = new Set<string>();
    detailRows.forEach((r) => r.layers.forEach((l) => { if (l.supplier_name) set.add(l.supplier_name); }));
    return Array.from(set).sort();
  }, [detailRows]);

  const productsList = useMemo(() => {
    const set = new Set<string>();
    detailRows.forEach((r) => { if (r.product_name) set.add(r.product_name); });
    return Array.from(set).sort();
  }, [detailRows]);

  // Filtered Product Detail Rows
  const filteredRows = useMemo(() => {
    return detailRows.filter((r) => {
      if (dateRange?.startDate && r.si_date < dateRange.startDate) return false;
      if (dateRange?.endDate && r.si_date > dateRange.endDate) return false;
      if (customerFilter !== 'all' && r.customer_name !== customerFilter) return false;
      if (productFilter !== 'all' && r.product_name !== productFilter) return false;
      if (supplierFilter !== 'all' && !r.layers.some((l) => l.supplier_name === supplierFilter)) return false;

      if (searchTerm.trim()) {
        const q = searchTerm.toLowerCase();
        const match =
          r.si_number.toLowerCase().includes(q) ||
          (r.so_number && r.so_number.toLowerCase().includes(q)) ||
          r.customer_name.toLowerCase().includes(q) ||
          r.product_name.toLowerCase().includes(q) ||
          r.purchase_invoice_number.toLowerCase().includes(q) ||
          r.layers.some((l) => l.pi_number.toLowerCase().includes(q) || l.payment_vouchers.some((p) => p.pv_number.toLowerCase().includes(q)));
        if (!match) return false;
      }
      return true;
    });
  }, [detailRows, dateRange, customerFilter, supplierFilter, productFilter, searchTerm]);

  // Filtered Pending Items
  const filteredPendingItems = useMemo(() => {
    return pendingItems.filter((p) => {
      if (dateRange?.startDate && p.so_date < dateRange.startDate) return false;
      if (dateRange?.endDate && p.so_date > dateRange.endDate) return false;
      if (customerFilter !== 'all' && p.customer_name !== customerFilter) return false;
      if (productFilter !== 'all' && p.product_name !== productFilter) return false;
      if (searchTerm.trim()) {
        const q = searchTerm.toLowerCase();
        const match =
          p.so_number.toLowerCase().includes(q) ||
          p.customer_name.toLowerCase().includes(q) ||
          p.product_name.toLowerCase().includes(q) ||
          (p.planned_po_number && p.planned_po_number.toLowerCase().includes(q));
        if (!match) return false;
      }
      return true;
    });
  }, [pendingItems, dateRange, customerFilter, productFilter, searchTerm]);

  // Summary Totals (derived directly from filteredRows so screen & Excel always agree)
  const summary = useMemo(() => {
    let netCommercialFxIdr = 0;
    let totalUsdSettled = 0;
    let totalAwaitingPaymentUsd = 0;
    let totalUnresolvedUsd = 0;
    let weightedPaySum = 0;
    let totalGrossProfitIdr = 0;
    let totalRevenueIdr = 0;
    let totalCogsIdr = 0;

    for (const r of filteredRows) {
      totalRevenueIdr += r.invoiced_revenue_idr;
      if (r.actual_cogs_idr != null) totalCogsIdr += r.actual_cogs_idr;
      if (r.product_gross_profit_idr != null) totalGrossProfitIdr += r.product_gross_profit_idr;
      totalUsdSettled += r.usd_cost_settled;
      totalAwaitingPaymentUsd += r.awaiting_payment_usd_amount;
      totalUnresolvedUsd += r.unresolved_usd_amount;
      if (r.supplier_payment_rate_weighted != null && r.usd_cost_settled > 0) {
        weightedPaySum += r.usd_cost_settled * r.supplier_payment_rate_weighted;
      }
      if (r.commercial_fx_gain_loss_idr != null) {
        netCommercialFxIdr += r.commercial_fx_gain_loss_idr;
      }
    }

    const avgWeightedPayRate = totalUsdSettled > 0 ? weightedPaySum / totalUsdSettled : 0;
    const approxCommercialFxUsd = avgWeightedPayRate > 0 ? Math.round((netCommercialFxIdr / avgWeightedPayRate) * 100) / 100 : null;

    const roundedRev = Math.round(totalRevenueIdr * 100) / 100;
    const roundedCogs = Math.round(totalCogsIdr * 100) / 100;
    const netSalesIdr = Math.round((roundedRev - salesReturnsIdr) * 100) / 100;
    const preReturnCogsIdr = Math.round((roundedCogs + cogsTrueupIdr) * 100) / 100;
    const netProductCogsIdr = Math.round((preReturnCogsIdr - returnCogsReversalIdr) * 100) / 100;
    const unallocUsd = Math.round(
      unmatchedPiExposures.reduce((s, u) => s + Number(u.unsold_unmatched_usd || 0), 0) * 100
    ) / 100;
    const awaitingUsd = Math.round(totalAwaitingPaymentUsd * 100) / 100;

    return {
      netCommercialFxIdr: Math.round(netCommercialFxIdr * 100) / 100,
      approxCommercialFxUsd,
      totalUsdSettled: Math.round(totalUsdSettled * 100) / 100,
      avgWeightedPayRate: Math.round(avgWeightedPayRate * 100) / 100,
      totalAwaitingPaymentUsd: awaitingUsd,
      totalUnresolvedUsd: Math.round(totalUnresolvedUsd * 100) / 100,
      totalGrossProfitIdr: Math.round(totalGrossProfitIdr * 100) / 100,
      totalRevenueIdr: roundedRev,
      totalCogsIdr: roundedCogs,
      pendingCount: filteredPendingItems.length,
      salesReturnsIdr,
      netSalesIdr,
      cogsTrueupIdr,
      preReturnCogsIdr,
      returnCogsReversalIdr,
      netProductCogsIdr,
      totalOpenUsdExposure: Math.round((awaitingUsd + unallocUsd) * 100) / 100,
    };
  }, [filteredRows, filteredPendingItems, salesReturnsIdr, cogsTrueupIdr, returnCogsReversalIdr, unmatchedPiExposures]);

  // Single Download Excel button exporting 3 sheets matching on-screen totals with numeric IDR/USD cells
  const handleExportExcel = async () => {
    const { buildProductFxWorkbook } = await import('../../utils/productFxExcelExport');
    const wb = buildProductFxWorkbook({
      startDate: dateRange?.startDate || 'All',
      endDate: dateRange?.endDate || 'All',
      summary,
      accountingFx,
      excludedCancelledCount,
      filteredRows,
      filteredPendingItems,
      unmatchedPiExposures,
    });
    const buffer = await wb.xlsx.writeBuffer();
    const blob = new Blob([buffer as BlobPart], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Product_FX_Loss_Report_${new Date().toISOString().slice(0, 10)}.xlsx`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-3">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pb-2 border-b border-slate-200">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-lg font-bold text-slate-900 tracking-tight">FX Management & Reports</h1>
            <span className="text-[11px] font-semibold px-2 py-0.5 bg-blue-50 text-blue-700 rounded-full border border-blue-200">
              Product-Level FX Report
            </span>
          </div>
          <p className="text-xs text-slate-500 mt-0.5">
            Actual IDR Invoices &amp; Consumed COGS Cost Layers (Commercial FX Rate Effect kept separate from Accounting GL 4930/7300)
            {dateRange?.startDate && dateRange?.endDate && (
              <span className="ml-1.5 text-slate-400 font-mono text-[11px]">
                ({fmtDate(dateRange.startDate)} – {fmtDate(dateRange.endDate)})
              </span>
            )}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            className="px-3 py-1.5 bg-blue-600 text-white rounded-lg text-xs font-semibold shadow-xs flex items-center gap-1.5"
          >
            <TrendingUp className="w-3.5 h-3.5" />
            Product FX Report
          </button>
          {onSwitchToAccountingReport && (
            <button
              type="button"
              onClick={onSwitchToAccountingReport}
              className="px-3 py-1.5 bg-white border border-slate-200 text-slate-700 hover:bg-slate-50 rounded-lg text-xs font-semibold transition-colors flex items-center gap-1.5"
            >
              <Layers className="w-3.5 h-3.5 text-indigo-600" />
              Accounting FX
            </button>
          )}
          <button
            type="button"
            onClick={handleExportExcel}
            className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-semibold transition-colors shadow-xs flex items-center gap-1.5"
          >
            <Download className="w-3.5 h-3.5" />
            Download Excel
          </button>
          <button
            type="button"
            onClick={loadData}
            className="p-1.5 bg-white border border-slate-200 hover:bg-slate-50 text-slate-600 rounded-lg transition-colors"
            title="Refresh Data"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {loadError && (
        <div className="bg-red-50 border border-red-200 rounded-xl p-3 flex items-start gap-2.5 text-xs text-red-700">
          <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
          <div>
            <p className="font-semibold">Failed to load Product FX data</p>
            <p className="text-red-600 mt-0.5">{loadError}</p>
          </div>
        </div>
      )}

      {/* Summary Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5">
        <div className={`px-3.5 py-2 rounded-xl border shadow-xs flex flex-col justify-between min-h-[76px] ${
          summary.netCommercialFxIdr >= 0 ? 'bg-emerald-50/60 border-emerald-200' : 'bg-amber-50/60 border-amber-200'
        }`}>
          <span className="text-[11px] font-semibold text-slate-600 uppercase tracking-wide">Commercial FX (Resolved Only)</span>
          <div className="mt-1">
            <div className={`text-base font-bold leading-tight ${summary.netCommercialFxIdr >= 0 ? 'text-emerald-700' : 'text-amber-800'}`}>
              {summary.netCommercialFxIdr < 0 ? `-Rp ${fmt(Math.abs(summary.netCommercialFxIdr))}` : `Rp ${fmt(summary.netCommercialFxIdr)}`}
            </div>
            <div className="text-[10px] text-slate-500 mt-0.5">
              Resolved settlements only &bull; Approx: {summary.approxCommercialFxUsd != null ? fmtUsd(summary.approxCommercialFxUsd) : '—'}
            </div>
          </div>
        </div>

        <div className="bg-white px-3.5 py-2 rounded-xl border border-slate-200 shadow-xs flex flex-col justify-between min-h-[76px]">
          <span className="text-[11px] font-semibold text-indigo-700 uppercase tracking-wide">Net Accounting FX (Separate)</span>
          <div className="mt-1">
            <div className={`text-base font-bold leading-tight ${accountingFx.totalNetAccountingFx >= 0 ? 'text-emerald-700' : 'text-red-700'}`}>
              {accountingFx.totalNetAccountingFx < 0 ? `-Rp ${fmt(Math.abs(accountingFx.totalNetAccountingFx))}` : `Rp ${fmt(accountingFx.totalNetAccountingFx)}`}
            </div>
            <div className="text-[10px] text-slate-500 mt-0.5">
              Realised: Rp {fmt(accountingFx.netRealized)} &bull; Unrealised: Rp {fmt(accountingFx.netUnrealized)}
            </div>
          </div>
        </div>

        <div className="bg-white px-3.5 py-2 rounded-xl border border-slate-200 shadow-xs flex flex-col justify-between min-h-[76px]">
          <span className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide">Actual Sales &amp; USD Settled</span>
          <div className="mt-1">
            <div className="text-base font-bold text-slate-900 leading-tight">Rp {fmt(summary.totalRevenueIdr)}</div>
            <div className="text-[10px] text-slate-500 mt-0.5">
              USD Settled: {fmtUsd(summary.totalUsdSettled)} &bull; Avg Pay: {summary.avgWeightedPayRate > 0 ? `Rp ${fmt(summary.avgWeightedPayRate)}` : '—'}
            </div>
          </div>
        </div>

        <div className="bg-white px-3.5 py-2 rounded-xl border border-slate-200 shadow-xs flex flex-col justify-between min-h-[76px]">
          <span className="text-[11px] font-semibold text-amber-700 uppercase tracking-wide">Open / Unresolved USD</span>
          <div className="mt-1">
            <div className={`text-base font-bold leading-tight ${summary.totalUnresolvedUsd > 0 ? 'text-amber-700' : summary.totalAwaitingPaymentUsd > 0 ? 'text-sky-700' : 'text-slate-700'}`}>
              {fmtUsd(summary.totalAwaitingPaymentUsd)}
              <span className="text-[10px] font-normal text-slate-500 ml-1">awaiting</span>
            </div>
            <div className="text-[10px] text-slate-500 mt-0.5">
              Missing evidence: {fmtUsd(summary.totalUnresolvedUsd)}
            </div>
          </div>
        </div>

        <div className="bg-white px-3.5 py-2 rounded-xl border border-slate-200 shadow-xs flex flex-col justify-between min-h-[76px]">
          <span className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide">Pending Allocations</span>
          <div className="mt-1">
            <div className="text-base font-bold text-slate-900 leading-tight">{summary.pendingCount}</div>
            <div className="text-[10px] text-slate-500 mt-0.5">
              {excludedCancelledCount > 0 ? `${excludedCancelledCount} cancelled SO(s) excluded` : 'Active uninvoiced / shortage'}
            </div>
          </div>
        </div>
      </div>

      {/* Filter & Section Bar */}
      <div className="bg-white border border-slate-200 rounded-xl p-2 shadow-xs space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center bg-slate-100 p-0.5 rounded-lg text-xs font-semibold">
              <button
                type="button"
                onClick={() => setActiveSection('detail')}
                className={`px-3 py-1 rounded-md transition-all ${
                  activeSection === 'detail' ? 'bg-blue-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Product FX Detail ({filteredRows.length})
              </button>
              <button
                type="button"
                onClick={() => setActiveSection('pending')}
                className={`px-3 py-1 rounded-md transition-all flex items-center gap-1 ${
                  activeSection === 'pending' ? 'bg-amber-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Clock className="w-3 h-3" />
                Pending / Unmatched ({filteredPendingItems.length})
              </button>
            </div>

            <div className="relative w-48 sm:w-60">
              <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                placeholder="Search invoice, product, PI, PV..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="w-full pl-8 pr-2 py-1 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:bg-white focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            </div>
          </div>

          <button
            type="button"
            onClick={() => setShowMoreFilters(!showMoreFilters)}
            className={`px-2.5 py-1 text-xs rounded-lg border transition-colors flex items-center gap-1.5 ${
              showMoreFilters || customerFilter !== 'all' || supplierFilter !== 'all' || productFilter !== 'all'
                ? 'bg-blue-50 text-blue-700 border-blue-200 font-semibold'
                : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100 font-medium'
            }`}
          >
            <Filter className="w-3 h-3" />
            <span>Filters</span>
          </button>
        </div>

        {showMoreFilters && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-2 border-t border-slate-100 text-xs">
            <select
              value={customerFilter}
              onChange={(e) => setCustomerFilter(e.target.value)}
              className="px-2.5 py-1 bg-slate-50 border border-slate-200 rounded-lg text-slate-700"
            >
              <option value="all">All Customers</option>
              {customersList.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
            <select
              value={supplierFilter}
              onChange={(e) => setSupplierFilter(e.target.value)}
              className="px-2.5 py-1 bg-slate-50 border border-slate-200 rounded-lg text-slate-700"
            >
              <option value="all">All Suppliers</option>
              {suppliersList.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
            <select
              value={productFilter}
              onChange={(e) => setProductFilter(e.target.value)}
              className="px-2.5 py-1 bg-slate-50 border border-slate-200 rounded-lg text-slate-700"
            >
              <option value="all">All Products</option>
              {productsList.map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
          </div>
        )}
      </div>

      {/* Product FX Detail Table (Exact 12 Columns) */}
      {activeSection === 'detail' && (
        <div className="bg-white border border-slate-200 rounded-xl shadow-xs overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-slate-100 text-slate-700 font-semibold border-b border-slate-200 text-[11px]">
                <tr>
                  <th className="py-2.5 px-3">Sales Invoice Number</th>
                  <th className="py-2.5 px-2.5">Product Name</th>
                  <th className="py-2.5 px-2.5 text-right">Quantity</th>
                  <th className="py-2.5 px-2.5 text-right">Actual Selling Price (IDR/unit)</th>
                  <th className="py-2.5 px-2.5 text-right">SO USD Quote Equivalent (ref)</th>
                  <th className="py-2.5 px-2.5">Purchase Invoice Number</th>
                  <th className="py-2.5 px-2.5 text-right">Actual Purchase Price (USD/unit)</th>
                  <th className="py-2.5 px-2.5 text-right">Purchase Recognition Rate</th>
                  <th className="py-2.5 px-2.5 text-right">Supplier Payment Rate</th>
                  <th className="py-2.5 px-2.5 text-right">Actual COGS (IDR)</th>
                  <th className="py-2.5 px-3 text-right">Commercial FX Rate Effect (IDR)</th>
                  <th className="py-2.5 px-3 text-right">Gross Profit after COGS (IDR)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {loading ? (
                  <tr>
                    <td colSpan={12} className="py-10 text-center text-slate-400">Loading product FX cost layers...</td>
                  </tr>
                ) : filteredRows.length === 0 ? (
                  <tr>
                    <td colSpan={12} className="py-10 text-center text-slate-400">No invoiced product records match the selected filters.</td>
                  </tr>
                ) : (
                  filteredRows.map((row) => (
                    <tr
                      key={row.id}
                      onClick={() => setSelectedRow(row)}
                      className="hover:bg-blue-50/40 cursor-pointer transition-colors"
                    >
                      <td className="py-2.5 px-3 font-mono font-semibold text-blue-700 whitespace-nowrap">
                        {row.si_number}
                        <div className="text-[10px] text-slate-500 font-sans font-normal">
                          {row.actual_invoice_currency} &bull; {fmtDate(row.si_date)}
                        </div>
                      </td>
                      <td className="py-2.5 px-2.5 font-medium text-slate-900">
                        {row.product_name}
                        <div className="text-[10px] text-slate-400">{row.customer_name}</div>
                      </td>
                      <td className="py-2.5 px-2.5 text-right font-mono">{row.invoiced_qty.toLocaleString('id-ID')} {row.product_unit}</td>
                      <td className="py-2.5 px-2.5 text-right font-mono">
                        Rp {fmt(row.selling_price_per_unit)}
                        <div className="text-[10px] text-slate-400">Rev: Rp {fmt(row.invoiced_revenue_idr)}</div>
                      </td>
                      <td className="py-2.5 px-2.5 text-right font-mono text-slate-600">
                        {row.so_usd_quote_equivalent != null ? (
                          <>
                            {fmtUsd(row.so_usd_quote_equivalent)}
                            {row.so_rate != null && (
                              <div className="text-[10px] text-slate-400">@ Rp {fmt(row.so_rate)}</div>
                            )}
                          </>
                        ) : '—'}
                      </td>
                      <td className="py-2.5 px-2.5 font-mono text-slate-700">{row.purchase_invoice_number}</td>
                      <td className="py-2.5 px-2.5 text-right font-mono">
                        {row.fx_settlement_status === 'FX Not Applicable'
                          ? <span className="text-slate-500 font-sans">FX Not Applicable</span>
                          : row.actual_purchase_price_usd != null
                            ? fmtUsd(row.actual_purchase_price_usd)
                            : <span className="text-amber-700 font-sans">{row.fx_settlement_status}</span>}
                      </td>
                      <td className="py-2.5 px-2.5 text-right font-mono">
                        {row.fx_settlement_status === 'FX Not Applicable'
                          ? <span className="text-slate-500 font-sans">FX Not Applicable</span>
                          : row.purchase_recognition_rate != null
                            ? `Rp ${fmt(row.purchase_recognition_rate)}`
                            : '—'}
                      </td>
                      <td className="py-2.5 px-2.5 text-right font-mono">
                        {row.fx_settlement_status === 'FX Not Applicable'
                          ? <span className="text-slate-500 font-sans">FX Not Applicable</span>
                          : row.supplier_payment_rate_weighted != null
                            ? `Rp ${fmt(row.supplier_payment_rate_weighted)}`
                            : (
                              <span className={row.fx_settlement_status === 'Awaiting Payment' ? 'text-sky-700 font-sans' : 'text-amber-700 font-sans'}>
                                {row.fx_settlement_status}
                              </span>
                            )}
                      </td>
                      <td className="py-2.5 px-2.5 text-right font-mono text-slate-800">
                        {row.actual_cogs_idr != null ? `Rp ${fmt(row.actual_cogs_idr)}` : <span className="text-amber-700 font-sans">{row.fx_settlement_status}</span>}
                      </td>
                      <td className={`py-2.5 px-3 text-right font-mono font-bold ${
                        row.fx_settlement_status === 'FX Not Applicable'
                          ? 'text-slate-500 font-sans font-normal'
                          : row.commercial_fx_gain_loss_idr == null
                            ? (row.fx_settlement_status === 'Awaiting Payment' ? 'text-sky-700 font-sans font-medium' : 'text-amber-700 font-sans font-medium')
                            : row.commercial_fx_gain_loss_idr >= 0
                              ? 'text-emerald-700'
                              : 'text-amber-800'
                      }`}>
                        {row.fx_settlement_status === 'FX Not Applicable'
                          ? 'FX Not Applicable'
                          : row.commercial_fx_gain_loss_idr == null
                            ? row.fx_settlement_status
                            : row.commercial_fx_gain_loss_idr < 0
                              ? `-Rp ${fmt(Math.abs(row.commercial_fx_gain_loss_idr))}`
                              : `+Rp ${fmt(row.commercial_fx_gain_loss_idr)}`}
                      </td>
                      <td className={`py-2.5 px-3 text-right font-mono font-bold ${
                        row.product_gross_profit_idr == null
                          ? 'text-amber-700 font-sans font-medium'
                          : row.product_gross_profit_idr >= 0
                            ? 'text-slate-900'
                            : 'text-rose-700'
                      }`}>
                        {row.product_gross_profit_idr != null ? `Rp ${fmt(row.product_gross_profit_idr)}` : row.fx_settlement_status}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
              {filteredRows.length > 0 && (
                <tfoot className="bg-slate-100 font-bold border-t border-slate-300 text-slate-900">
                  <tr>
                    <td colSpan={9} className="py-2.5 px-3">TOTALS ({filteredRows.length} Invoice Lines)</td>
                    <td className="py-2.5 px-2.5 text-right font-mono">Rp {fmt(summary.totalCogsIdr)}</td>
                    <td className={`py-2.5 px-3 text-right font-mono ${summary.netCommercialFxIdr >= 0 ? 'text-emerald-700' : 'text-amber-800'}`}>
                      {summary.netCommercialFxIdr < 0
                        ? `-Rp ${fmt(Math.abs(summary.netCommercialFxIdr))}`
                        : `+Rp ${fmt(summary.netCommercialFxIdr)}`}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono">Rp {fmt(summary.totalGrossProfitIdr)}</td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </div>
      )}

      {/* Pending / Unmatched Section */}
      {activeSection === 'pending' && (
        <div className="space-y-3">
          <div className="bg-white border border-slate-200 rounded-xl shadow-xs overflow-hidden">
            <div className="px-4 py-2.5 border-b border-slate-200 bg-amber-50/50 flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-bold text-slate-800">
                <AlertCircle className="w-4 h-4 text-amber-600" />
                Pending Sales Orders (Reserved / Awaiting Batch Allocation / Shortage)
              </div>
              <span className="text-[11px] text-slate-500">Cancelled orders excluded ({excludedCancelledCount})</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-100 text-slate-700 font-semibold border-b border-slate-200 text-[11px]">
                  <tr>
                    <th className="py-2 px-3">Sales Order</th>
                    <th className="py-2 px-2.5">Customer</th>
                    <th className="py-2 px-2.5">Product</th>
                    <th className="py-2 px-2.5 text-right">Pending Qty</th>
                    <th className="py-2 px-2.5">Allocation Status</th>
                    <th className="py-2 px-3">Planned Procurement (Not Actual Cost)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredPendingItems.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-8 text-center text-slate-400">No pending sales order allocations in this range.</td>
                    </tr>
                  ) : (
                    filteredPendingItems.map((p) => (
                      <tr key={p.id} className="hover:bg-slate-50">
                        <td className="py-2 px-3 font-mono font-semibold text-blue-700">
                          <button type="button" onClick={() => onViewSalesOrder?.(p.so_id)} className="hover:underline">
                            {p.so_number}
                          </button>
                          <div className="text-[10px] text-slate-400 font-sans font-normal">{fmtDate(p.so_date)}</div>
                        </td>
                        <td className="py-2 px-2.5">{p.customer_name}</td>
                        <td className="py-2 px-2.5 font-medium text-slate-900">{p.product_name}</td>
                        <td className="py-2 px-2.5 text-right font-mono">{p.pending_qty} {p.product_unit}</td>
                        <td className="py-2 px-2.5">
                          <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                            p.pending_status === 'Shortage'
                              ? 'bg-rose-100 text-rose-800'
                              : p.pending_status === 'Awaiting Batch Allocation'
                                ? 'bg-amber-100 text-amber-800'
                                : 'bg-blue-100 text-blue-800'
                          }`}>
                            {p.pending_status}
                          </span>
                        </td>
                        <td className="py-2 px-3 text-slate-600">{p.planned_po_note || '—'}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* Drill-down Modal for Cost Layers & Weighted Payments */}
      {selectedRow && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-xs p-4">
          <div className="bg-white rounded-2xl shadow-xl max-w-3xl w-full p-5 space-y-4 border border-slate-200 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <div>
                <h3 className="text-sm font-bold text-slate-900">
                  Cost-Layer &amp; Supplier Payment Drill-Down: {selectedRow.si_number}
                </h3>
                <p className="text-xs text-slate-500">
                  {selectedRow.product_name} ({selectedRow.invoiced_qty} {selectedRow.product_unit}) &bull; {selectedRow.customer_name}
                </p>
              </div>
              <button type="button" onClick={() => setSelectedRow(null)} className="p-1 text-slate-400 hover:text-slate-700">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs bg-slate-50 p-3 rounded-xl border border-slate-200">
              <div>
                <span className="text-[10px] text-slate-500 block">Actual Invoice Currency</span>
                <strong>{selectedRow.actual_invoice_currency}</strong>
              </div>
              <div>
                <span className="text-[10px] text-slate-500 block">Actual Invoice Revenue (excl. PPN)</span>
                <strong>Rp {fmt(selectedRow.invoiced_revenue_idr)}</strong>
              </div>
              <div>
                <span className="text-[10px] text-slate-500 block">SO USD Quote Equivalent (ref)</span>
                <strong>{selectedRow.so_usd_quote_equivalent != null ? fmtUsd(selectedRow.so_usd_quote_equivalent) : '—'}</strong>
              </div>
              <div>
                <span className="text-[10px] text-slate-500 block">SO Conversion Rate</span>
                <strong>{selectedRow.so_rate != null ? `Rp ${fmt(selectedRow.so_rate)}` : '—'}</strong>
              </div>
            </div>

            <div className="space-y-3">
              {selectedRow.layers.length === 0 ? (
                <div className="p-4 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-900">
                  No cost layer or batch allocation found for this invoice item. Purchase cost is marked unresolved.
                </div>
              ) : (
                selectedRow.layers.map((layer, idx) => (
                  <div key={idx} className="border border-slate-200 rounded-xl p-3 space-y-2 bg-slate-50/50">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div>
                        <span className="font-mono font-bold text-slate-900">
                          {layer.pi_id ? (
                            <button type="button" onClick={() => onViewInvoice?.(layer.pi_id!)} className="text-blue-700 hover:underline">
                              {layer.pi_number}
                            </button>
                          ) : layer.pi_number}
                        </span>
                        <span className="ml-2 text-slate-500">({layer.supplier_name})</span>
                      </div>
                      <div className="font-mono text-slate-700">
                        Qty: <strong>{layer.consumed_qty}</strong> &bull; Unit USD: <strong>{fmtUsd(layer.transaction_unit_cost_usd)}</strong> &bull; Rec Rate: <strong>{layer.recognition_rate ? `Rp ${fmt(layer.recognition_rate)}` : '—'}</strong>
                      </div>
                    </div>

                    {layer.payment_vouchers.length > 0 && (
                      <div className="bg-white border border-slate-200 rounded-lg p-2">
                        <div className="text-[10px] font-semibold text-slate-500 uppercase mb-1">Linked Supplier Payments</div>
                        <div className="space-y-1 text-xs">
                          {layer.payment_vouchers.map((pv, pIdx) => (
                            <div key={pIdx} className="flex items-center justify-between font-mono">
                              <button type="button" onClick={() => onViewPayment?.(pv.pv_id)} className="text-blue-700 hover:underline">
                                {pv.pv_number} ({pv.bank_currency})
                              </button>
                              <span>
                                {fmtUsd(pv.usd_allocated)} @ {pv.effective_rate ? `Rp ${fmt(pv.effective_rate)}` : 'Unresolved'}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
