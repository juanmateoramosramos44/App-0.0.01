import type { User } from '../types';

export type ModuleAccessLevel = 'none' | 'view' | 'edit';

export const PRINCIPAL_ADMIN_EMAIL = 'juanmateoramosramos44@gmail.com';
export const PRINCIPAL_ADMIN_ID = 'usr-1789230683226';

export const PRESENCE_ONLINE_THRESHOLD_MS = 90000; // 90s threshold

export function normalizeModuleId(moduleId: string): string {
  const clean = String(moduleId || '').trim().toLowerCase();
  if (clean === 'hojasvida') return 'hojas_vida';
  if (clean === 'ajustes' || clean === 'settings') return 'configuraciones';
  if (clean === 'averias' || clean === 'inconvenientes') return 'incidencias';
  return clean;
}

export function isPrincipalAdminUser(user?: Partial<User> | null): boolean {
  if (!user) return false;
  const email = String(user.email || '').trim().toLowerCase();
  const id = String(user.id || '').trim();
  return email === PRINCIPAL_ADMIN_EMAIL || id === PRINCIPAL_ADMIN_ID;
}

/**
 * Resolves the exact granular access level ('none' | 'view' | 'edit') for a given module.
 * Deliberately does NOT bypass explicit 'view' restrictions for role === 'admin'.
 * Only safeguards the principal admin from locking themselves out of editing 'usuarios'.
 */
export function getModuleAccessLevel(user: Partial<User> | null | undefined, moduleId: string): ModuleAccessLevel {
  if (!user) return 'none';
  const mod = normalizeModuleId(moduleId);

  // Safeguard: principal admin can never lock themselves out of managing users
  if (mod === 'usuarios' && isPrincipalAdminUser(user)) {
    return 'edit';
  }

  const map = user.modulePermissions || user.permissions?.modulePermissions;
  const hasExplicit = Boolean(map && typeof map === 'object' && (map[mod] === 'view' || map[mod] === 'edit'));

  // Explicit per-module visibility check
  const rawSections = Array.isArray(user.visibleSections)
    ? user.visibleSections.map((s) => normalizeModuleId(String(s)))
    : null;

  if (rawSections && !rawSections.includes(mod) && !isPrincipalAdminUser(user)) {
    return 'none';
  }

  // Respect explicit granular setting regardless of role (including admin!)
  if (hasExplicit) {
    return map![mod] === 'view' ? 'view' : 'edit';
  }

  // Backward-compatible default for legacy records without modulePermissions set yet
  if (mod === 'configuraciones') {
    if (user.permissions?.canEditSettings !== undefined) {
      return user.permissions.canEditSettings ? 'edit' : 'view';
    }
    return user.role === 'admin' ? 'edit' : 'view';
  }
  if (mod === 'usuarios') {
    if (user.permissions?.canManageUsers !== undefined) {
      return user.permissions.canManageUsers ? 'edit' : 'view';
    }
    return user.role === 'admin' ? 'edit' : 'view';
  }
  if (mod === 'horarios') {
    return user.role === 'admin' ? 'edit' : 'view';
  }
  if (mod === 'rondas') {
    if (user.permissions?.canStartRounds !== undefined) {
      return user.permissions.canStartRounds ? 'edit' : 'view';
    }
    return user.role === 'admin' || user.role === 'técnico' || user.role === 'supervisor' ? 'edit' : 'view';
  }

  return 'edit';
}

export function canEditModule(user: Partial<User> | null | undefined, moduleId: string): boolean {
  return getModuleAccessLevel(user, moduleId) === 'edit';
}

/**
 * Formats user presence strictly against UTC timestamp with America/Bogota display for >24h.
 */
export function formatPresenceStatus(
  isOnlineRaw: boolean | undefined | null,
  lastSeenAtRaw: string | null | undefined,
  nowMs: number = Date.now(),
  isCurrentUser: boolean = false
): { isOnline: boolean; label: string; timeText: string } {
  if (isCurrentUser) {
    return { isOnline: true, label: 'En línea (Tu sesión)', timeText: 'Activo ahora' };
  }

  if (!lastSeenAtRaw) {
    return { isOnline: false, label: 'Desconectado', timeText: 'Sin conexión registrada' };
  }

  const lastMs = new Date(lastSeenAtRaw).getTime();
  if (Number.isNaN(lastMs)) {
    return { isOnline: false, label: 'Desconectado', timeText: 'Sin conexión registrada' };
  }

  const diffMs = Math.max(0, nowMs - lastMs);
  if (isOnlineRaw === true && diffMs <= PRESENCE_ONLINE_THRESHOLD_MS) {
    return { isOnline: true, label: 'En línea', timeText: 'Activo ahora' };
  }

  const diffSecs = Math.floor(diffMs / 1000);
  if (diffSecs < 60) {
    return { isOnline: false, label: 'Desconectado', timeText: 'Hace unos segundos' };
  }

  const diffMins = Math.floor(diffSecs / 60);
  if (diffMins < 60) {
    return { isOnline: false, label: 'Desconectado', timeText: `Hace ${diffMins} min` };
  }

  if (diffMins < 1440) {
    const hours = Math.floor(diffMins / 60);
    const mins = diffMins % 60;
    return {
      isOnline: false,
      label: 'Desconectado',
      timeText: mins > 0 ? `Hace ${hours} h ${mins} min` : `Hace ${hours} h`
    };
  }

  try {
    const formatted = new Intl.DateTimeFormat('es-CO', {
      timeZone: 'America/Bogota',
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true
    }).format(new Date(lastMs));
    return { isOnline: false, label: 'Desconectado', timeText: formatted };
  } catch {
    return { isOnline: false, label: 'Desconectado', timeText: new Date(lastMs).toLocaleString('es-CO') };
  }
}
