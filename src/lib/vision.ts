import { FilterMode, PageAdjustments, Point, Quad } from '../types/scanner';

/**
 * Clamp helper
 */
function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}


export {
  DOCUMENT_FORMAT_TEMPLATES,
  matchDocumentFormat,
  getDocumentFormatById,
  isAspectCompatibleWithFormat,
  compareDocumentFingerprints,
  blendDocumentFingerprints,
  orderQuadPoints,
  quadArea,
  isValidQuad,
  isRectangularDocumentQuad,
  getCenteredFallbackQuad,
  detectDocumentQuad,
} from './documentDetector';
export type {
  DocumentFormatId,
  DocumentFormatTemplate,
  DocumentTextAnalysis,
  DocumentFingerprint,
} from './documentDetector';

/**
 * Solve 8x8 linear system A * x = b using Gaussian elimination with partial pivoting
 */
function solveLinear8(A: number[][], b: number[]): number[] {
  const n = 8;
  const M = A.map((row, i) => [...row, b[i]]);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r][col]);
      if (v > maxVal) {
        maxVal = v;
        pivotRow = r;
      }
    }
    if (maxVal < 1e-10) {
      return [1, 0, 0, 0, 1, 0, 0, 0];
    }
    if (pivotRow !== col) {
      const tmp = M[col];
      M[col] = M[pivotRow];
      M[pivotRow] = tmp;
    }

    const pivot = M[col][col];
    for (let c = col; c <= n; c++) M[col][c] /= pivot;

    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      for (let c = col; c <= n; c++) {
        M[r][c] -= factor * M[col][c];
      }
    }
  }

  return M.map((row) => row[n]);
}

/**
 * Compute projective homography matrix mapping dstQuad -> srcQuad
 */
function computeHomography(
  dst: [Point, Point, Point, Point],
  src: [Point, Point, Point, Point]
): number[] {
  const A: number[][] = [];
  const b: number[] = [];

  for (let i = 0; i < 4; i++) {
    const x = dst[i].x;
    const y = dst[i].y;
    const u = src[i].x;
    const v = src[i].y;

    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }

  const h = solveLinear8(A, b);
  return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
}

/**
 * Rotate an image onto a canvas (0, 90, 180, 270 deg)
 */
export function drawRotatedImage(
  img: HTMLImageElement,
  rotation: 0 | 90 | 180 | 270
): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  const swapped = rotation === 90 || rotation === 270;
  canvas.width = swapped ? img.naturalHeight || img.height : img.naturalWidth || img.width;
  canvas.height = swapped ? img.naturalWidth || img.width : img.naturalHeight || img.height;
  const ctx = canvas.getContext('2d')!;
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((rotation * Math.PI) / 180);
  ctx.drawImage(
    img,
    -(img.naturalWidth || img.width) / 2,
    -(img.naturalHeight || img.height) / 2
  );
  return canvas;
}

/**
 * Load an HTMLImageElement from a data URL
 */
export function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = (err) => reject(err);
    img.src = dataUrl;
  });
}

/**
 * Fast integral image computation for local adaptive document enhancement
 */
function buildIntegralImage(gray: Float32Array, w: number, h: number): Float64Array {
  const integral = new Float64Array((w + 1) * (h + 1));
  const stride = w + 1;
  for (let y = 1; y <= h; y++) {
    let rowSum = 0;
    const srcRow = (y - 1) * w;
    const dstRow = y * stride;
    const prevRow = (y - 1) * stride;
    for (let x = 1; x <= w; x++) {
      rowSum += gray[srcRow + (x - 1)];
      integral[dstRow + x] = integral[prevRow + x] + rowSum;
    }
  }
  return integral;
}

function getBoxMean(
  integral: Float64Array,
  w: number,
  h: number,
  x: number,
  y: number,
  radius: number
): number {
  const x0 = Math.max(0, x - radius);
  const y0 = Math.max(0, y - radius);
  const x1 = Math.min(w - 1, x + radius);
  const y1 = Math.min(h - 1, y + radius);
  const stride = w + 1;
  const sum =
    integral[(y1 + 1) * stride + (x1 + 1)] -
    integral[y0 * stride + (x1 + 1)] -
    integral[(y1 + 1) * stride + x0] +
    integral[y0 * stride + x0];
  return sum / ((x1 - x0 + 1) * (y1 - y0 + 1));
}

/**
 * Crease-proof, zero-speckle Monochrome (B/W) document binarization engine.
 * Anchored to the same illumination-flattening model as Color Mágico, then combines:
 *  1. Magic-style large-radius background illumination normalization (`magicLum`)
 *  2. Fast separable [1, 2, 1] noise suppression (`smoothLum`) to kill ISO sensor grain
 *  3. Dual-criterion ink classification:
 *     - Absolute deep-ink core (preserves bold headers, logos, solid blocks)
 *     - 4-axis bilateral valley stroke detector (requires brighter paper on BOTH sides
 *       of a stroke, making step-edge paper folds and gradual V-creases return ~0!)
 *  4. Hop-bounded hysteresis growing (recovers crisp letter edges & faint strokes without
 *     leaking into adjacent fold shadows)
 *  5. Connected-component speckle, dot-cloud, and low-contrast longitudinal crease cleanup.
 */
