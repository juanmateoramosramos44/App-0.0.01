import { RoundCheckpoint, RoundMeasurementField, DailyRound } from '../types';

export type ButtonActionType = 'default' | 'turn_off' | 'turn_on' | 'failure';

/**
 * Returns the natural default action type for a button label if not explicitly configured.
 */
export function getNaturalButtonAction(btnText: any): ButtonActionType {
  const lower = String(btnText ?? '').toLowerCase().trim();
  if (
    lower.includes('apagado') || 
    lower.includes('apagar') || 
    lower === 'off' || 
    lower.includes('detenido') || 
    lower.includes('parado') ||
    lower.includes('desactivado') ||
    lower.includes('inactivo')
  ) {
    return 'turn_off';
  }
  if (
    lower.includes('encendido') || 
    lower.includes('encender') || 
    lower === 'on' || 
    lower.includes('marcha') || 
    lower.includes('operando') ||
    lower.includes('activo')
  ) {
    return 'turn_on';
  }
  if (
    lower.includes('falla') || 
    (lower.includes('alarma') && !lower.includes('sin alarma') && !lower.includes('no alarma')) || 
    lower.includes('crítico') || 
    lower.includes('critico') || 
    lower.includes('no ok') ||
    lower.includes('disparado') ||
    lower.includes('trip')
  ) {
    return 'failure';
  }
  return 'default';
}

export function findTemplateCheckpoint(
  chk?: Partial<RoundCheckpoint> | null,
  roundTemplate?: RoundCheckpoint[]
): RoundCheckpoint | undefined {
  if (!chk || !Array.isArray(roundTemplate) || roundTemplate.length === 0) return undefined;
  // Pass 1: exact ID match (prevents colliding on duplicate titles/areas)
  if (chk.id) {
    const byId = roundTemplate.find(t => t && t.id === chk.id);
    if (byId) return byId;
  }
  const chkTitle = String(chk.title || '').trim();
  const chkArea = String(chk.area || '').trim();
  if (!chkTitle) return undefined;
  // Pass 2: exact title + area
  if (chkArea) {
    const byTitleArea = roundTemplate.find(t => t && String(t.title || '').trim() === chkTitle && String(t.area || '').trim() === chkArea);
    if (byTitleArea) return byTitleArea;
  }
  // Pass 3: title fallback
  return roundTemplate.find(t => t && String(t.title || '').trim() === chkTitle);
}

/**
 * Resolves the effective action type for a checkpoint button:
 * 1. Checks the checkpoint's own buttonActions (if configured)
 * 2. Fallbacks to the roundTemplate's buttonActions for this checkpoint
 * 3. Fallbacks to the natural action based on button text
 */
export function getCheckpointButtonAction(
  chk?: Partial<RoundCheckpoint> | null,
  btnName?: any,
  roundTemplate?: RoundCheckpoint[]
): ButtonActionType {
  if (btnName === undefined || btnName === null || btnName === '') return 'default';
  const strBtnName = String(btnName);

  // 1. Direct checkpoint buttonActions
  if (chk?.buttonActions && chk.buttonActions[strBtnName]?.actionType) {
    return chk.buttonActions[strBtnName].actionType as ButtonActionType;
  }

  // 2. Lookup in roundTemplate if available
  const tpl = findTemplateCheckpoint(chk, roundTemplate);
  if (tpl?.buttonActions && tpl.buttonActions[strBtnName]?.actionType) {
    return tpl.buttonActions[strBtnName].actionType as ButtonActionType;
  }

  // 3. Fallback to natural button action
  return getNaturalButtonAction(strBtnName);
}

/**
 * Resolves the effective action type for an individual measurement field button:
 * 1. Checks the field's own buttonActions (if configured)
 * 2. Fallbacks to the roundTemplate's field buttonActions if available
 * 3. Fallbacks to natural button action based on button text
 */
