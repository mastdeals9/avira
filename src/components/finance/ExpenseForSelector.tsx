import { useMemo, useState } from 'react';
import {
  extractDepartmentsFromStaff,
  type ExpenseForType,
  type StaffMasterOption,
} from '../../utils/expenseAttribution';

interface ExpenseForSelectorProps {
  expenseForType: ExpenseForType | '';
  expenseForStaffId: string;
  expenseForDepartment: string;
  staffList: StaffMasterOption[];
  onChange: (next: {
    expense_for_type: ExpenseForType | '';
    expense_for_staff_id: string;
    expense_for_department: string;
  }) => void;
  /** When category's Staff field already identifies the employee, reuse it without asking twice. */
  reusedStaffId?: string | null;
  disabled?: boolean;
  compact?: boolean;
}

export function ExpenseForSelector({
  expenseForType,
  expenseForStaffId,
  expenseForDepartment,
  staffList,
  onChange,
  reusedStaffId,
  disabled = false,
  compact = false,
}: ExpenseForSelectorProps) {
  const [staffSearch, setStaffSearch] = useState('');

  const activeStaff = useMemo(() => {
    const active = staffList.filter((s) => (s.status || 'active') === 'active');
    const selectedInactive =
      expenseForStaffId && !active.some((s) => s.id === expenseForStaffId)
        ? staffList.filter((s) => s.id === expenseForStaffId)
        : [];
    const combined = [...active, ...selectedInactive].sort((a, b) =>
      a.full_name.localeCompare(b.full_name)
    );
    const q = staffSearch.trim().toLowerCase();
    if (!q) return combined;
    return combined.filter(
      (s) =>
        s.full_name.toLowerCase().includes(q) ||
        (s.department || '').toLowerCase().includes(q)
    );
  }, [staffList, expenseForStaffId, staffSearch]);

  const departments = useMemo(() => extractDepartmentsFromStaff(staffList), [staffList]);

  if (reusedStaffId) {
    const matched = staffList.find((s) => s.id === reusedStaffId);
    return (
      <div className="min-w-0">
        <label className="block text-[11px] font-medium text-gray-600 mb-1">
          Expense For
        </label>
        <div className="h-8 px-2.5 flex items-center justify-between rounded border border-blue-200 bg-blue-50/70 text-xs text-blue-900 truncate">
          <span className="truncate">
            {matched
              ? `${matched.full_name}${matched.department ? ` (${matched.department})` : ''}`
              : 'Selected Employee'}
          </span>
          <span className="ml-2 shrink-0 text-[10px] font-medium text-blue-700">
            From Staff
          </span>
        </div>
      </div>
    );
  }

  const handleTypeSelect = (nextType: ExpenseForType | '') => {
    if (disabled) return;
    if (nextType === expenseForType) {
      onChange({ expense_for_type: '', expense_for_staff_id: '', expense_for_department: '' });
      return;
    }
    if (nextType === 'general') {
      onChange({ expense_for_type: 'general', expense_for_staff_id: '', expense_for_department: '' });
      return;
    }
    if (nextType === 'department') {
      onChange({
        expense_for_type: 'department',
        expense_for_staff_id: '',
        expense_for_department: expenseForDepartment || departments[0] || '',
      });
      return;
    }
    onChange({
      expense_for_type: nextType,
      expense_for_staff_id: nextType === 'employee' ? expenseForStaffId : '',
      expense_for_department: '',
    });
  };

  return (
    <div className={`min-w-0 ${compact ? 'space-y-1' : 'space-y-1.5'}`} data-testid="expense-for-selector">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <label className="block text-[11px] font-medium text-gray-600 whitespace-nowrap">
            Expense For <span className="text-gray-400 font-normal">(Optional)</span>
          </label>
          {compact && (
            <div className="inline-flex items-center rounded border border-gray-300 bg-gray-50 p-0.5 gap-0.5">
              {(
                [
                  { id: 'employee', label: 'Employee' },
                  { id: 'department', label: 'Department' },
                  { id: 'general', label: 'General / Shared' },
                ] as const
              ).map((opt) => {
                const active = expenseForType === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={disabled}
                    data-testid={`expense-for-type-${opt.id}`}
                    onClick={() => handleTypeSelect(opt.id)}
                    className={`h-6 px-2 text-[11px] font-medium rounded-sm transition-colors whitespace-nowrap ${
                      active
                        ? 'bg-blue-600 text-white shadow-2xs'
                        : 'text-gray-700 hover:bg-white'
                    } ${disabled ? 'opacity-60 cursor-not-allowed' : ''}`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          )}
        </div>
        {expenseForType && !disabled && (
          <button
            type="button"
            onClick={() =>
              onChange({ expense_for_type: '', expense_for_staff_id: '', expense_for_department: '' })
            }
            className="text-[11px] text-gray-500 hover:text-gray-800"
          >
            Clear
          </button>
        )}
      </div>

      {!compact && (
        <div className="grid grid-cols-3 gap-1.5">
          {(
            [
              { id: 'employee', label: 'Employee' },
              { id: 'department', label: 'Department' },
              { id: 'general', label: 'General / Shared' },
            ] as const
          ).map((opt) => {
            const active = expenseForType === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                disabled={disabled}
                data-testid={`expense-for-type-${opt.id}`}
                onClick={() => handleTypeSelect(opt.id)}
                className={`h-8 px-2 text-xs font-medium rounded border transition-colors truncate ${
                  active
                    ? 'bg-blue-600 text-white border-blue-600'
                    : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                } ${disabled ? 'opacity-60 cursor-not-allowed' : ''}`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      )}

      {expenseForType === 'employee' && (
        <div className="space-y-1">
          {activeStaff.length > 6 && (
            <input
              type="text"
              value={staffSearch}
              onChange={(e) => setStaffSearch(e.target.value)}
              disabled={disabled}
              placeholder="Filter employee or department..."
              className="w-full h-8 px-2.5 text-xs border border-gray-300 rounded focus:ring-1 focus:ring-blue-500 focus:border-blue-500"
            />
          )}
          <select
            value={expenseForStaffId}
            disabled={disabled}
            data-testid="expense-for-staff-select"
            onChange={(e) => {
              const id = e.target.value;
              const staff = staffList.find((s) => s.id === id);
              onChange({
                expense_for_type: 'employee',
                expense_for_staff_id: id,
                expense_for_department: (staff?.department || '').trim(),
              });
            }}
            className="w-full h-8 px-2.5 text-xs border border-gray-300 rounded bg-white focus:ring-1 focus:ring-blue-500 focus:border-blue-500"
          >
            <option value="">-- Select Employee --</option>
            {activeStaff.map((s) => (
              <option key={s.id} value={s.id}>
                {s.full_name}
                {s.department ? ` — ${s.department}` : ''}
                {(s.status || 'active') !== 'active' ? ' (Inactive)' : ''}
              </option>
            ))}
          </select>
        </div>
      )}

      {expenseForType === 'department' && (
        <select
          value={expenseForDepartment}
          disabled={disabled}
          data-testid="expense-for-department-select"
          onChange={(e) =>
            onChange({
              expense_for_type: 'department',
              expense_for_staff_id: '',
              expense_for_department: e.target.value,
            })
          }
          className="w-full h-8 px-2.5 text-xs border border-gray-300 rounded bg-white focus:ring-1 focus:ring-blue-500 focus:border-blue-500"
        >
          <option value="">-- Select Department --</option>
          {departments.map((dept) => (
            <option key={dept} value={dept}>
              {dept}
            </option>
          ))}
        </select>
      )}
    </div>
  );
}
