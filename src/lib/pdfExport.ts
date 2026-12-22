import { jsPDF } from 'jspdf';
import { PdfExportOptions, PdfQuality, ScannedPage } from '../types/scanner';
import { renderScannedCanvas } from './vision';

export const PDF_QUALITY_PROFILES: Record<
  PdfQuality,
  {
    label: string;
    shortLabel: string;
    dpiText: string;
    megapixels: 5 | 8 | 12;
    dpiHint: string;
    jpegQuality: number;
    bwKbPerPage: number;
    colorKbPerPage: number;
  }
> = {
  '5mp': {
    label: 'Baja (~320 DPI)',
    shortLabel: 'Baja',
    dpiText: '~320 DPI',
    megapixels: 5,
    dpiHint: '~320 DPI en A4',
    jpegQuality: 0.78,
    bwKbPerPage: 95,
    colorKbPerPage: 340,
  },
  '8mp': {
    label: 'Media (~405 DPI)',
    shortLabel: 'Media',
    dpiText: '~405 DPI',
    megapixels: 8,
    dpiHint: '~405 DPI en A4',
    jpegQuality: 0.82,
    bwKbPerPage: 150,
    colorKbPerPage: 560,
  },
  '12mp': {
    label: 'Alta (~500 DPI)',
    shortLabel: 'Alta',
    dpiText: '~500 DPI',
    megapixels: 12,
    dpiHint: '~500 DPI en A4',
    jpegQuality: 0.85,
    bwKbPerPage: 215,
    colorKbPerPage: 880,
  },
};

const MARGIN_MM = {
  none: 0,
  narrow: 8,
  normal: 15,
};

// Precomputed CRC32 table for valid PNG chunks
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = (c >>> 8) ^ CRC_TABLE[(c ^ bytes[i]) & 0xff];
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crcVal = crc32(out.subarray(4, 8 + data.length));
  view.setUint32(8 + data.length, crcVal, false);
  return out;
}

async function zlibDeflate(raw: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') return null;
  try {
    const cs = new CompressionStream('deflate');
    const writer = cs.writable.getWriter();
    const copy = new Uint8Array(raw.byteLength);
    copy.set(raw);
    writer.write(copy);
    writer.close();
    const chunks: Uint8Array[] = [];
    const reader = cs.readable.getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
    const totalLen = chunks.reduce((sum, c) => sum + c.length, 0);
    const merged = new Uint8Array(totalLen);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.length;
    }
    return merged;
  } catch {
    return null;
  }
}

/**
 * Encodes a B/W canvas into a true lossless 1-bit Monochrome PNG
 * (/ColorSpace /DeviceGray, /BitsPerComponent 1 inside jsPDF):
 * razor-sharp text at 400% zoom with minimal file size (~60-180 KB per A4 page).
 */
async function encode1BitMonochromePng(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number
): Promise<Uint8Array | null> {
  const { data } = ctx.getImageData(0, 0, w, h);
  const rowBytes = Math.ceil(w / 8);
  const raw = new Uint8Array(h * (rowBytes + 1));

  for (let y = 0; y < h; y++) {
    const rowStart = y * (rowBytes + 1);
    raw[rowStart] = 0; // PNG filter type 0 (None)
    const pixelRow = y * w;
    for (let byteIdx = 0; byteIdx < rowBytes; byteIdx++) {
      let byte = 0;
      const baseX = byteIdx << 3;
      for (let bit = 0; bit < 8; bit++) {
        const x = baseX + bit;
        if (x < w) {
          const p = (pixelRow + x) * 4;
          const lum = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
          if (lum >= 155) {
            byte |= 1 << (7 - bit);
          }
        } else {
          byte |= 1 << (7 - bit);
        }
      }
      raw[rowStart + 1 + byteIdx] = byte;
    }
  }

  const deflated = await zlibDeflate(raw);
  if (!deflated) return null;

  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, w, false);
  view.setUint32(4, h, false);
  ihdr[8] = 1; // 1-bit monochrome depth
  ihdr[9] = 0; // Grayscale
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const cIHDR = makePngChunk('IHDR', ihdr);
  const cIDAT = makePngChunk('IDAT', deflated);
  const cIEND = makePngChunk('IEND', new Uint8Array(0));

  const png = new Uint8Array(sig.length + cIHDR.length + cIDAT.length + cIEND.length);
  let pos = 0;
  png.set(sig, pos);
  pos += sig.length;
  png.set(cIHDR, pos);
  pos += cIHDR.length;
  png.set(cIDAT, pos);
  pos += cIDAT.length;
  png.set(cIEND, pos);
  return png;
}

