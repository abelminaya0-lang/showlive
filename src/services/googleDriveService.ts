import { DriveFolder, DriveMusicFile } from '../types/showlive';
import { ensurePlayableMediaBlob, recoverPlayableObjectUrl } from '../audio/universalAudio';

const DRIVE_FILES_API = 'https://www.googleapis.com/drive/v3/files';

export class DriveAuthError extends Error {
  status: number;
  constructor(message: string, status = 401) {
    super(message);
    this.name = 'DriveAuthError';
    this.status = status;
  }
}

export interface CachedMediaEntry {
  objectUrl: string;
  durationSec: number;
  isVideo: boolean;
}

export interface CachedDriveTrackAnalysis {
  bpm?: number;
  musicalKey?: string;
  introStartSec?: number;
  mixInCueSec?: number;
  outroStartSec?: number;
  beatOffsetSec?: number;
  barOffsetSec?: number;
  coroStartSec?: number;
  coroMixOutSec?: number;
  coroDropInSec?: number;
}

const driveMediaCache = new Map<string, CachedMediaEntry>();
const driveDownloadInFlight = new Map<string, Promise<CachedMediaEntry>>();
const driveAnalysisMetaCache = new Map<string, CachedDriveTrackAnalysis>();

export function clearDriveMediaCache() {
  driveMediaCache.forEach((entry) => {
    if (entry.objectUrl.startsWith('blob:')) {
      URL.revokeObjectURL(entry.objectUrl);
    }
  });
  driveMediaCache.clear();
  driveDownloadInFlight.clear();
  driveAnalysisMetaCache.clear();
}

export function updateDriveMediaCacheEntry(
  fileId: string,
  objectUrl: string,
  isVideo: boolean,
  durationSec?: number
) {
  const normalizedId = fileId.startsWith('drive-') ? fileId.slice(6) : fileId;
  const prev = driveMediaCache.get(normalizedId);
  if (prev && prev.objectUrl !== objectUrl && prev.objectUrl.startsWith('blob:')) {
    URL.revokeObjectURL(prev.objectUrl);
  }
  driveMediaCache.set(normalizedId, {
    objectUrl,
    durationSec: durationSec ?? prev?.durationSec ?? 180,
    isVideo,
  });
}

export function getCachedDriveTrackAnalysis(
  fileId: string
): CachedDriveTrackAnalysis | undefined {
  const normalizedId = fileId.startsWith('drive-') ? fileId.slice(6) : fileId;
  return driveAnalysisMetaCache.get(normalizedId);
}

export function setCachedDriveTrackAnalysis(
  fileId: string,
  patch: CachedDriveTrackAnalysis
) {
  const normalizedId = fileId.startsWith('drive-') ? fileId.slice(6) : fileId;
  const prev = driveAnalysisMetaCache.get(normalizedId) || {};
  driveAnalysisMetaCache.set(normalizedId, {
    ...prev,
    ...patch,
    bpm: patch.bpm && patch.bpm > 0 ? patch.bpm : prev.bpm,
    musicalKey: patch.musicalKey || prev.musicalKey,
    introStartSec: patch.introStartSec ?? prev.introStartSec,
    mixInCueSec: patch.mixInCueSec ?? prev.mixInCueSec,
    outroStartSec: patch.outroStartSec ?? prev.outroStartSec,
    beatOffsetSec: patch.beatOffsetSec ?? prev.beatOffsetSec,
    barOffsetSec: patch.barOffsetSec ?? prev.barOffsetSec,
    coroStartSec: patch.coroStartSec ?? prev.coroStartSec,
    coroMixOutSec: patch.coroMixOutSec ?? prev.coroMixOutSec,
    coroDropInSec: patch.coroDropInSec ?? prev.coroDropInSec,
  });
}

