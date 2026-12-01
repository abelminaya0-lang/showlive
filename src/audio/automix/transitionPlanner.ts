import {
  AutoDjMixStyle,
  AutomixProMode,
  ChannelEqState,
  CompatibilityBreakdown,
  MusicalGenre,
  PreferredTrackDuration,
  StemMode,
  TrackAnalysisProfile,
  TrackItem,
  TransitionType,
} from '../../types/showlive';
import { extractBpmFromTrackName, extractChorusFromLyrics } from '../../utils/bpmUtils';
import { evaluateHarmonicCompatibility } from '../../utils/musicalNotes';
import { BeatSyncPlan, evaluateBeatSyncPlan } from './beatSyncEngine';
import { computeTrackCompatibility } from './compatibilityScorer';
import { clamp, round3 } from './dspTypes';
import { findBestInstrumentalWindow, getWindowVocalActivity } from './vocalDetector';

export interface TransitionPlan {
  transitionType: TransitionType;
  bars: number;
  beatSync: BeatSyncPlan;
  compatibility: CompatibilityBreakdown;
  mixOutSec: number;
  mixInSec: number;
  useEchoOut: boolean;
  echoFeedback: number;
  echoWetPeak: number;
  useLoopIn: boolean;
  loopBeats: 4 | 8;
  vocalGuardStem: {
    outgoingStem: StemMode;
    incomingStem: StemMode;
    active: boolean;
  };
  reason: string;
}

export interface TransitionFrameOutput {
  fromEq: ChannelEqState;
  toEq: ChannelEqState;
  crossfader: number;
  fromEchoWet: number;
  phase: 'blending' | 'bass-swap' | 'gliding';
  releaseIncomingLoop: boolean;
  outgoingStem: StemMode;
  incomingStem: StemMode;
  fromRateMult: number;
  toRateMult: number;
}

/**
 * Computes Bar-1 phrase-quantized MIX OUT time considering mode, mixStyle, structure & preferred track play duration.
 */
export function computeSmartMixOutSec(
  track: TrackItem | null | undefined,
  duration: number,
  style: AutoDjMixStyle,
  preferredDuration: PreferredTrackDuration = 'auto'
): number {
  if (!duration || duration <= 5) return Math.max(2, (duration || 8) * 0.65);

  const profile = track?.analysisProfile;
  const minTailSec = duration < 45 ? Math.max(5.0, duration * 0.24) : 11.5;
  const minOutSec = Math.max(4, duration * 0.25);
  const maxOutSec = Math.max(minOutSec + 1, duration - minTailSec);

  const snapToBar = (sec: number, minBound = minOutSec, maxBound = maxOutSec) => {
    const bpm = profile?.originalBpm ?? track?.bpm;
    if (bpm && bpm > 40) {
      const barSec = (60 / bpm) * 4;
      const barOff = profile?.barOffsetSec ?? track?.barOffsetSec ?? track?.beatOffsetSec ?? track?.introStartSec ?? 0;
      const k = Math.round((sec - barOff) / barSec);
      const snapped = barOff + k * barSec;
      if (snapped >= minBound && snapped <= maxBound) {
        return round3(snapped);
      }
    }
    return round3(clamp(sec, minBound, maxBound));
  };

  // Explicit preferred play duration override (60s / 90s / 120s)
  if (preferredDuration === '60' || preferredDuration === '90' || preferredDuration === '120') {
    const targetPlaySec = Number(preferredDuration);
    const intro = profile?.mixInCueSec ?? track?.mixInCueSec ?? track?.introStartSec ?? 0;
    const rawTarget = clamp(intro + targetPlaySec, Math.max(12, minOutSec), maxOutSec);
    return snapToBar(rawTarget, Math.max(12, minOutSec), maxOutSec);
  }

  if (preferredDuration === 'full' || style === 'outro') {
    const fullTarget =
      profile?.outroStartSec ??
      track?.outroStartSec ??
      Math.max(duration * 0.62, duration - 15);
    return snapToBar(clamp(fullTarget, duration * 0.52, maxOutSec), duration * 0.52, maxOutSec);
  }

  if (style === 'any') {
    const minAnySec = Math.max(6, Math.min(18, duration * 0.24));
    const anyAnchor = clamp(duration * 0.36, minAnySec, maxOutSec);
    return snapToBar(anyAnchor, minAnySec, maxOutSec);
  }

  // 'coro' intelligent selection: lyrics chorus -> analyzed coroMixOutSec -> outroStartSec
  const minCoroOut = Math.max(minOutSec, duration * 0.45);
  const lyricChorus = extractChorusFromLyrics(track?.lyrics);
  const lyricTarget =
    lyricChorus.lastChorusEndSec ??
    (lyricChorus.lastChorusSec !== null ? lyricChorus.lastChorusSec + 10 : null);

  if (lyricTarget !== null && lyricTarget >= minCoroOut && lyricTarget <= maxOutSec) {
    return snapToBar(lyricTarget, minCoroOut, maxOutSec);
  }

  const coroCandidate = profile?.coroMixOutSec ?? track?.coroMixOutSec;
  if (coroCandidate !== undefined && coroCandidate >= minCoroOut && coroCandidate <= maxOutSec) {
    return snapToBar(coroCandidate, minCoroOut, maxOutSec);
  }

  const outroCandidate = profile?.outroStartSec ?? track?.outroStartSec;
  if (outroCandidate !== undefined && outroCandidate >= duration * 0.55 && outroCandidate <= maxOutSec) {
    return snapToBar(outroCandidate, duration * 0.55, maxOutSec);
  }

  const fallbackTarget = clamp(
    duration - Math.min(16, Math.max(6, duration * 0.26)),
    minCoroOut,
    maxOutSec
  );
  return snapToBar(fallbackTarget, minCoroOut, maxOutSec);
}

