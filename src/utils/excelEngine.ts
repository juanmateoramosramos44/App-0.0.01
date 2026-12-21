import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import * as XLSX from 'xlsx';
import type {
  CellStyleInfo,
  ExcelMergeRange,
  ExcelSheetImage,
  UploadedDocument,
  UploadedDocumentSheet
} from '../types';

// Standard Office 2013-2024 default theme palette (indices 0..11)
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
  '#70AD47', // 9: accent6
  '#0563C1', // 10: hlink
  '#954F72'  // 11: folHlink
];

const THEME_TAG_ORDER = [
  'lt1', 'dk1', 'lt2', 'dk2',
  'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6',
  'hlink', 'folHlink'
] as const;

// Standard Excel legacy indexed palette (indices 0..65)
const INDEXED_COLORS: Record<number, string> = {
  0: '#000000', 1: '#FFFFFF', 2: '#FF0000', 3: '#00FF00', 4: '#0000FF', 5: '#FFFF00', 6: '#FF00FF', 7: '#00FFFF',
  8: '#000000', 9: '#FFFFFF', 10: '#FF0000', 11: '#00FF00', 12: '#0000FF', 13: '#FFFF00', 14: '#FF00FF', 15: '#00FFFF',
  16: '#800000', 17: '#008000', 18: '#000080', 19: '#808000', 20: '#800080', 21: '#008080', 22: '#C0C0C0', 23: '#808080',
  24: '#9999FF', 25: '#993366', 26: '#FFFFCC', 27: '#CCFFFF', 28: '#660066', 29: '#FF8080', 30: '#0066CC', 31: '#CCCCFF',
  32: '#000080', 33: '#FF00FF', 34: '#FFFF00', 35: '#00FFFF', 36: '#800080', 37: '#800000', 38: '#008080', 39: '#0000FF',
  40: '#00CCFF', 41: '#CCFFFF', 42: '#CCFFCC', 43: '#FFFF99', 44: '#99CCFF', 45: '#FF99CC', 46: '#CC99FF', 47: '#FFCC99',
  48: '#3366FF', 49: '#33CCCC', 50: '#99CC00', 51: '#FFCC00', 52: '#FF9900', 53: '#FF6600', 54: '#666699', 55: '#969696',
  56: '#003366', 57: '#339966', 58: '#003300', 59: '#333300', 60: '#993300', 61: '#993366', 62: '#333399', 63: '#333333',
  64: '#000000', 65: '#FFFFFF'
};

const BUILTIN_EXCEL_NUMFMTS: Record<number, string> = {
  0: 'General',
  1: '0',
  2: '0.00',
  3: '#,##0',
  4: '#,##0.00',
  9: '0%',
  10: '0.00%',
  11: '0.00E+00',
  12: '# ?/?',
  13: '# ??/??',
  14: 'mm-dd-yy',
  15: 'd-mmm-yy',
  16: 'd-mmm',
  17: 'mmm-yy',
  18: 'h:mm AM/PM',
  19: 'h:mm:ss AM/PM',
  20: 'h:mm',
  21: 'h:mm:ss',
  22: 'm/d/yy h:mm',
  37: '#,##0 ;(#,##0)',
  38: '#,##0 ;[Red](#,##0)',
  39: '#,##0.00;(#,##0.00)',
  40: '#,##0.00;[Red](#,##0.00)',
  45: 'mm:ss',
  46: '[h]:mm:ss',
  47: 'mmss.0',
  48: '##0.0E+0',
  49: '@'
};

interface WorkbookXlsxMeta {
  themeColors: string[];
  hasCustomFmt14: boolean;
  hasCustomFmt22: boolean;
  sheetCellNumFmtByIdx?: Record<number, Record<string, string>>;
}

