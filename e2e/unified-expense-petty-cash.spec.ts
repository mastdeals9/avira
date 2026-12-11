import { test, expect } from '@playwright/test';

const anonKey =
  process.env.VITE_SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImRrcnRzcWllbmxocG91b2htZmtpIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjE2NzAwODcsImV4cCI6MjA3NzI0NjA4N30.8J0g1i91y8726537';

test.use({ channel: 'chrome', video: 'off' });

async function setupFinanceMocks(page: import('@playwright/test').Page) {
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

  await page.route('**/rest/v1/**', async (route) => {
    await route.fulfill({ json: [] });
  });
  await page.route('**/auth/v1/token*', async (route) => {
    await route.fulfill({ json: mockSession });
  });
  await page.route('**/auth/v1/user*', async (route) => {
    await route.fulfill({ json: mockUser });
  });
  await page.route('**/rest/v1/user_permissions*', async (route) => {
    await route.fulfill({ json: [{ module: 'finance', can_access: true }] });
  });
  await page.route('**/rest/v1/user_profiles*', async (route) => {
    await route.fulfill({
      json: { id: mockUser.id, email: mockUser.email, full_name: 'Kunal Lunkad', role: 'admin', is_active: true },
    });
  });
  await page.route('**/rest/v1/expense_categories*', async (route) => {
    await route.fulfill({
      json: [
        { id: 'cat-1', category_key: 'office_supplies', name: 'Office Supplies', category_type: 'admin', tax_behavior: 'standard', requires_container: false, allows_account_override: false, parent_id: null, coa_account_id: 'coa-1', sort_order: 1, is_posting_category: true, is_active: true },
        { id: 'cat-2', category_key: 'travel', name: 'Travel & Conveyance', category_type: 'operations', tax_behavior: 'standard', requires_container: false, allows_account_override: false, parent_id: null, coa_account_id: 'coa-1', sort_order: 2, is_posting_category: true, is_active: true },
        { id: 'cat-3', category_key: 'staff_welfare', name: 'Staff Welfare', category_type: 'staff', tax_behavior: 'standard', requires_container: false, allows_account_override: false, parent_id: null, coa_account_id: 'coa-1', sort_order: 3, is_posting_category: true, is_active: true },
        { id: 'cat-4', category_key: 'other', name: 'Other', category_type: 'admin', tax_behavior: 'standard', requires_container: false, allows_account_override: false, parent_id: null, coa_account_id: 'coa-1', sort_order: 4, is_posting_category: true, is_active: true },
      ],
    });
  });
  await page.route('**/rest/v1/finance_expense_categories*', async (route) => {
    await route.fulfill({
      json: [
        { id: 'cat-1', code: 'office_supplies', name: 'Office Supplies', parent_group: 'Admin', sort_order: 1, is_active: true },
        { id: 'cat-2', code: 'travel', name: 'Travel & Conveyance', parent_group: 'Operations', sort_order: 2, is_active: true },
        { id: 'cat-3', code: 'staff_welfare', name: 'Staff Welfare', parent_group: 'Staff', sort_order: 3, is_active: true },
        { id: 'cat-other', code: 'other', name: 'Other', parent_group: 'Admin', sort_order: 4, is_active: true },
      ],
    });
  });
  await page.route('**/rest/v1/finance_staff_master*', async (route) => {
    await route.fulfill({
      json: [
        { id: 's-1', full_name: 'Jon Aditya Putra Pratama', department: 'Sales & Marketing', status: 'active' },
        { id: 's-2', full_name: 'Coleen Vanessa Lioe', department: 'Accounts', status: 'active' },
        { id: 's-3', full_name: 'Chintia Benazir Widjaya', department: 'Kepala Gudang', status: 'active' },
      ],
    });
  });
  await page.route('**/rest/v1/petty_cash_books*', async (route) => {
    await route.fulfill({
      json: [
        { id: 'book-1', name: 'General Petty Cash', float_amount: 15000000, current_balance: 15805917, is_active: true },
      ],
    });
  });
  await page.route('**/rest/v1/rpc/get_petty_cash_balance*', async (route) => {
    await route.fulfill({ json: 15805917 });
  });

  await page.addInitScript(({ session, user }) => {
    const projectRef = 'dkrtsqienlhpouohmfki';
    window.localStorage.setItem(`sb-${projectRef}-auth-token`, JSON.stringify(session));
    window.localStorage.setItem(
      'anzen_user_profile_cache',
      JSON.stringify({
        id: user.id,
        email: user.email,
        full_name: 'Kunal Lunkad',
        role: 'admin',
        is_active: true,
      })
    );
  }, { session: mockSession, user: mockUser });
}