/**
 * Renders directly from the full-resolution original capture at the selected resolution (5 / 8 / 12 MP)
 * so there is zero double-resampling and crisp zoom clarity.
 */
async function preparePageForPdf(
  page: ScannedPage,
  quality: PdfQuality
): Promise<{
  image: string | Uint8Array;
  format: 'PNG' | 'JPEG';
  width: number;
  height: number;
}> {
  const cfg = PDF_QUALITY_PROFILES[quality];

  const { canvas, ctx, width, height } = await renderScannedCanvas({
    originalDataUrl: page.originalDataUrl,
    quad: page.quad,
    rotation: page.rotation,
    filter: page.filter,
    adjustments: page.adjustments,
    targetMegapixels: cfg.megapixels,
  });

  try {
    if (page.filter === 'bw') {
      const mono1Png = await encode1BitMonochromePng(ctx, width, height);
      if (mono1Png) {
        return { image: mono1Png, format: 'PNG', width, height };
      }
      return { image: canvas.toDataURL('image/png'), format: 'PNG', width, height };
    }

    return {
      image: canvas.toDataURL('image/jpeg', cfg.jpegQuality),
      format: 'JPEG',
      width,
      height,
    };
  } finally {
    // Release backing buffer immediately on mobile WebView
    canvas.width = 0;
    canvas.height = 0;
  }
}

