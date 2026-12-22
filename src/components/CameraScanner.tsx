import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  Camera,
  Crop,
  FilePlus2,
  Grid3X3,
  ImagePlus,
  RefreshCw,
  SwitchCamera,
  X,
  Zap,
  ZapOff,
} from 'lucide-react';
import { Quad, ScanCaptureMode } from '../types/scanner';
import {
  blendDocumentFingerprints,
  createSampleCaptureDataUrl,
  detectDocumentQuad,
  DocumentFingerprint,
  DocumentFormatId,
  getCenteredFallbackQuad,
  isRectangularDocumentQuad,
  loadImage,
  quadArea,
} from '../lib/vision';

/** Compute a centered vertical DIN A4 rectangle (210:297) inside the rendered video viewport */
function computePortraitA4GuideBox(viewW: number, viewH: number) {
  const a4Ratio = 210 / 297; // 0.7071
  const maxW = viewW * 0.9;
  const maxH = viewH * 0.86;
  let guideH = maxH;
  let guideW = guideH * a4Ratio;
  if (guideW > maxW) {
    guideW = maxW;
    guideH = guideW / a4Ratio;
  }
  const x = (viewW - guideW) * 0.5;
  const y = (viewH - guideH) * 0.5;
  return { x, y, width: guideW, height: guideH };
}

export interface CapturedDraft {
  id: string;
  originalDataUrl: string;
  quad: Quad;
}

interface CameraScannerProps {
  initialMode?: ScanCaptureMode;
  onCancel: () => void;
  onComplete: (captures: CapturedDraft[], mode: ScanCaptureMode) => void;
}

interface VideoDisplayRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * 1D One-Euro velocity-adaptive low-pass filter:
 * - Rock-solid (zero micro-jitter) when the phone is held still
 * - Instant, silky, low-lag response when panning, tilting, or zooming
 */
class OneEuro1D {
  private xPrev: number | null = null;
  private dxPrev = 0;

  constructor(
    private readonly minCutoff = 1.8,
    private readonly beta = 22.0,
    private readonly dCutoff = 1.0
  ) {}

  reset(value?: number) {
    this.xPrev = value ?? null;
    this.dxPrev = 0;
  }

  private alpha(cutoff: number, dt: number): number {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / dt);
  }

  filter(x: number, dt: number): number {
    if (this.xPrev === null) {
      this.xPrev = x;
      this.dxPrev = 0;
      return x;
    }
    const safeDt = Math.max(0.004, Math.min(0.12, dt));
    const dx = (x - this.xPrev) / safeDt;
    const aD = this.alpha(this.dCutoff, safeDt);
    const dxHat = this.dxPrev + aD * (dx - this.dxPrev);
    const cutoff = this.minCutoff + this.beta * Math.abs(dxHat);
    const aX = this.alpha(cutoff, safeDt);
    const xHat = this.xPrev + aX * (x - this.xPrev);
    this.xPrev = xHat;
    this.dxPrev = dxHat;
    return xHat;
  }
}

class OneEuroQuadFilter {
  private readonly fx: OneEuro1D[];
  private readonly fy: OneEuro1D[];

  constructor(minCutoff = 1.8, beta = 22.0, dCutoff = 1.0) {
    this.fx = Array.from({ length: 4 }, () => new OneEuro1D(minCutoff, beta, dCutoff));
    this.fy = Array.from({ length: 4 }, () => new OneEuro1D(minCutoff, beta, dCutoff));
  }

  reset(quad?: Quad | null) {
    for (let i = 0; i < 4; i++) {
      this.fx[i].reset(quad ? quad[i].x : undefined);
      this.fy[i].reset(quad ? quad[i].y : undefined);
    }
  }

  filter(quad: Quad, dt: number): Quad {
    return [
      { x: this.fx[0].filter(quad[0].x, dt), y: this.fy[0].filter(quad[0].y, dt) },
      { x: this.fx[1].filter(quad[1].x, dt), y: this.fy[1].filter(quad[1].y, dt) },
      { x: this.fx[2].filter(quad[2].x, dt), y: this.fy[2].filter(quad[2].y, dt) },
      { x: this.fx[3].filter(quad[3].x, dt), y: this.fy[3].filter(quad[3].y, dt) },
    ];
  }
}

function quadMaxDelta(a: Quad, b: Quad): number {
  let max = 0;
  for (let i = 0; i < 4; i++) {
    const d = Math.hypot(a[i].x - b[i].x, a[i].y - b[i].y);
    if (d > max) max = d;
  }
  return max;
}

/**
 * Compute corner L-bracket SVG path segments in exact CSS pixel space so corners hug the exact perspective edges
 */
function buildCornerBracketPath(quad: Quad, idx: number, w: number, h: number, armLen = 22): string {
  const prev = quad[(idx + 3) % 4];
  const cur = quad[idx];
  const next = quad[(idx + 1) % 4];

  const cx = cur.x * w;
  const cy = cur.y * h;

  const ax = prev.x * w - cx;
  const ay = prev.y * h - cy;
  const al = Math.hypot(ax, ay) || 1;
  const lenA = Math.min(armLen, al * 0.24);

  const bx = next.x * w - cx;
  const by = next.y * h - cy;
  const bl = Math.hypot(bx, by) || 1;
  const lenB = Math.min(armLen, bl * 0.24);

  const p1x = cx + (ax / al) * lenA;
  const p1y = cy + (ay / al) * lenA;
  const p2x = cx + (bx / bl) * lenB;
  const p2y = cy + (by / bl) * lenB;

  return `M ${p1x.toFixed(1)} ${p1y.toFixed(1)} L ${cx.toFixed(1)} ${cy.toFixed(1)} L ${p2x.toFixed(1)} ${p2y.toFixed(1)}`;
}

interface NativeCameraResultPayload {
  urls?: string[];
  mode?: ScanCaptureMode;
  openGallery?: boolean;
  cancelled?: boolean;
  error?: string;
}

interface ScanPdfAndroidCameraBridge {
  openNativeCamera?: (mode: string) => boolean;
  openSystemCamera?: () => boolean;
}

function getAndroidCameraBridge(): ScanPdfAndroidCameraBridge | null {
  if (typeof window === 'undefined') return null;
  const bridge = (window as unknown as { ScanPDFAndroid?: ScanPdfAndroidCameraBridge })
    .ScanPDFAndroid;
  return bridge && typeof bridge.openNativeCamera === 'function' ? bridge : null;
}