test.describe('Unified Finance Expense & Petty Cash Responsive Redesign', () => {
  test('Finance Expense & Petty Cash modals work cleanly across Desktop, Laptop, Tablet, and Mobile', async ({ page }) => {
    test.setTimeout(60000);
    await setupFinanceMocks(page);

    const viewports = [
      { name: 'desktop', width: 1440, height: 900 },
      { name: 'laptop', width: 1280, height: 800 },
      { name: 'tablet', width: 768, height: 1024 },
      { name: 'mobile', width: 390, height: 844 },
    ];

    for (const vp of viewports) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto('/finance/expenses', { waitUntil: 'domcontentloaded' });

      const addExpBtn = page.getByRole('button', { name: /add expense|record expense|new expense/i }).first();
      await expect(addExpBtn).toBeVisible({ timeout: 15000 });
      await addExpBtn.click();

      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      const box = await dialog.boundingBox();
      expect(box).toBeTruthy();
      expect(box!.width).toBeLessThanOrEqual(905);
      expect(box!.width).toBeLessThanOrEqual(vp.width);

      await expect(page.getByTestId('expense-for-selector')).toBeVisible();
      await expect(page.getByTestId('toggle-tax-charges-section')).toBeVisible();
      await expect(page.getByTestId('toggle-payment-section')).toBeVisible();

      // Test Employee attribution selection
      await page.getByTestId('expense-for-type-employee').click();
      await expect(page.getByTestId('expense-for-staff-select')).toBeVisible();
      await page.getByTestId('expense-for-staff-select').selectOption('s-1');

      // Ensure no horizontal overflow
      const overflowExp = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      expect(overflowExp).toBe(false);

      if (vp.name === 'desktop' || vp.name === 'mobile') {
        await page.screenshot({
          path: `/Users/Kunal/.gemini/antigravity/brain/ba0a5665-f6f0-4bb7-bcd8-a665594273a2/expense_modal_${vp.name}.png`,
        });
      }

      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(dialog).toBeHidden();

      // Check Petty Cash modal
      await page.goto('/finance/petty-cash', { waitUntil: 'domcontentloaded' });
      const addPcBtn = page.getByRole('button', { name: 'New', exact: true }).first();
      await expect(addPcBtn).toBeVisible({ timeout: 15000 });
      await addPcBtn.click();

      await expect(dialog).toBeVisible();
      const pcBox = await dialog.boundingBox();
      expect(pcBox).toBeTruthy();
      expect(pcBox!.width).toBeLessThanOrEqual(905);
      expect(pcBox!.width).toBeLessThanOrEqual(vp.width);

      await expect(dialog.getByText('General Petty Cash', { exact: true })).toBeVisible();
      await expect(page.getByText(/For direct bank-paid expenses, use Finance Expenses/i)).toBeVisible();
      await expect(page.getByTestId('expense-for-selector')).toBeVisible();

      // Switch to Cash In / Refund and confirm Expense For is hidden
      await page.locator('select[name="transaction_type"]').selectOption('withdraw');
      await expect(page.getByTestId('expense-for-selector')).toBeHidden();
      await page.locator('select[name="transaction_type"]').selectOption('expense');
      await expect(page.getByTestId('expense-for-selector')).toBeVisible();

      const overflowPc = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      expect(overflowPc).toBe(false);

      if (vp.name === 'desktop' || vp.name === 'mobile') {
        await page.screenshot({
          path: `/Users/Kunal/.gemini/antigravity/brain/ba0a5665-f6f0-4bb7-bcd8-a665594273a2/petty_cash_modal_${vp.name}.png`,
        });
      }

      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    }
  });

  test('Petty Cash blocks Cash Out when zero active books exist and supports manual Paid By custodian', async ({ page }) => {
    await setupFinanceMocks(page);
    await page.route('**/rest/v1/petty_cash_books*', async (route) => {
      await route.fulfill({ json: [] });
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/finance/petty-cash', { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'New', exact: true }).first().click();

    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText('No active Petty Cash book configured')).toBeVisible();

    // Verify manual Paid By custodian toggle works
    await dialog.locator('select[name="paid_by_staff_id"]').selectOption('__manual__');
    await expect(dialog.locator('input[name="paid_by_staff_name"]')).toBeVisible();
    await dialog.locator('input[name="paid_by_staff_name"]').fill('Courier Pak Budi');
    await expect(dialog.locator('input[name="paid_by_staff_name"]')).toHaveValue('Courier Pak Budi');
  });
});