export function sanitizePdfFileName(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[<>:"/\\|?*]+/g, '-')
    .replace(/\s+/g, ' ');
  const base = cleaned || `ScanPDF_${new Date().toISOString().slice(0, 10)}`;
  return base.toLowerCase().endsWith('.pdf') ? base : `${base}.pdf`;
}

/**
 * Compiles one or more scanned pages into a clean, organized multi-page PDF Blob
 * at the user-selected megapixel resolution (5 MP, 8 MP, or 12 MP).
 */
export async function buildPdfBlob(
  pages: ScannedPage[],
  options: PdfExportOptions,
  onProgress?: (current: number, total: number) => void
): Promise<{ blob: Blob; fileName: string; totalPages: number }> {
  if (pages.length === 0) {
    throw new Error('No hay páginas para exportar.');
  }

  const fileName = sanitizePdfFileName(options.fileName);
  const firstPage = pages[0];
  const firstIsLandscape = firstPage.width > firstPage.height;

  const initialFormat =
    options.pageSize === 'letter'
      ? 'letter'
      : options.pageSize === 'a4'
      ? 'a4'
      : [210, Math.max(100, Math.round((firstPage.height / firstPage.width) * 210))];

  const doc = new jsPDF({
    orientation:
      options.pageSize === 'fit'
        ? firstIsLandscape
          ? 'landscape'
          : 'portrait'
        : options.includeCoverSummary
        ? 'portrait'
        : firstIsLandscape
        ? 'landscape'
        : 'portrait',
    unit: 'mm',
    format: options.includeCoverSummary && options.pageSize === 'fit' ? 'a4' : initialFormat,
    compress: true,
  });

  doc.setProperties({
    title: options.documentTitle || fileName.replace(/\.pdf$/i, ''),
    creator: 'ScanPDF',
    subject: 'Documento escaneado y compilado en PDF',
  });

  let isFirstPdfPage = true;
  const totalContentPages = pages.length;

  // Optional Cover & Organized Index Page
  if (options.includeCoverSummary) {
    isFirstPdfPage = false;
    const pw = doc.internal.pageSize.getWidth();
    const ph = doc.internal.pageSize.getHeight();

    doc.setFillColor(15, 157, 126);
    doc.rect(18, 22, 42, 3, 'F');

    doc.setTextColor(15, 23, 42);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(22);
    const coverTitle = options.documentTitle || fileName.replace(/\.pdf$/i, '');
    const wrappedTitle = doc.splitTextToSize(coverTitle, pw - 36);
    doc.text(wrappedTitle, 18, 38);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(10.5);
    doc.setTextColor(100, 116, 139);
    const dateStr = new Intl.DateTimeFormat('es-ES', {
      dateStyle: 'long',
      timeStyle: 'short',
    }).format(new Date());
    doc.text(
      `Compilado el ${dateStr}  ·  ${totalContentPages} ${totalContentPages === 1 ? 'página' : 'páginas'}`,
      18,
      38 + wrappedTitle.length * 9 + 4
    );

    const sections =
      options.sectionBreaks && options.sectionBreaks.length > 0
        ? options.sectionBreaks
        : [{ title: coverTitle, startPage: 1, pageCount: totalContentPages }];

    let cursorY = 38 + wrappedTitle.length * 9 + 24;
    doc.setDrawColor(226, 232, 240);
    doc.line(18, cursorY - 6, pw - 18, cursorY - 6);

    doc.setTextColor(30, 41, 59);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(11);
    doc.text('Contenido organizado', 18, cursorY + 2);
    cursorY += 12;

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(10.5);
    sections.forEach((sec, idx) => {
      if (cursorY > ph - 28) return;
      doc.setTextColor(15, 23, 42);
      const label = `${idx + 1}. ${sec.title}`;
      doc.text(label.slice(0, 62), 18, cursorY);
      doc.setTextColor(100, 116, 139);
      const rangeText =
        sec.pageCount === 1
          ? `Pág. ${sec.startPage}`
          : `Págs. ${sec.startPage}–${sec.startPage + sec.pageCount - 1}`;
      doc.text(rangeText, pw - 18, cursorY, { align: 'right' });
      doc.setDrawColor(241, 245, 249);
      doc.line(18, cursorY + 3.5, pw - 18, cursorY + 3.5);
      cursorY += 10;
    });

    doc.setFontSize(9);
    doc.setTextColor(148, 163, 184);
    doc.text('Generado con ScanPDF', 18, ph - 14);
  }

  const margin = MARGIN_MM[options.margin];

  for (let i = 0; i < pages.length; i++) {
    onProgress?.(i + 1, pages.length);
    // Yield to browser paint so progress updates smoothly during 8MP/12MP rendering
    await new Promise((r) => setTimeout(r, 0));

    const page = pages[i];
    const prepared = await preparePageForPdf(page, options.quality);
    const isLandscape = prepared.width > prepared.height;

    if (!isFirstPdfPage) {
      if (options.pageSize === 'fit') {
        const fitW = 210;
        const fitH = Math.max(80, (prepared.height / prepared.width) * fitW);
        doc.addPage([fitW, fitH], fitW > fitH ? 'landscape' : 'portrait');
      } else {
        doc.addPage(options.pageSize, isLandscape ? 'landscape' : 'portrait');
      }
    }
    isFirstPdfPage = false;

    const pw = doc.internal.pageSize.getWidth();
    const ph = doc.internal.pageSize.getHeight();
    const footerReserve = options.includePageNumbers ? 7 : 0;

    const availW = Math.max(10, pw - margin * 2);
    const availH = Math.max(10, ph - margin * 2 - footerReserve);

    const imgRatio = prepared.width / prepared.height;
    const boxRatio = availW / availH;

    let renderW = availW;
    let renderH = availH;
    if (imgRatio > boxRatio) {
      renderH = availW / imgRatio;
    } else {
      renderW = availH * imgRatio;
    }

    const offsetX = (pw - renderW) / 2;
    const offsetY = margin + (availH - renderH) / 2;

    doc.addImage(
      prepared.image,
      prepared.format,
      offsetX,
      offsetY,
      renderW,
      renderH,
      undefined,
      prepared.format === 'PNG' ? 'SLOW' : 'FAST'
    );

    if (options.includePageNumbers) {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8.5);
      doc.setTextColor(120, 130, 145);
      doc.text(`Página ${i + 1} de ${totalContentPages}`, pw / 2, ph - 4.5, {
        align: 'center',
      });
    }
  }

  const blob = doc.output('blob');
  return {
    blob,
    fileName,
    totalPages: totalContentPages + (options.includeCoverSummary ? 1 : 0),
  };
}

/**
 * Empirically estimates exported PDF size in KB from each page's actual compressed preview bytes,
 * target megapixel scaling, and JPEG/PNG compression factor so the preview closely matches the saved file.
 */
