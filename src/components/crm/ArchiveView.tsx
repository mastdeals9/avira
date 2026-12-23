import { useState, useEffect, useCallback } from 'react';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../contexts/AuthContext';
import * as XLSX from 'xlsx';
import {
  Search, Archive, Eye, RotateCcw, Download,
  AlertCircle, ChevronLeft, ChevronRight, FileText, Mail, DollarSign, Clock
} from 'lucide-react';
import { Modal } from '../Modal';
import { PipelineStatusBadge } from './PipelineStatusBadge';
import { sanitizeExportRows } from '../../utils/csvSafe';
import { invalidateCrmInquiriesCache } from './inquiries/useCrmInquiries';
import { getSignedUrlCached, openDocumentUrlSafely } from '../../utils/signedUrlCache';

interface ArchivedInquiry {
  id: string;
  inquiry_number: string;
  inquiry_date: string;
  product_name: string;
  quantity: string;
  company_name: string;
  supplier_name: string | null;
  offered_price: number | null;
  offered_price_currency: string;
  lost_reason: string | null;
  lost_at: string | null;
  competitor_name: string | null;
  competitor_price: number | null;
  remarks: string | null;
  pipeline_status: string;
  is_archived?: boolean;
  archived_at?: string | null;
  archive_reason?: string | null;
}

interface ArchiveViewProps {
  canManage: boolean;
  onRefresh: () => void;
}

const ARCHIVE_PAGE_SIZE = 50;

