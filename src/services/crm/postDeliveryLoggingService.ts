import { supabase } from '../../lib/supabase';
import {
  evaluateInquiryQuotationAuthorization,
  parseRecipientEmailList,
  type QuotationRecipientInquiryInput,
} from '../../utils/quotationRecipientValidation';
import {
  executePostDeliveryCrmLogging,
  type CrmLoggingStep,
  type SendAttemptState,
} from '../../utils/emailSendAttempt';
import { invalidateCrmInquiriesCache } from '../../components/crm/inquiries/useCrmInquiries';
import { showToast } from '../../components/ToastNotification';

export const DURABLE_LOGGING_OUTBOX_KEY = 'crm_pending_delivery_logging_v1';
const RETRY_DELAYS_MS = [1000, 3000, 8000];

export interface DurableInquiryTarget {
  id: string;
  inquiryItemId?: string | null;
  inquiry_number: string;
  product_name: string;
  company_name?: string;
  contact_email?: string | null;
  crm_contact_email?: string | null;
  additional_contact_emails?: string[] | null;
  customer_email?: string | null;
  supplier_name?: string | null;
  pipeline_status?: string | null;
  source_status?: string | null;
  reminder_count?: number | null;
  last_sourcing_sent_at?: string | null;
  source_email_from?: string | null;
  source_email_from_name?: string | null;
  intermediary_email?: string | null;
  intermediary_name?: string | null;
}

export interface DurableLoggingContext {
  mode: 'price' | 'followup' | 'coa' | 'general' | 'india' | 'china';
  primaryInquiry: DurableInquiryTarget;
  allInquiries: DurableInquiryTarget[];
  userId: string;
  senderMailbox: string;
  toList: string[];
  ccList: string[];
  bccList: string[];
  finalRecipientList: string[];
  subject: string;
  body: string;
  allAttachmentPaths: string[];
  attachmentUrlsCount: number;
  uploadedFiles: Array<{ storagePath: string; fileName: string }>;
  beforeWorkflowRows: Array<{ id: string; quote_status?: string | null }>;
  shouldMarkCoaSent: boolean;
  quotedInquiryIds: string[];
  pendingInquiryIds: string[];
  documentTypesByFile?: Record<string, 'COA' | 'MSDS' | 'MHD' | 'TDS' | 'SPEC' | 'OTHER'>;
}

export interface DurableLoggingJob {
  jobId: string;
  delivery: SendAttemptState;
  context: DurableLoggingContext;
  completedSteps: string[];
  retryCount: number;
  status: 'pending' | 'retrying' | 'failed';
  lastError?: string | null;
  createdAt: string;
}

const activeTimers = new Map<string, ReturnType<typeof setTimeout>>();
const inFlightJobs = new Set<string>();

/**
 * Determines whether an outbound email is genuinely customer-directed for at least
 * one inquiry in `inquiries`:
 * - Matches a verified non-internal end-customer email associated with the inquiry, OR
 * - Matches the exact linked original inquiry sender / authorised intermediary
 *   (e.g. aanvi@anzen.co.in when Aanvi forwarded/submitted that inquiry).
 * Never whitelists internal domains globally.
 */
export function isCustomerDirectedQuotation(
  toRecipients: string[],
  inquiries: QuotationRecipientInquiryInput[] = []
): boolean {
  if (parseRecipientEmailList(toRecipients).length === 0 || inquiries.length === 0) return false;
  return inquiries.some((inq) => evaluateInquiryQuotationAuthorization(toRecipients, inq).authorized);
}

