import { supabase } from '../lib/supabase.ts';

type Entry = {
  url: string;
  expiresAt: number;
  safeInline: boolean;
  filename: string;
  mimeType: string;
};

const cache = new Map<string, Entry>();
const blobMeta = new Map<string, { safeInline: boolean; filename: string; mimeType: string }>();

/**
 * Strict allowlist of passive, non-executable MIME types safe for inline
 * viewing via a same-origin `blob:` URL.
 * Active/scriptable types (HTML, SVG, XHTML, XML, JS, WASM, etc.) are NEVER
 * opened inline in the ERP origin; they are forced to download as
 * `application/octet-stream`.
 */
export const SAFE_INLINE_BLOB_MIME_TYPES = new Set<string>([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/bmp',
  'text/plain',
]);

const DANGEROUS_EXTENSIONS = new Set<string>([
  'html', 'htm', 'xhtml', 'xht', 'mhtml', 'shtml',
  'svg', 'svgz', 'xml', 'xsl', 'xslt',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx',
  'wasm', 'swf', 'php', 'asp', 'aspx', 'jsp',
]);

const EXTENSION_TO_SAFE_MIME: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  txt: 'text/plain',
};

function getFileExtension(pathOrName: string): string {
  const clean = pathOrName.split('?')[0].split('#')[0];
  const lastSegment = clean.split('/').pop() || clean;
  const dot = lastSegment.lastIndexOf('.');
  return dot >= 0 ? lastSegment.slice(dot + 1).toLowerCase() : '';
}

function getFileNameFromPath(pathOrUrl: string): string {
  const clean = pathOrUrl.split('?')[0].split('#')[0];
  const lastSegment = clean.split('/').pop() || 'document';
  try {
    return decodeURIComponent(lastSegment) || 'document';
  } catch {
    return lastSegment || 'document';
  }
}

export function classifyBlobForInlinePreview(
  rawMimeType: string | undefined | null,
  pathOrName: string,
  headBytes?: Uint8Array,
): { safeInline: boolean; mimeType: string } {
  const normalizedMime = (rawMimeType || '').split(';')[0].trim().toLowerCase();
  const ext = getFileExtension(pathOrName);

  // Never allow dangerous extensions inline regardless of reported Content-Type.
  if (ext && DANGEROUS_EXTENSIONS.has(ext)) {
    return { safeInline: false, mimeType: 'application/octet-stream' };
  }

  // Sniff leading bytes for active HTML/SVG/XML markup even if MIME says text/plain or pdf.
  if (headBytes && headBytes.length > 0) {
    const headText = new TextDecoder('utf-8', { fatal: false }).decode(headBytes).trimStart().toLowerCase();
    if (
      headText.startsWith('<!doctype html') ||
      headText.startsWith('<html') ||
      headText.startsWith('<svg') ||
      headText.startsWith('<script') ||
      headText.startsWith('<?xml')
    ) {
      return { safeInline: false, mimeType: 'application/octet-stream' };
    }
    const isPdfMagic =
      headBytes.length >= 5 &&
      headBytes[0] === 0x25 && // %
      headBytes[1] === 0x50 && // P
      headBytes[2] === 0x44 && // D
      headBytes[3] === 0x46 && // F
      headBytes[4] === 0x2d;   // -
    if (ext === 'pdf' && isPdfMagic) {
      return { safeInline: true, mimeType: 'application/pdf' };
    }
    if (normalizedMime === 'application/pdf' && !isPdfMagic) {
      return { safeInline: false, mimeType: 'application/octet-stream' };
    }
  }

  if (SAFE_INLINE_BLOB_MIME_TYPES.has(normalizedMime)) {
    return { safeInline: true, mimeType: normalizedMime };
  }

  // Legacy objects sometimes report empty or generic octet-stream MIME types.
  if ((!normalizedMime || normalizedMime === 'application/octet-stream') && ext && EXTENSION_TO_SAFE_MIME[ext]) {
    // Require PDF magic bytes check when sniffing is provided; otherwise allow known safe images/txt.
    if (ext === 'pdf' && headBytes && headBytes.length > 0) {
      return { safeInline: false, mimeType: 'application/octet-stream' };
    }
    return { safeInline: true, mimeType: EXTENSION_TO_SAFE_MIME[ext] };
  }

  return { safeInline: false, mimeType: 'application/octet-stream' };
}

