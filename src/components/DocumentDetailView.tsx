import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Camera,
  ChevronLeft,
  ChevronRight,
  CloudCheck,
  Crop,
  Download,
  FileDown,
  ImagePlus,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import {
  DEFAULT_ADJUSTMENTS,
  FILTER_LABELS,
  ScannedDocument,
  ScannedPage,
} from '../types/scanner';
import { detectDocumentQuad, loadImage, processScannedPage } from '../lib/vision';
import { buildPdfBlob, PDF_QUALITY_PROFILES, savePdfToDevice } from '../lib/pdfExport';
import { ConfirmDialog } from './ConfirmDialog';

const MEDIUM_EXPORT_PROFILE = PDF_QUALITY_PROFILES['8mp'];
const MIN_VIEWER_ZOOM = 1;
const MAX_VIEWER_ZOOM = 6;

function clamp(v: number, min: number, max: number) {
  return Math.max(min, Math.min(max, v));
}

interface DocumentDetailViewProps {
  document: ScannedDocument;
  onBack: () => void;
  onUpdateDocument: (updated: ScannedDocument) => void;
  onEditPages: (doc: ScannedDocument, initialStep: 'crop' | 'enhance', pageIndex?: number) => void;
  onScanMorePages: (docId: string) => void;
  onOpenExport: (doc: ScannedDocument) => void;
  onDeleteDocument: (doc: ScannedDocument) => void;
}

