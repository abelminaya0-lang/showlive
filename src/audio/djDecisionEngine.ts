import { AutoDjMixStyle, TrackItem } from '../types/showlive';
import { computeTempoSync, extractChorusFromLyrics, TempoSyncResult } from '../utils/bpmUtils';
import { evaluateHarmonicCompatibility } from '../utils/musicalNotes';
import { GrooveProfile } from './dspAnalyzer';

export type MixTechnique =
  | 'beat-mix'
  | 'phrase-mix'
  | 'bass-swap'
  | 'eq-mix'
  | 'harmonic-mix'
  | 'loop-mix'
  | 'echo-out'
  | 'filter-mix'
  | 'drop-mix'
  | 'cut-mix'
  | 'tempo-transition'
  | 'stem-mix';

export type StemDuckTarget = 'none' | 'outgoing' | 'incoming';

export interface DjTransitionPlan {
  technique: MixTechnique;
  fallbackTechnique: MixTechnique;
  outCueSec: number;
  inCueSec: number;
  durationBars: number;
  durationSec: number;
  sync: TempoSyncResult;
  beatSyncAllowed: boolean;
  startRatio: number;
  endRatio: number;
  useEchoOut: boolean;
  echoBeats: 0.5 | 0.75;
  useOutLoop: boolean;
  outLoopBeats: 2 | 4;
  stemDuckTarget: StemDuckTarget;
  harmonicScore: number;
  vocalCollisionScore: number;
  grooveCompatibility: number;
  qualityScore: number;
  maxAllowedOverlapBars: number;
  reason: string;
}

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
  segmentBpms?: Array<{ timeSec: number; bpm: number; clarity: number }>;
  grooveProfile?: GrooveProfile;
  frameStepSec?: number;
  energyCurve?: number[];
  bassCurve?: number[];
  vocalCurve?: number[];
  breaksSec?: number[];
  dropsSec?: number[];
  lyrics?: Array<{ timeSec: number; section: string; text: string }>;
}

/**
 * Returns interpolated local BPM at a specific track timestamp for tracks with variable tempo.
 */
