import React, { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Download, ExternalLink, Eye, FileText, X } from 'lucide-react';
import { PdfCanvasViewer } from '../hojasvida/PdfCanvasViewer';
import { OnlyOfficeExcelViewer } from '../hojasvida/OnlyOfficeExcelViewer';

export interface UniversalPdfViewerProps {
  docId?: string;
  storedFileId?: string;
  updatedAt?: string;
  sha256?: string;
  version?: number;
  rawBase64?: string;
  viewUrl?: string;
  downloadUrl?: string;
  fileName: string;
  userName?: string;
  userId?: string;
  onClose?: () => void;
  onDownloadOriginal?: () => void;
  onReplaceMissingFile?: (file: File) => Promise<void> | void;
}

export const UniversalPdfViewer: React.FC<UniversalPdfViewerProps> = ({
  docId,
  storedFileId,
  updatedAt,
  sha256,
  version,
  rawBase64,
  viewUrl,
  downloadUrl,
  fileName,
  userName,
  userId,
  onClose,
  onDownloadOriginal,
  onReplaceMissingFile
}) => {
  const [viewerMode, setViewerMode] = useState<'native' | 'onlyoffice' | 'pdfjs'>('native');

  const resolvedFileId = storedFileId || docId || '';
  const versionStamp = sha256 || version || updatedAt || '';

  const inlineUrl = useMemo(() => {
    if (viewUrl) return viewUrl;
    if (!resolvedFileId) return '';
    const vParam = versionStamp ? `?v=${encodeURIComponent(String(versionStamp))}` : '';
    return `/api/archivos/${encodeURIComponent(resolvedFileId)}/ver${vParam}`;
  }, [viewUrl, resolvedFileId, versionStamp]);

  const resolvedDownloadUrl = useMemo(() => {
    if (downloadUrl) return downloadUrl;
    if (!resolvedFileId) return inlineUrl;
    return `/api/uploaded-documents/${encodeURIComponent(resolvedFileId)}/download`;
  }, [downloadUrl, resolvedFileId, inlineUrl]);

  const handleDownload = () => {
    if (onDownloadOriginal) {
      onDownloadOriginal();
      return;
    }
    if (!resolvedDownloadUrl) return;
    const sep = resolvedDownloadUrl.includes('?') ? '&' : '?';
    const a = document.createElement('a');
    a.href = `${resolvedDownloadUrl}${sep}nocache=1&_t=${Date.now()}`;
    a.download = fileName || 'documento.pdf';
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  if (viewerMode === 'onlyoffice' && resolvedFileId) {
    return (
      <OnlyOfficeExcelViewer
        fileId={resolvedFileId}
        fileName={fileName}
        versionKey={versionStamp}
        downloadUrl={resolvedDownloadUrl}
        onDownloadOriginal={handleDownload}
        initialMode="view"
        allowEdit={false}
        userName={userName}
        userId={userId}
        onClose={() => setViewerMode('native')}
      />
    );
  }

  const viewer = (
    <div
      className="fixed inset-0 z-[2250] flex flex-col bg-slate-100 overflow-hidden box-border"
      style={{ width: '100vw', height: '100dvh' }}
    >
      <div
        className="flex items-center justify-between gap-2 px-3 bg-white border-b border-slate-200 box-border shrink-0"
        style={{ height: '44px', flex: '0 0 auto' }}
      >
        <div className="min-w-0 flex items-center gap-2">
          <FileText className="w-4 h-4 text-rose-600 shrink-0" />
          <h4 className="text-xs sm:text-sm font-bold text-slate-900 truncate max-w-[35vw] sm:max-w-[40vw]" title={fileName}>
            {fileName}
          </h4>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {resolvedFileId && (
            <button
              type="button"
              onClick={() => setViewerMode('onlyoffice')}
              className="inline-flex items-center gap-1 px-2.5 h-7 rounded-md border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold cursor-pointer whitespace-nowrap transition-colors"
              title="Ver PDF con ONLYOFFICE en modo solo lectura"
            >
              <Eye className="w-3.5 h-3.5 text-emerald-600" />
              <span className="hidden md:inline">Ver con ONLYOFFICE</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setViewerMode(viewerMode === 'pdfjs' ? 'native' : 'pdfjs')}
            className={`inline-flex items-center gap-1 px-2.5 h-7 rounded-md border text-xs font-semibold cursor-pointer whitespace-nowrap transition-colors ${
              viewerMode === 'pdfjs'
                ? 'border-emerald-300 bg-emerald-50 text-emerald-800'
                : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-700'
            }`}
            title="Alternar entre visor nativo del navegador y visor alternativo"
          >
            <span className="hidden sm:inline">{viewerMode === 'pdfjs' ? 'Visor nativo' : 'Visor alternativo'}</span>
          </button>

          {inlineUrl && (
            <a
              href={inlineUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 px-2.5 h-7 rounded-md border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold whitespace-nowrap transition-colors"
              title="Abrir en nueva pestaña"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span className="hidden lg:inline">Nueva pestaña</span>
            </a>
          )}

          <button
            type="button"
            onClick={handleDownload}
            className="inline-flex items-center gap-1 px-2.5 h-7 rounded-md bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold cursor-pointer whitespace-nowrap transition-colors"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Descargar</span>
          </button>

          {onClose && (
            <button
              type="button"
              onClick={onClose}
              title="Cerrar"
              aria-label="Cerrar"
              className="inline-flex items-center justify-center gap-1 px-2 h-7 rounded-md border border-slate-200 bg-white hover:bg-rose-50 hover:border-rose-200 hover:text-rose-700 text-slate-700 text-xs font-semibold cursor-pointer whitespace-nowrap transition-colors"
            >
              <X className="w-4 h-4" />
              <span className="hidden sm:inline">Cerrar</span>
            </button>
          )}
        </div>
      </div>

      <div className="relative w-full h-full overflow-hidden bg-slate-200" style={{ flex: '1 1 0%', minHeight: 0 }}>
        {viewerMode === 'native' && inlineUrl ? (
          <iframe
            src={inlineUrl}
            title={fileName}
            className="w-full h-full border-0 block bg-white"
          />
        ) : (
          <PdfCanvasViewer
            docId={docId}
            storedFileId={storedFileId}
            updatedAt={updatedAt}
            sha256={sha256}
            version={version}
            rawBase64={rawBase64}
            viewUrl={inlineUrl || undefined}
            fileName={fileName}
            isFullscreen
            onDownloadOriginal={handleDownload}
            onReplaceMissingFile={onReplaceMissingFile}
          />
        )}
      </div>
    </div>
  );

  if (typeof document === 'undefined') return viewer;
  return createPortal(viewer, document.body);
};
