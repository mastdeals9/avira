import { useEffect, useMemo, useState, useCallback } from 'react';
import { ShieldCheck, Plus, BookOpen, Layers, CheckCircle2, AlertTriangle, RefreshCw, Ship, Mail } from 'lucide-react';
import { ImportShipmentsPanel } from '../components/import-control/ImportShipmentsPanel';
import { ImportGmailDiscoveryPanel } from '../components/import-control/ImportGmailDiscoveryPanel';
import { ImportSkiWorkspacePanel } from '../components/import-control/ImportSkiWorkspacePanel';
import { supabase } from '../lib/supabase';
import { Layout } from '../components/Layout';
import { useAuth } from '../contexts/AuthContext';
import { showToast } from '../components/ToastNotification';
import {
  resolveEffectiveRequirements,
  type InheritanceLayer,
  type RegulatoryProfileLike,
  type RegulatoryRuleLike,
  type RequirementSource,
  type RequirementStatus,
  type RuleVerificationStatus,
} from '../utils/importRegulatoryRules';

interface ProfileRow extends RegulatoryProfileLike {
  profile_code: string | null;
  pharmaceutical_grade: string | null;
  intended_use: string;
  manufacturer_name: string | null;
  manufacturing_site: string | null;
  dispatch_country: string | null;
  exporter_name: string | null;
  regulatory_authority: string;
  effective_from: string;
  review_due_date: string | null;
  is_active: boolean;
  products?: { product_name: string; product_code: string } | null;
  product_sources?: { supplier_name: string | null; grade: string | null } | null;
}

interface RuleRow extends RegulatoryRuleLike {
  notes: string | null;
}

interface KnowledgeRow {
  id: string;
  knowledge_type: string;
  title: string;
  summary: string;
  document_type: string | null;
  origin_country: string | null;
  source_email_subject: string | null;
  is_exception_only: boolean;
  review_status: string;
  created_at: string;
}

const DOC_TYPES = [
  'COA', 'MSDS', 'GMP', 'GMP ANNEX', 'HALAL', 'ISO', 'CPP', 'WRITTEN CONFIRMATION',
  'SPECIFICATION', 'HEALTH CERTIFICATE', 'FREE SALE CERTIFICATE', 'PHYTOSANITARY',
  'COMMERCIAL INVOICE', 'PACKING LIST', 'DRAFT BL', 'FINAL BL', 'SEA WAYBILL',
  'FORM A1', 'FORM E', 'COO', 'INSURANCE', 'SKI APPLICATION', 'SKI APPROVAL',
  'BPOM QUERY', 'PIB', 'DELIVERY ORDER', 'COURIER RECEIPT', 'DAMAGE REPORT',
];