export function getInterpolatedBpmAt(
  track: TrackCueAnalysisLike | null | undefined,
  timeSec: number,
  fallbackBpm = 100
): number {
  const base = track?.bpm && track.bpm > 40 ? track.bpm : fallbackBpm;
  const segs = track?.segmentBpms;
  if (!track?.isVariableTempo || !segs || segs.length === 0) return base;
  const reliable = segs.filter((s) => s.clarity >= 0.22);
  if (reliable.length === 0) return base;
  if (timeSec <= reliable[0].timeSec) return reliable[0].bpm;
  const last = reliable[reliable.length - 1];
  if (timeSec >= last.timeSec) return last.bpm;
  for (let i = 0; i < reliable.length - 1; i++) {
    const a = reliable[i];
    const b = reliable[i + 1];
    if (timeSec >= a.timeSec && timeSec <= b.timeSec) {
      const u = (timeSec - a.timeSec) / Math.max(0.01, b.timeSec - a.timeSec);
      return a.bpm + (b.bpm - a.bpm) * u;
    }
  }
  return base;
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

function evaluateGroovePairCompatibility(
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
      // Salsa/Cumbia percussion overlaps cleanly only with EQ/bass swap control
      return { compat: 0.84, clashRisk: 0.42, maxOverlapBars: 4 };
    }
    return { compat: 0.96, clashRisk: 0.16, maxOverlapBars: 8 };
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
    // Reggaeton dembow + Salsa/Cumbia clave clash on sustained overlap -> crisp 2-bar swap/echo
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

/**
 * Computes candidate exit points on outgoing track sorted musically for current playback state.
 */
function generateOutCandidates(
  outTrack: TrackCueAnalysisLike,
  currentTimeSec: number,
  mixStyle: AutoDjMixStyle,
  isManual: boolean
): Array<{ sec: number; label: string; bonus: number }> {
  const dur = Math.max(8, outTrack.durationSec || 180);
  const bpm = outTrack.bpm && outTrack.bpm > 40 ? outTrack.bpm : 100;
  const barSec = (60 / bpm) * 4;
  const barOff = outTrack.barOffsetSec ?? outTrack.beatOffsetSec ?? outTrack.introStartSec ?? 0;

  const minTailSec = dur < 45 ? Math.max(4.0, dur * 0.22) : 10.5;
  const maxOutSec = Math.max(currentTimeSec + 1.5, dur - minTailSec);
  const floorSec = Math.max(currentTimeSec + (isManual ? 0.1 : 1.0), 4);

  if (isManual) {
    const nextBar = snapSecToBar(
      currentTimeSec + barSec * 0.25,
      barOff,
      bpm,
      currentTimeSec,
      Math.max(currentTimeSec + 0.5, dur - 2.5)
    );
    return [{ sec: nextBar, label: 'manual-now', bonus: 0.2 }];
  }

  const candidates: Array<{ sec: number; label: string; bonus: number }> = [];
  const pushSnap = (raw: number | undefined, label: string, bonus: number) => {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return;
    const minValid = mixStyle === 'any' ? Math.max(floorSec, Math.min(maxOutSec, dur * 0.2)) : Math.max(floorSec, Math.min(maxOutSec, dur * 0.45));
    const clamped = snapSecToBar(raw, barOff, bpm, minValid, maxOutSec);
    if (clamped >= currentTimeSec - 0.5 && clamped <= dur - 3) {
      if (!candidates.some((c) => Math.abs(c.sec - clamped) < barSec * 0.6)) {
        candidates.push({ sec: clamped, label, bonus });
      }
    }
  };

  if (mixStyle === 'any') {
    const quickStart = Math.max(
      currentTimeSec + 2,
      Math.min(maxOutSec, Math.max(dur * 0.28, currentTimeSec + barSec * 2))
    );
    pushSnap(quickStart, 'any-phrase', 0.24);
  }

  if (mixStyle === 'coro') {
    const lyricChorus = extractChorusFromLyrics(outTrack.lyrics);
    if (lyricChorus.lastChorusEndSec !== null) {
      pushSnap(lyricChorus.lastChorusEndSec, 'lyric-chorus-end', 0.34);
    } else if (lyricChorus.lastChorusSec !== null) {
      pushSnap(lyricChorus.lastChorusSec + barSec * 4, 'lyric-chorus-tail', 0.28);
    }
    if (typeof outTrack.coroMixOutSec === 'number') {
      pushSnap(outTrack.coroMixOutSec, 'dsp-coro-mixout', 0.3);
    }
  }

  if (outTrack.breaksSec && outTrack.breaksSec.length > 0) {
    for (const brk of outTrack.breaksSec) {
      if (brk > Math.max(currentTimeSec, dur * 0.32) && brk < maxOutSec) {
        pushSnap(brk, 'break', 0.26);
      }
    }
  }

  if (typeof outTrack.outroStartSec === 'number') {
    pushSnap(outTrack.outroStartSec, 'outro', mixStyle === 'outro' ? 0.34 : 0.22);
  }

  // Upcoming low-vocal phrase boundary fallback
  const fallbackAnchor =
    mixStyle === 'outro'
      ? dur - Math.min(16, Math.max(6, dur * 0.22))
      : dur * (mixStyle === 'any' ? 0.38 : 0.66);
  pushSnap(fallbackAnchor, 'structural-fallback', 0.1);

  return candidates.sort((a, b) => a.sec - b.sec);
}

/**
 * Generates candidate entry cues on incoming track (instrumental groove intro, Beat-1 start,
 * pre-drop lead bar, or low-vocal verse bar).
 */
function generateInCandidates(
  inTrack: TrackCueAnalysisLike,
  mixStyle: AutoDjMixStyle,
  isManual: boolean
): Array<{ sec: number; label: string; isDropTarget: boolean; bonus: number }> {
  const dur = Math.max(6, inTrack.durationSec || 180);
  const bpm = inTrack.bpm && inTrack.bpm > 40 ? inTrack.bpm : 100;
  const barSec = (60 / bpm) * 4;
  const barOff = inTrack.barOffsetSec ?? inTrack.beatOffsetSec ?? inTrack.introStartSec ?? 0;

  const introStart = Math.max(0, Math.min(dur - 4, inTrack.introStartSec ?? 0));
  const mixInCue = Math.max(introStart, Math.min(dur - 4, inTrack.mixInCueSec ?? introStart));
  const candidates: Array<{ sec: number; label: string; isDropTarget: boolean; bonus: number }> = [];

  const pushIn = (sec: number, label: string, isDropTarget: boolean, bonus: number) => {
    const safeSec = Number(Math.max(0, Math.min(Math.max(0, dur - 4.5), sec)).toFixed(3));
    if (!candidates.some((c) => Math.abs(c.sec - safeSec) < barSec * 0.6)) {
      candidates.push({ sec: safeSec, label, isDropTarget, bonus });
    }
  };

  pushIn(mixInCue, 'groove-cue', false, 0.24);
  if (Math.abs(introStart - mixInCue) > 1.2) {
    pushIn(introStart, 'intro-beat1', false, 0.14);
  }

  // If incoming track has a strong drop/chorus explosion, consider landing directly or 1-2 bars ahead
  const dropTargets =
    inTrack.grooveProfile === 'free-melodic'
      ? []
      : [
          ...(typeof inTrack.coroDropInSec === 'number' ? [inTrack.coroDropInSec] : []),
          ...(inTrack.dropsSec || []),
        ];
  for (const drop of dropTargets) {
    if (drop > introStart + barSec * 1.5 && drop < dur * 0.55) {
      const leadBars = isManual ? 1 : 2;
      const leadCue = snapSecToBar(drop - barSec * leadBars, barOff, bpm, introStart, dur - 5);
      if (mixStyle === 'coro') {
        pushIn(leadCue, 'pre-drop-lead', true, 0.28);
      }
      pushIn(snapSecToBar(drop, barOff, bpm, introStart, dur - 5), 'direct-drop', true, 0.2);
    }
  }

  // Scan first 35% for lowest-vocal 2-bar instrumental entry window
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
    if (lowestVocal < 0.32) {
      pushIn(bestVocalFreeSec, 'vocal-free-bar', false, 0.26);
    }
  }

  return candidates;
}

