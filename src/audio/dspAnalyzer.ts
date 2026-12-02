export type GrooveProfile =
  | 'four-on-floor'
  | 'dembow'
  | 'latin-perc'
  | 'halftime-urban'
  | 'free-melodic';

export type PhraseType = 'intro' | 'verse' | 'chorus' | 'break' | 'drop' | 'outro';

export interface MusicalPhrase {
  startSec: number;
  endSec: number;
  energy: number;
  vocalDensity: number;
  bassDensity: number;
  type: PhraseType;
}

export interface PcmAudioLike {
  sampleRate: number;
  length: number;
  numberOfChannels: number;
  getChannelData(channel: number): Float32Array;
}

export interface AudioAnalysisSummary {
  introStartSec: number;
  mixInCueSec: number;
  outroStartSec: number;
  beatOffsetSec: number;
  barOffsetSec: number;
  coroStartSec: number;
  coroMixOutSec: number;
  coroDropInSec: number;
  detectedBpm: number;
  detectedKey?: string;
  autoBeats: 4 | 8;
  bpmConfidence: number;
  gridConfidence: number;
  keyConfidence: number;
  isVariableTempo: boolean;
  bpmRange: [number, number];
  segmentBpms: Array<{ timeSec: number; bpm: number; clarity: number }>;
  beatTimestampsSec: number[];
  downbeatTimestampsSec: number[];
  grooveProfile: GrooveProfile;
  integratedRms: number;
  peakLevel: number;
  normGainDb: number;
  frameStepSec: number;
  energyCurve: number[];
  bassCurve: number[];
  vocalCurve: number[];
  phrases: MusicalPhrase[];
  breaksSec: number[];
  dropsSec: number[];
  silences: Array<{ startSec: number; endSec: number }>;
}

