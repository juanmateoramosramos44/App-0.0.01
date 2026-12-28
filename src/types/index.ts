export type NavigationTab = 
  | 'dashboard' 
  | 'rondas' 
  | 'bitacora'
  | 'contadores'
  | 'hojas_vida' 
  | 'incidencias' 
  | 'solicitudes'
  | 'tareas'
  | 'usuarios'
  | 'configuraciones'
  | 'horarios';

export type RoleMode = 'tecnico' | 'admin';

export type RoundShift = 'manana' | 'tarde' | 'noche';

export interface RoundMeasurementField {
  id: string;
  name?: string;
  unit?: string;
  minValue?: number;
  maxValue?: number;
  value?: number | string;
  ampState?: string;
  lastNonZeroValue?: number;
  includeButtons?: boolean;
  options?: string[];
  buttonActions?: Record<string, { color?: string; actionType?: string; requireNotes?: boolean }>;
  statusValue?: string;
  photoUrl?: string;
  photos?: string[];
  photoClientIds?: Record<string, string>;
  photoMode?: 'none' | 'normal' | 'ai' | 'both';
  allowPhoto?: boolean;
}

export interface RoundCheckpoint {
  id: string;
  area: string;
  equipmentRef?: string;
  title: string;
  type: 'numeric' | 'boolean' | 'options' | 'ok_nok' | 'text' | 'multi_numeric';
  unit?: string;
  minValue?: number;
  maxValue?: number;
  options?: string[];
  measurementFields?: RoundMeasurementField[];
  statusValue?: string;
  ampState?: string;
  lastNonZeroValue?: number;
  includeStatusButtons?: boolean;
  buttonActions?: Record<string, { color?: string; actionType?: string; requireNotes?: boolean }>;
  suggestedNotes?: string[];
  currentValue?: string | number | boolean | Record<string, any>;
  notes?: string;
  instructions?: string;
  allowNotes?: boolean;
  requireNotesOnFailure?: boolean;
  isCritical?: boolean;
  category?: string;
  icon?: string;
  anomalyId?: string;
  isAlarmActive?: boolean;
  alarmReason?: string;
  photoUrl?: string;
  photos?: string[];
  photoClientIds?: Record<string, string>;
  photoMode?: 'none' | 'normal' | 'ai' | 'both';
  allowPhoto?: boolean;
  photoRequired?: boolean;
}

export interface RoundAnomaly {
  id: string;
  area: string;
  equipmentId?: string;
  equipmentTag?: string;
  title: string;
  description: string;
  severity: 'baja' | 'media' | 'alta' | 'urgente';
  status: 'pendiente' | 'en_atencion' | 'solucionado';
  registeredBy: string;
  timestamp: string;
  photoUrl?: string;
  photos?: string[];
  photoClientIds?: Record<string, string>;
  resolvedBy?: string;
  resolvedAt?: string;
  resolutionNotes?: string;
}

export type Incident = RoundAnomaly;

export interface HotelRequest {
  id: string;
  title: string;
  description: string;
  location: string; // e.g. "Habitación 302", "Lobby", "Restaurante"
  category: 'habitacion' | 'mantenimiento_general' | 'plomeria' | 'electricidad' | 'climatizacion' | 'limpieza' | 'mobiliario' | 'otro';
  priority: 'baja' | 'media' | 'alta' | 'urgente';
  status: 'pendiente' | 'en_proceso' | 'resuelto' | 'cancelado';
  requestedBy: string;
  requestedByEmail?: string;
  requestedById?: string;
  assignedTo?: string;
  assignedToId?: string;
  assignedToEmail?: string;
  createdAt: string;
  updatedAt?: string;
  resolvedAt?: string;
  notes?: string;
}