export default function ImportControlTower() {
  const { profile, hasPermission } = useAuth();
  const canManage = hasPermission('import_control.manage_regulatory_profiles') || hasPermission('import_control.prepare_rules') || hasPermission('import_control.approve_rules');
  const canManageShipments = hasPermission('import_control.manage_shipments') || hasPermission('import_control.manage_ski');
  const canManageSki = hasPermission('import_control.manage_ski') || hasPermission('import_control.approve_rules');

  const [tab, setTab] = useState<'shipments' | 'gmail' | 'ski' | 'profiles' | 'rules' | 'knowledge'>('shipments');
  const [loading, setLoading] = useState(true);
  const [schemaPending, setSchemaPending] = useState(false);

  const [profiles, setProfiles] = useState<ProfileRow[]>([]);
  const [rules, setRules] = useState<RuleRow[]>([]);
  const [knowledge, setKnowledge] = useState<KnowledgeRow[]>([]);
  const [products, setProducts] = useState<Array<{ id: string; product_name: string; product_code: string }>>([]);
  const [productSources, setProductSources] = useState<Array<{ id: string; product_id: string; supplier_name: string | null; grade: string | null }>>([]);

  const [selectedProfileId, setSelectedProfileId] = useState<string>('');
  const [newProfile, setNewProfile] = useState({
    product_id: '',
    product_source_id: '',
    manufacturer_name: '',
    manufacturing_site: '',
    origin_country: 'India',
    dispatch_country: 'India',
    hs_code: '',
    trade_agreement: '',
    intended_use: 'stock_and_sale',
    regulatory_authority: 'BPOM',
  });
  const [newRule, setNewRule] = useState({
    inheritance_layer: 'manufacturer_site' as InheritanceLayer,
    profile_id: '',
    origin_country: '',
    document_type: 'GMP',
    requirement_status: 'required' as RequirementStatus,
    requirement_source: 'bpom_regulation' as RequirementSource,
    document_scope: 'manufacturer',
    source_reference: '',
    effective_from: new Date().toISOString().slice(0, 10),
  });

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [prodRes, srcRes, profRes, ruleRes, knowRes] = await Promise.all([
        supabase.from('products').select('id, product_name, product_code').order('product_name'),
        supabase.from('product_sources').select('id, product_id, supplier_name, grade').order('supplier_name'),
        supabase.from('import_regulatory_profiles').select('*, products(product_name, product_code), product_sources(supplier_name, grade)').order('created_at', { ascending: false }),
        supabase.from('import_regulatory_rules').select('*').order('created_at', { ascending: false }),
        supabase.from('import_regulatory_knowledge').select('*').order('created_at', { ascending: false }),
      ]);

      setProducts(prodRes.data || []);
      setProductSources(srcRes.data || []);

      const missingTable = [profRes.error, ruleRes.error, knowRes.error].some(
        (e) => e && (e.code === '42P01' || String(e.message || '').includes('does not exist'))
      );
      if (missingTable) {
        setSchemaPending(true);
        setProfiles([]);
        setRules([]);
        setKnowledge([]);
      } else {
        setSchemaPending(false);
        const profRows = (profRes.data || []) as ProfileRow[];
        setProfiles(profRows);
        setRules((ruleRes.data || []) as RuleRow[]);
        setKnowledge((knowRes.data || []) as KnowledgeRow[]);
        if (!selectedProfileId && profRows.length > 0) setSelectedProfileId(profRows[0].id);
      }
    } finally {
      setLoading(false);
    }
  }, [selectedProfileId]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const selectedProfile = useMemo(
    () => profiles.find((p) => p.id === selectedProfileId) || null,
    [profiles, selectedProfileId]
  );

  const resolvedRequirements = useMemo(
    () => (selectedProfile ? resolveEffectiveRequirements(selectedProfile, rules) : []),
    [selectedProfile, rules]
  );

  const handleCreateProfile = async () => {
    if (!canManage || !newProfile.product_id || !newProfile.origin_country.trim()) return;
    const { error } = await supabase.from('import_regulatory_profiles').insert({
      product_id: newProfile.product_id,
      product_source_id: newProfile.product_source_id || null,
      manufacturer_name: newProfile.manufacturer_name.trim() || null,
      manufacturing_site: newProfile.manufacturing_site.trim() || null,
      origin_country: newProfile.origin_country.trim(),
      dispatch_country: newProfile.dispatch_country.trim() || null,
      hs_code: newProfile.hs_code.trim() || null,
      trade_agreement: newProfile.trade_agreement.trim() || null,
      intended_use: newProfile.intended_use,
      regulatory_authority: newProfile.regulatory_authority,
      created_by: profile?.id || null,
    });
    if (error) {
      showToast({ type: 'error', title: 'Error', message: error.message });
      return;
    }
    showToast({ type: 'success', title: 'Saved', message: 'Regulatory profile created.' });
    await loadData();
  };

  const handleCreateRule = async () => {
    if (!canManage) return;
    const { error } = await supabase.from('import_regulatory_rules').insert({
      inheritance_layer: newRule.inheritance_layer,
      profile_id: newRule.profile_id || null,
      origin_country: newRule.origin_country.trim() || null,
      document_type: newRule.document_type,
      requirement_status: newRule.requirement_status,
      requirement_source: newRule.requirement_source,
      document_scope: newRule.document_scope,
      source_reference: newRule.source_reference.trim() || null,
      effective_from: newRule.effective_from,
      verification_status: 'draft' as RuleVerificationStatus,
      created_by: profile?.id || null,
    });
    if (error) {
      showToast({ type: 'error', title: 'Error', message: error.message });
      return;
    }
    showToast({ type: 'success', title: 'Saved', message: 'Draft requirement rule added.' });
    await loadData();
  };

  const handleApproveRule = async (rule: RuleRow) => {
    if (!canManage) return;
    const { error } = await supabase
      .from('import_regulatory_rules')
      .update({
        verification_status: 'approved',
        approved_by: profile?.id || null,
        approved_at: new Date().toISOString(),
      })
      .eq('id', rule.id);
    if (error) {
      showToast({ type: 'error', title: 'Approval Blocked', message: error.message });
      return;
    }
    showToast({ type: 'success', title: 'Approved', message: `Rule ${rule.document_type} activated.` });
    await loadData();
  };

  return (
    <Layout>
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-gray-200">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-5 h-5 text-blue-700" />
            <div>
              <h1 className="text-lg font-bold text-gray-900">Import Container Tracker</h1>

            </div>
          </div>
          <button
            type="button"
            onClick={() => { void loadData(); }}
            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs border border-gray-300 rounded-lg hover:bg-gray-50"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Refresh
          </button>
        </div>

        {schemaPending && (
          <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-900 flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <div>
              <strong>Import tracking database setup is incomplete.</strong> Contact your ERP administrator.
            </div>
          </div>
        )}

        <div className="flex items-center justify-between gap-2 border-b border-gray-200 overflow-x-auto">
          <div className="flex gap-1.5">
            {[
              { id: 'shipments', label: 'Containers', icon: Ship },
              { id: 'gmail', label: 'Gmail Sync', icon: Mail },
            ].filter(({ id }) => id === 'shipments' || (id === 'gmail' && canManageShipments)).map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => setTab(id as typeof tab)}
                className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium border-b-2 transition ${
                  tab === id
                    ? 'border-blue-600 text-blue-700'
                    : 'border-transparent text-gray-600 hover:text-gray-900'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                {label}
              </button>
            ))}
          </div>
          {canManage && (
            <div className="flex items-center gap-1 shrink-0 pb-1">
              {[
                { id: 'profiles', label: `Profiles (${profiles.length})`, icon: ShieldCheck },
                { id: 'rules', label: `Rules (${rules.length})`, icon: Layers },
                { id: 'knowledge', label: `Knowledge (${knowledge.length})`, icon: BookOpen },
              ].map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setTab(id as typeof tab)}
                  className={`inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded-md border transition ${
                    tab === id
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-gray-500 border-gray-200 hover:text-gray-900 hover:bg-gray-50'
                  }`}
                >
                  <Icon className="w-3 h-3" />
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>

        {loading ? (
          <div className="py-12 text-center text-xs text-gray-500">Loading import tracker…</div>
        ) : tab === 'gmail' ? (
          <ImportGmailDiscoveryPanel canManage={canManageShipments} />
        ) : tab === 'ski' ? (
          <ImportSkiWorkspacePanel canManageSki={canManageSki} />
        ) : tab === 'shipments' ? (
          <ImportShipmentsPanel
            canManageShipments={canManageShipments}
            profiles={profiles}
            rules={rules}
          />
        ) : tab === 'profiles' ? (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
            <div className="lg:col-span-2 bg-white border border-gray-200 rounded-lg p-3 space-y-3">
              {canManage && !schemaPending && (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 p-2.5 bg-slate-50 border border-slate-200 rounded-lg text-xs">
                  <select
                    value={newProfile.product_id}
                    onChange={(e) => setNewProfile({ ...newProfile, product_id: e.target.value, product_source_id: '' })}
                    className="px-2 py-1.5 border rounded bg-white"
                  >
                    <option value="">Select Product…</option>
                    {products.map((p) => (
                      <option key={p.id} value={p.id}>{p.product_name}</option>
                    ))}
                  </select>
                  <select
                    value={newProfile.product_source_id}
                    onChange={(e) => setNewProfile({ ...newProfile, product_source_id: e.target.value })}
                    className="px-2 py-1.5 border rounded bg-white"
                  >
                    <option value="">Manufacturer / Make…</option>
                    {productSources
                      .filter((s) => !newProfile.product_id || s.product_id === newProfile.product_id)
                      .map((s) => (
                        <option key={s.id} value={s.id}>{s.supplier_name || 'Unnamed'}{s.grade ? ` (${s.grade})` : ''}</option>
                      ))}
                  </select>
                  <input
                    value={newProfile.origin_country}
                    onChange={(e) => setNewProfile({ ...newProfile, origin_country: e.target.value })}
                    placeholder="Origin Country"
                    className="px-2 py-1.5 border rounded bg-white"
                  />
                  <button
                    type="button"
                    onClick={() => { void handleCreateProfile(); }}
                    className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 bg-blue-600 text-white rounded font-medium hover:bg-blue-700"
                  >
                    <Plus className="w-3.5 h-3.5" /> Add Profile
                  </button>
                </div>
              )}

              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-gray-50 border-b">
                    <tr>
                      <th className="px-2.5 py-2 text-left font-medium text-gray-600">Product</th>
                      <th className="px-2.5 py-2 text-left font-medium text-gray-600">Manufacturer / Make</th>
                      <th className="px-2.5 py-2 text-left font-medium text-gray-600">Origin</th>
                      <th className="px-2.5 py-2 text-left font-medium text-gray-600">Authority</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {profiles.map((p) => (
                      <tr
                        key={p.id}
                        onClick={() => setSelectedProfileId(p.id)}
                        className={`cursor-pointer hover:bg-blue-50/40 ${selectedProfileId === p.id ? 'bg-blue-50' : ''}`}
                      >
                        <td className="px-2.5 py-2 font-medium text-gray-900">{p.products?.product_name || p.product_id}</td>
                        <td className="px-2.5 py-2 text-gray-700">{p.product_sources?.supplier_name || p.manufacturer_name || '—'}</td>
                        <td className="px-2.5 py-2 text-gray-600">{p.origin_country}</td>
                        <td className="px-2.5 py-2 text-gray-600">{p.regulatory_authority}</td>
                      </tr>
                    ))}
                    {profiles.length === 0 && (
                      <tr>
                        <td colSpan={4} className="px-3 py-8 text-center text-gray-400">
                          No regulatory profiles configured yet.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="bg-white border border-gray-200 rounded-lg p-3 space-y-2">
              <h2 className="text-xs font-bold text-gray-900">Resolved Effective Requirements</h2>
              {selectedProfile ? (
                <div className="space-y-1.5 text-xs">
                  <div className="text-[11px] text-gray-500">
                    {selectedProfile.products?.product_name} · {selectedProfile.product_sources?.supplier_name || selectedProfile.manufacturer_name || 'Any make'} ({selectedProfile.origin_country})
                  </div>
                  {resolvedRequirements.length === 0 ? (
                    <p className="text-gray-400 py-4 text-center">No approved effective rules match this profile.</p>
                  ) : (
                    resolvedRequirements.map((req) => (
                      <div
                        key={req.document_type}
                        className={`p-2 rounded border ${req.has_conflict ? 'bg-red-50 border-red-200' : 'bg-slate-50 border-slate-200'}`}
                      >
                        <div className="flex items-center justify-between font-medium">
                          <span>{req.document_type}</span>
                          <span className="uppercase text-[10px] px-1.5 py-0.5 rounded bg-white border">{req.effective_status}</span>
                        </div>
                        <div className="text-[10px] text-gray-600 mt-0.5">
                          Layer: <strong>{req.inherited_from}</strong> · Source: {req.source_label}
                        </div>
                        {req.has_conflict && (
                          <div className="text-[10px] text-red-700 mt-0.5 font-medium">{req.conflict_reason}</div>
                        )}
                      </div>
                    ))
                  )}
                </div>
              ) : (
                <p className="text-xs text-gray-400 py-6 text-center">Select a regulatory profile to preview inherited requirements.</p>
              )}
            </div>
          </div>
        ) : tab === 'rules' ? (
          <div className="bg-white border border-gray-200 rounded-lg p-3 space-y-3">
            {canManage && !schemaPending && (
              <div className="grid grid-cols-2 sm:grid-cols-6 gap-2 p-2.5 bg-slate-50 border border-slate-200 rounded-lg text-xs">
                <select value={newRule.inheritance_layer} onChange={(e) => setNewRule({ ...newRule, inheritance_layer: e.target.value as InheritanceLayer })} className="px-2 py-1.5 border rounded bg-white">
                  <option value="general">General</option>
                  <option value="category">Category</option>
                  <option value="origin">Origin</option>
                  <option value="product">Product</option>
                  <option value="manufacturer_site">Manufacturer Site</option>
                  <option value="shipment_override">Shipment Override</option>
                </select>
                <select value={newRule.document_type} onChange={(e) => setNewRule({ ...newRule, document_type: e.target.value })} className="px-2 py-1.5 border rounded bg-white">
                  {DOC_TYPES.map((dt) => <option key={dt} value={dt}>{dt}</option>)}
                </select>
                <select value={newRule.requirement_status} onChange={(e) => setNewRule({ ...newRule, requirement_status: e.target.value as RequirementStatus })} className="px-2 py-1.5 border rounded bg-white">
                  <option value="required">Required</option>
                  <option value="conditional">Conditional</option>
                  <option value="alternative">Alternative</option>
                  <option value="optional">Optional</option>
                  <option value="not_applicable">Not Applicable</option>
                </select>
                <select value={newRule.requirement_source} onChange={(e) => setNewRule({ ...newRule, requirement_source: e.target.value as RequirementSource })} className="px-2 py-1.5 border rounded bg-white">
                  <option value="bpom_regulation">BPOM Regulation</option>
                  <option value="customs_regulation">Customs Regulation</option>
                  <option value="quarantine_requirement">Quarantine Requirement</option>
                  <option value="bpom_query">BPOM Query</option>
                  <option value="broker_request">Broker Request</option>
                  <option value="internal_sop">Internal SOP</option>
                  <option value="customer_qualification">Customer Qualification</option>
                </select>
                <input value={newRule.source_reference} onChange={(e) => setNewRule({ ...newRule, source_reference: e.target.value })} placeholder="Source Reference" className="px-2 py-1.5 border rounded bg-white" />
                <button type="button" onClick={() => { void handleCreateRule(); }} className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 bg-blue-600 text-white rounded font-medium hover:bg-blue-700">
                  <Plus className="w-3.5 h-3.5" /> Add Draft Rule
                </button>
              </div>
            )}
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-gray-50 border-b">
                  <tr>
                    <th className="px-2.5 py-2 text-left">Layer</th>
                    <th className="px-2.5 py-2 text-left">Document</th>
                    <th className="px-2.5 py-2 text-left">Status</th>
                    <th className="px-2.5 py-2 text-left">Source</th>
                    <th className="px-2.5 py-2 text-left">Verification</th>
                    <th className="px-2.5 py-2 text-left">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {rules.map((r) => (
                    <tr key={r.id}>
                      <td className="px-2.5 py-2 font-medium">{r.inheritance_layer}</td>
                      <td className="px-2.5 py-2">{r.document_type}</td>
                      <td className="px-2.5 py-2 uppercase text-[10px]">{r.requirement_status}</td>
                      <td className="px-2.5 py-2">{r.requirement_source}{r.source_reference ? ` (${r.source_reference})` : ''}</td>
                      <td className="px-2.5 py-2">{r.verification_status}</td>
                      <td className="px-2.5 py-2">
                        {canManage && r.verification_status !== 'approved' && (
                          <button type="button" onClick={() => { void handleApproveRule(r); }} className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-600 text-white text-[11px] hover:bg-emerald-700">
                            <CheckCircle2 className="w-3 h-3" /> Approve
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                  {rules.length === 0 && (
                    <tr><td colSpan={6} className="px-3 py-8 text-center text-gray-400">No regulatory rules configured yet.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <div className="bg-white border border-gray-200 rounded-lg p-3 overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-gray-50 border-b">
                <tr>
                  <th className="px-2.5 py-2 text-left">Title</th>
                  <th className="px-2.5 py-2 text-left">Type</th>
                  <th className="px-2.5 py-2 text-left">Document</th>
                  <th className="px-2.5 py-2 text-left">Scope</th>
                  <th className="px-2.5 py-2 text-left">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {knowledge.map((k) => (
                  <tr key={k.id}>
                    <td className="px-2.5 py-2 font-medium text-gray-900">{k.title}</td>
                    <td className="px-2.5 py-2">{k.knowledge_type}</td>
                    <td className="px-2.5 py-2">{k.document_type || '—'}</td>
                    <td className="px-2.5 py-2">{k.is_exception_only ? 'Exception Only' : 'General'}</td>
                    <td className="px-2.5 py-2">{k.review_status}</td>
                  </tr>
                ))}
                {knowledge.length === 0 && (
                  <tr><td colSpan={5} className="px-3 py-8 text-center text-gray-400">No staged regulatory knowledge entries yet.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Layout>
  );
}
