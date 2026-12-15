import type { Cell, CellWithRowAndCol, Sheet } from '@fortune-sheet/core';
import type {
  CellStyleInfo,
  ExcelMergeRange,
  ExcelSheetImage,
  UploadedDocument,
  UploadedDocumentSheet
} from '../types';
import {
  excelSerialToUtcDate,
  formatNumberWithExcelNumFmt,
  formatUtcDateValue,
  formatUtcDateWithNumFmt,
  getExcelColLetter,
  isExcelDateNumFmt
} from './excelEngine';

// Mapeo exacto entre CSS de borde (ExcelJS -> App) y códigos numéricos de borde de FortuneSheet
// 1: thin, 3: dotted, 4: dashed, 7: double, 8: medium, 13: thick
function cssBorderToFortuneSide(css?: string): { style: number; color: string } | undefined {
  if (!css) return undefined;
  const trimmed = css.trim();
  if (!trimmed) return undefined;
  const colorMatch = /#[0-9A-Fa-f]{3,8}/.exec(trimmed);
  const color = colorMatch ? colorMatch[0].toUpperCase() : '#94A3B8';
  let style = 1; // thin
  if (trimmed.includes('double')) style = 7;
  else if (trimmed.includes('3px') || trimmed.includes('thick')) style = 13;
  else if (trimmed.includes('2px') || trimmed.includes('medium')) style = 8;
  else if (trimmed.includes('dashed')) style = 4;
  else if (trimmed.includes('dotted')) style = 3;
  return { style, color };
}

function normalizeCssColorToHex(val: unknown): string | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('#')) {
    const clean = trimmed.slice(1);
    if (/^[0-9A-Fa-f]{3}$/.test(clean)) {
      return `#${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`.toUpperCase();
    }
    if (/^[0-9A-Fa-f]{6}$/.test(clean)) {
      return `#${clean.toUpperCase()}`;
    }
    if (/^[0-9A-Fa-f]{8}$/.test(clean)) {
      return `#${clean.slice(0, 6).toUpperCase()}`;
    }
    return undefined;
  }
  const rgbMatch = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([0-9.]+))?\s*\)$/i.exec(trimmed);
  if (rgbMatch) {
    const alpha = rgbMatch[4] !== undefined ? Number(rgbMatch[4]) : 1;
    if (!isNaN(alpha) && alpha <= 0) return undefined;
    const toHex = (nStr: string) =>
      Math.max(0, Math.min(255, Number(nStr)))
        .toString(16)
        .padStart(2, '0')
        .toUpperCase();
    return `#${toHex(rgbMatch[1])}${toHex(rgbMatch[2])}${toHex(rgbMatch[3])}`;
  }
  return undefined;
}

function isExplicitDateLikeText(val: unknown): boolean {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed) return false;
  return (
    /^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?$/.test(trimmed) ||
    /^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?$/.test(trimmed)
  );
}

function fortuneSideToCssBorder(side: any): string | undefined {
  if (!side || typeof side !== 'object') return undefined;
  const color = normalizeCssColorToHex(side.color) || (typeof side.color === 'string' && side.color ? side.color : '#94A3B8');
  const styleNum = Number(side.style || 1);
  if (styleNum === 7) return `3px double ${color}`;
  if (styleNum === 13) return `3px solid ${color}`;
  if (styleNum === 8) return `2px solid ${color}`;
  if (styleNum === 4 || styleNum === 9) return `1px dashed ${color}`;
  if (styleNum === 3) return `1px dotted ${color}`;
  return `1px solid ${color}`;
}

function alignToFortuneHt(align?: CellStyleInfo['align']): number | undefined {
  if (align === 'center') return 0;
  if (align === 'left') return 1;
  if (align === 'right') return 2;
  return undefined;
}

function fortuneHtToAlign(ht?: number | string): CellStyleInfo['align'] | undefined {
  if (ht === undefined || ht === null || ht === '') return undefined;
  const s = String(ht).trim().toLowerCase();
  if (s === '0' || s === 'center') return 'center';
  if (s === '1' || s === 'left') return 'left';
  if (s === '2' || s === 'right') return 'right';
  return undefined;
}

function valignToFortuneVt(valign?: CellStyleInfo['valign']): number | undefined {
  if (valign === 'middle') return 0;
  if (valign === 'top') return 1;
  if (valign === 'bottom') return 2;
  return undefined;
}

function fortuneVtToValign(vt?: number | string): CellStyleInfo['valign'] | undefined {
  if (vt === undefined || vt === null || vt === '') return undefined;
  const s = String(vt).trim().toLowerCase();
  if (s === '0' || s === 'middle') return 'middle';
  if (s === '1' || s === 'top') return 'top';
  if (s === '2' || s === 'bottom') return 'bottom';
  return undefined;
}

const FORTUNE_FONT_ARRAY = [
  'Times New Roman',
  'Arial',
  'Tahoma',
  'Verdana',
  'Microsoft YaHei',
  'SimSun',
  'SimHei',
  'KaiTi',
  'FangSong',
  'NSimSun',
  'STXinwei',
  'STXingkai',
  'STLiti'
];

function resolveFortuneFontFamily(ffVal: unknown, fallback?: string): string | undefined {
  if (typeof ffVal === 'number' && Number.isFinite(ffVal)) {
    const idx = Math.trunc(ffVal);
    if (idx >= 0 && idx < FORTUNE_FONT_ARRAY.length) return FORTUNE_FONT_ARRAY[idx];
    return fallback;
  }
  if (typeof ffVal === 'string') {
    const trimmed = ffVal.trim();
    if (!trimmed) return fallback;
    if (/^\d+$/.test(trimmed)) {
      const idx = Number(trimmed);
      if (idx >= 0 && idx < FORTUNE_FONT_ARRAY.length) return FORTUNE_FONT_ARRAY[idx];
    }
    return trimmed;
  }
  return fallback;
}

