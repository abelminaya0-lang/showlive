/**
 * Compatibility facade forwarding to TransitionPlanner & BeatSyncEngine.
 */
export {
  TransitionPlanner,
  planDjTransition,
  computePlaytimeWindow,
  resolveDurationModeFromMixStyle,
  evaluateGroovePairCompatibility,
  type DjTransitionPlan,
  type TrackCueAnalysisLike,
  type StemDuckTarget,
} from './transitionPlanner';

export { BeatSyncEngine, getInterpolatedBpmAt } from './beatSyncEngine';
export type { MixTechnique, SongDurationMode, TempoGapTier } from './types';