/**
 * Evaluates all combinations of (outCue × inCue × mixTechnique) and picks the highest-scoring
 * musical transition plan based strictly on real audio analysis.
 */
export function planDjTransition(options: {
  outgoing: TrackCueAnalysisLike;
  incoming: TrackCueAnalysisLike;
  currentTimeSec: number;
  outgoingPlaybackRate?: number;
  mixStyle?: AutoDjMixStyle;
  isManual?: boolean;
}): DjTransitionPlan {
  const {
    outgoing,
    incoming,
    currentTimeSec,
    outgoingPlaybackRate = 1,
    mixStyle = 'coro',
    isManual = false,
  } = options;

  const outBaseBpm = outgoing.bpm && outgoing.bpm > 40 ? outgoing.bpm : 100;
  const effOutBpm = outBaseBpm * Math.max(0.7, Math.min(1.35, outgoingPlaybackRate));
  const inBaseBpm = incoming.bpm && incoming.bpm > 40 ? incoming.bpm : effOutBpm;

  const sync = computeTempoSync(effOutBpm, inBaseBpm);
  const stretchDelta = Math.abs(1 - sync.ratio);

  const outBpmConf = outgoing.bpmConfidence ?? 0.78;
  const inBpmConf = incoming.bpmConfidence ?? 0.78;
  const outGridConf = outgoing.gridConfidence ?? 0.75;
  const inGridConf = incoming.gridConfidence ?? 0.75;
  const minConf = Math.min(outBpmConf, inBpmConf, outGridConf + 0.15, inGridConf + 0.15);

  const harmonicScore =
    outgoing.musicalKey && incoming.musicalKey
      ? evaluateHarmonicCompatibility(outgoing.musicalKey, incoming.musicalKey)
      : 0.55;

  const grooveEval = evaluateGroovePairCompatibility(
    outgoing.grooveProfile,
    incoming.grooveProfile
  );

  // Determine whether beatmatching is genuinely musical (never force beat sync on unreliable tracks or >16% stretches)
  const isHalfOrDouble = sync.mode === 'double' || sync.mode === 'half';
  const maxStretchAllowed = isHalfOrDouble ? 0.11 : 0.16;
  const beatSyncAllowed =
    sync.compatible &&
    stretchDelta <= maxStretchAllowed &&
    minConf >= 0.34 &&
    outgoing.grooveProfile !== 'free-melodic' &&
    incoming.grooveProfile !== 'free-melodic';

  // Moderate tempo gap (e.g. 80 -> 100 or 16%..25%) can use Tempo Transition if rhythm confidence is solid
  const rawDirectRatio = effOutBpm / Math.max(40, inBaseBpm);
  const rawHalfRatio = effOutBpm / Math.max(40, inBaseBpm * 0.5);
  const rawDoubleRatio = effOutBpm / Math.max(40, inBaseBpm * 2);
  const closestRawGap = Math.min(
    Math.abs(1 - rawDirectRatio),
    Math.abs(1 - rawHalfRatio),
    Math.abs(1 - rawDoubleRatio)
  );
  const canTempoTransition =
    !beatSyncAllowed &&
    closestRawGap <= 0.21 &&
    minConf >= 0.45 &&
    grooveEval.compat >= 0.52;

  const outCandidates = generateOutCandidates(outgoing, currentTimeSec, mixStyle, isManual);
  const inCandidates = generateInCandidates(incoming, mixStyle, isManual);

  const outDur = Math.max(8, outgoing.durationSec || 180);
  const inDur = Math.max(8, incoming.durationSec || 180);
  const outStep = outgoing.frameStepSec || 0.5;
  const inStep = incoming.frameStepSec || 0.5;

  const techniques: MixTechnique[] = beatSyncAllowed
    ? [
        'phrase-mix',
        'beat-mix',
        'bass-swap',
        'eq-mix',
        'harmonic-mix',
        'loop-mix',
        'stem-mix',
        'filter-mix',
        'drop-mix',
      ]
    : canTempoTransition
    ? ['tempo-transition', 'echo-out', 'filter-mix', 'drop-mix', 'loop-mix', 'cut-mix']
    : ['echo-out', 'drop-mix', 'filter-mix', 'cut-mix', 'loop-mix'];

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
        const fastMult = meanBpm >= 145 ? 2 : 1;

        let desiredBars = 4 * fastMult;
        if (tech === 'cut-mix') desiredBars = 1;
        else if (tech === 'echo-out' || tech === 'drop-mix') desiredBars = 2 * fastMult;
        else if (tech === 'filter-mix' || tech === 'tempo-transition') desiredBars = 2 * fastMult;
        else if (tech === 'harmonic-mix' || tech === 'phrase-mix') desiredBars = 4 * fastMult;

        if (isManual && desiredBars > 2 * fastMult) desiredBars = 2 * fastMult;
        desiredBars = Math.min(desiredBars, grooveEval.maxOverlapBars * fastMult);
        if (outDur < 36 || inDur < 36) desiredBars = Math.min(desiredBars, 2);

        const maxBarsFit = Math.max(1, Math.floor((Math.min(remainingOutSec, remainingInSec) * 0.85) / barSec));
        const durationBars = Math.max(1, Math.min(desiredBars, maxBarsFit));
        const durationSec = Number(Math.max(1.6, durationBars * barSec).toFixed(2));

        // Analyze real audio overlap signals
        const outVocal = sampleCurveWindow(outgoing.vocalCurve, outStep, outC.sec, durationSec, 0.35);
        const inVocal = sampleCurveWindow(incoming.vocalCurve, inStep, inC.sec, durationSec, 0.35);
        const vocalCollision = Number((outVocal * inVocal).toFixed(3));

        const outBass = sampleCurveWindow(outgoing.bassCurve, outStep, outC.sec, durationSec, 0.55);
        const inBass = sampleCurveWindow(incoming.bassCurve, inStep, inC.sec, durationSec, 0.55);
        const lowEndClash =
          tech === 'bass-swap' ||
          tech === 'eq-mix' ||
          tech === 'echo-out' ||
          tech === 'filter-mix' ||
          tech === 'cut-mix' ||
          tech === 'drop-mix' ||
          tech === 'tempo-transition'
            ? outBass * inBass * 0.22
            : outBass * inBass * grooveEval.clashRisk;

        const outEnergy = sampleCurveWindow(outgoing.energyCurve, outStep, outC.sec, durationSec, 0.7);
        const inEnergy = sampleCurveWindow(incoming.energyCurve, inStep, inC.sec, durationSec, 0.7);
        const energyContinuity = 1 - Math.min(1, Math.abs(outEnergy - inEnergy));

        // Determine if Stem vocal ducking is advantageous
        let stemDuckTarget: StemDuckTarget = 'none';
        if (vocalCollision >= 0.14 && tech !== 'cut-mix' && tech !== 'echo-out' && tech !== 'drop-mix') {
          stemDuckTarget = outVocal >= inVocal ? 'outgoing' : 'incoming';
        }
        const effectiveVocalPenalty =
          stemDuckTarget !== 'none' || tech === 'stem-mix' || tech === 'echo-out' || tech === 'drop-mix'
            ? vocalCollision * 0.25
            : vocalCollision * 1.25;

        // Score technique suitability to exact musical context
        const isOrganicLatin =
          outgoing.grooveProfile === 'latin-perc' || incoming.grooveProfile === 'latin-perc';
        const bothFourOnFloor =
          outgoing.grooveProfile === 'four-on-floor' && incoming.grooveProfile === 'four-on-floor';
        let techFit = 0.5;
        switch (tech) {
          case 'beat-mix':
            techFit = beatSyncAllowed
              ? 0.8 + (bothFourOnFloor && stretchDelta < 0.04 ? 0.12 : 0) - stretchDelta * 2.2 - grooveEval.clashRisk * 0.45
              : -2;
            break;
          case 'phrase-mix':
            techFit = beatSyncAllowed
              ? 0.83 + (outC.label.includes('chorus') || outC.label === 'outro' ? 0.11 : 0) - stretchDelta * 1.5
              : -2;
            break;
          case 'bass-swap':
            techFit = beatSyncAllowed
              ? 0.79 +
                (inC.isDropTarget && !isOrganicLatin ? 0.15 : 0) +
                (bothFourOnFloor && outBass * inBass > 0.35 ? 0.12 : 0) -
                stretchDelta * 1.4
              : -2;
            break;
          case 'eq-mix':
            techFit = beatSyncAllowed
              ? 0.78 +
                (isOrganicLatin ? 0.22 : grooveEval.compat >= 0.65 && grooveEval.clashRisk >= 0.45 ? 0.14 : 0)
              : -2;
            break;
          case 'harmonic-mix':
            techFit = beatSyncAllowed && harmonicScore >= 0.85 && vocalCollision < 0.2
              ? 0.91 + (harmonicScore - 0.85) * 0.6 - vocalCollision * 0.4
              : beatSyncAllowed
              ? 0.56
              : -2;
            break;
          case 'stem-mix':
            techFit =
              beatSyncAllowed && vocalCollision >= 0.14
                ? 0.96 + Math.min(0.18, vocalCollision * 0.45)
                : beatSyncAllowed
                ? 0.62
                : -2;
            break;
          case 'loop-mix':
            // Best when outgoing track is near end or incoming has short non-vocal groove intro
            techFit =
              remainingOutSec < barSec * 4.5 || (inC.label === 'vocal-free-bar' && vocalCollision < 0.12)
                ? 0.9
                : 0.6;
            break;
          case 'tempo-transition':
            // Best for moderate bridges like 80->100 when continuous stretch is borderline
            techFit = canTempoTransition
              ? 1.03 - closestRawGap * 0.3 + (grooveEval.compat >= 0.7 ? 0.06 : 0)
              : -2;
            break;
          case 'echo-out':
            // Premier safe & musical pro transition when BPM differs widely, grooves clash, or vocals conflict
            techFit = !beatSyncAllowed
              ? 0.88 + (outVocal > 0.24 ? 0.09 : 0) + grooveEval.clashRisk * 0.12
              : 0.66 + grooveEval.clashRisk * 0.18;
            break;
          case 'drop-mix':
            techFit =
              inC.isDropTarget
                ? !beatSyncAllowed
                  ? 0.98 + (inC.label === 'direct-drop' ? 0.06 : 0)
                  : 0.84
                : 0.56;
            break;
          case 'filter-mix':
            techFit =
              outC.label === 'break' || (!beatSyncAllowed && grooveEval.clashRisk < 0.55 && outVocal < 0.25)
                ? 0.91
                : 0.68;
            break;
          case 'cut-mix':
            techFit =
              !beatSyncAllowed && inEnergy >= 0.72 && inVocal < 0.22 && closestRawGap > 0.28
                ? 0.86
                : 0.52;
            break;
        }

        if (techFit < 0) continue;

        const stretchQuality = beatSyncAllowed
          ? Math.max(0, 1 - stretchDelta * 3.5)
          : tech === 'tempo-transition'
          ? 0.88
          : 0.95; // Drop/Echo/Cut plays incoming at 1.0x natural fidelity (zero stretch artifacts!)

        const score =
          techFit * 1.4 +
          outC.bonus +
          inC.bonus +
          grooveEval.compat * 0.45 +
          harmonicScore * 0.22 +
          stretchQuality * 0.36 +
          energyContinuity * 0.28 -
          effectiveVocalPenalty * 1.15 -
          lowEndClash * 0.65;

        if (!bestPlan || score > bestPlan.qualityScore) {
          const useEchoOut =
            tech === 'echo-out' ||
            (!beatSyncAllowed && tech === 'cut-mix' && outVocal > 0.35);
          const useOutLoop = tech === 'loop-mix' || (!beatSyncAllowed && remainingOutSec < 6.5 && tech === 'tempo-transition');

          const nearestTempoRatio = [rawDirectRatio, rawHalfRatio, rawDoubleRatio].reduce(
            (best, cand) => (Math.abs(1 - cand) < Math.abs(1 - best) ? cand : best),
            rawDirectRatio
          );
          const startRatio = beatSyncAllowed
            ? sync.ratio
            : tech === 'tempo-transition'
            ? Number(Math.max(0.79, Math.min(1.22, nearestTempoRatio)).toFixed(4))
            : 1;

          const reasonParts = [
            tech.toUpperCase(),
            beatSyncAllowed
              ? `sync ${sync.ratio.toFixed(3)}x (${sync.mode})`
              : canTempoTransition && tech === 'tempo-transition'
              ? `puente tempo ${Math.round(effOutBpm)}→${Math.round(inBaseBpm)} BPM`
              : `cambio limpio ${Math.round(effOutBpm)}→${Math.round(inBaseBpm)} BPM`,
            `${outC.label}→${inC.label}`,
            stemDuckTarget !== 'none' ? `stem-${stemDuckTarget}` : null,
            `camelot=${Math.round(harmonicScore * 100)}%`,
          ].filter(Boolean);

          bestPlan = {
            technique: tech,
            fallbackTechnique: useEchoOut ? 'filter-mix' : 'echo-out',
            outCueSec: outC.sec,
            inCueSec: inC.sec,
            durationBars,
            durationSec,
            sync,
            beatSyncAllowed,
            startRatio,
            endRatio: 1,
            useEchoOut,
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

  // Guaranteed safe fallback plan
  const safeBarSec = (60 / Math.max(60, effOutBpm)) * 4;
  return {
    technique: 'echo-out',
    fallbackTechnique: 'filter-mix',
    outCueSec: Number(Math.max(currentTimeSec, outDur - Math.max(6, safeBarSec * 2)).toFixed(3)),
    inCueSec: incoming.mixInCueSec ?? incoming.introStartSec ?? 0,
    durationBars: 2,
    durationSec: Number((safeBarSec * 2).toFixed(2)),
    sync,
    beatSyncAllowed: false,
    startRatio: 1,
    endRatio: 1,
    useEchoOut: true,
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
