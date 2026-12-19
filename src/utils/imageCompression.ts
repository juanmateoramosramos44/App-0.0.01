import {
  isIdbPhotoRef,
  extractIdbPhotoId
} from './roundsOfflineDb';

export const DEFAULT_MAX_PHOTO_BYTES = 300 * 1024; // Compresión equilibrada (~1280px, 0.78 calidad, <=300 KB)
export const DEFAULT_CAPTURE_MAX_DIM = 1280;
export const DEFAULT_CAPTURE_QUALITY = 0.78;

export interface ImageCompressionOptions {
  maxDimension?: number;
  quality?: number;
  maxBytes?: number;
}

/**
 * Genera un UUID v4 único para idempotencia estricta de fotografías en rondas (client_photo_id).
 */
export function generateClientPhotoId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {}
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Normaliza la URL de una foto de ronda para comparaciones estables sin falsos duplicados
 * entre variantes /view y /content o espacios en blanco.
 */
export function normalizeRoundPhotoIdentity(url?: string | null): string {
  if (!url || typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (isIdbPhotoRef(trimmed)) {
    const cid = extractIdbPhotoId(trimmed);
    return cid ? `idb:${cid}` : trimmed;
  }
  const apiMatch = /^\/api\/(?:files|archivos)\/([^/?#]+)\/(?:view|content|ver)(?:[?#].*)?$/.exec(trimmed);
  if (apiMatch && apiMatch[1]) {
    return `sf:${apiMatch[1]}`;
  }
  return trimmed;
}

/**
 * Calcula una huella determinística rápida del contenido de una URL o DataURL para deduplicación.
 */
export function computePhotoSignature(url?: string | null): string {
  if (!url || typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (!trimmed) return '';
  const apiMatch = /^\/api\/(?:files|archivos)\/([^/?#]+)\/(?:view|content|ver)(?:[?#].*)?$/.exec(trimmed);
  if (apiMatch && apiMatch[1]) {
    return `sf:${apiMatch[1]}`;
  }
  let hash1 = 0x811c9dc5;
  let hash2 = 0x9e3779b9;
  const step = Math.max(1, Math.floor(trimmed.length / 2048));
  for (let i = 0; i < trimmed.length; i += step) {
    const code = trimmed.charCodeAt(i);
    hash1 ^= code;
    hash1 = Math.imul(hash1, 0x01000193);
    hash2 ^= code + i;
    hash2 = Math.imul(hash2, 0x85ebca6b);
  }
  return `sig:${trimmed.length}:${(hash1 >>> 0).toString(16)}_${(hash2 >>> 0).toString(16)}`;
}

/**
 * Convierte un DataURL de imagen a Blob y devuelve una URL blob: ligera para vista previa inmediata en RAM.
 */
export function dataUrlToBlobObjectUrl(dataUrl: string): string | null {
  if (typeof window === 'undefined' || typeof URL === 'undefined' || !URL.createObjectURL) return null;
  if (!dataUrl || !dataUrl.startsWith('data:image/')) return null;
  try {
    const commaIdx = dataUrl.indexOf(',');
    if (commaIdx < 0) return null;
    const header = dataUrl.slice(5, commaIdx);
    const mimeMatch = /^([^;]+)/.exec(header);
    const mime = mimeMatch ? mimeMatch[1] : 'image/jpeg';
    const b64 = dataUrl.slice(commaIdx + 1);
    const binStr = atob(b64);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) {
      bytes[i] = binStr.charCodeAt(i);
    }
    const blob = new Blob([bytes], { type: mime });
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
}

export function revokeBlobObjectUrl(url?: string | null): void {
  if (!url || typeof url !== 'string' || !url.startsWith('blob:')) return;
  try {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url);
    }
  } catch {}
}

/**
 * Calcula el peso real en bytes de una cadena Base64 / DataURL.
 */
export function estimateDataUrlBytes(dataUrl: string): number {
  if (!dataUrl || typeof dataUrl !== 'string') return 0;
  const commaIdx = dataUrl.indexOf(',');
  const base64Part = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
  const paddingMatch = base64Part.match(/=+$/);
  const padding = paddingMatch ? paddingMatch[0].length : 0;
  return Math.max(0, Math.floor((base64Part.length * 3) / 4) - padding);
}

/**
 * Comprime cualquier imagen DataURL / Base64 localmente usando Canvas HTML5
 * con resolución equilibrada (1280px, calidad 0.75) hasta <= maxBytes (por defecto <= 260KB).
 */
export function compressImageDataUrl(
  dataUrl: string,
  options: ImageCompressionOptions = {}
): Promise<string> {
  const {
    maxDimension = DEFAULT_CAPTURE_MAX_DIM,
    quality = DEFAULT_CAPTURE_QUALITY,
    maxBytes = DEFAULT_MAX_PHOTO_BYTES
  } = options;

  if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
    return Promise.resolve(dataUrl);
  }

  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.resolve(dataUrl);
  }

  // Ruta rápida: si ya es JPEG y pesa <= maxBytes, no re-comprimir innecesariamente
  if (dataUrl.startsWith('data:image/jpeg') && estimateDataUrlBytes(dataUrl) <= maxBytes) {
    return Promise.resolve(dataUrl);
  }

  return new Promise((resolve) => {
    const img = new Image();
    let canvas: HTMLCanvasElement | null = null;
    let settled = false;

    const cleanup = () => {
      img.onload = null;
      img.onerror = null;
      try {
        img.src = '';
      } catch {}
      if (canvas) {
        try {
          canvas.width = 0;
          canvas.height = 0;
        } catch {}
        canvas = null;
      }
    };

    const finish = (result: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    img.onload = () => {
      try {
        const naturalWidth = img.naturalWidth || img.width;
        const naturalHeight = img.naturalHeight || img.height;

        if (!naturalWidth || !naturalHeight) {
          finish(dataUrl);
          return;
        }

        const dimensionSteps = [maxDimension, 1024, 840, 680].filter(
          (d, idx, arr) => d <= maxDimension && arr.indexOf(d) === idx
        );
        if (dimensionSteps.length === 0) dimensionSteps.push(maxDimension);

        const qualitySteps = [quality, 0.65, 0.55, 0.45, 0.35].filter(
          (q, idx, arr) => q <= quality && arr.indexOf(q) === idx
        );
        if (qualitySteps.length === 0) qualitySteps.push(0.55);

        let bestResult = dataUrl;
        let bestBytes = estimateDataUrlBytes(dataUrl);

        canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          finish(dataUrl);
          return;
        }

        for (const dim of dimensionSteps) {
          let targetWidth = naturalWidth;
          let targetHeight = naturalHeight;
          if (naturalWidth > dim || naturalHeight > dim) {
            const ratio = Math.min(dim / naturalWidth, dim / naturalHeight);
            targetWidth = Math.max(1, Math.round(naturalWidth * ratio));
            targetHeight = Math.max(1, Math.round(naturalHeight * ratio));
          }

          canvas.width = targetWidth;
          canvas.height = targetHeight;
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, targetWidth, targetHeight);
          ctx.drawImage(img, 0, 0, targetWidth, targetHeight);

          for (const q of qualitySteps) {
            const candidate = canvas.toDataURL('image/jpeg', q);
            if (!candidate || !candidate.startsWith('data:image/jpeg')) continue;
            const candidateBytes = estimateDataUrlBytes(candidate);
            if (candidateBytes < bestBytes) {
              bestResult = candidate;
              bestBytes = candidateBytes;
            }
            if (candidateBytes <= maxBytes) {
              finish(candidate);
              return;
            }
          }
        }

        finish(bestResult);
      } catch {
        finish(dataUrl);
      }
    };
    img.onerror = () => finish(dataUrl);
    img.src = dataUrl;
  });
}

export interface CompressedImageBlobResult {
  blob: Blob;
  mimeType: string;
  sizeBytes: number;
  width: number;
  height: number;
}

/**
 * Comprime cualquier File o Blob directamente a Blob binario (1024-1280px, WebP/JPEG 0.68-0.75, ~80-200 KB)
 * sin generar ni retener cadenas Base64 pesadas en RAM ni localStorage.
 */
export async function compressImageToBlob(
  fileOrBlob: File | Blob,
  options: ImageCompressionOptions = {}
): Promise<CompressedImageBlobResult> {
  const {
    maxDimension = 1200,
    quality = 0.72,
    maxBytes = 200 * 1024
  } = options;

  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return {
      blob: fileOrBlob,
      mimeType: fileOrBlob.type || 'image/jpeg',
      sizeBytes: fileOrBlob.size,
      width: 0,
      height: 0
    };
  }

  // Si ya es compacto y ligero (<= 160 KB) en formato webp/jpeg, devolver directo sin pérdida extra
  if (
    (fileOrBlob.type === 'image/jpeg' || fileOrBlob.type === 'image/webp') &&
    fileOrBlob.size > 0 &&
    fileOrBlob.size <= 160 * 1024
  ) {
    return {
      blob: fileOrBlob,
      mimeType: fileOrBlob.type,
      sizeBytes: fileOrBlob.size,
      width: 0,
      height: 0
    };
  }

  const inputObjectUrl = URL.createObjectURL(fileOrBlob);
  const img = new Image();
  let canvas: HTMLCanvasElement | null = null;

  try {
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Image decode failed'));
      img.src = inputObjectUrl;
    });

    const naturalWidth = img.naturalWidth || img.width;
    const naturalHeight = img.naturalHeight || img.height;
    if (!naturalWidth || !naturalHeight) {
      return {
        blob: fileOrBlob,
        mimeType: fileOrBlob.type || 'image/jpeg',
        sizeBytes: fileOrBlob.size,
        width: 0,
        height: 0
      };
    }

    canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return {
        blob: fileOrBlob,
        mimeType: fileOrBlob.type || 'image/jpeg',
        sizeBytes: fileOrBlob.size,
        width: naturalWidth,
        height: naturalHeight
      };
    }

    const toBlobAsync = (c: HTMLCanvasElement, mime: string, q: number): Promise<Blob | null> =>
      new Promise((res) => {
        try {
          c.toBlob((b) => res(b), mime, q);
        } catch {
          res(null);
        }
      });

    const dimensionSteps = [maxDimension, 1024, 840].filter(
      (d, idx, arr) => d <= maxDimension && arr.indexOf(d) === idx
    );
    if (dimensionSteps.length === 0) dimensionSteps.push(maxDimension);

    const qualitySteps = [quality, 0.65, 0.55].filter(
      (q, idx, arr) => q <= quality && arr.indexOf(q) === idx
    );
    if (qualitySteps.length === 0) qualitySteps.push(0.65);

    let bestBlob: Blob = fileOrBlob;
    let bestWidth = naturalWidth;
    let bestHeight = naturalHeight;

    for (const dim of dimensionSteps) {
      let targetWidth = naturalWidth;
      let targetHeight = naturalHeight;
      if (naturalWidth > dim || naturalHeight > dim) {
        const ratio = Math.min(dim / naturalWidth, dim / naturalHeight);
        targetWidth = Math.max(1, Math.round(naturalWidth * ratio));
        targetHeight = Math.max(1, Math.round(naturalHeight * ratio));
      }

      canvas.width = targetWidth;
      canvas.height = targetHeight;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, targetWidth, targetHeight);
      ctx.drawImage(img, 0, 0, targetWidth, targetHeight);

      for (const q of qualitySteps) {
        const webpBlob = await toBlobAsync(canvas, 'image/webp', q);
        const candidate =
          webpBlob && webpBlob.type === 'image/webp' && webpBlob.size > 0
            ? webpBlob
            : await toBlobAsync(canvas, 'image/jpeg', q);

        if (candidate && candidate.size > 0) {
          if (candidate.size < bestBlob.size || bestBlob === fileOrBlob) {
            bestBlob = candidate;
            bestWidth = targetWidth;
            bestHeight = targetHeight;
          }
          if (candidate.size <= maxBytes) {
            return {
              blob: candidate,
              mimeType: candidate.type || 'image/jpeg',
              sizeBytes: candidate.size,
              width: targetWidth,
              height: targetHeight
            };
          }
        }
      }
    }

    return {
      blob: bestBlob,
      mimeType: bestBlob.type || fileOrBlob.type || 'image/jpeg',
      sizeBytes: bestBlob.size,
      width: bestWidth,
      height: bestHeight
    };
  } catch {
    return {
      blob: fileOrBlob,
      mimeType: fileOrBlob.type || 'image/jpeg',
      sizeBytes: fileOrBlob.size,
      width: 0,
      height: 0
    };
  } finally {
    img.onload = null;
    img.onerror = null;
    try {
      img.src = '';
    } catch {}
    if (canvas) {
      try {
        canvas.width = 0;
        canvas.height = 0;
      } catch {}
      canvas = null;
    }
    try {
      URL.revokeObjectURL(inputObjectUrl);
    } catch {}
  }
}