export interface DailyRound {
  id: string;
  date: string; // YYYY-MM-DD
  time: string; // HH:mm
  startTime?: string;
  endTime?: string;
  shift: RoundShift;
  technicianName: string;
  technicianSignature?: string;
  signatureName?: string;
  userId?: string;
  technicianId?: string;
  userEmail?: string;
  status: 'completada' | 'en_progreso' | 'incompleta' | 'reabierta' | 'pendiente';
  isReopened?: boolean;
  reopenedAt?: string;
  checkpoints: RoundCheckpoint[];
  anomaliesCount: number;
  anomalies: RoundAnomaly[];
  photos?: string[];
  photoClientIds?: Record<string, string>;
  deletedPhotoKeys?: string[];
  meterReadings: {
    waterCubicMeters?: number;
    electricKwh?: number;
    gasCubicMeters?: number;
    waterMeterPhotoUrl?: string;
    waterMeterPhotos?: string[];
    waterPhotoClientIds?: Record<string, string>;
    electricMeterPhotoUrl?: string;
    electricMeterPhotos?: string[];
    electricPhotoClientIds?: Record<string, string>;
    gasMeterPhotoUrl?: string;
    gasMeterPhotos?: string[];
    gasPhotoClientIds?: Record<string, string>;
    customPhotos?: Record<string, string>;
    customMeters?: Record<string, { id?: string; name: string; unit: string; value?: number | string; photoUrl?: string; photos?: string[]; photoClientIds?: Record<string, string> }>;
    poolPh?: number;
    poolChlorinePpm?: number;
    hotWaterSupplyTempC?: number;
    hotWaterReturnTempC?: number;
    mainWaterPressurePsi?: number;
  };
  generalNotes: string;
  compliancePercentage: number;
  progress?: number;
  lastUpdated?: string;
  lastHeartbeat?: string;
  completedAt?: string;
  photosDeferred?: boolean;
  photoCount?: number;
  clientMutationId?: string;
  preserveServerPhotos?: boolean;
}

export interface HotelInfo {
  hotelName: string;
  propertyCode: string;
  totalRooms: number;
  chiefEngineer: string;
  city: string;
  address: string;
  contactPhone: string;
  emergencyPhone: string;
  logoUrl?: string;
  standardRooms?: number;
  vipRooms?: number;
  juniorSuites?: number;
  apartments?: number;
  apartmentsWithJacuzzi?: number;
  defaultOccupancyPercentage?: number;
  arrivalsToday?: number;
  departuresToday?: number;
  arrivalsTomorrow?: number;
}

export interface DocumentFolder {
  id: string;
  name: string;
  parentFolderId?: string | null;
  color?: string;
  description?: string;
  title?: string;
  category?: string;
  status?: string;
  tags?: string[];
  createdBy?: string;
  createdAt: string;
  updatedAt?: string;
}

export type UserRole = 'admin' | 'supervisor' | 'técnico' | 'housekeeping' | 'ayb' | 'sastra' | 'cocina';
export type UserStatus = 'active' | 'inactive';

export interface UserPermissions {
  canEditSettings: boolean;
  canDeleteRecords: boolean;
  canManageUsers: boolean;
  notificaciones_activas?: boolean; // Control maestro desde PostgreSQL para habilitar/deshabilitar notificaciones Push
  canStartRounds?: boolean;        // Permiso para iniciar/ejecutar nuevas rondas (botón Iniciar Nueva Ronda)
  notifyRoundInProgress?: boolean; // Permiso para recibir notificaciones cuando un compañero inicia o realiza una ronda
  notifyRounds?: boolean;          // Recibir notificaciones de Rondas
  notifyRequests?: boolean;        // Recibir notificaciones de Solicitudes
  notifyTasks?: boolean;           // Recibir notificaciones de Tareas
  notifyIncidents?: boolean;       // Recibir notificaciones de Inconvenientes / Averías
  modulePermissions?: Record<string, 'view' | 'edit'>; // Permiso granular por módulo ('view' = solo ver, 'edit' = gestionar), incluso para admins
}

export interface User {
  id: string;
  email: string;
  displayName: string;
  name?: string;
  phone?: string;
  role: UserRole;
  password?: string;
  department?: string;
  permissions: UserPermissions;
  modulePermissions?: Record<string, 'view' | 'edit'>;
  status: UserStatus;
  visibleSections: string[];
  notificaciones_activas?: boolean;
  canStartRounds?: boolean;
  notifyRoundInProgress?: boolean;
  notifyRounds?: boolean;
  notifyRequests?: boolean;
  notifyTasks?: boolean;
  notifyIncidents?: boolean;
  createdAt: string;
  updatedAt?: string;
  lastSeenAt?: string;
  isOnline?: boolean;
}