function escapeDriveQueryValue(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

async function readDriveErrorDetails(
  res: Response
): Promise<{ message: string; reason: string }> {
  let message = `Error de Google Drive (${res.status})`;
  let reason = '';
  try {
    const json = await res.json();
    if (json?.error?.message) {
      message = String(json.error.message);
    }
    if (Array.isArray(json?.error?.errors) && json.error.errors[0]?.reason) {
      reason = String(json.error.errors[0].reason);
    }
  } catch {
    // Ignore JSON parse errors
  }
  return { message, reason };
}

function throwMappedDriveError(status: number, message: string, reason: string): never {
  if (
    status === 401 ||
    reason === 'authError' ||
    reason === 'invalidCredentials' ||
    /invalid credentials|invalid_token|unauthorized/i.test(message)
  ) {
    throw new DriveAuthError(
      'Tu sesión de Google Drive expiró. Pulsa el botón de Google para volver a conectar.',
      401
    );
  }

  if (status === 403) {
    if (
      reason === 'insufficientPermissions' ||
      reason === 'insufficientFilePermissions' ||
      reason === 'accessDenied'
    ) {
      throw new DriveAuthError(`Permiso denegado en Google Drive: ${message}`, 403);
    }
    if (reason === 'cannotDownloadFile') {
      throw new Error('El propietario de este archivo restringió su descarga en Google Drive.');
    }
    if (reason === 'cannotDownloadAbuse') {
      throw new Error(
        'Google Drive marcó este archivo para verificación y no permitió su descarga directa.'
      );
    }
    if (reason === 'downloadQuotaExceeded') {
      throw new Error(
        'Google Drive alcanzó el límite temporal de descargas para este archivo.'
      );
    }
    if (
      reason === 'rateLimitExceeded' ||
      reason === 'userRateLimitExceeded' ||
      reason === 'dailyLimitExceeded'
    ) {
      throw new Error(
        'Google Drive está saturado temporalmente. Espera unos segundos e intenta de nuevo.'
      );
    }
  }

  if (status === 404 || reason === 'notFound') {
    throw new Error('Este archivo ya no existe o fue movido en tu Google Drive.');
  }

  if (status === 429) {
    throw new Error(
      'Demasiadas solicitudes seguidas a Google Drive. Espera unos segundos e intenta de nuevo.'
    );
  }

  throw new Error(message);
}

async function fetchDriveWithRetry(
  url: string,
  token: string,
  maxRetries = 1
): Promise<Response> {
  let attempt = 0;
  while (true) {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.ok) return res;

    const retryableStatus = res.status === 429 || res.status === 500 || res.status === 502 || res.status === 503;
    if (attempt < maxRetries && retryableStatus) {
      attempt++;
      await new Promise((r) => window.setTimeout(r, 700 * attempt));
      continue;
    }

    if (attempt < maxRetries && res.status === 403) {
      const cloned = res.clone();
      const { reason } = await readDriveErrorDetails(cloned);
      if (reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded') {
        attempt++;
        await new Promise((r) => window.setTimeout(r, 700 * attempt));
        continue;
      }
    }

    return res;
  }
}

export async function listDriveFolders(token: string): Promise<DriveFolder[]> {
  const allFolders: DriveFolder[] = [];
  let pageToken: string | null = null;
  let pages = 0;

  do {
    const params = new URLSearchParams({
      q: "mimeType = 'application/vnd.google-apps.folder' and trashed = false",
      fields: 'nextPageToken,files(id,name,parents)',
      pageSize: '500',
      orderBy: 'name',
      corpora: 'allDrives',
      includeItemsFromAllDrives: 'true',
      supportsAllDrives: 'true',
    });
    if (pageToken) {
      params.set('pageToken', pageToken);
    }

    const res = await fetchDriveWithRetry(`${DRIVE_FILES_API}?${params.toString()}`, token);
    if (!res.ok) {
      const { message, reason } = await readDriveErrorDetails(res);
      throwMappedDriveError(res.status, message, reason);
    }

    const data = await res.json();
    if (Array.isArray(data.files)) {
      allFolders.push(...(data.files as DriveFolder[]));
    }
    pageToken = typeof data.nextPageToken === 'string' ? data.nextPageToken : null;
    pages++;
  } while (pageToken && pages < 4);

  return allFolders;
}

