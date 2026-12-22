import { DEFAULT_FOLDERS, FolderItem, ScannedDocument } from '../types/scanner';

const DB_NAME = 'docuscan_local_vault_v1';
const DB_VERSION = 1;
const DOCS_STORE = 'documents';
const FOLDERS_STORE = 'folders';

// In-memory fallback when opened as a standalone local HTML file in restricted Android viewers
const memoryDocs = new Map<string, ScannedDocument>();
const memoryFolders = new Map<string, FolderItem>();

function openDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') {
      resolve(null);
      return;
    }
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(DOCS_STORE)) {
          db.createObjectStore(DOCS_STORE, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(FOLDERS_STORE)) {
          db.createObjectStore(FOLDERS_STORE, { keyPath: 'id' });
        }
      };

      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function getAllDocuments(): Promise<ScannedDocument[]> {
  const db = await openDb();
  if (!db) {
    return Array.from(memoryDocs.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  }
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DOCS_STORE, 'readonly');
    const store = tx.objectStore(DOCS_STORE);
    const req = store.getAll();
    req.onsuccess = () => {
      const docs = (req.result as ScannedDocument[]) || [];
      docs.sort((a, b) => b.updatedAt - a.updatedAt);
      resolve(docs);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function saveDocument(doc: ScannedDocument): Promise<void> {
  memoryDocs.set(doc.id, doc);
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DOCS_STORE, 'readwrite');
    tx.objectStore(DOCS_STORE).put(doc);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function deleteDocument(docId: string): Promise<void> {
  memoryDocs.delete(docId);
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DOCS_STORE, 'readwrite');
    tx.objectStore(DOCS_STORE).delete(docId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getAllFolders(): Promise<FolderItem[]> {
  const db = await openDb();
  if (!db) {
    const map = new Map<string, FolderItem>();
    DEFAULT_FOLDERS.forEach((f) => map.set(f.id, f));
    memoryFolders.forEach((f) => map.set(f.id, f));
    return Array.from(map.values()).sort((a, b) => a.createdAt - b.createdAt);
  }
  return new Promise((resolve, reject) => {
    const tx = db.transaction(FOLDERS_STORE, 'readonly');
    const req = tx.objectStore(FOLDERS_STORE).getAll();
    req.onsuccess = () => {
      const custom = (req.result as FolderItem[]) || [];
      const map = new Map<string, FolderItem>();
      DEFAULT_FOLDERS.forEach((f) => map.set(f.id, f));
      custom.forEach((f) => map.set(f.id, f));
      const all = Array.from(map.values()).sort((a, b) => a.createdAt - b.createdAt);
      resolve(all);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function saveFolder(folder: FolderItem): Promise<void> {
  memoryFolders.set(folder.id, folder);
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(FOLDERS_STORE, 'readwrite');
    tx.objectStore(FOLDERS_STORE).put(folder);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function deleteFolder(folderId: string): Promise<void> {
  memoryFolders.delete(folderId);
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(FOLDERS_STORE, 'readwrite');
    tx.objectStore(FOLDERS_STORE).delete(folderId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
