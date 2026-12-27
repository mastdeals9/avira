import { useEffect, useRef, useState } from 'react';
import { Layout } from '../components/Layout';
import { DataTable } from '../components/DataTable';
import { Modal } from '../components/Modal';
import { useLanguage } from '../contexts/LanguageContext';
import { useAuth } from '../contexts/AuthContext';
import { supabase } from '../lib/supabase';
import { Plus, TrendingUp, TrendingDown, RefreshCw, RotateCcw, AlertTriangle, Package, CheckCircle, XCircle, Upload } from 'lucide-react';
import { showToast } from '../components/ToastNotification';
import MaterialReturns from './MaterialReturns';
import StockRejections from './StockRejections';
import { formatDate, getLocalDateString } from '../utils/dateFormat';
import { MoneyInput } from '../components/MoneyInput';
import { FloatingField, FLOAT_INPUT, FLOAT_TEXTAREA } from '../components/finance/FloatingField';
import { SapRow } from '../components/finance/SapLayout';
import { useErpSyncListener, emitErpSync } from '../utils/erpSyncBus';

type TabType = 'transactions' | 'returns' | 'rejections';

interface InventoryTransaction {
  id: string;
  transaction_type: string;
  product_id: string;
  batch_id: string | null;
  quantity: number;
  effective_quantity: number;
  is_effective: boolean;
  effective_classification: string;
  reference_number: string | null;
  notes: string | null;
  transaction_date: string;
  created_by: string;
  products?: {
    product_name: string;
    product_code: string;
  };
  batches?: {
    batch_number: string;
  } | null;
  user_profiles?: {
    full_name: string;
  };
}

interface MaterialReturn {
  id: string;
  return_number: string;
  return_date: string;
  return_type: string;
  return_reason: string;
  status: string;
  financial_impact: number;
  credit_note_issued: boolean;
  restocked: boolean;
  customer: {
    company_name: string;
  };
}

interface StockRejection {
  id: string;
  rejection_number: string;
  rejection_date: string;
  quantity_rejected: number;
  rejection_reason: string;
  status: string;
  financial_loss: number;
  disposition: string;
  product: {
    product_name: string;
    product_code: string;
  };
  batch: {
    batch_number: string;
  };
}

interface Product {
  id: string;
  product_name: string;
  product_code: string;
}

interface Batch {
  id: string;
  batch_number: string;
  product_id: string;
  current_stock: number;
}

interface Customer {
  id: string;
  company_name: string;
}

