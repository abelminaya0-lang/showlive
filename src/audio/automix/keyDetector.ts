import { toCamelotCode } from '../../utils/musicalNotes';
import { AudioBufferLike, clamp } from './dspTypes';

export interface KeyDetectionResult {
  musicalKey: string;
  camelotCode: string;
  keyConfidence: number; // 0..1
}

export function detectKeyFromPcm(buffer: AudioBufferLike): KeyDetectionResult {
  const sr = buffer.sampleRate;
  const duration = buffer.length / sr;
  if (duration < 4) {
    return { musicalKey: 'C', camelotCode: '8B', keyConfidence: 0.3 };
  }

  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;

  const decim = Math.max(1, Math.floor(sr / 4410));
  const effSr = sr / decim;
  const startSample = Math.round(buffer.length * 0.18);
  const endSample = Math.min(buffer.length, Math.round(buffer.length * 0.78));
  const winN = 1024;
  const chroma = new Float64Array(12);

  // Goertzel across C3 (130.81 Hz) .. B4 (987.77 Hz)
  const freqs: Array<{ pc: number; coeff: number }> = [];
  for (let midi = 48; midi <= 71; midi++) {
    const hz = 440 * Math.pow(2, (midi - 69) / 12);
    const omega = (2 * Math.PI * hz) / effSr;
    freqs.push({ pc: ((midi % 12) + 12) % 12, coeff: 2 * Math.cos(omega) });
  }

  const step = winN * decim;
  const maxWindows = 34;
  const strideWindows = Math.max(1, Math.floor((endSample - startSample) / (step * maxWindows)));

  for (let pos = startSample; pos + step < endSample; pos += step * strideWindows) {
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
    return { musicalKey: 'C', camelotCode: '8B', keyConfidence: 0.25 };
  }

  // Krumhansl-Schmuckler major & minor tonal profiles
  const majorProf = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const minorProf = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
  const noteNames = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'G#', 'A', 'Bb', 'B'];

  const correlate = (prof: number[], root: number) => {
    let num = 0;
    let pMean = 0;
    let cMean = 0;
    for (let i = 0; i < 12; i++) {
      pMean += prof[i];
      cMean += chroma[(i + root) % 12];
    }
    pMean /= 12;
    cMean /= 12;
    let pVar = 0;
    let cVar = 0;
    for (let i = 0; i < 12; i++) {
      const dp = prof[i] - pMean;
      const dc = chroma[(i + root) % 12] - cMean;
      num += dp * dc;
      pVar += dp * dp;
      cVar += dc * dc;
    }
    const denom = Math.sqrt(pVar * cVar);
    return denom > 1e-9 ? num / denom : 0;
  };

  let bestKey = 'C';
  let bestCorr = -Infinity;
  let secondCorr = -Infinity;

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

  const margin = Math.max(0, bestCorr - secondCorr);
  const keyConfidence = Number(clamp(0.42 + bestCorr * 0.4 + margin * 1.4, 0.25, 0.98).toFixed(2));

  return {
    musicalKey: bestKey,
    camelotCode: toCamelotCode(bestKey),
    keyConfidence,
  };
}
