import React, { useEffect, useRef, useState, useCallback } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  ChevronLeft,
  ChevronRight,
  ZoomIn,
  ZoomOut,
  Maximize,
  Loader2,
  AlertCircle,
  FileText
} from 'lucide-react';
import { getCachedDocumentBinary, loadDocumentBinary } from '../../utils/documentBinaryCache';

// Local bundled Vite worker (zero external CDNs)
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface PdfCanvasViewerProps {
  docId?: string;
  updatedAt?: string;
  rawBase64?: string;
  viewUrl?: string;
  fileName: string;
  isFullscreen?: boolean;
}

interface PdfPageCanvasProps {
  pdfDoc: pdfjsLib.PDFDocumentProxy;
  pageNumber: number;
  totalPages: number;
  zoomScale: number;
  fitWidthPx: number;
  onBecameVisible?: (pageNum: number) => void;
  registerPageEl: (pageNum: number, el: HTMLDivElement | null) => void;
}

const PdfPageCanvas: React.FC<PdfPageCanvasProps> = React.memo(
  ({ pdfDoc, pageNumber, totalPages, zoomScale, fitWidthPx, onBecameVisible, registerPageEl }) => {
    const wrapperRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const renderTaskRef = useRef<pdfjsLib.RenderTask | null>(null);
    const [shouldRender, setShouldRender] = useState<boolean>(pageNumber <= 2);
    const [pageDims, setPageDims] = useState<{ width: number; height: number } | null>(null);

    const setRefs = useCallback(
      (el: HTMLDivElement | null) => {
        wrapperRef.current = el;
        registerPageEl(pageNumber, el);
      },
      [pageNumber, registerPageEl]
    );

    useEffect(() => {
      const el = wrapperRef.current;
      if (!el || typeof IntersectionObserver === 'undefined') {
        setShouldRender(true);
        return;
      }

      const observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting) {
              setShouldRender(true);
              if (entry.intersectionRatio >= 0.3 && onBecameVisible) {
                onBecameVisible(pageNumber);
              }
            } else if (totalPages > 18 && pageNumber > 2) {
              setShouldRender(false);
            }
          }
        },
        {
          rootMargin: totalPages > 18 ? '550px 0px' : '800px 0px',
          threshold: [0.01, 0.3, 0.65]
        }
      );

      observer.observe(el);
      return () => observer.disconnect();
    }, [pageNumber, totalPages, onBecameVisible]);

    useEffect(() => {
      if (!shouldRender) {
        const canvas = canvasRef.current;
        if (canvas && canvas.width > 0) {
          canvas.width = 0;
          canvas.height = 0;
        }
        return;
      }
      let cancelled = false;

      const renderPage = async () => {
        try {
          const page = await pdfDoc.getPage(pageNumber);
          if (cancelled) return;

          const baseViewport = page.getViewport({ scale: 1 });
          const targetContainerWidth = Math.max(260, fitWidthPx - 32);
          const autoFitScale = targetContainerWidth / baseViewport.width;
          const effectiveScale = Math.max(0.35, Math.min(4, autoFitScale * zoomScale));
          const viewport = page.getViewport({ scale: effectiveScale });
          const outputScale = Math.max(1, Math.min(window.devicePixelRatio || 1, 3));

          if (!cancelled) {
            setPageDims({
              width: Math.floor(viewport.width),
              height: Math.floor(viewport.height)
            });
          }

          const canvas = canvasRef.current;
          if (!canvas || cancelled) return;
          const ctx = canvas.getContext('2d');
          if (!ctx) return;

          if (renderTaskRef.current) {
            try {
              renderTaskRef.current.cancel();
            } catch {}
            renderTaskRef.current = null;
          }

          canvas.width = Math.floor(viewport.width * outputScale);
          canvas.height = Math.floor(viewport.height * outputScale);
          canvas.style.width = `${Math.floor(viewport.width)}px`;
          canvas.style.height = `${Math.floor(viewport.height)}px`;

          const transform = outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : undefined;
          const renderTask = page.render({
            canvasContext: ctx,
            canvas,
            transform,
            viewport
          });
          renderTaskRef.current = renderTask;
          await renderTask.promise;
        } catch (err: any) {
          if (err?.name !== 'RenderingCancelledException') {
            console.error(`[Visor PDF] Error renderizando página ${pageNumber}:`, err);
          }
        }
      };

      void renderPage();

      return () => {
        cancelled = true;
        if (renderTaskRef.current) {
          try {
            renderTaskRef.current.cancel();
          } catch {}
          renderTaskRef.current = null;
        }
      };
    }, [pdfDoc, pageNumber, zoomScale, fitWidthPx, shouldRender]);

    return (
      <div
        ref={setRefs}
        data-pdf-page={pageNumber}
        className="mx-auto bg-white shadow-md border border-slate-300/80 rounded-lg overflow-hidden flex items-center justify-center relative"
        style={{
          width: pageDims ? `${pageDims.width}px` : '100%',
          maxWidth: '100%',
          minHeight: pageDims ? `${pageDims.height}px` : '380px'
        }}
      >
        {!shouldRender && (
          <div className="text-xs text-slate-400 font-medium py-12">
            Página {pageNumber}
          </div>
        )}
        <canvas ref={canvasRef} className="block max-w-full h-auto" />
        <span className="absolute bottom-2 right-2 px-2 py-0.5 rounded bg-slate-900/70 text-white text-[10px] font-bold tabular-nums pointer-events-none">
          Pág. {pageNumber}
        </span>
      </div>
    );
  }
);

