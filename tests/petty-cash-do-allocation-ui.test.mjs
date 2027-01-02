import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

let allocUtilsPromise;
async function loadAllocUtils() {
  if (!allocUtilsPromise) {
    allocUtilsPromise = (async () => {
      const result = await build({
        entryPoints: ['src/utils/expenseAllocation.ts'],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'node',
      });
      return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
    })();
  }
  return allocUtilsPromise;
}

test('Petty Cash DO allocation visibility & summary formatting (Scenarios A-H)', async () => {
  const { shouldShowPettyCashDoAllocation, formatDoAllocationSummary } = await loadAllocUtils();

  // A. Ordinary cash expense with no allocation -> hidden
  for (const categoryType of ['admin', 'staff', 'operations', 'import', 'assets', null, undefined]) {
    assert.equal(
      shouldShowPettyCashDoAllocation({
        transactionType: 'expense',
        categoryType,
        existingAllocationsCount: 0,
        deliveryChallanId: '',
      }),
      false
    );
  }

  // H. Cash-in (withdraw) -> always hidden when no allocation
  assert.equal(
    shouldShowPettyCashDoAllocation({
      transactionType: 'withdraw',
      categoryType: 'sales',
      existingAllocationsCount: 0,
      deliveryChallanId: '',
    }),
    false
  );

  // B. Eligible sales expense with zero allocations -> shown, summary is '0 allocations'
  assert.equal(
    shouldShowPettyCashDoAllocation({
      transactionType: 'expense',
      categoryType: 'sales',
      existingAllocationsCount: 0,
      deliveryChallanId: '',
    }),
    true
  );
  assert.equal(formatDoAllocationSummary([]), '0 allocations');

  // D. Single DO and single product line
  assert.equal(
    formatDoAllocationSummary([{ delivery_challan_id: 'dc-1' }]),
    '1 DO · 1 product line'
  );

  // E. Multiple DOs and product lines
  assert.equal(
    formatDoAllocationSummary([
      { delivery_challan_id: 'dc-1' },
      { delivery_challan_id: 'dc-1' },
      { delivery_challan_id: 'dc-2' },
      { delivery_challan_id: 'dc-3' },
    ]),
    '3 DOs · 4 product lines'
  );

  // F & G. Editing existing transaction with allocations -> shown even if category is non-sales, so existing allocations are preserved
  assert.equal(
    shouldShowPettyCashDoAllocation({
      transactionType: 'expense',
      categoryType: 'operations',
      existingAllocationsCount: 2,
      deliveryChallanId: 'dc-1',
    }),
    true
  );
});

test('PettyCashManager & DoProductExpenseAllocator wire collapsible default-collapsed behavior without clearing allocations', () => {
  const pcSrc = readFileSync(new URL('../src/components/finance/PettyCashManager.tsx', import.meta.url), 'utf8');
  const allocSrc = readFileSync(new URL('../src/components/finance/DoProductExpenseAllocator.tsx', import.meta.url), 'utf8');

  // PettyCashManager checks eligibility and passes collapsible + defaultExpanded (collapsed for new/pending, expanded on approved allocation-only edit)
  assert.match(pcSrc, /shouldShowPettyCashDoAllocation\(/);
  assert.match(pcSrc, /collapsible=\{true\}/);
  assert.match(pcSrc, /defaultExpanded=\{editingTransaction\?\.approval_status === 'approved'\}/);
  // Existing allocations + general overhead are loaded & preserved on save
  assert.match(pcSrc, /sales_order_allocations:\s*combinedAllocations/);

  // DoProductExpenseAllocator defers DO fetching when collapsed and renders Add Allocation / Expand / Collapse controls
  assert.match(allocSrc, /if \(collapsible && !isPanelExpanded\) return;/);
  assert.match(allocSrc, /Add Allocation/);
  assert.match(allocSrc, /Collapse/);
  assert.match(allocSrc, /formatDoAllocationSummary\(allocations\)/);

  // SalesReturnExpenseAllocator supports credit_note & sales_return allocations without delivery_challan_item_id
  const retSrc = readFileSync(new URL('../src/components/finance/SalesReturnExpenseAllocator.tsx', import.meta.url), 'utf8');
  assert.match(retSrc, /Sales Return \/ Credit Note Allocation/);
  assert.match(retSrc, /allocation_type: 'credit_note'/);
  assert.match(retSrc, /allocation_type: 'sales_return'/);
  assert.match(pcSrc, /returnAllocations/);
  assert.match(pcSrc, /General Overhead \(Non-Invoice\)/);
});