export interface CellStyleInfo {
  bgColor?: string;
  textColor?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  fontSize?: number;
  fontFamily?: string;
  align?: 'left' | 'center' | 'right' | 'justify';
  valign?: 'top' | 'middle' | 'bottom';
  wrapText?: boolean;
  borderTop?: string;
  borderRight?: string;
  borderBottom?: string;
  borderLeft?: string;
  numFmt?: string;
}

export interface ExcelMergeRange {
  startRow: number; // 0-indexed relative to sheet grid
  startCol: number; // 0-indexed
  endRow: number;   // 0-indexed inclusive
  endCol: number;   // 0-indexed inclusive
}

export interface ExcelSheetImage {
  id: string;
  src: string;
  extension?: 'png' | 'jpeg' | 'gif';
  left: number;
  top: number;
  width: number;
  height: number;
  tlCol?: number;
  tlRow?: number;
  brCol?: number;
  brRow?: number;
  editAs?: string;
}

export interface UploadedDocumentSheet {
  name: string;
  headers: string[];
  rows: (string | number | boolean | null)[][];
  totalColumns?: number;
  totalRows?: number;
  cellStyles?: Record<string, CellStyleInfo>; // Key format "rowIdx-colIdx"
  cellFormulas?: Record<string, string>; // Key format "rowIdx-colIdx"
  cellDisplayValues?: Record<string, string>; // Key format "rowIdx-colIdx" (formatted display text)
  colWidths?: number[]; // Column widths in pixels
  rowHeights?: Record<number, number>; // Row heights in pixels (0-indexed)
  merges?: ExcelMergeRange[];
  images?: ExcelSheetImage[];
  isRawGrid?: boolean; // True when rows[0..] represent exact Excel row 1..N without stripping top rows
  showGridLines?: boolean;
  frozenRows?: number;
  frozenCols?: number;
  headerBgColor?: string;
  headerTextColor?: string;
  tabColor?: string;
  defaultRowHeightPx?: number;
  defaultColWidthPx?: number;
  editedStyleCoords?: string[];
  isDeferred?: boolean;
}

export interface UploadedDocument {
  id: string;
  name: string;
  uploadDate: string;
  updatedAt?: string;
  uploadedBy: string;
  sizeBytes: number;
  type: 'excel' | 'pdf' | 'image' | 'csv' | 'otro';
  mimeType?: string;
  originalExtension?: string;
  sheets: UploadedDocumentSheet[];
  totalRows: number;
  totalColumns: number;
  rawBase64?: string;
  masterRawBase64?: string;
  hasRawBinary?: boolean;
  isDeferredPayload?: boolean;
  sheetsModifiedAfterRaw?: boolean;
  sha256?: string;
  version?: number;
  notes?: string;
  title?: string;
  category?: string;
  status?: string;
  tags?: string[];
  storedFileId?: string;
  folderId?: string; // ID of the folder this document belongs to
  sortOrder?: number; // Persistent consecutive order assigned on upload
}

export interface SystemSettings {
  hotelInfo: HotelInfo;
  pressureUnit: 'psi' | 'bar';
  tempUnit: 'c' | 'f';
  flowUnit: 'gpm' | 'm3h';
  listSelectorStyle: 'segmented' | 'popover' | 'cards' | 'bottomSheet';
  alertThresholds: {
    defaultMinBoosterPsi: number;
    defaultMaxBoosterPsi: number;
    defaultMaxPumpTempC: number;
    defaultMaxVibrationMmS: number;
    defaultMaxCurrentUnbalancePercent: number;
    poolMinPh: number;
    poolMaxPh: number;
    poolMinChlorinePpm: number;
    poolMaxChlorinePpm: number;
  };
  adminPin: string;
  technicians: string[];
}

export type TaskPriority = 'baja' | 'media' | 'alta' | 'urgente';
export type TaskStatus = 'pendiente' | 'en_progreso' | 'completada' | 'cancelada';
export type TaskCategory = 
  | 'mantenimiento' 
  | 'reparacion' 
  | 'revision' 
  | 'limpieza_tecnica' 
  | 'compra_repuesto' 
  | 'inspeccion' 
  | 'electrico' 
  | 'plomeria' 
  | 'climatizacion' 
  | 'cerrajeria' 
  | 'pintura' 
  | 'otro';

export interface TaskChecklistItem {
  id: string;
  text: string;
  completed: boolean;
  completedAt?: string;
  completedBy?: string;
}

