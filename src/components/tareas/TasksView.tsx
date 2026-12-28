import React, { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import { useMaintenance } from '../../context/MaintenanceContext';
import { 
  MaintenanceTask, 
  TaskPriority, 
  TaskStatus, 
  TaskCategory, 
  TaskChecklistItem,
  TaskAuditLogEntry,
  TaskStatsResponse,
  ExternalVendorOrder,
  VendorOrderStatus,
  User as UserType 
} from '../../types';
import { 
  CheckSquare, 
  Plus, 
  Search, 
  Clock, 
  CheckCircle2, 
  AlertCircle, 
  Trash2, 
  User, 
  MapPin, 
  Calendar, 
  X, 
  Edit2, 
  AlertTriangle,
  Wrench,
  ChevronDown,
  Users,
  MessageSquare,
  Sparkles,
  Camera,
  Image as ImageIcon,
  Send,
  Check,
  Filter,
  Play,
  RotateCcw,
  Zap,
  Droplet,
  Flame,
  ShieldAlert,
  ListTodo,
  Paperclip,
  Maximize2,
  Bell,
  BellRing,
  FileDown,
  Loader2,
  LayoutList,
  LayoutGrid,
  BarChart3,
  CalendarClock,
  History,
  RefreshCw,
  Eye,
  ShieldCheck,
  ThumbsUp,
  Undo2,
  Building2,
  ArrowRightLeft
} from 'lucide-react';
import { 
  getLocalDateString, 
  getLocalTimeString, 
  getLocalDateTimeString, 
  formatRequestDateTime, 
  format12HourTime 
} from '../../utils/dateUtils';
import { FuturisticDateTimePickerModal } from '../common/FuturisticDateTimePickerModal';
import { DoubleConfirmDeleteModal } from '../common/DoubleConfirmDeleteModal';
import { UniversalFileViewerModal } from '../common/UniversalFileViewerModal';
import { ProveedoresPanel } from './ProveedoresPanel';
import { PasarAProveedoresModal } from './PasarAProveedoresModal';
import { compressImageFileForUpload } from '../../utils/imageCompression';
import { withImageSizeVariant } from '../../utils/useResolvedRoundPhotoUrl';
import { downloadTaskPdfReport } from '../../utils/taskPdfReport';
import {
  normalizeExactFullName,
  isAdminUserRecord,
  isAdminOrSupervisorUserRecord,
  extractTaskAssigneeNames,
  isTaskAssignedSpecificallyToUser,
  isTaskCreatedByExactUser,
  isTaskVisibleToUser
} from '../../utils/taskVisibility';

const CATEGORY_CONFIG: Record<TaskCategory, { label: string; icon: any; color: string; bg: string }> = {
  mantenimiento: { label: 'Mantenimiento', icon: Wrench, color: 'text-blue-700', bg: 'bg-blue-50 border-blue-200' },
  reparacion: { label: 'Reparación', icon: Wrench, color: 'text-amber-700', bg: 'bg-amber-50 border-amber-200' },
  revision: { label: 'Revisión / Chequeo', icon: CheckSquare, color: 'text-teal-700', bg: 'bg-teal-50 border-teal-200' },
  limpieza_tecnica: { label: 'Limpieza Técnica', icon: Sparkles, color: 'text-cyan-700', bg: 'bg-cyan-50 border-cyan-200' },
  inspeccion: { label: 'Inspección', icon: Search, color: 'text-indigo-700', bg: 'bg-indigo-50 border-indigo-200' },
  electrico: { label: 'Eléctrico', icon: Zap, color: 'text-yellow-700', bg: 'bg-yellow-50 border-yellow-200' },
  plomeria: { label: 'Plomería / Hidráulico', icon: Droplet, color: 'text-sky-700', bg: 'bg-sky-50 border-sky-200' },
  climatizacion: { label: 'Climatización (HVAC)', icon: Flame, color: 'text-purple-700', bg: 'bg-purple-50 border-purple-200' },
  cerrajeria: { label: 'Cerrajería', icon: ShieldAlert, color: 'text-slate-700', bg: 'bg-slate-100 border-slate-300' },
  pintura: { label: 'Pintura y Acabados', icon: Sparkles, color: 'text-pink-700', bg: 'bg-pink-50 border-pink-200' },
  compra_repuesto: { label: 'Compra de Repuesto', icon: ListTodo, color: 'text-emerald-700', bg: 'bg-emerald-50 border-emerald-200' },
  otro: { label: 'General / Otro', icon: Wrench, color: 'text-slate-700', bg: 'bg-slate-50 border-slate-200' }
};

const PRIORITY_CONFIG: Record<TaskPriority, { label: string; bg: string; text: string; border: string; iconColor: string }> = {
  urgente: { label: 'Urgente', bg: 'bg-rose-50', text: 'text-rose-700', border: 'border-rose-300', iconColor: 'text-rose-600' },
  alta: { label: 'Alta', bg: 'bg-orange-50', text: 'text-orange-700', border: 'border-orange-300', iconColor: 'text-orange-600' },
  media: { label: 'Media', bg: 'bg-blue-50', text: 'text-blue-700', border: 'border-blue-300', iconColor: 'text-blue-600' },
  baja: { label: 'Baja', bg: 'bg-emerald-50', text: 'text-emerald-700', border: 'border-emerald-300', iconColor: 'text-emerald-600' }
};

const STATUS_CONFIG: Record<TaskStatus, { label: string; bg: string; text: string; border: string; dotColor: string }> = {
  pendiente: { label: 'Pendiente', bg: 'bg-amber-50', text: 'text-amber-800', border: 'border-amber-300', dotColor: 'bg-amber-500' },
  en_progreso: { label: 'En Progreso', bg: 'bg-blue-50', text: 'text-blue-800', border: 'border-blue-300', dotColor: 'bg-blue-500 animate-pulse' },
  completada: { label: 'Completada', bg: 'bg-emerald-50', text: 'text-emerald-800', border: 'border-emerald-300', dotColor: 'bg-emerald-500' },
  cancelada: { label: 'Cancelada', bg: 'bg-slate-100', text: 'text-slate-600', border: 'border-slate-300', dotColor: 'bg-slate-400' }
};

export type NormalizedTaskStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled';
export type NormalizedTaskPriority = 'urgent' | 'high' | 'medium' | 'low';
export type QuickStatusTab = 'all' | 'pending' | 'in_progress' | 'completed' | 'urgent';

const stripAccentsLower = (raw?: string | null): string =>
  String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');

export const normalizeStatus = (raw?: string | null): NormalizedTaskStatus => {
  const s = stripAccentsLower(raw);
  if (
    s === 'en_progreso' ||
    s === 'in_progress' ||
    s === 'en_proceso' ||
    s === 'progreso' ||
    s === 'iniciada' ||
    s === 'started'
  ) {
    return 'in_progress';
  }
  if (
    s === 'completada' ||
    s === 'completado' ||
    s === 'completed' ||
    s === 'cerrada' ||
    s === 'cerrado' ||
    s === 'done' ||
    s === 'finalizada'
  ) {
    return 'completed';
  }
  if (s === 'cancelada' || s === 'cancelado' || s === 'cancelled' || s === 'canceled') {
    return 'cancelled';
  }
  return 'pending';
};

export const normalizePriority = (raw?: string | null): NormalizedTaskPriority => {
  const p = stripAccentsLower(raw);
  if (p === 'urgente' || p === 'urgent' || p === 'critica' || p === 'critical') return 'urgent';
  if (p === 'alta' || p === 'high') return 'high';
  if (p === 'baja' || p === 'low') return 'low';
  return 'medium';
};

const matchesQuickTab = (task: MaintenanceTask, tab: QuickStatusTab): boolean => {
  const normStatus = normalizeStatus(task.status);
  const normPriority = normalizePriority(task.priority);
  switch (tab) {
    case 'pending':
      return normStatus === 'pending';
    case 'in_progress':
      return normStatus === 'in_progress';
    case 'completed':
      return normStatus === 'completed';
    case 'urgent':
      return normPriority === 'urgent' && normStatus !== 'completed' && normStatus !== 'cancelled';
    case 'all':
    default:
      return true;
  }
};

const getStatusConfig = (raw?: string | null) => {
  const norm = normalizeStatus(raw);
  if (norm === 'in_progress') return STATUS_CONFIG.en_progreso;
  if (norm === 'completed') return STATUS_CONFIG.completada;
  if (norm === 'cancelled') return STATUS_CONFIG.cancelada;
  return STATUS_CONFIG.pendiente;
};

const getPriorityConfig = (raw?: string | null) => {
  const norm = normalizePriority(raw);
  if (norm === 'urgent') return PRIORITY_CONFIG.urgente;
  if (norm === 'high') return PRIORITY_CONFIG.alta;
  if (norm === 'low') return PRIORITY_CONFIG.baja;
  return PRIORITY_CONFIG.media;
};


const QUICK_SUGGESTIONS_TITLES = [
  'Revisión y cambio de empaque en llave de paso',
  'Limpieza y purga de filtros de agua',
  'Chequeo de presión en bombas hidroneumáticas',
  'Revisión de fuga en sanitario / grifería',
  'Cambio de bombillos / luminarias LED',
  'Mantenimiento preventivo de aire acondicionado',
  'Revisión de cerradura electrónica y manija',
  'Pintura y resane de pared afectada por humedad',
  'Revisión de tomacorriente / interruptor sin energía',
  'Inspección de tablero eléctrico secundario',
  'Cotización y compra de repuesto urgente',
  'Limpieza técnica de trampas de grasa'
];

const QUICK_AREAS = [
  'Cuarto de Bombas (Sótano 1)',
  'Sala de Calderas',
  'Piscina & Zona Húmeda',
  'Cocina Principal',
  'Restaurante',
  'Lavandería & Lencería',
  'Piso 1 - Lobby & Recepción',
  'Piso 2 - Habitaciones',
  'Piso 3 - Habitaciones',
  'Piso 4 - Habitaciones',
  'Piso 5 - Habitaciones',
  'Terraza & Techo Técnico',
  'Parqueadero & Exteriores'
];

interface BeautifulSelectOption {
  value: string;
  label: string;
  subtitle?: string;
  icon?: React.ReactNode;
  colorDot?: string;
  badge?: string;
}

interface BeautifulSelectProps {
  label?: string;
  value: string;
  onChange: (val: string) => void;
  options: BeautifulSelectOption[];
  leadingIcon?: React.ReactNode;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
}

const BeautifulSelect: React.FC<BeautifulSelectProps> = ({
  label,
  value,
  onChange,
  options = [],
  leadingIcon,
  placeholder = 'Seleccionar...',
  disabled = false,
  className = ''
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [openUpward, setOpenUpward] = useState(false);
  const [maxMenuHeight, setMaxMenuHeight] = useState<number>(256);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const scrollbarDragActiveRef = useRef(false);

  const computeMenuPlacement = useCallback(() => {
    const triggerEl = triggerRef.current;
    if (!triggerEl) return;
    const triggerRect = triggerEl.getBoundingClientRect();
    const appMain = document.getElementById('app-main-container') || document.querySelector('main');
    const headerEl = document.querySelector('header');
    const containerRect = appMain ? appMain.getBoundingClientRect() : null;
    const headerBottom = headerEl ? headerEl.getBoundingClientRect().bottom : 0;

    const topBoundary = Math.max(12, headerBottom + 8, containerRect ? containerRect.top + 8 : 12);
    const bottomBoundary = Math.min(
      window.innerHeight - 12,
      containerRect ? containerRect.bottom - 12 : window.innerHeight - 12
    );

    const spaceBelow = Math.max(0, Math.floor(bottomBoundary - triggerRect.bottom - 6));
    const spaceAbove = Math.max(0, Math.floor(triggerRect.top - topBoundary - 6));

    const shouldFlipUp = spaceBelow < 180 && spaceAbove > spaceBelow;
    const chosenSpace = shouldFlipUp ? spaceAbove : spaceBelow;
    const clampedHeight = Math.max(110, Math.min(320, chosenSpace));

    setOpenUpward(shouldFlipUp);
    setMaxMenuHeight(clampedHeight);
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    computeMenuPlacement();
    const handlePointerDownOutside = (e: PointerEvent) => {
      if (scrollbarDragActiveRef.current) return;
      const target = e.target as Node | null;
      if (containerRef.current && target && !containerRef.current.contains(target)) {
        setIsOpen(false);
      }
    };
    const handlePointerUpGlobal = () => {
      if (scrollbarDragActiveRef.current) {
        setTimeout(() => {
          scrollbarDragActiveRef.current = false;
        }, 60);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsOpen(false);
    };
    const handleReposition = () => computeMenuPlacement();

    document.addEventListener('pointerdown', handlePointerDownOutside, true);
    window.addEventListener('pointerup', handlePointerUpGlobal, true);
    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', handleReposition);
    window.addEventListener('scroll', handleReposition, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDownOutside, true);
      window.removeEventListener('pointerup', handlePointerUpGlobal, true);
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', handleReposition);
      window.removeEventListener('scroll', handleReposition, true);
    };
  }, [isOpen, computeMenuPlacement]);

  const safeOptions = Array.isArray(options) ? options : [];
  const valStr = String(value ?? '').toLowerCase();
  const selectedOption = safeOptions.find(o => 
    o && (
      o.value === value || 
      (valStr && (
        String(o.label ?? '').toLowerCase() === valStr ||
        String(o.label ?? '').toLowerCase().includes(valStr) ||
        (o.subtitle && String(o.subtitle ?? '').toLowerCase().includes(valStr))
      ))
    )
  );
  const displayLabel = selectedOption ? selectedOption.label : (value || placeholder);

  return (
    <div ref={containerRef} className={`relative w-full ${className}`}>
      {label && (
        <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1 truncate">
          {label}
        </label>
      )}
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        onClick={() => {
          if (!isOpen) computeMenuPlacement();
          setIsOpen(prev => !prev);
        }}
        className={`w-full px-3 py-2 bg-slate-50 hover:bg-white border rounded-xl text-xs font-semibold text-slate-800 flex items-center justify-between transition-all duration-150 shadow-2xs text-left cursor-pointer ${
          isOpen ? 'ring-2 ring-emerald-500 border-emerald-500 bg-white shadow-sm' : 'border-slate-200 hover:border-slate-300'
        } ${disabled ? 'opacity-60 cursor-not-allowed bg-slate-100' : ''}`}
      >
        <div className="flex items-center gap-2 truncate pr-1">
          {leadingIcon && <span className="shrink-0">{leadingIcon}</span>}
          {selectedOption?.colorDot && (
            <span className={`w-2 h-2 rounded-full shrink-0 ${selectedOption.colorDot}`} />
          )}
          {selectedOption?.icon && (
            <span className="shrink-0">{selectedOption.icon}</span>
          )}
          <span className="truncate">{displayLabel}</span>
        </div>
        <ChevronDown className={`w-3.5 h-3.5 text-slate-400 shrink-0 transition-transform duration-200 ${isOpen ? 'rotate-180 text-emerald-600' : ''}`} />
      </button>

      {isOpen && (
        <div
          ref={menuRef}
          style={{ maxHeight: `${maxMenuHeight}px` }}
          onPointerDown={(e) => {
            scrollbarDragActiveRef.current = true;
            e.stopPropagation();
          }}
          onMouseDown={(e) => e.stopPropagation()}
          onTouchStart={(e) => e.stopPropagation()}
          onWheel={(e) => e.stopPropagation()}
          onScroll={(e) => e.stopPropagation()}
          className={`absolute ${openUpward ? 'bottom-full mb-1.5' : 'top-full mt-1.5'} left-0 right-0 bg-white rounded-2xl border border-slate-200 shadow-2xl z-[120] app-dropdown-scroll p-1.5 space-y-0.5 animate-in fade-in zoom-in-95 duration-150`}
        >
          {safeOptions.map((opt) => {
            const isSelected = value === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                onClick={() => {
                  onChange(opt.value);
                  setIsOpen(false);
                }}
                className={`w-full px-3 py-2.5 rounded-xl text-left text-xs font-medium flex items-center justify-between transition-colors cursor-pointer ${
                  isSelected
                    ? 'bg-emerald-50 font-bold text-emerald-900 border border-emerald-200/80'
                    : 'text-slate-700 hover:bg-slate-100/80 hover:text-slate-900'
                }`}
              >
                <div className="flex items-center gap-2.5 truncate mr-2">
                  {opt.colorDot && (
                    <span className={`w-2 h-2 rounded-full shrink-0 ${opt.colorDot}`} />
                  )}
                  {opt.icon && (
                    <span className="shrink-0">{opt.icon}</span>
                  )}
                  <div className="truncate">
                    <span className="truncate block font-semibold">{opt.label}</span>
                    {opt.subtitle && (
                      <span className="text-[10px] text-slate-400 block font-normal truncate mt-0.5">{opt.subtitle}</span>
                    )}
                  </div>
                </div>
                {isSelected && (
                  <Check className="w-4 h-4 text-emerald-600 shrink-0 ml-1.5" />
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};

export const TasksView: React.FC = () => {
  const {
    tasks,
    addTask,
    updateTask,
    deleteTask,
    startTask,
    closeTask,
    reopenTask,
    postponeTask,
    reviewTask,
    uploadFileBinaryToServer,
    toggleTaskChecklistItem,
    currentUser,
    users,
    settings,
    notify,
    isAdmin: ctxIsAdmin,
    canDeleteRecords,
    canEditModule,
    deepLinkTaskId,
    clearDeepLinkTaskId
  } = useMaintenance();
  const canEditTasks = canEditModule('tareas');

  const normalizeTechName = normalizeExactFullName;

  const isAdmin = currentUser ? isAdminUserRecord(currentUser) : Boolean(ctxIsAdmin);
  const isBossOrSupervisor = Boolean(isAdmin || isAdminOrSupervisorUserRecord(currentUser));

  const getTaskAssigneeNames = extractTaskAssigneeNames;

  const isTaskAssignedToUser = useCallback(
    (task: MaintenanceTask): boolean => isTaskAssignedSpecificallyToUser(task, currentUser),
    [currentUser]
  );

  const isTaskCreatedByUser = useCallback(
    (task: MaintenanceTask): boolean => isTaskCreatedByExactUser(task, currentUser),
    [currentUser]
  );

  // Filtrado Estricto de Tareas por Usuario y Rol (cero coincidencias parciales por primer nombre):
  // - Administrador / Supervisor: visibilidad total de todas las tareas.
  // - Técnico / Usuario: únicamente tareas asignadas por su ID/nombre completo exacto, creadas por él, o generales de equipo.
  const userAllowedTasks = useMemo(() => {
    const all = tasks || [];
    if (isBossOrSupervisor) return all;
    return all.filter((task) => isTaskVisibleToUser(task, currentUser));
  }, [tasks, isBossOrSupervisor, currentUser]);

  // Personal Técnico del Hotel configurado exclusivamente en Ajustes (Fuente única de verdad)
  const configuredCompanions = useMemo(() => {
    if (!Array.isArray(settings?.technicians)) return [];
    const seen = new Set<string>();
    const list: string[] = [];
    for (const rawTech of settings.technicians) {
      const cleaned = String(rawTech || '').trim();
      if (!cleaned) continue;
      const key = cleaned.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        list.push(cleaned);
      }
    }
    return list;
  }, [settings?.technicians]);

  // Search and filter states (activeStatusTab is single source of truth; never persisted in localStorage)
  const [activeStatusTab, setActiveStatusTab] = useState<QuickStatusTab>('all');
  const [searchTerm, setSearchTerm] = useState('');
  const [assignmentFilter, setAssignmentFilter] = useState<'all' | 'my_tasks' | 'created_by_me' | string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [priorityFilter, setPriorityFilter] = useState<string>('all');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');

  // Workspace section switcher: Tareas (internal) vs Proveedores (external vendors)
  const [workspaceSection, setWorkspaceSection] = useState<'tareas' | 'proveedores'>('tareas');
  const [vendorOrders, setVendorOrders] = useState<ExternalVendorOrder[]>([]);
  const [isLoadingVendors, setIsLoadingVendors] = useState(false);
  const [migratingTask, setMigratingTask] = useState<MaintenanceTask | null>(null);

  const [creationModalMode, setCreationModalMode] = useState<'tareas' | 'proveedores'>('tareas');
  const [vendorEmpresa, setVendorEmpresa] = useState('');
  const [vendorTecnico, setVendorTecnico] = useState('');
  const [vendorTitulo, setVendorTitulo] = useState('');
  const [vendorDescripcion, setVendorDescripcion] = useState('');
  const [vendorAreaEquipo, setVendorAreaEquipo] = useState('');
  const [vendorFechaInicio, setVendorFechaInicio] = useState(() => getLocalDateString());
  const [vendorFechaFin, setVendorFechaFin] = useState('');
  const [vendorEstado, setVendorEstado] = useState<VendorOrderStatus>('Programado');
  const [vendorFiles, setVendorFiles] = useState<File[]>([]);
  const [vendorError, setVendorError] = useState('');
  const [isSavingVendor, setIsSavingVendor] = useState(false);
  const vendorFilesInputRef = useRef<HTMLInputElement>(null);
  const vendorPhotosInputRef = useRef<HTMLInputElement>(null);

  const fetchVendorOrders = useCallback(async (silent = false) => {
    if (!silent) setIsLoadingVendors(true);
    try {
      const res = await fetch(`/api/proveedores?_t=${Date.now()}`, { cache: 'no-store' });
      if (res.ok) {
        const list = (await res.json()) as ExternalVendorOrder[];
        if (Array.isArray(list)) setVendorOrders(list);
      }
    } catch {
    } finally {
      if (!silent) setIsLoadingVendors(false);
    }
  }, []);

  useEffect(() => {
    void fetchVendorOrders(false);
    const onExternalUpdate = () => {
      void fetchVendorOrders(true);
    };
    window.addEventListener('mantepro:proveedores_updated', onExternalUpdate);
    return () => window.removeEventListener('mantepro:proveedores_updated', onExternalUpdate);
  }, [fetchVendorOrders]);

  // View Mode: Lista (default) vs Cuadros vs Estadísticas, persisted in localStorage
  const [viewMode, setViewMode] = useState<'lista' | 'cuadros' | 'estadisticas'>(() => {
    try {
      const saved = localStorage.getItem('hotel_tasks_view_mode');
      if (saved === 'cuadros' || saved === 'estadisticas') return saved;
      return 'lista';
    } catch {
      return 'lista';
    }
  });

  const handleChangeViewMode = (mode: 'lista' | 'cuadros' | 'estadisticas') => {
    setViewMode(mode);
    try {
      localStorage.setItem('hotel_tasks_view_mode', mode);
    } catch {}
  };

  const handleSelectQuickTab = (tab: QuickStatusTab) => {
    if (viewMode === 'estadisticas') {
      handleChangeViewMode('lista');
    }
    setActiveStatusTab(tab);
    if (tab === 'all') {
      setStatusFilter('all');
      setPriorityFilter('all');
      setAssignmentFilter('all');
      setCategoryFilter('all');
      setSearchTerm('');
      return;
    }
    if (assignmentFilter === 'my_tasks') {
      setAssignmentFilter('all');
    }
    if (tab === 'pending') {
      setStatusFilter('pendiente');
      setPriorityFilter('all');
    } else if (tab === 'in_progress') {
      setStatusFilter('en_progreso');
      setPriorityFilter('all');
    } else if (tab === 'completed') {
      setStatusFilter('completada');
      setPriorityFilter('all');
    } else if (tab === 'urgent') {
      setStatusFilter('all');
      setPriorityFilter('urgente');
    }
  };

  const handleSelectMyTasksQuick = () => {
    if (viewMode === 'estadisticas') {
      handleChangeViewMode('lista');
    }
    setActiveStatusTab('all');
    setAssignmentFilter('my_tasks');
    setStatusFilter('all');
    setPriorityFilter('all');
  };

  // Modals state
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingTask, setEditingTask] = useState<MaintenanceTask | null>(null);
  const [taskToDelete, setTaskToDelete] = useState<MaintenanceTask | null>(null);

  // Complete task modal
  const [completingTask, setCompletingTask] = useState<MaintenanceTask | null>(null);
  const [completionNotes, setCompletionNotes] = useState('');
  const [completionPhotos, setCompletionPhotos] = useState<string[]>([]);
  const [completionError, setCompletionError] = useState('');
  const [isUploadingPhoto, setIsUploadingPhoto] = useState(false);

  // Postpone due date modal
  const [postponingTask, setPostponingTask] = useState<MaintenanceTask | null>(null);
  const [postponeDueDate, setPostponeDueDate] = useState('');
  const [postponeDueTime, setPostponeDueTime] = useState('');
  const [postponeReason, setPostponeReason] = useState('');
  const [postponeError, setPostponeError] = useState('');
  const [isSavingPostpone, setIsSavingPostpone] = useState(false);

  // Boss / Supervisor "Visto Bueno" review modal
  const [reviewingTask, setReviewingTask] = useState<MaintenanceTask | null>(null);
  const [reviewDecision, setReviewDecision] = useState<'approved' | 'rejected'>('approved');
  const [reviewComment, setReviewComment] = useState('');
  const [reviewError, setReviewError] = useState('');
  const [isSavingReview, setIsSavingReview] = useState(false);

  // Task detail modal (strictly read-only + PostgreSQL audit logs)
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [activeTaskAuditLogs, setActiveTaskAuditLogs] = useState<TaskAuditLogEntry[]>([]);
  const [isLoadingAuditLogs, setIsLoadingAuditLogs] = useState(false);

  // Statistics & Records tab state
  const [statsStartDate, setStatsStartDate] = useState('');
  const [statsEndDate, setStatsEndDate] = useState('');
  const [statsPerson, setStatsPerson] = useState('all');
  const [statsStatus, setStatsStatus] = useState('all');
  const [statsPriority, setStatsPriority] = useState('all');
  const [statsOverdueOnly, setStatsOverdueOnly] = useState(false);
  const [statsData, setStatsData] = useState<TaskStatsResponse | null>(null);
  const [isLoadingStats, setIsLoadingStats] = useState(false);

  // Derived live activeTask to guarantee 100% real-time freshness
  const activeTask = useMemo(() => {
    if (!activeTaskId) return null;
    return (tasks || []).find(t => t.id === activeTaskId) || null;
  }, [activeTaskId, tasks]);

  useEffect(() => {
    if (!activeTask?.id) {
      setActiveTaskAuditLogs([]);
      return;
    }
    let cancelled = false;
    setIsLoadingAuditLogs(true);
    fetch(`/api/tasks/${encodeURIComponent(activeTask.id)}/audit-logs?_t=${Date.now()}`, {
      cache: 'no-store'
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (!cancelled && json && Array.isArray(json.logs)) {
          setActiveTaskAuditLogs(json.logs);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setIsLoadingAuditLogs(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeTask?.id, activeTask?.updatedAt, activeTask?.status, activeTask?.dueDate]);

  const fetchTaskStatistics = useCallback(async (silent = false) => {
    if (!silent) setIsLoadingStats(true);
    try {
      const params = new URLSearchParams();
      if (statsStartDate) params.set('startDate', statsStartDate);
      if (statsEndDate) params.set('endDate', statsEndDate);
      if (statsPerson && statsPerson !== 'all') params.set('technician', statsPerson);
      if (statsStatus && statsStatus !== 'all') params.set('status', statsStatus);
      if (statsPriority && statsPriority !== 'all') params.set('priority', statsPriority);
      if (statsOverdueOnly) params.set('overdueOnly', 'true');
      if (currentUser?.id) params.set('requesterUserId', currentUser.id);
      params.set('_t', String(Date.now()));
      const res = await fetch(`/api/tasks/stats?${params.toString()}`, { cache: 'no-store' });
      if (res.ok) {
        const json = (await res.json()) as TaskStatsResponse;
        setStatsData(json);
      }
    } catch {
    } finally {
      if (!silent) setIsLoadingStats(false);
    }
  }, [statsStartDate, statsEndDate, statsPerson, statsStatus, statsPriority, statsOverdueOnly, currentUser?.id]);

  useEffect(() => {
    if (viewMode !== 'estadisticas') return;
    void fetchTaskStatistics(Boolean(statsData));
  }, [viewMode, fetchTaskStatistics, tasks]);

  // Auto-open specific task when arriving from a Web Push notification deep-link (?tab=tareas&taskId=...)
  useEffect(() => {
    if (!deepLinkTaskId || !Array.isArray(tasks) || tasks.length === 0) return;
    const targetId = String(deepLinkTaskId).trim();
    if (!targetId) return;
    const found = tasks.find((t) => t && t.id === targetId);
    if (found) {
      setActiveStatusTab('all');
      setAssignmentFilter('all');
      setStatusFilter('all');
      setPriorityFilter('all');
      setCategoryFilter('all');
      setSearchTerm('');
      setActiveTaskId(found.id);
      clearDeepLinkTaskId();
    }
  }, [deepLinkTaskId, tasks, clearDeepLinkTaskId]);

  // Image zoom modal
  const [previewImage, setPreviewImage] = useState<string | null>(null);

  // Estado y descarga de reporte oficial en PDF para tareas
  const [downloadingTaskId, setDownloadingTaskId] = useState<string | null>(null);

  const handleDownloadTaskPdf = async (taskToDownload: MaintenanceTask) => {
    if (!taskToDownload) return;
    try {
      setDownloadingTaskId(taskToDownload.id);
      await downloadTaskPdfReport(taskToDownload, settings?.hotelInfo);
      notify(`📄 Reporte PDF de la tarea "${taskToDownload.title}" descargado con éxito.`);
    } catch (err) {
      console.error('Error al generar PDF de tarea:', err);
      notify('❌ Ocurrió un error al generar el PDF. Por favor intenta de nuevo.');
    } finally {
      setDownloadingTaskId(null);
    }
  };

  // Form states (Multi-assignee technician list; [] = "Todo el equipo (General)")
  const [formTitle, setFormTitle] = useState('');
  const [formDescription, setFormDescription] = useState('');
  const [formAssignedTechNames, setFormAssignedTechNames] = useState<string[]>([]);
  const [isAssigneeDropdownOpen, setIsAssigneeDropdownOpen] = useState(false);
  const assigneeDropdownRef = useRef<HTMLDivElement>(null);
  const [formPriority, setFormPriority] = useState<TaskPriority>('media');
  const [formCategory, setFormCategory] = useState<TaskCategory>('mantenimiento');
  const [formArea, setFormArea] = useState('');
  const [formDueDate, setFormDueDate] = useState('');
  const [formDueTime, setFormDueTime] = useState('');

  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      if (assigneeDropdownRef.current && !assigneeDropdownRef.current.contains(e.target as Node)) {
        setIsAssigneeDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  const toggleFormTechnician = useCallback((techName: string) => {
    setFormAssignedTechNames((prev) => {
      const exists = prev.some((t) => t.toLowerCase() === techName.toLowerCase());
      if (exists) {
        return prev.filter((t) => t.toLowerCase() !== techName.toLowerCase());
      }
      return [...prev, techName];
    });
  }, []);
  const [isDateTimePickerOpen, setIsDateTimePickerOpen] = useState(false);
  const [dateTimePickerInitialTab, setDateTimePickerInitialTab] = useState<'date' | 'time'>('date');

  const formatDisplayDate = (isoDate: string) => {
    if (!isoDate || !isoDate.includes('-')) return null;
    const [y, m, d] = isoDate.split('-').map(Number);
    const dateObj = new Date(y, m - 1, d);
    const months = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
    const dayNames = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
    return `${dayNames[dateObj.getDay()]}, ${d} ${months[m - 1]} ${y}`;
  };

  const formatDisplayTime = (timeStr: string) => {
    if (!timeStr || !timeStr.includes(':')) return null;
    const [h24, min] = timeStr.split(':').map(Number);
    const h12 = h24 % 12 || 12;
    const ampm = h24 >= 12 ? 'PM' : 'AM';
    return `${String(h12).padStart(2, '0')}:${String(min).padStart(2, '0')} ${ampm}`;
  };

  const formatTaskDateTimeReadable = useCallback((raw?: string): string | null => {
    if (!raw || typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      return formatDisplayDate(trimmed) || trimmed;
    }
    try {
      const normalized = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(trimmed)
        ? trimmed.replace(' ', 'T')
        : trimmed;
      const d = new Date(normalized);
      if (isNaN(d.getTime())) return trimmed;
      const months = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
      const dayNum = String(d.getDate()).padStart(2, '0');
      const monthName = months[d.getMonth()] || '';
      const yearNum = d.getFullYear();
      const h24 = d.getHours();
      const min = String(d.getMinutes()).padStart(2, '0');
      const h12 = String(h24 % 12 || 12).padStart(2, '0');
      const ampm = h24 >= 12 ? 'PM' : 'AM';
      return `${dayNum} ${monthName} ${yearNum}, ${h12}:${min} ${ampm}`;
    } catch {
      return trimmed;
    }
  }, []);

  const getDueDateBadgeInfo = useCallback((task: MaintenanceTask) => {
    if (!task?.dueDate) return null;
    const rawDate = String(task.dueDate).trim();
    const rawTime = String(task.dueTime || '').trim();
    const niceDate = formatDisplayDate(rawDate) || rawDate;
    const niceTime = rawTime ? (formatDisplayTime(rawTime) || rawTime) : '';
    const formattedLabel = niceTime ? `${niceDate} • ${niceTime}` : niceDate;

    const normStatus = normalizeStatus(task.status);
    if (normStatus === 'completed' || normStatus === 'cancelled') {
      return {
        prefix: 'Hasta:',
        text: formattedLabel,
        badgeClass: 'bg-emerald-100/90 text-emerald-900 border-emerald-300',
        iconClass: 'text-emerald-700',
        cardClass: 'bg-emerald-50 border-emerald-300',
        cardLabelClass: 'text-emerald-700',
        cardValueClass: 'text-emerald-950'
      };
    }

    const todayStr = getLocalDateString();
    const nowTimeStr = getLocalTimeString().slice(0, 5);
    const isPastDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) && rawDate < todayStr;
    const isToday = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) && rawDate === todayStr;
    const isPastTimeToday = isToday && /^\d{2}:\d{2}/.test(rawTime) && rawTime.slice(0, 5) < nowTimeStr;

    if (isPastDate || isPastTimeToday) {
      return {
        prefix: 'VENCIDA • Hasta:',
        text: formattedLabel,
        badgeClass: 'bg-rose-600 text-white border-rose-700 shadow-sm',
        iconClass: 'text-white',
        cardClass: 'bg-rose-50 border-rose-400 ring-1 ring-rose-300',
        cardLabelClass: 'text-rose-700',
        cardValueClass: 'text-rose-900'
      };
    }

    if (isToday) {
      return {
        prefix: 'VENCE HOY • Hasta:',
        text: formattedLabel,
        badgeClass: 'bg-amber-400 text-slate-950 border-amber-500 shadow-sm',
        iconClass: 'text-slate-950',
        cardClass: 'bg-amber-50 border-amber-400 ring-1 ring-amber-300',
        cardLabelClass: 'text-amber-800',
        cardValueClass: 'text-amber-950'
      };
    }

    return {
      prefix: 'Hasta:',
      text: formattedLabel,
      badgeClass: 'bg-amber-100 text-amber-950 border-amber-400 shadow-2xs',
      iconClass: 'text-amber-700',
      cardClass: 'bg-amber-50/90 border-amber-300',
      cardLabelClass: 'text-amber-700',
      cardValueClass: 'text-amber-950'
    };
  }, []);

  const [formEstimatedMinutes, setFormEstimatedMinutes] = useState<string>('30');
  const [formChecklist, setFormChecklist] = useState<{ id: string; text: string; completed: boolean }[]>([]);
  const [newChecklistInput, setNewChecklistInput] = useState('');
  const [formPhotos, setFormPhotos] = useState<string[]>([]);
  const [formRequirePhoto, setFormRequirePhoto] = useState<boolean>(false);
  const [formError, setFormError] = useState('');

  // File upload & direct mobile camera input refs
  const fileInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const completionFileInputRef = useRef<HTMLInputElement>(null);
  const completionCameraInputRef = useRef<HTMLInputElement>(null);

  // Helpers for photo processing (compressing to standard thumbnail base64 for fast sync)
  const processImageFile = (file: File): Promise<string> => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        const img = new Image();
        img.onload = () => {
          const canvas = document.createElement('canvas');
          const maxDim = 1000;
          let width = img.width;
          let height = img.height;
          if (width > height) {
            if (width > maxDim) {
              height *= maxDim / width;
              width = maxDim;
            }
          } else {
            if (height > maxDim) {
              width *= maxDim / height;
              height = maxDim;
            }
          }
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(img, 0, 0, width, height);
            resolve(canvas.toDataURL('image/jpeg', 0.75));
          } else {
            resolve(e.target?.result as string);
          }
        };
        img.onerror = () => reject(new Error('Error procesando imagen'));
        img.src = e.target?.result as string;
      };
      reader.onerror = (e) => reject(e);
      reader.readAsDataURL(file);
    });
  };

  const handleAddPhotos = async (e: React.ChangeEvent<HTMLInputElement>, isCompletion = false) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    setIsUploadingPhoto(true);
    try {
      const fileList: File[] = Array.from(files);
      const uploadedUrls = await Promise.all(
        fileList.map(async (file, idx) => {
          const compressed = await processImageFile(file);
          return uploadFileBinaryToServer(
            compressed,
            file.name || `tarea-foto-${Date.now()}-${idx + 1}.jpg`,
            'image/jpeg'
          );
        })
      );
      if (isCompletion) {
        setCompletionPhotos(prev => [...prev, ...uploadedUrls]);
        setCompletionError('');
      } else {
        setFormPhotos(prev => [...prev, ...uploadedUrls]);
      }
    } catch (err) {
      notify('Error al procesar la imagen seleccionada');
    } finally {
      setIsUploadingPhoto(false);
      if (e.target) e.target.value = '';
    }
  };

  const openCreateModal = (defaultMode?: 'tareas' | 'proveedores') => {
    if (!canEditTasks) {
      notify('🔒 Tienes permiso de solo visualización en Tareas.');
      return;
    }
    setEditingTask(null);
    setCreationModalMode(
      defaultMode || (workspaceSection === 'proveedores' ? 'proveedores' : 'tareas')
    );
    setFormTitle('');
    setFormDescription('');
    setFormAssignedTechNames([]);
    setIsAssigneeDropdownOpen(false);
    setFormPriority('media');
    setFormCategory('mantenimiento');
    setFormArea('');
    setFormDueDate(getLocalDateString());
    setFormDueTime('');
    setFormEstimatedMinutes('30');
    setFormChecklist([]);
    setNewChecklistInput('');
    setFormPhotos([]);
    setFormRequirePhoto(false);
    setFormError('');

    setVendorEmpresa('');
    setVendorTecnico('');
    setVendorTitulo('');
    setVendorDescripcion('');
    setVendorAreaEquipo('');
    setVendorFechaInicio(getLocalDateString());
    setVendorFechaFin('');
    setVendorEstado('Programado');
    setVendorFiles([]);
    setVendorError('');
    setIsModalOpen(true);
  };

  const handleSaveVendorOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!vendorEmpresa.trim()) {
      setVendorError('Por favor ingresa el nombre de la empresa o proveedor externo.');
      return;
    }
    if (!vendorTitulo.trim()) {
      setVendorError('Por favor ingresa el trabajo a realizar o título.');
      return;
    }
    setIsSavingVendor(true);
    setVendorError('');
    try {
      const fd = new FormData();
      fd.append('empresa', vendorEmpresa.trim());
      fd.append('tecnicoContacto', vendorTecnico.trim());
      fd.append('titulo', vendorTitulo.trim());
      fd.append('descripcion', vendorDescripcion.trim());
      fd.append('areaEquipo', vendorAreaEquipo.trim());
      fd.append('fechaInicio', vendorFechaInicio.trim());
      fd.append('fechaFin', vendorFechaFin.trim());
      fd.append('estado', vendorEstado);
      if (currentUser?.id) fd.append('creadoPorId', currentUser.id);
      if (currentUser?.displayName) fd.append('creadoPor', currentUser.displayName);

      for (const file of vendorFiles) {
        const processed = file.type.startsWith('image/')
          ? await compressImageFileForUpload(file, { maxDimension: 1600, quality: 0.82 })
          : file;
        fd.append('files', processed, processed.name || file.name);
      }

      const res = await fetch('/api/proveedores', {
        method: 'POST',
        headers: {
          ...(currentUser?.id ? { 'X-User-Id': currentUser.id } : {})
        },
        body: fd
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.orden) {
        throw new Error(data.error || 'Error guardando la orden de proveedor');
      }
      setVendorOrders((prev) => [
        data.orden as ExternalVendorOrder,
        ...prev.filter((o) => o.id !== data.orden.id)
      ]);
      setIsModalOpen(false);
      setWorkspaceSection('proveedores');
      notify(`Orden de proveedor registrada (${vendorEmpresa.trim()})`);
    } catch (err: any) {
      setVendorError(err?.message || 'Error al registrar proveedor externo');
    } finally {
      setIsSavingVendor(false);
    }
  };

  const openEditModal = (task: MaintenanceTask) => {
    setEditingTask(task);
    setFormTitle(task.title);
    setFormDescription(task.description || '');
    setFormAssignedTechNames(getTaskAssigneeNames(task));
    setIsAssigneeDropdownOpen(false);
    setFormPriority(task.priority);
    setFormCategory(task.category);
    setFormArea(task.area || '');
    setFormDueDate(task.dueDate || '');
    setFormDueTime(task.dueTime || '');
    setFormEstimatedMinutes(task.estimatedMinutes ? String(task.estimatedMinutes) : '30');
    setFormChecklist(task.checklist ? task.checklist.map(c => ({ ...c })) : []);
    setNewChecklistInput('');
    setFormPhotos(task.photos ? [...task.photos] : []);
    setFormRequirePhoto(Boolean(task?.requirePhoto));
    setFormError('');
    setIsModalOpen(true);
  };

  const handleAddChecklistItem = () => {
    if (!newChecklistInput.trim()) return;
    const newItem: TaskChecklistItem = {
      id: `chk-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      text: newChecklistInput.trim(),
      completed: false
    };
    setFormChecklist(prev => [...prev, newItem]);
    setNewChecklistInput('');
  };

  const handleRemoveChecklistItem = (id: string) => {
    setFormChecklist(prev => prev.filter(item => item.id !== id));
  };

  const handleSaveTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEditTasks) {
      notify('🔒 Tienes permiso de solo visualización en Tareas.');
      return;
    }
    if (!formTitle.trim()) {
      setFormError('Por favor ingresa el título de la tarea.');
      return;
    }
    if (!formArea.trim()) {
      setFormError('Por favor especifica el área o ubicación del hotel.');
      return;
    }

    const assignedToNames = Array.from(
      new Set(formAssignedTechNames.map((n) => n.trim()).filter(Boolean))
    );
    const assignedIdsSet = new Set<string>();
    for (const techName of assignedToNames) {
      const targetNorm = normalizeTechName(techName);
      const matchedUser = (users || []).find(
        (u) =>
          u &&
          (normalizeTechName(u.displayName || u.name) === targetNorm ||
            (u.email || '').toLowerCase().trim() === techName.toLowerCase().trim())
      );
      if (matchedUser?.id) {
        assignedIdsSet.add(matchedUser.id);
      }
    }
    const assignedToIds = Array.from(assignedIdsSet);

    const persistedFormPhotos: string[] = [];
    for (let i = 0; i < formPhotos.length; i++) {
      persistedFormPhotos.push(
        await uploadFileBinaryToServer(formPhotos[i], `tarea-inicial-${Date.now()}-${i + 1}.jpg`, 'image/jpeg')
      );
    }

    const taskPayload = {
      title: formTitle.trim(),
      description: formDescription.trim(),
      assignedToIds,
      assignedToNames,
      assignedToId: assignedToIds[0] || undefined,
      assignedToName: assignedToNames.length > 0 ? assignedToNames.join(', ') : 'Todo el equipo',
      assignedToDepartment: undefined,
      priority: formPriority,
      category: formCategory,
      area: formArea.trim(),
      dueDate: formDueDate || undefined,
      dueTime: formDueTime || undefined,
      estimatedMinutes: formEstimatedMinutes ? parseInt(formEstimatedMinutes, 10) : undefined,
      checklist: formChecklist,
      photos: persistedFormPhotos,
      requirePhoto: formRequirePhoto,
      status: (editingTask ? editingTask.status : 'pendiente') as TaskStatus,
      createdById: editingTask ? editingTask.createdById : (currentUser?.id || 'usr-anon'),
      createdByName: editingTask ? editingTask.createdByName : (currentUser?.displayName || currentUser?.email || 'Compañero de Mantenimiento'),
      createdByRole: editingTask ? editingTask.createdByRole : (currentUser?.role || 'técnico'),
      comments: editingTask ? editingTask.comments : [],
      completionNotes: editingTask ? editingTask.completionNotes : undefined,
      completionPhotos: editingTask ? editingTask.completionPhotos : undefined,
      completedAt: editingTask ? editingTask.completedAt : undefined,
      completedBy: editingTask ? editingTask.completedBy : undefined
    };

    // Optimistic UI (0 ms): cerrar modal de inmediato mientras PostgreSQL persiste en segundo plano
    setIsModalOpen(false);
    if (editingTask) {
      notify(`Tarea "${formTitle}" actualizada correctamente`);
      void updateTask(editingTask.id, {
        ...taskPayload,
        updatedAt: new Date().toISOString()
      });
    } else {
      void addTask(taskPayload);
    }
  };

  const handleOpenCompleteModal = (task: MaintenanceTask) => {
    setCompletingTask(task);
    setCompletionNotes(task.completionNotes || '');
    setCompletionPhotos(task.completionPhotos ? [...task.completionPhotos] : []);
    setCompletionError('');
  };

  const handleConfirmComplete = async () => {
    if (!completingTask) return;

    const trimmedNotes = completionNotes.trim();
    const hasPhotos = completionPhotos.length > 0;
    const requiresPhoto = Boolean(completingTask.requirePhoto);

    if (requiresPhoto && !hasPhotos && !trimmedNotes) {
      const msg = 'Para cerrar esta tarea es obligatorio adjuntar al menos 1 foto de evidencia y escribir el resumen del trabajo realizado.';
      setCompletionError(msg);
      notify(`⚠️ ${msg}`);
      return;
    }

    if (requiresPhoto && !hasPhotos) {
      const msg = 'Esta tarea exige al menos 1 foto de evidencia antes de cerrarla.';
      setCompletionError(msg);
      notify(`📷 ${msg}`);
      return;
    }

    if (!trimmedNotes) {
      const msg = 'Para cerrar la tarea es obligatorio escribir el resumen de lo que se realizó.';
      setCompletionError(msg);
      notify(`📝 ${msg}`);
      return;
    }

    const closingTaskId = completingTask.id;
    const photosToSubmit = [...completionPhotos];
    setCompletionError('');
    setCompletingTask(null);

    await closeTask(closingTaskId, {
      completionNotes: trimmedNotes,
      completionPhotos: photosToSubmit
    });
  };

  const handleStartTask = async (task: MaintenanceTask) => {
    await startTask(task.id);
  };

  const handleReopenTask = async (task: MaintenanceTask) => {
    await reopenTask(task.id);
  };

  const handleOpenPostponeModal = (task: MaintenanceTask) => {
    setPostponingTask(task);
    setPostponeDueDate(task.dueDate || getLocalDateString());
    setPostponeDueTime(task.dueTime || '');
    setPostponeReason('');
    setPostponeError('');
  };

  const handleConfirmPostpone = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!postponingTask) return;
    if (!postponeDueDate.trim()) {
      setPostponeError('Debes seleccionar una nueva fecha límite.');
      return;
    }
    setIsSavingPostpone(true);
    setPostponeError('');
    try {
      const result = await postponeTask(postponingTask.id, {
        dueDate: postponeDueDate.trim(),
        dueTime: postponeDueTime.trim() || undefined,
        reason: postponeReason.trim() || undefined
      });
      if (result) {
        setPostponingTask(null);
      } else {
        setPostponeError('No se pudo actualizar la fecha en el servidor.');
      }
    } finally {
      setIsSavingPostpone(false);
    }
  };

  const handleOpenReviewModal = (task: MaintenanceTask, decision: 'approved' | 'rejected') => {
    if (!isAdmin) {
      notify('Acceso restringido: Solo un Administrador autorizado puede dar visto bueno.');
      return;
    }
    setReviewingTask(task);
    setReviewDecision(decision);
    setReviewComment('');
    setReviewError('');
  };

  const handleConfirmReview = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reviewingTask) return;
    if (reviewDecision === 'rejected' && !reviewComment.trim()) {
      setReviewError('Debes indicar el motivo por el cual se devuelve la tarea.');
      return;
    }
    setIsSavingReview(true);
    setReviewError('');
    try {
      const result = await reviewTask(reviewingTask.id, {
        decision: reviewDecision,
        reviewComment: reviewComment.trim() || undefined
      });
      if (result) {
        setReviewingTask(null);
      } else {
        setReviewError('No se pudo guardar el visto bueno en PostgreSQL.');
      }
    } finally {
      setIsSavingReview(false);
    }
  };

  const getTaskReviewBadgeInfo = (task?: MaintenanceTask | null) => {
    if (!task) return null;
    const st = normalizeStatus(task.status);
    if (st === 'completed') {
      if (task.reviewStatus === 'approved') {
        const revDate = task.reviewedAt ? formatTaskDateTimeReadable(task.reviewedAt) : '';
        return {
          status: 'approved' as const,
          label: `Visto bueno por: ${task.reviewedByName || 'Administrador'}${revDate ? ` • ${revDate}` : ''}`,
          shortLabel: `Visto bueno por: ${task.reviewedByName || 'Administrador'}`,
          comment: task.reviewComment || '',
          badgeClass: 'bg-emerald-100 text-emerald-900 border-emerald-300',
          bannerClass: 'bg-emerald-50 border-emerald-200 text-emerald-900'
        };
      }
      return {
        status: 'pending_review' as const,
        label: 'Pendiente visto bueno',
        shortLabel: 'Pendiente visto bueno',
        comment: '',
        badgeClass: 'bg-amber-100 text-amber-900 border-amber-300',
        bannerClass: 'bg-amber-50 border-amber-200 text-amber-900'
      };
    }
    if (task.reviewStatus === 'rejected') {
      return {
        status: 'rejected' as const,
        label: `Devuelta por ${task.reviewedByName || 'Supervisor'}${task.reviewComment ? `: ${task.reviewComment}` : ''}`,
        shortLabel: 'Devuelta',
        comment: task.reviewComment || '',
        badgeClass: 'bg-rose-100 text-rose-900 border-rose-300',
        bannerClass: 'bg-rose-50 border-rose-200 text-rose-900'
      };
    }
    return null;
  };

  const formatCommentTimestamp = (isoOrDateStr?: string) => {
    if (!isoOrDateStr) return '';
    try {
      const d = new Date(isoOrDateStr.includes('T') ? isoOrDateStr : isoOrDateStr.replace(' ', 'T'));
      if (isNaN(d.getTime())) return isoOrDateStr;
      const timeStr = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const dateStr = d.toLocaleDateString([], { day: '2-digit', month: 'short' });
      return `${timeStr} • ${dateStr}`;
    } catch {
      return isoOrDateStr;
    }
  };

  // Base scoped tasks (search + assignment + category) shared between Quick Stat Badges and Filtered List
  const baseScopedTasks = useMemo(() => {
    const query = String(searchTerm || '').toLowerCase().trim();
    return (userAllowedTasks || []).filter(task => {
      if (!task) return false;

      // Search term (title, description, area, equipment tag/name, assignedToName, createdByName)
      if (query) {
        const matchesTitle = String(task.title ?? '').toLowerCase().includes(query);
        const matchesDesc = String(task.description ?? '').toLowerCase().includes(query);
        const matchesArea = String(task.area ?? '').toLowerCase().includes(query);
        const matchesTag = String(task.equipmentTag ?? '').toLowerCase().includes(query);
        const matchesEq = String(task.equipmentName ?? '').toLowerCase().includes(query);
        const matchesAssigned = String(task.assignedToName ?? '').toLowerCase().includes(query);
        const matchesCreator = String(task.createdByName ?? '').toLowerCase().includes(query);
        if (!matchesTitle && !matchesDesc && !matchesArea && !matchesTag && !matchesEq && !matchesAssigned && !matchesCreator) {
          return false;
        }
      }

      // Assignment filter (supports multi-assignee arrays)
      if (assignmentFilter === 'my_tasks') {
        if (!isTaskAssignedToUser(task)) return false;
      } else if (assignmentFilter === 'created_by_me') {
        if (!isTaskCreatedByUser(task)) return false;
      } else if (assignmentFilter !== 'all') {
        const filterNorm = normalizeTechName(assignmentFilter);
        const filterUser = (users || []).find(
          (u) => u && normalizeTechName(u.displayName || u.name) === filterNorm
        );
        const taskIds = Array.isArray(task.assignedToIds) ? task.assignedToIds : [];
        const matchId =
          task.assignedToId === assignmentFilter ||
          taskIds.includes(assignmentFilter) ||
          Boolean(filterUser?.id && (task.assignedToId === filterUser.id || taskIds.includes(filterUser.id)));
        const assigneeNames = getTaskAssigneeNames(task);
        const matchArrayNames = assigneeNames.some((n) => {
          const nNorm = normalizeTechName(n);
          return Boolean(nNorm && filterNorm && nNorm === filterNorm);
        });
        const taskAssignedNorm = normalizeTechName(task.assignedToName);
        const matchScalarName = Boolean(taskAssignedNorm && filterNorm && taskAssignedNorm === filterNorm);
        if (!matchId && !matchArrayNames && !matchScalarName) return false;
      }

      // Category filter
      if (categoryFilter !== 'all' && stripAccentsLower(task.category) !== stripAccentsLower(categoryFilter)) {
        return false;
      }

      return true;
    });
  }, [userAllowedTasks, searchTerm, assignmentFilter, categoryFilter, users, isTaskAssignedToUser, isTaskCreatedByUser, normalizeTechName, getTaskAssigneeNames]);

  // Filtered tasks computation (guarantees 1:1 invariant match with quick stat badges)
  const filteredTasks = useMemo(() => {
    return baseScopedTasks.filter(task => {
      if (activeStatusTab !== 'all') {
        if (!matchesQuickTab(task, activeStatusTab)) return false;
        if (activeStatusTab !== 'urgent' && priorityFilter !== 'all') {
          if (normalizePriority(task.priority) !== normalizePriority(priorityFilter)) return false;
        }
        return true;
      }

      if (statusFilter !== 'all' && normalizeStatus(task.status) !== normalizeStatus(statusFilter)) {
        return false;
      }

      if (priorityFilter !== 'all' && normalizePriority(task.priority) !== normalizePriority(priorityFilter)) {
        return false;
      }

      return true;
    });
  }, [baseScopedTasks, activeStatusTab, statusFilter, priorityFilter]);

  // Map each task to a 1-based chronological creation index: Tarea #1, Tarea #2, ...
  const taskOrderMap = useMemo(() => {
    const list = [...(userAllowedTasks || [])];
    list.sort((a, b) => {
      const timeA = new Date(String(a.createdAt || 0).replace(' ', 'T')).getTime();
      const timeB = new Date(String(b.createdAt || 0).replace(' ', 'T')).getTime();
      if (!isNaN(timeA) && !isNaN(timeB) && timeA !== timeB) {
        return timeA - timeB;
      }
      return String(a.id || '').localeCompare(String(b.id || ''));
    });
    const map = new Map<string, number>();
    list.forEach((t, idx) => {
      if (t && t.id) {
        map.set(t.id, idx + 1);
      }
    });
    return map;
  }, [userAllowedTasks]);

  // Tasks ordered chronologically by creation
  const sortedTasks = useMemo(() => {
    return [...filteredTasks].sort((a, b) => {
      const numA = taskOrderMap.get(a.id) ?? 9999;
      const numB = taskOrderMap.get(b.id) ?? 9999;
      return numA - numB;
    });
  }, [filteredTasks, taskOrderMap]);

  // Quick stats computed synchronously from the exact same baseScopedTasks & predicates
  const stats = useMemo(() => {
    const allAllowed = userAllowedTasks || [];
    const scoped = baseScopedTasks;
    const pending = scoped.filter(t => matchesQuickTab(t, 'pending')).length;
    const inProgress = scoped.filter(t => matchesQuickTab(t, 'in_progress')).length;
    const completed = scoped.filter(t => matchesQuickTab(t, 'completed')).length;
    const urgent = scoped.filter(t => matchesQuickTab(t, 'urgent')).length;
    const myTasksCount = allAllowed.filter(t => {
      const st = normalizeStatus(t.status);
      return st !== 'completed' && st !== 'cancelled' && isTaskAssignedToUser(t);
    }).length;

    return {
      total: allAllowed.length,
      scopedTotal: scoped.length,
      pending,
      inProgress,
      completed,
      urgent,
      myTasksCount
    };
  }, [userAllowedTasks, baseScopedTasks, isTaskAssignedToUser]);

  // Options for BeautifulSelect Filter Dropdown (Exclusively configured Hotel Technicians)
  const companionFilterOptions: BeautifulSelectOption[] = useMemo(() => {
    return [
      {
        value: 'all',
        label: 'Todos los compañeros',
        subtitle: 'Ver tareas de todo el equipo',
        icon: <Users className="w-3.5 h-3.5 text-emerald-600" />
      },
      ...configuredCompanions.map((tech) => ({
        value: tech,
        label: tech,
        subtitle: 'Personal Técnico del Hotel',
        icon: <User className="w-3.5 h-3.5 text-emerald-600" />
      }))
    ];
  }, [configuredCompanions]);

  const statusFilterOptions: BeautifulSelectOption[] = useMemo(() => [
    { value: 'all', label: 'Todos los estados', colorDot: 'bg-slate-400' },
    { value: 'pendiente', label: 'Pendiente', colorDot: 'bg-amber-500' },
    { value: 'en_progreso', label: 'En Progreso', colorDot: 'bg-blue-500' },
    { value: 'completada', label: 'Completada', colorDot: 'bg-emerald-500' },
    { value: 'cancelada', label: 'Cancelada', colorDot: 'bg-slate-400' }
  ], []);

  const priorityFilterOptions: BeautifulSelectOption[] = useMemo(() => [
    { value: 'all', label: 'Todas las prioridades', colorDot: 'bg-slate-400' },
    { value: 'urgente', label: 'Urgente', colorDot: 'bg-rose-500' },
    { value: 'alta', label: 'Alta', colorDot: 'bg-orange-500' },
    { value: 'media', label: 'Media', colorDot: 'bg-blue-500' },
    { value: 'baja', label: 'Baja', colorDot: 'bg-emerald-500' }
  ], []);

  const categoryFilterOptions: BeautifulSelectOption[] = useMemo(() => [
    { value: 'all', label: 'Todas las categorías', icon: <Filter className="w-3.5 h-3.5 text-slate-400" /> },
    ...Object.entries(CATEGORY_CONFIG).map(([key, config]) => {
      const IconComp = config.icon;
      return {
        value: key,
        label: config.label,
        icon: <IconComp className={`w-3.5 h-3.5 ${config.color}`} />
      };
    })
  ], []);

  const modalCategoryOptions: BeautifulSelectOption[] = useMemo(() => 
    Object.entries(CATEGORY_CONFIG).map(([key, config]) => {
      const IconComp = config.icon;
      return {
        value: key,
        label: config.label,
        icon: <IconComp className={`w-3.5 h-3.5 ${config.color}`} />
      };
    })
  , []);

  return (
    <div id="tasks-module" className="space-y-6">
      {/* Top Banner / Header */}
      <div className="bg-white rounded-2xl p-6 shadow-sm border border-slate-200">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div className="flex items-center space-x-3.5">
            <div className="p-3 bg-emerald-600 text-white rounded-2xl shadow-md shadow-emerald-600/20">
              <CheckSquare className="w-7 h-7" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-2xl font-bold text-slate-900 tracking-tight">
                  Tareas para Compañeros
                </h1>
                <span className="px-2.5 py-0.5 text-xs font-semibold bg-emerald-100 text-emerald-800 rounded-full border border-emerald-200">
                  En Vivo
                </span>
              </div>
              <p className="text-sm text-slate-500 mt-0.5">
                Crea, asigna y realiza seguimiento a las actividades y tareas entre compañeros del equipo.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {/* Selector de nivel superior: Tareas vs Proveedores */}
            <div className="inline-flex items-center bg-slate-100 p-1 rounded-xl border border-slate-200">
              <button
                type="button"
                onClick={() => setWorkspaceSection('tareas')}
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-bold transition-all cursor-pointer tabular-nums ${
                  workspaceSection === 'tareas'
                    ? 'bg-slate-900 text-white shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <CheckSquare className="w-3.5 h-3.5" />
                <span>Tareas ({stats.total})</span>
              </button>
              <button
                type="button"
                onClick={() => setWorkspaceSection('proveedores')}
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-bold transition-all cursor-pointer tabular-nums ${
                  workspaceSection === 'proveedores'
                    ? 'bg-slate-900 text-white shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Building2 className="w-3.5 h-3.5" />
                <span>Proveedores ({vendorOrders.length})</span>
              </button>
            </div>

            {canEditTasks ? (
              <button
                id="btn-create-task"
                type="button"
                onClick={() => openCreateModal()}
                className="inline-flex items-center space-x-2 px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold rounded-xl shadow-md hover:shadow-lg transition-all active:scale-95 cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                <span>{workspaceSection === 'proveedores' ? '+ Nueva Orden / Proveedor' : '+ Nueva Tarea para Compañero'}</span>
              </button>
            ) : (
              <span className="inline-flex items-center px-3 py-2 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 text-xs font-bold">
                Solo lectura
              </span>
            )}
          </div>
        </div>

        {/* Quick Stat Badges */}
        {workspaceSection === 'tareas' && (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 mt-6 pt-5 border-t border-slate-100">
          <button
            type="button"
            onClick={() => handleSelectQuickTab('all')}
            aria-pressed={activeStatusTab === 'all' && assignmentFilter === 'all' && statusFilter === 'all' && priorityFilter === 'all' && categoryFilter === 'all' && !searchTerm.trim()}
            className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
              activeStatusTab === 'all' && assignmentFilter === 'all' && statusFilter === 'all' && priorityFilter === 'all' && categoryFilter === 'all' && !searchTerm.trim()
                ? 'bg-slate-900 text-white border-slate-900 shadow-sm'
                : 'bg-slate-50 hover:bg-slate-100 border-slate-200 text-slate-700'
            }`}
          >
            <div className="text-xs font-medium opacity-80">Total Tareas</div>
            <div className="text-xl font-bold mt-0.5 tabular-nums">{stats.total}</div>
          </button>

          <button
            type="button"
            onClick={handleSelectMyTasksQuick}
            aria-pressed={assignmentFilter === 'my_tasks' && activeStatusTab === 'all'}
            className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
              assignmentFilter === 'my_tasks' && activeStatusTab === 'all'
                ? 'bg-emerald-700 text-white border-emerald-700 shadow-sm'
                : 'bg-emerald-50 hover:bg-emerald-100 border-emerald-200 text-emerald-900'
            }`}
          >
            <div className="text-xs font-medium opacity-80">Mis Tareas</div>
            <div className="text-xl font-bold mt-0.5 tabular-nums">{stats.myTasksCount}</div>
          </button>

          <button
            type="button"
            onClick={() => handleSelectQuickTab('pending')}
            aria-pressed={activeStatusTab === 'pending'}
            className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
              activeStatusTab === 'pending'
                ? 'bg-amber-600 text-white border-amber-600 shadow-sm'
                : 'bg-amber-50 hover:bg-amber-100 border-amber-200 text-amber-900'
            }`}
          >
            <div className="text-xs font-medium opacity-80">Pendientes</div>
            <div className="text-xl font-bold mt-0.5 tabular-nums">{stats.pending}</div>
          </button>

          <button
            type="button"
            onClick={() => handleSelectQuickTab('in_progress')}
            aria-pressed={activeStatusTab === 'in_progress'}
            className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
              activeStatusTab === 'in_progress'
                ? 'bg-blue-600 text-white border-blue-600 shadow-sm'
                : 'bg-blue-50 hover:bg-blue-100 border-blue-200 text-blue-900'
            }`}
          >
            <div className="text-xs font-medium opacity-80">En Progreso</div>
            <div className="text-xl font-bold mt-0.5 tabular-nums">{stats.inProgress}</div>
          </button>

          <button
            type="button"
            onClick={() => handleSelectQuickTab('completed')}
            aria-pressed={activeStatusTab === 'completed'}
            className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
              activeStatusTab === 'completed'
                ? 'bg-teal-700 text-white border-teal-700 shadow-sm'
                : 'bg-teal-50 hover:bg-teal-100 border-teal-200 text-teal-900'
            }`}
          >
            <div className="text-xs font-medium opacity-80">Completadas</div>
            <div className="text-xl font-bold mt-0.5 tabular-nums">{stats.completed}</div>
          </button>

          <button
            type="button"
            onClick={() => handleSelectQuickTab('urgent')}
            aria-pressed={activeStatusTab === 'urgent'}
            className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
              activeStatusTab === 'urgent'
                ? 'bg-rose-600 text-white border-rose-600 shadow-sm'
                : 'bg-rose-50 hover:bg-rose-100 border-rose-200 text-rose-900'
            }`}
          >
            <div className="text-xs font-medium opacity-80">Urgentes</div>
            <div className="text-xl font-bold mt-0.5 flex items-center gap-1.5 tabular-nums">
              <span>{stats.urgent}</span>
              {stats.urgent > 0 && <span className="w-2 h-2 rounded-full bg-rose-500 animate-ping" />}
            </div>
          </button>
        </div>
        )}
      </div>

      {workspaceSection === 'proveedores' ? (
        <ProveedoresPanel
          orders={vendorOrders}
          isLoading={isLoadingVendors}
          onOrderUpdated={(updated) =>
            setVendorOrders((prev) => [
              updated,
              ...prev.filter((o) => o.id !== updated.id)
            ])
          }
          onOrderDeleted={(deletedId) =>
            setVendorOrders((prev) => prev.filter((o) => o.id !== deletedId))
          }
          onCreateNewVendor={() => openCreateModal('proveedores')}
        />
      ) : (
      <>
      {/* Filter and Search Bar */}
      <div className="bg-white rounded-2xl p-4 shadow-sm border border-slate-200 space-y-3">
        <div className="flex flex-col md:flex-row gap-3">
          {/* Search Box */}
          <div className="relative flex-1">
            <Search className="w-5 h-5 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              id="input-search-tasks"
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Buscar por tarea, compañero asignado, área o equipo..."
              className="w-full pl-10 pr-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:bg-white text-slate-900 placeholder:text-slate-400"
            />
            {searchTerm && (
              <button
                type="button"
                onClick={() => setSearchTerm('')}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>

          {/* Quick Tab: Assignment filter */}
          <div className="flex items-center gap-1.5 bg-slate-100 p-1 rounded-xl shrink-0 overflow-x-auto">
            {isAdmin && (
              <button
                type="button"
                onClick={() => setAssignmentFilter('all')}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all whitespace-nowrap ${
                  assignmentFilter === 'all'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Todas ({stats.total})
              </button>
            )}
            <button
              type="button"
              onClick={() => setAssignmentFilter('my_tasks')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all whitespace-nowrap ${
                assignmentFilter === 'my_tasks' || (!isAdmin && assignmentFilter === 'all')
                  ? 'bg-emerald-600 text-white shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Mis Tareas ({stats.myTasksCount})
            </button>
            <button
              type="button"
              onClick={() => setAssignmentFilter('created_by_me')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all whitespace-nowrap ${
                assignmentFilter === 'created_by_me'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Creadas por mí
            </button>
          </div>

          {/* View Mode Switcher: Lista vs Cuadros vs Estadísticas */}
          <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-xl shrink-0 self-start md:self-auto">
            <button
              type="button"
              onClick={() => handleChangeViewMode('lista')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all whitespace-nowrap cursor-pointer ${
                viewMode === 'lista'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
              title="Ver tareas como lista compacta"
            >
              <LayoutList className="w-3.5 h-3.5 text-emerald-600" />
              <span>Lista</span>
            </button>
            <button
              type="button"
              onClick={() => handleChangeViewMode('cuadros')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all whitespace-nowrap cursor-pointer ${
                viewMode === 'cuadros'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
              title="Ver tareas como cuadros / tarjetas"
            >
              <LayoutGrid className="w-3.5 h-3.5 text-emerald-600" />
              <span>Cuadros</span>
            </button>
            <button
              type="button"
              onClick={() => handleChangeViewMode('estadisticas')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all whitespace-nowrap cursor-pointer ${
                viewMode === 'estadisticas'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
              title="Registros de auditoría y estadísticas por persona"
            >
              <BarChart3 className="w-3.5 h-3.5 text-blue-600" />
              <span>Estadísticas</span>
            </button>
          </div>
        </div>

        {viewMode !== 'estadisticas' && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 pt-3 border-t border-slate-100">
            {/* Asignado a / Compañero registrado en configuración */}
            {isAdmin ? (
              <BeautifulSelect
                label="Compañero Asignado"
                value={assignmentFilter === 'my_tasks' || assignmentFilter === 'created_by_me' ? 'all' : assignmentFilter}
                onChange={(val) => setAssignmentFilter(val)}
                options={companionFilterOptions}
                leadingIcon={<Users className="w-3.5 h-3.5 text-emerald-600" />}
                placeholder="Todos los compañeros"
              />
            ) : (
              <div className="w-full">
                <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1 truncate">
                  Usuario Asignado
                </label>
                <div className="w-full px-3 py-2 bg-emerald-50 border border-emerald-200 rounded-xl text-xs font-semibold text-emerald-900 flex items-center justify-between shadow-2xs">
                  <div className="flex items-center gap-2 truncate">
                    <User className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                    <span className="truncate">{currentUser?.displayName || 'Mi Usuario'}</span>
                  </div>
                  <span className="text-[10px] bg-emerald-200/70 text-emerald-900 font-bold px-1.5 py-0.5 rounded-full shrink-0">
                    Asignadas a ti
                  </span>
                </div>
              </div>
            )}

            {/* Estado */}
            <BeautifulSelect
              label="Estado"
              value={statusFilter}
              onChange={(val) => {
                setStatusFilter(val);
                if (val === 'pendiente') {
                  setActiveStatusTab('pending');
                } else if (val === 'en_progreso') {
                  setActiveStatusTab('in_progress');
                } else if (val === 'completada') {
                  setActiveStatusTab('completed');
                } else if (val === 'all') {
                  setActiveStatusTab(priorityFilter === 'urgente' ? 'urgent' : 'all');
                } else {
                  setActiveStatusTab('all');
                }
              }}
              options={statusFilterOptions}
              leadingIcon={<Clock className="w-3.5 h-3.5 text-blue-600" />}
              placeholder="Todos los estados"
            />

            {/* Prioridad */}
            <BeautifulSelect
              label="Prioridad"
              value={priorityFilter}
              onChange={(val) => {
                setPriorityFilter(val);
                if (val === 'urgente' && statusFilter === 'all') {
                  setActiveStatusTab('urgent');
                } else if (activeStatusTab === 'urgent' && val !== 'urgente') {
                  setActiveStatusTab('all');
                }
              }}
              options={priorityFilterOptions}
              leadingIcon={<AlertTriangle className="w-3.5 h-3.5 text-rose-600" />}
              placeholder="Todas las prioridades"
            />

            {/* Categoría */}
            <BeautifulSelect
              label="Categoría"
              value={categoryFilter}
              onChange={(val) => setCategoryFilter(val)}
              options={categoryFilterOptions}
              leadingIcon={<Wrench className="w-3.5 h-3.5 text-teal-600" />}
              placeholder="Todas las categorías"
            />
          </div>
        )}
      </div>

      {/* Task List / Cards Grid / Registros y Estadísticas */}
      {viewMode === 'estadisticas' ? (
        <div className="space-y-5">
          {/* Estadísticas Filters Bar */}
          <div className="bg-white rounded-2xl p-4 sm:p-5 border border-slate-200 shadow-sm space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="p-2 rounded-xl bg-blue-50 text-blue-600 border border-blue-200">
                  <BarChart3 className="w-5 h-5" />
                </div>
                <div>
                  <h2 className="text-base font-bold text-slate-900">
                    Registros y Estadísticas de Tareas
                  </h2>
                  <p className="text-xs text-slate-500">
                    Rendimiento por compañero, tareas vencidas, prioridades y trazabilidad en PostgreSQL.
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={() => void fetchTaskStatistics(false)}
                  disabled={isLoadingStats}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold transition-colors cursor-pointer disabled:opacity-60"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isLoadingStats ? 'animate-spin' : ''}`} />
                  <span>Actualizar</span>
                </button>
                {(statsStartDate || statsEndDate || statsPerson !== 'all' || statsStatus !== 'all' || statsPriority !== 'all' || statsOverdueOnly) && (
                  <button
                    type="button"
                    onClick={() => {
                      setStatsStartDate('');
                      setStatsEndDate('');
                      setStatsPerson('all');
                      setStatsStatus('all');
                      setStatsPriority('all');
                      setStatsOverdueOnly(false);
                    }}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-bold transition-colors cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                    <span>Limpiar filtros</span>
                  </button>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3 pt-3 border-t border-slate-100">
              <div>
                <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">
                  Desde
                </label>
                <input
                  type="date"
                  value={statsStartDate}
                  onChange={(e) => setStatsStartDate(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">
                  Hasta
                </label>
                <input
                  type="date"
                  value={statsEndDate}
                  onChange={(e) => setStatsEndDate(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">
                  Persona
                </label>
                <select
                  value={statsPerson}
                  onChange={(e) => setStatsPerson(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                >
                  <option value="all">Todas las personas</option>
                  {configuredCompanions.map((personName) => (
                    <option key={personName} value={personName}>
                      {personName}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">
                  Estado
                </label>
                <select
                  value={statsStatus}
                  onChange={(e) => setStatsStatus(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                >
                  <option value="all">Todos</option>
                  <option value="pendiente">Pendiente</option>
                  <option value="en_progreso">En Progreso</option>
                  <option value="completada">Completada</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">
                  Prioridad
                </label>
                <select
                  value={statsPriority}
                  onChange={(e) => setStatsPriority(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                >
                  <option value="all">Todas</option>
                  <option value="urgente">Urgente</option>
                  <option value="alta">Alta</option>
                  <option value="media">Media</option>
                  <option value="baja">Baja</option>
                </select>
              </div>
              <div className="flex items-end">
                <button
                  type="button"
                  onClick={() => setStatsOverdueOnly((prev) => !prev)}
                  className={`w-full px-3 py-2 rounded-xl border text-xs font-bold flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
                    statsOverdueOnly
                      ? 'bg-rose-600 text-white border-rose-600 shadow-sm'
                      : 'bg-rose-50 text-rose-700 border-rose-200 hover:bg-rose-100'
                  }`}
                >
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span>Solo vencidas</span>
                </button>
              </div>
            </div>
          </div>

          {/* Summary KPI Grid */}
          {statsData && (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
                <div className="bg-white rounded-2xl p-4 border border-slate-200 shadow-2xs">
                  <div className="text-[11px] font-bold text-slate-500 uppercase">Total</div>
                  <div className="text-2xl font-black text-slate-900 mt-1 tabular-nums">{statsData.summary.total}</div>
                </div>
                <div className="bg-amber-50 rounded-2xl p-4 border border-amber-200 shadow-2xs">
                  <div className="text-[11px] font-bold text-amber-800 uppercase">Pendientes</div>
                  <div className="text-2xl font-black text-amber-900 mt-1 tabular-nums">{statsData.summary.pendientes}</div>
                </div>
                <div className="bg-blue-50 rounded-2xl p-4 border border-blue-200 shadow-2xs">
                  <div className="text-[11px] font-bold text-blue-800 uppercase">En Progreso</div>
                  <div className="text-2xl font-black text-blue-900 mt-1 tabular-nums">{statsData.summary.enProgreso}</div>
                </div>
                <div className="bg-emerald-50 rounded-2xl p-4 border border-emerald-200 shadow-2xs">
                  <div className="text-[11px] font-bold text-emerald-800 uppercase">Completadas</div>
                  <div className="text-2xl font-black text-emerald-900 mt-1 tabular-nums">{statsData.summary.completadas}</div>
                </div>
                <div className="bg-indigo-50 rounded-2xl p-4 border border-indigo-200 shadow-2xs">
                  <div className="text-[11px] font-bold text-indigo-800 uppercase">Reabiertas</div>
                  <div className="text-2xl font-black text-indigo-900 mt-1 tabular-nums">{statsData.summary.reabiertas}</div>
                </div>
                <div className="bg-rose-50 rounded-2xl p-4 border border-rose-200 shadow-2xs">
                  <div className="text-[11px] font-bold text-rose-800 uppercase">Vencidas</div>
                  <div className="text-2xl font-black text-rose-900 mt-1 tabular-nums">{statsData.summary.vencidasTotal}</div>
                  <div className="text-[10px] font-semibold text-rose-700 mt-0.5 tabular-nums">
                    Activas: {statsData.summary.vencidasActivas} • Tarde: {statsData.summary.completadasConRetraso}
                  </div>
                </div>
              </div>

              {/* Priority Breakdown */}
              <div className="bg-white rounded-2xl p-4 border border-slate-200 shadow-2xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <span className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                  Distribución por Prioridad
                </span>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 flex-1 sm:max-w-xl">
                  <div className="px-3 py-2 rounded-xl bg-rose-50 border border-rose-200 flex items-center justify-between text-xs font-bold text-rose-800">
                    <span>Urgente</span>
                    <span className="tabular-nums text-sm">{statsData.summary.byPriority.urgente}</span>
                  </div>
                  <div className="px-3 py-2 rounded-xl bg-orange-50 border border-orange-200 flex items-center justify-between text-xs font-bold text-orange-800">
                    <span>Alta</span>
                    <span className="tabular-nums text-sm">{statsData.summary.byPriority.alta}</span>
                  </div>
                  <div className="px-3 py-2 rounded-xl bg-blue-50 border border-blue-200 flex items-center justify-between text-xs font-bold text-blue-800">
                    <span>Media</span>
                    <span className="tabular-nums text-sm">{statsData.summary.byPriority.media}</span>
                  </div>
                  <div className="px-3 py-2 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center justify-between text-xs font-bold text-emerald-800">
                    <span>Baja</span>
                    <span className="tabular-nums text-sm">{statsData.summary.byPriority.baja}</span>
                  </div>
                </div>
              </div>

              {/* Per-person Statistics Table */}
              <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
                <div className="px-4 sm:px-5 py-3.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2">
                    <Users className="w-4 h-4 text-emerald-600" />
                    <h3 className="text-sm font-bold text-slate-900">
                      Desglose por Persona ({statsData.byPerson.length})
                    </h3>
                  </div>
                  <span className="text-[11px] text-slate-500">
                    Toca una persona para filtrar sus tareas y auditoría
                  </span>
                </div>

                {statsData.byPerson.length === 0 ? (
                  <div className="p-8 text-center text-xs text-slate-500">
                    No hay registros de personas para los filtros seleccionados.
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="bg-slate-50/80 border-b border-slate-200 text-[11px] font-bold text-slate-600 uppercase tracking-wider">
                          <th className="py-3 px-4">Persona</th>
                          <th className="py-3 px-3 text-center">Total</th>
                          <th className="py-3 px-3 text-center">Pend.</th>
                          <th className="py-3 px-3 text-center">En Prog.</th>
                          <th className="py-3 px-3 text-center">Comp.</th>
                          <th className="py-3 px-3 text-center">Reabiertas</th>
                          <th className="py-3 px-3 text-center">Vencidas</th>
                          <th className="py-3 px-4">Prioridades (U / A / M / B)</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {statsData.byPerson.map((person) => {
                          const isSelectedPerson =
                            statsPerson !== 'all' &&
                            normalizeTechName(statsPerson) === normalizeTechName(person.name);
                          return (
                            <tr
                              key={person.key}
                              onClick={() =>
                                setStatsPerson(isSelectedPerson ? 'all' : person.name)
                              }
                              className={`transition-colors cursor-pointer ${
                                isSelectedPerson
                                  ? 'bg-blue-50/90'
                                  : 'hover:bg-slate-50'
                              }`}
                            >
                              <td className="py-3 px-4">
                                <div className="font-bold text-slate-900">{person.name}</div>
                                <div className="text-[10px] text-slate-500 capitalize">{person.role}</div>
                              </td>
                              <td className="py-3 px-3 text-center font-black text-slate-900 tabular-nums">
                                {person.totalAssigned}
                              </td>
                              <td className="py-3 px-3 text-center font-bold text-amber-700 tabular-nums">
                                {person.pendientes}
                              </td>
                              <td className="py-3 px-3 text-center font-bold text-blue-700 tabular-nums">
                                {person.enProgreso}
                              </td>
                              <td className="py-3 px-3 text-center font-bold text-emerald-700 tabular-nums">
                                {person.completadas}
                              </td>
                              <td className="py-3 px-3 text-center font-bold text-indigo-700 tabular-nums">
                                {person.reabiertas}
                              </td>
                              <td className="py-3 px-3 text-center tabular-nums">
                                <span
                                  className={`inline-flex items-center px-2 py-0.5 rounded-md font-bold ${
                                    person.vencidasTotal > 0
                                      ? 'bg-rose-100 text-rose-800 border border-rose-200'
                                      : 'text-slate-500'
                                  }`}
                                  title={`Activas vencidas: ${person.vencidasActivas}, Completadas tarde: ${person.completadasConRetraso}`}
                                >
                                  {person.vencidasTotal}
                                </span>
                              </td>
                              <td className="py-3 px-4 tabular-nums">
                                <div className="flex items-center gap-1.5 text-[11px] font-bold">
                                  <span className="px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200">{person.urgente}U</span>
                                  <span className="px-1.5 py-0.5 rounded bg-orange-50 text-orange-700 border border-orange-200">{person.alta}A</span>
                                  <span className="px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 border border-blue-200">{person.media}M</span>
                                  <span className="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200">{person.baja}B</span>
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* Filtered Tasks Preview for Selected Filters / Person */}
              {(() => {
                const matchingStatsTaskIds = new Set(
                  statsData.byPerson.flatMap((p) => p.taskIds || [])
                );
                const visibleStatsTasks = userAllowedTasks.filter((t) =>
                  matchingStatsTaskIds.has(t.id)
                );
                return (
                  <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
                    <div className="px-4 sm:px-5 py-3.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2">
                        <CheckSquare className="w-4 h-4 text-blue-600" />
                        <h3 className="text-sm font-bold text-slate-900">
                          Tareas Incluidas en el Reporte ({visibleStatsTasks.length})
                        </h3>
                      </div>
                      {statsPerson !== 'all' && (
                        <span className="px-2.5 py-0.5 rounded-lg bg-blue-100 text-blue-800 text-xs font-bold">
                          Persona: {statsPerson}
                        </span>
                      )}
                    </div>
                    {visibleStatsTasks.length === 0 ? (
                      <div className="p-6 text-center text-xs text-slate-500">
                        No hay tareas coincidentes con los filtros aplicados.
                      </div>
                    ) : (
                      <div className="divide-y divide-slate-100 max-h-80 overflow-y-auto">
                        {visibleStatsTasks.map((t) => {
                          const sCfg = STATUS_CONFIG[t.status] || STATUS_CONFIG.pendiente;
                          const pCfg = PRIORITY_CONFIG[t.priority] || PRIORITY_CONFIG.media;
                          const dueInfo = getDueDateBadgeInfo(t);
                          return (
                            <button
                              key={t.id}
                              type="button"
                              onClick={() => setActiveTaskId(t.id)}
                              className="w-full text-left px-4 py-3 hover:bg-slate-50 flex flex-col sm:flex-row sm:items-center justify-between gap-2 transition-colors cursor-pointer"
                            >
                              <div className="min-w-0 flex-1 space-y-1">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span className="px-1.5 py-0.5 text-[10px] font-black rounded bg-slate-900 text-white font-mono">
                                    #{taskOrderMap.get(t.id) || 1}
                                  </span>
                                  <span className={`px-2 py-0.5 text-[10px] font-bold rounded border ${pCfg.bg} ${pCfg.text} ${pCfg.border}`}>
                                    {pCfg.label}
                                  </span>
                                  <span className="text-xs font-bold text-slate-900 truncate">
                                    {t.title}
                                  </span>
                                </div>
                                <div className="flex items-center gap-3 text-[11px] text-slate-500 flex-wrap">
                                  <span>{getTaskAssigneeNames(t).join(', ') || t.assignedToName || 'Todo el equipo'}</span>
                                  <span>• {t.area}</span>
                                  {dueInfo && (
                                    <span className={`px-1.5 py-0.2 rounded font-bold border ${dueInfo.badgeClass}`}>
                                      {dueInfo.prefix} {dueInfo.text}
                                    </span>
                                  )}
                                </div>
                              </div>
                              <div className="flex items-center gap-2 shrink-0">
                                <span className={`px-2 py-0.5 text-[11px] font-bold rounded-lg border ${sCfg.bg} ${sCfg.text} ${sCfg.border}`}>
                                  {sCfg.label}
                                </span>
                                <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-blue-600">
                                  <Eye className="w-3.5 h-3.5" />
                                  <span>Ver detalle</span>
                                </span>
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* Global Audit Log Timeline */}
              <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
                <div className="px-4 sm:px-5 py-3.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <History className="w-4 h-4 text-indigo-600" />
                    <h3 className="text-sm font-bold text-slate-900">
                      Historial de Auditoría ({statsData.auditLogs.length})
                    </h3>
                  </div>
                </div>
                {statsData.auditLogs.length === 0 ? (
                  <div className="p-8 text-center text-xs text-slate-500">
                    No hay eventos de auditoría registrados para este filtro.
                  </div>
                ) : (
                  <div className="divide-y divide-slate-100 max-h-96 overflow-y-auto">
                    {statsData.auditLogs.map((log) => (
                      <div
                        key={String(log.id)}
                        onClick={() => {
                          if (log.taskId) setActiveTaskId(log.taskId);
                        }}
                        className="px-4 py-3 hover:bg-slate-50 flex flex-col sm:flex-row sm:items-center justify-between gap-2 cursor-pointer transition-colors"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="px-2 py-0.5 rounded-md bg-indigo-50 text-indigo-800 border border-indigo-200 text-[10px] font-bold uppercase">
                              {log.action.replace('_', ' ')}
                            </span>
                            <span className="text-xs font-bold text-slate-900 truncate">
                              {log.taskTitle || log.taskId}
                            </span>
                          </div>
                          <div className="text-[11px] text-slate-600 flex items-center gap-2 flex-wrap">
                            <span className="font-semibold text-slate-800">{log.userName || 'Sistema'}</span>
                            {log.details?.previousDueDate && log.details?.newDueDate && (
                              <span>
                                • Fecha: {log.details.previousDueDate} → <strong>{log.details.newDueDate}</strong>
                              </span>
                            )}
                            {log.details?.reason && (
                              <span className="italic text-slate-500">• Motivo: {log.details.reason}</span>
                            )}
                          </div>
                        </div>
                        <span className="text-[11px] text-slate-400 tabular-nums shrink-0">
                          {formatTaskDateTimeReadable(log.createdAt) || log.createdAt}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      ) : filteredTasks.length === 0 ? (
        <div className="bg-white rounded-2xl p-12 text-center border border-slate-200">
          <div className="w-16 h-16 bg-slate-100 text-slate-400 rounded-2xl flex items-center justify-center mx-auto mb-4">
            <CheckSquare className="w-8 h-8" />
          </div>
          <h3 className="text-base font-semibold text-slate-800">
            No se encontraron tareas
          </h3>
          <p className="text-sm text-slate-500 mt-1 max-w-md mx-auto">
            {searchTerm || activeStatusTab !== 'all' || statusFilter !== 'all' || priorityFilter !== 'all' || categoryFilter !== 'all' || assignmentFilter !== 'all'
              ? 'Intenta ajustar los filtros de búsqueda para ver más tareas.'
              : 'Aún no hay tareas creadas. Crea una nueva tarea para tus compañeros usando el botón superior.'}
          </p>
          <div className="mt-5 flex items-center justify-center gap-2.5 flex-wrap">
            {(searchTerm || activeStatusTab !== 'all' || statusFilter !== 'all' || priorityFilter !== 'all' || categoryFilter !== 'all' || assignmentFilter !== 'all') && (
              <button
                type="button"
                onClick={() => handleSelectQuickTab('all')}
                className="inline-flex items-center space-x-2 px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-sm font-semibold rounded-xl transition-all cursor-pointer"
              >
                <X className="w-4 h-4" />
                <span>Ver todas las tareas</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => openCreateModal('tareas')}
              className="inline-flex items-center space-x-2 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold rounded-xl transition-all shadow-sm cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>Crear nueva tarea</span>
            </button>
          </div>
        </div>
      ) : viewMode === 'lista' ? (
        <div className="space-y-3">
          <div className="bg-slate-50 rounded-xl px-4 py-2.5 border border-slate-200 flex items-center justify-between text-[11px] font-bold text-slate-500 uppercase tracking-wider">
            <span>Listado de Tareas ({sortedTasks.length}) — Haz clic en cualquier tarea para ver toda la información</span>
            <span className="hidden sm:inline">Estado y Acciones</span>
          </div>

          <div className="space-y-3">
            {sortedTasks.map((task) => {
              const normStatus = normalizeStatus(task.status);
              const normPriority = normalizePriority(task.priority);
              const priorityStyle = getPriorityConfig(task.priority);
              const statusStyle = getStatusConfig(task.status);
              const categoryStyle = CATEGORY_CONFIG[task.category] || CATEGORY_CONFIG.mantenimiento;
              const checklistItems = Array.isArray(task.checklist) ? task.checklist : [];
              const completedCount = checklistItems.filter(c => c && c.completed).length;
              const commentsCount = Array.isArray(task.comments) ? task.comments.length : 0;
              const photosTotal = (Array.isArray(task.photos) ? task.photos.length : 0) + (Array.isArray(task.completionPhotos) ? task.completionPhotos.length : 0);
              const isAssignedToMe = isTaskAssignedToUser(task);

              return (
                <div
                  key={task.id}
                  id={`task-row-${task.id}`}
                  onClick={() => setActiveTaskId(task.id)}
                  className={`cv-auto px-4 py-4 rounded-xl border transition-all cursor-pointer flex flex-col lg:flex-row lg:items-center justify-between gap-3 shadow-2xs hover:shadow-sm ${
                    normStatus === 'completed'
                      ? 'bg-emerald-50/25 border-emerald-200/90 hover:border-emerald-300 border-l-4 border-l-emerald-500'
                      : normPriority === 'urgent'
                      ? 'bg-white border-rose-200 hover:border-rose-300 border-l-4 border-l-rose-500'
                      : normStatus === 'in_progress'
                      ? 'bg-white border-slate-200 hover:border-blue-300 border-l-4 border-l-blue-500'
                      : 'bg-white border-slate-200 hover:border-slate-300 border-l-4 border-l-amber-400'
                  }`}
                >
                  {/* Left: Number, Priority, Title & Metadata */}
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="px-2 py-0.5 text-[11px] font-black rounded-md bg-slate-900 text-white font-mono tabular-nums shrink-0">
                        #{taskOrderMap.get(task.id) || 1}
                      </span>
                      <span className={`inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-bold rounded-md border ${priorityStyle.bg} ${priorityStyle.text} ${priorityStyle.border} shrink-0`}>
                        {priorityStyle.label}
                      </span>
                      <span className={`inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold rounded-md border ${categoryStyle.bg} ${categoryStyle.color} shrink-0`}>
                        {categoryStyle.label}
                      </span>
                      <h3 className="text-sm font-bold text-slate-900 truncate">
                        {task.title}
                      </h3>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1 text-xs text-slate-600">
                      <span className="inline-flex items-center gap-1 font-medium text-slate-800">
                        <MapPin className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                        <span className="truncate max-w-[200px]">{task.area || 'Hotel'}</span>
                      </span>

                      {task.equipmentTag && (
                        <span className="px-1.5 py-0.5 bg-blue-50 text-blue-800 border border-blue-200 font-mono text-[10px] font-bold rounded">
                          {task.equipmentTag}
                        </span>
                      )}

                      <span className="inline-flex items-center gap-1 font-semibold text-slate-700">
                        <User className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                        <span className="truncate max-w-[260px]">
                          {getTaskAssigneeNames(task).length > 0
                            ? getTaskAssigneeNames(task).join(', ')
                            : (task.assignedToName || 'Todo el equipo')}
                        </span>
                        {getTaskAssigneeNames(task).length > 1 && (
                          <span className="px-1.5 py-0.2 bg-slate-200 text-slate-800 text-[10px] font-bold rounded shrink-0">
                            {getTaskAssigneeNames(task).length}
                          </span>
                        )}
                        {isAssignedToMe && (
                          <span className="px-1.5 py-0.2 bg-emerald-100 text-emerald-800 text-[10px] font-bold rounded">
                            Tú
                          </span>
                        )}
                      </span>

                      {(() => {
                        const dueBadge = getDueDateBadgeInfo(task);
                        if (!dueBadge) return null;
                        return (
                          <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs sm:text-sm font-extrabold tracking-tight tabular-nums ${dueBadge.badgeClass}`}>
                            <Calendar className={`w-4 h-4 shrink-0 ${dueBadge.iconClass}`} />
                            <span>{dueBadge.prefix} {dueBadge.text}</span>
                          </span>
                        );
                      })()}

                      {normStatus === 'completed' && (
                        <div className="w-full flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 text-[11px] tabular-nums">
                          <span className="inline-flex items-center gap-1 text-slate-600 font-medium">
                            <Calendar className="w-3 h-3 text-slate-400 shrink-0" />
                            <span>Creada: <strong className="text-slate-800">{formatTaskDateTimeReadable(task.createdAt) || 'Registrada'}</strong></span>
                          </span>
                          {!task.dueDate && (
                            <span className="inline-flex items-center gap-1 text-slate-500 font-medium">
                              <Clock className="w-3 h-3 text-slate-400 shrink-0" />
                              <span>Límite: <strong className="text-slate-700">Sin fecha límite</strong></span>
                            </span>
                          )}
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-50 text-emerald-900 border border-emerald-200 font-semibold">
                            <CheckCircle2 className="w-3 h-3 text-emerald-600 shrink-0" />
                            <span>
                              Completada: <strong>{formatTaskDateTimeReadable(task.completedAt || task.updatedAt) || 'Registrada'}</strong>
                              {task.completedBy ? ` • ${task.completedBy}` : ''}
                            </span>
                          </span>
                        </div>
                      )}

                      {checklistItems.length > 0 && (
                        <span className="inline-flex items-center gap-1 text-indigo-700 font-semibold tabular-nums">
                          <ListTodo className="w-3.5 h-3.5" />
                          <span>{completedCount}/{checklistItems.length}</span>
                        </span>
                      )}

                      {photosTotal > 0 && (
                        <span className="inline-flex items-center gap-1 text-slate-600 font-semibold tabular-nums">
                          <Camera className="w-3.5 h-3.5 text-slate-400" />
                          <span>{photosTotal}</span>
                        </span>
                      )}

                      {commentsCount > 0 && (
                        <span className="inline-flex items-center gap-1 text-blue-700 font-semibold tabular-nums">
                          <MessageSquare className="w-3.5 h-3.5" />
                          <span>{commentsCount}</span>
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Right: Status & Quick Actions */}
                  <div
                    className="flex items-center gap-1.5 flex-wrap shrink-0"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-bold rounded-lg border ${statusStyle.bg} ${statusStyle.text} ${statusStyle.border}`}>
                      <span className={`w-1.5 h-1.5 rounded-full ${statusStyle.dotColor}`} />
                      <span>{statusStyle.label}</span>
                    </span>

                    {normStatus === 'pending' && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleStartTask(task);
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-bold cursor-pointer whitespace-nowrap"
                        title="Iniciar tarea"
                      >
                        <Play className="w-3 h-3 fill-current" />
                        <span>Iniciar</span>
                      </button>
                    )}

                    {normStatus === 'in_progress' && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleOpenCompleteModal(task);
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold cursor-pointer whitespace-nowrap"
                        title="Cerrar tarea al 100%"
                      >
                        <Check className="w-3.5 h-3.5 stroke-[3]" />
                        <span>Cerrar</span>
                      </button>
                    )}

                    {(normStatus === 'pending' || normStatus === 'in_progress') && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleOpenPostponeModal(task);
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 rounded-lg text-xs font-bold cursor-pointer whitespace-nowrap"
                        title="Posponer fecha límite"
                      >
                        <CalendarClock className="w-3.5 h-3.5" />
                        <span>Posponer fecha</span>
                      </button>
                    )}

                    {(() => {
                      const revInfo = getTaskReviewBadgeInfo(task);
                      if (!revInfo) return null;
                      return (
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-1 text-[11px] font-bold rounded-lg border ${revInfo.badgeClass}`}
                          title={revInfo.label}
                        >
                          <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                          <span className="truncate max-w-[260px]">{revInfo.shortLabel}</span>
                        </span>
                      );
                    })()}

                    {normStatus === 'completed' && isAdmin && task.reviewStatus !== 'approved' && (
                      <>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleOpenReviewModal(task, 'approved');
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold cursor-pointer whitespace-nowrap"
                          title="Dar visto bueno y aprobar tarea"
                        >
                          <ThumbsUp className="w-3 h-3" />
                          <span>Visto bueno</span>
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleOpenReviewModal(task, 'rejected');
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 rounded-lg text-xs font-bold cursor-pointer whitespace-nowrap"
                          title="No se realizó / Devolver a En Progreso"
                        >
                          <Undo2 className="w-3 h-3" />
                          <span>Devolver</span>
                        </button>
                      </>
                    )}

                    {normStatus === 'completed' && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleReopenTask(task);
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-slate-200 hover:bg-slate-300 text-slate-800 rounded-lg text-xs font-bold cursor-pointer whitespace-nowrap"
                        title="Reabrir tarea"
                      >
                        <RotateCcw className="w-3 h-3" />
                        <span>Reabrir</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleDownloadTaskPdf(task);
                      }}
                      disabled={downloadingTaskId === task.id}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 rounded-lg text-xs font-bold cursor-pointer whitespace-nowrap disabled:opacity-50"
                      title="Descargar PDF"
                    >
                      {downloadingTaskId === task.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FileDown className="w-3.5 h-3.5" />}
                      <span>PDF</span>
                    </button>

                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setMigratingTask(task);
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 rounded-lg text-xs font-bold cursor-pointer whitespace-nowrap"
                      title="Pasar esta tarea al módulo de Proveedores externos"
                    >
                      <ArrowRightLeft className="w-3.5 h-3.5" />
                      <span>Pasar a Proveedores</span>
                    </button>

                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        openEditModal(task);
                      }}
                      className="p-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg border border-slate-200 cursor-pointer"
                      title="Editar tarea"
                    >
                      <Edit2 className="w-3.5 h-3.5" />
                    </button>

                    {isAdmin && canDeleteRecords && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setTaskToDelete(task);
                        }}
                        className="p-1.5 bg-white hover:bg-rose-50 text-slate-400 hover:text-rose-600 rounded-lg border border-slate-200 cursor-pointer"
                        title="Eliminar tarea"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5">
          {sortedTasks.map((task) => {
            const normStatus = normalizeStatus(task.status);
            const normPriority = normalizePriority(task.priority);
            const priorityStyle = getPriorityConfig(task.priority);
            const statusStyle = getStatusConfig(task.status);
            const categoryStyle = CATEGORY_CONFIG[task.category] || CATEGORY_CONFIG.mantenimiento;
            const CategoryIcon = categoryStyle.icon;

            const checklistItems = Array.isArray(task.checklist) ? task.checklist : [];
            const completedCount = checklistItems.filter(c => c && c.completed).length;
            const progressPercent = checklistItems.length > 0 ? Math.round((completedCount / checklistItems.length) * 100) : 0;
            const commentsCount = Array.isArray(task.comments) ? task.comments.length : 0;
            const taskPhotos = Array.isArray(task.photos) ? task.photos : [];
            const taskCompletionPhotos = Array.isArray(task.completionPhotos) ? task.completionPhotos : [];

            const isAssignedToMe = isTaskAssignedToUser(task);

            return (
              <div
                key={task.id}
                id={`task-card-${task.id}`}
                className={`cv-auto bg-white rounded-2xl border transition-all duration-200 flex flex-col justify-between hover:shadow-md overflow-hidden min-w-0 ${
                  normStatus === 'completed'
                    ? 'border-emerald-200 bg-emerald-50/10'
                    : normPriority === 'urgent'
                    ? 'border-rose-300 ring-1 ring-rose-200'
                    : 'border-slate-200 hover:border-slate-300'
                }`}
              >
                <div className="p-4 sm:p-5 space-y-3.5 sm:space-y-4 min-w-0">
                  {/* Card Top: Badges */}
                  <div className="flex items-center justify-between gap-2 flex-wrap min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {/* Enumeración de Tarea por orden de creación */}
                      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 text-xs font-black rounded-full bg-slate-900 text-white shadow-2xs border border-slate-700">
                        Tarea #{taskOrderMap.get(task.id) || 1}
                      </span>

                      {/* Priority Badge */}
                      <span className={`inline-flex items-center gap-1 px-2.5 py-0.5 text-xs font-semibold rounded-full border ${priorityStyle.bg} ${priorityStyle.text} ${priorityStyle.border}`}>
                        <span className={`w-1.5 h-1.5 rounded-full ${normPriority === 'urgent' ? 'bg-rose-500 animate-ping' : 'bg-current'}`} />
                        {priorityStyle.label}
                      </span>

                      {/* Category Badge */}
                      <span className={`inline-flex items-center gap-1 px-2.5 py-0.5 text-xs font-medium rounded-full border ${categoryStyle.bg} ${categoryStyle.color}`}>
                        <CategoryIcon className="w-3 h-3" />
                        {categoryStyle.label}
                      </span>

                      {/* Badge Procedimiento Cargado */}
                      {task.checklist && task.checklist.length > 0 && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-bold rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200" title="Esta tarea cuenta con procedimiento paso a paso cargado">
                          <ListTodo className="w-3 h-3 text-indigo-600" />
                          <span>Procedimiento ({completedCount}/{checklistItems.length})</span>
                        </span>
                      )}
                    </div>

                    {/* Status Badge & Botón PDF rápido */}
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDownloadTaskPdf(task);
                        }}
                        disabled={downloadingTaskId === task.id}
                        className="inline-flex items-center gap-1 px-2.5 py-0.5 text-xs font-bold rounded-full bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 transition-all cursor-pointer shadow-2xs hover:shadow-xs active:scale-95 disabled:opacity-50"
                        title="Descargar PDF de esta tarea con procedimiento y fotos"
                      >
                        {downloadingTaskId === task.id ? (
                          <Loader2 className="w-3 h-3 animate-spin text-rose-600" />
                        ) : (
                          <FileDown className="w-3 h-3 text-rose-600" />
                        )}
                        <span>Descargar PDF</span>
                      </button>

                      {/* Status Badge */}
                      <span className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 text-xs font-semibold rounded-full border ${statusStyle.bg} ${statusStyle.text} ${statusStyle.border}`}>
                        <span className={`w-1.5 h-1.5 rounded-full ${statusStyle.dotColor}`} />
                        {statusStyle.label}
                      </span>

                      {(() => {
                        const revInfo = getTaskReviewBadgeInfo(task);
                        if (!revInfo) return null;
                        return (
                          <span
                            className={`inline-flex items-center gap-1 px-2.5 py-0.5 text-[11px] font-bold rounded-full border select-none ${revInfo.badgeClass}`}
                            title={revInfo.label}
                          >
                            <ShieldCheck className="w-3 h-3 shrink-0" />
                            <span>{revInfo.shortLabel}</span>
                          </span>
                        );
                      })()}
                    </div>
                  </div>

                  {/* Title and Description (Click to open details & progress) */}
                  <div 
                    onClick={() => setActiveTaskId(task.id)}
                    className="cursor-pointer group/title min-w-0"
                    title="Toca para ver detalles y registrar avances"
                  >
                    <h3 className="text-base font-bold text-slate-900 leading-snug group-hover/title:text-blue-600 transition-colors flex items-baseline gap-1.5 min-w-0 break-words">
                      <span className="text-slate-400 font-mono font-bold text-sm shrink-0">#{taskOrderMap.get(task.id) || 1}</span>
                      <span className="min-w-0 break-words">{task.title}</span>
                    </h3>
                    {task.description && (
                      <p className="text-xs text-slate-600 mt-1.5 line-clamp-3 leading-relaxed whitespace-pre-line group-hover/title:text-slate-800 break-words">
                        {task.description}
                      </p>
                    )}
                  </div>

                  {/* Area, Equipment and Assigned Teammate Info */}
                  <div className="space-y-1.5 text-xs text-slate-600 bg-slate-50 p-3 rounded-xl border border-slate-100 min-w-0">
                    <div className="flex items-center justify-between gap-2 flex-wrap min-w-0">
                      <div className="flex items-center gap-1.5 font-medium text-slate-800 min-w-0">
                        <MapPin className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                        <span className="truncate">{task.area}</span>
                      </div>
                      {task.equipmentTag && (
                        <span className="px-2 py-0.5 bg-blue-100 text-blue-800 font-mono text-[11px] rounded font-semibold shrink-0">
                          {task.equipmentTag}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-slate-200/60 flex-wrap min-w-0">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <div className="w-5 h-5 rounded-full bg-emerald-600 text-white flex items-center justify-center text-[10px] font-bold shrink-0">
                          {getTaskAssigneeNames(task).length > 1
                            ? `+${getTaskAssigneeNames(task).length}`
                            : (getTaskAssigneeNames(task)[0]?.charAt(0).toUpperCase() || task.assignedToName?.charAt(0).toUpperCase() || 'E')}
                        </div>
                        <span className="font-semibold text-slate-800 truncate">
                          {getTaskAssigneeNames(task).length > 0
                            ? getTaskAssigneeNames(task).join(', ')
                            : (task.assignedToName || 'Todo el equipo')}
                        </span>
                        {isAssignedToMe && (
                          <span className="px-1.5 py-0.2 bg-emerald-100 text-emerald-800 text-[10px] font-bold rounded shrink-0">
                            Tú
                          </span>
                        )}
                      </div>
                    </div>

                    {(() => {
                      const dueBadge = getDueDateBadgeInfo(task);
                      const createdText = formatTaskDateTimeReadable(task.createdAt);
                      const completedText = normStatus === 'completed'
                        ? formatTaskDateTimeReadable(task.completedAt || task.updatedAt)
                        : null;
                      return (
                        <>
                          {dueBadge && (
                            <div className="pt-1.5 border-t border-slate-200/60">
                              <div className={`w-full inline-flex items-center justify-between gap-2 px-3 py-1.5 rounded-xl border text-xs sm:text-sm font-extrabold tracking-tight tabular-nums ${dueBadge.badgeClass}`}>
                                <span className="inline-flex items-center gap-1.5">
                                  <Calendar className={`w-4 h-4 shrink-0 ${dueBadge.iconClass}`} />
                                  <span>{dueBadge.prefix}</span>
                                </span>
                                <span>{dueBadge.text}</span>
                              </div>
                            </div>
                          )}

                          {normStatus === 'completed' && (
                            <div className="pt-1.5 border-t border-slate-200/60 space-y-1 text-[11px] tabular-nums">
                              <div className="flex items-center justify-between gap-2 text-slate-600">
                                <span className="font-semibold text-slate-500">Creada:</span>
                                <span className="font-bold text-slate-800">{createdText || 'Registrada'}</span>
                              </div>
                              {!dueBadge && (
                                <div className="flex items-center justify-between gap-2 text-slate-600">
                                  <span className="font-semibold text-slate-500">Fecha límite:</span>
                                  <span className="font-semibold text-slate-700">Sin fecha límite</span>
                                </div>
                              )}
                              <div className="flex items-center justify-between gap-2 px-2 py-1 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-900">
                                <span className="inline-flex items-center gap-1 font-bold text-emerald-700">
                                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                                  <span>Completada:</span>
                                </span>
                                <span className="font-extrabold text-right">
                                  {completedText || 'Registrada'}
                                </span>
                              </div>
                            </div>
                          )}
                        </>
                      );
                    })()}
                  </div>

                  {/* Interactive Checklist (Subtasks) */}
                  {checklistItems.length > 0 && (
                    <div className="space-y-2 pt-1">
                      <div className="flex items-center justify-between text-xs font-semibold text-slate-700">
                        <span className="flex items-center gap-1">
                          <ListTodo className="w-3.5 h-3.5 text-slate-500" />
                          <span>Pasos ({completedCount}/{checklistItems.length})</span>
                        </span>
                        <span className="text-emerald-700">{progressPercent}%</span>
                      </div>

                      {/* Progress bar */}
                      <div className="w-full bg-slate-100 h-1.5 rounded-full overflow-hidden">
                        <div 
                          className="bg-emerald-600 h-full rounded-full transition-all duration-300"
                          style={{ width: `${progressPercent}%` }}
                        />
                      </div>

                      {/* Checklist Items list */}
                      <div className="space-y-1.5 max-h-36 overflow-y-auto pr-1">
                        {checklistItems.map((item) => (
                          <label
                            key={item.id}
                            className={`flex items-start gap-2 p-1.5 rounded-lg text-xs cursor-pointer transition-colors ${
                              item.completed
                                ? 'bg-emerald-50/60 text-slate-500 line-through'
                                : 'bg-white hover:bg-slate-50 text-slate-800 border border-slate-100'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={item.completed}
                              onChange={() => toggleTaskChecklistItem(task.id, item.id)}
                              className="mt-0.5 rounded text-emerald-600 focus:ring-emerald-500 cursor-pointer w-3.5 h-3.5 shrink-0"
                            />
                            <span className="leading-tight select-none break-words">
                              {item.text}
                            </span>
                          </label>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Attached Photos Previews */}
                  {(taskPhotos.length > 0 || taskCompletionPhotos.length > 0) && (
                    <div className="flex items-center gap-2 overflow-x-auto py-1">
                      {taskPhotos.map((photo, pIdx) => (
                        <button
                          key={`photo-${pIdx}`}
                          type="button"
                          onClick={() => setPreviewImage(photo)}
                          className="relative w-12 h-12 rounded-lg overflow-hidden border border-slate-200 shrink-0 group/img focus:outline-none focus:ring-2 focus:ring-emerald-500"
                        >
                          <img 
                            src={withImageSizeVariant(photo, 'thumb')} 
                            alt="Foto adjunta" 
                            loading="lazy"
                            decoding="async"
                            className="w-full h-full object-cover group-hover/img:scale-105 transition-transform" 
                          />
                          <div className="absolute inset-0 bg-black/20 opacity-0 group-hover/img:opacity-100 transition-opacity flex items-center justify-center">
                            <Maximize2 className="w-3.5 h-3.5 text-white" />
                          </div>
                        </button>
                      ))}
                      {taskCompletionPhotos.map((photo, pIdx) => (
                        <button
                          key={`cphoto-${pIdx}`}
                          type="button"
                          onClick={() => setPreviewImage(photo)}
                          className="relative w-12 h-12 rounded-lg overflow-hidden border-2 border-emerald-400 shrink-0 group/img focus:outline-none focus:ring-2 focus:ring-emerald-500"
                        >
                          <img 
                            src={withImageSizeVariant(photo, 'thumb')} 
                            alt="Foto solución" 
                            loading="lazy"
                            decoding="async"
                            className="w-full h-full object-cover group-hover/img:scale-105 transition-transform" 
                          />
                          <span className="absolute bottom-0 right-0 bg-emerald-600 text-white text-[9px] px-1 rounded-tl font-bold">
                            Fin
                          </span>
                        </button>
                      ))}
                    </div>
                  )}

                  {/* Completion notes if solved */}
                  {normStatus === 'completed' && task.completionNotes && (
                    <div className="p-2.5 bg-emerald-50 rounded-xl border border-emerald-200 text-xs text-emerald-900">
                      <div className="font-semibold flex items-center gap-1 text-emerald-800 mb-0.5">
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                        <span>Solución registrada ({task.completedBy || 'Compañero'}):</span>
                      </div>
                      <p className="whitespace-pre-line text-emerald-800/90 leading-relaxed">
                        {task.completionNotes}
                      </p>
                    </div>
                  )}

                  {/* Visto Bueno / Review Banner */}
                  {(() => {
                    const revInfo = getTaskReviewBadgeInfo(task);
                    if (!revInfo) return null;
                    return (
                      <div className={`p-2.5 rounded-xl border text-xs ${revInfo.bannerClass}`}>
                        <div className="font-bold flex items-center gap-1.5">
                          <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                          <span>{revInfo.label}</span>
                        </div>
                        {revInfo.status === 'approved' && revInfo.comment && (
                          <p className="mt-1 text-[11px] opacity-90 whitespace-pre-line">
                            Observación: {revInfo.comment}
                          </p>
                        )}
                      </div>
                    );
                  })()}
                </div>

                {/* Card Footer: Action Buttons */}
                <div
                  className="p-3.5 sm:p-4 bg-slate-50/80 border-t border-slate-100 rounded-b-2xl flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5 flex-wrap min-w-0"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                    {/* Botón para abrir detalle de solo lectura y auditoría */}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setActiveTaskId(task.id);
                      }}
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-semibold transition-all cursor-pointer whitespace-nowrap shrink-0 ${
                        commentsCount > 0
                          ? 'bg-blue-100 text-blue-800 hover:bg-blue-200 border border-blue-200'
                          : 'bg-white hover:bg-slate-200 text-slate-700 border border-slate-200'
                      }`}
                      title="Abrir detalle y auditoría de la tarea"
                    >
                      <Eye className="w-3.5 h-3.5 shrink-0" />
                      <span>{commentsCount > 0 ? `Detalle (${commentsCount})` : 'Ver Detalle'}</span>
                    </button>

                    {/* Botón Descargar PDF para cada tarea individual */}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleDownloadTaskPdf(task);
                      }}
                      disabled={downloadingTaskId === task.id}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 rounded-xl text-xs font-bold transition-all shadow-2xs hover:shadow-xs active:scale-95 cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                      title="Descargar tarea completa en PDF con procedimiento y fotos"
                    >
                      {downloadingTaskId === task.id ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin text-rose-600 shrink-0" />
                          <span>PDF...</span>
                        </>
                      ) : (
                        <>
                          <FileDown className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                          <span>PDF</span>
                        </>
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setMigratingTask(task);
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 rounded-xl text-xs font-bold transition-all cursor-pointer whitespace-nowrap shrink-0"
                      title="Pasar esta tarea al módulo de Proveedores externos"
                    >
                      <ArrowRightLeft className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
                      <span>Pasar a Proveedores</span>
                    </button>

                    {/* Edit button */}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        openEditModal(task);
                      }}
                      className="p-1.5 bg-white hover:bg-slate-200 text-slate-700 rounded-xl border border-slate-200 transition-colors cursor-pointer shrink-0"
                      title="Editar detalles de la tarea"
                    >
                      <Edit2 className="w-3.5 h-3.5" />
                    </button>

                    {/* Delete button (Strict Admin only) */}
                    {isAdmin && canDeleteRecords && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setTaskToDelete(task);
                        }}
                        className="p-1.5 bg-white hover:bg-rose-50 text-slate-400 hover:text-rose-600 rounded-xl border border-slate-200 hover:border-rose-200 transition-colors cursor-pointer shrink-0"
                        title="Eliminar tarea"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>

                  {/* Main Action buttons based on strict status state machine */}
                  <div className="flex items-center gap-1.5 flex-wrap w-full sm:w-auto sm:justify-end min-w-0">
                    {normStatus === 'pending' && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleStartTask(task);
                        }}
                        className="inline-flex items-center justify-center gap-1 px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold shadow-sm transition-all active:scale-95 cursor-pointer whitespace-nowrap shrink-0"
                        title="Iniciar tarea"
                      >
                        <Play className="w-3 h-3 fill-current shrink-0" />
                        <span>Iniciar</span>
                      </button>
                    )}

                    {normStatus === 'in_progress' && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleOpenCompleteModal(task);
                        }}
                        className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold shadow-sm transition-all active:scale-95 cursor-pointer whitespace-nowrap shrink-0"
                        title="Terminar y cerrar tarea al 100%"
                      >
                        <Check className="w-3.5 h-3.5 stroke-[3] shrink-0" />
                        <span>Cerrar</span>
                      </button>
                    )}

                    {(normStatus === 'pending' || normStatus === 'in_progress') && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleOpenPostponeModal(task);
                        }}
                        className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 rounded-xl text-xs font-bold transition-all active:scale-95 cursor-pointer whitespace-nowrap shrink-0"
                        title="Posponer fecha límite"
                      >
                        <CalendarClock className="w-3.5 h-3.5 shrink-0" />
                        <span>Posponer fecha</span>
                      </button>
                    )}

                    {normStatus === 'completed' && (
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-800 bg-emerald-100/90 border border-emerald-300 px-2 py-1 rounded-xl whitespace-nowrap shrink-0">
                          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                          <span>100% OK</span>
                        </span>
                        {isAdmin && task.reviewStatus !== 'approved' && (
                          <>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleOpenReviewModal(task, 'approved');
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold transition-all cursor-pointer whitespace-nowrap shrink-0"
                              title="Dar visto bueno / Aprobar"
                            >
                              <ThumbsUp className="w-3 h-3 shrink-0" />
                              <span>Visto bueno</span>
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleOpenReviewModal(task, 'rejected');
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 rounded-xl text-xs font-bold transition-all cursor-pointer whitespace-nowrap shrink-0"
                              title="No se realizó / Devolver"
                            >
                              <Undo2 className="w-3 h-3 shrink-0" />
                              <span>Devolver</span>
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleReopenTask(task);
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-slate-200 hover:bg-slate-300 text-slate-800 rounded-xl text-xs font-bold transition-all cursor-pointer whitespace-nowrap shrink-0"
                          title="Reabrir tarea"
                        >
                          <RotateCcw className="w-3 h-3 shrink-0" />
                          <span>Reabrir</span>
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
      </>
      )}

      {/* ========================================================================= */}
      {/* MODAL: CREATE / EDIT TASK (Ultra Completo) */}
      {/* ========================================================================= */}
      {isModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl max-w-2xl w-full max-h-[92vh] flex flex-col overflow-hidden border border-slate-200">
            {/* Modal Header */}
            <div className="px-6 py-4 bg-slate-900 text-white flex items-center justify-between shrink-0">
              <div className="flex items-center space-x-3">
                <div className="p-2 bg-emerald-500/20 text-emerald-400 rounded-xl">
                  <CheckSquare className="w-6 h-6" />
                </div>
                <div>
                  <h2 className="text-lg font-bold">
                    {editingTask
                      ? 'Editar Tarea de Compañero'
                      : creationModalMode === 'proveedores'
                      ? 'Nuevo Trabajo con Proveedor Externo'
                      : 'Nueva Tarea para Compañero'}
                  </h2>
                  <p className="text-xs text-slate-400">
                    {creationModalMode === 'proveedores' && !editingTask
                      ? 'Registra la empresa, fechas, alcance y adjuntos del proveedor externo'
                      : 'Asigna instrucciones claras, pasos a seguir y fecha límite'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsModalOpen(false)}
                className="p-1.5 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Selector superior 50% / 50% en "Nueva tarea" */}
            {!editingTask && (
              <div className="grid grid-cols-2 border-b border-slate-200 bg-slate-100 shrink-0">
                <button
                  type="button"
                  onClick={() => setCreationModalMode('tareas')}
                  className={`py-3 px-4 text-xs sm:text-sm font-bold flex items-center justify-center gap-2 transition-colors cursor-pointer border-b-2 ${
                    creationModalMode === 'tareas'
                      ? 'bg-white text-slate-900 border-emerald-600'
                      : 'text-slate-600 hover:text-slate-900 border-transparent'
                  }`}
                >
                  <CheckSquare className="w-4 h-4 text-emerald-600" />
                  <span>Tareas</span>
                </button>
                <button
                  type="button"
                  onClick={() => setCreationModalMode('proveedores')}
                  className={`py-3 px-4 text-xs sm:text-sm font-bold flex items-center justify-center gap-2 transition-colors cursor-pointer border-b-2 ${
                    creationModalMode === 'proveedores'
                      ? 'bg-white text-slate-900 border-emerald-600'
                      : 'text-slate-600 hover:text-slate-900 border-transparent'
                  }`}
                >
                  <Building2 className="w-4 h-4 text-emerald-600" />
                  <span>Proveedores externos</span>
                </button>
              </div>
            )}

            {/* Modal Form Body */}
            {!editingTask && creationModalMode === 'proveedores' ? (
              <form onSubmit={handleSaveVendorOrder} className="p-6 overflow-y-auto space-y-4 flex-1 text-slate-900">
                {vendorError && (
                  <div className="p-3 bg-rose-50 border border-rose-200 text-rose-700 text-xs font-medium rounded-xl flex items-center gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>{vendorError}</span>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1.5">
                      Empresa / Proveedor <span className="text-rose-500">*</span>
                    </label>
                    <input
                      type="text"
                      value={vendorEmpresa}
                      onChange={(e) => { setVendorEmpresa(e.target.value); setVendorError(''); }}
                      placeholder="Ej: Schindler, York, Climatización S.A."
                      className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm font-medium focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:bg-white"
                      required
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1.5">
                      Técnico o Contacto
                    </label>
                    <input
                      type="text"
                      value={vendorTecnico}
                      onChange={(e) => setVendorTecnico(e.target.value)}
                      placeholder="Nombre y teléfono del técnico"
                      className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:bg-white"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1.5">
                    Trabajo a Realizar / Título <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="text"
                    value={vendorTitulo}
                    onChange={(e) => { setVendorTitulo(e.target.value); setVendorError(''); }}
                    placeholder="Ej: Mantenimiento preventivo anual de ascensor principal"
                    className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm font-medium focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:bg-white"
                    required
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1.5">
                      Área o Equipo
                    </label>
                    <input
                      type="text"
                      value={vendorAreaEquipo}
                      onChange={(e) => setVendorAreaEquipo(e.target.value)}
                      placeholder="Ej: Cuarto de Bombas, Torre Norte"
                      className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:bg-white"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1.5">
                      Estado Inicial
                    </label>
                    <select
                      value={vendorEstado}
                      onChange={(e) => setVendorEstado(e.target.value as VendorOrderStatus)}
                      className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:bg-white"
                    >
                      <option value="Programado">Programado</option>
                      <option value="En proceso">En proceso</option>
                      <option value="Finalizado">Finalizado</option>
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1.5">
                      Fecha de Inicio
                    </label>
                    <input
                      type="date"
                      value={vendorFechaInicio}
                      onChange={(e) => setVendorFechaInicio(e.target.value)}
                      className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm tabular-nums focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:bg-white"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1.5">
                      Fecha Fin / Entrega
                    </label>
                    <input
                      type="date"
                      value={vendorFechaFin}
                      onChange={(e) => setVendorFechaFin(e.target.value)}
                      className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm tabular-nums focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:bg-white"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1.5">
                    Descripción / Detalle del Servicio
                  </label>
                  <textarea
                    rows={3}
                    value={vendorDescripcion}
                    onChange={(e) => setVendorDescripcion(e.target.value)}
                    placeholder="Alcance del trabajo, observaciones, repuestos o acuerdos..."
                    className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:bg-white"
                  />
                </div>

                <div className="space-y-2 pt-1">
                  <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider">
                    Fotos y Archivos Adjuntos (PDF, Word, Excel, Imágenes)
                  </label>
                  <input
                    ref={vendorPhotosInputRef}
                    type="file"
                    accept="image/*"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      const picked = Array.from(e.target.files || []);
                      e.target.value = '';
                      if (picked.length > 0) setVendorFiles((prev) => [...prev, ...picked]);
                    }}
                  />
                  <input
                    ref={vendorFilesInputRef}
                    type="file"
                    accept="application/pdf,.pdf,.doc,.docx,.xls,.xlsx,.csv,.txt,image/*"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      const picked = Array.from(e.target.files || []);
                      e.target.value = '';
                      if (picked.length > 0) setVendorFiles((prev) => [...prev, ...picked]);
                    }}
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => vendorPhotosInputRef.current?.click()}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 text-xs font-bold cursor-pointer"
                    >
                      <Camera className="w-3.5 h-3.5" />
                      <span>+ Agregar Fotos</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => vendorFilesInputRef.current?.click()}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 border border-slate-200 text-xs font-bold cursor-pointer"
                    >
                      <Paperclip className="w-3.5 h-3.5" />
                      <span>+ Adjuntar Documentos</span>
                    </button>
                  </div>
                  {vendorFiles.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {vendorFiles.map((f, fIdx) => (
                        <span
                          key={`${f.name}-${fIdx}`}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 border border-slate-200 text-[11px] font-medium text-slate-800"
                        >
                          <span className="truncate max-w-[180px]">{f.name}</span>
                          <button
                            type="button"
                            onClick={() => setVendorFiles((prev) => prev.filter((_, idx) => idx !== fIdx))}
                            className="text-slate-400 hover:text-rose-600 cursor-pointer"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                <div className="pt-4 border-t border-slate-100 flex items-center justify-end gap-2.5">
                  <button
                    type="button"
                    onClick={() => setIsModalOpen(false)}
                    className="px-4 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 text-sm font-semibold rounded-xl transition-colors cursor-pointer"
                  >
                    Cancelar
                  </button>
                  <button
                    type="submit"
                    disabled={isSavingVendor}
                    className="inline-flex items-center gap-2 px-6 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-sm font-semibold rounded-xl shadow-md cursor-pointer"
                  >
                    {isSavingVendor && <Loader2 className="w-4 h-4 animate-spin" />}
                    <span>{isSavingVendor ? 'Guardando...' : 'Guardar Proveedor Externo'}</span>
                  </button>
                </div>
              </form>
            ) : (
            <form onSubmit={handleSaveTask} className="p-6 overflow-y-auto space-y-5 flex-1 text-slate-900">
              {formError && (
                <div className="p-3 bg-rose-50 border border-rose-200 text-rose-700 text-xs font-medium rounded-xl flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{formError}</span>
                </div>
              )}

              {/* Título de la tarea */}
              <div>
                <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1.5">
                  Título de la Tarea <span className="text-rose-500">*</span>
                </label>
                <input
                  type="text"
                  value={formTitle}
                  onChange={(e) => { setFormTitle(e.target.value); setFormError(''); }}
                  placeholder="Ej: Cambio de empaque y chequeo de presión en bombas..."
                  className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm font-medium focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:bg-white"
                  required
                />

                {/* Quick Title Suggestions */}
                <div className="mt-2 flex items-center gap-1.5 overflow-x-auto pb-1">
                  <span className="text-[10px] text-slate-400 font-semibold uppercase shrink-0">Sugerencias:</span>
                  {QUICK_SUGGESTIONS_TITLES.slice(0, 4).map((sugg, sIdx) => (
                    <button
                      key={sIdx}
                      type="button"
                      onClick={() => setFormTitle(sugg)}
                      className="px-2 py-0.5 bg-slate-100 hover:bg-slate-200 text-slate-600 rounded text-[11px] whitespace-nowrap transition-colors"
                    >
                      {sugg}
                    </button>
                  ))}
                </div>
              </div>

              {/* Asignación Multi-Técnico y Prioridad */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {/* Selector múltiple exclusivo desde Personal Técnico del Hotel */}
                <div ref={assigneeDropdownRef} className="relative">
                  <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">
                    Asignar a Técnicos del Hotel *
                  </label>
                  <button
                    type="button"
                    onClick={() => setIsAssigneeDropdownOpen((prev) => !prev)}
                    className={`w-full px-3 py-2 bg-slate-50 hover:bg-white border rounded-xl text-xs font-semibold text-slate-800 flex items-center justify-between transition-all duration-150 shadow-2xs text-left cursor-pointer ${
                      isAssigneeDropdownOpen
                        ? 'ring-2 ring-emerald-500 border-emerald-500 bg-white shadow-sm'
                        : 'border-slate-200 hover:border-slate-300'
                    }`}
                  >
                    <div className="flex items-center gap-2 truncate pr-1">
                      <Users className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                      <span className="truncate">
                        {formAssignedTechNames.length === 0
                          ? 'Todo el equipo (General)'
                          : formAssignedTechNames.length === 1
                          ? formAssignedTechNames[0]
                          : `${formAssignedTechNames.length} técnicos seleccionados`}
                      </span>
                    </div>
                    <ChevronDown
                      className={`w-3.5 h-3.5 text-slate-400 shrink-0 transition-transform duration-200 ${
                        isAssigneeDropdownOpen ? 'rotate-180 text-emerald-600' : ''
                      }`}
                    />
                  </button>

                  {formAssignedTechNames.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 mt-2">
                      {formAssignedTechNames.map((techName) => (
                        <span
                          key={techName}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-50 border border-emerald-200 text-emerald-800 text-[11px] font-semibold"
                        >
                          <User className="w-3 h-3 text-emerald-600 shrink-0" />
                          <span className="truncate max-w-[140px]">{techName}</span>
                          <button
                            type="button"
                            onClick={() => toggleFormTechnician(techName)}
                            className="text-emerald-600 hover:text-rose-600 ml-0.5 cursor-pointer"
                            title={`Quitar a ${techName}`}
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}

                  {isAssigneeDropdownOpen && (
                    <div className="absolute top-full left-0 right-0 mt-1.5 bg-white rounded-2xl border border-slate-200 shadow-xl overflow-hidden z-50 max-h-64 flex flex-col">
                      <div className="overflow-y-auto p-1.5 space-y-0.5">
                        <button
                          type="button"
                          onClick={() => {
                            setFormAssignedTechNames([]);
                            setIsAssigneeDropdownOpen(false);
                          }}
                          className={`w-full px-3 py-2 rounded-xl text-left text-xs font-semibold flex items-center justify-between transition-colors cursor-pointer ${
                            formAssignedTechNames.length === 0
                              ? 'bg-emerald-50 text-emerald-900 border border-emerald-200'
                              : 'text-slate-700 hover:bg-slate-100'
                          }`}
                        >
                          <div className="flex items-center gap-2">
                            <Users className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                            <div>
                              <span className="block font-bold">Todo el equipo (General)</span>
                              <span className="text-[10px] text-slate-400 font-normal">
                                Visible para todos los técnicos
                              </span>
                            </div>
                          </div>
                          {formAssignedTechNames.length === 0 && (
                            <Check className="w-4 h-4 text-emerald-600 shrink-0" />
                          )}
                        </button>

                        {configuredCompanions.length === 0 ? (
                          <div className="p-3 text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-xl mt-1">
                            No hay técnicos configurados. Agrégalos en Configuración &gt; Personal Técnico del Hotel.
                          </div>
                        ) : (
                          configuredCompanions.map((tech) => {
                            const isSelected = formAssignedTechNames.some(
                              (t) => t.toLowerCase() === tech.toLowerCase()
                            );
                            return (
                              <button
                                key={tech}
                                type="button"
                                onClick={() => toggleFormTechnician(tech)}
                                className={`w-full px-3 py-2 rounded-xl text-left text-xs font-medium flex items-center justify-between transition-colors cursor-pointer ${
                                  isSelected
                                    ? 'bg-emerald-50 font-bold text-emerald-900 border border-emerald-200/80'
                                    : 'text-slate-700 hover:bg-slate-100'
                                }`}
                              >
                                <div className="flex items-center gap-2.5 truncate mr-2">
                                  <span
                                    className={`w-4 h-4 rounded border flex items-center justify-center shrink-0 ${
                                      isSelected
                                        ? 'bg-emerald-600 border-emerald-600 text-white'
                                        : 'border-slate-300 bg-white'
                                    }`}
                                  >
                                    {isSelected && <Check className="w-3 h-3 stroke-[3]" />}
                                  </span>
                                  <div className="truncate">
                                    <span className="truncate block font-semibold">{tech}</span>
                                    <span className="text-[10px] text-slate-400 block font-normal truncate">
                                      Personal Técnico del Hotel
                                    </span>
                                  </div>
                                </div>
                              </button>
                            );
                          })
                        )}
                      </div>
                      <div className="px-3 py-2 bg-slate-50 border-t border-slate-100 flex items-center justify-between">
                        <span className="text-[10px] text-slate-500 font-medium">
                          Puedes seleccionar varios técnicos
                        </span>
                        <button
                          type="button"
                          onClick={() => setIsAssigneeDropdownOpen(false)}
                          className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-bold cursor-pointer"
                        >
                          Listo
                        </button>
                      </div>
                    </div>
                  )}

                  <p className="text-[10px] text-slate-500 mt-1 flex items-center gap-1">
                    <Sparkles className="w-3 h-3 text-emerald-600 shrink-0" />
                    <span>Lista exclusiva del Personal Técnico del Hotel; puedes asignar 1 o varios técnicos.</span>
                  </p>
                </div>

                {/* Prioridad */}
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">
                    Prioridad <span className="text-rose-500">*</span>
                  </label>
                  <div className="grid grid-cols-4 gap-1.5 pt-0.5">
                    {(['baja', 'media', 'alta', 'urgente'] as TaskPriority[]).map((p) => {
                      const pCfg = PRIORITY_CONFIG[p];
                      const isSelected = formPriority === p;
                      return (
                        <button
                          key={p}
                          type="button"
                          onClick={() => setFormPriority(p)}
                          className={`py-2 px-1.5 rounded-xl text-xs font-bold capitalize transition-all border ${
                            isSelected
                              ? `${pCfg.bg} ${pCfg.text} ${pCfg.border} ring-2 ring-emerald-500 shadow-sm`
                              : 'bg-slate-50 hover:bg-slate-100 text-slate-600 border-slate-200'
                          }`}
                        >
                          {p}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              {/* Categoría y Ubicación / Área */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {/* Categoría */}
                <div>
                  <BeautifulSelect
                    label="Categoría de Trabajo"
                    value={formCategory}
                    onChange={(val) => setFormCategory(val as TaskCategory)}
                    options={modalCategoryOptions}
                    placeholder="Seleccionar categoría..."
                  />
                </div>

                {/* Área / Ubicación */}
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">
                    Área o Ubicación <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="text"
                    value={formArea}
                    onChange={(e) => setFormArea(e.target.value)}
                    placeholder="Ej: Cuarto de Máquinas, Hab 302, Cocina..."
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:bg-white"
                    required
                  />

                  {/* Quick Areas */}
                  <div className="mt-1.5 flex items-center gap-1 overflow-x-auto pb-1">
                    {QUICK_AREAS.slice(0, 3).map((area, aIdx) => (
                      <button
                        key={aIdx}
                        type="button"
                        onClick={() => setFormArea(area)}
                        className="px-2 py-0.5 bg-slate-100 hover:bg-slate-200 text-slate-600 rounded text-[10px] whitespace-nowrap transition-colors"
                      >
                        {area}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Fecha y Hora Límite */}
              <div>
                <div className="space-y-2">
                  <div className="grid grid-cols-2 gap-2.5">
                    {/* Trigger Fecha Límite */}
                    <div>
                      <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1.5 flex items-center justify-between">
                        <span className="flex items-center gap-1.5">
                          <Calendar className="w-3.5 h-3.5 text-emerald-600" />
                          <span>Fecha Límite</span>
                        </span>
                        {formDueDate && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setFormDueDate('');
                            }}
                            className="text-[10px] text-slate-400 hover:text-rose-500 font-semibold cursor-pointer"
                          >
                            Quitar
                          </button>
                        )}
                      </label>

                      <button
                        type="button"
                        onClick={() => {
                          setDateTimePickerInitialTab('date');
                          setIsDateTimePickerOpen(true);
                        }}
                        className="w-full text-left px-3 py-2.5 bg-gradient-to-r from-slate-50 to-emerald-50/40 hover:from-white hover:to-emerald-50/70 border border-slate-200 hover:border-emerald-500 rounded-xl transition-all shadow-xs group cursor-pointer flex items-center justify-between"
                      >
                        <div className="flex items-center space-x-2.5 min-w-0">
                          <div className="p-1.5 rounded-lg bg-emerald-100 text-emerald-700 group-hover:bg-emerald-600 group-hover:text-white transition-colors">
                            <Calendar className="w-4 h-4" />
                          </div>
                          <div className="truncate">
                            <div className="text-xs font-bold text-slate-800 group-hover:text-emerald-950 truncate">
                              {formatDisplayDate(formDueDate) || 'Elegir fecha...'}
                            </div>
                            <div className="text-[10px] text-slate-500 font-medium">
                              {formDueDate ? '📅 Fecha programada' : 'Toca para programar'}
                            </div>
                          </div>
                        </div>
                        <Sparkles className="w-3.5 h-3.5 text-emerald-500 opacity-60 group-hover:opacity-100 shrink-0 ml-1" />
                      </button>
                    </div>

                    {/* Trigger Hora Límite */}
                    <div>
                      <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1.5 flex items-center justify-between">
                        <span className="flex items-center gap-1.5">
                          <Clock className="w-3.5 h-3.5 text-purple-600" />
                          <span>Hora</span>
                        </span>
                        {formDueTime && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setFormDueTime('');
                            }}
                            className="text-[10px] text-slate-400 hover:text-rose-500 font-semibold cursor-pointer"
                          >
                            Quitar
                          </button>
                        )}
                      </label>

                      <button
                        type="button"
                        onClick={() => {
                          setDateTimePickerInitialTab('time');
                          setIsDateTimePickerOpen(true);
                        }}
                        className="w-full text-left px-3 py-2.5 bg-gradient-to-r from-slate-50 to-purple-50/40 hover:from-white hover:to-purple-50/70 border border-slate-200 hover:border-purple-500 rounded-xl transition-all shadow-xs group cursor-pointer flex items-center justify-between"
                      >
                        <div className="flex items-center space-x-2.5 min-w-0">
                          <div className="p-1.5 rounded-lg bg-purple-100 text-purple-700 group-hover:bg-purple-600 group-hover:text-white transition-colors">
                            <Clock className="w-4 h-4" />
                          </div>
                          <div className="truncate">
                            <div className="text-xs font-bold text-slate-800 group-hover:text-purple-950 truncate">
                              {formatDisplayTime(formDueTime) || 'Opcional (Sin hora)'}
                            </div>
                            <div className="text-[10px] text-slate-500 font-medium">
                              {formDueTime ? '⏰ Hora fijada' : 'Toca para ajustar'}
                            </div>
                          </div>
                        </div>
                        <Sparkles className="w-3.5 h-3.5 text-purple-500 opacity-60 group-hover:opacity-100 shrink-0 ml-1" />
                      </button>
                    </div>
                  </div>

                  {/* Atajos Rápidos */}
                  <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 text-[11px] no-scrollbar">
                    <span className="text-slate-400 font-semibold text-[10px] uppercase shrink-0">Atajos:</span>
                    <button
                      type="button"
                      onClick={() => {
                        const now = new Date();
                        const y = now.getFullYear();
                        const m = String(now.getMonth() + 1).padStart(2, '0');
                        const d = String(now.getDate()).padStart(2, '0');
                        setFormDueDate(`${y}-${m}-${d}`);
                      }}
                      className="px-2 py-0.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 font-medium transition-colors shrink-0 cursor-pointer"
                    >
                      Hoy
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const now = new Date();
                        now.setDate(now.getDate() + 1);
                        const y = now.getFullYear();
                        const m = String(now.getMonth() + 1).padStart(2, '0');
                        const d = String(now.getDate()).padStart(2, '0');
                        setFormDueDate(`${y}-${m}-${d}`);
                      }}
                      className="px-2 py-0.5 rounded-lg bg-blue-50 hover:bg-blue-100 text-blue-800 border border-blue-200 font-medium transition-colors shrink-0 cursor-pointer"
                    >
                      Mañana
                    </button>
                    <button
                      type="button"
                      onClick={() => setFormDueTime('14:00')}
                      className="px-2 py-0.5 rounded-lg bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 font-medium transition-colors shrink-0 cursor-pointer"
                    >
                      Fin Mañana (14:00)
                    </button>
                    <button
                      type="button"
                      onClick={() => setFormDueTime('22:00')}
                      className="px-2 py-0.5 rounded-lg bg-purple-50 hover:bg-purple-100 text-purple-800 border border-purple-200 font-medium transition-colors shrink-0 cursor-pointer"
                    >
                      Fin Tarde (22:00)
                    </button>
                  </div>
                </div>
              </div>

              {/* Descripción detallada */}
              <div>
                <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1.5">
                  Descripción e Instrucciones para el Compañero
                </label>
                <textarea
                  rows={3}
                  value={formDescription}
                  onChange={(e) => setFormDescription(e.target.value)}
                  placeholder="Detalla qué se debe hacer, precauciones técnicas, repuestos requeridos o instrucciones especiales..."
                  className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:bg-white"
                />
              </div>

              {/* Lista de Verificación / Checklist (Subtareas) */}
              <div className="bg-slate-50 p-4 rounded-xl border border-slate-200 space-y-3">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
                    <ListTodo className="w-4 h-4 text-emerald-600" />
                    <span>Pasos a Seguir / Checklist ({formChecklist.length})</span>
                  </label>
                  <span className="text-[11px] text-slate-500">
                    Puntos de control para el compañero
                  </span>
                </div>

                {/* Input to add subtask */}
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={newChecklistInput}
                    onChange={(e) => setNewChecklistInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddChecklistItem();
                      }
                    }}
                    placeholder="Escribe un paso (ej: 1. Cerrar válvula de paso, 2. Probar presión)..."
                    className="flex-1 px-3.5 py-2 bg-white border border-slate-200 rounded-xl text-xs focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                  <button
                    type="button"
                    onClick={handleAddChecklistItem}
                    className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold rounded-xl shadow-sm transition-all"
                  >
                    + Agregar
                  </button>
                </div>

                {/* Checklist items */}
                {formChecklist.length > 0 && (
                  <div className="space-y-1.5 mt-2 max-h-40 overflow-y-auto">
                    {formChecklist.map((item, idx) => (
                      <div
                        key={item.id}
                        className="flex items-center justify-between gap-2 p-2 bg-white rounded-lg border border-slate-200 text-xs text-slate-800"
                      >
                        <span className="flex items-center gap-2">
                          <span className="w-5 h-5 rounded-full bg-slate-100 text-slate-600 font-bold flex items-center justify-center text-[10px]">
                            {idx + 1}
                          </span>
                          <span>{item.text}</span>
                        </span>
                        <button
                          type="button"
                          onClick={() => handleRemoveChecklistItem(item.id)}
                          className="text-slate-400 hover:text-rose-600 p-1"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Fotos Adjuntas de Soporte */}
              <div>
                <div className="flex items-center justify-between gap-2 flex-wrap mb-2">
                  <label className="text-xs font-bold text-slate-700 uppercase tracking-wider flex items-center gap-1.5">
                    <Camera className="w-4 h-4 text-slate-500" />
                    <span>Fotos / Evidencia Inicial ({formPhotos.length})</span>
                  </label>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => cameraInputRef.current?.click()}
                      className="inline-flex items-center gap-1 px-2.5 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold shadow-2xs transition-colors cursor-pointer"
                    >
                      <Camera className="w-3.5 h-3.5" />
                      <span>Cámara Directa</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="inline-flex items-center gap-1 px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-semibold transition-colors cursor-pointer"
                    >
                      <ImageIcon className="w-3.5 h-3.5" />
                      <span>Galería</span>
                    </button>
                  </div>
                </div>

                <input
                  type="file"
                  ref={cameraInputRef}
                  onChange={(e) => handleAddPhotos(e, false)}
                  accept="image/*"
                  capture="environment"
                  className="hidden"
                />
                <input
                  type="file"
                  ref={fileInputRef}
                  onChange={(e) => handleAddPhotos(e, false)}
                  accept="image/*"
                  multiple
                  className="hidden"
                />

                {formPhotos.length > 0 ? (
                  <div className="grid grid-cols-4 gap-2">
                    {formPhotos.map((photo, pIdx) => (
                      <div key={pIdx} className="relative group rounded-lg overflow-hidden border border-slate-200 h-20">
                        <img src={photo} alt={`Foto ${pIdx + 1}`} className="w-full h-full object-cover" />
                        <button
                          type="button"
                          onClick={() => setFormPhotos(prev => prev.filter((_, i) => i !== pIdx))}
                          className="absolute top-1 right-1 p-1 bg-rose-600 text-white rounded-full opacity-90 hover:opacity-100 transition-opacity"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div 
                    onClick={() => fileInputRef.current?.click()}
                    className="border-2 border-dashed border-slate-200 rounded-xl p-4 text-center cursor-pointer hover:bg-slate-50 transition-colors"
                  >
                    <ImageIcon className="w-6 h-6 text-slate-400 mx-auto mb-1" />
                    <span className="text-xs text-slate-500 font-medium">
                      Toca aquí para tomar o subir fotos de apoyo
                    </span>
                  </div>
                )}
              </div>

              {/* Opción de fotografía al cerrar (por defecto desactivada) */}
              <div className="p-3.5 rounded-xl border border-slate-200 bg-slate-50 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                    <Camera className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                    <span>Foto obligatoria al cerrar</span>
                  </div>
                  <p className="text-[11px] text-slate-500 mt-0.5">
                    {formRequirePhoto
                      ? 'Activado: exigirá al menos 1 foto de evidencia para poder cerrar la tarea.'
                      : 'Desactivado (predeterminado): la tarea se podrá cerrar con comentario sin foto obligatoria.'}
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={formRequirePhoto}
                  onClick={() => setFormRequirePhoto((prev) => !prev)}
                  className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-emerald-500 ${
                    formRequirePhoto ? 'bg-emerald-600' : 'bg-slate-300'
                  }`}
                >
                  <span
                    className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                      formRequirePhoto ? 'translate-x-5' : 'translate-x-0'
                    }`}
                  />
                </button>
              </div>

              {/* Form Buttons */}
              <div className="pt-4 border-t border-slate-100 flex items-center justify-end gap-2.5 flex-wrap shrink-0">
                <button
                  type="button"
                  onClick={() => setIsModalOpen(false)}
                  className="px-4 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 text-sm font-semibold rounded-xl transition-colors"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className="px-6 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold rounded-xl shadow-md hover:shadow-lg transition-all active:scale-95 cursor-pointer"
                >
                  {editingTask ? 'Guardar Cambios' : 'Crear y Asignar Tarea'}
                </button>
              </div>
            </form>
            )}
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL: COMPLETAR TAREA (Registrar notas finales y foto de resultado) */}
      {/* ========================================================================= */}
      {completingTask && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl max-w-lg w-full overflow-hidden border border-slate-200">
            <div className="px-6 py-4 bg-emerald-700 text-white flex items-center justify-between">
              <div className="flex items-center space-x-3">
                <div className="p-2 bg-emerald-800 rounded-xl">
                  <CheckCircle2 className="w-6 h-6" />
                </div>
                <div>
                  <h2 className="text-lg font-bold">Completar Tarea</h2>
                  <p className="text-xs text-emerald-100">Registra el trabajo realizado y la solución</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setCompletingTask(null)}
                className="p-1.5 text-emerald-200 hover:text-white rounded-lg hover:bg-emerald-800 transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-6 space-y-4 max-h-[82vh] overflow-y-auto">
              <div className="p-3 bg-slate-50 rounded-xl border border-slate-200 text-xs text-slate-700 space-y-1">
                <div className="font-bold text-slate-900">{completingTask.title}</div>
                <div>Área: {completingTask.area}</div>
              </div>

              {/* Requisitos para cerrar */}
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg font-bold border ${
                  completionPhotos.length > 0
                    ? 'bg-emerald-50 text-emerald-800 border-emerald-300'
                    : completingTask.requirePhoto
                      ? 'bg-amber-50 text-amber-900 border-amber-300'
                      : 'bg-slate-50 text-slate-600 border-slate-200'
                }`}>
                  {completionPhotos.length > 0 ? <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" /> : <Camera className="w-3.5 h-3.5 text-amber-600" />}
                  <span>
                    Foto de evidencia ({completionPhotos.length}){' '}
                    {completionPhotos.length > 0 ? '✓' : (completingTask.requirePhoto ? '• Obligatoria' : '• Opcional')}
                  </span>
                </span>
                <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg font-bold border ${
                  completionNotes.trim().length > 0
                    ? 'bg-emerald-50 text-emerald-800 border-emerald-300'
                    : 'bg-amber-50 text-amber-900 border-amber-300'
                }`}>
                  {completionNotes.trim().length > 0 ? <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" /> : <AlertCircle className="w-3.5 h-3.5 text-amber-600" />}
                  <span>Resumen del trabajo {completionNotes.trim().length > 0 ? '✓' : '• Obligatorio'}</span>
                </span>
              </div>

              {completionError && (
                <div className="p-3 bg-rose-50 border border-rose-300 text-rose-800 text-xs font-bold rounded-xl flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  <span>{completionError}</span>
                </div>
              )}

              <div>
                <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1.5">
                  Resumen del Trabajo Realizado <span className="text-rose-600">*</span>
                </label>
                <textarea
                  rows={3}
                  value={completionNotes}
                  onChange={(e) => {
                    setCompletionNotes(e.target.value);
                    if (completionError && e.target.value.trim()) setCompletionError('');
                  }}
                  placeholder="Obligatorio: explica qué se reparó, qué piezas se reemplazaron o cómo quedó funcionando..."
                  className={`w-full px-3.5 py-2.5 bg-slate-50 border rounded-xl text-sm focus:outline-none focus:ring-2 focus:bg-white ${
                    completionError && !completionNotes.trim()
                      ? 'border-rose-400 focus:ring-rose-500'
                      : 'border-slate-200 focus:ring-emerald-500'
                  }`}
                />
              </div>

              {/* Fotos de Evidencia Final */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <label className="text-xs font-bold text-slate-700 uppercase tracking-wider flex items-center gap-1.5">
                    <Camera className="w-4 h-4 text-slate-500" />
                    <span>
                      Fotos de Evidencia Final ({completionPhotos.length}){' '}
                      {completingTask.requirePhoto
                        ? <span className="text-rose-600">*</span>
                        : <span className="text-[11px] font-medium text-slate-400 normal-case">(Opcional)</span>}
                    </span>
                  </label>
                </div>

                {/* Botón Cámara Directa Instantánea + Galería */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => completionCameraInputRef.current?.click()}
                    className="w-full inline-flex items-center justify-center gap-2 px-3.5 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold rounded-xl shadow-sm transition-all active:scale-95 cursor-pointer"
                  >
                    <Camera className="w-4 h-4 shrink-0" />
                    <span>Cámara Directa (Tomar Foto)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => completionFileInputRef.current?.click()}
                    className="w-full inline-flex items-center justify-center gap-2 px-3.5 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-800 border border-slate-200 text-xs font-semibold rounded-xl transition-all active:scale-95 cursor-pointer"
                  >
                    <ImageIcon className="w-4 h-4 text-slate-600 shrink-0" />
                    <span>Adjuntar desde Galería</span>
                  </button>
                </div>

                <input
                  type="file"
                  ref={completionCameraInputRef}
                  onChange={(e) => handleAddPhotos(e, true)}
                  accept="image/*"
                  capture="environment"
                  className="hidden"
                />
                <input
                  type="file"
                  ref={completionFileInputRef}
                  onChange={(e) => handleAddPhotos(e, true)}
                  accept="image/*"
                  multiple
                  className="hidden"
                />

                {completionPhotos.length > 0 ? (
                  <div className="grid grid-cols-3 gap-2 pt-1">
                    {completionPhotos.map((photo, pIdx) => (
                      <div key={pIdx} className="relative group rounded-xl overflow-hidden border-2 border-emerald-400 h-22 shadow-2xs">
                        <img src={photo} alt={`Resultado ${pIdx + 1}`} className="w-full h-full object-cover" />
                        <button
                          type="button"
                          onClick={() => setCompletionPhotos(prev => prev.filter((_, i) => i !== pIdx))}
                          className="absolute top-1 right-1 p-1 bg-rose-600 text-white rounded-full opacity-95 hover:opacity-100 cursor-pointer"
                          title="Quitar foto"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div
                    onClick={() => completionCameraInputRef.current?.click()}
                    className={`border-2 border-dashed rounded-xl p-4 text-center cursor-pointer transition-colors ${
                      completionError && completingTask.requirePhoto && completionPhotos.length === 0
                        ? 'border-rose-400 bg-rose-50/70 hover:bg-rose-50'
                        : 'border-emerald-300 bg-emerald-50/40 hover:bg-emerald-50'
                    }`}
                  >
                    <Camera className={`w-6 h-6 mx-auto mb-1 ${completionError && completingTask.requirePhoto && completionPhotos.length === 0 ? 'text-rose-600' : 'text-emerald-600'}`} />
                    <span className="text-xs font-bold text-slate-700 block">
                      Toca aquí para abrir la cámara y capturar la evidencia
                    </span>
                    <span className="text-[11px] text-slate-500">
                      {completingTask.requirePhoto
                        ? 'Se requiere al menos 1 foto para poder cerrar esta tarea'
                        : 'Opcional: puedes adjuntar fotos o cerrar directamente con tu resumen'}
                    </span>
                  </div>
                )}
              </div>

              <div className="pt-4 border-t border-slate-100 flex items-center justify-end gap-2.5 flex-wrap">
                <button
                  type="button"
                  onClick={() => {
                    setCompletionError('');
                    setCompletingTask(null);
                  }}
                  className="px-4 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 text-sm font-semibold rounded-xl cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  onClick={handleConfirmComplete}
                  className={`px-6 py-2.5 text-white text-sm font-bold rounded-xl shadow-md transition-all cursor-pointer flex items-center gap-2 ${
                    completionNotes.trim().length > 0 && (!completingTask.requirePhoto || completionPhotos.length > 0)
                      ? 'bg-emerald-600 hover:bg-emerald-700 active:scale-95'
                      : 'bg-slate-400 hover:bg-slate-500'
                  }`}
                >
                  <CheckCircle2 className="w-4 h-4" />
                  <span>Confirmar Finalización</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL: POSPONER FECHA LÍMITE */}
      {/* ========================================================================= */}
      {postponingTask && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full overflow-hidden border border-slate-200">
            <div className="px-5 py-4 bg-amber-600 text-white flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="p-2 bg-amber-700 rounded-xl">
                  <CalendarClock className="w-5 h-5" />
                </div>
                <div>
                  <h2 className="text-base font-bold">Posponer Fecha Límite</h2>
                  <p className="text-[11px] text-amber-100 truncate max-w-[230px]">
                    {postponingTask.title}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setPostponingTask(null)}
                className="p-1.5 text-amber-100 hover:text-white rounded-lg hover:bg-amber-700 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleConfirmPostpone} className="p-5 space-y-4">
              {postponeError && (
                <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 text-xs font-bold rounded-xl flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{postponeError}</span>
                </div>
              )}

              <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-600 space-y-1">
                <div>
                  <span className="font-semibold text-slate-800">Fecha límite actual:</span>{' '}
                  {postponingTask.dueDate ? formatDisplayDate(postponingTask.dueDate) : 'Sin fecha'}
                  {postponingTask.dueTime ? ` • ${formatDisplayTime(postponingTask.dueTime)}` : ''}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1">
                    Nueva Fecha <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="date"
                    value={postponeDueDate}
                    onChange={(e) => {
                      setPostponeDueDate(e.target.value);
                      setPostponeError('');
                    }}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-amber-500"
                    required
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1">
                    Nueva Hora (Opcional)
                  </label>
                  <input
                    type="time"
                    value={postponeDueTime}
                    onChange={(e) => setPostponeDueTime(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-amber-500"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1">
                  Motivo de la Reprogramación
                </label>
                <textarea
                  rows={2}
                  value={postponeReason}
                  onChange={(e) => setPostponeReason(e.target.value)}
                  placeholder="Ej: En espera de repuesto, prioridad en habitación ocupada..."
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-amber-500"
                />
              </div>

              <div className="pt-2 border-t border-slate-100 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setPostponingTask(null)}
                  className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold rounded-xl cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={isSavingPostpone}
                  className="px-5 py-2 bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold rounded-xl shadow-sm flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                >
                  {isSavingPostpone ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CalendarClock className="w-3.5 h-3.5" />}
                  <span>Guardar Nueva Fecha</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL: DETALLE DE TAREA (ESTRICTAMENTE SOLO LECTURA + AUDITORÍA) */}
      {/* ========================================================================= */}
      {activeTask && (
        <div className="fixed inset-0 z-50 bg-slate-900/70 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4 overflow-y-auto animate-fade-in">
          <div className="bg-white rounded-3xl shadow-2xl max-w-2xl w-full max-h-[92vh] flex flex-col overflow-hidden border border-slate-200">
            {/* Header */}
            <div className="px-4 sm:px-5 py-3.5 sm:py-4 bg-slate-900 text-white flex items-center justify-between gap-2 flex-wrap shrink-0">
              <div className="flex items-center space-x-3 min-w-0 pr-2 flex-1">
                <div className="p-2.5 bg-blue-500/20 text-blue-400 rounded-2xl shrink-0">
                  <Eye className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                      Detalle de Tarea (Solo Lectura)
                    </span>
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-black bg-blue-600 text-white shadow-2xs">
                      Tarea #{taskOrderMap.get(activeTask.id) || 1}
                    </span>
                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${STATUS_CONFIG[activeTask.status]?.bg || 'bg-slate-100'} ${STATUS_CONFIG[activeTask.status]?.text || 'text-slate-700'} ${STATUS_CONFIG[activeTask.status]?.border || 'border-slate-300'}`}>
                      {STATUS_CONFIG[activeTask.status]?.label || activeTask.status}
                    </span>
                  </div>
                  <h2 className="text-base sm:text-lg font-bold truncate text-white">
                    #{taskOrderMap.get(activeTask.id) || 1} • {activeTask.title}
                  </h2>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0 flex-wrap">
                <button
                  type="button"
                  onClick={() => setMigratingTask(activeTask)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl text-xs font-bold shadow-md transition-all active:scale-95 cursor-pointer shrink-0"
                  title="Trasladar esta tarea con sus fotos y fechas al módulo de Proveedores externos"
                >
                  <ArrowRightLeft className="w-3.5 h-3.5 text-white" />
                  <span>Pasar a Proveedores</span>
                </button>

                <button
                  type="button"
                  onClick={() => handleDownloadTaskPdf(activeTask)}
                  disabled={downloadingTaskId === activeTask.id}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-rose-600 hover:bg-rose-500 text-white rounded-xl text-xs font-bold shadow-md transition-all active:scale-95 cursor-pointer disabled:opacity-50 shrink-0"
                  title="Descargar este procedimiento y tarea en formato PDF con fotos"
                >
                  {downloadingTaskId === activeTask.id ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-rose-200" />
                      <span>Generando PDF...</span>
                    </>
                  ) : (
                    <>
                      <FileDown className="w-3.5 h-3.5 text-white" />
                      <span>Descargar en PDF</span>
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => setActiveTaskId(null)}
                  className="p-2 text-slate-400 hover:text-white rounded-xl hover:bg-slate-800 transition-colors shrink-0 cursor-pointer"
                  aria-label="Cerrar detalle"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            {/* Scrollable Read-Only Content Body */}
            <div className="p-5 overflow-y-auto flex-1 space-y-4 bg-slate-50/50">
              {/* Task Overview Card (Strictly Read-Only Information) */}
              <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-2xs space-y-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                    Información Completa de la Tarea
                  </span>
                  <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-slate-100 text-slate-600">
                    Vista de Solo Lectura
                  </span>
                </div>

                {activeTask.description && (
                  <p className="text-xs sm:text-sm text-slate-800 whitespace-pre-line leading-relaxed bg-slate-50/70 p-3 rounded-xl border border-slate-100">
                    {activeTask.description}
                  </p>
                )}

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-2 border-t border-slate-100 text-xs">
                  <div className="p-2.5 bg-slate-50 rounded-xl border border-slate-100">
                    <span className="text-[10px] uppercase font-bold text-slate-400 block">Asignado a</span>
                    <span className="font-semibold text-slate-800 block mt-0.5 break-words">
                      {getTaskAssigneeNames(activeTask).length > 0
                        ? getTaskAssigneeNames(activeTask).join(', ')
                        : (activeTask.assignedToName || 'Todo el equipo')}
                    </span>
                  </div>
                  <div className="p-2.5 bg-slate-50 rounded-xl border border-slate-100">
                    <span className="text-[10px] uppercase font-bold text-slate-400 block">Ubicación</span>
                    <span className="font-semibold text-slate-800 truncate block mt-0.5">
                      {activeTask.area || 'Hotel'}
                    </span>
                  </div>
                  <div className="p-2.5 bg-slate-50 rounded-xl border border-slate-100">
                    <span className="text-[10px] uppercase font-bold text-slate-400 block">Prioridad</span>
                    <span className="font-semibold text-slate-800 capitalize block mt-0.5">
                      {PRIORITY_CONFIG[activeTask.priority]?.label || activeTask.priority}
                    </span>
                  </div>
                  {(() => {
                    const dueBadge = getDueDateBadgeInfo(activeTask);
                    if (!dueBadge) {
                      return (
                        <div className="p-2.5 bg-slate-50 rounded-xl border border-slate-100">
                          <span className="text-[10px] uppercase font-bold text-slate-400 block">Fecha Límite</span>
                          <span className="font-semibold text-slate-800 truncate block mt-0.5 tabular-nums">Sin fecha</span>
                        </div>
                      );
                    }
                    return (
                      <div className={`p-2.5 rounded-xl border col-span-2 sm:col-span-1 ${dueBadge.cardClass}`}>
                        <span className={`text-[10px] uppercase font-extrabold block ${dueBadge.cardLabelClass}`}>
                          {dueBadge.prefix}
                        </span>
                        <span className={`text-sm font-black block mt-0.5 tabular-nums leading-tight ${dueBadge.cardValueClass}`}>
                          {dueBadge.text}
                        </span>
                      </div>
                    );
                  })()}
                  {(activeTask.equipmentTag || activeTask.equipmentName) && (
                    <div className="p-2.5 bg-blue-50/70 rounded-xl border border-blue-200 col-span-2">
                      <span className="text-[10px] uppercase font-bold text-blue-600 block">Equipo Vinculado</span>
                      <span className="font-bold text-blue-950 truncate block mt-0.5">
                        {activeTask.equipmentTag ? `[${activeTask.equipmentTag}] ` : ''}{activeTask.equipmentName || ''}
                      </span>
                    </div>
                  )}
                  <div className="p-2.5 bg-slate-50 rounded-xl border border-slate-100">
                    <span className="text-[10px] uppercase font-bold text-slate-400 block">Categoría</span>
                    <span className="font-semibold text-slate-800 truncate block mt-0.5">
                      {CATEGORY_CONFIG[activeTask.category]?.label || activeTask.category}
                    </span>
                  </div>
                  <div className="p-2.5 bg-slate-50 rounded-xl border border-slate-100">
                    <span className="text-[10px] uppercase font-bold text-slate-400 block">Creada / Asignada</span>
                    <span className="font-semibold text-slate-800 block mt-0.5 tabular-nums leading-snug">
                      {formatTaskDateTimeReadable(activeTask.createdAt) || 'Registrada'}
                    </span>
                  </div>
                  {activeTask.startedAt && (
                    <div className="p-2.5 bg-blue-50/70 rounded-xl border border-blue-200">
                      <span className="text-[10px] uppercase font-bold text-blue-700 block">Iniciada</span>
                      <span className="font-semibold text-blue-950 block mt-0.5 tabular-nums leading-snug">
                        {formatTaskDateTimeReadable(activeTask.startedAt) || activeTask.startedAt}
                      </span>
                    </div>
                  )}
                  {activeTask.reopenedAt && (
                    <div className="p-2.5 bg-indigo-50 rounded-xl border border-indigo-200">
                      <span className="text-[10px] uppercase font-bold text-indigo-700 block">Última Reapertura</span>
                      <span className="font-semibold text-indigo-950 block mt-0.5 tabular-nums leading-snug">
                        {formatTaskDateTimeReadable(activeTask.reopenedAt) || activeTask.reopenedAt}
                        {activeTask.reopenedBy ? ` • ${activeTask.reopenedBy}` : ''}
                      </span>
                    </div>
                  )}
                  {activeTask.status === 'completada' && (
                    <div className="p-2.5 bg-emerald-50 rounded-xl border border-emerald-200 col-span-2 sm:col-span-2">
                      <span className="text-[10px] uppercase font-extrabold text-emerald-700 block">
                        Completada el
                      </span>
                      <span className="font-extrabold text-emerald-950 block mt-0.5 tabular-nums leading-snug">
                        {formatTaskDateTimeReadable(activeTask.completedAt || activeTask.updatedAt) || 'Registrada'}
                        {activeTask.completedBy ? ` • Por ${activeTask.completedBy}` : ''}
                      </span>
                    </div>
                  )}
                </div>

                {/* Initial Attached Photos */}
                {Array.isArray(activeTask.photos) && activeTask.photos.length > 0 && (
                  <div className="pt-2 border-t border-slate-100 space-y-1.5">
                    <span className="text-[11px] font-bold text-slate-600 flex items-center gap-1.5">
                      <Camera className="w-3.5 h-3.5 text-slate-500" />
                      <span>Fotografías Iniciales Adjuntas ({activeTask.photos.length})</span>
                    </span>
                    <div className="flex items-center gap-2 overflow-x-auto py-1">
                      {activeTask.photos.map((photo, pIdx) => (
                        <button
                          key={`init-photo-${pIdx}`}
                          type="button"
                          onClick={() => setPreviewImage(photo)}
                          className="relative w-16 h-16 rounded-xl overflow-hidden border border-slate-200 shrink-0 group focus:outline-none focus:ring-2 focus:ring-emerald-500 cursor-pointer"
                        >
                          <img
                            src={withImageSizeVariant(photo, 'thumb')}
                            alt={`Foto inicial ${pIdx + 1}`}
                            loading="lazy"
                            decoding="async"
                            className="w-full h-full object-cover group-hover:scale-105 transition-transform"
                          />
                          <div className="absolute inset-0 bg-black/20 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                            <Maximize2 className="w-3.5 h-3.5 text-white" />
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* Checklist (Strictly Read-Only Display without Checkboxes) */}
              {activeTask.checklist && activeTask.checklist.length > 0 && (
                <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-2xs space-y-2.5">
                  <div className="flex items-center justify-between text-xs font-bold text-slate-800">
                    <span className="flex items-center gap-1.5">
                      <ListTodo className="w-4 h-4 text-emerald-600" />
                      <span>Pasos del Procedimiento ({activeTask.checklist.filter(c => c.completed).length}/{activeTask.checklist.length})</span>
                    </span>
                    <span className="text-emerald-700">
                      {Math.round((activeTask.checklist.filter(c => c.completed).length / activeTask.checklist.length) * 100)}%
                    </span>
                  </div>

                  <div className="w-full bg-slate-100 h-2 rounded-full overflow-hidden">
                    <div 
                      className="bg-emerald-600 h-full rounded-full transition-all duration-300"
                      style={{ width: `${Math.round((activeTask.checklist.filter(c => c.completed).length / activeTask.checklist.length) * 100)}%` }}
                    />
                  </div>

                  <div className="space-y-1.5 pt-1">
                    {activeTask.checklist.map((item, idx) => (
                      <div 
                        key={item.id}
                        className={`flex items-start gap-2.5 p-2 rounded-xl text-xs border ${
                          item.completed 
                            ? 'bg-emerald-50/70 border-emerald-200 text-slate-600'
                            : 'bg-slate-50 border-slate-200 text-slate-800'
                        }`}
                      >
                        {item.completed ? (
                          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                        ) : (
                          <span className="w-4 h-4 rounded-full bg-slate-200 text-slate-700 font-bold text-[10px] flex items-center justify-center shrink-0 mt-0.5">
                            {idx + 1}
                          </span>
                        )}
                        <span className={`leading-snug ${item.completed ? 'line-through' : ''}`}>{item.text}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Read-Only Completion Summary when Completed */}
              {activeTask.status === 'completada' && (
                <div className="bg-emerald-50 border border-emerald-200 rounded-2xl p-4 space-y-3">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2 text-emerald-900 font-bold text-xs">
                      <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />
                      <span>Tarea Finalizada y Cerrada (100% OK)</span>
                    </div>
                    <p className="text-[11px] font-semibold text-emerald-800 pl-7 tabular-nums">
                      Completada el {formatTaskDateTimeReadable(activeTask.completedAt || activeTask.updatedAt) || 'Registrada'}
                      {activeTask.completedBy ? ` • Responsable: ${activeTask.completedBy}` : ''}
                    </p>
                  </div>
                  {activeTask.completionNotes && (
                    <p className="text-xs text-emerald-900/90 whitespace-pre-line bg-white/70 p-2.5 rounded-xl border border-emerald-100">
                      {activeTask.completionNotes}
                    </p>
                  )}
                  {activeTask.completionPhotos && activeTask.completionPhotos.length > 0 && (
                    <div className="flex items-center gap-2 overflow-x-auto py-1">
                      {activeTask.completionPhotos.map((photo, pIdx) => (
                        <button
                          key={pIdx}
                          type="button"
                          onClick={() => setPreviewImage(photo)}
                          className="relative w-16 h-16 rounded-xl overflow-hidden border-2 border-emerald-400 shrink-0 group focus:outline-none cursor-pointer"
                        >
                          <img
                            src={withImageSizeVariant(photo, 'thumb')}
                            alt={`Resultado ${pIdx + 1}`}
                            loading="lazy"
                            decoding="async"
                            className="w-full h-full object-cover group-hover:scale-105 transition-transform"
                          />
                          <span className="absolute bottom-0 right-0 bg-emerald-600 text-white text-[9px] px-1 rounded-tl font-bold">
                            Fin
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Visto Bueno Status & Actions in Detail Modal */}
              {(() => {
                const revInfo = getTaskReviewBadgeInfo(activeTask);
                if (!revInfo) return null;
                return (
                  <div className={`p-4 rounded-2xl border space-y-2.5 ${revInfo.bannerClass}`}>
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2 text-xs font-bold">
                        <ShieldCheck className="w-4 h-4 shrink-0" />
                        <span>{revInfo.label}</span>
                      </div>
                      {isAdmin && normalizeStatus(activeTask.status) === 'completed' && activeTask.reviewStatus !== 'approved' && (
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => handleOpenReviewModal(activeTask, 'approved')}
                            className="inline-flex items-center gap-1 px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold cursor-pointer"
                          >
                            <ThumbsUp className="w-3.5 h-3.5" />
                            <span>Visto bueno</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleOpenReviewModal(activeTask, 'rejected')}
                            className="inline-flex items-center gap-1 px-3 py-1.5 bg-rose-600 hover:bg-rose-700 text-white rounded-xl text-xs font-bold cursor-pointer"
                          >
                            <Undo2 className="w-3.5 h-3.5" />
                            <span>Devolver</span>
                          </button>
                        </div>
                      )}
                    </div>
                    {revInfo.status === 'approved' && revInfo.comment && (
                      <p className="text-xs whitespace-pre-line bg-white/70 p-2.5 rounded-xl border border-emerald-200/80">
                        Observación: {revInfo.comment}
                      </p>
                    )}
                  </div>
                );
              })()}

              {/* Read-Only Comments / Progress Notes */}
              <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-2xs space-y-3">
                <div className="flex items-center justify-between text-xs font-bold text-slate-800">
                  <span className="flex items-center gap-1.5">
                    <MessageSquare className="w-4 h-4 text-slate-400" />
                    <span>Notas y Registros ({activeTask.comments?.length || 0})</span>
                  </span>
                </div>

                {(!activeTask.comments || activeTask.comments.length === 0) ? (
                  <div className="text-center py-4 bg-slate-50 rounded-xl border border-dashed border-slate-200 text-xs text-slate-400">
                    Sin notas o comentarios adicionales registrados.
                  </div>
                ) : (
                  <div className="space-y-3 max-h-60 overflow-y-auto pr-1">
                    {[...(activeTask.comments || [])].reverse().map((comment) => (
                      <div key={comment.id} className="p-3 bg-slate-50 rounded-2xl border border-slate-200/90 space-y-2">
                        <div className="flex items-center justify-between text-xs">
                          <div className="flex items-center gap-2">
                            <div className="w-6 h-6 rounded-full bg-blue-600 text-white flex items-center justify-center text-[10px] font-bold shrink-0">
                              {comment.userName?.charAt(0).toUpperCase() || 'U'}
                            </div>
                            <span className="font-bold text-slate-900">{comment.userName}</span>
                            {comment.userRole && (
                              <span className="text-[10px] bg-white border border-slate-200 text-slate-600 px-1.5 py-0.5 rounded font-medium">
                                {comment.userRole}
                              </span>
                            )}
                          </div>
                          <span className="text-[10px] text-slate-400">
                            {formatCommentTimestamp(comment.timestamp)}
                          </span>
                        </div>

                        {comment.text && (
                          <p className="text-xs text-slate-700 whitespace-pre-line leading-relaxed pl-8">
                            {comment.text}
                          </p>
                        )}

                        {comment.photos && comment.photos.length > 0 && (
                          <div className="flex items-center gap-2 overflow-x-auto pl-8 pt-1">
                            {comment.photos.map((photo, pIdx) => (
                              <button
                                key={pIdx}
                                type="button"
                                onClick={() => setPreviewImage(photo)}
                                className="relative w-16 h-16 rounded-xl overflow-hidden border border-slate-200 shrink-0 group focus:outline-none focus:ring-2 focus:ring-blue-500 cursor-pointer"
                              >
                                <img
                                  src={withImageSizeVariant(photo, 'thumb')}
                                  alt={`Foto avance ${pIdx + 1}`}
                                  loading="lazy"
                                  decoding="async"
                                  className="w-full h-full object-cover group-hover:scale-105 transition-transform"
                                />
                                <div className="absolute inset-0 bg-black/20 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                                  <Maximize2 className="w-3.5 h-3.5 text-white" />
                                </div>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Chronological Audit Trail (PostgreSQL task_audit_logs) */}
              <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-2xs space-y-3">
                <div className="flex items-center justify-between text-xs font-bold text-slate-800">
                  <span className="flex items-center gap-1.5">
                    <History className="w-4 h-4 text-indigo-600" />
                    <span>Auditoría de Cambios ({activeTaskAuditLogs.length})</span>
                  </span>
                  {isLoadingAuditLogs && <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-600" />}
                </div>

                {activeTaskAuditLogs.length === 0 ? (
                  <div className="text-center py-4 bg-slate-50 rounded-xl border border-dashed border-slate-200 text-xs text-slate-400">
                    {isLoadingAuditLogs ? 'Cargando trazabilidad...' : 'No hay eventos de auditoría registrados aún.'}
                  </div>
                ) : (
                  <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
                    {activeTaskAuditLogs.map((log) => (
                      <div key={String(log.id)} className="p-2.5 bg-slate-50 rounded-xl border border-slate-200 text-xs flex items-start justify-between gap-3">
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="px-2 py-0.5 rounded bg-indigo-100 text-indigo-900 font-bold uppercase text-[10px]">
                              {log.action.replace('_', ' ')}
                            </span>
                            <span className="font-bold text-slate-800">{log.userName || 'Sistema'}</span>
                          </div>
                          {log.details?.previousDueDate && log.details?.newDueDate && (
                            <p className="text-[11px] text-slate-600">
                              Fecha límite: {log.details.previousDueDate} → <strong>{log.details.newDueDate}</strong>
                            </p>
                          )}
                          {log.details?.reason && (
                            <p className="text-[11px] text-slate-500 italic">
                              Motivo: {log.details.reason}
                            </p>
                          )}
                          {log.details?.completionNotes && (
                            <p className="text-[11px] text-emerald-800 line-clamp-2">
                              Cierre: {log.details.completionNotes}
                            </p>
                          )}
                          {log.details?.reviewComment && (
                            <p className="text-[11px] text-indigo-800 line-clamp-2">
                              Revisión: {log.details.reviewComment}
                            </p>
                          )}
                        </div>
                        <span className="text-[10px] text-slate-400 whitespace-nowrap shrink-0 tabular-nums">
                          {formatTaskDateTimeReadable(log.createdAt) || log.createdAt}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Modal Footer */}
            <div className="px-4 sm:px-5 py-3 bg-white border-t border-slate-200 flex items-center justify-between gap-2 flex-wrap shrink-0">
              <span className="text-xs text-slate-500 truncate">
                Creado por {activeTask.createdByName || 'Compañero'}
              </span>
              <button
                type="button"
                onClick={() => setActiveTaskId(null)}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold rounded-xl transition-colors cursor-pointer"
              >
                Cerrar Ventana
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL: VISTO BUENO / DEVOLUCIÓN POR JEFE O SUPERVISOR */}
      {/* ========================================================================= */}
      {reviewingTask && (
        <div className="fixed inset-0 z-[60] bg-slate-900/65 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full overflow-hidden border border-slate-200">
            <div className={`px-5 py-4 text-white flex items-center justify-between ${reviewDecision === 'approved' ? 'bg-emerald-700' : 'bg-rose-700'}`}>
              <div className="flex items-center gap-2.5">
                <div className={`p-2 rounded-xl ${reviewDecision === 'approved' ? 'bg-emerald-800' : 'bg-rose-800'}`}>
                  {reviewDecision === 'approved' ? <ThumbsUp className="w-5 h-5" /> : <Undo2 className="w-5 h-5" />}
                </div>
                <div>
                  <h2 className="text-base font-bold">
                    {reviewDecision === 'approved' ? 'Dar Visto Bueno / Aprobar' : 'Devolver Tarea (No se realizó)'}
                  </h2>
                  <p className="text-[11px] opacity-90 truncate max-w-[240px]">
                    {reviewingTask.title}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setReviewingTask(null)}
                className="p-1.5 rounded-lg hover:bg-black/15 transition-colors cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleConfirmReview} className="p-5 space-y-4 text-slate-900">
              {reviewError && (
                <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 text-xs font-bold rounded-xl flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{reviewError}</span>
                </div>
              )}

              <p className="text-xs text-slate-600">
                {reviewDecision === 'approved'
                  ? 'La tarea quedará marcada como revisada y aprobada definitivamente con tu nombre y fecha.'
                  : 'La tarea regresará a estado "En Progreso", se notificará al técnico asignado y quedará registrado en la auditoría.'}
              </p>

              <div>
                <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1.5">
                  {reviewDecision === 'approved' ? 'Observación (opcional)' : 'Motivo de devolución *'}
                </label>
                <textarea
                  rows={3}
                  value={reviewComment}
                  onChange={(e) => {
                    setReviewComment(e.target.value);
                    if (reviewError && e.target.value.trim()) setReviewError('');
                  }}
                  placeholder={
                    reviewDecision === 'approved'
                      ? 'Ej: Trabajo verificado en sitio, conforme.'
                      : 'Obligatorio: describe qué faltó o qué debe corregirse...'
                  }
                  className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:bg-white"
                  required={reviewDecision === 'rejected'}
                />
              </div>

              <div className="pt-2 border-t border-slate-100 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setReviewingTask(null)}
                  className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold rounded-xl cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={isSavingReview}
                  className={`px-5 py-2 text-white text-xs font-bold rounded-xl shadow-sm transition-all cursor-pointer inline-flex items-center gap-1.5 disabled:opacity-60 ${
                    reviewDecision === 'approved'
                      ? 'bg-emerald-600 hover:bg-emerald-700'
                      : 'bg-rose-600 hover:bg-rose-700'
                  }`}
                >
                  {isSavingReview ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : (reviewDecision === 'approved' ? <ThumbsUp className="w-3.5 h-3.5" /> : <Undo2 className="w-3.5 h-3.5" />)}
                  <span>{reviewDecision === 'approved' ? 'Confirmar Visto Bueno' : 'Devolver a En Progreso'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL: DOBLE CONFIRMACIÓN DE ELIMINACIÓN */}
      {/* ========================================================================= */}
      <DoubleConfirmDeleteModal
        isOpen={Boolean(taskToDelete)}
        onClose={() => setTaskToDelete(null)}
        onConfirm={async () => {
          if (taskToDelete) {
            await deleteTask(taskToDelete.id);
            setTaskToDelete(null);
          }
        }}
        title="¿Eliminar esta tarea permanentemente?"
        itemName={taskToDelete?.title}
        description="Esta acción eliminará la tarea definitivamente de PostgreSQL para todos los compañeros."
      />

      {/* ========================================================================= */}
      {/* MODAL: VISOR UNIVERSAL / FOTO AMPLIADA */}
      {/* ========================================================================= */}
      <UniversalFileViewerModal
        isOpen={Boolean(previewImage)}
        onClose={() => setPreviewImage(null)}
        file={
          previewImage
            ? {
                name: 'Evidencia de Tarea.jpg',
                url: previewImage,
                mimeType: 'image/jpeg'
              }
            : null
        }
      />

      {/* ========================================================================= */}
      {/* MODAL: PASAR TAREA INTERNA A PROVEEDORES EXTERNOS */}
      {/* ========================================================================= */}
      <PasarAProveedoresModal
        key={migratingTask?.id || 'none'}
        task={migratingTask}
        onClose={() => setMigratingTask(null)}
        onMigrated={(createdOrder) => {
          setVendorOrders((prev) => [
            createdOrder,
            ...prev.filter((o) => o.id !== createdOrder.id)
          ]);
          if (activeTaskId && migratingTask && activeTaskId === migratingTask.id) {
            setActiveTaskId(null);
          }
        }}
      />

      {/* ========================================================================= */}
      {/* MODAL: SELECTOR FUTURISTA DE FECHA Y HORA */}
      {/* ========================================================================= */}
      <FuturisticDateTimePickerModal
        isOpen={isDateTimePickerOpen}
        onClose={() => setIsDateTimePickerOpen(false)}
        dateValue={formDueDate}
        timeValue={formDueTime}
        initialTab={dateTimePickerInitialTab}
        onApply={(date, time) => {
          setFormDueDate(date);
          setFormDueTime(time);
        }}
      />
    </div>
  );
};
