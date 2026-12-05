import { AutoDjMixStyle } from '../types/showlive';
import { extractChorusFromLyrics, TempoSyncResult } from '../utils/bpmUtils';
import { evaluateHarmonicCompatibility } from '../utils/musicalNotes';
import { BeatSyncEngine, getInterpolatedBpmAt, TempoTierEvaluation } from './beatSyncEngine';
import {
  GrooveProfile,
  MixTechnique,
  MusicalPhrase,
  SongDurationMode,
  TempoGapTier,
} from './types';

export type StemDuckTarget = 'none' | 'outgoing' | 'incoming';

export interface TrackCueAnalysisLike {
  id?: string;
  name?: string;
  bpm?: number | null;
  musicalKey?: string;
  durationSec: number;
  introStartSec?: number;
  mixInCueSec?: number;
  outroStartSec?: number;
  beatOffsetSec?: number;
  barOffsetSec?: number;
  coroStartSec?: number;
  coroMixOutSec?: number;
  coroDropInSec?: number;
  bpmConfidence?: number;
  gridConfidence?: number;
  keyConfidence?: number;
  isVariableTempo?: boolean;
  hasVocalIntro?: boolean;
  segmentBpms?: Array<{ timeSec: number; bpm: number; clarity: number }>;
  grooveProfile?: GrooveProfile;
  frameStepSec?: number;
  energyCurve?: number[];
  bassCurve?: number[];
  vocalCurve?: number[];
  phrases?: MusicalPhrase[];
  breaksSec?: number[];
  dropsSec?: number[];
  lyrics?: Array<{ timeSec: number; section: string; text: string }>;
}

export interface DjTransitionPlan {
  technique: MixTechnique;
  fallbackTechnique: MixTechnique;
  durationMode: SongDurationMode;
  tempoTier: TempoGapTier;
  compatibilityScore: number; // 0..100 Musical Scoring System
  vetoReasons: string[];
  outCueSec: number;
  inCueSec: number;
  durationBars: number;
  durationSec: number;
  sync: TempoSyncResult;
  beatSyncAllowed: boolean;
  startRatio: number;
  endRatio: number;
  useEchoOut: boolean;
  useReverbTail: boolean;
  echoBeats: 0.5 | 0.75;
  useOutLoop: boolean;
  outLoopBeats: 2 | 4;
  useInLoop: boolean;
  inLoopBeats: 4 | 8;
  inLoopCueSec: number;
  stemDuckTarget: StemDuckTarget;
  harmonicScore: number;
  vocalCollisionScore: number;
  grooveCompatibility: number;
  qualityScore: number; // internal planner rank score
  maxAllowedOverlapBars: number;
  reason: string;
}

export function resolveDurationModeFromMixStyle(
  mixStyle: AutoDjMixStyle = 'coro',
  explicitMode?: SongDurationMode
): SongDurationMode {
  if (explicitMode) return explicitMode;
  if (mixStyle === 'outro') return 'cancion-completa';
  if (mixStyle === 'any') return 'inteligente-adaptativo';
  return 'dj-profesional';
}

/**
 * Computes minimum and ideal mix-out playtime window for a track given its real duration,
 * detected chorus/outro sections, and the active SongDurationMode.
 * On full club tracks (>= 155s), default `dj-profesional` lets the audience enjoy ~90–180s
 * and at least one full chorus, starting the blend early enough so the incoming track's rhythm
 * locks in underneath the chorus and assumes lead vocals right as the outgoing chorus concludes.
 */