export async function createSafeBlobUrl(
  downloaded: Blob,
  path: string,
  originalFilename?: string,
): Promise<{ objectUrl: string; safeInline: boolean; filename: string; mimeType: string }> {
  let headBytes: Uint8Array | undefined;
  try {
    const slice = downloaded.slice(0, 64);
    headBytes = new Uint8Array(await slice.arrayBuffer());
  } catch {
    headBytes = undefined;
  }
  const nameForClassify = originalFilename && originalFilename.trim() ? originalFilename.trim() : path;
  const { safeInline, mimeType } = classifyBlobForInlinePreview(downloaded.type, nameForClassify, headBytes);
  const safeBlob = downloaded.type === mimeType ? downloaded : new Blob([downloaded], { type: mimeType });
  const objectUrl = URL.createObjectURL(safeBlob);
  const filename = originalFilename?.trim() || getFileNameFromPath(path);
  blobMeta.set(objectUrl, { safeInline, filename, mimeType });
  return { objectUrl, safeInline, filename, mimeType };
}

const keyFor = (bucket: string, path: string, download?: string) =>
  `${bucket}::${path}::${download || ''}`;

export async function getSignedUrlCached(
  bucket: string,
  path: string,
  ttlSeconds: number,
  options?: { download?: string | true; originalFilename?: string },
): Promise<string | null> {
  const downloadKey =
    typeof options?.download === 'string' ? options.download : options?.download ? '1' : '';
  const key = keyFor(bucket, path, downloadKey);
  const now = Date.now();
  const hit = cache.get(key);
  // Reuse a cached URL while it has at least SAFETY_MARGIN_MS remaining to avoid expiry-at-click.
  const SAFETY_MARGIN_MS = 30_000;
  if (hit && hit.expiresAt > now + SAFETY_MARGIN_MS) {
    return hit.url;
  }
  if (hit?.url.startsWith('blob:')) {
    blobMeta.delete(hit.url);
    URL.revokeObjectURL(hit.url);
  }
  // Legacy finance documents are private objects whose historical public
  // URLs can produce a signed URL that later fails with NoSuchKey. Fetch the
  // object through the authenticated Storage API directly for a reliable
  // browser blob URL.
  if (bucket === 'documents') {
    const downloaded = await supabase.storage.from(bucket).download(path);
    if (!downloaded.error && downloaded.data) {
      const created = await createSafeBlobUrl(downloaded.data, path, options?.originalFilename);
      cache.set(key, {
        url: created.objectUrl,
        expiresAt: now + ttlSeconds * 1000,
        safeInline: created.safeInline,
        filename: created.filename,
        mimeType: created.mimeType,
      });
      return created.objectUrl;
    }
  }
  let { data, error } = await supabase.storage
    .from(bucket)
    .createSignedUrl(path, ttlSeconds, options?.download ? { download: options.download } : undefined);
  // Legacy batch-documents rows may store %-encoded paths (e.g. "PACKING%20LIST.pdf").
  // Retry once with the decoded path so double-encoding never causes a broken link.
  if ((error || !data?.signedUrl) && /%[0-9A-Fa-f]{2}/.test(path)) {
    try {
      const decodedPath = decodeURIComponent(path);
      if (decodedPath !== path) {
        const retry = await supabase.storage
          .from(bucket)
          .createSignedUrl(decodedPath, ttlSeconds, options?.download ? { download: options.download } : undefined);
        data = retry.data;
        error = retry.error;
      }
    } catch {
      // Ignore malformed percent sequences and fall through to download fallback.
    }
  }
  if (error || !data?.signedUrl) {
    // Legacy finance attachments may live in the private `documents` bucket.
    // If signing is unavailable (for example, a stale public URL), fetch the
    // exact bucket/path through the authenticated Storage client instead of
    // returning the raw public URL, which produces a misleading NoSuchKey.
    const downloaded = await supabase.storage.from(bucket).download(path);
    if (!downloaded.error && downloaded.data) {
      const created = await createSafeBlobUrl(downloaded.data, path, options?.originalFilename);
      cache.set(key, {
        url: created.objectUrl,
        expiresAt: now + ttlSeconds * 1000,
        safeInline: created.safeInline,
        filename: created.filename,
        mimeType: created.mimeType,
      });
      return created.objectUrl;
    }
    return null;
  }
  cache.set(key, {
    url: data.signedUrl,
    expiresAt: now + ttlSeconds * 1000,
    safeInline: true,
    filename: getFileNameFromPath(path),
    mimeType: '',
  });
  return data.signedUrl;
}

