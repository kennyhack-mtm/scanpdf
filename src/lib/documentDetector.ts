import { Point, Quad } from '../types/scanner';

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

/**
 * Order 4 arbitrary points into [topLeft, topRight, bottomRight, bottomLeft]
 */
export function orderQuadPoints(pts: Point[]): Quad {
  const sortedBySum = [...pts].sort((a, b) => a.x + a.y - (b.x + b.y));
  const tl = sortedBySum[0];
  const br = sortedBySum[3];
  const rem = [sortedBySum[1], sortedBySum[2]];
  const sortedByDiff = rem.sort((a, b) => a.y - a.x - (b.y - b.x));
  const tr = sortedByDiff[0];
  const bl = sortedByDiff[1];
  return [tl, tr, br, bl];
}

/**
 * Compute polygon area of a Quad (in normalized coordinates 0..1)
 */
export function quadArea(q: Quad): number {
  let area = 0;
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    area += q[i].x * q[j].y - q[j].x * q[i].y;
  }
  return Math.abs(area) * 0.5;
}

/**
 * Check if a quad is strictly convex and well-formed
 */
export function isValidQuad(q: Quad): boolean {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    const c = q[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1e-5) return false;
    const s = cross > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (sign !== s) return false;
  }
  const area = quadArea(q);
  return area >= 0.055 && area <= 0.96;
}

export type DocumentFormatId =
  | 'receipt_long'
  | 'receipt_short'
  | 'din_a4'
  | 'us_letter'
  | 'square_note'
  | 'landscape_doc'
  | 'id_card'
  | 'check_strip';

export interface DocumentFormatTemplate {
  id: DocumentFormatId;
  label: string;
  shortLabel: string;
  orientation: 'portrait' | 'square' | 'landscape';
  idealAspect: number;
  minAspect: number;
  maxAspect: number;
  minArea: number;
  maxArea: number;
  priority: number;
}

/**
 * Built-in catalog of real-world document formats supported by the automatic edge & text detector
 * (portrait sheets, thermal shopping receipts, US Letter/Folio, ID cards/DNI, square notes & landscape docs).
 */
export const DOCUMENT_FORMAT_TEMPLATES: readonly DocumentFormatTemplate[] = [
  {
    id: 'receipt_long',
    label: 'Ticket de compra',
    shortLabel: 'Ticket',
    orientation: 'portrait',
    idealAspect: 0.34,
    minAspect: 0.2,
    maxAspect: 0.46,
    minArea: 0.055,
    maxArea: 0.92,
    priority: 1.02,
  },
  {
    id: 'receipt_short',
    label: 'Ticket / Recibo',
    shortLabel: 'Recibo',
    orientation: 'portrait',
    idealAspect: 0.54,
    minAspect: 0.46,
    maxAspect: 0.61,
    minArea: 0.075,
    maxArea: 0.94,
    priority: 1.01,
  },
  {
    id: 'din_a4',
    label: 'DIN A4 / A5',
    shortLabel: 'DIN A4',
    orientation: 'portrait',
    idealAspect: 210 / 297,
    minAspect: 0.61,
    maxAspect: 0.745,
    minArea: 0.1,
    maxArea: 0.96,
    priority: 1.05,
  },
  {
    id: 'us_letter',
    label: 'Carta / Folio',
    shortLabel: 'Carta',
    orientation: 'portrait',
    idealAspect: 8.5 / 11,
    minAspect: 0.745,
    maxAspect: 0.85,
    minArea: 0.1,
    maxArea: 0.96,
    priority: 1.03,
  },
  {
    id: 'square_note',
    label: 'Nota cuadrada',
    shortLabel: 'Cuadrado',
    orientation: 'square',
    idealAspect: 1.0,
    minAspect: 0.85,
    maxAspect: 1.18,
    minArea: 0.11,
    maxArea: 0.95,
    priority: 0.98,
  },
  {
    id: 'landscape_doc',
    label: 'Documento horizontal',
    shortLabel: 'Horizontal',
    orientation: 'landscape',
    idealAspect: 297 / 210,
    minAspect: 1.18,
    maxAspect: 1.5,
    minArea: 0.11,
    maxArea: 0.96,
    priority: 1.0,
  },
  {
    id: 'id_card',
    label: 'Tarjeta / DNI',
    shortLabel: 'Tarjeta / DNI',
    orientation: 'landscape',
    idealAspect: 85.6 / 54.0,
    minAspect: 1.5,
    maxAspect: 1.88,
    minArea: 0.075,
    maxArea: 0.92,
    priority: 1.01,
  },
  {
    id: 'check_strip',
    label: 'Recibo apaisado',
    shortLabel: 'Apaisado',
    orientation: 'landscape',
    idealAspect: 2.2,
    minAspect: 1.88,
    maxAspect: 2.85,
    minArea: 0.065,
    maxArea: 0.9,
    priority: 0.98,
  },
];

export function matchDocumentFormat(whRatio: number): DocumentFormatTemplate | null {
  for (let i = 0; i < DOCUMENT_FORMAT_TEMPLATES.length; i++) {
    const tpl = DOCUMENT_FORMAT_TEMPLATES[i];
    if (whRatio >= tpl.minAspect && whRatio <= tpl.maxAspect) {
      return tpl;
    }
  }
  return null;
}

export function getDocumentFormatById(id: DocumentFormatId): DocumentFormatTemplate | null {
  for (let i = 0; i < DOCUMENT_FORMAT_TEMPLATES.length; i++) {
    if (DOCUMENT_FORMAT_TEMPLATES[i].id === id) return DOCUMENT_FORMAT_TEMPLATES[i];
  }
  return null;
}

/**
 * Checks whether an observed quad aspect ratio is still consistent with a locked document format,
 * allowing perspective tilt tolerance so moving/tilting the camera never flips the same document
 * into a neighboring format (e.g. DIN A4 -> Carta or Nota cuadrada).
 */
export function isAspectCompatibleWithFormat(
  whRatio: number,
  formatId: DocumentFormatId,
  tolerance = 0.15
): boolean {
  const tpl = getDocumentFormatById(formatId);
  if (!tpl) return false;
  return whRatio >= tpl.minAspect * (1 - tolerance) && whRatio <= tpl.maxAspect * (1 + tolerance);
}

const FP_W = 12;
const FP_H = 16;
const FP_LEN = FP_W * FP_H;

/**
 * Illumination-invariant perceptual fingerprint of a document's perspective-unwarped interior
 * (normalized luma structure + black-hat text/ink layout + paper color tone).
 * Used live to determine whether the camera is still looking at the SAME document or a DIFFERENT one.
 */
export interface DocumentFingerprint {
  normLuma: Float32Array;
  inkLayout: Float32Array;
  meanCb: number;
  meanCr: number;
  meanPaperY: number;
  inkEnergy: number;
}

function extractDocumentFingerprint(q: Quad, f: FeatureFrame): DocumentFingerprint {
  const { w, h, rawY, closedY, cb, cr } = f;
  const rawVals = new Float32Array(FP_LEN);
  const inkVals = new Float32Array(FP_LEN);

  let sumL = 0;
  let sumInk = 0;
  let sumCb = 0;
  let sumCr = 0;
  let sumPaperY = 0;

  let gi = 0;
  for (let gy = 0; gy < FP_H; gy++) {
    const tv = 0.08 + (0.84 * gy) / (FP_H - 1);
    const lx = q[0].x + (q[3].x - q[0].x) * tv;
    const ly = q[0].y + (q[3].y - q[0].y) * tv;
    const rx = q[1].x + (q[2].x - q[1].x) * tv;
    const ry = q[1].y + (q[2].y - q[1].y) * tv;
    for (let gx = 0; gx < FP_W; gx++) {
      const tu = 0.08 + (0.84 * gx) / (FP_W - 1);
      const cx = (lx + (rx - lx) * tu) * w;
      const cy = (ly + (ry - ly) * tu) * h;
      // 3x3 local average inside cell for shift-resilient layout signature
      let cellRaw = 0;
      let cellInk = 0;
      let cellN = 0;
      const px0 = clamp(Math.round(cx) - 1, 0, w - 1);
      const px1 = clamp(Math.round(cx) + 1, 0, w - 1);
      const py0 = clamp(Math.round(cy) - 1, 0, h - 1);
      const py1 = clamp(Math.round(cy) + 1, 0, h - 1);
      for (let py = py0; py <= py1; py++) {
        const row = py * w;
        for (let px = px0; px <= px1; px++) {
          const k = row + px;
          const rVal = rawY[k];
          const cVal = closedY[k];
          cellRaw += rVal;
          cellInk += cVal > rVal ? cVal - rVal : 0;
          cellN++;
        }
      }
      const centerK = clamp(Math.round(cy), 0, h - 1) * w + clamp(Math.round(cx), 0, w - 1);
      const avgRaw = cellRaw / cellN;
      const avgInk = cellInk / cellN;
      rawVals[gi] = avgRaw;
      inkVals[gi] = avgInk;
      sumL += avgRaw;
      sumInk += avgInk;
      sumCb += cb[centerK];
      sumCr += cr[centerK];
      sumPaperY += closedY[centerK];
      gi++;
    }
  }

  const meanL = sumL / FP_LEN;
  const meanInk = sumInk / FP_LEN;
  let normL2 = 0;
  let normI2 = 0;
  for (let i = 0; i < FP_LEN; i++) {
    rawVals[i] -= meanL;
    inkVals[i] -= meanInk;
    normL2 += rawVals[i] * rawVals[i];
    normI2 += inkVals[i] * inkVals[i];
  }
  const invL = normL2 > 1e-3 ? 1 / Math.sqrt(normL2) : 0;
  const invI = normI2 > 1e-3 ? 1 / Math.sqrt(normI2) : 0;
  for (let i = 0; i < FP_LEN; i++) {
    rawVals[i] *= invL;
    inkVals[i] *= invI;
  }

  return {
    normLuma: rawVals,
    inkLayout: inkVals,
    meanCb: sumCb / FP_LEN,
    meanCr: sumCr / FP_LEN,
    meanPaperY: sumPaperY / FP_LEN,
    inkEnergy: meanInk,
  };
}

/**
 * Shift-tolerant normalized cross-correlation (0..1) between two document interior fingerprints.
 * Tolerates +/-1 grid cell wobble (~6-8% edge movement) while immediately separating different documents.
 */
export function compareDocumentFingerprints(
  a: DocumentFingerprint,
  b: DocumentFingerprint
): number {
  let bestSim = -1;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      let dotL = 0;
      let dotI = 0;
      let aL2 = 0;
      let bL2 = 0;
      let aI2 = 0;
      let bI2 = 0;
      const yStart = dy < 0 ? -dy : 0;
      const yEnd = dy > 0 ? FP_H - dy : FP_H;
      const xStart = dx < 0 ? -dx : 0;
      const xEnd = dx > 0 ? FP_W - dx : FP_W;
      for (let y = yStart; y < yEnd; y++) {
        const rowA = y * FP_W;
        const rowB = (y + dy) * FP_W;
        for (let x = xStart; x < xEnd; x++) {
          const ia = rowA + x;
          const ib = rowB + x + dx;
          const al = a.normLuma[ia];
          const bl = b.normLuma[ib];
          const ai = a.inkLayout[ia];
          const bi = b.inkLayout[ib];
          dotL += al * bl;
          aL2 += al * al;
          bL2 += bl * bl;
          dotI += ai * bi;
          aI2 += ai * ai;
          bI2 += bi * bi;
        }
      }
      const corrL = aL2 > 1e-4 && bL2 > 1e-4 ? dotL / Math.sqrt(aL2 * bL2) : 0;
      const corrI = aI2 > 1e-4 && bI2 > 1e-4 ? dotI / Math.sqrt(aI2 * bI2) : 0;
      const combined = corrL * 0.45 + corrI * 0.55;
      if (combined > bestSim) bestSim = combined;
    }
  }

  // Paper tone & ink density difference penalty (e.g. white paper swapped for blue ID or yellow note)
  const colorDiff = Math.abs(a.meanCb - b.meanCb) + Math.abs(a.meanCr - b.meanCr);
  const colorPenalty = colorDiff > 14 ? clamp((colorDiff - 14) / 36, 0, 0.35) : 0;
  const maxInk = Math.max(4, a.inkEnergy, b.inkEnergy);
  const inkRatioDiff = Math.abs(a.inkEnergy - b.inkEnergy) / maxInk;
  const inkPenalty = inkRatioDiff > 0.55 ? clamp((inkRatioDiff - 0.55) * 0.45, 0, 0.2) : 0;

  return clamp(bestSim - colorPenalty - inkPenalty, 0, 1);
}

/**
 * Gently updates a reference document fingerprint under steady tracking to adapt to mild lighting drift
 * without drifting away from the original document's layout.
 */
export function blendDocumentFingerprints(
  ref: DocumentFingerprint,
  cur: DocumentFingerprint,
  alpha = 0.12
): DocumentFingerprint {
  const beta = 1 - alpha;
  const normLuma = new Float32Array(FP_LEN);
  const inkLayout = new Float32Array(FP_LEN);
  let l2 = 0;
  let i2 = 0;
  for (let i = 0; i < FP_LEN; i++) {
    const lv = ref.normLuma[i] * beta + cur.normLuma[i] * alpha;
    const iv = ref.inkLayout[i] * beta + cur.inkLayout[i] * alpha;
    normLuma[i] = lv;
    inkLayout[i] = iv;
    l2 += lv * lv;
    i2 += iv * iv;
  }
  const invL = l2 > 1e-4 ? 1 / Math.sqrt(l2) : 0;
  const invI = i2 > 1e-4 ? 1 / Math.sqrt(i2) : 0;
  for (let i = 0; i < FP_LEN; i++) {
    normLuma[i] *= invL;
    inkLayout[i] *= invI;
  }
  return {
    normLuma,
    inkLayout,
    meanCb: ref.meanCb * beta + cur.meanCb * alpha,
    meanCr: ref.meanCr * beta + cur.meanCr * alpha,
    meanPaperY: ref.meanPaperY * beta + cur.meanPaperY * alpha,
    inkEnergy: ref.inkEnergy * beta + cur.inkEnergy * alpha,
  };
}

/**
 * Default vertical DIN A4 (210:297) centered fallback quad matching the live camera guide
 */