/**
 * Selects the smartest MIX IN cue on the incoming track given transition style, mode & vocal activity.
 */
export function computeSmartMixInSec(
  incomingTrack: TrackItem | null | undefined,
  mode: AutomixProMode,
  mixStyle: AutoDjMixStyle,
  isManual = false
): number {
  if (!incomingTrack) return 0;
  const profile = incomingTrack.analysisProfile;
  const baseCue =
    profile?.mixInCueSec ?? incomingTrack.mixInCueSec ?? incomingTrack.introStartSec ?? 0;
  const inBpm =
    profile?.originalBpm ??
    incomingTrack.bpm ??
    extractBpmFromTrackName(incomingTrack.name);
  const dur = profile?.durationSec ?? incomingTrack.durationSec ?? 180;

  if (!inBpm || inBpm <= 40 || dur < 14) {
    return round3(baseCue);
  }

  const barSec = (60 / Math.max(55, inBpm)) * 4;
  const barOff =
    profile?.barOffsetSec ??
    incomingTrack.barOffsetSec ??
    incomingTrack.beatOffsetSec ??
    incomingTrack.introStartSec ??
    0;

  // In high-energy / Coro modes, enter 1-2 bars ahead of the Drop/Chorus explosion when available
  const dropSec = profile?.coroDropInSec ?? incomingTrack.coroDropInSec;
  if (
    (mixStyle === 'coro' || mode === 'discoteca' || mode === 'old_school') &&
    typeof dropSec === 'number' &&
    dropSec > baseCue + barSec * 2
  ) {
    const leadBars = mode === 'old_school' || isManual ? 1 : 2;
    const rawLead = dropSec - barSec * leadBars;
    const k = Math.round((rawLead - barOff) / barSec);
    const snapped = barOff + k * barSec;
    const maxSafe = dur - Math.max(10, barSec * 4);
    if (snapped >= baseCue && snapped <= Math.min(maxSafe, dropSec - barSec * 0.8)) {
      return round3(snapped);
    }
  }

  // In Mix Suave, prefer starting on an instrumental low-vocal bar near intro
  if (mode === 'mix_suave' && profile?.vocalTimeline?.length) {
    const inst = findBestInstrumentalWindow(
      profile.vocalTimeline,
      baseCue,
      Math.min(dur * 0.28, baseCue + barSec * 6),
      barSec * 2
    );
    if (inst.vocalScore < 0.35) {
      const k = Math.round((inst.startSec - barOff) / barSec);
      const snapped = clamp(barOff + k * barSec, baseCue, dur * 0.28);
      return round3(snapped);
    }
  }

  return round3(baseCue);
}

/**
 * AI Transition Planner: evaluates both tracks, compatibility, genre rules, vocal overlap & DJ mode
 * to pick one of the 11 pro transition techniques and build its automation parameters.
 */
