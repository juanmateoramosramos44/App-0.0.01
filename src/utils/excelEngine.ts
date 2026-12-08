import ExcelJS from 'exceljs';
import type {
  CellStyleInfo,
  ExcelMergeRange,
  ExcelSheetImage,
  UploadedDocument,
  UploadedDocumentSheet
} from '../types';

// Standard Office 2013-2024 default theme palette (indices 0..9)
const OFFICE_THEME_COLORS: string[] = [
  '#FFFFFF', // 0: lt1 (Background 1 - White)
  '#000000', // 1: dk1 (Text 1 - Black)
  '#E7E6E6', // 2: lt2 (Background 2)
  '#44546A', // 3: dk2 (Text 2)
  '#4472C4', // 4: accent1
  '#ED7D31', // 5: accent2
  '#A5A5A5', // 6: accent3
  '#FFC000', // 7: accent4
  '#5B9BD5', // 8: accent5
  '#70AD47'  // 9: accent6
];

// Standard Excel legacy indexed palette (indices 0..64)
const INDEXED_COLORS: Record<number, string> = {
  0: '#000000', 1: '#FFFFFF', 2: '#FF0000', 3: '#00FF00', 4: '#0000FF', 5: '#FFFF00', 6: '#FF00FF', 7: '#00FFFF',
  8: '#000000', 9: '#FFFFFF', 10: '#FF0000', 11: '#00FF00', 12: '#0000FF', 13: '#FFFF00', 14: '#FF00FF', 15: '#00FFFF',
  16: '#800000', 17: '#008000', 18: '#000080', 19: '#808000', 20: '#800080', 21: '#008080', 22: '#C0C0C0', 23: '#808080',
  24: '#9999FF', 25: '#993366', 26: '#FFFFCC', 27: '#CCFFFF', 28: '#660066', 29: '#FF8080', 30: '#0066CC', 31: '#CCCCFF',
  32: '#000080', 33: '#FF00FF', 34: '#FFFF00', 35: '#00FFFF', 36: '#800080', 37: '#800000', 38: '#008080', 39: '#0000FF',
  40: '#00CCFF', 41: '#CCFFFF', 42: '#CCFFCC', 43: '#FFFF99', 44: '#99CCFF', 45: '#FF99CC', 46: '#CC99FF', 47: '#FFCC99',
  48: '#3366FF', 49: '#33CCCC', 50: '#99CC00', 51: '#FFCC00', 52: '#FF9900', 53: '#FF6600', 54: '#666699', 55: '#969696',
  56: '#003366', 57: '#339966', 58: '#003300', 59: '#333300', 60: '#993300', 61: '#993366', 62: '#333399', 63: '#333333',
  64: '#000000'
};

function applyTintToHex(hex: string, tint?: number): string {
  if (!tint || Math.abs(tint) < 0.001) return hex;
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return hex;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  const applyChannel = (c: number) => {
    const val = tint < 0 ? c * (1 + tint) : c + (255 - c) * tint;
    return Math.max(0, Math.min(255, Math.round(val)));
  };
  const nr = applyChannel(r).toString(16).padStart(2, '0');
  const ng = applyChannel(g).toString(16).padStart(2, '0');
  const nb = applyChannel(b).toString(16).padStart(2, '0');
  return `#${nr}${ng}${nb}`.toUpperCase();
}

function resolveExcelColor(colorObj: any): string | undefined {
  if (!colorObj || typeof colorObj !== 'object') return undefined;
  if (typeof colorObj.argb === 'string' && colorObj.argb.length >= 6) {
    const clean = colorObj.argb.replace(/^0x/i, '');
    if (clean.length === 8) {
      // Skip completely transparent (alpha === '00') unless non-zero
      if (clean.slice(0, 2) === '00' && clean !== '00000000') {
        return `#${clean.slice(2).toUpperCase()}`;
      }
      if (clean === '00000000') return undefined;
      return `#${clean.slice(2).toUpperCase()}`;
    }
    if (clean.length === 6) return `#${clean.toUpperCase()}`;
  }
  if (typeof colorObj.theme === 'number') {
    const baseHex = OFFICE_THEME_COLORS[colorObj.theme];
    if (baseHex) {
      return applyTintToHex(baseHex, typeof colorObj.tint === 'number' ? colorObj.tint : undefined);
    }
  }
  if (typeof colorObj.indexed === 'number') {
    return INDEXED_COLORS[colorObj.indexed];
  }
  return undefined;
}

function resolveBorderCss(borderSide: any): string | undefined {
  if (!borderSide || !borderSide.style) return undefined;
  const style = String(borderSide.style);
  const color = resolveExcelColor(borderSide.color) || '#CBD5E1';
  if (style === 'medium') return `2px solid ${color}`;
  if (style === 'thick') return `3px solid ${color}`;
  if (style === 'double') return `3px double ${color}`;
  if (style === 'dashed' || style === 'mediumDashed') return `1px dashed ${color}`;
  if (style === 'dotted') return `1px dotted ${color}`;
  return `1px solid ${color}`;
}

function hexToArgb(hex: string): string {
  const clean = hex.replace('#', '').trim();
  if (clean.length === 6) return `FF${clean.toUpperCase()}`;
  if (clean.length === 8) return clean.toUpperCase();
  return 'FF000000';
}

export function getExcelColLetter(index: number): string {
  let letter = '';
  let temp = index;
  while (temp >= 0) {
    letter = String.fromCharCode((temp % 26) + 65) + letter;
    temp = Math.floor(temp / 26) - 1;
  }
  return letter;
}

function parseExcelCellAddress(ref: string): { row: number; col: number } | null {
  const match = /^([A-Z]+)(\d+)$/i.exec(ref.trim());
  if (!match) return null;
  const letters = match[1].toUpperCase();
  const rowNum = parseInt(match[2], 10) - 1;
  let colNum = 0;
  for (let i = 0; i < letters.length; i++) {
    colNum = colNum * 26 + (letters.charCodeAt(i) - 64);
  }
  return { row: rowNum, col: colNum - 1 };
}

function parseMergeString(rangeStr: string): ExcelMergeRange | null {
  const parts = String(rangeStr || '').split(':');
  if (parts.length !== 2) return null;
  const start = parseExcelCellAddress(parts[0]);
  const end = parseExcelCellAddress(parts[1]);
  if (!start || !end) return null;
  return {
    startRow: Math.min(start.row, end.row),
    startCol: Math.min(start.col, end.col),
    endRow: Math.max(start.row, end.row),
    endCol: Math.max(start.col, end.col)
  };
}

