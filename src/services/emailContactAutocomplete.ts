import { supabase } from '../lib/supabase';
import { loadSavedEmailContacts } from './sourcingRecipients';
import {
  buildUnifiedEmailSuggestions,
  type CrmContactSearchRow,
  type EmailContactSuggestion,
} from '../utils/emailContactAutocompleteUtils';

export type { EmailContactSuggestion };

/**
 * Queries `crm_contacts` (server-side filtered, capped at 20 rows) and merges
 * with persisted `Saved Email Contacts` to power Gmail-style recipient autocomplete.
 */
export async function searchUnifiedEmailContacts(params: {
  query: string;
  excludeEmails?: string[];
  limit?: number;
}): Promise<EmailContactSuggestion[]> {
  const { query, excludeEmails = [], limit = 15 } = params;
  const trimmed = query.trim();

  const savedContacts = await loadSavedEmailContacts();

  if (trimmed.length < 2) {
    // For 1-char queries, only search in-memory Saved Contacts to avoid noisy DB hits
    if (trimmed.length === 0) return [];
    return buildUnifiedEmailSuggestions({
      query: trimmed,
      crmRows: [],
      savedContacts,
      excludeEmails,
      limit,
    });
  }

  // Escape PostgREST special pattern characters in the search term
  const safeTerm = trimmed.replace(/[%_,()]/g, ' ').trim();
  let crmRows: CrmContactSearchRow[] = [];

  if (safeTerm.length >= 2) {
    const pattern = `%${safeTerm}%`;
    const [crmRes, supRes] = await Promise.all([
      supabase
        .from('crm_contacts')
        .select('id, company_name, contact_person, email')
        .not('email', 'is', null)
        .or(
          `company_name.ilike.${pattern},contact_person.ilike.${pattern},email.ilike.${pattern}`
        )
        .order('company_name', { ascending: true })
        .limit(20),
      supabase
        .from('suppliers')
        .select('id, company_name, contact_person, email')
        .not('email', 'is', null)
        .eq('is_active', true)
        .or(
          `company_name.ilike.${pattern},contact_person.ilike.${pattern},email.ilike.${pattern}`
        )
        .order('company_name', { ascending: true })
        .limit(10),
    ]);

    const combined: CrmContactSearchRow[] = [];
    if (!crmRes.error && Array.isArray(crmRes.data)) {
      combined.push(...(crmRes.data as CrmContactSearchRow[]));
    }
    if (!supRes.error && Array.isArray(supRes.data)) {
      combined.push(...(supRes.data as CrmContactSearchRow[]));
    }
    crmRows = combined;
  }

  return buildUnifiedEmailSuggestions({
    query: trimmed,
    crmRows,
    savedContacts,
    excludeEmails,
    limit,
  });
}
