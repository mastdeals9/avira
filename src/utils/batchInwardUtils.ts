export interface PendingInwardRow {
  invoice_id: string;
  invoice_number: string;
  item_id: string;
  product_id: string;
  make_id: string | null;
  import_container_id: string | null;
  invoice_date: string;
  currency: string;
  exchange_rate: number;
  unit: string;
  unit_price: number;
  supplier_name: string;
  product_name: string;
  quantity: number;
  received: number;
  pending: number;
  make_name: string | null;
  batch_number: string | null;
  expiry_date: string | null;
  container_ref: string | null;
}

export interface BatchUploadFileItem {
  id?: string;
  clientUploadId?: string;
  storagePath?: string;
  storageUploaded?: boolean;
  file?: File;
  file_name: string;
  file_type: string;
  file_size: number;
  file_url?: string;
  uploading?: boolean;
  error?: string;
}

export interface BatchDocumentFailure {
  fileName: string;
  error: string;
}

export interface BatchDocumentUploadBatchResult {
  allSucceeded: boolean;
  succeededCount: number;
  failed: BatchDocumentFailure[];
  updatedFiles: BatchUploadFileItem[];
}

/**
 * Builds pending inward rows strictly keyed by purchase_invoice_item_id (`item.id`),
 * preserving separate PO-line identities even when multiple lines share the same
 * product_id and batch_id / receiving_batch_number.
 */
export function buildPendingInwardRows(
  invoices: any[],
  receivedTotalsByItemId: Record<string, number>,
  makeNames: Map<string, string> = new Map(),
  containerRefs: Map<string, string> = new Map()
): PendingInwardRow[] {
  const rows: PendingInwardRow[] = (invoices || [])
    .filter((invoice: any) => invoice?.receiving_approval_status === 'approved')
    .flatMap((invoice: any) =>
      (invoice.purchase_invoice_items || [])
        .filter((item: any) => item?.item_type === 'inventory')
        .map((item: any) => {
          const qty = Number(item.quantity) || 0;
          const received = Number(receivedTotalsByItemId[item.id]) || 0;
          const pending = Math.max(0, Number((qty - received).toFixed(6)));
          const makeId = item.receiving_make_id || null;
          const containerId = item.receiving_import_container_id || null;
          return {
            invoice_id: invoice.id,
            invoice_number: invoice.invoice_number,
            item_id: item.id,
            product_id: item.product_id,
            make_id: makeId,
            import_container_id: containerId,
            invoice_date: invoice.invoice_date,
            currency: invoice.currency || 'IDR',
            exchange_rate: Number(invoice.exchange_rate) || 1,
            unit: item.products?.unit || item.unit || '',
            unit_price: Number(item.unit_price) || 0,
            supplier_name: invoice.suppliers?.company_name || '—',
            product_name: item.products?.product_name || item.description || '—',
            quantity: qty,
            received,
            pending,
            make_name: makeId ? makeNames.get(makeId) || null : null,
            batch_number: item.receiving_batch_number || null,
            expiry_date: item.receiving_expiry_date || null,
            container_ref: containerId ? containerRefs.get(containerId) || null : null,
          };
        })
    );

  return rows.filter((r) => r.pending > 0);
}

function sanitizeBatchFileName(name: string): string {
  return (name || 'document').replace(/[^a-zA-Z0-9._-]+/g, '_');
}

function generateUploadId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Uploads pending batch documents with individual Storage + DB verification,
 * stable clientUploadId/storagePath across retries, and zero swallowed errors.
 */
export async function uploadBatchDocumentsWithVerification(params: {
  batchId: string;
  files: BatchUploadFileItem[];
  uploadToStorage: (
    storagePath: string,
    file: File
  ) => Promise<{
    data: { path: string } | null;
    error: any | null;
    publicUrl: string;
    optimizedSize?: number;
  }>;
  insertDocumentRow: (row: {
    batch_id: string;
    file_url: string;
    file_name: string;
    file_type: string;
    file_size: number;
  }) => Promise<{ data: { id: string } | null; error: any | null }>;
}): Promise<BatchDocumentUploadBatchResult> {
  const { batchId, files, uploadToStorage, insertDocumentRow } = params;
  const updatedFiles: BatchUploadFileItem[] = files.map((f) => ({ ...f }));
  const failed: BatchDocumentFailure[] = [];
  let succeededCount = 0;

  for (let i = 0; i < updatedFiles.length; i++) {
    const item = updatedFiles[i];
    if (item.id || !item.file) {
      continue;
    }

    const clientUploadId = item.clientUploadId || generateUploadId();
    const storagePath = item.storagePath || `${batchId}/${clientUploadId}_${sanitizeBatchFileName(item.file.name)}`;
    item.clientUploadId = clientUploadId;
    item.storagePath = storagePath;
    item.error = undefined;

    try {
      let fileUrl = item.file_url;
      let fileSize = item.file_size;

      if (!item.storageUploaded || !fileUrl) {
        const storageRes = await uploadToStorage(storagePath, item.file);
        if (storageRes.error || !storageRes.data?.path) {
          throw new Error(storageRes.error?.message || 'Storage upload failed without a verified path');
        }
        item.storageUploaded = true;
        fileUrl = storageRes.publicUrl;
        item.file_url = fileUrl;
        if (typeof storageRes.optimizedSize === 'number' && storageRes.optimizedSize > 0) {
          fileSize = storageRes.optimizedSize;
          item.file_size = fileSize;
        }
      }

      const dbRes = await insertDocumentRow({
        batch_id: batchId,
        file_url: fileUrl,
        file_name: item.file.name,
        file_type: item.file_type || 'other',
        file_size: fileSize,
      });

      if (dbRes.error || !dbRes.data?.id) {
        throw new Error(dbRes.error?.message || 'Database insert failed without returning a document ID');
      }

      item.id = dbRes.data.id;
      item.error = undefined;
      item.uploading = false;
      succeededCount += 1;
    } catch (err: any) {
      const errMsg = err?.message || String(err) || 'Unknown upload error';
      item.error = errMsg;
      item.uploading = false;
      failed.push({ fileName: item.file.name, error: errMsg });
    }
  }

  return {
    allSucceeded: failed.length === 0,
    succeededCount,
    failed,
    updatedFiles,
  };
}