function readOutbox(): DurableLoggingJob[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(DURABLE_LOGGING_OUTBOX_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeOutbox(jobs: DurableLoggingJob[]): void {
  if (typeof localStorage === 'undefined') return;
  try {
    if (jobs.length === 0) {
      localStorage.removeItem(DURABLE_LOGGING_OUTBOX_KEY);
    } else {
      localStorage.setItem(DURABLE_LOGGING_OUTBOX_KEY, JSON.stringify(jobs));
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('crm-delivery-sync-status', {
          detail: { pendingCount: jobs.length, failedCount: jobs.filter((j) => j.status === 'failed').length },
        })
      );
    }
  } catch {
    // Ignore storage quota errors
  }
}

export function getPendingDeliverySyncSummary(): { pendingCount: number; failedCount: number } {
  const jobs = readOutbox();
  return {
    pendingCount: jobs.length,
    failedCount: jobs.filter((j) => j.status === 'failed').length,
  };
}

function upsertJob(job: DurableLoggingJob): void {
  const jobs = readOutbox();
  const idx = jobs.findIndex((j) => j.jobId === job.jobId);
  if (idx >= 0) {
    jobs[idx] = job;
  } else {
    jobs.push(job);
  }
  writeOutbox(jobs);
}

function removeJob(jobId: string): void {
  const jobs = readOutbox().filter((j) => j.jobId !== jobId);
  writeOutbox(jobs);
}

function inferDocType(fileName: string, mode: DurableLoggingContext['mode']): 'COA' | 'MSDS' | 'MHD' | 'TDS' | 'SPEC' | 'OTHER' {
  const normalized = fileName.toLowerCase();
  if (normalized.includes('coa')) return 'COA';
  if (normalized.includes('msds') || normalized.includes('sds')) return 'MSDS';
  if (normalized.includes('mhd') || normalized.includes('expiry')) return 'MHD';
  if (normalized.includes('tds')) return 'TDS';
  if (normalized.includes('spec')) return 'SPEC';
  if (mode === 'coa') return 'COA';
  return 'OTHER';
}

export function buildDurableLoggingSteps(
  job: DurableLoggingJob,
  sb: typeof supabase = supabase
): CrmLoggingStep[] {
  const { delivery, context: ctx } = job;
  const { mode, primaryInquiry: inquiry, allInquiries } = ctx;
  const quoteSentAt = delivery.sentAt;
  const activityIds: string[] = delivery.activityId ? [delivery.activityId] : [];
  const quotedSet = new Set(ctx.quotedInquiryIds || []);
  const pendingSet = new Set(ctx.pendingInquiryIds || []);
  const completed = new Set(job.completedSteps || []);

  // Evaluate recipient authorisation separately per inquiry
  const isInquiryAuthorized = (inq: DurableInquiryTarget): boolean =>
    evaluateInquiryQuotationAuthorization(ctx.toList, inq).authorized;
  const isInquiryQuoted = (inq: DurableInquiryTarget): boolean =>
    !pendingSet.has(inq.id) && (quotedSet.size === 0 || quotedSet.has(inq.id));

  const allSteps: CrmLoggingStep[] = [
    {
      name: 'email_inquiry_links',
      run: async () => {
        if (!delivery.messageId && !delivery.threadId) return;
        const targets = mode === 'india' || mode === 'price' || mode === 'followup' ? allInquiries : [inquiry];
        for (const inq of targets) {
          const inqAuthorized = isInquiryAuthorized(inq);
          const inqQuoted = isInquiryQuoted(inq);
          const linkType =
            mode === 'india'
              ? 'india_rfq'
              : mode === 'price'
                ? (inqAuthorized && inqQuoted ? 'customer_quote' : 'customer_inquiry')
                : mode === 'followup'
                  ? 'customer_quote'
                  : 'generic';
          const { data: existingLinks } = await sb
            .from('email_inquiry_links')
            .select('id')
            .eq('inquiry_id', inq.id)
            .eq('gmail_message_id', delivery.messageId)
            .limit(1);
          if (!existingLinks || existingLinks.length === 0) {
            const { error } = await sb.from('email_inquiry_links').insert({
              gmail_message_id: delivery.messageId,
              gmail_thread_id: delivery.threadId,
              inquiry_id: inq.id,
              link_type: linkType,
            });
            if (error && error.code !== '23505') throw error;
          }
        }
      },
    },
    {
      name: 'bulk_email_campaigns',
      run: async () => {
        const { data: campaign, error: campaignError } = await sb
          .from('bulk_email_campaigns')
          .insert({
            subject: ctx.subject,
            total_recipients: ctx.finalRecipientList.length,
            sent_count: ctx.finalRecipientList.length,
            failed_count: 0,
            status: 'completed',
            has_attachments: ctx.attachmentUrlsCount > 0,
            template_id: null,
            started_at: quoteSentAt,
            completed_at: quoteSentAt,
            created_by: ctx.userId,
          })
          .select('id')
          .single();
        if (campaignError || !campaign) {
          throw new Error(campaignError?.message || 'No campaign id returned');
        }
        const recipientRows = ctx.finalRecipientList.map((email) => ({
          campaign_id: campaign.id,
          contact_id: null,
          company_name: inquiry.company_name || '',
          email,
          status: 'sent',
          error_message: null,
          sent_at: quoteSentAt,
        }));
        const { error: recipientsError } = await sb.from('bulk_email_recipients').insert(recipientRows);
        if (recipientsError) throw recipientsError;
      },
    },
    {
      name: 'crm_email_activities',
      run: async () => {
        const seenInquiryIds = new Set<string>();
        for (const inq of allInquiries) {
          if (seenInquiryIds.has(inq.id)) continue;
          seenInquiryIds.add(inq.id);
          if (delivery.messageId) {
            const { data: existing } = await sb
              .from('crm_email_activities')
              .select('id')
              .eq('inquiry_id', inq.id)
              .eq('gmail_message_id', delivery.messageId)
              .limit(1);
            if (existing && existing.length > 0) {
              activityIds.push(existing[0].id);
              continue;
            }
          }
          const basePayload = {
            inquiry_id: inq.id,
            email_type: 'sent',
            from_email: ctx.senderMailbox,
            to_email: ctx.toList,
            cc_email: ctx.ccList.length > 0 ? ctx.ccList : null,
            bcc_email: ctx.bccList.length > 0 ? ctx.bccList : null,
            subject: ctx.subject,
            body: ctx.body,
            attachment_urls: ctx.allAttachmentPaths.length > 0 ? ctx.allAttachmentPaths : null,
            sent_date: quoteSentAt,
            created_by: ctx.userId,
            gmail_message_id: delivery.messageId || null,
            gmail_thread_id: delivery.threadId || null,
          };
          const { data: actData, error: actErr } = await sb
            .from('crm_email_activities')
            .insert([{ ...basePayload, send_attempt_id: delivery.sendAttemptId }])
            .select('id')
            .maybeSingle();
          if (actErr) {
            if (actErr.code === '23505') {
              // Idempotent: row already exists for this (gmail_message_id/send_attempt_id, inquiry_id)
              continue;
            }
            if (String(actErr.message || '').includes('send_attempt_id')) {
              const { data: retryData, error: retryErr } = await sb
                .from('crm_email_activities')
                .insert([basePayload])
                .select('id')
                .maybeSingle();
              if (retryErr && retryErr.code !== '23505') throw retryErr;
              if (retryData?.id) activityIds.push(retryData.id);
            } else {
              throw actErr;
            }
          } else if (actData?.id) {
            activityIds.push(actData.id);
          }
        }
      },
    },
    {
      name: 'crm_product_documents',
      run: async () => {
        if (ctx.uploadedFiles.length === 0) return;
        for (const inq of allInquiries) {
          const rows = ctx.uploadedFiles.map(({ storagePath, fileName }) => ({
            inquiry_id: inq.id,
            product_name: inq.product_name,
            make: inq.supplier_name || null,
            document_type: ctx.documentTypesByFile?.[fileName] ?? inferDocType(fileName, mode),
            original_file_name: fileName,
            display_file_name: fileName,
            storage_bucket: 'crm-documents',
            storage_path: storagePath,
            is_permanent: false,
            lifecycle_status: 'TEMP',
            uploaded_by: ctx.userId,
          }));
          const { error } = await sb.from('crm_product_documents').insert(rows);
          if (error) throw error;
        }
      },
    },
    {
      name: 'crm_inquiry_timeline',
      run: async () => {
        for (const inq of allInquiries) {
          const inqAuthorized = isInquiryAuthorized(inq);
          const isPendingInPrice = mode === 'price' && !isInquiryQuoted(inq);
          const isInternalPrice = mode === 'price' && !inqAuthorized;
          const prevQuoteStatus = ctx.beforeWorkflowRows.find((row) => row.id === inq.id)?.quote_status || 'not_sent';
          const { data: existingTl } = await sb
            .from('crm_inquiry_timeline')
            .select('id')
            .eq('inquiry_id', inq.id)
            .eq('event_type', 'email_sent')
            .eq('event_timestamp', quoteSentAt)
            .limit(1);
          if (existingTl && existingTl.length > 0) continue;
          const { error } = await sb.from('crm_inquiry_timeline').insert([{
            inquiry_id: inq.id,
            event_type: 'email_sent',
            event_title: isInternalPrice
              ? 'Internal email sent (quotation not marked sent)'
              : isPendingInPrice
                ? 'Partial quotation update sent (product pending)'
                : mode === 'price'
                  ? 'Quotation email sent'
                  : mode === 'followup'
                    ? 'Follow-up reminder email sent'
                    : mode === 'coa'
                      ? 'COA/MSDS email sent'
                      : mode === 'india'
                        ? 'Sent To India'
                        : mode === 'china'
                          ? 'Sent To China Team'
                          : 'Email sent',
            event_description: isInternalPrice
              ? `Internal/non-customer email sent. Quotation remains not sent. Subject: ${ctx.subject}`
              : isPendingInPrice
                ? `Customer informed that pricing is pending. Subject: ${ctx.subject}`
                : `Subject: ${ctx.subject}`,
            old_value: prevQuoteStatus,
            new_value: isInternalPrice || isPendingInPrice ? prevQuoteStatus : mode === 'price' ? 'sent' : null,
            related_email_id: activityIds[0] || null,
            performed_by: ctx.userId,
            event_timestamp: quoteSentAt,
          }]);
          if (error) throw error;
        }
      },
    },
    {
      name: 'crm_activity_logs',
      run: async () => {
        for (const inq of allInquiries) {
          const inqAuthorized = isInquiryAuthorized(inq);
          const isPendingInPrice = mode === 'price' && !isInquiryQuoted(inq);
          const isInternalPrice = mode === 'price' && !inqAuthorized;
          const { data: existingLog } = await sb
            .from('crm_activity_logs')
            .select('id')
            .eq('inquiry_id', inq.id)
            .eq('activity_type', 'email_sent')
            .eq('activity_date', quoteSentAt)
            .limit(1);
          if (existingLog && existingLog.length > 0) continue;
          const { error } = await sb.from('crm_activity_logs').insert([{
            inquiry_id: inq.id,
            activity_type: 'email_sent',
            activity_title: isInternalPrice
              ? 'Internal email sent (quotation not marked sent)'
              : isPendingInPrice
                ? 'Partial quotation update sent (product pending)'
                : mode === 'price'
                  ? 'Quotation email sent'
                  : mode === 'followup'
                    ? 'Follow-up reminder email sent'
                    : mode === 'coa'
                      ? 'COA/MSDS email sent'
                      : mode === 'india'
                        ? 'Sent To India'
                        : mode === 'china'
                          ? 'Sent To China Team'
                          : 'Email sent',
            activity_description: isInternalPrice
              ? `Internal/non-customer email sent. Quotation remains not sent. Subject: ${ctx.subject}`
              : isPendingInPrice
                ? `Customer informed that pricing is pending. Subject: ${ctx.subject}`
                : `Subject: ${ctx.subject}`,
            activity_date: quoteSentAt,
            attachments: ctx.allAttachmentPaths.length > 0 ? ctx.allAttachmentPaths : null,
            created_by: ctx.userId,
          }]);
          if (error) throw error;
        }
      },
    },
    {
      name: 'crm_inquiries_status',
      run: async () => {
        const seenParentIds = new Set<string>();
        for (const inq of allInquiries) {
          const inqAuthorized = isInquiryAuthorized(inq);
          const isPendingInPrice = mode === 'price' && !isInquiryQuoted(inq);

          if (inq.inquiryItemId) {
            if (mode === 'price') {
              if (isPendingInPrice || !inqAuthorized) {
                const { error: itemErr } = await sb
                  .from('crm_inquiry_items')
                  .update({ last_contact_date: quoteSentAt })
                  .eq('id', inq.inquiryItemId);
                if (itemErr) throw itemErr;
              } else {
                const { error: itemErr } = await sb
                  .from('crm_inquiry_items')
                  .update({
                    quote_status: 'sent',
                    quote_sent_at: quoteSentAt,
                    price_sent_at: quoteSentAt,
                    status: 'price_quoted',
                    last_contact_date: quoteSentAt,
                  })
                  .eq('id', inq.inquiryItemId);
                if (itemErr) throw itemErr;
              }
            } else if (mode === 'followup') {
              const { error: itemErr } = await sb
                .from('crm_inquiry_items')
                .update({
                  last_reminder_sent_at: quoteSentAt,
                  last_contact_date: quoteSentAt,
                })
                .eq('id', inq.inquiryItemId);
              if (itemErr) throw itemErr;
            } else if (mode === 'coa' || ctx.shouldMarkCoaSent) {
              const { error: itemErr } = await sb
                .from('crm_inquiry_items')
                .update({ coa_sent_at: quoteSentAt })
                .eq('id', inq.inquiryItemId);
              if (itemErr) throw itemErr;
            }
            if (!seenParentIds.has(inq.id)) {
              seenParentIds.add(inq.id);
              await sb.from('crm_inquiries').update({ last_contact_date: quoteSentAt }).eq('id', inq.id);
            }
            continue;
          }

          if (seenParentIds.has(inq.id)) continue;
          seenParentIds.add(inq.id);

          const updateData: Record<string, unknown> = {};
          if (mode === 'price') {
            if (inqAuthorized && !isPendingInPrice) {
              updateData.price_quoted = true;
              updateData.price_quoted_date = new Date().toISOString().split('T')[0];
              updateData.status = 'price_quoted';
              const curPipeline = (inq.pipeline_status || 'new').toLowerCase();
              if (!['won', 'lost', 'follow_up', 'on_hold'].includes(curPipeline)) {
                updateData.pipeline_status = 'in_progress';
              }
              updateData.price_sent_at = quoteSentAt;
              updateData.quote_status = 'sent';
              updateData.quote_sent_at = quoteSentAt;
              updateData.last_contact_date = quoteSentAt;
            } else {
              // Internal-only email or pending item must NOT mark customer quotation as sent
              updateData.last_contact_date = quoteSentAt;
            }
          } else if (mode === 'followup') {
            updateData.last_reminder_sent_at = quoteSentAt;
            updateData.last_contact_date = quoteSentAt;
            updateData.reminder_count = (inq.reminder_count ?? 0) + 1;
          } else if (mode === 'coa') {
            updateData.coa_sent = true;
            updateData.coa_sent_date = new Date().toISOString().split('T')[0];
            updateData.coa_sent_at = quoteSentAt;
          } else if (mode === 'india') {
            const isFirstSend = !inq.source_status || inq.source_status === 'not_sent';
            updateData.sent_to_india = true;
            updateData.sent_to_india_at = quoteSentAt;
            updateData.sent_to_india_by = ctx.userId;
            if (!inq.last_sourcing_sent_at) {
              updateData.last_sourcing_sent_at = quoteSentAt;
            } else {
              updateData.last_reminder_sent_at = quoteSentAt;
              updateData.reminder_count = (inq.reminder_count ?? 0) + 1;
            }
            updateData.source_status = isFirstSend ? 'sent' : 'waiting_reply';
          } else if (mode === 'china') {
            const isFirstSend = !inq.source_status || inq.source_status === 'not_sent';
            updateData.sent_to_china = true;
            updateData.sent_to_china_at = quoteSentAt;
            updateData.sent_to_china_by = ctx.userId;
            if (!inq.last_sourcing_sent_at) {
              updateData.last_sourcing_sent_at = quoteSentAt;
            } else {
              updateData.last_reminder_sent_at = quoteSentAt;
              updateData.reminder_count = (inq.reminder_count ?? 0) + 1;
            }
            updateData.source_status = isFirstSend ? 'sent' : 'waiting_reply';
          }

          if (mode !== 'coa' && ctx.shouldMarkCoaSent) {
            updateData.coa_sent = true;
            updateData.coa_sent_date = new Date().toISOString().split('T')[0];
            updateData.coa_sent_at = quoteSentAt;
          }

          if (Object.keys(updateData).length > 0) {
            const { error } = await sb.from('crm_inquiries').update(updateData).eq('id', inq.id);
            if (error) throw error;
          }
        }
      },
    },
  ];

  return allSteps.filter((s) => !completed.has(s.name));
}

export async function processDurableJob(
  jobId: string,
  sb: typeof supabase = supabase
): Promise<{ status: 'completed' | 'retrying' | 'failed'; failedSteps: string[] }> {
  if (inFlightJobs.has(jobId)) {
    return { status: 'retrying', failedSteps: [] };
  }
  const job = readOutbox().find((j) => j.jobId === jobId);
  if (!job) return { status: 'completed', failedSteps: [] };

  const inFlightStepNames = buildDurableLoggingSteps(job, sb);
  inFlightJobs.add(jobId);
  try {
    if (job.delivery.outboxId) {
      const { data: rpcRows, error: rpcErr } = await sb.rpc('process_crm_email_delivery_outbox', {
        p_outbox_id: job.delivery.outboxId,
      });

      if (!rpcErr) {
        const row = Array.isArray(rpcRows) ? rpcRows[0] : rpcRows;
        const serverStatus = row?.status || 'completed';

        if (serverStatus === 'completed') {
          const docStep = inFlightStepNames.find((s) => s.name === 'document_bank');
          if (docStep && (job.context.uploadedFiles?.length || 0) > 0) {
            try {
              await docStep.run();
            } catch (docErr) {
              console.warn('[postDeliveryLoggingService] Optional document_bank step failed:', docErr);
            }
          }
          removeJob(jobId);
          try {
            invalidateCrmInquiriesCache();
          } catch {
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('crm-inquiries-invalidated'));
            }
          }
          return { status: 'completed', failedSteps: [] };
        }

        const errMsg = row?.error_message || `server_outbox: ${serverStatus}`;
        if (serverStatus === 'retrying') {
          const nextRetry = job.retryCount + 1;
          if (nextRetry <= RETRY_DELAYS_MS.length) {
            upsertJob({
              ...job,
              retryCount: nextRetry,
              status: 'retrying',
              lastError: errMsg,
            });
            const delay = RETRY_DELAYS_MS[nextRetry - 1] ?? 5000;
            if (activeTimers.has(jobId)) clearTimeout(activeTimers.get(jobId)!);
            const timer = setTimeout(() => {
              activeTimers.delete(jobId);
              void processDurableJob(jobId, sb);
            }, delay);
            activeTimers.set(jobId, timer);
            return { status: 'retrying', failedSteps: ['server_outbox'] };
          }
        }

        upsertJob({
          ...job,
          retryCount: job.retryCount + 1,
          status: 'failed',
          lastError: errMsg,
        });
        try {
          showToast({
            type: 'warning',
            title: 'CRM sync pending',
            message: 'Email was sent via Gmail. Background CRM activity sync will retry on next refresh.',
          });
        } catch {
          // Ignore in headless/node test environments
        }
        return { status: 'failed', failedSteps: ['server_outbox'] };
      }
    }

    const stepsToRun = inFlightStepNames;
    const { failedSteps, errors } = await executePostDeliveryCrmLogging(stepsToRun);
    const newlyCompleted = stepsToRun.map((s) => s.name).filter((n) => !failedSteps.includes(n));
    const mergedCompleted = Array.from(new Set([...(job.completedSteps || []), ...newlyCompleted]));

    if (failedSteps.length === 0) {
      removeJob(jobId);
      try {
        invalidateCrmInquiriesCache();
      } catch {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('crm-inquiries-invalidated'));
        }
      }
      return { status: 'completed', failedSteps: [] };
    }

    const nextRetry = job.retryCount + 1;
    const errorSummary = failedSteps.map((s) => `${s}: ${errors[s] || 'failed'}`).join('; ');

    if (nextRetry <= RETRY_DELAYS_MS.length) {
      const updated: DurableLoggingJob = {
        ...job,
        completedSteps: mergedCompleted,
        retryCount: nextRetry,
        status: 'retrying',
        lastError: errorSummary,
      };
      upsertJob(updated);
      const delay = RETRY_DELAYS_MS[nextRetry - 1] ?? 5000;
      if (activeTimers.has(jobId)) clearTimeout(activeTimers.get(jobId)!);
      const timer = setTimeout(() => {
        activeTimers.delete(jobId);
        void processDurableJob(jobId, sb);
      }, delay);
      activeTimers.set(jobId, timer);
      return { status: 'retrying', failedSteps };
    }

    const failedJob: DurableLoggingJob = {
      ...job,
      completedSteps: mergedCompleted,
      retryCount: nextRetry,
      status: 'failed',
      lastError: errorSummary,
    };
    upsertJob(failedJob);
    try {
      showToast({
        type: 'warning',
        title: 'CRM sync pending',
        message: 'Email was sent via Gmail. Background CRM activity sync will retry on next refresh.',
      });
    } catch {
      // Ignore in headless/node test environments
    }
    return { status: 'failed', failedSteps };
  } finally {
    inFlightJobs.delete(jobId);
  }
}

