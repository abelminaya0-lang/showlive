import { MixTechnique } from './types';

export interface PlaybackMonitorState {
  sustainedDriftMs: number;
  autoCorrectedToFallback: boolean;
  headroomTrim: number;
  lastCheckedMs: number;
  stalledEvents: number;
}

export interface MonitorUpdateResult {
  nextState: PlaybackMonitorState;
  activeTechnique: MixTechnique;
  headroomTrim: number;
  triggeredSafetyFallback: boolean;
}

export function createPlaybackMonitorState(): PlaybackMonitorState {
  return {
    sustainedDriftMs: 0,
    autoCorrectedToFallback: false,
    headroomTrim: 1.0,
    lastCheckedMs: 0,
    stalledEvents: 0,
  };
}

/**
 * PlaybackMonitor:
 * Live safety & self-correction supervisor during mixing:
 * - Watches beat-phase error drift across overlapping window (auto-falls back to Echo Out on >0.165 beats sustained drift)
 * - Monitors master limiter gain reduction (protects zero clipping with smooth dynamic headroom trim)
 * - Preserves continuity without cutting audible music
 */
export function evaluateLivePlaybackHealth(
  state: PlaybackMonitorState,
  sample: {
    t: number;
    dtSec: number;
    phaseErrBeats: number;
    limiterReductionDb: number;
    outLoopEngaged: boolean;
    currentTechnique: MixTechnique;
    correlatedSumTrim?: number;
  }
): MonitorUpdateResult {
  const absErr = Math.abs(sample.phaseErrBeats);
  let sustainedDriftMs = state.sustainedDriftMs;
  let autoCorrectedToFallback = state.autoCorrectedToFallback;
  let activeTechnique = sample.currentTechnique;
  let triggeredSafetyFallback = false;

  if (!sample.outLoopEngaged && sample.t > 0.2 && sample.t < 0.74 && absErr > 0.165) {
    sustainedDriftMs += sample.dtSec * 1000;
    if (sustainedDriftMs >= 650 && !autoCorrectedToFallback) {
      autoCorrectedToFallback = true;
      activeTechnique = 'short-blend';
      triggeredSafetyFallback = true;
    }
  } else {
    sustainedDriftMs = Math.max(0, sustainedDriftMs - sample.dtSec * 500);
  }

  let headroomTrim = state.headroomTrim;
  if (sample.limiterReductionDb < -4.5) {
    headroomTrim = Math.max(0.86, Number((headroomTrim - 0.015).toFixed(3)));
  } else if (sample.limiterReductionDb > -1.2 && headroomTrim < 1.0) {
    headroomTrim = Math.min(1.0, Number((headroomTrim + 0.015).toFixed(3)));
  }

  const finalTrim =
    typeof sample.correlatedSumTrim === 'number'
      ? Math.max(0.85, Math.min(1.0, Number((headroomTrim * sample.correlatedSumTrim).toFixed(3))))
      : headroomTrim;

  return {
    nextState: {
      ...state,
      sustainedDriftMs,
      autoCorrectedToFallback,
      headroomTrim,
    },
    activeTechnique,
    headroomTrim: finalTrim,
    triggeredSafetyFallback,
  };
}

export const PlaybackMonitor = {
  createState: createPlaybackMonitorState,
  evaluateHealth: evaluateLivePlaybackHealth,
};
