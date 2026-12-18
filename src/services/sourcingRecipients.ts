import { supabase } from '../lib/supabase';

/**
 * Sourcing & CRM email recipients are managed in sourcing_email_recipients.
 */

export type SourcingRoute = 'india' | 'china' | 'local';
export type EmailRecipientRoute = SourcingRoute | 'customer' | 'purchase_order';

export interface RouteRecipients {
  route: EmailRecipientRoute;
  to: string[];
  cc: string[];
  bcc: string[];
}

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isValidEmail(value: string): boolean {
  return EMAIL_RE.test(value.trim());
}

export function normalizeUniqueEmails(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const email = (raw || '').trim();
    if (!isValidEmail(email)) continue;
    const lower = email.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(email);
  }
  return out;
}

export function recipientConfigurationError(route: EmailRecipientRoute): string {
  const routeLabel = route.charAt(0).toUpperCase() + route.slice(1);
  return `${routeLabel} email recipients are not configured. Ask an admin or manager to configure them in Settings > CRM.`;
}

export const DEFAULT_INDIA_TO = [
  'sonal@shubham.co.in',
  'jayesh.shirke@shubham.co.in',
  'aanvi@anzen.co.in',
  'devansh@shubham.co.in',
];

export const DEFAULT_INDIA_BCC = ['sales@avira.co.id'];

function emptyRecipients(route: EmailRecipientRoute): RouteRecipients {
  if (route === 'india') {
    return { route: 'india', to: [...DEFAULT_INDIA_TO], cc: [], bcc: [...DEFAULT_INDIA_BCC] };
  }
  return { route, to: [], cc: [], bcc: [] };
}

export async function loadAllRouteRecipients(): Promise<Record<EmailRecipientRoute, RouteRecipients>> {
  const blank: Record<EmailRecipientRoute, RouteRecipients> = {
    india: emptyRecipients('india'),
    china: emptyRecipients('china'),
    local: emptyRecipients('local'),
    customer: emptyRecipients('customer'),
    purchase_order: emptyRecipients('purchase_order'),
  };
  try {
    const { data, error } = await supabase
      .from('sourcing_email_recipients')
      .select('route,to_emails,cc_emails,bcc_emails');
    if (error || !data) return blank;
    for (const r of data as Array<{
      route: EmailRecipientRoute;
      to_emails: string[] | null;
      cc_emails: string[] | null;
      bcc_emails: string[] | null;
    }>) {
      if (
        r.route === 'india' ||
        r.route === 'china' ||
        r.route === 'local' ||
        r.route === 'customer' ||
        r.route === 'purchase_order'
      ) {
        blank[r.route] = {
          route: r.route,
          to: normalizeUniqueEmails(r.to_emails || []),
          cc: normalizeUniqueEmails(r.cc_emails || []),
          bcc: normalizeUniqueEmails(r.bcc_emails || []),
        };
      }
    }
    return blank;
  } catch {
    return blank;
  }
}

export async function loadCustomerDefaultCc(): Promise<string[]> {
  try {
    const { data, error } = await supabase
      .from('sourcing_email_recipients')
      .select('cc_emails')
      .eq('route', 'customer')
      .maybeSingle();
    if (error || !data) return [];
    return normalizeUniqueEmails((data as { cc_emails?: string[] | null }).cc_emails || []);
  } catch {
    return [];
  }
}

export async function saveRouteRecipients(
  rec: RouteRecipients,
  actorId: string | null = null
): Promise<{ ok: boolean; error?: string }> {
  try {
    const { error } = await supabase
      .from('sourcing_email_recipients')
      .upsert(
        {
          route: rec.route,
          to_emails: normalizeUniqueEmails(rec.to),
          cc_emails: normalizeUniqueEmails(rec.cc),
          bcc_emails: normalizeUniqueEmails(rec.bcc),
          updated_by: actorId,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'route' }
      );
    if (error) return { ok: false, error: error.message };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Save failed' };
  }
}

export interface SenderDisplayNames {
  sales: string;
  kunal: string;
}

export const DEFAULT_SENDER_DISPLAY_NAMES: SenderDisplayNames = {
  sales: 'SAPJ Sales Team',
  kunal: 'Kunal Lunkad',
};

