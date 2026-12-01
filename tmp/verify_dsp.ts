import { analyzeAudioBufferDsp, PcmAudioLike } from '/app/applet/src/audio/dspAnalyzer';
import { planDjTransition, TrackCueAnalysisLike } from '/app/applet/src/audio/djDecisionEngine';

function createPcmBuffer(durationSec: number, sr = 22050): {
  buf: PcmAudioLike;
  l: Float32Array;
  r: Float32Array;
} {
  const length = Math.round(durationSec * sr);
  const l = new Float32Array(length);
  const r = new Float32Array(length);
  return {
    l,
    r,
    buf: {
      sampleRate: sr,
      length,
      numberOfChannels: 2,
      getChannelData(ch: number) {
        return ch === 0 ? l : r;
      },
    },
  };
}

function addKick(l: Float32Array, r: Float32Array, sr: number, tSec: number, amp = 0.85) {
  const start = Math.round(tSec * sr);
  const len = Math.round(0.16 * sr);
  for (let i = 0; i < len && start + i < l.length; i++) {
    if (start + i < 0) continue;
    const t = i / sr;
    const freq = 135 * Math.exp(-t * 28) + 46;
    const env = Math.exp(-t * 19);
    const val = Math.sin(2 * Math.PI * freq * t) * env * amp;
    l[start + i] += val;
    r[start + i] += val;
  }
}

function addSnareOrRim(l: Float32Array, r: Float32Array, sr: number, tSec: number, amp = 0.45) {
  const start = Math.round(tSec * sr);
  const len = Math.round(0.09 * sr);
  for (let i = 0; i < len && start + i < l.length; i++) {
    if (start + i < 0) continue;
    const t = i / sr;
    const env = Math.exp(-t * 36);
    const tone = Math.sin(2 * Math.PI * 240 * t) * 0.45;
    const noise = (Math.sin(i * 12.9898) * 43758.5453 % 1) * 0.55;
    const val = (tone + noise) * env * amp;
    l[start + i] += val * 0.9;
    r[start + i] += val * 1.1;
  }
}

function addHiPerc(l: Float32Array, r: Float32Array, sr: number, tSec: number, freq = 5200, amp = 0.28) {
  const start = Math.round(tSec * sr);
  const len = Math.round(0.045 * sr);
  for (let i = 0; i < len && start + i < l.length; i++) {
    if (start + i < 0) continue;
    const t = i / sr;
    const env = Math.exp(-t * 55);
    const val = Math.sin(2 * Math.PI * freq * t) * env * amp;
    l[start + i] += val * 1.15;
    r[start + i] += val * 0.85;
  }
}

function addBassNote(l: Float32Array, r: Float32Array, sr: number, tSec: number, durSec: number, hz = 65, amp = 0.45) {
  const start = Math.round(tSec * sr);
  const len = Math.round(durSec * sr);
  for (let i = 0; i < len && start + i < l.length; i++) {
    if (start + i < 0) continue;
    const t = i / sr;
    const env = Math.min(1, t * 40) * Math.exp(-t * 4.5);
    const val = (Math.sin(2 * Math.PI * hz * t) + 0.35 * Math.sin(4 * Math.PI * hz * t)) * env * amp;
    l[start + i] += val;
    r[start + i] += val;
  }
}

function addVocalFormant(l: Float32Array, r: Float32Array, sr: number, tSec: number, durSec: number, baseHz = 440, amp = 0.38) {
  const start = Math.round(tSec * sr);
  const len = Math.round(durSec * sr);
  for (let i = 0; i < len && start + i < l.length; i++) {
    if (start + i < 0) continue;
    const t = i / sr;
    const env = Math.min(1, t * 18) * Math.min(1, (durSec - t) * 18);
    const vibrato = Math.sin(2 * Math.PI * 5.2 * t) * 6;
    const f1 = baseHz + vibrato;
    const f2 = baseHz * 2.25;
    const val = (Math.sin(2 * Math.PI * f1 * t) * 0.6 + Math.sin(2 * Math.PI * f2 * t) * 0.4) * env * amp;
    // Center channel dominated (mono mid formant)
    l[start + i] += val;
    r[start + i] += val;
  }
}

