export interface TaxPaymentFileSyncClient {
  from(table: string): {
    select(columns: string, options?: { count?: 'exact'; head?: boolean }): {
      eq(column: string, value: string): Promise<{ count: number | null; error: { message: string } | null }>;
    };
    update(values: Record<string, unknown>): {
      eq(column: string, value: string): Promise<{ error: { message: string } | null }>;
    };
  };
}

export interface SyncTaxPaymentDocumentResult {
  ok: boolean;
  hasFiles: boolean;
  count: number;
  error: string | null;
}

/**
 * Application-layer synchronization for tax_payments.document_attached.
 * Counts valid rows in tax_payment_files for the given tax_payment_id and
 * updates document_attached only when the count query succeeds.
 */
export async function syncTaxPaymentDocumentAttached(
  client: TaxPaymentFileSyncClient,
  taxPaymentId: string,
): Promise<SyncTaxPaymentDocumentResult> {
  if (!taxPaymentId) {
    return { ok: false, hasFiles: false, count: 0, error: 'Missing tax_payment_id' };
  }

  const countRes = await client
    .from('tax_payment_files')
    .select('id', { count: 'exact', head: true })
    .eq('tax_payment_id', taxPaymentId);

  if (countRes.error) {
    return {
      ok: false,
      hasFiles: false,
      count: 0,
      error: countRes.error.message || 'Failed to count tax payment attachments',
    };
  }

  const count = countRes.count ?? 0;
  const hasFiles = count > 0;

  const updateRes = await client
    .from('tax_payments')
    .update({ document_attached: hasFiles })
    .eq('id', taxPaymentId);

  if (updateRes.error) {
    return {
      ok: false,
      hasFiles,
      count,
      error: updateRes.error.message || 'Failed to update document_attached flag',
    };
  }

  return { ok: true, hasFiles, count, error: null };
}
