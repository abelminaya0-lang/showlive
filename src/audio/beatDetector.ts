import { PcmAudioLike } from './types';

export interface BeatDetectionResult {
  bpm: number;
  bpmConfidence: number;
  isVariableTempo: boolean;
  bpmRange: [number, number];
  segmentBpms: Array<{ timeSec: number; bpm: number; clarity: number }>;
  introSample: number;
  tagCrossCheck: 'confirmed' | 'octave-corrected' | 'rejected-tag' | 'no-tag';
}

export function findZeroCrossing(
  data: Float32Array,
  targetIdx: number,
  searchRadius: number
): number {
  const start = Math.max(1, targetIdx - searchRadius);
  const end = Math.min(data.length - 1, targetIdx);
  for (let i = end; i >= start; i--) {
    if ((data[i - 1] <= 0 && data[i] >= 0) || (data[i - 1] >= 0 && data[i] <= 0)) {
      return i;
    }
  }
  return Math.max(0, Math.min(data.length - 1, targetIdx));
}

export function detectIntroStartSample(buffer: PcmAudioLike): number {
  const sr = Math.max(8000, buffer.sampleRate || 44100);
  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;
  const maxScan = Math.min(buffer.length, Math.round(sr * 25));
  if (maxScan < 256) return 0;

  const frameSize = Math.max(64, Math.round(sr * 0.005));
  const frameCount = Math.floor(maxScan / frameSize);
  if (frameCount === 0) return 0;

  const frameRms = new Float32Array(frameCount);
  let maxRms = 0;
  for (let f = 0; f < frameCount; f++) {
    const base = f * frameSize;
    let sum = 0;
    for (let i = 0; i < frameSize; i++) {
      const s = 0.5 * (ch0[base + i] + ch1[base + i]);
      sum += s * s;
    }
    const rms = Math.sqrt(sum / frameSize);
    frameRms[f] = rms;
    if (rms > maxRms) maxRms = rms;
  }

  if (maxRms < 0.005) return 0;

  const threshold = Math.max(0.02, maxRms * 0.14);
  let hitSample = 0;
  for (let f = 0; f < frameCount; f++) {
    if (frameRms[f] >= threshold) {
      hitSample = f * frameSize;
      break;
    }
  }

  const refineEnd = Math.min(maxScan, hitSample + frameSize);
  const sampleThresh = Math.max(0.015, maxRms * 0.12);
  for (let i = Math.max(0, hitSample - Math.round(sr * 0.004)); i < refineEnd; i++) {
    const amp = Math.max(Math.abs(ch0[i]), Math.abs(ch1[i]));
    if (amp >= sampleThresh) {
      hitSample = i;
      break;
    }
  }

  return findZeroCrossing(ch0, hitSample, Math.round(sr * 0.006));
}

/**
 * BeatDetector:
 * - Multi-segment 3-band spectral flux + logarithmic compression tempogram
 * - Octave (2x / 0.5x) & 3:2 polyrhythm disambiguation
 * - Variable tempo tracking across segments (`isVariableTempo`, `bpmRange`)
 * - Cross-verifies any external/filename `hintBpm` tag against actual audio tempogram support
 */
