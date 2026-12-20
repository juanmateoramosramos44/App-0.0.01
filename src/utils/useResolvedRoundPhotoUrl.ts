import { useEffect, useState } from 'react';
import {
  isIdbPhotoRef,
  extractIdbPhotoId,
  getCachedPhotoBlobUrl,
  ensurePhotoBlobObjectUrl
} from './roundsOfflineDb';

export type ImageSizeVariant = 'thumb' | 'full' | 'original';

/**
 * Añade ?size=thumb (320px WebP rápido) o ?size=full (1600px WebP nítido)
 * a URLs binarias servidas por `/api/files/...` o `/api/archivos/...`.
 * No altera URLs `data:`, `blob:` ni referencias offline `idb-photo://`.
 */
export function withImageSizeVariant(
  url?: string | null,
  variant: ImageSizeVariant = 'original'
): string {
  if (!url || typeof url !== 'string') return '';
  if (
    variant === 'original' ||
    url.startsWith('data:') ||
    url.startsWith('blob:') ||
    isIdbPhotoRef(url)
  ) {
    return url;
  }
  const isApiBinaryRoute =
    url.includes('/api/files/') || url.includes('/api/archivos/');
  if (!isApiBinaryRoute) return url;

  const [baseAndQuery, hashPart] = url.split('#');
  const qIdx = baseAndQuery.indexOf('?');
  const path = qIdx >= 0 ? baseAndQuery.slice(0, qIdx) : baseAndQuery;
  const search = new URLSearchParams(qIdx >= 0 ? baseAndQuery.slice(qIdx + 1) : '');
  search.set('size', variant);
  const queryString = search.toString();
  return `${path}${queryString ? `?${queryString}` : ''}${hashPart ? `#${hashPart}` : ''}`;
}

/**
 * Resuelve cualquier URL de foto de ronda (incluyendo referencias offline `idb-photo://<cid>`)
 * a una URL lista para renderizar en `<img>` (Blob URL en RAM desde IndexedDB o ruta `/api/files/.../view`).
 */
export function resolveRoundPhotoUrlSync(
  src?: string | null,
  variant: ImageSizeVariant = 'original'
): string {
  if (!src || typeof src !== 'string') return '';
  if (!isIdbPhotoRef(src)) return withImageSizeVariant(src, variant);
  const cid = extractIdbPhotoId(src);
  if (!cid) return '';
  return getCachedPhotoBlobUrl(cid) || '';
}

export function useResolvedRoundPhotoUrl(
  src?: string | null,
  variant: ImageSizeVariant = 'original',
  fallbackClientPhotoId?: string | null
): string {
  const [resolved, setResolved] = useState<string>(() => {
    const sync = resolveRoundPhotoUrlSync(src, variant);
    if (sync) return sync;
    if (fallbackClientPhotoId) return getCachedPhotoBlobUrl(fallbackClientPhotoId) || '';
    return '';
  });

  useEffect(() => {
    if (!src || typeof src !== 'string') {
      if (fallbackClientPhotoId) {
        const hit = getCachedPhotoBlobUrl(fallbackClientPhotoId);
        if (hit) {
          setResolved(hit);
          return;
        }
        let cancelled = false;
        void ensurePhotoBlobObjectUrl(fallbackClientPhotoId).then((url) => {
          if (!cancelled && url) setResolved(url);
        });
        return () => {
          cancelled = true;
        };
      }
      setResolved('');
      return;
    }

    if (!isIdbPhotoRef(src)) {
      setResolved(withImageSizeVariant(src, variant));
      return;
    }

    const cid = extractIdbPhotoId(src) || fallbackClientPhotoId || '';
    if (!cid) {
      setResolved('');
      return;
    }
    const syncHit = getCachedPhotoBlobUrl(cid);
    if (syncHit) {
      setResolved(syncHit);
      return;
    }
    let cancelled = false;
    void ensurePhotoBlobObjectUrl(cid).then((url) => {
      if (!cancelled && url) {
        setResolved(url);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [src, variant, fallbackClientPhotoId]);

  return resolved;
}

export async function resolveLocalFallbackBlobUrl(
  src?: string | null,
  clientPhotoId?: string | null
): Promise<string | null> {
  const cid = clientPhotoId || extractIdbPhotoId(src) || '';
  if (!cid) return null;
  const cached = getCachedPhotoBlobUrl(cid);
  if (cached) return cached;
  return ensurePhotoBlobObjectUrl(cid);
}

