import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  User,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';
import { DriveFileItem, DriveFolder } from '../types/scanner';

const SCOPES = ['https://www.googleapis.com/auth/drive.file'];

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);

const provider = new GoogleAuthProvider();
SCOPES.forEach((scope) => provider.addScope(scope));

// Strict in-memory token cache (never persisted in localStorage/sessionStorage)
let isSigningIn = false;
let cachedAccessToken: string | null = null;

export class DriveAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DriveAuthError';
  }
}

export function initDriveAuth(
  onAuthSuccess?: (user: User, token: string) => void,
  onAuthFailure?: () => void
) {
  return onAuthStateChanged(auth, (user: User | null) => {
    if (user) {
      if (cachedAccessToken) {
        onAuthSuccess?.(user, cachedAccessToken);
      } else if (!isSigningIn) {
        cachedAccessToken = null;
        onAuthFailure?.();
      }
    } else {
      cachedAccessToken = null;
      onAuthFailure?.();
    }
  });
}

export async function signInWithGoogleDrive(): Promise<{ user: User; accessToken: string }> {
  try {
    isSigningIn = true;
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('No se pudo obtener el token de acceso para Google Drive.');
    }
    cachedAccessToken = credential.accessToken;
    return { user: result.user, accessToken: cachedAccessToken };
  } finally {
    isSigningIn = false;
  }
}

export function getCachedDriveToken(): string | null {
  return cachedAccessToken;
}

export function clearDriveToken(): void {
  cachedAccessToken = null;
}

export async function signOutGoogleDrive(): Promise<void> {
  await auth.signOut();
  cachedAccessToken = null;
}

async function driveFetch(url: string, token: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init?.headers || {}),
      Authorization: `Bearer ${token}`,
    },
  });
  if (res.status === 401) {
    cachedAccessToken = null;
    throw new DriveAuthError('Tu sesión de Google Drive expiró. Inicia sesión nuevamente.');
  }
  return res;
}

/**
 * Lists folders created by DocuScan in Google Drive (using least-privilege drive.file scope)
 */
export async function listDriveFolders(token: string): Promise<DriveFolder[]> {
  const q = encodeURIComponent(
    "mimeType = 'application/vnd.google-apps.folder' and trashed = false"
  );
  const fields = encodeURIComponent('files(id, name, createdTime)');
  const res = await driveFetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=${fields}&orderBy=name&pageSize=50`,
    token
  );
  if (!res.ok) {
    throw new Error(`Error al leer carpetas de Google Drive (${res.status})`);
  }
  const data = await res.json();
  return (data.files || []) as DriveFolder[];
}

/**
 * Creates a new organized folder in Google Drive
 */
export async function createDriveFolder(
  token: string,
  name: string,
  parentId?: string
): Promise<DriveFolder> {
  const metadata: Record<string, unknown> = {
    name: name.trim(),
    mimeType: 'application/vnd.google-apps.folder',
  };
  if (parentId) {
    metadata.parents = [parentId];
  }
  const res = await driveFetch(
    'https://www.googleapis.com/drive/v3/files?fields=id,name,createdTime',
    token,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(metadata),
    }
  );
  if (!res.ok) {
    throw new Error(`No se pudo crear la carpeta en Google Drive (${res.status})`);
  }
  return (await res.json()) as DriveFolder;
}

/**
 * Lists PDF files uploaded by DocuScan to Google Drive
 */
export async function listDrivePdfFiles(
  token: string,
  folderId?: string
): Promise<DriveFileItem[]> {
  const clauses = ["mimeType = 'application/pdf'", 'trashed = false'];
  if (folderId) {
    clauses.push(`'${folderId}' in parents`);
  }
  const q = encodeURIComponent(clauses.join(' and '));
  const fields = encodeURIComponent(
    'files(id, name, mimeType, size, modifiedTime, webViewLink, parents)'
  );
  const res = await driveFetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=${fields}&orderBy=modifiedTime desc&pageSize=50`,
    token
  );
  if (!res.ok) {
    throw new Error(`No se pudieron cargar los documentos de Google Drive (${res.status})`);
  }
  const data = await res.json();
  return (data.files || []) as DriveFileItem[];
}

/**
 * Uploads a compiled PDF Blob to Google Drive using multipart upload
 */
export async function uploadPdfToDrive(params: {
  token: string;
  blob: Blob;
  fileName: string;
  folderId?: string;
}): Promise<DriveFileItem> {
  const { token, blob, fileName, folderId } = params;
  const metadata: Record<string, unknown> = {
    name: fileName,
    mimeType: 'application/pdf',
  };
  if (folderId) {
    metadata.parents = [folderId];
  }

  const form = new FormData();
  form.append(
    'metadata',
    new Blob([JSON.stringify(metadata)], { type: 'application/json' })
  );
  form.append('file', blob, fileName);

  const fields = encodeURIComponent(
    'id, name, mimeType, size, modifiedTime, webViewLink, parents'
  );

  const res = await driveFetch(
    `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=${fields}`,
    token,
    {
      method: 'POST',
      body: form,
    }
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Error al subir el PDF a Google Drive (${res.status}): ${errText}`);
  }

  return (await res.json()) as DriveFileItem;
}

/**
 * Deletes a file from Google Drive.
 * Callers MUST obtain explicit user confirmation via modal before invoking this.
 */
export async function deleteDriveFile(token: string, fileId: string): Promise<void> {
  const res = await driveFetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`,
    token,
    { method: 'DELETE' }
  );
  if (!res.ok && res.status !== 204) {
    throw new Error(`No se pudo eliminar el archivo de Google Drive (${res.status})`);
  }
}
