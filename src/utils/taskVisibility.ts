import type { MaintenanceTask, User } from '../types';

/**
 * Normalizes a person name strictly for exact full-name comparison:
 * strips accents/diacritics, role slashes/parentheses, collapses whitespace, lowercases.
 * NEVER extracts or matches single tokens/first names (e.g. "Ferney Alonso" !== "Ferney Machado").
 */
export function normalizeExactFullName(value?: string | null): string {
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

export function isGeneralTeamAssignmentLabel(value?: string | null): boolean {
  const low = normalizeExactFullName(value);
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

export function isAdminUserRecord(user?: Partial<User> | null): boolean {
  if (!user) return false;
  const email = String(user.email || '').toLowerCase().trim();
  const roleNorm = normalizeExactFullName(user.role);
  const nameNorm = normalizeExactFullName(user.displayName || user.name);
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

export function isSupervisorUserRecord(user?: Partial<User> | null): boolean {
  if (!user) return false;
  const email = String(user.email || '').toLowerCase().trim();
  const roleNorm = normalizeExactFullName(user.role);
  const nameNorm = normalizeExactFullName(user.displayName || user.name);

  return Boolean(
    roleNorm === 'supervisor' ||
      roleNorm.includes('supervisor') ||
      email === 'alonso.supervisor@wake.com.co' ||
      email === 'alonso@wake.com.co' ||
      nameNorm.includes('supervisor') ||
      nameNorm === 'ferney alonso'
  );
}

export function isAdminOrSupervisorUserRecord(user?: Partial<User> | null): boolean {
  return isAdminUserRecord(user) || isSupervisorUserRecord(user);
}

export function extractTaskAssigneeNames(task: MaintenanceTask): string[] {
  if (!task) return [];
  const rawTask: any = task;
  const rawList = Array.isArray(task.assignedToNames)
    ? task.assignedToNames
    : Array.isArray(rawTask.assigned_to_names)
      ? rawTask.assigned_to_names
      : [];
  const cleanedList = rawList
    .map((n: any) => String(n || '').trim())
    .filter((n: string) => Boolean(n) && !isGeneralTeamAssignmentLabel(n));
  if (cleanedList.length > 0) return cleanedList;

  const scalar = String(
    task.assignedToName || rawTask.assigned_to_name || rawTask.assignedTo || rawTask.assigned_to || ''
  ).trim();
  if (!scalar || isGeneralTeamAssignmentLabel(scalar)) {
    return [];
  }
  if (scalar.includes(',')) {
    return scalar
      .split(',')
      .map((s) => s.trim())
      .filter((s) => Boolean(s) && !isGeneralTeamAssignmentLabel(s));
  }
  return [scalar];
}

export function extractTaskAssigneeIds(task: MaintenanceTask): string[] {
  if (!task) return [];
  const rawTask: any = task;
  const rawIdsArr = Array.isArray(task.assignedToIds)
    ? task.assignedToIds
    : Array.isArray(rawTask.assigned_to_ids)
      ? rawTask.assigned_to_ids
      : [];
  const scalarAssignedId = String(
    task.assignedToId || rawTask.assigned_to_id || ''
  ).trim();

  return Array.from(
    new Set(
      [
        ...rawIdsArr.map((id: any) => String(id || '').trim()),
        ...(scalarAssignedId ? [scalarAssignedId] : [])
      ].filter(Boolean)
    )
  );
}

/**
 * Strict user-level assignment matching:
 * 1. Exact user_id match in assignedToIds / assignedToId
 * 2. Exact email match
 * 3. Legacy name fallback ONLY requiring exact normalized full-name equality
 *    (ZERO substring/includes/token matching).
 */
export function isTaskAssignedSpecificallyToUser(
  task: MaintenanceTask,
  user?: Partial<User> | null
): boolean {
  if (!user || !task) return false;
  const rawTask: any = task;
  const allIds = extractTaskAssigneeIds(task);
  const assigneeNames = extractTaskAssigneeNames(task);
  const assignedNameRaw = String(
    task.assignedToName || rawTask.assigned_to_name || rawTask.assignedTo || rawTask.assigned_to || ''
  ).trim();
  const assignedEmail = String(rawTask.assignedToEmail || '').toLowerCase().trim();

  // 1. Strict user_id match
  if (user.id && allIds.includes(user.id)) return true;

  // 2. Strict email match
  const userEmail = String(user.email || '').toLowerCase().trim();
  if (
    userEmail &&
    (allIds.some((id) => id.toLowerCase() === userEmail) ||
      (assignedEmail && assignedEmail === userEmail))
  ) {
    return true;
  }

  // 3. Exact normalized full-name fallback (for legacy records without user_id or multi-name text)
  const myFullName = normalizeExactFullName(user.displayName || user.name);
  if (myFullName) {
    const candidateNames =
      assigneeNames.length > 0
        ? assigneeNames
        : assignedNameRaw && !isGeneralTeamAssignmentLabel(assignedNameRaw)
          ? [assignedNameRaw]
          : [];
    for (const cand of candidateNames) {
      const candNorm = normalizeExactFullName(cand);
      if (candNorm && candNorm === myFullName) {
        return true;
      }
    }
  }

  return false;
}

export function isTaskCreatedByExactUser(
  task: MaintenanceTask,
  user?: Partial<User> | null
): boolean {
  if (!user || !task) return false;
  const rawTask: any = task;
  const createdById = String(task.createdById || rawTask.created_by_id || '').trim();
  if (createdById && user.id && createdById === user.id) return true;
  if (!createdById) {
    const myFullName = normalizeExactFullName(user.displayName || user.name);
    const creatorFullName = normalizeExactFullName(task.createdByName || rawTask.created_by_name);
    if (myFullName && creatorFullName && myFullName === creatorFullName) {
      return true;
    }
  }
  return false;
}

export function isTaskVisibleToUser(
  task: MaintenanceTask,
  user?: Partial<User> | null
): boolean {
  if (!task) return false;
  if (!user) return false;
  if (isAdminOrSupervisorUserRecord(user)) return true;

  if (isTaskAssignedSpecificallyToUser(task, user)) return true;
  if (isTaskCreatedByExactUser(task, user)) return true;

  // Explicit general/team-wide tasks (no specific user_id and no specific person name)
  const allIds = extractTaskAssigneeIds(task);
  const assigneeNames = extractTaskAssigneeNames(task);
  const rawTask: any = task;
  const assignedNameRaw = String(
    task.assignedToName || rawTask.assigned_to_name || rawTask.assignedTo || rawTask.assigned_to || ''
  ).trim();
  if (allIds.length === 0 && assigneeNames.length === 0 && isGeneralTeamAssignmentLabel(assignedNameRaw)) {
    return true;
  }

  return false;
}
