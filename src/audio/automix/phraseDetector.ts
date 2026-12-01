import {
  HotCueMarker,
  PhraseMarker,
  TrackSectionKind,
  TrackSectionSegment,
} from '../../types/showlive';
import { AudioBufferLike, clamp, round3 } from './dspTypes';
import { getWindowVocalActivity } from './vocalDetector';

export interface PhraseAndCueAnalysis {
  energyCurve: number[];
  perceivedLoudnessLufs: number;
  autoGainDb: number;
  sections: TrackSectionSegment[];
  phrases: PhraseMarker[];
  introStartSec: number;
  mixInCueSec: number;
  mixOutCueSec: number;
  outroStartSec: number;
  coroStartSec: number;
  coroMixOutSec: number;
  coroDropInSec: number;
  loopStartSec: number;
  loopBeats: 4 | 8;
  hotCues: HotCueMarker[];
}

export function analyzePhrasesAndMixPoints(
  buffer: AudioBufferLike,
  params: {
    bpm: number;
    beatOffsetSec: number;
    barOffsetSec: number;
    snappedIntroSec: number;
    vocalTimeline: number[];
  }
): PhraseAndCueAnalysis {
  const sr = buffer.sampleRate;
  const duration = buffer.length / sr;
  const safeBpm = clamp(params.bpm || 100, 55, 205);
  const beatPeriod = 60 / safeBpm;
  const barSec = beatPeriod * 4;
  const { barOffsetSec, snappedIntroSec, vocalTimeline } = params;

  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;

  const blockSec = 0.5;
  const blockSamples = Math.max(256, Math.round(sr * blockSec));
  const numBlocks = Math.max(1, Math.floor(buffer.length / blockSamples));

  const rmsCurve = new Float32Array(numBlocks);
  const lowRmsCurve = new Float32Array(numBlocks);
  const stride = Math.max(1, Math.floor(blockSamples / 128));
  const lpAlpha = clamp((2 * Math.PI * 165) / (sr / stride), 0.02, 0.45);
  let lpState = 0;
  let maxRms = 0;
  let bodySqSum = 0;
  let bodyCnt = 0;

  for (let b = 0; b < numBlocks; b++) {
    const base = b * blockSamples;
    let sq = 0;
    let lowSq = 0;
    let cnt = 0;
    for (let i = 0; i < blockSamples && base + i < buffer.length; i += stride) {
      const s = 0.5 * (ch0[base + i] + ch1[base + i]);
      lpState += lpAlpha * (s - lpState);
      sq += s * s;
      lowSq += lpState * lpState;
      cnt++;
    }
    const r = Math.sqrt(sq / Math.max(1, cnt));
    rmsCurve[b] = r;
    lowRmsCurve[b] = Math.sqrt(lowSq / Math.max(1, cnt));
    if (r > maxRms) maxRms = r;
    if (b >= Math.floor(numBlocks * 0.15) && b <= Math.ceil(numBlocks * 0.85) && r > 0.01) {
      bodySqSum += r * r;
      bodyCnt++;
    }
  }

  // Integrated perceived loudness estimate -> target -13.5 LUFS Club Master
  const bodyRms = Math.sqrt(bodySqSum / Math.max(1, bodyCnt)) || Math.max(0.05, maxRms * 0.5);
  const perceivedLoudnessLufs = Number(
    clamp(20 * Math.log10(Math.max(1e-4, bodyRms)) - 0.8, -32, -3).toFixed(1)
  );
  const autoGainDb = Number(clamp(-13.5 - perceivedLoudnessLufs, -9, 6).toFixed(1));

  const energyCurve: number[] = [];
  const normRef = Math.max(0.02, maxRms);
  for (let b = 0; b < numBlocks; b++) {
    energyCurve.push(Number(clamp(rmsCurve[b] / normRef, 0, 1).toFixed(3)));
  }

  const snapToBar = (sec: number, minSec: number, maxSec: number) => {
    const clamped = clamp(sec, minSec, maxSec);
    const k = Math.round((clamped - barOffsetSec) / barSec);
    const barTime = barOffsetSec + k * barSec;
    return round3(clamp(barTime, minSec, maxSec));
  };

  // Detect true active tail end (avoid dead trailing silence / reverb tails)
  const grooveActiveThresh = Math.max(0.02, bodyRms * 0.42);
  let lastSolidGrooveSec = duration;
  for (let b = numBlocks - 1; b >= Math.floor(numBlocks * 0.5); b--) {
    if (rmsCurve[b] >= grooveActiveThresh) {
      lastSolidGrooveSec = Math.min(duration, (b + 1) * blockSec);
      break;
    }
  }

  // Smoothed 4-second energy curve
  const smoothWin = Math.min(8, Math.max(3, Math.floor(numBlocks / 6)));
  const smoothCurve = new Float32Array(numBlocks);
  for (let b = 0; b < numBlocks; b++) {
    let sum = 0;
    let cnt = 0;
    const half = Math.floor(smoothWin / 2);
    for (let k = Math.max(0, b - half); k <= Math.min(numBlocks - 1, b + half); k++) {
      sum += rmsCurve[k];
      cnt++;
    }
    smoothCurve[b] = sum / Math.max(1, cnt);
  }

  // Smart MIX IN Cue: first Beat-1 compas where kick/bass locks in cleanly
  const lpKickAlpha = clamp((2 * Math.PI * 130) / (sr / Math.max(1, Math.floor(sr / 2200))), 0.02, 0.42);
  const kickStride = Math.max(1, Math.floor(sr / 2200));
  const measureBarKickScore = (barStartSec: number): number => {
    const startSample = Math.max(0, Math.round(barStartSec * sr));
    const windowSec = Math.max(0.4, barSec - 0.08);
    const lenSamples = Math.min(buffer.length - startSample, Math.round(windowSec * sr));
    if (lenSamples < kickStride * 16) return 0;
    let lp = 0;
    let sumSq = 0;
    let peakLow = 0;
    let count = 0;
    for (let i = 0; i < lenSamples; i += kickStride) {
      const s = 0.5 * (ch0[startSample + i] + ch1[startSample + i]);
      lp += lpKickAlpha * (s - lp);
      const absLp = Math.abs(lp);
      if (absLp > peakLow) peakLow = absLp;
      sumSq += lp * lp;
      count++;
    }
    return Math.sqrt(sumSq / Math.max(1, count)) * 0.6 + peakLow * 0.4;
  };

  let mixInCueSec = snappedIntroSec;
  if (duration >= barSec * 3) {
    const refBars: number[] = [];
    for (let frac = 0.25; frac <= 0.65; frac += 0.1) {
      refBars.push(measureBarKickScore(duration * frac));
    }
    refBars.sort((a, b) => a - b);
    const refKick = refBars[Math.floor(refBars.length / 2)] || 0;
    if (refKick >= 0.008) {
      const maxSearchSec = Math.min(duration * 0.36, 36);
      let k = Math.max(0, Math.ceil((snappedIntroSec - 0.05 - barOffsetSec) / barSec));
      while (true) {
        const tBar = barOffsetSec + k * barSec;
        if (tBar > maxSearchSec) break;
        const curScore = measureBarKickScore(tBar);
        const nextScore = tBar + barSec < duration - barSec ? measureBarKickScore(tBar + barSec) : curScore;
        if (curScore >= refKick * 0.72 || (curScore >= refKick * 0.56 && nextScore >= refKick * 0.52)) {
          mixInCueSec = round3(Math.max(0, tBar));
          break;
        }
        k++;
      }
    }
  }

  // Score chorus / drop explosion points
  const scoreExplosionAtBar = (tBar: number): number => {
    const bCenter = Math.round(tBar / blockSec);
    const preWin = Math.max(2, Math.min(8, Math.round(4 / blockSec)));
    const postWin = Math.max(2, Math.min(8, Math.round(4 / blockSec)));
    let preSum = 0;
    let preCnt = 0;
    for (let b = Math.max(0, bCenter - preWin); b < bCenter; b++) {
      preSum += rmsCurve[b] * 0.65 + lowRmsCurve[b] * 0.6;
      preCnt++;
    }
    let postSum = 0;
    let postLowSum = 0;
    let postCnt = 0;
    for (let b = bCenter; b < Math.min(numBlocks, bCenter + postWin); b++) {
      postSum += rmsCurve[b];
      postLowSum += lowRmsCurve[b];
      postCnt++;
    }
    if (postCnt === 0) return 0;
    const postEnergy = (postSum / postCnt) * 0.65 + (postLowSum / postCnt) * 0.6;
    const preEnergy = preCnt > 0 ? preSum / preCnt : 0;
    const jump = Math.max(0, postEnergy - preEnergy);
    return postEnergy * 0.58 + jump * 1.45;
  };

  let coroDropInSec = mixInCueSec;
  if (duration >= 14) {
    const earlyMinSec = Math.max(snappedIntroSec, duration * 0.06);
    const earlyMaxSec = Math.max(earlyMinSec + 1, duration * 0.38);
    let bestDropScore = -1;
    let kDrop = Math.max(0, Math.ceil((earlyMinSec - 0.04 - barOffsetSec) / barSec));
    while (true) {
      const tBar = barOffsetSec + kDrop * barSec;
      if (tBar > earlyMaxSec) break;
      const sc = scoreExplosionAtBar(tBar);
      if (sc > bestDropScore) {
        bestDropScore = sc;
        coroDropInSec = round3(tBar);
      }
      kDrop++;
    }
  }

  // Late Chorus plateau & Coro Mix Out
  const minOutTailSec =
    duration < 45 ? Math.max(5.0, duration * 0.24) : Math.max(12.0, barSec * 4);
  const maxMixOutCap = Math.max(snappedIntroSec + 4, lastSolidGrooveSec - minOutTailSec);
  const minMixOutFloor = Math.min(
    maxMixOutCap,
    Math.max(snappedIntroSec + 2, duration * 0.48, coroDropInSec + barSec * 2)
  );

  const lateStartB = clamp(Math.floor((minMixOutFloor / duration) * numBlocks), 0, numBlocks - 1);
  const lateEndB = clamp(
    Math.floor((Math.max(minMixOutFloor + 2, lastSolidGrooveSec - 5) / duration) * numBlocks),
    lateStartB,
    numBlocks - 1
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
  const coroStartSec = snapToBar(coroStartB * blockSec, snappedIntroSec + 1, maxMixOutCap);

  const chorusHoldSec = duration < 45 ? Math.min(5, duration * 0.16) : Math.min(16, barSec * 4);
  let coroEndB = Math.min(numBlocks - 1, coroStartB + Math.round(chorusHoldSec / blockSec));
  while (
    coroEndB < lateEndB &&
    smoothCurve[coroEndB] >= peakLateVal * 0.74 &&
    (coroEndB - coroStartB) * blockSec < (duration < 45 ? 8 : 22)
  ) {
    coroEndB++;
  }
  const rawMixOutSec = clamp(coroEndB * blockSec, minMixOutFloor, maxMixOutCap);
  const phraseUnit = barSec * 2;
  const phraseSteps = Math.max(1, Math.round((rawMixOutSec - coroStartSec) / phraseUnit));
  const phrasedMixOut = coroStartSec + phraseSteps * phraseUnit;
  const coroMixOutSec =
    phrasedMixOut >= minMixOutFloor && phrasedMixOut <= maxMixOutCap
      ? round3(phrasedMixOut)
      : snapToBar(rawMixOutSec, minMixOutFloor, maxMixOutCap);

  // Outro start (tail groove exit)
  const leadOutroSec =
    duration < 45 ? Math.max(5.0, Math.min(8.5, barSec * 2)) : Math.max(11.0, Math.min(16.5, barSec * 4));
  const outroStartSec = snapToBar(
    lastSolidGrooveSec - leadOutroSec,
    Math.max(snappedIntroSec + 4, duration * 0.56),
    Math.max(snappedIntroSec + 5, duration - 4)
  );

  // Smart Mix Out combines Outro & Chorus momentum avoiding long silences
  const mixOutCueSec = Math.min(maxMixOutCap, Math.max(coroMixOutSec, outroStartSec));

  // Best seamless 4- or 8-beat loop spot (intro groove or steady low-vocal instrumental bar)
  const loopBeats: 4 | 8 = safeBpm >= 112 ? 8 : 4;
  const loopStartSec = mixInCueSec;

  // Build structural sections & 4/8/16/32-bar Phrase Markers
  const sections: TrackSectionSegment[] = [];
  const phrases: PhraseMarker[] = [];
  const totalBars = Math.max(4, Math.floor((duration - barOffsetSec) / barSec));
  const phraseLen: 4 | 8 | 16 | 32 = totalBars >= 96 ? 16 : totalBars >= 32 ? 8 : 4;

  const classifyBarTime = (t: number, avgE: number, avgVoc: number): TrackSectionKind => {
    if (t < mixInCueSec - barSec * 0.5) return 'intro';
    if (t >= outroStartSec) return 'outro';
    if (Math.abs(t - coroDropInSec) < barSec * 2.5) return 'drop';
    if (avgE < 0.42 && avgVoc < 0.35) return 'break';
    if (avgE >= 0.72) return 'coro';
    if (avgVoc < 0.25 && avgE >= 0.42) return 'instrumental';
    return 'verse';
  };

  let curKind: TrackSectionKind | null = null;
  let curStartSec = 0;
  let curStartBar = 0;
  let curE = 0;
  let curVoc = 0;
  let curBass = 0;
  let curCnt = 0;

  for (let bar = 0; bar < totalBars; bar++) {
    const t = Math.max(0, barOffsetSec + bar * barSec);
    if (t >= duration - 0.3) break;
    const tEnd = Math.min(duration, t + barSec);
    const b0 = clamp(Math.floor(t / blockSec), 0, numBlocks - 1);
    const b1 = clamp(Math.floor(tEnd / blockSec), b0, numBlocks - 1);
    let eSum = 0;
    let lSum = 0;
    for (let b = b0; b <= b1; b++) {
      eSum += energyCurve[b];
      lSum += lowRmsCurve[b] / Math.max(0.01, rmsCurve[b] + 1e-4);
    }
    const avgE = eSum / Math.max(1, b1 - b0 + 1);
    const avgBass = clamp(lSum / Math.max(1, b1 - b0 + 1), 0, 1);
    const avgVoc = getWindowVocalActivity(vocalTimeline, t, tEnd, blockSec);
    const kind = classifyBarTime(t, avgE, avgVoc);

    if (bar % 4 === 0) {
      const pBars: 4 | 8 | 16 | 32 =
        bar % 32 === 0 ? 32 : bar % 16 === 0 ? 16 : bar % 8 === 0 ? 8 : 4;
      phrases.push({
        barIndex: bar,
        phraseBars: pBars,
        timeSec: round3(t),
        kind,
        energy: Number(avgE.toFixed(2)),
        hasVocals: avgVoc >= 0.36,
      });
    }

    if (curKind === null) {
      curKind = kind;
      curStartSec = t;
      curStartBar = bar;
    } else if (kind !== curKind && (bar - curStartBar >= Math.min(4, phraseLen) || kind === 'outro')) {
      sections.push({
        kind: curKind,
        startSec: round3(curStartSec),
        endSec: round3(t),
        energy: Number((curE / Math.max(1, curCnt)).toFixed(2)),
        vocalActivity: Number((curVoc / Math.max(1, curCnt)).toFixed(2)),
        bassWeight: Number((curBass / Math.max(1, curCnt)).toFixed(2)),
        startBar: curStartBar,
        endBar: bar,
      });
      curKind = kind;
      curStartSec = t;
      curStartBar = bar;
      curE = 0;
      curVoc = 0;
      curBass = 0;
      curCnt = 0;
    }

    curE += avgE;
    curVoc += avgVoc;
    curBass += avgBass;
    curCnt++;
  }

  if (curKind !== null && curCnt > 0) {
    sections.push({
      kind: curKind,
      startSec: round3(curStartSec),
      endSec: round3(duration),
      energy: Number((curE / curCnt).toFixed(2)),
      vocalActivity: Number((curVoc / curCnt).toFixed(2)),
      bassWeight: Number((curBass / curCnt).toFixed(2)),
      startBar: curStartBar,
      endBar: totalBars,
    });
  }

  const firstBreak = sections.find((s) => s.kind === 'break');
  const hotCues: HotCueMarker[] = [
    { label: 'Intro', timeSec: snappedIntroSec, kind: 'intro' },
    { label: 'Mix In', timeSec: mixInCueSec, kind: 'intro' },
    { label: 'Drop', timeSec: coroDropInSec, kind: 'drop' },
    { label: 'Coro', timeSec: coroStartSec, kind: 'coro' },
    ...(firstBreak ? [{ label: 'Break', timeSec: firstBreak.startSec, kind: 'break' as const }] : []),
    { label: 'Mix Out', timeSec: mixOutCueSec, kind: 'outro' },
  ];

  return {
    energyCurve,
    perceivedLoudnessLufs,
    autoGainDb,
    sections,
    phrases,
    introStartSec: snappedIntroSec,
    mixInCueSec,
    mixOutCueSec,
    outroStartSec,
    coroStartSec,
    coroMixOutSec,
    coroDropInSec,
    loopStartSec,
    loopBeats,
    hotCues,
  };
}