/**
 * Lee un archivo File / Blob de imagen y lo comprime localmente al instante <= maxBytes.
 */
export function compressImageFile(
  file: File | Blob,
  optionsOrMaxDim: ImageCompressionOptions | number = {},
  qualityArg?: number,
  maxBytesArg?: number
): Promise<string> {
  const options: ImageCompressionOptions = typeof optionsOrMaxDim === 'number'
    ? { maxDimension: optionsOrMaxDim, quality: qualityArg, maxBytes: maxBytesArg }
    : optionsOrMaxDim;

  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = async (ev) => {
      const raw = ev.target?.result;
      if (typeof raw !== 'string') {
        reject(new Error('No se pudo leer el archivo de imagen'));
        return;
      }
      const compressed = await compressImageDataUrl(raw, options);
      resolve(compressed);
    };
    reader.onerror = () => reject(new Error('Error al leer la imagen seleccionada'));
    reader.readAsDataURL(file);
  });
}

/**
 * Deduplica estrictamente listas de fotos por client_photo_id, identidad /api/files y firma de contenido.
 * Si dos fuentes (local data:image/... y servidor /api/files/...) comparten el mismo client_photo_id,
 * conserva la versión más liviana/canónica (/api/files/ si está disponible) sin duplicar jamás.
 */
