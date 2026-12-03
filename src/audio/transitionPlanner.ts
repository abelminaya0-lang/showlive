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
 * Explicitly prevents cutting too fast ("NO MEZCLES DEMASIADO RÁPIDO"):
 * On full club tracks (>= 155s), default `dj-profesional` ensures >= 90s played and targets 120–180s
 * after letting the main chorus breathe cleanly. On short tracks (< 155s), scales proportionally!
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

  // Locate verified chorus peak/end if present
  const lyricChorus = extractChorusFromLyrics(track?.lyrics);
  const firstChorusEnd =
    lyricChorus.firstChorusSec !== null
      ? lyricChorus.firstChorusSec + 18
      : typeof track?.coroStartSec === 'number' && track.coroStartSec < dur * 0.65
      ? track.coroStartSec + 16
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
          : dur - Math.min(20, Math.max(6, dur * 0.18));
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
      // Default DJ Profesional mode: 90s min on standard songs, 120–180s natural window respecting chorus!
      minOutSec = isFullLength ? Math.min(maxOutSec - 2, 90) : Math.max(4.5, dur * 0.54);
      if (isFullLength && firstChorusEnd !== null && firstChorusEnd > minOutSec && firstChorusEnd < maxOutSec - 15) {
        minOutSec = Math.min(maxOutSec - 4, Math.max(minOutSec, firstChorusEnd));
      }
      const idealCenter = isFullLength
        ? Math.min(180, Math.max(120, dur * 0.7))
        : dur * 0.68;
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

export function evaluateGroovePairCompatibility(
  gOut: GrooveProfile | undefined,
  gIn: GrooveProfile | undefined
): { compat: number; clashRisk: number; maxOverlapBars: number } {
  const a = gOut || 'four-on-floor';
  const b = gIn || 'four-on-floor';
  if (a === 'free-melodic' || b === 'free-melodic') {
    return { compat: 0.48, clashRisk: 0.25, maxOverlapBars: 2 };
  }
  if (a === b) {
    if (a === 'latin-perc') {
      return { compat: 0.84, clashRisk: 0.42, maxOverlapBars: 4 };
    }
    return { compat: 0.96, clashRisk: 0.16, maxOverlapBars: 16 };
  }
  if (
    (a === 'four-on-floor' && b === 'dembow') ||
    (a === 'dembow' && b === 'four-on-floor')
  ) {
    return { compat: 0.68, clashRisk: 0.52, maxOverlapBars: 4 };
  }
  if (
    (a === 'latin-perc' && b === 'dembow') ||
    (a === 'dembow' && b === 'latin-perc')
  ) {
    return { compat: 0.54, clashRisk: 0.72, maxOverlapBars: 2 };
  }
  if (
    (a === 'latin-perc' && b === 'four-on-floor') ||
    (a === 'four-on-floor' && b === 'latin-perc')
  ) {
    return { compat: 0.46, clashRisk: 0.76, maxOverlapBars: 2 };
  }
  if (
    (a === 'halftime-urban' && b === 'four-on-floor') ||
    (a === 'four-on-floor' && b === 'halftime-urban')
  ) {
    return { compat: 0.72, clashRisk: 0.45, maxOverlapBars: 4 };
  }
  return { compat: 0.65, clashRisk: 0.48, maxOverlapBars: 4 };
}

