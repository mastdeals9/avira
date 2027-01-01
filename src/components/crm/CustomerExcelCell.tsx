import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Mail,
  Phone,
  RotateCcw,
  Trash2,
  UserCheck,
  Users,
} from 'lucide-react';
import { isFieldEditable } from '../../utils/customerExcelGrid';

export interface CustomerExcelRecord {
  id: string;
  company_name: string;
  contact_person: string | null;
  designation: string | null;
  email: string | null;
  mobile: string | null;
  landline: string | null;
  phone: string | null;
  country: string | null;
  city: string | null;
  address: string | null;
  website: string | null;
  customer_type: string | null;
  notes: string | null;
  is_active: boolean;
  created_at: string;
  created_by?: string | null;
  created_by_name?: string | null;
  updated_at?: string | null;
  updated_by?: string | null;
  updated_by_name?: string | null;
  assigned_sales?: string | null;
  assigned_sales_ids?: string[];
  _isNew?: boolean;
}

export interface ColumnDef {
  key: string;
  label: string;
}

interface ActiveCellEditorProps {
  initialValue: string;
  companyName: string;
  showCompanyBadge: boolean;
  onCommit: (nextValue: string, move?: 'down' | 'up' | 'right' | 'left') => void;
  onCancel: () => void;
}

/**
 * Isolated editor component: typing updates ONLY local state here, so the parent
 * grid and sibling rows perform ZERO rerenders per keystroke.
 */
export const ActiveCellEditor = React.memo(function ActiveCellEditor({
  initialValue,
  companyName,
  showCompanyBadge,
  onCommit,
  onCancel,
}: ActiveCellEditorProps) {
  const [localVal, setLocalVal] = useState(initialValue);
  const inputRef = useRef<HTMLInputElement>(null);
  const committedRef = useRef(false);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    // Place cursor at end when typing started directly, or select all on normal edit
    if (initialValue.length === 1) {
      el.setSelectionRange(1, 1);
    } else {
      el.select();
    }
  }, [initialValue.length]);

  const finishCommit = (move?: 'down' | 'up' | 'right' | 'left') => {
    if (committedRef.current) return;
    committedRef.current = true;
    onCommit(localVal, move);
  };

  const finishCancel = () => {
    if (committedRef.current) return;
    committedRef.current = true;
    onCancel();
  };

  return (
    <div className="relative w-full h-full">
      {showCompanyBadge && (
        <div className="pointer-events-none absolute -top-5 left-0 z-50 max-w-[220px] truncate rounded bg-slate-900 px-1.5 py-0.5 text-[9.5px] font-medium text-white shadow">
          {companyName}
        </div>
      )}
      <input
        ref={inputRef}
        name="cell_editor"
        aria-label={`Edit cell for ${companyName}`}
        type="text"
        value={localVal}
        onChange={(e) => setLocalVal(e.target.value)}
        onBlur={() => finishCommit()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter') {
            e.preventDefault();
            finishCommit(e.shiftKey ? 'up' : 'down');
          } else if (e.key === 'Tab') {
            e.preventDefault();
            finishCommit(e.shiftKey ? 'left' : 'right');
          } else if (e.key === 'Escape') {
            e.preventDefault();
            finishCancel();
          }
        }}
        className="w-full h-full px-1 py-0 border-2 border-blue-600 focus:outline-none bg-white text-[11px] text-slate-900 shadow-inner"
      />
    </div>
  );
});

const formatDateShort = (dateString?: string | null) => {
  if (!dateString) return '—';
  const d = new Date(dateString);
  if (isNaN(d.getTime())) return '—';
  return `${String(d.getDate()).padStart(2, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${d.getFullYear()}`;
};

