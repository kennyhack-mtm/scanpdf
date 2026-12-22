import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  ChevronDown,
  ChevronUp,
  CloudCheck,
  Download,
  FileDown,
  Files,
  GripVertical,
  ImagePlus,
  Layers,
  Moon,
  Search,
  Smartphone,
  Sun,
  Trash2,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import {
  DEFAULT_ADJUSTMENTS,
  DriveFileItem,
  ScanCaptureMode,
  ScannedDocument,
  ScannedPage,
} from './types/scanner';
import {
  deleteDocument,
  getAllDocuments,
  saveDocument,
} from './lib/storage';
import {
  detectDocumentQuad,
  loadImage,
} from './lib/vision';
import type { CapturedDraft } from './components/CameraScanner';
import type { EditableDraftPage } from './components/PageEditorModal';
import { ConfirmDialog } from './components/ConfirmDialog';
import { OfflineIndicator, PWAInstallButton } from './components/PWAInstallButton';

const CameraScanner = lazy(() =>
  import('./components/CameraScanner').then((m) => ({ default: m.CameraScanner }))
);
const PageEditorModal = lazy(() =>
  import('./components/PageEditorModal').then((m) => ({ default: m.PageEditorModal }))
);
const DocumentDetailView = lazy(() =>
  import('./components/DocumentDetailView').then((m) => ({ default: m.DocumentDetailView }))
);
const ExportPdfModal = lazy(() =>
  import('./components/ExportPdfModal').then((m) => ({ default: m.ExportPdfModal }))
);

type MainTab = 'documents' | 'compile';
type SortKey = 'recent' | 'name' | 'pages';

function formatDocDate(ts: number): string {
  const date = new Date(ts);
  const now = new Date();
  const sameDay =
    date.getDate() === now.getDate() &&
    date.getMonth() === now.getMonth() &&
    date.getFullYear() === now.getFullYear();

  if (sameDay) {
    return `Hoy ${new Intl.DateTimeFormat('es-ES', {
      hour: '2-digit',
      minute: '2-digit',
    }).format(date)}`;
  }
  return new Intl.DateTimeFormat('es-ES', {
    day: '2-digit',
    month: 'short',
    year: date.getFullYear() !== now.getFullYear() ? 'numeric' : undefined,
  }).format(date);
}

function generateDefaultDocTitle(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `Escaneo ${pad(now.getDate())}-${pad(now.getMonth() + 1)}-${now.getFullYear()} ${pad(
    now.getHours()
  )}:${pad(now.getMinutes())}`;
}

