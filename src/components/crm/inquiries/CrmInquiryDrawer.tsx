import { useEffect, useState } from 'react';
import DOMPurify from 'dompurify';
import { supabase } from '../../../lib/supabase';
import { useAuth } from '../../../contexts/AuthContext';
import { canSeeInternalPricing } from '../../../utils/permissions';
import { useNavigation } from '../../../contexts/NavigationContext';
import { showToast } from '../../ToastNotification';
import { SpeechToTextButton } from '../SpeechToTextButton';
import { getSignedUrlCached, openDocumentUrlSafely } from '../../../utils/signedUrlCache';
import { findBankedDocumentsForProductMake } from '../../../services/crm/documentBankService';
import { EnquiryWhatsAppService } from '../../../services/enquiry/EnquiryWhatsAppService';
import { PipelineStatusBadge } from '../PipelineStatusBadge';
import { KunalCustomerQuoteModal } from '../KunalCustomerQuoteModal';
import {
  X,
  User,
  Building,
  Mail,
  Phone,
  FileText,
  MessageSquare,
  Paperclip,
  CheckCircle2,
  AlertTriangle,
  Clock,
  Calendar,
  Send,
  Eye,
  Download,
  Plus,
  Edit3,
  ExternalLink,
  ChevronDown,
  ChevronUp,
  Tag,
  DollarSign,
  Truck,
  Sparkles,
  RefreshCw,
  ArrowRight,
  FolderArchive,
} from 'lucide-react';
import { AttachFromDocumentBankModal } from '../../documents/AttachFromDocumentBankModal';
import { ModalCloseButton } from '../../ModalCloseButton';
import { linkUniversalDocument } from '../../../services/documents/universalDocumentBankService';
import {
  buildVerifiedThreadTargets,
  classifyEmailCorrespondence,
  deduplicateConversationEvents,
  type EmailCorrespondenceClass,
} from '../../../utils/crmConversationUtils';
import { resolveInquiryReplyContext, scoreCustomerConversationCandidate } from '../../../utils/resolveInquiryReplyContext';

interface InquiryDetail {
  id: string;
  inquiry_number: string;
  company_name: string;
  product_name: string;
  specification?: string | null;
  quantity?: string | null;
  status: string;
  pipeline_status?: string | null;
  inquiry_date: string;
  contact_person?: string | null;
  contact_email?: string | null;
  contact_phone?: string | null;
  supplier_name?: string | null;
  supplier_country?: string | null;
  requested_make?: string | null;
  offered_make?: string | null;
  purchase_price?: number | null;
  purchase_price_currency?: string | null;
  offered_price?: number | null;
  offered_price_currency?: string | null;
  delivery_date?: string | null;
  delivery_terms?: string | null;
  aceerp_no?: string | null;
  remarks?: string | null;
  internal_notes?: string | null;
  customer_id?: string | null;
  crm_contact_id?: string | null;
  assigned_to?: string | null;
  user_profiles?: {
    full_name: string;
  };
}

interface TimelineEvent {
  id: string;
  channel: 'email' | 'whatsapp' | 'internal';
  direction: 'inbound' | 'outbound' | 'internal';
  title: string;
  gmailMessageId?: string | null;
  correspondenceClass?: EmailCorrespondenceClass;
  sender: string;
  recipient?: string;
  cc?: string;
  subject?: string;
  timestamp: string;
  body: string;
  bodyHtml?: string;
  sourceType?: 'gmail' | 'crm' | 'whatsapp' | 'internal';
  attachments?: Array<{
    filename: string;
    size?: number;
    storagePath?: string | null;
  }>;
}

interface InquiryDoc {
  id: string;
  filename: string;
  documentType: string;
  make?: string | null;
  specification?: string | null;
  isPermanent?: boolean;
  storagePath?: string | null;
  created_at: string;
}

interface Props {
  isOpen: boolean;
  onClose: () => void;
  inquiry: InquiryDetail | null;
  onRefresh?: () => void;
  onOpenCustomer?: (customerId: string) => void;
}

type TabKey = 'overview' | 'conversation';