function parseIsoUtcDate(val: string): Date | null {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?Z?)?$/.exec(val.trim());
  if (!m) return null;
  const dt = new Date(
    Date.UTC(
      Number(m[1]),
      Number(m[2]) - 1,
      Number(m[3]),
      m[4] ? Number(m[4]) : 0,
      m[5] ? Number(m[5]) : 0,
      m[6] ? Number(m[6]) : 0
    )
  );
  return isNaN(dt.getTime()) ? null : dt;
}

function isTruthyStyleFlag(val: unknown): boolean {
  return val === 1 || val === '1' || val === true || val === 'true';
}

/**
 * Convierte el UploadedDocument almacenado en PostgreSQL a formato Sheet[] de FortuneSheet
 * conservando colores, bordes, anchos de columna, alturas de fila, merges, fuentes, alineación,
 * paneles congelados y fórmulas al 100%.
 */
export function uploadedDocToFortuneSheets(doc: UploadedDocument): Sheet[] {
  const sourceSheets = doc.sheets && doc.sheets.length > 0 ? doc.sheets : [];

  return sourceSheets.map((sheet, sIdx) => {
    const isRawGrid = sheet.isRawGrid !== false;
    const rowOffset = isRawGrid ? 0 : 1;

    const rawRows = Array.isArray(sheet.rows) ? sheet.rows : [];
    const headerLen = Array.isArray(sheet.headers) ? sheet.headers.length : 0;
    const maxRowWidth = rawRows.reduce((max, r) => Math.max(max, Array.isArray(r) ? r.length : 0), headerLen);

    let maxImageRow = 0;
    let maxImageCol = 0;
    if (Array.isArray(sheet.images)) {
      for (const img of sheet.images) {
        if (!img) continue;
        const rEnd = Math.ceil(Math.max(img.brRow ?? (img.tlRow ?? 0) + 4, (img.tlRow ?? 0) + 2)) + rowOffset;
        const cEnd = Math.ceil(Math.max(img.brCol ?? (img.tlCol ?? 0) + 3, (img.tlCol ?? 0) + 2));
        if (rEnd > maxImageRow) maxImageRow = rEnd;
        if (cEnd > maxImageCol) maxImageCol = cEnd;
      }
    }

    let maxMergeEndRow = 0;
    let maxMergeEndCol = 0;
    const mergeMap: Record<string, { r: number; c: number; rs: number; cs: number }> = {};
    const mergeMasterByCoord = new Map<string, { r: number; c: number; rs: number; cs: number }>();
    const mergeSlaveByCoord = new Map<string, { r: number; c: number }>();

    if (Array.isArray(sheet.merges)) {
      for (const m of sheet.merges) {
        if (
          !m ||
          !Number.isFinite(m.startRow) ||
          !Number.isFinite(m.startCol) ||
          !Number.isFinite(m.endRow) ||
          !Number.isFinite(m.endCol) ||
          m.startRow < 0 ||
          m.startCol < 0 ||
          m.endRow < m.startRow ||
          m.endCol < m.startCol
        ) {
          continue;
        }
        const sr = Math.trunc(m.startRow) + rowOffset;
        const sc = Math.trunc(m.startCol);
        const er = Math.trunc(m.endRow) + rowOffset;
        const ec = Math.trunc(m.endCol);
        const rs = Math.max(1, er - sr + 1);
        const cs = Math.max(1, ec - sc + 1);
        if (er + 1 > maxMergeEndRow) maxMergeEndRow = er + 1;
        if (ec + 1 > maxMergeEndCol) maxMergeEndCol = ec + 1;
        if (rs === 1 && cs === 1) continue;
        const mcMaster = { r: sr, c: sc, rs, cs };
        mergeMap[`${sr}_${sc}`] = mcMaster;
        mergeMasterByCoord.set(`${sr}-${sc}`, mcMaster);
        for (let r = sr; r < sr + rs; r++) {
          for (let c = sc; c < sc + cs; c++) {
            if (r === sr && c === sc) continue;
            mergeSlaveByCoord.set(`${r}-${c}`, { r: sr, c: sc });
          }
        }
      }
    }

    let maxStyledRow = 0;
    let maxStyledCol = 0;
    if (sheet.cellStyles) {
      for (const coord of Object.keys(sheet.cellStyles)) {
        const [rStr, cStr] = coord.split('-');
        const rNum = Number(rStr);
        const cNum = Number(cStr);
        if (Number.isFinite(rNum) && rNum >= 0 && rNum + rowOffset + 1 > maxStyledRow) {
          maxStyledRow = rNum + rowOffset + 1;
        }
        if (Number.isFinite(cNum) && cNum >= 0 && cNum + 1 > maxStyledCol) {
          maxStyledCol = cNum + 1;
        }
      }
    }

    const dataRowCount = rawRows.length + rowOffset;
    const minVisibleRows = Math.max(dataRowCount + 12, maxMergeEndRow + 8, maxStyledRow + 4, maxImageRow + 4, 35);
    const minVisibleCols = Math.max(maxRowWidth + 4, maxMergeEndCol + 4, maxStyledCol + 2, maxImageCol + 2, 16);

    const columnlen: Record<string, number> = {};
    if (Array.isArray(sheet.colWidths)) {
      sheet.colWidths.forEach((px, cIdx) => {
        if (typeof px === 'number' && Number.isFinite(px) && px > 0) {
          columnlen[String(cIdx)] = Math.round(px);
        }
      });
    } else if (!isRawGrid && Array.isArray(sheet.headers)) {
      sheet.headers.forEach((_, cIdx) => {
        columnlen[String(cIdx)] = 140;
      });
    }

    const rowlen: Record<string, number> = {};
    if (sheet.rowHeights) {
      Object.entries(sheet.rowHeights).forEach(([rKey, px]) => {
        const rNum = Number(rKey);
        if (Number.isFinite(rNum) && rNum >= 0 && typeof px === 'number' && Number.isFinite(px) && px > 0) {
          rowlen[String(rNum + rowOffset)] = Math.round(px);
        }
      });
    }

    const borderInfo: any[] = [];
    const celldata: CellWithRowAndCol[] = [];
    const seenCoords = new Set<string>();

    // Si es hoja legacy (!isRawGrid), escribir encabezados en fila 0 con estilo corporativo
    if (!isRawGrid && Array.isArray(sheet.headers)) {
      sheet.headers.forEach((hdr, cIdx) => {
        seenCoords.add(`0-${cIdx}`);
        celldata.push({
          r: 0,
          c: cIdx,
          v: {
            v: hdr ?? '',
            m: String(hdr ?? ''),
            bg: sheet.headerBgColor || '#0F766E',
            fc: sheet.headerTextColor || '#FFFFFF',
            bl: 1,
            fs: 11,
            ht: 0,
            vt: 0
          }
        });
      });
    }

    // Recorrer filas de datos + estilos
    for (let rIdx = 0; rIdx < rawRows.length; rIdx++) {
      const fRow = rIdx + rowOffset;
      const rowArr = Array.isArray(rawRows[rIdx]) ? rawRows[rIdx] : [];
      const rowCols = Math.max(rowArr.length, maxRowWidth);

      for (let cIdx = 0; cIdx < rowCols; cIdx++) {
        const coord = `${rIdx}-${cIdx}`;
        const rawVal = rowArr[cIdx];
        const st = sheet.cellStyles?.[coord];
        const formula = sheet.cellFormulas?.[coord];
        const displayVal = sheet.cellDisplayValues?.[coord];
        const mcMaster = mergeMasterByCoord.get(`${fRow}-${cIdx}`);
        const mcSlave = mergeSlaveByCoord.get(`${fRow}-${cIdx}`);

        const hasVal = rawVal !== null && rawVal !== undefined && rawVal !== '';
        const hasFormula = Boolean(formula);
        const hasStyle = Boolean(st && Object.keys(st).length > 0);

        if (st && (st.borderTop || st.borderRight || st.borderBottom || st.borderLeft)) {
          borderInfo.push({
            rangeType: 'cell',
            value: {
              row_index: fRow,
              col_index: cIdx,
              t: cssBorderToFortuneSide(st.borderTop) || null,
              r: cssBorderToFortuneSide(st.borderRight) || null,
              b: cssBorderToFortuneSide(st.borderBottom) || null,
              l: cssBorderToFortuneSide(st.borderLeft) || null
            }
          });
        }

        if (!hasVal && !hasFormula && !hasStyle && !mcMaster && !mcSlave) {
          continue;
        }

        const isCoveredSlave = Boolean(mcSlave && !mcMaster);
        const cellObj: Cell = {};
        if (!isCoveredSlave) {
          if (hasVal) {
            const normalizedRaw =
              (rawVal as unknown) instanceof Date ? formatUtcDateValue(rawVal as unknown as Date) : rawVal;
            cellObj.v = normalizedRaw as string | number | boolean;
            const isDateStyleFmt = Boolean(st?.numFmt && isExcelDateNumFmt(st.numFmt));
            const fallbackFormattedDate =
              isDateStyleFmt && typeof normalizedRaw === 'number' && normalizedRaw >= 0 && normalizedRaw < 2958466
                ? formatUtcDateWithNumFmt(excelSerialToUtcDate(normalizedRaw), st?.numFmt)
                : isDateStyleFmt && typeof normalizedRaw === 'string'
                  ? (() => {
                      const isoDt = parseIsoUtcDate(normalizedRaw);
                      return isoDt ? formatUtcDateWithNumFmt(isoDt, st?.numFmt) : undefined;
                    })()
                  : undefined;
            const fallbackFormattedNum =
              !isDateStyleFmt && typeof normalizedRaw === 'number' && st?.numFmt
                ? formatNumberWithExcelNumFmt(normalizedRaw, st.numFmt)
                : undefined;
            cellObj.m =
              displayVal !== undefined && displayVal !== ''
                ? displayVal
                : fallbackFormattedDate !== undefined
                  ? fallbackFormattedDate
                  : fallbackFormattedNum !== undefined
                    ? fallbackFormattedNum
                    : String(normalizedRaw);
          }
          if (hasFormula && formula) {
            cellObj.f = formula.startsWith('=') ? formula : `=${formula}`;
          }
        }
        if (mcMaster) {
          cellObj.mc = mcMaster;
        } else if (mcSlave) {
          cellObj.mc = mcSlave;
        }

        if (st) {
          if (st.bgColor) cellObj.bg = st.bgColor;
          if (st.textColor) cellObj.fc = st.textColor;
          if (st.bold) cellObj.bl = 1;
          if (st.italic) cellObj.it = 1;
          if (st.underline) cellObj.un = 1;
          if (st.strike) cellObj.cl = 1;
          if (typeof st.fontSize === 'number') cellObj.fs = st.fontSize;
          if (typeof st.fontFamily === 'string' && st.fontFamily) cellObj.ff = st.fontFamily;
          const ht = alignToFortuneHt(st.align);
          if (ht !== undefined) cellObj.ht = ht;
          const vt = valignToFortuneVt(st.valign);
          if (vt !== undefined) cellObj.vt = vt;
          if (st.wrapText) cellObj.tb = '2';
          if (st.numFmt) {
            const isDateFmt = isExcelDateNumFmt(st.numFmt);
            cellObj.ct = {
              fa: st.numFmt,
              t: isDateFmt ? (typeof rawVal === 'number' ? 'd' : 'g') : typeof rawVal === 'number' ? 'n' : 'g'
            };
          }
        }

        seenCoords.add(`${fRow}-${cIdx}`);
        celldata.push({ r: fRow, c: cIdx, v: cellObj });
      }
    }

    // Celdas estilizadas fuera del rango de filas actual (si existieran)
    if (sheet.cellStyles) {
      Object.entries(sheet.cellStyles).forEach(([coord, st]) => {
        const [rStr, cStr] = coord.split('-');
        const rIdx = Number(rStr);
        const cIdx = Number(cStr);
        if (isNaN(rIdx) || isNaN(cIdx)) return;
        const fRow = rIdx + rowOffset;
        if (seenCoords.has(`${fRow}-${cIdx}`)) return;
        const cellObj: Cell = {};
        if (st.bgColor) cellObj.bg = st.bgColor;
        if (st.textColor) cellObj.fc = st.textColor;
        if (st.bold) cellObj.bl = 1;
        if (st.italic) cellObj.it = 1;
        if (st.underline) cellObj.un = 1;
        if (st.strike) cellObj.cl = 1;
        if (typeof st.fontSize === 'number') cellObj.fs = st.fontSize;
        if (typeof st.fontFamily === 'string' && st.fontFamily) cellObj.ff = st.fontFamily;
        const ht = alignToFortuneHt(st.align);
        if (ht !== undefined) cellObj.ht = ht;
        const vt = valignToFortuneVt(st.valign);
        if (vt !== undefined) cellObj.vt = vt;
        if (st.wrapText) cellObj.tb = '2';
        if (st.numFmt) cellObj.ct = { fa: st.numFmt, t: isExcelDateNumFmt(st.numFmt) ? 'd' : 'g' };

        if (st.borderTop || st.borderRight || st.borderBottom || st.borderLeft) {
          borderInfo.push({
            rangeType: 'cell',
            value: {
              row_index: fRow,
              col_index: cIdx,
              t: cssBorderToFortuneSide(st.borderTop) || null,
              r: cssBorderToFortuneSide(st.borderRight) || null,
              b: cssBorderToFortuneSide(st.borderBottom) || null,
              l: cssBorderToFortuneSide(st.borderLeft) || null
            }
          });
        }
        const mcMasterOutside = mergeMasterByCoord.get(`${fRow}-${cIdx}`);
        const mcSlaveOutside = mergeSlaveByCoord.get(`${fRow}-${cIdx}`);
        if (mcMasterOutside) {
          cellObj.mc = mcMasterOutside;
        } else if (mcSlaveOutside) {
          cellObj.mc = mcSlaveOutside;
        }
        celldata.push({ r: fRow, c: cIdx, v: cellObj });
      });
    }

    let frozen: Sheet['frozen'] = undefined;
    const fRows = (sheet.frozenRows || 0) + rowOffset;
    const fCols = sheet.frozenCols || 0;
    if (fRows > 0 && fCols > 0) {
      frozen = { type: 'rangeBoth', range: { row_focus: fRows - 1, column_focus: fCols - 1 } };
    } else if (fRows > 0) {
      frozen = { type: 'rangeRow', range: { row_focus: fRows - 1, column_focus: 0 } };
    } else if (fCols > 0) {
      frozen = { type: 'rangeColumn', range: { row_focus: 0, column_focus: fCols - 1 } };
    }

    const defaultColW = sheet.defaultColWidthPx || 83;
    const defaultRowH = sheet.defaultRowHeightPx || 20;

    const getFortuneColStartPx = (colFloat: number) => {
      const whole = Math.max(0, Math.floor(colFloat));
      const frac = Math.max(0, colFloat - whole);
      let px = 0;
      for (let c = 0; c < whole; c++) {
        px += (columnlen[String(c)] ?? defaultColW) + 1;
      }
      px += frac * ((columnlen[String(whole)] ?? defaultColW) + 1);
      return px;
    };

    const getFortuneRowStartPx = (rowFloat: number) => {
      const whole = Math.max(0, Math.floor(rowFloat));
      const frac = Math.max(0, rowFloat - whole);
      let px = 0;
      for (let r = 0; r < whole; r++) {
        px += (rowlen[String(r)] ?? defaultRowH) + 1;
      }
      px += frac * ((rowlen[String(whole)] ?? defaultRowH) + 1);
      return px;
    };

    const images =
      Array.isArray(sheet.images) && sheet.images.length > 0
        ? sheet.images
            .filter((img) => Boolean(img && img.src))
            .map((img, iIdx) => {
              let leftPx = Math.max(0, Math.round(img.left || 0));
              let topPx = Math.max(0, Math.round((img.top || 0) + rowOffset * (defaultRowH + 1)));
              let widthPx = Math.max(16, Math.round(img.width || 120));
              let heightPx = Math.max(16, Math.round(img.height || 60));

              if (typeof img.tlCol === 'number' && typeof img.tlRow === 'number') {
                leftPx = Math.max(0, Math.round(getFortuneColStartPx(img.tlCol)));
                topPx = Math.max(0, Math.round(getFortuneRowStartPx(img.tlRow + rowOffset)));
                if (typeof img.brCol === 'number' && typeof img.brRow === 'number') {
                  const boxW = Math.max(16, Math.round(getFortuneColStartPx(img.brCol) - leftPx));
                  const boxH = Math.max(16, Math.round(getFortuneRowStartPx(img.brRow + rowOffset) - topPx));
                  if (img.width > 0 && img.height > 0) {
                    const savedRatio = img.width / img.height;
                    const boxRatio = boxW / boxH;
                    if (Math.abs(boxRatio - savedRatio) / Math.max(0.01, savedRatio) > 0.08) {
                      if (boxRatio > savedRatio) {
                        heightPx = boxH;
                        widthPx = Math.max(16, Math.round(heightPx * savedRatio));
                      } else {
                        widthPx = boxW;
                        heightPx = Math.max(16, Math.round(widthPx / savedRatio));
                      }
                    } else {
                      widthPx = boxW;
                      heightPx = boxH;
                    }
                  } else {
                    widthPx = boxW;
                    heightPx = boxH;
                  }
                }
              }

              return {
                id: img.id || `${doc.id}_s${sIdx}_img_${iIdx}`,
                src: img.src,
                left: leftPx,
                top: topPx,
                width: widthPx,
                height: heightPx
              };
            })
        : undefined;

    return {
      id: `${doc.id}_sheet_${sIdx}`,
      name: sheet.name || `Hoja ${sIdx + 1}`,
      color: sheet.tabColor || undefined,
      order: sIdx,
      status: sIdx === 0 ? 1 : 0,
      hide: 0,
      row: minVisibleRows,
      column: minVisibleCols,
      showGridLines: sheet.showGridLines === false ? 0 : 1,
      defaultColWidth: defaultColW,
      defaultRowHeight: defaultRowH,
      celldata,
      images,
      luckysheet_select_save: [
        {
          row: [0, 0],
          column: [0, 0],
          row_focus: 0,
          column_focus: 0
        }
      ],
      config: {
        columnlen,
        rowlen,
        merge: mergeMap,
        borderInfo
      },
      frozen
    };
  });
}