export function computePlaytimeWindow(
  track: TrackCueAnalysisLike | null | undefined,
  durationSec: number,
  durationMode: SongDurationMode
): { minOutSec: number; targetOutSec: number; maxOutSec: number; minTailSec: number } {
  const dur = Math.max(8, durationSec || 180);
  const minTailSec = dur < 45 ? Math.max(4.5, dur * 0.24) : dur < 100 ? Math.max(8, dur * 0.18) : 13.0;
  const maxOutSec = Math.max(4.5, dur - minTailSec);
  const isFullLength = dur >= 155;

  const lyricChorus = extractChorusFromLyrics(track?.lyrics);
  const firstChorusEnd =
    lyricChorus.firstChorusSec !== null
      ? lyricChorus.firstChorusSec + 16
      : typeof track?.coroStartSec === 'number' && track.coroStartSec < dur * 0.65
      ? track.coroStartSec + 14
      : null;

  let minOutSec: number;
  let targetOutSec: number;

  switch (durationMode) {
    case 'fiesta-rapida': {
      minOutSec = isFullLength ? 55 : Math.max(4, dur * 0.42);
      const rawTarget = isFullLength ? Math.min(115, Math.max(72, dur * 0.48)) : dur * 0.56;
      targetOutSec = Math.max(minOutSec, Math.min(maxOutSec, rawTarget));
      break;
    }
    case 'discoteca': {
      minOutSec = isFullLength ? 78 : Math.max(4.5, dur * 0.5);
      const rawTarget = isFullLength ? Math.min(150, Math.max(98, dur * 0.6)) : dur * 0.64;
      targetOutSec = Math.max(minOutSec, Math.min(maxOutSec, rawTarget));
      break;
    }
    case 'evento-social': {
      minOutSec = isFullLength ? 105 : Math.max(5, dur * 0.62);
      const rawTarget = isFullLength ? Math.min(205, Math.max(135, dur * 0.76)) : dur * 0.76;
      targetOutSec = Math.max(minOutSec, Math.min(maxOutSec, rawTarget));
      break;
    }
    case 'cancion-completa': {
      minOutSec = isFullLength ? Math.max(125, dur * 0.72) : Math.max(5, dur * 0.7);
      const outro =
        typeof track?.outroStartSec === 'number' && track.outroStartSec >= minOutSec
          ? track.outroStartSec
          : dur - Math.min(24, Math.max(6, dur * 0.18));
      targetOutSec = Math.max(minOutSec, Math.min(maxOutSec, outro));
      break;
    }
    case 'inteligente-adaptativo': {
      minOutSec = dur < 45 ? Math.max(4, dur * 0.25) : Math.min(maxOutSec - 2, Math.max(18, dur * 0.26));
      const anyAnchor = Math.min(maxOutSec, Math.max(minOutSec, dur * 0.4));
      targetOutSec = anyAnchor;
      break;
    }
    case 'dj-profesional':
    default: {
      minOutSec = isFullLength ? Math.min(maxOutSec - 2, 58) : Math.max(4.5, dur * 0.45);
      const chorusIdeal =
        firstChorusEnd !== null && firstChorusEnd >= 54 && firstChorusEnd < maxOutSec - 14
          ? firstChorusEnd + 8
          : null;
      const idealCenter = isFullLength
        ? chorusIdeal !== null
          ? Math.min(165, Math.max(minOutSec + 4, chorusIdeal))
          : Math.min(165, Math.max(88, dur * 0.56))
        : dur * 0.58;
      targetOutSec = Math.max(minOutSec, Math.min(maxOutSec, idealCenter));
      break;
    }
  }

  return {
    minOutSec: Number(Math.min(maxOutSec, minOutSec).toFixed(3)),
    targetOutSec: Number(Math.max(minOutSec, Math.min(maxOutSec, targetOutSec)).toFixed(3)),
    maxOutSec: Number(maxOutSec.toFixed(3)),
    minTailSec: Number(minTailSec.toFixed(3)),
  };
}

function sampleCurveWindow(
  curve: number[] | undefined,
  frameStepSec: number,
  startSec: number,
  durSec: number,
  fallback = 0.35
): number {
  if (!curve || curve.length === 0) return fallback;
  const step = Math.max(0.1, frameStepSec || 0.5);
  const b0 = Math.max(0, Math.floor(startSec / step));
  const b1 = Math.min(curve.length - 1, Math.ceil((startSec + Math.max(0.5, durSec)) / step));
  if (b1 < b0) return fallback;
  let sum = 0;
  let cnt = 0;
  for (let b = b0; b <= b1; b++) {
    sum += curve[b];
    cnt++;
  }
  return cnt > 0 ? sum / cnt : fallback;
}

function snapSecToBar(
  sec: number,
  barOffsetSec: number,
  bpm: number,
  minSec: number,
  maxSec: number
): number {
  if (!bpm || bpm <= 40) return Number(Math.max(minSec, Math.min(maxSec, sec)).toFixed(3));
  const barSec = (60 / bpm) * 4;
  const k = Math.round((sec - barOffsetSec) / barSec);
  const snapped = barOffsetSec + k * barSec;
  return Number(Math.max(minSec, Math.min(maxSec, snapped)).toFixed(3));
}

function detectFirstMainVocalSec(inTrack: TrackCueAnalysisLike): number | null {
  const introStart = Math.max(0, inTrack.introStartSec ?? 0);
  if (inTrack.lyrics && inTrack.lyrics.length > 0) {
    const firstSung = inTrack.lyrics.find(
      (l) => l.timeSec >= introStart && !/\b(intro|instrumental|solo)\b/i.test(l.section || '')
    );
    if (firstSung) return firstSung.timeSec;
  }
  if (inTrack.phrases && inTrack.phrases.length > 0) {
    const sungPhrase = inTrack.phrases.find(
      (p) =>
        p.startSec >= introStart &&
        (p.type === 'verse' || p.type === 'chorus') &&
        p.vocalDensity >= 0.32
    );
    if (sungPhrase) return sungPhrase.startSec;
  }
  if (inTrack.vocalCurve && inTrack.vocalCurve.length >= 4 && inTrack.frameStepSec) {
    const step = inTrack.frameStepSec;
    const bStart = Math.max(0, Math.floor(introStart / step));
    const bMax = Math.min(inTrack.vocalCurve.length - 2, Math.ceil(Math.min(inTrack.durationSec * 0.55, 65) / step));
    for (let b = bStart; b <= bMax; b++) {
      if (inTrack.vocalCurve[b] >= 0.36 && inTrack.vocalCurve[b + 1] >= 0.34) {
        return Number((b * step).toFixed(2));
      }
    }
  }
  return null;
}

