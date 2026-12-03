import { MixTechnique } from './types';

export interface EchoFxState {
  active: boolean;
  bpm: number;
  echoBeats: 0.5 | 0.75;
  sendLevel: number;
  wetLevel: number;
  feedback: number;
}

export interface ReverbFxState {
  active: boolean;
  sendLevel: number;
  wetLevel: number;
}

/**
 * Generates an algorithmic stereo hall/club reverb impulse response buffer
 * with smooth exponential decay and pre-delay damping for Web Audio ConvolverNode.
 */
export function buildReverbImpulseResponse(
  sampleRate: number,
  durationSec = 1.65,
  decayPower = 2.6
): { left: Float32Array; right: Float32Array; length: number } {
  const sr = Math.max(8000, sampleRate || 44100);
  const length = Math.max(2048, Math.round(sr * durationSec));
  const left = new Float32Array(length);
  const right = new Float32Array(length);

  // Deterministic pseudo-random generator for clean stereo decorrelation
  let seedL = 13579;
  let seedR = 24681;
  const nextRand = (s: number) => {
    const next = (s * 1664525 + 1013904223) >>> 0;
    return { next, val: (next / 4294967296) * 2 - 1 };
  };

  let lpL = 0;
  let lpR = 0;
  const dampAlpha = 0.28; // warm club dark tail rolling off harsh highs

  for (let i = 0; i < length; i++) {
    const env = Math.pow(1 - i / length, decayPower);
    const rL = nextRand(seedL);
    seedL = rL.next;
    const rR = nextRand(seedR);
    seedR = rR.next;

    lpL += dampAlpha * (rL.val - lpL);
    lpR += dampAlpha * (rR.val - lpR);

    left[i] = lpL * env * 0.55;
    right[i] = lpR * env * 0.55;
  }

  return { left, right, length };
}

/**
 * Computes real-time beat-synced Delay/Echo and Reverb tail levels for a given mix frame `t`.
 */
export function computeTransitionFxFrame(options: {
  t: number;
  technique: MixTechnique;
  useEchoOut: boolean;
  useReverbTail: boolean;
  liveOutBpm: number;
  echoBeats: 0.5 | 0.75;
}): { echo: EchoFxState; reverb: ReverbFxState } {
  const { t, technique, useEchoOut, useReverbTail, liveOutBpm, echoBeats } = options;

  const echoActiveNow =
    useEchoOut || technique === 'echo-out' || technique === 'delay-transition';

  let echo: EchoFxState;
  if (echoActiveNow && t >= 0.06 && t < 0.98) {
    const echoFade = t < 0.44 ? 1 : Math.max(0, 1 - (t - 0.44) / 0.54);
    const delayMult = technique === 'delay-transition' ? 0.5 : echoBeats;
    echo = {
      active: true,
      bpm: liveOutBpm,
      echoBeats: delayMult,
      sendLevel: t < 0.42 ? 0.9 : 0.0,
      wetLevel: Number((0.78 * echoFade).toFixed(3)),
      feedback: t < 0.65 ? 0.46 : 0.34,
    };
  } else {
    echo = {
      active: false,
      bpm: liveOutBpm,
      echoBeats,
      sendLevel: 0,
      wetLevel: 0,
      feedback: 0,
    };
  }

  const reverbActive =
    (useReverbTail || technique === 'breakdown-transition' || technique === 'echo-out') &&
    t >= 0.1 &&
    t < 0.98;
  let reverb: ReverbFxState;
  if (reverbActive) {
    const revFade = t < 0.48 ? 1 : Math.max(0, 1 - (t - 0.48) / 0.5);
    const peakWet = technique === 'breakdown-transition' ? 0.44 : 0.3;
    reverb = {
      active: true,
      sendLevel: t < 0.45 ? 0.55 : 0.0,
      wetLevel: Number((peakWet * revFade).toFixed(3)),
    };
  } else {
    reverb = { active: false, sendLevel: 0, wetLevel: 0 };
  }

  return { echo, reverb };
}

export const EffectsEngine = {
  buildReverbImpulseResponse,
  computeTransitionFxFrame,
};
