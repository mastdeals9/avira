import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../contexts/AuthContext';
import { canSeeInternalPricing } from '../../utils/permissions';
import {
  DEFAULT_CONFIG,
  calculateFCL,
  getEffectiveINRRate,
  loadPricingConfig,
  type PricingConfig,
} from '../../services/pricingService';
import {
  classifyOfferVsRequestedMake,
  extractRequestedMakeFromInquiry,
  resolveCanonicalOfferedSupplier,
} from '../../utils/supplierMakeHelpers';

export interface CanonicalManufacturerOption {
  id: string;
  inquiry_id: string;
  source_type: 'india' | 'china' | 'local';
  offered_make: string;
  /** Retained as legacy/provenance metadata; UI displays a single Supplier field */
  supplier: string;
  hasLegacyConflict?: boolean;
  legacySupplier?: string;
  source_price: number | null;
  source_currency: 'INR' | 'USD';
  landed_cost_usd: number | null;
  suggested_quote_usd: number | null;
  selling_price: number | null;
  selling_currency: 'USD' | 'IDR';
  margin_pct: number;
  is_selected: boolean;
  include_in_customer_quote: boolean;
  is_accepted: boolean;
  document_status?: string;
  specification: string;
  moq: string;
  packing: string;
  lead_time: string;
  remark: string;
  isNew?: boolean;
}

interface ManufacturerOptionsManagerModalProps {
  isOpen: boolean;
  onClose: () => void;
  inquiryId: string;
  inquiryNumber?: string;
  productName?: string;
  specification?: string | null;
  quantity?: string | null;
  onSaved?: () => void;
}

