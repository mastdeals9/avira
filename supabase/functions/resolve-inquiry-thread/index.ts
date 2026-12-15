import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.4";
import { getGmailConnectionSecret, type GmailConnectionSecret } from "../_shared/gmailSecrets.ts";
import {
  CRM_SALES_EMAIL,
  KUNAL_PRICING_EMAIL,
  type GmailMsgMeta,
  buildReferencesChain,
  buildReplySubject,
  isSupportedTargetMailbox,
  normalizeRfcMessageId,
  normalizeTargetMailbox,
  resolveSourcingConversation,
} from "./resolver.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

const ALLOWED_ROLES = new Set(["admin", "manager", "sales", "accounts"]);

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function getAuthUser(req: Request, supabaseUrl: string, anonKey: string) {
  const authHeader = req.headers.get("Authorization") || "";
  const jwt = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!jwt) throw new Error("MISSING_AUTH");

  const userClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: `Bearer ${jwt}` } },
  });
  const { data, error } = await userClient.auth.getUser();
  if (error || !data?.user) throw new Error("INVALID_AUTH");
  return data.user;
}

async function getValidAccessToken(supabase: any, connection: GmailConnectionSecret): Promise<string> {
  const expiry = new Date(connection.access_token_expires_at || 0);
  if (!Number.isNaN(expiry.getTime()) && expiry.getTime() - 5 * 60 * 1000 > Date.now()) {
    return connection.access_token;
  }

  const clientId = Deno.env.get("GOOGLE_CLIENT_ID") || Deno.env.get("GMAIL_CLIENT_ID") || "";
  const clientSecret = Deno.env.get("GOOGLE_CLIENT_SECRET") || Deno.env.get("GMAIL_CLIENT_SECRET") || "";
  if (!clientId || !clientSecret) throw new Error("MISSING_GOOGLE_OAUTH_CONFIG");

  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: connection.refresh_token,
      grant_type: "refresh_token",
    }),
  });

  if (!response.ok) throw new Error("TOKEN_REFRESH_FAILED");
  const data = await response.json();
  const expiresAt = new Date(Date.now() + data.expires_in * 1000).toISOString();

  await supabase
    .from("gmail_connections")
    .update({ access_token: data.access_token, access_token_expires_at: expiresAt })
    .eq("id", connection.id);

  return data.access_token;
}

async function getMailboxConnection(supabase: any, emailAddress: string): Promise<GmailConnectionSecret | null> {
  const normalized = emailAddress.toLowerCase().trim();
  const { data: connRow } = await supabase
    .from("gmail_connections")
    .select("id")
    .ilike("email_address", normalized)
    .eq("is_connected", true)
    .order("updated_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (!connRow?.id) return null;
  const secret = await getGmailConnectionSecret(supabase, { connectionId: connRow.id });
  return secret && secret.is_connected ? secret : null;
}

function getHeader(headers: Array<{ name: string; value: string }> = [], name: string): string {
  return headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || "";
}

function toMsgMeta(msg: any): GmailMsgMeta {
  const headers = msg?.payload?.headers || [];
  const internalDateMs = msg?.internalDate ? Number(msg.internalDate) : null;
  return {
    messageId: msg.id || "",
    threadId: msg.threadId || "",
    subject: getHeader(headers, "subject") || "(No Subject)",
    from: getHeader(headers, "from"),
    to: getHeader(headers, "to"),
    cc: getHeader(headers, "cc"),
    date: internalDateMs ? new Date(internalDateMs).toISOString() : (getHeader(headers, "date") || ""),
    snippet: msg.snippet || "",
    rfcMessageId: normalizeRfcMessageId(getHeader(headers, "message-id")),
    references: getHeader(headers, "references") || undefined,
    inReplyTo: normalizeRfcMessageId(getHeader(headers, "in-reply-to")),
  };
}

async function fetchGmailMessageMeta(accessToken: string, messageId: string): Promise<GmailMsgMeta | null> {
  const url = `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Subject&metadataHeaders=Date&metadataHeaders=Message-ID&metadataHeaders=References&metadataHeaders=In-Reply-To`;
  const resp = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!resp.ok) return null;
  const data = await resp.json();
  return toMsgMeta(data);
}

async function fetchGmailThreadMeta(accessToken: string, threadId: string): Promise<GmailMsgMeta[]> {
  const url = `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(threadId)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Subject&metadataHeaders=Date&metadataHeaders=Message-ID&metadataHeaders=References&metadataHeaders=In-Reply-To`;
  const resp = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!resp.ok) return [];
  const data = await resp.json();
  const msgs = Array.isArray(data?.messages) ? data.messages : [];
  return msgs.map(toMsgMeta);
}

