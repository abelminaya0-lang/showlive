import { analyzeTrackBufferSync, TrackAnalyzer } from './trackAnalyzer';
import {
  AudioAnalysisSummary,
  GrooveProfile,
  MusicalPhrase,
  PcmAudioLike,
  PhraseType,
} from './types';

export type {
  AudioAnalysisSummary,
  GrooveProfile,
  MusicalPhrase,
  PcmAudioLike,
  PhraseType,
};

/**
 * Compatibility facade preserving existing `analyzeAudioBufferDsp` signature
 * while routing through the modular TrackAnalyzer DSP pipeline.
 */
export function analyzeAudioBufferDsp(
  buffer: PcmAudioLike,
  options?: { hintBpm?: number | null; trackName?: string }
): AudioAnalysisSummary {
  return analyzeTrackBufferSync(buffer, options);
}

export { TrackAnalyzer };
