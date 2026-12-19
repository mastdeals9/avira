import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.4";
import { getGmailConnectionSecret } from "../_shared/gmailSecrets.ts";
import { mirrorOutboundEmail, runOutboundReconciliationSweep } from "../_shared/enquiryIngestion.ts";
import { buildSenderDisplayNameMapFromRows, resolveMailboxDisplayName } from "../_shared/senderIdentity.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey, X-Bulk-Email-Worker-Secret",
};

interface OAuthClientCredentials {
  clientId?: string;
  clientSecret?: string;
}

interface GmailConnection {
  id: string;
  user_id: string;
  email_address: string;
  access_token: string;
  refresh_token: string;
  access_token_expires_at: string | null;
}

async function getValidAccessToken(
  supabase: any,
  connection: GmailConnection,
  oauthClientCredentials: OAuthClientCredentials
): Promise<string> {
  const tokenExpiry = new Date(connection.access_token_expires_at || 0);
  const bufferMs = 5 * 60 * 1000;

  if (!Number.isNaN(tokenExpiry.getTime()) && tokenExpiry.getTime() - bufferMs > Date.now()) {
    return connection.access_token;
  }

  if (!connection.refresh_token) {
    const refreshError = new Error(`No refresh token available for mailbox (${connection.email_address}). Please reconnect in Gmail Settings.`);
    (refreshError as any).code = "TOKEN_REFRESH_FAILED";
    throw refreshError;
  }

  const clientId = oauthClientCredentials.clientId
    || Deno.env.get("GOOGLE_CLIENT_ID")
    || Deno.env.get("GMAIL_CLIENT_ID")
    || "";
  const clientSecret = oauthClientCredentials.clientSecret
    || Deno.env.get("GOOGLE_CLIENT_SECRET")
    || Deno.env.get("GMAIL_CLIENT_SECRET")
    || "";

  if (!clientId || !clientSecret) {
    throw new Error("Missing Google OAuth client credentials for token refresh");
  }

  const refreshResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: connection.refresh_token,
      grant_type: "refresh_token",
    }),
  });

  if (!refreshResponse.ok) {
    console.error(`Token refresh failed for ${connection.email_address}: status ${refreshResponse.status}`);
    const refreshError = new Error(`Failed to refresh access token for ${connection.email_address}. Please reconnect in Gmail Settings.`);
    (refreshError as any).code = "TOKEN_REFRESH_FAILED";
    throw refreshError;
  }

  const refreshData = await refreshResponse.json();
  const newExpiry = new Date(Date.now() + refreshData.expires_in * 1000).toISOString();

  await supabase
    .from("gmail_connections")
    .update({
      access_token: refreshData.access_token,
      access_token_expires_at: newExpiry,
    })
    .eq("id", connection.id);

  return refreshData.access_token;
}

function encodeBase64Url(str: string): string {
  return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64Url(str: string): string {
  const base64 = str.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(base64.length + ((4 - base64.length % 4) % 4), "=");
  return decodeURIComponent(escape(atob(padded)));
}

function inspectEmailHtml(html: string): Record<string, boolean> {
  return ["table", "thead", "tbody", "tr", "td"].reduce((acc, tag) => {
    acc[tag] = new RegExp(`<${tag}(\\s|>|/)`, "i").test(html);
    return acc;
  }, {} as Record<string, boolean>);
}

function encodeMimeWord(str: string): string {
  return `=?utf-8?B?${btoa(unescape(encodeURIComponent(str)))}?=`;
}

interface Attachment {
  filename: string;
  mimeType: string;
  data: string; // base64
}

interface AttachmentUrlPayload {
  url: string;
  filename?: string;
  mimeType?: string;
  source?: string;
  documentId?: string;
  storagePath?: string;
}

function joinEmails(list: string[] | undefined | null): string {
  if (!list || list.length === 0) return "";
  return list.filter(e => typeof e === "string" && e.trim().length > 0).join(", ");
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parseEmailRecipients(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    const seen = new Set<string>();
    return raw
      .flatMap(item => parseEmailRecipients(item))
      .filter(email => (seen.has(email) ? false : (seen.add(email), true)));
  }
  if (typeof raw !== "string") return [];
  return raw
    .split(/[,;\s\r\n]+/)
    .map(email => email.trim())
    .filter(email => EMAIL_RE.test(email));
}

function filenameFromDisposition(disposition: string | null): string | null {
  if (!disposition) return null;
  const utf8Match = disposition.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8Match?.[1]) return decodeURIComponent(utf8Match[1].replace(/"/g, ""));
  const plainMatch = disposition.match(/filename="?([^";]+)"?/i);
  return plainMatch?.[1] || null;
}

function filenameFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return decodeURIComponent(parsed.pathname.split("/").pop() || "attachment");
  } catch {
    return "attachment";
  }
}

function base64FromBytes(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function downloadAttachment(payload: AttachmentUrlPayload): Promise<Attachment> {
  const supabaseHost = new URL(Deno.env.get('SUPABASE_URL')!).hostname;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(payload.url);
  } catch {
    throw new Error(`Invalid attachment URL: ${payload.url}`);
  }
  if (parsedUrl.protocol !== 'https:') {
    throw new Error(`Only https attachment URLs allowed`);
  }
  if (parsedUrl.hostname !== supabaseHost) {
    throw new Error(`Attachment host not allowlisted: ${parsedUrl.hostname}`);
  }

  const response = await fetch(payload.url);
  if (!response.ok) {
    throw new Error(`Failed to download attachment ${payload.filename || payload.storagePath || payload.url}: ${response.status}`);
  }

  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const contentLength = parseInt(contentLengthHeader, 10);
    if (!Number.isNaN(contentLength) && contentLength > 25 * 1024 * 1024) {
      throw new Error('Attachment too large');
    }
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > 25 * 1024 * 1024) {
    throw new Error('Attachment too large');
  }
  const contentType = response.headers.get("content-type")?.split(";")[0]?.trim();
  const filename = payload.filename
    || filenameFromDisposition(response.headers.get("content-disposition"))
    || (payload.storagePath ? payload.storagePath.split("/").pop() : null)
    || filenameFromUrl(payload.url);

  return {
    filename,
    mimeType: payload.mimeType || contentType || "application/octet-stream",
    data: base64FromBytes(bytes),
  };
}

