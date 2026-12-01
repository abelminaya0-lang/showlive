import { TrackAnalysisProfile, TrackItem } from '../../types/showlive';
import {
  buildTrackAnalysisSignature,
  getTrackAnalysisProfile,
  saveTrackAnalysisProfile,
} from '../../utils/localMediaStore';
import { extractBpmFromTrackName, hasExplicitBpmTag } from '../../utils/bpmUtils';
import { toCamelotCode } from '../../utils/musicalNotes';
import { analyzeBeatgridFromPcm } from './beatgridAnalyzer';
import { detectBpmFromPcm, detectIntroStartSampleFromPcm } from './bpmDetector';
import { AudioBufferLike } from './dspTypes';
import { estimateGenreAndEnergyFromPcm } from './genreClassifier';
import { detectKeyFromPcm } from './keyDetector';
import { analyzePhrasesAndMixPoints } from './phraseDetector';
import { analyzeVocalActivityFromPcm } from './vocalDetector';

const MEMORY_PROFILE_CACHE = new WeakMap<AudioBufferLike, TrackAnalysisProfile>();
const SIGNATURE_MEMORY_CACHE = new Map<string, TrackAnalysisProfile>();

export function analyzeTrackBufferProfile(
  buffer: AudioBufferLike,
  options?: {
    trackId?: string;
    trackName?: string;
    referenceBpm?: number | null;
    explicitBpmPriority?: boolean;
  }
): TrackAnalysisProfile {
  const cachedByBuf = MEMORY_PROFILE_CACHE.get(buffer);
  const trackName = options?.trackName || 'Audio Track';
  const durationSec = buffer.length / buffer.sampleRate;
  const signature = buildTrackAnalysisSignature({
    id: options?.trackId,
    name: trackName,
    durationSec,
  });

  if (cachedByBuf && cachedByBuf.trackSignature === signature) {
    return cachedByBuf;
  }

  const refBpm =
    options?.referenceBpm && options.referenceBpm > 40
      ? options.referenceBpm
      : trackName
      ? extractBpmFromTrackName(trackName)
      : null;

  const introSample = detectIntroStartSampleFromPcm(buffer);
  const bpmRes = detectBpmFromPcm(buffer, refBpm, introSample);
  const effectiveOriginalBpm =
    options?.explicitBpmPriority && refBpm && Math.abs(refBpm - bpmRes.originalBpm) <= 3
      ? refBpm
      : bpmRes.originalBpm;

  const beatgrid = analyzeBeatgridFromPcm(
    buffer,
    bpmRes.introSample,
    effectiveOriginalBpm,
    bpmRes.tempoVariations
  );

  const vocal = analyzeVocalActivityFromPcm(buffer);
  const keyRes = detectKeyFromPcm(buffer);
  const genreRes = estimateGenreAndEnergyFromPcm(
    buffer,
    effectiveOriginalBpm,
    beatgrid.barOffsetSec,
    vocal.vocalRatio,
    trackName
  );
  const phraseRes = analyzePhrasesAndMixPoints(buffer, {
    bpm: effectiveOriginalBpm,
    beatOffsetSec: beatgrid.beatOffsetSec,
    barOffsetSec: beatgrid.barOffsetSec,
    snappedIntroSec: beatgrid.snappedIntroSec,
    vocalTimeline: vocal.vocalTimeline,
  });

  const profile: TrackAnalysisProfile = {
    version: 2,
    trackSignature: signature,
    durationSec: Number(durationSec.toFixed(2)),
    originalBpm: effectiveOriginalBpm,
    bpmConfidence: bpmRes.bpmConfidence,
    bpmSource: bpmRes.bpmSource,
    tempoStability: bpmRes.tempoStability,
    tempoVariations: bpmRes.tempoVariations,
    beatgridSec: beatgrid.beatgridSec,
    downbeatsSec: beatgrid.downbeatsSec,
    beatOffsetSec: beatgrid.beatOffsetSec,
    barOffsetSec: beatgrid.barOffsetSec,
    barsTotal: beatgrid.barsTotal,
    phrases: phraseRes.phrases,
    sections: phraseRes.sections,
    musicalKey: keyRes.musicalKey,
    camelotCode: keyRes.camelotCode,
    keyConfidence: keyRes.keyConfidence,
    energyScore: genreRes.energyScore,
    energyCurve: phraseRes.energyCurve,
    vocalTimeline: vocal.vocalTimeline,
    vocalRatio: vocal.vocalRatio,
    genre: genreRes.genre,
    genreLabel: genreRes.genreLabel,
    perceivedLoudnessLufs: phraseRes.perceivedLoudnessLufs,
    autoGainDb: phraseRes.autoGainDb,
    introStartSec: phraseRes.introStartSec,
    mixInCueSec: phraseRes.mixInCueSec,
    mixOutCueSec: phraseRes.mixOutCueSec,
    outroStartSec: phraseRes.outroStartSec,
    coroStartSec: phraseRes.coroStartSec,
    coroMixOutSec: phraseRes.coroMixOutSec,
    coroDropInSec: phraseRes.coroDropInSec,
    loopStartSec: phraseRes.loopStartSec,
    loopBeats: phraseRes.loopBeats,
    hotCues: phraseRes.hotCues,
    analyzedAt: Date.now(),
  };

  MEMORY_PROFILE_CACHE.set(buffer, profile);
  SIGNATURE_MEMORY_CACHE.set(signature, profile);
  return profile;
}

