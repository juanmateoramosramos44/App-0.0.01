import React, { useEffect, useRef, useState, useCallback, useMemo } from 'react';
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
  Upload,
  Download,
  Monitor,
  Layers
} from 'lucide-react';
import { computeDocVersionKey, getCachedDocumentBinary, loadDocumentBinaryDetailed } from '../../utils/documentBinaryCache';

// Local bundled Vite worker (zero external CDNs)
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface PdfCanvasViewerProps {
  docId?: string;
  storedFileId?: string;
  updatedAt?: string;
  sha256?: string;
  version?: number;
  rawBase64?: string;
  viewUrl?: string;
  fileName: string;
  isFullscreen?: boolean;
  isConvertedPreview?: boolean;
  sheetNames?: string[];
  downloadLabel?: string;
  onDownloadOriginal?: () => void;
  onConversionUnavailable?: () => void;
  onReplaceMissingFile?: (file: File) => Promise<void> | void;
}

interface PdfPageCanvasProps {
  pdfDoc: pdfjsLib.PDFDocumentProxy;
  pageNumber: number;
  totalPages: number;
  zoomScale: number;
  fitWidthPx: number;
  onBecameVisible?: (pageNum: number) => void;
  onRenderFailed?: (pageNum: number, reason: string) => void;
  registerPageEl: (pageNum: number, el: HTMLDivElement | null) => void;
}

const MAX_CANVAS_PIXELS = 16_000_000;

const PdfPageCanvas: React.FC<PdfPageCanvasProps> = React.memo(
  ({
    pdfDoc,
    pageNumber,
    totalPages,
    zoomScale,
    fitWidthPx,
    onBecameVisible,
    onRenderFailed,
    registerPageEl
  }) => {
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
      if (fitWidthPx <= 40) return;

      let cancelled = false;

      const renderPage = async () => {
        try {
          const page = await pdfDoc.getPage(pageNumber);
          if (cancelled) return;

          const baseViewport = page.getViewport({ scale: 1 });
          const targetContainerWidth = Math.max(240, fitWidthPx - 32);
          const autoFitScale = targetContainerWidth / Math.max(1, baseViewport.width);
          const effectiveScale = Math.max(0.35, Math.min(4, autoFitScale * zoomScale));
          const viewport = page.getViewport({ scale: effectiveScale });

          const rawOutputScale = Math.max(1, Math.min(window.devicePixelRatio || 1, 2));
          const cssPixelArea = Math.max(1, viewport.width * viewport.height);
          const maxScaleForGpu = Math.sqrt(MAX_CANVAS_PIXELS / cssPixelArea);
          const outputScale = Math.max(0.5, Math.min(rawOutputScale, maxScaleForGpu));

          const cssW = Math.max(1, Math.floor(viewport.width));
          const cssH = Math.max(1, Math.floor(viewport.height));

          if (!cancelled) {
            setPageDims({ width: cssW, height: cssH });
          }

          const canvas = canvasRef.current;
          if (!canvas || cancelled) return;
          const ctx = canvas.getContext('2d', { alpha: false });
          if (!ctx) return;

          if (renderTaskRef.current) {
            try {
              renderTaskRef.current.cancel();
            } catch {}
            renderTaskRef.current = null;
          }

          const pxW = Math.max(1, Math.floor(viewport.width * outputScale));
          const pxH = Math.max(1, Math.floor(viewport.height * outputScale));
          canvas.width = pxW;
          canvas.height = pxH;
          canvas.style.width = `${cssW}px`;
          canvas.style.height = `${cssH}px`;

          ctx.save();
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.restore();

          const transform = outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : undefined;
          const renderTask = page.render({
            canvasContext: ctx,
            canvas,
            transform,
            viewport
          });
          renderTaskRef.current = renderTask;
          await renderTask.promise;

          if (!cancelled && (canvas.width === 0 || canvas.height === 0)) {
            onRenderFailed?.(pageNumber, 'Canvas con dimensiones vacías');
          }
        } catch (err: any) {
          if (err?.name !== 'RenderingCancelledException' && !cancelled) {
            const msg = err?.message || 'Error renderizando página PDF';
            console.error(`[Visor PDF] Error renderizando página ${pageNumber}:`, err);
            onRenderFailed?.(pageNumber, msg);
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
    }, [pdfDoc, pageNumber, zoomScale, fitWidthPx, shouldRender, onRenderFailed]);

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
        <canvas ref={canvasRef} className="block max-w-full h-auto bg-white" />
        <span className="absolute bottom-2 right-2 px-2 py-0.5 rounded bg-slate-900/70 text-white text-[10px] font-bold tabular-nums pointer-events-none">
          Pág. {pageNumber}
        </span>
      </div>
    );
  }
);