function applyCleanBwFilter(
  data: Uint8ClampedArray,
  gray: Float32Array,
  w: number,
  h: number,
  adjustments: PageAdjustments
): void {
  const total = w * h;
  if (total === 0) return;

  const minDim = Math.min(w, h);
  const detailStrength = adjustments.detail / 100;
  const brightShift = adjustments.brightness * 0.9;
  const contrastShift = adjustments.contrast * 0.35;
  const detailBoost = (detailStrength - 0.3) * 18;

  // 1. Magic-Color-reference illumination normalization
  const integral = buildIntegralImage(gray, w, h);
  const bgRadius = Math.max(18, Math.floor(minDim * 0.06));
  const magicLum = new Uint8Array(total);
  const gainQ = new Uint8Array(total); // quantized gain * 100 (100..215) to scale shadow noise floor

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const idx = row + x;
      const localBg = Math.max(70, getBoxMean(integral, w, h, x, y, bgRadius));
      const gain = Math.min(2.15, 246 / localBg);
      const norm = gray[idx] * gain;
      magicLum[idx] = norm >= 255 ? 255 : norm <= 0 ? 0 : norm | 0;
      gainQ[idx] = Math.round(gain * 100);
    }
  }

  // 2. Separable 3x3 Gaussian-like noise pre-filter [1, 2, 1]/4
  // Suppresses single-pixel camera sensor grain by ~64% while preserving fine 2px text strokes
  const tmpSmooth = new Uint8Array(total);
  const smoothLum = new Uint8Array(total);

  for (let y = 0; y < h; y++) {
    const row = y * w;
    tmpSmooth[row] = magicLum[row];
    for (let x = 1; x < w - 1; x++) {
      const i = row + x;
      tmpSmooth[i] = (magicLum[i - 1] + (magicLum[i] << 1) + magicLum[i + 1] + 2) >> 2;
    }
    if (w > 1) tmpSmooth[row + w - 1] = magicLum[row + w - 1];
  }

  for (let x = 0; x < w; x++) {
    smoothLum[x] = tmpSmooth[x];
    if (h > 1) smoothLum[(h - 1) * w + x] = tmpSmooth[(h - 1) * w + x];
  }
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    const prev = row - w;
    const next = row + w;
    for (let x = 0; x < w; x++) {
      smoothLum[row + x] = (tmpSmooth[prev + x] + (tmpSmooth[row + x] << 1) + tmpSmooth[next + x] + 2) >> 2;
    }
  }

  // 3. Dual-criterion ink classification (Strong Seed = 2, Weak Candidate = 1, Paper = 0)
  // Scale multi-tap bilateral valley distances to image resolution
  const d1 = Math.max(2, Math.round(minDim * 0.0025));
  const d2 = Math.max(5, Math.round(minDim * 0.0062));
  const d3 = Math.max(10, Math.round(minDim * 0.0125));
  const dg1 = Math.max(2, Math.round(d1 * 0.72));
  const dg2 = Math.max(4, Math.round(d2 * 0.72));
  const dg3 = Math.max(7, Math.round(d3 * 0.72));

  // Thresholds anchored to Color Mágico paper/ink separation + user sliders
  const whiteGate = clamp(202 - brightShift * 0.55 - contrastShift * 0.35 + detailBoost * 0.3, 165, 228);
  const darkCoreThresh = clamp(106 - brightShift * 0.75 - contrastShift * 0.35 + detailBoost * 0.45, 60, 152);
  const strongPaperCeiling = clamp(180 - brightShift * 0.65 - contrastShift * 0.3 + detailBoost * 0.35, 142, 206);
  const strongNearThresh = clamp(40 - brightShift * 0.4 - contrastShift * 0.2 - detailBoost * 0.4, 24, 66);
  const strongMidThresh = clamp(56 - brightShift * 0.45 - contrastShift * 0.25 - detailBoost * 0.45, 34, 84);
  const weakAbsThresh = clamp(150 - brightShift * 0.75 - contrastShift * 0.35 + detailBoost * 0.45, 102, 184);
  const weakNearThresh = clamp(24 - brightShift * 0.22 - contrastShift * 0.12 - detailBoost * 0.22, 16, 42);

  const inkMask = new Uint8Array(total);
  const nearValleyMap = new Uint8Array(total);
  const maxX = w - 1;
  const maxY = h - 1;

  for (let y = 0; y < h; y++) {
    const row = y * w;
    const ym1 = y > d1 ? y - d1 : 0;
    const ym2 = y > d2 ? y - d2 : 0;
    const ym3 = y > d3 ? y - d3 : 0;
    const yp1 = y + d1 <= maxY ? y + d1 : maxY;
    const yp2 = y + d2 <= maxY ? y + d2 : maxY;
    const yp3 = y + d3 <= maxY ? y + d3 : maxY;

    const rym1 = ym1 * w;
    const rym2 = ym2 * w;
    const rym3 = ym3 * w;
    const ryp1 = yp1 * w;
    const ryp2 = yp2 * w;
    const ryp3 = yp3 * w;

    const yd1m = (y > dg1 ? y - dg1 : 0) * w;
    const yd2m = (y > dg2 ? y - dg2 : 0) * w;
    const yd3m = (y > dg3 ? y - dg3 : 0) * w;
    const yd1p = (y + dg1 <= maxY ? y + dg1 : maxY) * w;
    const yd2p = (y + dg2 <= maxY ? y + dg2 : maxY) * w;
    const yd3p = (y + dg3 <= maxY ? y + dg3 : maxY) * w;

    for (let x = 0; x < w; x++) {
      const idx = row + x;
      const s = smoothLum[idx];

      // Fast skip: ~85-92% of document pixels are bright white paper
      if (s >= whiteGate) continue;

      // Gain-aware noise margin: high gain in deep book-spine/fold shadows amplifies ISO noise,
      // so raise the minimum contrast floor proportionally to gain above 1.15x.
      const gExcess = gainQ[idx] > 115 ? (gainQ[idx] - 115) * 0.22 : 0;

      // Criterion A: Deep dark ink core (bold headers, solid fills, black logos)
      if (s <= darkCoreThresh - 20) {
        inkMask[idx] = 2;
        nearValleyMap[idx] = 255;
        continue;
      }

      // Criterion B: 4-axis bilateral valley contrast (requires bright paper on BOTH sides)
      // Also measures tightV (at d1 only) vs nearV (at d1..d2):
      // - Step-edge paper folds yield ~0 on all axes because one side stays shaded.
      // - Smooth Gaussian V-creases yield tiny tightV / nearV (< 0.35), while crisp printed text,
      //   faded receipts, thin rules, and pencil strokes yield high tightV / nearV (> 0.50).
      const xm1 = x > d1 ? x - d1 : 0;
      const xm2 = x > d2 ? x - d2 : 0;
      const xm3 = x > d3 ? x - d3 : 0;
      const xp1 = x + d1 <= maxX ? x + d1 : maxX;
      const xp2 = x + d2 <= maxX ? x + d2 : maxX;
      const xp3 = x + d3 <= maxX ? x + d3 : maxX;

      // Horizontal axis
      const lTight = smoothLum[row + xm1];
      let lNear = lTight;
      let v = smoothLum[row + xm2];
      if (v > lNear) lNear = v;
      let lFull = lNear;
      v = smoothLum[row + xm3];
      if (v > lFull) lFull = v;

      const rTight = smoothLum[row + xp1];
      let rNear = rTight;
      v = smoothLum[row + xp2];
      if (v > rNear) rNear = v;
      let rFull = rNear;
      v = smoothLum[row + xp3];
      if (v > rFull) rFull = v;

      let tightV = (lTight < rTight ? lTight : rTight) - s;
      let nearV = (lNear < rNear ? lNear : rNear) - s;
      let fullV = (lFull < rFull ? lFull : rFull) - s;

      // Vertical axis
      const tTight = smoothLum[rym1 + x];
      let tNear = tTight;
      v = smoothLum[rym2 + x];
      if (v > tNear) tNear = v;
      let tFull = tNear;
      v = smoothLum[rym3 + x];
      if (v > tFull) tFull = v;

      const bTight = smoothLum[ryp1 + x];
      let bNear = bTight;
      v = smoothLum[ryp2 + x];
      if (v > bNear) bNear = v;
      let bFull = bNear;
      v = smoothLum[ryp3 + x];
      if (v > bFull) bFull = v;

      let curTight = (tTight < bTight ? tTight : bTight) - s;
      let curNear = (tNear < bNear ? tNear : bNear) - s;
      let curFull = (tFull < bFull ? tFull : bFull) - s;
      if (curTight > tightV) tightV = curTight;
      if (curNear > nearV) nearV = curNear;
      if (curFull > fullV) fullV = curFull;

      // Diagonal axes (45° and 135°)
      const xd1m = x > dg1 ? x - dg1 : 0;
      const xd2m = x > dg2 ? x - dg2 : 0;
      const xd3m = x > dg3 ? x - dg3 : 0;
      const xd1p = x + dg1 <= maxX ? x + dg1 : maxX;
      const xd2p = x + dg2 <= maxX ? x + dg2 : maxX;
      const xd3p = x + dg3 <= maxX ? x + dg3 : maxX;

      // Main diagonal (\)
      const tlTight = smoothLum[yd1m + xd1m];
      let tlNear = tlTight;
      v = smoothLum[yd2m + xd2m];
      if (v > tlNear) tlNear = v;
      let tlFull = tlNear;
      v = smoothLum[yd3m + xd3m];
      if (v > tlFull) tlFull = v;

      const brTight = smoothLum[yd1p + xd1p];
      let brNear = brTight;
      v = smoothLum[yd2p + xd2p];
      if (v > brNear) brNear = v;
      let brFull = brNear;
      v = smoothLum[yd3p + xd3p];
      if (v > brFull) brFull = v;

      curTight = (tlTight < brTight ? tlTight : brTight) - s;
      curNear = (tlNear < brNear ? tlNear : brNear) - s;
      curFull = (tlFull < brFull ? tlFull : brFull) - s;
      if (curTight > tightV) tightV = curTight;
      if (curNear > nearV) nearV = curNear;
      if (curFull > fullV) fullV = curFull;

      // Anti-diagonal (/)
      const trTight = smoothLum[yd1m + xd1p];
      let trNear = trTight;
      v = smoothLum[yd2m + xd2p];
      if (v > trNear) trNear = v;
      let trFull = trNear;
      v = smoothLum[yd3m + xd3p];
      if (v > trFull) trFull = v;

      const blTight = smoothLum[yd1p + xd1m];
      let blNear = blTight;
      v = smoothLum[yd2p + xd2m];
      if (v > blNear) blNear = v;
      let blFull = blNear;
      v = smoothLum[yd3p + xd3m];
      if (v > blFull) blFull = v;

      curTight = (trTight < blTight ? trTight : blTight) - s;
      curNear = (trNear < blNear ? trNear : blNear) - s;
      curFull = (trFull < blFull ? trFull : blFull) - s;
      if (curTight > tightV) tightV = curTight;
      if (curNear > nearV) nearV = curNear;
      if (curFull > fullV) fullV = curFull;

      nearValleyMap[idx] = tightV <= 0 ? 0 : tightV >= 255 ? 255 : tightV | 0;

      const effStrongNear = strongNearThresh + gExcess;
      const effStrongMid = strongMidThresh + gExcess * 1.15;
      const effWeakNear = weakNearThresh + gExcess * 0.7;

      // Sharpness check: real strokes rise sharply within d1; smooth V-creases rise slowly.
      const isCrispStroke = tightV >= effStrongNear * 0.58 && tightV >= nearV * 0.42;
      const m = magicLum[idx];

      if (
        // Moderately dark ink core verified by real bilateral valley (excludes flat dark shadows)
        (s <= darkCoreThresh && fullV >= 34 + gExcess) ||
        // Sharp stroke (normal text, 8pt micro-text, faded thermal receipts, pencil, thin rules)
        (s < strongPaperCeiling && nearV >= effStrongNear && fullV >= effStrongNear + 6 && isCrispStroke) ||
        // Thicker faded bold stroke (strong full valley + real inner sharpness)
        (s < darkCoreThresh + 26 && fullV >= effStrongMid && tightV >= effStrongNear * 0.48)
      ) {
        inkMask[idx] = 2; // Strong ink seed
      } else if (
        // Require raw magicLum to also be below paper ceiling so smoothLum never fattens 1px onto white paper,
        // while allowing nearV to recover full stroke width of faded receipts & pencil lines!
        m < strongPaperCeiling &&
        (
          (s < weakAbsThresh && fullV >= effWeakNear && (nearV >= effWeakNear * 0.7 || s <= darkCoreThresh + 14)) ||
          (s < strongPaperCeiling && nearV >= effWeakNear + 4 && fullV >= effWeakNear + 8)
        )
      ) {
        inkMask[idx] = 1; // Weak ink candidate (only survives if connected to Strong Seed)
      }
    }
  }

  // 4. Hop-bounded hysteresis grow: promote Weak (1) -> Strong (2) only when 8-connected
  // to a Strong Seed within maxHops steps (prevents any leakage into shadow gradients).
  const maxHops = Math.max(5, Math.round(minDim * 0.008));
  const hops = new Uint8Array(total);
  const queue = new Int32Array(total);
  let qHead = 0;
  let qTail = 0;

  for (let i = 0; i < total; i++) {
    if (inkMask[i] === 2) {
      queue[qTail++] = i;
    }
  }

  while (qHead < qTail) {
    const cur = queue[qHead++];
    const nextHop = hops[cur] + 1;
    if (nextHop > maxHops) continue;

    const cx = cur % w;
    const cy = (cur - cx) / w;
    const y0 = cy > 0 ? cy - 1 : 0;
    const y1 = cy < maxY ? cy + 1 : maxY;
    const x0 = cx > 0 ? cx - 1 : 0;
    const x1 = cx < maxX ? cx + 1 : maxX;

    for (let ny = y0; ny <= y1; ny++) {
      const nRow = ny * w;
      for (let nx = x0; nx <= x1; nx++) {
        const nIdx = nRow + nx;
        if (inkMask[nIdx] === 1) {
          inkMask[nIdx] = 2;
          hops[nIdx] = nextHop;
          queue[qTail++] = nIdx;
        }
      }
    }
  }

  // Discard unreached Weak candidates
  for (let i = 0; i < total; i++) {
    if (inkMask[i] === 1) inkMask[i] = 0;
  }

  // 5. Connected-component speckle, dot-cloud & phantom crease-streak cleanup
  const resScale = Math.max(0.75, minDim / 1200);
  const microSpeckleMax = Math.max(2, Math.floor(resScale * resScale * 2.2));
  const weakDotMax = Math.max(6, Math.round(22 * resScale * resScale));
  const softBlotchMax = Math.max(40, Math.round(220 * resScale * resScale));
  const anchorMinArea = Math.max(10, Math.round(24 * resScale * resScale));
  const minStreakLen = Math.round(32 * resScale);
  const deepInkLimit = darkCoreThresh + 6;

  // Coarse spatial grid to track confident text anchors for dot-cloud discrimination
  const tileSize = Math.max(36, Math.round(minDim * 0.048));
  const tilesX = Math.ceil(w / tileSize);
  const tilesY = Math.ceil(h / tileSize);
  const anchorGrid = new Uint8Array(tilesX * tilesY);

  // Store small borderline components (seed pixel + center tile) for second-pass context check
  const borderlineSeeds: number[] = [];
  const borderlineTiles: number[] = [];

  // inkMask states during CC pass: 2 = unvisited ink, 3 = kept ink, 4 = deleted noise, 5 = borderline dot
  const stack = new Int32Array(total);
  const compPixels = queue; // reuse already-allocated Int32Array

  for (let start = 0; start < total; start++) {
    if (inkMask[start] !== 2) continue;

    let sTop = 0;
    let cLen = 0;
    stack[sTop++] = start;
    inkMask[start] = 3;

    let minX = start % w;
    let maxCX = minX;
    let minY = (start - minX) / w;
    let maxCY = minY;
    let minSmooth = 255;
    let sumSmooth = 0;
    let deepCount = 0;
    let peakTight = 0;

    while (sTop > 0) {
      const cur = stack[--sTop];
      compPixels[cLen++] = cur;

      const sVal = smoothLum[cur];
      if (sVal < minSmooth) minSmooth = sVal;
      sumSmooth += sVal;
      if (sVal <= deepInkLimit) deepCount++;
      const tv = nearValleyMap[cur];
      if (tv > peakTight) peakTight = tv;

      const cx = cur % w;
      const cy = (cur - cx) / w;
      if (cx < minX) minX = cx;
      if (cx > maxCX) maxCX = cx;
      if (cy < minY) minY = cy;
      if (cy > maxCY) maxCY = cy;

      const y0 = cy > 0 ? cy - 1 : 0;
      const y1 = cy < maxY ? cy + 1 : maxY;
      const x0 = cx > 0 ? cx - 1 : 0;
      const x1 = cx < maxX ? cx + 1 : maxX;

      for (let ny = y0; ny <= y1; ny++) {
        const nRow = ny * w;
        for (let nx = x0; nx <= x1; nx++) {
          const nIdx = nRow + nx;
          if (inkMask[nIdx] === 2) {
            inkMask[nIdx] = 3;
            stack[sTop++] = nIdx;
          }
        }
      }
    }

    const meanSmooth = sumSmooth / cLen;
    const compW = maxCX - minX + 1;
    const compH = maxCY - minY + 1;
    const longSide = compW > compH ? compW : compH;
    const shortSide = compW < compH ? compW : compH;

    let dropComponent = false;

    // Rule 1: Isolated micro-speckles (1-3px sensor pepper dots)
    if (cLen <= microSpeckleMax && minSmooth > darkCoreThresh - 16) {
      dropComponent = true;
    }
    // Rule 2: Weak noise dots / blurry V-crease shadow blotches (real printed text & pencil have high peakTight)
    else if (
      cLen <= softBlotchMax &&
      deepCount / cLen < 0.12 &&
      meanSmooth > 120 &&
      peakTight < strongNearThresh + 20
    ) {
      dropComponent = true;
    }
    // Rule 3: Shallow longitudinal phantom crease streaks (not real dark rules/lines)
    else if (
      longSide >= minStreakLen &&
      longSide / Math.max(1, shortSide) >= 3.5 &&
      deepCount / cLen < 0.14 &&
      meanSmooth > 122 &&
      peakTight < strongNearThresh + 22
    ) {
      dropComponent = true;
    }

    if (dropComponent) {
      for (let k = 0; k < cLen; k++) {
        inkMask[compPixels[k]] = 4;
      }
      continue;
    }

    // Mark confident text/line components as spatial anchors in their 3x3 tile neighborhood
    const isConfidentAnchor =
      (cLen >= anchorMinArea && (deepCount >= 4 || meanSmooth < darkCoreThresh + 24 || peakTight >= strongNearThresh + 28)) ||
      (deepCount >= Math.max(4, cLen * 0.45) && cLen >= 6);

    if (isConfidentAnchor) {
      const tx0 = Math.max(0, Math.floor(minX / tileSize) - 1);
      const tx1 = Math.min(tilesX - 1, Math.floor(maxCX / tileSize) + 1);
      const ty0 = Math.max(0, Math.floor(minY / tileSize) - 1);
      const ty1 = Math.min(tilesY - 1, Math.floor(maxCY / tileSize) + 1);
      for (let ty = ty0; ty <= ty1; ty++) {
        const tRow = ty * tilesX;
        for (let tx = tx0; tx <= tx1; tx++) {
          anchorGrid[tRow + tx] = 1;
        }
      }
    } else if (cLen <= weakDotMax * 2 && minSmooth > darkCoreThresh - 24 && peakTight < strongNearThresh + 36) {
      // Borderline small dot (could be a faded period/accent near text OR an isolated fold-noise dot)
      const cxMid = (minX + maxCX) >> 1;
      const cyMid = (minY + maxCY) >> 1;
      const tileIdx = Math.floor(cyMid / tileSize) * tilesX + Math.floor(cxMid / tileSize);
      for (let k = 0; k < cLen; k++) {
        inkMask[compPixels[k]] = 5;
      }
      borderlineSeeds.push(start);
      borderlineTiles.push(tileIdx);
    }
  }

  // Rule 4: Spatial context dot-cloud cleaner
  // Borderline small dots keep ONLY if adjacent to real text anchors; isolated fold dots are wiped!
  for (let b = 0; b < borderlineSeeds.length; b++) {
    const keep = anchorGrid[borderlineTiles[b]] === 1;
    const targetVal = keep ? 3 : 4;
    let sTop = 0;
    const seed = borderlineSeeds[b];
    if (inkMask[seed] !== 5) continue;
    stack[sTop++] = seed;
    inkMask[seed] = targetVal;
    while (sTop > 0) {
      const cur = stack[--sTop];
      const cx = cur % w;
      const cy = (cur - cx) / w;
      const y0 = cy > 0 ? cy - 1 : 0;
      const y1 = cy < maxY ? cy + 1 : maxY;
      const x0 = cx > 0 ? cx - 1 : 0;
      const x1 = cx < maxX ? cx + 1 : maxX;
      for (let ny = y0; ny <= y1; ny++) {
        const nRow = ny * w;
        for (let nx = x0; nx <= x1; nx++) {
          const nIdx = nRow + nx;
          if (inkMask[nIdx] === 5) {
            inkMask[nIdx] = targetVal;
            stack[sTop++] = nIdx;
          }
        }
      }
    }
  }

  // 6. Write crisp pure #000000 ink on 100% pure #FFFFFF paper
  for (let i = 0, p = 0; i < total; i++, p += 4) {
    const out = inkMask[i] === 3 ? 0 : 255;
    data[p] = out;
    data[p + 1] = out;
    data[p + 2] = out;
  }
}