async function findMessageByRfcIdInMailbox(
  accessToken: string,
  rfcMessageId: string
): Promise<GmailMsgMeta | null> {
  const clean = rfcMessageId.replace(/^<+|>+$/g, "").trim();
  if (!clean || !clean.includes("@")) return null;
  const listUrl = new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages");
  listUrl.searchParams.set("maxResults", "3");
  listUrl.searchParams.set("q", `rfc822msgid:${clean}`);
  const resp = await fetch(listUrl, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!resp.ok) return null;
  const listData = await resp.json();
  const firstId = listData?.messages?.[0]?.id;
  if (!firstId) return null;
  return await fetchGmailMessageMeta(accessToken, firstId);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return json({ success: false, code: "METHOD_NOT_ALLOWED" }, 405);
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;

    const user = await getAuthUser(req, supabaseUrl, anonKey);
    const supabase = createClient(supabaseUrl, serviceKey);

    const { data: profile } = await supabase
      .from("user_profiles")
      .select("role, is_active")
      .eq("id", user.id)
      .maybeSingle();

    const userRole = String(profile?.role || "").toLowerCase();
    if (!profile?.is_active || !ALLOWED_ROLES.has(userRole)) {
      return json({ success: false, code: "FORBIDDEN", error: "User is not authorized for CRM inquiry threading." }, 403);
    }

    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const inquiryId = typeof body.inquiryId === "string" ? body.inquiryId.trim() : "";
    if (!inquiryId) {
      return json({ success: false, code: "MISSING_INQUIRY_ID", error: "inquiryId is required." }, 400);
    }

    const conversationScope = body.conversationScope === "customer" ? "customer" : "sourcing";
    const fallbackSubject = typeof body.fallbackSubject === "string" ? body.fallbackSubject : "";
    const targetMailbox = normalizeTargetMailbox(
      typeof body.targetMailbox === "string" ? body.targetMailbox : undefined,
      conversationScope
    );

    if (!isSupportedTargetMailbox(targetMailbox)) {
      return json({
        success: false,
        code: "INVALID_TARGET_MAILBOX",
        error: `Unsupported targetMailbox: ${targetMailbox}`,
      }, 403);
    }

    // Verify inquiry exists in crm_inquiries (prevents probing arbitrary message/thread IDs)
    const { data: inquiryRow } = await supabase
      .from("crm_inquiries")
      .select("id, source_email_id, mail_subject, email_subject")
      .eq("id", inquiryId)
      .maybeSingle();

    if (!inquiryRow) {
      return json({ success: false, code: "INQUIRY_NOT_FOUND", error: "Inquiry not found." }, 404);
    }

    // Validate supplied sourceEmailId ownership against this inquiry
    const suppliedSourceEmailId = typeof body.sourceEmailId === "string" ? body.sourceEmailId.trim() : "";
    let effectiveSourceEmailId: string | null = inquiryRow.source_email_id || null;

    if (suppliedSourceEmailId) {
      if (suppliedSourceEmailId === inquiryRow.source_email_id) {
        effectiveSourceEmailId = suppliedSourceEmailId;
      } else {
        const { data: ownedInbox } = await supabase
          .from("crm_email_inbox")
          .select("id, message_id, converted_to_inquiry")
          .eq("id", suppliedSourceEmailId)
          .maybeSingle();

        let isOwned = ownedInbox?.converted_to_inquiry === inquiryId;
        if (!isOwned && ownedInbox?.message_id) {
          const { data: linkMatch } = await supabase
            .from("email_inquiry_links")
            .select("id")
            .eq("inquiry_id", inquiryId)
            .eq("gmail_message_id", ownedInbox.message_id)
            .limit(1)
            .maybeSingle();
          isOwned = Boolean(linkMatch?.id);
        }
        if (!isOwned) {
          return json({
            success: false,
            code: "SOURCE_EMAIL_MISMATCH",
            error: "Supplied sourceEmailId does not belong to this inquiry.",
          }, 403);
        }
        effectiveSourceEmailId = suppliedSourceEmailId;
      }
    }

    // 1. Resolve Root Original Inquiry Message (from crm_email_inbox or customer_inquiry link)
    let origInboxMsgId: string | null = null;
    let origInboxSubject: string | null = inquiryRow.mail_subject || inquiryRow.email_subject || null;

    if (effectiveSourceEmailId) {
      const { data: srcRow } = await supabase
        .from("crm_email_inbox")
        .select("message_id, thread_id, subject")
        .eq("id", effectiveSourceEmailId)
        .maybeSingle();
      if (srcRow?.message_id) origInboxMsgId = srcRow.message_id;
      if (srcRow?.subject && !origInboxSubject) origInboxSubject = srcRow.subject;
    }

    if (!origInboxMsgId) {
      const { data: custLinks } = await supabase
        .from("email_inquiry_links")
        .select("gmail_message_id")
        .eq("inquiry_id", inquiryId)
        .eq("link_type", "customer_inquiry")
        .order("created_at", { ascending: true })
        .limit(1);
      origInboxMsgId = custLinks?.[0]?.gmail_message_id || null;
    }

    const salesConn = await getMailboxConnection(supabase, CRM_SALES_EMAIL);
    const kunalConn = await getMailboxConnection(supabase, KUNAL_PRICING_EMAIL);

    const salesToken = salesConn ? await getValidAccessToken(supabase, salesConn).catch(() => null) : null;
    const kunalToken = kunalConn ? await getValidAccessToken(supabase, kunalConn).catch(() => null) : null;

    let rootMeta: GmailMsgMeta | null = null;
    if (origInboxMsgId) {
      if (salesToken) {
        rootMeta = await fetchGmailMessageMeta(salesToken, origInboxMsgId);
      }
      if (!rootMeta && kunalToken) {
        rootMeta = await fetchGmailMessageMeta(kunalToken, origInboxMsgId);
      }
    }

    if (conversationScope === "sourcing") {
      const targetToken = targetMailbox === KUNAL_PRICING_EMAIL ? kunalToken : salesToken;
      if (!targetToken) {
        return json({
          success: true,
          found: false,
          reason: "lookup_error",
          error: `Mailbox (${targetMailbox}) is not connected.`,
          mailbox: targetMailbox,
        });
      }

      const [{ data: sourcingLinks }, { data: supplierReviews }, { data: sourcingActs }] = await Promise.all([
        supabase
          .from("email_inquiry_links")
          .select("gmail_message_id, gmail_thread_id, link_type, created_at")
          .eq("inquiry_id", inquiryId)
          .in("link_type", ["india_rfq", "source_reply", "generic"])
          .order("created_at", { ascending: false })
          .limit(20),
        supabase
          .from("kunal_ai_email_reviews")
          .select("gmail_message_id, gmail_thread_id, created_at")
          .eq("matched_inquiry_id", inquiryId)
          .order("created_at", { ascending: false })
          .limit(10),
        supabase
          .from("crm_email_activities")
          .select("gmail_message_id, gmail_thread_id, from_email, sent_date")
          .eq("inquiry_id", inquiryId)
          .ilike("from_email", targetMailbox)
          .order("sent_date", { ascending: false })
          .limit(10),
      ]);

      const distinctThreads = new Map<string, { messageId: string | null; threadId: string }>();
      for (const l of sourcingLinks || []) {
        const t = l.gmail_thread_id || l.gmail_message_id;
        if (t && !distinctThreads.has(t)) {
          distinctThreads.set(t, { messageId: l.gmail_message_id || null, threadId: t });
        }
      }
      for (const r of supplierReviews || []) {
        const t = r.gmail_thread_id || r.gmail_message_id;
        if (t && !distinctThreads.has(t)) {
          distinctThreads.set(t, { messageId: r.gmail_message_id || null, threadId: t });
        }
      }
      for (const a of sourcingActs || []) {
        const t = a.gmail_thread_id || a.gmail_message_id;
        if (t && !distinctThreads.has(t)) {
          distinctThreads.set(t, { messageId: a.gmail_message_id || null, threadId: t });
        }
      }

      const result = await resolveSourcingConversation({
        targetMailbox,
        fallbackSubject,
        rootMeta,
        origInboxSubject,
        candidateSourcingThreads: Array.from(distinctThreads.values()),
        deps: {
          findMessageByRfcId: (rfcId) => findMessageByRfcIdInMailbox(targetToken, rfcId),
          fetchThreadMeta: (tid) => fetchGmailThreadMeta(targetToken, tid),
          fetchMessageMeta: (mid) => fetchGmailMessageMeta(targetToken, mid),
        },
      });

      return json(result);
    }

    // Customer scope fallback if invoked directly (never return found: true without threadId)
    if (rootMeta?.threadId && rootMeta?.rfcMessageId) {
      return json({
        success: true,
        found: true,
        reason: "found",
        mailbox: CRM_SALES_EMAIL,
        threadId: rootMeta.threadId,
        gmailMessageId: rootMeta.messageId,
        inReplyTo: rootMeta.rfcMessageId,
        references: buildReferencesChain(rootMeta.references, rootMeta.rfcMessageId),
        subject: buildReplySubject(rootMeta.subject, fallbackSubject),
        conversationSubject: rootMeta.subject,
        messageCount: 1,
      });
    }

    return json({
      success: true,
      found: false,
      reason: "not_found",
      mailbox: CRM_SALES_EMAIL,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "UNKNOWN_ERROR";
    const status = message === "MISSING_AUTH" || message === "INVALID_AUTH" ? 401 : 500;
    return json({ success: false, code: message, error: message }, status);
  }
});