export function ArchiveView({ canManage, onRefresh }: ArchiveViewProps) {
  const { profile } = useAuth();
  const [archivedInquiries, setArchivedInquiries] = useState<ArchivedInquiry[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [selectedInquiry, setSelectedInquiry] = useState<ArchivedInquiry | null>(null);
  const [detailModalOpen, setDetailModalOpen] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailTab, setDetailTab] = useState<'overview' | 'pricing' | 'emails' | 'docs' | 'timeline'>('overview');
  const [detailPricing, setDetailPricing] = useState<any[]>([]);
  const [detailEmails, setDetailEmails] = useState<any[]>([]);
  const [detailDocs, setDetailDocs] = useState<any[]>([]);
  const [detailTimeline, setDetailTimeline] = useState<any[]>([]);

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(searchTerm.trim());
      setPage(1);
    }, 250);
    return () => clearTimeout(t);
  }, [searchTerm]);

  const loadArchivedInquiries = useCallback(async () => {
    setLoading(true);
    try {
      const from = (page - 1) * ARCHIVE_PAGE_SIZE;
      const to = from + ARCHIVE_PAGE_SIZE - 1;

      let query = supabase
        .from('crm_inquiries')
        .select(
          'id,inquiry_number,inquiry_date,product_name,quantity,company_name,supplier_name,offered_price,offered_price_currency,lost_reason,lost_at,competitor_name,competitor_price,remarks,pipeline_status,is_archived,archived_at,archive_reason',
          { count: 'exact' }
        )
        .or('is_archived.eq.true,pipeline_status.eq.lost');

      if (startDate) query = query.gte('inquiry_date', startDate);
      if (endDate) query = query.lte('inquiry_date', endDate);
      if (debouncedSearch) {
        const safe = debouncedSearch.replace(/[%_,()]/g, ' ').trim();
        if (safe) {
          query = query.or(
            `inquiry_number.ilike.%${safe}%,company_name.ilike.%${safe}%,product_name.ilike.%${safe}%,lost_reason.ilike.%${safe}%`
          );
        }
      }

      const { data, count, error } = await query
        .order('inquiry_date', { ascending: false })
        .range(from, to);

      if (error) throw error;
      setArchivedInquiries((data as ArchivedInquiry[]) || []);
      setTotalCount(typeof count === 'number' ? count : (data?.length || 0));
    } catch (error) {
      console.error('Error loading archived inquiries:', error);
    } finally {
      setLoading(false);
    }
  }, [page, startDate, endDate, debouncedSearch]);

  useEffect(() => {
    void loadArchivedInquiries();
  }, [loadArchivedInquiries]);

  const openDetailModal = async (inquiry: ArchivedInquiry) => {
    setSelectedInquiry(inquiry);
    setDetailTab('overview');
    setDetailModalOpen(true);
    setDetailLoading(true);
    try {
      const [optsRes, emailsRes, docsRes, timelineRes] = await Promise.all([
        supabase
          .from('crm_inquiry_pricing_options')
          .select('*')
          .eq('inquiry_id', inquiry.id)
          .order('created_at', { ascending: false }),
        supabase
          .from('crm_email_activities')
          .select('id,email_type,from_email,to_email,subject,sent_date,gmail_message_id,gmail_thread_id')
          .eq('inquiry_id', inquiry.id)
          .order('sent_date', { ascending: false }),
        supabase
          .from('crm_product_documents')
          .select('id,document_type,display_file_name,original_file_name,make,storage_bucket,storage_path,lifecycle_status,created_at')
          .eq('inquiry_id', inquiry.id)
          .order('created_at', { ascending: false }),
        supabase
          .from('crm_inquiry_timeline')
          .select('id,event_type,event_title,event_description,event_timestamp')
          .eq('inquiry_id', inquiry.id)
          .order('event_timestamp', { ascending: false })
          .limit(50),
      ]);
      setDetailPricing(optsRes.data || []);
      setDetailEmails(emailsRes.data || []);
      setDetailDocs(docsRes.data || []);
      setDetailTimeline(timelineRes.data || []);
    } catch (err) {
      console.error('Error loading archived inquiry history:', err);
    } finally {
      setDetailLoading(false);
    }
  };

  const handleReopen = async (inquiry: ArchivedInquiry) => {
    if (!canManage) {
      alert('You do not have permission to reopen archived inquiries.');
      return;
    }
    if (
      !confirm(
        `Reopen inquiry #${inquiry.inquiry_number} and move it back to active CRM? (Historical cancelled reminders and dismissed tasks will remain closed.)`
      )
    ) {
      return;
    }

    try {
      const { error } = await supabase.rpc('reopen_archived_inquiry', {
        p_inquiry_id: inquiry.id,
        p_restore_status: 'in_progress',
      });
      if (error) throw error;

      invalidateCrmInquiriesCache();
      alert('Inquiry reopened and moved to active CRM!');
      await loadArchivedInquiries();
      onRefresh();
    } catch (error) {
      console.error('Error reopening inquiry:', error);
      alert('Failed to reopen inquiry. Please try again.');
    }
  };

  const exportToExcel = () => {
    try {
      const exportData = archivedInquiries.map((inq) => ({
        'Inquiry No.': inq.inquiry_number,
        'Inquiry Date': inq.inquiry_date ? new Date(inq.inquiry_date).toLocaleDateString('en-GB') : '-',
        'Customer': inq.company_name,
        'Product': inq.product_name,
        'Qty': inq.quantity,
        'Pipeline Status': inq.pipeline_status || '-',
        'Offered Price': inq.offered_price ? `${inq.offered_price} ${inq.offered_price_currency}` : '-',
        'Supplier': inq.supplier_name || '-',
        'Archive / Lost Reason': inq.lost_reason || inq.archive_reason || '-',
        'Archived Date': (inq.archived_at || inq.lost_at)
          ? new Date((inq.archived_at || inq.lost_at)!).toLocaleDateString('en-GB')
          : '-',
        'Remarks': inq.remarks || '-',
      }));

      const ws = XLSX.utils.json_to_sheet(sanitizeExportRows(exportData));
      ws['!cols'] = [
        { wch: 15 }, { wch: 14 }, { wch: 28 }, { wch: 28 }, { wch: 12 },
        { wch: 16 }, { wch: 16 }, { wch: 22 }, { wch: 28 }, { wch: 14 }, { wch: 30 },
      ];

      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'CRM Archive');
      const fileName = `CRM-Archive-${new Date().toISOString().split('T')[0]}.xlsx`;
      XLSX.writeFile(wb, fileName);
      alert(`Exported ${exportData.length} archived inquiries to ${fileName}`);
    } catch (error) {
      console.error('Export error:', error);
      alert('Failed to export data. Please try again.');
    }
  };

  const totalPages = Math.max(1, Math.ceil(totalCount / ARCHIVE_PAGE_SIZE));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold text-gray-900 flex items-center gap-2">
            <Archive className="w-6 h-6 text-slate-700" />
            Historical CRM &amp; Lost Deals Archive
          </h2>
          <p className="text-sm text-gray-600 mt-1">
            Inquiries archived before 15 Oct 2026 and closed lost deals. All historical emails, pricing, documents, and timelines remain preserved.
          </p>
        </div>
        <button
          onClick={exportToExcel}
          className="flex items-center gap-2 px-4 py-2 bg-green-600 text-white rounded-lg hover:bg-green-700 transition text-sm"
        >
          <Download className="w-4 h-4" />
          Export Page to Excel
        </button>
      </div>

      <div className="bg-white rounded-lg border border-gray-200 p-4">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex-1 min-w-[240px] relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
            <input
              name="search_term"
              aria-label="Search archived inquiries"
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Search by inquiry no, customer, product, or lost reason..."
              className="w-full pl-9 pr-4 py-2 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
            />
          </div>
          <div className="flex items-center gap-2 text-xs">
            <label className="text-gray-600">From</label>
            <input
              type="date"
              value={startDate}
              onChange={(e) => { setStartDate(e.target.value); setPage(1); }}
              className="px-2 py-1.5 border border-gray-300 rounded-lg text-xs"
            />
            <label className="text-gray-600">To</label>
            <input
              type="date"
              value={endDate}
              onChange={(e) => { setEndDate(e.target.value); setPage(1); }}
              className="px-2 py-1.5 border border-gray-300 rounded-lg text-xs"
            />
            {(startDate || endDate || searchTerm) && (
              <button
                type="button"
                onClick={() => { setStartDate(''); setEndDate(''); setSearchTerm(''); setPage(1); }}
                className="px-2.5 py-1.5 text-xs text-gray-600 hover:text-gray-900 border border-gray-200 rounded-lg"
              >
                Clear
              </button>
            )}
          </div>
          <div className="text-sm text-gray-600">
            <span className="font-semibold">{totalCount}</span> archived inquiries
          </div>
        </div>
      </div>

      {loading ? (
        <div className="flex items-center justify-center py-12 bg-white rounded-lg border border-gray-200">
          <div className="w-8 h-8 border-4 border-blue-600 border-t-transparent rounded-full animate-spin" />
        </div>
      ) : archivedInquiries.length === 0 ? (
        <div className="bg-white rounded-lg border border-gray-200 p-12 text-center">
          <Archive className="w-12 h-12 text-gray-300 mx-auto mb-3" />
          <p className="text-gray-500">
            {debouncedSearch || startDate || endDate ? 'No archived inquiries match your filters.' : 'No archived inquiries yet.'}
          </p>
        </div>
      ) : (
        <div className="bg-white rounded-lg border border-gray-200 overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead className="bg-gray-50 border-b border-gray-200">
                <tr>
                  <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Inquiry No.</th>
                  <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Inquiry Date</th>
                  <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Customer</th>
                  <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Product</th>
                  <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Qty</th>
                  <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Status</th>
                  {profile?.role === 'admin' && (
                    <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Offered</th>
                  )}
                  <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Reason</th>
                  <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Archived Date</th>
                  <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200">
                {archivedInquiries.map((inquiry) => {
                  const archivedStamp = inquiry.archived_at || inquiry.lost_at;
                  return (
                    <tr key={inquiry.id} className="hover:bg-gray-50 transition">
                      <td className="px-4 py-3 text-sm font-medium text-gray-900 whitespace-nowrap">{inquiry.inquiry_number}</td>
                      <td className="px-4 py-3 text-sm text-gray-600 whitespace-nowrap">
                        {new Date(inquiry.inquiry_date).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}
                      </td>
                      <td className="px-4 py-3 text-sm text-gray-900">{inquiry.company_name}</td>
                      <td className="px-4 py-3 text-sm text-gray-900">{inquiry.product_name}</td>
                      <td className="px-4 py-3 text-sm text-gray-600 whitespace-nowrap">{inquiry.quantity}</td>
                      <td className="px-4 py-3 text-sm">
                        <PipelineStatusBadge status={inquiry.pipeline_status || 'new'} />
                      </td>
                      {profile?.role === 'admin' && (
                        <td className="px-4 py-3 text-sm text-gray-900 whitespace-nowrap">
                          {inquiry.offered_price
                            ? `${inquiry.offered_price.toLocaleString('en-US', { minimumFractionDigits: 2 })} ${inquiry.offered_price_currency || 'USD'}`
                            : '-'}
                        </td>
                      )}
                      <td className="px-4 py-3 text-sm text-gray-700 max-w-xs truncate">
                        {inquiry.lost_reason || (inquiry.archive_reason === 'historical_cutoff_2026_10_15' ? 'Historical (< 15 Oct 2026)' : inquiry.archive_reason || '-')}
                      </td>
                      <td className="px-4 py-3 text-sm text-gray-600 whitespace-nowrap">
                        {archivedStamp
                          ? new Date(archivedStamp).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
                          : '-'}
                      </td>
                      <td className="px-4 py-3 text-sm">
                        <div className="flex items-center gap-2">
                          <button
                            onClick={() => void openDetailModal(inquiry)}
                            className="p-1 text-blue-600 hover:bg-blue-50 rounded transition"
                            title="View Historical Details"
                          >
                            <Eye className="w-4 h-4" />
                          </button>
                          {canManage && (
                            <button
                              onClick={() => void handleReopen(inquiry)}
                              className="p-1 text-green-600 hover:bg-green-50 rounded transition"
                              title="Reopen to Active CRM"
                            >
                              <RotateCcw className="w-4 h-4" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {totalPages > 1 && (
            <div className="px-4 py-3 border-t border-gray-200 bg-gray-50 flex items-center justify-between text-xs text-gray-600">
              <span>
                Page {page} of {totalPages} ({totalCount} records)
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="px-2.5 py-1 border border-gray-300 rounded bg-white disabled:opacity-40 inline-flex items-center gap-1"
                >
                  <ChevronLeft className="w-3.5 h-3.5" /> Prev
                </button>
                <button
                  type="button"
                  disabled={page >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  className="px-2.5 py-1 border border-gray-300 rounded bg-white disabled:opacity-40 inline-flex items-center gap-1"
                >
                  Next <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {selectedInquiry && (
        <Modal
          isOpen={detailModalOpen}
          onClose={() => {
            setDetailModalOpen(false);
            setSelectedInquiry(null);
          }}
          title={`Archived Inquiry #${selectedInquiry.inquiry_number}`}
        >
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b">
              <div className="flex items-center gap-2">
                <PipelineStatusBadge status={selectedInquiry.pipeline_status || 'new'} />
                <span className="text-xs text-gray-500">
                  Inquiry Date: {new Date(selectedInquiry.inquiry_date).toLocaleDateString('en-GB')}
                  {(selectedInquiry.archived_at || selectedInquiry.lost_at)
                    ? ` · Archived: ${new Date((selectedInquiry.archived_at || selectedInquiry.lost_at)!).toLocaleDateString('en-GB')}`
                    : ''}
                </span>
              </div>
              {canManage && (
                <button
                  onClick={() => {
                    void handleReopen(selectedInquiry);
                    setDetailModalOpen(false);
                  }}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-green-600 text-white rounded-lg hover:bg-green-700 transition"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  Reopen to Active CRM
                </button>
              )}
            </div>

            <div className="flex gap-1 border-b border-gray-200 text-xs">
              {[
                { key: 'overview', label: 'Overview', icon: AlertCircle },
                { key: 'pricing', label: `Pricing (${detailPricing.length})`, icon: DollarSign },
                { key: 'emails', label: `Emails (${detailEmails.length})`, icon: Mail },
                { key: 'docs', label: `Documents (${detailDocs.length})`, icon: FileText },
                { key: 'timeline', label: `Timeline (${detailTimeline.length})`, icon: Clock },
              ].map((t) => (
                <button
                  key={t.key}
                  type="button"
                  onClick={() => setDetailTab(t.key as any)}
                  className={`px-3 py-2 font-medium inline-flex items-center gap-1 border-b-2 ${
                    detailTab === t.key ? 'border-blue-600 text-blue-700' : 'border-transparent text-gray-600 hover:text-gray-900'
                  }`}
                >
                  <t.icon className="w-3.5 h-3.5" />
                  {t.label}
                </button>
              ))}
            </div>

            {detailLoading ? (
              <div className="py-8 text-center text-xs text-gray-500">Loading historical records...</div>
            ) : detailTab === 'overview' ? (
              <div className="space-y-3">
                <div className="grid grid-cols-2 gap-3 text-sm">
                  <div>
                    <span className="block text-xs text-gray-500">Customer</span>
                    <span className="font-medium text-gray-900">{selectedInquiry.company_name}</span>
                  </div>
                  <div>
                    <span className="block text-xs text-gray-500">Product</span>
                    <span className="font-medium text-gray-900">{selectedInquiry.product_name}</span>
                  </div>
                  <div>
                    <span className="block text-xs text-gray-500">Quantity</span>
                    <span className="text-gray-900">{selectedInquiry.quantity}</span>
                  </div>
                  <div>
                    <span className="block text-xs text-gray-500">Supplier</span>
                    <span className="text-gray-900">{selectedInquiry.supplier_name || '-'}</span>
                  </div>
                </div>
                {selectedInquiry.lost_reason && (
                  <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-xs text-red-800">
                    <strong>Lost Reason:</strong> {selectedInquiry.lost_reason}
                  </div>
                )}
                {selectedInquiry.remarks && (
                  <div className="bg-gray-50 rounded p-3 text-xs text-gray-800">
                    <strong>Remarks:</strong> {selectedInquiry.remarks}
                  </div>
                )}
              </div>
            ) : detailTab === 'pricing' ? (
              <div className="space-y-2 max-h-64 overflow-y-auto text-xs">
                {detailPricing.length === 0 ? (
                  <p className="text-gray-500">No historical pricing options recorded.</p>
                ) : detailPricing.map((opt) => (
                  <div key={opt.id} className="border rounded p-2.5 bg-gray-50 flex justify-between gap-2">
                    <div>
                      <div className="font-medium text-gray-900">{opt.offered_make || 'Unspecified Make'} · {opt.supplier || '-'}</div>
                      <div className="text-gray-600">
                        Source: {opt.source_currency} {opt.source_price ?? '-'} {opt.packing ? `· Pack: ${opt.packing}` : ''}
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="font-mono font-semibold text-blue-700">
                        {opt.selling_price != null ? `${opt.selling_currency || 'USD'} ${opt.selling_price}` : '-'}
                      </div>
                      {opt.is_selected && <span className="text-[10px] text-emerald-700 font-medium">Selected</span>}
                    </div>
                  </div>
                ))}
              </div>
            ) : detailTab === 'emails' ? (
              <div className="space-y-2 max-h-64 overflow-y-auto text-xs">
                {detailEmails.length === 0 ? (
                  <p className="text-gray-500">No historical email activities recorded.</p>
                ) : detailEmails.map((em) => (
                  <div key={em.id} className="border rounded p-2.5 bg-gray-50">
                    <div className="font-medium text-gray-900">{em.subject || '(No subject)'}</div>
                    <div className="text-gray-600 mt-0.5">
                      {em.email_type} · From: {em.from_email} · {em.sent_date ? new Date(em.sent_date).toLocaleString() : '-'}
                    </div>
                  </div>
                ))}
              </div>
            ) : detailTab === 'docs' ? (
              <div className="space-y-2 max-h-64 overflow-y-auto text-xs">
                {detailDocs.length === 0 ? (
                  <p className="text-gray-500">No historical documents recorded.</p>
                ) : detailDocs.map((doc) => (
                  <div key={doc.id} className="border rounded p-2.5 bg-gray-50 flex items-center justify-between gap-2">
                    <div>
                      <div className="font-medium text-gray-900">{doc.display_file_name || doc.original_file_name}</div>
                      <div className="text-gray-600">{doc.document_type} {doc.make ? `· ${doc.make}` : ''}</div>
                    </div>
                    {doc.storage_path ? (
                      <button
                        type="button"
                        onClick={async () => {
                          const url = await getSignedUrlCached(doc.storage_bucket || 'crm-documents', doc.storage_path, 300);
                          if (url) openDocumentUrlSafely(url);
                        }}
                        className="px-2 py-1 bg-blue-600 text-white rounded hover:bg-blue-700"
                      >
                        View
                      </button>
                    ) : (
                      <span className="text-amber-700">No file path</span>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <div className="space-y-2 max-h-64 overflow-y-auto text-xs">
                {detailTimeline.length === 0 ? (
                  <p className="text-gray-500">No timeline events recorded.</p>
                ) : detailTimeline.map((ev) => (
                  <div key={ev.id} className="border-l-2 border-blue-400 pl-2.5 py-1">
                    <div className="font-medium text-gray-900">{ev.event_title}</div>
                    <div className="text-gray-600">{ev.event_description}</div>
                    <div className="text-[10px] text-gray-400">{new Date(ev.event_timestamp).toLocaleString()}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}