const formatDateTimeShort = (dateString?: string | null) => {
  if (!dateString) return '—';
  const d = new Date(dateString);
  if (isNaN(d.getTime())) return '—';
  return `${String(d.getDate()).padStart(2, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${d.getFullYear()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

const parseContacts = (c: CustomerExcelRecord) => {
  const list = [
    {
      name: c.contact_person || 'Primary Contact',
      designation: c.designation || 'Purchasing / Commercial',
      email: c.email || '',
      phone: c.mobile || c.phone || '',
      isPrimary: true,
    },
  ];
  if (c.email && (c.email.includes(';') || c.email.includes(',') || c.email.includes('/'))) {
    const extra = c.email.split(/[;,/]/).map((s) => s.trim()).filter(Boolean);
    extra.slice(1).forEach((em, idx) => {
      list.push({
        name: `Contact Person ${idx + 2}`,
        designation: idx === 0 ? 'Import & Regulatory' : 'Quality Assurance',
        email: em,
        phone: c.landline || c.phone || '',
        isPrimary: false,
      });
    });
  }
  return list;
};

interface CustomerExcelRowProps {
  customer: CustomerExcelRecord;
  rowIndex: number;
  columns: ColumnDef[];
  columnWidths: Record<string, number>;
  isRowChecked: boolean;
  isActiveRow: boolean;
  activeColIndex: number | null;
  editingColIndex: number | null;
  editorSeedValue: string;
  rangeMinCol: number | null;
  rangeMaxCol: number | null;
  dirtyFieldsKey: string;
  failedFieldsKey: string;
  isExpanded: boolean;
  onToggleCheck: (id: string) => void;
  onCellMouseDown: (rowIndex: number, colIndex: number, e: React.MouseEvent) => void;
  onCellMouseEnter: (rowIndex: number, colIndex: number) => void;
  onCellDoubleClick: (rowIndex: number, colIndex: number) => void;
  onCommitEdit: (rowId: string, field: string, nextValue: string, move?: 'down' | 'up' | 'right' | 'left') => void;
  onCancelEdit: () => void;
  onToggleExpand: (id: string) => void;
  onAssignSales: (id: string, name: string) => void;
  onDeleteRow: (customer: CustomerExcelRecord) => void;
  onRestoreRow: (customer: CustomerExcelRecord) => void;
}

export const CustomerExcelRow = React.memo(function CustomerExcelRow({
  customer,
  rowIndex,
  columns,
  columnWidths,
  isRowChecked,
  isActiveRow,
  activeColIndex,
  editingColIndex,
  editorSeedValue,
  rangeMinCol,
  rangeMaxCol,
  dirtyFieldsKey,
  failedFieldsKey,
  isExpanded,
  onToggleCheck,
  onCellMouseDown,
  onCellMouseEnter,
  onCellDoubleClick,
  onCommitEdit,
  onCancelEdit,
  onToggleExpand,
  onAssignSales,
  onDeleteRow,
  onRestoreRow,
}: CustomerExcelRowProps) {
  const dirtySet = dirtyFieldsKey ? new Set(dirtyFieldsKey.split('|')) : null;
  const failedSet = failedFieldsKey ? new Set(failedFieldsKey.split('|')) : null;

  const rowBg = isRowChecked
    ? 'bg-blue-50/80'
    : isActiveRow
      ? 'bg-sky-50/50'
      : customer._isNew
        ? 'bg-emerald-50/40'
        : 'hover:bg-slate-50/70';

  const frozenBg = isRowChecked
    ? 'bg-blue-50'
    : isActiveRow
      ? 'bg-sky-50'
      : 'bg-white';

  return (
    <React.Fragment>
      <tr className={`h-[26px] border-b border-slate-200 ${rowBg}`}>
        {/* Frozen Checkbox */}
        <td
          className={`sticky left-0 ${frozenBg} z-20 border-b border-r border-slate-200 text-center h-[26px] p-0`}
          style={{ width: 36, minWidth: 36, maxWidth: 36 }}
        >
          <input
            name="selected"
            aria-label={`Select ${customer.company_name}`}
            type="checkbox"
            checked={isRowChecked}
            onChange={() => onToggleCheck(customer.id)}
            className="rounded border-slate-300 text-blue-600 focus:ring-0"
          />
        </td>

        {columns.map(({ key }, colIndex) => {
          const isCompany = key === 'company_name';
          const isActiveCell = isActiveRow && activeColIndex === colIndex;
          const isEditing = isActiveRow && editingColIndex === colIndex;
          const inRange =
            rangeMinCol !== null &&
            rangeMaxCol !== null &&
            colIndex >= rangeMinCol &&
            colIndex <= rangeMaxCol;
          const isDirty = !!dirtySet?.has(key);
          const isFailed = !!failedSet?.has(key);
          const editable = isFieldEditable(key);

          const cellHighlight = isEditing
            ? 'z-30'
            : isFailed
              ? 'bg-rose-50 ring-1 ring-inset ring-rose-500'
              : isDirty
                ? 'bg-amber-50/70 ring-1 ring-inset ring-amber-400'
                : isActiveCell
                  ? 'ring-2 ring-inset ring-blue-600 bg-blue-50/30 z-10'
                  : inRange
                    ? 'bg-blue-100/45'
                    : '';

          let content: React.ReactNode = null;

          if (isEditing && editable) {
            content = (
              <ActiveCellEditor
                initialValue={editorSeedValue}
                companyName={customer.company_name || 'New Customer'}
                showCompanyBadge={!isCompany}
                onCommit={(nextVal, move) => onCommitEdit(customer.id, key, nextVal, move)}
                onCancel={onCancelEdit}
              />
            );
          } else if (key === 'status') {
            content = (
              <div className="px-1 h-full flex items-center">
                <span
                  className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold border ${
                    customer.is_active !== false
                      ? 'bg-emerald-50 text-emerald-700 border-emerald-200/70'
                      : 'bg-slate-100 text-slate-600 border-slate-300'
                  }`}
                >
                  {customer.is_active !== false ? 'Active' : 'Archived'}
                </span>
              </div>
            );
          } else if (key === 'created_at') {
            content = (
              <div className="px-1 h-full flex items-center">
                <span className="truncate text-[10.5px] text-slate-500 font-mono">
                  {formatDateShort(customer.created_at)}
                </span>
              </div>
            );
          } else if (key === 'updated_at') {
            content = (
              <div className="px-1 h-full flex items-center">
                <span className="truncate text-[10.5px] text-slate-600 font-mono">
                  {formatDateTimeShort(customer.updated_at)}
                </span>
              </div>
            );
          } else if (key === 'created_by_name' || key === 'updated_by_name') {
            content = (
              <div className="px-1 h-full flex items-center">
                <span className="truncate text-[11px] text-slate-700">
                  {customer[key] || '—'}
                </span>
              </div>
            );
          } else if (key === 'actions') {
            content = (
              <div className="px-1 h-full flex items-center gap-1">
                {customer.is_active === false ? (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onRestoreRow(customer);
                    }}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200"
                    title="Restore to active list"
                  >
                    <RotateCcw className="w-2.5 h-2.5" />
                    Restore
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onDeleteRow(customer);
                    }}
                    className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-semibold text-rose-700 bg-rose-50 hover:bg-rose-100 border border-rose-200"
                    title="Review deletion / archive"
                  >
                    <Trash2 className="w-2.5 h-2.5" />
                    Delete
                  </button>
                )}
              </div>
            );
          } else if (key === 'assigned_sales') {
            content = (
              <div
                onClick={(e) => {
                  e.stopPropagation();
                  onAssignSales(customer.id, customer.company_name);
                }}
                className="cursor-pointer group flex items-center h-full w-full px-2"
                title="Click to assign salesperson"
              >
                {customer.assigned_sales ? (
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 bg-indigo-50 text-indigo-700 border border-indigo-200/70 rounded text-[10px] font-semibold truncate">
                    <UserCheck className="w-2.5 h-2.5 flex-shrink-0" />
                    <span className="truncate">{customer.assigned_sales}</span>
                  </span>
                ) : (
                  <span className="flex items-center gap-1 text-slate-400 text-[10px] group-hover:text-blue-600">
                    <UserCheck className="w-3 h-3" />
                    Assign
                  </span>
                )}
              </div>
            );
          } else if (key === 'company_name') {
            content = (
              <div className="px-1 h-full flex items-center justify-between gap-1.5">
                <span className="truncate font-semibold text-slate-900 text-[11.5px]">
                  {customer.company_name || '—'}
                </span>
                <button
                  type="button"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleExpand(customer.id);
                  }}
                  className="p-0.5 rounded text-slate-400 hover:text-blue-600 hover:bg-slate-100 flex-shrink-0"
                  title={isExpanded ? 'Collapse contacts' : 'Expand multi-contact cards'}
                >
                  {isExpanded ? (
                    <ChevronDown className="w-3.5 h-3.5 text-blue-600" />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5" />
                  )}
                </button>
              </div>
            );
          } else if (key === 'mobile') {
            const mob = customer.mobile;
            content = (
              <div className="flex items-center justify-between gap-1 h-full w-full px-1 group">
                <span className="truncate font-mono text-[11px] text-slate-800">{mob || '—'}</span>
                {mob && (
                  <a
                    href={`https://wa.me/${mob.replace(/\D/g, '')}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => e.stopPropagation()}
                    className="p-0.5 rounded text-emerald-600 hover:bg-emerald-50 flex-shrink-0"
                    title={`WhatsApp ${mob}`}
                  >
                    <Phone className="w-3 h-3 text-emerald-600 fill-emerald-600/20" />
                  </a>
                )}
              </div>
            );
          } else if (key === 'email') {
            const email = customer.email;
            content = (
              <div className="flex items-center justify-between gap-1 h-full w-full px-1 group">
                <span className="truncate font-mono text-[11px] text-blue-700">{email || '—'}</span>
                {email && (
                  <a
                    href={`mailto:${email}`}
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => e.stopPropagation()}
                    className="p-0.5 rounded text-slate-400 hover:text-blue-600 flex-shrink-0 opacity-0 group-hover:opacity-100"
                    title={`Email ${email}`}
                  >
                    <Mail className="w-3 h-3" />
                  </a>
                )}
              </div>
            );
          } else if (key === 'customer_type') {
            const val = customer.customer_type;
            const lower = (val || '').toLowerCase();
            const badgeClass = lower.includes('pharma')
              ? 'bg-blue-50 text-blue-700 border-blue-200/70'
              : lower.includes('api')
                ? 'bg-purple-50 text-purple-700 border-purple-200/70'
                : lower.includes('dist')
                  ? 'bg-amber-50 text-amber-700 border-amber-200/70'
                  : 'bg-emerald-50 text-emerald-700 border-emerald-200/70';
            content = (
              <div className="px-1 h-full flex items-center">
                {val ? (
                  <span className={`inline-block px-1.5 rounded text-[10px] font-semibold border ${badgeClass} truncate`}>
                    {val}
                  </span>
                ) : (
                  <span className="text-slate-400 text-[11px]">—</span>
                )}
              </div>
            );
          } else {
            const val = customer[key as keyof CustomerExcelRecord];
            content = (
              <div className="px-1 h-full flex items-center text-[11px] text-slate-700">
                <span className="truncate">{val ? String(val) : '—'}</span>
              </div>
            );
          }

          return (
            <td
              key={key}
              data-row-id={customer.id}
              data-field={key}
              onMouseDown={(e) => {
                if (isEditing) return;
                onCellMouseDown(rowIndex, colIndex, e);
              }}
              onMouseEnter={() => onCellMouseEnter(rowIndex, colIndex)}
              onDoubleClick={() => onCellDoubleClick(rowIndex, colIndex)}
              className={`border-b border-r border-slate-200 h-[26px] p-0 text-[11px] select-none ${
                editable ? 'cursor-cell' : 'cursor-default'
              } ${
                isCompany
                  ? `sticky left-[36px] ${frozenBg} z-10 shadow-[3px_0_6px_-2px_rgba(0,0,0,0.08)]`
                  : ''
              } ${cellHighlight}`}
              style={{
                width: columnWidths[key],
                minWidth: columnWidths[key],
                maxWidth: columnWidths[key],
              }}
            >
              <div className={isEditing ? "h-[25px] relative z-20" : "h-[25px] overflow-hidden"}>{content}</div>
            </td>
          );
        })}
      </tr>

      {isExpanded && (
        <tr className="bg-slate-50/95 border-b-2 border-slate-300">
          <td colSpan={columns.length + 1} className="px-5 py-2.5">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-bold text-slate-800 uppercase flex items-center gap-1.5">
                  <Users className="w-3.5 h-3.5 text-blue-600" />
                  Structured Multi-Contact Directory &bull; {customer.company_name}
                </span>
                <span className="text-[10px] text-slate-500">
                  Direct department contacts (Purchasing, Import, QA)
                </span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                {parseContacts(customer).map((card, cIdx) => (
                  <div key={cIdx} className="bg-white border border-slate-200 rounded-lg p-2 space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-slate-900 truncate">{card.name}</span>
                      <span
                        className={`text-[9px] font-bold px-1.5 rounded ${
                          card.isPrimary ? 'bg-blue-100 text-blue-800' : 'bg-slate-100 text-slate-700'
                        }`}
                      >
                        {card.isPrimary ? 'Primary' : 'Secondary'}
                      </span>
                    </div>
                    <div className="text-[10.5px] text-slate-600 font-medium">{card.designation}</div>
                    <div className="flex items-center gap-1 text-[10.5px] text-blue-700 font-mono truncate">
                      <Mail className="w-3 h-3 text-slate-400 flex-shrink-0" />
                      <span className="truncate">{card.email || '—'}</span>
                    </div>
                    <div className="flex items-center gap-1 text-[10.5px] text-slate-600 font-mono">
                      <Phone className="w-3 h-3 text-slate-400 flex-shrink-0" />
                      <span>{card.phone || '—'}</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </td>
        </tr>
      )}
    </React.Fragment>
  );
});