export const PdfCanvasViewer: React.FC<PdfCanvasViewerProps> = ({
  docId,
  storedFileId,
  updatedAt,
  sha256,
  version,
  rawBase64,
  viewUrl,
  fileName,
  isFullscreen = false,
  isConvertedPreview = false,
  sheetNames,
  downloadLabel,
  onDownloadOriginal,
  onConversionUnavailable,
  onReplaceMissingFile
}) => {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const pageElementsRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const replaceInputRef = useRef<HTMLInputElement | null>(null);
  const docVersionKey = computeDocVersionKey({ sha256, version, updatedAt });
  const hasSyncCache = !isConvertedPreview && Boolean(getCachedDocumentBinary(docId, docVersionKey) || rawBase64);

  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [pdfBlobUrl, setPdfBlobUrl] = useState<string | null>(null);
  const [numPages, setNumPages] = useState<number>(0);
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [zoomScale, setZoomScale] = useState<number>(1);
  const [containerWidth, setContainerWidth] = useState<number>(0);
  const [isLoading, setIsLoading] = useState<boolean>(!hasSyncCache);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isMissingInServer, setIsMissingInServer] = useState<boolean>(false);
  const [isReplacing, setIsReplacing] = useState<boolean>(false);
  const [useNativeFallback, setUseNativeFallback] = useState<boolean>(false);
  const [renderFallbackNotice, setRenderFallbackNotice] = useState<string | null>(null);

  const directHttpViewUrl = useMemo(() => {
    if (viewUrl) return viewUrl;
    const targetId = storedFileId || docId;
    if (!targetId) return '';
    const vParam = docVersionKey ? `?v=${encodeURIComponent(docVersionKey)}` : '';
    return `/api/archivos/${encodeURIComponent(targetId)}/ver${vParam}`;
  }, [viewUrl, storedFileId, docId, docVersionKey]);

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
      const w = Math.floor(el.clientWidth || el.getBoundingClientRect().width || 0);
      if (w > 40) setContainerWidth(w);
    };
    updateWidth();
    const rafId = requestAnimationFrame(updateWidth);
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(updateWidth);
      ro.observe(el);
      return () => {
        cancelAnimationFrame(rafId);
        ro.disconnect();
      };
    }
    window.addEventListener('resize', updateWidth);
    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('resize', updateWidth);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;
    let loadedProxy: pdfjsLib.PDFDocumentProxy | null = null;
    let createdBlobUrl: string | null = null;

    const cachedImmediate = isConvertedPreview ? null : getCachedDocumentBinary(docId, docVersionKey);
    setIsLoading(!cachedImmediate && (isConvertedPreview || !rawBase64));
    setLoadError(null);
    setIsMissingInServer(false);
    setUseNativeFallback(false);
    setRenderFallbackNotice(null);
    setPdfDoc(null);
    setPdfBlobUrl(null);
    setNumPages(0);
    setCurrentPage(1);

    const loadPdf = async () => {
      try {
        let bufferToRender: ArrayBuffer | null = cachedImmediate ? cachedImmediate.buffer : null;
        if (isConvertedPreview && directHttpViewUrl) {
          const previewRes = await fetch(directHttpViewUrl, { credentials: 'same-origin' });
          if (cancelled) return;
          if (previewRes.status === 404 || previewRes.status === 410) {
            setIsMissingInServer(true);
            setLoadError('Archivo no encontrado en el servidor');
            setIsLoading(false);
            return;
          }
          const cType = (previewRes.headers.get('content-type') || '').toLowerCase();
          if (cType.includes('application/json')) {
            if (onConversionUnavailable) {
              onConversionUnavailable();
              return;
            }
            setLoadError('Vista previa PDF no disponible; usando visor alternativo.');
            setIsLoading(false);
            return;
          }
          if (!previewRes.ok) {
            if (onConversionUnavailable) {
              onConversionUnavailable();
              return;
            }
            setLoadError('No se pudo cargar la vista previa PDF.');
            setIsLoading(false);
            return;
          }
          bufferToRender = await previewRes.arrayBuffer();
        } else if (!bufferToRender) {
          const loadResult = await loadDocumentBinaryDetailed({
            id: docId || '',
            storedFileId,
            name: fileName,
            mimeType: 'application/pdf',
            rawBase64,
            updatedAt,
            sha256,
            version,
            viewUrl: directHttpViewUrl || viewUrl
          });
          if (cancelled) return;
          if (loadResult.status === 'missing') {
            setIsMissingInServer(true);
            setLoadError('Archivo no encontrado en el servidor');
            setIsLoading(false);
            return;
          }
          if (loadResult.status === 'error' || loadResult.data.buffer.byteLength === 0) {
            if (directHttpViewUrl && loadResult.status === 'error') {
              setUseNativeFallback(true);
              setRenderFallbackNotice('Mostrando PDF mediante visor nativo del navegador.');
              setIsLoading(false);
              return;
            }
            setLoadError(loadResult.status === 'error' ? loadResult.message : 'Documento PDF vacío o dañado.');
            setIsLoading(false);
            return;
          }
          bufferToRender = loadResult.data.buffer;
        }

        if (cancelled) return;
        if (!bufferToRender || bufferToRender.byteLength === 0) {
          setIsMissingInServer(true);
          setLoadError('Archivo no encontrado en el servidor');
          setIsLoading(false);
          return;
        }

        try {
          createdBlobUrl = URL.createObjectURL(new Blob([bufferToRender], { type: 'application/pdf' }));
          if (!cancelled) setPdfBlobUrl(createdBlobUrl);
        } catch {}

        // Pass a fresh slice so pdf.js worker transfer never detaches the cached Map ArrayBuffer
        const workerCopy = new Uint8Array(bufferToRender.slice(0));
        loadingTask = pdfjsLib.getDocument({
          data: workerCopy,
          cMapUrl: '/pdfjs/cmaps/',
          cMapPacked: true,
          standardFontDataUrl: '/pdfjs/standard_fonts/',
          useSystemFonts: true,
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
          // Fallback automático al visor nativo (<object data={blobUrl || directHttpViewUrl}>) para PDFs escaneados complejos
          if (createdBlobUrl || directHttpViewUrl) {
            setUseNativeFallback(true);
            setRenderFallbackNotice('PDF escaneado o complejo: activado visor nativo de respaldo.');
            setLoadError(null);
          } else {
            setLoadError(err?.message || 'Error al procesar el documento PDF.');
          }
          setIsLoading(false);
        }
      }
    };

    void loadPdf();

    return () => {
      cancelled = true;
      if (createdBlobUrl) {
        try {
          URL.revokeObjectURL(createdBlobUrl);
        } catch {}
      }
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
  }, [docId, storedFileId, docVersionKey, updatedAt, sha256, version, rawBase64, viewUrl, directHttpViewUrl, fileName, isConvertedPreview]);

  const handlePageRenderFailed = useCallback((pageNum: number, reason: string) => {
    console.warn(`[Visor PDF] Fallback nativo activado por fallo en pág. ${pageNum}: ${reason}`);
    setRenderFallbackNotice(`Visor nativo activado (pág. ${pageNum}).`);
    setUseNativeFallback(true);
  }, []);

  const scrollToPage = useCallback((targetPage: number) => {
    const clamped = Math.max(1, Math.min(numPages || 1, targetPage));
    setCurrentPage(clamped);
    const el = pageElementsRef.current.get(clamped);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [numPages]);

  const resolvedDownloadHref = useMemo(() => {
    if (pdfBlobUrl) return pdfBlobUrl;
    if (!directHttpViewUrl) return '';
    return `${directHttpViewUrl}${directHttpViewUrl.includes('?') ? '&' : '?'}download=1`;
  }, [pdfBlobUrl, directHttpViewUrl]);

  const handleDownloadPdf = useCallback(() => {
    if (!resolvedDownloadHref) return;
    const a = document.createElement('a');
    a.href = resolvedDownloadHref;
    a.download = fileName || 'documento.pdf';
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }, [resolvedDownloadHref, fileName]);

  const nativeObjectUrl = pdfBlobUrl || directHttpViewUrl;
  const canToggleNative = Boolean(nativeObjectUrl && !isMissingInServer && !isLoading);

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
          {!useNativeFallback && (
            <>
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
            </>
          )}
          {useNativeFallback && (
            <span className="px-2.5 py-1 rounded-lg bg-slate-900 text-xs font-semibold text-emerald-300 border border-slate-700">
              {renderFallbackNotice || 'Visor PDF nativo'}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          {!useNativeFallback && (
            <>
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
            </>
          )}
          {canToggleNative && (pdfDoc || useNativeFallback) && (
            <button
              type="button"
              onClick={() => {
                setUseNativeFallback((prev) => !prev);
                setRenderFallbackNotice(null);
              }}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-700 hover:bg-slate-600 text-xs font-semibold text-slate-100 cursor-pointer"
              title={useNativeFallback ? 'Cambiar a visor por páginas' : 'Abrir en visor nativo del navegador'}
            >
              {useNativeFallback ? <Layers className="w-3.5 h-3.5" /> : <Monitor className="w-3.5 h-3.5" />}
              <span className="hidden sm:inline">{useNativeFallback ? 'Modo páginas' : 'Visor nativo'}</span>
            </button>
          )}
          {onDownloadOriginal ? (
            <button
              type="button"
              onClick={onDownloadOriginal}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-xs font-semibold text-white cursor-pointer"
              title={downloadLabel || 'Descargar archivo original'}
            >
              <Download className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">{downloadLabel || 'Descargar original'}</span>
            </button>
          ) : resolvedDownloadHref ? (
            <button
              type="button"
              onClick={handleDownloadPdf}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-xs font-semibold text-white cursor-pointer"
              title="Descargar PDF"
            >
              <Download className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Descargar PDF</span>
            </button>
          ) : null}
        </div>
      </div>

      {Array.isArray(sheetNames) && sheetNames.length > 0 && !useNativeFallback && (
        <div className="px-3 py-1.5 bg-slate-100 border-b border-slate-300 flex items-center gap-1.5 overflow-x-auto shrink-0">
          {sheetNames.map((sheetName, idx) => {
            const targetPage = Math.min(Math.max(1, numPages || sheetNames.length), idx + 1);
            const isActive = currentPage === targetPage;
            return (
              <button
                key={`${sheetName}-${idx}`}
                type="button"
                onClick={() => scrollToPage(targetPage)}
                className={`px-3 py-1 rounded-md text-xs font-bold whitespace-nowrap transition-colors cursor-pointer ${
                  isActive
                    ? 'bg-emerald-600 text-white border border-emerald-700'
                    : 'bg-white text-slate-700 hover:bg-slate-200 border border-slate-300'
                }`}
              >
                {sheetName}
              </button>
            );
          })}
        </div>
      )}

      <div
        ref={scrollContainerRef}
        className="flex-1 overflow-auto overscroll-contain p-3 sm:p-5 space-y-4 excel-precision-scroll"
      >
        {isLoading && !pdfDoc && !useNativeFallback ? (
          <div className="h-full min-h-[300px] flex flex-col items-center justify-center gap-2.5 text-slate-700 text-xs font-semibold">
            <Loader2 className="w-7 h-7 animate-spin text-emerald-600" />
            <span>Abriendo "{fileName}"...</span>
          </div>
        ) : useNativeFallback && nativeObjectUrl ? (
          <div className="w-full h-full min-h-[520px] flex flex-col gap-2">
            <object
              data={nativeObjectUrl}
              type="application/pdf"
              aria-label={fileName}
              className="w-full flex-1 min-h-[520px] rounded-lg bg-white border border-slate-300 shadow-inner"
            >
              <div className="p-8 bg-white rounded-lg border border-slate-300 text-center space-y-3">
                <p className="text-xs font-semibold text-slate-700">
                  Tu navegador no pudo incrustar el PDF directamente en pantalla.
                </p>
                {resolvedDownloadHref && (
                  <button
                    type="button"
                    onClick={handleDownloadPdf}
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Descargar PDF original</span>
                  </button>
                )}
              </div>
            </object>
          </div>
        ) : loadError && !pdfDoc ? (
          <div className="h-full min-h-[260px] flex flex-col items-center justify-center gap-3 text-center p-6">
            <div className="w-12 h-12 rounded-2xl bg-rose-50 border border-rose-200 flex items-center justify-center">
              <AlertCircle className="w-6 h-6 text-rose-500" />
            </div>
            <p className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
              <FileText className="w-4 h-4 text-rose-600" />
              <span>{fileName}</span>
            </p>
            <p className="text-xs font-semibold text-rose-700">{loadError}</p>
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              {resolvedDownloadHref && (
                <button
                  type="button"
                  onClick={handleDownloadPdf}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-900 text-white text-xs font-bold shadow-sm cursor-pointer transition-colors"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Descargar PDF original</span>
                </button>
              )}
              {isMissingInServer && onReplaceMissingFile && (
                <div>
                  <input
                    ref={replaceInputRef}
                    type="file"
                    accept="application/pdf,.pdf"
                    className="hidden"
                    onChange={async (e) => {
                      const f = e.target.files?.[0];
                      e.target.value = '';
                      if (!f) return;
                      setIsReplacing(true);
                      try {
                        await onReplaceMissingFile(f);
                      } finally {
                        setIsReplacing(false);
                      }
                    }}
                  />
                  <button
                    type="button"
                    disabled={isReplacing}
                    onClick={() => replaceInputRef.current?.click()}
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-bold shadow-sm cursor-pointer transition-colors"
                  >
                    {isReplacing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
                    <span>{isReplacing ? 'Subiendo reemplazo...' : 'Reemplazar archivo'}</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        ) : pdfDoc && containerWidth > 40 ? (
          Array.from({ length: numPages }, (_, idx) => idx + 1).map((pageNum) => (
            <PdfPageCanvas
              key={`${docVersionKey || '0'}-p${pageNum}`}
              pdfDoc={pdfDoc}
              pageNumber={pageNum}
              totalPages={numPages}
              zoomScale={zoomScale}
              fitWidthPx={containerWidth}
              onBecameVisible={setCurrentPage}
              onRenderFailed={handlePageRenderFailed}
              registerPageEl={registerPageEl}
            />
          ))
        ) : (
          <div className="h-full min-h-[260px] flex flex-col items-center justify-center gap-2 text-slate-600 text-xs font-semibold">
            <Loader2 className="w-6 h-6 animate-spin text-emerald-600" />
            <span>Preparando área de visualización...</span>
          </div>
        )}
      </div>
    </div>
  );
};