type GenrePreset =
  | 'house'
  | 'reggaeton'
  | 'salsa'
  | 'cumbia'
  | 'halftime-hiphop'
  | 'ambient-free'
  | 'variable-live';

function generateTrack(opts: {
  name: string;
  genre: GenrePreset;
  bpm: number;
  endBpm?: number;
  durationSec?: number;
  withVocals?: boolean;
  vocalFromFrac?: number;
  withBreakDrop?: boolean;
  offsetSec?: number;
}): { track: TrackCueAnalysisLike; analysis: ReturnType<typeof analyzeAudioBufferDsp> } {
  const dur = opts.durationSec ?? 52;
  const sr = 22050;
  const { buf, l, r } = createPcmBuffer(dur, sr);

  if (opts.genre === 'ambient-free') {
    for (let i = 0; i < l.length; i++) {
      const t = i / sr;
      const pad = Math.sin(2 * Math.PI * 220 * t) * 0.18 + Math.sin(2 * Math.PI * 329.63 * t) * 0.14;
      const mod = 0.65 + 0.35 * Math.sin(2 * Math.PI * 0.12 * t);
      l[i] = pad * mod;
      r[i] = pad * mod * 0.92;
    }
  } else {
    let t = opts.offsetSec ?? 0.45;
    let beatIdx = 0;
    const breakStart = opts.withBreakDrop ? dur * 0.36 : -1;
    const breakEnd = opts.withBreakDrop ? dur * 0.48 : -1;

    while (t < dur - 0.3) {
      const frac = t / dur;
      const curBpm =
        opts.genre === 'variable-live' && opts.endBpm
          ? opts.bpm + (opts.endBpm - opts.bpm) * frac
          : opts.bpm;
      const beatSec = 60 / curBpm;
      const sixteenSec = beatSec / 4;
      const isBreak = opts.withBreakDrop && t >= breakStart && t < breakEnd;
      const barBeat = beatIdx % 4;
      const bar2Beat = beatIdx % 8;

      if (!isBreak) {
        if (opts.genre === 'house' || opts.genre === 'variable-live') {
          addKick(l, r, sr, t, barBeat === 0 ? 0.95 : 0.78);
          addBassNote(l, r, sr, t + beatSec * 0.5, beatSec * 0.42, barBeat === 0 ? 55 : 65, 0.48);
          if (barBeat === 1 || barBeat === 3) addSnareOrRim(l, r, sr, t, 0.42);
          addHiPerc(l, r, sr, t + sixteenSec * 2, 6500, 0.25);
        } else if (opts.genre === 'reggaeton') {
          addKick(l, r, sr, t, barBeat === 0 ? 0.92 : 0.8);
          // Tresillo dembow snare on 3rd & 6th 16th of half-bar (16th slots 3, 6, 11, 14)
          addSnareOrRim(l, r, sr, t + sixteenSec * 3, 0.56);
          if (barBeat === 1 || barBeat === 3) {
            addSnareOrRim(l, r, sr, t + sixteenSec * 2, 0.52);
          }
          addBassNote(l, r, sr, t, beatSec * 0.6, 58, 0.5);
        } else if (opts.genre === 'salsa') {
          // Salsa / tumbao: offbeat anticipated bass + clave/campana + weaker downbeat kick
          if (barBeat === 0) addKick(l, r, sr, t, 0.48);
          addBassNote(l, r, sr, t + sixteenSec * 2, beatSec * 0.45, 73, 0.52);
          addBassNote(l, r, sr, t + sixteenSec * 3, beatSec * 0.35, 82, 0.45);
          // 2-3 Clave & dense timbale/cowbell highs
          addHiPerc(l, r, sr, t, 2800, bar2Beat % 2 === 0 ? 0.45 : 0.28);
          addHiPerc(l, r, sr, t + sixteenSec * 2, 3400, 0.38);
          addHiPerc(l, r, sr, t + sixteenSec * 3, 2100, 0.32);
        } else if (opts.genre === 'cumbia') {
          // Cumbia: güiro 16ths + bass on 1 & "and"
          addKick(l, r, sr, t, barBeat === 0 ? 0.68 : 0.55);
          addBassNote(l, r, sr, t, beatSec * 0.35, 65, 0.48);
          addBassNote(l, r, sr, t + sixteenSec * 2, beatSec * 0.3, 82, 0.42);
          addHiPerc(l, r, sr, t + sixteenSec * 1, 5600, 0.34);
          addHiPerc(l, r, sr, t + sixteenSec * 2, 5600, 0.38);
          addHiPerc(l, r, sr, t + sixteenSec * 3, 5600, 0.32);
        } else if (opts.genre === 'halftime-hiphop') {
          if (barBeat === 0 || barBeat === 2) {
            addKick(l, r, sr, t, 0.92);
          }
          if (barBeat === 2) {
            addSnareOrRim(l, r, sr, t, 0.65);
          }
          addBassNote(l, r, sr, t, beatSec * 0.85, 52, 0.55);
          addHiPerc(l, r, sr, t + sixteenSec * 2, 7200, 0.24);
        }
      } else {
        // Breakdown harmonic pad
        addVocalFormant(l, r, sr, t, beatSec * 0.85, 330, 0.22);
      }

      if (opts.withVocals && frac >= (opts.vocalFromFrac ?? 0.15) && frac <= 0.9) {
        addVocalFormant(l, r, sr, t, beatSec * 0.72, 440 + (barBeat * 55), 0.44);
      }

      t += beatSec;
      beatIdx++;
    }
  }

  // Normalize buffer peak safely to ~0.85
  let peak = 0;
  for (let i = 0; i < l.length; i++) {
    peak = Math.max(peak, Math.abs(l[i]), Math.abs(r[i]));
  }
  if (peak > 0.01) {
    const scale = 0.85 / peak;
    for (let i = 0; i < l.length; i++) {
      l[i] *= scale;
      r[i] *= scale;
    }
  }

  const analysis = analyzeAudioBufferDsp(buf);
  const track: TrackCueAnalysisLike = {
    id: opts.name,
    name: opts.name,
    bpm: analysis.detectedBpm,
    musicalKey: analysis.detectedKey,
    durationSec: dur,
    introStartSec: analysis.introStartSec,
    mixInCueSec: analysis.mixInCueSec,
    outroStartSec: analysis.outroStartSec,
    beatOffsetSec: analysis.beatOffsetSec,
    barOffsetSec: analysis.barOffsetSec,
    coroStartSec: analysis.coroStartSec,
    coroMixOutSec: analysis.coroMixOutSec,
    coroDropInSec: analysis.coroDropInSec,
    bpmConfidence: analysis.bpmConfidence,
    gridConfidence: analysis.gridConfidence,
    keyConfidence: analysis.keyConfidence,
    isVariableTempo: analysis.isVariableTempo,
    segmentBpms: analysis.segmentBpms,
    grooveProfile: analysis.grooveProfile,
    frameStepSec: analysis.frameStepSec,
    energyCurve: analysis.energyCurve,
    bassCurve: analysis.bassCurve,
    vocalCurve: analysis.vocalCurve,
    breaksSec: analysis.breaksSec,
    dropsSec: analysis.dropsSec,
  };

  return { track, analysis };
}