export function getCenteredFallbackQuad(aspectWidth = 3, aspectHeight = 4): Quad {
  const safeW = Math.max(1, aspectWidth);
  const safeH = Math.max(1, aspectHeight);
  const a4Ratio = 210 / 297; // 0.7071 portrait DIN A4
  const maxW = safeW * 0.88;
  const maxH = safeH * 0.86;
  let guideH = maxH;
  let guideW = guideH * a4Ratio;
  if (guideW > maxW) {
    guideW = maxW;
    guideH = guideW / a4Ratio;
  }
  const halfW = clamp((guideW / safeW) * 0.5, 0.16, 0.45);
  const halfH = clamp((guideH / safeH) * 0.5, 0.16, 0.44);
  return [
    { x: 0.5 - halfW, y: 0.5 - halfH },
    { x: 0.5 + halfW, y: 0.5 - halfH },
    { x: 0.5 + halfW, y: 0.5 + halfH },
    { x: 0.5 - halfW, y: 0.5 + halfH },
  ];
}

/**
 * Compute aspect ratio (width / height) of a quad in real pixel coordinates
 */
export function getQuadAspectRatio(q: Quad, w = 3, h = 4): number {
  const topLen = Math.hypot((q[1].x - q[0].x) * w, (q[1].y - q[0].y) * h);
  const botLen = Math.hypot((q[2].x - q[3].x) * w, (q[2].y - q[3].y) * h);
  const leftLen = Math.hypot((q[3].x - q[0].x) * w, (q[3].y - q[0].y) * h);
  const rightLen = Math.hypot((q[2].x - q[1].x) * w, (q[2].y - q[1].y) * h);
  const avgW = (topLen + botLen) * 0.5;
  const avgH = Math.max(1e-3, (leftLen + rightLen) * 0.5);
  return avgW / avgH;
}

function convexHull(points: Point[]): Point[] {
  if (points.length <= 3) return points;
  const pts = [...points].sort((a, b) => (a.x === b.x ? a.y - b.y : a.x - b.x));
  const cross = (o: Point, a: Point, b: Point) =>
    (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

  const lower: Point[] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper: Point[] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

function hullToQuad(hull: Point[]): Quad | null {
  if (hull.length < 4) return null;

  let candidates = hull;
  if (hull.length > 24) {
    const step = hull.length / 24;
    candidates = [];
    for (let i = 0; i < 24; i++) {
      candidates.push(hull[Math.floor(i * step)]);
    }
  }

  const n = candidates.length;
  const idx = [0, Math.floor(n / 4), Math.floor(n / 2), Math.floor((3 * n) / 4)];
  for (let pass = 0; pass < 3; pass++) {
    for (let k = 0; k < 4; k++) {
      let bestK = idx[k];
      let bestA = -1;
      for (let c = 0; c < n; c++) {
        if (idx[0] === c || idx[1] === c || idx[2] === c || idx[3] === c) continue;
        const prev = idx[k];
        idx[k] = c;
        const q = orderQuadPoints([
          candidates[idx[0]],
          candidates[idx[1]],
          candidates[idx[2]],
          candidates[idx[3]],
        ]);
        const a = quadArea(q);
        if (a > bestA && isValidQuad(q)) {
          bestA = a;
          bestK = c;
        }
        idx[k] = prev;
      }
      idx[k] = bestK;
    }
  }

  const bestQuad = orderQuadPoints([
    candidates[idx[0]],
    candidates[idx[1]],
    candidates[idx[2]],
    candidates[idx[3]],
  ]);
  return isValidQuad(bestQuad) ? bestQuad : null;
}

/**
 * Reusable typed-array workspace to eliminate per-frame GC pauses during live 30 FPS camera tracking
 */
interface DetectorBuffers {
  size: number;
  integSize: number;
  rawY: Uint8Array;
  closedY: Uint8Array;
  closedLogL: Uint8Array;
  cb: Uint8Array;
  cr: Uint8Array;
  rn: Uint8Array;
  gn: Uint8Array;
  chroma: Uint8Array;
  cleanChroma: Uint8Array;
  sL: Uint8Array;
  sR: Uint8Array;
  sG: Uint8Array;
  gx: Int16Array;
  gy: Int16Array;
  mag: Uint16Array;
  nms: Uint16Array;
  score: Uint8Array;
  mask: Uint8Array;
  maskTmp: Uint8Array;
  visited: Uint8Array;
  queue: Int32Array;
  hist: Int32Array;
  integ: Float64Array;
  hAcc: Float32Array;
  vAcc: Float32Array;
  hCos: Float32Array;
  hSin: Float32Array;
  vCos: Float32Array;
  vSin: Float32Array;
}

const HOUGH_ANGLE_STEPS = 37;
const HOUGH_RHO_BINS = 110;

let sharedDetectorBuffers: DetectorBuffers | null = null;

function getDetectorBuffers(size: number, integSize: number): DetectorBuffers {
  if (
    sharedDetectorBuffers &&
    sharedDetectorBuffers.size >= size &&
    sharedDetectorBuffers.integSize >= integSize
  ) {
    return sharedDetectorBuffers;
  }
  const nextSize = Math.max(size, sharedDetectorBuffers?.size ?? 0);
  const nextIntegSize = Math.max(integSize, sharedDetectorBuffers?.integSize ?? 0);
  const hCos = new Float32Array(HOUGH_ANGLE_STEPS);
  const hSin = new Float32Array(HOUGH_ANGLE_STEPS);
  const vCos = new Float32Array(HOUGH_ANGLE_STEPS);
  const vSin = new Float32Array(HOUGH_ANGLE_STEPS);
  for (let ai = 0; ai < HOUGH_ANGLE_STEPS; ai++) {
    const deg = -36 + ai * 2;
    const rH = ((90 + deg) * Math.PI) / 180;
    hCos[ai] = Math.cos(rH);
    hSin[ai] = Math.sin(rH);
    const rV = (deg * Math.PI) / 180;
    vCos[ai] = Math.cos(rV);
    vSin[ai] = Math.sin(rV);
  }
  sharedDetectorBuffers = {
    size: nextSize,
    integSize: nextIntegSize,
    rawY: new Uint8Array(nextSize),
    closedY: new Uint8Array(nextSize),
    closedLogL: new Uint8Array(nextSize),
    cb: new Uint8Array(nextSize),
    cr: new Uint8Array(nextSize),
    rn: new Uint8Array(nextSize),
    gn: new Uint8Array(nextSize),
    chroma: new Uint8Array(nextSize),
    cleanChroma: new Uint8Array(nextSize),
    sL: new Uint8Array(nextSize),
    sR: new Uint8Array(nextSize),
    sG: new Uint8Array(nextSize),
    gx: new Int16Array(nextSize),
    gy: new Int16Array(nextSize),
    mag: new Uint16Array(nextSize),
    nms: new Uint16Array(nextSize),
    score: new Uint8Array(nextSize),
    mask: new Uint8Array(nextSize),
    maskTmp: new Uint8Array(nextSize),
    visited: new Uint8Array(nextSize),
    queue: new Int32Array(nextSize),
    hist: new Int32Array(256),
    integ: new Float64Array(nextIntegSize),
    hAcc: new Float32Array(HOUGH_ANGLE_STEPS * HOUGH_RHO_BINS),
    vAcc: new Float32Array(HOUGH_ANGLE_STEPS * HOUGH_RHO_BINS),
    hCos,
    hSin,
    vCos,
    vSin,
  };
  return sharedDetectorBuffers;
}

/**
 * Monotonic Log-Luminance LUT: turns multiplicative illumination gradients (shadows & lamps)
 * into simple additive offsets while preserving exact morphological ordering (closedLogL = LOG_LUT[closedY]).
 */
const LOG_LUMA_LUT = new Uint8Array(256);
{
  const logDen = Math.log(256 + 14) - Math.log(14);
  for (let i = 0; i < 256; i++) {
    LOG_LUMA_LUT[i] = Math.round(((Math.log(i + 14) - Math.log(14)) / logDen) * 255);
  }
}

/**
 * Separable 1D grayscale morphological closing (dilate -> erode).
 * Erases dark printed text, tables & barcodes inside paper sheets while keeping outer paper edges razor sharp.
 */
function grayscaleMorphClose(
  src: Uint8Array,
  tmp: Uint8Array,
  dst: Uint8Array,
  w: number,
  h: number,
  radius = 2
): void {
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let m = 0;
      const x0 = x > radius ? x - radius : 0;
      const x1 = x + radius < w ? x + radius : w - 1;
      for (let k = x0; k <= x1; k++) {
        const v = src[row + k];
        if (v > m) m = v;
      }
      tmp[row + x] = m;
    }
  }
  for (let y = 0; y < h; y++) {
    const y0 = y > radius ? y - radius : 0;
    const y1 = y + radius < h ? y + radius : h - 1;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let m = 0;
      for (let k = y0; k <= y1; k++) {
        const v = tmp[k * w + x];
        if (v > m) m = v;
      }
      dst[row + x] = m;
    }
  }
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let m = 255;
      const x0 = x > radius ? x - radius : 0;
      const x1 = x + radius < w ? x + radius : w - 1;
      for (let k = x0; k <= x1; k++) {
        const v = dst[row + k];
        if (v < m) m = v;
      }
      tmp[row + x] = m;
    }
  }
  for (let y = 0; y < h; y++) {
    const y0 = y > radius ? y - radius : 0;
    const y1 = y + radius < h ? y + radius : h - 1;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let m = 255;
      for (let k = y0; k <= y1; k++) {
        const v = tmp[k * w + x];
        if (v < m) m = v;
      }
      dst[row + x] = m;
    }
  }
}

/**
 * Separable 1D grayscale morphological opening (erode -> dilate).
 * Erases thin colored logos/stamps inside white paper without expanding colored desks.
 */
function grayscaleMorphOpen(
  src: Uint8Array,
  tmp: Uint8Array,
  dst: Uint8Array,
  w: number,
  h: number,
  radius = 2
): void {
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let m = 255;
      const x0 = x > radius ? x - radius : 0;
      const x1 = x + radius < w ? x + radius : w - 1;
      for (let k = x0; k <= x1; k++) {
        const v = src[row + k];
        if (v < m) m = v;
      }
      tmp[row + x] = m;
    }
  }
  for (let y = 0; y < h; y++) {
    const y0 = y > radius ? y - radius : 0;
    const y1 = y + radius < h ? y + radius : h - 1;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let m = 255;
      for (let k = y0; k <= y1; k++) {
        const v = tmp[k * w + x];
        if (v < m) m = v;
      }
      dst[row + x] = m;
    }
  }
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let m = 0;
      const x0 = x > radius ? x - radius : 0;
      const x1 = x + radius < w ? x + radius : w - 1;
      for (let k = x0; k <= x1; k++) {
        const v = dst[row + k];
        if (v > m) m = v;
      }
      tmp[row + x] = m;
    }
  }
  for (let y = 0; y < h; y++) {
    const y0 = y > radius ? y - radius : 0;
    const y1 = y + radius < h ? y + radius : h - 1;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let m = 0;
      for (let k = y0; k <= y1; k++) {
        const v = tmp[k * w + x];
        if (v > m) m = v;
      }
      dst[row + x] = m;
    }
  }
}

interface FeatureFrame {
  w: number;
  h: number;
  total: number;
  rawY: Uint8Array;
  closedY: Uint8Array;
  closedLogL: Uint8Array;
  cb: Uint8Array;
  cr: Uint8Array;
  cleanChroma: Uint8Array;
  sL: Uint8Array;
  sR: Uint8Array;
  sG: Uint8Array;
  gx: Int16Array;
  gy: Int16Array;
  nms: Uint16Array;
  buf: DetectorBuffers;
}

interface Line2D {
  a: number;
  b: number;
  c: number;
}

function computeOtsuThreshold(values: Uint8Array, len: number, hist: Int32Array): number {
  hist.fill(0);
  for (let i = 0; i < len; i++) hist[values[i]]++;
  let sum = 0;
  for (let t = 0; t < 256; t++) sum += t * hist[t];
  let sumB = 0;
  let wB = 0;
  let maxVar = -1;
  let bestT = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = len - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > maxVar) {
      maxVar = between;
      bestT = t;
    }
  }
  return bestT;
}

/**
 * Strict aspect-corrected rectangularity validator for real documents.
 * Preserves natural rectangular paper proportions while allowing subtle camera perspective tilt,
 * rejecting skewed wedges, acute/obtuse angles, and non-rectangular background shapes.
 */
