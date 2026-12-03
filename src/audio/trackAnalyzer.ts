import {
  buildTrackAnalysisSignature,
  getTrackAnalysisProfile,
  saveTrackAnalysisProfile,
} from '../utils/localMediaStore';
import { extractBpmFromTrackName, hasExplicitBpmTag } from '../utils/bpmUtils';
import { BeatDetector } from './beatDetector';
import { BeatGridManager } from './beatGridManager';
import { EnergyAnalyzer } from './energyAnalyzer';
import { HarmonicAnalyzer } from './harmonicAnalyzer';
import { PhraseAnalyzer } from './phraseAnalyzer';
import { AudioAnalysisSummary, PcmAudioLike } from './types';
import { VocalDetector } from './vocalDetector';

const memoryProfileCache = new Map<string, AudioAnalysisSummary>();

function isValidCachedProfile(raw: Record<string, unknown> | null): raw is AudioAnalysisSummary & Record<string, unknown> {
  return Boolean(
    raw &&
      typeof raw.detectedBpm === 'number' &&
      raw.detectedBpm > 30 &&
      typeof raw.barOffsetSec === 'number' &&
      Array.isArray(raw.energyCurve) &&
      Array.isArray(raw.vocalCurve) &&
      Array.isArray(raw.phrases) &&
      typeof raw.integratedLufs === 'number'
  );
}

/**
 * Synchronous single-pass DSP track analysis orchestrator.
 * Used by both runtime Web Audio decode and automated DSP test harness.
 */
export function analyzeTrackBufferSync(
  buffer: PcmAudioLike,
  options?: { hintBpm?: number | null; trackName?: string }
): AudioAnalysisSummary {
  const nameHint =
    options?.hintBpm ??
    (options?.trackName && hasExplicitBpmTag(options.trackName)
      ? extractBpmFromTrackName(options.trackName)
      : null);

  const introSample = BeatDetector.detectIntroStartSample(buffer);
  const beatRes = BeatDetector.detectTempoAndBeats(buffer, {
    startSample: introSample,
    hintBpm: nameHint,
  });

  const gridRes = BeatGridManager.build(
    buffer,
    beatRes.introSample,
    beatRes.bpm,
    beatRes.segmentBpms,
    beatRes.isVariableTempo
  );

  const energyRes = EnergyAnalyzer.analyze(buffer);
  const vocalRes = VocalDetector.analyze(buffer, gridRes.snappedIntroSec);
  const harmonicRes = HarmonicAnalyzer.analyze(buffer);

  const phraseRes = PhraseAnalyzer.analyze({
    buffer,
    introBeatSec: gridRes.snappedIntroSec,
    barOffsetSec: gridRes.barOffsetSec,
    bpm: beatRes.bpm,
    gridConfidence: gridRes.gridConfidence,
    energyCurve: energyRes.energyCurve,
    bassCurve: energyRes.bassCurve,
    vocalCurve: vocalRes.vocalCurve,
    percussionCurve: energyRes.percussionCurve,
    breaksSec: energyRes.breaksSec,
    dropsSec: energyRes.dropsSec,
    frameStepSec: energyRes.frameStepSec,
  });

  return {
    introStartSec: gridRes.snappedIntroSec,
    mixInCueSec: phraseRes.mixInCueSec,
    outroStartSec: phraseRes.outroStartSec,
    beatOffsetSec: gridRes.beatOffsetSec,
    barOffsetSec: gridRes.barOffsetSec,
    coroStartSec: phraseRes.coroStartSec,
    coroMixOutSec: phraseRes.coroMixOutSec,
    coroDropInSec: phraseRes.coroDropInSec,
    detectedBpm: beatRes.bpm,
    detectedKey: harmonicRes.detectedKey,
    camelotCode: harmonicRes.camelotCode,
    autoBeats: gridRes.autoBeats,
    bpmConfidence: beatRes.bpmConfidence,
    gridConfidence: gridRes.gridConfidence,
    keyConfidence: harmonicRes.keyConfidence,
    structureConfidence: phraseRes.structureConfidence,
    isVariableTempo: beatRes.isVariableTempo,
    bpmRange: beatRes.bpmRange,
    segmentBpms: beatRes.segmentBpms,
    beatTimestampsSec: gridRes.beatTimestampsSec,
    downbeatTimestampsSec: gridRes.downbeatTimestampsSec,
    grooveProfile: gridRes.grooveProfile,
    integratedRms: energyRes.integratedRms,
    integratedLufs: energyRes.integratedLufs,
    truePeakDb: energyRes.truePeakDb,
    peakLevel: energyRes.peakLevel,
    normGainDb: energyRes.normGainDb,
    hasVocalIntro: vocalRes.hasVocalIntro,
    frameStepSec: energyRes.frameStepSec,
    energyCurve: energyRes.energyCurve,
    bassCurve: energyRes.bassCurve,
    vocalCurve: vocalRes.vocalCurve,
    percussionCurve: energyRes.percussionCurve,
    phrases: phraseRes.phrases,
    breaksSec: energyRes.breaksSec,
    dropsSec: energyRes.dropsSec,
    silences: energyRes.silences,
  };
}

function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof MessageChannel !== 'undefined') {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => resolve();
      ch.port2.postMessage(null);
    } else {
      setTimeout(resolve, 0);
    }
  });
}

