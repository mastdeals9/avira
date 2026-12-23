import { useState } from 'react';
import { Lock, ShieldCheck, Upload, Send } from 'lucide-react';
import { validateExternalUpload } from '../utils/importExternalPortal';

/**
 * Restricted External Shipment Partner Portal UI (mobile-friendly).
 * No ERP sidebar, no service-role keys, no direct DB queries.
 * Production OTP verification, scoped data loading, and uploads connect
 * exclusively to a dedicated server-side Edge Function once authorized.
 */
export default function ImportPartnerPortal() {
  const [step, setStep] = useState<'otp' | 'workspace'>('otp');
  const [email, setEmail] = useState('');
  const [otp, setOtp] = useState('');
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [replyText, setReplyText] = useState('');

  const handleFileChange = (file?: File | null) => {
    setUploadError(null);
    setSelectedFile(null);
    if (!file) return;
    const res = validateExternalUpload(file);
    if (!res.ok) {
      setUploadError(res.error || 'Unsupported file.');
      return;
    }
    setSelectedFile(res.safeFilename);
  };

  return (
    <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-white border border-gray-200 rounded-2xl shadow-sm p-5 space-y-4">
        <div className="flex items-center gap-2.5 border-b pb-3">
          <div className="w-9 h-9 rounded-lg bg-blue-600 text-white flex items-center justify-center">
            <ShieldCheck className="w-5 h-5" />
          </div>
          <div>
            <h1 className="text-sm font-bold text-gray-900">Avira Shipment Partner Portal</h1>
            <p className="text-[11px] text-gray-500">Secure scoped access · Email OTP protected</p>
          </div>
        </div>

        {step === 'otp' ? (
          <div className="space-y-3 text-xs">
            <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-900">
              External invitation Edge Function activation is pending production approval. No live tokens or emails are active yet.
            </div>
            <label className="block space-y-1">
              <span className="font-medium text-gray-700">Invited Email Address</span>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="partner@company.com"
                className="w-full px-3 py-2 border rounded-lg"
              />
            </label>
            <label className="block space-y-1">
              <span className="font-medium text-gray-700">One-Time Verification Code (OTP)</span>
              <input
                type="text"
                inputMode="numeric"
                maxLength={6}
                value={otp}
                onChange={(e) => setOtp(e.target.value.replace(/\D/g, ''))}
                placeholder="6-digit code"
                className="w-full px-3 py-2 border rounded-lg font-mono tracking-widest"
              />
            </label>
            <button
              type="button"
              disabled
              onClick={() => setStep('workspace')}
              className="w-full inline-flex items-center justify-center gap-1.5 py-2.5 rounded-lg bg-blue-600 text-white font-semibold disabled:opacity-50"
            >
              <Lock className="w-3.5 h-3.5" /> Verify via Server OTP (Awaiting Activation)
            </button>
          </div>
        ) : (
          <div className="space-y-3 text-xs">
            <div className="p-3 bg-slate-50 border rounded-lg space-y-2">
              <div className="font-semibold text-gray-900">Upload Requested Document</div>
              <label className="flex items-center gap-2 px-3 py-2 border border-dashed rounded-lg cursor-pointer hover:bg-white">
                <Upload className="w-4 h-4 text-blue-600" />
                <span>{selectedFile || 'Select PDF, image, Excel or Word (max 25 MB)'}</span>
                <input type="file" className="hidden" onChange={(e) => handleFileChange(e.target.files?.[0])} />
              </label>
              {uploadError && <div className="text-red-600">{uploadError}</div>}
            </div>
            <textarea
              value={replyText}
              onChange={(e) => setReplyText(e.target.value)}
              rows={3}
              placeholder="Add comment or expected completion date..."
              className="w-full px-3 py-2 border rounded-lg"
            />
            <button type="button" disabled className="w-full inline-flex items-center justify-center gap-1.5 py-2 rounded-lg bg-blue-600 text-white font-semibold disabled:opacity-50">
              <Send className="w-3.5 h-3.5" /> Submit Response
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
