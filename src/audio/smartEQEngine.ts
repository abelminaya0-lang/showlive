import { AutoDjPhase, ChannelEqState } from '../types/showlive';
import { MixTechnique } from './types';

export interface SmartEqFrameInput {
  t: number; // normalized transition progress 0..1
  technique: MixTechnique;
  useEchoOut: boolean;
  beatPhaseLocked: boolean;
  startFromEq: ChannelEqState;
  startFromVol: number;
  startXf: number;
  targetSide: number; // -1 or +1
}

export interface SmartEqFrameOutput {
  crossfader: number;
  fromEq: ChannelEqState;
  toEq: ChannelEqState;
  phase: AutoDjPhase;
  stageNumber: 1 | 2 | 3 | 4 | 5 | 6;
  correlatedSumTrim: number; // 0.82..1.0 gain trim during peak overlap to prevent +3 dB surge
}

/**
 * SmartEQEngine:
 * Implements the 6-Phase Progressive DJ Mixing Choreography:
 *   Phase 1 (Off-air Prep):       Cueing silenced & carved
 *   Phase 2 (t 0.00..0.22):       Discreet percussion entry (bass cut -24dB, HPF +0.20)
 *   Phase 3 (t 0.22..0.44):       Body integration preserving outgoing lead vocal
 *   Phase 4 (t 0.44..0.64):       Beat-1 Bass Swap (-18->0dB IN, 0->-24dB OUT)
 *   Phase 5 (t 0.64..0.82):       Vocal & melodic protagonist handover to incoming deck
 *   Phase 6 (t 0.82..1.00):       Progressive smooth exit + correlated sum compensation restore
 */