export function getDescendantFolderIds(
  rootFolderId: string,
  allFolders: DriveFolder[],
  maxIds = 60
): string[] {
  const childrenMap = new Map<string, string[]>();
  for (const folder of allFolders) {
    if (!folder.parents?.length) continue;
    for (const parentId of folder.parents) {
      const list = childrenMap.get(parentId);
      if (list) {
        list.push(folder.id);
      } else {
        childrenMap.set(parentId, [folder.id]);
      }
    }
  }

  const visited = new Set<string>([rootFolderId]);
  const queue: string[] = [rootFolderId];
  while (queue.length > 0 && visited.size < maxIds) {
    const current = queue.shift()!;
    const children = childrenMap.get(current) || [];
    for (const childId of children) {
      if (!visited.has(childId)) {
        visited.add(childId);
        queue.push(childId);
        if (visited.size >= maxIds) break;
      }
    }
  }

  return Array.from(visited);
}

/**
 * Ranks unvisited Google Drive folders so Auto DJ jumps cleanly to other
 * genre folders (siblings of the current folder first, then other leaf genre
 * folders, then any remaining folders) while avoiding ancestors of the current
 * folder so it doesn't loop back over already-played subfolders.
 */
export function orderNextDriveFolders(
  allFolders: DriveFolder[],
  currentFolderId: string | null,
  visitedFolderIds: Set<string>
): DriveFolder[] {
  if (!allFolders || allFolders.length === 0) return [];

  const folderById = new Map(allFolders.map((f) => [f.id, f]));
  const parentSetWithChildren = new Set<string>();
  for (const f of allFolders) {
    if (!f.parents?.length) continue;
    for (const p of f.parents) {
      parentSetWithChildren.add(p);
    }
  }

  // Ancestors of the current folder should be deprioritized so we don't re-open a parent over the same tracks
  const ancestorIds = new Set<string>();
  if (currentFolderId) {
    const queue = [currentFolderId];
    while (queue.length > 0) {
      const id = queue.shift()!;
      const f = folderById.get(id);
      if (!f?.parents?.length) continue;
      for (const p of f.parents) {
        if (!ancestorIds.has(p)) {
          ancestorIds.add(p);
          queue.push(p);
        }
      }
    }
  }

  const currentDescendants = currentFolderId
    ? new Set(getDescendantFolderIds(currentFolderId, allFolders, 120))
    : new Set<string>();

  const currentParents = new Set(
    currentFolderId ? folderById.get(currentFolderId)?.parents || [] : []
  );

  const candidates = allFolders.filter(
    (f) =>
      f.id !== currentFolderId &&
      !visitedFolderIds.has(f.id) &&
      !currentDescendants.has(f.id)
  );

  const scoreFolder = (f: DriveFolder): number => {
    const isSibling = Boolean(f.parents?.some((p) => currentParents.has(p)));
    const isLeaf = !parentSetWithChildren.has(f.id);
    const isAncestor = ancestorIds.has(f.id);
    if (isSibling && isLeaf) return 0;
    if (isSibling) return 1;
    if (!isAncestor && isLeaf) return 2;
    if (!isAncestor) return 3;
    return 4;
  };

  return [...candidates].sort((a, b) => {
    const diff = scoreFolder(a) - scoreFolder(b);
    if (diff !== 0) return diff;
    return a.name.localeCompare(b.name);
  });
}

export interface ListDriveMusicOptions {
  query?: string;
  folderId?: string | null;
  folderIds?: string[];
  pageToken?: string | null;
  pageSize?: number;
}

export interface ListDriveMusicResult {
  files: DriveMusicFile[];
  nextPageToken: string | null;
}