export interface TaskComment {
  id: string;
  userId: string;
  userName: string;
  userRole?: string;
  text: string;
  timestamp: string;
  photos?: string[];
  progressPercent?: number;
  isProgressLog?: boolean;
}

export interface MaintenanceTask {
  id: string;
  title: string;
  description: string;
  assignedToId?: string;
  assignedToIds?: string[];
  assignedToName: string;
  assignedToNames?: string[];
  assignedToDepartment?: string;
  createdById: string;
  createdByName: string;
  createdByRole?: string;
  priority: TaskPriority;
  status: TaskStatus;
  category: TaskCategory;
  area: string;
  equipmentId?: string;
  equipmentTag?: string;
  equipmentName?: string;
  dueDate?: string; // YYYY-MM-DD
  dueTime?: string; // HH:mm
  estimatedMinutes?: number;
  checklist: TaskChecklistItem[];
  comments: TaskComment[];
  photos?: string[];
  completionNotes?: string;
  completionPhotos?: string[];
  requirePhoto?: boolean;
  reviewStatus?: 'pending_review' | 'approved' | 'rejected' | null;
  reviewedById?: string;
  reviewedByName?: string;
  reviewedAt?: string;
  reviewComment?: string;
  completedAt?: string;
  completedBy?: string;
  startedAt?: string;
  reopenedAt?: string;
  reopenedBy?: string;
  createdAt: string;
  updatedAt?: string;
}

export interface TaskAuditLogEntry {
  id: number | string;
  taskId: string;
  action: 'creada' | 'iniciada' | 'cerrada' | 'reabierta' | 'fecha_pospuesta' | 'editada' | 'aprobada' | 'devuelta' | string;
  userId?: string | null;
  userName?: string | null;
  details?: Record<string, any> | null;
  createdAt: string;
  taskTitle?: string;
  taskArea?: string;
  taskPriority?: string;
  taskStatus?: string;
}

export interface PersistentNotification {
  id: number | string;
  userId?: string | null;
  type: string;
  title: string;
  message: string;
  body?: string;
  referenceId?: string | null;
  isRead: boolean;
  createdAt: string;
}

export interface TaskStatsPersonSummary {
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
}

export interface TaskStatsResponse {
  generatedAt: string;
  todayStr: string;
  summary: {
    total: number;
    pendientes: number;
    enProgreso: number;
    completadas: number;
    reabiertas: number;
    vencidasActivas: number;
    completadasConRetraso: number;
    vencidasTotal: number;
    byPriority: {
      urgente: number;
      alta: number;
      media: number;
      baja: number;
    };
  };
  byPerson: TaskStatsPersonSummary[];
  auditLogs: TaskAuditLogEntry[];
}

export type AuditEventType = 
  | 'auto_correction' 
  | 'data_sync' 
  | 'audit_check' 
  | 'manual_repair' 
  | 'status_change' 
  | 'entity_creation' 
  | 'entity_deletion'
  | 'settings_update';

export interface AuditLogEntry {
  id: string;
  timestamp: string;
  type: AuditEventType;
  entity: 'tasks' | 'incidents' | 'requests' | 'rounds' | 'settings' | 'system';
  entityId?: string;
  action: string;
  details: string;
  user?: string;
  status: 'success' | 'warning' | 'info';
  changes?: {
    field: string;
    oldValue?: any;
    newValue?: any;
  }[];
}

export type ShiftType = 'manana' | 'tarde' | 'noche' | 'diurno' | 'supervisor' | 'descanso' | 'no_remunerado' | 'guardia_24h' | 'personalizado' | 'vacaciones' | 'stay' | 'cumpleanos';

export interface TechnicianSchedule {
  id: string;
  technicianId: string;
  technicianName: string;
  technicianRole?: string;
  department?: string;
  date: string; // YYYY-MM-DD
  shiftType: ShiftType;
  startTime: string; // HH:mm
  endTime: string; // HH:mm
  breakDurationMinutes?: number;
  assignedAreas?: string[];
  isOnCall?: boolean; // Turno de guardia / disponibilidad activa
  notes?: string;
  status?: 'programado' | 'en_curso' | 'completado' | 'ausente' | 'cambio_solicitado';
  createdAt?: string;
  updatedAt?: string;
  createdBy?: string;
}

