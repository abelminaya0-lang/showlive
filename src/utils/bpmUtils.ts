import { DriveMusicFile } from '../types/showlive';
import { evaluateHarmonicCompatibility } from './musicalNotes';

/**
 * Returns true if the filename carries an explicit DJ BPM tag or leading BPM prefix
 * (e.g. "Salsa [104 BPM].mp3" or "095 - Daddy Yankee.wav").
 */
export function hasExplicitBpmTag(name: string): boolean {
  if (!name) return false;
  const clean = name.replace(/\.[a-z0-9]{2,5}$/i, '').trim();
  if (/(?:^|[\s\-_([\]])(\d{2,3}(?:\.\d{1,2})?)\s*bpm(?=$|[\s\-_)\].])/i.test(clean)) {
    return true;
  }
  if (/^0*(\d{2,3}(?:\.\d)?)\s*[-–_|]\s*\S/.test(clean)) {
    const m = clean.match(/^0*(\d{2,3}(?:\.\d)?)\s*[-–_|]/);
    const n = m ? Math.round(Number(m[1])) : 0;
    return n >= 55 && n <= 205;
  }
  return false;
}

/**
 * Extracts BPM from DJ-formatted track filenames, e.g.:
 * - "090 - Ya Es Muy Tarde - Smoky.flac" -> 90
 * - "095 - 160. Daddy Yankee - Yo Voy.wav" -> 95
 * - "Salsa Mix [104 BPM].mp3" -> 104
 * - "Cumbia - 98bpm - En Vivo.wav" -> 98
 * Avoids misreading arbitrary title numbers ("100 Años", "Track 85") as BPM.
 */
export function extractBpmFromTrackName(name: string): number | null {
  if (!name) return null;
  const clean = name.replace(/\.[a-z0-9]{2,5}$/i, '').trim();

  // 1. Explicit BPM tag anywhere ("128 BPM", "95bpm", "104.5 bpm")
  const explicitMatch = clean.match(
    /(?:^|[\s\-_([\]])(\d{2,3}(?:\.\d{1,2})?)\s*bpm(?=$|[\s\-_)\].])/i
  );
  if (explicitMatch) {
    const n = Math.round(Number(explicitMatch[1]));
    if (n >= 55 && n <= 205) return n;
  }

  // 2. Leading BPM prefix ("090 - ...", "095 - 160. ...", "128_...")
  // Skip bare 2-digit track numbers like "01 - ", "12 - " unless >= 55 BPM
  const leadingMatch = clean.match(/^0*(\d{2,3}(?:\.\d)?)\s*[-–_|]\s*\S/);
  if (leadingMatch) {
    const n = Math.round(Number(leadingMatch[1]));
    if (n >= 55 && n <= 205) return n;
  }

  // 3. Bracketed BPM ("[102]", "(96)")
  const bracketMatch = clean.match(/(?:^|[\s\-_])(?:\[|\()\s*0*(\d{2,3})\s*(?:\]|\))/);
  if (bracketMatch) {
    const n = Number(bracketMatch[1]);
    if (n >= 60 && n <= 195) return n;
  }

  return null;
}

export type BpmMatchTier = 'exact' | 'good' | 'near' | 'harmonic' | 'none';

export interface BpmMatchResult {
  bpm: number | null;
  tier: BpmMatchTier;
  delta: number;
  label: string;
  score: number; // Lower is better match
}

export function evaluateBpmMatch(
  candidateBpm: number | null,
  referenceBpm: number
): BpmMatchResult {
  if (!candidateBpm || !referenceBpm || referenceBpm <= 0) {
    return {
      bpm: candidateBpm,
      tier: 'none',
      delta: Number.POSITIVE_INFINITY,
      label: '',
      score: 9999,
    };
  }

  const directDelta = Math.abs(candidateBpm - referenceBpm);

  if (directDelta === 0) {
    return {
      bpm: candidateBpm,
      tier: 'exact',
      delta: 0,
      label: `MISMO BPM · ${candidateBpm}`,
      score: 0,
    };
  }

  if (directDelta <= 2) {
    return {
      bpm: candidateBpm,
      tier: 'good',
      delta: directDelta,
      label: `±${directDelta} BPM`,
      score: directDelta,
    };
  }

  if (directDelta <= 6) {
    return {
      bpm: candidateBpm,
      tier: 'near',
      delta: directDelta,
      label: `±${directDelta} BPM`,
      score: directDelta + 2,
    };
  }

  return {
    bpm: candidateBpm,
    tier: 'none',
    delta: directDelta,
    label: '',
    score: 100 + directDelta,
  };
}

