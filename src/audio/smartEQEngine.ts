import { AutoDjPhase, ChannelEqState } from '../types/showlive';
import { MixTechnique } from './types';

export interface SmartEqFrameInput {
  t: number; // normalized transition progress 0..1
  technique: MixTechnique;
  useEchoOut: boolean;
  beatPhaseLocked: boolean;
  beatSyncAllowed?: boolean;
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
  correlatedSumTrim: number; // 0.90..1.0 subtle peak guard during simultaneous mid/low overlap
}

/**
 * SmartEQEngine — Pure Continuous Club DJ Blend (No Automatic Filter Sweeps / Echo / Cuts):
 *
 * Beatmatched Mode (`beatSyncAllowed = true`, 8 / 16 / 32 bars):
 *   Quadrant 1 (t 0.00..0.25, Bars 1–4):  Deck A 100% full; Deck B subtle rhythm (-24dB bass).
 *   Quadrant 2 (t 0.25..0.50, Bars 5–8):  Deck A holds lead voice/melody; Deck B grows rhythm.
 *   Quadrant 3 (t 0.50..0.75, Bars 9–12): Smooth Bass Swap (-12 -> 0 dB vs 0 -> -24 dB).
 *   Quadrant 4 (t 0.75..1.00, Bars 13–16): Deck B protagonist 0 dB EQ; Deck A smooth exit.
 *
 * Phrase-Handover Mode (`beatSyncAllowed = false`, >11% BPM jump or free-melodic, 2–4 bars):
 *   Avoids overlapping opposing drum beats for 20s by introducing B's melodic/high bed cleanly
 *   under A, executing a tight Beat-1 bass & groove swap at t=0.38..0.64, and exiting A smoothly.
 */
