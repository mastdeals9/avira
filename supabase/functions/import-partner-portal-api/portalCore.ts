// =============================================================================
// Pure, runtime-testable security core for `import-partner-portal-api`.
// Imported by both the Deno Edge Function and Node executable integration tests.
// =============================================================================

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const OTP_RESEND_COOLDOWN_MS = 60_000;

export const ALLOWED_EXTS = new Set(['pdf', 'png', 'jpg', 'jpeg', 'webp', 'xlsx', 'xls', 'docx', 'doc', 'csv', 'txt']);
export const ALLOWED_MIMES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/msword',
  'text/csv',
  'text/plain',
]);

/**
 * Keyed HMAC-SHA256 hash for OTPs and tokens (stronger than bare SHA-256).
 */
export async function hmacSha256Hex(value: string, secretKey: string): Promise<string> {
  if (!secretKey) throw new Error('HMAC secret key is required');
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secretKey),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(value));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256BytesHex(bytes: Uint8Array): Promise<string> {
  const buf = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buf).set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function sanitizeFilename(name: string): string {
  const base = (name || 'document').replace(/\0/g, '').split(/[\\/]/).pop() || 'document';
  return base.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
}

export function decodeBase64ToBytes(b64: string): Uint8Array {
  const clean = b64.includes(',') ? b64.split(',').pop()! : b64;
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Inspects actual uploaded file bytes for dangerous active/executable signatures
 * (disguised HTML, SVG, script, PE/EXE, ELF) regardless of claimed filename or MIME.
 */
export function inspectUploadedBytes(
  filename: string,
  claimedMime: string,
  bytes: Uint8Array,
): { ok: boolean; safeFilename: string; reason?: string } {
  const safeFilename = sanitizeFilename(filename);
  const ext = safeFilename.includes('.') ? safeFilename.split('.').pop()!.toLowerCase() : '';
  const mime = (claimedMime || '').split(';')[0].trim().toLowerCase();

  if (bytes.byteLength <= 0 || bytes.byteLength > MAX_UPLOAD_BYTES) {
    return { ok: false, safeFilename, reason: 'File size must be between 1 byte and 25 MB.' };
  }
  if (!ext || !ALLOWED_EXTS.has(ext)) {
    return { ok: false, safeFilename, reason: `Disallowed file extension ".${ext || 'none'}".` };
  }
  if (mime && !ALLOWED_MIMES.has(mime)) {
    return { ok: false, safeFilename, reason: `Disallowed content type "${mime}".` };
  }

  // Block Windows PE (MZ) and Linux ELF binaries
  if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) {
    return { ok: false, safeFilename, reason: 'Executable binary content (PE/MZ) rejected.' };
  }
  if (bytes.length >= 4 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) {
    return { ok: false, safeFilename, reason: 'Executable binary content (ELF) rejected.' };
  }

  // Block disguised HTML / SVG / script markup
  const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.slice(0, 128)).trimStart().toLowerCase();
  if (
    head.startsWith('<!doctype html') ||
    head.startsWith('<html') ||
    head.startsWith('<svg') ||
    head.startsWith('<script') ||
    head.startsWith('<?xml')
  ) {
    return { ok: false, safeFilename, reason: 'Active HTML/SVG/XML content rejected.' };
  }

  // Require real %PDF- magic header for .pdf uploads
  if (ext === 'pdf') {
    const isPdf =
      bytes.length >= 5 &&
      bytes[0] === 0x25 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x44 &&
      bytes[3] === 0x46 &&
      bytes[4] === 0x2d;
    if (!isPdf) {
      return { ok: false, safeFilename, reason: 'Invalid PDF header (%PDF- signature missing).' };
    }
  }

  return { ok: true, safeFilename };
}

export function isOtpResendAllowed(lastCreatedAtIso: string | null | undefined, nowMs = Date.now()): boolean {
  if (!lastCreatedAtIso) return true;
  return nowMs - Date.parse(lastCreatedAtIso) >= OTP_RESEND_COOLDOWN_MS;
}

export function buildOtpEmailBody(otpCode: string, expiresMinutes = 10): string {
  return `<p>Your Avira Shipment Partner Portal verification code is:</p><p style="font-size:24px;font-weight:bold;letter-spacing:4px;">${otpCode}</p><p>This code expires in ${expiresMinutes} minutes. Do not share it with anyone.</p>`;
}