export interface DriveTrackWithBpm {
  file: DriveMusicFile;
  bpm: number | null;
  match: BpmMatchResult | null;
}

export function buildDriveTrackList(
  files: DriveMusicFile[],
  options: {
    sortByBpm: boolean;
    recommendMode: boolean;
    referenceBpm: number | null;
    excludeTrackName?: string | null;
    strictExactOnly?: boolean;
  }
): DriveTrackWithBpm[] {
  const {
    sortByBpm,
    recommendMode,
    referenceBpm,
    excludeTrackName,
    strictExactOnly = true,
  } = options;

  const enriched: DriveTrackWithBpm[] = files.map((file) => {
    const bpm = extractBpmFromTrackName(file.name);
    const match =
      recommendMode && referenceBpm ? evaluateBpmMatch(bpm, referenceBpm) : null;
    return { file, bpm, match };
  });

  if (recommendMode && referenceBpm) {
    const excludeLower = (excludeTrackName || '').toLowerCase();
    const compatible = enriched.filter((item) => {
      if (excludeLower && item.file.name.toLowerCase() === excludeLower) {
        return false;
      }
      if (!item.match) return false;
      if (strictExactOnly) {
        return item.match.tier === 'exact';
      }
      return item.match.tier === 'exact' || item.match.tier === 'good';
    });

    return compatible.sort((a, b) => {
      const sa = a.match?.score ?? 9999;
      const sb = b.match?.score ?? 9999;
      if (sa !== sb) return sa - sb;
      return a.file.name.localeCompare(b.file.name);
    });
  }

  if (sortByBpm) {
    return enriched.sort((a, b) => {
      if (a.bpm !== null && b.bpm !== null) {
        if (a.bpm !== b.bpm) return a.bpm - b.bpm;
        return a.file.name.localeCompare(b.file.name);
      }
      if (a.bpm !== null) return -1;
      if (b.bpm !== null) return 1;
      return a.file.name.localeCompare(b.file.name);
    });
  }

  return enriched;
}

export interface TempoSyncResult {
  compatible: boolean;
  ratio: number; // playbackRate applied to incoming track (0.85..1.18)
  targetBpm: number;
  incomingBaseBpm: number;
  effectiveIncomingBpm: number;
  mode: 'exact' | 'direct' | 'double' | 'half' | 'fallback';
  pctDiff: number;
  label: string;
}

/**
 * Computes the playbackRate ratio needed to beatmatch `incomingBpm` to `outgoingBpm`.
 * Supports direct 1:1 matching as well as half-time / double-time (2x / 0.5x) DJ transitions.
 */
export function computeTempoSync(
  outgoingBpm: number | null | undefined,
  incomingBpm: number | null | undefined
): TempoSyncResult {
  const out = outgoingBpm && outgoingBpm > 40 ? outgoingBpm : 0;
  const inc = incomingBpm && incomingBpm > 40 ? incomingBpm : 0;

  if (!out || !inc) {
    return {
      compatible: true,
      ratio: 1,
      targetBpm: out || inc || 100,
      incomingBaseBpm: inc || out || 100,
      effectiveIncomingBpm: inc || out || 100,
      mode: 'fallback',
      pctDiff: 0,
      label: inc ? `${Math.round(inc)} BPM` : 'AUTO SYNC',
    };
  }

  const candidates: Array<{
    effBpm: number;
    ratio: number;
    mode: 'exact' | 'direct' | 'double' | 'half';
    penalty: number;
  }> = [
    { effBpm: inc, ratio: out / inc, mode: Math.abs(out - inc) < 0.5 ? 'exact' : 'direct', penalty: 0 },
    { effBpm: inc * 2, ratio: out / (inc * 2), mode: 'double', penalty: 0.04 },
    { effBpm: inc * 0.5, ratio: out / (inc * 0.5), mode: 'half', penalty: 0.04 },
  ];

  let best = candidates[0];
  let bestScore = Number.POSITIVE_INFINITY;
  for (const c of candidates) {
    const score = Math.abs(1 - c.ratio) + c.penalty;
    if (score < bestScore) {
      bestScore = score;
      best = c;
    }
  }

  const naturalCompatible = best.ratio >= 0.8 && best.ratio <= 1.24;
  const clampedRatio = naturalCompatible
    ? Number(best.ratio.toFixed(4))
    : 1;
  const pctDiff = Math.round((clampedRatio - 1) * 1000) / 10;
  const pctText =
    pctDiff === 0 ? '0%' : `${pctDiff > 0 ? '+' : ''}${pctDiff.toFixed(1)}%`;

  const formatBpm = (b: number) =>
    Math.abs(b - Math.round(b)) < 0.15 ? `${Math.round(b)}` : `${b.toFixed(1)}`;

  const label = !naturalCompatible
    ? `${formatBpm(out)} → ${formatBpm(inc)} BPM (Drop Cut)`
    : best.mode === 'exact'
    ? `${formatBpm(inc)} BPM (Exacto)`
    : best.mode === 'double'
    ? `${formatBpm(inc)}×2 → ${formatBpm(out)} BPM (${pctText})`
    : best.mode === 'half'
    ? `${formatBpm(inc)}÷2 → ${formatBpm(out)} BPM (${pctText})`
    : `${formatBpm(inc)} → ${formatBpm(out)} BPM (${pctText})`;

  return {
    compatible: naturalCompatible,
    ratio: clampedRatio,
    targetBpm: naturalCompatible ? Math.round(out * 10) / 10 : Math.round(inc * 10) / 10,
    incomingBaseBpm: Math.round(inc * 10) / 10,
    effectiveIncomingBpm: naturalCompatible
      ? Math.round(best.effBpm * 10) / 10
      : Math.round(inc * 10) / 10,
    mode: best.mode,
    pctDiff,
    label,
  };
}

