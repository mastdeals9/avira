import { test, expect } from '@playwright/test';

const anonKey =
  process.env.VITE_SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImRrcnRzcWllbmxocG91b2htZmtpIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjE2NzAwODcsImV4cCI6MjA3NzI0NjA4N30.8J0g1i91y8726537';

test.use({ channel: 'chrome', video: 'off' });

test.describe('Bank Reconciliation Confirm Match — Accrual-Only Settlement & Authoritative Verification', () => {
  test('Routes EXP/26/103 accrual-only allocation through settle_approved_expense_on_bank_only, blocks false success on rejection, prevents duplicate submits, and leaves normal matches unaffected', async ({ page }) => {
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

    const bankId = 'bfe79829-07d1-48ed-8965-ff9d367d758e';
    const bankCoaId = 'eda4928b-2120-4c1c-a4e1-46c9eb7a610d';
    const apCoaId = '21100000-0000-0000-0000-000000002110';
    const expCoaId = '53000000-0000-0000-0000-000000005300';

    const bsl103Id = '57707205-4a0c-444d-beb5-3030d431a4bf';
    const exp103Id = 'd5659823-4713-4a8a-907b-0e125476f14a';
    const jeAccrual103Id = '6c52ec6f-0000-0000-0000-000000000201';
    const jeSettle103Id = '6c52ec6f-0000-4444-8888-000000000999';
    const alloc103Id = '13f5a721-5075-4d0a-bf55-05c073b6e5f9';

    const bslNormalId = '99999999-0000-4444-8888-000000000002';
    const expNormalId = '88888888-0000-4444-8888-000000000002';
    const jeNormalId = '77777777-0000-4444-8888-000000000002';
    const allocNormalId = '66666666-0000-4444-8888-000000000002';

    let settleMode: 'reject_closed_period' | 'accept' = 'reject_closed_period';
    let exp103Settled = false;
    let normalConfirmed = false;
    const settleCalls: any[] = [];
    const linkCalls: any[] = [];

    await page.addInitScript(({ key, session }) => {
      localStorage.setItem('sb-dkrtsqienlhpouohmfki-auth-token', JSON.stringify(session));
      localStorage.setItem('bank_recon_selected_bank', 'bfe79829-07d1-48ed-8965-ff9d367d758e');
      void key;
    }, { key: anonKey, session: mockSession });

    await page.route('**/auth/v1/token*', (route) => route.fulfill({ json: mockSession }));
    await page.route('**/auth/v1/user*', (route) => route.fulfill({ json: mockUser }));

    await page.route('**/rest/v1/**', async (route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      const method = route.request().method();

      if (path.endsWith('/user_profiles')) {
        return route.fulfill({
          json: { id: mockUser.id, email: mockUser.email, full_name: 'Kunal Lunkad', role: 'admin', is_active: true },
        });
      }
      if (path.endsWith('/user_permissions')) {
        return route.fulfill({ json: [{ module: 'finance', can_access: true }] });
      }
      if (path.endsWith('/app_settings')) {
        return route.fulfill({ json: { company_name: 'PT Shubham Anzen Pharma Jaya' } });
      }
      if (path.endsWith('/bank_accounts')) {
        const single = route.request().headers()['accept']?.includes('vnd.pgrst.object+json');
        const row = {
          id: bankId,
          account_name: 'BCA Operational',
          bank_name: 'BCA Bank',
          account_number: '0930 2010 14',
          currency: 'IDR',
          alias: 'BCA IDR',
          opening_balance: 945000,
          opening_balance_date: '2025-01-01',
          coa_id: bankCoaId,
          is_active: true,
        };
        return route.fulfill({ json: single ? row : [row] });
      }
      if (path.endsWith('/rpc/get_bank_account_balances')) {
        return route.fulfill({
          json: [{ bank_account_id: bankId, statement_balance: 10000000, book_balance: 10000000 }],
        });
      }
      if (path.endsWith('/rpc/settle_approved_expense_on_bank_only')) {
        const body = route.request().postDataJSON();
        settleCalls.push(body);
        await new Promise((r) => setTimeout(r, 150));
        if (settleMode === 'reject_closed_period') {
          return route.fulfill({
            status: 400,
            json: { message: 'Accounting period for 2026-02-20 is closed; cannot post settlement journal' },
          });
        }
        exp103Settled = true;
        return route.fulfill({
          json: {
            success: true,
            expense_id: exp103Id,
            bank_statement_line_id: bsl103Id,
            journal_entry_id: jeSettle103Id,
            repaired_allocation_id: alloc103Id,
            entry_number: 'JE2602-SETTLE-103',
            settlement_amount: 5753597,
            pph_amount_preserved: 18000,
            entry_date: '2026-02-20',
          },
        });
      }
      if (path.endsWith('/rpc/link_bank_statement_line')) {
        const body = route.request().postDataJSON();
        linkCalls.push(body);
        if (body.p_bank_line_id === bslNormalId) {
          normalConfirmed = true;
        }
        return route.fulfill({
          json: {
            allocation_amount: 150000,
            bank_total: 150000,
            bank_allocated: 150000,
            bank_remaining: 0,
            document_total: 150000,
            document_allocated: 150000,
            document_remaining: 0,
          },
        });
      }
      if (path.endsWith('/bank_statement_lines')) {
        const idFilter = url.searchParams.get('id');
        const allLines = [
          {
            id: bsl103Id,
            bank_account_id: bankId,
            transaction_date: '2026-02-20',
            description: 'BINTANG SAMUDERA',
            reference: 'BSL-103',
            currency: 'IDR',
            debit_amount: 5753597,
            credit_amount: 0,
            running_balance: 5000000,
            reconciliation_status: 'matched',
            matching_status: 'confirmed',
            manually_unlinked: false,
            notes: null,
            matched_expense_id: exp103Id,
            matched_receipt_id: null,
            matched_payment_id: null,
            matched_fund_transfer_id: null,
            matched_entry_id: jeAccrual103Id,
            matched_petty_cash_id: null,
            matched_tax_payment_id: null,
          },
          {
            id: bslNormalId,
            bank_account_id: bankId,
            transaction_date: '2026-02-21',
            description: 'NORMAL BANK EXPENSE',
            reference: 'BSL-NORM',
            currency: 'IDR',
            debit_amount: 150000,
            credit_amount: 0,
            running_balance: 4850000,
            reconciliation_status: normalConfirmed ? 'matched' : 'needs_review',
            matching_status: normalConfirmed ? 'confirmed' : 'suggested',
            manually_unlinked: false,
            notes: null,
            matched_expense_id: expNormalId,
            matched_receipt_id: null,
            matched_payment_id: null,
            matched_fund_transfer_id: null,
            matched_entry_id: jeNormalId,
            matched_petty_cash_id: null,
            matched_tax_payment_id: null,
          },
        ];
        if (idFilter?.startsWith('eq.')) {
          const targetId = idFilter.slice(3);
          const found = allLines.find((l) => l.id === targetId) || null;
          const single = route.request().headers()['accept']?.includes('vnd.pgrst.object+json');
          return route.fulfill({ json: single ? found : found ? [found] : [] });
        }
        return route.fulfill({ json: allLines });
      }
      if (path.endsWith('/bank_statement_allocations')) {
        const bslFilter = url.searchParams.get('bank_statement_line_id');
        const allocs: any[] = [
          {
            id: alloc103Id,
            bank_statement_line_id: bsl103Id,
            document_type: 'expense',
            document_id: exp103Id,
            journal_entry_id: exp103Settled ? jeSettle103Id : jeAccrual103Id,
            allocation_amount: 5753597,
            payment_kind: 'supplier',
          },
        ];
        if (normalConfirmed) {
          allocs.push({
            id: allocNormalId,
            bank_statement_line_id: bslNormalId,
            document_type: 'expense',
            document_id: expNormalId,
            journal_entry_id: jeNormalId,
            allocation_amount: 150000,
            payment_kind: 'supplier',
          });
        }
        if (bslFilter?.startsWith('eq.')) {
          const target = bslFilter.slice(3);
          return route.fulfill({ json: allocs.filter((a) => a.bank_statement_line_id === target) });
        }
        return route.fulfill({ json: allocs });
      }
      if (path.endsWith('/finance_expenses')) {
        const idFilter = url.searchParams.get('id');
        const exps = [
          {
            id: exp103Id,
            voucher_number: 'EXP/26/103',
            expense_category: 'freight',
            amount: 5753597,
            paid_amount: exp103Settled ? 5753597 : 0,
            description: 'Bintang Samudera Freight',
            expense_date: '2026-02-20',
            approval_status: 'approved',
            pph_amount: 18000,
          },
          {
            id: expNormalId,
            voucher_number: 'EXP/26/200',
            expense_category: 'office_admin',
            amount: 150000,
            paid_amount: 150000,
            description: 'Normal Bank Expense',
            expense_date: '2026-02-21',
            approval_status: 'approved',
            pph_amount: 0,
          },
        ];
        if (idFilter?.startsWith('eq.')) {
          const target = idFilter.slice(3);
          const found = exps.find((e) => e.id === target) || null;
          const single = route.request().headers()['accept']?.includes('vnd.pgrst.object+json');
          return route.fulfill({ json: single ? found : found ? [found] : [] });
        }
        return route.fulfill({ json: exps });
      }
      if (path.endsWith('/journal_entries')) {
        const refFilter = url.searchParams.get('reference_id');
        const allJes = [
          {
            id: jeAccrual103Id,
            source_module: 'expenses',
            reference_id: exp103Id,
            reference_number: 'EXP/26/103',
            description: 'Accrual EXP/26/103',
            entry_date: '2026-02-20',
            entry_number: 'JE2602-0201',
            is_posted: true,
            is_reversed: false,
            is_cancelled: false,
            journal_entry_lines: [
              { account_id: expCoaId, debit: 5753597, credit: 0 },
              { account_id: apCoaId, debit: 0, credit: 5753597 },
            ],
          },
          ...(exp103Settled
            ? [
                {
                  id: jeSettle103Id,
                  source_module: 'expense_settlement',
                  reference_id: exp103Id,
                  reference_number: 'EXP/26/103',
                  description: 'Settlement EXP/26/103',
                  entry_date: '2026-02-20',
                  entry_number: 'JE2602-SETTLE-103',
                  is_posted: true,
                  is_reversed: false,
                  is_cancelled: false,
                  journal_entry_lines: [
                    { account_id: apCoaId, debit: 5753597, credit: 0 },
                    { account_id: bankCoaId, debit: 0, credit: 5753597 },
                  ],
                },
              ]
            : []),
          {
            id: jeNormalId,
            source_module: 'expenses',
            reference_id: expNormalId,
            reference_number: 'EXP/26/200',
            description: 'Normal Bank Expense',
            entry_date: '2026-02-21',
            entry_number: 'JE2602-0202',
            is_posted: true,
            is_reversed: false,
            is_cancelled: false,
            journal_entry_lines: [
              { account_id: expCoaId, debit: 150000, credit: 0 },
              { account_id: bankCoaId, debit: 0, credit: 150000 },
            ],
          },
        ];
        if (refFilter?.startsWith('eq.')) {
          const target = refFilter.slice(3);
          return route.fulfill({ json: allJes.filter((j) => j.reference_id === target) });
        }
        return route.fulfill({ json: allJes });
      }
      if (method === 'GET') {
        return route.fulfill({ json: [] });
      }
      return route.fulfill({ json: {} });
    });

    await page.goto('/finance/bank-reconciliation', { waitUntil: 'networkidle' });

    // 1. EXP/26/103 row must appear under Unreconciled with linked amount 0
    await expect(page.getByText('BINTANG SAMUDERA')).toBeVisible({ timeout: 15000 });
    const bintangRow = page.locator('tr', { hasText: 'BINTANG SAMUDERA' });
    await bintangRow.getByRole('button', { name: 'Review' }).click();

    // 2. Rejected settlement must NOT bypass to link_bank_statement_line, must keep drawer open, and show error
    const drawer = page.locator('div.fixed.inset-0', { hasText: 'Reconciliation Review' });
    await expect(drawer).toBeVisible();
    await drawer.getByRole('button', { name: 'Confirm Match' }).click();

    await expect(drawer.getByText('Settlement / Confirmation Failed')).toBeVisible({ timeout: 10000 });
    await expect(drawer.getByText(/Accounting period for 2026-02-20 is closed/i)).toBeVisible();
    await expect(drawer).toBeVisible();
    expect(settleCalls.length).toBe(1);
    expect(linkCalls.length).toBe(0);

    // 3. Accepted settlement: double-click Confirm Match -> only 1 RPC call in flight, drawer closes, row moves to Reconciled
    settleMode = 'accept';
    const confirmBtn = drawer.getByRole('button', { name: 'Confirm Match' });
    await confirmBtn.click();
    // Attempt a rapid second click while in-flight via DOM click (since the button is disabled)
    await drawer.locator('button', { hasText: /Confirm/ }).evaluate((el: HTMLButtonElement) => el.click()).catch(() => undefined);

    await expect(drawer).toBeHidden({ timeout: 10000 });
    await expect(page.getByText('Match confirmed successfully')).toBeVisible({ timeout: 10000 });
    expect(settleCalls.length).toBe(2);
    expect(settleCalls[1]).toEqual({
      p_expense_id: exp103Id,
      p_bank_statement_line_id: bsl103Id,
      p_settlement_date: '2026-02-20',
      p_payment_reference: 'BSL-103',
    });
    expect(linkCalls.length).toBe(0);

    // 4. Normal bank-GL expense still uses link_bank_statement_line and confirms cleanly
    const normalRow = page.locator('tr', { hasText: 'NORMAL BANK EXPENSE' });
    await expect(normalRow).toBeVisible();
    await normalRow.getByRole('button', { name: 'Review' }).click();
    await expect(drawer).toBeVisible();
    await drawer.getByRole('button', { name: 'Confirm Match' }).click();
    await expect(drawer).toBeHidden({ timeout: 10000 });
    await expect(page.getByText('Match confirmed successfully')).toBeVisible({ timeout: 10000 });
    expect(linkCalls.length).toBe(1);
    expect(linkCalls[0].p_bank_line_id).toBe(bslNormalId);
    expect(linkCalls[0].p_document_type).toBe('expense');
  });
});