export function CrmInquiryDrawer({ isOpen, onClose, inquiry, onRefresh, onOpenCustomer }: Props) {
  const { hasPermission } = useAuth();
  const canAccessInternalPricing = hasPermission('sensitive.crm.internal_pricing');
  const { setCurrentPage, setNavigationData } = useNavigation();
  const [activeTab, setActiveTab] = useState<TabKey>('overview');
  const [pricingSectionExpanded, setPricingSectionExpanded] = useState(false);
  const [documentsSectionExpanded, setDocumentsSectionExpanded] = useState(false);
  const [showAllActivity, setShowAllActivity] = useState(false);

  // Pricing & sourcing state
  const [aiPricingReview, setAiPricingReview] = useState<any>(null);
  const [landedCost, setLandedCost] = useState<number | null>(null);
  const [pricingOptions, setPricingOptions] = useState<any[]>([]);
  const [acceptingOptionId, setAcceptingOptionId] = useState<string | null>(null);
  const [showQuoteModal, setShowQuoteModal] = useState(false);

  // Unified timeline state (Email + WhatsApp + Internal)
  const [timelineEvents, setTimelineEvents] = useState<TimelineEvent[]>([]);
  const [loadingTimeline, setLoadingTimeline] = useState(false);

  // Documents state
  const [documents, setDocuments] = useState<InquiryDoc[]>([]);
  const [loadingDocs, setLoadingDocs] = useState(false);
  const [bankModalOpen, setBankModalOpen] = useState(false);

  const handleAttachFromBank = async (doc: any) => {
    if (!inquiry) return;
    try {
      await linkUniversalDocument({
        documentId: doc.id,
        entityType: 'crm_inquiry',
        entityId: inquiry.id,
        productId: doc.primary_product_id || undefined,
        productSourceId: doc.primary_product_source_id || undefined,
      });

      const { data: newDoc, error } = await supabase
        .from('crm_product_documents')
        .insert({
          inquiry_id: inquiry.id,
          product_name: inquiry.product_name,
          make: doc.make_name || inquiry.offered_make || inquiry.requested_make || null,
          document_type: doc.document_type || 'COA',
          specification: doc.specification || null,
          is_permanent: true,
          lifecycle_status: 'BANKED',
          original_file_name: doc.original_file_name || doc.title,
          display_file_name: `[Bank] ${doc.title}`,
          storage_bucket: doc.storage_bucket || 'product-documents',
          storage_path: doc.storage_path || '',
          file_size: doc.file_size || null,
        })
        .select('id')
        .single();

      if (error) console.warn('Could not insert legacy crm_product_documents ref:', error);

      setDocuments(prev => [
        ...prev,
        {
          id: newDoc?.id || doc.id,
          filename: doc.original_file_name || doc.title,
          documentType: doc.document_type || 'COA',
          make: doc.make_name,
          specification: doc.specification,
          isPermanent: true,
          storagePath: doc.storage_path,
          created_at: new Date().toISOString(),
        },
      ]);

      showToast({
        type: 'success',
        title: 'Attached from Bank',
        message: `Attached "${doc.title}" to ${inquiry.inquiry_number}`,
      });
    } catch (err: any) {
      showToast({ type: 'error', title: 'Attach Failed', message: err.message || 'Could not attach document' });
    } finally {
      setBankModalOpen(false);
    }
  };

  // Activities & Reminders
  const [activities, setActivities] = useState<any[]>([]);
  const [reminders, setReminders] = useState<any[]>([]);

  // Reply state
  const [replyChannel, setReplyChannel] = useState<'email' | 'whatsapp'>('email');
  const [replyText, setReplyText] = useState('');
  const [sendingReply, setSendingReply] = useState(false);

  // Status editing
  const [currentStage, setCurrentStage] = useState(inquiry?.pipeline_status || 'new');
  const [updatingStage, setUpdatingStage] = useState(false);

  // Quick activity note
  const [newNote, setNewNote] = useState('');
  const [savingNote, setSavingNote] = useState(false);

  // Staff Assignment State
  const [staffProfiles, setStaffProfiles] = useState<Array<{ id: string; full_name: string; email?: string }>>([]);
  const [currentAssignedTo, setCurrentAssignedTo] = useState<string | null>(inquiry?.assigned_to || null);
  const [isReassigning, setIsReassigning] = useState(false);

  useEffect(() => {
    supabase
      .from('user_profiles')
      .select('id, full_name, email')
      .order('full_name', { ascending: true })
      .then(({ data }) => {
        if (data) setStaffProfiles(data);
      });
  }, []);

  const handleReassignStaff = async (newStaffId: string) => {
    if (!inquiry) return;
    setIsReassigning(true);
    try {
      const targetStaff = staffProfiles.find(s => s.id === newStaffId);
      const assignedName = targetStaff?.full_name || 'Unassigned';

      const { error } = await supabase
        .from('crm_inquiries')
        .update({ assigned_to: newStaffId || null })
        .eq('id', inquiry.id);

      if (error) throw error;

      // Log audit activity
      const { data: auth } = await supabase.auth.getUser();
      await supabase.from('crm_activities').insert({
        inquiry_id: inquiry.id,
        customer_id: inquiry.crm_contact_id || null,
        activity_type: 'note',
        subject: `[${inquiry.inquiry_number}] Salesperson reassigned to ${assignedName}`,
        description: `Inquiry ${inquiry.inquiry_number} reassigned to ${assignedName}.`,
        created_by: auth.user?.id || null,
        is_completed: true,
      });

      setCurrentAssignedTo(newStaffId || null);
      if (onRefresh) onRefresh();
      showToast({ type: 'success', title: 'Salesperson Reassigned', message: `Assigned to ${assignedName}` });
    } catch (err: any) {
      showToast({ type: 'error', title: 'Reassignment Failed', message: err.message || 'Could not update staff assignment' });
    } finally {
      setIsReassigning(false);
    }
  };

  useEffect(() => {
    if (inquiry) {
      setCurrentStage(inquiry.pipeline_status || 'new');
      setCurrentAssignedTo(inquiry.assigned_to || null);
      loadInquiryDetails(inquiry.id);
    }
  }, [inquiry?.id]);

  const loadInquiryDetails = async (inquiryId: string) => {
    setLoadingTimeline(true);
    setLoadingDocs(true);
    try {
      // 1. Fetch AI Pricing Review & Sourcing Options (Owner / Admin only)
      let rev: any = null;
      if (canAccessInternalPricing) {
        const { data: revData } = await supabase
          .from('kunal_ai_email_reviews')
          .select('*')
          .eq('matched_inquiry_id', inquiryId)
          .order('scanned_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        rev = revData;

        setAiPricingReview(rev);
        const rawPrice = rev?.source_price ?? rev?.raw_result?.detected_data?.source_price ?? rev?.raw_result?.sourcePrice;
        if (rawPrice != null && !isNaN(Number(rawPrice))) {
          const sp = Number(rawPrice);
          const curr = rev?.source_currency || rev?.raw_result?.detected_data?.source_currency || rev?.raw_result?.sourceCurrency || 'INR';
          const rate = curr === 'USD' ? 16200 : 185;
          setLandedCost(Math.round(sp * rate * 1.075));
        } else {
          setLandedCost(null);
        }

        const { data: pricingOpts } = await supabase
          .from('crm_inquiry_pricing_options')
          .select('*')
          .eq('inquiry_id', inquiryId)
          .order('is_selected', { ascending: false })
          .order('created_at', { ascending: true });

        setPricingOptions(pricingOpts || []);
      } else {
        setAiPricingReview(null);
        setLandedCost(null);
        setPricingOptions([]);
      }

      // 2. Fetch Unified Timeline Events (Email + WhatsApp + Internal)
      const events: TimelineEvent[] = [];

      // A. Fetch Email Links + CRM Email Activities + Source Inbox first so we load
      // verified Gmail threads for both customer (sales@avira.co.id) and supplier (kunal@avira.co.id).
      let hasLoadedGmailThread = false;
      const [{ data: inqLinks }, { data: emailActs }, { data: supplierReviewRows }] = await Promise.all([
        supabase
          .from('email_inquiry_links')
          .select('gmail_message_id, gmail_thread_id, link_type, created_by')
          .eq('inquiry_id', inquiryId),
        supabase
          .from('crm_email_activities')
          .select('*')
          .eq('inquiry_id', inquiryId)
          .order('sent_date', { ascending: true }),
        supabase
          .from('kunal_ai_email_reviews')
          .select('gmail_message_id, gmail_thread_id')
          .eq('matched_inquiry_id', inquiryId),
      ]);

      const supplierIds = new Set<string>();
      for (const sr of supplierReviewRows || []) {
        if (sr.gmail_message_id) supplierIds.add(sr.gmail_message_id);
        if (sr.gmail_thread_id) supplierIds.add(sr.gmail_thread_id);
      }

      const verifiedTargets = buildVerifiedThreadTargets({
        links: inqLinks || [],
        supplierThreadOrMsgIds: supplierIds,
        reviewEvidence: rev?.evidence ? { threadId: rev.evidence.threadId, messageId: rev.evidence.messageId } : null,
      }).slice(0, 6);

      await Promise.all(
        verifiedTargets.map(async (target) => {
          try {
            const { data: threadData } = await supabase.functions.invoke('gmail-inbox-message', {
              body: {
                account: 'crm',
                emailAddress: target.mailbox,
                strictMailbox: true,
                threadId: target.threadId,
                messageId: target.messageId,
                includeThread: true,
              },
            });
            const msgs =
              threadData?.success && Array.isArray(threadData.thread_messages) && threadData.thread_messages.length > 0
                ? threadData.thread_messages
                : threadData?.success && threadData.message
                  ? [threadData.message]
                  : [];
            if (target.requiresValidation) {
              const hasStrongMatch = msgs.some((gm: any) =>
                scoreCustomerConversationCandidate(
                  {
                    subject: gm.subject,
                    snippet: gm.snippet || gm.body,
                    from: gm.from,
                    replyTo: gm.replyTo,
                    to: gm.to,
                    cc: gm.cc,
                    date: gm.date,
                  },
                  {
                    contactEmail: inquiry?.contact_email,
                    productName: inquiry?.product_name,
                    companyName: inquiry?.company_name,
                    subjectHint: (inquiry as any)?.mail_subject,
                    inquiryNumber: inquiry?.inquiry_number,
                  }
                ).hasStrongEvidence
              );
              if (!hasStrongMatch) return;
            }
            if (msgs.length > 0) {
              hasLoadedGmailThread = true;
              msgs.forEach((gm: any) => {
                const isOutbound = (gm.from || '').toLowerCase().includes('sapharmajaya') || (gm.from || '').toLowerCase().includes('avira');
                events.push({
                  id: `gmail-${target.correspondenceClass}-${gm.messageId}`,
                  channel: 'email',
                  direction: isOutbound ? 'outbound' : 'inbound',
                  title: gm.subject || 'Gmail Message',
                  subject: gm.subject,
                  sender: gm.from || 'Gmail User',
                  recipient: gm.to || '',
                  cc: gm.cc || undefined,
                  timestamp: gm.date || new Date().toISOString(),
                  body: gm.body || gm.bodyText || gm.snippet || '',
                  bodyHtml: gm.bodyHtml,
                  sourceType: 'gmail',
                  gmailMessageId: gm.messageId || null,
                  correspondenceClass: target.correspondenceClass,
                  attachments: (gm.attachments || []).map((a: any) => ({
                    filename: a.filename,
                    size: a.size,
                    storagePath: a.storagePath || null,
                  })),
                });
              });
            }
          } catch (threadErr) {
            console.warn('Could not load Gmail thread from edge function:', threadErr);
          }
        })
      );

      const linkTypeByMsgId = new Map<string, string>();
      const linkedMsgIds = new Set<string>();
      for (const l of inqLinks || []) {
        if (l.gmail_message_id) {
          linkedMsgIds.add(l.gmail_message_id);
          if (l.link_type) linkTypeByMsgId.set(l.gmail_message_id, l.link_type);
        }
      }

      const inboxSelect = 'id, message_id, thread_id, from_email, from_name, to_email, cc_email, subject, body_text, body_html, snippet, received_date, attachments';
      const inboxQueries: PromiseLike<any[]>[] = [
        supabase
          .from('crm_email_inbox')
          .select(inboxSelect)
          .eq('converted_to_inquiry', inquiryId)
          .then(({ data }) => data || [], () => []),
      ];
      if ((inquiry as any)?.source_email_id) {
        inboxQueries.push(
          supabase
            .from('crm_email_inbox')
            .select(inboxSelect)
            .eq('id', (inquiry as any).source_email_id)
            .then(({ data }) => data || [], () => [])
        );
      }
      if (linkedMsgIds.size > 0) {
        inboxQueries.push(
          supabase
            .from('crm_email_inbox')
            .select(inboxSelect)
            .in('message_id', Array.from(linkedMsgIds))
            .then(({ data }) => data || [], () => [])
        );
      }
      const inboxBatches = await Promise.all(inboxQueries);
      const seenInboxIds = new Set<string>();
      for (const batch of inboxBatches) {
        for (const msg of batch) {
          if (!msg?.id || seenInboxIds.has(msg.id)) continue;
          seenInboxIds.add(msg.id);
          const linkType = msg.message_id ? linkTypeByMsgId.get(msg.message_id) : undefined;
          const corrClass = classifyEmailCorrespondence({
            from: msg.from_email,
            to: msg.to_email,
            cc: msg.cc_email,
            linkType,
            customerEmail: inquiry?.contact_email,
          });
          events.push({
            id: `inbox-${msg.id}`,
            channel: 'email',
            direction: 'inbound',
            title: msg.subject || 'Inbound Email',
            subject: msg.subject,
            sender: msg.from_name ? `${msg.from_name} <${msg.from_email}>` : (msg.from_email || 'Unknown Sender'),
            recipient: msg.to_email || '',
            cc: msg.cc_email || undefined,
            timestamp: msg.received_date,
            body: msg.body_text || msg.snippet || '(No body text)',
            bodyHtml: msg.body_html || undefined,
            sourceType: 'crm',
            gmailMessageId: msg.message_id || null,
            correspondenceClass: corrClass,
            attachments: Array.isArray(msg.attachments)
              ? msg.attachments.map((a: any) => ({
                  filename: a.filename || a.name || 'Attachment',
                  size: a.size,
                  storagePath: a.storagePath || null,
                }))
              : [],
          });
        }
      }

      (emailActs || []).forEach(ea => {
        const toRecipients = Array.isArray(ea.to_email) ? ea.to_email.join(', ') : (ea.to_email || '');
        const ccRecipients = Array.isArray(ea.cc_email) ? ea.cc_email.join(', ') : (ea.cc_email || '');
        const linkType = ea.gmail_message_id ? linkTypeByMsgId.get(ea.gmail_message_id) : undefined;
        const corrClass = classifyEmailCorrespondence({
          from: ea.from_email,
          to: ea.to_email,
          cc: ea.cc_email,
          linkType,
          customerEmail: inquiry?.contact_email,
        });
        events.push({
          id: `ea-${ea.id}`,
          channel: 'email',
          direction: ea.email_type === 'sent' ? 'outbound' : 'inbound',
          title: ea.subject || 'Email Communication',
          subject: ea.subject,
          sender: ea.from_email || 'sales@avira.co.id',
          recipient: toRecipients,
          cc: ccRecipients || undefined,
          timestamp: ea.sent_date || ea.created_at,
          body: ea.body || '(No body text)',
          bodyHtml: /<[a-z][\s\S]*>/i.test(ea.body || '') ? ea.body : undefined,
          sourceType: 'crm',
          gmailMessageId: ea.gmail_message_id || null,
          correspondenceClass: corrClass,
          attachments: (ea.attachment_urls || []).map((url: string) => ({
            filename: url.split('/').pop() || 'Attachment',
            storagePath: url,
          })),
        });
      });

      // C. If review has quotation summary and wasn't loaded via real Gmail thread
      if (!hasLoadedGmailThread && (rev?.evidence?.sourceQuote || rev?.summary)) {
        events.push({
          id: `rev-${rev.id}`,
          channel: 'email',
          direction: 'inbound',
          title: rev.evidence?.subject || 'Supplier Quotation Email',
          subject: rev.evidence?.subject,
          sender: rev.sender_email || 'Supplier',
          recipient: 'kunal@avira.co.id',
          timestamp: rev.created_at,
          body: rev.evidence?.sourceQuote || rev.summary,
          bodyHtml: /<[a-z][\s\S]*>/i.test(rev.evidence?.sourceQuote || rev.summary || '') ? (rev.evidence?.sourceQuote || rev.summary) : undefined,
          sourceType: 'crm',
          attachments: (rev.evidence?.attachments || []).map((a: any) => ({
            filename: a.filename,
            size: a.size,
            storagePath: a.storagePath,
          })),
        });
      }

      // D. Fetch WhatsApp Conversation Messages
      const { data: waLinks } = await supabase
        .from('enquiry_conversation_links')
        .select('conversation_id')
        .eq('inquiry_id', inquiryId)
        .eq('is_active', true);

      const convIds = (waLinks || []).map(l => l.conversation_id);
      if (convIds.length > 0) {
        const { data: waMsgs } = await supabase
          .from('enquiry_conversation_messages')
          .select('*')
          .in('conversation_id', convIds)
          .order('received_or_sent_at', { ascending: true });

        (waMsgs || []).forEach(wm => {
          const isWhatsApp = wm.channel === 'whatsapp';
          events.push({
            id: `wm-${wm.id}`,
            channel: isWhatsApp ? 'whatsapp' : 'email',
            direction: wm.direction || 'inbound',
            title: wm.subject || (isWhatsApp ? 'WhatsApp Message' : 'Email Message'),
            subject: wm.subject,
            sender: wm.sender_name || wm.sender_address,
            recipient: Array.isArray(wm.recipient_addresses) ? wm.recipient_addresses.join(', ') : wm.recipient_addresses,
            timestamp: wm.received_or_sent_at,
            body: wm.body_text || wm.body_html || '(No text)',
            bodyHtml: wm.body_html,
            sourceType: isWhatsApp ? 'whatsapp' : 'crm',
            attachments: Array.isArray(wm.attachments) ? wm.attachments : undefined,
          });
        });
      }

      // E. Fetch Internal Activities (calls, meetings, notes) scoped strictly to this inquiry
      const { data: crmActs } = await supabase
        .from('crm_activities')
        .select('id, inquiry_id, customer_id, activity_type, subject, description, follow_up_date, is_completed, created_at')
        .eq('inquiry_id', inquiryId)
        .order('created_at', { ascending: true });

      setActivities(crmActs || []);

      (crmActs || []).forEach(ca => {
        events.push({
          id: `ca-${ca.id}`,
          channel: 'internal',
          direction: 'internal',
          title: ca.subject || `Internal ${ca.activity_type || 'Activity'}`,
          subject: ca.subject,
          sender: 'Internal Staff',
          timestamp: ca.created_at,
          body: ca.description || ca.subject || '',
          sourceType: 'internal',
        });
      });

      // Deduplicate email events by gmail_message_id / fallback key and sort chronologically
      const dedupedEvents = deduplicateConversationEvents(events);
      dedupedEvents.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
      setTimelineEvents(dedupedEvents);

      // 3. Fetch Documents: Direct Inquiry Documents + Auto-Surfaced Banked Library Documents
      const { data: docs } = await supabase
        .from('crm_product_documents')
        .select('id, original_file_name, display_file_name, document_type, make, specification, is_permanent, lifecycle_status, storage_path, created_at, batch_number')
        .eq('inquiry_id', inquiryId);

      let bankedDocs: any[] = [];
      if (inquiry?.product_name) {
        bankedDocs = await findBankedDocumentsForProductMake({
          productName: inquiry.product_name,
          make: inquiry.supplier_name || inquiry.requested_make || undefined,
        });
      }

      // Merge and deduplicate by id
      const allDocsMap = new Map();
      (docs || []).forEach((d: any) => allDocsMap.set(d.id, { ...d, isDirect: true }));
      (bankedDocs || []).forEach((d: any) => {
        if (!allDocsMap.has(d.id)) {
          allDocsMap.set(d.id, { ...d, isDirect: false, isBankedLibrary: true });
        }
      });

      const mergedDocs = Array.from(allDocsMap.values());
      setDocuments(
        mergedDocs.map((d: any) => ({
          id: d.id,
          filename: d.isBankedLibrary
            ? `[Banked] ${d.display_file_name || d.original_file_name || 'document'}`
            : d.display_file_name || d.original_file_name || 'document',
          documentType: d.document_type || 'OTHER',
          make: d.make || null,
          specification: d.specification || null,
          isPermanent: Boolean(d.is_permanent || d.lifecycle_status === 'BANKED'),
          lifecycleStatus: d.lifecycle_status || (d.is_permanent ? 'BANKED' : 'TEMP'),
          isBankedLibrary: Boolean(d.isBankedLibrary),
          batchNumber: d.batch_number || null,
          storagePath: d.storage_path,
          created_at: d.created_at,
        }))
      );

      // 4. Fetch Reminders
      const { data: rems } = await supabase
        .from('crm_reminders')
        .select('*')
        .eq('inquiry_id', inquiryId)
        .order('due_date', { ascending: true });

      setReminders(rems || []);
    } catch (err: any) {
      console.error('[CrmInquiryDrawer] Load error:', err);
    } finally {
      setLoadingTimeline(false);
      setLoadingDocs(false);
    }
  };

  const handleStageChange = async (newStage: string) => {
    if (!inquiry) return;
    setUpdatingStage(true);
    try {
      const { error } = await supabase
        .from('crm_inquiries')
        .update({ pipeline_status: newStage, status: newStage })
        .eq('id', inquiry.id);

      if (error) throw error;
      setCurrentStage(newStage);
      showToast({ type: 'success', title: 'Stage Updated', message: `Stage changed to ${newStage}` });
      if (onRefresh) onRefresh();
    } catch (err: any) {
      showToast({ type: 'error', title: 'Update Failed', message: err.message || 'Could not update status' });
    } finally {
      setUpdatingStage(false);
    }
  };

  const handleAcceptOption = async (optionId: string) => {
    if (!inquiry) return;
    setAcceptingOptionId(optionId);
    try {
      const { data, error } = await supabase.rpc('accept_crm_inquiry_pricing_option', {
        p_inquiry_id: inquiry.id,
        p_option_id: optionId,
      });
      if (error) throw error;
      showToast({
        type: 'success',
        title: 'Option Accepted',
        message: `Accepted Option: ${data?.accepted_make || 'Make'} at ${data?.accepted_price_currency || 'USD'} ${data?.accepted_price}.`,
      });
      await loadInquiryDetails(inquiry.id);
      if (onRefresh) onRefresh();
    } catch (err: any) {
      showToast({
        type: 'error',
        title: 'Acceptance Failed',
        message: err.message || 'Could not record option acceptance.',
      });
    } finally {
      setAcceptingOptionId(null);
    }
  };

  const handleSendReply = async () => {
    if (!inquiry || !replyText.trim()) return;
    setSendingReply(true);
    try {
      if (replyChannel === 'whatsapp' && inquiry.contact_phone) {
        const res = await EnquiryWhatsAppService.sendWhatsAppMessage({
          conversationId: '',
          text: replyText.trim(),
        });
        if (!res.success) throw new Error(res.error || 'Failed to dispatch WhatsApp');
        showToast({ type: 'success', title: 'WhatsApp Sent', message: 'Reply sent via WhatsApp' });
      } else {
        if (!inquiry.contact_email) {
          throw new Error('Inquiry has no contact email to reply to.');
        }
        const fallbackSubj = `Re: Inquiry ${inquiry.inquiry_number} - ${inquiry.product_name || ''}`;
        const replyCtx = await resolveInquiryReplyContext({
          inquiryId: inquiry.id,
          sourceEmailId: (inquiry as any).source_email_id || null,
          fallbackSubject: fallbackSubj,
          subjectHint: (inquiry as any).mail_subject || (inquiry as any).email_subject || null,
          contactEmail: inquiry.contact_email,
          productName: inquiry.product_name,
          companyName: inquiry.company_name,
          inquiryNumber: inquiry.inquiry_number,
          senderEmail: 'sales@avira.co.id',
          conversationScope: 'customer',
        }).catch(() => null);
        const { data: fnData, error: fnErr } = await supabase.functions.invoke('send-bulk-email', {
          body: {
            requiredSenderEmail: 'sales@avira.co.id',
            replyTo: 'sales@avira.co.id',
            workflowType: 'customer_quote',
            toEmails: [inquiry.contact_email],
            subject: replyCtx?.found && replyCtx.subject ? replyCtx.subject : fallbackSubj,
            body: replyText.trim().replace(/\n/g, '<br/>'),
            isHtml: true,
            inquiryId: inquiry.id,
            threadId: replyCtx?.found ? replyCtx.threadId : undefined,
            inReplyTo: replyCtx?.found ? replyCtx.inReplyTo : undefined,
            references: replyCtx?.found ? replyCtx.references : undefined,
          },
        });
        if (fnErr || !fnData?.success) {
          throw new Error(fnData?.error || fnErr?.message || 'Failed to dispatch email reply');
        }
        showToast({ type: 'success', title: 'Email Sent', message: `Reply dispatched from sales@avira.co.id to ${inquiry.contact_email}` });
      }
      setReplyText('');
      loadInquiryDetails(inquiry.id);
    } catch (err: any) {
      showToast({ type: 'error', title: 'Send Failed', message: err.message || 'Could not dispatch message' });
    } finally {
      setSendingReply(false);
    }
  };

  const handleAddNote = async () => {
    if (!inquiry || !newNote.trim()) return;
    setSavingNote(true);
    try {
      const { error } = await supabase.from('crm_activities').insert({
        inquiry_id: inquiry.id,
        customer_id: inquiry.crm_contact_id || null,
        activity_type: 'note',
        subject: `[${inquiry.inquiry_number}] Internal Note`,
        description: newNote.trim(),
        created_at: new Date().toISOString(),
      });
      if (error) throw error;
      setNewNote('');
      showToast({ type: 'success', title: 'Note Logged', message: 'Internal activity saved' });
      loadInquiryDetails(inquiry.id);
    } catch (err: any) {
      showToast({ type: 'error', title: 'Failed to Save', message: err.message });
    } finally {
      setSavingNote(false);
    }
  };

  const handleOpenDoc = async (storagePath?: string | null, filename?: string, isDownload = false) => {
    if (!storagePath) {
      showToast({ type: 'warning', title: 'File Missing', message: 'Document storage path not available.' });
      return;
    }
    const url = await getSignedUrlCached('crm-documents', storagePath, 600, {
      download: isDownload ? filename : undefined,
    });
    if (url) openDocumentUrlSafely(url);
  };

  const handleOpenKunalPricing = () => {
    if (!inquiry) return;
    setNavigationData({ crmInquiryId: inquiry.id });
    setCurrentPage('pricing-worksheet');
    onClose();
  };

  const renderEmailBody = (body?: string, bodyHtml?: string) => {
    const raw = bodyHtml || body || '';
    const hasHtml = /<[a-z][\s\S]*>/i.test(raw);

    if (hasHtml) {
      const sanitized = DOMPurify.sanitize(raw, {
        ADD_TAGS: ['style', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'div', 'span', 'p', 'b', 'strong', 'i', 'em', 'u', 'br', 'hr', 'a', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'font'],
        ADD_ATTR: ['target', 'style', 'class', 'href', 'cellpadding', 'cellspacing', 'border', 'align', 'valign', 'width', 'color', 'colspan', 'rowspan'],
      });
      return (
        <div
          className="email-rendered-body bg-white rounded border border-gray-200 p-3 text-xs text-gray-800 overflow-x-auto shadow-2xs font-sans leading-normal max-w-full"
          dangerouslySetInnerHTML={{ __html: sanitized }}
        />
      );
    }

    return (
      <div className="text-xs text-gray-800 leading-relaxed whitespace-pre-wrap font-sans select-text p-2.5 bg-gray-50/50 rounded border border-gray-100">
        {raw}
      </div>
    );
  };

  if (!isOpen || !inquiry) return null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      {/* Backdrop */}
      <div className="fixed inset-0 bg-black/35 backdrop-blur-[1px] transition-opacity" onClick={onClose} />

      {/* Internal Slide-Over Panel */}
      <div className="relative w-full max-w-4xl lg:max-w-5xl bg-white h-full shadow-2xl z-10 flex flex-col border-l border-gray-200 overflow-hidden animate-in slide-in-from-right duration-200">
        {/* Drawer Header */}
        <div className="p-4 border-b border-gray-200 bg-gray-50 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="font-mono text-sm font-bold text-blue-700 bg-blue-50 border border-blue-200 px-2 py-0.5 rounded">
                {inquiry.inquiry_number}
              </span>
              <span className="text-sm font-bold text-gray-900 truncate">
                {inquiry.company_name}
              </span>
              <PipelineStatusBadge status={currentStage} />
            </div>
            <div className="text-xs text-gray-500 mt-1 flex items-center gap-3">
              <span>Product: <strong className="text-gray-800">{inquiry.product_name}</strong></span>
              <span>• Qty: <strong className="text-gray-800">{inquiry.quantity || '-'}</strong></span>
              <span className="flex items-center gap-1">
                • Owner:
                <select
                  value={currentAssignedTo || ''}
                  disabled={isReassigning}
                  onChange={e => handleReassignStaff(e.target.value)}
                  className="text-xs font-semibold text-gray-800 bg-white border border-gray-200 rounded px-1.5 py-0.5 hover:border-blue-500 focus:outline-none cursor-pointer"
                >
                  <option value="">Unassigned</option>
                  {staffProfiles.map(s => (
                    <option key={s.id} value={s.id}>{s.full_name}</option>
                  ))}
                </select>
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-shrink-0">
            {/* Stage Selector */}
            <select
              value={currentStage}
              disabled={updatingStage}
              onChange={e => handleStageChange(e.target.value)}
              className="text-xs font-semibold border border-gray-300 rounded px-2 py-1 bg-white cursor-pointer"
            >
              <option value="new">New</option>
              <option value="sourcing">Sourcing</option>
              <option value="price_ready">Price Ready</option>
              <option value="quote_sent">Quote Sent</option>
              <option value="negotiation">Negotiation</option>
              <option value="won">Won / PO Received</option>
              <option value="lost">Lost</option>
            </select>

            <ModalCloseButton onClick={onClose} label="Close (Esc)" />
          </div>
        </div>

        {/* Section Navigation Tabs (Two Tabs: Overview & Conversation) */}
        <div className="border-b border-gray-200 bg-white px-4 flex gap-5 text-xs font-semibold overflow-x-auto">
          {([
            ['overview', 'Overview'],
            ['conversation', `Conversation (${timelineEvents.length})`],
          ] as const).map(([tab, label]) => (
            <button
              key={tab}
              onClick={() => setActiveTab(tab)}
              className={`py-2.5 border-b-2 transition whitespace-nowrap cursor-pointer ${
                activeTab === tab
                  ? 'border-blue-600 text-blue-600 font-bold'
                  : 'border-transparent text-gray-500 hover:text-gray-800'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {/* Drawer Body Content */}
        <div className="flex-1 overflow-y-auto p-3.5 text-xs space-y-3 bg-gray-50/30">
          {/* ============================================================ */}
          {/* 1. OVERVIEW TAB (CONSOLIDATED COMPACT SECTIONS) */}
          {/* ============================================================ */}
          {activeTab === 'overview' && (
            <div className="space-y-3">
              {(inquiry as any).canonical_inquiry_id && (
                <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 flex items-center justify-between gap-2 flex-wrap">
                  <div>
                    <div className="text-xs font-semibold text-amber-900">
                      Linked Duplicate Inquiry
                    </div>
                    <div className="text-[11px] text-amber-800 mt-0.5">
                      {(inquiry as any).duplicate_match_reason || 'This inquiry is linked to a canonical customer requirement.'}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setNavigationData({ crmInquiryId: (inquiry as any).canonical_inquiry_id });
                        onClose();
                      }}
                      className="px-2.5 py-1 text-[11px] font-medium bg-white border border-amber-300 text-amber-900 rounded hover:bg-amber-100"
                    >
                      Open Canonical
                    </button>
                    {hasPermission('action.crm.edit_inquiry') && (
                      <button
                        type="button"
                        onClick={async () => {
                          const { error } = await supabase.rpc('unlink_duplicate_inquiry', {
                            p_duplicate_id: inquiry.id,
                            p_reason: 'Unlinked from CRM inquiry drawer',
                          });
                          if (!error) {
                            showToast({ type: 'success', title: 'Unlinked', message: 'Inquiry unlinked from canonical requirement.' });
                            onRefresh?.();
                            onClose();
                          }
                        }}
                        className="px-2.5 py-1 text-[11px] font-medium bg-white border border-gray-300 text-gray-700 rounded hover:bg-gray-50"
                      >
                        Unlink Duplicate
                      </button>
                    )}
                  </div>
                </div>
              )}
              {/* Customer & Requirement Details */}
              <div className="bg-white border border-gray-200 rounded-lg p-3 space-y-2.5">
                <h4 className="font-bold text-gray-900 text-xs uppercase tracking-wide border-b pb-1.5 flex items-center gap-1.5">
                  <Building className="w-3.5 h-3.5 text-blue-600" />
                  Customer & Requirement Details
                </h4>

                <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
                  <div>
                    <span className="text-gray-400 text-[10px] uppercase font-semibold">Customer Name</span>
                    <div className="font-semibold text-gray-900">{inquiry.company_name}</div>
                  </div>
                  <div>
                    <span className="text-gray-400 text-[10px] uppercase font-semibold">Contact Person</span>
                    <div className="text-gray-800">{inquiry.contact_person || '-'}</div>
                  </div>
                  <div>
                    <span className="text-gray-400 text-[10px] uppercase font-semibold">Contact Email</span>
                    <div className="text-gray-800">{inquiry.contact_email || '-'}</div>
                  </div>
                  <div>
                    <span className="text-gray-400 text-[10px] uppercase font-semibold">Contact Phone</span>
                    <div className="text-gray-800">{inquiry.contact_phone || '-'}</div>
                  </div>
                  <div>
                    <span className="text-gray-400 text-[10px] uppercase font-semibold">Inquiry Date</span>
                    <div className="text-gray-800">{new Date(inquiry.inquiry_date).toLocaleDateString()}</div>
                  </div>
                  <div>
                    <span className="text-gray-400 text-[10px] uppercase font-semibold">ACE ERP No</span>
                    <div className="font-mono text-blue-700">{inquiry.aceerp_no || '-'}</div>
                  </div>
                </div>
              </div>

              <div className="bg-white border border-gray-200 rounded-lg p-3 space-y-2.5">
                <h4 className="font-bold text-gray-900 text-xs uppercase tracking-wide border-b pb-1.5 flex items-center gap-1.5">
                  <FileText className="w-3.5 h-3.5 text-blue-600" />
                  Product Specifications & Target
                </h4>

                <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
                  <div>
                    <span className="text-gray-400 text-[10px] uppercase font-semibold">Product</span>
                    <div className="font-bold text-gray-900">{inquiry.product_name}</div>
                  </div>
                  <div>
                    <span className="text-gray-400 text-[10px] uppercase font-semibold">Specification</span>
                    <div className="text-gray-800">{inquiry.specification || 'Standard'}</div>
                  </div>
                  <div>
                    <span className="text-gray-400 text-[10px] uppercase font-semibold">Quantity</span>
                    <div className="font-semibold text-gray-900">{inquiry.quantity || '-'}</div>
                  </div>
                  <div>
                    <span className="text-gray-400 text-[10px] uppercase font-semibold">Requested Make</span>
                    <div className="text-gray-800">{inquiry.requested_make || '-'}</div>
                  </div>
                  <div>
                    <span className="text-gray-400 text-[10px] uppercase font-semibold">Delivery Terms</span>
                    <div className="text-gray-800">{inquiry.delivery_terms || '-'}</div>
                  </div>
                  <div>
                    <span className="text-gray-400 text-[10px] uppercase font-semibold">Target Delivery Date</span>
                    <div className="text-gray-800">
                      {inquiry.delivery_date ? new Date(inquiry.delivery_date).toLocaleDateString() : '-'}
                    </div>
                  </div>
                </div>

                {inquiry.remarks && (
                  <div className="pt-2 border-t border-gray-100">
                    <span className="text-gray-400 text-[10px] uppercase font-semibold block mb-0.5">Remarks</span>
                    <p className="text-gray-700 bg-gray-50 p-2 rounded text-xs">{inquiry.remarks}</p>
                  </div>
                )}
              </div>

              {/* Sourcing Options, Supplier Pricing & Customer Quote Worksheet (Collapsible) */}
              {canAccessInternalPricing && (
                <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => setPricingSectionExpanded((prev) => !prev)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setPricingSectionExpanded((prev) => !prev);
                      }
                    }}
                    className="w-full px-3 py-2.5 flex items-center justify-between gap-2 hover:bg-gray-50/80 cursor-pointer select-none"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {pricingSectionExpanded ? (
                        <ChevronUp className="w-3.5 h-3.5 text-gray-500 shrink-0" />
                      ) : (
                        <ChevronDown className="w-3.5 h-3.5 text-gray-500 shrink-0" />
                      )}
                      <DollarSign className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                      <span className="font-bold text-gray-900 text-xs uppercase tracking-wide truncate">
                        Sourcing &amp; Pricing ({pricingOptions.length})
                      </span>
                      {landedCost !== null && (
                        <span className="px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 border border-blue-200 text-[10px] font-mono font-semibold">
                          Est. ${Number(landedCost).toFixed(2)}/kg
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        onClick={() => setShowQuoteModal(true)}
                        className="px-2 py-0.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer transition-colors"
                      >
                        <Mail className="w-3 h-3" />
                        <span>Send Quote</span>
                      </button>
                      <button
                        type="button"
                        onClick={handleOpenKunalPricing}
                        className="text-[11px] text-blue-600 hover:underline font-semibold inline-flex items-center gap-1 cursor-pointer"
                      >
                        <span>Full Worksheet</span>
                        <ArrowRight className="w-3 h-3" />
                      </button>
                    </div>
                  </div>

                  {pricingSectionExpanded && (
                    <div className="p-3 pt-0 border-t border-gray-100 space-y-2.5">
                      {inquiry.requested_make && inquiry.offered_make && inquiry.requested_make !== inquiry.offered_make && (
                        <div className="mt-2.5 bg-purple-50 border border-purple-200 rounded-lg p-2.5 flex items-start gap-2">
                          <AlertTriangle className="w-4 h-4 text-purple-700 flex-shrink-0 mt-0.5" />
                          <div>
                            <div className="font-bold text-purple-900">Alternative Make Alert</div>
                            <div className="text-purple-800 text-[11px]">
                              Customer requested: <strong>{inquiry.requested_make}</strong> • Supplier offered: <strong>{inquiry.offered_make}</strong>
                            </div>
                          </div>
                        </div>
                      )}

                      {pricingOptions.length === 0 ? (
                        <div className="py-4 text-center text-xs text-gray-500">
                          No sourcing options recorded for this inquiry yet.{' '}
                          <button onClick={handleOpenKunalPricing} className="text-blue-600 font-semibold hover:underline">
                            Open Pricing
                          </button>{' '}
                          to calculate and save rates.
                        </div>
                      ) : (
                        <div className="overflow-x-auto pt-2">
                          <table className="w-full text-xs text-left border-collapse">
                            <thead>
                              <tr className="bg-gray-50 text-gray-600 border-b border-gray-200 text-[11px] font-semibold">
                                <th className="py-1.5 px-2">Option</th>
                                <th className="py-1.5 px-2">Make / Brand</th>
                                <th className="py-1.5 px-2">Supplier</th>
                                <th className="py-1.5 px-2">Source Rate</th>
                                <th className="py-1.5 px-2">Est. Landed (USD)</th>
                                <th className="py-1.5 px-2">Customer Quote</th>
                                <th className="py-1.5 px-2 text-center">Quote Inclusion</th>
                                <th className="py-1.5 px-2 text-right">Acceptance</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-gray-100">
                              {pricingOptions.map((opt, idx) => {
                                const optLetter = String.fromCharCode(65 + idx);
                                return (
                                  <tr key={opt.id || idx} className={`hover:bg-slate-50/80 transition-colors ${opt.is_accepted ? 'bg-emerald-50/40' : ''}`}>
                                    <td className="py-1.5 px-2 font-bold">
                                      <span className={`px-1.5 py-0.5 rounded text-[10px] ${
                                        opt.is_selected ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700'
                                      }`}>
                                        Option {optLetter}
                                      </span>
                                      {opt.is_selected && (
                                        <span className="ml-1 text-[10px] text-blue-600 font-medium">Active</span>
                                      )}
                                    </td>
                                    <td className="py-1.5 px-2 font-semibold text-gray-900">
                                      {opt.offered_make || 'Unspecified'}
                                      {opt.origin ? <span className="text-[10px] text-gray-400 font-normal block">{opt.origin}</span> : null}
                                    </td>
                                    <td className="py-1.5 px-2 text-gray-600">
                                      {opt.supplier || '—'}
                                    </td>
                                    <td className="py-1.5 px-2 font-mono text-gray-900 font-medium">
                                      {opt.source_price != null ? `${opt.source_currency || 'INR'} ${Number(opt.source_price).toLocaleString()}` : '—'}
                                    </td>
                                    <td className="py-1.5 px-2 font-mono text-gray-700">
                                      {opt.landed_cost_usd != null ? `$${Number(opt.landed_cost_usd).toFixed(2)}/kg` : '—'}
                                    </td>
                                    <td className="py-1.5 px-2 font-mono font-bold text-blue-700">
                                      {opt.selling_price != null ? `${opt.selling_currency || 'USD'} ${Number(opt.selling_price).toFixed(2)}` : '—'}
                                    </td>
                                    <td className="py-1.5 px-2 text-center">
                                      {opt.include_in_customer_quote !== false ? (
                                        <span className="px-1.5 py-0.5 bg-blue-50 text-blue-700 border border-blue-200 rounded text-[10px] font-medium">
                                          Included
                                        </span>
                                      ) : (
                                        <span className="px-1.5 py-0.5 bg-gray-100 text-gray-500 rounded text-[10px]">
                                          Excluded
                                        </span>
                                      )}
                                    </td>
                                    <td className="py-1.5 px-2 text-right">
                                      {opt.is_accepted ? (
                                        <span className="px-2 py-0.5 bg-emerald-100 text-emerald-800 rounded font-bold text-[10px] inline-flex items-center gap-1">
                                          <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                                          Accepted
                                        </span>
                                      ) : (
                                        <button
                                          type="button"
                                          disabled={acceptingOptionId === opt.id}
                                          onClick={() => handleAcceptOption(opt.id)}
                                          className="px-2 py-0.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white rounded text-[10px] font-semibold cursor-pointer transition-colors"
                                        >
                                          {acceptingOptionId === opt.id ? 'Saving...' : 'Accept Make'}
                                        </button>
                                      )}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      )}

                      {aiPricingReview?.evidence?.why && (
                        <div className="bg-blue-50/50 border border-blue-200 rounded p-2 text-xs">
                          <span className="text-[10px] font-bold text-blue-900 uppercase block mb-0.5">
                            AI Sourcing Interpretation:
                          </span>
                          <p className="text-gray-700 italic text-[11px]">"{aiPricingReview.evidence.why}"</p>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Documents & Attachments (Collapsible) */}
              <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => setDocumentsSectionExpanded((prev) => !prev)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setDocumentsSectionExpanded((prev) => !prev);
                    }
                  }}
                  className="w-full px-3 py-2.5 flex items-center justify-between gap-2 hover:bg-gray-50/80 cursor-pointer select-none"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {documentsSectionExpanded ? (
                      <ChevronUp className="w-3.5 h-3.5 text-gray-500 shrink-0" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5 text-gray-500 shrink-0" />
                    )}
                    <Paperclip className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                    <span className="font-bold text-gray-900 text-xs uppercase tracking-wide truncate">
                      Documents &amp; Attachments ({documents.length})
                    </span>
                  </div>
                  <div className="shrink-0" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      onClick={() => setBankModalOpen(true)}
                      className="inline-flex items-center gap-1 px-2 py-0.5 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 rounded text-[11px] font-semibold cursor-pointer transition-colors"
                    >
                      <FolderArchive className="w-3 h-3 text-emerald-600" />
                      <span>Attach from Bank</span>
                    </button>
                  </div>
                </div>

                {documentsSectionExpanded && (
                  <div className="p-3 pt-2 border-t border-gray-100">
                    {documents.length === 0 ? (
                      <div className="py-4 text-center text-xs text-gray-500">
                        No documents linked to this inquiry yet.
                      </div>
                    ) : (
                      <div className="grid gap-1.5">
                        {documents.map(doc => (
                          <div
                            key={doc.id}
                            className="bg-gray-50/60 border border-gray-200 rounded p-2 flex items-center justify-between gap-2"
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <FileText className="w-3.5 h-3.5 text-blue-600 flex-shrink-0" />
                              <div className="min-w-0">
                                <div className="font-medium text-xs text-gray-900 truncate">{doc.filename}</div>
                                <div className="text-[10px] text-gray-500 flex flex-wrap items-center gap-1.5 mt-0.5">
                                  <span className="font-bold text-blue-700 bg-blue-50 px-1 rounded border border-blue-200">
                                    {doc.documentType}
                                  </span>
                                  {doc.make && (
                                    <span className="font-semibold text-purple-700 bg-purple-50 px-1 rounded border border-purple-200">
                                      Make: {doc.make}
                                    </span>
                                  )}
                                  {doc.specification && (
                                    <span className="font-semibold text-emerald-700 bg-emerald-50 px-1 rounded border border-emerald-200">
                                      {doc.specification}
                                    </span>
                                  )}
                                  <span className={`text-[9px] px-1 rounded font-medium border ${doc.isPermanent ? 'bg-green-50 text-green-700 border-green-200' : 'bg-amber-50 text-amber-700 border-amber-200'}`}>
                                    {doc.isPermanent ? 'Banked' : 'AI Temp'}
                                  </span>
                                  <span>{new Date(doc.created_at).toLocaleDateString()}</span>
                                </div>
                              </div>
                            </div>

                            <div className="flex items-center gap-1 flex-shrink-0">
                              <button
                                type="button"
                                onClick={() => handleOpenDoc(doc.storagePath, doc.filename, false)}
                                className="px-2 py-0.5 bg-white hover:bg-gray-100 border border-gray-200 text-gray-700 rounded text-[11px] flex items-center gap-1 cursor-pointer"
                              >
                                <Eye className="w-3 h-3" />
                                <span>View</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => handleOpenDoc(doc.storagePath, doc.filename, true)}
                                className="px-2 py-0.5 bg-white hover:bg-gray-100 border border-gray-200 text-gray-700 rounded text-[11px] flex items-center gap-1 cursor-pointer"
                              >
                                <Download className="w-3 h-3" />
                                <span>Get</span>
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Recent Activities, Internal Notes and Reminders */}
              <div className="bg-white border border-gray-200 rounded-lg p-3 space-y-2.5">
                <div className="flex items-center justify-between gap-2 border-b pb-1.5">
                  <h4 className="font-bold text-gray-900 text-xs uppercase tracking-wide flex items-center gap-1.5">
                    <Clock className="w-3.5 h-3.5 text-amber-600" />
                    <span>Recent Activities, Notes &amp; Reminders ({activities.length + reminders.length})</span>
                  </h4>
                  {(activities.length + reminders.length) > 3 && (
                    <button
                      type="button"
                      onClick={() => setShowAllActivity((prev) => !prev)}
                      className="text-[11px] font-semibold text-blue-600 hover:underline cursor-pointer"
                    >
                      {showAllActivity ? 'Show Less' : `View All (${activities.length + reminders.length})`}
                    </button>
                  )}
                </div>

                {/* Quick Add Note */}
                <div className="space-y-1.5">
                  <textarea
                    rows={2}
                    value={newNote}
                    onChange={e => setNewNote(e.target.value)}
                    placeholder="Record internal note, call, or follow-up update..."
                    className="w-full text-xs p-2 border border-gray-300 rounded focus:outline-blue-500 font-sans"
                  />
                  <div className="flex justify-between items-center">
                    <SpeechToTextButton
                      onTranscript={(text) => setNewNote((prev) => (prev ? prev + ' ' + text : text))}
                    />
                    <button
                      onClick={handleAddNote}
                      disabled={savingNote || !newNote.trim()}
                      className="px-2.5 py-1 bg-blue-600 hover:bg-blue-700 text-white rounded text-[11px] font-semibold disabled:opacity-50 cursor-pointer"
                    >
                      {savingNote ? 'Saving...' : 'Save Note'}
                    </button>
                  </div>
                </div>

                {/* Combined Reminders & Recent Activities Summary */}
                {(() => {
                  const combined = [
                    ...reminders.map((r) => ({
                      id: `rem-${r.id}`,
                      kind: 'reminder' as const,
                      title: r.title,
                      dateLabel: `Due: ${new Date(r.due_date).toLocaleDateString()}`,
                      sortTs: new Date(r.due_date).getTime() || 0,
                    })),
                    ...activities.map((a) => ({
                      id: `act-${a.id}`,
                      kind: 'activity' as const,
                      title: a.subject || a.description || a.activity_type || 'Activity',
                      dateLabel: a.created_at ? new Date(a.created_at).toLocaleDateString() : '',
                      sortTs: a.created_at ? new Date(a.created_at).getTime() : 0,
                    })),
                  ].sort((a, b) => b.sortTs - a.sortTs);

                  if (combined.length === 0) {
                    return (
                      <div className="py-2 text-xs text-gray-500 text-center">
                        No recent activities or reminders recorded.
                      </div>
                    );
                  }

                  const visibleItems = showAllActivity ? combined : combined.slice(0, 3);
                  return (
                    <div className="divide-y divide-gray-100 border border-gray-100 rounded">
                      {visibleItems.map((item) => (
                        <div key={item.id} className="px-2.5 py-1.5 flex items-center justify-between gap-2 text-xs">
                          <div className="flex items-center gap-1.5 min-w-0">
                            {item.kind === 'reminder' ? (
                              <Clock className="w-3 h-3 text-amber-600 shrink-0" />
                            ) : (
                              <Edit3 className="w-3 h-3 text-blue-600 shrink-0" />
                            )}
                            <span className="text-gray-800 truncate">{item.title}</span>
                          </div>
                          <span className="text-[10px] text-gray-400 font-mono shrink-0">
                            {item.dateLabel}
                          </span>
                        </div>
                      ))}
                    </div>
                  );
                })()}
              </div>
            </div>
          )}

          {/* ============================================================ */}
          {/* 2. UNIFIED CONVERSATION TIMELINE (EMAIL + WHATSAPP + INTERNAL) */}
          {/* ============================================================ */}
          {activeTab === 'conversation' && (
            <div className="space-y-3">
              {loadingTimeline && (
                <div className="p-8 text-center text-xs text-gray-500 bg-white border border-gray-200 rounded">
                  <RefreshCw className="w-4 h-4 animate-spin mx-auto mb-2 text-blue-600" />
                  Loading chronological communications...
                </div>
              )}

              {!loadingTimeline && timelineEvents.length === 0 && (
                <div className="p-8 text-center text-xs text-gray-500 bg-white border border-gray-200 rounded">
                  No communications logged for this inquiry yet.
                </div>
              )}

              {timelineEvents.map((evt, idx) => {
                const isEmail = evt.channel === 'email';
                const isWhatsApp = evt.channel === 'whatsapp';
                const isInternal = evt.channel === 'internal';

                return (
                  <div
                    key={evt.id || idx}
                    className={`rounded-lg border p-3 bg-white shadow-2xs space-y-2 ${
                      isWhatsApp ? 'border-emerald-200 bg-emerald-50/10' : isInternal ? 'border-purple-200 bg-purple-50/10' : 'border-gray-200'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 border-b pb-1.5">
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`p-1 rounded text-white flex items-center justify-center ${
                            isEmail ? 'bg-blue-600' : isWhatsApp ? 'bg-emerald-600' : 'bg-purple-600'
                          }`}
                        >
                          {isEmail && <Mail className="w-3 h-3" />}
                          {isWhatsApp && <MessageSquare className="w-3 h-3" />}
                          {isInternal && <FileText className="w-3 h-3" />}
                        </span>
                        <span className="font-bold text-gray-900 text-xs">{evt.title}</span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {evt.sourceType === 'gmail' ? (
                          <span className="text-[10px] bg-red-50 text-red-700 border border-red-200 rounded px-1.5 py-0.5 font-medium">
                            Gmail Verified Thread
                          </span>
                        ) : evt.channel === 'email' ? (
                          <span className="text-[10px] bg-blue-50 text-blue-700 border border-blue-200 rounded px-1.5 py-0.5 font-medium">
                            Logged via CRM
                          </span>
                        ) : null}
                        <span className="text-[10px] text-gray-400">
                          {new Date(evt.timestamp).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}
                        </span>
                      </div>
                    </div>

                    {/* Email Meta Details: Sender, Recipient, CC, Subject */}
                    {isEmail && (
                      <div className="bg-slate-50 border border-slate-200 rounded p-2 text-[11px] space-y-1 text-gray-600">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span><strong className="text-gray-700">From:</strong> {evt.sender}</span>
                          {evt.recipient && <span><strong className="text-gray-700">To:</strong> {evt.recipient}</span>}
                        </div>
                        {evt.cc && (
                          <div><strong className="text-gray-700">CC:</strong> {evt.cc}</div>
                        )}
                        {evt.subject && (
                          <div className="font-semibold text-gray-900 pt-0.5"><strong className="text-gray-700 font-normal">Subject:</strong> {evt.subject}</div>
                        )}
                      </div>
                    )}

                    {/* WhatsApp Meta Details */}
                    {isWhatsApp && (
                      <div className="bg-emerald-50/50 border border-emerald-100 rounded px-2 py-1 text-[11px] text-gray-600 flex items-center justify-between">
                        <span><strong className="text-gray-700">From:</strong> {evt.sender}</span>
                        {evt.recipient && <span><strong className="text-gray-700">To:</strong> {evt.recipient}</span>}
                      </div>
                    )}

                    {/* Rendered Email / WhatsApp Body */}
                    {isEmail ? (
                      renderEmailBody(evt.body, evt.bodyHtml)
                    ) : (
                      <div className="text-xs text-gray-800 leading-relaxed whitespace-pre-wrap font-sans">
                        {evt.body}
                      </div>
                    )}

                    {/* Attachments if any */}
                    {evt.attachments && evt.attachments.length > 0 && (
                      <div className="pt-1.5 border-t border-gray-100 flex items-center gap-2 flex-wrap">
                        {evt.attachments.map((att, aIdx) => (
                          <div
                            key={aIdx}
                            className="bg-gray-50 border border-gray-200 rounded px-2 py-0.5 text-[11px] flex items-center gap-1"
                          >
                            <FileText className="w-3 h-3 text-blue-600" />
                            <span className="truncate max-w-[140px]">{att.filename}</span>
                            {att.storagePath && (
                              <button
                                onClick={() => handleOpenDoc(att.storagePath, att.filename)}
                                className="text-blue-600 hover:underline font-semibold ml-1 cursor-pointer"
                              >
                                View
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}

              {/* Bottom Quick Reply Box */}
              <div className="bg-white border border-gray-200 rounded-lg p-3 space-y-2 mt-4">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-xs text-gray-900">Reply to Inquiry</span>
                  <div className="flex items-center gap-1.5 flex-wrap text-[11px]">
                    {replyChannel === 'email' && (
                      <span className="text-[10px] font-mono text-blue-800 bg-blue-50 border border-blue-200 px-1.5 py-0.5 rounded select-none">
                        Sending from: sales@avira.co.id
                      </span>
                    )}
                    <button
                      onClick={() => setReplyChannel('email')}
                      className={`px-2 py-0.5 rounded cursor-pointer ${replyChannel === 'email' ? 'bg-blue-600 text-white font-bold' : 'text-gray-600 hover:bg-gray-100'}`}
                    >
                      Email
                    </button>
                    <button
                      onClick={() => setReplyChannel('whatsapp')}
                      className={`px-2 py-0.5 rounded cursor-pointer ${replyChannel === 'whatsapp' ? 'bg-emerald-600 text-white font-bold' : 'text-gray-600 hover:bg-gray-100'}`}
                    >
                      WhatsApp
                    </button>
                  </div>
                </div>

                <textarea
                  rows={2}
                  value={replyText}
                  onChange={e => setReplyText(e.target.value)}
                  placeholder={`Write your ${replyChannel} reply to ${inquiry.company_name}...`}
                  className="w-full text-xs p-2 border border-gray-300 rounded focus:outline-blue-500 font-sans"
                />

                <div className="flex justify-end">
                  <button
                    onClick={handleSendReply}
                    disabled={sendingReply || !replyText.trim()}
                    className={`px-3 py-1.5 text-white text-xs font-bold rounded shadow-2xs flex items-center gap-1 cursor-pointer disabled:opacity-50 ${
                      replyChannel === 'whatsapp' ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-blue-600 hover:bg-blue-700'
                    }`}
                  >
                    <Send className="w-3 h-3" />
                    <span>{sendingReply ? 'Sending...' : `Send via ${replyChannel === 'whatsapp' ? 'WhatsApp' : 'Email'}`}</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ============================================================ */}
          {/* 4. DOCUMENTS SECTION */}
          {/* ============================================================ */}
          {/* End Conversation Tab */}
        </div>
      </div>

      {showQuoteModal && inquiry && (
        <KunalCustomerQuoteModal
          isOpen={showQuoteModal}
          onClose={() => setShowQuoteModal(false)}
          inquiry={{
            id: inquiry.id,
            inquiry_number: inquiry.inquiry_number,
            aceerp_no: inquiry.aceerp_no || null,
            product_name: inquiry.product_name,
            quantity: inquiry.quantity || null,
            contact_email: inquiry.contact_email || null,
            company_name: inquiry.company_name || null,
          }}
          option={pricingOptions.find(o => o.is_selected) || pricingOptions[0] || null}
          options={pricingOptions}
        />
      )}

      {bankModalOpen && (
        <AttachFromDocumentBankModal
          isOpen={bankModalOpen}
          onClose={() => setBankModalOpen(false)}
          onDocumentSelected={handleAttachFromBank}
          title={`Attach Document from Bank for ${inquiry.inquiry_number} (${inquiry.product_name})`}
        />
      )}
    </div>
  );
}

export default CrmInquiryDrawer;