export function computeSixPhaseEqFrame(input: SmartEqFrameInput): SmartEqFrameOutput {
  const {
    t: rawT,
    technique,
    beatSyncAllowed = true,
    startFromEq,
    startFromVol,
    startXf,
    targetSide,
  } = input;

  const t = Math.max(0, Math.min(1, rawT));
  const outBaseVol = Math.max(0.9, Math.min(1.1, startFromVol || 1.0));

  if (!beatSyncAllowed) {
    // Tight musical cross-genre phrase handover (no 20s un-synced drum clash, zero FX)
    let xfNorm: number;
    if (t <= 0.38) {
      const p = t / 0.38;
      xfNorm = 0.28 * Math.sin(p * Math.PI * 0.5);
    } else if (t <= 0.64) {
      const p = (t - 0.38) / 0.26;
      xfNorm = 0.28 + 0.42 * p;
    } else {
      const p = (t - 0.64) / 0.36;
      xfNorm = 0.7 + 0.3 * (p * p * (3 - 2 * p));
    }
    const crossfader = Number((startXf + (targetSide - startXf) * xfNorm).toFixed(3));
    const xfPos = (Math.max(-1, Math.min(1, crossfader)) + 1) * 0.5;
    const xfGainDeckA = Math.cos(xfPos * 0.5 * Math.PI);
    const xfGainDeckB = Math.cos((1 - xfPos) * 0.5 * Math.PI);
    const xfGainOut = targetSide > 0 ? xfGainDeckA : xfGainDeckB;
    const xfGainIn = targetSide > 0 ? xfGainDeckB : xfGainDeckA;

    let desiredEffOut: number;
    let desiredEffIn: number;
    let outLow = startFromEq.low;
    let outMid = startFromEq.mid;
    let outHigh = startFromEq.high;
    let inLow = -24;
    let inMid = -8.5;
    let inHigh = -3.0;
    let phase: AutoDjPhase = 'blending';
    let stageNumber: 1 | 2 | 3 | 4 | 5 | 6 = 2;

    if (t <= 0.38) {
      const p = t / 0.38;
      desiredEffOut = outBaseVol;
      desiredEffIn =
        t < 0.03
          ? 0.16 * (t / 0.03)
          : 0.16 + 0.3 * Math.sin(((t - 0.03) / 0.35) * Math.PI * 0.5);
      inLow = -24;
      inMid = Number((-8.5 + 3.5 * p).toFixed(1));
      inHigh = Number((-3.0 + 1.5 * p).toFixed(1));
    } else if (t <= 0.64) {
      const p = (t - 0.38) / 0.26;
      const smooth = p * p * (3 - 2 * p);
      stageNumber = 4;
      phase = 'bass-swap';
      desiredEffOut = outBaseVol * (1.0 - 0.38 * smooth);
      desiredEffIn = 0.46 + 0.54 * smooth;
      outLow = Number((startFromEq.low + (-24 - startFromEq.low) * smooth).toFixed(1));
      outMid = Number((startFromEq.mid - 4.5 * smooth).toFixed(1));
      outHigh = Number((startFromEq.high - 2.0 * smooth).toFixed(1));
      inLow = Number((-24 + 24 * smooth).toFixed(1));
      inMid = Number((-5.0 + 5.0 * smooth).toFixed(1));
      inHigh = Number((-1.5 + 1.5 * smooth).toFixed(1));
    } else {
      const p = (t - 0.64) / 0.36;
      const cosExit = 0.5 * (1 + Math.cos(Math.PI * p));
      stageNumber = t < 0.85 ? 5 : 6;
      phase = 'gliding';
      desiredEffOut = outBaseVol * 0.62 * cosExit;
      desiredEffIn = 1.0;
      outLow = -24;
      outMid = Number((startFromEq.mid - 4.5 - 9.5 * p).toFixed(1));
      outHigh = Number((startFromEq.high - 2.0 - 6.0 * p).toFixed(1));
      inLow = 0;
      inMid = 0;
      inHigh = 0;
    }

    const fromVol =
      t >= 0.995 || desiredEffOut <= 0.002
        ? 0
        : Number(Math.max(0, Math.min(1.2, desiredEffOut / Math.max(0.18, xfGainOut))).toFixed(3));
    const toVol =
      t <= 0.002
        ? 0
        : Number(Math.max(0, Math.min(1.2, desiredEffIn / Math.max(0.18, xfGainIn))).toFixed(3));
    const overlapEnergy = Math.min(fromVol * xfGainOut, toVol * xfGainIn);
    const correlatedSumTrim = Number(Math.max(0.92, 1 - Math.max(0, overlapEnergy - 0.25) * 0.12).toFixed(3));

    return {
      crossfader,
      fromEq: { high: outHigh, mid: outMid, low: outLow, filter: startFromEq.filter, volume: fromVol },
      toEq: { high: inHigh, mid: inMid, low: inLow, filter: 0, volume: toVol },
      phase,
      stageNumber,
      correlatedSumTrim,
    };
  }

  // Crossfader curve engineered so Deck A stays full-power during Bars 1–4 (-1 -> -0.40),
  // shares center through Bars 5–12 (-0.40 -> +0.36), and hands cleanly to Deck B (+0.36 -> +1.0).
  let xfNorm: number;
  if (t <= 0.25) {
    const p = t / 0.25;
    xfNorm = 0.32 * Math.sin(p * Math.PI * 0.5);
  } else if (t <= 0.5) {
    const p = (t - 0.25) / 0.25;
    xfNorm = 0.32 + 0.14 * p;
  } else if (t <= 0.75) {
    const p = (t - 0.5) / 0.25;
    xfNorm = 0.46 + 0.22 * p;
  } else {
    const p = (t - 0.75) / 0.25;
    const s = p * p * (3 - 2 * p);
    xfNorm = 0.68 + 0.32 * s;
  }
  const crossfader = Number((startXf + (targetSide - startXf) * xfNorm).toFixed(3));

  // Compute exact equal-power crossfader gains mirroring AudioEngine.updateCrossfader
  const xfPos = (Math.max(-1, Math.min(1, crossfader)) + 1) * 0.5;
  const xfGainDeckA = Math.cos(xfPos * 0.5 * Math.PI);
  const xfGainDeckB = Math.cos((1 - xfPos) * 0.5 * Math.PI);
  const xfGainOut = targetSide > 0 ? xfGainDeckA : xfGainDeckB;
  const xfGainIn = targetSide > 0 ? xfGainDeckB : xfGainDeckA;

  // Desired perceived effective output gain per deck (effGain = channelVol * xfGain)
  let desiredEffOut: number;
  let desiredEffIn: number;
  if (t <= 0.25) {
    // Bars 1–4: Deck A remains at 100% power; Deck B percussion opens immediately & smoothly 0 -> 0.18 -> 0.58
    desiredEffOut = outBaseVol;
    desiredEffIn =
      t < 0.02
        ? 0.18 * (t / 0.02)
        : 0.18 + 0.4 * Math.sin(((t - 0.02) / 0.23) * Math.PI * 0.5);
  } else if (t <= 0.5) {
    // Bars 5–8: Deck A holds 100% -> 90%; Deck B rises 0.58 -> 0.82
    const p = (t - 0.25) / 0.25;
    desiredEffOut = outBaseVol * (1.0 - 0.1 * p);
    desiredEffIn = 0.58 + 0.24 * (0.5 * (1 - Math.cos(Math.PI * p)));
  } else if (t <= 0.75) {
    // Bars 9–12 (Bass Swap): Deck B reaches 1.00; Deck A eases 0.90 -> 0.58
    const p = (t - 0.5) / 0.25;
    desiredEffOut = outBaseVol * (0.9 - 0.32 * p);
    desiredEffIn = 0.82 + 0.18 * (0.5 * (1 - Math.cos(Math.PI * p)));
  } else {
    // Bars 13–16: Deck B full 1.00; Deck A smooth exit 0.58 -> 0.00
    const p = (t - 0.75) / 0.25;
    const cosExit = 0.5 * (1 + Math.cos(Math.PI * p));
    desiredEffOut = outBaseVol * 0.58 * cosExit;
    desiredEffIn = 1.0;
  }

  // Compensate channel fader against equal-power crossfader so Deck A never suffers double attenuation
  const fromVol =
    t >= 0.995 || desiredEffOut <= 0.002
      ? 0
      : Number(Math.max(0, Math.min(1.2, desiredEffOut / Math.max(0.18, xfGainOut))).toFixed(3));
  const toVol =
    t <= 0.002
      ? 0
      : Number(Math.max(0, Math.min(1.2, desiredEffIn / Math.max(0.18, xfGainIn))).toFixed(3));

  const actualEffOut = fromVol * xfGainOut;
  const actualEffIn = toVol * xfGainIn;

  // Gentle correlated sum protection only when both tracks have substantial simultaneous fullness
  const overlapEnergy = Math.min(actualEffOut, actualEffIn);
  const correlatedSumTrim = Number(Math.max(0.9, 1 - Math.max(0, overlapEnergy - 0.25) * 0.14).toFixed(3));

  const isVocalBlend = technique === 'vocal-mix' || technique === 'short-blend';
  const midStartCut = isVocalBlend ? -5.5 : -4.5;

  let outHigh = startFromEq.high;
  let outMid = startFromEq.mid;
  let outLow = startFromEq.low;
  const outFilter = startFromEq.filter; // NEVER apply automatic filter sweeps
  let inHigh = -2.0;
  let inMid = midStartCut;
  let inLow = -24;
  const inFilter = 0; // Allpass bypass: zero automatic filter sweep
  let phase: AutoDjPhase = 'blending';
  let stageNumber: 1 | 2 | 3 | 4 | 5 | 6 = 2;

  if (t < 0.25) {
    // Bars 1–4: Discreet percussion entry under full Deck A
    stageNumber = 2;
    phase = 'blending';
    const p = t / 0.25;
    inLow = -24;
    inMid = Number((midStartCut + 1.0 * p).toFixed(1));
    inHigh = Number((-2.5 + 1.0 * p).toFixed(1));
    outLow = startFromEq.low;
    outMid = startFromEq.mid;
    outHigh = startFromEq.high;
  } else if (t < 0.5) {
    // Bars 5–8: Growing rhythmic presence on Deck B while Deck A keeps voice/melody intact
    stageNumber = 3;
    phase = 'blending';
    const p = (t - 0.25) / 0.25;
    inLow = Number((-24 + 12 * p).toFixed(1));
    inMid = Number((midStartCut + 1.0 + (Math.abs(midStartCut) - 2.5) * p).toFixed(1));
    inHigh = Number((-1.5 + 1.5 * p).toFixed(1));
    outLow = startFromEq.low;
    outMid = Number((startFromEq.mid - 0.8 * p).toFixed(1));
    outHigh = Number((startFromEq.high - 0.5 * p).toFixed(1));
  } else if (t <= 0.75) {
    // Bars 9–12: Progressive Bass Swap aligned to musical phrase
    stageNumber = 4;
    phase = 'bass-swap';
    const s = (t - 0.5) / 0.25;
    const smoothS = s * s * (3 - 2 * s);
    inLow = Number((-12 + 12 * smoothS).toFixed(1));
    outLow = Number((startFromEq.low + (-24 - startFromEq.low) * smoothS).toFixed(1));
    inMid = Number((-1.5 + 1.5 * smoothS).toFixed(1));
    inHigh = 0;
    outMid = Number((startFromEq.mid - 0.8 - 2.2 * smoothS).toFixed(1));
    outHigh = Number((startFromEq.high - 0.5 - 1.5 * smoothS).toFixed(1));
  } else {
    // Bars 13–16: Deck B full protagonist & smooth progressive exit of Deck A
    stageNumber = t < 0.88 ? 5 : 6;
    phase = 'gliding';
    const p = (t - 0.75) / 0.25;
    const smoothP = p * p * (3 - 2 * p);
    inLow = 0;
    inMid = 0;
    inHigh = 0;
    outLow = -24;
    outMid = Number((startFromEq.mid - 3.0 - 11.0 * smoothP).toFixed(1));
    outHigh = Number((startFromEq.high - 2.0 - 6.5 * smoothP).toFixed(1));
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
