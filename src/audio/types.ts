export type GrooveProfile =
  | 'four-on-floor'
  | 'dembow'
  | 'latin-perc'
  | 'halftime-urban'
  | 'free-melodic';

export type PhraseType =
  | 'intro'
  | 'verse'
  | 'chorus'
  | 'bridge'
  | 'break'
  | 'drop'
  | 'instrumental'
  | 'outro';

export interface MusicalPhrase {
  startSec: number;
  endSec: number;
  energy: number;
  vocalDensity: number;
  bassDensity: number;
  percussionDensity?: number;
  confidence?: number;
  beatsCount?: number;
  barsCount?: number;
  type: PhraseType;
}

export interface PcmAudioLike {
  sampleRate: number;
  length: number;
  numberOfChannels: number;
  getChannelData(channel: number): Float32Array;
}

export interface AudioAnalysisSummary {
  introStartSec: number;
  mixInCueSec: number;
  outroStartSec: number;
  beatOffsetSec: number;
  barOffsetSec: number;
  coroStartSec: number;
  coroMixOutSec: number;
  coroDropInSec: number;
  detectedBpm: number;
  detectedKey?: string;
  camelotCode?: string;
  autoBeats: 4 | 8;
  bpmConfidence: number;
  gridConfidence: number;
  keyConfidence: number;
  structureConfidence?: number;
  isVariableTempo: boolean;
  bpmRange: [number, number];
  segmentBpms: Array<{ timeSec: number; bpm: number; clarity: number }>;
  beatTimestampsSec: number[];
  downbeatTimestampsSec: number[];
  grooveProfile: GrooveProfile;
  integratedRms: number;
  integratedLufs?: number;
  truePeakDb?: number;
  peakLevel: number;
  normGainDb: number;
  hasVocalIntro?: boolean;
  frameStepSec: number;
  energyCurve: number[];
  bassCurve: number[];
  vocalCurve: number[];
  percussionCurve?: number[];
  phrases: MusicalPhrase[];
  breaksSec: number[];
  dropsSec: number[];
  silences: Array<{ startSec: number; endSec: number }>;
}

export type MixTechnique =
  | 'long-blend'
  | 'short-blend'
  | 'bass-swap'
  | 'echo-out'
  | 'delay-transition'
  | 'filter-sweep'
  | 'loop-mix'
  | 'drop-mix'
  | 'vocal-mix'
  | 'half-double-time'
  | 'breakdown-transition'
  | 'clean-cut';

export type SongDurationMode =
  | 'fiesta-rapida'
  | 'discoteca'
  | 'dj-profesional'
  | 'evento-social'
  | 'cancion-completa'
  | 'inteligente-adaptativo';

export type TempoGapTier =
  | '0-3%'
  | '3-6%'
  | '6-10%'
  | '>10%'
  | 'half-double-2:1';
