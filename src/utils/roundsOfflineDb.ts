/**
 * roundsOfflineDb.ts
 * Motor binario offline dedicado en IndexedDB (ManteProRoundsOfflineDB) para rondas y fotografías.
 * Evita serialización síncrona de base64 en localStorage/RAM y garantiza 0 pérdida de fotos con señal débil.
 */

const OFFLINE_DB_NAME = 'ManteProRoundsOfflineDB';
const OFFLINE_DB_VERSION = 2;
const STORE_ROUND_DRAFTS = 'round_drafts';
const STORE_PENDING_PHOTOS = 'pending_photos';

export type OfflineSyncStatus = 'draft' | 'pending_completion' | 'synced' | 'error';
export type PhotoSyncStatus = 'pending' | 'uploading' | 'synced' | 'error';

export interface OfflineRoundDraftRecord {
  id: string;
  updated_at: string;
  client_mutation_id: string;
  sync_status: OfflineSyncStatus;
  round: any;
}

export interface PendingRoundPhotoRecord {
  client_photo_id: string;
  round_id: string;
  point_id: string;
  field_index?: number | null;
  source_type: string;
  mime_type: string;
  size_bytes: number;
  created_at: string;
  sync_status: PhotoSyncStatus;
  blob: Blob;
  remote_url?: string;
  last_error?: string;
}

export const IDB_PHOTO_PREFIX = 'idb-photo://';

export function isIdbPhotoRef(url?: string | null): boolean {
  return typeof url === 'string' && url.startsWith(IDB_PHOTO_PREFIX);
}

export function makeIdbPhotoRef(clientPhotoId: string): string {
  return `${IDB_PHOTO_PREFIX}${clientPhotoId}`;
}

export function extractIdbPhotoId(url?: string | null): string | null {
  if (!isIdbPhotoRef(url)) return null;
  const raw = String(url).slice(IDB_PHOTO_PREFIX.length).trim();
  return raw || null;
}

let dbPromise: Promise<IDBDatabase> | null = null;
const objectUrlCache = new Map<string, string>();
const objectUrlRoundMap = new Map<string, string>();
const pendingObjectUrlLoads = new Map<string, Promise<string | null>>();

function openOfflineDb(): Promise<IDBDatabase> {
  if (typeof window === 'undefined' || !window.indexedDB) {
    return Promise.reject(new Error('IndexedDB no soportado'));
  }
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      try {
        const req = window.indexedDB.open(OFFLINE_DB_NAME, OFFLINE_DB_VERSION);
        req.onupgradeneeded = (evt) => {
          const db = (evt.target as IDBOpenDBRequest).result;
          if (!db.objectStoreNames.contains(STORE_ROUND_DRAFTS)) {
            const drafts = db.createObjectStore(STORE_ROUND_DRAFTS, { keyPath: 'id' });
            drafts.createIndex('sync_status', 'sync_status', { unique: false });
            drafts.createIndex('updated_at', 'updated_at', { unique: false });
          }
          if (!db.objectStoreNames.contains(STORE_PENDING_PHOTOS)) {
            const photos = db.createObjectStore(STORE_PENDING_PHOTOS, { keyPath: 'client_photo_id' });
            photos.createIndex('round_id', 'round_id', { unique: false });
            photos.createIndex('sync_status', 'sync_status', { unique: false });
            photos.createIndex('round_point', ['round_id', 'point_id'], { unique: false });
          } else if (evt.target && (evt.target as IDBOpenDBRequest).transaction) {
            const tx = (evt.target as IDBOpenDBRequest).transaction!;
            const photos = tx.objectStore(STORE_PENDING_PHOTOS);
            if (!photos.indexNames.contains('round_point')) {
              photos.createIndex('round_point', ['round_id', 'point_id'], { unique: false });
            }
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => {
          dbPromise = null;
          reject(req.error);
        };
      } catch (err) {
        dbPromise = null;
        reject(err);
      }
    });
  }
  return dbPromise;
}