export function invalidateSignedUrl(bucket: string, path: string) {
  for (const key of cache.keys()) {
    if (key.startsWith(`${bucket}::${path}::`)) {
      const hit = cache.get(key);
      if (hit?.url.startsWith('blob:')) {
        blobMeta.delete(hit.url);
        URL.revokeObjectURL(hit.url);
      }
      cache.delete(key);
    }
  }
}

// Resolves a stored Supabase Storage URL (public or signed) into a fresh
// signed URL, caching the result. Returns the original URL on parse failure
// so callers preserve existing behavior.
export async function resolveStorageUrlCached(
  fileUrl: string,
  ttlSeconds: number,
  options?: { download?: string | true },
): Promise<string> {
  try {
    const parsedUrl = new URL(fileUrl);
    const storagePath = parsedUrl.pathname;
    const match = storagePath.match(/\/storage\/v1\/object\/(?:public|sign)\/([^/]+)\/(.+)/);
    const authMatch = match ? null : storagePath.match(/\/storage\/v1\/object\/([^/]+)\/(.+)/);
    const parts = match || authMatch;
    if (!parts) return fileUrl;
    const [, bucket, rawPath] = parts;
    const path = decodeURIComponent(rawPath);
    const signed = await getSignedUrlCached(bucket, path, ttlSeconds, options);
    return signed || fileUrl;
  } catch {
    return fileUrl;
  }
}

function triggerSafeDownload(url: string, filename: string): void {
  const link = document.createElement('a');
  link.href = url;
  link.download = filename || 'document';
  if (!url.startsWith('blob:')) {
    link.rel = 'noopener noreferrer';
  }
  document.body.appendChild(link);
  link.click();
  link.remove();
}

/**
 * Opens a resolved document URL in a new tab safely across browsers.
 *
 * Security invariants:
 * - Cross-origin / signed HTTPS URLs always use `noopener,noreferrer`.
 * - Same-origin `blob:` URLs cannot pass `noopener,noreferrer` in Safari/WebKit
 *   because isolating the new tab triggers `WebKitBlobResource error 1`.
 *   Instead:
 *   1. Only strictly passive, non-executable MIME types (`SAFE_INLINE_BLOB_MIME_TYPES`,
 *      verified by `classifyBlobForInlinePreview`) may be opened inline; anything
 *      else (HTML, SVG, XML, JS, unknown) is forced to download.
 *   2. After opening a safe `blob:` URL, `win.opener = null` is set immediately
 *      to sever reverse-tabnabbing access.
 */
export function openDocumentUrlSafely(url: string, fallbackFilename?: string): Window | null {
  if (url.startsWith('blob:')) {
    const meta = blobMeta.get(url);
    // Fail closed: unverified blob URLs without trusted blobMeta (or marked unsafe)
    // must download instead of opening inline in the ERP origin.
    if (!meta || !meta.safeInline) {
      triggerSafeDownload(url, fallbackFilename || meta?.filename || 'document');
      return null;
    }
    const win = window.open(url, '_blank');
    if (win) {
      try {
        win.opener = null;
      } catch {
        // Ignore if browser forbids mutating opener.
      }
    }
    return win;
  }
  return window.open(url, '_blank', 'noopener,noreferrer');
}

export async function openStorageDocument(fileUrl: string): Promise<void> {
  const resolved = await resolveStorageUrlCached(fileUrl, 3600);
  if (resolved === fileUrl && isSupabaseStorageObjectUrl(fileUrl)) {
    throw new Error('Unable to create a signed URL for this attachment.');
  }
  openDocumentUrlSafely(resolved, getFileNameFromPath(fileUrl));
}

export async function downloadStorageDocument(fileUrl: string, filename: string): Promise<void> {
  const resolved = await resolveStorageUrlCached(fileUrl, 3600, { download: filename });
  if (resolved === fileUrl && isSupabaseStorageObjectUrl(fileUrl)) {
    throw new Error('Unable to create a signed URL for this attachment.');
  }
  triggerSafeDownload(resolved, filename);
}

function isSupabaseStorageObjectUrl(fileUrl: string): boolean {
  try {
    return /\/storage\/v1\/object\/(?:public|sign)\/[^/]+\/.+/.test(new URL(fileUrl).pathname);
  } catch {
    return false;
  }
}