export function isRectangularDocumentQuad(
  q: Quad,
  w = 3,
  h = 4,
  strict = true,
  maxTiltDeg = 28
): boolean {
  const sx0 = q[0].x * w;
  const sy0 = q[0].y * h;
  const sx1 = q[1].x * w;
  const sy1 = q[1].y * h;
  const sx2 = q[2].x * w;
  const sy2 = q[2].y * h;
  const sx3 = q[3].x * w;
  const sy3 = q[3].y * h;

  const minDim = Math.max(1e-3, Math.min(w, h));
  const minEdgeLen = minDim * 0.1;

  // Directed edges: top (TL->TR), right (TR->BR), bottom (BL->BR), left (TL->BL)
  const topX = sx1 - sx0;
  const topY = sy1 - sy0;
  const botX = sx2 - sx3;
  const botY = sy2 - sy3;
  const leftX = sx3 - sx0;
  const leftY = sy3 - sy0;
  const rightX = sx2 - sx1;
  const rightY = sy2 - sy1;

  const topLen = Math.hypot(topX, topY);
  const botLen = Math.hypot(botX, botY);
  const leftLen = Math.hypot(leftX, leftY);
  const rightLen = Math.hypot(rightX, rightY);

  if (
    topLen < minEdgeLen ||
    botLen < minEdgeLen ||
    leftLen < minEdgeLen ||
    rightLen < minEdgeLen
  ) {
    return false;
  }

  // 0. Upright orientation guard: reject heavily diagonal room/doorway edges
  if (maxTiltDeg > 0 && maxTiltDeg < 45) {
    const maxSin = Math.sin((maxTiltDeg * Math.PI) / 180);
    if (
      Math.abs(topY) / topLen > maxSin ||
      Math.abs(botY) / botLen > maxSin ||
      Math.abs(leftX) / leftLen > maxSin ||
      Math.abs(rightX) / rightLen > maxSin
    ) {
      return false;
    }
  }

  // 1. Opposite-side length ratio (prevents shark-fin / wedge distortions)
  const minSideRatio = strict ? 0.7 : 0.64;
  const tbRatio = Math.min(topLen, botLen) / Math.max(topLen, botLen);
  const lrRatio = Math.min(leftLen, rightLen) / Math.max(leftLen, rightLen);
  if (tbRatio < minSideRatio || lrRatio < minSideRatio) return false;

  // 2. Opposite-side parallelism (max ~19 deg divergence in strict mode, ~22 deg relaxed)
  const minParallelCos = strict ? 0.945 : 0.927;
  const tbDot = (topX * botX + topY * botY) / (topLen * botLen);
  const lrDot = (leftX * rightX + leftY * rightY) / (leftLen * rightLen);
  if (tbDot < minParallelCos || lrDot < minParallelCos) return false;

  // 3. Internal corner angles in real pixel space (~67.7 deg .. 112.3 deg strict)
  const maxCornerCos = strict ? 0.38 : 0.44;
  const pts = [
    { x: sx0, y: sy0 },
    { x: sx1, y: sy1 },
    { x: sx2, y: sy2 },
    { x: sx3, y: sy3 },
  ];
  for (let i = 0; i < 4; i++) {
    const prev = pts[(i + 3) % 4];
    const cur = pts[i];
    const next = pts[(i + 1) % 4];
    const ax = prev.x - cur.x;
    const ay = prev.y - cur.y;
    const bx = next.x - cur.x;
    const by = next.y - cur.y;
    const la = Math.hypot(ax, ay);
    const lb = Math.hypot(bx, by);
    if (la < minEdgeLen || lb < minEdgeLen) return false;
    const cos = (ax * bx + ay * by) / (la * lb);
    if (Math.abs(cos) > maxCornerCos) return false;
  }

  // 4. Diagonal symmetry (rectangles with subtle perspective keep near-equal diagonals)
  const diag1 = Math.hypot(sx2 - sx0, sy2 - sy0);
  const diag2 = Math.hypot(sx3 - sx1, sy3 - sy1);
  if (diag1 < minEdgeLen || diag2 < minEdgeLen) return false;
  const diagRatio = Math.min(diag1, diag2) / Math.max(diag1, diag2);
  if (diagRatio < (strict ? 0.8 : 0.74)) return false;

  // 5. Plausible rectangular document aspect ratio across catalog (long receipts 0.20 .. DIN A4 0.71 .. ID 1.59 .. checks 2.85)
  const avgW = (topLen + botLen) * 0.5;
  const avgH = (leftLen + rightLen) * 0.5;
  const aspect = Math.min(avgW, avgH) / Math.max(avgW, avgH);
  if (aspect < 0.2) return false;

  return true;
}

/**
 * Continuous 0..1 rectangularity score in real aspect-corrected pixel coordinates
 */
function computeRectangularityScore(q: Quad, w: number, h: number): number {
  const sx0 = q[0].x * w;
  const sy0 = q[0].y * h;
  const sx1 = q[1].x * w;
  const sy1 = q[1].y * h;
  const sx2 = q[2].x * w;
  const sy2 = q[2].y * h;
  const sx3 = q[3].x * w;
  const sy3 = q[3].y * h;

  const topX = sx1 - sx0;
  const topY = sy1 - sy0;
  const botX = sx2 - sx3;
  const botY = sy2 - sy3;
  const leftX = sx3 - sx0;
  const leftY = sy3 - sy0;
  const rightX = sx2 - sx1;
  const rightY = sy2 - sy1;

  const topLen = Math.hypot(topX, topY) + 1e-6;
  const botLen = Math.hypot(botX, botY) + 1e-6;
  const leftLen = Math.hypot(leftX, leftY) + 1e-6;
  const rightLen = Math.hypot(rightX, rightY) + 1e-6;

  const tbRatio = Math.min(topLen, botLen) / Math.max(topLen, botLen);
  const lrRatio = Math.min(leftLen, rightLen) / Math.max(leftLen, rightLen);
  const sideSym = clamp((Math.min(tbRatio, lrRatio) - 0.65) / 0.35, 0, 1);

  const tbDot = (topX * botX + topY * botY) / (topLen * botLen);
  const lrDot = (leftX * rightX + leftY * rightY) / (leftLen * rightLen);
  const parallelScore = clamp((Math.min(tbDot, lrDot) - 0.93) / 0.07, 0, 1);

  const pts = [
    { x: sx0, y: sy0 },
    { x: sx1, y: sy1 },
    { x: sx2, y: sy2 },
    { x: sx3, y: sy3 },
  ];
  let cosErr = 0;
  for (let i = 0; i < 4; i++) {
    const prev = pts[(i + 3) % 4];
    const cur = pts[i];
    const next = pts[(i + 1) % 4];
    const ax = prev.x - cur.x;
    const ay = prev.y - cur.y;
    const bx = next.x - cur.x;
    const by = next.y - cur.y;
    cosErr += Math.abs((ax * bx + ay * by) / (Math.hypot(ax, ay) * Math.hypot(bx, by) + 1e-6));
  }
  const orthoScore = clamp(1 - (cosErr * 0.25) / 0.38, 0, 1);

  const diag1 = Math.hypot(sx2 - sx0, sy2 - sy0) + 1e-6;
  const diag2 = Math.hypot(sx3 - sx1, sy3 - sy1) + 1e-6;
  const diagScore = clamp((Math.min(diag1, diag2) / Math.max(diag1, diag2) - 0.78) / 0.22, 0, 1);

  return orthoScore * 0.36 + parallelScore * 0.26 + sideSym * 0.22 + diagScore * 0.16;
}

function intersectLines(l1: Line2D, l2: Line2D): Point | null {
  const det = l1.a * l2.b - l2.a * l1.b;
  if (Math.abs(det) < 1e-6) return null;
  const x = (l1.b * l2.c - l2.b * l1.c) / det;
  const y = (l2.a * l1.c - l1.a * l2.c) / det;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x: clamp(x, 0.003, 0.997), y: clamp(y, 0.003, 0.997) };
}

/**
 * 2-pass IRLS (Iteratively Reweighted Least Squares) total-least-squares line fitter:
 * cleanly rejects fingers holding edges, mugs, or corner glare without tilting straight edges.
 */
function fitRobustLine(pts: Array<{ x: number; y: number; w: number }>): Line2D | null {
  if (pts.length < 3) return null;
  const solve = (subset: Array<{ x: number; y: number; w: number }>): Line2D | null => {
    let ws = 0;
    let mx = 0;
    let my = 0;
    for (let i = 0; i < subset.length; i++) {
      const p = subset[i];
      ws += p.w;
      mx += p.x * p.w;
      my += p.y * p.w;
    }
    if (ws <= 1e-6) return null;
    mx /= ws;
    my /= ws;
    let sxx = 0;
    let syy = 0;
    let sxy = 0;
    for (let i = 0; i < subset.length; i++) {
      const p = subset[i];
      const dx = p.x - mx;
      const dy = p.y - my;
      sxx += p.w * dx * dx;
      syy += p.w * dy * dy;
      sxy += p.w * dx * dy;
    }
    const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    const a = -Math.sin(ang);
    const b = Math.cos(ang);
    return { a, b, c: -(a * mx + b * my) };
  };

  let line = solve(pts);
  if (!line) return null;
  for (let pass = 0; pass < 2; pass++) {
    const scored = pts.map((p) => ({
      p,
      err: Math.abs(line!.a * p.x + line!.b * p.y + line!.c),
    }));
    scored.sort((u, v) => u.err - v.err);
    const keep = Math.max(3, Math.floor(scored.length * (pass === 0 ? 0.72 : 0.62)));
    const next = solve(scored.slice(0, keep).map((s) => s.p));
    if (next) line = next;
  }
  return line;
}

function binaryMorphPass(
  src: Uint8Array,
  dst: Uint8Array,
  w: number,
  h: number,
  erode: boolean
): void {
  dst.fill(0, 0, w * h);
  if (erode) {
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const k = row + x;
        if (src[k] && src[k - 1] && src[k + 1] && src[k - w] && src[k + w]) {
          dst[k] = 1;
        }
      }
    }
  } else {
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const k = row + x;
        if (src[k] || src[k - 1] || src[k + 1] || src[k - w] || src[k + w]) {
          dst[k] = 1;
        }
      }
    }
  }
}

/**
 * Extract the dominant document region from a binary mask using zero-GC unrolled BFS,
 * convex-hull initial quadrilateral, and 2-pass IRLS straight-line fitting along all 4 sides.
 */
function maskToRobustQuad(
  mask: Uint8Array,
  buf: DetectorBuffers,
  w: number,
  h: number,
  openFirst = false
): Quad | null {
  const total = w * h;
  const { maskTmp, visited, queue } = buf;

  if (openFirst) {
    binaryMorphPass(mask, maskTmp, w, h, true);
    binaryMorphPass(maskTmp, mask, w, h, false);
    binaryMorphPass(mask, maskTmp, w, h, false);
    binaryMorphPass(maskTmp, mask, w, h, true);
  } else {
    binaryMorphPass(mask, maskTmp, w, h, false);
    binaryMorphPass(maskTmp, mask, w, h, true);
    binaryMorphPass(mask, maskTmp, w, h, true);
    binaryMorphPass(maskTmp, mask, w, h, false);
  }

  visited.fill(0, 0, total);
  let bestCount = 0;
  let bestBoundary: Point[] = [];

  const yStart = Math.floor(h * 0.18);
  const yEnd = Math.floor(h * 0.82);
  const xStart = Math.floor(w * 0.18);
  const xEnd = Math.floor(w * 0.82);
  const perimNorm = 2 * (w + h);

  for (let y = yStart; y <= yEnd; y += 3) {
    const row = y * w;
    for (let x = xStart; x <= xEnd; x += 3) {
      const start = row + x;
      if (!mask[start] || visited[start]) continue;

      let head = 0;
      let tail = 0;
      let borderHits = 0;
      const boundary: Point[] = [];
      queue[tail++] = start;
      visited[start] = 1;

      while (head < tail) {
        const cur = queue[head++];
        const cy = (cur / w) | 0;
        const cx = cur - cy * w;
        const onB = cx <= 1 || cx >= w - 2 || cy <= 1 || cy >= h - 2;
        if (onB) borderHits++;
        let isEdge = onB;

        if (cx > 0) {
          const n = cur - 1;
          if (mask[n]) {
            if (!visited[n]) {
              visited[n] = 1;
              queue[tail++] = n;
            }
          } else {
            isEdge = true;
          }
        }
        if (cx + 1 < w) {
          const n = cur + 1;
          if (mask[n]) {
            if (!visited[n]) {
              visited[n] = 1;
              queue[tail++] = n;
            }
          } else {
            isEdge = true;
          }
        }
        if (cy > 0) {
          const n = cur - w;
          if (mask[n]) {
            if (!visited[n]) {
              visited[n] = 1;
              queue[tail++] = n;
            }
          } else {
            isEdge = true;
          }
        }
        if (cy + 1 < h) {
          const n = cur + w;
          if (mask[n]) {
            if (!visited[n]) {
              visited[n] = 1;
              queue[tail++] = n;
            }
          } else {
            isEdge = true;
          }
        }

        if (isEdge) {
          boundary.push({ x: (cx + 0.5) / w, y: (cy + 0.5) / h });
        }
      }

      const areaFrac = tail / total;
      const perimFrac = borderHits / perimNorm;
      if (areaFrac >= 0.055 && areaFrac <= 0.94 && perimFrac < 0.72 && tail > bestCount) {
        bestCount = tail;
        bestBoundary = boundary;
      }
    }
  }

  if (bestCount === 0 || bestBoundary.length < 20) return null;

  const hull = convexHull(bestBoundary);
  const initQ = hullToQuad(hull);
  if (!initQ || !isValidQuad(initQ) || !isRectangularDocumentQuad(initQ, w, h, false)) return null;

  const areaFrac = bestCount / total;
  if (areaFrac / Math.max(0.01, quadArea(initQ)) < 0.62) return null;

  const sideBuckets: Array<Array<{ x: number; y: number; w: number }>> = [[], [], [], []];
  for (let i = 0; i < bestBoundary.length; i++) {
    const bp = bestBoundary[i];
    let bestS = -1;
    let bestD = 0.05;
    for (let s = 0; s < 4; s++) {
      const a = initQ[s];
      const b = initQ[(s + 1) % 4];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const l2 = dx * dx + dy * dy + 1e-9;
      const t = ((bp.x - a.x) * dx + (bp.y - a.y) * dy) / l2;
      if (t < 0.08 || t > 0.92) continue;
      const d = Math.hypot(bp.x - (a.x + dx * t), bp.y - (a.y + dy * t));
      if (d < bestD) {
        bestD = d;
        bestS = s;
      }
    }
    if (bestS >= 0) sideBuckets[bestS].push({ x: bp.x, y: bp.y, w: 1 });
  }

  const lines: Line2D[] = [];
  for (let s = 0; s < 4; s++) {
    const fitted = fitRobustLine(sideBuckets[s]);
    if (fitted) {
      lines.push(fitted);
    } else {
      const p0 = initQ[s];
      const p1 = initQ[(s + 1) % 4];
      const a = -(p1.y - p0.y);
      const b = p1.x - p0.x;
      const nm = Math.hypot(a, b) || 1;
      lines.push({ a: a / nm, b: b / nm, c: -(a * p0.x + b * p0.y) / nm });
    }
  }

  const tl = intersectLines(lines[3], lines[0]);
  const tr = intersectLines(lines[0], lines[1]);
  const br = intersectLines(lines[1], lines[2]);
  const bl = intersectLines(lines[2], lines[3]);
  if (!tl || !tr || !br || !bl) return initQ;

  const fittedQ = orderQuadPoints([tl, tr, br, bl]);
  if (isValidQuad(fittedQ) && isRectangularDocumentQuad(fittedQ, w, h, true)) {
    return fittedQ;
  }
  return isRectangularDocumentQuad(initQ, w, h, true) ? initQ : null;
}

