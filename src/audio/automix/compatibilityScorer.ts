import {
  CompatibilityBreakdown,
  MusicalGenre,
  TrackAnalysisProfile,
  TrackItem,
} from '../../types/showlive';
import { extractBpmFromTrackName } from '../../utils/bpmUtils';
import { evaluateHarmonicCompatibility } from '../../utils/musicalNotes';
import { evaluateBeatSyncPlan } from './beatSyncEngine';
import { clamp } from './dspTypes';
import { getWindowVocalActivity } from './vocalDetector';

const GENRE_AFFINITY: Record<MusicalGenre, Partial<Record<MusicalGenre, number>>> = {
  reggaeton_clasico: {
    reggaeton_clasico: 1.0,
    reggaeton_moderno: 0.92,
    hiphop: 0.78,
    cumbia: 0.65,
    salsa: 0.55,
  },
  reggaeton_moderno: {
    reggaeton_moderno: 1.0,
    reggaeton_clasico: 0.92,
    hiphop: 0.82,
    electronic_house: 0.64,
    cumbia: 0.62,
  },
  salsa: {
    salsa: 1.0,
    merengue: 0.78,
    cumbia: 0.74,
    bachata: 0.68,
    reggaeton_clasico: 0.55,
  },
  bachata: {
    bachata: 1.0,
    salsa: 0.72,
    cumbia: 0.68,
    reggaeton_moderno: 0.6,
  },
  cumbia: {
    cumbia: 1.0,
    salsa: 0.76,
    merengue: 0.76,
    bachata: 0.68,
    reggaeton_clasico: 0.66,
  },
  merengue: {
    merengue: 1.0,
    salsa: 0.8,
    cumbia: 0.76,
    electronic_house: 0.62,
  },
  electronic_house: {
    electronic_house: 1.0,
    merengue: 0.62,
    reggaeton_moderno: 0.64,
    hiphop: 0.58,
  },
  hiphop: {
    hiphop: 1.0,
    reggaeton_clasico: 0.78,
    reggaeton_moderno: 0.82,
    electronic_house: 0.58,
  },
  general: { general: 0.85 },
};

function getGenreAffinity(a?: MusicalGenre, b?: MusicalGenre): number {
  if (!a || !b) return 0.72;
  if (a === b) return 1.0;
  return GENRE_AFFINITY[a]?.[b] ?? GENRE_AFFINITY[b]?.[a] ?? 0.52;
}

/**
 * Computes weighted 0-100 compatibility score per exact DJ spec:
 * BPM (25%) + Structure/Phrases (25%) + Tonal/Camelot (15%) + Rhythm/Genre (15%) + Energy (10%) + Vocals (10%)
 */
