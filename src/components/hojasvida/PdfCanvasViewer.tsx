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
  FileText,
  Download,
  ExternalLink
} from 'lucide-react';
import { base64ToUint8Array } from '../../utils/excelEngine';

// Configure bundled local Vite worker so PDFs process cleanly off the main thread
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface PdfCanvasViewerProps {
  rawBase64?: string;
  viewUrl?: string;
  fileName: string;
  isFullscreen?: boolean;
  onManualDownload?: () => void;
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
    // Progressive/lazy: render visible page 1 immediately, others lazily via IntersectionObserver
    const [shouldRender, setShouldRender] = useState<boolean>(pageNumber === 1);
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
            } else if (totalPages > 12 && pageNumber > 1) {
              // Release off-screen page canvases on heavy multi-page PDFs to save mobile RAM
              setShouldRender(false);
            }
          }
        },
        {
          rootMargin: totalPages > 12 ? '350px 0px' : '500px 0px',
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
          const outputScale = Math.min(window.devicePixelRatio || 1, 2);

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
            console.warn(`Error renderizando página PDF ${pageNumber}:`, err);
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
  rawBase64,
  viewUrl,
  fileName,
  isFullscreen = false,
  onManualDownload
}) => {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const pageElementsRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [numPages, setNumPages] = useState<number>(0);
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [zoomScale, setZoomScale] = useState<number>(1);
  const [containerWidth, setContainerWidth] = useState<number>(820);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [loadProgressPct, setLoadProgressPct] = useState<number | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const registerPageEl = useCallback((pageNum: number, el: HTMLDivElement | null) => {
    if (el) {
      pageElementsRef.current.set(pageNum, el);
    } else {
      pageElementsRef.current.delete(pageNum);
    }
  }, []);

  // Measure container width responsively so Fit Width adapts cleanly on mobile and desktop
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

  // Load PDF cleanly via binary stream (fetch -> blob -> ObjectURL) with generous timeout and zero size limits
  useEffect(() => {
    let cancelled = false;
    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;
    let loadedProxy: pdfjsLib.PDFDocumentProxy | null = null;
    let activeObjectUrl: string | null = null;
    const controller = new AbortController();
    const fetchTimeoutId = setTimeout(() => {
      try {
        controller.abort();
      } catch {}
    }, 300000); // 5 minutes for extra-heavy PDFs

    setIsLoading(true);
    setLoadProgressPct(null);
    setLoadError(null);
    setPdfDoc(null);
    setBlobUrl(null);
    setNumPages(0);
    setCurrentPage(1);

    const loadPdf = async () => {
      try {
        if (rawBase64) {
          const bytes = base64ToUint8Array(rawBase64);
          const safeBuf = new Uint8Array(bytes.byteLength);
          safeBuf.set(bytes);
          const blob = new Blob([safeBuf], { type: 'application/pdf' });
          activeObjectUrl = URL.createObjectURL(blob);
        } else if (viewUrl) {
          const resp = await fetch(viewUrl, {
            cache: 'no-store',
            signal: controller.signal
          });
          if (!resp.ok) {
            throw new Error(`HTTP ${resp.status}`);
          }
          const blob = await resp.blob();
          if (cancelled) return;
          const pdfBlob =
            blob.type && blob.type.toLowerCase().includes('pdf')
              ? blob
              : new Blob([blob], { type: 'application/pdf' });
          activeObjectUrl = URL.createObjectURL(pdfBlob);
        } else {
          throw new Error('No se encontró contenido binario para este PDF.');
        }

        if (cancelled) {
          if (activeObjectUrl) URL.revokeObjectURL(activeObjectUrl);
          return;
        }

        setBlobUrl(activeObjectUrl);
        loadingTask = pdfjsLib.getDocument({
          url: activeObjectUrl,
          disableAutoFetch: false,
          disableStream: false
        });

        loadingTask.onProgress = (progressData: { loaded?: number; total?: number }) => {
          if (cancelled) return;
          if (progressData?.total && progressData.total > 0 && typeof progressData.loaded === 'number') {
            setLoadProgressPct(Math.min(99, Math.round((progressData.loaded / progressData.total) * 100)));
          }
        };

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
          console.error('Error cargando PDF en visor integrado:', err);
          setLoadError('No fue posible renderizar el PDF dentro del visor embebido.');
          setIsLoading(false);
        }
      } finally {
        clearTimeout(fetchTimeoutId);
      }
    };

    void loadPdf();

    return () => {
      cancelled = true;
      clearTimeout(fetchTimeoutId);
      try {
        controller.abort();
      } catch {}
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
      if (activeObjectUrl) {
        URL.revokeObjectURL(activeObjectUrl);
      }
    };
  }, [rawBase64, viewUrl]);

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
      {/* Barra fija de navegación, zoom y respaldo nativo */}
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

          {blobUrl && (
            <a
              href={blobUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-700/90 hover:bg-slate-600 text-slate-100 text-xs font-medium border border-slate-600 transition-colors"
              title="Abrir este documento en el visor nativo del dispositivo"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span className="hidden md:inline">Abrir en visor nativo</span>
              <span className="md:hidden">Visor nativo</span>
            </a>
          )}
        </div>
      </div>

      {/* Área scrollable con páginas renderizadas progresivamente en Canvas */}
      <div
        ref={scrollContainerRef}
        className="flex-1 overflow-auto overscroll-contain p-3 sm:p-5 space-y-4 excel-precision-scroll"
      >
        {isLoading ? (
          <div className="h-full min-h-[300px] flex flex-col items-center justify-center gap-2.5 text-slate-700 text-xs font-semibold">
            <Loader2 className="w-7 h-7 animate-spin text-emerald-600" />
            <span>
              Cargando "{fileName}"{loadProgressPct !== null ? ` (${loadProgressPct}%)` : '...'}
            </span>
          </div>
        ) : loadError || !pdfDoc ? (
          <div className="h-full min-h-[300px] flex flex-col items-center justify-center gap-3 text-center p-6">
            <div className="w-12 h-12 rounded-2xl bg-rose-100 text-rose-600 flex items-center justify-center">
              <AlertCircle className="w-6 h-6" />
            </div>
            <div className="space-y-1 max-w-sm">
              <p className="text-sm font-bold text-slate-900 flex items-center justify-center gap-1.5">
                <FileText className="w-4 h-4 text-rose-600" />
                <span>{fileName}</span>
              </p>
              <p className="text-xs text-slate-600">{loadError || 'No se pudo cargar este documento PDF.'}</p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2">
              {blobUrl && (
                <a
                  href={blobUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-900 text-white text-xs font-bold"
                >
                  <ExternalLink className="w-4 h-4" />
                  <span>Abrir en visor nativo</span>
                </a>
              )}
              {onManualDownload && (
                <button
                  type="button"
                  onClick={onManualDownload}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer"
                >
                  <Download className="w-4 h-4" />
                  <span>Descargar PDF manualmente</span>
                </button>
              )}
            </div>
          </div>
        ) : (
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
        )}
      </div>
    </div>
  );
};