export function planAiTransition(params: {
  outgoingTrack: TrackItem | null | undefined;
  incomingTrack: TrackItem | null | undefined;
  outgoingEffectiveBpm: number | null;
  outgoingRemainingSec: number;
  mode: AutomixProMode;
  mixStyle: AutoDjMixStyle;
  preferredDuration: PreferredTrackDuration;
  mixOutSec: number;
  mixInSec: number;
  isManual?: boolean;
  lastTransitionType?: TransitionType | null;
}): TransitionPlan {
  const {
    outgoingTrack,
    incomingTrack,
    outgoingEffectiveBpm,
    outgoingRemainingSec,
    mode,
    preferredDuration,
    mixOutSec,
    mixInSec,
    isManual = false,
    lastTransitionType,
  } = params;

  const outProf: TrackAnalysisProfile | null = outgoingTrack?.analysisProfile ?? null;
  const inProf: TrackAnalysisProfile | null = incomingTrack?.analysisProfile ?? null;

  const inBaseBpm =
    inProf?.originalBpm ??
    incomingTrack?.bpm ??
    (incomingTrack?.name ? extractBpmFromTrackName(incomingTrack.name) : null);

  const beatSync = evaluateBeatSyncPlan(outgoingEffectiveBpm, inBaseBpm, {
    tempoStability: inProf?.tempoStability,
    bpmConfidence: inProf?.bpmConfidence,
  });

  const compatibility = computeTrackCompatibility(
    {
      track: outgoingTrack,
      profile: outProf,
      effectiveBpm: outgoingEffectiveBpm,
      mixOutSec,
    },
    {
      track: incomingTrack,
      profile: inProf,
      mixInSec,
    }
  );

  const genreOut: MusicalGenre = outProf?.genre ?? outgoingTrack?.genre ?? 'general';
  const genreIn: MusicalGenre = inProf?.genre ?? incomingTrack?.genre ?? 'general';

  const keyA = outProf?.camelotCode || outgoingTrack?.camelotCode || outgoingTrack?.musicalKey;
  const keyB = inProf?.camelotCode || incomingTrack?.camelotCode || incomingTrack?.musicalKey;
  const harmonicScore = keyA && keyB ? evaluateHarmonicCompatibility(keyA, keyB) : 0.45;

  const outVoc = outProf
    ? getWindowVocalActivity(outProf.vocalTimeline, mixOutSec, mixOutSec + 6)
    : 0.3;
  const inVoc = inProf
    ? getWindowVocalActivity(inProf.vocalTimeline, mixInSec, mixInSec + 6)
    : 0.3;
  const hasVocalClash = outVoc >= 0.42 && inVoc >= 0.42;

  const absPct = Math.abs(beatSync.pctDiff);
  const avgBpm = 0.5 * (beatSync.outgoingBpm + beatSync.effectiveIncomingBpm);

  let chosen: TransitionType = 'Bass Swap';
  let desiredBars = 4;
  let reason = 'Mezcla progresiva sincronizada';

  // 1. BPM > 10% or forcedTempoTransition: avoid forced beat stretch
  if (beatSync.syncPolicy === 'tempo_transition' || !beatSync.compatible) {
    if (mode === 'old_school' || genreIn === 'hiphop') {
      chosen = lastTransitionType === 'Cut Mix' ? 'Echo Out' : 'Cut Mix';
      desiredBars = 2;
      reason = `Diferencia de BPM (${absPct.toFixed(1)}%) — ${chosen} limpio en frase`;
    } else if (genreIn === 'reggaeton_clasico' || genreIn === 'reggaeton_moderno' || mode === 'discoteca') {
      chosen = absPct > 18 ? 'Echo Out' : 'Drop Mix';
      desiredBars = 2;
      reason = `Salto de tempo (${absPct.toFixed(1)}%) — ${chosen} en Beat 1`;
    } else {
      chosen = lastTransitionType === 'Echo Out' ? 'Tempo Transition' : 'Echo Out';
      desiredBars = 2;
      reason = `BPM distintos (${absPct.toFixed(1)}%) — cola de eco y cambio musical`;
    }
  } else if (beatSync.syncPolicy === 'special') {
    // 6% - 10% BPM gap: special tempo transition or filter/echo bridge
    if (mode === 'discoteca') {
      chosen = 'Filter Mix';
      desiredBars = 4;
    } else if (genreOut === 'salsa' || genreOut === 'bachata') {
      chosen = 'Echo Out';
      desiredBars = 4;
    } else {
      chosen = 'Tempo Transition';
      desiredBars = 4;
    }
    reason = `Ajuste de tempo controlado (${absPct.toFixed(1)}%)`;
  } else {
    // <= 6% BPM compatible range: AI chooses by mode + vocals + harmonic + genre
    const candidates: Array<{ type: TransitionType; score: number; bars: number; reason: string }> = [];

    const avoidRepeat = (t: TransitionType) => (lastTransitionType === t ? -14 : 0);

    if (hasVocalClash) {
      candidates.push({
        type: 'Stem Mix',
        score: 88 + (mode === 'inteligente' ? 8 : 0) + avoidRepeat('Stem Mix'),
        bars: genreIn === 'electronic_house' ? 8 : 4,
        reason: 'Protección vocal: atenúa voz saliente vía Stems',
      });
    }

    if (harmonicScore >= 0.85) {
      candidates.push({
        type: 'Harmonic Mix',
        score:
          76 +
          (mode === 'mix_suave' ? 16 : mode === 'inteligente' ? 10 : 4) +
          avoidRepeat('Harmonic Mix'),
        bars: mode === 'mix_suave' || genreIn === 'electronic_house' ? 8 : 4,
        reason: `Afinidad tonal Camelot (${keyA || '?'} → ${keyB || '?'})`,
      });
    }

    // Genre-driven candidates
    if (genreIn === 'electronic_house' || genreOut === 'electronic_house') {
      candidates.push({
        type: 'Bass Swap',
        score: 84 + (mode === 'discoteca' ? 8 : 4) + avoidRepeat('Bass Swap'),
        bars: mode === 'mix_suave' ? 16 : 8,
        reason: 'Electrónica/House: intercambio limpio de graves por frases',
      });
      candidates.push({
        type: 'Filter Mix',
        score: 74 + (mode === 'discoteca' ? 8 : 0) + avoidRepeat('Filter Mix'),
        bars: 8,
        reason: 'Barrido de filtro HPF/LPF progresivo',
      });
    }

    if (genreIn === 'reggaeton_clasico' || mode === 'old_school') {
      candidates.push({
        type: 'Loop Mix',
        score: 82 + (mode === 'old_school' ? 12 : 0) + avoidRepeat('Loop Mix'),
        bars: 4,
        reason: 'Loop rítmico sincronizado de dembow antes del drop',
      });
      candidates.push({
        type: 'Cut Mix',
        score: 78 + (mode === 'old_school' ? 10 : 0) + avoidRepeat('Cut Mix'),
        bars: 2,
        reason: 'Corte preciso en primer golpe del compás',
      });
      candidates.push({
        type: 'Drop Mix',
        score: 80 + avoidRepeat('Drop Mix'),
        bars: 4,
        reason: 'Entrada de alto impacto en Drop sincronizado',
      });
    }

    if (genreIn === 'reggaeton_moderno') {
      candidates.push({
        type: 'Filter Mix',
        score: 81 + avoidRepeat('Filter Mix'),
        bars: 4,
        reason: 'Reguetón moderno: filtro dinámico + control vocal',
      });
      candidates.push({
        type: 'Drop Mix',
        score: 79 + (mode === 'discoteca' ? 10 : 0) + avoidRepeat('Drop Mix'),
        bars: 4,
        reason: 'Construcción rápida y caída directa al drop',
      });
    }

    if (genreIn === 'salsa' || genreOut === 'salsa') {
      candidates.push({
        type: 'Echo Out',
        score: 79 + (mode === 'fiesta' ? 8 : 0) + avoidRepeat('Echo Out'),
        bars: 4,
        reason: 'Salsa: salida musical con eco respetando clave y percusión',
      });
      candidates.push({
        type: 'Beat Mix',
        score: absPct <= 2.5 ? 82 + avoidRepeat('Beat Mix') : 62,
        bars: 4,
        reason: 'Salsa: sincronización rítmica respetando compás',
      });
    }

    if (genreIn === 'bachata' || genreOut === 'bachata') {
      candidates.push({
        type: 'EQ Mix',
        score: 84 + (mode === 'mix_suave' ? 10 : 0) + avoidRepeat('EQ Mix'),
        bars: 8,
        reason: 'Bachata: mezcla suave de ecualización sin cortes bruscos',
      });
    }

    if (genreIn === 'cumbia' || genreIn === 'merengue' || mode === 'fiesta') {
      candidates.push({
        type: 'Beat Mix',
        score: 82 + (mode === 'fiesta' ? 10 : 0) + avoidRepeat('Beat Mix'),
        bars: avgBpm >= 145 ? 8 : 4,
        reason: 'Continuidad bailable de percusión y ritmo',
      });
      candidates.push({
        type: 'Bass Swap',
        score: 79 + avoidRepeat('Bass Swap'),
        bars: avgBpm >= 145 ? 8 : 4,
        reason: 'Cruce limpio de bajos manteniendo el baile',
      });
    }

    if (genreIn === 'hiphop' || genreOut === 'hiphop') {
      candidates.push({
        type: 'Loop Mix',
        score: 82 + avoidRepeat('Loop Mix'),
        bars: 4,
        reason: 'Hip-Hop: bucle corto de entrada y cambio directo',
      });
      candidates.push({
        type: 'Cut Mix',
        score: 79 + avoidRepeat('Cut Mix'),
        bars: 2,
        reason: 'Hip-Hop: corte preciso en Beat 1',
      });
    }

    // Universal baselines so all 5 modes always have clean options
    candidates.push({
      type: 'EQ Mix',
      score: 72 + (mode === 'mix_suave' ? 14 : 0) + avoidRepeat('EQ Mix'),
      bars: mode === 'mix_suave' ? 8 : 4,
      reason: 'Ecualización automatizada LOW/MID/HIGH progresiva',
    });
    candidates.push({
      type: 'Bass Swap',
      score: 75 + (mode === 'discoteca' ? 8 : 0) + avoidRepeat('Bass Swap'),
      bars: 4,
      reason: 'Intercambio de graves en Beat 1 sin choque de bajos',
    });

    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0];
    chosen = best.type;
    desiredBars = best.bars;
    reason = best.reason;
  }

  // Fit bar duration strictly into remaining time budget
  const barDurationSec = (60 / Math.max(55, avgBpm)) * 4;
  if (avgBpm >= 145 && desiredBars < 4) {
    desiredBars *= 2;
  }
  if (isManual && desiredBars > 4) {
    desiredBars = 4;
  }
  if (preferredDuration !== 'full' && desiredBars > 8) {
    desiredBars = 8;
  }

  const maxFitBars = Math.max(1, Math.floor((outgoingRemainingSec * 0.85) / barDurationSec));
  const bars = Math.min(desiredBars, maxFitBars >= 8 ? 8 : maxFitBars >= 4 ? 4 : maxFitBars >= 2 ? 2 : 1);

  const useEchoOut = chosen === 'Echo Out' || chosen === 'Tempo Transition';
  const useLoopIn = chosen === 'Loop Mix';
  const loopBeats: 4 | 8 = avgBpm >= 118 ? 8 : 4;

  // Stem vocal guard: whenever Stem Mix is chosen OR vocal clash occurs under compatible Beat/EQ modes
  const activateStemGuard =
    chosen === 'Stem Mix' ||
    (hasVocalClash &&
      chosen !== 'Cut Mix' &&
      chosen !== 'Echo Out' &&
      (mode === 'inteligente' || mode === 'mix_suave' || mode === 'fiesta'));

  return {
    transitionType: chosen,
    bars,
    beatSync,
    compatibility,
    mixOutSec,
    mixInSec,
    useEchoOut,
    echoFeedback: genreOut === 'salsa' || genreOut === 'hiphop' ? 0.42 : 0.48,
    echoWetPeak: chosen === 'Echo Out' ? 0.56 : 0.34,
    useLoopIn,
    loopBeats,
    vocalGuardStem: {
      outgoingStem: activateStemGuard ? 'instrumental' : 'full',
      incomingStem: 'full',
      active: activateStemGuard,
    },
    reason,
  };
}