export function evaluateGroovePairCompatibility(
  gOut: GrooveProfile | undefined,
  gIn: GrooveProfile | undefined
): { compat: number; clashRisk: number; maxOverlapBars: number } {
  const a = gOut || 'four-on-floor';
  const b = gIn || 'four-on-floor';
  if (a === 'free-melodic' || b === 'free-melodic') {
    return { compat: 0.48, clashRisk: 0.25, maxOverlapBars: 8 };
  }
  if (a === b) {
    if (a === 'four-on-floor') {
      return { compat: 0.96, clashRisk: 0.16, maxOverlapBars: 32 };
    }
    if (a === 'latin-perc') {
      return { compat: 0.84, clashRisk: 0.38, maxOverlapBars: 16 };
    }
    return { compat: 0.94, clashRisk: 0.2, maxOverlapBars: 16 };
  }
  if (
    (a === 'four-on-floor' && b === 'dembow') ||
    (a === 'dembow' && b === 'four-on-floor')
  ) {
    return { compat: 0.72, clashRisk: 0.46, maxOverlapBars: 16 };
  }
  if (
    (a === 'halftime-urban' && b === 'four-on-floor') ||
    (a === 'four-on-floor' && b === 'halftime-urban')
  ) {
    return { compat: 0.74, clashRisk: 0.42, maxOverlapBars: 16 };
  }
  if (
    (a === 'latin-perc' && b === 'dembow') ||
    (a === 'dembow' && b === 'latin-perc')
  ) {
    return { compat: 0.58, clashRisk: 0.62, maxOverlapBars: 8 };
  }
  if (
    (a === 'latin-perc' && b === 'four-on-floor') ||
    (a === 'four-on-floor' && b === 'latin-perc')
  ) {
    return { compat: 0.52, clashRisk: 0.66, maxOverlapBars: 8 };
  }
  return { compat: 0.66, clashRisk: 0.45, maxOverlapBars: 8 };
}

function generateOutCandidates(
  outTrack: TrackCueAnalysisLike,
  currentTimeSec: number,
  durationMode: SongDurationMode,
  estMixDurationSec: number,
  isManual: boolean
): Array<{ sec: number; label: string; isBreakOrOutro: boolean; bonus: number }> {
  const dur = Math.max(8, outTrack.durationSec || 180);
  const bpm = outTrack.bpm && outTrack.bpm > 40 ? outTrack.bpm : 100;
  const barSec = (60 / bpm) * 4;
  const barOff = outTrack.barOffsetSec ?? outTrack.beatOffsetSec ?? outTrack.introStartSec ?? 0;

  if (isManual) {
    const nextBar = snapSecToBar(
      currentTimeSec + barSec * 0.25,
      barOff,
      bpm,
      currentTimeSec,
      Math.max(currentTimeSec + 0.5, dur - 2.5)
    );
    return [{ sec: nextBar, label: 'manual-now', isBreakOrOutro: false, bonus: 0.2 }];
  }

  const windowSpec = computePlaytimeWindow(outTrack, dur, durationMode);
  const floorSec = Math.max(currentTimeSec + 1.0, windowSpec.minOutSec);
  const ceilSec = Math.max(floorSec + 0.5, windowSpec.maxOutSec);

  const candidates: Array<{ sec: number; label: string; isBreakOrOutro: boolean; bonus: number }> = [];
  const pushSnap = (
    raw: number | undefined,
    label: string,
    isBreakOrOutro: boolean,
    bonus: number
  ) => {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return;
    const clamped = snapSecToBar(raw, barOff, bpm, floorSec, ceilSec);
    if (clamped >= currentTimeSec - 0.5 && clamped <= dur - 3) {
      if (!candidates.some((c) => Math.abs(c.sec - clamped) < barSec * 0.6)) {
        candidates.push({ sec: clamped, label, isBreakOrOutro, bonus });
      }
    }
  };

  if (durationMode === 'inteligente-adaptativo') {
    const quickStart = Math.max(
      floorSec,
      Math.min(ceilSec, Math.max(windowSpec.targetOutSec, currentTimeSec + barSec * 2))
    );
    pushSnap(quickStart, 'adaptive-phrase', false, 0.28);
  }

  // Handover anticipation (~72% into the blend): begin introducing incoming beat DURING outgoing chorus
  // so incoming song reaches full bass & vocal readiness right as the outgoing chorus ends!
  const anticipationLeadSec = Math.min(estMixDurationSec * 0.72, Math.max(barSec * 2, dur * 0.24));

  if (durationMode !== 'cancion-completa') {
    const lyricChorus = extractChorusFromLyrics(outTrack.lyrics);
    if (lyricChorus.lastChorusEndSec !== null && lyricChorus.lastChorusEndSec >= floorSec * 0.9) {
      pushSnap(lyricChorus.lastChorusEndSec - anticipationLeadSec, 'chorus-overlap-entry', false, 0.42);
      pushSnap(lyricChorus.lastChorusEndSec - barSec * 2, 'lyric-chorus-end', false, 0.3);
    } else if (lyricChorus.lastChorusSec !== null && lyricChorus.lastChorusSec + barSec * 4 >= floorSec * 0.9) {
      pushSnap(lyricChorus.lastChorusSec + barSec * 4 - anticipationLeadSec, 'chorus-overlap-entry', false, 0.36);
    }
    if (typeof outTrack.coroMixOutSec === 'number') {
      pushSnap(outTrack.coroMixOutSec - anticipationLeadSec, 'dsp-chorus-overlap', false, 0.38);
      pushSnap(outTrack.coroMixOutSec, 'dsp-coro-mixout', false, 0.26);
    }
  }

  if (outTrack.phrases && outTrack.phrases.length > 0) {
    for (const ph of outTrack.phrases) {
      if (ph.type === 'chorus' && ph.endSec >= floorSec && ph.endSec <= dur - 4) {
        pushSnap(ph.endSec - anticipationLeadSec, 'phrase-chorus-overlap', false, 0.38);
      }
      if (ph.startSec >= floorSec * 0.92 && ph.startSec <= ceilSec) {
        if (ph.type === 'outro' || ph.type === 'break' || ph.type === 'instrumental') {
          pushSnap(
            ph.startSec,
            `phrase-${ph.type}`,
            ph.type === 'break' || ph.type === 'outro',
            ph.type === 'break' ? 0.34 : 0.28
          );
        }
      }
    }
  }

  if (outTrack.breaksSec && outTrack.breaksSec.length > 0) {
    for (const brk of outTrack.breaksSec) {
      if (brk >= floorSec * 0.9 && brk < ceilSec) {
        pushSnap(brk, 'break', true, 0.3);
      }
    }
  }

  if (typeof outTrack.outroStartSec === 'number') {
    pushSnap(
      outTrack.outroStartSec - (durationMode === 'cancion-completa' ? barSec * 2 : anticipationLeadSec * 0.5),
      'outro',
      true,
      durationMode === 'cancion-completa' ? 0.42 : 0.26
    );
  }

  pushSnap(windowSpec.targetOutSec - anticipationLeadSec * 0.45, 'mode-target-phrase', false, 0.2);

  return candidates.sort((a, b) => a.sec - b.sec);
}