export function estimatePdfSizeKb(pages: ScannedPage[], quality: PdfQuality): number {
  const cfg = PDF_QUALITY_PROFILES[quality];
  const targetPixels = cfg.megapixels * 1_000_000;

  let totalKb = 16; // PDF container & font metadata overhead
  for (const page of pages) {
    totalKb += 2;
    const dataUrl = page.processedDataUrl;
    const comma = dataUrl ? dataUrl.indexOf(',') : -1;
    const previewPixels = (page.width || 0) * (page.height || 0);

    if (comma > 0 && previewPixels > 50_000) {
      const b64Len = dataUrl.length - comma - 1;
      const previewKb = (b64Len * 0.75) / 1024;
      const pixelRatio = targetPixels / previewPixels;

      if (page.filter === 'bw') {
        // processedDataUrl is 8-bit RGBA PNG; exported PDF embeds 1-bit Monochrome PNG (~0.14x per pixel)
        const estBw = previewKb * 0.14 * Math.pow(Math.max(0.25, pixelRatio), 0.75);
        totalKb += Math.max(24, estBw);
      } else {
        // Pages >= 6.5 MP are saved at Medium export quality (q=0.82); legacy smaller pages were saved at q=0.92
        const baseQuality = previewPixels >= 6_500_000 ? 0.82 : 0.92;
        const jpegQualityScale = Math.max(
          0.55,
          Math.min(
            1.35,
            Math.pow((1 - baseQuality) / Math.max(0.05, 1 - cfg.jpegQuality), 0.58)
          )
        );
        const estColor = previewKb * Math.pow(Math.max(0.25, pixelRatio), 0.82) * jpegQualityScale;
        totalKb += Math.max(85, estColor);
      }
    } else {
      totalKb += page.filter === 'bw' ? cfg.bwKbPerPage : cfg.colorKbPerPage;
    }
  }

  return Math.max(24, Math.round(totalKb));
}

export interface SaveResult {
  method: 'picker' | 'download' | 'share';
  savedName: string;
}

interface ScanPdfAndroidBridge {
  savePdf?: (base64Data: string, fileName: string) => string | boolean;
  sharePdf?: (base64Data: string, fileName: string) => boolean;
}

function getAndroidBridge(): ScanPdfAndroidBridge | null {
  if (typeof window === 'undefined') return null;
  const bridge = (window as unknown as { ScanPDFAndroid?: ScanPdfAndroidBridge }).ScanPDFAndroid;
  return bridge ?? null;
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const str = String(reader.result || '');
      const comma = str.indexOf(',');
      resolve(comma >= 0 ? str.slice(comma + 1) : str);
    };
    reader.onerror = () => reject(reader.error || new Error('No se pudo leer el PDF.'));
    reader.readAsDataURL(blob);
  });
}

/**
 * Lets the user choose the exact save destination folder via File System Access API
 * when supported, uses the native Android Downloads bridge inside the APK,
 * or falls back to standard device download.
 */
export async function savePdfToDevice(
  blob: Blob,
  suggestedName: string
): Promise<SaveResult | null> {
  const fileName = sanitizePdfFileName(suggestedName);

  const androidBridge = getAndroidBridge();
  if (androidBridge && typeof androidBridge.savePdf === 'function') {
    const base64 = await blobToBase64(blob);
    const saved = androidBridge.savePdf(base64, fileName);
    if (saved === false) {
      throw new Error('No se pudo guardar el PDF en la carpeta Descargas.');
    }
    return {
      method: 'download',
      savedName: typeof saved === 'string' && saved ? saved : fileName,
    };
  }

  const win = window as unknown as {
    showSaveFilePicker?: (options: {
      suggestedName: string;
      types: Array<{ description: string; accept: Record<string, string[]> }>;
    }) => Promise<{
      name: string;
      createWritable: () => Promise<{
        write: (data: Blob) => Promise<void>;
        close: () => Promise<void>;
      }>;
    }>;
  };

  if (typeof win.showSaveFilePicker === 'function') {
    try {
      const handle = await win.showSaveFilePicker({
        suggestedName: fileName,
        types: [
          {
            description: 'Documento PDF',
            accept: { 'application/pdf': ['.pdf'] },
          },
        ],
      });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return { method: 'picker', savedName: handle.name || fileName };
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return null;
      }
    }
  }

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  return { method: 'download', savedName: fileName };
}

/**
 * Native Android / mobile share sheet for compiled PDF
 */
export async function sharePdfFile(blob: Blob, fileName: string): Promise<boolean> {
  const finalName = sanitizePdfFileName(fileName);

  const androidBridge = getAndroidBridge();
  if (androidBridge && typeof androidBridge.sharePdf === 'function') {
    const base64 = await blobToBase64(blob);
    return Boolean(androidBridge.sharePdf(base64, finalName));
  }

  const file = new File([blob], finalName, { type: 'application/pdf' });
  const nav = navigator as Navigator & {
    canShare?: (data: { files?: File[] }) => boolean;
  };
  if (typeof nav.share === 'function' && (!nav.canShare || nav.canShare({ files: [file] }))) {
    await nav.share({
      title: finalName,
      files: [file],
    });
    return true;
  }
  return false;
}