console.log('=== 1. DSP ANALYSIS VERIFICATION ===');
const house128 = generateTrack({ name: 'house_128', genre: 'house', bpm: 128, withBreakDrop: true });
const reg95 = generateTrack({ name: 'reggaeton_95', genre: 'reggaeton', bpm: 95, withVocals: true });
const salsa104 = generateTrack({ name: 'salsa_104', genre: 'salsa', bpm: 104, withVocals: true });
const cumbia102 = generateTrack({ name: 'cumbia_102', genre: 'cumbia', bpm: 102 });
const trap150 = generateTrack({ name: 'trap_150', genre: 'halftime-hiphop', bpm: 150 });
const boom75 = generateTrack({ name: 'boom_75', genre: 'halftime-hiphop', bpm: 75 });
const merengue180 = generateTrack({ name: 'merengue_180', genre: 'house', bpm: 180 });
const hiphop90 = generateTrack({ name: 'hiphop_90', genre: 'halftime-hiphop', bpm: 90 });
const slow80 = generateTrack({ name: 'slow_80', genre: 'house', bpm: 80 });
const pop100 = generateTrack({ name: 'pop_100', genre: 'house', bpm: 100 });
const hiphop85 = generateTrack({ name: 'hiphop_85', genre: 'halftime-hiphop', bpm: 85 });
const dnb160 = generateTrack({ name: 'dnb_160', genre: 'house', bpm: 160 });
const varDrift = generateTrack({ name: 'live_98_105', genre: 'variable-live', bpm: 98, endBpm: 105, durationSec: 96 });
const ambientFree = generateTrack({ name: 'ambient_free', genre: 'ambient-free', bpm: 0 });
const vocalA = generateTrack({ name: 'vocalA_124', genre: 'house', bpm: 124, withVocals: true, vocalFromFrac: 0.05 });
const vocalB = generateTrack({ name: 'vocalB_126', genre: 'house', bpm: 126, withVocals: true, vocalFromFrac: 0.05 });

