import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const root = process.cwd();
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

async function loadEmailFormatting() {
  const src = read('src/utils/emailFormatting.ts');
  const transpiled = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  // Replace relative imports with inline stubs for Node test execution
  const stubbed = transpiled
    .replace(/import\s+\{[^}]*\}\s+from\s+['"]\.\.\/types\/company['"];?/g, 'const FALLBACK_COMPANY = { company_name: "PT. Avira Parama Farma", company_address: "Jakarta", company_email: "sales@avira.co.id", company_phone: "+62 21 65832426" };')
    .replace(/import\s+\{[^}]*\}\s+from\s+['"]\.\/crmEmailPersonalization['"];?/g, 'const selectInquiryEmailSubject = ({ originalSubject, generatedFallback }) => originalSubject || generatedFallback; const resolveOriginalInquirySubject = (rows) => rows?.[0]?.mail_subject || null;');

  const dataUrl = `data:text/javascript;base64,${Buffer.from(stubbed, 'utf8').toString('base64')}`;
  return await import(dataUrl);
}

const sampleCompany = {
  company_name: 'PT. Avira Parama Farma',
  company_address: 'Komplek Ruko Metro Sunter Blok A1 NO.15, Jakarta',
  company_email: 'sales@avira.co.id',
  company_phone: '(+62 21) 65832426',
};

const item1 = {
  inquiry_number: 'INQ-26-0180.1',
  aceerp_no: 'ACE-26-0180.1',
  company_name: 'PT. Sanbe Farma',
  product_name: 'Diphenhydramine HCL',
  specification: 'BP / USP',
  supplier_name: 'Supriya',
  quantity: '100 kg',
  created_at: new Date().toISOString(),
  coa_required: true,
  sample_required: false,
  agency_letter_required: false,
  others_required: false,
  remarks: 'Make: Supriya, Urgent requirement',
};

const item2 = {
  inquiry_number: 'INQ-26-0180.2',
  aceerp_no: 'ACE-26-0180.2',
  company_name: 'PT. Sanbe Farma',
  product_name: 'Paracetamol DC 90%',
  specification: 'USP',
  supplier_name: 'Anqiu',
  quantity: '500 kg',
  created_at: new Date().toISOString(),
  coa_required: true,
  sample_required: true,
  agency_letter_required: false,
  others_required: false,
  remarks: 'Direct compression grade',
};

const EXPECTED_HEADERS = [
  'ACE ERP Ref',
  'Customer Name',
  'Product Name',
  'Specification',
  'Make',
  'Quantity',
  'Ageing (Days)',
  'Documents Required',
  'Price',
  'Remarks',
];

test('China sourcing email produces identical HTML table to India for 1 product', async () => {
  const { buildIndiaRfqEmail, buildChinaRfqEmail } = await loadEmailFormatting();

  const indiaHtml = buildIndiaRfqEmail([item1], sampleCompany, 'Kunal (PT. Avira Parama Farma)');
  const chinaHtml = buildChinaRfqEmail([item1], sampleCompany, 'Kunal (PT. Avira Parama Farma)');

  assert.equal(chinaHtml, indiaHtml);
  assert.match(chinaHtml, /<table[^>]*role="presentation"/);
  assert.match(chinaHtml, /background:#073763;color:#ffffff;/);
  for (const h of EXPECTED_HEADERS) {
    assert.ok(chinaHtml.includes(`>${h}</th>`), `Missing header ${h}`);
  }
  assert.equal((chinaHtml.match(/<thead>/g) || []).length, 1);
  assert.equal((chinaHtml.match(/<tbody>/g) || []).length, 1);
  assert.equal((chinaHtml.match(/<tr style="background:/g) || []).length, 1);
});

test('China sourcing email produces identical HTML table to India for 2 products in same enquiry thread', async () => {
  const { buildIndiaRfqEmail, buildChinaRfqEmail } = await loadEmailFormatting();

  const indiaHtml = buildIndiaRfqEmail([item1, item2], sampleCompany, 'Kunal (PT. Avira Parama Farma)');
  const chinaHtml = buildChinaRfqEmail([item1, item2], sampleCompany, 'Kunal (PT. Avira Parama Farma)');

  assert.equal(chinaHtml, indiaHtml);
  assert.equal((chinaHtml.match(/<thead>/g) || []).length, 1);
  assert.equal((chinaHtml.match(/<tr style="background:/g) || []).length, 2);
  assert.ok(chinaHtml.includes('Diphenhydramine HCL'));
  assert.ok(chinaHtml.includes('Paracetamol DC 90%'));
  assert.ok(chinaHtml.includes('ACE-26-0180.1'));
  assert.ok(chinaHtml.includes('ACE-26-0180.2'));
  assert.ok(chinaHtml.includes('COA, Sample'));
});

test('GmailLikeComposer renders China mode in HTML composer surface (not ReactQuill)', () => {
  const composerSrc = read('src/components/crm/GmailLikeComposer.tsx');

  assert.match(
    composerSrc,
    /\{\(mode === 'price' \|\| mode === 'followup' \|\| mode === 'india' \|\| mode === 'china'\) \? \(\s*<div className="crm-html-composer">/
  );
});

test('SourcingOutbox uses buildChinaRfqEmail HTML table and HTML preview for China route', () => {
  const outboxSrc = read('src/pages/SourcingOutbox.tsx');

  assert.match(outboxSrc, /buildChinaRfqEmail/);
  assert.match(outboxSrc, /return buildChinaRfqEmail\(rows, companyCo\)/);
  assert.doesNotMatch(outboxSrc, /Hi China Team,/);
  assert.doesNotMatch(outboxSrc, /\.replace\(\/\\n\/g,\s*'<br\/>'\)/);
});
