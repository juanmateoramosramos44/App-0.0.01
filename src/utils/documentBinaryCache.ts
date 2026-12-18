import type { UploadedDocument } from '../types';
import { base64ToUint8Array, inferMimeFromFile } from './excelEngine';

export interface CachedDocumentBinary {
  buffer: ArrayBuffer;
  mimeType: string;
  updatedAt?: string;
  versionKey?: string;
  etag?: string;
}

export type DocumentBinaryLoadResult =
  | { status: 'ok'; data: CachedDocumentBinary }
  | { status: 'missing'; statusCode: number; message: string }
  | { status: 'error'; statusCode?: number; message: string };

const documentBinaryMap = new Map<string, CachedDocumentBinary>();
const inflightBinaryLoads = new Map<string, Promise<DocumentBinaryLoadResult>>();

export function computeDocVersionKey(
  doc?: { sha256?: string; version?: number | string; updatedAt?: string } | null
): string {
  if (!doc) return '';
  if (doc.sha256) return String(doc.sha256);
  if (doc.version !== undefined && doc.version !== null && String(doc.version) !== '') {
    return `v${doc.version}|${doc.updatedAt || ''}`;
  }
  return doc.updatedAt || '';
}

function copyToFreshArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function getCachedDocumentBinary(docId?: string, versionOrUpdatedAt?: string): CachedDocumentBinary | null {
  if (!docId) return null;
  const entry = documentBinaryMap.get(docId);
  if (!entry) return null;
  if (entry.buffer.byteLength === 0) {
    documentBinaryMap.delete(docId);
    return null;
  }
  const entryKey = entry.versionKey ?? entry.updatedAt ?? '';
  if ((versionOrUpdatedAt || '') !== entryKey) {
    documentBinaryMap.delete(docId);
    return null;
  }
  return entry;
}

export function setCachedDocumentBinary(
  docId: string,
  buffer: ArrayBuffer,
  mimeType: string,
  versionOrUpdatedAt?: string,
  etag?: string
): CachedDocumentBinary {
  const safeEntry: CachedDocumentBinary = {
    buffer: buffer.byteLength > 0 ? buffer.slice(0) : buffer,
    mimeType: mimeType || 'application/octet-stream',
    updatedAt: versionOrUpdatedAt,
    versionKey: versionOrUpdatedAt || '',
    ...(etag ? { etag } : {})
  };
  documentBinaryMap.set(docId, safeEntry);
  return safeEntry;
}

export function invalidateCachedDocumentBinary(docId?: string): void {
  if (!docId) return;
  documentBinaryMap.delete(docId);
}

export async function loadDocumentBinaryDetailed(
  doc: Pick<UploadedDocument, 'id' | 'name' | 'mimeType' | 'rawBase64' | 'masterRawBase64' | 'updatedAt' | 'storedFileId' | 'sha256' | 'version'> & {
    viewUrl?: string;
  },
  options?: { forceRefresh?: boolean }
): Promise<DocumentBinaryLoadResult> {
  const docId = doc.id;
  const versionKey = computeDocVersionKey(doc);
  const forceRefresh = Boolean(options?.forceRefresh);
  if (!forceRefresh) {
    const cached = getCachedDocumentBinary(docId, versionKey);
    if (cached) {
      return { status: 'ok', data: cached };
    }

    const inlineRaw = doc.rawBase64 || doc.masterRawBase64;
    if (inlineRaw) {
      try {
        const bytes = base64ToUint8Array(inlineRaw);
        const buffer = copyToFreshArrayBuffer(bytes);
        const mimeType = doc.mimeType || inferMimeFromFile(doc.name);
        const saved = docId
          ? setCachedDocumentBinary(docId, buffer, mimeType, versionKey)
          : { buffer, mimeType, updatedAt: doc.updatedAt, versionKey };
        return { status: 'ok', data: saved };
      } catch (err) {
        console.error(`[Visor] Error decodificando binario en memoria (${doc.name || docId}):`, err);
      }
    }
  } else {
    if (docId) invalidateCachedDocumentBinary(docId);
    if (doc.storedFileId) invalidateCachedDocumentBinary(doc.storedFileId);
  }

  const targetId = doc.storedFileId || docId;
  if (!targetId && !doc.viewUrl) {
    return { status: 'missing', statusCode: 404, message: 'Archivo no encontrado en el servidor.' };
  }

  const inflightKey = `${targetId || doc.viewUrl}::${versionKey}${forceRefresh ? '::force' : ''}`;
  if (!forceRefresh) {
    const existingPromise = inflightBinaryLoads.get(inflightKey);
    if (existingPromise) {
      return existingPromise;
    }
  }

  const fetchPromise = (async (): Promise<DocumentBinaryLoadResult> => {
    let targetUrl = doc.viewUrl || `/api/archivos/${encodeURIComponent(targetId)}/ver`;
    const params: string[] = [];
    if (versionKey && !targetUrl.includes('v=')) {
      params.push(`v=${encodeURIComponent(versionKey)}`);
    }
    if (forceRefresh) {
      params.push(`nocache=${Date.now()}`);
    }
    if (params.length > 0) {
      targetUrl += `${targetUrl.includes('?') ? '&' : '?'}${params.join('&')}`;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => {
      try { controller.abort(); } catch {}
    }, 300000);

    try {
      const res = await fetch(targetUrl, {
        cache: forceRefresh ? 'reload' : 'default',
        signal: controller.signal
      });
      if (!res.ok) {
        let serverDetail = '';
        try {
          serverDetail = await res.text();
        } catch {}
        console.error(
          `[Visor] Error HTTP ${res.status} (${res.statusText || 'Error'}) al cargar "${doc.name || docId}":`,
          serverDetail || targetUrl
        );
        if (res.status === 404 || res.status === 410) {
          return {
            status: 'missing',
            statusCode: res.status,
            message: 'Archivo no encontrado en el servidor.'
          };
        }
        return {
          status: 'error',
          statusCode: res.status,
          message: `Error del servidor (${res.status}) al cargar el archivo.`
        };
      }
      const buffer = await res.arrayBuffer();
      const headerMime = res.headers.get('Content-Type')?.split(';')[0]?.trim();
      const etag = res.headers.get('ETag') || undefined;
      const mimeType = headerMime || doc.mimeType || inferMimeFromFile(doc.name);
      if (docId) {
        return { status: 'ok', data: setCachedDocumentBinary(docId, buffer, mimeType, versionKey, etag) };
      }
      return { status: 'ok', data: { buffer, mimeType, updatedAt: doc.updatedAt, versionKey, etag } };
    } catch (err: any) {
      const cause = err?.name === 'AbortError' ? 'Tiempo de espera agotado (timeout)' : (err?.message || String(err));
      console.error(`[Visor] Error de red cargando "${doc.name || docId}" (${targetUrl}):`, cause);
      return { status: 'error', message: cause };
    } finally {
      clearTimeout(timeoutId);
      inflightBinaryLoads.delete(inflightKey);
    }
  })();

  inflightBinaryLoads.set(inflightKey, fetchPromise);
  return fetchPromise;
}

export async function loadDocumentBinary(
  doc: Pick<UploadedDocument, 'id' | 'name' | 'mimeType' | 'rawBase64' | 'masterRawBase64' | 'updatedAt' | 'storedFileId' | 'sha256' | 'version'> & {
    viewUrl?: string;
  },
  options?: { forceRefresh?: boolean }
): Promise<CachedDocumentBinary | null> {
  const result = await loadDocumentBinaryDetailed(doc, options);
  return result.status === 'ok' ? result.data : null;
}
