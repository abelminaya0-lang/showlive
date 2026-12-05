import { computeTempoSync, TempoSyncResult } from '../utils/bpmUtils';
import { GrooveProfile, TempoGapTier } from './types';

export interface TrackTempoLike {
  bpm?: number | null;
  bpmConfidence?: number;
  gridConfidence?: number;
  grooveProfile?: GrooveProfile;
  isVariableTempo?: boolean;
  segmentBpms?: Array<{ timeSec: number; bpm: number; clarity: number }>;
}

export interface TempoTierEvaluation {
  sync: TempoSyncResult;
  tier: TempoGapTier;
  pctDiffAbs: number;
  beatSyncAllowed: boolean;
  tempoTransitionAllowed: boolean;
  stretchQuality: number; // 0..1
  recommendedMaxBars: number;
  reason: string;
}

export interface PhaseSyncInput {
  fromTimeSec: number;
  toTimeSec: number;
  fromBarOffSec: number;
  toBarOffSec: number;
  fromBpm: number;
  toBpm: number;
  gridMult: number; // 1, 0.5 (double), 2 (half)
  dtSec: number;
  prevIntegral: number;
  prevTrim: number;
  isPreSync: boolean;
  syncBarPhase?: boolean; // align 4-beat downbeat bar phase instead of 1-beat tick only
  elapsedMs: number;
}

export interface PhaseSyncOutput {
  phaseErrBeats: number;
  phaseErrMs: number;
  nextIntegral: number;
  nextTrim: number;
}

