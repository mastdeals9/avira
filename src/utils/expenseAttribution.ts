export type ExpenseForType = 'employee' | 'department' | 'general';

export interface StaffMasterOption {
  id: string;
  full_name: string;
  department?: string | null;
  status?: string | null;
}

export interface ExpenseAttributionRecord {
  expense_for_type?: ExpenseForType | string | null;
  expense_for_staff_id?: string | null;
  expense_for_department?: string | null;
  staff_id?: string | null;
}

export interface ResolvedExpenseAttribution {
  kind: 'employee' | 'department' | 'general' | 'not_recorded';
  staffId: string | null;
  staffName: string | null;
  department: string | null;
  label: string;
  source: 'explicit' | 'legacy_staff' | 'none';
}

export function extractDepartmentsFromStaff(staffList: StaffMasterOption[]): string[] {
  const seen = new Set<string>();
  const activeFirst = [...staffList].sort((a, b) => {
    const aActive = (a.status || 'active') === 'active' ? 0 : 1;
    const bActive = (b.status || 'active') === 'active' ? 0 : 1;
    if (aActive !== bActive) return aActive - bActive;
    return (a.department || '').localeCompare(b.department || '');
  });

  for (const s of activeFirst) {
    const dept = (s.department || '').trim();
    if (dept) seen.add(dept);
  }
  return Array.from(seen).sort((a, b) => a.localeCompare(b));
}

export function resolveExpenseAttribution(
  record: ExpenseAttributionRecord,
  staffById: Map<string, StaffMasterOption> | Record<string, StaffMasterOption>
): ResolvedExpenseAttribution {
  const lookup = (id: string | null | undefined): StaffMasterOption | undefined => {
    if (!id) return undefined;
    return staffById instanceof Map ? staffById.get(id) : staffById[id];
  };

  const rawType = (record.expense_for_type || '').trim();

  if (rawType === 'employee' && record.expense_for_staff_id) {
    const staff = lookup(record.expense_for_staff_id);
    const staffName = staff?.full_name || 'Employee';
    const department =
      (record.expense_for_department || '').trim() ||
      (staff?.department || '').trim() ||
      null;
    return {
      kind: 'employee',
      staffId: record.expense_for_staff_id,
      staffName,
      department,
      label: department ? `${staffName} (${department})` : staffName,
      source: 'explicit',
    };
  }

  if (rawType === 'department' && (record.expense_for_department || '').trim()) {
    const department = (record.expense_for_department || '').trim();
    return {
      kind: 'department',
      staffId: null,
      staffName: null,
      department,
      label: department,
      source: 'explicit',
    };
  }

  if (rawType === 'general') {
    return {
      kind: 'general',
      staffId: null,
      staffName: null,
      department: null,
      label: 'General / Shared',
      source: 'explicit',
    };
  }

  // Legacy fallback: Finance Expenses that already have staff_id without explicit expense_for_type.
  // Never double-counts because explicit expense_for_* above always takes precedence.
  if (!rawType && record.staff_id) {
    const staff = lookup(record.staff_id);
    const staffName = staff?.full_name || 'Employee';
    const department = (staff?.department || '').trim() || null;
    return {
      kind: 'employee',
      staffId: record.staff_id,
      staffName,
      department,
      label: department ? `${staffName} (${department})` : staffName,
      source: 'legacy_staff',
    };
  }

  return {
    kind: 'not_recorded',
    staffId: null,
    staffName: null,
    department: null,
    label: 'Not Recorded',
    source: 'none',
  };
}

