import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, CheckCircle2, Download, Loader2, RefreshCw, Save, X } from 'lucide-react';
import { acquireScrollLock } from '../../utils/scrollLock';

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
    __onlyOfficeOpenCount?: number;
  }
}

interface OnlyOfficeConfigResponse {
  ok: boolean;
  onlyofficeUrl?: string;
  apiScriptUrl?: string;
  mode?: 'view' | 'edit';
  documentType?: 'cell' | 'word' | 'slide' | 'pdf';
  documentKey?: string;
  version?: number;
  lastSavedAt?: string | null;
  fileName?: string;
  config?: Record<string, any>;
  error?: string;
  code?: string;
  missingVars?: string[];
}

interface OnlyOfficeStatusResponse {
  ok: boolean;
  version?: number;
  sha256?: string | null;
  lastSavedAt?: string | null;
  lastError?: string | null;
  status?: 'saved' | 'saving' | 'error';
}

const OnlyOfficeEditorHost = React.memo<{
  hostContainerRef: React.RefObject<HTMLDivElement | null>;
  hidden: boolean;
}>(({ hostContainerRef, hidden }) => (
  <div
    ref={hostContainerRef}
    className={`w-full h-full ${hidden ? 'hidden' : 'block'}`}
  />
));
OnlyOfficeEditorHost.displayName = 'OnlyOfficeEditorHost';

const OnlyOfficeSaveStatus = React.memo<{
  mode: 'view' | 'edit';
  saveState: 'idle' | 'saving' | 'saved' | 'error' | 'syncing_download';
  savedClock: string;
  saveErrorText: string;
  onRetry: () => void;
}>(({ mode, saveState, savedClock, saveErrorText, onRetry }) => {
  if (mode !== 'edit') return null;
  return (
    <div className="hidden sm:flex items-center gap-1.5 text-[11px] font-medium whitespace-nowrap shrink-0">
      {saveState === 'syncing_download' ? (
        <span className="inline-flex items-center gap-1 text-slate-600">
          <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-600" />
          <span>Sincronizando cambios antes de descargar...</span>
        </span>
      ) : saveState === 'saving' ? (
        <span className="inline-flex items-center gap-1 text-slate-600">
          <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-600" />
          <span>Guardando en BD...</span>
        </span>
      ) : saveState === 'error' ? (
        <button
          type="button"
          onClick={onRetry}
          className="inline-flex items-center gap-1 text-rose-700 hover:text-rose-800 cursor-pointer"
          title={saveErrorText || 'Reintentar guardado en BD'}
        >
          <AlertCircle className="w-3.5 h-3.5" />
          <span>Error al guardar • Reintentar</span>
        </button>
      ) : saveState === 'saved' && savedClock ? (
        <span className="inline-flex items-center gap-1 text-emerald-700">
          <CheckCircle2 className="w-3.5 h-3.5" />
          <span>Guardado en BD • {savedClock}</span>
        </span>
      ) : null}
    </div>
  );
});
OnlyOfficeSaveStatus.displayName = 'OnlyOfficeSaveStatus';

export interface OnlyOfficeExcelViewerProps {
  fileId: string;
  fileName: string;
  versionKey?: string | number;
  downloadUrl?: string;
  onDownloadOriginal?: () => void;
  onClose?: () => void;
  initialMode?: 'view' | 'edit';
  allowEdit?: boolean;
  userName?: string;
  userId?: string;
  // Backward-compatible optional props kept so existing callers never break
  isFullscreen?: boolean;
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

function formatSaveTime(iso?: string | null): string {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit', hour12: false });
  } catch {
    return '';
  }
}

