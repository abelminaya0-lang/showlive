import { Playlist, SamplerBank, TrackItem } from '../types/showlive';

const DB_NAME = 'showlive_local_db';
const DB_VERSION = 2;
const BLOB_STORE = 'media_blobs';
const ANALYSIS_STORE = 'track_analysis_cache';
const STATE_KEY = 'showlive_library_state_v1';

export interface PersistedLibraryState {
  playlists: Playlist[];
  tracks: TrackItem[];
  samplerBanks: SamplerBank[];
  activeBankId: string;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB unavailable'));
  }
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      let settled = false;
      const timer = window.setTimeout(() => {
        if (!settled) {
          settled = true;
          dbPromise = null;
          reject(new Error('IndexedDB open timeout'));
        }
      }, 1500);
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(BLOB_STORE)) {
            db.createObjectStore(BLOB_STORE);
          }
          if (!db.objectStoreNames.contains(ANALYSIS_STORE)) {
            db.createObjectStore(ANALYSIS_STORE);
          }
        };
        req.onsuccess = () => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          const db = req.result;
          db.onclose = () => {
            dbPromise = null;
          };
          resolve(db);
        };
        req.onerror = () => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          dbPromise = null;
          reject(req.error);
        };
        req.onblocked = () => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          dbPromise = null;
          reject(new Error('IndexedDB blocked'));
        };
      } catch (err) {
        if (!settled) {
          settled = true;
          window.clearTimeout(timer);
          dbPromise = null;
          reject(err);
        }
      }
    });
  }
  return dbPromise;
}

export function buildTrackAnalysisSignature(track: {
  id?: string;
  name: string;
  durationSec?: number;
}): string {
  const dur = Math.round((track.durationSec || 0) * 10) / 10;
  return `v3:${track.name.trim().toLowerCase()}|${dur}|${track.id || ''}`;
}

export async function saveTrackAnalysisProfile(
  signature: string,
  profile: Record<string, unknown>
): Promise<void> {
  if (!signature || typeof indexedDB === 'undefined') return;
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(ANALYSIS_STORE, 'readwrite');
      tx.objectStore(ANALYSIS_STORE).put(profile, signature);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore IndexedDB errors
  }
}

export async function getTrackAnalysisProfile(
  signature: string
): Promise<Record<string, unknown> | null> {
  if (!signature || typeof indexedDB === 'undefined') return null;
  try {
    const db = await openDb();
    return await new Promise<Record<string, unknown> | null>((resolve, reject) => {
      const tx = db.transaction(ANALYSIS_STORE, 'readonly');
      const req = tx.objectStore(ANALYSIS_STORE).get(signature);
      req.onsuccess = () => resolve((req.result as Record<string, unknown>) || null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function saveMediaBlob(key: string, blob: Blob): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(BLOB_STORE, 'readwrite');
      tx.objectStore(BLOB_STORE).put(blob, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore IndexedDB quota or private-mode errors
  }
}

export async function saveMediaBlobsBatch(
  entries: Array<{ key: string; blob: Blob }>
): Promise<void> {
  if (entries.length === 0) return;
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(BLOB_STORE, 'readwrite');
      const store = tx.objectStore(BLOB_STORE);
      for (const entry of entries) {
        store.put(entry.blob, entry.key);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore
  }
}

export async function getMediaBlob(key: string): Promise<Blob | null> {
  try {
    const db = await openDb();
    return await new Promise<Blob | null>((resolve, reject) => {
      const tx = db.transaction(BLOB_STORE, 'readonly');
      const req = tx.objectStore(BLOB_STORE).get(key);
      req.onsuccess = () => resolve((req.result as Blob) || null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function deleteMediaBlob(key: string): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(BLOB_STORE, 'readwrite');
      tx.objectStore(BLOB_STORE).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore
  }
}

export async function clearAllMediaBlobs(): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(BLOB_STORE, 'readwrite');
      tx.objectStore(BLOB_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore
  }
}

function getStateKey(uid?: string): string {
  return uid ? `${STATE_KEY}_${uid}` : STATE_KEY;
}

export async function rehydrateSamplerBanks(
  banks: SamplerBank[]
): Promise<SamplerBank[]> {
  const padKeys: Array<{ bankIdx: number; padIdx: number; key: string }> = [];
  banks.forEach((bank, bankIdx) => {
    bank.pads.forEach((pad, padIdx) => {
      if (pad.customAudioName) {
        padKeys.push({ bankIdx, padIdx, key: `pad:${bank.id}:${pad.id}` });
      }
    });
  });

  const rehydratedBanks: SamplerBank[] = banks.map((b) => ({
    ...b,
    pads: b.pads.map((p) => ({ ...p })),
  }));

  if (padKeys.length > 0) {
    try {
      const db = await openDb();
      await new Promise<void>((resolve) => {
        const tx = db.transaction(BLOB_STORE, 'readonly');
        const store = tx.objectStore(BLOB_STORE);
        for (const item of padKeys) {
          const req = store.get(item.key);
          req.onsuccess = () => {
            const blob = req.result as Blob | undefined;
            if (blob) {
              rehydratedBanks[item.bankIdx].pads[item.padIdx].customAudioUrl =
                URL.createObjectURL(blob);
            }
          };
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch {
      // Ignore IDB errors
    }
  }

  return rehydratedBanks;
}

export function savePersistedState(
  state: PersistedLibraryState,
  uid?: string
): void {
  try {
    const sanitized: PersistedLibraryState = {
      playlists: state.playlists,
      activeBankId: state.activeBankId,
      tracks: state.tracks.map((t) => ({
        ...t,
        // Strip transient object URLs before saving; loaded lazily from IndexedDB when needed
        audioUrl: t.sourceType === 'file' ? undefined : t.audioUrl,
        videoUrl: t.sourceType === 'file' ? undefined : t.videoUrl,
      })),
      samplerBanks: state.samplerBanks.map((b) => ({
        ...b,
        pads: b.pads.map((p) => ({
          ...p,
          customAudioUrl: undefined,
        })),
      })),
    };
    localStorage.setItem(getStateKey(uid), JSON.stringify(sanitized));
  } catch {
    // Ignore storage limit errors
  }
}

export async function loadPersistedState(
  uid?: string
): Promise<PersistedLibraryState | null> {
  try {
    const raw =
      localStorage.getItem(getStateKey(uid)) ||
      (uid ? localStorage.getItem(STATE_KEY) : null);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PersistedLibraryState;

    const playlists = Array.isArray(parsed.playlists) ? parsed.playlists : [];
    const tracks = Array.isArray(parsed.tracks) ? parsed.tracks : [];
    const banks = Array.isArray(parsed.samplerBanks)
      ? parsed.samplerBanks.filter((b) => b && typeof b.id === 'string' && Array.isArray(b.pads))
      : [];
    const rehydratedBanks = await rehydrateSamplerBanks(banks);

    return {
      playlists,
      tracks,
      samplerBanks: rehydratedBanks,
      activeBankId:
        typeof parsed.activeBankId === 'string' && parsed.activeBankId
          ? parsed.activeBankId
          : rehydratedBanks[0]?.id || '',
    };
  } catch {
    return null;
  }
}

export async function clearPersistedState(uid?: string): Promise<void> {
  localStorage.removeItem(getStateKey(uid));
  await clearAllMediaBlobs();
}

