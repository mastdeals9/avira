import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import pg from 'pg';
import { transformSync } from 'esbuild';

const { Client } = pg;

function loadTsModule(filePath, mocks = {}) {
  const abs = fs.realpathSync(filePath);
  let code = fs.readFileSync(abs, 'utf8');
  for (const [spec] of Object.entries(mocks)) {
    code = code.replace(
      new RegExp(`import\\s+\\{([^}]+)\\}\\s+from\\s+['"]${spec}['"];?`, 'g'),
      `const {$1} = globalThis.__docMocks['${spec}'];`
    );
  }
  code = code.replace(/import\s+\{[^}]+\}\s+from\s+['"][^'"]+['"];?\n/g, '');
  code = code.replace(/export\s+type\s+[\s\S]*?;\n/g, '');
  const out = transformSync(code, { loader: 'ts', format: 'cjs' });
  const mod = { exports: {} };
  const fn = new Function('exports', 'module', 'require', out.code);
  fn(mod.exports, mod, () => ({}));
  return mod.exports;
}

globalThis.__docMocks = {
  '../../lib/supabase': { supabase: {} },
  '../../utils/signedUrlCache': { getSignedUrlCached: async () => '' },
  '../storage/uploadOptimizationService': { uploadOptimizedFile: async () => ({}) },
};

const docService = loadTsModule('src/services/documents/universalDocumentBankService.ts', globalThis.__docMocks);

test('1. Image classification keeps real image COAs, HALAL JPGs, and non-inline Pending Review images while excluding inline signatures/logos', () => {
  // Small genuine COA PNG (< 20 KB) remains visible
  assert.equal(
    docService.isTechnicalDocument({
      document_type: 'COA',
      title: 'coa_small.png',
      original_file_name: 'coa_small.png',
      mime_type: 'image/png',
      file_size: 8400,
      storage_path: 'crm-documents/coa_small.png',
      lifecycle_status: 'TEMP',
    }),
    true
  );

  // Genuine HALAL/JPG certificate remains visible
  assert.equal(
    docService.isTechnicalDocument({
      document_type: 'HALAL',
      title: 'HALAL.jpg',
      original_file_name: 'HALAL.jpg',
      mime_type: 'image/jpeg',
      file_size: 1774006,
      storage_path: 'crm-documents/halal.jpg',
      lifecycle_status: 'TEMP',
    }),
    true
  );

  // Large image.png attachment remains in Pending Review (not excluded by filename regex alone)
  assert.equal(
    docService.isTechnicalDocument({
      document_type: 'OTHER',
      title: 'image.png',
      original_file_name: 'image.png',
      mime_type: 'image/png',
      file_size: 161906,
      storage_path: 'gmail-attachments/1a0c281cac6d7fae/1790419286728_image.png',
      lifecycle_status: 'TEMP',
      is_inline: false,
      content_disposition: 'attachment',
    }),
    true
  );

  // Actual inline signature/logo image is excluded via provenance
  assert.equal(
    docService.isTechnicalDocument({
      document_type: 'OTHER',
      title: 'company-logo.png',
      original_file_name: 'company-logo.png',
      mime_type: 'image/png',
      file_size: 14200,
      storage_path: 'gmail-attachments/msg1/company-logo.png',
      lifecycle_status: 'TEMP',
      is_inline: true,
      content_disposition: 'inline',
    }),
    false
  );

  // Existing verified inline CID signature images (inline-* and 8-hex CID hashes like be4ea0a7.jpeg) remain excluded
  for (const inlineName of ['inline-10b31128-208c-4f57-a8ec-d8b027721216', 'be4ea0a7.jpeg', 'd9cc46f1.jpeg']) {
    assert.equal(
      docService.isTechnicalDocument({
        document_type: 'OTHER',
        title: inlineName,
        original_file_name: inlineName,
        mime_type: 'image/jpeg',
        file_size: 445,
        storage_path: `gmail-attachments/msg/${inlineName}`,
        lifecycle_status: 'TEMP',
      }),
      false
    );
  }
});

