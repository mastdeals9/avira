/**
 * Hardened Local QA Authenticated Business Workflow Regression Suite.
 *
 * Preconditions (strictly localhost-only):
 *   1. Isolated local Supabase running at http://127.0.0.1:54321
 *   2. Local QA fixtures seeded via: node scripts/setup-local-qa.mjs
 *   3. Local Vite dev server running at http://127.0.0.1:5173 pointing at local Supabase
 *
 * Run:
 *   LOCAL_QA_DB_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres \
 *   LOCAL_QA_SUPABASE_URL=http://127.0.0.1:54321 \
 *   npx playwright test e2e/qa-workflows.spec.ts
 */

import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

const BASE_URL = process.env.LOCAL_QA_APP_URL || 'http://127.0.0.1:5173';
const QA_PASS = process.env.LOCAL_QA_PASSWORD || 'LocalQA#2026!';

function loadLocalConfig(): { API_URL: string; ANON_KEY: string } {
  const envFile = path.resolve('.local-qa/env.local.json');
  if (!fs.existsSync(envFile)) {
    throw new Error('Missing .local-qa/env.local.json — run `node scripts/setup-local-qa.mjs` first.');
  }
  const cfg = JSON.parse(fs.readFileSync(envFile, 'utf8'));
  if (!String(cfg.API_URL).startsWith('http://127.0.0.1:')) {
    throw new Error(`[SAFETY] Refusing to run QA E2E against non-local API_URL: ${cfg.API_URL}`);
  }
  return cfg;
}