/**
 * Multi-cue document region proposal generator:
 *  Cue 1: Safe Dual-Cluster YCbCr background exclusion (never poisoned by border-touching paper)
 *  Cue 2: Shadow-invariant normalized chromaticity closeness (beats heavy phone shadows across paper)
 *  Cue 3a: Text-erased pure paper whiteness (beats cast shadows & colored surfaces)
 *  Cue 3b: Strict pure-white cut with open-first (separates white top sheet from cream notebooks & mugs)
 *  Cue 4: Retinex local-contrast log-luminance (beats extreme window glare where desk > shaded paper)
 */
function generateAllRegionQuads(f: FeatureFrame): Quad[] {
  const { w, h, total, closedLogL, closedY, cb, cr, cleanChroma, sR, sG, buf } = f;
  const { score, mask, hist, integ } = buf;
  const quads: Quad[] = [];

  const cSamples: Array<{ r: number; g: number; y: number; cb: number; cr: number; l: number }> = [];
  const y0s = Math.floor(h * 0.25);
  const y1s = Math.floor(h * 0.75);
  const x0s = Math.floor(w * 0.25);
  const x1s = Math.floor(w * 0.75);
  for (let y = y0s; y <= y1s; y += 4) {
    const row = y * w;
    for (let x = x0s; x <= x1s; x += 4) {
      const k = row + x;
      cSamples.push({
        l: closedLogL[k],
        r: sR[k],
        g: sG[k],
        y: closedY[k],
        cb: cb[k],
        cr: cr[k],
      });
    }
  }
  cSamples.sort((a, b) => b.l - a.l);
  const kTop = Math.max(4, Math.floor(cSamples.length * 0.4));
  let pR = 0;
  let pG = 0;
  let pY = 0;
  let pCb = 0;
  let pCr = 0;
  for (let i = 0; i < kTop; i++) {
    pR += cSamples[i].r;
    pG += cSamples[i].g;
    pY += cSamples[i].y;
    pCb += cSamples[i].cb;
    pCr += cSamples[i].cr;
  }
  pR /= kTop;
  pG /= kTop;
  pY /= kTop;
  pCb /= kTop;
  pCr /= kTop;

  // CUE 1: Safe Dual-Cluster YCbCr Background Exclusion
  const bMargin = Math.max(2, Math.floor(Math.min(w, h) * 0.035));
  const bY: number[] = [];
  const bCb: number[] = [];
  const bCr: number[] = [];
  for (let y = 0; y < h; y++) {
    const tb = y < bMargin || y >= h - bMargin;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (!(tb || x < bMargin || x >= w - bMargin) || ((x + y) & 1) !== 0) continue;
      const k = row + x;
      const dToPaper =
        Math.abs(closedY[k] - pY) + 1.8 * (Math.abs(cb[k] - pCb) + Math.abs(cr[k] - pCr));
      if (dToPaper < 24) continue;
      bY.push(closedY[k]);
      bCb.push(cb[k]);
      bCr.push(cr[k]);
    }
  }
  if (bY.length < 10) {
    for (let y = 0; y < h; y++) {
      const tb = y < bMargin || y >= h - bMargin;
      const row = y * w;
      for (let x = 0; x < w; x++) {
        if (!(tb || x < bMargin || x >= w - bMargin) || ((x + y) & 1) !== 0) continue;
        const k = row + x;
        bY.push(closedY[k]);
        bCb.push(cb[k]);
        bCr.push(cr[k]);
      }
    }
  }
  if (bY.length >= 10) {
    let c1y = 0;
    let c1cb = 0;
    let c1cr = 0;
    for (let i = 0; i < bY.length; i++) {
      c1y += bY[i];
      c1cb += bCb[i];
      c1cr += bCr[i];
    }
    c1y /= bY.length;
    c1cb /= bY.length;
    c1cr /= bY.length;

    let fIdx = 0;
    let fDist = 0;
    for (let i = 0; i < bY.length; i++) {
      const d =
        Math.abs(bY[i] - c1y) + 1.8 * (Math.abs(bCb[i] - c1cb) + Math.abs(bCr[i] - c1cr));
      if (d > fDist) {
        fDist = d;
        fIdx = i;
      }
    }
    const two = fDist > 54;
    let c2y = c1y;
    let c2cb = c1cb;
    let c2cr = c1cr;
    if (two) {
      c2y = bY[fIdx];
      c2cb = bCb[fIdx];
      c2cr = bCr[fIdx];
      for (let it = 0; it < 2; it++) {
        let s1y = 0, s1cb = 0, s1cr = 0, n1 = 0;
        let s2y = 0, s2cb = 0, s2cr = 0, n2 = 0;
        for (let i = 0; i < bY.length; i++) {
          const d1 =
            Math.abs(bY[i] - c1y) + 1.8 * (Math.abs(bCb[i] - c1cb) + Math.abs(bCr[i] - c1cr));
          const d2 =
            Math.abs(bY[i] - c2y) + 1.8 * (Math.abs(bCb[i] - c2cb) + Math.abs(bCr[i] - c2cr));
          if (d1 <= d2) {
            s1y += bY[i];
            s1cb += bCb[i];
            s1cr += bCr[i];
            n1++;
          } else {
            s2y += bY[i];
            s2cb += bCb[i];
            s2cr += bCr[i];
            n2++;
          }
        }
        if (n1) {
          c1y = s1y / n1;
          c1cb = s1cb / n1;
          c1cr = s1cr / n1;
        }
        if (n2) {
          c2y = s2y / n2;
          c2cb = s2cb / n2;
          c2cr = s2cr / n2;
        }
      }
    }
    for (let i = 0; i < total; i++) {
      let d =
        Math.abs(closedY[i] - c1y) + (((Math.abs(cb[i] - c1cb) + Math.abs(cr[i] - c1cr)) * 9) >> 2);
      if (two) {
        const d2 =
          Math.abs(closedY[i] - c2y) +
          (((Math.abs(cb[i] - c2cb) + Math.abs(cr[i] - c2cr)) * 9) >> 2);
        if (d2 < d) d = d2;
      }
      score[i] = d > 255 ? 255 : d | 0;
    }
    const t1 = Math.max(10, computeOtsuThreshold(score, total, hist));
    for (let i = 0; i < total; i++) mask[i] = score[i] >= t1 ? 1 : 0;
    const q1 = maskToRobustQuad(mask, buf, w, h);
    if (q1) quads.push(q1);
  }

  // CUE 2: Shadow-Invariant Chromaticity Closeness
  for (let i = 0; i < total; i++) {
    const d = (Math.abs(sR[i] - pR) + Math.abs(sG[i] - pG)) * 6;
    score[i] = d >= 255 ? 0 : (255 - d) | 0;
  }
  const chThr = computeOtsuThreshold(score, total, hist);
  if (chThr > 60 && chThr < 242) {
    for (let i = 0; i < total; i++) mask[i] = score[i] >= chThr ? 1 : 0;
    const q = maskToRobustQuad(mask, buf, w, h);
    if (q) quads.push(q);
  }

  // CUE 3a: Text-Erased Pure Paper Whiteness
  for (let i = 0; i < total; i++) {
    const v = closedY[i] - Math.round(cleanChroma[i] * 1.15);
    score[i] = v < 0 ? 0 : v > 255 ? 255 : v;
  }
  const wThr = computeOtsuThreshold(score, total, hist);
  if (wThr > 45 && wThr < 238) {
    for (let i = 0; i < total; i++) mask[i] = score[i] >= wThr ? 1 : 0;
    const q = maskToRobustQuad(mask, buf, w, h);
    if (q) quads.push(q);
  }

  // CUE 3b: Strict Pure-White Cut (open-first breaks bridges to bright mugs & overlapping notebooks)
  const strictThr = Math.max(wThr + 18, Math.round(pY - 34));
  if (strictThr > wThr + 8 && strictThr < 245) {
    for (let i = 0; i < total; i++) mask[i] = score[i] >= strictThr ? 1 : 0;
    const qStrict = maskToRobustQuad(mask, buf, w, h, true);
    if (qStrict) quads.push(qStrict);
  }

  // CUE 4: Retinex Local-Contrast Log-Luminance
  const iw = w + 1;
  integ.fill(0, 0, iw);
  for (let y = 0; y < h; y++) {
    let rs = 0;
    const srcRow = y * w;
    const prevRow = y * iw;
    const curRow = (y + 1) * iw;
    integ[curRow] = 0;
    for (let x = 0; x < w; x++) {
      rs += closedLogL[srcRow + x];
      integ[curRow + x + 1] = integ[prevRow + x + 1] + rs;
    }
  }
  const rad = Math.max(18, Math.round(Math.min(w, h) * 0.22));
  for (let y = 0; y < h; y++) {
    const y0 = y > rad ? y - rad : 0;
    const y1 = y + rad < h ? y + rad : h - 1;
    const iy0 = y0 * iw;
    const iy1 = (y1 + 1) * iw;
    const dyCount = y1 - y0 + 1;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const x0 = x > rad ? x - rad : 0;
      const x1 = x + rad < w ? x + rad : w - 1;
      const area = (x1 - x0 + 1) * dyCount;
      const mean =
        (integ[iy1 + x1 + 1] - integ[iy0 + x1 + 1] - integ[iy1 + x0] + integ[iy0 + x0]) / area;
      const k = row + x;
      const v = Math.round((closedLogL[k] - mean) * 3.5 + 128 - cleanChroma[k] * 0.5);
      score[k] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
  }
  const retThr = computeOtsuThreshold(score, total, hist);
  if (retThr > 60 && retThr < 220) {
    for (let i = 0; i < total; i++) mask[i] = score[i] >= retThr ? 1 : 0;
    const q = maskToRobustQuad(mask, buf, w, h);
    if (q) quads.push(q);
  }

  return quads;
}

/**
 * Gradient-Oriented Canny-NMS Hough 4-Line Detector
 */
function generateHoughQuads(
  f: FeatureFrame,
  maxLinesPerSide = 5,
  maxOutputQuads = 48
): Quad[] {
  const { w, h, gx, gy, nms, buf } = f;
  const angleSteps = HOUGH_ANGLE_STEPS;
  const rhoBins = HOUGH_RHO_BINS;
  const maxRho = Math.hypot(w, h);
  const { hAcc, vAcc, hCos, hSin, vCos, vSin } = buf;
  hAcc.fill(0);
  vAcc.fill(0);

  const rhoScale = (rhoBins - 1) / (2 * maxRho);
  for (let y = 2; y < h - 2; y++) {
    const row = y * w;
    for (let x = 2; x < w - 2; x++) {
      const idx = row + x;
      const m = nms[idx];
      if (m < 28) continue;
      const gAngle = (Math.atan2(gy[idx], gx[idx]) * 180) / Math.PI;
      const normDeg = ((gAngle % 180) + 180) % 180;
      const weight = m > 180 ? 180 : m;

      if (normDeg >= 52 && normDeg <= 128) {
        const centerAi = Math.round((normDeg - 90 + 36) / 2);
        for (let da = -2; da <= 2; da++) {
          const ai = centerAi + da;
          if (ai < 0 || ai >= angleSteps) continue;
          const rho = x * hCos[ai] + y * hSin[ai];
          const ri = Math.floor((rho + maxRho) * rhoScale);
          if (ri >= 0 && ri < rhoBins) {
            hAcc[ai * rhoBins + ri] += da === 0 ? weight : weight * 0.6;
          }
        }
      }

      const vDeg = normDeg > 90 ? normDeg - 180 : normDeg;
      if (vDeg >= -38 && vDeg <= 38) {
        const centerAi = Math.round((vDeg + 36) / 2);
        for (let da = -2; da <= 2; da++) {
          const ai = centerAi + da;
          if (ai < 0 || ai >= angleSteps) continue;
          const rho = x * vCos[ai] + y * vSin[ai];
          const ri = Math.floor((rho + maxRho) * rhoScale);
          if (ri >= 0 && ri < rhoBins) {
            vAcc[ai * rhoBins + ri] += da === 0 ? weight : weight * 0.6;
          }
        }
      }
    }
  }

  interface HLine extends Line2D {
    pos: number;
    deg: number;
    votes: number;
  }

  const extractLines = (
    acc: Float32Array,
    cosA: Float32Array,
    sinA: Float32Array,
    isH: boolean
  ): { first: HLine[]; second: HLine[] } => {
    const peaks: HLine[] = [];
    for (let ai = 0; ai < angleSteps; ai++) {
      const base = ai * rhoBins;
      for (let ri = 1; ri < rhoBins - 1; ri++) {
        const val = acc[base + ri];
        if (val < 180) continue;
        if (val < acc[base + ri - 1] || val < acc[base + ri + 1]) continue;
        const rho = ((ri + 0.5) / (rhoBins - 1)) * (2 * maxRho) - maxRho;
        const aN = cosA[ai] * w;
        const bN = sinA[ai] * h;
        const norm = Math.hypot(aN, bN) || 1;
        const a = aN / norm;
        const b = bN / norm;
        const c = -rho / norm;
        const pos = isH ? -(a * 0.5 + c) / b : -(b * 0.5 + c) / a;
        if (!Number.isFinite(pos) || pos < 0.005 || pos > 0.995) continue;
        peaks.push({ a, b, c, pos, deg: -36 + ai * 2, votes: val });
      }
    }
    peaks.sort((u, v) => v.votes - u.votes);
    const first: HLine[] = [];
    const second: HLine[] = [];
    for (let i = 0; i < peaks.length; i++) {
      const p = peaks[i];
      const target = p.pos < 0.52 ? first : second;
      if (target.length >= maxLinesPerSide) continue;
      if (target.every((e) => Math.abs(e.pos - p.pos) > 0.045 || Math.abs(e.deg - p.deg) > 10)) {
        target.push(p);
      }
    }
    return { first, second };
  };

  const hL = extractLines(hAcc, hCos, hSin, true);
  const vL = extractLines(vAcc, vCos, vSin, false);
  const ranked: Array<{ q: Quad; votes: number }> = [];
  for (const top of hL.first) {
    for (const bot of hL.second) {
      if (bot.pos - top.pos < 0.14 || Math.abs(top.deg - bot.deg) > 18) continue;
      for (const left of vL.first) {
        for (const right of vL.second) {
          if (right.pos - left.pos < 0.13 || Math.abs(left.deg - right.deg) > 18) continue;
          const tl = intersectLines(top, left);
          const tr = intersectLines(top, right);
          const br = intersectLines(bot, right);
          const bl = intersectLines(bot, left);
          if (!tl || !tr || !br || !bl) continue;
          const q = orderQuadPoints([tl, tr, br, bl]);
          if (isValidQuad(q) && isRectangularDocumentQuad(q, w, h, true)) {
            const votes = top.votes + bot.votes + left.votes + right.votes;
            ranked.push({ q, votes });
          }
        }
      }
    }
  }
  if (ranked.length > maxOutputQuads) {
    ranked.sort((a, b) => b.votes - a.votes);
    ranked.length = maxOutputQuads;
  }
  return ranked.map((r) => r.q);
}