function formatFromHeader(fromName: string, fromEmail: string): string {
  const cleanName = fromName.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  if (!cleanName) return fromEmail;
  if (/^[\x20-\x7E]+$/.test(cleanName)) {
    const escaped = cleanName.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `"${escaped}" <${fromEmail}>`;
  }
  return `${encodeMimeWord(cleanName)} <${fromEmail}>`;
}

function sanitizeRfcMessageIdHeader(raw: string | undefined): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.includes("@")) return undefined;
  const stripped = trimmed.replace(/^<+|>+$/g, "").trim();
  if (!stripped || !stripped.includes("@") || /\s/.test(stripped)) return undefined;
  return `<${stripped}>`;
}

function sanitizeRfcReferencesHeader(raw: string | undefined): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const valid = raw
    .split(/\s+/)
    .map((part) => sanitizeRfcMessageIdHeader(part))
    .filter((v): v is string => Boolean(v));
  if (valid.length === 0) return undefined;
  return Array.from(new Set(valid)).join(" ");
}

function buildEmailMime(opts: {
  fromEmail: string;
  fromName: string;
  toEmail: string;
  cc?: string[];
  bcc?: string[];
  replyTo?: string;
  inReplyTo?: string;
  references?: string;
  subject: string;
  htmlBody: string;
  attachments: Attachment[];
}): string {
  const { fromEmail, fromName, toEmail, cc, bcc, replyTo, inReplyTo, references, subject, htmlBody, attachments } = opts;
  const boundary = `boundary_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const fromField = formatFromHeader(fromName, fromEmail);
  const encodedSubject = encodeMimeWord(subject);

  const ccHeader = joinEmails(cc);
  const bccHeader = joinEmails(bcc);

  const baseHeaders = [
    `From: ${fromField}`,
    `To: ${toEmail}`,
    ccHeader ? `Cc: ${ccHeader}` : "",
    bccHeader ? `Bcc: ${bccHeader}` : "",
    replyTo ? `Reply-To: ${replyTo}` : "",
    inReplyTo ? `In-Reply-To: ${inReplyTo}` : "",
    references ? `References: ${references}` : "",
    `Subject: ${encodedSubject}`,
    `MIME-Version: 1.0`,
  ].filter(Boolean);

  if (attachments.length === 0) {
    const lines = [
      ...baseHeaders,
      `Content-Type: text/html; charset=utf-8`,
      `Content-Transfer-Encoding: base64`,
      ``,
      btoa(unescape(encodeURIComponent(htmlBody))),
    ];
    return lines.join("\r\n");
  }

  const parts: string[] = [];
  parts.push([
    `--${boundary}`,
    `Content-Type: text/html; charset=utf-8`,
    `Content-Transfer-Encoding: base64`,
    ``,
    btoa(unescape(encodeURIComponent(htmlBody))),
  ].join("\r\n"));

  for (const att of attachments) {
    const encodedFilename = encodeMimeWord(att.filename);
    parts.push([
      `--${boundary}`,
      `Content-Type: ${att.mimeType}; name="${encodedFilename}"`,
      `Content-Transfer-Encoding: base64`,
      `Content-Disposition: attachment; filename="${encodedFilename}"`,
      ``,
      att.data,
    ].join("\r\n"));
  }

  const headerBlock = [
    ...baseHeaders,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    ``,
  ].join("\r\n");

  const body = parts.join("\r\n") + `\r\n--${boundary}--`;
  return headerBlock + "\r\n" + body;
}

function summarizeMime(mime: string): Record<string, unknown> {
  const headerBlock = mime.split("\r\n\r\n")[0] || "";
  const attachmentCount = (mime.match(/Content-Disposition:\s*attachment/gi) || []).length;
  return {
    hasCcHeader: /^Cc:/im.test(headerBlock),
    hasBccHeader: /^Bcc:/im.test(headerBlock),
    attachmentCount,
    headers: headerBlock,
  };
}

async function findFallbackConnection(supabase: any): Promise<GmailConnection | null> {
  // Server-side fallback: prefer a connection identified by a configured env var,
  // otherwise fall back to any active admin user with a connected Gmail.
  const fallbackUserId = Deno.env.get("PRICING_FALLBACK_USER_ID") || "";
  const fallbackEmail = Deno.env.get("PRICING_FALLBACK_EMAIL") || "";

  if (fallbackUserId) {
    const data = await getGmailConnectionSecret(supabase, { userId: fallbackUserId });
    if (data) return data as GmailConnection;
  }
  if (fallbackEmail) {
    const { data } = await supabase
      .from("gmail_connections")
      .select("id")
      .eq("email_address", fallbackEmail)
      .eq("is_connected", true)
      .maybeSingle();
    if (data?.id) return await getGmailConnectionSecret(supabase, { connectionId: data.id }) as GmailConnection | null;
  }
  // Last-resort fallback: any admin user's active connection
  const { data: admins } = await supabase
    .from("user_profiles")
    .select("id")
    .eq("role", "admin")
    .eq("is_active", true);
  const adminIds = (admins || []).map((a: { id: string }) => a.id);
  if (adminIds.length > 0) {
    const { data } = await supabase
      .from("gmail_connections")
      .select("id")
      .in("user_id", adminIds)
      .eq("is_connected", true)
      .limit(1)
      .maybeSingle();
    if (data?.id) return await getGmailConnectionSecret(supabase, { connectionId: data.id }) as GmailConnection | null;
  }
  return null;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);
    const workerSecret = Deno.env.get("BULK_EMAIL_WORKER_SECRET") || "";
    const isInternalWorker = Boolean(workerSecret)
      && req.headers.get("X-Bulk-Email-Worker-Secret") === workerSecret;

    // ── 1. Verify caller JWT ──────────────────────────────────────────────
    const authHeader = req.headers.get("Authorization") || "";
    const jwt = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
    if (!jwt && !isInternalWorker) {
      return new Response(
        JSON.stringify({ success: false, error: "Missing Authorization header" }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }
    let authUserId = "";
    if (!isInternalWorker) {
      const userClient = createClient(supabaseUrl, supabaseAnonKey, {
        global: { headers: { Authorization: `Bearer ${jwt}` } },
      });
      const { data: authData, error: authError } = await userClient.auth.getUser();
      if (authError || !authData?.user) {
        return new Response(
          JSON.stringify({ success: false, error: "Invalid or expired session" }),
          { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
      authUserId = authData.user.id;
    }

    // ── 2. Parse body ─────────────────────────────────────────────────────
    const body = await req.json();
    const {
      userId,                 // optional
      allowFallback,          // boolean
      workflowType,           // required when allowFallback=true; categorises the send
      requiredSenderEmail,    // optional — explicit mailbox address
      toEmails,
      cc,
      bcc,
      replyTo,
      subject,
      body: emailBody,
      contactId,              // unused server-side, accepted for compat
      senderName,
      isHtml,
      attachments,
      attachmentUrls,
      inquiryId: rawInquiryId,
      inquiry_id: snakeInquiryId,
      additionalInquiryIds,
      quotedInquiryIds: rawQuotedInquiryIds,
      pendingInquiryIds: rawPendingInquiryIds,
      mode: rawMode,
      threadId,               // preserve email threading
      inReplyTo,              // MIME In-Reply-To header
      references,             // MIME References header
      module,                 // 'crm' | 'pricing'
    } = body as Record<string, any>;

    const inquiryId = rawInquiryId || snakeInquiryId || null;

    const INTERNAL_GROUP_DOMAINS = ["avira.co.id", "anzen.co.in", "shubham.co.in", "sapharmajaya.co.id"];
    const normalizeEmailAddr = (raw: string): string => {
      const trimmed = String(raw || "").trim().toLowerCase();
      const bracketMatch = trimmed.match(/<([^>]+)>/);
      return (bracketMatch ? bracketMatch[1] : trimmed).trim();
    };
    const isInternalAddress = (email: string): boolean => {
      const domain = email.split("@")[1] || "";
      return !domain || INTERNAL_GROUP_DOMAINS.includes(domain);
    };
    const extractAllNormalizedEmails = (input: unknown, excludeInternal = false): string[] => {
      if (!input) return [];
      const items = Array.isArray(input) ? input : [input];
      const out: string[] = [];
      for (const item of items) {
        if (typeof item === "string") {
          for (const part of item.split(/[,;]+/)) {
            const addr = normalizeEmailAddr(part);
            if (addr.includes("@") && (!excludeInternal || !isInternalAddress(addr))) out.push(addr);
          }
        } else if (item && typeof item === "object" && "email" in (item as Record<string, unknown>)) {
          const addr = normalizeEmailAddr(String((item as Record<string, unknown>).email || ""));
          if (addr.includes("@") && (!excludeInternal || !isInternalAddress(addr))) out.push(addr);
        }
      }
      return out;
    };
    const resolveCustomerDirectedDelivery = async (
      sbClient: any,
      deliveryMode: string,
      inquiryIdList: string[],
      toList: string[]
    ): Promise<boolean> => {
      if (deliveryMode === "india" || deliveryMode === "china") return false;
      if (inquiryIdList.length === 0) return false;
      const toEmailsNormalized = extractAllNormalizedEmails(toList, false);
      if (toEmailsNormalized.length === 0) return false;

      const authoritative = new Set<string>();
      const { data: inqRows } = await sbClient
        .from("crm_inquiries")
        .select("id, contact_email, crm_contact_id, customer_id, source_email_id")
        .in("id", inquiryIdList);

      const contactIds = new Set<string>();
      const customerIds = new Set<string>();
      const sourceEmailIds = new Set<string>();
      for (const row of inqRows || []) {
        for (const e of extractAllNormalizedEmails(row.contact_email, true)) authoritative.add(e);
        if (typeof row.crm_contact_id === "string" && row.crm_contact_id) contactIds.add(row.crm_contact_id);
        if (typeof row.customer_id === "string" && row.customer_id) customerIds.add(row.customer_id);
        if (typeof row.source_email_id === "string" && row.source_email_id) sourceEmailIds.add(row.source_email_id);
      }

      if (contactIds.size > 0) {
        const { data: contactRows } = await sbClient
          .from("crm_contacts")
          .select("id, email, additional_contacts")
          .in("id", Array.from(contactIds));
        for (const c of contactRows || []) {
          for (const e of extractAllNormalizedEmails(c.email, true)) authoritative.add(e);
          let extra = c.additional_contacts;
          if (typeof extra === "string") {
            try { extra = JSON.parse(extra); } catch { /* ignore */ }
          }
          for (const e of extractAllNormalizedEmails(extra, true)) authoritative.add(e);
        }
      }

      if (customerIds.size > 0) {
        const { data: custRows } = await sbClient
          .from("customers")
          .select("id, email")
          .in("id", Array.from(customerIds));
        for (const cu of custRows || []) {
          for (const e of extractAllNormalizedEmails(cu.email, true)) authoritative.add(e);
        }
      }

      // Authorised intermediary / original inquiry sender linked to these inquiries
      if (sourceEmailIds.size > 0) {
        const { data: inboxRows } = await sbClient
          .from("crm_email_inbox")
          .select("id, from_email")
          .in("id", Array.from(sourceEmailIds));
        for (const ib of inboxRows || []) {
          for (const e of extractAllNormalizedEmails(ib.from_email, false)) authoritative.add(e);
        }
      }

      const { data: inquiryLinks } = await sbClient
        .from("email_inquiry_links")
        .select("gmail_message_id")
        .in("inquiry_id", inquiryIdList)
        .eq("link_type", "customer_inquiry");
      const linkedMsgIds = Array.from(new Set((inquiryLinks || []).map((l: any) => l.gmail_message_id).filter(Boolean)));
      if (linkedMsgIds.length > 0) {
        const { data: linkedInboxRows } = await sbClient
          .from("crm_email_inbox")
          .select("from_email")
          .in("message_id", linkedMsgIds);
        for (const ib of linkedInboxRows || []) {
          for (const e of extractAllNormalizedEmails(ib.from_email, false)) authoritative.add(e);
        }
      }

      if (authoritative.size === 0) return false;
      return toEmailsNormalized.some((addr) => authoritative.has(addr));
    };
    const dedupeUuidList = (values: unknown[]): string[] => {
      const seen = new Set<string>();
      const out: string[] = [];
      for (const v of values) {
        if (typeof v !== "string") continue;
        const trimmed = v.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        out.push(trimmed);
      }
      return out;
    };

    void contactId;

    const checkConnectionOnly = Boolean(body.checkConnectionOnly);
    const sendAttemptId = typeof body.sendAttemptId === "string" ? body.sendAttemptId : null;
    const action = typeof body.action === "string" ? body.action : "send";

    if (action === "reconcile_attempt" || action === "confirm_not_delivered") {
      if (!authUserId) {
        return new Response(
          JSON.stringify({ success: false, code: "UNAUTHORIZED", error: "Authentication required" }),
          { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
      const { data: actorProfile } = await supabase
        .from("user_profiles")
        .select("role, is_active")
        .eq("id", authUserId)
        .maybeSingle();
      const isAdminOrOwner =
        actorProfile?.is_active !== false &&
        (String(actorProfile?.role || "").toLowerCase() === "admin" ||
          authUserId === "1075a773-bb55-4296-bc71-af2eab9a0780");
      if (!isAdminOrOwner) {
        return new Response(
          JSON.stringify({ success: false, code: "FORBIDDEN", error: "Only Admin or Owner can reconcile send attempts" }),
          { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      const targetAttemptId = typeof sendAttemptId === "string" ? sendAttemptId.trim() : "";
      if (!targetAttemptId) {
        return new Response(
          JSON.stringify({ success: false, error: "sendAttemptId is required" }),
          { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      if (action === "reconcile_attempt") {
        const gmailMessageId = typeof body.gmailMessageId === "string" ? body.gmailMessageId.trim() : "";
        const gmailThreadId = typeof body.gmailThreadId === "string" ? body.gmailThreadId.trim() : gmailMessageId;
        if (!gmailMessageId) {
          return new Response(
            JSON.stringify({ success: false, error: "gmailMessageId is required to reconcile delivery" }),
            { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }
        const { data: updatedRow, error: recErr } = await supabase
          .from("crm_email_activities")
          .update({
            email_type: "sent",
            gmail_message_id: gmailMessageId,
            gmail_thread_id: gmailThreadId || gmailMessageId,
          })
          .eq("send_attempt_id", targetAttemptId)
          .is("gmail_message_id", null)
          .select("id, gmail_message_id, gmail_thread_id")
          .maybeSingle();

        if (recErr) {
          return new Response(
            JSON.stringify({ success: false, error: recErr.message }),
            { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            success: true,
            reconciled: true,
            activityId: updatedRow?.id || null,
            messageId: updatedRow?.gmail_message_id || gmailMessageId,
            threadId: updatedRow?.gmail_thread_id || gmailThreadId || gmailMessageId,
          }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      // action === "confirm_not_delivered": release ONLY unconfirmed (gmail_message_id IS NULL) claims
      const { error: delErr } = await supabase
        .from("crm_email_activities")
        .delete()
        .eq("send_attempt_id", targetAttemptId)
        .is("gmail_message_id", null);

      if (delErr) {
        return new Response(
          JSON.stringify({ success: false, error: delErr.message }),
          { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({ success: true, released: true, sendAttemptId: targetAttemptId }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    if (!checkConnectionOnly && (!toEmails || !subject || !emailBody)) {
      return new Response(
        JSON.stringify({ success: false, error: "Missing required fields (toEmails, subject, body)" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // ── 2b. Workflow / role gating ───────────────────────────────────────
    const APPROVED_WORKFLOWS: Record<string, { roles: string[]; fallback: boolean }> = {
      pricing_sourcing : { roles: ["admin", "manager", "sales"], fallback: false },
      pricing_reminder : { roles: ["admin", "manager", "sales"], fallback: false },
      india_pricing    : { roles: ["admin", "manager", "sales"], fallback: false },
      supplier_pricing : { roles: ["admin", "manager", "sales"], fallback: false },
      sourcing_inquiry : { roles: ["admin", "manager", "sales"], fallback: false },
      po_supplier_email: { roles: ["admin", "manager", "sales"], fallback: false },
      customer_quote   : { roles: ["admin", "manager", "sales"], fallback: false },
      price_quotation  : { roles: ["admin", "manager", "sales"], fallback: false },
      crm_bulk_email   : { roles: ["admin", "manager", "sales"], fallback: false },
      stock_update     : { roles: ["admin", "manager", "sales"], fallback: false },
      delivery_log     : { roles: ["admin", "manager", "sales"], fallback: false },
      crm_sourcing     : { roles: ["admin", "manager", "sales"], fallback: false },
      crm_inquiry_reply: { roles: ["admin", "manager", "sales"], fallback: false },
      crm_general      : { roles: ["admin", "manager", "sales"], fallback: false },
    };

    if (workflowType !== undefined && workflowType !== null) {
      if (typeof workflowType !== "string" || !APPROVED_WORKFLOWS[workflowType]) {
        return new Response(
          JSON.stringify({
            success: false,
            error: `Unknown workflowType: ${workflowType}`,
            code: "UNKNOWN_WORKFLOW_TYPE",
          }),
          { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
    }

    // ── 3. Resolve sender connection by MODULE / PURPOSE ─────────────────
    // MODULE PURPOSE → FIXED EMAIL ACCOUNT:
    // CRM → sales@avira.co.id
    // Kunal Pricing → kunal@avira.co.id
    // NEVER derive the CRM sender from the currently logged-in user's email/account.
    let senderMode: "connected_gmail" | "fallback" = "connected_gmail";
    let connection: GmailConnection | null = null;

    const CRM_SALES_EMAIL = "sales@avira.co.id";
    const CRM_SALES_LEGACY_EMAIL = "sales@sapharmajaya.co.id";
    const CRM_SALES_AVIRA_EMAIL = "sales@avira.co.id";
    const KUNAL_PRICING_EMAIL = "kunal@avira.co.id";

    const CRM_WORKFLOWS = [
      "crm_bulk_email",
      "customer_quote",
      "price_quotation",
      "stock_update",
      "delivery_log",
      "crm_sourcing",
      "crm_inquiry_reply",
      "crm_general",
    ];
    const PRICING_WORKFLOWS = [
      "pricing_sourcing",
      "pricing_reminder",
      "india_pricing",
      "supplier_pricing",
      "sourcing_inquiry",
      "po_supplier_email",
    ];

    const requestedSender = (typeof requiredSenderEmail === "string" && requiredSenderEmail.trim())
      ? requiredSenderEmail.toLowerCase().trim()
      : (typeof body.senderEmail === "string" && body.senderEmail.trim())
      ? body.senderEmail.toLowerCase().trim()
      : "";

    // Determine target mailbox based on module / workflow purpose:
    let targetEmail: string;

    if (requestedSender === CRM_SALES_EMAIL || requestedSender === CRM_SALES_LEGACY_EMAIL) {
      targetEmail = CRM_SALES_EMAIL;
    } else if (requestedSender === KUNAL_PRICING_EMAIL) {
      targetEmail = KUNAL_PRICING_EMAIL;
    } else if (CRM_WORKFLOWS.includes(workflowType) || module === "crm") {
      targetEmail = CRM_SALES_EMAIL;
    } else if (PRICING_WORKFLOWS.includes(workflowType) || module === "pricing") {
      targetEmail = KUNAL_PRICING_EMAIL;
    } else if (requestedSender) {
      return new Response(
        JSON.stringify({
          success: false,
          error: `Invalid sender email: ${requestedSender}. Sender must be either ${CRM_SALES_EMAIL} or ${KUNAL_PRICING_EMAIL}.`,
          code: "STRICT_ACCOUNT_ROLE_VIOLATION",
        }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    } else {
      // Default to CRM Sales Email
      targetEmail = CRM_SALES_EMAIL;
    }

    // Strict validation: enforce that CRM cannot send from Kunal Pricing and vice versa
    if (requestedSender) {
      if (CRM_WORKFLOWS.includes(workflowType) && requestedSender === KUNAL_PRICING_EMAIL) {
        return new Response(
          JSON.stringify({
            success: false,
            error: `CRM / Bulk Email workflow cannot send from Kunal Pricing account (${KUNAL_PRICING_EMAIL}). Must send from ${CRM_SALES_EMAIL}.`,
            code: "STRICT_ACCOUNT_ROLE_VIOLATION",
          }),
          { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
      if (PRICING_WORKFLOWS.includes(workflowType) && (requestedSender === CRM_SALES_EMAIL || requestedSender === CRM_SALES_LEGACY_EMAIL)) {
        return new Response(
          JSON.stringify({
            success: false,
            error: `Pricing workflow cannot send from CRM/Sales account (${CRM_SALES_EMAIL}). Must send from ${KUNAL_PRICING_EMAIL}.`,
            code: "STRICT_ACCOUNT_ROLE_VIOLATION",
          }),
          { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
    }

    // Query connected Gmail account for targetEmail (or its alias if targetEmail is not yet connected)
    let { data: connRow } = await supabase
      .from("gmail_connections")
      .select("id, email_address")
      .ilike("email_address", targetEmail)
      .eq("is_connected", true)
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!connRow?.id) {
      return new Response(
        JSON.stringify({
          success: false,
          error: `Mailbox (${targetEmail}) is not connected. Please connect it in Gmail Settings.`,
          code: "NO_CONNECTION",
        }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const fetched = await getGmailConnectionSecret(supabase, { connectionId: connRow.id });
    if (!fetched) {
      return new Response(
        JSON.stringify({
          success: false,
          error: `Credentials for mailbox (${targetEmail}) could not be retrieved. Please reconnect in Gmail Settings.`,
          code: "NO_CONNECTION",
        }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }
    connection = fetched as GmailConnection;

    if (checkConnectionOnly) {
      try {
        await getValidAccessToken(supabase, connection, {});
        return new Response(
          JSON.stringify({
            success: true,
            connected: true,
            email: connection.email_address,
          }),
          { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      } catch (refreshErr: any) {
        return new Response(
          JSON.stringify({
            success: false,
            connected: false,
            email: connection.email_address,
            error: refreshErr?.message || "Token refresh failed",
            code: "TOKEN_REAUTH_REQUIRED",
            reauthRequired: true,
          }),
          { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
    }

    // Strict account role check on resolved connection
    const senderEmail = (connection.email_address || "").toLowerCase().trim();
    if (CRM_WORKFLOWS.includes(workflowType)) {
      if (senderEmail === KUNAL_PRICING_EMAIL) {
        return new Response(
          JSON.stringify({
            success: false,
            error: `CRM / Bulk Email workflow cannot send from Kunal Pricing account (${KUNAL_PRICING_EMAIL}). Must send from ${CRM_SALES_EMAIL}.`,
            code: "STRICT_ACCOUNT_ROLE_VIOLATION",
          }),
          { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
    } else if (PRICING_WORKFLOWS.includes(workflowType)) {
      if (senderEmail === CRM_SALES_EMAIL) {
        return new Response(
          JSON.stringify({
            success: false,
            error: `Pricing workflow cannot send from CRM/Sales account (${CRM_SALES_EMAIL}). Must send from ${KUNAL_PRICING_EMAIL}.`,
            code: "STRICT_ACCOUNT_ROLE_VIOLATION",
          }),
          { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
    }

    // ── 3b. Atomic pre-dispatch claim via sendAttemptId ────────────────────
    // Inserting a claim row BEFORE calling Gmail guarantees that:
    //  1. Two concurrent requests with the same sendAttemptId hit the UNIQUE
    //     index (23505) and cannot both dispatch to Gmail.
    //  2. If Gmail accepts the email and the function times out before saving
    //     gmail_message_id, a retry sees the existing claim row and returns
    //     409 instead of blindly sending a duplicate email.
    //  3. Intentional resends always carry a fresh sendAttemptId and succeed.
    const cleanAttemptId = typeof sendAttemptId === "string" ? sendAttemptId.trim() : "";
    let claimedActivityId: string | null = null;
    let sendAttemptColumnAvailable = true;

    if (cleanAttemptId && !checkConnectionOnly) {
      const claimPayload = {
        inquiry_id: inquiryId || null,
        email_type: "draft",
        from_email: connection.email_address,
        to_email: Array.isArray(toEmails) ? toEmails : [toEmails],
        cc_email: Array.isArray(cc) ? cc : [],
        bcc_email: Array.isArray(bcc) ? bcc : [],
        subject,
        body: emailBody,
        sent_date: new Date().toISOString(),
        created_by: authUserId || null,
        gmail_message_id: null,
        gmail_thread_id: null,
        send_attempt_id: cleanAttemptId,
      };

      const { data: claimRow, error: claimErr } = await supabase
        .from("crm_email_activities")
        .insert(claimPayload)
        .select("id")
        .maybeSingle();

      if (claimErr) {
        if (String(claimErr.message || "").includes("send_attempt_id")) {
          // Schema migration not yet applied in this environment
          sendAttemptColumnAvailable = false;
        } else if (claimErr.code === "23505" || String(claimErr.message || "").toLowerCase().includes("duplicate")) {
          // Another request already claimed this sendAttemptId. Poll briefly in case it is finishing Gmail dispatch.
          for (let attempt = 0; attempt < 3; attempt++) {
            const { data: existingRow } = await supabase
              .from("crm_email_activities")
              .select("id, gmail_message_id, gmail_thread_id")
              .eq("send_attempt_id", cleanAttemptId)
              .limit(1)
              .maybeSingle();

            if (existingRow?.gmail_message_id) {
              return new Response(
                JSON.stringify({
                  success: true,
                  messageId: existingRow.gmail_message_id,
                  threadId: existingRow.gmail_thread_id || existingRow.gmail_message_id,
                  activityId: existingRow.id,
                  senderMode,
                  senderEmail: connection.email_address,
                  deduplicated: true,
                  sendAttemptId: cleanAttemptId,
                }),
                { headers: { ...corsHeaders, "Content-Type": "application/json" } }
              );
            }
            if (attempt < 2) {
              await new Promise((r) => setTimeout(r, 1000));
            }
          }

          return new Response(
            JSON.stringify({
              success: false,
              code: "SEND_ATTEMPT_IN_PROGRESS_OR_UNCERTAIN",
              error: "This send attempt is already in progress or its previous Gmail status could not be confirmed. Check Sent Mail before sending again.",
              sendAttemptId: cleanAttemptId,
            }),
            { status: 409, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        } else {
          throw new Error(`Failed to claim send attempt: ${claimErr.message}`);
        }
      } else {
        claimedActivityId = claimRow?.id || null;
      }
    }

    const releaseUnpostedClaim = async () => {
      if (!claimedActivityId) return;
      await supabase
        .from("crm_email_activities")
        .delete()
        .eq("id", claimedActivityId)
        .is("gmail_message_id", null);
    };

    // ── 4. Build & send via Gmail API ─────────────────────────────────────
    // Token refresh credentials come from the Edge Function environment only.
    let accessToken: string;
    try {
      accessToken = await getValidAccessToken(supabase, connection, {});
    } catch (tokenErr) {
      await releaseUnpostedClaim();
      throw tokenErr;
    }

    const rawToEmails = parseEmailRecipients(toEmails);
    const rawCcRecipients = parseEmailRecipients(cc);
    const rawBccRecipients = parseEmailRecipients(bcc);
    const seenRecipients = new Set<string>();
    const dedupeRecipientGroup = (items: string[]): string[] => {
      const out: string[] = [];
      for (const item of items) {
        const trimmed = item.trim();
        if (!trimmed) continue;
        const lower = trimmed.toLowerCase();
        if (seenRecipients.has(lower)) continue;
        seenRecipients.add(lower);
        out.push(trimmed);
      }
      return out;
    };
    const recipientEmails = dedupeRecipientGroup(rawToEmails);
    const ccRecipients = dedupeRecipientGroup(rawCcRecipients);
    const bccRecipients = dedupeRecipientGroup(rawBccRecipients);
    const finalRecipientList = [...recipientEmails, ...ccRecipients, ...bccRecipients];
    const toField = recipientEmails.join(", ");

    if (recipientEmails.length === 0) {
      await releaseUnpostedClaim();
      return new Response(
        JSON.stringify({ success: false, error: "At least one TO recipient is required" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const htmlContent = isHtml
      ? emailBody
      : `<html><body><pre style="font-family:sans-serif;white-space:pre-wrap">${emailBody}</pre></body></html>`;

    console.log("[quotation-email-debug] Actual HTML sent to Gmail API", {
      workflowType,
      subject,
      toField,
      isHtml,
      containsTableTags: inspectEmailHtml(htmlContent),
      html: htmlContent,
    });

    const directAttachments: Attachment[] = Array.isArray(attachments) ? attachments : [];
    const urlAttachments: AttachmentUrlPayload[] = Array.isArray(attachmentUrls)
      ? attachmentUrls.flatMap((att: any) => {
          if (typeof att === "string" && att.trim()) return [{ url: att.trim() }];
          if (att && typeof att.url === "string") return [att as AttachmentUrlPayload];
          return [];
        })
      : [];

    console.log("[quotation-delivery-debug] Edge Function payload received", {
      workflowType,
      subject,
      rawCcInput: cc,
      parsedCcRecipients: ccRecipients,
      rawBccInput: bcc,
      parsedBccRecipients: bccRecipients,
      parsedToRecipients: recipientEmails,
      finalGmailRecipientList: finalRecipientList,
      directAttachmentCount: directAttachments.length,
      attachmentPayload: urlAttachments.map(att => ({
        filename: att.filename || null,
        source: att.source || null,
        documentId: att.documentId || null,
        storagePath: att.storagePath || null,
        hasSignedUrl: Boolean(att.url),
      })),
    });

    const downloadedAttachments: Attachment[] = [];
    try {
      for (const attachmentPayload of urlAttachments) {
        downloadedAttachments.push(await downloadAttachment(attachmentPayload));
      }
    } catch (attErr) {
      await releaseUnpostedClaim();
      throw attErr;
    }

    const fileAttachments = [...directAttachments, ...downloadedAttachments];

    console.log("[quotation-delivery-debug] Attachment download summary", {
      signedUrlCount: urlAttachments.length,
      downloadedFileCount: downloadedAttachments.length,
      directAttachmentCount: directAttachments.length,
      mimeAttachmentCount: fileAttachments.length,
      filenames: fileAttachments.map(att => att.filename),
    });

    const { data: senderIdentityRows } = await supabase
      .from("sourcing_email_recipients")
      .select("route, sender_display_name")
      .in("route", ["sender_sales", "sender_kunal"]);
    const resolvedFromName = resolveMailboxDisplayName(
      connection.email_address,
      buildSenderDisplayNameMapFromRows(senderIdentityRows)
    );

    const safeInReplyTo = sanitizeRfcMessageIdHeader(typeof inReplyTo === "string" ? inReplyTo : undefined);
    const safeReferences = sanitizeRfcReferencesHeader(typeof references === "string" ? references : undefined);
    const mimeEmail = buildEmailMime({
      fromEmail: connection.email_address,
      fromName: resolvedFromName,
      toEmail: toField,
      cc: ccRecipients,
      bcc: bccRecipients,
      replyTo: typeof replyTo === "string" ? replyTo : undefined,
      inReplyTo: safeInReplyTo,
      references: safeReferences,
      subject,
      htmlBody: htmlContent,
      attachments: fileAttachments,
    });
    const encodedEmail = encodeBase64Url(mimeEmail);

    console.log("[quotation-delivery-debug] Gmail MIME payload summary", {
      finalGmailRecipientList: finalRecipientList,
      attachmentFilenames: fileAttachments.map(att => att.filename),
      encodedPayloadBytes: encodedEmail.length,
      threadId: threadId || null,
      ...summarizeMime(mimeEmail),
    });

    const sendPayload: Record<string, any> = { raw: encodedEmail };
    if (threadId) {
      sendPayload.threadId = threadId;
    }

    let sendResponse: Response;
    try {
      sendResponse = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(sendPayload),
      });
    } catch (networkErr) {
      // Network failure / fetch timeout / connection reset: retain the claim and return 409
      console.error("[send-bulk-email] Gmail fetch uncertain failure (retaining claim):", networkErr);
      return new Response(
        JSON.stringify({
          success: false,
          code: "SEND_ATTEMPT_IN_PROGRESS_OR_UNCERTAIN",
          error: "Gmail request timed out or connection was interrupted. Delivery status is uncertain; inspect Sent Mail before retrying.",
          sendAttemptId: cleanAttemptId || null,
        }),
        { status: 409, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    if (!sendResponse.ok) {
      const errorData = await sendResponse.text().catch(() => "");
      console.error(`Gmail API error (${sendResponse.status}):`, errorData);

      // Definite Gmail 4xx rejection: message was rejected before delivery; release claim for retry.
      if (sendResponse.status >= 400 && sendResponse.status < 500) {
        await releaseUnpostedClaim();
        throw new Error(`Gmail API error (${sendResponse.status}): ${errorData}`);
      }

      // Gmail 5xx or any non-4xx ambiguous outcome: retain claim and return 409.
      return new Response(
        JSON.stringify({
          success: false,
          code: "SEND_ATTEMPT_IN_PROGRESS_OR_UNCERTAIN",
          error: `Gmail returned status ${sendResponse.status}. Delivery status is uncertain; inspect Sent Mail before retrying.`,
          sendAttemptId: cleanAttemptId || null,
        }),
        { status: 409, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    let result: any;
    try {
      result = await sendResponse.json();
    } catch (parseErr) {
      console.error("[send-bulk-email] Gmail response parse failed after 2xx (retaining claim):", parseErr);
      return new Response(
        JSON.stringify({
          success: false,
          code: "SEND_ATTEMPT_IN_PROGRESS_OR_UNCERTAIN",
          error: "Gmail response was interrupted. Delivery status is uncertain; inspect Sent Mail before retrying.",
          sendAttemptId: cleanAttemptId || null,
        }),
        { status: 409, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // Persist gmail_message_id onto the claimed row immediately after Gmail accepts
    let activityId: string | null = claimedActivityId;
    const sentDate = new Date().toISOString();
    const attUrls = fileAttachments.map((a: any) => a.storagePath || a.filename).filter(Boolean);
    if (claimedActivityId) {
      try {
        await supabase
          .from("crm_email_activities")
          .update({
            email_type: "sent",
            gmail_message_id: result.id,
            gmail_thread_id: result.threadId || result.id,
            attachment_urls: attUrls.length > 0 ? attUrls : null,
            sent_date: sentDate,
          })
          .eq("id", claimedActivityId);
      } catch (updErr) {
        console.error("[send-bulk-email] Failed to update claimed activity row:", updErr);
      }
    }

    // Canonical outbound mirror hook (additive secondary path; errors do not fail Gmail send)
    let mirrorSucceeded = false;
    let mirrorRes: any = null;
    try {
      mirrorRes = await mirrorOutboundEmail(supabase, {
        messageId: result.id,
        threadId: result.threadId || result.id,
        fromEmail: connection.email_address,
        toEmails: Array.isArray(toEmails) ? toEmails : [toEmails],
        ccEmails: Array.isArray(cc) ? cc : [],
        bccEmails: Array.isArray(bcc) ? bcc : [],
        subject,
        bodyText: isHtml ? null : emailBody,
        bodyHtml: isHtml ? emailBody : null,
        sentAt: new Date().toISOString(),
        actorId: authUserId || null,
        inquiryId: inquiryId || null,
        additionalInquiryIds: additionalInquiryIds || null,
      });
      mirrorSucceeded = !!mirrorRes?.success;
    } catch (mirrorErr) {
      console.error("[Canonical Ingestion] Outbound mirror failed:", mirrorErr);
    }

    if (!activityId) {
      try {
        const baseActivityPayload = {
          inquiry_id: inquiryId || null,
          email_type: "sent",
          from_email: connection.email_address,
          to_email: Array.isArray(toEmails) ? toEmails : [toEmails],
          cc_email: Array.isArray(cc) ? cc : [],
          bcc_email: Array.isArray(bcc) ? bcc : [],
          subject,
          body: emailBody,
          attachment_urls: attUrls.length > 0 ? attUrls : null,
          sent_date: sentDate,
          created_by: authUserId || null,
          gmail_message_id: result.id,
          gmail_thread_id: result.threadId || result.id,
        };

        let { data: actRow, error: actInsertErr } = await supabase
          .from("crm_email_activities")
          .insert(cleanAttemptId && sendAttemptColumnAvailable ? { ...baseActivityPayload, send_attempt_id: cleanAttemptId } : baseActivityPayload)
          .select("id")
          .maybeSingle();

        if (actInsertErr && cleanAttemptId && String(actInsertErr.message || "").includes("send_attempt_id")) {
          const retryRes = await supabase
            .from("crm_email_activities")
            .insert(baseActivityPayload)
            .select("id")
            .maybeSingle();
          actRow = retryRes.data;
        }

        activityId = actRow?.id || null;
        if (!activityId) {
          // Look up by gmail_message_id if trigger suppressed duplicate
          const { data: existingAct } = await supabase
            .from("crm_email_activities")
            .select("id")
            .eq("gmail_message_id", result.id)
            .limit(1)
            .maybeSingle();
          activityId = existingAct?.id || null;
        }
      } catch (actErr) {
        console.error("[send-bulk-email] crm_email_activities logging error:", actErr);
      }
    }

    // Persist durable server-side delivery outbox record BEFORE returning success to the frontend
    let outboxId: string | null = null;
    const normalizedTo = recipientEmails;
    const normalizedCc = ccRecipients;
    const normalizedBcc = bccRecipients;
    const outboxSendAttemptId = cleanAttemptId || `gmail-${result.id}`;
    const outboxMode = typeof rawMode === "string" && rawMode.trim() ? rawMode.trim() : "price";
    const outboxQuotedIds = dedupeUuidList(Array.isArray(rawQuotedInquiryIds) ? rawQuotedInquiryIds : []);
    const outboxPendingIds = dedupeUuidList(Array.isArray(rawPendingInquiryIds) ? rawPendingInquiryIds : []);
    const outboxInquiryIds = dedupeUuidList([
      inquiryId,
      ...(Array.isArray(additionalInquiryIds) ? additionalInquiryIds : []),
      ...outboxQuotedIds,
      ...outboxPendingIds,
    ]);
    const isCustomerDirected = await resolveCustomerDirectedDelivery(
      supabase,
      outboxMode,
      outboxInquiryIds,
      normalizedTo
    );

    let outboxErrorMsg: string | null = null;
    try {
      const { data: outboxRow, error: outboxErr } = await supabase
        .from("crm_email_delivery_outbox")
        .upsert(
          {
            send_attempt_id: outboxSendAttemptId,
            gmail_message_id: result.id || null,
            gmail_thread_id: result.threadId || result.id || null,
            sender_mailbox: connection.email_address,
            to_emails: normalizedTo,
            cc_emails: normalizedCc,
            bcc_emails: normalizedBcc,
            subject: subject || "",
            body: emailBody || null,
            mode: outboxMode,
            is_customer_directed: isCustomerDirected,
            inquiry_ids: outboxInquiryIds,
            quoted_inquiry_ids: outboxQuotedIds,
            pending_inquiry_ids: outboxPendingIds,
            attachment_paths: attUrls,
            delivered_at: sentDate,
            crm_logging_status: "pending",
            created_by: authUserId || null,
          },
          { onConflict: "send_attempt_id" }
        )
        .select("id")
        .maybeSingle();

      if (outboxErr) {
        outboxErrorMsg = outboxErr.message || "Outbox upsert error";
        console.error("[send-bulk-email] Failed to persist crm_email_delivery_outbox:", outboxErr);
      } else {
        outboxId = outboxRow?.id || null;
        if (!outboxId) {
          outboxErrorMsg = "Outbox upsert returned no record id";
        }
      }
    } catch (outboxEx) {
      outboxErrorMsg = outboxEx instanceof Error ? outboxEx.message : String(outboxEx);
      console.error("[send-bulk-email] Unexpected error persisting crm_email_delivery_outbox:", outboxEx);
    }

    if (outboxId) {
      const bgProcessPromise = supabase
        .rpc("process_crm_email_delivery_outbox", { p_outbox_id: outboxId })
        .then(({ error: rpcErr }: { error: any }) => {
          if (rpcErr) {
            console.error("[send-bulk-email] Background process_crm_email_delivery_outbox error:", rpcErr);
          }
        })
        .catch((err: unknown) => {
          console.error("[send-bulk-email] Background process_crm_email_delivery_outbox exception:", err);
        });
      const edgeRuntime = (globalThis as unknown as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } }).EdgeRuntime;
      if (edgeRuntime?.waitUntil) {
        edgeRuntime.waitUntil(bgProcessPromise);
      }
    }

    return new Response(
      JSON.stringify({
        success: true,
        outboxId,
        outboxPersisted: Boolean(outboxId),
        deliveredButSyncPending: !outboxId,
        outboxError: outboxErrorMsg,
        sendAttemptId: outboxSendAttemptId,
        isCustomerDirected,
        messageId: result.id || null,
        threadId: result.threadId || null,
        conversationId: mirrorRes?.conversationId || null,
        activityId,
        senderMode,
        senderEmail: connection.email_address,
        actualRecipientsSent: finalRecipientList,
        gmailMimeAttachmentCount: fileAttachments.length,
        attachmentFilenames: fileAttachments.map(att => att.filename),
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (error: any) {
    console.error("Error sending email:", error);
    const isRefreshError = error?.code === "TOKEN_REFRESH_FAILED"
      || String(error?.message || "").includes("Failed to refresh access token");

    return new Response(
      JSON.stringify({
        success: false,
        error: error.message || "Failed to send email",
        code: isRefreshError ? "TOKEN_REAUTH_REQUIRED" : "SEND_FAILED",
        reauthRequired: isRefreshError,
      }),
      {
        status: isRefreshError ? 401 : 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }
    );
  }
});
