import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Crop,
  Focus,
  ImagePlus,
  Maximize2,
  RotateCcw,
  RotateCw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Wand2,
} from 'lucide-react';
import {
  DEFAULT_ADJUSTMENTS,
  FILTER_LABELS,
  FilterMode,
  FULL_QUAD,
  PageAdjustments,
  Point,
  Quad,
  ScannedPage,
} from '../types/scanner';
import {
  detectDocumentQuad,
  drawRotatedImage,
  getCenteredFallbackQuad,
  loadImage,
  processScannedPage,
} from '../lib/vision';
import { PDF_QUALITY_PROFILES } from '../lib/pdfExport';

export interface EditableDraftPage {
  id: string;
  originalDataUrl: string;
  quad: Quad;
  rotation: 0 | 90 | 180 | 270;
  filter: FilterMode;
  adjustments: PageAdjustments;
  processedDataUrl?: string;
  thumbnailDataUrl?: string;
  width?: number;
  height?: number;
}

interface PageEditorModalProps {
  initialPages: EditableDraftPage[];
  initialTitle: string;
  initialStep?: 'crop' | 'enhance';
  initialPageIndex?: number;
  onCancel: () => void;
  onSave: (title: string, pages: ScannedPage[]) => void;
}

type DragTarget =
  | { type: 'corner'; index: 0 | 1 | 2 | 3 }
  | { type: 'edge'; index: 0 | 1 | 2 | 3; startQuad: Quad; startPt: Point }
  | { type: 'move'; startQuad: Quad; startPt: Point };

function clamp(v: number, min: number, max: number) {
  return Math.max(min, Math.min(max, v));
}

