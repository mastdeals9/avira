import { useState, useEffect, useRef } from 'react';
import { supabase } from '../lib/supabase';
import { ShoppingCart } from 'lucide-react';
import { formatDate } from '../utils/dateFormat';
import { formatPoStatusLabel, type ImportReqPoLink } from '../utils/importRequirementPo';

export interface ImportRequirement {
  id: string;
  product_id: string;
  sales_order_id: string;
  customer_id: string;
  required_quantity: number;
  shortage_quantity: number;
  required_delivery_date: string;
  priority: 'high' | 'medium' | 'low';
  status:
    | 'pending'
    | 'rfq_sent'
    | 'po_created'
    | 'supplier_confirmed'
    | 'in_production'
    | 'ready_to_ship'
    | 'ordered'
    | 'in_transit'
    | 'customs_clearance'
    | 'partially_received'
    | 'received'
    | 'cancelled';
  lead_time_days: number;
  ordered_qty?: number;
  import_container_id?: string | null;
  notes?: string;
  products?: { product_name: string; product_code: string; unit?: string };
  sales_orders?: { so_number: string };
  customers?: { company_name: string };
}

export type ImportStatus = ImportRequirement['status'];

export const STATUS_OPTIONS = [
  { value: 'pending', label: 'Pending', color: 'text-gray-600', bgColor: 'bg-gray-50' },
  { value: 'ordered', label: 'Ordered', color: 'text-blue-600', bgColor: 'bg-blue-50' },
  { value: 'partially_received', label: 'Partially Received', color: 'text-yellow-600', bgColor: 'bg-yellow-50' },
  { value: 'received', label: 'Received', color: 'text-green-600', bgColor: 'bg-green-50' },
  { value: 'cancelled', label: 'Cancelled', color: 'text-red-600', bgColor: 'bg-red-50' },
];

interface ImportRequirementsTableProps {
  requirements: ImportRequirement[];
  containers?: unknown[];
  poLinks?: ImportReqPoLink[];
  onRefresh: () => void;
  onCreatePO?: (reqs: ImportRequirement[]) => void;
  onOpenPO?: (poId: string) => void;
  canEdit: boolean;
  canCreatePO?: boolean;
}