export function mergePhotosWithClientIds(
  sources: Array<{
    urls?: (string | undefined | null)[];
    photos?: (string | undefined | null)[];
    clientIds?: Record<string, string>;
    photoClientIds?: Record<string, string>;
  }>,
  removedKeys?: Set<string>
): { photos: string[]; photoClientIds?: Record<string, string> } {
  const orderedKeys: string[] = [];
  const chosenUrlByKey = new Map<string, string>();
  const cidByKey = new Map<string, string>();
  const keyByCid = new Map<string, string>();
  const keyByNormUrl = new Map<string, string>();
  const keyBySig = new Map<string, string>();

  const isServerUrl = (u: string) => u.startsWith('/api/files/') || u.startsWith('http://') || u.startsWith('https://');

  for (const src of sources) {
    const list = Array.isArray(src?.urls) ? src.urls : (Array.isArray(src?.photos) ? src.photos : null);
    if (!src || !list) continue;
    const cids = src.clientIds || src.photoClientIds || {};
    for (const rawUrl of list) {
      if (!isValidRoundPhotoUrl(rawUrl)) continue;
      const trimmed = (rawUrl as string).trim();
      const norm = normalizeRoundPhotoIdentity(trimmed);
      const cid = cids[trimmed] || cids[norm] || extractIdbPhotoId(trimmed) || undefined;
      const sig = computePhotoSignature(trimmed);

      if (
        removedKeys &&
        removedKeys.size > 0 &&
        (removedKeys.has(trimmed) ||
          removedKeys.has(norm) ||
          (cid && removedKeys.has(cid)) ||
          (sig && removedKeys.has(sig)))
      ) {
        continue;
      }

      let matchedKey =
        (cid && keyByCid.get(cid)) ||
        keyByNormUrl.get(norm) ||
        (sig ? keyBySig.get(sig) : undefined);

      if (!matchedKey) {
        matchedKey = cid ? `cid:${cid}` : (norm || sig || trimmed);
        orderedKeys.push(matchedKey);
        chosenUrlByKey.set(matchedKey, trimmed);
      } else {
        const existingUrl = chosenUrlByKey.get(matchedKey) || '';
        // Preferir la URL servida desde PostgreSQL (/api/files/...) sobre DataURL local si ambas comparten el mismo client_photo_id
        if (isServerUrl(trimmed) && !isServerUrl(existingUrl)) {
          chosenUrlByKey.set(matchedKey, trimmed);
        }
      }

      if (cid) {
        cidByKey.set(matchedKey, cid);
        keyByCid.set(cid, matchedKey);
      }
      if (norm) keyByNormUrl.set(norm, matchedKey);
      if (sig) keyBySig.set(sig, matchedKey);
    }
  }

  const photos: string[] = [];
  const nextClientIds: Record<string, string> = {};
  for (const k of orderedKeys) {
    const finalUrl = chosenUrlByKey.get(k);
    if (!finalUrl) continue;
    photos.push(finalUrl);
    const cid = cidByKey.get(k);
    if (cid) {
      nextClientIds[finalUrl] = cid;
    }
  }

  return {
    photos,
    photoClientIds: Object.keys(nextClientIds).length > 0 ? nextClientIds : undefined
  };
}