function decodeXmlEntities(str: string): string {
  return String(str || '')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/**
 * Extracts actual workbook color scheme from xl/theme/theme1.xml, built-in/custom numFmts from xl/styles.xml,
 * and per-cell numFmt fallback map from xl/worksheets/sheet*.xml using JSZip.
 * Runs identically on both UI thread and Web Workers (no DOMParser).
 */
async function extractWorkbookMetaFromXlsxBuffer(buffer: ArrayBuffer): Promise<WorkbookXlsxMeta> {
  const palette = [...OFFICE_THEME_COLORS];
  let hasCustomFmt14 = false;
  let hasCustomFmt22 = false;
  const sheetCellNumFmtByIdx: Record<number, Record<string, string>> = {};
  try {
    const zip = await JSZip.loadAsync(buffer);
    const themeFile =
      zip.file('xl/theme/theme1.xml') ||
      zip.file(/^xl\/theme\/theme\d+\.xml$/i)[0];
    if (themeFile) {
      const xml = await themeFile.async('string');
      const schemeMatch = /<a:clrScheme\b[^>]*>([\s\S]*?)<\/a:clrScheme>/i.exec(xml);
      const schemeBody = schemeMatch ? schemeMatch[1] : xml;

      THEME_TAG_ORDER.forEach((tag, idx) => {
        const tagRegex = new RegExp(`<a:${tag}\\b[^>]*>([\\s\\S]*?)<\\/a:${tag}>`, 'i');
        const blockMatch = tagRegex.exec(schemeBody);
        if (!blockMatch) return;
        const inner = blockMatch[1];
        const srgb = /<a:srgbClr\b[^>]*\bval=["']([0-9A-Fa-f]{6})["']/i.exec(inner);
        if (srgb) {
          palette[idx] = `#${srgb[1].toUpperCase()}`;
          return;
        }
        const sys = /<a:sysClr\b[^>]*\blastClr=["']([0-9A-Fa-f]{6})["']/i.exec(inner);
        if (sys) {
          palette[idx] = `#${sys[1].toUpperCase()}`;
        }
      });
    }

    const numFmtMap: Record<number, string> = { ...BUILTIN_EXCEL_NUMFMTS };
    const xfIdxToFmt: string[] = [];
    const stylesFile = zip.file('xl/styles.xml');
    if (stylesFile) {
      const stylesXml = await stylesFile.async('string');
      hasCustomFmt14 = /<numFmt\b[^>]*\bnumFmtId=["']14["']/i.test(stylesXml);
      hasCustomFmt22 = /<numFmt\b[^>]*\bnumFmtId=["']22["']/i.test(stylesXml);

      const nfRx = /<numFmt\b([^>]+)\/?>/gi;
      let nfM: RegExpExecArray | null;
      while ((nfM = nfRx.exec(stylesXml)) !== null) {
        const attrs = nfM[1] || '';
        const idM = /\bnumFmtId=["'](\d+)["']/i.exec(attrs);
        const codeM = /\bformatCode=["']([^"']*)["']/i.exec(attrs);
        if (idM && codeM) {
          numFmtMap[Number(idM[1])] = decodeXmlEntities(codeM[1]);
        }
      }

      const cellStyleXfFmtIds: number[] = [];
      const csxBlockM = /<cellStyleXfs\b[^>]*>([\s\S]*?)<\/cellStyleXfs>/i.exec(stylesXml);
      if (csxBlockM) {
        const xfRx = /<xf\b([^>]*)(?:\/>|>[\s\S]*?<\/xf>)/gi;
        let xfM: RegExpExecArray | null;
        while ((xfM = xfRx.exec(csxBlockM[1])) !== null) {
          const idM = /\bnumFmtId=["'](\d+)["']/i.exec(xfM[1] || '');
          cellStyleXfFmtIds.push(idM ? Number(idM[1]) : 0);
        }
      }

      const xfsBlockM = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/i.exec(stylesXml);
      if (xfsBlockM) {
        const xfRx = /<xf\b([^>]*)(?:\/>|>[\s\S]*?<\/xf>)/gi;
        let xfM: RegExpExecArray | null;
        while ((xfM = xfRx.exec(xfsBlockM[1])) !== null) {
          const attrs = xfM[1] || '';
          const idM = /\bnumFmtId=["'](\d+)["']/i.exec(attrs);
          const xfIdM = /\bxfId=["'](\d+)["']/i.exec(attrs);
          const fmtId = idM
            ? Number(idM[1])
            : xfIdM && cellStyleXfFmtIds[Number(xfIdM[1])] !== undefined
              ? cellStyleXfFmtIds[Number(xfIdM[1])]
              : 0;
          xfIdxToFmt.push(numFmtMap[fmtId] || '');
        }
      }
    }

    const wbXmlFile = zip.file('xl/workbook.xml');
    const wbRelsFile = zip.file('xl/_rels/workbook.xml.rels');
    if (wbXmlFile && wbRelsFile && xfIdxToFmt.length > 0) {
      const wbXml = await wbXmlFile.async('string');
      const wbRelsXml = await wbRelsFile.async('string');
      const relMap = new Map<string, string>();
      const relRx = /<Relationship\b([^>]+)\/?>/gi;
      let rm: RegExpExecArray | null;
      while ((rm = relRx.exec(wbRelsXml)) !== null) {
        const attrs = rm[1] || '';
        const idM = /\bId=["']([^"']+)["']/i.exec(attrs);
        const tgtM = /\bTarget=["']([^"']+)["']/i.exec(attrs);
        if (idM && tgtM) relMap.set(idM[1], resolveZipRelativePath('xl', tgtM[1]));
      }
      const sheetRx = /<(?:[a-z0-9_]+:)?sheet\b([^>]+)\/?>/gi;
      let shM: RegExpExecArray | null;
      let sIdx = 0;
      while ((shM = sheetRx.exec(wbXml)) !== null) {
        const rIdM = /\br:id=["']([^"']+)["']/i.exec(shM[1] || '');
        const sheetPath = rIdM && relMap.has(rIdM[1]) ? relMap.get(rIdM[1])! : '';
        if (sheetPath) {
          const sheetFile = zip.file(sheetPath);
          if (sheetFile) {
            const sXml = await sheetFile.async('string');
            const map: Record<string, string> = {};
            const cellRx = /<c\b([^>]*?)(?:\/>|>)/gi;
            let cm: RegExpExecArray | null;
            while ((cm = cellRx.exec(sXml)) !== null) {
              const attrs = cm[1] || '';
              const rM = /\br=["']([A-Z]+\d+)["']/i.exec(attrs);
              if (!rM) continue;
              const sM = /\bs=["'](\d+)["']/i.exec(attrs);
              const tM = /\bt=["']([^"']+)["']/i.exec(attrs);
              let fmt = sM ? (xfIdxToFmt[Number(sM[1])] || '') : '';
              if (!fmt && tM?.[1] === 'd') {
                fmt = 'dd/mm/yyyy';
              }
              if (fmt && fmt !== 'General') {
                const pos = parseExcelCellAddress(rM[1]);
                if (pos) {
                  map[`${pos.row}-${pos.col}`] = fmt;
                }
              }
            }
            if (Object.keys(map).length > 0) {
              sheetCellNumFmtByIdx[sIdx] = map;
            }
          }
        }
        sIdx++;
      }
    }
  } catch {
    // Keep standard Office default palette
  }
  return { themeColors: palette, hasCustomFmt14, hasCustomFmt22, sheetCellNumFmtByIdx };
}

async function extractThemeColorsFromXlsxBuffer(buffer: ArrayBuffer): Promise<string[]> {
  const meta = await extractWorkbookMetaFromXlsxBuffer(buffer);
  return meta.themeColors;
}

/**
 * Official OpenXML luminance tint formula in HLS color space (§18.8.3):
 * tint < 0 -> L * (1 + tint)
 * tint > 0 -> L * (1 - tint) + tint
 */
function applyTintToHex(hex: string, tint?: number): string {
  if (typeof tint !== 'number' || isNaN(tint) || Math.abs(tint) < 0.0005) return hex;
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return hex;

  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;

  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  let l = (max + min) / 2;

  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r:
        h = (g - b) / d + (g < b ? 6 : 0);
        break;
      case g:
        h = (b - r) / d + 2;
        break;
      default:
        h = (r - g) / d + 4;
        break;
    }
    h /= 6;
  }

  l = tint < 0 ? l * (1 + tint) : l * (1 - tint) + tint;
  l = Math.max(0, Math.min(1, l));

  let nr: number;
  let ng: number;
  let nb: number;
  if (s === 0) {
    nr = ng = nb = l;
  } else {
    const hue2rgb = (p: number, q: number, t: number) => {
      let tt = t;
      if (tt < 0) tt += 1;
      if (tt > 1) tt -= 1;
      if (tt < 1 / 6) return p + (q - p) * 6 * tt;
      if (tt < 1 / 2) return q;
      if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
      return p;
    };
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    nr = hue2rgb(p, q, h + 1 / 3);
    ng = hue2rgb(p, q, h);
    nb = hue2rgb(p, q, h - 1 / 3);
  }

  const toHex = (c: number) => Math.max(0, Math.min(255, Math.round(c * 255))).toString(16).padStart(2, '0');
  return `#${toHex(nr)}${toHex(ng)}${toHex(nb)}`.toUpperCase();
}

function resolveExcelColor(
  colorObj: any,
  themeColors: string[] = OFFICE_THEME_COLORS,
  context: 'fill' | 'font' | 'border' | 'tab' = 'font'
): string | undefined {
  if (!colorObj || typeof colorObj !== 'object') return undefined;
  if (typeof colorObj.argb === 'string' && colorObj.argb.length >= 6) {
    const clean = colorObj.argb.replace(/^0x/i, '');
    if (clean.length === 8) {
      if (clean === '00000000') return undefined;
      return `#${clean.slice(2).toUpperCase()}`;
    }
    if (clean.length === 6) return `#${clean.toUpperCase()}`;
  }
  if (typeof colorObj.theme === 'number') {
    const baseHex = themeColors[colorObj.theme] ?? OFFICE_THEME_COLORS[colorObj.theme];
    if (baseHex) {
      return applyTintToHex(baseHex, typeof colorObj.tint === 'number' ? colorObj.tint : undefined);
    }
  }
  if (typeof colorObj.indexed === 'number') {
    if (colorObj.indexed === 64) {
      return context === 'fill' ? undefined : '#000000';
    }
    return INDEXED_COLORS[colorObj.indexed];
  }
  return undefined;
}

function resolveBorderCss(borderSide: any, themeColors: string[] = OFFICE_THEME_COLORS): string | undefined {
  if (!borderSide || !borderSide.style) return undefined;
  const style = String(borderSide.style);
  const color = resolveExcelColor(borderSide.color, themeColors, 'border') || '#CBD5E1';
  if (style === 'medium') return `2px solid ${color}`;
  if (style === 'thick') return `3px solid ${color}`;
  if (style === 'double') return `3px double ${color}`;
  if (style === 'dashed' || style === 'mediumDashed') return `1px dashed ${color}`;
  if (style === 'dotted') return `1px dotted ${color}`;
  return `1px solid ${color}`;
}

function hexToArgb(colorStr: string): string {
  const trimmed = String(colorStr || '').trim();
  if (!trimmed) return 'FF000000';
  const rgbMatch = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([0-9.]+))?\s*\)$/i.exec(trimmed);
  if (rgbMatch) {
    const toHex = (nStr: string) =>
      Math.max(0, Math.min(255, Number(nStr)))
        .toString(16)
        .padStart(2, '0')
        .toUpperCase();
    return `FF${toHex(rgbMatch[1])}${toHex(rgbMatch[2])}${toHex(rgbMatch[3])}`;
  }
  const clean = trimmed.replace(/^#/g, '').replace(/^0x/i, '').trim();
  if (/^[0-9A-Fa-f]{3}$/.test(clean)) {
    return `FF${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`.toUpperCase();
  }
  if (/^[0-9A-Fa-f]{6}$/.test(clean)) return `FF${clean.toUpperCase()}`;
  if (/^[0-9A-Fa-f]{8}$/.test(clean)) return clean.toUpperCase();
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

export function colLetterToNumber(colLetters: string): number {
  const clean = String(colLetters || '').trim().toUpperCase();
  if (!/^[A-Z]+$/.test(clean)) return -1;
  let colNum = 0;
  for (let i = 0; i < clean.length; i++) {
    colNum = colNum * 26 + (clean.charCodeAt(i) - 64);
  }
  const zeroBased = colNum - 1;
  return Number.isFinite(zeroBased) && zeroBased >= 0 ? zeroBased : -1;
}

export function parseExcelCellAddress(ref: string): { row: number; col: number } | null {
  const match = /^([A-Z]+)(\d+)$/i.exec(String(ref || '').trim());
  if (!match) return null;
  const col = colLetterToNumber(match[1]);
  const rawRow = parseInt(match[2], 10);
  if (!Number.isFinite(rawRow) || rawRow < 1 || col < 0) return null;
  return { row: rawRow - 1, col };
}

export function parseRange(rangeStr: string): ExcelMergeRange | null {
  const parts = String(rangeStr || '').split(':');
  if (parts.length !== 2) return null;
  const start = parseExcelCellAddress(parts[0]);
  const end = parseExcelCellAddress(parts[1]);
  if (!start || !end) return null;
  if (
    !Number.isFinite(start.row) ||
    !Number.isFinite(start.col) ||
    !Number.isFinite(end.row) ||
    !Number.isFinite(end.col)
  ) {
    return null;
  }
  return {
    startRow: Math.min(start.row, end.row),
    startCol: Math.min(start.col, end.col),
    endRow: Math.max(start.row, end.row),
    endCol: Math.max(start.col, end.col)
  };
}

function parseMergeString(rangeStr: string): ExcelMergeRange | null {
  return parseRange(rangeStr);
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
const FULL_MONTHS_ES = [
  'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
  'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'
];
const FULL_WEEKDAYS_ES = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const SHORT_WEEKDAYS_ES = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];

function normalizeBuiltInExcelNumFmt(
  fmt?: string,
  meta?: Pick<WorkbookXlsxMeta, 'hasCustomFmt14' | 'hasCustomFmt22'>
): string {
  if (!fmt || fmt === 'General') return '';
  if (!meta?.hasCustomFmt14 && fmt === 'mm-dd-yy') return 'dd/mm/yyyy';
  if (!meta?.hasCustomFmt22 && (fmt === 'm/d/yy "h":mm' || fmt === 'm/d/yy h:mm')) return 'dd/mm/yyyy h:mm';
  return fmt;
}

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

function snapUtcDateDrift(val: Date): Date {
  if (isNaN(val.getTime())) return val;
  return new Date(Math.round(val.getTime() / 1000) * 1000);
}

export function isExcelDateNumFmt(numFmt?: string): boolean {
  if (!numFmt || typeof numFmt !== 'string') return false;
  const primary = numFmt.split(';')[0] || '';
  if (/\[\$-F800\]|\[\$-F400\]/i.test(primary)) return true;
  const cleaned = primary
    .replace(/\[(?!h|m|s\])[^\]]*\]/gi, '')
    .replace(/"[^"]*"/g, '')
    .replace(/_./g, '')
    .replace(/\*./g, '')
    .replace(/\\./g, '')
    .replace(/s+\.0+/gi, 's')
    .replace(/\baaaa\b/gi, 'yyyy')
    .replace(/\baa\b/gi, 'yy')
    .replace(/\beeee\b/gi, 'dddd')
    .replace(/\beee\b/gi, 'ddd')
    .trim();
  if (!cleaned || cleaned.toLowerCase() === 'general') return false;
  if (cleaned === '@' || (!/[ydh]/i.test(cleaned) && cleaned.includes('@'))) return false;
  if (/[#?0]/.test(cleaned)) return false;
  if (/[yd]/i.test(cleaned)) return true;
  return /h{1,2}:m{1,2}|m{1,2}:s{1,2}|\b(am\/pm|a\/p)\b/i.test(cleaned);
}

function stripQuotedAndBracketsFromFmt(numFmt: string): string {
  return String(numFmt || '')
    .split(';')[0]
    .replace(/\[(?!h|m|s\])[^\]]*\]/gi, '')
    .replace(/"[^"]*"/g, ' ')
    .replace(/_./g, ' ')
    .replace(/\*./g, ' ')
    .replace(/\\./g, ' ')
    .replace(/\baaaa\b/gi, 'yyyy')
    .replace(/\baa\b/gi, 'yy')
    .replace(/\beeee\b/gi, 'dddd')
    .replace(/\beee\b/gi, 'ddd');
}

export function isTimeOnlyNumFmt(numFmt?: string): boolean {
  if (!numFmt || typeof numFmt !== 'string') return false;
  const primary = numFmt.split(';')[0] || '';
  if (/\[\$-F400\]/i.test(primary)) return true;
  const cleaned = stripQuotedAndBracketsFromFmt(numFmt).replace(/s+\.0+/gi, 's').trim();
  if (!cleaned || cleaned.toLowerCase() === 'general') return false;
  if (cleaned === '@' || (!/[h]/i.test(cleaned) && cleaned.includes('@'))) return false;
  if (/[#?0]/.test(cleaned)) return false;
  if (/[yd]/i.test(cleaned)) return false;
  return /h{1,2}:m{1,2}|m{1,2}:s{1,2}|\b(am\/pm|a\/p)\b/i.test(cleaned);
}

function utcDateToExcelSerial(val: Date, isDate1904: boolean = false): number {
  const epochMs = isDate1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  return (val.getTime() - epochMs) / 86400000;
}

function sanitizeNumFmtForSsf(numFmt: string): string {
  return String(numFmt || '')
    // Convert OOXML locale currency brackets like [$$-240A] or [$COP-409] into literal currency tokens that SSF.format understands cleanly
    .replace(/\[\$([^\]-]+)(?:-[^\]]*)?\]/g, (_m, sym) => (sym ? `"${sym === '$' ? '$' : `${sym} `}"` : '"$"'))
    .replace(/\[[^\]]*\]/g, (bracket) => (/^\[(h+|m+|s+)\]$/i.test(bracket) ? bracket : ''));
}

export function formatUtcDateWithNumFmt(rawVal: Date, numFmt?: string): string {
  const val = snapUtcDateDrift(rawVal);
  const y = val.getUTCFullYear();
  const yy = String(y).slice(-2);
  const m = String(val.getUTCMonth() + 1).padStart(2, '0');
  const mNoPad = String(val.getUTCMonth() + 1);
  const d = String(val.getUTCDate()).padStart(2, '0');
  const dNoPad = String(val.getUTCDate());
  const mmm = SHORT_MONTHS_ES_EN[val.getUTCMonth()] || m;
  const mmmm = FULL_MONTHS_ES[val.getUTCMonth()] || mmm;
  const dddd = FULL_WEEKDAYS_ES[val.getUTCDay()] || '';
  const ddd = SHORT_WEEKDAYS_ES[val.getUTCDay()] || '';
  const hh = val.getUTCHours();
  const mm = val.getUTCMinutes();
  const ss = val.getUTCSeconds();
  const hasNonZeroClock = hh !== 0 || mm !== 0 || ss !== 0;

  if (!numFmt || numFmt === 'General') {
    const isEpochOnlyTime =
      y <= 1900 &&
      val.getUTCMonth() === 11 &&
      (val.getUTCDate() === 30 || val.getUTCDate() === 31);
    if (isEpochOnlyTime) {
      return hasNonZeroClock
        ? `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`
        : '';
    }
    return `${d}/${m}/${y}`;
  }

  if (/\[\$-F800\]/i.test(numFmt)) {
    return `${dddd}, ${dNoPad} de ${mmmm} de ${y}`;
  }
  if (/\[\$-F400\]/i.test(numFmt)) {
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
  }

  const primaryCleanTokens = stripQuotedAndBracketsFromFmt(numFmt).toLowerCase();
  const lower = numFmt
    .split(';')[0]
    .replace(/\[[^\]]*\]/g, '')
    .replace(/_./g, '')
    .replace(/\*./g, '')
    .replace(/\\(.)/g, '$1')
    .replace(/"([^"]*)"/g, '$1')
    .toLowerCase()
    .replace(/\baaaa\b/gi, 'yyyy')
    .replace(/\baa\b/gi, 'yy')
    .replace(/\beeee\b/gi, 'dddd')
    .replace(/\beee\b/gi, 'ddd')
    .trim();
  const wantsAmPm = /\b(am\/pm|a\/p)\b/i.test(primaryCleanTokens);
  const wantsSeconds = /:s{1,2}/i.test(primaryCleanTokens) || ss > 0;
  const formatClock = () => {
    const hVal = wantsAmPm ? (hh % 12 || 12) : hh;
    const hPad = /hh/i.test(primaryCleanTokens) ? String(hVal).padStart(2, '0') : String(hVal);
    const core = `${hPad}:${String(mm).padStart(2, '0')}${wantsSeconds ? `:${String(ss).padStart(2, '0')}` : ''}`;
    return wantsAmPm ? `${core} ${hh >= 12 ? 'PM' : 'AM'}` : core;
  };

  const hasDateTokens = /(y|d|m{3,}|m+\s*[\/.\-]|\s*[\/.\-]\s*m+)/i.test(primaryCleanTokens);
  const hasExplicitTimeTokens = /h{1,2}:m{1,2}|m{1,2}:s{1,2}|\b(am\/pm|a\/p)\b/i.test(primaryCleanTokens);
  const isEpochOnlyTime =
    y <= 1900 &&
    val.getUTCMonth() === 11 &&
    (val.getUTCDate() === 30 || val.getUTCDate() === 31);

  if (isTimeOnlyNumFmt(numFmt)) {
    return formatClock();
  }
  if (isEpochOnlyTime) {
    if (!hasExplicitTimeTokens && !hasNonZeroClock) {
      return '';
    }
    return hasExplicitTimeTokens ? formatClock() : '';
  }

  // Strictly extract ONLY Year/Month/Day unless numFmt explicitly calls for time AND the cell actually carries non-zero clock hours/minutes/seconds
  const hasTime = hasExplicitTimeTokens && hasNonZeroClock;
  const timeSuffix = hasTime ? ` ${formatClock()}` : '';

  if (lower.includes('yyyy-mm-dd')) return `${y}-${m}-${d}${timeSuffix}`;
  if (lower.includes('yyyy-m-d')) return `${y}-${mNoPad}-${dNoPad}${timeSuffix}`;
  if (lower.includes('yyyy/mm/dd')) return `${y}/${m}/${d}${timeSuffix}`;
  if (lower.includes('yyyy/m/d')) return `${y}/${mNoPad}/${dNoPad}${timeSuffix}`;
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
  if (lower.includes('dd-mmm') || lower.includes('d-mmm')) return `${d}-${mmm}${timeSuffix}`;
  if (lower.includes('dd/mmm') || lower.includes('d/mmm')) return `${d}/${mmm}${timeSuffix}`;
  if (lower.includes('mmmm-yyyy')) return `${mmmm}-${y}`;
  if (lower.includes('mmmm yyyy')) return `${mmmm} ${y}`;
  if (lower.includes('mmmm-yy')) return `${mmmm}-${yy}`;
  if (lower.includes('mmm-yyyy')) return `${mmm}-${y}`;
  if (lower.includes('mmm yyyy')) return `${mmm} ${y}`;
  if (lower.includes('mmm-yy')) return `${mmm}-${yy}`;
  if (lower.includes('dddd') && lower.includes('mmmm')) {
    return `${dddd}, ${dNoPad} de ${mmmm} de ${y}${timeSuffix}`;
  }
  if (lower.includes('ddd') && lower.includes('mmm')) {
    return `${ddd}, ${dNoPad} ${mmm} ${y}${timeSuffix}`;
  }
  if (lower.includes('mmmm') && lower.includes('d')) {
    return `${dNoPad} de ${mmmm} de ${y}${timeSuffix}`;
  }
  if (lower.includes('mm/dd/yy')) return `${m}/${d}/${yy}${timeSuffix}`;
  if (lower.includes('m/d/yy')) return `${mNoPad}/${dNoPad}/${yy}${timeSuffix}`;
  if (lower.includes('dd/mm/yy')) return `${d}/${m}/${yy}${timeSuffix}`;
  if (lower.includes('d/mm/yy')) return `${dNoPad}/${m}/${yy}${timeSuffix}`;
  if (lower.includes('d/m/yy')) return `${dNoPad}/${mNoPad}/${yy}${timeSuffix}`;
  if (lower.includes('dd-mm-yy')) return `${d}-${m}-${yy}${timeSuffix}`;
  if (lower.includes('d-mm-yy')) return `${dNoPad}-${m}-${yy}${timeSuffix}`;
  if (lower.includes('d-m-yy')) return `${dNoPad}-${mNoPad}-${yy}${timeSuffix}`;
  if (!primaryCleanTokens.includes('y') && lower.includes('dd/mm')) return `${d}/${m}${timeSuffix}`;
  if (!primaryCleanTokens.includes('y') && lower.includes('d/m')) return `${dNoPad}/${mNoPad}${timeSuffix}`;
  if (!primaryCleanTokens.includes('y') && lower.includes('dd-mm')) return `${d}-${m}${timeSuffix}`;
  if (!primaryCleanTokens.includes('y') && lower.includes('d-m')) return `${dNoPad}-${mNoPad}${timeSuffix}`;

  try {
    const ssfFmt = sanitizeNumFmtForSsf(
      numFmt
        .split(';')[0]
        .replace(/_./g, '')
        .replace(/\*./g, '')
        .replace(/\baaaa\b/gi, 'yyyy')
        .replace(/\baa\b/gi, 'yy')
        .replace(/\beeee\b/gi, 'dddd')
        .replace(/\beee\b/gi, 'ddd')
    );
    const serial = utcDateToExcelSerial(val, false);
    if (Number.isFinite(serial)) {
      const ssfFormatted = XLSX.SSF.format(ssfFmt, serial);
      const trimmedSsf = ssfFormatted && typeof ssfFormatted === 'string' ? ssfFormatted.trim() : '';
      const isArtifactShortClock =
        hasDateTokens &&
        (/^(?:0|00|12)$/.test(trimmedSsf) || /^(?:00|12):00(?::00)?(?:\s*AM)?$/i.test(trimmedSsf));
      if (trimmedSsf && !isArtifactShortClock) return trimmedSsf;
    }
  } catch {}
  return `${d}/${m}/${y}${timeSuffix}`;
}

export function formatNumberWithExcelNumFmt(num: number, numFmt?: string): string | undefined {
  if (typeof num !== 'number' || !Number.isFinite(num) || !numFmt || typeof numFmt !== 'string') {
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
    // Extract currency symbols from OOXML currency tokens like [$COP], [$$-409], [$€-2], [$£-809] before stripping condition/locale brackets
    .replace(/\[\$([^\]-]+)(?:-[^\]]*)?\]/g, (_m, sym) => (sym ? `${sym} ` : ''))
    .replace(/\[[^\]]*\]/g, '')
    .replace(/_./g, '')
    .replace(/\*./g, '')
    .replace(/\\(.)/g, '$1');

  // If zero section represents dash (accounting style)
  if (num === 0 && sections[2] && sec.includes('-')) {
    const currencyMatch = /([$€£]|COP|USD|EUR)/i.exec(sec);
    return currencyMatch ? `${currencyMatch[1]} -` : '-';
  }

  const isNegativeParens = num < 0 && /\([^)]*[#0][^)]*\)/.test(sec);
  const isPercent = sec.includes('%');
  const scaled = isPercent ? num * 100 : num;
  const absScaled = Math.abs(scaled);

  // Extract prefix/suffix currency/literals outside the number skeleton
  const numPatternMatch = /([#0][#0,.]*[#0]|[#0])/.exec(sec);
  if (!numPatternMatch) {
    try {
      const fallbackSsf = XLSX.SSF.format(sanitizeNumFmtForSsf(trimmedFmt), num);
      return fallbackSsf ? String(fallbackSsf).trim() : undefined;
    } catch {
      return undefined;
    }
  }

  const skeleton = numPatternMatch[0];
  const beforeSkeleton = sec.slice(0, numPatternMatch.index).replace(/"/g, '').trim();
  const afterSkeleton = sec.slice(numPatternMatch.index + skeleton.length).replace(/"/g, '').trim();

  // Handle both US (#,##0.00) and European/Colombian (#.##0,00) decimal/group skeletons
  const dotIdx = skeleton.lastIndexOf('.');
  const commaIdx = skeleton.lastIndexOf(',');
  const trailingAfterComma = commaIdx >= 0 ? skeleton.slice(commaIdx + 1) : '';
  const usesCommaDecimal =
    commaIdx > dotIdx &&
    (dotIdx >= 0 ||
      (trailingAfterComma.length > 0 && trailingAfterComma.length <= 2) ||
      (/^0+$/.test(trailingAfterComma) && trailingAfterComma.length <= 4));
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

  const prefix = beforeSkeleton.replace(/[()]/g, '').trim();
  const suffix = afterSkeleton.replace(/[()]/g, '').trim();

  const hasCurrency = /[$€£]|COP|USD|EUR/i.test(prefix + suffix);
  if (!hasCurrency && !isPercent && !hasGrouping && decimals === 0) {
    try {
      const ssfOut = XLSX.SSF.format(sanitizeNumFmtForSsf(trimmedFmt), num);
      const cleanSsf = ssfOut ? String(ssfOut).trim() : '';
      return cleanSsf && cleanSsf !== String(num) ? cleanSsf : undefined;
    } catch {
      return undefined;
    }
  }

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

function isExplicitDateInputString(rawVal: string): boolean {
  const trimmed = rawVal.trim();
  if (!trimmed) return false;
  return (
    /^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?$/.test(trimmed) ||
    /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?$/.test(trimmed) ||
    /^(\d{1,2})[\s\-\/]([a-zA-Z]{3,})[\s\-\/](\d{2,4})(?:\s+\d{1,2}:\d{2})?$/.test(trimmed)
  );
}

function parseTimeOnlyToUtcDate(rawVal: string): Date | null {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?$/i.exec(rawVal.trim());
  if (!m) return null;
  let hh = Number(m[1]);
  const mm = Number(m[2]);
  const ss = m[3] ? Number(m[3]) : 0;
  const ampm = m[4] ? m[4].toUpperCase() : '';
  if (mm < 0 || mm > 59 || ss < 0 || ss > 59) return null;
  if (ampm) {
    if (hh < 1 || hh > 12) return null;
    if (ampm === 'AM' && hh === 12) hh = 0;
    else if (ampm === 'PM' && hh < 12) hh += 12;
  } else if (hh < 0 || hh > 23) {
    return null;
  }
  return new Date(Date.UTC(1899, 11, 30, hh, mm, ss));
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
  const slashMatch = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(trimmed);
  if (slashMatch) {
    const a = Number(slashMatch[1]);
    const b = Number(slashMatch[2]);
    let y = Number(slashMatch[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    const fmtIsMonthFirst = Boolean(numFmt && /m{1,2}[\/\-.]d/i.test(numFmt) && !/d{1,2}[\/\-.]m/i.test(numFmt));
    const inferredMonthFirst = fmtIsMonthFirst || (b > 12 && a >= 1 && a <= 12);
    const day = inferredMonthFirst ? b : a;
    const month = (inferredMonthFirst ? a : b) - 1;
    if (y >= 1900 && y <= 2150 && month >= 0 && month <= 11 && day >= 1 && day <= 31) {
      const dt = new Date(Date.UTC(
        y,
        month,
        day,
        slashMatch[4] ? Number(slashMatch[4]) : 0,
        slashMatch[5] ? Number(slashMatch[5]) : 0,
        slashMatch[6] ? Number(slashMatch[6]) : 0
      ));
      if (!isNaN(dt.getTime()) && dt.getUTCFullYear() === y && dt.getUTCMonth() === month && dt.getUTCDate() === day) {
        return dt;
      }
      return null;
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
      if (!isNaN(dt.getTime()) && dt.getUTCFullYear() === y && dt.getUTCMonth() === month && dt.getUTCDate() === day) {
        return dt;
      }
      return null;
    }
  }
  return null;
}

type FormulaEvalValue = string | number | boolean | Date | null;

function toFormulaNumber(v: FormulaEvalValue, isDate1904: boolean): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Date && !isNaN(v.getTime())) return utcDateToExcelSerial(v, isDate1904);
  if (typeof v === 'string') {
    const t = v.trim();
    if (!t) return 0;
    if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(t)) return Number(t);
    const dt = parseFlexibleDateToUtcDate(t);
    if (dt) return utcDateToExcelSerial(dt, isDate1904);
  }
  return null;
}

function splitTopLevelFormulaArgs(argsStr: string): string[] {
  const args: string[] = [];
  let cur = '';
  let depth = 0;
  let inQuotes = false;
  for (let i = 0; i < argsStr.length; i++) {
    const ch = argsStr[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      cur += ch;
    } else if (!inQuotes) {
      if (ch === '(') {
        depth++;
        cur += ch;
      } else if (ch === ')') {
        depth = Math.max(0, depth - 1);
        cur += ch;
      } else if (ch === ',' && depth === 0) {
        args.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    } else {
      cur += ch;
    }
  }
  if (cur.trim() !== '' || args.length > 0) args.push(cur.trim());
  return args;
}

function splitTopLevelFormulaByOp(expr: string, ops: string[]): { left: string; op: string; right: string } | null {
  let depth = 0;
  let inQuotes = false;
  for (let i = expr.length - 1; i >= 0; i--) {
    const ch = expr[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes) {
      if (ch === ')') depth++;
      else if (ch === '(') depth = Math.max(0, depth - 1);
      else if (depth === 0) {
        for (const op of ops) {
          if (expr.slice(i - op.length + 1, i + 1) === op) {
            const left = expr.slice(0, i - op.length + 1).trim();
            const right = expr.slice(i + 1).trim();
            if (left === '' && (op === '+' || op === '-')) continue;
            if (left && right) return { left, op, right };
          }
        }
      }
    }
  }
  return null;
}

function resolveWorksheetCellRawForFormula(
  targetWs: ExcelJS.Worksheet,
  addrStr: string,
  wb: ExcelJS.Workbook,
  isDate1904: boolean,
  memo: Map<string, FormulaEvalValue>,
  visiting: Set<string>
): FormulaEvalValue {
  const cleanAddr = addrStr.replace(/\$/g, '').toUpperCase();
  const pos = parseExcelCellAddress(cleanAddr);
  if (!pos) return null;
  const memoKey = `${targetWs.name}!${cleanAddr}`;
  if (memo.has(memoKey)) return memo.get(memoKey) ?? null;
  if (visiting.has(memoKey)) return null;
  visiting.add(memoKey);

  try {
    const c = targetWs.getRow(pos.row + 1).getCell(pos.col + 1);
    const v: any = c.value;
    let out: FormulaEvalValue = null;
    if (v === null || v === undefined || v === '') {
      out = '';
    } else if (v instanceof Date || typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string') {
      out = v;
    } else if (typeof v === 'object') {
      if (v.result !== undefined && v.result !== null && v.result !== '') {
        out = v.result as FormulaEvalValue;
      } else {
        const subFormula =
          (typeof v.formula === 'string' && v.formula) ||
          (typeof (c as any).formula === 'string' && (c as any).formula) ||
          '';
        if (subFormula) {
          out = evaluateExcelFormulaExpr(subFormula, targetWs, wb, isDate1904, memo, visiting);
        } else if (Array.isArray(v.richText)) {
          out = v.richText.map((rt: any) => rt?.text || '').join('');
        } else if (typeof v.text === 'string') {
          out = v.text;
        }
      }
    }
    memo.set(memoKey, out);
    return out;
  } finally {
    visiting.delete(memoKey);
  }
}

function resolveRangeValuesForFormula(
  rangeRef: string,
  ws: ExcelJS.Worksheet,
  wb: ExcelJS.Workbook,
  isDate1904: boolean,
  memo: Map<string, FormulaEvalValue>,
  visiting: Set<string>
): FormulaEvalValue[] {
  let targetWs = ws;
  let pureRange = rangeRef.trim();
  const sheetSep = pureRange.indexOf('!');
  if (sheetSep > 0) {
    const shRaw = pureRange.slice(0, sheetSep).replace(/^'|'$/g, '');
    pureRange = pureRange.slice(sheetSep + 1);
    const found = wb.getWorksheet(shRaw);
    if (found) targetWs = found;
  }
  const cleanRange = pureRange.replace(/\$/g, '');
  if (!cleanRange.includes(':')) {
    return [resolveWorksheetCellRawForFormula(targetWs, cleanRange, wb, isDate1904, memo, visiting)];
  }
  const rng = parseRange(cleanRange);
  if (!rng || (rng.endRow - rng.startRow) * (rng.endCol - rng.startCol) > 4000) return [];
  const vals: FormulaEvalValue[] = [];
  for (let r = rng.startRow; r <= rng.endRow; r++) {
    for (let c = rng.startCol; c <= rng.endCol; c++) {
      vals.push(
        resolveWorksheetCellRawForFormula(targetWs, `${getExcelColLetter(c)}${r + 1}`, wb, isDate1904, memo, visiting)
      );
    }
  }
  return vals;
}

function evaluateExcelFormulaExpr(
  rawExpr: string,
  ws: ExcelJS.Worksheet,
  wb: ExcelJS.Workbook,
  isDate1904: boolean,
  memo: Map<string, FormulaEvalValue>,
  visiting: Set<string>
): FormulaEvalValue {
  let expr = String(rawExpr || '').trim().replace(/^=/, '');
  if (!expr) return null;

  // Strip redundant outer parentheses
  while (expr.startsWith('(') && expr.endsWith(')')) {
    let depth = 0;
    let inQ = false;
    let wrapsAll = true;
    for (let i = 0; i < expr.length; i++) {
      const ch = expr[i];
      if (ch === '"') inQ = !inQ;
      else if (!inQ) {
        if (ch === '(') depth++;
        else if (ch === ')') {
          depth--;
          if (depth === 0 && i < expr.length - 1) {
            wrapsAll = false;
            break;
          }
        }
      }
    }
    if (wrapsAll) expr = expr.slice(1, -1).trim();
    else break;
  }

  if (/^"([^"]|"")*"$/.test(expr)) {
    return expr.slice(1, -1).replace(/""/g, '"');
  }
  if (/^[+-]?(0|[1-9]\d*)(\.\d+)?$/.test(expr)) {
    return Number(expr);
  }
  if (/^(TRUE|FALSE)$/i.test(expr)) {
    return expr.toUpperCase() === 'TRUE';
  }

  // Concatenation & Comparisons & Arithmetic
  const concatSplit = splitTopLevelFormulaByOp(expr, ['&']);
  if (concatSplit) {
    const lv = evaluateExcelFormulaExpr(concatSplit.left, ws, wb, isDate1904, memo, visiting);
    const rv = evaluateExcelFormulaExpr(concatSplit.right, ws, wb, isDate1904, memo, visiting);
    const fmtStr = (x: FormulaEvalValue) =>
      x instanceof Date ? formatUtcDateWithNumFmt(x, 'dd/mm/yyyy') : x === null ? '' : String(x);
    return `${fmtStr(lv)}${fmtStr(rv)}`;
  }

  const cmpSplit = splitTopLevelFormulaByOp(expr, ['<=', '>=', '<>', '<', '>', '=']);
  if (cmpSplit) {
    const lv = evaluateExcelFormulaExpr(cmpSplit.left, ws, wb, isDate1904, memo, visiting);
    const rv = evaluateExcelFormulaExpr(cmpSplit.right, ws, wb, isDate1904, memo, visiting);
    const ln = toFormulaNumber(lv, isDate1904);
    const rn = toFormulaNumber(rv, isDate1904);
    const a = ln !== null && rn !== null ? ln : String(lv ?? '').toLowerCase();
    const b = ln !== null && rn !== null ? rn : String(rv ?? '').toLowerCase();
    switch (cmpSplit.op) {
      case '=': return a === b;
      case '<>': return a !== b;
      case '<': return a < b;
      case '<=': return a <= b;
      case '>': return a > b;
      case '>=': return a >= b;
    }
  }

  const addSplit = splitTopLevelFormulaByOp(expr, ['+', '-']);
  if (addSplit) {
    const lv = evaluateExcelFormulaExpr(addSplit.left, ws, wb, isDate1904, memo, visiting);
    const rv = evaluateExcelFormulaExpr(addSplit.right, ws, wb, isDate1904, memo, visiting);
    const ln = toFormulaNumber(lv, isDate1904);
    const rn = toFormulaNumber(rv, isDate1904);
    if (ln !== null && rn !== null) {
      const resNum = addSplit.op === '+' ? ln + rn : ln - rn;
      if ((lv instanceof Date || rv instanceof Date) && resNum >= 1 && resNum < 2958466) {
        return excelSerialToUtcDate(resNum, isDate1904);
      }
      return resNum;
    }
    return null;
  }

  const mulSplit = splitTopLevelFormulaByOp(expr, ['*', '/']);
  if (mulSplit) {
    const lv = evaluateExcelFormulaExpr(mulSplit.left, ws, wb, isDate1904, memo, visiting);
    const rv = evaluateExcelFormulaExpr(mulSplit.right, ws, wb, isDate1904, memo, visiting);
    const ln = toFormulaNumber(lv, isDate1904);
    const rn = toFormulaNumber(rv, isDate1904);
    if (ln !== null && rn !== null) {
      if (mulSplit.op === '/' && rn === 0) return '#DIV/0!';
      return mulSplit.op === '*' ? ln * rn : ln / rn;
    }
    return null;
  }

  // Function calls: FUNC(args...)
  const fnMatch = /^([A-Z0-9_.]+)\(([\s\S]*)\)$/i.exec(expr);
  if (fnMatch) {
    const fnName = fnMatch[1].toUpperCase();
    const args = splitTopLevelFormulaArgs(fnMatch[2]);
    const evalArg = (idx: number): FormulaEvalValue =>
      args[idx] !== undefined ? evaluateExcelFormulaExpr(args[idx], ws, wb, isDate1904, memo, visiting) : null;
    const evalNum = (idx: number): number | null => toFormulaNumber(evalArg(idx), isDate1904);

    if (fnName === 'TODAY') {
      const now = new Date();
      return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    }
    if (fnName === 'NOW') {
      return new Date();
    }
    if (fnName === 'DATE') {
      const yy = evalNum(0);
      const mm = evalNum(1);
      const dd = evalNum(2);
      if (yy !== null && mm !== null && dd !== null) {
        const fullY = yy >= 0 && yy < 1900 ? 1900 + yy : yy;
        return new Date(Date.UTC(Math.trunc(fullY), Math.trunc(mm) - 1, Math.trunc(dd)));
      }
      return null;
    }
    if (fnName === 'EDATE' || fnName === 'EOMONTH') {
      const startRaw = evalArg(0);
      const monthsRaw = evalNum(1);
      const startSerial = toFormulaNumber(startRaw, isDate1904);
      if (startSerial !== null && monthsRaw !== null) {
        const dt = startRaw instanceof Date ? startRaw : excelSerialToUtcDate(startSerial, isDate1904);
        const targetMonth = dt.getUTCMonth() + Math.trunc(monthsRaw);
        if (fnName === 'EOMONTH') {
          return new Date(Date.UTC(dt.getUTCFullYear(), targetMonth + 1, 0));
        }
        const origDay = dt.getUTCDate();
        const maxDay = new Date(Date.UTC(dt.getUTCFullYear(), targetMonth + 1, 0)).getUTCDate();
        return new Date(Date.UTC(dt.getUTCFullYear(), targetMonth, Math.min(origDay, maxDay)));
      }
      return null;
    }
    if (fnName === 'YEAR' || fnName === 'MONTH' || fnName === 'DAY' || fnName === 'HOUR' || fnName === 'MINUTE' || fnName === 'SECOND') {
      const arg0 = evalArg(0);
      const ser = toFormulaNumber(arg0, isDate1904);
      if (ser !== null) {
        const dt = arg0 instanceof Date ? arg0 : excelSerialToUtcDate(ser, isDate1904);
        if (fnName === 'YEAR') return dt.getUTCFullYear();
        if (fnName === 'MONTH') return dt.getUTCMonth() + 1;
        if (fnName === 'DAY') return dt.getUTCDate();
        if (fnName === 'HOUR') return dt.getUTCHours();
        if (fnName === 'MINUTE') return dt.getUTCMinutes();
        return dt.getUTCSeconds();
      }
      return null;
    }
    if (fnName === 'IF') {
      const cond = evalArg(0);
      const truthy = typeof cond === 'boolean' ? cond : Boolean(toFormulaNumber(cond, isDate1904));
      return truthy ? evalArg(1) : (args.length >= 3 ? evalArg(2) : false);
    }
    if (fnName === 'IFERROR') {
      const v0 = evalArg(0);
      if (v0 === null || (typeof v0 === 'string' && /^#[A-Z0-9\/!]+$/.test(v0))) {
        return evalArg(1);
      }
      return v0;
    }
    if (fnName === 'CONCAT' || fnName === 'CONCATENATE') {
      return args.map((_, i) => {
        const v = evalArg(i);
        return v instanceof Date ? formatUtcDateWithNumFmt(v, 'dd/mm/yyyy') : v === null ? '' : String(v);
      }).join('');
    }
    if (fnName === 'TEXT') {
      const v = evalArg(0);
      const fmt = String(evalArg(1) || '');
      if (v instanceof Date) return formatUtcDateWithNumFmt(v, fmt);
      const n = toFormulaNumber(v, isDate1904);
      if (n !== null) {
        if (isExcelDateNumFmt(fmt)) return formatUtcDateWithNumFmt(excelSerialToUtcDate(n, isDate1904), fmt);
        return formatNumberWithExcelNumFmt(n, fmt) ?? String(n);
      }
      return v === null ? '' : String(v);
    }
    if (fnName === 'SUM' || fnName === 'AVERAGE' || fnName === 'MIN' || fnName === 'MAX' || fnName === 'COUNT') {
      const nums: number[] = [];
      for (const arg of args) {
        if (/^(?:'[^']+'!|[A-Za-z0-9_]+!)?\$?[A-Z]+\$?\d+(?::\$?[A-Z]+\$?\d+)?$/i.test(arg)) {
          for (const rv of resolveRangeValuesForFormula(arg, ws, wb, isDate1904, memo, visiting)) {
            if (typeof rv === 'number' && Number.isFinite(rv)) nums.push(rv);
          }
        } else {
          const ev = evaluateExcelFormulaExpr(arg, ws, wb, isDate1904, memo, visiting);
          const n = toFormulaNumber(ev, isDate1904);
          if (n !== null) nums.push(n);
        }
      }
      if (fnName === 'COUNT') return nums.length;
      if (fnName === 'SUM') return nums.reduce((a, b) => a + b, 0);
      if (nums.length === 0) return 0;
      if (fnName === 'AVERAGE') return nums.reduce((a, b) => a + b, 0) / nums.length;
      if (fnName === 'MIN') return Math.min(...nums);
      return Math.max(...nums);
    }
    if (fnName === 'ROUND' && args.length >= 2) {
      const n = evalNum(0);
      const d = evalNum(1);
      if (n !== null && d !== null) {
        const f = Math.pow(10, Math.trunc(d));
        return Math.round(n * f) / f;
      }
    }
    if (fnName === 'UPPER') return String(evalArg(0) ?? '').toUpperCase();
    if (fnName === 'LOWER') return String(evalArg(0) ?? '').toLowerCase();
    if (fnName === 'TRIM') return String(evalArg(0) ?? '').trim();
    return null;
  }

  // Sheet!Cell or Cell reference
  const sheetRefMatch = /^(?:'([^']+)'|([A-Za-z0-9_ ]+))!(\$?[A-Z]+\$?\d+)$/i.exec(expr);
  if (sheetRefMatch) {
    const shName = (sheetRefMatch[1] || sheetRefMatch[2] || '').trim();
    const targetWs = wb.getWorksheet(shName);
    if (!targetWs) return null;
    return resolveWorksheetCellRawForFormula(targetWs, sheetRefMatch[3], wb, isDate1904, memo, visiting);
  }
  if (/^\$?[A-Z]+\$?\d+$/i.test(expr)) {
    return resolveWorksheetCellRawForFormula(ws, expr, wb, isDate1904, memo, visiting);
  }
  return null;
}

function getSafePreformattedDateText(
  cell: ExcelJS.Cell,
  effectiveNumFmt: string
): string | undefined {
  let raw = '';
  try {
    raw = typeof cell.text === 'string' ? cell.text.trim() : '';
  } catch {
    raw = '';
  }
  if (!raw) return undefined;
  if (
    /\[object/i.test(raw) ||
    /^NaN$/i.test(raw) ||
    /^Invalid Date$/i.test(raw) ||
    raw.startsWith('=') ||
    /\bGMT[+-]\d{4}\b/i.test(raw) ||
    /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{4}/i.test(raw) ||
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(raw)
  ) {
    return undefined;
  }
  const timeOnlyFmt = isTimeOnlyNumFmt(effectiveNumFmt);
  if (!timeOnlyFmt) {
    if (/^\d+(?:\.\d+)?$/.test(raw)) return undefined;
    if (/^(?:00|12):00(?::00)?(?:\s*AM)?$/i.test(raw)) return undefined;
    if (effectiveNumFmt && isExcelDateNumFmt(effectiveNumFmt) && /^(?:0|00|12)$/.test(raw)) {
      return undefined;
    }
  }
  return raw;
}

function extractCellDisplayValue(
  cell: ExcelJS.Cell,
  isDate1904: boolean = false,
  fallbackNumFmt?: string,
  fmtMeta?: Pick<WorkbookXlsxMeta, 'hasCustomFmt14' | 'hasCustomFmt22'>,
  ws?: ExcelJS.Worksheet,
  wb?: ExcelJS.Workbook,
  formulaMemo?: Map<string, FormulaEvalValue>
): {
  value: string | number | boolean | null;
  displayText?: string;
  formula?: string;
} {
  const val: any = cell.value;
  if (val === null || val === undefined || val === '') return { value: '' };

  const directFmt =
    (typeof cell.numFmt === 'string' && cell.numFmt !== 'General' ? cell.numFmt : '') ||
    (typeof (cell as any).style?.numFmt === 'string' && (cell as any).style.numFmt !== 'General'
      ? String((cell as any).style.numFmt)
      : '');
  const rawFmt =
    directFmt ||
    (fallbackNumFmt && fallbackNumFmt !== 'General' ? fallbackNumFmt : '');
  const effectiveNumFmt = normalizeBuiltInExcelNumFmt(rawFmt, fmtMeta);

  if (typeof val === 'number') {
    if (effectiveNumFmt && isExcelDateNumFmt(effectiveNumFmt) && val >= 0 && val < 2958466) {
      const preformatted = getSafePreformattedDateText(cell, effectiveNumFmt);
      if (preformatted) {
        return { value: preformatted, displayText: preformatted };
      }
      if (val === 0 && !isTimeOnlyNumFmt(effectiveNumFmt)) {
        return { value: '' };
      }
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
    const computedFmt = formatNumberWithExcelNumFmt(val, effectiveNumFmt);
    const formattedNum =
      computedFmt ||
      (rawText && rawText !== String(val) && !/\[object/i.test(rawText) ? rawText : undefined);
    return { value: val, displayText: formattedNum };
  }

  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (effectiveNumFmt && isExcelDateNumFmt(effectiveNumFmt)) {
      if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const serialNum = Number(trimmed);
        if (serialNum >= 0 && serialNum < 2958466 && (serialNum > 0 || isTimeOnlyNumFmt(effectiveNumFmt))) {
          const utcDt = excelSerialToUtcDate(serialNum, isDate1904);
          if (!isNaN(utcDt.getTime())) {
            const formatted = formatUtcDateWithNumFmt(utcDt, effectiveNumFmt);
            return { value: formatted, displayText: formatted };
          }
        }
      }
      const isoDtM = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?Z?)?$/.exec(trimmed);
      if (isoDtM) {
        const utcDt = new Date(Date.UTC(
          Number(isoDtM[1]),
          Number(isoDtM[2]) - 1,
          Number(isoDtM[3]),
          isoDtM[4] ? Number(isoDtM[4]) : 0,
          isoDtM[5] ? Number(isoDtM[5]) : 0,
          isoDtM[6] ? Number(isoDtM[6]) : 0
        ));
        if (!isNaN(utcDt.getTime())) {
          const formatted = formatUtcDateWithNumFmt(utcDt, effectiveNumFmt);
          return { value: formatted, displayText: formatted };
        }
      }
    }
    return { value: val };
  }

  if (typeof val === 'boolean') {
    return { value: val };
  }

  if (val instanceof Date) {
    const preformatted = getSafePreformattedDateText(cell, effectiveNumFmt);
    if (preformatted) {
      return { value: preformatted, displayText: preformatted };
    }
    const formatted = formatUtcDateWithNumFmt(val, effectiveNumFmt || 'dd/mm/yyyy');
    return { value: formatted, displayText: formatted };
  }

  if (typeof val === 'object') {
    if (Array.isArray(val.richText)) {
      return { value: val.richText.map((rt: any) => rt?.text || '').join('') };
    }
    const resolvedCellFormula =
      (typeof val.formula === 'string' && val.formula) ||
      (typeof (cell as any).formula === 'string' && (cell as any).formula) ||
      '';
    if (resolvedCellFormula || typeof val.sharedFormula === 'string') {
      let res: any = val.result !== undefined ? val.result : (cell as any).result;
      if ((res === undefined || res === null || res === '') && resolvedCellFormula && ws && wb) {
        try {
          const evaluated = evaluateExcelFormulaExpr(
            resolvedCellFormula,
            ws,
            wb,
            isDate1904,
            formulaMemo || new Map(),
            new Set()
          );
          if (evaluated !== null && evaluated !== undefined) {
            res = evaluated;
          }
        } catch {}
      }
      let display: string | number | boolean | null = '';
      let displayText: string | undefined;
      if (res instanceof Date) {
        const preformatted = getSafePreformattedDateText(cell, effectiveNumFmt);
        const formatted = preformatted || formatUtcDateWithNumFmt(res, effectiveNumFmt || 'dd/mm/yyyy');
        display = formatted;
        displayText = formatted;
      } else if (typeof res === 'number' && effectiveNumFmt && isExcelDateNumFmt(effectiveNumFmt) && res >= 0 && res < 2958466) {
        const preformatted = getSafePreformattedDateText(cell, effectiveNumFmt);
        if (preformatted) {
          display = preformatted;
          displayText = preformatted;
        } else if (res === 0 && !isTimeOnlyNumFmt(effectiveNumFmt)) {
          display = '';
          displayText = '';
        } else {
          const utcDt = excelSerialToUtcDate(res, isDate1904);
          if (!isNaN(utcDt.getTime())) {
            const formatted = formatUtcDateWithNumFmt(utcDt, effectiveNumFmt);
            display = formatted;
            displayText = formatted;
          } else {
            display = res;
          }
        }
      } else if (
        typeof res === 'string' &&
        effectiveNumFmt &&
        isExcelDateNumFmt(effectiveNumFmt) &&
        /^\d+(?:\.\d+)?$/.test(res.trim()) &&
        Number(res.trim()) >= 0 &&
        Number(res.trim()) < 2958466
      ) {
        const numRes = Number(res.trim());
        const preformatted = getSafePreformattedDateText(cell, effectiveNumFmt);
        if (preformatted) {
          display = preformatted;
          displayText = preformatted;
        } else if (numRes === 0 && !isTimeOnlyNumFmt(effectiveNumFmt)) {
          display = '';
          displayText = '';
        } else {
          const utcDt = excelSerialToUtcDate(numRes, isDate1904);
          if (!isNaN(utcDt.getTime())) {
            const formatted = formatUtcDateWithNumFmt(utcDt, effectiveNumFmt);
            display = formatted;
            displayText = formatted;
          } else {
            display = res;
          }
        }
      } else if (res && typeof res === 'object' && res.error) {
        display = String(res.error);
      } else if (res !== undefined && res !== null) {
        display = res;
        if (typeof res === 'number') {
          const rawText = typeof cell.text === 'string' ? cell.text.trim() : '';
          const computedFmt = formatNumberWithExcelNumFmt(res, effectiveNumFmt);
          displayText =
            computedFmt ||
            (rawText && rawText !== String(res) && !/\[object/i.test(rawText) ? rawText : undefined);
        }
      } else if (cell.text && !/\[object/i.test(String(cell.text))) {
        display = cell.text;
      }
      return {
        value: display,
        displayText,
        formula: resolvedCellFormula ? `=${resolvedCellFormula}` : undefined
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

const DEFAULT_SHEET_COL_PX = 83;
const DEFAULT_SHEET_ROW_PX = 20;

function getColAnchorPx(
  colFloat: number,
  colWidths: number[],
  defaultColPx: number = DEFAULT_SHEET_COL_PX,
  gridBorderPx: number = 0
): number {
  const whole = Math.max(0, Math.floor(colFloat));
  const frac = Math.max(0, colFloat - whole);
  let px = 0;
  for (let i = 0; i < whole; i++) {
    px += (colWidths[i] ?? defaultColPx) + gridBorderPx;
  }
  px += frac * ((colWidths[whole] ?? defaultColPx) + gridBorderPx);
  return px;
}

function getRowAnchorPx(
  rowFloat: number,
  rowHeights: Record<number, number>,
  defaultRowPx: number = DEFAULT_SHEET_ROW_PX,
  gridBorderPx: number = 0
): number {
  const whole = Math.max(0, Math.floor(rowFloat));
  const frac = Math.max(0, rowFloat - whole);
  let px = 0;
  for (let i = 0; i < whole; i++) {
    px += (rowHeights[i] ?? defaultRowPx) + gridBorderPx;
  }
  px += frac * ((rowHeights[whole] ?? defaultRowPx) + gridBorderPx);
  return px;
}

function pxOffsetToAnchorCoord(
  targetPx: number,
  sizes: number[] | Record<number, number>,
  defaultSizePx: number
): { idx: number; offPx: number } {
  let acc = 0;
  for (let i = 0; i < 500; i++) {
    const s = Array.isArray(sizes) ? (sizes[i] ?? defaultSizePx) : (sizes[i] ?? defaultSizePx);
    if (acc + s > targetPx || i === 499) {
      return { idx: i, offPx: Math.max(0, targetPx - acc) };
    }
    acc += s;
  }
  return { idx: 0, offPx: 0 };
}

function normalizeAnchorCoord(
  anchor: any,
  axis: 'col' | 'row',
  defaultPx: number = axis === 'col' ? DEFAULT_SHEET_COL_PX : DEFAULT_SHEET_ROW_PX
): number {
  if (!anchor || typeof anchor !== 'object') return 0;
  const direct = axis === 'col' ? anchor.col : anchor.row;
  if (typeof direct === 'number' && !isNaN(direct)) return Math.max(0, direct);
  const nativeWhole = axis === 'col' ? anchor.nativeCol : anchor.nativeRow;
  const nativeOff = axis === 'col' ? anchor.nativeColOff : anchor.nativeRowOff;
  const base = typeof nativeWhole === 'number' && !isNaN(nativeWhole) ? nativeWhole : 0;
  const offPx = typeof nativeOff === 'number' && !isNaN(nativeOff) ? nativeOff / 9525 : 0;
  return Math.max(0, base + offPx / Math.max(1, defaultPx));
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

function parseRfc4180CsvRows(text: string): string[][] {
  const clean = text.replace(/^\uFEFF/, '');
  const firstLine = clean.split(/\r?\n/)[0] || '';
  const semiCount = (firstLine.match(/;/g) || []).length;
  const commaCount = (firstLine.match(/,/g) || []).length;
  const sep = semiCount > commaCount ? ';' : ',';

  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === sep) {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (clean[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

interface RawDrawingAnchorInfo {
  buffer: Uint8Array;
  extension: 'png' | 'jpeg' | 'gif';
  dataUrl: string;
  anchorKind?: 'twocellanchor' | 'onecellanchor' | 'absoluteanchor';
  absPosXEmu?: number;
  absPosYEmu?: number;
  fromCol: number;
  fromColOffEmu: number;
  fromRow: number;
  fromRowOffEmu: number;
  toCol?: number;
  toColOffEmu?: number;
  toRow?: number;
  toRowOffEmu?: number;
  extCxEmu?: number;
  extCyEmu?: number;
  editAs?: string;
  naturalWidth?: number;
  naturalHeight?: number;
}

function readNaturalImageSize(bytes: Uint8Array, ext: 'png' | 'jpeg' | 'gif'): { width?: number; height?: number } {
  try {
    if (ext === 'png' && bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50) {
      const w = (bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19];
      const h = (bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23];
      if (w > 0 && h > 0) return { width: w >>> 0, height: h >>> 0 };
    }
    if (ext === 'gif' && bytes.length >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49) {
      const w = bytes[6] | (bytes[7] << 8);
      const h = bytes[8] | (bytes[9] << 8);
      if (w > 0 && h > 0) return { width: w, height: h };
    }
    if (ext === 'jpeg' && bytes.length > 4) {
      let i = 2;
      while (i + 9 < bytes.length) {
        if (bytes[i] !== 0xff) break;
        const marker = bytes[i + 1];
        const segLen = (bytes[i + 2] << 8) | bytes[i + 3];
        if (segLen < 2) break;
        if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
          const h = (bytes[i + 5] << 8) | bytes[i + 6];
          const w = (bytes[i + 7] << 8) | bytes[i + 8];
          if (w > 0 && h > 0) return { width: w, height: h };
        }
        i += 2 + segLen;
      }
    }
  } catch {}
  return {};
}

function resolveZipRelativePath(baseDir: string, target: string): string {
  const cleanTarget = String(target || '').replace(/\\/g, '/');
  if (cleanTarget.startsWith('/')) return cleanTarget.replace(/^\/+/, '');
  const parts = (baseDir ? `${baseDir}/${cleanTarget}` : cleanTarget).split('/');
  const out: string[] = [];
  for (const seg of parts) {
    if (!seg || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return out.join('/');
}

function parseXmlTagNumber(block: string, tagName: string): number {
  const rx = new RegExp(`<(?:[a-z0-9_]+:)?${tagName}\\b[^>]*>\\s*(-?\\d+)\\s*<\\/(?:[a-z0-9_]+:)?${tagName}>`, 'i');
  const m = rx.exec(block);
  return m ? Number(m[1]) : 0;
}

interface ExtractedXlsxDrawingsResult {
  zipParsed: boolean;
  bySheetIdx: Record<number, RawDrawingAnchorInfo[]>;
}

async function extractDrawingImagesFromXlsxBuffer(
  buffer: ArrayBuffer
): Promise<ExtractedXlsxDrawingsResult> {
  const bySheetIdx: Record<number, RawDrawingAnchorInfo[]> = {};
  let zipParsed = false;
  try {
    const zip = await JSZip.loadAsync(buffer);
    const wbXmlFile = zip.file('xl/workbook.xml');
    const wbRelsFile = zip.file('xl/_rels/workbook.xml.rels');
    if (!wbXmlFile || !wbRelsFile) return { zipParsed: false, bySheetIdx };

    zipParsed = true;
    const wbXml = await wbXmlFile.async('string');
    const wbRelsXml = await wbRelsFile.async('string');

    const wbRelMap = new Map<string, string>();
    const relRx = /<Relationship\b([^>]+)\/?>/gi;
    let relM: RegExpExecArray | null;
    while ((relM = relRx.exec(wbRelsXml)) !== null) {
      const attrs = relM[1];
      const idM = /\bId=["']([^"']+)["']/i.exec(attrs);
      const tgtM = /\bTarget=["']([^"']+)["']/i.exec(attrs);
      if (idM && tgtM) {
        wbRelMap.set(idM[1], resolveZipRelativePath('xl', tgtM[1]));
      }
    }

    const sheetPaths: string[] = [];
    const sheetRx = /<(?:[a-z0-9_]+:)?sheet\b([^>]+)\/?>/gi;
    let shM: RegExpExecArray | null;
    while ((shM = sheetRx.exec(wbXml)) !== null) {
      const attrs = shM[1];
      const rIdM = /\br:id=["']([^"']+)["']/i.exec(attrs);
      sheetPaths.push(rIdM && wbRelMap.has(rIdM[1]) ? wbRelMap.get(rIdM[1])! : '');
    }

    for (let sIdx = 0; sIdx < sheetPaths.length; sIdx++) {
      const sheetPath = sheetPaths[sIdx];
      if (!sheetPath) continue;

      // Verificar estrictamente qué relaciones de dibujo están realmente referenciadas por <drawing r:id="..."/> en la hoja
      // (archivos .rels huérfanos tras eliminar logos en Excel NO deben inyectar logotipos fantasma)
      const sheetXmlFile = zip.file(sheetPath);
      if (!sheetXmlFile) continue;
      const sheetXml = await sheetXmlFile.async('string');
      const activeDrawingRids = new Set<string>();
      const drawingTagRx = /<(?:[a-z0-9_]+:)?drawing\b([^>]*)\/?>/gi;
      let dTagM: RegExpExecArray | null;
      while ((dTagM = drawingTagRx.exec(sheetXml)) !== null) {
        const ridM = /\br:id=["']([^"']+)["']/i.exec(dTagM[1] || '');
        if (ridM?.[1]) activeDrawingRids.add(ridM[1]);
      }
      if (activeDrawingRids.size === 0) continue;

      const lastSlash = sheetPath.lastIndexOf('/');
      const sheetDir = lastSlash >= 0 ? sheetPath.slice(0, lastSlash) : 'xl/worksheets';
      const sheetFile = lastSlash >= 0 ? sheetPath.slice(lastSlash + 1) : sheetPath;
      const sheetRelsFile = zip.file(`${sheetDir}/_rels/${sheetFile}.rels`);
      if (!sheetRelsFile) continue;

      const sheetRelsXml = await sheetRelsFile.async('string');
      const drawingPaths: string[] = [];
      let sRelM: RegExpExecArray | null;
      const sRelRx = /<Relationship\b([^>]+)\/?>/gi;
      while ((sRelM = sRelRx.exec(sheetRelsXml)) !== null) {
        const attrs = sRelM[1];
        const idM = /\bId=["']([^"']+)["']/i.exec(attrs);
        const typeM = /\bType=["']([^"']+)["']/i.exec(attrs);
        const tgtM = /\bTarget=["']([^"']+)["']/i.exec(attrs);
        if (idM && activeDrawingRids.has(idM[1]) && typeM && tgtM && /\/drawing$/i.test(typeM[1])) {
          drawingPaths.push(resolveZipRelativePath(sheetDir, tgtM[1]));
        }
      }
      if (drawingPaths.length === 0) continue;

      const sheetAnchors: RawDrawingAnchorInfo[] = [];
      for (const drawingPath of drawingPaths) {
        const drawingFile = zip.file(drawingPath);
        if (!drawingFile) continue;
        const dSlash = drawingPath.lastIndexOf('/');
        const dDir = dSlash >= 0 ? drawingPath.slice(0, dSlash) : 'xl/drawings';
        const dName = dSlash >= 0 ? drawingPath.slice(dSlash + 1) : drawingPath;
        const dRelsFile = zip.file(`${dDir}/_rels/${dName}.rels`);
        if (!dRelsFile) continue;

        const dRelsXml = await dRelsFile.async('string');
        const mediaByRid = new Map<string, string>();
        let dRelM: RegExpExecArray | null;
        const dRelRx = /<Relationship\b([^>]+)\/?>/gi;
        while ((dRelM = dRelRx.exec(dRelsXml)) !== null) {
          const attrs = dRelM[1];
          const idM = /\bId=["']([^"']+)["']/i.exec(attrs);
          const tgtM = /\bTarget=["']([^"']+)["']/i.exec(attrs);
          if (idM && tgtM) {
            mediaByRid.set(idM[1], resolveZipRelativePath(dDir, tgtM[1]));
          }
        }

        const rawDrawingXml = await drawingFile.async('string');
        // Evitar duplicados o residuos ocultos dentro de bloques <mc:Fallback>
        const drawingXml = rawDrawingXml.replace(/<mc:Fallback\b[^>]*>[\s\S]*?<\/mc:Fallback>/gi, '');
        const anchorRx = /<(?:[a-z0-9_]+:)?(twoCellAnchor|oneCellAnchor|absoluteAnchor)\b([^>]*)>([\s\S]*?)<\/(?:[a-z0-9_]+:)?\1>/gi;
        let aM: RegExpExecArray | null;
        while ((aM = anchorRx.exec(drawingXml)) !== null) {
          const anchorKind = aM[1].toLowerCase() as 'twocellanchor' | 'onecellanchor' | 'absoluteanchor';
          const anchorAttrs = aM[2] || '';
          const anchorBody = aM[3] || '';

          if (/<(?:[a-z0-9_]+:)?cNvPr\b[^>]*\bhidden=["'](?:1|true)["']/i.test(anchorBody)) continue;

          const blipM = /<(?:[a-z0-9_]+:)?blip\b[^>]*\b(?:r:)?(?:embed|link)=["']([^"']+)["']/i.exec(anchorBody);
          if (!blipM) continue;
          const mediaPath = mediaByRid.get(blipM[1]);
          if (!mediaPath) continue;
          const mediaFile = zip.file(mediaPath);
          if (!mediaFile) continue;

          const fromBlock = /<(?:[a-z0-9_]+:)?from\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_]+:)?from>/i.exec(anchorBody)?.[1] || '';
          const toBlock = /<(?:[a-z0-9_]+:)?to\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_]+:)?to>/i.exec(anchorBody)?.[1] || '';
          const posMatch = /<(?:[a-z0-9_]+:)?pos\b([^>]+)\/?>/i.exec(anchorBody);
          const extMatch =
            /<(?:xdr:)?ext\b([^>]+)\/?>/i.exec(anchorBody) ||
            /<(?:[a-z0-9_]+:)?ext\b([^>]+)\/?>/i.exec(anchorBody);

          const fromCol = fromBlock ? parseXmlTagNumber(fromBlock, 'col') : 0;
          const fromColOffEmu = fromBlock ? parseXmlTagNumber(fromBlock, 'colOff') : 0;
          const fromRow = fromBlock ? parseXmlTagNumber(fromBlock, 'row') : 0;
          const fromRowOffEmu = fromBlock ? parseXmlTagNumber(fromBlock, 'rowOff') : 0;

          let absPosXEmu: number | undefined;
          let absPosYEmu: number | undefined;
          if (anchorKind === 'absoluteanchor' && posMatch) {
            const xM = /\bx=["'](-?\d+)["']/i.exec(posMatch[1]);
            const yM = /\by=["'](-?\d+)["']/i.exec(posMatch[1]);
            if (xM) absPosXEmu = Math.max(0, Number(xM[1]));
            if (yM) absPosYEmu = Math.max(0, Number(yM[1]));
          }

          const toCol = toBlock ? parseXmlTagNumber(toBlock, 'col') : undefined;
          const toColOffEmu = toBlock ? parseXmlTagNumber(toBlock, 'colOff') : undefined;
          const toRow = toBlock ? parseXmlTagNumber(toBlock, 'row') : undefined;
          const toRowOffEmu = toBlock ? parseXmlTagNumber(toBlock, 'rowOff') : undefined;

          let extCxEmu: number | undefined;
          let extCyEmu: number | undefined;
          if (extMatch) {
            const cxM = /\bcx=["'](\d+)["']/i.exec(extMatch[1]);
            const cyM = /\bcy=["'](\d+)["']/i.exec(extMatch[1]);
            if (cxM) extCxEmu = Number(cxM[1]);
            if (cyM) extCyEmu = Number(cyM[1]);
          }
          if ((extCxEmu !== undefined && extCxEmu <= 0) || (extCyEmu !== undefined && extCyEmu <= 0)) {
            continue;
          }
          if (
            anchorKind === 'twocellanchor' &&
            toCol === fromCol &&
            toRow === fromRow &&
            (toColOffEmu ?? 0) <= fromColOffEmu &&
            (toRowOffEmu ?? 0) <= fromRowOffEmu
          ) {
            continue;
          }

          const extRaw = (mediaPath.split('.').pop() || 'png').toLowerCase();
          const extension = normalizeImageExt(extRaw);
          const bytes = await mediaFile.async('uint8array');
          if (!bytes || bytes.byteLength === 0) continue;
          const dataUrl = toBase64ImageDataUrl(bytes, extension);
          if (!dataUrl) continue;

          const editAsM = /\beditAs=["']([^"']+)["']/i.exec(anchorAttrs);
          const natural = readNaturalImageSize(bytes, extension);

          sheetAnchors.push({
            buffer: bytes,
            extension,
            dataUrl,
            anchorKind,
            ...(absPosXEmu !== undefined ? { absPosXEmu, absPosYEmu } : {}),
            fromCol,
            fromColOffEmu,
            fromRow,
            fromRowOffEmu,
            ...(anchorKind === 'twocellanchor' && toCol !== undefined ? { toCol, toColOffEmu, toRow, toRowOffEmu } : {}),
            ...(extCxEmu ? { extCxEmu } : {}),
            ...(extCyEmu ? { extCyEmu } : {}),
            ...(editAsM ? { editAs: editAsM[1] } : {}),
            ...(natural.width ? { naturalWidth: natural.width, naturalHeight: natural.height } : {})
          });
        }
      }

      if (sheetAnchors.length > 0) {
        bySheetIdx[sIdx] = sheetAnchors;
      }
    }
  } catch {
    zipParsed = false;
  }
  return { zipParsed, bySheetIdx };
}

function cloneStyleObj<T>(val: T): T {
  if (val === null || val === undefined || typeof val !== 'object') return val;
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(val);
    } catch {}
  }
  return JSON.parse(JSON.stringify(val));
}

function isolateCellStyle(cell: ExcelJS.Cell): void {
  try {
    const cur = (cell as any).style;
    (cell as any).style = cur && typeof cur === 'object' ? cloneStyleObj(cur) : {};
  } catch {}
}

function normalizeColorHexCompare(val?: string): string {
  if (!val || typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('#')) {
    const clean = trimmed.slice(1);
    if (/^[0-9A-Fa-f]{3}$/.test(clean)) {
      return `#${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`.toUpperCase();
    }
    if (/^[0-9A-Fa-f]{6}$/.test(clean)) return `#${clean.toUpperCase()}`;
    if (/^[0-9A-Fa-f]{8}$/.test(clean)) return `#${clean.slice(0, 6).toUpperCase()}`;
  }
  return trimmed.toUpperCase();
}

function normalizeBorderCssCompare(val?: string): string {
  if (!val || typeof val !== 'string') return '';
  return val.trim().replace(/#[0-9A-Fa-f]{3,8}/g, (m) => m.toUpperCase());
}

function extractSheetSnapshotFromWorksheet(
  ws: ExcelJS.Worksheet,
  workbook: ExcelJS.Workbook,
  wbDate1904: boolean,
  themeColors: string[],
  sheetIndex: number,
  includeImages: boolean = true,
  rawXmlImages?: RawDrawingAnchorInfo[],
  fmtMeta?: Pick<WorkbookXlsxMeta, 'hasCustomFmt14' | 'hasCustomFmt22' | 'sheetCellNumFmtByIdx'>,
  xmlDrawingsZipParsed: boolean = false
): UploadedDocumentSheet {
  const formulaMemo = new Map<string, FormulaEvalValue>();
  const xmlSheetNumFmts = fmtMeta?.sheetCellNumFmtByIdx?.[sheetIndex];
  const actualRows = Math.max(ws.rowCount || 0, 1);
  let maxColCount = Math.max(ws.columnCount || 0, 1);

  const rawModelMerges: string[] = Array.isArray((ws as any).model?.merges) ? (ws as any).model.merges : [];
  const parsedMerges: ExcelMergeRange[] = [];
  const mergedChildCoords = new Set<string>();
  for (const mStr of rawModelMerges) {
    const pm = parseMergeString(String(mStr));
    if (pm) {
      parsedMerges.push(pm);
      if (pm.endCol + 1 > maxColCount) {
        maxColCount = pm.endCol + 1;
      }
      for (let mr = pm.startRow; mr <= pm.endRow; mr++) {
        for (let mc = pm.startCol; mc <= pm.endCol; mc++) {
          if (mr !== pm.startRow || mc !== pm.startCol) {
            mergedChildCoords.add(`${mr}-${mc}`);
          }
        }
      }
    }
  }

  const rawWsImages: any[] = !xmlDrawingsZipParsed && typeof (ws as any).getImages === 'function'
    ? ((ws as any).getImages() || [])
    : [];
  const imageBoundRowsCols: Array<{ maxRow: number; maxCol: number }> = [];
  if (rawXmlImages && rawXmlImages.length > 0) {
    for (const xmlImg of rawXmlImages) {
      const maxR = Math.max(xmlImg.fromRow, xmlImg.toRow ?? xmlImg.fromRow + 3) + 1;
      const maxC = Math.max(xmlImg.fromCol, xmlImg.toCol ?? xmlImg.fromCol + 2) + 1;
      imageBoundRowsCols.push({ maxRow: maxR, maxCol: maxC });
      if (maxC > maxColCount) maxColCount = maxC;
    }
  } else if (!xmlDrawingsZipParsed) {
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
  }

  let lastNonEmptyRow = 0;
  let lastNonEmptyCol = 0;
  for (let r = 1; r <= actualRows; r++) {
    const row = ws.getRow(r);
    let rowHasAnyContentOrStyle = false;
    for (let c = 1; c <= maxColCount; c++) {
      const cell = row.getCell(c);
      const isMergedChild =
        mergedChildCoords.has(`${r - 1}-${c - 1}`) ||
        Boolean(cell.isMerged && cell.master && cell.address !== cell.master.address);
      const hasVal = !isMergedChild && cell.value !== null && cell.value !== undefined && cell.value !== '';
      const hasFill = Boolean(
        cell.fill &&
          (((cell.fill as any).type === 'pattern' &&
            (cell.fill as any).pattern !== 'none' &&
            ((cell.fill as any).fgColor || (cell.fill as any).bgColor)) ||
            ((cell.fill as any).type === 'gradient' &&
              Array.isArray((cell.fill as any).stops) &&
              (cell.fill as any).stops.length > 0))
      );
      const hasBorder = Boolean(
        cell.border && (cell.border.top?.style || cell.border.bottom?.style || cell.border.left?.style || cell.border.right?.style)
      );
      const hasNumFmt = !isMergedChild && Boolean(cell.numFmt && cell.numFmt !== 'General');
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

  const defaultColWidthChars =
    typeof (ws.properties as any)?.defaultColWidth === 'number' && (ws.properties as any).defaultColWidth > 0
      ? (ws.properties as any).defaultColWidth
      : 10;
  const defaultColWidthPx = Math.max(16, Math.min(720, Math.round(defaultColWidthChars * 7.5 + 8)));
  const defaultRowHeightPt =
    typeof (ws.properties as any)?.defaultRowHeight === 'number' && (ws.properties as any).defaultRowHeight > 0
      ? (ws.properties as any).defaultRowHeight
      : 15;
  const defaultRowHeightPx = Math.max(12, Math.round(defaultRowHeightPt * 1.333));

  const headers: string[] = [];
  const colWidths: number[] = [];
  for (let c = 1; c <= finalColCount; c++) {
    headers.push(getExcelColLetter(c - 1));
    const colObj = ws.getColumn(c);
    const charWidth = typeof colObj?.width === 'number' && colObj.width > 0 ? colObj.width : defaultColWidthChars;
    colWidths.push(Math.max(16, Math.min(720, Math.round(charWidth * 7.5 + 8))));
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
      rowHeights[rIdx] = Math.max(8, Math.round(excelRow.height * 1.333));
    }

    const rowArr: (string | number | boolean | null)[] = [];
    for (let c = 1; c <= finalColCount; c++) {
      const cIdx = c - 1;
      const cell = excelRow.getCell(c);
      const colObj = ws.getColumn(c);
      const colFallbackFmt =
        typeof colObj?.numFmt === 'string' && colObj.numFmt !== 'General' ? colObj.numFmt : undefined;
      const rowFallbackFmt =
        typeof excelRow.numFmt === 'string' && excelRow.numFmt !== 'General' ? excelRow.numFmt : undefined;
      const isMergedChild =
        mergedChildCoords.has(`${rIdx}-${cIdx}`) ||
        Boolean(cell.isMerged && cell.master && cell.address !== cell.master.address);
      const xmlCellFmt = xmlSheetNumFmts?.[`${rIdx}-${cIdx}`];
      if (isMergedChild) {
        // IMPORTANT: In ExcelJS, merged child cells delegate .value/.numFmt to cell.master.
        // Never duplicate master values into covered cells so columns never shift or duplicate!
        rowArr.push('');
      } else {
        const extracted = extractCellDisplayValue(
          cell,
          wbDate1904,
          rowFallbackFmt || colFallbackFmt || xmlCellFmt,
          fmtMeta,
          ws,
          workbook,
          formulaMemo
        );
        rowArr.push(extracted.value);
        if (extracted.formula) {
          cellFormulas[`${rIdx}-${cIdx}`] = extracted.formula;
        }
        if (extracted.displayText) {
          cellDisplayValues[`${rIdx}-${cIdx}`] = extracted.displayText;
        }
      }

      const styleInfo: CellStyleInfo = {};
      let hasStyle = false;

      const rawFill: any =
        cell.fill && ((cell.fill as any).type === 'pattern' || (cell.fill as any).type === 'gradient')
          ? cell.fill
          : (excelRow as any).fill?.type === 'pattern' || (excelRow as any).fill?.type === 'gradient'
            ? (excelRow as any).fill
            : (colObj as any)?.fill?.type === 'pattern' || (colObj as any)?.fill?.type === 'gradient'
              ? (colObj as any).fill
              : null;
      if (rawFill) {
        if (rawFill.type === 'pattern' && rawFill.pattern !== 'none') {
          const bg =
            resolveExcelColor(rawFill.fgColor, themeColors, 'fill') ||
            (rawFill.pattern === 'solid' ? resolveExcelColor(rawFill.bgColor, themeColors, 'fill') : undefined);
          if (bg) {
            styleInfo.bgColor = bg;
            hasStyle = true;
          }
        } else if (rawFill.type === 'gradient' && Array.isArray(rawFill.stops) && rawFill.stops.length > 0) {
          const bg = resolveExcelColor(rawFill.stops[0]?.color, themeColors, 'fill');
          if (bg) {
            styleInfo.bgColor = bg;
            hasStyle = true;
          }
        }
      }

      const richRunFont =
        cell.value && typeof cell.value === 'object' && Array.isArray((cell.value as any).richText)
          ? (cell.value as any).richText[0]?.font
          : undefined;
      const font: any =
        cell.font || (excelRow as any).font || (colObj as any)?.font || richRunFont
          ? {
              ...((colObj as any)?.font || {}),
              ...((excelRow as any)?.font || {}),
              ...(richRunFont || {}),
              ...(cell.font || {})
            }
          : null;
      if (font) {
        const textColor = resolveExcelColor(font.color, themeColors, 'font');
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

      const align: any =
        cell.alignment || (excelRow as any).alignment || (colObj as any)?.alignment
          ? {
              ...((colObj as any)?.alignment || {}),
              ...((excelRow as any)?.alignment || {}),
              ...(cell.alignment || {})
            }
          : null;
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

      const border: any =
        cell.border || (excelRow as any).border || (colObj as any)?.border
          ? {
              ...((colObj as any)?.border || {}),
              ...((excelRow as any)?.border || {}),
              ...(cell.border || {})
            }
          : null;
      if (border) {
        const bt = resolveBorderCss(border.top, themeColors);
        const br = resolveBorderCss(border.right, themeColors);
        const bb = resolveBorderCss(border.bottom, themeColors);
        const bl = resolveBorderCss(border.left, themeColors);
        if (bt) { styleInfo.borderTop = bt; hasStyle = true; }
        if (br) { styleInfo.borderRight = br; hasStyle = true; }
        if (bb) { styleInfo.borderBottom = bb; hasStyle = true; }
        if (bl) { styleInfo.borderLeft = bl; hasStyle = true; }
      }

      const rawCellNumFmt =
        (cell.numFmt && cell.numFmt !== 'General' ? String(cell.numFmt) : '') ||
        (rowFallbackFmt && rowFallbackFmt !== 'General' ? String(rowFallbackFmt) : '') ||
        (colFallbackFmt && colFallbackFmt !== 'General' ? String(colFallbackFmt) : '') ||
        (xmlCellFmt && xmlCellFmt !== 'General' ? String(xmlCellFmt) : '');
      const effectiveCellNumFmt = normalizeBuiltInExcelNumFmt(rawCellNumFmt, fmtMeta);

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

  const extractedImages: ExcelSheetImage[] = [];
  if (includeImages) {
    if (rawXmlImages && rawXmlImages.length > 0) {
      for (let imgIdx = 0; imgIdx < rawXmlImages.length; imgIdx++) {
        const xmlImg = rawXmlImages[imgIdx];
        try {
          let left = 0;
          let top = 0;
          let tlCol = 0;
          let tlRow = 0;

          if (xmlImg.anchorKind === 'absoluteanchor' && xmlImg.absPosXEmu !== undefined && xmlImg.absPosYEmu !== undefined) {
            left = Math.max(0, Math.round(xmlImg.absPosXEmu / 9525));
            top = Math.max(0, Math.round(xmlImg.absPosYEmu / 9525));
            const colPos = pxOffsetToAnchorCoord(left, colWidths, defaultColWidthPx);
            const rowPos = pxOffsetToAnchorCoord(top, rowHeights, defaultRowHeightPx);
            tlCol = colPos.idx + Math.min(0.999, colPos.offPx / Math.max(1, colWidths[colPos.idx] ?? defaultColWidthPx));
            tlRow = rowPos.idx + Math.min(0.999, rowPos.offPx / Math.max(1, rowHeights[rowPos.idx] ?? defaultRowHeightPx));
          } else {
            const fromColStartPx = getColAnchorPx(xmlImg.fromCol, colWidths, defaultColWidthPx);
            const fromRowStartPx = getRowAnchorPx(xmlImg.fromRow, rowHeights, defaultRowHeightPx);
            const fromOffXPx = (xmlImg.fromColOffEmu || 0) / 9525;
            const fromOffYPx = (xmlImg.fromRowOffEmu || 0) / 9525;
            left = Math.max(0, Math.round(fromColStartPx + fromOffXPx));
            top = Math.max(0, Math.round(fromRowStartPx + fromOffYPx));

            const colPos = pxOffsetToAnchorCoord(left, colWidths, defaultColWidthPx);
            const rowPos = pxOffsetToAnchorCoord(top, rowHeights, defaultRowHeightPx);
            tlCol = colPos.idx + Math.min(0.999, Math.max(0, colPos.offPx / Math.max(1, colWidths[colPos.idx] ?? defaultColWidthPx)));
            tlRow = rowPos.idx + Math.min(0.999, Math.max(0, rowPos.offPx / Math.max(1, rowHeights[rowPos.idx] ?? defaultRowHeightPx)));
          }

          let brCol: number | undefined;
          let brRow: number | undefined;
          let rawBoxW = 160;
          let rawBoxH = 80;
          let hasExplicitBox = false;

          if (typeof xmlImg.toCol === 'number' && typeof xmlImg.toRow === 'number') {
            hasExplicitBox = true;
            const toColStartPx = getColAnchorPx(xmlImg.toCol, colWidths, defaultColWidthPx);
            const toRowStartPx = getRowAnchorPx(xmlImg.toRow, rowHeights, defaultRowHeightPx);
            const toOffXPx = (xmlImg.toColOffEmu || 0) / 9525;
            const toOffYPx = (xmlImg.toRowOffEmu || 0) / 9525;
            const right = Math.max(left + 12, toColStartPx + toOffXPx);
            const bottom = Math.max(top + 12, toRowStartPx + toOffYPx);
            const endColPos = pxOffsetToAnchorCoord(right, colWidths, defaultColWidthPx);
            const endRowPos = pxOffsetToAnchorCoord(bottom, rowHeights, defaultRowHeightPx);
            brCol = endColPos.idx + Math.min(0.999, Math.max(0, endColPos.offPx / Math.max(1, colWidths[endColPos.idx] ?? defaultColWidthPx)));
            brRow = endRowPos.idx + Math.min(0.999, Math.max(0, endRowPos.offPx / Math.max(1, rowHeights[endRowPos.idx] ?? defaultRowHeightPx)));
            rawBoxW = Math.max(12, Math.round(right - left));
            rawBoxH = Math.max(12, Math.round(bottom - top));
          } else if (xmlImg.extCxEmu || xmlImg.extCyEmu) {
            rawBoxW = Math.max(16, Math.round((xmlImg.extCxEmu || 1524000) / 9525));
            rawBoxH = Math.max(16, Math.round((xmlImg.extCyEmu || 762000) / 9525));
            const endColPos = pxOffsetToAnchorCoord(left + rawBoxW, colWidths, defaultColWidthPx);
            const endRowPos = pxOffsetToAnchorCoord(top + rawBoxH, rowHeights, defaultRowHeightPx);
            brCol = endColPos.idx + Math.min(0.999, endColPos.offPx / Math.max(1, colWidths[endColPos.idx] ?? defaultColWidthPx));
            brRow = endRowPos.idx + Math.min(0.999, endRowPos.offPx / Math.max(1, rowHeights[endRowPos.idx] ?? defaultRowHeightPx));
          } else if (xmlImg.naturalWidth && xmlImg.naturalHeight) {
            rawBoxW = Math.min(360, Math.max(24, xmlImg.naturalWidth));
            rawBoxH = Math.min(220, Math.max(24, xmlImg.naturalHeight));
          }

          let finalW = rawBoxW;
          let finalH = rawBoxH;

          // Keep exact XML anchor origin (left, top) and fit cleanly inside anchor bounds preserving natural aspect ratio
          if (xmlImg.naturalWidth && xmlImg.naturalHeight && rawBoxW > 0 && rawBoxH > 0) {
            const natRatio = xmlImg.naturalWidth / xmlImg.naturalHeight;
            const boxRatio = rawBoxW / rawBoxH;
            if (Math.abs(boxRatio - natRatio) / Math.max(0.01, natRatio) > 0.08) {
              if (boxRatio > natRatio) {
                finalH = rawBoxH;
                finalW = Math.max(12, Math.round(finalH * natRatio));
              } else {
                finalW = rawBoxW;
                finalH = Math.max(12, Math.round(finalW / natRatio));
              }
            }
          }
          if (hasExplicitBox) {
            finalW = Math.min(rawBoxW, Math.max(12, finalW));
            finalH = Math.min(rawBoxH, Math.max(12, finalH));
          }

          extractedImages.push({
            id: `img_${sheetIndex}_${imgIdx}`,
            src: xmlImg.dataUrl,
            extension: xmlImg.extension,
            left,
            top,
            width: finalW,
            height: finalH,
            tlCol,
            tlRow,
            brCol,
            brRow,
            editAs: xmlImg.editAs || (xmlImg.anchorKind === 'absoluteanchor' ? 'absolute' : 'oneCell')
          });
        } catch (imgErr) {
          console.warn('No se pudo calcular anclaje XML de imagen Excel:', imgErr);
        }
      }
    } else if (!xmlDrawingsZipParsed) {
      for (let imgIdx = 0; imgIdx < rawWsImages.length; imgIdx++) {
        const imgRef = rawWsImages[imgIdx];
        try {
          const media = workbook.getImage(Number(imgRef.imageId));
          if (!media || !media.buffer) continue;
          const mediaLen = (media.buffer as any).byteLength ?? (media.buffer as any).length ?? 0;
          if (mediaLen <= 0) continue;
          const extName = normalizeImageExt((media as any).extension);
          const dataUrl = toBase64ImageDataUrl(media.buffer, extName);
          if (!dataUrl) continue;

          const rng = imgRef.range || {};
          const tlCol = normalizeAnchorCoord(rng.tl, 'col', defaultColWidthPx);
          const tlRow = normalizeAnchorCoord(rng.tl, 'row', defaultRowHeightPx);
          const left = Math.max(0, Math.round(getColAnchorPx(tlCol, colWidths, defaultColWidthPx)));
          const top = Math.max(0, Math.round(getRowAnchorPx(tlRow, rowHeights, defaultRowHeightPx)));

          let brCol: number | undefined;
          let brRow: number | undefined;
          let rawBoxW = 160;
          let rawBoxH = 80;
          let hasExplicitBox = false;

          if (rng.br) {
            hasExplicitBox = true;
            brCol = normalizeAnchorCoord(rng.br, 'col', defaultColWidthPx);
            brRow = normalizeAnchorCoord(rng.br, 'row', defaultRowHeightPx);
            const brLeft = Math.max(left + 12, getColAnchorPx(brCol, colWidths, defaultColWidthPx));
            const brTop = Math.max(top + 12, getRowAnchorPx(brRow, rowHeights, defaultRowHeightPx));
            rawBoxW = Math.max(12, Math.round(brLeft - left));
            rawBoxH = Math.max(12, Math.round(brTop - top));
          } else if (rng.ext && (rng.ext.width || rng.ext.height)) {
            const rawW = Number(rng.ext.width || 160);
            const rawH = Number(rng.ext.height || 80);
            rawBoxW = Math.max(12, Math.round(rawW > 5000 ? rawW / 9525 : rawW));
            rawBoxH = Math.max(12, Math.round(rawH > 5000 ? rawH / 9525 : rawH));
          }

          let width = rawBoxW;
          let height = rawBoxH;
          const mediaBytes = media.buffer instanceof Uint8Array
            ? media.buffer
            : new Uint8Array(media.buffer as ArrayBuffer);
          const nat = readNaturalImageSize(mediaBytes, extName);
          if (nat.width && nat.height && rawBoxW > 0 && rawBoxH > 0) {
            const natRatio = nat.width / nat.height;
            const boxRatio = rawBoxW / rawBoxH;
            if (Math.abs(boxRatio - natRatio) / Math.max(0.01, natRatio) > 0.08) {
              if (boxRatio > natRatio) {
                height = rawBoxH;
                width = Math.max(12, Math.round(height * natRatio));
              } else {
                width = rawBoxW;
                height = Math.max(12, Math.round(width / natRatio));
              }
            }
          }
          if (hasExplicitBox) {
            width = Math.min(rawBoxW, Math.max(12, width));
            height = Math.min(rawBoxH, Math.max(12, height));
          }

          extractedImages.push({
            id: `img_${sheetIndex}_${imgIdx}_${String(imgRef.imageId)}`,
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
    }
  }

  const firstView: any = Array.isArray(ws.views) && ws.views[0] ? ws.views[0] : {};
  const tabColor = resolveExcelColor((ws.properties as any)?.tabColor, themeColors, 'tab');

  return {
    name: ws.name || `Hoja ${sheetIndex + 1}`,
    headers,
    rows,
    totalRows: rows.length,
    totalColumns: headers.length,
    colWidths,
    rowHeights,
    defaultRowHeightPx,
    defaultColWidthPx,
    merges: parsedMerges,
    cellStyles,
    cellFormulas,
    cellDisplayValues: Object.keys(cellDisplayValues).length > 0 ? cellDisplayValues : undefined,
    images: extractedImages.length > 0 ? extractedImages : undefined,
    isRawGrid: true,
    showGridLines: firstView.showGridLines !== false,
    frozenRows: typeof firstView.ySplit === 'number' ? firstView.ySplit : 0,
    frozenCols: typeof firstView.xSplit === 'number' ? firstView.xSplit : 0,
    ...(tabColor ? { tabColor } : {})
  };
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

  if (ext === 'csv') {
    const text = new TextDecoder('utf-8').decode(buffer);
    const parsedRows = parseRfc4180CsvRows(text);
    const csvWb = new ExcelJS.Workbook();
    const ws = csvWb.addWorksheet('Datos');
    parsedRows.forEach((rArr, rIdx) => {
      const excelRow = ws.getRow(rIdx + 1);
      rArr.forEach((rawCell, cIdx) => {
        const trimmed = rawCell.trim();
        const cell = excelRow.getCell(cIdx + 1);
        if (
          trimmed !== '' &&
          !/^0\d+/.test(trimmed) &&
          /^-?(0|[1-9]\d*)(\.\d+)?$/.test(trimmed) &&
          isFinite(Number(trimmed))
        ) {
          cell.value = Number(trimmed);
        } else {
          cell.value = rawCell;
        }
      });
    });
    const xlsxOut = await csvWb.xlsx.writeBuffer();
    workingBuffer = xlsxOut as ArrayBuffer;
    rawBase64 = arrayBufferToBase64DataUrl(workingBuffer);
  } else if (ext === 'xls') {
    // Legacy binary BIFF8 .xls upgrade via SheetJS -> clean OpenXML .xlsx
    // Strict UTC conversion: cellDates: false avoids local-timezone Date construction in TZ=America/Bogota
    const XLSX = await import('xlsx');
    const wbLegacy = XLSX.read(buffer, { type: 'array', cellDates: false, cellNF: true, cellStyles: true });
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
            const looksLikeDateCell =
              wsCell.t === 'd' ||
              (wsCell.t === 'n' &&
                typeof wsCell.v === 'number' &&
                wsCell.v >= 0 &&
                wsCell.v < 2958466 &&
                ((zFmt && isExcelDateNumFmt(zFmt)) ||
                  (typeof wsCell.w === 'string' && isExplicitDateInputString(wsCell.w))));
            if ((wsCell as any).v instanceof Date) {
              targetCell.value = normalizeSheetJsDateToUtc((wsCell as any).v);
              targetCell.numFmt = zFmt || 'dd/mm/yyyy';
            } else if (looksLikeDateCell && typeof wsCell.v === 'number') {
              targetCell.value = excelSerialToUtcDate(wsCell.v, isLegacy1904);
              targetCell.numFmt = zFmt || 'dd/mm/yyyy';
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

  const wbMeta = await extractWorkbookMetaFromXlsxBuffer(workingBuffer);
  const rawXmlDrawings = await extractDrawingImagesFromXlsxBuffer(workingBuffer);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(workingBuffer);
  const wbDate1904 = Boolean((workbook.properties as any)?.date1904);

  if (!workbook.worksheets || workbook.worksheets.length === 0) {
    throw new Error('El archivo Excel no contiene hojas de cálculo.');
  }

  const extractedSheets: UploadedDocumentSheet[] = [];
  let maxColsGlobal = 0;
  let totalRowsGlobal = 0;

  for (let sIdx = 0; sIdx < workbook.worksheets.length; sIdx++) {
    const ws = workbook.worksheets[sIdx];
    const snap = extractSheetSnapshotFromWorksheet(
      ws,
      workbook,
      wbDate1904,
      wbMeta.themeColors,
      sIdx,
      true,
      rawXmlDrawings.bySheetIdx[sIdx],
      wbMeta,
      rawXmlDrawings.zipParsed
    );
    if ((snap.totalColumns || 0) > maxColsGlobal) maxColsGlobal = snap.totalColumns || 0;
    totalRowsGlobal += snap.totalRows || snap.rows.length;
    extractedSheets.push(snap);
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
    masterRawBase64: rawBase64,
    folderId: folderId || undefined
  };
}

export async function reparseExcelBufferToSheets(
  buffer: ArrayBuffer,
  options?: { originalExtension?: string; isCsv?: boolean }
): Promise<UploadedDocumentSheet[]> {
  let workingBuffer: ArrayBuffer = buffer;
  const bytes = new Uint8Array(buffer);
  const isZip = bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b;
  const ext = (options?.originalExtension || '').toLowerCase();

  if (options?.isCsv || ext === 'csv') {
    const text = new TextDecoder('utf-8').decode(buffer);
    const parsedRows = parseRfc4180CsvRows(text);
    const csvWb = new ExcelJS.Workbook();
    const ws = csvWb.addWorksheet('Datos');
    parsedRows.forEach((rArr, rIdx) => {
      const excelRow = ws.getRow(rIdx + 1);
      rArr.forEach((rawCell, cIdx) => {
        const trimmed = rawCell.trim();
        const cell = excelRow.getCell(cIdx + 1);
        if (
          trimmed !== '' &&
          !/^0\d+/.test(trimmed) &&
          /^-?(0|[1-9]\d*)(\.\d+)?$/.test(trimmed) &&
          isFinite(Number(trimmed))
        ) {
          cell.value = Number(trimmed);
        } else {
          cell.value = rawCell;
        }
      });
    });
    workingBuffer = (await csvWb.xlsx.writeBuffer()) as ArrayBuffer;
  } else if (!isZip && ext === 'xls') {
    const XLSXMod = await import('xlsx');
    const wbLegacy = XLSXMod.read(buffer, { type: 'array', cellDates: false, cellNF: true, cellStyles: true });
    const convertedWb = new ExcelJS.Workbook();
    const isLegacy1904 = Boolean((wbLegacy.Workbook as any)?.WBProps?.date1904);
    (convertedWb.properties as any).date1904 = isLegacy1904;
    for (const sName of wbLegacy.SheetNames) {
      const wsLegacy = wbLegacy.Sheets[sName];
      const wsNew = convertedWb.addWorksheet((sName || 'Hoja').substring(0, 31));
      const refStr = wsLegacy?.['!ref'];
      if (refStr) {
        const range = XLSXMod.utils.decode_range(refStr);
        for (let r = range.s.r; r <= range.e.r; r++) {
          const excelRow = wsNew.getRow(r + 1);
          for (let c = range.s.c; c <= range.e.c; c++) {
            const addr = XLSXMod.utils.encode_cell({ r, c });
            const wsCell = wsLegacy[addr];
            if (!wsCell) continue;
            const targetCell = excelRow.getCell(c + 1);
            const zFmt = typeof wsCell.z === 'string' && wsCell.z !== 'General' ? wsCell.z : undefined;
            const looksLikeDateCell =
              wsCell.t === 'd' ||
              (wsCell.t === 'n' &&
                typeof wsCell.v === 'number' &&
                wsCell.v >= 0 &&
                wsCell.v < 2958466 &&
                ((zFmt && isExcelDateNumFmt(zFmt)) ||
                  (typeof wsCell.w === 'string' && isExplicitDateInputString(wsCell.w))));
            if ((wsCell as any).v instanceof Date) {
              targetCell.value = normalizeSheetJsDateToUtc((wsCell as any).v);
              targetCell.numFmt = zFmt || 'dd/mm/yyyy';
            } else if (looksLikeDateCell && typeof wsCell.v === 'number') {
              targetCell.value = excelSerialToUtcDate(wsCell.v, isLegacy1904);
              targetCell.numFmt = zFmt || 'dd/mm/yyyy';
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
    workingBuffer = (await convertedWb.xlsx.writeBuffer()) as ArrayBuffer;
  }

  const wbMeta = await extractWorkbookMetaFromXlsxBuffer(workingBuffer);
  const rawXmlDrawings = await extractDrawingImagesFromXlsxBuffer(workingBuffer);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(workingBuffer);
  const wbDate1904 = Boolean((workbook.properties as any)?.date1904);

  if (!workbook.worksheets || workbook.worksheets.length === 0) {
    return [];
  }

  return workbook.worksheets.map((ws, sIdx) =>
    extractSheetSnapshotFromWorksheet(
      ws,
      workbook,
      wbDate1904,
      wbMeta.themeColors,
      sIdx,
      true,
      rawXmlDrawings.bySheetIdx[sIdx],
      wbMeta,
      rawXmlDrawings.zipParsed
    )
  );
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
  folderId?: string,
  options?: { skipBase64?: boolean }
): Promise<Omit<UploadedDocument, 'id'>> {
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  if (ext === 'xlsx' || ext === 'xlsm' || ext === 'xls' || ext === 'csv') {
    return parseExcelFileToUploadedDocument(file, uploadedBy, folderId);
  }

  const safeMime = inferMimeFromFile(file.name, file.type);
  let rawBase64: string | undefined;
  let sizeBytes = file.size;
  if (!options?.skipBase64) {
    const buffer = await file.arrayBuffer();
    sizeBytes = file.size || buffer.byteLength;
    rawBase64 = arrayBufferToBase64DataUrl(buffer, safeMime);
  }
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
    sizeBytes,
    type: docType,
    mimeType: safeMime,
    originalExtension: ext || undefined,
    sheets: [],
    totalRows: 0,
    totalColumns: 0,
    ...(rawBase64 ? { rawBase64 } : {}),
    folderId: folderId || undefined
  };
}

export async function rebuildWorkbookBase64FromDoc(doc: UploadedDocument): Promise<string> {
  const wb = new ExcelJS.Workbook();
  let loadedFromRaw = false;
  let wbMeta: WorkbookXlsxMeta = {
    themeColors: OFFICE_THEME_COLORS,
    hasCustomFmt14: false,
    hasCustomFmt22: false
  };

  const baseRawSource = doc.masterRawBase64 || doc.rawBase64;
  if (baseRawSource) {
    try {
      const bytes = base64ToUint8Array(baseRawSource);
      const rawBuf = bytes.buffer as ArrayBuffer;
      wbMeta = await extractWorkbookMetaFromXlsxBuffer(rawBuf);
      await wb.xlsx.load(rawBuf);
      loadedFromRaw = wb.worksheets.length > 0;
    } catch (e) {
      console.warn('Could not load raw binary into ExcelJS, rebuilding cleanly from sheets:', e);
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
    const colorMatch = /(#[0-9A-Fa-f]{3,8}|rgba?\([^)]+\))/i.exec(css);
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
      color: { argb: colorMatch ? hexToArgb(colorMatch[1]) : 'FF94A3B8' }
    };
  };

  (doc.sheets || []).forEach((sheet, sIdx) => {
    const targetName = (sheet.name || `Hoja ${sIdx + 1}`).substring(0, 31);
    const matchedExistingWs = loadedFromRaw ? (wb.getWorksheet(targetName) || wb.worksheets[sIdx]) : undefined;
    const existedInRaw = Boolean(matchedExistingWs);
    let ws = matchedExistingWs;

    if (!ws) {
      let uniqueName = targetName;
      let suffix = 1;
      while (existingNames.has(uniqueName)) {
        uniqueName = `${targetName.substring(0, 27)}_${suffix++}`;
      }
      ws = wb.addWorksheet(uniqueName);
      existingNames.add(uniqueName);
    }

    const origSnapshot = existedInRaw
      ? extractSheetSnapshotFromWorksheet(ws, wb, wbDate1904, wbMeta.themeColors, sIdx, false, undefined, wbMeta)
      : null;

    if (existedInRaw && targetName && ws.name !== targetName && !existingNames.has(targetName)) {
      existingNames.delete(ws.name);
      ws.name = targetName;
      existingNames.add(targetName);
    }

    if (sheet.tabColor && (!origSnapshot || normalizeColorHexCompare(sheet.tabColor) !== normalizeColorHexCompare(origSnapshot.tabColor))) {
      ws.properties.tabColor = { argb: hexToArgb(sheet.tabColor) };
    }

    const rowOffset = sheet.isRawGrid ? 1 : 2;
    const frozenRows = sheet.frozenRows || 0;
    const frozenCols = sheet.frozenCols || 0;

    if (!existedInRaw) {
      ws.properties.defaultRowHeight = 18;
      ws.properties.defaultColWidth = 14;
      ws.views = [
        {
          showGridLines: sheet.showGridLines !== false,
          ...(frozenRows > 0 || frozenCols > 0
            ? { state: 'frozen', ySplit: frozenRows + (sheet.isRawGrid ? 0 : 1), xSplit: frozenCols }
            : {})
        }
      ];
    } else if (origSnapshot) {
      const viewsChanged =
        (sheet.showGridLines !== false) !== (origSnapshot.showGridLines !== false) ||
        frozenRows !== (origSnapshot.frozenRows || 0) ||
        frozenCols !== (origSnapshot.frozenCols || 0);
      if (viewsChanged) {
        const prevView = (Array.isArray(ws.views) && ws.views[0] ? ws.views[0] : {}) as any;
        ws.views = [
          {
            ...prevView,
            showGridLines: sheet.showGridLines !== false,
            ...(frozenRows > 0 || frozenCols > 0
              ? { state: 'frozen', ySplit: frozenRows + (sheet.isRawGrid ? 0 : 1), xSplit: frozenCols }
              : { state: undefined, ySplit: undefined, xSplit: undefined })
          }
        ];
      }
    }

    // Legacy non-rawGrid sheet headers (new sheets only)
    if (!existedInRaw && !sheet.isRawGrid && Array.isArray(sheet.headers)) {
      const headerRow = ws.getRow(1);
      sheet.headers.forEach((h, cIdx) => {
        const cell = headerRow.getCell(cIdx + 1);
        cell.value = h ?? '';
        cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F766E' } };
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
      });
    }

    // Column widths: patch ONLY columns actually modified by user (never touch original binary widths otherwise)
    if (Array.isArray(sheet.colWidths)) {
      sheet.colWidths.forEach((px, cIdx) => {
        const origPx = origSnapshot?.colWidths?.[cIdx];
        if (!existedInRaw || (typeof px === 'number' && px > 0 && Math.abs(px - (origPx ?? px)) >= 2)) {
          const col = ws.getColumn(cIdx + 1);
          col.width = Math.max(2, Number(((px - 8) / 7.5).toFixed(2)));
        }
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

    const totalRowsToWrite = Math.max(sheetRows.length, styledMaxRow + 1);
    const origRowCount = origSnapshot?.rows?.length || 0;

    // Precompute merge plan BEFORE cell loop and unmerge obsolete/shifted merges first
    // so cell.isMerged NEVER skips cells that were unmerged or shifted!
    const horizontalMergeCheck = new Set<string>();
    const horizontalMergedOrigins = new Set<string>();
    const mergedChildWriteSkip = new Set<string>();
    const targetMerges = Array.isArray(sheet.merges) ? sheet.merges : [];
    const targetMergeRefsSet = new Set<string>();

    for (const m of targetMerges) {
      if (
        !m ||
        !Number.isFinite(m.startRow) ||
        !Number.isFinite(m.startCol) ||
        !Number.isFinite(m.endRow) ||
        !Number.isFinite(m.endCol)
      ) {
        continue;
      }
      const r1 = m.startRow + rowOffset;
      const r2 = m.endRow + rowOffset;
      targetMergeRefsSet.add(`${getExcelColLetter(m.startCol)}${r1}:${getExcelColLetter(m.endCol)}${r2}`);
      if (m.endCol > m.startCol) {
        horizontalMergedOrigins.add(`${m.startRow}-${m.startCol}`);
        for (let rr = m.startRow; rr <= m.endRow; rr++) {
          horizontalMergeCheck.add(`${rr}-${m.startCol}`);
        }
      }
      for (let rr = m.startRow; rr <= m.endRow; rr++) {
        for (let cc = m.startCol; cc <= m.endCol; cc++) {
          if (rr !== m.startRow || cc !== m.startCol) {
            mergedChildWriteSkip.add(`${rr}-${cc}`);
          }
        }
      }
    }

    const rawExistingMerges: string[] = Array.isArray((ws as any).model?.merges)
      ? [...(ws as any).model.merges]
      : Object.keys((ws as any)._merges || {});
    const existingMergesSet = new Set<string>(rawExistingMerges);

    const hasRemovedMerges = existedInRaw && rawExistingMerges.some(ref => !targetMergeRefsSet.has(ref));
    const hasAddedMerges = existedInRaw && Array.from(targetMergeRefsSet).some(ref => !existingMergesSet.has(ref));
    const editedStyleCoordsSet = Array.isArray(sheet.editedStyleCoords)
      ? new Set<string>(sheet.editedStyleCoords)
      : null;
    const isStructurallyShifted =
      existedInRaw &&
      (Boolean(editedStyleCoordsSet?.has('*')) || hasRemovedMerges || hasAddedMerges);

    if (hasRemovedMerges) {
      for (const existRef of rawExistingMerges) {
        if (!targetMergeRefsSet.has(existRef)) {
          try {
            ws.unMergeCells(existRef);
          } catch {}
        }
      }
    }

    // Precompute template row styling & default row height from origSnapshot for newly appended rows
    const templateColStyle: Record<number, {
      numFmt?: string;
      border?: Partial<ExcelJS.Borders>;
      alignment?: Partial<ExcelJS.Alignment>;
      font?: Partial<ExcelJS.Font>;
    }> = {};
    let templateRowHeight = 18;
    if (existedInRaw && origSnapshot && origRowCount > 0) {
      const scanStartRow = Math.max(0, origRowCount - 8);
      for (let sr = origRowCount - 1; sr >= scanStartRow; sr--) {
        const hPx = origSnapshot.rowHeights?.[sr];
        if (hPx && hPx > 0) {
          templateRowHeight = Math.max(18, Number((hPx / 1.333).toFixed(1)));
          break;
        }
      }
      const totalTemplateCols = Math.max(origSnapshot.headers?.length || 0, styledMaxCol + 1);
      for (let cIdx = 0; cIdx < totalTemplateCols; cIdx++) {
        for (let sr = origRowCount - 1; sr >= Math.max(0, origRowCount - 10); sr--) {
          const tplSt = origSnapshot.cellStyles?.[`${sr}-${cIdx}`];
          if (!tplSt) continue;
          const wsTplCell = ws.getRow(sr + rowOffset).getCell(cIdx + 1);
          const entry: typeof templateColStyle[number] = {};
          if (tplSt.numFmt) entry.numFmt = tplSt.numFmt;
          if (wsTplCell.border && (wsTplCell.border.top || wsTplCell.border.bottom || wsTplCell.border.left || wsTplCell.border.right)) {
            entry.border = cloneStyleObj(wsTplCell.border);
          }
          if (wsTplCell.alignment) entry.alignment = cloneStyleObj(wsTplCell.alignment);
          if (wsTplCell.font) entry.font = cloneStyleObj(wsTplCell.font);
          templateColStyle[cIdx] = entry;
          break;
        }
      }
    }

    const colMinExpandedWidth: Record<number, number> = {};

    for (let rIdx = 0; rIdx < totalRowsToWrite; rIdx++) {
      const rowArr = sheetRows[rIdx] || [];
      const rowHasAnyDataInNewRow = rowArr.some(v => v !== null && v !== undefined && v !== '');
      const excelRowNum = rIdx + rowOffset;
      const excelRow = ws.getRow(excelRowNum);

      const newRowPx = sheet.rowHeights?.[rIdx];
      const origRowPx = origSnapshot?.rowHeights?.[rIdx];
      if (newRowPx && (!existedInRaw || Math.abs(newRowPx - (origRowPx ?? 0)) >= 2)) {
        excelRow.height = Math.max(6, Number((newRowPx / 1.333).toFixed(1)));
      } else if (isStructurallyShifted && origRowPx && !newRowPx) {
        excelRow.height = sheet.defaultRowHeightPx ? Number((sheet.defaultRowHeightPx / 1.333).toFixed(1)) : 15;
      } else if (existedInRaw && rIdx >= origRowCount && !excelRow.height) {
        if (rowHasAnyDataInNewRow) {
          excelRow.height = templateRowHeight;
        }
      }

      const numCols = Math.max(rowArr.length, sheet.headers?.length || 0, styledMaxCol + 1);
      for (let cIdx = 0; cIdx < numCols; cIdx++) {
        const coord = `${rIdx}-${cIdx}`;
        const cell = excelRow.getCell(cIdx + 1);
        const isMergedChildCell =
          mergedChildWriteSkip.has(coord) ||
          Boolean(cell.isMerged && cell.master && cell.address !== cell.master.address);
        if (isMergedChildCell) {
          // CRITICAL: Never write cell.value onto an ExcelJS merged child cell, or it overwrites cell.master.value!
          continue;
        }

        const targetFormula = sheet.cellFormulas?.[coord] || '';
        const rawVal = rowArr[cIdx];
        const newSt = sheet.cellStyles?.[coord];
        const origSt = origSnapshot?.cellStyles?.[coord];
        const tplDefault = existedInRaw && rIdx >= origRowCount ? templateColStyle[cIdx] : undefined;

        const origVal = origSnapshot?.rows?.[rIdx]?.[cIdx];
        const origFormula = origSnapshot?.cellFormulas?.[coord] || '';
        const origValStr = origVal === null || origVal === undefined ? '' : String(origVal);
        const targetValStr = rawVal === null || rawVal === undefined ? '' : String(rawVal);

        const targetNumFmt = newSt?.numFmt || tplDefault?.numFmt || '';
        const origNumFmt = origSt?.numFmt || '';

        const isCellValueUnchanged =
          existedInRaw &&
          rIdx < origRowCount &&
          origValStr === targetValStr &&
          origFormula === targetFormula;

        let wroteDateCell = false;
        let wroteTimeOnlyCell = false;
        if (!isCellValueUnchanged) {
          if (targetFormula && targetFormula.startsWith('=')) {
            cell.value = { formula: targetFormula.slice(1), result: rawVal ?? undefined };
          } else if (typeof rawVal === 'number') {
            if (isExcelDateNumFmt(targetNumFmt) && rawVal >= 0 && rawVal < 2958466) {
              cell.value = excelSerialToUtcDate(rawVal, wbDate1904);
              wroteDateCell = true;
              wroteTimeOnlyCell = isTimeOnlyNumFmt(targetNumFmt);
            } else {
              cell.value = rawVal;
            }
          } else if (typeof rawVal === 'string') {
            const trimmed = rawVal.trim();
            const shouldTryTime =
              isTimeOnlyNumFmt(targetNumFmt) ||
              isTimeOnlyNumFmt(origNumFmt) ||
              (cell.value instanceof Date &&
                cell.value.getUTCFullYear() <= 1900 &&
                (cell.value.getUTCDate() === 30 || cell.value.getUTCDate() === 31));
            const parsedTimeOnly = shouldTryTime ? parseTimeOnlyToUtcDate(trimmed) : null;

            const shouldTryDate =
              !parsedTimeOnly &&
              (isExcelDateNumFmt(targetNumFmt) ||
                cell.value instanceof Date ||
                isExplicitDateInputString(trimmed));
            const parsedUtcDate = shouldTryDate
              ? parseFlexibleDateToUtcDate(trimmed, targetNumFmt || 'dd/mm/yyyy')
              : null;

            if (parsedTimeOnly) {
              cell.value = parsedTimeOnly;
              wroteDateCell = true;
              wroteTimeOnlyCell = true;
            } else if (parsedUtcDate) {
              cell.value = parsedUtcDate;
              wroteDateCell = true;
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
              if (trimmed && !newSt?.wrapText && !horizontalMergeCheck.has(coord)) {
                const fontBoost = newSt?.bold ? 1.08 : 1;
                const estChars = Math.min(48, Math.ceil(trimmed.split(/\r?\n/)[0].length * fontBoost) + 2.5);
                if (estChars > (colMinExpandedWidth[cIdx] || 0)) {
                  colMinExpandedWidth[cIdx] = estChars;
                }
              }
            }
          } else {
            cell.value = rawVal ?? '';
          }
        }

        // Strict in-place binary patching: isolate cell.style BEFORE any mutation so shared ExcelJS xf styles NEVER bleed across unrelated cells!
        const allowStyleMutation =
          !existedInRaw ||
          rIdx >= origRowCount ||
          isStructurallyShifted ||
          editedStyleCoordsSet === null ||
          editedStyleCoordsSet.has(coord);

        if (!allowStyleMutation) {
          if (wroteDateCell) {
            const finalDateFmt = wroteTimeOnlyCell
              ? (isTimeOnlyNumFmt(origNumFmt) ? origNumFmt : 'h:mm')
              : (isExcelDateNumFmt(origNumFmt) ? origNumFmt : 'dd/mm/yyyy');
            const currentCellFmtNorm = normalizeBuiltInExcelNumFmt(cell.numFmt, wbMeta);
            if (currentCellFmtNorm !== finalDateFmt && cell.numFmt !== finalDateFmt) {
              isolateCellStyle(cell);
              cell.numFmt = finalDateFmt;
            }
            if (!wroteTimeOnlyCell && (colMinExpandedWidth[cIdx] || 0) < 13.5) {
              colMinExpandedWidth[cIdx] = 13.5;
            }
          }
          continue;
        }

        // Strict diff-only style patching: untouched styles keep original theme, tint, fills, borders, numFmt & fonts 100% intact
        if (wroteDateCell) {
          const finalDateFmt = wroteTimeOnlyCell
            ? (isTimeOnlyNumFmt(targetNumFmt) ? targetNumFmt : 'h:mm')
            : (isExcelDateNumFmt(targetNumFmt) ? targetNumFmt : 'dd/mm/yyyy');
          const currentCellFmtNorm = normalizeBuiltInExcelNumFmt(cell.numFmt, wbMeta);
          if (currentCellFmtNorm !== finalDateFmt && cell.numFmt !== finalDateFmt) {
            isolateCellStyle(cell);
            cell.numFmt = finalDateFmt;
          }
          if (!wroteTimeOnlyCell && (colMinExpandedWidth[cIdx] || 0) < 13.5) {
            colMinExpandedWidth[cIdx] = 13.5;
          }
        } else if (targetNumFmt !== origNumFmt) {
          isolateCellStyle(cell);
          if (targetNumFmt) {
            cell.numFmt = targetNumFmt;
          } else if (existedInRaw && rIdx < origRowCount) {
            cell.numFmt = 'General';
          }
        }

        const newBg = normalizeColorHexCompare(newSt?.bgColor);
        const origBg = normalizeColorHexCompare(origSt?.bgColor);
        if (newBg !== origBg) {
          isolateCellStyle(cell);
          if (newBg) {
            cell.fill = {
              type: 'pattern',
              pattern: 'solid',
              fgColor: { argb: hexToArgb(newBg) }
            };
          } else if (existedInRaw) {
            cell.fill = { type: 'pattern', pattern: 'none' };
          }
        }

        const nextTextColor = normalizeColorHexCompare(newSt?.textColor);
        const origTextColor = normalizeColorHexCompare(origSt?.textColor);
        const nextFontFamily = newSt?.fontFamily?.trim() || '';
        const origFontFamily = origSt?.fontFamily?.trim() || '';
        const fontFamilyActuallyChanged = Boolean(nextFontFamily && nextFontFamily !== origFontFamily);

        const fontChanged =
          nextTextColor !== origTextColor ||
          Boolean(newSt?.bold) !== Boolean(origSt?.bold) ||
          Boolean(newSt?.italic) !== Boolean(origSt?.italic) ||
          Boolean(newSt?.underline) !== Boolean(origSt?.underline) ||
          Boolean(newSt?.strike) !== Boolean(origSt?.strike) ||
          (newSt?.fontSize || 0) !== (origSt?.fontSize || 0) ||
          fontFamilyActuallyChanged;
        if (fontChanged && newSt) {
          isolateCellStyle(cell);
          const nextFont: Partial<ExcelJS.Font> = cloneStyleObj(tplDefault?.font || cell.font || {});
          if (fontFamilyActuallyChanged) nextFont.name = nextFontFamily;
          if ((newSt.fontSize || 0) !== (origSt?.fontSize || 0) && newSt.fontSize) nextFont.size = newSt.fontSize;
          if (Boolean(newSt.bold) !== Boolean(origSt?.bold)) nextFont.bold = Boolean(newSt.bold);
          if (Boolean(newSt.italic) !== Boolean(origSt?.italic)) nextFont.italic = Boolean(newSt.italic);
          if (Boolean(newSt.underline) !== Boolean(origSt?.underline)) nextFont.underline = Boolean(newSt.underline);
          if (Boolean(newSt.strike) !== Boolean(origSt?.strike)) nextFont.strike = Boolean(newSt.strike);
          if (nextTextColor !== origTextColor) {
            nextFont.color = nextTextColor ? { argb: hexToArgb(nextTextColor) } : undefined;
          }
          cell.font = nextFont;
        } else if (tplDefault?.font && rowHasAnyDataInNewRow && !newSt?.textColor && !newSt?.bold && !newSt?.italic && !newSt?.fontSize && !newSt?.fontFamily) {
          isolateCellStyle(cell);
          cell.font = cloneStyleObj(tplDefault.font);
        }

        const effectiveNewAlign =
          !newSt?.align && origSt?.align === 'justify' && !editedStyleCoordsSet?.has(coord) && !isStructurallyShifted
            ? 'justify'
            : (newSt?.align || '');
        const alignChanged =
          effectiveNewAlign !== (origSt?.align || '') ||
          (newSt?.valign || '') !== (origSt?.valign || '') ||
          Boolean(newSt?.wrapText) !== Boolean(origSt?.wrapText);
        if (alignChanged) {
          isolateCellStyle(cell);
          const nextAlign: Partial<ExcelJS.Alignment> = cloneStyleObj(tplDefault?.alignment || cell.alignment || {});
          if (effectiveNewAlign !== (origSt?.align || '')) {
            nextAlign.horizontal = effectiveNewAlign ? (effectiveNewAlign as ExcelJS.Alignment['horizontal']) : undefined;
          }
          if ((newSt?.valign || '') !== (origSt?.valign || '')) nextAlign.vertical = newSt?.valign;
          if (Boolean(newSt?.wrapText) !== Boolean(origSt?.wrapText)) nextAlign.wrapText = Boolean(newSt?.wrapText);
          cell.alignment = nextAlign;
        } else if (!existedInRaw && newSt && !cell.alignment?.vertical) {
          isolateCellStyle(cell);
          cell.alignment = { ...(cloneStyleObj(cell.alignment || {})), vertical: 'middle' };
        } else if (tplDefault?.alignment && rawVal !== null && rawVal !== undefined && rawVal !== '' && !newSt?.align && !newSt?.valign && !newSt?.wrapText) {
          isolateCellStyle(cell);
          cell.alignment = cloneStyleObj(tplDefault.alignment);
        }

        const topChanged = normalizeBorderCssCompare(newSt?.borderTop) !== normalizeBorderCssCompare(origSt?.borderTop);
        const rightChanged = normalizeBorderCssCompare(newSt?.borderRight) !== normalizeBorderCssCompare(origSt?.borderRight);
        const bottomChanged = normalizeBorderCssCompare(newSt?.borderBottom) !== normalizeBorderCssCompare(origSt?.borderBottom);
        const leftChanged = normalizeBorderCssCompare(newSt?.borderLeft) !== normalizeBorderCssCompare(origSt?.borderLeft);
        if (topChanged || rightChanged || bottomChanged || leftChanged) {
          isolateCellStyle(cell);
          cell.border = {
            ...cloneStyleObj(tplDefault?.border || cell.border || {}),
            ...(topChanged ? { top: parseSide(newSt?.borderTop) } : {}),
            ...(rightChanged ? { right: parseSide(newSt?.borderRight) } : {}),
            ...(bottomChanged ? { bottom: parseSide(newSt?.borderBottom) } : {}),
            ...(leftChanged ? { left: parseSide(newSt?.borderLeft) } : {})
          };
        } else if (tplDefault?.border && rowHasAnyDataInNewRow && !newSt?.borderTop && !newSt?.borderRight && !newSt?.borderBottom && !newSt?.borderLeft) {
          isolateCellStyle(cell);
          cell.border = cloneStyleObj(tplDefault.border);
        }
      }
    }

    // Never shrink original column widths; only expand upward if a newly edited date/text cell needs room so Excel never shows "###"
    if (existedInRaw) {
      Object.entries(colMinExpandedWidth).forEach(([cStr, neededChars]) => {
        const cNum = Number(cStr) + 1;
        const col = ws.getColumn(cNum);
        const curWidth = typeof col.width === 'number' && col.width > 0 ? col.width : 10;
        if (neededChars > curWidth) {
          col.width = Number(neededChars.toFixed(2));
        }
      });
    }

    // Apply newly created or shifted merges & isolate merged cell styles so edges never bleed
    if (targetMerges.length > 0) {
      for (const m of targetMerges) {
        if (
          !m ||
          !Number.isFinite(m.startRow) ||
          !Number.isFinite(m.startCol) ||
          !Number.isFinite(m.endRow) ||
          !Number.isFinite(m.endCol)
        ) {
          continue;
        }
        const r1 = m.startRow + rowOffset;
        const c1 = m.startCol + 1;
        const r2 = m.endRow + rowOffset;
        const c2 = m.endCol + 1;
        const refRange = `${getExcelColLetter(m.startCol)}${r1}:${getExcelColLetter(m.endCol)}${r2}`;
        const masterCoord = `${m.startRow}-${m.startCol}`;
        const isNewMerge = !existedInRaw || !existingMergesSet.has(refRange);
        const masterStyleEdited = Boolean(editedStyleCoordsSet?.has(masterCoord) || isStructurallyShifted);
        if (isNewMerge) {
          try {
            ws.mergeCells(r1, c1, r2, c2);
          } catch {}
        }
        if (isNewMerge || masterStyleEdited) {
          const masterCell = ws.getRow(r1).getCell(c1);
          const masterSt = sheet.cellStyles?.[masterCoord];
          const topSide = masterSt?.borderTop ? parseSide(masterSt.borderTop) : masterCell.border?.top;
          const rightSide = masterSt?.borderRight ? parseSide(masterSt.borderRight) : masterCell.border?.right;
          const bottomSide = masterSt?.borderBottom ? parseSide(masterSt.borderBottom) : masterCell.border?.bottom;
          const leftSide = masterSt?.borderLeft ? parseSide(masterSt.borderLeft) : masterCell.border?.left;
          const masterFill = masterCell.fill ? cloneStyleObj(masterCell.fill) : undefined;
          const masterAlign = masterCell.alignment ? cloneStyleObj(masterCell.alignment) : undefined;

          for (let mr = r1; mr <= r2; mr++) {
            for (let mc = c1; mc <= c2; mc++) {
              const mCell = ws.getRow(mr).getCell(mc);
              isolateCellStyle(mCell);
              if (masterFill && (mr !== r1 || mc !== c1)) {
                mCell.fill = cloneStyleObj(masterFill);
              }
              if (masterAlign && (mr !== r1 || mc !== c1)) {
                mCell.alignment = cloneStyleObj(masterAlign);
              }
              if (topSide || rightSide || bottomSide || leftSide) {
                const nextBorder: Partial<ExcelJS.Borders> = cloneStyleObj(mCell.border || {});
                if (mr === r1 && topSide) nextBorder.top = cloneStyleObj(topSide);
                if (mr === r2 && bottomSide) nextBorder.bottom = cloneStyleObj(bottomSide);
                if (mc === c1 && leftSide) nextBorder.left = cloneStyleObj(leftSide);
                if (mc === c2 && rightSide) nextBorder.right = cloneStyleObj(rightSide);
                mCell.border = nextBorder;
              }
            }
          }
        }
      }
    }

    // Apply intelligent Auto-Fit only on brand new sheets (!existedInRaw) so existing workbook dimensions remain 1:1
    if (!existedInRaw) {
      const exportColCount = Math.max(sheet.headers?.length || 0, styledMaxCol + 1, 1);
      for (let cIdx = 0; cIdx < exportColCount; cIdx++) {
        const col = ws.getColumn(cIdx + 1);
        const userWidthChars =
          Array.isArray(sheet.colWidths) && typeof sheet.colWidths[cIdx] === 'number' && sheet.colWidths[cIdx] > 0
            ? Number(((sheet.colWidths[cIdx] - 8) / 7.5).toFixed(2))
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
    }

    // Re-embed images only when missing from the underlying worksheet binary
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
          const tlRow = (typeof img.tlRow === 'number' ? img.tlRow : img.top / (sheet.defaultRowHeightPx || DEFAULT_SHEET_ROW_PX)) + (rowOffset - 1);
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

export async function rebuildWorkbookBufferFromDoc(doc: UploadedDocument): Promise<ArrayBuffer> {
  const dataUrl = await rebuildWorkbookBase64FromDocOffThread(doc);
  const bytes = base64ToUint8Array(dataUrl);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export type ExcelTemplateType = 'hoja_vida_equipo' | 'control_mantenimiento' | 'en_blanco';

export async function createExcelDocumentFromTemplate(
  templateType: ExcelTemplateType,
  fileName: string,
  uploadedBy: string,
  folderId?: string
): Promise<Omit<UploadedDocument, 'id'>> {
  const safeFileName = fileName.trim().endsWith('.xlsx') ? fileName.trim() : `${fileName.trim()}.xlsx`;
  const now = new Date();
  const utcToday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const nowIso = now.toISOString();

  const wb = new ExcelJS.Workbook();
  wb.creator = uploadedBy || 'Mantenimiento';
  wb.created = now;
  wb.modified = now;

  const thinSlateBorder: Partial<ExcelJS.Borders> = {
    top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
    right: { style: 'thin', color: { argb: 'FFCBD5E1' } },
    bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
    left: { style: 'thin', color: { argb: 'FFCBD5E1' } }
  };

  if (templateType === 'hoja_vida_equipo') {
    const ws = wb.addWorksheet('Hoja de Vida', { views: [{ showGridLines: true }] });
    ws.properties.defaultRowHeight = 20;
    const widths = [18, 22, 34, 24, 19, 26];
    widths.forEach((w, idx) => { ws.getColumn(idx + 1).width = w; });

    const matrix: (string | Date)[][] = [
      ['HOJA DE VIDA DE EQUIPO — INGENIERÍA Y MANTENIMIENTO', '', '', '', '', ''],
      ['Código / TAG:', 'EQ-001', 'Fecha Registro:', utcToday, 'Estado:', 'OPERATIVO'],
      ['Nombre del Equipo:', 'Bomba / Equipo Principal', 'Área / Ubicación:', 'Cuarto de Máquinas', 'Criticidad:', 'ALTA'],
      ['Marca:', '', 'Modelo:', '', 'No. Serie:', ''],
      ['Voltaje / Fases:', '220V / 3F / 60Hz', 'Potencia (HP / kW):', '', 'Amperaje Nominal:', ''],
      ['', '', '', '', '', ''],
      ['HISTORIAL DE INTERVENCIONES Y MANTENIMIENTOS', '', '', '', '', ''],
      ['Fecha', 'Tipo de Trabajo', 'Descripción Técnica Realizada', 'Repuestos / Materiales', 'Responsable', 'Observaciones'],
      [utcToday, 'Preventivo', 'Inspección inicial y registro de parámetros nominales', 'N/A', uploadedBy, 'Equipo en óptimas condiciones'],
      ['', '', '', '', '', ''],
      ['', '', '', '', '', ''],
      ['', '', '', '', '', '']
    ];

    matrix.forEach((rowVals, rIdx) => {
      const row = ws.getRow(rIdx + 1);
      if (rIdx === 0) row.height = 27;
      else if (rIdx === 6) row.height = 22.5;
      else if (rIdx === 7) row.height = 21;
      else row.height = 20;

      rowVals.forEach((val, cIdx) => {
        const cell = row.getCell(cIdx + 1);
        cell.value = val;
        if (val instanceof Date) {
          cell.numFmt = 'dd/mm/yyyy';
        }
        if (rIdx === 0) {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
          cell.font = { bold: true, size: 13, color: { argb: 'FFFFFFFF' } };
          cell.alignment = { horizontal: 'center', vertical: 'middle' };
          cell.border = thinSlateBorder;
        } else if (rIdx >= 1 && rIdx <= 4) {
          const isLabel = cIdx % 2 === 0;
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: isLabel ? 'FFF1F5F9' : 'FFFFFFFF' } };
          cell.font = { bold: isLabel, size: 11, color: { argb: 'FF0F172A' } };
          cell.alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };
          cell.border = thinSlateBorder;
        } else if (rIdx === 6) {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF065F46' } };
          cell.font = { bold: true, size: 11, color: { argb: 'FFFFFFFF' } };
          cell.alignment = { horizontal: 'center', vertical: 'middle' };
          cell.border = thinSlateBorder;
        } else if (rIdx === 7) {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD1FAE5' } };
          cell.font = { bold: true, size: 11, color: { argb: 'FF064E3B' } };
          cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
          cell.border = {
            ...thinSlateBorder,
            bottom: { style: 'medium', color: { argb: 'FF059669' } }
          };
        } else if (rIdx >= 8) {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFFFF' } };
          cell.font = { size: 11, color: { argb: 'FF1E293B' } };
          cell.alignment = { vertical: 'middle', wrapText: true };
          cell.border = thinSlateBorder;
        }
      });
    });

    ws.mergeCells(1, 1, 1, 6);
    ws.mergeCells(7, 1, 7, 6);
  } else if (templateType === 'control_mantenimiento') {
    const ws = wb.addWorksheet('Control Equipos', { views: [{ showGridLines: true }] });
    ws.properties.defaultRowHeight = 20;
    const widths = [16, 28, 24, 16, 18, 16];
    widths.forEach((w, idx) => { ws.getColumn(idx + 1).width = w; });

    const matrix: (string | Date)[][] = [
      ['CONTROL DE MANTENIMIENTO E INSPECCIONES DE EQUIPOS', '', '', '', '', ''],
      ['TAG Equipo', 'Nombre del Equipo', 'Ubicación / Área', 'Frecuencia', 'Última Revisión', 'Estado'],
      ['BOM-01', 'Bomba Hidroneumática #1', 'Cuarto de Bombas', 'Mensual', utcToday, 'Óptimo'],
      ['CAL-01', 'Caldera Principal', 'Sala de Calderas', 'Quincenal', utcToday, 'Óptimo'],
      ['', '', '', '', '', ''],
      ['', '', '', '', '', ''],
      ['', '', '', '', '', ''],
      ['', '', '', '', '', '']
    ];

    matrix.forEach((rowVals, rIdx) => {
      const row = ws.getRow(rIdx + 1);
      if (rIdx === 0) row.height = 25.5;
      else if (rIdx === 1) row.height = 21;
      else row.height = 20;

      rowVals.forEach((val, cIdx) => {
        const cell = row.getCell(cIdx + 1);
        cell.value = val;
        if (val instanceof Date) {
          cell.numFmt = 'dd/mm/yyyy';
        }
        if (rIdx === 0) {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A8A' } };
          cell.font = { bold: true, size: 12, color: { argb: 'FFFFFFFF' } };
          cell.alignment = { horizontal: 'center', vertical: 'middle' };
          cell.border = thinSlateBorder;
        } else if (rIdx === 1) {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDBEAFE' } };
          cell.font = { bold: true, size: 11, color: { argb: 'FF1E3A8A' } };
          cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
          cell.border = {
            ...thinSlateBorder,
            bottom: { style: 'medium', color: { argb: 'FF2563EB' } }
          };
        } else {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFFFF' } };
          cell.font = { size: 11, color: { argb: 'FF0F172A' } };
          cell.alignment = { vertical: 'middle', wrapText: true };
          cell.border = thinSlateBorder;
        }
      });
    });

    ws.mergeCells(1, 1, 1, 6);
  } else {
    const ws = wb.addWorksheet('Hoja1', { views: [{ showGridLines: true }] });
    ws.properties.defaultRowHeight = 18;
    ws.properties.defaultColWidth = 17;
    for (let c = 1; c <= 8; c++) {
      ws.getColumn(c).width = 17;
    }
    for (let r = 1; r <= 15; r++) {
      const row = ws.getRow(r);
      for (let c = 1; c <= 8; c++) {
        row.getCell(c).value = '';
      }
    }
  }

  const outBuf = (await wb.xlsx.writeBuffer()) as ArrayBuffer;
  const rawBase64 = arrayBufferToBase64DataUrl(outBuf);
  const wbMeta = await extractWorkbookMetaFromXlsxBuffer(outBuf);
  const readWb = new ExcelJS.Workbook();
  await readWb.xlsx.load(outBuf);
  const wbDate1904 = Boolean((readWb.properties as any)?.date1904);
  const sheets = readWb.worksheets.map((ws, idx) =>
    extractSheetSnapshotFromWorksheet(ws, readWb, wbDate1904, wbMeta.themeColors, idx, true, undefined, wbMeta)
  );

  return {
    name: safeFileName,
    uploadDate: nowIso,
    updatedAt: nowIso,
    uploadedBy,
    sizeBytes: outBuf.byteLength,
    type: 'excel',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    originalExtension: 'xlsx',
    sheets,
    totalRows: sheets.reduce((acc, s) => acc + (s.totalRows || s.rows.length), 0),
    totalColumns: Math.max(...sheets.map(s => s.totalColumns || s.headers.length), 1),
    rawBase64,
    masterRawBase64: rawBase64,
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
  let safeName = hasAnyExt ? doc.name : `${doc.name}${fallbackExt}`;
  if (isSpreadsheet && doc.sheetsModifiedAfterRaw && !/\.xlsx$/i.test(safeName)) {
    safeName = `${safeName.replace(/\.[a-z0-9]+$/i, '')}.xlsx`;
  }

  // Para descarga 1:1 exacta sin alteraciones, priorizar el binario original guardado en PostgreSQL
  if (doc.id && !doc.sheetsModifiedAfterRaw) {
    try {
      const versionKey = doc.sha256 || (doc.version !== undefined ? `v${doc.version}` : '') || doc.updatedAt || '';
      const versionParam = versionKey ? `v=${encodeURIComponent(versionKey)}` : '';
      const targetEndpoint = isSpreadsheet
        ? `/api/uploaded-documents/${encodeURIComponent(doc.id)}/download${versionParam ? `?${versionParam}` : ''}`
        : `/api/files/${encodeURIComponent(doc.storedFileId || doc.id)}/view?download=1${versionParam ? `&${versionParam}` : ''}`;
      const res = await fetch(targetEndpoint, { cache: 'no-store' });
      if (res.ok) {
        const blob = await res.blob();
        if (blob.size > 0) {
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
      }
    } catch {}
  }

  let base64ToUse = doc.sheetsModifiedAfterRaw
    ? await rebuildWorkbookBase64FromDocOffThread(doc)
    : (doc.masterRawBase64 || doc.rawBase64);

  if (!base64ToUse && isSpreadsheet) {
    base64ToUse = await rebuildWorkbookBase64FromDocOffThread(doc);
  }
  if (!base64ToUse) {
    throw new Error('No se encontró el binario original del archivo.');
  }

  const bytes = base64ToUint8Array(base64ToUse);
  const mime = isSpreadsheet
    ? (!doc.sheetsModifiedAfterRaw && doc.originalExtension === 'xls'
        ? 'application/vnd.ms-excel'
        : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    : (doc.mimeType || inferMimeFromFile(safeName));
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
