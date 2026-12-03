import { AutoDjCandidateLike, normalizeTrackNameKey, pickNextAutoDjCandidate, TempoSyncResult } from '../utils/bpmUtils';

export interface QueueSelectionResult<T extends AutoDjCandidateLike> {
  item: T;
  sync: TempoSyncResult;
  resetCycle: boolean;
}

/**
 * QueueManager:
 * Pure track selection, duplicate name/ID prevention, failed-track exclusion,
 * ordered-queue handling, and cycle rotation across local playlists or Google Drive folders.
 */
export function pickNextQueueTrack<T extends AutoDjCandidateLike>(
  pool: T[],
  options: {
    orderedQueueIds?: string[];
    isDriveSession?: boolean;
    failedIds?: Set<string>;
    currentId: string | null;
    currentName?: string | null;
    excludeId?: string | null;
    excludeName?: string | null;
    outgoingBpm: number | null;
    outgoingKey?: string;
    playedIds: Set<string>;
    playedNames?: Set<string>;
  }
): QueueSelectionResult<T> | null {
  if (!pool || pool.length === 0) return null;

  const healthyPool = options.failedIds && options.failedIds.size > 0
    ? pool.filter((item) => !options.failedIds!.has(item.id))
    : pool;
  const effectivePool = healthyPool.length > 0 ? healthyPool : pool;

  const qIds = options.orderedQueueIds || [];
  if (qIds.length > 0 && !options.isDriveSession) {
    const byId = new Map(effectivePool.map((p) => [p.id, p]));
    const queuedPool = qIds
      .map((id) => byId.get(id))
      .filter((p): p is T => Boolean(p));

    if (queuedPool.length > 0) {
      const normCurrent = normalizeTrackNameKey(options.currentName);
      const normExclude = normalizeTrackNameKey(options.excludeName);
      const isNameBlocked = (name: string, includePlayed: boolean) => {
        const key = normalizeTrackNameKey(name);
        if (!key) return false;
        if (normCurrent && key === normCurrent) return true;
        if (normExclude && key === normExclude) return true;
        if (includePlayed && options.playedNames && options.playedNames.has(key)) return true;
        return false;
      };

      const fresh = queuedPool.filter(
        (p) =>
          p.id !== options.currentId &&
          p.id !== options.excludeId &&
          !options.playedIds.has(p.id) &&
          !isNameBlocked(p.name, true)
      );
      const resetCycle = fresh.length === 0;
      let candidates = fresh;
      if (resetCycle) {
        candidates = queuedPool.filter(
          (p) =>
            p.id !== options.currentId &&
            p.id !== options.excludeId &&
            !isNameBlocked(p.name, false)
        );
        if (candidates.length === 0 && normCurrent) {
          candidates = queuedPool.filter(
            (p) => p.id !== options.currentId && normalizeTrackNameKey(p.name) !== normCurrent
          );
        }
        if (candidates.length === 0) {
          candidates = queuedPool.filter(
            (p) => p.id !== options.currentId && p.id !== options.excludeId
          );
        }
      }
      const chosen = candidates[0] ?? queuedPool[0];
      if (chosen) {
        return pickNextAutoDjCandidate([chosen], {
          currentId: null,
          outgoingBpm: options.outgoingBpm,
          outgoingKey: options.outgoingKey,
        })
          ? {
              ...pickNextAutoDjCandidate([chosen], {
                currentId: null,
                outgoingBpm: options.outgoingBpm,
                outgoingKey: options.outgoingKey,
              })!,
              resetCycle,
            }
          : null;
      }
    }
  }

  return pickNextAutoDjCandidate(effectivePool, options);
}

export const QueueManager = {
  pickNext: pickNextQueueTrack,
  normalizeTrackNameKey,
};