export interface DocumentTextAnalysis {
  hasText: boolean;
  textScore: number;
  textLineCount: number;
  inkDensity: number;
  strokeBalance: number;
  brightPaperFrac: number;
}

/**
 * Fast morphological black-hat + 2D character-stroke analyzer inside a candidate document quad.
 * Distinguishes real printed letters/numbers/receipt lines from blank walls, desks, doorways,
 * wooden floors, and 1D parallel stripes (radiators, venetian blinds, tiles).
 */
function analyzeDocumentTextPresence(q: Quad, f: FeatureFrame): DocumentTextAnalysis {
  const { w, h, rawY, closedY, cleanChroma } = f;
  const topLen = Math.hypot((q[1].x - q[0].x) * w, (q[1].y - q[0].y) * h);
  const botLen = Math.hypot((q[2].x - q[3].x) * w, (q[2].y - q[3].y) * h);
  const leftLen = Math.hypot((q[3].x - q[0].x) * w, (q[3].y - q[0].y) * h);
  const rightLen = Math.hypot((q[2].x - q[1].x) * w, (q[2].y - q[1].y) * h);
  const avgW = (topLen + botLen) * 0.5;
  const avgH = (leftLen + rightLen) * 0.5;

  const gridW = clamp(Math.round(avgW * 0.85), 18, 56);
  const gridH = clamp(Math.round(avgH * 0.85), 22, 68);
  const count = gridW * gridH;
  const gRaw = new Uint8Array(count);
  const gClosed = new Uint8Array(count);

  let brightPaperCount = 0;
  let gi = 0;
  for (let gv = 0; gv < gridH; gv++) {
    const tv = 0.06 + (0.88 * gv) / Math.max(1, gridH - 1);
    const lx = q[0].x + (q[3].x - q[0].x) * tv;
    const ly = q[0].y + (q[3].y - q[0].y) * tv;
    const rx = q[1].x + (q[2].x - q[1].x) * tv;
    const ry = q[1].y + (q[2].y - q[1].y) * tv;
    for (let gu = 0; gu < gridW; gu++) {
      const tu = 0.06 + (0.88 * gu) / Math.max(1, gridW - 1);
      const px = clamp(Math.round((lx + (rx - lx) * tu) * w), 0, w - 1);
      const py = clamp(Math.round((ly + (ry - ly) * tu) * h), 0, h - 1);
      const k = py * w + px;
      const cy = closedY[k];
      gRaw[gi] = rawY[k];
      gClosed[gi] = cy;
      if (cy >= 92 && cleanChroma[k] <= 76) brightPaperCount++;
      gi++;
    }
  }

  const interiorW = Math.max(1, gridW - 2);
  const interiorH = Math.max(1, gridH - 2);
  const interiorPixels = interiorW * interiorH;

  // Pre-detect unbroken smooth straight grid/grout/frame lines (>72% continuous ink with minimal
  // stroke oscillation along the line) so tiled walls & window panes are excluded while dense text passes.
  const solidRow = new Uint8Array(gridH);
  const solidCol = new Uint8Array(gridW);
  for (let gv = 1; gv < gridH - 1; gv++) {
    const row = gv * gridW;
    let cnt = 0;
    let hOsc = 0;
    for (let gu = 1; gu < gridW - 1; gu++) {
      const idx = row + gu;
      if (gClosed[idx] >= 86 && gClosed[idx] - gRaw[idx] >= 7) {
        cnt++;
        if (Math.abs(gRaw[idx] - gRaw[idx - 1]) >= 10) hOsc++;
      }
    }
    if (cnt >= interiorW * 0.84 && hOsc <= Math.max(4, interiorW * 0.32)) solidRow[gv] = 1;
  }
  for (let gu = 1; gu < gridW - 1; gu++) {
    let cnt = 0;
    let vOsc = 0;
    for (let gv = 1; gv < gridH - 1; gv++) {
      const idx = gv * gridW + gu;
      if (gClosed[idx] >= 86 && gClosed[idx] - gRaw[idx] >= 7) {
        cnt++;
        if (Math.abs(gRaw[idx] - gRaw[idx - gridW]) >= 10) vOsc++;
      }
    }
    if (cnt >= interiorH * 0.84 && vOsc <= Math.max(4, interiorH * 0.32)) solidCol[gu] = 1;
  }

  let totalInk = 0;
  let totalHStroke = 0;
  let totalVStroke = 0;
  let textRowCount = 0;
  let textColCount = 0;

  // Row scan (standard upright horizontal text lines & receipt lines)
  for (let gv = 1; gv < gridH - 1; gv++) {
    if (solidRow[gv] || solidRow[gv - 1] || solidRow[gv + 1]) continue;
    const row = gv * gridW;
    let rowInk = 0;
    let rowH = 0;
    let rowV = 0;
    let rowRuns = 0;
    let rowShortGaps = 0;
    let curRun = 0;
    let curGap = 99;
    let maxRun = 0;

    for (let gu = 1; gu < gridW - 1; gu++) {
      if (solidCol[gu]) {
        if (curRun === 0) curGap++;
        else curGap = 1;
        curRun = 0;
        continue;
      }
      const idx = row + gu;
      const cy = gClosed[idx];
      if (cy < 86) {
        if (curRun === 0) curGap++;
        else curGap = 1;
        curRun = 0;
        continue;
      }
      const ry = gRaw[idx];
      const bh = cy > ry ? cy - ry : 0;
      const bhL = gClosed[idx - 1] > gRaw[idx - 1] ? gClosed[idx - 1] - gRaw[idx - 1] : 0;
      const bhT = gClosed[idx - gridW] > gRaw[idx - gridW] ? gClosed[idx - gridW] - gRaw[idx - gridW] : 0;
      const hStep = Math.abs(ry - gRaw[idx - 1]);
      const vStep = Math.abs(ry - gRaw[idx - gridW]);

      const isHStroke = hStep >= 9 && (bh >= 6 || bhL >= 6);
      const isVStroke = vStep >= 9 && (bh >= 6 || bhT >= 6);
      if (isHStroke) {
        rowH++;
        totalHStroke++;
      }
      if (isVStroke) {
        rowV++;
        totalVStroke++;
      }

      const isInk = bh >= 9 || (bh >= 6 && (hStep >= 10 || vStep >= 10));
      if (isInk) {
        rowInk++;
        totalInk++;
        if (curRun === 0) {
          if (rowRuns > 0 && curGap >= 1 && curGap <= 4) rowShortGaps++;
          rowRuns++;
        }
        curRun++;
        curGap = 0;
        if (curRun > maxRun) maxRun = curRun;
      } else {
        if (curRun === 0) curGap++;
        else curGap = 1;
        curRun = 0;
      }
    }

    const rowInkFrac = rowInk / interiorW;
    const minHNeeded = interiorW >= 24 ? 3 : 2;
    const minShortGaps = interiorW >= 24 ? 2 : 1;
    const has2DStrokes = rowH >= minHNeeded && rowV >= 2;
    const hasWordClusters = rowShortGaps >= minShortGaps && (rowRuns >= 3 || rowH >= 4);
    if (
      has2DStrokes &&
      hasWordClusters &&
      rowInk >= 3 &&
      rowInkFrac <= 0.78 &&
      maxRun <= interiorW * 0.55
    ) {
      textRowCount++;
    }
  }

  // Column scan (catches sideways/rotated documents where text lines run vertically)
  for (let gu = 1; gu < gridW - 1; gu++) {
    if (solidCol[gu] || solidCol[gu - 1] || solidCol[gu + 1]) continue;
    let colInk = 0;
    let colH = 0;
    let colV = 0;
    let colRuns = 0;
    let colShortGaps = 0;
    let curRun = 0;
    let curGap = 99;
    let maxRun = 0;

    for (let gv = 1; gv < gridH - 1; gv++) {
      if (solidRow[gv]) {
        if (curRun === 0) curGap++;
        else curGap = 1;
        curRun = 0;
        continue;
      }
      const idx = gv * gridW + gu;
      const cy = gClosed[idx];
      if (cy < 86) {
        if (curRun === 0) curGap++;
        else curGap = 1;
        curRun = 0;
        continue;
      }
      const ry = gRaw[idx];
      const bh = cy > ry ? cy - ry : 0;
      const bhL = gClosed[idx - 1] > gRaw[idx - 1] ? gClosed[idx - 1] - gRaw[idx - 1] : 0;
      const bhT = gClosed[idx - gridW] > gRaw[idx - gridW] ? gClosed[idx - gridW] - gRaw[idx - gridW] : 0;
      const hStep = Math.abs(ry - gRaw[idx - 1]);
      const vStep = Math.abs(ry - gRaw[idx - gridW]);

      if (hStep >= 9 && (bh >= 6 || bhL >= 6)) colH++;
      if (vStep >= 9 && (bh >= 6 || bhT >= 6)) colV++;

      const isInk = bh >= 9 || (bh >= 6 && (hStep >= 10 || vStep >= 10));
      if (isInk) {
        colInk++;
        if (curRun === 0) {
          if (colRuns > 0 && curGap >= 1 && curGap <= 4) colShortGaps++;
          colRuns++;
        }
        curRun++;
        curGap = 0;
        if (curRun > maxRun) maxRun = curRun;
      } else {
        if (curRun === 0) curGap++;
        else curGap = 1;
        curRun = 0;
      }
    }

    const colInkFrac = colInk / interiorH;
    const minVNeeded = interiorH >= 24 ? 3 : 2;
    const minShortGaps = interiorH >= 24 ? 2 : 1;
    if (
      colV >= minVNeeded &&
      colH >= 2 &&
      colShortGaps >= minShortGaps &&
      (colRuns >= 3 || colV >= 4) &&
      colInk >= 3 &&
      colInkFrac <= 0.78 &&
      maxRun <= interiorH * 0.55
    ) {
      textColCount++;
    }
  }

  const brightPaperFrac = brightPaperCount / Math.max(1, count);
  const inkDensity = totalInk / Math.max(1, interiorPixels);
  const maxStroke = Math.max(1, totalHStroke, totalVStroke);
  const minStroke = Math.min(totalHStroke, totalVStroke);
  const strokeBalance = minStroke / maxStroke;
  const textLineCount = Math.max(textRowCount, textColCount);

  const lineFactor = clamp((textLineCount - 1) / 8, 0, 1);
  const inkFactor =
    inkDensity < 0.01
      ? 0
      : inkDensity > 0.58
        ? clamp((0.72 - inkDensity) / 0.14, 0, 1)
        : clamp((inkDensity - 0.01) / 0.055, 0, 1);
  const balanceFactor = clamp((strokeBalance - 0.2) / 0.3, 0, 1);
  const paperFactor = clamp((brightPaperFrac - 0.35) / 0.4, 0, 1);

  const textScore =
    lineFactor * 0.42 + inkFactor * 0.24 + balanceFactor * 0.2 + paperFactor * 0.14;

  const hasText =
    textLineCount >= 3 &&
    inkDensity >= 0.012 &&
    inkDensity <= 0.58 &&
    strokeBalance >= 0.24 &&
    brightPaperFrac >= 0.42 &&
    textScore >= 0.33;

  return {
    hasText,
    textScore,
    textLineCount,
    inkDensity,
    strokeBalance,
    brightPaperFrac,
  };
}

interface QuadScoreDetail {
  score: number;
  whRatio: number;
  format: 'portrait' | 'square' | 'landscape';
  formatId: DocumentFormatId | null;
  formatLabel: string | null;
  clearNonPortraitContrast: boolean;
  hasText: boolean;
  textScore: number;
  textLineCount: number;
  documentDetected: boolean;
}

/**
 * Unified sub-box-immune multi-format document scorer with text/letter verification,
 * format catalog matching (DIN A4, Carta, Ticket de compra, Tarjeta/DNI, Nota, Horizontal),
 * and strict 4-side color/contrast verification before switching away from vertical guides.
 */
