import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalPgClient } from './helpers/localQaDb.mjs';

test('P&L Summary Contra Revenue Harmonization Test (local QA rolled back)', async () => {
  const client = createLocalPgClient();
  await client.connect();
  await client.query('BEGIN;');

  try {
    const { rows: [revAcc] } = await client.query(`SELECT id FROM public.chart_of_accounts WHERE code = '4100' LIMIT 1`);
    const { rows: [retAcc] } = await client.query(`SELECT id FROM public.chart_of_accounts WHERE code = '4300' LIMIT 1`);
    const { rows: [arAcc] } = await client.query(`SELECT id FROM public.chart_of_accounts WHERE code = '1120' LIMIT 1`);
    const { rows: [admin] } = await client.query(`SELECT id FROM public.user_profiles WHERE role = 'admin' LIMIT 1`);
    assert.ok(revAcc && retAcc && arAcc && admin);
    await client.query(`SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true)`, [admin.id]);

    const beforeRes = await client.query(`SELECT * FROM public.get_pnl_summary('2026-05-01'::date, '2026-05-31'::date, 16800)`);
    const revBefore = Number(beforeRes.rows[0].total_revenue);

    // Post +10,000,000 Sales Revenue (4100) and +1,572,375 Sales Returns (4300 contra revenue)
    const { rows: [je] } = await client.query(`
      INSERT INTO public.journal_entries (entry_number, entry_date, description, source_module, is_posted, total_debit, total_credit, created_by)
      VALUES ('JE-QA-CONTRA-4300', '2026-05-15', 'QA Contra Revenue Test', 'manual', true, 10000000, 10000000, $1)
      RETURNING id
    `, [admin.id]);
    await client.query(`
      INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, debit, credit, description)
      VALUES
        ($1, 1, $2, 8427625, 0, 'AR'),
        ($1, 2, $3, 1572375, 0, 'Sales Return 4300'),
        ($1, 3, $4, 0, 10000000, 'Sales Revenue 4100')
    `, [je.id, arAcc.id, retAcc.id, revAcc.id]);

    const afterRes = await client.query(`SELECT * FROM public.get_pnl_summary('2026-05-01'::date, '2026-05-31'::date, 16800)`);
    const revAfter = Number(afterRes.rows[0].total_revenue);
    assert.equal(Number((revAfter - revBefore).toFixed(2)), 8427625.00, 'get_pnl_summary must deduct GL 4300 contra revenue');
  } finally {
    await client.query('ROLLBACK;');
    await client.end();
  }
});

