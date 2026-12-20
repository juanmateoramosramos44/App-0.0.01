import React, { useEffect, useId, useRef, useState } from 'react';
import { AlertCircle, Download, Eye, Loader2, Pencil, RefreshCw } from 'lucide-react';

declare global {
  interface Window {
    DocsAPI?: {
      DocEditor: new (
        placeholderId: string,
        config: Record<string, any>
      ) => {
        destroyEditor?: () => void;
      };
    };
  }
}

interface OnlyOfficeConfigResponse {
  ok: boolean;
  onlyofficeUrl?: string;
  apiScriptUrl?: string;
  mode?: 'view' | 'edit';
  fileName?: string;
  config?: Record<string, any>;
  error?: string;
  code?: string;
  missingVars?: string[];
}

export interface OnlyOfficeExcelViewerProps {
  fileId: string;
  fileName: string;
  versionKey?: string | number;
  downloadUrl?: string;
  onDownloadOriginal?: () => void;
  isFullscreen?: boolean;
  userName?: string;
  userId?: string;
  onReplaceOriginal?: () => void;
  isReplacing?: boolean;
}

const scriptLoadPromises = new Map<string, Promise<void>>();

function loadOnlyOfficeScript(scriptUrl: string): Promise<void> {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('Navegador no disponible.'));
  }
  let parsed: URL;
  try {
    parsed = new URL(scriptUrl);
  } catch {
    return Promise.reject(new Error('La URL de ONLYOFFICE_URL no es válida.'));
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return Promise.reject(new Error('La URL de ONLYOFFICE_URL debe usar HTTP o HTTPS.'));
  }

  if (window.DocsAPI?.DocEditor) {
    return Promise.resolve();
  }

  const normalizedUrl = parsed.toString();
  const existing = scriptLoadPromises.get(normalizedUrl);
  if (existing) return existing;

  const promise = new Promise<void>((resolve, reject) => {
    const existingTag = document.querySelector<HTMLScriptElement>(
      `script[data-onlyoffice-src="${CSS.escape(normalizedUrl)}"]`
    );
    if (existingTag) {
      existingTag.addEventListener('load', () => resolve(), { once: true });
      existingTag.addEventListener(
        'error',
        () => {
          scriptLoadPromises.delete(normalizedUrl);
          reject(new Error('No se pudo cargar la librería de ONLYOFFICE Docs.'));
        },
        { once: true }
      );
      return;
    }

    const script = document.createElement('script');
    script.src = normalizedUrl;
    script.async = true;
    script.defer = true;
    script.setAttribute('data-onlyoffice-src', normalizedUrl);

    const timeoutId = window.setTimeout(() => {
      scriptLoadPromises.delete(normalizedUrl);
      script.remove();
      reject(new Error('Tiempo de espera agotado al conectar con ONLYOFFICE Docs.'));
    }, 15000);

    script.onload = () => {
      window.clearTimeout(timeoutId);
      if (window.DocsAPI?.DocEditor) {
        resolve();
      } else {
        scriptLoadPromises.delete(normalizedUrl);
        reject(new Error('ONLYOFFICE Docs respondió, pero DocsAPI no está disponible.'));
      }
    };

    script.onerror = () => {
      window.clearTimeout(timeoutId);
      scriptLoadPromises.delete(normalizedUrl);
      script.remove();
      reject(new Error('No se pudo conectar con ONLYOFFICE Docs. Verifica ONLYOFFICE_URL y certificados HTTPS.'));
    };

    document.head.appendChild(script);
  });

  scriptLoadPromises.set(normalizedUrl, promise);
  return promise;
}