export default function App() {
  // Theme state (dark by default, synced with html.dark)
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('scanpdf_theme');
      return saved ? saved === 'dark' : true;
    } catch {
      return true;
    }
  });

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
    try {
      localStorage.setItem('scanpdf_theme', darkMode ? 'dark' : 'light');
      const androidBridge = (window as unknown as { ScanPDFAndroid?: { setDarkMode?: (dark: boolean) => void } })
        .ScanPDFAndroid;
      androidBridge?.setDarkMode?.(darkMode);
    } catch {
      // Ignore storage or bridge errors
    }
  }, [darkMode]);

  // Navigation & Library State
  const [activeTab, setActiveTab] = useState<MainTab>('documents');
  const [documents, setDocuments] = useState<ScannedDocument[]>([]);
  const [loadingVault, setLoadingVault] = useState(true);

  const [searchQuery, setSearchQuery] = useState('');
  const [sortBy, setSortBy] = useState<SortKey>('recent');

  // Active document detail view
  const [openedDocId, setOpenedDocId] = useState<string | null>(null);

  // Multi-document merge selection (ordered list of doc IDs) + drag state
  const [compileSelection, setCompileSelection] = useState<string[]>([]);
  const [draggedCompileId, setDraggedCompileId] = useState<string | null>(null);
  const [dragOverCompileId, setDragOverCompileId] = useState<string | null>(null);

  // Active Modals: Camera, Editor, Export, Delete confirm
  const [cameraModal, setCameraModal] = useState<{
    open: boolean;
    mode: ScanCaptureMode;
    appendToDocId?: string;
  }>({ open: false, mode: 'single' });

  const [editorSession, setEditorSession] = useState<{
    mode: 'create' | 'edit' | 'append';
    targetDocId?: string;
    initialTitle: string;
    initialStep: 'crop' | 'enhance';
    initialPageIndex?: number;
    pages: EditableDraftPage[];
  } | null>(null);

  const [exportDocs, setExportDocs] = useState<ScannedDocument[] | null>(null);
  const [docPendingDelete, setDocPendingDelete] = useState<ScannedDocument | null>(null);
  const [isImportingGallery, setIsImportingGallery] = useState(false);

  // Google Drive Auth State (in-memory token only, used in ExportPdfModal)
  const [driveUser, setDriveUser] = useState<User | null>(null);
  const [driveToken, setDriveToken] = useState<string | null>(null);
  const [isSigningInDrive, setIsSigningInDrive] = useState(false);

  const quickImportInputRef = useRef<HTMLInputElement | null>(null);

  // Load IndexedDB vault on boot without seeding sample documents
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const docs = await getAllDocuments();
        if (cancelled) return;

        // Clean up any previously auto-seeded sample documents while keeping user scans intact
        const legacySampleIds = new Set([
          'sample_12mp_plano_tecnico',
          'sample_12mp_informe_clinico',
        ]);
        const userDocs: ScannedDocument[] = [];
        for (const doc of docs) {
          if (legacySampleIds.has(doc.id)) {
            deleteDocument(doc.id).catch(() => {});
          } else {
            userDocs.push(doc);
          }
        }
        setDocuments(userDocs);
      } catch (err) {
        console.error('Error loading local document vault:', err);
      } finally {
        if (!cancelled) setLoadingVault(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  // Initialize Google Drive Firebase Auth listener lazily only when Export modal is opened
  const driveAuthInitRef = useRef(false);
  useEffect(() => {
    if (!exportDocs || exportDocs.length === 0 || driveAuthInitRef.current) return;
    driveAuthInitRef.current = true;
    let unsub: (() => void) | undefined;
    import('./lib/googleDrive')
      .then(({ initDriveAuth }) => {
        unsub = initDriveAuth(
          (user, token) => {
            setDriveUser(user);
            setDriveToken(token);
          },
          () => {
            setDriveUser(null);
            setDriveToken(null);
          }
        );
      })
      .catch(() => {
        driveAuthInitRef.current = false;
      });
    return () => {
      unsub?.();
      driveAuthInitRef.current = false;
    };
  }, [exportDocs]);

  const handleDriveSignIn = useCallback(async (): Promise<string | null> => {
    setIsSigningInDrive(true);
    try {
      const { signInWithGoogleDrive } = await import('./lib/googleDrive');
      const res = await signInWithGoogleDrive();
      setDriveUser(res.user);
      setDriveToken(res.accessToken);
      return res.accessToken;
    } catch (err: unknown) {
      console.error('Google Drive sign-in error:', err);
      return null;
    } finally {
      setIsSigningInDrive(false);
    }
  }, []);

  const handleDriveAuthExpired = useCallback(() => {
    import('./lib/googleDrive')
      .then(({ clearDriveToken }) => clearDriveToken())
      .catch(() => {});
    setDriveToken(null);
  }, []);

  // Persist document updates
  const upsertDocument = useCallback(async (doc: ScannedDocument) => {
    await saveDocument(doc);
    setDocuments((prev) => {
      const exists = prev.some((d) => d.id === doc.id);
      const next = exists ? prev.map((d) => (d.id === doc.id ? doc : d)) : [doc, ...prev];
      return next.sort((a, b) => b.updatedAt - a.updatedAt);
    });
  }, []);

  const handleDeleteDocument = useCallback(async (doc: ScannedDocument) => {
    await deleteDocument(doc.id);
    setDocuments((prev) => prev.filter((d) => d.id !== doc.id));
    setCompileSelection((prev) => prev.filter((id) => id !== doc.id));
    setOpenedDocId((prev) => (prev === doc.id ? null : prev));
    setDocPendingDelete(null);
  }, []);


  // Camera completion -> open perspective crop & filter studio
  const handleCameraComplete = (captures: CapturedDraft[], _mode: ScanCaptureMode) => {
    const appendDocId = cameraModal.appendToDocId;
    setCameraModal({ open: false, mode: 'single' });
    if (captures.length === 0) return;

    const draftPages: EditableDraftPage[] = captures.map((c) => ({
      id: c.id,
      originalDataUrl: c.originalDataUrl,
      quad: c.quad,
      rotation: 0,
      filter: 'magic',
      adjustments: { ...DEFAULT_ADJUSTMENTS },
    }));

    if (appendDocId) {
      const existing = documents.find((d) => d.id === appendDocId);
      setEditorSession({
        mode: 'append',
        targetDocId: appendDocId,
        initialTitle: existing?.title || generateDefaultDocTitle(),
        initialStep: 'crop',
        pages: draftPages,
      });
    } else {
      setEditorSession({
        mode: 'create',
        initialTitle: generateDefaultDocTitle(),
        initialStep: 'crop',
        pages: draftPages,
      });
    }
  };

  // Direct gallery import from library -> opens crop & filter studio
  const handleQuickGalleryImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    setIsImportingGallery(true);
    try {
      const drafts: EditableDraftPage[] = [];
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
        drafts.push({
          id: `imp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          originalDataUrl: normalizedUrl,
          quad,
          rotation: 0,
          filter: 'magic',
          adjustments: { ...DEFAULT_ADJUSTMENTS },
        });
      }
      if (drafts.length > 0) {
        const firstBase = files[0].name.replace(/\.[^.]+$/, '');
        setEditorSession({
          mode: 'create',
          initialTitle: files.length === 1 ? firstBase : generateDefaultDocTitle(),
          initialStep: 'crop',
          pages: drafts,
        });
      }
    } finally {
      setIsImportingGallery(false);
      e.target.value = '';
    }
  };

  // Save finalized pages from PageEditorModal and open Export PDF modal directly
  const handleEditorSave = async (title: string, savedPages: ScannedPage[]) => {
    if (!editorSession) return;
    const now = Date.now();
    let savedDoc: ScannedDocument | null = null;

    if (editorSession.mode === 'create') {
      const newDoc: ScannedDocument = {
        id: `doc_${now}_${Math.random().toString(36).slice(2, 6)}`,
        title,
        folderId: 'general',
        pages: savedPages,
        createdAt: now,
        updatedAt: now,
      };
      await upsertDocument(newDoc);
      savedDoc = newDoc;
      setEditorSession(null);
      setActiveTab('documents');
      setOpenedDocId(newDoc.id);
    } else if (editorSession.mode === 'edit' && editorSession.targetDocId) {
      const existing = documents.find((d) => d.id === editorSession.targetDocId);
      if (existing) {
        const updatedDoc: ScannedDocument = {
          ...existing,
          title,
          pages: savedPages,
          updatedAt: now,
        };
        await upsertDocument(updatedDoc);
        savedDoc = updatedDoc;
      }
      setEditorSession(null);
    } else if (editorSession.mode === 'append' && editorSession.targetDocId) {
      const existing = documents.find((d) => d.id === editorSession.targetDocId);
      if (existing) {
        const updatedDoc: ScannedDocument = {
          ...existing,
          title,
          pages: [...existing.pages, ...savedPages],
          updatedAt: now,
        };
        await upsertDocument(updatedDoc);
        savedDoc = updatedDoc;
      }
      setEditorSession(null);
    }

    if (savedDoc) {
      setExportDocs([savedDoc]);
    }
  };

  const handleOpenEditPages = (
    doc: ScannedDocument,
    initialStep: 'crop' | 'enhance',
    pageIndex = 0
  ) => {
    setEditorSession({
      mode: 'edit',
      targetDocId: doc.id,
      initialTitle: doc.title,
      initialStep,
      initialPageIndex: pageIndex,
      pages: doc.pages.map((p) => ({
        id: p.id,
        originalDataUrl: p.originalDataUrl,
        quad: p.quad,
        rotation: p.rotation,
        filter: p.filter,
        adjustments: { ...p.adjustments },
        processedDataUrl: p.processedDataUrl,
        thumbnailDataUrl: p.thumbnailDataUrl,
        width: p.width,
        height: p.height,
      })),
    });
  };

  const handleDriveUploaded = useCallback(
    async (file: DriveFileItem, sourceDocIds: string[]) => {
      if (sourceDocIds.length === 1) {
        const target = documents.find((d) => d.id === sourceDocIds[0]);
        if (target) {
          await upsertDocument({
            ...target,
            driveFileId: file.id,
            driveWebViewLink: file.webViewLink,
            driveUploadedAt: Date.now(),
          });
        }
      }
    },
    [documents, upsertDocument]
  );

  // Filtered & sorted documents
  const filteredDocuments = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = documents.filter((doc) => {
      if (q && !doc.title.toLowerCase().includes(q)) return false;
      return true;
    });
    return [...list].sort((a, b) => {
      if (sortBy === 'name') return a.title.localeCompare(b.title);
      if (sortBy === 'pages') return b.pages.length - a.pages.length;
      return b.updatedAt - a.updatedAt;
    });
  }, [documents, searchQuery, sortBy]);

  const openedDoc = useMemo(
    () => (openedDocId ? documents.find((d) => d.id === openedDocId) || null : null),
    [documents, openedDocId]
  );

  // Merge helpers (checkbox, arrows, and drag & drop)
  const toggleCompileDoc = (docId: string) => {
    setCompileSelection((prev) =>
      prev.includes(docId) ? prev.filter((id) => id !== docId) : [...prev, docId]
    );
  };

  const moveCompileDoc = (docId: string, dir: -1 | 1) => {
    setCompileSelection((prev) => {
      const idx = prev.indexOf(docId);
      const target = idx + dir;
      if (idx < 0 || target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(idx, 1);
      copy.splice(target, 0, item);
      return copy;
    });
  };

  const reorderCompileDoc = (fromId: string, toId: string) => {
    if (fromId === toId) return;
    setCompileSelection((prev) => {
      const fromIdx = prev.indexOf(fromId);
      const toIdx = prev.indexOf(toId);
      if (fromIdx < 0 || toIdx < 0) return prev;
      const copy = [...prev];
      const [item] = copy.splice(fromIdx, 1);
      copy.splice(toIdx, 0, item);
      return copy;
    });
  };

  const selectedCompileDocs = useMemo(
    () =>
      compileSelection
        .map((id) => documents.find((d) => d.id === id))
        .filter((d): d is ScannedDocument => !!d),
    [compileSelection, documents]
  );

  const totalCompilePages = useMemo(
    () => selectedCompileDocs.reduce((acc, d) => acc + d.pages.length, 0),
    [selectedCompileDocs]
  );

  return (
    <div className="min-h-dvh flex flex-col bg-[#F6F7F9] dark:bg-[#0D1117] text-slate-900 dark:text-slate-100">
      <input
        ref={quickImportInputRef}
        type="file"
        accept="image/*"
        multiple
        onChange={handleQuickGalleryImport}
        className="hidden"
      />

      {/* Strict 3-Zone Top Bar Contract */}
      <header className="sticky top-0 z-30 h-14 bg-white/92 dark:bg-[#141A21]/92 backdrop-blur-md border-b border-slate-200 dark:border-slate-800">
        <div className="max-w-7xl mx-auto h-full px-4 sm:px-6 lg:px-8 flex items-center justify-between gap-8">
          {/* Zone 1: Single-element Brand Wordmark */}
          <button
            type="button"
            onClick={() => {
              setOpenedDocId(null);
              setActiveTab('documents');
            }}
            className="font-display text-lg font-extrabold tracking-tight text-slate-900 dark:text-white whitespace-nowrap shrink-0"
          >
            ScanPDF
          </button>

          {/* Zone 2: Clean single-line navigation links */}
          <nav
            aria-label="Navegación principal"
            className="hidden md:flex items-center gap-7 text-sm font-medium"
          >
            <button
              type="button"
              onClick={() => {
                setOpenedDocId(null);
                setActiveTab('documents');
              }}
              className={`py-1 transition-colors whitespace-nowrap shrink-0 ${
                activeTab === 'documents'
                  ? 'text-[#0F9D7E] font-semibold'
                  : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              Documentos
            </button>
            <button
              type="button"
              onClick={() => {
                setOpenedDocId(null);
                setActiveTab('compile');
              }}
              className={`py-1 transition-colors whitespace-nowrap shrink-0 ${
                activeTab === 'compile'
                  ? 'text-[#0F9D7E] font-semibold'
                  : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              Juntar PDF
            </button>
          </nav>

          {/* Zone 3: Single Primary Action */}
          <div className="flex items-center shrink-0">
            <button
              type="button"
              onClick={() => setCameraModal({ open: true, mode: 'single' })}
              className="min-h-[40px] px-4 rounded-xl bg-[#0F9D7E] hover:bg-[#0B8268] text-white text-xs sm:text-sm font-semibold flex items-center gap-2 transition-colors whitespace-nowrap shrink-0"
            >
              <Camera className="w-4 h-4" />
              <span>Escanear</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Responsive Workspace */}
      <main className="flex-1 w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-6">
        {openedDoc ? (
          <Suspense
            fallback={
              <div className="py-20 text-center text-sm text-slate-500 dark:text-slate-400">
                Cargando documento...
              </div>
            }
          >
            <DocumentDetailView
              document={openedDoc}
              onBack={() => setOpenedDocId(null)}
              onUpdateDocument={upsertDocument}
              onEditPages={handleOpenEditPages}
              onScanMorePages={(docId) =>
                setCameraModal({ open: true, mode: 'multi', appendToDocId: docId })
              }
              onOpenExport={(doc) => setExportDocs([doc])}
              onDeleteDocument={handleDeleteDocument}
            />
          </Suspense>
        ) : activeTab === 'compile' ? (
          /* Multi-Document Merge Workspace */
          <div className="space-y-6 pb-28 lg:pb-12">
            <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 pb-5 border-b border-slate-200 dark:border-slate-800">
              <div className="space-y-1">
                <h1 className="font-display text-2xl font-bold text-slate-900 dark:text-white">
                  Junta varios PDF en un solo documento
                </h1>
                <p className="text-sm text-slate-600 dark:text-slate-400">
                  Selecciona y ordena los documentos que quieres unir en un solo archivo PDF.
                </p>
              </div>

              <button
                type="button"
                onClick={() => {
                  if (selectedCompileDocs.length > 0) {
                    setExportDocs(selectedCompileDocs);
                  }
                }}
                disabled={selectedCompileDocs.length === 0}
                className="min-h-[46px] px-5 rounded-xl bg-[#0F9D7E] hover:bg-[#0B8268] disabled:opacity-45 text-white text-sm font-semibold flex items-center justify-center gap-2 transition-colors whitespace-nowrap shrink-0"
              >
                <FileDown className="w-4 h-4" />
                <span>
                  Juntar PDF ({totalCompilePages} {totalCompilePages === 1 ? 'pág' : 'págs'})
                </span>
              </button>
            </div>

            {documents.length === 0 ? (
              <div className="rounded-2xl bg-white dark:bg-[#161B22] border border-slate-200 dark:border-slate-800 p-10 text-center space-y-4">
                <div className="w-12 h-12 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-400 flex items-center justify-center mx-auto">
                  <Layers className="w-6 h-6" />
                </div>
                <div className="space-y-1">
                  <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                    Escanea tus primeros documentos para juntarlos
                  </h2>
                  <p className="text-sm text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                    Cuando tengas uno o varios documentos en tu biblioteca, podrás unirlos aquí en un único archivo PDF.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setCameraModal({ open: true, mode: 'multi' })}
                  className="min-h-[44px] px-5 rounded-xl bg-[#0F9D7E] hover:bg-[#0B8268] text-white text-sm font-semibold transition-colors"
                >
                  Escanear multi-página
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
                {/* Left: Available Documents Picker */}
                <section className="lg:col-span-7 space-y-3">
                  <h2 className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                    Documentos disponibles ({documents.length})
                  </h2>
                  <div className="space-y-2.5">
                    {documents.map((doc) => {
                      const orderIdx = compileSelection.indexOf(doc.id);
                      const checked = orderIdx !== -1;
                      return (
                        <button
                          key={doc.id}
                          type="button"
                          onClick={() => toggleCompileDoc(doc.id)}
                          className={`w-full text-left p-3.5 rounded-2xl border flex items-center gap-3.5 transition-colors ${
                            checked
                              ? 'bg-emerald-50/60 dark:bg-emerald-500/10 border-[#0F9D7E]'
                              : 'bg-white dark:bg-[#161B22] border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
                          }`}
                        >
                          <div
                            className={`w-6 h-6 rounded-lg border flex items-center justify-center shrink-0 text-xs font-mono font-bold ${
                              checked
                                ? 'bg-[#0F9D7E] border-[#0F9D7E] text-white'
                                : 'border-slate-300 dark:border-slate-600'
                            }`}
                          >
                            {checked ? orderIdx + 1 : ''}
                          </div>

                          <img
                            src={doc.pages[0]?.thumbnailDataUrl || doc.pages[0]?.processedDataUrl}
                            alt={doc.title}
                            className="w-11 h-14 object-cover rounded-lg border border-slate-200 dark:border-slate-700 bg-white shrink-0"
                          />

                          <div className="flex-1 min-w-0">
                            <div className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                              {doc.title}
                            </div>
                            <div className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-0.5">
                              {doc.pages.length} {doc.pages.length === 1 ? 'página' : 'páginas'} ·{' '}
                              {formatDocDate(doc.updatedAt)}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </section>

                {/* Right: Ordered Merge Structure Preview (Drag & Drop + Arrows) */}
                <aside className="lg:col-span-5 rounded-2xl bg-white dark:bg-[#161B22] border border-slate-200 dark:border-slate-800 p-5 space-y-4">
                  <div className="flex items-center justify-between">
                    <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                      Orden del PDF final
                    </h2>
                    <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      {totalCompilePages} {totalCompilePages === 1 ? 'pág' : 'págs'}
                    </span>
                  </div>

                  {selectedCompileDocs.length === 0 ? (
                    <p className="text-sm text-slate-500 dark:text-slate-400 py-6 text-center">
                      Toca los documentos de la izquierda para añadirlos y ordénalos arrastrando o con las flechas.
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {selectedCompileDocs.map((doc, i) => {
                        const isDragging = draggedCompileId === doc.id;
                        const isDropTarget =
                          dragOverCompileId === doc.id && draggedCompileId !== doc.id;
                        return (
                          <div
                            key={doc.id}
                            draggable
                            onDragStart={(e) => {
                              setDraggedCompileId(doc.id);
                              e.dataTransfer.effectAllowed = 'move';
                              e.dataTransfer.setData('text/plain', doc.id);
                            }}
                            onDragOver={(e) => {
                              e.preventDefault();
                              e.dataTransfer.dropEffect = 'move';
                              if (dragOverCompileId !== doc.id) {
                                setDragOverCompileId(doc.id);
                              }
                            }}
                            onDragLeave={() => {
                              if (dragOverCompileId === doc.id) {
                                setDragOverCompileId(null);
                              }
                            }}
                            onDrop={(e) => {
                              e.preventDefault();
                              const fromId =
                                draggedCompileId || e.dataTransfer.getData('text/plain');
                              if (fromId && fromId !== doc.id) {
                                reorderCompileDoc(fromId, doc.id);
                              }
                              setDraggedCompileId(null);
                              setDragOverCompileId(null);
                            }}
                            onDragEnd={() => {
                              setDraggedCompileId(null);
                              setDragOverCompileId(null);
                            }}
                            className={`flex items-center justify-between gap-2 p-2.5 rounded-xl border transition-all cursor-grab active:cursor-grabbing ${
                              isDropTarget
                                ? 'bg-emerald-50/80 dark:bg-emerald-500/15 border-[#0F9D7E] ring-1 ring-[#0F9D7E]/40'
                                : 'bg-slate-50 dark:bg-[#0D1117] border-slate-200/80 dark:border-slate-800'
                            } ${isDragging ? 'opacity-45' : 'opacity-100'}`}
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <GripVertical className="w-4 h-4 text-slate-400 shrink-0" />
                              <div className="min-w-0">
                                <div className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                                  {i + 1}. {doc.title}
                                </div>
                                <div className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                                  {doc.pages.length} {doc.pages.length === 1 ? 'página' : 'páginas'}
                                </div>
                              </div>
                            </div>

                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                type="button"
                                onClick={() => moveCompileDoc(doc.id, -1)}
                                disabled={i === 0}
                                aria-label="Subir documento"
                                className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg hover:bg-slate-200 dark:hover:bg-slate-800 disabled:opacity-30"
                              >
                                <ChevronUp className="w-4 h-4" />
                              </button>
                              <button
                                type="button"
                                onClick={() => moveCompileDoc(doc.id, 1)}
                                disabled={i === selectedCompileDocs.length - 1}
                                aria-label="Bajar documento"
                                className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg hover:bg-slate-200 dark:hover:bg-slate-800 disabled:opacity-30"
                              >
                                <ChevronDown className="w-4 h-4" />
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </aside>
              </div>
            )}
          </div>
        ) : (
          /* Main Documents Library Tab */
          <div className="space-y-6 pb-28 lg:pb-12">
            {/* Workspace Toolbar (Search, Quick Modes, Gallery Import, Theme, PWA Install) */}
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div className="flex flex-1 items-center gap-2.5">
                <div className="relative flex-1 max-w-md">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Buscar documentos escaneados..."
                    aria-label="Buscar documentos"
                    className="w-full min-h-[44px] pl-10 pr-3.5 rounded-xl bg-white dark:bg-[#161B22] border border-slate-200 dark:border-slate-800 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 outline-none focus:border-[#0F9D7E]"
                  />
                </div>

                <select
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as SortKey)}
                  aria-label="Ordenar documentos"
                  className="min-h-[44px] px-3 rounded-xl bg-white dark:bg-[#161B22] border border-slate-200 dark:border-slate-800 text-xs sm:text-sm font-medium text-slate-700 dark:text-slate-200 outline-none focus:border-[#0F9D7E]"
                >
                  <option value="recent">Más recientes</option>
                  <option value="name">Por nombre</option>
                  <option value="pages">Más páginas</option>
                </select>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => quickImportInputRef.current?.click()}
                  disabled={isImportingGallery}
                  className="min-h-[42px] px-3.5 rounded-xl bg-white dark:bg-[#161B22] border border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-2 transition-colors whitespace-nowrap"
                >
                  <ImagePlus className="w-4 h-4 text-slate-500 dark:text-slate-400" />
                  <span>{isImportingGallery ? 'Importando...' : 'Importar fotos'}</span>
                </button>

                <PWAInstallButton />

                {typeof window !== 'undefined' &&
                  window.location.protocol !== 'file:' &&
                  !(window as unknown as { ScanPDFAndroid?: unknown }).ScanPDFAndroid &&
                  !/android/i.test(navigator.userAgent || '') &&
                  !(
                    typeof window.matchMedia === 'function' &&
                    window.matchMedia('(display-mode: standalone)').matches
                  ) && (
                    <>
                      <a
                        href="/ScanPDF-AndroidStudio.zip"
                        download="ScanPDF-AndroidStudio.zip"
                        className="min-h-[42px] px-3.5 rounded-xl bg-white dark:bg-[#161B22] border border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-2 transition-colors whitespace-nowrap"
                      >
                        <Download className="w-4 h-4 text-[#0F9D7E]" />
                        <span>Android Studio (.zip)</span>
                      </a>

                      <a
                        href="/ScanPDF-Android.html"
                        download="ScanPDF-Android.html"
                        className="min-h-[42px] px-3.5 rounded-xl bg-white dark:bg-[#161B22] border border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-2 transition-colors whitespace-nowrap"
                      >
                        <Smartphone className="w-4 h-4 text-[#0F9D7E]" />
                        <span>HTML Android</span>
                      </a>
                    </>
                  )}

                <button
                  type="button"
                  onClick={() => setDarkMode((v) => !v)}
                  aria-label={darkMode ? 'Cambiar a modo claro' : 'Cambiar a modo oscuro'}
                  className="min-h-[42px] min-w-[42px] flex items-center justify-center rounded-xl bg-white dark:bg-[#161B22] border border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 transition-colors"
                >
                  {darkMode ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
                </button>
              </div>
            </div>


            {/* Content Area: Loading / Empty State / Document Cards */}
            {loadingVault ? (
              <div className="grid grid-cols-3 gap-2.5 sm:gap-4">
                {[0, 1, 2, 3, 4, 5].map((i) => (
                  <div
                    key={i}
                    className="aspect-[3/4] rounded-xl sm:rounded-2xl bg-white dark:bg-[#161B22] border border-slate-200 dark:border-slate-800 animate-pulse"
                  />
                ))}
              </div>
            ) : documents.length === 0 ? (
              /* Clean First-Run Focal Studio Card */
              <section className="rounded-3xl bg-white dark:bg-[#161B22] border border-slate-200 dark:border-slate-800 p-8 sm:p-12">
                <div className="max-w-2xl mx-auto text-center space-y-6">
                  <div className="space-y-2.5">
                    <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white text-balance">
                      Escanea documentos nítidos y compílalos en PDF
                    </h1>
                    <p className="text-sm sm:text-base text-slate-600 dark:text-slate-400 leading-relaxed max-w-xl mx-auto">
                      Detecta automáticamente los bordes del papel, endereza la perspectiva, elige entre Color mágico, Blanco y negro o Escala de grises, y guarda el PDF en tu dispositivo o en Google Drive.
                    </p>
                  </div>

                  <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-center gap-3 pt-1">
                    <button
                      type="button"
                      onClick={() => setCameraModal({ open: true, mode: 'single' })}
                      className="min-h-[48px] px-6 rounded-xl bg-[#0F9D7E] hover:bg-[#0B8268] text-white text-sm font-semibold flex items-center justify-center gap-2 transition-colors whitespace-nowrap"
                    >
                      <Camera className="w-4 h-4" />
                      <span>Escanear 1 página</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setCameraModal({ open: true, mode: 'multi' })}
                      className="min-h-[48px] px-6 rounded-xl bg-slate-900 hover:bg-slate-800 dark:bg-white dark:hover:bg-slate-100 text-white dark:text-slate-900 text-sm font-semibold flex items-center justify-center gap-2 transition-colors whitespace-nowrap"
                    >
                      <Layers className="w-4 h-4" />
                      <span>Escanear multi-página</span>
                    </button>
                  </div>

                  <div className="pt-4 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-center justify-center gap-x-6 gap-y-2 text-xs font-medium text-slate-500 dark:text-slate-400">
                    <button
                      type="button"
                      onClick={() => quickImportInputRef.current?.click()}
                      className="hover:text-[#0F9D7E] flex items-center gap-1.5 py-1 transition-colors"
                    >
                      <ImagePlus className="w-4 h-4" />
                      <span>Importar fotos existentes</span>
                    </button>
                  </div>
                </div>
              </section>
            ) : filteredDocuments.length === 0 ? (
              <div className="rounded-2xl bg-white dark:bg-[#161B22] border border-slate-200 dark:border-slate-800 p-10 text-center space-y-2">
                <p className="text-sm font-semibold text-slate-800 dark:text-slate-200">
                  No hay documentos que coincidan con tu búsqueda
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('');
                  }}
                  className="text-xs font-semibold text-[#0F9D7E] hover:underline"
                >
                  Mostrar todos los documentos
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-3 gap-2.5 sm:gap-4">
                {filteredDocuments.map((doc) => {
                  const cover = doc.pages[0]?.thumbnailDataUrl || doc.pages[0]?.processedDataUrl;
                  return (
                    <article
                      key={doc.id}
                      className="group rounded-xl sm:rounded-2xl bg-white dark:bg-[#161B22] border border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700 overflow-hidden flex flex-col transition-colors"
                    >
                      {/* Compact Thumbnail Stage */}
                      <button
                        type="button"
                        onClick={() => setOpenedDocId(doc.id)}
                        className="relative aspect-[3/4] w-full bg-slate-100 dark:bg-[#0B0F14] p-1.5 sm:p-3 flex items-center justify-center overflow-hidden text-left"
                      >
                        {doc.pages.length > 1 && (
                          <div className="absolute inset-x-3 sm:inset-x-6 top-1.5 sm:top-2.5 bottom-2.5 sm:bottom-4 rounded-xs bg-white/70 dark:bg-slate-800/70 border border-slate-200/80 dark:border-slate-700/60 rotate-2 pointer-events-none" />
                        )}
                        {cover ? (
                          <img
                            src={cover}
                            alt={doc.title}
                            className="relative z-10 max-h-full max-w-full object-contain rounded-xs shadow-md bg-white transition-transform duration-200 group-hover:scale-[1.02]"
                          />
                        ) : (
                          <Files className="w-6 h-6 sm:w-8 sm:h-8 text-slate-400" />
                        )}
                      </button>

                      {/* Compact Card Metadata & Actions */}
                      <div className="p-2 sm:p-3.5 border-t border-slate-100 dark:border-slate-800 flex-1 flex flex-col justify-between gap-1.5 sm:gap-2.5">
                        <div className="min-w-0">
                          <button
                            type="button"
                            onClick={() => setOpenedDocId(doc.id)}
                            title={doc.title}
                            className="text-left w-full font-display text-[11px] sm:text-sm font-semibold sm:font-bold leading-snug text-slate-900 dark:text-white hover:text-[#0F9D7E] transition-colors line-clamp-2 break-words"
                          >
                            {doc.title}
                          </button>

                          <div className="mt-0.5 sm:mt-1 flex items-center gap-1 text-[10px] sm:text-xs text-slate-500 dark:text-slate-400 truncate">
                            <span className="font-mono tabular-nums shrink-0">
                              {doc.pages.length} {doc.pages.length === 1 ? 'pág' : 'págs'}
                            </span>
                            <span className="hidden sm:inline" aria-hidden="true">·</span>
                            <span className="hidden sm:inline truncate">{formatDocDate(doc.updatedAt)}</span>
                          </div>

                          {doc.driveWebViewLink && (
                            <div className="mt-1 inline-flex items-center gap-1 text-[10px] sm:text-[11px] font-medium text-[#0F9D7E]">
                              <CloudCheck className="w-3 h-3 sm:w-3.5 sm:h-3.5 shrink-0" />
                              <span className="hidden sm:inline">Drive</span>
                            </div>
                          )}
                        </div>

                        <div className="flex items-center justify-between gap-1 pt-1.5 sm:pt-2 border-t border-slate-100 dark:border-slate-800">
                          <button
                            type="button"
                            onClick={() => setExportDocs([doc])}
                            aria-label={`Exportar o descargar ${doc.title}`}
                            title="Exportar PDF"
                            className="h-7 w-7 sm:min-h-[36px] sm:min-w-[36px] flex items-center justify-center rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-[#0F9D7E] hover:text-white text-slate-700 dark:text-slate-200 transition-colors"
                          >
                            <Download className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                          </button>

                          <button
                            type="button"
                            onClick={() => setDocPendingDelete(doc)}
                            aria-label={`Eliminar ${doc.title}`}
                            title="Eliminar documento"
                            className="h-7 w-7 sm:min-h-[36px] sm:min-w-[36px] flex items-center justify-center rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-500/10 transition-colors"
                          >
                            <Trash2 className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </main>

      {/* Mobile Android-Style Fixed Bottom Navigation Bar */}
      <nav
        aria-label="Navegación móvil"
        className="md:hidden fixed bottom-0 left-0 right-0 z-40 bg-white/95 dark:bg-[#141A21]/95 backdrop-blur-md border-t border-slate-200 dark:border-slate-800 pb-safe"
      >
        <div className="grid grid-cols-3 items-center h-[60px] px-2">
          <button
            type="button"
            onClick={() => {
              setOpenedDocId(null);
              setActiveTab('documents');
            }}
            className={`min-h-[48px] flex flex-col items-center justify-center gap-0.5 transition-colors ${
              activeTab === 'documents' && !openedDoc
                ? 'text-[#0F9D7E]'
                : 'text-slate-500 dark:text-slate-400'
            }`}
          >
            <Files className="w-5 h-5" />
            <span className="text-[10px] font-semibold tracking-tight">Docs</span>
          </button>

          <button
            type="button"
            onClick={() => setCameraModal({ open: true, mode: 'single' })}
            className="min-h-[48px] flex flex-col items-center justify-center gap-0.5 text-[#0F9D7E]"
          >
            <span className="w-10 h-7 rounded-xl bg-[#0F9D7E] text-white flex items-center justify-center shadow-sm">
              <Camera className="w-4 h-4" />
            </span>
            <span className="text-[10px] font-semibold tracking-tight">Escanear</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setOpenedDocId(null);
              setActiveTab('compile');
            }}
            className={`min-h-[48px] flex flex-col items-center justify-center gap-0.5 transition-colors ${
              activeTab === 'compile'
                ? 'text-[#0F9D7E]'
                : 'text-slate-500 dark:text-slate-400'
            }`}
          >
            <Layers className="w-5 h-5" />
            <span className="text-[10px] font-semibold tracking-tight">Juntar PDF</span>
          </button>
        </div>
      </nav>

      {/* Fullscreen Live Camera Scanner */}
      {cameraModal.open && (
        <Suspense
          fallback={
            <div className="fixed inset-0 z-50 bg-black flex items-center justify-center text-white text-sm">
              Iniciando cámara...
            </div>
          }
        >
          <CameraScanner
            initialMode={cameraModal.mode}
            onCancel={() => setCameraModal({ open: false, mode: 'single' })}
            onComplete={handleCameraComplete}
          />
        </Suspense>
      )}

      {/* Fullscreen Perspective Crop & Filter Editor */}
      {editorSession && (
        <Suspense
          fallback={
            <div className="fixed inset-0 z-50 bg-[#0D1117] flex items-center justify-center text-white text-sm">
              Abriendo editor...
            </div>
          }
        >
          <PageEditorModal
            initialPages={editorSession.pages}
            initialTitle={editorSession.initialTitle}
            initialStep={editorSession.initialStep}
            initialPageIndex={editorSession.initialPageIndex}
            onCancel={() => setEditorSession(null)}
            onSave={handleEditorSave}
          />
        </Suspense>
      )}

      {/* PDF Compilation & Google Drive Upload Sheet */}
      {exportDocs && exportDocs.length > 0 && (
        <Suspense fallback={null}>
          <ExportPdfModal
            documents={exportDocs}
            driveUser={driveUser}
            driveToken={driveToken}
            isSigningInDrive={isSigningInDrive}
            onRequestDriveSignIn={handleDriveSignIn}
            onDriveAuthExpired={handleDriveAuthExpired}
            onDriveUploaded={handleDriveUploaded}
            onClose={() => setExportDocs(null)}
          />
        </Suspense>
      )}

      {/* Local Document Delete Confirmation */}
      <ConfirmDialog
        open={!!docPendingDelete}
        title={docPendingDelete ? `¿Eliminar «${docPendingDelete.title}»?` : '¿Eliminar documento?'}
        description="Este documento y todas sus páginas se eliminarán del almacenamiento local de este dispositivo."
        confirmLabel="Eliminar"
        onConfirm={() => {
          if (docPendingDelete) handleDeleteDocument(docPendingDelete);
        }}
        onCancel={() => setDocPendingDelete(null)}
      />

      <OfflineIndicator />
    </div>
  );
}
