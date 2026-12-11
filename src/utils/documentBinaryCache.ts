import type { UploadedDocument } from '../types';
import { base64ToUint8Array, inferMimeFromFile } from './excelEngine';

export interface CachedDocumentBinary {
  buffer: ArrayBuffer;
  mimeType: string;
  updatedAt?: string;
}

const documentBinaryMap = new Map<string, CachedDocumentBinary>();
const inflightBinaryLoads = new Map<string, Promise<CachedDocumentBinary | null>>();

function copyToFreshArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function getCachedDocumentBinary(docId?: string, updatedAt?: string): CachedDocumentBinary | null {
  if (!docId) return null;
  const entry = documentBinaryMap.get(docId);
  if (!entry) return null;
  if (entry.buffer.byteLength === 0) {
    documentBinaryMap.delete(docId);
    return null;
  }
  if (updatedAt && entry.updatedAt && entry.updatedAt !== updatedAt) {
    return null;
  }
  return entry;
}

export function setCachedDocumentBinary(
  docId: string,
  buffer: ArrayBuffer,
  mimeType: string,
  updatedAt?: string
): CachedDocumentBinary {
  const safeEntry: CachedDocumentBinary = {
    buffer: buffer.byteLength > 0 ? buffer.slice(0) : buffer,
    mimeType: mimeType || 'application/octet-stream',
    updatedAt
  };
  documentBinaryMap.set(docId, safeEntry);
  return safeEntry;
}

export function invalidateCachedDocumentBinary(docId?: string): void {
  if (!docId) return;
  documentBinaryMap.delete(docId);
}

export async function loadDocumentBinary(
  doc: Pick<UploadedDocument, 'id' | 'name' | 'mimeType' | 'rawBase64' | 'masterRawBase64' | 'updatedAt'> & {
    viewUrl?: string;
  }
): Promise<CachedDocumentBinary | null> {
  const docId = doc.id;
  const cached = getCachedDocumentBinary(docId, doc.updatedAt);
  if (cached) {
    return cached;
  }

  const inlineRaw = doc.rawBase64 || doc.masterRawBase64;
  if (inlineRaw) {
    try {
      const bytes = base64ToUint8Array(inlineRaw);
      const buffer = copyToFreshArrayBuffer(bytes);
      const mimeType = doc.mimeType || inferMimeFromFile(doc.name);
      return docId ? setCachedDocumentBinary(docId, buffer, mimeType, doc.updatedAt) : { buffer, mimeType, updatedAt: doc.updatedAt };
    } catch (err) {
      console.error(`[Visor] Error decodificando binario en memoria (${doc.name || docId}):`, err);
    }
  }

  if (!docId && !doc.viewUrl) {
    return null;
  }

  const inflightKey = `${docId || doc.viewUrl}::${doc.updatedAt || ''}`;
  const existingPromise = inflightBinaryLoads.get(inflightKey);
  if (existingPromise) {
    return existingPromise;
  }

  const fetchPromise = (async (): Promise<CachedDocumentBinary | null> => {
    const versionSuffix = doc.updatedAt ? `?v=${encodeURIComponent(doc.updatedAt)}` : '';
    const targetUrl = doc.viewUrl || `/api/files/${encodeURIComponent(docId)}/content${versionSuffix}`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => {
      try { controller.abort(); } catch {}
    }, 300000);

    try {
      const res = await fetch(targetUrl, {
        cache: 'default',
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
        return null;
      }
      const buffer = await res.arrayBuffer();
      const headerMime = res.headers.get('Content-Type')?.split(';')[0]?.trim();
      const mimeType = headerMime || doc.mimeType || inferMimeFromFile(doc.name);
      if (docId) {
        return setCachedDocumentBinary(docId, buffer, mimeType, doc.updatedAt);
      }
      return { buffer, mimeType, updatedAt: doc.updatedAt };
    } catch (err: any) {
      const cause = err?.name === 'AbortError' ? 'Tiempo de espera agotado (timeout)' : (err?.message || String(err));
      console.error(`[Visor] Error de red cargando "${doc.name || docId}" (${targetUrl}):`, cause);
      return null;
    } finally {
      clearTimeout(timeoutId);
      inflightBinaryLoads.delete(inflightKey);
    }
  })();

  inflightBinaryLoads.set(inflightKey, fetchPromise);
  return fetchPromise;
}
