import { MusicalPhrase, PcmAudioLike, PhraseType } from './types';

export interface PhraseAnalysisResult {
  phrases: MusicalPhrase[];
  mixInCueSec: number;
  outroStartSec: number;
  coroStartSec: number;
  coroMixOutSec: number;
  coroDropInSec: number;
  structureConfidence: number;
}

function detectMixInCueSec(
  buffer: PcmAudioLike,
  introBeatSec: number,
  barOffsetSec: number,
  bpm: number
): number {
  const sr = Math.max(8000, buffer.sampleRate || 44100);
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

function detectOutroStartSec(
  buffer: PcmAudioLike,
  introBeatSec: number,
  barOffsetSec: number,
  bpm: number
): number {
  const sr = Math.max(8000, buffer.sampleRate || 44100);
  const durationSamples = buffer.length;
  const durSec = durationSamples / sr;
  const introSample = Math.round(introBeatSec * sr);
  const beatPeriod = 60 / Math.max(55, Math.min(185, bpm || 100));
  const barSec = beatPeriod * 4;

  if (durationSamples < sr * 8) {
    return Number(Math.max(introBeatSec + 1, durSec * 0.7).toFixed(3));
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
    return Number(Math.max(0, durSec - 12).toFixed(3));
  }

  const winSamples = Math.max(256, Math.round(sr * 0.1));
  const minScanSample = Math.max(
    Math.round(durationSamples * 0.55),
    durationSamples - Math.round(sr * 42)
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

  const leadSec =
    durSec < 45
      ? Math.max(5.0, Math.min(8.5, barSec * 2))
      : Math.max(11.0, Math.min(18.0, barSec * 4));
  const rawOutroSec = Math.max(
    introBeatSec + 4,
    Math.min(durSec - 4, lastSolidGrooveEndSample / sr - leadSec)
  );
  const k = Math.round((rawOutroSec - barOffsetSec) / barSec);
  const snappedSec = barOffsetSec + k * barSec;
  const minValid = Math.max(introBeatSec + 4, durSec * 0.58);
  const maxValid = Math.max(minValid, durSec - 4);
  return Number(Math.max(minValid, Math.min(maxValid, snappedSec)).toFixed(3));
}

/**
 * PhraseAnalyzer:
 * - Adaptive novelty-driven structural segmentation (supports 2/4/8/16 bar phrases, never forces fixed 32-beat boxes)
 * - Classifies intro, verse, chorus, bridge, break, drop, instrumental, and outro sections with confidence
 * - Extracts musical Mix-In Beat-1 Cue, Chorus Start/Mix-Out, Early Drop-In, and Outro Start cues
 */
export function analyzeMusicalPhrases(options: {
  buffer: PcmAudioLike;
  introBeatSec: number;
  barOffsetSec: number;
  bpm: number;
  gridConfidence: number;
  energyCurve: number[];
  bassCurve: number[];
  vocalCurve: number[];
  percussionCurve: number[];
  breaksSec: number[];
  dropsSec: number[];
  frameStepSec: number;
}): PhraseAnalysisResult {
  const {
    buffer,
    introBeatSec,
    barOffsetSec,
    bpm,
    gridConfidence,
    energyCurve,
    bassCurve,
    vocalCurve,
    percussionCurve,
    breaksSec,
    dropsSec,
    frameStepSec,
  } = options;

  const sr = Math.max(8000, buffer.sampleRate || 44100);
  const duration = buffer.length / sr;
  const beatPeriod = 60 / Math.max(55, Math.min(185, bpm || 100));
  const barSec = beatPeriod * 4;
  const blockSec = frameStepSec || 0.5;
  const numBlocks = energyCurve.length;

  const snapToBar = (sec: number, minSec: number, maxSec: number) => {
    const clamped = Math.max(minSec, Math.min(maxSec, sec));
    const k = Math.round((clamped - barOffsetSec) / barSec);
    const barTime = barOffsetSec + k * barSec;
    return Number(Math.max(minSec, Math.min(maxSec, barTime)).toFixed(3));
  };

  const mixInCueSec = detectMixInCueSec(buffer, introBeatSec, barOffsetSec, bpm);
  const outroStartSec = detectOutroStartSec(buffer, introBeatSec, barOffsetSec, bpm);

  if (duration < 14 || numBlocks < 8) {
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
      phrases: [
        {
          startSec: 0,
          endSec: Number(duration.toFixed(2)),
          energy: 0.7,
          vocalDensity: vocalCurve.reduce((a, b) => a + b, 0) / Math.max(1, vocalCurve.length),
          bassDensity: bassCurve.reduce((a, b) => a + b, 0) / Math.max(1, bassCurve.length),
          percussionDensity:
            percussionCurve.reduce((a, b) => a + b, 0) / Math.max(1, percussionCurve.length),
          confidence: gridConfidence,
          beatsCount: Math.max(4, Math.round(duration / beatPeriod)),
          barsCount: Math.max(1, Math.round(duration / barSec)),
          type: 'chorus',
        },
      ],
      mixInCueSec,
      outroStartSec,
      coroStartSec,
      coroMixOutSec,
      coroDropInSec: dropsSec[0] ?? introBeatSec,
      structureConfidence: Number(Math.max(0.25, gridConfidence * 0.75).toFixed(3)),
    };
  }

  // Build 4-second smoothed energy plateau curve
  const smoothWin = Math.min(8, Math.max(3, Math.floor(numBlocks / 6)));
  const smoothCurve = new Float32Array(numBlocks);
  for (let b = 0; b < numBlocks; b++) {
    let sum = 0;
    let cnt = 0;
    const half = Math.floor(smoothWin / 2);
    for (let k = Math.max(0, b - half); k <= Math.min(numBlocks - 1, b + half); k++) {
      sum += energyCurve[k];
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
      preSum += energyCurve[b] * 0.65 + bassCurve[b] * 0.6;
      preCnt++;
    }
    let postSum = 0;
    let postLowSum = 0;
    let postCnt = 0;
    for (let b = bCenter; b < Math.min(numBlocks, bCenter + postWin); b++) {
      postSum += energyCurve[b];
      postLowSum += bassCurve[b];
      postCnt++;
    }
    if (postCnt === 0) return 0;
    const postEnergy = (postSum / postCnt) * 0.65 + (postLowSum / postCnt) * 0.6;
    const preEnergy = preCnt > 0 ? preSum / preCnt : 0;
    const jump = Math.max(0, postEnergy - preEnergy);
    return postEnergy * 0.58 + jump * 1.45;
  };

  // Early drop/chorus entry in first 6%..38%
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
    duration < 45 ? Math.min(5, duration * 0.16) : Math.min(18, barSec * 4);
  let coroEndB = Math.min(numBlocks - 1, coroStartB + Math.round(chorusHoldSec / blockSec));
  while (
    coroEndB < lateEndB &&
    smoothCurve[coroEndB] >= peakLateVal * 0.74 &&
    (coroEndB - coroStartB) * blockSec < (duration < 45 ? 8 : 24)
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

  // Novelty-based variable-length musical phrase boundary detection (2, 4, or 8 bars per phrase!)
  const phraseBoundaries: number[] = [0];
  const twoBarSec = barSec * 2;
  let curT = Math.max(twoBarSec, barOffsetSec + Math.ceil((introBeatSec + 0.1 - barOffsetSec) / barSec) * barSec);
  let barsSinceBoundary = Math.max(1, Math.round(curT / barSec));

  while (curT < duration - barSec * 1.5) {
    const bCenter = Math.round(curT / blockSec);
    const pre0 = Math.max(0, bCenter - Math.round(twoBarSec / blockSec));
    const post1 = Math.min(numBlocks - 1, bCenter + Math.round(twoBarSec / blockSec));
    let preE = 0;
    let preB = 0;
    let preV = 0;
    let preC = 0;
    for (let b = pre0; b < bCenter; b++) {
      preE += energyCurve[b];
      preB += bassCurve[b];
      preV += vocalCurve[b];
      preC++;
    }
    let postE = 0;
    let postB = 0;
    let postV = 0;
    let postC = 0;
    for (let b = bCenter; b <= post1; b++) {
      postE += energyCurve[b];
      postB += bassCurve[b];
      postV += vocalCurve[b];
      postC++;
    }
    const deltaE = preC > 0 && postC > 0 ? Math.abs(postE / postC - preE / preC) : 0;
    const deltaB = preC > 0 && postC > 0 ? Math.abs(postB / postC - preB / preC) : 0;
    const deltaV = preC > 0 && postC > 0 ? Math.abs(postV / postC - preV / preC) : 0;
    const novelty = deltaE * 0.45 + deltaB * 0.35 + deltaV * 0.35;

    const nearBreakOrDrop =
      breaksSec.some((s) => Math.abs(s - curT) <= barSec * 0.75) ||
      dropsSec.some((s) => Math.abs(s - curT) <= barSec * 0.75);

    if (
      barsSinceBoundary >= 8 ||
      (barsSinceBoundary >= 4 && (novelty >= 0.22 || nearBreakOrDrop)) ||
      (barsSinceBoundary >= 2 && (novelty >= 0.36 || nearBreakOrDrop))
    ) {
      phraseBoundaries.push(Number(curT.toFixed(2)));
      barsSinceBoundary = 0;
    }
    curT += barSec;
    barsSinceBoundary += 1;
  }
  if (duration - phraseBoundaries[phraseBoundaries.length - 1] >= 1.5) {
    phraseBoundaries.push(Number(duration.toFixed(2)));
  } else {
    phraseBoundaries[phraseBoundaries.length - 1] = Number(duration.toFixed(2));
  }

  const phrases: MusicalPhrase[] = [];
  let maxEnergyDiff = 0;
  for (let i = 0; i < phraseBoundaries.length - 1; i++) {
    const pStart = phraseBoundaries[i];
    const pEnd = phraseBoundaries[i + 1];
    if (pEnd - pStart < 1) continue;
    const b0 = Math.max(0, Math.floor(pStart / blockSec));
    const b1 = Math.min(numBlocks - 1, Math.ceil(pEnd / blockSec));
    let sumE = 0;
    let sumV = 0;
    let sumB = 0;
    let sumP = 0;
    let cnt = 0;
    for (let b = b0; b <= b1; b++) {
      sumE += energyCurve[b];
      sumV += vocalCurve[b];
      sumB += bassCurve[b];
      sumP += percussionCurve[b] ?? 0.5;
      cnt++;
    }
    const energy = cnt > 0 ? sumE / cnt : 0;
    const vocalDensity = cnt > 0 ? sumV / cnt : 0;
    const bassDensity = cnt > 0 ? sumB / cnt : 0;
    const percussionDensity = cnt > 0 ? sumP / cnt : 0.5;
    const frac = ((pStart + pEnd) * 0.5) / Math.max(1, duration);
    const barsCount = Math.max(1, Math.round((pEnd - pStart) / barSec));
    const beatsCount = barsCount * 4;

    if (i > 0) {
      maxEnergyDiff = Math.max(maxEnergyDiff, Math.abs(energy - phrases[phrases.length - 1].energy));
    }

    let type: PhraseType = 'verse';
    if (pEnd <= mixInCueSec + barSec * 0.5 && frac < 0.2 && bassDensity < 0.6) {
      type = 'intro';
    } else if (pStart >= outroStartSec - 0.5 || (frac > 0.84 && energy < 0.66)) {
      type = 'outro';
    } else if (dropsSec.some((d) => d >= pStart - 1 && d <= pStart + 2.5)) {
      type = 'drop';
    } else if (bassDensity < 0.32 && energy < 0.52) {
      type = 'break';
    } else if (energy >= 0.72 && bassDensity >= 0.48) {
      type = 'chorus';
    } else if (vocalDensity < 0.2 && percussionDensity >= 0.35 && frac > 0.15 && frac < 0.85) {
      type = 'instrumental';
    } else if (frac > 0.52 && frac < 0.78 && energy < 0.62 && vocalDensity < 0.45) {
      type = 'bridge';
    }

    phrases.push({
      startSec: Number(pStart.toFixed(2)),
      endSec: Number(pEnd.toFixed(2)),
      energy: Number(energy.toFixed(3)),
      vocalDensity: Number(vocalDensity.toFixed(3)),
      bassDensity: Number(bassDensity.toFixed(3)),
      percussionDensity: Number(percussionDensity.toFixed(3)),
      confidence: Number(Math.max(0.25, Math.min(0.98, gridConfidence * 0.8 + 0.18)).toFixed(3)),
      beatsCount,
      barsCount,
      type,
    });
  }

  const structureConfidence = Number(
    Math.max(0.25, Math.min(0.98, gridConfidence * 0.65 + Math.min(0.35, maxEnergyDiff * 0.9))).toFixed(3)
  );

  return {
    phrases,
    mixInCueSec,
    outroStartSec,
    coroStartSec,
    coroMixOutSec,
    coroDropInSec,
    structureConfidence,
  };
}

export const PhraseAnalyzer = {
  analyze: analyzeMusicalPhrases,
  detectMixInCueSec,
  detectOutroStartSec,
};
