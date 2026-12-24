import { useEffect, useMemo, useState } from 'react';
import { X, Plus, Trash2, Mail, Package } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { showToast } from '../ToastNotification';
import {
  SHIPMENT_LEVEL_CHECKLIST,
  PRODUCT_LEVEL_CHECKLIST,
  type ApprovalWorkflowMode,
} from '../../utils/importDocumentChecklist';

interface ProductOption {
  id: string;
  product_name: string;
  product_code: string;
}

interface SourceOption {
  id: string;
  product_id: string;
  supplier_name: string | null;
  grade: string | null;
}

interface PoOption {
  id: string;
  po_number: string;
}

interface DraftLine {
  product_id: string;
  product_source_id: string;
  shipped_qty: string;
  uom: string;
  purchase_order_id: string;
}

interface SelectedReq {
  document_type: string;
  document_scope: 'shipment' | 'product';
  approval_workflow: ApprovalWorkflowMode;
  original_required: boolean;
  checked: boolean;
}

export function NewPlannedContainerModal({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (shipmentId: string) => void;
}) {
  const [shipmentNumber, setShipmentNumber] = useState('');
  const [originCountry, setOriginCountry] = useState('India');
  const [portOfDischarge, setPortOfDischarge] = useState('Tanjung Priok, Jakarta');
  const [etd, setEtd] = useState('');
  const [eta, setEta] = useState('');
  const [notes, setNotes] = useState('');
  const [participants, setParticipants] = useState('');

  const [products, setProducts] = useState<ProductOption[]>([]);
  const [sources, setSources] = useState<SourceOption[]>([]);
  const [poOptions, setPoOptions] = useState<PoOption[]>([]);
  const [selectedPoId, setSelectedPoId] = useState('');

  const [lines, setLines] = useState<DraftLine[]>([
    { product_id: '', product_source_id: '', shipped_qty: '', uom: 'kg', purchase_order_id: '' },
  ]);

  const [reqSelections, setReqSelections] = useState<SelectedReq[]>(() => [
    ...SHIPMENT_LEVEL_CHECKLIST.map((d) => ({
      document_type: d.docType,
      document_scope: 'shipment' as const,
      approval_workflow: d.defaultWorkflow,
      original_required: d.key === 'FORM_A1' || d.key === 'BL',
      checked: d.requiredByDefault,
    })),
    ...PRODUCT_LEVEL_CHECKLIST.slice(0, 5).map((d) => ({
      document_type: d.docType,
      document_scope: 'product' as const,
      approval_workflow: d.defaultWorkflow,
      original_required: false,
      checked: d.requiredByDefault,
    })),
  ]);

  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    let active = true;
    void (async () => {
      const [pRes, sRes, poRes] = await Promise.all([
        supabase.from('products').select('id, product_name, product_code').order('product_name'),
        supabase.from('product_sources').select('id, product_id, supplier_name, grade').order('supplier_name'),
        supabase.from('purchase_orders').select('id, po_number').order('created_at', { ascending: false }).limit(50),
      ]);
      if (!active) return;
      setProducts((pRes.data || []) as ProductOption[]);
      setSources((sRes.data || []) as SourceOption[]);
      setPoOptions((poRes.data || []) as PoOption[]);
    })();
    return () => {
      active = false;
    };
  }, [open]);

  const handleImportFromPo = async () => {
    if (!selectedPoId) return;
    const { data, error } = await supabase
      .from('purchase_order_items')
      .select('id, product_id, quantity')
      .eq('purchase_order_id', selectedPoId);
    if (error || !data || data.length === 0) {
      showToast({ type: 'info', title: 'No items found', message: error?.message || 'Selected PO has no product lines.' });
      return;
    }
    const imported: DraftLine[] = (data as Array<{ id: string; product_id: string | null; quantity: number | null }>)
      .filter((x) => x.product_id)
      .map((x) => ({
        product_id: String(x.product_id),
        product_source_id: '',
        shipped_qty: x.quantity ? String(x.quantity) : '',
        uom: 'kg',
        purchase_order_id: selectedPoId,
      }));
    if (imported.length > 0) {
      setLines((prev) => {
        const cleaned = prev.filter((l) => l.product_id);
        return [...cleaned, ...imported];
      });
      showToast({ type: 'success', title: 'Imported from PO', message: `Added ${imported.length} product line(s).` });
    }
  };

  const validLines = useMemo(() => lines.filter((l) => l.product_id), [lines]);

  const handleSave = async () => {
    if (!shipmentNumber.trim()) {
      showToast({ type: 'error', title: 'Required', message: 'Enter a container / shipment name.' });
      return;
    }
    setSaving(true);
    try {
      const itemsPayload = validLines.map((l) => ({
        product_id: l.product_id,
        product_source_id: l.product_source_id || null,
        shipped_qty: l.shipped_qty ? Number(l.shipped_qty) : null,
        uom: l.uom.trim() || 'kg',
        purchase_order_id: l.purchase_order_id || null,
      }));

      const reqPayload: Array<Record<string, unknown>> = [];
      for (const r of reqSelections) {
        if (!r.checked) continue;
        if (r.document_scope === 'shipment') {
          reqPayload.push({
            document_type: r.document_type,
            document_scope: 'shipment',
            approval_workflow: r.approval_workflow,
            original_required: r.original_required,
          });
        } else {
          if (validLines.length === 0) {
            reqPayload.push({
              document_type: r.document_type,
              document_scope: 'shipment',
              approval_workflow: r.approval_workflow,
              original_required: r.original_required,
            });
          } else {
            validLines.forEach((_, idx) => {
              reqPayload.push({
                document_type: r.document_type,
                document_scope: 'product',
                approval_workflow: r.approval_workflow,
                original_required: r.original_required,
                shipment_item_index: idx + 1,
              });
            });
          }
        }
      }

      const fullNotes = [notes.trim(), participants.trim() ? `Participants: ${participants.trim()}` : '']
        .filter(Boolean)
        .join('\n');

      const { data, error } = await supabase.rpc('create_planned_import_container', {
        p_shipment_number: shipmentNumber.trim(),
        p_origin_country: originCountry.trim() || 'India',
        p_port_of_discharge: portOfDischarge.trim() || 'Tanjung Priok, Jakarta',
        p_etd: etd || null,
        p_eta: eta || null,
        p_notes: fullNotes || null,
        p_items: itemsPayload,
        p_requirements: reqPayload,
      });

      if (error) throw error;
      showToast({
        type: 'success',
        title: 'Container created',
        message: `${shipmentNumber.trim()} created with ${data?.requirements_created ?? 0} real document requirement(s).`,
      });
      setShipmentNumber('');
      setNotes('');
      setParticipants('');
      setEtd('');
      setEta('');
      setLines([{ product_id: '', product_source_id: '', shipped_qty: '', uom: 'kg', purchase_order_id: '' }]);
      onCreated(String(data?.shipment_id || ''));
      onClose();
    } catch (e) {
      showToast({ type: 'error', title: 'Create failed', message: e instanceof Error ? e.message : String(e) });
    } finally {
      setSaving(false);
    }
  };

  const handleCopyRequestDraft = async () => {
    const productText = validLines
      .map((l) => {
        const p = products.find((x) => x.id === l.product_id)?.product_name || 'Product';
        const s = sources.find((x) => x.id === l.product_source_id);
        return `- ${p}${s?.supplier_name ? ` (${s.supplier_name})` : ''}${l.shipped_qty ? ` — ${l.shipped_qty} ${l.uom}` : ''}`;
      })
      .join('\n');
    const docsText = reqSelections.filter((r) => r.checked).map((r) => `- ${r.document_type}`).join('\n');
    const draft = [
      `Subject: Document Request — ${shipmentNumber.trim() || 'New Planned Container'}`,
      '',
      'Dear Team,',
      '',
      'Please share the following documents for our upcoming shipment:',
      productText || '- (Add products)',
      '',
      'Required documents:',
      docsText || '- (None selected)',
      '',
      'Note: Please reply on this thread via kunal@avira.co.id.',
    ].join('\n');
    await navigator.clipboard.writeText(draft).catch(() => {});
    showToast({ type: 'success', title: 'Draft copied', message: 'Consolidated document request copied (outbound send stays disabled).' });
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
      <div className="bg-white rounded-xl border border-gray-200 shadow-xl w-full max-w-3xl max-h-[90vh] flex flex-col overflow-hidden text-xs">
        <div className="px-4 py-3 border-b border-gray-200 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Package className="w-4 h-4 text-blue-600" />
            <h3 className="text-sm font-semibold text-gray-900">New Planned Container</h3>
          </div>
          <button type="button" onClick={onClose} className="text-gray-400 hover:text-gray-700">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <label className="space-y-1 sm:col-span-2">
              <span className="text-[11px] font-medium text-gray-600">Container / Shipment name *</span>
              <input
                value={shipmentNumber}
                onChange={(e) => setShipmentNumber(e.target.value)}
                placeholder="e.g. SHP-27-UNIVERSAL-2"
                className="w-full px-2.5 py-1.5 border border-gray-200 rounded-md"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-gray-600">Origin country</span>
              <input
                value={originCountry}
                onChange={(e) => setOriginCountry(e.target.value)}
                className="w-full px-2.5 py-1.5 border border-gray-200 rounded-md"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-gray-600">Destination port</span>
              <input
                value={portOfDischarge}
                onChange={(e) => setPortOfDischarge(e.target.value)}
                className="w-full px-2.5 py-1.5 border border-gray-200 rounded-md"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-gray-600">Expected ETD</span>
              <input type="date" value={etd} onChange={(e) => setEtd(e.target.value)} className="w-full px-2.5 py-1.5 border border-gray-200 rounded-md" />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-gray-600">Expected ETA</span>
              <input type="date" value={eta} onChange={(e) => setEta(e.target.value)} className="w-full px-2.5 py-1.5 border border-gray-200 rounded-md" />
            </label>
          </div>

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-gray-700 uppercase tracking-wide">Products & Manufacturers</span>
              <div className="flex items-center gap-1.5">
                <select
                  value={selectedPoId}
                  onChange={(e) => setSelectedPoId(e.target.value)}
                  className="px-2 py-1 border border-gray-200 rounded text-[11px]"
                >
                  <option value="">Import from PO…</option>
                  {poOptions.map((po) => (
                    <option key={po.id} value={po.id}>{po.po_number}</option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={!selectedPoId}
                  onClick={() => void handleImportFromPo()}
                  className="px-2 py-1 border border-gray-200 rounded text-[11px] hover:bg-gray-50 disabled:opacity-40"
                >
                  Pull
                </button>
                <button
                  type="button"
                  onClick={() => setLines((prev) => [...prev, { product_id: '', product_source_id: '', shipped_qty: '', uom: 'kg', purchase_order_id: '' }])}
                  className="inline-flex items-center gap-1 px-2 py-1 border border-blue-200 bg-blue-50 text-blue-700 rounded text-[11px] font-medium"
                >
                  <Plus className="w-3 h-3" /> Add row
                </button>
              </div>
            </div>

            <div className="space-y-1.5">
              {lines.map((line, idx) => {
                const matchingSources = sources.filter((s) => !line.product_id || s.product_id === line.product_id);
                return (
                  <div key={idx} className="grid grid-cols-12 gap-1.5 items-center bg-gray-50 p-1.5 rounded-md border border-gray-200">
                    <select
                      value={line.product_id}
                      onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, product_id: e.target.value, product_source_id: '' } : x)))}
                      className="col-span-4 px-2 py-1 border border-gray-200 rounded bg-white"
                    >
                      <option value="">Product…</option>
                      {products.map((p) => (
                        <option key={p.id} value={p.id}>{p.product_name}</option>
                      ))}
                    </select>
                    <select
                      value={line.product_source_id}
                      onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, product_source_id: e.target.value } : x)))}
                      className="col-span-4 px-2 py-1 border border-gray-200 rounded bg-white"
                    >
                      <option value="">Manufacturer / Make…</option>
                      {matchingSources.map((s) => (
                        <option key={s.id} value={s.id}>{s.supplier_name || 'Unnamed'}{s.grade ? ` · ${s.grade}` : ''}</option>
                      ))}
                    </select>
                    <input
                      type="number"
                      placeholder="Qty"
                      value={line.shipped_qty}
                      onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, shipped_qty: e.target.value } : x)))}
                      className="col-span-2 px-2 py-1 border border-gray-200 rounded bg-white"
                    />
                    <input
                      value={line.uom}
                      onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, uom: e.target.value } : x)))}
                      className="col-span-1 px-1.5 py-1 border border-gray-200 rounded bg-white text-center"
                    />
                    <button
                      type="button"
                      onClick={() => setLines((prev) => (prev.length > 1 ? prev.filter((_, i) => i !== idx) : prev))}
                      className="col-span-1 flex justify-center text-gray-400 hover:text-red-600"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="space-y-2">
            <span className="text-[11px] font-semibold text-gray-700 uppercase tracking-wide">Initial Document Checklist (real DB requirements)</span>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
              {reqSelections.map((r, idx) => (
                <div key={`${r.document_scope}-${r.document_type}`} className="flex items-center justify-between gap-2 px-2.5 py-1.5 border border-gray-200 rounded-md bg-white">
                  <label className="flex items-center gap-2 min-w-0 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={r.checked}
                      onChange={(e) => setReqSelections((prev) => prev.map((x, i) => (i === idx ? { ...x, checked: e.target.checked } : x)))}
                    />
                    <span className="truncate font-medium text-gray-800">{r.document_type}</span>
                    <span className="text-[10px] text-gray-400 shrink-0">{r.document_scope}</span>
                  </label>
                  <select
                    value={r.approval_workflow}
                    onChange={(e) => setReqSelections((prev) => prev.map((x, i) => (i === idx ? { ...x, approval_workflow: e.target.value as ApprovalWorkflowMode } : x)))}
                    className="text-[10px] px-1.5 py-0.5 border border-gray-200 rounded bg-gray-50"
                  >
                    <option value="standard">Standard</option>
                    <option value="draft_controlled">Draft → Final</option>
                  </select>
                </div>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-gray-600">India participants (emails / names)</span>
              <input
                value={participants}
                onChange={(e) => setParticipants(e.target.value)}
                placeholder="e.g. Arbind, Hira"
                className="w-full px-2.5 py-1.5 border border-gray-200 rounded-md"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-gray-600">Notes</span>
              <input
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Booking notes, carting details..."
                className="w-full px-2.5 py-1.5 border border-gray-200 rounded-md"
              />
            </label>
          </div>
        </div>

        <div className="px-4 py-3 border-t border-gray-200 bg-gray-50 flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => void handleCopyRequestDraft()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-gray-200 bg-white rounded-lg text-gray-700 hover:bg-gray-100"
          >
            <Mail className="w-3.5 h-3.5" /> Request Documents Draft
          </button>
          <div className="flex items-center gap-2">
            <button type="button" onClick={onClose} className="px-3 py-1.5 border border-gray-200 bg-white rounded-lg">Cancel</button>
            <button
              type="button"
              disabled={saving || !shipmentNumber.trim()}
              onClick={() => void handleSave()}
              className="px-4 py-1.5 bg-blue-600 text-white rounded-lg font-medium hover:bg-blue-700 disabled:opacity-50"
            >
              {saving ? 'Creating…' : 'Create Container'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
