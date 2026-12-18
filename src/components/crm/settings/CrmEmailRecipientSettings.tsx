import { useEffect, useState } from 'react';
import { Mail, Save, X, AlertCircle, CheckCircle2, Lock, Plus, Pencil, Trash2, KeyRound, Copy, RefreshCw, ShieldOff } from 'lucide-react';
import { supabase } from '../../../lib/supabase';
import { useAuth } from '../../../contexts/AuthContext';
import {
  DEFAULT_SENDER_DISPLAY_NAMES,
  isValidEmail,
  loadAllRouteRecipients,
  loadSavedEmailContacts,
  loadSenderDisplayNames,
  normalizeSenderDisplayName,
  saveRouteRecipients,
  saveSavedEmailContacts,
  saveSenderDisplayNames,
  type RouteRecipients,
  type SavedEmailContact,
  type SenderDisplayNames,
} from '../../../services/sourcingRecipients';

interface EmailChipInputProps {
  id: string;
  label: string;
  emails: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  placeholder?: string;
}

function EmailChipInput({
  id,
  label,
  emails,
  onChange,
  disabled = false,
  placeholder,
  inlineLabel = false,
}: EmailChipInputProps & { inlineLabel?: boolean }) {
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);

  const commitTokens = (raw: string) => {
    const tokens = raw
      .split(/[,;\s\n]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    if (tokens.length === 0) return;

    const invalid: string[] = [];
    const next = [...emails];
    const seen = new Set(emails.map((e) => e.toLowerCase()));

    for (const token of tokens) {
      if (!isValidEmail(token)) {
        invalid.push(token);
        continue;
      }
      const lower = token.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        next.push(token);
      }
    }

    if (next.length !== emails.length) {
      onChange(next);
    }

    if (invalid.length > 0) {
      setError(`Invalid email address: ${invalid.join(', ')}`);
      setDraft(invalid.join(', '));
    } else {
      setError(null);
      setDraft('');
    }
  };

  const removeEmail = (idx: number) => {
    if (disabled) return;
    onChange(emails.filter((_, i) => i !== idx));
  };

  return (
    <div className={inlineLabel ? 'grid grid-cols-[44px_1fr] items-start gap-2' : 'space-y-1'}>
      <label
        htmlFor={id}
        className={`block text-[11px] font-medium text-gray-700 ${inlineLabel ? 'pt-2' : ''}`}
      >
        {label}
      </label>
      <div className="min-w-0">
        <div
          className={`flex flex-wrap items-center gap-1 min-h-[34px] px-2 py-1 border rounded-md bg-white ${
            error ? 'border-red-400' : 'border-gray-300 focus-within:border-blue-500 focus-within:ring-1 focus-within:ring-blue-500'
          } ${disabled ? 'bg-gray-50 opacity-80' : ''}`}
        >
          {emails.map((email, idx) => (
            <span
              key={email.toLowerCase()}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] leading-tight bg-blue-50 text-blue-800 border border-blue-200 rounded"
            >
              <span>{email}</span>
              {!disabled && (
                <button
                  type="button"
                  onClick={() => removeEmail(idx)}
                  aria-label={`Remove ${email}`}
                  className="text-blue-500 hover:text-blue-800"
                >
                  <X className="w-2.5 h-2.5" />
                </button>
              )}
            </span>
          ))}
          {!disabled && (
            <input
              id={id}
              type="text"
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                if (error) setError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ',' || e.key === ';') {
                  e.preventDefault();
                  commitTokens(draft);
                } else if (e.key === 'Backspace' && !draft && emails.length > 0) {
                  removeEmail(emails.length - 1);
                }
              }}
              onPaste={(e) => {
                const pasted = e.clipboardData.getData('text');
                if (pasted && /[,;\n]/.test(pasted)) {
                  e.preventDefault();
                  commitTokens(pasted);
                }
              }}
              onBlur={() => {
                if (draft.trim()) commitTokens(draft);
              }}
              placeholder={emails.length === 0 ? (placeholder || 'Enter or paste email addresses...') : 'Add...'}
              className="flex-1 min-w-[120px] text-xs outline-none bg-transparent py-0.5"
            />
          )}
        </div>
        {error && <p className="text-[11px] text-red-600 mt-0.5">{error}</p>}
      </div>
    </div>
  );
}