export function ImportRequirementsTable({
  requirements,
  poLinks = [],
  onRefresh,
  onCreatePO,
  onOpenPO,
  canEdit,
  canCreatePO = false,
}: ImportRequirementsTableProps) {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [editingCell, setEditingCell] = useState<{ id: string; field: string } | null>(null);
  const [editValue, setEditValue] = useState<any>('');
  const inputRef = useRef<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(null);

  const priorityOptions = [
    { value: 'high', label: 'High', color: 'text-red-600', bgColor: 'bg-red-50' },
    { value: 'medium', label: 'Medium', color: 'text-orange-600', bgColor: 'bg-orange-50' },
    { value: 'low', label: 'Low', color: 'text-green-600', bgColor: 'bg-green-50' },
  ];

  const statusOptions = [
    { value: 'pending', label: 'Pending', color: 'text-gray-600', bgColor: 'bg-gray-50' },
    { value: 'ordered', label: 'Ordered', color: 'text-blue-600', bgColor: 'bg-blue-50' },
    { value: 'partially_received', label: 'Partially Received', color: 'text-yellow-600', bgColor: 'bg-yellow-50' },
    { value: 'received', label: 'Received', color: 'text-green-600', bgColor: 'bg-green-50' },
    { value: 'cancelled', label: 'Cancelled', color: 'text-red-600', bgColor: 'bg-red-50' },
  ];

  useEffect(() => {
    if (editingCell && inputRef.current) {
      inputRef.current.focus();
    }
  }, [editingCell]);

  const startEditing = (id: string, field: string, currentValue: any) => {
    console.log('startEditing called:', { id, field, currentValue, canEdit });
    if (!canEdit) {
      console.log('Cannot edit - canEdit is false');
      return;
    }
    setEditingCell({ id, field });
    setEditValue(currentValue || '');
    console.log('Editing cell set:', { id, field });
  };

  const cancelEditing = () => {
    setEditingCell(null);
    setEditValue('');
  };

  const saveEdit = async (id: string, field: string) => {
    try {
      const updateData: any = {};

      if (field === 'required_quantity' || field === 'shortage_quantity' || field === 'lead_time_days') {
        updateData[field] = Number(editValue);
      } else {
        updateData[field] = editValue;
      }

      const { error } = await supabase
        .from('import_requirements')
        .update(updateData)
        .eq('id', id);

      if (error) throw error;

      onRefresh();
      cancelEditing();
    } catch (error) {
      console.error('Error updating import requirement:', error);
      alert('Failed to update');
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent, id: string, field: string) => {
    if (e.key === 'Enter') {
      saveEdit(id, field);
    } else if (e.key === 'Escape') {
      cancelEditing();
    }
  };

  const getPriorityStyle = (priority: string) => {
    const option = priorityOptions.find(o => o.value === priority);
    return option || priorityOptions[1];
  };

  const getStatusStyle = (status: string) => {
    const option = statusOptions.find(o => o.value === status);
    return option || statusOptions[0];
  };

  const getDaysUntilDelivery = (date: string) => {
    const today = new Date();
    const deliveryDate = new Date(date);
    const diffTime = deliveryDate.getTime() - today.getTime();
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    return diffDays;
  };

  const getDeliveryColor = (days: number) => {
    if (days < 0) return 'text-red-700 font-bold';
    if (days <= 7) return 'text-red-600 font-semibold';
    if (days <= 30) return 'text-orange-600';
    return 'text-gray-600';
  };

  return (
    <div className="overflow-x-auto border border-gray-200 rounded-lg">
      {canCreatePO && selectedIds.size > 0 && (
        <div className="flex items-center justify-between px-4 py-2 bg-blue-50 border-b border-blue-200 text-xs">
          <span className="font-medium text-blue-900">
            {selectedIds.size} requirement{selectedIds.size !== 1 ? 's' : ''} selected
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setSelectedIds(new Set())}
              className="text-gray-600 hover:text-gray-900"
            >
              Clear
            </button>
            <button
              type="button"
              onClick={() => onCreatePO?.(requirements.filter((r) => selectedIds.has(r.id)))}
              className="inline-flex items-center gap-1 px-2.5 py-1 bg-blue-600 text-white rounded hover:bg-blue-700 font-medium"
            >
              <ShoppingCart className="w-3 h-3" />
              Create PO ({selectedIds.size})
            </button>
          </div>
        </div>
      )}
      <table className="w-full">
        <thead className="bg-gray-50 border-b border-gray-200">
          <tr>
            {canCreatePO && (
              <th className="px-3 py-3 text-center w-8">
                <input
                  type="checkbox"
                  aria-label="Select all requirements"
                  checked={requirements.length > 0 && selectedIds.size === requirements.length}
                  onChange={(e) => {
                    if (e.target.checked) {
                      setSelectedIds(new Set(requirements.map((r) => r.id)));
                    } else {
                      setSelectedIds(new Set());
                    }
                  }}
                />
              </th>
            )}
            <th className="px-4 py-3 text-left text-xs font-semibold text-gray-700 uppercase tracking-wider">Product</th>
            <th className="px-4 py-3 text-left text-xs font-semibold text-gray-700 uppercase tracking-wider">Sales Order</th>
            <th className="px-4 py-3 text-left text-xs font-semibold text-gray-700 uppercase tracking-wider">Customer</th>
            <th className="px-4 py-3 text-left text-xs font-semibold text-gray-700 uppercase tracking-wider">Required Qty</th>
            <th className="px-4 py-3 text-left text-xs font-semibold text-gray-700 uppercase tracking-wider">Shortage Qty</th>
            <th className="px-4 py-3 text-left text-xs font-semibold text-gray-700 uppercase tracking-wider">Delivery Date</th>
            <th className="px-4 py-3 text-left text-xs font-semibold text-gray-700 uppercase tracking-wider">Priority</th>
            <th className="px-4 py-3 text-left text-xs font-semibold text-gray-700 uppercase tracking-wider">Status</th>
            <th className="px-4 py-3 text-left text-xs font-semibold text-gray-700 uppercase tracking-wider">Lead Time</th>
            <th className="px-4 py-3 text-left text-xs font-semibold text-gray-700 uppercase tracking-wider">PO Number</th>
            <th className="px-4 py-3 text-left text-xs font-semibold text-gray-700 uppercase tracking-wider">Notes</th>
            {canCreatePO && (
              <th className="px-4 py-3 text-right text-xs font-semibold text-gray-700 uppercase tracking-wider">Action</th>
            )}
          </tr>
        </thead>
        <tbody className="bg-white divide-y divide-gray-200">
          {requirements.map((req) => {
            const daysUntil = getDaysUntilDelivery(req.required_delivery_date);
            const priorityStyle = getPriorityStyle(req.priority);
            const statusStyle = getStatusStyle(req.status);
            const reqPoLinks = Array.from(
              poLinks
                .filter((l) => l.import_requirement_id === req.id)
                .reduce((m, l) => m.set(l.po_id, l), new Map<string, ImportReqPoLink>())
                .values()
            );

            return (
              <tr key={req.id} className="hover:bg-gray-50">
                {canCreatePO && (
                  <td className="px-3 py-3 text-center">
                    <input
                      type="checkbox"
                      aria-label={`Select ${req.products?.product_name || req.id}`}
                      checked={selectedIds.has(req.id)}
                      onChange={(e) => {
                        setSelectedIds((prev) => {
                          const next = new Set(prev);
                          if (e.target.checked) next.add(req.id);
                          else next.delete(req.id);
                          return next;
                        });
                      }}
                    />
                  </td>
                )}
                <td className="px-4 py-3">
                  <div className="text-sm font-medium text-gray-900">{req.products?.product_name}</div>
                  <div className="text-xs text-gray-500">{req.products?.product_code}</div>
                </td>
                <td className="px-4 py-3 text-sm text-gray-900">{req.sales_orders?.so_number}</td>
                <td className="px-4 py-3 text-sm text-gray-900">{req.customers?.company_name}</td>

                <td className="px-4 py-3">
                  {editingCell?.id === req.id && editingCell.field === 'required_quantity' ? (
                    <input name="value" aria-label="Value"
                      ref={inputRef as React.RefObject<HTMLInputElement>}
                      type="number"
                      value={editValue}
                      onChange={(e) => setEditValue(e.target.value)}
                      onBlur={() => saveEdit(req.id, 'required_quantity')}
                      onKeyDown={(e) => handleKeyDown(e, req.id, 'required_quantity')}
                      className="w-full px-2 py-1 border border-blue-400 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  ) : (
                    <div
                      onClick={() => startEditing(req.id, 'required_quantity', req.required_quantity)}
                      className={`text-sm ${canEdit ? 'cursor-pointer hover:bg-gray-100 px-2 py-1 rounded' : ''}`}
                    >
                      {req.required_quantity.toLocaleString()}
                    </div>
                  )}
                </td>

                <td className="px-4 py-3 text-sm text-red-600 font-semibold">{req.shortage_quantity.toLocaleString()}</td>

                <td className="px-4 py-3">
                  {editingCell?.id === req.id && editingCell.field === 'required_delivery_date' ? (
                    <input name="value" aria-label="Value"
                      ref={inputRef as React.RefObject<HTMLInputElement>}
                      type="date"
                      value={editValue}
                      onChange={(e) => setEditValue(e.target.value)}
                      onBlur={() => saveEdit(req.id, 'required_delivery_date')}
                      onKeyDown={(e) => handleKeyDown(e, req.id, 'required_delivery_date')}
                      className="w-full px-2 py-1 border border-blue-400 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  ) : (
                    <div
                      onClick={() => startEditing(req.id, 'required_delivery_date', req.required_delivery_date)}
                      className={`${canEdit ? 'cursor-pointer hover:bg-gray-100 px-2 py-1 rounded' : ''}`}
                    >
                      <div className="text-sm">{formatDate(req.required_delivery_date)}</div>
                      <div className={`text-xs ${getDeliveryColor(daysUntil)}`}>
                        {daysUntil < 0 ? `${Math.abs(daysUntil)} days overdue` : `${daysUntil} days`}
                      </div>
                    </div>
                  )}
                </td>

                <td className="px-4 py-3">
                  {editingCell?.id === req.id && editingCell.field === 'priority' ? (
                    <select name="value" aria-label="Value"
                      ref={inputRef as React.RefObject<HTMLSelectElement>}
                      value={editValue}
                      onChange={(e) => setEditValue(e.target.value)}
                      onBlur={() => saveEdit(req.id, 'priority')}
                      className="w-full px-2 py-1 border border-blue-400 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
                    >
                      {priorityOptions.map(opt => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </select>
                  ) : (
                    <div
                      onClick={() => startEditing(req.id, 'priority', req.priority)}
                      className={`inline-flex px-3 py-1 text-xs font-semibold rounded-full ${priorityStyle.color} ${priorityStyle.bgColor} ${canEdit ? 'cursor-pointer hover:opacity-80' : ''}`}
                    >
                      {priorityStyle.label}
                    </div>
                  )}
                </td>

                <td className="px-4 py-3">
                  {editingCell?.id === req.id && editingCell.field === 'status' ? (
                    <select name="value" aria-label="Value"
                      ref={inputRef as React.RefObject<HTMLSelectElement>}
                      value={editValue}
                      onChange={(e) => setEditValue(e.target.value)}
                      onBlur={() => saveEdit(req.id, 'status')}
                      className="w-full px-2 py-1 border border-blue-400 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
                    >
                      {statusOptions.map(opt => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </select>
                  ) : (
                    <div
                      onClick={() => startEditing(req.id, 'status', req.status)}
                      className={`inline-flex px-3 py-1 text-xs font-semibold rounded-full ${statusStyle.color} ${statusStyle.bgColor} ${canEdit ? 'cursor-pointer hover:opacity-80' : ''}`}
                    >
                      {statusStyle.label}
                    </div>
                  )}
                </td>

                <td className="px-4 py-3">
                  {editingCell?.id === req.id && editingCell.field === 'lead_time_days' ? (
                    <input name="value" aria-label="Value"
                      ref={inputRef as React.RefObject<HTMLInputElement>}
                      type="number"
                      value={editValue}
                      onChange={(e) => setEditValue(e.target.value)}
                      onBlur={() => saveEdit(req.id, 'lead_time_days')}
                      onKeyDown={(e) => handleKeyDown(e, req.id, 'lead_time_days')}
                      className="w-full px-2 py-1 border border-blue-400 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  ) : (
                    <div
                      onClick={() => startEditing(req.id, 'lead_time_days', req.lead_time_days)}
                      className={`text-sm ${canEdit ? 'cursor-pointer hover:bg-gray-100 px-2 py-1 rounded' : ''}`}
                    >
                      {req.lead_time_days} days
                    </div>
                  )}
                </td>

                <td className="px-4 py-3">
                  {reqPoLinks.length === 0 ? (
                    <span className="text-xs text-gray-400 italic">Not Ordered</span>
                  ) : (
                    <div className="flex flex-wrap gap-1">
                      {reqPoLinks.map((l) => (
                        <button
                          key={l.po_id}
                          type="button"
                          onClick={() => onOpenPO?.(l.po_id)}
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 text-xs font-mono bg-blue-50 text-blue-700 hover:bg-blue-100 rounded border border-blue-200"
                          title={`Open ${l.po_number} (${formatPoStatusLabel(l.po_status, l.supplier_email_status)})`}
                        >
                          <span>{l.po_number}</span>
                          <span className="text-[10px] font-sans text-blue-600">
                            · {formatPoStatusLabel(l.po_status, l.supplier_email_status)}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </td>

                <td className="px-4 py-3">
                  {editingCell?.id === req.id && editingCell.field === 'notes' ? (
                    <textarea name="value" aria-label="Value"
                      ref={inputRef as React.RefObject<HTMLTextAreaElement>}
                      value={editValue}
                      onChange={(e) => setEditValue(e.target.value)}
                      onBlur={() => saveEdit(req.id, 'notes')}
                      rows={2}
                      className="w-full px-2 py-1 border border-blue-400 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  ) : (
                    <div
                      onClick={() => startEditing(req.id, 'notes', req.notes)}
                      className={`text-sm text-gray-600 max-w-xs truncate ${canEdit ? 'cursor-pointer hover:bg-gray-100 px-2 py-1 rounded' : ''}`}
                      title={req.notes || 'Click to add notes'}
                    >
                      {req.notes || '-'}
                    </div>
                  )}
                </td>

                {canCreatePO && (
                  <td className="px-4 py-3 text-right">
                    <button
                      type="button"
                      onClick={() => onCreatePO?.([req])}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded transition-colors"
                    >
                      <ShoppingCart className="w-3 h-3" />
                      Create PO
                    </button>
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
      {requirements.length === 0 && (
        <div className="text-center py-8 text-gray-500">
          No import requirements found
        </div>
      )}
    </div>
  );
}
