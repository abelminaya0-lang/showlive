import { AutoDjPhase, ChannelEqState } from '../types/showlive';
import { BeatSyncEngine, computeCoupledTempoRates, stepPhaseSync } from './beatSyncEngine';
import { computeTransitionFxFrame, EchoFxState, ReverbFxState } from './effectsEngine';
import {
  createPlaybackMonitorState,
  evaluateLivePlaybackHealth,
  PlaybackMonitorState,
} from './playbackMonitor';
import { computeSixPhaseEqFrame } from './smartEQEngine';
import { DjTransitionPlan, planDjTransition, TrackCueAnalysisLike } from './transitionPlanner';
import { MixTechnique } from './types';

export interface AutoMixSessionContext {
  plan: DjTransitionPlan;
  outgoingTrack: TrackCueAnalysisLike | null;
  incomingTrack: TrackCueAnalysisLike | null;
  fromStartRate: number;
  startEffBpm: number;
  endEffBpm: number;
  toBaseBpm: number;
  toGridMult: number;
  fromBarOffSec: number;
  toBarOffSec: number;
  startFromEq: ChannelEqState;
  startFromVol: number;
  startXf: number;
  targetSide: number;
  outLoopEngaged: boolean;
}

export interface AutoMixStepState {
  activeTechnique: MixTechnique;
  pllTrim: number;
  pllIntegral: number;
  beatPhaseLocked: boolean;
  monitor: PlaybackMonitorState;
}

export interface AutoMixStepOutput {
  state: AutoMixStepState;
  fromRate: number;
  toRate: number;
  crossfader: number;
  fromEq: ChannelEqState;
  toEq: ChannelEqState;
  phase: AutoDjPhase;
  stageNumber: 1 | 2 | 3 | 4 | 5 | 6;
  headroomTrim: number;
  echo: EchoFxState;
  reverb: ReverbFxState;
  stemOutWeights?: { dry: number; instrumental: number; vocals: number; drumsBass: number };
  stemInWeights?: { dry: number; instrumental: number; vocals: number; drumsBass: number };
  triggeredSafetyFallback: boolean;
}

export function createInitialAutoMixStepState(
  plan: DjTransitionPlan,
  preSyncTrim = 1,
  preSyncIntegral = 0
): AutoMixStepState {
  const useSyncedPll =
    plan.beatSyncAllowed || plan.technique === 'half-double-time';
  return {
    activeTechnique: plan.technique,
    pllTrim: useSyncedPll ? preSyncTrim : 1,
    pllIntegral: useSyncedPll ? preSyncIntegral * 0.5 : 0,
    beatPhaseLocked: true,
    monitor: createPlaybackMonitorState(),
  };
}

/**
 * AutoMixController pure frame-stepper:
 * Drives coupled BPM ramps, live PLL phase correction, 6-phase EQ + Bass Swap,
 * Beat-synced Echo/Reverb tails, Stem vocal isolation, and real-time safety supervision.
 * Shared cleanly between the live React runtime and headless Node DSP simulation tests.
 */