export function getInterpolatedBpmAt(
  track: TrackTempoLike | null | undefined,
  timeSec: number,
  fallbackBpm = 100
): number {
  const base = track?.bpm && track.bpm > 40 ? track.bpm : fallbackBpm;
  const segs = track?.segmentBpms;
  if (!track?.isVariableTempo || !segs || segs.length === 0) return base;
  const reliable = segs.filter((s) => s.clarity >= 0.11);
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

/**
 * Evaluates tempo compatibility strictly following DJ engineering tiers:
 * - 0% – 3%:   Full natural long blend & beat sync
 * - 3% – 6%:   Gradual tempo ramp & controlled blend
 * - 6% – 10%:  Evaluates rhythmic & audio quality before allowing short blend
 * - > 10%:     Forbids forced stretch; checks valid 2:1 / 1:2 half-double equivalence
 *              (e.g. 70/140, 90/180) else directs to Echo Out / Delay / Drop Cut.
 */
export function evaluateTempoCompatibility(options: {
  outgoingBpm: number;
  incomingBpm: number;
  outgoingConfidence?: number;
  incomingConfidence?: number;
  outgoingGridConf?: number;
  incomingGridConf?: number;
  outgoingGroove?: GrooveProfile;
  incomingGroove?: GrooveProfile;
  grooveCompatibility?: number;
}): TempoTierEvaluation {
  const {
    outgoingBpm,
    incomingBpm,
    outgoingConfidence = 0.78,
    incomingConfidence = 0.78,
    outgoingGridConf = 0.75,
    incomingGridConf = 0.75,
    outgoingGroove = 'four-on-floor',
    incomingGroove = 'four-on-floor',
    grooveCompatibility = 0.8,
  } = options;

  const sync = computeTempoSync(outgoingBpm, incomingBpm);
  const rawDirect = outgoingBpm / Math.max(40, incomingBpm);
  const rawHalf = outgoingBpm / Math.max(40, incomingBpm * 0.5);
  const rawDouble = outgoingBpm / Math.max(40, incomingBpm * 2);
  const closestRawGap = Math.min(
    Math.abs(1 - rawDirect),
    Math.abs(1 - rawHalf),
    Math.abs(1 - rawDouble)
  );
  const stretchDelta = sync.compatible ? Math.abs(1 - sync.ratio) : closestRawGap;
  const pctDiffAbs = Number((stretchDelta * 100).toFixed(2));
  const minConf = Math.min(
    outgoingConfidence,
    incomingConfidence,
    outgoingGridConf + 0.12,
    incomingGridConf + 0.12
  );
  const eitherFreeMelodic =
    outgoingGroove === 'free-melodic' || incomingGroove === 'free-melodic';

  const isHalfOrDouble = sync.mode === 'double' || sync.mode === 'half';

  // Unreliable beatgrid or melodic drumless audio: never force continuous beatmatching
  if (eitherFreeMelodic || minConf < 0.34) {
    return {
      sync: {
        ...sync,
        compatible: false,
        ratio: 1,
        targetBpm: Math.round(incomingBpm),
        label: `${Math.round(outgoingBpm)} → ${Math.round(incomingBpm)} BPM (Frase)`,
      },
      tier: '>10%',
      pctDiffAbs,
      beatSyncAllowed: false,
      tempoTransitionAllowed: false,
      stretchQuality: 0.95,
      recommendedMaxBars: 4,
      reason: 'Pulso melódico libre o baja confianza rítmica: transición atmosférica sin forzar BPM',
    };
  }

  // Valid half/double-time relation (e.g. 70<->140, 90<->180 within ±6.5%)
  if (isHalfOrDouble) {
    const hdValid =
      sync.compatible &&
      stretchDelta <= 0.065 &&
      minConf >= 0.4 &&
      grooveCompatibility >= 0.55;
    if (hdValid) {
      return {
        sync,
        tier: 'half-double-2:1',
        pctDiffAbs,
        beatSyncAllowed: true,
        tempoTransitionAllowed: false,
        stretchQuality: Number(Math.max(0.6, 1 - stretchDelta * 3.0).toFixed(3)),
        recommendedMaxBars: stretchDelta <= 0.03 ? 8 : 6,
        reason: `Equivalencia rítmica ${sync.mode === 'double' ? '2:1' : '1:2'} (${Math.round(incomingBpm)}↔${Math.round(outgoingBpm)} BPM)`,
      };
    }
    return {
      sync: {
        ...sync,
        compatible: false,
        ratio: 1,
        targetBpm: Math.round(incomingBpm),
        label: `${Math.round(outgoingBpm)} → ${Math.round(incomingBpm)} BPM (Frase)`,
      },
      tier: '>10%',
      pctDiffAbs,
      beatSyncAllowed: false,
      tempoTransitionAllowed: false,
      stretchQuality: 0.96,
      recommendedMaxBars: 4,
      reason: 'Diferencia excesiva sobre relación doble/mitad: transición limpia por frase',
    };
  }

  // Outside natural compatible BPM ratio range -> always classify as >10% (never fall into 0-3% from ratio=1 clamp!)
  if (!sync.compatible) {
    const canTempoBridge =
      closestRawGap <= 0.16 && minConf >= 0.48 && grooveCompatibility >= 0.64;
    return {
      sync: {
        ...sync,
        compatible: false,
        ratio: 1,
        targetBpm: Math.round(incomingBpm),
        label: `${Math.round(outgoingBpm)} → ${Math.round(incomingBpm)} BPM (Frase)`,
      },
      tier: '>10%',
      pctDiffAbs,
      beatSyncAllowed: false,
      tempoTransitionAllowed: canTempoBridge,
      stretchQuality: 0.98,
      recommendedMaxBars: 4,
      reason: canTempoBridge
        ? `Salto de tempo (>10%): transición limpia por frase musical`
        : `Diferencia >10% (${Math.round(outgoingBpm)}→${Math.round(incomingBpm)} BPM): transición limpia de frase sin choques rítmicos`,
    };
  }

  if (stretchDelta <= 0.03) {
    return {
      sync,
      tier: '0-3%',
      pctDiffAbs,
      beatSyncAllowed: true,
      tempoTransitionAllowed: false,
      stretchQuality: Number(Math.max(0.88, 1 - stretchDelta * 2.5).toFixed(3)),
      recommendedMaxBars: 16,
      reason: `Diferencia 0–3% (${pctDiffAbs}%): mezcla larga natural y sincronizada`,
    };
  }

  if (stretchDelta <= 0.06) {
    return {
      sync,
      tier: '3-6%',
      pctDiffAbs,
      beatSyncAllowed: true,
      tempoTransitionAllowed: false,
      stretchQuality: Number(Math.max(0.72, 1 - stretchDelta * 3.2).toFixed(3)),
      recommendedMaxBars: 8,
      reason: `Diferencia 3–6% (${pctDiffAbs}%): ajuste gradual de tempo y mezcla controlada`,
    };
  }

  if (stretchDelta <= 0.1) {
    // 6% – 10%: Evaluate rhythmic quality strictly before allowing a short blend
    const rhythmPasses = minConf >= 0.45 && grooveCompatibility >= 0.62;
    return {
      sync: rhythmPasses
        ? sync
        : {
            ...sync,
            compatible: false,
            ratio: 1,
            targetBpm: Math.round(incomingBpm),
            label: `${Math.round(outgoingBpm)} → ${Math.round(incomingBpm)} BPM (Frase)`,
          },
      tier: '6-10%',
      pctDiffAbs,
      beatSyncAllowed: rhythmPasses,
      tempoTransitionAllowed: !rhythmPasses && minConf >= 0.42 && grooveCompatibility >= 0.52,
      stretchQuality: rhythmPasses
        ? Number(Math.max(0.54, 1 - stretchDelta * 3.8).toFixed(3))
        : 0.95,
      recommendedMaxBars: rhythmPasses ? 4 : 3,
      reason: rhythmPasses
        ? `Diferencia 6–10% (${pctDiffAbs}%): compatibilidad rítmica aprobada para mezcla corta`
        : `Diferencia 6–10% (${pctDiffAbs}%): mezcla limpia por frase para preservar voz y pegada`,
    };
  }

  // > 10%
  const canTempoBridge =
    closestRawGap <= 0.16 && minConf >= 0.48 && grooveCompatibility >= 0.64;

  return {
    sync: {
      ...sync,
      compatible: false,
      ratio: 1,
      targetBpm: Math.round(incomingBpm),
      label: `${Math.round(outgoingBpm)} → ${Math.round(incomingBpm)} BPM (Frase)`,
    },
    tier: '>10%',
    pctDiffAbs,
    beatSyncAllowed: false,
    tempoTransitionAllowed: canTempoBridge,
    stretchQuality: 0.98, // 1.0x native speed preserves vocal & bass fidelity cleanly!
    recommendedMaxBars: canTempoBridge ? 4 : 2,
    reason: canTempoBridge
      ? `Salto de tempo (>10%): puente gradual controlado`
      : `Diferencia >10% (${Math.round(outgoingBpm)}→${Math.round(incomingBpm)} BPM): transición limpia por frase a tempo natural`,
  };
}

/**
 * Sample/clock-accurate live PI Phase-Locked Loop (PLL) beat sync tracker.
 */
export function stepPhaseSync(input: PhaseSyncInput): PhaseSyncOutput {
  const beatA = 60 / Math.max(55, input.fromBpm);
  const beatB = (60 / Math.max(55, input.toBpm)) * input.gridMult;

  let errBeats: number;
  if (input.syncBarPhase) {
    const barA = beatA * 4;
    const barB = beatB * 4;
    const pBarFrom = ((((input.fromTimeSec - input.fromBarOffSec) / barA) % 1) + 1) % 1;
    const pBarTo = ((((input.toTimeSec - input.toBarOffSec) / barB) % 1) + 1) % 1;
    let barErr = pBarFrom - pBarTo;
    if (barErr > 0.5) barErr -= 1;
    if (barErr < -0.5) barErr += 1;
    errBeats = barErr * 4;
  } else {
    const pFrom = ((((input.fromTimeSec - input.fromBarOffSec) / beatA) % 1) + 1) % 1;
    const pTo = ((((input.toTimeSec - input.toBarOffSec) / beatB) % 1) + 1) % 1;
    errBeats = pFrom - pTo;
    if (errBeats > 0.5) errBeats -= 1;
    if (errBeats < -0.5) errBeats += 1;
  }

  const phaseErrMs = Math.abs(errBeats) * beatA * 1000;

  let nextIntegral = input.prevIntegral;
  let nextTrim = input.prevTrim;

  if (input.isPreSync) {
    if (input.elapsedMs < 180) {
      nextTrim = Math.max(0.84, Math.min(1.18, 1 + errBeats * 0.72));
    } else {
      nextIntegral = Math.max(-0.28, Math.min(0.28, nextIntegral + errBeats * input.dtSec));
      const desired = Math.max(0.88, Math.min(1.12, 1 + errBeats * 0.66 + nextIntegral * 0.24));
      nextTrim = nextTrim * 0.55 + desired * 0.45;
    }
  } else {
    nextIntegral = Math.max(-0.26, Math.min(0.26, nextIntegral + errBeats * input.dtSec));
    const desired = Math.max(0.962, Math.min(1.038, 1 + errBeats * 0.48 + nextIntegral * 0.22));
    nextTrim = nextTrim * 0.72 + desired * 0.28;
  }

  return {
    phaseErrBeats: errBeats,
    phaseErrMs: Number(phaseErrMs.toFixed(2)),
    nextIntegral,
    nextTrim,
  };
}

/**
 * Coupled Master Tempo Bridge: smoothly shifts both decks together from outgoing BPM
 * toward incoming natural BPM across the mix without jarring vocal pitch/speed steps.
 */
export function computeCoupledTempoRates(options: {
  t: number;
  startEffBpm: number;
  targetEndEffBpm: number;
  fromStartRate: number;
  isTempoTransition: boolean;
}): { fromRate: number; toRate: number; masterBpm: number } {
  const { t, startEffBpm, targetEndEffBpm, fromStartRate, isTempoTransition } = options;
  const rampStart = isTempoTransition ? 0.16 : 0.28;
  const rampSpan = isTempoTransition ? 0.68 : 0.56;
  let tempoRamp = 0;
  if (t >= rampStart + rampSpan) {
    tempoRamp = 1;
  } else if (t > rampStart) {
    const tr = (t - rampStart) / rampSpan;
    tempoRamp = tr * tr * (3 - 2 * tr);
  }
  const masterBpm = startEffBpm + (targetEndEffBpm - startEffBpm) * tempoRamp;
  const fromRate = (masterBpm / Math.max(40, startEffBpm)) * fromStartRate;
  const toRate = masterBpm / Math.max(40, targetEndEffBpm);
  return {
    fromRate: Math.max(0.78, Math.min(1.26, fromRate)),
    toRate: Math.max(0.78, Math.min(1.26, toRate)),
    masterBpm,
  };
}

export const BeatSyncEngine = {
  getInterpolatedBpmAt,
  evaluateTempoCompatibility,
  stepPhaseSync,
  computeCoupledTempoRates,
};