/**
 * Evaluates real-time DSP EQ, filter, crossfader, gain, echo send, stem state & coupled tempo bridge
 * for normalized progress t in [0..1] across the transition.
 */
export function evaluateTransitionAutomation(
  plan: TransitionPlan,
  tRaw: number,
  startFromEq: ChannelEqState,
  startXf: number,
  targetSide: -1 | 1,
  fromStartRate: number
): TransitionFrameOutput {
  const t = clamp(tRaw, 0, 1);
  const startFromVol = Math.max(0.85, startFromEq.volume ?? 1.0);
  const { transitionType, beatSync, vocalGuardStem } = plan;

  const isCut = transitionType === 'Cut Mix';
  const isEcho = transitionType === 'Echo Out';
  const isDrop = transitionType === 'Drop Mix' || !beatSync.compatible;
  const isFilter = transitionType === 'Filter Mix' || transitionType === 'Tempo Transition';
  const isLongEq = transitionType === 'EQ Mix' || transitionType === 'Harmonic Mix';

  // 1. Coupled Master-Tempo Bridge (or clean unstretched groove on Drop Cut / Echo Out)
  let fromRateMult = 1;
  let toRateMult = beatSync.initialIncomingRate;
  if (beatSync.compatible && !isCut && !isEcho) {
    let tempoRamp = 0;
    if (t >= 0.86) tempoRamp = 1;
    else if (t > 0.25) {
      const tr = (t - 0.25) / 0.61;
      tempoRamp = tr * tr * (3 - 2 * tr);
    }
    const startBpm = beatSync.outgoingBpm;
    const endBpm = beatSync.effectiveIncomingBpm;
    const masterBpm = startBpm + (endBpm - startBpm) * tempoRamp;
    fromRateMult = masterBpm / Math.max(40, startBpm);
    toRateMult = masterBpm / Math.max(40, endBpm);
  } else if (transitionType === 'Tempo Transition' && beatSync.pctDiff !== 0) {
    // Progressive tempo slide even on wide >6% gaps without abrupt jump
    const smoothT = t * t * (3 - 2 * t);
    toRateMult = 1 + (clamp(beatSync.outgoingBpm / Math.max(40, beatSync.incomingBaseBpm), 0.86, 1.14) - 1) * (1 - smoothT);
  } else {
    toRateMult = beatSync.compatible ? beatSync.initialIncomingRate : 1;
  }

  // 2. Crossfader curve
  const xfStart = isCut ? 0.42 : isDrop ? 0.2 : 0.12;
  const xfSpan = isCut ? 0.16 : isDrop ? 0.48 : 0.76;
  const xfProg = t <= xfStart ? 0 : Math.min(1, (t - xfStart) / xfSpan);
  const smoothXf = xfProg * xfProg * (3 - 2 * xfProg);
  const crossfader = Number((startXf + (targetSide - startXf) * smoothXf).toFixed(3));

  // 3. Channel Volumes (equal-power cosine, ensuring two basses/tracks never sum > clipping)
  let inVol = 1;
  let outVol = startFromVol;
  if (isCut) {
    inVol = t < 0.48 ? 0 : t < 0.56 ? Number(((t - 0.48) / 0.08).toFixed(3)) : 1;
    outVol = t < 0.48 ? startFromVol : t < 0.6 ? Number((startFromVol * (1 - (t - 0.48) / 0.12)).toFixed(3)) : 0;
  } else if (isEcho) {
    const iv = clamp((t - 0.35) / 0.3, 0, 1);
    inVol = Number((0.5 * (1 - Math.cos(Math.PI * iv))).toFixed(3));
    const ov = clamp((t - 0.28) / 0.32, 0, 1);
    outVol = Number((startFromVol * 0.5 * (1 + Math.cos(Math.PI * ov))).toFixed(3));
  } else {
    const ivSpan = isLongEq ? 0.5 : isDrop ? 0.28 : 0.42;
    const ivStart = isDrop ? 0.18 : 0;
    const iv = clamp((t - ivStart) / ivSpan, 0, 1);
    inVol = Number((0.5 * (1 - Math.cos(Math.PI * iv))).toFixed(3));

    const fadeStartT = isDrop ? 0.18 : isLongEq ? 0.3 : 0.22;
    const fadeEndT = isDrop ? 0.7 : 0.9;
    if (t >= fadeEndT) {
      outVol = 0;
    } else if (t > fadeStartT) {
      const ov = (t - fadeStartT) / (fadeEndT - fadeStartT);
      outVol = Number((startFromVol * 0.5 * (1 + Math.cos(Math.PI * ov))).toFixed(3));
    }
  }

  // 4. EQ & Filter Choreography (never two heavy basses overlapping at 0 dB!)
  let outHigh = startFromEq.high;
  let outMid = startFromEq.mid;
  let outLow = startFromEq.low;
  let outFilter = startFromEq.filter;
  let inHigh = -3.0;
  let inMid = -5.0;
  let inLow = -24;
  let inFilter = isFilter ? -0.45 : 0.18;
  let phase: 'blending' | 'bass-swap' | 'gliding' = 'blending';

  if (isCut) {
    if (t < 0.48) {
      phase = 'blending';
      inLow = -24;
      inMid = -12;
      inHigh = -8;
      inFilter = 0;
    } else {
      phase = 'bass-swap';
      inLow = 0;
      inMid = 0;
      inHigh = 0;
      inFilter = 0;
      outLow = -24;
      outMid = -18;
      outHigh = -14;
    }
  } else if (isEcho) {
    if (t < 0.38) {
      phase = 'blending';
      const p1 = t / 0.38;
      outLow = Number((startFromEq.low + (-18 - startFromEq.low) * p1).toFixed(1));
      outFilter = Number((startFromEq.filter + 0.35 * p1).toFixed(2));
      inLow = -18;
      inMid = -4;
      inHigh = -2;
      inFilter = 0;
    } else {
      phase = t < 0.65 ? 'bass-swap' : 'gliding';
      const p2 = (t - 0.38) / 0.62;
      outLow = -24;
      outMid = Number((-14 * p2).toFixed(1));
      outHigh = Number((-10 * p2).toFixed(1));
      outFilter = Number((0.35 + 0.48 * p2).toFixed(2));
      inLow = Number((-18 + 18 * Math.min(1, p2 * 2)).toFixed(1));
      inMid = Number((-4 + 4 * Math.min(1, p2 * 2)).toFixed(1));
      inHigh = Number((-2 + 2 * Math.min(1, p2 * 2)).toFixed(1));
      inFilter = 0;
    }
  } else if (isDrop) {
    if (t < 0.28) {
      phase = 'blending';
      const p1 = t / 0.28;
      outLow = Number((startFromEq.low + (-24 - startFromEq.low) * p1).toFixed(1));
      outMid = Number((startFromEq.mid - 4.0 * p1).toFixed(1));
      outFilter = Number((startFromEq.filter + 0.52 * p1).toFixed(2));
      inLow = -14;
      inMid = -2.5;
      inHigh = -1.5;
      inFilter = 0.16;
    } else if (t <= 0.52) {
      phase = 'bass-swap';
      const s = (t - 0.28) / 0.24;
      const sm = s * s * (3 - 2 * s);
      outLow = -24;
      outMid = Number((startFromEq.mid - 4 - 8 * sm).toFixed(1));
      outHigh = Number((startFromEq.high - 6 * sm).toFixed(1));
      outFilter = Number((startFromEq.filter + 0.52 + 0.22 * sm).toFixed(2));
      inLow = Number((-14 + 14 * sm).toFixed(1));
      inMid = Number((-2.5 + 2.5 * sm).toFixed(1));
      inHigh = Number((-1.5 + 1.5 * sm).toFixed(1));
      inFilter = Number((0.16 * (1 - sm)).toFixed(2));
    } else {
      phase = 'gliding';
      outLow = -24;
      outMid = -14;
      outHigh = -10;
      outFilter = 0.78;
      inLow = 0;
      inMid = 0;
      inHigh = 0;
      inFilter = 0;
    }
  } else if (isFilter) {
    if (t < 0.42) {
      phase = 'blending';
      const p1 = t / 0.42;
      inLow = Number((-24 + 10 * p1).toFixed(1));
      inMid = Number((-4 + 2.5 * p1).toFixed(1));
      inHigh = Number((-3 + 2.5 * p1).toFixed(1));
      inFilter = Number((-0.45 * (1 - p1)).toFixed(2));
      outFilter = Number((startFromEq.filter + 0.28 * p1).toFixed(2));
    } else if (t <= 0.64) {
      phase = 'bass-swap';
      const s = (t - 0.42) / 0.22;
      const sm = s * s * (3 - 2 * s);
      inLow = Number((-14 + 14 * sm).toFixed(1));
      outLow = Number((startFromEq.low + (-24 - startFromEq.low) * sm).toFixed(1));
      inMid = Number((-1.5 + 1.5 * sm).toFixed(1));
      inHigh = Number((-0.5 + 0.5 * sm).toFixed(1));
      inFilter = 0;
      outFilter = Number((startFromEq.filter + 0.28 + 0.42 * sm).toFixed(2));
    } else {
      phase = 'gliding';
      const sExit = (t - 0.64) / 0.36;
      inLow = 0;
      inMid = 0;
      inHigh = 0;
      inFilter = 0;
      outLow = -24;
      outMid = Number((-12 * sExit).toFixed(1));
      outHigh = Number((-9 * sExit).toFixed(1));
      outFilter = Number(Math.min(0.88, 0.7 + 0.18 * sExit).toFixed(2));
    }
  } else {
    // Classic Club Bass Swap / EQ Mix / Harmonic Mix / Stem Mix / Loop Mix / Beat Mix
    if (t < 0.26) {
      phase = 'blending';
      const p1 = t / 0.26;
      inLow = -24;
      inMid = Number((-5.5 + 2.0 * p1).toFixed(1));
      inHigh = Number((-3.5 + 2.0 * p1).toFixed(1));
      inFilter = Number((0.18 * (1 - 0.4 * p1)).toFixed(2));
    } else if (t < 0.42) {
      phase = 'blending';
      const p2 = (t - 0.26) / 0.16;
      inLow = Number((-24 + 8 * p2).toFixed(1));
      inMid = Number((-3.5 + 2.0 * p2).toFixed(1));
      inHigh = Number((-1.5 + 1.2 * p2).toFixed(1));
      inFilter = Number((0.11 * (1 - p2)).toFixed(2));
      outHigh = Number((startFromEq.high - 2.0 * p2).toFixed(1));
      outMid = Number((startFromEq.mid - (vocalGuardStem.active ? 5.0 : 2.2) * p2).toFixed(1));
    } else if (t <= 0.62) {
      phase = 'bass-swap';
      const s = (t - 0.42) / 0.2;
      const sm = s * s * (3 - 2 * s);
      inLow = Number((-16 + 16 * sm).toFixed(1));
      outLow = Number((startFromEq.low + (-24 - startFromEq.low) * sm).toFixed(1));
      inMid = Number((-1.5 + 1.5 * sm).toFixed(1));
      inHigh = Number((-0.3 + 0.3 * sm).toFixed(1));
      inFilter = 0;
      const midDropStart = vocalGuardStem.active ? 5.0 : 2.2;
      outMid = Number((startFromEq.mid - midDropStart - 4.0 * sm).toFixed(1));
      outHigh = Number((startFromEq.high - 2.0 - 2.5 * sm).toFixed(1));
    } else {
      phase = 'gliding';
      const sExit = (t - 0.62) / 0.38;
      inLow = 0;
      inMid = 0;
      inHigh = 0;
      inFilter = 0;
      outLow = -24;
      const midBase = vocalGuardStem.active ? 9.0 : 6.2;
      outMid = Number((startFromEq.mid - midBase - 8.0 * sExit).toFixed(1));
      outHigh = Number((startFromEq.high - 4.5 - 6.0 * sExit).toFixed(1));
      outFilter = Number((startFromEq.filter + 0.56 * sExit).toFixed(2));
    }
  }

  // 5. Real DSP Echo Out Wet Send envelope
  let fromEchoWet = 0;
  if (plan.useEchoOut) {
    if (t >= 0.22 && t <= 0.72) {
      const ew = Math.sin(((t - 0.22) / 0.5) * Math.PI);
      fromEchoWet = Number((plan.echoWetPeak * ew).toFixed(3));
    } else if (t > 0.72) {
      fromEchoWet = Number((plan.echoWetPeak * 0.25 * (1 - (t - 0.72) / 0.28)).toFixed(3));
    }
  }

  // 6. Stem Vocal Guard switching during active overlap
  const stemActiveWindow = vocalGuardStem.active && t >= 0.14 && t <= 0.92;
  const outgoingStem: StemMode = stemActiveWindow ? vocalGuardStem.outgoingStem : 'full';
  const incomingStem: StemMode = stemActiveWindow ? vocalGuardStem.incomingStem : 'full';

  // 7. Loop Mix release at Swap point (t >= 0.45)
  const releaseIncomingLoop = plan.useLoopIn && t >= 0.45;

  return {
    fromEq: {
      high: outHigh,
      mid: outMid,
      low: outLow,
      filter: outFilter,
      volume: outVol,
    },
    toEq: {
      high: inHigh,
      mid: inMid,
      low: inLow,
      filter: inFilter,
      volume: inVol,
    },
    crossfader,
    fromEchoWet,
    phase,
    releaseIncomingLoop,
    outgoingStem,
    incomingStem,
    fromRateMult: Number((fromStartRate * fromRateMult).toFixed(4)),
    toRateMult: Number(toRateMult.toFixed(4)),
  };
}