export function getFieldButtonAction(
  field?: Partial<RoundMeasurementField> | null,
  btnName?: any,
  chk?: Partial<RoundCheckpoint> | null,
  roundTemplate?: RoundCheckpoint[],
  fieldIndex?: number
): ButtonActionType {
  if (btnName === undefined || btnName === null || btnName === '') return 'default';
  const strBtnName = String(btnName);

  // 1. Direct field buttonActions
  if (field?.buttonActions && field.buttonActions[strBtnName]?.actionType) {
    return field.buttonActions[strBtnName].actionType as ButtonActionType;
  }

  // 2. Lookup in roundTemplate if available
  const tpl = findTemplateCheckpoint(chk, roundTemplate);
  if (tpl?.measurementFields && fieldIndex !== undefined && tpl.measurementFields[fieldIndex]) {
    const tplField = tpl.measurementFields[fieldIndex];
    if (tplField?.buttonActions && tplField.buttonActions[strBtnName]?.actionType) {
      return tplField.buttonActions[strBtnName].actionType as ButtonActionType;
    }
  }

  // 3. Fallback to natural button action
  return getNaturalButtonAction(strBtnName);
}

/**
 * Checks whether a checkpoint has an active alarm condition (via configured failure action,
 * alarm status, or out-of-safe-range measurement values).
 */
export function isCheckpointAlarmActive(
  chk?: Partial<RoundCheckpoint> | null,
  roundTemplate?: RoundCheckpoint[]
): { isAlarm: boolean; reason?: string } {
  if (!chk) return { isAlarm: false };

  const currentButtonAction = chk.statusValue 
    ? getCheckpointButtonAction(chk, chk.statusValue, roundTemplate) 
    : 'default';
  const valButtonAction = typeof chk.currentValue === 'string' && chk.currentValue
    ? getCheckpointButtonAction(chk, chk.currentValue, roundTemplate)
    : 'default';

  const isOff = currentButtonAction === 'turn_off';
  if (isOff) return { isAlarm: false };

  if (currentButtonAction === 'failure') {
    return { isAlarm: true, reason: `Botón de alarma activado: "${chk.statusValue}"` };
  }
  if (valButtonAction === 'failure') {
    return { isAlarm: true, reason: `Estado de alarma activado: "${chk.currentValue}"` };
  }

  // Check numeric bounds on main checkpoint
  const parsedCurrentVal = typeof chk.currentValue === 'number' 
    ? chk.currentValue 
    : parseFloat(String(chk.currentValue || '').replace(',', '.'));
  if (chk.type === 'numeric' && !isNaN(parsedCurrentVal) && (chk.currentValue !== '' && chk.currentValue !== undefined)) {
    if (chk.minValue !== undefined && parsedCurrentVal < chk.minValue) {
      return { isAlarm: true, reason: `Valor ${parsedCurrentVal} ${chk.unit || ''} inferior al mínimo (${chk.minValue})` };
    }
    if (chk.maxValue !== undefined && parsedCurrentVal > chk.maxValue) {
      return { isAlarm: true, reason: `Valor ${parsedCurrentVal} ${chk.unit || ''} superior al máximo (${chk.maxValue})` };
    }
  }

  // Check measurement fields
  if (chk.measurementFields && chk.measurementFields.length > 0) {
    for (let fIdx = 0; fIdx < chk.measurementFields.length; fIdx++) {
      const f = chk.measurementFields[fIdx];
      const fieldAction = f.statusValue 
        ? getFieldButtonAction(f, f.statusValue, chk, roundTemplate, fIdx) 
        : 'default';
      const isFieldOff = fieldAction === 'turn_off';
      if (!isFieldOff) {
        if (fieldAction === 'failure') {
          return { isAlarm: true, reason: `Campo "${f.name || fIdx + 1}" con botón de alarma activado: "${f.statusValue}"` };
        }
        const pVal = typeof f.value === 'number' ? f.value : parseFloat(String(f.value || '').replace(',', '.'));
        if (!isNaN(pVal) && (f.value !== '' && f.value !== undefined)) {
          if (f.minValue !== undefined && pVal < f.minValue) {
            return { isAlarm: true, reason: `Campo "${f.name || fIdx + 1}" valor ${pVal} ${f.unit || ''} inferior al mínimo (${f.minValue})` };
          }
          if (f.maxValue !== undefined && pVal > f.maxValue) {
            return { isAlarm: true, reason: `Campo "${f.name || fIdx + 1}" valor ${pVal} ${f.unit || ''} superior al máximo (${f.maxValue})` };
          }
        }
      }
    }
  }

  return { isAlarm: false };
}