export async function listDriveMusicFiles(
  token: string,
  options: ListDriveMusicOptions = {}
): Promise<ListDriveMusicResult> {
  const { query, folderId, folderIds, pageToken, pageSize = 250 } = options;

  const mediaFilter =
    "(mimeType contains 'audio/' or mimeType contains 'video/' or mimeType = 'application/ogg' or fileExtension = 'mp3' or fileExtension = 'wav' or fileExtension = 'm4a' or fileExtension = 'm4r' or fileExtension = 'ogg' or fileExtension = 'oga' or fileExtension = 'flac' or fileExtension = 'aac' or fileExtension = 'wma' or fileExtension = 'opus' or fileExtension = 'aiff' or fileExtension = 'aif' or fileExtension = 'alac' or fileExtension = 'm4b' or fileExtension = 'mp2' or fileExtension = 'amr' or fileExtension = 'ac3' or fileExtension = 'ape' or fileExtension = 'wv' or fileExtension = 'caf' or fileExtension = 'mka' or fileExtension = 'mp4' or fileExtension = 'mov' or fileExtension = 'webm' or fileExtension = 'mkv' or fileExtension = 'avi' or fileExtension = 'm4v' or fileExtension = 'flv' or fileExtension = '3gp')";

  const clauses = ['trashed = false', mediaFilter];

  const targetFolders =
    folderIds && folderIds.length > 0
      ? folderIds.slice(0, 60)
      : folderId
      ? [folderId]
      : [];

  if (targetFolders.length === 1) {
    clauses.push(`'${escapeDriveQueryValue(targetFolders[0])}' in parents`);
  } else if (targetFolders.length > 1) {
    const parentOr = targetFolders
      .map((id) => `'${escapeDriveQueryValue(id)}' in parents`)
      .join(' or ');
    clauses.push(`(${parentOr})`);
  }

  const trimmed = query?.trim();
  if (trimmed) {
    const words = trimmed.split(/\s+/).filter(Boolean).slice(0, 8);
    for (const word of words) {
      const escaped = escapeDriveQueryValue(word);
      clauses.push(`name contains '${escaped}'`);
    }
  }

  const params = new URLSearchParams({
    q: clauses.join(' and '),
    fields: 'nextPageToken,files(id,name,mimeType,size,modifiedTime,parents,fileExtension)',
    pageSize: String(pageSize),
    orderBy: 'name',
    corpora: 'allDrives',
    includeItemsFromAllDrives: 'true',
    supportsAllDrives: 'true',
  });

  if (pageToken) {
    params.set('pageToken', pageToken);
  }

  const res = await fetchDriveWithRetry(`${DRIVE_FILES_API}?${params.toString()}`, token);
  if (!res.ok) {
    const { message, reason } = await readDriveErrorDetails(res);
    throwMappedDriveError(res.status, message, reason);
  }

  const data = await res.json();
  return {
    files: Array.isArray(data.files) ? (data.files as DriveMusicFile[]) : [],
    nextPageToken: typeof data.nextPageToken === 'string' ? data.nextPageToken : null,
  };
}

async function probeMediaPlayabilityAndDuration(
  objectUrl: string,
  isVideo: boolean
): Promise<{ playable: boolean; durationSec: number }> {
  return new Promise((resolve) => {
    const el = document.createElement(isVideo ? 'video' : 'audio');
    el.preload = 'metadata';
    let finished = false;
    const cleanup = () => {
      el.onloadedmetadata = null;
      el.onerror = null;
      try {
        el.removeAttribute('src');
        el.load();
      } catch {
        // Ignore cleanup errors
      }
    };
    const finish = (playable: boolean, durationSec: number) => {
      if (finished) return;
      finished = true;
      window.clearTimeout(timer);
      cleanup();
      resolve({ playable, durationSec });
    };
    const timer = window.setTimeout(() => finish(true, 180), 3000);
    el.onloadedmetadata = () => {
      const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 180;
      finish(true, dur);
    };
    el.onerror = () => {
      finish(false, 180);
    };
    el.src = objectUrl;
  });
}

