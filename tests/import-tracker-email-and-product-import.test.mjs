import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { deliverOutboxBatch } from '../supabase/functions/import-gmail-sync-worker/gapClosureCore.ts';
import { extractAndAnalyzeDocumentBytes } from '../supabase/functions/import-gmail-sync-worker/documentContentExtractor.ts';

test('deliverOutboxBatch preserves threadId/RFC headers and never auto-retries uncertain delivery', async () => {
  const seenHeaders = [];
  const res = await deliverOutboxBatch(
    [
      {
        id: 'ok-1',
        to_emails: ['partner@example.com'],
        cc_emails: ['ops@example.com'],
        subject: 'Re: Pending Docs',
        body_html: '<p>Please send BL</p>',
        in_reply_to: 'msg-123@mail.gmail.com',
        references_header: '<msg-100@mail.gmail.com>',
        gmail_thread_id: 'thread-abc',
        retry_count: 0,
      },
      {
        id: 'uncertain-1',
        to_emails: ['partner@example.com'],
        subject: 'Re: Pending Docs',
        body_html: '<p>Retry check</p>',
        retry_count: 0,
      },
      {
        id: 'bad-rcpt',
        to_emails: ['partner@example.com\r\nBcc: evil@attacker.com'],
        subject: 'Bad',
        body_html: '<p>Nope</p>',
        retry_count: 0,
      },
    ],
    async (item, headers) => {
      if (item.id === 'ok-1') {
        seenHeaders.push(headers);
        return { ok: true, gmailMessageId: 'gm-999', gmailThreadId: 'thread-abc' };
      }
      throw new Error('socket hang up after POST');
    },
  );

  assert.equal(res[0].status, 'sent');
  assert.equal(res[0].gmailMessageId, 'gm-999');
  assert.equal(res[0].gmailThreadId, 'thread-abc');
  assert.equal(seenHeaders[0]['In-Reply-To'], '<msg-123@mail.gmail.com>');
  assert.match(seenHeaders[0].References, /<msg-100@mail\.gmail\.com>/);
  assert.match(seenHeaders[0].References, /<msg-123@mail\.gmail\.com>/);

  // Uncertain delivery must NOT be left in retryable 'failed' state
  assert.equal(res[1].status, 'dead_letter');
  assert.equal(res[1].uncertain, true);
  assert.equal(res[1].nextRetryCount, 0);

  // Injected header rejected
  assert.equal(res[2].status, 'dead_letter');
});

test('extractAndAnalyzeDocumentBytes extracts multi-product invoice PDF content cleanly', async () => {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([600, 400]);
  page.drawText('PROFORMA INVOICE PFI-2026-099', { x: 40, y: 350, size: 12, font });
  page.drawText('1. Corn Starch BP | 24,000 kg | Batch J903 | Mfg: Universal', { x: 40, y: 320, size: 11, font });
  page.drawText('2. Ammonium Chloride USP | 4,000 kg | Batch NHP26098 | Mfg: Rasino', { x: 40, y: 295, size: 11, font });
  const bytes = await pdf.save();

  const out = await extractAndAnalyzeDocumentBytes({
    filename: 'sample-pfi.pdf',
    mimeType: 'application/pdf',
    bytes,
  });
  assert.equal(out.document_type, 'COMMERCIAL INVOICE');
  assert.equal(out.invoice_number, 'PFI-2026-099');
  assert.match(out.raw_text_excerpt, /Corn Starch BP/);
  assert.match(out.raw_text_excerpt, /Ammonium Chloride USP/);
  assert.equal(out.extraction_status, 'pending_review');
});

test('DB contract: PO uses po_id, PI preserves product lines, outbox has thread & uncertain cols', async () => {
  const url = process.env.SUPABASE_DB_URL;
  if (!url) {
    assert.ok(true, 'Skipping DB test without SUPABASE_DB_URL');
    return;
  }
  const client = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
  await client.connect();
  try {
    const poRes = await client.query(`
      SELECT id, po_id, product_id, quantity, unit, make_id
      FROM purchase_order_items
      LIMIT 5
    `);
    assert.ok(Array.isArray(poRes.rows));

    const piRes = await client.query(`
      SELECT id, purchase_invoice_id, product_id, quantity, unit, receiving_make_id, purchase_order_item_id, item_type
      FROM purchase_invoice_items
      WHERE product_id IS NOT NULL AND LOWER(COALESCE(item_type, 'inventory')) IN ('inventory', 'product')
      LIMIT 5
    `);
    assert.ok(Array.isArray(piRes.rows));

    const obCols = await client.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'import_email_outbox'
        AND column_name IN ('gmail_thread_id', 'delivery_uncertain')
    `);
    assert.equal(obCols.rowCount, 2);

    const siCols = await client.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'import_shipment_items'
        AND column_name IN ('purchase_invoice_id', 'purchase_invoice_item_id')
    `);
    assert.equal(siCols.rowCount, 2);
  } finally {
    await client.end();
  }
});

test('worker index.ts respects dryRun in deliver_outbox mode and marks uncertain sends', () => {
  const src = fs.readFileSync('supabase/functions/import-gmail-sync-worker/index.ts', 'utf8');
  assert.match(src, /if \(mode === 'deliver_outbox'\)\s*\{\s*if \(dryRun\)/);
  assert.match(src, /delivery_uncertain: Boolean\(r\.uncertain\)/);
  assert.match(src, /payload\.threadId = item\.gmail_thread_id/);
});