/**
 * Validates whether a photo URL is an actual captured/uploaded image (not a placeholder).
 */
export function isValidPhotoUrl(url: any): url is string {
  return (
    typeof url === 'string' &&
    url.trim().length >= 12 &&
    !url.includes('cached_in_db') &&
    (url.startsWith('data:image/') ||
      url.startsWith('blob:') ||
      url.startsWith('idb-photo://') ||
      url.startsWith('/api/files/') ||
      url.startsWith('/api/archivos/') ||
      url.startsWith('http://') ||
      url.startsWith('https://'))
  );
}

/**
 * Returns all valid deduplicated photos belonging to a checkpoint (checkpoint photos + sub-field photos).
 */
export function getCheckpointAllPhotos(chk?: Partial<RoundCheckpoint> | null): string[] {
  if (!chk) return [];
  const photos: string[] = [];
  const seen = new Set<string>();

  const pushPhoto = (u: any) => {
    if (!isValidPhotoUrl(u)) return;
    const trimmed = u.trim();
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      photos.push(trimmed);
    }
  };

  if (Array.isArray(chk.photos)) {
    chk.photos.forEach(pushPhoto);
  }
  pushPhoto(chk.photoUrl);

  if (Array.isArray(chk.measurementFields)) {
    chk.measurementFields.forEach((f) => {
      if (Array.isArray(f?.photos)) f.photos.forEach(pushPhoto);
      pushPhoto(f?.photoUrl);
    });
  }

  return photos;
}

/**
 * Checks whether a checkpoint has the existing "Foto Obligatoria" setting active.
 */
export function isCheckpointPhotoRequired(
  chk?: Partial<RoundCheckpoint> | null,
  roundTemplate?: RoundCheckpoint[],
  tplMatch?: RoundCheckpoint | null
): boolean {
  if (!chk && !tplMatch) return false;
  const tpl =
    tplMatch !== undefined
      ? tplMatch
      : findTemplateCheckpoint(chk, roundTemplate);
  if (typeof chk?.photoRequired === 'boolean') {
    return chk.photoRequired;
  }
  return Boolean(tpl?.photoRequired);
}

/**
 * Checks if a checkpoint has at least one valid captured/uploaded photo
 * (either server-synced or persisted locally in IndexedDB).
 */
export function hasCheckpointRequiredPhoto(chk?: Partial<RoundCheckpoint> | null): boolean {
  if (getCheckpointAllPhotos(chk).length > 0) return true;
  if (chk?.photoClientIds && Object.keys(chk.photoClientIds).length > 0) return true;
  if (
    Array.isArray(chk?.measurementFields) &&
    chk.measurementFields.some((f) => f?.photoClientIds && Object.keys(f.photoClientIds).length > 0)
  ) {
    return true;
  }
  return false;
}

/**
 * Returns true if the checkpoint requires a photo and does not have one yet.
 */
export function isCheckpointMissingPhoto(
  chk?: Partial<RoundCheckpoint> | null,
  roundTemplate?: RoundCheckpoint[]
): boolean {
  if (!chk) return false;
  if (!isCheckpointPhotoRequired(chk, roundTemplate)) return false;
  return !hasCheckpointRequiredPhoto(chk);
}

/**
 * Evaluates only the numeric/button/status fields of a checkpoint (excluding photo requirement).
 */
