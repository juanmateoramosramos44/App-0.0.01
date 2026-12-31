import express from "express";
import compression from "compression";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import path from "path";
import fs from "fs";
import multer from "multer";
import { Readable } from "stream";
import { execFile, spawn } from "child_process";
import { promisify } from "util";
import sharp from "sharp";
import JSZip from "jszip";
import ExcelJS from "exceljs";
import * as XLSX from "xlsx";
import { GoogleGenAI } from "@google/genai";
import webpush from "web-push";
import pg from "pg";
const { Pool } = pg;

const execFileAsync = promisify(execFile);
const CANONICAL_HISTORICAL_ROUND_IDS = new Set<string>();

let cachedHistoricalRounds: any[] | null = null;
let historicalRoundsLoadingPromise: Promise<any[]> | null = null;

async function ensureHistoricalRoundsLoadedServer(): Promise<any[]> {
  if (cachedHistoricalRounds !== null) return cachedHistoricalRounds;
  if (!historicalRoundsLoadingPromise) {
    historicalRoundsLoadingPromise = import("./src/data/historicalRounds.ts")
      .then((mod: any) => {
        cachedHistoricalRounds = Array.isArray(mod?.HISTORICAL_ROUNDS) ? mod.HISTORICAL_ROUNDS : [];
        return cachedHistoricalRounds;
      })
      .catch(() => {
        cachedHistoricalRounds = [];
        return cachedHistoricalRounds;
      });
  }
  return historicalRoundsLoadingPromise;
}



const rawServerConsoleError = console.error;
console.error = function (...args: any[]) {
  const str = args.map(a => String(a?.message || a || '')).join(' ');
  if (
    str.includes('@firebase/firestore') ||
    str.includes('GrpcConnection RPC') ||
    str.includes('Disconnecting idle stream') ||
    str.includes('Timed out waiting for new targets')
  ) {
    return;
  }
  rawServerConsoleError.apply(console, args);
};

process.on('uncaughtException', (err: any) => {
  // Prevent socket hangup / EPIPE crashes from stopping the server
  const msg = String(err?.message || err || '');
  if (msg.includes('EPIPE') || msg.includes('ECONNRESET') || msg.includes('ECANCELED')) {
    return;
  }
  console.warn('[Server] Guarded Uncaught Exception:', msg);
});

process.on('unhandledRejection', (reason: any) => {
  const msg = String(reason?.message || reason || '');
  if (msg.includes('EPIPE') || msg.includes('ECONNRESET') || msg.includes('ECANCELED')) {
    return;
  }
  console.warn('[Server] Guarded Unhandled Rejection:', msg);
});

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    }
  }
});

const app = express();
const PORT =
  process.env.DEFAULT_APP_PORT && process.env.PORT === process.env.NGINX_PORT
    ? Number(process.env.DEFAULT_APP_PORT)
    : Number(process.env.PORT) || 3000;
const DATA_FILE = path.join(process.cwd(), "data.json");
const SERVER_BUILD_TIME = Date.now();

app.use(compression({
  filter: (req, res) => {
    const urlPath = req.path || '';
    if (
      urlPath.startsWith('/api/files/') ||
      urlPath.startsWith('/api/archivos/') ||
      urlPath.includes('/view') ||
      urlPath.includes('/ver') ||
      urlPath.includes('/download') ||
      urlPath.includes('/descargar') ||
      urlPath.includes('/content') ||
      urlPath.includes('/preview') ||
      urlPath === '/api/events'
    ) {
      return false;
    }
    const contentType = String(res.getHeader('Content-Type') || '').toLowerCase();
    if (
      contentType.includes('pdf') ||
      contentType.startsWith('image/') ||
      contentType.startsWith('video/') ||
      contentType.startsWith('audio/') ||
      contentType.includes('spreadsheetml') ||
      contentType.includes('wordprocessingml') ||
      contentType.includes('presentationml') ||
      contentType.includes('zip') ||
      contentType.includes('octet-stream')
    ) {
      return false;
    }
    return compression.filter(req, res);
  }
}));
const uploadMemory = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 }
});
const MAX_DOCUMENT_UPLOAD_BYTES = 150 * 1024 * 1024;
const uploadDocumentMemory = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_DOCUMENT_UPLOAD_BYTES, files: 1 }
});

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));
app.use('/api/files', express.raw({ type: 'application/octet-stream', limit: '150mb' }));
app.use('/api/uploaded-documents', express.raw({ type: 'application/octet-stream', limit: '150mb' }));

// Enterprise Security Headers Middleware (Zero-Trust Hardening)
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), camera=(self), microphone=()');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  if (req.path.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
  next();
});

let dbInitCompleted = false;
let dbInitPromise: Promise<void> | null = null;

app.get('/api/health', (_req, res) => {
  return res.status(200).json({
    ok: true,
    status: 'ok',
    pgAvailable,
    dbReady: dbInitCompleted
  });
});

// Ensure /api routes wait for initial PostgreSQL schema/cache load without blocking port binding
app.use('/api', async (req, _res, next) => {
  if (req.path === '/health') return next();
  if (dbInitPromise && !dbInitCompleted) {
    try {
      await dbInitPromise;
    } catch {}
  }
  next();
});

// Anti-DDoS Rate Limiting Middleware (Sliding Window)
const ipRateLimits = new Map<string, { count: number; resetAt: number }>();
app.use('/api', (req, res, next) => {
  const ip = req.ip || req.socket.remoteAddress || 'client-ip';
  const now = Date.now();
  const windowMs = 60 * 1000; // 1 minute
  const maxRequests = 350; // max requests/min per IP

  const record = ipRateLimits.get(ip);
  if (!record || now > record.resetAt) {
    ipRateLimits.set(ip, { count: 1, resetAt: now + windowMs });
    return next();
  }

  record.count += 1;
  if (record.count > maxRequests) {
    return res.status(429).json({
      error: 'Too Many Requests',
      message: 'Protección de Seguridad Activa: Límite de velocidad de peticiones alcanzado. Reintentar en breve.'
    });
  }

  next();
});

// Anti-Prototype Pollution & Dangerous Key Sanitization
function sanitizePayload(obj: any): any {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(sanitizePayload);

  const cleanObj: any = {};
  for (const key of Object.keys(obj)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      console.warn(`[Security Alert] Prototype pollution key "${key}" blocked from request.`);
      continue;
    }
    cleanObj[key] = sanitizePayload(obj[key]);
  }
  return cleanObj;
}

app.use((req, res, next) => {
  if (req.body && typeof req.body === 'object') {
    req.body = sanitizePayload(req.body);
  }
  next();
});

// List of connected clients for Server-Sent Events (SSE)
let sseClients: express.Response[] = [];

function broadcastSse(event: any) {
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  const deadClients: express.Response[] = [];
  sseClients.forEach(res => {
    try {
      res.write(payload);
    } catch {
      deadClients.push(res);
    }
  });
  if (deadClients.length > 0) {
    sseClients = sseClients.filter(c => !deadClients.includes(c));
  }
}

// In-memory data store for ultra-fast, non-blocking I/O
let memoryCache: any = null;
let isWritingToDisk = false;
let pendingDiskWriteTimer: NodeJS.Timeout | null = null;

// PostgreSQL Connection Pool (process.env.DATABASE_URL)
let pgPool: pg.Pool | null = null;
let pgAvailable = false;
const DATABASE_URL = process.env.DATABASE_URL || "";

if (DATABASE_URL) {
  try {
    const isSsl = DATABASE_URL.includes("sslmode=require");
    pgPool = new Pool({
      connectionString: DATABASE_URL,
      ssl: isSsl ? { rejectUnauthorized: false } : undefined,
      max: 25,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
    });
    pgPool.on('error', (err) => {
      console.warn("[PostgreSQL Pool] Warning / connection event:", err.message);
    });
    // Keep Coolify / PostgreSQL TCP connections warm so idle pools never suffer cold-start stalls
    const pgKeepaliveTimer = setInterval(() => {
      pgPool?.query('SELECT 1').catch(() => {});
    }, 25000);
    if (typeof pgKeepaliveTimer.unref === 'function') {
      pgKeepaliveTimer.unref();
    }
    console.log("[PostgreSQL] Pool initialized for Coolify / production database.");
  } catch (err) {
    console.warn("[PostgreSQL] Error creating database pool:", err);
  }
} else {
  console.log("[Server] DATABASE_URL not set in environment, operating with persistent local JSON store.");
}

const RECOVERED_CANONICAL_TASKS: any[] = [];

async function initPostgresSchema() {
  if (!pgPool) return;
  try {
    const client = await pgPool.connect();
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS rounds (
          id VARCHAR(255) PRIMARY KEY,
          data JSONB NOT NULL,
          date VARCHAR(50),
          shift VARCHAR(50),
          status VARCHAR(50),
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS round_checkpoints (
          round_id VARCHAR(255) NOT NULL,
          checkpoint_index INTEGER NOT NULL,
          checkpoint_id VARCHAR(255) NOT NULL,
          title TEXT,
          area TEXT,
          status_value TEXT,
          current_value TEXT,
          is_alarm BOOLEAN DEFAULT FALSE,
          data JSONB NOT NULL,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (round_id, checkpoint_index)
        );
        CREATE TABLE IF NOT EXISTS round_photos (
          id VARCHAR(255) PRIMARY KEY,
          round_id VARCHAR(255) NOT NULL,
          source_type VARCHAR(50) NOT NULL,
          checkpoint_id VARCHAR(255),
          field_index INTEGER,
          data_url TEXT NOT NULL,
          size_bytes INTEGER,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_round_photos_round_id ON round_photos(round_id);
        CREATE TABLE IF NOT EXISTS incidents (
          id VARCHAR(255) PRIMARY KEY,
          data JSONB NOT NULL,
          status VARCHAR(50),
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS requests (
          id VARCHAR(255) PRIMARY KEY,
          data JSONB NOT NULL,
          status VARCHAR(50),
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS tasks (
          id VARCHAR(255) PRIMARY KEY,
          data JSONB NOT NULL,
          status VARCHAR(50),
          assigned_to_ids JSONB DEFAULT '[]'::jsonb,
          assigned_to_names JSONB DEFAULT '[]'::jsonb,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS schedules (
          id VARCHAR(255) PRIMARY KEY,
          data JSONB NOT NULL,
          date VARCHAR(50),
          shift VARCHAR(50),
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS shift_swaps (
          id VARCHAR(255) PRIMARY KEY,
          data JSONB NOT NULL,
          status VARCHAR(50),
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS meters (
          id VARCHAR(255) PRIMARY KEY,
          data JSONB NOT NULL,
          code VARCHAR(100),
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS meter_readings_log (
          id VARCHAR(255) PRIMARY KEY,
          data JSONB NOT NULL,
          meter_id VARCHAR(255),
          date VARCHAR(50),
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS uploaded_documents (
          id VARCHAR(255) PRIMARY KEY,
          data JSONB NOT NULL,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS document_folders (
          id VARCHAR(255) PRIMARY KEY,
          data JSONB NOT NULL,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS users (
          id VARCHAR(255) PRIMARY KEY,
          data JSONB NOT NULL,
          email VARCHAR(255),
          role VARCHAR(50),
          notificaciones_activas BOOLEAN DEFAULT TRUE,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS push_subscriptions (
          endpoint TEXT PRIMARY KEY,
          subscription JSONB NOT NULL,
          user_data JSONB,
          user_id VARCHAR(255),
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS app_data (
          id VARCHAR(255) PRIMARY KEY,
          data JSONB NOT NULL,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS settings (
          id VARCHAR(255) PRIMARY KEY,
          data JSONB NOT NULL,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS deleted_ids (
          id VARCHAR(255) PRIMARY KEY,
          deleted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS notifications_queue (
          id VARCHAR(255) PRIMARY KEY,
          category VARCHAR(50),
          title VARCHAR(255) NOT NULL,
          body TEXT NOT NULL,
          url VARCHAR(255),
          data JSONB,
          target_user_id VARCHAR(255),
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS bitacora_tecnica (
          id VARCHAR(255) PRIMARY KEY,
          data JSONB NOT NULL,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
      `);
      try {
        await client.query(`
          ALTER TABLE document_folders ADD COLUMN IF NOT EXISTS parent_folder_id TEXT;
          ALTER TABLE tasks ADD COLUMN IF NOT EXISTS assigned_to_ids JSONB DEFAULT '[]'::jsonb;
          ALTER TABLE tasks ADD COLUMN IF NOT EXISTS assigned_to_names JSONB DEFAULT '[]'::jsonb;
          ALTER TABLE users ADD COLUMN IF NOT EXISTS notificaciones_activas BOOLEAN DEFAULT TRUE;
          ALTER TABLE users ADD COLUMN IF NOT EXISTS is_online BOOLEAN NOT NULL DEFAULT FALSE;
          ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ;
          ALTER TABLE users ADD COLUMN IF NOT EXISTS module_permissions JSONB;
          UPDATE tasks
          SET assigned_to_ids = CASE
                WHEN jsonb_typeof(data->'assignedToIds') = 'array' THEN data->'assignedToIds'
                WHEN COALESCE(data->>'assignedToId', '') <> '' THEN jsonb_build_array(data->>'assignedToId')
                ELSE '[]'::jsonb
              END,
              assigned_to_names = CASE
                WHEN jsonb_typeof(data->'assignedToNames') = 'array' THEN data->'assignedToNames'
                WHEN COALESCE(data->>'assignedToName', '') <> ''
                     AND LOWER(data->>'assignedToName') NOT LIKE '%todo el equipo%'
                     AND LOWER(data->>'assignedToName') NOT LIKE '%sin asignar%'
                  THEN jsonb_build_array(data->>'assignedToName')
                ELSE '[]'::jsonb
              END
          WHERE (assigned_to_ids IS NULL OR assigned_to_ids = '[]'::jsonb)
            AND (assigned_to_names IS NULL OR assigned_to_names = '[]'::jsonb);
          UPDATE users
          SET notificaciones_activas = COALESCE((data->>'notificaciones_activas')::boolean, TRUE)
          WHERE notificaciones_activas IS NULL;
        `);
      } catch (alterErr) {
        console.warn("[PostgreSQL] Notice ensuring evolved columns:", (alterErr as any)?.message || alterErr);
      }
      try {
        await client.query(`
          CREATE TABLE IF NOT EXISTS stored_files (
            id VARCHAR(255) PRIMARY KEY,
            original_name TEXT,
            mime_type TEXT,
            file_size BIGINT,
            file_data BYTEA NOT NULL,
            checksum TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
          );
          CREATE TABLE IF NOT EXISTS task_audit_logs (
            id VARCHAR(255) PRIMARY KEY,
            task_id VARCHAR(255) NOT NULL,
            user_id VARCHAR(255),
            user_name TEXT,
            action VARCHAR(80) NOT NULL,
            details JSONB,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
          );
          CREATE TABLE IF NOT EXISTS notifications (
            id VARCHAR(255) PRIMARY KEY,
            user_id VARCHAR(255) NOT NULL,
            type VARCHAR(80) NOT NULL,
            title TEXT NOT NULL,
            message TEXT NOT NULL,
            reference_id VARCHAR(255),
            is_read BOOLEAN DEFAULT FALSE,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
          );
          CREATE TABLE IF NOT EXISTS document_blobs (
            file_id VARCHAR(255) PRIMARY KEY,
            file_data BYTEA NOT NULL,
            mime_type TEXT NOT NULL,
            size_bytes BIGINT NOT NULL,
            sha256 TEXT NOT NULL,
            original_filename TEXT NOT NULL,
            version INTEGER NOT NULL DEFAULT 1,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
          );
          CREATE TABLE IF NOT EXISTS document_versions (
            id BIGSERIAL PRIMARY KEY,
            file_id VARCHAR(255) NOT NULL,
            version INTEGER NOT NULL,
            file_data BYTEA NOT NULL,
            mime_type TEXT NOT NULL,
            size_bytes BIGINT NOT NULL,
            sha256 TEXT NOT NULL,
            original_filename TEXT NOT NULL,
            saved_by VARCHAR(255),
            source VARCHAR(64) DEFAULT 'upload',
            created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
          );
          CREATE INDEX IF NOT EXISTS idx_document_versions_file_id ON document_versions(file_id, version DESC);
          CREATE TABLE IF NOT EXISTS push_delivery_queue (
            id VARCHAR(255) PRIMARY KEY,
            notification_id VARCHAR(255) NOT NULL,
            user_id VARCHAR(255) NOT NULL,
            event_type VARCHAR(80) NOT NULL,
            title TEXT NOT NULL,
            body TEXT NOT NULL,
            url TEXT DEFAULT '/',
            tag TEXT,
            status VARCHAR(32) NOT NULL DEFAULT 'pending',
            attempts INTEGER NOT NULL DEFAULT 0,
            last_error TEXT,
            next_retry_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
            created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
            sent_at TIMESTAMPTZ,
            delivered_at TIMESTAMPTZ
          );
          CREATE INDEX IF NOT EXISTS idx_push_queue_status_retry ON push_delivery_queue(status, next_retry_at);
          CREATE INDEX IF NOT EXISTS idx_push_queue_user_pending ON push_delivery_queue(user_id, created_at DESC);
          ALTER TABLE push_delivery_queue ADD COLUMN IF NOT EXISTS event_id TEXT;
          CREATE UNIQUE INDEX IF NOT EXISTS idx_push_queue_user_event_uniq ON push_delivery_queue(user_id, event_id) WHERE event_id IS NOT NULL;
          CREATE INDEX IF NOT EXISTS idx_notifications_user_created ON notifications(user_id, created_at DESC);
          CREATE INDEX IF NOT EXISTS idx_schedules_date ON schedules(date);
          ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS id TEXT;
          ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS p256dh TEXT;
          ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS auth TEXT;
          ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS user_agent TEXT;
          ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS device_label TEXT;
          ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
          ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP;
          ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP;
          CREATE INDEX IF NOT EXISTS idx_push_subscriptions_endpoint ON push_subscriptions(endpoint);
          CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user_active ON push_subscriptions(user_id, is_active);
          ALTER TABLE uploaded_documents ADD COLUMN IF NOT EXISTS stored_file_id VARCHAR(255);
          ALTER TABLE uploaded_documents ADD COLUMN IF NOT EXISTS original_xlsx_buffer BYTEA;
          ALTER TABLE uploaded_documents ADD COLUMN IF NOT EXISTS sha256 TEXT;
          ALTER TABLE uploaded_documents ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;
          ALTER TABLE uploaded_documents ADD COLUMN IF NOT EXISTS sort_order INTEGER;
          ALTER TABLE uploaded_documents ADD COLUMN IF NOT EXISTS document_key TEXT;
          ALTER TABLE uploaded_documents ADD COLUMN IF NOT EXISTS last_saved_at TIMESTAMPTZ;
          ALTER TABLE uploaded_documents ADD COLUMN IF NOT EXISTS last_save_error TEXT;
          CREATE TABLE IF NOT EXISTS app_settings (
            key VARCHAR(255) PRIMARY KEY,
            value JSONB NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
          );
          ALTER TABLE round_photos ADD COLUMN IF NOT EXISTS stored_file_id VARCHAR(255);
          ALTER TABLE round_photos ADD COLUMN IF NOT EXISTS client_photo_id VARCHAR(128);
          ALTER TABLE stored_files ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP;
          ALTER TABLE stored_files ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;
          ALTER TABLE stored_files ADD COLUMN IF NOT EXISTS thumbnail_data BYTEA;
          ALTER TABLE stored_files ADD COLUMN IF NOT EXISTS preview_pdf BYTEA;
          ALTER TABLE stored_files ADD COLUMN IF NOT EXISTS preview_hash TEXT;
          ALTER TABLE stored_files ADD COLUMN IF NOT EXISTS entity_type TEXT;
          ALTER TABLE stored_files ADD COLUMN IF NOT EXISTS entity_id TEXT;
          CREATE INDEX IF NOT EXISTS idx_stored_files_entity ON stored_files(entity_type, entity_id);
          ALTER TABLE rounds ADD COLUMN IF NOT EXISTS client_mutation_id VARCHAR(128);
          ALTER TABLE tasks ADD COLUMN IF NOT EXISTS started_at TIMESTAMP;
          ALTER TABLE tasks ADD COLUMN IF NOT EXISTS closed_at TIMESTAMP;
          ALTER TABLE tasks ADD COLUMN IF NOT EXISTS due_date VARCHAR(50);
          ALTER TABLE tasks ADD COLUMN IF NOT EXISTS require_photo BOOLEAN NOT NULL DEFAULT FALSE;
          ALTER TABLE tasks ADD COLUMN IF NOT EXISTS review_status VARCHAR(20) DEFAULT NULL;
          ALTER TABLE tasks ADD COLUMN IF NOT EXISTS reviewed_by_id VARCHAR(255);
          ALTER TABLE tasks ADD COLUMN IF NOT EXISTS reviewed_by_name VARCHAR(255);
          ALTER TABLE tasks ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
          ALTER TABLE tasks ADD COLUMN IF NOT EXISTS review_comment TEXT;
          CREATE UNIQUE INDEX IF NOT EXISTS idx_rounds_client_mutation_uniq ON rounds(client_mutation_id) WHERE client_mutation_id IS NOT NULL;
          CREATE INDEX IF NOT EXISTS idx_rounds_status_updated ON rounds(status, updated_at DESC);
          CREATE INDEX IF NOT EXISTS idx_rounds_date_shift ON rounds(date, shift);
          CREATE INDEX IF NOT EXISTS idx_rounds_user_id ON rounds((data->>'userId'));
          CREATE INDEX IF NOT EXISTS idx_tasks_status_due_date ON tasks(status, due_date);
          CREATE INDEX IF NOT EXISTS idx_schedules_updated ON schedules(updated_at DESC);
          CREATE INDEX IF NOT EXISTS idx_meters_updated ON meters(updated_at DESC);
          CREATE INDEX IF NOT EXISTS idx_meter_readings_updated ON meter_readings_log(updated_at DESC);
          CREATE INDEX IF NOT EXISTS idx_users_updated ON users(updated_at DESC);
          CREATE INDEX IF NOT EXISTS idx_users_last_seen_at ON users(last_seen_at DESC);
          CREATE INDEX IF NOT EXISTS idx_users_presence ON users(is_online, last_seen_at DESC);
          CREATE INDEX IF NOT EXISTS idx_doc_folders_updated ON document_folders(updated_at DESC);
          CREATE INDEX IF NOT EXISTS idx_incidents_status_updated ON incidents(status, updated_at DESC);
          CREATE INDEX IF NOT EXISTS idx_requests_status_updated ON requests(status, updated_at DESC);
          CREATE INDEX IF NOT EXISTS idx_tasks_status_updated ON tasks(status, updated_at DESC);
          CREATE INDEX IF NOT EXISTS idx_tasks_assigned_ids_gin ON tasks USING GIN (assigned_to_ids);
          CREATE INDEX IF NOT EXISTS idx_tasks_assigned_names_gin ON tasks USING GIN (assigned_to_names);
          CREATE INDEX IF NOT EXISTS idx_tasks_created_by_id ON tasks ((data->>'createdById'));
          CREATE INDEX IF NOT EXISTS idx_tasks_due_date ON tasks(due_date);
          CREATE INDEX IF NOT EXISTS idx_tasks_review_status ON tasks(review_status);
          CREATE INDEX IF NOT EXISTS idx_uploaded_docs_updated ON uploaded_documents(updated_at DESC);
          CREATE INDEX IF NOT EXISTS idx_uploaded_docs_stored_file_id ON uploaded_documents(stored_file_id);
          CREATE INDEX IF NOT EXISTS idx_uploaded_docs_folder_id ON uploaded_documents((data->>'folderId'));
          CREATE INDEX IF NOT EXISTS idx_uploaded_docs_folder_sort ON uploaded_documents((data->>'folderId'), sort_order ASC NULLS LAST, updated_at ASC);
          CREATE INDEX IF NOT EXISTS idx_uploaded_docs_name_lower ON uploaded_documents(LOWER(COALESCE(data->>'name', '')));
          CREATE INDEX IF NOT EXISTS idx_round_photos_client_photo_id ON round_photos(round_id, client_photo_id);
          CREATE INDEX IF NOT EXISTS idx_doc_folders_parent_id ON document_folders(parent_folder_id);
          CREATE INDEX IF NOT EXISTS idx_doc_folders_name_lower ON document_folders(LOWER(COALESCE(data->>'name', '')));
          CREATE INDEX IF NOT EXISTS idx_document_blobs_updated_at ON document_blobs(updated_at DESC);
          CREATE TABLE IF NOT EXISTS user_module_preferences (
            user_id VARCHAR(255) NOT NULL,
            module_key VARCHAR(100) NOT NULL,
            sort_by VARCHAR(64) NOT NULL DEFAULT 'native',
            sort_dir VARCHAR(10) NOT NULL DEFAULT 'asc',
            view_mode VARCHAR(64) NOT NULL DEFAULT 'medium_icons',
            group_by VARCHAR(64) NOT NULL DEFAULT 'none',
            show_details_pane BOOLEAN NOT NULL DEFAULT FALSE,
            show_preview_pane BOOLEAN NOT NULL DEFAULT FALSE,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (user_id, module_key)
          );
          CREATE INDEX IF NOT EXISTS idx_user_module_prefs_user ON user_module_preferences(user_id);
          CREATE INDEX IF NOT EXISTS idx_round_photos_stored_file_id ON round_photos(stored_file_id);
          CREATE UNIQUE INDEX IF NOT EXISTS idx_round_photos_round_client_uniq ON round_photos(round_id, client_photo_id) WHERE client_photo_id IS NOT NULL;
          CREATE INDEX IF NOT EXISTS idx_stored_files_checksum ON stored_files(checksum);
          CREATE INDEX IF NOT EXISTS idx_stored_files_updated_at ON stored_files(updated_at DESC);
          CREATE INDEX IF NOT EXISTS idx_task_audit_logs_task_id ON task_audit_logs(task_id, created_at DESC);
          CREATE INDEX IF NOT EXISTS idx_task_audit_logs_action_created ON task_audit_logs(action, created_at DESC);
          CREATE INDEX IF NOT EXISTS idx_notifications_user_read_created ON notifications(user_id, is_read, created_at DESC);
          CREATE INDEX IF NOT EXISTS idx_notifications_user_id ON notifications(user_id);
          CREATE INDEX IF NOT EXISTS idx_notifications_created_at ON notifications(created_at DESC);
          CREATE INDEX IF NOT EXISTS idx_notifications_queue_created ON notifications_queue(created_at DESC);
          CREATE INDEX IF NOT EXISTS idx_bitacora_updated ON bitacora_tecnica(updated_at DESC);
          CREATE TABLE IF NOT EXISTS ordenes_proveedores_externos (
            id VARCHAR(255) PRIMARY KEY,
            empresa TEXT NOT NULL,
            tecnico_contacto TEXT,
            titulo TEXT NOT NULL,
            descripcion TEXT,
            area_equipo TEXT,
            fecha_inicio VARCHAR(64),
            fecha_fin VARCHAR(64),
            estado VARCHAR(40) NOT NULL DEFAULT 'Programado',
            creado_por_id VARCHAR(255),
            creado_por TEXT,
            tarea_origen_id VARCHAR(255),
            creado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
            actualizado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
          );
          CREATE TABLE IF NOT EXISTS ordenes_proveedores_adjuntos (
            id VARCHAR(255) PRIMARY KEY,
            orden_id VARCHAR(255) NOT NULL REFERENCES ordenes_proveedores_externos(id) ON DELETE CASCADE,
            nombre_archivo TEXT NOT NULL,
            tipo_mime TEXT NOT NULL DEFAULT 'application/octet-stream',
            tamano BIGINT NOT NULL DEFAULT 0,
            es_foto BOOLEAN NOT NULL DEFAULT FALSE,
            datos_binarios BYTEA,
            stored_file_id VARCHAR(255),
            creado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
          );
          CREATE INDEX IF NOT EXISTS idx_ordenes_prov_estado_fecha ON ordenes_proveedores_externos(estado, actualizado_en DESC);
          CREATE INDEX IF NOT EXISTS idx_ordenes_prov_origen_task ON ordenes_proveedores_externos(tarea_origen_id);
          CREATE INDEX IF NOT EXISTS idx_ordenes_prov_adjuntos_orden ON ordenes_proveedores_adjuntos(orden_id, creado_en ASC);
          CREATE INDEX IF NOT EXISTS idx_ordenes_prov_adjuntos_sf ON ordenes_proveedores_adjuntos(stored_file_id);
        `);

        // Non-destructive one-time backfill of original_xlsx_buffer from sf-master-<id> or stored_file_id
        await client.query(`
          UPDATE uploaded_documents u
          SET original_xlsx_buffer = sf.file_data
          FROM stored_files sf
          WHERE u.original_xlsx_buffer IS NULL
            AND (u.data->>'type' IN ('excel', 'csv'))
            AND sf.id = ('sf-master-' || u.id)
            AND sf.file_data IS NOT NULL
            AND octet_length(sf.file_data) > 0
        `).catch(() => {});
        await client.query(`
          UPDATE uploaded_documents u
          SET original_xlsx_buffer = sf.file_data
          FROM stored_files sf
          WHERE u.original_xlsx_buffer IS NULL
            AND (u.data->>'type' IN ('excel', 'csv'))
            AND u.stored_file_id IS NOT NULL
            AND sf.id = u.stored_file_id
            AND sf.file_data IS NOT NULL
            AND octet_length(sf.file_data) > 0
        `).catch(() => {});

        // C1 Idempotent migration: reassign tasks assigned to "Alonso supervisor" -> "Ferney Alonso"
        const ferneyUserQ = await client.query(`
          SELECT id FROM users
          WHERE LOWER(REGEXP_REPLACE(TRIM(TRANSLATE(COALESCE(data->>'displayName', data->>'name', ''), 'áéíóúÁÉÍÓÚüÜñÑ', 'aeiouAEIOUuUnN')), '\\s+', ' ', 'g')) = 'ferney alonso'
          LIMIT 1
        `).catch(() => null);
        const ferneyUserId: string | null = ferneyUserQ?.rows?.[0]?.id ? String(ferneyUserQ.rows[0].id) : null;

        const alonsoUserQ = await client.query(`
          SELECT id FROM users
          WHERE LOWER(REGEXP_REPLACE(TRIM(TRANSLATE(COALESCE(data->>'displayName', data->>'name', ''), 'áéíóúÁÉÍÓÚüÜñÑ', 'aeiouAEIOUuUnN')), '\\s+', ' ', 'g')) = 'alonso supervisor'
          LIMIT 1
        `).catch(() => null);
        const alonsoUserId: string | null = alonsoUserQ?.rows?.[0]?.id ? String(alonsoUserQ.rows[0].id) : null;

        const c1TasksQ = await client.query(`
          SELECT id, data, assigned_to_ids, assigned_to_names
          FROM tasks
          WHERE LOWER(REGEXP_REPLACE(TRIM(TRANSLATE(COALESCE(data->>'assignedToName', ''), 'áéíóúÁÉÍÓÚüÜñÑ', 'aeiouAEIOUuUnN')), '\\s+', ' ', 'g')) LIKE '%alonso supervisor%'
             OR EXISTS (
               SELECT 1 FROM jsonb_array_elements_text(COALESCE(assigned_to_names, '[]'::jsonb)) AS nm
               WHERE LOWER(REGEXP_REPLACE(TRIM(TRANSLATE(nm, 'áéíóúÁÉÍÓÚüÜñÑ', 'aeiouAEIOUuUnN')), '\\s+', ' ', 'g')) = 'alonso supervisor'
             )
             OR ($1::text IS NOT NULL AND assigned_to_ids @> to_jsonb(ARRAY[$1::text]))
        `, [alonsoUserId]).catch(() => null);

        if (c1TasksQ && c1TasksQ.rows && c1TasksQ.rows.length > 0) {
          let migratedCount = 0;
          for (const row of c1TasksQ.rows) {
            const rawData = row.data && typeof row.data === 'object' ? { ...row.data } : {};
            const isAlonsoName = (s: any) =>
              String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim() === 'alonso supervisor';

            const curNames: string[] = Array.isArray(rawData.assignedToNames)
              ? rawData.assignedToNames
              : (typeof rawData.assignedToName === 'string' && rawData.assignedToName.trim()
                  ? rawData.assignedToName.split(',').map((s: string) => s.trim())
                  : []);
            const nextNames = Array.from(new Set(curNames.map((n) => (isAlonsoName(n) ? 'Ferney Alonso' : String(n).trim())).filter(Boolean)));
            if (nextNames.length === 0) nextNames.push('Ferney Alonso');

            const curIds: string[] = Array.isArray(rawData.assignedToIds)
              ? rawData.assignedToIds.map((x: any) => String(x || '').trim()).filter(Boolean)
              : (rawData.assignedToId ? [String(rawData.assignedToId).trim()] : []);
            const nextIds = Array.from(
              new Set(
                curIds
                  .map((uid) => (alonsoUserId && uid === alonsoUserId ? (ferneyUserId || '') : uid))
                  .filter(Boolean)
              )
            );
            if (ferneyUserId && nextNames.includes('Ferney Alonso') && !nextIds.includes(ferneyUserId)) {
              nextIds.push(ferneyUserId);
            }

            rawData.assignedToNames = nextNames;
            rawData.assignedToName = nextNames.join(', ');
            rawData.assignedToIds = nextIds;
            rawData.assignedToId = nextIds[0] || '';

            await client.query(
              `UPDATE tasks SET data = $2::jsonb, assigned_to_ids = $3::jsonb, assigned_to_names = $4::jsonb WHERE id = $1`,
              [row.id, JSON.stringify(rawData), JSON.stringify(nextIds), JSON.stringify(nextNames)]
            );
            migratedCount++;
          }
          if (migratedCount > 0) {
            console.log(`[PostgreSQL C1] Migradas ${migratedCount} tareas de "Alonso supervisor" -> "Ferney Alonso" sin alterar fechas/prioridades/estados.`);
          }
        }
      } catch (idxErr) {
        console.warn("[PostgreSQL] Notice creating additive performance indexes:", (idxErr as any)?.message || idxErr);
      }
      pgAvailable = true;
      console.log("[PostgreSQL] All tables verified / created successfully.");
      await syncMemoryToPostgresIfEmpty(client);

      // Schema ready
    } finally {
      client.release();
    }
  } catch (err) {
    pgAvailable = false;
    console.warn("[PostgreSQL] Notice: PostgreSQL not reachable in this environment, operating with local JSON store.");
  }
}

function createEmptyMemoryStore() {
  return {
    rounds: [],
    incidents: [],
    requests: [],
    tasks: [],
    schedules: [],
    shiftSwaps: [],
    bitacora: [],
    meters: [],
    meterReadingsLog: [],
    settings: {},
    uploadedDocuments: [],
    documentFolders: [],
    users: [],
    pushSubscriptions: [],
    roundTemplate: [],
    deletedIds: [],
    pmsData: {
      occupancyPercentage: 88,
      totalGuests: 156,
      arrivalsToday: 24,
      departuresToday: 19,
      arrivalsTomorrow: 30,
      totalRooms: 120,
      occupiedRooms: 106,
      vacantRooms: 14,
      maintenanceRooms: 0,
      lastSyncedAt: new Date().toISOString(),
      source: 'Recepción PMS'
    }
  };
}

function sanitizeCheckpointTemplateServer(chk: any) {
  if (!chk) return chk;
  const copy = { ...chk };
  delete copy.currentValue;
  delete copy.statusValue;
  delete copy.notes;
  delete copy.photoUrl;
  delete copy.photos;
  delete copy.anomalyId;
  delete copy.isAlarmActive;
  delete copy.alarmReason;
  if (Array.isArray(copy.measurementFields)) {
    copy.measurementFields = copy.measurementFields.map((f: any) => {
      const fCopy = { ...f };
      delete fCopy.value;
      delete fCopy.statusValue;
      delete fCopy.photoUrl;
      delete fCopy.photos;
      return fCopy;
    });
  }
  return copy;
}

function getCanonicalBaselineCheckpointsServer(): any[] {
  const source = (cachedHistoricalRounds || [])?.[0]?.checkpoints;
  if (!Array.isArray(source)) return [];
  return source.map(sanitizeCheckpointTemplateServer);
}

function mergeBaselineRoundTemplateServer(
  items: any[] | undefined | null,
  deletedCheckpointIds?: any,
  clearedByUser?: boolean
): any[] {
  if (clearedByUser === true && (!Array.isArray(items) || items.length === 0)) {
    return [];
  }
  if (Array.isArray(items) && items.length > 0) {
    // 100% dinámico: respetar exactamente la plantilla guardada en PostgreSQL sin re-inyectar puntos eliminados ni forzar conteos fijos
    return items.filter((c: any) => c && typeof c === 'object').map(sanitizeCheckpointTemplateServer);
  }
  const deletedSet = new Set<string>(
    Array.isArray(deletedCheckpointIds)
      ? deletedCheckpointIds.map((x: any) => String(x || '').trim()).filter(Boolean)
      : []
  );
  const baseline = getCanonicalBaselineCheckpointsServer();
  return baseline.filter((b: any) => b && !deletedSet.has(String(b.id || '')));
}

const isInlinePhotoPayloadServer = (val: any): boolean =>
  typeof val === 'string' && val.length > 300 && val.startsWith('data:image/');

function countRoundPhotosServer(round: any): number {
  if (!round || typeof round !== 'object') return 0;
  const seen = new Set<string>();
  const add = (u: any) => {
    if (typeof u === 'string' && u.trim().length > 25 && !u.includes('cached_in_db') && (u.startsWith('data:image/') || u.startsWith('http://') || u.startsWith('https://') || u.startsWith('/assets/'))) {
      seen.add(u);
    }
  };
  for (const c of (Array.isArray(round.checkpoints) ? round.checkpoints : [])) {
    if (!c) continue;
    add(c.photoUrl);
    if (Array.isArray(c.photos)) c.photos.forEach(add);
    for (const f of (Array.isArray(c.measurementFields) ? c.measurementFields : [])) {
      if (!f) continue;
      add(f.photoUrl);
      if (Array.isArray(f.photos)) f.photos.forEach(add);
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
      for (const cm of Object.values(mr.customMeters) as any[]) {
        if (!cm) continue;
        add(cm.photoUrl);
        if (Array.isArray(cm.photos)) cm.photos.forEach(add);
      }
    }
  }
  for (const a of (Array.isArray(round.anomalies) ? round.anomalies : [])) {
    if (!a) continue;
    add(a.photoUrl);
    if (Array.isArray(a.photos)) a.photos.forEach(add);
  }
  if (Array.isArray(round.photos)) round.photos.forEach(add);
  return seen.size;
}

function buildLiteRoundServer(round: any, keepFull: boolean): any {
  if (!round || typeof round !== 'object' || keepFull) return round;
  const photoCount = typeof round.photoCount === 'number' ? round.photoCount : countRoundPhotosServer(round);
  const stripUrl = (u: any) => (isInlinePhotoPayloadServer(u) ? undefined : u);
  const stripList = (arr: any) => {
    if (!Array.isArray(arr)) return arr;
    const filtered = arr.filter((u: any) => !isInlinePhotoPayloadServer(u));
    return filtered.length > 0 ? filtered : undefined;
  };

  const checkpoints = Array.isArray(round.checkpoints)
    ? round.checkpoints.map((c: any) => {
        if (!c) return c;
        const nextFields = Array.isArray(c.measurementFields)
          ? c.measurementFields.map((f: any) => {
              if (!f) return f;
              return {
                ...f,
                photoUrl: stripUrl(f.photoUrl),
                photos: stripList(f.photos)
              };
            })
          : c.measurementFields;
        return {
          ...c,
          photoUrl: stripUrl(c.photoUrl),
          photos: stripList(c.photos),
          measurementFields: nextFields
        };
      })
    : round.checkpoints;

  let meterReadings = round.meterReadings;
  if (meterReadings && typeof meterReadings === 'object') {
    let customMeters = meterReadings.customMeters;
    if (customMeters && typeof customMeters === 'object') {
      const nextCm: Record<string, any> = {};
      for (const [k, cm] of Object.entries(customMeters) as [string, any][]) {
        nextCm[k] = cm && typeof cm === 'object'
          ? { ...cm, photoUrl: stripUrl(cm.photoUrl), photos: stripList(cm.photos) }
          : cm;
      }
      customMeters = nextCm;
    }
    meterReadings = {
      ...meterReadings,
      waterMeterPhotoUrl: stripUrl(meterReadings.waterMeterPhotoUrl),
      waterMeterPhotos: stripList(meterReadings.waterMeterPhotos),
      electricMeterPhotoUrl: stripUrl(meterReadings.electricMeterPhotoUrl),
      electricMeterPhotos: stripList(meterReadings.electricMeterPhotos),
      gasMeterPhotoUrl: stripUrl(meterReadings.gasMeterPhotoUrl),
      gasMeterPhotos: stripList(meterReadings.gasMeterPhotos),
      customMeters
    };
  }

  const anomalies = Array.isArray(round.anomalies)
    ? round.anomalies.map((a: any) => a ? { ...a, photoUrl: stripUrl(a.photoUrl), photos: stripList(a.photos) } : a)
    : round.anomalies;

  return {
    ...round,
    checkpoints,
    meterReadings,
    anomalies,
    photos: stripList(round.photos),
    photosDeferred: true,
    photoCount
  };
}

function buildLiteUploadedDocServer(doc: any): any {
  if (!doc || typeof doc !== 'object') return doc;
  const liteSheets = Array.isArray(doc.sheets)
    ? doc.sheets.map((s: any) => ({
        name: s?.name || 'Hoja1',
        headers: [],
        rows: [],
        totalRows: s?.totalRows ?? (Array.isArray(s?.rows) ? s.rows.length : 0),
        totalColumns: s?.totalColumns ?? (Array.isArray(s?.headers) ? s.headers.length : 0),
        isDeferred: true
      }))
    : [];
  const { rawBase64, masterRawBase64: _masterRaw, ...rest } = doc;
  return {
    ...rest,
    sheets: liteSheets,
    hasRawBinary: Boolean(rawBase64 || doc.hasRawBinary),
    isDeferredPayload: true
  };
}

async function buildInitialSeedData() {
  let seed: any = null;
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, 'utf-8');
      seed = JSON.parse(raw);
    }
  } catch (e) {
    console.warn("Notice reading data.json for initial seed:", e);
  }
  if (!seed || typeof seed !== 'object') {
    const histRounds = await ensureHistoricalRoundsLoadedServer();
    seed = createEmptyMemoryStore();
    seed.rounds = (histRounds || []).map((hr: any) => ({ ...hr, status: 'completada', compliancePercentage: 100 }));
    seed.users = [
      {
        id: 'usr-1789230683226',
        email: 'juanmateoramosramos44@gmail.com',
        displayName: 'Juan Mateo Ramos',
        role: 'admin',
        department: 'Mantenimiento e Ingeniería',
        visibleSections: ['dashboard', 'rondas', 'hojas_vida', 'incidencias', 'usuarios', 'configuraciones', 'solicitudes', 'tareas', 'horarios'],
        permissions: { canEditSettings: true, canDeleteRecords: true, canManageUsers: true, notifyRoundInProgress: true },
        notificaciones_activas: true,
        status: 'active',
        createdAt: '2026-09-12T16:31:23.226Z'
      },
      {
        id: 'usr-1789246875257',
        email: 'ferneymachado@gmail.com',
        displayName: 'Ferney Machado',
        role: 'técnico',
        department: 'Mantenimiento e Ingeniería',
        visibleSections: ['dashboard', 'rondas', 'hojas_vida', 'incidencias', 'solicitudes', 'tareas'],
        permissions: { canEditSettings: false, canDeleteRecords: false, canManageUsers: false, notifyRoundInProgress: false },
        notificaciones_activas: true,
        status: 'active',
        createdAt: '2026-09-12T16:32:00.000Z'
      },
      {
        id: 'usr-1789435937593',
        email: 'carlosmanuel@gmail.com',
        displayName: 'Carlos Manuel',
        role: 'técnico',
        department: 'Mantenimiento e Ingeniería',
        visibleSections: ['dashboard', 'rondas', 'hojas_vida', 'incidencias', 'solicitudes', 'tareas'],
        permissions: { canEditSettings: false, canDeleteRecords: false, canManageUsers: false, notifyRoundInProgress: false },
        notificaciones_activas: true,
        status: 'active',
        createdAt: '2026-09-12T16:33:00.000Z'
      },
      {
        id: 'usr-1789437863324',
        email: 'ferneyalonso44@gmail.com',
        displayName: 'Ferney Alonso',
        role: 'técnico',
        department: 'Mantenimiento e Ingeniería',
        visibleSections: ['dashboard', 'rondas', 'hojas_vida', 'incidencias', 'solicitudes', 'tareas'],
        permissions: { canEditSettings: false, canDeleteRecords: false, canManageUsers: false, notifyRoundInProgress: false },
        notificaciones_activas: true,
        status: 'active',
        createdAt: '2026-09-12T16:34:00.000Z'
      },
      {
        id: 'usr-1789488926722',
        email: 'mauricio.marin@wake.com.co',
        displayName: 'Mauricio',
        role: 'admin',
        department: 'Recepción & Operaciones',
        visibleSections: ['dashboard', 'rondas', 'hojas_vida', 'incidencias', 'usuarios', 'configuraciones', 'solicitudes', 'tareas', 'horarios'],
        permissions: { canEditSettings: true, canDeleteRecords: false, canManageUsers: false, notifyRoundInProgress: false },
        notificaciones_activas: true,
        status: 'active',
        createdAt: '2026-09-14T10:00:00.000Z'
      }
    ];
  }
  if (!Array.isArray(seed.roundTemplate) || seed.roundTemplate.length === 0) {
    const histRounds = await ensureHistoricalRoundsLoadedServer();
    if (histRounds && histRounds[0] && histRounds[0].checkpoints) {
      seed.roundTemplate = histRounds[0].checkpoints.map(sanitizeCheckpointTemplateServer);
    }
  }
  return seed;
}

async function syncMemoryToPostgresIfEmpty(client: any) {
  try {
    const tablesToCheck = [
      'rounds', 'users', 'tasks', 'incidents', 'requests', 'meters',
      'meter_readings_log', 'schedules', 'shift_swaps', 'bitacora_tecnica',
      'uploaded_documents', 'document_folders', 'settings', 'app_data', 'deleted_ids'
    ];
    let totalExistingRecords = 0;
    for (const tbl of tablesToCheck) {
      try {
        const cRes = await client.query(`SELECT COUNT(*) as count FROM ${tbl}`);
        totalExistingRecords += parseInt(cRes.rows[0]?.count || '0', 10);
      } catch {}
    }

    if (totalExistingRecords === 0) {
      console.log('[PostgreSQL] Database is completely empty across all tables and deleted_ids. Seeding initial baseline data...');
      const seedData = await buildInitialSeedData();
      await seedPostgresFromData(seedData, client);
      await loadPostgresIntoMemory(client);
      console.log('[PostgreSQL] Database baseline initialized without overwriting.');
    } else {
      console.log(`[PostgreSQL] Database has existing state (${totalExistingRecords} records/tombstones found). Loading into memory...`);
      await loadPostgresIntoMemory(client);
    }
  } catch (e) {
    console.warn('[PostgreSQL] Notice checking database initial state:', e);
  }
}

async function seedPostgresFromData(data: any, client: any) {
  if (!data || typeof data !== 'object') return;
  const collections: Array<{ name: string; items: any[] }> = [
    { name: 'rounds', items: Array.isArray(data.rounds) ? data.rounds : [] },
    { name: 'incidents', items: Array.isArray(data.incidents) ? data.incidents : [] },
    { name: 'requests', items: Array.isArray(data.requests) ? data.requests : [] },
    { name: 'tasks', items: Array.isArray(data.tasks) ? data.tasks : [] },
    { name: 'schedules', items: Array.isArray(data.schedules) ? data.schedules : [] },
    { name: 'shift_swaps', items: Array.isArray(data.shiftSwaps) ? data.shiftSwaps : [] },
    { name: 'bitacora_tecnica', items: Array.isArray(data.bitacora) ? data.bitacora : [] },
    { name: 'meters', items: Array.isArray(data.meters) ? data.meters : [] },
    { name: 'meter_readings_log', items: Array.isArray(data.meterReadingsLog) ? data.meterReadingsLog : [] },
    { name: 'uploaded_documents', items: Array.isArray(data.uploadedDocuments) ? data.uploadedDocuments : [] },
    { name: 'document_folders', items: Array.isArray(data.documentFolders) ? data.documentFolders : [] },
    { name: 'users', items: Array.isArray(data.users) ? data.users : [] }
  ];

  const delSet = new Set<string>(Array.isArray(data.deletedIds) ? data.deletedIds : []);
  for (const dId of delSet) {
    if (!dId) continue;
    try {
      await client.query(`INSERT INTO deleted_ids (id, deleted_at) VALUES ($1, CURRENT_TIMESTAMP) ON CONFLICT (id) DO NOTHING`, [dId]);
    } catch {}
  }

  for (const col of collections) {
    for (const item of col.items) {
      if (!item || !item.id || delSet.has(item.id)) continue;
      try {
        await client.query(
          `INSERT INTO ${col.name} (id, data, updated_at) VALUES ($1, $2, CURRENT_TIMESTAMP) ON CONFLICT (id) DO NOTHING`,
          [item.id, JSON.stringify(item)]
        );
      } catch (err) {}
    }
  }

  if (data.settings) {
    try {
      await client.query(
        `INSERT INTO settings (id, data, updated_at) VALUES ($1, $2, CURRENT_TIMESTAMP) ON CONFLICT (id) DO NOTHING`,
        ['app_settings', JSON.stringify(data.settings)]
      );
    } catch {}
  }

  if (Array.isArray(data.roundTemplate)) {
    try {
      await client.query(
        `INSERT INTO app_data (id, data, updated_at) VALUES ($1, $2, CURRENT_TIMESTAMP) ON CONFLICT (id) DO NOTHING`,
        ['round_template', JSON.stringify({ items: data.roundTemplate })]
      );
    } catch {}
  }
}

async function loadPostgresIntoMemory(client: any) {
  try {
    const tables = [
      { name: 'rounds', key: 'rounds' },
      { name: 'incidents', key: 'incidents' },
      { name: 'requests', key: 'requests' },
      { name: 'tasks', key: 'tasks' },
      { name: 'schedules', key: 'schedules' },
      { name: 'shift_swaps', key: 'shiftSwaps' },
      { name: 'bitacora_tecnica', key: 'bitacora' },
      { name: 'meters', key: 'meters' },
      { name: 'meter_readings_log', key: 'meterReadingsLog' },
      { name: 'uploaded_documents', key: 'uploadedDocuments' },
      { name: 'document_folders', key: 'documentFolders' },
      { name: 'users', key: 'users' }
    ];

    if (!memoryCache) memoryCache = createEmptyMemoryStore();

    const delQ = await client.query('SELECT id FROM deleted_ids');
    const deletedSet = new Set<string>((delQ.rows || []).map((r: any) => r.id).filter(Boolean));

    const [tableResults, setQ, tplQ, schedCfgQ, subsQ] = await Promise.all([
      Promise.all(
        tables.map(async (t) => {
          const sql =
            t.name === 'uploaded_documents'
              ? `SELECT id, (data - 'rawBase64' - 'masterRawBase64') AS data FROM uploaded_documents ORDER BY COALESCE(NULLIF(data->>'uploadDate',''), updated_at::text) ASC, updated_at ASC`
              : t.name === 'document_folders'
                ? `SELECT id, data FROM document_folders ORDER BY COALESCE(NULLIF(data->>'createdAt',''), updated_at::text) ASC, updated_at ASC`
                : `SELECT id, data FROM ${t.name}`;
          return {
            t,
            q: await pgPool!.query(sql)
          };
        })
      ),
      pgPool!.query('SELECT data FROM settings WHERE id = $1', ['app_settings']),
      pgPool!.query('SELECT data FROM app_data WHERE id = $1', ['round_template']),
      pgPool!.query('SELECT data FROM app_data WHERE id = $1', ['schedule_config']),
      pgPool!.query('SELECT endpoint, subscription, user_data, updated_at FROM push_subscriptions').catch(() => ({ rows: [] }))
    ]);

    for (const { t, q } of tableResults) {
      if (q.rows && q.rows.length > 0) {
        memoryCache[t.key] = q.rows
          .map((r: any) => (r && r.data && typeof r.data === 'object') ? { ...r.data, id: r.data.id || r.id } : null)
          .filter((d: any) => d && d.id && !deletedSet.has(d.id));
        if (t.key === 'tasks') {
          memoryCache[t.key] = memoryCache[t.key].map(normalizeTaskAssigneesServer);
        }
        for (const item of memoryCache[t.key]) {
          deletedSet.delete(item.id);
        }
      } else {
        memoryCache[t.key] = [];
      }
    }
    memoryCache.deletedIds = Array.from(deletedSet);

    if (subsQ && Array.isArray(subsQ.rows)) {
      memoryCache.pushSubscriptions = subsQ.rows
        .filter((r: any) => r && r.subscription && r.subscription.endpoint)
        .map((r: any) => ({
          ...r.subscription,
          endpoint: r.endpoint || r.subscription.endpoint,
          user: r.user_data || null,
          updatedAt: r.updated_at ? new Date(r.updated_at).getTime() : Date.now()
        }));
    }

    if (setQ.rows.length > 0) {
      memoryCache.settings = setQ.rows[0].data;
    }

    if (tplQ.rows.length > 0 && tplQ.rows[0].data) {
      const tplData = tplQ.rows[0].data;
      if (!memoryCache.appData) memoryCache.appData = {};
      if ((!Array.isArray(tplData.items) || tplData.items.length === 0) && tplData.clearedByUser !== true) {
        await ensureHistoricalRoundsLoadedServer();
      }
      const healedItems = mergeBaselineRoundTemplateServer(
        tplData.items,
        tplData.deletedCheckpointIds,
        tplData.clearedByUser
      );
      memoryCache.appData['round_template'] = { ...tplData, items: healedItems };
      memoryCache.roundTemplate = healedItems;
    }
    if (schedCfgQ.rows.length > 0 && schedCfgQ.rows[0].data) {
      if (!memoryCache.appData) memoryCache.appData = {};
      memoryCache.appData['schedule_config'] = schedCfgQ.rows[0].data;
    }
    syncRoundAnomaliesToIncidents(memoryCache);
    console.log('[PostgreSQL] Loaded authoritative records from PostgreSQL into memory cache.');
  } catch (e) {
    console.warn('[PostgreSQL] Warning loading postgres records into memory:', e);
  }
}

async function getAuthoritativeDeletedIdsSet(): Promise<Set<string>> {
  const current = getCachedData();
  const set = new Set<string>(Array.isArray(current.deletedIds) ? current.deletedIds : []);
  if (pgPool) {
    try {
      const q = await pgPool.query('SELECT id FROM deleted_ids');
      for (const r of (q.rows || [])) {
        if (r && r.id) set.add(r.id);
      }
      current.deletedIds = Array.from(set);
    } catch {}
  }
  return set;
}

async function isIdDeletedInServer(id: string, extraCode?: string): Promise<boolean> {
  if (!id && !extraCode) return false;
  const candidates = [id, extraCode, extraCode ? extraCode.trim().toUpperCase() : ''].filter(Boolean) as string[];
  const current = getCachedData();
  const memDel = new Set<string>(Array.isArray(current.deletedIds) ? current.deletedIds : []);
  for (const c of candidates) {
    if (memDel.has(c)) return true;
  }
  if (pgPool) {
    try {
      const q = await pgPool.query('SELECT id FROM deleted_ids WHERE id = ANY($1::text[]) LIMIT 1', [candidates]);
      if (q.rows && q.rows.length > 0) {
        if (!Array.isArray(current.deletedIds)) current.deletedIds = [];
        for (const r of q.rows) {
          if (r.id && !current.deletedIds.includes(r.id)) current.deletedIds.push(r.id);
        }
        return true;
      }
    } catch {}
  }
  return false;
}

function safeParseTs(val: any): number {
  if (!val) return 0;
  if (typeof val === 'number') return isFinite(val) ? val : 0;
  if (val instanceof Date) return isNaN(val.getTime()) ? 0 : val.getTime();
  const s = String(val).trim();
  if (!s) return 0;
  const isoLike = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s) ? s.replace(' ', 'T') : s;
  const t = new Date(isoLike).getTime();
  return isNaN(t) ? 0 : t;
}

function monotonicUpdatedAt(existing: any, incomingUpdatedAt?: any): string {
  const prevTs = existing
    ? Math.max(
        safeParseTs(existing.updatedAt),
        safeParseTs(existing.lastUpdated),
        safeParseTs(existing.resolvedAt),
        safeParseTs(existing.createdAt)
      )
    : 0;
  const incTs = safeParseTs(incomingUpdatedAt);
  const nextTs = Math.max(Date.now(), prevTs + 1, incTs);
  return new Date(nextTs).toISOString();
}

function getCanonicalScheduleTechKeyServer(id?: string, name?: string): string {
  const cleanId = String(id || '').trim();
  const normName = String(name || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\/.*$/, '')
    .replace(/tecnico|supervisor|operador|mantenimiento|ingenieria/gi, '')
    .trim();

  if (cleanId === 'pers-1' || cleanId === 'usr-1789230683226' || normName.includes('juan mateo') || normName === 'mateo') return 'tech_juan_mateo';
  if (cleanId === 'pers-2' || cleanId === 'usr-1789246875257' || normName.includes('machado') || normName.includes('fernely')) return 'tech_ferney_machado';
  if (cleanId === 'pers-3' || cleanId === 'usr-1789435937593' || normName.includes('carlos manuel')) return 'tech_carlos_manuel';
  if (cleanId === 'pers-4' || cleanId === 'usr-1789437863324' || normName.includes('alonso')) return 'tech_ferney_alonso';
  if (
    cleanId === 'pers-5' ||
    cleanId === 'usr-1790809958615-592' ||
    cleanId === 'usr-1790620816372' ||
    cleanId === 'usr-1790632899774' ||
    normName.includes('adrian')
  ) {
    return 'tech_adrian';
  }

  return cleanId.toLowerCase() || normName;
}

function findMatchingCheckpointIndexServer(
  list: any[],
  target: any,
  usedIndices?: Set<number>
): number {
  if (!Array.isArray(list) || !target) return -1;
  // Pass 1: exact checkpoint ID match
  if (target.id) {
    const idIdx = list.findIndex((c: any, idx: number) => c && c.id === target.id && (!usedIndices || !usedIndices.has(idx)));
    if (idIdx >= 0) return idIdx;
  }
  const targetTitle = String(target.title || '').trim().toLowerCase();
  const targetArea = String(target.area || '').trim().toLowerCase();
  if (!targetTitle) return -1;
  // Pass 2: exact title + area match (excluding already matched entries)
  if (targetArea) {
    const taIdx = list.findIndex(
      (c: any, idx: number) =>
        c &&
        (!usedIndices || !usedIndices.has(idx)) &&
        String(c.title || '').trim().toLowerCase() === targetTitle &&
        String(c.area || '').trim().toLowerCase() === targetArea
    );
    if (taIdx >= 0) return taIdx;
  }
  // Pass 3: title-only match (excluding already matched entries)
  return list.findIndex(
    (c: any, idx: number) =>
      c &&
      (!usedIndices || !usedIndices.has(idx)) &&
      String(c.title || '').trim().toLowerCase() === targetTitle
  );
}

function normalizeTaskAssigneesServer(task: any) {
  if (!task || typeof task !== 'object') return task;
  const rawIds = Array.isArray(task.assignedToIds)
    ? task.assignedToIds
    : (task.assignedToId ? [task.assignedToId] : []);
  const assignedToIds = Array.from(
    new Set(rawIds.map((x: any) => String(x || '').trim()).filter(Boolean))
  );

  const isGeneralPlaceholder = (s: string) => {
    const low = s.toLowerCase();
    return !s || low.includes('todo el equipo') || low === 'todos' || low === 'general' || low === 'sin asignar';
  };
  const mapLegacyAssigneeName = (s: string) => {
    const trimmed = String(s || '').trim();
    const norm = trimmed.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();
    if (norm === 'alonso supervisor') return 'Ferney Alonso';
    return trimmed;
  };
  const rawNames = Array.isArray(task.assignedToNames)
    ? task.assignedToNames
    : (task.assignedToName ? [task.assignedToName] : []);
  const assignedToNames = Array.from(
    new Set(rawNames.map((x: any) => mapLegacyAssigneeName(String(x || ''))).filter((x) => !isGeneralPlaceholder(x)))
  );

  const next = { ...task };
  next.assignedToIds = assignedToIds;
  next.assignedToNames = assignedToNames;
  next.assignedToId = assignedToIds[0] || '';
  next.assignedToName = assignedToNames.length > 0 ? assignedToNames.join(', ') : 'Todo el equipo (General)';
  next.requirePhoto = Boolean(task.requirePhoto);
  return next;
}

function normalizeExactFullNameServer(value?: string | null): string {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\/.*$/, '')
    .replace(/\(.*?\)/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isGeneralTeamLabelServer(value?: string | null): boolean {
  const low = normalizeExactFullNameServer(value);
  return (
    !low ||
    low === 'todo el equipo' ||
    low === 'todo el equipo general' ||
    low === 'todos' ||
    low === 'general' ||
    low === 'sin asignar' ||
    low === 'mantenimiento' ||
    low === 'tecnicos' ||
    low === 'tecnico'
  );
}

function isAdminUserServer(user: any): boolean {
  if (!user || typeof user !== 'object') return false;
  const email = String(user.email || '').toLowerCase().trim();
  const roleNorm = normalizeExactFullNameServer(user.role);
  const nameNorm = normalizeExactFullNameServer(user.displayName || user.name);
  const isExplicitNonAdminRole =
    roleNorm === 'supervisor' ||
    roleNorm.includes('supervisor') ||
    roleNorm === 'tecnico' ||
    roleNorm === 'recepcion' ||
    roleNorm === 'recepcionista';

  return Boolean(
    roleNorm === 'admin' ||
    roleNorm === 'administrador' ||
    email === 'juanmateoramosramos44@gmail.com' ||
    email === 'mauricio.marin@wake.com.co' ||
    email === 'carlos.fernández@wake.com.co' ||
    user.id === 'usr-admin-master' ||
    user.id === 'usr-1789230683226' ||
    user.id === 'usr-1789488926722' ||
    (!isExplicitNonAdminRole && (user.permissions?.canManageUsers || user.permissions?.canEditSettings)) ||
    nameNorm === 'administrador principal' ||
    nameNorm === 'juan mateo ramos'
  );
}

function isSupervisorUserServer(user: any): boolean {
  if (!user || typeof user !== 'object') return false;
  const roleNorm = normalizeExactFullNameServer(user.role);
  const deptNorm = normalizeExactFullNameServer(user.department);
  const nameNorm = normalizeExactFullNameServer(user.displayName || user.name);
  return Boolean(
    roleNorm === 'supervisor' ||
    deptNorm.includes('supervisor') ||
    nameNorm === 'ferney alonso' ||
    nameNorm === 'supervisor' ||
    user.permissions?.canApproveTasks
  );
}

function isAdminOrSupervisorServer(user: any): boolean {
  return isAdminUserServer(user) || isSupervisorUserServer(user);
}

function stripHeavyTaskDataUrisServer(task: any): any {
  if (!task || typeof task !== 'object') return task;
  const cleanPhotoArr = (arr: any) =>
    Array.isArray(arr)
      ? arr.filter((p: any) => typeof p === 'string' && !(p.startsWith('data:image/') && p.length > 1024))
      : arr;
  const cleanComments = Array.isArray(task.comments)
    ? task.comments.map((c: any) =>
        c && Array.isArray(c.photos)
          ? { ...c, photos: cleanPhotoArr(c.photos) }
          : c
      )
    : task.comments;
  return {
    ...task,
    ...(Array.isArray(task.photos) ? { photos: cleanPhotoArr(task.photos) } : {}),
    ...(Array.isArray(task.completionPhotos) ? { completionPhotos: cleanPhotoArr(task.completionPhotos) } : {}),
    ...(Array.isArray(cleanComments) ? { comments: cleanComments } : {})
  };
}

async function getAuthoritativeTeamTechniciansFromSettingsServer(): Promise<Array<{ id: string; name: string; role: string }>> {
  const store = getCachedData();
  let settingsData: any = store.settings || {};
  if (pgPool) {
    try {
      const q = await pgPool.query('SELECT data FROM settings WHERE id = $1 LIMIT 1', ['app_settings']);
      if (q.rows?.[0]?.data && typeof q.rows[0].data === 'object') {
        settingsData = q.rows[0].data;
        store.settings = settingsData;
      }
    } catch {}
  }
  const rawList: any[] = Array.isArray(settingsData?.technicians) ? settingsData.technicians : [];
  const out: Array<{ id: string; name: string; role: string }> = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    const rawName = typeof item === 'string' ? item : (item?.name || item?.displayName || '');
    const trimmedName = String(rawName || '').trim();
    const norm = normalizeExactFullNameServer(trimmedName);
    if (!norm || norm === 'alonso supervisor' || isGeneralTeamLabelServer(trimmedName) || seen.has(norm)) continue;
    seen.add(norm);
    out.push({
      id: typeof item === 'object' && item?.id ? String(item.id) : norm,
      name: trimmedName,
      role: typeof item === 'object' && item?.role ? String(item.role) : 'técnico'
    });
  }
  return out;
}

async function resolveAuthoritativeUserServer(userId?: string | null): Promise<any | null> {
  const cleanId = String(userId || '').trim();
  if (!cleanId) return null;
  if (pgPool) {
    try {
      const q = await pgPool.query('SELECT id, data FROM users WHERE id = $1 LIMIT 1', [cleanId]);
      if (q.rows && q.rows[0]?.data) {
        return { ...q.rows[0].data, id: q.rows[0].data.id || q.rows[0].id };
      }
    } catch {}
  }
  const store = getCachedData();
  const found = (store.users || []).find((u: any) => u && u.id === cleanId);
  return found || null;
}

async function resolveRequestActorServer(req: express.Request): Promise<any | null> {
  const actorId = String(
    req.headers['x-user-id'] ||
    (req.query?.userId as string) ||
    (req.query?.actorId as string) ||
    req.body?.userId ||
    req.body?.actorId ||
    ''
  ).trim();
  if (!actorId) return null;
  return await resolveAuthoritativeUserServer(actorId);
}

async function requireStrictAdminActorServer(req: express.Request, res: express.Response): Promise<any | null> {
  const actor = await resolveRequestActorServer(req);
  if (!actor || !isAdminUserServer(actor)) {
    res.status(403).json({
      error: "Acción restringida: Solo un Administrador autorizado puede eliminar registros o archivos de PostgreSQL."
    });
    return null;
  }
  return actor;
}

function normalizeModuleIdServer(moduleId: string): string {
  const clean = String(moduleId || '').trim().toLowerCase();
  if (clean === 'hojasvida') return 'hojas_vida';
  if (clean === 'ajustes' || clean === 'settings') return 'configuraciones';
  if (clean === 'averias' || clean === 'inconvenientes') return 'incidencias';
  return clean;
}

function isPrincipalAdminServer(user: any): boolean {
  if (!user) return false;
  const email = String(user.email || '').trim().toLowerCase();
  const id = String(user.id || '').trim();
  return email === 'juanmateoramosramos44@gmail.com' || id === 'usr-1789230683226';
}

function mergeModulePermissionsFromRow(row: any): Record<string, 'view' | 'edit'> | undefined {
  const colMap = row?.module_permissions && typeof row.module_permissions === 'object' ? row.module_permissions : null;
  const dataMap = row?.data?.modulePermissions && typeof row.data.modulePermissions === 'object' ? row.data.modulePermissions : null;
  const permMap = row?.data?.permissions?.modulePermissions && typeof row.data.permissions.modulePermissions === 'object' ? row.data.permissions.modulePermissions : null;
  const merged = colMap || dataMap || permMap;
  if (!merged || typeof merged !== 'object') return undefined;
  const clean: Record<string, 'view' | 'edit'> = {};
  for (const [k, v] of Object.entries(merged)) {
    if (v === 'view' || v === 'edit') {
      clean[normalizeModuleIdServer(k)] = v;
    }
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

function sanitizeIncomingModulePermissions(raw: any, targetUser: any): Record<string, 'view' | 'edit'> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const clean: Record<string, 'view' | 'edit'> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === 'view' || v === 'edit') {
      clean[normalizeModuleIdServer(k)] = v;
    }
  }
  if (isPrincipalAdminServer(targetUser)) {
    clean.usuarios = 'edit';
  }
  return clean;
}

function canUserEditModuleServer(user: any, moduleId: string): boolean {
  if (!user) return true;
  const mod = normalizeModuleIdServer(moduleId);
  if (mod === 'usuarios' && isPrincipalAdminServer(user)) return true;
  const map = user.modulePermissions || user.permissions?.modulePermissions || user.module_permissions;
  if (map && typeof map === 'object' && map[mod] === 'view') {
    return false;
  }
  return true;
}

async function ensureModuleEditAllowedServer(
  req: express.Request,
  res: express.Response,
  moduleId: string,
  label: string
): Promise<boolean> {
  const actor = await resolveRequestActorServer(req);
  if (!actor) return true; // Keep backward compatibility when request carries no x-user-id header
  if (!canUserEditModuleServer(actor, moduleId)) {
    res.status(403).json({
      error: `Permiso denegado: tu cuenta tiene acceso de solo visualización en ${label}.`
    });
    return false;
  }
  return true;
}

function normalizeRoundDateIsoServer(rawDate?: any): string {
  if (!rawDate || typeof rawDate !== 'string') return '';
  const cleaned = rawDate.replace(/\//g, '-').trim();
  const ymd = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(cleaned);
  if (ymd) {
    return `${ymd[1]}-${ymd[2].padStart(2, '0')}-${ymd[3].padStart(2, '0')}`;
  }
  const dmy = /^(\d{1,2})-(\d{1,2})-(\d{4})$/.exec(cleaned);
  if (dmy) {
    return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  }
  return '';
}

function parseRoundTimeMinutesServer(rawTime?: any, shift?: any): number {
  const timeStr = String(rawTime || '00:00').trim().toLowerCase();
  const timeMatch = /(\d{1,2}):(\d{2})/.exec(timeStr);
  let h = timeMatch ? (parseInt(timeMatch[1], 10) || 0) : 0;
  const m = timeMatch ? (parseInt(timeMatch[2], 10) || 0) : 0;
  if (timeStr.includes('p') && h < 12) h += 12;
  else if (timeStr.includes('a') && h === 12) h = 0;
  h = Math.min(23, Math.max(0, h));
  const safeM = Math.min(59, Math.max(0, m));
  const effectiveHours = shift === 'noche' && h < 7 ? h + 24 : h;
  return effectiveHours * 60 + safeM;
}

function parseBogotaRoundChronoTimeServer(r: any): number {
  if (!r || typeof r !== 'object') return 0;
  const isoDate = normalizeRoundDateIsoServer(r?.date);
  const rawTime = String(r?.time || '00:00').trim().toLowerCase();
  const timeMatch = /(\d{1,2}):(\d{2})/.exec(rawTime);
  let h = timeMatch ? (parseInt(timeMatch[1], 10) || 0) : 0;
  const m = timeMatch ? (parseInt(timeMatch[2], 10) || 0) : 0;
  if (rawTime.includes('p') && h < 12) h += 12;
  else if (rawTime.includes('a') && h === 12) h = 0;

  if (isoDate) {
    const hh = String(Math.min(23, Math.max(0, h))).padStart(2, '0');
    const mi = String(Math.min(59, Math.max(0, m))).padStart(2, '0');
    const t = new Date(`${isoDate}T${hh}:${mi}:00-05:00`).getTime();
    if (!isNaN(t) && t > 0) return t;
  }
  return new Date(r?.completedAt || r?.createdAt || r?.lastUpdated || r?.reopenedAt || 0).getTime() || 0;
}

function compareRoundsChronoDescServer(a: any, b: any): number {
  const dateA = normalizeRoundDateIsoServer(a?.date);
  const dateB = normalizeRoundDateIsoServer(b?.date);
  if (dateA && dateB && dateA !== dateB) {
    return dateB.localeCompare(dateA);
  }
  if (dateA !== dateB) {
    return dateB ? 1 : -1;
  }
  const minsA = parseRoundTimeMinutesServer(a?.time, a?.shift);
  const minsB = parseRoundTimeMinutesServer(b?.time, b?.shift);
  if (minsB !== minsA) {
    return minsB - minsA;
  }
  const fallbackA = new Date(a?.completedAt || a?.createdAt || a?.lastUpdated || a?.reopenedAt || 0).getTime() || 0;
  const fallbackB = new Date(b?.completedAt || b?.createdAt || b?.lastUpdated || b?.reopenedAt || 0).getTime() || 0;
  return fallbackB - fallbackA;
}

function isTaskVisibleToUserServer(task: any, user: any): boolean {
  if (!task) return false;
  if (!user) return true;
  if (isAdminOrSupervisorServer(user)) return true;

  const userId = String(user.id || '').trim();
  const userEmail = String(user.email || '').toLowerCase().trim();
  const myFullName = normalizeExactFullNameServer(user.displayName || user.name);

  const rawIdsArr = Array.isArray(task.assignedToIds) ? task.assignedToIds : [];
  const scalarId = String(task.assignedToId || '').trim();
  const allIds = Array.from(new Set([...rawIdsArr.map((x: any) => String(x || '').trim()), ...(scalarId ? [scalarId] : [])].filter(Boolean)));

  if (userId && allIds.includes(userId)) return true;
  if (userEmail && (allIds.some((x) => x.toLowerCase() === userEmail) || String(task.assignedToEmail || '').toLowerCase().trim() === userEmail)) {
    return true;
  }

  const createdById = String(task.createdById || '').trim();
  if (userId && createdById && createdById === userId) return true;
  if (!createdById && myFullName) {
    const creatorNorm = normalizeExactFullNameServer(task.createdByName);
    if (creatorNorm && creatorNorm === myFullName) return true;
  }

  const rawNamesArr = Array.isArray(task.assignedToNames)
    ? task.assignedToNames.map((n: any) => String(n || '').trim()).filter((n: string) => Boolean(n) && !isGeneralTeamLabelServer(n))
    : [];
  const scalarName = String(task.assignedToName || '').trim();
  const scalarParts = scalarName && !isGeneralTeamLabelServer(scalarName)
    ? (scalarName.includes(',') ? scalarName.split(',').map((s) => s.trim()).filter((s) => Boolean(s) && !isGeneralTeamLabelServer(s)) : [scalarName])
    : [];
  const candidateNames = rawNamesArr.length > 0 ? rawNamesArr : scalarParts;

  if (myFullName) {
    for (const cand of candidateNames) {
      if (normalizeExactFullNameServer(cand) === myFullName) {
        return true;
      }
    }
  }

  if (allIds.length === 0 && candidateNames.length === 0 && isGeneralTeamLabelServer(scalarName)) {
    return true;
  }

  return false;
}

const PG_UPLOADED_DOCS_LITE_SQL = `
  SELECT
    u.id,
    u.stored_file_id,
    u.sort_order,
    COALESCE(u.sha256, sf.checksum, u.data->>'sha256') AS sha256,
    COALESCE(u.version, sf.version, 1) AS version,
    (u.data - 'rawBase64' - 'masterRawBase64' - 'sheets') AS meta,
    (
      (sf.file_data IS NOT NULL AND octet_length(sf.file_data) > 0)
      OR COALESCE(u.data->>'rawBase64', '') <> ''
      OR COALESCE((u.data->>'hasRawBinary')::boolean, false)
    ) AS has_raw,
    sf.updated_at AS sf_updated_at,
    CASE
      WHEN jsonb_typeof(u.data->'sheets') = 'array' THEN (
        SELECT COALESCE(
          jsonb_agg(
            jsonb_build_object(
              'name', COALESCE(s->>'name', 'Hoja1'),
              'headers', '[]'::jsonb,
              'rows', '[]'::jsonb,
              'totalRows', COALESCE(NULLIF(s->>'totalRows', '')::int, CASE WHEN jsonb_typeof(s->'rows') = 'array' THEN jsonb_array_length(s->'rows') ELSE 0 END),
              'totalColumns', COALESCE(NULLIF(s->>'totalColumns', '')::int, CASE WHEN jsonb_typeof(s->'headers') = 'array' THEN jsonb_array_length(s->'headers') ELSE 0 END),
              'isDeferred', true
            )
          ),
          '[]'::jsonb
        )
        FROM jsonb_array_elements(u.data->'sheets') AS s
      )
      ELSE '[]'::jsonb
    END AS lite_sheets
  FROM uploaded_documents u
  LEFT JOIN stored_files sf ON sf.id = u.stored_file_id
  ORDER BY u.sort_order ASC NULLS LAST, COALESCE(NULLIF(u.data->>'uploadDate', ''), u.updated_at::text) ASC, u.updated_at ASC
`;

function mapPgLiteDocRow(r: any) {
  if (!r || !r.meta || typeof r.meta !== 'object') return null;
  const storedFileId = r.stored_file_id || r.meta.storedFileId || undefined;
  const sha256 = r.sha256 || r.meta.sha256 || undefined;
  const version = Number(r.version || r.meta.version || 1);
  const rawSort = r.sort_order !== null && r.sort_order !== undefined
    ? Number(r.sort_order)
    : (r.meta.sortOrder !== null && r.meta.sortOrder !== undefined ? Number(r.meta.sortOrder) : undefined);
  return {
    ...r.meta,
    id: r.meta.id || r.id,
    ...(storedFileId ? { storedFileId } : {}),
    ...(sha256 ? { sha256 } : {}),
    ...(rawSort !== undefined && Number.isFinite(rawSort) ? { sortOrder: rawSort } : {}),
    version: Number.isFinite(version) && version > 0 ? version : 1,
    sheets: Array.isArray(r.lite_sheets) ? r.lite_sheets : [],
    hasRawBinary: Boolean(r.has_raw),
    isDeferredPayload: true
  };
}

function parseSqlTimestampServer(val?: any): Date | null {
  if (!val) return null;
  const s = String(val).trim();
  if (!s) return null;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s) ? s.replace(' ', 'T') : s;
  const d = new Date(normalized);
  return isNaN(d.getTime()) ? null : d;
}

async function pgUpsert(table: string, id: string, data: any, clearDeletion: boolean = false): Promise<boolean> {
  if (!pgPool) return true;
  const normalizedData = table === 'tasks' ? normalizeTaskAssigneesServer(data) : data;
  const payloadJson = JSON.stringify(normalizedData);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (!clearDeletion && table !== 'settings' && table !== 'app_data') {
        const delCheck = await pgPool.query('SELECT 1 FROM deleted_ids WHERE id = $1 LIMIT 1', [id]);
        if (delCheck.rows && delCheck.rows.length > 0) {
          return true;
        }
      }
      if (table === 'document_folders') {
        const parentFolderId = normalizedData && normalizedData.parentFolderId ? String(normalizedData.parentFolderId) : null;
        await pgPool.query(
          `INSERT INTO document_folders (id, data, parent_folder_id, updated_at) 
           VALUES ($1, $2, $3, CURRENT_TIMESTAMP) 
           ON CONFLICT (id) 
           DO UPDATE SET data = EXCLUDED.data, parent_folder_id = EXCLUDED.parent_folder_id, updated_at = CURRENT_TIMESTAMP`,
          [id, payloadJson, parentFolderId]
        );
      } else if (table === 'tasks') {
        const startedAtDate = parseSqlTimestampServer(normalizedData?.startedAt);
        const closedAtDate = normalizedData?.status === 'completada' ? parseSqlTimestampServer(normalizedData?.completedAt) : null;
        const dueDateStr = normalizedData?.dueDate ? String(normalizedData.dueDate).trim() : null;
        const requirePhotoVal = Boolean(normalizedData?.requirePhoto);
        const reviewStatusVal = normalizedData?.reviewStatus ? String(normalizedData.reviewStatus) : null;
        const reviewedByIdVal = normalizedData?.reviewedById ? String(normalizedData.reviewedById) : null;
        const reviewedByNameVal = normalizedData?.reviewedByName ? String(normalizedData.reviewedByName) : null;
        const reviewedAtDate = parseSqlTimestampServer(normalizedData?.reviewedAt);
        const reviewCommentVal = normalizedData?.reviewComment ? String(normalizedData.reviewComment) : null;
        await pgPool.query(
          `INSERT INTO tasks (id, data, status, assigned_to_ids, assigned_to_names, started_at, closed_at, due_date, require_photo, review_status, reviewed_by_id, reviewed_by_name, reviewed_at, review_comment, updated_at)
           VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8, $9, $10, $11, $12, $13, $14, CURRENT_TIMESTAMP)
           ON CONFLICT (id)
           DO UPDATE SET data = EXCLUDED.data, status = EXCLUDED.status, assigned_to_ids = EXCLUDED.assigned_to_ids, assigned_to_names = EXCLUDED.assigned_to_names, started_at = COALESCE(EXCLUDED.started_at, tasks.started_at), closed_at = EXCLUDED.closed_at, due_date = EXCLUDED.due_date, require_photo = EXCLUDED.require_photo, review_status = EXCLUDED.review_status, reviewed_by_id = EXCLUDED.reviewed_by_id, reviewed_by_name = EXCLUDED.reviewed_by_name, reviewed_at = EXCLUDED.reviewed_at, review_comment = EXCLUDED.review_comment, updated_at = CURRENT_TIMESTAMP`,
          [
            id,
            payloadJson,
            normalizedData?.status ? String(normalizedData.status) : 'pendiente',
            JSON.stringify(normalizedData.assignedToIds || []),
            JSON.stringify(normalizedData.assignedToNames || []),
            startedAtDate,
            closedAtDate,
            dueDateStr,
            requirePhotoVal,
            reviewStatusVal,
            reviewedByIdVal,
            reviewedByNameVal,
            reviewedAtDate,
            reviewCommentVal
          ]
        );
      } else if (table === 'users') {
        await pgPool.query(
          `INSERT INTO users (id, data, email, role, notificaciones_activas, updated_at)
           VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)
           ON CONFLICT (id)
           DO UPDATE SET data = EXCLUDED.data, email = EXCLUDED.email, role = EXCLUDED.role, notificaciones_activas = EXCLUDED.notificaciones_activas, updated_at = CURRENT_TIMESTAMP`,
          [
            id,
            payloadJson,
            normalizedData?.email ? String(normalizedData.email).toLowerCase().trim() : null,
            normalizedData?.role ? String(normalizedData.role) : 'técnico',
            normalizedData?.notificaciones_activas !== false
          ]
        );
      } else {
        await pgPool.query(
          `INSERT INTO ${table} (id, data, updated_at) 
           VALUES ($1, $2, CURRENT_TIMESTAMP) 
           ON CONFLICT (id) 
           DO UPDATE SET data = EXCLUDED.data, updated_at = CURRENT_TIMESTAMP`,
          [id, payloadJson]
        );
      }
      if (clearDeletion) {
        await pgPool.query(`DELETE FROM deleted_ids WHERE id = $1`, [id]);
        if (memoryCache && Array.isArray(memoryCache.deletedIds)) {
          memoryCache.deletedIds = memoryCache.deletedIds.filter((dId: string) => dId !== id);
        }
      }
      return true;
    } catch (err) {
      if (attempt === 0) {
        await new Promise(resolve => setTimeout(resolve, 120));
        continue;
      }
      console.error(`[PostgreSQL] Upsert error on ${table}/${id}:`, (err as any)?.message || err);
      return false;
    }
  }
  return false;
}

async function pgDelete(
  table: string,
  id: string
): Promise<{ ok: boolean; deleted: boolean; status: number; error?: string }> {
  const ALLOWED_TABLES = new Set([
    'rounds',
    'incidents',
    'requests',
    'tasks',
    'schedules',
    'shift_swaps',
    'bitacora_tecnica',
    'meters',
    'meter_readings_log',
    'uploaded_documents',
    'document_folders',
    'users',
    'settings',
    'app_data'
  ]);
  if (!ALLOWED_TABLES.has(table)) {
    return { ok: false, deleted: false, status: 400, error: 'Tabla no permitida' };
  }
  if (!pgPool) {
    return { ok: true, deleted: true, status: 200 };
  }
  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');
    let relatedStoredFileIds: string[] = [];
    if (table === 'rounds') {
      const rpQ = await client.query(`SELECT stored_file_id FROM round_photos WHERE round_id = $1 AND stored_file_id IS NOT NULL`, [id]);
      relatedStoredFileIds = (rpQ.rows || []).map((r: any) => String(r.stored_file_id)).filter(Boolean);
      await client.query(`DELETE FROM round_checkpoints WHERE round_id = $1`, [id]);
      await client.query(`DELETE FROM round_photos WHERE round_id = $1`, [id]);
    } else if (table === 'uploaded_documents') {
      const docQ = await client.query(`SELECT stored_file_id FROM uploaded_documents WHERE id = $1`, [id]);
      const sfId = docQ.rows?.[0]?.stored_file_id ? String(docQ.rows[0].stored_file_id) : '';
      if (sfId) relatedStoredFileIds.push(sfId);
      relatedStoredFileIds.push(`sf-${id}`, `sf-master-${id}`);
    } else if (table === 'bitacora_tecnica') {
      const bitQ = await client.query(`SELECT data FROM bitacora_tecnica WHERE id = $1`, [id]);
      const bData = bitQ.rows?.[0]?.data;
      if (bData && typeof bData === 'object') {
        const urls = [
          ...(Array.isArray(bData.photos) ? bData.photos : []),
          ...(bData.photoUrl ? [bData.photoUrl] : [])
        ];
        for (const u of urls) {
          if (typeof u !== 'string') continue;
          const m = u.match(/\/api\/(?:files|archivos)\/([^/?#]+)/);
          if (m && m[1]) relatedStoredFileIds.push(decodeURIComponent(m[1]));
        }
      }
    }

    const delRes = await client.query(`DELETE FROM ${table} WHERE id = $1 RETURNING id`, [id]);
    const deletedCount = delRes.rowCount ?? (delRes.rows?.length || 0);

    if (deletedCount > 0) {
      if (relatedStoredFileIds.length > 0) {
        const uniqueSfIds = Array.from(new Set(relatedStoredFileIds));
        await client.query(`DELETE FROM stored_files WHERE id = ANY($1::text[])`, [uniqueSfIds]).catch(() => {});
        for (const sfId of uniqueSfIds) {
          memoryStoredFiles.delete(sfId);
          clearFilePreviewCaches(sfId);
        }
      }
      if (table === 'uploaded_documents') {
        clearFilePreviewCaches(id);
      }
      await client.query(
        `INSERT INTO deleted_ids (id, deleted_at) VALUES ($1, CURRENT_TIMESTAMP) ON CONFLICT (id) DO NOTHING`,
        [id]
      );
    }

    await client.query('COMMIT');
    if (deletedCount === 0) {
      return { ok: false, deleted: false, status: 404, error: 'Registro no encontrado en PostgreSQL' };
    }
    return { ok: true, deleted: true, status: 200 };
  } catch (err: any) {
    try { await client.query('ROLLBACK'); } catch {}
    console.error(`[PostgreSQL] Error eliminando ${table}/${id}:`, err?.message || err);
    return { ok: false, deleted: false, status: 500, error: err?.message || 'Error eliminando en PostgreSQL' };
  } finally {
    client.release();
  }
}

async function pgGet(table: string, id: string) {
  if (!pgPool) return null;
  try {
    const res = await pgPool.query(`SELECT data FROM ${table} WHERE id = $1`, [id]);
    return res.rows[0]?.data || null;
  } catch (err) {
    return null;
  }
}

async function pgGetAll(table: string) {
  if (!pgPool) return null;
  try {
    const res = await pgPool.query(`SELECT data FROM ${table}`);
    return res.rows.map(r => r.data);
  } catch (err) {
    console.warn(`[PostgreSQL] GetAll error on ${table}:`, err);
    return null;
  }
}

async function persistMemoryToPostgres(incoming: any) {
  if (!pgPool || !incoming || typeof incoming !== 'object') return;
  try {
    const deletedSet = await getAuthoritativeDeletedIdsSet();
    const mappings: Array<{ key: string; table: string }> = [
      { key: 'rounds', table: 'rounds' },
      { key: 'incidents', table: 'incidents' },
      { key: 'requests', table: 'requests' },
      { key: 'tasks', table: 'tasks' },
      { key: 'schedules', table: 'schedules' },
      { key: 'shiftSwaps', table: 'shift_swaps' },
      { key: 'bitacora', table: 'bitacora_tecnica' },
      { key: 'meters', table: 'meters' },
      { key: 'meterReadingsLog', table: 'meter_readings_log' },
      { key: 'uploadedDocuments', table: 'uploaded_documents' },
      { key: 'documentFolders', table: 'document_folders' },
      { key: 'users', table: 'users' }
    ];

    for (const m of mappings) {
      if (Array.isArray(incoming[m.key])) {
        for (const item of incoming[m.key]) {
          if (!item || !item.id || deletedSet.has(item.id)) continue;
          if (m.key === 'meters') {
            const normCode = item.code ? String(item.code).trim().toUpperCase() : '';
            if ((item.code && deletedSet.has(item.code)) || (normCode && deletedSet.has(normCode))) continue;
          }
          if (m.key === 'meterReadingsLog' && item.meterId && deletedSet.has(item.meterId)) continue;
          await pgUpsert(m.table, item.id, item, false);
        }
      }
    }

    if (incoming.settings) {
      await pgUpsert('settings', 'app_settings', incoming.settings, false);
    }
    if (Array.isArray(incoming.roundTemplate)) {
      await pgUpsert('app_data', 'round_template', { items: incoming.roundTemplate }, false);
    }
  } catch (err) {
    console.warn('[PostgreSQL] Async persist error:', err);
  }
}

function getLocalDateStringServer(): string {
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit' });
    return formatter.format(new Date());
  } catch (e) {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
}

function getCachedData() {
  if (!memoryCache) {
    try {
      if (fs.existsSync(DATA_FILE)) {
        const raw = fs.readFileSync(DATA_FILE, 'utf-8');
        memoryCache = JSON.parse(raw);
      }
    } catch (e) {
      console.error("Error reading initial data.json:", e);
    }
    if (!memoryCache) {
      memoryCache = createEmptyMemoryStore();
    }

    if (!Array.isArray(memoryCache.roundTemplate) || memoryCache.roundTemplate.length === 0) {
      if (!pgPool && cachedHistoricalRounds && cachedHistoricalRounds[0] && cachedHistoricalRounds[0].checkpoints) {
        memoryCache.roundTemplate = cachedHistoricalRounds[0].checkpoints.map(sanitizeCheckpointTemplateServer);
      } else if (!Array.isArray(memoryCache.roundTemplate)) {
        memoryCache.roundTemplate = [];
      }
    } else {
      memoryCache.roundTemplate = memoryCache.roundTemplate.map(sanitizeCheckpointTemplateServer);
    }

    if (!memoryCache.pmsData) {
      memoryCache.pmsData = createEmptyMemoryStore().pmsData;
    }

    // Guarantee array keys exist even if older data.json omitted them
    if (!Array.isArray(memoryCache.rounds)) memoryCache.rounds = [];
    if (!Array.isArray(memoryCache.incidents)) memoryCache.incidents = [];
    if (!Array.isArray(memoryCache.requests)) memoryCache.requests = [];
    if (!Array.isArray(memoryCache.tasks)) memoryCache.tasks = [];
    if (!Array.isArray(memoryCache.uploadedDocuments)) memoryCache.uploadedDocuments = [];
    if (!Array.isArray(memoryCache.documentFolders)) memoryCache.documentFolders = [];
    if (!Array.isArray(memoryCache.bitacora)) memoryCache.bitacora = [];
    if (!Array.isArray(memoryCache.meters)) memoryCache.meters = [];
    if (!Array.isArray(memoryCache.meterReadingsLog)) memoryCache.meterReadingsLog = [];
    if (!Array.isArray(memoryCache.users)) memoryCache.users = [];
    if (!Array.isArray(memoryCache.pushSubscriptions)) memoryCache.pushSubscriptions = [];
    if (!Array.isArray(memoryCache.schedules)) memoryCache.schedules = [];
    if (!Array.isArray(memoryCache.shiftSwaps)) memoryCache.shiftSwaps = [];
    if (!Array.isArray(memoryCache.deletedIds)) memoryCache.deletedIds = [];

    const fakeIds = new Set(['usr-1789230683227', 'usr-1789230683228', 'usr-1789230683229', 'usr-admin-master']);
    memoryCache.users = memoryCache.users.filter((u: any) => u && u.id && !fakeIds.has(u.id));

    // Filter out ALL deleted elements across ALL collections
    const deletedIdsSet = new Set(memoryCache.deletedIds);
    if (deletedIdsSet.size > 0) {
      const arrayKeys = [
        'rounds',
        'incidents',
        'requests',
        'tasks',
        'users',
        'schedules',
        'shiftSwaps',
        'bitacora',
        'meters',
        'meterReadingsLog',
        'uploadedDocuments',
        'documentFolders'
      ];
      for (const key of arrayKeys) {
        if (Array.isArray(memoryCache[key])) {
          memoryCache[key] = memoryCache[key].filter((item: any) => {
            if (!item || !item.id || deletedIdsSet.has(item.id)) return false;
            if (key === 'meters') {
              const normCode = item.code ? String(item.code).trim().toUpperCase() : '';
              if ((item.code && deletedIdsSet.has(item.code)) || (normCode && deletedIdsSet.has(normCode))) return false;
            }
            if (key === 'meterReadingsLog' && item.meterId && deletedIdsSet.has(item.meterId)) return false;
            return true;
          });
        }
      }
    }

    syncRoundAnomaliesToIncidents(memoryCache);
    scheduleSaveToDisk();
  }
  return memoryCache;
}

function getServerLocalDateTimeString(d: Date = new Date()): string {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hours = String(d.getHours()).padStart(2, '0');
  const minutes = String(d.getMinutes()).padStart(2, '0');
  return `${year}-${month}-${day} ${hours}:${minutes}`;
}

const STATUS_PRIORITY: Record<string, number> = {
  'solucionado': 3,
  'resuelto': 3,
  'en_atencion': 2,
  'en_proceso': 2,
  'pendiente': 1
};

function getMoreAdvancedStatus(s1?: string, s2?: string): string {
  const p1 = STATUS_PRIORITY[s1 || 'pendiente'] || 1;
  const p2 = STATUS_PRIORITY[s2 || 'pendiente'] || 1;
  return p1 >= p2 ? (s1 || 'pendiente') : (s2 || 'pendiente');
}

const CANONICAL_INCIDENT_MAP: Record<string, string> = {
  'inc-1789643372377-carlos-m': 'inc-1789647000266-k0ogc',
  'inc-1789556089784-juan-m': 'inc-1789558924973-m8oie',
  'inc-anom-rnd-1789643372377-Alarma_en:_Combustible': 'inc-1789647000266-k0ogc',
  'inc-anom-rnd-1789614646673-Alarma_en:_Combustible': 'inc-1789617826284-mxa5x',
  'inc-anom-rnd-1789556089784-Alarma_en:_Combustible': 'inc-1789558924973-m8oie',
  'inc-anom-rnd-1789521648195-Alarma_en:_Combustible': 'inc-1789525663358-c3mmn',
  'inc-anom-rnd-1789470736664-Alarma_en:_Combustible': 'inc-1789474138830-6b0c6',
  'inc-anom-rnd-1789987951724-Alarma_en:_Cava_De_Congelación': 'inc-1789990278160-gj2mc'
};

function isCheckpointFieldCompleteServer(f: any, isGlobalOff: boolean = false, chkVal?: any, chkStatus?: any): boolean {
  if (!f) return false;
  const isFieldOff = isGlobalOff || f.statusValue === 'Apagado' || f.ampState === 'Apagado' || f.value === 0;
  if (isFieldOff) return true;

  const effStatus = (f.statusValue !== undefined && f.statusValue !== null && String(f.statusValue).trim() !== '') ? f.statusValue : chkStatus;
  const effVal = (f.value !== undefined && f.value !== null && String(f.value).trim() !== '') ? f.value : chkVal;

  if (effStatus !== undefined && effStatus !== null && String(effStatus).trim() !== '') return true;
  if (effVal !== undefined && effVal !== null && String(effVal).trim() !== '') {
    const num = typeof effVal === 'number' ? effVal : parseFloat(String(effVal).replace(',', '.'));
    return !isNaN(num);
  }
  return false;
}

function isValidPhotoUrlServer(u: any): boolean {
  return (
    typeof u === 'string' &&
    u.trim().length > 10 &&
    !u.includes('cached_in_db') &&
    (u.startsWith('data:image/') || u.startsWith('http://') || u.startsWith('https://') || u.startsWith('/api/files/'))
  );
}

function normalizePhotoIdentityServer(u: string): string {
  const trimmed = u.trim();
  const m = /^\/api\/files\/([^/?#]+)\/(?:view|content)(?:[?#].*)?$/.exec(trimmed);
  if (m && m[1]) return `sf:${m[1]}`;
  return trimmed;
}

function computePhotoContentKeyServer(u: string): string {
  const norm = normalizePhotoIdentityServer(u);
  if (norm.startsWith('sf:')) return norm;
  if (u.startsWith('data:image/')) {
    const parsed = dataUriToBufferServer(u, 'image/jpeg');
    if (parsed) {
      return `sha:${crypto.createHash('sha256').update(parsed.buffer).digest('hex')}`;
    }
  }
  return `url:${crypto.createHash('sha256').update(norm).digest('hex')}`;
}

function mergeUniquePhotosServer(...sources: Array<string[] | string | undefined | null>): string[] {
  const result: string[] = [];
  const seenIdentity = new Set<string>();
  const seenContent = new Set<string>();
  const addItem = (raw: string) => {
    const trimmed = raw.trim();
    const norm = normalizePhotoIdentityServer(trimmed);
    const contentKey = computePhotoContentKeyServer(trimmed);
    if (seenIdentity.has(norm) || seenContent.has(contentKey)) return;
    seenIdentity.add(norm);
    seenContent.add(contentKey);
    result.push(trimmed);
  };
  for (const src of sources) {
    if (Array.isArray(src)) {
      for (const item of src) {
        if (isValidPhotoUrlServer(item)) addItem(item);
      }
    } else if (isValidPhotoUrlServer(src)) {
      addItem(src as string);
    }
  }
  return result;
}

function mergePhotosWithClientIdsServer(
  sources: Array<{ urls?: Array<string | undefined | null>; singleUrl?: string | null; clientIds?: Record<string, string> | null }>,
  removedSet?: Set<string>
): { photos: string[]; photoClientIds?: Record<string, string> } {
  const orderedKeys: string[] = [];
  const chosenUrlByKey = new Map<string, string>();
  const cidByKey = new Map<string, string>();
  const keyByCid = new Map<string, string>();
  const keyByIdentity = new Map<string, string>();
  const keyByContent = new Map<string, string>();

  const isStoredUrl = (u: string) => u.startsWith('/api/files/') || u.startsWith('http://') || u.startsWith('https://');

  for (const src of sources) {
    if (!src) continue;
    const cids = (src.clientIds && typeof src.clientIds === 'object') ? src.clientIds : {};
    const list: string[] = [];
    if (Array.isArray(src.urls)) {
      for (const u of src.urls) {
        if (isValidPhotoUrlServer(u)) list.push(u.trim());
      }
    }
    if (isValidPhotoUrlServer(src.singleUrl)) {
      list.push((src.singleUrl as string).trim());
    }
    for (const trimmed of list) {
      const identity = normalizePhotoIdentityServer(trimmed);
      const cid = cids[trimmed] || cids[identity] || undefined;
      const contentKey = computePhotoContentKeyServer(trimmed);
      if (removedSet && (removedSet.has(trimmed) || removedSet.has(identity) || removedSet.has(contentKey) || (cid && removedSet.has(cid)))) {
        continue;
      }

      let matchedKey =
        (cid && keyByCid.get(cid)) ||
        keyByIdentity.get(identity) ||
        keyByContent.get(contentKey);

      if (!matchedKey) {
        matchedKey = cid ? `cid:${cid}` : (identity || contentKey);
        orderedKeys.push(matchedKey);
        chosenUrlByKey.set(matchedKey, trimmed);
      } else {
        const prevUrl = chosenUrlByKey.get(matchedKey) || '';
        if (isStoredUrl(trimmed) && !isStoredUrl(prevUrl)) {
          chosenUrlByKey.set(matchedKey, trimmed);
        }
      }

      if (cid) {
        cidByKey.set(matchedKey, cid);
        keyByCid.set(cid, matchedKey);
      }
      keyByIdentity.set(identity, matchedKey);
      keyByContent.set(contentKey, matchedKey);
    }
  }

  const photos: string[] = [];
  const nextClientIds: Record<string, string> = {};
  for (const k of orderedKeys) {
    const u = chosenUrlByKey.get(k);
    if (!u) continue;
    photos.push(u);
    const cid = cidByKey.get(k);
    if (cid) nextClientIds[u] = cid;
  }

  return {
    photos,
    photoClientIds: Object.keys(nextClientIds).length > 0 ? nextClientIds : undefined
  };
}

function checkpointHasValidPhotoServer(chk: any): boolean {
  if (!chk) return false;
  if (isValidPhotoUrlServer(chk.photoUrl)) return true;
  if (Array.isArray(chk.photos) && chk.photos.some(isValidPhotoUrlServer)) return true;
  if (Array.isArray(chk.measurementFields)) {
    for (const f of chk.measurementFields) {
      if (isValidPhotoUrlServer(f?.photoUrl)) return true;
      if (Array.isArray(f?.photos) && f.photos.some(isValidPhotoUrlServer)) return true;
    }
  }
  return false;
}

function isRoundCheckpointCompleteServer(chk: any): boolean {
  if (!chk) return false;
  if (chk.photoRequired === true && !checkpointHasValidPhotoServer(chk)) {
    return false;
  }

  const isGlobalOff = chk.statusValue === 'Apagado' || chk.ampState === 'Apagado';
  if (isGlobalOff) return true;

  const directVal = chk.currentValue !== undefined && chk.currentValue !== null && String(chk.currentValue).trim() !== '';
  const statusVal = chk.statusValue !== undefined && chk.statusValue !== null && String(chk.statusValue).trim() !== '';

  // Multi-field checkpoint (e.g. Sistema De Agua Caliente, Bombas, etc.)
  if (chk.measurementFields && Array.isArray(chk.measurementFields) && chk.measurementFields.length > 0) {
    if (chk.measurementFields.length <= 1 && (directVal || statusVal)) return true;
    return chk.measurementFields.every((f: any) => isCheckpointFieldCompleteServer(f, isGlobalOff, chk.currentValue, chk.statusValue));
  }

  // Single numeric checkpoint
  if (chk.type === 'numeric') {
    if (statusVal) return true;
    if (directVal) {
      const num = typeof chk.currentValue === 'number' ? chk.currentValue : parseFloat(String(chk.currentValue).replace(',', '.'));
      return !isNaN(num);
    }
    return false;
  }

  // Options / ok_nok / Generic fallback
  return directVal || statusVal;
}

function isRoundFullyCompletedServer(round: any): boolean {
  if (!round || !Array.isArray(round.checkpoints) || round.checkpoints.length === 0) return false;
  return round.checkpoints.every((chk: any) => isRoundCheckpointCompleteServer(chk));
}

function syncRoundAnomaliesToIncidents(data: any) {
  if (!data || typeof data !== 'object') return;
  if (!Array.isArray(data.rounds)) data.rounds = [];
  if (!Array.isArray(data.incidents)) data.incidents = [];
  if (!Array.isArray(data.deletedIds)) data.deletedIds = [];

  const deletedSet = new Set<string>(data.deletedIds);
  const cleanIncidents: any[] = [];

  // 1. Collect non-deleted incidents with strict ID deduplication & canonical resolution
  for (const rawInc of data.incidents) {
    if (!rawInc || !rawInc.id) continue;
    const resolvedId = CANONICAL_INCIDENT_MAP[rawInc.id] || rawInc.id;
    if (deletedSet.has(resolvedId) || deletedSet.has(rawInc.id)) continue;
    
    const inc = { ...rawInc, id: resolvedId };
    const existingIndex = cleanIncidents.findIndex(item => item.id === inc.id);

    if (existingIndex >= 0) {
      const existing = cleanIncidents[existingIndex];
      const newStatus = getMoreAdvancedStatus(existing.status, inc.status);

      cleanIncidents[existingIndex] = {
        ...existing,
        ...inc,
        id: existing.id,
        status: newStatus,
        resolvedBy: existing.resolvedBy || inc.resolvedBy,
        resolvedAt: existing.resolvedAt || inc.resolvedAt,
        resolutionNotes: existing.resolutionNotes || inc.resolutionNotes
      };
    } else {
      cleanIncidents.push({ ...inc });
    }
  }

  // 2. Extract round anomalies ONLY if never deleted
  for (const round of data.rounds) {
    if (round && Array.isArray(round.anomalies)) {
      for (const anom of round.anomalies) {
        if (!anom || !anom.title) continue;
        let anomId = anom.id || `inc-anom-${round.id}-${anom.title.replace(/\s+/g, '_')}`;
        if (CANONICAL_INCIDENT_MAP[anomId]) {
          anomId = CANONICAL_INCIDENT_MAP[anomId];
        }
        if (anom.id && CANONICAL_INCIDENT_MAP[anom.id]) {
          anom.id = CANONICAL_INCIDENT_MAP[anom.id];
        }

        // If deleted by user, NEVER resurrect
        if (deletedSet.has(anomId) || (anom.id && deletedSet.has(anom.id))) {
          continue;
        }

        const matchIndex = cleanIncidents.findIndex(i => {
          if (anom.id && i.id === anom.id) return true;
          if (i.id === anomId) return true;
          if (i.area === anom.area && i.registeredBy === (anom.registeredBy || round.technicianName)) {
            const timeA = (i.timestamp || '').slice(0, 10);
            const timeB = (anom.timestamp || round.date || '').slice(0, 10);
            if (timeA && timeB && timeA === timeB) return true;
          }
          return false;
        });

        if (matchIndex >= 0) {
          const match = cleanIncidents[matchIndex];
          const advStatus = getMoreAdvancedStatus(match.status, anom.status);
          match.status = advStatus;
          anom.id = match.id;
          anom.status = advStatus;
          if (match.resolvedBy) anom.resolvedBy = match.resolvedBy;
          if (match.resolvedAt) anom.resolvedAt = match.resolvedAt;
          if (match.resolutionNotes) anom.resolutionNotes = match.resolutionNotes;
          continue;
        }

        const newInc = {
          id: anomId,
          title: anom.title,
          description: anom.description || `Novedad de ronda en ${anom.area || 'área técnica'}.`,
          area: anom.area || 'General',
          severity: anom.severity || 'alta',
          status: anom.status || 'pendiente',
          registeredBy: anom.registeredBy || round.technicianName || 'Técnico de Turno',
          timestamp: anom.timestamp || (round.date ? `${round.date} ${round.time || '00:00'}` : getServerLocalDateTimeString()),
          photoUrl: anom.photoUrl,
          equipmentId: anom.equipmentId,
          equipmentTag: anom.equipmentTag,
          resolvedBy: anom.resolvedBy,
          resolvedAt: anom.resolvedAt,
          resolutionNotes: anom.resolutionNotes
        };
        cleanIncidents.push(newInc);
      }
    }
  }

  data.incidents = cleanIncidents;
}

function performServerStateAudit(data: any): { isConsistent: boolean; totalCorrections: number; report: any } {
  if (!data || typeof data !== 'object') {
    return { isConsistent: true, totalCorrections: 0, report: {} };
  }

  const corrections: any[] = [];
  const deletedSet = new Set<string>(Array.isArray(data.deletedIds) ? data.deletedIds : []);

  // 1. Audit Tasks
  if (Array.isArray(data.tasks)) {
    const cleanTasks: any[] = [];
    const seenTaskIds = new Set<string>();
    for (const raw of data.tasks) {
      if (!raw || typeof raw !== 'object' || !raw.id || deletedSet.has(raw.id)) continue;
      if (seenTaskIds.has(raw.id)) {
        corrections.push({ entity: 'tasks', id: raw.id, reason: 'Duplicado omitido' });
        continue;
      }
      seenTaskIds.add(raw.id);
      const t = { ...raw };
      const validStatuses = ['pendiente', 'en_progreso', 'completada', 'cancelada'];
      if (!validStatuses.includes(t.status)) {
        const s = String(t.status || '').toLowerCase();
        t.status = (s === 'completado' || s === 'resuelto' || s === 'finalizada') ? 'completada' : (s === 'en_proceso' || s === 'en_curso' ? 'en_progreso' : (s === 'cancelado' ? 'cancelada' : 'pendiente'));
        corrections.push({ entity: 'tasks', id: t.id, field: 'status', correctedTo: t.status });
      }
      if (t.status === 'completada' && !t.completedAt) {
        t.completedAt = t.updatedAt || t.createdAt || getServerLocalDateTimeString();
        corrections.push({ entity: 'tasks', id: t.id, field: 'completedAt', correctedTo: t.completedAt });
      }
      cleanTasks.push(t);
    }
    data.tasks = cleanTasks;
  }

  // 2. Incidents & Rounds Anomalies
  syncRoundAnomaliesToIncidents(data);

  // 3. Audit Requests
  if (Array.isArray(data.requests)) {
    const cleanReqs: any[] = [];
    const seenReqIds = new Set<string>();
    for (const raw of data.requests) {
      if (!raw || typeof raw !== 'object' || !raw.id || deletedSet.has(raw.id)) continue;
      if (seenReqIds.has(raw.id)) continue;
      seenReqIds.add(raw.id);
      const req = { ...raw };
      const validReqStatuses = ['pendiente', 'en_proceso', 'resuelto', 'cancelado'];
      if (!validReqStatuses.includes(req.status)) {
        const s = String(req.status || '').toLowerCase();
        req.status = (s === 'completado' || s === 'solucionado' || s === 'resuelto') ? 'resuelto' : (s === 'en_atencion' || s === 'en_curso' ? 'en_proceso' : 'pendiente');
      }
      if (req.status === 'resuelto' && !req.resolvedAt) {
        req.resolvedAt = req.createdAt || getServerLocalDateTimeString();
      } else if (req.status !== 'resuelto') {
        delete req.resolvedAt;
      }
      cleanReqs.push(req);
    }
    data.requests = cleanReqs;
  }

  // 4. Audit Rounds
  if (Array.isArray(data.rounds)) {
    const cleanRounds: any[] = [];
    const seenRndIds = new Set<string>();
    for (const raw of data.rounds) {
      if (!raw || typeof raw !== 'object' || !raw.id) continue;
      if (deletedSet.has(raw.id)) continue;
      if (seenRndIds.has(raw.id)) continue;
      seenRndIds.add(raw.id);
      const rnd = { ...raw };
      if (Array.isArray(rnd.anomalies) && rnd.anomaliesCount !== rnd.anomalies.length) {
        rnd.anomaliesCount = rnd.anomalies.length;
      }
      cleanRounds.push(rnd);
    }
    data.rounds = cleanRounds;
  }

  return {
    isConsistent: corrections.length === 0,
    totalCorrections: corrections.length,
    report: {
      auditedAt: new Date().toISOString(),
      tasksCount: (data.tasks || []).length,
      incidentsCount: (data.incidents || []).length,
      requestsCount: (data.requests || []).length,
      roundsCount: (data.rounds || []).length,
      corrections
    }
  };
}

function scheduleSaveToDisk() {
  if (pendingDiskWriteTimer) clearTimeout(pendingDiskWriteTimer);
  pendingDiskWriteTimer = setTimeout(async () => {
    if (isWritingToDisk) {
      scheduleSaveToDisk();
      return;
    }
    isWritingToDisk = true;
    try {
      if (memoryCache) {
        const jsonStr = JSON.stringify(memoryCache);
        await fs.promises.writeFile(DATA_FILE, jsonStr, 'utf-8');
      }
    } catch (e) {
      console.error("Error writing data.json asynchronously:", e);
    } finally {
      isWritingToDisk = false;
    }
  }, 1500);
}

function mergeAppData(incoming: any) {
  const current = getCachedData();
  if (!incoming || typeof incoming !== 'object') return current;

  if (!Array.isArray(current.deletedIds)) {
    current.deletedIds = [];
  }

  // Only server-registered deletions (via explicit DELETE endpoints) are authoritative
  const deletedIdsSet = new Set(current.deletedIds);

  // 1. Incidents (Strict ID-based merge with canonical mapping)
  if (Array.isArray(incoming.incidents)) {
    const combined = [...incoming.incidents, ...(current.incidents || [])];
    const cleanList: any[] = [];

    for (const rawInc of combined) {
      if (!rawInc || !rawInc.id) continue;
      const resolvedId = CANONICAL_INCIDENT_MAP[rawInc.id] || rawInc.id;
      if (deletedIdsSet.has(resolvedId) || deletedIdsSet.has(rawInc.id)) continue;

      const inc = { ...rawInc, id: resolvedId };
      const existingIndex = cleanList.findIndex(item => item.id === inc.id);

      if (existingIndex >= 0) {
        const existing = cleanList[existingIndex];
        const newStatus = getMoreAdvancedStatus(existing.status, inc.status);

        cleanList[existingIndex] = {
          ...existing,
          ...inc,
          id: existing.id,
          status: newStatus,
          resolvedBy: existing.resolvedBy || inc.resolvedBy,
          resolvedAt: existing.resolvedAt || inc.resolvedAt,
          resolutionNotes: existing.resolutionNotes || inc.resolutionNotes
        };
      } else {
        cleanList.push({ ...inc });
      }
    }

    cleanList.sort((a: any, b: any) => {
      const tA = new Date(a.timestamp || 0).getTime() || 0;
      const tB = new Date(b.timestamp || 0).getTime() || 0;
      return tB - tA;
    });
    current.incidents = cleanList;
  }

  // 2. Requests
  if (Array.isArray(incoming.requests)) {
    const existingReqsMap = new Map<string, any>();
    for (const cur of (current.requests || [])) {
      if (!cur || !cur.id || deletedIdsSet.has(cur.id)) continue;
      existingReqsMap.set(cur.id, cur);
    }
    const REQUEST_STATUS_PRIORITY: Record<string, number> = {
      'resuelto': 3,
      'solucionada': 3,
      'atendida': 3,
      'cerrada': 3,
      'en_revision': 2,
      'en_proceso': 2,
      'pendiente': 1
    };
    for (const reqItem of incoming.requests) {
      if (!reqItem || !reqItem.id || deletedIdsSet.has(reqItem.id)) continue;
      const existing = existingReqsMap.get(reqItem.id);
      if (!existing) {
        existingReqsMap.set(reqItem.id, reqItem);
      } else {
        const tExisting = new Date(existing.updatedAt || (existing.createdAt ? existing.createdAt.replace(' ', 'T') : 0)).getTime();
        const tIncoming = new Date(reqItem.updatedAt || (reqItem.createdAt ? reqItem.createdAt.replace(' ', 'T') : 0)).getTime();

        let chosenStatus = reqItem.status;
        if (tIncoming < tExisting) {
          chosenStatus = existing.status;
        } else if (tIncoming === tExisting) {
          const pExisting = REQUEST_STATUS_PRIORITY[existing.status || 'pendiente'] || 1;
          const pIncoming = REQUEST_STATUS_PRIORITY[reqItem.status || 'pendiente'] || 1;
          chosenStatus = pExisting >= pIncoming ? existing.status : reqItem.status;
        }

        const merged = tIncoming >= tExisting ? { ...existing, ...reqItem } : { ...reqItem, ...existing };
        merged.status = chosenStatus;
        if (merged.status === 'resuelto') {
          merged.resolvedAt = merged.resolvedAt || existing.resolvedAt || reqItem.resolvedAt || getServerLocalDateTimeString();
        } else {
          delete merged.resolvedAt;
        }
        if (existing.completedAt || reqItem.completedAt) merged.completedAt = existing.completedAt || reqItem.completedAt;
        if (existing.resolvedBy || reqItem.resolvedBy) merged.resolvedBy = existing.resolvedBy || reqItem.resolvedBy;
        if (existing.solutionNotes || reqItem.solutionNotes) merged.solutionNotes = existing.solutionNotes || reqItem.solutionNotes;
        existingReqsMap.set(reqItem.id, merged);
      }
    }
    const mergedReqs = Array.from(existingReqsMap.values());
    mergedReqs.sort((a: any, b: any) => {
      const tA = new Date((a.createdAt || '').replace(' ', 'T')).getTime() || 0;
      const tB = new Date((b.createdAt || '').replace(' ', 'T')).getTime() || 0;
      return tB - tA;
    });
    current.requests = mergedReqs;
  }

  // 3. Rounds (Non-destructive: union merge + natural-key deduplication so duplicate offline drafts never duplicate)
  if (Array.isArray(incoming.rounds)) {
    const existingRoundsMap = new Map<string, any>();
    for (const cur of (current.rounds || [])) {
      if (!cur || !cur.id) continue;
      if (deletedIdsSet.has(cur.id)) continue;
      existingRoundsMap.set(cur.id, cur);
    }
    for (let rndItem of incoming.rounds) {
      if (!rndItem || !rndItem.id) continue;
      if (deletedIdsSet.has(rndItem.id)) continue;
      const existing = existingRoundsMap.get(rndItem.id);
      if (!existing) {
        existingRoundsMap.set(rndItem.id, rndItem);
      } else {
        const isExplicitReopenIncoming = Boolean(
          rndItem.isReopened === true ||
          (rndItem.status === 'en_progreso' && rndItem.reopenedAt)
        );
        const existingClosedTs = new Date(existing.completedAt || existing.lastUpdated || 0).getTime() || 0;
        const incomingReopenedTs = new Date(rndItem.reopenedAt || rndItem.lastUpdated || 0).getTime() || 0;
        const isExistingCompleted =
          existing.status !== 'en_progreso' &&
          !existing.isReopened &&
          (existing.status === 'completada' || Boolean(existing.completedAt && existing.technicianSignature));
        const isIncomingCompleted =
          !isExplicitReopenIncoming &&
          rndItem.status !== 'en_progreso' &&
          (rndItem.status === 'completada' || Boolean(rndItem.completedAt && rndItem.technicianSignature));

        const mergeRoundCheckpointsHelper = (primaryChks: any[], secondaryChks: any[]) => {
          const priList = Array.isArray(primaryChks) ? primaryChks : [];
          const secList = Array.isArray(secondaryChks) ? secondaryChks : [];
          const usedSecIndices = new Set<number>();

          const mergedPrimary = priList.map((pc: any) => {
            const matchIdx = findMatchingCheckpointIndexServer(secList, pc, usedSecIndices);
            if (matchIdx >= 0) usedSecIndices.add(matchIdx);
            const sc = matchIdx >= 0 ? secList[matchIdx] : null;
            if (!sc) return pc;
            const mergedChkP = mergePhotosWithClientIdsServer([
              { urls: sc.photos, singleUrl: sc.photoUrl, clientIds: sc.photoClientIds },
              { urls: pc.photos, singleUrl: pc.photoUrl, clientIds: pc.photoClientIds }
            ]);
            const photoUrl = mergedChkP.photos[mergedChkP.photos.length - 1] || pc.photoUrl || sc.photoUrl;
            const usedFieldIndices = new Set<number>();
            const secFields = Array.isArray(sc.measurementFields) ? sc.measurementFields : [];
            const measurementFields = Array.isArray(pc.measurementFields)
              ? pc.measurementFields.map((pf: any, fIdx: number) => {
                  let sfIdx = secFields.findIndex((f: any, idx: number) => !usedFieldIndices.has(idx) && f && pf?.id && f.id === pf.id);
                  if (sfIdx < 0) {
                    sfIdx = secFields.findIndex((f: any, idx: number) => !usedFieldIndices.has(idx) && f && pf?.name && f.name === pf.name);
                  }
                  if (sfIdx < 0 && secFields[fIdx] && !usedFieldIndices.has(fIdx)) {
                    sfIdx = fIdx;
                  }
                  if (sfIdx >= 0) usedFieldIndices.add(sfIdx);
                  const sf = sfIdx >= 0 ? secFields[sfIdx] : null;
                  if (!sf) return pf;
                  const hasPfVal = pf.value !== undefined && pf.value !== null && String(pf.value).trim() !== '';
                  const hasSfVal = sf.value !== undefined && sf.value !== null && String(sf.value).trim() !== '';
                  const fPhotos = mergePhotosWithClientIdsServer([
                    { urls: sf.photos, singleUrl: sf.photoUrl, clientIds: sf.photoClientIds },
                    { urls: pf.photos, singleUrl: pf.photoUrl, clientIds: pf.photoClientIds }
                  ]);
                  return {
                    ...pf,
                    value: hasPfVal ? pf.value : (hasSfVal ? sf.value : pf.value),
                    photos: fPhotos.photos.length > 0 ? fPhotos.photos : pf.photos,
                    photoUrl: fPhotos.photos[fPhotos.photos.length - 1] || pf.photoUrl || sf.photoUrl,
                    ...(fPhotos.photoClientIds ? { photoClientIds: fPhotos.photoClientIds } : {})
                  };
                })
              : sc.measurementFields;
            return {
              ...pc,
              currentValue: pc.currentValue !== undefined && pc.currentValue !== '' ? pc.currentValue : sc.currentValue,
              photos: mergedChkP.photos.length > 0 ? mergedChkP.photos : pc.photos,
              photoUrl,
              ...(mergedChkP.photoClientIds ? { photoClientIds: mergedChkP.photoClientIds } : {}),
              photoRequired: pc.photoRequired ?? sc.photoRequired,
              measurementFields
            };
          });

          const unmatchedSecondary = secList.filter((sc: any, idx: number) => sc && !usedSecIndices.has(idx));
          return unmatchedSecondary.length > 0 ? [...mergedPrimary, ...unmatchedSecondary] : mergedPrimary;
        };

        if (isExplicitReopenIncoming && (!isExistingCompleted || incomingReopenedTs >= existingClosedTs)) {
          const mergedCheckpoints = mergeRoundCheckpointsHelper(rndItem.checkpoints || [], existing.checkpoints || []);
          const mergedRoot = mergePhotosWithClientIdsServer([
            { urls: existing.photos, clientIds: existing.photoClientIds },
            { urls: rndItem.photos, clientIds: rndItem.photoClientIds }
          ]);
          const reopenedMerged: any = {
            ...existing,
            ...rndItem,
            status: 'en_progreso',
            isReopened: true,
            reopenedAt: rndItem.reopenedAt || new Date().toISOString(),
            photos: mergedRoot.photos.length > 0 ? mergedRoot.photos : undefined,
            ...(mergedRoot.photoClientIds ? { photoClientIds: mergedRoot.photoClientIds } : {}),
            checkpoints: mergedCheckpoints
          };
          delete reopenedMerged.completedAt;
          delete reopenedMerged.technicianSignature;
          existingRoundsMap.set(rndItem.id, reopenedMerged);
        } else if (isExistingCompleted && !isIncomingCompleted) {
          // La ronda ya fue cerrada y completada: NINGÚN paquete rezagado en_progreso puede degradarla
          existingRoundsMap.set(rndItem.id, existing);
        } else if (isIncomingCompleted && !isExistingCompleted) {
          existingRoundsMap.set(rndItem.id, {
            ...existing,
            ...rndItem,
            status: 'completada',
            isReopened: false,
            compliancePercentage: 100,
            completedAt: rndItem.completedAt || existing.completedAt || new Date().toISOString(),
            technicianSignature: rndItem.technicianSignature || existing.technicianSignature || rndItem.technicianName
          });
        } else if (isExistingCompleted && isIncomingCompleted) {
          const tExisting = new Date(existing.lastUpdated || existing.completedAt || 0).getTime();
          const tIncoming = new Date(rndItem.lastUpdated || rndItem.completedAt || 0).getTime();
          const primary = tIncoming > tExisting ? rndItem : existing;
          const secondary = primary === existing ? rndItem : existing;
          const mergedCheckpoints = mergeRoundCheckpointsHelper(primary.checkpoints || [], secondary.checkpoints || []);
          const mergedRootPhotos = mergeUniquePhotosServer(secondary.photos, primary.photos);
          const winner = {
            ...secondary,
            ...primary,
            photos: mergedRootPhotos.length > 0 ? mergedRootPhotos : (primary.photos || secondary.photos),
            checkpoints: mergedCheckpoints.length > 0 ? mergedCheckpoints : (primary.checkpoints || secondary.checkpoints)
          };
          existingRoundsMap.set(rndItem.id, {
            ...winner,
            status: 'completada',
            isReopened: false,
            compliancePercentage: 100,
            completedAt: winner.completedAt || existing.completedAt || rndItem.completedAt || new Date().toISOString(),
            technicianSignature: winner.technicianSignature || existing.technicianSignature || rndItem.technicianSignature || winner.technicianName
          });
        } else {
          // Ambas versiones están en progreso o pendientes: fusionar siempre preservando todas las fotos
          const tExisting = new Date(existing.lastUpdated || existing.completedAt || existing.date || 0).getTime();
          const tIncoming = new Date(rndItem.lastUpdated || rndItem.completedAt || rndItem.date || 0).getTime();
          const primary = tIncoming >= tExisting ? rndItem : existing;
          const secondary = primary === rndItem ? existing : rndItem;
          const mergedCheckpoints = mergeRoundCheckpointsHelper(primary.checkpoints || [], secondary.checkpoints || []);
          const mergedRootPhotos = mergeUniquePhotosServer(secondary.photos, primary.photos);
          existingRoundsMap.set(rndItem.id, {
            ...secondary,
            ...primary,
            photos: mergedRootPhotos.length > 0 ? mergedRootPhotos : (primary.photos || secondary.photos),
            checkpoints: mergedCheckpoints.length > 0 ? mergedCheckpoints : (primary.checkpoints || secondary.checkpoints)
          });
        }
      }
    }
    const combined = Array.from(existingRoundsMap.values());
    
    // Non-destructive ID preservation (do not discard valid historical rounds, but respect deletions)
    const deduped: any[] = [];
    const seenIds = new Set<string>();
    for (const r of combined) {
      if (!r || !r.id || seenIds.has(r.id)) continue;
      if (deletedIdsSet.has(r.id)) continue;
      seenIds.add(r.id);
      deduped.push(r);
    }

    deduped.sort((a: any, b: any) => parseBogotaRoundChronoTimeServer(b) - parseBogotaRoundChronoTimeServer(a));
    current.rounds = deduped;
  }

  // 4. Tasks (Non-destructive merge by ID and timestamp)
  if (Array.isArray(incoming.tasks)) {
    const existingTasksMap = new Map<string, any>();
    for (const cur of (current.tasks || [])) {
      if (!cur || !cur.id || deletedIdsSet.has(cur.id)) continue;
      existingTasksMap.set(cur.id, cur);
    }
    const TASK_STATUS_PRIORITY: Record<string, number> = {
      'completada': 3,
      'terminada': 3,
      'en_proceso': 2,
      'en_progreso': 2,
      'pendiente': 1,
      'asignada': 1
    };
    for (const rawTaskItem of incoming.tasks) {
      const tItem = normalizeTaskAssigneesServer(rawTaskItem);
      if (!tItem || !tItem.id || deletedIdsSet.has(tItem.id)) continue;
      const existing = existingTasksMap.get(tItem.id);
      if (!existing) {
        existingTasksMap.set(tItem.id, tItem);
      } else {
        const pExisting = TASK_STATUS_PRIORITY[existing.status || 'pendiente'] || 1;
        const pIncoming = TASK_STATUS_PRIORITY[tItem.status || 'pendiente'] || 1;

        const tExisting = new Date((existing.updatedAt || existing.createdAt || '').replace(' ', 'T') || 0).getTime() || 0;
        const tIncoming = new Date((tItem.updatedAt || tItem.createdAt || '').replace(' ', 'T') || 0).getTime() || 0;
        const isExplicitReopen = Boolean(
          (tItem.reopenedAt || tItem.completedAt === null || (existing.status === 'completada' && tItem.status === 'en_progreso')) &&
          tIncoming >= tExisting
        );
        let chosenStatus = tItem.status || existing.status || 'pendiente';
        if (tIncoming < tExisting) {
          chosenStatus = existing.status;
        } else if (tIncoming === tExisting && !isExplicitReopen) {
          chosenStatus = pExisting >= pIncoming ? existing.status : tItem.status;
        }

        const merged = tIncoming >= tExisting ? { ...existing, ...tItem } : { ...tItem, ...existing };
        merged.status = chosenStatus;
        if (chosenStatus === 'completada') {
          if (existing.completedAt || tItem.completedAt) merged.completedAt = tItem.completedAt || existing.completedAt;
          if (existing.completedBy || tItem.completedBy) merged.completedBy = tItem.completedBy || existing.completedBy;
        } else if (isExplicitReopen) {
          delete merged.completedAt;
          delete merged.completedBy;
        }
        if (existing.resolutionNotes || tItem.resolutionNotes) merged.resolutionNotes = tItem.resolutionNotes || existing.resolutionNotes;
        existingTasksMap.set(tItem.id, normalizeTaskAssigneesServer(merged));
      }
    }
    const mergedTasks = Array.from(existingTasksMap.values());
    mergedTasks.sort((a: any, b: any) => {
      const tA = new Date((a.createdAt || '').replace(' ', 'T')).getTime() || 0;
      const tB = new Date((b.createdAt || '').replace(' ', 'T')).getTime() || 0;
      return tB - tA;
    });
    current.tasks = mergedTasks;
  }

  // 5. Other collections (Timestamp-safe merge so stale clients never revert newer PostgreSQL records)
  const otherArrayKeys = [
    'users',
    'schedules',
    'shiftSwaps',
    'uploadedDocuments',
    'documentFolders'
  ];
  for (const key of otherArrayKeys) {
    if (Array.isArray(incoming[key])) {
      const existingMap = new Map<string, any>();
      for (const cur of (current[key] || [])) {
        if (!cur || !cur.id || deletedIdsSet.has(cur.id)) continue;
        existingMap.set(cur.id, cur);
      }
      for (const item of incoming[key]) {
        if (!item || !item.id || deletedIdsSet.has(item.id)) continue;
        const cleanItem: Record<string, any> = {};
        for (const k of Object.keys(item)) {
          if (item[k] !== undefined) cleanItem[k] = item[k];
        }
        const existing = existingMap.get(item.id);
        let chosen: any = cleanItem;
        if (existing) {
          const tExisting = Math.max(
            safeParseTs(existing.updatedAt),
            safeParseTs(existing.lastUpdated),
            safeParseTs(existing.resolvedAt),
            safeParseTs(existing.uploadDate),
            safeParseTs(existing.createdAt)
          );
          const tIncoming = Math.max(
            safeParseTs(cleanItem.updatedAt),
            safeParseTs(cleanItem.lastUpdated),
            safeParseTs(cleanItem.resolvedAt),
            safeParseTs(cleanItem.uploadDate),
            safeParseTs(cleanItem.createdAt)
          );
          chosen = tIncoming >= tExisting ? { ...existing, ...cleanItem } : { ...cleanItem, ...existing };
          if (key === 'uploadedDocuments') {
            if (!chosen.rawBase64 && (existing.rawBase64 || cleanItem.rawBase64)) {
              chosen.rawBase64 = cleanItem.rawBase64 || existing.rawBase64;
            }
            if (!chosen.masterRawBase64 && (existing.masterRawBase64 || cleanItem.masterRawBase64 || existing.rawBase64)) {
              chosen.masterRawBase64 = cleanItem.masterRawBase64 || existing.masterRawBase64 || existing.rawBase64;
            }
            if (cleanItem.isDeferredPayload && Array.isArray(existing.sheets) && existing.sheets.length > 0) {
              chosen.sheets = existing.sheets;
            }
            delete chosen.isDeferredPayload;
            delete chosen.hasRawBinary;
          }
        }
        if (key === 'users' && Array.isArray(chosen.visibleSections) && !chosen.visibleSections.includes('tareas')) {
          existingMap.set(item.id, { ...chosen, visibleSections: [...chosen.visibleSections, 'tareas'] });
        } else {
          existingMap.set(item.id, chosen);
        }
      }
      if (key === 'schedules') {
        const dedupByTechDate = new Map<string, any>();
        for (const s of existingMap.values()) {
          if (!s || !s.date) continue;
          const techKey = getCanonicalScheduleTechKeyServer(s.technicianId, s.technicianName);
          const tdKey = `${s.date}__${techKey}`;
          const prev = dedupByTechDate.get(tdKey);
          if (!prev) {
            dedupByTechDate.set(tdKey, s);
          } else {
            const tPrev = Math.max(safeParseTs(prev.updatedAt), safeParseTs(prev.createdAt));
            const tCur = Math.max(safeParseTs(s.updatedAt), safeParseTs(s.createdAt));
            if (tCur >= tPrev) dedupByTechDate.set(tdKey, s);
          }
        }
        current[key] = Array.from(dedupByTechDate.values());
      } else {
        current[key] = Array.from(existingMap.values());
      }
    }
  }

  // Settings merge
  if (incoming.settings && typeof incoming.settings === 'object') {
    const mergedHotelInfo = {
      ...(current.settings?.hotelInfo || {}),
      ...(incoming.settings.hotelInfo || {})
    };
    if (!mergedHotelInfo.hotelName || mergedHotelInfo.hotelName.includes('Grand Horizon')) {
      mergedHotelInfo.hotelName = 'WAKE BIO HOTEL';
    }
    if (mergedHotelInfo.propertyCode === 'GHLR-041') {
      mergedHotelInfo.propertyCode = '';
    }
    if (!mergedHotelInfo.logoUrl || mergedHotelInfo.logoUrl.startsWith('data:image/jpeg;base64,/9j/4AASSkZYWABXQQ')) {
      mergedHotelInfo.logoUrl = '/wake-bio-logo.jpg';
    }
    current.settings = {
      ...(current.settings || {}),
      ...incoming.settings,
      hotelInfo: mergedHotelInfo,
      alertThresholds: {
        ...(current.settings?.alertThresholds || {}),
        ...(incoming.settings.alertThresholds || {})
      }
    };
  }

  // Round template update (never allow shrinking below canonical 26 unless explicitly deleted/cleared)
  if (Array.isArray(incoming.roundTemplate)) {
    const tplMeta = current.appData?.round_template || {};
    current.roundTemplate = mergeBaselineRoundTemplateServer(
      incoming.roundTemplate,
      tplMeta.deletedCheckpointIds,
      tplMeta.clearedByUser
    );
  }

  // Bitácora Técnica: NUNCA resucitar registros eliminados ni permitir cargas masivas viejas desde localStorage cuando PostgreSQL está activo
  if (Array.isArray(incoming.bitacora) && !pgPool) {
    const deletedSet = new Set<string>(Array.isArray(current.deletedIds) ? current.deletedIds : []);
    const existingBitMap = new Map<string, any>();
    for (const cur of (current.bitacora || [])) {
      if (!cur || !cur.id || deletedSet.has(cur.id)) continue;
      existingBitMap.set(cur.id, cur);
    }
    for (const item of incoming.bitacora) {
      if (!item || !item.id || deletedSet.has(item.id)) continue;
      const existing = existingBitMap.get(item.id);
      if (!existing) {
        existingBitMap.set(item.id, item);
      } else {
        const tExisting = new Date(existing.updatedAt || existing.createdAt || 0).getTime();
        const tIncoming = new Date(item.updatedAt || item.createdAt || 0).getTime();
        const mergedPhotos = mergeUniquePhotosServer(existing.photos, existing.photoUrl, item.photos, item.photoUrl);
        const merged = tIncoming >= tExisting ? { ...existing, ...item } : { ...item, ...existing };
        if (mergedPhotos.length > 0) {
          merged.photos = mergedPhotos;
          merged.photoUrl = mergedPhotos[mergedPhotos.length - 1];
        }
        existingBitMap.set(item.id, merged);
      }
    }
    const mergedBit = Array.from(existingBitMap.values());
    mergedBit.sort((a: any, b: any) => new Date(b.createdAt || b.date || 0).getTime() - new Date(a.createdAt || a.date || 0).getTime());
    current.bitacora = mergedBit;
  }

  // 12. Meters (Strict authoritative sync, robust deduplication by id, code, and type+name, zero resurrection)
  // 12. Meters (Union merge so created meters are never erased)
  if (Array.isArray(incoming.meters) || Array.isArray(current.meters)) {
    const combinedMeters = [
      ...(Array.isArray(incoming.meters) ? incoming.meters : []),
      ...(Array.isArray(current.meters) ? current.meters : [])
    ];
    const existingMetersMap = new Map<string, any>();

    for (const item of combinedMeters) {
      if (!item || !item.id) continue;
      const normCode = item.code ? item.code.trim().toUpperCase() : '';

      // Check if this meter was explicitly deleted
      if (deletedIdsSet.has(item.id) || (item.code && deletedIdsSet.has(item.code)) || (normCode && deletedIdsSet.has(normCode))) {
        continue;
      }

      if (!existingMetersMap.has(item.id)) {
        existingMetersMap.set(item.id, item);
      } else {
        // Keep the one with the latest update timestamp
        const existing = existingMetersMap.get(item.id);
        const tExisting = new Date(existing.updatedAt || existing.createdAt || 0).getTime();
        const tNew = new Date(item.updatedAt || item.createdAt || 0).getTime();
        if (tNew > tExisting) {
          existingMetersMap.set(item.id, item);
        }
      }
    }
    current.meters = Array.from(existingMetersMap.values());
  }

  // 13. Meter Readings (Strict deduplication by id and meterId+timestamp+value, permanent deletion)
  if (Array.isArray(incoming.meterReadingsLog) || Array.isArray(current.meterReadingsLog)) {
    const existingReadingsMap = new Map<string, any>();
    const seenReadingKeys = new Set<string>();
    const validMeterIds = new Set((current.meters || []).flatMap((m: any) => [m?.id, m?.code].filter(Boolean)));

    const allReadings = [
      ...(Array.isArray(incoming.meterReadingsLog) ? incoming.meterReadingsLog : []),
      ...(Array.isArray(current.meterReadingsLog) ? current.meterReadingsLog : [])
    ];

    for (const item of allReadings) {
      if (!item || !item.id) continue;
      if (deletedIdsSet.has(item.id) || deletedIdsSet.has(item.meterId)) continue;
      if (validMeterIds.size > 0 && !validMeterIds.has(item.meterId)) continue;

      const key = `${item.meterId}_${item.date}_${item.time || '00:00'}_${item.currentValue}`;
      if (seenReadingKeys.has(key) || existingReadingsMap.has(item.id)) continue;
      seenReadingKeys.add(key);
      existingReadingsMap.set(item.id, item);
    }
    const cleanReadings = Array.from(existingReadingsMap.values());
    cleanReadings.sort((a, b) => new Date(b.timestamp || b.date).getTime() - new Date(a.timestamp || a.date).getTime());
    current.meterReadingsLog = cleanReadings;
  }

  // Guarantee round anomalies are synced into incidents and un-deleted
  syncRoundAnomaliesToIncidents(current);

  scheduleSaveToDisk();
  return current;
}

// API Routes
app.get("/api/events", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-store, no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  res.write(`data: ${JSON.stringify({ type: 'connected', time: Date.now(), serverVersion: SERVER_BUILD_TIME })}\n\n`);
  sseClients.push(res);

  const heartbeat = setInterval(() => {
    try {
      res.write(`data: ${JSON.stringify({ type: 'heartbeat', time: Date.now(), serverVersion: SERVER_BUILD_TIME })}\n\n`);
    } catch {
      clearInterval(heartbeat);
    }
  }, 15000);

  req.on("close", () => {
    clearInterval(heartbeat);
    sseClients = sseClients.filter(client => client !== res);
  });
});

app.get("/api/ping", (_req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.json({ pong: true, time: Date.now() });
});

app.get("/api/version", (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.json({ version: SERVER_BUILD_TIME });
});

app.get("/api/data", async (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  const data = getCachedData();

  const isLite = req.query.lite === '1' || req.query.lite === 'true';
  const reqUserId = String(req.query.userId || req.headers['x-user-id'] || '').trim();
  let scopedNonAdminUser: any | null = null;
  if (reqUserId) {
    const resolvedU = await resolveAuthoritativeUserServer(reqUserId);
    if (resolvedU && !isAdminOrSupervisorServer(resolvedU)) {
      scopedNonAdminUser = resolvedU;
    }
  }

  if (pgPool) {
    try {
      const taskQueryPromise = scopedNonAdminUser
        ? (() => {
            const uId = String(scopedNonAdminUser.id || '');
            const exactRawName = normalizeExactFullNameServer(scopedNonAdminUser.displayName || scopedNonAdminUser.name);
            return pgPool.query(
              `SELECT id, data FROM tasks
               WHERE assigned_to_ids @> $1::jsonb
                  OR (data->>'assignedToId') = $2
                  OR (data->>'createdById') = $2
                  OR (
                    COALESCE(data->>'createdById', '') = ''
                    AND $3 <> ''
                    AND LOWER(REGEXP_REPLACE(TRIM(TRANSLATE(COALESCE(data->>'createdByName', ''), 'áéíóúÁÉÍÓÚüÜñÑ', 'aeiouAEIOUuUnN')), '\\s+', ' ', 'g')) = $3
                  )
                  OR (
                    $3 <> '' AND (
                      EXISTS (
                        SELECT 1 FROM jsonb_array_elements_text(COALESCE(assigned_to_names, '[]'::jsonb)) AS nm
                        WHERE LOWER(REGEXP_REPLACE(TRIM(TRANSLATE(nm, 'áéíóúÁÉÍÓÚüÜñÑ', 'aeiouAEIOUuUnN')), '\\s+', ' ', 'g')) = $3
                      )
                      OR LOWER(REGEXP_REPLACE(TRIM(TRANSLATE(COALESCE(data->>'assignedToName', ''), 'áéíóúÁÉÍÓÚüÜñÑ', 'aeiouAEIOUuUnN')), '\\s+', ' ', 'g')) = $3
                      OR (
                        COALESCE(data->>'assignedToName', '') LIKE '%,%'
                        AND EXISTS (
                          SELECT 1 FROM regexp_split_to_table(COALESCE(data->>'assignedToName', ''), ',') AS part
                          WHERE LOWER(REGEXP_REPLACE(TRIM(TRANSLATE(part, 'áéíóúÁÉÍÓÚüÜñÑ', 'aeiouAEIOUuUnN')), '\\s+', ' ', 'g')) = $3
                        )
                      )
                    )
                  )
                  OR (
                    jsonb_array_length(COALESCE(assigned_to_ids, '[]'::jsonb)) = 0
                    AND (
                      jsonb_array_length(COALESCE(assigned_to_names, '[]'::jsonb)) = 0
                      OR EXISTS (
                        SELECT 1 FROM jsonb_array_elements_text(COALESCE(assigned_to_names, '[]'::jsonb)) AS nm
                        WHERE LOWER(TRIM(nm)) IN ('todo el equipo', 'todo el equipo (general)', 'todos', 'general', 'sin asignar', 'mantenimiento', 'tecnico', 'tecnicos')
                      )
                    )
                    AND (
                      COALESCE(TRIM(data->>'assignedToName'), '') = ''
                      OR LOWER(TRIM(data->>'assignedToName')) IN ('todo el equipo', 'todo el equipo (general)', 'todos', 'general', 'sin asignar', 'mantenimiento', 'tecnico', 'tecnicos')
                    )
                  )
               ORDER BY updated_at DESC`,
              [JSON.stringify([uId]), uId, exactRawName]
            ).catch(() => null);
          })()
        : pgPool.query('SELECT id, data FROM tasks ORDER BY updated_at DESC').catch(() => null);

      const docsQueryPromise = isLite
        ? pgPool.query(PG_UPLOADED_DOCS_LITE_SQL).catch(() => null)
        : pgPool.query(`SELECT id, (data - 'rawBase64' - 'masterRawBase64') AS data FROM uploaded_documents ORDER BY COALESCE(NULLIF(data->>'uploadDate',''), updated_at::text) ASC, updated_at ASC`).catch(() => null);

      const [
        qDeleted,
        qRounds,
        qIncidents,
        qRequests,
        qTasks,
        qMeters,
        qReadings,
        qUsers,
        qSchedules,
        qShiftSwaps,
        qUploadedDocuments,
        qDocumentFolders,
        qBitacora,
        qSettings,
        qTemplate,
        qScheduleConfig
      ] = await Promise.all([
        pgPool.query('SELECT id FROM deleted_ids').catch(() => null),
        pgPool.query(`SELECT id, data FROM rounds ORDER BY COALESCE(NULLIF(REPLACE(SUBSTRING(COALESCE(data->>'date', '') FROM 1 FOR 10), '/', '-'), ''), '0000-00-00') DESC, COALESCE(NULLIF(data->>'time', ''), '00:00') DESC, updated_at DESC`).catch(() => null),
        pgPool.query('SELECT id, data FROM incidents ORDER BY updated_at DESC').catch(() => null),
        pgPool.query('SELECT id, data FROM requests ORDER BY updated_at DESC').catch(() => null),
        taskQueryPromise,
        pgPool.query('SELECT id, data FROM meters ORDER BY updated_at DESC').catch(() => null),
        pgPool.query('SELECT id, data FROM meter_readings_log ORDER BY updated_at DESC').catch(() => null),
        pgPool.query('SELECT id, data FROM users ORDER BY updated_at DESC').catch(() => null),
        pgPool.query('SELECT id, data FROM schedules ORDER BY updated_at DESC').catch(() => null),
        pgPool.query('SELECT id, data FROM shift_swaps ORDER BY updated_at DESC').catch(() => null),
        docsQueryPromise,
        pgPool.query(`SELECT id, data FROM document_folders ORDER BY COALESCE(NULLIF(data->>'createdAt',''), updated_at::text) ASC, updated_at ASC`).catch(() => null),
        pgPool.query('SELECT id, data FROM bitacora_tecnica ORDER BY updated_at DESC').catch(() => null),
        pgPool.query('SELECT data FROM settings WHERE id = $1 LIMIT 1', ['app_settings']).catch(() => null),
        pgPool.query('SELECT data FROM app_data WHERE id = $1 LIMIT 1', ['round_template']).catch(() => null),
        pgPool.query('SELECT data FROM app_data WHERE id = $1 LIMIT 1', ['schedule_config']).catch(() => null)
      ] as any);

      const pgDeletedSet = new Set<string>((qDeleted?.rows || []).map((r: any) => r.id).filter(Boolean));
      const memoryDeleted = new Set<string>(data.deletedIds || []);
      const allDeleted = new Set<string>([...pgDeletedSet, ...memoryDeleted]);

      const mapPgRows = (qRes: any, filterMeterCode = false) =>
        (qRes && Array.isArray(qRes.rows))
          ? qRes.rows
              .map((r: any) => (r && r.data && typeof r.data === 'object') ? { ...r.data, id: r.data.id || r.id } : null)
              .filter((r: any) => {
                if (!r || !r.id || allDeleted.has(r.id)) return false;
                if (filterMeterCode) {
                  const normCode = r.code ? String(r.code).trim().toUpperCase() : '';
                  if ((r.code && allDeleted.has(r.code)) || (normCode && allDeleted.has(normCode))) return false;
                }
                return true;
              })
          : null;

      const pgRounds = mapPgRows(qRounds);
      const pgIncidents = mapPgRows(qIncidents);
      const pgRequests = mapPgRows(qRequests);
      const pgTasksRaw = mapPgRows(qTasks);
      const pgTasksNormalized = pgTasksRaw ? pgTasksRaw.map(normalizeTaskAssigneesServer) : null;
      const pgTasks = pgTasksNormalized && scopedNonAdminUser
        ? pgTasksNormalized.filter((t: any) => isTaskVisibleToUserServer(t, scopedNonAdminUser))
        : pgTasksNormalized;
      const pgMeters = mapPgRows(qMeters, true);
      const pgReadingsRaw = mapPgRows(qReadings);
      const pgReadings = pgReadingsRaw ? pgReadingsRaw.filter((r: any) => !r.meterId || !allDeleted.has(r.meterId)) : null;
      const pgUsers = mapPgRows(qUsers);
      const pgSchedules = mapPgRows(qSchedules);
      const pgShiftSwaps = mapPgRows(qShiftSwaps);
      const pgUploadedDocuments = isLite
        ? (qUploadedDocuments && Array.isArray(qUploadedDocuments.rows)
            ? qUploadedDocuments.rows.map(mapPgLiteDocRow).filter((d: any) => d && d.id && !allDeleted.has(d.id))
            : null)
        : mapPgRows(qUploadedDocuments);
      const pgDocumentFolders = mapPgRows(qDocumentFolders);
      const pgBitacora = (qBitacora && Array.isArray(qBitacora.rows))
        ? qBitacora.rows.map((r: any) => (r && r.data && typeof r.data === 'object') ? { ...r.data, id: r.data.id || r.id } : null).filter(Boolean)
        : null;

      if (pgRounds) {
        sortRoundsDescendingInPlace(pgRounds);
        data.rounds = pgRounds;
      }
      if (pgIncidents) data.incidents = pgIncidents;
      if (pgRequests) data.requests = pgRequests;
      // Only update shared server cache when querying unscoped admin tasks; never overwrite full cache with a single non-admin user's tasks
      if (pgTasks && !scopedNonAdminUser) data.tasks = pgTasks;
      if (pgMeters) data.meters = pgMeters;
      if (pgReadings) data.meterReadingsLog = pgReadings;
      if (pgUsers) data.users = pgUsers;
      if (pgSchedules) data.schedules = pgSchedules;
      if (pgShiftSwaps) data.shiftSwaps = pgShiftSwaps;
      if (pgUploadedDocuments && !isLite) data.uploadedDocuments = pgUploadedDocuments;
      if (pgDocumentFolders) data.documentFolders = pgDocumentFolders;
      if (pgBitacora) data.bitacora = pgBitacora;
      if (qSettings?.rows?.[0]?.data) data.settings = qSettings.rows[0].data;
      if (qTemplate?.rows?.[0]?.data) {
        const tplMeta = qTemplate.rows[0].data;
        if (!data.appData) data.appData = {};
        if ((!Array.isArray(tplMeta.items) || tplMeta.items.length === 0) && tplMeta.clearedByUser !== true) {
          await ensureHistoricalRoundsLoadedServer();
        }
        const healedTemplate = mergeBaselineRoundTemplateServer(
          tplMeta.items,
          tplMeta.deletedCheckpointIds,
          tplMeta.clearedByUser
        );
        data.roundTemplate = healedTemplate;
        data.appData['round_template'] = { ...tplMeta, items: healedTemplate };
      } else {
        if (!Array.isArray(data.roundTemplate) || data.roundTemplate.length === 0) {
          await ensureHistoricalRoundsLoadedServer();
        }
        data.roundTemplate = mergeBaselineRoundTemplateServer(data.roundTemplate);
      }
      if (qScheduleConfig?.rows?.[0]?.data) {
        if (!data.appData) data.appData = {};
        data.appData['schedule_config'] = qScheduleConfig.rows[0].data;
        data.scheduleConfig = qScheduleConfig.rows[0].data;
      }

      data.deletedIds = Array.from(allDeleted);

      if (isLite) {
        const rawRounds = Array.isArray(data?.rounds) ? data.rounds : [];
        const sortedForLite = [...rawRounds].sort((a: any, b: any) => {
          return parseBogotaRoundChronoTimeServer(b) - parseBogotaRoundChronoTimeServer(a);
        });
        const fullIds = new Set<string>();
        let recentKept = 0;
        for (const r of sortedForLite) {
          if (!r || !r.id) continue;
          if (r.status === 'en_progreso' || r.status === 'reabierta' || r.status === 'pendiente' || r.isReopened) {
            fullIds.add(r.id);
          } else if (recentKept < 6) {
            fullIds.add(r.id);
            recentKept++;
          }
        }
        const liteRounds = rawRounds.map((r: any) => buildLiteRoundServer(r, Boolean(r?.id && fullIds.has(r.id))));
        const liteDocs = pgUploadedDocuments || (Array.isArray(data?.uploadedDocuments) ? data.uploadedDocuments.map(buildLiteUploadedDocServer) : []);
        const responseTasks = pgTasks || (scopedNonAdminUser ? (data.tasks || []).filter((t: any) => isTaskVisibleToUserServer(t, scopedNonAdminUser)) : data.tasks);

        return res.json({
          ...(data || {}),
          tasks: responseTasks,
          rounds: liteRounds,
          uploadedDocuments: liteDocs,
          liteMode: true,
          serverVersion: SERVER_BUILD_TIME,
          serverTime: Date.now()
        });
      }

      if (scopedNonAdminUser && pgTasks) {
        return res.json({
          ...(data || {}),
          tasks: pgTasks,
          serverVersion: SERVER_BUILD_TIME,
          serverTime: Date.now()
        });
      }
    } catch (e) {
      console.warn("[PostgreSQL] Notice syncing /api/data with DB:", (e as any)?.message || e);
    }
  } else {
    const tplMeta = data.appData?.round_template || {};
    if ((!Array.isArray(data.roundTemplate) || data.roundTemplate.length === 0) && tplMeta.clearedByUser !== true) {
      await ensureHistoricalRoundsLoadedServer();
    }
    data.roundTemplate = mergeBaselineRoundTemplateServer(
      data.roundTemplate,
      tplMeta.deletedCheckpointIds,
      tplMeta.clearedByUser
    );
  }

  const scopedMemoryTasks = scopedNonAdminUser
    ? (data.tasks || []).filter((t: any) => isTaskVisibleToUserServer(t, scopedNonAdminUser))
    : data.tasks;

  if (isLite) {
    const rawRounds = Array.isArray(data?.rounds) ? data.rounds : [];
    const sortedForLite = [...rawRounds].sort((a: any, b: any) => {
      return parseBogotaRoundChronoTimeServer(b) - parseBogotaRoundChronoTimeServer(a);
    });
    const fullIds = new Set<string>();
    let recentKept = 0;
    for (const r of sortedForLite) {
      if (!r || !r.id) continue;
      if (r.status === 'en_progreso' || r.status === 'reabierta' || r.status === 'pendiente' || r.isReopened) {
        fullIds.add(r.id);
      } else if (recentKept < 6) {
        fullIds.add(r.id);
        recentKept++;
      }
    }

    const liteRounds = rawRounds.map((r: any) => buildLiteRoundServer(r, Boolean(r?.id && fullIds.has(r.id))));
    const liteDocs = Array.isArray(data?.uploadedDocuments)
      ? data.uploadedDocuments.map(buildLiteUploadedDocServer)
      : [];

    return res.json({
      ...(data || {}),
      tasks: scopedMemoryTasks,
      rounds: liteRounds,
      uploadedDocuments: liteDocs,
      liteMode: true,
      serverVersion: SERVER_BUILD_TIME,
      serverTime: Date.now()
    });
  }

  res.json({ ...(data || {}), tasks: scopedMemoryTasks, serverVersion: SERVER_BUILD_TIME, serverTime: Date.now() });
});

app.get("/api/audit", (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  const data = getCachedData();
  const auditResult = performServerStateAudit(data);
  res.json(auditResult);
});

app.post("/api/audit/repair", (req, res) => {
  const data = getCachedData();
  const auditResult = performServerStateAudit(data);
  scheduleSaveToDisk();
  broadcastSse({ type: 'data_updated', clientId: 'system_audit', time: Date.now() });
  res.json({ status: "success", ...auditResult });
});

app.post("/api/data", async (req, res) => {
  const clientId = req.headers['x-client-id'] || null;
  await getAuthoritativeDeletedIdsSet();
  const mergedSnapshot = mergeAppData(req.body);
  // Persist the timestamp-merged authoritative records (never raw stale client payload) for every key included in req.body
  const mergedForBody: Record<string, any> = {};
  if (req.body && typeof req.body === 'object') {
    for (const k of Object.keys(req.body)) {
      if (mergedSnapshot && mergedSnapshot[k] !== undefined) {
        mergedForBody[k] = mergedSnapshot[k];
      }
    }
  }
  await persistMemoryToPostgres(mergedForBody);
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ status: "success" });
});

// Web Push setup and centralized permission gatekeeper
const PUSH_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days retention
const PUSH_MAX_RETRY_ATTEMPTS = 6;
let isWebPushConfigured = false;
let webPushWarningLogged = false;
let vapidPublicKeyRuntime = '';

let webPushInitPromise: Promise<boolean> | null = null;

async function ensureWebPushInitialized(): Promise<boolean> {
  if (isWebPushConfigured) return true;
  if (webPushInitPromise) return webPushInitPromise;

  webPushInitPromise = (async () => {
    const defaultSubject = String(process.env.VAPID_SUBJECT || 'mailto:soporte@mantenimientohotelero.app').trim();
    let pubKey = String(process.env.VAPID_PUBLIC_KEY || '').trim();
    let privKey = String(process.env.VAPID_PRIVATE_KEY || '').trim();
    let subject = defaultSubject;

    if ((!pubKey || !privKey) && pgPool) {
      try {
        await pgPool.query(`
          CREATE TABLE IF NOT EXISTS app_settings (
            key VARCHAR(255) PRIMARY KEY,
            value JSONB NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
          )
        `);
        const existingQ = await pgPool.query(
          `SELECT value FROM app_settings WHERE key = 'vapid_keys' LIMIT 1`
        );
        const existingVal = existingQ.rows?.[0]?.value;
        if (existingVal && typeof existingVal.publicKey === 'string' && typeof existingVal.privateKey === 'string' && existingVal.publicKey && existingVal.privateKey) {
          pubKey = existingVal.publicKey.trim();
          privKey = existingVal.privateKey.trim();
          if (typeof existingVal.subject === 'string' && existingVal.subject.trim()) {
            subject = existingVal.subject.trim();
          }
        } else {
          const generated = webpush.generateVAPIDKeys();
          const payload = {
            publicKey: generated.publicKey,
            privateKey: generated.privateKey,
            subject: defaultSubject,
            createdAt: new Date().toISOString()
          };
          await pgPool.query(
            `INSERT INTO app_settings (key, value, updated_at)
             VALUES ('vapid_keys', $1::jsonb, CURRENT_TIMESTAMP)
             ON CONFLICT (key) DO NOTHING`,
            [JSON.stringify(payload)]
          );
          const rereadQ = await pgPool.query(
            `SELECT value FROM app_settings WHERE key = 'vapid_keys' LIMIT 1`
          );
          const stored = rereadQ.rows?.[0]?.value || payload;
          pubKey = String(stored.publicKey || '').trim();
          privKey = String(stored.privateKey || '').trim();
          subject = String(stored.subject || defaultSubject).trim();
          console.log('[WebPush] Claves VAPID generadas una sola vez y persistidas en PostgreSQL (app_settings).');
        }
      } catch (dbErr: any) {
        console.warn('[WebPush] No se pudo cargar/persistir claves VAPID en app_settings:', dbErr?.message || dbErr);
      }
    }

    if (!pubKey || !privKey) {
      if (!webPushWarningLogged) {
        webPushWarningLogged = true;
        console.warn('[WebPush] VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY no están definidas y PostgreSQL no está disponible aún.');
      }
      return false;
    }

    try {
      webpush.setVapidDetails(subject, pubKey, privKey);
      vapidPublicKeyRuntime = pubKey;
      isWebPushConfigured = true;
      return true;
    } catch (err) {
      console.warn('[WebPush] Error configurando claves VAPID:', (err as any)?.message || err);
      return false;
    }
  })().finally(() => {
    webPushInitPromise = null;
  });

  return webPushInitPromise;
}

function initWebPush() {
  if (isWebPushConfigured) return true;
  const pubKey = String(process.env.VAPID_PUBLIC_KEY || '').trim();
  const privKey = String(process.env.VAPID_PRIVATE_KEY || '').trim();
  const subject = String(process.env.VAPID_SUBJECT || 'mailto:soporte@mantenimientohotelero.app').trim();

  if (pubKey && privKey) {
    try {
      webpush.setVapidDetails(subject, pubKey, privKey);
      vapidPublicKeyRuntime = pubKey;
      isWebPushConfigured = true;
      return true;
    } catch (err) {
      console.warn('[WebPush] Error configurando claves VAPID:', (err as any)?.message || err);
      return false;
    }
  }

  void ensureWebPushInitialized();
  return isWebPushConfigured;
}

app.get("/api/push/vapid-public-key", async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const configured = await ensureWebPushInitialized();
  res.json({
    configured,
    publicKey: configured ? vapidPublicKeyRuntime : ''
  });
});

app.get("/api/push/public-key", async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const configured = await ensureWebPushInitialized();
  res.json({
    configured,
    publicKey: configured ? vapidPublicKeyRuntime : ''
  });
});

function sanitizeRelativePushUrlServer(rawUrl?: string, fallback: string = '/'): string {
  const candidate = String(rawUrl || fallback || '/').trim();
  if (!candidate.startsWith('/') || candidate.startsWith('//')) {
    return fallback.startsWith('/') && !fallback.startsWith('//') ? fallback : '/';
  }
  try {
    const parsed = new URL(candidate, 'https://local.invalid');
    if (parsed.origin !== 'https://local.invalid') return '/';
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return '/';
  }
}

function mapEventTypeToNotificationCategory(eventType: string): 'rondas' | 'tareas' | 'solicitudes' | 'incidencias' | 'general' {
  const t = String(eventType || '').toLowerCase().trim();
  if (t.includes('round') || t.includes('ronda') || t.includes('medidor') || t.includes('meter')) return 'rondas';
  if (t.includes('task') || t.includes('tarea')) return 'tareas';
  if (t.includes('request') || t.includes('solicitud') || t.includes('req-')) return 'solicitudes';
  if (t.includes('incident') || t.includes('incidencia') || t.includes('inconveniente') || t.includes('alarm')) return 'incidencias';
  return 'general';
}

function isUserActiveServer(user: any): boolean {
  if (!user || typeof user !== 'object') return false;
  if (user.active === false || user.isActive === false || user.disabled === true || user.deleted === true) {
    return false;
  }
  return true;
}

/**
 * Gatekeeper central obligatorio (regla estricta 1:1 entre buzón interno y Web Push para TODOS los usuarios,
 * incluyendo administradores). Si un flag está desactivado en PostgreSQL, no se crea ni se envía.
 */
function canUserReceiveNotification(user: any, eventType: string): boolean {
  if (!isUserActiveServer(user)) return false;

  // Interruptor maestro en columna users.notificaciones_activas y/o data.permissions.notificaciones_activas
  if (user.notificaciones_activas === false || user?.permissions?.notificaciones_activas === false) {
    return false;
  }

  const perms = user?.permissions && typeof user.permissions === 'object' ? user.permissions : {};
  const isRoleAdmin = isAdminUserServer(user);
  const category = mapEventTypeToNotificationCategory(eventType);

  const resolveFlag = (permKey: string, fallback: boolean): boolean => {
    if (perms[permKey] !== undefined) return Boolean(perms[permKey]);
    if (user[permKey] !== undefined) return Boolean(user[permKey]);
    return fallback;
  };

  if (category === 'rondas') {
    // Respeta estrictamente notifyRounds para TODOS (incluyendo admins)
    const allowRounds = resolveFlag('notifyRounds', isRoleAdmin);
    if (!allowRounds) return false;
    const t = String(eventType || '').toLowerCase();
    if (t.includes('progress') || t.includes('start') || t.includes('inicio')) {
      return resolveFlag('notifyRoundInProgress', allowRounds);
    }
    return true;
  }

  if (category === 'tareas') {
    return resolveFlag('notifyTasks', true);
  }

  if (category === 'solicitudes') {
    return resolveFlag('notifyRequests', true);
  }

  if (category === 'incidencias') {
    return resolveFlag('notifyIncidents', true);
  }

  return true;
}

function getPushBackoffMs(attempts: number): number {
  const step = Math.min(Math.max(attempts, 1), 6);
  const schedule = [15_000, 45_000, 120_000, 300_000, 900_000, 1_800_000];
  return schedule[step - 1] || 1_800_000;
}

let pushRetryTimer: ReturnType<typeof setInterval> | null = null;
let pushRetryInFlight = false;

async function processPushDeliveryQueueOnce(): Promise<void> {
  if (!pgPool || pushRetryInFlight) return;
  if (!(await ensureWebPushInitialized())) return;
  pushRetryInFlight = true;
  try {
    const dueQ = await pgPool.query(
      `SELECT id, notification_id, user_id, event_type, title, body, url, tag, attempts, created_at
       FROM push_delivery_queue
       WHERE status = 'pending' AND next_retry_at <= CURRENT_TIMESTAMP
       ORDER BY created_at ASC
       LIMIT 30`
    );
    if (!dueQ.rows || dueQ.rows.length === 0) return;

    for (const row of dueQ.rows) {
      try {
        // Revalidar permisos y estado del usuario en vivo antes de cada reintento
        const liveUser = await resolveAuthoritativeUserServer(String(row.user_id));
        if (!liveUser || !canUserReceiveNotification(liveUser, String(row.event_type || ''))) {
          await pgPool.query(
            `UPDATE push_delivery_queue SET status = 'skipped', last_error = 'Permiso desactivado por el usuario' WHERE id = $1`,
            [row.id]
          );
          continue;
        }

        const subsQ = await pgPool.query(
          `SELECT endpoint, subscription, p256dh, auth FROM push_subscriptions WHERE user_id = $1 AND is_active = TRUE`,
          [String(row.user_id)]
        );
        if (!subsQ.rows || subsQ.rows.length === 0) {
          // Sin dispositivos activos; se conserva como 'pending' hasta expirar 7 días para /api/push/pending
          const ageMs = Date.now() - (row.created_at ? new Date(row.created_at).getTime() : Date.now());
          if (ageMs > PUSH_TTL_SECONDS * 1000) {
            await pgPool.query(
              `UPDATE push_delivery_queue SET status = 'skipped', last_error = 'Sin dispositivos suscritos (expirado)' WHERE id = $1`,
              [row.id]
            );
          } else {
            await pgPool.query(
              `UPDATE push_delivery_queue SET next_retry_at = CURRENT_TIMESTAMP + INTERVAL '10 minutes' WHERE id = $1`,
              [row.id]
            );
          }
          continue;
        }

        const payload = JSON.stringify({
          id: row.notification_id,
          notificationId: row.notification_id,
          eventType: row.event_type,
          title: row.title,
          body: row.body,
          icon: '/pwa-192x192.png',
          badge: '/pwa-192x192.png',
          tag: `notif-${row.notification_id}`,
          url: sanitizeRelativePushUrlServer(row.url, '/'),
          timestamp: row.created_at ? new Date(row.created_at).getTime() : Date.now(),
          data: {
            id: row.notification_id,
            notificationId: row.notification_id,
            url: sanitizeRelativePushUrlServer(row.url, '/'),
            eventType: row.event_type
          }
        });

        let anySuccess = false;
        let lastErrorMsg = '';
        for (const subRow of subsQ.rows) {
          const parsedSub = subRow.subscription || null;
          const keys = parsedSub?.keys || (subRow.p256dh && subRow.auth ? { p256dh: subRow.p256dh, auth: subRow.auth } : null);
          if (!subRow.endpoint || !keys) continue;
          try {
            await webpush.sendNotification(
              { endpoint: subRow.endpoint, keys },
              payload,
              { TTL: PUSH_TTL_SECONDS, urgency: 'high' }
            );
            anySuccess = true;
          } catch (err: any) {
            const statusCode = Number(err?.statusCode || 0);
            if (statusCode === 404 || statusCode === 410) {
              await pgPool.query(
                `UPDATE push_subscriptions SET is_active = FALSE, updated_at = CURRENT_TIMESTAMP WHERE endpoint = $1`,
                [subRow.endpoint]
              ).catch(() => {});
            } else {
              lastErrorMsg = String(err?.message || err).slice(0, 240);
            }
          }
        }

        if (anySuccess) {
          await pgPool.query(
            `UPDATE push_delivery_queue SET status = 'sent', sent_at = CURRENT_TIMESTAMP, attempts = attempts + 1, last_error = NULL WHERE id = $1`,
            [row.id]
          );
        } else {
          const nextAttempts = Number(row.attempts || 0) + 1;
          if (nextAttempts >= PUSH_MAX_RETRY_ATTEMPTS) {
            await pgPool.query(
              `UPDATE push_delivery_queue SET status = 'failed', attempts = $2, last_error = $3 WHERE id = $1`,
              [row.id, nextAttempts, lastErrorMsg || 'No se pudo entregar a ningún dispositivo activo']
            );
          } else {
            const delaySec = Math.round(getPushBackoffMs(nextAttempts) / 1000);
            await pgPool.query(
              `UPDATE push_delivery_queue
               SET attempts = $2,
                   last_error = $3,
                   next_retry_at = CURRENT_TIMESTAMP + ($4 || ' seconds')::interval
               WHERE id = $1`,
              [row.id, nextAttempts, lastErrorMsg || 'Reintento pendiente', String(delaySec)]
            );
          }
        }
      } catch (rowErr: any) {
        console.warn('[PushQueue] Error processing row:', rowErr?.message || rowErr);
      }
    }
  } catch (err: any) {
    console.warn('[PushQueue] Worker notice:', err?.message || err);
  } finally {
    pushRetryInFlight = false;
  }
}

function startPushRetryWorker() {
  if (pushRetryTimer) return;
  pushRetryTimer = setInterval(() => {
    void processPushDeliveryQueueOnce();
  }, 20_000);
  if (typeof (pushRetryTimer as any).unref === 'function') {
    (pushRetryTimer as any).unref();
  }
}

async function enqueueAndSendPushForUserServer(params: {
  notificationId: string;
  userId: string;
  eventType: string;
  title: string;
  body: string;
  url: string;
  tag?: string;
  eventId?: string;
  excludeEndpoint?: string;
  timestamp?: number;
}): Promise<{ queued: boolean; sent: boolean; skipped?: boolean; duplicate?: boolean }> {
  const liveUser = await resolveAuthoritativeUserServer(params.userId);
  if (!liveUser || !canUserReceiveNotification(liveUser, params.eventType)) {
    return { queued: false, sent: false, skipped: true };
  }

  const rawEventId = params.eventId || params.tag || null;
  const eventId = rawEventId ? String(rawEventId).trim().slice(0, 200) : null;
  const queueId = eventId
    ? `pq-${crypto.createHash('sha256').update(`${params.userId}::${eventId}`).digest('hex').slice(0, 24)}`
    : `pq-${params.notificationId}-${params.userId}`;
  const safeUrl = sanitizeRelativePushUrlServer(params.url, '/');
  const tag = eventId || params.tag || `notif-${params.notificationId}`;
  const ts = params.timestamp || Date.now();

  if (pgPool) {
    try {
      const ins = await pgPool.query(
        `INSERT INTO push_delivery_queue (id, notification_id, user_id, event_type, event_id, title, body, url, tag, status, attempts, next_retry_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [queueId, params.notificationId, params.userId, params.eventType, eventId, params.title, params.body, safeUrl, tag]
      );
      if (!ins.rows || ins.rows.length === 0) {
        return { queued: true, sent: false, duplicate: true };
      }
    } catch (qErr: any) {
      console.warn('[PushQueue] Insert warning:', qErr?.message || qErr);
    }
  }

  if (!(await ensureWebPushInitialized())) {
    return { queued: true, sent: false };
  }

  let subs: any[] = [];
  if (pgPool) {
    try {
      const sRes = await pgPool.query(
        `SELECT endpoint, subscription, p256dh, auth FROM push_subscriptions WHERE user_id = $1 AND is_active = TRUE`,
        [params.userId]
      );
      subs = sRes.rows || [];
    } catch {}
  } else {
    const store = getCachedData();
    subs = (store.pushSubscriptions || []).filter((s: any) => s && s.isActive !== false && String(s.user?.id || '') === params.userId);
  }

  if (subs.length === 0) {
    return { queued: true, sent: false };
  }

  const payload = JSON.stringify({
    id: params.notificationId,
    notificationId: params.notificationId,
    eventId: eventId || tag,
    eventType: params.eventType,
    title: params.title,
    body: params.body,
    icon: '/pwa-192x192.png',
    badge: '/pwa-192x192.png',
    tag,
    url: safeUrl,
    timestamp: ts,
    data: {
      id: params.notificationId,
      notificationId: params.notificationId,
      eventId: eventId || tag,
      url: safeUrl,
      eventType: params.eventType
    }
  });

  let anySuccess = false;
  let lastErrorMsg = '';
  for (const subRow of subs) {
    const endpoint = String(subRow.endpoint || '');
    if (!endpoint) continue;
    if (params.excludeEndpoint && endpoint === params.excludeEndpoint) continue;
    const keys = subRow.subscription?.keys || subRow.keys || (subRow.p256dh && subRow.auth ? { p256dh: subRow.p256dh, auth: subRow.auth } : null);
    if (!keys) continue;
    try {
      await webpush.sendNotification(
        { endpoint, keys },
        payload,
        { TTL: PUSH_TTL_SECONDS, urgency: 'high' }
      );
      anySuccess = true;
    } catch (err: any) {
      const statusCode = Number(err?.statusCode || 0);
      if (statusCode === 404 || statusCode === 410) {
        if (pgPool) {
          pgPool.query(
            `UPDATE push_subscriptions SET is_active = FALSE, updated_at = CURRENT_TIMESTAMP WHERE endpoint = $1`,
            [endpoint]
          ).catch(() => {});
        }
        const st = getCachedData();
        st.pushSubscriptions = (st.pushSubscriptions || []).map((s: any) =>
          s && s.endpoint === endpoint ? { ...s, isActive: false } : s
        );
      } else {
        lastErrorMsg = String(err?.message || err).slice(0, 240);
      }
    }
  }

  if (pgPool) {
    if (anySuccess) {
      await pgPool.query(
        `UPDATE push_delivery_queue SET status = 'sent', sent_at = CURRENT_TIMESTAMP, attempts = attempts + 1, last_error = NULL WHERE id = $1`,
        [queueId]
      ).catch(() => {});
    } else if (lastErrorMsg) {
      await pgPool.query(
        `UPDATE push_delivery_queue SET attempts = attempts + 1, last_error = $2, next_retry_at = CURRENT_TIMESTAMP + INTERVAL '20 seconds' WHERE id = $1`,
        [queueId, lastErrorMsg]
      ).catch(() => {});
    }
  }

  return { queued: true, sent: anySuccess };
}

/**
 * Punto único centralizado para crear notificación interna + enviar Web Push
 * respetando estrictamente los permisos en PostgreSQL de cada usuario.
 */
async function createAndDispatchNotification(event: {
  recipientUserIds: string[];
  eventType: string;
  title: string;
  body: string;
  url?: string;
  referenceId?: string | null;
  tag?: string;
  excludeEndpoint?: string;
  sseClientId?: any;
  dbClient?: pg.PoolClient;
}): Promise<{ persistedCount: number; eligibleUserIds: string[]; notificationIds: string[] }> {
  const uniqueIds = Array.from(new Set((event.recipientUserIds || []).map((x) => String(x || '').trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return { persistedCount: 0, eligibleUserIds: [], notificationIds: [] };

  const allUsers = await getAllUsersAuthoritativeServer();
  const usersById = new Map<string, any>();
  for (const u of allUsers) {
    if (u && u.id) usersById.set(String(u.id), u);
  }

  const eligibleUserIds = uniqueIds.filter((uid) => {
    const u = usersById.get(uid);
    return u ? canUserReceiveNotification(u, event.eventType) : false;
  });
  if (eligibleUserIds.length === 0) {
    return { persistedCount: 0, eligibleUserIds: [], notificationIds: [] };
  }

  const created = await createNotificationsForUsersServer({
    userIds: eligibleUserIds,
    type: event.eventType,
    title: event.title,
    message: event.body,
    referenceId: event.referenceId || event.tag || null,
    sseClientId: event.sseClientId,
    dbClient: event.dbClient,
    skipPermissionCheck: true
  });

  const safeUrl = sanitizeRelativePushUrlServer(event.url, '/');
  const notificationIds: string[] = [];
  const deterministicEventId = (event.tag || event.referenceId || '').trim() || undefined;
  for (const notif of created) {
    notificationIds.push(notif.id);
    void enqueueAndSendPushForUserServer({
      notificationId: notif.id,
      userId: notif.userId,
      eventType: event.eventType,
      title: notif.title,
      body: notif.message,
      url: safeUrl,
      tag: deterministicEventId || `notif-${notif.id}`,
      eventId: deterministicEventId,
      excludeEndpoint: event.excludeEndpoint
    }).catch(() => {});
  }

  return {
    persistedCount: created.length,
    eligibleUserIds,
    notificationIds
  };
}

async function dispatchPushNotificationServer(params: {
  category: 'rondas' | 'incidencias' | 'solicitudes' | 'tareas' | 'tareas_cierre' | string;
  targetDepartment?: string;
  targetUserId?: string;
  adminOnly?: boolean;
  title?: string;
  body?: string;
  icon?: string;
  badge?: string;
  tag?: string;
  eventId?: string;
  url?: string;
  data?: any;
  excludeUserId?: string;
  excludeEmail?: string;
  excludeEndpoint?: string;
  timestamp?: number;
}) {
  await ensureWebPushInitialized();
  const {
    category,
    targetUserId,
    adminOnly,
    title,
    body,
    tag,
    eventId,
    url,
    data,
    excludeUserId,
    excludeEmail,
    excludeEndpoint,
    timestamp
  } = params || {};

  const store = getCachedData();
  const safeUrl = sanitizeRelativePushUrlServer(url, '/');
  const notifTimestamp = typeof timestamp === 'number' && !isNaN(timestamp) ? timestamp : Date.now();
  const effectiveTag = String(eventId || tag || '').trim() || undefined;
  const notifId = `notif-${notifTimestamp}-${Math.random().toString(36).substr(2, 6)}`;
  const finalTitle = title || 'Mantenimiento Hotelero';
  const finalBody = body || 'Nueva actualización del sistema';
  const enrichedData = {
    ...(data && typeof data === 'object' ? data : {}),
    url: safeUrl,
    notificationId: notifId,
    ...(effectiveTag ? { eventId: effectiveTag, tag: effectiveTag } : {}),
    timestamp: notifTimestamp,
    ...(adminOnly ? { targetRole: 'admin' } : {}),
    ...(excludeUserId ? { excludeUserId } : {}),
    ...(excludeEmail ? { excludeEmail } : {})
  };
  const notifItem = {
    id: notifId,
    category: category || 'general',
    title: finalTitle,
    body: finalBody,
    url: safeUrl,
    tag: effectiveTag || notifId,
    data: enrichedData,
    targetUserId: targetUserId || null,
    excludeUserId: excludeUserId || null,
    excludeEmail: excludeEmail || null,
    timestamp: notifTimestamp
  };

  if (!store.notificationsQueue) store.notificationsQueue = [];
  store.notificationsQueue.push(notifItem);
  if (store.notificationsQueue.length > 200) {
    store.notificationsQueue = store.notificationsQueue.slice(-200);
  }

  let liveUsers: any[] = await getAllUsersAuthoritativeServer();
  if (pgPool) {
    pgPool.query(
      `INSERT INTO notifications_queue (id, category, title, body, url, data, target_user_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP)`,
      [notifId, notifItem.category, notifItem.title, notifItem.body, notifItem.url, JSON.stringify(enrichedData), notifItem.targetUserId]
    ).catch(() => {});
  }

  const normalizePushStr = (s?: string) => normalizeExactFullNameServer(s);
  const taskAssignedIds = new Set<string>([
    ...(Array.isArray(data?.assignedToIds) ? data.assignedToIds.map((x: any) => String(x || '').trim()).filter(Boolean) : []),
    ...(data?.assignedToId ? [String(data.assignedToId).trim()] : [])
  ]);
  const taskAssignedNames: string[] = Array.from(new Set([
    ...(Array.isArray(data?.assignedToNames) ? data.assignedToNames.map((x: any) => normalizePushStr(x)).filter(Boolean) : []),
    ...(data?.assignedToName && !String(data.assignedToName).includes(',') ? [normalizePushStr(data.assignedToName)] : []),
    ...(data?.assignedToName && String(data.assignedToName).includes(',')
      ? String(data.assignedToName).split(',').map((s: string) => normalizePushStr(s)).filter(Boolean)
      : []),
    ...(data?.assignedTo ? [normalizePushStr(data.assignedTo)] : [])
  ])).filter((n) => n && !isGeneralTeamLabelServer(n));

  const shouldUserMatchAudience = (liveUser: any): boolean => {
    const uId = String(liveUser?.id || '');
    const uEmail = String(liveUser?.email || '').toLowerCase().trim();
    const uRole = normalizePushStr(liveUser?.role);
    const isAdminUser = isAdminUserServer(liveUser);

    // Regla estricta 1:1: todos los usuarios (incluyendo admins) dependen de sus propios flags en PostgreSQL
    if (!canUserReceiveNotification(liveUser, String(category || 'general'))) {
      return false;
    }

    if (adminOnly && !isAdminUser) {
      return false;
    }

    if (!excludeEndpoint && !adminOnly) {
      const subUName = normalizePushStr(liveUser?.displayName);
      const isExplicitTarget = Boolean(
        (targetUserId && uId === targetUserId) ||
        (uId && taskAssignedIds.has(uId)) ||
        (subUName && taskAssignedNames.some((n) => n === subUName))
      );

      if (!isExplicitTarget) {
        if (excludeUserId && uId === excludeUserId) return false;
        if (excludeEmail && uEmail === excludeEmail.toLowerCase().trim()) return false;
      }
    }

    if (category === 'tareas_cierre') {
      if (!isAdminUser && !isSupervisorUserServer(liveUser)) return false;
    }

    if (category === 'tareas') {
      const subName = normalizePushStr(liveUser?.displayName);
      const isSpecificAssignment = taskAssignedIds.size > 0 || taskAssignedNames.length > 0;
      if (isSpecificAssignment) {
        const isTargetUser = Boolean(
          (targetUserId && uId === targetUserId) ||
          (uId && taskAssignedIds.has(uId)) ||
          (subName && taskAssignedNames.some((n) => n === subName)) ||
          (uEmail && taskAssignedNames.some((n) => n === uEmail))
        );
        const isCreator = Boolean(
          (data?.createdById && uId === data.createdById) ||
          (!data?.createdById && data?.createdByName && subName && normalizePushStr(data.createdByName) === subName)
        );
        if (!isTargetUser && !isAdminUser && !isCreator) return false;
      }
    }

    if (category === 'solicitudes') {
      const isReminder = Boolean(tag && tag.includes('req-remind'));
      const isStatusUpdate = data?.status === 'en_proceso' || data?.status === 'resuelto' ||
        (tag && (tag.includes('req-progress') || tag.includes('req-resolved')));
      const subName = normalizePushStr(liveUser?.displayName);
      const subDept = normalizePushStr(liveUser?.department);
      const assignName = normalizePushStr(data?.assignedTo);

      if (isReminder) {
        const isExactAssignedUser = Boolean(
          (targetUserId && uId === targetUserId) ||
          (data?.assignedToId && uId === data.assignedToId) ||
          (assignName && subName && (assignName === subName || assignName.includes(subName) || subName.includes(assignName))) ||
          (assignName && uEmail && (assignName === uEmail || assignName.includes(uEmail) || uEmail.includes(assignName))) ||
          (assignName && subDept && (assignName.includes(subDept) || subDept.includes(assignName)))
        );
        const isCreator = Boolean(
          (data?.requestedById && uId === data.requestedById) ||
          (data?.requestedByEmail && uEmail === data.requestedByEmail.toLowerCase().trim()) ||
          (data?.requestedBy && subName && (normalizePushStr(data.requestedBy) === subName || subName.includes(normalizePushStr(data.requestedBy))))
        );
        if (!isExactAssignedUser || (isCreator && assignName && !assignName.includes(subName))) {
          return false;
        }
      } else if (isStatusUpdate) {
        let isRequester = false;
        if (data?.requestedById && uId === data.requestedById) isRequester = true;
        if (!isRequester && data?.requestedByEmail && uEmail && uEmail === data.requestedByEmail.toLowerCase().trim()) isRequester = true;
        if (!isRequester && data?.requestedBy) {
          const reqName = normalizePushStr(data.requestedBy);
          if (subName && (reqName === subName || reqName.includes(subName) || subName.includes(reqName))) {
            isRequester = true;
          } else if (uEmail && (reqName === uEmail || reqName.includes(uEmail) || uEmail.includes(reqName))) {
            isRequester = true;
          }
        }
        if (!isRequester && !isAdminUser) return false;
      } else {
        const isTargetUser = Boolean(
          (targetUserId && uId === targetUserId) ||
          (data?.assignedToId && uId === data.assignedToId) ||
          (assignName && subName && (assignName === subName || assignName.includes(subName) || subName.includes(assignName))) ||
          (assignName && uEmail && (assignName === uEmail || assignName.includes(uEmail) || uEmail.includes(assignName))) ||
          (assignName && subDept && (assignName.includes(subDept) || subDept.includes(assignName)))
        );
        const isTechStaff = uRole === 'tecnico' || uRole === 'técnico' || uRole === 'mantenimiento';
        if (!isTargetUser && !isAdminUser && !isTechStaff) return false;
      }
    }

    return true;
  };

  const recipientUserIds = Array.from(new Set(
    (liveUsers || [])
      .filter((u: any) => u && u.id && shouldUserMatchAudience(u))
      .map((u: any) => String(u.id))
  ));

  if (recipientUserIds.length === 0) {
    return {
      sentCount: 0,
      queuedPushCount: 0,
      total: 0,
      persistedCount: 0,
      status: "no_eligible_recipients",
      notificationId: notifId
    };
  }

  const dispatchResult = await createAndDispatchNotification({
    recipientUserIds,
    eventType: String(category || 'general'),
    title: finalTitle,
    body: finalBody,
    url: safeUrl,
    referenceId: effectiveTag || notifId,
    tag: effectiveTag || `push-${notifTimestamp}`,
    excludeEndpoint
  });

  return {
    sentCount: 0,
    queuedPushCount: dispatchResult.notificationIds.length,
    total: dispatchResult.eligibleUserIds.length,
    persistedCount: dispatchResult.persistedCount,
    status: isWebPushConfigured ? "queued_async" : "persisted_vapid_missing",
    notificationId: notifId
  };
}

app.post("/api/push/subscribe", async (req, res) => {
  await ensureWebPushInitialized();
  const { subscription, user, userAgent, deviceLabel } = req.body || {};
  if (!subscription || !subscription.endpoint || typeof subscription.endpoint !== 'string') {
    return res.status(400).json({ error: "Missing push subscription endpoint" });
  }
  const resolvedActor = await resolveRequestActorServer(req);
  const authoritativeUser = resolvedActor || (user?.id ? await resolveAuthoritativeUserServer(String(user.id)) : null);
  const userId = authoritativeUser?.id ? String(authoritativeUser.id) : (user?.id ? String(user.id) : null);
  if (!userId) {
    return res.status(401).json({ error: "Autenticación requerida para registrar notificaciones en este dispositivo." });
  }

  const p256dh = String(subscription?.keys?.p256dh || '').trim() || null;
  const auth = String(subscription?.keys?.auth || '').trim() || null;
  const safeUa = String(userAgent || req.headers['user-agent'] || '').slice(0, 400);
  const safeLabel = String(deviceLabel || 'Dispositivo').slice(0, 120);
  const subId = `ps-${crypto.createHash('sha256').update(subscription.endpoint).digest('hex').slice(0, 20)}`;

  const store = getCachedData();
  if (!Array.isArray(store.pushSubscriptions)) {
    store.pushSubscriptions = [];
  }
  store.pushSubscriptions = store.pushSubscriptions.filter((s: any) => s && s.endpoint !== subscription.endpoint);
  store.pushSubscriptions.push({
    ...subscription,
    id: subId,
    user: authoritativeUser || user || { id: userId },
    userId,
    userAgent: safeUa,
    deviceLabel: safeLabel,
    isActive: true,
    updatedAt: Date.now()
  });

  if (pgPool) {
    try {
      await pgPool.query(
        `INSERT INTO push_subscriptions (endpoint, id, subscription, user_data, user_id, p256dh, auth, user_agent, device_label, is_active, created_at, last_seen_at, updated_at)
         VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6, $7, $8, $9, TRUE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
         ON CONFLICT (endpoint)
         DO UPDATE SET
           id = EXCLUDED.id,
           subscription = EXCLUDED.subscription,
           user_data = EXCLUDED.user_data,
           user_id = EXCLUDED.user_id,
           p256dh = EXCLUDED.p256dh,
           auth = EXCLUDED.auth,
           user_agent = EXCLUDED.user_agent,
           device_label = EXCLUDED.device_label,
           is_active = TRUE,
           last_seen_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP`,
        [
          subscription.endpoint,
          subId,
          JSON.stringify(subscription),
          authoritativeUser ? JSON.stringify({
            id: authoritativeUser.id,
            email: authoritativeUser.email,
            displayName: authoritativeUser.displayName,
            role: authoritativeUser.role,
            department: authoritativeUser.department,
            notificaciones_activas: authoritativeUser.notificaciones_activas,
            permissions: authoritativeUser.permissions
          }) : (user ? JSON.stringify(user) : null),
          userId,
          p256dh,
          auth,
          safeUa,
          safeLabel
        ]
      );
    } catch (pgErr) {
      console.warn('[PostgreSQL] Notice persisting push subscription:', (pgErr as any)?.message || pgErr);
    }
  }

  scheduleSaveToDisk();
  res.json({ status: "subscribed", active: true, total: store.pushSubscriptions.filter((s: any) => s?.isActive !== false).length });
});

app.delete("/api/push/unsubscribe", async (req, res) => {
  const endpoint = String(req.body?.endpoint || req.query?.endpoint || '').trim();
  const actor = await resolveRequestActorServer(req);
  if (!endpoint) {
    return res.status(400).json({ error: "endpoint requerido" });
  }
  const store = getCachedData();
  store.pushSubscriptions = (store.pushSubscriptions || []).map((s: any) => {
    if (!s || s.endpoint !== endpoint) return s;
    if (actor?.id && s.userId && s.userId !== actor.id) return s;
    return { ...s, isActive: false, userId: null, user: null, updatedAt: Date.now() };
  });

  if (pgPool) {
    try {
      if (actor?.id) {
        await pgPool.query(
          `UPDATE push_subscriptions
           SET is_active = FALSE, user_id = NULL, user_data = NULL, updated_at = CURRENT_TIMESTAMP
           WHERE endpoint = $1 AND (user_id = $2 OR user_id IS NULL)`,
          [endpoint, String(actor.id)]
        );
      } else {
        await pgPool.query(
          `UPDATE push_subscriptions
           SET is_active = FALSE, user_id = NULL, user_data = NULL, updated_at = CURRENT_TIMESTAMP
           WHERE endpoint = $1`,
          [endpoint]
        );
      }
    } catch (err) {
      console.warn('[Push] Error unsubscribing endpoint:', (err as any)?.message || err);
    }
  }
  scheduleSaveToDisk();
  res.json({ ok: true, status: "unsubscribed" });
});

app.get("/api/push/subscribers-count", (req, res) => {
  const store = getCachedData();
  const subscriptions = (store.pushSubscriptions || []).filter((s: any) => s && s.isActive !== false);
  res.json({ count: subscriptions.length });
});

app.post("/api/push/check-subscription", async (req, res) => {
  const { endpoint } = req.body || {};
  const actor = await resolveRequestActorServer(req);
  const store = getCachedData();
  const subscriptions = (store.pushSubscriptions || []).filter((s: any) => s && s.isActive !== false);
  let isSubscribed = Boolean(endpoint && subscriptions.some((s: any) => s.endpoint === endpoint && (!actor?.id || s.userId === actor.id || s.user?.id === actor.id)));
  let totalSubscribers = subscriptions.length;
  if (pgPool && endpoint) {
    try {
      const q = actor?.id
        ? await pgPool.query('SELECT 1 FROM push_subscriptions WHERE endpoint = $1 AND user_id = $2 AND is_active = TRUE LIMIT 1', [endpoint, String(actor.id)])
        : await pgPool.query('SELECT 1 FROM push_subscriptions WHERE endpoint = $1 AND is_active = TRUE LIMIT 1', [endpoint]);
      isSubscribed = Boolean(q.rows && q.rows.length > 0);
      const countQ = await pgPool.query('SELECT COUNT(*)::int AS cnt FROM push_subscriptions WHERE is_active = TRUE');
      totalSubscribers = Number(countQ.rows?.[0]?.cnt || totalSubscribers);
    } catch {}
  }
  res.json({
    subscribed: isSubscribed,
    configured: await ensureWebPushInitialized(),
    totalSubscribers
  });
});

app.post("/api/push/ack", async (req, res) => {
  const actor = await resolveRequestActorServer(req);
  if (!actor || !actor.id) {
    return res.status(401).json({ error: "Autenticación requerida" });
  }
  const idsRaw = Array.isArray(req.body?.notificationIds) ? req.body.notificationIds : [];
  const ids = idsRaw.map((x: any) => String(x || '').trim()).filter(Boolean).slice(0, 100);
  if (ids.length === 0) return res.json({ ok: true, updated: 0 });
  if (pgPool) {
    try {
      const upd = await pgPool.query(
        `UPDATE push_delivery_queue
         SET status = 'delivered', delivered_at = CURRENT_TIMESTAMP
         WHERE user_id = $1 AND notification_id = ANY($2::text[]) AND status IN ('pending', 'sent')`,
        [String(actor.id), ids]
      );
      return res.json({ ok: true, updated: upd.rowCount || 0 });
    } catch (err) {
      return res.status(500).json({ ok: false, error: 'Error confirmando entrega' });
    }
  }
  return res.json({ ok: true, updated: 0 });
});

async function handleGetPendingPushNotifications(req: express.Request, res: express.Response) {
  res.setHeader('Cache-Control', 'no-store');
  const actor = await resolveRequestActorServer(req);
  if (!actor || !actor.id) {
    return res.status(401).json({ error: "Autenticación requerida", notifications: [] });
  }
  const sevenDaysAgo = new Date(Date.now() - PUSH_TTL_SECONDS * 1000);
  const results: any[] = [];

  if (pgPool) {
    try {
      const q = await pgPool.query(
        `SELECT notification_id, event_type, event_id, title, body, url, tag, status, created_at
         FROM push_delivery_queue
         WHERE user_id = $1
           AND status IN ('pending', 'sent')
           AND created_at >= $2
         ORDER BY created_at ASC
         LIMIT 50`,
        [String(actor.id), sevenDaysAgo]
      );
      for (const r of q.rows || []) {
        if (!canUserReceiveNotification(actor, String(r.event_type || ''))) continue;
        const resolvedTag = r.event_id || r.tag || `notif-${r.notification_id}`;
        results.push({
          id: r.notification_id,
          eventId: resolvedTag,
          category: r.event_type,
          title: r.title,
          body: r.body,
          url: sanitizeRelativePushUrlServer(r.url, '/'),
          tag: resolvedTag,
          timestamp: r.created_at ? new Date(r.created_at).getTime() : Date.now(),
          createdAt: r.created_at
        });
      }
      return res.json({ notifications: results });
    } catch (e) {
      console.warn('[PostgreSQL] Error querying push_delivery_queue:', e);
    }
  }

  return res.json({ notifications: results });
}

app.get("/api/push/pending", handleGetPendingPushNotifications);
app.get("/api/notifications/pending", handleGetPendingPushNotifications);

const memoryStoredFiles = new Map<string, { id: string; originalName: string; mimeType: string; fileSize: number; fileData: Buffer; checksum: string; createdAt: string }>();

function dataUriToBufferServer(input: string, fallbackMime: string = 'application/octet-stream'): { buffer: Buffer; mimeType: string } | null {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;
  const match = /^data:([^;]+);base64,(.+)$/s.exec(trimmed);
  if (match) {
    const mimeType = match[1] || fallbackMime;
    const buffer = Buffer.from(match[2], 'base64');
    return buffer.length > 0 ? { buffer, mimeType } : null;
  }
  const cleanB64 = trimmed.includes(',') ? trimmed.split(',')[1] : trimmed;
  try {
    const buffer = Buffer.from(cleanB64, 'base64');
    return buffer.length > 0 ? { buffer, mimeType: fallbackMime } : null;
  } catch {
    return null;
  }
}

const DOCUMENT_PDF_CACHE_MAX = 25;
const PDF_DISK_CACHE_DIR = path.join('/tmp', 'pdf-cache');
const documentPdfMemoryCache = new Map<string, { pdfBuffer: Buffer; hash: string }>();

function ensurePdfDiskCacheDir() {
  try {
    if (!fs.existsSync(PDF_DISK_CACHE_DIR)) {
      fs.mkdirSync(PDF_DISK_CACHE_DIR, { recursive: true });
    }
  } catch {}
}

function safeCacheFilePrefix(rawId: string): string {
  return String(rawId || 'doc').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
}

function getPdfDiskCachePath(cacheKey: string, docId: string): string {
  const hash = crypto.createHash('sha256').update(cacheKey).digest('hex').slice(0, 24);
  return path.join(PDF_DISK_CACHE_DIR, `${safeCacheFilePrefix(docId)}__${hash}.pdf`);
}

function prunePdfDiskCache() {
  try {
    ensurePdfDiskCacheDir();
    const files = fs.readdirSync(PDF_DISK_CACHE_DIR)
      .filter((f) => f.toLowerCase().endsWith('.pdf'))
      .map((f) => {
        const fullPath = path.join(PDF_DISK_CACHE_DIR, f);
        try {
          const st = fs.statSync(fullPath);
          return { fullPath, mtimeMs: st.mtimeMs || st.ctimeMs || 0 };
        } catch {
          return null;
        }
      })
      .filter((x): x is { fullPath: string; mtimeMs: number } => Boolean(x))
      .sort((a, b) => a.mtimeMs - b.mtimeMs);

    while (files.length > DOCUMENT_PDF_CACHE_MAX) {
      const oldest = files.shift();
      if (oldest) {
        try { fs.unlinkSync(oldest.fullPath); } catch {}
      }
    }
  } catch {}
}

function readPdfFromDiskCache(cacheKey: string, docId: string): Buffer | null {
  try {
    const filePath = getPdfDiskCachePath(cacheKey, docId);
    if (!fs.existsSync(filePath)) return null;
    const buf = fs.readFileSync(filePath);
    if (!buf || buf.length <= 0) return null;
    try {
      const now = new Date();
      fs.utimesSync(filePath, now, now);
    } catch {}
    return buf;
  } catch {
    return null;
  }
}

function writePdfToDiskCache(cacheKey: string, docId: string, pdfBuffer: Buffer) {
  if (!pdfBuffer || pdfBuffer.length <= 0) return;
  try {
    ensurePdfDiskCacheDir();
    const filePath = getPdfDiskCachePath(cacheKey, docId);
    const tmpPath = `${filePath}.tmp.${crypto.randomUUID()}`;
    fs.writeFileSync(tmpPath, pdfBuffer);
    fs.renameSync(tmpPath, filePath);
    prunePdfDiskCache();
  } catch {}
}

function clearFilePreviewCaches(fileId: string) {
  if (!fileId) return;
  const candidateIds = new Set<string>([fileId]);
  documentPdfMemoryCache.delete(fileId);
  if (fileId.startsWith('sf-master-')) {
    const base = fileId.slice('sf-master-'.length);
    candidateIds.add(base);
    candidateIds.add(`sf-${base}`);
    documentPdfMemoryCache.delete(base);
    documentPdfMemoryCache.delete(`sf-${base}`);
  } else if (fileId.startsWith('sf-')) {
    const base = fileId.slice('sf-'.length);
    candidateIds.add(base);
    candidateIds.add(`sf-master-${base}`);
    documentPdfMemoryCache.delete(base);
    documentPdfMemoryCache.delete(`sf-master-${base}`);
  } else {
    candidateIds.add(`sf-${fileId}`);
    candidateIds.add(`sf-master-${fileId}`);
    documentPdfMemoryCache.delete(`sf-${fileId}`);
    documentPdfMemoryCache.delete(`sf-master-${fileId}`);
  }

  try {
    if (fs.existsSync(PDF_DISK_CACHE_DIR)) {
      const prefixes = Array.from(candidateIds).map((cid) => `${safeCacheFilePrefix(cid)}__`);
      for (const f of fs.readdirSync(PDF_DISK_CACHE_DIR)) {
        if (prefixes.some((p) => f.startsWith(p))) {
          try { fs.unlinkSync(path.join(PDF_DISK_CACHE_DIR, f)); } catch {}
        }
      }
    }
  } catch {}
}

async function generateImageThumbnailBufferServer(buffer: Buffer, mimeType: string): Promise<Buffer | null> {
  const lowerMime = String(mimeType || '').toLowerCase();
  if (!lowerMime.startsWith('image/') || lowerMime.includes('svg') || lowerMime.includes('gif')) {
    return null;
  }
  try {
    return await sharp(buffer)
      .rotate()
      .resize(320, 320, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 78 })
      .toBuffer();
  } catch {
    return null;
  }
}

async function upsertStoredFileBinaryServer(
  fileId: string,
  buffer: Buffer,
  originalName: string,
  mimeType: string,
  dbClient?: pg.PoolClient,
  options?: { entityType?: string; entityId?: string }
): Promise<{ id: string; checksum: string; fileSize: number; byte_size: number; updated_at: string; mimeType: string; version: number }> {
  if (!buffer || !Buffer.isBuffer(buffer) || buffer.length <= 0) {
    throw new Error('Archivo binario vacío o inválido (0 bytes)');
  }
  const checksum = crypto.createHash('sha256').update(buffer).digest('hex');
  const safeName = String(originalName || `${fileId}`).slice(0, 255);
  const safeMime = String(mimeType || 'application/octet-stream').slice(0, 160);
  const fileSize = buffer.length;
  const thumbBuffer = await generateImageThumbnailBufferServer(buffer, safeMime);
  const entityType = options?.entityType ? String(options.entityType).slice(0, 80) : null;
  const entityId = options?.entityId ? String(options.entityId).slice(0, 160) : null;
  let verifiedByteSize = fileSize;
  let verifiedUpdatedAt = new Date().toISOString();
  let verifiedVersion = 1;

  const executeInsert = async (runner: pg.PoolClient) => {
    const q = await runner.query(
      `INSERT INTO stored_files (id, original_name, mime_type, file_size, file_data, checksum, thumbnail_data, preview_pdf, preview_hash, entity_type, entity_id, version, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, NULL, $8, $9, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT (id) DO UPDATE SET
         original_name = EXCLUDED.original_name,
         mime_type = EXCLUDED.mime_type,
         file_size = EXCLUDED.file_size,
         file_data = EXCLUDED.file_data,
         checksum = EXCLUDED.checksum,
         thumbnail_data = EXCLUDED.thumbnail_data,
         preview_pdf = NULL,
         preview_hash = NULL,
         entity_type = COALESCE(EXCLUDED.entity_type, stored_files.entity_type),
         entity_id = COALESCE(EXCLUDED.entity_id, stored_files.entity_id),
         version = COALESCE(stored_files.version, 1) + 1,
         updated_at = CURRENT_TIMESTAMP
       RETURNING id, octet_length(file_data) AS byte_size, updated_at, version`,
      [fileId, safeName, safeMime, fileSize, buffer, checksum, thumbBuffer, entityType, entityId]
    );
    const row = q.rows?.[0];
    const byteSize = Number(row?.byte_size || 0);
    if (!row || !Number.isFinite(byteSize) || byteSize <= 0 || byteSize !== fileSize) {
      throw new Error(`Verificación BYTEA falló en PostgreSQL (esperado=${fileSize} bytes, confirmado=${byteSize} bytes)`);
    }
    verifiedByteSize = byteSize;
    verifiedUpdatedAt = row.updated_at ? new Date(row.updated_at).toISOString() : verifiedUpdatedAt;
    verifiedVersion = Number(row.version || 1);

    // Sincronizar también en tablas dedicadas document_blobs + document_versions usando SAVEPOINT
    // para que cualquier advertencia secundaria NUNCA aborte la transacción principal (25P02).
    const savepointName = 'sp_doc_blobs_sync';
    let hasSavepoint = false;
    try {
      await runner.query(`SAVEPOINT ${savepointName}`);
      hasSavepoint = true;
      const blobQ = await runner.query(
        `INSERT INTO document_blobs (file_id, file_data, mime_type, size_bytes, sha256, original_filename, version, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP)
         ON CONFLICT (file_id) DO UPDATE SET
           file_data = EXCLUDED.file_data,
           mime_type = EXCLUDED.mime_type,
           size_bytes = EXCLUDED.size_bytes,
           sha256 = EXCLUDED.sha256,
           original_filename = EXCLUDED.original_filename,
           version = GREATEST(COALESCE(document_blobs.version, 0) + 1, EXCLUDED.version),
           updated_at = CURRENT_TIMESTAMP
         RETURNING version, updated_at, OCTET_LENGTH(file_data) AS byte_size`,
        [fileId, buffer, safeMime, fileSize, checksum, safeName, verifiedVersion]
      );
      const blobRow = blobQ.rows?.[0];
      const blobByteSize = Number(blobRow?.byte_size || 0);
      if (blobByteSize > 0 && blobByteSize === fileSize) {
        verifiedByteSize = blobByteSize;
      }
      const blobVer = Number(blobRow?.version || verifiedVersion);
      verifiedVersion = Math.max(verifiedVersion, blobVer);
      if (blobRow?.updated_at) {
        verifiedUpdatedAt = new Date(blobRow.updated_at).toISOString();
      }
      await runner.query(
        `INSERT INTO document_versions (file_id, version, file_data, mime_type, size_bytes, sha256, original_filename, source, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_TIMESTAMP)`,
        [fileId, verifiedVersion, buffer, safeMime, fileSize, checksum, safeName, entityType || 'upload']
      );
      await runner.query(`RELEASE SAVEPOINT ${savepointName}`);
      hasSavepoint = false;
    } catch (blobErr: any) {
      if (hasSavepoint) {
        try { await runner.query(`ROLLBACK TO SAVEPOINT ${savepointName}`); } catch {}
        try { await runner.query(`RELEASE SAVEPOINT ${savepointName}`); } catch {}
      }
      console.error('[PostgreSQL] Error sincronizando document_blobs/document_versions:', {
        fileId,
        code: blobErr?.code,
        detail: blobErr?.detail,
        message: blobErr?.message || blobErr
      });
    }
  };

  if (dbClient) {
    await executeInsert(dbClient);
  } else if (pgPool) {
    const client = await pgPool.connect();
    try {
      await client.query('BEGIN');
      await executeInsert(client);
      await client.query('COMMIT');
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch {}
      throw err;
    } finally {
      client.release();
    }
  }

  clearFilePreviewCaches(fileId);

  memoryStoredFiles.set(fileId, {
    id: fileId,
    originalName: safeName,
    mimeType: safeMime,
    fileSize: verifiedByteSize,
    fileData: buffer,
    checksum,
    createdAt: verifiedUpdatedAt
  });

  return { id: fileId, checksum, fileSize: verifiedByteSize, byte_size: verifiedByteSize, updated_at: verifiedUpdatedAt, mimeType: safeMime, version: verifiedVersion };
}

async function persistInlinePhotoListToStoredFilesServer(
  prefix: string,
  photos: any,
  dbClient?: pg.PoolClient
): Promise<string[]> {
  if (!Array.isArray(photos)) return [];
  const out: string[] = [];
  for (let i = 0; i < photos.length; i++) {
    const raw = photos[i];
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.includes('cached_in_db')) continue;
    if (trimmed.startsWith('data:image/')) {
      const parsed = dataUriToBufferServer(trimmed, 'image/jpeg');
      if (parsed) {
        const hashSuffix = crypto.createHash('sha1').update(parsed.buffer).digest('hex').slice(0, 12);
        const sfId = `sf-${prefix}-${hashSuffix}`;
        const ext = parsed.mimeType.includes('png') ? 'png' : parsed.mimeType.includes('webp') ? 'webp' : 'jpg';
        try {
          await upsertStoredFileBinaryServer(sfId, parsed.buffer, `${sfId}.${ext}`, parsed.mimeType, dbClient);
          out.push(`/api/files/${sfId}/view`);
          continue;
        } catch (err) {
          console.warn('[stored_files] Error persisting photo buffer:', (err as any)?.message || err);
        }
      }
    }
    out.push(trimmed);
  }
  return Array.from(new Set(out));
}

async function getAllUsersAuthoritativeServer(): Promise<any[]> {
  const store = getCachedData();
  if (pgPool) {
    try {
      const q = await pgPool.query('SELECT id, data, role, email, notificaciones_activas FROM users');
      if (q.rows && q.rows.length > 0) {
        return q.rows
          .map((r: any) =>
            r?.data && typeof r.data === 'object'
              ? {
                  ...r.data,
                  id: r.data.id || r.id,
                  role: r.data.role || r.role,
                  email: r.data.email || r.email,
                  notificaciones_activas:
                    r.notificaciones_activas !== undefined ? r.notificaciones_activas : (r.data.notificaciones_activas !== false)
                }
              : null
          )
          .filter(Boolean);
      }
    } catch {}
  }
  return Array.isArray(store.users) ? store.users : [];
}

async function resolveTargetUserIdsForTaskServer(task: any, excludeUserId?: string): Promise<string[]> {
  const allUsers = await getAllUsersAuthoritativeServer();
  const ids = new Set<string>();
  const rawIds = Array.isArray(task?.assignedToIds)
    ? task.assignedToIds
    : (task?.assignedToId ? [task.assignedToId] : []);
  for (const x of rawIds) {
    const clean = String(x || '').trim();
    if (clean) ids.add(clean);
  }
  const rawNames = Array.isArray(task?.assignedToNames)
    ? task.assignedToNames
    : (task?.assignedToName ? String(task.assignedToName).split(',') : []);
  const cleanNames = rawNames.map((n: any) => normalizeExactFullNameServer(n)).filter((n: string) => n && !isGeneralTeamLabelServer(n));

  for (const u of allUsers) {
    if (!u || !u.id) continue;
    const uNorm = normalizeExactFullNameServer(u.displayName || u.name);
    if (cleanNames.length > 0 && uNorm && cleanNames.includes(uNorm)) {
      ids.add(String(u.id));
    }
  }

  // Si es tarea general ("Todo el equipo") sin destinatarios específicos, notificar al personal técnico/operativo
  if (ids.size === 0 && isGeneralTeamLabelServer(task?.assignedToName)) {
    for (const u of allUsers) {
      if (u && u.id) ids.add(String(u.id));
    }
  }

  if (excludeUserId) ids.delete(String(excludeUserId).trim());
  return Array.from(ids);
}

async function getAdminUserIdsServer(excludeUserId?: string): Promise<string[]> {
  const allUsers = await getAllUsersAuthoritativeServer();
  const ids = allUsers.filter((u: any) => u && u.id && isAdminUserServer(u)).map((u: any) => String(u.id));
  const unique = new Set(ids);
  if (excludeUserId && unique.size > 1) {
    unique.delete(String(excludeUserId).trim());
  }
  return Array.from(unique);
}

async function insertTaskAuditLogServer(params: {
  taskId: string;
  userId?: string | null;
  userName?: string | null;
  action: 'creada' | 'iniciada' | 'fecha_pospuesta' | 'cerrada' | 'reabierta' | 'editada' | 'aprobada' | 'devuelta';
  details?: Record<string, any>;
  dbClient?: pg.PoolClient;
}): Promise<any> {
  const entry = {
    id: `tlog-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    taskId: String(params.taskId),
    userId: params.userId ? String(params.userId) : null,
    userName: params.userName ? String(params.userName) : 'Sistema',
    action: params.action,
    details: params.details || {},
    createdAt: new Date().toISOString()
  };

  const store = getCachedData();
  if (!Array.isArray(store.taskAuditLogs)) store.taskAuditLogs = [];
  store.taskAuditLogs.unshift(entry);
  if (store.taskAuditLogs.length > 2000) store.taskAuditLogs = store.taskAuditLogs.slice(0, 2000);

  const runner = params.dbClient || pgPool;
  if (runner) {
    try {
      await runner.query(
        `INSERT INTO task_audit_logs (id, task_id, user_id, user_name, action, details, created_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, CURRENT_TIMESTAMP)`,
        [entry.id, entry.taskId, entry.userId, entry.userName, entry.action, JSON.stringify(entry.details)]
      );
    } catch (err) {
      console.warn('[PostgreSQL] Error inserting task_audit_logs:', (err as any)?.message || err);
    }
  }
  return entry;
}

async function createNotificationsForUsersServer(params: {
  userIds: string[];
  type: string;
  title: string;
  message: string;
  referenceId?: string | null;
  sseClientId?: any;
  dbClient?: pg.PoolClient;
  skipPermissionCheck?: boolean;
  url?: string;
}): Promise<any[]> {
  const uniqueUserIdsRaw = Array.from(new Set((params.userIds || []).map((id) => String(id || '').trim()).filter(Boolean)));
  if (uniqueUserIdsRaw.length === 0) return [];

  let uniqueUserIds = uniqueUserIdsRaw;
  if (!params.skipPermissionCheck) {
    const allUsers = await getAllUsersAuthoritativeServer();
    const userMap = new Map<string, any>();
    for (const u of allUsers) {
      if (u && u.id) userMap.set(String(u.id), u);
    }
    uniqueUserIds = uniqueUserIdsRaw.filter((uid) => {
      const u = userMap.get(uid);
      return u ? canUserReceiveNotification(u, params.type) : false;
    });
    if (uniqueUserIds.length === 0) return [];
  }

  const createdList: any[] = [];
  const store = getCachedData();
  if (!Array.isArray(store.notifications)) store.notifications = [];
  const runner = params.dbClient || pgPool;

  for (const uId of uniqueUserIds) {
    const refId = params.referenceId ? String(params.referenceId) : null;
    if (refId) {
      const existingInMem = store.notifications.some(
        (n: any) => n && n.userId === uId && n.referenceId === refId
      );
      if (existingInMem) continue;
      if (runner) {
        try {
          const dupQ = await runner.query(
            `SELECT id FROM notifications WHERE user_id = $1 AND reference_id = $2 LIMIT 1`,
            [uId, refId]
          );
          if (dupQ.rows && dupQ.rows.length > 0) continue;
        } catch {}
      }
    }

    const notif = {
      id: `notif-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      userId: uId,
      type: String(params.type || 'info'),
      title: String(params.title || 'Notificación'),
      message: String(params.message || ''),
      body: String(params.message || ''),
      referenceId: refId,
      isRead: false,
      createdAt: new Date().toISOString()
    };
    store.notifications.unshift(notif);
    createdList.push(notif);

    if (runner) {
      try {
        await runner.query(
          `INSERT INTO notifications (id, user_id, type, title, message, reference_id, is_read, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, FALSE, CURRENT_TIMESTAMP)`,
          [notif.id, notif.userId, notif.type, notif.title, notif.message, notif.referenceId]
        );
      } catch (err) {
        console.warn('[PostgreSQL] Error inserting notification:', (err as any)?.message || err);
      }
    }
  }

  if (createdList.length === 0) return [];

  if (store.notifications.length > 1000) {
    store.notifications = store.notifications.slice(0, 1000);
  }

  broadcastSse({
    type: 'notification_created',
    targetUserIds: uniqueUserIds,
    notificationType: params.type,
    referenceId: params.referenceId || null,
    title: params.title,
    message: params.message,
    notifications: createdList,
    clientId: params.sseClientId || null,
    time: Date.now()
  });

  // Si un llamador directo (ej. ronda completada, tarea asignada) invocó esta función sin skipPermissionCheck,
  // encolamos y despachamos Web Push 1:1 para los mismos usuarios elegibles.
  if (!params.skipPermissionCheck) {
    const inferredUrl = sanitizeRelativePushUrlServer(
      params.url ||
        (String(params.type).includes('round')
          ? '/?tab=rondas'
          : String(params.type).includes('task') && params.referenceId
          ? `/?tab=tareas&taskId=${encodeURIComponent(String(params.referenceId))}`
          : String(params.type).includes('request')
          ? '/?tab=solicitudes'
          : '/?tab=dashboard'),
      '/?tab=dashboard'
    );
    for (const notif of createdList) {
      void enqueueAndSendPushForUserServer({
        notificationId: notif.id,
        userId: notif.userId,
        eventType: String(params.type || 'info'),
        title: notif.title,
        body: notif.message,
        url: inferredUrl,
        tag: `notif-${notif.id}`
      }).catch(() => {});
    }
  }

  return createdList;
}

app.get("/api/notifications", async (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  const reqUserId = String(req.query.userId || req.headers['x-user-id'] || '').trim();
  const unreadOnly = req.query.unreadOnly === 'true' || req.query.unreadOnly === '1';
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));

  if (pgPool && reqUserId) {
    try {
      const q = unreadOnly
        ? await pgPool.query(
            `SELECT id, user_id, type, title, message, reference_id, is_read, created_at
             FROM notifications
             WHERE user_id = $1 AND is_read = FALSE
             ORDER BY created_at DESC
             LIMIT $2`,
            [reqUserId, limit]
          )
        : await pgPool.query(
            `SELECT id, user_id, type, title, message, reference_id, is_read, created_at
             FROM notifications
             WHERE user_id = $1
             ORDER BY created_at DESC
             LIMIT $2`,
            [reqUserId, limit]
          );
      const countRes = await pgPool.query(
        `SELECT COUNT(*)::int AS unread_count FROM notifications WHERE user_id = $1 AND is_read = FALSE`,
        [reqUserId]
      );
      const list = (q.rows || []).map((r: any) => ({
        id: r.id,
        userId: r.user_id,
        type: r.type,
        title: r.title,
        message: r.message,
        body: r.message,
        referenceId: r.reference_id,
        isRead: Boolean(r.is_read),
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString()
      }));
      return res.json({
        notifications: list,
        unreadCount: Number(countRes.rows[0]?.unread_count || 0)
      });
    } catch (e) {
      console.warn('[PostgreSQL] Error listing /api/notifications:', e);
    }
  }

  const store = getCachedData();
  const all = Array.isArray(store.notifications) ? store.notifications : [];
  const filtered = reqUserId ? all.filter((n: any) => n && n.userId === reqUserId) : all;
  const unreadCount = filtered.filter((n: any) => !n.isRead).length;
  const items = (unreadOnly ? filtered.filter((n: any) => !n.isRead) : filtered).slice(0, limit);
  res.json({ notifications: items, unreadCount });
});

app.patch("/api/notifications/:id/read", async (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  const { id } = req.params;
  const reqUserId = String(req.body?.userId || req.query.userId || req.headers['x-user-id'] || '').trim();
  const store = getCachedData();
  if (Array.isArray(store.notifications)) {
    store.notifications = store.notifications.map((n: any) =>
      n && n.id === id && (!reqUserId || n.userId === reqUserId) ? { ...n, isRead: true } : n
    );
  }
  if (pgPool) {
    try {
      if (reqUserId) {
        await pgPool.query(`UPDATE notifications SET is_read = TRUE WHERE id = $1 AND user_id = $2`, [id, reqUserId]);
      } else {
        await pgPool.query(`UPDATE notifications SET is_read = TRUE WHERE id = $1`, [id]);
      }
    } catch (err) {
      console.warn('[PostgreSQL] Error marking notification read:', (err as any)?.message || err);
    }
  }
  scheduleSaveToDisk();
  broadcastSse({ type: 'notification_updated', notificationId: id, userId: reqUserId || null, time: Date.now() });
  res.json({ status: 'ok', id });
});

app.post("/api/notifications/read-all", async (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  const reqUserId = String(req.body?.userId || req.query.userId || req.headers['x-user-id'] || '').trim();
  if (!reqUserId) {
    return res.status(400).json({ error: 'userId is required' });
  }
  const store = getCachedData();
  if (Array.isArray(store.notifications)) {
    store.notifications = store.notifications.map((n: any) =>
      n && n.userId === reqUserId ? { ...n, isRead: true } : n
    );
  }
  if (pgPool) {
    try {
      await pgPool.query(`UPDATE notifications SET is_read = TRUE WHERE user_id = $1 AND is_read = FALSE`, [reqUserId]);
    } catch (err) {
      console.warn('[PostgreSQL] Error marking all notifications read:', (err as any)?.message || err);
    }
  }
  scheduleSaveToDisk();
  broadcastSse({ type: 'notification_updated', userId: reqUserId, allRead: true, time: Date.now() });
  res.json({ status: 'ok', userId: reqUserId });
});

app.delete("/api/notifications/:id", async (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  const { id } = req.params;
  const reqUserId = String(req.body?.userId || req.query.userId || req.headers['x-user-id'] || '').trim();
  const store = getCachedData();
  if (Array.isArray(store.notifications)) {
    store.notifications = store.notifications.filter(
      (n: any) => !(n && n.id === id && (!reqUserId || n.userId === reqUserId))
    );
  }
  if (pgPool) {
    try {
      if (reqUserId) {
        await pgPool.query(`DELETE FROM notifications WHERE id = $1 AND user_id = $2`, [id, reqUserId]);
      } else {
        await pgPool.query(`DELETE FROM notifications WHERE id = $1`, [id]);
      }
    } catch (err) {
      console.warn('[PostgreSQL] Error deleting notification:', (err as any)?.message || err);
    }
  }
  scheduleSaveToDisk();
  broadcastSse({ type: 'notification_updated', notificationId: id, userId: reqUserId || null, deleted: true, time: Date.now() });
  res.json({ status: 'ok', id });
});

app.post("/api/push/send", async (req, res) => {
  const result = await dispatchPushNotificationServer(req.body || {});
  res.json(result);
});

app.post("/api/push/test", async (req, res) => {
  const configured = await ensureWebPushInitialized();
  const actor = await resolveRequestActorServer(req);
  const bodyUserId = req.body?.user?.id ? String(req.body.user.id).trim() : '';
  const targetUser = actor || (bodyUserId ? await resolveAuthoritativeUserServer(bodyUserId) : null);
  if (!targetUser || !targetUser.id) {
    return res.status(401).json({ ok: false, error: "Inicia sesión para enviar una notificación de prueba a tu dispositivo." });
  }

  if (!configured) {
    return res.status(503).json({
      ok: false,
      code: 'VAPID_NOT_CONFIGURED',
      error: 'Web Push no está configurado en el servidor (faltan VAPID_PUBLIC_KEY y VAPID_PRIVATE_KEY en Coolify).'
    });
  }

  const endpointFilter = typeof req.body?.endpoint === 'string' && req.body.endpoint.trim()
    ? req.body.endpoint.trim()
    : '';
  const { delaySeconds } = req.body || {};
  const delayMs = typeof delaySeconds === 'number' && delaySeconds > 0 && delaySeconds <= 30 ? delaySeconds * 1000 : 0;

  const sendTestToCurrentUser = async () => {
    let userSubs: any[] = [];
    if (pgPool) {
      const q = endpointFilter
        ? await pgPool.query(
            `SELECT endpoint, subscription, p256dh, auth FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2 AND is_active = TRUE`,
            [String(targetUser.id), endpointFilter]
          )
        : await pgPool.query(
            `SELECT endpoint, subscription, p256dh, auth FROM push_subscriptions WHERE user_id = $1 AND is_active = TRUE`,
            [String(targetUser.id)]
          );
      userSubs = q.rows || [];
    } else {
      const store = getCachedData();
      userSubs = (store.pushSubscriptions || []).filter((s: any) =>
        s && s.isActive !== false && String(s.userId || s.user?.id || '') === String(targetUser.id) &&
        (!endpointFilter || s.endpoint === endpointFilter)
      );
    }

    const notifId = `test-${Date.now()}`;
    const payload = JSON.stringify({
      id: notifId,
      notificationId: notifId,
      title: '🔔 Notificación de prueba',
      body: `Hola ${targetUser.displayName || targetUser.name || ''}, las alertas Push están activas en este dispositivo.`.trim(),
      icon: '/pwa-192x192.png',
      badge: '/pwa-192x192.png',
      tag: `notif-${notifId}`,
      url: '/?tab=dashboard',
      timestamp: Date.now(),
      data: { isTest: true, id: notifId, url: '/?tab=dashboard' }
    });

    let sentCount = 0;
    for (const subRow of userSubs) {
      const endpoint = String(subRow.endpoint || '');
      const keys = subRow.subscription?.keys || subRow.keys || (subRow.p256dh && subRow.auth ? { p256dh: subRow.p256dh, auth: subRow.auth } : null);
      if (!endpoint || !keys) continue;
      try {
        await webpush.sendNotification({ endpoint, keys }, payload, { TTL: PUSH_TTL_SECONDS, urgency: 'high' });
        sentCount++;
      } catch (err: any) {
        if (err?.statusCode === 404 || err?.statusCode === 410) {
          if (pgPool) {
            pgPool.query(`UPDATE push_subscriptions SET is_active = FALSE, updated_at = CURRENT_TIMESTAMP WHERE endpoint = $1`, [endpoint]).catch(() => {});
          }
        }
      }
    }
    return sentCount;
  };

  if (delayMs > 0) {
    res.json({ ok: true, status: "scheduled", delaySeconds: Math.round(delayMs / 1000) });
    setTimeout(() => {
      void sendTestToCurrentUser().catch((e) => console.warn('[PushTest] delayed error:', e?.message || e));
    }, delayMs);
  } else {
    const sent = await sendTestToCurrentUser();
    res.json({ ok: sent > 0, status: sent > 0 ? "sent" : "no_active_device", sentCount: sent });
  }
});

// PMS Reception Integration API
app.get("/api/pms/data", (req, res) => {
  const store = getCachedData();
  res.json(store.pmsData || {
    occupancyPercentage: 88,
    totalGuests: 156,
    arrivalsToday: 24,
    departuresToday: 19,
    arrivalsTomorrow: 30,
    totalRooms: 120,
    occupiedRooms: 106,
    vacantRooms: 14,
    maintenanceRooms: 0,
    lastSyncedAt: new Date().toISOString(),
    source: 'Recepción PMS'
  });
});

app.post("/api/pms/sync", (req, res) => {
  const store = getCachedData();
  const {
    occupancyPercentage,
    totalGuests,
    arrivalsToday,
    departuresToday,
    arrivalsTomorrow,
    totalRooms,
    occupiedRooms,
    vacantRooms,
    maintenanceRooms,
    source
  } = req.body;

  store.pmsData = {
    occupancyPercentage: typeof occupancyPercentage === 'number' ? occupancyPercentage : (store.pmsData?.occupancyPercentage || 88),
    totalGuests: typeof totalGuests === 'number' ? totalGuests : (store.pmsData?.totalGuests || 156),
    arrivalsToday: typeof arrivalsToday === 'number' ? arrivalsToday : (store.pmsData?.arrivalsToday || 24),
    departuresToday: typeof departuresToday === 'number' ? departuresToday : (store.pmsData?.departuresToday || 19),
    arrivalsTomorrow: typeof arrivalsTomorrow === 'number' ? arrivalsTomorrow : (store.pmsData?.arrivalsTomorrow || 30),
    totalRooms: typeof totalRooms === 'number' ? totalRooms : (store.pmsData?.totalRooms || 120),
    occupiedRooms: typeof occupiedRooms === 'number' ? occupiedRooms : (store.pmsData?.occupiedRooms || 106),
    vacantRooms: typeof vacantRooms === 'number' ? vacantRooms : (store.pmsData?.vacantRooms || 14),
    maintenanceRooms: typeof maintenanceRooms === 'number' ? maintenanceRooms : (store.pmsData?.maintenanceRooms || 0),
    lastSyncedAt: new Date().toISOString(),
    source: source || 'Recepción PMS Webhook'
  };

  scheduleSaveToDisk();
  broadcastSse({ type: 'data_updated', clientId: 'pms_sync', time: Date.now() });
  res.json({ success: true, pmsData: store.pmsData });
});

function unregisterDeletion(id: string) {
  if (!id) return;
  const current = getCachedData();
  if (Array.isArray(current.deletedIds)) {
    current.deletedIds = current.deletedIds.filter((item: string) => item !== id);
  }
}

// A robust function to register a deletion in memoryCache and remove it from lists
function registerDeletion(id: string) {
  if (!id) return;
  const current = getCachedData();
  if (!Array.isArray(current.deletedIds)) {
    current.deletedIds = [];
  }
  if (!current.deletedIds.includes(id)) {
    current.deletedIds.push(id);
  }

  const arrayKeys = [
    'rounds',
    'incidents',
    'requests',
    'tasks',
    'users',
    'schedules',
    'shiftSwaps',
    'meters',
    'meterReadingsLog',
    'uploadedDocuments',
    'documentFolders'
  ];

  for (const key of arrayKeys) {
    if (Array.isArray(current[key])) {
      current[key] = current[key].filter((item: any) => item && item.id !== id);
    }
  }

  scheduleSaveToDisk();
}

// Individual exact routes for compatibility and immediate multi-screen broadcasts

app.delete("/api/schedules/:id", async (req, res) => {
  const actor = await requireStrictAdminActorServer(req, res);
  if (!actor) return;
  const { id } = req.params;
  const clientId = req.headers['x-client-id'] || null;
  const delResult = await pgDelete('schedules', id);
  if (!delResult.ok) {
    return res.status(delResult.status).json({ error: delResult.error || "No se pudo eliminar el horario", id });
  }
  registerDeletion(id);
  const cache = getCachedData();
  if (Array.isArray(cache.schedules)) {
    cache.schedules = cache.schedules.filter((s: any) => s.id !== id);
  }
  scheduleSaveToDisk();
  broadcastSse({
    type: 'schedule_deleted',
    scheduleId: id,
    clientId,
    time: Date.now()
  });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ status: "deleted", id });
});

app.delete("/api/shift-swaps/:id", async (req, res) => {
  const actor = await requireStrictAdminActorServer(req, res);
  if (!actor) return;
  const { id } = req.params;
  const clientId = req.headers['x-client-id'] || null;
  const delResult = await pgDelete('shift_swaps', id);
  if (!delResult.ok) {
    return res.status(delResult.status).json({ error: delResult.error || "No se pudo eliminar el cambio de turno", id });
  }
  registerDeletion(id);
  const cache = getCachedData();
  if (Array.isArray(cache.shiftSwaps)) {
    cache.shiftSwaps = cache.shiftSwaps.filter((s: any) => s.id !== id);
  }
  scheduleSaveToDisk();
  broadcastSse({
    type: 'swap_deleted',
    swapId: id,
    clientId,
    time: Date.now()
  });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ status: "deleted", id });
});

app.post("/api/tasks", async (req, res) => {
  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      return res.status(400).json({ error: "Invalid JSON" });
    }
  }
  if (!body) {
    return res.status(400).json({ error: "Empty body" });
  }

  const incomingTasks = Array.isArray(body)
    ? body
    : (Array.isArray(body.tasks) ? body.tasks : [body]);
  const validTasks = incomingTasks.filter((t: any) => t && t.id);
  if (validTasks.length === 0) {
    return res.status(400).json({ error: "No valid task objects found" });
  }

  const current = getCachedData();
  if (!Array.isArray(current.tasks)) current.tasks = [];
  const clientId = req.headers['x-client-id'] || null;
  const savedTasks: any[] = [];
  const postCommitPushJobs: any[] = [];
  const postCommitNewTasks: any[] = [];

  if (pgPool) {
    const client = await pgPool.connect();
    try {
      await client.query('BEGIN');
      for (const rawTask of validTasks) {
        const pushMeta = rawTask._pushMeta && typeof rawTask._pushMeta === 'object' ? rawTask._pushMeta : null;
        const cleanTaskInput: Record<string, any> = {};
        for (const k of Object.keys(rawTask)) {
          if (rawTask[k] !== undefined && k !== '_pushMeta' && k !== 'forceRestore') {
            cleanTaskInput[k] = rawTask[k];
          }
        }
        const forceRestore = Boolean(rawTask.forceRestore);
        if (!forceRestore) {
          const delCheck = await client.query('SELECT 1 FROM deleted_ids WHERE id = $1 LIMIT 1', [rawTask.id]);
          if (delCheck.rows && delCheck.rows.length > 0) continue;
          const migCheck = await client.query('SELECT 1 FROM ordenes_proveedores_externos WHERE tarea_origen_id = $1 LIMIT 1', [rawTask.id]).catch(() => null);
          if (migCheck?.rows && migCheck.rows.length > 0) continue;
        } else {
          await client.query('DELETE FROM deleted_ids WHERE id = $1', [rawTask.id]);
          unregisterDeletion(rawTask.id);
        }

        const existingRes = await client.query('SELECT data FROM tasks WHERE id = $1 FOR UPDATE', [rawTask.id]);
        const idx = current.tasks.findIndex((t: any) => t && t.id === rawTask.id);
        const existing = existingRes.rows[0]?.data || (idx >= 0 ? current.tasks[idx] : null);
        const isBrandNew = !existing;

        if (Array.isArray(cleanTaskInput.photos) && cleanTaskInput.photos.some((p: any) => typeof p === 'string' && p.startsWith('data:image/'))) {
          cleanTaskInput.photos = await persistInlinePhotoListToStoredFilesServer(`task-${rawTask.id}-init`, cleanTaskInput.photos, client);
        }
        if (Array.isArray(cleanTaskInput.completionPhotos) && cleanTaskInput.completionPhotos.some((p: any) => typeof p === 'string' && p.startsWith('data:image/'))) {
          cleanTaskInput.completionPhotos = await persistInlinePhotoListToStoredFilesServer(`task-${rawTask.id}-close`, cleanTaskInput.completionPhotos, client);
        }

        const savedTask = normalizeTaskAssigneesServer({
          ...(existing || {}),
          ...cleanTaskInput,
          id: rawTask.id,
          updatedAt: monotonicUpdatedAt(existing, cleanTaskInput.updatedAt)
        });

        const startedAtDate = parseSqlTimestampServer(savedTask.startedAt);
        const closedAtDate = savedTask.status === 'completada' ? parseSqlTimestampServer(savedTask.completedAt) : null;
        const dueDateStr = savedTask.dueDate ? String(savedTask.dueDate).trim() : null;
        const requirePhotoVal = Boolean(savedTask.requirePhoto);
        const reviewStatusVal = savedTask.reviewStatus ? String(savedTask.reviewStatus) : null;
        const reviewedByIdVal = savedTask.reviewedById ? String(savedTask.reviewedById) : null;
        const reviewedByNameVal = savedTask.reviewedByName ? String(savedTask.reviewedByName) : null;
        const reviewedAtDate = parseSqlTimestampServer(savedTask.reviewedAt);
        const reviewCommentVal = savedTask.reviewComment ? String(savedTask.reviewComment) : null;

        await client.query(
          `INSERT INTO tasks (id, data, status, assigned_to_ids, assigned_to_names, started_at, closed_at, due_date, require_photo, review_status, reviewed_by_id, reviewed_by_name, reviewed_at, review_comment, updated_at)
           VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8, $9, $10, $11, $12, $13, $14, CURRENT_TIMESTAMP)
           ON CONFLICT (id)
           DO UPDATE SET data = EXCLUDED.data, status = EXCLUDED.status, assigned_to_ids = EXCLUDED.assigned_to_ids, assigned_to_names = EXCLUDED.assigned_to_names, started_at = COALESCE(EXCLUDED.started_at, tasks.started_at), closed_at = EXCLUDED.closed_at, due_date = EXCLUDED.due_date, require_photo = EXCLUDED.require_photo, review_status = EXCLUDED.review_status, reviewed_by_id = EXCLUDED.reviewed_by_id, reviewed_by_name = EXCLUDED.reviewed_by_name, reviewed_at = EXCLUDED.reviewed_at, review_comment = EXCLUDED.review_comment, updated_at = CURRENT_TIMESTAMP`,
          [
            savedTask.id,
            JSON.stringify(savedTask),
            savedTask.status ? String(savedTask.status) : 'pendiente',
            JSON.stringify(savedTask.assignedToIds || []),
            JSON.stringify(savedTask.assignedToNames || []),
            startedAtDate,
            closedAtDate,
            dueDateStr,
            requirePhotoVal,
            reviewStatusVal,
            reviewedByIdVal,
            reviewedByNameVal,
            reviewedAtDate,
            reviewCommentVal
          ]
        );

        if (isBrandNew) {
          await insertTaskAuditLogServer({
            taskId: savedTask.id,
            userId: savedTask.createdById || null,
            userName: savedTask.createdByName || 'Sistema',
            action: 'creada',
            details: {
              title: savedTask.title,
              priority: savedTask.priority,
              area: savedTask.area,
              dueDate: savedTask.dueDate || null,
              dueTime: savedTask.dueTime || null,
              assignedToNames: savedTask.assignedToNames || []
            },
            dbClient: client
          });
          postCommitNewTasks.push(savedTask);
        }

        savedTasks.push(savedTask);
        if (pushMeta && pushMeta.skipPush !== true) {
          postCommitPushJobs.push({ savedTask, pushMeta });
        }
      }
      await client.query('COMMIT');
    } catch (txErr: any) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[PostgreSQL ROLLBACK] Error en POST /api/tasks:', txErr?.message || txErr);
      return res.status(503).json({ error: 'PostgreSQL save failed for task', rolledBack: true });
    } finally {
      client.release();
    }
  } else {
    const deletedSet = await getAuthoritativeDeletedIdsSet();
    for (const rawTask of validTasks) {
      const pushMeta = rawTask._pushMeta && typeof rawTask._pushMeta === 'object' ? rawTask._pushMeta : null;
      const cleanTaskInput: Record<string, any> = {};
      for (const k of Object.keys(rawTask)) {
        if (rawTask[k] !== undefined && k !== '_pushMeta' && k !== 'forceRestore') {
          cleanTaskInput[k] = rawTask[k];
        }
      }
      if (deletedSet.has(rawTask.id) && !rawTask.forceRestore) continue;
      if (rawTask.forceRestore) unregisterDeletion(rawTask.id);
      const idx = current.tasks.findIndex((t: any) => t && t.id === rawTask.id);
      const existing = idx >= 0 ? current.tasks[idx] : null;
      const isBrandNew = !existing;
      if (Array.isArray(cleanTaskInput.photos) && cleanTaskInput.photos.some((p: any) => typeof p === 'string' && p.startsWith('data:image/'))) {
        cleanTaskInput.photos = await persistInlinePhotoListToStoredFilesServer(`task-${rawTask.id}-init`, cleanTaskInput.photos);
      }
      const savedTask = normalizeTaskAssigneesServer({
        ...(existing || {}),
        ...cleanTaskInput,
        id: rawTask.id,
        updatedAt: monotonicUpdatedAt(existing, cleanTaskInput.updatedAt)
      });
      if (isBrandNew) {
        await insertTaskAuditLogServer({
          taskId: savedTask.id,
          userId: savedTask.createdById || null,
          userName: savedTask.createdByName || 'Sistema',
          action: 'creada',
          details: { title: savedTask.title, priority: savedTask.priority, area: savedTask.area, dueDate: savedTask.dueDate || null }
        });
        postCommitNewTasks.push(savedTask);
      }
      savedTasks.push(savedTask);
      if (pushMeta && pushMeta.skipPush !== true) {
        postCommitPushJobs.push({ savedTask, pushMeta });
      }
    }
  }

  for (const savedTask of savedTasks) {
    const idx = current.tasks.findIndex((t: any) => t && t.id === savedTask.id);
    if (idx >= 0) current.tasks[idx] = savedTask;
    else current.tasks.unshift(savedTask);
    broadcastSse({
      type: 'task_updated',
      task: savedTask,
      clientId,
      time: Date.now()
    });
  }

  scheduleSaveToDisk();
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });

  // Persistent notifications for newly assigned technicians
  for (const newTask of postCommitNewTasks) {
    try {
      const targetUserIds = await resolveTargetUserIdsForTaskServer(newTask, newTask.createdById);
      if (targetUserIds.length > 0) {
        await createNotificationsForUsersServer({
          userIds: targetUserIds,
          type: 'task_assigned',
          title: `📋 Nueva Tarea Asignada: ${newTask.title}`,
          message: `${newTask.createdByName || 'Equipo'} • Área: ${newTask.area || 'Hotel'}${newTask.dueDate ? ` • Límite: ${newTask.dueDate}` : ''}`,
          referenceId: newTask.id,
          sseClientId: clientId
        });
      }
    } catch (err) {
      console.warn('[Notifications new task error]:', err);
    }
  }

  // Strict post-COMMIT push dispatch (eliminates deep-link race condition)
  for (const { savedTask, pushMeta } of postCommitPushJobs) {
    const targetUrl = sanitizeRelativePushUrlServer(
      pushMeta.url || `/?tab=tareas&taskId=${encodeURIComponent(savedTask.id)}`,
      `/?tab=tareas&taskId=${encodeURIComponent(savedTask.id)}`
    );
    dispatchPushNotificationServer({
      category: 'tareas',
      title: pushMeta.title || `📋 Nueva Tarea: ${savedTask.title}`,
      body: pushMeta.body || `${savedTask.assignedToName || 'Todo el equipo'} • ${savedTask.area || 'General'}`,
      url: targetUrl,
      tag: pushMeta.tag || `task-new-${savedTask.id}`,
      targetUserId: pushMeta.targetUserId || savedTask.assignedToId,
      excludeUserId: pushMeta.excludeUserId,
      excludeEmail: pushMeta.excludeEmail,
      excludeEndpoint: pushMeta.excludeEndpoint,
      data: savedTask
    }).catch((err) => console.warn('[Push post-COMMIT task error]:', err));
  }

  res.json({ status: "success", tasks: savedTasks });
});

app.delete("/api/tasks/:id", async (req, res) => {
  const actor = await requireStrictAdminActorServer(req, res);
  if (!actor) return;
  const { id } = req.params;
  const clientId = req.headers['x-client-id'] || null;
  const delResult = await pgDelete('tasks', id);
  if (!delResult.ok) {
    return res.status(delResult.status).json({ error: delResult.error || "No se pudo eliminar la tarea", id });
  }
  registerDeletion(id);
  const cache = getCachedData();
  if (Array.isArray(cache.tasks)) {
    cache.tasks = cache.tasks.filter((t: any) => t && t.id !== id);
  }
  scheduleSaveToDisk();
  broadcastSse({
    type: 'task_deleted',
    taskId: id,
    clientId,
    time: Date.now()
  });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ status: "deleted", id });
});

app.get("/api/rounds/in-progress", async (_req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");

  const deletedSet = await getAuthoritativeDeletedIdsSet();
  const filterInProgress = (list: any[]) =>
    (list || []).filter((r: any) =>
      r &&
      r.id &&
      !deletedSet.has(r.id) &&
      (r.status === 'en_progreso' || r.status === 'reabierta' || r.status === 'pendiente' || Boolean(r.isReopened)) &&
      !(r.status === 'completada' && r.completedAt && r.technicianSignature)
    );

  if (pgPool) {
    try {
      const q = await pgPool.query(
        `SELECT id, data FROM rounds
         WHERE (data->>'status') IN ('en_progreso', 'reabierta', 'pendiente')
            OR COALESCE((data->>'isReopened')::boolean, false) = true
         ORDER BY COALESCE(NULLIF(REPLACE(SUBSTRING(COALESCE(data->>'date', '') FROM 1 FOR 10), '/', '-'), ''), '0000-00-00') DESC, COALESCE(NULLIF(data->>'time', ''), '00:00') DESC, updated_at DESC`
      );
      const pgLive = (q.rows || [])
        .map((r: any) => (r && r.data && typeof r.data === 'object') ? { ...r.data, id: r.data.id || r.id } : null)
        .filter(Boolean);
      const filteredLive = filterInProgress(pgLive);
      sortRoundsDescendingInPlace(filteredLive);
      return res.json(filteredLive);
    } catch (e) {
      console.warn("[PostgreSQL] Notice loading in-progress rounds:", (e as any)?.message || e);
    }
  }

  const store = getCachedData();
  const fallbackLive = filterInProgress(store.rounds || []);
  sortRoundsDescendingInPlace(fallbackLive);
  return res.json(fallbackLive);
});

app.get("/api/rounds/:id", async (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  const { id } = req.params;
  if (await isIdDeletedInServer(id)) {
    return res.status(410).json({ error: "Deleted", id });
  }
  if (pgPool) {
    const pgRound = await pgGet('rounds', id);
    if (pgRound && typeof pgRound === 'object') {
      const store = getCachedData();
      if (!Array.isArray(store.rounds)) store.rounds = [];
      const idx = store.rounds.findIndex((r: any) => r && r.id === id);
      const normalized = { ...pgRound, id: pgRound.id || id };
      if (idx >= 0) store.rounds[idx] = normalized;
      else store.rounds.unshift(normalized);
      return res.json(normalized);
    }
  }
  const store = getCachedData();
  const found = (store.rounds || []).find((r: any) => r && r.id === id);
  if (!found) {
    return res.status(404).json({ error: "Not found", id });
  }
  return res.json(found);
});

app.post("/api/rounds/:id/checkpoint", async (req, res) => {
  const { id } = req.params;
  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      return res.status(400).json({ error: "Invalid JSON in body" });
    }
  }
  if (!body || typeof body !== 'object') {
    return res.status(400).json({ error: "Empty request body" });
  }
  if (await isIdDeletedInServer(id)) {
    return res.status(410).json({ error: "Deleted", id });
  }

  const current = getCachedData();
  if (!Array.isArray(current.rounds)) current.rounds = [];

  let idx = current.rounds.findIndex((r: any) => r && r.id === id);
  let existing = idx >= 0 ? current.rounds[idx] : null;
  if (!existing && pgPool) {
    const pgExisting = await pgGet('rounds', id);
    if (pgExisting && typeof pgExisting === 'object') {
      existing = { ...pgExisting, id: pgExisting.id || id };
      current.rounds.unshift(existing);
      idx = 0;
    }
  }

  const { roundMeta, checkpoint, meterReadings, anomalies, skipBroadcast } = body;
  const nowIso = new Date().toISOString();

  if (!existing) {
    existing = {
      ...(roundMeta && typeof roundMeta === 'object' ? roundMeta : {}),
      id,
      status: roundMeta?.status === 'completada' ? 'completada' : 'en_progreso',
      checkpoints: Array.isArray(roundMeta?.checkpoints) ? roundMeta.checkpoints : [],
      anomalies: Array.isArray(roundMeta?.anomalies) ? roundMeta.anomalies : [],
      meterReadings: roundMeta?.meterReadings && typeof roundMeta.meterReadings === 'object' ? roundMeta.meterReadings : {},
      lastUpdated: nowIso
    };
    current.rounds.unshift(existing);
    idx = 0;
  }

  const isExistingCompleted =
    existing.status !== 'en_progreso' &&
    !existing.isReopened &&
    (existing.status === 'completada' || Boolean(existing.completedAt && existing.technicianSignature));
  let updatedCheckpoints = Array.isArray(existing.checkpoints) ? [...existing.checkpoints] : [];

  if (checkpoint && typeof checkpoint === 'object' && checkpoint.id) {
    const cIdx = findMatchingCheckpointIndexServer(updatedCheckpoints, checkpoint);
    const ec = cIdx >= 0 ? updatedCheckpoints[cIdx] : null;
    const mergedChkRes = mergePhotosWithClientIdsServer([
      { urls: ec?.photos, singleUrl: ec?.photoUrl, clientIds: ec?.photoClientIds },
      { urls: checkpoint.photos, singleUrl: checkpoint.photoUrl, clientIds: checkpoint.photoClientIds }
    ]);
    const photoUrl = mergedChkRes.photos[mergedChkRes.photos.length - 1] || checkpoint.photoUrl || ec?.photoUrl;

    const mergedFields = (checkpoint.measurementFields || ec?.measurementFields || []).map((rf: any, fIdx: number) => {
      const ef = ec?.measurementFields?.[fIdx] || ec?.measurementFields?.find((f: any) => f && (f.id === rf.id || f.name === rf.name));
      const mergedFRes = mergePhotosWithClientIdsServer([
        { urls: ef?.photos, singleUrl: ef?.photoUrl, clientIds: ef?.photoClientIds },
        { urls: rf?.photos, singleUrl: rf?.photoUrl, clientIds: rf?.photoClientIds }
      ]);
      const fPhoto = mergedFRes.photos[mergedFRes.photos.length - 1] || rf?.photoUrl || ef?.photoUrl;
      return {
        ...ef,
        ...rf,
        ...(mergedFRes.photos.length > 0 ? { photos: mergedFRes.photos } : {}),
        ...(mergedFRes.photoClientIds ? { photoClientIds: mergedFRes.photoClientIds } : {}),
        ...(fPhoto ? { photoUrl: fPhoto } : {})
      };
    });

    const mergedChk = {
      ...(ec || {}),
      ...checkpoint,
      photoRequired: checkpoint.photoRequired ?? ec?.photoRequired,
      ...(mergedChkRes.photos.length > 0 ? { photos: mergedChkRes.photos } : {}),
      ...(mergedChkRes.photoClientIds ? { photoClientIds: mergedChkRes.photoClientIds } : {}),
      ...(photoUrl ? { photoUrl } : {}),
      ...(mergedFields.length > 0 ? { measurementFields: mergedFields } : {})
    };

    if (cIdx >= 0) updatedCheckpoints[cIdx] = mergedChk;
    else updatedCheckpoints.push(mergedChk);
  }

  let updatedMeters = existing.meterReadings && typeof existing.meterReadings === 'object' ? { ...existing.meterReadings } : {};
  if (meterReadings && typeof meterReadings === 'object') {
    const mergedCustom: Record<string, any> = {
      ...(updatedMeters.customMeters || {}),
      ...(meterReadings.customMeters || {})
    };
    for (const cmKey of Object.keys(mergedCustom)) {
      const eCm = updatedMeters.customMeters?.[cmKey];
      const rCm = meterReadings.customMeters?.[cmKey];
      const cmRes = mergePhotosWithClientIdsServer([
        { urls: eCm?.photos, singleUrl: eCm?.photoUrl, clientIds: eCm?.photoClientIds },
        { urls: rCm?.photos, singleUrl: rCm?.photoUrl, clientIds: rCm?.photoClientIds }
      ]);
      mergedCustom[cmKey] = {
        ...(eCm || {}),
        ...(rCm || {}),
        ...(cmRes.photos.length > 0 ? { photos: cmRes.photos, photoUrl: cmRes.photos[cmRes.photos.length - 1] } : {}),
        ...(cmRes.photoClientIds ? { photoClientIds: cmRes.photoClientIds } : {})
      };
    }

    const wRes = mergePhotosWithClientIdsServer([
      { urls: updatedMeters.waterMeterPhotos, singleUrl: updatedMeters.waterMeterPhotoUrl, clientIds: updatedMeters.waterPhotoClientIds },
      { urls: meterReadings.waterMeterPhotos, singleUrl: meterReadings.waterMeterPhotoUrl, clientIds: meterReadings.waterPhotoClientIds }
    ]);
    const eRes = mergePhotosWithClientIdsServer([
      { urls: updatedMeters.electricMeterPhotos, singleUrl: updatedMeters.electricMeterPhotoUrl, clientIds: updatedMeters.electricPhotoClientIds },
      { urls: meterReadings.electricMeterPhotos, singleUrl: meterReadings.electricMeterPhotoUrl, clientIds: meterReadings.electricPhotoClientIds }
    ]);
    const gRes = mergePhotosWithClientIdsServer([
      { urls: updatedMeters.gasMeterPhotos, singleUrl: updatedMeters.gasMeterPhotoUrl, clientIds: updatedMeters.gasPhotoClientIds },
      { urls: meterReadings.gasMeterPhotos, singleUrl: meterReadings.gasMeterPhotoUrl, clientIds: meterReadings.gasPhotoClientIds }
    ]);

    updatedMeters = {
      ...updatedMeters,
      ...meterReadings,
      customMeters: mergedCustom,
      ...(wRes.photos.length > 0 ? { waterMeterPhotos: wRes.photos, waterMeterPhotoUrl: wRes.photos[wRes.photos.length - 1] } : {}),
      ...(wRes.photoClientIds ? { waterPhotoClientIds: wRes.photoClientIds } : {}),
      ...(eRes.photos.length > 0 ? { electricMeterPhotos: eRes.photos, electricMeterPhotoUrl: eRes.photos[eRes.photos.length - 1] } : {}),
      ...(eRes.photoClientIds ? { electricPhotoClientIds: eRes.photoClientIds } : {}),
      ...(gRes.photos.length > 0 ? { gasMeterPhotos: gRes.photos, gasMeterPhotoUrl: gRes.photos[gRes.photos.length - 1] } : {}),
      ...(gRes.photoClientIds ? { gasPhotoClientIds: gRes.photoClientIds } : {})
    };
  }

  let updatedAnomalies = Array.isArray(existing.anomalies) ? [...existing.anomalies] : [];
  if (Array.isArray(anomalies) && anomalies.length > 0) {
    const anomMap = new Map<string, any>();
    for (const ea of updatedAnomalies) {
      if (ea && ea.id) anomMap.set(ea.id, ea);
    }
    for (const ra of anomalies) {
      if (!ra || !ra.id) continue;
      const ea = anomMap.get(ra.id);
      const aRes = mergePhotosWithClientIdsServer([
        { urls: ea?.photos, singleUrl: ea?.photoUrl, clientIds: ea?.photoClientIds },
        { urls: ra.photos, singleUrl: ra.photoUrl, clientIds: ra.photoClientIds }
      ]);
      anomMap.set(ra.id, {
        ...(ea || {}),
        ...ra,
        ...(aRes.photos.length > 0 ? { photos: aRes.photos, photoUrl: aRes.photos[aRes.photos.length - 1] } : {}),
        ...(aRes.photoClientIds ? { photoClientIds: aRes.photoClientIds } : {})
      });
    }
    updatedAnomalies = Array.from(anomMap.values());
  }

  const nextRound = {
    ...existing,
    ...(roundMeta && typeof roundMeta === 'object' ? {
      compliancePercentage: isExistingCompleted ? 100 : (roundMeta.compliancePercentage ?? existing.compliancePercentage),
      technicianName: isExistingCompleted ? existing.technicianName : (roundMeta.technicianName || existing.technicianName),
      lastHeartbeat: roundMeta.lastHeartbeat || nowIso
    } : {}),
    checkpoints: updatedCheckpoints,
    meterReadings: updatedMeters,
    anomalies: updatedAnomalies,
    anomaliesCount: updatedAnomalies.length,
    status: isExistingCompleted ? 'completada' : (existing.status || 'en_progreso'),
    lastUpdated: nowIso
  };

  const pgOk = await pgUpsert('rounds', id, nextRound, false);
  if (pgPool && !pgOk) {
    return res.status(503).json({ error: "PostgreSQL save failed for round checkpoint" });
  }
  if (pgPool && checkpoint && typeof checkpoint === 'object' && checkpoint.id) {
    const chkIdx = updatedCheckpoints.findIndex((c: any) => c && c.id === checkpoint.id);
    if (chkIdx >= 0) {
      const savedChk = updatedCheckpoints[chkIdx];
      await pgPool.query(
        `INSERT INTO round_checkpoints
           (round_id, checkpoint_index, checkpoint_id, title, area, status_value, current_value, is_alarm, data, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, CURRENT_TIMESTAMP)
         ON CONFLICT (round_id, checkpoint_index) DO UPDATE SET
           checkpoint_id = EXCLUDED.checkpoint_id,
           title = EXCLUDED.title,
           area = EXCLUDED.area,
           status_value = EXCLUDED.status_value,
           current_value = EXCLUDED.current_value,
           is_alarm = EXCLUDED.is_alarm,
           data = EXCLUDED.data,
           updated_at = CURRENT_TIMESTAMP`,
        [
          id,
          chkIdx,
          String(savedChk?.id || `chk_${chkIdx}`),
          savedChk?.title ? String(savedChk.title) : null,
          savedChk?.area ? String(savedChk.area) : null,
          savedChk?.statusValue !== undefined && savedChk?.statusValue !== null ? String(savedChk.statusValue) : null,
          savedChk?.currentValue !== undefined && savedChk?.currentValue !== null ? String(savedChk.currentValue) : null,
          Boolean(savedChk?.isAlarmActive),
          JSON.stringify(savedChk || {})
        ]
      ).catch((e: any) => console.warn('[PostgreSQL] Notice updating round_checkpoints row:', e?.message || e));
    }
  }
  current.rounds[idx] = nextRound;
  scheduleSaveToDisk();

  const clientId = req.headers['x-client-id'] || null;
  if (!skipBroadcast) {
    broadcastSse({
      type: nextRound.status === 'completada' ? 'round_completed' : 'round_updated',
      round: nextRound,
      clientId,
      time: Date.now()
    });
  }

  res.json({ success: true, id, checkpointId: checkpoint?.id });
});

function mergeIncomingRoundWithExistingServer(roundInput: any, existing: any) {
  const round = { ...roundInput };
  const removedKeys = new Set<string>();
  const addRemovedTokens = (list: any) => {
    if (!Array.isArray(list)) return;
    for (const rawK of list) {
      if (typeof rawK !== 'string') continue;
      const trimmed = rawK.trim();
      if (!trimmed) continue;
      removedKeys.add(trimmed);
      const norm = normalizePhotoIdentityServer(trimmed);
      if (norm) removedKeys.add(norm);
    }
  };
  addRemovedTokens(round.removedPhotoKeys);
  addRemovedTokens(existing?.deletedPhotoKeys);
  const deletedPhotoKeysList = Array.from(removedKeys);
  const hasExplicitReopen = Boolean(
    round.isReopened === true ||
    (round.status === 'en_progreso' && (round.reopenedAt || round.completedAt === null || round.technicianSignature === null))
  );
  const existingReopened = Boolean(existing && existing.isReopened === true && existing.status === 'en_progreso');

  const isFull100 =
    isRoundFullyCompletedServer(round) ||
    (Array.isArray(round.checkpoints) &&
      round.checkpoints.length > 0 &&
      round.checkpoints.every((c: any) => isRoundCheckpointCompleteServer(c)));

  if (round.status === 'en_progreso' || hasExplicitReopen) {
    // Nunca autocerrar una ronda en progreso o reabierta aunque tenga el 100% de puntos llenos
    round.status = 'en_progreso';
  } else if (round.status === 'completada' || (!existingReopened && isFull100)) {
    round.status = 'completada';
    round.isReopened = false;
    round.compliancePercentage = 100;
    if (!round.completedAt) {
      round.completedAt = new Date().toISOString();
    }
  }

  delete round.preserveServerPhotos;
  delete round.forceRestore;
  delete round.removedPhotoKeys;
  if (deletedPhotoKeysList.length > 0) {
    round.deletedPhotoKeys = deletedPhotoKeysList;
  } else {
    delete round.deletedPhotoKeys;
  }

  if (!existing) {
    if (!round.meterReadings || typeof round.meterReadings !== 'object') {
      round.meterReadings = {};
    }
    if (round.status === 'en_progreso') {
      delete round.completedAt;
      delete round.technicianSignature;
    }
    return round;
  }

  const existingCheckpoints = Array.isArray(existing.checkpoints) ? existing.checkpoints : [];
  const usedExistingIndices = new Set<number>();
  const mergedPrimaryCheckpoints = (round.checkpoints || existingCheckpoints || []).map((rc: any) => {
    const matchIdx = findMatchingCheckpointIndexServer(existingCheckpoints, rc, usedExistingIndices);
    if (matchIdx >= 0) usedExistingIndices.add(matchIdx);
    const ec = matchIdx >= 0 ? existingCheckpoints[matchIdx] : null;
    const chkPhotoRes = mergePhotosWithClientIdsServer(
      [
        { urls: ec?.photos, singleUrl: ec?.photoUrl, clientIds: ec?.photoClientIds },
        { urls: rc.photos, singleUrl: rc.photoUrl, clientIds: rc.photoClientIds }
      ],
      removedKeys
    );
    const photoUrl = chkPhotoRes.photos[chkPhotoRes.photos.length - 1] || undefined;

    const mergedFields = (rc.measurementFields || ec?.measurementFields || []).map((rf: any, fIdx: number) => {
      const ef =
        ec?.measurementFields?.[fIdx] ||
        ec?.measurementFields?.find((f: any) => f && (f.id === rf.id || f.name === rf.name));
      const fPhotoRes = mergePhotosWithClientIdsServer(
        [
          { urls: ef?.photos, singleUrl: ef?.photoUrl, clientIds: ef?.photoClientIds },
          { urls: rf?.photos, singleUrl: rf?.photoUrl, clientIds: rf?.photoClientIds }
        ],
        removedKeys
      );
      const fPhoto = fPhotoRes.photos[fPhotoRes.photos.length - 1] || undefined;
      const outF: any = { ...rf };
      if (fPhotoRes.photos.length > 0) {
        outF.photos = fPhotoRes.photos;
        outF.photoUrl = fPhoto;
      } else {
        delete outF.photos;
        delete outF.photoUrl;
      }
      if (fPhotoRes.photoClientIds) outF.photoClientIds = fPhotoRes.photoClientIds;
      else delete outF.photoClientIds;
      return outF;
    });

    const outChk: any = {
      ...rc,
      photoRequired: rc.photoRequired ?? ec?.photoRequired,
      measurementFields: mergedFields
    };
    if (chkPhotoRes.photos.length > 0) {
      outChk.photos = chkPhotoRes.photos;
      outChk.photoUrl = photoUrl;
    } else {
      delete outChk.photos;
      delete outChk.photoUrl;
    }
    if (chkPhotoRes.photoClientIds) outChk.photoClientIds = chkPhotoRes.photoClientIds;
    else delete outChk.photoClientIds;
    return outChk;
  });
  const unmatchedExistingCheckpoints = existingCheckpoints.filter(
    (ec: any, idx: number) => ec && !usedExistingIndices.has(idx)
  );
  const mergedCheckpoints =
    unmatchedExistingCheckpoints.length > 0
      ? [...mergedPrimaryCheckpoints, ...unmatchedExistingCheckpoints]
      : mergedPrimaryCheckpoints;

  const mergedCustomMeters: Record<string, any> = {
    ...(existing.meterReadings?.customMeters || {}),
    ...(round.meterReadings?.customMeters || {})
  };
  for (const cmKey of Object.keys(mergedCustomMeters)) {
    const eCm = existing.meterReadings?.customMeters?.[cmKey];
    const rCm = round.meterReadings?.customMeters?.[cmKey];
    const cmRes = mergePhotosWithClientIdsServer(
      [
        { urls: eCm?.photos, singleUrl: eCm?.photoUrl, clientIds: eCm?.photoClientIds },
        { urls: rCm?.photos, singleUrl: rCm?.photoUrl, clientIds: rCm?.photoClientIds }
      ],
      removedKeys
    );
    const outCm: any = { ...(eCm || {}), ...(rCm || {}) };
    if (cmRes.photos.length > 0) {
      outCm.photos = cmRes.photos;
      outCm.photoUrl = cmRes.photos[cmRes.photos.length - 1];
    } else {
      delete outCm.photos;
      delete outCm.photoUrl;
    }
    if (cmRes.photoClientIds) outCm.photoClientIds = cmRes.photoClientIds;
    else delete outCm.photoClientIds;
    mergedCustomMeters[cmKey] = outCm;
  }

  const wMtrRes = mergePhotosWithClientIdsServer(
    [
      { urls: existing.meterReadings?.waterMeterPhotos, singleUrl: existing.meterReadings?.waterMeterPhotoUrl, clientIds: existing.meterReadings?.waterPhotoClientIds },
      { urls: round.meterReadings?.waterMeterPhotos, singleUrl: round.meterReadings?.waterMeterPhotoUrl, clientIds: round.meterReadings?.waterPhotoClientIds }
    ],
    removedKeys
  );
  const eMtrRes = mergePhotosWithClientIdsServer(
    [
      { urls: existing.meterReadings?.electricMeterPhotos, singleUrl: existing.meterReadings?.electricMeterPhotoUrl, clientIds: existing.meterReadings?.electricPhotoClientIds },
      { urls: round.meterReadings?.electricMeterPhotos, singleUrl: round.meterReadings?.electricMeterPhotoUrl, clientIds: round.meterReadings?.electricPhotoClientIds }
    ],
    removedKeys
  );
  const gMtrRes = mergePhotosWithClientIdsServer(
    [
      { urls: existing.meterReadings?.gasMeterPhotos, singleUrl: existing.meterReadings?.gasMeterPhotoUrl, clientIds: existing.meterReadings?.gasPhotoClientIds },
      { urls: round.meterReadings?.gasMeterPhotos, singleUrl: round.meterReadings?.gasMeterPhotoUrl, clientIds: round.meterReadings?.gasPhotoClientIds }
    ],
    removedKeys
  );

  const mergedMeters: any = {
    ...(existing.meterReadings || {}),
    ...(round.meterReadings || {}),
    customMeters: mergedCustomMeters
  };
  if (wMtrRes.photos.length > 0) {
    mergedMeters.waterMeterPhotos = wMtrRes.photos;
    mergedMeters.waterMeterPhotoUrl = wMtrRes.photos[wMtrRes.photos.length - 1];
  } else {
    delete mergedMeters.waterMeterPhotos;
    delete mergedMeters.waterMeterPhotoUrl;
  }
  if (wMtrRes.photoClientIds) mergedMeters.waterPhotoClientIds = wMtrRes.photoClientIds;
  else delete mergedMeters.waterPhotoClientIds;

  if (eMtrRes.photos.length > 0) {
    mergedMeters.electricMeterPhotos = eMtrRes.photos;
    mergedMeters.electricMeterPhotoUrl = eMtrRes.photos[eMtrRes.photos.length - 1];
  } else {
    delete mergedMeters.electricMeterPhotos;
    delete mergedMeters.electricMeterPhotoUrl;
  }
  if (eMtrRes.photoClientIds) mergedMeters.electricPhotoClientIds = eMtrRes.photoClientIds;
  else delete mergedMeters.electricPhotoClientIds;

  if (gMtrRes.photos.length > 0) {
    mergedMeters.gasMeterPhotos = gMtrRes.photos;
    mergedMeters.gasMeterPhotoUrl = gMtrRes.photos[gMtrRes.photos.length - 1];
  } else {
    delete mergedMeters.gasMeterPhotos;
    delete mergedMeters.gasMeterPhotoUrl;
  }
  if (gMtrRes.photoClientIds) mergedMeters.gasPhotoClientIds = gMtrRes.photoClientIds;
  else delete mergedMeters.gasPhotoClientIds;

  const mergedAnomalies = (round.anomalies || existing.anomalies || []).map((ra: any) => {
    const ea = (existing.anomalies || []).find((a: any) => a && (a.id === ra.id || a.title === ra.title));
    const aRes = mergePhotosWithClientIdsServer(
      [
        { urls: ea?.photos, singleUrl: ea?.photoUrl, clientIds: ea?.photoClientIds },
        { urls: ra?.photos, singleUrl: ra?.photoUrl, clientIds: ra?.photoClientIds }
      ],
      removedKeys
    );
    const outA: any = { ...ra };
    if (aRes.photos.length > 0) {
      outA.photos = aRes.photos;
      outA.photoUrl = aRes.photos[aRes.photos.length - 1];
    } else {
      delete outA.photos;
      delete outA.photoUrl;
    }
    if (aRes.photoClientIds) outA.photoClientIds = aRes.photoClientIds;
    else delete outA.photoClientIds;
    return outA;
  });

  const mergedRootPhotosRes = mergePhotosWithClientIdsServer(
    [
      { urls: existing.photos, clientIds: existing.photoClientIds },
      { urls: round.photos, clientIds: round.photoClientIds }
    ],
    removedKeys
  );

  const isExistingCompleted =
    existing.status !== 'en_progreso' &&
    !existing.isReopened &&
    (existing.status === 'completada' || Boolean(existing.completedAt && existing.technicianSignature));
  const isIncomingCompleted =
    !hasExplicitReopen &&
    round.status !== 'en_progreso' &&
    (round.status === 'completada' || Boolean(round.completedAt && round.technicianSignature));

  const existingClosedTs = new Date(existing.completedAt || existing.lastUpdated || 0).getTime() || 0;
  const incomingReopenTs = new Date(round.reopenedAt || round.lastUpdated || 0).getTime() || 0;

  const tombstonesPatch = deletedPhotoKeysList.length > 0 ? { deletedPhotoKeys: deletedPhotoKeysList } : {};

  if (hasExplicitReopen && (!isExistingCompleted || incomingReopenTs >= existingClosedTs || round.isReopened === true)) {
    const reopenedRound: any = {
      ...existing,
      ...round,
      checkpoints: mergedCheckpoints,
      meterReadings: mergedMeters,
      anomalies: mergedAnomalies,
      ...(mergedRootPhotosRes.photos.length > 0 ? { photos: mergedRootPhotosRes.photos } : {}),
      ...(mergedRootPhotosRes.photoClientIds ? { photoClientIds: mergedRootPhotosRes.photoClientIds } : {}),
      ...tombstonesPatch,
      status: 'en_progreso',
      isReopened: true,
      reopenedAt: round.reopenedAt || new Date().toISOString()
    };
    delete reopenedRound.completedAt;
    delete reopenedRound.technicianSignature;
    return reopenedRound;
  }

  if (isExistingCompleted && !isIncomingCompleted) {
    // Si llega un paquete obsoleto con status === 'en_progreso' (sin isReopened explícito), proteger la ronda completada;
    // si es edición explícita (ej. PUT/PATCH de fecha, notas o datos), conservar los campos editados.
    const isStaleInProgress = round.status === 'en_progreso';
    const cleanUpdates: Record<string, any> = {};
    if (!isStaleInProgress) {
      for (const k of Object.keys(round)) {
        if (round[k] !== undefined) cleanUpdates[k] = round[k];
      }
    }
    return {
      ...existing,
      ...cleanUpdates,
      checkpoints: mergedCheckpoints,
      meterReadings: mergedMeters,
      anomalies: mergedAnomalies,
      ...(mergedRootPhotosRes.photos.length > 0 ? { photos: mergedRootPhotosRes.photos } : {}),
      ...(mergedRootPhotosRes.photoClientIds ? { photoClientIds: mergedRootPhotosRes.photoClientIds } : {}),
      ...tombstonesPatch,
      status: 'completada',
      isReopened: false,
      compliancePercentage: 100,
      completedAt: (!isStaleInProgress && round.completedAt) || existing.completedAt || new Date().toISOString(),
      technicianSignature: (!isStaleInProgress && round.technicianSignature) || existing.technicianSignature || existing.technicianName
    };
  }
  if (isIncomingCompleted) {
    return {
      ...existing,
      ...round,
      checkpoints: mergedCheckpoints,
      meterReadings: mergedMeters,
      anomalies: mergedAnomalies,
      ...(mergedRootPhotosRes.photos.length > 0 ? { photos: mergedRootPhotosRes.photos } : {}),
      ...(mergedRootPhotosRes.photoClientIds ? { photoClientIds: mergedRootPhotosRes.photoClientIds } : {}),
      ...tombstonesPatch,
      status: 'completada',
      isReopened: false,
      compliancePercentage: 100,
      completedAt: round.completedAt || existing.completedAt || new Date().toISOString(),
      technicianSignature: round.technicianSignature || existing.technicianSignature || round.technicianName
    };
  }
  if (round.status === 'en_progreso') {
    const outInProgress: any = {
      ...existing,
      ...round,
      checkpoints: mergedCheckpoints,
      meterReadings: mergedMeters,
      anomalies: mergedAnomalies,
      ...(mergedRootPhotosRes.photos.length > 0 ? { photos: mergedRootPhotosRes.photos } : {}),
      ...(mergedRootPhotosRes.photoClientIds ? { photoClientIds: mergedRootPhotosRes.photoClientIds } : {}),
      ...tombstonesPatch,
      status: 'en_progreso',
      isReopened: Boolean(round.isReopened || existing.isReopened)
    };
    delete outInProgress.completedAt;
    delete outInProgress.technicianSignature;
    return outInProgress;
  }
  return {
    ...existing,
    ...round,
    checkpoints: mergedCheckpoints,
    meterReadings: mergedMeters,
    anomalies: mergedAnomalies,
    ...(mergedRootPhotosRes.photos.length > 0 ? { photos: mergedRootPhotosRes.photos } : {}),
    ...(mergedRootPhotosRes.photoClientIds ? { photoClientIds: mergedRootPhotosRes.photoClientIds } : {}),
    ...tombstonesPatch
  };
}

function collectRoundPhotosForBulkInsert(roundId: string, round: any) {
  const rows: Array<{
    id: string;
    roundId: string;
    sourceType: string;
    checkpointId: string | null;
    fieldIndex: number | null;
    clientPhotoId: string;
    dataUrl: string;
    sizeBytes: number;
    urlListRef?: string[];
    cidsMapRef?: Record<string, string>;
  }> = [];
  const seenClientIds = new Set<string>();
  const seenContentPerSource = new Set<string>();

  const deriveClientPhotoId = (url: string, explicitCid?: string): string => {
    if (explicitCid && explicitCid.trim()) return explicitCid.trim().slice(0, 120);
    const sfMatch = /^\/api\/files\/sf-rnd-[^/]+-([^/]+)\/(?:view|content)/.exec(url);
    if (sfMatch && sfMatch[1]) return sfMatch[1].slice(0, 120);
    const hash = crypto.createHash('sha256').update(normalizePhotoIdentityServer(url)).digest('hex').slice(0, 24);
    return `auto-${hash}`;
  };

  const pushPhoto = (
    sourceType: string,
    url: any,
    checkpointId: string | null = null,
    fieldIndex: number | null = null,
    clientIdsMap?: Record<string, string> | null
  ) => {
    if (typeof url !== 'string') return;
    const trimmed = url.trim();
    if (trimmed.length < 12 || trimmed.includes('cached_in_db')) return;
    if (!isValidPhotoUrlServer(trimmed)) return;
    const norm = normalizePhotoIdentityServer(trimmed);
    const explicitCid = clientIdsMap?.[trimmed] || clientIdsMap?.[norm];
    const clientPhotoId = deriveClientPhotoId(trimmed, explicitCid);
    const contentKey = computePhotoContentKeyServer(trimmed);
    const sourceContentDedup = `${sourceType}::${checkpointId || ''}::${fieldIndex ?? ''}::${contentKey}`;

    if (seenClientIds.has(clientPhotoId) || seenContentPerSource.has(sourceContentDedup)) return;
    seenClientIds.add(clientPhotoId);
    seenContentPerSource.add(sourceContentDedup);

    const safeCid = clientPhotoId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
    rows.push({
      id: `${roundId}::cid_${safeCid}`,
      roundId,
      sourceType,
      checkpointId,
      fieldIndex,
      clientPhotoId,
      dataUrl: trimmed,
      sizeBytes: Buffer.byteLength(trimmed, 'utf8')
    });
  };

  if (Array.isArray(round.checkpoints)) {
    round.checkpoints.forEach((chk: any, cIdx: number) => {
      if (!chk) return;
      const chkId = String(chk.id || `chk_${cIdx}`);
      const chkPhotos = mergeUniquePhotosServer(chk.photos, chk.photoUrl);
      chkPhotos.forEach((u) => pushPhoto('checkpoint', u, chkId, null, chk.photoClientIds));
      if (Array.isArray(chk.measurementFields)) {
        chk.measurementFields.forEach((f: any, fIdx: number) => {
          if (!f) return;
          const fPhotos = mergeUniquePhotosServer(f.photos, f.photoUrl);
          fPhotos.forEach((u) => pushPhoto('field', u, chkId, fIdx, f.photoClientIds));
        });
      }
    });
  }

  const mr = round.meterReadings;
  if (mr && typeof mr === 'object') {
    mergeUniquePhotosServer(mr.waterMeterPhotos, mr.waterMeterPhotoUrl).forEach((u) =>
      pushPhoto('meter_water', u, 'meter_water', null, mr.waterPhotoClientIds)
    );
    mergeUniquePhotosServer(mr.electricMeterPhotos, mr.electricMeterPhotoUrl).forEach((u) =>
      pushPhoto('meter_electric', u, 'meter_electric', null, mr.electricPhotoClientIds)
    );
    mergeUniquePhotosServer(mr.gasMeterPhotos, mr.gasMeterPhotoUrl).forEach((u) =>
      pushPhoto('meter_gas', u, 'meter_gas', null, mr.gasPhotoClientIds)
    );
    if (mr.customMeters && typeof mr.customMeters === 'object') {
      Object.entries(mr.customMeters).forEach(([cmKey, cmVal]: [string, any]) => {
        if (!cmVal) return;
        mergeUniquePhotosServer(cmVal.photos, cmVal.photoUrl).forEach((u) =>
          pushPhoto('meter_custom', u, `meter_${cmKey}`, null, cmVal.photoClientIds)
        );
      });
    }
  }

  if (Array.isArray(round.anomalies)) {
    round.anomalies.forEach((a: any, aIdx: number) => {
      if (!a) return;
      mergeUniquePhotosServer(a.photos, a.photoUrl).forEach((u) =>
        pushPhoto('anomaly', u, String(a.id || `anom_${aIdx}`), null, a.photoClientIds)
      );
    });
  }

  if (Array.isArray(round.photos)) {
    mergeUniquePhotosServer(round.photos).forEach((u) =>
      pushPhoto('round_root', u, null, null, round.photoClientIds)
    );
  }

  return rows;
}

async function saveRoundTransactionally(
  incomingRound: any,
  memoryExisting: any,
  deletedSet: Set<string>,
  requireStrictCheckpoints: boolean = false
): Promise<{
  skippedDeleted?: boolean;
  savedRound?: any;
  savedCheckpointsCount: number;
  savedPhotosCount: number;
  justCompleted?: boolean;
}> {
  if (!incomingRound || typeof incomingRound !== 'object' || !incomingRound.id) {
    throw new Error('Datos de ronda inválidos o sin identificador.');
  }

  const roundId = String(incomingRound.id).trim();
  const forceRestore = Boolean(incomingRound.forceRestore);

  if (deletedSet.has(roundId) && !forceRestore) {
    return { skippedDeleted: true, savedCheckpointsCount: 0, savedPhotosCount: 0 };
  }

  if (requireStrictCheckpoints) {
    if (!Array.isArray(incomingRound.checkpoints) || incomingRound.checkpoints.length === 0) {
      throw new Error('La ronda debe contener la lista completa de puntos de control.');
    }
  }

  if (!pgPool) {
    const savedRound = mergeIncomingRoundWithExistingServer(incomingRound, memoryExisting);
    const isReopenSilent = Boolean(memoryExisting?.isReopened || memoryExisting?.reopenedAt || memoryExisting?.status === 'reabierta' || incomingRound?.silentReopenUpdate);
    return {
      savedRound,
      savedCheckpointsCount: Array.isArray(savedRound.checkpoints) ? savedRound.checkpoints.length : 0,
      savedPhotosCount: collectRoundPhotosForBulkInsert(roundId, savedRound).length,
      justCompleted: !isReopenSilent && memoryExisting?.status !== 'completada' && savedRound.status === 'completada'
    };
  }

  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');

    if (!forceRestore) {
      const delRes = await client.query('SELECT 1 FROM deleted_ids WHERE id = $1 LIMIT 1', [roundId]);
      if (delRes.rows && delRes.rows.length > 0) {
        await client.query('ROLLBACK');
        return { skippedDeleted: true, savedCheckpointsCount: 0, savedPhotosCount: 0 };
      }
    } else {
      await client.query('DELETE FROM deleted_ids WHERE id = $1', [roundId]);
      deletedSet.delete(roundId);
      unregisterDeletion(roundId);
    }

    const clientMutationIdRaw = incomingRound.clientMutationId || incomingRound.client_mutation_id;
    const clientMutationId = clientMutationIdRaw ? String(clientMutationIdRaw).trim().slice(0, 128) : null;

    if (clientMutationId) {
      const dupMutRes = await client.query(
        'SELECT id, data FROM rounds WHERE client_mutation_id = $1 LIMIT 1',
        [clientMutationId]
      );
      if (dupMutRes.rows && dupMutRes.rows[0] && dupMutRes.rows[0].id !== roundId) {
        const dupData = dupMutRes.rows[0].data;
        await client.query('COMMIT');
        return {
          savedRound: dupData,
          savedCheckpointsCount: Array.isArray(dupData?.checkpoints) ? dupData.checkpoints.length : 0,
          savedPhotosCount: collectRoundPhotosForBulkInsert(dupMutRes.rows[0].id, dupData).length,
          justCompleted: false
        };
      }
    }

    // Bloqueo de fila para fusionar fotos existentes en servidor sin sobreescrituras parciales
    const existingRes = await client.query('SELECT data, client_mutation_id FROM rounds WHERE id = $1 FOR UPDATE', [roundId]);
    const authoritativeExisting = existingRes.rows[0]?.data || memoryExisting || null;
    const existingMutationId = existingRes.rows[0]?.client_mutation_id || null;
    if (clientMutationId && existingMutationId && clientMutationId === existingMutationId && authoritativeExisting?.status === 'completada' && incomingRound?.status === 'completada') {
      await client.query('COMMIT');
      return {
        savedRound: authoritativeExisting,
        savedCheckpointsCount: Array.isArray(authoritativeExisting?.checkpoints) ? authoritativeExisting.checkpoints.length : 0,
        savedPhotosCount: collectRoundPhotosForBulkInsert(roundId, authoritativeExisting).length,
        justCompleted: false
      };
    }

    const savedRound = mergeIncomingRoundWithExistingServer(incomingRound, authoritativeExisting);
    const checkpoints = Array.isArray(savedRound.checkpoints) ? savedRound.checkpoints : [];

    if (requireStrictCheckpoints && checkpoints.length === 0) {
      throw new Error('Integridad fallida: arreglo de puntos vacío en la transacción.');
    }

    // 1. Insertar o actualizar cabecera y documento JSONB maestro de la ronda
    await client.query(
      `INSERT INTO rounds (id, data, date, shift, status, client_mutation_id, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)
       ON CONFLICT (id) DO UPDATE SET
         data = EXCLUDED.data,
         date = EXCLUDED.date,
         shift = EXCLUDED.shift,
         status = EXCLUDED.status,
         client_mutation_id = COALESCE(EXCLUDED.client_mutation_id, rounds.client_mutation_id),
         updated_at = CURRENT_TIMESTAMP`,
      [
        roundId,
        JSON.stringify(savedRound),
        savedRound.date ? String(savedRound.date) : null,
        savedRound.shift ? String(savedRound.shift) : null,
        savedRound.status ? String(savedRound.status) : null,
        clientMutationId
      ]
    );

    // 2. Bulk Insert parametrizado multi-fila para los 26 puntos de control en UNA sola consulta SQL
    let savedCheckpointsCount = 0;
    if (checkpoints.length > 0) {
      const chkValues: any[] = [];
      const chkPlaceholders: string[] = [];

      checkpoints.forEach((chk: any, idx: number) => {
        const base = idx * 9;
        chkPlaceholders.push(
          `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, CURRENT_TIMESTAMP)`
        );
        chkValues.push(
          roundId,
          idx,
          String(chk?.id || `chk_${idx}`),
          chk?.title ? String(chk.title) : null,
          chk?.area ? String(chk.area) : null,
          chk?.statusValue !== undefined && chk?.statusValue !== null ? String(chk.statusValue) : null,
          chk?.currentValue !== undefined && chk?.currentValue !== null ? String(chk.currentValue) : null,
          Boolean(chk?.isAlarmActive),
          JSON.stringify(chk || {})
        );
      });

      const bulkChkResult = await client.query(
        `INSERT INTO round_checkpoints
           (round_id, checkpoint_index, checkpoint_id, title, area, status_value, current_value, is_alarm, data, updated_at)
         VALUES ${chkPlaceholders.join(', ')}
         ON CONFLICT (round_id, checkpoint_index) DO UPDATE SET
           checkpoint_id = EXCLUDED.checkpoint_id,
           title = EXCLUDED.title,
           area = EXCLUDED.area,
           status_value = EXCLUDED.status_value,
           current_value = EXCLUDED.current_value,
           is_alarm = EXCLUDED.is_alarm,
           data = EXCLUDED.data,
           updated_at = CURRENT_TIMESTAMP`,
        chkValues
      );
      savedCheckpointsCount = checkpoints.length;

      if ((bulkChkResult.rowCount || 0) < checkpoints.length) {
        throw new Error(`Solo se confirmaron ${bulkChkResult.rowCount || 0} de ${checkpoints.length} puntos en PostgreSQL.`);
      }

      await client.query(
        'DELETE FROM round_checkpoints WHERE round_id = $1 AND checkpoint_index >= $2',
        [roundId, checkpoints.length]
      );
    }

    // 3. Persistir TODAS las fotografías de la ronda con idempotencia estricta (client_photo_id + stored_files BYTEA)
    const photoRows = collectRoundPhotosForBulkInsert(roundId, savedRound);
    const dataUrlRewriteMap = new Map<string, string>();
    const cidByViewUrl = new Map<string, string>();
    const storedFileIdByPhotoRowId = new Map<string, string>();

    for (const p of photoRows) {
      if (p.dataUrl.startsWith('data:image/')) {
        const parsed = dataUriToBufferServer(p.dataUrl, 'image/jpeg');
        if (parsed) {
          const safeCidPart = p.clientPhotoId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
          const safeRndPart = roundId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
          const sfId = `sf-rnd-${safeRndPart}-${safeCidPart}`;
          const ext = parsed.mimeType.includes('png') ? 'png' : parsed.mimeType.includes('webp') ? 'webp' : 'jpg';
          await upsertStoredFileBinaryServer(sfId, parsed.buffer, `${sfId}.${ext}`, parsed.mimeType, client);
          const viewUrl = `/api/files/${sfId}/view`;
          dataUrlRewriteMap.set(p.dataUrl, viewUrl);
          cidByViewUrl.set(viewUrl, p.clientPhotoId);
          storedFileIdByPhotoRowId.set(p.id, sfId);
          p.dataUrl = viewUrl;
          p.sizeBytes = parsed.buffer.length;
        }
      } else if (p.dataUrl.startsWith('/api/files/')) {
        const m = /^\/api\/files\/([^/]+)\/(view|content)/.exec(p.dataUrl);
        if (m && m[1]) storedFileIdByPhotoRowId.set(p.id, m[1]);
      }
    }

    if (dataUrlRewriteMap.size > 0) {
      const rewritePhotoStr = (u: any) => (typeof u === 'string' && dataUrlRewriteMap.has(u.trim()) ? dataUrlRewriteMap.get(u.trim())! : u);
      const rewritePhotoArr = (arr: any) => (Array.isArray(arr) ? arr.map(rewritePhotoStr) : arr);
      const rewriteClientIdsMap = (cidMap: any) => {
        if (!cidMap || typeof cidMap !== 'object') return cidMap;
        const nextMap: Record<string, string> = {};
        for (const [origUrl, cid] of Object.entries(cidMap) as [string, any][]) {
          if (typeof cid !== 'string') continue;
          const rewritten = dataUrlRewriteMap.get(origUrl.trim()) || origUrl;
          nextMap[rewritten] = cid;
        }
        return Object.keys(nextMap).length > 0 ? nextMap : undefined;
      };
      if (Array.isArray(savedRound.checkpoints)) {
        savedRound.checkpoints.forEach((chk: any) => {
          if (!chk) return;
          if (chk.photoUrl) chk.photoUrl = rewritePhotoStr(chk.photoUrl);
          if (Array.isArray(chk.photos)) chk.photos = rewritePhotoArr(chk.photos);
          if (chk.photoClientIds) chk.photoClientIds = rewriteClientIdsMap(chk.photoClientIds);
          if (Array.isArray(chk.measurementFields)) {
            chk.measurementFields.forEach((f: any) => {
              if (!f) return;
              if (f.photoUrl) f.photoUrl = rewritePhotoStr(f.photoUrl);
              if (Array.isArray(f.photos)) f.photos = rewritePhotoArr(f.photos);
              if (f.photoClientIds) f.photoClientIds = rewriteClientIdsMap(f.photoClientIds);
            });
          }
        });
      }
      if (savedRound.meterReadings && typeof savedRound.meterReadings === 'object') {
        const mr = savedRound.meterReadings;
        if (mr.waterMeterPhotoUrl) mr.waterMeterPhotoUrl = rewritePhotoStr(mr.waterMeterPhotoUrl);
        if (Array.isArray(mr.waterMeterPhotos)) mr.waterMeterPhotos = rewritePhotoArr(mr.waterMeterPhotos);
        if (mr.waterPhotoClientIds) mr.waterPhotoClientIds = rewriteClientIdsMap(mr.waterPhotoClientIds);
        if (mr.electricMeterPhotoUrl) mr.electricMeterPhotoUrl = rewritePhotoStr(mr.electricMeterPhotoUrl);
        if (Array.isArray(mr.electricMeterPhotos)) mr.electricMeterPhotos = rewritePhotoArr(mr.electricMeterPhotos);
        if (mr.electricPhotoClientIds) mr.electricPhotoClientIds = rewriteClientIdsMap(mr.electricPhotoClientIds);
        if (mr.gasMeterPhotoUrl) mr.gasMeterPhotoUrl = rewritePhotoStr(mr.gasMeterPhotoUrl);
        if (Array.isArray(mr.gasMeterPhotos)) mr.gasMeterPhotos = rewritePhotoArr(mr.gasMeterPhotos);
        if (mr.gasPhotoClientIds) mr.gasPhotoClientIds = rewriteClientIdsMap(mr.gasPhotoClientIds);
        if (mr.customMeters && typeof mr.customMeters === 'object') {
          Object.values(mr.customMeters).forEach((cm: any) => {
            if (!cm) return;
            if (cm.photoUrl) cm.photoUrl = rewritePhotoStr(cm.photoUrl);
            if (Array.isArray(cm.photos)) cm.photos = rewritePhotoArr(cm.photos);
            if (cm.photoClientIds) cm.photoClientIds = rewriteClientIdsMap(cm.photoClientIds);
          });
        }
      }
      if (Array.isArray(savedRound.anomalies)) {
        savedRound.anomalies.forEach((a: any) => {
          if (!a) return;
          if (a.photoUrl) a.photoUrl = rewritePhotoStr(a.photoUrl);
          if (Array.isArray(a.photos)) a.photos = rewritePhotoArr(a.photos);
          if (a.photoClientIds) a.photoClientIds = rewriteClientIdsMap(a.photoClientIds);
        });
      }
      if (Array.isArray(savedRound.photos)) {
        savedRound.photos = rewritePhotoArr(savedRound.photos);
        if (savedRound.photoClientIds) savedRound.photoClientIds = rewriteClientIdsMap(savedRound.photoClientIds);
      }
      await client.query(`UPDATE rounds SET data = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [roundId, JSON.stringify(savedRound)]);
      for (let idx = 0; idx < checkpoints.length; idx++) {
        await client.query(
          `UPDATE round_checkpoints SET data = $3 WHERE round_id = $1 AND checkpoint_index = $2`,
          [roundId, idx, JSON.stringify(checkpoints[idx] || {})]
        );
      }
    }

    if (photoRows.length > 0) {
      const keepIds = photoRows.map(p => p.id);
      const keepCids = photoRows.map(p => p.clientPhotoId);
      // Solo limpiar duplicados legacy por client_photo_id; las fotos existentes se preservan íntegras
      await client.query(
        'DELETE FROM round_photos WHERE round_id = $1 AND client_photo_id = ANY($2::text[]) AND NOT (id = ANY($3::text[]))',
        [roundId, keepCids, keepIds]
      );

      const photoValues: any[] = [];
      const photoPlaceholders: string[] = [];
      photoRows.forEach((p, idx) => {
        const base = idx * 9;
        photoPlaceholders.push(
          `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, CURRENT_TIMESTAMP)`
        );
        photoValues.push(
          p.id,
          p.roundId,
          p.sourceType,
          p.checkpointId,
          p.fieldIndex,
          p.clientPhotoId,
          p.dataUrl,
          p.sizeBytes,
          storedFileIdByPhotoRowId.get(p.id) || null
        );
      });

      await client.query(
        `INSERT INTO round_photos
           (id, round_id, source_type, checkpoint_id, field_index, client_photo_id, data_url, size_bytes, stored_file_id, updated_at)
         VALUES ${photoPlaceholders.join(', ')}
         ON CONFLICT (id) DO UPDATE SET
           client_photo_id = EXCLUDED.client_photo_id,
           data_url = EXCLUDED.data_url,
           size_bytes = EXCLUDED.size_bytes,
           stored_file_id = EXCLUDED.stored_file_id,
           updated_at = CURRENT_TIMESTAMP`,
        photoValues
      );
    }

    // 4. Persistir anomalías detectadas en la tabla incidents dentro de la misma transacción
    if (savedRound.status === 'completada' && Array.isArray(savedRound.anomalies) && savedRound.anomalies.length > 0) {
      for (const anom of savedRound.anomalies) {
        if (!anom || !anom.id || deletedSet.has(anom.id)) continue;
        const incObj = {
          id: anom.id,
          timestamp: anom.timestamp || new Date().toISOString(),
          title: anom.title || 'Anomalía detectada en ronda',
          description: anom.description || '',
          area: anom.area || 'General',
          severity: anom.severity || 'alta',
          status: anom.status || 'pendiente',
          registeredBy: anom.registeredBy || savedRound.technicianName || 'Técnico',
          equipmentId: anom.equipmentId,
          equipmentTag: anom.equipmentTag,
          photoUrl: anom.photoUrl,
          photos: anom.photos,
          roundId
        };
        await client.query(
          `INSERT INTO incidents (id, data, status, updated_at)
           VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
           ON CONFLICT (id) DO UPDATE SET
             data = EXCLUDED.data,
             status = EXCLUDED.status,
             updated_at = CURRENT_TIMESTAMP`,
          [incObj.id, JSON.stringify(incObj), String(incObj.status)]
        );
      }
    }

    const isReopenSilent = Boolean(
      authoritativeExisting?.isReopened ||
      authoritativeExisting?.reopenedAt ||
      authoritativeExisting?.status === 'reabierta' ||
      incomingRound?.silentReopenUpdate
    );
    const justCompleted = !isReopenSilent && authoritativeExisting?.status !== 'completada' && savedRound.status === 'completada';
    await client.query('COMMIT');
    return {
      savedRound,
      savedCheckpointsCount,
      savedPhotosCount: photoRows.length,
      justCompleted
    };
  } catch (txErr) {
    await client.query('ROLLBACK').catch(() => {});
    throw txErr;
  } finally {
    client.release();
  }
}

function sortRoundsDescendingInPlace(roundsList: any[]) {
  roundsList.sort(compareRoundsChronoDescServer);
}

// Endpoint Atómico Dedicado: Guarda cabecera + 26 puntos + lecturas + fotos en 1 sola transacción PostgreSQL TODO-O-NADA
app.post("/api/rounds/atomic", async (req, res) => {
  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      return res.status(400).json({ error: "Invalid JSON in body", rolledBack: true });
    }
  }
  const roundPayload = body?.round && body.round.id ? body.round : body;
  if (!roundPayload || !roundPayload.id || !Array.isArray(roundPayload.checkpoints) || roundPayload.checkpoints.length === 0) {
    return res.status(400).json({
      error: "Se requiere la ronda con su arreglo completo de puntos de control.",
      rolledBack: true
    });
  }

  const current = getCachedData();
  if (!Array.isArray(current.rounds)) current.rounds = [];
  const deletedSet = await getAuthoritativeDeletedIdsSet();
  const clientId = req.headers['x-client-id'] || null;

  try {
    const existingCacheRound = current.rounds.find((r: any) => r && r.id === roundPayload.id) || null;
    const txResult = await saveRoundTransactionally(roundPayload, existingCacheRound, deletedSet, true);

    if (txResult.skippedDeleted) {
      return res.status(410).json({ error: "La ronda fue eliminada previamente.", id: roundPayload.id, rolledBack: true });
    }

    const savedRound = txResult.savedRound;
    const idx = current.rounds.findIndex((r: any) => r && r.id === savedRound.id);
    if (idx >= 0) {
      current.rounds[idx] = savedRound;
    } else {
      current.rounds.unshift(savedRound);
    }

    current.rounds = current.rounds.filter((r: any) => r && r.id && !deletedSet.has(r.id));
    sortRoundsDescendingInPlace(current.rounds);
    syncRoundAnomaliesToIncidents(current);
    scheduleSaveToDisk();

    broadcastSse({
      type: savedRound.status === 'completada' ? 'round_completed' : 'round_updated',
      round: savedRound,
      clientId,
      time: Date.now()
    });
    broadcastSse({
      type: 'data_updated',
      clientId,
      time: Date.now()
    });

    if (savedRound.status === 'completada' && (txResult as any).justCompleted && !Boolean(roundPayload?.silentReopenUpdate)) {
      getAdminUserIdsServer(savedRound.technicianId).then((adminIds) => {
        if (adminIds.length > 0) {
          return createNotificationsForUsersServer({
            userIds: adminIds,
            type: 'round_completed',
            title: `✅ Ronda Completada: ${savedRound.shift || 'Turno'}`,
            message: `${savedRound.technicianName || 'Técnico'} completó la ronda (${savedRound.compliancePercentage ?? 100}% cumplimiento)`,
            referenceId: savedRound.id,
            sseClientId: clientId
          });
        }
      }).catch(() => {});
    }

    return res.status(200).json({
      status: 'ok',
      success: true,
      savedCheckpointsCount: txResult.savedCheckpointsCount,
      savedPhotosCount: txResult.savedPhotosCount,
      round: savedRound
    });
  } catch (err: any) {
    console.error(`[PostgreSQL ATOMIC ROLLBACK] Error guardando ronda ${roundPayload.id}:`, err?.message || err);
    return res.status(500).json({
      status: 'error',
      success: false,
      rolledBack: true,
      error: err?.message || 'Error en transacción PostgreSQL. Se ejecutó ROLLBACK sin guardar datos parciales.'
    });
  }
});

app.post("/api/rounds", async (req, res) => {
  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch (e) {
      return res.status(400).json({ error: "Invalid JSON in body" });
    }
  }
  if (!body) {
    return res.status(400).json({ error: "Empty request body" });
  }

  const incomingRounds = Array.isArray(body)
    ? body
    : (Array.isArray(body.rounds) ? body.rounds : [body]);

  const validRounds = incomingRounds.filter((r: any) => r && r.id);
  if (validRounds.length === 0) {
    return res.status(400).json({ error: "No valid round objects found" });
  }

  const current = getCachedData();
  if (!Array.isArray(current.rounds)) current.rounds = [];
  const deletedSet = await getAuthoritativeDeletedIdsSet();
  const clientId = req.headers['x-client-id'] || null;
  const savedRoundsList: any[] = [];

  try {
    for (const round of validRounds) {
      const existingCacheRound = current.rounds.find((r: any) => r && r.id === round.id) || null;
      const isStrict = round.status === 'completada';
      const txResult = await saveRoundTransactionally(round, existingCacheRound, deletedSet, isStrict);
      if (txResult.skippedDeleted || !txResult.savedRound) continue;

      const savedRound = txResult.savedRound;
      const idx = current.rounds.findIndex((r: any) => r && r.id === savedRound.id);
      if (idx >= 0) {
        current.rounds[idx] = savedRound;
      } else {
        current.rounds.unshift(savedRound);
      }
      savedRoundsList.push(savedRound);

      const eventType = savedRound.status === 'completada' ? 'round_completed' : 'round_updated';
      broadcastSse({
        type: eventType,
        round: savedRound,
        clientId,
        time: Date.now()
      });
      if (savedRound.status === 'completada' && (txResult as any).justCompleted && !Boolean(round?.silentReopenUpdate)) {
        getAdminUserIdsServer(savedRound.technicianId).then((adminIds) => {
          if (adminIds.length > 0) {
            return createNotificationsForUsersServer({
              userIds: adminIds,
              type: 'round_completed',
              title: `✅ Ronda Completada: ${savedRound.shift || 'Turno'}`,
              message: `${savedRound.technicianName || 'Técnico'} completó la ronda (${savedRound.compliancePercentage ?? 100}% cumplimiento)`,
              referenceId: savedRound.id,
              sseClientId: clientId
            });
          }
        }).catch(() => {});
      }
    }

    current.rounds = current.rounds.filter((r: any) => r && r.id && !deletedSet.has(r.id));
    sortRoundsDescendingInPlace(current.rounds);
    syncRoundAnomaliesToIncidents(current);
    scheduleSaveToDisk();

    if (savedRoundsList.some((r: any) => r?.status === 'completada' || (r?.anomalies && r.anomalies.length > 0))) {
      broadcastSse({
        type: 'data_updated',
        clientId,
        time: Date.now()
      });
    }

    res.json({
      success: true,
      count: savedRoundsList.length,
      rounds: savedRoundsList
    });
  } catch (err: any) {
    console.error('[PostgreSQL ROLLBACK] Error en POST /api/rounds:', err?.message || err);
    res.status(500).json({
      success: false,
      rolledBack: true,
      error: err?.message || 'Error guardando ronda en PostgreSQL (ROLLBACK ejecutado).'
    });
  }
});

// Endpoint multipart desacoplado para subir fotos binarias de rondas (sin JSON gigante ni bloqueo de estado)
app.post("/api/rounds/:id/photos/upload", uploadMemory.single('file'), async (req, res) => {
  const roundId = String(req.params.id || '').trim();
  if (!roundId) return res.status(400).json({ ok: false, saved: false, error: "ID de ronda requerido" });

  if (await isIdDeletedInServer(roundId)) {
    return res.status(410).json({ ok: false, saved: false, error: "La ronda fue eliminada previamente" });
  }

  const incoming = extractIncomingBinaryServer(req);
  if (!incoming || !incoming.buffer || incoming.buffer.length <= 0) {
    return res.status(400).json({ ok: false, saved: false, error: "Se requiere archivo binario de imagen válido" });
  }

  const body = (req.body && typeof req.body === 'object') ? req.body : {};
  const rawCid = String(body.client_photo_id || body.clientPhotoId || '').trim();
  const clientPhotoId = (rawCid || `auto-${crypto.createHash('sha256').update(incoming.buffer).digest('hex').slice(0, 24)}`).slice(0, 120);
  const sourceType = String(body.source_type || body.sourceType || 'checkpoint').trim().slice(0, 50);
  const checkpointId = body.checkpoint_id || body.point_id || body.checkpointId ? String(body.checkpoint_id || body.point_id || body.checkpointId).trim() : null;
  const fieldIndexRaw = body.field_index !== undefined ? body.field_index : body.fieldIndex;
  const fieldIndex = (fieldIndexRaw !== undefined && fieldIndexRaw !== null && fieldIndexRaw !== '' && Number.isFinite(Number(fieldIndexRaw)))
    ? Number(fieldIndexRaw)
    : null;

  const mimeType = incoming.mimeType && incoming.mimeType.startsWith('image/') ? incoming.mimeType : 'image/jpeg';
  const ext = mimeType.includes('webp') ? 'webp' : mimeType.includes('png') ? 'png' : 'jpg';
  const safeCidPart = clientPhotoId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  const safeRndPart = roundId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
  const sfId = `sf-rnd-${safeRndPart}-${safeCidPart}`;
  const viewUrl = `/api/files/${sfId}/view`;
  const photoRowId = `${roundId}::cid_${clientPhotoId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80)}`;

  const current = getCachedData();
  if (!Array.isArray(current.rounds)) current.rounds = [];

  const attachUrlToRoundObject = (roundObj: any) => {
    if (!roundObj || typeof roundObj !== 'object') return roundObj;
    const nextRound = { ...roundObj };
    const idbPlaceholder = `idb-photo://${clientPhotoId}`;

    const attachToHolder = (holder: any, listKey: string, singleKey: string, cidMapKey: string) => {
      if (!holder || typeof holder !== 'object') return;
      const existingList = Array.isArray(holder[listKey])
        ? holder[listKey].filter((u: any) => typeof u === 'string' && u.trim() !== idbPlaceholder && u.trim() !== '')
        : [];
      const curSingle = typeof holder[singleKey] === 'string' && holder[singleKey].trim() !== idbPlaceholder ? holder[singleKey].trim() : '';
      if (curSingle && !existingList.includes(curSingle)) existingList.push(curSingle);
      if (!existingList.includes(viewUrl)) existingList.push(viewUrl);
      holder[listKey] = existingList;
      holder[singleKey] = existingList[existingList.length - 1] || viewUrl;
      const cidMap: Record<string, string> = (holder[cidMapKey] && typeof holder[cidMapKey] === 'object') ? { ...holder[cidMapKey] } : {};
      delete cidMap[idbPlaceholder];
      cidMap[viewUrl] = clientPhotoId;
      holder[cidMapKey] = cidMap;
    };

    if ((sourceType === 'checkpoint' || sourceType === 'checkpoint_field') && Array.isArray(nextRound.checkpoints) && checkpointId) {
      nextRound.checkpoints = nextRound.checkpoints.map((chk: any) => {
        if (!chk || chk.id !== checkpointId) return chk;
        const copyChk = { ...chk };
        if (sourceType === 'checkpoint_field' && fieldIndex !== null && Array.isArray(copyChk.measurementFields)) {
          copyChk.measurementFields = copyChk.measurementFields.map((mf: any, idx: number) => {
            if (!mf || idx !== fieldIndex) return mf;
            const copyMf = { ...mf };
            attachToHolder(copyMf, 'photos', 'photoUrl', 'photoClientIds');
            return copyMf;
          });
        } else {
          attachToHolder(copyChk, 'photos', 'photoUrl', 'photoClientIds');
        }
        return copyChk;
      });
    } else if (sourceType.startsWith('meter_') && nextRound.meterReadings && typeof nextRound.meterReadings === 'object') {
      const mr = { ...nextRound.meterReadings };
      if (sourceType === 'meter_water') attachToHolder(mr, 'waterMeterPhotos', 'waterMeterPhotoUrl', 'waterPhotoClientIds');
      else if (sourceType === 'meter_electric') attachToHolder(mr, 'electricMeterPhotos', 'electricMeterPhotoUrl', 'electricPhotoClientIds');
      else if (sourceType === 'meter_gas') attachToHolder(mr, 'gasMeterPhotos', 'gasMeterPhotoUrl', 'gasPhotoClientIds');
      else if (sourceType === 'meter_custom' && checkpointId) {
        const cmKey = checkpointId.replace(/^custom:/, '');
        const customMeters = { ...(mr.customMeters || {}) };
        const cm = { ...(customMeters[cmKey] || {}) };
        attachToHolder(cm, 'photos', 'photoUrl', 'photoClientIds');
        customMeters[cmKey] = cm;
        mr.customMeters = customMeters;
      }
      nextRound.meterReadings = mr;
    } else if (sourceType === 'anomaly' && Array.isArray(nextRound.anomalies) && checkpointId) {
      nextRound.anomalies = nextRound.anomalies.map((a: any) => {
        if (!a || a.id !== checkpointId) return a;
        const copyA = { ...a };
        attachToHolder(copyA, 'photos', 'photoUrl', 'photoClientIds');
        return copyA;
      });
    } else {
      attachToHolder(nextRound, 'photos', 'photoUrl', 'photoClientIds');
    }
    return nextRound;
  };

  if (!pgPool) {
    const savedBin = await upsertStoredFileBinaryServer(sfId, incoming.buffer, `${sfId}.${ext}`, mimeType);
    const idx = current.rounds.findIndex((r: any) => r && r.id === roundId);
    if (idx >= 0) {
      current.rounds[idx] = attachUrlToRoundObject(current.rounds[idx]);
      scheduleSaveToDisk();
    }
    return res.json({
      success: true,
      ok: true,
      saved: true,
      clientPhotoId,
      client_photo_id: clientPhotoId,
      storedFileId: sfId,
      photoUrl: viewUrl,
      url: viewUrl,
      sha256: savedBin.checksum,
      byte_size: savedBin.byte_size
    });
  }

  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');
    const savedBin = await upsertStoredFileBinaryServer(sfId, incoming.buffer, `${sfId}.${ext}`, mimeType, client, {
      entityType: 'round_photo',
      entityId: roundId
    });

    await client.query(
      `INSERT INTO round_photos
         (id, round_id, source_type, checkpoint_id, field_index, client_photo_id, data_url, size_bytes, stored_file_id, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, CURRENT_TIMESTAMP)
       ON CONFLICT (round_id, client_photo_id) WHERE client_photo_id IS NOT NULL DO UPDATE SET
         data_url = EXCLUDED.data_url,
         size_bytes = EXCLUDED.size_bytes,
         stored_file_id = EXCLUDED.stored_file_id,
         updated_at = CURRENT_TIMESTAMP`,
      [photoRowId, roundId, sourceType, checkpointId, fieldIndex, clientPhotoId, viewUrl, savedBin.byte_size, sfId]
    );

    const rQ = await client.query('SELECT data FROM rounds WHERE id = $1 FOR UPDATE', [roundId]);
    let updatedRound: any = null;
    if (rQ.rows && rQ.rows[0]?.data) {
      updatedRound = attachUrlToRoundObject(rQ.rows[0].data);
      await client.query('UPDATE rounds SET data = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1', [roundId, JSON.stringify(updatedRound)]);
      if ((sourceType === 'checkpoint' || sourceType === 'checkpoint_field') && checkpointId && Array.isArray(updatedRound.checkpoints)) {
        const chkIdx = updatedRound.checkpoints.findIndex((c: any) => c && c.id === checkpointId);
        if (chkIdx >= 0) {
          await client.query(
            'UPDATE round_checkpoints SET data = $3, updated_at = CURRENT_TIMESTAMP WHERE round_id = $1 AND checkpoint_index = $2',
            [roundId, chkIdx, JSON.stringify(updatedRound.checkpoints[chkIdx])]
          );
        }
      }
    }

    await client.query('COMMIT');

    if (updatedRound) {
      const idx = current.rounds.findIndex((r: any) => r && r.id === roundId);
      if (idx >= 0) current.rounds[idx] = updatedRound;
      scheduleSaveToDisk();
    }

    const clientId = req.headers['x-client-id'] || null;
    broadcastSse({
      type: 'round_photo_synced',
      roundId,
      clientPhotoId,
      client_photo_id: clientPhotoId,
      photoUrl: viewUrl,
      url: viewUrl,
      checkpointId,
      sourceType,
      clientId,
      time: Date.now()
    });

    return res.json({
      success: true,
      ok: true,
      saved: true,
      clientPhotoId,
      client_photo_id: clientPhotoId,
      storedFileId: sfId,
      photoUrl: viewUrl,
      url: viewUrl,
      sha256: savedBin.checksum,
      byte_size: savedBin.byte_size
    });
  } catch (err: any) {
    try { await client.query('ROLLBACK'); } catch {}
    console.error(`[PostgreSQL] Error subiendo foto de ronda ${roundId}:`, err?.message || err);
    return res.status(500).json({ ok: false, saved: false, error: err?.message || 'Error guardando foto en PostgreSQL' });
  } finally {
    client.release();
  }
});

const handleUpdateRoundRoute = async (req: express.Request, res: express.Response) => {
  const { id } = req.params;
  if (!id) return res.status(400).json({ error: "Round ID is required" });
  if (await isIdDeletedInServer(id)) {
    return res.status(410).json({ error: "Deleted", id });
  }
  const updates = { ...(req.body || {}), id };
  const current = getCachedData();
  if (!Array.isArray(current.rounds)) current.rounds = [];
  const deletedSet = await getAuthoritativeDeletedIdsSet();
  const clientId = req.headers['x-client-id'] || null;

  try {
    let idx = current.rounds.findIndex((r: any) => r && r.id === id);
    let existingCacheRound = idx >= 0 ? current.rounds[idx] : null;
    if (!existingCacheRound && pgPool) {
      existingCacheRound = await pgGet('rounds', id);
    }

    const txResult = await saveRoundTransactionally(updates, existingCacheRound, deletedSet, false);
    if (txResult.skippedDeleted || !txResult.savedRound) {
      return res.status(410).json({ error: "Deleted", id });
    }

    const savedRound = txResult.savedRound;
    idx = current.rounds.findIndex((r: any) => r && r.id === id);
    if (idx >= 0) current.rounds[idx] = savedRound;
    else current.rounds.unshift(savedRound);

    sortRoundsDescendingInPlace(current.rounds);
    syncRoundAnomaliesToIncidents(current);
    scheduleSaveToDisk();

    const eventType = savedRound.status === 'completada' ? 'round_completed' : 'round_updated';
    broadcastSse({ type: eventType, round: savedRound, clientId, time: Date.now() });
    broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
    if (savedRound.status === 'completada' && (txResult as any).justCompleted && !Boolean(req.body?.silentReopenUpdate)) {
      getAdminUserIdsServer(savedRound.technicianId).then((adminIds) => {
        if (adminIds.length > 0) {
          return createNotificationsForUsersServer({
            userIds: adminIds,
            type: 'round_completed',
            title: `✅ Ronda Completada: ${savedRound.shift || 'Turno'}`,
            message: `${savedRound.technicianName || 'Técnico'} completó la ronda (${savedRound.compliancePercentage ?? 100}% cumplimiento)`,
            referenceId: savedRound.id,
            sseClientId: clientId
          });
        }
      }).catch(() => {});
    }
    return res.json({ success: true, status: "success", round: savedRound });
  } catch (err: any) {
    console.error(`[PostgreSQL] Error updating round ${id}:`, err?.message || err);
    return res.status(503).json({
      success: false,
      error: err?.message || "PostgreSQL save failed for round update"
    });
  }
};
app.put("/api/rounds/:id", handleUpdateRoundRoute);
app.patch("/api/rounds/:id", handleUpdateRoundRoute);

app.delete("/api/rounds/:id/photos", async (req, res) => {
  const actor = await resolveRequestActorServer(req);
  const isStrictAdminActor = Boolean(actor && isAdminUserServer(actor));
  const { id } = req.params;
  const { photoUrl, clientPhotoId, checkpointId, fieldIndex } = req.body || {};
  const clientId = req.headers['x-client-id'] || null;
  if (!id) return res.status(400).json({ error: "Round ID is required" });

  const rawUrl = typeof photoUrl === 'string' ? photoUrl.trim() : '';
  const rawCid = typeof clientPhotoId === 'string' ? clientPhotoId.trim() : '';
  if (!rawUrl && !rawCid) {
    return res.status(400).json({ error: "photoUrl or clientPhotoId is required" });
  }

  const targetKeys = new Set<string>();
  if (rawUrl) {
    targetKeys.add(rawUrl);
    targetKeys.add(normalizePhotoIdentityServer(rawUrl));
    try {
      const ck = computePhotoContentKeyServer(rawUrl);
      if (ck) targetKeys.add(ck);
    } catch {}
  }
  if (rawCid) targetKeys.add(rawCid);

  const shouldRemoveUrl = (u: any, cids?: Record<string, string> | null) => {
    if (typeof u !== 'string') return false;
    const t = u.trim();
    if (!t) return true;
    const norm = normalizePhotoIdentityServer(t);
    const cid = cids?.[t] || cids?.[norm];
    if (targetKeys.has(t) || targetKeys.has(norm) || (cid && targetKeys.has(cid))) return true;
    try {
      if (targetKeys.has(computePhotoContentKeyServer(t))) return true;
    } catch {}
    return false;
  };

  const stripFromBucket = (urls: any, singleUrl: any, cids: any) => {
    const merged = mergeUniquePhotosServer(urls, singleUrl);
    const nextPhotos: string[] = [];
    const nextCids: Record<string, string> = {};
    for (const u of merged) {
      if (shouldRemoveUrl(u, cids)) {
        const norm = normalizePhotoIdentityServer(u);
        const matchedCid = cids?.[u] || cids?.[norm];
        if (matchedCid) targetKeys.add(matchedCid);
        continue;
      }
      nextPhotos.push(u);
      const norm = normalizePhotoIdentityServer(u);
      const cid = cids?.[u] || cids?.[norm];
      if (cid) nextCids[u] = cid;
    }
    return {
      photos: nextPhotos,
      photoUrl: nextPhotos[nextPhotos.length - 1] || undefined,
      photoClientIds: Object.keys(nextCids).length > 0 ? nextCids : undefined
    };
  };

  const applyPhotoRemovalToRoundObj = (roundObj: any) => {
    const next = { ...roundObj };
    const existingTombstones = Array.isArray(next.deletedPhotoKeys) ? next.deletedPhotoKeys : [];

    if (Array.isArray(next.checkpoints)) {
      next.checkpoints = next.checkpoints.map((chk: any) => {
        if (!chk) return chk;
        const cRes = stripFromBucket(chk.photos, chk.photoUrl, chk.photoClientIds);
        const outChk: any = { ...chk };
        if (cRes.photos.length > 0) {
          outChk.photos = cRes.photos;
          outChk.photoUrl = cRes.photoUrl;
        } else {
          delete outChk.photos;
          delete outChk.photoUrl;
        }
        if (cRes.photoClientIds) outChk.photoClientIds = cRes.photoClientIds;
        else delete outChk.photoClientIds;

        if (Array.isArray(chk.measurementFields)) {
          outChk.measurementFields = chk.measurementFields.map((f: any) => {
            if (!f) return f;
            const fRes = stripFromBucket(f.photos, f.photoUrl, f.photoClientIds);
            const outF: any = { ...f };
            if (fRes.photos.length > 0) {
              outF.photos = fRes.photos;
              outF.photoUrl = fRes.photoUrl;
            } else {
              delete outF.photos;
              delete outF.photoUrl;
            }
            if (fRes.photoClientIds) outF.photoClientIds = fRes.photoClientIds;
            else delete outF.photoClientIds;
            return outF;
          });
        }
        return outChk;
      });
    }

    if (next.meterReadings && typeof next.meterReadings === 'object') {
      const mr = { ...next.meterReadings };
      const wRes = stripFromBucket(mr.waterMeterPhotos, mr.waterMeterPhotoUrl, mr.waterPhotoClientIds);
      if (wRes.photos.length > 0) { mr.waterMeterPhotos = wRes.photos; mr.waterMeterPhotoUrl = wRes.photoUrl; }
      else { delete mr.waterMeterPhotos; delete mr.waterMeterPhotoUrl; }
      if (wRes.photoClientIds) mr.waterPhotoClientIds = wRes.photoClientIds; else delete mr.waterPhotoClientIds;

      const eRes = stripFromBucket(mr.electricMeterPhotos, mr.electricMeterPhotoUrl, mr.electricPhotoClientIds);
      if (eRes.photos.length > 0) { mr.electricMeterPhotos = eRes.photos; mr.electricMeterPhotoUrl = eRes.photoUrl; }
      else { delete mr.electricMeterPhotos; delete mr.electricMeterPhotoUrl; }
      if (eRes.photoClientIds) mr.electricPhotoClientIds = eRes.photoClientIds; else delete mr.electricPhotoClientIds;

      const gRes = stripFromBucket(mr.gasMeterPhotos, mr.gasMeterPhotoUrl, mr.gasPhotoClientIds);
      if (gRes.photos.length > 0) { mr.gasMeterPhotos = gRes.photos; mr.gasMeterPhotoUrl = gRes.photoUrl; }
      else { delete mr.gasMeterPhotos; delete mr.gasMeterPhotoUrl; }
      if (gRes.photoClientIds) mr.gasPhotoClientIds = gRes.photoClientIds; else delete mr.gasPhotoClientIds;

      if (mr.customMeters && typeof mr.customMeters === 'object') {
        const nextCm: Record<string, any> = {};
        for (const [k, v] of Object.entries(mr.customMeters) as [string, any][]) {
          if (!v) continue;
          const cmRes = stripFromBucket(v.photos, v.photoUrl, v.photoClientIds);
          const outCm: any = { ...v };
          if (cmRes.photos.length > 0) { outCm.photos = cmRes.photos; outCm.photoUrl = cmRes.photoUrl; }
          else { delete outCm.photos; delete outCm.photoUrl; }
          if (cmRes.photoClientIds) outCm.photoClientIds = cmRes.photoClientIds; else delete outCm.photoClientIds;
          nextCm[k] = outCm;
        }
        mr.customMeters = nextCm;
      }
      next.meterReadings = mr;
    }

    if (Array.isArray(next.anomalies)) {
      next.anomalies = next.anomalies.map((a: any) => {
        if (!a) return a;
        const aRes = stripFromBucket(a.photos, a.photoUrl, a.photoClientIds);
        const outA: any = { ...a };
        if (aRes.photos.length > 0) { outA.photos = aRes.photos; outA.photoUrl = aRes.photoUrl; }
        else { delete outA.photos; delete outA.photoUrl; }
        if (aRes.photoClientIds) outA.photoClientIds = aRes.photoClientIds; else delete outA.photoClientIds;
        return outA;
      });
    }

    if (Array.isArray(next.photos)) {
      const rRes = stripFromBucket(next.photos, null, next.photoClientIds);
      if (rRes.photos.length > 0) next.photos = rRes.photos; else delete next.photos;
      if (rRes.photoClientIds) next.photoClientIds = rRes.photoClientIds; else delete next.photoClientIds;
    }

    next.deletedPhotoKeys = Array.from(new Set([...existingTombstones, ...Array.from(targetKeys)]));
    next.lastUpdated = new Date().toISOString();
    return next;
  };

  const store = getCachedData();
  if (!Array.isArray(store.rounds)) store.rounds = [];
  const idx = store.rounds.findIndex((r: any) => r && r.id === id);

  if (pgPool) {
    const client = await pgPool.connect();
    try {
      await client.query('BEGIN');
      const existingRes = await client.query('SELECT data FROM rounds WHERE id = $1 FOR UPDATE', [id]);
      const baseRound = existingRes.rows[0]?.data || (idx >= 0 ? store.rounds[idx] : null);
      if (!baseRound) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: "Round not found" });
      }
      if (baseRound.status === 'completada' && !isStrictAdminActor) {
        await client.query('ROLLBACK');
        return res.status(403).json({
          error: "Solo un Administrador autorizado puede eliminar fotos de una ronda completada."
        });
      }
      const updatedRound = applyPhotoRemovalToRoundObj(baseRound);

      const sfMatch = rawUrl ? /^\/api\/files\/([^/?#]+)\/(?:view|content)/.exec(rawUrl) : null;
      const targetSfId = sfMatch && sfMatch[1] ? sfMatch[1] : null;
      await client.query(
        `DELETE FROM round_photos
         WHERE round_id = $1
           AND (
             ($2 <> '' AND client_photo_id = $2)
             OR ($3 <> '' AND data_url = $3)
             OR ($4 <> '' AND stored_file_id = $4)
           )`,
        [id, rawCid, rawUrl, targetSfId || '']
      );

      await client.query(
        `UPDATE rounds SET data = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [id, JSON.stringify(updatedRound)]
      );

      if (Array.isArray(updatedRound.checkpoints)) {
        for (let cIdx = 0; cIdx < updatedRound.checkpoints.length; cIdx++) {
          const chk = updatedRound.checkpoints[cIdx];
          if (checkpointId && String(chk?.id) !== String(checkpointId) && fieldIndex === undefined) continue;
          await client.query(
            `UPDATE round_checkpoints SET data = $3, updated_at = CURRENT_TIMESTAMP WHERE round_id = $1 AND checkpoint_index = $2`,
            [id, cIdx, JSON.stringify(chk || {})]
          );
        }
      }

      await client.query('COMMIT');
      if (idx >= 0) store.rounds[idx] = updatedRound;
      else store.rounds.unshift(updatedRound);
      scheduleSaveToDisk();
      broadcastSse({ type: 'round_updated', round: updatedRound, clientId, time: Date.now() });
      broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
      return res.json({ success: true, status: 'deleted', round: updatedRound });
    } catch (txErr: any) {
      await client.query('ROLLBACK').catch(() => {});
      console.error(`[PostgreSQL ROLLBACK] Error deleting round photo on ${id}:`, txErr?.message || txErr);
      return res.status(503).json({ success: false, error: "PostgreSQL delete failed for round photo" });
    } finally {
      client.release();
    }
  }

  const baseRound = idx >= 0 ? store.rounds[idx] : null;
  if (!baseRound) return res.status(404).json({ error: "Round not found" });
  if (baseRound.status === 'completada' && !isStrictAdminActor) {
    return res.status(403).json({
      error: "Solo un Administrador autorizado puede eliminar fotos de una ronda completada."
    });
  }
  const updatedRound = applyPhotoRemovalToRoundObj(baseRound);
  store.rounds[idx] = updatedRound;
  scheduleSaveToDisk();
  broadcastSse({ type: 'round_updated', round: updatedRound, clientId, time: Date.now() });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  return res.json({ success: true, status: 'deleted', round: updatedRound });
});

app.delete("/api/rounds/:id", async (req, res) => {
  const actor = await requireStrictAdminActorServer(req, res);
  if (!actor) return;
  const { id } = req.params;
  const clientId = req.headers['x-client-id'] || null;
  const delResult = await pgDelete('rounds', id);
  if (!delResult.ok) {
    return res.status(delResult.status).json({ error: delResult.error || "No se pudo eliminar la ronda", id });
  }
  registerDeletion(id);
  const cache = getCachedData();
  if (Array.isArray(cache.rounds)) {
    cache.rounds = cache.rounds.filter((r: any) => r && r.id !== id);
  }
  scheduleSaveToDisk();
  broadcastSse({
    type: 'round_deleted',
    roundId: id,
    clientId,
    time: Date.now()
  });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ status: "deleted", id });
});

app.delete("/api/requests/:id", async (req, res) => {
  const actor = await requireStrictAdminActorServer(req, res);
  if (!actor) return;
  const { id } = req.params;
  const clientId = req.headers['x-client-id'] || null;
  const delResult = await pgDelete('requests', id);
  if (!delResult.ok) {
    return res.status(delResult.status).json({ error: delResult.error || "No se pudo eliminar la solicitud", id });
  }
  registerDeletion(id);
  const cache = getCachedData();
  if (Array.isArray(cache.requests)) {
    cache.requests = cache.requests.filter((r: any) => r && r.id !== id);
  }
  scheduleSaveToDisk();
  broadcastSse({
    type: 'request_deleted',
    requestId: id,
    clientId,
    time: Date.now()
  });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ status: "deleted", id });
});

app.delete("/api/incidents/:id", async (req, res) => {
  const actor = await requireStrictAdminActorServer(req, res);
  if (!actor) return;
  const { id } = req.params;
  const clientId = req.headers['x-client-id'] || null;
  const delResult = await pgDelete('incidents', id);
  if (!delResult.ok) {
    return res.status(delResult.status).json({ error: delResult.error || "No se pudo eliminar la incidencia", id });
  }
  registerDeletion(id);
  const cache = getCachedData();
  if (Array.isArray(cache.incidents)) {
    cache.incidents = cache.incidents.filter((i: any) => i && i.id !== id);
  }
  if (Array.isArray(cache.rounds)) {
    for (let i = 0; i < cache.rounds.length; i++) {
      const r = cache.rounds[i];
      if (r && Array.isArray(r.anomalies) && r.anomalies.length > 0) {
        const nextAnomalies = r.anomalies.filter((a: any) => {
          if (!a) return false;
          const anomId = a.id || `inc-anom-${r.id}-${String(a.title || '').replace(/\s+/g, '_')}`;
          const canonicalId = CANONICAL_INCIDENT_MAP[anomId] || anomId;
          return a.id !== id && anomId !== id && canonicalId !== id;
        });
        if (nextAnomalies.length !== r.anomalies.length) {
          cache.rounds[i] = { ...r, anomalies: nextAnomalies, anomaliesCount: nextAnomalies.length };
          await pgUpsert('rounds', r.id, cache.rounds[i], false);
        }
      }
    }
  }
  scheduleSaveToDisk();
  broadcastSse({
    type: 'incident_deleted',
    incidentId: id,
    clientId,
    time: Date.now()
  });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ status: "deleted", id });
});

app.delete("/api/users/:id", async (req, res) => {
  const actor = await requireStrictAdminActorServer(req, res);
  if (!actor) return;
  const { id } = req.params;
  const clientId = req.headers['x-client-id'] || null;
  const store = getCachedData();
  const delResult = await pgDelete('users', id);
  if (!delResult.ok) {
    return res.status(delResult.status).json({ error: delResult.error || "PostgreSQL delete failed for user", id });
  }
  console.log(`[PostgreSQL] User ${id} deleted from PostgreSQL users table.`);

  registerDeletion(id);
  if (Array.isArray(store.users)) {
    store.users = store.users.filter((u: any) => u.id !== id);
  }

  scheduleSaveToDisk();
  broadcastSse({
    type: 'user_deleted',
    userId: id,
    clientId,
    time: Date.now()
  });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ status: "deleted", id });
});

// Shift Swaps
app.get("/api/shift-swaps", async (_req, res) => {
  const store = getCachedData();
  if (pgPool) {
    try {
      const q = await pgPool.query('SELECT id, data FROM shift_swaps ORDER BY updated_at DESC');
      const pgSwaps = (q.rows || []).map((r: any) => (r && r.data && typeof r.data === 'object') ? { ...r.data, id: r.data.id || r.id } : null).filter(Boolean);
      store.shiftSwaps = pgSwaps;
      return res.json(pgSwaps);
    } catch (e) {
      console.warn("[PostgreSQL] Notice loading shift swaps from DB:", (e as any)?.message || e);
    }
  }
  res.json(store.shiftSwaps || []);
});
app.post("/api/shift-swaps", async (req, res) => {
  const item = req.body;
  if (!item || !item.id) return res.status(400).json({ error: "Invalid swap data" });
  if (await isIdDeletedInServer(item.id) && !item.forceRestore) {
    return res.status(410).json({ error: "Deleted", id: item.id });
  }
  const store = getCachedData();
  if (!Array.isArray(store.shiftSwaps)) store.shiftSwaps = [];
  const idx = store.shiftSwaps.findIndex((s: any) => s.id === item.id);
  const existing = idx >= 0 ? store.shiftSwaps[idx] : null;
  const savedSwap = { ...(existing || {}), ...item, updatedAt: monotonicUpdatedAt(existing, item.updatedAt) };
  if (idx >= 0) store.shiftSwaps[idx] = savedSwap;
  else store.shiftSwaps.push(savedSwap);
  const pgOk = await pgUpsert('shift_swaps', savedSwap.id, savedSwap, Boolean(item.forceRestore));
  if (pgPool && !pgOk) return res.status(503).json({ error: "PostgreSQL save failed" });
  scheduleSaveToDisk();
  const clientId = req.headers['x-client-id'] || null;
  broadcastSse({ type: 'swap_updated', swap: savedSwap, clientId, time: Date.now() });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ status: "success", swap: savedSwap });
});
const handleUpdateShiftSwapRoute = async (req: express.Request, res: express.Response) => {
  const { id } = req.params;
  if (!id) return res.status(400).json({ error: "Swap ID is required" });
  if (await isIdDeletedInServer(id)) return res.status(410).json({ error: "Deleted", id });
  const store = getCachedData();
  if (!Array.isArray(store.shiftSwaps)) store.shiftSwaps = [];
  const idx = store.shiftSwaps.findIndex((s: any) => s && s.id === id);
  const existing = idx >= 0 ? store.shiftSwaps[idx] : (pgPool ? await pgGet('shift_swaps', id) : null);
  const savedSwap = { ...(existing || {}), ...(req.body || {}), id, updatedAt: monotonicUpdatedAt(existing, req.body?.updatedAt) };
  const pgOk = await pgUpsert('shift_swaps', id, savedSwap, false);
  if (pgPool && !pgOk) return res.status(503).json({ error: "PostgreSQL save failed" });
  if (idx >= 0) store.shiftSwaps[idx] = savedSwap;
  else store.shiftSwaps.push(savedSwap);
  scheduleSaveToDisk();
  const clientId = req.headers['x-client-id'] || null;
  broadcastSse({ type: 'swap_updated', swap: savedSwap, clientId, time: Date.now() });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ status: "success", swap: savedSwap });
};
app.put("/api/shift-swaps/:id", handleUpdateShiftSwapRoute);
app.patch("/api/shift-swaps/:id", handleUpdateShiftSwapRoute);

// Accent-insensitive text normalization helper (zero dependency on PostgreSQL unaccent extension)
const ACCENT_FROM_SQL = 'áéíóúàèìòùäëïöüâêîôûñçÁÉÍÓÚÀÈÌÒÙÄËÏÖÜÂÊÎÔÛÑÇ';
const ACCENT_TO_SQL   = 'aeiouaeiouaeiouaeiouncaeiouaeiouaeiouaeiounc';
function normalizeSearchTextServer(value: string): string {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function buildFolderPathMapServer(folders: Array<{ id: string; name: string; parentFolderId?: string | null }>): Map<string, string> {
  const byId = new Map<string, { id: string; name: string; parentFolderId?: string | null }>();
  for (const f of folders) {
    if (f && f.id) byId.set(f.id, f);
  }
  const pathMap = new Map<string, string>();
  const resolvePath = (folderId: string): string => {
    if (pathMap.has(folderId)) return pathMap.get(folderId)!;
    const parts: string[] = [];
    const seen = new Set<string>();
    let currId: string | null | undefined = folderId;
    while (currId && !seen.has(currId)) {
      const node = byId.get(currId);
      if (!node) break;
      seen.add(currId);
      parts.unshift(node.name || 'Carpeta');
      currId = node.parentFolderId && node.parentFolderId !== node.id && byId.has(node.parentFolderId)
        ? node.parentFolderId
        : null;
    }
    const joined = parts.join(' / ');
    pathMap.set(folderId, joined);
    return joined;
  };
  for (const f of folders) {
    if (f?.id) resolvePath(f.id);
  }
  return pathMap;
}

// Recursive metadata-only search for Hojas de Vida de Equipos (zero BYTEA, zero Base64)
const handleEquipmentDocsSearch = async (req: express.Request, res: express.Response) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  const rawQuery = String(req.query.q || '').trim();
  if (!rawQuery) {
    return res.json({ ok: true, query: '', folders: [], documents: [] });
  }
  const normQuery = normalizeSearchTextServer(rawQuery);
  const likePattern = `%${normQuery.replace(/[%_\\]/g, '\\$&')}%`;
  const store = getCachedData();

  try {
    if (pgPool) {
      const [allFoldersQ, matchFoldersQ, matchDocsQ] = await Promise.all([
        pgPool.query(`
          SELECT id, COALESCE(data->>'name', '') AS name,
                 COALESCE(NULLIF(parent_folder_id, ''), NULLIF(data->>'parentFolderId', '')) AS parent_folder_id
          FROM document_folders
        `),
        pgPool.query(
          `SELECT id,
                  (data - 'rawBase64' - 'masterRawBase64') AS meta,
                  COALESCE(NULLIF(parent_folder_id, ''), NULLIF(data->>'parentFolderId', '')) AS parent_folder_id,
                  updated_at
           FROM document_folders
           WHERE LOWER(TRANSLATE(COALESCE(data->>'name', ''), $1, $2)) LIKE $3 ESCAPE '\\'
              OR LOWER(TRANSLATE(COALESCE(data->>'description', ''), $1, $2)) LIKE $3 ESCAPE '\\'
              OR LOWER(TRANSLATE(COALESCE(data->>'category', ''), $1, $2)) LIKE $3 ESCAPE '\\'
           ORDER BY LOWER(COALESCE(data->>'name', '')) ASC
           LIMIT 250`,
          [ACCENT_FROM_SQL, ACCENT_TO_SQL, likePattern]
        ),
        pgPool.query(
          `SELECT u.id,
                  u.stored_file_id,
                  COALESCE(u.sha256, u.data->>'sha256') AS sha256,
                  COALESCE(u.version, 1) AS version,
                  (u.data - 'rawBase64' - 'masterRawBase64' - 'sheets') AS meta,
                  u.updated_at
           FROM uploaded_documents u
           WHERE LOWER(TRANSLATE(COALESCE(u.data->>'name', ''), $1, $2)) LIKE $3 ESCAPE '\\'
              OR LOWER(TRANSLATE(COALESCE(u.data->>'title', ''), $1, $2)) LIKE $3 ESCAPE '\\'
              OR LOWER(TRANSLATE(COALESCE(u.data->>'category', ''), $1, $2)) LIKE $3 ESCAPE '\\'
              OR LOWER(TRANSLATE(COALESCE(u.data->>'notes', ''), $1, $2)) LIKE $3 ESCAPE '\\'
           ORDER BY LOWER(COALESCE(u.data->>'name', '')) ASC
           LIMIT 500`,
          [ACCENT_FROM_SQL, ACCENT_TO_SQL, likePattern]
        )
      ]);

      const folderListForPaths = (allFoldersQ.rows || []).map((r: any) => ({
        id: String(r.id),
        name: String(r.name || 'Carpeta'),
        parentFolderId: r.parent_folder_id || null
      }));
      const pathMap = buildFolderPathMapServer(folderListForPaths);

      const folders = (matchFoldersQ.rows || []).map((r: any) => {
        const meta = r.meta && typeof r.meta === 'object' ? r.meta : {};
        const parentId = r.parent_folder_id || meta.parentFolderId || null;
        return {
          ...meta,
          id: meta.id || r.id,
          parentFolderId: parentId || undefined,
          folderPath: parentId ? (pathMap.get(parentId) || 'Raíz') : 'Raíz'
        };
      });

      const documents = (matchDocsQ.rows || []).map((r: any) => {
        const meta = r.meta && typeof r.meta === 'object' ? r.meta : {};
        const folderId = meta.folderId || null;
        return {
          ...meta,
          id: meta.id || r.id,
          ...(r.stored_file_id ? { storedFileId: r.stored_file_id } : {}),
          ...(r.sha256 ? { sha256: r.sha256 } : {}),
          version: Number(r.version || meta.version || 1),
          sheets: [],
          hasRawBinary: true,
          isDeferredPayload: true,
          folderPath: folderId ? (pathMap.get(folderId) || 'Raíz') : 'Raíz'
        };
      });

      return res.json({ ok: true, query: rawQuery, folders, documents });
    }
  } catch (err: any) {
    console.error('[PostgreSQL] Error en búsqueda recursiva de Hojas de Vida:', {
      query: rawQuery,
      code: err?.code,
      detail: err?.detail,
      message: err?.message || err
    });
    return res.status(500).json({ ok: false, error: err?.message || 'Error consultando búsqueda en PostgreSQL' });
  }

  // Fallback in-memory search when PostgreSQL is unavailable (e.g., preview sandbox)
  const memFolders = Array.isArray(store.documentFolders) ? store.documentFolders : [];
  const memDocs = Array.isArray(store.uploadedDocuments) ? store.uploadedDocuments : [];
  const pathMap = buildFolderPathMapServer(
    memFolders.map((f: any) => ({ id: String(f.id), name: String(f.name || 'Carpeta'), parentFolderId: f.parentFolderId || null }))
  );

  const folders = memFolders
    .filter((f: any) => {
      if (!f) return false;
      const hay = normalizeSearchTextServer(`${f.name || ''} ${f.description || ''} ${f.category || ''}`);
      return hay.includes(normQuery);
    })
    .map((f: any) => ({
      ...f,
      folderPath: f.parentFolderId ? (pathMap.get(f.parentFolderId) || 'Raíz') : 'Raíz'
    }));

  const documents = memDocs
    .filter((d: any) => {
      if (!d) return false;
      const hay = normalizeSearchTextServer(`${d.name || ''} ${d.title || ''} ${d.category || ''} ${d.notes || ''}`);
      return hay.includes(normQuery);
    })
    .map((d: any) => {
      const { rawBase64: _r, masterRawBase64: _m, sheets: _s, ...meta } = d;
      return {
        ...meta,
        sheets: [],
        folderPath: d.folderId ? (pathMap.get(d.folderId) || 'Raíz') : 'Raíz'
      };
    });

  return res.json({ ok: true, query: rawQuery, folders, documents });
};

app.get("/api/equipment-docs/search", handleEquipmentDocsSearch);
app.get("/api/uploaded-documents/search", handleEquipmentDocsSearch);

// User module preferences (sort_by, sort_dir, view_mode, group_by, panes) persisted in PostgreSQL for ALL users
const VALID_SORT_FIELDS = new Set(['native', 'name', 'status', 'modifiedAt', 'type', 'size', 'createdAt', 'author', 'category', 'tags', 'title']);
const VALID_VIEW_MODES = new Set(['extra_large_icons', 'large_icons', 'medium_icons', 'small_icons', 'list', 'details', 'tiles', 'content']);
const VALID_GROUP_FIELDS = new Set(['none', 'category', 'type', 'status', 'author', 'modifiedAt']);
const memUserModulePrefs = new Map<string, any>();

app.get("/api/user-module-preferences/:moduleKey", async (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  const moduleKey = String(req.params.moduleKey || '').trim().slice(0, 100);
  const userId = String(req.headers['x-user-id'] || req.query.userId || '').trim().slice(0, 255);
  if (!moduleKey || !userId) {
    return res.status(400).json({ ok: false, error: 'userId y moduleKey son requeridos' });
  }
  try {
    if (pgPool) {
      const q = await pgPool.query(
        `SELECT user_id, module_key, sort_by, sort_dir, view_mode, group_by, show_details_pane, show_preview_pane, updated_at
         FROM user_module_preferences
         WHERE user_id = $1 AND module_key = $2
         LIMIT 1`,
        [userId, moduleKey]
      );
      if (q.rows && q.rows[0]) {
        const row = q.rows[0];
        return res.json({
          ok: true,
          found: true,
          preference: {
            userId: row.user_id,
            moduleKey: row.module_key,
            sortBy: row.sort_by,
            sortDir: row.sort_dir,
            viewMode: row.view_mode,
            groupBy: row.group_by,
            showDetailsPane: Boolean(row.show_details_pane),
            showPreviewPane: Boolean(row.show_preview_pane),
            updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : undefined
          }
        });
      }
      return res.json({ ok: true, found: false, preference: null });
    }
    const mem = memUserModulePrefs.get(`${userId}::${moduleKey}`) || null;
    return res.json({ ok: true, found: Boolean(mem), preference: mem });
  } catch (err: any) {
    console.error('[PostgreSQL] Error leyendo user_module_preferences:', {
      userId,
      moduleKey,
      code: err?.code,
      message: err?.message || err
    });
    return res.status(500).json({ ok: false, error: err?.message || 'Error consultando preferencias de usuario' });
  }
});

app.put("/api/user-module-preferences/:moduleKey", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const moduleKey = String(req.params.moduleKey || '').trim().slice(0, 100);
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const userId = String(req.headers['x-user-id'] || body.userId || req.query.userId || '').trim().slice(0, 255);
  if (!moduleKey || !userId) {
    return res.status(400).json({ ok: false, error: 'userId y moduleKey son requeridos' });
  }
  const sortBy = VALID_SORT_FIELDS.has(String(body.sortBy)) ? String(body.sortBy) : 'native';
  const sortDir = String(body.sortDir) === 'desc' ? 'desc' : 'asc';
  const viewMode = VALID_VIEW_MODES.has(String(body.viewMode)) ? String(body.viewMode) : 'medium_icons';
  const groupBy = VALID_GROUP_FIELDS.has(String(body.groupBy)) ? String(body.groupBy) : 'none';
  const showDetailsPane = Boolean(body.showDetailsPane);
  const showPreviewPane = Boolean(body.showPreviewPane);

  try {
    if (pgPool) {
      const q = await pgPool.query(
        `INSERT INTO user_module_preferences
           (user_id, module_key, sort_by, sort_dir, view_mode, group_by, show_details_pane, show_preview_pane, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_TIMESTAMP)
         ON CONFLICT (user_id, module_key) DO UPDATE SET
           sort_by = EXCLUDED.sort_by,
           sort_dir = EXCLUDED.sort_dir,
           view_mode = EXCLUDED.view_mode,
           group_by = EXCLUDED.group_by,
           show_details_pane = EXCLUDED.show_details_pane,
           show_preview_pane = EXCLUDED.show_preview_pane,
           updated_at = CURRENT_TIMESTAMP
         RETURNING user_id, module_key, sort_by, sort_dir, view_mode, group_by, show_details_pane, show_preview_pane, updated_at`,
        [userId, moduleKey, sortBy, sortDir, viewMode, groupBy, showDetailsPane, showPreviewPane]
      );
      const row = q.rows?.[0];
      return res.json({
        ok: true,
        saved: true,
        preference: {
          userId: row?.user_id || userId,
          moduleKey: row?.module_key || moduleKey,
          sortBy: row?.sort_by || sortBy,
          sortDir: row?.sort_dir || sortDir,
          viewMode: row?.view_mode || viewMode,
          groupBy: row?.group_by || groupBy,
          showDetailsPane: Boolean(row?.show_details_pane),
          showPreviewPane: Boolean(row?.show_preview_pane),
          updatedAt: row?.updated_at ? new Date(row.updated_at).toISOString() : new Date().toISOString()
        }
      });
    }
    const pref = {
      userId,
      moduleKey,
      sortBy,
      sortDir,
      viewMode,
      groupBy,
      showDetailsPane,
      showPreviewPane,
      updatedAt: new Date().toISOString()
    };
    memUserModulePrefs.set(`${userId}::${moduleKey}`, pref);
    return res.json({ ok: true, saved: true, preference: pref });
  } catch (err: any) {
    console.error('[PostgreSQL] Error guardando user_module_preferences:', {
      userId,
      moduleKey,
      code: err?.code,
      detail: err?.detail,
      message: err?.message || err
    });
    return res.status(500).json({ ok: false, saved: false, error: err?.message || 'Error guardando preferencias en PostgreSQL' });
  }
});

// Uploaded Documents (always metadata-only, zero BYTEA or Base64 in listings)
app.get("/api/uploaded-documents", async (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  const isLite = req.query.lite === '1' || req.query.lite === 'true';
  const store = getCachedData();
  if (pgPool) {
    try {
      if (isLite) {
        const qLite = await pgPool.query(PG_UPLOADED_DOCS_LITE_SQL);
        const liteDocs = (qLite.rows || []).map(mapPgLiteDocRow).filter(Boolean);
        return res.json(liteDocs);
      }
      const q = await pgPool.query(`SELECT id, sort_order, (data - 'rawBase64' - 'masterRawBase64') AS data FROM uploaded_documents ORDER BY sort_order ASC NULLS LAST, COALESCE(NULLIF(data->>'uploadDate',''), updated_at::text) ASC, updated_at ASC`);
      const pgDocs = (q.rows || []).map((r: any) => {
        if (!r || !r.data || typeof r.data !== 'object') return null;
        const rawSort = r.sort_order !== null && r.sort_order !== undefined
          ? Number(r.sort_order)
          : (r.data.sortOrder !== null && r.data.sortOrder !== undefined ? Number(r.data.sortOrder) : undefined);
        return {
          ...r.data,
          id: r.data.id || r.id,
          ...(rawSort !== undefined && Number.isFinite(rawSort) ? { sortOrder: rawSort } : {})
        };
      }).filter(Boolean);
      store.uploadedDocuments = pgDocs;
      return res.json(pgDocs);
    } catch (e) {
      console.warn("[PostgreSQL] Notice loading uploaded documents from DB:", (e as any)?.message || e);
    }
  }
  const docs = (store.uploadedDocuments || []).map((d: any) => {
    if (!d || typeof d !== 'object') return d;
    const { rawBase64: _r, masterRawBase64: _m, ...meta } = d;
    return meta;
  });
  res.json(isLite ? docs.map(buildLiteUploadedDocServer) : docs);
});
app.get("/api/uploaded-documents/:id", async (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  const { id } = req.params;
  if (await isIdDeletedInServer(id)) {
    return res.status(410).json({ error: "Deleted", id });
  }
  const store = getCachedData();
  let doc: any = null;
  let storedFileId: string | null = null;
  if (pgPool) {
    try {
      const q = await pgPool.query(
        `SELECT u.id, u.data, u.stored_file_id, u.original_xlsx_buffer,
                COALESCE(u.sha256, sf.checksum, u.data->>'sha256') AS sha256,
                COALESCE(u.version, sf.version, 1) AS version,
                sf.file_data, sf.mime_type
         FROM uploaded_documents u
         LEFT JOIN stored_files sf ON sf.id = u.stored_file_id
         WHERE u.id = $1 LIMIT 1`,
        [id]
      );
      if (q.rows && q.rows[0]?.data) {
        doc = {
          ...q.rows[0].data,
          id: q.rows[0].data.id || q.rows[0].id,
          ...(q.rows[0].sha256 ? { sha256: q.rows[0].sha256 } : {}),
          version: Number(q.rows[0].version || q.rows[0].data?.version || 1)
        };
        storedFileId = q.rows[0].stored_file_id || doc.storedFileId || null;
        if (storedFileId) doc.storedFileId = storedFileId;
        if (!doc.rawBase64 && q.rows[0].file_data) {
          const buf = Buffer.isBuffer(q.rows[0].file_data) ? q.rows[0].file_data : Buffer.from(q.rows[0].file_data);
          const mime = q.rows[0].mime_type || doc.mimeType || 'application/octet-stream';
          doc.rawBase64 = `data:${mime};base64,${buf.toString('base64')}`;
        }
        if (!doc.masterRawBase64 && q.rows[0].original_xlsx_buffer) {
          const mbuf = Buffer.isBuffer(q.rows[0].original_xlsx_buffer) ? q.rows[0].original_xlsx_buffer : Buffer.from(q.rows[0].original_xlsx_buffer);
          if (mbuf.length > 0) {
            const mmime = doc.mimeType || q.rows[0].mime_type || 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
            doc.masterRawBase64 = `data:${mmime};base64,${mbuf.toString('base64')}`;
          }
        }
        if (!doc.masterRawBase64) {
          const mQ = await pgPool.query(`SELECT file_data, mime_type FROM stored_files WHERE id = $1 LIMIT 1`, [`sf-master-${id}`]).catch(() => null);
          if (mQ?.rows?.[0]?.file_data) {
            const mbuf = Buffer.isBuffer(mQ.rows[0].file_data) ? mQ.rows[0].file_data : Buffer.from(mQ.rows[0].file_data);
            const mmime = mQ.rows[0].mime_type || doc.mimeType || 'application/octet-stream';
            doc.masterRawBase64 = `data:${mmime};base64,${mbuf.toString('base64')}`;
          }
        }
      }
    } catch {}
  }
  if (!doc && Array.isArray(store.uploadedDocuments)) {
    doc = store.uploadedDocuments.find((d: any) => d && d.id === id);
  }
  if (!doc) return res.status(404).json({ error: "Document not found", id });
  const normalized = {
    ...doc,
    id: doc.id || id,
    ...(storedFileId ? { storedFileId } : {}),
    isDeferredPayload: false,
    hasRawBinary: Boolean(doc.rawBase64 || doc.masterRawBase64 || storedFileId)
  };
  if (Array.isArray(store.uploadedDocuments)) {
    const idx = store.uploadedDocuments.findIndex((d: any) => d && d.id === id);
    if (idx >= 0) store.uploadedDocuments[idx] = normalized;
    else store.uploadedDocuments.push(normalized);
  }
  res.json(normalized);
});
const SERVER_EXTENSION_MIME_MAP: Record<string, string> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  csv: 'text/csv;charset=utf-8',
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  txt: 'text/plain;charset=utf-8',
  md: 'text/markdown;charset=utf-8',
  markdown: 'text/markdown;charset=utf-8',
  xml: 'application/xml;charset=utf-8',
  log: 'text/plain;charset=utf-8',
  json: 'application/json;charset=utf-8',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  zip: 'application/zip'
};

function resolveFileMetaServer(rawNameInput: string, storedMime?: string, extHint?: string, docType?: string) {
  const rawName = String(rawNameInput || 'documento').replace(/[^\w.\-\s()áéíóúÁÉÍÓÚñÑ]/g, '_');
  const hasExt = /\.[a-z0-9]{1,8}$/i.test(rawName);
  const fallbackExt = extHint
    ? `.${String(extHint).replace(/^\./, '')}`
    : docType === 'pdf'
      ? '.pdf'
      : (docType === 'excel' || docType === 'csv')
        ? '.xlsx'
        : '';
  const fileName = hasExt ? rawName : `${rawName}${fallbackExt}`;
  const ext = (String(extHint || fileName.split('.').pop() || '')).toLowerCase().replace(/^\./, '');
  const mappedMime = ext ? SERVER_EXTENSION_MIME_MAP[ext] : '';
  const cleanStoredMime = typeof storedMime === 'string' ? storedMime.trim() : '';
  const rawMime = mappedMime
    ? mappedMime
    : (cleanStoredMime && cleanStoredMime !== 'application/octet-stream' && cleanStoredMime !== 'binary/octet-stream'
      ? cleanStoredMime
      : (docType === 'pdf'
        ? 'application/pdf'
        : (docType === 'excel' || docType === 'csv')
          ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
          : 'application/octet-stream'));
  return { fileName, ext, rawMime };
}

async function resolveStoredDocumentBinary(id: string): Promise<{
  ok: boolean;
  status: number;
  error?: string;
  doc?: any;
  buffer?: Buffer;
  fileName?: string;
  rawMime?: string;
  ext?: string;
  checksum?: string;
  storedFileId?: string;
  thumbnailData?: Buffer | null;
  previewPdf?: Buffer | null;
}> {
  if (!id || typeof id !== 'string' || id.length > 255) {
    return { ok: false, status: 400, error: "Invalid document id" };
  }
  if (await isIdDeletedInServer(id)) {
    return { ok: false, status: 410, error: "Deleted" };
  }

  const store = getCachedData();
  let doc: any = null;

  // 0. Check dedicated document_blobs table FIRST (single source of truth for raw BYTEA)
  if (pgPool) {
    try {
      const dbQ = await pgPool.query(
        `SELECT db.file_id, db.file_data, db.mime_type, db.size_bytes, db.sha256, db.original_filename, db.version, db.updated_at,
                u.id AS doc_id, u.stored_file_id AS doc_sf_id, u.data->>'name' AS doc_name, u.data->>'type' AS doc_type,
                u.data->>'originalExtension' AS doc_orig_ext, u.document_key AS doc_key,
                u.last_saved_at AS doc_last_saved_at, u.last_save_error AS doc_last_save_error
         FROM document_blobs db
         LEFT JOIN uploaded_documents u ON (u.id = db.file_id OR u.stored_file_id = db.file_id)
         WHERE db.file_id = $1 OR db.file_id = ('sf-' || $1)
         ORDER BY CASE WHEN db.file_id = $1 THEN 0 ELSE 1 END
         LIMIT 1`,
        [id]
      );
      if (dbQ.rows && dbQ.rows[0]?.file_data) {
        const row = dbQ.rows[0];
        const buffer = Buffer.isBuffer(row.file_data) ? row.file_data : Buffer.from(row.file_data);
        if (buffer.length > 0) {
          const { fileName, ext, rawMime } = resolveFileMetaServer(
            row.doc_name || row.original_filename || id,
            row.mime_type,
            row.doc_orig_ext,
            row.doc_type
          );
          const checksum = row.sha256 || crypto.createHash('sha256').update(buffer).digest('hex');
          return {
            ok: true,
            status: 200,
            doc: {
              id: row.doc_id || row.file_id,
              name: row.doc_name || row.original_filename,
              version: Number(row.version || 1),
              documentKey: row.doc_key || null,
              updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : undefined,
              lastSavedAt: row.doc_last_saved_at ? new Date(row.doc_last_saved_at).toISOString() : (row.updated_at ? new Date(row.updated_at).toISOString() : undefined),
              lastSaveError: row.doc_last_save_error || null
            },
            buffer,
            fileName,
            rawMime,
            ext,
            checksum,
            storedFileId: row.doc_sf_id || row.file_id,
            thumbnailData: null,
            previewPdf: null
          };
        }
      }
    } catch {}
  }

  // 1. Check uploaded_documents FIRST so original_xlsx_buffer / sf-master-* is respected 1:1 for unmodified Excel/CSV
  if (pgPool) {
    try {
      const q = await pgPool.query(
        `SELECT
           u.id,
           u.stored_file_id,
           u.original_xlsx_buffer,
           u.data->>'sheetsModifiedAfterRaw' AS sheets_modified,
           sf.file_data AS sf_file_data,
           sf.mime_type AS sf_mime_type,
           sf.original_name AS sf_original_name,
           sf.checksum AS sf_checksum,
           sf.thumbnail_data AS sf_thumbnail_data,
           sf.preview_pdf AS sf_preview_pdf,
           sf.preview_hash AS sf_preview_hash,
           msf.file_data AS master_file_data,
           msf.checksum AS master_checksum,
           msf.preview_pdf AS master_preview_pdf,
           msf.preview_hash AS master_preview_hash,
           COALESCE(NULLIF(u.data->>'rawBase64', ''), NULLIF(u.data->>'masterRawBase64', '')) AS raw_base64,
           u.data->>'name' AS doc_name,
           u.data->>'mimeType' AS mime_type,
           u.data->>'type' AS doc_type,
           u.data->>'originalExtension' AS orig_ext,
           u.data->>'localPath' AS legacy_local_path,
           u.data->>'filePath' AS legacy_file_path,
           u.data->>'diskPath' AS legacy_disk_path,
           u.data->>'url' AS legacy_url,
           u.updated_at AS doc_updated_at
         FROM uploaded_documents u
         LEFT JOIN stored_files sf ON sf.id = u.stored_file_id
         LEFT JOIN stored_files msf ON msf.id = ('sf-master-' || u.id)
         WHERE u.id = $1 OR u.stored_file_id = $1
         LIMIT 1`,
        [id]
      );
      if (q.rows && q.rows[0]) {
        const row = q.rows[0];
        const isSpreadsheet = row.doc_type === 'excel' || row.doc_type === 'csv';
        const sheetsUnmodified = row.sheets_modified !== 'true';
        const rawBinCandidate = (isSpreadsheet && sheetsUnmodified)
          ? (row.original_xlsx_buffer || row.master_file_data || row.sf_file_data)
          : (row.sf_file_data || row.original_xlsx_buffer || row.master_file_data);
        if (rawBinCandidate) {
          const buffer = Buffer.isBuffer(rawBinCandidate) ? rawBinCandidate : Buffer.from(rawBinCandidate);
          const { fileName, ext, rawMime } = resolveFileMetaServer(
            row.doc_name || row.sf_original_name || `documento_${row.id}`,
            row.sf_mime_type || row.mime_type,
            row.orig_ext,
            row.doc_type
          );
          const checksum = ((isSpreadsheet && sheetsUnmodified) ? row.master_checksum : row.sf_checksum) ||
            crypto.createHash('sha256').update(buffer).digest('hex');
          const previewSfId = (isSpreadsheet && sheetsUnmodified && row.master_file_data)
            ? `sf-master-${row.id}`
            : (row.stored_file_id || (row.master_file_data ? `sf-master-${row.id}` : null));
          const cachedPdfRaw = (isSpreadsheet && sheetsUnmodified && row.master_preview_pdf && row.master_preview_hash === checksum)
            ? row.master_preview_pdf
            : (row.sf_preview_pdf && row.sf_preview_hash === checksum ? row.sf_preview_pdf : null);
          const previewPdf = cachedPdfRaw ? (Buffer.isBuffer(cachedPdfRaw) ? cachedPdfRaw : Buffer.from(cachedPdfRaw)) : null;
          const thumbnailData = row.sf_thumbnail_data
            ? (Buffer.isBuffer(row.sf_thumbnail_data) ? row.sf_thumbnail_data : Buffer.from(row.sf_thumbnail_data))
            : null;
          return {
            ok: true,
            status: 200,
            doc: { id: row.id, name: row.doc_name, updatedAt: row.doc_updated_at ? new Date(row.doc_updated_at).toISOString() : undefined },
            buffer,
            fileName,
            rawMime,
            ext,
            checksum,
            storedFileId: previewSfId || row.stored_file_id || undefined,
            thumbnailData,
            previewPdf
          };
        }

        // Auto-migración segura desde disco local antiguo -> PostgreSQL BYTEA si el archivo aún existe en el contenedor
        const legacyPathCandidates = [
          row.legacy_local_path,
          row.legacy_file_path,
          row.legacy_disk_path,
          (typeof row.legacy_url === 'string' && row.legacy_url.startsWith('/uploads/')) ? `.${row.legacy_url}` : null
        ].filter((p): p is string => typeof p === 'string' && p.trim().length > 0);

        for (const cand of legacyPathCandidates) {
          try {
            const resolvedCand = path.resolve(process.cwd(), cand.trim());
            const allowedUploadsRoot = path.resolve(process.cwd(), 'uploads');
            if ((resolvedCand.startsWith(allowedUploadsRoot + path.sep) || fs.existsSync(resolvedCand)) && fs.existsSync(resolvedCand) && fs.statSync(resolvedCand).isFile()) {
              const diskBuf = fs.readFileSync(resolvedCand);
              if (diskBuf && diskBuf.length > 0) {
                const { fileName, ext, rawMime } = resolveFileMetaServer(
                  row.doc_name || path.basename(resolvedCand),
                  row.mime_type,
                  row.orig_ext,
                  row.doc_type
                );
                const sfId = row.stored_file_id || `sf-${row.id}`;
                const savedBin = await upsertStoredFileBinaryServer(sfId, diskBuf, fileName, rawMime);
                await pgPool.query(
                  `UPDATE uploaded_documents
                   SET stored_file_id = $2,
                       original_xlsx_buffer = COALESCE(original_xlsx_buffer, $3),
                       updated_at = CURRENT_TIMESTAMP
                   WHERE id = $1`,
                  [row.id, sfId, isSpreadsheet ? diskBuf : null]
                ).catch(() => {});
                console.log(`[PostgreSQL] Migrado archivo legacy ${row.id} desde disco (${diskBuf.length} bytes) a BYTEA.`);
                return {
                  ok: true,
                  status: 200,
                  doc: { id: row.id, name: row.doc_name, updatedAt: savedBin.updated_at },
                  buffer: diskBuf,
                  fileName,
                  rawMime,
                  ext,
                  checksum: savedBin.checksum,
                  storedFileId: sfId,
                  thumbnailData: null,
                  previewPdf: null
                };
              }
            }
          } catch {}
        }

        doc = {
          id: row.id,
          rawBase64: row.raw_base64,
          name: row.doc_name,
          mimeType: row.mime_type,
          type: row.doc_type,
          originalExtension: row.orig_ext
        };
      }
    } catch {}
  }

  // 2. Check direct stored_files table / memory cache (photos, attachments, direct sf-* IDs)
  if (!doc && pgPool) {
    try {
      const sfQ = await pgPool.query(
        `SELECT id, original_name, mime_type, file_data, checksum, thumbnail_data, preview_pdf, preview_hash
         FROM stored_files
         WHERE id = $1
         LIMIT 1`,
        [id]
      );
      if (sfQ.rows && sfQ.rows[0]?.file_data) {
        const r = sfQ.rows[0];
        const buffer = Buffer.isBuffer(r.file_data) ? r.file_data : Buffer.from(r.file_data);
        const { fileName, ext, rawMime } = resolveFileMetaServer(r.original_name || id, r.mime_type);
        const checksum = r.checksum || crypto.createHash('sha256').update(buffer).digest('hex');
        const thumbnailData = r.thumbnail_data
          ? (Buffer.isBuffer(r.thumbnail_data) ? r.thumbnail_data : Buffer.from(r.thumbnail_data))
          : null;
        const previewPdf = (r.preview_pdf && r.preview_hash === checksum)
          ? (Buffer.isBuffer(r.preview_pdf) ? r.preview_pdf : Buffer.from(r.preview_pdf))
          : null;
        return {
          ok: true,
          status: 200,
          buffer,
          fileName,
          rawMime,
          ext,
          checksum,
          storedFileId: r.id,
          thumbnailData,
          previewPdf
        };
      }
    } catch {}
  } else if (!doc && memoryStoredFiles.has(id)) {
    const sf = memoryStoredFiles.get(id)!;
    const { fileName, ext, rawMime } = resolveFileMetaServer(sf.originalName || id, sf.mimeType);
    return { ok: true, status: 200, buffer: sf.fileData, fileName, rawMime, ext, checksum: sf.checksum, storedFileId: sf.id };
  }

  // 3. Check round_photos fallback (JOIN stored_files OR legacy data_url)
  if (!doc && pgPool) {
    try {
      const rpQ = await pgPool.query(
        `SELECT rp.id, rp.data_url, rp.stored_file_id, sf.file_data, sf.mime_type, sf.original_name, sf.checksum, sf.thumbnail_data
         FROM round_photos rp
         LEFT JOIN stored_files sf ON sf.id = rp.stored_file_id
         WHERE rp.id = $1 OR rp.stored_file_id = $1
         LIMIT 1`,
        [id]
      );
      if (rpQ.rows && rpQ.rows[0]) {
        const r = rpQ.rows[0];
        if (r.file_data) {
          const buffer = Buffer.isBuffer(r.file_data) ? r.file_data : Buffer.from(r.file_data);
          const { fileName, ext, rawMime } = resolveFileMetaServer(r.original_name || `${id}.jpg`, r.mime_type || 'image/jpeg');
          const checksum = r.checksum || crypto.createHash('sha256').update(buffer).digest('hex');
          const thumbnailData = r.thumbnail_data
            ? (Buffer.isBuffer(r.thumbnail_data) ? r.thumbnail_data : Buffer.from(r.thumbnail_data))
            : null;
          return { ok: true, status: 200, buffer, fileName, rawMime, ext, checksum, storedFileId: r.stored_file_id || undefined, thumbnailData };
        }
        if (typeof r.data_url === 'string' && r.data_url.startsWith('data:')) {
          const parsed = dataUriToBufferServer(r.data_url, 'image/jpeg');
          if (parsed) {
            const { fileName, ext, rawMime } = resolveFileMetaServer(`${id}.jpg`, parsed.mimeType);
            const checksum = crypto.createHash('sha256').update(parsed.buffer).digest('hex');
            return { ok: true, status: 200, buffer: parsed.buffer, fileName, rawMime, ext, checksum };
          }
        }
      }
    } catch {}
  }

  // 4. Check ordenes_proveedores_adjuntos (external vendor photos & universal attachments)
  if (!doc && pgPool) {
    try {
      const paQ = await pgPool.query(
        `SELECT pa.id, pa.nombre_archivo, pa.tipo_mime, pa.datos_binarios, pa.stored_file_id,
                sf.file_data AS sf_file_data, sf.mime_type AS sf_mime_type, sf.original_name AS sf_original_name, sf.checksum AS sf_checksum, sf.thumbnail_data AS sf_thumbnail_data
         FROM ordenes_proveedores_adjuntos pa
         LEFT JOIN stored_files sf ON sf.id = pa.stored_file_id
         WHERE pa.id = $1 OR pa.stored_file_id = $1
         LIMIT 1`,
        [id]
      );
      if (paQ.rows && paQ.rows[0]) {
        const r = paQ.rows[0];
        const bin = r.datos_binarios || r.sf_file_data;
        if (bin) {
          const buffer = Buffer.isBuffer(bin) ? bin : Buffer.from(bin);
          const { fileName, ext, rawMime } = resolveFileMetaServer(
            r.nombre_archivo || r.sf_original_name || id,
            r.tipo_mime || r.sf_mime_type
          );
          const checksum = r.sf_checksum || crypto.createHash('sha256').update(buffer).digest('hex');
          const thumbnailData = r.sf_thumbnail_data
            ? (Buffer.isBuffer(r.sf_thumbnail_data) ? r.sf_thumbnail_data : Buffer.from(r.sf_thumbnail_data))
            : null;
          return { ok: true, status: 200, buffer, fileName, rawMime, ext, checksum, storedFileId: r.stored_file_id || undefined, thumbnailData };
        }
      }
    } catch {}
  }

  if (!doc && Array.isArray(store.uploadedDocuments)) {
    doc = store.uploadedDocuments.find((d: any) => d && (d.id === id || d.storedFileId === id));
  }
  if (!doc) {
    return {
      ok: false,
      status: 404,
      error: "Archivo no encontrado en la base de datos: requiere volver a subirse"
    };
  }
  const rawBase64Source = doc.rawBase64 || doc.masterRawBase64;
  if (!rawBase64Source) {
    return {
      ok: false,
      status: 404,
      error: "Archivo no encontrado en la base de datos: requiere volver a subirse"
    };
  }

  const cleanBase64 = String(rawBase64Source).includes(',') ? String(rawBase64Source).split(',')[1] : String(rawBase64Source);
  const buffer = Buffer.from(cleanBase64, 'base64');
  const { fileName, ext, rawMime } = resolveFileMetaServer(doc.name || `documento_${id}`, doc.mimeType, doc.originalExtension, doc.type);
  const checksum = crypto.createHash('sha256').update(buffer).digest('hex');
  return { ok: true, status: 200, doc, buffer, fileName, rawMime, ext, checksum };
}

const IMAGE_VARIANT_CACHE_MAX = 160;
const imageVariantCache = new Map<string, { buffer: Buffer; mimeType: string; checksum: string }>();

async function getImageVariantServer(
  buffer: Buffer,
  rawMime: string,
  ext: string,
  checksum: string,
  sizeParam: string,
  storedFileId?: string,
  preloadedThumb?: Buffer | null
): Promise<{ buffer: Buffer; mimeType: string; checksum: string }> {
  const cleanSize = sizeParam === 'thumb' ? 'thumb' : sizeParam === 'full' ? 'full' : '';
  const isResizableRaster =
    Boolean(cleanSize) &&
    rawMime.startsWith('image/') &&
    ext !== 'svg' &&
    ext !== 'gif' &&
    !rawMime.includes('svg') &&
    !rawMime.includes('gif');

  if (!isResizableRaster) {
    return { buffer, mimeType: rawMime, checksum };
  }

  if (cleanSize === 'thumb' && preloadedThumb && preloadedThumb.length > 0) {
    return { buffer: preloadedThumb, mimeType: 'image/webp', checksum: `${checksum}-thumb` };
  }

  const cacheKey = `${checksum}:${cleanSize}`;
  const cached = imageVariantCache.get(cacheKey);
  if (cached) {
    imageVariantCache.delete(cacheKey);
    imageVariantCache.set(cacheKey, cached);
    return cached;
  }

  try {
    const maxDim = cleanSize === 'thumb' ? 320 : 1600;
    const quality = cleanSize === 'thumb' ? 78 : 84;
    const outBuffer = await sharp(buffer)
      .rotate()
      .resize(maxDim, maxDim, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality })
      .toBuffer();

    const variantChecksum = `${checksum}-${cleanSize}`;
    const entry = { buffer: outBuffer, mimeType: 'image/webp', checksum: variantChecksum };
    if (imageVariantCache.size >= IMAGE_VARIANT_CACHE_MAX) {
      const oldestKey = imageVariantCache.keys().next().value;
      if (oldestKey) imageVariantCache.delete(oldestKey);
    }
    imageVariantCache.set(cacheKey, entry);

    if (cleanSize === 'thumb' && storedFileId && pgPool && outBuffer.length > 0) {
      void pgPool.query(
        `UPDATE stored_files SET thumbnail_data = $2 WHERE id = $1 AND thumbnail_data IS NULL`,
        [storedFileId, outBuffer]
      ).catch(() => {});
    }

    return entry;
  } catch {
    return { buffer, mimeType: rawMime, checksum };
  }
}

async function streamBinaryResponse(
  req: express.Request,
  res: express.Response,
  resolved: { buffer?: Buffer; fileName?: string; rawMime?: string; ext?: string; checksum?: string; storedFileId?: string; thumbnailData?: Buffer | null },
  disposition: 'inline' | 'attachment'
) {
  let buffer = resolved.buffer!;
  const fileName = resolved.fileName || 'documento';
  let rawMime = resolved.rawMime || 'application/octet-stream';
  const ext = String(resolved.ext || '').toLowerCase();
  let checksum = resolved.checksum || crypto.createHash('sha256').update(buffer).digest('hex');

  // Validar cabecera PDF real para evitar pantallas en blanco por binarios corruptos
  if (ext === 'pdf' || /application\/pdf/i.test(rawMime)) {
    const headerAscii = buffer.subarray(0, 16).toString('latin1');
    if (buffer.length <= 0 || !headerAscii.includes('%PDF-')) {
      return res.status(422).json({
        ok: false,
        error: 'El archivo PDF está vacío o dañado en la base de datos: requiere volver a subirse.'
      });
    }
    rawMime = 'application/pdf';
  }

  // TIFF -> PNG en memoria únicamente para vista previa inline (el original en PostgreSQL permanece intacto)
  if (disposition === 'inline' && (ext === 'tif' || ext === 'tiff' || /image\/tiff/i.test(rawMime))) {
    try {
      buffer = await sharp(buffer, { limitInputPixels: 40_000_000 }).png().toBuffer();
      rawMime = 'image/png';
      checksum = `${checksum}-png`;
    } catch {
      return res.status(415).json({
        ok: false,
        code: 'TIFF_PREVIEW_UNSUPPORTED',
        error: 'No fue posible previsualizar este archivo TIFF en el navegador. Puedes descargarlo.'
      });
    }
  }

  const isThumbQuery = req.query.thumb === '1' || req.query.thumb === 'true' || String(req.query.size || '').trim().toLowerCase() === 'thumb';
  const sizeParam = isThumbQuery
    ? 'thumb'
    : (typeof req.query.size === 'string' ? req.query.size.trim().toLowerCase() : '');
  if (disposition === 'inline' && (sizeParam === 'thumb' || sizeParam === 'full')) {
    const variant = await getImageVariantServer(
      buffer,
      rawMime,
      ext,
      checksum,
      sizeParam,
      resolved.storedFileId,
      resolved.thumbnailData
    );
    buffer = variant.buffer;
    rawMime = variant.mimeType;
    checksum = variant.checksum;
  }

  const etag = `"${checksum}"`;
  res.setTimeout(0);

  const forceFresh = req.query.nocache !== undefined || req.query.force === '1';
  if (forceFresh) {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
  } else if (disposition === 'inline' && (sizeParam === 'thumb' || sizeParam === 'full' || req.query.v !== undefined)) {
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  } else if (disposition === 'inline') {
    res.setHeader("Cache-Control", "private, max-age=86400, must-revalidate");
  } else {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
  }

  res.setHeader("ETag", etag);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Accept-Ranges", "bytes");

  if (!forceFresh && disposition === 'inline' && req.headers['if-none-match'] === etag && !req.headers.range) {
    return res.status(304).end();
  }

  if (disposition === 'attachment') {
    const safeDownloadMime = /html|svg|javascript|ecmascript/i.test(rawMime)
      ? 'application/octet-stream'
      : rawMime;
    res.setHeader("Content-Type", safeDownloadMime);
    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`);
  } else {
    const isUntrustedHtmlOrScript = /html|javascript|ecmascript/i.test(rawMime);
    const isSvg = ext === 'svg' || /svg/i.test(rawMime);
    const safeInlineMime = isUntrustedHtmlOrScript ? 'text/plain; charset=utf-8' : rawMime;
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    if (isUntrustedHtmlOrScript || isSvg) {
      res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self';");
    } else {
      res.setHeader("Content-Security-Policy", "frame-ancestors 'self'");
    }
    res.setHeader("Content-Type", safeInlineMime);
    res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(fileName)}`);
  }

  const total = buffer.length;
  const rangeHeader = req.headers.range;
  if (typeof rangeHeader === 'string' && rangeHeader.startsWith('bytes=') && total > 0) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match) {
      res.setHeader("Content-Range", `bytes */${total}`);
      return res.status(416).end();
    }
    const start = match[1] ? Number(match[1]) : Math.max(0, total - Number(match[2] || 0));
    const end = match[1] && match[2]
      ? Math.min(total - 1, Number(match[2]))
      : total - 1;
    if (isNaN(start) || isNaN(end) || start < 0 || start >= total || end < start) {
      res.setHeader("Content-Range", `bytes */${total}`);
      return res.status(416).end();
    }
    const chunk = buffer.subarray(start, end + 1);
    res.status(206);
    res.setHeader("Content-Range", `bytes ${start}-${end}/${total}`);
    res.setHeader("Content-Length", String(chunk.length));
    const rangeStream = Readable.from(chunk, { highWaterMark: 262144 });
    req.on('close', () => { try { rangeStream.destroy(); } catch {} });
    return rangeStream.pipe(res);
  }

  res.setHeader("Content-Length", String(total));
  const fullStream = Readable.from(buffer, { highWaterMark: 262144 });
  req.on('close', () => { try { fullStream.destroy(); } catch {} });
  fullStream.pipe(res);
}

let cachedSofficePath: string | null | undefined = undefined;
async function detectSofficeBinaryServer(): Promise<string | null> {
  if (cachedSofficePath !== undefined) return cachedSofficePath;
  const candidates = ['/usr/bin/soffice', '/usr/local/bin/soffice', '/usr/bin/libreoffice'];
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand)) {
        cachedSofficePath = cand;
        return cand;
      }
    } catch {}
  }
  try {
    const { stdout } = await execFileAsync('which', ['soffice'], { timeout: 3000 });
    const found = String(stdout || '').trim();
    if (found && fs.existsSync(found)) {
      cachedSofficePath = found;
      return found;
    }
  } catch {}
  cachedSofficePath = null;
  return null;
}

const SPREADSHEET_EXTS = new Set(['xlsx', 'xls', 'xlsm', 'xlsb', 'ods', 'csv']);
const WORD_EXTS = new Set(['docx', 'doc', 'rtf', 'odt']);

async function extractSpreadsheetSheetNamesServer(buffer: Buffer, ext: string): Promise<string[]> {
  if (!SPREADSHEET_EXTS.has(ext) || ext === 'csv') return ext === 'csv' ? ['Hoja 1'] : [];
  try {
    if (ext === 'xlsx' || ext === 'xlsm') {
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(buffer as any);
      const names = (wb.worksheets || []).map((w) => String(w.name || '').trim()).filter(Boolean);
      if (names.length > 0) return names.slice(0, 50);
    }
  } catch {}
  try {
    const wb = XLSX.read(buffer, { type: 'buffer', bookSheets: true });
    if (Array.isArray(wb.SheetNames) && wb.SheetNames.length > 0) {
      return wb.SheetNames.map((n) => String(n || '').trim()).filter(Boolean).slice(0, 50);
    }
  } catch {}
  return [];
}

const inFlightPdfConversions = new Map<string, Promise<{ ok: true; pdfBuffer: Buffer } | { ok: false; reason: 'soffice_unavailable' | 'conversion_failed' }>>();
let libreOfficeQueueTail: Promise<void> = Promise.resolve();

function enqueueLibreOfficeConversion<T>(task: () => Promise<T>): Promise<T> {
  const run = libreOfficeQueueTail.then(task, task);
  libreOfficeQueueTail = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function runSofficeWithStrictTimeout(
  sofficePath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number = 30000
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stderrText = '';
    const child = spawn(sofficePath, args, {
      env,
      stdio: ['ignore', 'ignore', 'pipe']
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {}
      reject(new Error(`LibreOffice timeout (${Math.round(timeoutMs / 1000)}s) — proceso finalizado con SIGKILL`));
    }, timeoutMs);

    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        if (stderrText.length < 2048) {
          stderrText += chunk.toString('utf8');
        }
      });
    }

    child.on('error', (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`LibreOffice terminó con código ${code}${stderrText ? `: ${stderrText.trim()}` : ''}`));
      }
    });
  });
}

async function convertOfficeBufferToPdfServer(
  buffer: Buffer,
  ext: string,
  cacheKey: string
): Promise<{ ok: true; pdfBuffer: Buffer } | { ok: false; reason: 'soffice_unavailable' | 'conversion_failed' }> {
  const sofficePath = await detectSofficeBinaryServer();
  if (!sofficePath) {
    return { ok: false, reason: 'soffice_unavailable' };
  }

  const existingJob = inFlightPdfConversions.get(cacheKey);
  if (existingJob) return existingJob;

  // Cola secuencial estricta (concurrencia máxima = 1) para evitar saturación de RAM/CPU
  const jobPromise = enqueueLibreOfficeConversion(
    async (): Promise<{ ok: true; pdfBuffer: Buffer } | { ok: false; reason: 'soffice_unavailable' | 'conversion_failed' }> => {
      const jobId = crypto.randomUUID();
      const workDir = path.join('/tmp', `lo-${jobId}`);
      const profileDir = path.join(workDir, 'profile');
      try {
        fs.mkdirSync(profileDir, { recursive: true });
        const safeExt = (ext || 'bin').replace(/[^a-z0-9]/gi, '') || 'bin';
        const inputPath = path.join(workDir, `archivo.${safeExt}`);
        fs.writeFileSync(inputPath, buffer);

        const args = [
          '--headless',
          '--nologo',
          '--nodefault',
          '--nofirststartwizard',
          `-env:UserInstallation=file://${profileDir}`,
          '--convert-to',
          'pdf',
          '--outdir',
          workDir,
          inputPath
        ];

        await runSofficeWithStrictTimeout(
          sofficePath,
          args,
          { ...process.env, HOME: profileDir },
          30000
        );

        const outPdfPath = path.join(workDir, 'archivo.pdf');
        if (!fs.existsSync(outPdfPath)) {
          const filesInDir = fs.readdirSync(workDir).filter((f) => f.toLowerCase().endsWith('.pdf'));
          if (filesInDir.length === 0) {
            return { ok: false, reason: 'conversion_failed' };
          }
          const pdfBuffer = fs.readFileSync(path.join(workDir, filesInDir[0]));
          return pdfBuffer.length > 0 ? { ok: true, pdfBuffer } : { ok: false, reason: 'conversion_failed' };
        }

        const pdfBuffer = fs.readFileSync(outPdfPath);
        return pdfBuffer.length > 0 ? { ok: true, pdfBuffer } : { ok: false, reason: 'conversion_failed' };
      } catch (err: any) {
        console.warn('[LibreOffice Preview] Falló conversión segura a PDF:', err?.message || err);
        return { ok: false, reason: 'conversion_failed' };
      } finally {
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
      }
    }
  );

  inFlightPdfConversions.set(cacheKey, jobPromise);
  try {
    return await jobPromise;
  } finally {
    if (inFlightPdfConversions.get(cacheKey) === jobPromise) {
      inFlightPdfConversions.delete(cacheKey);
    }
  }
}

app.get("/api/files/:id", async (req, res) => {
  const resolved = await resolveStoredDocumentBinary(req.params.id);
  if (!resolved.ok || !resolved.buffer) {
    return res.status(resolved.status).json({ error: resolved.error || "Archivo no encontrado en el servidor", code: "FILE_NOT_FOUND" });
  }
  const wantsDownload = req.query.download === '1' || req.query.download === 'true';
  return streamBinaryResponse(req, res, resolved, wantsDownload ? 'attachment' : 'inline');
});

app.get("/api/files/:id/view", async (req, res) => {
  const resolved = await resolveStoredDocumentBinary(req.params.id);
  if (!resolved.ok || !resolved.buffer) {
    return res.status(resolved.status).json({ error: resolved.error || "Archivo no encontrado en el servidor", code: "FILE_NOT_FOUND" });
  }
  const wantsDownload = req.query.download === '1' || req.query.download === 'true';
  return streamBinaryResponse(req, res, resolved, wantsDownload ? 'attachment' : 'inline');
});

app.get("/api/archivos/:id/ver", async (req, res) => {
  const resolved = await resolveStoredDocumentBinary(req.params.id);
  if (!resolved.ok || !resolved.buffer) {
    return res.status(resolved.status).json({ error: resolved.error || "Archivo no encontrado en el servidor", code: "FILE_NOT_FOUND" });
  }
  const wantsDownload = req.query.download === '1' || req.query.download === 'true';
  return streamBinaryResponse(req, res, resolved, wantsDownload ? 'attachment' : 'inline');
});

app.get("/api/files/:id/content", async (req, res) => {
  const resolved = await resolveStoredDocumentBinary(req.params.id);
  if (!resolved.ok || !resolved.buffer) {
    return res.status(resolved.status).json({ error: resolved.error || "Archivo no encontrado en el servidor", code: "FILE_NOT_FOUND" });
  }
  const wantsDownload = req.query.download === '1' || req.query.download === 'true';
  return streamBinaryResponse(req, res, resolved, wantsDownload ? 'attachment' : 'inline');
});

app.get("/api/files/:id/preview-meta", async (req, res) => {
  const resolved = await resolveStoredDocumentBinary(req.params.id);
  if (!resolved.ok || !resolved.buffer) {
    return res.status(resolved.status).json({ ok: false, error: resolved.error || "Archivo no encontrado en el servidor", code: "FILE_NOT_FOUND" });
  }
  const ext = String(resolved.ext || '').toLowerCase();
  const isPdf = ext === 'pdf' || String(resolved.rawMime || '').includes('pdf');
  const isSpreadsheet = SPREADSHEET_EXTS.has(ext);
  const isWord = WORD_EXTS.has(ext);
  const sofficePath = await detectSofficeBinaryServer();
  const libreofficeAvailable = Boolean(sofficePath);
  const sheetNames = isSpreadsheet ? await extractSpreadsheetSheetNamesServer(resolved.buffer, ext) : [];
  const hasCachedPdf = isPdf || Boolean(resolved.previewPdf && resolved.previewPdf.length > 0);
  return res.json({
    ok: true,
    id: req.params.id,
    fileName: resolved.fileName,
    ext,
    checksum: resolved.checksum,
    isPdf,
    isSpreadsheet,
    isWord,
    libreofficeAvailable,
    hasCachedPdf,
    sheetNames
  });
});

app.get("/api/files/:id/preview", async (req, res) => {
  const resolved = await resolveStoredDocumentBinary(req.params.id);
  if (!resolved.ok || !resolved.buffer) {
    return res.status(resolved.status).json({ ok: false, error: resolved.error || "Archivo no encontrado en el servidor", code: "FILE_NOT_FOUND" });
  }

  const ext = String(resolved.ext || '').toLowerCase();
  const isPdf = ext === 'pdf' || String(resolved.rawMime || '').includes('pdf');
  const isOfficeDoc = SPREADSHEET_EXTS.has(ext) || WORD_EXTS.has(ext);
  const checksum = resolved.checksum || crypto.createHash('sha256').update(resolved.buffer).digest('hex');

  if (isPdf) {
    return streamBinaryResponse(req, res, { ...resolved, rawMime: 'application/pdf' }, 'inline');
  }

  if (!isOfficeDoc) {
    return streamBinaryResponse(req, res, resolved, 'inline');
  }

  const forceFresh = req.query.force === '1' || req.query.nocache !== undefined;
  const pdfFileName = `${String(resolved.fileName || 'documento').replace(/\.[^.]+$/, '')}.pdf`;
  const docVersionToken = String(resolved.doc?.updatedAt || checksum);
  const diskCacheKey = `${req.params.id}:${docVersionToken}:${checksum}`;

  if (!forceFresh) {
    const diskCached = readPdfFromDiskCache(diskCacheKey, req.params.id);
    if (diskCached && diskCached.length > 0) {
      return streamBinaryResponse(
        req,
        res,
        {
          buffer: diskCached,
          fileName: pdfFileName,
          rawMime: 'application/pdf',
          ext: 'pdf',
          checksum: `${checksum}-pdf`
        },
        'inline'
      );
    }
    if (resolved.previewPdf && resolved.previewPdf.length > 0) {
      writePdfToDiskCache(diskCacheKey, req.params.id, resolved.previewPdf);
      return streamBinaryResponse(
        req,
        res,
        {
          buffer: resolved.previewPdf,
          fileName: pdfFileName,
          rawMime: 'application/pdf',
          ext: 'pdf',
          checksum: `${checksum}-pdf`
        },
        'inline'
      );
    }
    const memCached = documentPdfMemoryCache.get(req.params.id) || (resolved.storedFileId ? documentPdfMemoryCache.get(resolved.storedFileId) : undefined);
    if (memCached && memCached.hash === checksum && memCached.pdfBuffer.length > 0) {
      writePdfToDiskCache(diskCacheKey, req.params.id, memCached.pdfBuffer);
      return streamBinaryResponse(
        req,
        res,
        {
          buffer: memCached.pdfBuffer,
          fileName: pdfFileName,
          rawMime: 'application/pdf',
          ext: 'pdf',
          checksum: `${checksum}-pdf`
        },
        'inline'
      );
    }
  }

  // NUNCA pasar el buffer .xlsx por ExcelJS ni SheetJS antes de convertir con LibreOffice
  const conversion = await convertOfficeBufferToPdfServer(
    resolved.buffer,
    ext,
    diskCacheKey
  );

  if (!('pdfBuffer' in conversion)) {
    return res.status(conversion.reason === 'soffice_unavailable' ? 503 : 500).json({
      ok: false,
      mode: 'unavailable',
      reason: conversion.reason,
      libreofficeAvailable: false,
      fileName: resolved.fileName,
      ext,
      error: conversion.reason === 'soffice_unavailable'
        ? 'LibreOffice no está disponible en este entorno. Descarga el archivo original para verlo en Excel.'
        : 'No se pudo generar la vista previa PDF del documento. Intenta descargarlo o actualizarlo.'
    });
  }

  writePdfToDiskCache(diskCacheKey, req.params.id, conversion.pdfBuffer);
  if (documentPdfMemoryCache.size >= DOCUMENT_PDF_CACHE_MAX) {
    const oldestKey = documentPdfMemoryCache.keys().next().value;
    if (oldestKey) documentPdfMemoryCache.delete(oldestKey);
  }
  documentPdfMemoryCache.set(req.params.id, { pdfBuffer: conversion.pdfBuffer, hash: checksum });
  if (resolved.storedFileId) {
    documentPdfMemoryCache.set(resolved.storedFileId, { pdfBuffer: conversion.pdfBuffer, hash: checksum });
    if (pgPool) {
      void pgPool.query(
        `UPDATE stored_files SET preview_pdf = $2, preview_hash = $3 WHERE id = $1`,
        [resolved.storedFileId, conversion.pdfBuffer, checksum]
      ).catch(() => {});
    }
  }

  return streamBinaryResponse(
    req,
    res,
    {
      buffer: conversion.pdfBuffer,
      fileName: pdfFileName,
      rawMime: 'application/pdf',
      ext: 'pdf',
      checksum: `${checksum}-pdf`
    },
    'inline'
  );
});

// =====================================================================
// ONLYOFFICE Docs Document Server — Visor y editor nativo 1:1 de Excel
// =====================================================================
const ONLYOFFICE_MAX_CALLBACK_BYTES = 25 * 1024 * 1024; // 25 MB
const ONLYOFFICE_XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function normalizeBaseUrl(raw?: string | null): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  return trimmed.replace(/\/+$/, '');
}

function getOnlyOfficeEnv(req?: express.Request) {
  const onlyofficeUrl = normalizeBaseUrl(process.env.ONLYOFFICE_URL);
  const onlyofficeInternalUrl = normalizeBaseUrl(process.env.ONLYOFFICE_INTERNAL_URL);
  const jwtSecret = String(process.env.ONLYOFFICE_JWT_SECRET || '').trim();
  const appInternalUrl = normalizeBaseUrl(process.env.APP_INTERNAL_URL);
  let appPublicUrl = normalizeBaseUrl(process.env.APP_PUBLIC_URL);
  if (!appPublicUrl && req) {
    const xfProtoRaw = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    const proto = xfProtoRaw === 'https' || xfProtoRaw === 'http' ? xfProtoRaw : (req.protocol || 'https');
    const xfHostRaw = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    if (xfHostRaw && /^[a-zA-Z0-9.:-]+$/.test(xfHostRaw)) {
      appPublicUrl = `${proto}://${xfHostRaw}`;
    }
  }
  const apiBaseUrl = appInternalUrl || appPublicUrl;
  return { onlyofficeUrl, onlyofficeInternalUrl, jwtSecret, appInternalUrl, appPublicUrl, apiBaseUrl };
}

function sanitizeOnlyOfficeKey(fileId: string, stamp: string): string {
  const cleanId = String(fileId || 'file').replace(/[^a-zA-Z0-9._-]/g, '_');
  const cleanStamp = String(stamp || Date.now()).replace(/[^a-zA-Z0-9._-]/g, '_');
  const combined = `${cleanId}_${cleanStamp}`;
  if (combined.length <= 128) return combined;
  const hash = crypto.createHash('sha256').update(combined).digest('hex').slice(0, 24);
  return `${cleanId.slice(0, 72)}_${cleanStamp.slice(-24)}_${hash}`.slice(0, 128);
}

function isBlockedMetadataHost(hostname: string): boolean {
  const h = String(hostname || '').toLowerCase().trim();
  return (
    !h ||
    h === '169.254.169.254' ||
    h === 'metadata.google.internal' ||
    h === 'metadata' ||
    h.startsWith('169.254.')
  );
}

function buildOnlyOfficeDownloadCandidates(rawCallbackUrl: string, onlyofficeInternalUrl: string, onlyofficeUrl: string): string[] {
  const candidates: string[] = [];
  let parsed: URL;
  try {
    parsed = new URL(rawCallbackUrl);
  } catch {
    return candidates;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return candidates;
  if (isBlockedMetadataHost(parsed.hostname)) return candidates;

  const allowedOrigins = new Set<string>();
  for (const base of [onlyofficeUrl, onlyofficeInternalUrl]) {
    if (!base) continue;
    try {
      allowedOrigins.add(new URL(base).origin.toLowerCase());
    } catch {}
  }

  if (onlyofficeInternalUrl) {
    try {
      const internalBase = new URL(onlyofficeInternalUrl);
      if ((internalBase.protocol === 'http:' || internalBase.protocol === 'https:') && !isBlockedMetadataHost(internalBase.hostname)) {
        const rewritten = new URL(parsed.pathname + parsed.search + parsed.hash, internalBase.origin);
        candidates.push(rewritten.toString());
      }
    } catch {}
  }

  const parsedOrigin = parsed.origin.toLowerCase();
  if (allowedOrigins.size === 0 || allowedOrigins.has(parsedOrigin)) {
    if (!candidates.includes(parsed.toString())) {
      candidates.push(parsed.toString());
    }
  }
  return candidates;
}

async function fetchOnlyOfficeUpdatedBuffer(candidates: string[]): Promise<Buffer> {
  let lastErr: unknown = new Error('No se pudo descargar el archivo editado desde ONLYOFFICE.');
  for (const candidateUrl of candidates) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30000);
    try {
      const resp = await fetch(candidateUrl, {
        method: 'GET',
        signal: controller.signal,
        redirect: 'manual'
      });
      if (!resp.ok) {
        lastErr = new Error(`ONLYOFFICE devolvió HTTP ${resp.status} al descargar el archivo.`);
        continue;
      }
      const contentLen = Number(resp.headers.get('content-length') || 0);
      if (Number.isFinite(contentLen) && contentLen > ONLYOFFICE_MAX_CALLBACK_BYTES) {
        throw new Error('El archivo devuelto por ONLYOFFICE excede el límite permitido (25 MB).');
      }
      const ab = await resp.arrayBuffer();
      const buf = Buffer.from(ab);
      if (buf.length <= 0) {
        lastErr = new Error('ONLYOFFICE devolvió un archivo vacío.');
        continue;
      }
      if (buf.length > ONLYOFFICE_MAX_CALLBACK_BYTES) {
        throw new Error('El archivo devuelto por ONLYOFFICE excede el límite permitido (25 MB).');
      }
      return buf;
    } catch (err) {
      lastErr = err;
    } finally {
      clearTimeout(timeoutId);
    }
  }
  throw lastErr;
}

// Registro ligero de estado de guardado ONLYOFFICE (refleja commits reales en PostgreSQL)
const onlyOfficeStatusMap = new Map<string, {
  status: 'saved' | 'saving' | 'error';
  lastSavedAt: string | null;
  lastError: string | null;
  lastKey: string | null;
  version: number;
  sha256: string | null;
}>();

function getOnlyOfficeMimeByExt(ext: string, fallbackMime?: string): string {
  const lower = String(ext || '').toLowerCase();
  if (lower === 'xlsx') return ONLYOFFICE_XLSX_MIME;
  if (lower === 'xlsm') return 'application/vnd.ms-excel.sheet.macroEnabled.12';
  if (lower === 'xls') return 'application/vnd.ms-excel';
  if (lower === 'xlsb') return 'application/vnd.ms-excel.sheet.binary.macroEnabled.12';
  if (lower === 'ods') return 'application/vnd.oasis.opendocument.spreadsheet';
  if (lower === 'csv') return 'text/csv; charset=utf-8';
  if (lower === 'docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (lower === 'doc') return 'application/msword';
  if (lower === 'odt') return 'application/vnd.oasis.opendocument.text';
  if (lower === 'pptx') return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  if (lower === 'ppt') return 'application/vnd.ms-powerpoint';
  if (lower === 'odp') return 'application/vnd.oasis.opendocument.presentation';
  if (lower === 'pdf') return 'application/pdf';
  return fallbackMime || 'application/octet-stream';
}

function getOnlyOfficeDocumentType(ext: string): 'cell' | 'word' | 'slide' | 'pdf' {
  const lower = String(ext || '').toLowerCase();
  if (['xlsx', 'xls', 'xlsm', 'xlsb', 'ods', 'csv'].includes(lower)) return 'cell';
  if (['docx', 'doc', 'odt', 'rtf'].includes(lower)) return 'word';
  if (['pptx', 'ppt', 'odp'].includes(lower)) return 'slide';
  if (lower === 'pdf') return 'pdf';
  return 'cell';
}

/**
 * Ajusta únicamente en memoria (sin alterar el binario almacenado en PostgreSQL ni celdas/estilos/logos/fórmulas)
 * la pestaña activa en .xlsx/.xlsm para que ONLYOFFICE abra siempre en la primera hoja.
 * Si la estructura XML es atípica o falla, devuelve el binario original intacto.
 */
async function ensureXlsxOpensFirstSheetInMemory(buffer: Buffer): Promise<Buffer> {
  try {
    const zip = await JSZip.loadAsync(buffer);
    const workbookFile = zip.file('xl/workbook.xml');
    if (!workbookFile) return buffer;

    let workbookXml = await workbookFile.async('string');
    if (/<workbookView\b[^>]*>/i.test(workbookXml)) {
      workbookXml = workbookXml.replace(/<workbookView\b([^>]*)>/i, (_full, attrs: string) => {
        if (/\bactiveTab\s*=\s*"[^"]*"/i.test(attrs)) {
          return `<workbookView${attrs.replace(/\bactiveTab\s*=\s*"[^"]*"/i, 'activeTab="0"')}>`;
        }
        return `<workbookView activeTab="0"${attrs}>`;
      });
      zip.file('xl/workbook.xml', workbookXml);
    }

    const sheetPaths = Object.keys(zip.files)
      .filter((p) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(p))
      .sort((a, b) => {
        const na = parseInt((a.match(/sheet(\d+)\.xml$/i) || [])[1] || '0', 10);
        const nb = parseInt((b.match(/sheet(\d+)\.xml$/i) || [])[1] || '0', 10);
        return na - nb;
      });

    if (sheetPaths.length > 0) {
      const firstSheetPath = sheetPaths[0];
      for (const sp of sheetPaths) {
        const sf = zip.file(sp);
        if (!sf) continue;
        let sheetXml = await sf.async('string');
        if (!/<sheetView\b/i.test(sheetXml)) continue;
        if (sp === firstSheetPath) {
          sheetXml = sheetXml.replace(/<sheetView\b([^>]*)>/i, (_m, attrs: string) => {
            if (/\btabSelected\s*=\s*"[^"]*"/i.test(attrs)) {
              return `<sheetView${attrs.replace(/\btabSelected\s*=\s*"[^"]*"/i, 'tabSelected="1"')}>`;
            }
            return `<sheetView tabSelected="1"${attrs}>`;
          });
        } else {
          sheetXml = sheetXml.replace(/\s+tabSelected\s*=\s*"[^"]*"/gi, '');
        }
        zip.file(sp, sheetXml);
      }
    }

    return await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  } catch {
    return buffer;
  }
}

app.get("/api/onlyoffice/config/:fileId", async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  const fileId = String(req.params.fileId || '').trim();
  const requestedMode = String(req.query.mode || 'view').toLowerCase() === 'edit' ? 'edit' : 'view';

  if (!fileId || fileId.length > 255) {
    return res.status(400).json({ ok: false, error: 'Identificador de archivo inválido.' });
  }

  const { onlyofficeUrl, jwtSecret, apiBaseUrl } = getOnlyOfficeEnv(req);
  const missingVars: string[] = [];
  if (!onlyofficeUrl) missingVars.push('ONLYOFFICE_URL');
  if (!jwtSecret) missingVars.push('ONLYOFFICE_JWT_SECRET');
  if (!apiBaseUrl) missingVars.push('APP_INTERNAL_URL o APP_PUBLIC_URL');

  if (missingVars.length > 0) {
    return res.status(503).json({
      ok: false,
      code: 'ONLYOFFICE_NOT_CONFIGURED',
      missingVars,
      error: `ONLYOFFICE no está configurado en el servidor. Faltan variables de entorno: ${missingVars.join(', ')}.`
    });
  }

  const resolved = await resolveStoredDocumentBinary(fileId);
  if (!resolved.ok || !resolved.buffer) {
    return res.status(resolved.status || 404).json({
      ok: false,
      code: resolved.status === 410 ? 'FILE_DELETED' : 'FILE_NOT_FOUND',
      error: resolved.status === 410
        ? 'El archivo fue eliminado.'
        : 'Archivo no encontrado en la base de datos: requiere volver a subirse'
    });
  }

  const extLower = String(resolved.ext || 'xlsx').toLowerCase().replace(/[^a-z0-9]/g, '') || 'xlsx';
  const supportedExts = ['xlsx', 'xlsm', 'xls', 'xlsb', 'ods', 'csv', 'docx', 'doc', 'odt', 'pptx', 'ppt', 'odp', 'pdf'];
  const fileType = supportedExts.includes(extLower) ? extLower : 'xlsx';
  const documentType = getOnlyOfficeDocumentType(fileType);
  const modeParam = fileType === 'pdf' ? 'view' : requestedMode;

  const displayName = resolved.fileName || `${fileId}.${fileType}`;
  const docVersion = Number(resolved.doc?.version || 1);
  const updatedMs = resolved.doc?.updatedAt ? new Date(resolved.doc.updatedAt).getTime() : Date.now();
  const checksumShort = String(resolved.checksum || '').slice(0, 12);
  const persistedKey = typeof resolved.doc?.documentKey === 'string' ? resolved.doc.documentKey.trim() : '';
  const keyStamp = `v${docVersion}_${Number.isFinite(updatedMs) ? updatedMs : Date.now()}_${checksumShort || resolved.buffer.length}`;
  const documentKey = persistedKey || sanitizeOnlyOfficeKey(fileId, keyStamp);

  onlyOfficeStatusMap.set(fileId, {
    status: 'saved',
    lastSavedAt: resolved.doc?.lastSavedAt || resolved.doc?.updatedAt || null,
    lastError: resolved.doc?.lastSaveError || null,
    lastKey: documentKey,
    version: docVersion,
    sha256: resolved.checksum || null
  });

  const fileToken = jwt.sign(
    { purpose: 'onlyoffice_file', fileId },
    jwtSecret,
    { algorithm: 'HS256', expiresIn: '2h' }
  );

  const documentUrl = `${apiBaseUrl}/api/onlyoffice/file/${encodeURIComponent(fileId)}?token=${encodeURIComponent(fileToken)}`;
  const callbackUrl = `${apiBaseUrl}/api/onlyoffice/callback/${encodeURIComponent(fileId)}`;

  const requestedUserName = String(req.query.userName || '').trim().slice(0, 80) || 'Usuario MantePro';
  const requestedUserId = String(req.query.userId || '').trim().slice(0, 80) || 'mantepro-user';

  const editorConfig: Record<string, any> = {
    mode: modeParam,
    lang: 'es',
    region: 'es-CO',
    coEditing: {
      mode: 'fast',
      change: false
    },
    user: {
      id: requestedUserId,
      name: requestedUserName
    },
    customization: {
      forcesave: true,
      autosave: true,
      compactHeader: true,
      feedback: false,
      help: false
    }
  };
  if (modeParam === 'edit') {
    editorConfig.callbackUrl = callbackUrl;
  }

  const configPayload: Record<string, any> = {
    type: 'desktop',
    documentType,
    document: {
      title: displayName,
      url: documentUrl,
      fileType,
      key: documentKey,
      permissions: {
        edit: modeParam === 'edit',
        download: true,
        print: true,
        comment: false,
        review: false,
        copy: true
      }
    },
    editorConfig
  };

  const token = jwt.sign(configPayload, jwtSecret, { algorithm: 'HS256', expiresIn: '2h' });

  return res.json({
    ok: true,
    onlyofficeUrl,
    apiScriptUrl: `${onlyofficeUrl}/web-apps/apps/api/documents/api.js`,
    mode: modeParam,
    documentType,
    documentKey,
    version: docVersion,
    lastSavedAt: resolved.doc?.lastSavedAt || resolved.doc?.updatedAt || null,
    fileName: displayName,
    config: {
      ...configPayload,
      token
    }
  });
});

app.get("/api/onlyoffice/status/:fileId", async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const fileId = String(req.params.fileId || '').trim();
  if (!fileId) return res.status(400).json({ ok: false, error: 'fileId requerido' });

  const mem = onlyOfficeStatusMap.get(fileId);
  if (pgPool) {
    try {
      const q = await pgPool.query(
        `SELECT u.version, u.sha256, u.updated_at, u.last_saved_at, u.last_save_error,
                db.version AS blob_version, db.sha256 AS blob_sha256, db.updated_at AS blob_updated_at
         FROM uploaded_documents u
         LEFT JOIN document_blobs db ON (db.file_id = u.id OR db.file_id = u.stored_file_id)
         WHERE u.id = $1 OR u.stored_file_id = $1
         LIMIT 1`,
        [fileId]
      );
      if (q.rows && q.rows[0]) {
        const r = q.rows[0];
        const ver = Math.max(Number(r.version || 1), Number(r.blob_version || 1));
        const sha = r.blob_sha256 || r.sha256 || mem?.sha256 || null;
        const lastSavedIso = (r.last_saved_at || r.blob_updated_at || r.updated_at)
          ? new Date(r.last_saved_at || r.blob_updated_at || r.updated_at).toISOString()
          : (mem?.lastSavedAt || null);
        const lastError = r.last_save_error || mem?.lastError || null;
        return res.json({
          ok: true,
          fileId,
          version: ver,
          sha256: sha,
          lastSavedAt: lastSavedIso,
          lastError,
          status: mem?.status === 'saving' ? 'saving' : (lastError ? 'error' : 'saved')
        });
      }
    } catch {}
  }

  return res.json({
    ok: true,
    fileId,
    version: mem?.version || 1,
    sha256: mem?.sha256 || null,
    lastSavedAt: mem?.lastSavedAt || null,
    lastError: mem?.lastError || null,
    status: mem?.status || 'saved'
  });
});

app.post("/api/onlyoffice/forcesave/:fileId", async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const fileId = String(req.params.fileId || '').trim();
  const bodyKey = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
  const { onlyofficeUrl, onlyofficeInternalUrl, jwtSecret } = getOnlyOfficeEnv(req);

  if (!fileId) return res.status(400).json({ ok: false, error: 'fileId requerido' });
  if (!jwtSecret || (!onlyofficeInternalUrl && !onlyofficeUrl)) {
    return res.status(503).json({ ok: false, error: 'ONLYOFFICE no configurado en el servidor.' });
  }

  const targetKey = bodyKey || onlyOfficeStatusMap.get(fileId)?.lastKey || '';
  if (!targetKey) {
    return res.json({ ok: true, error: 0, message: 'Sin sesión de edición activa' });
  }

  const prevState = onlyOfficeStatusMap.get(fileId);
  onlyOfficeStatusMap.set(fileId, {
    status: 'saving',
    lastSavedAt: prevState?.lastSavedAt || null,
    lastError: null,
    lastKey: targetKey,
    version: prevState?.version || 1,
    sha256: prevState?.sha256 || null
  });

  const baseCandidates = Array.from(new Set([onlyofficeInternalUrl, onlyofficeUrl].filter(Boolean)));
  const cmdPayload = { c: 'forcesave', key: targetKey };
  const cmdToken = jwt.sign(cmdPayload, jwtSecret, { algorithm: 'HS256', expiresIn: '2m' });

  let lastErr: string = '';
  for (const base of baseCandidates) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 12000);
    try {
      const resp = await fetch(`${base}/coauthoring/CommandService.ashx`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${cmdToken}`
        },
        body: JSON.stringify({ ...cmdPayload, token: cmdToken }),
        signal: controller.signal
      });
      const json: any = await resp.json().catch(() => ({}));
      if (resp.ok && (json.error === 0 || json.error === 4)) {
        // error=0: forcesave enviado (llegará al callback); error=4: sin cambios pendientes
        if (json.error === 4) {
          onlyOfficeStatusMap.set(fileId, {
            status: 'saved',
            lastSavedAt: prevState?.lastSavedAt || new Date().toISOString(),
            lastError: null,
            lastKey: targetKey,
            version: prevState?.version || 1,
            sha256: prevState?.sha256 || null
          });
        }
        return res.json({ ok: true, commandError: json.error, noChanges: json.error === 4 });
      }
      lastErr = `CommandService devolvió error ${json?.error ?? resp.status}`;
    } catch (err: any) {
      lastErr = err?.message || 'Error conectando con ONLYOFFICE CommandService';
    } finally {
      clearTimeout(timeoutId);
    }
  }

  onlyOfficeStatusMap.set(fileId, {
    status: 'error',
    lastSavedAt: prevState?.lastSavedAt || null,
    lastError: lastErr || 'Error solicitando guardado a ONLYOFFICE',
    lastKey: targetKey,
    version: prevState?.version || 1,
    sha256: prevState?.sha256 || null
  });
  return res.status(502).json({ ok: false, error: lastErr || 'No se pudo ejecutar forcesave' });
});

app.get("/api/onlyoffice/file/:fileId", async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  const fileId = String(req.params.fileId || '').trim();
  const queryToken = String(req.query.token || '').trim();
  const { jwtSecret } = getOnlyOfficeEnv(req);

  if (!jwtSecret) {
    return res.status(503).json({ ok: false, error: 'ONLYOFFICE_JWT_SECRET no está configurado.' });
  }
  if (!fileId || !queryToken) {
    return res.status(401).json({ ok: false, error: 'Token de acceso requerido.' });
  }

  try {
    const decoded = jwt.verify(queryToken, jwtSecret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
    if (!decoded || decoded.purpose !== 'onlyoffice_file' || decoded.fileId !== fileId) {
      return res.status(403).json({ ok: false, error: 'Token inválido para este archivo.' });
    }
  } catch {
    return res.status(401).json({ ok: false, error: 'Token inválido o expirado.' });
  }

  const resolved = await resolveStoredDocumentBinary(fileId);
  if (!resolved.ok || !resolved.buffer) {
    return res.status(resolved.status || 404).json({ ok: false, error: 'Archivo no encontrado en la base de datos: requiere volver a subirse' });
  }

  const extLower = String(resolved.ext || 'xlsx').toLowerCase();
  const mimeType = getOnlyOfficeMimeByExt(extLower, resolved.rawMime);
  const safeFileName = String(resolved.fileName || `${fileId}.${extLower || 'xlsx'}`).replace(/["\r\n]/g, '_');

  // Solo en memoria y únicamente para la entrega a ONLYOFFICE: abrir siempre en la primera hoja (.xlsx / .xlsm)
  const outputBuffer = (extLower === 'xlsx' || extLower === 'xlsm')
    ? await ensureXlsxOpensFirstSheetInMemory(resolved.buffer)
    : resolved.buffer;

  res.setHeader('Content-Type', mimeType);
  res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(safeFileName)}"`);
  res.setHeader('Content-Length', String(outputBuffer.length));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.end(outputBuffer);
});

app.post("/api/onlyoffice/callback/:fileId", async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const fileId = String(req.params.fileId || '').trim();
  const { onlyofficeUrl, onlyofficeInternalUrl, jwtSecret } = getOnlyOfficeEnv(req);

  if (!jwtSecret) {
    return res.status(503).json({ error: 1, message: 'ONLYOFFICE_JWT_SECRET no configurado' });
  }

  const authHeader = String(req.headers.authorization || '').trim();
  const bearerToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  const bodyToken = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
  const incomingToken = bearerToken || bodyToken;

  if (!incomingToken) {
    return res.status(401).json({ error: 1, message: 'Token JWT de callback requerido' });
  }

  let verifiedBody: Record<string, any> = req.body && typeof req.body === 'object' ? req.body : {};
  try {
    const decoded = jwt.verify(incomingToken, jwtSecret, { algorithms: ['HS256'] }) as Record<string, any>;
    if (decoded && typeof decoded.payload === 'object' && decoded.payload !== null) {
      verifiedBody = decoded.payload;
    } else if (decoded && typeof decoded === 'object' && (decoded.status !== undefined || decoded.key !== undefined)) {
      verifiedBody = decoded;
    }
  } catch {
    return res.status(401).json({ error: 1, message: 'Token JWT inválido' });
  }

  const status = Number(verifiedBody.status ?? req.body?.status ?? 0);
  const incomingKey = String(verifiedBody.key || req.body?.key || '').trim();

  // status 7 = error al ejecutar forcesave
  if (status === 7) {
    const errMsg = 'ONLYOFFICE reportó un error al forzar el guardado (status 7).';
    const prev = onlyOfficeStatusMap.get(fileId);
    onlyOfficeStatusMap.set(fileId, {
      status: 'error',
      lastSavedAt: prev?.lastSavedAt || null,
      lastError: errMsg,
      lastKey: incomingKey || prev?.lastKey || null,
      version: prev?.version || 1,
      sha256: prev?.sha256 || null
    });
    if (pgPool) {
      pgPool.query(`UPDATE uploaded_documents SET last_save_error = $2 WHERE id = $1 OR stored_file_id = $1`, [fileId, errMsg]).catch(() => {});
    }
    return res.json({ error: 0 });
  }

  if (status !== 2 && status !== 6) {
    return res.json({ error: 0 });
  }

  const downloadUrl = String(verifiedBody.url || req.body?.url || '').trim();
  if (!downloadUrl) {
    console.warn(`[ONLYOFFICE] Callback status=${status} para ${fileId} sin URL de descarga.`);
    return res.json({ error: 0 });
  }

  const candidates = buildOnlyOfficeDownloadCandidates(downloadUrl, onlyofficeInternalUrl, onlyofficeUrl);
  if (candidates.length === 0) {
    console.warn(`[ONLYOFFICE] Callback rechazado por URL no permitida para ${fileId}.`);
    return res.json({ error: 1, message: 'URL de callback no permitida' });
  }

  try {
    const updatedBuffer = await fetchOnlyOfficeUpdatedBuffer(candidates);
    if (!updatedBuffer || updatedBuffer.length <= 0) {
      throw new Error('Archivo vacío (0 bytes) devuelto por ONLYOFFICE');
    }

    const existingCheck = await resolveStoredDocumentBinary(fileId);
    const existingExt = String(existingCheck.ext || 'xlsx').toLowerCase();
    const mimeType = getOnlyOfficeMimeByExt(existingExt, existingCheck.rawMime);
    const fileName = existingCheck.fileName || `${fileId}.${existingExt || 'xlsx'}`;

    const magicCheck = validateMagicBytesForFileServer(updatedBuffer, existingExt, mimeType);
    if (!magicCheck.ok) {
      console.warn(`[ONLYOFFICE] Archivo devuelto inválido para ${fileId}: ${magicCheck.error}`);
      return res.json({ error: 1, message: magicCheck.error || 'Formato inválido devuelto por ONLYOFFICE' });
    }

    const store = getCachedData();
    if (!Array.isArray(store.uploadedDocuments)) store.uploadedDocuments = [];

    const client = pgPool ? await pgPool.connect() : null;
    try {
      let docId: string | null = null;
      let existingDoc: any = null;
      let targetSfId = existingCheck.storedFileId || fileId;
      let currentDbVersion = 1;

      if (client) {
        const qDoc = await client.query(
          `SELECT id, data, stored_file_id, version FROM uploaded_documents WHERE id = $1 OR stored_file_id = $1 LIMIT 1`,
          [fileId]
        );
        if (qDoc.rows && qDoc.rows[0]) {
          docId = qDoc.rows[0].id;
          existingDoc = qDoc.rows[0].data ? { ...qDoc.rows[0].data, id: qDoc.rows[0].id } : { id: qDoc.rows[0].id };
          targetSfId = qDoc.rows[0].stored_file_id || existingDoc.storedFileId || `sf-${docId}`;
          currentDbVersion = Number(qDoc.rows[0].version || existingDoc.version || 1);
        }
        await client.query('BEGIN');
      }

      const savedBin = await upsertStoredFileBinaryServer(
        targetSfId,
        updatedBuffer,
        fileName,
        mimeType,
        client || undefined,
        { entityType: 'onlyoffice_save', entityId: docId || fileId }
      );

      let updatedDoc: any = null;
      const savedAtIso = savedBin.updated_at || new Date().toISOString();
      const nextVersion = Math.max(currentDbVersion + 1, Number(savedBin.version || 1), 1);

      if (docId) {
        const isSpreadsheet = ['xlsx', 'xlsm', 'xls', 'xlsb', 'ods', 'csv'].includes(existingExt);
        if (isSpreadsheet) {
          await upsertStoredFileBinaryServer(
            `sf-master-${docId}`,
            updatedBuffer,
            `master_${fileName}`,
            mimeType,
            client || undefined,
            { entityType: 'onlyoffice_master', entityId: docId }
          );
        }
        const nextDocumentKey = sanitizeOnlyOfficeKey(
          docId,
          `v${nextVersion}_${Date.now()}_${String(savedBin.checksum || '').slice(0, 10)}`
        );
        updatedDoc = {
          ...(existingDoc || { id: docId }),
          id: docId,
          name: fileName,
          mimeType: savedBin.mimeType,
          sizeBytes: savedBin.byte_size,
          storedFileId: targetSfId,
          hasRawBinary: true,
          sheetsModifiedAfterRaw: false,
          sha256: savedBin.checksum,
          version: nextVersion,
          documentKey: nextDocumentKey,
          updatedAt: savedAtIso,
          lastSavedAt: savedAtIso
        };
        delete updatedDoc.rawBase64;
        delete updatedDoc.masterRawBase64;

        if (client) {
          await client.query(
            `UPDATE uploaded_documents
             SET data = $2::jsonb,
                 stored_file_id = $3,
                 original_xlsx_buffer = $4,
                 sha256 = $5,
                 version = $6,
                 document_key = $7,
                 last_saved_at = CURRENT_TIMESTAMP,
                 last_save_error = NULL,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1`,
            [docId, JSON.stringify(updatedDoc), targetSfId, isSpreadsheet ? updatedBuffer : null, savedBin.checksum, nextVersion, nextDocumentKey]
          );
        }

        const idx = store.uploadedDocuments.findIndex((d: any) => d && d.id === docId);
        if (idx >= 0) store.uploadedDocuments[idx] = updatedDoc;
      }

      if (client) await client.query('COMMIT');

      const committedKey = updatedDoc?.documentKey || incomingKey || null;
      const statusPayload = {
        status: 'saved' as const,
        lastSavedAt: savedAtIso,
        lastError: null,
        lastKey: committedKey,
        version: nextVersion,
        sha256: savedBin.checksum
      };
      onlyOfficeStatusMap.set(fileId, statusPayload);
      if (docId && docId !== fileId) onlyOfficeStatusMap.set(docId, statusPayload);

      clearFilePreviewCaches(fileId);
      if (docId && docId !== fileId) clearFilePreviewCaches(docId);
      if (targetSfId) clearFilePreviewCaches(targetSfId);
      scheduleSaveToDisk();

      if (updatedDoc) {
        broadcastSse({ type: 'uploaded_document_updated', document: updatedDoc, clientId: 'onlyoffice', time: Date.now() });
      }
      console.log(`[ONLYOFFICE] Guardado exitoso v${nextVersion} (${savedBin.byte_size} bytes) en PostgreSQL para ${fileId} (status=${status}).`);
    } catch (err) {
      if (client) {
        try { await client.query('ROLLBACK'); } catch {}
      }
      throw err;
    } finally {
      if (client) client.release();
    }

    return res.json({ error: 0 });
  } catch (err: any) {
    const errMsg = String(err?.message || 'No se pudo persistir el archivo actualizado en PostgreSQL').slice(0, 240);
    const prev = onlyOfficeStatusMap.get(fileId);
    onlyOfficeStatusMap.set(fileId, {
      status: 'error',
      lastSavedAt: prev?.lastSavedAt || null,
      lastError: errMsg,
      lastKey: incomingKey || prev?.lastKey || null,
      version: prev?.version || 1,
      sha256: prev?.sha256 || null
    });
    if (pgPool) {
      pgPool.query(`UPDATE uploaded_documents SET last_save_error = $2 WHERE id = $1 OR stored_file_id = $1`, [fileId, errMsg]).catch(() => {});
    }
    console.error(`[ONLYOFFICE] Error al guardar callback de ${fileId}:`, errMsg);
    return res.json({ error: 1, message: errMsg });
  }
});

function extractIncomingBinaryServer(req: express.Request): {
  buffer: Buffer;
  fileName?: string;
  mimeType?: string;
  originalExtension?: string;
  id?: string;
  sheets?: any[];
} | null {
  const f = (req as any).file as Express.Multer.File | undefined;
  if (f && Buffer.isBuffer(f.buffer) && f.buffer.length > 0) {
    const rawName = (req.body?.name || req.body?.fileName || f.originalname || '').toString().trim();
    const rawMime = (req.body?.mimeType || f.mimetype || 'application/octet-stream').toString().trim();
    const rawExt = (req.body?.originalExtension || (rawName.includes('.') ? rawName.split('.').pop() : '') || '').toString().trim().toLowerCase();
    let parsedSheets: any[] | undefined;
    if (typeof req.body?.sheets === 'string' && req.body.sheets.trim()) {
      try { parsedSheets = JSON.parse(req.body.sheets); } catch {}
    } else if (Array.isArray(req.body?.sheets)) {
      parsedSheets = req.body.sheets;
    }
    return {
      buffer: f.buffer,
      fileName: rawName || undefined,
      mimeType: rawMime || undefined,
      originalExtension: rawExt || undefined,
      id: typeof req.body?.id === 'string' ? req.body.id : undefined,
      sheets: parsedSheets
    };
  }

  if (Buffer.isBuffer(req.body) && req.body.length > 0) {
    const rawName = String(req.headers['x-file-name'] || req.query.fileName || '').trim();
    const rawMime = String(req.headers['x-mime-type'] || req.query.mimeType || 'application/octet-stream').trim();
    const rawExt = String(req.headers['x-file-ext'] || (rawName.includes('.') ? rawName.split('.').pop() : '') || '').trim().toLowerCase();
    return {
      buffer: req.body,
      fileName: rawName || undefined,
      mimeType: rawMime || undefined,
      originalExtension: rawExt || undefined,
      id: typeof req.query.id === 'string' ? req.query.id : undefined
    };
  }

  const body = (req.body && typeof req.body === 'object') ? req.body : {};
  const rawSource = body.rawBase64 || body.dataUrl || body.base64;
  if (rawSource && typeof rawSource === 'string') {
    const parsed = dataUriToBufferServer(rawSource, body.mimeType || 'application/octet-stream');
    if (parsed && parsed.buffer.length > 0) {
      const rawName = (body.name || body.fileName || '').toString().trim();
      const rawExt = (body.originalExtension || (rawName.includes('.') ? rawName.split('.').pop() : '') || '').toString().trim().toLowerCase();
      return {
        buffer: parsed.buffer,
        fileName: rawName || undefined,
        mimeType: body.mimeType || parsed.mimeType,
        originalExtension: rawExt || undefined,
        id: typeof body.id === 'string' ? body.id : undefined,
        sheets: Array.isArray(body.sheets) ? body.sheets : undefined
      };
    }
  }
  return null;
}

app.post("/api/files/upload", uploadDocumentMemory.single('file'), async (req, res) => {
  try {
    const incoming = extractIncomingBinaryServer(req);
    if (!incoming || !incoming.buffer || incoming.buffer.length <= 0) {
      return res.status(400).json({ saved: false, error: "No se proporcionó archivo binario válido (> 0 bytes)" });
    }
    const sfId = incoming.id
      ? incoming.id.slice(0, 200)
      : `sf-${Date.now()}-${crypto.createHash('sha1').update(incoming.buffer).digest('hex').slice(0, 10)}`;
    const resolvedMeta = resolveFileMetaServer(incoming.fileName || sfId, incoming.mimeType, incoming.originalExtension);
    const saved = await upsertStoredFileBinaryServer(
      sfId,
      incoming.buffer,
      resolvedMeta.fileName,
      incoming.mimeType && incoming.mimeType !== 'application/octet-stream' ? incoming.mimeType : resolvedMeta.rawMime
    );
    if (!saved || saved.byte_size <= 0 || saved.byte_size !== incoming.buffer.length) {
      console.error('[PostgreSQL] Verificación de longitud fallida en POST /api/files/upload:', {
        sfId,
        expectedBytes: incoming.buffer.length,
        confirmedBytes: saved?.byte_size || 0
      });
      return res.status(500).json({
        saved: false,
        error: `PostgreSQL no confirmó la longitud exacta del archivo (esperado: ${incoming.buffer.length} bytes, guardado: ${saved?.byte_size || 0} bytes)`,
        expected_size: incoming.buffer.length,
        byte_size: saved?.byte_size || 0
      });
    }
    res.json({
      saved: true,
      ok: true,
      status: 'ok',
      id: saved.id,
      storedFileId: saved.id,
      url: `/api/files/${saved.id}/view`,
      checksum: saved.checksum,
      sha256: saved.checksum,
      version: saved.version,
      sizeBytes: saved.byte_size,
      byte_size: saved.byte_size,
      updated_at: saved.updated_at,
      mimeType: saved.mimeType
    });
  } catch (err: any) {
    console.error('[PostgreSQL] Error en POST /api/files/upload:', {
      code: err?.code,
      detail: err?.detail,
      hint: err?.hint,
      message: err?.message || err
    });
    res.status(500).json({
      saved: false,
      code: err?.code || 'PG_UPLOAD_ERROR',
      error: err?.message || "Error guardando archivo en PostgreSQL"
    });
  }
});

function validateMagicBytesForFileServer(
  buffer: Buffer,
  ext: string,
  mimeType: string
): { ok: boolean; error?: string } {
  if (!buffer || buffer.length <= 0) {
    return { ok: false, error: "El archivo está vacío (0 bytes)." };
  }
  const lowerExt = String(ext || '').toLowerCase().replace(/^\./, '');
  const lowerMime = String(mimeType || '').toLowerCase();

  if (lowerExt === 'pdf' || lowerMime.includes('pdf')) {
    const head = buffer.subarray(0, Math.min(buffer.length, 1024));
    if (!head.includes(Buffer.from('%PDF-'))) {
      return { ok: false, error: "El archivo no corresponde a un PDF válido (cabecera %PDF- ausente)." };
    }
  } else if (['xlsx', 'xlsm', 'docx', 'pptx', 'zip'].includes(lowerExt)) {
    if (buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
      return { ok: false, error: `El archivo .${lowerExt} está corrupto o no tiene firma OOXML (PK).` };
    }
  } else if (lowerExt === 'xls') {
    const isOle = buffer.length >= 4 && buffer[0] === 0xd0 && buffer[1] === 0xcf && buffer[2] === 0x11 && buffer[3] === 0xe0;
    const isZip = buffer.length >= 2 && buffer[0] === 0x50 && buffer[1] === 0x4b;
    const headAscii = buffer.subarray(0, Math.min(buffer.length, 256)).toString('utf8').trimStart();
    const isXmlOrHtml = headAscii.startsWith('<');
    if (!isOle && !isZip && !isXmlOrHtml) {
      return { ok: false, error: "El archivo .xls no tiene una firma binaria válida." };
    }
  } else if (lowerExt === 'png' || lowerMime === 'image/png') {
    if (buffer.length < 8 || buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47) {
      return { ok: false, error: "La imagen PNG no es válida." };
    }
  } else if (lowerExt === 'jpg' || lowerExt === 'jpeg' || lowerMime === 'image/jpeg') {
    if (buffer.length < 3 || buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer[2] !== 0xff) {
      return { ok: false, error: "La imagen JPEG no es válida." };
    }
  }
  return { ok: true };
}

async function executeAtomicReplaceFileOrDoc(
  req: express.Request,
  res: express.Response,
  lookupMode: 'file_or_doc' | 'doc_only'
) {
  const paramId = req.params.id;
  if (!paramId) return res.status(400).json({ saved: false, error: "ID requerido" });

  const incoming = extractIncomingBinaryServer(req);
  if (!incoming || !incoming.buffer || incoming.buffer.length <= 0) {
    return res.status(400).json({ saved: false, error: "Se requiere un archivo binario válido (> 0 bytes)" });
  }

  const store = getCachedData();
  if (!Array.isArray(store.uploadedDocuments)) store.uploadedDocuments = [];

  const client = pgPool ? await pgPool.connect() : null;
  try {
    let docId: string | null = lookupMode === 'doc_only' ? paramId : null;
    let existingDoc: any = null;
    let targetSfId = paramId;
    let currentDbVersion = 0;

    if (client) {
      const qDoc = await client.query(
        `SELECT id, data, stored_file_id, version FROM uploaded_documents WHERE id = $1 OR stored_file_id = $1 LIMIT 1`,
        [paramId]
      );
      if (qDoc.rows && qDoc.rows[0]) {
        docId = qDoc.rows[0].id;
        existingDoc = qDoc.rows[0].data ? { ...qDoc.rows[0].data, id: qDoc.rows[0].id } : { id: qDoc.rows[0].id };
        targetSfId = qDoc.rows[0].stored_file_id || existingDoc.storedFileId || `sf-${docId}`;
        currentDbVersion = Number(qDoc.rows[0].version || existingDoc.version || 1);
      } else if (lookupMode === 'doc_only') {
        targetSfId = `sf-${paramId}`;
      }
    } else {
      const memMatch = store.uploadedDocuments.find((d: any) => d && (d.id === paramId || d.storedFileId === paramId));
      if (memMatch) {
        docId = memMatch.id;
        existingDoc = memMatch;
        targetSfId = memMatch.storedFileId || `sf-${memMatch.id}`;
        currentDbVersion = Number(memMatch.version || 1);
      } else if (lookupMode === 'doc_only') {
        targetSfId = `sf-${paramId}`;
      }
    }

    const nextName = incoming.fileName || existingDoc?.name || paramId;
    const resolvedMeta = resolveFileMetaServer(
      nextName,
      incoming.mimeType || existingDoc?.mimeType,
      incoming.originalExtension || existingDoc?.originalExtension,
      existingDoc?.type
    );
    const finalMime = incoming.mimeType && incoming.mimeType !== 'application/octet-stream'
      ? incoming.mimeType
      : resolvedMeta.rawMime;

    const magicCheck = validateMagicBytesForFileServer(incoming.buffer, resolvedMeta.ext, finalMime);
    if (!magicCheck.ok) {
      return res.status(400).json({ saved: false, error: magicCheck.error || "Archivo corrupto o formato inválido" });
    }

    if (client) await client.query('BEGIN');

    const savedBin = await upsertStoredFileBinaryServer(
      targetSfId,
      incoming.buffer,
      nextName,
      finalMime,
      client || undefined
    );

    if (!savedBin || savedBin.byte_size <= 0) {
      throw new Error('Verificación BYTEA fallida tras reemplazo');
    }

    let updatedDoc: any = null;
    if (docId) {
      const docTypeLower = resolvedMeta.ext === 'pdf'
        ? 'pdf'
        : ['xlsx', 'xls', 'xlsb', 'xlsm', 'ods'].includes(resolvedMeta.ext)
          ? 'excel'
          : resolvedMeta.ext === 'csv'
            ? 'csv'
            : ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg'].includes(resolvedMeta.ext)
              ? 'image'
              : (existingDoc?.type || 'other');

      if (docTypeLower === 'excel' || docTypeLower === 'csv') {
        await upsertStoredFileBinaryServer(
          `sf-master-${docId}`,
          incoming.buffer,
          `master_${nextName}`,
          finalMime,
          client || undefined
        );
      }

      const nextVersion = Math.max(currentDbVersion + 1, Number(savedBin.version || 1), 1);

      updatedDoc = {
        ...(existingDoc || { id: docId }),
        id: docId,
        name: nextName,
        type: docTypeLower,
        mimeType: savedBin.mimeType,
        originalExtension: resolvedMeta.ext || existingDoc?.originalExtension,
        sizeBytes: savedBin.byte_size,
        storedFileId: targetSfId,
        hasRawBinary: true,
        sheetsModifiedAfterRaw: false,
        sha256: savedBin.checksum,
        version: nextVersion,
        // Nunca heredar sheets viejos ni logotipos previos del archivo reemplazado
        sheets: Array.isArray(incoming.sheets) ? incoming.sheets : [],
        updatedAt: savedBin.updated_at || monotonicUpdatedAt(existingDoc)
      };
      delete updatedDoc.rawBase64;
      delete updatedDoc.masterRawBase64;

      if (client) {
        await client.query(`DELETE FROM deleted_ids WHERE id = $1`, [docId]).catch(() => {});
        const masterReplaceBuf = (docTypeLower === 'excel' || docTypeLower === 'csv') ? incoming.buffer : null;
        await client.query(
          `INSERT INTO uploaded_documents (id, data, stored_file_id, original_xlsx_buffer, sha256, version, updated_at)
           VALUES ($1, $2::jsonb, $3, $4, $5, $6, CURRENT_TIMESTAMP)
           ON CONFLICT (id) DO UPDATE SET
             data = EXCLUDED.data,
             stored_file_id = EXCLUDED.stored_file_id,
             original_xlsx_buffer = EXCLUDED.original_xlsx_buffer,
             sha256 = EXCLUDED.sha256,
             version = EXCLUDED.version,
             updated_at = CURRENT_TIMESTAMP`,
          [docId, JSON.stringify(updatedDoc), targetSfId, masterReplaceBuf, savedBin.checksum, nextVersion]
        );
      }
      unregisterDeletion(docId);

      const idx = store.uploadedDocuments.findIndex((d: any) => d && d.id === docId);
      if (idx >= 0) store.uploadedDocuments[idx] = updatedDoc;
      else store.uploadedDocuments.push(updatedDoc);
    }

    if (client) await client.query('COMMIT');

    scheduleSaveToDisk();
    const clientId = req.headers['x-client-id'] || null;
    if (updatedDoc) {
      broadcastSse({ type: 'uploaded_document_updated', document: updatedDoc, clientId, time: Date.now() });
    }
    return res.json({
      saved: true,
      ok: true,
      status: 'success',
      id: paramId,
      storedFileId: targetSfId,
      sha256: savedBin.checksum,
      version: updatedDoc?.version || savedBin.version || 1,
      byte_size: savedBin.byte_size,
      sizeBytes: savedBin.byte_size,
      updated_at: savedBin.updated_at,
      mimeType: savedBin.mimeType,
      ...(updatedDoc ? { document: updatedDoc } : {})
    });
  } catch (err: any) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch {}
    }
    console.error(`[PostgreSQL] Error en reemplazo atómico para ${paramId}:`, err?.message || err);
    return res.status(500).json({ saved: false, error: err?.message || "Error al reemplazar el archivo en PostgreSQL" });
  } finally {
    if (client) client.release();
  }
}

app.put("/api/files/:id/replace", uploadDocumentMemory.single('file'), async (req, res) => {
  return executeAtomicReplaceFileOrDoc(req, res, 'file_or_doc');
});

app.put("/api/uploaded-documents/:id/replace-binary", uploadDocumentMemory.single('file'), async (req, res) => {
  return executeAtomicReplaceFileOrDoc(req, res, 'doc_only');
});

app.post("/api/uploaded-documents/:id/binary", uploadDocumentMemory.single('file'), async (req, res) => {
  const { id } = req.params;
  if (!id) return res.status(400).json({ saved: false, error: "Document ID requerido" });

  const incoming = extractIncomingBinaryServer(req);
  if (!incoming || !incoming.buffer || incoming.buffer.length <= 0) {
    return res.status(400).json({ saved: false, error: "Binario inválido o vacío (0 bytes)" });
  }

  const store = getCachedData();
  if (!Array.isArray(store.uploadedDocuments)) store.uploadedDocuments = [];

  const client = pgPool ? await pgPool.connect() : null;
  try {
    if (client) await client.query('BEGIN');

    let existingDoc: any = null;
    let targetSfId = `sf-${id}`;

    if (client) {
      const qDoc = await client.query(
        `SELECT id, data, stored_file_id FROM uploaded_documents WHERE id = $1 LIMIT 1`,
        [id]
      );
      if (qDoc.rows && qDoc.rows[0]) {
        existingDoc = qDoc.rows[0].data ? { ...qDoc.rows[0].data, id: qDoc.rows[0].id } : { id };
        targetSfId = qDoc.rows[0].stored_file_id || existingDoc.storedFileId || `sf-${id}`;
      }
    } else {
      existingDoc = store.uploadedDocuments.find((d: any) => d && d.id === id) || { id };
      targetSfId = existingDoc.storedFileId || `sf-${id}`;
    }

    const fileName = incoming.fileName || existingDoc?.name || `${id}.xlsx`;
    const resolvedMeta = resolveFileMetaServer(fileName, incoming.mimeType || existingDoc?.mimeType, incoming.originalExtension || existingDoc?.originalExtension, existingDoc?.type);
    const mimeType = incoming.mimeType && incoming.mimeType !== 'application/octet-stream' ? incoming.mimeType : resolvedMeta.rawMime;

    const savedBin = await upsertStoredFileBinaryServer(
      targetSfId,
      incoming.buffer,
      fileName,
      mimeType,
      client || undefined
    );
    if (!savedBin || savedBin.byte_size <= 0 || savedBin.byte_size !== incoming.buffer.length) {
      throw new Error(`Longitud confirmada en PostgreSQL (${savedBin?.byte_size || 0} bytes) no coincide con el archivo enviado (${incoming.buffer.length} bytes)`);
    }

    const isMasterInit = String(req.query.master || req.body?.master || '') === '1' || String(req.query.master || req.body?.master || '') === 'true';
    const isSpreadsheetDoc = resolvedMeta.ext === 'xlsx' || resolvedMeta.ext === 'xlsm' || resolvedMeta.ext === 'xls' || resolvedMeta.ext === 'csv' || existingDoc?.type === 'excel' || existingDoc?.type === 'csv';
    if (isMasterInit && isSpreadsheetDoc) {
      await upsertStoredFileBinaryServer(
        `sf-master-${id}`,
        incoming.buffer,
        `master_${fileName}`,
        mimeType,
        client || undefined
      );
    }

    const updatedDoc: any = {
      ...(existingDoc || { id }),
      id,
      name: fileName,
      mimeType: savedBin.mimeType,
      sizeBytes: savedBin.byte_size,
      storedFileId: targetSfId,
      sha256: savedBin.checksum,
      version: savedBin.version || 1,
      hasRawBinary: true,
      sheetsModifiedAfterRaw: false,
      updatedAt: savedBin.updated_at || monotonicUpdatedAt(existingDoc)
    };
    delete updatedDoc.rawBase64;
    delete updatedDoc.masterRawBase64;

    if (client) {
      const isSpreadsheetMaster = isMasterInit && isSpreadsheetDoc;
      await client.query(
        `INSERT INTO uploaded_documents (id, data, stored_file_id, original_xlsx_buffer, sha256, version, last_saved_at, last_save_error, updated_at)
         VALUES ($1, $2::jsonb, $3, $4, $5, $6, CURRENT_TIMESTAMP, NULL, CURRENT_TIMESTAMP)
         ON CONFLICT (id) DO UPDATE SET
           data = uploaded_documents.data || $2::jsonb,
           stored_file_id = EXCLUDED.stored_file_id,
           original_xlsx_buffer = COALESCE(EXCLUDED.original_xlsx_buffer, uploaded_documents.original_xlsx_buffer),
           sha256 = EXCLUDED.sha256,
           version = GREATEST(COALESCE(uploaded_documents.version, 1), EXCLUDED.version),
           last_saved_at = CURRENT_TIMESTAMP,
           last_save_error = NULL,
           updated_at = CURRENT_TIMESTAMP`,
        [id, JSON.stringify(updatedDoc), targetSfId, isSpreadsheetMaster ? incoming.buffer : null, savedBin.checksum, savedBin.version || 1]
      );
      await client.query('COMMIT');
    }

    const idx = store.uploadedDocuments.findIndex((d: any) => d && d.id === id);
    if (idx >= 0) store.uploadedDocuments[idx] = { ...store.uploadedDocuments[idx], ...updatedDoc };
    else store.uploadedDocuments.push(updatedDoc);

    scheduleSaveToDisk();
    const clientId = req.headers['x-client-id'] || null;
    broadcastSse({ type: 'uploaded_document_updated', document: updatedDoc, clientId, time: Date.now() });

    return res.json({
      saved: true,
      ok: true,
      status: 'success',
      id,
      storedFileId: targetSfId,
      sha256: savedBin.checksum,
      version: savedBin.version || 1,
      byte_size: savedBin.byte_size,
      sizeBytes: savedBin.byte_size,
      expected_size: incoming.buffer.length,
      updated_at: savedBin.updated_at,
      mimeType: savedBin.mimeType,
      document: updatedDoc
    });
  } catch (err: any) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch {}
    }
    console.error(`[PostgreSQL] Error en POST /api/uploaded-documents/${id}/binary:`, {
      id,
      code: err?.code,
      detail: err?.detail,
      hint: err?.hint,
      message: err?.message || err
    });
    const statusCode = err?.code === 'LIMIT_FILE_SIZE' ? 413 : 500;
    return res.status(statusCode).json({
      saved: false,
      code: err?.code || 'PG_BINARY_SAVE_ERROR',
      error: err?.message || "Error persistiendo binario en PostgreSQL"
    });
  } finally {
    if (client) client.release();
  }
});

app.get("/api/uploaded-documents/:id/download", async (req, res) => {
  const resolved = await resolveStoredDocumentBinary(req.params.id);
  if (!resolved.ok || !resolved.buffer) {
    return res.status(resolved.status).json({ error: resolved.error || "Document error" });
  }
  return streamBinaryResponse(req, res, resolved, 'attachment');
});

app.get("/api/uploaded-documents/:id/view", async (req, res) => {
  const resolved = await resolveStoredDocumentBinary(req.params.id);
  if (!resolved.ok || !resolved.buffer) {
    return res.status(resolved.status).json({ error: resolved.error || "Document error" });
  }
  return streamBinaryResponse(req, res, resolved, 'inline');
});

const handleUpsertUploadedDocument = async (req: express.Request, res: express.Response) => {
  if (!(await ensureModuleEditAllowedServer(req, res, 'hojas_vida', 'Hojas de Vida'))) return;
  const paramId = req.params?.id;
  const item = req.body || {};
  const docId = paramId || item.id;
  if (!docId) return res.status(400).json({ saved: false, error: "Invalid document data" });
  if (await isIdDeletedInServer(docId) && !item.forceRestore) {
    return res.status(410).json({ saved: false, error: "Deleted", id: docId });
  }
  const store = getCachedData();
  if (!Array.isArray(store.uploadedDocuments)) store.uploadedDocuments = [];
  const cleanItem: Record<string, any> = {};
  for (const k of Object.keys(item)) {
    if (item[k] !== undefined && k !== 'isDeferredPayload' && k !== 'hasRawBinary') {
      cleanItem[k] = item[k];
    }
  }

  const idx = store.uploadedDocuments.findIndex((d: any) => d && d.id === docId);
  const existing = idx >= 0 ? store.uploadedDocuments[idx] : null;
  const nextUpdatedAt = monotonicUpdatedAt(existing, cleanItem.updatedAt);
  const isPartialPatchWithoutBinary = req.method === 'PATCH' && !cleanItem.rawBase64 && Boolean(pgPool);

  let savedDoc: any = null;
  let persistedStoredFileId: string | null = existing?.storedFileId || cleanItem.storedFileId || null;
  let verifiedByteSize: number | undefined;
  let verifiedUpdatedAt: string = nextUpdatedAt;

  if (isPartialPatchWithoutBinary && pgPool) {
    const patchPayload = { ...cleanItem, id: docId, updatedAt: nextUpdatedAt };
    const patchSortOrder = Number.isFinite(Number(cleanItem.sortOrder ?? cleanItem.sort_order))
      ? Math.trunc(Number(cleanItem.sortOrder ?? cleanItem.sort_order))
      : null;
    try {
      const patchRes = await pgPool.query(
        `UPDATE uploaded_documents
         SET data = data || $2::jsonb,
             sort_order = COALESCE($3, sort_order),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1
         RETURNING id, stored_file_id, sort_order, updated_at`,
        [docId, JSON.stringify(patchPayload), patchSortOrder]
      );
      if (patchRes.rowCount && patchRes.rowCount > 0) {
        persistedStoredFileId = patchRes.rows[0]?.stored_file_id || persistedStoredFileId;
        if (patchRes.rows[0]?.updated_at) {
          verifiedUpdatedAt = new Date(patchRes.rows[0].updated_at).toISOString();
        }
        savedDoc = {
          ...(existing || {}),
          ...patchPayload,
          updatedAt: verifiedUpdatedAt,
          ...(persistedStoredFileId ? { storedFileId: persistedStoredFileId } : {}),
          ...(existing?.rawBase64 ? { rawBase64: existing.rawBase64 } : {}),
          ...(existing?.masterRawBase64
            ? { masterRawBase64: existing.masterRawBase64 }
            : existing?.rawBase64
              ? { masterRawBase64: existing.rawBase64 }
              : {})
        };
      }
    } catch (patchErr) {
      console.warn(`[PostgreSQL] Fast JSONB patch fallback on ${docId}:`, (patchErr as any)?.message || patchErr);
    }
  }

  if (!savedDoc) {
    const dbExisting = existing || (pgPool ? await pgGet('uploaded_documents', docId) : null);
    savedDoc = {
      ...(dbExisting || {}),
      ...cleanItem,
      id: docId,
      updatedAt: monotonicUpdatedAt(dbExisting, cleanItem.updatedAt)
    };

    const incomingRawSource = cleanItem.rawBase64 || cleanItem.masterRawBase64;
    const parsedBin = incomingRawSource && typeof incomingRawSource === 'string'
      ? dataUriToBufferServer(incomingRawSource, savedDoc.mimeType || 'application/octet-stream')
      : null;

    const client = pgPool ? await pgPool.connect() : null;
    try {
      if (client) await client.query('BEGIN');

      if (parsedBin) {
        const sfId = `sf-${docId}`;
        const savedBin = await upsertStoredFileBinaryServer(
          sfId,
          parsedBin.buffer,
          savedDoc.name || docId,
          savedDoc.mimeType || parsedBin.mimeType,
          client || undefined
        );
        persistedStoredFileId = sfId;
        savedDoc.storedFileId = sfId;
        savedDoc.sizeBytes = savedBin.byte_size;
        verifiedByteSize = savedBin.byte_size;
        verifiedUpdatedAt = savedBin.updated_at;
      }

      let masterBufferForPg: Buffer | null = null;
      if (cleanItem.masterRawBase64 && typeof cleanItem.masterRawBase64 === 'string') {
        const parsedMaster = dataUriToBufferServer(
          cleanItem.masterRawBase64,
          savedDoc.mimeType || 'application/octet-stream'
        );
        if (parsedMaster) {
          masterBufferForPg = parsedMaster.buffer;
          await upsertStoredFileBinaryServer(
            `sf-master-${docId}`,
            parsedMaster.buffer,
            `master_${savedDoc.name || docId}`,
            savedDoc.mimeType || parsedMaster.mimeType,
            client || undefined
          );
        }
      } else if (parsedBin && (savedDoc.type === 'excel' || savedDoc.type === 'csv') && !dbExisting) {
        masterBufferForPg = parsedBin.buffer;
      }

      if (!savedDoc.rawBase64 && dbExisting?.rawBase64) {
        savedDoc.rawBase64 = dbExisting.rawBase64;
      }
      if (!savedDoc.masterRawBase64) {
        savedDoc.masterRawBase64 = dbExisting?.masterRawBase64 || dbExisting?.rawBase64 || savedDoc.rawBase64;
      }

      if (client) {
        if (item.forceRestore) {
          await client.query(`DELETE FROM deleted_ids WHERE id = $1`, [docId]).catch(() => {});
          unregisterDeletion(docId);
        }
        const { rawBase64: _stripRaw, masterRawBase64: _stripMaster, ...dbJsonDoc } = savedDoc;
        if (persistedStoredFileId) {
          dbJsonDoc.storedFileId = persistedStoredFileId;
          dbJsonDoc.hasRawBinary = true;
        }
        const shaVal = savedDoc.sha256 || null;
        const verVal = Number(savedDoc.version || 1);
        const sortOrderRaw = savedDoc.sortOrder ?? savedDoc.sort_order;
        const sortOrderVal = sortOrderRaw !== undefined && sortOrderRaw !== null && Number.isFinite(Number(sortOrderRaw))
          ? Math.trunc(Number(sortOrderRaw))
          : null;
        if (sortOrderVal !== null) {
          dbJsonDoc.sortOrder = sortOrderVal;
          savedDoc.sortOrder = sortOrderVal;
        }
        const docUpsertQ = await client.query(
          `INSERT INTO uploaded_documents (id, data, stored_file_id, original_xlsx_buffer, sha256, version, sort_order, updated_at)
           VALUES ($1, $2::jsonb, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP)
           ON CONFLICT (id) DO UPDATE SET
             data = EXCLUDED.data,
             stored_file_id = COALESCE(EXCLUDED.stored_file_id, uploaded_documents.stored_file_id),
             original_xlsx_buffer = COALESCE(EXCLUDED.original_xlsx_buffer, uploaded_documents.original_xlsx_buffer),
             sha256 = COALESCE(EXCLUDED.sha256, uploaded_documents.sha256),
             version = COALESCE(uploaded_documents.version, 1),
             sort_order = COALESCE(EXCLUDED.sort_order, uploaded_documents.sort_order),
             updated_at = CURRENT_TIMESTAMP
           RETURNING updated_at, sha256, version, sort_order`,
          [docId, JSON.stringify(dbJsonDoc), persistedStoredFileId, masterBufferForPg, shaVal, verVal, sortOrderVal]
        );
        if (docUpsertQ.rows?.[0]?.updated_at) {
          verifiedUpdatedAt = new Date(docUpsertQ.rows[0].updated_at).toISOString();
          savedDoc.updatedAt = verifiedUpdatedAt;
        }
        if (docUpsertQ.rows?.[0]?.sha256) savedDoc.sha256 = docUpsertQ.rows[0].sha256;
        if (docUpsertQ.rows?.[0]?.version) savedDoc.version = Number(docUpsertQ.rows[0].version);
        await client.query('COMMIT');
      }
    } catch (txErr: any) {
      if (client) {
        try { await client.query('ROLLBACK'); } catch {}
      }
      console.error(`[PostgreSQL] Error guardando documento ${docId}:`, txErr?.message || txErr);
      return res.status(500).json({ saved: false, error: txErr?.message || "Error persistiendo documento en PostgreSQL" });
    } finally {
      if (client) client.release();
    }
  }

  if (idx >= 0) store.uploadedDocuments[idx] = savedDoc;
  else store.uploadedDocuments.push(savedDoc);

  scheduleSaveToDisk();
  const { rawBase64: savedBinary, masterRawBase64: _savedMaster, ...savedMeta } = savedDoc;
  const slimDoc = {
    ...savedMeta,
    updatedAt: verifiedUpdatedAt || savedDoc.updatedAt,
    ...(persistedStoredFileId ? { storedFileId: persistedStoredFileId } : {}),
    hasRawBinary: Boolean(savedBinary || persistedStoredFileId || existing?.hasRawBinary),
    isDeferredPayload: false
  };
  const clientId = req.headers['x-client-id'] || null;
  broadcastSse({ type: 'uploaded_document_updated', document: slimDoc, clientId, time: Date.now() });
  if (req.method === 'POST') {
    broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  }
  res.json({
    saved: true,
    status: "success",
    ...(verifiedByteSize !== undefined ? { byte_size: verifiedByteSize } : {}),
    updated_at: slimDoc.updatedAt,
    document: slimDoc
  });
};
app.post("/api/uploaded-documents", handleUpsertUploadedDocument);
app.put("/api/uploaded-documents/:id", handleUpsertUploadedDocument);
app.patch("/api/uploaded-documents/:id", handleUpsertUploadedDocument);
app.delete("/api/uploaded-documents/:id", async (req, res) => {
  const actor = await requireStrictAdminActorServer(req, res);
  if (!actor) return;
  const { id } = req.params;
  const clientId = req.headers['x-client-id'] || null;
  const delResult = await pgDelete('uploaded_documents', id);
  if (!delResult.ok) {
    return res.status(delResult.status).json({ error: delResult.error || "No se pudo eliminar el documento en PostgreSQL", id });
  }
  clearFilePreviewCaches(id);
  registerDeletion(id);
  const store = getCachedData();
  if (Array.isArray(store.uploadedDocuments)) {
    store.uploadedDocuments = store.uploadedDocuments.filter((d: any) => d && d.id !== id);
  }
  scheduleSaveToDisk();
  broadcastSse({ type: 'uploaded_document_deleted', documentId: id, clientId, time: Date.now() });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ status: "deleted", id });
});

// Document Folders
app.get("/api/document-folders", async (_req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  const store = getCachedData();
  if (pgPool) {
    try {
      const q = await pgPool.query(`SELECT id, data FROM document_folders ORDER BY COALESCE(NULLIF(data->>'createdAt',''), updated_at::text) ASC, updated_at ASC`);
      const pgFolders = (q.rows || []).map((r: any) => (r && r.data && typeof r.data === 'object') ? { ...r.data, id: r.data.id || r.id } : null).filter(Boolean);
      store.documentFolders = pgFolders;
      return res.json(pgFolders);
    } catch (e) {
      console.warn("[PostgreSQL] Notice loading document folders from DB:", (e as any)?.message || e);
    }
  }
  res.json(store.documentFolders || []);
});
function wouldCreateFolderCycleServer(folders: any[], folderId: string, candidateParentId: string | null | undefined): boolean {
  if (!candidateParentId) return false;
  if (candidateParentId === folderId) return true;
  const byId = new Map<string, any>();
  for (const f of folders) {
    if (f && f.id) byId.set(f.id, f);
  }
  let curr: string | null | undefined = candidateParentId;
  const visited = new Set<string>([folderId]);
  while (curr) {
    if (visited.has(curr)) return true;
    visited.add(curr);
    const parentObj = byId.get(curr);
    curr = parentObj?.parentFolderId || null;
  }
  return false;
}

app.post("/api/document-folders", async (req, res) => {
  if (!(await ensureModuleEditAllowedServer(req, res, 'hojas_vida', 'Hojas de Vida'))) return;
  const item = req.body;
  if (!item || !item.id) return res.status(400).json({ error: "Invalid folder data" });
  if (await isIdDeletedInServer(item.id) && !item.forceRestore) {
    return res.status(410).json({ error: "Deleted", id: item.id });
  }
  const store = getCachedData();
  if (!Array.isArray(store.documentFolders)) store.documentFolders = [];
  const idx = store.documentFolders.findIndex((f: any) => f.id === item.id);
  const existing = idx >= 0 ? store.documentFolders[idx] : (pgPool ? await pgGet('document_folders', item.id) : null);
  const cleanItem: Record<string, any> = {};
  for (const k of Object.keys(item)) {
    if (item[k] !== undefined) cleanItem[k] = item[k];
  }
  const nextParentId = cleanItem.parentFolderId === '' ? null : (cleanItem.parentFolderId ?? existing?.parentFolderId ?? null);
  if (wouldCreateFolderCycleServer(store.documentFolders, item.id, nextParentId)) {
    return res.status(400).json({ error: "Invalid parentFolderId cycle" });
  }
  const savedFolder = {
    ...(existing || {}),
    ...cleanItem,
    parentFolderId: nextParentId,
    id: item.id,
    updatedAt: monotonicUpdatedAt(existing, cleanItem.updatedAt)
  };
  const pgOk = await pgUpsert('document_folders', savedFolder.id, savedFolder, Boolean(item.forceRestore));
  if (pgPool && !pgOk) {
    return res.status(503).json({ error: "PostgreSQL save failed for folder" });
  }
  if (idx >= 0) store.documentFolders[idx] = savedFolder;
  else store.documentFolders.push(savedFolder);
  scheduleSaveToDisk();
  const clientId = req.headers['x-client-id'] || null;
  broadcastSse({ type: 'document_folder_updated', folder: savedFolder, clientId, time: Date.now() });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ status: "success", folder: savedFolder });
});
const handleUpdateDocumentFolderRoute = async (req: express.Request, res: express.Response) => {
  if (!(await ensureModuleEditAllowedServer(req, res, 'hojas_vida', 'Hojas de Vida'))) return;
  const { id } = req.params;
  if (!id) return res.status(400).json({ error: "Folder ID is required" });
  if (await isIdDeletedInServer(id)) return res.status(410).json({ error: "Deleted", id });
  const store = getCachedData();
  if (!Array.isArray(store.documentFolders)) store.documentFolders = [];
  const idx = store.documentFolders.findIndex((f: any) => f && f.id === id);
  const existing = idx >= 0 ? store.documentFolders[idx] : (pgPool ? await pgGet('document_folders', id) : null);
  const hasParentUpdate = req.body && Object.prototype.hasOwnProperty.call(req.body, 'parentFolderId');
  const nextParentId = hasParentUpdate
    ? (req.body.parentFolderId ? String(req.body.parentFolderId) : null)
    : (existing?.parentFolderId ?? null);
  if (wouldCreateFolderCycleServer(store.documentFolders, id, nextParentId)) {
    return res.status(400).json({ error: "Invalid parentFolderId cycle" });
  }
  const savedFolder = {
    ...(existing || {}),
    ...(req.body || {}),
    parentFolderId: nextParentId,
    id,
    updatedAt: monotonicUpdatedAt(existing, req.body?.updatedAt)
  };
  const pgOk = await pgUpsert('document_folders', id, savedFolder, false);
  if (pgPool && !pgOk) {
    return res.status(503).json({ error: "PostgreSQL save failed for folder" });
  }
  if (idx >= 0) store.documentFolders[idx] = savedFolder;
  else store.documentFolders.push(savedFolder);
  scheduleSaveToDisk();
  const clientId = req.headers['x-client-id'] || null;
  broadcastSse({ type: 'document_folder_updated', folder: savedFolder, clientId, time: Date.now() });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ status: "success", folder: savedFolder });
};
app.put("/api/document-folders/:id", handleUpdateDocumentFolderRoute);
app.patch("/api/document-folders/:id", handleUpdateDocumentFolderRoute);
app.delete("/api/document-folders/:id", async (req, res) => {
  const actor = await requireStrictAdminActorServer(req, res);
  if (!actor) return;
  const { id } = req.params;
  const clientId = req.headers['x-client-id'] || null;
  const store = getCachedData();
  const deletedFolder = (store.documentFolders || []).find((f: any) => f && f.id === id) || (pgPool ? await pgGet('document_folders', id) : null);
  const fallbackParentId: string | null = deletedFolder?.parentFolderId || null;

  registerDeletion(id);

  // Reassign direct child subfolders to the deleted folder's parent (preserving hierarchy without deleting child folders)
  if (Array.isArray(store.documentFolders)) {
    for (let i = 0; i < store.documentFolders.length; i++) {
      const f = store.documentFolders[i];
      if (f && f.id !== id && f.parentFolderId === id) {
        const updatedChild = {
          ...f,
          parentFolderId: fallbackParentId,
          updatedAt: monotonicUpdatedAt(f)
        };
        store.documentFolders[i] = updatedChild;
        await pgUpsert('document_folders', updatedChild.id, updatedChild, false);
        broadcastSse({ type: 'document_folder_updated', folder: updatedChild, clientId, time: Date.now() });
      }
    }
  }

  // Reassign documents inside deleted folder to fallbackParentId (or root if top-level)
  if (Array.isArray(store.uploadedDocuments)) {
    for (let i = 0; i < store.uploadedDocuments.length; i++) {
      const docItem = store.uploadedDocuments[i];
      if (docItem && docItem.folderId === id) {
        const updatedDoc = { ...docItem, updatedAt: monotonicUpdatedAt(docItem) };
        if (fallbackParentId) {
          updatedDoc.folderId = fallbackParentId;
        } else {
          delete updatedDoc.folderId;
        }
        store.uploadedDocuments[i] = updatedDoc;
        await pgUpsert('uploaded_documents', updatedDoc.id, updatedDoc, false);
      }
    }
  }
  const delResult = await pgDelete('document_folders', id);
  if (!delResult.ok) {
    return res.status(delResult.status).json({ error: delResult.error || "No se pudo eliminar la carpeta en PostgreSQL", id });
  }
  if (Array.isArray(store.documentFolders)) {
    store.documentFolders = store.documentFolders.filter((f: any) => f && f.id !== id);
  }
  scheduleSaveToDisk();
  broadcastSse({ type: 'document_folder_deleted', folderId: id, fallbackParentId, clientId, time: Date.now() });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ status: "deleted", id, fallbackParentId });
});

// Meters & Meter Readings
app.get("/api/meters", async (_req, res) => {
  const store = getCachedData();
  if (pgPool) {
    try {
      const q = await pgPool.query('SELECT id, data FROM meters ORDER BY updated_at DESC');
      const pgMeters = (q.rows || []).map((r: any) => (r && r.data && typeof r.data === 'object') ? { ...r.data, id: r.data.id || r.id } : null).filter(Boolean);
      store.meters = pgMeters;
      return res.json(pgMeters);
    } catch (e) {
      console.warn("[PostgreSQL] Notice loading meters from DB:", (e as any)?.message || e);
    }
  }
  const deletedSet = new Set(store.deletedIds || []);
  res.json((store.meters || []).filter((m: any) => m && m.id && !deletedSet.has(m.id) && (!m.code || !deletedSet.has(m.code))));
});
app.post("/api/meters", async (req, res) => {
  const meter = req.body;
  if (!meter || !meter.id) return res.status(400).json({ error: "Invalid meter data" });
  if (await isIdDeletedInServer(meter.id) && !meter.forceRestore) {
    return res.status(410).json({ error: "Deleted", id: meter.id });
  }
  const current = getCachedData();
  if (!Array.isArray(current.meters)) current.meters = [];

  const idx = current.meters.findIndex((m: any) => m && m.id === meter.id);
  if (idx >= 0) {
    current.meters[idx] = { ...current.meters[idx], ...meter };
  } else {
    current.meters.unshift(meter);
  }

  // Only allow clearing code tombstone when creating/updating a meter with a non-deleted ID
  if (meter.code) {
    const normCode = String(meter.code).trim().toUpperCase();
    unregisterDeletion(meter.code);
    unregisterDeletion(normCode);
    if (pgPool) {
      await pgPool.query('DELETE FROM deleted_ids WHERE id = ANY($1::text[])', [[meter.code, normCode]]).catch(() => {});
    }
  }

  await pgUpsert('meters', meter.id, meter, Boolean(meter.forceRestore));
  scheduleSaveToDisk();
  const clientId = req.headers['x-client-id'] || null;
  broadcastSse({ type: 'meter_updated', meter, clientId, time: Date.now() });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ success: true, meter });
});

const handleUpdateMeterRoute = async (req: express.Request, res: express.Response) => {
  const { id } = req.params;
  if (!id) return res.status(400).json({ error: "Meter ID is required" });
  if (await isIdDeletedInServer(id)) return res.status(410).json({ error: "Deleted", id });
  const current = getCachedData();
  if (!Array.isArray(current.meters)) current.meters = [];
  const idx = current.meters.findIndex((m: any) => m && (m.id === id || m.code === id));
  const existing = idx >= 0 ? current.meters[idx] : (pgPool ? await pgGet('meters', id) : null);
  const meter = { ...(existing || {}), ...(req.body || {}), id, updatedAt: monotonicUpdatedAt(existing, req.body?.updatedAt) };
  const pgOk = await pgUpsert('meters', id, meter, false);
  if (pgPool && !pgOk) return res.status(503).json({ error: "PostgreSQL save failed for meter" });
  if (idx >= 0) current.meters[idx] = meter;
  else current.meters.unshift(meter);
  scheduleSaveToDisk();
  const clientId = req.headers['x-client-id'] || null;
  broadcastSse({ type: 'meter_updated', meter, clientId, time: Date.now() });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ success: true, meter });
};
app.put("/api/meters/:id", handleUpdateMeterRoute);
app.patch("/api/meters/:id", handleUpdateMeterRoute);

app.delete("/api/meters/:id", async (req, res) => {
  const actor = await requireStrictAdminActorServer(req, res);
  if (!actor) return;
  const { id } = req.params;
  const clientId = req.headers['x-client-id'] || null;
  const current = getCachedData();
  const targetMeter = (current.meters || []).find((m: any) => m && (m.id === id || m.code === id));
  const meterIdsToDelete = new Set<string>([id]);
  if (targetMeter?.id) meterIdsToDelete.add(targetMeter.id);
  if (targetMeter?.code) {
    meterIdsToDelete.add(targetMeter.code);
    meterIdsToDelete.add(String(targetMeter.code).trim().toUpperCase());
  }

  const deletedReadingIds = new Set<string>();

  if (pgPool) {
    try {
      const mRows = await pgPool.query('SELECT id, data FROM meters');
      for (const row of (mRows.rows || [])) {
        const mData = row?.data;
        const mCode = mData?.code ? String(mData.code).trim() : '';
        if (row.id === id || mCode === id || (mCode && meterIdsToDelete.has(mCode.toUpperCase()))) {
          meterIdsToDelete.add(row.id);
          if (mCode) {
            meterIdsToDelete.add(mCode);
            meterIdsToDelete.add(mCode.toUpperCase());
          }
        }
      }
      const rRows = await pgPool.query('SELECT id, data FROM meter_readings_log');
      for (const row of (rRows.rows || [])) {
        const rMeterId = row?.data?.meterId;
        if (rMeterId && meterIdsToDelete.has(rMeterId)) {
          deletedReadingIds.add(row.id);
        }
      }
      let anyMeterDeleted = false;
      for (const mDelId of meterIdsToDelete) {
        const delRes = await pgDelete('meters', mDelId);
        if (!delRes.ok && delRes.status === 500) {
          return res.status(500).json({ error: delRes.error || 'Error eliminando medidor en PostgreSQL' });
        }
        if (delRes.deleted) anyMeterDeleted = true;
      }
      if (!anyMeterDeleted) {
        return res.status(404).json({ error: 'Medidor no encontrado en PostgreSQL', id });
      }
      for (const rDelId of deletedReadingIds) {
        const rDelRes = await pgDelete('meter_readings_log', rDelId);
        if (!rDelRes.ok && rDelRes.status === 500) {
          return res.status(500).json({ error: rDelRes.error || 'Error eliminando lecturas del medidor en PostgreSQL' });
        }
      }
    } catch (e: any) {
      console.error('[PostgreSQL] Error cascading meter delete:', e?.message || e);
      return res.status(500).json({ error: e?.message || 'Error eliminando medidor en PostgreSQL' });
    }
  } else {
    const delRes = await pgDelete('meters', id);
    if (!delRes.ok) {
      return res.status(delRes.status).json({ error: delRes.error || 'Medidor no encontrado', id });
    }
  }

  for (const mDelId of meterIdsToDelete) {
    registerDeletion(mDelId);
  }
  for (const rDelId of deletedReadingIds) {
    registerDeletion(rDelId);
  }
  if (Array.isArray(current.meters)) {
    current.meters = current.meters.filter((m: any) => m && !meterIdsToDelete.has(m.id) && (!m.code || !meterIdsToDelete.has(m.code)));
  }
  if (Array.isArray(current.meterReadingsLog)) {
    current.meterReadingsLog = current.meterReadingsLog.filter((r: any) => r && !deletedReadingIds.has(r.id) && !(r.meterId && meterIdsToDelete.has(r.meterId)));
  }

  scheduleSaveToDisk();
  broadcastSse({ type: 'meter_deleted', meterId: id, clientId, time: Date.now() });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ status: "deleted", deleted: true, id });
});

app.get("/api/meter-readings", async (_req, res) => {
  const store = getCachedData();
  if (pgPool) {
    try {
      const q = await pgPool.query('SELECT id, data FROM meter_readings_log ORDER BY updated_at DESC');
      const pgReadings = (q.rows || []).map((r: any) => (r && r.data && typeof r.data === 'object') ? { ...r.data, id: r.data.id || r.id } : null).filter(Boolean);
      store.meterReadingsLog = pgReadings;
      return res.json(pgReadings);
    } catch (e) {
      console.warn("[PostgreSQL] Notice loading meter readings from DB:", (e as any)?.message || e);
    }
  }
  const deletedSet = new Set(store.deletedIds || []);
  res.json((store.meterReadingsLog || []).filter((r: any) => r && r.id && !deletedSet.has(r.id)));
});

app.post("/api/meter-readings", async (req, res) => {
  const reading = req.body;
  if (!reading || !reading.id) return res.status(400).json({ error: "Invalid reading data" });
  if (await isIdDeletedInServer(reading.id, reading.meterId) && !reading.forceRestore) {
    return res.status(410).json({ error: "Deleted", id: reading.id });
  }
  const current = getCachedData();
  if (!Array.isArray(current.meterReadingsLog)) current.meterReadingsLog = [];

  const idx = current.meterReadingsLog.findIndex((r: any) => r && r.id === reading.id);
  if (idx >= 0) {
    current.meterReadingsLog[idx] = reading;
  } else {
    current.meterReadingsLog.unshift(reading);
  }

  if (Array.isArray(current.meters)) {
    const mIdx = current.meters.findIndex((m: any) => m && (m.id === reading.meterId || m.code === reading.meterId));
    if (mIdx >= 0 && !(await isIdDeletedInServer(current.meters[mIdx].id))) {
      current.meters[mIdx].currentReading = reading.currentValue;
      current.meters[mIdx].lastReadingDate = reading.date;
      current.meters[mIdx].lastReadingTime = reading.time;
      current.meters[mIdx].updatedAt = new Date().toISOString();
      await pgUpsert('meters', current.meters[mIdx].id, current.meters[mIdx], false);
    }
  }

  await pgUpsert('meter_readings_log', reading.id, reading, Boolean(reading.forceRestore));
  scheduleSaveToDisk();
  const clientId = req.headers['x-client-id'] || null;
  broadcastSse({ type: 'meter_reading_added', reading, clientId, time: Date.now() });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });

  setImmediate(async () => {
    try {
      const actor = await resolveRequestActorServer(req);
      const excludeActorId = actor?.id || reading.technicianId || undefined;
      const adminIds = await getAdminUserIdsServer(excludeActorId);
      const valText = reading.currentValue !== undefined ? ` (${reading.currentValue}${reading.unit ? ` ${reading.unit}` : ''})` : '';
      const notifTitle = `📊 Lectura de Contador: ${reading.meterName || reading.meterCode || 'Medidor'}`;
      const notifMsg = `${reading.technicianName || actor?.displayName || 'Técnico'} registró lectura${valText}${reading.anomalyDetected ? ' • ⚠️ Anomalía detectada' : ''}`;
      if (adminIds.length > 0) {
        await createNotificationsForUsersServer({
          userIds: adminIds,
          type: 'meter_reading',
          title: notifTitle,
          message: notifMsg,
          referenceId: reading.id,
          sseClientId: clientId
        });
      }
      await dispatchPushNotificationServer({
        category: 'contadores',
        adminOnly: true,
        title: notifTitle,
        body: notifMsg,
        url: '/?tab=contadores',
        tag: `meter-${reading.id}`,
        excludeUserId: excludeActorId,
        data: reading
      });
    } catch (e) {
      console.warn('[Async meter reading notification warning]:', (e as any)?.message || e);
    }
  });

  res.json({ success: true, reading });
});

app.delete("/api/meter-readings/:id", async (req, res) => {
  const actor = await requireStrictAdminActorServer(req, res);
  if (!actor) return;
  const { id } = req.params;
  const clientId = req.headers['x-client-id'] || null;
  const delResult = await pgDelete('meter_readings_log', id);
  if (!delResult.ok) {
    return res.status(delResult.status).json({ error: delResult.error || "No se pudo eliminar la lectura en PostgreSQL", id });
  }
  registerDeletion(id);
  const current = getCachedData();
  if (Array.isArray(current.meterReadingsLog)) {
    current.meterReadingsLog = current.meterReadingsLog.filter((r: any) => r && r.id !== id);
  }
  scheduleSaveToDisk();
  broadcastSse({ type: 'meter_reading_deleted', readingId: id, clientId, time: Date.now() });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ status: "deleted", id });
});

function getBogotaNowFullServer(): { date: string; time: string; shift: 'manana' | 'tarde' | 'noche' } {
  const { dateStr, timeStr } = getBogotaDateTimeNowServer();
  const hour = parseInt(timeStr.split(':')[0] || '0', 10) || 0;
  let shift: 'manana' | 'tarde' | 'noche' = 'noche';
  if (hour >= 6 && hour < 14) shift = 'manana';
  else if (hour >= 14 && hour < 22) shift = 'tarde';
  return { date: dateStr, time: timeStr, shift };
}

// Bitácora Técnica (Permanent PostgreSQL Operational Logbook)
app.get("/api/bitacora", async (_req, res) => {
  const store = getCachedData();
  const deletedSet = await getAuthoritativeDeletedIdsSet();
  const normalizeEntryPhotos = async (entry: any) => {
    if (!entry || typeof entry !== 'object') return entry;
    const rawList = mergeUniquePhotosServer(entry.photos, entry.photoUrl);
    const hasInlineBase64 = rawList.some((p: string) => p.startsWith('data:image/'));
    if (!hasInlineBase64) return entry;
    const cleanPhotos = await persistInlinePhotoListToStoredFilesServer(`bit-${entry.id}`, rawList);
    const nextEntry = {
      ...entry,
      photos: cleanPhotos,
      ...(cleanPhotos.length > 0 ? { photoUrl: cleanPhotos[cleanPhotos.length - 1] } : {})
    };
    if (pgPool) {
      void pgUpsert('bitacora_tecnica', nextEntry.id, nextEntry, false).catch(() => {});
    }
    return nextEntry;
  };
  if (pgPool) {
    try {
      const q = await pgPool.query('SELECT id, data FROM bitacora_tecnica ORDER BY updated_at DESC');
      const rawBitacora = (q.rows || [])
        .map((r: any) => (r && r.data && typeof r.data === 'object') ? { ...r.data, id: r.data.id || r.id } : null)
        .filter((b: any) => b && b.id && !deletedSet.has(b.id));
      const pgBitacora = await Promise.all(rawBitacora.map(normalizeEntryPhotos));
      store.bitacora = pgBitacora;
      return res.json(pgBitacora);
    } catch (e) {
      console.warn("[PostgreSQL] Notice loading bitacora_tecnica from DB:", (e as any)?.message || e);
    }
  }
  const cleanFallback = await Promise.all((store.bitacora || []).filter((b: any) => b && b.id && !deletedSet.has(b.id)).map(normalizeEntryPhotos));
  res.json(cleanFallback);
});

app.post("/api/bitacora", async (req, res) => {
  const item = req.body;
  if (!item || !item.id) return res.status(400).json({ error: "Invalid bitacora entry" });
  if (await isIdDeletedInServer(item.id)) {
    return res.status(410).json({ error: "Deleted", id: item.id });
  }
  const store = getCachedData();
  if (!Array.isArray(store.bitacora)) store.bitacora = [];

  const actor = await resolveRequestActorServer(req);
  const idx = store.bitacora.findIndex((b: any) => b && b.id === item.id);
  const existing = idx >= 0 ? store.bitacora[idx] : (pgPool ? await pgGet('bitacora_tecnica', item.id) : null);

  if (existing && (!actor || !isAdminUserServer(actor))) {
    return res.status(403).json({
      error: "Solo un Administrador puede editar registros existentes en la Bitácora."
    });
  }

  const bogotaNow = getBogotaNowFullServer();
  const rawInputPhotos = mergeUniquePhotosServer(item.photos, item.photoUrl);
  const storedPhotos = await persistInlinePhotoListToStoredFilesServer(`bit-${item.id}`, rawInputPhotos);

  let savedEntry: any;
  if (existing) {
    const mergedPhotos = mergeUniquePhotosServer(existing.photos, existing.photoUrl, storedPhotos);
    savedEntry = {
      ...existing,
      ...item,
      ...(mergedPhotos.length > 0 ? { photos: mergedPhotos, photoUrl: mergedPhotos[mergedPhotos.length - 1] } : {}),
      updatedAt: monotonicUpdatedAt(existing, item.updatedAt),
      updatedBy: actor?.displayName || actor?.name || item.updatedBy
    };
  } else {
    savedEntry = {
      ...item,
      date: bogotaNow.date,
      time: bogotaNow.time,
      shift: bogotaNow.shift,
      technicianId: actor?.id || item.technicianId,
      technicianName: actor?.displayName || actor?.name || item.technicianName || 'Técnico de Turno',
      photos: storedPhotos,
      ...(storedPhotos.length > 0 ? { photoUrl: storedPhotos[storedPhotos.length - 1] } : {}),
      createdAt: item.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
  }

  const pgOk = await pgUpsert('bitacora_tecnica', savedEntry.id, savedEntry, false);
  if (pgPool && !pgOk) {
    return res.status(503).json({ error: "PostgreSQL save failed for bitacora entry" });
  }

  if (idx >= 0) store.bitacora[idx] = savedEntry;
  else store.bitacora.unshift(savedEntry);
  scheduleSaveToDisk();

  const clientId = req.headers['x-client-id'] || null;
  broadcastSse({ type: 'bitacora_updated', entry: savedEntry, clientId, time: Date.now() });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ success: true, entry: savedEntry });
});

app.post("/api/bitacora/:id/comments", async (req, res) => {
  const { id } = req.params;
  if (!id) return res.status(400).json({ error: "Bitacora ID is required" });
  if (await isIdDeletedInServer(id)) return res.status(410).json({ error: "Deleted", id });
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ error: "El comentario no puede estar vacío" });

  const actor = await resolveRequestActorServer(req);
  const store = getCachedData();
  if (!Array.isArray(store.bitacora)) store.bitacora = [];
  const idx = store.bitacora.findIndex((b: any) => b && b.id === id);
  const existing = idx >= 0 ? store.bitacora[idx] : (pgPool ? await pgGet('bitacora_tecnica', id) : null);
  if (!existing) return res.status(404).json({ error: "Registro de bitácora no encontrado" });

  const comment = {
    id: String(req.body?.id || `bcom-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`),
    userName: actor?.displayName || actor?.name || String(req.body?.userName || 'Técnico de Turno'),
    text,
    timestamp: String(req.body?.timestamp || new Date().toISOString())
  };
  const updatedEntry = {
    ...existing,
    comments: [...(Array.isArray(existing.comments) ? existing.comments : []), comment],
    updatedAt: monotonicUpdatedAt(existing)
  };
  const pgOk = await pgUpsert('bitacora_tecnica', id, updatedEntry, false);
  if (pgPool && !pgOk) return res.status(503).json({ error: "PostgreSQL save failed for comment" });

  if (idx >= 0) store.bitacora[idx] = updatedEntry;
  else store.bitacora.unshift(updatedEntry);
  scheduleSaveToDisk();

  const clientId = req.headers['x-client-id'] || null;
  broadcastSse({ type: 'bitacora_updated', entry: updatedEntry, clientId, time: Date.now() });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ success: true, entry: updatedEntry, comment });
});

const handleUpdateBitacoraRoute = async (req: express.Request, res: express.Response) => {
  const actor = await requireStrictAdminActorServer(req, res);
  if (!actor) return;
  const { id } = req.params;
  if (!id) return res.status(400).json({ error: "Bitacora ID is required" });
  if (await isIdDeletedInServer(id)) return res.status(410).json({ error: "Deleted", id });

  const store = getCachedData();
  if (!Array.isArray(store.bitacora)) store.bitacora = [];

  const idx = store.bitacora.findIndex((b: any) => b && b.id === id);
  const existing = (idx >= 0 ? store.bitacora[idx] : (pgPool ? await pgGet('bitacora_tecnica', id) : null)) || {};

  let nextPhotos: string[] = mergeUniquePhotosServer(existing.photos, existing.photoUrl);
  if (Array.isArray(req.body?.photos)) {
    nextPhotos = await persistInlinePhotoListToStoredFilesServer(`bit-${id}`, req.body.photos);
  } else if (req.body?.photoUrl !== undefined) {
    const incomingUrlPhotos = req.body.photoUrl ? await persistInlinePhotoListToStoredFilesServer(`bit-${id}`, [req.body.photoUrl]) : [];
    nextPhotos = mergeUniquePhotosServer(existing.photos, existing.photoUrl, incomingUrlPhotos);
  }

  const updatedEntry: any = {
    ...existing,
    ...(req.body || {}),
    id,
    photos: nextPhotos,
    updatedBy: req.body?.updatedBy || actor.displayName || actor.name || 'Administrador',
    updatedAt: monotonicUpdatedAt(existing, req.body?.updatedAt)
  };
  if (nextPhotos.length > 0) {
    updatedEntry.photoUrl = nextPhotos[nextPhotos.length - 1];
  } else {
    delete updatedEntry.photoUrl;
  }

  const pgOk = await pgUpsert('bitacora_tecnica', id, updatedEntry, false);
  if (pgPool && !pgOk) return res.status(503).json({ error: "PostgreSQL save failed for bitacora entry" });

  if (idx >= 0) store.bitacora[idx] = updatedEntry;
  else store.bitacora.unshift(updatedEntry);

  scheduleSaveToDisk();

  const clientId = req.headers['x-client-id'] || null;
  broadcastSse({ type: 'bitacora_updated', entry: updatedEntry, clientId, time: Date.now() });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ success: true, entry: updatedEntry });
};
app.put("/api/bitacora/:id", handleUpdateBitacoraRoute);
app.patch("/api/bitacora/:id", handleUpdateBitacoraRoute);

app.delete("/api/bitacora/:id", async (req, res) => {
  const actor = await requireStrictAdminActorServer(req, res);
  if (!actor) return;
  const { id } = req.params;
  if (!id) return res.status(400).json({ error: "Bitacora ID is required" });
  const clientId = req.headers['x-client-id'] || null;
  const delResult = await pgDelete('bitacora_tecnica', id);
  if (!delResult.ok) {
    return res.status(delResult.status).json({ error: delResult.error || "No se pudo eliminar el registro de Bitácora en PostgreSQL", id });
  }
  registerDeletion(id);
  const store = getCachedData();
  if (Array.isArray(store.bitacora)) {
    store.bitacora = store.bitacora.filter((b: any) => b && b.id !== id);
  }
  scheduleSaveToDisk();
  broadcastSse({ type: 'bitacora_deleted', bitacoraId: id, clientId, time: Date.now() });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ status: "deleted", id });
});

// Generic entity CRUD endpoints
// 1. Rounds
app.get("/api/rounds", async (_req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  const store = getCachedData();
  const deletedSet = await getAuthoritativeDeletedIdsSet();
  if (pgPool) {
    try {
      const q = await pgPool.query(
        `SELECT id, data FROM rounds ORDER BY COALESCE(NULLIF(REPLACE(SUBSTRING(COALESCE(data->>'date', '') FROM 1 FOR 10), '/', '-'), ''), '0000-00-00') DESC, COALESCE(NULLIF(data->>'time', ''), '00:00') DESC, updated_at DESC`
      );
      const pgRounds = (q.rows || [])
        .map((r: any) => (r && r.data && typeof r.data === 'object') ? { ...r.data, id: r.data.id || r.id } : null)
        .filter((r: any) => r && r.id && !deletedSet.has(r.id));
      sortRoundsDescendingInPlace(pgRounds);
      store.rounds = pgRounds;
      return res.json(pgRounds.map((r: any) => buildLiteRoundServer(r, false)));
    } catch (e) {
      console.warn("[PostgreSQL] Notice loading rounds from DB:", (e as any)?.message || e);
    }
  }
  const fallbackRounds = (store.rounds || []).filter((r: any) => r && r.id && !deletedSet.has(r.id));
  sortRoundsDescendingInPlace(fallbackRounds);
  res.json(fallbackRounds.map((r: any) => buildLiteRoundServer(r, false)));
});

// 2. Incidents
app.get("/api/incidents", async (_req, res) => {
  const store = getCachedData();
  if (pgPool) {
    try {
      const q = await pgPool.query('SELECT id, data FROM incidents ORDER BY updated_at DESC');
      const pgInc = (q.rows || []).map((r: any) => (r && r.data && typeof r.data === 'object') ? { ...r.data, id: r.data.id || r.id } : null).filter(Boolean);
      store.incidents = pgInc;
      return res.json(pgInc);
    } catch (e) {
      console.warn("[PostgreSQL] Notice loading incidents from DB:", (e as any)?.message || e);
    }
  }
  const deletedSet = new Set(store.deletedIds || []);
  res.json((store.incidents || []).filter((i: any) => i && i.id && !deletedSet.has(i.id)));
});
app.post("/api/incidents", async (req, res) => {
  const inc = req.body;
  if (!inc || !inc.id) return res.status(400).json({ error: "Invalid incident data" });
  if (await isIdDeletedInServer(inc.id) && !inc.forceRestore) {
    return res.status(410).json({ error: "Deleted", id: inc.id });
  }
  const store = getCachedData();
  if (!Array.isArray(store.incidents)) store.incidents = [];
  const idx = store.incidents.findIndex((i: any) => i.id === inc.id);
  if (idx >= 0) store.incidents[idx] = { ...store.incidents[idx], ...inc };
  else store.incidents.unshift(inc);
  await pgUpsert('incidents', inc.id, inc, Boolean(inc.forceRestore));
  scheduleSaveToDisk();
  const clientId = req.headers['x-client-id'] || null;
  broadcastSse({ type: 'incident_updated', incident: inc, clientId, time: Date.now() });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ status: "success", incident: inc });
});
const handleUpdateIncidentRoute = async (req: express.Request, res: express.Response) => {
  const { id } = req.params;
  if (!id) return res.status(400).json({ error: "Incident ID is required" });
  if (await isIdDeletedInServer(id)) return res.status(410).json({ error: "Deleted", id });
  const store = getCachedData();
  if (!Array.isArray(store.incidents)) store.incidents = [];
  const idx = store.incidents.findIndex((i: any) => i && i.id === id);
  const existing = idx >= 0 ? store.incidents[idx] : (pgPool ? await pgGet('incidents', id) : null);
  const inc = { ...(existing || {}), ...(req.body || {}), id, updatedAt: monotonicUpdatedAt(existing, req.body?.updatedAt) };
  const pgOk = await pgUpsert('incidents', id, inc, false);
  if (pgPool && !pgOk) return res.status(503).json({ error: "PostgreSQL save failed for incident" });
  if (idx >= 0) store.incidents[idx] = inc;
  else store.incidents.unshift(inc);
  scheduleSaveToDisk();
  const clientId = req.headers['x-client-id'] || null;
  broadcastSse({ type: 'incident_updated', incident: inc, clientId, time: Date.now() });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ status: "success", incident: inc });
};
app.put("/api/incidents/:id", handleUpdateIncidentRoute);
app.patch("/api/incidents/:id", handleUpdateIncidentRoute);

// 3. Requests
app.get("/api/requests", async (_req, res) => {
  const store = getCachedData();
  if (pgPool) {
    try {
      const q = await pgPool.query('SELECT id, data FROM requests ORDER BY updated_at DESC');
      const pgReq = (q.rows || []).map((r: any) => (r && r.data && typeof r.data === 'object') ? { ...r.data, id: r.data.id || r.id } : null).filter(Boolean);
      store.requests = pgReq;
      return res.json(pgReq);
    } catch (e) {
      console.warn("[PostgreSQL] Notice loading requests from DB:", (e as any)?.message || e);
    }
  }
  const deletedSet = new Set(store.deletedIds || []);
  res.json((store.requests || []).filter((r: any) => r && r.id && !deletedSet.has(r.id)));
});
app.post("/api/requests", async (req, res) => {
  const rawItem = req.body;
  if (!rawItem || !rawItem.id) return res.status(400).json({ error: "Invalid request data" });
  const pushMeta = rawItem._pushMeta && typeof rawItem._pushMeta === 'object' ? rawItem._pushMeta : null;
  const item: Record<string, any> = {};
  for (const k of Object.keys(rawItem)) {
    if (rawItem[k] !== undefined && k !== '_pushMeta' && k !== 'forceRestore') {
      item[k] = rawItem[k];
    }
  }
  const forceRestore = Boolean(rawItem.forceRestore);

  const store = getCachedData();
  if (!Array.isArray(store.requests)) store.requests = [];
  let savedReq: any = null;
  let wasExisting = false;

  if (pgPool) {
    const client = await pgPool.connect();
    try {
      await client.query('BEGIN');
      if (!forceRestore) {
        const delCheck = await client.query('SELECT 1 FROM deleted_ids WHERE id = $1 LIMIT 1', [rawItem.id]);
        if (delCheck.rows && delCheck.rows.length > 0) {
          await client.query('ROLLBACK');
          return res.status(410).json({ error: "Deleted", id: rawItem.id });
        }
      } else {
        await client.query('DELETE FROM deleted_ids WHERE id = $1', [rawItem.id]);
        unregisterDeletion(rawItem.id);
      }
      const existingRes = await client.query('SELECT data FROM requests WHERE id = $1 FOR UPDATE', [rawItem.id]);
      const idx = store.requests.findIndex((r: any) => r.id === rawItem.id);
      const existing = existingRes.rows[0]?.data || (idx >= 0 ? store.requests[idx] : null);
      wasExisting = Boolean(existing);
      savedReq = { ...(existing || {}), ...item, id: rawItem.id, updatedAt: monotonicUpdatedAt(existing, item.updatedAt) };
      await client.query(
        `INSERT INTO requests (id, data, status, updated_at)
         VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
         ON CONFLICT (id)
         DO UPDATE SET data = EXCLUDED.data, status = EXCLUDED.status, updated_at = CURRENT_TIMESTAMP`,
        [savedReq.id, JSON.stringify(savedReq), savedReq.status ? String(savedReq.status) : 'pendiente']
      );
      await client.query('COMMIT');
    } catch (txErr: any) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[PostgreSQL ROLLBACK] Error en POST /api/requests:', txErr?.message || txErr);
      return res.status(503).json({ error: "PostgreSQL save failed" });
    } finally {
      client.release();
    }
  } else {
    if (await isIdDeletedInServer(rawItem.id) && !forceRestore) {
      return res.status(410).json({ error: "Deleted", id: rawItem.id });
    }
    if (forceRestore) unregisterDeletion(rawItem.id);
    const idx = store.requests.findIndex((r: any) => r.id === rawItem.id);
    const existing = idx >= 0 ? store.requests[idx] : null;
    wasExisting = Boolean(existing);
    savedReq = { ...(existing || {}), ...item, id: rawItem.id, updatedAt: monotonicUpdatedAt(existing, item.updatedAt) };
  }

  const idx = store.requests.findIndex((r: any) => r.id === savedReq.id);
  if (idx >= 0) store.requests[idx] = savedReq;
  else store.requests.unshift(savedReq);
  scheduleSaveToDisk();

  const clientId = req.headers['x-client-id'] || null;
  broadcastSse({ type: 'request_updated', request: savedReq, clientId, time: Date.now() });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });

  const actor = await resolveRequestActorServer(req);
  const excludeActorId = pushMeta?.excludeUserId || actor?.id || savedReq.requestedById || undefined;
  const notifTitle = pushMeta?.title || `🛎️ Nueva Solicitud: ${savedReq.title}`;
  const notifBody = pushMeta?.body || `${savedReq.requestedBy || 'Hotel'}${savedReq.location ? ` (${savedReq.location})` : ''} • Prioridad: ${(savedReq.priority || 'media').toUpperCase()}`;

  if (!wasExisting) {
    setImmediate(async () => {
      try {
        const targetIds = new Set<string>(await getAdminUserIdsServer(excludeActorId));
        if (savedReq.assignedToId) targetIds.add(String(savedReq.assignedToId));
        if (savedReq.assignedTo) {
          const allUsers = await getAllUsersAuthoritativeServer();
          const assignNorm = normalizeExactFullNameServer(savedReq.assignedTo);
          for (const u of allUsers) {
            if (!u || !u.id) continue;
            const uName = normalizeExactFullNameServer(u.displayName || u.name);
            const uDept = normalizeExactFullNameServer(u.department);
            if ((assignNorm && uName === assignNorm) || uDept === 'mantenimiento' || uDept === 'ingenieria') {
              targetIds.add(String(u.id));
            }
          }
        }
        if (excludeActorId) targetIds.delete(String(excludeActorId));
        if (targetIds.size > 0) {
          await createNotificationsForUsersServer({
            userIds: Array.from(targetIds),
            type: 'request_created',
            title: notifTitle,
            message: notifBody,
            referenceId: savedReq.id,
            sseClientId: clientId
          });
        }
      } catch (e) {
        console.warn('[Async request created notification warning]:', (e as any)?.message || e);
      }
    });
  }

  if (pushMeta?.skipPush !== true) {
    dispatchPushNotificationServer({
      category: 'solicitudes',
      title: notifTitle,
      body: notifBody,
      url: sanitizeRelativePushUrlServer(pushMeta?.url || '/?tab=solicitudes', '/?tab=solicitudes'),
      tag: pushMeta?.tag || `req-new-${savedReq.id}`,
      targetUserId: pushMeta?.targetUserId || savedReq.assignedToId,
      targetDepartment: pushMeta?.targetDepartment || savedReq.assignedTo,
      excludeUserId: excludeActorId,
      excludeEmail: pushMeta?.excludeEmail,
      excludeEndpoint: pushMeta?.excludeEndpoint,
      data: savedReq
    }).catch((err) => console.warn('[Push post-COMMIT request error]:', err));
  }

  res.json({ status: "success", request: savedReq });
});

const handleUpdateRequestRoute = async (req: express.Request, res: express.Response) => {
  const { id } = req.params;
  if (!id) return res.status(400).json({ error: "Request ID is required" });
  const rawBody = req.body || {};
  const pushMeta = rawBody._pushMeta && typeof rawBody._pushMeta === 'object' ? rawBody._pushMeta : null;
  const cleanUpdates: Record<string, any> = {};
  for (const k of Object.keys(rawBody)) {
    if (rawBody[k] !== undefined && k !== '_pushMeta') {
      cleanUpdates[k] = rawBody[k];
    }
  }

  const store = getCachedData();
  if (!Array.isArray(store.requests)) store.requests = [];
  let item: any = null;
  let prevStatus: any = undefined;

  if (pgPool) {
    const client = await pgPool.connect();
    try {
      await client.query('BEGIN');
      const delCheck = await client.query('SELECT 1 FROM deleted_ids WHERE id = $1 LIMIT 1', [id]);
      if (delCheck.rows && delCheck.rows.length > 0) {
        await client.query('ROLLBACK');
        return res.status(410).json({ error: "Deleted", id });
      }
      const existingRes = await client.query('SELECT data FROM requests WHERE id = $1 FOR UPDATE', [id]);
      const idx = store.requests.findIndex((r: any) => r && r.id === id);
      const existing = existingRes.rows[0]?.data || (idx >= 0 ? store.requests[idx] : null);
      prevStatus = existing?.status;
      item = { ...(existing || {}), ...cleanUpdates, id, updatedAt: monotonicUpdatedAt(existing, cleanUpdates.updatedAt) };
      await client.query(
        `INSERT INTO requests (id, data, status, updated_at)
         VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
         ON CONFLICT (id)
         DO UPDATE SET data = EXCLUDED.data, status = EXCLUDED.status, updated_at = CURRENT_TIMESTAMP`,
        [id, JSON.stringify(item), item.status ? String(item.status) : 'pendiente']
      );
      await client.query('COMMIT');
    } catch (txErr: any) {
      await client.query('ROLLBACK').catch(() => {});
      console.error(`[PostgreSQL ROLLBACK] Error updating request ${id}:`, txErr?.message || txErr);
      return res.status(503).json({ error: "PostgreSQL save failed" });
    } finally {
      client.release();
    }
  } else {
    if (await isIdDeletedInServer(id)) return res.status(410).json({ error: "Deleted", id });
    const idx = store.requests.findIndex((r: any) => r && r.id === id);
    const existing = idx >= 0 ? store.requests[idx] : null;
    prevStatus = existing?.status;
    item = { ...(existing || {}), ...cleanUpdates, id, updatedAt: monotonicUpdatedAt(existing, cleanUpdates.updatedAt) };
  }

  const idx = store.requests.findIndex((r: any) => r && r.id === id);
  if (idx >= 0) store.requests[idx] = item;
  else store.requests.unshift(item);
  scheduleSaveToDisk();

  const clientId = req.headers['x-client-id'] || null;
  broadcastSse({ type: 'request_updated', request: item, clientId, time: Date.now() });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });

  const actor = await resolveRequestActorServer(req);
  const excludeActorId = pushMeta?.excludeUserId || actor?.id || undefined;
  const statusChanged = prevStatus !== undefined && prevStatus !== item.status;
  const notifTitle = pushMeta?.title || `🛎️ Actualización de Solicitud: ${item.title}`;
  const notifBody = pushMeta?.body || `Estado: ${item.status}${item.location ? ` • ${item.location}` : ''}`;

  if (statusChanged) {
    setImmediate(async () => {
      try {
        const targetIds = new Set<string>(await getAdminUserIdsServer(excludeActorId));
        if (item.requestedById) targetIds.add(String(item.requestedById));
        if (item.requestedBy) {
          const allUsers = await getAllUsersAuthoritativeServer();
          const reqNameNorm = normalizeExactFullNameServer(item.requestedBy);
          for (const u of allUsers) {
            if (u && u.id && reqNameNorm && normalizeExactFullNameServer(u.displayName || u.name) === reqNameNorm) {
              targetIds.add(String(u.id));
            }
          }
        }
        if (excludeActorId) targetIds.delete(String(excludeActorId));
        if (targetIds.size > 0) {
          await createNotificationsForUsersServer({
            userIds: Array.from(targetIds),
            type: 'request_updated',
            title: notifTitle,
            message: notifBody,
            referenceId: id,
            sseClientId: clientId
          });
        }
      } catch (e) {
        console.warn('[Async request update notification warning]:', (e as any)?.message || e);
      }
    });
  }

  if (pushMeta?.skipPush !== true && (pushMeta || statusChanged)) {
    dispatchPushNotificationServer({
      category: 'solicitudes',
      title: notifTitle,
      body: notifBody,
      url: sanitizeRelativePushUrlServer(pushMeta?.url || '/?tab=solicitudes', '/?tab=solicitudes'),
      tag: pushMeta?.tag || `req-update-${id}-${Date.now()}`,
      targetUserId: pushMeta?.targetUserId || item.requestedById,
      targetDepartment: pushMeta?.targetDepartment || item.department,
      excludeUserId: excludeActorId,
      excludeEmail: pushMeta?.excludeEmail,
      excludeEndpoint: pushMeta?.excludeEndpoint,
      data: item
    }).catch((err) => console.warn('[Push post-COMMIT request update error]:', err));
  }

  res.json({ status: "success", request: item });
};
app.put("/api/requests/:id", handleUpdateRequestRoute);
app.patch("/api/requests/:id", handleUpdateRequestRoute);

// 4. Tasks
app.get("/api/tasks", async (req, res) => {
  const store = getCachedData();
  const reqUserId = String(req.query.userId || req.headers['x-user-id'] || '').trim();
  const resolvedU = reqUserId ? await resolveAuthoritativeUserServer(reqUserId) : null;
  const scopedNonAdminUser = resolvedU && !isAdminOrSupervisorServer(resolvedU) ? resolvedU : null;

  if (pgPool) {
    try {
      const q = scopedNonAdminUser
        ? (() => {
            const uId = String(scopedNonAdminUser.id || '');
            const exactRawName = normalizeExactFullNameServer(scopedNonAdminUser.displayName || scopedNonAdminUser.name);
            return pgPool.query(
              `SELECT id, data FROM tasks
               WHERE assigned_to_ids @> $1::jsonb
                  OR (data->>'assignedToId') = $2
                  OR (data->>'createdById') = $2
                  OR (
                    COALESCE(data->>'createdById', '') = ''
                    AND $3 <> ''
                    AND LOWER(REGEXP_REPLACE(TRIM(TRANSLATE(COALESCE(data->>'createdByName', ''), 'áéíóúÁÉÍÓÚüÜñÑ', 'aeiouAEIOUuUnN')), '\\s+', ' ', 'g')) = $3
                  )
                  OR (
                    $3 <> '' AND (
                      EXISTS (
                        SELECT 1 FROM jsonb_array_elements_text(COALESCE(assigned_to_names, '[]'::jsonb)) AS nm
                        WHERE LOWER(REGEXP_REPLACE(TRIM(TRANSLATE(nm, 'áéíóúÁÉÍÓÚüÜñÑ', 'aeiouAEIOUuUnN')), '\\s+', ' ', 'g')) = $3
                      )
                      OR LOWER(REGEXP_REPLACE(TRIM(TRANSLATE(COALESCE(data->>'assignedToName', ''), 'áéíóúÁÉÍÓÚüÜñÑ', 'aeiouAEIOUuUnN')), '\\s+', ' ', 'g')) = $3
                      OR (
                        COALESCE(data->>'assignedToName', '') LIKE '%,%'
                        AND EXISTS (
                          SELECT 1 FROM regexp_split_to_table(COALESCE(data->>'assignedToName', ''), ',') AS part
                          WHERE LOWER(REGEXP_REPLACE(TRIM(TRANSLATE(part, 'áéíóúÁÉÍÓÚüÜñÑ', 'aeiouAEIOUuUnN')), '\\s+', ' ', 'g')) = $3
                        )
                      )
                    )
                  )
                  OR (
                    jsonb_array_length(COALESCE(assigned_to_ids, '[]'::jsonb)) = 0
                    AND (
                      jsonb_array_length(COALESCE(assigned_to_names, '[]'::jsonb)) = 0
                      OR EXISTS (
                        SELECT 1 FROM jsonb_array_elements_text(COALESCE(assigned_to_names, '[]'::jsonb)) AS nm
                        WHERE LOWER(TRIM(nm)) IN ('todo el equipo', 'todo el equipo (general)', 'todos', 'general', 'sin asignar', 'mantenimiento', 'tecnico', 'tecnicos')
                      )
                    )
                    AND (
                      COALESCE(TRIM(data->>'assignedToName'), '') = ''
                      OR LOWER(TRIM(data->>'assignedToName')) IN ('todo el equipo', 'todo el equipo (general)', 'todos', 'general', 'sin asignar', 'mantenimiento', 'tecnico', 'tecnicos')
                    )
                  )
               ORDER BY updated_at DESC`,
              [JSON.stringify([uId]), uId, exactRawName]
            );
          })()
        : pgPool.query('SELECT id, data FROM tasks ORDER BY updated_at DESC');

      const qRes = await q;
      const pgTasks = (qRes.rows || [])
        .map((r: any) => (r && r.data && typeof r.data === 'object') ? stripHeavyTaskDataUrisServer(normalizeTaskAssigneesServer({ ...r.data, id: r.data.id || r.id })) : null)
        .filter(Boolean);
      if (!scopedNonAdminUser) {
        store.tasks = pgTasks;
        return res.json(pgTasks);
      }
      return res.json(pgTasks.filter((t: any) => isTaskVisibleToUserServer(t, scopedNonAdminUser)));
    } catch (e) {
      console.warn("[PostgreSQL] Notice loading tasks from DB:", (e as any)?.message || e);
    }
  }
  const deletedSet = new Set(store.deletedIds || []);
  const allMem = (store.tasks || []).filter((t: any) => t && t.id && !deletedSet.has(t.id)).map((t: any) => stripHeavyTaskDataUrisServer(normalizeTaskAssigneesServer(t)));
  res.json(scopedNonAdminUser ? allMem.filter((t: any) => isTaskVisibleToUserServer(t, scopedNonAdminUser)) : allMem);
});

function getBogotaDateTimeNowServer(): { dateStr: string; timeStr: string } {
  try {
    const d = new Date();
    const dateFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit' });
    const timeFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Bogota', hour: '2-digit', minute: '2-digit', hour12: false });
    return { dateStr: dateFmt.format(d), timeStr: timeFmt.format(d).slice(0, 5) };
  } catch {
    const d = new Date();
    return {
      dateStr: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
      timeStr: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    };
  }
}

function getBogotaDateTimeFromIsoServer(iso?: string | null): { dateStr: string; timeStr: string } | null {
  if (!iso) return null;
  try {
    const raw = String(iso).trim();
    const d = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(raw) ? raw.replace(' ', 'T') : raw);
    if (isNaN(d.getTime())) return null;
    const dateFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit' });
    const timeFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Bogota', hour: '2-digit', minute: '2-digit', hour12: false });
    return { dateStr: dateFmt.format(d), timeStr: timeFmt.format(d).slice(0, 5) };
  } catch {
    return null;
  }
}

function isTaskCurrentlyOverdueServer(task: any, todayStr: string, nowTimeStr: string): boolean {
  if (!task || task.status === 'completada' || task.status === 'cancelada') return false;
  const dueDate = String(task.dueDate || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) return false;
  if (dueDate < todayStr) return true;
  if (dueDate === todayStr) {
    const dueTime = String(task.dueTime || '').trim();
    if (/^\d{2}:\d{2}/.test(dueTime) && dueTime.slice(0, 5) < nowTimeStr) return true;
  }
  return false;
}

function wasTaskCompletedLateServer(task: any): boolean {
  if (!task || task.status !== 'completada') return false;
  const dueDate = String(task.dueDate || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) return false;
  const completedLocal = getBogotaDateTimeFromIsoServer(task.completedAt);
  if (!completedLocal) return false;
  if (completedLocal.dateStr > dueDate) return true;
  if (completedLocal.dateStr === dueDate) {
    const dueTime = String(task.dueTime || '').trim();
    if (/^\d{2}:\d{2}/.test(dueTime) && completedLocal.timeStr > dueTime.slice(0, 5)) return true;
  }
  return false;
}

app.get("/api/tasks/stats", async (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  const startDate = String(req.query.startDate || '').trim();
  const endDate = String(req.query.endDate || '').trim();
  const filterUserId = String(req.query.userId || '').trim();
  const filterTechnician = String(req.query.technician || '').trim();
  const filterStatus = String(req.query.status || '').trim();
  const filterPriority = String(req.query.priority || '').trim();
  const overdueOnly = req.query.overdueOnly === 'true' || req.query.overdueOnly === '1';
  const requesterUserId = String(req.query.requesterUserId || req.headers['x-user-id'] || '').trim();

  const resolvedRequester = requesterUserId ? await resolveAuthoritativeUserServer(requesterUserId) : null;
  const scopedNonAdminUser = resolvedRequester && !isAdminOrSupervisorServer(resolvedRequester) ? resolvedRequester : null;

  let allTasks: any[] = [];
  let allAuditLogs: any[] = [];
  const allUsers = await getAllUsersAuthoritativeServer();
  const configuredTechs = await getAuthoritativeTeamTechniciansFromSettingsServer();
  const deletedSet = await getAuthoritativeDeletedIdsSet();

  if (pgPool) {
    try {
      const [tQ, lQ] = await Promise.all([
        pgPool.query(`SELECT id, data FROM tasks ORDER BY updated_at DESC`),
        pgPool.query(`SELECT id, task_id, user_id, user_name, action, details, created_at FROM task_audit_logs ORDER BY created_at DESC LIMIT 1500`)
      ]);
      allTasks = (tQ.rows || [])
        .map((r: any) => (r?.data && typeof r.data === 'object' ? stripHeavyTaskDataUrisServer(normalizeTaskAssigneesServer({ ...r.data, id: r.data.id || r.id })) : null))
        .filter((t: any) => t && !deletedSet.has(t.id));
      allAuditLogs = (lQ.rows || []).map((r: any) => ({
        id: r.id,
        taskId: r.task_id,
        userId: r.user_id,
        userName: r.user_name,
        action: r.action,
        details: r.details || {},
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : ''
      }));
    } catch (err) {
      console.warn('[PostgreSQL] Notice computing /api/tasks/stats:', (err as any)?.message || err);
    }
  } else {
    const store = getCachedData();
    allTasks = (store.tasks || []).filter((t: any) => t && t.id && !deletedSet.has(t.id)).map((t: any) => stripHeavyTaskDataUrisServer(normalizeTaskAssigneesServer(t)));
    allAuditLogs = Array.isArray(store.taskAuditLogs) ? store.taskAuditLogs : [];
  }

  if (scopedNonAdminUser) {
    allTasks = allTasks.filter((t: any) => isTaskVisibleToUserServer(t, scopedNonAdminUser));
  }

  const { dateStr: todayStr, timeStr: nowTimeStr } = getBogotaDateTimeNowServer();
  const filterTechNorm = normalizeExactFullNameServer(filterTechnician);

  const filteredTasks = allTasks.filter((t: any) => {
    const refDate = String(t.dueDate || (getBogotaDateTimeFromIsoServer(t.createdAt)?.dateStr || '')).trim();
    if (startDate && refDate && refDate < startDate) return false;
    if (endDate && refDate && refDate > endDate) return false;
    if (filterStatus && filterStatus !== 'all' && t.status !== filterStatus) return false;
    if (filterPriority && filterPriority !== 'all' && t.priority !== filterPriority) return false;

    const isOverdueActive = isTaskCurrentlyOverdueServer(t, todayStr, nowTimeStr);
    const isCompletedLate = wasTaskCompletedLateServer(t);
    if (overdueOnly && !isOverdueActive && !isCompletedLate) return false;

    if (filterUserId || filterTechNorm) {
      const ids = Array.isArray(t.assignedToIds) ? t.assignedToIds : [];
      const names = (Array.isArray(t.assignedToNames) ? t.assignedToNames : []).map((n: string) => normalizeExactFullNameServer(n));
      const matchId = filterUserId && (ids.includes(filterUserId) || t.assignedToId === filterUserId);
      const matchName = filterTechNorm && (names.includes(filterTechNorm) || normalizeExactFullNameServer(t.assignedToName) === filterTechNorm);
      if (!matchId && !matchName) return false;
    }
    return true;
  });

  const reopenEventsByTaskId = new Map<string, number>();
  for (const log of allAuditLogs) {
    if (log.action === 'reabierta' && log.taskId) {
      reopenEventsByTaskId.set(log.taskId, (reopenEventsByTaskId.get(log.taskId) || 0) + 1);
    }
  }

  const filteredTaskIds = new Set(filteredTasks.map((t: any) => t.id));
  const taskMapById = new Map(filteredTasks.map((t: any) => [t.id, t]));

  const summary = {
    total: filteredTasks.length,
    pendientes: 0,
    enProgreso: 0,
    completadas: 0,
    reabiertas: 0,
    vencidasActivas: 0,
    completadasConRetraso: 0,
    vencidasTotal: 0,
    byPriority: { urgente: 0, alta: 0, media: 0, baja: 0 }
  };

  type PersonBucket = {
    key: string;
    userId: string;
    name: string;
    role: string;
    totalAssigned: number;
    pendientes: number;
    enProgreso: number;
    completadas: number;
    reabiertas: number;
    vencidasActivas: number;
    completadasConRetraso: number;
    vencidasTotal: number;
    urgente: number;
    alta: number;
    media: number;
    baja: number;
    taskIds: string[];
  };

  const personBuckets = new Map<string, PersonBucket>();
  const ensureBucket = (key: string, userId: string, name: string, role: string): PersonBucket => {
    let b = personBuckets.get(key);
    if (!b) {
      b = {
        key,
        userId,
        name,
        role,
        totalAssigned: 0,
        pendientes: 0,
        enProgreso: 0,
        completadas: 0,
        reabiertas: 0,
        vencidasActivas: 0,
        completadasConRetraso: 0,
        vencidasTotal: 0,
        urgente: 0,
        alta: 0,
        media: 0,
        baja: 0,
        taskIds: []
      };
      personBuckets.set(key, b);
    }
    return b;
  };

  // C2: Seed buckets EXCLUSIVELY from Configuraciones (settings.technicians), never login-only users
  const configuredKeys = new Set<string>(configuredTechs.map((c) => normalizeExactFullNameServer(c.name)).filter(Boolean));
  if (!scopedNonAdminUser && !filterUserId && !filterTechNorm) {
    for (const c of configuredTechs) {
      const norm = normalizeExactFullNameServer(c.name);
      if (!norm) continue;
      const matchedUser = allUsers.find((u: any) => u && normalizeExactFullNameServer(u.displayName || u.name) === norm);
      ensureBucket(norm, String(matchedUser?.id || c.id || norm), c.name, String(matchedUser?.role || c.role || 'técnico'));
    }
  }

  for (const t of filteredTasks) {
    if (t.status === 'pendiente') summary.pendientes += 1;
    else if (t.status === 'en_progreso') summary.enProgreso += 1;
    else if (t.status === 'completada') summary.completadas += 1;

    const reopenCount = reopenEventsByTaskId.get(t.id) || (t.reopenedAt ? 1 : 0);
    summary.reabiertas += reopenCount;

    const isOverdueActive = isTaskCurrentlyOverdueServer(t, todayStr, nowTimeStr);
    const isLate = wasTaskCompletedLateServer(t);
    if (isOverdueActive) summary.vencidasActivas += 1;
    if (isLate) summary.completadasConRetraso += 1;
    if (isOverdueActive || isLate) summary.vencidasTotal += 1;

    if (t.priority === 'urgente') summary.byPriority.urgente += 1;
    else if (t.priority === 'alta') summary.byPriority.alta += 1;
    else if (t.priority === 'media') summary.byPriority.media += 1;
    else if (t.priority === 'baja') summary.byPriority.baja += 1;

    // Resolve assignees for per-person attribution (prioritizing Configuraciones names)
    const assigneeEntries: Array<{ key: string; userId: string; name: string; role: string }> = [];
    const seenPersonKey = new Set<string>();
    const tIds = Array.isArray(t.assignedToIds) ? t.assignedToIds : [];
    const tNames = Array.isArray(t.assignedToNames) ? t.assignedToNames : [];

    for (const nm of tNames) {
      if (!nm || isGeneralTeamLabelServer(nm)) continue;
      const pKey = normalizeExactFullNameServer(nm);
      if (!pKey || pKey === 'alonso supervisor' || seenPersonKey.has(pKey)) continue;
      const cfgMatch = configuredTechs.find((c) => normalizeExactFullNameServer(c.name) === pKey);
      const matched = allUsers.find((u: any) => u && normalizeExactFullNameServer(u.displayName || u.name) === pKey);
      seenPersonKey.add(pKey);
      assigneeEntries.push({
        key: pKey,
        userId: String(matched?.id || cfgMatch?.id || pKey),
        name: String(cfgMatch?.name || matched?.displayName || nm).trim(),
        role: String(matched?.role || cfgMatch?.role || 'técnico')
      });
    }
    for (const uid of tIds) {
      const matched = allUsers.find((u: any) => u && u.id === uid);
      const disp = matched ? String(matched.displayName || matched.name || uid).trim() : String(uid);
      const pKey = normalizeExactFullNameServer(disp) || String(uid);
      if (pKey === 'alonso supervisor' || seenPersonKey.has(pKey)) continue;
      if (configuredKeys.size === 0 || configuredKeys.has(pKey)) {
        seenPersonKey.add(pKey);
        assigneeEntries.push({ key: pKey, userId: String(uid), name: disp, role: String(matched?.role || 'técnico') });
      }
    }
    if (assigneeEntries.length === 0) {
      assigneeEntries.push({ key: 'todo_el_equipo', userId: 'general', name: 'Todo el equipo (General)', role: 'equipo' });
    }

    for (const entry of assigneeEntries) {
      if (filterUserId && entry.userId !== filterUserId) continue;
      if (filterTechNorm && entry.key !== filterTechNorm) continue;
      const b = ensureBucket(entry.key, entry.userId, entry.name, entry.role);
      b.totalAssigned += 1;
      b.taskIds.push(t.id);
      if (t.status === 'pendiente') b.pendientes += 1;
      else if (t.status === 'en_progreso') b.enProgreso += 1;
      else if (t.status === 'completada') b.completadas += 1;
      b.reabiertas += reopenCount;
      if (isOverdueActive) b.vencidasActivas += 1;
      if (isLate) b.completadasConRetraso += 1;
      if (isOverdueActive || isLate) b.vencidasTotal += 1;
      if (t.priority === 'urgente') b.urgente += 1;
      else if (t.priority === 'alta') b.alta += 1;
      else if (t.priority === 'media') b.media += 1;
      else if (t.priority === 'baja') b.baja += 1;
    }
  }

  const byPerson = Array.from(personBuckets.values())
    .filter((b) => (configuredKeys.size === 0 || configuredKeys.has(b.key) || b.totalAssigned > 0) && (b.totalAssigned > 0 || (!filterStatus && !filterPriority && !overdueOnly && !filterUserId && !filterTechNorm && b.key !== 'todo_el_equipo')))
    .sort((a, b) => b.totalAssigned - a.totalAssigned || b.vencidasTotal - a.vencidasTotal || a.name.localeCompare(b.name));

  const enrichedLogs = allAuditLogs
    .filter((l: any) => filteredTaskIds.has(l.taskId))
    .slice(0, 120)
    .map((l: any) => {
      const taskObj = taskMapById.get(l.taskId);
      return {
        ...l,
        taskTitle: taskObj?.title || 'Tarea',
        taskArea: taskObj?.area || '',
        taskPriority: taskObj?.priority || 'media',
        taskStatus: taskObj?.status || ''
      };
    });

  res.json({
    generatedAt: new Date().toISOString(),
    todayStr,
    summary,
    byPerson,
    auditLogs: enrichedLogs
  });
});

app.get("/api/tasks/:id/audit-logs", async (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  const { id } = req.params;
  if (pgPool) {
    try {
      const q = await pgPool.query(
        `SELECT id, task_id, user_id, user_name, action, details, created_at
         FROM task_audit_logs
         WHERE task_id = $1
         ORDER BY created_at DESC`,
        [id]
      );
      const logs = (q.rows || []).map((r: any) => ({
        id: r.id,
        taskId: r.task_id,
        userId: r.user_id,
        userName: r.user_name,
        action: r.action,
        details: r.details || {},
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : ''
      }));
      return res.json({ logs });
    } catch (err) {
      console.warn('[PostgreSQL] Error loading task_audit_logs:', (err as any)?.message || err);
    }
  }
  const store = getCachedData();
  const logs = (store.taskAuditLogs || []).filter((l: any) => l && l.taskId === id);
  res.json({ logs });
});

async function executeTaskMutationServer(params: {
  id: string;
  rawBody: Record<string, any>;
  forcedAction?: 'start' | 'close' | 'reopen' | 'postpone';
  actorId?: string | null;
  actorName?: string | null;
  clientId?: any;
}): Promise<{ ok: boolean; status: number; error?: string; task?: any }> {
  const { id, rawBody, forcedAction, clientId } = params;
  const pushMeta = rawBody._pushMeta && typeof rawBody._pushMeta === 'object' ? rawBody._pushMeta : null;
  const cleanUpdates: Record<string, any> = {};
  for (const k of Object.keys(rawBody)) {
    if (rawBody[k] !== undefined && k !== '_pushMeta' && k !== 'actorId' && k !== 'actorName' && k !== 'reopened') {
      cleanUpdates[k] = rawBody[k];
    }
  }

  const store = getCachedData();
  if (!Array.isArray(store.tasks)) store.tasks = [];

  const applyTaskMutation = async (existing: any, dbClient?: pg.PoolClient) => {
    const prevStatus = existing?.status || 'pendiente';
    const wasCompleted = prevStatus === 'completada';
    const isReopenRequest =
      forcedAction === 'reopen' ||
      rawBody.reopened === true ||
      cleanUpdates.completedAt === null ||
      (wasCompleted && cleanUpdates.status === 'en_progreso');

    const nowIso = new Date().toISOString();
    const actorName = String(
      params.actorName ||
      rawBody.actorName ||
      cleanUpdates.completedBy ||
      cleanUpdates.reopenedBy ||
      existing?.assignedToName ||
      'Usuario'
    ).trim();
    const actorId = params.actorId || rawBody.actorId || null;

    if (Array.isArray(cleanUpdates.photos) && cleanUpdates.photos.some((p: any) => typeof p === 'string' && p.startsWith('data:image/'))) {
      cleanUpdates.photos = await persistInlinePhotoListToStoredFilesServer(`task-${id}-init`, cleanUpdates.photos, dbClient);
    }
    if (Array.isArray(cleanUpdates.completionPhotos) && cleanUpdates.completionPhotos.some((p: any) => typeof p === 'string' && p.startsWith('data:image/'))) {
      cleanUpdates.completionPhotos = await persistInlinePhotoListToStoredFilesServer(`task-${id}-close`, cleanUpdates.completionPhotos, dbClient);
    }
    if (Array.isArray(cleanUpdates.comments)) {
      const persistedComments = [];
      for (const c of cleanUpdates.comments) {
        if (c && Array.isArray(c.photos) && c.photos.some((p: any) => typeof p === 'string' && p.startsWith('data:image/'))) {
          persistedComments.push({
            ...c,
            photos: await persistInlinePhotoListToStoredFilesServer(`task-${id}-cmt`, c.photos, dbClient)
          });
        } else {
          persistedComments.push(c);
        }
      }
      cleanUpdates.comments = persistedComments;
    }

    const mergedRaw: any = {
      ...(existing || {}),
      ...cleanUpdates,
      id,
      updatedAt: monotonicUpdatedAt(existing, cleanUpdates.updatedAt)
    };

    if (forcedAction === 'start' || (!wasCompleted && prevStatus === 'pendiente' && mergedRaw.status === 'en_progreso')) {
      mergedRaw.status = 'en_progreso';
      mergedRaw.startedAt = mergedRaw.startedAt || existing?.startedAt || nowIso;
    }

    if (forcedAction === 'close' || (!wasCompleted && mergedRaw.status === 'completada')) {
      const notesStr = String(mergedRaw.completionNotes || '').trim();
      const requiresPhotoOnClose = Boolean(mergedRaw.requirePhoto ?? existing?.requirePhoto);
      const photosArr = Array.isArray(mergedRaw.completionPhotos) ? mergedRaw.completionPhotos.filter((p: any) => typeof p === 'string' && p.trim()) : [];
      if (forcedAction === 'close') {
        if (!notesStr) {
          throw Object.assign(new Error('Debes ingresar un comentario técnico de cierre.'), { httpStatus: 400 });
        }
        if (requiresPhotoOnClose && photosArr.length === 0) {
          throw Object.assign(new Error('Esta tarea exige adjuntar evidencia fotográfica obligatoria para cerrar.'), { httpStatus: 400 });
        }
      }
      mergedRaw.status = 'completada';
      mergedRaw.completedAt = mergedRaw.completedAt || nowIso;
      mergedRaw.completedBy = mergedRaw.completedBy || actorName;
      mergedRaw.reviewStatus = 'pending_review';
      delete mergedRaw.reviewedById;
      delete mergedRaw.reviewedByName;
      delete mergedRaw.reviewedAt;
      delete mergedRaw.reviewComment;
    }

    if (isReopenRequest) {
      mergedRaw.status = 'en_progreso';
      mergedRaw.reopenedAt = nowIso;
      mergedRaw.reopenedBy = actorName;
      mergedRaw.startedAt = mergedRaw.startedAt || existing?.startedAt || nowIso;
      delete mergedRaw.completedAt;
      delete mergedRaw.completedBy;
    }

    if (forcedAction === 'postpone') {
      if (cleanUpdates.dueDate !== undefined) mergedRaw.dueDate = cleanUpdates.dueDate;
      if (cleanUpdates.dueTime !== undefined) mergedRaw.dueTime = cleanUpdates.dueTime;
    }

    const item = normalizeTaskAssigneesServer(mergedRaw);
    const prevAssigneeIds = new Set<string>(
      [
        ...(Array.isArray(existing?.assignedToIds) ? existing.assignedToIds : []),
        ...(existing?.assignedToId ? [existing.assignedToId] : [])
      ].map((x: any) => String(x || '').trim()).filter(Boolean)
    );
    const newlyAddedIds = (Array.isArray(item.assignedToIds) ? item.assignedToIds : [])
      .map((x: any) => String(x || '').trim())
      .filter((x: string) => x && !prevAssigneeIds.has(x) && (!actorId || x !== String(actorId).trim()));

    // Determine audit action + side effects
    const prevDueDate = String(existing?.dueDate || '').trim();
    const prevDueTime = String(existing?.dueTime || '').trim();
    const nextDueDate = String(item.dueDate || '').trim();
    const nextDueTime = String(item.dueTime || '').trim();
    const dueChanged = (nextDueDate !== prevDueDate || nextDueTime !== prevDueTime) && Boolean(nextDueDate);

    let auditAction: 'iniciada' | 'cerrada' | 'reabierta' | 'fecha_pospuesta' | 'editada' | null = null;
    const auditDetails: Record<string, any> = {};

    if (isReopenRequest) {
      auditAction = 'reabierta';
      auditDetails.oldStatus = prevStatus;
      auditDetails.newStatus = 'en_progreso';
      auditDetails.reason = rawBody.reason || 'Tarea reabierta para revisión';
    } else if (!wasCompleted && item.status === 'completada') {
      auditAction = 'cerrada';
      auditDetails.oldStatus = prevStatus;
      auditDetails.newStatus = 'completada';
      auditDetails.completionNotes = item.completionNotes || '';
      auditDetails.dueDate = item.dueDate || null;
      auditDetails.wasLate = wasTaskCompletedLateServer(item);
    } else if (prevStatus === 'pendiente' && item.status === 'en_progreso') {
      auditAction = 'iniciada';
      auditDetails.oldStatus = 'pendiente';
      auditDetails.newStatus = 'en_progreso';
    } else if (forcedAction === 'postpone' || (existing && dueChanged)) {
      auditAction = 'fecha_pospuesta';
      auditDetails.oldDueDate = prevDueDate || null;
      auditDetails.oldDueTime = prevDueTime || null;
      auditDetails.newDueDate = nextDueDate || null;
      auditDetails.newDueTime = nextDueTime || null;
      if (rawBody.reason) auditDetails.reason = rawBody.reason;
    } else if (existing && Object.keys(cleanUpdates).some((k) => k !== 'updatedAt')) {
      auditAction = 'editada';
      auditDetails.status = item.status;
      auditDetails.priority = item.priority;
    }

    return { item, existing, wasCompleted, isReopenRequest, dueChanged, newlyAddedIds, auditAction, auditDetails, actorId, actorName };
  };

  let resultData: Awaited<ReturnType<typeof applyTaskMutation>>;

  if (pgPool) {
    const client = await pgPool.connect();
    try {
      await client.query('BEGIN');
      const delCheck = await client.query('SELECT 1 FROM deleted_ids WHERE id = $1 LIMIT 1', [id]);
      if (delCheck.rows && delCheck.rows.length > 0) {
        await client.query('ROLLBACK');
        return { ok: false, status: 410, error: "Deleted" };
      }
      const existingRes = await client.query('SELECT data FROM tasks WHERE id = $1 FOR UPDATE', [id]);
      const idx = store.tasks.findIndex((t: any) => t && t.id === id);
      const existing = existingRes.rows[0]?.data || (idx >= 0 ? store.tasks[idx] : null);
      if (!existing && forcedAction) {
        await client.query('ROLLBACK');
        return { ok: false, status: 404, error: "Task not found" };
      }

      resultData = await applyTaskMutation(existing, client);
      const { item, auditAction, auditDetails, actorId, actorName } = resultData;
      const startedAtDate = parseSqlTimestampServer(item.startedAt);
      const closedAtDate = item.status === 'completada' ? parseSqlTimestampServer(item.completedAt) : null;
      const dueDateStr = item.dueDate ? String(item.dueDate).trim() : null;
      const requirePhotoVal = Boolean(item.requirePhoto);
      const reviewStatusVal = item.reviewStatus ? String(item.reviewStatus) : null;
      const reviewedByIdVal = item.reviewedById ? String(item.reviewedById) : null;
      const reviewedByNameVal = item.reviewedByName ? String(item.reviewedByName) : null;
      const reviewedAtDate = parseSqlTimestampServer(item.reviewedAt);
      const reviewCommentVal = item.reviewComment ? String(item.reviewComment) : null;

      await client.query(
        `INSERT INTO tasks (id, data, status, assigned_to_ids, assigned_to_names, started_at, closed_at, due_date, require_photo, review_status, reviewed_by_id, reviewed_by_name, reviewed_at, review_comment, updated_at)
         VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8, $9, $10, $11, $12, $13, $14, CURRENT_TIMESTAMP)
         ON CONFLICT (id)
         DO UPDATE SET data = EXCLUDED.data, status = EXCLUDED.status, assigned_to_ids = EXCLUDED.assigned_to_ids, assigned_to_names = EXCLUDED.assigned_to_names, started_at = COALESCE(EXCLUDED.started_at, tasks.started_at), closed_at = EXCLUDED.closed_at, due_date = EXCLUDED.due_date, require_photo = EXCLUDED.require_photo, review_status = EXCLUDED.review_status, reviewed_by_id = EXCLUDED.reviewed_by_id, reviewed_by_name = EXCLUDED.reviewed_by_name, reviewed_at = EXCLUDED.reviewed_at, review_comment = EXCLUDED.review_comment, updated_at = CURRENT_TIMESTAMP`,
        [
          id,
          JSON.stringify(item),
          item.status ? String(item.status) : 'pendiente',
          JSON.stringify(item.assignedToIds || []),
          JSON.stringify(item.assignedToNames || []),
          startedAtDate,
          closedAtDate,
          dueDateStr,
          requirePhotoVal,
          reviewStatusVal,
          reviewedByIdVal,
          reviewedByNameVal,
          reviewedAtDate,
          reviewCommentVal
        ]
      );

      if (auditAction) {
        await insertTaskAuditLogServer({
          taskId: id,
          userId: actorId,
          userName: actorName,
          action: auditAction,
          details: auditDetails,
          dbClient: client
        });
      }

      await client.query('COMMIT');
    } catch (txErr: any) {
      await client.query('ROLLBACK').catch(() => {});
      if (txErr?.httpStatus === 400) {
        return { ok: false, status: 400, error: txErr.message };
      }
      console.error(`[PostgreSQL ROLLBACK] Error updating task ${id}:`, txErr?.message || txErr);
      return { ok: false, status: 503, error: "PostgreSQL save failed" };
    } finally {
      client.release();
    }
  } else {
    if (await isIdDeletedInServer(id)) return { ok: false, status: 410, error: "Deleted" };
    const idx = store.tasks.findIndex((t: any) => t && t.id === id);
    const existing = idx >= 0 ? store.tasks[idx] : null;
    try {
      resultData = await applyTaskMutation(existing);
    } catch (valErr: any) {
      return { ok: false, status: valErr?.httpStatus || 400, error: valErr?.message || 'Error de validación en tarea' };
    }
    if (resultData.auditAction) {
      await insertTaskAuditLogServer({
        taskId: id,
        userId: resultData.actorId,
        userName: resultData.actorName,
        action: resultData.auditAction,
        details: resultData.auditDetails
      });
    }
  }

  const { item, wasCompleted, isReopenRequest, dueChanged, newlyAddedIds, auditDetails, actorId, actorName } = resultData;
  const idx = store.tasks.findIndex((t: any) => t && t.id === id);
  if (idx >= 0) store.tasks[idx] = item;
  else store.tasks.unshift(item);
  scheduleSaveToDisk();

  // Broadcast SSE + Persistent Notifications asynchronously
  setImmediate(async () => {
    try {
      broadcastSse({ type: 'task_updated', task: item, clientId, time: Date.now() });
      broadcastSse({ type: 'data_updated', clientId, time: Date.now() });

      const isNowCompleted = item.status === 'completada';
      const defaultTaskUrl = `/?tab=tareas&taskId=${encodeURIComponent(id)}`;

      if (newlyAddedIds && newlyAddedIds.length > 0 && !isNowCompleted) {
        await createNotificationsForUsersServer({
          userIds: newlyAddedIds,
          type: 'task_assigned',
          title: `📋 Tarea Asignada: ${item.title}`,
          message: `${actorName} te asignó esta tarea (${item.area || 'Hotel'})${item.dueDate ? ` • Vence: ${item.dueDate}` : ''}`,
          referenceId: id,
          sseClientId: clientId
        });
        for (const targetUid of newlyAddedIds) {
          dispatchPushNotificationServer({
            category: 'tareas',
            title: `📋 Tarea Asignada: ${item.title}`,
            body: `${actorName} te asignó esta tarea (${item.area || 'Hotel'})`,
            url: sanitizeRelativePushUrlServer(defaultTaskUrl, defaultTaskUrl),
            tag: `task-assigned-${id}-${targetUid}`,
            targetUserId: targetUid,
            excludeUserId: actorId || undefined,
            data: item
          }).catch(() => {});
        }
      }

      if (isReopenRequest) {
        const targetIds = await resolveTargetUserIdsForTaskServer(item, actorId || undefined);
        if (targetIds.length > 0) {
          await createNotificationsForUsersServer({
            userIds: targetIds,
            type: 'task_reopened',
            title: `🔄 Tarea Reabierta: ${item.title}`,
            message: `${actorName} reabrió la tarea (${item.area || 'Hotel'}) para atención en progreso.`,
            referenceId: id,
            sseClientId: clientId
          });
        }
      } else if (dueChanged) {
        const targetIds = await resolveTargetUserIdsForTaskServer(item, actorId || undefined);
        if (targetIds.length > 0) {
          await createNotificationsForUsersServer({
            userIds: targetIds,
            type: 'task_postponed',
            title: `📅 Fecha Pospuesta: ${item.title}`,
            message: `Nueva fecha límite: ${item.dueDate}${item.dueTime ? ` ${item.dueTime}` : ''} (${actorName})`,
            referenceId: id,
            sseClientId: clientId
          });
        }
      }

      if (!wasCompleted && isNowCompleted) {
        const closerName = String(item.completedBy || cleanUpdates.completedBy || item.assignedToName || 'Técnico de Turno').trim();
        const closedAtRaw = item.completedAt || item.updatedAt || new Date().toISOString();
        let formattedTime = '';
        try {
          const dt = new Date(String(closedAtRaw).includes('T') ? closedAtRaw : String(closedAtRaw).replace(' ', 'T'));
          formattedTime = !isNaN(dt.getTime())
            ? dt.toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'America/Bogota' })
            : new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'America/Bogota' });
        } catch {
          formattedTime = new Date().toLocaleTimeString();
        }

        const adminAlertPayload = {
          id: `closure-${id}-${Date.now()}`,
          taskId: id,
          taskTitle: item.title || 'Tarea',
          area: item.area || 'Hotel',
          completedBy: closerName,
          completedAt: closedAtRaw,
          formattedTime,
          url: defaultTaskUrl,
          title: `✅ Tarea Cerrada: ${item.title || 'Tarea'}`,
          body: `Completada por ${closerName} • ${formattedTime}${item.area ? ` • ${item.area}` : ''}`
        };

        const adminIds = await getAdminUserIdsServer(actorId || undefined);
        if (adminIds.length > 0) {
          await createNotificationsForUsersServer({
            userIds: adminIds,
            type: 'task_closed',
            title: adminAlertPayload.title,
            message: adminAlertPayload.body,
            referenceId: id,
            sseClientId: clientId
          });
        }

        broadcastSse({
          type: 'task_closed_admin_alert',
          notification: adminAlertPayload,
          clientId,
          time: Date.now()
        });

        dispatchPushNotificationServer({
          category: 'tareas_cierre',
          adminOnly: true,
          title: adminAlertPayload.title,
          body: adminAlertPayload.body,
          url: sanitizeRelativePushUrlServer(defaultTaskUrl, defaultTaskUrl),
          tag: `task-closed-admin-${id}`,
          excludeEndpoint: pushMeta?.excludeEndpoint,
          data: {
            ...item,
            isTaskClosureAdminAlert: true,
            completedBy: closerName,
            formattedTime,
            targetRole: 'admin'
          }
        }).catch((err) => console.warn('[Push post-COMMIT admin closure alert error]:', err));
      } else if (pushMeta && pushMeta.skipPush !== true) {
        dispatchPushNotificationServer({
          category: 'tareas',
          title: pushMeta.title || `📋 Actualización de Tarea: ${item.title}`,
          body: pushMeta.body || `${item.assignedToName || 'Todo el equipo'} • Estado: ${item.status}`,
          url: sanitizeRelativePushUrlServer(pushMeta.url || defaultTaskUrl, defaultTaskUrl),
          tag: pushMeta.tag || `task-update-${id}-${Date.now()}`,
          targetUserId: pushMeta.targetUserId || item.assignedToId,
          excludeUserId: pushMeta.excludeUserId,
          excludeEmail: pushMeta.excludeEmail,
          excludeEndpoint: pushMeta.excludeEndpoint,
          data: item
        }).catch((err) => console.warn('[Push post-COMMIT task update error]:', err));
      } else if (auditDetails && isReopenRequest) {
        dispatchPushNotificationServer({
          category: 'tareas',
          title: `🔄 Tarea Reabierta: ${item.title}`,
          body: `${actorName} reabrió la tarea (${item.area || 'Hotel'})`,
          url: sanitizeRelativePushUrlServer(defaultTaskUrl, defaultTaskUrl),
          tag: `task-reopen-${id}-${Date.now()}`,
          targetUserId: item.assignedToId,
          excludeUserId: actorId || undefined,
          data: item
        }).catch(() => {});
      }
    } catch (bgErr) {
      console.warn('[Async post-task-update notification warning]:', bgErr);
    }
  });

  return { ok: true, status: 200, task: item };
}

const handleUpdateTaskRoute = async (req: express.Request, res: express.Response) => {
  if (!(await ensureModuleEditAllowedServer(req, res, 'tareas', 'Tareas'))) return;
  const { id } = req.params;
  if (!id) return res.status(400).json({ error: "Task ID is required" });
  const r = await executeTaskMutationServer({
    id,
    rawBody: req.body || {},
    actorId: req.body?.actorId || (req.headers['x-user-id'] as string) || null,
    actorName: req.body?.actorName || null,
    clientId: req.headers['x-client-id'] || null
  });
  if (!r.ok) return res.status(r.status).json({ error: r.error || "Error updating task" });
  res.json({ status: "success", task: r.task });
};

app.post("/api/tasks/:id/start", async (req, res) => {
  const { id } = req.params;
  const r = await executeTaskMutationServer({
    id,
    rawBody: { ...(req.body || {}), status: 'en_progreso' },
    forcedAction: 'start',
    actorId: req.body?.userId || req.body?.actorId || (req.headers['x-user-id'] as string) || null,
    actorName: req.body?.userName || req.body?.actorName || null,
    clientId: req.headers['x-client-id'] || null
  });
  if (!r.ok) return res.status(r.status).json({ error: r.error });
  res.json({ status: "success", task: r.task });
});

app.post("/api/tasks/:id/close", async (req, res) => {
  const { id } = req.params;
  const r = await executeTaskMutationServer({
    id,
    rawBody: { ...(req.body || {}), status: 'completada' },
    forcedAction: 'close',
    actorId: req.body?.userId || req.body?.actorId || (req.headers['x-user-id'] as string) || null,
    actorName: req.body?.completedBy || req.body?.userName || req.body?.actorName || null,
    clientId: req.headers['x-client-id'] || null
  });
  if (!r.ok) return res.status(r.status).json({ error: r.error });
  res.json({ status: "success", task: r.task });
});

app.post("/api/tasks/:id/reopen", async (req, res) => {
  const { id } = req.params;
  const r = await executeTaskMutationServer({
    id,
    rawBody: { ...(req.body || {}), status: 'en_progreso', reopened: true, completedAt: null },
    forcedAction: 'reopen',
    actorId: req.body?.userId || req.body?.actorId || (req.headers['x-user-id'] as string) || null,
    actorName: req.body?.userName || req.body?.actorName || null,
    clientId: req.headers['x-client-id'] || null
  });
  if (!r.ok) return res.status(r.status).json({ error: r.error });
  res.json({ status: "success", task: r.task });
});

app.post("/api/tasks/:id/postpone", async (req, res) => {
  const { id } = req.params;
  const { dueDate, dueTime, reason } = req.body || {};
  if (!dueDate) return res.status(400).json({ error: "dueDate is required" });
  const r = await executeTaskMutationServer({
    id,
    rawBody: { ...(req.body || {}), dueDate, dueTime: dueTime || '', reason },
    forcedAction: 'postpone',
    actorId: req.body?.userId || req.body?.actorId || (req.headers['x-user-id'] as string) || null,
    actorName: req.body?.userName || req.body?.actorName || null,
    clientId: req.headers['x-client-id'] || null
  });
  if (!r.ok) return res.status(r.status).json({ error: r.error });
  res.json({ status: "success", task: r.task });
});

app.post("/api/tasks/:id/review", async (req, res) => {
  const { id } = req.params;
  if (!id) return res.status(400).json({ error: "Task ID is required" });

  const { decision, reviewComment } = req.body || {};
  const actorId = String(req.body?.userId || req.body?.actorId || req.headers['x-user-id'] || '').trim();
  const resolvedActor = actorId ? await resolveAuthoritativeUserServer(actorId) : null;

  if (!resolvedActor || !isAdminUserServer(resolvedActor)) {
    return res.status(403).json({
      error: "Solo un Administrador autorizado puede dar Visto Bueno o devolver tareas."
    });
  }

  if (decision !== 'approved' && decision !== 'rejected') {
    return res.status(400).json({ error: "decision must be 'approved' or 'rejected'" });
  }

  const trimmedComment = String(reviewComment || '').trim();
  if (decision === 'rejected' && !trimmedComment) {
    return res.status(400).json({ error: "Debes indicar el motivo al devolver la tarea." });
  }

  const actorName = String(resolvedActor.displayName || resolvedActor.name || req.body?.actorName || 'Supervisor').trim();
  const nowIso = new Date().toISOString();
  const clientId = req.headers['x-client-id'] || null;
  const store = getCachedData();
  if (!Array.isArray(store.tasks)) store.tasks = [];

  let updatedTask: any = null;

  const buildReviewedTask = (existing: any) => {
    const next: any = {
      ...existing,
      id,
      reviewStatus: decision,
      reviewedById: resolvedActor.id,
      reviewedByName: actorName,
      reviewedAt: nowIso,
      reviewComment: trimmedComment || undefined,
      updatedAt: monotonicUpdatedAt(existing)
    };
    if (decision === 'approved') {
      next.status = 'completada';
      next.completedAt = existing.completedAt || nowIso;
    } else {
      next.status = 'en_progreso';
      next.reopenedAt = nowIso;
      next.reopenedBy = actorName;
      next.startedAt = existing.startedAt || nowIso;
      delete next.completedAt;
      delete next.completedBy;
    }
    return normalizeTaskAssigneesServer(next);
  };

  if (pgPool) {
    const client = await pgPool.connect();
    try {
      await client.query('BEGIN');
      const existingRes = await client.query('SELECT data FROM tasks WHERE id = $1 FOR UPDATE', [id]);
      const idx = store.tasks.findIndex((t: any) => t && t.id === id);
      const existing = existingRes.rows[0]?.data || (idx >= 0 ? store.tasks[idx] : null);
      if (!existing) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: "Task not found" });
      }
      updatedTask = buildReviewedTask(existing);
      const startedAtDate = parseSqlTimestampServer(updatedTask.startedAt);
      const closedAtDate = updatedTask.status === 'completada' ? parseSqlTimestampServer(updatedTask.completedAt) : null;
      const dueDateStr = updatedTask.dueDate ? String(updatedTask.dueDate).trim() : null;

      await client.query(
        `UPDATE tasks
         SET data = $2::jsonb,
             status = $3,
             started_at = COALESCE($4, tasks.started_at),
             closed_at = $5,
             due_date = $6,
             review_status = $7,
             reviewed_by_id = $8,
             reviewed_by_name = $9,
             reviewed_at = $10,
             review_comment = $11,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [
          id,
          JSON.stringify(updatedTask),
          updatedTask.status,
          startedAtDate,
          closedAtDate,
          dueDateStr,
          updatedTask.reviewStatus,
          updatedTask.reviewedById,
          updatedTask.reviewedByName,
          parseSqlTimestampServer(updatedTask.reviewedAt),
          updatedTask.reviewComment || null
        ]
      );

      await insertTaskAuditLogServer({
        taskId: id,
        userId: resolvedActor.id,
        userName: actorName,
        action: decision === 'approved' ? 'aprobada' : 'devuelta',
        details: {
          decision,
          reviewComment: trimmedComment || '',
          newStatus: updatedTask.status
        },
        dbClient: client
      });

      await client.query('COMMIT');
    } catch (txErr: any) {
      await client.query('ROLLBACK').catch(() => {});
      console.error(`[PostgreSQL ROLLBACK] Error reviewing task ${id}:`, txErr?.message || txErr);
      return res.status(503).json({ error: "PostgreSQL save failed for task review" });
    } finally {
      client.release();
    }
  } else {
    const idx = store.tasks.findIndex((t: any) => t && t.id === id);
    if (idx < 0) return res.status(404).json({ error: "Task not found" });
    updatedTask = buildReviewedTask(store.tasks[idx]);
    await insertTaskAuditLogServer({
      taskId: id,
      userId: resolvedActor.id,
      userName: actorName,
      action: decision === 'approved' ? 'aprobada' : 'devuelta',
      details: {
        decision,
        reviewComment: trimmedComment || '',
        newStatus: updatedTask.status
      }
    });
  }

  const idx = store.tasks.findIndex((t: any) => t && t.id === id);
  if (idx >= 0) store.tasks[idx] = updatedTask;
  else store.tasks.unshift(updatedTask);
  scheduleSaveToDisk();

  setImmediate(async () => {
    try {
      broadcastSse({ type: 'task_updated', task: updatedTask, clientId, time: Date.now() });
      broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
      const targetIds = await resolveTargetUserIdsForTaskServer(updatedTask, resolvedActor.id);
      const defaultTaskUrl = `/?tab=tareas&taskId=${encodeURIComponent(id)}`;
      const title = decision === 'approved'
        ? `✅ Visto Bueno Aprobado: ${updatedTask.title}`
        : `↩️ Tarea Devuelta: ${updatedTask.title}`;
      const message = decision === 'approved'
        ? `${actorName} dio visto bueno a tu tarea.${trimmedComment ? ` Nota: ${trimmedComment}` : ''}`
        : `${actorName} devolvió la tarea a en progreso: ${trimmedComment}`;

      if (targetIds.length > 0) {
        await createNotificationsForUsersServer({
          userIds: targetIds,
          type: decision === 'approved' ? 'task_approved' : 'task_rejected',
          title,
          message,
          referenceId: id,
          sseClientId: clientId
        });
      }
      dispatchPushNotificationServer({
        category: 'tareas',
        title,
        body: message,
        url: sanitizeRelativePushUrlServer(defaultTaskUrl, defaultTaskUrl),
        tag: `task-review-${id}-${Date.now()}`,
        targetUserId: updatedTask.assignedToId,
        excludeUserId: resolvedActor.id,
        data: updatedTask
      }).catch(() => {});
    } catch (bgErr) {
      console.warn('[Async post-task-review warning]:', bgErr);
    }
  });

  return res.json({ status: "success", task: updatedTask });
});

app.put("/api/tasks/:id", handleUpdateTaskRoute);
app.patch("/api/tasks/:id", handleUpdateTaskRoute);

// =========================================================================
// 4B. PROVEEDORES EXTERNOS (ÓRDENES SEPARADAS + MIGRACIÓN TRANSACCIONAL)
// =========================================================================
function mapProveedorAttachmentRowServer(row: any) {
  const id = String(row.id);
  const esFoto = Boolean(row.es_foto);
  return {
    id,
    ordenId: String(row.orden_id),
    nombreArchivo: String(row.nombre_archivo || 'archivo'),
    tipoMime: String(row.tipo_mime || 'application/octet-stream'),
    tamano: Number(row.tamano || 0),
    esFoto,
    storedFileId: row.stored_file_id || null,
    url: `/api/archivos/${encodeURIComponent(id)}/ver`,
    thumbUrl: esFoto ? `/api/archivos/${encodeURIComponent(id)}/ver?size=thumb` : undefined,
    downloadUrl: `/api/archivos/${encodeURIComponent(id)}/ver?download=1`,
    creadoEn: row.creado_en ? new Date(row.creado_en).toISOString() : new Date().toISOString()
  };
}

function mapProveedorOrderRowServer(row: any, adjuntosRows: any[] = []) {
  return {
    id: String(row.id),
    empresa: String(row.empresa || ''),
    tecnicoContacto: row.tecnico_contacto ? String(row.tecnico_contacto) : '',
    titulo: String(row.titulo || ''),
    descripcion: row.descripcion ? String(row.descripcion) : '',
    areaEquipo: row.area_equipo ? String(row.area_equipo) : '',
    fechaInicio: row.fecha_inicio ? String(row.fecha_inicio) : '',
    fechaFin: row.fecha_fin ? String(row.fecha_fin) : '',
    estado: String(row.estado || 'Programado'),
    creadoPorId: row.creado_por_id ? String(row.creado_por_id) : '',
    creadoPor: row.creado_por ? String(row.creado_por) : '',
    tareaOrigenId: row.tarea_origen_id ? String(row.tarea_origen_id) : null,
    creadoEn: row.creado_en ? new Date(row.creado_en).toISOString() : new Date().toISOString(),
    actualizadoEn: row.actualizado_en ? new Date(row.actualizado_en).toISOString() : new Date().toISOString(),
    adjuntos: adjuntosRows.map(mapProveedorAttachmentRowServer)
  };
}

async function fetchProveedorOrderWithAdjuntosServer(orderId: string, runner?: pg.PoolClient) {
  const exec = runner || pgPool;
  if (!exec) return null;
  const oRes = await exec.query(`SELECT * FROM ordenes_proveedores_externos WHERE id = $1 LIMIT 1`, [orderId]);
  if (!oRes.rows?.[0]) return null;
  const aRes = await exec.query(
    `SELECT id, orden_id, nombre_archivo, tipo_mime, tamano, es_foto, stored_file_id, creado_en
     FROM ordenes_proveedores_adjuntos
     WHERE orden_id = $1
     ORDER BY creado_en ASC`,
    [orderId]
  );
  return mapProveedorOrderRowServer(oRes.rows[0], aRes.rows || []);
}

function normalizeVendorEstadoServer(raw?: any): 'Programado' | 'En proceso' | 'Finalizado' {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'finalizado' || s === 'completada' || s === 'completado' || s === 'cerrada') return 'Finalizado';
  if (s === 'en proceso' || s === 'en_proceso' || s === 'en_progreso' || s === 'in_progress') return 'En proceso';
  return 'Programado';
}

function isPhotoMimeOrNameServer(mimeType?: string, fileName?: string): boolean {
  const m = String(mimeType || '').toLowerCase();
  if (m.startsWith('image/') && !m.includes('svg')) return true;
  const ext = String(fileName || '').split('.').pop()?.toLowerCase() || '';
  return ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp'].includes(ext);
}

app.get("/api/proveedores", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!pgPool) return res.json([]);
  try {
    const qParam = String(req.query.q || '').trim();
    const estadoParam = String(req.query.estado || '').trim();
    const conditions: string[] = [];
    const values: any[] = [];
    if (qParam) {
      values.push(`%${qParam}%`);
      const p = `$${values.length}`;
      conditions.push(`(empresa ILIKE ${p} OR titulo ILIKE ${p} OR COALESCE(descripcion,'') ILIKE ${p} OR COALESCE(area_equipo,'') ILIKE ${p} OR COALESCE(tecnico_contacto,'') ILIKE ${p})`);
    }
    if (estadoParam && estadoParam !== 'Todos') {
      values.push(normalizeVendorEstadoServer(estadoParam));
      conditions.push(`estado = $${values.length}`);
    }
    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const oRes = await pgPool.query(
      `SELECT * FROM ordenes_proveedores_externos ${whereSql} ORDER BY actualizado_en DESC, creado_en DESC`,
      values
    );
    const orders = oRes.rows || [];
    if (orders.length === 0) return res.json([]);
    const ids = orders.map((o: any) => String(o.id));
    const aRes = await pgPool.query(
      `SELECT id, orden_id, nombre_archivo, tipo_mime, tamano, es_foto, stored_file_id, creado_en
       FROM ordenes_proveedores_adjuntos
       WHERE orden_id = ANY($1::text[])
       ORDER BY creado_en ASC`,
      [ids]
    );
    const byOrder = new Map<string, any[]>();
    for (const row of (aRes.rows || [])) {
      const k = String(row.orden_id);
      if (!byOrder.has(k)) byOrder.set(k, []);
      byOrder.get(k)!.push(row);
    }
    return res.json(orders.map((o: any) => mapProveedorOrderRowServer(o, byOrder.get(String(o.id)) || [])));
  } catch (err: any) {
    console.error("[GET /api/proveedores] Error:", err?.message || err);
    return res.status(500).json({ error: "Error consultando órdenes de proveedores" });
  }
});

app.get("/api/proveedores/:id", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!pgPool) return res.status(404).json({ error: "Orden no encontrada" });
  try {
    const orden = await fetchProveedorOrderWithAdjuntosServer(req.params.id);
    if (!orden) return res.status(404).json({ error: "Orden de proveedor no encontrada" });
    return res.json(orden);
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Error obteniendo orden de proveedor" });
  }
});

app.post("/api/proveedores", uploadMemory.array('files', 30), async (req, res) => {
  if (!pgPool) return res.status(503).json({ error: "PostgreSQL no disponible" });
  const body = (req.body && typeof req.body === 'object') ? req.body : {};
  const empresa = String(body.empresa || '').trim();
  const titulo = String(body.titulo || '').trim();
  if (!empresa) return res.status(400).json({ error: "La empresa o proveedor es obligatoria." });
  if (!titulo) return res.status(400).json({ error: "El trabajo a realizar / título es obligatorio." });

  const actor = await resolveRequestActorServer(req);
  const ordenId = String(body.id || `prov-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`).trim();
  const tecnicoContacto = String(body.tecnicoContacto || body.tecnico_contacto || '').trim();
  const descripcion = String(body.descripcion || '').trim();
  const areaEquipo = String(body.areaEquipo || body.area_equipo || '').trim();
  const fechaInicio = String(body.fechaInicio || body.fecha_inicio || '').trim();
  const fechaFin = String(body.fechaFin || body.fecha_fin || '').trim();
  const estado = normalizeVendorEstadoServer(body.estado);
  const creadoPorId = actor?.id || (body.creadoPorId ? String(body.creadoPorId) : '');
  const creadoPor = actor?.displayName || actor?.name || (body.creadoPor ? String(body.creadoPor) : 'Equipo');
  const uploadedFiles = Array.isArray((req as any).files) ? (req as any).files as Express.Multer.File[] : [];

  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO ordenes_proveedores_externos
         (id, empresa, tecnico_contacto, titulo, descripcion, area_equipo, fecha_inicio, fecha_fin, estado, creado_por_id, creado_por, creado_en, actualizado_en)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      [ordenId, empresa, tecnicoContacto, titulo, descripcion, areaEquipo, fechaInicio, fechaFin, estado, creadoPorId, creadoPor]
    );

    for (let i = 0; i < uploadedFiles.length; i++) {
      const f = uploadedFiles[i];
      if (!f || !f.buffer || f.buffer.length === 0) continue;
      const meta = resolveFileMetaServer(f.originalname || `adjunto_${i + 1}`, f.mimetype);
      const adjId = `pa-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 7)}`;
      const esFoto = isPhotoMimeOrNameServer(meta.rawMime, meta.fileName);
      await client.query(
        `INSERT INTO ordenes_proveedores_adjuntos
           (id, orden_id, nombre_archivo, tipo_mime, tamano, es_foto, datos_binarios, creado_en)
         VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP)`,
        [adjId, ordenId, meta.fileName, meta.rawMime, f.buffer.length, esFoto, f.buffer]
      );
    }

    const orden = await fetchProveedorOrderWithAdjuntosServer(ordenId, client);
    await client.query('COMMIT');
    const clientId = req.headers['x-client-id'] || null;
    broadcastSse({ type: 'proveedor_updated', orden, clientId, time: Date.now() });
    return res.json({ ok: true, orden });
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    console.error("[POST /api/proveedores] ROLLBACK:", err?.message || err);
    return res.status(500).json({ error: err?.message || "No se pudo crear la orden de proveedor" });
  } finally {
    client.release();
  }
});

const handleUpdateProveedorRoute = async (req: express.Request, res: express.Response) => {
  if (!pgPool) return res.status(503).json({ error: "PostgreSQL no disponible" });
  const { id } = req.params;
  const body = (req.body && typeof req.body === 'object') ? req.body : {};
  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');
    const existingRes = await client.query(`SELECT * FROM ordenes_proveedores_externos WHERE id = $1 FOR UPDATE`, [id]);
    if (!existingRes.rows?.[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: "Orden de proveedor no encontrada" });
    }
    const cur = existingRes.rows[0];
    const nextEmpresa = body.empresa !== undefined ? String(body.empresa).trim() : cur.empresa;
    const nextContacto = (body.tecnicoContacto ?? body.tecnico_contacto) !== undefined
      ? String(body.tecnicoContacto ?? body.tecnico_contacto).trim()
      : cur.tecnico_contacto;
    const nextTitulo = body.titulo !== undefined ? String(body.titulo).trim() : cur.titulo;
    const nextDesc = body.descripcion !== undefined ? String(body.descripcion).trim() : cur.descripcion;
    const nextArea = (body.areaEquipo ?? body.area_equipo) !== undefined
      ? String(body.areaEquipo ?? body.area_equipo).trim()
      : cur.area_equipo;
    const nextInicio = (body.fechaInicio ?? body.fecha_inicio) !== undefined
      ? String(body.fechaInicio ?? body.fecha_inicio).trim()
      : cur.fecha_inicio;
    const nextFin = (body.fechaFin ?? body.fecha_fin) !== undefined
      ? String(body.fechaFin ?? body.fecha_fin).trim()
      : cur.fecha_fin;
    const nextEstado = body.estado !== undefined ? normalizeVendorEstadoServer(body.estado) : cur.estado;

    if (!nextEmpresa || !nextTitulo) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: "Empresa y título son obligatorios." });
    }

    await client.query(
      `UPDATE ordenes_proveedores_externos
       SET empresa = $2,
           tecnico_contacto = $3,
           titulo = $4,
           descripcion = $5,
           area_equipo = $6,
           fecha_inicio = $7,
           fecha_fin = $8,
           estado = $9,
           actualizado_en = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [id, nextEmpresa, nextContacto, nextTitulo, nextDesc, nextArea, nextInicio, nextFin, nextEstado]
    );
    const orden = await fetchProveedorOrderWithAdjuntosServer(id, client);
    await client.query('COMMIT');
    const clientId = req.headers['x-client-id'] || null;
    broadcastSse({ type: 'proveedor_updated', orden, clientId, time: Date.now() });
    return res.json({ ok: true, orden });
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    return res.status(500).json({ error: err?.message || "Error actualizando orden de proveedor" });
  } finally {
    client.release();
  }
};
app.patch("/api/proveedores/:id", handleUpdateProveedorRoute);
app.put("/api/proveedores/:id", handleUpdateProveedorRoute);

app.post("/api/proveedores/:id/adjuntos", uploadMemory.array('files', 30), async (req, res) => {
  if (!pgPool) return res.status(503).json({ error: "PostgreSQL no disponible" });
  const { id } = req.params;
  const uploadedFiles = Array.isArray((req as any).files) ? (req as any).files as Express.Multer.File[] : [];
  if (uploadedFiles.length === 0) {
    return res.status(400).json({ error: "No se recibieron archivos para adjuntar." });
  }
  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');
    const existsRes = await client.query(`SELECT id FROM ordenes_proveedores_externos WHERE id = $1 FOR UPDATE`, [id]);
    if (!existsRes.rows?.[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: "Orden de proveedor no encontrada" });
    }
    for (let i = 0; i < uploadedFiles.length; i++) {
      const f = uploadedFiles[i];
      if (!f || !f.buffer || f.buffer.length === 0) continue;
      const meta = resolveFileMetaServer(f.originalname || `evidencia_${i + 1}`, f.mimetype);
      const adjId = `pa-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 7)}`;
      const esFoto = isPhotoMimeOrNameServer(meta.rawMime, meta.fileName);
      await client.query(
        `INSERT INTO ordenes_proveedores_adjuntos
           (id, orden_id, nombre_archivo, tipo_mime, tamano, es_foto, datos_binarios, creado_en)
         VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP)`,
        [adjId, id, meta.fileName, meta.rawMime, f.buffer.length, esFoto, f.buffer]
      );
    }
    await client.query(`UPDATE ordenes_proveedores_externos SET actualizado_en = CURRENT_TIMESTAMP WHERE id = $1`, [id]);
    const orden = await fetchProveedorOrderWithAdjuntosServer(id, client);
    await client.query('COMMIT');
    const clientId = req.headers['x-client-id'] || null;
    broadcastSse({ type: 'proveedor_updated', orden, clientId, time: Date.now() });
    return res.json({ ok: true, orden });
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    return res.status(500).json({ error: err?.message || "Error subiendo adjuntos" });
  } finally {
    client.release();
  }
});

app.delete("/api/proveedores/:id", async (req, res) => {
  const actor = await requireStrictAdminActorServer(req, res);
  if (!actor) return;
  if (!pgPool) return res.status(503).json({ error: "PostgreSQL no disponible" });
  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');
    const adjQ = await client.query(
      `SELECT stored_file_id FROM ordenes_proveedores_adjuntos WHERE orden_id = $1 AND stored_file_id IS NOT NULL`,
      [req.params.id]
    );
    const sfIds = (adjQ.rows || []).map((r: any) => String(r.stored_file_id)).filter(Boolean);
    await client.query(`DELETE FROM ordenes_proveedores_adjuntos WHERE orden_id = $1`, [req.params.id]);
    const delRes = await client.query(`DELETE FROM ordenes_proveedores_externos WHERE id = $1 RETURNING id`, [req.params.id]);
    if (!delRes.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: "Orden de proveedor no encontrada en PostgreSQL", id: req.params.id });
    }
    if (sfIds.length > 0) {
      await client.query(`DELETE FROM stored_files WHERE id = ANY($1::text[])`, [sfIds]).catch(() => {});
      for (const sfId of sfIds) {
        memoryStoredFiles.delete(sfId);
        clearFilePreviewCaches(sfId);
      }
    }
    await client.query('COMMIT');
    const clientId = req.headers['x-client-id'] || null;
    broadcastSse({ type: 'proveedor_deleted', id: req.params.id, clientId, time: Date.now() });
    return res.json({ ok: true, id: req.params.id });
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    return res.status(500).json({ error: err?.message || "Error eliminando orden de proveedor" });
  } finally {
    client.release();
  }
});

app.delete("/api/proveedores/:id/adjuntos/:adjuntoId", async (req, res) => {
  const actor = await requireStrictAdminActorServer(req, res);
  if (!actor) return;
  if (!pgPool) return res.status(503).json({ error: "PostgreSQL no disponible" });
  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');
    const delAdj = await client.query(
      `DELETE FROM ordenes_proveedores_adjuntos WHERE id = $1 AND orden_id = $2 RETURNING id, stored_file_id`,
      [req.params.adjuntoId, req.params.id]
    );
    if (!delAdj.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: "Adjunto no encontrado en PostgreSQL", id: req.params.adjuntoId });
    }
    const sfId = delAdj.rows?.[0]?.stored_file_id ? String(delAdj.rows[0].stored_file_id) : '';
    if (sfId) {
      await client.query(`DELETE FROM stored_files WHERE id = $1`, [sfId]).catch(() => {});
      memoryStoredFiles.delete(sfId);
      clearFilePreviewCaches(sfId);
    }
    await client.query(`UPDATE ordenes_proveedores_externos SET actualizado_en = CURRENT_TIMESTAMP WHERE id = $1`, [req.params.id]);
    const orden = await fetchProveedorOrderWithAdjuntosServer(req.params.id, client);
    await client.query('COMMIT');
    const clientId = req.headers['x-client-id'] || null;
    broadcastSse({ type: 'proveedor_updated', orden, clientId, time: Date.now() });
    return res.json({ ok: true, orden });
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    return res.status(500).json({ error: err?.message || "Error eliminando adjunto" });
  } finally {
    client.release();
  }
});

app.post("/api/tareas/:id/pasar-a-proveedores", uploadMemory.array('files', 30), async (req, res) => {
  if (!pgPool) return res.status(503).json({ error: "PostgreSQL no disponible" });
  const taskId = String(req.params.id || '').trim();
  const body = (req.body && typeof req.body === 'object') ? req.body : {};
  const empresa = String(body.empresa || '').trim();
  if (!empresa) {
    return res.status(400).json({ error: "Debes indicar el nombre de la Empresa / Proveedor externo." });
  }

  const actor = await resolveRequestActorServer(req);
  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');

    const tRes = await client.query(`SELECT id, data FROM tasks WHERE id = $1 FOR UPDATE`, [taskId]);
    if (!tRes.rows?.[0]?.data) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: "La tarea original no existe o ya fue migrada." });
    }
    const task = tRes.rows[0].data;

    const toDatePart = (raw?: any): string => {
      if (!raw) return '';
      const s = String(raw).trim();
      const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
      if (m) return m[1];
      const parsed = getBogotaDateTimeFromIsoServer(s);
      return parsed ? parsed.dateStr : '';
    };

    const ordenId = `prov-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const titulo = String(body.titulo || task.title || 'Trabajo con proveedor externo').trim();
    const descripcion = String(body.descripcion !== undefined ? body.descripcion : (task.description || '')).trim();
    const tecnicoContacto = String(body.tecnicoContacto || body.tecnico_contacto || '').trim();
    const areaEquipoFallback = [task.area, task.equipmentTag ? `[${task.equipmentTag}]` : '', task.equipmentName]
      .filter(Boolean)
      .join(' • ');
    const areaEquipo = String(body.areaEquipo !== undefined ? body.areaEquipo : areaEquipoFallback).trim();
    const fechaInicio = String(body.fechaInicio || body.fecha_inicio || toDatePart(task.startedAt || task.createdAt)).trim();
    const fechaFin = String(body.fechaFin || body.fecha_fin || task.dueDate || toDatePart(task.completedAt)).trim();
    const estado = body.estado
      ? normalizeVendorEstadoServer(body.estado)
      : normalizeVendorEstadoServer(task.status);
    const creadoPorId = actor?.id || task.createdById || '';
    const creadoPor = actor?.displayName || actor?.name || task.createdByName || 'Equipo';

    await client.query(
      `INSERT INTO ordenes_proveedores_externos
         (id, empresa, tecnico_contacto, titulo, descripcion, area_equipo, fecha_inicio, fecha_fin, estado, creado_por_id, creado_por, tarea_origen_id, creado_en, actualizado_en)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      [ordenId, empresa, tecnicoContacto, titulo, descripcion, areaEquipo, fechaInicio, fechaFin, estado, creadoPorId, creadoPor, taskId]
    );

    // Recopilar TODAS las fotos y archivos asociados a la tarea (iniciales, cierre, comentarios)
    const rawRefs: string[] = [];
    const pushRef = (u: any) => {
      if (typeof u === 'string' && u.trim()) rawRefs.push(u.trim());
    };
    if (Array.isArray(task.photos)) task.photos.forEach(pushRef);
    if (Array.isArray(task.completionPhotos)) task.completionPhotos.forEach(pushRef);
    if (Array.isArray(task.comments)) {
      for (const c of task.comments) {
        if (c && Array.isArray(c.photos)) c.photos.forEach(pushRef);
      }
    }
    const uniqueRefs = Array.from(new Set(rawRefs));

    let adjIdx = 0;
    for (const ref of uniqueRefs) {
      let fileBuffer: Buffer | null = null;
      let fileName = `evidencia_tarea_${adjIdx + 1}.jpg`;
      let mimeType = 'image/jpeg';
      let sfIdRef: string | null = null;

      if (ref.startsWith('data:')) {
        const parsed = dataUriToBufferServer(ref, 'image/jpeg');
        if (parsed) {
          fileBuffer = parsed.buffer;
          mimeType = parsed.mimeType;
          const ext = mimeType.includes('pdf') ? 'pdf' : mimeType.includes('png') ? 'png' : mimeType.includes('webp') ? 'webp' : 'jpg';
          fileName = `evidencia_${adjIdx + 1}.${ext}`;
        }
      } else {
        const m = /^\/api\/(?:files|archivos)\/([^/?#]+)\/(?:view|content|ver)/i.exec(ref);
        if (m && m[1]) {
          sfIdRef = decodeURIComponent(m[1]);
          const sfRes = await client.query(
            `SELECT id, original_name, mime_type, file_data FROM stored_files WHERE id = $1 LIMIT 1`,
            [sfIdRef]
          );
          if (sfRes.rows?.[0]?.file_data) {
            fileBuffer = Buffer.isBuffer(sfRes.rows[0].file_data) ? sfRes.rows[0].file_data : Buffer.from(sfRes.rows[0].file_data);
            mimeType = sfRes.rows[0].mime_type || mimeType;
            fileName = sfRes.rows[0].original_name || fileName;
          } else {
            const resolved = await resolveStoredDocumentBinary(sfIdRef);
            if (resolved.ok && resolved.buffer) {
              fileBuffer = resolved.buffer;
              mimeType = resolved.rawMime || mimeType;
              fileName = resolved.fileName || fileName;
            }
          }
        }
      }

      if (fileBuffer && fileBuffer.length > 0) {
        const meta = resolveFileMetaServer(fileName, mimeType);
        const adjId = `pa-${Date.now()}-${adjIdx}-${Math.random().toString(36).slice(2, 7)}`;
        const esFoto = isPhotoMimeOrNameServer(meta.rawMime, meta.fileName);
        await client.query(
          `INSERT INTO ordenes_proveedores_adjuntos
             (id, orden_id, nombre_archivo, tipo_mime, tamano, es_foto, datos_binarios, stored_file_id, creado_en)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_TIMESTAMP)`,
          [adjId, ordenId, meta.fileName, meta.rawMime, fileBuffer.length, esFoto, fileBuffer, sfIdRef]
        );
        adjIdx++;
      }
    }

    // Archivos nuevos añadidos opcionalmente durante el traslado
    const extraFiles = Array.isArray((req as any).files) ? (req as any).files as Express.Multer.File[] : [];
    for (let i = 0; i < extraFiles.length; i++) {
      const f = extraFiles[i];
      if (!f || !f.buffer || f.buffer.length === 0) continue;
      const meta = resolveFileMetaServer(f.originalname || `adjunto_${i + 1}`, f.mimetype);
      const adjId = `pa-${Date.now()}-x${i}-${Math.random().toString(36).slice(2, 7)}`;
      const esFoto = isPhotoMimeOrNameServer(meta.rawMime, meta.fileName);
      await client.query(
        `INSERT INTO ordenes_proveedores_adjuntos
           (id, orden_id, nombre_archivo, tipo_mime, tamano, es_foto, datos_binarios, creado_en)
         VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP)`,
        [adjId, ordenId, meta.fileName, meta.rawMime, f.buffer.length, esFoto, f.buffer]
      );
    }

    // Solo después de insertar la orden y copiar los adjuntos con éxito, eliminar la tarea de tasks
    await client.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);

    const orden = await fetchProveedorOrderWithAdjuntosServer(ordenId, client);
    await client.query('COMMIT');

    const store = getCachedData();
    if (Array.isArray(store.tasks)) {
      store.tasks = store.tasks.filter((t: any) => t && t.id !== taskId);
    }
    scheduleSaveToDisk();

    const clientId = req.headers['x-client-id'] || null;
    broadcastSse({ type: 'task_deleted', taskId, clientId, time: Date.now() });
    broadcastSse({ type: 'proveedor_updated', orden, clientId, time: Date.now() });
    broadcastSse({ type: 'data_updated', clientId, time: Date.now() });

    return res.json({ ok: true, migratedTaskId: taskId, orden });
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(`[POST /api/tareas/${taskId}/pasar-a-proveedores] ROLLBACK:`, err?.message || err);
    return res.status(500).json({ error: err?.message || "No se pudo migrar la tarea a Proveedores. La tarea original permanece intacta." });
  } finally {
    client.release();
  }
});

// 5. Schedules
app.get("/api/schedules", async (_req, res) => {
  const store = getCachedData();
  if (pgPool) {
    try {
      const q = await pgPool.query('SELECT id, data FROM schedules ORDER BY updated_at DESC');
      const pgSched = (q.rows || []).map((r: any) => (r && r.data && typeof r.data === 'object') ? { ...r.data, id: r.data.id || r.id } : null).filter(Boolean);
      store.schedules = pgSched;
      return res.json(pgSched);
    } catch (e) {
      console.warn("[PostgreSQL] Notice loading schedules from DB:", (e as any)?.message || e);
    }
  }
  const deletedSet = new Set(store.deletedIds || []);
  res.json((store.schedules || []).filter((s: any) => s && s.id && !deletedSet.has(s.id)));
});
app.post("/api/schedules", async (req, res) => {
  if (!(await ensureModuleEditAllowedServer(req, res, 'horarios', 'Horarios'))) return;
  const rawList = Array.isArray(req.body) ? req.body : [req.body];
  const store = getCachedData();
  if (!Array.isArray(store.schedules)) store.schedules = [];
  const deletedSet = await getAuthoritativeDeletedIdsSet();
  const savedItems: any[] = [];
  const replacedConflictIds: string[] = [];
  const clientId = req.headers['x-client-id'] || null;

  for (const rawItem of rawList) {
    if (!rawItem || !rawItem.id) continue;
    // Allow explicit schedule saves/edits to restore deleted IDs unless explicitly marked forceRestore: false
    const shouldForceRestore = rawItem.forceRestore !== false;
    if (deletedSet.has(rawItem.id) && !shouldForceRestore) continue;

    const cleanIncoming: Record<string, any> = {};
    for (const k of Object.keys(rawItem)) {
      if (rawItem[k] !== undefined && k !== 'forceRestore') cleanIncoming[k] = rawItem[k];
    }

    const idx = store.schedules.findIndex((s: any) => s && s.id === cleanIncoming.id);
    const existingById = idx >= 0 ? store.schedules[idx] : (pgPool ? await pgGet('schedules', cleanIncoming.id) : null);

    // Detect conflicting legacy/alternate-ID shifts for the same (date + canonicalTechKey) so old shifts NEVER resurface
    const incomingTechKey = getCanonicalScheduleTechKeyServer(cleanIncoming.technicianId, cleanIncoming.technicianName);
    const conflictingDuplicates = cleanIncoming.date
      ? store.schedules.filter(
          (s: any) =>
            s &&
            s.id !== cleanIncoming.id &&
            s.date === cleanIncoming.date &&
            getCanonicalScheduleTechKeyServer(s.technicianId, s.technicianName) === incomingTechKey
        )
      : [];

    let newestConflict: any = existingById;
    for (const c of conflictingDuplicates) {
      if (!newestConflict || safeParseTs(c.updatedAt) > safeParseTs(newestConflict.updatedAt)) {
        newestConflict = c;
      }
      replacedConflictIds.push(c.id);
      registerDeletion(c.id);
      await pgDelete('schedules', c.id);
    }
    if (conflictingDuplicates.length > 0) {
      const conflictIdSet = new Set(conflictingDuplicates.map((c: any) => c.id));
      store.schedules = store.schedules.filter((s: any) => s && !conflictIdSet.has(s.id));
    }

    const savedItem = {
      ...(existingById || {}),
      ...cleanIncoming,
      updatedAt: monotonicUpdatedAt(newestConflict, cleanIncoming.updatedAt)
    };

    const pgOk = await pgUpsert('schedules', savedItem.id, savedItem, true);
    if (pgPool && !pgOk) {
      return res.status(503).json({ error: "PostgreSQL save failed for schedule" });
    }
    deletedSet.delete(savedItem.id);

    const curIdx = store.schedules.findIndex((s: any) => s && s.id === savedItem.id);
    if (curIdx >= 0) store.schedules[curIdx] = savedItem;
    else store.schedules.push(savedItem);

    savedItems.push(savedItem);
  }
  scheduleSaveToDisk();
  for (const rId of replacedConflictIds) {
    broadcastSse({ type: 'schedule_deleted', scheduleId: rId, clientId, time: Date.now() });
  }
  if (savedItems.length > 0) {
    broadcastSse({
      type: 'schedule_updated',
      schedules: savedItems,
      schedule: savedItems[0],
      restoredIds: savedItems.map((s: any) => s.id),
      clientId,
      time: Date.now()
    });
  }
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ status: "success", count: savedItems.length, schedules: savedItems, schedule: savedItems[0] || null });
});
const handleUpdateScheduleRoute = async (req: express.Request, res: express.Response) => {
  if (!(await ensureModuleEditAllowedServer(req, res, 'horarios', 'Horarios'))) return;
  const { id } = req.params;
  if (!id) return res.status(400).json({ error: "Schedule ID is required" });
  const forceRestore = req.body?.forceRestore !== false;
  if (!forceRestore && await isIdDeletedInServer(id)) return res.status(410).json({ error: "Deleted", id });

  const store = getCachedData();
  if (!Array.isArray(store.schedules)) store.schedules = [];
  const idx = store.schedules.findIndex((s: any) => s && s.id === id);
  const existing = idx >= 0 ? store.schedules[idx] : (pgPool ? await pgGet('schedules', id) : null);

  const cleanBody: Record<string, any> = {};
  if (req.body && typeof req.body === 'object') {
    for (const k of Object.keys(req.body)) {
      if (req.body[k] !== undefined && k !== 'forceRestore') cleanBody[k] = req.body[k];
    }
  }

  const item = {
    ...(existing || {}),
    ...cleanBody,
    id,
    updatedAt: monotonicUpdatedAt(existing, cleanBody.updatedAt)
  };

  // Deduplicate same canonical technician + date if any alternate ID exists
  const techKey = getCanonicalScheduleTechKeyServer(item.technicianId, item.technicianName);
  const replacedConflictIds: string[] = [];
  if (item.date) {
    const conflicts = store.schedules.filter(
      (s: any) =>
        s &&
        s.id !== id &&
        s.date === item.date &&
        getCanonicalScheduleTechKeyServer(s.technicianId, s.technicianName) === techKey
    );
    for (const c of conflicts) {
      replacedConflictIds.push(c.id);
      registerDeletion(c.id);
      await pgDelete('schedules', c.id);
    }
    if (conflicts.length > 0) {
      const cSet = new Set(replacedConflictIds);
      store.schedules = store.schedules.filter((s: any) => s && !cSet.has(s.id));
    }
  }

  const pgOk = await pgUpsert('schedules', id, item, true);
  if (pgPool && !pgOk) return res.status(503).json({ error: "PostgreSQL save failed for schedule" });

  const curIdx = store.schedules.findIndex((s: any) => s && s.id === id);
  if (curIdx >= 0) store.schedules[curIdx] = item;
  else store.schedules.push(item);

  scheduleSaveToDisk();
  const clientId = req.headers['x-client-id'] || null;
  for (const rId of replacedConflictIds) {
    broadcastSse({ type: 'schedule_deleted', scheduleId: rId, clientId, time: Date.now() });
  }
  broadcastSse({
    type: 'schedule_updated',
    schedules: [item],
    schedule: item,
    restoredIds: [id],
    clientId,
    time: Date.now()
  });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ status: "success", schedule: item });
};
app.put("/api/schedules/:id", handleUpdateScheduleRoute);
app.patch("/api/schedules/:id", handleUpdateScheduleRoute);

// 6. Users & Real-Time Presence (Direct PostgreSQL queries with DATABASE_URL)
const PRESENCE_ONLINE_THRESHOLD_MS = 90000;
const presenceLastBroadcastMap = new Map<string, { isOnline: boolean; at: number }>();

function computePresenceServer(isOnlineRaw: any, lastSeenAtRaw: any): { isOnline: boolean; lastSeenAt: string | null } {
  const iso = lastSeenAtRaw
    ? (() => {
        const d = new Date(lastSeenAtRaw);
        return Number.isNaN(d.getTime()) ? null : d.toISOString();
      })()
    : null;
  if (!iso) return { isOnline: false, lastSeenAt: null };
  const elapsedMs = Date.now() - new Date(iso).getTime();
  const isOnline = Boolean(isOnlineRaw) && elapsedMs >= -5000 && elapsedMs <= PRESENCE_ONLINE_THRESHOLD_MS;
  return { isOnline, lastSeenAt: iso };
}

function parsePresenceBodyServer(body: any): { userId: string } {
  let parsed = body;
  if (typeof body === 'string') {
    try {
      parsed = JSON.parse(body);
    } catch {
      return { userId: '' };
    }
  }
  const userId = String(parsed?.userId || '').trim().slice(0, 255);
  return { userId };
}

app.get("/api/users/presence", async (_req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  const nowIso = new Date().toISOString();
  if (pgPool) {
    try {
      const q = await pgPool.query('SELECT id, is_online, last_seen_at FROM users');
      const usersPresence = (q.rows || []).map((r: any) => {
        const presence = computePresenceServer(r.is_online, r.last_seen_at);
        return { id: String(r.id), isOnline: presence.isOnline, lastSeenAt: presence.lastSeenAt };
      });
      const onlineCount = usersPresence.filter((u: any) => u.isOnline).length;
      return res.json({
        ok: true,
        serverTime: nowIso,
        thresholdSeconds: PRESENCE_ONLINE_THRESHOLD_MS / 1000,
        onlineCount,
        users: usersPresence
      });
    } catch (e) {
      console.warn("[PostgreSQL] Notice reading /api/users/presence:", (e as any)?.message || e);
    }
  }
  const store = getCachedData();
  const usersPresence = (store.users || []).map((u: any) => {
    const presence = computePresenceServer(u?.isOnline, u?.lastSeenAt);
    return { id: String(u.id), isOnline: presence.isOnline, lastSeenAt: presence.lastSeenAt };
  });
  return res.json({
    ok: true,
    serverTime: nowIso,
    thresholdSeconds: PRESENCE_ONLINE_THRESHOLD_MS / 1000,
    onlineCount: usersPresence.filter((u: any) => u.isOnline).length,
    users: usersPresence
  });
});

app.post("/api/users/heartbeat", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const { userId } = parsePresenceBodyServer(req.body);
  if (!userId) return res.status(400).json({ ok: false, error: "userId required" });

  const nowIso = new Date().toISOString();
  const store = getCachedData();
  const memIdx = (store.users || []).findIndex((u: any) => u && u.id === userId);
  if (memIdx >= 0) {
    store.users[memIdx] = { ...store.users[memIdx], isOnline: true, lastSeenAt: nowIso };
  }

  if (pgPool) {
    try {
      await pgPool.query(
        `UPDATE users SET is_online = TRUE, last_seen_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [userId]
      );
    } catch (e) {
      console.warn("[PostgreSQL] Notice updating user heartbeat:", (e as any)?.message || e);
    }
  }

  const prev = presenceLastBroadcastMap.get(userId);
  const nowMs = Date.now();
  if (!prev || !prev.isOnline || nowMs - prev.at >= 45000) {
    presenceLastBroadcastMap.set(userId, { isOnline: true, at: nowMs });
    broadcastSse({ type: 'user_presence', userId, isOnline: true, lastSeenAt: nowIso, time: nowMs });
  }
  return res.json({ ok: true, userId, isOnline: true, lastSeenAt: nowIso });
});

app.post("/api/users/offline", express.text({ type: ['text/plain', 'text/*'], limit: '16kb' }), async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const { userId } = parsePresenceBodyServer(req.body);
  if (!userId) return res.status(400).json({ ok: false, error: "userId required" });

  const nowIso = new Date().toISOString();
  const store = getCachedData();
  const memIdx = (store.users || []).findIndex((u: any) => u && u.id === userId);
  if (memIdx >= 0) {
    store.users[memIdx] = { ...store.users[memIdx], isOnline: false, lastSeenAt: nowIso };
  }

  if (pgPool) {
    try {
      await pgPool.query(
        `UPDATE users SET is_online = FALSE, last_seen_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [userId]
      );
    } catch (e) {
      console.warn("[PostgreSQL] Notice marking user offline:", (e as any)?.message || e);
    }
  }

  presenceLastBroadcastMap.set(userId, { isOnline: false, at: Date.now() });
  broadcastSse({ type: 'user_presence', userId, isOnline: false, lastSeenAt: nowIso, time: Date.now() });
  return res.json({ ok: true, userId, isOnline: false, lastSeenAt: nowIso });
});

app.get("/api/users", async (_req, res) => {
  const store = getCachedData();
  if (pgPool) {
    try {
      const q = await pgPool.query('SELECT id, data, notificaciones_activas, is_online, last_seen_at, module_permissions FROM users ORDER BY updated_at DESC');
      const pgUsers = (q.rows || [])
        .map((r: any) => {
          if (!r || !r.data || typeof r.data !== 'object') return null;
          const presence = computePresenceServer(r.is_online, r.last_seen_at ?? r.data.lastSeenAt);
          const mergedModPerms = mergeModulePermissionsFromRow(r);
          return {
            ...r.data,
            id: r.data.id || r.id,
            ...(mergedModPerms ? { modulePermissions: mergedModPerms, permissions: { ...(r.data.permissions || {}), modulePermissions: mergedModPerms } } : {}),
            notificaciones_activas: r.notificaciones_activas !== undefined ? r.notificaciones_activas : (r.data.notificaciones_activas !== false),
            isOnline: presence.isOnline,
            lastSeenAt: presence.lastSeenAt || r.data.lastSeenAt
          };
        })
        .filter(Boolean);
      store.users = pgUsers;
      return res.json(pgUsers);
    } catch (e) {
      console.warn("[PostgreSQL] Notice loading users from DB:", (e as any)?.message || e);
    }
  }
  const deletedSet = new Set(store.deletedIds || []);
  res.json((store.users || []).filter((u: any) => u && u.id && !deletedSet.has(u.id)));
});

// Live auth session profile endpoint (supports query or headers for zero-logout live updates)
app.get("/api/auth/me", async (req, res) => {
  const idQuery = (req.query.id as string) || (req.headers['x-user-id'] as string) || '';
  const emailQuery = (req.query.email as string) || (req.headers['x-user-email'] as string) || '';

  if (!idQuery && !emailQuery) {
    return res.status(400).json({ error: "id or email required" });
  }

  if (pgPool) {
    try {
      const q = await pgPool.query(
        `SELECT data, notificaciones_activas, is_online, last_seen_at, module_permissions FROM users WHERE id = $1 OR (email IS NOT NULL AND LOWER(email) = LOWER($2)) LIMIT 1`,
        [idQuery || '', emailQuery || '']
      );
      if (q && q.rows && q.rows.length > 0 && q.rows[0].data) {
        const presence = computePresenceServer(q.rows[0].is_online, q.rows[0].last_seen_at ?? q.rows[0].data.lastSeenAt);
        const mergedModPerms = mergeModulePermissionsFromRow(q.rows[0]);
        return res.json({
          status: "success",
          user: {
            ...q.rows[0].data,
            ...(mergedModPerms ? { modulePermissions: mergedModPerms, permissions: { ...(q.rows[0].data.permissions || {}), modulePermissions: mergedModPerms } } : {}),
            notificaciones_activas: q.rows[0].notificaciones_activas !== undefined
              ? q.rows[0].notificaciones_activas
              : (q.rows[0].data.notificaciones_activas !== false),
            isOnline: presence.isOnline,
            lastSeenAt: presence.lastSeenAt || q.rows[0].data.lastSeenAt
          }
        });
      }
    } catch (e) {
      console.warn("[PostgreSQL] Error in /api/auth/me:", (e as any)?.message || e);
    }
  }

  const store = getCachedData();
  const found = (store.users || []).find((u: any) =>
    (idQuery && u.id === idQuery) ||
    (emailQuery && u.email && String(u.email).toLowerCase().trim() === String(emailQuery).toLowerCase().trim())
  );

  if (found) {
    return res.json({ status: "success", user: found });
  }
  return res.status(404).json({ error: "User not found" });
});

app.get("/api/users/:id", async (req, res) => {
  const { id } = req.params;
  if (!id) return res.status(400).json({ error: "id required" });

  if (pgPool) {
    try {
      const q = await pgPool.query('SELECT data, notificaciones_activas, is_online, last_seen_at, module_permissions FROM users WHERE id = $1 LIMIT 1', [id]);
      if (q && q.rows && q.rows.length > 0 && q.rows[0].data) {
        const presence = computePresenceServer(q.rows[0].is_online, q.rows[0].last_seen_at ?? q.rows[0].data.lastSeenAt);
        const mergedModPerms = mergeModulePermissionsFromRow(q.rows[0]);
        return res.json({
          status: "success",
          user: {
            ...q.rows[0].data,
            ...(mergedModPerms ? { modulePermissions: mergedModPerms, permissions: { ...(q.rows[0].data.permissions || {}), modulePermissions: mergedModPerms } } : {}),
            notificaciones_activas: q.rows[0].notificaciones_activas !== undefined
              ? q.rows[0].notificaciones_activas
              : (q.rows[0].data.notificaciones_activas !== false),
            isOnline: presence.isOnline,
            lastSeenAt: presence.lastSeenAt || q.rows[0].data.lastSeenAt
          }
        });
      }
    } catch (e) {
      console.warn("[PostgreSQL] Error in GET /api/users/:id:", (e as any)?.message || e);
    }
  }

  const store = getCachedData();
  const found = (store.users || []).find((u: any) => u && u.id === id);
  if (found) {
    return res.json({ status: "success", user: found });
  }
  return res.status(404).json({ error: "User not found" });
});

app.post("/api/users", async (req, res) => {
  const item = req.body;
  if (!item || (!item.id && !item.email)) return res.status(400).json({ error: "Invalid user data" });
  if (!item.id) {
    item.id = `usr-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`;
  }
  if (await isIdDeletedInServer(item.id) && !item.forceRestore) {
    return res.status(410).json({ error: "Deleted", id: item.id });
  }
  const nowIso = new Date().toISOString();
  if (!item.createdAt) item.createdAt = nowIso;
  item.updatedAt = nowIso;
  if (item.notificaciones_activas === undefined) {
    item.notificaciones_activas = item.permissions?.notificaciones_activas !== false;
  }

  const store = getCachedData();
  if (!Array.isArray(store.users)) store.users = [];

  const rawModPermsPost = item.modulePermissions ?? item.permissions?.modulePermissions;
  const cleanModPermsPost = sanitizeIncomingModulePermissions(rawModPermsPost, item);
  if (cleanModPermsPost) {
    item.modulePermissions = cleanModPermsPost;
    item.permissions = { ...(item.permissions || {}), modulePermissions: cleanModPermsPost };
  }

  // Direct SQL execution on PostgreSQL BEFORE committing to memory cache
  if (pgPool) {
    try {
      await pgPool.query(
        `INSERT INTO users (id, data, email, role, notificaciones_activas, module_permissions, updated_at) 
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, CURRENT_TIMESTAMP) 
         ON CONFLICT (id) 
         DO UPDATE SET data = EXCLUDED.data, email = EXCLUDED.email, role = EXCLUDED.role, notificaciones_activas = EXCLUDED.notificaciones_activas, module_permissions = COALESCE(EXCLUDED.module_permissions, users.module_permissions), updated_at = CURRENT_TIMESTAMP`,
        [
          item.id,
          JSON.stringify(item),
          item.email ? String(item.email).toLowerCase().trim() : null,
          item.role || 'técnico',
          item.notificaciones_activas !== false,
          cleanModPermsPost ? JSON.stringify(cleanModPermsPost) : null
        ]
      );
      if (item.forceRestore) {
        await pgPool.query('DELETE FROM deleted_ids WHERE id = $1', [item.id]);
      }
      console.log(`[PostgreSQL] User ${item.id} (${item.displayName}) created/saved in DB.`);
    } catch (pgErr) {
      console.error("[PostgreSQL] Error executing INSERT on users table:", (pgErr as any)?.message || pgErr);
      return res.status(503).json({ error: "PostgreSQL save failed for user" });
    }
  }

  const idx = store.users.findIndex((u: any) => u.id === item.id || (u.email && item.email && u.email.toLowerCase().trim() === item.email.toLowerCase().trim()));
  if (idx >= 0) {
    store.users[idx] = { ...store.users[idx], ...item };
  } else {
    store.users.push(item);
  }

  if (item.forceRestore) {
    unregisterDeletion(item.id);
    delete item.forceRestore;
  }
  scheduleSaveToDisk();
  const clientId = req.headers['x-client-id'] || null;
  broadcastSse({ type: 'user_created', user: item, clientId, time: Date.now() });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ status: "success", user: item });
});

const handleUpdateUserRoute = async (req: express.Request, res: express.Response) => {
  const { id } = req.params;
  const updates = req.body;
  if (!id) return res.status(400).json({ error: "User ID is required" });
  if (await isIdDeletedInServer(id)) return res.status(410).json({ error: "Deleted", id });

  const store = getCachedData();
  if (!Array.isArray(store.users)) store.users = [];
  const existingIdx = store.users.findIndex((u: any) => u.id === id);
  const existingUser = existingIdx >= 0 ? store.users[existingIdx] : (pgPool ? await pgGet('users', id) : null);
  const nowIso = new Date().toISOString();

  const finalUser: any = existingUser
    ? {
        ...existingUser,
        ...updates,
        id,
        updatedAt: nowIso
      }
    : {
        ...updates,
        id,
        createdAt: updates.createdAt || nowIso,
        updatedAt: nowIso
      };
  if (finalUser.notificaciones_activas === undefined) {
    finalUser.notificaciones_activas = finalUser.permissions?.notificaciones_activas !== false;
  }
  const rawModPermsUpdate = updates?.modulePermissions ?? updates?.permissions?.modulePermissions ?? existingUser?.modulePermissions ?? existingUser?.permissions?.modulePermissions;
  const cleanModPermsUpdate = sanitizeIncomingModulePermissions(rawModPermsUpdate, finalUser);
  if (cleanModPermsUpdate) {
    finalUser.modulePermissions = cleanModPermsUpdate;
    finalUser.permissions = { ...(finalUser.permissions || {}), modulePermissions: cleanModPermsUpdate };
  }

  // Direct SQL execution on PostgreSQL BEFORE committing to memory cache
  if (pgPool) {
    try {
      const updateResult = await pgPool.query(
        `UPDATE users 
         SET data = $1, email = $2, role = $3, notificaciones_activas = $4, module_permissions = COALESCE($5::jsonb, module_permissions), updated_at = CURRENT_TIMESTAMP 
         WHERE id = $6`,
        [
          JSON.stringify(finalUser),
          finalUser.email ? String(finalUser.email).toLowerCase().trim() : null,
          finalUser.role || 'técnico',
          finalUser.notificaciones_activas !== false,
          cleanModPermsUpdate ? JSON.stringify(cleanModPermsUpdate) : null,
          id
        ]
      );

      if (updateResult.rowCount === 0) {
        await pgPool.query(
          `INSERT INTO users (id, data, email, role, notificaciones_activas, module_permissions, updated_at) 
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, CURRENT_TIMESTAMP) 
           ON CONFLICT (id) 
           DO UPDATE SET data = EXCLUDED.data, email = EXCLUDED.email, role = EXCLUDED.role, notificaciones_activas = EXCLUDED.notificaciones_activas, module_permissions = COALESCE(EXCLUDED.module_permissions, users.module_permissions), updated_at = CURRENT_TIMESTAMP`,
          [
            id,
            JSON.stringify(finalUser),
            finalUser.email ? String(finalUser.email).toLowerCase().trim() : null,
            finalUser.role || 'técnico',
            finalUser.notificaciones_activas !== false,
            cleanModPermsUpdate ? JSON.stringify(cleanModPermsUpdate) : null
          ]
        );
      }
      console.log(`[PostgreSQL] User ${id} (${finalUser.displayName}) updated in DB successfully.`);
    } catch (pgErr) {
      console.error("[PostgreSQL] Error executing UPDATE on users table:", (pgErr as any)?.message || pgErr);
      return res.status(503).json({ error: "PostgreSQL save failed for user update" });
    }
  }

  if (existingIdx >= 0) {
    store.users[existingIdx] = finalUser;
  } else {
    store.users.push(finalUser);
  }

  scheduleSaveToDisk();
  const clientId = req.headers['x-client-id'] || null;
  broadcastSse({ type: 'user_updated', user: finalUser, clientId, time: Date.now() });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ status: "success", user: finalUser });
};

app.put("/api/users/:id", handleUpdateUserRoute);
app.patch("/api/users/:id", handleUpdateUserRoute);

// 9. App Data & Singletons (schedule_config, app_version, round_template)
app.get("/api/app-data/:id", async (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  const { id } = req.params;
  const store = getCachedData();
  if (!store.appData) store.appData = {};
  if (pgPool) {
    const dbData = await pgGet('app_data', id);
    if (dbData) {
      if (id === 'round_template') {
        if ((!Array.isArray(dbData.items) || dbData.items.length === 0) && dbData.clearedByUser !== true) {
          await ensureHistoricalRoundsLoadedServer();
        }
        const healedItems = mergeBaselineRoundTemplateServer(
          dbData.items,
          dbData.deletedCheckpointIds,
          dbData.clearedByUser
        );
        const result = { ...dbData, items: healedItems };
        store.appData[id] = result;
        store.roundTemplate = healedItems;
        return res.json(result);
      }
      store.appData[id] = dbData;
      return res.json(dbData);
    }
  }
  if (id === 'round_template') {
    const localMeta = store.appData[id] || {};
    const curItems = localMeta.items || store.roundTemplate;
    if ((!Array.isArray(curItems) || curItems.length === 0) && localMeta.clearedByUser !== true) {
      await ensureHistoricalRoundsLoadedServer();
    }
    const healedItems = mergeBaselineRoundTemplateServer(
      curItems,
      localMeta.deletedCheckpointIds,
      localMeta.clearedByUser
    );
    const result = { ...localMeta, items: healedItems };
    store.appData[id] = result;
    store.roundTemplate = healedItems;
    return res.json(result);
  }
  if (store.appData[id]) {
    return res.json(store.appData[id]);
  }
  res.json({});
});
app.post("/api/app-data/:id", async (req, res) => {
  const { id } = req.params;
  const payload = req.body || {};
  const store = getCachedData();
  if (!store.appData) store.appData = {};
  let existing = store.appData[id];
  if (!existing && pgPool) {
    existing = await pgGet('app_data', id);
  }
  const mergedAppData = {
    ...(existing || {}),
    ...payload,
    updatedAt: monotonicUpdatedAt(existing, payload?.updatedAt)
  };
  if (id === 'round_template' && Array.isArray(mergedAppData.items)) {
    mergedAppData.items = mergeBaselineRoundTemplateServer(
      mergedAppData.items,
      mergedAppData.deletedCheckpointIds,
      mergedAppData.clearedByUser
    );
  }
  const pgOk = await pgUpsert('app_data', id, mergedAppData);
  if (pgPool && !pgOk) {
    return res.status(503).json({ error: "PostgreSQL save failed for app_data" });
  }
  store.appData[id] = mergedAppData;
  if (id === 'round_template' && Array.isArray(mergedAppData.items)) {
    store.roundTemplate = mergedAppData.items;
  }
  scheduleSaveToDisk();
  const clientId = req.headers['x-client-id'] || null;
  broadcastSse({ type: 'app_data_updated', id, data: mergedAppData, clientId, time: Date.now() });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ status: "success", data: mergedAppData });
});

// 10. Settings
app.get("/api/settings", (_req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  const store = getCachedData();
  res.json(store.settings || {});
});
app.post("/api/settings", async (req, res) => {
  const store = getCachedData();
  const nextSettings = { ...(store.settings || {}), ...req.body };
  const pgOk = await pgUpsert('settings', 'app_settings', nextSettings);
  if (pgPool && !pgOk) {
    return res.status(503).json({ error: "PostgreSQL save failed for settings" });
  }
  store.settings = nextSettings;
  scheduleSaveToDisk();
  const clientId = req.headers['x-client-id'] || null;
  broadcastSse({ type: 'settings_updated', settings: store.settings, clientId, time: Date.now() });
  broadcastSse({ type: 'data_updated', clientId, time: Date.now() });
  res.json({ status: "success", settings: store.settings });
});

app.post("/api/broadcast", (req, res) => {
  broadcastSse(req.body);
  res.json({ status: "ok" });
});

app.post("/api/ai/read-meter", async (req, res) => {
  try {
    const { image, meterType, context } = req.body;
    if (!image) {
      return res.status(400).json({ error: "No se proporcionó imagen" });
    }

    let base64Data = image;
    let mimeType = "image/jpeg";
    if (image.startsWith("data:")) {
      const match = image.match(/^data:([^;]+);base64,(.+)$/);
      if (match) {
        mimeType = match[1];
        base64Data = match[2];
      }
    }

    const prompt = `Analiza la imagen adjunta de este contador, manómetro o instrumento de medición técnica hotelera / industrial (${meterType || 'contador general o manómetro'}).
Tu tarea es leer con la máxima precisión posible el valor numérico visible que marca el contador o aguja/pantalla digital (contador de agua fría en m³, contador de electricidad en kWh, contador de gas en m³, manómetro en PSI/bar, termómetro en °C, nivel de cloro ppm, pH, etc.).

Debes responder ÚNICAMENTE con un objeto JSON con el siguiente esquema:
{
  "value": number (el valor numérico principal detectado como número, por ejemplo 1482 o 254.3. Si tiene decimales en números rojos o en diales secundarios inclúyelos adecuadamente. Si no puedes detectar un número con certeza, pon null),
  "rawText": string (el texto o dígitos exactos tal como se ven en los rodillos o display LCD, ej "001482.35" o "4.2 bar"),
  "unit": string (la unidad detectada o supuesta ej "m³", "kWh", "PSI", "bar", "°C", "ppm"),
  "confidence": "high" | "medium" | "low",
  "meterType": string (ej. "Contador de Agua", "Contador Eléctrico", "Contador de Gas", "Manómetro de Presión", "Termómetro"),
  "notes": string (comentario breve en español sobre la lectura, ej. "Lectura nítida en display analógico", o advertencia si la imagen es algo borrosa)
}`;

    const response = await ai.models.generateContent({
      model: "gemini-3.8-flash",
      contents: [
        {
          inlineData: {
            mimeType,
            data: base64Data,
          },
        },
        { text: prompt },
      ],
      config: {
        responseMimeType: "application/json",
      },
    });

    const text = response.text || "{}";
    let parsedResult;
    try {
      parsedResult = JSON.parse(text);
    } catch {
      const clean = text.replace(/```json/g, "").replace(/```/g, "").trim();
      parsedResult = JSON.parse(clean);
    }

    return res.json({
      success: true,
      result: parsedResult,
    });
  } catch (error: any) {
    console.error("Error in /api/ai/read-meter:", error);
    return res.status(500).json({
      success: false,
      error: error?.message || "Error al procesar la imagen del contador",
    });
  }
});

// Manifest and PWA Assets handlers with compliant headers for Google Chrome installability
app.get(['/manifest.json', '/manifest.webmanifest'], (req, res) => {
  const manifestPath = path.join(process.cwd(), 'public', 'manifest.json');
  res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (fs.existsSync(manifestPath)) {
    return res.sendFile(manifestPath);
  }
  return res.status(404).end();
});

app.get(['/pwa-192x192.png', '/pwa-512x512.png', '/pwa-maskable-512x512.png', '/apple-touch-icon.png'], (req, res) => {
  const iconName = path.basename(req.path);
  const iconPath = path.join(process.cwd(), 'public', iconName);
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (fs.existsSync(iconPath)) {
    return res.sendFile(iconPath);
  }
  return res.status(404).end();
});

// Service Worker & PWA endpoint handlers to prevent MIME-type mismatch (text/html) and failed update checks
app.get(['/sw.js', '/sw.js*'], (req, res) => {
  const swPath = path.join(process.cwd(), 'public', 'sw.js');
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Service-Worker-Allowed', '/');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  if (fs.existsSync(swPath)) {
    return res.sendFile(swPath);
  }
  return res.status(200).send('// fallback sw');
});

app.get(['/sw-notifications.js', '/sw-notifications.js*'], (req, res) => {
  const swPath = path.join(process.cwd(), 'public', 'sw-notifications.js');
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Service-Worker-Allowed', '/');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  if (fs.existsSync(swPath)) {
    return res.sendFile(swPath);
  }
  return res.status(200).send('// fallback sw-notifications');
});

app.get(['/dev-sw.js', '/dev-sw.js*'], (req, res, next) => {
  const swPath = path.join(process.cwd(), 'dev-dist', 'sw.js');
  if (fs.existsSync(swPath)) {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Service-Worker-Allowed', '/');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    return res.sendFile(swPath);
  }
  next();
});

app.get('/workbox-:chunk.js', (req, res, next) => {
  const wbPath = path.join(process.cwd(), 'dev-dist', `workbox-${req.params.chunk}.js`);
  if (fs.existsSync(wbPath)) {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    return res.sendFile(wbPath);
  }
  next();
});

app.get(['/registerSW.js', '/registerSW.js*'], (req, res) => {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  return res.status(200).send('if ("serviceWorker" in navigator) { navigator.serviceWorker.getRegistrations().then(function(regs) { for (var i = 0; i < regs.length; i++) { regs[i].unregister(); } }); } if ("caches" in window) { caches.keys().then(function(keys) { for (var j = 0; j < keys.length; j++) { caches.delete(keys[j]); } }); }');
});

// Serve assets folder if available to prevent 404 or index.html fallback for scripts
app.use('/assets', (req, res, next) => {
  const distAssetsPath = path.join(process.cwd(), 'dist', 'assets');
  if (fs.existsSync(distAssetsPath)) {
    return express.static(distAssetsPath, {
      maxAge: '1y',
      immutable: true
    })(req, res, next);
  }
  next();
});

// Guard all SW requests to ensure correct JavaScript MIME type and avoid Vite fallback to index.html
app.use((req, res, next) => {
  const url = req.url || '';
  if (url.includes('dev-sw.js') || url.includes('/sw.js') || url.includes('sw-notifications.js') || url.includes('registerSW.js')) {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Service-Worker-Allowed', '/');
    if (req.method === 'HEAD') {
      return res.status(200).end();
    }
  }
  next();
});

async function migrateLegacyDiskFilesToBlobs() {
  if (!pgPool) return;
  try {
    // 1. Backfill document_blobs desde stored_files existentes que aún no estén en document_blobs
    await pgPool.query(`
      INSERT INTO document_blobs (file_id, file_data, mime_type, size_bytes, sha256, original_filename, version, updated_at)
      SELECT sf.id,
             sf.file_data,
             COALESCE(NULLIF(sf.mime_type, ''), 'application/octet-stream'),
             COALESCE(NULLIF(sf.file_size, 0), octet_length(sf.file_data)),
             COALESCE(NULLIF(sf.checksum, ''), encode(sha256(sf.file_data), 'hex')),
             COALESCE(NULLIF(sf.original_name, ''), sf.id),
             COALESCE(sf.version, 1),
             COALESCE(sf.updated_at, CURRENT_TIMESTAMP)
      FROM stored_files sf
      LEFT JOIN document_blobs db ON db.file_id = sf.id
      WHERE db.file_id IS NULL AND sf.file_data IS NOT NULL AND octet_length(sf.file_data) > 0
      ON CONFLICT (file_id) DO NOTHING
    `).catch(() => {});

    // 2. Migrar cualquier referencia legacy en disco (/uploads/...) que falte en document_blobs sin borrar nada
    const refsQ = await pgPool.query(`
      SELECT u.id, u.stored_file_id, u.data->>'name' AS doc_name, u.data->>'mimeType' AS mime_type,
             u.data->>'type' AS doc_type, u.data->>'originalExtension' AS orig_ext,
             u.data->>'localPath' AS legacy_local_path, u.data->>'filePath' AS legacy_file_path,
             u.data->>'diskPath' AS legacy_disk_path, u.data->>'url' AS legacy_url
      FROM uploaded_documents u
      LEFT JOIN document_blobs db ON (db.file_id = u.id OR db.file_id = u.stored_file_id)
      WHERE db.file_id IS NULL
      LIMIT 200
    `).catch(() => ({ rows: [] as any[] }));

    let migratedCount = 0;
    const allowedUploadsRoot = path.resolve(process.cwd(), 'uploads');
    for (const row of refsQ.rows || []) {
      const candidates = [
        row.legacy_local_path,
        row.legacy_file_path,
        row.legacy_disk_path,
        typeof row.legacy_url === 'string' && row.legacy_url.startsWith('/uploads/') ? `.${row.legacy_url}` : null
      ].filter((p): p is string => typeof p === 'string' && p.trim().length > 0);

      for (const cand of candidates) {
        try {
          const resolvedCand = path.resolve(process.cwd(), cand.trim());
          if (!resolvedCand.startsWith(allowedUploadsRoot + path.sep)) continue;
          if (!fs.existsSync(resolvedCand) || !fs.statSync(resolvedCand).isFile()) continue;
          const diskBuf = fs.readFileSync(resolvedCand);
          if (!diskBuf || diskBuf.length <= 0) continue;
          const { fileName, rawMime } = resolveFileMetaServer(
            row.doc_name || path.basename(resolvedCand),
            row.mime_type,
            row.orig_ext,
            row.doc_type
          );
          const sfId = row.stored_file_id || `sf-${row.id}`;
          await upsertStoredFileBinaryServer(sfId, diskBuf, fileName, rawMime, undefined, {
            entityType: 'disk_migration',
            entityId: row.id
          });
          await pgPool.query(
            `UPDATE uploaded_documents SET stored_file_id = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
            [row.id, sfId]
          ).catch(() => {});
          migratedCount++;
          break;
        } catch {}
      }
    }
    if (migratedCount > 0) {
      console.log(`[PostgreSQL] Migración automática completada: ${migratedCount} archivo(s) legacy copiados a document_blobs.`);
    }
  } catch (err: any) {
    console.warn('[PostgreSQL] Notice in migrateLegacyDiskFilesToBlobs:', err?.message || err);
  }
}

async function startServer() {
  dbInitPromise = (async () => {
    try {
      await initPostgresSchema();
      await ensureWebPushInitialized();
      startPushRetryWorker();
      void migrateLegacyDiskFilesToBlobs();
      if (!pgPool && !fs.existsSync(DATA_FILE)) {
        memoryCache = await buildInitialSeedData();
      }
    } finally {
      dbInitCompleted = true;
    }
  })();

  const distPath = path.join(process.cwd(), 'dist');

  // Vite middleware for development (bind port immediately so /api/health responds right away)
  if (process.env.NODE_ENV !== "production") {
    let viteInstance: any = null;
    let viteMiddleware: express.RequestHandler | null = null;
    const viteInitPromise = (async () => {
      try {
        const { createServer: createViteServer } = await import("vite");
        const vite = await createViteServer({
          server: {
            middlewareMode: true,
            allowedHosts: true,
            ...(process.env.DISABLE_HMR === 'true' ? { hmr: false } : {}),
          },
          appType: "spa",
        });
        viteInstance = vite;
        viteMiddleware = vite.middlewares;
      } catch (viteErr: any) {
        console.error('[Server] Vite middleware initialization error:', viteErr?.message || viteErr);
      }
    })();

    app.use(async (req, res, next) => {
      if (req.url.startsWith('/api')) return next();
      if (!viteMiddleware) {
        await viteInitPromise;
      }
      if (viteMiddleware) {
        return viteMiddleware(req, res, next);
      }
      return next();
    });

    // Universal HTML handler in development using Vite HTML transformation
    app.get('*', async (req, res, next) => {
      if (req.url.startsWith('/api')) return next();
      if (!viteInstance) {
        await viteInitPromise;
      }
      try {
        const rootIndex = path.join(process.cwd(), 'index.html');
        if (fs.existsSync(rootIndex)) {
          let template = fs.readFileSync(rootIndex, 'utf-8');
          if (viteInstance) {
            template = await viteInstance.transformIndexHtml(req.originalUrl, template);
          }
          return res.status(200).set({ 'Content-Type': 'text/html' }).end(template);
        }
      } catch (e: any) {
        if (viteInstance) viteInstance.ssrFixStacktrace(e);
        return next(e);
      }
      next();
    });
  } else {
    app.use(express.static(distPath, {
      maxAge: '1d',
      index: 'index.html',
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('index.html') || filePath.endsWith('sw.js') || filePath.endsWith('manifest.webmanifest')) {
          res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        }
      }
    }));
    app.get('*', (req, res, next) => {
      if (req.url.startsWith('/api')) return next();
      const distIndex = path.join(distPath, 'index.html');
      if (fs.existsSync(distIndex)) {
        return res.sendFile(distIndex);
      }
      next();
    });
  }

  // Universal fallback for any GET route to prevent "Cannot GET"
  app.use((req, res) => {
    if (req.method === 'GET' && !req.url.startsWith('/api')) {
      const distIndex = path.join(distPath, 'index.html');
      if (fs.existsSync(distIndex)) {
        return res.sendFile(distIndex);
      }
      const rootIndex = path.join(process.cwd(), 'index.html');
      if (fs.existsSync(rootIndex)) {
        return res.sendFile(rootIndex);
      }
    }
    res.status(404).send('Not Found');
  });

  // Global Express error handler: report real HTTP status & reason (e.g., 413 for Multer LIMIT_FILE_SIZE)
  app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    console.error('[Server Internal Error]:', {
      method: req.method,
      path: req.originalUrl,
      code: err?.code,
      status: err?.status || err?.statusCode,
      message: err?.message || err
    });
    if (res.headersSent) return next(err);
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          saved: false,
          code: err.code,
          error: 'El archivo supera el límite máximo permitido de 50 MB.'
        });
      }
      return res.status(400).json({
        saved: false,
        code: err.code,
        error: `Error en la carga del archivo (${err.code}): ${err.message}`
      });
    }
    if (err?.type === 'entity.too.large' || err?.status === 413) {
      return res.status(413).json({
        saved: false,
        code: 'PAYLOAD_TOO_LARGE',
        error: 'El tamaño de la solicitud supera el límite permitido del servidor.'
      });
    }
    res.status(err?.status || 500).json({
      saved: false,
      code: err?.code || 'INTERNAL_SERVER_ERROR',
      error: err?.message || 'Error interno en el servidor'
    });
  });

  const httpServer = app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
    console.log('[Server] System operational and synchronized with PostgreSQL/Storage.');
  });
  httpServer.setTimeout(300000);
  httpServer.requestTimeout = 300000;
  httpServer.keepAliveTimeout = 65000;
  httpServer.headersTimeout = 310000;
}

startServer();