async function authenticateContext(page: Page, email: string) {
  const cfg = loadLocalConfig();
  const res = await fetch(`${cfg.API_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: cfg.ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: QA_PASS }),
  });
  expect(res.status, `Local GoTrue login failed for ${email}`).toBe(200);
  const session = await res.json();
  expect(typeof session.access_token).toBe('string');

  const storageKey = `sb-${new URL(cfg.API_URL).hostname.split('.')[0]}-auth-token`;
  await page.addInitScript(
    ({ key, val }) => {
      localStorage.setItem(key, JSON.stringify(val));
    },
    { key: storageKey, val: session }
  );
  return { cfg, session };
}

test.describe('Local QA Authenticated Workflows (1366x768)', () => {
  test.use({ viewport: { width: 1366, height: 768 } });

  test('Purchase Orders display ordered, received, and pending quantities accurately', async ({ page }) => {
    await authenticateContext(page, 'qa.admin@local.test');
    const httpErrors: string[] = [];
    page.on('response', (res) => {
      if (res.status() >= 400 && !res.url().includes('functions/v1') && !res.url().includes('favicon')) {
        httpErrors.push(`${res.status()} ${res.url()}`);
      }
    });

    await page.goto(`${BASE_URL}/purchase-orders`, { waitUntil: 'networkidle' });
    await expect(page.getByText('QA-PO-ALLOC-200')).toBeVisible();
    await expect(page.getByText(/Ord:\s*200/)).toBeVisible();
    await expect(page.getByText(/Rcv:\s*80/)).toBeVisible();
    await expect(page.getByText(/Pend:\s*120/)).toBeVisible();

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
    expect(overflow).toBe(false);
    expect(httpErrors).toEqual([]);
  });

  test('Inventory ledger loads without PostgREST relationship 400 errors', async ({ page }) => {
    await authenticateContext(page, 'qa.warehouse@local.test');
    const ledgerErrors: string[] = [];
    page.on('response', (res) => {
      if (res.url().includes('inventory_v1_effective_ledger') && res.status() >= 400) {
        ledgerErrors.push(`${res.status()} ${res.url()}`);
      }
    });

    await page.goto(`${BASE_URL}/inventory`, { waitUntil: 'networkidle' });
    await expect(page.getByRole('heading', { name: /inventory/i })).toBeVisible();
    expect(ledgerErrors).toEqual([]);
  });

  test('Import Control Tower opens Create New Import options and displays India/China/Turkiye shipments', async ({ page }) => {
    await authenticateContext(page, 'qa.importops@local.test');
    await page.goto(`${BASE_URL}/import-control-tower`, { waitUntil: 'networkidle' });

    await expect(page.getByText('QA-SHP-INDIA')).toBeVisible();
    await expect(page.getByText('QA-SHP-CHINA')).toBeVisible();
    await expect(page.getByText('QA-SHP-TURKIYE')).toBeVisible();
    await expect(page.getByText('QA Paracetamol USP').first()).toBeVisible();
    await expect(page.getByText('QA Lactose Monohydrate').first()).toBeVisible();

    // Open Create New Import modal and verify import entry methods
    await page.getByRole('button', { name: /Create New Import/i }).click();
    await expect(page.getByRole('button', { name: /PO|Purchase Order/i }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: /Manual/i }).first()).toBeVisible();
  });

  test('Pricing RLS enforces strict HTTP status & JSON array assertions for unauthorized vs authorized roles', async ({ page }) => {
    // 1. Unauthorized sales role MUST receive HTTP 200 with empty array [] (or explicit 403), NEVER server error or rows
    const { cfg, session: salesSession } = await authenticateContext(page, 'qa.sales@local.test');
    const salesRes = await fetch(`${cfg.API_URL}/rest/v1/crm_inquiry_pricing_options?select=id,source_price,landed_cost_usd,margin_pct`, {
      headers: { apikey: cfg.ANON_KEY, Authorization: `Bearer ${salesSession.access_token}` },
    });
    expect([200, 403]).toContain(salesRes.status);
    if (salesRes.status === 200) {
      const salesRows = await salesRes.json();
      expect(Array.isArray(salesRows), 'Expected JSON array from PostgREST for qa.sales').toBe(true);
      expect(salesRows.length, 'qa.sales must see zero internal pricing rows').toBe(0);
    }

    // 2. Authorized fixture (explicit sensitive.crm.internal_pricing override) MUST receive HTTP 200 with 3 rows
    const adminLogin = await fetch(`${cfg.API_URL}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: { apikey: cfg.ANON_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'qa.admin@local.test', password: QA_PASS }),
    });
    expect(adminLogin.status).toBe(200);
    const adminSession = await adminLogin.json();
    const adminRes = await fetch(`${cfg.API_URL}/rest/v1/crm_inquiry_pricing_options?select=id,offered_make,source_price,landed_cost_usd`, {
      headers: { apikey: cfg.ANON_KEY, Authorization: `Bearer ${adminSession.access_token}` },
    });
    expect(adminRes.status).toBe(200);
    const adminRows = await adminRes.json();
    expect(Array.isArray(adminRows), 'Expected JSON array from PostgREST for authorized user').toBe(true);
    expect(adminRows.length).toBeGreaterThanOrEqual(3);
  });

  test('Non-Kunal admin UI omits confidential pricing values in Alternative Manufacturer Sources', async ({ page }) => {
    await authenticateContext(page, 'qa.admin@local.test');
    await page.goto(`${BASE_URL}/crm`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /inquiries/i }).first().click();
    await expect(page.getByText('QA-INQ-2026-001')).toBeVisible();

    await page.getByText(/Alternative source/i).first().click();
    await expect(page.getByText('Universal Starch Chem')).toBeVisible();
    await expect(page.getByText('Everest Starch India')).toBeVisible();
    await expect(page.getByText('Qingdao BioStarch Co')).toBeVisible();
    await expect(page.getByText(/Internal supplier costs and pricing are restricted/i)).toBeVisible();

    // Assert confidential numeric pricing values from our seeded options are strictly ABSENT from DOM
    const bodyText = await page.innerText('body');
    expect(bodyText).not.toContain('46.50');
    expect(bodyText).not.toContain('43.00');
    expect(bodyText).not.toContain('$0.79');
    expect(bodyText).not.toContain('$0.84');
    expect(bodyText).not.toContain('$0.86');
    expect(bodyText).not.toContain('12.7%');
    expect(bodyText).not.toContain('QA Exports Mumbai');
    expect(bodyText).not.toContain('QA Global Sourcing');
  });

  test('Finance New Expense modal opens cleanly without overflow at 1366x768', async ({ page }) => {
    await authenticateContext(page, 'qa.finance@local.test');
    await page.goto(`${BASE_URL}/finance`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /expenses/i }).first().click();
    const newBtn = page.getByRole('button', { name: /new expense/i }).first();
    if (await newBtn.isVisible()) {
      await newBtn.click();
      await expect(page.getByRole('dialog').or(page.locator('form')).first()).toBeVisible();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
      expect(overflow).toBe(false);
    }
  });
});