export function stepAutoMixFrame(
  ctx: AutoMixSessionContext,
  state: AutoMixStepState,
  sample: {
    t: number; // normalized 0..1
    dtSec: number;
    fromTimeSec: number;
    toTimeSec: number;
    fromPlaying: boolean;
    toPlaying: boolean;
    limiterReductionDb: number;
  }
): AutoMixStepOutput {
  const { t, dtSec, fromTimeSec, toTimeSec, fromPlaying, toPlaying, limiterReductionDb } = sample;
  const { plan, outgoingTrack, incomingTrack, fromStartRate, startEffBpm, endEffBpm, toBaseBpm } = ctx;

  const liveOutBpm = BeatSyncEngine.getInterpolatedBpmAt(
    outgoingTrack,
    fromTimeSec,
    startEffBpm / Math.max(0.5, fromStartRate)
  );
  const liveInBpm = BeatSyncEngine.getInterpolatedBpmAt(incomingTrack, toTimeSec, toBaseBpm);

  let baseFromRate = fromStartRate;
  let baseToRate = 1;
  let pllTrim = state.pllTrim;
  let pllIntegral = state.pllIntegral;
  let latestPhaseErrBeats = 0;

  if (state.monitor.autoCorrectedToFallback || !plan.beatSyncAllowed) {
    baseFromRate = fromStartRate;
    baseToRate = 1;
    pllTrim = 1;
    pllIntegral = 0;
  } else {
    const coupled = computeCoupledTempoRates({
      t,
      startEffBpm,
      targetEndEffBpm: endEffBpm,
      fromStartRate,
      isTempoTransition: Math.abs(startEffBpm - endEffBpm) / Math.max(60, startEffBpm) > 0.035,
    });
    baseFromRate = coupled.fromRate;
    baseToRate = coupled.toRate;

    if (fromPlaying && toPlaying && liveOutBpm > 40 && liveInBpm > 40) {
      const pll = stepPhaseSync({
        fromTimeSec,
        toTimeSec,
        fromBarOffSec: ctx.fromBarOffSec,
        toBarOffSec: ctx.toBarOffSec,
        fromBpm: liveOutBpm,
        toBpm: liveInBpm,
        gridMult: ctx.toGridMult,
        dtSec,
        prevIntegral: pllIntegral,
        prevTrim: pllTrim,
        isPreSync: false,
        elapsedMs: 0,
      });
      latestPhaseErrBeats = pll.phaseErrBeats;
      if (t < 0.78) {
        pllIntegral = pll.nextIntegral;
        pllTrim = pll.nextTrim;
      } else if (t < 0.88) {
        pllIntegral *= 0.7;
        pllTrim = pllTrim * 0.68 + 0.32;
      } else {
        pllIntegral = 0;
        pllTrim = 1;
      }
    } else if (t >= 0.88) {
      pllIntegral = 0;
      pllTrim = 1;
    } else if (t >= 0.78) {
      pllTrim = pllTrim * 0.68 + 0.32;
    }
  }

  const beatPhaseLocked = state.beatPhaseLocked || Math.abs(latestPhaseErrBeats) < 0.08 || t >= 0.24;

  const eqOut = computeSixPhaseEqFrame({
    t,
    technique: state.activeTechnique,
    useEchoOut: plan.useEchoOut,
    beatPhaseLocked,
    beatSyncAllowed: plan.beatSyncAllowed,
    startFromEq: ctx.startFromEq,
    startFromVol: ctx.startFromVol,
    startXf: ctx.startXf,
    targetSide: ctx.targetSide,
  });

  const monitorRes = evaluateLivePlaybackHealth(state.monitor, {
    t,
    dtSec,
    phaseErrBeats: latestPhaseErrBeats,
    limiterReductionDb,
    outLoopEngaged: ctx.outLoopEngaged,
    currentTechnique: state.activeTechnique,
    correlatedSumTrim: eqOut.correlatedSumTrim,
  });

  const nextActiveTech = monitorRes.activeTechnique;
  if (monitorRes.triggeredSafetyFallback) {
    pllTrim = 1;
    pllIntegral = 0;
    baseToRate = 1;
  }

  const fx = computeTransitionFxFrame({
    t,
    technique: nextActiveTech,
    useEchoOut: plan.useEchoOut,
    useReverbTail: plan.useReverbTail,
    liveOutBpm,
    echoBeats: plan.echoBeats,
  });

  let stemOutWeights: AutoMixStepOutput['stemOutWeights'];
  let stemInWeights: AutoMixStepOutput['stemInWeights'];
  let adjustedToEq = eqOut.toEq;
  if (plan.stemDuckTarget === 'incoming') {
    // Keep incoming dry signal >= 0.78 so mono/centered kicks & grooves stay 100% present,
    // while trimming center vocal band gently until Beat-1 of vocal handover (t = 0.64..0.76).
    const restoreCurve = t < 0.64 ? 0 : Math.min(1, (t - 0.64) / 0.12);
    const pocketFactor = 1 - restoreCurve;
    stemInWeights = {
      dry: Number((0.78 + 0.22 * restoreCurve).toFixed(3)),
      instrumental: Number((0.22 * pocketFactor).toFixed(3)),
      vocals: 0,
      drumsBass: Number((0.18 * pocketFactor).toFixed(3)),
    };
    if (pocketFactor > 0.01) {
      adjustedToEq = {
        ...eqOut.toEq,
        mid: Number(Math.max(-14, eqOut.toEq.mid - 2.5 * pocketFactor).toFixed(1)),
      };
    }
  }

  return {
    state: {
      activeTechnique: nextActiveTech,
      pllTrim,
      pllIntegral,
      beatPhaseLocked,
      monitor: monitorRes.nextState,
    },
    fromRate: Number(baseFromRate.toFixed(4)),
    toRate: Number((baseToRate * pllTrim).toFixed(4)),
    crossfader: eqOut.crossfader,
    fromEq: eqOut.fromEq,
    toEq: adjustedToEq,
    phase: eqOut.phase,
    stageNumber: eqOut.stageNumber,
    headroomTrim: monitorRes.headroomTrim,
    echo: fx.echo,
    reverb: fx.reverb,
    stemOutWeights,
    stemInWeights,
    triggeredSafetyFallback: monitorRes.triggeredSafetyFallback,
  };
}

export const AutoMixController = {
  planTransition: planDjTransition,
  createStepState: createInitialAutoMixStepState,
  stepFrame: stepAutoMixFrame,
};
