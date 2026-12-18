-- =============================================================================
-- Add 'purchase_order' email recipient route & CC/BCC tracking on purchase_orders
-- =============================================================================

ALTER TABLE public.sourcing_email_recipients
  DROP CONSTRAINT IF EXISTS sourcing_email_recipients_route_chk;

ALTER TABLE public.sourcing_email_recipients
  ADD CONSTRAINT sourcing_email_recipients_route_chk
  CHECK (
    route = ANY (
      ARRAY[
        'india'::text,
        'china'::text,
        'local'::text,
        'customer'::text,
        'purchase_order'::text,
        'sender_sales'::text,
        'sender_kunal'::text,
        'saved_contacts'::text
      ]
    )
  );

ALTER TABLE public.purchase_orders
  ADD COLUMN IF NOT EXISTS supplier_email_cc text[],
  ADD COLUMN IF NOT EXISTS supplier_email_bcc text[];
