import { useEffect, useMemo, useState } from 'react';
import { X, Plus, Trash2, Package, Upload, FileText, AlertTriangle, CheckCircle2 } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { showToast } from '../ToastNotification';
import {
  SHIPMENT_LEVEL_CHECKLIST,
  PRODUCT_LEVEL_CHECKLIST,
  type ApprovalWorkflowMode,
} from '../../utils/importDocumentChecklist';
import { buildConsolidatedImportChecklist, resolveOriginDocument } from '../../utils/importRegulatoryRules';
import {
  extractInvoiceLinesFromFile,
  type ExtractedInvoiceLine,
} from '../../utils/importInvoiceExtractor';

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

interface PiOption {
  id: string;
  invoice_number: string;
  invoice_date: string | null;
}

interface DraftLine {
  product_id: string;
  product_source_id: string;
  shipped_qty: string;
  uom: string;
  purchase_order_id: string;
  purchase_order_item_id: string;
  purchase_invoice_id: string;
  purchase_invoice_item_id: string;
  notes: string;
}

interface SelectedReq {
  document_type: string;
  document_scope: 'shipment' | 'product';
  approval_workflow: ApprovalWorkflowMode;
  original_required: boolean;
  checked: boolean;
}

type EntryMode = 'po' | 'pi' | 'invoice_upload' | 'manual';

const EMPTY_LINE: DraftLine = {
  product_id: '',
  product_source_id: '',
  shipped_qty: '',
  uom: '',
  purchase_order_id: '',
  purchase_order_item_id: '',
  purchase_invoice_id: '',
  purchase_invoice_item_id: '',
  notes: '',
};