export function CrmEmailRecipientSettings() {
  const { profile } = useAuth();
  const canEdit = profile?.role === 'admin' || profile?.role === 'manager';
  const isAdmin = profile?.role === 'admin' || profile?.id === '1075a773-bb55-4296-bc71-af2eab9a0780';

  const [supplierLinkUrl, setSupplierLinkUrl] = useState<string | null>(null);
  const [supplierTokenMeta, setSupplierTokenMeta] = useState<{
    token_prefix?: string;
    expires_at?: string | null;
    last_used_at?: string | null;
  } | null>(null);
  const [supplierExpiryDays, setSupplierExpiryDays] = useState<string>('');
  const [supplierLinkBusy, setSupplierLinkBusy] = useState(false);
  const [supplierLinkCopied, setSupplierLinkCopied] = useState(false);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const [india, setIndia] = useState<RouteRecipients>({ route: 'india', to: [], cc: [], bcc: [] });
  const [china, setChina] = useState<RouteRecipients>({ route: 'china', to: [], cc: [], bcc: [] });
  const [customer, setCustomer] = useState<RouteRecipients>({ route: 'customer', to: [], cc: [], bcc: [] });
  const [purchaseOrder, setPurchaseOrder] = useState<RouteRecipients>({ route: 'purchase_order', to: [], cc: [], bcc: [] });
  const [senderNames, setSenderNames] = useState<SenderDisplayNames>({ ...DEFAULT_SENDER_DISPLAY_NAMES });
  const [savedContacts, setSavedContacts] = useState<SavedEmailContact[]>([]);
  const [contactNameDraft, setContactNameDraft] = useState('');
  const [contactEmailDraft, setContactEmailDraft] = useState('');
  const [editingContactId, setEditingContactId] = useState<string | null>(null);
  const [contactError, setContactError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    Promise.all([loadAllRouteRecipients(), loadSenderDisplayNames(), loadSavedEmailContacts(true)])
      .then(([all, loadedSenderNames, loadedContacts]) => {
        if (!active) return;
        setIndia(all.india);
        setChina(all.china);
        setCustomer(all.customer);
        setPurchaseOrder(all.purchase_order);
        setSenderNames(loadedSenderNames);
        setSavedContacts(loadedContacts);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const callSupplierTokenAdmin = async (action: 'admin_status' | 'admin_generate' | 'admin_revoke') => {
    const { data: sessionData } = await supabase.auth.getSession();
    const jwt = sessionData.session?.access_token;
    if (!jwt) return;
    setSupplierLinkBusy(true);
    try {
      const base = (import.meta.env.VITE_SUPABASE_URL || '').replace(/\/+$/, '');
      const resp = await fetch(`${base}/functions/v1/supplier-rfq-api`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${jwt}`,
        },
        body: JSON.stringify({
          action,
          expiresInDays: supplierExpiryDays ? Number(supplierExpiryDays) : null,
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (resp.ok && json?.success) {
        if (action === 'admin_revoke') {
          setSupplierLinkUrl(null);
          setSupplierTokenMeta(null);
          setStatusMessage({ type: 'success', text: 'India Supplier RFQ link revoked.' });
        } else {
          setSupplierLinkUrl(json.permanentUrl || null);
          setSupplierTokenMeta(json.tokenMeta || null);
          if (action === 'admin_generate') {
            setStatusMessage({ type: 'success', text: 'New permanent India Supplier RFQ link generated.' });
          }
        }
      } else if (action !== 'admin_status') {
        setStatusMessage({ type: 'error', text: json?.error || 'Failed to update supplier link.' });
      }
    } finally {
      setSupplierLinkBusy(false);
    }
  };

  useEffect(() => {
    if (isAdmin) {
      void callSupplierTokenAdmin('admin_status');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAdmin]);

  const handleSave = async () => {
    if (!canEdit) return;
    setSaving(true);
    setStatusMessage(null);
    const normalizedSenderNames: SenderDisplayNames = {
      sales: normalizeSenderDisplayName(senderNames.sales, DEFAULT_SENDER_DISPLAY_NAMES.sales),
      kunal: normalizeSenderDisplayName(senderNames.kunal, DEFAULT_SENDER_DISPLAY_NAMES.kunal),
    };
    try {
      const results = await Promise.all([
        saveRouteRecipients(india, profile?.id || null),
        saveRouteRecipients(china, profile?.id || null),
        saveRouteRecipients({ ...customer, to: [], bcc: [] }, profile?.id || null),
        saveRouteRecipients(purchaseOrder, profile?.id || null),
        saveSenderDisplayNames(normalizedSenderNames, profile?.id || null),
        saveSavedEmailContacts(savedContacts, profile?.id || null),
      ]);
      const failed = results.find((r) => !r.ok);
      if (failed) {
        setStatusMessage({ type: 'error', text: failed.error || 'Failed to save CRM email settings.' });
      } else {
        setSenderNames(normalizedSenderNames);
        setStatusMessage({ type: 'success', text: 'CRM email settings saved.' });
      }
    } finally {
      setSaving(false);
    }
  };

  const handleUpsertSavedContact = () => {
    if (!canEdit) return;
    const email = contactEmailDraft.trim();
    const name = contactNameDraft.trim();
    if (!name) {
      setContactError('Display name is required.');
      return;
    }
    if (!isValidEmail(email)) {
      setContactError('Enter a valid email address.');
      return;
    }
    const lower = email.toLowerCase();
    const duplicate = savedContacts.some(
      (c) => c.email.toLowerCase() === lower && c.id !== editingContactId
    );
    if (duplicate) {
      setContactError('This email address is already in Saved Email Contacts.');
      return;
    }
    setContactError(null);
    if (editingContactId) {
      setSavedContacts((prev) =>
        prev.map((c) => (c.id === editingContactId ? { ...c, name, email } : c))
      );
      setEditingContactId(null);
    } else {
      setSavedContacts((prev) => [
        ...prev,
        { id: `saved-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, name, email },
      ]);
    }
    setContactNameDraft('');
    setContactEmailDraft('');
  };

  const handleEditSavedContact = (contact: SavedEmailContact) => {
    setEditingContactId(contact.id);
    setContactNameDraft(contact.name);
    setContactEmailDraft(contact.email);
    setContactError(null);
  };

  const handleDeleteSavedContact = (id: string) => {
    if (!canEdit) return;
    setSavedContacts((prev) => prev.filter((c) => c.id !== id));
    if (editingContactId === id) {
      setEditingContactId(null);
      setContactNameDraft('');
      setContactEmailDraft('');
    }
  };

  if (loading) {
    return (
      <div className="p-6 text-sm text-gray-500">Loading CRM email recipient settings...</div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div>
          <h2 className="text-base font-semibold text-gray-900 flex items-center gap-1.5">
            <Mail className="w-4 h-4 text-blue-600" />
            Email Recipients
          </h2>
          <p className="text-xs text-gray-600">
            Configure default To, CC, and BCC recipients for India/China sourcing, customer quotations, and mailbox sender display names.
          </p>
        </div>

        <button
          type="button"
          onClick={handleSave}
          disabled={!canEdit || saving}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-blue-600 text-white rounded-md hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition shrink-0"
        >
          <Save className="w-3.5 h-3.5" />
          {saving ? 'Saving...' : 'Save Settings'}
        </button>
      </div>

      {!canEdit && (
        <div className="flex items-center gap-2 px-3 py-2 rounded-md border border-amber-200 bg-amber-50 text-[11px] text-amber-800">
          <Lock className="w-3.5 h-3.5 shrink-0" />
          <span>Read-only view: only administrators and managers can modify CRM email recipient settings.</span>
        </div>
      )}

      {statusMessage && (
        <div
          role="alert"
          className={`flex items-center gap-2 px-3 py-2 rounded-md border text-xs ${
            statusMessage.type === 'success'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-red-200 bg-red-50 text-red-800'
          }`}
        >
          {statusMessage.type === 'success' ? (
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
          ) : (
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          )}
          <span>{statusMessage.text}</span>
        </div>
      )}

      <div className="space-y-3">
        {/* 1 & 2. Send Email to India & China side-by-side on desktop */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <div className="p-3 border border-gray-200 rounded-lg bg-gray-50/50 space-y-1.5">
            <h3 className="text-xs font-semibold text-gray-900">Send Email to India</h3>
            <EmailChipInput
              id="crm-india-to"
              label="To"
              inlineLabel
              emails={india.to}
              onChange={(to) => setIndia((prev) => ({ ...prev, to }))}
              disabled={!canEdit}
              placeholder="e.g. sonal@shubham.co.in"
            />
            <EmailChipInput
              id="crm-india-cc"
              label="CC"
              inlineLabel
              emails={india.cc}
              onChange={(cc) => setIndia((prev) => ({ ...prev, cc }))}
              disabled={!canEdit}
              placeholder="Add CC recipients..."
            />
            <EmailChipInput
              id="crm-india-bcc"
              label="BCC"
              inlineLabel
              emails={india.bcc}
              onChange={(bcc) => setIndia((prev) => ({ ...prev, bcc }))}
              disabled={!canEdit}
              placeholder="Add BCC recipients..."
            />
          </div>

          <div className="p-3 border border-gray-200 rounded-lg bg-gray-50/50 space-y-1.5">
            <h3 className="text-xs font-semibold text-gray-900">Send Email to China</h3>
            <EmailChipInput
              id="crm-china-to"
              label="To"
              inlineLabel
              emails={china.to}
              onChange={(to) => setChina((prev) => ({ ...prev, to }))}
              disabled={!canEdit}
              placeholder="e.g. import@anzen.co.id"
            />
            <EmailChipInput
              id="crm-china-cc"
              label="CC"
              inlineLabel
              emails={china.cc}
              onChange={(cc) => setChina((prev) => ({ ...prev, cc }))}
              disabled={!canEdit}
              placeholder="Add CC recipients..."
            />
            <EmailChipInput
              id="crm-china-bcc"
              label="BCC"
              inlineLabel
              emails={china.bcc}
              onChange={(bcc) => setChina((prev) => ({ ...prev, bcc }))}
              disabled={!canEdit}
              placeholder="Add BCC recipients..."
            />
          </div>
        </div>

        {/* 3. Send Email to Customer */}
        <div className="p-3 border border-gray-200 rounded-lg bg-gray-50/50 space-y-1.5">
          <div className="flex items-baseline justify-between gap-2 flex-wrap">
            <h3 className="text-xs font-semibold text-gray-900">Send Email to Customer</h3>
            <p className="text-[11px] text-gray-500">
              Auto-merged into CC for customer Reply-All and manual quotation emails (skipping duplicates and sending mailbox).
            </p>
          </div>
          <EmailChipInput
            id="crm-customer-default-cc"
            label="Default CC"
            emails={customer.cc}
            onChange={(cc) => setCustomer((prev) => ({ ...prev, cc }))}
            disabled={!canEdit}
            placeholder="e.g. manager@avira.co.id"
          />
        </div>

        {/* 3b. Send Purchase Order Email */}
        <div className="p-3 border border-gray-200 rounded-lg bg-gray-50/50 space-y-2">
          <div className="flex items-baseline justify-between gap-2 flex-wrap">
            <h3 className="text-xs font-semibold text-gray-900">Send Purchase Order Email</h3>
            <p className="text-[11px] text-gray-500">
              Default recipients merged alongside the selected supplier&apos;s email when sending Purchase Orders (independent of India/China sourcing).
            </p>
          </div>
          <div className="space-y-1.5">
            <EmailChipInput
              id="crm-po-to"
              label="TO"
              inlineLabel
              emails={purchaseOrder.to}
              onChange={(to) => setPurchaseOrder((prev) => ({ ...prev, to }))}
              disabled={!canEdit}
              placeholder="Add default PO TO recipients..."
            />
            <EmailChipInput
              id="crm-po-cc"
              label="CC"
              inlineLabel
              emails={purchaseOrder.cc}
              onChange={(cc) => setPurchaseOrder((prev) => ({ ...prev, cc }))}
              disabled={!canEdit}
              placeholder="Add default PO CC recipients..."
            />
            <EmailChipInput
              id="crm-po-bcc"
              label="BCC"
              inlineLabel
              emails={purchaseOrder.bcc}
              onChange={(bcc) => setPurchaseOrder((prev) => ({ ...prev, bcc }))}
              disabled={!canEdit}
              placeholder="Add default PO BCC recipients..."
            />
          </div>
        </div>

        {/* 4. Sender Display Names */}
        <div className="p-3 border border-gray-200 rounded-lg bg-gray-50/50 space-y-2">
          <div className="flex items-baseline justify-between gap-2 flex-wrap">
            <h3 className="text-xs font-semibold text-gray-900">Sender Display Names</h3>
            <p className="text-[11px] text-gray-500">
              Used on all ERP-generated emails for each mailbox (never overridden by logged-in employee&apos;s personal name).
            </p>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="space-y-0.5">
              <label htmlFor="crm-sender-sales-name" className="block text-[11px] font-medium text-gray-700">
                Sales Mailbox Display Name
              </label>
              <input
                id="crm-sender-sales-name"
                type="text"
                value={senderNames.sales}
                onChange={(e) => setSenderNames((prev) => ({ ...prev, sales: e.target.value }))}
                disabled={!canEdit}
                placeholder={DEFAULT_SENDER_DISPLAY_NAMES.sales}
                className="w-full h-[34px] px-2.5 text-xs border border-gray-300 rounded-md bg-white focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500 disabled:bg-gray-50 disabled:opacity-80"
              />
              <p className="text-[11px] text-gray-500">
                Email: <span className="font-medium text-gray-700">sales@avira.co.id</span> · Default: {DEFAULT_SENDER_DISPLAY_NAMES.sales}
              </p>
            </div>
            <div className="space-y-0.5">
              <label htmlFor="crm-sender-kunal-name" className="block text-[11px] font-medium text-gray-700">
                Kunal Mailbox Display Name
              </label>
              <input
                id="crm-sender-kunal-name"
                type="text"
                value={senderNames.kunal}
                onChange={(e) => setSenderNames((prev) => ({ ...prev, kunal: e.target.value }))}
                disabled={!canEdit}
                placeholder={DEFAULT_SENDER_DISPLAY_NAMES.kunal}
                className="w-full h-[34px] px-2.5 text-xs border border-gray-300 rounded-md bg-white focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500 disabled:bg-gray-50 disabled:opacity-80"
              />
              <p className="text-[11px] text-gray-500">
                Email: <span className="font-medium text-gray-700">kunal@avira.co.id</span> · Default: {DEFAULT_SENDER_DISPLAY_NAMES.kunal}
              </p>
            </div>
          </div>
        </div>

        {/* 5. Saved Email Contacts */}
        <div className="p-3 border border-gray-200 rounded-lg bg-gray-50/50 space-y-2">
          <div className="flex items-baseline justify-between gap-2 flex-wrap">
            <h3 className="text-xs font-semibold text-gray-900">Saved Email Contacts</h3>
            <p className="text-[11px] text-gray-500">
              Frequently used internal contacts available in To, CC, and BCC autocomplete (never auto-added to CC). Click Save Settings to persist changes.
            </p>
          </div>

          {canEdit && (
            <div className="grid grid-cols-1 md:grid-cols-[1fr_1fr_auto] gap-2 items-center">
              <input
                id="crm-saved-contact-name"
                type="text"
                value={contactNameDraft}
                onChange={(e) => {
                  setContactNameDraft(e.target.value);
                  if (contactError) setContactError(null);
                }}
                placeholder="Display name (e.g. Sourcing Team)"
                className="h-[34px] px-2.5 text-xs border border-gray-300 rounded-md bg-white focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500"
              />
              <input
                id="crm-saved-contact-email"
                type="email"
                value={contactEmailDraft}
                onChange={(e) => {
                  setContactEmailDraft(e.target.value);
                  if (contactError) setContactError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleUpsertSavedContact();
                  }
                }}
                placeholder="Email address"
                className="h-[34px] px-2.5 text-xs border border-gray-300 rounded-md bg-white focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500"
              />
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={handleUpsertSavedContact}
                  className="inline-flex items-center gap-1 h-[34px] px-3 text-xs font-medium bg-white border border-gray-300 text-gray-800 rounded-md hover:bg-gray-100 transition whitespace-nowrap"
                >
                  <Plus className="w-3.5 h-3.5" />
                  {editingContactId ? 'Update' : 'Add'}
                </button>
                {editingContactId && (
                  <button
                    type="button"
                    onClick={() => {
                      setEditingContactId(null);
                      setContactNameDraft('');
                      setContactEmailDraft('');
                      setContactError(null);
                    }}
                    className="h-[34px] px-2.5 text-xs text-gray-600 border border-gray-200 rounded-md hover:bg-gray-100"
                  >
                    Cancel
                  </button>
                )}
              </div>
            </div>
          )}

          {contactError && <p className="text-[11px] text-red-600">{contactError}</p>}

          {savedContacts.length === 0 ? (
            <p className="text-[11px] text-gray-500 py-1">No saved internal email contacts yet.</p>
          ) : (
            <div className="border border-gray-200 rounded-md bg-white divide-y divide-gray-100">
              {savedContacts.map((contact) => (
                <div
                  key={contact.id}
                  className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs"
                >
                  <div className="min-w-0 flex items-center gap-2 flex-wrap">
                    <span className="font-medium text-gray-900 truncate">{contact.name}</span>
                    <span className="text-gray-500 truncate">{contact.email}</span>
                  </div>
                  {canEdit && (
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleEditSavedContact(contact)}
                        aria-label={`Edit ${contact.name}`}
                        className="p-1 text-gray-500 hover:text-blue-600 rounded hover:bg-blue-50"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteSavedContact(contact.id)}
                        aria-label={`Delete ${contact.name}`}
                        className="p-1 text-gray-500 hover:text-red-600 rounded hover:bg-red-50"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        {isAdmin && (
          <div className="border border-gray-200 rounded-md p-3 bg-gray-50/40 space-y-2.5">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-1.5">
                <KeyRound className="w-3.5 h-3.5 text-blue-600" />
                <span className="text-xs font-semibold text-gray-800">
                  India Supplier Live RFQ Sheet — Permanent Access Link
                </span>
                <span className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${supplierLinkUrl ? 'bg-emerald-100 text-emerald-800' : 'bg-gray-200 text-gray-700'}`}>
                  {supplierLinkUrl ? 'Active' : 'No Active Link'}
                </span>
              </div>
              {supplierTokenMeta?.last_used_at && (
                <span className="text-[11px] text-gray-500">
                  Last opened: {new Date(supplierTokenMeta.last_used_at).toLocaleString('en-GB', { timeZone: 'Asia/Jakarta' })}
                </span>
              )}
            </div>

            <p className="text-[11px] text-gray-500">
              One permanent tokenized link for the India team (no OTP or password required). Only a SHA-256 hash is stored in the database; revoking immediately blocks the old link.
            </p>

            {supplierLinkUrl && (
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  readOnly
                  value={supplierLinkUrl}
                  aria-label="Permanent India Supplier RFQ Link"
                  className="flex-1 px-2.5 py-1.5 text-xs font-mono bg-white border border-gray-300 rounded text-gray-700"
                />
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(supplierLinkUrl);
                    setSupplierLinkCopied(true);
                    setTimeout(() => setSupplierLinkCopied(false), 2000);
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs border border-gray-300 rounded bg-white hover:bg-gray-50 text-gray-700"
                >
                  <Copy className="w-3.5 h-3.5" />
                  <span>{supplierLinkCopied ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
            )}

            <div className="flex items-center gap-2 flex-wrap">
              <input
                type="number"
                min="1"
                value={supplierExpiryDays}
                onChange={(e) => setSupplierExpiryDays(e.target.value)}
                placeholder="Optional expiry (days)"
                aria-label="Token expiry in days"
                className="w-40 px-2.5 py-1 text-xs bg-white border border-gray-300 rounded"
              />
              <button
                type="button"
                disabled={supplierLinkBusy}
                onClick={() => void callSupplierTokenAdmin('admin_generate')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-blue-600 hover:bg-blue-700 text-white rounded disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${supplierLinkBusy ? 'animate-spin' : ''}`} />
                <span>{supplierLinkUrl ? 'Regenerate Link' : 'Generate Permanent Link'}</span>
              </button>
              {supplierLinkUrl && (
                <button
                  type="button"
                  disabled={supplierLinkBusy}
                  onClick={() => void callSupplierTokenAdmin('admin_revoke')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-rose-300 text-rose-700 bg-white hover:bg-rose-50 rounded disabled:opacity-50"
                >
                  <ShieldOff className="w-3.5 h-3.5" />
                  <span>Revoke Link</span>
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