export async function loadCachedTrackProfile(track: TrackItem): Promise<TrackAnalysisProfile | null> {
  if (track.analysisProfile && track.analysisProfile.version >= 2) {
    return track.analysisProfile;
  }
  const sig = buildTrackAnalysisSignature(track);
  const inMem = SIGNATURE_MEMORY_CACHE.get(sig);
  if (inMem) return inMem;
  const fromDb = await getTrackAnalysisProfile(sig);
  if (fromDb && fromDb.version >= 2) {
    SIGNATURE_MEMORY_CACHE.set(sig, fromDb);
    return fromDb;
  }
  return null;
}

export async function persistTrackProfile(
  track: TrackItem,
  profile: TrackAnalysisProfile
): Promise<void> {
  SIGNATURE_MEMORY_CACHE.set(profile.trackSignature, profile);
  await saveTrackAnalysisProfile(profile.trackSignature, profile);
  const genericSig = buildTrackAnalysisSignature({
    id: track.id,
    name: track.name,
    durationSec: track.durationSec || profile.durationSec,
  });
  if (genericSig !== profile.trackSignature) {
    await saveTrackAnalysisProfile(genericSig, profile);
  }
}

/**
 * Merges a deep TrackAnalysisProfile back onto a TrackItem while preserving demo/tag overrides.
 */
export function applyProfileToTrackItem(
  track: TrackItem,
  profile: TrackAnalysisProfile
): TrackItem {
  const hasTag = hasExplicitBpmTag(track.name);
  const tagBpm = hasTag ? extractBpmFromTrackName(track.name) : null;
  const chosenBpm =
    track.sourceType === 'demo'
      ? track.bpm || profile.originalBpm
      : profile.bpmSource === 'tag_corrected'
      ? profile.originalBpm
      : tagBpm || profile.originalBpm || track.bpm;

  const chosenKey = track.musicalKey || profile.musicalKey;
  return {
    ...track,
    bpm: chosenBpm,
    musicalKey: chosenKey,
    camelotCode: toCamelotCode(chosenKey),
    genre: profile.genre,
    genreLabel: profile.genreLabel,
    perceivedLoudnessLufs: profile.perceivedLoudnessLufs,
    autoGainDb: profile.autoGainDb,
    introStartSec: track.introStartSec ?? profile.introStartSec,
    mixInCueSec: track.mixInCueSec ?? profile.mixInCueSec,
    mixOutCueSec: track.mixOutCueSec ?? profile.mixOutCueSec,
    outroStartSec: track.outroStartSec ?? profile.outroStartSec,
    beatOffsetSec: track.beatOffsetSec ?? profile.beatOffsetSec,
    barOffsetSec: track.barOffsetSec ?? profile.barOffsetSec,
    coroStartSec: track.coroStartSec ?? profile.coroStartSec,
    coroMixOutSec: track.coroMixOutSec ?? profile.coroMixOutSec,
    coroDropInSec: track.coroDropInSec ?? profile.coroDropInSec,
    loopStartSec: track.loopStartSec ?? profile.loopStartSec,
    loopBeats: track.loopBeats ?? profile.loopBeats,
    analysisProfile: profile,
  };
}
