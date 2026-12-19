import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { renderAsync as renderDocxAsync } from 'docx-preview';
import {
  X,
  Download,
  ZoomIn,
  ZoomOut,
  RotateCw,
  ChevronLeft,
  ChevronRight,
  Loader2,
  AlertCircle,
  FileText,
  FileSpreadsheet,
  Image as ImageIcon,
  Film,
  Music,
  File as FileIcon
} from 'lucide-react';
import { PdfCanvasViewer } from '../hojasvida/PdfCanvasViewer';
import { loadDocumentBinaryDetailed } from '../../utils/documentBinaryCache';
import { useResolvedRoundPhotoUrl, withImageSizeVariant } from '../../utils/useResolvedRoundPhotoUrl';

export interface UniversalViewerFile {
  id?: string;
  storedFileId?: string;
  name: string;
  url: string;
  downloadUrl?: string;
  mimeType?: string;
  sizeBytes?: number;
  updatedAt?: string;
  sha256?: string;
  version?: number;
}

interface UniversalFileViewerModalProps {
  isOpen: boolean;
  onClose: () => void;
  file: UniversalViewerFile | null;
  gallery?: UniversalViewerFile[];
  onSelectFile?: (file: UniversalViewerFile) => void;
}

type ViewerCategory = 'pdf' | 'image' | 'docx' | 'excel' | 'video' | 'audio' | 'text' | 'other';

function detectFileCategory(file: UniversalViewerFile | null): ViewerCategory {
  if (!file) return 'other';
  const nameLower = (file.name || '').toLowerCase();
  const mimeLower = (file.mimeType || '').toLowerCase();

  if (mimeLower.includes('pdf') || nameLower.endsWith('.pdf')) return 'pdf';
  if (
    mimeLower.startsWith('image/') ||
    /\.(png|jpe?g|webp|gif|bmp|svg|heic|heif|avif)$/i.test(nameLower)
  ) {
    return 'image';
  }
  if (
    mimeLower.includes('wordprocessingml') ||
    nameLower.endsWith('.docx')
  ) {
    return 'docx';
  }
  if (
    mimeLower.includes('spreadsheetml') ||
    mimeLower.includes('ms-excel') ||
    mimeLower === 'text/csv' ||
    /\.(xlsx|xls|xlsm|csv)$/i.test(nameLower)
  ) {
    return 'excel';
  }
  if (mimeLower.startsWith('video/') || /\.(mp4|webm|mov|m4v)$/i.test(nameLower)) return 'video';
  if (mimeLower.startsWith('audio/') || /\.(mp3|wav|ogg|m4a)$/i.test(nameLower)) return 'audio';
  if (mimeLower.startsWith('text/') || /\.(txt|log|json|md|xml)$/i.test(nameLower)) return 'text';
  return 'other';
}

function buildDownloadHref(file: UniversalViewerFile): string {
  if (file.downloadUrl) return file.downloadUrl;
  const u = file.url || '';
  if (!u || u.startsWith('data:') || u.startsWith('blob:')) return u;
  if (u.includes('download=')) return u;
  return `${u}${u.includes('?') ? '&' : '?'}download=1`;
}

