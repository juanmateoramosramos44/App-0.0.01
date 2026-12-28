// public/sw.js
// Service Worker para instalación PWA en Teléfono y Computador, soporte Offline y Notificaciones Push

const CACHE_NAME = 'wake-maintenance-pwa-v15';
const ASSETS_TO_CACHE = [
  '/',
  '/index.html',
  '/manifest.json',
  '/manifest.webmanifest',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/pwa-maskable-512x512.png',
  '/apple-touch-icon.png',
  '/favicon.ico',
  '/wake-bio-logo.jpg'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return Promise.allSettled(
        ASSETS_TO_CACHE.map((url) => cache.add(url).catch(() => {}))
      );
    })
  );
  // No ejecutar skipWaiting() automático durante rondas activas; solo bajo solicitud explícita
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames.map((cache) => {
          if (cache !== CACHE_NAME) {
            return caches.delete(cache);
          }
        })
      );
    })
  );
});

self.addEventListener('fetch', (event) => {
  const url = event.request.url;

  // NetworkOnly estricto para /api/, SSE, Vite HMR y endpoints dinámicos (jamás cachear API)
  if (url.includes('/api/')) {
    if (event.request.headers.get('accept')?.includes('text/event-stream')) {
      return;
    }
    event.respondWith(
      fetch(event.request, { cache: 'no-store' })
    );
    return;
  }

  if (event.request.method !== 'GET') return;

  if (
    url.includes('firestore.googleapis.com') ||
    url.includes('googleapis.com') ||
    url.includes('/@vite/') ||
    (url.includes('?v=') && url.includes('/node_modules/'))
  ) {
    return;
  }

  // Network-first con respaldo en caché para navegación HTML y scripts/estilos
  if (
    event.request.mode === 'navigate' ||
    event.request.destination === 'document' ||
    event.request.destination === 'script' ||
    event.request.destination === 'style'
  ) {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (response && response.status === 200 && response.type === 'basic') {
            const responseClone = response.clone();
            caches.open(CACHE_NAME).then((cache) => {
              cache.put(event.request, responseClone).catch(() => {});
            });
          }
          return response;
        })
        .catch(async () => {
          const cached = await caches.match(event.request);
          if (cached) return cached;
          if (event.request.mode === 'navigate') {
            const rootCached = await caches.match('/index.html') || await caches.match('/');
            if (rootCached) return rootCached;
          }
          return Response.error();
        })
    );
    return;
  }

  // Recursos estáticos (iconos, imágenes, fuentes): Network-first con caché de respaldo
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response && response.status === 200 && response.type === 'basic') {
          const responseClone = response.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(event.request, responseClone).catch(() => {});
          });
        }
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});

const MAX_PUSH_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 días para notificaciones recuperadas tras pérdida de señal
const DELIVERED_NOTIF_CACHE = 'delivered-notif-ids-v1';

async function isPushAlreadyDelivered(dedupeKey) {
  if (!dedupeKey) return false;
  try {
    const cache = await caches.open(DELIVERED_NOTIF_CACHE);
    const reqUrl = new URL(`/__notif_dedupe/${encodeURIComponent(String(dedupeKey))}`, self.location.origin).href;
    const hit = await cache.match(reqUrl);
    if (hit) {
      const tsHeader = Number(hit.headers.get('x-delivered-ts') || 0);
      if (!tsHeader || (Date.now() - tsHeader) < 7 * 24 * 60 * 60 * 1000) {
        return true;
      }
    }
    await cache.put(
      reqUrl,
      new Response('1', {
        headers: { 'x-delivered-ts': String(Date.now()) }
      })
    );
  } catch (e) {}
  return false;
}