/**
 * Apply CamScanner-grade enhancement filter & user adjustments to ImageData in place
 */
export function applyDocumentFilter(
  imageData: ImageData,
  filter: FilterMode,
  adjustments: PageAdjustments
): void {
  const { data, width: w, height: h } = imageData;
  const total = w * h;

  const brightOffset = adjustments.brightness * 1.4;
  const contrastFactor = Math.pow((adjustments.contrast + 100) / 100, 1.35);
  const detailStrength = adjustments.detail / 100;

  // Compute luminance array when needed
  const gray = new Float32Array(total);
  for (let i = 0, p = 0; i < total; i++, p += 4) {
    gray[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
  }

  if (filter === 'bw') {
    applyCleanBwFilter(data, gray, w, h, adjustments);
    return;
  }

  if (filter === 'magic') {
    // Magic Color: strong illumination normalization + clean pure-white paper + pure #000000 black ink + zero purple fringing
    const integral = buildIntegralImage(gray, w, h);
    const radius = Math.max(18, Math.floor(Math.min(w, h) * 0.06));
    const c = 1.18 * contrastFactor;
    const satBoost = 1.25 + detailStrength * 0.2;

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = y * w + x;
        const p = idx * 4;
        const localBg = Math.max(70, getBoxMean(integral, w, h, x, y, radius));
        const gain = Math.min(2.15, 246 / localBg);

        let r = data[p] * gain;
        let g = data[p + 1] * gain;
        let b = data[p + 2] * gain;

        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
        const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
        const chroma = maxC - minC;
        const sat = maxC > 1 ? chroma / maxC : 0;
        // Purple/lilac/magenta lateral chromatic aberration signature (R & B both higher than G)
        const purpleExcess = (r < b ? r : b) - g;

        if (lum > 205 && chroma < 68) {
          const whiten = clamp((lum - 205) / 50, 0, 1);
          r = r + (255 - r) * whiten * 0.85;
          g = g + (255 - g) * whiten * 0.85;
          b = b + (255 - b) * whiten * 0.85;
          // Also neutralize subtle tinted paper / chromatic fringe near pure white
          if (chroma < 32 || (purpleExcess > 3 && chroma < 56)) {
            const wLum = 0.299 * r + 0.587 * g + 0.114 * b;
            r = wLum;
            g = wLum;
            b = wLum;
          }
        } else {
          // Detect neutral black text & chromatic aberration fringes (especially lilac/purple edges)
          // while preserving genuinely saturated colored ink, stamps, and highlights.
          const isPurpleFringe = purpleExcess > 3 && chroma < 78 && sat < 0.48;
          const isDarkBlackInk = lum < 105 && chroma < 48 && sat < 0.44;
          const isNeutralEdge = chroma < 28 || (chroma < 44 && sat < 0.25);

          if (isDarkBlackInk || isNeutralEdge || isPurpleFringe) {
            r = lum;
            g = lum;
            b = lum;
          } else {
            // Smooth transition between neutral ink and vivid colored ink so colored logos stay natural
            const colorWeight = clamp((chroma - 28) / 28, 0, 1);
            const effectiveBoost = 1 + (satBoost - 1) * colorWeight;
            r = lum + (r - lum) * effectiveBoost;
            g = lum + (g - lum) * effectiveBoost;
            b = lum + (b - lum) * effectiveBoost;
          }
        }

        // Apply crisp contrast + user adjustments
        r = (r - 128) * c + 128 + brightOffset;
        g = (g - 128) * c + 128 + brightOffset;
        b = (b - 128) * c + 128 + brightOffset;

        // Crush neutral dark text ink to true pure #000000 black with smooth anti-aliased gray edges
        const outMax = r > g ? (r > b ? r : b) : g > b ? g : b;
        const outMin = r < g ? (r < b ? r : b) : g < b ? g : b;
        if (outMax - outMin <= 10) {
          const outLum = 0.299 * r + 0.587 * g + 0.114 * b;
          if (outLum <= 54) {
            r = 0;
            g = 0;
            b = 0;
          } else if (outLum < 108) {
            const t = (outLum - 54) / 54;
            const crushed = Math.pow(t, 1.35) * 108;
            r = crushed;
            g = crushed;
            b = crushed;
          }
        }

        data[p] = clampByte(r);
        data[p + 1] = clampByte(g);
        data[p + 2] = clampByte(b);
      }
    }
  } else if (filter === 'grayscale') {
    // Auto-level percentile stretch
    const hist = new Uint32Array(256);
    for (let i = 0; i < total; i++) hist[clampByte(gray[i])]++;
    let lo = 0;
    let hi = 255;
    let acc = 0;
    const loTarget = total * 0.015;
    const hiTarget = total * 0.965;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= loTarget && lo === 0) lo = v;
      if (acc >= hiTarget) {
        hi = v;
        break;
      }
    }
    const span = Math.max(25, hi - lo);
    const c = 1.12 * contrastFactor;

    for (let i = 0, p = 0; i < total; i++, p += 4) {
      const stretched = ((gray[i] - lo) / span) * 255;
      const out = clampByte((stretched - 128) * c + 128 + brightOffset);
      data[p] = out;
      data[p + 1] = out;
      data[p + 2] = out;
    }
  } else if (filter === 'lighten') {
    // Soft shadow removal + bright paper without aggressive ink contrast
    const integral = buildIntegralImage(gray, w, h);
    const radius = Math.max(20, Math.floor(Math.min(w, h) * 0.065));
    const c = 1.06 * contrastFactor;

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = y * w + x;
        const p = idx * 4;
        const localBg = Math.max(80, getBoxMean(integral, w, h, x, y, radius));
        const gain = Math.min(1.65, 238 / localBg);
        let r = (data[p] * gain - 128) * c + 128 + brightOffset + 6;
        let g = (data[p + 1] * gain - 128) * c + 128 + brightOffset + 6;
        let b = (data[p + 2] * gain - 128) * c + 128 + brightOffset + 6;

        const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
        const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
        const chroma = maxC - minC;
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const purpleExcess = (r < b ? r : b) - g;
        if ((lum < 95 && chroma < 42) || (purpleExcess > 4 && chroma < 62 && lum < 210)) {
          const out = lum <= 56 ? 0 : lum;
          r = out;
          g = out;
          b = out;
        }

        data[p] = clampByte(r);
        data[p + 1] = clampByte(g);
        data[p + 2] = clampByte(b);
      }
    }
  } else {
    // Original + optional user brightness/contrast
    if (adjustments.brightness !== 0 || adjustments.contrast !== 0) {
      for (let i = 0, p = 0; i < total; i++, p += 4) {
        data[p] = clampByte((data[p] - 128) * contrastFactor + 128 + brightOffset);
        data[p + 1] = clampByte((data[p + 1] - 128) * contrastFactor + 128 + brightOffset);
        data[p + 2] = clampByte((data[p + 2] - 128) * contrastFactor + 128 + brightOffset);
      }
    }
  }

  // Edge-aware chromatic aberration defringing around black text (magic & lighten):
  // Any chromatic fringe pixel sandwiched directly between neutral black ink and neutral white paper
  // is neutralized to clean grayscale/black, eliminating purple/lilac & cyan halos at high zoom
  // while leaving colored text, stamps, logos, and yellow highlights completely untouched.
  if (filter === 'magic' || filter === 'lighten') {
    const cls = new Uint8Array(total); // 1 = neutral black ink, 2 = neutral white paper
    for (let i = 0, p = 0; i < total; i++, p += 4) {
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];
      const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
      const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
      const chroma = maxC - minC;
      if (chroma <= 22) {
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        if (lum <= 72) cls[i] = 1;
        else if (lum >= 195) cls[i] = 2;
      }
    }

    for (let y = 2; y < h - 2; y++) {
      const row = y * w;
      for (let x = 2; x < w - 2; x++) {
        const idx = row + x;
        const p = idx * 4;
        const r = data[p];
        const g = data[p + 1];
        const b = data[p + 2];
        const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
        const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
        const chroma = maxC - minC;
        if (chroma <= 4) continue;

        // Check +/-2px neighborhood for BOTH neutral black ink AND neutral white paper
        let nearBlack = false;
        let nearWhite = false;
        for (let dy = -2; dy <= 2 && !(nearBlack && nearWhite); dy++) {
          const nRow = (y + dy) * w;
          for (let dx = -2; dx <= 2; dx++) {
            const cFlag = cls[nRow + x + dx];
            if (cFlag === 1) nearBlack = true;
            else if (cFlag === 2) nearWhite = true;
            if (nearBlack && nearWhite) break;
          }
        }

        if (nearBlack && nearWhite) {
          const lum = 0.299 * r + 0.587 * g + 0.114 * b;
          const neutral = lum <= 52 ? 0 : clampByte(lum);
          data[p] = neutral;
          data[p + 1] = neutral;
          data[p + 2] = neutral;
        }
      }
    }
  }

  // Luminance-only crisp unsharp mask for text clarity (magic, grayscale, lighten):
  // Sharpening luminance instead of independent RGB prevents amplifying chromatic aberration fringes.
  if (filter !== 'original' && detailStrength > 0.08) {
    const amount = detailStrength * 0.65;
    const lumBuf = new Float32Array(total);
    for (let i = 0, p = 0; i < total; i++, p += 4) {
      lumBuf[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
    }

    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const idx = row + x;
        const blur =
          (lumBuf[idx - w] + lumBuf[idx + w] + lumBuf[idx - 1] + lumBuf[idx + 1]) * 0.25;
        const delta = (lumBuf[idx] - blur) * amount;
        if (delta > -0.5 && delta < 0.5) continue;
        const p = idx * 4;
        const nr = clampByte(data[p] + delta);
        const ng = clampByte(data[p + 1] + delta);
        const nb = clampByte(data[p + 2] + delta);
        // Keep pure black neutral pixels locked at pure black (#000000)
        if (nr === ng && ng === nb && nr <= 38) {
          data[p] = 0;
          data[p + 1] = 0;
          data[p + 2] = 0;
        } else {
          data[p] = nr;
          data[p + 1] = ng;
          data[p + 2] = nb;
        }
      }
    }
  }
}