export const DocumentDetailView: React.FC<DocumentDetailViewProps> = ({
  document: doc,
  onBack,
  onUpdateDocument,
  onEditPages,
  onScanMorePages,
  onOpenExport,
  onDeleteDocument,
}) => {
  const [titleInput, setTitleInput] = useState(doc.title);
  const [isAddingImages, setIsAddingImages] = useState(false);
  const [downloadingPageId, setDownloadingPageId] = useState<string | null>(null);
  const [pageToDelete, setPageToDelete] = useState<ScannedPage | null>(null);
  const [confirmDeleteDoc, setConfirmDeleteDoc] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Full-screen Medium-resolution (8 MP) zoom viewer state
  const [viewerPageIdx, setViewerPageIdx] = useState<number | null>(null);
  const [viewerSrc, setViewerSrc] = useState<string>('');
  const [isRenderingMedium, setIsRenderingMedium] = useState(false);
  const [zoom, setZoom] = useState<number>(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [isGesturing, setIsGesturing] = useState(false);

  const mediumCacheRef = useRef<Map<string, string>>(new Map());
  const viewerViewportRef = useRef<HTMLDivElement | null>(null);
  const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchStartRef = useRef<{
    dist: number;
    zoom: number;
    pan: { x: number; y: number };
    midX: number;
    midY: number;
  } | null>(null);
  const panStartRef = useRef<{
    pointerId: number;
    x: number;
    y: number;
    pan: { x: number; y: number };
  } | null>(null);
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const zoomRef = useRef(1);
  const panRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  zoomRef.current = zoom;
  panRef.current = pan;

  const clampViewerPan = useCallback((nextX: number, nextY: number, nextZoom: number) => {
    if (nextZoom <= 1.01) return { x: 0, y: 0 };
    const rect = viewerViewportRef.current?.getBoundingClientRect();
    const maxX = rect ? ((nextZoom - 1) * rect.width) / 2 + 64 : 360 * nextZoom;
    const maxY = rect ? ((nextZoom - 1) * rect.height) / 2 + 64 : 460 * nextZoom;
    return {
      x: clamp(nextX, -maxX, maxX),
      y: clamp(nextY, -maxY, maxY),
    };
  }, []);

  const resetViewerZoom = useCallback(() => {
    setIsGesturing(false);
    setZoom(1);
    setPan({ x: 0, y: 0 });
    activePointersRef.current.clear();
    pinchStartRef.current = null;
    panStartRef.current = null;
  }, []);

  // Ensure the page open in the zoom viewer is always rendered at exact Medium Export (8 MP, q=0.82 / B/W PNG)
  useEffect(() => {
    if (viewerPageIdx === null) return;
    const page = doc.pages[viewerPageIdx];
    if (!page) {
      setViewerPageIdx(null);
      return;
    }

    resetViewerZoom();

    const cacheKey = `${page.id}_${page.filter}_${page.rotation}_${page.adjustments.brightness}_${page.adjustments.contrast}_${page.adjustments.detail}`;
    const cached = mediumCacheRef.current.get(cacheKey);
    if (cached) {
      setViewerSrc(cached);
      setIsRenderingMedium(false);
      return;
    }

    // Show saved processedDataUrl immediately while upgrading legacy (< 6.5 MP) pages to exact Medium 8 MP
    setViewerSrc(page.processedDataUrl);
    const currentPixels = (page.width || 0) * (page.height || 0);
    if (currentPixels >= 6_500_000) {
      mediumCacheRef.current.set(cacheKey, page.processedDataUrl);
      setIsRenderingMedium(false);
      return;
    }

    let cancelled = false;
    setIsRenderingMedium(true);
    (async () => {
      try {
        const res = await processScannedPage({
          originalDataUrl: page.originalDataUrl,
          quad: page.quad,
          rotation: page.rotation,
          filter: page.filter,
          adjustments: page.adjustments,
          targetMegapixels: MEDIUM_EXPORT_PROFILE.megapixels,
          jpegQuality: MEDIUM_EXPORT_PROFILE.jpegQuality,
        });
        if (!cancelled) {
          mediumCacheRef.current.set(cacheKey, res.processedDataUrl);
          setViewerSrc(res.processedDataUrl);
        }
      } finally {
        if (!cancelled) setIsRenderingMedium(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [doc.pages, resetViewerZoom, viewerPageIdx]);

  const handleViewerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!viewerSrc) return;
    const viewport = viewerViewportRef.current;
    if (!viewport) return;

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore pointer capture errors
    }

    const pointers = activePointersRef.current;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointers.size === 2) {
      const pts = Array.from(pointers.values());
      const rect = viewport.getBoundingClientRect();
      const midX = (pts[0].x + pts[1].x) * 0.5 - (rect.left + rect.width * 0.5);
      const midY = (pts[0].y + pts[1].y) * 0.5 - (rect.top + rect.height * 0.5);
      const dist = Math.max(10, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
      pinchStartRef.current = {
        dist,
        zoom: zoomRef.current,
        pan: { ...panRef.current },
        midX,
        midY,
      };
      panStartRef.current = null;
      lastTapRef.current = null;
      setIsGesturing(true);
      return;
    }

    if (pointers.size === 1) {
      const now = Date.now();
      const prevTap = lastTapRef.current;
      if (
        prevTap &&
        now - prevTap.time < 350 &&
        Math.hypot(e.clientX - prevTap.x, e.clientY - prevTap.y) < 42
      ) {
        lastTapRef.current = null;
        setIsGesturing(false);
        if (zoomRef.current > 1.15) {
          setZoom(1);
          setPan({ x: 0, y: 0 });
        } else {
          const rect = viewport.getBoundingClientRect();
          const tapX = e.clientX - (rect.left + rect.width * 0.5);
          const tapY = e.clientY - (rect.top + rect.height * 0.5);
          const targetZoom = 3.0;
          setZoom(targetZoom);
          setPan(clampViewerPan(-tapX * (targetZoom - 1), -tapY * (targetZoom - 1), targetZoom));
        }
        return;
      }
      lastTapRef.current = { time: now, x: e.clientX, y: e.clientY };

      if (zoomRef.current > 1.02) {
        panStartRef.current = {
          pointerId: e.pointerId,
          x: e.clientX,
          y: e.clientY,
          pan: { ...panRef.current },
        };
        setIsGesturing(true);
      }
    }
  };

  const handleViewerPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const pointers = activePointersRef.current;
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    const viewport = viewerViewportRef.current;
    if (!viewport) return;

    if (pointers.size >= 2 && pinchStartRef.current) {
      const pts = Array.from(pointers.values());
      const rect = viewport.getBoundingClientRect();
      const curMidX = (pts[0].x + pts[1].x) * 0.5 - (rect.left + rect.width * 0.5);
      const curMidY = (pts[0].y + pts[1].y) * 0.5 - (rect.top + rect.height * 0.5);
      const curDist = Math.max(10, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
      const start = pinchStartRef.current;
      const nextZoom = clamp(start.zoom * (curDist / start.dist), MIN_VIEWER_ZOOM, MAX_VIEWER_ZOOM);

      if (nextZoom <= 1.02) {
        setZoom(1);
        setPan({ x: 0, y: 0 });
      } else {
        const ratio = nextZoom / start.zoom;
        const rawPanX = curMidX - (start.midX - start.pan.x) * ratio;
        const rawPanY = curMidY - (start.midY - start.pan.y) * ratio;
        setZoom(nextZoom);
        setPan(clampViewerPan(rawPanX, rawPanY, nextZoom));
      }
      return;
    }

    if (pointers.size === 1 && panStartRef.current && panStartRef.current.pointerId === e.pointerId) {
      const dx = e.clientX - panStartRef.current.x;
      const dy = e.clientY - panStartRef.current.y;
      if (Math.hypot(dx, dy) > 4) {
        lastTapRef.current = null;
      }
      setPan(
        clampViewerPan(panStartRef.current.pan.x + dx, panStartRef.current.pan.y + dy, zoomRef.current)
      );
    }
  };

  const handleViewerPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const pointers = activePointersRef.current;
    pointers.delete(e.pointerId);

    if (pointers.size < 2) {
      pinchStartRef.current = null;
    }

    if (pointers.size === 1 && zoomRef.current > 1.02) {
      const [remId, remPt] = Array.from(pointers.entries())[0];
      panStartRef.current = {
        pointerId: remId,
        x: remPt.x,
        y: remPt.y,
        pan: { ...panRef.current },
      };
      return;
    }

    if (pointers.size === 0) {
      panStartRef.current = null;
      setIsGesturing(false);
      if (zoomRef.current <= 1.02) {
        setZoom(1);
        setPan({ x: 0, y: 0 });
      }
    }
  };

  const handleViewerWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!viewerSrc) return;
    const viewport = viewerViewportRef.current;
    if (!viewport) return;
    e.preventDefault();

    const rect = viewport.getBoundingClientRect();
    const cursorX = e.clientX - (rect.left + rect.width * 0.5);
    const cursorY = e.clientY - (rect.top + rect.height * 0.5);
    const factor = e.deltaY < 0 ? 1.16 : 0.86;
    const curZoom = zoomRef.current;
    const nextZoom = clamp(curZoom * factor, MIN_VIEWER_ZOOM, MAX_VIEWER_ZOOM);

    setIsGesturing(false);
    if (nextZoom <= 1.03) {
      setZoom(1);
      setPan({ x: 0, y: 0 });
    } else {
      const ratio = nextZoom / curZoom;
      const rawPanX = cursorX - (cursorX - panRef.current.x) * ratio;
      const rawPanY = cursorY - (cursorY - panRef.current.y) * ratio;
      setZoom(nextZoom);
      setPan(clampViewerPan(rawPanX, rawPanY, nextZoom));
    }
  };

  const handleTitleBlur = () => {
    const trimmed = titleInput.trim();
    if (trimmed && trimmed !== doc.title) {
      onUpdateDocument({ ...doc, title: trimmed, updatedAt: Date.now() });
    } else {
      setTitleInput(doc.title);
    }
  };

  const handleMovePage = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= doc.pages.length) return;
    const pages = [...doc.pages];
    const [moved] = pages.splice(idx, 1);
    pages.splice(target, 0, moved);
    onUpdateDocument({ ...doc, pages, updatedAt: Date.now() });
  };

  const handleImportGalleryPages = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    setIsAddingImages(true);
    try {
      const newPages: ScannedPage[] = [];
      for (const file of Array.from(files)) {
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(file);
        });
        const img = await loadImage(dataUrl);
        const maxDim = 4200;
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
        const c = window.document.createElement('canvas');
        c.width = Math.round(img.width * scale);
        c.height = Math.round(img.height * scale);
        c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
        const normalizedUrl = c.toDataURL('image/jpeg', 0.92);
        const { quad } = detectDocumentQuad(c);
        const processed = await processScannedPage({
          originalDataUrl: normalizedUrl,
          quad,
          rotation: 0,
          filter: 'magic',
          adjustments: DEFAULT_ADJUSTMENTS,
          targetMegapixels: MEDIUM_EXPORT_PROFILE.megapixels,
          jpegQuality: MEDIUM_EXPORT_PROFILE.jpegQuality,
        });
        newPages.push({
          id: `pg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          originalDataUrl: normalizedUrl,
          processedDataUrl: processed.processedDataUrl,
          thumbnailDataUrl: processed.thumbnailDataUrl,
          quad,
          rotation: 0,
          filter: 'magic',
          adjustments: { ...DEFAULT_ADJUSTMENTS },
          width: processed.width,
          height: processed.height,
          createdAt: Date.now(),
        });
      }
      if (newPages.length > 0) {
        onUpdateDocument({
          ...doc,
          pages: [...doc.pages, ...newPages],
          updatedAt: Date.now(),
        });
      }
    } finally {
      setIsAddingImages(false);
      e.target.value = '';
    }
  };

  const handleDownloadPagePdf = async (page: ScannedPage, index: number) => {
    setDownloadingPageId(page.id);
    try {
      const baseName = `${doc.title}_pag_${index + 1}`;
      const { blob, fileName } = await buildPdfBlob([page], {
        fileName: baseName,
        pageSize: 'a4',
        margin: 'narrow',
        quality: '8mp',
        includePageNumbers: false,
        includeCoverSummary: false,
      });
      await savePdfToDevice(blob, fileName);
    } finally {
      setDownloadingPageId(null);
    }
  };

  const confirmRemovePage = () => {
    if (!pageToDelete) return;
    if (doc.pages.length <= 1) {
      setPageToDelete(null);
      setConfirmDeleteDoc(true);
      return;
    }
    const nextPages = doc.pages.filter((p) => p.id !== pageToDelete.id);
    onUpdateDocument({ ...doc, pages: nextPages, updatedAt: Date.now() });
    setPageToDelete(null);
  };

  return (
    <div className="space-y-6 pb-28 lg:pb-12">
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        onChange={handleImportGalleryPages}
        className="hidden"
      />

      {/* Top Detail Bar */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-5 border-b border-slate-200 dark:border-slate-800">
        <div className="flex items-start sm:items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onBack}
            aria-label="Volver a biblioteca"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#161B22] text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors shrink-0"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>

          <div className="min-w-0 flex-1 space-y-1">
            <input
              type="text"
              value={titleInput}
              onChange={(e) => setTitleInput(e.target.value)}
              onBlur={handleTitleBlur}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              }}
              aria-label="Título del documento"
              className="w-full font-display text-xl sm:text-2xl font-bold text-slate-900 dark:text-white bg-transparent border-b border-transparent hover:border-slate-300 dark:hover:border-slate-700 focus:border-[#0F9D7E] outline-none pb-0.5 truncate"
            />
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
              <span className="font-mono tabular-nums">
                {doc.pages.length} {doc.pages.length === 1 ? 'página' : 'páginas'}
              </span>
              {doc.driveWebViewLink && (
                <>
                  <span aria-hidden="true">·</span>
                  <a
                    href={doc.driveWebViewLink}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-[#0F9D7E] hover:underline font-medium"
                  >
                    <CloudCheck className="w-3.5 h-3.5" />
                    <span>En Google Drive</span>
                  </a>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Action Cluster */}
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => onEditPages(doc, 'crop')}
            className="min-h-[44px] px-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#161B22] hover:bg-slate-50 dark:hover:bg-slate-800 text-xs sm:text-sm font-medium text-slate-700 dark:text-slate-200 flex items-center gap-2 transition-colors whitespace-nowrap"
          >
            <Crop className="w-4 h-4 text-[#0F9D7E]" />
            <span>Recortar y filtros</span>
          </button>

          <button
            type="button"
            onClick={() => onScanMorePages(doc.id)}
            className="min-h-[44px] px-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#161B22] hover:bg-slate-50 dark:hover:bg-slate-800 text-xs sm:text-sm font-medium text-slate-700 dark:text-slate-200 flex items-center gap-2 transition-colors whitespace-nowrap"
          >
            <Camera className="w-4 h-4" />
            <span>Añadir cámara</span>
          </button>

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={isAddingImages}
            className="min-h-[44px] px-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#161B22] hover:bg-slate-50 dark:hover:bg-slate-800 text-xs sm:text-sm font-medium text-slate-700 dark:text-slate-200 flex items-center gap-2 transition-colors whitespace-nowrap"
          >
            <ImagePlus className="w-4 h-4" />
            <span>{isAddingImages ? 'Importando...' : 'Añadir galería'}</span>
          </button>

          <button
            type="button"
            onClick={() => onOpenExport(doc)}
            className="min-h-[44px] px-4 rounded-xl bg-[#0F9D7E] hover:bg-[#0B8268] text-white text-xs sm:text-sm font-semibold flex items-center gap-2 transition-colors whitespace-nowrap"
          >
            <FileDown className="w-4 h-4" />
            <span>Exportar PDF / Drive</span>
          </button>

          <button
            type="button"
            onClick={() => setConfirmDeleteDoc(true)}
            aria-label="Eliminar documento"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#161B22] hover:bg-rose-50 dark:hover:bg-rose-500/10 text-slate-400 hover:text-rose-600 transition-colors"
          >
            <Trash2 className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Pages Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-5">
        {doc.pages.map((page, index) => (
          <article
            key={page.id}
            className="group rounded-2xl bg-white dark:bg-[#161B22] border border-slate-200 dark:border-slate-800 overflow-hidden flex flex-col"
          >
            {/* Paper Preview (tap to inspect at exact Medium 8 MP resolution with pinch/double-click zoom) */}
            <button
              type="button"
              onClick={() => setViewerPageIdx(index)}
              className="relative aspect-[3/4] w-full bg-slate-100 dark:bg-[#0D1117] p-3 flex items-center justify-center overflow-hidden cursor-zoom-in"
            >
              <img
                src={page.processedDataUrl}
                alt={`Página ${index + 1} de ${doc.title}`}
                className="max-h-full max-w-full object-contain shadow-md rounded-xs bg-white transition-transform duration-200 group-hover:scale-[1.015]"
              />
              {downloadingPageId === page.id && (
                <div className="absolute inset-0 bg-black/45 flex items-center justify-center text-xs font-medium text-white">
                  Generando PDF...
                </div>
              )}
            </button>

            {/* Clean Unboxed Page Metadata & Controls */}
            <div className="p-3.5 border-t border-slate-100 dark:border-slate-800 space-y-2.5">
              <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                <span className="font-mono font-semibold tabular-nums text-slate-900 dark:text-white">
                  Página {index + 1}
                </span>
                <span>{FILTER_LABELS[page.filter].name}</span>
              </div>

              <div className="flex items-center justify-between gap-1">
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => handleMovePage(index, -1)}
                    disabled={index === 0}
                    aria-label="Mover página antes"
                    className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 disabled:opacity-30 transition-colors"
                  >
                    <ChevronLeft className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => handleMovePage(index, 1)}
                    disabled={index === doc.pages.length - 1}
                    aria-label="Mover página después"
                    className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 disabled:opacity-30 transition-colors"
                  >
                    <ChevronRight className="w-4 h-4" />
                  </button>
                </div>

                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => onEditPages(doc, 'enhance', index)}
                    aria-label="Editar página"
                    title="Recortar y filtros"
                    className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 transition-colors"
                  >
                    <SlidersHorizontal className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDownloadPagePdf(page, index)}
                    disabled={downloadingPageId === page.id}
                    aria-label="Descargar página en PDF"
                    title="Descargar como PDF"
                    className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 disabled:opacity-40 transition-colors"
                  >
                    <Download className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setPageToDelete(page)}
                    aria-label="Eliminar página"
                    title="Eliminar página"
                    className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-lg hover:bg-rose-50 dark:hover:bg-rose-500/10 text-slate-400 hover:text-rose-600 transition-colors"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            </div>
          </article>
        ))}
      </div>

      <ConfirmDialog
        open={!!pageToDelete}
        title="¿Eliminar esta página?"
        description="Esta página se quitará del documento actual. Esta acción no se puede deshacer."
        confirmLabel="Eliminar página"
        onConfirm={confirmRemovePage}
        onCancel={() => setPageToDelete(null)}
      />

      {/* Full-Screen Medium-Resolution (8 MP) Pinch & Double-Click Zoom Viewer */}
      {viewerPageIdx !== null && doc.pages[viewerPageIdx] && (
        <div className="fixed inset-0 z-50 flex flex-col bg-[#0A0E12] text-white select-none">
          <header className="flex items-center justify-between gap-2 px-4 py-3 pt-safe bg-[#141A21] border-b border-white/10">
            <div className="flex items-center gap-2 min-w-0">
              <button
                type="button"
                onClick={() => setViewerPageIdx(null)}
                aria-label="Cerrar vista ampliada"
                className="min-h-[42px] min-w-[42px] flex items-center justify-center rounded-xl bg-white/10 hover:bg-white/18 text-white transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
              <div className="min-w-0">
                <div className="text-sm font-semibold truncate">
                  Página {viewerPageIdx + 1} de {doc.pages.length}
                </div>
                <div className="text-[11px] text-slate-400">
                  Calidad Media · {FILTER_LABELS[doc.pages[viewerPageIdx].filter].name}
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => {
                  const idx = viewerPageIdx;
                  setViewerPageIdx(null);
                  onEditPages(doc, 'enhance', idx);
                }}
                className="min-h-[40px] px-3 rounded-xl bg-white/10 hover:bg-white/18 text-xs font-semibold text-white flex items-center gap-1.5 transition-colors"
              >
                <SlidersHorizontal className="w-3.5 h-3.5 text-[#10B981]" />
                <span>Editar</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setViewerPageIdx(null);
                  onOpenExport(doc);
                }}
                className="min-h-[40px] px-3 rounded-xl bg-[#0F9D7E] hover:bg-[#0B8268] text-xs font-semibold text-white flex items-center gap-1.5 transition-colors"
              >
                <FileDown className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Exportar PDF</span>
              </button>
            </div>
          </header>

          <div
            ref={viewerViewportRef}
            onPointerDown={handleViewerPointerDown}
            onPointerMove={handleViewerPointerMove}
            onPointerUp={handleViewerPointerUp}
            onPointerCancel={handleViewerPointerUp}
            onWheel={handleViewerWheel}
            style={{ touchAction: 'none' }}
            className={`relative flex-1 min-h-0 flex items-center justify-center p-3 sm:p-6 overflow-hidden bg-[#06090C] ${
              zoom > 1.02 ? 'cursor-grab active:cursor-grabbing' : 'cursor-zoom-in'
            }`}
          >
            {viewerSrc && (
              <div
                style={{
                  transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
                  transition: isGesturing ? 'none' : 'transform 160ms ease-out',
                }}
                className="h-full w-full flex items-center justify-center will-change-transform"
              >
                <img
                  src={viewerSrc}
                  alt={`Página ${viewerPageIdx + 1} de ${doc.title}`}
                  draggable={false}
                  className="max-h-full max-w-full object-contain rounded-lg shadow-2xl bg-white pointer-events-none select-none"
                />
              </div>
            )}

            {zoom > 1.02 && (
              <div className="absolute top-3 left-3 z-20 flex items-center gap-1.5 rounded-xl bg-black/80 border border-white/15 px-2.5 py-1.5 shadow-lg">
                <span className="text-xs font-mono font-semibold tabular-nums text-emerald-300">
                  {zoom.toFixed(1)}×
                </span>
                <button
                  type="button"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={resetViewerZoom}
                  className="px-2 py-0.5 rounded-lg bg-white/12 hover:bg-white/22 text-[11px] font-semibold text-white transition-colors"
                >
                  Restablecer
                </button>
              </div>
            )}

            {isRenderingMedium && (
              <div className="absolute top-3 right-3 z-20 px-3 py-1.5 rounded-lg bg-black/75 text-xs font-medium text-emerald-300 pointer-events-none">
                Cargando calidad Media...
              </div>
            )}

            {zoom <= 1.02 && !isRenderingMedium && (
              <div className="absolute bottom-3 left-1/2 -translate-x-1/2 px-3 py-1 rounded-lg bg-black/70 text-[11px] text-slate-200 whitespace-nowrap pointer-events-none">
                Pellizca con dos dedos o doble clic para ampliar
              </div>
            )}

            {doc.pages.length > 1 && zoom <= 1.05 && (
              <>
                <button
                  type="button"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => setViewerPageIdx((i) => (i !== null && i > 0 ? i - 1 : i))}
                  disabled={viewerPageIdx === 0}
                  aria-label="Página anterior"
                  className="absolute left-3 top-1/2 -translate-y-1/2 z-20 min-h-[44px] min-w-[44px] rounded-full bg-black/65 hover:bg-black/85 disabled:opacity-25 flex items-center justify-center text-white transition-colors"
                >
                  <ChevronLeft className="w-5 h-5" />
                </button>
                <button
                  type="button"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() =>
                    setViewerPageIdx((i) =>
                      i !== null && i < doc.pages.length - 1 ? i + 1 : i
                    )
                  }
                  disabled={viewerPageIdx === doc.pages.length - 1}
                  aria-label="Página siguiente"
                  className="absolute right-3 top-1/2 -translate-y-1/2 z-20 min-h-[44px] min-w-[44px] rounded-full bg-black/65 hover:bg-black/85 disabled:opacity-25 flex items-center justify-center text-white transition-colors"
                >
                  <ChevronRight className="w-5 h-5" />
                </button>
              </>
            )}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmDeleteDoc}
        title={`¿Eliminar «${doc.title}»?`}
        description="Se eliminará este documento y todas sus páginas del almacenamiento local de este dispositivo."
        confirmLabel="Eliminar documento"
        onConfirm={() => {
          setConfirmDeleteDoc(false);
          onDeleteDocument(doc);
        }}
        onCancel={() => setConfirmDeleteDoc(false)}
      />
    </div>
  );
};