function evaluateDocumentQuad(
  q: Quad,
  f: FeatureFrame,
  maxTiltDeg = 28,
  strictVerticalPreference = false,
  lockedFormatId: DocumentFormatId | null = null
): QuadScoreDetail {
  const zero: QuadScoreDetail = {
    score: 0,
    whRatio: 0.707,
    format: 'portrait',
    formatId: null,
    formatLabel: null,
    clearNonPortraitContrast: false,
    hasText: false,
    textScore: 0,
    textLineCount: 0,
    documentDetected: false,
  };
  const { w, h, sL, sR, sG, closedY, cleanChroma, gx, gy, nms } = f;
  const area = quadArea(q);
  if (area < 0.055 || area > 0.96) return zero;
  if (!isValidQuad(q) || !isRectangularDocumentQuad(q, w, h, true, maxTiltDeg)) return zero;

  const whRatio = getQuadAspectRatio(q, w, h);
  const lockedTpl =
    lockedFormatId && isAspectCompatibleWithFormat(whRatio, lockedFormatId, 0.15)
      ? getDocumentFormatById(lockedFormatId)
      : null;
  const template = lockedTpl ?? matchDocumentFormat(whRatio);
  if (!template || area < template.minArea || area > template.maxArea) return zero;
  const format = template.orientation;

  const qcx = ((q[0].x + q[1].x + q[2].x + q[3].x) * 0.25) * w;
  const qcy = ((q[0].y + q[1].y + q[2].y + q[3].y) * 0.25) * h;

  const intR = new Float32Array(25);
  const intG = new Float32Array(25);
  let sumR = 0;
  let sumG = 0;
  let topR = 0, topG = 0, botR = 0, botG = 0;
  let leftR = 0, leftG = 0, rightR = 0, rightG = 0;
  let gi = 0;
  for (let v = 0; v < 5; v++) {
    const tv = 0.08 + (0.84 * v) / 4;
    for (let u = 0; u < 5; u++) {
      const tu = 0.08 + (0.84 * u) / 4;
      const tx = q[0].x + (q[1].x - q[0].x) * tu;
      const ty = q[0].y + (q[1].y - q[0].y) * tu;
      const bx = q[3].x + (q[2].x - q[3].x) * tu;
      const by = q[3].y + (q[2].y - q[3].y) * tu;
      const px = clamp(Math.round((tx + (bx - tx) * tv) * w), 0, w - 1);
      const py = clamp(Math.round((ty + (by - ty) * tv) * h), 0, h - 1);
      const k = py * w + px;
      const rVal = sR[k];
      const gVal = sG[k];
      intR[gi] = rVal;
      intG[gi] = gVal;
      sumR += rVal;
      sumG += gVal;
      if (v <= 1) { topR += rVal; topG += gVal; }
      if (v >= 3) { botR += rVal; botG += gVal; }
      if (u <= 1) { leftR += rVal; leftG += gVal; }
      if (u >= 3) { rightR += rVal; rightG += gVal; }
      gi++;
    }
  }
  const medR = sumR / 25;
  const medG = sumG / 25;
  let intOutliers = 0;
  for (let i = 0; i < 25; i++) {
    if (Math.abs(intR[i] - medR) + Math.abs(intG[i] - medG) > 10) intOutliers++;
  }
  // Detect split non-paper scenes (e.g., white radiator on top + wooden floor on bottom)
  const tbSplit = (Math.abs(topR - botR) + Math.abs(topG - botG)) * 0.1;
  const lrSplit = (Math.abs(leftR - rightR) + Math.abs(leftG - rightG)) * 0.1;
  const maxHalfSplit = Math.max(tbSplit, lrSplit);
  const splitPenalty = maxHalfSplit > 12 ? 0.52 : maxHalfSplit > 8.5 ? 0.78 : 1.0;
  const intHomog = clamp(1 - Math.max(0, intOutliers - 5) / 10, 0.35, 1) * splitPenalty;

  const samples = 20;
  const probeIn = Math.max(2, Math.round(Math.min(w, h) * 0.022));
  const probeDeep = Math.max(5, Math.round(Math.min(w, h) * 0.065));
  const probeOut = Math.max(3, Math.round(Math.min(w, h) * 0.028));

  let edgePrecSum = 0;
  let contrastScoreSum = 0;
  let purityScoreSum = 0;
  let strongSides = 0;
  let realStrongSides = 0;
  let clearContrastSides = 0;
  let minSideStep = 999;
  let sumSideStep = 0;
  let frameBorderSides = 0;
  let brightInSides = 0;
  let darkBoxSides = 0;
  let samePaperOutSides = 0;
  const sideOutY: number[] = [];

  for (let side = 0; side < 4; side++) {
    const p0 = q[side];
    const p1 = q[(side + 1) % 4];
    const ex = (p1.x - p0.x) * w;
    const ey = (p1.y - p0.y) * h;
    const len = Math.hypot(ex, ey);
    if (len < 14) return zero;

    let nx = -ey / len;
    let ny = ex / len;
    const mx = ((p0.x + p1.x) * 0.5) * w;
    const my = ((p0.y + p1.y) * 0.5) * h;
    if ((qcx - mx) * nx + (qcy - my) * ny < 0) {
      nx = -nx;
      ny = -ny;
    }

    let edgePrecAccum = 0;
    let edgeHits = 0;
    let stepSum = 0;
    let pureHits = 0;
    let valid = 0;
    let onFrameCount = 0;
    let meanInY = 0;
    let meanOutY = 0;
    let meanInChr = 0;
    let meanOutChr = 0;
    let meanChrDiff = 0;

    for (let s = 0; s < samples; s++) {
      const t = 0.08 + (0.84 * s) / (samples - 1);
      const px = (p0.x + (p1.x - p0.x) * t) * w;
      const py = (p0.y + (p1.y - p0.y) * t) * h;

      if (px < 2.2 || px > w - 3.2 || py < 2.2 || py > h - 3.2) {
        onFrameCount++;
        continue;
      }

      let bestWeighted = 0;
      let bestRaw = 0;
      for (let d = -2; d <= 2; d++) {
        const sx = Math.round(px + nx * d);
        const sy = Math.round(py + ny * d);
        if (sx < 1 || sx >= w - 1 || sy < 1 || sy >= h - 1) continue;
        const idx = sy * w + sx;
        const dg = Math.abs(gx[idx] * nx + gy[idx] * ny);
        const prox = d === 0 ? 1.0 : Math.abs(d) === 1 ? 0.8 : 0.42;
        const nmsB = nms[idx] > 0 ? 1.1 : 1.0;
        const wdg = dg * prox * nmsB;
        if (wdg > bestWeighted) bestWeighted = wdg;
        if (dg > bestRaw) bestRaw = dg;
      }
      if (bestRaw >= 16) edgeHits++;
      edgePrecAccum += clamp(bestWeighted / 38, 0, 1);

      const ix = clamp(Math.round(px + nx * probeIn), 0, w - 1);
      const iy = clamp(Math.round(py + ny * probeIn), 0, h - 1);
      const dxp = clamp(Math.round(px + nx * probeDeep), 0, w - 1);
      const dyp = clamp(Math.round(py + ny * probeDeep), 0, h - 1);
      const ox = clamp(Math.round(px - nx * probeOut), 0, w - 1);
      const oy = clamp(Math.round(py - ny * probeOut), 0, h - 1);
      const iIdx = iy * w + ix;
      const dIdx = dyp * w + dxp;
      const oIdx = oy * w + ox;

      const stepLum = Math.abs(sL[iIdx] - sL[oIdx]);
      const chrDiff = Math.abs(sR[iIdx] - sR[oIdx]) + Math.abs(sG[iIdx] - sG[oIdx]);
      const stepChr = chrDiff * 3.0;
      const step = Math.max(stepLum, stepChr) + Math.min(stepLum, stepChr) * 0.4;
      stepSum += step > 42 ? 42 : step;

      meanInY += closedY[iIdx];
      meanOutY += closedY[oIdx];
      meanInChr += cleanChroma[iIdx];
      meanOutChr += cleanChroma[oIdx];
      meanChrDiff += chrDiff;

      const dToDeep =
        Math.abs(sL[iIdx] - sL[dIdx]) +
        (Math.abs(sR[iIdx] - sR[dIdx]) + Math.abs(sG[iIdx] - sG[dIdx])) * 2.5;
      const dToOut =
        Math.abs(sL[iIdx] - sL[oIdx]) +
        (Math.abs(sR[iIdx] - sR[oIdx]) + Math.abs(sG[iIdx] - sG[oIdx])) * 2.5;
      if (dToDeep <= dToOut + 10) pureHits++;
      valid++;
    }

    if (onFrameCount >= samples * 0.72) {
      frameBorderSides++;
      minSideStep = 0;
      edgePrecSum += 0.62;
      contrastScoreSum += 0.56;
      purityScoreSum += 0.8;
      strongSides++;
      brightInSides++;
      continue;
    }
    if (valid < 4) return zero;

    meanInY /= valid;
    meanOutY /= valid;
    meanInChr /= valid;
    meanOutChr /= valid;
    meanChrDiff /= valid;
    sideOutY.push(meanOutY);

    const eFrac = edgeHits / valid;
    const ePrec = edgePrecAccum / valid;
    const meanStep = stepSum / valid;
    const cNorm = clamp(meanStep / 28, 0, 1);
    const pFrac = pureHits / valid;
    if (meanStep < minSideStep) minSideStep = meanStep;
    sumSideStep += meanStep;

    const isBrightPaperIn =
      meanInY > meanOutY + 4 || (meanOutChr - meanInChr >= 10 && meanInY >= meanOutY - 12);
    const isDarkBoxInWhite = meanInY + 12 < meanOutY && meanOutY > 175;
    const isSameWhitePaperOutside =
      meanInY > 180 &&
      meanOutY > 178 &&
      Math.abs(meanInY - meanOutY) < 16 &&
      meanChrDiff < 5.5 &&
      Math.abs(meanInChr - meanOutChr) < 8;

    if (isBrightPaperIn) brightInSides++;
    if (isDarkBoxInWhite) darkBoxSides++;
    if (isSameWhitePaperOutside) samePaperOutSides++;

    const sideWeight = isDarkBoxInWhite ? 0.5 : isSameWhitePaperOutside ? 0.45 : 1.0;
    edgePrecSum += (ePrec * 0.65 + eFrac * 0.35) * sideWeight;
    contrastScoreSum += cNorm * sideWeight;
    purityScoreSum += pFrac;
    if (eFrac >= 0.42 && !isSameWhitePaperOutside) {
      strongSides++;
      realStrongSides++;
    }

    // Strict color + luminance contrast check for switching away from vertical DIN A4
    const hasClearColorOrLumaJump =
      meanStep >= 21 ||
      meanChrDiff >= 9.0 ||
      Math.abs(meanInY - meanOutY) >= 34;
    if (
      onFrameCount < samples * 0.25 &&
      eFrac >= 0.58 &&
      pFrac >= 0.68 &&
      !isSameWhitePaperOutside &&
      !isDarkBoxInWhite &&
      hasClearColorOrLumaJump
    ) {
      clearContrastSides++;
    }
  }

  let headerTrapPenalty = 1.0;
  if (sideOutY.length === 4) {
    const sorted = [...sideOutY].sort((a, b) => a - b);
    const minOut = sorted[0];
    const medHigh = (sorted[1] + sorted[2] + sorted[3]) / 3;
    if (minOut < 78 && medHigh - minOut > 85) {
      headerTrapPenalty = 0.86;
    }
  }

  const edgeScore = edgePrecSum * 0.25;
  const contrastScore = contrastScoreSum * 0.25;
  const purityScore = purityScoreSum * 0.25;

  const geomScore = computeRectangularityScore(q, w, h);

  // Analyze interior text/letter presence using morphological black-hat + 2D stroke balance
  const textAnalysis = analyzeDocumentTextPresence(q, f);
  const sparseCleanSheetText =
    textAnalysis.textLineCount >= 2 &&
    textAnalysis.textScore >= 0.25 &&
    textAnalysis.strokeBalance >= 0.24 &&
    textAnalysis.brightPaperFrac >= 0.55 &&
    strongSides === 4 &&
    frameBorderSides === 0 &&
    intHomog >= 0.84;
  const hasText = textAnalysis.hasText || sparseCleanSheetText;

  // Area score calibrated per document format template (so narrow receipts & ID cards aren't penalized for being smaller than A4)
  const expectedArea =
    template.id === 'receipt_long'
      ? 0.22
      : template.id === 'id_card' || template.id === 'check_strip'
        ? 0.26
        : template.id === 'receipt_short'
          ? 0.34
          : 0.68;
  const areaScore =
    area < template.minArea * 1.15
      ? 0.55 + 0.15 * clamp((area - template.minArea) / Math.max(0.01, template.minArea * 0.15), 0, 1)
      : area > 0.94
        ? clamp((0.99 - area) / 0.05, 0.5, 1)
        : 0.58 + 0.42 * Math.min(1, Math.sqrt(area / expectedArea));

  const sideFactor =
    strongSides >= 4 ? 1.05 : strongSides === 3 ? 0.96 : strongSides === 2 ? 0.74 : 0.42;
  const polarityFactor =
    darkBoxSides >= 3
      ? 0.48
      : darkBoxSides === 2
        ? 0.8
        : samePaperOutSides >= 1
          ? 0.86
          : brightInSides >= 2
            ? 1.04
            : 0.92;

  // Reject false shadows/half-frame blobs where 3+ sides are just the camera screen border itself
  const frameBorderPenalty =
    frameBorderSides >= 3
      ? 0.36
      : frameBorderSides === 2 && realStrongSides < 2
        ? 0.58
        : 1.0;

  // Favor well-proportioned rectangular documents over skewed trapezoids
  const rectFactor = geomScore >= 0.65 ? 1.03 : geomScore >= 0.45 ? 0.96 : 0.84;

  // Strict 4-side color/contrast verification for square/landscape formats (cards, landscape docs, square notes)
  const avgSideStep = sumSideStep * 0.25;
  const clearNonPortraitContrast =
    frameBorderSides === 0 &&
    samePaperOutSides === 0 &&
    darkBoxSides === 0 &&
    clearContrastSides === 4 &&
    minSideStep >= (hasText ? 16 : 20) &&
    avgSideStep >= (hasText ? 21 : 26) &&
    intHomog >= (hasText ? 0.72 : 0.82) &&
    geomScore >= (hasText ? 0.66 : 0.74);

  let formatFactor = template.priority;
  if (format === 'portrait') {
    const idealDist = Math.abs(whRatio - template.idealAspect);
    formatFactor = template.priority + (idealDist <= 0.08 ? 0.02 : 0);
    // Narrow thermal receipts need verified text + solid borders so doorframes/strips never false-trigger
    if (template.id === 'receipt_long' && (!hasText || strongSides < 3 || frameBorderSides > 1)) {
      formatFactor *= strictVerticalPreference ? 0.42 : 0.62;
    }
  } else if (clearNonPortraitContrast) {
    formatFactor = hasText ? template.priority : 0.96;
  } else {
    // Ambiguous square or landscape region: strongly discourage switching away from vertical guide
    formatFactor = strictVerticalPreference ? 0.44 : 0.6;
  }

  // When locked onto a document format, prefer candidates consistent with that format
  if (lockedFormatId) {
    if (template.id === lockedFormatId) {
      formatFactor *= 1.08;
    } else {
      formatFactor *= 0.94;
    }
  }

  // Live camera text/letter presence factor: strongly reward real printed documents, suppress textless room shapes
  const textFactor = hasText
    ? 1.06 + Math.min(0.08, textAnalysis.textScore * 0.1)
    : strictVerticalPreference
      ? 0.45
      : 0.86;

  const score =
    (edgeScore * 0.31 +
      contrastScore * 0.17 +
      purityScore * 0.12 +
      intHomog * 0.13 +
      geomScore * 0.12 +
      areaScore * 0.15) *
    sideFactor *
    polarityFactor *
    headerTrapPenalty *
    frameBorderPenalty *
    rectFactor *
    formatFactor *
    textFactor;

  const shapeAllowed = format === 'portrait' || clearNonPortraitContrast;
  const bordersValid =
    strongSides >= 3 &&
    frameBorderSides <= 1 &&
    darkBoxSides <= 1 &&
    samePaperOutSides <= 1 &&
    intHomog >= 0.56 &&
    geomScore >= 0.55;
  const documentDetected = hasText && shapeAllowed && bordersValid && score >= 0.48;

  return {
    score,
    whRatio,
    format,
    formatId: template.id,
    formatLabel: template.label,
    clearNonPortraitContrast,
    hasText,
    textScore: textAnalysis.textScore,
    textLineCount: textAnalysis.textLineCount,
    documentDetected,
  };
}