/**
 * Renders the perspective-unwarped and filtered page directly onto a Canvas.
 * Supports either an exact targetMegapixels (e.g. 5, 8, 12 MP) for crisp zoomable PDFs
 * or a maxOutputSide cap for fast interactive previews.
 */
export async function renderScannedCanvas(params: {
  originalDataUrl: string;
  quad: Quad;
  rotation: 0 | 90 | 180 | 270;
  filter: FilterMode;
  adjustments: PageAdjustments;
  maxOutputSide?: number;
  targetMegapixels?: number;
}): Promise<{
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
}> {
  const {
    originalDataUrl,
    quad,
    rotation,
    filter,
    adjustments,
    maxOutputSide = 2400,
    targetMegapixels,
  } = params;

  const img = await loadImage(originalDataUrl);
  const rotatedCanvas = drawRotatedImage(img, rotation);
  const srcW = rotatedCanvas.width;
  const srcH = rotatedCanvas.height;
  const srcCtx = rotatedCanvas.getContext('2d', { willReadFrequently: true })!;
  const srcData = srcCtx.getImageData(0, 0, srcW, srcH).data;

  // Source quadrilateral in pixel coordinates
  const [tl, tr, br, bl] = quad;
  const sTL = { x: tl.x * srcW, y: tl.y * srcH };
  const sTR = { x: tr.x * srcW, y: tr.y * srcH };
  const sBR = { x: br.x * srcW, y: br.y * srcH };
  const sBL = { x: bl.x * srcW, y: bl.y * srcH };

  // Estimate natural aspect ratio from top/bottom and left/right edge lengths
  const topW = Math.hypot(sTR.x - sTL.x, sTR.y - sTL.y);
  const botW = Math.hypot(sBR.x - sBL.x, sBR.y - sBL.y);
  const leftH = Math.hypot(sBL.x - sTL.x, sBL.y - sTL.y);
  const rightH = Math.hypot(sBR.x - sTR.x, sBR.y - sTR.y);

  let dstW = Math.max(120, Math.round(Math.max(topW, botW)));
  let dstH = Math.max(120, Math.round(Math.max(leftH, rightH)));

  if (targetMegapixels && targetMegapixels > 0) {
    const ratio = dstW / dstH;
    const targetPixels = targetMegapixels * 1_000_000;
    dstW = Math.max(120, Math.round(Math.sqrt(targetPixels * ratio)));
    dstH = Math.max(120, Math.round(Math.sqrt(targetPixels / ratio)));
    // Keep within safe mobile browser canvas dimension limits
    const maxSafeSide = 4600;
    if (Math.max(dstW, dstH) > maxSafeSide) {
      const clampScale = maxSafeSide / Math.max(dstW, dstH);
      dstW = Math.round(dstW * clampScale);
      dstH = Math.round(dstH * clampScale);
    }
  } else {
    const scale = Math.min(1, maxOutputSide / Math.max(dstW, dstH));
    dstW = Math.max(120, Math.round(dstW * scale));
    dstH = Math.max(120, Math.round(dstH * scale));
  }

  const H = computeHomography(
    [
      { x: 0, y: 0 },
      { x: dstW - 1, y: 0 },
      { x: dstW - 1, y: dstH - 1 },
      { x: 0, y: dstH - 1 },
    ],
    [sTL, sTR, sBR, sBL]
  );

  const outCanvas = document.createElement('canvas');
  outCanvas.width = dstW;
  outCanvas.height = dstH;
  const outCtx = outCanvas.getContext('2d', { willReadFrequently: true })!;
  const outImageData = outCtx.createImageData(dstW, dstH);
  const dstData = outImageData.data;

  const h0 = H[0], h1 = H[1], h2 = H[2];
  const h3 = H[3], h4 = H[4], h5 = H[5];
  const h6 = H[6], h7 = H[7];

  const maxX = srcW - 1;
  const maxY = srcH - 1;

  for (let y = 0; y < dstH; y++) {
    const yRow = y * dstW;
    const numXBase = h1 * y + h2;
    const numYBase = h4 * y + h5;
    const denBase = h7 * y + 1;

    for (let x = 0; x < dstW; x++) {
      const denom = h6 * x + denBase;
      const sx = clamp((h0 * x + numXBase) / denom, 0, maxX);
      const sy = clamp((h3 * x + numYBase) / denom, 0, maxY);

      const x0 = sx | 0;
      const y0 = sy | 0;
      const x1 = x0 < maxX ? x0 + 1 : maxX;
      const y1 = y0 < maxY ? y0 + 1 : maxY;
      const fx = sx - x0;
      const fy = sy - y0;
      const ifx = 1 - fx;
      const ify = 1 - fy;

      const w00 = ifx * ify;
      const w10 = fx * ify;
      const w01 = ifx * fy;
      const w11 = fx * fy;

      const p00 = (y0 * srcW + x0) * 4;
      const p10 = (y0 * srcW + x1) * 4;
      const p01 = (y1 * srcW + x0) * 4;
      const p11 = (y1 * srcW + x1) * 4;

      const dp = (yRow + x) * 4;
      dstData[dp] =
        srcData[p00] * w00 +
        srcData[p10] * w10 +
        srcData[p01] * w01 +
        srcData[p11] * w11;
      dstData[dp + 1] =
        srcData[p00 + 1] * w00 +
        srcData[p10 + 1] * w10 +
        srcData[p01 + 1] * w01 +
        srcData[p11 + 1] * w11;
      dstData[dp + 2] =
        srcData[p00 + 2] * w00 +
        srcData[p10 + 2] * w10 +
        srcData[p01 + 2] * w01 +
        srcData[p11 + 2] * w11;
      dstData[dp + 3] = 255;
    }
  }

  applyDocumentFilter(outImageData, filter, adjustments);
  outCtx.putImageData(outImageData, 0, 0);

  return {
    canvas: outCanvas,
    ctx: outCtx,
    width: dstW,
    height: dstH,
  };
}