/**
 * Comprime secuencialmente (una por una) todas las fotografías adjuntas en los puntos,
 * subcampos, medidores y anomalías de una ronda, preservando sus client_photo_id sin duplicar.
 */
export async function compressRoundPhotos<T extends Record<string, any>>(
  round: T,
  options: ImageCompressionOptions = {}
): Promise<T> {
  if (!round || typeof round !== 'object') return round;

  const opts: ImageCompressionOptions = {
    maxDimension: options.maxDimension ?? DEFAULT_CAPTURE_MAX_DIM,
    quality: options.quality ?? DEFAULT_CAPTURE_QUALITY,
    maxBytes: options.maxBytes ?? DEFAULT_MAX_PHOTO_BYTES
  };

  const cache = new Map<string, string>();
  let processedHeavyCount = 0;

  const compressOnce = async (url?: string | null): Promise<string | undefined> => {
    if (!url || typeof url !== 'string') return url ?? undefined;
    if (!url.startsWith('data:image/')) return url;
    const cached = cache.get(url);
    if (cached) return cached;
    const alreadyLightJpeg =
      url.startsWith('data:image/jpeg') && estimateDataUrlBytes(url) <= (opts.maxBytes ?? DEFAULT_MAX_PHOTO_BYTES);
    const out = alreadyLightJpeg ? url : await compressImageDataUrl(url, opts);
    cache.set(url, out);
    if (!alreadyLightJpeg) {
      processedHeavyCount += 1;
      if (processedHeavyCount % 2 === 0 && typeof window !== 'undefined') {
        await new Promise<void>((r) => setTimeout(r, 0));
      }
    }
    return out;
  };

  const compressListAndClientIds = async (
    list?: (string | undefined | null)[],
    existingCids?: Record<string, string>
  ): Promise<{ photos: string[] | undefined; photoClientIds: Record<string, string> | undefined }> => {
    if (!Array.isArray(list) || list.length === 0) {
      return { photos: undefined, photoClientIds: undefined };
    }
    const nextRaw: string[] = [];
    const mappedCids: Record<string, string> = {};
    for (const item of list) {
      if (!isValidRoundPhotoUrl(item)) continue;
      const trimmed = (item as string).trim();
      const origCid = existingCids?.[trimmed] || existingCids?.[normalizeRoundPhotoIdentity(trimmed)];
      const compressed = await compressOnce(trimmed);
      if (compressed) {
        nextRaw.push(compressed);
        if (origCid) {
          mappedCids[compressed] = origCid;
        }
      }
    }
    const merged = mergePhotosWithClientIds([{ urls: nextRaw, clientIds: mappedCids }]);
    return {
      photos: merged.photos.length > 0 ? merged.photos : undefined,
      photoClientIds: merged.photoClientIds
    };
  };

  try {
    let nextCheckpoints = round.checkpoints;
    if (Array.isArray(round.checkpoints)) {
      nextCheckpoints = [];
      for (const chk of round.checkpoints) {
        if (!chk) {
          nextCheckpoints.push(chk);
          continue;
        }
        const compressedPhotoUrl = await compressOnce(chk.photoUrl);
        const { photos: compressedPhotos, photoClientIds: chkCids } = await compressListAndClientIds(
          mergeUniquePhotos(chk.photos, chk.photoUrl ? [chk.photoUrl] : []),
          chk.photoClientIds
        );

        let nextFields = chk.measurementFields;
        if (Array.isArray(chk.measurementFields)) {
          nextFields = [];
          for (const f of chk.measurementFields) {
            if (!f) {
              nextFields.push(f);
              continue;
            }
            const fUrl = await compressOnce(f.photoUrl);
            const { photos: fPhotos, photoClientIds: fCids } = await compressListAndClientIds(
              mergeUniquePhotos(f.photos, f.photoUrl ? [f.photoUrl] : []),
              f.photoClientIds
            );
            nextFields.push({
              ...f,
              photoUrl: (fPhotos && fPhotos[fPhotos.length - 1]) || fUrl || undefined,
              photos: fPhotos,
              photoClientIds: fCids
            });
          }
        }

        nextCheckpoints.push({
          ...chk,
          photoUrl: (compressedPhotos && compressedPhotos[compressedPhotos.length - 1]) || compressedPhotoUrl || undefined,
          photos: compressedPhotos,
          photoClientIds: chkCids,
          measurementFields: nextFields
        });
      }
    }

    let nextMeterReadings = round.meterReadings;
    if (nextMeterReadings && typeof nextMeterReadings === 'object') {
      const mr: any = { ...nextMeterReadings };
      if (mr.waterMeterPhotoUrl || mr.waterMeterPhotos) {
        const w = await compressListAndClientIds(
          mergeUniquePhotos(mr.waterMeterPhotos, mr.waterMeterPhotoUrl ? [mr.waterMeterPhotoUrl] : []),
          mr.waterPhotoClientIds
        );
        mr.waterMeterPhotos = w.photos;
        mr.waterMeterPhotoUrl = w.photos ? w.photos[w.photos.length - 1] : undefined;
        mr.waterPhotoClientIds = w.photoClientIds;
      }
      if (mr.electricMeterPhotoUrl || mr.electricMeterPhotos) {
        const e = await compressListAndClientIds(
          mergeUniquePhotos(mr.electricMeterPhotos, mr.electricMeterPhotoUrl ? [mr.electricMeterPhotoUrl] : []),
          mr.electricPhotoClientIds
        );
        mr.electricMeterPhotos = e.photos;
        mr.electricMeterPhotoUrl = e.photos ? e.photos[e.photos.length - 1] : undefined;
        mr.electricPhotoClientIds = e.photoClientIds;
      }
      if (mr.gasMeterPhotoUrl || mr.gasMeterPhotos) {
        const g = await compressListAndClientIds(
          mergeUniquePhotos(mr.gasMeterPhotos, mr.gasMeterPhotoUrl ? [mr.gasMeterPhotoUrl] : []),
          mr.gasPhotoClientIds
        );
        mr.gasMeterPhotos = g.photos;
        mr.gasMeterPhotoUrl = g.photos ? g.photos[g.photos.length - 1] : undefined;
        mr.gasPhotoClientIds = g.photoClientIds;
      }

      if (mr.customMeters && typeof mr.customMeters === 'object') {
        const nextCustom: Record<string, any> = {};
        for (const k of Object.keys(mr.customMeters)) {
          const cm = mr.customMeters[k];
          if (!cm) {
            nextCustom[k] = cm;
            continue;
          }
          const cmOut = await compressListAndClientIds(
            mergeUniquePhotos(cm.photos, cm.photoUrl ? [cm.photoUrl] : []),
            cm.photoClientIds
          );
          nextCustom[k] = {
            ...cm,
            photoUrl: cmOut.photos ? cmOut.photos[cmOut.photos.length - 1] : undefined,
            photos: cmOut.photos,
            photoClientIds: cmOut.photoClientIds
          };
        }
        mr.customMeters = nextCustom;
      }
      nextMeterReadings = mr;
    }

    let nextAnomalies = round.anomalies;
    if (Array.isArray(round.anomalies)) {
      nextAnomalies = [];
      for (const a of round.anomalies) {
        if (!a) {
          nextAnomalies.push(a);
          continue;
        }
        const aOut = await compressListAndClientIds(
          mergeUniquePhotos(a.photos, a.photoUrl ? [a.photoUrl] : []),
          a.photoClientIds
        );
        nextAnomalies.push({
          ...a,
          photoUrl: aOut.photos ? aOut.photos[aOut.photos.length - 1] : undefined,
          photos: aOut.photos,
          photoClientIds: aOut.photoClientIds
        });
      }
    }

    const rootOut = await compressListAndClientIds(round.photos, round.photoClientIds);

    return {
      ...round,
      checkpoints: nextCheckpoints,
      meterReadings: nextMeterReadings,
      anomalies: nextAnomalies,
      photos: rootOut.photos,
      photoClientIds: rootOut.photoClientIds
    };
  } finally {
    cache.clear();
  }
}

