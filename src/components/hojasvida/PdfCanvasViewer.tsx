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
  List,
  Search,
  X,
  ChevronUp,
  ChevronDown
} from 'lucide-react';
import { computeDocVersionKey, getCachedDocumentBinary, loadDocumentBinaryDetailed } from '../../utils/documentBinaryCache';

interface PdfOutlineEntry {
  title: string;
  pageNumber: number | null;
  children: PdfOutlineEntry[];
}

function normalizePdfText(str: string): string {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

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

  // Page jump input state
  const [pageJumpInput, setPageJumpInput] = useState<string>('1');

  // Outline / Marcadores sidebar state
  const [outlineItems, setOutlineItems] = useState<PdfOutlineEntry[]>([]);
  const [isOutlineOpen, setIsOutlineOpen] = useState<boolean>(false);

  // Internal text search state
  const [isSearchOpen, setIsSearchOpen] = useState<boolean>(false);
  const [pdfSearchQuery, setPdfSearchQuery] = useState<string>('');
  const [searchMatchPages, setSearchMatchPages] = useState<number[]>([]);
  const [activeMatchIdx, setActiveMatchIdx] = useState<number>(-1);
  const [isSearchingText, setIsSearchingText] = useState<boolean>(false);
  const pageTextCacheRef = useRef<Map<number, string>>(new Map());
  const searchRunIdRef = useRef<number>(0);
  const searchInputElRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setPageJumpInput(String(currentPage));
  }, [currentPage]);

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
    setPdfDoc(null);
    setPdfBlobUrl(null);
    setNumPages(0);
    setCurrentPage(1);
    setOutlineItems([]);
    setSearchMatchPages([]);
    setActiveMatchIdx(-1);
    pageTextCacheRef.current.clear();

    const extractOutlineSafe = async (docProxy: pdfjsLib.PDFDocumentProxy) => {
      try {
        const rawOutline = await docProxy.getOutline();
        if (!rawOutline || !Array.isArray(rawOutline) || rawOutline.length === 0) return;
        const resolveDestPage = async (dest: any): Promise<number | null> => {
          try {
            let explicit = dest;
            if (typeof dest === 'string') {
              explicit = await docProxy.getDestination(dest);
            }
            if (Array.isArray(explicit) && explicit[0]) {
              const idx = await docProxy.getPageIndex(explicit[0]);
              return Number.isFinite(idx) ? idx + 1 : null;
            }
          } catch {}
          return null;
        };
        const mapNodes = async (nodes: any[], depth: number): Promise<PdfOutlineEntry[]> => {
          if (depth > 4) return [];
          const out: PdfOutlineEntry[] = [];
          for (const n of nodes.slice(0, 200)) {
            if (cancelled) return out;
            const title = String(n?.title || '').trim();
            if (!title) continue;
            const pageNumber = n.dest ? await resolveDestPage(n.dest) : null;
            const children = Array.isArray(n.items) && n.items.length > 0
              ? await mapNodes(n.items, depth + 1)
              : [];
            out.push({ title, pageNumber, children });
          }
          return out;
        };
        const mapped = await mapNodes(rawOutline, 0);
        if (!cancelled) setOutlineItems(mapped);
      } catch {}
    };

    const loadPdf = async () => {
      try {
        // Fast path: progressive HTTP Range streaming for large/multi-page PDFs (page 1 < 1s)
        if (!isConvertedPreview && !cachedImmediate && !rawBase64 && directHttpViewUrl) {
          try {
            loadingTask = pdfjsLib.getDocument({
              url: directHttpViewUrl,
              withCredentials: true,
              rangeChunkSize: 65536,
              cMapUrl: '/pdfjs/cmaps/',
              cMapPacked: true,
              standardFontDataUrl: '/pdfjs/standard_fonts/',
              useSystemFonts: true,
              disableAutoFetch: true,
              disableStream: false
            });
            const streamedProxy = await loadingTask.promise;
            if (cancelled) {
              try {
                void streamedProxy.cleanup();
                void loadingTask.destroy();
              } catch {}
              return;
            }
            loadedProxy = streamedProxy;
            setPdfDoc(streamedProxy);
            setNumPages(streamedProxy.numPages || 1);
            setIsLoading(false);
            void extractOutlineSafe(streamedProxy);
            return;
          } catch (streamErr: any) {
            if (cancelled) return;
            const msg = String(streamErr?.message || '');
            const status = Number(streamErr?.status || 0);
            if (status === 404 || status === 410 || msg.includes('Missing PDF')) {
              setIsMissingInServer(true);
              setLoadError('Archivo no encontrado en el servidor');
              setIsLoading(false);
              return;
            }
            // Fallback to full binary fetch if range streaming fails on proxy/older host
            console.warn('[Visor PDF] Streaming progresivo no disponible, usando descarga completa:', msg);
            try {
              if (loadingTask) await loadingTask.destroy();
            } catch {}
            loadingTask = null;
          }
        }

        let bufferToRender: ArrayBuffer | null = cachedImmediate ? cachedImmediate.buffer : null;
        if (isConvertedPreview && directHttpViewUrl) {
          const previewRes = await fetch(directHttpViewUrl, {
            credentials: 'same-origin',
            cache: 'no-store'
          });
          if (cancelled) return;
          if (previewRes.status === 404 || previewRes.status === 410) {
            const errJson = await previewRes.json().catch(() => null);
            setIsMissingInServer(true);
            setLoadError(
              errJson?.error ||
                'Archivo no encontrado en el servidor. Usa el botón "Actualizar" una sola vez para subirlo permanentemente a PostgreSQL.'
            );
            setIsLoading(false);
            return;
          }
          const cType = (previewRes.headers.get('content-type') || '').toLowerCase();
          if (cType.includes('application/json') || !previewRes.ok) {
            const errJson = cType.includes('application/json')
              ? await previewRes.json().catch(() => null)
              : null;
            if (onConversionUnavailable) {
              onConversionUnavailable();
              return;
            }
            setLoadError(
              errJson?.error ||
                'No se pudo generar la vista previa PDF en el servidor. Puedes descargar el archivo original.'
            );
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
            setLoadError(
              loadResult.status === 'error'
                ? loadResult.message
                : 'Documento PDF vacío o dañado.'
            );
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
          disableAutoFetch: true,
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
        void extractOutlineSafe(docProxy);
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
    console.warn(`[Visor PDF] Fallo renderizando pág. ${pageNum}: ${reason}`);
    setLoadError(`No se pudo renderizar la página ${pageNum}. Puedes descargar el archivo original.`);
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



  const handleZoomOut = () => setZoomScale((z) => Math.max(0.5, Number((z - 0.15).toFixed(2))));
  const handleZoomIn = () => setZoomScale((z) => Math.min(2.8, Number((z + 0.15).toFixed(2))));
  const handleFitWidth = () => setZoomScale(1);

  const handlePageJumpSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parseInt(pageJumpInput, 10);
    if (!Number.isNaN(parsed) && numPages > 0) {
      scrollToPage(parsed);
    } else {
      setPageJumpInput(String(currentPage));
    }
  };

  const runPdfTextSearch = useCallback(async (rawQuery: string) => {
    const qNorm = normalizePdfText(rawQuery.trim());
    const runId = ++searchRunIdRef.current;
    if (!qNorm || !pdfDoc) {
      setSearchMatchPages([]);
      setActiveMatchIdx(-1);
      setIsSearchingText(false);
      return;
    }
    setIsSearchingText(true);
    const hits: number[] = [];
    for (let p = 1; p <= pdfDoc.numPages; p++) {
      if (searchRunIdRef.current !== runId) return;
      let pageText = pageTextCacheRef.current.get(p);
      if (pageText === undefined) {
        try {
          const page = await pdfDoc.getPage(p);
          const textContent = await page.getTextContent();
          pageText = normalizePdfText(
            (textContent.items || [])
              .map((it: any) => (typeof it?.str === 'string' ? it.str : ''))
              .join(' ')
          );
          pageTextCacheRef.current.set(p, pageText);
        } catch {
          pageText = '';
        }
      }
      if (pageText.includes(qNorm)) {
        hits.push(p);
        if (hits.length === 1 && searchRunIdRef.current === runId) {
          setSearchMatchPages([...hits]);
          setActiveMatchIdx(0);
          scrollToPage(p);
        }
      }
    }
    if (searchRunIdRef.current === runId) {
      setSearchMatchPages(hits);
      setActiveMatchIdx(hits.length > 0 ? 0 : -1);
      setIsSearchingText(false);
    }
  }, [pdfDoc, scrollToPage]);

  const jumpToSearchMatch = useCallback((delta: number) => {
    if (searchMatchPages.length === 0) return;
    const nextIdx = (activeMatchIdx + delta + searchMatchPages.length) % searchMatchPages.length;
    setActiveMatchIdx(nextIdx);
    scrollToPage(searchMatchPages[nextIdx]);
  }, [searchMatchPages, activeMatchIdx, scrollToPage]);

  const renderOutlineTree = (entries: PdfOutlineEntry[], depth = 0): React.ReactNode => (
    <ul className={depth > 0 ? 'pl-3 border-l border-slate-200 ml-2 space-y-0.5' : 'space-y-0.5'}>
      {entries.map((entry, idx) => (
        <li key={`${depth}-${idx}-${entry.title}`}>
          <button
            type="button"
            disabled={!entry.pageNumber}
            onClick={() => {
              if (entry.pageNumber) {
                scrollToPage(entry.pageNumber);
                if (typeof window !== 'undefined' && window.innerWidth < 768) {
                  setIsOutlineOpen(false);
                }
              }
            }}
            className={`w-full text-left px-2 py-1.5 rounded-lg text-[11px] flex items-center justify-between gap-2 transition-colors ${
              entry.pageNumber
                ? currentPage === entry.pageNumber
                  ? 'bg-emerald-50 text-emerald-800 font-bold cursor-pointer'
                  : 'text-slate-700 hover:bg-slate-100 font-medium cursor-pointer'
                : 'text-slate-400 cursor-default'
            }`}
            title={entry.title}
          >
            <span className="truncate">{entry.title}</span>
            {entry.pageNumber && (
              <span className="text-[10px] text-slate-400 tabular-nums shrink-0">{entry.pageNumber}</span>
            )}
          </button>
          {entry.children.length > 0 && renderOutlineTree(entry.children, depth + 1)}
        </li>
      ))}
    </ul>
  );

  return (
    <div
      className={`w-full flex flex-col overflow-hidden bg-slate-200/80 ${
        isFullscreen ? 'h-full flex-1 min-h-0' : 'h-[74dvh] min-h-[420px] max-h-full'
      }`}
    >
      <div className="relative z-10 px-2.5 sm:px-3 py-1.5 bg-slate-800 text-white flex flex-wrap items-center justify-between gap-2 border-b border-slate-700 shrink-0">
        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            disabled={!pdfDoc}
            onClick={() => setIsOutlineOpen((v) => !v)}
            className={`inline-flex items-center gap-1 px-2 py-1.5 rounded-lg text-xs font-semibold cursor-pointer transition-colors ${
              isOutlineOpen ? 'bg-emerald-600 text-white' : 'bg-slate-700 hover:bg-slate-600 text-white'
            } disabled:opacity-40`}
            title="Mostrar u ocultar marcadores"
          >
            <List className="w-3.5 h-3.5" />
            <span className="hidden md:inline">Marcadores</span>
          </button>

          <button
            type="button"
            disabled={currentPage <= 1 || !pdfDoc}
            onClick={() => scrollToPage(currentPage - 1)}
            className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg bg-slate-700 hover:bg-slate-600 disabled:opacity-40 text-xs font-semibold cursor-pointer"
            title="Página anterior"
          >
            <ChevronLeft className="w-3.5 h-3.5" />
          </button>

          <form onSubmit={handlePageJumpSubmit} className="inline-flex items-center gap-1 bg-slate-900 px-2 py-1 rounded-lg border border-slate-700">
            <span className="text-[11px] text-slate-400 hidden sm:inline">Pág.</span>
            <input
              type="text"
              inputMode="numeric"
              aria-label="Número de página"
              value={pageJumpInput}
              onChange={(e) => setPageJumpInput(e.target.value.replace(/[^\d]/g, ''))}
              onBlur={() => {
                const parsed = parseInt(pageJumpInput, 10);
                if (!Number.isNaN(parsed) && parsed !== currentPage && numPages > 0) {
                  scrollToPage(parsed);
                } else {
                  setPageJumpInput(String(currentPage));
                }
              }}
              className="w-10 bg-transparent text-center text-xs font-bold tabular-nums text-white focus:outline-none focus:ring-1 focus:ring-emerald-400 rounded"
            />
            <span className="text-xs font-semibold text-slate-300 tabular-nums">/ {numPages || '—'}</span>
          </form>

          <button
            type="button"
            disabled={currentPage >= numPages || !pdfDoc}
            onClick={() => scrollToPage(currentPage + 1)}
            className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg bg-slate-700 hover:bg-slate-600 disabled:opacity-40 text-xs font-semibold cursor-pointer"
            title="Página siguiente"
          >
            <ChevronRight className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            disabled={!pdfDoc}
            onClick={() => {
              setIsSearchOpen((prev) => {
                const next = !prev;
                if (next) setTimeout(() => searchInputElRef.current?.focus(), 50);
                return next;
              });
            }}
            className={`inline-flex items-center gap-1 px-2 py-1.5 rounded-lg text-xs font-semibold cursor-pointer transition-colors ${
              isSearchOpen ? 'bg-emerald-600 text-white' : 'bg-slate-700 hover:bg-slate-600 text-white'
            } disabled:opacity-40`}
            title="Buscar texto dentro del PDF"
          >
            <Search className="w-3.5 h-3.5" />
            <span className="hidden md:inline">Buscar</span>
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
          <span className="px-2 py-1 rounded-lg bg-slate-900 text-xs font-bold tabular-nums min-w-[48px] text-center border border-slate-700">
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
            className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg bg-slate-700 hover:bg-slate-600 text-xs font-semibold cursor-pointer"
            title="Ajustar al ancho de pantalla"
          >
            <Maximize className="w-3.5 h-3.5" />
            <span className="hidden lg:inline">Ajustar</span>
          </button>
          {onDownloadOriginal ? (
            <button
              type="button"
              onClick={onDownloadOriginal}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-xs font-semibold text-white cursor-pointer"
              title={downloadLabel || 'Descargar archivo original'}
            >
              <Download className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">{downloadLabel || 'Descargar'}</span>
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

      {isSearchOpen && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (searchMatchPages.length > 0 && activeMatchIdx >= 0) {
              jumpToSearchMatch(1);
            } else {
              void runPdfTextSearch(pdfSearchQuery);
            }
          }}
          className="px-3 py-1.5 bg-slate-900 text-white border-b border-slate-700 flex items-center gap-2 shrink-0 flex-wrap"
        >
          <Search className="w-3.5 h-3.5 text-slate-400 shrink-0" />
          <input
            ref={searchInputElRef}
            type="text"
            value={pdfSearchQuery}
            onChange={(e) => {
              const val = e.target.value;
              setPdfSearchQuery(val);
              if (!val.trim()) {
                searchRunIdRef.current += 1;
                setSearchMatchPages([]);
                setActiveMatchIdx(-1);
                setIsSearchingText(false);
              }
            }}
            placeholder="Buscar texto en este PDF y presionar Enter..."
            className="flex-1 min-w-[160px] bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-1 text-xs text-white placeholder-slate-400 focus:outline-none focus:ring-1 focus:ring-emerald-400"
          />
          <button
            type="button"
            disabled={isSearchingText || !pdfSearchQuery.trim()}
            onClick={() => void runPdfTextSearch(pdfSearchQuery)}
            className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-xs font-semibold cursor-pointer"
          >
            {isSearchingText ? 'Buscando...' : 'Buscar'}
          </button>
          {searchMatchPages.length > 0 && (
            <div className="flex items-center gap-1">
              <span className="text-[11px] text-slate-300 tabular-nums px-1">
                {activeMatchIdx + 1} / {searchMatchPages.length}
              </span>
              <button
                type="button"
                onClick={() => jumpToSearchMatch(-1)}
                className="p-1 rounded bg-slate-700 hover:bg-slate-600 cursor-pointer"
                title="Coincidencia anterior"
              >
                <ChevronUp className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => jumpToSearchMatch(1)}
                className="p-1 rounded bg-slate-700 hover:bg-slate-600 cursor-pointer"
                title="Siguiente coincidencia"
              >
                <ChevronDown className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
          {!isSearchingText && pdfSearchQuery.trim() && searchMatchPages.length === 0 && (
            <span className="text-[11px] text-amber-300">Sin resultados</span>
          )}
          <button
            type="button"
            onClick={() => {
              setIsSearchOpen(false);
              searchRunIdRef.current += 1;
            }}
            className="p-1 rounded hover:bg-slate-700 text-slate-300 cursor-pointer"
            title="Cerrar búsqueda"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </form>
      )}

      {Array.isArray(sheetNames) && sheetNames.length > 0 && (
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

      <div className="relative flex-1 min-h-0 flex overflow-hidden">
        {isOutlineOpen && (
          <aside className="absolute md:static inset-y-0 left-0 z-20 w-64 max-w-[82vw] bg-white border-r border-slate-300 shadow-lg md:shadow-none flex flex-col shrink-0">
            <div className="px-3 py-2 border-b border-slate-200 flex items-center justify-between gap-2 bg-slate-50">
              <span className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                <List className="w-3.5 h-3.5 text-emerald-600" />
                <span>Marcadores</span>
              </span>
              <button
                type="button"
                onClick={() => setIsOutlineOpen(false)}
                className="p-1 rounded hover:bg-slate-200 text-slate-500 cursor-pointer"
                title="Ocultar marcadores"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto p-2">
              {outlineItems.length > 0 ? (
                renderOutlineTree(outlineItems)
              ) : (
                <p className="text-[11px] text-slate-500 p-2">
                  Este PDF no incluye marcadores internos.
                </p>
              )}
            </div>
          </aside>
        )}

      <div
        ref={scrollContainerRef}
        className="flex-1 min-h-0 overflow-y-auto overflow-x-auto overscroll-contain p-3 sm:p-5 space-y-4 excel-precision-scroll"
      >
        {isLoading && !pdfDoc ? (
          <div className="h-full min-h-[300px] flex flex-col items-center justify-center gap-2.5 text-slate-700 text-xs font-semibold">
            <Loader2 className="w-7 h-7 animate-spin text-emerald-600" />
            <span>Abriendo "{fileName}"...</span>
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
    </div>
  );
};