/**
 * Full perspective unwarp + document filter pipeline.
 * Returns high-res processedDataUrl, thumbnailDataUrl, and output dimensions.
 */
export async function processScannedPage(params: {
  originalDataUrl: string;
  quad: Quad;
  rotation: 0 | 90 | 180 | 270;
  filter: FilterMode;
  adjustments: PageAdjustments;
  maxOutputSide?: number;
  targetMegapixels?: number;
  jpegQuality?: number;
}): Promise<{
  processedDataUrl: string;
  thumbnailDataUrl: string;
  width: number;
  height: number;
}> {
  const { canvas: outCanvas, width: dstW, height: dstH } = await renderScannedCanvas(params);
  const jpegQuality = params.jpegQuality ?? 0.92;

  const processedDataUrl =
    params.filter === 'bw'
      ? outCanvas.toDataURL('image/png')
      : outCanvas.toDataURL('image/jpeg', jpegQuality);

  // Create lightweight thumbnail for library grid & page filmstrip
  const thumbMax = 360;
  const tScale = Math.min(1, thumbMax / Math.max(dstW, dstH));
  const tCanvas = document.createElement('canvas');
  tCanvas.width = Math.max(80, Math.round(dstW * tScale));
  tCanvas.height = Math.max(80, Math.round(dstH * tScale));
  const tCtx = tCanvas.getContext('2d')!;
  tCtx.drawImage(outCanvas, 0, 0, tCanvas.width, tCanvas.height);
  const thumbnailDataUrl = tCanvas.toDataURL('image/jpeg', 0.78);

  return {
    processedDataUrl,
    thumbnailDataUrl,
    width: dstW,
    height: dstH,
  };
}

export type SampleDocumentVariant = 0 | 1 | 2 | 3 | 4 | 5 | 6;

/**
 * Generates an on-demand realistic tilted document capture on a dark wooden desk.
 * When highRes12Mp is true (default), renders natively at 3000x4000 (12 MP) using
 * crisp vector typography, micro-footnotes, blueprints, and high-density barcodes
 * so 12 MP PDF zoom clarity can be verified directly.
 */