export function formatUtcDateValue(val: Date): string {
  const y = val.getUTCFullYear();
  const m = String(val.getUTCMonth() + 1).padStart(2, '0');
  const d = String(val.getUTCDate()).padStart(2, '0');
  const hh = val.getUTCHours();
  const mm = val.getUTCMinutes();
  const ss = val.getUTCSeconds();
  const datePart = `${y}-${m}-${d}`;
  if (hh === 0 && mm === 0 && ss === 0) return datePart;
  const timePart = ss > 0
    ? `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`
    : `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  if (y <= 1900 && (datePart === '1899-12-30' || datePart === '1899-12-31')) {
    return timePart;
  }
  return `${datePart} ${timePart}`;
}

const SHORT_MONTHS_ES_EN = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];

export function excelSerialToUtcDate(serial: number, isDate1904: boolean = false): Date {
  const epochMs = isDate1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  return new Date(epochMs + Math.round(serial * 86400000));
}

export function normalizeSheetJsDateToUtc(d: Date): Date {
  const y = d.getFullYear();
  const mo = d.getMonth();
  const day = d.getDate();
  const hh = d.getHours();
  let mm = d.getMinutes();
  let ss = d.getSeconds();
  // Snap historical LMT / DST timezone drift around midnight (up to 5 min window)
  if (hh === 23 && mm >= 55) {
    return new Date(Date.UTC(y, mo, day, 23, 59, 0) + 60000);
  }
  if (hh === 0 && mm <= 4) {
    mm = 0;
    ss = 0;
  }
  return new Date(Date.UTC(y, mo, day, hh, mm, ss));
}

export function isExcelDateNumFmt(numFmt?: string): boolean {
  if (!numFmt || typeof numFmt !== 'string') return false;
  const cleaned = numFmt
    .split(';')[0]
    .replace(/\[[^\]]*\]/g, '')
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/s+\.0+/gi, 's');
  if (!cleaned || cleaned.toLowerCase() === 'general' || cleaned.includes('@')) return false;
  if (/[#?0]/.test(cleaned)) return false;
  return /[yd]/i.test(cleaned);
}

function formatUtcDateWithNumFmt(val: Date, numFmt?: string): string {
  const y = val.getUTCFullYear();
  const yy = String(y).slice(-2);
  const m = String(val.getUTCMonth() + 1).padStart(2, '0');
  const mNoPad = String(val.getUTCMonth() + 1);
  const d = String(val.getUTCDate()).padStart(2, '0');
  const dNoPad = String(val.getUTCDate());
  const mmm = SHORT_MONTHS_ES_EN[val.getUTCMonth()] || m;
  if (!numFmt || numFmt === 'General') return `${d}/${m}/${y}`;
  const lower = numFmt
    .split(';')[0]
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\\(.)/g, '$1')
    .replace(/"([^"]*)"/g, '$1')
    .toLowerCase();
  const hh = val.getUTCHours();
  const mm = val.getUTCMinutes();
  const ss = val.getUTCSeconds();
  const hasTime = (hh !== 0 || mm !== 0 || ss !== 0) && /h{1,2}:m{1,2}/i.test(lower);
  const timeSuffix = hasTime
    ? ` ${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}${ss > 0 ? `:${String(ss).padStart(2, '0')}` : ''}`
    : '';

  if (y <= 1900 && val.getUTCMonth() === 11 && (val.getUTCDate() === 30 || val.getUTCDate() === 31) && (hh !== 0 || mm !== 0 || ss !== 0)) {
    return ss > 0
      ? `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`
      : `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  }

  if (lower.includes('yyyy-mm-dd')) return `${y}-${m}-${d}${timeSuffix}`;
  if (lower.includes('yyyy/mm/dd')) return `${y}/${m}/${d}${timeSuffix}`;
  if (lower.includes('dd.mm.yyyy')) return `${d}.${m}.${y}${timeSuffix}`;
  if (lower.includes('d.m.yyyy')) return `${dNoPad}.${mNoPad}.${y}${timeSuffix}`;
  if (lower.includes('dd/mm/yyyy')) return `${d}/${m}/${y}${timeSuffix}`;
  if (lower.includes('d/mm/yyyy')) return `${dNoPad}/${m}/${y}${timeSuffix}`;
  if (lower.includes('dd/m/yyyy')) return `${d}/${mNoPad}/${y}${timeSuffix}`;
  if (lower.includes('d/m/yyyy')) return `${dNoPad}/${mNoPad}/${y}${timeSuffix}`;
  if (lower.includes('dd-mm-yyyy')) return `${d}-${m}-${y}${timeSuffix}`;
  if (lower.includes('d-mm-yyyy')) return `${dNoPad}-${m}-${y}${timeSuffix}`;
  if (lower.includes('dd-m-yyyy')) return `${d}-${mNoPad}-${y}${timeSuffix}`;
  if (lower.includes('d-m-yyyy')) return `${dNoPad}-${mNoPad}-${y}${timeSuffix}`;
  if (lower.includes('mm/dd/yyyy')) return `${m}/${d}/${y}${timeSuffix}`;
  if (lower.includes('m/dd/yyyy')) return `${mNoPad}/${d}/${y}${timeSuffix}`;
  if (lower.includes('mm/d/yyyy')) return `${m}/${dNoPad}/${y}${timeSuffix}`;
  if (lower.includes('m/d/yyyy')) return `${mNoPad}/${dNoPad}/${y}${timeSuffix}`;
  if (lower.includes('mm-dd-yyyy')) return `${m}-${d}-${y}${timeSuffix}`;
  if (lower.includes('dd-mmm-yyyy')) return `${d}-${mmm}-${y}${timeSuffix}`;
  if (lower.includes('d-mmm-yyyy')) return `${dNoPad}-${mmm}-${y}${timeSuffix}`;
  if (lower.includes('dd/mmm/yyyy')) return `${d}/${mmm}/${y}${timeSuffix}`;
  if (lower.includes('d/mmm/yyyy')) return `${dNoPad}/${mmm}/${y}${timeSuffix}`;
  if (lower.includes('dd mmm yyyy')) return `${d} ${mmm} ${y}${timeSuffix}`;
  if (lower.includes('dd-mmm-yy') || lower.includes('d-mmm-yy')) return `${d}-${mmm}-${yy}${timeSuffix}`;
  if (lower.includes('dd/mmm/yy') || lower.includes('d/mmm/yy')) return `${d}/${mmm}/${yy}${timeSuffix}`;
  if (lower.includes('mm/dd/yy')) return `${m}/${d}/${yy}${timeSuffix}`;
  if (lower.includes('m/d/yy')) return `${mNoPad}/${dNoPad}/${yy}${timeSuffix}`;
  if (lower.includes('dd/mm/yy')) return `${d}/${m}/${yy}${timeSuffix}`;
  if (lower.includes('d/mm/yy')) return `${dNoPad}/${m}/${yy}${timeSuffix}`;
  if (lower.includes('d/m/yy')) return `${dNoPad}/${mNoPad}/${yy}${timeSuffix}`;
  if (lower.includes('dd-mm-yy')) return `${d}-${m}-${yy}${timeSuffix}`;
  if (lower.includes('d-m-yy')) return `${dNoPad}-${mNoPad}-${yy}${timeSuffix}`;
  return `${d}/${m}/${y}${timeSuffix}`;
}