function generateInCandidates(
  inTrack: TrackCueAnalysisLike,
  durationMode: SongDurationMode,
  estMixDurationSec: number,
  isManual: boolean
): Array<{
  sec: number;
  label: string;
  isDropTarget: boolean;
  isVocalIntro: boolean;
  firstVocalSec: number | null;
  cleanLoopCueSec: number | null;
  bonus: number;
}> {
  const dur = Math.max(6, inTrack.durationSec || 180);
  const bpm = inTrack.bpm && inTrack.bpm > 40 ? inTrack.bpm : 100;
  const barSec = (60 / bpm) * 4;
  const barOff = inTrack.barOffsetSec ?? inTrack.beatOffsetSec ?? inTrack.introStartSec ?? 0;

  const introStart = Math.max(0, Math.min(dur - 4, inTrack.introStartSec ?? 0));
  const maxIntroCueCeil =
    dur < 55
      ? Math.min(dur * 0.2, introStart + Math.max(4, barSec * 2))
      : Math.min(dur * 0.25, introStart + Math.max(16, barSec * 8));
  const rawMixIn = Math.max(introStart, Math.min(dur - 4, inTrack.mixInCueSec ?? introStart));
  const mixInCue = rawMixIn <= maxIntroCueCeil ? rawMixIn : introStart;
  const firstVocalSec = detectFirstMainVocalSec(inTrack);

  // Locate cleanest low-vocal instrumental Beat-1 bar in opening intro zone (<= maxIntroCueCeil)
  let cleanLoopCueSec: number | null = null;
  if (inTrack.vocalCurve && inTrack.vocalCurve.length >= 4 && inTrack.frameStepSec) {
    const step = inTrack.frameStepSec;
    const maxScanSec = Math.min(maxIntroCueCeil, dur * 0.24, 34);
    let lowestVocal = 999;
    let k = Math.max(0, Math.ceil((introStart - barOff) / barSec));
    while (true) {
      const t = barOff + k * barSec;
      if (t > maxScanSec || t > dur - 6) break;
      const v = sampleCurveWindow(inTrack.vocalCurve, step, t, barSec * 2, 0.5);
      if (v < lowestVocal - 0.04) {
        lowestVocal = v;
        cleanLoopCueSec = Number(t.toFixed(3));
      }
      k++;
    }
    if (lowestVocal >= 0.34) {
      cleanLoopCueSec = null;
    }
  }

  const candidates: Array<{
    sec: number;
    label: string;
    isDropTarget: boolean;
    isVocalIntro: boolean;
    firstVocalSec: number | null;
    cleanLoopCueSec: number | null;
    bonus: number;
  }> = [];

  const checkVocalAt = (sec: number): boolean => {
    if (!inTrack.vocalCurve || !inTrack.frameStepSec) {
      return Boolean(inTrack.hasVocalIntro && sec < introStart + 6);
    }
    return sampleCurveWindow(inTrack.vocalCurve, inTrack.frameStepSec, sec, barSec * 1.5, 0) >= 0.36;
  };

  const pushIn = (sec: number, label: string, isDropTarget: boolean, bonus: number) => {
    const safeSec = Number(Math.max(0, Math.min(Math.max(0, dur - 4.5), sec)).toFixed(3));
    if (!candidates.some((c) => Math.abs(c.sec - safeSec) < barSec * 0.55)) {
      candidates.push({
        sec: safeSec,
        label,
        isDropTarget,
        isVocalIntro: checkVocalAt(safeSec),
        firstVocalSec,
        cleanLoopCueSec,
        bonus,
      });
    }
  };

  pushIn(mixInCue, 'groove-cue', false, 0.34);
  if (Math.abs(introStart - mixInCue) > 0.8) {
    pushIn(introStart, 'intro-beat1', false, inTrack.hasVocalIntro ? 0.18 : 0.3);
  }

  // Only shift forward for vocal alignment or clean bar if still within opening intro zone
  if (
    firstVocalSec !== null &&
    firstVocalSec - introStart >= barSec * 4 &&
    dur >= 65
  ) {
    const rawAligned = Math.max(introStart, firstVocalSec - estMixDurationSec * 0.72);
    if (rawAligned <= maxIntroCueCeil) {
      const alignedStart = snapSecToBar(rawAligned, barOff, bpm, introStart, maxIntroCueCeil);
      pushIn(alignedStart, 'vocal-handover-cue', false, 0.32);
    }
  }

  if (cleanLoopCueSec !== null && cleanLoopCueSec <= maxIntroCueCeil) {
    pushIn(cleanLoopCueSec, 'vocal-free-bar', false, 0.28);
  }

  const dropTargets =
    inTrack.grooveProfile === 'free-melodic' || dur < 65
      ? []
      : [
          ...(typeof inTrack.coroDropInSec === 'number' ? [inTrack.coroDropInSec] : []),
          ...(inTrack.dropsSec || []),
        ];
  for (const drop of dropTargets) {
    if (drop > introStart + barSec && drop < dur * 0.45) {
      const leadBars = isManual ? 2 : 8;
      const rawLead = Math.max(introStart, drop - barSec * leadBars);
      if (rawLead <= maxIntroCueCeil) {
        const leadCue = snapSecToBar(rawLead, barOff, bpm, introStart, maxIntroCueCeil);
        if (durationMode !== 'fiesta-rapida') {
          pushIn(leadCue, 'pre-drop-lead', true, 0.24);
        }
      }
    }
  }

  return candidates;
}