export const PdfCanvasViewer: React.FC<PdfCanvasViewerProps> = ({
  docId,
  updatedAt,
  rawBase64,
  viewUrl,
  fileName,
  isFullscreen = false
}) => {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const pageElementsRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const hasSyncCache = Boolean(getCachedDocumentBinary(docId, updatedAt) || rawBase64);

  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState<number>(0);
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [zoomScale, setZoomScale] = useState<number>(1);
  const [containerWidth, setContainerWidth] = useState<number>(820);
  const [isLoading, setIsLoading] = useState<boolean>(!hasSyncCache);
  const [loadError, setLoadError] = useState<string | null>(null);

  const registerPageEl = useCallback((pageNum: number, el: HTMLDivElement | null) => {
    if (el) {
      pageElementsRef.current.set(pageNum, el);
    } else {
      pageElementsRef.current.delete(pageNum);
    }
  }, []);

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const updateWidth = () => {
      const w = el.clientWidth;
      if (w > 0) setContainerWidth(w);
    };
    updateWidth();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(updateWidth);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', updateWidth);
    return () => window.removeEventListener('resize', updateWidth);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;
    let loadedProxy: pdfjsLib.PDFDocumentProxy | null = null;

    const cachedImmediate = getCachedDocumentBinary(docId, updatedAt);
    setIsLoading(!cachedImmediate && !rawBase64);
    setLoadError(null);
    setPdfDoc(null);
    setNumPages(0);
    setCurrentPage(1);

    const loadPdf = async () => {
      try {
        const loaded = cachedImmediate
          ? cachedImmediate
          : await loadDocumentBinary({
              id: docId || '',
              name: fileName,
              mimeType: 'application/pdf',
              rawBase64,
              updatedAt,
              viewUrl
            });

        if (cancelled) return;
        if (!loaded || loaded.buffer.byteLength === 0) {
          setLoadError('Documento PDF no disponible en el servidor.');
          setIsLoading(false);
          return;
        }

        // Pass a fresh slice so pdf.js worker transfer never detaches the cached Map ArrayBuffer
        const workerCopy = new Uint8Array(loaded.buffer.slice(0));
        loadingTask = pdfjsLib.getDocument({
          data: workerCopy,
          disableAutoFetch: false,
          disableStream: false
        });

        const docProxy = await loadingTask.promise;
        if (cancelled) {
          try {
            void docProxy.cleanup();
            void loadingTask.destroy();
          } catch {}
          return;
        }
        loadedProxy = docProxy;
        setPdfDoc(docProxy);
        setNumPages(docProxy.numPages || 1);
        setIsLoading(false);
      } catch (err: any) {
        if (!cancelled) {
          console.error(`[Visor PDF] Error procesando "${fileName}":`, err?.message || err);
          setLoadError(err?.message || 'Error al procesar el documento PDF.');
          setIsLoading(false);
        }
      }
    };

    void loadPdf();

    return () => {
      cancelled = true;
      if (loadedProxy) {
        try {
          void loadedProxy.cleanup();
        } catch {}
      }
      if (loadingTask) {
        try {
          void loadingTask.destroy();
        } catch {}
      }
    };
  }, [docId, updatedAt, rawBase64, viewUrl, fileName]);

  const scrollToPage = useCallback((targetPage: number) => {
    const clamped = Math.max(1, Math.min(numPages || 1, targetPage));
    setCurrentPage(clamped);
    const el = pageElementsRef.current.get(clamped);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [numPages]);

  const handleZoomOut = () => setZoomScale((z) => Math.max(0.5, Number((z - 0.15).toFixed(2))));
  const handleZoomIn = () => setZoomScale((z) => Math.min(2.8, Number((z + 0.15).toFixed(2))));
  const handleFitWidth = () => setZoomScale(1);

  return (
    <div
      className={`w-full flex flex-col bg-slate-200/80 ${
        isFullscreen ? 'flex-1 min-h-[75vh]' : 'h-[74vh] min-h-[460px]'
      }`}
    >
      <div className="px-3 py-2 bg-slate-800 text-white flex flex-wrap items-center justify-between gap-2 border-b border-slate-700 shrink-0">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={currentPage <= 1 || !pdfDoc}
            onClick={() => scrollToPage(currentPage - 1)}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-700 hover:bg-slate-600 disabled:opacity-40 text-xs font-semibold cursor-pointer"
            title="Página anterior"
          >
            <ChevronLeft className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Anterior</span>
          </button>

          <span className="px-2.5 py-1 rounded-lg bg-slate-900 text-xs font-bold tabular-nums border border-slate-700">
            Página {currentPage} / {numPages || '—'}
          </span>

          <button
            type="button"
            disabled={currentPage >= numPages || !pdfDoc}
            onClick={() => scrollToPage(currentPage + 1)}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-700 hover:bg-slate-600 disabled:opacity-40 text-xs font-semibold cursor-pointer"
            title="Página siguiente"
          >
            <span className="hidden sm:inline">Siguiente</span>
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            onClick={handleZoomOut}
            className="p-1.5 rounded-lg bg-slate-700 hover:bg-slate-600 text-white cursor-pointer"
            title="Alejar zoom"
          >
            <ZoomOut className="w-4 h-4" />
          </button>
          <span className="px-2 py-1 rounded-lg bg-slate-900 text-xs font-bold tabular-nums min-w-[52px] text-center border border-slate-700">
            {Math.round(zoomScale * 100)}%
          </span>
          <button
            type="button"
            onClick={handleZoomIn}
            className="p-1.5 rounded-lg bg-slate-700 hover:bg-slate-600 text-white cursor-pointer"
            title="Acercar zoom"
          >
            <ZoomIn className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={handleFitWidth}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-700 hover:bg-slate-600 text-xs font-semibold cursor-pointer"
            title="Ajustar al ancho de pantalla"
          >
            <Maximize className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Ajustar</span>
          </button>
        </div>
      </div>

      <div
        ref={scrollContainerRef}
        className="flex-1 overflow-auto overscroll-contain p-3 sm:p-5 space-y-4 excel-precision-scroll"
      >
        {isLoading && !pdfDoc ? (
          <div className="h-full min-h-[300px] flex flex-col items-center justify-center gap-2.5 text-slate-700 text-xs font-semibold">
            <Loader2 className="w-7 h-7 animate-spin text-emerald-600" />
            <span>Abriendo "{fileName}"...</span>
          </div>
        ) : loadError && !pdfDoc ? (
          <div className="h-full min-h-[240px] flex flex-col items-center justify-center gap-2 text-center p-6">
            <AlertCircle className="w-6 h-6 text-rose-500" />
            <p className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
              <FileText className="w-4 h-4 text-rose-600" />
              <span>{fileName}</span>
            </p>
            <p className="text-xs text-slate-500">{loadError}</p>
          </div>
        ) : pdfDoc ? (
          Array.from({ length: numPages }, (_, idx) => idx + 1).map((pageNum) => (
            <PdfPageCanvas
              key={pageNum}
              pdfDoc={pdfDoc}
              pageNumber={pageNum}
              totalPages={numPages}
              zoomScale={zoomScale}
              fitWidthPx={containerWidth}
              onBecameVisible={setCurrentPage}
              registerPageEl={registerPageEl}
            />
          ))
        ) : null}
      </div>
    </div>
  );
};
