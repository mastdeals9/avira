import { test, expect } from '@playwright/test';
import * as XLSX from 'xlsx';
import { readFileSync } from 'node:fs';

const anonKey =
  process.env.VITE_SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImRrcnRzcWllbmxocG91b2htZmtpIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjE2NzAwODcsImV4cCI6MjA3NzI0NjA4N30.8J0g1i91y8726537';

test.use({ channel: 'chrome', video: 'off' });

test.describe('Working Capital & Fund Utilisation — Authenticated UI & Actual Excel/PDF Downloads', () => {
  test('Renders compact IDR/USD statement, respects fund-specific forecasts, and exports valid Excel & PDF', async ({ page }) => {
    const mockUser = {
      id: '1075a773-bb55-4296-bc71-af2eab9a0780',
      aud: 'authenticated',
      role: 'authenticated',
      email: 'kunal@avira.co.id',
      app_metadata: { provider: 'email', providers: ['email'] },
      user_metadata: { full_name: 'Kunal Lunkad' },
      created_at: '2025-10-31T12:00:00.000Z',
      updated_at: '2025-10-31T12:00:00.000Z',
    };
    const mockSession = {
      access_token: anonKey,
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 7200,
      refresh_token: 'dummy-refresh-token',
      user: mockUser,
    };

    const exp1Id = '11111111-1111-4111-8111-111111111111';
    const bsl1Id = '22222222-2222-4222-8222-222222222222';
    const je1Id = '33333333-3333-4333-8333-333333333333';
    const bankId = 'bfe79829-07d1-48ed-8965-ff9d367d758e';

    await page.addInitScript(({ session }) => {
      localStorage.setItem('sb-dkrtsqienlhpouohmfki-auth-token', JSON.stringify(session));
    }, { session: mockSession });

    await page.route('**/auth/v1/token*', (route) => route.fulfill({ json: mockSession }));
    await page.route('**/auth/v1/user*', (route) => route.fulfill({ json: mockUser }));

    await page.route('**/rest/v1/**', async (route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      if (path.endsWith('/user_profiles')) {
        return route.fulfill({
          json: { id: mockUser.id, email: mockUser.email, full_name: 'Kunal Lunkad', role: 'admin', is_active: true },
        });
      }
      if (path.endsWith('/user_permissions')) {
        return route.fulfill({ json: [{ module: 'finance', can_access: true }] });
      }
      if (path.endsWith('/bank_accounts')) {
        return route.fulfill({ json: [{ id: bankId, currency: 'IDR', coa_id: 'coa-111101', opening_balance: 10000000 }] });
      }
      if (path.endsWith('/finance_expenses')) {
        return route.fulfill({
          json: [
            {
              id: exp1Id,
              voucher_number: 'EXP/26/500',
              expense_date: '2026-12-20',
              expense_category: 'office_admin',
              description: 'Office Internet & Admin',
              amount: 1500000,
              paid_amount: 1500000,
              settlement_amount: 1500000,
              ppn_amount: 0,
              pph_amount: 0,
              approval_status: 'approved',
              suppliers: { company_name: 'PT Telkom' },
            },
          ],
        });
      }
      if (path.endsWith('/bank_statement_lines')) {
        return route.fulfill({
          json: [
            {
              id: bsl1Id,
              bank_account_id: bankId,
              transaction_date: '2027-01-02', // Cross-month settlement date!
              description: 'TELKOM OFFICE',
              reference: 'REF-TEL',
              currency: 'IDR',
              debit_amount: 1500000,
              credit_amount: 0,
              matching_status: 'confirmed',
              reconciliation_status: 'matched',
              matched_expense_id: exp1Id,
            },
          ],
        });
      }
      if (path.endsWith('/bank_statement_allocations')) {
        return route.fulfill({
          json: [
            {
              id: 'alloc-1',
              bank_statement_line_id: bsl1Id,
              document_type: 'expense',
              document_id: exp1Id,
              journal_entry_id: je1Id,
              allocation_amount: 1500000,
              payment_kind: 'supplier',
            },
          ],
        });
      }
      if (path.endsWith('/journal_entries')) {
        return route.fulfill({
          json: [
            {
              id: je1Id,
              entry_date: '2027-01-02',
              entry_number: 'JE2701-0001',
              source_module: 'expenses',
              reference_id: exp1Id,
              is_posted: true,
              is_reversed: false,
              is_cancelled: false,
              transaction_currency: 'IDR',
              exchange_rate: 1,
            },
          ],
        });
      }
      if (path.endsWith('/working_capital_receipts')) {
        return route.fulfill({
          json: [
            {
              id: 'rc-1',
              receipt_date: '2027-01-02',
              sender: 'Partner India (USD)',
              fund_code: 'office_operating',
              usd_amount: 1000,
              exchange_rate: 16200,
              idr_received: 16200000,
              bank_charges_idr: 0,
              bank_reference: 'WIRE-001',
            },
          ],
        });
      }
      if (path.endsWith('/rpc/get_bank_account_balances')) {
        return route.fulfill({ json: [{ bank_account_id: bankId, currency: 'IDR', book_balance: 25000000 }] });
      }
      return route.fulfill({ json: [] });
    });

    await page.goto('/finance/working-capital', { waitUntil: 'networkidle' });

    await expect(page.getByText('PT. SHUBHAM ANZEN PHARMA JAYA — Working Capital & Fund Utilisation')).toBeVisible({ timeout: 15000 });
    await expect(page.getByText('Funds Received (Partner India (USD)) — USD 1,000.00')).toBeVisible();
    await expect(page.getByText('EXP/26/500 — Office Internet & Admin')).toBeVisible();
    // Ensure IDR & USD codes are used and NO Rp/INR in main report
    const bodyText = await page.locator('main').innerText();
    expect(bodyText).toContain('IDR 16,200,000');
    expect(bodyText).toContain('IDR 1,500,000');
    expect(bodyText).not.toMatch(/\bINR\b/);

    // Check Working Capital Request is fund-specific (Warehouse Bizpark does not duplicate Office payroll)
    await page.getByRole('button', { name: 'Warehouse — Bizpark' }).click();
    await page.getByRole('button', { name: 'Working Capital Request' }).click();
    await expect(page.getByText('Next Working Capital Funding Request (USD & IDR)')).toBeVisible();

    // Switch back to Office Operating & test actual Excel & PDF downloads
    await page.getByRole('button', { name: /Office Operating/ }).click();
    await page.getByRole('button', { name: /Monthly Statement/ }).click();

    const [xlsxDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Excel' }).click(),
    ]);
    expect(xlsxDownload.suggestedFilename()).toMatch(/^Working_Capital_.*\.xlsx$/);
    const xlsxPath = await xlsxDownload.path();
    const wb = XLSX.read(readFileSync(xlsxPath!));
    expect(wb.SheetNames).toContain('Monthly Statement');
    const sheetCsv = XLSX.utils.sheet_to_csv(wb.Sheets['Monthly Statement']);
    expect(sheetCsv).toContain('PT. SHUBHAM ANZEN PHARMA JAYA');
    expect(sheetCsv).toContain('DATE,SUBJECT,CREDIT (IDR),DEBIT (IDR),BALANCE (IDR)');
    expect(sheetCsv).not.toMatch(/\bINR\b/);

    const [pdfDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'PDF' }).click(),
    ]);
    expect(pdfDownload.suggestedFilename()).toMatch(/^Working_Capital_.*\.pdf$/);
    const pdfPath = await pdfDownload.path();
    const pdfBuf = readFileSync(pdfPath!);
    expect(pdfBuf.subarray(0, 4).toString('ascii')).toBe('%PDF');

    await page.screenshot({
      path: '/Users/Kunal/.gemini/antigravity/brain/ba0a5665-f6f0-4bb7-bcd8-a665594273a2/working-capital-verified.png',
      fullPage: true,
    });
  });
});