function hasCheckpointMeasurementsFilled(
  chk: Partial<RoundCheckpoint>,
  tpl?: RoundCheckpoint,
  roundTemplate?: RoundCheckpoint[]
): boolean {
  const directVal = chk.currentValue !== undefined && chk.currentValue !== null && String(chk.currentValue).trim() !== '';
  const statusVal = chk.statusValue !== undefined && chk.statusValue !== null && String(chk.statusValue).trim() !== '';

  const chkAction = chk.statusValue
    ? getCheckpointButtonAction(chk, chk.statusValue, roundTemplate)
    : 'default';
  const isGlobalOff = chkAction === 'turn_off' || chk.ampState === 'Apagado' || chk.statusValue === 'Apagado';
  if (isGlobalOff) return true;

  // 1. If checkpoint has multiple measurement fields (e.g. Sistema De Agua Caliente, Neveras, Bar, etc.)
  const hasFieldsOnChk = Boolean(chk.measurementFields && Array.isArray(chk.measurementFields) && chk.measurementFields.length > 0);
  const hasFieldsOnTpl = Boolean(tpl?.measurementFields && Array.isArray(tpl.measurementFields) && tpl.measurementFields.length > 0);

  if (hasFieldsOnChk || hasFieldsOnTpl) {
    const fields = (chk.measurementFields && chk.measurementFields.length > 0) ? chk.measurementFields : tpl!.measurementFields!;

    if (fields.length <= 1 && (directVal || statusVal)) {
      return true;
    }

    if (hasFieldsOnTpl && (!hasFieldsOnChk || chk.measurementFields!.length < tpl!.measurementFields!.length)) {
      if (directVal || statusVal) return true;
      return false;
    }

    return fields.every((f, fIdx) => {
      if (!f) return false;
      const tplF = tpl?.measurementFields?.[fIdx];
      const fieldAction = f.statusValue
        ? getFieldButtonAction(f, f.statusValue, chk, roundTemplate, fIdx)
        : 'default';
      const isFieldOff = isGlobalOff || fieldAction === 'turn_off' || f.ampState === 'Apagado' || f.statusValue === 'Apagado' || (typeof f.statusValue === 'string' && f.statusValue.toLowerCase().includes('apagado')) || f.value === 0;
      if (isFieldOff) return true;

      const effVal = (f.value !== undefined && f.value !== null && String(f.value).trim() !== '')
        ? f.value
        : (fields.length === 1 ? chk.currentValue : undefined);

      const hasUnit = Boolean(f.unit || tplF?.unit || f.name || tplF?.name);
      if (hasUnit && (f.unit === '°C' || f.unit === '°F' || f.unit === 'PSI' || f.unit === 'bar' || f.unit === 'kWh' || f.unit === 'm³' || f.unit === 'L' || f.unit === '%' || f.unit === 'ppm' || f.unit === 'pH' || f.unit)) {
        if (effVal === undefined || effVal === null || String(effVal).trim() === '') {
          return false;
        }
        const num = typeof effVal === 'number' ? effVal : parseFloat(String(effVal).replace(',', '.'));
        return !isNaN(num);
      }

      const effStatus = (f.statusValue !== undefined && f.statusValue !== null && String(f.statusValue).trim() !== '')
        ? f.statusValue
        : (fields.length === 1 ? chk.statusValue : undefined);

      if (effStatus !== undefined && effStatus !== null && String(effStatus).trim() !== '') {
        return true;
      }

      if (effVal !== undefined && effVal !== null && String(effVal).trim() !== '') {
        const num = typeof effVal === 'number' ? effVal : parseFloat(String(effVal).replace(',', '.'));
        return !isNaN(num);
      }

      return false;
    });
  }

  // 2. Numeric single checkpoint
  if (chk.type === 'numeric' || tpl?.type === 'numeric') {
    if (directVal) {
      const num = typeof chk.currentValue === 'number' ? chk.currentValue : parseFloat(String(chk.currentValue).replace(',', '.'));
      return !isNaN(num);
    }
    if (statusVal && !(chk.unit || tpl?.unit)) return true;
    return false;
  }

  // 3. Options or OK_NOK
  if (chk.type === 'options' || chk.type === 'ok_nok' || tpl?.type === 'options' || tpl?.type === 'ok_nok') {
    const val = chk.currentValue !== undefined && chk.currentValue !== null && String(chk.currentValue).trim() !== ''
      ? String(chk.currentValue).trim()
      : (chk.statusValue ? String(chk.statusValue).trim() : '');
    return val !== '';
  }

  // 4. Text
  if (chk.type === 'text' || tpl?.type === 'text') {
    return chk.currentValue !== undefined && chk.currentValue !== null && String(chk.currentValue).trim() !== '';
  }

  // 5. Boolean
  if (chk.type === 'boolean' || tpl?.type === 'boolean') {
    return chk.currentValue !== undefined && chk.currentValue !== null && chk.currentValue !== '';
  }

  return directVal || statusVal;
}