// Manejador del evento PUSH
self.addEventListener('push', (event) => {
  let data = {};
  if (event.data) {
    try {
      data = event.data.json();
    } catch (e) {
      data = { title: 'Wake Maintenance', body: event.data.text() };
    }
  }

  event.waitUntil((async () => {
    const rawTs = data.timestamp || (data.data && data.data.timestamp);
    if (rawTs) {
      const tsMs = typeof rawTs === 'number' ? rawTs : new Date(rawTs).getTime();
      if (tsMs && !isNaN(tsMs) && (Date.now() - tsMs) > MAX_PUSH_AGE_MS) {
        return;
      }
    }

    const notifId = data.id || (data.data && data.data.notificationId) || ('push-' + Date.now());
    const eventTag = String(
      data.eventId ||
      data.event_id ||
      (data.data && (data.data.eventId || data.data.event_id)) ||
      data.tag ||
      ('notif-' + String(notifId).replace(/^notif-/, ''))
    );
    if (eventTag && await isPushAlreadyDelivered(eventTag)) {
      return;
    }

    const title = data.title || 'Wake Maintenance';
    const targetUrl = data.url || (data.data && data.data.url) || '/';
    const options = {
      body: data.body || 'Nueva actualización del sistema',
      icon: data.icon || '/pwa-192x192.png',
      badge: data.badge || '/pwa-192x192.png',
      image: data.image || undefined,
      vibrate: [400, 120, 400, 120, 400],
      tag: eventTag,
      data: {
        ...data,
        id: notifId,
        eventId: eventTag,
        url: targetUrl
      },
      renotify: false,
      requireInteraction: true,
      silent: false,
      dir: 'auto',
      lang: 'es',
      actions: [
        { action: 'open', title: 'Ver en la App' }
      ]
    };

    await self.registration.showNotification(title, options);
  })());
});

// Renovación automática de suscripción push cuando el navegador rota las llaves
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    try {
      const keyRes = await fetch('/api/push/vapid-public-key', { cache: 'no-store' });
      if (!keyRes.ok) return;
      const keyData = await keyRes.json();
      if (!keyData || !keyData.publicKey) return;

      const padding = '='.repeat((4 - (keyData.publicKey.length % 4)) % 4);
      const base64 = (keyData.publicKey + padding).replace(/-/g, '+').replace(/_/g, '/');
      const rawData = atob(base64);
      const appServerKey = new Uint8Array(rawData.length);
      for (let i = 0; i < rawData.length; i++) appServerKey[i] = rawData.charCodeAt(i);

      const newSub = await self.registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: appServerKey
      });
      // Avisar a pestañas abiertas para re-asociar la nueva suscripción al usuario autenticado
      const clientList = await clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const c of clientList) {
        c.postMessage({ type: 'PUSH_SUBSCRIPTION_CHANGED', subscription: newSub.toJSON() });
      }
    } catch (e) {}
  })());
});

// Background Sync para rondas pendientes almacenadas en IndexedDB cuando el técnico recupera señal
function readIdbPendingRounds() {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open('HotelMaintenanceIDB', 1);
      req.onupgradeneeded = () => {
        try {
          if (!req.result.objectStoreNames.contains('keyval')) {
            req.result.createObjectStore('keyval');
          }
        } catch (e) {}
      };
      req.onsuccess = () => {
        try {
          const db = req.result;
          if (!db.objectStoreNames.contains('keyval')) {
            resolve([]);
            return;
          }
          const tx = db.transaction('keyval', 'readonly');
          const getReq = tx.objectStore('keyval').get('hotel_maint_pending_offline_rounds');
          getReq.onsuccess = () => resolve(Array.isArray(getReq.result) ? getReq.result : []);
          getReq.onerror = () => resolve([]);
        } catch (e) {
          resolve([]);
        }
      };
      req.onerror = () => resolve([]);
    } catch (e) {
      resolve([]);
    }
  });
}

function writeIdbPendingRounds(list) {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open('HotelMaintenanceIDB', 1);
      req.onsuccess = () => {
        try {
          const db = req.result;
          if (!db.objectStoreNames.contains('keyval')) {
            resolve();
            return;
          }
          const tx = db.transaction('keyval', 'readwrite');
          tx.objectStore('keyval').put(Array.isArray(list) ? list : [], 'hotel_maint_pending_offline_rounds');
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch (e) {
          resolve();
        }
      };
      req.onerror = () => resolve();
    } catch (e) {
      resolve();
    }
  });
}

