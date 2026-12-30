import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const repoRoot = path.resolve('.');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

async function importTsModule(relPath) {
  const fullPath = path.join(repoRoot, relPath);
  const src = fs.readFileSync(fullPath, 'utf8');
  const transpiled = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: fullPath,
  }).outputText;

  // Stub relative imports used only by sibling helpers not exercised here
  const patched = transpiled.replace(
    /import\s+[\s\S]*?from\s+['"](\.\.?\/[^'"]+)['"];?/g,
    (match, spec) => {
      if (spec.includes('pricingService')) {
        return `const CANONICAL_FCL_DEFAULTS = { insurance_percent: 0.5 }; const calculateCanonicalFCLFromSource = () => ({ purchasePriceUsdPerKg: 0, landedCostUsd: 0, suggestedQuoteUsd: 0, quotePrice: 0, totalQuoteAmount: 0 });`;
      }
      if (spec.includes('emailFormatting')) {
        return `const DEFAULT_CUSTOMER_LEAD_TIME = '2-3 months';`;
      }
      return match;
    },
  );
  const url = `data:text/javascript;base64,${Buffer.from(patched, 'utf8').toString('base64')}`;
  return import(url);
}

test('PricingWorksheet: handleSaveCorrection preserves Requested Make, checks DB errors, and patches raw_result', () => {
  const src = readSrc('src/pages/PricingWorksheet.tsx');
  const start = src.indexOf('const handleSaveCorrection = async');
  assert.ok(start > 0, 'handleSaveCorrection must exist');
  const end = src.indexOf('// Calculate Next Check time in WIB', start);
  assert.ok(end > start, 'handleSaveCorrection end marker must exist');
  const body = src.slice(start, end);

  // Never overwrite crm_inquiries.supplier_name (Requested Make)
  assert.doesNotMatch(body, /supplier_name\s*:/, 'handleSaveCorrection must not write supplier_name to crm_inquiries');

  // Checks Supabase errors before updating local state
  assert.match(body, /const\s*\{\s*error:\s*inqErr\s*\}\s*=\s*await\s+supabase/, 'must check crm_inquiries error');
  assert.match(body, /const\s*\{\s*error:\s*optErr\s*\}\s*=\s*await\s+supabase/, 'must check pricing option error');
  assert.match(body, /const\s*\{\s*error:\s*revErr\s*\}\s*=\s*await\s+supabase/, 'must check AI review error');
  assert.match(body, /if\s*\(\s*inqErr\s*\)\s*\{[\s\S]*?throw\s+new\s+Error/, 'must throw on crm_inquiries error');
  assert.match(body, /if\s*\(\s*optErr\s*\)\s*\{[\s\S]*?throw\s+new\s+Error/, 'must throw on pricing option error');
  assert.match(body, /if\s*\(\s*revErr\s*\)\s*\{[\s\S]*?throw\s+new\s+Error/, 'must throw on AI review error');

  // Updates raw_result extractionRows/pricing_rows so refresh never restores stale AI make
  assert.match(body, /extractionRows:\s*patchOfferBlockArray/, 'must patch raw_result.extractionRows');
  assert.match(body, /pricing_rows:\s*patchOfferBlockArray/, 'must patch raw_result.pricing_rows');

  // Local updateRow happens AFTER DB writes succeed
  const lastRevWriteIdx = body.lastIndexOf(".from('kunal_ai_email_reviews')");
  const updateRowIdx = body.lastIndexOf('updateRow(rowId, patch);');
  assert.ok(updateRowIdx > lastRevWriteIdx, 'updateRow must run after DB persistence succeeds');
});

test('PricingWorksheet: removes duplicate Supplier column/field and forbids sender/Requested Make fallbacks', () => {
  const src = readSrc('src/pages/PricingWorksheet.tsx');

  // No duplicate Supplier header or Supplier Name input
  assert.doesNotMatch(src, /<th[^>]*>\s*SUPPLIER\s*<\/th>/, 'duplicate SUPPLIER column header must be removed');
  assert.doesNotMatch(src, /<FloatingField\s+label="Supplier Name"/, 'duplicate Supplier Name input must be removed');

  // No fallback to inq.supplier_name or rev.from_email for offered make / supplier
  assert.doesNotMatch(src, /selectedOpt\?\.offered_make\s*\|\|\s*selectedOpt\?\.supplier\s*\|\|\s*inq\.supplier_name/);
  assert.doesNotMatch(src, /block\.supplier_name\s*\|\|\s*rev\.from_email/);
  assert.doesNotMatch(src, /supplierName:\s*rev\.from_email/);

  // Placeholder communicates missing Offered Make cleanly
  assert.match(src, /placeholder="Make not provided"/);
});

test('KunalEmailEvidenceDrawer: removes duplicate Supplier field and never substitutes Requested Make', () => {
  const src = readSrc('src/components/pricing/KunalEmailEvidenceDrawer.tsx');

  assert.doesNotMatch(src, /editSupplierName/, 'editSupplierName state must be removed');
  assert.doesNotMatch(src, /label="Supplier Name"/, 'Supplier Name input must be removed');
  assert.doesNotMatch(src, /row\.offeredMake\s*\|\|\s*row\.requestedMake/, 'must not fall back to Requested Make');
  assert.match(src, /Make not provided/, 'must display Make not provided when empty');
  assert.doesNotMatch(src, /Supplier\/Make:/, 'must use Offered Make label instead of Supplier/Make');
  assert.match(src, /Offered Make:/, 'extracted offers list must label Offered Make');

  // Consolidated single-screen workspace guarantees
  assert.match(src, /setEmailPanelPct\(35\)/, 'default email split must be 35%');
  assert.match(src, /setEmailCollapsed/, 'email panel must be collapsible');
  assert.match(src, /cursor-col-resize/, 'email panel divider must be drag-resizable');
  assert.match(src, /calculateCanonicalPricing/, 'comparison table must reuse canonical pricing engine');
  assert.match(src, /Manufacturer Offers Comparison/, 'side-by-side comparison table must exist');
  assert.match(src, /syncedRowKeyRef/, 'previewing attachments must not reset unsaved edits');
  assert.match(src, /isSaving \? 'Saving\.\.\.' : 'Save'/, 'sticky bottom bar must include Save');
  assert.match(src, /<span>Review<\/span>/, 'sticky bottom bar must include Review');
  assert.match(src, /<span>Approve<\/span>/, 'sticky bottom bar must include Approve');
});

test('ManufacturerOptionsManagerModal: never overwrites crm_inquiries.supplier_name and uses Offered Make', () => {
  const src = readSrc('src/components/pricing/ManufacturerOptionsManagerModal.tsx');

  const patchIdx = src.indexOf('const inqPatch:');
  assert.ok(patchIdx > 0, 'inqPatch must exist');
  const patchSlice = src.slice(patchIdx, patchIdx + 400);
  assert.doesNotMatch(patchSlice, /supplier_name\s*:/, 'must not overwrite crm_inquiries.supplier_name');
  assert.doesNotMatch(src, /Sup:\s*\{supName\}/, 'separate Sup: subline must be removed');
  assert.match(src, /Offered Make \*/, 'input label must be Offered Make *');
});

test('KunalPricingInbox: clears duplicate supplier_name write and removes duplicate Supplier input', () => {
  const src = readSrc('src/components/pricing/KunalPricingInbox.tsx');

  assert.doesNotMatch(src, /supplier_name:\s*off\.supplierName\.trim\(\)/, 'must not persist off.supplierName');
  assert.match(src, /supplier_name:\s*null,/, 'must explicitly write supplier_name: null');
  assert.doesNotMatch(src, /placeholder="Supplier"/, 'duplicate Supplier input must be removed');
});

test('supplierQuotationExtractor: never extracts email sender (e.g. Devan Shubham) as manufacturer/supplier', async () => {
  const mod = await importTsModule('src/utils/supplierQuotationExtractor.ts');
  const { buildSupplierQuotationDrafts } = mod;

  // Case 1: Sender is internal coordinator Devan Shubham; no make in body
  const draftNoMake = buildSupplierQuotationDrafts({
    fromName: 'Devan Shubham',
    fromEmail: 'devan@avira.co.id',
    subject: 'Price update',
    emailBody: 'Product: Paracetamol BP\nPrice: INR 420/kg',
    parsedRows: [
      {
        product_name: 'Paracetamol BP',
        offered_make: '',
        source_price: 420,
        source_currency: 'INR',
        unit: 'KG',
      },
    ],
  });

  assert.equal(draftNoMake.supplierName, '', 'supplierName must remain empty (never sender name)');
  assert.equal(draftNoMake.supplierContact, 'devan@avira.co.id', 'sender preserved as email evidence only');
  assert.equal(draftNoMake.products.length, 1);
  assert.equal(draftNoMake.products[0].offers.length, 1);
  assert.equal(draftNoMake.products[0].offers[0].offeredMake, '', 'missing make must stay empty (not Devan Shubham)');
  assert.equal(draftNoMake.products[0].offers[0].supplierName, '', 'offer supplierName must stay empty');

  // Case 2: Explicit Offered Make in email body while sender is Devan Shubham
  const draftWithMake = buildSupplierQuotationDrafts({
    fromName: 'Devan Shubham',
    fromEmail: 'devan@avira.co.id',
    subject: 'Price update',
    emailBody: 'Product: Paracetamol BP\nMake: Manufacturer B\nPrice: INR 420/kg',
    parsedRows: [
      {
        product_name: 'Paracetamol BP',
        offered_make: 'Manufacturer B',
        source_price: 420,
        source_currency: 'INR',
        unit: 'KG',
      },
    ],
  });

  assert.equal(draftWithMake.products[0].offers[0].offeredMake, 'Manufacturer B');
  assert.equal(draftWithMake.products[0].offers[0].supplierName, '');
  assert.equal(draftWithMake.products[0].offers[0].supplierContact, 'devan@avira.co.id');
});