export function createSampleCaptureDataUrl(
  variant: SampleDocumentVariant = 0,
  highRes12Mp = true
): string {
  const baseW = 1080;
  const baseH = 1440;
  const w = highRes12Mp ? 3000 : baseW;
  const h = highRes12Mp ? 4000 : baseH;
  const scaleX = w / baseW;
  const scaleY = h / baseH;

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  ctx.scale(scaleX, scaleY);

  // Dark walnut desk surface with subtle grain
  const bg = ctx.createLinearGradient(0, 0, baseW, baseH);
  bg.addColorStop(0, '#2c2520');
  bg.addColorStop(0.5, '#3b322b');
  bg.addColorStop(1, '#241e19');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, baseW, baseH);

  ctx.strokeStyle = 'rgba(255,255,255,0.025)';
  ctx.lineWidth = 2;
  for (let y = 0; y < baseH; y += 18) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.bezierCurveTo(baseW * 0.3, y + 6, baseW * 0.7, y - 6, baseW, y + 2);
    ctx.stroke();
  }

  // Render an offscreen high-resolution straight paper first, then draw slightly tilted onto desk
  const pw = 840;
  const ph = 1180;
  const paper = document.createElement('canvas');
  paper.width = Math.round(pw * scaleX);
  paper.height = Math.round(ph * scaleY);
  const pctx = paper.getContext('2d')!;
  pctx.scale(scaleX, scaleY);

  // Slightly warm paper with subtle uneven lighting shadow
  const pGrad = pctx.createLinearGradient(0, 0, pw, ph);
  pGrad.addColorStop(0, '#f9f7f2');
  pGrad.addColorStop(0.65, '#eeeae1');
  pGrad.addColorStop(1, '#dcd6ca');
  pctx.fillStyle = pGrad;
  pctx.fillRect(0, 0, pw, ph);

  if (variant === 0) {
    // Invoice / Factura
    pctx.fillStyle = '#0F9D7E';
    pctx.fillRect(54, 62, 732, 8);
    pctx.fillStyle = '#111827';
    pctx.font = 'bold 34px sans-serif';
    pctx.fillText('FACTURA COMERCIAL', 54, 132);
    pctx.fillStyle = '#4b5563';
    pctx.font = '20px monospace';
    pctx.fillText('N.° FAC-2026-0842   |   Fecha: 21/12/2026', 54, 172);
    pctx.fillText('Emisor: Estudio Norte S.L. — CIF B84920112', 54, 206);

    pctx.strokeStyle = '#cbd5e1';
    pctx.lineWidth = 2;
    pctx.beginPath();
    pctx.moveTo(54, 240);
    pctx.lineTo(786, 240);
    pctx.stroke();

    const rows = [
      ['Concepto', 'Cant.', 'Importe'],
      ['Consultoría técnica y auditoría', '12 h', '1.080,00 €'],
      ['Diseño de arquitectura documental', '1 ud', '640,00 €'],
      ['Digitalización y archivo certificado', '1 ud', '220,00 €'],
      ['Soporte mensual prioritario', '1 mes', '185,00 €'],
    ];

    rows.forEach((row, idx) => {
      const y = 300 + idx * 78;
      if (idx === 0) {
        pctx.fillStyle = '#e5e7eb';
        pctx.fillRect(54, y - 34, 732, 48);
        pctx.fillStyle = '#111827';
        pctx.font = 'bold 21px sans-serif';
      } else {
        pctx.fillStyle = '#1f2937';
        pctx.font = '21px sans-serif';
      }
      pctx.fillText(row[0], 68, y);
      pctx.fillText(row[1], 515, y);
      pctx.fillText(row[2], 625, y);
      pctx.strokeStyle = '#e2e8f0';
      pctx.beginPath();
      pctx.moveTo(54, y + 22);
      pctx.lineTo(786, y + 22);
      pctx.stroke();
    });

    pctx.fillStyle = '#111827';
    pctx.font = 'bold 26px sans-serif';
    pctx.fillText('BASE IMPONIBLE: 2.125,00 €', 380, 760);
    pctx.fillText('IVA (21%):        446,25 €', 380, 802);
    pctx.fillStyle = '#0B8268';
    pctx.font = 'bold 30px sans-serif';
    pctx.fillText('TOTAL A PAGAR: 2.571,25 €', 350, 865);

    pctx.strokeStyle = '#0F9D7E';
    pctx.lineWidth = 4;
    pctx.strokeRect(72, 920, 220, 74);
    pctx.fillStyle = '#0F9D7E';
    pctx.font = 'bold 24px sans-serif';
    pctx.fillText('VERIFICADO', 108, 966);

    pctx.fillStyle = '#475569';
    pctx.font = '11px sans-serif';
    pctx.fillText(
      'Nota legal (texto fino de prueba 12 MP): Inscrita en el Registro Mercantil de Madrid, Tomo 41820, Folio 112, Hoja M-740112. Pago por transferencia IBAN ES76 2100 0418 4012 3456 7891.',
      54,
      1118
    );
  } else if (variant === 1) {
    // Contract / Contrato
    pctx.fillStyle = '#111827';
    pctx.font = 'bold 30px serif';
    pctx.fillText('CONTRATO DE PRESTACIÓN DE SERVICIOS', 60, 110);
    const lines = [
      'CLÁUSULA PRIMERA — OBJETO DEL ACUERDO',
      'Las partes acuerdan la entrega de documentación técnica y gestión',
      'integral de expedientes en formato digital verificable.',
      '',
      'CLÁUSULA SEGUNDA — CONFIDENCIALIDAD',
      'Toda información escaneada, compilada o compartida mediante',
      'repositorio seguro permanecerá bajo custodia estricta del titular.',
      '',
      'CLÁUSULA TERCERA — VIGENCIA Y RENOVACIÓN',
      'El presente acuerdo entra en vigor desde la fecha de firma y tendrá',
      'una duración inicial de doce (12) meses renovables automáticamente.',
      '',
      'Y en prueba de conformidad, firman el presente documento por',
      'duplicado en el lugar y fecha indicados al pie.',
    ];
    lines.forEach((line, i) => {
      pctx.font = line.startsWith('CLÁUSULA') ? 'bold 21px sans-serif' : '20px serif';
      pctx.fillStyle = line.startsWith('CLÁUSULA') ? '#111827' : '#374151';
      pctx.fillText(line, 60, 185 + i * 46);
    });

    pctx.strokeStyle = '#334155';
    pctx.lineWidth = 2;
    pctx.beginPath();
    pctx.moveTo(75, 960);
    pctx.lineTo(330, 960);
    pctx.moveTo(470, 960);
    pctx.lineTo(725, 960);
    pctx.stroke();

    pctx.strokeStyle = '#1d4ed8';
    pctx.lineWidth = 3.5;
    pctx.beginPath();
    pctx.moveTo(100, 935);
    pctx.bezierCurveTo(140, 880, 170, 965, 210, 905);
    pctx.bezierCurveTo(235, 885, 255, 938, 285, 915);
    pctx.stroke();

    pctx.fillStyle = '#475569';
    pctx.font = '18px sans-serif';
    pctx.fillText('Firma Parte A', 145, 995);
    pctx.fillText('Firma Parte B', 540, 995);
  } else if (variant === 2) {
    // Lecture Notes / Apuntes
    pctx.strokeStyle = '#bfdbfe';
    pctx.lineWidth = 1.5;
    for (let y = 130; y < ph - 60; y += 46) {
      pctx.beginPath();
      pctx.moveTo(50, y);
      pctx.lineTo(pw - 50, y);
      pctx.stroke();
    }
    pctx.strokeStyle = '#fca5a5';
    pctx.beginPath();
    pctx.moveTo(118, 50);
    pctx.lineTo(118, ph - 50);
    pctx.stroke();

    pctx.fillStyle = '#1e3a8a';
    pctx.font = 'bold 30px sans-serif';
    pctx.fillText('Tema 4: Transformación Proyectiva', 135, 114);
    pctx.font = '22px sans-serif';
    pctx.fillStyle = '#1e293b';
    const notes = [
      '1. Matriz de homografía H (3x3) con 8 grados de libertad.',
      '2. Se requieren 4 pares de puntos no colineales (esquinas).',
      '3. Normalización adaptativa de luz elimina sombras de mesa.',
      '4. Interpolación bilineal mantiene bordes de texto nítidos.',
      '5. Compilación final en PDF multi-página a 12 MP.',
    ];
    notes.forEach((n, i) => pctx.fillText(n, 135, 208 + i * 92));

    pctx.strokeStyle = '#0F9D7E';
    pctx.lineWidth = 3;
    pctx.strokeRect(170, 740, 500, 250);
    pctx.fillStyle = '#0B8268';
    pctx.font = 'bold 21px monospace';
    pctx.fillText('[TL] -------------- [TR]', 255, 805);
    pctx.fillText('  |    H^-1 warp      | ', 255, 868);
    pctx.fillText('[BL] -------------- [BR]', 255, 932);
  } else if (variant === 3) {
    // NEW 12MP DOC #2, PAGE 1: Technical Blueprint & Fine Tolerance Table (ideal for B/W 12MP zoom test)
    pctx.strokeStyle = '#0f172a';
    pctx.lineWidth = 2.5;
    pctx.strokeRect(36, 36, pw - 72, ph - 72);
    pctx.lineWidth = 1;
    pctx.strokeRect(46, 46, pw - 92, ph - 92);

    // Subtle engineering grid in drawing zone
    pctx.strokeStyle = '#cbd5e1';
    pctx.lineWidth = 0.6;
    for (let x = 66; x <= pw - 66; x += 28) {
      pctx.beginPath();
      pctx.moveTo(x, 120);
      pctx.lineTo(x, 650);
      pctx.stroke();
    }
    for (let y = 120; y <= 650; y += 28) {
      pctx.beginPath();
      pctx.moveTo(66, y);
      pctx.lineTo(pw - 66, y);
      pctx.stroke();
    }

    pctx.fillStyle = '#0f172a';
    pctx.font = 'bold 24px monospace';
    pctx.fillText('PLANO DE FABRICACIÓN — BRIDA EJE-M42 (ESCALA 1:1)', 64, 92);

    // Mechanical flange drawing with precision concentric circles, bolt holes & dimension lines
    const cx = 310;
    const cy = 385;
    pctx.strokeStyle = '#0f172a';
    pctx.lineWidth = 2.5;
    pctx.beginPath();
    pctx.arc(cx, cy, 170, 0, Math.PI * 2);
    pctx.stroke();
    pctx.lineWidth = 1.8;
    pctx.beginPath();
    pctx.arc(cx, cy, 88, 0, Math.PI * 2);
    pctx.stroke();
    pctx.setLineDash([8, 5]);
    pctx.lineWidth = 1.2;
    pctx.beginPath();
    pctx.arc(cx, cy, 132, 0, Math.PI * 2);
    pctx.stroke();
    pctx.setLineDash([]);

    // 6 mounting holes
    for (let k = 0; k < 6; k++) {
      const ang = (k * Math.PI) / 3;
      const hx = cx + Math.cos(ang) * 132;
      const hy = cy + Math.sin(ang) * 132;
      pctx.lineWidth = 2;
      pctx.beginPath();
      pctx.arc(hx, hy, 18, 0, Math.PI * 2);
      pctx.stroke();
    }

    // Centerlines
    pctx.strokeStyle = '#334155';
    pctx.lineWidth = 1;
    pctx.setLineDash([14, 4, 3, 4]);
    pctx.beginPath();
    pctx.moveTo(cx - 205, cy);
    pctx.lineTo(cx + 205, cy);
    pctx.moveTo(cx, cy - 205);
    pctx.lineTo(cx, cy + 205);
    pctx.stroke();
    pctx.setLineDash([]);

    // Side cross-section view
    pctx.strokeStyle = '#0f172a';
    pctx.lineWidth = 2.4;
    pctx.strokeRect(560, 215, 76, 340);
    pctx.strokeRect(636, 297, 94, 176);
    // Cross-hatch lines
    pctx.lineWidth = 1;
    for (let hy = 225; hy < 550; hy += 14) {
      pctx.beginPath();
      pctx.moveTo(560, hy);
      pctx.lineTo(636, hy - 18);
      pctx.stroke();
    }

    // Precision callouts & fine dimensions
    pctx.fillStyle = '#0f172a';
    pctx.font = 'bold 14px monospace';
    pctx.fillText('Ø 140.00 ±0.02 mm', 110, 178);
    pctx.fillText('Ø 72.50 H7 (+0.030 / 0)', 110, 616);
    pctx.fillText('6× Ø 12.20 EQ. ESP.', 392, 198);
    pctx.fillText('24.00 ±0.05', 558, 195);
    pctx.fillText('32.50 ±0.03', 640, 282);
    pctx.fillText('Ra 0.8 µm', 648, 510);

    // Fine-print tolerances table
    pctx.fillStyle = '#e2e8f0';
    pctx.fillRect(64, 680, pw - 128, 34);
    pctx.strokeStyle = '#0f172a';
    pctx.lineWidth = 1.2;
    pctx.strokeRect(64, 680, pw - 128, 250);
    pctx.fillStyle = '#0f172a';
    pctx.font = 'bold 14px monospace';
    pctx.fillText('COTA', 80, 702);
    pctx.fillText('NOMINAL', 210, 702);
    pctx.fillText('TOLERANCIA ISO', 360, 702);
    pctx.fillText('INSPECCIÓN CMM', 560, 702);

    const specRows = [
      ['A-01', '140.00 mm', '±0.020 mm (IT6)', '100% Lote · Calibre P/NP'],
      ['A-02', '72.50 mm', '+0.030 / -0.000 (H7)', 'Micrómetro interno 3 pts'],
      ['B-01', '108.00 mm', '±0.015 mm PCD', 'Coordenadas ópticas 5µm'],
      ['B-02', '24.00 mm', '±0.050 mm', 'Paralelismo <= 0.012 mm'],
      ['C-01', 'Ra 0.8 µm', 'Máx. Rz 4.2 µm', 'Rugosímetro perfil 4 mm'],
      ['C-02', 'HRC 42-46', 'Templado inducción', 'Durómetro Rockwell C'],
    ];
    pctx.font = '13px monospace';
    specRows.forEach((r, idx) => {
      const ry = 740 + idx * 32;
      pctx.beginPath();
      pctx.moveTo(64, ry - 22);
      pctx.lineTo(pw - 64, ry - 22);
      pctx.stroke();
      pctx.fillText(r[0], 80, ry);
      pctx.fillText(r[1], 210, ry);
      pctx.fillText(r[2], 360, ry);
      pctx.fillText(r[3], 560, ry);
    });

    // Title block & tiny 9pt micro-notes (great 12MP zoom verification!)
    pctx.strokeRect(64, 955, pw - 128, 155);
    pctx.font = 'bold 13px monospace';
    pctx.fillText('MATERIAL: Acero aleado 42CrMo4 (1.7225)   |   REV: 04-B   |   CÓD: IND-2026-4290', 80, 984);
    pctx.font = '10px sans-serif';
    pctx.fillStyle = '#1e293b';
    pctx.fillText(
      '1. Eliminar aristas vivas y rebabas según ISO 13715 (-0.2 / -0.5). Superficies sin indicar: Ra 3.2 µm máximo.',
      80,
      1018
    );
    pctx.fillText(
      '2. Tratamiento térmico homogéneo antes de rectificado final de diámetro interior H7. Certificado EN 10204 3.1 obligatorio.',
      80,
      1042
    );
    pctx.fillText(
      '3. Texto micro-referencia 12 MP: Verificación de legibilidad al 400% de zoom en PDF monocromo de 1 bit sin pérdida.',
      80,
      1066
    );
    pctx.fillText(
      '4. Prohibida la reproducción parcial o total sin autorización escrita del Departamento de Ingeniería Mecánica.',
      80,
      1090
    );
  } else if (variant === 4) {
    // NEW 12MP DOC #2, PAGE 2: Quality Inspection Sheet & High-Density Barcode
    pctx.fillStyle = '#0f172a';
    pctx.fillRect(54, 58, pw - 108, 6);
    pctx.font = 'bold 28px sans-serif';
    pctx.fillText('CERTIFICADO DE INSPECCIÓN DE CALIDAD', 54, 112);
    pctx.font = '16px monospace';
    pctx.fillStyle = '#334155';
    pctx.fillText('LOTE: L-2026-9941-A   |   NORMA: ISO 9001:2015   |   MUESTRA: 25 UDS', 54, 148);

    const checks = [
      ['01', 'Verificación dimensional diámetro exterior (140.00 ±0.02)', '139.994 mm', 'APTO'],
      ['02', 'Verificación concentricidad eje principal respecto a A', '0.007 mm', 'APTO'],
      ['03', 'Control de dureza superficial Rockwell C (42-46 HRC)', '44.2 HRC', 'APTO'],
      ['04', 'Rugosidad media aritmética cara de apoyo (<= 0.8 µm)', '0.62 µm', 'APTO'],
      ['05', 'Ensayo no destructivo por partículas magnéticas', '0 fisuras', 'APTO'],
      ['06', 'Comprobación paso de roscas M12×1.75 calibre pasa/no-pasa', 'Conforme', 'APTO'],
      ['07', 'Control de planitud en mármol de verificación grado 0', '0.009 mm', 'APTO'],
      ['08', 'Espesor recubrimiento anticorrosión fosfatado', '11.4 µm', 'APTO'],
      ['09', 'Marcado láser de trazabilidad y número de serie', 'Legible 100%', 'APTO'],
      ['10', 'Embalaje individual con inhibidor VCI y ficha técnica', 'Sellado', 'APTO'],
    ];

    pctx.strokeStyle = '#94a3b8';
    pctx.lineWidth = 1.2;
    checks.forEach((row, idx) => {
      const y = 210 + idx * 62;
      if (idx % 2 === 0) {
        pctx.fillStyle = '#f1f5f9';
        pctx.fillRect(54, y - 28, pw - 108, 44);
      }
      pctx.fillStyle = '#0f172a';
      pctx.font = 'bold 14px monospace';
      pctx.fillText(row[0], 66, y);
      pctx.font = '14px sans-serif';
      pctx.fillText(row[1], 106, y);
      pctx.font = '14px monospace';
      pctx.fillText(row[2], 568, y);
      pctx.font = 'bold 14px monospace';
      pctx.fillText(row[3], 710, y);
      pctx.beginPath();
      pctx.moveTo(54, y + 16);
      pctx.lineTo(pw - 54, y + 16);
      pctx.stroke();
    });

    // High-density precision barcode (super clear at 12 MP!)
    pctx.fillStyle = '#0f172a';
    let bx = 74;
    for (let i = 0; i < 115; i++) {
      const barW = ((i * 7 + 3) % 4) + 1.5;
      const gapW = ((i * 5 + 1) % 3) + 1.8;
      pctx.fillRect(bx, 885, barW, 118);
      bx += barW + gapW;
      if (bx > 520) break;
    }
    pctx.font = '14px monospace';
    pctx.fillText('* 8437019 429018 20261221 009941 *', 88, 1026);

    // Stamp box
    pctx.strokeStyle = '#0f172a';
    pctx.lineWidth = 3;
    pctx.strokeRect(565, 892, 210, 110);
    pctx.font = 'bold 20px sans-serif';
    pctx.fillText('LIBERADO QA', 598, 942);
    pctx.font = '12px monospace';
    pctx.fillText('Inspector #408 · 21/12/2026', 580, 976);

    pctx.font = '10px monospace';
    pctx.fillStyle = '#475569';
    pctx.fillText(
      'DOC-QA-88412 | Hash verificación: 7f8c91a4b2e01947c552 | Impresión original de alta densidad para archivo digital 12 MP.',
      54,
      1112
    );
  } else if (variant === 5) {
    // NEW 12MP DOC #3, PAGE 1: Detailed Clinical Lab Report (ideal for Magic Color 12MP zoom test)
    pctx.fillStyle = '#0369a1';
    pctx.fillRect(50, 50, pw - 100, 10);
    pctx.fillStyle = '#0f172a';
    pctx.font = 'bold 28px sans-serif';
    pctx.fillText('CENTRO CLÍNICO METROPOLITANO', 54, 104);
    pctx.fillStyle = '#0369a1';
    pctx.font = 'bold 16px sans-serif';
    pctx.fillText('INFORME DE LABORATORIO DE ANÁLISIS CLÍNICOS', 54, 134);

    // Patient box
    pctx.strokeStyle = '#bae6fd';
    pctx.fillStyle = '#f0f9ff';
    pctx.lineWidth = 1.5;
    pctx.fillRect(54, 158, pw - 108, 86);
    pctx.strokeRect(54, 158, pw - 108, 86);
    pctx.fillStyle = '#0f172a';
    pctx.font = '14px monospace';
    pctx.fillText('Paciente: MARTÍNEZ LÓPEZ, CARLOS    NHC: 00482910', 72, 188);
    pctx.fillText('Fecha extracción: 20/12/2026 08:15   Petición: LAB-26-51042', 72, 214);
    pctx.fillText('Servicio solicitante: Medicina Interna   Muestra: Suero / Sangre EDTA', 72, 236);

    // Biomarkers table (12 rows with fine units & reference ranges)
    pctx.fillStyle = '#0c4a6e';
    pctx.fillRect(54, 268, pw - 108, 34);
    pctx.fillStyle = '#ffffff';
    pctx.font = 'bold 13px sans-serif';
    pctx.fillText('PARÁMETRO ANALÍTICO', 68, 290);
    pctx.fillText('RESULTADO', 385, 290);
    pctx.fillText('UNIDADES', 500, 290);
    pctx.fillText('VALORES DE REFERENCIA', 605, 290);

    const labs = [
      ['Glucosa basal (suero)', '91', 'mg/dL', '70 – 105', false],
      ['Hemoglobina glicosilada (HbA1c)', '5.3', '%', '4.0 – 5.6', false],
      ['Colesterol total', '214 *', 'mg/dL', '< 200', true],
      ['Colesterol HDL', '58', 'mg/dL', '> 40', false],
      ['Colesterol LDL (Friedewald)', '136 *', 'mg/dL', '< 130', true],
      ['Triglicéridos', '98', 'mg/dL', '< 150', false],
      ['Creatinina sérica', '0.94', 'mg/dL', '0.70 – 1.20', false],
      ['Filtrado glomerular (CKD-EPI)', '> 90', 'mL/min', '> 60', false],
      ['Transaminasa GOT (AST)', '23', 'U/L', '5 – 40', false],
      ['Transaminasa GPT (ALT)', '27', 'U/L', '5 – 41', false],
      ['TSH ultrasensible', '1.84', 'µUI/mL', '0.35 – 4.94', false],
      ['Vitamina D (25-OH)', '34.6', 'ng/mL', '30.0 – 100.0', false],
      ['Ferritina sérica', '118', 'ng/mL', '30 – 300', false],
      ['Hemoglobina (sangre total)', '15.1', 'g/dL', '13.5 – 17.5', false],
    ] as const;

    labs.forEach((r, idx) => {
      const y = 332 + idx * 44;
      if (idx % 2 === 1) {
        pctx.fillStyle = '#f8fafc';
        pctx.fillRect(54, y - 24, pw - 108, 38);
      }
      pctx.fillStyle = '#1e293b';
      pctx.font = '14px sans-serif';
      pctx.fillText(r[0], 68, y);
      pctx.fillStyle = r[4] ? '#b91c1c' : '#0f172a';
      pctx.font = r[4] ? 'bold 14px monospace' : '14px monospace';
      pctx.fillText(r[1], 392, y);
      pctx.fillStyle = '#475569';
      pctx.font = '13px monospace';
      pctx.fillText(r[2], 502, y);
      pctx.fillText(r[3], 612, y);
      pctx.strokeStyle = '#e2e8f0';
      pctx.lineWidth = 1;
      pctx.beginPath();
      pctx.moveTo(54, y + 14);
      pctx.lineTo(pw - 54, y + 14);
      pctx.stroke();
    });

    // Clinical validation footer & fine micro-print
    pctx.fillStyle = '#0f172a';
    pctx.font = 'bold 13px sans-serif';
    pctx.fillText('Validado electrónicamente por: Dra. Elena Serrano Ruiz · Col. 28/49210 (Bioquímica Clínica)', 54, 1004);
    pctx.fillStyle = '#475569';
    pctx.font = '10.5px sans-serif';
    pctx.fillText(
      'Nota metodológica: Determinaciones realizadas en analizador automatizado calibrado bajo programa externo SEQC-ML. Los resultados marcados con asterisco (*)',
      54,
      1040
    );
    pctx.fillText(
      'superan ligeramente el intervalo de referencia y deben interpretarse en el contexto clínico del paciente. Documento optimizado para archivo a 12 MP.',
      54,
      1060
    );
    pctx.strokeStyle = '#0F9D7E';
    pctx.lineWidth = 3;
    pctx.strokeRect(560, 1075, 224, 52);
    pctx.fillStyle = '#0F9D7E';
    pctx.font = 'bold 15px monospace';
    pctx.fillText('VALIDADO · LAB OK', 586, 1107);
  } else {
    // NEW 12MP DOC #3, PAGE 2: Medical Prescription & Dosage Schedule
    pctx.fillStyle = '#0369a1';
    pctx.fillRect(54, 54, 732, 8);
    pctx.fillStyle = '#0f172a';
    pctx.font = 'bold 28px sans-serif';
    pctx.fillText('HOJA DE TRATAMIENTO E INDICACIONES', 54, 112);
    pctx.fillStyle = '#475569';
    pctx.font = '15px monospace';
    pctx.fillText('Consulta: Medicina Interna  |  Fecha: 21/12/2026  |  Revisión: 6 meses', 54, 146);

    const blocks = [
      {
        title: '1. Pauta dietética y hábitos recomendados',
        lines: [
          '• Priorizar dieta mediterránea rica en fibra soluble, legumbres, frutos secos y aceite de oliva virgen extra.',
          '• Reducir grasas saturadas y azúcares añadidos; actividad aeróbica moderada 150 min/semana.',
        ],
      },
      {
        title: '2. Suplementación de mantenimiento',
        lines: [
          '• Colecalciferol (Vitamina D3) 1.000 UI — 1 cápsula al día con el desayuno durante los meses de invierno.',
          '• Omega-3 EPA/DHA purificado 1.000 mg — 1 cápsula con la comida principal.',
        ],
      },
      {
        title: '3. Plan de seguimiento y control analítico',
        lines: [
          '• Repetir perfil lipídico completo (Colesterol total, HDL, LDL, Triglicéridos) en junio de 2027.',
          '• Acudir en ayunas de 10 a 12 horas y traer este informe compilado en PDF para comparativa.',
        ],
      },
    ];

    let curY = 215;
    blocks.forEach((b) => {
      pctx.fillStyle = '#f8fafc';
      pctx.strokeStyle = '#cbd5e1';
      pctx.lineWidth = 1.4;
      pctx.fillRect(54, curY - 26, pw - 108, 152);
      pctx.strokeRect(54, curY - 26, pw - 108, 152);
      pctx.fillStyle = '#0c4a6e';
      pctx.font = 'bold 18px sans-serif';
      pctx.fillText(b.title, 74, curY + 6);
      pctx.fillStyle = '#1e293b';
      pctx.font = '14.5px sans-serif';
      b.lines.forEach((ln, li) => {
        pctx.fillText(ln, 74, curY + 46 + li * 34);
      });
      curY += 188;
    });

    // Signature & official clinic stamp
    pctx.strokeStyle = '#1d4ed8';
    pctx.lineWidth = 3;
    pctx.beginPath();
    pctx.moveTo(110, 930);
    pctx.bezierCurveTo(155, 860, 195, 955, 240, 892);
    pctx.bezierCurveTo(265, 868, 290, 932, 330, 900);
    pctx.stroke();

    pctx.strokeStyle = '#334155';
    pctx.lineWidth = 1.5;
    pctx.beginPath();
    pctx.moveTo(74, 962);
    pctx.lineTo(360, 962);
    pctx.stroke();
    pctx.fillStyle = '#334155';
    pctx.font = '14px sans-serif';
    pctx.fillText('Dr. Javier Morales Castro · N.º Col. 28/51904', 74, 988);

    pctx.strokeStyle = '#0369a1';
    pctx.lineWidth = 3;
    pctx.beginPath();
    pctx.arc(640, 930, 68, 0, Math.PI * 2);
    pctx.stroke();
    pctx.lineWidth = 1.2;
    pctx.beginPath();
    pctx.arc(640, 930, 58, 0, Math.PI * 2);
    pctx.stroke();
    pctx.fillStyle = '#0369a1';
    pctx.font = 'bold 13px monospace';
    pctx.fillText('CENTRO CLÍNICO', 585, 926);
    pctx.font = '11px monospace';
    pctx.fillText('SELLO OFICIAL', 595, 946);

    pctx.fillStyle = '#64748b';
    pctx.font = '10px sans-serif';
    pctx.fillText(
      'Aviso de privacidad RGPD (texto fino 12 MP): Los datos contenidos en este documento son confidenciales y de uso exclusivo del paciente.',
      54,
      1112
    );
  }

  // Perspective draw of high-res paper onto desk with slight realistic tilt & drop shadow
  ctx.save();
  ctx.translate(baseW * 0.5, baseH * 0.5);
  const angle = variant % 2 === 1 ? 0.042 : -0.038;
  ctx.rotate(angle);
  ctx.transform(1, 0.02, -0.025, 0.975, 0, 0);
  ctx.shadowColor = 'rgba(0,0,0,0.52)';
  ctx.shadowBlur = 40;
  ctx.shadowOffsetX = 10;
  ctx.shadowOffsetY = 20;
  ctx.drawImage(paper, -pw / 2, -ph / 2, pw, ph);
  ctx.restore();

  return canvas.toDataURL('image/jpeg', 0.93);
}

