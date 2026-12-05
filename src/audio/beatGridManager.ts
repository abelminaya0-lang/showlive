import { GrooveProfile, PcmAudioLike } from './types';

export interface BeatGridResult {
  beatOffsetSec: number;
  barOffsetSec: number;
  snappedIntroSec: number;
  gridConfidence: number;
  beatTimestampsSec: number[];
  downbeatTimestampsSec: number[];
  grooveProfile: GrooveProfile;
  autoBeats: 4 | 8;
}

export function detectBestLoopBeats(buffer: PcmAudioLike, startSample: number, bpm: number): 4 | 8 {
  const sr = Math.max(8000, buffer.sampleRate || 44100);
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

/**
 * BeatGridManager:
 * - 64-bin phase histogram locking exact beat grid phase (`beatOffsetSec`)
 * - 4-beat compás downbeat classifier (`barOffsetSec`)
 * - 16th-note percussion/kick/bass GrooveProfile classification (`four-on-floor`, `dembow`, `latin-perc`, `halftime-urban`, `free-melodic`)
 * - Sample/segment-aware `beatTimestampsSec` & `downbeatTimestampsSec` generation supporting variable tempo
 */
export function buildBeatGrid(
  buffer: PcmAudioLike,
  introSample: number,
  bpm: number,
  segmentBpms: Array<{ timeSec: number; bpm: number; clarity: number }>,
  isVariableTempo = false
): BeatGridResult {
  const sr = Math.max(8000, buffer.sampleRate || 44100);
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
      autoBeats: 4,
    };
  }

  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;

  const hopSamples = Math.max(32, Math.round(sr * 0.005));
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
      autoBeats: 4,
    };
  }

  const lpAlpha = Math.min(0.95, Math.max(0.01, (2 * Math.PI * 145) / sr));
  const midAlpha = Math.min(0.95, Math.max(0.02, (2 * Math.PI * 1800) / sr));
  const envAlpha = Math.min(0.45, Math.max(0.001, (2 * Math.PI * 14) / sr));
  let lpState = 0;
  let midState = 0;
  let eLow1 = 0;
  let eLow2 = 0;
  let eMid1 = 0;
  let eMid2 = 0;
  let eHigh1 = 0;
  let eHigh2 = 0;
  let eFull1 = 0;
  let eFull2 = 0;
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
    let cnt = 0;
    for (let i = 0; i < hopSamples && base + i < buffer.length; i++) {
      const s = 0.5 * (ch0[base + i] + ch1[base + i]);
      lpState += lpAlpha * (s - lpState);
      midState += midAlpha * (s - midState);
      const midBand = midState - lpState;
      const highBand = s - midState;

      eLow1 += envAlpha * (lpState * lpState - eLow1);
      eLow2 += envAlpha * (eLow1 - eLow2);
      eMid1 += envAlpha * (midBand * midBand - eMid1);
      eMid2 += envAlpha * (eMid1 - eMid2);
      eHigh1 += envAlpha * (highBand * highBand - eHigh1);
      eHigh2 += envAlpha * (eHigh1 - eHigh2);
      eFull1 += envAlpha * (s * s - eFull1);
      eFull2 += envAlpha * (eFull1 - eFull2);

      sumLow += Math.max(0, eLow2);
      sumMid += Math.max(0, eMid2);
      sumHigh += Math.max(0, eHigh2);
      sumFull += Math.max(0, eFull2);
      cnt++;
    }
    const denom = Math.max(1, cnt);
    const lowRms = Math.sqrt(sumLow / denom);
    const midRms = Math.sqrt(sumMid / denom);
    const highRms = Math.sqrt(sumHigh / denom);
    const fullRms = Math.sqrt(sumFull / denom);
    const onset =
      f === startFrame
        ? 0
        : Math.max(0, lowRms - prevLow) * 0.68 + Math.max(0, fullRms - prevFull) * 0.32;
    const mOnset = f === startFrame ? 0 : Math.max(0, midRms - prevMid);
    const hOnset = f === startFrame ? 0 : Math.max(0, highRms - prevHigh);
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

  const beatPos = (arr: number[], mod4: number) =>
    (arr[mod4] + arr[4 + mod4] + arr[8 + mod4] + arr[12 + mod4]) * 0.25;

  const kickOnBeat = beatPos(nKick, 0);
  const kickBetween = (beatPos(nKick, 1) + beatPos(nKick, 2) + beatPos(nKick, 3)) / 3;
  const kickOnBeat02 = (nKick[0] + nKick[8]) * 0.5;
  const kickOnBeat13 = (nKick[4] + nKick[12]) * 0.5;
  const kickEvenness =
    Math.min(kickOnBeat02, kickOnBeat13) / Math.max(0.05, Math.max(kickOnBeat02, kickOnBeat13));

  const midBeat = beatPos(nMid, 0);
  const midDembowA = beatPos(nMid, 3);

  const bassOnBeat = beatPos(nBass, 0);
  const bassOffBeat = Math.max(beatPos(nBass, 2), beatPos(nBass, 3));
  const offbeatBassRatio = bassOffBeat / Math.max(0.08, bassOnBeat);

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

  const snappedIntroSample = Math.min(
    Math.max(0, buffer.length - 1),
    Math.round(snappedIntroSec * sr)
  );
  const autoBeats = detectBestLoopBeats(buffer, snappedIntroSample, bpm);

  return {
    beatOffsetSec,
    barOffsetSec,
    snappedIntroSec: Number(snappedIntroSec.toFixed(3)),
    gridConfidence,
    beatTimestampsSec,
    downbeatTimestampsSec,
    grooveProfile,
    autoBeats,
  };
}

export const BeatGridManager = {
  build: buildBeatGrid,
  detectBestLoopBeats,
};