async function fetchDriveRawMediaBlob(
  token: string,
  fileId: string
): Promise<Blob> {
  const baseUrl = `${DRIVE_FILES_API}/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`;
  let res = await fetchDriveWithRetry(baseUrl, token);

  // Retry once with acknowledgeAbuse=true ONLY if Drive requires abuse acknowledgement
  if (!res.ok && res.status === 403) {
    const cloned = res.clone();
    const { reason, message } = await readDriveErrorDetails(cloned);
    if (reason === 'cannotDownloadAbuse' || /abuse/i.test(message)) {
      res = await fetchDriveWithRetry(`${baseUrl}&acknowledgeAbuse=true`, token);
    }
  }

  if (!res.ok) {
    const { message, reason } = await readDriveErrorDetails(res);
    throwMappedDriveError(res.status, message, reason);
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/html')) {
    const retryRes = await fetchDriveWithRetry(
      `${baseUrl}&confirm=t&acknowledgeAbuse=true`,
      token
    );
    if (!retryRes.ok) {
      const { message, reason } = await readDriveErrorDetails(retryRes);
      throwMappedDriveError(retryRes.status, message, reason);
    }
    const retryType = (retryRes.headers.get('content-type') || '').toLowerCase();
    if (retryType.includes('text/html')) {
      throw new Error(
        'Google Drive devolvió una página de verificación en lugar del audio. Revisa los permisos del archivo.'
      );
    }
    return await retryRes.blob();
  }

  return await res.blob();
}

export async function downloadDriveMediaObjectUrl(
  token: string,
  file: DriveMusicFile
): Promise<CachedMediaEntry> {
  const cached = driveMediaCache.get(file.id);
  if (cached) {
    return cached;
  }

  const existingPromise = driveDownloadInFlight.get(file.id);
  if (existingPromise) {
    return existingPromise;
  }

  const task = (async (): Promise<CachedMediaEntry> => {
    const rawBlob = await fetchDriveRawMediaBlob(token, file.id);
    const prepared = await ensurePlayableMediaBlob(rawBlob, file.name, file.mimeType);

    let objectUrl = URL.createObjectURL(prepared.blob);
    let isVideo = prepared.isVideo;
    let probe = await probeMediaPlayabilityAndDuration(objectUrl, isVideo);

    // If native container probe fails (e.g. ALAC in .m4a, AC3 in .mp4/.mkv, uncommon WAV codec),
    // automatically recover via PCM converter / WebAudio / FFmpeg server before returning!
    if (!probe.playable) {
      const recoveredUrl = await recoverPlayableObjectUrl(objectUrl, file.name);
      if (objectUrl.startsWith('blob:') && recoveredUrl !== objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
      objectUrl = recoveredUrl;
      isVideo = false;
      probe = await probeMediaPlayabilityAndDuration(objectUrl, false);
      if (!probe.playable) {
        if (objectUrl.startsWith('blob:')) {
          URL.revokeObjectURL(objectUrl);
        }
        throw new Error(
          `No se pudo decodificar "${file.name}" desde Google Drive (formato o archivo dañado).`
        );
      }
    }

    const entry: CachedMediaEntry = {
      objectUrl,
      durationSec: probe.durationSec,
      isVideo,
    };
    driveMediaCache.set(file.id, entry);
    return entry;
  })();

  driveDownloadInFlight.set(file.id, task);
  try {
    return await task;
  } finally {
    if (driveDownloadInFlight.get(file.id) === task) {
      driveDownloadInFlight.delete(file.id);
    }
  }
}

export function formatDriveFileSize(sizeStr?: string): string {
  if (!sizeStr) return '';
  const bytes = Number(sizeStr);
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