/**
 * TransitionPlanner — Pure DJ Beat/Phrase/EQ Mixer (NO Automatic FX / Echo / Reverb / Filter Sweeps):
 * - Evaluates all combinations of (outCue x inCue x pure continuous DJ MixTechniques)
 * - Uses 8, 16, or 32 bars on full songs (proportionally scaled on <60s clips)
 * - Coordinates B's rhythmic entry DURING A's chorus so vocal protagonist swaps cleanly as A's vocal ends
 * - Resolves large BPM gaps (>10%) via 2:1 half/double sync, gradual bridges, or clean phrase/loop EQ transitions without FX
 */
export function planDjTransition(options: {
  outgoing: TrackCueAnalysisLike;
  incoming: TrackCueAnalysisLike;
  currentTimeSec: number;
  outgoingPlaybackRate?: number;
  mixStyle?: AutoDjMixStyle;
  durationMode?: SongDurationMode;
  isManual?: boolean;
}): DjTransitionPlan {
  const {
    outgoing,
    incoming,
    currentTimeSec: rawCurrentTimeSec,
    outgoingPlaybackRate = 1,
    mixStyle = 'coro',
    durationMode: explicitMode,
    isManual = false,
  } = options;

  const currentTimeSec = Number.isFinite(rawCurrentTimeSec) ? Math.max(0, rawCurrentTimeSec) : 0;
  const durationMode = resolveDurationModeFromMixStyle(mixStyle, explicitMode);
  const outBaseBpm = outgoing.bpm && outgoing.bpm > 40 ? outgoing.bpm : 100;
  const effOutBpm = outBaseBpm * Math.max(0.7, Math.min(1.35, outgoingPlaybackRate));
  const inBaseBpm = incoming.bpm && incoming.bpm > 40 ? incoming.bpm : effOutBpm;

  const outBpmConf = outgoing.bpmConfidence ?? 0.78;
  const inBpmConf = incoming.bpmConfidence ?? 0.78;
  const outGridConf = outgoing.gridConfidence ?? 0.75;
  const inGridConf = incoming.gridConfidence ?? 0.75;
  const minConf = Math.min(outBpmConf, inBpmConf, outGridConf + 0.12, inGridConf + 0.12);

  const grooveEval = evaluateGroovePairCompatibility(
    outgoing.grooveProfile,
    incoming.grooveProfile
  );

  const tempoEval: TempoTierEvaluation = BeatSyncEngine.evaluateTempoCompatibility({
    outgoingBpm: effOutBpm,
    incomingBpm: inBaseBpm,
    outgoingConfidence: outBpmConf,
    incomingConfidence: inBpmConf,
    outgoingGridConf: outGridConf,
    incomingGridConf: inGridConf,
    outgoingGroove: outgoing.grooveProfile,
    incomingGroove: incoming.grooveProfile,
    grooveCompatibility: grooveEval.compat,
  });

  const { sync, beatSyncAllowed, tier: tempoTier, stretchQuality } = tempoEval;
  const stretchDelta = sync.compatible ? Math.abs(1 - sync.ratio) : 0.25;

  const harmonicScore =
    outgoing.musicalKey && incoming.musicalKey
      ? evaluateHarmonicCompatibility(outgoing.musicalKey, incoming.musicalKey)
      : 0.55;

  const outDur = Math.max(8, outgoing.durationSec || 180);
  const inDur = Math.max(8, incoming.durationSec || 180);
  const outStep = outgoing.frameStepSec || 0.5;
  const inStep = incoming.frameStepSec || 0.5;

  const estBarSec = (60 / Math.max(55, effOutBpm)) * 4;
  const estNominalBars =
    outDur < 45 || inDur < 45
      ? 2
      : outDur < 85 || inDur < 85
      ? 8
      : tempoTier === '0-3%' && grooveEval.maxOverlapBars >= 16
      ? 16
      : 8;
  const estMixSec = estNominalBars * estBarSec;

  const outCandidates = generateOutCandidates(outgoing, currentTimeSec, durationMode, estMixSec, isManual);
  const inCandidates = generateInCandidates(incoming, durationMode, estMixSec, isManual);

  // Pure beatmatched / EQ / loop techniques ONLY (zero Echo Out / Delay / Reverb / Filter Sweep)
  const techniques: MixTechnique[] = beatSyncAllowed
    ? [
        'long-blend',
        'bass-swap',
        'vocal-mix',
        'loop-mix',
        'short-blend',
        ...(tempoTier === 'half-double-2:1' ? (['half-double-time'] as MixTechnique[]) : []),
      ]
    : ['short-blend', 'loop-mix', 'vocal-mix', 'bass-swap'];

  let bestPlan: DjTransitionPlan | null = null;

  for (const outC of outCandidates) {
    const remainingOutSec = Math.max(2.0, outDur - outC.sec);
    for (const inC of inCandidates) {
      const remainingInSec = Math.max(2.5, inDur - inC.sec);
      for (const tech of techniques) {
        const meanBpm = beatSyncAllowed
          ? 0.5 * (effOutBpm + (sync.effectiveIncomingBpm || effOutBpm))
          : effOutBpm;
        const barSec = (60 / Math.max(55, meanBpm)) * 4;

        // Enforce 8, 16, or 32 bars on beatmatched full songs; keep non-beatmatched jumps tight (4 bars) to avoid drum clash
        let desiredBars = 16;
        if (outDur < 45 || inDur < 45) {
          desiredBars = tech === 'short-blend' || !beatSyncAllowed ? 2 : 4;
        } else if (!beatSyncAllowed) {
          desiredBars = 4;
        } else if (outDur < 85 || inDur < 85) {
          desiredBars = tech === 'long-blend' ? 8 : 4;
        } else {
          if (tech === 'long-blend') {
            desiredBars =
              tempoTier === '0-3%' &&
              grooveEval.maxOverlapBars >= 32 &&
              harmonicScore >= 0.72 &&
              !inC.isVocalIntro
                ? 32
                : 16;
          } else if (
            tech === 'bass-swap' ||
            tech === 'vocal-mix' ||
            tech === 'half-double-time' ||
            tech === 'loop-mix'
          ) {
            desiredBars =
              tempoTier === '6-10%' || tempoTier === '>10%' || grooveEval.maxOverlapBars <= 8
                ? 8
                : 16;
          } else {
            // short-blend
            desiredBars = 8;
          }
        }

        if (isManual) {
          desiredBars = outDur < 45 || inDur < 45 ? 2 : !beatSyncAllowed ? 4 : 8;
        }
        desiredBars = Math.min(desiredBars, Math.max(2, grooveEval.maxOverlapBars));

        const maxBarsFit = Math.max(
          1,
          Math.floor((Math.min(remainingOutSec, remainingInSec) * 0.88) / barSec)
        );
        // Snap downward cleanly toward valid club bar sizes (32, 16, 8, or 4/2 on short tracks)
        let durationBars = Math.min(desiredBars, maxBarsFit);
        if (durationBars >= 32) durationBars = 32;
        else if (durationBars >= 16) durationBars = 16;
        else if (durationBars >= 8) durationBars = 8;
        else if (durationBars >= 4) durationBars = 4;
        else durationBars = Math.max(1, durationBars);

        const durationSec = Number(Math.max(1.5, durationBars * barSec).toFixed(2));

        const hasRealVocalData = Boolean(
          (outgoing.vocalCurve && outgoing.vocalCurve.length > 0) &&
            (incoming.vocalCurve && incoming.vocalCurve.length > 0)
        );
        const outVocal = sampleCurveWindow(outgoing.vocalCurve, outStep, outC.sec, durationSec, 0);
        const inVocal = sampleCurveWindow(incoming.vocalCurve, inStep, inC.sec, durationSec, 0);
        const vocalCollision = hasRealVocalData ? Number((outVocal * inVocal).toFixed(3)) : 0;

        const outBass = sampleCurveWindow(outgoing.bassCurve, outStep, outC.sec, durationSec, 0.55);
        const inBass = sampleCurveWindow(incoming.bassCurve, inStep, inC.sec, durationSec, 0.55);
        const lowEndClash = outBass * inBass * 0.14; // SmartEQ always attenuates incoming bass -24dB -> swaps cleanly

        const outEnergy = sampleCurveWindow(outgoing.energyCurve, outStep, outC.sec, durationSec, 0.7);
        const inEnergy = sampleCurveWindow(incoming.energyCurve, inStep, inC.sec, durationSec, 0.7);
        const energyContinuity = 1 - Math.min(1, Math.abs(outEnergy - inEnergy));

        // Vocal collision protection: only trigger when real analyzed vocal activity collides
        const earlyInVocal =
          Boolean(incoming.vocalCurve && incoming.vocalCurve.length > 0) &&
          (inC.isVocalIntro ||
            inVocal >= 0.34 ||
            (inC.firstVocalSec !== null && inC.firstVocalSec - inC.sec < durationSec * 0.5));

        let stemDuckTarget: StemDuckTarget = 'none';
        if (vocalCollision >= 0.15 || (Boolean(incoming.hasVocalIntro) && inC.isVocalIntro)) {
          stemDuckTarget = 'incoming';
        }

        const useInLoop =
          (inC.isVocalIntro ||
            (inC.firstVocalSec !== null && inC.firstVocalSec - inC.sec < barSec * 4)) &&
          inC.cleanLoopCueSec !== null &&
          (tech === 'loop-mix' || tech === 'vocal-mix' || beatSyncAllowed) &&
          durationBars >= 4;

        const effectiveVocalPenalty =
          stemDuckTarget === 'incoming' || useInLoop
            ? vocalCollision * 0.18
            : vocalCollision * 1.25;

        const vetoReasons: string[] = [];
        if (tempoTier === '>10%' && tech !== 'short-blend' && tech !== 'loop-mix') {
          vetoReasons.push('Diferencia BPM >10%: evitando estiramiento prolongado mediante mezcla limpia de 8 compases');
        }
        if (vocalCollision >= 0.38 && stemDuckTarget === 'none' && !useInLoop) {
          vetoReasons.push('Colisión severa de voces principales');
        }
        if (minConf < 0.34 && tech === 'long-blend') {
          vetoReasons.push('Confianza rítmica insuficiente para mezcla larga de 32 compases');
        }

        const tempoScore =
          tempoTier === '0-3%'
            ? 100
            : tempoTier === '3-6%'
            ? 86
            : tempoTier === 'half-double-2:1'
            ? 82
            : tempoTier === '6-10%'
            ? beatSyncAllowed
              ? 70
              : 52
            : 38;
        const rhythmGrooveScore = grooveEval.compat * 100;
        const harmonicPct = harmonicScore * 100;
        const vocalCleanPct = Math.max(0, 100 - effectiveVocalPenalty * 130);
        const phraseFitPct = (outC.label.includes('chorus') || outC.isBreakOrOutro ? 94 : 82) * 0.5 + energyContinuity * 100 * 0.5;

        let rawCompatScore =
          tempoScore * 0.32 +
          rhythmGrooveScore * 0.24 +
          harmonicPct * 0.16 +
          vocalCleanPct * 0.16 +
          phraseFitPct * 0.12;
        if (vetoReasons.length > 0) {
          rawCompatScore = Math.min(rawCompatScore, 56 - vetoReasons.length * 7);
        }
        const compatibilityScore = Math.max(0, Math.min(100, Math.round(rawCompatScore)));

        const bothFourOnFloor =
          outgoing.grooveProfile === 'four-on-floor' && incoming.grooveProfile === 'four-on-floor';

        let techFit = 0.5;
        switch (tech) {
          case 'long-blend':
            techFit =
              beatSyncAllowed &&
              compatibilityScore >= 80 &&
              tempoTier === '0-3%' &&
              !inC.isVocalIntro &&
              grooveEval.maxOverlapBars >= 16
                ? 0.96 + (harmonicScore >= 0.8 ? 0.08 : 0)
                : -2;
            break;
          case 'bass-swap':
            techFit = beatSyncAllowed
              ? 0.92 +
                (bothFourOnFloor ? 0.08 : 0.04) -
                stretchDelta * 1.1
              : 0.58;
            break;
          case 'vocal-mix':
            techFit = beatSyncAllowed
              ? vocalCollision >= 0.1 || earlyInVocal
                ? 0.97 + Math.min(0.1, vocalCollision * 0.35)
                : harmonicScore >= 0.8
                ? 0.84
                : 0.64
              : earlyInVocal
              ? 0.72
              : 0.5;
            break;
          case 'half-double-time':
            techFit =
              beatSyncAllowed && tempoTier === 'half-double-2:1'
                ? 0.99 + (grooveEval.compat >= 0.65 ? 0.05 : 0)
                : -2;
            break;
          case 'loop-mix':
            techFit = useInLoop || remainingOutSec < barSec * 8
              ? !beatSyncAllowed
                ? 0.88
                : 0.91
              : 0.62;
            break;
          case 'short-blend':
            techFit = !beatSyncAllowed
              ? 0.96 + (outC.isBreakOrOutro ? 0.06 : 0)
              : tempoTier === '6-10%' || grooveEval.maxOverlapBars <= 8
              ? 0.91
              : 0.72;
            break;
          default:
            techFit = -2;
            break;
        }

        if (techFit < 0) continue;

        const score =
          techFit * 1.45 +
          outC.bonus +
          inC.bonus +
          grooveEval.compat * 0.42 +
          harmonicScore * 0.24 +
          stretchQuality * 0.38 +
          energyContinuity * 0.26 -
          effectiveVocalPenalty * 1.15 -
          lowEndClash * 0.5 -
          vetoReasons.length * 0.5;

        if (!bestPlan || score > bestPlan.qualityScore) {
          // Only trigger emergency EOF loop if outgoing track is genuinely near EOF (<3.2 bars / <7.5s)
          const useOutLoop =
            beatSyncAllowed &&
            remainingOutSec < Math.min(7.5, barSec * 3.2) &&
            outDur >= 40;
          const startRatio = beatSyncAllowed ? sync.ratio : 1;

          const reasonParts = [
            tech.toUpperCase(),
            `${durationBars}c`,
            `score=${compatibilityScore}/100`,
            beatSyncAllowed
              ? `sync ${sync.ratio.toFixed(3)}x (${tempoTier})`
              : `frase limpia ${Math.round(effOutBpm)}→${Math.round(inBaseBpm)} BPM`,
            `${outC.label}→${inC.label}`,
            stemDuckTarget === 'incoming' ? 'stem-inst-in' : null,
            useInLoop ? 'loop-in' : null,
          ].filter(Boolean);

          bestPlan = {
            technique: tech,
            fallbackTechnique: 'short-blend',
            durationMode,
            tempoTier,
            compatibilityScore,
            vetoReasons,
            outCueSec: outC.sec,
            inCueSec: inC.sec,
            durationBars,
            durationSec,
            sync,
            beatSyncAllowed,
            startRatio,
            endRatio: 1,
            useEchoOut: false,
            useReverbTail: false,
            echoBeats: 0.5,
            useOutLoop,
            outLoopBeats: 4,
            useInLoop,
            inLoopBeats: 4,
            inLoopCueSec: inC.cleanLoopCueSec ?? inC.sec,
            stemDuckTarget,
            harmonicScore: Number(harmonicScore.toFixed(3)),
            vocalCollisionScore: vocalCollision,
            grooveCompatibility: Number(grooveEval.compat.toFixed(3)),
            qualityScore: Number(score.toFixed(4)),
            maxAllowedOverlapBars: grooveEval.maxOverlapBars,
            reason: reasonParts.join(' · '),
          };
        }
      }
    }
  }

  if (bestPlan) return bestPlan;

  const safeBarSec = (60 / Math.max(60, effOutBpm)) * 4;
  const fallbackBars = outDur < 45 || inDur < 45 ? 2 : 8;
  return {
    technique: 'short-blend',
    fallbackTechnique: 'short-blend',
    durationMode,
    tempoTier,
    compatibilityScore: 46,
    vetoReasons: [],
    outCueSec: Number(Math.max(currentTimeSec, outDur - Math.max(6, safeBarSec * fallbackBars)).toFixed(3)),
    inCueSec: incoming.mixInCueSec ?? incoming.introStartSec ?? 0,
    durationBars: fallbackBars,
    durationSec: Number((safeBarSec * fallbackBars).toFixed(2)),
    sync,
    beatSyncAllowed: false,
    startRatio: 1,
    endRatio: 1,
    useEchoOut: false,
    useReverbTail: false,
    echoBeats: 0.5,
    useOutLoop: false,
    outLoopBeats: 4,
    useInLoop: false,
    inLoopBeats: 4,
    inLoopCueSec: incoming.mixInCueSec ?? incoming.introStartSec ?? 0,
    stemDuckTarget: 'none',
    harmonicScore: Number(harmonicScore.toFixed(3)),
    vocalCollisionScore: 0,
    grooveCompatibility: grooveEval.compat,
    qualityScore: 0.5,
    maxAllowedOverlapBars: 8,
    reason: `SHORT-BLEND limpio · ${fallbackBars}c · ${Math.round(effOutBpm)}→${Math.round(inBaseBpm)} BPM`,
  };
}

export const TransitionPlanner = {
  plan: planDjTransition,
  computePlaytimeWindow,
  resolveDurationModeFromMixStyle,
  evaluateGroovePairCompatibility,
  getInterpolatedBpmAt,
};