/**
 * Extracts chorus ("Coro" / "Estribillo" / "Chorus") timestamps from synced lyrics when available.
 */
export function extractChorusFromLyrics(
  lyrics?: Array<{ timeSec: number; section: string; text: string }>
): { firstChorusSec: number | null; lastChorusSec: number | null; lastChorusEndSec: number | null } {
  if (!lyrics || lyrics.length === 0) {
    return { firstChorusSec: null, lastChorusSec: null, lastChorusEndSec: null };
  }
  const coroRegex = /\b(coro|estribillo|chorus|hook|drop|preg[oó]n)\b/i;
  let firstChorusSec: number | null = null;
  let lastChorusStartIdx = -1;
  let lastChorusSec: number | null = null;

  for (let i = 0; i < lyrics.length; i++) {
    const line = lyrics[i];
    if (coroRegex.test(line.section || '') || coroRegex.test(line.text || '')) {
      if (firstChorusSec === null) firstChorusSec = line.timeSec;
      lastChorusSec = line.timeSec;
      lastChorusStartIdx = i;
    }
  }

  let lastChorusEndSec: number | null = null;
  if (lastChorusStartIdx >= 0) {
    for (let j = lastChorusStartIdx + 1; j < lyrics.length; j++) {
      const sec = lyrics[j].section || '';
      if (sec && !coroRegex.test(sec)) {
        lastChorusEndSec = lyrics[j].timeSec;
        break;
      }
    }
    if (lastChorusEndSec === null && lastChorusStartIdx < lyrics.length - 1) {
      lastChorusEndSec = lyrics[lyrics.length - 1].timeSec;
    }
  }

  return { firstChorusSec, lastChorusSec, lastChorusEndSec };
}

export interface AutoDjCandidateLike {
  id: string;
  name: string;
  bpm?: number | null;
  musicalKey?: string;
}

/**
 * Normalizes a track title/filename so duplicates across extensions, folders,
 * case/accents, or "(1)" / "(copia)" suffixes resolve to the same canonical key.
 */
export function normalizeTrackNameKey(name: string | null | undefined): string {
  if (!name) return '';
  let clean = name.trim();
  // Strip common audio/video extensions
  clean = clean.replace(
    /\.(mp3|wav|ogg|oga|m4a|m4b|aac|flac|opus|wma|aiff|aif|alac|mp2|amr|ac3|dts|ape|wv|caf|mp4|webm|mkv|mov|avi|m4v|flv|3gp)$/i,
    ''
  );
  // Strip explicit DJ BPM tags like "[128 BPM]", "(95bpm)", "- 104 BPM"
  clean = clean
    .replace(/\s*(?:[\[(]\s*\d{2,3}(?:\.\d{1,2})?\s*bpm\s*[\])]|[-–_]\s*\d{2,3}(?:\.\d{1,2})?\s*bpm\b)/gi, '')
    .trim();
  // Strip trailing duplicate download/copy markers like " (1)", " [2]", " - Copia", " - Copy"
  clean = clean
    .replace(/\s*(?:\(\d+\)|\[\d+\]|[-–_]\s*(?:copia|copy)(?:\s*\d+)?)\s*$/i, '')
    .trim();
  // Strip leading track index / BPM prefix before song title (e.g. "01 - Title", "095 - Title", "02. Title")
  clean = clean.replace(/^\d{1,3}\s*(?:[-–_.|]|\))\s+(?=[A-Za-z\u00C0-\u024F])/, '').trim();
  // Remove diacritics, lowercase, normalize separators & spacing
  clean = clean
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[_\s]+/g, ' ')
    .trim();
  return clean;
}