export function computeSixPhaseEqFrame(input: SmartEqFrameInput): SmartEqFrameOutput {
  const {
    t: rawT,
    technique,
    useEchoOut,
    beatPhaseLocked,
    startFromEq,
    startFromVol,
    startXf,
    targetSide,
  } = input;

  const t = Math.max(0, Math.min(1, rawT));
  const echoMode = useEchoOut || technique === 'echo-out' || technique === 'delay-transition';
  const isHighImpact =
    echoMode ||
    technique === 'drop-mix' ||
    technique === 'clean-cut' ||
    technique === 'filter-sweep' ||
    technique === 'breakdown-transition';

  // Crossfader progression (S-curve smoothstep)
  const xfStartT = echoMode ? 0.1 : isHighImpact ? 0.16 : 0.14;
  const xfSpan = echoMode ? 0.48 : isHighImpact ? 0.54 : 0.74;
  const xfProg = t <= xfStartT ? 0 : Math.min(1, (t - xfStartT) / xfSpan);
  const smoothXf = xfProg * xfProg * (3 - 2 * xfProg);
  const crossfader = Number((startXf + (targetSide - startXf) * smoothXf).toFixed(3));

  // Equal-power channel volume curves
  const iv = echoMode
    ? Math.max(0, Math.min(1, (t - 0.06) / 0.22))
    : isHighImpact
    ? Math.max(0, Math.min(1, (t - 0.12) / 0.24))
    : Math.min(1, t / 0.42);
  const toVol = Number((0.5 * (1 - Math.cos(Math.PI * iv))).toFixed(3));

  const fadeStartT = echoMode ? 0.08 : isHighImpact ? 0.15 : beatPhaseLocked ? 0.24 : 0.28;
  const fadeEndT = echoMode ? 0.48 : isHighImpact ? 0.72 : 0.9;
  let fromVol = startFromVol;
  if (t >= fadeEndT) {
    fromVol = 0;
  } else if (t > fadeStartT) {
    const ov = (t - fadeStartT) / (fadeEndT - fadeStartT);
    fromVol = Number((startFromVol * 0.5 * (1 + Math.cos(Math.PI * ov))).toFixed(3));
  }

  // Correlated Sum Dip Compensation: when both decks play simultaneously near 50/50 energy,
  // gently apply up to -1.5 dB trim so master peak stays rock steady instead of surging +3 dB.
  const simultaneousPower = Math.min(1, Math.min(fromVol, toVol) * 1.15);
  const correlatedSumTrim = Number((1 - simultaneousPower * 0.16).toFixed(3));

  const isEqCarve =
    technique === 'vocal-mix' || technique === 'short-blend' || technique === 'filter-sweep';
  const midCarveDepth = isEqCarve ? -6.5 : -4.5;

  let outHigh = startFromEq.high;
  let outMid = startFromEq.mid;
  let outLow = startFromEq.low;
  let outFilter = startFromEq.filter;
  let inHigh = -3.0;
  let inMid = midCarveDepth;
  let inLow = -24;
  let inFilter = 0.2;
  let phase: AutoDjPhase = 'blending';
  let stageNumber: 1 | 2 | 3 | 4 | 5 | 6 = 2;

  if (isHighImpact) {
    if (t < 0.24) {
      stageNumber = 2;
      phase = 'blending';
      const p = t / 0.24;
      outLow = Number((startFromEq.low + (-24 - startFromEq.low) * p).toFixed(1));
      outMid = Number((startFromEq.mid - (echoMode ? 6.0 : 4.0) * p).toFixed(1));
      outFilter = Number(
        (startFromEq.filter + (technique === 'filter-sweep' ? 0.72 : 0.5) * p).toFixed(2)
      );
      inLow = technique === 'drop-mix' || technique === 'clean-cut' ? -8 : -16;
      inMid = -2.5;
      inHigh = -1.5;
      inFilter =
        technique === 'filter-sweep'
          ? Number((-0.34 * (1 - p)).toFixed(2))
          : Number((0.16 * (1 - p)).toFixed(2));
    } else if (t <= 0.54) {
      stageNumber = 4;
      phase = 'bass-swap';
      const s = (t - 0.24) / 0.3;
      const smoothS = s * s * (3 - 2 * s);
      outLow = -24;
      outMid = Number((startFromEq.mid - 6.0 - 8.5 * smoothS).toFixed(1));
      outHigh = Number((startFromEq.high - 6.0 * smoothS).toFixed(1));
      outFilter = Number((startFromEq.filter + 0.52 + 0.28 * smoothS).toFixed(2));
      inLow = Number((-14 + 14 * smoothS).toFixed(1));
      inMid = Number((-2.5 + 2.5 * smoothS).toFixed(1));
      inHigh = Number((-1.5 + 1.5 * smoothS).toFixed(1));
      inFilter = 0;
    } else {
      stageNumber = t < 0.8 ? 5 : 6;
      phase = 'gliding';
      outLow = -24;
      outMid = -16;
      outHigh = -12;
      outFilter = 0.82;
      inLow = 0;
      inMid = 0;
      inHigh = 0;
      inFilter = 0;
    }
  } else {
    // Progressive 6-Phase Continuous Club Mix
    if (t < 0.22) {
      // Phase 2: Discreet Percussion Entry
      stageNumber = 2;
      phase = 'blending';
      inLow = -24;
      inMid = midCarveDepth;
      inHigh = -3.0;
      inFilter = 0.2;
    } else if (t < 0.42) {
      // Phase 3: Integration (Outgoing leads, Incoming opens mids/tops smoothly)
      stageNumber = 3;
      phase = 'blending';
      const p3 = (t - 0.22) / 0.2;
      inLow = Number((-24 + 8 * p3).toFixed(1));
      inMid = Number((midCarveDepth + Math.abs(midCarveDepth) * 0.55 * p3).toFixed(1));
      inHigh = Number((-3.0 + 2.5 * p3).toFixed(1));
      inFilter = Number((0.2 - 0.14 * p3).toFixed(2));
      outHigh = Number((startFromEq.high - 2.0 * p3).toFixed(1));
      outMid = Number((startFromEq.mid - (isEqCarve ? 3.2 : 2.0) * p3).toFixed(1));
    } else if (t <= 0.62) {
      // Phase 4: Bass Swap on Beat-1
      stageNumber = 4;
      phase = 'bass-swap';
      const s = (t - 0.42) / 0.2;
      const smoothS = s * s * (3 - 2 * s);
      inLow = Number((-16 + 16 * smoothS).toFixed(1));
      outLow = Number((startFromEq.low + (-24 - startFromEq.low) * smoothS).toFixed(1));
      inMid = Number((-2.0 + 2.0 * smoothS).toFixed(1));
      inHigh = Number((-0.5 + 0.5 * smoothS).toFixed(1));
      inFilter = Number((0.06 * (1 - smoothS)).toFixed(2));
      outMid = Number((startFromEq.mid - 2.5 - 4.0 * smoothS).toFixed(1));
      outHigh = Number((startFromEq.high - 2.0 - 2.0 * smoothS).toFixed(1));
    } else if (t < 0.82) {
      // Phase 5: Protagonist Handover
      stageNumber = 5;
      phase = 'gliding';
      const p5 = (t - 0.62) / 0.2;
      inLow = 0;
      inMid = 0;
      inHigh = 0;
      inFilter = 0;
      outLow = -24;
      outMid = Number((startFromEq.mid - 6.5 - 6.5 * p5).toFixed(1));
      outHigh = Number((startFromEq.high - 4.0 - 4.5 * p5).toFixed(1));
      outFilter = Number((startFromEq.filter + 0.48 * p5).toFixed(2));
    } else {
      // Phase 6: Smooth Progressive Exit
      stageNumber = 6;
      phase = 'gliding';
      const p6 = (t - 0.82) / 0.18;
      inLow = 0;
      inMid = 0;
      inHigh = 0;
      inFilter = 0;
      outLow = -24;
      outMid = Number((startFromEq.mid - 13.0 - 5.0 * p6).toFixed(1));
      outHigh = Number((startFromEq.high - 8.5 - 4.5 * p6).toFixed(1));
      outFilter = Number(Math.min(0.85, startFromEq.filter + 0.48 + 0.25 * p6).toFixed(2));
    }
  }

  return {
    crossfader,
    fromEq: {
      high: outHigh,
      mid: outMid,
      low: outLow,
      filter: outFilter,
      volume: fromVol,
    },
    toEq: {
      high: inHigh,
      mid: inMid,
      low: inLow,
      filter: inFilter,
      volume: toVol,
    },
    phase,
    stageNumber,
    correlatedSumTrim,
  };
}

export const SmartEQEngine = {
  computeFrame: computeSixPhaseEqFrame,
};
