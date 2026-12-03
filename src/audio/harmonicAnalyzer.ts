import { evaluateHarmonicCompatibility, toCamelotCode } from '../utils/musicalNotes';
import { PcmAudioLike } from './types';

export interface HarmonicAnalysisResult {
  detectedKey?: string;
  camelotCode?: string;
  keyConfidence: number;
}

/**
 * HarmonicAnalyzer:
 * - Multi-window Goertzel chroma across C3..B4 (24 semitones)
 * - Krumhansl-Schmuckler major/minor template correlation
 * - Camelot wheel key mapping and compatibility scoring
 */
export function detectMusicalKey(buffer: PcmAudioLike): HarmonicAnalysisResult {
  const sr = Math.max(8000, buffer.sampleRate || 44100);
  const duration = buffer.length / sr;
  if (duration < 6) return { detectedKey: undefined, camelotCode: undefined, keyConfidence: 0 };

  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;

  const decim = Math.max(1, Math.floor(sr / 4410));
  const effSr = sr / decim;
  const startSample = Math.round(buffer.length * 0.22);
  const endSample = Math.min(buffer.length, startSample + Math.round(sr * 20));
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
  if (sumChroma <= 1e-6) {
    return { detectedKey: undefined, camelotCode: undefined, keyConfidence: 0 };
  }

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
  return {
    detectedKey: bestKey,
    camelotCode: toCamelotCode(bestKey),
    keyConfidence,
  };
}

export const HarmonicAnalyzer = {
  analyze: detectMusicalKey,
  evaluateCompatibility: evaluateHarmonicCompatibility,
  toCamelotCode,
};
