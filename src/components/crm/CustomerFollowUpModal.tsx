import { useEffect, useState } from 'react';
import { supabase } from '../../lib/supabase';
import { X, Send, Calendar, Clock, AlertCircle } from 'lucide-react';
import { showToast } from '../ToastNotification';
import { ModalCloseButton } from '../ModalCloseButton';
import { FloatingField, FLOAT_INPUT, FLOAT_TEXTAREA } from '../finance/FloatingField';
import { SapRow } from '../finance/SapLayout';
import { EmailRecipientAutocompleteInput } from './EmailRecipientAutocompleteInput';
import { parseUniqueRecipientList } from '../../utils/emailContactAutocompleteUtils';
import { DEFAULT_SENDER_DISPLAY_NAMES, loadSenderDisplayNames } from '../../services/sourcingRecipients';
import { resolveCustomerQuotationFollowUpContext } from '../../utils/resolveInquiryReplyContext';
import { DEFAULT_COMPANY_SELF_EMAILS, deduplicateRecipientsAcrossLists } from '../../utils/gmailReplyAll';

interface Inquiry {
  id: string;
  inquiry_number: string;
  company_name: string;
  contact_person?: string | null;
  contact_email?: string | null;
  product_name: string;
  specification?: string | null;
  quantity?: string | null;
  offered_price?: number | null;
  offered_price_currency?: string | null;
  quote_sent_at?: string | null;
  price_sent_at?: string | null;
  next_follow_up?: string | null;
  crm_contact_id?: string | null;
}

interface Props {
  isOpen: boolean;
  onClose: () => void;
  inquiry: Inquiry;
  onRefresh: () => void;
}

export type FollowUpCategory =
  | 'COA Pending'
  | 'Specification Pending'
  | 'Revised Price Pending'
  | 'Price Negotiation'
  | 'Stock Confirmation'
  | 'Sample Pending'
  | 'Delivery Confirmation'
  | 'Customer Feedback'
  | 'Order Confirmation'
  | 'General Customer Question';

