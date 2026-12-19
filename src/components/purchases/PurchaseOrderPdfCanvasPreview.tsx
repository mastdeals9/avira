import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Loader2 } from 'lucide-react';

export interface PurchaseOrderPdfCanvasPreviewProps {
  bytes: Uint8Array;
  fileName: string;
}

/**
 * Renders every page of a validated PDF byte array onto <canvas> elements using PDF.js.
 * Works reliably in Safari/WebKit, Chrome, Firefox, and Edge without relying on
 * browser-native blob: iframe/object PDF plugins (avoids WebKitBlobResource error 1).
 */
export function PurchaseOrderPdfCanvasPreview({
  bytes,
  fileName,
}: PurchaseOrderPdfCanvasPreviewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pageCount, setPageCount] = useState(0);

  useEffect(() => {
    let cancelled = false;

    const renderPdf = async () => {
      setLoading(true);
      setError(null);
      setPageCount(0);

      const container = containerRef.current;
      if (container) {
        container.innerHTML = '';
      }

      try {
        const pdfjsLib = await import('pdfjs-dist/legacy/build/pdf.mjs');
        pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
          'pdfjs-dist/legacy/build/pdf.worker.min.mjs',
          import.meta.url
        ).toString();

        // Pass a copy because PDF.js transfers the buffer to its worker
        const copy = new Uint8Array(bytes.length);
        copy.set(bytes);

        const pdf = await pdfjsLib.getDocument({ data: copy }).promise;
        if (cancelled) {
          void pdf.destroy();
          return;
        }

        setPageCount(pdf.numPages);
        const target = containerRef.current;
        if (!target) {
          void pdf.destroy();
          return;
        }

        const availableWidth = Math.max(320, (target.clientWidth || 520) - 24);

        for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
          if (cancelled) break;
          const page = await pdf.getPage(pageNumber);
          const unscaled = page.getViewport({ scale: 1 });
          const dpr = Math.min(window.devicePixelRatio || 1, 2);
          const fitScale = availableWidth / unscaled.width;
          const viewport = page.getViewport({ scale: fitScale * dpr });

          const canvas = document.createElement('canvas');
          canvas.width = Math.ceil(viewport.width);
          canvas.height = Math.ceil(viewport.height);
          canvas.style.width = `${Math.ceil(unscaled.width * fitScale)}px`;
          canvas.style.height = `${Math.ceil(unscaled.height * fitScale)}px`;
          canvas.className = 'block mx-auto bg-white shadow-sm border border-gray-200 mb-3 rounded-sm';

          const ctx = canvas.getContext('2d');
          if (!ctx) {
            throw new Error('Could not initialize 2D canvas context for PDF preview.');
          }

          await page.render({ canvasContext: ctx, viewport }).promise;
          if (!cancelled) {
            target.appendChild(canvas);
          }
        }

        void pdf.destroy();
      } catch (err: unknown) {
        if (!cancelled) {
          const msg = err instanceof Error ? err.message : 'Failed to render PDF preview.';
          setError(msg);
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };

    void renderPdf();

    return () => {
      cancelled = true;
    };
  }, [bytes, fileName]);

  return (
    <div className="relative flex-1 overflow-y-auto bg-gray-100 p-3 min-h-[380px]">
      {loading && (
        <div className="flex items-center justify-center gap-2 py-12 text-xs text-gray-600">
          <Loader2 className="w-4 h-4 animate-spin" />
          <span>Rendering {fileName}…</span>
        </div>
      )}
      {error && (
        <div className="flex flex-col items-center justify-center gap-1 py-10 px-4 text-xs text-red-700 text-center">
          <AlertTriangle className="w-5 h-5" />
          <span className="font-medium">Unable to render PDF preview</span>
          <span>{error}</span>
        </div>
      )}
      <div ref={containerRef} className={error ? 'hidden' : 'block'} />
      {!loading && !error && pageCount > 0 && (
        <div className="text-center text-[10px] text-gray-500 pb-1">
          {pageCount} page{pageCount === 1 ? '' : 's'}
        </div>
      )}
    </div>
  );
}
