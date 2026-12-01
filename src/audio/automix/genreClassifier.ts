import { MusicalGenre } from '../../types/showlive';
import { AudioBufferLike, clamp } from './dspTypes';

export interface GenreEstimationResult {
  genre: MusicalGenre;
  genreLabel: string;
  energyScore: number; // 0..100
  bassWeight: number; // 0..1
  fourOnFloorScore: number; // 0..1
}

export const GENRE_LABELS: Record<MusicalGenre, string> = {
  reggaeton_clasico: 'Reguetón Clásico',
  reggaeton_moderno: 'Reguetón Moderno',
  salsa: 'Salsa',
  bachata: 'Bachata',
  cumbia: 'Cumbia',
  merengue: 'Merengue',
  electronic_house: 'Electrónica / House',
  hiphop: 'Hip-Hop',
  general: 'Urbano / Mix',
};

export function estimateGenreAndEnergyFromPcm(
  buffer: AudioBufferLike,
  bpm: number,
  barOffsetSec: number,
  vocalRatio: number,
  trackName?: string
): GenreEstimationResult {
  const sr = buffer.sampleRate;
  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;

  const startSample = Math.round(buffer.length * 0.22);
  const endSample = Math.min(buffer.length, startSample + Math.round(sr * 24));
  const stride = Math.max(1, Math.floor(sr / 4410));
  const effSr = sr / stride;

  const aBass = clamp((2 * Math.PI * 170) / effSr, 0.01, 0.85);
  const aHi = clamp((2 * Math.PI * 3800) / effSr, 0.05, 0.96);

  let lpBass = 0;
  let lpHi = 0;
  let fullSq = 0;
  let bassSq = 0;
  let hiSq = 0;
  let cnt = 0;

  for (let i = startSample; i < endSample; i += stride) {
    const s = 0.5 * (ch0[i] + ch1[i]);
    lpBass += aBass * (s - lpBass);
    lpHi += aHi * (s - lpHi);
    const highSig = s - lpHi;
    fullSq += s * s;
    bassSq += lpBass * lpBass;
    hiSq += highSig * highSig;
    cnt++;
  }

  const fullRms = Math.sqrt(fullSq / Math.max(1, cnt));
  const bassRms = Math.sqrt(bassSq / Math.max(1, cnt));
  const hiRms = Math.sqrt(hiSq / Math.max(1, cnt));
  const bassWeight = clamp(bassRms / (fullRms + 1e-6), 0, 1);
  const hiWeight = clamp(hiRms / (fullRms + 1e-6), 0, 1);

  // Measure kick regularity across 16th-note subdivisions inside first 8 analyzed bars
  const safeBpm = clamp(bpm || 100, 60, 200);
  const beatPeriod = 60 / safeBpm;
  const subStepSec = beatPeriod / 4; // 16th note
  const subWinSamples = Math.max(32, Math.round(sr * 0.035));
  const onBeatKick: number[] = [];
  const dembowKick: number[] = [];

  for (let b = 0; b < 16; b++) {
    const tBeat = Math.min(buffer.duration - 0.1, barOffsetSec + b * beatPeriod);
    if (tBeat < 0) continue;
    const sOn = Math.round(tBeat * sr);
    let eOn = 0;
    for (let j = 0; j < subWinSamples && sOn + j < buffer.length; j += 2) {
      const v = 0.5 * (ch0[sOn + j] + ch1[sOn + j]);
      eOn += v * v;
    }
    onBeatKick.push(Math.sqrt(eOn / Math.max(1, subWinSamples / 2)));

    // 3-3-2 Dembow offbeat kick hits on step 3 (+3/4 beat)
    const tDembow = Math.min(buffer.duration - 0.1, tBeat + subStepSec * 3);
    const sDb = Math.round(tDembow * sr);
    let eDb = 0;
    for (let j = 0; j < subWinSamples && sDb + j < buffer.length; j += 2) {
      const v = 0.5 * (ch0[sDb + j] + ch1[sDb + j]);
      eDb += v * v;
    }
    dembowKick.push(Math.sqrt(eDb / Math.max(1, subWinSamples / 2)));
  }

  const avgOn = onBeatKick.reduce((a, c) => a + c, 0) / Math.max(1, onBeatKick.length);
  const avgDb = dembowKick.reduce((a, c) => a + c, 0) / Math.max(1, dembowKick.length);
  const syncopationRatio = avgDb / (avgOn + 1e-6);

  // Four-on-the-floor consistency: low variance across consecutive quarter beats
  let onVar = 0;
  for (const v of onBeatKick) {
    onVar += (v - avgOn) * (v - avgOn);
  }
  const onCv = Math.sqrt(onVar / Math.max(1, onBeatKick.length)) / (avgOn + 1e-6);
  const fourOnFloorScore = Number(clamp(1 - onCv * 0.85, 0, 1).toFixed(2));

  // Perceived energy 0..100
  const energyScore = Math.round(
    clamp(fullRms * 165 + bassWeight * 24 + hiWeight * 22 + (safeBpm - 70) * 0.12, 18, 99)
  );

  // Keyword tie-breaker only from explicit track naming when audio spans overlapping BPM zones
  const lower = (trackName || '').toLowerCase();
  let hintGenre: MusicalGenre | null = null;
  if (/\b(old\s*school|clasic[oa]|200[0-9]|daddy\s*yankee|don\s*omar|hector|wisin)\b/i.test(lower)) {
    hintGenre = 'reggaeton_clasico';
  } else if (/\b(reggaet[oó]n|perreo|urbano|feid|karol|bad\s*bunny)\b/i.test(lower)) {
    hintGenre = 'reggaeton_moderno';
  } else if (/\b(salsa|timba|clave|sonero|fania|marc\s*anthony|grupo\s*niche)\b/i.test(lower)) {
    hintGenre = 'salsa';
  } else if (/\b(bachata|romeo|aventura|guira)\b/i.test(lower)) {
    hintGenre = 'bachata';
  } else if (/\b(cumbia|sonidera|villera|peruana|agua\s*marina|armonia\s*10)\b/i.test(lower)) {
    hintGenre = 'cumbia';
  } else if (/\b(merengue|mambo\s*tipico|olga|elvis\s*crespo)\b/i.test(lower)) {
    hintGenre = 'merengue';
  } else if (/\b(house|tech|edm|electro|club|trance|techno|dance|remix)\b/i.test(lower)) {
    hintGenre = 'electronic_house';
  } else if (/\b(hip[\s-]*hop|rap|trap|boom\s*bap)\b/i.test(lower)) {
    hintGenre = 'hiphop';
  }

  let genre: MusicalGenre = 'general';
  if (hintGenre) {
    genre = hintGenre;
  } else if (safeBpm >= 117 && safeBpm <= 138 && fourOnFloorScore >= 0.68 && bassWeight >= 0.36) {
    genre = 'electronic_house';
  } else if (safeBpm >= 152 || (safeBpm >= 134 && hiWeight > 0.24 && bassWeight < 0.45)) {
    genre = safeBpm >= 168 && hiWeight > 0.26 ? 'salsa' : 'merengue';
  } else if (safeBpm >= 122 && safeBpm <= 144 && bassWeight < 0.42 && vocalRatio >= 0.28) {
    genre = 'bachata';
  } else if (safeBpm >= 84 && safeBpm <= 106) {
    if (syncopationRatio >= 0.55 && bassWeight >= 0.34) {
      genre = hiWeight > 0.22 ? 'reggaeton_clasico' : 'reggaeton_moderno';
    } else if (hiWeight >= 0.25 && vocalRatio < 0.48) {
      genre = 'cumbia';
    } else if (bassWeight >= 0.4 && fourOnFloorScore < 0.65) {
      genre = 'reggaeton_moderno';
    } else {
      genre = 'salsa';
    }
  } else if (safeBpm >= 70 && safeBpm < 86) {
    genre = 'hiphop';
  } else if (safeBpm > 106 && safeBpm < 119) {
    genre = hiWeight >= 0.24 ? 'cumbia' : 'salsa';
  }

  return {
    genre,
    genreLabel: GENRE_LABELS[genre],
    energyScore,
    bassWeight: Number(bassWeight.toFixed(2)),
    fourOnFloorScore,
  };
}
