import { useCallback, useEffect, useState } from 'react';
import { ShieldCheck, Globe, Plus, CheckCircle2, Clock } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { showToast } from '../ToastNotification';
import {
  UNIVERSAL_IMPORT_DOCUMENTS,
  resolveOriginDocument,
  type RequirementSource,
  type RequirementStatus,
} from '../../utils/importRegulatoryRules';

interface ProductRuleRow {
  id: string;
  document_type: string;
  requirement_status: RequirementStatus;
  requirement_source: RequirementSource;
  document_scope: string;
  original_required: boolean;
  source_reference: string | null;
  verification_status: string;
  effective_from: string;
  effective_to: string | null;
  notes: string | null;
}

const EXTRA_DOC_TYPES = [
  'HEALTH CERTIFICATE',
  'GMP',
  'FREE SALE CERTIFICATE',
  'HALAL',
  'ISO',
  'PHYTOSANITARY',
  'SKI APPROVAL',
  'CPP',
  'PRODUCT LABEL',
  'SPECIFICATION',
];

export function ProductImportDocumentationPanel({
  productId,
  productName,
  sources,
  canManage,
}: {
  productId: string;
  productName: string;
  sources: Array<{ id: string; supplier_name: string | null; grade: string | null; country: string | null }>;
  canManage: boolean;
}) {
  const [rules, setRules] = useState<ProductRuleRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [showAdd, setShowAdd] = useState(false);
  const [newRule, setNewRule] = useState({
    document_type: 'HEALTH CERTIFICATE',
    requirement_status: 'conditional' as RequirementStatus,
    requirement_source: 'bpom_regulation' as RequirementSource,
    source_reference: '',
    notes: '',
  });
  const [saving, setSaving] = useState(false);

  const loadRules = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await supabase
        .from('import_regulatory_rules')
        .select('id, document_type, requirement_status, requirement_source, document_scope, original_required, source_reference, verification_status, effective_from, effective_to, notes')
        .eq('product_id', productId)
        .eq('is_active', true)
        .order('document_type');
      setRules((data || []) as ProductRuleRow[]);
    } finally {
      setLoading(false);
    }
  }, [productId]);

  useEffect(() => {
    void loadRules();
  }, [loadRules]);

  const handleAddRule = async () => {
    setSaving(true);
    try {
      const { error } = await supabase.from('import_regulatory_rules').insert({
        inheritance_layer: 'product',
        product_id: productId,
        document_type: newRule.document_type,
        requirement_status: newRule.requirement_status,
        requirement_source: newRule.requirement_source,
        document_scope: 'product_manufacturer',
        required_by_milestone: 'pre_arrival',
        original_required: false,
        source_reference: newRule.source_reference.trim() || null,
        notes: newRule.notes.trim() || null,
        effective_from: new Date().toISOString().slice(0, 10),
        verification_status: 'draft',
        is_active: true,
      });
      if (error) throw error;
      showToast({ type: 'success', title: 'Rule staged', message: `Draft ${newRule.document_type} rule added for ${productName}.` });
      setShowAdd(false);
      setNewRule({ document_type: 'HEALTH CERTIFICATE', requirement_status: 'conditional', requirement_source: 'bpom_regulation', source_reference: '', notes: '' });
      await loadRules();
    } catch (e) {
      showToast({ type: 'error', title: 'Failed', message: e instanceof Error ? e.message : String(e) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="border-t pt-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <ShieldCheck className="w-4 h-4 text-blue-600" />
          <h3 className="text-sm font-semibold text-gray-900">Import Documentation Master</h3>
        </div>
        {canManage && (
          <button
            type="button"
            onClick={() => setShowAdd((v) => !v)}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-blue-200 bg-blue-50 text-blue-700 text-xs font-medium hover:bg-blue-100"
          >
            <Plus className="w-3.5 h-3.5" /> Add Regulatory Rule
          </button>
        )}
      </div>

      {/* Universal Inherited Defaults */}
      <div className="rounded-lg bg-slate-50 border border-slate-200 p-2.5 space-y-1.5 text-xs">
        <div className="text-[11px] font-semibold text-slate-700 uppercase tracking-wide">
          Universal Requirements (Inherited Automatically)
        </div>
        <div className="flex flex-wrap gap-1.5">
          {UNIVERSAL_IMPORT_DOCUMENTS.map((d) => (
            <span
              key={d.document_type}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white border border-slate-200 text-[11px] text-slate-800"
              title={d.source_reference}
            >
              <CheckCircle2 className="w-3 h-3 text-emerald-500" />
              {d.label}
              <span className="text-[10px] text-slate-400">({d.document_scope})</span>
            </span>
          ))}
        </div>
      </div>

      {/* Country-of-Origin Rules per Source */}
      <div className="rounded-lg bg-white border border-gray-200 p-2.5 space-y-1.5 text-xs">
        <div className="flex items-center gap-1 text-[11px] font-semibold text-gray-700 uppercase tracking-wide">
          <Globe className="w-3.5 h-3.5 text-gray-500" /> Country-of-Origin Document Rules
        </div>
        {sources.length === 0 ? (
          <div className="text-[11px] text-gray-400">Add a manufacturer source with country of origin to resolve Form A1 / Form E / COO automatically.</div>
        ) : (
          <div className="space-y-1">
            {sources.map((s) => {
              const decision = resolveOriginDocument(s.country);
              return (
                <div key={s.id} className="flex flex-wrap items-center justify-between gap-2 text-[11px] px-2 py-1 rounded bg-gray-50">
                  <span className="text-gray-800 font-medium">
                    {s.supplier_name || 'Manufacturer'}
                    {s.grade ? ` · ${s.grade}` : ''}
                    <span className="text-gray-500 font-normal"> ({s.country || 'Origin not set'})</span>
                  </span>
                  <span className={`px-2 py-0.5 rounded-full border text-[10px] font-semibold ${
                    decision.is_preferential
                      ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                      : 'bg-slate-100 text-slate-700 border-slate-200'
                  }`}>
                    {decision.document_type}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Add Draft Product-Specific Rule Form */}
      {showAdd && (
        <div className="p-2.5 rounded-lg bg-blue-50/40 border border-blue-200 grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
          <select
            value={newRule.document_type}
            onChange={(e) => setNewRule({ ...newRule, document_type: e.target.value })}
            className="px-2 py-1.5 border border-gray-200 rounded bg-white"
          >
            {EXTRA_DOC_TYPES.map((dt) => <option key={dt} value={dt}>{dt}</option>)}
          </select>
          <select
            value={newRule.requirement_status}
            onChange={(e) => setNewRule({ ...newRule, requirement_status: e.target.value as RequirementStatus })}
            className="px-2 py-1.5 border border-gray-200 rounded bg-white"
          >
            <option value="required">Required</option>
            <option value="conditional">Conditional (confirm)</option>
            <option value="optional">Optional</option>
            <option value="not_applicable">Not applicable</option>
          </select>
          <input
            value={newRule.source_reference}
            onChange={(e) => setNewRule({ ...newRule, source_reference: e.target.value })}
            placeholder="Source / Gmail thread / BPOM ref"
            className="px-2 py-1.5 border border-gray-200 rounded bg-white"
          />
          <input
            value={newRule.notes}
            onChange={(e) => setNewRule({ ...newRule, notes: e.target.value })}
            placeholder="Remarks / manufacturer exceptions"
            className="px-2 py-1.5 border border-gray-200 rounded bg-white"
          />
          <div className="sm:col-span-2 flex justify-end gap-2">
            <button type="button" onClick={() => setShowAdd(false)} className="px-2.5 py-1 border border-gray-200 bg-white rounded">Cancel</button>
            <button type="button" disabled={saving} onClick={() => void handleAddRule()} className="px-3 py-1 bg-blue-600 text-white rounded font-medium disabled:opacity-50">
              {saving ? 'Saving…' : 'Save Draft Rule'}
            </button>
          </div>
        </div>
      )}

      {/* Product-Specific Regulatory Rules List */}
      <div className="space-y-1.5 text-xs">
        <div className="text-[11px] font-semibold text-gray-700 uppercase tracking-wide">
          Additional Product-Specific Rules ({rules.length})
        </div>
        {loading ? (
          <div className="text-[11px] text-gray-400">Loading rules…</div>
        ) : rules.length === 0 ? (
          <div className="p-2.5 rounded-lg border border-dashed border-gray-200 text-[11px] text-gray-500">
            No extra product-specific regulatory rules configured yet. Only universal + origin documents apply until approved rules are added.
          </div>
        ) : (
          <div className="divide-y divide-gray-100 border border-gray-200 rounded-lg">
            {rules.map((r) => (
              <div key={r.id} className="px-3 py-2 flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-medium text-gray-900">{r.document_type}</div>
                  <div className="text-[10px] text-gray-500">
                    {r.requirement_source}
                    {r.source_reference ? ` · ${r.source_reference}` : ''}
                    {r.effective_to ? ` · Valid to ${r.effective_to}` : ''}
                  </div>
                  {r.notes && <div className="text-[10px] text-gray-600 mt-0.5">{r.notes}</div>}
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <span className="px-1.5 py-0.5 rounded bg-gray-100 text-gray-700 text-[10px] uppercase">{r.requirement_status}</span>
                  <span className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium ${
                    r.verification_status === 'approved' ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-800'
                  }`}>
                    {r.verification_status === 'approved' ? <CheckCircle2 className="w-3 h-3" /> : <Clock className="w-3 h-3" />}
                    {r.verification_status}
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
