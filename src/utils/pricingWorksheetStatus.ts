export type PricingRowStatus =
  | 'Needs Review'
  | 'Price Received'
  | 'Ready to Quote'
  | 'Waiting Supplier'
  | 'Completed'
  | 'Won'
  | 'Lost'
  | 'Archived';

export function isTerminalPricingStatus(status?: string | null): status is 'Won' | 'Lost' {
  return status === 'Won' || status === 'Lost';
}

export function isCompletedOrTerminalPricingStatus(status?: string | null): boolean {
  return status === 'Completed' || status === 'Won' || status === 'Lost';
}

export function resolveTerminalCrmOutcome(inq: {
  pipeline_status?: string | null;
  status?: string | null;
  quote_status?: string | null;
}): 'Won' | 'Lost' | null {
  const pipeline = (inq.pipeline_status || '').trim().toLowerCase();
  const status = (inq.status || '').trim().toLowerCase();
  const quoteStatus = (inq.quote_status || '').trim().toLowerCase();

  if (pipeline === 'won' || status === 'won' || quoteStatus === 'won') {
    return 'Won';
  }
  if (pipeline === 'lost' || status === 'lost' || quoteStatus === 'lost') {
    return 'Lost';
  }
  return null;
}

export function resolvePricingRowStatus(params: {
  canonical_inquiry_id?: string | null;
  duplicate_match_reason?: string | null;
  pipeline_status?: string | null;
  status?: string | null;
  quote_status?: string | null;
  kunal_price_status?: string | null;
  isParentQuoteCommitted: boolean;
  actualQuotedPrice: number | null;
  sourcePrice: number | null;
}): { status: PricingRowStatus; actionReason: string | null } {
  if (params.canonical_inquiry_id) {
    return {
      status: 'Archived',
      actionReason: params.duplicate_match_reason || 'Linked duplicate (managed on canonical inquiry)',
    };
  }

  // Evaluate terminal CRM outcomes BEFORE draft quote, price readiness, source price, or supplier checks
  const terminal = resolveTerminalCrmOutcome({
    pipeline_status: params.pipeline_status,
    status: params.status,
    quote_status: params.quote_status,
  });
  if (terminal) {
    return { status: terminal, actionReason: null };
  }

  if (params.isParentQuoteCommitted) {
    return { status: 'Completed', actionReason: null };
  }

  const hasDraftQuoteOnly = params.actualQuotedPrice !== null && params.actualQuotedPrice > 0;
  const isQuoteSent = (params.quote_status || '').toLowerCase() === 'sent';
  const isQuoteEntered = (params.kunal_price_status || '').toLowerCase() === 'entered';
  const hasSupplierPrice = params.sourcePrice !== null && params.sourcePrice > 0;

  if (hasDraftQuoteOnly) {
    return {
      status: 'Needs Review',
      actionReason: 'Draft quote not committed to CRM Price Ready — click Save',
    };
  }
  if (isQuoteSent) {
    return {
      status: 'Needs Review',
      actionReason: 'Quote marked sent but price missing',
    };
  }
  if (isQuoteEntered) {
    return {
      status: 'Needs Review',
      actionReason: 'Status entered but quote price missing',
    };
  }
  if (hasSupplierPrice) {
    return {
      status: 'Ready to Quote',
      actionReason: 'Ready to quote',
    };
  }
  return {
    status: 'Waiting Supplier',
    actionReason: null,
  };
}