export function registerPhotoBlobObjectUrl(clientPhotoId: string, roundId: string, blob: Blob): string | null {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return null;
  const existing = objectUrlCache.get(clientPhotoId);
  if (existing) return existing;
  try {
    const url = URL.createObjectURL(blob);
    objectUrlCache.set(clientPhotoId, url);
    if (roundId) objectUrlRoundMap.set(clientPhotoId, roundId);
    return url;
  } catch {
    return null;
  }
}

export function getCachedPhotoBlobUrl(clientPhotoId: string): string | null {
  return objectUrlCache.get(clientPhotoId) || null;
}

export function revokeCachedPhotoBlobUrl(clientPhotoId: string): void {
  const url = objectUrlCache.get(clientPhotoId);
  if (url) {
    try {
      if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(url);
      }
    } catch {}
    objectUrlCache.delete(clientPhotoId);
  }
  objectUrlRoundMap.delete(clientPhotoId);
}

export function revokeRoundPhotoBlobUrls(roundId: string): void {
  if (!roundId) return;
  for (const [cid, rId] of objectUrlRoundMap.entries()) {
    if (rId === roundId) {
      revokeCachedPhotoBlobUrl(cid);
    }
  }
}

export async function saveRoundDraftRecord(record: OfflineRoundDraftRecord): Promise<void> {
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_ROUND_DRAFTS, 'readwrite');
      tx.objectStore(STORE_ROUND_DRAFTS).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    console.warn('[OfflineDB] saveRoundDraftRecord error:', err);
  }
}