export function isValidRoundPhotoUrl(u?: string | null): boolean {
  if (typeof u !== 'string') return false;
  const trimmed = u.trim();
  return (
    trimmed.length >= 12 &&
    !trimmed.includes('cached_in_db') &&
    (trimmed.startsWith('data:image/') ||
      trimmed.startsWith('idb-photo://') ||
      trimmed.startsWith('/api/files/') ||
      trimmed.startsWith('/api/archivos/') ||
      trimmed.startsWith('http://') ||
      trimmed.startsWith('https://') ||
      trimmed.startsWith('/assets/') ||
      trimmed.startsWith('blob:'))
  );
}

/**
 * Comprime una imagen (File) en el cliente antes de subirla por multipart/form-data
 * (máximo 1600px en su lado mayor, calidad 0.82 WebP/JPEG para carga veloz).
 */
export async function compressImageFileForUpload(
  file: File,
  options: { maxDimension?: number; quality?: number } = {}
): Promise<File> {
  if (!file || !file.type.startsWith('image/')) return file;
  const lowerType = file.type.toLowerCase();
  if (lowerType.includes('svg') || lowerType.includes('gif')) return file;
  if (typeof window === 'undefined' || typeof document === 'undefined') return file;

  const maxDimension = options.maxDimension ?? 1600;
  const quality = options.quality ?? 0.82;

  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (!w || !h) {
          URL.revokeObjectURL(objectUrl);
          resolve(file);
          return;
        }
        let targetW = w;
        let targetH = h;
        if (w > maxDimension || h > maxDimension) {
          const ratio = Math.min(maxDimension / w, maxDimension / h);
          targetW = Math.max(1, Math.round(w * ratio));
          targetH = Math.max(1, Math.round(h * ratio));
        }

        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          URL.revokeObjectURL(objectUrl);
          resolve(file);
          return;
        }
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, targetW, targetH);

        const tryFormat = (mime: string, ext: string) => {
          canvas.toBlob(
            (blob) => {
              URL.revokeObjectURL(objectUrl);
              try {
                canvas.width = 0;
                canvas.height = 0;
              } catch {}
              if (!blob || blob.size >= file.size) {
                resolve(file);
                return;
              }
              const baseName = file.name.replace(/\.[^.]+$/, '') || 'evidencia';
              resolve(new File([blob], `${baseName}.${ext}`, { type: blob.type || mime, lastModified: Date.now() }));
            },
            mime,
            quality
          );
        };

        // Prefer WebP when supported, fallback cleanly if canvas returns PNG/empty
        const supportsWebp = canvas.toDataURL('image/webp').startsWith('data:image/webp');
        if (supportsWebp) {
          tryFormat('image/webp', 'webp');
        } else {
          tryFormat('image/jpeg', 'jpg');
        }
      } catch {
        URL.revokeObjectURL(objectUrl);
        resolve(file);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(file);
    };
    img.src = objectUrl;
  });
}