/**
 * Picks the smartest next song from a folder for Auto DJ:
 * avoids repeats (both by track ID and by normalized track name) until all
 * unique-named tracks in the folder have played, picks the closest beatmatch-
 * compatible BPM, and uses Camelot harmonic key compatibility as a tie-breaker.
 */
export function pickNextAutoDjCandidate<T extends AutoDjCandidateLike>(
  pool: T[],
  options: {
    currentId?: string | null;
    currentName?: string | null;
    excludeId?: string | null;
    excludeName?: string | null;
    outgoingBpm?: number | null;
    outgoingKey?: string | null;
    playedIds?: Set<string>;
    playedNames?: Set<string>;
  }
): { item: T; sync: TempoSyncResult; resetCycle: boolean } | null {
  if (!pool || pool.length === 0) return null;

  const {
    currentId,
    currentName,
    excludeId,
    excludeName,
    outgoingBpm,
    outgoingKey,
    playedIds,
    playedNames,
  } = options;

  const normCurrent = normalizeTrackNameKey(currentName);
  const normExclude = normalizeTrackNameKey(excludeName);

  const isBlockedName = (candName: string, includePlayedHistory: boolean): boolean => {
    const key = normalizeTrackNameKey(candName);
    if (!key) return false;
    if (normCurrent && key === normCurrent) return true;
    if (normExclude && key === normExclude) return true;
    if (includePlayedHistory && playedNames && playedNames.has(key)) return true;
    return false;
  };

  let unplayed = pool.filter(
    (item) =>
      item.id !== currentId &&
      item.id !== excludeId &&
      !(playedIds && playedIds.has(item.id)) &&
      !isBlockedName(item.name, true)
  );

  let resetCycle = false;
  if (unplayed.length === 0) {
    resetCycle = true;
    // Prefer any track with a DIFFERENT name from current & excluded tracks
    unplayed = pool.filter(
      (item) =>
        item.id !== currentId &&
        item.id !== excludeId &&
        !isBlockedName(item.name, false)
    );
    if (unplayed.length === 0 && normCurrent) {
      unplayed = pool.filter(
        (item) =>
          item.id !== currentId &&
          normalizeTrackNameKey(item.name) !== normCurrent
      );
    }
    if (unplayed.length === 0) {
      unplayed = pool.filter((item) => item.id !== currentId && item.id !== excludeId);
    }
    if (unplayed.length === 0) {
      unplayed = pool.filter((item) => item.id !== currentId);
    }
    if (unplayed.length === 0) {
      unplayed = pool;
    }
  }

  const refBpm = outgoingBpm && outgoingBpm > 40 ? outgoingBpm : null;
  if (!refBpm) {
    const first = unplayed[0];
    const firstBpm = first.bpm ?? extractBpmFromTrackName(first.name);
    return {
      item: first,
      sync: computeTempoSync(null, firstBpm),
      resetCycle,
    };
  }

  let bestItem = unplayed[0];
  let bestSync = computeTempoSync(
    refBpm,
    bestItem.bpm ?? extractBpmFromTrackName(bestItem.name)
  );
  let bestCost = Number.POSITIVE_INFINITY;

  unplayed.forEach((item, idx) => {
    const candBpm = item.bpm ?? extractBpmFromTrackName(item.name);
    const sync = computeTempoSync(refBpm, candBpm);
    // Prefer known BPMs with minimal tempo stretch, reward Camelot harmonic matches
    const unknownPenalty = candBpm ? 0 : 0.22;
    const incompatiblePenalty = sync.compatible ? 0 : 1.5;
    const modePenalty = sync.mode === 'double' || sync.mode === 'half' ? 0.05 : 0;
    const harmonicBonus =
      outgoingKey && item.musicalKey
        ? evaluateHarmonicCompatibility(outgoingKey, item.musicalKey) * 0.015
        : 0;
    const orderBias = idx * 0.0015;
    const cost =
      Math.abs(1 - sync.ratio) +
      unknownPenalty +
      incompatiblePenalty +
      modePenalty +
      orderBias -
      harmonicBonus;

    if (cost < bestCost) {
      bestCost = cost;
      bestItem = item;
      bestSync = sync;
    }
  });

  return {
    item: bestItem,
    sync: bestSync,
    resetCycle,
  };
}
