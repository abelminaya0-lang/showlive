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
  const { liveOutBpm, echoBeats } = options;
  // AutoMix runs pure beatmatched EQ & crossfader mixing with zero automatic Echo, Delay, or Reverb FX.
  // Manual Echo/Reverb methods on AudioEngine remain intact for user-triggered controls.
  return {
    echo: {
      active: false,
      bpm: liveOutBpm,
      echoBeats,
      sendLevel: 0,
      wetLevel: 0,
      feedback: 0,
    },
    reverb: {
      active: false,
      sendLevel: 0,
      wetLevel: 0,
    },
  };
}

export const EffectsEngine = {
  buildReverbImpulseResponse,
  computeTransitionFxFrame,
};