/**
 * Deduplicates and validates a photo list without ever dropping valid captured photos.
 */
export function mergeUniquePhotos(
  ...lists: ((string | undefined | null)[] | undefined | null)[]
): string[] {
  const result: string[] = [];
  const seenIdentity = new Set<string>();
  const seenSig = new Set<string>();

  const addIfValid = (u?: string | null) => {
    if (!isValidRoundPhotoUrl(u)) return;
    const trimmed = (u as string).trim();
    const norm = normalizeRoundPhotoIdentity(trimmed);
    const sig = computePhotoSignature(trimmed);
    if (seenIdentity.has(norm) || (sig && seenSig.has(sig))) return;
    seenIdentity.add(norm);
    if (sig) seenSig.add(sig);
    result.push(trimmed);
  };

  lists.forEach((list) => {
    if (Array.isArray(list)) {
      list.forEach(addIfValid);
    }
  });

  return result;
}

/**
 * Collects every valid unique photo URL attached anywhere on a round.
 */
export function collectRoundPhotoUrls(round: any): string[] {
  if (!round || typeof round !== 'object') return [];
  const seen = new Set<string>();
  const result: string[] = [];

  const add = (u?: string | null) => {
    if (!isValidRoundPhotoUrl(u)) return;
    const trimmed = (u as string).trim();
    const norm = normalizeRoundPhotoIdentity(trimmed);
    if (!seen.has(norm)) {
      seen.add(norm);
      result.push(trimmed);
    }
  };

  if (Array.isArray(round.checkpoints)) {
    for (const c of round.checkpoints) {
      if (!c) continue;
      add(c.photoUrl);
      if (Array.isArray(c.photos)) c.photos.forEach(add);
      if (Array.isArray(c.measurementFields)) {
        for (const f of c.measurementFields) {
          if (!f) continue;
          add(f.photoUrl);
          if (Array.isArray(f.photos)) f.photos.forEach(add);
        }
      }
    }
  }

  const mr = round.meterReadings;
  if (mr && typeof mr === 'object') {
    add(mr.waterMeterPhotoUrl);
    if (Array.isArray(mr.waterMeterPhotos)) mr.waterMeterPhotos.forEach(add);
    add(mr.electricMeterPhotoUrl);
    if (Array.isArray(mr.electricMeterPhotos)) mr.electricMeterPhotos.forEach(add);
    add(mr.gasMeterPhotoUrl);
    if (Array.isArray(mr.gasMeterPhotos)) mr.gasMeterPhotos.forEach(add);
    if (mr.customMeters && typeof mr.customMeters === 'object') {
      Object.values(mr.customMeters).forEach((cm: any) => {
        if (!cm) return;
        add(cm.photoUrl);
        if (Array.isArray(cm.photos)) cm.photos.forEach(add);
      });
    }
  }

  if (Array.isArray(round.anomalies)) {
    for (const a of round.anomalies) {
      if (!a) continue;
      add(a.photoUrl);
      if (Array.isArray(a.photos)) a.photos.forEach(add);
    }
  }

  if (Array.isArray(round.photos)) {
    round.photos.forEach(add);
  }

  return result;
}
