import { useState } from 'react';
import { Lock, ShieldCheck, Upload, Send, LogOut, FileText } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { validateExternalUpload } from '../utils/importExternalPortal';

interface PortalShipmentData {
  shipment: {
    shipment_number: string;
    transport_mode: string;
    origin_country: string | null;
    port_of_loading: string | null;
    port_of_discharge: string | null;
    etd: string | null;
    eta: string | null;
    status: string;
  } | null;
  requirements: Array<{ id: string; document_type: string; effective_status: string; fulfillment_status: string; original_required: boolean }>;
  sharedDocuments: Array<{ id: string; allow_download: boolean }>;
}

async function fileToBase64(file: File): Promise<string> {
  const buf = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let i = 0; i < buf.byteLength; i += 1) binary += String.fromCharCode(buf[i]);
  return btoa(binary);
}

export default function ImportPartnerPortal() {
  const initialToken = typeof window !== 'undefined'
    ? new URLSearchParams(window.location.search).get('token') || ''
    : '';

  const [step, setStep] = useState<'otp' | 'workspace'>('otp');
  const [invitationToken, setInvitationToken] = useState(initialToken);
  const [email, setEmail] = useState('');
  const [otp, setOtp] = useState('');
  const [sessionToken, setSessionToken] = useState<string | null>(null);
  const [otpRequested, setOtpRequested] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [data, setData] = useState<PortalShipmentData | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [replyText, setReplyText] = useState('');

  const invokePortal = async (body: Record<string, unknown>, session?: string | null) => {
    const headers: Record<string, string> = {};
    if (session) headers['x-portal-session'] = session;
    const { data: res, error: fnErr } = await supabase.functions.invoke('import-partner-portal-api', {
      body,
      headers,
    });
    if (fnErr) throw new Error(fnErr.message || 'Portal request failed.');
    if (res?.error) throw new Error(String(res.error));
    return res;
  };

  const handleRequestOtp = async () => {
    setError(null); setNotice(null); setBusy(true);
    try {
      const res = await invokePortal({ action: 'request_otp', invitationToken: invitationToken.trim(), email: email.trim() });
      setOtpRequested(true);
      setNotice(`Verification code created (delivery status: ${res.deliveryStatus || 'draft'}).`);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Could not request code.');
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyOtp = async () => {
    setError(null); setNotice(null); setBusy(true);
    try {
      const res = await invokePortal({ action: 'verify_otp', invitationToken: invitationToken.trim(), otp: otp.trim() });
      const tok = String(res.sessionToken || '');
      setSessionToken(tok);
      const shipmentRes = await invokePortal({ action: 'get_shipment' }, tok);
      setData(shipmentRes as PortalShipmentData);
      setStep('workspace');
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Verification failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleUpload = async () => {
    if (!file || !sessionToken) return;
    const check = validateExternalUpload(file);
    if (!check.ok) {
      setError(check.error || 'Unsupported file.');
      return;
    }
    setError(null); setNotice(null); setBusy(true);
    try {
      const contentBase64 = await fileToBase64(file);
      const res = await invokePortal({
        action: 'upload_document',
        filename: file.name,
        contentType: file.type,
        contentBase64,
      }, sessionToken);
      setFile(null);
      setNotice(`Uploaded "${res.upload?.safe_filename}" to quarantine for review.`);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Upload failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitResponse = async () => {
    if (!replyText.trim() || !sessionToken) return;
    setError(null); setNotice(null); setBusy(true);
    try {
      await invokePortal({
        action: 'submit_response',
        message: replyText.trim(),
        idempotencyKey: `ui-${Date.now()}`,
      }, sessionToken);
      setReplyText('');
      setNotice('Response submitted to the shipment timeline.');
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Response submission failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleLogout = async () => {
    if (sessionToken) {
      await invokePortal({ action: 'revoke_session' }, sessionToken).catch(() => {});
    }
    setSessionToken(null);
    setData(null);
    setOtp('');
    setStep('otp');
  };

  return (
    <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4">
      <div className="w-full max-w-lg bg-white border border-gray-200 rounded-2xl shadow-sm p-5 space-y-4">
        <div className="flex items-center justify-between border-b pb-3">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-lg bg-blue-600 text-white flex items-center justify-center">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-sm font-bold text-gray-900">Avira Shipment Partner Portal</h1>
              <p className="text-[11px] text-gray-500">Scoped access · Email OTP protected</p>
            </div>
          </div>
          {step === 'workspace' && (
            <button type="button" onClick={() => void handleLogout()} className="inline-flex items-center gap-1 text-xs text-gray-500 hover:text-gray-800">
              <LogOut className="w-3.5 h-3.5" /> Sign Out
            </button>
          )}
        </div>

        {error && <div className="p-2.5 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">{error}</div>}
        {notice && <div className="p-2.5 rounded-lg bg-emerald-50 border border-emerald-200 text-xs text-emerald-800">{notice}</div>}

        {step === 'otp' ? (
          <div className="space-y-3 text-xs">
            <label className="block space-y-1">
              <span className="font-medium text-gray-700">Invitation Token</span>
              <input value={invitationToken} onChange={(e) => setInvitationToken(e.target.value)} placeholder="Paste secure invitation token" className="w-full px-3 py-2 border rounded-lg font-mono" />
            </label>
            <label className="block space-y-1">
              <span className="font-medium text-gray-700">Invited Email Address</span>
              <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="partner@company.com" className="w-full px-3 py-2 border rounded-lg" />
            </label>
            <button type="button" disabled={busy || !invitationToken.trim() || !email.trim()} onClick={() => void handleRequestOtp()} className="w-full py-2 rounded-lg border border-blue-600 text-blue-700 font-semibold hover:bg-blue-50 disabled:opacity-50">
              {busy ? 'Sending…' : otpRequested ? 'Resend Verification Code' : 'Send Verification Code'}
            </button>
            <label className="block space-y-1">
              <span className="font-medium text-gray-700">6-Digit OTP Code</span>
              <input type="text" inputMode="numeric" maxLength={6} value={otp} onChange={(e) => setOtp(e.target.value.replace(/\D/g, ''))} placeholder="000000" className="w-full px-3 py-2 border rounded-lg font-mono tracking-widest" />
            </label>
            <button type="button" disabled={busy || otp.length !== 6 || !invitationToken.trim()} onClick={() => void handleVerifyOtp()} className="w-full inline-flex items-center justify-center gap-1.5 py-2.5 rounded-lg bg-blue-600 text-white font-semibold disabled:opacity-50">
              <Lock className="w-3.5 h-3.5" /> {busy ? 'Verifying…' : 'Verify & Open Shipment'}
            </button>
          </div>
        ) : (
          <div className="space-y-3 text-xs">
            {data?.shipment && (
              <div className="p-3 bg-slate-50 border rounded-lg grid grid-cols-2 gap-2">
                <div><span className="text-gray-500">Shipment:</span> <div className="font-mono font-bold">{data.shipment.shipment_number}</div></div>
                <div><span className="text-gray-500">Status:</span> <div className="font-semibold">{data.shipment.status}</div></div>
                <div><span className="text-gray-500">Route:</span> <div>{data.shipment.origin_country || '—'} → {data.shipment.port_of_discharge || '—'}</div></div>
                <div><span className="text-gray-500">ETA:</span> <div>{data.shipment.eta || '—'}</div></div>
              </div>
            )}

            {(data?.requirements || []).length > 0 && (
              <div className="space-y-1">
                <div className="font-semibold text-gray-900">Requested Documents</div>
                {data!.requirements.map((r) => (
                  <div key={r.id} className="flex items-center justify-between p-2 border rounded">
                    <span className="inline-flex items-center gap-1.5"><FileText className="w-3.5 h-3.5 text-blue-600" /> {r.document_type}</span>
                    <span className="text-[11px] text-gray-600">{r.fulfillment_status}</span>
                  </div>
                ))}
              </div>
            )}

            <div className="p-3 bg-slate-50 border rounded-lg space-y-2">
              <div className="font-semibold text-gray-900">Upload Requested Document</div>
              <label className="flex items-center gap-2 px-3 py-2 border border-dashed rounded-lg cursor-pointer hover:bg-white">
                <Upload className="w-4 h-4 text-blue-600" />
                <span>{file ? file.name : 'Select PDF, image, Excel or Word (max 25 MB)'}</span>
                <input type="file" className="hidden" onChange={(e) => setFile(e.target.files?.[0] || null)} />
              </label>
              <button type="button" disabled={busy || !file} onClick={() => void handleUpload()} className="w-full py-2 rounded-lg bg-slate-900 text-white font-semibold disabled:opacity-50">
                {busy ? 'Uploading…' : 'Upload to Quarantine Review'}
              </button>
            </div>

            <div className="space-y-2">
              <textarea value={replyText} onChange={(e) => setReplyText(e.target.value)} rows={3} placeholder="Add comment or expected completion date..." className="w-full px-3 py-2 border rounded-lg" />
              <button type="button" disabled={busy || !replyText.trim()} onClick={() => void handleSubmitResponse()} className="w-full inline-flex items-center justify-center gap-1.5 py-2 rounded-lg bg-blue-600 text-white font-semibold disabled:opacity-50">
                <Send className="w-3.5 h-3.5" /> {busy ? 'Submitting…' : 'Submit Response'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
