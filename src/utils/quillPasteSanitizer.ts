import DOMPurify from 'dompurify';

const FORBIDDEN_PASTE_TAGS = [
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'svg',
  'math',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'meta',
  'link',
  'base',
];

const FORBIDDEN_PASTE_ATTRS = [
  'onerror',
  'onload',
  'onclick',
  'ondblclick',
  'onmouseover',
  'onmouseenter',
  'onmouseleave',
  'onfocus',
  'onblur',
  'onchange',
  'onsubmit',
  'srcdoc',
  'formaction',
  'xlink:href',
];

// Allow safe web/email/anchor/relative URLs and raster data-URI images; block javascript:, vbscript:, data:text/html, etc.
const SAFE_EMAIL_URI_REGEXP =
  /^(?:(?:https?|mailto|tel):|data:image\/(?:png|jpeg|jpg|gif|webp);base64,|#|\/)/i;

/**
 * Sanitizes untrusted clipboard or editor HTML with DOMPurify before it ever
 * reaches Quill's clipboard/HTML parser.
 */
export function sanitizeQuillHtml(rawHtml: string): string {
  if (!rawHtml) return '';
  return DOMPurify.sanitize(rawHtml, {
    FORBID_TAGS: FORBIDDEN_PASTE_TAGS,
    FORBID_ATTR: FORBIDDEN_PASTE_ATTRS,
    ADD_ATTR: ['target'],
    ALLOW_DATA_ATTR: false,
    ALLOWED_URI_REGEXP: SAFE_EMAIL_URI_REGEXP,
  });
}

export interface QuillLikeEditor {
  getSelection: (focus?: boolean) => { index: number; length: number } | null;
  getLength: () => number;
  updateContents: (delta: any, source?: string) => void;
  setSelection: (index: number, length?: number, source?: string) => void;
  insertText: (index: number, text: string, source?: string) => void;
  clipboard: {
    convert: (
      input: string | { html?: string; text?: string }
    ) => { length: () => number };
  };
  constructor: {
    import: (name: string) => new () => {
      retain: (n: number) => any;
      delete: (n: number) => any;
      concat: (other: any) => any;
    };
  };
  root: { innerHTML: string };
}

/**
 * Inserts sanitized clipboard HTML into a Quill instance using Quill's
 * supported clipboard.convert + updateContents API (never dangerouslyPasteHTML).
 */
export function pasteSanitizedHtmlIntoQuill(
  quill: QuillLikeEditor,
  rawHtml: string,
  plainText = ''
): string {
  const sanitizedHtml = sanitizeQuillHtml(rawHtml);
  const range = quill.getSelection(true) || {
    index: Math.max(0, quill.getLength() - 1),
    length: 0,
  };
  const Delta = quill.constructor.import('delta');

  if (sanitizedHtml.trim()) {
    const pastedDelta = quill.clipboard.convert({
      html: sanitizedHtml,
      text: plainText,
    });
    const delta = new Delta()
      .retain(range.index)
      .delete(range.length)
      .concat(pastedDelta);
    quill.updateContents(delta, 'user');
    quill.setSelection(range.index + pastedDelta.length(), 0, 'silent');
  } else if (plainText) {
    const delta = new Delta().retain(range.index).delete(range.length);
    quill.updateContents(delta, 'user');
    quill.insertText(range.index, plainText, 'user');
    quill.setSelection(range.index + plainText.length, 0, 'silent');
  }

  return sanitizeQuillHtml(quill.root.innerHTML);
}