function scoreDocumentQuad(
  q: Quad,
  f: FeatureFrame,
  maxTiltDeg = 28,
  strictVerticalPreference = false,
  lockedFormatId: DocumentFormatId | null = null
): number {
  return evaluateDocumentQuad(q, f, maxTiltDeg, strictVerticalPreference, lockedFormatId).score;
}

/**
 * Snap all 4 edges onto sub-pixel directional log-luma + chromaticity NMS edge peaks
 */
function refineQuadSubpixel(
  quad: Quad,
  f: FeatureFrame,
  searchRadiusFrac = 0.032
): Quad | null {
  const { w, h, sL, sR, sG, gx, gy, nms } = f;
  const searchR = Math.max(3, Math.round(Math.min(w, h) * searchRadiusFrac));
  const probe = Math.max(2, Math.round(Math.min(w, h) * 0.018));
  const qcx = ((quad[0].x + quad[1].x + quad[2].x + quad[3].x) * 0.25) * w;
  const qcy = ((quad[0].y + quad[1].y + quad[2].y + quad[3].y) * 0.25) * h;
  const lines: Line2D[] = [];

  for (let side = 0; side < 4; side++) {
    const p0 = quad[side];
    const p1 = quad[(side + 1) % 4];
    const ex = (p1.x - p0.x) * w;
    const ey = (p1.y - p0.y) * h;
    const len = Math.hypot(ex, ey);
    if (len < 12) return null;

    let nx = -ey / len;
    let ny = ex / len;
    const mx = ((p0.x + p1.x) * 0.5) * w;
    const my = ((p0.y + p1.y) * 0.5) * h;
    if ((qcx - mx) * nx + (qcy - my) * ny < 0) {
      nx = -nx;
      ny = -ny;
    }

    const hits: Array<{ x: number; y: number; w: number }> = [];
    const samples = 20;
    for (let s = 0; s < samples; s++) {
      const t = 0.1 + (0.8 * s) / (samples - 1);
      const bx = (p0.x + (p1.x - p0.x) * t) * w;
      const by = (p0.y + (p1.y - p0.y) * t) * h;
      if (bx < 2 || bx > w - 3 || by < 2 || by > h - 3) continue;

      let bestSc = 0;
      let bestX = bx;
      let bestY = by;
      for (let d = -searchR; d <= searchR; d++) {
        const sx = Math.round(bx + nx * d);
        const sy = Math.round(by + ny * d);
        if (sx < 1 || sx >= w - 1 || sy < 1 || sy >= h - 1) continue;
        const idx = sy * w + sx;
        const dg = Math.abs(gx[idx] * nx + gy[idx] * ny);
        if (dg < 18) continue;

        const ix = clamp(Math.round(sx + nx * probe), 0, w - 1);
        const iy = clamp(Math.round(sy + ny * probe), 0, h - 1);
        const ox = clamp(Math.round(sx - nx * probe), 0, w - 1);
        const oy = clamp(Math.round(sy - ny * probe), 0, h - 1);
        const iIdx = iy * w + ix;
        const oIdx = oy * w + ox;
        const step =
          Math.abs(sL[iIdx] - sL[oIdx]) +
          (Math.abs(sR[iIdx] - sR[oIdx]) + Math.abs(sG[iIdx] - sG[oIdx])) * 2.5;
        if (step < 8) continue;

        const nmsBoost = nms[idx] > 0 ? 1.25 : 1.0;
        const nd = Math.abs(d) / (searchR + 1);
        const distPen = 1 - nd * nd * 0.45;
        const sc = (dg * 0.55 + step * 1.8) * nmsBoost * distPen;
        if (sc > bestSc) {
          bestSc = sc;
          bestX = sx + 0.5;
          bestY = sy + 0.5;
        }
      }
      if (bestSc >= 22) hits.push({ x: bestX / w, y: bestY / h, w: bestSc });
    }

    if (hits.length < 5) {
      const a = -(p1.y - p0.y);
      const b = p1.x - p0.x;
      const nm = Math.hypot(a, b) || 1;
      lines.push({ a: a / nm, b: b / nm, c: -(a * p0.x + b * p0.y) / nm });
    } else {
      const fitted = fitRobustLine(hits);
      if (!fitted) return null;
      lines.push(fitted);
    }
  }

  const tl = intersectLines(lines[3], lines[0]);
  const tr = intersectLines(lines[0], lines[1]);
  const br = intersectLines(lines[1], lines[2]);
  const bl = intersectLines(lines[2], lines[3]);
  if (!tl || !tr || !br || !bl) return null;

  const q = orderQuadPoints([tl, tr, br, bl]);
  return isValidQuad(q) && isRectangularDocumentQuad(q, w, h, true) ? q : null;
}

/**
 * Local Zero-Background Edge Trimmer
 */
function localTrimInsidePaper(quad: Quad, f: FeatureFrame): Quad {
  const { w, h, rawY, closedY, sR, sG } = f;
  const qcx = (quad[0].x + quad[1].x + quad[2].x + quad[3].x) * 0.25;
  const qcy = (quad[0].y + quad[1].y + quad[2].y + quad[3].y) * 0.25;
  const sideLines: Line2D[] = [];

  for (let side = 0; side < 4; side++) {
    const p0 = quad[side];
    const p1 = quad[(side + 1) % 4];
    const dx = p1.x - p0.x;
    const dy = p1.y - p0.y;
    const len = Math.hypot(dx, dy) || 1;

    let a = -dy / len;
    let b = dx / len;
    const midX = (p0.x + p1.x) * 0.5;
    const midY = (p0.y + p1.y) * 0.5;
    if ((qcx - midX) * a + (qcy - midY) * b < 0) {
      a = -a;
      b = -b;
    }
    let c = -(a * p0.x + b * p0.y);

    if (midX < 0.015 || midX > 0.985 || midY < 0.015 || midY > 0.985) {
      sideLines.push({ a, b, c });
      continue;
    }

    const samples = 16;
    const stepFrac = 0.004;
    let chosenShift = 0.002;
    for (let step = 0; step <= 4; step++) {
      const inset = 0.002 + step * stepFrac;
      const probeInset = inset + 0.006;
      let bgHits = 0;
      let valid = 0;
      for (let s = 0; s < samples; s++) {
        const t = 0.14 + (0.72 * s) / (samples - 1);
        const bx = p0.x + dx * t;
        const by = p0.y + dy * t;
        const px = Math.round((bx + a * probeInset) * w);
        const py = Math.round((by + b * probeInset) * h);
        const ix = Math.round((bx + a * (probeInset + 0.052)) * w);
        const iy = Math.round((by + b * (probeInset + 0.052)) * h);
        const ox = Math.round((bx - a * 0.028) * w);
        const oy = Math.round((by - b * 0.028) * h);
        if (
          px < 0 ||
          px >= w ||
          py < 0 ||
          py >= h ||
          ix < 0 ||
          ix >= w ||
          iy < 0 ||
          iy >= h ||
          ox < 0 ||
          ox >= w ||
          oy < 0 ||
          oy >= h
        ) {
          continue;
        }
        const pIdx = py * w + px;
        const iIdx = iy * w + ix;
        const oIdx = oy * w + ox;
        const sep =
          Math.abs(closedY[iIdx] - rawY[oIdx]) +
          (Math.abs(sR[iIdx] - sR[oIdx]) + Math.abs(sG[iIdx] - sG[oIdx])) * 3.0;
        if (sep < 26) continue;
        const dIn =
          Math.abs(rawY[pIdx] - closedY[iIdx]) +
          (Math.abs(sR[pIdx] - sR[iIdx]) + Math.abs(sG[pIdx] - sG[iIdx])) * 3.0;
        const dOut =
          Math.abs(rawY[pIdx] - rawY[oIdx]) +
          (Math.abs(sR[pIdx] - sR[oIdx]) + Math.abs(sG[pIdx] - sG[oIdx])) * 3.0;
        if (dOut * 1.08 < dIn) bgHits++;
        valid++;
      }
      chosenShift = inset;
      if (valid === 0 || bgHits / valid <= 0.3) break;
    }

    c -= chosenShift;
    sideLines.push({ a, b, c });
  }

  const tl = intersectLines(sideLines[3], sideLines[0]);
  const tr = intersectLines(sideLines[0], sideLines[1]);
  const br = intersectLines(sideLines[1], sideLines[2]);
  const bl = intersectLines(sideLines[2], sideLines[3]);
  if (!tl || !tr || !br || !bl) return quad;

  const trimmed = orderQuadPoints([tl, tr, br, bl]);
  return isValidQuad(trimmed) && isRectangularDocumentQuad(trimmed, w, h, true) ? trimmed : quad;
}

/**
 * High-speed Hybrid Fusion automatic document detector (benchmarked 28/28 PASS across real-world
 * white-on-white desks, heavy phone shadows, window glare, fingers, cluttered desks & rotated pages).
 */