export function buildExpenseForPayload(params: {
  expenseForType: ExpenseForType | '';
  expenseForStaffId: string;
  expenseForDepartment: string;
  staffList: StaffMasterOption[];
  reusedStaffId?: string | null;
}): {
  expense_for_type: ExpenseForType | null;
  expense_for_staff_id: string | null;
  expense_for_department: string | null;
} {
  const { expenseForType, expenseForStaffId, expenseForDepartment, staffList, reusedStaffId } = params;

  if (reusedStaffId) {
    const staff = staffList.find((s) => s.id === reusedStaffId);
    const deptSnapshot = (staff?.department || '').trim() || null;
    return {
      expense_for_type: 'employee',
      expense_for_staff_id: reusedStaffId,
      expense_for_department: deptSnapshot,
    };
  }

  if (expenseForType === 'employee' && expenseForStaffId) {
    const staff = staffList.find((s) => s.id === expenseForStaffId);
    const deptSnapshot =
      (expenseForDepartment || '').trim() ||
      (staff?.department || '').trim() ||
      null;
    return {
      expense_for_type: 'employee',
      expense_for_staff_id: expenseForStaffId,
      expense_for_department: deptSnapshot,
    };
  }

  if (expenseForType === 'department' && expenseForDepartment.trim()) {
    return {
      expense_for_type: 'department',
      expense_for_staff_id: null,
      expense_for_department: expenseForDepartment.trim(),
    };
  }

  if (expenseForType === 'general') {
    return {
      expense_for_type: 'general',
      expense_for_staff_id: null,
      expense_for_department: null,
    };
  }

  return {
    expense_for_type: null,
    expense_for_staff_id: null,
    expense_for_department: null,
  };
}

export function matchesExpenseForFilter(
  record: ExpenseAttributionRecord,
  filterValue: string,
  staffById: Map<string, StaffMasterOption> | Record<string, StaffMasterOption>
): boolean {
  if (!filterValue || filterValue === 'all') return true;
  const resolved = resolveExpenseAttribution(record, staffById);
  if (filterValue === 'not_recorded') return resolved.kind === 'not_recorded';
  if (filterValue === 'general') return resolved.kind === 'general';
  if (filterValue.startsWith('employee:')) {
    const targetStaffId = filterValue.slice('employee:'.length);
    return resolved.kind === 'employee' && resolved.staffId === targetStaffId;
  }
  if (filterValue.startsWith('department:')) {
    const targetDept = filterValue.slice('department:'.length);
    return (
      (resolved.kind === 'department' || resolved.kind === 'employee') &&
      (resolved.department || '') === targetDept
    );
  }
  return true;
}

export interface ExpenseForSummaryRow {
  key: string;
  label: string;
  kind: ResolvedExpenseAttribution['kind'];
  count: number;
  totalAmount: number;
}

export function summarizeByExpenseFor<T extends ExpenseAttributionRecord>(
  records: T[],
  getAmount: (record: T) => number,
  staffById: Map<string, StaffMasterOption> | Record<string, StaffMasterOption>
): ExpenseForSummaryRow[] {
  const buckets = new Map<string, ExpenseForSummaryRow>();
  for (const r of records) {
    const resolved = resolveExpenseAttribution(r, staffById);
    const key =
      resolved.kind === 'employee'
        ? `employee:${resolved.staffId}`
        : resolved.kind === 'department'
          ? `department:${resolved.department}`
          : resolved.kind;
    const existing = buckets.get(key);
    const amt = Number(getAmount(r) || 0);
    if (existing) {
      existing.count += 1;
      existing.totalAmount += amt;
    } else {
      buckets.set(key, {
        key,
        label: resolved.label,
        kind: resolved.kind,
        count: 1,
        totalAmount: amt,
      });
    }
  }
  return Array.from(buckets.values()).sort((a, b) => b.totalAmount - a.totalAmount);
}

export interface ActivePettyCashBookOption {
  id: string;
  name: string;
}

export function resolvePettyCashBookForCashOut(
  activeBooks: ActivePettyCashBookOption[],
  selectedBookId: string | null | undefined
): { ok: true; bookId: string } | { ok: false; error: string } {
  if (!activeBooks || activeBooks.length === 0) {
    return {
      ok: false,
      error:
        'No active Petty Cash book is configured. Please configure an active Petty Cash book before recording a cash expense.',
    };
  }
  if (activeBooks.length === 1) {
    return { ok: true, bookId: activeBooks[0].id };
  }
  const trimmed = (selectedBookId || '').trim();
  if (!trimmed || !activeBooks.some((b) => b.id === trimmed)) {
    return { ok: false, error: 'Please select an active Petty Cash Book.' };
  }
  return { ok: true, bookId: trimmed };
}