export function Inventory() {
  const { t } = useLanguage();
  const { profile, hasPermission } = useAuth();
  const [activeTab, setActiveTab] = useState<TabType>('transactions');
  const [transactions, setTransactions] = useState<InventoryTransaction[]>([]);
  const [returns, setReturns] = useState<MaterialReturn[]>([]);
  const [rejections, setRejections] = useState<StockRejection[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [batches, setBatches] = useState<Batch[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [modalType, setModalType] = useState<'transaction' | 'return' | 'rejection'>('transaction');
  const transactionOperationIdRef = useRef<string | null>(null);

  const [formData, setFormData] = useState({
    transaction_type: 'adjustment' as const,
    product_id: '',
    batch_id: '',
    quantity: 0,
    reference_number: '',
    notes: '',
    transaction_date: getLocalDateString(),
  });

  const [returnFormData, setReturnFormData] = useState({
    customer_id: '',
    return_date: getLocalDateString(),
    return_type: 'quality_issue',
    return_reason: '',
    notes: '',
  });

  const [rejectionFormData, setRejectionFormData] = useState({
    product_id: '',
    batch_id: '',
    rejection_date: getLocalDateString(),
    quantity_rejected: 0,
    rejection_reason: 'quality_failed',
    rejection_details: '',
    unit_cost: 0,
  });

  useEffect(() => {
    loadData();
  }, [activeTab]);

  useErpSyncListener(
    ['inventory', 'sales_orders', 'delivery_challans', 'material_returns', 'purchases'],
    () => {
      loadData();
    }
  );

  const loadData = async () => {
    setLoading(true);
    setError(null);
    try {
      await loadProducts();
      await loadBatches();
      await loadCustomers();

      if (activeTab === 'transactions') {
        await loadTransactions();
      } else if (activeTab === 'returns') {
        await loadReturns();
      } else if (activeTab === 'rejections') {
        await loadRejections();
      }
    } catch (err) {
      setError(t('errors.failedToLoadInventory'));
    }
    setLoading(false);
  };

  const loadTransactions = async () => {
    const { data, error } = await supabase
      .from('inventory_v1_effective_ledger')
      .select(`
        *,
        products(product_name, product_code),
        batches(batch_number),
        user_profiles(full_name)
      `)
      .order('transaction_date', { ascending: false })
      .order('created_at', { ascending: false });

    if (error) throw error;
    setTransactions(data || []);
  };

  const loadReturns = async () => {
    const { data, error } = await supabase
      .from('material_returns')
      .select(`
        *,
        customer:customers(company_name)
      `)
      .order('return_date', { ascending: false });

    if (error) throw error;
    setReturns(data || []);
  };

  const loadRejections = async () => {
    const { data, error } = await supabase
      .from('stock_rejections')
      .select(`
        *,
        product:products(product_name, product_code),
        batch:batches(batch_number)
      `)
      .order('rejection_date', { ascending: false });

    if (error) throw error;
    setRejections(data || []);
  };

  const loadProducts = async () => {
    const { data, error } = await supabase
      .from('products')
      .select('id, product_name, product_code')
      .eq('is_active', true)
      .order('product_name');

    if (error) throw error;
    setProducts(data || []);
  };

  const loadBatches = async () => {
    const { data, error } = await supabase
      .from('batches')
      .select('id, batch_number, product_id, current_stock')
      .eq('is_active', true)
      .gt('current_stock', 0)
      .order('import_date', { ascending: false });

    if (error) throw error;
    setBatches(data || []);
  };

  const loadCustomers = async () => {
    const { data, error } = await supabase
      .from('customers')
      .select('id, company_name')
      .eq('is_active', true)
      .order('company_name');

    if (error) throw error;
    setCustomers(data || []);
  };

  const handleTransactionSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error('Not authenticated');
      const operationId = transactionOperationIdRef.current || crypto.randomUUID();
      transactionOperationIdRef.current = operationId;

      if (!formData.batch_id) {
        throw new Error('A batch is required for every stock adjustment');
      }

      const { error: adjustError } = await supabase
        .rpc('adjust_batch_stock_atomic', {
          p_batch_id: formData.batch_id,
          p_quantity_change: formData.quantity,
          p_transaction_type: 'adjustment',
          p_reference_id: null,
          p_notes: formData.notes || null,
          p_created_by: user.id,
          p_operation_id: operationId,
        });

      if (adjustError) throw adjustError;

      setModalOpen(false);
      resetForm();
      emitErpSync('inventory', 'updated');
      loadData();
      showToast({ type: 'success', title: 'Success', message: 'Transaction added successfully' });
    } catch (error) {
      console.error('Error saving transaction:', error);
      showToast({ type: 'error', title: 'Error', message: t('errors.failedToSaveTransaction') });
    }
  };

  const handleReturnSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error('Not authenticated');

      const { error } = await supabase
        .from('material_returns')
        .insert([{
          ...returnFormData,
          created_by: user.id,
        }]);

      if (error) throw error;

      setModalOpen(false);
      resetForm();
      emitErpSync('material_returns', 'created');
      emitErpSync('inventory', 'updated');
      loadData();
      showToast({ type: 'success', title: 'Success', message: 'Material return created successfully. Awaiting approval.' });
    } catch (error) {
      console.error('Error creating return:', error);
      showToast({ type: 'error', title: 'Error', message: 'Failed to create return. Please try again.' });
    }
  };

  const handleRejectionSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error('Not authenticated');

      const { error } = await supabase
        .from('stock_rejections')
        .insert([{
          ...rejectionFormData,
          created_by: user.id,
        }]);

      if (error) throw error;

      setModalOpen(false);
      resetForm();
      emitErpSync('inventory', 'updated');
      loadData();
      showToast({ type: 'success', title: 'Success', message: 'Stock rejection created successfully. Awaiting approval.' });
    } catch (error) {
      console.error('Error creating rejection:', error);
      showToast({ type: 'error', title: 'Error', message: 'Failed to create rejection. Please try again.' });
    }
  };

  const resetForm = () => {
    transactionOperationIdRef.current = null;
    setFormData({
      transaction_type: 'adjustment',
      product_id: '',
      batch_id: '',
      quantity: 0,
      reference_number: '',
      notes: '',
      transaction_date: getLocalDateString(),
    });
    setReturnFormData({
      customer_id: '',
      return_date: getLocalDateString(),
      return_type: 'quality_issue',
      return_reason: '',
      notes: '',
    });
    setRejectionFormData({
      product_id: '',
      batch_id: '',
      rejection_date: getLocalDateString(),
      quantity_rejected: 0,
      rejection_reason: 'quality_failed',
      rejection_details: '',
      unit_cost: 0,
    });
  };

  const canManage = hasPermission('action.inventory.adjust');

  const transactionColumns = [
    {
      key: 'transaction_date',
      label: t('common.date'),
      render: (value: any, tx: InventoryTransaction) => formatDate(tx.transaction_date)
    },
    {
      key: 'transaction_type',
      label: t('common.type'),
      render: (value: any, tx: InventoryTransaction) => (
        <span className={`inline-flex items-center gap-1 px-2 py-1 rounded-full text-xs font-medium ${
          tx.transaction_type === 'purchase' ? 'bg-green-100 text-green-800' :
          tx.transaction_type === 'sale' ? 'bg-red-100 text-red-800' :
          'bg-blue-100 text-blue-800'
        }`}>
          {tx.transaction_type === 'purchase' && <TrendingUp className="w-3 h-3" />}
          {tx.transaction_type === 'sale' && <TrendingDown className="w-3 h-3" />}
          {tx.transaction_type === 'adjustment' && <RefreshCw className="w-3 h-3" />}
          {tx.transaction_type.charAt(0).toUpperCase() + tx.transaction_type.slice(1)}
        </span>
      )
    },
    {
      key: 'product',
      label: t('common.product'),
      render: (value: any, tx: InventoryTransaction) => (
        <div>
          <div className="font-medium">{tx.products?.product_name}</div>
          <div className="text-xs text-gray-500">{tx.products?.product_code}</div>
        </div>
      )
    },
    {
      key: 'batch_number',
      label: t('common.batch'),
      render: (value: any, tx: InventoryTransaction) => tx.batches?.batch_number || 'N/A'
    },
    {
      key: 'quantity',
      label: 'Historical Qty',
      render: (value: any, tx: InventoryTransaction) => (
        <span className={`font-semibold ${
          tx.transaction_type === 'purchase' ? 'text-green-600' :
          tx.transaction_type === 'sale' ? 'text-red-600' :
          'text-blue-600'
        }`}>
          {tx.transaction_type === 'purchase' ? '+' : tx.transaction_type === 'sale' ? '-' : ''}
          {tx.quantity}
        </span>
      )
    },
    {
      key: 'effective_quantity',
      label: 'Effective Qty',
      render: (value: any, tx: InventoryTransaction) => (
        <div>
          <span className={`font-semibold ${tx.is_effective ? 'text-gray-900' : 'text-gray-400'}`}>
            {Number(tx.effective_quantity || 0).toLocaleString()}
          </span>
          <div className={`text-xs ${tx.is_effective ? 'text-green-700' : 'text-amber-700'}`}>
            {tx.is_effective ? 'Effective' : 'Evidence only'}
          </div>
        </div>
      )
    },
    {
      key: 'reference_number',
      label: 'Reference',
      render: (value: any, tx: InventoryTransaction) => tx.reference_number || (tx.transaction_type === 'purchase' ? 'Batch Import' : '-')
    },
  ];

  const returnColumns = [
    {
      key: 'return_number',
      label: 'Return #',
      render: (value: any, ret: MaterialReturn) => ret.return_number || 'Pending'
    },
    {
      key: 'return_date',
      label: 'Date',
      render: (value: any, ret: MaterialReturn) => formatDate(ret.return_date)
    },
    {
      key: 'customer',
      label: 'Customer',
      render: (value: any, ret: MaterialReturn) => ret.customer?.company_name || 'N/A'
    },
    {
      key: 'return_type',
      label: 'Type',
      render: (value: any, ret: MaterialReturn) => (
        <span className="px-2 py-1 rounded-full text-xs font-medium bg-orange-100 text-orange-800">
          {ret.return_type.replace('_', ' ').toUpperCase()}
        </span>
      )
    },
    {
      key: 'financial_impact',
      label: 'Amount',
      render: (value: any, ret: MaterialReturn) => `$${ret.financial_impact.toFixed(2)}`
    },
    {
      key: 'status',
      label: 'Status',
      render: (value: any, ret: MaterialReturn) => (
        <span className={`inline-flex items-center gap-1 px-2 py-1 rounded-full text-xs font-medium ${
          ret.status === 'approved' ? 'bg-green-100 text-green-800' :
          ret.status === 'rejected' ? 'bg-red-100 text-red-800' :
          'bg-yellow-100 text-yellow-800'
        }`}>
          {ret.status === 'approved' && <CheckCircle className="w-3 h-3" />}
          {ret.status === 'rejected' && <XCircle className="w-3 h-3" />}
          {ret.status.replace('_', ' ').toUpperCase()}
        </span>
      )
    },
    {
      key: 'restocked',
      label: 'Restocked',
      render: (value: any, ret: MaterialReturn) => ret.restocked ? 'Yes' : 'No'
    },
  ];

  const rejectionColumns = [
    {
      key: 'rejection_number',
      label: 'Rejection #',
      render: (value: any, rej: StockRejection) => rej.rejection_number || 'Pending'
    },
    {
      key: 'rejection_date',
      label: 'Date',
      render: (value: any, rej: StockRejection) => formatDate(rej.rejection_date)
    },
    {
      key: 'product',
      label: 'Product',
      render: (value: any, rej: StockRejection) => (
        <div>
          <div className="font-medium">{rej.product?.product_name}</div>
          <div className="text-xs text-gray-500">{rej.product?.product_code}</div>
        </div>
      )
    },
    {
      key: 'batch',
      label: 'Batch',
      render: (value: any, rej: StockRejection) => rej.batch?.batch_number || 'N/A'
    },
    {
      key: 'quantity_rejected',
      label: 'Qty',
      render: (value: any, rej: StockRejection) => rej.quantity_rejected
    },
    {
      key: 'rejection_reason',
      label: 'Reason',
      render: (value: any, rej: StockRejection) => (
        <span className="px-2 py-1 rounded-full text-xs font-medium bg-red-100 text-red-800">
          {rej.rejection_reason.replace('_', ' ').toUpperCase()}
        </span>
      )
    },
    {
      key: 'financial_loss',
      label: 'Loss',
      render: (value: any, rej: StockRejection) => `$${rej.financial_loss.toFixed(2)}`
    },
    {
      key: 'status',
      label: 'Status',
      render: (value: any, rej: StockRejection) => (
        <span className={`inline-flex items-center gap-1 px-2 py-1 rounded-full text-xs font-medium ${
          rej.status === 'approved' ? 'bg-green-100 text-green-800' :
          rej.status === 'rejected' ? 'bg-red-100 text-red-800' :
          'bg-yellow-100 text-yellow-800'
        }`}>
          {rej.status === 'approved' && <CheckCircle className="w-3 h-3" />}
          {rej.status === 'rejected' && <XCircle className="w-3 h-3" />}
          {rej.status.replace('_', ' ').toUpperCase()}
        </span>
      )
    },
  ];

  const availableBatches = batches.filter(b =>
    activeTab === 'transactions' ? b.product_id === formData.product_id :
    activeTab === 'rejections' ? b.product_id === rejectionFormData.product_id : false
  );

  return (
    <Layout>
      <div className="space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pb-2 border-b border-gray-200">
          <div>
            <h1 className="text-lg sm:text-xl font-bold text-gray-900 tracking-tight">{t('inventory.title')}</h1>
            <p className="text-xs text-gray-500 mt-0.5">Track transactions, returns, and rejections</p>
          </div>
          {canManage && activeTab === 'transactions' && (
            <button
              onClick={() => {
                resetForm();
                setModalType('transaction');
                setModalOpen(true);
              }}
              className="flex items-center gap-1.5 bg-blue-600 text-white px-3 py-1.5 rounded-lg text-xs font-semibold hover:bg-blue-700 shadow-xs transition"
            >
              <Plus className="w-3.5 h-3.5" />
              Add Transaction
            </button>
          )}
        </div>

        <div className="border-b border-gray-200">
          <nav className="flex gap-8">
            <button
              onClick={() => setActiveTab('transactions')}
              className={`flex items-center gap-2 pb-4 border-b-2 transition ${
                activeTab === 'transactions'
                  ? 'border-blue-600 text-blue-600 font-medium'
                  : 'border-transparent text-gray-600 hover:text-gray-900'
              }`}
            >
              <Package className="w-5 h-5" />
              Transactions
            </button>
            <button
              onClick={() => setActiveTab('returns')}
              className={`flex items-center gap-2 pb-4 border-b-2 transition ${
                activeTab === 'returns'
                  ? 'border-blue-600 text-blue-600 font-medium'
                  : 'border-transparent text-gray-600 hover:text-gray-900'
              }`}
            >
              <RotateCcw className="w-5 h-5" />
              Material Returns
            </button>
            <button
              onClick={() => setActiveTab('rejections')}
              className={`flex items-center gap-2 pb-4 border-b-2 transition ${
                activeTab === 'rejections'
                  ? 'border-blue-600 text-blue-600 font-medium'
                  : 'border-transparent text-gray-600 hover:text-gray-900'
              }`}
            >
              <AlertTriangle className="w-5 h-5" />
              Stock Rejections
            </button>
          </nav>
        </div>

        {error && (
          <div className="bg-red-50 border border-red-200 rounded-lg p-4 mb-4 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-5 h-5 text-red-500" />
              <p className="text-red-700">{error}</p>
            </div>
            <button
              onClick={loadData}
              className="px-3 py-1 bg-red-600 text-white rounded-lg hover:bg-red-700 transition text-sm"
            >
              Retry
            </button>
          </div>
        )}

        {activeTab === 'transactions' && (
          <DataTable columns={transactionColumns} data={transactions} loading={loading} />
        )}

        {activeTab === 'returns' && (
          <MaterialReturns />
        )}

        {activeTab === 'rejections' && (
          <StockRejections />
        )}

        <Modal
          isOpen={modalOpen}
          onClose={() => {
            setModalOpen(false);
            resetForm();
          }}
          title={
            modalType === 'transaction' ? 'Add Inventory Transaction' :
            modalType === 'return' ? 'Create Material Return' :
            'Report Stock Rejection'
          }
        >
          {modalType === 'transaction' && (
            <form onSubmit={handleTransactionSubmit} className="space-y-4">
              <SapRow>
                <FloatingField label="Transaction Type" required span={6} filled={!!formData.transaction_type}>
                  <select name="transaction_type" aria-label="Transaction Type"
                    value={formData.transaction_type}
                    onChange={() => undefined}
                    className={FLOAT_INPUT}
                    required
                    disabled
                  >
                    <option value="adjustment">Stock Adjustment</option>
                  </select>
                </FloatingField>

                <FloatingField label="Product" required span={6} filled={!!formData.product_id}>
                  <select name="product" aria-label="Product"
                    value={formData.product_id}
                    onChange={(e) => setFormData({ ...formData, product_id: e.target.value, batch_id: '' })}
                    className={FLOAT_INPUT}
                    required
                  >
                    <option value="">Select Product</option>
                    {products.map((product) => (
                      <option key={product.id} value={product.id}>
                        {product.product_name} ({product.product_code})
                      </option>
                    ))}
                  </select>
                </FloatingField>
              </SapRow>

              {formData.product_id && (
                <SapRow>
                  <FloatingField label="Batch" required span={6} filled={!!formData.batch_id}>
                    <select name="batch" aria-label="Batch"
                      value={formData.batch_id}
                      onChange={(e) => setFormData({ ...formData, batch_id: e.target.value })}
                      className={FLOAT_INPUT}
                      required
                    >
                      <option value="">Select Batch</option>
                      {availableBatches.map((batch) => (
                        <option key={batch.id} value={batch.id}>
                          {batch.batch_number} (Stock: {batch.current_stock})
                        </option>
                      ))}
                    </select>
                  </FloatingField>
                </SapRow>
              )}

              <SapRow>
                <FloatingField label="Quantity" required span={6} filled={!!formData.quantity} hint="Use a positive quantity to add stock and a negative quantity to reduce stock.">
                  <input name="quantity" aria-label="Quantity"
                    type="number"
                    value={formData.quantity}
                    onChange={(e) => setFormData({ ...formData, quantity: Number(e.target.value) })}
                    className={FLOAT_INPUT}
                    required
                    step="0.001"
                  />
                </FloatingField>

                <FloatingField label="Transaction Date" required span={6} filled={!!formData.transaction_date}>
                  <input name="transaction_date" aria-label="Transaction Date"
                    type="date"
                    value={formData.transaction_date}
                    onChange={(e) => setFormData({ ...formData, transaction_date: e.target.value })}
                    className={FLOAT_INPUT}
                    required
                  />
                </FloatingField>
              </SapRow>

              <SapRow>
                <FloatingField label="Reference Number" span={6} filled={!!formData.reference_number}>
                  <input name="reference_number" aria-label="Reference Number"
                    type="text"
                    value={formData.reference_number}
                    onChange={(e) => setFormData({ ...formData, reference_number: e.target.value })}
                    className={FLOAT_INPUT}
                    placeholder="e.g., SAPJ-001, PO-002"
                  />
                </FloatingField>
              </SapRow>

              <SapRow>
                <FloatingField label="Notes" span={12} textarea filled={!!formData.notes}>
                  <textarea name="notes" aria-label="Notes"
                    value={formData.notes}
                    onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
                    className={FLOAT_TEXTAREA}
                    rows={3}
                  />
                </FloatingField>
              </SapRow>

              <div className="flex justify-end gap-3 pt-4">
                <button
                  type="button"
                  onClick={() => {
                    setModalOpen(false);
                    resetForm();
                  }}
                  className="px-4 py-2 border border-gray-300 rounded-lg hover:bg-gray-50 transition"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition"
                >
                  Add Transaction
                </button>
              </div>
            </form>
          )}

          {modalType === 'return' && (
            <form onSubmit={handleReturnSubmit} className="space-y-4">
              <SapRow>
                <FloatingField label="Customer" required span={6} filled={!!returnFormData.customer_id}>
                  <select name="customer" aria-label="Customer"
                    value={returnFormData.customer_id}
                    onChange={(e) => setReturnFormData({ ...returnFormData, customer_id: e.target.value })}
                    className={FLOAT_INPUT}
                    required
                  >
                    <option value="">Select Customer</option>
                    {customers.map((customer) => (
                      <option key={customer.id} value={customer.id}>
                        {customer.company_name}
                      </option>
                    ))}
                  </select>
                </FloatingField>

                <FloatingField label="Return Type" required span={6} filled={!!returnFormData.return_type}>
                  <select name="return_type" aria-label="Return Type"
                    value={returnFormData.return_type}
                    onChange={(e) => setReturnFormData({ ...returnFormData, return_type: e.target.value })}
                    className={FLOAT_INPUT}
                    required
                  >
                    <option value="quality_issue">Quality Issue</option>
                    <option value="wrong_product">Wrong Product</option>
                    <option value="excess_quantity">Excess Quantity</option>
                    <option value="damaged">Damaged</option>
                    <option value="expired">Expired</option>
                    <option value="other">Other</option>
                  </select>
                </FloatingField>
              </SapRow>

              <SapRow>
                <FloatingField label="Return Date" required span={6} filled={!!returnFormData.return_date}>
                  <input name="return_date" aria-label="Return Date"
                    type="date"
                    value={returnFormData.return_date}
                    onChange={(e) => setReturnFormData({ ...returnFormData, return_date: e.target.value })}
                    className={FLOAT_INPUT}
                    required
                  />
                </FloatingField>
              </SapRow>

              <SapRow>
                <FloatingField label="Return Reason" required span={12} textarea filled={!!returnFormData.return_reason}>
                  <textarea name="return_reason" aria-label="Return Reason"
                    value={returnFormData.return_reason}
                    onChange={(e) => setReturnFormData({ ...returnFormData, return_reason: e.target.value })}
                    className={FLOAT_TEXTAREA}
                    rows={3}
                    required
                  />
                </FloatingField>
              </SapRow>

              <SapRow>
                <FloatingField label="Additional Notes" span={12} textarea filled={!!returnFormData.notes}>
                  <textarea name="additional_notes" aria-label="Additional Notes"
                    value={returnFormData.notes}
                    onChange={(e) => setReturnFormData({ ...returnFormData, notes: e.target.value })}
                    className={FLOAT_TEXTAREA}
                    rows={2}
                  />
                </FloatingField>
              </SapRow>

              <div className="flex justify-end gap-3 pt-4">
                <button
                  type="button"
                  onClick={() => {
                    setModalOpen(false);
                    resetForm();
                  }}
                  className="px-4 py-2 border border-gray-300 rounded-lg hover:bg-gray-50 transition"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition"
                >
                  Create Return
                </button>
              </div>
            </form>
          )}

          {modalType === 'rejection' && (
            <form onSubmit={handleRejectionSubmit} className="space-y-4">
              <SapRow>
                <FloatingField label="Product" required span={6} filled={!!rejectionFormData.product_id}>
                  <select name="product" aria-label="Product"
                    value={rejectionFormData.product_id}
                    onChange={(e) => setRejectionFormData({ ...rejectionFormData, product_id: e.target.value, batch_id: '' })}
                    className={FLOAT_INPUT}
                    required
                  >
                    <option value="">Select Product</option>
                    {products.map((product) => (
                      <option key={product.id} value={product.id}>
                        {product.product_name} ({product.product_code})
                      </option>
                    ))}
                  </select>
                </FloatingField>

                <FloatingField label="Rejection Reason" required span={6} filled={!!rejectionFormData.rejection_reason}>
                  <select name="rejection_reason" aria-label="Rejection Reason"
                    value={rejectionFormData.rejection_reason}
                    onChange={(e) => setRejectionFormData({ ...rejectionFormData, rejection_reason: e.target.value })}
                    className={FLOAT_INPUT}
                    required
                  >
                    <option value="quality_failed">Quality Failed</option>
                    <option value="expired">Expired</option>
                    <option value="damaged">Damaged</option>
                    <option value="contaminated">Contaminated</option>
                    <option value="other">Other</option>
                  </select>
                </FloatingField>
              </SapRow>

              {rejectionFormData.product_id && (
                <SapRow>
                  <FloatingField label="Batch" required span={6} filled={!!rejectionFormData.batch_id}>
                    <select name="batch" aria-label="Batch"
                      value={rejectionFormData.batch_id}
                      onChange={(e) => setRejectionFormData({ ...rejectionFormData, batch_id: e.target.value })}
                      className={FLOAT_INPUT}
                      required
                    >
                      <option value="">Select Batch</option>
                      {availableBatches.map((batch) => (
                        <option key={batch.id} value={batch.id}>
                          {batch.batch_number} (Stock: {batch.current_stock})
                        </option>
                      ))}
                    </select>
                  </FloatingField>
                </SapRow>
              )}

              <SapRow>
                <FloatingField label="Quantity Rejected" required span={6} filled={!!rejectionFormData.quantity_rejected}>
                  <input name="quantity_rejected" aria-label="Quantity Rejected"
                    type="number"
                    value={rejectionFormData.quantity_rejected}
                    onChange={(e) => setRejectionFormData({ ...rejectionFormData, quantity_rejected: Number(e.target.value) })}
                    className={FLOAT_INPUT}
                    required
                    min="1"
                  />
                </FloatingField>

                <FloatingField label="Unit Cost" required span={6} filled={!!rejectionFormData.unit_cost}>
                  <MoneyInput
                    value={rejectionFormData.unit_cost}
                    onChange={(amount) => setRejectionFormData({ ...rejectionFormData, unit_cost: amount })}
                    className={FLOAT_INPUT}
                    required
                    min="0"
                    maximumFractionDigits={4}
                  />
                </FloatingField>
              </SapRow>

              <SapRow>
                <FloatingField label="Rejection Date" required span={6} filled={!!rejectionFormData.rejection_date}>
                  <input name="rejection_date" aria-label="Rejection Date"
                    type="date"
                    value={rejectionFormData.rejection_date}
                    onChange={(e) => setRejectionFormData({ ...rejectionFormData, rejection_date: e.target.value })}
                    className={FLOAT_INPUT}
                    required
                  />
                </FloatingField>
              </SapRow>

              <SapRow>
                <FloatingField label="Detailed Description" required span={12} textarea filled={!!rejectionFormData.rejection_details}>
                  <textarea name="detailed_description" aria-label="Detailed Description"
                    value={rejectionFormData.rejection_details}
                    onChange={(e) => setRejectionFormData({ ...rejectionFormData, rejection_details: e.target.value })}
                    className={FLOAT_TEXTAREA}
                    rows={3}
                    required
                  />
                </FloatingField>
              </SapRow>

              <div className="flex justify-end gap-3 pt-4">
                <button
                  type="button"
                  onClick={() => {
                    setModalOpen(false);
                    resetForm();
                  }}
                  className="px-4 py-2 border border-gray-300 rounded-lg hover:bg-gray-50 transition"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition"
                >
                  Report Rejection
                </button>
              </div>
            </form>
          )}
        </Modal>
      </div>
    </Layout>
  );
}