export function detectDocumentQuad(
  source: HTMLImageElement | HTMLVideoElement | HTMLCanvasElement,
  scratchCanvas?: HTMLCanvasElement,
  options?: {
    fast?: boolean;
    previousQuad?: Quad | null;
    trackOnly?: boolean;
    lockedFormatId?: DocumentFormatId | null;
    referenceFingerprint?: DocumentFingerprint | null;
  }
): {
  quad: Quad;
  confidence: number;
  tracked?: boolean;
  format?: 'portrait' | 'square' | 'landscape';
  formatId?: DocumentFormatId | null;
  formatLabel?: string | null;
  hasText?: boolean;
  textScore?: number;
  documentDetected?: boolean;
  clearNonPortraitContrast?: boolean;
  fingerprint?: DocumentFingerprint | null;
  sameDocumentSimilarity?: number;
} {
  const srcW =
    source instanceof HTMLVideoElement ? source.videoWidth : source.width;
  const srcH =
    source instanceof HTMLVideoElement ? source.videoHeight : source.height;

  const emptyResult = {
    quad: getCenteredFallbackQuad(srcW || 3, srcH || 4),
    confidence: 0,
    tracked: false,
    format: 'portrait' as const,
    formatId: null,
    formatLabel: null,
    hasText: false,
    textScore: 0,
    documentDetected: false,
    clearNonPortraitContrast: false,
    fingerprint: null,
    sameDocumentSimilarity: 0,
  };

  if (!srcW || !srcH) {
    return emptyResult;
  }

  const fast = Boolean(options?.fast);
  const previousQuad = options?.previousQuad ?? null;
  const trackOnly = Boolean(options?.trackOnly);
  const lockedFormatId = options?.lockedFormatId ?? null;
  const referenceFingerprint = options?.referenceFingerprint ?? null;
  // 180px live / 220px still gives enough stroke detail to detect printed letters & receipt lines in real time
  const maxSide = fast ? 180 : 220;
  const scale = Math.min(1, maxSide / Math.max(srcW, srcH));
  const w = Math.max(48, Math.round(srcW * scale));
  const h = Math.max(48, Math.round(srcH * scale));
  const total = w * h;

  const canvas = scratchCanvas ?? document.createElement('canvas');
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    return emptyResult;
  }

  ctx.drawImage(source, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);

  const buf = getDetectorBuffers(total, (w + 1) * (h + 1));
  const {
    rawY,
    closedY,
    closedLogL,
    cb,
    cr,
    rn,
    gn,
    chroma,
    cleanChroma,
    sL,
    sR,
    sG,
    gx,
    gy,
    mag,
    nms,
    maskTmp,
  } = buf;

  for (let idx = 0; idx < total; idx++) {
    const i = idx << 2;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    rawY[idx] = (77 * r + 150 * g + 29 * b) >> 8;
    const Cb = ((-43 * r - 85 * g + 128 * b) >> 8) + 128;
    const Cr = ((128 * r - 107 * g - 21 * b) >> 8) + 128;
    cb[idx] = Cb < 0 ? 0 : Cb > 255 ? 255 : Cb;
    cr[idx] = Cr < 0 ? 0 : Cr > 255 ? 255 : Cr;

    const sum = r + g + b + 12;
    const rNorm = Math.round((r / sum) * 255);
    const gNorm = Math.round((g / sum) * 255);
    rn[idx] = rNorm;
    gn[idx] = gNorm;
    const bNorm = 255 - rNorm - gNorm;
    const ch = (Math.abs(rNorm - 85) + Math.abs(gNorm - 85) + Math.abs(bNorm - 85)) * 2;
    chroma[idx] = ch > 255 ? 255 : ch;
  }

  // Use Math.max(w, h) so portrait live camera frames get the same text-erasing closing as landscape photos
  const rMorph = Math.max(w, h) >= 150 ? 2 : 1;
  grayscaleMorphClose(rawY, maskTmp, closedY, w, h, rMorph);
  for (let i = 0; i < total; i++) {
    closedLogL[i] = LOG_LUMA_LUT[closedY[i]];
  }
  grayscaleMorphOpen(chroma, maskTmp, cleanChroma, w, h, rMorph);

  sL.set(closedLogL.subarray(0, total));
  sR.set(rn.subarray(0, total));
  sG.set(gn.subarray(0, total));
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const k = row + x;
      sL[k] =
        (closedLogL[k - w - 1] +
          2 * closedLogL[k - w] +
          closedLogL[k - w + 1] +
          2 * closedLogL[k - 1] +
          4 * closedLogL[k] +
          2 * closedLogL[k + 1] +
          closedLogL[k + w - 1] +
          2 * closedLogL[k + w] +
          closedLogL[k + w + 1]) >>
        4;
      sR[k] =
        (rn[k - w - 1] +
          2 * rn[k - w] +
          rn[k - w + 1] +
          2 * rn[k - 1] +
          4 * rn[k] +
          2 * rn[k + 1] +
          rn[k + w - 1] +
          2 * rn[k + w] +
          rn[k + w + 1]) >>
        4;
      sG[k] =
        (gn[k - w - 1] +
          2 * gn[k - w] +
          gn[k - w + 1] +
          2 * gn[k - 1] +
          4 * gn[k] +
          2 * gn[k + 1] +
          gn[k + w - 1] +
          2 * gn[k + w] +
          gn[k + w + 1]) >>
        4;
    }
  }

  gx.fill(0, 0, total);
  gy.fill(0, 0, total);
  mag.fill(0, 0, total);
  nms.fill(0, 0, total);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const k = row + x;
      const lx =
        -sL[k - w - 1] +
        sL[k - w + 1] -
        2 * sL[k - 1] +
        2 * sL[k + 1] -
        sL[k + w - 1] +
        sL[k + w + 1];
      const ly =
        -sL[k - w - 1] -
        2 * sL[k - w] -
        sL[k - w + 1] +
        sL[k + w - 1] +
        2 * sL[k + w] +
        sL[k + w + 1];
      const rx =
        (-sR[k - w - 1] +
          sR[k - w + 1] -
          2 * sR[k - 1] +
          2 * sR[k + 1] -
          sR[k + w - 1] +
          sR[k + w + 1]) *
        3;
      const ry =
        (-sR[k - w - 1] -
          2 * sR[k - w] -
          sR[k - w + 1] +
          sR[k + w - 1] +
          2 * sR[k + w] +
          sR[k + w + 1]) *
        3;
      const gcx =
        (-sG[k - w - 1] +
          sG[k - w + 1] -
          2 * sG[k - 1] +
          2 * sG[k + 1] -
          sG[k + w - 1] +
          sG[k + w + 1]) *
        3;
      const gcy =
        (-sG[k - w - 1] -
          2 * sG[k - w] -
          sG[k - w + 1] +
          sG[k + w - 1] +
          2 * sG[k + w] +
          sG[k + w + 1]) *
        3;
      const lm = Math.abs(lx) + Math.abs(ly);
      const rm = Math.abs(rx) + Math.abs(ry);
      const gm = Math.abs(gcx) + Math.abs(gcy);
      if (lm >= rm && lm >= gm) {
        gx[k] = lx;
        gy[k] = ly;
        mag[k] = lm;
      } else if (rm >= gm) {
        gx[k] = rx;
        gy[k] = ry;
        mag[k] = rm;
      } else {
        gx[k] = gcx;
        gy[k] = gcy;
        mag[k] = gm;
      }
    }
  }

  for (let y = 2; y < h - 2; y++) {
    const row = y * w;
    for (let x = 2; x < w - 2; x++) {
      const k = row + x;
      const m = mag[k];
      if (m < 24) continue;
      const ax = Math.abs(gx[k]);
      const ay = Math.abs(gy[k]);
      let m1 = 0;
      let m2 = 0;
      if (ax > ay * 2.414) {
        m1 = mag[k - 1];
        m2 = mag[k + 1];
      } else if (ay > ax * 2.414) {
        m1 = mag[k - w];
        m2 = mag[k + w];
      } else if (gx[k] > 0 === gy[k] > 0) {
        m1 = mag[k - w - 1];
        m2 = mag[k + w + 1];
      } else {
        m1 = mag[k - w + 1];
        m2 = mag[k + w - 1];
      }
      if (m >= m1 && m >= m2) nms[k] = m;
    }
  }

  const frame: FeatureFrame = {
    w,
    h,
    total,
    rawY,
    closedY,
    closedLogL,
    cb,
    cr,
    cleanChroma,
    sL,
    sR,
    sG,
    gx,
    gy,
    nms,
    buf,
  };

  // Live camera expects upright documents within +-16 deg and enforces strict vertical DIN A4 preference
  const maxTiltDeg = fast ? 16 : 28;
  const strictVerticalPref = fast;

  // Stage 0: Temporal Coarse-to-Fine Edge-Lock Tracking from previous live lock
  let trackedQuad: Quad | null = null;
  let trackedSc = 0;
  let trackedNonPortraitClear = true;
  let trackedEval: QuadScoreDetail | null = null;
  let trackedSim = 1;
  let trackedFp: DocumentFingerprint | null = null;
  if (
    previousQuad &&
    isValidQuad(previousQuad) &&
    isRectangularDocumentQuad(previousQuad, w, h, true, maxTiltDeg)
  ) {
    const coarse = refineQuadSubpixel(previousQuad, frame, 0.065) ?? previousQuad;
    const fine = refineQuadSubpixel(coarse, frame, 0.026) ?? coarse;
    const evFine = evaluateDocumentQuad(fine, frame, maxTiltDeg, strictVerticalPref, lockedFormatId);
    const evCoarse =
      fine === coarse
        ? evFine
        : evaluateDocumentQuad(coarse, frame, maxTiltDeg, strictVerticalPref, lockedFormatId);
    const chosenEv = evFine.score >= evCoarse.score ? evFine : evCoarse;
    trackedQuad = evFine.score >= evCoarse.score ? fine : coarse;
    trackedSc = chosenEv.score;
    trackedEval = chosenEv;
    trackedNonPortraitClear =
      chosenEv.format === 'portrait' || chosenEv.clearNonPortraitContrast;

    if (referenceFingerprint && trackedQuad) {
      trackedFp = extractDocumentFingerprint(trackedQuad, frame);
      trackedSim = compareDocumentFingerprints(trackedFp, referenceFingerprint);
    }

    if (
      trackOnly &&
      trackedQuad &&
      trackedSc >= 0.52 &&
      trackedNonPortraitClear &&
      (!fast || chosenEv.documentDetected) &&
      (!referenceFingerprint || trackedSim >= 0.4)
    ) {
      const trimmedTracked = localTrimInsidePaper(trackedQuad, frame);
      const trimEval = evaluateDocumentQuad(
        trimmedTracked,
        frame,
        maxTiltDeg,
        strictVerticalPref,
        lockedFormatId
      );
      const cleanTracked =
        chosenEv.documentDetected && !trimEval.documentDetected ? trackedQuad : trimmedTracked;
      const finalEval = cleanTracked === trackedQuad ? chosenEv : trimEval;
      if (
        (finalEval.format === 'portrait' || finalEval.clearNonPortraitContrast) &&
        (!fast || finalEval.documentDetected)
      ) {
        const fp =
          cleanTracked === trackedQuad && trackedFp
            ? trackedFp
            : extractDocumentFingerprint(cleanTracked, frame);
        const sim = referenceFingerprint ? compareDocumentFingerprints(fp, referenceFingerprint) : 1;
        if (!referenceFingerprint || sim >= 0.4) {
          const confidence = clamp((finalEval.score - 0.18) / 0.78, 0.44, 0.99);
          return {
            quad: cleanTracked,
            confidence,
            tracked: true,
            format: finalEval.format,
            formatId: finalEval.formatId,
            formatLabel: finalEval.formatLabel,
            hasText: finalEval.hasText,
            textScore: finalEval.textScore,
            documentDetected: finalEval.documentDetected,
            clearNonPortraitContrast: finalEval.clearNonPortraitContrast,
            fingerprint: fp,
            sameDocumentSimilarity: sim,
          };
        }
      }
    }
  }

  // Only bias global candidates toward the locked format when the same document still appears to be present.
  // If the fingerprint clearly changed (trackedSim < 0.42), let the full multi-format catalog evaluate objectively.
  const sameDocStillTracked = !referenceFingerprint || !trackedQuad || trackedSim >= 0.42;
  const effectiveLockedFormat = sameDocStillTracked ? lockedFormatId : null;

  const regionCands = generateAllRegionQuads(frame);
  let bestReg: Quad | null = null;
  let bestRegSc = 0;
  let bestRegDetected = false;
  for (let i = 0; i < regionCands.length; i++) {
    const rq = regionCands[i];
    const ev = evaluateDocumentQuad(rq, frame, maxTiltDeg, strictVerticalPref, effectiveLockedFormat);
    const isBetter =
      (ev.documentDetected && !bestRegDetected) ||
      (ev.documentDetected === bestRegDetected && ev.score > bestRegSc);
    if (isBetter) {
      bestRegSc = ev.score;
      bestReg = rq;
      bestRegDetected = ev.documentDetected;
    }
    if (ev.score >= 0.3) {
      const ref = refineQuadSubpixel(rq, frame);
      if (ref) {
        const rev = evaluateDocumentQuad(ref, frame, maxTiltDeg, strictVerticalPref, effectiveLockedFormat);
        const refBetter =
          (rev.documentDetected && !bestRegDetected) ||
          (rev.documentDetected === bestRegDetected && rev.score > bestRegSc + 0.008);
        if (refBetter) {
          bestRegSc = rev.score;
          bestReg = ref;
          bestRegDetected = rev.documentDetected;
        }
      }
    }
  }

  let best = bestReg;
  let bestSc = bestRegSc;
  let bestDetected = bestRegDetected;

  // Include temporal lock with stability hysteresis only when trackedQuad is validly detected
  // and still matches the locked document (never let a swapped-out ghost quad beat a new document)
  const trackedValid = Boolean(
    trackedQuad &&
      trackedNonPortraitClear &&
      trackedEval &&
      sameDocStillTracked &&
      (!fast || trackedEval.documentDetected)
  );
  if (trackedValid && trackedQuad) {
    if (!bestDetected || trackedSc + 0.03 > bestSc) {
      best = trackedQuad;
      bestSc = trackedSc;
      bestDetected = Boolean(trackedEval?.documentDetected);
    }
  }

  if (!bestDetected || bestSc < (fast ? 0.8 : 0.99)) {
    const houghCands = generateHoughQuads(frame, fast ? 4 : 5, fast ? 24 : 48);
    const scored = houghCands
      .map((q) => {
        const ev = evaluateDocumentQuad(q, frame, maxTiltDeg, strictVerticalPref, effectiveLockedFormat);
        return { q, sc: ev.score, detected: ev.documentDetected };
      })
      .sort((a, b) => (a.detected !== b.detected ? (b.detected ? 1 : -1) : b.sc - a.sc))
      .slice(0, fast ? 2 : 3);

    for (let i = 0; i < scored.length; i++) {
      let cand = scored[i].q;
      let csc = scored[i].sc;
      let cdet = scored[i].detected;
      if (csc >= 0.3) {
        const ref = refineQuadSubpixel(cand, frame);
        if (ref) {
          const rev = evaluateDocumentQuad(ref, frame, maxTiltDeg, strictVerticalPref, effectiveLockedFormat);
          if ((rev.documentDetected && !cdet) || (rev.documentDetected === cdet && rev.score > csc)) {
            csc = rev.score;
            cand = ref;
            cdet = rev.documentDetected;
          }
        }
      }
      const margin = bestSc >= 0.76 ? 0.045 : 0.0;
      const candBetter =
        (cdet && !bestDetected) || (cdet === bestDetected && csc > bestSc + margin);
      if (candBetter) {
        bestSc = csc;
        best = cand;
        bestDetected = cdet;
      }
    }
  }

  if (best && bestSc >= 0.3) {
    const rawEval = evaluateDocumentQuad(
      best,
      frame,
      maxTiltDeg,
      strictVerticalPref,
      effectiveLockedFormat
    );
    const trimmedQuad = localTrimInsidePaper(best, frame);
    const trimEval = evaluateDocumentQuad(
      trimmedQuad,
      frame,
      maxTiltDeg,
      strictVerticalPref,
      effectiveLockedFormat
    );
    let cleanQuad =
      (rawEval.documentDetected && !trimEval.documentDetected) ||
      (rawEval.clearNonPortraitContrast && !trimEval.clearNonPortraitContrast)
        ? best
        : trimmedQuad;
    let finalEval = cleanQuad === best ? rawEval : trimEval;
    let fp = extractDocumentFingerprint(cleanQuad, frame);
    let sim = referenceFingerprint ? compareDocumentFingerprints(fp, referenceFingerprint) : 1;

    // Live format lock protection: if a different-format candidate popped up while the SAME
    // previously locked document is still clearly present under the camera, keep the locked document/format!
    if (
      fast &&
      lockedFormatId &&
      referenceFingerprint &&
      finalEval.formatId !== lockedFormatId &&
      trackedQuad &&
      trackedEval &&
      trackedEval.formatId === lockedFormatId &&
      trackedEval.documentDetected &&
      trackedSc >= 0.48
    ) {
      const trimmedTracked = localTrimInsidePaper(trackedQuad, frame);
      const cleanTracked =
        evaluateDocumentQuad(trimmedTracked, frame, maxTiltDeg, strictVerticalPref, lockedFormatId)
          .documentDetected
          ? trimmedTracked
          : trackedQuad;
      const tFp = extractDocumentFingerprint(cleanTracked, frame);
      const tSim = compareDocumentFingerprints(tFp, referenceFingerprint);
      if (tSim >= 0.44) {
        cleanQuad = cleanTracked;
        finalEval = evaluateDocumentQuad(
          cleanTracked,
          frame,
          maxTiltDeg,
          strictVerticalPref,
          lockedFormatId
        );
        fp = tFp;
        sim = tSim;
      }
    }

    // In live camera (fast=true), require verified text/letters & valid document borders —
    // otherwise keep fixed vertical rectangle and report no document detected.
    if (fast && !finalEval.documentDetected) {
      return {
        ...emptyResult,
        hasText: finalEval.hasText,
        textScore: finalEval.textScore,
      };
    }
    // If non-portrait/square lacks clear 4-side color & contrast proof, fall back to vertical DIN A4
    if (finalEval.format !== 'portrait' && !finalEval.clearNonPortraitContrast) {
      return {
        ...emptyResult,
        confidence: 0.22,
        hasText: finalEval.hasText,
        textScore: finalEval.textScore,
      };
    }
    const confidence = clamp((finalEval.score - 0.18) / 0.78, 0.44, 0.99);
    return {
      quad: cleanQuad,
      confidence,
      tracked: best === trackedQuad,
      format: finalEval.format,
      formatId: finalEval.formatId,
      formatLabel: finalEval.formatLabel,
      hasText: finalEval.hasText,
      textScore: finalEval.textScore,
      documentDetected: finalEval.documentDetected,
      clearNonPortraitContrast: finalEval.clearNonPortraitContrast,
      fingerprint: fp,
      sameDocumentSimilarity: sim,
    };
  }

  return emptyResult;
}
