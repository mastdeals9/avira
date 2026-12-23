import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import {
  buildCanonicalDocBankPayload,
  buildPendingActionsFromEvents,
  buildRfcThreadedHeaders,
  classifyAndExtractDocument,
  deliverOutboxBatch,
  isMailboxAuthorized,
  validateEmailRecipients,
} from '../supabase/functions/import-gmail-sync-worker/gapClosureCore.ts';

test('E2E: AI/OCR classification, OCR detection & canonical Document Bank payload', () => {
  const coa = classifyAndExtractDocument('COA_BDM.pdf', 'Certificate of Analysis Batch: BDM/2609056 HS 2924.29 PFI246', 'application/pdf');
  assert.equal(coa.document_type, 'COA');
  assert.equal(coa.ocr_required, false);
  assert.equal(coa.batch_number, 'BDM/2609056');
  assert.equal(coa.invoice_number, 'PFI246');
  assert.equal(coa.hs_code, '2924.29');

  const scanned = classifyAndExtractDocument('scan_gmp.pdf', '', 'application/pdf');
  assert.equal(scanned.document_type, 'GMP');
  assert.equal(scanned.ocr_required, true);

  const doc = buildCanonicalDocBankPayload({
    extracted: coa,
    filename: 'COA_BDM.pdf',
    storageBucket: 'documents',
    storagePath: 'import/coa.pdf',
    sha256: 'abc123',
    fileSizeBytes: 2048,
    mimeType: 'application/pdf',
    shipmentId: 'shp-1',
  });
  assert.equal(doc.document.lifecycle_status, 'BANKED');
  assert.equal(doc.link.entity_type, 'import_shipment');
});

test('E2E: automatic deduplicated pending actions from shipment events', () => {
  const actions = buildPendingActionsFromEvents(
    'shp-1',
    [
      { event_type: 'docs_requested', evidence_excerpt: 'Please send Form A1' },
      { event_type: 'bpom_query', evidence_excerpt: 'BPOM query on GMP site' },
      { event_type: 'shipment_hold', evidence_excerpt: 'Hold shipment pending label' },
    ],
    'msg-99',
  );
  assert.equal(actions.length, 3);
  assert.equal(actions[0].action_type, 'missing_document');
  assert.equal(actions[1].action_type, 'ski_action');
  assert.equal(actions[2].action_type, 'approval_needed');
});

test('E2E: mailbox-specific authorization blocks retired, disabled & unauthorized roles', () => {
  assert.equal(isMailboxAuthorized({ mailboxEmail: 'kunal@avira.co.id', userRole: 'admin', allowedRoles: ['manager'], isConnected: true, syncEnabled: true }).ok, true);
  assert.equal(isMailboxAuthorized({ mailboxEmail: 'sales@sapharmajaya.co.id', userRole: 'admin', allowedRoles: ['manager'], isConnected: false, syncEnabled: false }).ok, false);
  assert.equal(isMailboxAuthorized({ mailboxEmail: 'kunal@avira.co.id', userRole: 'sales', allowedRoles: ['manager'], isConnected: true, syncEnabled: true }).ok, false);
});

test('E2E: outbox delivery validates recipients, blocks CRLF header injection, preserves RFC threading & retries', async () => {
  const val = validateEmailRecipients(['arbind@partner.com', 'evil@x.com\r\nBcc: secret@y.com', 'ARBind@partner.com']);
  assert.deepEqual(val.valid, ['arbind@partner.com']);
  assert.equal(val.rejected.length, 1);

  const hdrs = buildRfcThreadedHeaders({ inReplyTo: 'root@mail.gmail.com', referencesHeader: '<a@mail.gmail.com>' });
  assert.equal(hdrs['In-Reply-To'], '<root@mail.gmail.com>');
  assert.equal(hdrs['References'], '<a@mail.gmail.com> <root@mail.gmail.com>');

  const results = await deliverOutboxBatch(
    [
      { id: '1', to_emails: ['ok@partner.com'], subject: 'S1', body_html: '<p>Hi</p>', in_reply_to: 'r@g.com', retry_count: 0 },
      { id: '2', to_emails: ['bad\r\n@x.com'], subject: 'S2', body_html: '<p>Hi</p>', retry_count: 0 },
      { id: '3', to_emails: ['retry@partner.com'], subject: 'S3', body_html: '<p>Hi</p>', retry_count: 4 },
    ],
    async (item) => (item.id === '1' ? { ok: true, gmailMessageId: 'gm-1' } : { ok: false, error: 'HTTP 429' }),
  );
  assert.equal(results[0].status, 'sent');
  assert.equal(results[1].status, 'dead_letter');
  assert.equal(results[2].status, 'dead_letter');
  assert.equal(results[2].nextRetryCount, 5);
});