export function normalizeSenderDisplayName(
  value: string | null | undefined,
  fallback: string
): string {
  const cleaned = String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned || fallback;
}

export async function loadSenderDisplayNames(): Promise<SenderDisplayNames> {
  const defaults = { ...DEFAULT_SENDER_DISPLAY_NAMES };
  try {
    const { data, error } = await supabase
      .from('sourcing_email_recipients')
      .select('route, sender_display_name')
      .in('route', ['sender_sales', 'sender_kunal']);
    if (error || !data) return defaults;
    for (const row of data as Array<{ route: string; sender_display_name: string | null }>) {
      if (row.route === 'sender_sales') {
        defaults.sales = normalizeSenderDisplayName(
          row.sender_display_name,
          DEFAULT_SENDER_DISPLAY_NAMES.sales
        );
      } else if (row.route === 'sender_kunal') {
        defaults.kunal = normalizeSenderDisplayName(
          row.sender_display_name,
          DEFAULT_SENDER_DISPLAY_NAMES.kunal
        );
      }
    }
    return defaults;
  } catch {
    return defaults;
  }
}

export async function saveSenderDisplayNames(
  names: SenderDisplayNames,
  actorId: string | null = null
): Promise<{ ok: boolean; error?: string }> {
  try {
    const now = new Date().toISOString();
    const rows = [
      {
        route: 'sender_sales',
        to_emails: [],
        cc_emails: [],
        bcc_emails: [],
        sender_display_name: normalizeSenderDisplayName(
          names.sales,
          DEFAULT_SENDER_DISPLAY_NAMES.sales
        ),
        updated_by: actorId,
        updated_at: now,
      },
      {
        route: 'sender_kunal',
        to_emails: [],
        cc_emails: [],
        bcc_emails: [],
        sender_display_name: normalizeSenderDisplayName(
          names.kunal,
          DEFAULT_SENDER_DISPLAY_NAMES.kunal
        ),
        updated_by: actorId,
        updated_at: now,
      },
    ];
    const { error } = await supabase
      .from('sourcing_email_recipients')
      .upsert(rows, { onConflict: 'route' });
    if (error) return { ok: false, error: error.message };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Save failed' };
  }
}

export interface SavedEmailContact {
  id: string;
  name: string;
  email: string;
}

let savedContactsCache: SavedEmailContact[] | null = null;

export function invalidateSavedEmailContactsCache(): void {
  savedContactsCache = null;
}

export function normalizeSavedEmailContacts(
  raw: unknown
): SavedEmailContact[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: SavedEmailContact[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i] as Record<string, unknown> | null | undefined;
    if (!item || typeof item !== 'object') continue;
    const email = String(item.email ?? '').trim();
    if (!isValidEmail(email)) continue;
    const lower = email.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    const name = String(item.name ?? '').replace(/[\r\n\t]+/g, ' ').trim() || email;
    const id = String(item.id ?? '').trim() || `saved-${lower}`;
    out.push({ id, name, email });
  }
  return out;
}

export async function loadSavedEmailContacts(forceRefresh = false): Promise<SavedEmailContact[]> {
  if (!forceRefresh && savedContactsCache !== null) {
    return savedContactsCache;
  }
  try {
    const { data, error } = await supabase
      .from('sourcing_email_recipients')
      .select('saved_contacts')
      .eq('route', 'saved_contacts')
      .maybeSingle();
    if (error || !data) {
      savedContactsCache = [];
      return [];
    }
    const parsed = normalizeSavedEmailContacts(
      (data as { saved_contacts?: unknown }).saved_contacts
    );
    savedContactsCache = parsed;
    return parsed;
  } catch {
    return [];
  }
}

export async function saveSavedEmailContacts(
  contacts: SavedEmailContact[],
  actorId: string | null = null
): Promise<{ ok: boolean; error?: string }> {
  try {
    const normalized = normalizeSavedEmailContacts(contacts);
    const { error } = await supabase
      .from('sourcing_email_recipients')
      .upsert(
        {
          route: 'saved_contacts',
          to_emails: [],
          cc_emails: [],
          bcc_emails: [],
          saved_contacts: normalized,
          updated_by: actorId,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'route' }
      );
    if (error) return { ok: false, error: error.message };
    savedContactsCache = normalized;
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Save failed' };
  }
}
