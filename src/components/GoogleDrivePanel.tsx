import React, { useCallback, useEffect, useState } from 'react';
import {
  Cloud,
  ExternalLink,
  FileText,
  Folder,
  FolderPlus,
  LogOut,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { User } from 'firebase/auth';
import { DriveFileItem, DriveFolder } from '../types/scanner';
import {
  createDriveFolder,
  deleteDriveFile,
  DriveAuthError,
  listDriveFolders,
  listDrivePdfFiles,
} from '../lib/googleDrive';
import { GoogleSignInButton } from './GoogleSignInButton';
import { ConfirmDialog } from './ConfirmDialog';

interface GoogleDrivePanelProps {
  user: User | null;
  token: string | null;
  isCheckingAuth: boolean;
  isSigningIn: boolean;
  authNotice: string | null;
  onSignIn: () => void;
  onSignOut: () => void;
  onAuthExpired: () => void;
  onNavigateToDocuments: () => void;
}

function formatBytes(sizeStr?: string): string {
  const bytes = Number(sizeStr);
  if (!Number.isFinite(bytes) || bytes <= 0) return 'PDF';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function formatDate(iso?: string): string {
  if (!iso) return '';
  try {
    return new Intl.DateTimeFormat('es-ES', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return '';
  }
}

export const GoogleDrivePanel: React.FC<GoogleDrivePanelProps> = ({
  user,
  token,
  isCheckingAuth,
  isSigningIn,
  authNotice,
  onSignIn,
  onSignOut,
  onAuthExpired,
  onNavigateToDocuments,
}) => {
  const [folders, setFolders] = useState<DriveFolder[]>([]);
  const [files, setFiles] = useState<DriveFileItem[]>([]);
  const [selectedFolderId, setSelectedFolderId] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [showNewFolder, setShowNewFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [filePendingDelete, setFilePendingDelete] = useState<DriveFileItem | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  const loadDriveData = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setError(null);
    try {
      const [folderList, fileList] = await Promise.all([
        listDriveFolders(token),
        listDrivePdfFiles(token, selectedFolderId || undefined),
      ]);
      setFolders(folderList);
      setFiles(fileList);
    } catch (err: unknown) {
      if (err instanceof DriveAuthError) {
        onAuthExpired();
      } else {
        setError(
          err instanceof Error
            ? err.message
            : 'No se pudieron consultar tus archivos de Google Drive.'
        );
      }
    } finally {
      setLoading(false);
    }
  }, [token, selectedFolderId, onAuthExpired]);

  useEffect(() => {
    if (token) {
      loadDriveData();
    } else {
      setFolders([]);
      setFiles([]);
    }
  }, [token, loadDriveData]);

  const handleCreateFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token || !newFolderName.trim()) return;
    setCreatingFolder(true);
    setError(null);
    try {
      const created = await createDriveFolder(token, newFolderName.trim());
      setFolders((prev) => [...prev, created].sort((a, b) => a.name.localeCompare(b.name)));
      setSelectedFolderId(created.id);
      setNewFolderName('');
      setShowNewFolder(false);
    } catch (err: unknown) {
      if (err instanceof DriveAuthError) {
        onAuthExpired();
      } else {
        setError(err instanceof Error ? err.message : 'No se pudo crear la carpeta.');
      }
    } finally {
      setCreatingFolder(false);
    }
  };

  const handleConfirmDeleteDriveFile = async () => {
    if (!token || !filePendingDelete) return;
    setIsDeleting(true);
    setError(null);
    try {
      await deleteDriveFile(token, filePendingDelete.id);
      setFiles((prev) => prev.filter((f) => f.id !== filePendingDelete.id));
      setFilePendingDelete(null);
    } catch (err: unknown) {
      if (err instanceof DriveAuthError) {
        setFilePendingDelete(null);
        onAuthExpired();
      } else {
        setError(err instanceof Error ? err.message : 'No se pudo eliminar el archivo.');
      }
    } finally {
      setIsDeleting(false);
    }
  };

  if (isCheckingAuth) {
    return (
      <div className="max-w-xl mx-auto py-16 text-center space-y-3">
        <div className="w-8 h-8 border-2 border-[#0F9D7E] border-t-transparent rounded-full animate-spin mx-auto" />
        <p className="text-sm text-slate-500 dark:text-slate-400">
          Verificando conexión con Google Drive...
        </p>
      </div>
    );
  }

  // Signed-out state: clean connect screen, never mocked Drive data
  if (!token || !user) {
    return (
      <div className="max-w-lg mx-auto my-8 rounded-2xl bg-white dark:bg-[#161B22] border border-slate-200 dark:border-slate-800 p-8 text-center space-y-6">
        <div className="w-14 h-14 rounded-2xl bg-[#0F9D7E]/10 text-[#0F9D7E] flex items-center justify-center mx-auto">
          <Cloud className="w-7 h-7" />
        </div>

        <div className="space-y-2">
          <h2 className="font-display text-xl font-bold text-slate-900 dark:text-white text-balance">
            Conecta Google Drive para guardar tus PDFs
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
            Inicia sesión con tu cuenta de Google para subir documentos compilados, crear carpetas organizadas en Google Drive y acceder a los PDFs creados desde ScanPDF.
          </p>
        </div>

        {authNotice && (
          <div className="rounded-xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/20 px-4 py-3 text-xs text-amber-800 dark:text-amber-200 text-left">
            {authNotice}
          </div>
        )}

        <div className="pt-1 flex justify-center">
          <GoogleSignInButton
            onClick={onSignIn}
            loading={isSigningIn}
            label="Iniciar sesión con Google"
            className="w-full sm:w-auto"
          />
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6 pb-24 lg:pb-10">
      {/* Connected Account Strip */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-5 border-b border-slate-200 dark:border-slate-800">
        <div>
          <h2 className="font-display text-2xl font-bold text-slate-900 dark:text-white">
            Google Drive
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            Conectado como <span className="font-medium text-slate-700 dark:text-slate-300">{user.email}</span> · Archivos creados con ScanPDF
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowNewFolder((v) => !v)}
            className="min-h-[42px] px-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#161B22] hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-1.5 transition-colors whitespace-nowrap"
          >
            <FolderPlus className="w-4 h-4 text-[#0F9D7E]" />
            <span>Nueva carpeta</span>
          </button>

          <button
            type="button"
            onClick={loadDriveData}
            disabled={loading}
            aria-label="Actualizar archivos de Drive"
            className="min-h-[42px] min-w-[42px] flex items-center justify-center rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#161B22] hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 transition-colors"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>

          <button
            type="button"
            onClick={onSignOut}
            className="min-h-[42px] px-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#161B22] hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-medium text-slate-600 dark:text-slate-300 flex items-center gap-1.5 transition-colors whitespace-nowrap"
          >
            <LogOut className="w-4 h-4" />
            <span>Desconectar</span>
          </button>
        </div>
      </div>

      {/* Inline New Drive Folder Form */}
      {showNewFolder && (
        <form
          onSubmit={handleCreateFolder}
          className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 p-4 rounded-2xl bg-white dark:bg-[#161B22] border border-slate-200 dark:border-slate-800"
        >
          <input
            type="text"
            value={newFolderName}
            onChange={(e) => setNewFolderName(e.target.value)}
            placeholder="Ej.: Facturas 2026, Contratos, Universidad..."
            className="flex-1 min-h-[44px] rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0D1117] px-3.5 text-sm text-slate-900 dark:text-white outline-none focus:border-[#0F9D7E]"
          />
          <div className="flex items-center gap-2">
            <button
              type="submit"
              disabled={creatingFolder || !newFolderName.trim()}
              className="min-h-[44px] px-4 rounded-xl bg-[#0F9D7E] hover:bg-[#0B8268] disabled:opacity-50 text-white text-sm font-semibold whitespace-nowrap"
            >
              {creatingFolder ? 'Creando...' : 'Crear en Drive'}
            </button>
            <button
              type="button"
              onClick={() => setShowNewFolder(false)}
              className="min-h-[44px] px-3.5 rounded-xl text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 text-sm font-medium"
            >
              Cancelar
            </button>
          </div>
        </form>
      )}

      {/* Folder Filter Tabs */}
      <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
        <button
          type="button"
          onClick={() => setSelectedFolderId('')}
          className={`min-h-[40px] px-3.5 rounded-xl text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
            selectedFolderId === ''
              ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900'
              : 'bg-white dark:bg-[#161B22] border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
          }`}
        >
          Todos los PDF
        </button>

        {folders.map((folder) => (
          <button
            key={folder.id}
            type="button"
            onClick={() => setSelectedFolderId(folder.id)}
            className={`min-h-[40px] px-3.5 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 ${
              selectedFolderId === folder.id
                ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900'
                : 'bg-white dark:bg-[#161B22] border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            <Folder className="w-3.5 h-3.5" />
            <span>{folder.name}</span>
          </button>
        ))}
      </div>

      {/* Error Notice */}
      {error && (
        <div className="rounded-xl bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/20 p-4 flex items-center justify-between gap-3">
          <p className="text-xs text-rose-700 dark:text-rose-200">{error}</p>
          <button
            type="button"
            onClick={loadDriveData}
            className="text-xs font-semibold text-rose-700 dark:text-rose-200 underline shrink-0"
          >
            Reintentar
          </button>
        </div>
      )}

      {/* Loading Skeletons */}
      {loading && (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {[0, 1, 2].map((i) => (
            <div
              key={i}
              className="h-24 rounded-2xl bg-white dark:bg-[#161B22] border border-slate-200 dark:border-slate-800 p-4 animate-pulse space-y-3"
            >
              <div className="h-4 w-2/3 bg-slate-200 dark:bg-slate-800 rounded" />
              <div className="h-3 w-1/3 bg-slate-100 dark:bg-slate-800/70 rounded" />
            </div>
          ))}
        </div>
      )}

      {/* Real Empty State */}
      {!loading && files.length === 0 && (
        <div className="rounded-2xl bg-white dark:bg-[#161B22] border border-slate-200 dark:border-slate-800 p-10 text-center space-y-4">
          <div className="w-12 h-12 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-400 flex items-center justify-center mx-auto">
            <FileText className="w-6 h-6" />
          </div>
          <div className="space-y-1">
            <h3 className="font-display text-base font-semibold text-slate-900 dark:text-white">
              Aún no hay PDFs en esta carpeta de Google Drive
            </h3>
            <p className="text-sm text-slate-500 dark:text-slate-400 max-w-md mx-auto">
              Abre cualquiera de tus documentos escaneados (o compila varios juntos) y elige «Subir a Google Drive» para organizarlos aquí.
            </p>
          </div>
          <button
            type="button"
            onClick={onNavigateToDocuments}
            className="min-h-[44px] px-5 rounded-xl bg-[#0F9D7E] hover:bg-[#0B8268] text-white text-sm font-semibold transition-colors"
          >
            Ir a mis documentos
          </button>
        </div>
      )}

      {/* Drive Files List */}
      {!loading && files.length > 0 && (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {files.map((file) => (
            <article
              key={file.id}
              className="rounded-2xl bg-white dark:bg-[#161B22] border border-slate-200 dark:border-slate-800 p-4 flex items-center justify-between gap-3"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-11 h-11 rounded-xl bg-[#0F9D7E]/10 text-[#0F9D7E] flex items-center justify-center shrink-0">
                  <FileText className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                    {file.name}
                  </h3>
                  <div className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-0.5">
                    {formatBytes(file.size)}
                    {file.modifiedTime ? ` · ${formatDate(file.modifiedTime)}` : ''}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                {file.webViewLink && (
                  <a
                    href={file.webViewLink}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={`Abrir ${file.name} en Google Drive`}
                    className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl text-slate-500 hover:text-[#0F9D7E] hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                  >
                    <ExternalLink className="w-4 h-4" />
                  </a>
                )}
                <button
                  type="button"
                  onClick={() => setFilePendingDelete(file)}
                  aria-label={`Eliminar ${file.name} de Google Drive`}
                  className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-500/10 transition-colors"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </article>
          ))}
        </div>
      )}

      {/* Mandatory Confirmation Dialog Before Deleting Any User File in Google Drive */}
      <ConfirmDialog
        open={!!filePendingDelete}
        title="¿Eliminar archivo de Google Drive?"
        description={
          filePendingDelete
            ? `Se eliminará permanentemente «${filePendingDelete.name}» de tu cuenta de Google Drive. Esta acción no se puede deshacer.`
            : ''
        }
        confirmLabel="Eliminar de Drive"
        loading={isDeleting}
        onConfirm={handleConfirmDeleteDriveFile}
        onCancel={() => setFilePendingDelete(null)}
      />
    </div>
  );
};
