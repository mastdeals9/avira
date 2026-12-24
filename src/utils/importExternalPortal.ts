/**
 * Phase 5 — Zero-Trust External Portal DTO Allowlist, Upload Validation &
 * Invitation Security Helpers.
 */

export const MAX_EXTERNAL_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB

const ALLOWED_EXTERNAL_EXTENSIONS = new Set([
  'pdf', 'png', 'jpg', 'jpeg', 'webp', 'xlsx', 'xls', 'docx', 'doc', 'csv', 'txt',
]);

const ALLOWED_EXTERNAL_MIMES = new Set([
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

export interface ExternalShipmentDto {
  shipment_number: string;
  transport_mode: string;
  origin_country: string | null;
  port_of_loading: string | null;
  port_of_discharge: string | null;
  etd: string | null;
  eta: string | null;
  status: string;
}

/**
 * Strict field allowlist for external partner responses.
 * Never exposes internal notes, purchase costs, margins, landed costs, bank data,
 * unrelated shipments, BCC recipients, or private regulatory discussions.
 */
export function buildExternalShipmentDto(raw: Record<string, unknown>): ExternalShipmentDto {
  return {
    shipment_number: String(raw.shipment_number || ''),
    transport_mode: String(raw.transport_mode || ''),
    origin_country: raw.origin_country ? String(raw.origin_country) : null,
    port_of_loading: raw.port_of_loading ? String(raw.port_of_loading) : null,
    port_of_discharge: raw.port_of_discharge ? String(raw.port_of_discharge) : null,
    etd: raw.etd ? String(raw.etd) : null,
    eta: raw.eta ? String(raw.eta) : null,
    status: String(raw.status || ''),
  };
}

export function sanitizeUploadFilename(name: string): string {
  const base = (name || 'document')
    .replace(/\0/g, '')
    .split(/[\\/]/)
    .pop() || 'document';
  return base.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
}

export function validateExternalUpload(file: {
  name: string;
  type: string;
  size: number;
}): { ok: boolean; safeFilename: string; error?: string } {
  const safeFilename = sanitizeUploadFilename(file.name);
  const ext = safeFilename.includes('.') ? safeFilename.split('.').pop()!.toLowerCase() : '';

  if (file.size <= 0 || file.size > MAX_EXTERNAL_UPLOAD_BYTES) {
    return { ok: false, safeFilename, error: 'File size must be between 1 byte and 25 MB.' };
  }
  if (!ext || !ALLOWED_EXTERNAL_EXTENSIONS.has(ext)) {
    return { ok: false, safeFilename, error: `File extension ".${ext || 'none'}" is not permitted.` };
  }
  const normalizedMime = (file.type || '').split(';')[0].trim().toLowerCase();
  if (normalizedMime && !ALLOWED_EXTERNAL_MIMES.has(normalizedMime)) {
    return { ok: false, safeFilename, error: `Content-Type "${normalizedMime}" is not permitted.` };
  }
  return { ok: true, safeFilename };
}

export function isInvitationUsable(inv: {
  expires_at: string;
  revoked_at?: string | null;
}, nowMs = Date.now()): { usable: boolean; reason?: string } {
  if (inv.revoked_at) return { usable: false, reason: 'Invitation has been revoked.' };
  if (new Date(inv.expires_at).getTime() <= nowMs) return { usable: false, reason: 'Invitation has expired.' };
  return { usable: true };
}

export interface ExternalUploadReviewCandidate {
  id: string;
  shipment_id: string;
  safe_filename: string;
  content_type: string;
  file_size_bytes: number;
  file_sha256?: string | null;
  quarantine_status: string;
  review_status: string;
}

export function canReviewExternalUpload(permissions: string[]): boolean {
  return (
    permissions.includes('import_control.verify_documents') ||
    permissions.includes('import_control.manage_shipments')
  );
}

export function validateExternalUploadForAcceptance(
  upload: ExternalUploadReviewCandidate,
  existingSha256s: string[] = []
): { ok: boolean; duplicate?: boolean; error?: string } {
  if (upload.review_status === 'accepted') {
    return { ok: false, duplicate: true, error: 'Upload has already been accepted.' };
  }
  if (upload.review_status === 'rejected' || upload.quarantine_status === 'rejected') {
    return { ok: false, error: 'Rejected uploads cannot be accepted. Request a replacement.' };
  }
  if (upload.quarantine_status === 'quarantined') {
    return { ok: false, error: 'Quarantined file failed safety check and cannot be accepted.' };
  }
  const fileCheck = validateExternalUpload({
    name: upload.safe_filename,
    type: upload.content_type === 'application/octet-stream' ? '' : upload.content_type,
    size: upload.file_size_bytes,
  });
  if (!fileCheck.ok) {
    return { ok: false, error: fileCheck.error };
  }
  if (upload.file_sha256 && existingSha256s.includes(upload.file_sha256)) {
    return { ok: false, duplicate: true, error: 'Duplicate file (SHA-256 already registered on this shipment).' };
  }
  return { ok: true };
}