function openOfflineRoundsDbSw() {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open('ManteProRoundsOfflineDB', 2);
      req.onupgradeneeded = (e) => {
        try {
          const db = e.target.result;
          const tx = e.target.transaction;
          if (!db.objectStoreNames.contains('round_drafts')) {
            const drafts = db.createObjectStore('round_drafts', { keyPath: 'id' });
            drafts.createIndex('sync_status', 'sync_status', { unique: false });
            drafts.createIndex('updated_at', 'updated_at', { unique: false });
          }
          let photos;
          if (!db.objectStoreNames.contains('pending_photos')) {
            photos = db.createObjectStore('pending_photos', { keyPath: 'client_photo_id' });
            photos.createIndex('round_id', 'round_id', { unique: false });
            photos.createIndex('sync_status', 'sync_status', { unique: false });
          } else if (tx) {
            photos = tx.objectStore('pending_photos');
          }
          if (photos && !photos.indexNames.contains('round_point')) {
            photos.createIndex('round_point', ['round_id', 'point_id'], { unique: false });
          }
        } catch (err) {}
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch (e) {
      resolve(null);
    }
  });
}

async function flushManteProOfflineBinaryQueueSw() {
  const db = await openOfflineRoundsDbSw();
  if (!db) return;

  try {
    const drafts = await new Promise((resolve) => {
      const tx = db.transaction('round_drafts', 'readonly');
      const r = tx.objectStore('round_drafts').getAll();
      r.onsuccess = () => resolve(Array.isArray(r.result) ? r.result : []);
      r.onerror = () => resolve([]);
    });

    for (const draft of drafts) {
      if (!draft || !draft.round || !draft.round.id) continue;
      if (draft.sync_status !== 'pending_completion' && draft.sync_status !== 'error') continue;
      try {
        const res = await fetch('/api/rounds/atomic', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...draft.round, clientMutationId: draft.client_mutation_id })
        });
        if (res.ok) {
          await new Promise((resolve) => {
            const tx = db.transaction('round_drafts', 'readwrite');
            tx.objectStore('round_drafts').delete(draft.id);
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
          });
        }
      } catch (e) {}
    }

    const photos = await new Promise((resolve) => {
      const tx = db.transaction('pending_photos', 'readonly');
      const r = tx.objectStore('pending_photos').getAll();
      r.onsuccess = () => resolve(Array.isArray(r.result) ? r.result : []);
      r.onerror = () => resolve([]);
    });

    for (const p of photos) {
      if (!p || !p.client_photo_id || !p.round_id || !p.blob || p.sync_status === 'synced') continue;
      try {
        const fd = new FormData();
        const ext = p.mime_type && p.mime_type.includes('webp') ? 'webp' : 'jpg';
        fd.append('file', p.blob, `${p.client_photo_id}.${ext}`);
        fd.append('client_photo_id', p.client_photo_id);
        fd.append('source_type', p.source_type || 'checkpoint');
        if (p.point_id) fd.append('checkpoint_id', p.point_id);
        if (p.field_index !== undefined && p.field_index !== null) fd.append('field_index', String(p.field_index));

        const res = await fetch(`/api/rounds/${encodeURIComponent(p.round_id)}/photos/upload`, {
          method: 'POST',
          body: fd
        });
        if (res.ok) {
          await new Promise((resolve) => {
            const tx = db.transaction('pending_photos', 'readwrite');
            tx.objectStore('pending_photos').delete(p.client_photo_id);
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
          });
        }
      } catch (e) {}
    }
  } catch (e) {}
}

self.addEventListener('sync', (event) => {
  if (event.tag === 'sync-pending-rounds') {
    event.waitUntil((async () => {
      await flushManteProOfflineBinaryQueueSw();

      const pending = await readIdbPendingRounds();
      const remaining = [];
      for (const round of pending) {
        if (!round || !round.id) continue;
        try {
          const endpoint = round.status === 'completada' ? '/api/rounds/atomic' : '/api/rounds';
          const res = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(round)
          });
          if (!res.ok) {
            remaining.push(round);
          } else {
            const clientList = await clients.matchAll({ type: 'window', includeUncontrolled: true });
            for (const c of clientList) {
              c.postMessage({ type: 'ROUND_SYNCED_IN_BG', roundId: round.id });
            }
          }
        } catch (e) {
          remaining.push(round);
        }
      }
      await writeIdbPendingRounds(remaining);
      const clientList = await clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const c of clientList) {
        c.postMessage({ type: 'TRIGGER_FLUSH_PENDING_ROUNDS' });
      }
    })());
  }
});