export function CustomerFollowUpModal({ isOpen, onClose, inquiry, onRefresh }: Props) {
  const [category, setCategory] = useState<FollowUpCategory>('Customer Feedback');
  const [sapjPromisedDate, setSapjPromisedDate] = useState<string>('');
  const [customerPromisedDate, setCustomerPromisedDate] = useState<string>('');
  const [followUpDate, setFollowUpDate] = useState(() => {
    const nextWeek = new Date();
    nextWeek.setDate(nextWeek.getDate() + 3);
    return nextWeek.toISOString().split('T')[0];
  });
  const [sendEmail, setSendEmail] = useState(true);
  const [recipientEmail, setRecipientEmail] = useState(inquiry.contact_email || '');
  const [subject, setSubject] = useState(
    `Follow-up: Quotation for ${inquiry.product_name} – ${inquiry.inquiry_number}`
  );
  const defaultFollowUpBody = `Dear Team,

We had shared our offer for the below requirement.

Kindly let us know if there is any update from your end.

Regards,
${DEFAULT_SENDER_DISPLAY_NAMES.sales}`;
  const [notes, setNotes] = useState(defaultFollowUpBody);
  const [saving, setSaving] = useState(false);
  const [threadMeta, setThreadMeta] = useState<{ threadId?: string; inReplyTo?: string; references?: string }>({});

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    loadSenderDisplayNames().then((names) => {
      if (cancelled) return;
      setNotes((prev) =>
        prev === defaultFollowUpBody
          ? `Dear Team,\n\nWe had shared our offer for the below requirement.\n\nKindly let us know if there is any update from your end.\n\nRegards,\n${names.sales}`
          : prev
      );
    });
    resolveCustomerQuotationFollowUpContext({
      inquiryId: inquiry.id,
      selfEmails: DEFAULT_COMPANY_SELF_EMAILS,
      senderEmail: 'sales@avira.co.id',
    })
      .then((ctx) => {
        if (cancelled || !ctx?.found) return;
        setThreadMeta({ threadId: ctx.threadId, inReplyTo: ctx.inReplyTo, references: ctx.references });
        if (ctx.subject) setSubject(ctx.subject);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isOpen, defaultFollowUpBody, inquiry.id]);

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error('Not authenticated');

      const now = new Date().toISOString();

      // 1. Send customer-facing follow up email from sales@avira.co.id if requested
      const deduped = deduplicateRecipientsAcrossLists({ to: parseUniqueRecipientList(recipientEmail) });
      const toEmails = deduped.to;
      if (sendEmail && toEmails.length > 0) {
        const { data: fnData, error: fnErr } = await supabase.functions.invoke('send-bulk-email', {
          body: {
            requiredSenderEmail: 'sales@avira.co.id',
            replyTo: 'sales@avira.co.id',
            workflowType: 'customer_quote',
            inquiryId: inquiry.id,
            mode: 'followup',
            threadId: threadMeta.threadId || undefined,
            inReplyTo: threadMeta.inReplyTo || undefined,
            references: threadMeta.references || undefined,
            toEmails,
            subject,
            body: `<div style="font-family:Arial,sans-serif;font-size:13px;line-height:1.5;color:#1f2937;">
              ${notes.replace(/\n/g, '<br/>')}
              <hr style="margin:16px 0;border:0;border-top:1px solid #e2e8f0;"/>
              <p style="color:#64748b;font-size:12px;">
                <strong>Requirement Details:</strong><br/>
                Inquiry Ref: ${inquiry.inquiry_number}<br/>
                Product: ${inquiry.product_name}${inquiry.specification ? ` (${inquiry.specification})` : ''}<br/>
                Quantity: ${inquiry.quantity || '-'}<br/>
                Quoted Offer: ${inquiry.offered_price ? `${inquiry.offered_price_currency || 'USD'} ${inquiry.offered_price}` : 'As quoted'}
              </p>
            </div>`,
            isHtml: true,
          },
        });

        if (fnErr || !fnData?.success) {
          throw new Error(fnData?.error || fnErr?.message || 'Failed to send customer follow-up email');
        }

        // Record crm_email_activities
        await supabase.from('crm_email_activities').insert({
          inquiry_id: inquiry.id,
          email_type: 'sent',
          from_email: 'sales@avira.co.id',
          to_email: [recipientEmail.trim()],
          subject,
          body: notes,
          sent_date: now,
          created_by: user.id,
        });
      }

      const activitySummary = `[${category}] ${notes}\nSAPJ Commitment: ${sapjPromisedDate || 'N/A'}\nCustomer Commitment: ${customerPromisedDate || 'N/A'}`;

      // 2. Record CRM Activity Log
      await supabase.from('crm_activities').insert({
        inquiry_id: inquiry.id,
        customer_id: inquiry.crm_contact_id || null,
        activity_type: sendEmail ? 'email' : 'note',
        subject: `[${inquiry.inquiry_number}] Customer Follow-up (${category})`,
        description: activitySummary,
        follow_up_date: followUpDate || null,
        is_completed: true,
        created_by: user.id,
      });

      // 3. Record Timeline event
      await supabase.from('crm_inquiry_timeline').insert({
        inquiry_id: inquiry.id,
        event_type: 'follow_up',
        event_title: sendEmail ? `Follow-up email sent (${category})` : `Follow-up scheduled (${category})`,
        event_description: `Next follow-up: ${followUpDate || 'Not set'}. SAPJ promised: ${sapjPromisedDate || 'None'}. Customer promised: ${customerPromisedDate || 'None'}. ${sendEmail ? 'Email sent from sales@avira.co.id.' : ''}`,
        performed_by: user.id,
        event_timestamp: now,
      });

      // 4. Update Inquiry next_follow_up
      await supabase.from('crm_inquiries').update({
        next_follow_up: followUpDate ? new Date(followUpDate).toISOString() : null,
        last_contact_date: now,
        updated_at: now,
      }).eq('id', inquiry.id);

      showToast({
        type: 'success',
        title: 'Follow-up Recorded',
        message: sendEmail ? 'Customer follow-up email sent from sales@avira.co.id.' : 'Next follow-up date updated.',
      });

      onRefresh();
      onClose();
    } catch (err: any) {
      console.error('Follow-up error:', err);
      showToast({ type: 'error', title: 'Follow-up Failed', message: err.message || 'Unable to save follow-up.' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-lg shadow-xl max-w-lg w-full overflow-hidden flex flex-col">
        {/* Header */}
        <div className="px-4 py-3 bg-gray-900 text-white flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Clock className="w-4 h-4 text-blue-400" />
            <h2 className="text-sm font-semibold">Customer Follow-up</h2>
          </div>
          <ModalCloseButton onClick={onClose} label="Close" variant="dark" />
        </div>

        {/* Sender banner */}
        <div className="px-4 py-2 bg-blue-50 border-b border-blue-200 text-xs text-blue-900 flex items-center justify-between">
          <span>Customer email sender:</span>
          <span className="font-mono font-bold bg-white px-2 py-0.5 rounded border border-blue-200">
            sales@avira.co.id
          </span>
        </div>

        {/* Form */}
        <form onSubmit={handleSubmit} className="p-4 space-y-3 flex-1 overflow-y-auto text-xs">
          <div>
            <label className="block text-gray-700 font-medium mb-1">Company / Customer</label>
            <div className="p-2 bg-gray-50 border border-gray-200 rounded text-gray-800 font-medium">
              {inquiry.company_name} · <span className="font-bold">{inquiry.product_name}</span> ({inquiry.inquiry_number})
            </div>
          </div>

          <SapRow>
            <FloatingField label="Pending Request Category" span={12} filled={!!category}>
              <select
                value={category}
                onChange={e => setCategory(e.target.value as FollowUpCategory)}
                className={FLOAT_INPUT}
              >
                <option value="COA Pending">COA Pending</option>
                <option value="Specification Pending">Specification Pending</option>
                <option value="Revised Price Pending">Revised Price Pending</option>
                <option value="Price Negotiation">Price Negotiation</option>
                <option value="Stock Confirmation">Stock Confirmation</option>
                <option value="Sample Pending">Sample Pending</option>
                <option value="Delivery Confirmation">Delivery Confirmation</option>
                <option value="Customer Feedback">Customer Feedback</option>
                <option value="Order Confirmation">Order Confirmation</option>
                <option value="General Customer Question">General Customer Question</option>
              </select>
            </FloatingField>
          </SapRow>

          <SapRow>
            <FloatingField label="SAPJ Promised Date (Our commitment)" span={4} filled={!!sapjPromisedDate} prefix={<Calendar className="w-3.5 h-3.5 text-blue-500" />}>
              <input
                type="date"
                value={sapjPromisedDate}
                onChange={e => setSapjPromisedDate(e.target.value)}
                className={FLOAT_INPUT}
              />
            </FloatingField>

            <FloatingField label="Customer Promised Date (Their reply)" span={4} filled={!!customerPromisedDate} prefix={<Calendar className="w-3.5 h-3.5 text-amber-500" />}>
              <input
                type="date"
                value={customerPromisedDate}
                onChange={e => setCustomerPromisedDate(e.target.value)}
                className={FLOAT_INPUT}
              />
            </FloatingField>

            <FloatingField label="SAPJ Next Follow-up Date" span={4} filled={!!followUpDate} prefix={<Calendar className="w-3.5 h-3.5 text-emerald-500" />}>
              <input
                type="date"
                value={followUpDate}
                onChange={e => setFollowUpDate(e.target.value)}
                className={FLOAT_INPUT}
              />
            </FloatingField>
          </SapRow>

          <div className="py-1">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={sendEmail}
                onChange={e => setSendEmail(e.target.checked)}
                className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
              />
              <span className="font-semibold text-gray-800">Queue follow-up email from sales@avira.co.id (Human Review Required)</span>
            </label>
          </div>

          {sendEmail && (
            <SapRow>
              <FloatingField label="Customer Recipient Email" span={6} filled={!!recipientEmail}>
                <EmailRecipientAutocompleteInput
                  name="recipient_email"
                  ariaLabel="Customer Recipient Email"
                  value={recipientEmail}
                  onChange={setRecipientEmail}
                  placeholder="customer@example.com"
                />
              </FloatingField>

              <FloatingField label="Subject" span={6} filled={!!subject}>
                <input
                  type="text"
                  value={subject}
                  onChange={e => setSubject(e.target.value)}
                  required={sendEmail}
                  className={FLOAT_INPUT}
                />
              </FloatingField>
            </SapRow>
          )}

          <SapRow>
            <FloatingField
              label={sendEmail ? 'Email Message' : 'Internal Follow-up Notes'}
              textarea
              span={12}
              filled={!!notes}
            >
              <textarea
                value={notes}
                onChange={e => setNotes(e.target.value)}
                rows={6}
                required
                className={FLOAT_TEXTAREA}
              />
            </FloatingField>
          </SapRow>
        </form>

        {/* Footer */}
        <div className="px-4 py-3 bg-gray-50 border-t border-gray-200 flex items-center justify-between">
          <div className="text-[11px] text-gray-500 flex items-center gap-1">
            <AlertCircle className="w-3.5 h-3.5 text-blue-500" />
            Threading & activity logged automatically
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              className="px-3 py-1.5 text-xs border border-gray-300 rounded hover:bg-white transition"
            >
              Cancel
            </button>
            <button
              onClick={handleSubmit}
              disabled={saving}
              className="flex items-center gap-1.5 px-3.5 py-1.5 text-xs bg-blue-600 text-white rounded hover:bg-blue-700 transition font-medium disabled:opacity-50"
            >
              <Send className="w-3.5 h-3.5" />
              {saving ? 'Saving...' : sendEmail ? 'Send & Record' : 'Record Follow-up'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