export interface ShiftSwapRequest {
  id: string;
  scheduleId: string;
  requesterId: string;
  requesterName: string;
  targetTechnicianId: string;
  targetTechnicianName: string;
  targetScheduleId?: string;
  date: string;
  reason: string;
  status: 'pendiente' | 'aprobado' | 'rechazado';
  createdAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
}

export interface BulkScheduleParams {
  technicianIds: string[];
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  pattern: '6x1' | '5x2' | 'rotativo_3turnos' | 'fijo_manana' | 'fijo_tarde' | 'fijo_noche' | 'fijo_diurno';
  assignedAreas?: string[];
  overwriteExisting?: boolean;
}

export type MeterType = 'agua' | 'energia' | 'gas' | 'otro';

export interface MeterDefinition {
  id: string;
  code: string; // e.g., "MED-AGU-01"
  name: string; // e.g., "Contador General Agua Fría"
  type: MeterType;
  unit: string; // "m³", "kWh", "gal", "kg", "PSI", etc.
  location: string; // "Sótano 2 - Entrada Acometida Principal"
  brandModel?: string;
  serialNumber?: string;
  initialReading: number;
  currentReading?: number;
  lastReadingDate?: string;
  lastReadingTime?: string;
  alertThresholdPerDay?: number; // Consumo máximo esperado por día
  photoUrl?: string; // Foto de referencia física del contador
  status: 'activo' | 'inactivo' | 'mantenimiento';
  notes?: string;
  isMainMeter?: boolean;
  parentMeterId?: string;
  parentMeterName?: string;
  areaTag?: string;
  createdAt: string;
  updatedAt?: string;
}

export interface MeterReadingRecord {
  id: string;
  meterId: string;
  meterName: string;
  meterCode?: string;
  meterType: MeterType;
  unit: string;
  currentValue: number;
  previousValue?: number;
  consumption?: number; // currentValue - previousValue
  intervalHours?: number; // Horas transcurridas desde la lectura previa
  date: string; // YYYY-MM-DD
  time: string; // HH:MM
  timestamp: string; // ISO string
  technicianName: string;
  technicianId?: string;
  photoUrl?: string;
  recognitionMethod?: 'manual' | 'foto_ia' | 'foto_normal';
  notes?: string;
  anomalyDetected?: boolean;
  anomalyNotes?: string;
  createdAt: string;
}

export type BitacoraShift = 'manana' | 'tarde' | 'noche';
export type BitacoraCategory =
  | 'mantenimiento_diario'
  | 'reparacion'
  | 'emergencia'
  | 'entrega_turno'
  | 'observacion';
export type BitacoraStatus = 'normal' | 'pendiente' | 'en_seguimiento' | 'resuelto';

export interface BitacoraComment {
  id: string;
  userName: string;
  text: string;
  timestamp: string;
}

export interface BitacoraEntry {
  id: string;
  date: string; // YYYY-MM-DD
  time: string; // HH:mm
  shift: BitacoraShift;
  technicianId?: string;
  technicianName: string;
  area: string;
  category: BitacoraCategory;
  status: BitacoraStatus;
  title?: string;
  description: string;
  materialsUsed?: string;
  observations?: string;
  equipmentId?: string;
  equipmentTag?: string;
  equipmentName?: string;
  handoverHighlighted?: boolean;
  durationMinutes?: number;
  comments?: BitacoraComment[];
  photos?: string[];
  photoUrl?: string;
  createdAt: string;
  updatedAt?: string;
  updatedBy?: string;
}

export type VendorOrderStatus = 'Programado' | 'En proceso' | 'Finalizado';

export interface ExternalVendorAttachment {
  id: string;
  ordenId: string;
  nombreArchivo: string;
  tipoMime: string;
  tamano: number;
  esFoto: boolean;
  storedFileId?: string | null;
  url: string;
  thumbUrl?: string;
  downloadUrl: string;
  creadoEn: string;
}

export interface ExternalVendorOrder {
  id: string;
  empresa: string;
  tecnicoContacto: string;
  titulo: string;
  descripcion: string;
  areaEquipo: string;
  fechaInicio: string;
  fechaFin: string;
  estado: VendorOrderStatus;
  creadoPorId: string;
  creadoPor: string;
  tareaOrigenId?: string | null;
  creadoEn: string;
  actualizadoEn: string;
  adjuntos: ExternalVendorAttachment[];
}
