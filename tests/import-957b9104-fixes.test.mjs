import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import pg from 'pg';

test('957b9104 fixes: worker never auto-marks verified, separates attachment save from OCR, pushes fetch failures to writeErrors', () => {
  const src = readFileSync('supabase/functions/import-gmail-sync-worker/index.ts', 'utf8');
  assert.match(src, /extraction_status:\s*failedOcr \? 'failed' : 'pending_review'/);
  assert.doesNotMatch(src, /:\s*'verified'/);
  assert.match(src, /extractAndAnalyzeDocumentBytes\(/);
  assert.match(src, /discoverSupportedGeminiModels/);
  assert.match(src, /mode === 'backfill_attachments'/);
  assert.match(src, /queued_for_extraction/);
  assert.match(src, /writeErrors\.push\(`thread \$\{tid\}: Gmail HTTP \$\{tRes\.status\}`\)/);
  assert.match(src, /register_import_document_idempotent/);
  assert.match(src, /p_sender_email:\s*mailboxEmail/);
  assert.match(src, /let reprocessed = 0;/);
});

test(
  'DB ROLLBACK: idempotent Document Bank RPC prevents duplicates and outbox claim enforces sender mailbox scope',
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
          'supabase/migrations/20261223233000_import_idempotent_doc_bank_and_outbox_scope.sql',
        ]) await c.query(readFileSync(f, 'utf8'));
      }

      const admin = (await c.query("SELECT id FROM public.user_profiles WHERE is_active=true AND role='admin' LIMIT 1")).rows[0].id;
      await c.query("SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true)", [admin]);

      const shp = (await c.query("INSERT INTO public.import_shipments (shipment_number, status) VALUES ('AV-IMP-IDEM-1', 'draft') RETURNING id")).rows[0].id;

      // 1. Idempotent Document Bank registration: 1st inserts, 2nd returns was_duplicate=true
      const r1 = (await c.query("SELECT * FROM public.register_import_document_idempotent('COA','COA_1.pdf','documents','import-control/coa1.pdf','COA_1.pdf','application/pdf',1024,'deadbeef-sha256',$1,'B-1','test')", [shp])).rows[0];
      assert.equal(r1.was_duplicate, false);
      const r2 = (await c.query("SELECT * FROM public.register_import_document_idempotent('COA','COA_1.pdf','documents','import-control/coa1.pdf','COA_1.pdf','application/pdf',1024,'deadbeef-sha256',$1,'B-1','test')", [shp])).rows[0];
      assert.equal(r2.was_duplicate, true);
      assert.equal(r2.document_id, r1.document_id);
      assert.equal(r2.version_id, r1.version_id);

      // 2. Sender-scoped outbox claim: kunal worker MUST NOT claim sales@avira.co.id email
      await c.query("INSERT INTO public.import_email_outbox (shipment_id, idempotency_key, sender_email, to_emails, subject, body_html, status) VALUES ($1,'k-1','kunal@avira.co.id',ARRAY['a@b.com'],'K','<p>1</p>','queued'), ($1,'s-1','sales@avira.co.id',ARRAY['c@d.com'],'S','<p>2</p>','queued')", [shp]);
      const kunalClaim = (await c.query("SELECT idempotency_key FROM public.claim_import_email_outbox_batch('kunal@avira.co.id', 10)")).rows;
      assert.deepEqual(kunalClaim.map((r) => r.idempotency_key), ['k-1']);

      await c.query('ROLLBACK');
    } finally {
      await c.end();
    }
  },
);
