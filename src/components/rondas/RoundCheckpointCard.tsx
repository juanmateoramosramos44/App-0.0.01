import React, { useState, useEffect, useRef } from 'react';
import {
  AlertTriangle,
  Camera,
  Check,
  Clock,
  Image as ImageIcon,
  Info,
  Lock,
  MessageSquare,
  X
} from 'lucide-react';
import { RoundCheckpoint, RoundMeasurementField } from '../../types';
import { DecimalInput } from '../common/DecimalInput';
import { getButtonColorClass } from '../common/CustomButtonBuilder';
import { getRoundItemIcon } from '../../utils/roundIcons';
import {
  getCheckpointButtonAction,
  getFieldButtonAction,
  isCheckpointAlarmActive,
  isCheckpointComplete,
  getCheckpointAllPhotos,
  isCheckpointPhotoRequired,
  hasCheckpointRequiredPhoto,
  isCheckpointMissingPhoto
} from '../../utils/roundButtonUtils';
import { mergePhotosWithClientIds } from '../../utils/imageCompression';
import { isIdbPhotoRef } from '../../utils/roundsOfflineDb';
import { useResolvedRoundPhotoUrl, resolveLocalFallbackBlobUrl } from '../../utils/useResolvedRoundPhotoUrl';

const getStablePhotoKey = (url: string, prefix: string): string => {
  if (!url) return prefix;
  return `${prefix}-${url.length}-${url.slice(0, 20)}-${url.slice(-20)}`;
};

const MemoRoundPhotoImg = React.memo<{
  src: string;
  alt: string;
  className?: string;
  clientPhotoId?: string;
}>(({ src, alt, className, clientPhotoId }) => {
  const resolvedSrc = useResolvedRoundPhotoUrl(src, 'thumb', clientPhotoId);
  const [fallbackSrc, setFallbackSrc] = React.useState<string>('');
  const triedFallbackRef = React.useRef<string>('');

  React.useEffect(() => {
    setFallbackSrc('');
    triedFallbackRef.current = '';
  }, [src, clientPhotoId]);

  const activeSrc = fallbackSrc || resolvedSrc;
  if (!activeSrc) {
    return <div className={className ? `${className} bg-slate-200` : 'w-full h-full bg-slate-200'} />;
  }
  return (
    <img
      src={activeSrc}
      alt={alt}
      loading="lazy"
      decoding="async"
      className={className}
      onError={() => {
        const key = `${src}|${clientPhotoId || ''}`;
        if (triedFallbackRef.current === key) return;
        triedFallbackRef.current = key;
        void resolveLocalFallbackBlobUrl(src, clientPhotoId).then((blobUrl) => {
          if (blobUrl) setFallbackSrc(blobUrl);
        });
      }}
    />
  );
});

export interface ScannerOpenRequest {
  targetType: 'generalWater' | 'generalElectric' | 'generalGas' | 'customMeter' | 'checkpoint' | 'field';
  customMeterId?: string;
  checkpointId?: string;
  fieldIndex?: number;
  fieldId?: string;
  title: string;
  meterName: string;
  meterTypeHint: string;
  unit: string;
  initialValue?: number | string;
  initialPhotoMode?: 'ai' | 'normal';
  allowedPhotoMode?: 'ai' | 'normal' | 'both' | 'none';
  allowMultiple?: boolean;
}

export interface RemovePhotoRequest {
  targetType: 'checkpoint' | 'field' | 'generalWater' | 'generalElectric' | 'generalGas' | 'customMeter' | 'anomaly';
  checkpointId?: string;
  fieldIndex?: number;
  customMeterId?: string;
  anomalyId?: string;
  photoUrl: string;
}

interface RoundCheckpointCardProps {
  chk: RoundCheckpoint;
  itemIdx: number;
  roundTemplate: RoundCheckpoint[];
  isHighlighted: boolean;
  onUpdateCheckpoint: (
    checkpointId: string,
    value: any,
    notes?: string,
    updatedFields?: RoundMeasurementField[],
    statusValue?: string,
    ampState?: string,
    immediate?: boolean,
    photoUrl?: string,
    photos?: string[],
    photoAction?: 'append' | 'remove' | 'replace',
    photoClientIdsOverride?: Record<string, string>
  ) => void;
  onUpdateField: (
    checkpointId: string,
    fieldIndex: number,
    value: string | number,
    ampState?: string,
    statusValue?: string,
    immediate?: boolean,
    photoUrl?: string,
    photos?: string[],
    photoAction?: 'append' | 'remove' | 'replace',
    photoClientIdsOverride?: Record<string, string>
  ) => void;
  onRemovePhoto: (req: RemovePhotoRequest) => void;
  onOpenScanner: (config: ScannerOpenRequest) => void;
  onOpenPhotoPreview: (url?: string | null, title?: string) => void;
  onTriggerAlarm: (msg: string) => void;
}

const DEBOUNCE_SYNC_MS = 260;