export const OnlyOfficeExcelViewer: React.FC<OnlyOfficeExcelViewerProps> = ({
  fileId,
  fileName,
  versionKey,
  downloadUrl,
  onDownloadOriginal,
  onClose,
  initialMode,
  allowEdit = true,
  userName,
  userId
}) => {
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const isPdfFile = /\.pdf$/i.test(fileName || '');
  const resolvedDefaultMode: 'view' | 'edit' = isPdfFile || !allowEdit ? 'view' : (initialMode || 'edit');

  const [mode] = useState<'view' | 'edit'>(resolvedDefaultMode);
  const [retrySeed, setRetrySeed] = useState<number>(0);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error' | 'syncing_download'>('idle');
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(null);
  const [saveErrorText, setSaveErrorText] = useState<string>('');
  const [isDirty, setIsDirty] = useState<boolean>(false);
  const [closeOverlayState, setCloseOverlayState] = useState<'idle' | 'saving' | 'error'>('idle');

  const editorInstanceRef = useRef<{ destroyEditor?: () => void } | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const hostContainerRef = useRef<HTMLDivElement | null>(null);
  const documentKeyRef = useRef<string>('');
  const lastVersionRef = useRef<number>(0);
  const saveInFlightRef = useRef<Promise<boolean> | null>(null);
  const dirtyDebounceRef = useRef<number | null>(null);

  const effectiveDownloadUrl =
    downloadUrl || `/api/uploaded-documents/${encodeURIComponent(fileId)}/download`;

  const syncIframeSize = useCallback(() => {
    const host = hostContainerRef.current;
    if (!host) return;
    const iframe = host.querySelector('iframe');
    if (iframe) {
      iframe.style.width = '100%';
      iframe.style.height = '100%';
      iframe.style.border = '0';
      iframe.style.display = 'block';
    }
  }, []);

  const pollCommitStatus = useCallback(async (minVersion?: number, timeoutMs: number = 9000): Promise<OnlyOfficeStatusResponse | null> => {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      try {
        const res = await fetch(`/api/onlyoffice/status/${encodeURIComponent(fileId)}`, {
          cache: 'no-store',
          credentials: 'same-origin'
        });
        if (res.ok) {
          const json: OnlyOfficeStatusResponse = await res.json();
          if (json.status === 'error' && json.lastError) {
            return json;
          }
          if (minVersion !== undefined && Number(json.version || 0) > minVersion) {
            return json;
          }
          if (minVersion === undefined && json.status !== 'saving') {
            return json;
          }
        }
      } catch {}
      await new Promise((r) => window.setTimeout(r, 450));
    }
    return null;
  }, [fileId]);

  const triggerForceSave = useCallback(async (opts?: { forDownload?: boolean }): Promise<boolean> => {
    if (mode !== 'edit' || !fileId) return true;
    if (saveInFlightRef.current) {
      return saveInFlightRef.current;
    }

    const runSave = async (): Promise<boolean> => {
      const baseVersion = lastVersionRef.current;
      setSaveErrorText('');
      setSaveState(opts?.forDownload ? 'syncing_download' : 'saving');
      try {
        const resp = await fetch(`/api/onlyoffice/forcesave/${encodeURIComponent(fileId)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ key: documentKeyRef.current || undefined })
        });
        const json = await resp.json().catch(() => ({}));
        if (!resp.ok || json.ok === false) {
          setSaveState('error');
          setSaveErrorText(json?.error || 'Error al guardar cambios en la base de datos.');
          return false;
        }
        if (json.noChanges) {
          setIsDirty(false);
          setSaveState('saved');
          setLastSavedAt((prev) => prev || new Date().toISOString());
          return true;
        }
        const committed = await pollCommitStatus(baseVersion, 12000);
        if (committed === null) {
          setSaveState('error');
          setSaveErrorText('No se confirmó el guardado en la base de datos (tiempo agotado). Verifica la conexión e inténtalo de nuevo.');
          return false;
        }
        if (committed.status === 'error') {
          setSaveState('error');
          setSaveErrorText(committed.lastError || 'Error al guardar cambios en la base de datos.');
          return false;
        }
        if (committed.version && Number(committed.version) > baseVersion) {
          lastVersionRef.current = Number(committed.version);
        }
        if (committed.lastSavedAt) {
          setLastSavedAt(committed.lastSavedAt);
        } else {
          setLastSavedAt(new Date().toISOString());
        }
        setIsDirty(false);
        setSaveState('saved');
        return true;
      } catch (err: any) {
        setSaveState('error');
        setSaveErrorText(err?.message || 'Error de red al guardar en la base de datos.');
        return false;
      }
    };

    const promise = runSave().finally(() => {
      saveInFlightRef.current = null;
    });
    saveInFlightRef.current = promise;
    return promise;
  }, [fileId, mode, pollCommitStatus]);

  // Keep iframe strictly matched to the flex viewport on every resize
  useEffect(() => {
    const vp = viewportRef.current;
    syncIframeSize();
    window.addEventListener('resize', syncIframeSize);
    let ro: ResizeObserver | null = null;
    if (vp && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => syncIframeSize());
      ro.observe(vp);
    }
    return () => {
      window.removeEventListener('resize', syncIframeSize);
      if (ro) ro.disconnect();
    };
  }, [syncIframeSize, status]);

  // Ref-counted scroll lock + global active-editor flag so background polling pauses while editing
  useEffect(() => {
    window.__onlyOfficeOpenCount = (window.__onlyOfficeOpenCount || 0) + 1;
    window.dispatchEvent(new CustomEvent('onlyoffice-visibility-change', { detail: { open: true } }));
    const releaseScroll = acquireScrollLock();
    return () => {
      releaseScroll();
      const next = Math.max(0, (window.__onlyOfficeOpenCount || 1) - 1);
      window.__onlyOfficeOpenCount = next;
      window.dispatchEvent(new CustomEvent('onlyoffice-visibility-change', { detail: { open: next > 0 } }));
    };
  }, []);

  // Initialize ONLYOFFICE Docs editor directly fullscreen
  // Refs estables para que cambios de estado de guardado o props del padre jamás desmonten ni reinicien ONLYOFFICE
  const userNameRef = useRef(userName);
  const userIdRef = useRef(userId);
  const versionKeyRef = useRef(versionKey);
  const syncIframeSizeRef = useRef(syncIframeSize);
  const pollCommitStatusRef = useRef(pollCommitStatus);
  const triggerForceSaveRef = useRef(triggerForceSave);
  userNameRef.current = userName;
  userIdRef.current = userId;
  versionKeyRef.current = versionKey;
  syncIframeSizeRef.current = syncIframeSize;
  pollCommitStatusRef.current = pollCommitStatus;
  triggerForceSaveRef.current = triggerForceSave;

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
      setErrorMessage('Identificador de archivo no válido.');
      return;
    }

    setStatus('loading');
    setErrorMessage('');
    setSaveState('idle');
    setSaveErrorText('');
    setIsDirty(false);

    const init = async () => {
      const params = new URLSearchParams({ mode });
      if (userNameRef.current) params.set('userName', userNameRef.current);
      if (userIdRef.current) params.set('userId', userIdRef.current);
      // Tomar versionKey solo al abrir la sesión; nunca re-ejecutar el efecto ni cambiar key mientras se edita
      const initialV = versionKeyRef.current;
      if (initialV !== undefined && initialV !== null && String(initialV).trim() !== '') {
        params.set('v', String(initialV));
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
            'Archivo no encontrado en la base de datos: requiere volver a subirse'
        );
        return;
      }

      documentKeyRef.current = String(data.documentKey || data.config?.document?.key || '');
      lastVersionRef.current = Number(data.version || 1);
      if (data.lastSavedAt) {
        setLastSavedAt(data.lastSavedAt);
        setSaveState('saved');
      }

      await loadOnlyOfficeScript(data.apiScriptUrl);
      if (cancelled) return;

      if (!window.DocsAPI?.DocEditor || !hostContainerRef.current) {
        setStatus('error');
        setErrorMessage('No fue posible inicializar el visor integrado de ONLYOFFICE Docs.');
        return;
      }

      const mountId = `onlyoffice-doc-${reactId}-${mode}-${retrySeed}`;
      const mountEl = document.createElement('div');
      mountEl.id = mountId;
      mountEl.style.width = '100%';
      mountEl.style.height = '100%';
      mountEl.style.display = 'block';
      hostContainerRef.current.replaceChildren(mountEl);

      const finalConfig = {
        ...data.config,
        width: '100%',
        height: '100%',
        events: {
          onAppReady: () => {
            if (!cancelled) {
              setStatus('ready');
              syncIframeSizeRef.current();
            }
          },
          onDocumentReady: () => {
            if (!cancelled) {
              setStatus('ready');
              syncIframeSizeRef.current();
            }
          },
          onDocumentStateChange: (event: any) => {
            if (cancelled || mode !== 'edit') return;
            const changed = Boolean(event?.data);
            setIsDirty(changed);
            if (changed) {
              if (dirtyDebounceRef.current) window.clearTimeout(dirtyDebounceRef.current);
              dirtyDebounceRef.current = window.setTimeout(() => {
                void triggerForceSaveRef.current();
              }, 9500);
            } else {
              void pollCommitStatusRef.current(undefined, 4000).then((st) => {
                if (!cancelled && st?.lastSavedAt) {
                  setLastSavedAt(st.lastSavedAt);
                  setSaveState('saved');
                  if (st.version) lastVersionRef.current = st.version;
                }
              });
            }
          },
          onError: (event: any) => {
            if (cancelled) return;
            const desc =
              event?.data?.errorDescription ||
              'ONLYOFFICE reportó un error al abrir el archivo.';
            setStatus('error');
            setErrorMessage(String(desc));
          }
        }
      };

      const editor = new window.DocsAPI.DocEditor(mountId, finalConfig);
      editorInstanceRef.current = editor;
      setStatus('ready');
      window.setTimeout(() => syncIframeSizeRef.current(), 150);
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
      if (dirtyDebounceRef.current) window.clearTimeout(dirtyDebounceRef.current);
      destroyCurrent();
    };
  }, [fileId, mode, retrySeed, reactId]);

  const handleDownload = useCallback(async () => {
    if (mode === 'edit' && (isDirty || saveState === 'saving' || saveState === 'error')) {
      const ok = await triggerForceSave({ forDownload: true });
      if (!ok) {
        setCloseOverlayState('error');
        return;
      }
    }
    if (onDownloadOriginal) {
      onDownloadOriginal();
      return;
    }
    const separator = effectiveDownloadUrl.includes('?') ? '&' : '?';
    const freshUrl = `${effectiveDownloadUrl}${separator}nocache=1&_t=${Date.now()}`;
    const a = document.createElement('a');
    a.href = freshUrl;
    a.download = fileName || 'documento';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }, [effectiveDownloadUrl, fileName, isDirty, mode, onDownloadOriginal, saveState, triggerForceSave]);

  const handleClose = useCallback(async () => {
    if (mode === 'edit' && (isDirty || saveState === 'saving' || saveState === 'error' || saveInFlightRef.current)) {
      if (dirtyDebounceRef.current) {
        window.clearTimeout(dirtyDebounceRef.current);
        dirtyDebounceRef.current = null;
      }
      setCloseOverlayState('saving');
      const ok = await triggerForceSave();
      if (!ok) {
        setCloseOverlayState('error');
        return;
      }
      setCloseOverlayState('idle');
    }
    if (onClose) onClose();
  }, [isDirty, mode, onClose, saveState, triggerForceSave]);

  useEffect(() => {
    if (!onClose) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        void handleClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleClose, onClose]);

  const savedClock = formatSaveTime(lastSavedAt);

  const handleRetrySave = useCallback(() => {
    void triggerForceSave();
  }, [triggerForceSave]);

  const content = (
    <div
      className="fixed inset-0 z-[2300] flex flex-col bg-[#E4ECE8] overflow-hidden box-border"
      style={{ width: '100vw', height: '100dvh', contain: 'layout style' }}
    >
      {/* Clean compact ~44px header: filename | DB save status | Guardar ahora | Descargar | Cerrar */}
      <div
        className="relative z-20 flex items-center justify-between gap-2 px-3 bg-white border-b border-slate-200 box-border shrink-0"
        style={{ height: '44px', flex: '0 0 auto' }}
      >
        <div className="min-w-0 flex items-center gap-3">
          <h4 className="text-xs sm:text-sm font-bold text-slate-900 truncate max-w-[40vw] sm:max-w-[45vw]" title={fileName}>
            {fileName}
          </h4>

          <OnlyOfficeSaveStatus
            mode={mode}
            saveState={saveState}
            savedClock={savedClock}
            saveErrorText={saveErrorText}
            onRetry={handleRetrySave}
          />
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {mode === 'edit' && (
            <button
              type="button"
              disabled={saveState === 'saving' || saveState === 'syncing_download'}
              onClick={() => void triggerForceSave()}
              className="inline-flex items-center gap-1 px-2.5 h-7 rounded-md border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-60 text-slate-700 text-xs font-semibold cursor-pointer whitespace-nowrap transition-colors"
            >
              {saveState === 'saving' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-600" />
              ) : (
                <Save className="w-3.5 h-3.5 text-emerald-600" />
              )}
              <span className="hidden sm:inline">Guardar ahora</span>
            </button>
          )}

          <button
            type="button"
            disabled={saveState === 'syncing_download'}
            onClick={() => void handleDownload()}
            className="inline-flex items-center gap-1 px-2.5 h-7 rounded-md bg-slate-900 hover:bg-slate-800 disabled:opacity-60 text-white text-xs font-semibold cursor-pointer whitespace-nowrap transition-colors"
          >
            {saveState === 'syncing_download' ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Download className="w-3.5 h-3.5" />
            )}
            <span>Descargar</span>
          </button>

          {onClose && (
            <button
              type="button"
              onClick={() => void handleClose()}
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

      {/* ONLYOFFICE flex viewport — guarantees zero clipping of sheet tabs, formula bar & scrollbars */}
      <div
        ref={viewportRef}
        className="relative w-full h-full overflow-hidden bg-slate-100"
        style={{ flex: '1 1 0%', minHeight: 0 }}
      >
        <OnlyOfficeEditorHost
          hostContainerRef={hostContainerRef}
          hidden={status === 'error'}
        />

        {status === 'loading' && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-slate-100/95 text-slate-700 text-xs font-semibold z-10">
            <Loader2 className="w-7 h-7 animate-spin text-emerald-600" />
            <span>Cargando "{fileName}"...</span>
          </div>
        )}

        {closeOverlayState !== 'idle' && (
          <div className="absolute inset-0 flex items-center justify-center p-4 bg-slate-950/65 z-30">
            <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 max-w-md w-full p-6 text-center space-y-4">
              {closeOverlayState === 'saving' ? (
                <>
                  <div className="w-12 h-12 rounded-2xl bg-emerald-50 border border-emerald-200 flex items-center justify-center mx-auto">
                    <Loader2 className="w-6 h-6 animate-spin text-emerald-600" />
                  </div>
                  <div className="space-y-1">
                    <h5 className="text-sm font-extrabold text-slate-900">
                      Guardando cambios en la base de datos...
                    </h5>
                    <p className="text-xs text-slate-600 leading-relaxed">
                      Espera un momento mientras confirmamos la última versión de "{fileName}" en PostgreSQL antes de cerrar.
                    </p>
                  </div>
                </>
              ) : (
                <>
                  <div className="w-12 h-12 rounded-2xl bg-rose-50 border border-rose-200 flex items-center justify-center mx-auto">
                    <AlertCircle className="w-6 h-6 text-rose-600" />
                  </div>
                  <div className="space-y-1">
                    <h5 className="text-sm font-extrabold text-slate-900">
                      No se pudo confirmar el guardado
                    </h5>
                    <p className="text-xs text-slate-600 leading-relaxed">
                      {saveErrorText || 'Ocurrió un problema de red o el servidor aún no confirmó los cambios en la base de datos.'}
                    </p>
                  </div>
                  <div className="flex items-center justify-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => void handleClose()}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-sm cursor-pointer transition-colors"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>Reintentar guardado</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setCloseOverlayState('idle')}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold cursor-pointer transition-colors"
                    >
                      <span>Seguir editando</span>
                    </button>
                  </div>
                </>
              )}
            </div>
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
                onClick={() => void handleDownload()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Descargar</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );

  if (typeof document === 'undefined') return content;
  return createPortal(content, document.body);
};

export const OnlyOfficeViewer = OnlyOfficeExcelViewer;