function generateOutCandidates(
  outTrack: TrackCueAnalysisLike,
  currentTimeSec: number,
  durationMode: SongDurationMode,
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
      // Slightly soften exit cue if exact moment sits right in heavy center vocals while a vocal-free bar sits +/-1 bar nearby
      let refinedSec = clamped;
      if (outTrack.vocalCurve && outTrack.frameStepSec && !isBreakOrOutro) {
        const curV = sampleCurveWindow(outTrack.vocalCurve, outTrack.frameStepSec, clamped, barSec, 0.4);
        if (curV > 0.58) {
          const nextBar = Math.min(ceilSec, clamped + barSec);
          const nextV = sampleCurveWindow(outTrack.vocalCurve, outTrack.frameStepSec, nextBar, barSec, 0.4);
          if (nextV < curV - 0.14) {
            refinedSec = nextBar;
          }
        }
      }
      if (!candidates.some((c) => Math.abs(c.sec - refinedSec) < barSec * 0.6)) {
        candidates.push({ sec: refinedSec, label, isBreakOrOutro, bonus });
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

  // Respect recognized chorus plateau exit in dj-profesional / discoteca / evento-social / fiesta-rapida
  if (durationMode !== 'cancion-completa') {
    const lyricChorus = extractChorusFromLyrics(outTrack.lyrics);
    if (lyricChorus.lastChorusEndSec !== null && lyricChorus.lastChorusEndSec >= floorSec * 0.9) {
      pushSnap(lyricChorus.lastChorusEndSec, 'lyric-chorus-end', false, 0.36);
    } else if (lyricChorus.lastChorusSec !== null && lyricChorus.lastChorusSec + barSec * 4 >= floorSec * 0.9) {
      pushSnap(lyricChorus.lastChorusSec + barSec * 4, 'lyric-chorus-tail', false, 0.28);
    }
    if (typeof outTrack.coroMixOutSec === 'number') {
      pushSnap(outTrack.coroMixOutSec, 'dsp-coro-mixout', false, 0.33);
    }
  }

  // Structural musical phrase boundaries (break, instrumental, outro)
  if (outTrack.phrases && outTrack.phrases.length > 0) {
    for (const ph of outTrack.phrases) {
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
        pushSnap(brk, 'break', true, 0.32);
      }
    }
  }

  if (typeof outTrack.outroStartSec === 'number') {
    pushSnap(
      outTrack.outroStartSec,
      'outro',
      true,
      durationMode === 'cancion-completa' ? 0.42 : 0.26
    );
  }

  pushSnap(windowSpec.targetOutSec, 'mode-target-phrase', false, 0.16);

  return candidates.sort((a, b) => a.sec - b.sec);
}

function generateInCandidates(
  inTrack: TrackCueAnalysisLike,
  durationMode: SongDurationMode,
  isManual: boolean
): Array<{ sec: number; label: string; isDropTarget: boolean; isVocalIntro: boolean; bonus: number }> {
  const dur = Math.max(6, inTrack.durationSec || 180);
  const bpm = inTrack.bpm && inTrack.bpm > 40 ? inTrack.bpm : 100;
  const barSec = (60 / bpm) * 4;
  const barOff = inTrack.barOffsetSec ?? inTrack.beatOffsetSec ?? inTrack.introStartSec ?? 0;

  const introStart = Math.max(0, Math.min(dur - 4, inTrack.introStartSec ?? 0));
  const mixInCue = Math.max(introStart, Math.min(dur - 4, inTrack.mixInCueSec ?? introStart));
  const candidates: Array<{
    sec: number;
    label: string;
    isDropTarget: boolean;
    isVocalIntro: boolean;
    bonus: number;
  }> = [];

  const checkVocalAt = (sec: number): boolean => {
    if (!inTrack.vocalCurve || !inTrack.frameStepSec) {
      return Boolean(inTrack.hasVocalIntro && sec < introStart + 6);
    }
    return sampleCurveWindow(inTrack.vocalCurve, inTrack.frameStepSec, sec, barSec * 1.5, 0) >= 0.34;
  };

  const pushIn = (sec: number, label: string, isDropTarget: boolean, bonus: number) => {
    const safeSec = Number(Math.max(0, Math.min(Math.max(0, dur - 4.5), sec)).toFixed(3));
    if (!candidates.some((c) => Math.abs(c.sec - safeSec) < barSec * 0.55)) {
      candidates.push({
        sec: safeSec,
        label,
        isDropTarget,
        isVocalIntro: checkVocalAt(safeSec),
        bonus,
      });
    }
  };

  pushIn(mixInCue, 'groove-cue', false, 0.25);
  if (Math.abs(introStart - mixInCue) > 1.0) {
    pushIn(introStart, 'intro-beat1', false, inTrack.hasVocalIntro ? 0.14 : 0.2);
  }

  const dropTargets =
    inTrack.grooveProfile === 'free-melodic'
      ? []
      : [
          ...(typeof inTrack.coroDropInSec === 'number' ? [inTrack.coroDropInSec] : []),
          ...(inTrack.dropsSec || []),
        ];
  for (const drop of dropTargets) {
    if (drop > introStart + barSec && drop < dur * 0.55) {
      const leadBars = isManual ? 1 : 2;
      const leadCue = snapSecToBar(drop - barSec * leadBars, barOff, bpm, introStart, dur - 5);
      if (durationMode !== 'fiesta-rapida') {
        pushIn(leadCue, 'pre-drop-lead', true, 0.28);
      }
      pushIn(snapSecToBar(drop, barOff, bpm, introStart, dur - 5), 'direct-drop', true, 0.22);
    }
  }

  // Scan first 35% for lowest-vocal instrumental Beat-1 bar
  if (inTrack.vocalCurve && inTrack.vocalCurve.length >= 4 && inTrack.frameStepSec) {
    const step = inTrack.frameStepSec;
    const maxScanSec = Math.min(dur * 0.35, 42);
    let bestVocalFreeSec = mixInCue;
    let lowestVocal = 999;
    let k = Math.max(0, Math.ceil((introStart - barOff) / barSec));
    while (true) {
      const t = barOff + k * barSec;
      if (t > maxScanSec || t > dur - 6) break;
      const v = sampleCurveWindow(inTrack.vocalCurve, step, t, barSec * 2, 0.5);
      if (v < lowestVocal - 0.04) {
        lowestVocal = v;
        bestVocalFreeSec = t;
      }
      k++;
    }
    if (lowestVocal < 0.3) {
      pushIn(bestVocalFreeSec, 'vocal-free-bar', false, 0.28);
    }
  }

  return candidates;
}