export const OnlyOfficeExcelViewer: React.FC<OnlyOfficeExcelViewerProps> = ({
  fileId,
  fileName,
  versionKey,
  downloadUrl,
  onDownloadOriginal,
  isFullscreen = false,
  userName,
  userId,
  onReplaceOriginal,
  isReplacing = false
}) => {
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const [mode, setMode] = useState<'view' | 'edit'>('view');
  const [retrySeed, setRetrySeed] = useState<number>(0);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorMessage, setErrorMessage] = useState<string>('');
  const editorInstanceRef = useRef<{ destroyEditor?: () => void } | null>(null);
  const hostContainerRef = useRef<HTMLDivElement | null>(null);

  const effectiveDownloadUrl =
    downloadUrl || `/api/uploaded-documents/${encodeURIComponent(fileId)}/download`;

  useEffect(() => {
    setMode('view');
  }, [fileId]);

  useEffect(() => {
    let cancelled = false;

    const destroyCurrent = () => {
      const inst = editorInstanceRef.current;
      editorInstanceRef.current = null;
      if (inst && typeof inst.destroyEditor === 'function') {
        try {
          inst.destroyEditor();
        } catch {}
      }
      if (hostContainerRef.current) {
        hostContainerRef.current.replaceChildren();
      }
    };

    destroyCurrent();

    if (!fileId) {
      setStatus('error');
      setErrorMessage('Identificador de archivo Excel no válido.');
      return;
    }

    setStatus('loading');
    setErrorMessage('');

    const init = async () => {
      const params = new URLSearchParams({ mode });
      if (userName) params.set('userName', userName);
      if (userId) params.set('userId', userId);
      if (versionKey !== undefined && versionKey !== null && String(versionKey).trim() !== '') {
        params.set('v', String(versionKey));
      }

      const resp = await fetch(
        `/api/onlyoffice/config/${encodeURIComponent(fileId)}?${params.toString()}`,
        {
          credentials: 'same-origin',
          cache: 'no-store'
        }
      );

      let data: OnlyOfficeConfigResponse | null = null;
      try {
        data = await resp.json();
      } catch {
        data = null;
      }

      if (cancelled) return;

      if (!resp.ok || !data?.ok || !data.apiScriptUrl || !data.config) {
        setStatus('error');
        setErrorMessage(
          data?.error ||
            `No se pudo obtener la configuración de ONLYOFFICE (HTTP ${resp.status}).`
        );
        return;
      }

      await loadOnlyOfficeScript(data.apiScriptUrl);
      if (cancelled) return;

      if (!window.DocsAPI?.DocEditor || !hostContainerRef.current) {
        setStatus('error');
        setErrorMessage('No fue posible inicializar el visor integrado de ONLYOFFICE Docs.');
        return;
      }

      // Fresh child mount div per session so destroyEditor never collides with React DOM reconciliation
      const mountId = `onlyoffice-doc-${reactId}-${mode}-${retrySeed}`;
      const mountEl = document.createElement('div');
      mountEl.id = mountId;
      mountEl.style.width = '100%';
      mountEl.style.height = '100%';
      hostContainerRef.current.replaceChildren(mountEl);

      const finalConfig = {
        ...data.config,
        width: '100%',
        height: '100%',
        events: {
          onAppReady: () => {
            if (!cancelled) setStatus('ready');
          },
          onDocumentReady: () => {
            if (!cancelled) setStatus('ready');
          },
          onError: (event: any) => {
            if (cancelled) return;
            const desc =
              event?.data?.errorDescription ||
              'ONLYOFFICE reportó un error al abrir el archivo Excel.';
            setStatus('error');
            setErrorMessage(String(desc));
          }
        }
      };

      const editor = new window.DocsAPI.DocEditor(mountId, finalConfig);
      editorInstanceRef.current = editor;
      setStatus('ready');
    };

    void init().catch((err: any) => {
      if (cancelled) return;
      setStatus('error');
      setErrorMessage(
        err?.message || 'Error al cargar ONLYOFFICE Docs. Verifica la conexión con el servidor.'
      );
    });

    return () => {
      cancelled = true;
      destroyCurrent();
    };
  }, [fileId, mode, versionKey, retrySeed, reactId, userName, userId]);

  const handleDownload = () => {
    if (onDownloadOriginal) {
      onDownloadOriginal();
      return;
    }
    const separator = effectiveDownloadUrl.includes('?') ? '&' : '?';
    const freshUrl = `${effectiveDownloadUrl}${separator}nocache=1&_t=${Date.now()}`;
    const a = document.createElement('a');
    a.href = freshUrl;
    a.download = fileName || 'documento.xlsx';
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const containerHeightClass = isFullscreen
    ? 'flex-1 min-h-[82vh] h-[calc(100vh-110px)]'
    : 'min-h-[82vh] h-[82vh]';

  return (
    <div className="w-full flex flex-col bg-slate-100">
      {/* Minimal essential controls bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-white border-b border-slate-200 shrink-0">
        <div className="inline-flex items-center rounded-lg border border-slate-200 bg-slate-50 p-0.5">
          <button
            type="button"
            onClick={() => setMode('view')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
              mode === 'view'
                ? 'bg-white text-slate-900 shadow-xs border border-slate-200'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Eye className="w-3.5 h-3.5" />
            <span>Ver (Solo lectura)</span>
          </button>
          <button
            type="button"
            onClick={() => setMode('edit')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
              mode === 'edit'
                ? 'bg-emerald-600 text-white shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Pencil className="w-3.5 h-3.5" />
            <span>Editar Excel</span>
          </button>
        </div>

        <div className="flex items-center gap-2">
          {onReplaceOriginal && (
            <button
              type="button"
              disabled={isReplacing}
              onClick={onReplaceOriginal}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 disabled:opacity-60 text-emerald-800 text-xs font-semibold cursor-pointer transition-colors"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isReplacing ? 'animate-spin' : ''}`} />
              <span>Actualizar</span>
            </button>
          )}
          <button
            type="button"
            onClick={handleDownload}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-900 text-white text-xs font-semibold cursor-pointer transition-colors"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Descargar .xlsx</span>
          </button>
        </div>
      </div>

      {/* Embedded ONLYOFFICE editor viewport */}
      <div className={`relative w-full ${containerHeightClass} bg-slate-100`}>
        <div
          ref={hostContainerRef}
          className={`w-full h-full ${status === 'error' ? 'hidden' : 'block'}`}
        />

        {status === 'loading' && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-slate-100/95 text-slate-700 text-xs font-semibold z-10">
            <Loader2 className="w-7 h-7 animate-spin text-emerald-600" />
            <span>
              {mode === 'edit'
                ? `Abriendo editor de "${fileName}"...`
                : `Cargando "${fileName}" en modo solo lectura...`}
            </span>
          </div>
        )}

        {status === 'error' && (
          <div className="absolute inset-0 flex flex-col items-center justify-center p-8 text-center gap-3 bg-slate-50 z-10">
            <div className="w-12 h-12 rounded-2xl bg-rose-50 border border-rose-200 flex items-center justify-center">
              <AlertCircle className="w-6 h-6 text-rose-600" />
            </div>
            <div className="space-y-1 max-w-lg">
              <h4 className="text-sm font-bold text-slate-900 break-words">{fileName}</h4>
              <p className="text-xs text-rose-700 leading-relaxed">{errorMessage}</p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => setRetrySeed((s) => s + 1)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-800 text-xs font-semibold cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Reintentar</span>
              </button>
              <button
                type="button"
                onClick={handleDownload}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-900 text-white text-xs font-semibold cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Descargar .xlsx</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