/**
 * Persists a delivered Gmail send event synchronously into the durable outbox
 * and dispatches background CRM logging + status reconciliation without blocking UI.
 */
export function enqueuePostDeliveryLogging(
  delivery: SendAttemptState,
  context: DurableLoggingContext
): string {
  const jobId = delivery.sendAttemptId || `${delivery.messageId || 'msg'}_${Date.now()}`;
  const job: DurableLoggingJob = {
    jobId,
    delivery,
    context,
    completedSteps: [],
    retryCount: 0,
    status: 'pending',
    lastError: null,
    createdAt: new Date().toISOString(),
  };
  upsertJob(job);
  void processDurableJob(jobId);
  return jobId;
}

async function migrateLegacyJobToServerOutbox(
  job: DurableLoggingJob,
  sb: typeof supabase
): Promise<DurableLoggingJob> {
  if (job.delivery.outboxId) return job;
  const sendAttemptId = job.delivery.sendAttemptId || (job.delivery.messageId ? `gmail-${job.delivery.messageId}` : null);
  if (!sendAttemptId) return job;

  try {
    const ctx = job.context;
    const inquiryIds = Array.from(
      new Set([
        ctx.primaryInquiry?.id,
        ...(ctx.allInquiries || []).map((i) => i.id),
        ...(ctx.quotedInquiryIds || []),
        ...(ctx.pendingInquiryIds || []),
      ].filter((id): id is string => typeof id === 'string' && id.trim().length > 0))
    );

    const { data, error } = await sb
      .from('crm_email_delivery_outbox')
      .upsert(
        {
          send_attempt_id: sendAttemptId,
          gmail_message_id: job.delivery.messageId || null,
          gmail_thread_id: job.delivery.threadId || job.delivery.messageId || null,
          sender_mailbox: ctx.senderMailbox || 'sales@avira.co.id',
          to_emails: ctx.toList || job.delivery.to || [],
          cc_emails: ctx.ccList || job.delivery.cc || [],
          bcc_emails: ctx.bccList || job.delivery.bcc || [],
          subject: ctx.subject || job.delivery.subject || '',
          body: ctx.body || null,
          mode: ctx.mode || 'price',
          is_customer_directed: isCustomerDirectedQuotation(ctx.toList || job.delivery.to || [], ctx.allInquiries || []),
          inquiry_ids: inquiryIds,
          quoted_inquiry_ids: ctx.quotedInquiryIds || [],
          pending_inquiry_ids: ctx.pendingInquiryIds || [],
          attachment_paths: ctx.allAttachmentPaths || [],
          delivered_at: job.delivery.sentAt || job.createdAt || new Date().toISOString(),
          crm_logging_status: 'pending',
          created_by: ctx.userId || null,
        },
        { onConflict: 'send_attempt_id' }
      )
      .select('id')
      .maybeSingle();

    if (!error && data?.id) {
      const migrated: DurableLoggingJob = {
        ...job,
        delivery: {
          ...job.delivery,
          outboxId: data.id,
        },
      };
      upsertJob(migrated);
      return migrated;
    }
  } catch (err) {
    console.warn('[postDeliveryLoggingService] Legacy localStorage outbox migration failed:', err);
  }
  return job;
}

export async function recoverPendingDeliveryLogging(
  sb: typeof supabase = supabase
): Promise<void> {
  const jobs = readOutbox();
  for (const job of jobs) {
    if (!inFlightJobs.has(job.jobId)) {
      const migrated = await migrateLegacyJobToServerOutbox(job, sb);
      await processDurableJob(migrated.jobId, sb);
    }
  }

  try {
    const { data: recoveredRows, error } = await sb.rpc('process_crm_email_delivery_outbox', {
      p_outbox_id: null,
    });
    if (!error && Array.isArray(recoveredRows) && recoveredRows.some((r: any) => r?.status === 'completed')) {
      try {
        invalidateCrmInquiriesCache();
      } catch {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('crm-inquiries-invalidated'));
        }
      }
    }
  } catch (err) {
    console.warn('[postDeliveryLoggingService] Server outbox recovery skipped:', err);
  }
}
