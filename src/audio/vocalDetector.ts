import { PcmAudioLike } from './types';

export interface VocalAnalysisResult {
  frameStepSec: number;
  vocalCurve: number[];
  hasVocalIntro: boolean;
  introVocalScore: number;
  vocalPresenceRatio: number;
  avgVocalActivity: number;
}

/**
 * VocalDetector:
 * - Stereo Mid/Side center formant extraction (620 Hz – 2600 Hz) vs stereo side energy
 * - Gates percussive broadband clicks and steady instrumental resonance so pure drum/synth tracks read near 0
 * - Detects whether the track opens immediately with vocals (`hasVocalIntro`) so AutoMix avoids clashing two voices
 */
export function analyzeVocals(buffer: PcmAudioLike, introStartSec = 0): VocalAnalysisResult {
  const sr = Math.max(8000, buffer.sampleRate || 44100);
  const ch0 = buffer.getChannelData(0);
  const isStereo = buffer.numberOfChannels > 1;
  const ch1 = isStereo ? buffer.getChannelData(1) : ch0;

  const blockSec = 0.5;
  const blockSamples = Math.max(256, Math.round(sr * blockSec));
  const numBlocks = Math.max(1, Math.floor(buffer.length / blockSamples));

  const stride = Math.max(1, Math.floor(blockSamples / 160));
  const effSr = sr / stride;

  const lpVocLoA = Math.min(0.65, Math.max(0.06, (2 * Math.PI * 620) / effSr));
  const lpVocHiA = Math.min(0.88, Math.max(0.18, (2 * Math.PI * 2600) / effSr));
  // Sub-bass gate reference (<180Hz) to attenuate false kick overtones in 620Hz band
  const lpSubA = Math.min(0.45, Math.max(0.02, (2 * Math.PI * 180) / effSr));

  let lpM1 = 0;
  let lpM2 = 0;
  let lpS1 = 0;
  let lpS2 = 0;
  let lpSub = 0;

  const vocalRaw = new Float32Array(numBlocks);

  for (let b = 0; b < numBlocks; b++) {
    const base = b * blockSamples;
    let sqFull = 0;
    let sqMidVoc = 0;
    let sqSideVoc = 0;
    let sqSub = 0;
    let peakMidVoc = 0;
    let cnt = 0;

    for (let i = 0; i < blockSamples && base + i < buffer.length; i += stride) {
      const l = ch0[base + i];
      const r = ch1[base + i];
      const mid = 0.5 * (l + r);
      const side = 0.5 * (l - r);

      lpSub += lpSubA * (mid - lpSub);
      lpM1 += lpVocLoA * (mid - lpM1);
      lpM2 += lpVocHiA * (mid - lpM2);
      const midVoc = lpM2 - lpM1;

      lpS1 += lpVocLoA * (side - lpS1);
      lpS2 += lpVocHiA * (side - lpS2);
      const sideVoc = lpS2 - lpS1;

      const absMidVoc = Math.abs(midVoc);
      if (absMidVoc > peakMidVoc) peakMidVoc = absMidVoc;

      sqFull += mid * mid;
      sqSub += lpSub * lpSub;
      sqMidVoc += midVoc * midVoc;
      sqSideVoc += sideVoc * sideVoc;
      cnt++;
    }

    const rFull = Math.sqrt(sqFull / Math.max(1, cnt));
    const rSub = Math.sqrt(sqSub / Math.max(1, cnt));
    const rMidVoc = Math.sqrt(sqMidVoc / Math.max(1, cnt));
    const rSideVoc = Math.sqrt(sqSideVoc / Math.max(1, cnt));

    // Vocal timbre features: sustained envelope (moderate crest factor), strong 620-2600Hz ratio vs non-sub energy
    const nonSubEnergy = Math.max(1e-5, Math.sqrt(Math.max(0, rFull * rFull - 0.65 * rSub * rSub)));
    const vocalShare = rFull > 0.008 ? rMidVoc / nonSubEnergy : 0;
    const centerDom = isStereo
      ? rMidVoc / Math.max(1e-5, rMidVoc + rSideVoc * 1.45)
      : Math.min(1, vocalShare * 1.15);

    // Sharp transient snare/rimshot clicks have very high crest (> 5.5) relative to sung vocal phrases (~2.2..4.5)
    const vocCrest = rMidVoc > 1e-5 ? peakMidVoc / rMidVoc : 0;
    const percussiveDamping = vocCrest > 6.2 ? Math.max(0.45, 1 - (vocCrest - 6.2) * 0.12) : 1.0;

    const gatedShare = Math.max(0, vocalShare - 0.12);
    const vocScore = Math.max(
      0,
      Math.min(1, gatedShare * 2.1 * (0.35 + centerDom * 0.8) * percussiveDamping)
    );
    vocalRaw[b] = rFull > 0.015 ? vocScore : 0;
  }

  // Smooth over 1s (neighboring 0.5s bins) so vocal presence reflects real singing phrases rather than single snare hits
  const vocalCurve: number[] = [];
  let activeVocalBins = 0;
  let totalVoc = 0;
  for (let b = 0; b < numBlocks; b++) {
    const prev = vocalRaw[Math.max(0, b - 1)];
    const cur = vocalRaw[b];
    const next = vocalRaw[Math.min(numBlocks - 1, b + 1)];
    const smoothed = Number((prev * 0.25 + cur * 0.5 + next * 0.25).toFixed(3));
    vocalCurve.push(smoothed);
    if (smoothed >= 0.34) activeVocalBins++;
    totalVoc += smoothed;
  }

  // Evaluate opening 6s after introStartSec to flag direct vocal starts
  const startBin = Math.max(0, Math.floor(introStartSec / blockSec));
  const endBin = Math.min(numBlocks - 1, startBin + Math.round(6 / blockSec));
  let introSum = 0;
  let introPeak = 0;
  let introCnt = 0;
  for (let b = startBin; b <= endBin; b++) {
    const v = vocalCurve[b] ?? 0;
    introSum += v;
    if (v > introPeak) introPeak = v;
    introCnt++;
  }
  const introVocalScore = Number((introCnt > 0 ? introSum / introCnt : 0).toFixed(3));
  const hasVocalIntro = introVocalScore >= 0.32 || introPeak >= 0.45;

  return {
    frameStepSec: blockSec,
    vocalCurve,
    hasVocalIntro,
    introVocalScore,
    vocalPresenceRatio: Number((activeVocalBins / Math.max(1, numBlocks)).toFixed(3)),
    avgVocalActivity: Number((totalVoc / Math.max(1, numBlocks)).toFixed(3)),
  };
}

export const VocalDetector = {
  analyze: analyzeVocals,
};
