import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  CloudUpload,
  Download,
  ExternalLink,
  FolderPlus,
  HardDrive,
  Share2,
  X,
} from 'lucide-react';
import { User } from 'firebase/auth';
import {
  DriveFileItem,
  DriveFolder,
  PdfMargin,
  PdfQuality,
  ScannedDocument,
  ScannedPage,
} from '../types/scanner';
import {
  buildPdfBlob,
  estimatePdfSizeKb,
  PDF_QUALITY_PROFILES,
  sanitizePdfFileName,
  savePdfToDevice,
  sharePdfFile,
} from '../lib/pdfExport';
import {
  createDriveFolder,
  DriveAuthError,
  listDriveFolders,
  uploadPdfToDrive,
} from '../lib/googleDrive';
import { GoogleSignInButton } from './GoogleSignInButton';

interface ExportPdfModalProps {
  documents: ScannedDocument[];
  driveUser: User | null;
  driveToken: string | null;
  isSigningInDrive: boolean;
  onRequestDriveSignIn: () => Promise<string | null>;
  onDriveAuthExpired: () => void;
  onDriveUploaded?: (file: DriveFileItem, sourceDocIds: string[]) => void;
  onClose: () => void;
}

export const ExportPdfModal: React.FC<ExportPdfModalProps> = ({
  documents,
  driveUser,
  driveToken,
  isSigningInDrive,
  onRequestDriveSignIn,
  onDriveAuthExpired,
  onDriveUploaded,
  onClose,
}) => {
  const isMultiCompile = documents.length > 1;

  const defaultName = useMemo(() => {
    if (documents.length === 1) return documents[0].title;
    const dateTag = new Date().toISOString().slice(0, 10);
    return `ScanPDF_${dateTag}`;
  }, [documents]);

  const { allPages, sectionBreaks } = useMemo(() => {
    const pages: ScannedPage[] = [];
    const breaks: Array<{ title: string; startPage: number; pageCount: number }> = [];
    let cursor = 1;
    for (const d of documents) {
      breaks.push({
        title: d.title,
        startPage: cursor,
        pageCount: d.pages.length,
      });
      pages.push(...d.pages);
      cursor += d.pages.length;
    }
    return { allPages: pages, sectionBreaks: breaks };
  }, [documents]);

  const [fileName, setFileName] = useState('');
  const effectiveFileName = fileName.trim() || defaultName;
  const [margin, setMargin] = useState<PdfMargin>('narrow');
  const [quality, setQuality] = useState<PdfQuality>('8mp');
  const [includePageNumbers, setIncludePageNumbers] = useState(false);

  const [isExportingLocal, setIsExportingLocal] = useState(false);
  const [isSharing, setIsSharing] = useState(false);
  const [isUploadingDrive, setIsUploadingDrive] = useState(false);
  const [renderProgress, setRenderProgress] = useState<{ current: number; total: number } | null>(
    null
  );
  const [statusMessage, setStatusMessage] = useState<{
    type: 'success' | 'error';
    text: string;
    driveLink?: string;
  } | null>(null);

  // Google Drive destination folder selection
  const [driveFolders, setDriveFolders] = useState<DriveFolder[]>([]);
  const [loadingFolders, setLoadingFolders] = useState(false);
  const [selectedDriveFolderId, setSelectedDriveFolderId] = useState<string>('');
  const [showNewFolderInput, setShowNewFolderInput] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [creatingFolder, setCreatingFolder] = useState(false);

  const canShare =
    (typeof navigator !== 'undefined' && typeof navigator.share === 'function') ||
    (typeof window !== 'undefined' &&
      typeof (window as unknown as { ScanPDFAndroid?: { sharePdf?: unknown } }).ScanPDFAndroid
        ?.sharePdf === 'function');
  const supportsSavePicker =
    typeof window !== 'undefined' &&
    typeof (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker ===
      'function';

  const estSizeKb = estimatePdfSizeKb(allPages, quality);
  const estSizeLabel =
    estSizeKb >= 1024
      ? `${(estSizeKb / 1024).toFixed(1)} MB`
      : `${estSizeKb} KB`;

  useEffect(() => {
    if (!driveToken) {
      setDriveFolders([]);
      return;
    }
    let cancelled = false;
    setLoadingFolders(true);
    listDriveFolders(driveToken)
      .then((folders) => {
        if (!cancelled) setDriveFolders(folders);
      })
      .catch((err) => {
        if (err instanceof DriveAuthError) {
          onDriveAuthExpired();
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingFolders(false);
      });
    return () => {
      cancelled = true;
    };
  }, [driveToken, onDriveAuthExpired]);

  const compileCurrentPdf = async () => {
    setRenderProgress({ current: 1, total: allPages.length });
    try {
      return await buildPdfBlob(
        allPages,
        {
          fileName: effectiveFileName,
          pageSize: 'a4',
          margin,
          quality,
          includePageNumbers,
          includeCoverSummary: false,
          documentTitle: effectiveFileName.replace(/\.pdf$/i, ''),
          sectionBreaks,
        },
        (current, total) => setRenderProgress({ current, total })
      );
    } finally {
      setRenderProgress(null);
    }
  };

  const handleSaveLocal = async () => {
    setIsExportingLocal(true);
    setStatusMessage(null);
    try {
      const { blob, fileName: finalName } = await compileCurrentPdf();
      const result = await savePdfToDevice(blob, finalName);
      if (result) {
        setStatusMessage({
          type: 'success',
          text:
            result.method === 'picker'
              ? `Guardado correctamente como "${result.savedName}" en la carpeta seleccionada.`
              : `PDF "${result.savedName}" descargado en tu dispositivo.`,
        });
      }
    } catch (err: unknown) {
      setStatusMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'No se pudo generar el PDF.',
      });
    } finally {
      setIsExportingLocal(false);
    }
  };

  const handleSharePdf = async () => {
    setIsSharing(true);
    setStatusMessage(null);
    try {
      const { blob, fileName: finalName } = await compileCurrentPdf();
      const shared = await sharePdfFile(blob, finalName);
      if (!shared) {
        await savePdfToDevice(blob, finalName);
        setStatusMessage({
          type: 'success',
          text: `Tu navegador no admite compartir archivos directamente; "${finalName}" se ha descargado.`,
        });
      }
    } catch (err: unknown) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setStatusMessage({
          type: 'error',
          text: 'No se pudo compartir el archivo PDF.',
        });
      }
    } finally {
      setIsSharing(false);
    }
  };

  const handleCreateDriveFolder = async () => {
    if (!driveToken || !newFolderName.trim()) return;
    setCreatingFolder(true);
    try {
      const created = await createDriveFolder(driveToken, newFolderName.trim());
      setDriveFolders((prev) => [...prev, created].sort((a, b) => a.name.localeCompare(b.name)));
      setSelectedDriveFolderId(created.id);
      setNewFolderName('');
      setShowNewFolderInput(false);
    } catch (err: unknown) {
      if (err instanceof DriveAuthError) {
        onDriveAuthExpired();
      } else {
        setStatusMessage({
          type: 'error',
          text: err instanceof Error ? err.message : 'No se pudo crear la carpeta.',
        });
      }
    } finally {
      setCreatingFolder(false);
    }
  };

  const handleUploadDrive = async () => {
    setStatusMessage(null);
    let activeToken = driveToken;
    if (!activeToken) {
      activeToken = await onRequestDriveSignIn();
      if (!activeToken) return;
    }

    setIsUploadingDrive(true);
    try {
      const { blob, fileName: finalName } = await compileCurrentPdf();
      const uploaded = await uploadPdfToDrive({
        token: activeToken,
        blob,
        fileName: finalName,
        folderId: selectedDriveFolderId || undefined,
      });
      onDriveUploaded?.(
        uploaded,
        documents.map((d) => d.id)
      );
      setStatusMessage({
        type: 'success',
        text: `"${uploaded.name}" subido y organizado en Google Drive.`,
        driveLink: uploaded.webViewLink,
      });
    } catch (err: unknown) {
      if (err instanceof DriveAuthError) {
        onDriveAuthExpired();
        setStatusMessage({
          type: 'error',
          text: err.message,
        });
      } else {
        setStatusMessage({
          type: 'error',
          text:
            err instanceof Error
              ? err.message
              : 'Ocurrió un error al subir el PDF a Google Drive.',
        });
      }
    } finally {
      setIsUploadingDrive(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center bg-black/55 backdrop-blur-xs p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="export-pdf-title"
    >
      <div className="w-full sm:max-w-xl max-h-[92dvh] flex flex-col rounded-t-3xl sm:rounded-2xl bg-white dark:bg-[#161B22] border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden">
        {/* Mobile grab handle */}
        <div className="sm:hidden pt-3 pb-1 flex justify-center">
          <div className="w-10 h-1.5 rounded-full bg-slate-300 dark:bg-slate-700" />
        </div>

        {/* Header */}
        <div className="flex items-center justify-between gap-4 px-6 py-4 border-b border-slate-200 dark:border-slate-800">
          <div>
            <h2
              id="export-pdf-title"
              className="font-display text-lg font-bold text-slate-900 dark:text-white"
            >
              {isMultiCompile ? 'Juntar y exportar PDF' : 'Exportar documento PDF'}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 font-mono tabular-nums">
              {documents.length} {documents.length === 1 ? 'documento' : 'documentos'} ·{' '}
              {allPages.length} {allPages.length === 1 ? 'página' : 'páginas'} · ~{estSizeLabel}
            </p>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar ventana de exportación"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Scrollable Export Settings */}
        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
          {/* File Name Input */}
          <div className="space-y-1.5">
            <label
              htmlFor="pdf-filename-input"
              className="block text-xs font-semibold text-slate-700 dark:text-slate-300"
            >
              Nombre del archivo
            </label>
            <div className="flex items-center rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0D1117] focus-within:border-[#0F9D7E] focus-within:ring-2 focus-within:ring-[#0F9D7E]/20 overflow-hidden">
              <input
                id="pdf-filename-input"
                type="text"
                value={fileName}
                onChange={(e) => setFileName(e.target.value)}
                placeholder="Escribe el nombre del PDF"
                className="flex-1 bg-transparent px-3.5 py-2.5 text-sm text-slate-900 dark:text-white outline-none"
              />
              <span className="pr-3.5 text-xs font-mono text-slate-400 select-none">.pdf</span>
            </div>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
              Archivo final:{' '}
              <span className="font-mono">{sanitizePdfFileName(effectiveFileName)}</span>
            </p>
          </div>

          {/* Resolution & Margins Grid */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                  Resolución PDF
                </span>
                <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                  {PDF_QUALITY_PROFILES[quality].dpiHint}
                </span>
              </div>
              <div className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-slate-100 dark:bg-[#0D1117]">
                {(['5mp', '8mp', '12mp'] as PdfQuality[]).map((val) => {
                  const profile = PDF_QUALITY_PROFILES[val];
                  return (
                    <button
                      key={val}
                      type="button"
                      onClick={() => setQuality(val)}
                      className={`min-h-[44px] py-1 px-1.5 rounded-lg transition-colors flex flex-col items-center justify-center leading-tight ${
                        quality === val
                          ? 'bg-white dark:bg-[#1E2631] text-slate-900 dark:text-white shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      <span className="text-xs font-semibold">{profile.shortLabel}</span>
                      <span className="text-[10px] font-mono tabular-nums opacity-80">
                        {profile.dpiText}
                      </span>
                    </button>
                  );
                })}
              </div>
              {allPages.some((p) => p.filter === 'bw') && (
                <p className="text-[11px] text-[#0F9D7E] font-medium">
                  Páginas en B/N: compresión monocromo 1-bit sin pérdida (texto nítido y peso mínimo).
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <span className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                Márgenes de página
              </span>
              <div className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-slate-100 dark:bg-[#0D1117]">
                {(
                  [
                    ['none', 'Sin margen'],
                    ['narrow', 'Estrecho'],
                    ['normal', 'Normal'],
                  ] as Array<[PdfMargin, string]>
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => setMargin(val)}
                    className={`min-h-[38px] rounded-lg text-xs font-semibold transition-colors whitespace-nowrap ${
                      margin === val
                        ? 'bg-white dark:bg-[#1E2631] text-slate-900 dark:text-white shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Page Numbering Option */}
          <div className="space-y-2.5 pt-1 border-t border-slate-100 dark:border-slate-800">
            <label className="flex items-center justify-between gap-3 py-1 cursor-pointer">
              <div>
                <div className="text-sm font-medium text-slate-800 dark:text-slate-200">
                  Numeración de páginas
                </div>
                <div className="text-xs text-slate-500 dark:text-slate-400">
                  Muestra «Página 1 de {allPages.length}» al pie de cada hoja
                </div>
              </div>
              <input
                type="checkbox"
                checked={includePageNumbers}
                onChange={(e) => setIncludePageNumbers(e.target.checked)}
                className="w-5 h-5 accent-[#0F9D7E] rounded cursor-pointer"
              />
            </label>
          </div>

          {/* Local Save Section */}
          <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-700 dark:text-slate-300 flex items-center gap-1.5">
                <HardDrive className="w-4 h-4 text-slate-500" />
                Guardar en el dispositivo
              </span>
              <span className="text-[11px] text-slate-500 dark:text-slate-400">
                {supportsSavePicker ? 'Permite elegir carpeta' : 'Descarga directa'}
              </span>
            </div>

            <div className="flex flex-col sm:flex-row gap-2">
              <button
                type="button"
                onClick={handleSaveLocal}
                disabled={isExportingLocal}
                className="flex-1 min-h-[46px] px-4 rounded-xl bg-[#0F9D7E] hover:bg-[#0B8268] disabled:opacity-60 text-white text-sm font-semibold flex items-center justify-center gap-2 transition-colors whitespace-nowrap"
              >
                <Download className="w-4 h-4" />
                <span>
                  {isExportingLocal
                    ? renderProgress
                      ? `Procesando ${renderProgress.current}/${renderProgress.total} (${PDF_QUALITY_PROFILES[quality].label})...`
                      : 'Generando PDF...'
                    : 'Guardar PDF'}
                </span>
              </button>

              {canShare && (
                <button
                  type="button"
                  onClick={handleSharePdf}
                  disabled={isSharing}
                  className="min-h-[46px] px-4 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-sm font-medium flex items-center justify-center gap-2 transition-colors whitespace-nowrap"
                >
                  <Share2 className="w-4 h-4" />
                  <span>{isSharing ? 'Preparando...' : 'Compartir'}</span>
                </button>
              )}
            </div>
          </div>

          {/* Google Drive Cloud Upload Section */}
          <div className="pt-4 border-t border-slate-100 dark:border-slate-800 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-700 dark:text-slate-300 flex items-center gap-1.5">
                <CloudUpload className="w-4 h-4 text-[#0F9D7E]" />
                Subir a Google Drive
              </span>
              {driveUser && driveToken && (
                <span className="text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-[180px]">
                  {driveUser.email}
                </span>
              )}
            </div>

            {!driveToken ? (
              <div className="rounded-xl bg-slate-50 dark:bg-[#0D1117] border border-slate-200 dark:border-slate-800 p-4 space-y-3">
                <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                  Conecta tu cuenta de Google para subir este PDF directamente a Google Drive y organizarlo en carpetas propias.
                </p>
                <GoogleSignInButton
                  onClick={onRequestDriveSignIn}
                  loading={isSigningInDrive}
                  label="Conectar con Google Drive"
                  className="w-full"
                />
              </div>
            ) : (
              <div className="space-y-2.5">
                <div className="flex items-center gap-2">
                  <select
                    value={selectedDriveFolderId}
                    onChange={(e) => setSelectedDriveFolderId(e.target.value)}
                    disabled={loadingFolders}
                    aria-label="Carpeta de destino en Google Drive"
                    className="flex-1 min-h-[44px] rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0D1117] px-3 text-sm text-slate-900 dark:text-white outline-none focus:border-[#0F9D7E]"
                  >
                    <option value="">Mi unidad (carpeta raíz)</option>
                    {driveFolders.map((f) => (
                      <option key={f.id} value={f.id}>
                        Carpeta: {f.name}
                      </option>
                    ))}
                  </select>

                  <button
                    type="button"
                    onClick={() => setShowNewFolderInput((v) => !v)}
                    aria-label="Crear nueva carpeta en Drive"
                    title="Crear carpeta nueva en Drive"
                    className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 transition-colors"
                  >
                    <FolderPlus className="w-4 h-4" />
                  </button>
                </div>

                {showNewFolderInput && (
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={newFolderName}
                      onChange={(e) => setNewFolderName(e.target.value)}
                      placeholder="Nombre de la nueva carpeta en Drive"
                      className="flex-1 min-h-[42px] rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0D1117] px-3 text-sm text-slate-900 dark:text-white outline-none focus:border-[#0F9D7E]"
                    />
                    <button
                      type="button"
                      onClick={handleCreateDriveFolder}
                      disabled={creatingFolder || !newFolderName.trim()}
                      className="min-h-[42px] px-3.5 rounded-xl bg-slate-900 dark:bg-white text-white dark:text-slate-900 text-xs font-semibold disabled:opacity-50 whitespace-nowrap"
                    >
                      {creatingFolder ? 'Creando...' : 'Crear'}
                    </button>
                  </div>
                )}

                <button
                  type="button"
                  onClick={handleUploadDrive}
                  disabled={isUploadingDrive}
                  className="w-full min-h-[46px] px-4 rounded-xl bg-slate-900 hover:bg-slate-800 dark:bg-white dark:hover:bg-slate-100 text-white dark:text-slate-900 text-sm font-semibold flex items-center justify-center gap-2 transition-colors disabled:opacity-60"
                >
                  <CloudUpload className="w-4 h-4" />
                  <span>
                    {isUploadingDrive
                      ? renderProgress
                        ? `Procesando ${renderProgress.current}/${renderProgress.total} (${PDF_QUALITY_PROFILES[quality].label})...`
                        : 'Subiendo a Google Drive...'
                      : 'Subir PDF a Google Drive'}
                  </span>
                </button>
              </div>
            )}
          </div>

          {/* Feedback Banner */}
          {statusMessage && (
            <div
              role="status"
              className={`rounded-xl p-3.5 text-xs flex items-start gap-2.5 ${
                statusMessage.type === 'success'
                  ? 'bg-emerald-50 dark:bg-emerald-500/10 text-emerald-800 dark:text-emerald-200 border border-emerald-200 dark:border-emerald-500/20'
                  : 'bg-rose-50 dark:bg-rose-500/10 text-rose-800 dark:text-rose-200 border border-rose-200 dark:border-rose-500/20'
              }`}
            >
              {statusMessage.type === 'success' && (
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-[#0F9D7E]" />
              )}
              <div className="flex-1 space-y-1.5">
                <p className="font-medium leading-relaxed">{statusMessage.text}</p>
                {statusMessage.driveLink && (
                  <a
                    href={statusMessage.driveLink}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 font-semibold underline hover:no-underline"
                  >
                    <span>Abrir archivo en Google Drive</span>
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