function pointInQuad(pt: Point, q: Quad): boolean {
  let inside = false;
  for (let i = 0, j = 3; i < 4; j = i++) {
    const xi = q[i].x, yi = q[i].y;
    const xj = q[j].x, yj = q[j].y;
    const intersect =
      yi > pt.y !== yj > pt.y &&
      pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

const MODE_SLIDER_LABELS: Record<
  FilterMode,
  { brightness: string; contrast: string; detail?: string }
> = {
  magic: { brightness: 'Brillo', contrast: 'Contraste', detail: 'Nitidez' },
  bw: { brightness: 'Umbral blanco', contrast: 'Contraste', detail: 'Grosor / detalle' },
  grayscale: { brightness: 'Brillo', contrast: 'Contraste', detail: 'Nitidez' },
  lighten: { brightness: 'Iluminación', contrast: 'Contraste', detail: 'Nitidez' },
  original: { brightness: 'Brillo', contrast: 'Contraste' },
};

const MIN_PREVIEW_ZOOM = 1;
const MAX_PREVIEW_ZOOM = 6;
const MEDIUM_EXPORT_PROFILE = PDF_QUALITY_PROFILES['8mp'];

export const PageEditorModal: React.FC<PageEditorModalProps> = ({
  initialPages,
  initialTitle,
  initialStep = 'crop',
  initialPageIndex = 0,
  onCancel,
  onSave,
}) => {
  const [pages, setPages] = useState<EditableDraftPage[]>(initialPages);
  const [activeIndex, setActiveIndex] = useState(
    Math.min(Math.max(0, initialPageIndex), Math.max(0, initialPages.length - 1))
  );
  const [step, setStep] = useState<'crop' | 'enhance'>(initialStep);
  const [title, setTitle] = useState(initialTitle);
  const [showSliders, setShowSliders] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string>('');
  const [rotatedSourceUrl, setRotatedSourceUrl] = useState<string>('');
  const [imgAspect, setImgAspect] = useState<number>(0.75);
  const [cropBoxSize, setCropBoxSize] = useState<{ width: number; height: number } | null>(null);
  const [dragTarget, setDragTarget] = useState<DragTarget | null>(null);
  const [loupePoint, setLoupePoint] = useState<Point | null>(null);

  // Pinch-to-zoom & pan state for inspecting resolution/sharpness on 'enhance' step
  const [zoom, setZoom] = useState<number>(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [isGesturing, setIsGesturing] = useState(false);
  const [isUpgradingHiRes, setIsUpgradingHiRes] = useState(false);

  const stageWrapRef = useRef<HTMLDivElement | null>(null);
  const cropBoxRef = useRef<HTMLDivElement | null>(null);
  const rotatedCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const loupeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const addPageInputRef = useRef<HTMLInputElement | null>(null);

  const enhanceViewportRef = useRef<HTMLDivElement | null>(null);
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

  const activePage = pages[activeIndex] || pages[0];

  const clampPan = useCallback((nextX: number, nextY: number, nextZoom: number) => {
    if (nextZoom <= 1.01) return { x: 0, y: 0 };
    const rect = enhanceViewportRef.current?.getBoundingClientRect();
    const maxX = rect ? ((nextZoom - 1) * rect.width) / 2 + 48 : 320 * nextZoom;
    const maxY = rect ? ((nextZoom - 1) * rect.height) / 2 + 48 : 420 * nextZoom;
    return {
      x: clamp(nextX, -maxX, maxX),
      y: clamp(nextY, -maxY, maxY),
    };
  }, []);

  const resetPreviewZoom = useCallback(() => {
    setIsGesturing(false);
    setZoom(1);
    setPan({ x: 0, y: 0 });
    activePointersRef.current.clear();
    pinchStartRef.current = null;
    panStartRef.current = null;
  }, []);

  // Reset zoom & collapse sliders whenever step or active page changes
  useEffect(() => {
    resetPreviewZoom();
    if (step !== 'enhance') {
      setShowSliders(false);
    }
  }, [step, activeIndex, resetPreviewZoom]);

  // Build rotated source canvas whenever active page image or rotation changes
  useEffect(() => {
    let cancelled = false;
    if (!activePage) return;

    (async () => {
      const img = await loadImage(activePage.originalDataUrl);
      if (cancelled) return;
      const rotCanvas = drawRotatedImage(img, activePage.rotation);
      rotatedCanvasRef.current = rotCanvas;
      setImgAspect(rotCanvas.width / rotCanvas.height);
      setRotatedSourceUrl(rotCanvas.toDataURL('image/jpeg', 0.88));
    })();

    return () => {
      cancelled = true;
    };
  }, [activePage?.id, activePage?.originalDataUrl, activePage?.rotation]);

  // Compute exact fitted pixel box inside stageWrapRef matching imgAspect 1:1
  // Prevents tall portrait Android screens from letterboxing <img> inside a taller cropBoxRef
  const updateCropBoxSize = useCallback(() => {
    const stage = stageWrapRef.current;
    if (!stage || imgAspect <= 0) return;
    const style = window.getComputedStyle(stage);
    const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
    const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
    const availW = Math.max(0, stage.clientWidth - padX);
    const availH = Math.max(0, stage.clientHeight - padY);
    if (availW <= 0 || availH <= 0) return;

    let width = availW;
    let height = width / imgAspect;
    if (height > availH) {
      height = availH;
      width = height * imgAspect;
    }
    const nextW = Math.max(1, Math.floor(width));
    const nextH = Math.max(1, Math.floor(height));
    setCropBoxSize((prev) =>
      prev && prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH }
    );
  }, [imgAspect]);

  useEffect(() => {
    if (step !== 'crop') return;
    updateCropBoxSize();
    const rafId = window.requestAnimationFrame(updateCropBoxSize);
    window.addEventListener('resize', updateCropBoxSize);
    window.addEventListener('orientationchange', updateCropBoxSize);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && stageWrapRef.current) {
      ro = new ResizeObserver(() => updateCropBoxSize());
      ro.observe(stageWrapRef.current);
    }

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', updateCropBoxSize);
      window.removeEventListener('orientationchange', updateCropBoxSize);
      ro?.disconnect();
    };
  }, [step, updateCropBoxSize, rotatedSourceUrl]);

  // Two-stage progressive render on 'enhance' step:
  // 1) Fast 1500px preview for instant filter/slider response
  // 2) Automatic exact Medium Export (8 MP, q=0.82 / B/W PNG) upgrade so pinch & double-click zoom match Medium PDF 1:1
  useEffect(() => {
    if (step !== 'enhance' || !activePage) return;
    let cancelled = false;
    let hiResTimer: number | null = null;
    setIsProcessing(true);
    setIsUpgradingHiRes(false);

    const fastTimer = window.setTimeout(async () => {
      try {
        const fastRes = await processScannedPage({
          originalDataUrl: activePage.originalDataUrl,
          quad: activePage.quad,
          rotation: activePage.rotation,
          filter: activePage.filter,
          adjustments: activePage.adjustments,
          maxOutputSide: 1500,
          jpegQuality: MEDIUM_EXPORT_PROFILE.jpegQuality,
        });
        if (cancelled) return;
        setPreviewUrl(fastRes.processedDataUrl);
        setIsProcessing(false);
        setIsUpgradingHiRes(true);

        hiResTimer = window.setTimeout(async () => {
          try {
            const medRes = await processScannedPage({
              originalDataUrl: activePage.originalDataUrl,
              quad: activePage.quad,
              rotation: activePage.rotation,
              filter: activePage.filter,
              adjustments: activePage.adjustments,
              targetMegapixels: MEDIUM_EXPORT_PROFILE.megapixels,
              jpegQuality: MEDIUM_EXPORT_PROFILE.jpegQuality,
            });
            if (cancelled) return;
            setPreviewUrl(medRes.processedDataUrl);
            setPages((prev) =>
              prev.map((p, idx) =>
                idx === activeIndex
                  ? {
                      ...p,
                      processedDataUrl: medRes.processedDataUrl,
                      thumbnailDataUrl: medRes.thumbnailDataUrl,
                      width: medRes.width,
                      height: medRes.height,
                    }
                  : p
              )
            );
          } finally {
            if (!cancelled) setIsUpgradingHiRes(false);
          }
        }, 140);
      } catch {
        if (!cancelled) {
          setIsProcessing(false);
          setIsUpgradingHiRes(false);
        }
      }
    }, 60);

    return () => {
      cancelled = true;
      window.clearTimeout(fastTimer);
      if (hiResTimer !== null) window.clearTimeout(hiResTimer);
    };
  }, [
    step,
    activeIndex,
    activePage?.originalDataUrl,
    activePage?.quad,
    activePage?.rotation,
    activePage?.filter,
    activePage?.adjustments.brightness,
    activePage?.adjustments.contrast,
    activePage?.adjustments.detail,
  ]);

  // Draw live magnifier loupe while dragging a corner
  useEffect(() => {
    if (!loupePoint || !loupeCanvasRef.current || !rotatedCanvasRef.current) return;
    const src = rotatedCanvasRef.current;
    const dst = loupeCanvasRef.current;
    const ctx = dst.getContext('2d')!;
    const size = dst.width;
    const zoom = 2.6;
    const srcSampleW = size / zoom;
    const srcSampleH = size / zoom;
    const cx = loupePoint.x * src.width;
    const cy = loupePoint.y * src.height;

    ctx.fillStyle = '#0A0E12';
    ctx.fillRect(0, 0, size, size);
    ctx.drawImage(
      src,
      cx - srcSampleW / 2,
      cy - srcSampleH / 2,
      srcSampleW,
      srcSampleH,
      0,
      0,
      size,
      size
    );

    // Precision crosshair
    ctx.strokeStyle = '#10B981';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(size / 2 - 14, size / 2);
    ctx.lineTo(size / 2 + 14, size / 2);
    ctx.moveTo(size / 2, size / 2 - 14);
    ctx.lineTo(size / 2, size / 2 + 14);
    ctx.stroke();
  }, [loupePoint]);

  const updateActivePage = useCallback(
    (updater: (p: EditableDraftPage) => EditableDraftPage) => {
      setPages((prev) =>
        prev.map((p, idx) => (idx === activeIndex ? updater(p) : p))
      );
    },
    [activeIndex]
  );

  const getNormalizedPointer = (clientX: number, clientY: number): Point | null => {
    const box = cropBoxRef.current?.getBoundingClientRect();
    if (!box || box.width === 0 || box.height === 0) return null;
    return {
      x: clamp((clientX - box.left) / box.width, 0, 1),
      y: clamp((clientY - box.top) / box.height, 0, 1),
    };
  };

  const handlePointerDownStage = (e: React.PointerEvent<HTMLDivElement>) => {
    if (step !== 'crop' || !activePage) return;
    const pt = getNormalizedPointer(e.clientX, e.clientY);
    if (!pt) return;

    // 1. Check corners first (generous touch radius)
    const box = cropBoxRef.current!.getBoundingClientRect();
    const cornerHitRadiusX = 28 / box.width;
    const cornerHitRadiusY = 28 / box.height;

    for (let i = 0; i < 4; i++) {
      const c = activePage.quad[i];
      if (
        Math.abs(pt.x - c.x) <= cornerHitRadiusX &&
        Math.abs(pt.y - c.y) <= cornerHitRadiusY
      ) {
        e.currentTarget.setPointerCapture(e.pointerId);
        setDragTarget({ type: 'corner', index: i as 0 | 1 | 2 | 3 });
        setLoupePoint(c);
        return;
      }
    }

    // 2. Check edge midpoints (allows sliding an entire edge cleanly)
    for (let i = 0; i < 4; i++) {
      const a = activePage.quad[i];
      const b = activePage.quad[(i + 1) % 4];
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      if (
        Math.abs(pt.x - mid.x) <= cornerHitRadiusX &&
        Math.abs(pt.y - mid.y) <= cornerHitRadiusY
      ) {
        e.currentTarget.setPointerCapture(e.pointerId);
        setDragTarget({
          type: 'edge',
          index: i as 0 | 1 | 2 | 3,
          startQuad: activePage.quad,
          startPt: pt,
        });
        return;
      }
    }

    // 3. Inside quad -> recenter / move whole document selection
    if (pointInQuad(pt, activePage.quad)) {
      e.currentTarget.setPointerCapture(e.pointerId);
      setDragTarget({
        type: 'move',
        startQuad: activePage.quad,
        startPt: pt,
      });
    }
  };

  const handlePointerMoveStage = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragTarget || !activePage) return;
    const pt = getNormalizedPointer(e.clientX, e.clientY);
    if (!pt) return;

    if (dragTarget.type === 'corner') {
      const idx = dragTarget.index;
      setLoupePoint(pt);
      updateActivePage((p) => {
        const next: Quad = [...p.quad] as Quad;
        next[idx] = pt;
        return { ...p, quad: next };
      });
    } else if (dragTarget.type === 'edge') {
      const dx = pt.x - dragTarget.startPt.x;
      const dy = pt.y - dragTarget.startPt.y;
      const i = dragTarget.index;
      const j = ((i + 1) % 4) as 0 | 1 | 2 | 3;
      const sq = dragTarget.startQuad;
      const next: Quad = [...sq] as Quad;
      next[i] = { x: clamp(sq[i].x + dx, 0, 1), y: clamp(sq[i].y + dy, 0, 1) };
      next[j] = { x: clamp(sq[j].x + dx, 0, 1), y: clamp(sq[j].y + dy, 0, 1) };
      updateActivePage((p) => ({ ...p, quad: next }));
    } else if (dragTarget.type === 'move') {
      const sq = dragTarget.startQuad;
      let dx = pt.x - dragTarget.startPt.x;
      let dy = pt.y - dragTarget.startPt.y;

      const minX = Math.min(...sq.map((c) => c.x));
      const maxX = Math.max(...sq.map((c) => c.x));
      const minY = Math.min(...sq.map((c) => c.y));
      const maxY = Math.max(...sq.map((c) => c.y));

      dx = clamp(dx, -minX, 1 - maxX);
      dy = clamp(dy, -minY, 1 - maxY);

      const next = sq.map((c) => ({ x: c.x + dx, y: c.y + dy })) as Quad;
      updateActivePage((p) => ({ ...p, quad: next }));
    }
  };

  const handlePointerUpStage = () => {
    setDragTarget(null);
    setLoupePoint(null);
  };

  const handleAutoDetect = () => {
    if (!rotatedCanvasRef.current) return;
    const { quad } = detectDocumentQuad(rotatedCanvasRef.current);
    updateActivePage((p) => ({ ...p, quad }));
  };

  const handleFullFrame = () => {
    updateActivePage((p) => ({ ...p, quad: FULL_QUAD }));
  };

  const handleRecenterQuad = () => {
    const q = activePage.quad;
    const cx = (q[0].x + q[1].x + q[2].x + q[3].x) / 4;
    const cy = (q[0].y + q[1].y + q[2].y + q[3].y) / 4;
    const dx = 0.5 - cx;
    const dy = 0.5 - cy;
    const shifted = q.map((pt) => ({
      x: clamp(pt.x + dx, 0.01, 0.99),
      y: clamp(pt.y + dy, 0.01, 0.99),
    })) as Quad;
    updateActivePage((p) => ({ ...p, quad: shifted }));
  };

  const handleRotate = (delta: 90 | -90) => {
    updateActivePage((p) => {
      const nextRot = (((p.rotation + delta) % 360) + 360) % 360 as 0 | 90 | 180 | 270;
      // Rotate quad coordinates cleanly to match image rotation
      const rotatedQuad = p.quad.map((pt) =>
        delta === 90
          ? { x: 1 - pt.y, y: pt.x }
          : { x: pt.y, y: 1 - pt.x }
      );
      const reordered: Quad =
        delta === 90
          ? [rotatedQuad[3], rotatedQuad[0], rotatedQuad[1], rotatedQuad[2]]
          : [rotatedQuad[1], rotatedQuad[2], rotatedQuad[3], rotatedQuad[0]];
      return { ...p, rotation: nextRot, quad: reordered };
    });
  };

  const handleApplyFilterToAll = () => {
    if (!activePage) return;
    setPages((prev) =>
      prev.map((p) => ({
        ...p,
        filter: activePage.filter,
        adjustments: { ...activePage.adjustments },
      }))
    );
  };

  const handleAddMorePages = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    const added: EditableDraftPage[] = [];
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
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale);
      c.height = Math.round(img.height * scale);
      c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
      const normalizedUrl = c.toDataURL('image/jpeg', 0.92);
      const { quad } = detectDocumentQuad(c);
      added.push({
        id: `pg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        originalDataUrl: normalizedUrl,
        quad: quad || getCenteredFallbackQuad(c.width, c.height),
        rotation: 0,
        filter: activePage?.filter || 'magic',
        adjustments: { ...(activePage?.adjustments || DEFAULT_ADJUSTMENTS) },
      });
    }
    if (added.length > 0) {
      setPages((prev) => [...prev, ...added]);
      setActiveIndex(pages.length);
    }
    e.target.value = '';
  };

  const handleRemoveCurrentPage = () => {
    if (pages.length <= 1) return;
    const nextPages = pages.filter((_, idx) => idx !== activeIndex);
    setPages(nextPages);
    setActiveIndex(Math.min(activeIndex, nextPages.length - 1));
  };

  const handleMovePageOrder = (dir: -1 | 1) => {
    const target = activeIndex + dir;
    if (target < 0 || target >= pages.length) return;
    setPages((prev) => {
      const copy = [...prev];
      const [item] = copy.splice(activeIndex, 1);
      copy.splice(target, 0, item);
      return copy;
    });
    setActiveIndex(target);
  };

  const handleSaveAll = async () => {
    setIsSaving(true);
    try {
      const finalized: ScannedPage[] = [];
      for (const draft of pages) {
        const processed = await processScannedPage({
          originalDataUrl: draft.originalDataUrl,
          quad: draft.quad,
          rotation: draft.rotation,
          filter: draft.filter,
          adjustments: draft.adjustments,
          targetMegapixels: MEDIUM_EXPORT_PROFILE.megapixels,
          jpegQuality: MEDIUM_EXPORT_PROFILE.jpegQuality,
        });
        finalized.push({
          id: draft.id,
          originalDataUrl: draft.originalDataUrl,
          processedDataUrl: processed.processedDataUrl,
          thumbnailDataUrl: processed.thumbnailDataUrl,
          quad: draft.quad,
          rotation: draft.rotation,
          filter: draft.filter,
          adjustments: draft.adjustments,
          width: processed.width,
          height: processed.height,
          createdAt: Date.now(),
        });
      }
      onSave(title.trim() || initialTitle, finalized);
    } finally {
      setIsSaving(false);
    }
  };

  const handleEnhancePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!previewUrl) return;
    const viewport = enhanceViewportRef.current;
    if (!viewport) return;

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore if capture is unavailable
    }

    const pointers = activePointersRef.current;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointers.size === 2) {
      // Start two-finger pinch-to-zoom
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
        // Double-tap / double-click toggles 1x <-> 3.0x centered on exact tap/click location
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
          const nextPan = clampPan(-tapX * (targetZoom - 1), -tapY * (targetZoom - 1), targetZoom);
          setZoom(targetZoom);
          setPan(nextPan);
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

  const handleEnhancePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const pointers = activePointersRef.current;
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    const viewport = enhanceViewportRef.current;
    if (!viewport) return;

    if (pointers.size >= 2 && pinchStartRef.current) {
      const pts = Array.from(pointers.values());
      const rect = viewport.getBoundingClientRect();
      const curMidX = (pts[0].x + pts[1].x) * 0.5 - (rect.left + rect.width * 0.5);
      const curMidY = (pts[0].y + pts[1].y) * 0.5 - (rect.top + rect.height * 0.5);
      const curDist = Math.max(10, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));

      const start = pinchStartRef.current;
      const nextZoom = clamp(
        start.zoom * (curDist / start.dist),
        MIN_PREVIEW_ZOOM,
        MAX_PREVIEW_ZOOM
      );

      if (nextZoom <= 1.02) {
        setZoom(1);
        setPan({ x: 0, y: 0 });
      } else {
        const ratio = nextZoom / start.zoom;
        const rawPanX = curMidX - (start.midX - start.pan.x) * ratio;
        const rawPanY = curMidY - (start.midY - start.pan.y) * ratio;
        setZoom(nextZoom);
        setPan(clampPan(rawPanX, rawPanY, nextZoom));
      }
      return;
    }

    if (pointers.size === 1 && panStartRef.current && panStartRef.current.pointerId === e.pointerId) {
      const dx = e.clientX - panStartRef.current.x;
      const dy = e.clientY - panStartRef.current.y;
      if (Math.hypot(dx, dy) > 4) {
        lastTapRef.current = null;
      }
      setPan(clampPan(panStartRef.current.pan.x + dx, panStartRef.current.pan.y + dy, zoomRef.current));
    }
  };

  const handleEnhancePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const pointers = activePointersRef.current;
    pointers.delete(e.pointerId);

    if (pointers.size < 2) {
      pinchStartRef.current = null;
    }

    if (pointers.size === 1 && zoomRef.current > 1.02) {
      // Smoothly hand off remaining finger to single-finger pan without jumping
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

  const handleEnhanceWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!previewUrl) return;
    const viewport = enhanceViewportRef.current;
    if (!viewport) return;
    e.preventDefault();

    const rect = viewport.getBoundingClientRect();
    const cursorX = e.clientX - (rect.left + rect.width * 0.5);
    const cursorY = e.clientY - (rect.top + rect.height * 0.5);
    const factor = e.deltaY < 0 ? 1.16 : 0.86;
    const curZoom = zoomRef.current;
    const nextZoom = clamp(curZoom * factor, MIN_PREVIEW_ZOOM, MAX_PREVIEW_ZOOM);

    setIsGesturing(false);
    if (nextZoom <= 1.03) {
      setZoom(1);
      setPan({ x: 0, y: 0 });
    } else {
      const ratio = nextZoom / curZoom;
      const rawPanX = cursorX - (cursorX - panRef.current.x) * ratio;
      const rawPanY = cursorY - (cursorY - panRef.current.y) * ratio;
      setZoom(nextZoom);
      setPan(clampPan(rawPanX, rawPanY, nextZoom));
    }
  };

  const handleFilterButtonClick = (modeKey: FilterMode) => {
    if (!activePage) return;
    if (activePage.filter === modeKey) {
      // 2nd click on the already-selected mode toggles its adjustment controls
      setShowSliders((prev) => !prev);
    } else {
      updateActivePage((p) => ({ ...p, filter: modeKey }));
      setShowSliders(false);
    }
  };

  if (!activePage) return null;

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-[#0D1117] text-white">
      <input
        ref={addPageInputRef}
        type="file"
        accept="image/*"
        multiple
        onChange={handleAddMorePages}
        className="hidden"
      />

      {/* Top Editor Header */}
      <header className="flex items-center justify-between gap-3 px-4 py-3 pt-safe bg-[#141A21] border-b border-white/10">
        <button
          type="button"
          onClick={onCancel}
          className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl text-slate-300 hover:bg-white/10 hover:text-white transition-colors"
          aria-label="Volver"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>

        <div className="flex-1 min-w-0 max-w-md">
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Nombre del documento"
            aria-label="Nombre del documento"
            className="w-full bg-white/8 hover:bg-white/12 focus:bg-white/15 border border-white/10 focus:border-[#0F9D7E] rounded-xl px-3.5 py-2 text-sm font-medium text-white placeholder:text-slate-400 outline-none transition-colors"
          />
        </div>

        {/* Step Toggle + Primary Save */}
        <div className="flex items-center gap-2 shrink-0">
          <div className="hidden sm:flex items-center p-1 rounded-xl bg-white/8 border border-white/10">
            <button
              type="button"
              onClick={() => setStep('crop')}
              className={`min-h-[36px] px-3 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors whitespace-nowrap ${
                step === 'crop' ? 'bg-[#0F9D7E] text-white' : 'text-slate-300 hover:text-white'
              }`}
            >
              <Crop className="w-3.5 h-3.5" />
              <span>Recortar</span>
            </button>
            <button
              type="button"
              onClick={() => setStep('enhance')}
              className={`min-h-[36px] px-3 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors whitespace-nowrap ${
                step === 'enhance' ? 'bg-[#0F9D7E] text-white' : 'text-slate-300 hover:text-white'
              }`}
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>Filtros</span>
            </button>
          </div>

          {step === 'crop' ? (
            <button
              type="button"
              onClick={() => setStep('enhance')}
              className="min-h-[44px] px-4 rounded-xl bg-[#0F9D7E] hover:bg-[#0B8268] text-white text-xs sm:text-sm font-semibold flex items-center gap-1.5 transition-colors whitespace-nowrap"
            >
              <span>Siguiente</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          ) : (
            <button
              type="button"
              onClick={handleSaveAll}
              disabled={isSaving}
              className="min-h-[44px] px-4 rounded-xl bg-[#0F9D7E] hover:bg-[#0B8268] disabled:opacity-60 text-white text-xs sm:text-sm font-semibold flex items-center gap-1.5 transition-colors whitespace-nowrap"
            >
              <Check className="w-4 h-4" />
              <span>{isSaving ? 'Guardando...' : 'Guardar y Exportar'}</span>
            </button>
          )}
        </div>
      </header>

      {/* Center Interactive Canvas Stage */}
      <div
        ref={stageWrapRef}
        className="relative flex-1 min-h-0 flex items-center justify-center p-4 sm:p-6 overflow-hidden bg-[#090D12]"
      >
        {step === 'crop' ? (
          <>
            {/* Precision Loupe Magnifier while dragging a corner */}
            {loupePoint && (
              <div
                className={`absolute top-4 z-30 w-28 h-28 rounded-full overflow-hidden border-2 border-[#10B981] shadow-2xl pointer-events-none ${
                  loupePoint.x < 0.5 ? 'right-4' : 'left-4'
                }`}
              >
                <canvas ref={loupeCanvasRef} width={112} height={112} className="w-full h-full" />
              </div>
            )}

            {/* Exact 1:1 fitted image box with zero letterboxing so SVG overlay & drag handles align to 0.0px */}
            <div
              ref={cropBoxRef}
              onPointerDown={handlePointerDownStage}
              onPointerMove={handlePointerMoveStage}
              onPointerUp={handlePointerUpStage}
              onPointerCancel={handlePointerUpStage}
              style={{
                width: cropBoxSize ? `${cropBoxSize.width}px` : undefined,
                height: cropBoxSize ? `${cropBoxSize.height}px` : undefined,
                touchAction: 'none',
              }}
              className="relative shrink-0 flex items-center justify-center cursor-crosshair select-none"
            >
              {rotatedSourceUrl && (
                <img
                  src={rotatedSourceUrl}
                  alt="Documento capturado para recorte"
                  draggable={false}
                  onLoad={(e) => {
                    const nw = e.currentTarget.naturalWidth;
                    const nh = e.currentTarget.naturalHeight;
                    if (nw > 0 && nh > 0) {
                      const nextAspect = nw / nh;
                      if (Math.abs(nextAspect - imgAspect) > 0.002) {
                        setImgAspect(nextAspect);
                      } else {
                        updateCropBoxSize();
                      }
                    }
                  }}
                  className="w-full h-full block rounded-lg pointer-events-none"
                />
              )}

              {/* Interactive SVG Perspective Quad in exact 1:1 CSS pixel coordinates */}
              {cropBoxSize && (
                <svg
                  className="absolute inset-0 w-full h-full pointer-events-none overflow-visible"
                  viewBox={`0 0 ${cropBoxSize.width} ${cropBoxSize.height}`}
                >
                  <defs>
                    <mask id="doc-crop-mask">
                      <rect
                        x="0"
                        y="0"
                        width={cropBoxSize.width}
                        height={cropBoxSize.height}
                        fill="white"
                      />
                      <polygon
                        points={activePage.quad
                          .map((p) => `${p.x * cropBoxSize.width},${p.y * cropBoxSize.height}`)
                          .join(' ')}
                        fill="black"
                      />
                    </mask>
                  </defs>

                  {/* Dim outside region */}
                  <rect
                    x="0"
                    y="0"
                    width={cropBoxSize.width}
                    height={cropBoxSize.height}
                    fill="rgba(0,0,0,0.52)"
                    mask="url(#doc-crop-mask)"
                  />

                  {/* Selected quad outline */}
                  <polygon
                    points={activePage.quad
                      .map((p) => `${p.x * cropBoxSize.width},${p.y * cropBoxSize.height}`)
                      .join(' ')}
                    fill="rgba(15,157,126,0.08)"
                    stroke="#10B981"
                    strokeWidth="2.5"
                    strokeLinejoin="round"
                  />

                  {/* Subtle perspective guide lines inside quad */}
                  <line
                    x1={((activePage.quad[0].x + activePage.quad[1].x) * cropBoxSize.width) / 2}
                    y1={((activePage.quad[0].y + activePage.quad[1].y) * cropBoxSize.height) / 2}
                    x2={((activePage.quad[3].x + activePage.quad[2].x) * cropBoxSize.width) / 2}
                    y2={((activePage.quad[3].y + activePage.quad[2].y) * cropBoxSize.height) / 2}
                    stroke="rgba(16,185,129,0.35)"
                    strokeWidth="1"
                    strokeDasharray="6 5"
                  />
                  <line
                    x1={((activePage.quad[0].x + activePage.quad[3].x) * cropBoxSize.width) / 2}
                    y1={((activePage.quad[0].y + activePage.quad[3].y) * cropBoxSize.height) / 2}
                    x2={((activePage.quad[1].x + activePage.quad[2].x) * cropBoxSize.width) / 2}
                    y2={((activePage.quad[1].y + activePage.quad[2].y) * cropBoxSize.height) / 2}
                    stroke="rgba(16,185,129,0.35)"
                    strokeWidth="1"
                    strokeDasharray="6 5"
                  />
                </svg>
              )}

              {/* Corner Drag Handles (HTML overlay for crisp undistorted circles) */}
              {cropBoxSize &&
                activePage.quad.map((pt, idx) => (
                  <div
                    key={`c_${idx}`}
                    style={{ left: `${pt.x * 100}%`, top: `${pt.y * 100}%` }}
                    className="absolute -translate-x-1/2 -translate-y-1/2 pointer-events-none"
                  >
                    <div
                      className={`w-6 h-6 rounded-full border-[3px] shadow-md transition-transform ${
                        dragTarget?.type === 'corner' && dragTarget.index === idx
                          ? 'bg-[#10B981] border-white scale-125'
                          : 'bg-white border-[#0F9D7E]'
                      }`}
                    />
                  </div>
                ))}

              {/* Edge Midpoint Bars */}
              {cropBoxSize &&
                activePage.quad.map((pt, idx) => {
                  const next = activePage.quad[(idx + 1) % 4];
                  const mx = ((pt.x + next.x) / 2) * 100;
                  const my = ((pt.y + next.y) / 2) * 100;
                  return (
                    <div
                      key={`e_${idx}`}
                      style={{ left: `${mx}%`, top: `${my}%` }}
                      className="absolute -translate-x-1/2 -translate-y-1/2 pointer-events-none"
                    >
                      <div className="w-3.5 h-3.5 rounded-full bg-[#10B981]/90 border-2 border-white shadow" />
                    </div>
                  );
                })}
            </div>

            <div className="absolute bottom-3 left-1/2 -translate-x-1/2 px-3.5 py-1 rounded-lg bg-black/70 text-[11px] text-slate-200 whitespace-nowrap pointer-events-none">
              Arrastra esquinas, bordes o el centro para recentrar el documento
            </div>
          </>
        ) : (
          <div
            ref={enhanceViewportRef}
            onPointerDown={handleEnhancePointerDown}
            onPointerMove={handleEnhancePointerMove}
            onPointerUp={handleEnhancePointerUp}
            onPointerCancel={handleEnhancePointerUp}
            onWheel={handleEnhanceWheel}
            style={{ touchAction: 'none' }}
            className={`relative h-full w-full flex items-center justify-center overflow-hidden select-none ${
              zoom > 1.02 ? 'cursor-grab active:cursor-grabbing' : 'cursor-zoom-in'
            }`}
          >
            {previewUrl ? (
              <div
                style={{
                  transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
                  transition: isGesturing ? 'none' : 'transform 160ms ease-out',
                }}
                className="h-full w-full flex items-center justify-center will-change-transform"
              >
                <img
                  src={previewUrl}
                  alt="Vista previa del documento procesado"
                  draggable={false}
                  className="max-h-full max-w-full object-contain rounded-lg shadow-2xl bg-white pointer-events-none select-none"
                />
              </div>
            ) : (
              <div className="text-sm text-slate-400">Procesando perspectiva...</div>
            )}

            {zoom > 1.02 && (
              <div className="absolute top-3 left-3 z-20 flex items-center gap-1.5 rounded-xl bg-black/80 border border-white/15 px-2.5 py-1.5 shadow-lg">
                <span className="text-xs font-mono font-semibold tabular-nums text-emerald-300">
                  {zoom.toFixed(1)}×
                </span>
                <button
                  type="button"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={resetPreviewZoom}
                  className="px-2 py-0.5 rounded-lg bg-white/12 hover:bg-white/22 text-[11px] font-semibold text-white transition-colors"
                >
                  Restablecer
                </button>
              </div>
            )}

            {(isProcessing || isUpgradingHiRes) && (
              <div className="absolute top-3 right-3 z-20 px-3 py-1.5 rounded-lg bg-black/75 text-xs font-medium text-emerald-300 pointer-events-none">
                {isProcessing ? 'Aplicando filtro...' : 'Renderizando calidad Media...'}
              </div>
            )}

            {previewUrl && zoom <= 1.02 && !isProcessing && !isUpgradingHiRes && (
              <div className="absolute bottom-2 left-1/2 -translate-x-1/2 px-3 py-1 rounded-lg bg-black/65 text-[11px] text-slate-200 whitespace-nowrap pointer-events-none">
                Pellizca o doble clic para ampliar (Calidad Media)
              </div>
            )}
          </div>
        )}
      </div>

      {/* Multi-page Filmstrip Strip (always accessible so users can add/manage pages) */}
      <div className="bg-[#121820] border-t border-white/10 px-4 py-2 flex items-center gap-2 overflow-x-auto">
        <div className="flex items-center gap-2">
          {pages.map((p, idx) => (
            <button
              key={p.id}
              type="button"
              onClick={() => setActiveIndex(idx)}
              className={`relative shrink-0 w-11 h-14 rounded-lg overflow-hidden border-2 transition-all ${
                idx === activeIndex
                  ? 'border-[#0F9D7E] ring-2 ring-[#0F9D7E]/30'
                  : 'border-white/15 opacity-70 hover:opacity-100'
              }`}
            >
              <img
                src={p.thumbnailDataUrl || p.originalDataUrl}
                alt={`Página ${idx + 1}`}
                className="w-full h-full object-cover"
              />
              <span className="absolute bottom-0 inset-x-0 bg-black/75 text-[10px] font-mono tabular-nums text-center text-white leading-tight py-0.5">
                {idx + 1}
              </span>
            </button>
          ))}

          <button
            type="button"
            onClick={() => addPageInputRef.current?.click()}
            className="shrink-0 w-11 h-14 rounded-lg border border-dashed border-white/25 hover:border-[#0F9D7E] text-slate-400 hover:text-[#10B981] flex flex-col items-center justify-center gap-0.5 transition-colors"
            title="Añadir otra página"
          >
            <ImagePlus className="w-4 h-4" />
            <span className="text-[9px] font-medium">Añadir</span>
          </button>
        </div>

        <div className="ml-auto flex items-center gap-1 pl-3 shrink-0">
          {pages.length > 1 && (
            <>
              <button
                type="button"
                onClick={() => handleMovePageOrder(-1)}
                disabled={activeIndex === 0}
                aria-label="Mover página atrás"
                className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-lg bg-white/8 hover:bg-white/15 disabled:opacity-35 transition-colors"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <span className="text-xs font-mono tabular-nums text-slate-300 px-1.5">
                {activeIndex + 1}/{pages.length}
              </span>
              <button
                type="button"
                onClick={() => handleMovePageOrder(1)}
                disabled={activeIndex === pages.length - 1}
                aria-label="Mover página adelante"
                className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-lg bg-white/8 hover:bg-white/15 disabled:opacity-35 transition-colors"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={handleRemoveCurrentPage}
                aria-label="Eliminar página"
                className="min-h-[38px] min-w-[38px] ml-1 flex items-center justify-center rounded-lg bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 transition-colors"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </>
          )}
        </div>
      </div>

      {/* Bottom Tool Controls (Crop Tools OR Filter & Fine-Tune Deck) */}
      <footer className="bg-[#141A21] border-t border-white/10 px-4 py-3 pb-safe">
        {step === 'crop' ? (
          <div className="max-w-2xl mx-auto flex items-center justify-between gap-2 overflow-x-auto">
            <button
              type="button"
              onClick={handleAutoDetect}
              className="min-h-[48px] px-3.5 rounded-xl bg-white/8 hover:bg-white/15 flex items-center gap-2 text-xs font-medium text-white whitespace-nowrap shrink-0 transition-colors"
            >
              <Wand2 className="w-4 h-4 text-[#10B981]" />
              <span>Auto-bordes</span>
            </button>

            <button
              type="button"
              onClick={handleRecenterQuad}
              className="min-h-[48px] px-3.5 rounded-xl bg-white/8 hover:bg-white/15 flex items-center gap-2 text-xs font-medium text-white whitespace-nowrap shrink-0 transition-colors"
            >
              <Focus className="w-4 h-4 text-slate-300" />
              <span>Recentrar</span>
            </button>

            <button
              type="button"
              onClick={handleFullFrame}
              className="min-h-[48px] px-3.5 rounded-xl bg-white/8 hover:bg-white/15 flex items-center gap-2 text-xs font-medium text-white whitespace-nowrap shrink-0 transition-colors"
            >
              <Maximize2 className="w-4 h-4 text-slate-300" />
              <span>Todo</span>
            </button>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => handleRotate(-90)}
                aria-label="Rotar 90 grados a la izquierda"
                className="min-h-[48px] px-3 rounded-xl bg-white/8 hover:bg-white/15 flex items-center gap-1.5 text-xs font-medium text-white whitespace-nowrap transition-colors"
              >
                <RotateCcw className="w-4 h-4" />
                <span className="hidden sm:inline">Izq.</span>
              </button>
              <button
                type="button"
                onClick={() => handleRotate(90)}
                aria-label="Rotar 90 grados a la derecha"
                className="min-h-[48px] px-3 rounded-xl bg-white/8 hover:bg-white/15 flex items-center gap-1.5 text-xs font-medium text-white whitespace-nowrap transition-colors"
              >
                <RotateCw className="w-4 h-4" />
                <span className="hidden sm:inline">Der.</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="max-w-3xl mx-auto space-y-2.5">
            {/* Mode-Specific Fine-Tuning Drawer (opened on 2nd click of active filter mode) */}
            {showSliders && (() => {
              const labels = MODE_SLIDER_LABELS[activePage.filter];
              const isModified =
                activePage.adjustments.brightness !== DEFAULT_ADJUSTMENTS.brightness ||
                activePage.adjustments.contrast !== DEFAULT_ADJUSTMENTS.contrast ||
                (labels.detail && activePage.adjustments.detail !== DEFAULT_ADJUSTMENTS.detail);

              return (
                <div className="rounded-xl bg-white/5 border border-white/10 p-3 space-y-3">
                  <div className="flex items-center justify-between gap-2 pb-2 border-b border-white/10">
                    <div className="flex items-center gap-2 min-w-0">
                      <SlidersHorizontal className="w-3.5 h-3.5 text-[#10B981] shrink-0" />
                      <span className="text-xs font-semibold text-white truncate">
                        Ajustes · {FILTER_LABELS[activePage.filter].name}
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {isModified && (
                        <button
                          type="button"
                          onClick={() =>
                            updateActivePage((p) => ({
                              ...p,
                              adjustments: { ...DEFAULT_ADJUSTMENTS },
                            }))
                          }
                          className="min-h-[32px] px-2.5 rounded-lg bg-white/8 hover:bg-white/15 text-[11px] font-medium text-slate-200 whitespace-nowrap transition-colors"
                        >
                          Restablecer
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setShowSliders(false)}
                        aria-label={`Ocultar ajustes de ${FILTER_LABELS[activePage.filter].name}`}
                        title="Ocultar ajustes"
                        className="min-h-[34px] min-w-[34px] flex items-center justify-center rounded-lg bg-white/10 hover:bg-white/20 text-slate-100 transition-colors"
                      >
                        <ChevronDown className="w-4 h-4" />
                      </button>
                    </div>
                  </div>

                  <div
                    className={`grid grid-cols-1 gap-3 ${
                      labels.detail ? 'sm:grid-cols-3' : 'sm:grid-cols-2'
                    }`}
                  >
                    <label className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs text-slate-300">
                        <span>{labels.brightness}</span>
                        <span className="font-mono tabular-nums text-slate-400">
                          {activePage.adjustments.brightness}
                        </span>
                      </div>
                      <input
                        type="range"
                        min={-40}
                        max={40}
                        value={activePage.adjustments.brightness}
                        onChange={(e) =>
                          updateActivePage((p) => ({
                            ...p,
                            adjustments: { ...p.adjustments, brightness: Number(e.target.value) },
                          }))
                        }
                        className="w-full scanner-range"
                      />
                    </label>

                    <label className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs text-slate-300">
                        <span>{labels.contrast}</span>
                        <span className="font-mono tabular-nums text-slate-400">
                          {activePage.adjustments.contrast}
                        </span>
                      </div>
                      <input
                        type="range"
                        min={-40}
                        max={45}
                        value={activePage.adjustments.contrast}
                        onChange={(e) =>
                          updateActivePage((p) => ({
                            ...p,
                            adjustments: { ...p.adjustments, contrast: Number(e.target.value) },
                          }))
                        }
                        className="w-full scanner-range"
                      />
                    </label>

                    {labels.detail && (
                      <label className="space-y-1.5">
                        <div className="flex items-center justify-between text-xs text-slate-300">
                          <span>{labels.detail}</span>
                          <span className="font-mono tabular-nums text-slate-400">
                            {activePage.adjustments.detail}%
                          </span>
                        </div>
                        <input
                          type="range"
                          min={0}
                          max={100}
                          value={activePage.adjustments.detail}
                          onChange={(e) =>
                            updateActivePage((p) => ({
                              ...p,
                              adjustments: { ...p.adjustments, detail: Number(e.target.value) },
                            }))
                          }
                          className="w-full scanner-range"
                        />
                      </label>
                    )}
                  </div>
                </div>
              );
            })()}

            {/* Filter Mode Selector Row (2nd click on active mode opens its adjustments) + Secondary Actions */}
            <div className="flex items-center justify-between gap-2 overflow-x-auto">
              <div className="flex items-center gap-1.5">
                {(Object.keys(FILTER_LABELS) as FilterMode[]).map((modeKey) => {
                  const active = activePage.filter === modeKey;
                  return (
                    <button
                      key={modeKey}
                      type="button"
                      onClick={() => handleFilterButtonClick(modeKey)}
                      title={
                        active
                          ? showSliders
                            ? `Ocultar ajustes de ${FILTER_LABELS[modeKey].name}`
                            : `Pulsa otra vez para ajustar ${FILTER_LABELS[modeKey].name}`
                          : FILTER_LABELS[modeKey].hint
                      }
                      className={`min-h-[44px] px-3.5 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 ${
                        active
                          ? 'bg-[#0F9D7E] text-white'
                          : 'bg-white/8 text-slate-300 hover:bg-white/15 hover:text-white'
                      }`}
                    >
                      <span>{FILTER_LABELS[modeKey].name}</span>
                      {active &&
                        (showSliders ? (
                          <ChevronDown className="w-3.5 h-3.5 opacity-95" />
                        ) : (
                          <SlidersHorizontal className="w-3 h-3 opacity-80" />
                        ))}
                    </button>
                  );
                })}
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => handleRotate(90)}
                  aria-label="Girar página 90 grados"
                  title="Girar esta página 90°"
                  className="min-h-[44px] px-3 rounded-xl bg-white/8 hover:bg-white/15 text-xs font-medium text-slate-200 flex items-center gap-1.5 whitespace-nowrap"
                >
                  <RotateCw className="w-4 h-4" />
                  <span className="hidden sm:inline">Girar 90°</span>
                </button>

                <button
                  type="button"
                  onClick={() => setStep('crop')}
                  className="min-h-[44px] px-3 rounded-xl bg-white/8 hover:bg-white/15 text-xs font-medium text-slate-200 flex items-center gap-1.5 whitespace-nowrap"
                >
                  <Crop className="w-4 h-4" />
                  <span className="hidden sm:inline">Recortar</span>
                </button>

                {pages.length > 1 && (
                  <button
                    type="button"
                    onClick={handleApplyFilterToAll}
                    className="min-h-[44px] px-3 rounded-xl bg-white/8 hover:bg-white/15 text-xs font-medium text-emerald-300 whitespace-nowrap"
                    title="Aplicar este modo y ajustes a todas las páginas"
                  >
                    Aplicar a todas
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
      </footer>
    </div>
  );
};