export function formatNumberWithExcelNumFmt(num: number, numFmt?: string): string | undefined {
  if (typeof num !== 'number' || !isFinite(num) || !numFmt || typeof numFmt !== 'string') {
    return undefined;
  }
  const trimmedFmt = numFmt.trim();
  if (!trimmedFmt || trimmedFmt.toLowerCase() === 'general' || trimmedFmt === '@') {
    return undefined;
  }
  if (isExcelDateNumFmt(trimmedFmt)) {
    return undefined;
  }

  const sections = trimmedFmt.split(';');
  const rawSection =
    num < 0 && sections[1]
      ? sections[1]
      : num === 0 && sections[2]
        ? sections[2]
        : sections[0];
  const sec = rawSection
    .replace(/\[[^\]]*\]/g, '')
    .replace(/_./g, '')
    .replace(/\*./g, '')
    .replace(/\\(.)/g, '$1');

  // If zero section represents dash (accounting style)
  if (num === 0 && sections[2] && sec.includes('-')) {
    const hasCurrencyZero = /[$€£]/.test(sec);
    return hasCurrencyZero ? '$ -' : '-';
  }

  const isNegativeParens = num < 0 && /\([^)]*[#0][^)]*\)/.test(sec);
  const isPercent = sec.includes('%');
  const scaled = isPercent ? num * 100 : num;
  const absScaled = Math.abs(scaled);

  // Extract prefix/suffix currency/literals outside the number skeleton
  const numPatternMatch = /([#0][#0,.]*[#0]|[#0])/.exec(sec);
  if (!numPatternMatch) return undefined;

  const skeleton = numPatternMatch[0];
  const beforeSkeleton = sec.slice(0, numPatternMatch.index).replace(/"/g, '').trim();
  const afterSkeleton = sec.slice(numPatternMatch.index + skeleton.length).replace(/"/g, '').trim();

  // Extract trailing decimal dot/digits count
  const dotIdx = skeleton.lastIndexOf('.');
  const commaIdx = skeleton.lastIndexOf(',');
  const usesCommaDecimal = commaIdx > dotIdx && skeleton.slice(commaIdx + 1).length <= 3 && !skeleton.includes('.');
  const decPart = usesCommaDecimal
    ? skeleton.slice(commaIdx + 1)
    : dotIdx >= 0
      ? skeleton.slice(dotIdx + 1)
      : '';
  const decimals = Math.min(6, (decPart.match(/[0#]/g) || []).length);
  const intPartSkeleton = usesCommaDecimal
    ? skeleton.slice(0, commaIdx)
    : dotIdx >= 0
      ? skeleton.slice(0, dotIdx)
      : skeleton;
  const hasGrouping = intPartSkeleton.includes(',') || (usesCommaDecimal && intPartSkeleton.includes('.'));
  const groupSep = usesCommaDecimal ? '.' : ',';
  const decSep = usesCommaDecimal ? ',' : '.';

  const fixed = absScaled.toFixed(decimals);
  const [rawInt, rawDec] = fixed.split('.');
  const formattedInt = hasGrouping
    ? rawInt.replace(/\B(?=(\d{3})+(?!\d))/g, groupSep)
    : rawInt;
  const numStr = rawDec !== undefined && decimals > 0 ? `${formattedInt}${decSep}${rawDec}` : formattedInt;

  // Clean prefix/suffix signs so negative values don't double-print '-'
  let prefix = beforeSkeleton.replace(/[()]/g, '').trim();
  let suffix = afterSkeleton.replace(/[()]/g, '').trim();

  const hasCurrency = /[$€£]|COP|USD|EUR/i.test(prefix + suffix);
  if (!hasCurrency && !isPercent && !hasGrouping && decimals === 0) {
    return undefined;
  }

  // Normalize clean spacing for currency prefix like "$" or "$ "
  const currencyPrefix = prefix
    ? prefix.replace(/-\s*$/, '').trim()
    : '';
  const currencySuffix = suffix
    ? suffix.replace(/^\s*-/, '').trim()
    : '';

  const assembledCore = `${currencyPrefix ? `${currencyPrefix} ` : ''}${numStr}${currencySuffix ? (currencySuffix === '%' ? '%' : ` ${currencySuffix}`) : ''}`.trim();
  if (isNegativeParens) {
    return `(${assembledCore})`;
  }
  if (num < 0 && !beforeSkeleton.includes('-')) {
    return currencyPrefix ? `${currencyPrefix} -${numStr}${currencySuffix === '%' ? '%' : currencySuffix ? ` ${currencySuffix}` : ''}` : `-${assembledCore}`;
  }
  if (num < 0 && beforeSkeleton.startsWith('-')) {
    return `-${assembledCore.replace(/^-\s*/, '')}`;
  }
  return assembledCore;
}

function parseFlexibleDateToUtcDate(rawVal: string, numFmt?: string): Date | null {
  const trimmed = rawVal.trim();
  const isoMatch = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(trimmed);
  if (isoMatch) {
    const dt = new Date(Date.UTC(
      Number(isoMatch[1]),
      Number(isoMatch[2]) - 1,
      Number(isoMatch[3]),
      isoMatch[4] ? Number(isoMatch[4]) : 0,
      isoMatch[5] ? Number(isoMatch[5]) : 0,
      isoMatch[6] ? Number(isoMatch[6]) : 0
    ));
    return isNaN(dt.getTime()) ? null : dt;
  }
  const ymdSlashMatch = /^(\d{4})[\/](\d{1,2})[\/](\d{1,2})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(trimmed);
  if (ymdSlashMatch) {
    const dt = new Date(Date.UTC(
      Number(ymdSlashMatch[1]),
      Number(ymdSlashMatch[2]) - 1,
      Number(ymdSlashMatch[3]),
      ymdSlashMatch[4] ? Number(ymdSlashMatch[4]) : 0,
      ymdSlashMatch[5] ? Number(ymdSlashMatch[5]) : 0,
      ymdSlashMatch[6] ? Number(ymdSlashMatch[6]) : 0
    ));
    return isNaN(dt.getTime()) ? null : dt;
  }
  if (numFmt && isExcelDateNumFmt(numFmt)) {
    const slashMatch = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(trimmed);
    if (slashMatch) {
      const a = Number(slashMatch[1]);
      const b = Number(slashMatch[2]);
      let y = Number(slashMatch[3]);
      if (y < 100) y += y >= 70 ? 1900 : 2000;
      const isMonthFirst = /m{1,2}[\/\-.]d/i.test(numFmt) && !/d{1,2}[\/\-.]m/i.test(numFmt);
      const day = isMonthFirst ? b : a;
      const month = (isMonthFirst ? a : b) - 1;
      if (month >= 0 && month <= 11 && day >= 1 && day <= 31) {
        const dt = new Date(Date.UTC(
          y,
          month,
          day,
          slashMatch[4] ? Number(slashMatch[4]) : 0,
          slashMatch[5] ? Number(slashMatch[5]) : 0,
          slashMatch[6] ? Number(slashMatch[6]) : 0
        ));
        return isNaN(dt.getTime()) ? null : dt;
      }
    }
    const monthTextMatch = /^(\d{1,2})[\s\-\/]([a-zA-Z]{3,})[\s\-\/](\d{2,4})(?:\s+(\d{1,2}):(\d{2}))?$/.exec(trimmed);
    if (monthTextMatch) {
      const day = Number(monthTextMatch[1]);
      const mText = monthTextMatch[2].slice(0, 3).toLowerCase();
      let y = Number(monthTextMatch[3]);
      if (y < 100) y += y >= 70 ? 1900 : 2000;
      const mMap: Record<string, number> = {
        ene: 0, jan: 0, feb: 1, mar: 2, abr: 3, apr: 3, may: 4, jun: 5,
        jul: 6, ago: 7, aug: 7, sep: 8, oct: 9, nov: 10, dic: 11, dec: 11
      };
      const month = mMap[mText];
      if (month !== undefined && day >= 1 && day <= 31) {
        const dt = new Date(Date.UTC(
          y,
          month,
          day,
          monthTextMatch[4] ? Number(monthTextMatch[4]) : 0,
          monthTextMatch[5] ? Number(monthTextMatch[5]) : 0,
          0
        ));
        return isNaN(dt.getTime()) ? null : dt;
      }
    }
  }
  return null;
}

function extractCellDisplayValue(
  cell: ExcelJS.Cell,
  isDate1904: boolean = false,
  fallbackNumFmt?: string
): {
  value: string | number | boolean | null;
  displayText?: string;
  formula?: string;
} {
  const val: any = cell.value;
  if (val === null || val === undefined) return { value: '' };

  const effectiveNumFmt =
    (typeof cell.numFmt === 'string' && cell.numFmt !== 'General' ? cell.numFmt : '') ||
    (fallbackNumFmt && fallbackNumFmt !== 'General' ? fallbackNumFmt : '');

  if (typeof val === 'number') {
    if (effectiveNumFmt && isExcelDateNumFmt(effectiveNumFmt) && val >= 1 && val < 2958466) {
      const utcDt = excelSerialToUtcDate(val, isDate1904);
      if (!isNaN(utcDt.getTime())) {
        const formatted = formatUtcDateWithNumFmt(utcDt, effectiveNumFmt);
        return {
          value: formatted,
          displayText: formatted
        };
      }
    }
    const rawText = typeof cell.text === 'string' ? cell.text.trim() : '';
    const formattedNum =
      rawText && rawText !== String(val) && !/\[object/i.test(rawText)
        ? rawText
        : formatNumberWithExcelNumFmt(val, effectiveNumFmt);
    return { value: val, displayText: formattedNum };
  }

  if (typeof val === 'string' || typeof val === 'boolean') {
    return { value: val };
  }

  if (val instanceof Date) {
    const formatted = formatUtcDateWithNumFmt(val, effectiveNumFmt || 'dd/mm/yyyy');
    return { value: formatted, displayText: formatted };
  }

  if (typeof val === 'object') {
    if (Array.isArray(val.richText)) {
      return { value: val.richText.map((rt: any) => rt?.text || '').join('') };
    }
    if (typeof val.formula === 'string' || typeof val.sharedFormula === 'string') {
      const res = val.result;
      let display: string | number | boolean | null = '';
      let displayText: string | undefined;
      if (res instanceof Date) {
        const formatted = formatUtcDateWithNumFmt(res, effectiveNumFmt || 'dd/mm/yyyy');
        display = formatted;
        displayText = formatted;
      } else if (typeof res === 'number' && effectiveNumFmt && isExcelDateNumFmt(effectiveNumFmt) && res >= 1 && res < 2958466) {
        const utcDt = excelSerialToUtcDate(res, isDate1904);
        if (!isNaN(utcDt.getTime())) {
          const formatted = formatUtcDateWithNumFmt(utcDt, effectiveNumFmt);
          display = formatted;
          displayText = formatted;
        } else {
          display = res;
        }
      } else if (res && typeof res === 'object' && res.error) {
        display = String(res.error);
      } else if (res !== undefined && res !== null) {
        display = res;
        if (typeof res === 'number') {
          const rawText = typeof cell.text === 'string' ? cell.text.trim() : '';
          displayText =
            rawText && rawText !== String(res) && !/\[object/i.test(rawText)
              ? rawText
              : formatNumberWithExcelNumFmt(res, effectiveNumFmt);
        }
      } else if (cell.text) {
        display = cell.text;
      }
      return {
        value: display,
        displayText,
        formula: val.formula ? `=${val.formula}` : undefined
      };
    }
    if (typeof val.hyperlink === 'string') {
      return { value: val.text || val.hyperlink };
    }
    if (typeof val.text === 'string') {
      return { value: val.text };
    }
    if (val.error) {
      return { value: String(val.error) };
    }
  }

  return { value: cell.text || '' };
}

export function arrayBufferToBase64DataUrl(buffer: ArrayBuffer | Uint8Array, mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...Array.from(chunk));
  }
  return `data:${mime};base64,${btoa(binary)}`;
}

export function base64ToUint8Array(rawBase64: string): Uint8Array {
  const clean = rawBase64.includes(',') ? rawBase64.split(',')[1] : rawBase64;
  const binaryStr = atob(clean);
  const len = binaryStr.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryStr.charCodeAt(i);
  }
  return bytes;
}

const DEFAULT_SHEET_COL_PX = 110;
const DEFAULT_SHEET_ROW_PX = 24;

function getColAnchorPx(colFloat: number, colWidths: number[]): number {
  const whole = Math.max(0, Math.floor(colFloat));
  const frac = Math.max(0, colFloat - whole);
  let px = 0;
  for (let i = 0; i < whole; i++) {
    px += colWidths[i] ?? DEFAULT_SHEET_COL_PX;
  }
  px += frac * (colWidths[whole] ?? DEFAULT_SHEET_COL_PX);
  return px;
}

function getRowAnchorPx(rowFloat: number, rowHeights: Record<number, number>): number {
  const whole = Math.max(0, Math.floor(rowFloat));
  const frac = Math.max(0, rowFloat - whole);
  let px = 0;
  for (let i = 0; i < whole; i++) {
    px += rowHeights[i] ?? DEFAULT_SHEET_ROW_PX;
  }
  px += frac * (rowHeights[whole] ?? DEFAULT_SHEET_ROW_PX);
  return px;
}

function normalizeAnchorCoord(anchor: any, axis: 'col' | 'row'): number {
  if (!anchor || typeof anchor !== 'object') return 0;
  const direct = axis === 'col' ? anchor.col : anchor.row;
  if (typeof direct === 'number' && !isNaN(direct)) return Math.max(0, direct);
  const nativeWhole = axis === 'col' ? anchor.nativeCol : anchor.nativeRow;
  const nativeOff = axis === 'col' ? anchor.nativeColOff : anchor.nativeRowOff;
  const base = typeof nativeWhole === 'number' && !isNaN(nativeWhole) ? nativeWhole : 0;
  const offPx = typeof nativeOff === 'number' && !isNaN(nativeOff) ? nativeOff / 9525 : 0;
  const refPx = axis === 'col' ? DEFAULT_SHEET_COL_PX : DEFAULT_SHEET_ROW_PX;
  return Math.max(0, base + offPx / refPx);
}

function normalizeImageExt(ext?: string): 'png' | 'jpeg' | 'gif' {
  const lower = String(ext || 'png').toLowerCase().replace(/^\./, '');
  if (lower === 'jpg' || lower === 'jpeg') return 'jpeg';
  if (lower === 'gif') return 'gif';
  return 'png';
}

function toBase64ImageDataUrl(buffer: any, ext?: string): string | null {
  if (!buffer) return null;
  try {
    let bytes: Uint8Array;
    if (buffer instanceof Uint8Array) {
      bytes = buffer;
    } else if (buffer instanceof ArrayBuffer) {
      bytes = new Uint8Array(buffer);
    } else if (ArrayBuffer.isView(buffer)) {
      bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    } else if (Array.isArray(buffer.data)) {
      bytes = new Uint8Array(buffer.data);
    } else {
      return null;
    }
    if (bytes.length === 0) return null;
    const safeExt = normalizeImageExt(ext);
    const mime = safeExt === 'jpeg' ? 'image/jpeg' : safeExt === 'gif' ? 'image/gif' : 'image/png';
    return arrayBufferToBase64DataUrl(bytes, mime);
  } catch {
    return null;
  }
}

export async function parseExcelFileToUploadedDocument(
  file: File,
  uploadedBy: string,
  folderId?: string
): Promise<Omit<UploadedDocument, 'id'>> {
  const buffer = await file.arrayBuffer();
  const ext = (file.name.split('.').pop() || '').toLowerCase();

  let workingBuffer: ArrayBuffer = buffer;
  let rawBase64 = '';

  // For legacy .xls or .csv files, upgrade cleanly to .xlsx binary via SheetJS -> ExcelJS preserving cellDates & numFmt uniformly across ALL sheets
  if (ext === 'xls' || ext === 'csv') {
    const XLSX = await import('xlsx');
    const wbLegacy = XLSX.read(buffer, { type: 'array', cellDates: true, cellNF: true, cellStyles: true });
    const convertedWb = new ExcelJS.Workbook();
    const isLegacy1904 = Boolean((wbLegacy.Workbook as any)?.WBProps?.date1904);
    (convertedWb.properties as any).date1904 = isLegacy1904;
    for (const sName of wbLegacy.SheetNames) {
      const wsLegacy = wbLegacy.Sheets[sName];
      const wsNew = convertedWb.addWorksheet((sName || 'Hoja').substring(0, 31));
      const refStr = wsLegacy?.['!ref'];
      if (refStr) {
        const range = XLSX.utils.decode_range(refStr);
        for (let r = range.s.r; r <= range.e.r; r++) {
          const excelRow = wsNew.getRow(r + 1);
          for (let c = range.s.c; c <= range.e.c; c++) {
            const addr = XLSX.utils.encode_cell({ r, c });
            const wsCell = wsLegacy[addr];
            if (!wsCell) continue;
            const targetCell = excelRow.getCell(c + 1);
            const zFmt = typeof wsCell.z === 'string' && wsCell.z !== 'General' ? wsCell.z : undefined;
            if (wsCell.v instanceof Date) {
              targetCell.value = normalizeSheetJsDateToUtc(wsCell.v);
              targetCell.numFmt = zFmt || 'dd/mm/yyyy';
            } else if (wsCell.t === 'n' && typeof wsCell.v === 'number' && zFmt && isExcelDateNumFmt(zFmt)) {
              targetCell.value = excelSerialToUtcDate(wsCell.v, isLegacy1904);
              targetCell.numFmt = zFmt;
            } else if (wsCell.f) {
              targetCell.value = { formula: String(wsCell.f), result: wsCell.v ?? undefined };
              if (zFmt) targetCell.numFmt = zFmt;
            } else {
              targetCell.value = wsCell.v ?? wsCell.w ?? '';
              if (zFmt) targetCell.numFmt = zFmt;
            }
          }
        }
        if (Array.isArray(wsLegacy['!cols'])) {
          wsLegacy['!cols'].forEach((cInfo: any, cIdx: number) => {
            if (cInfo && typeof cInfo.wch === 'number' && cInfo.wch > 0) {
              wsNew.getColumn(cIdx + 1).width = Math.max(8, cInfo.wch + 2);
            }
          });
        }
        if (Array.isArray(wsLegacy['!rows'])) {
          wsLegacy['!rows'].forEach((rInfo: any, rIdx: number) => {
            if (rInfo && typeof rInfo.hpt === 'number' && rInfo.hpt > 0) {
              wsNew.getRow(rIdx + 1).height = Math.max(15, rInfo.hpt);
            }
          });
        }
        if (Array.isArray(wsLegacy['!merges'])) {
          for (const m of wsLegacy['!merges']) {
            try {
              wsNew.mergeCells(m.s.r + 1, m.s.c + 1, m.e.r + 1, m.e.c + 1);
            } catch {}
          }
        }
      }
    }
    const xlsxOut = await convertedWb.xlsx.writeBuffer();
    workingBuffer = xlsxOut as ArrayBuffer;
    rawBase64 = arrayBufferToBase64DataUrl(workingBuffer);
  } else {
    rawBase64 = arrayBufferToBase64DataUrl(workingBuffer);
  }

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(workingBuffer);
  const wbDate1904 = Boolean((workbook.properties as any)?.date1904);

  if (!workbook.worksheets || workbook.worksheets.length === 0) {
    throw new Error('El archivo Excel no contiene hojas de cálculo.');
  }

  const extractedSheets: UploadedDocumentSheet[] = [];
  let maxColsGlobal = 0;
  let totalRowsGlobal = 0;

  for (const ws of workbook.worksheets) {
    const actualRows = Math.max(ws.rowCount || 0, 1);
    let maxColCount = Math.max(ws.columnCount || 0, 1);

    const rawModelMerges: string[] = Array.isArray((ws as any).model?.merges) ? (ws as any).model.merges : [];
    const parsedMerges: ExcelMergeRange[] = [];
    for (const mStr of rawModelMerges) {
      const pm = parseMergeString(String(mStr));
      if (pm) {
        parsedMerges.push(pm);
        if (pm.endCol + 1 > maxColCount) {
          maxColCount = pm.endCol + 1;
        }
      }
    }

    // Check floating/embedded images on this worksheet so logos & pictures expand bounds and are preserved
    const rawWsImages: any[] = typeof (ws as any).getImages === 'function' ? ((ws as any).getImages() || []) : [];
    const imageBoundRowsCols: Array<{ maxRow: number; maxCol: number }> = [];
    for (const imgRef of rawWsImages) {
      const rng = imgRef?.range;
      if (!rng) continue;
      const tlCol = normalizeAnchorCoord(rng.tl, 'col');
      const tlRow = normalizeAnchorCoord(rng.tl, 'row');
      const brCol = rng.br ? normalizeAnchorCoord(rng.br, 'col') : tlCol + 2;
      const brRow = rng.br ? normalizeAnchorCoord(rng.br, 'row') : tlRow + 4;
      imageBoundRowsCols.push({
        maxRow: Math.ceil(Math.max(tlRow, brRow)) + 1,
        maxCol: Math.ceil(Math.max(tlCol, brCol)) + 1
      });
      if (Math.ceil(brCol) + 1 > maxColCount) {
        maxColCount = Math.ceil(brCol) + 1;
      }
    }

    // Clamp overly large trailing empty dimensions (e.g. formatted 1000 blank rows) while keeping all styled/non-empty rows
    let lastNonEmptyRow = 0;
    let lastNonEmptyCol = 0;
    for (let r = 1; r <= actualRows; r++) {
      const row = ws.getRow(r);
      let rowHasAnyContentOrStyle = false;
      for (let c = 1; c <= maxColCount; c++) {
        const cell = row.getCell(c);
        const hasVal = cell.value !== null && cell.value !== undefined && cell.value !== '';
        const hasFill = Boolean(cell.fill && (cell.fill as any).type === 'pattern' && (cell.fill as any).fgColor);
        const hasBorder = Boolean(
          cell.border && (cell.border.top?.style || cell.border.bottom?.style || cell.border.left?.style || cell.border.right?.style)
        );
        const hasNumFmt = Boolean(cell.numFmt && cell.numFmt !== 'General');
        const hasExplicitFontOrAlign = Boolean(
          cell.font?.bold ||
          cell.font?.color ||
          (cell.alignment && (cell.alignment.horizontal || cell.alignment.vertical))
        );
        if (hasVal || hasFill || hasBorder || hasNumFmt || hasExplicitFontOrAlign) {
          rowHasAnyContentOrStyle = true;
          if (c > lastNonEmptyCol) lastNonEmptyCol = c;
        }
      }
      if (rowHasAnyContentOrStyle) lastNonEmptyRow = r;
    }

    for (const m of parsedMerges) {
      if (m.endRow + 1 > lastNonEmptyRow) lastNonEmptyRow = m.endRow + 1;
      if (m.endCol + 1 > lastNonEmptyCol) lastNonEmptyCol = m.endCol + 1;
    }
    for (const ib of imageBoundRowsCols) {
      if (ib.maxRow > lastNonEmptyRow) lastNonEmptyRow = ib.maxRow;
      if (ib.maxCol > lastNonEmptyCol) lastNonEmptyCol = ib.maxCol;
    }

    const finalRowCount = Math.max(lastNonEmptyRow, Math.min(actualRows, 12), 1);
    const finalColCount = Math.max(lastNonEmptyCol, Math.min(maxColCount, 6), 1);
    if (finalColCount > maxColsGlobal) maxColsGlobal = finalColCount;
    totalRowsGlobal += finalRowCount;

    const headers: string[] = [];
    const colWidths: number[] = [];
    for (let c = 1; c <= finalColCount; c++) {
      headers.push(getExcelColLetter(c - 1));
      const colObj = ws.getColumn(c);
      const charWidth = typeof colObj?.width === 'number' && colObj.width > 0 ? colObj.width : 14;
      colWidths.push(Math.max(56, Math.min(540, Math.round(charWidth * 7.8 + 10))));
    }

    const rows: (string | number | boolean | null)[][] = [];
    const rowHeights: Record<number, number> = {};
    const cellStyles: Record<string, CellStyleInfo> = {};
    const cellFormulas: Record<string, string> = {};
    const cellDisplayValues: Record<string, string> = {};

    for (let r = 1; r <= finalRowCount; r++) {
      const excelRow = ws.getRow(r);
      const rIdx = r - 1;
      if (typeof excelRow.height === 'number' && excelRow.height > 0) {
        rowHeights[rIdx] = Math.max(22, Math.round(excelRow.height * 1.333));
      }

      const rowArr: (string | number | boolean | null)[] = [];
      for (let c = 1; c <= finalColCount; c++) {
        const cIdx = c - 1;
        const cell = excelRow.getCell(c);
        const colFallbackFmt = typeof ws.getColumn(c)?.numFmt === 'string' ? ws.getColumn(c).numFmt : undefined;
        const rowFallbackFmt = typeof excelRow.numFmt === 'string' ? excelRow.numFmt : undefined;
        const extracted = extractCellDisplayValue(cell, wbDate1904, rowFallbackFmt || colFallbackFmt);
        rowArr.push(extracted.value);
        if (extracted.formula) {
          cellFormulas[`${rIdx}-${cIdx}`] = extracted.formula;
        }
        if (extracted.displayText) {
          cellDisplayValues[`${rIdx}-${cIdx}`] = extracted.displayText;
        }

        const styleInfo: CellStyleInfo = {};
        let hasStyle = false;

        // Fill
        const fill: any = cell.fill;
        if (fill && fill.type === 'pattern' && fill.pattern !== 'none') {
          const bg = resolveExcelColor(fill.fgColor);
          if (bg) {
            styleInfo.bgColor = bg;
            hasStyle = true;
          }
        }

        // Font
        const font: any = cell.font;
        if (font) {
          const textColor = resolveExcelColor(font.color);
          if (textColor) {
            styleInfo.textColor = textColor;
            hasStyle = true;
          }
          if (font.bold) { styleInfo.bold = true; hasStyle = true; }
          if (font.italic) { styleInfo.italic = true; hasStyle = true; }
          if (font.underline) { styleInfo.underline = true; hasStyle = true; }
          if (font.strike) { styleInfo.strike = true; hasStyle = true; }
          if (typeof font.size === 'number') { styleInfo.fontSize = font.size; hasStyle = true; }
          if (typeof font.name === 'string') { styleInfo.fontFamily = font.name; hasStyle = true; }
        }

        // Alignment
        const align: any = cell.alignment;
        if (align) {
          if (align.horizontal && ['left', 'center', 'right', 'justify'].includes(align.horizontal)) {
            styleInfo.align = align.horizontal;
            hasStyle = true;
          }
          if (align.vertical && ['top', 'middle', 'bottom'].includes(align.vertical)) {
            styleInfo.valign = align.vertical;
            hasStyle = true;
          }
          if (align.wrapText) {
            styleInfo.wrapText = true;
            hasStyle = true;
          }
        }

        // Borders
        const border: any = cell.border;
        if (border) {
          const bt = resolveBorderCss(border.top);
          const br = resolveBorderCss(border.right);
          const bb = resolveBorderCss(border.bottom);
          const bl = resolveBorderCss(border.left);
          if (bt) { styleInfo.borderTop = bt; hasStyle = true; }
          if (br) { styleInfo.borderRight = br; hasStyle = true; }
          if (bb) { styleInfo.borderBottom = bb; hasStyle = true; }
          if (bl) { styleInfo.borderLeft = bl; hasStyle = true; }
        }

        const effectiveCellNumFmt =
          (cell.numFmt && cell.numFmt !== 'General' ? String(cell.numFmt) : '') ||
          (rowFallbackFmt && rowFallbackFmt !== 'General' ? String(rowFallbackFmt) : '') ||
          (colFallbackFmt && colFallbackFmt !== 'General' ? String(colFallbackFmt) : '');

        if (effectiveCellNumFmt) {
          styleInfo.numFmt = effectiveCellNumFmt;
          hasStyle = true;
        } else if (cell.value instanceof Date) {
          styleInfo.numFmt = 'dd/mm/yyyy';
          hasStyle = true;
        }

        if (hasStyle) {
          cellStyles[`${rIdx}-${cIdx}`] = styleInfo;
        }
      }
      rows.push(rowArr);
    }

    // Extract embedded images / company logos into sheet.images with pixel coordinates
    const extractedImages: ExcelSheetImage[] = [];
    for (let imgIdx = 0; imgIdx < rawWsImages.length; imgIdx++) {
      const imgRef = rawWsImages[imgIdx];
      try {
        const media = workbook.getImage(Number(imgRef.imageId));
        if (!media || !media.buffer) continue;
        const extName = normalizeImageExt((media as any).extension);
        const dataUrl = toBase64ImageDataUrl(media.buffer, extName);
        if (!dataUrl) continue;

        const rng = imgRef.range || {};
        const tlCol = normalizeAnchorCoord(rng.tl, 'col');
        const tlRow = normalizeAnchorCoord(rng.tl, 'row');
        const left = Math.max(0, Math.round(getColAnchorPx(tlCol, colWidths)));
        const top = Math.max(0, Math.round(getRowAnchorPx(tlRow, rowHeights)));

        let brCol: number | undefined;
        let brRow: number | undefined;
        let width = 160;
        let height = 80;

        if (rng.br) {
          brCol = normalizeAnchorCoord(rng.br, 'col');
          brRow = normalizeAnchorCoord(rng.br, 'row');
          const brLeft = getColAnchorPx(brCol, colWidths);
          const brTop = getRowAnchorPx(brRow, rowHeights);
          width = Math.max(20, Math.round(brLeft - left));
          height = Math.max(20, Math.round(brTop - top));
        } else if (rng.ext && (rng.ext.width || rng.ext.height)) {
          const rawW = Number(rng.ext.width || 160);
          const rawH = Number(rng.ext.height || 80);
          width = Math.max(20, Math.round(rawW > 5000 ? rawW / 9525 : rawW));
          height = Math.max(20, Math.round(rawH > 5000 ? rawH / 9525 : rawH));
        }

        extractedImages.push({
          id: `img_${extractedSheets.length}_${imgIdx}_${String(imgRef.imageId)}`,
          src: dataUrl,
          extension: extName,
          left,
          top,
          width,
          height,
          tlCol,
          tlRow,
          brCol,
          brRow,
          editAs: rng.editAs ? String(rng.editAs) : undefined
        });
      } catch (imgErr) {
        console.warn('No se pudo extraer una imagen incrustada del Excel:', imgErr);
      }
    }

    const firstView: any = Array.isArray(ws.views) && ws.views[0] ? ws.views[0] : {};

    extractedSheets.push({
      name: ws.name || `Hoja ${extractedSheets.length + 1}`,
      headers,
      rows,
      totalRows: rows.length,
      totalColumns: headers.length,
      colWidths,
      rowHeights,
      merges: parsedMerges,
      cellStyles,
      cellFormulas,
      cellDisplayValues: Object.keys(cellDisplayValues).length > 0 ? cellDisplayValues : undefined,
      images: extractedImages.length > 0 ? extractedImages : undefined,
      isRawGrid: true,
      showGridLines: firstView.showGridLines !== false,
      frozenRows: typeof firstView.ySplit === 'number' ? firstView.ySplit : 0,
      frozenCols: typeof firstView.xSplit === 'number' ? firstView.xSplit : 0
    });
  }

  return {
    name: file.name,
    uploadDate: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    uploadedBy,
    sizeBytes: file.size || workingBuffer.byteLength,
    type: ext === 'csv' ? 'csv' : 'excel',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    originalExtension: ext || 'xlsx',
    sheets: extractedSheets,
    totalRows: totalRowsGlobal,
    totalColumns: maxColsGlobal,
    rawBase64,
    folderId: folderId || undefined
  };
}

const EXTENSION_MIME_MAP: Record<string, string> = {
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

export function inferMimeFromFile(fileName: string, providedMime?: string): string {
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  if (ext && EXTENSION_MIME_MAP[ext]) return EXTENSION_MIME_MAP[ext];
  if (providedMime && !/html|javascript/i.test(providedMime)) return providedMime;
  return 'application/octet-stream';
}

export async function parseUniversalFileToUploadedDocument(
  file: File,
  uploadedBy: string,
  folderId?: string
): Promise<Omit<UploadedDocument, 'id'>> {
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  if (ext === 'xlsx' || ext === 'xls' || ext === 'csv') {
    return parseExcelFileToUploadedDocument(file, uploadedBy, folderId);
  }

  const buffer = await file.arrayBuffer();
  const safeMime = inferMimeFromFile(file.name, file.type);
  const rawBase64 = arrayBufferToBase64DataUrl(buffer, safeMime);
  const nowIso = new Date().toISOString();

  let docType: UploadedDocument['type'] = 'otro';
  if (ext === 'pdf' || safeMime === 'application/pdf') {
    docType = 'pdf';
  } else if (
    ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg'].includes(ext) ||
    /^image\/(png|jpeg|jpg|webp|gif|bmp|svg\+xml)$/i.test(safeMime)
  ) {
    docType = 'image';
  }

  return {
    name: file.name,
    uploadDate: nowIso,
    updatedAt: nowIso,
    uploadedBy,
    sizeBytes: file.size || buffer.byteLength,
    type: docType,
    mimeType: safeMime,
    originalExtension: ext || undefined,
    sheets: [],
    totalRows: 0,
    totalColumns: 0,
    rawBase64,
    folderId: folderId || undefined
  };
}

export async function rebuildWorkbookBase64FromDoc(doc: UploadedDocument): Promise<string> {
  const wb = new ExcelJS.Workbook();
  let loadedFromRaw = false;

  if (doc.rawBase64) {
    try {
      const bytes = base64ToUint8Array(doc.rawBase64);
      await wb.xlsx.load(bytes.buffer as ArrayBuffer);
      loadedFromRaw = wb.worksheets.length > 0;
    } catch (e) {
      console.warn('Could not load rawBase64 into ExcelJS, rebuilding cleanly from sheets:', e);
    }
  }

  if (!loadedFromRaw) {
    wb.creator = doc.uploadedBy || 'Departamento de Ingeniería';
    wb.created = new Date(doc.uploadDate || Date.now());
  }
  wb.modified = new Date();
  const wbDate1904 = Boolean((wb.properties as any)?.date1904);

  const existingNames = new Set(wb.worksheets.map(w => w.name));

  const parseSide = (css?: string): Partial<ExcelJS.Border> | undefined => {
    if (!css) return undefined;
    const hexMatch = /#[0-9A-Fa-f]{6}/.exec(css);
    const style = css.includes('double')
      ? 'double'
      : css.includes('3px')
        ? 'thick'
        : css.includes('2px')
          ? 'medium'
          : css.includes('dashed')
            ? 'dashed'
            : css.includes('dotted')
              ? 'dotted'
              : 'thin';
    return {
      style: style as ExcelJS.BorderStyle,
      color: { argb: hexMatch ? hexToArgb(hexMatch[0]) : 'FF94A3B8' }
    };
  };

  (doc.sheets || []).forEach((sheet, sIdx) => {
    const targetName = (sheet.name || `Hoja ${sIdx + 1}`).substring(0, 31);
    let ws = wb.getWorksheet(targetName) || wb.worksheets[sIdx];
    if (!ws) {
      let uniqueName = targetName;
      let suffix = 1;
      while (existingNames.has(uniqueName)) {
        uniqueName = `${targetName.substring(0, 27)}_${suffix++}`;
      }
      ws = wb.addWorksheet(uniqueName);
      existingNames.add(uniqueName);
    }

    ws.properties.defaultRowHeight = 18;
    ws.properties.defaultColWidth = 14;
    const rowOffset = sheet.isRawGrid ? 1 : 2;
    const frozenRows = sheet.frozenRows || 0;
    const frozenCols = sheet.frozenCols || 0;
    ws.views = [
      {
        showGridLines: sheet.showGridLines !== false,
        ...(frozenRows > 0 || frozenCols > 0
          ? { state: 'frozen', ySplit: frozenRows + (sheet.isRawGrid ? 0 : 1), xSplit: frozenCols }
          : {})
      }
    ];

    // If legacy non-rawGrid sheet, write header row at row 1
    if (!sheet.isRawGrid && Array.isArray(sheet.headers)) {
      const headerRow = ws.getRow(1);
      sheet.headers.forEach((h, cIdx) => {
        const cell = headerRow.getCell(cIdx + 1);
        cell.value = h ?? '';
        cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F766E' } };
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
      });
    }

    // Column widths
    if (Array.isArray(sheet.colWidths)) {
      sheet.colWidths.forEach((px, cIdx) => {
        const col = ws.getColumn(cIdx + 1);
        col.width = Math.max(8, Number(((px - 10) / 7.8).toFixed(2)));
      });
    }

    const sheetRows = sheet.rows || [];
    let styledMaxRow = sheetRows.length - 1;
    let styledMaxCol = (sheet.headers?.length || 1) - 1;
    if (sheet.cellStyles) {
      for (const coord of Object.keys(sheet.cellStyles)) {
        const [rStr, cStr] = coord.split('-');
        const rr = Number(rStr);
        const cc = Number(cStr);
        if (!isNaN(rr) && rr > styledMaxRow) styledMaxRow = rr;
        if (!isNaN(cc) && cc > styledMaxCol) styledMaxCol = cc;
      }
    }

    // Data rows + styles (covering styled empty cells as well)
    const totalRowsToWrite = Math.max(sheetRows.length, styledMaxRow + 1);
    for (let rIdx = 0; rIdx < totalRowsToWrite; rIdx++) {
      const rowArr = sheetRows[rIdx] || [];
      const excelRowNum = rIdx + rowOffset;
      const excelRow = ws.getRow(excelRowNum);
      if (sheet.rowHeights && sheet.rowHeights[rIdx]) {
        excelRow.height = Math.max(15, Number((sheet.rowHeights[rIdx] / 1.333).toFixed(1)));
      }

      const numCols = Math.max(rowArr.length, sheet.headers?.length || 0, styledMaxCol + 1);
      for (let cIdx = 0; cIdx < numCols; cIdx++) {
        const coord = `${rIdx}-${cIdx}`;
        const cell = excelRow.getCell(cIdx + 1);
        const formula = sheet.cellFormulas?.[coord];
        const rawVal = rowArr[cIdx];
        const st = sheet.cellStyles?.[coord];
        const targetNumFmt = st?.numFmt || '';

        const existingExtracted = loadedFromRaw ? extractCellDisplayValue(cell, wbDate1904) : null;
        const existingFormula = existingExtracted?.formula || '';
        const targetFormula = formula || '';
        const existingValStr =
          existingExtracted && existingExtracted.value !== null && existingExtracted.value !== undefined
            ? String(existingExtracted.value)
            : '';
        const targetValStr = rawVal === null || rawVal === undefined ? '' : String(rawVal);
        const existingNumFmt = cell.numFmt && cell.numFmt !== 'General' ? String(cell.numFmt) : '';
        const isCellValueUnchanged =
          loadedFromRaw &&
          existingValStr === targetValStr &&
          existingFormula === targetFormula &&
          existingNumFmt === targetNumFmt;

        if (!isCellValueUnchanged) {
          if (formula && formula.startsWith('=')) {
            cell.value = { formula: formula.slice(1), result: rawVal ?? undefined };
          } else if (typeof rawVal === 'number') {
            if (isExcelDateNumFmt(targetNumFmt) && rawVal >= 1 && rawVal < 2958466) {
              cell.value = excelSerialToUtcDate(rawVal, wbDate1904);
            } else {
              cell.value = rawVal;
            }
          } else if (typeof rawVal === 'string') {
            const trimmed = rawVal.trim();
            const parsedUtcDate =
              (isExcelDateNumFmt(targetNumFmt) || cell.value instanceof Date)
                ? parseFlexibleDateToUtcDate(trimmed, targetNumFmt || 'dd/mm/yyyy')
                : null;
            if (parsedUtcDate) {
              cell.value = parsedUtcDate;
            } else if (
              trimmed !== '' &&
              !/^0\d+/.test(trimmed) &&
              /^-?(0|[1-9]\d*)(\.\d+)?$/.test(trimmed) &&
              !(/^\d{1,3}(\.\d{3})+$/.test(trimmed) && targetNumFmt.includes(',')) &&
              isFinite(Number(trimmed))
            ) {
              cell.value = Number(trimmed);
            } else {
              cell.value = rawVal;
            }
          } else {
            cell.value = rawVal ?? '';
          }
        }

        if (st) {
          if (st.numFmt && cell.numFmt !== st.numFmt) {
            cell.numFmt = st.numFmt;
          }
          if (st.bgColor) {
            cell.fill = {
              type: 'pattern',
              pattern: 'solid',
              fgColor: { argb: hexToArgb(st.bgColor) }
            };
          } else if (loadedFromRaw && doc.sheetsModifiedAfterRaw && cell.fill) {
            cell.fill = { type: 'pattern', pattern: 'none' };
          }
          const hasFontProps = Boolean(
            st.textColor ||
            st.bold !== undefined ||
            st.italic !== undefined ||
            st.underline !== undefined ||
            st.strike !== undefined ||
            st.fontSize ||
            st.fontFamily
          );
          if (hasFontProps) {
            const nextFont: Partial<ExcelJS.Font> = { ...(cell.font || {}) };
            if (st.fontFamily) nextFont.name = st.fontFamily;
            if (st.fontSize) nextFont.size = st.fontSize;
            if (st.bold !== undefined) nextFont.bold = Boolean(st.bold);
            if (st.italic !== undefined) nextFont.italic = Boolean(st.italic);
            if (st.underline !== undefined) nextFont.underline = Boolean(st.underline);
            if (st.strike !== undefined) nextFont.strike = Boolean(st.strike);
            if (st.textColor) nextFont.color = { argb: hexToArgb(st.textColor) };
            cell.font = nextFont;
          }
          const hasAlignProps = Boolean(st.align || st.valign || st.wrapText !== undefined);
          if (hasAlignProps) {
            const nextAlign: Partial<ExcelJS.Alignment> = { ...(cell.alignment || {}) };
            if (st.align !== undefined) nextAlign.horizontal = st.align;
            if (st.valign !== undefined) nextAlign.vertical = st.valign;
            else if (!nextAlign.vertical && !loadedFromRaw) nextAlign.vertical = 'middle';
            if (st.wrapText !== undefined) nextAlign.wrapText = Boolean(st.wrapText);
            cell.alignment = nextAlign;
          }
          if (st.borderTop || st.borderRight || st.borderBottom || st.borderLeft) {
            cell.border = {
              ...(cell.border || {}),
              ...(st.borderTop ? { top: parseSide(st.borderTop) } : {}),
              ...(st.borderRight ? { right: parseSide(st.borderRight) } : {}),
              ...(st.borderBottom ? { bottom: parseSide(st.borderBottom) } : {}),
              ...(st.borderLeft ? { left: parseSide(st.borderLeft) } : {})
            };
          }
        }
      }
    }

    // Apply merges even when loadedFromRaw if edited/created, and replicate outer perimeter borders onto merged cells
    const horizontalMergedOrigins = new Set<string>();
    if (Array.isArray(sheet.merges) && sheet.merges.length > 0) {
      const existingMergesSet = new Set<string>(
        Array.isArray((ws as any).model?.merges) ? (ws as any).model.merges : []
      );
      for (const m of sheet.merges) {
        if (m.endCol > m.startCol) {
          horizontalMergedOrigins.add(`${m.startRow}-${m.startCol}`);
        }
        const r1 = m.startRow + rowOffset;
        const c1 = m.startCol + 1;
        const r2 = m.endRow + rowOffset;
        const c2 = m.endCol + 1;
        const refRange = `${getExcelColLetter(m.startCol)}${r1}:${getExcelColLetter(m.endCol)}${r2}`;
        if (!loadedFromRaw || !existingMergesSet.has(refRange)) {
          try {
            ws.mergeCells(r1, c1, r2, c2);
          } catch {}
        }
        // Replicate master perimeter borders across merged rectangle so Excel desktop never drops right/bottom edges
        const masterSt = sheet.cellStyles?.[`${m.startRow}-${m.startCol}`];
        if (masterSt && (masterSt.borderTop || masterSt.borderRight || masterSt.borderBottom || masterSt.borderLeft)) {
          const topSide = parseSide(masterSt.borderTop);
          const rightSide = parseSide(masterSt.borderRight);
          const bottomSide = parseSide(masterSt.borderBottom);
          const leftSide = parseSide(masterSt.borderLeft);
          for (let mr = r1; mr <= r2; mr++) {
            for (let mc = c1; mc <= c2; mc++) {
              const mCell = ws.getRow(mr).getCell(mc);
              const nextBorder: Partial<ExcelJS.Borders> = { ...(mCell.border || {}) };
              if (mr === r1 && topSide) nextBorder.top = topSide;
              if (mr === r2 && bottomSide) nextBorder.bottom = bottomSide;
              if (mc === c1 && leftSide) nextBorder.left = leftSide;
              if (mc === c2 && rightSide) nextBorder.right = rightSide;
              mCell.border = nextBorder;
              if (masterSt.bgColor && !mCell.fill) {
                mCell.fill = {
                  type: 'pattern',
                  pattern: 'solid',
                  fgColor: { argb: hexToArgb(masterSt.bgColor) }
                };
              }
            }
          }
        }
      }
    }

    // Auto-Fit inteligente por columna: garantiza que textos, fechas y nombres nunca queden cortados ni salgan como ###
    const exportColCount = Math.max(sheet.headers?.length || 0, styledMaxCol + 1, 1);
    for (let cIdx = 0; cIdx < exportColCount; cIdx++) {
      const col = ws.getColumn(cIdx + 1);
      const userWidthChars =
        Array.isArray(sheet.colWidths) && typeof sheet.colWidths[cIdx] === 'number' && sheet.colWidths[cIdx] > 0
          ? Number(((sheet.colWidths[cIdx] - 10) / 7.8).toFixed(2))
          : 0;
      const existingWidthChars = typeof col.width === 'number' && col.width > 0 ? col.width : 0;
      let autoFitChars = !sheet.isRawGrid && sheet.headers?.[cIdx]
        ? String(sheet.headers[cIdx]).length + 4
        : 10;

      for (let rIdx = 0; rIdx < totalRowsToWrite; rIdx++) {
        const coord = `${rIdx}-${cIdx}`;
        if (horizontalMergedOrigins.has(coord)) continue;
        const disp = sheet.cellDisplayValues?.[coord];
        const raw = sheetRows[rIdx]?.[cIdx];
        const cellText = disp !== undefined && disp !== ''
          ? disp
          : raw !== null && raw !== undefined
            ? String(raw)
            : '';
        if (!cellText) continue;
        const st = sheet.cellStyles?.[coord];
        const lines = cellText.split(/\r?\n/);
        const maxLineLen = lines.reduce((m, l) => Math.max(m, l.length), 0);
        const fontFactor = (st?.fontSize && st.fontSize > 11 ? st.fontSize / 11 : 1) * (st?.bold ? 1.08 : 1);
        const needed = Math.ceil(maxLineLen * fontFactor) + 3.5;
        if (needed > autoFitChars) {
          autoFitChars = needed;
        }
      }
      const targetCharWidth = Math.min(68, Math.max(10, userWidthChars, existingWidthChars, autoFitChars));
      col.width = Number(targetCharWidth.toFixed(2));
    }

    // Re-incrustar imágenes / logos cuando la hoja no las tiene aún en el binario base
    const currentWsImages = typeof (ws as any).getImages === 'function' ? ((ws as any).getImages() || []) : [];
    if (currentWsImages.length === 0 && Array.isArray(sheet.images) && sheet.images.length > 0) {
      for (const img of sheet.images) {
        if (!img?.src) continue;
        try {
          const base64Bytes = base64ToUint8Array(img.src);
          const imageId = wb.addImage({
            buffer: base64Bytes as any,
            extension: normalizeImageExt(img.extension)
          });
          const tlCol = typeof img.tlCol === 'number' ? img.tlCol : img.left / DEFAULT_SHEET_COL_PX;
          const tlRow = (typeof img.tlRow === 'number' ? img.tlRow : img.top / DEFAULT_SHEET_ROW_PX) + (rowOffset - 1);
          if (typeof img.brCol === 'number' && typeof img.brRow === 'number') {
            ws.addImage(imageId, {
              tl: { col: tlCol, row: tlRow } as any,
              br: { col: img.brCol, row: img.brRow + (rowOffset - 1) } as any,
              editAs: (img.editAs as any) || 'oneCell'
            });
          } else {
            ws.addImage(imageId, {
              tl: { col: tlCol, row: tlRow } as any,
              ext: { width: Math.max(20, img.width), height: Math.max(20, img.height) }
            });
          }
        } catch (embedErr) {
          console.warn('No se pudo re-incrustar imagen en exportación Excel:', embedErr);
        }
      }
    }
  });

  const outBuf = await wb.xlsx.writeBuffer();
  return arrayBufferToBase64DataUrl(outBuf as ArrayBuffer);
}

export type ExcelTemplateType = 'hoja_vida_equipo' | 'control_mantenimiento' | 'en_blanco';

export async function createExcelDocumentFromTemplate(
  templateType: ExcelTemplateType,
  fileName: string,
  uploadedBy: string,
  folderId?: string
): Promise<Omit<UploadedDocument, 'id'>> {
  const safeFileName = fileName.trim().endsWith('.xlsx') ? fileName.trim() : `${fileName.trim()}.xlsx`;
  const nowStr = new Date().toISOString().split('T')[0];

  let sheets: UploadedDocumentSheet[] = [];

  if (templateType === 'hoja_vida_equipo') {
    const headers = ['A', 'B', 'C', 'D', 'E', 'F'];
    const rows: (string | number)[][] = [
      ['HOJA DE VIDA DE EQUIPO — INGENIERÍA Y MANTENIMIENTO', '', '', '', '', ''],
      ['Código / TAG:', 'EQ-001', 'Fecha Registro:', nowStr, 'Estado:', 'OPERATIVO'],
      ['Nombre del Equipo:', 'Bomba / Equipo Principal', 'Área / Ubicación:', 'Cuarto de Máquinas', 'Criticidad:', 'ALTA'],
      ['Marca:', '', 'Modelo:', '', 'No. Serie:', ''],
      ['Voltaje / Fases:', '220V / 3F / 60Hz', 'Potencia (HP / kW):', '', 'Amperaje Nominal:', ''],
      ['', '', '', '', '', ''],
      ['HISTORIAL DE INTERVENCIONES Y MANTENIMIENTOS', '', '', '', '', ''],
      ['Fecha', 'Tipo de Trabajo', 'Descripción Técnica Realizada', 'Repuestos / Materiales', 'Responsable', 'Observaciones'],
      [nowStr, 'Preventivo', 'Inspección inicial y registro de parámetros nominales', 'N/A', uploadedBy, 'Equipo en óptimas condiciones'],
      ['', '', '', '', '', ''],
      ['', '', '', '', '', ''],
      ['', '', '', '', '', '']
    ];
    const thinBorder = '1px solid #CBD5E1';
    const cellStyles: Record<string, CellStyleInfo> = {};
    // Banner Row 0
    for (let c = 0; c < 6; c++) {
      cellStyles[`0-${c}`] = { bgColor: '#0F172A', textColor: '#FFFFFF', bold: true, fontSize: 13, align: 'center', valign: 'middle', borderTop: thinBorder, borderBottom: thinBorder, borderLeft: thinBorder, borderRight: thinBorder };
    }
    // Metadata rows 1..4
    for (let r = 1; r <= 4; r++) {
      for (let c = 0; c < 6; c++) {
        const isLabel = c % 2 === 0;
        cellStyles[`${r}-${c}`] = {
          bgColor: isLabel ? '#F1F5F9' : '#FFFFFF',
          textColor: '#0F172A',
          bold: isLabel,
          fontSize: 11,
          align: 'left',
          valign: 'middle',
          borderTop: thinBorder, borderBottom: thinBorder, borderLeft: thinBorder, borderRight: thinBorder
        };
      }
    }
    // Sub-banner Row 6
    for (let c = 0; c < 6; c++) {
      cellStyles[`6-${c}`] = { bgColor: '#065F46', textColor: '#FFFFFF', bold: true, fontSize: 11, align: 'center', valign: 'middle', borderTop: thinBorder, borderBottom: thinBorder, borderLeft: thinBorder, borderRight: thinBorder };
    }
    // Table Header Row 7
    for (let c = 0; c < 6; c++) {
      cellStyles[`7-${c}`] = { bgColor: '#D1FAE5', textColor: '#064E3B', bold: true, fontSize: 11, align: 'center', valign: 'middle', borderTop: thinBorder, borderBottom: '2px solid #059669', borderLeft: thinBorder, borderRight: thinBorder };
    }
    // Table rows 8..11
    for (let r = 8; r <= 11; r++) {
      for (let c = 0; c < 6; c++) {
        cellStyles[`${r}-${c}`] = { bgColor: '#FFFFFF', textColor: '#1E293B', fontSize: 11, valign: 'middle', borderTop: thinBorder, borderBottom: thinBorder, borderLeft: thinBorder, borderRight: thinBorder };
      }
    }
    sheets = [{
      name: 'Hoja de Vida',
      headers,
      rows,
      totalRows: rows.length,
      totalColumns: headers.length,
      colWidths: [140, 170, 260, 190, 150, 200],
      rowHeights: { 0: 36, 6: 30, 7: 28 },
      merges: [
        { startRow: 0, startCol: 0, endRow: 0, endCol: 5 },
        { startRow: 6, startCol: 0, endRow: 6, endCol: 5 }
      ],
      cellStyles,
      isRawGrid: true,
      showGridLines: true
    }];
  } else if (templateType === 'control_mantenimiento') {
    const headers = ['A', 'B', 'C', 'D', 'E', 'F'];
    const rows: (string | number)[][] = [
      ['CONTROL DE MANTENIMIENTO E INSPECCIONES DE EQUIPOS', '', '', '', '', ''],
      ['TAG Equipo', 'Nombre del Equipo', 'Ubicación / Área', 'Frecuencia', 'Última Revisión', 'Estado'],
      ['BOM-01', 'Bomba Hidroneumática #1', 'Cuarto de Bombas', 'Mensual', nowStr, 'Óptimo'],
      ['CAL-01', 'Caldera Principal', 'Sala de Calderas', 'Quincenal', nowStr, 'Óptimo'],
      ['', '', '', '', '', ''],
      ['', '', '', '', '', ''],
      ['', '', '', '', '', ''],
      ['', '', '', '', '', '']
    ];
    const thinBorder = '1px solid #CBD5E1';
    const cellStyles: Record<string, CellStyleInfo> = {};
    for (let c = 0; c < 6; c++) {
      cellStyles[`0-${c}`] = { bgColor: '#1E3A8A', textColor: '#FFFFFF', bold: true, fontSize: 12, align: 'center', valign: 'middle', borderTop: thinBorder, borderBottom: thinBorder, borderLeft: thinBorder, borderRight: thinBorder };
      cellStyles[`1-${c}`] = { bgColor: '#DBEAFE', textColor: '#1E3A8A', bold: true, fontSize: 11, align: 'center', valign: 'middle', borderTop: thinBorder, borderBottom: '2px solid #2563EB', borderLeft: thinBorder, borderRight: thinBorder };
    }
    for (let r = 2; r < rows.length; r++) {
      for (let c = 0; c < 6; c++) {
        cellStyles[`${r}-${c}`] = { bgColor: '#FFFFFF', textColor: '#0F172A', fontSize: 11, valign: 'middle', borderTop: thinBorder, borderBottom: thinBorder, borderLeft: thinBorder, borderRight: thinBorder };
      }
    }
    sheets = [{
      name: 'Control Equipos',
      headers,
      rows,
      totalRows: rows.length,
      totalColumns: headers.length,
      colWidths: [130, 220, 190, 130, 140, 130],
      rowHeights: { 0: 34, 1: 28 },
      merges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 5 }],
      cellStyles,
      isRawGrid: true,
      showGridLines: true
    }];
  } else {
    const cols = 8;
    const rowsCount = 15;
    const headers = Array.from({ length: cols }, (_, i) => getExcelColLetter(i));
    const rows = Array.from({ length: rowsCount }, () => Array.from({ length: cols }, () => ''));
    sheets = [{
      name: 'Hoja1',
      headers,
      rows,
      totalRows: rowsCount,
      totalColumns: cols,
      colWidths: Array.from({ length: cols }, () => 135),
      rowHeights: {},
      merges: [],
      cellStyles: {},
      isRawGrid: true,
      showGridLines: true
    }];
  }

  const draftDoc: UploadedDocument = {
    id: `temp-${Date.now()}`,
    name: safeFileName,
    uploadDate: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    uploadedBy,
    sizeBytes: 0,
    type: 'excel',
    sheets,
    totalRows: sheets[0].rows.length,
    totalColumns: sheets[0].headers.length,
    folderId: folderId || undefined
  };

  const rawBase64 = await rebuildWorkbookBase64FromDoc(draftDoc);
  const approxBytes = Math.round((rawBase64.length * 3) / 4);

  return {
    name: safeFileName,
    uploadDate: draftDoc.uploadDate,
    updatedAt: draftDoc.updatedAt,
    uploadedBy,
    sizeBytes: approxBytes,
    type: 'excel',
    sheets,
    totalRows: draftDoc.totalRows,
    totalColumns: draftDoc.totalColumns,
    rawBase64,
    folderId: folderId || undefined
  };
}

// Shared Web Worker instance for off-thread .xlsx serialization
let sharedExcelWorker: Worker | null = null;
let workerReqSeq = 0;

export async function rebuildWorkbookBase64FromDocOffThread(doc: UploadedDocument): Promise<string> {
  if (typeof Worker === 'undefined') {
    return rebuildWorkbookBase64FromDoc(doc);
  }
  try {
    if (!sharedExcelWorker) {
      sharedExcelWorker = new Worker(
        new URL('../workers/excelRebuildWorker.ts', import.meta.url),
        { type: 'module' }
      );
    }
    const worker = sharedExcelWorker;
    const reqId = ++workerReqSeq;
    return await new Promise<string>((resolve) => {
      let settled = false;
      const timeoutId = setTimeout(() => {
        if (!settled) {
          settled = true;
          worker.removeEventListener('message', onMsg);
          rebuildWorkbookBase64FromDoc(doc).then(resolve);
        }
      }, 15000);

      const onMsg = (e: MessageEvent<any>) => {
        if (!e.data || e.data.requestId !== reqId) return;
        if (!settled) {
          settled = true;
          clearTimeout(timeoutId);
          worker.removeEventListener('message', onMsg);
          if (e.data.ok && typeof e.data.rawBase64 === 'string') {
            resolve(e.data.rawBase64);
          } else {
            rebuildWorkbookBase64FromDoc(doc).then(resolve);
          }
        }
      };

      worker.addEventListener('message', onMsg);
      worker.postMessage({ requestId: reqId, doc });
    });
  } catch {
    return rebuildWorkbookBase64FromDoc(doc);
  }
}

export function createSafeDocumentBlobUrl(doc: UploadedDocument): { url: string; mime: string } | null {
  if (!doc.rawBase64) return null;
  const rawMime = (doc.mimeType || inferMimeFromFile(doc.name)).toLowerCase();
  const safePreviewAllowed =
    rawMime === 'application/pdf' ||
    /^image\/(png|jpeg|jpg|webp|gif|bmp)$/i.test(rawMime) ||
    rawMime.startsWith('video/') ||
    rawMime.startsWith('audio/') ||
    (rawMime.startsWith('text/') && !rawMime.includes('html') && !rawMime.includes('javascript')) ||
    rawMime.startsWith('application/json') ||
    rawMime.startsWith('application/xml');
  if (!safePreviewAllowed) return null;
  const bytes = base64ToUint8Array(doc.rawBase64);
  const blob = new Blob([bytes], { type: doc.mimeType || inferMimeFromFile(doc.name) });
  return { url: URL.createObjectURL(blob), mime: rawMime };
}

export async function openDocumentInComputerExcel(doc: UploadedDocument): Promise<void> {
  const isSpreadsheet = doc.type === 'excel' || doc.type === 'csv';
  const hasAnyExt = /\.[a-z0-9]{1,8}$/i.test(doc.name);
  const fallbackExt = doc.originalExtension
    ? `.${doc.originalExtension.replace(/^\./, '')}`
    : isSpreadsheet
      ? '.xlsx'
      : doc.type === 'pdf'
        ? '.pdf'
        : '';
  const safeName = hasAnyExt ? doc.name : `${doc.name}${fallbackExt}`;

  // Ensure exact binary is used (either original preserved rawBase64 or rebuilt with full styles when edited in-app)
  let base64ToUse = doc.rawBase64;
  if (isSpreadsheet && doc.sheetsModifiedAfterRaw) {
    base64ToUse = await rebuildWorkbookBase64FromDocOffThread(doc);
  }
  if (!base64ToUse && doc.id && !doc.sheetsModifiedAfterRaw) {
    try {
      const res = await fetch(`/api/uploaded-documents/${encodeURIComponent(doc.id)}/download?_t=${Date.now()}`, { cache: 'no-store' });
      if (res.ok) {
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = safeName;
        a.rel = 'noopener';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 4000);
        return;
      }
    } catch {}
  }

  if (!base64ToUse && isSpreadsheet) {
    base64ToUse = await rebuildWorkbookBase64FromDocOffThread(doc);
  }
  if (!base64ToUse) {
    throw new Error('No se encontró el binario original del archivo.');
  }

  const bytes = base64ToUint8Array(base64ToUse);
  const mime = doc.mimeType || inferMimeFromFile(safeName);
  const blob = new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safeName;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