export const RoundCheckpointCard: React.FC<RoundCheckpointCardProps> = React.memo(({
  chk,
  itemIdx,
  roundTemplate,
  isHighlighted,
  onUpdateCheckpoint,
  onUpdateField,
  onRemovePhoto,
  onOpenScanner,
  onOpenPhotoPreview,
  onTriggerAlarm
}) => {
  // Local buffered state for text value and notes to prevent whole-round re-render lag on every keystroke
  const [localTextValue, setLocalTextValue] = useState<string>(
    chk.type === 'text' ? String(chk.currentValue ?? '') : ''
  );
  const [localNotes, setLocalNotes] = useState<string>(chk.notes || '');

  const isTextFocusedRef = useRef(false);
  const isNotesFocusedRef = useRef(false);
  const textDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const notesDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const localTextRef = useRef(localTextValue);
  const localNotesRef = useRef(localNotes);
  const chkRef = useRef(chk);
  chkRef.current = chk;

  useEffect(() => {
    localTextRef.current = localTextValue;
  }, [localTextValue]);

  useEffect(() => {
    localNotesRef.current = localNotes;
  }, [localNotes]);

  useEffect(() => {
    if (chk.type !== 'text' || isTextFocusedRef.current) return;
    const incoming = String(chk.currentValue ?? '');
    if (incoming !== localTextRef.current) {
      setLocalTextValue(incoming);
      localTextRef.current = incoming;
    }
  }, [chk.id, chk.type, chk.currentValue]);

  useEffect(() => {
    if (isNotesFocusedRef.current) return;
    const incoming = chk.notes || '';
    if (incoming !== localNotesRef.current) {
      setLocalNotes(incoming);
      localNotesRef.current = incoming;
    }
  }, [chk.id, chk.notes]);

  useEffect(() => {
    return () => {
      if (textDebounceRef.current) clearTimeout(textDebounceRef.current);
      if (notesDebounceRef.current) clearTimeout(notesDebounceRef.current);
    };
  }, []);

  const handleTextChange = (nextVal: string) => {
    setLocalTextValue(nextVal);
    localTextRef.current = nextVal;
    if (textDebounceRef.current) clearTimeout(textDebounceRef.current);
    textDebounceRef.current = setTimeout(() => {
      textDebounceRef.current = null;
      const c = chkRef.current;
      onUpdateCheckpoint(c.id, nextVal, localNotesRef.current, c.measurementFields, c.statusValue, c.ampState || 'Encendido', false);
    }, DEBOUNCE_SYNC_MS);
  };

  const handleTextBlur = () => {
    isTextFocusedRef.current = false;
    if (textDebounceRef.current) {
      clearTimeout(textDebounceRef.current);
      textDebounceRef.current = null;
    }
    const c = chkRef.current;
    onUpdateCheckpoint(c.id, localTextRef.current, localNotesRef.current, c.measurementFields, c.statusValue, c.ampState || 'Encendido', true);
  };

  const handleNotesChange = (nextNotes: string) => {
    setLocalNotes(nextNotes);
    localNotesRef.current = nextNotes;
    if (notesDebounceRef.current) clearTimeout(notesDebounceRef.current);
    notesDebounceRef.current = setTimeout(() => {
      notesDebounceRef.current = null;
      const c = chkRef.current;
      const val = c.type === 'text' ? localTextRef.current : (c.currentValue as any);
      onUpdateCheckpoint(c.id, val, nextNotes, c.measurementFields, c.statusValue, c.ampState || 'Encendido', false);
    }, DEBOUNCE_SYNC_MS);
  };

  const flushNotesNow = (nextNotes: string) => {
    if (notesDebounceRef.current) {
      clearTimeout(notesDebounceRef.current);
      notesDebounceRef.current = null;
    }
    setLocalNotes(nextNotes);
    localNotesRef.current = nextNotes;
    const c = chkRef.current;
    const val = c.type === 'text' ? localTextRef.current : (c.currentValue as any);
    onUpdateCheckpoint(c.id, val, nextNotes, c.measurementFields, c.statusValue, c.ampState || 'Encendido', true);
  };

  const currentButtonAction = chk.statusValue
    ? getCheckpointButtonAction(chk, chk.statusValue, roundTemplate)
    : 'default';
  const isOff = currentButtonAction === 'turn_off';
  const parsedCurrentVal = typeof chk.currentValue === 'number'
    ? chk.currentValue
    : parseFloat(String(chk.currentValue || '').replace(',', '.'));
  const isOutOfRange = !isOff &&
    chk.type === 'numeric' &&
    !isNaN(parsedCurrentVal) &&
    chk.currentValue !== '' && chk.currentValue !== undefined &&
    ((chk.minValue !== undefined && parsedCurrentVal < chk.minValue) ||
     (chk.maxValue !== undefined && parsedCurrentVal > chk.maxValue));

  const alarmCheck = isCheckpointAlarmActive(chk, roundTemplate);
  const isAlarm = alarmCheck.isAlarm || isOutOfRange;
  const chkPhotos = getCheckpointAllPhotos(chk);

  return (
    <div
      id={`checkpoint-item-${chk.id}`}
      className={`cv-auto rounded-xl border-2 overflow-hidden transition-all duration-300 ${
        isHighlighted
          ? 'border-amber-500 ring-4 ring-amber-400/80 ring-offset-2 bg-amber-50/40 shadow-xl'
          : isAlarm
            ? 'border-rose-500 bg-rose-50/40 shadow-sm ring-2 ring-rose-300'
            : 'bg-white border-slate-300 hover:border-blue-500/80 shadow-xs'
      }`}
    >
      {/* Checkpoint Header and Main Controls */}
      <div className="p-4 sm:p-4.5 flex flex-col lg:flex-row items-start lg:items-center justify-between gap-4">
        <div className="flex items-start space-x-3 flex-1 min-w-0">
          <span className="w-6 h-6 rounded-lg bg-slate-900 text-white flex items-center justify-center font-bold text-xs shrink-0 mt-0.5 shadow-2xs">
            {itemIdx + 1}
          </span>
          <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 shadow-2xs border ${
            isAlarm ? 'bg-rose-100 border-rose-300 text-rose-700' : 'bg-slate-100 border-slate-200 text-slate-700'
          }`}>
            {getRoundItemIcon(chk.title, chk.category)}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center space-x-2 flex-wrap gap-y-1">
              <span className="text-sm font-extrabold text-slate-900">{chk.title}</span>
              {isAlarm && (
                <span className="text-[10px] bg-rose-600 text-white border border-rose-700 px-2 py-0.5 rounded-md font-extrabold flex items-center space-x-1 shadow-2xs animate-pulse">
                  <AlertTriangle className="w-3 h-3 mr-0.5 shrink-0" />
                  <span>¡ALARMA DETECTADA!</span>
                </span>
              )}
              {chk.isCritical && (
                <span className="text-[10px] bg-rose-100 text-rose-800 border border-rose-300 px-2 py-0.5 rounded-md font-bold">
                  ⚠️ Crítico
                </span>
              )}
              {chk.category && (
                <span className="text-[10px] bg-slate-100 text-slate-700 font-semibold px-2 py-0.5 rounded-md border border-slate-200 capitalize">
                  {chk.category}
                </span>
              )}
              {chk.equipmentRef && (
                <span className="text-[10px] bg-blue-50 text-blue-700 border border-blue-200 px-2 py-0.5 rounded-md font-mono font-bold">
                  TAG: {chk.equipmentRef}
                </span>
              )}
              {isCheckpointPhotoRequired(chk, roundTemplate) && (
                hasCheckpointRequiredPhoto(chk) ? (
                  <span className="text-[10px] bg-emerald-50 text-emerald-800 border border-emerald-300 px-2 py-0.5 rounded-md font-bold flex items-center gap-1">
                    <Camera className="w-3 h-3 text-emerald-600" />
                    <span>Foto obligatoria ✓</span>
                  </span>
                ) : (
                  <span className="text-[10px] bg-rose-100 text-rose-800 border border-rose-300 px-2 py-0.5 rounded-md font-extrabold flex items-center gap-1 animate-pulse">
                    <Camera className="w-3 h-3 text-rose-600" />
                    <span>Foto obligatoria</span>
                  </span>
                )
              )}
              {isCheckpointComplete(chk, roundTemplate) ? (
                <span className="text-[10px] bg-emerald-100 text-emerald-800 border border-emerald-300 px-2 py-0.5 rounded-md font-bold flex items-center gap-0.5">
                  <Check className="w-3 h-3 text-emerald-600" />
                  <span>OK ✓</span>
                </span>
              ) : isCheckpointMissingPhoto(chk, roundTemplate) ? (
                <span className="text-[10px] bg-rose-100 text-rose-900 border border-rose-300 px-2 py-0.5 rounded-md font-bold flex items-center gap-0.5">
                  <Camera className="w-3 h-3 text-rose-600" />
                  <span>Falta foto obligatoria</span>
                </span>
              ) : (
                <span className="text-[10px] bg-amber-100 text-amber-900 border border-amber-300 px-2 py-0.5 rounded-md font-bold flex items-center gap-0.5">
                  <Clock className="w-3 h-3 text-amber-600" />
                  <span>Cifra pendiente</span>
                </span>
              )}
            </div>
            {chk.instructions && (
              <p className="text-[11px] text-blue-800 bg-blue-50 border border-blue-200 rounded-lg px-2.5 py-1 mt-1.5 inline-flex items-center font-medium">
                <Info className="w-3.5 h-3.5 mr-1.5 text-blue-600 shrink-0" />
                <span>{chk.instructions}</span>
              </p>
            )}
            {isAlarm && alarmCheck.reason && (
              <p className="text-[11px] text-rose-900 bg-rose-100/90 border border-rose-300 rounded-lg px-2.5 py-1 mt-1.5 flex items-center font-bold">
                <AlertTriangle className="w-3.5 h-3.5 mr-1.5 text-rose-600 shrink-0" />
                <span>{alarmCheck.reason}</span>
              </p>
            )}
            {chk.measurementFields && chk.measurementFields.length > 0 ? (
              <div className="flex flex-wrap gap-1.5 mt-2">
                {chk.measurementFields.map((f, i) => (
                  f.minValue !== undefined && f.maxValue !== undefined ? (
                    <span key={f.id || i} className="text-[11px] text-slate-700 bg-slate-100 px-2.5 py-0.5 rounded-lg border border-slate-300 font-medium">
                      {f.name ? `${f.name}: ` : `Medición ${i + 1}: `}
                      <strong className="text-slate-900 font-bold ml-1">{f.minValue} a {f.maxValue} {f.unit || '°C'}</strong>
                    </span>
                  ) : null
                ))}
              </div>
            ) : chk.minValue !== undefined && chk.maxValue !== undefined && (
              <p className="text-[11px] text-slate-600 mt-1.5 font-medium">
                Rango seguro: <span className="font-bold text-slate-900 bg-slate-100 px-2 py-0.5 rounded border border-slate-200">{chk.minValue} a {chk.maxValue} {chk.unit}</span>
              </p>
            )}
          </div>
        </div>

        {/* Input Control */}
        <div className="flex flex-col items-stretch sm:items-end w-full lg:w-auto shrink-0 space-y-2">
          {(chk.type === 'ok_nok' || chk.type === 'options') ? (
            <div className="flex flex-wrap items-center gap-1.5 justify-start sm:justify-end w-full sm:w-auto max-w-full">
              {(chk.options && chk.options.length > 0 ? chk.options : ['OK', 'En Observación', 'NO OK']).map(opt => {
                const isSelected = chk.currentValue === opt || chk.statusValue === opt;
                const actionType = getCheckpointButtonAction(chk, opt, roundTemplate);
                const isOffBtn = actionType === 'turn_off';
                const isEncBtn = actionType === 'turn_on';
                const isFailBtn = actionType === 'failure';
                const actionCfg = chk.buttonActions?.[opt];
                const buttonStyle = getButtonColorClass(opt, isSelected, actionCfg?.color);

                return (
                  <button
                    key={opt}
                    type="button"
                    onClick={() => {
                      const newAmpState = isOffBtn ? 'Apagado' : (isEncBtn ? 'Encendido' : (chk.ampState || 'Encendido'));
                      const updatedFields = chk.measurementFields ? chk.measurementFields.map(f => {
                        const currentVal = typeof f.value === 'number' ? f.value : parseFloat(f.value as any);
                        const prevNonZero = f.lastNonZeroValue || (!isNaN(currentVal) && currentVal > 0 ? currentVal : (f.minValue ?? 0));
                        return {
                          ...f,
                          value: isOffBtn ? 0 : (isEncBtn && (f.value === 0 || f.value === undefined) ? prevNonZero : (f.value ?? prevNonZero)),
                          ampState: newAmpState,
                          lastNonZeroValue: prevNonZero
                        };
                      }) : undefined;
                      onUpdateCheckpoint(chk.id, opt, localNotesRef.current, updatedFields, opt, newAmpState, true);
                      if (isFailBtn) {
                        onTriggerAlarm(`🚨 ¡Alarma activada en ${chk.title}: "${opt}"!`);
                      }
                    }}
                    className={`py-1.5 px-2.5 rounded-xl text-[11px] sm:text-xs font-bold transition-all shadow-2xs flex items-center justify-center space-x-1 border cursor-pointer shrink-0 ${buttonStyle}`}
                  >
                    {isSelected && <span>✓</span>}
                    <span className="truncate">{opt}</span>
                  </button>
                );
              })}

              {/* Photo options for ok_nok / options if enabled */}
              {chk.photoMode && chk.photoMode !== 'none' && (
                <div className="flex items-center space-x-1 shrink-0">
                  {(chk.photoMode === 'ai' || chk.photoMode === 'both') && (
                    <button
                      type="button"
                      onClick={() => onOpenScanner({
                        targetType: 'checkpoint',
                        checkpointId: chk.id,
                        title: `Foto IA: ${chk.title}`,
                        meterName: chk.title,
                        meterTypeHint: `${chk.title} (${chk.area})`,
                        unit: '',
                        initialValue: '',
                        initialPhotoMode: 'ai',
                        allowedPhotoMode: chk.photoMode
                      })}
                      className="px-2 py-1.5 rounded-xl bg-purple-50 hover:bg-purple-100 text-purple-700 border border-purple-200 transition-colors shadow-2xs flex items-center space-x-1 text-[11px] font-bold cursor-pointer"
                      title="Tomar foto con IA"
                    >
                      <Camera className="w-3.5 h-3.5 text-purple-600" />
                      <span>Foto IA</span>
                    </button>
                  )}
                  {(chk.photoMode === 'normal' || chk.photoMode === 'both') && (
                    <button
                      type="button"
                      onClick={() => onOpenScanner({
                        targetType: 'checkpoint',
                        checkpointId: chk.id,
                        title: `Foto Evidencia: ${chk.title}`,
                        meterName: chk.title,
                        meterTypeHint: `${chk.title} (${chk.area})`,
                        unit: '',
                        initialValue: '',
                        initialPhotoMode: 'normal',
                        allowedPhotoMode: chk.photoMode
                      })}
                      className="px-2 py-1.5 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 transition-colors shadow-2xs flex items-center space-x-1 text-[11px] font-bold cursor-pointer"
                      title="Tomar foto de evidencia normal"
                    >
                      <Camera className="w-3.5 h-3.5 text-emerald-600" />
                      <span>Foto</span>
                    </button>
                  )}
                </div>
              )}

              {chkPhotos.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="px-2 py-1 rounded-xl bg-emerald-100 text-emerald-800 border border-emerald-300 text-[11px] font-bold flex items-center space-x-1 shadow-2xs shrink-0">
                    <ImageIcon className="w-3.5 h-3.5 text-emerald-700" />
                    <span>{chkPhotos.length} foto{chkPhotos.length > 1 ? 's' : ''} ✓</span>
                  </span>
                  {chkPhotos.map((pUrl, pIdx) => {
                    const isPendingUpload = isIdbPhotoRef(pUrl);
                    return (
                    <div key={getStablePhotoKey(pUrl, `${chk.id}-okphoto`)} className="relative group">
                      <button
                        type="button"
                        onClick={() => onOpenPhotoPreview(pUrl, `${chk.title} (${chk.area}) — Foto ${pIdx + 1}`)}
                        className={`w-9 h-9 rounded-lg overflow-hidden border-2 bg-slate-100 cursor-pointer hover:ring-2 transition-all block ${isPendingUpload ? 'border-amber-400 hover:ring-amber-300' : 'border-emerald-300 hover:ring-emerald-400'}`}
                        title={isPendingUpload ? `Foto ${pIdx + 1} — Pendiente de envío` : `Ver foto ${pIdx + 1}`}
                      >
                        <MemoRoundPhotoImg src={pUrl} clientPhotoId={chk.photoClientIds?.[pUrl]} alt={`Foto ${pIdx + 1}`} className="w-full h-full object-cover" />
                      </button>
                      {isPendingUpload && (
                        <span
                          className="pointer-events-none absolute -bottom-1 left-1/2 -translate-x-1/2 whitespace-nowrap rounded bg-amber-500 px-1 py-px text-[7px] font-bold leading-none text-white shadow-xs"
                          title="Guardada localmente en este dispositivo. Pendiente de envío al servidor."
                        >
                          Pendiente
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => onRemovePhoto({ targetType: 'checkpoint', checkpointId: chk.id, photoUrl: pUrl })}
                        className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-rose-600 text-white flex items-center justify-center shadow-xs hover:bg-rose-700 cursor-pointer"
                        title="Quitar foto"
                      >
                        <X className="w-2.5 h-2.5" />
                      </button>
                    </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : chk.type === 'numeric' ? (
            <div className="flex flex-col space-y-3 w-full">
              {/* Multiple or Single Measurement Fields */}
              {chk.measurementFields && chk.measurementFields.length > 0 ? (
                <div className="flex flex-col gap-3 w-full">
                  {chk.measurementFields.map((field, fIdx) => {
                    const hasFieldButtons = field.options && Array.isArray(field.options) && field.options.length > 0;
                    const fieldButtonAction = field.statusValue
                      ? getFieldButtonAction(field, field.statusValue, chk, roundTemplate, fIdx)
                      : 'default';
                    const isThisFieldOff = hasFieldButtons
                      ? (fieldButtonAction === 'turn_off')
                      : isOff;

                    const parsedFieldVal = typeof field.value === 'number'
                      ? field.value
                      : parseFloat(String(field.value || '').replace(',', '.'));
                    const fieldOutOfRange = !isThisFieldOff && !isNaN(parsedFieldVal) && field.value !== '' && field.value !== undefined &&
                      ((field.minValue !== undefined && parsedFieldVal < field.minValue) ||
                       (field.maxValue !== undefined && parsedFieldVal > field.maxValue));
                    const fieldAlarm = !isThisFieldOff && (fieldButtonAction === 'failure' || fieldOutOfRange);
                    const effectivePhotoMode = field.photoMode || chk.photoMode || (chk.allowPhoto ? 'normal' : 'none');
                    const allowFieldPhoto = effectivePhotoMode !== 'none';
                    const fieldPhotos = mergePhotosWithClientIds([
                      {
                        photos: [...(Array.isArray(field.photos) ? field.photos : []), ...(field.photoUrl ? [field.photoUrl] : [])],
                        photoClientIds: field.photoClientIds
                      }
                    ]).photos;

                    return (
                      <div key={field.id || fIdx} className={`flex flex-col p-2.5 rounded-xl border-2 transition-all ${
                        isThisFieldOff
                          ? 'bg-slate-100/90 border-slate-300'
                          : fieldAlarm
                            ? 'bg-rose-50 border-rose-400 ring-1 ring-rose-300'
                            : 'bg-slate-50 border-slate-300'
                      }`}>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          {field.name && (
                            <span className="text-xs font-bold text-slate-800 break-words">
                              {field.name}:
                            </span>
                          )}
                          <div className="flex flex-wrap items-center gap-1.5 justify-end">
                            <DecimalInput
                              disabled={isThisFieldOff}
                              placeholder="0.0"
                              value={isThisFieldOff ? '0' : (field.value !== undefined && field.value !== null ? String(field.value) : '')}
                              onChange={(val) => {
                                onUpdateField(chk.id, fIdx, val, undefined, field.statusValue, false);
                              }}
                              onBlur={(val) => {
                                onUpdateField(chk.id, fIdx, val, undefined, field.statusValue, true);
                              }}
                              className={`w-24 px-2.5 py-1.5 rounded-lg border-2 text-sm font-bold text-center transition-all ${
                                isThisFieldOff
                                  ? 'bg-slate-200 text-slate-500 border-slate-300 cursor-not-allowed select-none shadow-inner'
                                  : fieldAlarm
                                    ? 'border-rose-500 bg-white text-rose-900 focus:ring-2 focus:ring-rose-500'
                                    : 'border-slate-300 bg-white text-slate-900 focus:ring-2 focus:ring-blue-500'
                              }`}
                            />
                            <span className="text-xs font-bold text-slate-700 min-w-[28px]">{field.unit || '°C'}</span>

                            {/* Photo buttons based on photoMode */}
                            {!isThisFieldOff && allowFieldPhoto && (
                              <div className="flex items-center space-x-1">
                                {(effectivePhotoMode === 'ai' || effectivePhotoMode === 'both') && (
                                  <button
                                    type="button"
                                    onClick={() => onOpenScanner({
                                      targetType: 'field',
                                      checkpointId: chk.id,
                                      fieldIndex: fIdx,
                                      fieldId: field.id,
                                      title: `Lectura IA: ${field.name || chk.title}`,
                                      meterName: `${chk.title} - ${field.name || 'Medición'}`,
                                      meterTypeHint: `${chk.title} (${field.name || ''})`,
                                      unit: field.unit || '',
                                      initialValue: field.value,
                                      initialPhotoMode: 'ai',
                                      allowedPhotoMode: effectivePhotoMode
                                    })}
                                    className="p-1.5 rounded-lg bg-purple-50 hover:bg-purple-100 text-purple-700 border border-purple-200 transition-colors shadow-2xs flex items-center space-x-1 text-[11px] font-semibold cursor-pointer"
                                    title="Tomar foto / Reconocer dígitos con IA"
                                  >
                                    <Camera className="w-3.5 h-3.5 text-purple-600" />
                                    <span className="hidden sm:inline">Foto IA</span>
                                  </button>
                                )}
                                {(effectivePhotoMode === 'normal' || effectivePhotoMode === 'both') && (
                                  <button
                                    type="button"
                                    onClick={() => onOpenScanner({
                                      targetType: 'field',
                                      checkpointId: chk.id,
                                      fieldIndex: fIdx,
                                      fieldId: field.id,
                                      title: `Foto Evidencia: ${field.name || chk.title}`,
                                      meterName: `${chk.title} - ${field.name || 'Medición'}`,
                                      meterTypeHint: `${chk.title} (${field.name || ''})`,
                                      unit: field.unit || '',
                                      initialValue: field.value,
                                      initialPhotoMode: 'normal',
                                      allowedPhotoMode: effectivePhotoMode
                                    })}
                                    className="p-1.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 transition-colors shadow-2xs flex items-center space-x-1 text-[11px] font-semibold cursor-pointer"
                                    title="Tomar foto de evidencia normal"
                                  >
                                    <Camera className="w-3.5 h-3.5 text-emerald-600" />
                                    <span className="hidden sm:inline">Foto</span>
                                  </button>
                                )}
                              </div>
                            )}

                            {fieldPhotos.length > 0 && (
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="px-1.5 py-1 rounded-md bg-emerald-100 text-emerald-800 border border-emerald-300 text-[10px] font-bold flex items-center space-x-1 shadow-2xs">
                                  <ImageIcon className="w-3 h-3 text-emerald-700" />
                                  <span>{fieldPhotos.length} foto{fieldPhotos.length > 1 ? 's' : ''} ✓</span>
                                </span>
                                {fieldPhotos.map((pUrl, pIdx) => {
                                  const isPendingUpload = isIdbPhotoRef(pUrl);
                                  return (
                                  <div key={getStablePhotoKey(pUrl, `${chk.id}-f-${fIdx}`)} className="relative group">
                                    <button
                                      type="button"
                                      onClick={() => onOpenPhotoPreview(pUrl, `${chk.title} — ${field.name || 'Medición'} (${chk.area}) — Foto ${pIdx + 1}`)}
                                      className={`w-8 h-8 rounded-lg overflow-hidden border bg-slate-100 cursor-pointer hover:ring-2 transition-all block ${isPendingUpload ? 'border-amber-500 hover:ring-amber-300' : 'border-emerald-400 hover:ring-emerald-400'}`}
                                      title={isPendingUpload ? `Foto ${pIdx + 1} — Pendiente de envío` : `Ver foto ${pIdx + 1}`}
                                    >
                                      <MemoRoundPhotoImg src={pUrl} clientPhotoId={field.photoClientIds?.[pUrl] || chk.photoClientIds?.[pUrl]} alt={`Foto ${pIdx + 1}`} className="w-full h-full object-cover" />
                                    </button>
                                    {isPendingUpload && (
                                      <span
                                        className="pointer-events-none absolute -bottom-1 left-1/2 -translate-x-1/2 whitespace-nowrap rounded bg-amber-500 px-1 py-px text-[7px] font-bold leading-none text-white shadow-xs"
                                        title="Guardada localmente en este dispositivo. Pendiente de envío al servidor."
                                      >
                                        Pendiente
                                      </span>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => onRemovePhoto({ targetType: 'field', checkpointId: chk.id, fieldIndex: fIdx, photoUrl: pUrl })}
                                      className="absolute -top-1 -right-1 w-3.5 h-3.5 rounded-full bg-rose-600 text-white flex items-center justify-center shadow-xs hover:bg-rose-700 cursor-pointer"
                                      title="Quitar foto"
                                    >
                                      <X className="w-2.5 h-2.5" />
                                    </button>
                                  </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                          {isThisFieldOff ? (
                            <span className="text-[10px] font-bold text-slate-600 bg-slate-200 border border-slate-300 px-2 py-0.5 rounded-md flex items-center space-x-1">
                              <Lock className="w-3 h-3 text-slate-500" />
                              <span>Apagado</span>
                            </span>
                          ) : fieldAlarm ? (
                            <span className="text-[10px] font-extrabold text-white bg-rose-600 px-2 py-0.5 rounded-md shadow-xs animate-pulse">
                              ¡ALARMA!
                            </span>
                          ) : null}
                        </div>

                        {/* Individual Field Status Buttons */}
                        {hasFieldButtons && (
                          <div className="flex flex-wrap gap-1 mt-2 pt-1.5 border-t border-slate-200/80 w-full justify-start sm:justify-end">
                            {field.options!.map(opt => {
                              const isSelected = field.statusValue === opt;
                              const optAction = getFieldButtonAction(field, opt, chk, roundTemplate, fIdx);
                              const isOffBtn = optAction === 'turn_off';
                              const isEncBtn = optAction === 'turn_on';
                              const isFailBtn = optAction === 'failure';
                              const actionCfg = field.buttonActions?.[opt];
                              const buttonStyle = getButtonColorClass(opt, isSelected, actionCfg?.color);

                              return (
                                <button
                                  key={opt}
                                  type="button"
                                  onClick={() => {
                                    const newAmpState = isOffBtn ? 'Apagado' : 'Encendido';
                                    const currentVal = typeof field.value === 'number' ? field.value : parseFloat(String(field.value || ''));
                                    const validNonZero = !isNaN(currentVal) && currentVal > 0 ? currentVal : (field.lastNonZeroValue || (field.minValue ?? 0));
                                    const newVal = isOffBtn ? 0 : (isEncBtn && (field.value === 0 || field.value === '0' || field.value === undefined) ? validNonZero : (field.value !== undefined && field.value !== '' ? field.value : ''));
                                    onUpdateField(chk.id, fIdx, newVal, newAmpState, opt, true);
                                    if (isFailBtn) {
                                      onTriggerAlarm(`🚨 ¡Alarma activada en ${chk.title} (${field.name || fIdx + 1}): "${opt}"!`);
                                    }
                                  }}
                                  className={`py-1 px-2 rounded-lg text-[10px] sm:text-xs font-bold transition-all shadow-2xs flex items-center justify-center space-x-0.5 border cursor-pointer ${buttonStyle}`}
                                >
                                  {isSelected && <span>✓</span>}
                                  <span className="truncate">{opt}</span>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="flex flex-col space-y-2">
                  <div className="flex flex-wrap items-center gap-1.5 justify-start sm:justify-end">
                    <DecimalInput
                      disabled={isOff}
                      placeholder="0.0"
                      value={isOff ? '0' : (chk.currentValue !== undefined && chk.currentValue !== null ? String(chk.currentValue) : '')}
                      onChange={(val) => {
                        onUpdateCheckpoint(
                          chk.id,
                          val,
                          localNotesRef.current,
                          chk.measurementFields,
                          chk.statusValue,
                          chk.ampState || 'Encendido',
                          false
                        );
                      }}
                      onBlur={(val) => {
                        onUpdateCheckpoint(
                          chk.id,
                          val,
                          localNotesRef.current,
                          chk.measurementFields,
                          chk.statusValue,
                          chk.ampState || 'Encendido',
                          true
                        );
                      }}
                      className={`w-28 px-3 py-1.5 rounded-xl border-2 text-sm font-bold text-center transition-all ${
                        isOff
                          ? 'bg-slate-200 text-slate-500 border-slate-300 cursor-not-allowed select-none shadow-inner'
                          : isAlarm
                            ? 'border-rose-500 bg-rose-50 text-rose-900 focus:ring-2 focus:ring-rose-500'
                            : 'border-slate-300 bg-white text-slate-900 focus:ring-2 focus:ring-blue-500'
                      }`}
                    />
                    <span className="text-xs font-bold text-slate-700">{chk.unit || '°C'}</span>

                    {/* Camera Scanner for numeric checkpoint based on photoMode */}
                    {!isOff && (chk.photoMode && chk.photoMode !== 'none') && (
                      <div className="flex items-center space-x-1">
                        {(chk.photoMode === 'ai' || chk.photoMode === 'both') && (
                          <button
                            type="button"
                            onClick={() => onOpenScanner({
                              targetType: 'checkpoint',
                              checkpointId: chk.id,
                              title: `Lectura IA: ${chk.title}`,
                              meterName: chk.title,
                              meterTypeHint: `${chk.title} (${chk.area})`,
                              unit: chk.unit || '',
                              initialValue: chk.currentValue as any,
                              initialPhotoMode: 'ai',
                              allowedPhotoMode: chk.photoMode
                            })}
                            className="px-2.5 py-1.5 rounded-xl bg-purple-50 hover:bg-purple-100 text-purple-700 border border-purple-200 transition-colors shadow-2xs flex items-center space-x-1 text-xs font-bold cursor-pointer"
                            title="Tomar foto / Reconocer dígitos con IA"
                          >
                            <Camera className="w-3.5 h-3.5 text-purple-600" />
                            <span>Foto IA</span>
                          </button>
                        )}
                        {(chk.photoMode === 'normal' || chk.photoMode === 'both') && (
                          <button
                            type="button"
                            onClick={() => onOpenScanner({
                              targetType: 'checkpoint',
                              checkpointId: chk.id,
                              title: `Foto Evidencia: ${chk.title}`,
                              meterName: chk.title,
                              meterTypeHint: `${chk.title} (${chk.area})`,
                              unit: chk.unit || '',
                              initialValue: chk.currentValue as any,
                              initialPhotoMode: 'normal',
                              allowedPhotoMode: chk.photoMode
                            })}
                            className="px-2.5 py-1.5 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 transition-colors shadow-2xs flex items-center space-x-1 text-xs font-bold cursor-pointer"
                            title="Tomar foto de evidencia normal"
                          >
                            <Camera className="w-3.5 h-3.5 text-emerald-600" />
                            <span>Foto</span>
                          </button>
                        )}
                      </div>
                    )}

                    {chkPhotos.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="px-2 py-1 rounded-xl bg-emerald-100 text-emerald-800 border border-emerald-300 text-[11px] font-bold flex items-center space-x-1 shadow-2xs">
                          <ImageIcon className="w-3.5 h-3.5 text-emerald-700" />
                          <span>{chkPhotos.length} foto{chkPhotos.length > 1 ? 's' : ''} ✓</span>
                        </span>
                        {chkPhotos.map((pUrl, pIdx) => {
                          const isPendingUpload = isIdbPhotoRef(pUrl);
                          return (
                          <div key={getStablePhotoKey(pUrl, `${chk.id}-numphoto`)} className="relative group">
                            <button
                              type="button"
                              onClick={() => onOpenPhotoPreview(pUrl, `${chk.title} (${chk.area}) — Foto ${pIdx + 1}`)}
                              className={`w-9 h-9 rounded-lg overflow-hidden border-2 bg-slate-100 cursor-pointer hover:ring-2 transition-all block ${isPendingUpload ? 'border-amber-400 hover:ring-amber-300' : 'border-emerald-300 hover:ring-emerald-400'}`}
                              title={isPendingUpload ? `Foto ${pIdx + 1} — Pendiente de envío` : `Ver foto ${pIdx + 1}`}
                            >
                              <MemoRoundPhotoImg src={pUrl} clientPhotoId={chk.photoClientIds?.[pUrl]} alt={`Foto ${pIdx + 1}`} className="w-full h-full object-cover" />
                            </button>
                            {isPendingUpload && (
                              <span
                                className="pointer-events-none absolute -bottom-1 left-1/2 -translate-x-1/2 whitespace-nowrap rounded bg-amber-500 px-1 py-px text-[7px] font-bold leading-none text-white shadow-xs"
                                title="Guardada localmente en este dispositivo. Pendiente de envío al servidor."
                              >
                                Pendiente
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={() => onRemovePhoto({ targetType: 'checkpoint', checkpointId: chk.id, photoUrl: pUrl })}
                              className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-rose-600 text-white flex items-center justify-center shadow-xs hover:bg-rose-700 cursor-pointer"
                              title="Quitar foto"
                            >
                              <X className="w-2.5 h-2.5" />
                            </button>
                          </div>
                          );
                        })}
                      </div>
                    )}

                    {isOff ? (
                      <span className="text-[10px] font-bold text-slate-600 bg-slate-200 border border-slate-300 px-2 py-0.5 rounded-md flex items-center space-x-1">
                        <Lock className="w-3 h-3 text-slate-500" />
                        <span>Apagado</span>
                      </span>
                    ) : isAlarm ? (
                      <span className="text-[10px] font-extrabold text-white bg-rose-600 px-2 py-0.5 rounded-md shadow-xs animate-pulse">
                        ¡ALARMA!
                      </span>
                    ) : null}
                  </div>
                </div>
              )}

              {/* Optional Status Buttons for Numeric items */}
              {chk.options && chk.options.length > 0 && (
                <div className="flex flex-wrap gap-1.5 w-full pt-1 justify-start sm:justify-end">
                  {chk.options.map(opt => {
                    const isSelected = chk.statusValue === opt;
                    const actionType = getCheckpointButtonAction(chk, opt, roundTemplate);
                    const isOffBtn = actionType === 'turn_off';
                    const isEncBtn = actionType === 'turn_on';
                    const isFailBtn = actionType === 'failure';
                    const actionCfg = chk.buttonActions?.[opt];
                    const buttonStyle = getButtonColorClass(opt, isSelected, actionCfg?.color);

                    return (
                      <button
                        key={opt}
                        type="button"
                        onClick={() => {
                          const newAmpState = isOffBtn ? 'Apagado' : 'Encendido';
                          const updatedFields = chk.measurementFields ? chk.measurementFields.map(f => {
                            const currentVal = typeof f.value === 'number' ? f.value : parseFloat(f.value as any);
                            const prevNonZero = f.lastNonZeroValue || (!isNaN(currentVal) && currentVal > 0 ? currentVal : (f.minValue ?? 0));
                            return {
                              ...f,
                              value: isOffBtn ? 0 : (isEncBtn && (f.value === 0 || f.value === undefined) ? prevNonZero : (f.value ?? prevNonZero)),
                              ampState: newAmpState,
                              lastNonZeroValue: prevNonZero
                            };
                          }) : undefined;

                          const currentNumVal = typeof chk.currentValue === 'number' ? chk.currentValue : parseFloat(String(chk.currentValue || ''));
                          const validCurrentVal = !isNaN(currentNumVal) && currentNumVal > 0 ? currentNumVal : (chk.lastNonZeroValue || (chk.minValue ?? 0));
                          const newVal = isOffBtn ? 0 : (isEncBtn && (chk.currentValue === 0 || chk.currentValue === '0' || chk.currentValue === undefined) ? validCurrentVal : (chk.currentValue !== undefined && chk.currentValue !== '' ? chk.currentValue : ''));
                          onUpdateCheckpoint(chk.id, newVal, localNotesRef.current, updatedFields, opt, newAmpState, true);
                          if (isFailBtn) {
                            onTriggerAlarm(`🚨 ¡Alarma activada en ${chk.title}: "${opt}"!`);
                          }
                        }}
                        className={`py-1 px-2 rounded-lg text-[10px] sm:text-xs font-bold transition-all shadow-2xs flex items-center justify-center space-x-0.5 border cursor-pointer ${buttonStyle}`}
                      >
                        {isSelected && <span>✓</span>}
                        <span className="truncate">{opt}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          ) : chk.type === 'text' ? (
            <div className="flex flex-wrap items-center gap-1.5 w-full sm:w-auto justify-start sm:justify-end">
              <div className="w-full sm:w-64">
                <input
                  type="text"
                  value={localTextValue}
                  onFocus={() => {
                    isTextFocusedRef.current = true;
                  }}
                  onChange={(e) => handleTextChange(e.target.value)}
                  onBlur={handleTextBlur}
                  placeholder="Registro o estado..."
                  className="w-full px-3 py-1.5 rounded-xl border border-slate-300 bg-white text-xs text-slate-800"
                />
              </div>
              {chk.photoMode && chk.photoMode !== 'none' && (
                <div className="flex items-center space-x-1 shrink-0">
                  {(chk.photoMode === 'ai' || chk.photoMode === 'both') && (
                    <button
                      type="button"
                      onClick={() => onOpenScanner({
                        targetType: 'checkpoint',
                        checkpointId: chk.id,
                        title: `Foto IA: ${chk.title}`,
                        meterName: chk.title,
                        meterTypeHint: `${chk.title} (${chk.area})`,
                        unit: '',
                        initialValue: '',
                        initialPhotoMode: 'ai',
                        allowedPhotoMode: chk.photoMode
                      })}
                      className="px-2 py-1.5 rounded-xl bg-purple-50 hover:bg-purple-100 text-purple-700 border border-purple-200 transition-colors shadow-2xs flex items-center space-x-1 text-[11px] font-bold cursor-pointer"
                      title="Tomar foto con IA"
                    >
                      <Camera className="w-3.5 h-3.5 text-purple-600" />
                      <span>Foto IA</span>
                    </button>
                  )}
                  {(chk.photoMode === 'normal' || chk.photoMode === 'both') && (
                    <button
                      type="button"
                      onClick={() => onOpenScanner({
                        targetType: 'checkpoint',
                        checkpointId: chk.id,
                        title: `Foto Evidencia: ${chk.title}`,
                        meterName: chk.title,
                        meterTypeHint: `${chk.title} (${chk.area})`,
                        unit: '',
                        initialValue: '',
                        initialPhotoMode: 'normal',
                        allowedPhotoMode: chk.photoMode
                      })}
                      className="px-2 py-1.5 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 transition-colors shadow-2xs flex items-center space-x-1 text-[11px] font-bold cursor-pointer"
                      title="Tomar foto de evidencia normal"
                    >
                      <Camera className="w-3.5 h-3.5 text-emerald-600" />
                      <span>Foto</span>
                    </button>
                  )}
                </div>
              )}
              {chkPhotos.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="px-2 py-1 rounded-xl bg-emerald-100 text-emerald-800 border border-emerald-300 text-[11px] font-bold flex items-center space-x-1 shadow-2xs shrink-0">
                    <ImageIcon className="w-3.5 h-3.5 text-emerald-700" />
                    <span>{chkPhotos.length} foto{chkPhotos.length > 1 ? 's' : ''} ✓</span>
                  </span>
                  {chkPhotos.map((pUrl, pIdx) => (
                    <div key={getStablePhotoKey(pUrl, `${chk.id}-txtphoto`)} className="relative group">
                      <button
                        type="button"
                        onClick={() => onOpenPhotoPreview(pUrl, `${chk.title} (${chk.area}) — Foto ${pIdx + 1}`)}
                        className="w-9 h-9 rounded-lg overflow-hidden border-2 border-emerald-300 bg-slate-100 cursor-pointer hover:ring-2 hover:ring-emerald-400 transition-all block"
                        title={`Ver foto ${pIdx + 1}`}
                      >
                        <MemoRoundPhotoImg src={pUrl} clientPhotoId={chk.photoClientIds?.[pUrl]} alt={`Foto ${pIdx + 1}`} className="w-full h-full object-cover" />
                      </button>
                      <button
                        type="button"
                        onClick={() => onRemovePhoto({ targetType: 'checkpoint', checkpointId: chk.id, photoUrl: pUrl })}
                        className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-rose-600 text-white flex items-center justify-center shadow-xs hover:bg-rose-700 cursor-pointer"
                        title="Quitar foto"
                      >
                        <X className="w-2.5 h-2.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <button
              type="button"
              onClick={() => onUpdateCheckpoint(chk.id, !chk.currentValue, localNotesRef.current, chk.measurementFields, chk.statusValue, chk.ampState || 'Encendido', true)}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors ${
                chk.currentValue
                  ? 'bg-emerald-100 text-emerald-800 border border-emerald-300'
                  : 'bg-slate-100 text-slate-600 border border-slate-300'
              }`}
            >
              {chk.currentValue ? '✓ Conforme' : 'Pendiente'}
            </button>
          )}
        </div>
      </div>

      {/* Dedicated Well for Technician Note & Findings (Divided with clean top border) */}
      {chk.allowNotes !== false && (
        <div className="px-4 py-3 bg-slate-50 border-t-2 border-slate-200/90 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2.5 text-xs">
          <div className="flex items-center space-x-1.5 text-slate-700 font-bold shrink-0">
            <MessageSquare className="w-3.5 h-3.5 text-blue-600" />
            <span>Comentario técnico / Estado del equipo:</span>
          </div>
          <div className="w-full sm:w-3/5 flex flex-col gap-1.5">
            <div className="flex items-center space-x-2">
              <input
                type="text"
                value={localNotes}
                onFocus={() => {
                  isNotesFocusedRef.current = true;
                }}
                onChange={(e) => handleNotesChange(e.target.value)}
                onBlur={() => {
                  isNotesFocusedRef.current = false;
                  flushNotesNow(localNotesRef.current);
                }}
                placeholder="ej. Rejilla limpia, succionando bien, sin ruidos anormales..."
                className="w-full px-3 py-1.5 rounded-xl border border-slate-300 bg-white text-xs text-slate-900 placeholder:text-slate-400 focus:ring-2 focus:ring-blue-500 font-medium"
              />
              {localNotes && (
                <button
                  type="button"
                  onClick={() => flushNotesNow('')}
                  className="text-slate-400 hover:text-rose-600 p-1 rounded-lg hover:bg-slate-200/70"
                  title="Limpiar comentario"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
            {chk.suggestedNotes && chk.suggestedNotes.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                <span className="text-[10px] text-slate-500 font-semibold">Sugeridos:</span>
                {chk.suggestedNotes.map((tag, tIdx) => (
                  <button
                    key={`${chk.id}-tag-${tIdx}-${tag}`}
                    type="button"
                    onClick={() => {
                      const current = localNotesRef.current ? `${localNotesRef.current} | ${tag}` : tag;
                      flushNotesNow(current);
                    }}
                    className="text-[10px] px-2 py-0.5 rounded-md bg-white hover:bg-blue-50 text-slate-700 hover:text-blue-700 font-medium border border-slate-300 transition-colors shadow-2xs cursor-pointer"
                    title={`Añadir "${tag}" a la nota`}
                  >
                    + {tag}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
});

RoundCheckpointCard.displayName = 'RoundCheckpointCard';