test(
  'E2E DB (ROLLBACK): atomic OTP resend throttle, atomic attempt counter & single-winner consume, and SKIP LOCKED outbox claim',
  { skip: !process.env.SUPABASE_DB_URL && 'SUPABASE_DB_URL not set' },
  async () => {
    const c = new pg.Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } });
    await c.connect();
    try {
      await c.query('BEGIN');
      const alreadyInstalled = Boolean((await c.query("SELECT to_regclass('public.import_shipments') AS r")).rows[0].r);
      if (!alreadyInstalled) {
        for (const f of [
          'supabase/migrations/20261223120000_import_regulatory_phase1.sql',
          'supabase/migrations/20261223121500_import_regulatory_phase1_permissions_and_hardening.sql',
          'supabase/migrations/20261223130000_import_shipments_phase2.sql',
          'supabase/migrations/20261223140000_import_phase3_gmail_intelligence.sql',
          'supabase/migrations/20261223150000_import_phase4_verification_and_ski.sql',
          'supabase/migrations/20261223160000_import_phase5_external_portal.sql',
          'supabase/migrations/20261223170000_import_phase6_actions_and_briefings.sql',
          'supabase/migrations/20261223180000_import_phase7_logistics_customs_receiving.sql',
          'supabase/migrations/20261223220000_import_gap_closure_rpcs.sql',
        ]) await c.query(readFileSync(f, 'utf8'));
      }

      const shp = await c.query("INSERT INTO public.import_shipments (shipment_number, status) VALUES ('AV-IMP-E2E-1', 'draft') RETURNING id");
      const inv = await c.query(
        "INSERT INTO public.import_external_invitations (shipment_id, participant_email, participant_name, token_hash, expires_at) VALUES ($1, 'arbind@ext.test', 'Arbind', 'tok-hash-e2e', now() + interval '1 day') RETURNING id",
        [shp.rows[0].id],
      );
      const invId = inv.rows[0].id;

      // 1. Atomic resend throttle: 1st allowed (200), immediate 2nd blocked (429)
      const r1 = await c.query("SELECT * FROM public.create_portal_otp_challenge_atomic($1, 'otp-correct', 60, 10)", [invId]);
      assert.equal(r1.rows[0].ok, true);
      const r2 = await c.query("SELECT * FROM public.create_portal_otp_challenge_atomic($1, 'otp-second', 60, 10)", [invId]);
      assert.equal(r2.rows[0].status_code, 429);

      // 2. Atomic OTP attempt counter & single-winner consume
      const bad = await c.query("SELECT * FROM public.verify_and_consume_portal_otp_atomic($1, 'wrong-hash')", [invId]);
      assert.equal(bad.rows[0].ok, false);
      assert.equal(bad.rows[0].status_code, 403);
      const win = await c.query("SELECT * FROM public.verify_and_consume_portal_otp_atomic($1, 'otp-correct')", [invId]);
      assert.equal(win.rows[0].ok, true);
      const replay = await c.query("SELECT * FROM public.verify_and_consume_portal_otp_atomic($1, 'otp-correct')", [invId]);
      assert.equal(replay.rows[0].ok, false);

      // 3. Outbox batch claim (FOR UPDATE SKIP LOCKED, sender-scoped)
      await c.query(
        "INSERT INTO public.import_email_outbox (shipment_id, idempotency_key, sender_email, to_emails, subject, body_html, status) VALUES ($1, 'idem-e2e-1', 'kunal@avira.co.id', ARRAY['arbind@ext.test'], 'Test', '<p>Hi</p>', 'queued')",
        [shp.rows[0].id],
      );
      const claimed = await c.query("SELECT * FROM public.claim_import_email_outbox_batch('kunal@avira.co.id', 10)");
      assert.equal(claimed.rows.length, 1);
      assert.equal(claimed.rows[0].status, 'sending');
      const claimedAgain = await c.query("SELECT * FROM public.claim_import_email_outbox_batch('kunal@avira.co.id', 10)");
      assert.equal(claimedAgain.rows.length, 0);

      await c.query('ROLLBACK');
    } finally {
      await c.end();
    }
  },
);