export function detectTempoAndBeats(
  buffer: PcmAudioLike,
  options?: { startSample?: number; hintBpm?: number | null }
): BeatDetectionResult {
  const sr = Math.max(8000, buffer.sampleRate || 44100);
  const introSample = options?.startSample ?? detectIntroStartSample(buffer);
  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;

  const hopSamples = Math.max(48, Math.round(sr * 0.005));
  const totalDur = buffer.length / sr;
  const hopRate = sr / hopSamples;
  const minBpm = 62;
  const maxBpm = 186;
  const minLag = Math.max(26, Math.floor((60 / maxBpm) * hopRate));
  const maxLag = Math.min(820, Math.ceil((60 / minBpm) * hopRate) * 4 + 4);

  const computeSegmentAutocorr = (segStartSample: number, segDurSec: number) => {
    const analyzeSamples = Math.min(
      Math.max(0, buffer.length - segStartSample),
      Math.round(sr * segDurSec)
    );
    const numFrames = Math.floor(analyzeSamples / hopSamples);
    if (numFrames < 320) return null;

    const alphaLow = Math.min(0.95, Math.max(0.01, (2 * Math.PI * 125) / sr));
    const alphaMid = Math.min(0.95, Math.max(0.02, (2 * Math.PI * 950) / sr));
    // 2-pole ~14 Hz envelope smoother (tau ~11.5ms per pole) eliminates 40-150Hz sub-bass cycle aliasing against 5ms hop
    const alphaEnv = Math.min(0.45, Math.max(0.001, (2 * Math.PI * 14) / sr));
    let lpLow = 0;
    let lpMid = 0;
    let eLow1 = 0;
    let eLow2 = 0;
    let eMid1 = 0;
    let eMid2 = 0;
    let eHigh1 = 0;
    let eHigh2 = 0;

    const lowEnv = new Float32Array(numFrames);
    const midEnv = new Float32Array(numFrames);
    const highEnv = new Float32Array(numFrames);
    let maxBandRms = 0;

    for (let f = 0; f < numFrames; f++) {
      const base = segStartSample + f * hopSamples;
      let sumLowEnv = 0;
      let sumMidEnv = 0;
      let sumHighEnv = 0;
      for (let i = 0; i < hopSamples; i++) {
        const s = 0.5 * (ch0[base + i] + ch1[base + i]);
        lpLow += alphaLow * (s - lpLow);
        lpMid += alphaMid * (s - lpMid);
        const midSig = lpMid - lpLow;
        const highSig = s - lpMid;

        eLow1 += alphaEnv * (lpLow * lpLow - eLow1);
        eLow2 += alphaEnv * (eLow1 - eLow2);
        eMid1 += alphaEnv * (midSig * midSig - eMid1);
        eMid2 += alphaEnv * (eMid1 - eMid2);
        eHigh1 += alphaEnv * (highSig * highSig - eHigh1);
        eHigh2 += alphaEnv * (eHigh1 - eHigh2);

        sumLowEnv += Math.max(0, eLow2);
        sumMidEnv += Math.max(0, eMid2);
        sumHighEnv += Math.max(0, eHigh2);
      }
      const rmsL = Math.sqrt(sumLowEnv / hopSamples);
      const rmsM = Math.sqrt(sumMidEnv / hopSamples);
      const rmsH = Math.sqrt(sumHighEnv / hopSamples);
      if (rmsL > maxBandRms) maxBandRms = rmsL;
      if (rmsM > maxBandRms) maxBandRms = rmsM;
      if (rmsH > maxBandRms) maxBandRms = rmsH;
      lowEnv[f] = Math.log1p(14 * rmsL);
      midEnv[f] = Math.log1p(14 * rmsM);
      highEnv[f] = Math.log1p(14 * rmsH);
    }

    if (maxBandRms < 0.004) return null;

    const rawFlux = new Float32Array(numFrames);
    const rawKick = new Float32Array(numFrames);
    let maxRawFlux = 0;
    let sumRawFlux = 0;
    for (let f = 1; f < numFrames; f++) {
      const dLow = Math.max(0, lowEnv[f] - lowEnv[f - 1]);
      const dMid = Math.max(0, midEnv[f] - midEnv[f - 1]);
      const dHigh = Math.max(0, highEnv[f] - highEnv[f - 1]);
      rawKick[f] = dLow;
      const rf = dLow * 0.56 + dMid * 0.3 + dHigh * 0.14;
      rawFlux[f] = rf;
      sumRawFlux += rf;
      if (rf > maxRawFlux) maxRawFlux = rf;
    }
    if (maxRawFlux < 0.012) return null;

    const winHalf = Math.max(6, Math.round(0.07 * hopRate));
    const flux = new Float32Array(numFrames);
    const kick = new Float32Array(numFrames);
    let fluxSum = 0;
    let kickSum = 0;
    let fluxSq = 0;
    for (let f = 0; f < numFrames; f++) {
      const a = Math.max(0, f - winHalf);
      const b = Math.min(numFrames - 1, f + winHalf);
      let locF = 0;
      let locK = 0;
      const cnt = b - a + 1;
      for (let k = a; k <= b; k++) {
        locF += rawFlux[k];
        locK += rawKick[k];
      }
      const fVal = Math.max(0, rawFlux[f] - (locF / cnt) * 1.12);
      const kVal = Math.max(0, rawKick[f] - (locK / cnt) * 1.12);
      flux[f] = fVal;
      kick[f] = kVal;
      fluxSum += fVal;
      kickSum += kVal;
      fluxSq += fVal * fVal;
    }

    const fluxStd = Math.sqrt(Math.max(0, fluxSq / numFrames - (fluxSum / numFrames) ** 2));
    if (fluxStd < 0.0012) return null;

    const fMean = fluxSum / numFrames;
    const kMean = kickSum / numFrames;
    let kSq = 0;
    for (let f = 0; f < numFrames; f++) {
      flux[f] = (flux[f] - fMean) / fluxStd;
      const kc = kick[f] - kMean;
      kick[f] = kc;
      kSq += kc * kc;
    }
    const kStd = Math.sqrt(kSq / numFrames) || 1;
    for (let f = 0; f < numFrames; f++) {
      kick[f] /= kStd;
    }

    const segMaxLag = Math.min(numFrames - 20, maxLag);
    const acFlux = new Float64Array(segMaxLag + 2);
    const acKick = new Float64Array(segMaxLag + 2);
    for (let lag = minLag; lag <= segMaxLag; lag++) {
      const limit = numFrames - lag;
      let sumF = 0;
      let sumK = 0;
      for (let i = 0; i < limit; i++) {
        sumF += flux[i] * flux[i + lag];
        sumK += kick[i] * kick[i + lag];
      }
      acFlux[lag] = sumF / limit;
      acKick[lag] = sumK / limit;
    }

    const meanRawFlux = sumRawFlux / Math.max(1, numFrames);
    const fluxCrest = meanRawFlux > 1e-6 ? Math.min(1, (maxRawFlux / meanRawFlux - 1.5) / 8) : 0;

    return {
      timeSec: Number(((segStartSample + analyzeSamples * 0.5) / sr).toFixed(2)),
      acFlux,
      acKick,
      segMaxLag,
      weight: Math.min(2, fluxStd * 20 + 0.5),
      fluxCrest: Math.max(0, fluxCrest),
    };
  };

  const segments: Array<{ start: number; dur: number }> = [];
  if (totalDur > 90) {
    segments.push({ start: Math.max(introSample, Math.round(buffer.length * 0.14)), dur: 24 });
    segments.push({ start: Math.round(buffer.length * 0.36), dur: 24 });
    segments.push({ start: Math.round(buffer.length * 0.56), dur: 24 });
    segments.push({ start: Math.round(buffer.length * 0.74), dur: 22 });
  } else if (totalDur > 42) {
    segments.push({ start: Math.max(introSample, Math.round(buffer.length * 0.14)), dur: 20 });
    segments.push({ start: Math.round(buffer.length * 0.52), dur: 20 });
  } else {
    segments.push({
      start: Math.max(0, Math.min(introSample, Math.max(0, buffer.length - Math.round(sr * 12)))),
      dur: Math.min(32, Math.max(6, totalDur)),
    });
  }

  const segResults = segments
    .map((s) => computeSegmentAutocorr(s.start, s.dur))
    .filter((r): r is NonNullable<typeof r> => r !== null);

  if (segResults.length === 0) {
    const hint = options?.hintBpm && options.hintBpm >= 55 && options.hintBpm <= 200 ? options.hintBpm : null;
    return {
      bpm: hint ?? 100,
      bpmConfidence: hint ? 0.32 : 0.15,
      isVariableTempo: false,
      bpmRange: [hint ?? 100, hint ?? 100],
      segmentBpms: [],
      introSample,
      tagCrossCheck: hint ? 'confirmed' : 'no-tag',
    };
  }

  const sampleLinear = (arr: Float64Array, maxIdx: number, floatLag: number): number => {
    if (floatLag < minLag || floatLag >= maxIdx - 1) return 0;
    const lo = Math.floor(floatLag);
    const frac = floatLag - lo;
    return arr[lo] * (1 - frac) + arr[lo + 1] * frac;
  };

  const scoreSegAtBpm = (seg: (typeof segResults)[number], bpm: number) => {
    const lagT = (60 * hopRate) / bpm;
    const c1 = sampleLinear(seg.acFlux, seg.segMaxLag, lagT);
    const c2 = sampleLinear(seg.acFlux, seg.segMaxLag, lagT * 2);
    const c3 = sampleLinear(seg.acFlux, seg.segMaxLag, lagT * 3);
    const c4 = sampleLinear(seg.acFlux, seg.segMaxLag, lagT * 4);
    const k1 = sampleLinear(seg.acKick, seg.segMaxLag, lagT);
    const k2 = sampleLinear(seg.acKick, seg.segMaxLag, lagT * 2);
    return {
      comb: c1 * 1.0 + c2 * 0.75 + c3 * 0.45 + c4 * 0.55,
      kick: k1 * 0.65 + k2 * 0.35,
    };
  };

  const scoreCandidateBpm = (bpm: number): { total: number; kick: number; consistency: number } => {
    const segScores: number[] = [];
    let wSum = 0;
    let combSum = 0;
    let kickSum = 0;

    for (const seg of segResults) {
      const sc = scoreSegAtBpm(seg, bpm);
      segScores.push(sc.comb);
      combSum += sc.comb * seg.weight;
      kickSum += sc.kick * seg.weight;
      wSum += seg.weight;
    }

    segScores.sort((a, b) => a - b);
    const medianSeg = segScores[Math.floor(segScores.length / 2)] || 0;
    const meanComb = combSum / Math.max(1e-6, wSum);
    const meanKick = kickSum / Math.max(1e-6, wSum);
    const prior = bpm >= 82 && bpm <= 136 ? 1.04 : bpm >= 68 && bpm <= 182 ? 0.99 : 0.93;

    return {
      total: (meanComb * 0.62 + medianSeg * 0.38) * prior,
      kick: meanKick,
      consistency: medianSeg,
    };
  };

  let coarseBestBpm = 100;
  let coarseBestTotal = -Infinity;
  const coarseScores: number[] = [];
  for (let bpm = 65; bpm <= 184; bpm += 0.5) {
    const sc = scoreCandidateBpm(bpm);
    coarseScores.push(sc.total);
    if (sc.total > coarseBestTotal) {
      coarseBestTotal = sc.total;
      coarseBestBpm = bpm;
    }
  }

  // Disambiguate octave & 3:2 polyrhythm relatives
  const harmonicRelatives = [
    coarseBestBpm,
    coarseBestBpm * 0.5,
    coarseBestBpm * 2,
    (coarseBestBpm * 2) / 3,
    (coarseBestBpm * 3) / 2,
    (coarseBestBpm * 3) / 4,
    (coarseBestBpm * 4) / 3,
  ].filter((b) => b >= 66 && b <= 184);

  let chosenBpm = coarseBestBpm;
  const baseMetrics = scoreCandidateBpm(coarseBestBpm);
  for (const rel of harmonicRelatives) {
    if (Math.abs(rel - coarseBestBpm) < 2) continue;
    const relMetrics = scoreCandidateBpm(rel);
    if (
      rel < coarseBestBpm * 0.6 &&
      coarseBestBpm > 136 &&
      rel >= 68 &&
      relMetrics.kick > baseMetrics.kick * 1.12 &&
      relMetrics.total > baseMetrics.total * 0.78
    ) {
      chosenBpm = rel;
      break;
    }
    if (
      rel > coarseBestBpm * 1.8 &&
      coarseBestBpm < 76 &&
      rel <= 150 &&
      relMetrics.kick >= baseMetrics.kick * 0.92 &&
      relMetrics.total >= baseMetrics.total * 0.88
    ) {
      chosenBpm = rel;
      break;
    }
    if (
      Math.abs(rel - coarseBestBpm * (2 / 3)) < 1.5 &&
      rel >= 82 &&
      rel <= 122 &&
      relMetrics.kick > baseMetrics.kick * 1.08 &&
      relMetrics.total > baseMetrics.total * 0.85
    ) {
      chosenBpm = rel;
      break;
    }
    if (
      Math.abs(rel - coarseBestBpm * 1.5) < 1.5 &&
      coarseBestBpm < 82 &&
      rel >= 86 &&
      rel <= 138 &&
      relMetrics.kick >= baseMetrics.kick * 0.96 &&
      relMetrics.total >= baseMetrics.total * 0.85
    ) {
      chosenBpm = rel;
      break;
    }
  }

  let fineBestBpm = chosenBpm;
  let fineBestScore = -Infinity;
  const scanLow = Math.max(62, chosenBpm - 1.5);
  const scanHigh = Math.min(185, chosenBpm + 1.5);
  for (let bpm = scanLow; bpm <= scanHigh; bpm += 0.05) {
    const sc = scoreCandidateBpm(bpm).total;
    if (sc > fineBestScore) {
      fineBestScore = sc;
      fineBestBpm = bpm;
    }
  }

  // Per-segment local BPM tracking (detects live drummers / tempo drift)
  const segmentBpms: Array<{ timeSec: number; bpm: number; clarity: number }> = [];
  for (const seg of segResults) {
    let bestSegBpm = fineBestBpm;
    let bestSegComb = -Infinity;
    const lo = Math.max(62, fineBestBpm * 0.84);
    const hi = Math.min(186, fineBestBpm * 1.18);
    for (let b = lo; b <= hi; b += 0.25) {
      const sc = scoreSegAtBpm(seg, b).comb;
      if (sc > bestSegComb) {
        bestSegComb = sc;
        bestSegBpm = b;
      }
    }
    const clarity = Math.max(0, Math.min(1, bestSegComb / 1.1));
    segmentBpms.push({
      timeSec: seg.timeSec,
      bpm: Number(bestSegBpm.toFixed(1)),
      clarity: Number(clarity.toFixed(3)),
    });
  }

  const reliableSegBpms = segmentBpms.filter((s) => s.clarity >= 0.11).map((s) => s.bpm);
  const minSegBpm = reliableSegBpms.length > 0 ? Math.min(...reliableSegBpms) : fineBestBpm;
  const maxSegBpm = reliableSegBpms.length > 0 ? Math.max(...reliableSegBpms) : fineBestBpm;
  const isVariableTempo =
    reliableSegBpms.length >= 2 &&
    maxSegBpm - minSegBpm >= 2.2 &&
    (maxSegBpm - minSegBpm) / Math.max(60, fineBestBpm) >= 0.025;

  coarseScores.sort((a, b) => a - b);
  const medianCoarse = coarseScores[Math.floor(coarseScores.length / 2)] || 0;
  const rawPeakMargin = Math.max(0, fineBestScore - medianCoarse);
  const peakStrength = Math.min(1, rawPeakMargin / 1.15);
  const avgSegClarity =
    segmentBpms.reduce((s, x) => s + x.clarity, 0) / Math.max(1, segmentBpms.length);
  const avgCrest =
    segResults.reduce((s, x) => s + x.fluxCrest, 0) / Math.max(1, segResults.length);
  const crestFactor = Math.max(0.18, Math.min(1, avgCrest * 1.35 + 0.12));
  const stabilityPenalty = isVariableTempo ? 0.08 : 0;
  const bpmConfidence = Number(
    Math.max(
      0.1,
      Math.min(
        0.99,
        (peakStrength * 0.58 + avgSegClarity * 0.42) * crestFactor - stabilityPenalty
      )
    ).toFixed(3)
  );

  const nearestInt = Math.round(fineBestBpm);
  const snapped = Math.round(fineBestBpm * 10) / 10;
  let finalBpm =
    !isVariableTempo && Math.abs(fineBestBpm - nearestInt) <= 0.28 ? nearestInt : snapped;

  // Cross-verify filename/external hintBpm against actual audio tempogram
  let tagCrossCheck: BeatDetectionResult['tagCrossCheck'] = 'no-tag';
  const hint = options?.hintBpm;
  if (typeof hint === 'number' && Number.isFinite(hint) && hint >= 55 && hint <= 200) {
    const directGap = Math.abs(finalBpm - hint) / hint;
    const doubleGap = Math.abs(finalBpm * 2 - hint) / hint;
    const halfGap = Math.abs(finalBpm * 0.5 - hint) / hint;
    const poly32Gap = Math.abs(finalBpm * 1.5 - hint) / hint;
    const poly23Gap = Math.abs((finalBpm * 2) / 3 - hint) / hint;
    const hintScore = hint >= 62 && hint <= 185 ? scoreCandidateBpm(hint).total : -1;

    if (directGap <= 0.03) {
      // Tag agrees closely with real audio tempo
      tagCrossCheck = 'confirmed';
      if (!isVariableTempo && Math.abs(finalBpm - hint) <= 0.65) {
        finalBpm = hint;
      }
    } else if (
      (doubleGap <= 0.035 || halfGap <= 0.035 || poly32Gap <= 0.035 || poly23Gap <= 0.035) &&
      hint >= 62 &&
      hint <= 185
    ) {
      if (hintScore >= fineBestScore * 0.65) {
        finalBpm = hint;
        tagCrossCheck = 'octave-corrected';
      } else {
        tagCrossCheck = 'rejected-tag';
      }
    } else if (bpmConfidence < 0.48 || (hintScore > 0 && hintScore >= fineBestScore * 0.82)) {
      // Weak audio pulse or tempogram strongly supports hint -> accept hint cautiously
      finalBpm = hint;
      tagCrossCheck = 'confirmed';
    } else {
      // Strong real DSP beat contradicts an inaccurate filename BPM tag
      tagCrossCheck = 'rejected-tag';
    }
  }

  return {
    bpm: Math.max(64, Math.min(184, finalBpm)),
    bpmConfidence,
    isVariableTempo,
    bpmRange: [Number(minSegBpm.toFixed(1)), Number(maxSegBpm.toFixed(1))],
    segmentBpms,
    introSample,
    tagCrossCheck,
  };
}

export const BeatDetector = {
  detectIntroStartSample,
  detectTempoAndBeats,
  findZeroCrossing,
};