export function computeTrackCompatibility(
  outgoing: {
    track?: TrackItem | null;
    profile?: TrackAnalysisProfile | null;
    effectiveBpm?: number | null;
    mixOutSec?: number;
  },
  incoming: {
    track?: TrackItem | null;
    profile?: TrackAnalysisProfile | null;
    mixInSec?: number;
  }
): CompatibilityBreakdown {
  const outProf = outgoing.profile ?? outgoing.track?.analysisProfile ?? null;
  const inProf = incoming.profile ?? incoming.track?.analysisProfile ?? null;

  const outBpm =
    outgoing.effectiveBpm ??
    outProf?.originalBpm ??
    outgoing.track?.bpm ??
    (outgoing.track?.name ? extractBpmFromTrackName(outgoing.track.name) : null);
  const inBpm =
    inProf?.originalBpm ??
    incoming.track?.bpm ??
    (incoming.track?.name ? extractBpmFromTrackName(incoming.track.name) : null);

  const sync = evaluateBeatSyncPlan(outBpm, inBpm, {
    tempoStability: inProf?.tempoStability,
    bpmConfidence: inProf?.bpmConfidence,
  });

  // 1. BPM Score (0..25)
  const absDiff = Math.abs(sync.pctDiff);
  let bpmScore = 25;
  if (!outBpm || !inBpm) {
    bpmScore = 15;
  } else if (absDiff <= 1) {
    bpmScore = 25;
  } else if (absDiff <= 3) {
    bpmScore = 23 - (absDiff - 1) * 0.8;
  } else if (absDiff <= 6) {
    bpmScore = 20 - (absDiff - 3) * 1.4;
  } else if (absDiff <= 10) {
    bpmScore = 15 - (absDiff - 6) * 1.5;
  } else {
    bpmScore = Math.max(4, 9 - (absDiff - 10) * 0.25);
  }
  if (sync.mode === 'double' || sync.mode === 'half') {
    bpmScore = Math.max(bpmScore - 1.5, 12);
  }

  // 2. Structure & Musical Phrases (0..25)
  const outPhrases = outProf?.phrases?.length ?? (outgoing.track?.barOffsetSec !== undefined ? 8 : 3);
  const inPhrases = inProf?.phrases?.length ?? (incoming.track?.barOffsetSec !== undefined ? 8 : 3);
  const outDur = outProf?.durationSec ?? outgoing.track?.durationSec ?? 180;
  const inDur = inProf?.durationSec ?? incoming.track?.durationSec ?? 180;
  const mixOutSec = outgoing.mixOutSec ?? outProf?.mixOutCueSec ?? outgoing.track?.coroMixOutSec ?? outDur * 0.72;
  const mixInSec = incoming.mixInSec ?? inProf?.mixInCueSec ?? incoming.track?.mixInCueSec ?? 0;

  const hasCleanOutHeadroom = outDur - mixOutSec >= 4;
  const hasCleanInWindow = inDur - mixInSec >= 12;
  let structureScore = 12;
  if (outPhrases >= 4 && inPhrases >= 4) structureScore += 7;
  else if (outPhrases >= 2 || inPhrases >= 2) structureScore += 4;
  if (hasCleanOutHeadroom) structureScore += 3;
  if (hasCleanInWindow) structureScore += 3;
  structureScore = clamp(structureScore, 6, 25);

  // 3. Key / Camelot Compatibility (0..15)
  const keyA = outProf?.camelotCode || outgoing.track?.camelotCode || outgoing.track?.musicalKey;
  const keyB = inProf?.camelotCode || incoming.track?.camelotCode || incoming.track?.musicalKey;
  const keyNorm = keyA && keyB ? evaluateHarmonicCompatibility(keyA, keyB) : 0.55;
  const keyScore = clamp(keyNorm * 15, 2, 15);

  // 4. Rhythm & Genre Compatibility (0..15)
  const genreA = outProf?.genre ?? outgoing.track?.genre;
  const genreB = inProf?.genre ?? incoming.track?.genre;
  const genreAffinity = getGenreAffinity(genreA, genreB);
  const bpmConfAvg = ((outProf?.bpmConfidence ?? 0.8) + (inProf?.bpmConfidence ?? 0.8)) * 0.5;
  const rhythmScore = clamp((genreAffinity * 0.75 + bpmConfAvg * 0.25) * 15, 3, 15);

  // 5. Energy Alignment (0..10)
  const eA = outProf?.energyScore ?? 72;
  const eB = inProf?.energyScore ?? 72;
  const eDiff = Math.abs(eA - eB);
  const energyScore = clamp(10 - (eDiff / 60) * 7, 3, 10);

  // 6. Vocal Compatibility (0..10)
  const outVoc = outProf
    ? getWindowVocalActivity(outProf.vocalTimeline, Math.max(0, mixOutSec - 2), mixOutSec + 6)
    : 0.35;
  const inVoc = inProf
    ? getWindowVocalActivity(inProf.vocalTimeline, mixInSec, mixInSec + 6)
    : 0.35;
  const vocalConflict = outVoc >= 0.42 && inVoc >= 0.42;
  const combinedVocalOverlap = outVoc * inVoc;
  const vocalScore = clamp(10 - combinedVocalOverlap * 16, 2, 10);

  const total = Math.round(
    clamp(bpmScore + structureScore + keyScore + rhythmScore + energyScore + vocalScore, 0, 100)
  );

  const summaryLabel =
    total >= 86
      ? 'Mezcla Óptima'
      : total >= 72
      ? 'Alta Compatibilidad'
      : total >= 55
      ? 'Compatible (Adaptable)'
      : 'Transición Especial';

  return {
    total,
    bpmScore: Number(bpmScore.toFixed(1)),
    structureScore: Number(structureScore.toFixed(1)),
    keyScore: Number(keyScore.toFixed(1)),
    rhythmScore: Number(rhythmScore.toFixed(1)),
    energyScore: Number(energyScore.toFixed(1)),
    vocalScore: Number(vocalScore.toFixed(1)),
    vocalConflict,
    bpmDiffPct: sync.pctDiff,
    syncPolicy: sync.syncPolicy,
    summaryLabel,
  };
}