function findZeroCrossing(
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

function detectIntroStartSample(buffer: PcmAudioLike): number {
  const sr = buffer.sampleRate;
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

function estimateBpmAndSegments(
  buffer: PcmAudioLike,
  startSample: number
): {
  bpm: number;
  bpmConfidence: number;
  isVariableTempo: boolean;
  bpmRange: [number, number];
  segmentBpms: Array<{ timeSec: number; bpm: number; clarity: number }>;
} {
  const sr = buffer.sampleRate;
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
    let lpLow = 0;
    let lpMid = 0;

    const lowEnv = new Float32Array(numFrames);
    const midEnv = new Float32Array(numFrames);
    const highEnv = new Float32Array(numFrames);

    for (let f = 0; f < numFrames; f++) {
      const base = segStartSample + f * hopSamples;
      let sumLow = 0;
      let sumMid = 0;
      let sumHigh = 0;
      for (let i = 0; i < hopSamples; i++) {
        const s = 0.5 * (ch0[base + i] + ch1[base + i]);
        lpLow += alphaLow * (s - lpLow);
        lpMid += alphaMid * (s - lpMid);
        const midSig = lpMid - lpLow;
        const highSig = s - lpMid;
        sumLow += lpLow * lpLow;
        sumMid += midSig * midSig;
        sumHigh += highSig * highSig;
      }
      lowEnv[f] = Math.log1p(14 * Math.sqrt(sumLow / hopSamples));
      midEnv[f] = Math.log1p(14 * Math.sqrt(sumMid / hopSamples));
      highEnv[f] = Math.log1p(14 * Math.sqrt(sumHigh / hopSamples));
    }

    const rawFlux = new Float32Array(numFrames);
    const rawKick = new Float32Array(numFrames);
    for (let f = 1; f < numFrames; f++) {
      const dLow = Math.max(0, lowEnv[f] - lowEnv[f - 1]);
      const dMid = Math.max(0, midEnv[f] - midEnv[f - 1]);
      const dHigh = Math.max(0, highEnv[f] - highEnv[f - 1]);
      rawKick[f] = dLow;
      rawFlux[f] = dLow * 0.56 + dMid * 0.3 + dHigh * 0.14;
    }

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
    if (fluxStd < 1e-4) return null;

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

    // Transient sharpness ratio: steady pads have very low onset crest compared to percussive beats
    let maxRawFlux = 0;
    let sumRawFlux = 0;
    for (let f = 0; f < numFrames; f++) {
      sumRawFlux += rawFlux[f];
      if (rawFlux[f] > maxRawFlux) maxRawFlux = rawFlux[f];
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
    segments.push({ start: Math.max(startSample, Math.round(buffer.length * 0.14)), dur: 24 });
    segments.push({ start: Math.round(buffer.length * 0.36), dur: 24 });
    segments.push({ start: Math.round(buffer.length * 0.56), dur: 24 });
    segments.push({ start: Math.round(buffer.length * 0.74), dur: 22 });
  } else if (totalDur > 42) {
    segments.push({ start: Math.max(startSample, Math.round(buffer.length * 0.14)), dur: 20 });
    segments.push({ start: Math.round(buffer.length * 0.52), dur: 20 });
  } else {
    segments.push({
      start: Math.max(0, Math.min(startSample, Math.max(0, buffer.length - Math.round(sr * 12)))),
      dur: Math.min(32, Math.max(6, totalDur)),
    });
  }

  const segResults = segments
    .map((s) => computeSegmentAutocorr(s.start, s.dur))
    .filter((r): r is NonNullable<typeof r> => r !== null);

  if (segResults.length === 0) {
    return {
      bpm: 100,
      bpmConfidence: 0.15,
      isVariableTempo: false,
      bpmRange: [100, 100],
      segmentBpms: [],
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
      rel <= 118 &&
      relMetrics.kick > baseMetrics.kick * 1.08 &&
      relMetrics.total > baseMetrics.total * 0.85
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
    let secondComb = -Infinity;
    const lo = Math.max(62, fineBestBpm * 0.84);
    const hi = Math.min(186, fineBestBpm * 1.18);
    for (let b = lo; b <= hi; b += 0.25) {
      const sc = scoreSegAtBpm(seg, b).comb;
      if (sc > bestSegComb) {
        secondComb = bestSegComb;
        bestSegComb = sc;
        bestSegBpm = b;
      } else if (sc > secondComb) {
        secondComb = sc;
      }
    }
    const clarity = Math.max(0, Math.min(1, bestSegComb / 1.8));
    segmentBpms.push({
      timeSec: seg.timeSec,
      bpm: Number(bestSegBpm.toFixed(1)),
      clarity: Number(clarity.toFixed(3)),
    });
  }

  const reliableSegBpms = segmentBpms.filter((s) => s.clarity >= 0.22).map((s) => s.bpm);
  const minSegBpm = reliableSegBpms.length > 0 ? Math.min(...reliableSegBpms) : fineBestBpm;
  const maxSegBpm = reliableSegBpms.length > 0 ? Math.max(...reliableSegBpms) : fineBestBpm;
  const isVariableTempo =
    reliableSegBpms.length >= 2 && (maxSegBpm - minSegBpm) / Math.max(60, fineBestBpm) >= 0.025;

  // Confidence metric combining comb strength + segment consistency + transient pulse sharpness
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

  // Only snap to integer if tempo is steady and very close to whole BPM
  const nearestInt = Math.round(fineBestBpm);
  const snapped = Math.round(fineBestBpm * 10) / 10;
  const finalBpm =
    !isVariableTempo && Math.abs(fineBestBpm - nearestInt) <= 0.28 ? nearestInt : snapped;

  return {
    bpm: Math.max(64, Math.min(184, finalBpm)),
    bpmConfidence,
    isVariableTempo,
    bpmRange: [Number(minSegBpm.toFixed(1)), Number(maxSegBpm.toFixed(1))],
    segmentBpms,
  };
}

function detectBeatGridAndTrack(
  buffer: PcmAudioLike,
  introSample: number,
  bpm: number,
  segmentBpms: Array<{ timeSec: number; bpm: number; clarity: number }>,
  isVariableTempo = false
): {
  beatOffsetSec: number;
  barOffsetSec: number;
  snappedIntroSec: number;
  gridConfidence: number;
  beatTimestampsSec: number[];
  downbeatTimestampsSec: number[];
  grooveProfile: GrooveProfile;
} {
  const sr = buffer.sampleRate;
  const beatPeriod = 60 / Math.max(55, Math.min(185, bpm || 100));
  const barPeriod = beatPeriod * 4;
  const introSec = Math.max(0, introSample / sr);
  const duration = buffer.length / sr;

  if (duration < beatPeriod * 2) {
    const beatOff = Number((introSec % beatPeriod).toFixed(4));
    const barOff = Number((introSec % barPeriod).toFixed(4));
    return {
      beatOffsetSec: beatOff,
      barOffsetSec: barOff,
      snappedIntroSec: Number(introSec.toFixed(3)),
      gridConfidence: 0.25,
      beatTimestampsSec: [Number(introSec.toFixed(3))],
      downbeatTimestampsSec: [Number(introSec.toFixed(3))],
      grooveProfile: 'free-melodic',
    };
  }

  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;

  const hopSamples = Math.max(32, Math.round(sr * 0.005)); // 5ms phase resolution
  const hopSec = hopSamples / sr;
  const scanStartSec = duration > 24 ? Math.max(0, Math.min(introSec, duration * 0.12)) : 0;
  const scanEndSec = duration > 50 ? Math.min(duration - 0.5, scanStartSec + 42) : duration;

  const startFrame = Math.floor((scanStartSec * sr) / hopSamples);
  const endFrame = Math.min(
    Math.floor(buffer.length / hopSamples),
    Math.floor((scanEndSec * sr) / hopSamples)
  );
  if (endFrame - startFrame < 40) {
    const beatOff = Number((introSec % beatPeriod).toFixed(4));
    const barOff = Number((introSec % barPeriod).toFixed(4));
    return {
      beatOffsetSec: beatOff,
      barOffsetSec: barOff,
      snappedIntroSec: Number(introSec.toFixed(3)),
      gridConfidence: 0.25,
      beatTimestampsSec: [],
      downbeatTimestampsSec: [],
      grooveProfile: 'free-melodic',
    };
  }

  const lpAlpha = Math.min(0.95, Math.max(0.01, (2 * Math.PI * 145) / sr));
  const midAlpha = Math.min(0.95, Math.max(0.02, (2 * Math.PI * 1800) / sr));
  let lpState = 0;
  let midState = 0;
  let prevLow = 0;
  let prevFull = 0;
  let prevMid = 0;
  let prevHigh = 0;

  const numBins = 64;
  const phaseHistogram = new Float32Array(numBins);
  const frameCount = endFrame - startFrame;
  const onsetCurve = new Float32Array(frameCount);
  const lowRmsCurve = new Float32Array(frameCount);
  const midOnsetCurve = new Float32Array(frameCount);
  const highOnsetCurve = new Float32Array(frameCount);

  for (let f = startFrame; f < endFrame; f++) {
    const base = f * hopSamples;
    let sumLow = 0;
    let sumMid = 0;
    let sumHigh = 0;
    let sumFull = 0;
    for (let i = 0; i < hopSamples && base + i < buffer.length; i++) {
      const s = 0.5 * (ch0[base + i] + ch1[base + i]);
      lpState += lpAlpha * (s - lpState);
      midState += midAlpha * (s - midState);
      const midBand = midState - lpState;
      const highBand = s - midState;
      sumLow += lpState * lpState;
      sumMid += midBand * midBand;
      sumHigh += highBand * highBand;
      sumFull += s * s;
    }
    const lowRms = Math.sqrt(sumLow / hopSamples);
    const midRms = Math.sqrt(sumMid / hopSamples);
    const highRms = Math.sqrt(sumHigh / hopSamples);
    const fullRms = Math.sqrt(sumFull / hopSamples);
    const onset = Math.max(0, lowRms - prevLow) * 0.68 + Math.max(0, fullRms - prevFull) * 0.32;
    const mOnset = Math.max(0, midRms - prevMid);
    const hOnset = Math.max(0, highRms - prevHigh);
    prevLow = lowRms;
    prevFull = fullRms;
    prevMid = midRms;
    prevHigh = highRms;

    const idx = f - startFrame;
    onsetCurve[idx] = onset;
    lowRmsCurve[idx] = lowRms;
    midOnsetCurve[idx] = mOnset;
    highOnsetCurve[idx] = hOnset;

    const t = f * hopSec;
    const phase = ((t % beatPeriod) + beatPeriod) % beatPeriod;
    const bin = Math.min(numBins - 1, Math.floor((phase / beatPeriod) * numBins));
    phaseHistogram[bin] += onset;
  }

  let bestBin = 0;
  let bestEnergy = -1;
  let totalHist = 0;
  for (let b = 0; b < numBins; b++) {
    const prevB = (b - 1 + numBins) % numBins;
    const nextB = (b + 1) % numBins;
    const smoothed =
      phaseHistogram[prevB] * 0.25 + phaseHistogram[b] * 0.5 + phaseHistogram[nextB] * 0.25;
    totalHist += smoothed;
    if (smoothed > bestEnergy) {
      bestEnergy = smoothed;
      bestBin = b;
    }
  }

  const meanHist = totalHist / numBins;
  const phaseSharpness = meanHist > 1e-8 ? (bestEnergy - meanHist) / meanHist : 0;
  let gridConfidence = Number(Math.max(0.1, Math.min(0.99, phaseSharpness / 2.2)).toFixed(3));
  let beatOffsetSec = Number((((bestBin + 0.5) / numBins) * beatPeriod).toFixed(4));

  // If tempo drifts across the track, refine phase confidence & initial offset over local opening groove (first 12s)
  if (isVariableTempo && segmentBpms.length > 0) {
    const firstSegBpm = Math.max(55, Math.min(185, segmentBpms[0].bpm || bpm));
    const localPeriod = 60 / firstSegBpm;
    const localHist = new Float32Array(numBins);
    const localFrames = Math.min(frameCount, Math.round(12 / hopSec));
    for (let idx = 0; idx < localFrames; idx++) {
      const t = (startFrame + idx) * hopSec;
      const ph = ((t % localPeriod) + localPeriod) % localPeriod;
      const bin = Math.min(numBins - 1, Math.floor((ph / localPeriod) * numBins));
      localHist[bin] += onsetCurve[idx];
    }
    let lBestBin = 0;
    let lBestE = -1;
    let lTotal = 0;
    for (let b = 0; b < numBins; b++) {
      const sm =
        localHist[(b - 1 + numBins) % numBins] * 0.25 +
        localHist[b] * 0.5 +
        localHist[(b + 1) % numBins] * 0.25;
      lTotal += sm;
      if (sm > lBestE) {
        lBestE = sm;
        lBestBin = b;
      }
    }
    const lMean = lTotal / numBins;
    const lSharp = lMean > 1e-8 ? (lBestE - lMean) / lMean : 0;
    const localGridConf = Number(Math.max(0.1, Math.min(0.99, lSharp / 2.2)).toFixed(3));
    if (localGridConf > gridConfidence) {
      gridConfidence = localGridConf;
      beatOffsetSec = Number((((lBestBin + 0.5) / numBins) * localPeriod).toFixed(4));
    }
  }

  const beatKickScores = new Float64Array(4);
  const beatContrastScores = new Float64Array(4);
  const halfBeatWinFrames = Math.max(2, Math.round((beatPeriod * 0.16) / hopSec));

  let k = Math.max(0, Math.ceil((scanStartSec - beatOffsetSec) / beatPeriod));
  let prevBeatAvg = 0;
  while (true) {
    const tBeat = beatOffsetSec + k * beatPeriod;
    if (tBeat >= scanEndSec - beatPeriod * 0.3) break;
    const centerFrame = Math.round(tBeat / hopSec) - startFrame;
    if (centerFrame >= 0 && centerFrame < frameCount) {
      const f0 = Math.max(0, centerFrame - halfBeatWinFrames);
      const f1 = Math.min(frameCount - 1, centerFrame + halfBeatWinFrames);
      let maxOnset = 0;
      let sumLow = 0;
      for (let i = f0; i <= f1; i++) {
        if (onsetCurve[i] > maxOnset) maxOnset = onsetCurve[i];
        sumLow += lowRmsCurve[i];
      }
      const avgLow = sumLow / Math.max(1, f1 - f0 + 1);
      const slot = ((k % 4) + 4) % 4;
      beatKickScores[slot] += maxOnset;
      beatContrastScores[slot] += Math.abs(avgLow - prevBeatAvg);
      prevBeatAvg = avgLow;
    }
    k++;
  }

  const entryBeatK = Math.round((introSec - beatOffsetSec) / beatPeriod);
  const entrySlot = ((entryBeatK % 4) + 4) % 4;
  let bestSlot = entrySlot;
  let bestCompasScore = -1;
  const maxKick = Math.max(1e-6, ...beatKickScores);
  const maxContrast = Math.max(1e-6, ...beatContrastScores);
  for (let slot = 0; slot < 4; slot++) {
    const kickNorm = beatKickScores[slot] / maxKick;
    const contrastNorm = beatContrastScores[slot] / maxContrast;
    const entryBonus = slot === entrySlot ? 0.14 : 0;
    const totalScore = kickNorm * 0.56 + contrastNorm * 0.3 + entryBonus;
    if (totalScore > bestCompasScore) {
      bestCompasScore = totalScore;
      bestSlot = slot;
    }
  }

  const barOffsetSec = Number(
    ((((beatOffsetSec + bestSlot * beatPeriod) % barPeriod) + barPeriod) % barPeriod).toFixed(4)
  );

  // Rhythmic Groove Profile analysis from 16th-note subdivisions inside bars
  const sub16Kick = new Float64Array(16);
  const sub16Mid = new Float64Array(16);
  const sub16High = new Float64Array(16);
  const sub16Bass = new Float64Array(16);
  for (let idx = 0; idx < frameCount; idx++) {
    const t = (startFrame + idx) * hopSec;
    const rawPhase = (((t - barOffsetSec) % barPeriod) + barPeriod) % barPeriod / barPeriod;
    const centeredPhase = (rawPhase + 1 / 32) % 1;
    const slot16 = Math.min(15, Math.floor(centeredPhase * 16));
    sub16Kick[slot16] += onsetCurve[idx];
    sub16Mid[slot16] += midOnsetCurve[idx];
    sub16High[slot16] += highOnsetCurve[idx];
    sub16Bass[slot16] += lowRmsCurve[idx];
  }

  const normArr = (arr: Float64Array) => {
    const m = Math.max(1e-9, ...arr);
    return Array.from(arr, (v) => v / m);
  };
  const nKick = normArr(sub16Kick);
  const nMid = normArr(sub16Mid);
  const nHigh = normArr(sub16High);
  const nBass = normArr(sub16Bass);

  // Beat-rotation-invariant 16th profile inside each beat: 0='1', 1='e', 2='&', 3='a'
  const beatPos = (arr: number[], mod4: number) =>
    (arr[mod4] + arr[4 + mod4] + arr[8 + mod4] + arr[12 + mod4]) * 0.25;

  const kickOnBeat = beatPos(nKick, 0);
  const kickBetween = (beatPos(nKick, 1) + beatPos(nKick, 2) + beatPos(nKick, 3)) / 3;
  const kickOnBeat02 = (nKick[0] + nKick[8]) * 0.5;
  const kickOnBeat13 = (nKick[4] + nKick[12]) * 0.5;
  const kickEvenness =
    Math.min(kickOnBeat02, kickOnBeat13) / Math.max(0.05, Math.max(kickOnBeat02, kickOnBeat13));

  const midBeat = beatPos(nMid, 0);
  const midDembowA = beatPos(nMid, 3); // 16th anticipation ("uh" of tresillo!)

  const bassOnBeat = beatPos(nBass, 0);
  const bassOffBeat = Math.max(beatPos(nBass, 2), beatPos(nBass, 3));
  const offbeatBassRatio = bassOffBeat / Math.max(0.08, bassOnBeat);

  // 16th subdivision percussion vs 8th-note grid: Latin percussion (güiro/maraca/clave) fills odd 16ths (e/a)
  const highOnBeatAnd = (beatPos(nHigh, 0) + beatPos(nHigh, 2)) * 0.5;
  const high16thOdds = (beatPos(nHigh, 1) + beatPos(nHigh, 3)) * 0.5;
  const latin16thRatio = high16thOdds / Math.max(0.05, highOnBeatAnd);

  let grooveProfile: GrooveProfile = 'four-on-floor';
  if (gridConfidence < 0.22) {
    grooveProfile = 'free-melodic';
  } else if (kickEvenness < 0.54 && (bpm < 96 || bpm >= 134)) {
    grooveProfile = 'halftime-urban';
  } else if (
    bpm >= 76 &&
    bpm <= 118 &&
    kickOnBeat > kickBetween * 1.45 &&
    midDembowA >= 0.34 &&
    midDembowA >= midBeat * 0.72 &&
    latin16thRatio < 0.92
  ) {
    grooveProfile = 'dembow';
  } else if (
    latin16thRatio >= 0.48 ||
    (kickOnBeat < 0.48 && offbeatBassRatio >= 0.92)
  ) {
    grooveProfile = 'latin-perc';
  } else if (kickOnBeat >= kickBetween * 1.65) {
    grooveProfile = 'four-on-floor';
  } else if (latin16thRatio >= 0.4 || offbeatBassRatio > 1.15) {
    grooveProfile = 'latin-perc';
  }

  // Beat & downbeat array supporting subtle variable-tempo tracking
  const localBpmAt = (tSec: number): number => {
    if (segmentBpms.length === 0) return bpm;
    if (segmentBpms.length === 1) return segmentBpms[0].bpm;
    if (tSec <= segmentBpms[0].timeSec) return segmentBpms[0].bpm;
    const last = segmentBpms[segmentBpms.length - 1];
    if (tSec >= last.timeSec) return last.bpm;
    for (let i = 0; i < segmentBpms.length - 1; i++) {
      const a = segmentBpms[i];
      const b = segmentBpms[i + 1];
      if (tSec >= a.timeSec && tSec <= b.timeSec) {
        const u = (tSec - a.timeSec) / Math.max(0.01, b.timeSec - a.timeSec);
        return a.bpm + (b.bpm - a.bpm) * u;
      }
    }
    return bpm;
  };

  const beatTimestampsSec: number[] = [];
  const downbeatTimestampsSec: number[] = [];
  let curBeat = barOffsetSec;
  while (curBeat - beatPeriod > 0) curBeat -= beatPeriod;
  if (curBeat < 0) curBeat += beatPeriod;
  let beatIdx = Math.round((curBeat - barOffsetSec) / beatPeriod);
  while (curBeat < duration) {
    const tRounded = Number(curBeat.toFixed(3));
    beatTimestampsSec.push(tRounded);
    if (((beatIdx % 4) + 4) % 4 === 0) {
      downbeatTimestampsSec.push(tRounded);
    }
    const locBpm = Math.max(55, Math.min(190, localBpmAt(curBeat)));
    curBeat += 60 / locBpm;
    beatIdx++;
  }

  const barK = Math.ceil((introSec - 0.06 - barOffsetSec) / barPeriod);
  let snappedIntroSec = barOffsetSec + barK * barPeriod;
  if (snappedIntroSec < 0) snappedIntroSec += barPeriod;
  if (snappedIntroSec - introSec > beatPeriod * 1.6) {
    const beatK = Math.ceil((introSec - 0.04 - beatOffsetSec) / beatPeriod);
    snappedIntroSec = Math.max(0, beatOffsetSec + beatK * beatPeriod);
  }
  if (snappedIntroSec > duration - 1) snappedIntroSec = introSec;

  return {
    beatOffsetSec,
    barOffsetSec,
    snappedIntroSec: Number(snappedIntroSec.toFixed(3)),
    gridConfidence,
    beatTimestampsSec,
    downbeatTimestampsSec,
    grooveProfile,
  };
}

function detectBestLoopBeats(buffer: PcmAudioLike, startSample: number, bpm: number): 4 | 8 {
  const sr = buffer.sampleRate;
  const fourBeatSamples = Math.round(((4 * 60) / Math.max(60, bpm)) * sr);
  const eightBeatSamples = fourBeatSamples * 2;
  if (startSample + eightBeatSamples > buffer.length) return 4;

  const ch0 = buffer.getChannelData(0);
  const chunk = Math.max(128, Math.round(sr * 0.04));
  const binsPerBar = Math.floor(fourBeatSamples / chunk);
  if (binsPerBar < 8) return 4;

  let rmsBar1 = 0;
  let rmsBar2 = 0;
  let dot = 0;
  let norm1 = 0;
  let norm2 = 0;

  for (let b = 0; b < binsPerBar; b++) {
    let e1 = 0;
    let e2 = 0;
    const off1 = startSample + b * chunk;
    const off2 = startSample + fourBeatSamples + b * chunk;
    for (let i = 0; i < chunk; i++) {
      const s1 = ch0[off1 + i];
      const s2 = ch0[off2 + i];
      e1 += s1 * s1;
      e2 += s2 * s2;
    }
    const v1 = Math.sqrt(e1 / chunk);
    const v2 = Math.sqrt(e2 / chunk);
    rmsBar1 += v1;
    rmsBar2 += v2;
    dot += v1 * v2;
    norm1 += v1 * v1;
    norm2 += v2 * v2;
  }

  const avg1 = rmsBar1 / binsPerBar;
  const avg2 = rmsBar2 / binsPerBar;
  const energyRatio = avg1 > 0.001 ? avg2 / avg1 : 1;
  const similarity = norm1 > 0 && norm2 > 0 ? dot / Math.sqrt(norm1 * norm2) : 0;

  if (energyRatio > 1.42 || energyRatio < 0.62) return 4;
  if (bpm >= 112 || similarity >= 0.72) return 8;
  return 4;
}

function detectMixInCueSec(
  buffer: PcmAudioLike,
  introBeatSec: number,
  barOffsetSec: number,
  bpm: number
): number {
  const sr = buffer.sampleRate;
  const duration = buffer.length / sr;
  const beatPeriod = 60 / Math.max(55, Math.min(185, bpm || 100));
  const barSec = beatPeriod * 4;
  if (duration < barSec * 3) return introBeatSec;

  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;

  const stride = Math.max(1, Math.floor(sr / 2200));
  const effSr = sr / stride;
  const lpAlpha = Math.min(0.42, Math.max(0.02, (2 * Math.PI * 130) / effSr));

  const measureBarKickScore = (barStartSec: number): number => {
    const startSample = Math.max(0, Math.round(barStartSec * sr));
    const windowSec = Math.max(0.4, barSec - 0.08);
    const lenSamples = Math.min(buffer.length - startSample, Math.round(windowSec * sr));
    if (lenSamples < stride * 16) return 0;

    let lp = 0;
    let sumSq = 0;
    let peakLow = 0;
    let count = 0;
    for (let i = 0; i < lenSamples; i += stride) {
      const s = 0.5 * (ch0[startSample + i] + ch1[startSample + i]);
      lp += lpAlpha * (s - lp);
      const absLp = Math.abs(lp);
      if (absLp > peakLow) peakLow = absLp;
      sumSq += lp * lp;
      count++;
    }
    const rmsLow = Math.sqrt(sumSq / Math.max(1, count));
    return rmsLow * 0.6 + peakLow * 0.4;
  };

  const refBars: number[] = [];
  for (let frac = 0.25; frac <= 0.65; frac += 0.1) {
    refBars.push(measureBarKickScore(duration * frac));
  }
  refBars.sort((a, b) => a - b);
  const refKickScore = refBars[Math.floor(refBars.length / 2)] || 0;
  if (refKickScore < 0.008) return introBeatSec;

  const maxSearchSec = Math.min(duration * 0.36, 36);
  const strongSingleThresh = refKickScore * 0.72;
  const steadyThresh = refKickScore * 0.56;
  const followThresh = refKickScore * 0.52;
  let k = Math.max(0, Math.ceil((introBeatSec - 0.05 - barOffsetSec) / barSec));
  while (true) {
    const tBar = barOffsetSec + k * barSec;
    if (tBar > maxSearchSec) break;
    const curScore = measureBarKickScore(tBar);
    const nextBarAvailable = tBar + barSec < duration - barSec;
    const nextScore = nextBarAvailable ? measureBarKickScore(tBar + barSec) : curScore;
    if (curScore >= strongSingleThresh || (curScore >= steadyThresh && nextScore >= followThresh)) {
      return Number(Math.max(0, tBar).toFixed(3));
    }
    k++;
  }
  return introBeatSec;
}

function detectOutroStartSample(
  buffer: PcmAudioLike,
  introSample: number,
  barOffsetSec: number,
  bpm: number
): number {
  const sr = buffer.sampleRate;
  const durationSamples = buffer.length;
  const beatPeriod = 60 / Math.max(55, Math.min(185, bpm || 100));
  const barSec = beatPeriod * 4;

  if (durationSamples < sr * 8) {
    return Math.max(introSample + 1, Math.round(durationSamples * 0.7));
  }

  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;

  const bodyStart = Math.round(durationSamples * 0.25);
  const bodyEnd = Math.round(durationSamples * 0.7);
  const step = Math.max(1, Math.floor((bodyEnd - bodyStart) / 6000));
  let bodySq = 0;
  let bodyCount = 0;
  for (let i = bodyStart; i < bodyEnd; i += step) {
    const s = 0.5 * (ch0[i] + ch1[i]);
    bodySq += s * s;
    bodyCount++;
  }
  const bodyRms = Math.sqrt(bodySq / Math.max(1, bodyCount));
  if (bodyRms < 0.005) {
    return Math.max(0, durationSamples - Math.round(sr * 12));
  }

  const winSamples = Math.max(256, Math.round(sr * 0.1));
  const minScanSample = Math.max(
    Math.round(durationSamples * 0.55),
    durationSamples - Math.round(sr * 40)
  );
  const grooveActiveThresh = Math.max(0.02, bodyRms * 0.44);

  let lastSolidGrooveEndSample = durationSamples;
  for (let pos = durationSamples - winSamples; pos >= minScanSample; pos -= winSamples) {
    let sq = 0;
    const stride = Math.max(1, Math.floor(winSamples / 64));
    let count = 0;
    for (let i = 0; i < winSamples; i += stride) {
      const s = 0.5 * (ch0[pos + i] + ch1[pos + i]);
      sq += s * s;
      count++;
    }
    const rms = Math.sqrt(sq / Math.max(1, count));
    if (rms >= grooveActiveThresh) {
      lastSolidGrooveEndSample = pos + winSamples;
      break;
    }
  }

  const durSec = durationSamples / sr;
  const leadSec =
    durSec < 45
      ? Math.max(5.0, Math.min(8.5, barSec * 2))
      : Math.max(11.0, Math.min(16.5, barSec * 4));
  const rawOutroSec = Math.max(
    introSample / sr + 4,
    Math.min(durSec - 4, lastSolidGrooveEndSample / sr - leadSec)
  );
  const k = Math.round((rawOutroSec - barOffsetSec) / barSec);
  const snappedSec = barOffsetSec + k * barSec;
  const idealSample = Math.round(snappedSec * sr);

  const minValid = Math.max(introSample + Math.round(sr * 4), Math.round(durationSamples * 0.58));
  const maxValid = Math.max(minValid, durationSamples - Math.round(sr * 4));
  return Math.max(minValid, Math.min(maxValid, idealSample));
}

function detectMusicalKey(buffer: PcmAudioLike): {
  detectedKey?: string;
  keyConfidence: number;
} {
  const sr = buffer.sampleRate;
  const duration = buffer.length / sr;
  if (duration < 6) return { detectedKey: undefined, keyConfidence: 0 };

  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;

  const decim = Math.max(1, Math.floor(sr / 4410));
  const effSr = sr / decim;
  const startSample = Math.round(buffer.length * 0.22);
  const endSample = Math.min(buffer.length, startSample + Math.round(sr * 18));
  const winN = 1024;
  const chroma = new Float64Array(12);

  const freqs: Array<{ pc: number; coeff: number }> = [];
  for (let midi = 48; midi <= 71; midi++) {
    const hz = 440 * Math.pow(2, (midi - 69) / 12);
    const omega = (2 * Math.PI * hz) / effSr;
    freqs.push({ pc: ((midi % 12) + 12) % 12, coeff: 2 * Math.cos(omega) });
  }

  const step = winN * decim;
  for (let pos = startSample; pos + step < endSample; pos += step * 2) {
    for (const { pc, coeff } of freqs) {
      let q1 = 0;
      let q2 = 0;
      for (let i = 0; i < winN; i++) {
        const idx = pos + i * decim;
        const s = 0.5 * (ch0[idx] + ch1[idx]);
        const q0 = coeff * q1 - q2 + s;
        q2 = q1;
        q1 = q0;
      }
      const power = Math.max(0, q1 * q1 + q2 * q2 - q1 * q2 * coeff);
      chroma[pc] += Math.sqrt(power);
    }
  }

  const sumChroma = chroma.reduce((a, b) => a + b, 0);
  if (sumChroma <= 1e-6) return { detectedKey: undefined, keyConfidence: 0 };

  const majorProf = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const minorProf = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
  const noteNames = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'G#', 'A', 'Bb', 'B'];

  const correlate = (prof: number[], root: number) => {
    let num = 0;
    for (let i = 0; i < 12; i++) {
      num += chroma[(i + root) % 12] * prof[i];
    }
    return num;
  };

  let bestKey = 'C';
  let bestCorr = -1;
  let secondCorr = -1;
  for (let root = 0; root < 12; root++) {
    const maj = correlate(majorProf, root);
    if (maj > bestCorr) {
      secondCorr = bestCorr;
      bestCorr = maj;
      bestKey = noteNames[root];
    } else if (maj > secondCorr) {
      secondCorr = maj;
    }
    const min = correlate(minorProf, root);
    if (min > bestCorr) {
      secondCorr = bestCorr;
      bestCorr = min;
      bestKey = `${noteNames[root]}m`;
    } else if (min > secondCorr) {
      secondCorr = min;
    }
  }

  const relMargin = bestCorr > 0 ? Math.max(0, (bestCorr - secondCorr) / bestCorr) : 0;
  const keyConfidence = Number(Math.max(0.15, Math.min(0.98, relMargin * 9.5)).toFixed(3));
  return { detectedKey: bestKey, keyConfidence };
}

function analyzeStructureAndVocals(
  buffer: PcmAudioLike,
  introBeatSec: number,
  barOffsetSec: number,
  bpm: number,
  gridConfidence = 0.75
): {
  frameStepSec: number;
  energyCurve: number[];
  bassCurve: number[];
  vocalCurve: number[];
  phrases: MusicalPhrase[];
  breaksSec: number[];
  dropsSec: number[];
  silences: Array<{ startSec: number; endSec: number }>;
  coroStartSec: number;
  coroMixOutSec: number;
  coroDropInSec: number;
  integratedRms: number;
  peakLevel: number;
  normGainDb: number;
} {
  const sr = buffer.sampleRate;
  const duration = buffer.length / sr;
  const beatPeriod = 60 / Math.max(55, Math.min(185, bpm || 100));
  const barSec = beatPeriod * 4;

  const snapToBar = (sec: number, minSec: number, maxSec: number) => {
    const clamped = Math.max(minSec, Math.min(maxSec, sec));
    const k = Math.round((clamped - barOffsetSec) / barSec);
    const barTime = barOffsetSec + k * barSec;
    return Number(Math.max(minSec, Math.min(maxSec, barTime)).toFixed(3));
  };

  const ch0 = buffer.getChannelData(0);
  const isStereo = buffer.numberOfChannels > 1;
  const ch1 = isStereo ? buffer.getChannelData(1) : ch0;

  const blockSec = 0.5;
  const blockSamples = Math.max(256, Math.round(sr * blockSec));
  const numBlocks = Math.max(1, Math.floor(buffer.length / blockSamples));

  const rmsRaw = new Float32Array(numBlocks);
  const lowRaw = new Float32Array(numBlocks);
  const vocalRaw = new Float32Array(numBlocks);

  const stride = Math.max(1, Math.floor(blockSamples / 160));
  const effSr = sr / stride;
  const lpLowA = Math.min(0.45, Math.max(0.015, (2 * Math.PI * 115) / effSr));
  const lpVocLoA = Math.min(0.65, Math.max(0.06, (2 * Math.PI * 620) / effSr));
  const lpVocHiA = Math.min(0.88, Math.max(0.18, (2 * Math.PI * 2600) / effSr));

  let lpLow1 = 0;
  let lpLow2 = 0;
  let lpM1 = 0;
  let lpM2 = 0;
  let lpS1 = 0;
  let lpS2 = 0;
  let maxRms = 0;
  let maxLow = 0;
  let peakLevel = 0;
  let activeSqSum = 0;
  let activeBlocks = 0;

  for (let b = 0; b < numBlocks; b++) {
    const base = b * blockSamples;
    let sqFull = 0;
    let sqLow = 0;
    let sqMidVoc = 0;
    let sqSideVoc = 0;
    let cnt = 0;

    for (let i = 0; i < blockSamples && base + i < buffer.length; i += stride) {
      const l = ch0[base + i];
      const r = ch1[base + i];
      const mid = 0.5 * (l + r);
      const side = 0.5 * (l - r);
      const absMax = Math.max(Math.abs(l), Math.abs(r));
      if (absMax > peakLevel) peakLevel = absMax;

      // 2-pole sub-bass filter prevents 330Hz+ vocal bleed into bass/break curves
      lpLow1 += lpLowA * (mid - lpLow1);
      lpLow2 += lpLowA * (lpLow1 - lpLow2);
      lpM1 += lpVocLoA * (mid - lpM1);
      lpM2 += lpVocHiA * (mid - lpM2);
      const midVoc = lpM2 - lpM1;

      lpS1 += lpVocLoA * (side - lpS1);
      lpS2 += lpVocHiA * (side - lpS2);
      const sideVoc = lpS2 - lpS1;

      sqFull += mid * mid;
      sqLow += lpLow2 * lpLow2;
      sqMidVoc += midVoc * midVoc;
      sqSideVoc += sideVoc * sideVoc;
      cnt++;
    }

    const rFull = Math.sqrt(sqFull / Math.max(1, cnt));
    const rLow = Math.sqrt(sqLow / Math.max(1, cnt));
    const rMidVoc = Math.sqrt(sqMidVoc / Math.max(1, cnt));
    const rSideVoc = Math.sqrt(sqSideVoc / Math.max(1, cnt));

    rmsRaw[b] = rFull;
    lowRaw[b] = rLow;
    if (rFull > maxRms) maxRms = rFull;
    if (rLow > maxLow) maxLow = rLow;
    if (rFull > 0.015) {
      activeSqSum += rFull * rFull;
      activeBlocks++;
    }

    // Center vocal formant concentration relative to stereo side energy & full energy
    const vocalShare = rFull > 0.008 ? rMidVoc / Math.max(1e-5, rFull) : 0;
    const centerDom = isStereo
      ? rMidVoc / Math.max(1e-5, rMidVoc + rSideVoc * 1.45)
      : Math.min(1, vocalShare * 1.15);
    // Gate out faint drum harmonic leak (< 0.14 ratio) so pure instrumentals stay low
    const gatedShare = Math.max(0, vocalShare - 0.12);
    const vocScore = Math.max(0, Math.min(1, gatedShare * 2.15 * (0.35 + centerDom * 0.8)));
    vocalRaw[b] = rFull > 0.015 ? vocScore : 0;
  }

  const integratedRms =
    activeBlocks > 0 ? Math.sqrt(activeSqSum / activeBlocks) : maxRms * 0.5;
  // Target balanced DJ club loudness RMS ~0.195 (~-14 dBFS equivalent) while respecting digital headroom
  let normGainDb = 0;
  if (integratedRms > 0.01) {
    const rawDb = 20 * Math.log10(0.195 / integratedRms);
    const maxSafeDb = peakLevel > 0.01 ? 20 * Math.log10(0.96 / peakLevel) : 6;
    normGainDb = Number(Math.max(-8, Math.min(5.5, maxSafeDb, rawDb)).toFixed(2));
  }

  const energyCurve = Array.from(rmsRaw, (v) =>
    Number((maxRms > 1e-4 ? Math.min(1, v / maxRms) : 0).toFixed(3))
  );
  const bassCurve = Array.from(lowRaw, (v) =>
    Number((maxLow > 1e-4 ? Math.min(1, v / maxLow) : 0).toFixed(3))
  );
  const vocalCurve = Array.from(vocalRaw, (v) => Number(Math.min(1, v).toFixed(3)));

  // Silences (>= 1.0s below -42dB or 4.5% peak RMS)
  const silences: Array<{ startSec: number; endSec: number }> = [];
  let silStart: number | null = null;
  for (let b = 0; b < numBlocks; b++) {
    const isSilent = energyCurve[b] < 0.045;
    if (isSilent && silStart === null) {
      silStart = b * blockSec;
    } else if (!isSilent && silStart !== null) {
      const endSec = b * blockSec;
      if (endSec - silStart >= 1.0) {
        silences.push({ startSec: Number(silStart.toFixed(2)), endSec: Number(endSec.toFixed(2)) });
      }
      silStart = null;
    }
  }
  if (silStart !== null && numBlocks * blockSec - silStart >= 1.0) {
    silences.push({
      startSec: Number(silStart.toFixed(2)),
      endSec: Number((numBlocks * blockSec).toFixed(2)),
    });
  }

  // Breaks & Drops detection
  const sortedBass = [...bassCurve].sort((a, b) => a - b);
  const medianBass = sortedBass[Math.floor(sortedBass.length * 0.55)] || 0.4;
  const breaksSec: number[] = [];
  let inBreakStart: number | null = null;
  for (let b = 2; b < numBlocks - 2; b++) {
    const t = b * blockSec;
    if (t < Math.max(4, introBeatSec + 2) || t > duration - 4) continue;
    const isLowBass = bassCurve[b] < Math.max(0.16, medianBass * 0.48);
    if (isLowBass && inBreakStart === null) {
      inBreakStart = t;
    } else if (!isLowBass && inBreakStart !== null) {
      if (t - inBreakStart >= 1.5) {
        breaksSec.push(snapToBar(inBreakStart, introBeatSec, duration - 3));
      }
      inBreakStart = null;
    }
  }

  const dropsSec: number[] = [];
  if (gridConfidence >= 0.22) {
    let kDropCand = Math.max(0, Math.ceil((introBeatSec - barOffsetSec) / barSec));
    let lastDropAdded = -999;
    while (true) {
      const tBar = barOffsetSec + kDropCand * barSec;
      if (tBar > duration - 4) break;
      if (tBar >= introBeatSec) {
        const bCenter = Math.round(tBar / blockSec);
        const win = Math.max(2, Math.min(6, Math.round(3 / blockSec)));
        let preE = 0;
        let preCnt = 0;
        for (let b = Math.max(0, bCenter - win); b < bCenter; b++) {
          preE += energyCurve[b] * 0.45 + bassCurve[b] * 0.55;
          preCnt++;
        }
        let postE = 0;
        let postBass = 0;
        let postCnt = 0;
        for (let b = bCenter; b < Math.min(numBlocks, bCenter + win); b++) {
          postE += energyCurve[b];
          postBass += bassCurve[b];
          postCnt++;
        }
        if (postCnt > 0) {
          const preAvg = preCnt > 0 ? preE / preCnt : 0;
          const postAvg = (postE / postCnt) * 0.45 + (postBass / postCnt) * 0.55;
          const jump = postAvg - preAvg;
          if (postAvg >= 0.56 && jump >= 0.16 && tBar - lastDropAdded >= Math.max(6, barSec * 2)) {
            dropsSec.push(Number(tBar.toFixed(3)));
            lastDropAdded = tBar;
          }
        }
      }
      kDropCand++;
    }
  }

  // Chorus / Drop-In / Mix-Out calculation (compatible & improved)
  if (duration < 14 || maxRms < 0.005 || numBlocks < 8) {
    const coroStartSec = snapToBar(
      duration * 0.42,
      Math.min(duration * 0.4, introBeatSec + 0.5),
      Math.max(introBeatSec + 1, duration - 4)
    );
    const coroMixOutSec = snapToBar(
      duration * 0.65,
      Math.min(duration * 0.55, introBeatSec + 1),
      Math.max(introBeatSec + 1.5, duration - 4)
    );
    return {
      frameStepSec: blockSec,
      energyCurve,
      bassCurve,
      vocalCurve,
      phrases: [
        {
          startSec: 0,
          endSec: Number(duration.toFixed(2)),
          energy: 0.7,
          vocalDensity: vocalCurve.reduce((a, b) => a + b, 0) / Math.max(1, vocalCurve.length),
          bassDensity: bassCurve.reduce((a, b) => a + b, 0) / Math.max(1, bassCurve.length),
          type: 'chorus',
        },
      ],
      breaksSec,
      dropsSec,
      silences,
      coroStartSec,
      coroMixOutSec,
      coroDropInSec: dropsSec[0] ?? introBeatSec,
      integratedRms,
      peakLevel,
      normGainDb,
    };
  }

  const smoothWin = Math.min(8, Math.max(3, Math.floor(numBlocks / 6)));
  const smoothCurve = new Float32Array(numBlocks);
  for (let b = 0; b < numBlocks; b++) {
    let sum = 0;
    let cnt = 0;
    const half = Math.floor(smoothWin / 2);
    for (let k = Math.max(0, b - half); k <= Math.min(numBlocks - 1, b + half); k++) {
      sum += rmsRaw[k];
      cnt++;
    }
    smoothCurve[b] = sum / Math.max(1, cnt);
  }

  const scoreExplosionAtBar = (tBar: number): number => {
    const bCenter = Math.round(tBar / blockSec);
    const preWin = Math.max(2, Math.min(8, Math.round(4 / blockSec)));
    const postWin = Math.max(2, Math.min(8, Math.round(4 / blockSec)));
    let preSum = 0;
    let preCnt = 0;
    for (let b = Math.max(0, bCenter - preWin); b < bCenter; b++) {
      preSum += rmsRaw[b] * 0.65 + lowRaw[b] * 0.6;
      preCnt++;
    }
    let postSum = 0;
    let postLowSum = 0;
    let postCnt = 0;
    for (let b = bCenter; b < Math.min(numBlocks, bCenter + postWin); b++) {
      postSum += rmsRaw[b];
      postLowSum += lowRaw[b];
      postCnt++;
    }
    if (postCnt === 0) return 0;
    const postEnergy = (postSum / postCnt) * 0.65 + (postLowSum / postCnt) * 0.6;
    const preEnergy = preCnt > 0 ? preSum / preCnt : 0;
    const jump = Math.max(0, postEnergy - preEnergy);
    return postEnergy * 0.58 + jump * 1.45;
  };

  const earlyMinSec = Math.max(introBeatSec, duration * 0.06);
  const earlyMaxSec = Math.max(earlyMinSec + 1, duration * 0.38);
  let coroDropInSec = introBeatSec;
  let bestDropScore = -1;
  let kDrop = Math.max(0, Math.ceil((earlyMinSec - 0.04 - barOffsetSec) / barSec));
  while (true) {
    const tBar = barOffsetSec + kDrop * barSec;
    if (tBar > earlyMaxSec) break;
    const score = scoreExplosionAtBar(tBar);
    if (score > bestDropScore) {
      bestDropScore = score;
      coroDropInSec = Number(tBar.toFixed(3));
    }
    kDrop++;
  }

  const minOutTailSec =
    duration < 45 ? Math.max(5.5, duration * 0.24) : Math.max(12.5, barSec * 4);
  const maxMixOutSec = Math.max(introBeatSec + 4, duration - minOutTailSec);
  const minMixOutSec = Math.min(
    maxMixOutSec,
    Math.max(introBeatSec + 2, duration * 0.48, coroDropInSec + barSec * 3)
  );

  const lateStartB = Math.max(0, Math.floor((minMixOutSec / duration) * numBlocks));
  const lateEndB = Math.min(
    numBlocks - 1,
    Math.floor((Math.max(minMixOutSec + 2, duration - 6) / duration) * numBlocks)
  );

  let peakLateB = lateStartB;
  let peakLateVal = -1;
  for (let b = lateStartB; b <= lateEndB; b++) {
    if (smoothCurve[b] >= peakLateVal) {
      peakLateVal = smoothCurve[b];
      peakLateB = b;
    }
  }

  const plateauThresh = peakLateVal * 0.78;
  let coroStartB = peakLateB;
  while (coroStartB > lateStartB && smoothCurve[coroStartB - 1] >= plateauThresh) {
    coroStartB--;
  }
  let rawCoroStartSec = coroStartB * blockSec;
  const bestLateStartBar = snapToBar(rawCoroStartSec, introBeatSec + 1, maxMixOutSec);
  let bestLateScore = -1;
  for (let offsetBars = -2; offsetBars <= 2; offsetBars++) {
    const cand = bestLateStartBar + offsetBars * barSec;
    if (cand >= Math.max(introBeatSec + 1, duration * 0.44) && cand <= maxMixOutSec) {
      const sc = scoreExplosionAtBar(cand);
      if (sc > bestLateScore) {
        bestLateScore = sc;
        rawCoroStartSec = cand;
      }
    }
  }

  const chorusHoldSec =
    duration < 45 ? Math.min(5, duration * 0.16) : Math.min(16, barSec * 4);
  let coroEndB = Math.min(numBlocks - 1, coroStartB + Math.round(chorusHoldSec / blockSec));
  while (
    coroEndB < lateEndB &&
    smoothCurve[coroEndB] >= peakLateVal * 0.74 &&
    (coroEndB - coroStartB) * blockSec < (duration < 45 ? 8 : 22)
  ) {
    coroEndB++;
  }

  const rawMixOutSec = Math.min(maxMixOutSec, Math.max(minMixOutSec, coroEndB * blockSec));
  const coroStartSec = snapToBar(rawCoroStartSec, introBeatSec + 1, maxMixOutSec);
  const phraseUnit = barSec * 2;
  const phraseSteps = Math.max(1, Math.round((rawMixOutSec - coroStartSec) / phraseUnit));
  const phrasedMixOut = coroStartSec + phraseSteps * phraseUnit;
  const coroMixOutSec =
    phrasedMixOut >= minMixOutSec && phrasedMixOut <= maxMixOutSec
      ? Number(phrasedMixOut.toFixed(3))
      : snapToBar(rawMixOutSec, minMixOutSec, maxMixOutSec);

  // Build musical phrase segments dynamically from bar-snapped novelty & energy shifts (never hardcoding 32 beats!)
  const phraseLenSec = Math.max(4, Math.min(24, barSec * (duration < 60 ? 2 : 4)));
  const phrases: MusicalPhrase[] = [];
  let pStart = 0;
  while (pStart < duration - 1.5) {
    const pEnd = Math.min(duration, pStart + phraseLenSec);
    const b0 = Math.max(0, Math.floor(pStart / blockSec));
    const b1 = Math.min(numBlocks - 1, Math.ceil(pEnd / blockSec));
    let sumE = 0;
    let sumV = 0;
    let sumB = 0;
    let cnt = 0;
    for (let b = b0; b <= b1; b++) {
      sumE += energyCurve[b];
      sumV += vocalCurve[b];
      sumB += bassCurve[b];
      cnt++;
    }
    const energy = cnt > 0 ? sumE / cnt : 0;
    const vocalDensity = cnt > 0 ? sumV / cnt : 0;
    const bassDensity = cnt > 0 ? sumB / cnt : 0;
    const frac = (pStart + pEnd) * 0.5 / Math.max(1, duration);

    let type: PhraseType = 'verse';
    if (frac < 0.16 && bassDensity < 0.55) {
      type = 'intro';
    } else if (frac > 0.82 && energy < 0.65) {
      type = 'outro';
    } else if (dropsSec.some((d) => d >= pStart - 1 && d <= pStart + 2.5)) {
      type = 'drop';
    } else if (bassDensity < 0.32 && energy < 0.5) {
      type = 'break';
    } else if (energy >= 0.72) {
      type = 'chorus';
    }

    phrases.push({
      startSec: Number(pStart.toFixed(2)),
      endSec: Number(pEnd.toFixed(2)),
      energy: Number(energy.toFixed(3)),
      vocalDensity: Number(vocalDensity.toFixed(3)),
      bassDensity: Number(bassDensity.toFixed(3)),
      type,
    });
    pStart = pEnd;
  }

  return {
    frameStepSec: blockSec,
    energyCurve,
    bassCurve,
    vocalCurve,
    phrases,
    breaksSec,
    dropsSec,
    silences,
    coroStartSec,
    coroMixOutSec,
    coroDropInSec,
    integratedRms,
    peakLevel,
    normGainDb,
  };
}

export function analyzeAudioBufferDsp(buffer: PcmAudioLike): AudioAnalysisSummary {
  const rawIntroSample = detectIntroStartSample(buffer);
  const {
    bpm: detectedBpm,
    bpmConfidence,
    isVariableTempo,
    bpmRange,
    segmentBpms,
  } = estimateBpmAndSegments(buffer, rawIntroSample);

  const {
    beatOffsetSec,
    barOffsetSec,
    snappedIntroSec,
    gridConfidence,
    beatTimestampsSec,
    downbeatTimestampsSec,
    grooveProfile,
  } = detectBeatGridAndTrack(buffer, rawIntroSample, detectedBpm, segmentBpms, isVariableTempo);

  const snappedIntroSample = Math.min(
    Math.max(0, buffer.length - 1),
    Math.round(snappedIntroSec * buffer.sampleRate)
  );

  const autoBeats = detectBestLoopBeats(buffer, snappedIntroSample, detectedBpm);
  const mixInCueSec = detectMixInCueSec(buffer, snappedIntroSec, barOffsetSec, detectedBpm);
  const outroSample = detectOutroStartSample(buffer, snappedIntroSample, barOffsetSec, detectedBpm);
  const structure = analyzeStructureAndVocals(
    buffer,
    snappedIntroSec,
    barOffsetSec,
    detectedBpm,
    gridConfidence
  );
  const { detectedKey, keyConfidence } = detectMusicalKey(buffer);

  return {
    introStartSec: snappedIntroSec,
    mixInCueSec,
    outroStartSec: Number((outroSample / buffer.sampleRate).toFixed(3)),
    beatOffsetSec,
    barOffsetSec,
    coroStartSec: structure.coroStartSec,
    coroMixOutSec: structure.coroMixOutSec,
    coroDropInSec: structure.coroDropInSec,
    detectedBpm,
    detectedKey,
    autoBeats,
    bpmConfidence,
    gridConfidence,
    keyConfidence,
    isVariableTempo,
    bpmRange,
    segmentBpms,
    beatTimestampsSec,
    downbeatTimestampsSec,
    grooveProfile,
    integratedRms: structure.integratedRms,
    peakLevel: structure.peakLevel,
    normGainDb: structure.normGainDb,
    frameStepSec: structure.frameStepSec,
    energyCurve: structure.energyCurve,
    bassCurve: structure.bassCurve,
    vocalCurve: structure.vocalCurve,
    phrases: structure.phrases,
    breaksSec: structure.breaksSec,
    dropsSec: structure.dropsSec,
    silences: structure.silences,
  };
}