export const CameraScanner: React.FC<CameraScannerProps> = ({
  initialMode = 'single',
  onCancel,
  onComplete,
}) => {
  const [mode, setMode] = useState<ScanCaptureMode>(initialMode);
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [showGrid, setShowGrid] = useState(true);
  const [manualMode, setManualMode] = useState(false);
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);

  const [cameraState, setCameraState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [cameraError, setCameraError] = useState<string>('');
  const [isDocLocked, setIsDocLocked] = useState<boolean>(false);
  const [detectedFormatLabel, setDetectedFormatLabel] = useState<string | null>(null);
  const [flashEffect, setFlashEffect] = useState(false);
  const [captures, setCaptures] = useState<CapturedDraft[]>([]);
  const [isImporting, setIsImporting] = useState(false);
  const [isCapturing, setIsCapturing] = useState(false);
  const [nativeCameraActive, setNativeCameraActive] = useState<boolean>(() =>
    Boolean(getAndroidCameraBridge())
  );
  const [nativeStatusText, setNativeStatusText] = useState('Abriendo cámara de Android...');
  const [focusPoint, setFocusPoint] = useState<{ x: number; y: number; key: number } | null>(null);
  const [videoDisplayRect, setVideoDisplayRect] = useState<VideoDisplayRect | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scratchCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const isCapturingRef = useRef<boolean>(false);
  const focusTimerRef = useRef<number | null>(null);
  const nativeLaunchedRef = useRef<boolean>(false);

  // Direct SVG DOM refs for 60 FPS zero-re-render tracking overlay
  const overlayGroupRef = useRef<SVGGElement | null>(null);
  const maskPolyRef = useRef<SVGPolygonElement | null>(null);
  const borderPolyRef = useRef<SVGPolygonElement | null>(null);
  const cornerPathRefs = useRef<Array<SVGPathElement | null>>([null, null, null, null]);
  const cornerDotRefs = useRef<Array<SVGCircleElement | null>>([null, null, null, null]);

  // Real-time tracking state refs (mutated inside RAF without React re-renders)
  const oneEuroRef = useRef<OneEuroQuadFilter>(new OneEuroQuadFilter(1.8, 22.0, 1.0));
  const targetQuadRef = useRef<Quad | null>(null);
  const displayQuadRef = useRef<Quad | null>(null);
  const lastGoodLockRef = useRef<{
    quad: Quad;
    conf: number;
    time: number;
    formatId: DocumentFormatId | null;
    formatLabel: string | null;
    fingerprint: DocumentFingerprint | null;
  } | null>(null);
  const pendingJumpRef = useRef<{
    quad: Quad;
    conf: number;
    time: number;
    formatId: DocumentFormatId | null;
    formatLabel: string | null;
    fingerprint: DocumentFingerprint | null;
  } | null>(null);
  const pendingFormatSwapRef = useRef<{
    quad: Quad;
    conf: number;
    time: number;
    formatId: DocumentFormatId;
    formatLabel: string;
    fingerprint: DocumentFingerprint | null;
    count: number;
  } | null>(null);
  const lockedUiRef = useRef<boolean>(false);
  const formatLabelUiRef = useRef<string | null>(null);
  const lastVideoDimsRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
  const videoDisplayRectRef = useRef<VideoDisplayRect | null>(null);
  const sampleCounterRef = useRef<number>(0);

  const stopStream = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
  }, []);

  /**
   * Compute the exact rendered pixel rectangle of the <video> content inside stageRef
   * so (0..1, 0..1) video coordinates align 1:1 with the SVG overlay on every Android aspect ratio.
   */
  const updateVideoRect = useCallback(() => {
    const video = videoRef.current;
    const stage = stageRef.current;
    if (!video || !stage || !video.videoWidth || !video.videoHeight) return;

    const stageBox = stage.getBoundingClientRect();
    const videoBox = video.getBoundingClientRect();
    if (stageBox.width <= 0 || stageBox.height <= 0 || videoBox.width <= 0 || videoBox.height <= 0) {
      return;
    }

    const vRatio = video.videoWidth / video.videoHeight;
    const elRatio = videoBox.width / videoBox.height;

    let renderW = videoBox.width;
    let renderH = videoBox.height;
    if (vRatio > elRatio) {
      renderH = videoBox.width / vRatio;
    } else {
      renderW = videoBox.height * vRatio;
    }

    const left = videoBox.left - stageBox.left + (videoBox.width - renderW) / 2;
    const top = videoBox.top - stageBox.top + (videoBox.height - renderH) / 2;

    lastVideoDimsRef.current = { w: video.videoWidth, h: video.videoHeight };
    const nextRect = { left, top, width: renderW, height: renderH };
    videoDisplayRectRef.current = nextRect;
    setVideoDisplayRect((prev) => {
      if (
        prev &&
        Math.abs(prev.left - left) < 0.5 &&
        Math.abs(prev.top - top) < 0.5 &&
        Math.abs(prev.width - renderW) < 0.5 &&
        Math.abs(prev.height - renderH) < 0.5
      ) {
        return prev;
      }
      return nextRect;
    });
  }, []);

  const startCamera = useCallback(async () => {
    stopStream();
    setCameraState('loading');
    setCameraError('');
    setTorchOn(false);
    setTorchSupported(false);
    setIsDocLocked(false);
    setDetectedFormatLabel(null);
    lockedUiRef.current = false;
    formatLabelUiRef.current = null;
    targetQuadRef.current = null;
    displayQuadRef.current = null;
    lastGoodLockRef.current = null;
    pendingJumpRef.current = null;
    pendingFormatSwapRef.current = null;
    oneEuroRef.current.reset();

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setCameraState('error');
      setCameraError(
        'Este navegador no dispone de acceso a la cámara. Puedes importar imágenes o probar un documento de muestra.'
      );
      return;
    }

    try {
      // Request crisp 4:3 sensor stream (avoids 4K WebView stall & slow exposure while keeping fine text sharp)
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: facingMode },
          width: { ideal: 2560 },
          height: { ideal: 1920 },
        },
        audio: false,
      });
      streamRef.current = stream;

      const track = stream.getVideoTracks()[0];
      if (track && typeof track.getCapabilities === 'function') {
        const caps = track.getCapabilities() as MediaTrackCapabilities & {
          torch?: boolean;
          focusMode?: string[];
          exposureMode?: string[];
          whiteBalanceMode?: string[];
        };
        if (caps.torch) setTorchSupported(true);

        const adv: Record<string, unknown> = {};
        if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
          adv.focusMode = 'continuous';
        }
        if (Array.isArray(caps.exposureMode) && caps.exposureMode.includes('continuous')) {
          adv.exposureMode = 'continuous';
        }
        if (Array.isArray(caps.whiteBalanceMode) && caps.whiteBalanceMode.includes('continuous')) {
          adv.whiteBalanceMode = 'continuous';
        }
        if (Object.keys(adv).length > 0) {
          track
            .applyConstraints({
              advanced: [adv as MediaTrackConstraintSet],
            })
            .catch(() => {
              // Ignore unsupported driver-level camera constraints
            });
        }
      }

      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
        setCameraState('ready');
        requestAnimationFrame(() => updateVideoRect());
      }
    } catch (err: unknown) {
      setCameraState('error');
      const name = err instanceof DOMException ? err.name : '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        setCameraError(
          'Permiso de cámara denegado. Habilita la cámara o importa imágenes desde tu galería.'
        );
      } else if (name === 'NotFoundError') {
        setCameraError(
          'No se detectó ninguna cámara en este dispositivo. Importa imágenes o prueba con una muestra.'
        );
      } else {
        setCameraError(
          'No fue posible iniciar la cámara en vivo. Puedes importar fotos desde tu dispositivo.'
        );
      }
    }
  }, [facingMode, stopStream, updateVideoRect]);

  // Inside Android APK: launch native CameraX / Android Camera directly for instant zero-blur capture
  useEffect(() => {
    const bridge = getAndroidCameraBridge();
    if (!bridge || !nativeCameraActive) return;

    let cancelled = false;
    const win = window as unknown as {
      __onScanPdfNativeCameraResult?: (payload: NativeCameraResultPayload) => void;
    };

    win.__onScanPdfNativeCameraResult = async (payload: NativeCameraResultPayload) => {
      if (cancelled) return;
      if (payload.openGallery) {
        setNativeCameraActive(false);
        if (payload.mode === 'multi' || payload.mode === 'single') {
          setMode(payload.mode);
        }
        window.setTimeout(() => fileInputRef.current?.click(), 80);
        return;
      }

      if (payload.cancelled || !payload.urls || payload.urls.length === 0) {
        onCancel();
        return;
      }

      setNativeStatusText('Detectando bordes del documento...');
      try {
        const drafts: CapturedDraft[] = [];
        for (const url of payload.urls) {
          const img = await loadImage(url);
          const maxDim = 3800;
          const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || img.width, img.naturalHeight || img.height));
          const c = document.createElement('canvas');
          c.width = Math.round((img.naturalWidth || img.width) * scale);
          c.height = Math.round((img.naturalHeight || img.height) * scale);
          const ctx = c.getContext('2d')!;
          ctx.drawImage(img, 0, 0, c.width, c.height);
          const dataUrl = c.toDataURL('image/jpeg', 0.94);
          const { quad } = detectDocumentQuad(c, undefined, { fast: false });
          drafts.push({
            id: `cap_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            originalDataUrl: dataUrl,
            quad,
          });
        }
        if (!cancelled && drafts.length > 0) {
          onComplete(drafts, payload.mode === 'multi' ? 'multi' : 'single');
        } else if (!cancelled) {
          onCancel();
        }
      } catch {
        if (!cancelled) onCancel();
      }
    };

    if (!nativeLaunchedRef.current) {
      nativeLaunchedRef.current = true;
      bridge.openNativeCamera?.(initialMode);
    }

    return () => {
      cancelled = true;
      delete win.__onScanPdfNativeCameraResult;
    };
  }, [initialMode, nativeCameraActive, onCancel, onComplete]);

  useEffect(() => {
    if (nativeCameraActive) return;
    startCamera();
    return () => {
      stopStream();
      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current);
      }
    };
  }, [nativeCameraActive, startCamera, stopStream]);

  // Keep SVG overlay locked 1:1 to rendered video pixels on every layout, resize, or orientation change
  useEffect(() => {
    const onResize = () => updateVideoRect();
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => updateVideoRect());
      if (stageRef.current) ro.observe(stageRef.current);
      if (videoRef.current) ro.observe(videoRef.current);
    }

    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
      ro?.disconnect();
    };
  }, [updateVideoRect, cameraState]);

  const toggleTorch = async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    const next = !torchOn;
    try {
      await track.applyConstraints({
        advanced: [{ torch: next } as MediaTrackConstraintSet],
      });
      setTorchOn(next);
    } catch {
      setTorchSupported(false);
    }
  };

  const handleStageTap = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (cameraState !== 'ready' || !stageRef.current) return;
      const stageBox = stageRef.current.getBoundingClientRect();
      const x = e.clientX - stageBox.left;
      const y = e.clientY - stageBox.top;

      setFocusPoint({ x, y, key: Date.now() });
      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current);
      }
      focusTimerRef.current = window.setTimeout(() => {
        setFocusPoint(null);
      }, 900);

      const track = streamRef.current?.getVideoTracks()[0];
      if (!track || typeof track.getCapabilities !== 'function') return;

      const rect = videoDisplayRectRef.current;
      const normX = rect
        ? Math.max(0.05, Math.min(0.95, (x - rect.left) / Math.max(1, rect.width)))
        : Math.max(0.05, Math.min(0.95, x / Math.max(1, stageBox.width)));
      const normY = rect
        ? Math.max(0.05, Math.min(0.95, (y - rect.top) / Math.max(1, rect.height)))
        : Math.max(0.05, Math.min(0.95, y / Math.max(1, stageBox.height)));

      const caps = track.getCapabilities() as MediaTrackCapabilities & {
        focusMode?: string[];
      };
      if (Array.isArray(caps.focusMode) && caps.focusMode.includes('single-shot')) {
        track
          .applyConstraints({
            advanced: [
              {
                focusMode: 'single-shot',
                pointsOfInterest: [{ x: normX, y: normY }],
              } as MediaTrackConstraintSet,
            ],
          })
          .then(() => {
            if (caps.focusMode?.includes('continuous')) {
              window.setTimeout(() => {
                track
                  .applyConstraints({
                    advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet],
                  })
                  .catch(() => {});
              }, 650);
            }
          })
          .catch(() => {});
      }
    },
    [cameraState]
  );

  const captureFromVideo = useCallback(() => {
    const video = videoRef.current;
    if (!video || !video.videoWidth || !video.videoHeight || isCapturingRef.current) return;

    isCapturingRef.current = true;
    setIsCapturing(true);

    try {
      // Instant synchronous capture at t = 0ms (before finger release causes camera shake)
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

      // Flash fires ONLY after pixels are captured
      setFlashEffect(true);
      window.setTimeout(() => setFlashEffect(false), 160);

      const dataUrl = canvas.toDataURL('image/jpeg', 0.95);

      let finalQuad: Quad;
      if (manualMode) {
        // Manual mode: keep exact fixed vertical rectangle so user adjusts corners directly in the crop editor
        finalQuad = getCenteredFallbackQuad(canvas.width, canvas.height);
      } else {
        const recentLock = lastGoodLockRef.current;
        const recentValid = recentLock && Date.now() - recentLock.time <= 450 ? recentLock : null;

        const detected = detectDocumentQuad(canvas, undefined, {
          fast: false,
          previousQuad: recentValid?.quad ?? null,
          lockedFormatId: recentValid?.formatId ?? null,
          referenceFingerprint: recentValid?.fingerprint ?? null,
        });

        finalQuad =
          detected.confidence >= 0.44 || !recentValid ? detected.quad : recentValid.quad;
      }

      const draft: CapturedDraft = {
        id: `cap_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        originalDataUrl: dataUrl,
        quad: finalQuad,
      };

      if (mode === 'single') {
        stopStream();
        onComplete([draft], 'single');
      } else {
        setCaptures((prev) => [...prev, draft]);
      }
    } finally {
      isCapturingRef.current = false;
      setIsCapturing(false);
    }
  }, [manualMode, mode, onComplete, stopStream]);

  /**
   * Decoupled 60 FPS direct-DOM SVG animation + budget-aware hybrid edge-lock tracker:
   * - In Manual mode: pauses live detection completely and keeps the fixed vertical DIN A4 rectangle
   * - In Auto-detect mode: locks onto verified documents with text, preserves the detected format
   *   for the same document, and only changes format when live content comparison confirms a different document
   */
  useEffect(() => {
    if (cameraState !== 'ready') return;

    const writeOverlayDom = (quad: Quad | null, locked: boolean) => {
      const group = overlayGroupRef.current;
      const rect = videoDisplayRectRef.current;
      if (!group || !rect) return;

      if (!quad || !locked) {
        group.style.opacity = '0';
        return;
      }

      const w = rect.width;
      const h = rect.height;
      const pts = quad.map((p) => `${(p.x * w).toFixed(1)},${(p.y * h).toFixed(1)}`).join(' ');
      if (maskPolyRef.current) maskPolyRef.current.setAttribute('points', pts);
      if (borderPolyRef.current) borderPolyRef.current.setAttribute('points', pts);

      for (let i = 0; i < 4; i++) {
        const pathEl = cornerPathRefs.current[i];
        if (pathEl) pathEl.setAttribute('d', buildCornerBracketPath(quad, i, w, h, 22));
        const dotEl = cornerDotRefs.current[i];
        if (dotEl) {
          dotEl.setAttribute('cx', (quad[i].x * w).toFixed(1));
          dotEl.setAttribute('cy', (quad[i].y * h).toFixed(1));
        }
      }

      group.style.opacity = '1';
    };

    if (manualMode) {
      pendingJumpRef.current = null;
      pendingFormatSwapRef.current = null;
      lastGoodLockRef.current = null;
      targetQuadRef.current = null;
      displayQuadRef.current = null;
      oneEuroRef.current.reset();
      if (lockedUiRef.current) {
        lockedUiRef.current = false;
        setIsDocLocked(false);
      }
      if (formatLabelUiRef.current !== null) {
        formatLabelUiRef.current = null;
        setDetectedFormatLabel(null);
      }
      writeOverlayDom(null, false);
      return;
    }

    if (!scratchCanvasRef.current) {
      scratchCanvasRef.current = document.createElement('canvas');
    }

    let rafId = 0;
    let lastRenderPerf = performance.now();
    let lastDetectPerf = 0;
    let lastDetectDurationMs = 8;
    let detectTickCount = 0;

    const tick = (nowPerf: number) => {
      rafId = window.requestAnimationFrame(tick);

      const video = videoRef.current;
      if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;

      // Keep overlay rect synced if Android video stream dynamically changed resolution/orientation
      if (
        video.videoWidth !== lastVideoDimsRef.current.w ||
        video.videoHeight !== lastVideoDimsRef.current.h
      ) {
        updateVideoRect();
      }

      const dtSec = (nowPerf - lastRenderPerf) / 1000;
      lastRenderPerf = nowPerf;

      // Adaptive detection interval: fast ~25-30 Hz tracking when cheap, never freezes slower Android CPUs
      const targetDetectIntervalMs = Math.min(110, Math.max(30, lastDetectDurationMs * 1.45));
      if (nowPerf - lastDetectPerf >= targetDetectIntervalMs) {
        lastDetectPerf = nowPerf;
        detectTickCount++;

        const now = Date.now();
        const prevLock = lastGoodLockRef.current;
        const hasFreshLock = Boolean(prevLock && now - prevLock.time < 320);
        // 2 out of 3 frames track fast; every 3rd frame scans globally to catch swapped documents quickly
        const trackOnly = hasFreshLock && detectTickCount % 3 !== 0;

        const t0 = performance.now();
        const {
          quad,
          confidence: rawConf,
          format,
          formatId,
          formatLabel,
          hasText,
          documentDetected,
          clearNonPortraitContrast,
          fingerprint,
          sameDocumentSimilarity = 1,
        } = detectDocumentQuad(video, scratchCanvasRef.current!, {
          fast: true,
          previousQuad: hasFreshLock ? prevLock!.quad : null,
          trackOnly,
          lockedFormatId: prevLock?.formatId ?? null,
          referenceFingerprint: prevLock?.fingerprint ?? null,
        });
        lastDetectDurationMs = performance.now() - t0;

        // Require verified text/letters + recognized document template before moving off the fixed vertical rectangle
        const isPortraitDoc = format === 'portrait';
        const lockThreshold = isPortraitDoc
          ? lockedUiRef.current
            ? 0.48
            : 0.56
          : lockedUiRef.current
          ? 0.62
          : 0.72;
        const isRect =
          quadArea(quad) >= 0.055 &&
          isRectangularDocumentQuad(quad, video.videoWidth, video.videoHeight, true, 16);
        const allowShape = isPortraitDoc || clearNonPortraitContrast;
        const isConfident =
          Boolean(documentDetected && hasText && formatId) &&
          allowShape &&
          rawConf >= lockThreshold &&
          isRect;

        if (isConfident && formatId) {
          const curTarget = targetQuadRef.current;
          const jumpDelta = curTarget ? quadMaxDelta(curTarget, quad) : 0;
          const nextLabel = formatLabel ?? 'Documento';

          if (!lockedUiRef.current || !curTarget || !prevLock || !prevLock.formatId) {
            // Acquire initial lock: require 2 consistent consecutive frames before leaving the fixed vertical guide
            pendingFormatSwapRef.current = null;
            const pending = pendingJumpRef.current;
            if (
              pending &&
              now - pending.time < 260 &&
              pending.formatId === formatId &&
              quadMaxDelta(pending.quad, quad) < 0.09
            ) {
              pendingJumpRef.current = null;
              lastGoodLockRef.current = {
                quad,
                conf: rawConf,
                time: now,
                formatId,
                formatLabel: nextLabel,
                fingerprint: fingerprint ?? null,
              };
              targetQuadRef.current = quad;
              oneEuroRef.current.reset(quad);
              displayQuadRef.current = quad;
            } else {
              pendingJumpRef.current = {
                quad,
                conf: rawConf,
                time: now,
                formatId,
                formatLabel: nextLabel,
                fingerprint: fingerprint ?? null,
              };
            }
          } else if (formatId !== prevLock.formatId) {
            // Different format proposed while already locked:
            // ONLY allow changing format if live interior comparison confirms it is a DIFFERENT document!
            const isDifferentDocument = sameDocumentSimilarity < 0.42;
            if (isDifferentDocument) {
              const swap = pendingFormatSwapRef.current;
              if (
                swap &&
                now - swap.time < 340 &&
                swap.formatId === formatId &&
                quadMaxDelta(swap.quad, quad) < 0.11
              ) {
                const nextCount = swap.count + 1;
                if (nextCount >= 3) {
                  // Confirmed different document across 3 consecutive frames -> switch format cleanly
                  pendingFormatSwapRef.current = null;
                  pendingJumpRef.current = null;
                  lastGoodLockRef.current = {
                    quad,
                    conf: rawConf,
                    time: now,
                    formatId,
                    formatLabel: nextLabel,
                    fingerprint: fingerprint ?? null,
                  };
                  targetQuadRef.current = quad;
                  oneEuroRef.current.reset(quad);
                  displayQuadRef.current = quad;
                } else {
                  pendingFormatSwapRef.current = {
                    quad,
                    conf: rawConf,
                    time: now,
                    formatId,
                    formatLabel: nextLabel,
                    fingerprint: fingerprint ?? null,
                    count: nextCount,
                  };
                }
              } else {
                pendingFormatSwapRef.current = {
                  quad,
                  conf: rawConf,
                  time: now,
                  formatId,
                  formatLabel: nextLabel,
                  fingerprint: fingerprint ?? null,
                  count: 1,
                };
              }
            } else {
              // Still the SAME document (e.g. slight tilt/movement) -> refuse format change & keep locked format
              pendingFormatSwapRef.current = null;
              lastGoodLockRef.current = {
                ...prevLock,
                time: now,
              };
            }
          } else if (jumpDelta > 0.16 && rawConf < 0.78) {
            // Same format but large jump: require 2-frame agreement
            pendingFormatSwapRef.current = null;
            const pending = pendingJumpRef.current;
            if (pending && now - pending.time < 220 && quadMaxDelta(pending.quad, quad) < 0.08) {
              pendingJumpRef.current = null;
              const nextFp =
                fingerprint && prevLock.fingerprint && sameDocumentSimilarity >= 0.55
                  ? blendDocumentFingerprints(prevLock.fingerprint, fingerprint, 0.12)
                  : fingerprint ?? prevLock.fingerprint;
              lastGoodLockRef.current = {
                quad,
                conf: rawConf,
                time: now,
                formatId: prevLock.formatId,
                formatLabel: prevLock.formatLabel ?? nextLabel,
                fingerprint: nextFp,
              };
              targetQuadRef.current = quad;
              oneEuroRef.current.reset(quad);
              displayQuadRef.current = quad;
            } else {
              pendingJumpRef.current = {
                quad,
                conf: rawConf,
                time: now,
                formatId: prevLock.formatId,
                formatLabel: prevLock.formatLabel ?? nextLabel,
                fingerprint: fingerprint ?? null,
              };
            }
          } else {
            // Same locked format: smooth continuous tracking + gentle fingerprint adaptation
            pendingJumpRef.current = null;
            pendingFormatSwapRef.current = null;
            const nextFp =
              fingerprint && prevLock.fingerprint
                ? sameDocumentSimilarity >= 0.58
                  ? blendDocumentFingerprints(prevLock.fingerprint, fingerprint, 0.12)
                  : sameDocumentSimilarity < 0.36
                    ? fingerprint
                    : prevLock.fingerprint
                : fingerprint ?? prevLock.fingerprint;

            lastGoodLockRef.current = {
              quad,
              conf: rawConf,
              time: now,
              formatId: prevLock.formatId,
              formatLabel: prevLock.formatLabel ?? nextLabel,
              fingerprint: nextFp,
            };
            targetQuadRef.current = quad;

            if (jumpDelta > 0.24) {
              oneEuroRef.current.reset(quad);
              displayQuadRef.current = quad;
            }
          }
        } else if (!lastGoodLockRef.current || now - lastGoodLockRef.current.time > 360) {
          // No text or document detected: stay fixed on vertical rectangle without moving edges
          pendingJumpRef.current = null;
          pendingFormatSwapRef.current = null;
          lastGoodLockRef.current = null;
          targetQuadRef.current = null;
          displayQuadRef.current = null;
          oneEuroRef.current.reset();
        }

        const nowLocked = Boolean(lastGoodLockRef.current && targetQuadRef.current);
        if (nowLocked !== lockedUiRef.current) {
          lockedUiRef.current = nowLocked;
          setIsDocLocked(nowLocked);
        }
        const activeLabel = nowLocked ? lastGoodLockRef.current?.formatLabel ?? 'Documento' : null;
        if (activeLabel !== formatLabelUiRef.current) {
          formatLabelUiRef.current = activeLabel;
          setDetectedFormatLabel(activeLabel);
        }
      }

      // 60 FPS continuous One-Euro visual filtering directly to SVG DOM (zero React re-renders!)
      if (targetQuadRef.current && lockedUiRef.current) {
        const filtered = oneEuroRef.current.filter(targetQuadRef.current, dtSec);
        displayQuadRef.current = filtered;
        writeOverlayDom(filtered, true);
      } else {
        writeOverlayDom(null, false);
      }
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [cameraState, manualMode, updateVideoRect]);

  const handleFilesSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    setIsImporting(true);
    try {
      const list: CapturedDraft[] = [];
      const selectedFiles = mode === 'single' ? [files[0]] : Array.from(files);

      for (const file of selectedFiles) {
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(file);
        });
        const img = await loadImage(dataUrl);
        // Preserve full 12 MP sensor fidelity (up to 4200px long side)
        const maxDim = 4200;
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = Math.round(img.width * scale);
        c.height = Math.round(img.height * scale);
        c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
        const normalizedUrl = c.toDataURL('image/jpeg', 0.92);
        const { quad } = detectDocumentQuad(c);
        list.push({
          id: `imp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          originalDataUrl: normalizedUrl,
          quad,
        });
      }

      if (mode === 'single' && list.length > 0) {
        stopStream();
        onComplete([list[0]], 'single');
      } else if (list.length > 0) {
        setCaptures((prev) => [...prev, ...list]);
      }
    } finally {
      setIsImporting(false);
      e.target.value = '';
    }
  };

  const handleUseSample = async () => {
    setIsImporting(true);
    try {
      if (mode === 'single') {
        const variant = (sampleCounterRef.current++ % 3) as 0 | 1 | 2;
        const dataUrl = createSampleCaptureDataUrl(variant);
        const img = await loadImage(dataUrl);
        const { quad } = detectDocumentQuad(img);
        stopStream();
        onComplete(
          [
            {
              id: `sample_${Date.now()}`,
              originalDataUrl: dataUrl,
              quad,
            },
          ],
          'single'
        );
      } else {
        const variants: Array<0 | 1 | 2> = [0, 1, 2];
        const drafts: CapturedDraft[] = [];
        for (const v of variants) {
          const dataUrl = createSampleCaptureDataUrl(v);
          const img = await loadImage(dataUrl);
          const { quad } = detectDocumentQuad(img);
          drafts.push({
            id: `sample_${Date.now()}_${v}`,
            originalDataUrl: dataUrl,
            quad,
          });
        }
        setCaptures((prev) => [...prev, ...drafts]);
      }
    } finally {
      setIsImporting(false);
    }
  };

  const handleFinishMulti = () => {
    if (captures.length === 0) return;
    stopStream();
    onComplete(captures, 'multi');
  };

  if (nativeCameraActive) {
    return (
      <div className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-4 bg-[#0A0E12] text-white select-none px-6 text-center">
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple={mode === 'multi'}
          onChange={handleFilesSelected}
          className="hidden"
        />
        <div className="w-12 h-12 rounded-2xl bg-[#0F9D7E]/15 text-[#10B981] flex items-center justify-center">
          <Camera className="w-6 h-6" />
        </div>
        <p className="text-sm font-medium text-slate-200">{nativeStatusText}</p>
        <button
          type="button"
          onClick={onCancel}
          className="mt-2 min-h-[42px] px-4 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-semibold text-slate-300 transition-colors"
        >
          Cancelar
        </button>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-[#0A0E12] text-white select-none">
      {/* Hidden file input for gallery/file import */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple={mode === 'multi'}
        onChange={handleFilesSelected}
        className="hidden"
      />

      {/* Top Camera Control Bar */}
      <header className="flex items-center justify-between px-4 py-3 pt-safe bg-gradient-to-b from-black/80 to-transparent z-20">
        <button
          type="button"
          onClick={() => {
            stopStream();
            onCancel();
          }}
          aria-label="Cerrar cámara"
          className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-full bg-white/10 hover:bg-white/20 transition-colors"
        >
          <X className="w-5 h-5" />
        </button>

        <div className="flex items-center gap-1.5">
          {torchSupported && (
            <button
              type="button"
              onClick={toggleTorch}
              aria-label="Flash"
              className={`min-h-[44px] px-3 flex items-center gap-1.5 rounded-full text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                torchOn
                  ? 'bg-[#0F9D7E] text-white'
                  : 'bg-white/10 text-white/90 hover:bg-white/20'
              }`}
            >
              {torchOn ? <Zap className="w-4 h-4" /> : <ZapOff className="w-4 h-4" />}
              <span className="hidden sm:inline">Flash</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setShowGrid((v) => !v)}
            aria-label="Cuadrícula"
            className={`min-h-[44px] px-3 flex items-center gap-1.5 rounded-full text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              showGrid
                ? 'bg-white/25 text-white'
                : 'bg-white/10 text-white/75 hover:bg-white/20'
            }`}
          >
            <Grid3X3 className="w-4 h-4" />
            <span className="hidden sm:inline">Cuadrícula</span>
          </button>

          <button
            type="button"
            onClick={() => setManualMode((v) => !v)}
            aria-label="Modo manual sin autodetección"
            aria-pressed={manualMode}
            className={`min-h-[44px] px-3 flex items-center gap-1.5 rounded-full text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              manualMode
                ? 'bg-[#0F9D7E] text-white'
                : 'bg-white/10 text-white/75 hover:bg-white/20'
            }`}
          >
            <Crop className="w-4 h-4" />
            <span>Manual</span>
          </button>

          {cameraState === 'ready' && (
            <button
              type="button"
              onClick={() => setFacingMode((f) => (f === 'environment' ? 'user' : 'environment'))}
              aria-label="Cambiar cámara"
              className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-full bg-white/10 hover:bg-white/20 transition-colors"
            >
              <SwitchCamera className="w-5 h-5" />
            </button>
          )}
        </div>
      </header>

      {/* Main Viewfinder Stage (tap anywhere to refocus) */}
      <div
        ref={stageRef}
        onClick={handleStageTap}
        className="relative flex-1 overflow-hidden flex items-center justify-center bg-[#06090C]"
      >
        {/* Live Video Feed */}
        <video
          ref={videoRef}
          playsInline
          muted
          autoPlay
          onLoadedMetadata={updateVideoRect}
          onLoadedData={updateVideoRect}
          onPlaying={updateVideoRect}
          onResize={updateVideoRect}
          className={`w-full h-full object-contain ${
            cameraState === 'ready' ? 'opacity-100' : 'opacity-0 pointer-events-none'
          }`}
        />

        {/* Tap-to-focus visual reticle */}
        {focusPoint && (
          <div
            key={focusPoint.key}
            className="absolute pointer-events-none z-20 -translate-x-1/2 -translate-y-1/2 w-16 h-16 rounded-lg border-2 border-[#34D399] shadow-[0_0_12px_rgba(52,211,153,0.45)] animate-pulse"
            style={{ left: focusPoint.x, top: focusPoint.y }}
          />
        )}

        {/* Shutter Flash Overlay */}
        {flashEffect && (
          <div className="absolute inset-0 bg-white/70 pointer-events-none z-30 transition-opacity" />
        )}

        {/* 60 FPS Direct-DOM Live Document Edge-Lock Overlay (1:1 CSS pixel space) */}
        {cameraState === 'ready' && videoDisplayRect && (
          <svg
            className="absolute pointer-events-none z-10"
            style={{
              left: videoDisplayRect.left,
              top: videoDisplayRect.top,
              width: videoDisplayRect.width,
              height: videoDisplayRect.height,
            }}
            viewBox={`0 0 ${videoDisplayRect.width} ${videoDisplayRect.height}`}
          >
            {showGrid && (
              <g stroke="rgba(255,255,255,0.18)" strokeWidth="1">
                <line
                  x1={videoDisplayRect.width / 3}
                  y1={0}
                  x2={videoDisplayRect.width / 3}
                  y2={videoDisplayRect.height}
                />
                <line
                  x1={(videoDisplayRect.width * 2) / 3}
                  y1={0}
                  x2={(videoDisplayRect.width * 2) / 3}
                  y2={videoDisplayRect.height}
                />
                <line
                  x1={0}
                  y1={videoDisplayRect.height / 3}
                  x2={videoDisplayRect.width}
                  y2={videoDisplayRect.height / 3}
                />
                <line
                  x1={0}
                  y1={(videoDisplayRect.height * 2) / 3}
                  x2={videoDisplayRect.width}
                  y2={(videoDisplayRect.height * 2) / 3}
                />
              </g>
            )}

            {/* Default Vertical DIN A4 Framing Guide (shown on camera open & when searching) */}
            {(() => {
              const g = computePortraitA4GuideBox(videoDisplayRect.width, videoDisplayRect.height);
              const arm = Math.min(26, g.width * 0.12);
              const x0 = g.x;
              const y0 = g.y;
              const x1 = g.x + g.width;
              const y1 = g.y + g.height;
              return (
                <g
                  style={{
                    opacity: isDocLocked ? 0 : 1,
                    transition: 'opacity 160ms ease-out',
                  }}
                >
                  <defs>
                    <mask id="a4-default-guide-cutout">
                      <rect
                        x="0"
                        y="0"
                        width={videoDisplayRect.width}
                        height={videoDisplayRect.height}
                        fill="white"
                      />
                      <rect x={x0} y={y0} width={g.width} height={g.height} rx="6" fill="black" />
                    </mask>
                  </defs>
                  <rect
                    x="0"
                    y="0"
                    width={videoDisplayRect.width}
                    height={videoDisplayRect.height}
                    fill="rgba(0, 0, 0, 0.30)"
                    mask="url(#a4-default-guide-cutout)"
                  />
                  <rect
                    x={x0}
                    y={y0}
                    width={g.width}
                    height={g.height}
                    rx="4"
                    fill="none"
                    stroke="rgba(255, 255, 255, 0.55)"
                    strokeWidth="1.5"
                    strokeDasharray="8 6"
                  />
                  {/* Crisp A4 vertical corner brackets */}
                  <g
                    fill="none"
                    stroke="#34D399"
                    strokeWidth="3.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d={`M ${x0} ${y0 + arm} L ${x0} ${y0} L ${x0 + arm} ${y0}`} />
                    <path d={`M ${x1 - arm} ${y0} L ${x1} ${y0} L ${x1} ${y0 + arm}`} />
                    <path d={`M ${x1} ${y1 - arm} L ${x1} ${y1} L ${x1 - arm} ${y1}`} />
                    <path d={`M ${x0 + arm} ${y1} L ${x0} ${y1} L ${x0} ${y1 - arm}`} />
                  </g>
                  <text
                    x={x1 - 10}
                    y={y0 + 18}
                    textAnchor="end"
                    fill="rgba(255,255,255,0.72)"
                    fontSize="10"
                    fontWeight="600"
                    fontFamily="ui-monospace, SFMono-Regular, monospace"
                  >
                    DIN A4
                  </text>
                </g>
              );
            })()}

            <g
              ref={overlayGroupRef}
              style={{ opacity: 0, transition: 'opacity 140ms ease-out' }}
            >
              <defs>
                <mask id="live-doc-cutout">
                  <rect
                    x="0"
                    y="0"
                    width={videoDisplayRect.width}
                    height={videoDisplayRect.height}
                    fill="white"
                  />
                  <polygon ref={maskPolyRef} points="0,0 0,0 0,0 0,0" fill="black" />
                </mask>
              </defs>
              <rect
                x="0"
                y="0"
                width={videoDisplayRect.width}
                height={videoDisplayRect.height}
                fill="rgba(0, 0, 0, 0.36)"
                mask="url(#live-doc-cutout)"
              />
              <polygon
                ref={borderPolyRef}
                points="0,0 0,0 0,0 0,0"
                fill="rgba(16, 185, 129, 0.13)"
                stroke="#10B981"
                strokeWidth="2.5"
                strokeLinejoin="round"
              />
              {[0, 1, 2, 3].map((idx) => (
                <React.Fragment key={idx}>
                  <path
                    ref={(el) => {
                      cornerPathRefs.current[idx] = el;
                    }}
                    d=""
                    fill="none"
                    stroke="#34D399"
                    strokeWidth="4.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <circle
                    ref={(el) => {
                      cornerDotRefs.current[idx] = el;
                    }}
                    cx="0"
                    cy="0"
                    r="4.5"
                    fill="#ffffff"
                    stroke="#0F9D7E"
                    strokeWidth="2"
                  />
                </React.Fragment>
              ))}
            </g>
          </svg>
        )}

        {/* Live Detection Guidance Caption */}
        {cameraState === 'ready' && (
          <div className="absolute top-3 left-1/2 -translate-x-1/2 z-20 px-4 py-1.5 rounded-lg bg-black/65 backdrop-blur-md text-xs font-medium text-white/95 whitespace-nowrap">
            {manualMode
              ? 'Modo manual · Ajusta los bordes tras la foto'
              : isDocLocked
              ? `${detectedFormatLabel ?? 'Documento'} detectado · Listo para capturar`
              : 'No se detecta documento'}
          </div>
        )}

        {/* Loading Camera State */}
        {cameraState === 'loading' && (
          <div className="flex flex-col items-center gap-3 text-slate-300 px-6 text-center">
            <Camera className="w-9 h-9 text-[#0F9D7E]" />
            <p className="text-sm font-medium">Iniciando cámara...</p>
          </div>
        )}

        {/* Camera Fallback (No Webcam or Permission Denied) */}
        {cameraState === 'error' && (
          <div className="max-w-md w-full mx-4 rounded-2xl bg-[#141A21] border border-white/10 p-6 text-center space-y-5">
            <div className="w-12 h-12 rounded-xl bg-[#0F9D7E]/15 text-[#10B981] flex items-center justify-center mx-auto">
              <Camera className="w-6 h-6" />
            </div>
            <div className="space-y-2">
              <h2 className="font-display text-lg font-semibold text-white">
                Cámara no disponible
              </h2>
              <p className="text-sm text-slate-400 leading-relaxed">{cameraError}</p>
            </div>

            <div className="flex flex-col gap-2.5">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={isImporting}
                className="w-full min-h-[46px] px-4 rounded-xl bg-[#0F9D7E] hover:bg-[#0B8268] text-white text-sm font-semibold flex items-center justify-center gap-2 transition-colors"
              >
                <ImagePlus className="w-4 h-4" />
                <span>
                  {mode === 'multi'
                    ? 'Importar varias fotos desde galería'
                    : 'Importar foto desde galería'}
                </span>
              </button>

              <button
                type="button"
                onClick={handleUseSample}
                disabled={isImporting}
                className="w-full min-h-[46px] px-4 rounded-xl bg-white/10 hover:bg-white/15 text-white text-sm font-medium flex items-center justify-center gap-2 transition-colors"
              >
                <FilePlus2 className="w-4 h-4" />
                <span>
                  {mode === 'multi'
                    ? 'Probar con 3 páginas de muestra'
                    : 'Probar con documento de muestra'}
                </span>
              </button>

              <button
                type="button"
                onClick={startCamera}
                className="w-full min-h-[44px] px-4 rounded-xl text-slate-400 hover:text-white text-xs font-medium flex items-center justify-center gap-1.5 transition-colors"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Reintentar cámara</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Bottom Ergonomic Thumb-Zone Control Deck */}
      <footer className="bg-[#0D1218] border-t border-white/10 px-4 pt-3 pb-5 pb-safe space-y-4 z-20">
        {/* Single vs Multi-Page Mode Selector */}
        <div className="flex items-center justify-center">
          <div className="inline-flex items-center p-1 rounded-xl bg-white/8 border border-white/10">
            <button
              type="button"
              onClick={() => setMode('single')}
              className={`min-h-[38px] px-4 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                mode === 'single'
                  ? 'bg-[#0F9D7E] text-white'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              1 página
            </button>
            <button
              type="button"
              onClick={() => setMode('multi')}
              className={`min-h-[38px] px-4 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                mode === 'multi'
                  ? 'bg-[#0F9D7E] text-white'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              Multi-página
            </button>
          </div>
        </div>

        {/* Main Capture Action Row */}
        <div className="max-w-lg mx-auto grid grid-cols-3 items-center gap-3">
          {/* Left: Gallery Import */}
          <div className="flex items-center justify-start">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={isImporting}
              className="min-h-[48px] px-3 rounded-xl bg-white/10 hover:bg-white/15 flex items-center gap-2 text-xs font-medium text-white transition-colors whitespace-nowrap"
            >
              <ImagePlus className="w-5 h-5 text-slate-200" />
              <span>Galería</span>
            </button>
          </div>

          {/* Center: CamScanner Shutter Button */}
          <div className="flex items-center justify-center">
            <button
              type="button"
              onClick={cameraState === 'ready' ? captureFromVideo : handleUseSample}
              disabled={isImporting || isCapturing}
              aria-label={
                cameraState === 'ready' ? 'Capturar documento' : 'Cargar documento de muestra'
              }
              className="relative w-[72px] h-[72px] rounded-full flex items-center justify-center active:scale-95 transition-transform disabled:opacity-70"
            >
              {/* Outer shutter ring */}
              <svg className="absolute inset-0 w-full h-full -rotate-90" viewBox="0 0 72 72">
                <circle
                  cx="36"
                  cy="36"
                  r="33"
                  fill="none"
                  stroke="rgba(255,255,255,0.3)"
                  strokeWidth="3.5"
                />
              </svg>
              <span className="w-[56px] h-[56px] rounded-full bg-white hover:bg-slate-100 flex items-center justify-center shadow-lg">
                <span className="w-[46px] h-[46px] rounded-full border-2 border-[#0F9D7E]/30 bg-[#0F9D7E] flex items-center justify-center">
                  <Camera className="w-5 h-5 text-white" />
                </span>
              </span>
            </button>
          </div>

          {/* Right: Multi-Page Stack / Sample Shortcut */}
          <div className="flex items-center justify-end">
            {mode === 'multi' ? (
              <button
                type="button"
                onClick={handleFinishMulti}
                disabled={captures.length === 0}
                className={`min-h-[48px] px-3.5 rounded-xl flex items-center gap-2 text-xs font-semibold transition-colors whitespace-nowrap ${
                  captures.length > 0
                    ? 'bg-[#0F9D7E] hover:bg-[#0B8268] text-white'
                    : 'bg-white/8 text-slate-500 cursor-not-allowed'
                }`}
              >
                {captures.length > 0 && (
                  <img
                    src={captures[captures.length - 1].originalDataUrl}
                    alt="Última captura"
                    className="w-7 h-9 object-cover rounded border border-white/40"
                  />
                )}
                <span className="font-mono tabular-nums">
                  {captures.length > 0 ? `Listo (${captures.length})` : '0 págs'}
                </span>
                {captures.length > 0 && <ArrowRight className="w-4 h-4" />}
              </button>
            ) : (
              <button
                type="button"
                onClick={handleUseSample}
                disabled={isImporting}
                className="min-h-[48px] px-3 rounded-xl bg-white/10 hover:bg-white/15 flex items-center gap-1.5 text-xs font-medium text-slate-200 transition-colors whitespace-nowrap"
              >
                <FilePlus2 className="w-4 h-4" />
                <span>Muestra</span>
              </button>
            )}
          </div>
        </div>
      </footer>
    </div>
  );
};
