import { AudioBufferLike, clamp } from './dspTypes';

export interface VocalAnalysisResult {
  blockSec: number;
  vocalTimeline: number[]; // 0..1 per 0.5s block
  vocalRatio: number; // average vocal activity 0..1 across body
}

/**
 * Estimates per-0.5s vocal prominence using center-channel vs side prominence
 * and 380 Hz - 3.3 kHz vocal formant bandpass energy relative to sub-bass & highs.
 */
export function analyzeVocalActivityFromPcm(buffer: AudioBufferLike): VocalAnalysisResult {
  const sr = buffer.sampleRate;
  const blockSec = 0.5;
  const blockSamples = Math.max(256, Math.round(sr * blockSec));
  const numBlocks = Math.max(1, Math.floor(buffer.length / blockSamples));
  const vocalTimeline = new Array<number>(numBlocks).fill(0);

  if (buffer.length < 512) {
    return { blockSec, vocalTimeline, vocalRatio: 0 };
  }

  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;

  // Subsampled processing (~4410 Hz effective rate for fast filter sweeps)
  const stride = Math.max(1, Math.floor(sr / 4410));
  const effSr = sr / stride;

  // First-order vocal formant envelope: HPF ~340 Hz minus LPF ~3200 Hz
  const aLowCut = clamp((2 * Math.PI * 340) / effSr, 0.02, 0.92);
  const aHiCut = clamp((2 * Math.PI * 2900) / effSr, 0.05, 0.96);
  const aBass = clamp((2 * Math.PI * 165) / effSr, 0.01, 0.85);

  let lp340 = 0;
  let lp2900 = 0;
  let lp165 = 0;

  let activeBlocks = 0;
  let vocalSum = 0;

  for (let b = 0; b < numBlocks; b++) {
    const base = b * blockSamples;
    let formSq = 0;
    let bassSq = 0;
    let fullSq = 0;
    let midAbs = 0;
    let sideAbs = 0;
    let cnt = 0;

    for (let i = 0; i < blockSamples && base + i < buffer.length; i += stride) {
      const l = ch0[base + i];
      const r = ch1[base + i];
      const mid = 0.5 * (l + r);
      const side = 0.5 * (l - r);

      lp340 += aLowCut * (mid - lp340);
      lp2900 += aHiCut * (mid - lp2900);
      lp165 += aBass * (mid - lp165);

      const vocalBand = lp2900 - lp340;
      formSq += vocalBand * vocalBand;
      bassSq += lp165 * lp165;
      fullSq += mid * mid;
      midAbs += Math.abs(mid);
      sideAbs += Math.abs(side);
      cnt++;
    }

    if (cnt === 0) continue;
    const fullRms = Math.sqrt(fullSq / cnt);
    if (fullRms < 0.008) {
      vocalTimeline[b] = 0;
      continue;
    }

    const formRms = Math.sqrt(formSq / cnt);
    const bassRms = Math.sqrt(bassSq / cnt);
    const formRatio = clamp(formRms / (fullRms + 1e-6), 0, 1.5);
    const centerDominance = midAbs / (midAbs + sideAbs + 1e-6);
    const nonSubFactor = clamp(1 - (bassRms / (fullRms + 1e-6)) * 0.55, 0.15, 1);

    // Combine formant dominance + center weighting + non-sub ratio
    const score = clamp((formRatio * 1.15 - 0.14) * centerDominance * nonSubFactor * 1.45, 0, 1);
    vocalTimeline[b] = Number(score.toFixed(3));
    if (fullRms > 0.015) {
      vocalSum += vocalTimeline[b];
      activeBlocks++;
    }
  }

  const vocalRatio = Number(
    (activeBlocks > 0 ? vocalSum / activeBlocks : 0).toFixed(3)
  );
  return { blockSec, vocalTimeline, vocalRatio };
}

export function getWindowVocalActivity(
  vocalTimeline: number[] | undefined,
  startSec: number,
  endSec: number,
  blockSec = 0.5
): number {
  if (!vocalTimeline || vocalTimeline.length === 0) return 0.35;
  const b0 = clamp(Math.floor(startSec / blockSec), 0, vocalTimeline.length - 1);
  const b1 = clamp(Math.ceil(endSec / blockSec), b0, vocalTimeline.length - 1);
  let sum = 0;
  let cnt = 0;
  for (let b = b0; b <= b1; b++) {
    sum += vocalTimeline[b];
    cnt++;
  }
  return Number((cnt > 0 ? sum / cnt : 0.35).toFixed(3));
}

export function findBestInstrumentalWindow(
  vocalTimeline: number[] | undefined,
  minSec: number,
  maxSec: number,
  windowDurSec: number,
  blockSec = 0.5
): { startSec: number; vocalScore: number } {
  if (!vocalTimeline || vocalTimeline.length === 0 || maxSec <= minSec) {
    return { startSec: minSec, vocalScore: 0.3 };
  }
  const winBlocks = Math.max(2, Math.round(windowDurSec / blockSec));
  const startB = clamp(Math.floor(minSec / blockSec), 0, vocalTimeline.length - 1);
  const endB = clamp(
    Math.floor(maxSec / blockSec) - winBlocks,
    startB,
    Math.max(startB, vocalTimeline.length - winBlocks)
  );

  let bestB = startB;
  let bestScore = Infinity;
  for (let b = startB; b <= endB; b++) {
    let sum = 0;
    for (let k = 0; k < winBlocks; k++) {
      sum += vocalTimeline[b + k] ?? 0.5;
    }
    const avg = sum / winBlocks;
    if (avg < bestScore) {
      bestScore = avg;
      bestB = b;
    }
  }
  return {
    startSec: Number((bestB * blockSec).toFixed(3)),
    vocalScore: Number((Number.isFinite(bestScore) ? bestScore : 0.3).toFixed(3)),
  };
}