/**
 * Asynchronous, cached, UI-non-blocking TrackAnalyzer pipeline:
 * 1. Checks in-memory signature map + persistent IndexedDB (`track_analysis_cache`) first.
 * 2. Runs modular DSP stages with micro-yields between stages so audio playback & UI rendering never stutter.
 * 3. Persists complete analysis profile to IndexedDB for future sessions.
 */
export async function analyzeTrackWithCache(
  buffer: PcmAudioLike,
  trackMeta?: { id?: string; name?: string; durationSec?: number; hintBpm?: number | null }
): Promise<AudioAnalysisSummary> {
  const durationSec = trackMeta?.durationSec ?? buffer.length / Math.max(8000, buffer.sampleRate || 44100);
  const sig = trackMeta?.name
    ? buildTrackAnalysisSignature({
        id: trackMeta.id,
        name: trackMeta.name,
        durationSec,
      })
    : '';

  if (sig) {
    const mem = memoryProfileCache.get(sig);
    if (mem) return mem;

    const idbCached = await getTrackAnalysisProfile(sig);
    if (isValidCachedProfile(idbCached)) {
      memoryProfileCache.set(sig, idbCached);
      return idbCached;
    }
  }

  const nameHint =
    trackMeta?.hintBpm ??
    (trackMeta?.name && hasExplicitBpmTag(trackMeta.name)
      ? extractBpmFromTrackName(trackMeta.name)
      : null);

  const introSample = BeatDetector.detectIntroStartSample(buffer);
  const beatRes = BeatDetector.detectTempoAndBeats(buffer, {
    startSample: introSample,
    hintBpm: nameHint,
  });
  await yieldToMainThread();

  const gridRes = BeatGridManager.build(
    buffer,
    beatRes.introSample,
    beatRes.bpm,
    beatRes.segmentBpms,
    beatRes.isVariableTempo
  );
  await yieldToMainThread();

  const energyRes = EnergyAnalyzer.analyze(buffer);
  await yieldToMainThread();

  const vocalRes = VocalDetector.analyze(buffer, gridRes.snappedIntroSec);
  const harmonicRes = HarmonicAnalyzer.analyze(buffer);
  await yieldToMainThread();

  const phraseRes = PhraseAnalyzer.analyze({
    buffer,
    introBeatSec: gridRes.snappedIntroSec,
    barOffsetSec: gridRes.barOffsetSec,
    bpm: beatRes.bpm,
    gridConfidence: gridRes.gridConfidence,
    energyCurve: energyRes.energyCurve,
    bassCurve: energyRes.bassCurve,
    vocalCurve: vocalRes.vocalCurve,
    percussionCurve: energyRes.percussionCurve,
    breaksSec: energyRes.breaksSec,
    dropsSec: energyRes.dropsSec,
    frameStepSec: energyRes.frameStepSec,
  });

  const summary: AudioAnalysisSummary = {
    introStartSec: gridRes.snappedIntroSec,
    mixInCueSec: phraseRes.mixInCueSec,
    outroStartSec: phraseRes.outroStartSec,
    beatOffsetSec: gridRes.beatOffsetSec,
    barOffsetSec: gridRes.barOffsetSec,
    coroStartSec: phraseRes.coroStartSec,
    coroMixOutSec: phraseRes.coroMixOutSec,
    coroDropInSec: phraseRes.coroDropInSec,
    detectedBpm: beatRes.bpm,
    detectedKey: harmonicRes.detectedKey,
    camelotCode: harmonicRes.camelotCode,
    autoBeats: gridRes.autoBeats,
    bpmConfidence: beatRes.bpmConfidence,
    gridConfidence: gridRes.gridConfidence,
    keyConfidence: harmonicRes.keyConfidence,
    structureConfidence: phraseRes.structureConfidence,
    isVariableTempo: beatRes.isVariableTempo,
    bpmRange: beatRes.bpmRange,
    segmentBpms: beatRes.segmentBpms,
    beatTimestampsSec: gridRes.beatTimestampsSec,
    downbeatTimestampsSec: gridRes.downbeatTimestampsSec,
    grooveProfile: gridRes.grooveProfile,
    integratedRms: energyRes.integratedRms,
    integratedLufs: energyRes.integratedLufs,
    truePeakDb: energyRes.truePeakDb,
    peakLevel: energyRes.peakLevel,
    normGainDb: energyRes.normGainDb,
    hasVocalIntro: vocalRes.hasVocalIntro,
    frameStepSec: energyRes.frameStepSec,
    energyCurve: energyRes.energyCurve,
    bassCurve: energyRes.bassCurve,
    vocalCurve: vocalRes.vocalCurve,
    percussionCurve: energyRes.percussionCurve,
    phrases: phraseRes.phrases,
    breaksSec: energyRes.breaksSec,
    dropsSec: energyRes.dropsSec,
    silences: energyRes.silences,
  };

  if (sig) {
    memoryProfileCache.set(sig, summary);
    // Prune unbounded memory map above 120 tracks
    if (memoryProfileCache.size > 120) {
      const oldestKey = memoryProfileCache.keys().next().value;
      if (oldestKey) memoryProfileCache.delete(oldestKey);
    }
    void saveTrackAnalysisProfile(sig, summary as unknown as Record<string, unknown>);
  }

  return summary;
}

export const TrackAnalyzer = {
  analyzeSync: analyzeTrackBufferSync,
  analyzeAsync: analyzeTrackWithCache,
  getCachedProfileBySignature: (sig: string) => memoryProfileCache.get(sig) ?? null,
};
