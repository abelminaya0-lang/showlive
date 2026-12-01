import { TempoVariationPoint } from '../../types/showlive';
import { AudioBufferLike, clamp, round3, round4 } from './dspTypes';

export interface BeatgridResult {
  beatOffsetSec: number;
  barOffsetSec: number;
  snappedIntroSec: number;
  beatgridSec: number[];
  downbeatsSec: number[];
  barsTotal: number;
}

export function analyzeBeatgridFromPcm(
  buffer: AudioBufferLike,
  introSample: number,
  bpm: number,
  tempoVariations?: TempoVariationPoint[]
): BeatgridResult {
  const sr = buffer.sampleRate;
  const safeBpm = clamp(bpm || 100, 55, 205);
  const beatPeriod = 60 / safeBpm;
  const barPeriod = beatPeriod * 4;
  const introSec = Math.max(0, introSample / sr);
  const duration = buffer.length / sr;

  const buildFullGrid = (beatOffsetSec: number, barOffsetSec: number) => {
    const beatgridSec: number[] = [];
    const downbeatsSec: number[] = [];
    const downbeatPhaseTol = beatPeriod * 0.22;

    if (duration > 0.2) {
      let t = beatOffsetSec;
      // Optional gentle local-tempo interpolation if track has variable tempo drift
      const hasDrift = Boolean(tempoVariations && tempoVariations.length > 1);
      while (t < duration) {
        let localBeat = beatPeriod;
        if (hasDrift && tempoVariations) {
          let closest = tempoVariations[0];
          let minD = Math.abs(t - closest.timeSec);
          for (let i = 1; i < tempoVariations.length; i++) {
            const d = Math.abs(t - tempoVariations[i].timeSec);
            if (d < minD) {
              minD = d;
              closest = tempoVariations[i];
            }
          }
          if (Math.abs(closest.localBpm - safeBpm) <= 6) {
            localBeat = 60 / closest.localBpm;
          }
        }
        const tRounded = round3(t);
        beatgridSec.push(tRounded);
        const modBar = (((t - barOffsetSec) % barPeriod) + barPeriod) % barPeriod;
        if (modBar < downbeatPhaseTol || barPeriod - modBar < downbeatPhaseTol) {
          downbeatsSec.push(tRounded);
        }
        t += localBeat;
      }
    }
    return {
      beatgridSec,
      downbeatsSec,
      barsTotal: Math.max(1, downbeatsSec.length || Math.round(duration / barPeriod)),
    };
  };

  if (duration < beatPeriod * 2) {
    const beatOffsetSec = round4(introSec % beatPeriod);
    const barOffsetSec = round4(introSec % barPeriod);
    const grid = buildFullGrid(beatOffsetSec, barOffsetSec);
    return {
      beatOffsetSec,
      barOffsetSec,
      snappedIntroSec: round3(introSec),
      ...grid,
    };
  }

  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;

  const hopSamples = Math.max(32, Math.round(sr * 0.005)); // 5ms resolution
  const hopSec = hopSamples / sr;
  const scanStartSec = duration > 24 ? Math.max(0, Math.min(introSec, duration * 0.12)) : 0;
  const scanEndSec = duration > 50 ? Math.min(duration - 0.5, scanStartSec + 42) : duration;

  const startFrame = Math.floor((scanStartSec * sr) / hopSamples);
  const endFrame = Math.min(
    Math.floor(buffer.length / hopSamples),
    Math.floor((scanEndSec * sr) / hopSamples)
  );

  if (endFrame - startFrame < 40) {
    const beatOffsetSec = round4(introSec % beatPeriod);
    const barOffsetSec = round4(introSec % barPeriod);
    const grid = buildFullGrid(beatOffsetSec, barOffsetSec);
    return {
      beatOffsetSec,
      barOffsetSec,
      snappedIntroSec: round3(introSec),
      ...grid,
    };
  }

  const lpAlpha = clamp((2 * Math.PI * 145) / sr, 0.01, 0.95);
  let lpState = 0;
  let prevLow = 0;
  let prevFull = 0;

  const numBins = 64;
  const phaseHistogram = new Float32Array(numBins);
  const frameCount = endFrame - startFrame;
  const onsetCurve = new Float32Array(frameCount);
  const lowRmsCurve = new Float32Array(frameCount);

  for (let f = startFrame; f < endFrame; f++) {
    const base = f * hopSamples;
    let sumLow = 0;
    let sumFull = 0;
    for (let i = 0; i < hopSamples && base + i < buffer.length; i++) {
      const s = 0.5 * (ch0[base + i] + ch1[base + i]);
      lpState += lpAlpha * (s - lpState);
      sumLow += lpState * lpState;
      sumFull += s * s;
    }
    const lowRms = Math.sqrt(sumLow / hopSamples);
    const fullRms = Math.sqrt(sumFull / hopSamples);
    const onset =
      Math.max(0, lowRms - prevLow) * 0.68 + Math.max(0, fullRms - prevFull) * 0.32;
    prevLow = lowRms;
    prevFull = fullRms;

    const idx = f - startFrame;
    onsetCurve[idx] = onset;
    lowRmsCurve[idx] = lowRms;

    const t = f * hopSec;
    const phase = ((t % beatPeriod) + beatPeriod) % beatPeriod;
    const bin = Math.min(numBins - 1, Math.floor((phase / beatPeriod) * numBins));
    phaseHistogram[bin] += onset;
  }

  let bestBin = 0;
  let bestEnergy = -1;
  for (let b = 0; b < numBins; b++) {
    const prevB = (b - 1 + numBins) % numBins;
    const nextB = (b + 1) % numBins;
    const smoothed =
      phaseHistogram[prevB] * 0.25 + phaseHistogram[b] * 0.5 + phaseHistogram[nextB] * 0.25;
    if (smoothed > bestEnergy) {
      bestEnergy = smoothed;
      bestBin = b;
    }
  }

  const beatOffsetSec = round4(((bestBin + 0.5) / numBins) * beatPeriod);

  // Classify Beat 1 of the 4-beat compás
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

  const barOffsetSec = round4(
    (((beatOffsetSec + bestSlot * beatPeriod) % barPeriod) + barPeriod) % barPeriod
  );

  const barK = Math.ceil((introSec - 0.06 - barOffsetSec) / barPeriod);
  let snappedIntroSec = barOffsetSec + barK * barPeriod;
  if (snappedIntroSec < 0) snappedIntroSec += barPeriod;
  if (snappedIntroSec - introSec > beatPeriod * 1.6) {
    const beatK = Math.ceil((introSec - 0.04 - beatOffsetSec) / beatPeriod);
    snappedIntroSec = Math.max(0, beatOffsetSec + beatK * beatPeriod);
  }
  if (snappedIntroSec > duration - 1) snappedIntroSec = introSec;

  const grid = buildFullGrid(beatOffsetSec, barOffsetSec);

  return {
    beatOffsetSec,
    barOffsetSec,
    snappedIntroSec: round3(snappedIntroSec),
    ...grid,
  };
}