export async function getRoundDraftRecord(roundId: string): Promise<OfflineRoundDraftRecord | null> {
  if (!roundId) return null;
  try {
    const db = await openOfflineDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_ROUND_DRAFTS, 'readonly');
      const req = tx.objectStore(STORE_ROUND_DRAFTS).get(roundId);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function getAllPendingRoundDrafts(): Promise<OfflineRoundDraftRecord[]> {
  try {
    const db = await openOfflineDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_ROUND_DRAFTS, 'readonly');
      const req = tx.objectStore(STORE_ROUND_DRAFTS).getAll();
      req.onsuccess = () => {
        const list = Array.isArray(req.result) ? req.result : [];
        resolve(list.filter((d) => d && d.sync_status !== 'synced'));
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function deleteRoundDraftRecord(roundId: string): Promise<void> {
  if (!roundId) return;
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_ROUND_DRAFTS, 'readwrite');
      tx.objectStore(STORE_ROUND_DRAFTS).delete(roundId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {}
}

export async function savePendingRoundPhoto(record: PendingRoundPhotoRecord): Promise<string | null> {
  const objectUrl = registerPhotoBlobObjectUrl(record.client_photo_id, record.round_id, record.blob);
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_PENDING_PHOTOS, 'readwrite');
      tx.objectStore(STORE_PENDING_PHOTOS).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    console.warn('[OfflineDB] savePendingRoundPhoto error:', err);
  }
  return objectUrl;
}

export async function getPendingRoundPhoto(clientPhotoId: string): Promise<PendingRoundPhotoRecord | null> {
  if (!clientPhotoId) return null;
  try {
    const db = await openOfflineDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_PENDING_PHOTOS, 'readonly');
      const req = tx.objectStore(STORE_PENDING_PHOTOS).get(clientPhotoId);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function ensurePhotoBlobObjectUrl(clientPhotoId: string): Promise<string | null> {
  if (!clientPhotoId) return null;
  const cached = objectUrlCache.get(clientPhotoId);
  if (cached) return cached;
  const inflight = pendingObjectUrlLoads.get(clientPhotoId);
  if (inflight) return inflight;

  const p = (async () => {
    const rec = await getPendingRoundPhoto(clientPhotoId);
    if (!rec) return null;
    if (rec.blob instanceof Blob) {
      return registerPhotoBlobObjectUrl(rec.client_photo_id, rec.round_id, rec.blob);
    }
    if (rec.remote_url) return rec.remote_url;
    return null;
  })().finally(() => {
    pendingObjectUrlLoads.delete(clientPhotoId);
  });

  pendingObjectUrlLoads.set(clientPhotoId, p);
  return p;
}

export async function getAllPhotosForRound(roundId?: string): Promise<PendingRoundPhotoRecord[]> {
  try {
    const db = await openOfflineDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_PENDING_PHOTOS, 'readonly');
      const store = tx.objectStore(STORE_PENDING_PHOTOS);
      const req = roundId ? store.index('round_id').getAll(roundId) : store.getAll();
      req.onsuccess = () => {
        const list = Array.isArray(req.result) ? req.result : [];
        resolve(list.filter((p): p is PendingRoundPhotoRecord => Boolean(p && p.client_photo_id)));
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function getPendingPhotosForRound(roundId?: string): Promise<PendingRoundPhotoRecord[]> {
  const all = await getAllPhotosForRound(roundId);
  return all.filter((p) => p && p.sync_status !== 'synced');
}

export async function getPhotosForRoundPoint(roundId: string, pointId: string): Promise<PendingRoundPhotoRecord[]> {
  if (!roundId || !pointId) return [];
  try {
    const db = await openOfflineDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_PENDING_PHOTOS, 'readonly');
      const store = tx.objectStore(STORE_PENDING_PHOTOS);
      const req = store.indexNames.contains('round_point')
        ? store.index('round_point').getAll([roundId, pointId])
        : store.index('round_id').getAll(roundId);
      req.onsuccess = () => {
        const list = Array.isArray(req.result) ? req.result : [];
        resolve(list.filter((p) => p && p.round_id === roundId && p.point_id === pointId && p.sync_status !== 'synced'));
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function markPendingPhotoStatus(
  clientPhotoId: string,
  syncStatus: PhotoSyncStatus,
  remoteUrl?: string,
  lastError?: string
): Promise<void> {
  if (!clientPhotoId) return;
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_PENDING_PHOTOS, 'readwrite');
      const store = tx.objectStore(STORE_PENDING_PHOTOS);
      const getReq = store.get(clientPhotoId);
      getReq.onsuccess = () => {
        const existing = getReq.result as PendingRoundPhotoRecord | undefined;
        if (!existing) {
          resolve();
          return;
        }
        store.put({
          ...existing,
          sync_status: syncStatus,
          ...(remoteUrl ? { remote_url: remoteUrl } : {}),
          ...(syncStatus === 'synced' ? { last_error: undefined } : lastError !== undefined ? { last_error: lastError } : {})
        });
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {}
}

export async function deletePendingRoundPhoto(clientPhotoId: string): Promise<void> {
  if (!clientPhotoId) return;
  revokeCachedPhotoBlobUrl(clientPhotoId);
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_PENDING_PHOTOS, 'readwrite');
      tx.objectStore(STORE_PENDING_PHOTOS).delete(clientPhotoId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {}
}

export async function deletePhotosForRound(roundId: string): Promise<void> {
  if (!roundId) return;
  revokeRoundPhotoBlobUrls(roundId);
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_PENDING_PHOTOS, 'readwrite');
      const store = tx.objectStore(STORE_PENDING_PHOTOS);
      const req = store.index('round_id').getAllKeys(roundId);
      req.onsuccess = () => {
        const keys = Array.isArray(req.result) ? req.result : [];
        keys.forEach((k) => {
          store.delete(k);
        });
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {}
}

export async function getTotalPendingOfflineCount(): Promise<{ drafts: number; photos: number }> {
  const [drafts, photos] = await Promise.all([
    getAllPendingRoundDrafts(),
    getPendingPhotosForRound()
  ]);
  return {
    drafts: drafts.filter((d) => d.sync_status === 'pending_completion' || d.sync_status === 'error').length,
    photos: photos.length
  };
}
