export interface AudioBufferLike {
  sampleRate: number;
  duration: number;
  length: number;
  numberOfChannels: number;
  getChannelData(channel: number): Float32Array;
}

export function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

export function round3(n: number): number {
  return Number(n.toFixed(3));
}

export function round4(n: number): number {
  return Number(n.toFixed(4));
}