function normalizeMakeKey(make: string | null | undefined): string {
  return (make || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function recalculateOptionFcl(
  sourcePrice: number | null,
  sourceCurrency: 'INR' | 'USD',
  quantityStr: string | null | undefined,
  config: PricingConfig,
  marginPct = 4.0
): { landedCostUsd: number | null; suggestedQuoteUsd: number | null } {
  if (sourcePrice === null || sourcePrice <= 0) {
    return { landedCostUsd: null, suggestedQuoteUsd: null };
  }
  const rawQty = String(quantityStr || '').trim();
  const numQty = parseFloat(rawQty.replace(/[^0-9.]/g, ''));
  const isTons = /\b\d+(?:\.\d+)?\s*(?:t|mt|ton|tons)\b/i.test(rawQty);
  const sellingQtyKg =
    Number.isFinite(numQty) && numQty > 0 ? (isTons ? numQty * 1000 : numQty) : 12000;

  const rowConfig: PricingConfig = JSON.parse(JSON.stringify(config));
  const effInr = getEffectiveINRRate(rowConfig);
  if (effInr > 0) {
    rowConfig.general.inr_usd_mode = 'manual';
    rowConfig.general.inr_usd_manual_rate = effInr;
  }

  const res = calculateFCL(
    {
      purchase_currency: sourceCurrency,
      purchase_price: sourceCurrency === 'USD' ? sourcePrice : 0,
      inr_price: sourceCurrency === 'INR' ? sourcePrice : 0,
      india_margin_percent: 4.0,
      indonesia_margin_percent: marginPct || 4.0,
      freight_type: 'usd_per_kg',
      freight_value: 0.08,
      insurance_percent: 0,
      duty_percent: 4.0,
      container_type: '20ft',
      packing_type: 'mixed',
      selling_quantity: sellingQtyKg,
    },
    rowConfig,
    16000
  );
  if (res.is_zero) {
    return { landedCostUsd: null, suggestedQuoteUsd: null };
  }
  return {
    landedCostUsd: Math.round(res.landed_cost_per_kg_usd * 100) / 100,
    suggestedQuoteUsd: Math.round(res.final_price_per_kg_usd * 100) / 100,
  };
}

export const ManufacturerOptionsManagerModal: React.FC<ManufacturerOptionsManagerModalProps> = ({
  isOpen,
  onClose,
  inquiryId,
  inquiryNumber,
  productName,
  specification,
  quantity,
  onSaved,
}) => {
  const { profile } = useAuth();
  const canAccessPricing = canSeeInternalPricing(profile?.role, profile?.id);
  const [options, setOptions] = useState<CanonicalManufacturerOption[]>([]);
  const [requestedMake, setRequestedMake] = useState<string>('');
  const [hasStoredRequestedMake, setHasStoredRequestedMake] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmDeleteOpt, setConfirmDeleteOpt] = useState<CanonicalManufacturerOption | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [pricingConfig, setPricingConfig] = useState<PricingConfig>(DEFAULT_CONFIG);

  const loadOptions = useCallback(async () => {
    if (!inquiryId) return;
    setLoading(true);
    setError(null);
    try {
      if (!canAccessPricing) {
        const [{ data, error: rpcErr }, { data: inqData }] = await Promise.all([
          supabase.rpc('get_inquiry_alternative_sources', { p_inquiry_ids: [inquiryId] }),
          supabase
            .from('crm_inquiries')
            .select('requested_make, remarks')
            .eq('id', inquiryId)
            .maybeSingle(),
        ]);

        if (rpcErr) throw rpcErr;

        const mapped: CanonicalManufacturerOption[] = ((data || []) as any[]).map((d) => ({
          id: d.id,
          inquiry_id: d.inquiry_id,
          source_type: 'india',
          offered_make: d.offered_make || 'Unspecified',
          supplier: '',
          source_price: null,
          source_currency: 'INR',
          landed_cost_usd: null,
          suggested_quote_usd: null,
          selling_price: d.selling_price != null ? Number(d.selling_price) : null,
          selling_currency: d.selling_currency === 'IDR' ? 'IDR' : 'USD',
          margin_pct: 0,
          is_selected: Boolean(d.is_selected),
          include_in_customer_quote: d.include_in_customer_quote !== false,
          is_accepted: false,
          specification: d.specification || '',
          moq: d.moq || '',
          packing: d.packing || '',
          lead_time: d.lead_time || '',
          remark: '',
        }));

        const reqMake = extractRequestedMakeFromInquiry(
          inqData || {},
          mapped.map((m) => m.offered_make)
        );
        setRequestedMake(reqMake);
        setHasStoredRequestedMake(Boolean((inqData as any)?.requested_make));
        setOptions(mapped);
        return;
      }

      const [cfg, { data, error: dbErr }, { data: inqData }] = await Promise.all([
        loadPricingConfig().catch(() => DEFAULT_CONFIG),
        supabase
          .from('crm_inquiry_pricing_options')
          .select(
            'id, inquiry_id, source_type, offered_make, supplier, source_price, source_currency, landed_cost_usd, suggested_quote_usd, selling_price, selling_currency, margin_pct, is_selected, include_in_customer_quote, is_accepted, document_status, specification, moq, packing, lead_time, remark'
          )
          .eq('inquiry_id', inquiryId)
          .order('is_selected', { ascending: false })
          .order('created_at', { ascending: true }),
        supabase
          .from('crm_inquiries')
          .select('requested_make, supplier_name, remarks')
          .eq('id', inquiryId)
          .maybeSingle(),
      ]);

      setPricingConfig(cfg);
      if (dbErr) throw dbErr;

      const mapped: CanonicalManufacturerOption[] = ((data || []) as any[]).map((d) => {
        const resolved = resolveCanonicalOfferedSupplier({
          offered_make: d.offered_make,
          supplier: d.supplier,
        });
        return {
          id: d.id,
          inquiry_id: d.inquiry_id,
          source_type: d.source_type || 'india',
          offered_make: resolved.value,
          supplier: resolved.legacySupplier,
          hasLegacyConflict: resolved.hasConflict,
          legacySupplier: resolved.legacySupplier,
          source_price: d.source_price != null ? Number(d.source_price) : null,
          source_currency: d.source_currency === 'USD' ? 'USD' : 'INR',
          landed_cost_usd: d.landed_cost_usd != null ? Number(d.landed_cost_usd) : null,
          suggested_quote_usd: d.suggested_quote_usd != null ? Number(d.suggested_quote_usd) : null,
          selling_price: d.selling_price != null ? Number(d.selling_price) : null,
          selling_currency: d.selling_currency === 'IDR' ? 'IDR' : 'USD',
          margin_pct: d.margin_pct != null ? Number(d.margin_pct) : 4.0,
          is_selected: Boolean(d.is_selected),
          include_in_customer_quote: d.include_in_customer_quote !== false,
          is_accepted: Boolean(d.is_accepted),
          document_status: d.document_status || 'pending',
          specification: d.specification || '',
          moq: d.moq || '',
          packing: d.packing || '',
          lead_time: d.lead_time || '',
          remark: d.remark || '',
        };
      });

      const reqMake = extractRequestedMakeFromInquiry(
        inqData || {},
        mapped.map((m) => m.offered_make)
      );
      setRequestedMake(reqMake);
      setHasStoredRequestedMake(Boolean((inqData as any)?.requested_make));
      setOptions(mapped);
    } catch (err: any) {
      setError(err?.message || 'Failed to load manufacturer options.');
    } finally {
      setLoading(false);
    }
  }, [inquiryId, canAccessPricing]);

  useEffect(() => {
    if (isOpen && inquiryId) {
      setBanner(null);
      setConfirmDeleteOpt(null);
      void loadOptions();
    }
  }, [isOpen, inquiryId, loadOptions]);

  const savedCount = options.filter((o) => !o.isNew).length;
  const includedInQuoteCount = options.filter((o) =>
    canAccessPricing
      ? o.include_in_customer_quote &&
        o.selling_price !== null &&
        Number(o.selling_price) > 0
      : o.include_in_customer_quote
  ).length;

  // Detect duplicate-looking manufacturer names without auto-merging
  const duplicateAlerts = useMemo(() => {
    const byMake = new Map<string, CanonicalManufacturerOption[]>();
    for (const opt of options) {
      const key = normalizeMakeKey(opt.offered_make);
      if (!key) continue;
      const arr = byMake.get(key) || [];
      arr.push(opt);
      byMake.set(key, arr);
    }
    const alerts: Array<{ make: string; count: number; optionIds: Set<string> }> = [];
    for (const [, list] of byMake.entries()) {
      if (list.length > 1) {
        alerts.push({
          make: list[0].offered_make,
          count: list.length,
          optionIds: new Set(list.map((l) => l.id)),
        });
      }
    }
    return alerts;
  }, [options]);

  const duplicateIdSet = useMemo(() => {
    const s = new Set<string>();
    for (const a of duplicateAlerts) {
      a.optionIds.forEach((id) => s.add(id));
    }
    return s;
  }, [duplicateAlerts]);

  const updateOption = (id: string, patch: Partial<CanonicalManufacturerOption>) => {
    setOptions((prev) =>
      prev.map((opt) => {
        if (opt.id !== id) return opt;
        const next = { ...opt, ...patch };
        if ('source_price' in patch || 'source_currency' in patch) {
          const calc = recalculateOptionFcl(
            next.source_price,
            next.source_currency,
            quantity,
            pricingConfig,
            next.margin_pct
          );
          next.landed_cost_usd = calc.landedCostUsd;
          next.suggested_quote_usd = calc.suggestedQuoteUsd;
        }
        return next;
      })
    );
  };

  const handleSetActive = (id: string) => {
    setOptions((prev) =>
      prev.map((opt) => ({
        ...opt,
        is_selected: opt.id === id,
      }))
    );
  };

  const handleAddMake = () => {
    const newId = `new-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setOptions((prev) => [
      ...prev,
      {
        id: newId,
        inquiry_id: inquiryId,
        source_type: 'india',
        offered_make: '',
        supplier: '',
        source_price: null,
        source_currency: 'INR',
        landed_cost_usd: null,
        suggested_quote_usd: null,
        selling_price: null,
        selling_currency: 'USD',
        margin_pct: 4.0,
        is_selected: prev.length === 0,
        include_in_customer_quote: true,
        is_accepted: false,
        specification: specification || '',
        moq: '',
        packing: '',
        lead_time: '2–3 months',
        remark: '',
        isNew: true,
      },
    ]);
  };

  const handleConfirmDeleteOption = async () => {
    if (!confirmDeleteOpt) return;
    const target = confirmDeleteOpt;
    setDeletingId(target.id);
    setError(null);
    try {
      if (!target.isNew) {
        const { error: delErr } = await supabase
          .from('crm_inquiry_pricing_options')
          .delete()
          .eq('id', target.id);
        if (delErr) throw delErr;
      }

      const remaining = options.filter((o) => o.id !== target.id);
      if (target.is_selected && remaining.length > 0 && !remaining.some((o) => o.is_selected)) {
        remaining[0] = { ...remaining[0], is_selected: true };
        if (!remaining[0].isNew) {
          await supabase
            .from('crm_inquiry_pricing_options')
            .update({ is_selected: true, updated_at: new Date().toISOString() })
            .eq('id', remaining[0].id);
        }
      }

      setOptions(remaining);
      setConfirmDeleteOpt(null);
      setBanner(`Deleted option "${target.offered_make || 'Unnamed'}" without affecting the inquiry or other options.`);
      onSaved?.();
    } catch (err: any) {
      setError(err?.message || 'Failed to delete manufacturer option.');
    } finally {
      setDeletingId(null);
    }
  };

  const handleSaveAll = async () => {
    if (!inquiryId) return;
    setSaving(true);
    setError(null);
    setBanner(null);

    try {
      const { data: userData } = await supabase.auth.getUser();
      const actorId = userData?.user?.id || null;
      const now = new Date().toISOString();

      // Ensure at least one option is marked is_selected if options exist
      const hasSelected = options.some((o) => o.is_selected);
      const normalized = options.map((o, idx) => ({
        ...o,
        is_selected: hasSelected ? o.is_selected : idx === 0,
      }));

      for (const opt of normalized) {
        const canonicalSupplier = opt.offered_make.trim();
        const payload = {
          inquiry_id: inquiryId,
          source_type: opt.source_type || 'india',
          offered_make: canonicalSupplier,
          // Preserve email provenance if legacy supplier was an email, otherwise keep canonical value
          supplier: opt.supplier?.includes('@') ? opt.supplier : canonicalSupplier || null,
          source_price: opt.source_price,
          source_currency: opt.source_currency,
          landed_cost_usd: opt.landed_cost_usd,
          suggested_quote_usd: opt.suggested_quote_usd,
          selling_price: opt.selling_price,
          selling_currency: opt.selling_currency,
          margin_pct: opt.margin_pct,
          is_selected: opt.is_selected,
          include_in_customer_quote: opt.include_in_customer_quote,
          specification: opt.specification || specification || null,
          moq: opt.moq?.trim() || null,
          packing: opt.packing?.trim() || null,
          lead_time: opt.lead_time?.trim() || null,
          updated_at: now,
        };

        if (opt.isNew) {
          const { error: insErr } = await supabase
            .from('crm_inquiry_pricing_options')
            .insert({ ...payload, created_by: actorId });
          if (insErr) throw insErr;
        } else {
          const { error: updErr } = await supabase
            .from('crm_inquiry_pricing_options')
            .update(payload)
            .eq('id', opt.id);
          if (updErr) throw updErr;
        }
      }

      // Sync active option summary back to crm_inquiries so CRM & Kunal Pricing stay aligned
      const activeOpt = normalized.find((o) => o.is_selected) || normalized[0] || null;
      const anyQuoteReady = normalized.some(
        (o) => o.include_in_customer_quote && o.selling_price !== null && Number(o.selling_price) > 0
      );
      if (activeOpt) {
        const inqPatch: Record<string, unknown> = {
          supplier_name: activeOpt.offered_make.trim() || null,
          purchase_price: activeOpt.landed_cost_usd,
          offered_price: activeOpt.selling_price,
          offered_price_currency: activeOpt.selling_currency || 'USD',
          price_ready: anyQuoteReady,
          updated_at: now,
        };
        if (!hasStoredRequestedMake && requestedMake) {
          inqPatch.requested_make = requestedMake;
        }
        const { error: inqErr } = await supabase
          .from('crm_inquiries')
          .update(inqPatch)
          .eq('id', inquiryId);
        if (inqErr) throw inqErr;
      }

      await loadOptions();
      setBanner('Manufacturer options saved and synchronized between Kunal Pricing and CRM.');
      onSaved?.();
    } catch (err: any) {
      setError(err?.message || 'Failed to save manufacturer options.');
    } finally {
      setSaving(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4">
      <div className="bg-white rounded-lg shadow-xl border border-gray-200 w-full max-w-5xl max-h-[92vh] flex flex-col">
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-gray-200 flex items-start justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-bold text-gray-900">
                {canAccessPricing ? 'Manufacturer Options Manager' : 'Alternative Manufacturer Sources'}
              </h3>
              {inquiryNumber && (
                <span className="px-2 py-0.5 text-[11px] font-mono font-semibold rounded bg-blue-50 text-blue-800 border border-blue-200">
                  {inquiryNumber}
                </span>
              )}
              <span className="px-2 py-0.5 text-[11px] font-semibold rounded bg-indigo-50 text-indigo-800 border border-indigo-200">
                {canAccessPricing
                  ? `${savedCount} saved / ${includedInQuoteCount} included in quotation`
                  : `${savedCount} options / ${includedInQuoteCount} included in quotation`}
              </span>
            </div>
            <p className="text-xs text-gray-600 mt-0.5 flex flex-wrap items-center gap-2">
              <span>
                {productName || 'Product'}
                {specification ? ` · ${specification}` : ''}
                {quantity ? ` · ${quantity}` : ''}
              </span>
              {requestedMake && (
                <span className="px-1.5 py-0.5 text-[10px] font-medium rounded bg-slate-100 text-slate-700 border border-slate-300">
                  Original Requested Make: <strong>{requestedMake}</strong>
                </span>
              )}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void loadOptions()}
              disabled={loading}
              className="p-1.5 text-gray-500 hover:text-gray-800 hover:bg-gray-100 rounded"
              title="Reload saved options"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 text-gray-400 hover:text-gray-700 rounded"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto space-y-3 flex-1">
          {error && (
            <div className="p-2.5 text-xs bg-red-50 text-red-800 border border-red-200 rounded">
              {error}
            </div>
          )}

          {banner && (
            <div className="p-2.5 text-xs bg-emerald-50 text-emerald-800 border border-emerald-200 rounded flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{banner}</span>
            </div>
          )}

          {duplicateAlerts.length > 0 && (
            <div className="p-3 text-xs bg-amber-50 text-amber-900 border border-amber-300 rounded-md flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <div>
                <div className="font-semibold">
                  Possible duplicate manufacturer options detected:
                </div>
                <ul className="list-disc pl-4 mt-0.5 space-y-0.5 text-[11px]">
                  {duplicateAlerts.map((a) => (
                    <li key={a.make}>
                      <strong>{a.make}</strong> appears {a.count} times. Inspect supplier, source rate, and customer quote price before deleting the incorrect entry.
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}

          {confirmDeleteOpt && (
            <div className="p-3 text-xs bg-red-50 text-red-900 border border-red-300 rounded-md flex flex-wrap items-center justify-between gap-2">
              <div>
                Delete option{' '}
                <strong>{confirmDeleteOpt.offered_make || 'Unnamed Make'}</strong>
                {confirmDeleteOpt.selling_price != null
                  ? ` (${confirmDeleteOpt.selling_currency} ${confirmDeleteOpt.selling_price})`
                  : ''}
                ? This removes only this manufacturer option and preserves the CRM inquiry and all other options.
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmDeleteOpt(null)}
                  className="px-2.5 py-1 bg-white border border-gray-300 rounded text-gray-700 hover:bg-gray-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={deletingId === confirmDeleteOpt.id}
                  onClick={() => void handleConfirmDeleteOption()}
                  className="px-3 py-1 bg-red-600 text-white rounded font-medium hover:bg-red-700 disabled:opacity-50"
                >
                  {deletingId === confirmDeleteOpt.id ? 'Deleting...' : 'Confirm Delete'}
                </button>
              </div>
            </div>
          )}

          {canAccessPricing && options.length >= 2 && (() => {
            const pricedLanded = options
              .map((o) => (o.landed_cost_usd != null && o.landed_cost_usd > 0 ? o.landed_cost_usd : Infinity));
            const minLanded = Math.min(...pricedLanded);
            return (
              <div className="border border-slate-200 rounded-lg overflow-hidden bg-white">
                <div className="px-3 py-1.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
                  <span className="text-[11px] font-semibold text-slate-700 uppercase tracking-wide">
                    Side-by-Side Offer Comparison ({options.length})
                  </span>
                  <span className="text-[10px] text-slate-500">Internal only · read-only summary</span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-[11px] leading-tight">
                    <thead className="bg-slate-50/60 border-b border-slate-200 text-slate-500">
                      <tr>
                        <th className="px-2 py-1.5 text-left font-medium">Opt</th>
                        <th className="px-2 py-1.5 text-left font-medium">Manufacturer / Supplier</th>
                        <th className="px-2 py-1.5 text-left font-medium">Grade / Spec</th>
                        <th className="px-2 py-1.5 text-left font-medium">Packing · MOQ · Lead</th>
                        <th className="px-2 py-1.5 text-right font-medium">Source (Internal)</th>
                        <th className="px-2 py-1.5 text-right font-medium">Landed ($/kg)</th>
                        <th className="px-2 py-1.5 text-right font-medium">Sell · Margin</th>
                        <th className="px-2 py-1.5 text-left font-medium">COA</th>
                        <th className="px-2 py-1.5 text-left font-medium">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {options.map((opt, idx) => {
                        const letter = String.fromCharCode(65 + idx);
                        const isLowest = Number.isFinite(minLanded) && opt.landed_cost_usd === minLanded;
                        const mfrName = opt.offered_make || '—';
                        const supName = (opt.supplier || opt.legacySupplier || '').trim();
                        const showSeparateSupplier = supName && supName.toLowerCase() !== mfrName.toLowerCase();
                        const docState = (opt.document_status || 'pending').toLowerCase();
                        return (
                          <tr
                            key={`cmp-${opt.id}`}
                            className={
                              opt.is_accepted
                                ? 'bg-emerald-50/50'
                                : opt.is_selected
                                  ? 'bg-blue-50/50'
                                  : 'hover:bg-slate-50/60'
                            }
                          >
                            <td className="px-2 py-1.5 font-semibold text-slate-800 whitespace-nowrap">
                              {letter}
                              <div className="text-[9px] font-normal text-slate-400 uppercase">{opt.source_type}</div>
                            </td>
                            <td className="px-2 py-1.5 text-slate-800 min-w-[140px]">
                              <div className="font-medium truncate max-w-[180px]" title={mfrName}>
                                {mfrName}
                              </div>
                              {showSeparateSupplier && (
                                <div className="text-[10px] text-slate-500 truncate max-w-[180px]" title={supName}>
                                  Sup: {supName}
                                </div>
                              )}
                            </td>
                            <td className="px-2 py-1.5 text-slate-700 max-w-[140px]">
                              <div className="truncate" title={opt.specification || ''}>{opt.specification || '—'}</div>
                            </td>
                            <td className="px-2 py-1.5 text-slate-600 whitespace-nowrap">
                              <div>{opt.packing || '—'}</div>
                              <div className="text-[10px] text-slate-400">
                                {opt.moq ? `MOQ ${opt.moq}` : '—'} · {opt.lead_time || '—'}
                              </div>
                            </td>
                            <td className="px-2 py-1.5 text-right font-mono text-slate-700 whitespace-nowrap">
                              {opt.source_price != null ? `${opt.source_currency} ${opt.source_price}` : '—'}
                            </td>
                            <td className="px-2 py-1.5 text-right font-mono whitespace-nowrap">
                              {opt.landed_cost_usd != null ? (
                                <span className="inline-flex items-center gap-1">
                                  <span className={isLowest ? 'font-semibold text-emerald-700' : 'text-slate-800'}>
                                    ${opt.landed_cost_usd.toFixed(2)}/kg
                                  </span>
                                  {isLowest && (
                                    <span className="px-1 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[9px] font-semibold">
                                      Lowest
                                    </span>
                                  )}
                                </span>
                              ) : '—'}
                            </td>
                            <td className="px-2 py-1.5 text-right font-mono whitespace-nowrap">
                              <div className="text-slate-800">
                                {opt.selling_price != null ? `${opt.selling_currency} ${opt.selling_price}` : '—'}
                              </div>
                              <div className="text-[10px] text-slate-500">
                                {opt.margin_pct != null ? `${opt.margin_pct.toFixed(1)}%` : '—'}
                                {opt.include_in_customer_quote && (
                                  <span className="ml-1 px-1 rounded bg-sky-100 text-sky-800 text-[9px] font-sans font-medium">
                                    Quote
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="px-2 py-1.5 whitespace-nowrap">
                              {docState === 'verified' || docState === 'approved' ? (
                                <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[10px] font-medium">
                                  COA Verified
                                </span>
                              ) : docState === 'received' || docState === 'available' ? (
                                <span className="px-1.5 py-0.5 rounded bg-blue-100 text-blue-800 text-[10px] font-medium">
                                  COA Ready
                                </span>
                              ) : (
                                <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-medium">
                                  Pending
                                </span>
                              )}
                            </td>
                            <td className="px-2 py-1.5 whitespace-nowrap">
                              <div className="flex flex-col gap-0.5">
                                {opt.is_accepted && (
                                  <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[10px] font-semibold">
                                    Approved
                                  </span>
                                )}
                                {opt.is_selected && (
                                  <span className="px-1.5 py-0.5 rounded bg-blue-100 text-blue-800 text-[10px] font-semibold">
                                    Selected
                                  </span>
                                )}
                                {!opt.is_accepted && !opt.is_selected && (
                                  <span className="text-slate-400">Draft</span>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            );
          })()}

          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-gray-700">
              {canAccessPricing
                ? `Saved Manufacturer Options (${options.length})`
                : `Available Manufacturer Options (${options.length})`}
            </span>
            {canAccessPricing && (
              <button
                type="button"
                onClick={handleAddMake}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded hover:bg-blue-100"
              >
                <Plus className="w-3.5 h-3.5" />
                Add Make
              </button>
            )}
          </div>

          {loading && options.length === 0 ? (
            <div className="p-8 text-center text-xs text-gray-500 flex items-center justify-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin" />
              Loading manufacturer options...
            </div>
          ) : options.length === 0 ? (
            <div className="p-8 text-center text-xs text-gray-500 border border-dashed border-gray-300 rounded-lg">
              {canAccessPricing
                ? <>No manufacturer options saved for this inquiry yet. Click <strong>Add Make</strong> to add one.</>
                : 'No manufacturer options available for this inquiry yet.'}
            </div>
          ) : (
            <div className="space-y-2.5">
              {options.map((opt, idx) => {
                const isDup = duplicateIdSet.has(opt.id);
                const letter = String.fromCharCode(65 + idx);
                return (
                  <div
                    key={opt.id}
                    className={`p-3 rounded-lg border text-xs space-y-2.5 ${
                      isDup
                        ? 'border-amber-300 bg-amber-50/30'
                        : opt.is_selected
                          ? 'border-blue-300 bg-blue-50/30'
                          : 'border-gray-200 bg-white'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                            opt.is_selected
                              ? 'bg-blue-600 text-white'
                              : 'bg-gray-200 text-gray-700'
                          }`}
                        >
                          Option {letter}
                        </span>
                        {opt.is_selected && (
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-blue-100 text-blue-800">
                            Active
                          </span>
                        )}
                        {isDup && (
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-100 text-amber-800 border border-amber-300">
                            Duplicate Supplier Name
                          </span>
                        )}
                        {(() => {
                          const matchKind = classifyOfferVsRequestedMake(requestedMake, opt.offered_make);
                          if (matchKind === 'requested') {
                            return (
                              <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
                                Requested Make
                              </span>
                            );
                          }
                          if (matchKind === 'alternative') {
                            return (
                              <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-purple-50 text-purple-700 border border-purple-200">
                                Alternative Make
                              </span>
                            );
                          }
                          return null;
                        })()}
                        {opt.hasLegacyConflict && (
                          <span
                            className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-amber-50 text-amber-800 border border-amber-200"
                            title={`Legacy supplier column was "${opt.legacySupplier}". Saving will unify to "${opt.offered_make}".`}
                          >
                            Legacy conflict: {opt.legacySupplier}
                          </span>
                        )}
                        {opt.isNew ? (
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-purple-100 text-purple-800">
                            New (Unsaved)
                          </span>
                        ) : (
                          <span className="text-[10px] font-mono text-gray-400">
                            ID: {opt.id.slice(0, 8)}
                          </span>
                        )}
                      </div>

                      {canAccessPricing ? (
                        <div className="flex flex-wrap items-center gap-3">
                          <label className="inline-flex items-center gap-1.5 text-[11px] font-medium text-gray-800 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={opt.include_in_customer_quote}
                              onChange={(e) =>
                                updateOption(opt.id, {
                                  include_in_customer_quote: e.target.checked,
                                })
                              }
                              className="rounded border-gray-300 text-blue-600"
                            />
                            <span>Include in Customer Quotation</span>
                          </label>
                          {!opt.is_selected && (
                            <button
                              type="button"
                              onClick={() => handleSetActive(opt.id)}
                              className="px-2 py-0.5 text-[10px] font-medium bg-white border border-gray-300 rounded hover:bg-gray-50"
                            >
                              Set Active
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteOpt(opt)}
                            className="p-1 text-red-600 hover:bg-red-50 rounded"
                            title="Delete this manufacturer option"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ) : (
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${
                            opt.include_in_customer_quote
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              : 'bg-gray-100 text-gray-600 border-gray-200'
                          }`}
                        >
                          {opt.include_in_customer_quote ? 'Included in Customer Quotation' : 'Not Included in Quotation'}
                        </span>
                      )}
                    </div>

                    {canAccessPricing ? (
                    <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
                      <div>
                        <label className="block text-[10px] font-medium text-gray-600 mb-0.5">
                          Supplier *
                        </label>
                        <input
                          type="text"
                          value={opt.offered_make}
                          onChange={(e) =>
                            updateOption(opt.id, { offered_make: e.target.value })
                          }
                          placeholder="e.g. S Kant"
                          className="w-full px-2 py-1 text-xs border border-gray-300 rounded bg-white font-medium"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] font-medium text-gray-600 mb-0.5">
                          Supplier Price
                        </label>
                        <div className="flex gap-1">
                          <select
                            value={opt.source_currency}
                            onChange={(e) =>
                              updateOption(opt.id, {
                                source_currency: e.target.value === 'USD' ? 'USD' : 'INR',
                              })
                            }
                            className="px-1 py-1 text-[11px] border border-gray-300 rounded bg-white"
                          >
                            <option value="INR">INR</option>
                            <option value="USD">USD</option>
                          </select>
                          <input
                            type="number"
                            step="0.01"
                            value={opt.source_price ?? ''}
                            onChange={(e) => {
                              const v = parseFloat(e.target.value);
                              updateOption(opt.id, {
                                source_price: Number.isFinite(v) ? v : null,
                              });
                            }}
                            className="w-full px-2 py-1 text-xs border border-gray-300 rounded bg-white font-mono"
                          />
                        </div>
                      </div>
                      <div>
                        <label className="block text-[10px] font-medium text-gray-600 mb-0.5">
                          Landed Cost (USD/kg)
                        </label>
                        <div className="px-2 py-1 text-xs border border-gray-200 rounded bg-gray-50 font-mono font-semibold text-blue-900">
                          {opt.landed_cost_usd !== null
                            ? `$${opt.landed_cost_usd.toFixed(2)}`
                            : '—'}
                        </div>
                      </div>
                      <div>
                        <label className="block text-[10px] font-medium text-gray-600 mb-0.5">
                          Suggested Quote
                        </label>
                        <div className="px-2 py-1 text-xs border border-gray-200 rounded bg-gray-50 font-mono font-semibold text-emerald-800">
                          {opt.suggested_quote_usd !== null
                            ? `$${opt.suggested_quote_usd.toFixed(2)}`
                            : '—'}
                        </div>
                      </div>
                      <div>
                        <label className="block text-[10px] font-bold text-blue-800 mb-0.5">
                          Customer Quote ({opt.selling_currency})
                        </label>
                        <input
                          type="number"
                          step="0.01"
                          value={opt.selling_price ?? ''}
                          onChange={(e) => {
                            const v = parseFloat(e.target.value);
                            updateOption(opt.id, {
                              selling_price: Number.isFinite(v) ? v : null,
                            });
                          }}
                          placeholder="Not quoted"
                          className="w-full px-2 py-1 text-xs border border-blue-400 rounded bg-white font-mono font-bold text-blue-900"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] font-medium text-gray-600 mb-0.5">MOQ</label>
                        <input
                          type="text"
                          value={opt.moq}
                          onChange={(e) => updateOption(opt.id, { moq: e.target.value })}
                          placeholder="e.g. 200KG MOQ"
                          className="w-full px-2 py-1 text-xs border border-gray-300 rounded bg-white"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] font-medium text-gray-600 mb-0.5">Packing</label>
                        <input
                          type="text"
                          value={opt.packing}
                          onChange={(e) => updateOption(opt.id, { packing: e.target.value })}
                          placeholder="e.g. 25 kg HDPE drum"
                          className="w-full px-2 py-1 text-xs border border-gray-300 rounded bg-white"
                        />
                      </div>
                    </div>
                    ) : (
                      <div className="flex flex-wrap items-center justify-between gap-4 text-xs text-gray-800 pt-0.5">
                        <div className="flex flex-wrap items-center gap-4">
                          <div>
                            <span className="text-[10px] font-medium text-gray-500 mr-1.5">
                              Offered Manufacturer / Supplier:
                            </span>
                            <span className="font-semibold text-gray-900">{opt.offered_make}</span>
                          </div>
                          {opt.specification && (
                            <div>
                              <span className="text-[10px] font-medium text-gray-500 mr-1.5">Spec:</span>
                              <span>{opt.specification}</span>
                            </div>
                          )}
                          {opt.lead_time && (
                            <div>
                              <span className="text-[10px] font-medium text-gray-500 mr-1.5">Availability:</span>
                              <span>{opt.lead_time}</span>
                            </div>
                          )}
                        </div>
                        <div className="shrink-0">
                          <span className="text-[10px] font-medium text-gray-500 mr-1.5">
                            Customer Offer Price:
                          </span>
                          {opt.selling_price !== null && opt.selling_price > 0 ? (
                            <span className="font-mono font-bold text-blue-900">
                              {opt.selling_currency}{' '}
                              {opt.selling_currency === 'IDR'
                                ? opt.selling_price.toLocaleString('en-US', { maximumFractionDigits: 0 })
                                : opt.selling_price.toFixed(2)}
                              /kg
                            </span>
                          ) : (
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-50 text-amber-700 border border-amber-200">
                              Pending Approval
                            </span>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-gray-200 bg-gray-50 flex items-center justify-between gap-2">
          <span className="text-[11px] text-gray-500">
            {canAccessPricing
              ? 'Changes update the canonical option records and synchronize Kunal Pricing & CRM.'
              : 'Read-only manufacturer overview. Internal supplier costs and pricing are restricted to Owner & Admin.'}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 text-xs font-medium text-gray-700 bg-white border border-gray-300 rounded hover:bg-gray-50"
            >
              Close
            </button>
            {canAccessPricing && (
              <button
                type="button"
                disabled={saving || loading}
                onClick={() => void handleSaveAll()}
                className="px-4 py-1.5 text-xs font-medium text-white bg-blue-600 rounded hover:bg-blue-700 disabled:opacity-50 inline-flex items-center gap-1.5"
              >
                {saving ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Check className="w-3.5 h-3.5" />
                )}
                Save Options
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