function sanitizeSwRelativeUrl(rawUrl, fallbackParams = {}) {
  let candidate = typeof rawUrl === 'string' ? rawUrl.trim() : '/';
  if (!candidate.startsWith('/') || candidate.startsWith('//')) {
    candidate = '/';
  }
  try {
    const parsed = new URL(candidate, self.location.origin);
    if (parsed.origin !== self.location.origin) {
      return '/';
    }
    const { taskId, requestId, roundId } = fallbackParams || {};
    if (taskId && !parsed.searchParams.get('taskId')) {
      if (!parsed.searchParams.get('tab')) parsed.searchParams.set('tab', 'tareas');
      parsed.searchParams.set('taskId', String(taskId));
    }
    if (requestId && !parsed.searchParams.get('requestId')) {
      if (!parsed.searchParams.get('tab')) parsed.searchParams.set('tab', 'solicitudes');
      parsed.searchParams.set('requestId', String(requestId));
    }
    if (roundId && !parsed.searchParams.get('roundId')) {
      if (!parsed.searchParams.get('tab')) parsed.searchParams.set('tab', 'rondas');
      parsed.searchParams.set('roundId', String(roundId));
    }
    return parsed.pathname + parsed.search;
  } catch (e) {
    return '/';
  }
}

// Manejador del click en la notificación
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const rawData = event.notification.data || {};
  const nestedData = (rawData.data && typeof rawData.data === 'object') ? rawData.data : {};
  const rawUrlStr = String(rawData.url || nestedData.url || '');
  const entityType = String(rawData.entityType || nestedData.entityType || rawData.type || nestedData.type || '').toLowerCase();
  const entityId = rawData.entityId || nestedData.entityId || nestedData.id || null;

  const fallbackTaskId = rawData.taskId || nestedData.taskId || (rawUrlStr.includes('tab=tareas') || entityType.includes('task') || entityType.includes('tarea') ? entityId : null) || null;
  const fallbackRequestId = rawData.requestId || nestedData.requestId || (rawUrlStr.includes('tab=solicitudes') || entityType.includes('request') || entityType.includes('solicitud') ? entityId : null) || null;
  const fallbackRoundId = rawData.roundId || nestedData.roundId || (rawUrlStr.includes('tab=rondas') || entityType.includes('round') || entityType.includes('ronda') ? entityId : null) || null;

  const targetUrl = sanitizeSwRelativeUrl(rawData.url || nestedData.url || '/', {
    taskId: fallbackTaskId,
    requestId: fallbackRequestId,
    roundId: fallbackRoundId
  });

  let resolvedTaskId = fallbackTaskId;
  let resolvedRequestId = fallbackRequestId;
  let resolvedRoundId = fallbackRoundId;
  try {
    const parsedTarget = new URL(targetUrl, self.location.origin);
    if (parsedTarget.searchParams.get('taskId')) resolvedTaskId = parsedTarget.searchParams.get('taskId');
    if (parsedTarget.searchParams.get('requestId')) resolvedRequestId = parsedTarget.searchParams.get('requestId');
    if (parsedTarget.searchParams.get('roundId')) resolvedRoundId = parsedTarget.searchParams.get('roundId');
  } catch (e) {}

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (let i = 0; i < clientList.length; i++) {
        const client = clientList[i];
        if ('focus' in client) {
          client.postMessage({
            type: 'NAVIGATE_TAB',
            url: targetUrl,
            taskId: resolvedTaskId || null,
            requestId: resolvedRequestId || null,
            roundId: resolvedRoundId || null
          });
          return client.focus();
        }
      }
      if (clients.openWindow) {
        return clients.openWindow(targetUrl);
      }
    })
  );
});