export function NewPlannedContainerModal({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (shipmentId: string) => void;
}) {
  const [entryMode, setEntryMode] = useState<EntryMode>('po');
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
  const [piOptions, setPiOptions] = useState<PiOption[]>([]);
  const [selectedPoId, setSelectedPoId] = useState('');
  const [selectedPiId, setSelectedPiId] = useState('');

  const [lines, setLines] = useState<DraftLine[]>([{ ...EMPTY_LINE }]);

  // Upload invoice / PFI extraction state
  const [extracting, setExtracting] = useState(false);
  const [uploadedDocId, setUploadedDocId] = useState<string | null>(null);
  const [uploadedDocVerId, setUploadedDocVerId] = useState<string | null>(null);
  const [uploadedFileName, setUploadedFileName] = useState<string | null>(null);
  const [extractedMeta, setExtractedMeta] = useState<{ method: string; pages: number; invoiceRef: string | null } | null>(null);
  const [extractedRows, setExtractedRows] = useState<ExtractedInvoiceLine[]>([]);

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

  // Keep editable checklist origin certificate strictly aligned with selected origin country
  useEffect(() => {
    const resolved = resolveOriginDocument(originCountry);
    setReqSelections((prev) => {
      const originTypes = new Set(['FORM A1', 'FORM E', 'COO']);
      const hasOrigin = prev.some((r) => originTypes.has(r.document_type.toUpperCase()));
      if (!hasOrigin) {
        return [
          ...prev,
          {
            document_type: resolved.document_type,
            document_scope: 'shipment',
            approval_workflow: 'draft_controlled',
            original_required: resolved.document_type === 'FORM A1' || resolved.document_type === 'FORM E',
            checked: true,
          },
        ];
      }
      return prev.map((r) => {
        if (!originTypes.has(r.document_type.toUpperCase())) return r;
        return {
          ...r,
          document_type: resolved.document_type,
          original_required: resolved.document_type === 'FORM A1' || resolved.document_type === 'FORM E',
        };
      });
    });
  }, [originCountry]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    void (async () => {
      const [pRes, sRes, poRes, piRes] = await Promise.all([
        supabase.from('products').select('id, product_name, product_code').order('product_name'),
        supabase.from('product_sources').select('id, product_id, supplier_name, grade').order('supplier_name'),
        supabase.from('purchase_orders').select('id, po_number').order('created_at', { ascending: false }).limit(50),
        supabase.from('purchase_invoices').select('id, invoice_number, invoice_date').order('invoice_date', { ascending: false }).limit(50),
      ]);
      if (!active) return;
      setProducts((pRes.data || []) as ProductOption[]);
      setSources((sRes.data || []) as SourceOption[]);
      setPoOptions((poRes.data || []) as PoOption[]);
      setPiOptions((piRes.data || []) as PiOption[]);
    })();
    return () => {
      active = false;
    };
  }, [open]);

  // 1. FIXED PO Import: uses po_id (not purchase_order_id), reads actual quantity, unit, make_id & PO item ID
  const handleImportFromPo = async () => {
    if (!selectedPoId) return;
    const { data, error } = await supabase
      .from('purchase_order_items')
      .select('id, po_id, product_id, quantity, unit, make_id, description')
      .eq('po_id', selectedPoId)
      .order('line_number', { ascending: true });
    if (error) {
      showToast({ type: 'error', title: 'PO import failed', message: error.message });
      return;
    }
    const productRows = ((data || []) as Array<{
      id: string;
      po_id: string;
      product_id: string | null;
      quantity: number | null;
      unit: string | null;
      make_id: string | null;
      description: string | null;
    }>).filter((x) => Boolean(x.product_id));

    if (productRows.length === 0) {
      showToast({ type: 'info', title: 'No product lines', message: 'Selected PO has no product items.' });
      return;
    }

    const imported: DraftLine[] = productRows.map((x) => ({
      product_id: String(x.product_id),
      product_source_id: x.make_id ? String(x.make_id) : '',
      shipped_qty: x.quantity != null ? String(x.quantity) : '',
      uom: x.unit ? String(x.unit) : '',
      purchase_order_id: x.po_id,
      purchase_order_item_id: x.id,
      purchase_invoice_id: '',
      purchase_invoice_item_id: '',
      notes: '',
    }));

    setLines((prev) => [...prev.filter((l) => l.product_id), ...imported]);
    showToast({ type: 'success', title: 'Imported from PO', message: `Added ${imported.length} product line(s) with exact qty, unit, make & PO item link.` });
  };

  // 2. PI Import: reads purchase_invoice_items (excludes non-product lines), preserves original PI linkage
  const handleImportFromPi = async () => {
    if (!selectedPiId) return;
    const { data, error } = await supabase
      .from('purchase_invoice_items')
      .select('id, purchase_invoice_id, product_id, quantity, unit, receiving_make_id, purchase_order_item_id, item_type, receiving_batch_number')
      .eq('purchase_invoice_id', selectedPiId);
    if (error) {
      showToast({ type: 'error', title: 'PI import failed', message: error.message });
      return;
    }
    const productRows = ((data || []) as Array<{
      id: string;
      purchase_invoice_id: string;
      product_id: string | null;
      quantity: number | null;
      unit: string | null;
      receiving_make_id: string | null;
      purchase_order_item_id: string | null;
      item_type: string | null;
      receiving_batch_number: string | null;
    }>).filter((x) => {
      if (!x.product_id) return false;
      const t = (x.item_type || 'inventory').toLowerCase();
      return t === 'inventory' || t === 'product';
    });

    if (productRows.length === 0) {
      showToast({ type: 'info', title: 'No product lines', message: 'Selected PI has no product/inventory items.' });
      return;
    }

    const piMeta = piOptions.find((p) => p.id === selectedPiId);
    const imported: DraftLine[] = productRows.map((x) => ({
      product_id: String(x.product_id),
      product_source_id: x.receiving_make_id ? String(x.receiving_make_id) : '',
      shipped_qty: x.quantity != null ? String(x.quantity) : '',
      uom: x.unit ? String(x.unit) : '',
      purchase_order_id: '',
      purchase_order_item_id: x.purchase_order_item_id ? String(x.purchase_order_item_id) : '',
      purchase_invoice_id: x.purchase_invoice_id,
      purchase_invoice_item_id: x.id,
      notes: [
        piMeta?.invoice_number ? `PI: ${piMeta.invoice_number}` : '',
        x.receiving_batch_number ? `Batch: ${x.receiving_batch_number}` : '',
      ].filter(Boolean).join(' · '),
    }));

    setLines((prev) => [...prev.filter((l) => l.product_id), ...imported]);
    showToast({ type: 'success', title: 'Imported from PI', message: `Added ${imported.length} product line(s) with original PI linkage preserved.` });
  };

  // 3. Upload Invoice / PFI -> Universal Document Bank + real extraction via documentContentExtractor.ts
  const handleUploadInvoiceFile = async (file: File) => {
    setExtracting(true);
    try {
      const safeName = file.name.replace(/[^A-Za-z0-9._-]/g, '_');
      const storagePath = `import-control/pfi-uploads/${Date.now()}-${safeName}`;
      const { error: upErr } = await supabase.storage.from('documents').upload(storagePath, file, {
        contentType: file.type || 'application/pdf',
        upsert: false,
      });
      if (upErr) throw upErr;

      // Preserve uploaded source document in Universal Document Bank (never creates duplicate PI or stock!)
      const { data: dRow, error: dErr } = await supabase
        .from('universal_documents')
        .insert({
          title: file.name,
          document_type: 'COMMERCIAL INVOICE',
          lifecycle_status: 'TEMP',
          source_module: 'import_control',
        })
        .select('id')
        .single();
      if (dErr || !dRow) throw dErr || new Error('Document Bank save failed');

      const { data: vRow, error: vErr } = await supabase
        .from('universal_document_versions')
        .insert({
          document_id: dRow.id,
          version_number: 1,
          storage_bucket: 'documents',
          storage_path: storagePath,
          original_file_name: file.name,
          file_size: file.size,
          mime_type: file.type || 'application/pdf',
          is_current: true,
        })
        .select('id')
        .single();
      if (vErr || !vRow) throw vErr || new Error('Document version save failed');

      await supabase.from('universal_documents').update({ current_version_id: vRow.id }).eq('id', dRow.id);
      setUploadedDocId(dRow.id);
      setUploadedDocVerId(vRow.id);
      setUploadedFileName(file.name);

      // Extract line items using documentContentExtractor.ts
      const summary = await extractInvoiceLinesFromFile({ file, products, sources });
      setExtractedMeta({
        method: summary.extractionMethod,
        pages: summary.pageCount,
        invoiceRef: summary.invoiceRef,
      });
      setExtractedRows(summary.lines);
      if (summary.ocrRequired && summary.lines.length === 0) {
        showToast({ type: 'info', title: 'Scanned PDF stored', message: 'Text extraction needs OCR review — add/confirm rows manually.' });
      } else {
        showToast({ type: 'success', title: 'Invoice extracted', message: `Found ${summary.lines.length} candidate row(s). Review & confirm matches before adding.` });
      }
    } catch (e) {
      showToast({ type: 'error', title: 'Upload / extract failed', message: e instanceof Error ? e.message : String(e) });
    } finally {
      setExtracting(false);
    }
  };

  const handleConfirmExtractedRows = () => {
    const confirmed = extractedRows.filter((r) => r.confirmed && r.matchedProductId);
    if (confirmed.length === 0) {
      showToast({ type: 'info', title: 'Nothing confirmed', message: 'Match a product from master and tick Confirm on at least one row.' });
      return;
    }
    const newLines: DraftLine[] = confirmed.map((r) => ({
      product_id: r.matchedProductId,
      product_source_id: r.matchedProductSourceId,
      shipped_qty: r.quantity,
      uom: r.unit,
      purchase_order_id: '',
      purchase_order_item_id: '',
      purchase_invoice_id: '',
      purchase_invoice_item_id: '',
      notes: [
        r.invoiceRef ? `Ref: ${r.invoiceRef}` : '',
        r.batchNumber ? `Batch: ${r.batchNumber}` : '',
        r.grade ? `Grade: ${r.grade}` : '',
      ].filter(Boolean).join(' · '),
    }));
    setLines((prev) => [...prev.filter((l) => l.product_id), ...newLines]);
    showToast({ type: 'success', title: 'Rows added', message: `Added ${newLines.length} confirmed line(s) to planned container.` });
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
        uom: l.uom.trim() || null,
        purchase_order_id: l.purchase_order_id || null,
        purchase_order_item_id: l.purchase_order_item_id || null,
        purchase_invoice_id: l.purchase_invoice_id || null,
        purchase_invoice_item_id: l.purchase_invoice_item_id || null,
        notes: l.notes.trim() || null,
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
        } else if (validLines.length === 0) {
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
      const createdShipmentId = String(data?.shipment_id || '');

      // Link preserved uploaded Invoice/PFI source document to the newly created shipment
      if (createdShipmentId && uploadedDocId) {
        await supabase.from('universal_document_links').insert({
          document_id: uploadedDocId,
          document_version_id: uploadedDocVerId,
          entity_type: 'import_shipment',
          entity_id: createdShipmentId,
          is_primary: true,
        });
      }

      showToast({
        type: 'success',
        title: 'Container created',
        message: `${shipmentNumber.trim()} created with ${data?.items_created ?? 0} product(s) and ${data?.requirements_created ?? 0} requirement(s).`,
      });
      setShipmentNumber('');
      setNotes('');
      setParticipants('');
      setEtd('');
      setEta('');
      setLines([{ ...EMPTY_LINE }]);
      setUploadedDocId(null);
      setUploadedDocVerId(null);
      setUploadedFileName(null);
      setExtractedRows([]);
      setExtractedMeta(null);
      onCreated(createdShipmentId);
      onClose();
    } catch (e) {
      showToast({ type: 'error', title: 'Create failed', message: e instanceof Error ? e.message : String(e) });
    } finally {
      setSaving(false);
    }
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
      <div className="bg-white rounded-xl border border-gray-200 shadow-xl w-full max-w-4xl max-h-[92vh] flex flex-col overflow-hidden text-xs">
        <div className="px-4 py-3 border-b border-gray-200 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Package className="w-4 h-4 text-blue-600" />
            <h3 className="text-sm font-semibold text-gray-900">Create New Import</h3>
          </div>
          <button type="button" onClick={onClose} className="text-gray-400 hover:text-gray-700"><X className="w-4 h-4" /></button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {/* Basic Container Fields */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <label className="space-y-1 sm:col-span-2">
              <span className="text-[11px] font-medium text-gray-600">Container / Shipment name *</span>
              <input value={shipmentNumber} onChange={(e) => setShipmentNumber(e.target.value)} placeholder="e.g. SHP-27-UNIVERSAL-2" className="w-full px-2.5 py-1.5 border border-gray-200 rounded-md" />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-gray-600">Origin country</span>
              <input value={originCountry} onChange={(e) => setOriginCountry(e.target.value)} className="w-full px-2.5 py-1.5 border border-gray-200 rounded-md" />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-gray-600">Destination port</span>
              <input value={portOfDischarge} onChange={(e) => setPortOfDischarge(e.target.value)} className="w-full px-2.5 py-1.5 border border-gray-200 rounded-md" />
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

          {/* 4 Product Entry Methods */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-gray-700 uppercase tracking-wide">Add Products</span>
              <div className="inline-flex items-center gap-1 p-0.5 rounded-lg bg-gray-100 border border-gray-200">
                {([
                  ['po', 'Import from PO'],
                  ['pi', 'Import from PI'],
                  ['invoice_upload', 'Upload Invoice / PFI'],
                  ['manual', 'Manual entry'],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setEntryMode(key)}
                    className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition ${
                      entryMode === key ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-600 hover:text-gray-900'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {entryMode === 'po' && (
              <div className="flex items-center gap-2 p-2.5 rounded-lg bg-slate-50 border border-slate-200">
                <select value={selectedPoId} onChange={(e) => setSelectedPoId(e.target.value)} className="flex-1 px-2 py-1.5 border border-gray-200 rounded bg-white">
                  <option value="">Select Purchase Order…</option>
                  {poOptions.map((po) => <option key={po.id} value={po.id}>{po.po_number}</option>)}
                </select>
                <button type="button" disabled={!selectedPoId} onClick={() => void handleImportFromPo()} className="px-3 py-1.5 bg-blue-600 text-white rounded-md font-medium disabled:opacity-40">
                  Pull PO Items
                </button>
              </div>
            )}

            {entryMode === 'pi' && (
              <div className="flex items-center gap-2 p-2.5 rounded-lg bg-slate-50 border border-slate-200">
                <select value={selectedPiId} onChange={(e) => setSelectedPiId(e.target.value)} className="flex-1 px-2 py-1.5 border border-gray-200 rounded bg-white">
                  <option value="">Select Purchase Invoice…</option>
                  {piOptions.map((pi) => <option key={pi.id} value={pi.id}>{pi.invoice_number}{pi.invoice_date ? ` (${pi.invoice_date.slice(0, 10)})` : ''}</option>)}
                </select>
                <button type="button" disabled={!selectedPiId} onClick={() => void handleImportFromPi()} className="px-3 py-1.5 bg-blue-600 text-white rounded-md font-medium disabled:opacity-40">
                  Pull PI Items
                </button>
              </div>
            )}

            {entryMode === 'invoice_upload' && (
              <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-[11px] text-gray-600">
                    Saves original file to Universal Document Bank (no duplicate PI or stock created) and extracts candidate lines for confirmation.
                  </div>
                  <label className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-blue-600 text-white rounded-md font-medium cursor-pointer hover:bg-blue-700">
                    <Upload className="w-3.5 h-3.5" /> {extracting ? 'Extracting…' : 'Upload PDF / Image'}
                    <input
                      type="file"
                      accept=".pdf,.png,.jpg,.jpeg,.txt,.csv"
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) void handleUploadInvoiceFile(f);
                        e.target.value = '';
                      }}
                    />
                  </label>
                </div>

                {uploadedFileName && (
                  <div className="flex items-center gap-2 text-[11px] text-emerald-700">
                    <FileText className="w-3.5 h-3.5" />
                    <span className="font-medium">{uploadedFileName}</span>
                    {extractedMeta && (
                      <span className="text-gray-500">
                        · {extractedMeta.method} · {extractedMeta.pages}p{extractedMeta.invoiceRef ? ` · Ref: ${extractedMeta.invoiceRef}` : ''}
                      </span>
                    )}
                  </div>
                )}

                {extractedRows.length > 0 && (
                  <div className="space-y-2">
                    <div className="overflow-x-auto border border-gray-200 rounded bg-white">
                      <table className="w-full text-[11px]">
                        <thead className="bg-gray-50 border-b text-gray-500">
                          <tr>
                            <th className="px-2 py-1.5 text-center">Use</th>
                            <th className="px-2 py-1.5 text-left">Extracted text / Grade</th>
                            <th className="px-2 py-1.5 text-left">Match Product Master</th>
                            <th className="px-2 py-1.5 text-left">Qty / Unit</th>
                            <th className="px-2 py-1.5 text-left">Batch / Ref</th>
                            <th className="px-2 py-1.5 text-left">Match</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y">
                          {extractedRows.map((row, idx) => (
                            <tr key={row.id}>
                              <td className="px-2 py-1.5 text-center">
                                <input
                                  type="checkbox"
                                  checked={row.confirmed}
                                  disabled={!row.matchedProductId}
                                  onChange={(e) => setExtractedRows((prev) => prev.map((x, i) => (i === idx ? { ...x, confirmed: e.target.checked } : x)))}
                                />
                              </td>
                              <td className="px-2 py-1.5 max-w-[180px]">
                                <div className="font-medium text-gray-900 truncate" title={row.rawLine}>{row.productName || '(Select master)'}</div>
                                <div className="text-[10px] text-gray-400">{[row.manufacturerName, row.grade].filter(Boolean).join(' · ') || '—'}</div>
                              </td>
                              <td className="px-2 py-1.5">
                                <select
                                  value={row.matchedProductId}
                                  onChange={(e) => setExtractedRows((prev) => prev.map((x, i) => (i === idx ? { ...x, matchedProductId: e.target.value, confirmed: Boolean(e.target.value), matchConfidence: e.target.value ? 'exact' : 'none' } : x)))}
                                  className="px-1.5 py-1 border border-gray-200 rounded bg-white max-w-[170px]"
                                >
                                  <option value="">Select product…</option>
                                  {products.map((p) => <option key={p.id} value={p.id}>{p.product_name}</option>)}
                                </select>
                              </td>
                              <td className="px-2 py-1.5 whitespace-nowrap tabular-nums">{row.quantity || '—'} {row.unit}</td>
                              <td className="px-2 py-1.5 text-gray-600">{[row.batchNumber, row.invoiceRef].filter(Boolean).join(' · ') || '—'}</td>
                              <td className="px-2 py-1.5">
                                {row.matchConfidence === 'exact' ? (
                                  <span className="inline-flex items-center gap-0.5 text-emerald-700"><CheckCircle2 className="w-3 h-3" /> Exact</span>
                                ) : (
                                  <span className="inline-flex items-center gap-0.5 text-amber-700"><AlertTriangle className="w-3 h-3" /> Confirm</span>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <button
                      type="button"
                      onClick={handleConfirmExtractedRows}
                      className="px-3 py-1 bg-emerald-600 text-white rounded-md text-[11px] font-medium hover:bg-emerald-700"
                    >
                      Add Confirmed Rows to Container
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Active Product Lines Table */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] text-gray-500">Container product lines ({validLines.length})</span>
                <button
                  type="button"
                  onClick={() => setLines((prev) => [...prev, { ...EMPTY_LINE }])}
                  className="inline-flex items-center gap-1 px-2 py-1 border border-blue-200 bg-blue-50 text-blue-700 rounded text-[11px] font-medium"
                >
                  <Plus className="w-3 h-3" /> Add row
                </button>
              </div>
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
                      {products.map((p) => <option key={p.id} value={p.id}>{p.product_name}</option>)}
                    </select>
                    <select
                      value={line.product_source_id}
                      onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, product_source_id: e.target.value } : x)))}
                      className="col-span-4 px-2 py-1 border border-gray-200 rounded bg-white"
                    >
                      <option value="">Manufacturer / Make…</option>
                      {matchingSources.map((s) => <option key={s.id} value={s.id}>{s.supplier_name || 'Unnamed'}{s.grade ? ` · ${s.grade}` : ''}</option>)}
                    </select>
                    <input
                      type="number"
                      placeholder="Qty"
                      value={line.shipped_qty}
                      onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, shipped_qty: e.target.value } : x)))}
                      className="col-span-2 px-2 py-1 border border-gray-200 rounded bg-white"
                    />
                    <input
                      placeholder="Unit"
                      value={line.uom}
                      onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, uom: e.target.value } : x)))}
                      className="col-span-1 px-1.5 py-1 border border-gray-200 rounded bg-white text-center"
                    />
                    <button
                      type="button"
                      onClick={() => setLines((prev) => (prev.length > 1 ? prev.filter((_, i) => i !== idx) : [{ ...EMPTY_LINE }]))}
                      className="col-span-1 flex justify-center text-gray-400 hover:text-red-600"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Initial Checklist */}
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
              <input value={participants} onChange={(e) => setParticipants(e.target.value)} placeholder="e.g. Arbind, Hira" className="w-full px-2.5 py-1.5 border border-gray-200 rounded-md" />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-gray-600">Notes</span>
              <input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Booking notes, carting details..." className="w-full px-2.5 py-1.5 border border-gray-200 rounded-md" />
            </label>
          </div>
        </div>

        {/* Pre-save Automatic Checklist Confirmation Summary */}
        <div className="px-4 py-2 border-t border-gray-100 bg-emerald-50/40 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-semibold text-emerald-900">Checklist generated automatically:</span>
            {buildConsolidatedImportChecklist({ originCountry }).map((c) => (
              <span key={`${c.document_scope}-${c.document_type}`} className="px-1.5 py-0.5 rounded bg-white border border-emerald-200 text-emerald-800 text-[10px] font-medium">
                {c.document_type} ({c.document_scope === 'shipment' ? 'ship' : 'product'})
              </span>
            ))}
          </div>
          <span className="text-gray-500">
            Origin: <strong>{originCountry || '—'}</strong> → <strong>{resolveOriginDocument(originCountry).document_type}</strong> · {validLines.length} product(s)
          </span>
        </div>

        <div className="px-4 py-3 border-t border-gray-200 bg-gray-50 flex items-center justify-end gap-2">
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
  );
}