test('2. Disposable Postgres: Forward + Rollback SQL, private backup permissions, view grants, 3-row PEG source mapping, and manufacturer/supplier separation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg_docbank_test_'));
  const port = 55432;
  let started = false;
  let client;

  try {
    execFileSync('initdb', ['-D', tmpDir, '-U', 'postgres', '--auth=trust', '-A', 'trust'], { stdio: 'pipe' });
    execFileSync('pg_ctl', ['-D', tmpDir, '-l', path.join(tmpDir, 'pg.log'), '-o', `-p ${port} -k ${tmpDir}`, 'start'], { stdio: 'pipe' });
    started = true;

    client = new Client({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres' });
    await client.connect();

    // Bootstrap Supabase-like roles, auth schema, and broad public default privileges (to verify migration locks them down!)
    await client.query(`
      CREATE ROLE anon NOLOGIN;
      CREATE ROLE authenticated NOLOGIN;
      CREATE ROLE service_role NOLOGIN BYPASSRLS;
      CREATE ROLE supabase_admin NOLOGIN SUPERUSER;
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT '1075a773-bb55-4296-bc71-af2eab9a0780'::uuid $$;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;
      CREATE EXTENSION IF NOT EXISTS pgcrypto;

      CREATE TABLE public.user_profiles (id uuid PRIMARY KEY, email text, full_name text, role text, is_active boolean DEFAULT true);
      INSERT INTO public.user_profiles VALUES ('1075a773-bb55-4296-bc71-af2eab9a0780', 'kunal@avira.co.id', 'Kunal', 'admin', true);

      CREATE TABLE public.products (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), product_name text, category text, hsn_code text);
      CREATE TABLE public.product_sources (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), product_id uuid REFERENCES public.products(id), supplier_name text, grade text, country text);
      CREATE TABLE public.batches (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), batch_number text);

      CREATE TABLE public.crm_product_documents (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        inquiry_id uuid,
        pricing_option_id uuid,
        product_id uuid,
        product_source_id uuid,
        batch_id uuid,
        batch_number text,
        product_name text,
        make text,
        document_type text,
        specification text,
        original_file_name text,
        display_file_name text,
        storage_bucket text DEFAULT 'crm-documents',
        storage_path text,
        file_size bigint DEFAULT 0,
        mime_type text,
        sha256 text,
        is_permanent boolean DEFAULT false,
        lifecycle_status text DEFAULT 'TEMP',
        valid_until date,
        reviewed_by uuid,
        reviewed_at timestamptz,
        uploaded_by uuid,
        source_gmail_message_id text,
        source_email_subject text,
        created_at timestamptz DEFAULT now()
      );

      CREATE TABLE public.universal_documents (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        title text NOT NULL,
        document_type text NOT NULL,
        specification text,
        document_date date,
        valid_until date,
        lifecycle_status text NOT NULL DEFAULT 'TEMP',
        source_module text,
        notes text,
        is_confidential boolean DEFAULT false,
        primary_product_id uuid,
        primary_product_source_id uuid,
        primary_batch_id uuid,
        batch_number text,
        current_version_id uuid,
        legacy_source_table text,
        legacy_source_id uuid,
        created_by uuid,
        created_at timestamptz DEFAULT now(),
        updated_at timestamptz DEFAULT now(),
        reviewed_by uuid,
        reviewed_at timestamptz
      );

      CREATE TABLE public.universal_document_versions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        document_id uuid NOT NULL REFERENCES public.universal_documents(id),
        version_number int NOT NULL DEFAULT 1,
        storage_bucket text,
        storage_path text,
        file_url text,
        original_file_name text,
        file_size bigint DEFAULT 0,
        mime_type text,
        sha256 text,
        change_summary text,
        is_current boolean DEFAULT true,
        uploaded_by uuid,
        created_at timestamptz DEFAULT now()
      );

      CREATE TABLE public.universal_document_links (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        document_id uuid NOT NULL REFERENCES public.universal_documents(id),
        document_version_id uuid,
        entity_type text NOT NULL,
        entity_id uuid NOT NULL,
        product_id uuid,
        product_source_id uuid,
        batch_id uuid,
        batch_number text,
        is_primary boolean DEFAULT false,
        created_by uuid,
        created_at timestamptz DEFAULT now()
      );

      CREATE VIEW public.vw_universal_document_bank WITH (security_invoker = true) AS
      SELECT d.id, d.title, d.document_type, d.specification, d.document_date, d.valid_until,
             d.lifecycle_status, d.source_module, d.notes, d.is_confidential,
             d.primary_product_id, d.primary_product_source_id, d.primary_batch_id, d.batch_number,
             d.current_version_id, d.legacy_source_table, d.legacy_source_id,
             d.created_by, d.created_at, d.updated_at, d.reviewed_by, d.reviewed_at,
             p.product_name, p.category AS product_category, p.hsn_code,
             ps.supplier_name AS make_name, ps.grade AS make_grade, ps.country AS make_country,
             b.batch_number AS linked_batch_number, v.version_number, v.storage_bucket, v.storage_path,
             v.file_url, v.original_file_name, v.file_size, v.mime_type, v.sha256, v.change_summary,
             1 AS version_count, 1 AS link_count, false AS is_expired
      FROM public.universal_documents d
      LEFT JOIN public.universal_document_versions v ON d.current_version_id = v.id
      LEFT JOIN public.products p ON d.primary_product_id = p.id
      LEFT JOIN public.product_sources ps ON d.primary_product_source_id = ps.id
      LEFT JOIN public.batches b ON d.primary_batch_id = b.id;
    `);

    // Seed product, supplier source (Shubham), 3 PEG COAs, 3x3 duplicate HALAL/GMP/MSDS, and 3 zero-byte test artifacts
    const prodPeg1000 = '11111111-0000-0000-0000-000000000001';
    const srcShubham = '22222222-0000-0000-0000-000000000001';
    await client.query(`INSERT INTO public.products (id, product_name) VALUES ($1, 'PEG 1000')`, [prodPeg1000]);
    await client.query(`INSERT INTO public.product_sources (id, product_id, supplier_name, grade, country) VALUES ($1, $2, 'Shubham Pharmachem Pvt Ltd', 'USP', 'India')`, [srcShubham, prodPeg1000]);

    const seedMaster = async (docId, crmId, inqId, docType, fileName, pathStr, prodName, makeName, size = 12345) => {
      const verId = 'aaaaaaaa-' + docId.slice(9);
      await client.query(
        `INSERT INTO public.crm_product_documents (id, inquiry_id, product_id, product_source_id, product_name, make, document_type, original_file_name, display_file_name, storage_path, file_size, source_gmail_message_id, source_email_subject)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9, $10, '1a24f4ad0939eead', 'Re: Sourcing - Alternatif')`,
        [crmId, inqId, prodPeg1000, srcShubham, prodName, makeName, docType, fileName, pathStr, size]
      );
      await client.query(
        `INSERT INTO public.universal_documents (id, title, document_type, lifecycle_status, source_module, primary_product_id, primary_product_source_id, legacy_source_table, legacy_source_id)
         VALUES ($1, $2, $3, 'TEMP', 'crm', $4, $5, 'crm_product_documents', $6)`,
        [docId, fileName, docType, prodPeg1000, srcShubham, crmId]
      );
      await client.query(
        `INSERT INTO public.universal_document_versions (id, document_id, storage_bucket, storage_path, original_file_name, file_size)
         VALUES ($1, $2, 'crm-documents', $3, $4, $5)`,
        [verId, docId, pathStr, fileName, size]
      );
      await client.query(`UPDATE public.universal_documents SET current_version_id = $1 WHERE id = $2`, [verId, docId]);
      await client.query(
        `INSERT INTO public.universal_document_links (document_id, document_version_id, entity_type, entity_id, product_id, product_source_id)
         VALUES ($1, $2, 'crm_inquiry', $3, $4, $5)`,
        [docId, verId, inqId, prodPeg1000, srcShubham]
      );
    };

    const inq1 = '90000000-0000-0000-0000-000000000001';
    const inq2 = '90000000-0000-0000-0000-000000000002';
    const inq3 = '90000000-0000-0000-0000-000000000003';
    // 3 COAs
    await seedMaster('275cf350-2ade-40bb-a5c9-93ff229450ee', 'c1000000-0000-0000-0000-000000000001', inq1, 'COA', 'CoA_PEG1000.pdf', 'peg/coa1000.pdf', 'PEG 1000', 'Pharcos Speciality');
    await seedMaster('fbfa3959-aabe-4c58-a0c8-08d20724f79b', 'c1000000-0000-0000-0000-000000000002', inq2, 'COA', 'CoA_PEG1500.pdf', 'peg/coa1500.pdf', 'PEG 1500', 'Pharcos Speciality');
    await seedMaster('275798d2-db56-4568-abca-7b29a41172e4', 'c1000000-0000-0000-0000-000000000003', inq3, 'COA', 'CoA_PEG3350.pdf', 'peg/coa3350.pdf', 'PEG 3350', 'Pharcos Speciality');
    // 3 HALAL
    const halalCrm2 = 'c2000000-0000-0000-0000-000000000002';
    await seedMaster('3f5e2e81-271a-4a12-baf7-b2f93c6b7dd5', 'c2000000-0000-0000-0000-000000000001', inq1, 'HALAL', 'Halal.pdf', 'peg/halal.pdf', 'PEG 1000', 'Pharcos Speciality');
    await seedMaster('c0342373-0ee5-44c1-a787-c2ffae228ee6', halalCrm2, inq2, 'HALAL', 'Halal.pdf', 'peg/halal.pdf', 'PEG 1500', 'Pharcos Speciality');
    await seedMaster('ed911ec0-aacb-4310-9fbf-c458bcc8ab22', 'c2000000-0000-0000-0000-000000000003', inq3, 'HALAL', 'Halal.pdf', 'peg/halal.pdf', 'PEG 3350', 'Pharcos Speciality');
    // 3 GMP
    await seedMaster('0ed74408-a18d-4c62-922f-a5ad61157e57', 'c3000000-0000-0000-0000-000000000001', inq1, 'GMP', 'GMP.pdf', 'peg/gmp.pdf', 'PEG 1000', 'Pharcos Speciality');
    await seedMaster('3cc4ab69-29c1-4ae9-9ec3-1e1e55f70553', 'c3000000-0000-0000-0000-000000000002', inq2, 'GMP', 'GMP.pdf', 'peg/gmp.pdf', 'PEG 1500', 'Pharcos Speciality');
    await seedMaster('8f25ced7-1f73-4e0d-9a75-9db519095e37', 'c3000000-0000-0000-0000-000000000003', inq3, 'GMP', 'GMP.pdf', 'peg/gmp.pdf', 'PEG 3350', 'Pharcos Speciality');
    // 3 MSDS
    await seedMaster('5b361259-5bd8-4678-911c-74dd39d2cdf3', 'c4000000-0000-0000-0000-000000000001', inq1, 'MSDS', 'MSDS.pdf', 'peg/msds.pdf', 'PEG 1000', 'Pharcos Speciality');
    await seedMaster('949df5e3-7d42-48a9-a9e5-9e6e498001db', 'c4000000-0000-0000-0000-000000000002', inq2, 'MSDS', 'MSDS.pdf', 'peg/msds.pdf', 'PEG 1500', 'Pharcos Speciality');
    await seedMaster('97ec7b7b-b6f7-4821-ae00-36bf95874804', 'c4000000-0000-0000-0000-000000000003', inq3, 'MSDS', 'MSDS.pdf', 'peg/msds.pdf', 'PEG 3350', 'Pharcos Speciality');
    // 3 zero-byte test artifacts
    await seedMaster('7cf152e3-5a7b-44d5-b5a4-6c8f3c4b6d46', 'e1111111-2222-3333-4444-555555555555', inq1, 'COA', 'test-coa.pdf', 'test/1.pdf', 'Test', 'Test', 0);
    await seedMaster('77a909ce-f50e-4661-9e8f-93833914c50c', '15376c19-9ed0-4c34-8142-4f4648012c76', inq1, 'COA', 'temp_test_coa.pdf', 'test/2.pdf', 'Test', 'Test', 0);
    await seedMaster('b343b34c-86b1-4c6d-a364-0c28d208ff2b', 'b3f90ccc-e54b-4b74-a7aa-1432fdb0ab1e', inq1, 'COA', 'perm_test_coa.pdf', 'test/3.pdf', 'Test', 'Test', 0);

    // Attach trigger AFTER seeding so seed mimics pre-migration DB
    await client.query(`
      CREATE TRIGGER trg_sync_crm_doc_to_universal
      AFTER INSERT OR UPDATE OR DELETE ON public.crm_product_documents
      FOR EACH ROW EXECUTE FUNCTION public.fn_sync_crm_doc_to_universal();
    `).catch(() => {});

    const countState = async () => ({
      masters: (await client.query(`SELECT count(*)::int AS c FROM public.universal_documents`)).rows[0].c,
      versions: (await client.query(`SELECT count(*)::int AS c FROM public.universal_document_versions`)).rows[0].c,
      links: (await client.query(`SELECT count(*)::int AS c FROM public.universal_document_links`)).rows[0].c,
      crmDocs: (await client.query(`SELECT count(*)::int AS c FROM public.crm_product_documents`)).rows[0].c,
    });
    const before = await countState();
    assert.deepEqual(before, { masters: 15, versions: 15, links: 15, crmDocs: 15 });

    // Apply forward migration
    const forwardSql = fs.readFileSync('supabase/migrations/20261208100000_universal_document_bank_redesign.sql', 'utf8');
    await client.query(forwardSql);
    await client.query(`DROP TRIGGER IF EXISTS trg_sync_crm_doc_to_universal ON public.crm_product_documents; CREATE TRIGGER trg_sync_crm_doc_to_universal AFTER INSERT OR UPDATE OR DELETE ON public.crm_product_documents FOR EACH ROW EXECUTE FUNCTION public.fn_sync_crm_doc_to_universal();`);

    const afterForward = await countState();
    assert.deepEqual(afterForward, { masters: 6, versions: 6, links: 12, crmDocs: 12 });

    // 2a. Verify backup tables are in private schema and DENIED to anon/authenticated
    const publicBackups = (await client.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE '%backup_20261208%'`)).rows;
    assert.equal(publicBackups.length, 0);
    const privateBackups = (await client.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'private' AND tablename LIKE '%backup_20261208%'`)).rows;
    assert.equal(privateBackups.length, 4);

    for (const role of ['anon', 'authenticated']) {
      await assert.rejects(
        () => client.query(`SET LOCAL ROLE ${role}; SELECT count(*) FROM private.universal_documents_backup_20261208;`).finally(() => client.query('RESET ROLE')),
        /permission denied/i,
        `${role} must not read private backup table`
      );
    }

    // 2b. Verify vw_universal_document_bank permissions (anon denied, authenticated SELECT only, security_invoker=true)
    const viewPerms = (await client.query(`
      SELECT
        has_table_privilege('anon', 'public.vw_universal_document_bank', 'SELECT') AS anon_select,
        has_table_privilege('authenticated', 'public.vw_universal_document_bank', 'SELECT') AS auth_select,
        has_table_privilege('authenticated', 'public.vw_universal_document_bank', 'INSERT') AS auth_insert,
        has_table_privilege('authenticated', 'public.vw_universal_document_bank', 'DELETE') AS auth_delete,
        has_table_privilege('service_role', 'public.vw_universal_document_bank', 'SELECT') AS svc_select
    `)).rows[0];
    assert.equal(viewPerms.anon_select, false);
    assert.equal(viewPerms.auth_select, true);
    assert.equal(viewPerms.auth_insert, false);
    assert.equal(viewPerms.auth_delete, false);
    assert.equal(viewPerms.svc_select, true);

    // 2c. Verify Manufacturer vs Supplier separation on vw_universal_document_bank
    const viewRows = (await client.query(`SELECT id, make_name, manufacturer_name, supplier_name FROM public.vw_universal_document_bank WHERE id = '3f5e2e81-271a-4a12-baf7-b2f93c6b7dd5'`)).rows;
    assert.equal(viewRows[0].make_name, 'Pharcos Speciality');
    assert.equal(viewRows[0].manufacturer_name, 'Pharcos Speciality');
    assert.equal(viewRows[0].supplier_name, 'Shubham Pharmachem Pvt Ltd');

    // 2d. Verify 3-row PEG HALAL/GMP/MSDS source mapping: secondary UPDATE and secondary DELETE
    const halalMaps = (await client.query(`SELECT source_id FROM public.universal_document_source_map WHERE document_id = '3f5e2e81-271a-4a12-baf7-b2f93c6b7dd5'`)).rows;
    assert.equal(halalMaps.length, 3, 'HALAL master tracks all 3 CRM source rows');

    // Update secondary HALAL CRM source row -> updates mapping without creating new master
    await client.query(`UPDATE public.crm_product_documents SET specification = 'USP/NF' WHERE id = $1`, [halalCrm2]);
    assert.equal((await countState()).masters, 6);

    // Delete secondary HALAL CRM source row -> removes only inq2 link & mapping, keeps HALAL master and inq1/inq3 links
    await client.query(`DELETE FROM public.crm_product_documents WHERE id = $1`, [halalCrm2]);
    const remainingHalalMaps = (await client.query(`SELECT source_id FROM public.universal_document_source_map WHERE document_id = '3f5e2e81-271a-4a12-baf7-b2f93c6b7dd5'`)).rows;
    const remainingHalalLinks = (await client.query(`SELECT entity_id FROM public.universal_document_links WHERE document_id = '3f5e2e81-271a-4a12-baf7-b2f93c6b7dd5'`)).rows;
    assert.equal(remainingHalalMaps.length, 2);
    assert.equal(remainingHalalLinks.length, 2);

    // 2e. Apply rollback migration and verify exact restoration
    const rollbackSql = fs.readFileSync('supabase/migrations_archive/local_only_legacy/20261208100000_universal_document_bank_redesign.rollback.sql', 'utf8');
    await client.query(rollbackSql);
    const afterRollback = await countState();
    assert.deepEqual(afterRollback, before);

    const viewPermsAfterRollback = (await client.query(`
      SELECT
        has_table_privilege('anon', 'public.vw_universal_document_bank', 'SELECT') AS anon_select,
        has_table_privilege('authenticated', 'public.vw_universal_document_bank', 'SELECT') AS auth_select,
        has_table_privilege('authenticated', 'public.vw_universal_document_bank', 'DELETE') AS auth_delete
    `)).rows[0];
    assert.equal(viewPermsAfterRollback.anon_select, false);
    assert.equal(viewPermsAfterRollback.auth_select, true);
    assert.equal(viewPermsAfterRollback.auth_delete, false);
  } finally {
    if (client) await client.end().catch(() => {});
    if (started) {
      execFileSync('pg_ctl', ['-D', tmpDir, 'stop', '-m', 'immediate'], { stdio: 'pipe' });
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