export const UniversalFileViewerModal: React.FC<UniversalFileViewerModalProps> = ({
  isOpen,
  onClose,
  file,
  gallery,
  onSelectFile
}) => {
  const category = useMemo(() => detectFileCategory(file), [file]);

  // Image controls + instant thumb-first rendering
  const [imgZoom, setImgZoom] = useState<number>(1);
  const [imgRotate, setImgRotate] = useState<number>(0);
  const [fullImageLoaded, setFullImageLoaded] = useState<boolean>(false);
  const [fullImageError, setFullImageError] = useState<boolean>(false);

  // Word / Excel / Text state
  const docxHostRef = useRef<HTMLDivElement | null>(null);
  const [binaryLoading, setBinaryLoading] = useState<boolean>(false);
  const [binaryError, setBinaryError] = useState<string | null>(null);
  const [excelPreviewUnavailable, setExcelPreviewUnavailable] = useState<boolean>(false);
  const [textContent, setTextContent] = useState<string>('');

  const resolvedThumbUrl = useResolvedRoundPhotoUrl(
    category === 'image' ? file?.url : undefined,
    'thumb'
  );
  const resolvedFullUrl = useResolvedRoundPhotoUrl(
    category === 'image' ? file?.url : undefined,
    'full'
  );

  const currentGalleryIdx = useMemo(() => {
    if (!gallery || gallery.length <= 1 || !file) return -1;
    return gallery.findIndex(
      (g) => (g.id && file.id && g.id === file.id) || (g.url && g.url === file.url && g.name === file.name)
    );
  }, [gallery, file]);

  const canNavigateGallery = Boolean(gallery && gallery.length > 1 && onSelectFile && currentGalleryIdx >= 0);

  const goPrev = () => {
    if (!canNavigateGallery || !gallery || !onSelectFile) return;
    const prevIdx = (currentGalleryIdx - 1 + gallery.length) % gallery.length;
    onSelectFile(gallery[prevIdx]);
  };

  const goNext = () => {
    if (!canNavigateGallery || !gallery || !onSelectFile) return;
    const nextIdx = (currentGalleryIdx + 1) % gallery.length;
    onSelectFile(gallery[nextIdx]);
  };

  // Preload adjacent gallery images (?size=full) for zero-latency switching
  useEffect(() => {
    if (!isOpen || !canNavigateGallery || !gallery || currentGalleryIdx < 0) return;
    const neighbors = [
      gallery[(currentGalleryIdx - 1 + gallery.length) % gallery.length],
      gallery[(currentGalleryIdx + 1) % gallery.length]
    ];
    for (const item of neighbors) {
      if (item && detectFileCategory(item) === 'image' && item.url && !item.url.startsWith('idb-photo://')) {
        const preload = new Image();
        preload.src = withImageSizeVariant(item.url, 'full');
      }
    }
  }, [isOpen, canNavigateGallery, gallery, currentGalleryIdx]);

  // Reset per-file viewer controls
  useEffect(() => {
    setImgZoom(1);
    setImgRotate(0);
    setFullImageLoaded(false);
    setFullImageError(false);
    setBinaryError(null);
    setExcelPreviewUnavailable(false);
    setTextContent('');
  }, [file?.id, file?.url, file?.name]);

  // Keyboard shortcuts
  useEffect(() => {
    if (!isOpen) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowLeft' && canNavigateGallery) goPrev();
      else if (e.key === 'ArrowRight' && canNavigateGallery) goNext();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  });

  // Load Word / Excel / Text documents via real binary HTTP fetch
  useEffect(() => {
    if (!isOpen || !file) return;
    if (category !== 'docx' && category !== 'text') return;

    let cancelled = false;
    setBinaryLoading(true);
    setBinaryError(null);

    const loadBinary = async () => {
      try {
        const res = await loadDocumentBinaryDetailed({
          id: file.id || file.storedFileId || file.name,
          storedFileId: file.storedFileId || file.id,
          name: file.name,
          mimeType: file.mimeType || 'application/octet-stream',
          updatedAt: file.updatedAt,
          sha256: file.sha256,
          version: file.version,
          viewUrl: file.url
        });
        if (cancelled) return;
        if (res.status !== 'ok') {
          setBinaryError(res.message || 'No se pudo cargar el archivo.');
          setBinaryLoading(false);
          return;
        }

        const buffer = res.data.buffer;



        if (category === 'text') {
          const decoded = new TextDecoder('utf-8').decode(buffer);
          if (!cancelled) {
            setTextContent(decoded);
            setBinaryLoading(false);
          }
          return;
        }

        if (category === 'docx') {
          setBinaryLoading(false);
          requestAnimationFrame(async () => {
            if (cancelled || !docxHostRef.current) return;
            try {
              docxHostRef.current.innerHTML = '';
              await renderDocxAsync(buffer.slice(0), docxHostRef.current, undefined, {
                className: 'docx-viewer-doc',
                inWrapper: true,
                ignoreWidth: false,
                ignoreHeight: false,
                useBase64URL: true
              });
            } catch (err: any) {
              if (!cancelled) {
                setBinaryError(err?.message || 'Error al renderizar documento Word.');
              }
            }
          });
        }
      } catch (err: any) {
        if (!cancelled) {
          setBinaryError(err?.message || 'Error abriendo el documento.');
          setBinaryLoading(false);
        }
      }
    };

    void loadBinary();
    return () => {
      cancelled = true;
    };
  }, [isOpen, file, category]);

  if (!isOpen || !file) return null;

  const downloadHref = buildDownloadHref(file);

  const CategoryIcon =
    category === 'pdf'
      ? FileText
      : category === 'excel'
      ? FileSpreadsheet
      : category === 'image'
      ? ImageIcon
      : category === 'video'
      ? Film
      : category === 'audio'
      ? Music
      : FileIcon;

  return createPortal(
    <div
      className="fixed inset-0 z-[120] bg-slate-950/85 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4"
      onClick={onClose}
    >
      <div
        className="bg-white rounded-2xl shadow-2xl w-full max-w-6xl h-[92vh] max-h-[92vh] flex flex-col overflow-hidden border border-slate-700/60"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top bar */}
        <div className="px-4 py-3 bg-slate-900 text-white flex items-center justify-between gap-3 shrink-0 border-b border-slate-800">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-slate-800 border border-slate-700 flex items-center justify-center shrink-0">
              <CategoryIcon className="w-4 h-4 text-emerald-400" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-bold truncate text-white">{file.name}</h3>
              <p className="text-[11px] text-slate-400 tabular-nums">
                {canNavigateGallery
                  ? `Archivo ${currentGalleryIdx + 1} de ${gallery!.length}`
                  : 'Vista previa de solo lectura'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {canNavigateGallery && (
              <>
                <button
                  type="button"
                  onClick={goPrev}
                  className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                  title="Archivo anterior"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={goNext}
                  className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                  title="Siguiente archivo"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
              </>
            )}

            {category === 'image' && (
              <>
                <button
                  type="button"
                  onClick={() => setImgZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))}
                  className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                  title="Alejar"
                >
                  <ZoomOut className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setImgZoom((z) => Math.min(3.5, Number((z + 0.25).toFixed(2))))}
                  className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                  title="Acercar"
                >
                  <ZoomIn className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setImgRotate((r) => (r + 90) % 360)}
                  className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                  title="Rotar 90°"
                >
                  <RotateCw className="w-4 h-4" />
                </button>
              </>
            )}



            {downloadHref && (
              <a
                href={downloadHref}
                download={file.name}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold transition-colors"
                title="Descargar original"
              >
                <Download className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Descargar</span>
              </a>
            )}

            <button
              type="button"
              onClick={onClose}
              className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white cursor-pointer"
              aria-label="Cerrar visor"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Viewer Body */}
        <div className="flex-1 min-h-0 flex flex-col bg-slate-100 overflow-hidden relative">
          {category === 'pdf' && (
            <PdfCanvasViewer
              docId={file.id || file.storedFileId}
              storedFileId={file.storedFileId || file.id}
              viewUrl={file.url}
              fileName={file.name}
              updatedAt={file.updatedAt}
              sha256={file.sha256}
              version={file.version}
              isFullscreen
            />
          )}

          {category === 'image' && (
            <div className="flex-1 bg-slate-950 flex items-center justify-center overflow-auto p-4 relative select-none">
              {/* Instant cached thumb base layer so there is never a black flash */}
              {resolvedThumbUrl && !fullImageLoaded && (
                <img
                  src={resolvedThumbUrl}
                  alt={file.name}
                  className="max-w-full max-h-full object-contain rounded-lg blur-[1px] opacity-95 transition-transform duration-150"
                  style={{ transform: `scale(${imgZoom}) rotate(${imgRotate}deg)` }}
                />
              )}
              {resolvedFullUrl && !fullImageError && (
                <img
                  src={resolvedFullUrl}
                  alt={file.name}
                  onLoad={() => setFullImageLoaded(true)}
                  onError={() => setFullImageError(true)}
                  className={`max-w-full max-h-full object-contain rounded-lg shadow-2xl transition-opacity duration-200 ${
                    fullImageLoaded ? 'opacity-100' : 'opacity-0 absolute inset-0 m-auto'
                  }`}
                  style={{ transform: `scale(${imgZoom}) rotate(${imgRotate}deg)` }}
                />
              )}
              {!fullImageLoaded && !fullImageError && (
                <div className="absolute bottom-4 left-1/2 -translate-x-1/2 px-3 py-1 rounded-full bg-slate-900/80 text-white text-[11px] font-medium flex items-center gap-1.5 border border-slate-700 pointer-events-none">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-400" />
                  <span>Cargando alta resolución...</span>
                </div>
              )}
              {fullImageError && !resolvedThumbUrl && (
                <div className="text-center text-slate-300 space-y-2 p-6">
                  <AlertCircle className="w-8 h-8 text-rose-400 mx-auto" />
                  <p className="text-xs font-semibold">No se pudo cargar la imagen.</p>
                </div>
              )}
            </div>
          )}

          {category === 'excel' && (
            excelPreviewUnavailable ? (
              <div className="flex-1 flex flex-col items-center justify-center p-8 bg-slate-50 text-center gap-3">
                <div className="w-14 h-14 rounded-2xl bg-emerald-50 border border-emerald-200 flex items-center justify-center">
                  <FileSpreadsheet className="w-7 h-7 text-emerald-600" />
                </div>
                <p className="text-sm font-bold text-slate-800">{file.name}</p>
                <p className="text-xs text-slate-600 max-w-md">
                  La vista previa fiel 1:1 en PDF requiere LibreOffice en el servidor de producción. Descarga el archivo original para verlo exacto en Excel.
                </p>
                {downloadHref && (
                  <a
                    href={downloadHref}
                    download={file.name}
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-sm"
                  >
                    <Download className="w-4 h-4" />
                    <span>Descargar Excel original</span>
                  </a>
                )}
              </div>
            ) : (
              <PdfCanvasViewer
                key={`excel-lo-${file.id || file.storedFileId || file.name}-${file.updatedAt || file.sha256 || file.version || '0'}`}
                docId={file.id || file.storedFileId}
                storedFileId={file.storedFileId || file.id}
                updatedAt={file.updatedAt}
                sha256={file.sha256}
                version={file.version}
                viewUrl={`/api/files/${encodeURIComponent(file.id || file.storedFileId || '')}/preview${
                  file.sha256 || file.updatedAt || file.version
                    ? `?v=${encodeURIComponent(String(file.sha256 || file.version || file.updatedAt))}`
                    : ''
                }`}
                fileName={file.name}
                isFullscreen
                isConvertedPreview
                downloadLabel="Descargar Excel"
                onConversionUnavailable={() => setExcelPreviewUnavailable(true)}
              />
            )
          )}

          {category === 'docx' && (
            <div className="flex-1 overflow-auto p-4 sm:p-6 bg-slate-200">
              {binaryLoading ? (
                <div className="h-full flex flex-col items-center justify-center gap-2 text-slate-700 text-xs font-semibold">
                  <Loader2 className="w-7 h-7 animate-spin text-emerald-600" />
                  <span>Abriendo documento Word...</span>
                </div>
              ) : binaryError ? (
                <div className="h-full flex flex-col items-center justify-center gap-3 text-center p-6">
                  <AlertCircle className="w-8 h-8 text-rose-500" />
                  <p className="text-xs font-semibold text-rose-700">{binaryError}</p>
                  {downloadHref && (
                    <a
                      href={downloadHref}
                      download={file.name}
                      className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-slate-800 text-white text-xs font-bold"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>Descargar archivo</span>
                    </a>
                  )}
                </div>
              ) : (
                <div ref={docxHostRef} className="docx-preview-host mx-auto bg-white shadow-sm rounded-lg" />
              )}
            </div>
          )}

          {category === 'text' && (
            <div className="flex-1 overflow-auto p-4 sm:p-6 bg-white">
              {binaryLoading ? (
                <div className="h-full flex items-center justify-center gap-2 text-xs font-semibold text-slate-600">
                  <Loader2 className="w-5 h-5 animate-spin text-emerald-600" />
                  <span>Leyendo archivo...</span>
                </div>
              ) : binaryError ? (
                <p className="text-xs font-semibold text-rose-600 p-4">{binaryError}</p>
              ) : (
                <pre className="text-xs text-slate-800 font-mono whitespace-pre-wrap break-words leading-relaxed">
                  {textContent}
                </pre>
              )}
            </div>
          )}

          {category === 'video' && (
            <div className="flex-1 bg-black flex items-center justify-center p-4">
              <video src={file.url} controls className="max-w-full max-h-full rounded-lg shadow-xl" />
            </div>
          )}

          {category === 'audio' && (
            <div className="flex-1 flex flex-col items-center justify-center p-8 bg-slate-50 gap-4">
              <Music className="w-12 h-12 text-slate-500" />
              <p className="text-sm font-bold text-slate-800">{file.name}</p>
              <audio src={file.url} controls className="w-full max-w-md" />
            </div>
          )}

          {category === 'other' && (
            <div className="flex-1 flex flex-col items-center justify-center p-8 bg-slate-50 text-center gap-3">
              <div className="w-14 h-14 rounded-2xl bg-slate-200 flex items-center justify-center">
                <FileIcon className="w-7 h-7 text-slate-600" />
              </div>
              <p className="text-sm font-bold text-slate-800">{file.name}</p>
              <p className="text-xs text-slate-500 max-w-sm">
                Este formato no dispone de vista previa directa en pantalla. Puedes descargarlo para abrirlo en tu computador.
              </p>
              {downloadHref && (
                <a
                  href={downloadHref}
                  download={file.name}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-sm"
                >
                  <Download className="w-4 h-4" />
                  <span>Descargar archivo original</span>
                </a>
              )}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};