const allSamples = [
  ['house_128 (target 128)', house128],
  ['reggaeton_95 (target 95)', reg95],
  ['salsa_104 (target 104)', salsa104],
  ['cumbia_102 (target 102)', cumbia102],
  ['trap_150 (target 150/75)', trap150],
  ['boom_75 (target 75/150)', boom75],
  ['merengue_180 (target 180/90)', merengue180],
  ['hiphop_90 (target 90/180)', hiphop90],
  ['slow_80 (target 80)', slow80],
  ['pop_100 (target 100)', pop100],
  ['hiphop_85 (target 85)', hiphop85],
  ['dnb_160 (target 160/80)', dnb160],
  ['live_98_105 (var 98->105)', varDrift],
  ['ambient_free (no beat)', ambientFree],
] as const;

for (const [label, item] of allSamples) {
  const a = item.analysis;
  console.log(
    `${label.padEnd(28)} | detBPM=${a.detectedBpm} (conf=${a.bpmConfidence}) | gridConf=${a.gridConfidence} | groove=${a.grooveProfile} | var=${a.isVariableTempo} range=${JSON.stringify(a.bpmRange)} | key=${a.detectedKey} | norm=${a.normGainDb}dB | breaks=${a.breaksSec.length} drops=${a.dropsSec.length}`
  );
}

console.log('\n=== 2. TRANSITION DECISION MATRIX ===');
const pairs: Array<[string, TrackCueAnalysisLike, TrackCueAnalysisLike]> = [
  ['Salsa 104 -> Cumbia 102', salsa104.track, cumbia102.track],
  ['Cumbia 102 -> Reggaeton 95', cumbia102.track, reg95.track],
  ['Reggaeton 95 -> Salsa 104', reg95.track, salsa104.track],
  ['Salsa 104 -> House 128', salsa104.track, house128.track],
  ['80 BPM -> 100 BPM', slow80.track, pop100.track],
  ['95 BPM -> 128 BPM', reg95.track, house128.track],
  ['180 BPM -> 90 BPM', merengue180.track, hiphop90.track],
  ['150 BPM -> 75 BPM', trap150.track, boom75.track],
  ['128 BPM -> 85 BPM', house128.track, hiphop85.track],
  ['100 BPM -> 160 BPM', pop100.track, dnb160.track],
  ['Vocal Collision 124->126', vocalA.track, vocalB.track],
  ['House 128 -> Ambient Free', house128.track, ambientFree.track],
];

for (const [label, outT, inT] of pairs) {
  const plan = planDjTransition({
    outgoing: outT,
    incoming: inT,
    currentTimeSec: 18,
    outgoingPlaybackRate: 1,
    mixStyle: 'coro',
  });
  console.log(
    `${label.padEnd(26)} | tech=${plan.technique.padEnd(16)} | beatSync=${String(plan.beatSyncAllowed).padEnd(5)} | ratio=${plan.startRatio.toFixed(3)} (${plan.sync.mode}) | stem=${plan.stemDuckTarget.padEnd(8)} | echo=${plan.useEchoOut} | bars=${plan.durationBars} (${plan.durationSec}s) | ${plan.reason}`
  );
}