/**
 * TransitionPlanner:
 * Evaluates all combinations of (outCue x inCue x 12 DJ MixTechniques),
 * applies the 0–100 Compatibility Scoring Matrix + critical veto rules,
 * enforces DJ tempo tiers (0-3%, 3-6%, 6-10%, >10%, 2:1 half/double),
 * and picks the single highest-quality transition plan for real audio.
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

  const { sync, beatSyncAllowed, tempoTransitionAllowed, tier: tempoTier, stretchQuality } = tempoEval;
  const stretchDelta = Math.abs(1 - sync.ratio);

  const harmonicScore =
    outgoing.musicalKey && incoming.musicalKey
      ? evaluateHarmonicCompatibility(outgoing.musicalKey, incoming.musicalKey)
      : 0.55;

  const outCandidates = generateOutCandidates(outgoing, currentTimeSec, durationMode, isManual);
  const inCandidates = generateInCandidates(incoming, durationMode, isManual);

  const outDur = Math.max(8, outgoing.durationSec || 180);
  const inDur = Math.max(8, incoming.durationSec || 180);
  const outStep = outgoing.frameStepSec || 0.5;
  const inStep = incoming.frameStepSec || 0.5;

  // All 12 explicit DJ mix techniques filtered by physical tempo capability
  const techniques: MixTechnique[] = beatSyncAllowed
    ? [
        'long-blend',
        'bass-swap',
        'vocal-mix',
        'short-blend',
        'filter-sweep',
        'loop-mix',
        'drop-mix',
        ...(tempoTier === 'half-double-2:1' ? (['half-double-time'] as MixTechnique[]) : []),
        'breakdown-transition',
        'delay-transition',
        'echo-out',
      ]
    : tempoTransitionAllowed
    ? [
        'echo-out',
        'delay-transition',
        'breakdown-transition',
        'filter-sweep',
        'drop-mix',
        'loop-mix',
        'clean-cut',
      ]
    : [
        'echo-out',
        'delay-transition',
        'breakdown-transition',
        'drop-mix',
        'filter-sweep',
        'clean-cut',
        'loop-mix',
      ];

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
        const fastMult = meanBpm >= 142 ? 2 : 1;

        let desiredBars = 4 * fastMult;
        if (tech === 'clean-cut') desiredBars = 1;
        else if (tech === 'drop-mix' || tech === 'echo-out') desiredBars = 2 * fastMult;
        else if (tech === 'delay-transition' || tech === 'breakdown-transition') desiredBars = 3 * fastMult;
        else if (tech === 'filter-sweep' || tech === 'short-blend' || tech === 'loop-mix') desiredBars = 4 * fastMult;
        else if (tech === 'bass-swap' || tech === 'vocal-mix' || tech === 'half-double-time') desiredBars = 6 * fastMult;
        else if (tech === 'long-blend') desiredBars = (tempoTier === '0-3%' ? 12 : 8) * fastMult;

        if (isManual && desiredBars > 2 * fastMult) desiredBars = 2 * fastMult;
        desiredBars = Math.min(desiredBars, Math.max(2, grooveEval.maxOverlapBars * fastMult));
        desiredBars = Math.min(desiredBars, Math.max(2, tempoEval.recommendedMaxBars * fastMult));
        if (outDur < 36 || inDur < 36) desiredBars = Math.min(desiredBars, 2);

        const maxBarsFit = Math.max(1, Math.floor((Math.min(remainingOutSec, remainingInSec) * 0.85) / barSec));
        const durationBars = Math.max(1, Math.min(desiredBars, maxBarsFit));
        const durationSec = Number(Math.max(1.5, durationBars * barSec).toFixed(2));

        // Sample overlap curves across planned overlap duration
        const outVocal = sampleCurveWindow(outgoing.vocalCurve, outStep, outC.sec, durationSec, 0.35);
        const inVocal = sampleCurveWindow(incoming.vocalCurve, inStep, inC.sec, durationSec, 0.35);
        const vocalCollision = Number((outVocal * inVocal).toFixed(3));

        const outBass = sampleCurveWindow(outgoing.bassCurve, outStep, outC.sec, durationSec, 0.55);
        const inBass = sampleCurveWindow(incoming.bassCurve, inStep, inC.sec, durationSec, 0.55);
        const hasBassIsolation =
          tech === 'bass-swap' ||
          tech === 'long-blend' ||
          tech === 'short-blend' ||
          tech === 'echo-out' ||
          tech === 'delay-transition' ||
          tech === 'filter-sweep' ||
          tech === 'breakdown-transition' ||
          tech === 'drop-mix' ||
          tech === 'clean-cut';
        const lowEndClash = hasBassIsolation ? outBass * inBass * 0.16 : outBass * inBass * grooveEval.clashRisk;

        const outEnergy = sampleCurveWindow(outgoing.energyCurve, outStep, outC.sec, durationSec, 0.7);
        const inEnergy = sampleCurveWindow(incoming.energyCurve, inStep, inC.sec, durationSec, 0.7);
        const energyContinuity = 1 - Math.min(1, Math.abs(outEnergy - inEnergy));

        // Vocal protection & Stem vocal ducking decision
        let stemDuckTarget: StemDuckTarget = 'none';
        const isImmediateCutOrFx = tech === 'clean-cut' || tech === 'echo-out' || tech === 'drop-mix' || tech === 'delay-transition';
        if ((vocalCollision >= 0.12 || inC.isVocalIntro) && !isImmediateCutOrFx) {
          stemDuckTarget = outVocal >= inVocal ? 'outgoing' : 'incoming';
        }
        const effectiveVocalPenalty =
          stemDuckTarget !== 'none' || tech === 'vocal-mix' || isImmediateCutOrFx
            ? vocalCollision * 0.22
            : vocalCollision * 1.35;

        // Critical veto checks (even high average score cannot justify severe desync or mud)
        const vetoReasons: string[] = [];
        if (tempoTier === '>10%' && tech !== 'echo-out' && tech !== 'delay-transition' && tech !== 'breakdown-transition' && tech !== 'drop-mix' && tech !== 'clean-cut' && tech !== 'filter-sweep') {
          vetoReasons.push('Diferencia BPM >10% incompatible con mezcla rítmica larga');
        }
        if (vocalCollision >= 0.34 && stemDuckTarget === 'none' && !isImmediateCutOrFx) {
          vetoReasons.push('Colisión severa de voces principales');
        }
        if (minConf < 0.34 && (tech === 'long-blend' || tech === 'bass-swap' || tech === 'half-double-time')) {
          vetoReasons.push('Confianza rítmica insuficiente para mezcla beatmatched');
        }
        if (inC.isVocalIntro && durationBars >= 6 && tech === 'long-blend') {
          vetoReasons.push('Entrada directa con voz: acortando solapamiento o aplicando transición limpia');
        }

        // 0–100 Explicit Musical Compatibility Score for this pair + context
        const tempoScore =
          tempoTier === '0-3%'
            ? 100
            : tempoTier === '3-6%'
            ? 84
            : tempoTier === 'half-double-2:1'
            ? 80
            : tempoTier === '6-10%'
            ? beatSyncAllowed
              ? 68
              : 46
            : 28;
        const rhythmGrooveScore = grooveEval.compat * 100;
        const harmonicPct = harmonicScore * 100;
        const vocalCleanPct = Math.max(0, 100 - effectiveVocalPenalty * 140);
        const phraseFitPct = (outC.isBreakOrOutro ? 92 : 80) * 0.5 + energyContinuity * 100 * 0.5;

        let rawCompatScore =
          tempoScore * 0.32 +
          rhythmGrooveScore * 0.24 +
          harmonicPct * 0.16 +
          vocalCleanPct * 0.16 +
          phraseFitPct * 0.12;
        if (vetoReasons.length > 0) {
          rawCompatScore = Math.min(rawCompatScore, 52 - vetoReasons.length * 8);
        }
        const compatibilityScore = Math.max(0, Math.min(100, Math.round(rawCompatScore)));

        // Evaluate fitness of each specific technique against 0..100 compatibility band
        const isOrganicLatin =
          outgoing.grooveProfile === 'latin-perc' || incoming.grooveProfile === 'latin-perc';
        const bothFourOnFloor =
          outgoing.grooveProfile === 'four-on-floor' && incoming.grooveProfile === 'four-on-floor';

        let techFit = 0.5;
        switch (tech) {
          case 'long-blend':
            techFit =
              beatSyncAllowed &&
              compatibilityScore >= 82 &&
              tempoTier === '0-3%' &&
              !inC.isVocalIntro &&
              grooveEval.maxOverlapBars >= 8
                ? 0.96 + (harmonicScore >= 0.85 ? 0.08 : 0)
                : beatSyncAllowed && compatibilityScore >= 75 && !inC.isVocalIntro
                ? 0.82
                : -2;
            break;
          case 'short-blend':
            techFit = beatSyncAllowed
              ? 0.81 +
                (tempoTier === '6-10%' || grooveEval.maxOverlapBars <= 4 || inC.isVocalIntro ? 0.14 : 0) -
                stretchDelta * 1.4
              : -2;
            break;
          case 'bass-swap':
            techFit = beatSyncAllowed
              ? 0.84 +
                (bothFourOnFloor && outBass * inBass > 0.32 ? 0.14 : 0) +
                (inC.isDropTarget && !isOrganicLatin ? 0.1 : 0) -
                stretchDelta * 1.3
              : -2;
            break;
          case 'vocal-mix':
            techFit = beatSyncAllowed
              ? vocalCollision >= 0.12 || inC.isVocalIntro
                ? 0.96 + Math.min(0.14, vocalCollision * 0.4)
                : harmonicScore >= 0.85
                ? 0.82
                : 0.58
              : -2;
            break;
          case 'half-double-time':
            techFit =
              beatSyncAllowed && tempoTier === 'half-double-2:1'
                ? 0.98 + (grooveEval.compat >= 0.65 ? 0.06 : 0)
                : -2;
            break;
          case 'loop-mix':
            techFit =
              remainingOutSec < barSec * 4.5 ||
              (inC.label === 'vocal-free-bar' && vocalCollision < 0.12)
                ? 0.89
                : 0.6;
            break;
          case 'breakdown-transition':
            techFit =
              outC.isBreakOrOutro || outC.label.includes('break') || (!beatSyncAllowed && outEnergy < 0.68)
                ? !beatSyncAllowed
                  ? 0.95
                  : 0.83
                : 0.58;
            break;
          case 'filter-sweep':
            techFit =
              beatSyncAllowed && isOrganicLatin
                ? 0.9
                : outC.isBreakOrOutro || grooveEval.clashRisk < 0.58
                ? 0.82
                : 0.62;
            break;
          case 'delay-transition':
            techFit = !beatSyncAllowed
              ? 0.86 + (outVocal > 0.2 ? 0.08 : 0)
              : grooveEval.clashRisk >= 0.55
              ? 0.78
              : 0.56;
            break;
          case 'echo-out':
            techFit = !beatSyncAllowed
              ? 0.94 + (outVocal > 0.22 ? 0.08 : 0) + grooveEval.clashRisk * 0.12
              : grooveEval.clashRisk >= 0.65
              ? 0.84
              : 0.6;
            break;
          case 'drop-mix':
            techFit = inC.isDropTarget
              ? !beatSyncAllowed
                ? 0.99 + (inC.label === 'direct-drop' ? 0.05 : 0)
                : 0.86
              : 0.54;
            break;
          case 'clean-cut':
            techFit =
              !beatSyncAllowed &&
              inEnergy >= 0.7 &&
              (inC.isDropTarget || outVocal < 0.2) &&
              Math.abs(effOutBpm - inBaseBpm) / Math.max(60, effOutBpm) > 0.24
                ? 0.88
                : 0.45;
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
          lowEndClash * 0.65 -
          vetoReasons.length * 0.5;

        if (!bestPlan || score > bestPlan.qualityScore) {
          const useEchoOut =
            tech === 'echo-out' ||
            tech === 'delay-transition' ||
            (!beatSyncAllowed && tech === 'clean-cut' && outVocal > 0.3);
          const useReverbTail =
            tech === 'echo-out' ||
            tech === 'breakdown-transition' ||
            tech === 'delay-transition' ||
            tech === 'filter-sweep';
          const useOutLoop =
            tech === 'loop-mix' ||
            (!beatSyncAllowed && remainingOutSec < 6.5 && tech === 'breakdown-transition');

          const startRatio = beatSyncAllowed ? sync.ratio : 1;

          const reasonParts = [
            tech.toUpperCase(),
            `score=${compatibilityScore}/100`,
            beatSyncAllowed
              ? `sync ${sync.ratio.toFixed(3)}x (${tempoTier})`
              : `cambio natural ${Math.round(effOutBpm)}→${Math.round(inBaseBpm)} BPM`,
            `${outC.label}→${inC.label}`,
            stemDuckTarget !== 'none' ? `stem-${stemDuckTarget}` : null,
            `camelot=${Math.round(harmonicScore * 100)}%`,
          ].filter(Boolean);

          bestPlan = {
            technique: tech,
            fallbackTechnique: useEchoOut ? 'filter-sweep' : 'echo-out',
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
            useEchoOut,
            useReverbTail,
            echoBeats: effOutBpm >= 120 ? 0.75 : 0.5,
            useOutLoop,
            outLoopBeats: durationBars >= 4 ? 4 : 2,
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
  return {
    technique: 'echo-out',
    fallbackTechnique: 'filter-sweep',
    durationMode,
    tempoTier,
    compatibilityScore: 38,
    vetoReasons: [],
    outCueSec: Number(Math.max(currentTimeSec, outDur - Math.max(6, safeBarSec * 2)).toFixed(3)),
    inCueSec: incoming.mixInCueSec ?? incoming.introStartSec ?? 0,
    durationBars: 2,
    durationSec: Number((safeBarSec * 2).toFixed(2)),
    sync,
    beatSyncAllowed: false,
    startRatio: 1,
    endRatio: 1,
    useEchoOut: true,
    useReverbTail: true,
    echoBeats: 0.75,
    useOutLoop: false,
    outLoopBeats: 4,
    stemDuckTarget: 'none',
    harmonicScore: Number(harmonicScore.toFixed(3)),
    vocalCollisionScore: 0,
    grooveCompatibility: grooveEval.compat,
    qualityScore: 0.5,
    maxAllowedOverlapBars: 2,
    reason: `ECHO-OUT seguro · ${Math.round(effOutBpm)}→${Math.round(inBaseBpm)} BPM`,
  };
}

export const TransitionPlanner = {
  plan: planDjTransition,
  computePlaytimeWindow,
  resolveDurationModeFromMixStyle,
  evaluateGroovePairCompatibility,
  getInterpolatedBpmAt,
};