/**
 * Checks whether an active round checkpoint is fully registered/completed
 * INCLUDING the mandatory photo check when photoRequired is enabled.
 */
export function isCheckpointComplete(
  chk?: Partial<RoundCheckpoint> | null,
  roundTemplate?: RoundCheckpoint[]
): boolean {
  if (!chk) return false;

  const tpl = findTemplateCheckpoint(chk, roundTemplate);

  // Enforce mandatory photo rule first: if photoRequired is enabled, block completion until photo exists
  if (isCheckpointPhotoRequired(chk, roundTemplate, tpl || null) && !hasCheckpointRequiredPhoto(chk)) {
    return false;
  }

  return hasCheckpointMeasurementsFilled(chk, tpl, roundTemplate);
}

/**
 * Rigorously validates whether a complete round has all mandatory checkpoints, fields and required photos filled.
 * Returns an object with isValid, missingCount, and missingDetails.
 */
export function validateRoundCompletion(
  round: Partial<DailyRound> | null | undefined,
  roundTemplate?: RoundCheckpoint[]
): { isValid: boolean; missingCount: number; missingDetails: string[] } {
  if (!round || !Array.isArray(round.checkpoints) || round.checkpoints.length === 0) {
    return { isValid: false, missingCount: 1, missingDetails: ['No contiene puntos de inspección'] };
  }

  const missingDetails: string[] = [];
  round.checkpoints.forEach((chk, idx) => {
    const tpl = findTemplateCheckpoint(chk, roundTemplate);
    const measurementsOk = hasCheckpointMeasurementsFilled(chk, tpl, roundTemplate);
    const missingPhoto = isCheckpointPhotoRequired(chk, roundTemplate, tpl || null) && !hasCheckpointRequiredPhoto(chk);

    if (!measurementsOk || missingPhoto) {
      const name = chk.title || `Punto #${idx + 1}`;
      const area = chk.area ? ` (${chk.area})` : '';
      const reason = missingPhoto && measurementsOk
        ? ' — Falta foto obligatoria'
        : missingPhoto
          ? ' — Falta registro y foto obligatoria'
          : '';
      missingDetails.push(`${name}${area}${reason}`);
    }
  });

  return {
    isValid: missingDetails.length === 0,
    missingCount: missingDetails.length,
    missingDetails
  };
}

/**
 * Returns list of incomplete checkpoints from an active round.
 */
export function getIncompleteCheckpoints(
  checkpoints?: Partial<RoundCheckpoint>[] | null,
  roundTemplate?: RoundCheckpoint[]
): RoundCheckpoint[] {
  if (!checkpoints || !Array.isArray(checkpoints)) return roundTemplate ? [...roundTemplate] : [];
  const incomplete = (checkpoints as RoundCheckpoint[]).filter(chk => !isCheckpointComplete(chk, roundTemplate));

  if (roundTemplate && Array.isArray(roundTemplate) && roundTemplate.length > 0) {
    // Match 1-to-1 so distinct template items sharing title+area are never collapsed
    const remainingChkIndices = new Set<number>(checkpoints.map((_, i) => i));
    roundTemplate.forEach(tpl => {
      let matchedIdx = -1;
      for (const idx of remainingChkIndices) {
        if (checkpoints[idx]?.id && checkpoints[idx].id === tpl.id) {
          matchedIdx = idx;
          break;
        }
      }
      if (matchedIdx < 0) {
        const tTitle = String(tpl.title || '').trim().toLowerCase();
        const tArea = String(tpl.area || '').trim().toLowerCase();
        for (const idx of remainingChkIndices) {
          const c = checkpoints[idx];
          if (c && String(c.title || '').trim().toLowerCase() === tTitle && String(c.area || '').trim().toLowerCase() === tArea) {
            matchedIdx = idx;
            break;
          }
        }
      }
      if (matchedIdx >= 0) {
        remainingChkIndices.delete(matchedIdx);
      } else {
        if (!incomplete.some(item => item.id && item.id === tpl.id)) {
          incomplete.push(tpl);
        }
      }
    });
  }

  return incomplete;
}
