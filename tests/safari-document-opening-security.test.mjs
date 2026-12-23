import assert from 'node:assert/strict';
import test from 'node:test';

// Provide minimal browser/Vite stubs so signedUrlCache.ts loads cleanly in Node.
const opened = [];
const downloaded = [];
globalThis.window = {
  open(url, target, features) {
    const win = { opener: globalThis.window, url, target, features };
    opened.push(win);
    return win;
  },
};
globalThis.document = {
  createElement() {
    return {
      href: '',
      download: '',
      rel: '',
      click() {
        downloaded.push({ href: this.href, download: this.download, rel: this.rel });
      },
      remove() {},
    };
  },
  body: {
    appendChild() {},
  },
};

const { classifyBlobForInlinePreview, openDocumentUrlSafely } = await import(
  '../src/utils/signedUrlCache.ts'
);

const enc = (s) => new TextEncoder().encode(s);

test('allows passive PDF with %PDF- magic bytes inline', () => {
  const res = classifyBlobForInlinePreview('application/pdf', 'invoices/INV-1.pdf', enc('%PDF-1.7\n'));
  assert.deepEqual(res, { safeInline: true, mimeType: 'application/pdf' });
});

test('upgrades legacy octet-stream PDF only when %PDF- magic bytes match', () => {
  assert.deepEqual(
    classifyBlobForInlinePreview('application/octet-stream', 'legacy/exp.pdf', enc('%PDF-1.4\n')),
    { safeInline: true, mimeType: 'application/pdf' },
  );
  assert.deepEqual(
    classifyBlobForInlinePreview('application/pdf', 'spoof/fake.pdf', enc('<script>alert(1)</script>')),
    { safeInline: false, mimeType: 'application/octet-stream' },
  );
});

test('blocks executable and active document types from inline blob preview', () => {
  for (const [mime, name, bytes] of [
    ['text/html', 'evil.html', enc('<html><body>x</body></html>')],
    ['image/svg+xml', 'xss.svg', enc('<svg onload=alert(1)></svg>')],
    ['application/xhtml+xml', 'doc.xhtml', enc('<?xml version="1.0"?>')],
    ['application/javascript', 'code.js', enc('alert(1)')],
    ['text/plain', 'disguised.txt', enc('<!doctype html><script>alert(1)</script>')],
    ['application/octet-stream', 'page.htm', enc('hello')],
    ['image/png', 'polyglot.svg', enc('PNG')],
    ['text/xml', 'feed.xml', enc('<?xml version="1.0"?>')],
  ]) {
    const res = classifyBlobForInlinePreview(mime, name, bytes);
    assert.equal(res.safeInline, false, `Expected ${name} (${mime}) to be blocked inline`);
    assert.equal(res.mimeType, 'application/octet-stream');
  }
});

test('allows safe passive images and plain text inline', () => {
  assert.equal(classifyBlobForInlinePreview('image/png', 'coa.png').safeInline, true);
  assert.equal(classifyBlobForInlinePreview('image/jpeg', 'receipt.jpg').safeInline, true);
  assert.equal(classifyBlobForInlinePreview('text/plain', 'notes.txt', enc('Batch notes OK')).safeInline, true);
});

test('openDocumentUrlSafely keeps noopener,noreferrer for remote HTTPS URLs', () => {
  opened.length = 0;
  downloaded.length = 0;
  openDocumentUrlSafely('https://example.supabase.co/storage/v1/object/sign/docs/a.pdf?token=x', 'a.pdf');
  assert.equal(opened.length, 1);
  assert.equal(opened[0].features, 'noopener,noreferrer');
  assert.equal(downloaded.length, 0);
});

test('openDocumentUrlSafely omits noopener on safe blob URLs and severs win.opener', () => {
  opened.length = 0;
  downloaded.length = 0;
  const win = openDocumentUrlSafely('blob:http://localhost:5100/safe-uuid', 'invoice.pdf');
  assert.equal(opened.length, 1);
  assert.equal(opened[0].features, undefined);
  assert.equal(win.opener, null);
  assert.equal(downloaded.length, 0);
});

test('openDocumentUrlSafely forces download for dangerous blob URLs instead of window.open', () => {
  opened.length = 0;
  downloaded.length = 0;
  const win = openDocumentUrlSafely('blob:http://localhost:5100/evil-uuid', 'report.html');
  assert.equal(win, null);
  assert.equal(opened.length, 0);
  assert.equal(downloaded.length, 1);
  assert.equal(downloaded[0].download, 'report.html');
});