/**
 * Extrae el estado completo de FortuneSheet (Sheet[]) de vuelta a UploadedDocumentSheet[]
 * preservando cada celda, fórmula, color, borde, merge, ancho y alto para PostgreSQL y ExcelJS.
 */
export function fortuneSheetsToUploadedSheets(
  fortuneSheets: Sheet[],
  prevSheets?: UploadedDocumentSheet[],
  editedStyleCoordsBySheet?: Record<number, Set<string>>
): UploadedDocumentSheet[] {
  return (fortuneSheets || []).map((fs, sIdx) => {
    const prevSheet =
      prevSheets?.find(ps => ps && fs.name && ps.name === fs.name) ||
      prevSheets?.[sIdx];
    const sheetEditedCoords = editedStyleCoordsBySheet?.[sIdx];
    const mergedEditedStyleCoords =
      editedStyleCoordsBySheet !== undefined
        ? Array.from(new Set([...(prevSheet?.editedStyleCoords || []), ...(sheetEditedCoords ? Array.from(sheetEditedCoords) : [])]))
        : prevSheet?.editedStyleCoords;
    const editedSet = mergedEditedStyleCoords ? new Set(mergedEditedStyleCoords) : null;

    // Recolectar celdas desde `data` (matriz 2D activa en FortuneSheet) o `celldata`
    const cellMap = new Map<string, Cell>();
    let maxUsedRow = 0;
    let maxUsedCol = 0;

    if (Array.isArray(fs.data) && fs.data.length > 0) {
      for (let r = 0; r < fs.data.length; r++) {
        const rowArr = fs.data[r];
        if (!Array.isArray(rowArr)) continue;
        for (let c = 0; c < rowArr.length; c++) {
          const cell = rowArr[c];
          if (cell && typeof cell === 'object') {
            const hasAlign = cell.ht !== undefined && cell.ht !== null && (cell.ht as unknown) !== '';
            const hasValign = cell.vt !== undefined && cell.vt !== null && (cell.vt as unknown) !== '';
            const hasWrap = cell.tb !== undefined && cell.tb !== null && cell.tb !== '';
            const hasFont =
              (cell.fs !== undefined && cell.fs !== null && (cell.fs as unknown) !== '') ||
              Boolean(cell.ff);
            const hasInlineRuns = Array.isArray(cell.ct?.s) && cell.ct.s.length > 0;
            const hasCt = Boolean(cell.ct && (cell.ct.fa || hasInlineRuns));
            const hasContent =
              (cell.v !== undefined && cell.v !== null && cell.v !== '') ||
              (cell.m !== undefined && cell.m !== null && cell.m !== '') ||
              Boolean(cell.f) ||
              Boolean(cell.bg) ||
              Boolean(cell.fc) ||
              isTruthyStyleFlag(cell.bl) ||
              isTruthyStyleFlag(cell.it) ||
              isTruthyStyleFlag(cell.un) ||
              isTruthyStyleFlag(cell.cl) ||
              Boolean(cell.mc) ||
              hasAlign ||
              hasValign ||
              hasWrap ||
              hasFont ||
              hasCt;
            if (hasContent) {
              cellMap.set(`${r}-${c}`, cell);
              if (r > maxUsedRow) maxUsedRow = r;
              if (c > maxUsedCol) maxUsedCol = c;
            }
          }
        }
      }
    } else if (Array.isArray(fs.celldata)) {
      for (const item of fs.celldata) {
        if (!item || !item.v) continue;
        cellMap.set(`${item.r}-${item.c}`, item.v);
        if (item.r > maxUsedRow) maxUsedRow = item.r;
        if (item.c > maxUsedCol) maxUsedCol = item.c;
      }
    }

    // Reconstruir bordes desde config.borderInfo (soporta tanto rangeType='cell' como rangeType='range')
    const bordersByCoord = new Map<
      string,
      { top?: string; right?: string; bottom?: string; left?: string }
    >();

    const setBorderSide = (
      r: number,
      c: number,
      side: 'top' | 'right' | 'bottom' | 'left',
      css?: string
    ) => {
      if (!css || r < 0 || c < 0) return;
      const key = `${r}-${c}`;
      const cur = bordersByCoord.get(key) || {};
      cur[side] = css;
      bordersByCoord.set(key, cur);
      if (r > maxUsedRow) maxUsedRow = r;
      if (c > maxUsedCol) maxUsedCol = c;
    };

    if (Array.isArray(fs.config?.borderInfo)) {
      for (const bItem of fs.config.borderInfo) {
        if (!bItem) continue;
        if (bItem.rangeType === 'cell' && bItem.value) {
          const r = Number(bItem.value.row_index);
          const c = Number(bItem.value.col_index);
          if (!isNaN(r) && !isNaN(c)) {
            if (bItem.value.t) setBorderSide(r, c, 'top', fortuneSideToCssBorder(bItem.value.t));
            if (bItem.value.r) setBorderSide(r, c, 'right', fortuneSideToCssBorder(bItem.value.r));
            if (bItem.value.b) setBorderSide(r, c, 'bottom', fortuneSideToCssBorder(bItem.value.b));
            if (bItem.value.l) setBorderSide(r, c, 'left', fortuneSideToCssBorder(bItem.value.l));
          }
        } else if (bItem.rangeType === 'range' && Array.isArray(bItem.range)) {
          const css = fortuneSideToCssBorder({ style: bItem.style || 1, color: bItem.color || '#0F172A' });
          const bType = String(bItem.borderType || 'border-all');
          for (const rng of bItem.range) {
            const r0 = rng.row?.[0] ?? 0;
            const r1 = rng.row?.[1] ?? r0;
            const c0 = rng.column?.[0] ?? 0;
            const c1 = rng.column?.[1] ?? c0;
            for (let r = r0; r <= r1; r++) {
              for (let c = c0; c <= c1; c++) {
                if (bType === 'border-none') {
                  bordersByCoord.delete(`${r}-${c}`);
                } else if (bType === 'border-all') {
                  setBorderSide(r, c, 'top', css);
                  setBorderSide(r, c, 'right', css);
                  setBorderSide(r, c, 'bottom', css);
                  setBorderSide(r, c, 'left', css);
                } else if (bType === 'border-inside') {
                  if (r > r0) setBorderSide(r, c, 'top', css);
                  if (r < r1) setBorderSide(r, c, 'bottom', css);
                  if (c > c0) setBorderSide(r, c, 'left', css);
                  if (c < c1) setBorderSide(r, c, 'right', css);
                } else if (bType === 'border-horizontal') {
                  if (r > r0) setBorderSide(r, c, 'top', css);
                  if (r < r1) setBorderSide(r, c, 'bottom', css);
                } else if (bType === 'border-vertical') {
                  if (c > c0) setBorderSide(r, c, 'left', css);
                  if (c < c1) setBorderSide(r, c, 'right', css);
                } else {
                  if (bType === 'border-top' || (bType === 'border-outside' && r === r0)) setBorderSide(r, c, 'top', css);
                  if (bType === 'border-bottom' || (bType === 'border-outside' && r === r1)) setBorderSide(r, c, 'bottom', css);
                  if (bType === 'border-left' || (bType === 'border-outside' && c === c0)) setBorderSide(r, c, 'left', css);
                  if (bType === 'border-right' || (bType === 'border-outside' && c === c1)) setBorderSide(r, c, 'right', css);
                }
              }
            }
          }
        }
      }
    }

    // Reconstruir merges
    const merges: ExcelMergeRange[] = [];
    if (fs.config?.merge && typeof fs.config.merge === 'object') {
      Object.values(fs.config.merge).forEach((m: any) => {
        if (
          !m ||
          typeof m.r !== 'number' ||
          typeof m.c !== 'number' ||
          !Number.isFinite(m.r) ||
          !Number.isFinite(m.c) ||
          m.r < 0 ||
          m.c < 0
        ) {
          return;
        }
        const rs = Number.isFinite(Number(m.rs)) && Number(m.rs) >= 1 ? Math.trunc(Number(m.rs)) : 1;
        const cs = Number.isFinite(Number(m.cs)) && Number(m.cs) >= 1 ? Math.trunc(Number(m.cs)) : 1;
        const sr = Math.trunc(m.r);
        const sc = Math.trunc(m.c);
        const endRow = sr + rs - 1;
        const endCol = sc + cs - 1;
        merges.push({ startRow: sr, startCol: sc, endRow, endCol });
        if (endRow > maxUsedRow) maxUsedRow = endRow;
        if (endCol > maxUsedCol) maxUsedCol = endCol;
      });
    }

    const prevRowLen = prevSheet?.rows?.length || 0;
    const prevColLen = prevSheet?.headers?.length || 0;
    const finalRowsCount = Math.max(maxUsedRow + 1, Math.min(prevRowLen, 20), 8);
    const finalColsCount = Math.max(maxUsedCol + 1, Math.min(prevColLen, 10), 6);

    const headers = Array.from({ length: finalColsCount }, (_, i) => getExcelColLetter(i));
    const colWidths: number[] = [];
    for (let c = 0; c < finalColsCount; c++) {
      const cfgW = fs.config?.columnlen?.[String(c)];
      const prevW = prevSheet?.colWidths?.[c];
      colWidths.push(typeof cfgW === 'number' && cfgW > 0 ? Math.round(cfgW) : (prevW || 115));
    }

    const rowHeights: Record<number, number> = {};
    if (fs.config?.rowlen) {
      Object.entries(fs.config.rowlen).forEach(([rKey, px]) => {
        const rNum = Number(rKey);
        if (!isNaN(rNum) && typeof px === 'number' && px > 0 && rNum < finalRowsCount) {
          rowHeights[rNum] = Math.round(px);
        }
      });
    }

    const rows: (string | number | boolean | null)[][] = [];
    const cellStyles: Record<string, CellStyleInfo> = {};
    const cellFormulas: Record<string, string> = {};
    const cellDisplayValues: Record<string, string> = {};

    for (let r = 0; r < finalRowsCount; r++) {
      const rowArr: (string | number | boolean | null)[] = [];
      for (let c = 0; c < finalColsCount; c++) {
        const coord = `${r}-${c}`;
        const cell = cellMap.get(coord);
        const borderSides = bordersByCoord.get(coord);

        if (cell) {
          const isMergedSlave =
            Boolean(cell.mc && cell.mc.rs === undefined && cell.mc.cs === undefined);
          const inlineText =
            !isMergedSlave && Array.isArray(cell.ct?.s) && cell.ct.s.length > 0
              ? cell.ct.s.map((run: any) => (run && run.v !== undefined && run.v !== null ? String(run.v) : '')).join('')
              : undefined;
          const rawCellVal = isMergedSlave
            ? ''
            : cell.v !== undefined && cell.v !== null && cell.v !== ''
              ? cell.v
              : cell.m !== undefined && cell.m !== null && cell.m !== ''
                ? cell.m
                : inlineText !== undefined
                  ? inlineText
                  : '';
          const prevStyle = prevSheet?.cellStyles?.[coord];
          const prevDisplay = prevSheet?.cellDisplayValues?.[coord];
          const prevVal = prevSheet?.rows?.[r]?.[c];
          const cellDateFmt = cell.ct?.fa && cell.ct.fa !== 'General' ? cell.ct.fa : prevStyle?.numFmt;
          const isNumericSerialDate =
            !isMergedSlave &&
            typeof rawCellVal === 'number' &&
            rawCellVal >= 0 &&
            rawCellVal < 2958466 &&
            (cell.ct?.t === 'd' || isExcelDateNumFmt(cellDateFmt));
          const utcFromSerial = isNumericSerialDate
            ? excelSerialToUtcDate(rawCellVal as number)
            : null;
          const strictUtcDateDisplay =
            !isMergedSlave && (rawCellVal as unknown) instanceof Date
              ? formatUtcDateWithNumFmt(rawCellVal as unknown as Date, cellDateFmt || 'dd/mm/yyyy')
              : utcFromSerial
                ? formatUtcDateWithNumFmt(utcFromSerial, cellDateFmt || 'dd/mm/yyyy')
                : undefined;
          const normalizedVal: string | number | boolean | null =
            isMergedSlave
              ? ''
              : (rawCellVal as unknown) instanceof Date
                ? formatUtcDateValue(rawCellVal as unknown as Date)
                : isNumericSerialDate && utcFromSerial
                  ? (strictUtcDateDisplay || formatUtcDateValue(utcFromSerial))
                  : (rawCellVal as string | number | boolean | null);
          rowArr.push(normalizedVal);

          const effectiveFmt = cell.ct?.fa && cell.ct.fa !== 'General' ? cell.ct.fa : prevStyle?.numFmt;
          const computedNumericDisplay =
            !isMergedSlave && typeof normalizedVal === 'number' && effectiveFmt
              ? formatNumberWithExcelNumFmt(normalizedVal, effectiveFmt)
              : undefined;
          if (!isMergedSlave) {
            if (strictUtcDateDisplay) {
              cellDisplayValues[coord] = strictUtcDateDisplay;
            } else if (computedNumericDisplay) {
              cellDisplayValues[coord] = computedNumericDisplay;
            } else if (typeof cell.m === 'string' && cell.m !== '' && (cell.m !== String(normalizedVal) || (cell.ct?.fa && cell.ct.fa !== 'General'))) {
              cellDisplayValues[coord] = cell.m;
            } else if (prevDisplay && prevVal === normalizedVal && cell.m === undefined) {
              cellDisplayValues[coord] = prevDisplay;
            }

            if (typeof cell.f === 'string' && cell.f.trim()) {
              cellFormulas[coord] = cell.f.startsWith('=') ? cell.f : `=${cell.f}`;
            }
          }

          const firstInlineRun = Array.isArray(cell.ct?.s) && cell.ct.s.length > 0 ? cell.ct.s[0] : null;
          const st: CellStyleInfo = {};
          let hasStyle = false;
          const normalizedBg = normalizeCssColorToHex(cell.bg);
          if (normalizedBg) { st.bgColor = normalizedBg; hasStyle = true; }
          else if (cell.bg && String(cell.bg).trim()) { st.bgColor = String(cell.bg).trim(); hasStyle = true; }
          const fcVal = cell.fc || firstInlineRun?.fc;
          const normalizedFc = normalizeCssColorToHex(fcVal);
          if (normalizedFc) { st.textColor = normalizedFc; hasStyle = true; }
          else if (fcVal && String(fcVal).trim()) { st.textColor = String(fcVal).trim(); hasStyle = true; }
          if (isTruthyStyleFlag(cell.bl) || isTruthyStyleFlag(firstInlineRun?.bl)) { st.bold = true; hasStyle = true; }
          if (isTruthyStyleFlag(cell.it) || isTruthyStyleFlag(firstInlineRun?.it)) { st.italic = true; hasStyle = true; }
          if (isTruthyStyleFlag(cell.un) || isTruthyStyleFlag(firstInlineRun?.un)) { st.underline = true; hasStyle = true; }
          if (isTruthyStyleFlag(cell.cl) || isTruthyStyleFlag(firstInlineRun?.cl)) { st.strike = true; hasStyle = true; }
          const fsVal = cell.fs ?? firstInlineRun?.fs;
          if (fsVal !== undefined && fsVal !== null && (fsVal as unknown) !== '') {
            const fsNum = Number(fsVal);
            if (!isNaN(fsNum) && fsNum > 0) {
              st.fontSize = fsNum;
              hasStyle = true;
            }
          }
          const ffVal = cell.ff ?? firstInlineRun?.ff;
          const resolvedFf = resolveFortuneFontFamily(
            ffVal,
            !editedSet?.has(coord) ? prevStyle?.fontFamily : undefined
          );
          if (resolvedFf) { st.fontFamily = resolvedFf; hasStyle = true; }
          const align = fortuneHtToAlign(cell.ht);
          if (align) {
            st.align = align;
            hasStyle = true;
          } else if (prevStyle?.align === 'justify' && !editedSet?.has(coord)) {
            st.align = 'justify';
            hasStyle = true;
          }
          const valign = fortuneVtToValign(cell.vt);
          if (valign) { st.valign = valign; hasStyle = true; }
          if (String(cell.tb) === '2') { st.wrapText = true; hasStyle = true; }
          if (cell.ct?.fa && cell.ct.fa !== 'General') {
            st.numFmt = String(cell.ct.fa);
            hasStyle = true;
          } else if (prevStyle?.numFmt) {
            st.numFmt = prevStyle.numFmt;
            hasStyle = true;
          } else if (
            (rawCellVal as unknown) instanceof Date ||
            isNumericSerialDate ||
            isExplicitDateLikeText(normalizedVal)
          ) {
            st.numFmt = 'dd/mm/yyyy';
            hasStyle = true;
          }

          if (borderSides) {
            if (borderSides.top) { st.borderTop = borderSides.top; hasStyle = true; }
            if (borderSides.right) { st.borderRight = borderSides.right; hasStyle = true; }
            if (borderSides.bottom) { st.borderBottom = borderSides.bottom; hasStyle = true; }
            if (borderSides.left) { st.borderLeft = borderSides.left; hasStyle = true; }
          }
          if (hasStyle) {
            cellStyles[coord] = st;
          }
        } else {
          rowArr.push('');
          if (borderSides) {
            cellStyles[coord] = {
              borderTop: borderSides.top,
              borderRight: borderSides.right,
              borderBottom: borderSides.bottom,
              borderLeft: borderSides.left
            };
          }
        }
      }
      rows.push(rowArr);
    }

    let frozenRows = 0;
    let frozenCols = 0;
    if (fs.frozen?.range) {
      if (fs.frozen.type === 'rangeRow' || fs.frozen.type === 'rangeBoth' || fs.frozen.type === 'row' || fs.frozen.type === 'both') {
        frozenRows = (fs.frozen.range.row_focus ?? 0) + 1;
      }
      if (fs.frozen.type === 'rangeColumn' || fs.frozen.type === 'rangeBoth' || fs.frozen.type === 'column' || fs.frozen.type === 'both') {
        frozenCols = (fs.frozen.range.column_focus ?? 0) + 1;
      }
    }

    const prevImages = Array.isArray(prevSheet?.images) ? prevSheet.images : [];
    const roundTrippedImages: ExcelSheetImage[] | undefined =
      Array.isArray(fs.images) && fs.images.length > 0
        ? fs.images.map((fi, iIdx) => {
            const prevMatch = prevImages.find((p) => p.id === fi.id) || prevImages[iIdx];
            const nextLeft = typeof fi.left === 'number' ? fi.left : prevMatch?.left || 0;
            const nextTop = typeof fi.top === 'number' ? fi.top : prevMatch?.top || 0;
            const nextWidth = typeof fi.width === 'number' ? fi.width : prevMatch?.width || 120;
            const nextHeight = typeof fi.height === 'number' ? fi.height : prevMatch?.height || 60;
            const wasMovedOrResized =
              !prevMatch ||
              Math.abs(nextLeft - (prevMatch.left || 0)) > 6 ||
              Math.abs(nextTop - (prevMatch.top || 0)) > 6 ||
              Math.abs(nextWidth - (prevMatch.width || 0)) > 6 ||
              Math.abs(nextHeight - (prevMatch.height || 0)) > 6;
            const baseImg: ExcelSheetImage = {
              ...(prevMatch || {}),
              id: fi.id || prevMatch?.id || `img_${sIdx}_${iIdx}`,
              src: fi.src || prevMatch?.src || '',
              left: nextLeft,
              top: nextTop,
              width: nextWidth,
              height: nextHeight
            };
            if (wasMovedOrResized && !prevMatch?.tlCol && !prevMatch?.tlRow) {
              delete baseImg.tlCol;
              delete baseImg.tlRow;
              delete baseImg.brCol;
              delete baseImg.brRow;
            }
            return baseImg;
          })
        : prevImages.length > 0
          ? prevImages
          : undefined;

    return {
      name: fs.name || prevSheet?.name || `Hoja ${sIdx + 1}`,
      headers,
      rows,
      totalRows: rows.length,
      totalColumns: headers.length,
      colWidths,
      rowHeights,
      ...(prevSheet?.defaultRowHeightPx ? { defaultRowHeightPx: prevSheet.defaultRowHeightPx } : {}),
      ...(prevSheet?.defaultColWidthPx ? { defaultColWidthPx: prevSheet.defaultColWidthPx } : {}),
      ...(mergedEditedStyleCoords !== undefined ? { editedStyleCoords: mergedEditedStyleCoords } : {}),
      merges,
      cellStyles,
      cellFormulas,
      cellDisplayValues: Object.keys(cellDisplayValues).length > 0 ? cellDisplayValues : undefined,
      images: roundTrippedImages,
      isRawGrid: true,
      showGridLines: fs.showGridLines !== 0 && fs.showGridLines !== false,
      frozenRows,
      frozenCols,
      ...(typeof fs.color === 'string' && fs.color ? { tabColor: fs.color } : prevSheet?.tabColor ? { tabColor: prevSheet.tabColor } : {})
    };
  });
}
