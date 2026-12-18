import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, FileSpreadsheet } from 'lucide-react';
import type { CellStyleInfo, UploadedDocumentSheet } from '../../types';
import {
  excelSerialToUtcDate,
  formatNumberWithExcelNumFmt,
  formatUtcDateWithNumFmt,
  isExcelDateNumFmt,
  isTimeOnlyNumFmt
} from '../../utils/excelEngine';

interface ReadOnlyExcelViewerProps {
  docId: string;
  docVersionKey?: string;
  docName: string;
  sheets: UploadedDocumentSheet[];
  zoom: number;
  isFullscreen?: boolean;
  isLoading?: boolean;
  loadingLabel?: string;
}

const DEFAULT_COL_PX = 83;
const DEFAULT_ROW_PX = 20;

const formatFontFamilyCss = (family?: string): string => {
  if (!family) return 'Calibri, Arial, sans-serif';
  const clean = family.replace(/["']/g, '').trim();
  if (!clean) return 'Calibri, Arial, sans-serif';
  return `"${clean}", Arial, sans-serif`;
};

const sumAxisPx = (coordFloat: number, sizes: number[], fallbackPx: number): number => {
  const safe = Math.max(0, coordFloat);
  const whole = Math.floor(safe);
  const frac = safe - whole;
  let total = 0;
  for (let i = 0; i < whole; i++) {
    total += sizes[i] ?? fallbackPx;
  }
  total += frac * (sizes[whole] ?? fallbackPx);
  return total;
};

export const ReadOnlyExcelViewer: React.FC<ReadOnlyExcelViewerProps> = ({
  docId,
  docVersionKey,
  docName,
  sheets,
  zoom,
  isFullscreen = false,
  isLoading = false,
  loadingLabel
}) => {
  const [activeSheetIdx, setActiveSheetIdx] = useState<number>(0);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const sheetContentRef = useRef<HTMLDivElement | null>(null);
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);

  useEffect(() => {
    setActiveSheetIdx(0);
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
      scrollContainerRef.current.scrollLeft = 0;
    }
  }, [docId, docVersionKey]);

  const safeSheetIdx = sheets.length > 0 ? Math.min(activeSheetIdx, sheets.length - 1) : 0;
  const activeSheet = sheets[safeSheetIdx] || null;

  useEffect(() => {
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
      scrollContainerRef.current.scrollLeft = 0;
    }
  }, [safeSheetIdx]);

  useEffect(() => {
    setNaturalSize(null);
    const el = sheetContentRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      if (w > 0 && h > 0) {
        setNaturalSize((prev) =>
          prev && prev.width === w && prev.height === h ? prev : { width: w, height: h }
        );
      }
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [docId, safeSheetIdx, activeSheet]);

  const prepared = useMemo(() => {
    if (!activeSheet) return null;

    const rows = Array.isArray(activeSheet.rows) ? activeSheet.rows : [];
    const numCols = Math.max(
      activeSheet.totalColumns || 0,
      activeSheet.headers?.length || 0,
      ...rows.map((r) => (Array.isArray(r) ? r.length : 0)),
      1
    );
    const numRows = rows.length;

    const defaultColPx = Math.max(16, activeSheet.defaultColWidthPx || DEFAULT_COL_PX);
    const defaultRowPx = Math.max(12, activeSheet.defaultRowHeightPx || DEFAULT_ROW_PX);

    const colWidths = Array.from({ length: numCols }, (_, c) => {
      const w = activeSheet.colWidths?.[c];
      return typeof w === 'number' && w > 0 ? Math.max(16, w) : defaultColPx;
    });

    const rowHeights = Array.from({ length: numRows }, (_, r) => {
      const h = activeSheet.rowHeights?.[r];
      return typeof h === 'number' && h > 0 ? Math.max(8, h) : defaultRowPx;
    });

    const totalTableWidth = colWidths.reduce((acc, w) => acc + w, 0);
    const totalTableHeight = rowHeights.reduce((acc, h) => acc + h, 0);

    const mergeOriginMap = new Map<
      string,
      { startRow: number; startCol: number; endRow: number; endCol: number; rowSpan: number; colSpan: number }
    >();
    const coveredSet = new Set<string>();

    for (const m of activeSheet.merges || []) {
      if (m.startRow >= numRows || m.startCol >= numCols) continue;
      const sr = Math.max(0, m.startRow);
      const sc = Math.max(0, m.startCol);
      const er = Math.min(Math.max(sr, m.endRow), Math.max(0, numRows - 1));
      const ec = Math.min(Math.max(sc, m.endCol), Math.max(0, numCols - 1));
      const rowSpan = Math.max(1, er - sr + 1);
      const colSpan = Math.max(1, ec - sc + 1);
      mergeOriginMap.set(`${sr}-${sc}`, {
        startRow: sr,
        startCol: sc,
        endRow: er,
        endCol: ec,
        rowSpan,
        colSpan
      });
      for (let r = sr; r <= er; r++) {
        for (let c = sc; c <= ec; c++) {
          if (r !== sr || c !== sc) {
            coveredSet.add(`${r}-${c}`);
          }
        }
      }
    }

    const rawImages = Array.isArray(activeSheet.images) ? activeSheet.images : [];
    const images = rawImages.filter(
      (img) =>
        img &&
        typeof img.src === 'string' &&
        img.src.trim() !== '' &&
        (img.src.startsWith('data:image/') || img.src.startsWith('blob:') || img.src.startsWith('/api/'))
    );
    let maxImgRight = 0;
    let maxImgBottom = 0;
    for (const img of images) {
      const right = (Number(img.left) || 0) + (Number(img.width) || 0);
      const bottom = (Number(img.top) || 0) + (Number(img.height) || 0);
      if (right > maxImgRight) maxImgRight = right;
      if (bottom > maxImgBottom) maxImgBottom = bottom;
    }

    return {
      rows,
      numCols,
      numRows,
      defaultColPx,
      defaultRowPx,
      colWidths,
      rowHeights,
      totalTableWidth,
      totalTableHeight,
      paperMinWidth: Math.max(totalTableWidth, Math.ceil(maxImgRight)),
      paperMinHeight: Math.max(totalTableHeight, Math.ceil(maxImgBottom)),
      mergeOriginMap,
      coveredSet,
      images
    };
  }, [activeSheet]);

  const containerHeightClass = isFullscreen
    ? 'flex-1 min-h-[75vh]'
    : 'h-[72vh] min-h-[460px]';

  if (isLoading) {
    return (
      <div className={`w-full bg-slate-100 flex flex-col items-center justify-center gap-2.5 text-xs text-slate-600 ${containerHeightClass}`}>
        <Loader2 className="w-6 h-6 animate-spin text-emerald-600" />
        <span>{loadingLabel || 'Cargando hoja de cálculo desde PostgreSQL...'}</span>
      </div>
    );
  }

  if (!activeSheet || !prepared) {
    return (
      <div className={`w-full bg-slate-100 flex flex-col items-center justify-center gap-2 text-xs text-slate-500 ${containerHeightClass}`}>
        <FileSpreadsheet className="w-8 h-8 text-slate-400" />
        <span>No hay hojas disponibles para visualizar en "{docName}".</span>
      </div>
    );
  }

  const {
    rows,
    numCols,
    defaultColPx,
    defaultRowPx,
    colWidths,
    rowHeights,
    totalTableWidth,
    paperMinWidth,
    paperMinHeight,
    mergeOriginMap,
    coveredSet,
    images
  } = prepared;

  const cellStyles = activeSheet.cellStyles || {};
  const cellDisplayValues = activeSheet.cellDisplayValues || {};

  const getMergedStyle = (
    rIdx: number,
    cIdx: number,
    baseStyle: CellStyleInfo | undefined,
    merge?: { startRow: number; startCol: number; endRow: number; endCol: number }
  ): CellStyleInfo | undefined => {
    if (!merge) return baseStyle;
    const merged: CellStyleInfo = { ...(baseStyle || {}) };
    if (!merged.borderTop) {
      for (let c = merge.startCol; c <= merge.endCol; c++) {
        const bt = cellStyles[`${merge.startRow}-${c}`]?.borderTop;
        if (bt) {
          merged.borderTop = bt;
          break;
        }
      }
    }
    if (!merged.borderBottom) {
      for (let c = merge.startCol; c <= merge.endCol; c++) {
        const bb = cellStyles[`${merge.endRow}-${c}`]?.borderBottom;
        if (bb) {
          merged.borderBottom = bb;
          break;
        }
      }
    }
    if (!merged.borderLeft) {
      for (let r = merge.startRow; r <= merge.endRow; r++) {
        const bl = cellStyles[`${r}-${merge.startCol}`]?.borderLeft;
        if (bl) {
          merged.borderLeft = bl;
          break;
        }
      }
    }
    if (!merged.borderRight) {
      for (let r = merge.startRow; r <= merge.endRow; r++) {
        const br = cellStyles[`${r}-${merge.endCol}`]?.borderRight;
        if (br) {
          merged.borderRight = br;
          break;
        }
      }
    }
    if (!merged.bgColor) {
      for (let r = merge.startRow; r <= merge.endRow; r++) {
        let foundBg: string | undefined;
        for (let c = merge.startCol; c <= merge.endCol; c++) {
          const bg = cellStyles[`${r}-${c}`]?.bgColor;
          if (bg) {
            foundBg = bg;
            break;
          }
        }
        if (foundBg) {
          merged.bgColor = foundBg;
          break;
        }
      }
    }
    return merged;
  };

  const scaledW = naturalSize ? Math.ceil(naturalSize.width * zoom) : undefined;
  const scaledH = naturalSize ? Math.ceil(naturalSize.height * zoom) : undefined;

  return (
    <div className={`w-full flex flex-col bg-slate-100 overflow-hidden ${containerHeightClass}`}>
      {/* Clean Read-Only Document Scroll Viewport */}
      <div
        ref={scrollContainerRef}
        className="flex-1 w-full overflow-auto overscroll-contain excel-precision-scroll cursor-default select-none"
      >
        <div className="min-w-full w-fit flex justify-center p-3 sm:p-6">
          <div
            style={{
              width: scaledW ? `${scaledW}px` : undefined,
              height: scaledH ? `${scaledH}px` : undefined,
              position: 'relative',
              flexShrink: 0
            }}
          >
            <div
              ref={sheetContentRef}
              onContextMenu={(e) => {
                if ((e.target as HTMLElement)?.tagName === 'IMG') e.preventDefault();
              }}
              onDragStart={(e) => e.preventDefault()}
              className="bg-white shadow-sm border border-slate-200/90"
              style={{
                position: 'relative',
                width: `${paperMinWidth}px`,
                minHeight: `${paperMinHeight}px`,
                transform: zoom !== 1 ? `scale(${zoom})` : undefined,
                transformOrigin: 'top left',
                cursor: 'default',
                userSelect: 'none'
              }}
            >
              {/* Embedded Excel Logos & Images anchored at exact coordinates */}
              {images.length > 0 && (
                <div
                  className="pointer-events-none select-none"
                  style={{
                    position: 'absolute',
                    inset: 0,
                    zIndex: 10,
                    overflow: 'hidden'
                  }}
                >
                  {images.map((img, iIdx) => {
                    const leftPx =
                      typeof img.tlCol === 'number'
                        ? Math.max(0, Math.round(sumAxisPx(img.tlCol, colWidths, defaultColPx)))
                        : Math.max(0, Number(img.left) || 0);
                    const topPx =
                      typeof img.tlRow === 'number'
                        ? Math.max(0, Math.round(sumAxisPx(img.tlRow, rowHeights, defaultRowPx)))
                        : Math.max(0, Number(img.top) || 0);
                    let widthPx = Math.max(12, Number(img.width) || 120);
                    let heightPx = Math.max(12, Number(img.height) || 60);
                    if (
                      typeof img.brCol === 'number' &&
                      typeof img.brRow === 'number' &&
                      img.brCol > (img.tlCol ?? 0) &&
                      img.brRow > (img.tlRow ?? 0)
                    ) {
                      const boxW = Math.max(12, Math.round(sumAxisPx(img.brCol, colWidths, defaultColPx) - leftPx));
                      const boxH = Math.max(12, Math.round(sumAxisPx(img.brRow, rowHeights, defaultRowPx) - topPx));
                      widthPx = Math.min(widthPx, boxW);
                      heightPx = Math.min(heightPx, boxH);
                    }
                    return (
                      <img
                        key={`${docId}-s${safeSheetIdx}-${img.id || `excel-img-${iIdx}`}`}
                        src={img.src}
                        alt={`Imagen ${iIdx + 1}`}
                        draggable={false}
                        style={{
                          position: 'absolute',
                          left: `${leftPx}px`,
                          top: `${topPx}px`,
                          width: `${widthPx}px`,
                          height: `${heightPx}px`,
                          objectFit: 'contain',
                          objectPosition: 'left top',
                          pointerEvents: 'none',
                          userSelect: 'none'
                        }}
                      />
                    );
                  })}
                </div>
              )}

              {/* Faithful Document Table (zero gridlines, zero cursors, exact colors/merges/borders/fonts) */}
              <table
                style={{
                  width: `${totalTableWidth}px`,
                  tableLayout: 'fixed',
                  borderCollapse: 'collapse',
                  borderSpacing: 0,
                  backgroundColor: '#ffffff'
                }}
              >
                <colgroup>
                  {colWidths.map((w, cIdx) => (
                    <col key={cIdx} style={{ width: `${w}px` }} />
                  ))}
                </colgroup>
                <tbody>
                  {rows.map((row, rIdx) => {
                    const rHeight = rowHeights[rIdx] || DEFAULT_ROW_PX;
                    return (
                      <tr key={rIdx} style={{ height: `${rHeight}px` }}>
                        {Array.from({ length: numCols }).map((_, cIdx) => {
                          const coord = `${rIdx}-${cIdx}`;
                          if (coveredSet.has(coord)) return null;

                          const merge = mergeOriginMap.get(coord);
                          const st = getMergedStyle(rIdx, cIdx, cellStyles[coord], merge);
                          const disp = cellDisplayValues[coord];
                          const rawVal = Array.isArray(row) ? row[cIdx] : '';
                          const numFmtDisp =
                            typeof rawVal === 'number' && st?.numFmt
                              ? isExcelDateNumFmt(st.numFmt)
                                ? (rawVal > 0 || (rawVal === 0 && isTimeOnlyNumFmt(st.numFmt))) && rawVal < 2958466
                                  ? formatUtcDateWithNumFmt(excelSerialToUtcDate(rawVal), st.numFmt)
                                  : ''
                                : formatNumberWithExcelNumFmt(rawVal, st.numFmt)
                              : undefined;
                          const text =
                            disp !== undefined && disp !== ''
                              ? disp
                              : numFmtDisp !== undefined
                                ? numFmtDisp
                                : rawVal !== null && rawVal !== undefined
                                  ? String(rawVal)
                                  : '';

                          const spanCols = merge?.colSpan || 1;
                          const nextColIdx = cIdx + spanCols;
                          let canSpillRight = false;
                          if (text && !st?.wrapText && (!st?.align || st.align === 'left') && nextColIdx < numCols) {
                            const nextCoord = `${rIdx}-${nextColIdx}`;
                            const nextVal = Array.isArray(row) ? row[nextColIdx] : '';
                            const nextDisp = cellDisplayValues[nextCoord];
                            const nextSt = cellStyles[nextCoord];
                            const nextHasText =
                              (nextDisp !== undefined && nextDisp !== '') ||
                              (nextVal !== null && nextVal !== undefined && nextVal !== '');
                            const nextBlocked =
                              nextHasText ||
                              Boolean(nextSt?.bgColor) ||
                              Boolean(nextSt?.borderLeft) ||
                              coveredSet.has(nextCoord);
                            canSpillRight = !nextBlocked;
                          }

                          const defaultAlign: React.CSSProperties['textAlign'] =
                            typeof rawVal === 'number' && disp === undefined ? 'right' : 'left';

                          const tdStyle: React.CSSProperties = {
                            padding: '1px 4px',
                            boxSizing: 'border-box',
                            backgroundColor: st?.bgColor || undefined,
                            color: st?.textColor || '#0f172a',
                            fontWeight: st?.bold ? 700 : 400,
                            fontStyle: st?.italic ? 'italic' : 'normal',
                            textDecoration:
                              [st?.underline ? 'underline' : '', st?.strike ? 'line-through' : '']
                                .filter(Boolean)
                                .join(' ') || undefined,
                            fontSize: st?.fontSize ? `${Math.max(7, st.fontSize)}pt` : '10pt',
                            lineHeight: 1.15,
                            fontFamily: formatFontFamilyCss(st?.fontFamily),
                            textAlign: st?.align || defaultAlign,
                            verticalAlign: st?.valign || 'middle',
                            whiteSpace: st?.wrapText ? 'pre-wrap' : 'pre',
                            wordBreak: st?.wrapText ? 'break-word' : undefined,
                            overflowWrap: st?.wrapText ? 'anywhere' : undefined,
                            overflow: st?.wrapText ? 'visible' : canSpillRight ? 'visible' : 'hidden',
                            textOverflow: !st?.wrapText && !canSpillRight ? 'ellipsis' : undefined,
                            borderTop: st?.borderTop || 'none',
                            borderRight: st?.borderRight || 'none',
                            borderBottom: st?.borderBottom || 'none',
                            borderLeft: st?.borderLeft || 'none',
                            position: canSpillRight ? 'relative' : undefined,
                            zIndex: canSpillRight ? 2 : undefined
                          };

                          return (
                            <td
                              key={cIdx}
                              rowSpan={merge?.rowSpan}
                              colSpan={merge?.colSpan}
                              style={tdStyle}
                            >
                              {text}
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>

      {/* Multi-Sheet Read-Only Tab Switcher */}
      {sheets.length > 1 && (
        <div className="px-3 py-2 bg-white border-t border-slate-200 flex items-center gap-1.5 overflow-x-auto shrink-0">
          <span className="text-[11px] font-bold text-slate-400 uppercase tracking-wider px-1.5 shrink-0">
            Hojas:
          </span>
          {sheets.map((sheet, idx) => {
            const isActive = idx === safeSheetIdx;
            return (
              <button
                key={`${sheet.name}-${idx}`}
                type="button"
                onClick={() => setActiveSheetIdx(idx)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  isActive
                    ? 'bg-emerald-600 text-white border-emerald-600 shadow-2xs'
                    : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                }`}
              >
                {sheet.tabColor && (
                  <span
                    className={`w-2 h-2 rounded-full shrink-0 border ${
                      isActive ? 'border-white/70' : 'border-black/15'
                    }`}
                    style={{ backgroundColor: sheet.tabColor }}
                  />
                )}
                <span>{sheet.name || `Hoja ${idx + 1}`}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
