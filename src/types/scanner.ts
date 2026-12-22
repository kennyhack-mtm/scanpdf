export interface Point {
  x: number; // Normalized 0..1
  y: number; // Normalized 0..1
}

/** Ordered corners: [topLeft, topRight, bottomRight, bottomLeft] */
export type Quad = [Point, Point, Point, Point];

export type FilterMode = 'magic' | 'bw' | 'grayscale' | 'lighten' | 'original';

export type ScanCaptureMode = 'single' | 'multi';

export interface PageAdjustments {
  brightness: number; // -50 to 50
  contrast: number;   // -50 to 50
  detail: number;     // 0 to 100 (sharpening / threshold weight)
}

export interface ScannedPage {
  id: string;
  originalDataUrl: string;
  processedDataUrl: string;
  thumbnailDataUrl: string;
  quad: Quad;
  rotation: 0 | 90 | 180 | 270;
  filter: FilterMode;
  adjustments: PageAdjustments;
  width: number;
  height: number;
  createdAt: number;
}

export interface ScannedDocument {
  id: string;
  title: string;
  folderId: string;
  pages: ScannedPage[];
  createdAt: number;
  updatedAt: number;
  driveFileId?: string;
  driveWebViewLink?: string;
  driveUploadedAt?: number;
}

export interface FolderItem {
  id: string;
  name: string;
  createdAt: number;
}

export type PdfPageSize = 'a4' | 'letter' | 'fit';
export type PdfMargin = 'none' | 'narrow' | 'normal';
export type PdfQuality = '5mp' | '8mp' | '12mp';

export interface PdfExportOptions {
  fileName: string;
  pageSize: PdfPageSize;
  margin: PdfMargin;
  quality: PdfQuality;
  includePageNumbers: boolean;
  includeCoverSummary: boolean;
  documentTitle?: string;
  sectionBreaks?: Array<{ title: string; startPage: number; pageCount: number }>;
}

export interface DriveFolder {
  id: string;
  name: string;
  createdTime?: string;
}

export interface DriveFileItem {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  webViewLink?: string;
  parents?: string[];
}

export const DEFAULT_ADJUSTMENTS: PageAdjustments = {
  brightness: 0,
  contrast: 0,
  detail: 30,
};

export const FULL_QUAD: Quad = [
  { x: 0.03, y: 0.03 },
  { x: 0.97, y: 0.03 },
  { x: 0.97, y: 0.97 },
  { x: 0.03, y: 0.97 },
];

export const DEFAULT_FOLDERS: FolderItem[] = [
  { id: 'general', name: 'General', createdAt: 1 },
  { id: 'facturas', name: 'Facturas y recibos', createdAt: 2 },
  { id: 'contratos', name: 'Contratos y legal', createdAt: 3 },
  { id: 'estudios', name: 'Estudios y apuntes', createdAt: 4 },
  { id: 'personal', name: 'Personal', createdAt: 5 },
];

export const FILTER_LABELS: Record<FilterMode, { name: string; hint: string }> = {
  magic: { name: 'Color mágico', hint: 'Papel blanco y tinta viva' },
  bw: { name: 'Blanco y negro', hint: 'Máximo contraste de texto' },
  grayscale: { name: 'Escala grises', hint: 'Tono documental suave' },
  lighten: { name: 'Documento claro', hint: 'Aclara sombras sin saturar' },
  original: { name: 'Original', hint: 'Sin filtro de color' },
};
