import {
  ChannelEqState,
  DeckId,
  SamplerPad,
  StemMode,
  TriggerMode,
} from '../types/showlive';
import { analyzeAudioBufferDsp, AudioAnalysisSummary } from './dspAnalyzer';
import { BeatDetector, findZeroCrossing } from './beatDetector';
import { EffectsEngine } from './effectsEngine';
import { TrackAnalyzer } from './trackAnalyzer';
import { encodeWav, synthesizeFxBuffer } from './demoTracks';

export interface DeckWaveformData {
  durationSec: number;
  overviewPeaks: Float32Array; // 240 bins, 0..1 normalized
  overviewBass: Float32Array;  // 240 bins, 0..1 bass-vs-treble weight
  scrollFps: number;
  scrollAmps: Uint8Array;      // 0..255 amplitude envelope at scrollFps
  scrollBass: Uint8Array;      // 0..255 bass weight at scrollFps
}

/**
 * Dual-delay-line Jungle pitch shifter using Web Audio API.
 * Shifts pitch in semitones (-12 to +12) without changing playback tempo.
 */
class JunglePitchShifter {
  public input: GainNode;
  public output: GainNode;
  private bypassGain: GainNode;
  private wetGain: GainNode;
  private delay1: DelayNode;
  private delay2: DelayNode;
  private mod1Gain: GainNode;
  private mod2Gain: GainNode;
  private fade1: GainNode;
  private fade2: GainNode;
  private bufferTime = 0.08; // 80ms grain window

  constructor(ctx: AudioContext) {
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.bypassGain = ctx.createGain();
    this.wetGain = ctx.createGain();

    this.bypassGain.gain.value = 1;
    this.wetGain.gain.value = 0;

    this.input.connect(this.bypassGain);
    this.bypassGain.connect(this.output);

    this.delay1 = ctx.createDelay(1.0);
    this.delay2 = ctx.createDelay(1.0);
    this.delay1.delayTime.value = this.bufferTime * 0.5;
    this.delay2.delayTime.value = this.bufferTime * 0.5;

    this.fade1 = ctx.createGain();
    this.fade2 = ctx.createGain();

    // Create sawtooth ramp buffer & Hann crossfade window buffer
    const sr = ctx.sampleRate;
    const len = 4096;
    const sawBuf = ctx.createBuffer(1, len, sr);
    const saw2Buf = ctx.createBuffer(1, len, sr);
    const win1Buf = ctx.createBuffer(1, len, sr);
    const win2Buf = ctx.createBuffer(1, len, sr);

    const s1 = sawBuf.getChannelData(0);
    const s2 = saw2Buf.getChannelData(0);
    const w1 = win1Buf.getChannelData(0);
    const w2 = win2Buf.getChannelData(0);

    for (let i = 0; i < len; i++) {
      const p1 = i / len;
      const p2 = (p1 + 0.5) % 1;
      s1[i] = p1;
      s2[i] = p2;
      w1[i] = 0.5 * (1 - Math.cos(2 * Math.PI * p1));
      w2[i] = 0.5 * (1 - Math.cos(2 * Math.PI * p2));
    }

    const mod1 = ctx.createBufferSource();
    mod1.buffer = sawBuf;
    mod1.loop = true;

    const mod2 = ctx.createBufferSource();
    mod2.buffer = saw2Buf;
    mod2.loop = true;

    const win1 = ctx.createBufferSource();
    win1.buffer = win1Buf;
    win1.loop = true;

    const win2 = ctx.createBufferSource();
    win2.buffer = win2Buf;
    win2.loop = true;

    this.mod1Gain = ctx.createGain();
    this.mod2Gain = ctx.createGain();
    this.mod1Gain.gain.value = 0;
    this.mod2Gain.gain.value = 0;

    mod1.connect(this.mod1Gain);
    mod2.connect(this.mod2Gain);
    this.mod1Gain.connect(this.delay1.delayTime);
    this.mod2Gain.connect(this.delay2.delayTime);

    win1.connect(this.fade1.gain);
    win2.connect(this.fade2.gain);

    this.input.connect(this.delay1);
    this.input.connect(this.delay2);
    this.delay1.connect(this.fade1);
    this.delay2.connect(this.fade2);
    this.fade1.connect(this.wetGain);
    this.fade2.connect(this.wetGain);
    this.wetGain.connect(this.output);

    const freq = 1 / this.bufferTime;
    const rate = freq * (len / sr);
    mod1.playbackRate.value = rate;
    mod2.playbackRate.value = rate;
    win1.playbackRate.value = rate;
    win2.playbackRate.value = rate;

    const now = ctx.currentTime;
    mod1.start(now);
    mod2.start(now);
    win1.start(now);
    win2.start(now);
    this.modSources = [mod1, mod2, win1, win2];
  }

  private modSources: AudioBufferSourceNode[];

  public setSemitones(semitones: number, ctx: AudioContext) {
    const now = ctx.currentTime;
    if (Math.abs(semitones) < 0.05) {
      this.bypassGain.gain.setTargetAtTime(1, now, 0.02);
      this.wetGain.gain.setTargetAtTime(0, now, 0.02);
      return;
    }

    this.bypassGain.gain.setTargetAtTime(0, now, 0.02);
    this.wetGain.gain.setTargetAtTime(1, now, 0.02);

    const pitchRatio = Math.pow(2, semitones / 12);
    // Delay slope = 1 - pitchRatio; mod amplitude = bufferTime * (1 - pitchRatio)
    const modDepth = this.bufferTime * (1 - pitchRatio);
    this.mod1Gain.gain.setTargetAtTime(modDepth, now, 0.02);
    this.mod2Gain.gain.setTargetAtTime(modDepth, now, 0.02);
  }
}

interface DeckGraph {
  mediaEl: HTMLMediaElement | null;
  sourceNode: MediaElementAudioSourceNode | null;
  pitchShifter: JunglePitchShifter;
  stemInput: GainNode;
  stemOutput: GainNode;
  // Stem processors
  stemDry: GainNode;
  stemInstGroup: GainNode;
  stemVocalGroup: GainNode;
  stemDrumsGroup: GainNode;
  // Loudness Normalization & Headroom
  normGain: GainNode;
  headroomGain: GainNode;
  // Beat-Synced Echo Out FX Bus
  echoSendGain: GainNode;
  echoFilter: BiquadFilterNode;
  echoDelay: DelayNode;
  echoFeedback: GainNode;
  echoWetGain: GainNode;
  // Algorithmic Stereo Reverb FX Bus
  reverbSendGain: GainNode;
  reverbConvolver: ConvolverNode;
  reverbWetGain: GainNode;
  // 3-band EQ + Combo Filter
  eqLow: BiquadFilterNode;
  eqMid: BiquadFilterNode;
  eqHigh: BiquadFilterNode;
  comboFilter: BiquadFilterNode;
  // Gains & Analyser
  channelGain: GainNode;
  crossfadeGain: GainNode;
  cueTapGain: GainNode;
  analyser: AnalyserNode;
  freqData: Uint8Array<ArrayBuffer>;
}

class ShowLiveAudioEngine {
  private ctx: AudioContext | null = null;
  private masterLimiter: DynamicsCompressorNode | null = null;
  private deckMasterDuckGain: GainNode | null = null;
  private masterAnalyser: AnalyserNode | null = null;
  private masterOutGain: GainNode | null = null;
  private cueBusGain: GainNode | null = null;
  private masterFreqData: Uint8Array<ArrayBuffer> = new Uint8Array(new ArrayBuffer(256));
  private silentMasterBins: Uint8Array<ArrayBuffer> = new Uint8Array(new ArrayBuffer(256));
  private samplerGain: GainNode | null = null;
  private decks: Record<DeckId, DeckGraph | null> = { A: null, B: null };
  private channelVolumes: Record<DeckId, number> = { A: 1.0, B: 1.0 };
  private currentCrossfader = 0;
  private deckPflCue: Record<DeckId, boolean> = { A: false, B: false };
  private fxBufferCache = new Map<string, AudioBuffer>();
  private urlBufferCache = new Map<string, AudioBuffer>();
  private urlAnalysisCache = new Map<string, AudioAnalysisSummary>();
  private reverbImpulse: AudioBuffer | null = null;
  private trackDecodeUrls: string[] = [];

  private cacheUrlAnalysis(url: string, summary: AudioAnalysisSummary) {
    this.urlAnalysisCache.delete(url);
    this.urlAnalysisCache.set(url, summary);
    if (this.urlAnalysisCache.size > 100) {
      const oldest = this.urlAnalysisCache.keys().next().value;
      if (oldest) this.urlAnalysisCache.delete(oldest);
    }
  }

  private cacheTrackAudioBuffer(url: string, buffer: AudioBuffer) {
    this.urlBufferCache.set(url, buffer);
    this.trackDecodeUrls = this.trackDecodeUrls.filter((u) => u !== url);
    this.trackDecodeUrls.push(url);
    while (this.trackDecodeUrls.length > 8) {
      const oldest = this.trackDecodeUrls.shift();
      if (oldest) {
        this.urlBufferCache.delete(oldest);
      }
    }
  }
  private urlWaveformCache = new Map<string, DeckWaveformData>();
  private waveformUrls: string[] = [];
  private waveformListeners = new Set<() => void>();
  private bufferWaveformCache = new WeakMap<AudioBuffer, DeckWaveformData>();
  private bufferAnalysisCache = new WeakMap<AudioBuffer, AudioAnalysisSummary>();
  private mediaSourceMap = new WeakMap<HTMLMediaElement, MediaElementAudioSourceNode>();
  private activePadSources = new Map<number, AudioBufferSourceNode[]>();
  private activeLoopPadIds = new Set<number>();
  private deckLoops: Record<
    DeckId,
    {
      source: AudioBufferSourceNode;
      startSec: number;
      loopDurSec: number;
      startedCtxTime: number;
      bpm: number;
      totalDuration: number;
    } | null
  > = { A: null, B: null };
  private activeDuckingSources = new Set<AudioBufferSourceNode>();
  private autoControlledDecks = new Set<DeckId>();
  private autoDuckEnabled = true;
  private isDuckingActive = false;
  private duckListeners = new Set<(ducking: boolean) => void>();
  private padListeners = new Set<(activeIds: number[], loopingIds: number[]) => void>();

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      this.ctx = new AudioCtx();

      this.masterLimiter = this.ctx.createDynamicsCompressor();
      this.masterLimiter.threshold.value = -2;
      this.masterLimiter.knee.value = 6;
      this.masterLimiter.ratio.value = 8;
      this.masterLimiter.attack.value = 0.003;
      this.masterLimiter.release.value = 0.15;

      this.deckMasterDuckGain = this.ctx.createGain();
      this.deckMasterDuckGain.gain.value = 1.0;
      this.deckMasterDuckGain.connect(this.masterLimiter);

      this.masterAnalyser = this.ctx.createAnalyser();
      this.masterAnalyser.fftSize = 512;
      this.masterAnalyser.smoothingTimeConstant = 0.74;
      this.masterFreqData = new Uint8Array(
        new ArrayBuffer(this.masterAnalyser.frequencyBinCount)
      );

      this.masterOutGain = this.ctx.createGain();
      this.masterOutGain.gain.value = 1.0;

      this.cueBusGain = this.ctx.createGain();
      this.cueBusGain.gain.value = 1.0;
      this.cueBusGain.connect(this.ctx.destination);

      this.masterLimiter.connect(this.masterAnalyser);
      this.masterAnalyser.connect(this.masterOutGain);
      this.masterOutGain.connect(this.ctx.destination);

      this.samplerGain = this.ctx.createGain();
      this.samplerGain.gain.value = 0.95;
      this.samplerGain.connect(this.masterLimiter);
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  public resume() {
    this.ensureContext();
  }

  private ensureDeckGraph(deckId: DeckId): DeckGraph {
    const ctx = this.ensureContext();
    const existing = this.decks[deckId];
    if (existing) return existing;

    const pitchShifter = new JunglePitchShifter(ctx);
    const stemInput = ctx.createGain();
    const stemOutput = ctx.createGain();

    // 1. Full dry path
    const stemDry = ctx.createGain();
    stemDry.gain.value = 1;
    stemInput.connect(stemDry);
    stemDry.connect(stemOutput);

    // 2. Instrumental / Pista Sin Voz (100% Mid-Side center vocal cancellation + mono bass anchor + notched body/air rescue)
    const stemInstGroup = ctx.createGain();
    stemInstGroup.gain.value = 0;

    const splitter = ctx.createChannelSplitter(2);
    const merger = ctx.createChannelMerger(2);
    const invR = ctx.createGain();
    invR.gain.value = -1.0;
    const invL = ctx.createGain();
    invL.gain.value = -1.0;

    stemInput.connect(splitter);
    splitter.connect(merger, 0, 0);
    splitter.connect(invR, 1);
    invR.connect(merger, 0, 0);

    splitter.connect(merger, 1, 1);
    splitter.connect(invL, 0);
    invL.connect(merger, 0, 1);

    // Stereo sides (L - R / R - L) above 180 Hz at +1.7dB stage presence
    const sideHighpass = ctx.createBiquadFilter();
    sideHighpass.type = 'highpass';
    sideHighpass.frequency.value = 180;
    sideHighpass.Q.value = 0.707;
    const sideWidthGain = ctx.createGain();
    sideWidthGain.gain.value = 1.22;
    merger.connect(sideHighpass);
    sideHighpass.connect(sideWidthGain);
    sideWidthGain.connect(stemInstGroup);

    // Mono-summed Low Bass & Kick punch (< 180 Hz)
    const bassMonoL = ctx.createGain();
    bassMonoL.gain.value = 0.5;
    const bassMonoR = ctx.createGain();
    bassMonoR.gain.value = 0.5;
    const bassAnchor = ctx.createBiquadFilter();
    bassAnchor.type = 'lowpass';
    bassAnchor.frequency.value = 180;
    bassAnchor.Q.value = 0.707;
    const bassAnchorGain = ctx.createGain();
    bassAnchorGain.gain.value = 0.95;
    splitter.connect(bassMonoL, 0);
    splitter.connect(bassMonoR, 1);
    bassMonoL.connect(bassAnchor);
    bassMonoR.connect(bassAnchor);
    bassAnchor.connect(bassAnchorGain);
    bassAnchorGain.connect(stemInstGroup);

    // Vocal-notched harmonic rescue (keeps narrow-stereo/mono backing tracks musical without vocal core)
    const vocalNotchLow = ctx.createBiquadFilter();
    vocalNotchLow.type = 'peaking';
    vocalNotchLow.frequency.value = 950;
    vocalNotchLow.Q.value = 0.8;
    vocalNotchLow.gain.value = -15;
    const vocalNotchHi = ctx.createBiquadFilter();
    vocalNotchHi.type = 'peaking';
    vocalNotchHi.frequency.value = 2450;
    vocalNotchHi.Q.value = 0.9;
    vocalNotchHi.gain.value = -16;
    const bodyRescueGain = ctx.createGain();
    bodyRescueGain.gain.value = 0.18;
    stemInput.connect(vocalNotchLow);
    vocalNotchLow.connect(vocalNotchHi);
    vocalNotchHi.connect(bodyRescueGain);
    bodyRescueGain.connect(stemInstGroup);

    // High-frequency cymbal & hi-hat shimmer (> 9.2 kHz)
    const airHighpass = ctx.createBiquadFilter();
    airHighpass.type = 'highpass';
    airHighpass.frequency.value = 9200;
    const airGain = ctx.createGain();
    airGain.gain.value = 0.3;
    stemInput.connect(airHighpass);
    airHighpass.connect(airGain);
    airGain.connect(stemInstGroup);
    stemInstGroup.connect(stemOutput);

    // 3. Vocals (Center bandpass emphasis)
    const stemVocalGroup = ctx.createGain();
    stemVocalGroup.gain.value = 0;
    const vocalBp = ctx.createBiquadFilter();
    vocalBp.type = 'bandpass';
    vocalBp.frequency.value = 1350;
    vocalBp.Q.value = 0.75;
    const vocalGainBoost = ctx.createGain();
    vocalGainBoost.gain.value = 1.65;
    stemInput.connect(vocalBp);
    vocalBp.connect(vocalGainBoost);
    vocalGainBoost.connect(stemVocalGroup);
    stemVocalGroup.connect(stemOutput);

    // 4. Drums & Bass (Low punch + High crisp)
    const stemDrumsGroup = ctx.createGain();
    stemDrumsGroup.gain.value = 0;
    const drumsLow = ctx.createBiquadFilter();
    drumsLow.type = 'lowpass';
    drumsLow.frequency.value = 240;
    const drumsHigh = ctx.createBiquadFilter();
    drumsHigh.type = 'highpass';
    drumsHigh.frequency.value = 4800;
    stemInput.connect(drumsLow);
    stemInput.connect(drumsHigh);
    drumsLow.connect(stemDrumsGroup);
    drumsHigh.connect(stemDrumsGroup);
    stemDrumsGroup.connect(stemOutput);

    // Loudness normalization & live headroom protection
    const normGain = ctx.createGain();
    normGain.gain.value = 1.0;

    const headroomGain = ctx.createGain();
    headroomGain.gain.value = 1.0;

    // Beat-Synced Echo Out FX chain (post-filter so echoes ring naturally after dry fader drops to 0)
    const echoSendGain = ctx.createGain();
    echoSendGain.gain.value = 0;

    const echoFilter = ctx.createBiquadFilter();
    echoFilter.type = 'bandpass';
    echoFilter.frequency.value = 1350;
    echoFilter.Q.value = 0.55;

    const echoDelay = ctx.createDelay(2.0);
    echoDelay.delayTime.value = 0.375;

    const echoFeedback = ctx.createGain();
    echoFeedback.gain.value = 0.44;

    const echoWetGain = ctx.createGain();
    echoWetGain.gain.value = 0;

    // Algorithmic Stereo Club Reverb FX Bus (post-filter so reverb rings smoothly when channel fader closes)
    const reverbSendGain = ctx.createGain();
    reverbSendGain.gain.value = 0;

    if (!this.reverbImpulse) {
      const ir = EffectsEngine.buildReverbImpulseResponse(ctx.sampleRate, 1.65, 2.6);
      const irBuf = ctx.createBuffer(2, ir.length, ctx.sampleRate);
      irBuf.copyToChannel(new Float32Array(ir.left), 0);
      irBuf.copyToChannel(new Float32Array(ir.right), 1);
      this.reverbImpulse = irBuf;
    }
    const reverbConvolver = ctx.createConvolver();
    reverbConvolver.buffer = this.reverbImpulse;

    const reverbWetGain = ctx.createGain();
    reverbWetGain.gain.value = 0;

    // 3-Band EQ
    const eqLow = ctx.createBiquadFilter();
    eqLow.type = 'lowshelf';
    eqLow.frequency.value = 250;

    const eqMid = ctx.createBiquadFilter();
    eqMid.type = 'peaking';
    eqMid.frequency.value = 1000;
    eqMid.Q.value = 1.0;

    const eqHigh = ctx.createBiquadFilter();
    eqHigh.type = 'highshelf';
    eqHigh.frequency.value = 3200;

    const comboFilter = ctx.createBiquadFilter();
    comboFilter.type = 'allpass';
    comboFilter.frequency.value = 1000;
    comboFilter.Q.value = 1.2;

    const channelGain = ctx.createGain();
    channelGain.gain.value = 1.0;

    const crossfadeGain = ctx.createGain();
    crossfadeGain.gain.value = 1.0;

    const cueTapGain = ctx.createGain();
    cueTapGain.gain.value = 0;

    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.78;
    const freqData = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));

    pitchShifter.output.connect(stemInput);
    stemOutput.connect(normGain);
    normGain.connect(headroomGain);
    headroomGain.connect(eqLow);
    eqLow.connect(eqMid);
    eqMid.connect(eqHigh);
    eqHigh.connect(comboFilter);

    // Dry channel & PFL cue
    comboFilter.connect(channelGain);
    comboFilter.connect(cueTapGain);
    cueTapGain.connect(this.cueBusGain!);
    channelGain.connect(crossfadeGain);

    // Echo Out feedback loop & wet bus
    comboFilter.connect(echoSendGain);
    echoSendGain.connect(echoDelay);
    echoDelay.connect(echoFeedback);
    echoFeedback.connect(echoFilter);
    echoFilter.connect(echoDelay);
    echoDelay.connect(echoWetGain);
    echoWetGain.connect(crossfadeGain);

    // Stereo Reverb FX bus
    comboFilter.connect(reverbSendGain);
    reverbSendGain.connect(reverbConvolver);
    reverbConvolver.connect(reverbWetGain);
    reverbWetGain.connect(crossfadeGain);

    crossfadeGain.connect(analyser);
    analyser.connect(this.deckMasterDuckGain || this.masterLimiter!);

    const graph: DeckGraph = {
      mediaEl: null,
      sourceNode: null,
      pitchShifter,
      stemInput,
      stemOutput,
      stemDry,
      stemInstGroup,
      stemVocalGroup,
      stemDrumsGroup,
      normGain,
      headroomGain,
      echoSendGain,
      echoFilter,
      echoDelay,
      echoFeedback,
      echoWetGain,
      reverbSendGain,
      reverbConvolver,
      reverbWetGain,
      eqLow,
      eqMid,
      eqHigh,
      comboFilter,
      channelGain,
      crossfadeGain,
      cueTapGain,
      analyser,
      freqData,
    };
    this.decks[deckId] = graph;
    this.refreshCueRouting();
    return graph;
  }

  public attachMediaElement(deckId: DeckId, mediaEl: HTMLMediaElement) {
    const ctx = this.ensureContext();
    const graph = this.ensureDeckGraph(deckId);
    if (graph.mediaEl === mediaEl && graph.sourceNode) {
      return;
    }
    try {
      if (graph.sourceNode && graph.sourceNode !== this.mediaSourceMap.get(mediaEl)) {
        graph.sourceNode.disconnect();
      }
      let source = this.mediaSourceMap.get(mediaEl);
      if (!source) {
        source = ctx.createMediaElementSource(mediaEl);
        this.mediaSourceMap.set(mediaEl, source);
      } else {
        try {
          source.disconnect();
        } catch {
          // Ignore disconnect errors if not currently connected
        }
      }
      source.connect(graph.pitchShifter.input);
      graph.mediaEl = mediaEl;
      graph.sourceNode = source;
    } catch {
      // Ignore unexpected media source binding error
    }
  }

  public setDeckPitch(deckId: DeckId, semitones: number) {
    const ctx = this.ensureContext();
    const graph = this.ensureDeckGraph(deckId);
    graph.pitchShifter.setSemitones(semitones, ctx);
  }

  public setDeckStemMode(deckId: DeckId, mode: StemMode) {
    const ctx = this.ensureContext();
    const graph = this.ensureDeckGraph(deckId);
    const now = ctx.currentTime;
    graph.stemDry.gain.setTargetAtTime(mode === 'full' ? 1 : 0, now, 0.03);
    graph.stemInstGroup.gain.setTargetAtTime(mode === 'instrumental' ? 1 : 0, now, 0.03);
    graph.stemVocalGroup.gain.setTargetAtTime(mode === 'vocals' ? 1 : 0, now, 0.03);
    graph.stemDrumsGroup.gain.setTargetAtTime(mode === 'drums_bass' ? 1 : 0, now, 0.03);
  }

  public setDeckStemMix(
    deckId: DeckId,
    weights: { dry: number; instrumental: number; vocals: number; drumsBass: number },
    glideSec = 0.06
  ) {
    const ctx = this.ensureContext();
    const graph = this.ensureDeckGraph(deckId);
    const now = ctx.currentTime;
    const tc = Math.max(0.015, glideSec);
    graph.stemDry.gain.setTargetAtTime(Math.max(0, Math.min(1.2, weights.dry)), now, tc);
    graph.stemInstGroup.gain.setTargetAtTime(Math.max(0, Math.min(1.2, weights.instrumental)), now, tc);
    graph.stemVocalGroup.gain.setTargetAtTime(Math.max(0, Math.min(1.2, weights.vocals)), now, tc);
    graph.stemDrumsGroup.gain.setTargetAtTime(Math.max(0, Math.min(1.2, weights.drumsBass)), now, tc);
  }

  public setDeckLoudnessNormDb(deckId: DeckId, gainDb: number) {
    const ctx = this.ensureContext();
    const graph = this.ensureDeckGraph(deckId);
    const clampedDb = Math.max(-9, Math.min(5.5, Number.isFinite(gainDb) ? gainDb : 0));
    const lin = Math.pow(10, clampedDb / 20);
    graph.normGain.gain.setTargetAtTime(lin, ctx.currentTime, 0.08);
  }

  public setDeckHeadroomTrim(deckId: DeckId, multiplier: number) {
    const ctx = this.ensureContext();
    const graph = this.ensureDeckGraph(deckId);
    const clamped = Math.max(0.65, Math.min(1.0, Number.isFinite(multiplier) ? multiplier : 1));
    graph.headroomGain.gain.setTargetAtTime(clamped, ctx.currentTime, 0.04);
  }

  public setDeckEchoOut(
    deckId: DeckId,
    options: {
      active: boolean;
      bpm?: number;
      echoBeats?: 0.5 | 0.75;
      sendLevel?: number;
      wetLevel?: number;
      feedback?: number;
    }
  ) {
    const ctx = this.ensureContext();
    const graph = this.ensureDeckGraph(deckId);
    const now = ctx.currentTime;
    if (options.active) {
      const bpm = Math.max(55, Math.min(190, options.bpm || 105));
      const beats = options.echoBeats ?? 0.75;
      const delaySec = Math.max(0.12, Math.min(1.4, (60 / bpm) * beats));
      graph.echoDelay.delayTime.setTargetAtTime(delaySec, now, 0.02);
      graph.echoFeedback.gain.setTargetAtTime(
        Math.max(0, Math.min(0.62, options.feedback ?? 0.45)),
        now,
        0.03
      );
      graph.echoSendGain.gain.setTargetAtTime(
        Math.max(0, Math.min(1.0, options.sendLevel ?? 0.85)),
        now,
        0.025
      );
      graph.echoWetGain.gain.setTargetAtTime(
        Math.max(0, Math.min(0.95, options.wetLevel ?? 0.74)),
        now,
        0.03
      );
    } else {
      graph.echoSendGain.gain.setTargetAtTime(0, now, 0.03);
      graph.echoFeedback.gain.setTargetAtTime(0, now, 0.06);
      graph.echoWetGain.gain.setTargetAtTime(0, now, 0.08);
    }
  }

  public setDeckReverb(
    deckId: DeckId,
    options: {
      active: boolean;
      sendLevel?: number;
      wetLevel?: number;
    }
  ) {
    const ctx = this.ensureContext();
    const graph = this.ensureDeckGraph(deckId);
    const now = ctx.currentTime;
    if (options.active) {
      graph.reverbSendGain.gain.setTargetAtTime(
        Math.max(0, Math.min(1.0, options.sendLevel ?? 0.5)),
        now,
        0.03
      );
      graph.reverbWetGain.gain.setTargetAtTime(
        Math.max(0, Math.min(0.85, options.wetLevel ?? 0.3)),
        now,
        0.04
      );
    } else {
      graph.reverbSendGain.gain.setTargetAtTime(0, now, 0.04);
      graph.reverbWetGain.gain.setTargetAtTime(0, now, 0.08);
    }
  }

  public getAudioContextTime(): number {
    return this.ctx ? this.ctx.currentTime : performance.now() / 1000;
  }

  public getMasterLimiterReduction(): number {
    return this.masterLimiter ? this.masterLimiter.reduction : 0;
  }

  public getCachedUrlAnalysis(url?: string | null): AudioAnalysisSummary | null {
    if (!url) return null;
    const cached = this.urlAnalysisCache.get(url);
    if (cached) return cached;
    const buf = this.urlBufferCache.get(url);
    if (buf) {
      const a = this.analyzeBufferIntro(buf);
      this.cacheUrlAnalysis(url, a);
      return a;
    }
    return null;
  }

  public setDeckAutoControlled(deckId: DeckId, active: boolean) {
    if (active) {
      this.autoControlledDecks.add(deckId);
    } else {
      this.autoControlledDecks.delete(deckId);
    }
  }

  public isDeckAutoControlled(deckId: DeckId): boolean {
    return this.autoControlledDecks.has(deckId);
  }

  public setDeckPlaybackRate(deckId: DeckId, rate: number, preservePitch = true) {
    const graph = this.decks[deckId];
    const clamped = Math.max(0.75, Math.min(1.35, Number.isFinite(rate) ? rate : 1));
    const loop = this.deckLoops[deckId];
    if (loop && this.ctx) {
      try {
        loop.source.playbackRate.setTargetAtTime(clamped, this.ctx.currentTime, 0.02);
      } catch {
        // Ignore stopped loop
      }
    }
    const el = graph?.mediaEl;
    if (!el) return;
    try {
      (el as any).preservesPitch = preservePitch;
      (el as any).mozPreservesPitch = preservePitch;
      (el as any).webkitPreservesPitch = preservePitch;
      if (Math.abs(el.playbackRate - clamped) > 0.0004) {
        el.playbackRate = clamped;
      }
    } catch {
      // Ignore media elements not yet ready
    }
  }

  public getDeckMediaElement(deckId: DeckId): HTMLMediaElement | null {
    return this.decks[deckId]?.mediaEl || null;
  }

  public async waitForDeckReadyAndSeek(
    deckId: DeckId,
    targetSec: number,
    playbackRate: number,
    preservePitch = true,
    expectedSrc?: string | null
  ): Promise<HTMLMediaElement | null> {
    this.ensureContext();
    const waitStart = performance.now();
    let el = this.decks[deckId]?.mediaEl || null;

    // Wait up to 2500ms for React to mount/attach the updated <video> element
    while (
      performance.now() - waitStart < 2500 &&
      (!el || (expectedSrc && el.getAttribute('src') !== expectedSrc && el.currentSrc !== expectedSrc))
    ) {
      await new Promise((r) => window.setTimeout(r, 25));
      el = this.decks[deckId]?.mediaEl || null;
    }
    if (!el) return null;

    // Wait up to 4000ms for metadata so seeking works reliably
    if (el.readyState < 1 && !el.error) {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          el?.removeEventListener('loadedmetadata', finish);
          el?.removeEventListener('canplay', finish);
          el?.removeEventListener('error', finish);
          resolve();
        };
        el!.addEventListener('loadedmetadata', finish);
        el!.addEventListener('canplay', finish);
        el!.addEventListener('error', finish);
        window.setTimeout(finish, 4000);
      });
    }
    if (el.error) return null;

    const clampedRate = Math.max(
      0.75,
      Math.min(1.35, Number.isFinite(playbackRate) ? playbackRate : 1)
    );
    try {
      (el as any).preservesPitch = preservePitch;
      (el as any).mozPreservesPitch = preservePitch;
      (el as any).webkitPreservesPitch = preservePitch;
      el.playbackRate = clampedRate;
    } catch {
      // Ignore
    }

    const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 9999;
    const safeSeek = Math.max(0, Math.min(Math.max(0, dur - 0.5), targetSec));

    if (el.readyState >= 2 && Math.abs(el.currentTime - safeSeek) <= 0.12) {
      return el;
    }

    if (el.readyState >= 1 && Math.abs(el.currentTime - safeSeek) > 0.08) {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          el?.removeEventListener('seeked', finish);
          resolve();
        };
        el!.addEventListener('seeked', finish);
        try {
          el!.currentTime = safeSeek;
        } catch {
          finish();
          return;
        }
        window.setTimeout(finish, 260);
      });
    }

    // Wait briefly until HAVE_CURRENT_DATA (readyState >= 2) so playback starts without silence
    if (el.readyState < 2) {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          el?.removeEventListener('canplay', finish);
          el?.removeEventListener('loadeddata', finish);
          el?.removeEventListener('error', finish);
          resolve();
        };
        el!.addEventListener('canplay', finish);
        el!.addEventListener('loadeddata', finish);
        el!.addEventListener('error', finish);
        window.setTimeout(finish, 1400);
      });
    }

    return el;
  }

  public async playDeckMediaSynced(
    deckId: DeckId,
    playbackRate: number,
    preservePitch = true
  ): Promise<boolean> {
    const ctx = this.ensureContext();
    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => {});
    }
    const el = this.decks[deckId]?.mediaEl;
    if (!el) return false;
    this.setDeckPlaybackRate(deckId, playbackRate, preservePitch);
    try {
      await el.play();
      return !el.paused;
    } catch {
      return false;
    }
  }

  private refreshCueRouting() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const norm = (Math.max(-1, Math.min(1, this.currentCrossfader)) + 1) * 0.5;
    const xfGain: Record<DeckId, number> = {
      A: Math.cos(norm * 0.5 * Math.PI),
      B: Math.cos((1 - norm) * 0.5 * Math.PI),
    };

    let anyOffAirCue = false;
    (['A', 'B'] as DeckId[]).forEach((id) => {
      const graph = this.decks[id];
      if (!graph) return;
      const enabled = this.deckPflCue[id];
      const effOnAir = Math.max(0, Math.min(1.2, this.channelVolumes[id] * xfGain[id]));
      if (enabled && effOnAir < 0.45) {
        anyOffAirCue = true;
      }
      // Full pre-fader audition when channel/crossfader is closed; tapers cleanly once brought on-air
      const cueGain = enabled
        ? Number(Math.max(0.06, 0.92 * (1 - Math.min(1, effOnAir * 1.15))).toFixed(3))
        : 0;
      graph.cueTapGain.gain.setTargetAtTime(cueGain, now, 0.02);
    });

    if (this.masterOutGain) {
      this.masterOutGain.gain.setTargetAtTime(anyOffAirCue ? 0.62 : 1.0, now, 0.03);
    }
  }

  public setDeckPflCue(deckId: DeckId, enabled: boolean) {
    this.ensureContext();
    this.ensureDeckGraph(deckId);
    this.deckPflCue[deckId] = enabled;
    this.refreshCueRouting();
  }

  public getDeckPflCue(deckId: DeckId): boolean {
    return this.deckPflCue[deckId];
  }

  public updateChannelEq(deckId: DeckId, eq: ChannelEqState) {
    const ctx = this.ensureContext();
    const graph = this.ensureDeckGraph(deckId);
    const now = ctx.currentTime;
    this.channelVolumes[deckId] = eq.volume;
    graph.eqLow.gain.setTargetAtTime(eq.low, now, 0.02);
    graph.eqMid.gain.setTargetAtTime(eq.mid, now, 0.02);
    graph.eqHigh.gain.setTargetAtTime(eq.high, now, 0.02);
    graph.channelGain.gain.setTargetAtTime(eq.volume, now, 0.02);

    const f = eq.filter ?? 0;
    if (Math.abs(f) < 0.04) {
      graph.comboFilter.type = 'allpass';
      graph.comboFilter.Q.setTargetAtTime(0.7, now, 0.02);
    } else if (f < 0) {
      graph.comboFilter.type = 'lowpass';
      // -0.04 -> 18000 Hz, -1 -> 200 Hz (exponential sweep)
      const amt = Math.min(1, Math.abs(f));
      const freq = 18000 * Math.pow(200 / 18000, amt);
      graph.comboFilter.frequency.setTargetAtTime(freq, now, 0.02);
      graph.comboFilter.Q.setTargetAtTime(2.2, now, 0.02);
    } else {
      graph.comboFilter.type = 'highpass';
      // +0.04 -> 30 Hz, +1 -> 4800 Hz
      const amt = Math.min(1, f);
      const freq = 30 * Math.pow(4800 / 30, amt);
      graph.comboFilter.frequency.setTargetAtTime(freq, now, 0.02);
      graph.comboFilter.Q.setTargetAtTime(2.2, now, 0.02);
    }
    this.refreshCueRouting();
  }

  public updateCrossfader(crossfader: number) {
    const ctx = this.ensureContext();
    const graphA = this.ensureDeckGraph('A');
    const graphB = this.ensureDeckGraph('B');
    const now = ctx.currentTime;
    this.currentCrossfader = crossfader;
    // Equal power crossfader: crossfader in [-1, 1] -> norm in [0, 1]
    const norm = (Math.max(-1, Math.min(1, crossfader)) + 1) * 0.5;
    const gainA = Math.cos(norm * 0.5 * Math.PI);
    const gainB = Math.cos((1 - norm) * 0.5 * Math.PI);
    graphA.crossfadeGain.gain.setTargetAtTime(gainA, now, 0.02);
    graphB.crossfadeGain.gain.setTargetAtTime(gainB, now, 0.02);
    this.refreshCueRouting();
  }

  public async startDeckIntroLoop(
    deckId: DeckId,
    url: string,
    overrideBpm?: number,
    beats: 1 | 2 | 4 | 8 = 4,
    overrideStartSec?: number,
    initialRate = 1
  ): Promise<{
    startSec: number;
    endSec: number;
    bpm: number;
    totalDuration: number;
  } | null> {
    if (!url) return null;
    const ctx = this.ensureContext();
    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => {});
    }
    const graph = this.ensureDeckGraph(deckId);
    this.stopDeckIntroLoop(deckId);

    let buffer = this.urlBufferCache.get(url);
    if (!buffer) {
      try {
        const res = await fetch(url);
        const arr = await res.arrayBuffer();
        buffer = await ctx.decodeAudioData(arr);
        this.urlBufferCache.set(url, buffer);
      } catch {
        return null;
      }
    }

    const analysis = this.analyzeBufferIntro(buffer);
    const startSec =
      typeof overrideStartSec === 'number' && Number.isFinite(overrideStartSec) && overrideStartSec >= 0
        ? Math.min(Math.max(0, buffer.duration - 0.5), overrideStartSec)
        : analysis.introStartSec;
    const bpm =
      overrideBpm && overrideBpm >= 50 && overrideBpm <= 200
        ? Math.round(overrideBpm)
        : analysis.detectedBpm;

    const loopBuf = this.createBeatLoopBuffer(
      ctx,
      buffer,
      beats,
      bpm,
      startSec
    );

    const src = ctx.createBufferSource();
    src.buffer = loopBuf;
    src.loop = true;
    src.loopStart = 0;
    src.loopEnd = loopBuf.duration;
    const safeRate = Math.max(0.75, Math.min(1.35, Number.isFinite(initialRate) ? initialRate : 1));
    src.playbackRate.value = safeRate;
    src.connect(graph.pitchShifter.input);

    const startedCtxTime = ctx.currentTime;
    src.start(startedCtxTime);

    this.deckLoops[deckId] = {
      source: src,
      startSec,
      loopDurSec: loopBuf.duration,
      startedCtxTime,
      bpm,
      totalDuration: buffer.duration,
    };

    return {
      startSec,
      endSec: startSec + loopBuf.duration,
      bpm,
      totalDuration: buffer.duration,
    };
  }

  public isDeckIntroLoopActive(deckId: DeckId): boolean {
    return this.deckLoops[deckId] !== null;
  }

  public getDeckIntroLoopPosition(deckId: DeckId): number | null {
    const loop = this.deckLoops[deckId];
    if (!loop || !this.ctx) return null;
    const elapsed = Math.max(0, this.ctx.currentTime - loop.startedCtxTime);
    return loop.startSec + (elapsed % Math.max(0.05, loop.loopDurSec));
  }

  public stopDeckIntroLoop(deckId: DeckId): number | null {
    const loop = this.deckLoops[deckId];
    if (!loop) return null;
    const resumeSec = this.getDeckIntroLoopPosition(deckId) ?? loop.startSec;
    this.deckLoops[deckId] = null;
    try {
      loop.source.stop();
    } catch {
      // Already stopped
    }
    try {
      loop.source.disconnect();
    } catch {
      // Ignore disconnect errors
    }
    return resumeSec;
  }

  public getDeckFrequencyData(deckId: DeckId): { bins: Uint8Array; level: number } {
    const graph = this.decks[deckId];
    if (!graph) {
      return { bins: new Uint8Array(64), level: 0 };
    }
    graph.analyser.getByteFrequencyData(graph.freqData);
    let sum = 0;
    const len = graph.freqData.length;
    for (let i = 0; i < len; i++) {
      sum += graph.freqData[i];
    }
    const level = Math.min(1, sum / (len * 180));
    return { bins: graph.freqData, level };
  }

  public getMasterSpectrumData(): {
    bins: Uint8Array;
    bass: number;
    mid: number;
    treble: number;
    peak: number;
    sampleRate: number;
    isActive: boolean;
  } {
    if (!this.masterAnalyser || !this.ctx) {
      return {
        bins: this.silentMasterBins,
        bass: 0,
        mid: 0,
        treble: 0,
        peak: 0,
        sampleRate: 48000,
        isActive: false,
      };
    }

    this.masterAnalyser.getByteFrequencyData(this.masterFreqData);
    const data = this.masterFreqData;
    const binCount = data.length;
    const sampleRate = this.ctx.sampleRate || 48000;
    const binHz = sampleRate / this.masterAnalyser.fftSize;

    const bassStart = Math.max(0, Math.floor(20 / binHz));
    const bassEnd = Math.max(bassStart + 1, Math.min(binCount - 1, Math.ceil(250 / binHz)));
    const midEnd = Math.max(bassEnd + 1, Math.min(binCount - 1, Math.ceil(2500 / binHz)));
    const trebleEnd = Math.max(midEnd + 1, Math.min(binCount - 1, Math.ceil(16000 / binHz)));

    let bassSum = 0;
    let bassMax = 0;
    for (let i = bassStart; i <= bassEnd; i++) {
      const v = data[i];
      bassSum += v;
      if (v > bassMax) bassMax = v;
    }
    const bassAvg = bassSum / ((bassEnd - bassStart + 1) * 255);
    const bass = Math.min(1, bassAvg * 0.65 + (bassMax / 255) * 0.35);

    let midSum = 0;
    let midMax = 0;
    for (let i = bassEnd + 1; i <= midEnd; i++) {
      const v = data[i];
      midSum += v;
      if (v > midMax) midMax = v;
    }
    const midAvg = midSum / (Math.max(1, midEnd - bassEnd) * 255);
    const mid = Math.min(1, midAvg * 0.72 + (midMax / 255) * 0.38);

    let trebleSum = 0;
    let trebleMax = 0;
    for (let i = midEnd + 1; i <= trebleEnd; i++) {
      const v = data[i];
      trebleSum += v;
      if (v > trebleMax) trebleMax = v;
    }
    const trebleAvg = trebleSum / (Math.max(1, trebleEnd - midEnd) * 255);
    const treble = Math.min(1, trebleAvg * 0.9 + (trebleMax / 255) * 0.48);

    const peak = Math.max(bassMax, midMax, trebleMax) / 255;

    return {
      bins: data,
      bass,
      mid,
      treble,
      peak,
      sampleRate,
      isActive: true,
    };
  }

  // --- AUTO-DUCKING & LOOPING SAMPLER ENGINE ---
  public setAutoDuckEnabled(enabled: boolean) {
    this.autoDuckEnabled = enabled;
    this.updateDuckState();
  }

  public getAutoDuckEnabled(): boolean {
    return this.autoDuckEnabled;
  }

  public subscribeDuckState(cb: (ducking: boolean) => void): () => void {
    this.duckListeners.add(cb);
    cb(this.isDuckingActive);
    return () => {
      this.duckListeners.delete(cb);
    };
  }

  public subscribePadState(
    cb: (activeIds: number[], loopingIds: number[]) => void
  ): () => void {
    this.padListeners.add(cb);
    cb(this.getActivePadIds(), Array.from(this.activeLoopPadIds));
    return () => {
      this.padListeners.delete(cb);
    };
  }

  private getActivePadIds(): number[] {
    const ids: number[] = [];
    this.activePadSources.forEach((list, padId) => {
      if (list.length > 0) ids.push(padId);
    });
    return ids;
  }

  private emitPadState() {
    const activeIds = this.getActivePadIds();
    const loopingIds = Array.from(this.activeLoopPadIds);
    this.padListeners.forEach((cb) => cb(activeIds, loopingIds));
  }

  private updateDuckState() {
    const shouldDuck = this.autoDuckEnabled && this.activeDuckingSources.size > 0;
    if (this.ctx && this.deckMasterDuckGain) {
      const now = this.ctx.currentTime;
      if (shouldDuck) {
        this.deckMasterDuckGain.gain.setTargetAtTime(0.28, now, 0.035);
      } else {
        this.deckMasterDuckGain.gain.setTargetAtTime(1.0, now, 0.22);
      }
    }
    if (shouldDuck !== this.isDuckingActive) {
      this.isDuckingActive = shouldDuck;
      this.duckListeners.forEach((cb) => cb(shouldDuck));
    }
  }

  public analyzeBufferIntro(buffer: AudioBuffer): AudioAnalysisSummary {
    const cached = this.bufferAnalysisCache.get(buffer);
    if (cached) return cached;

    const result = analyzeAudioBufferDsp(buffer);
    this.bufferAnalysisCache.set(buffer, result);
    return result;
  }

  private extractWaveformData(buffer: AudioBuffer): DeckWaveformData {
    const existing = this.bufferWaveformCache.get(buffer);
    if (existing) return existing;

    const sr = buffer.sampleRate;
    const durationSec = buffer.length / sr;
    const ch0 = buffer.getChannelData(0);
    const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;

    // 1. 240-bin overview waveform + 2-band bass/treble coloration
    const overviewBins = 240;
    const overviewPeaks = new Float32Array(overviewBins);
    const overviewBass = new Float32Array(overviewBins);
    const binSize = Math.max(1, Math.floor(buffer.length / overviewBins));
    const ovStride = Math.max(1, Math.floor(binSize / 96));
    const lpAlpha = Math.min(0.48, Math.max(0.015, (2 * Math.PI * 240) / (sr / ovStride)));
    let lp = 0;
    let ovMax = 0.001;

    for (let b = 0; b < overviewBins; b++) {
      const start = b * binSize;
      const end = Math.min(buffer.length, start + binSize);
      let peak = 0;
      let lowSq = 0;
      let fullSq = 0;
      let cnt = 0;
      for (let i = start; i < end; i += ovStride) {
        const s = 0.5 * (ch0[i] + ch1[i]);
        const abs = Math.abs(s);
        if (abs > peak) peak = abs;
        lp += lpAlpha * (s - lp);
        lowSq += lp * lp;
        fullSq += s * s;
        cnt++;
      }
      overviewPeaks[b] = peak;
      if (peak > ovMax) ovMax = peak;
      const fullRms = Math.sqrt(fullSq / Math.max(1, cnt));
      const lowRms = Math.sqrt(lowSq / Math.max(1, cnt));
      overviewBass[b] = fullRms > 1e-4 ? Math.min(1, (lowRms / fullRms) * 1.15) : 0.5;
    }
    for (let b = 0; b < overviewBins; b++) {
      overviewPeaks[b] = Math.min(1, Math.pow(overviewPeaks[b] / ovMax, 0.85));
    }

    // 2. 40 Hz scrolling beatgrid waveform (up to 6 minutes)
    const scrollFps = 40;
    const hop = Math.max(128, Math.round(sr / scrollFps));
    const frameCount = Math.min(14400, Math.max(1, Math.floor(buffer.length / hop)));
    const scrollAmps = new Uint8Array(frameCount);
    const scrollBass = new Uint8Array(frameCount);
    const scStride = Math.max(1, Math.floor(hop / 32));
    const scAlpha = Math.min(0.48, Math.max(0.02, (2 * Math.PI * 220) / (sr / scStride)));
    let scLp = 0;
    const rawAmps = new Float32Array(frameCount);
    let maxScroll = 0.001;

    for (let f = 0; f < frameCount; f++) {
      const start = f * hop;
      const end = Math.min(buffer.length, start + hop);
      let pk = 0;
      let lowSq = 0;
      let fullSq = 0;
      let cnt = 0;
      for (let i = start; i < end; i += scStride) {
        const s = 0.5 * (ch0[i] + ch1[i]);
        const abs = Math.abs(s);
        if (abs > pk) pk = abs;
        scLp += scAlpha * (s - scLp);
        lowSq += scLp * scLp;
        fullSq += s * s;
        cnt++;
      }
      rawAmps[f] = pk;
      if (pk > maxScroll) maxScroll = pk;
      const fullRms = Math.sqrt(fullSq / Math.max(1, cnt));
      const lowRms = Math.sqrt(lowSq / Math.max(1, cnt));
      const bassRatio = fullRms > 1e-4 ? Math.min(1, (lowRms / fullRms) * 1.18) : 0.5;
      scrollBass[f] = Math.round(bassRatio * 255);
    }
    for (let f = 0; f < frameCount; f++) {
      const norm = Math.min(1, Math.pow(rawAmps[f] / maxScroll, 0.82));
      scrollAmps[f] = Math.round(norm * 255);
    }

    const wf: DeckWaveformData = {
      durationSec,
      overviewPeaks,
      overviewBass,
      scrollFps,
      scrollAmps,
      scrollBass,
    };
    this.bufferWaveformCache.set(buffer, wf);
    return wf;
  }

  private cacheWaveformForUrl(url: string, wf: DeckWaveformData) {
    this.urlWaveformCache.set(url, wf);
    this.waveformUrls = this.waveformUrls.filter((u) => u !== url);
    this.waveformUrls.push(url);
    while (this.waveformUrls.length > 12) {
      const oldest = this.waveformUrls.shift();
      if (oldest) this.urlWaveformCache.delete(oldest);
    }
    this.waveformListeners.forEach((cb) => cb());
  }

  public getWaveformData(url?: string | null): DeckWaveformData | null {
    if (!url) return null;
    const cached = this.urlWaveformCache.get(url);
    if (cached) return cached;
    const buf = this.urlBufferCache.get(url);
    if (buf) {
      const wf = this.extractWaveformData(buf);
      this.cacheWaveformForUrl(url, wf);
      return wf;
    }
    return null;
  }

  public subscribeWaveforms(cb: () => void): () => void {
    this.waveformListeners.add(cb);
    return () => {
      this.waveformListeners.delete(cb);
    };
  }

  public async analyzeAudioUrl(
    url: string,
    trackMeta?: { id?: string; name?: string; durationSec?: number; hintBpm?: number | null }
  ): Promise<AudioAnalysisSummary | null> {
    if (!url) return null;
    const cachedSummary = this.urlAnalysisCache.get(url);
    if (cachedSummary) return cachedSummary;
    const ctx = this.ensureContext();
    let buffer = this.urlBufferCache.get(url);
    if (!buffer) {
      try {
        const res = await fetch(url);
        const arr = await res.arrayBuffer();
        buffer = await ctx.decodeAudioData(arr);
        this.cacheTrackAudioBuffer(url, buffer);
      } catch {
        return null;
      }
    }
    const analysis = await TrackAnalyzer.analyzeAsync(buffer, trackMeta);
    this.bufferAnalysisCache.set(buffer, analysis);
    this.cacheUrlAnalysis(url, analysis);
    if (!this.urlWaveformCache.has(url)) {
      const wf = this.extractWaveformData(buffer);
      this.cacheWaveformForUrl(url, wf);
    }
    return analysis;
  }

  public async extractIntroClipFromUrl(
    url: string,
    trackName: string,
    overrideBpm?: number,
    overrideStartSec?: number
  ): Promise<{
    file: File;
    url: string;
    introStartSec: number;
    detectedBpm: number;
    autoBeats: 4 | 8;
  } | null> {
    if (!url) return null;
    const ctx = this.ensureContext();
    let buffer = this.urlBufferCache.get(url);
    if (!buffer) {
      try {
        const res = await fetch(url);
        const arr = await res.arrayBuffer();
        buffer = await ctx.decodeAudioData(arr);
        this.cacheTrackAudioBuffer(url, buffer);
      } catch {
        return null;
      }
    }

    const analysis = this.analyzeBufferIntro(buffer);
    const introStartSec =
      typeof overrideStartSec === 'number' && overrideStartSec >= 0
        ? Math.min(Math.max(0, buffer.duration - 1), overrideStartSec)
        : analysis.introStartSec;
    const detectedBpm =
      overrideBpm && overrideBpm >= 60 && overrideBpm <= 200
        ? Math.round(overrideBpm)
        : analysis.detectedBpm;
    const autoBeats = analysis.autoBeats;

    const sr = buffer.sampleRate;
    const clipEndSec = Math.min(buffer.duration, Math.max(16, introStartSec + 14));
    const clipSamples = Math.max(1024, Math.round(clipEndSec * sr));

    const ch0 = buffer.getChannelData(0);
    const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;
    const sliceL = ch0.slice(0, clipSamples);
    const sliceR = ch1.slice(0, clipSamples);

    const wavBlob = encodeWav(sliceL, sliceR, sr);
    const safeSlug = trackName
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 28) || 'cola_base';
    const file = new File([wavBlob], `${safeSlug}_cola.wav`, {
      type: 'audio/wav',
    });
    const clipUrl = URL.createObjectURL(file);

    // Pre-populate decoded buffer cache for instant zero-latency pad playback
    const clipBuf = ctx.createBuffer(2, clipSamples, sr);
    clipBuf.copyToChannel(sliceL, 0);
    clipBuf.copyToChannel(sliceR, 1);
    this.urlBufferCache.set(clipUrl, clipBuf);
    this.bufferAnalysisCache.set(clipBuf, {
      ...analysis,
      introStartSec,
      mixInCueSec: introStartSec,
      outroStartSec: Math.max(introStartSec + 2, clipEndSec - 2),
      beatOffsetSec: introStartSec,
      barOffsetSec: introStartSec,
      coroStartSec: Math.max(introStartSec + 1, clipEndSec * 0.5),
      coroMixOutSec: Math.max(introStartSec + 2, clipEndSec - 2),
      coroDropInSec: introStartSec,
      detectedBpm,
      detectedKey: analysis.detectedKey,
      autoBeats,
    });

    return {
      file,
      url: clipUrl,
      introStartSec,
      detectedBpm,
      autoBeats,
    };
  }

  private createBeatLoopBuffer(
    ctx: AudioContext,
    srcBuffer: AudioBuffer,
    beats: 1 | 2 | 4 | 8,
    bpm: number,
    startSec?: number
  ): AudioBuffer {
    const safeBpm = Math.max(40, Math.min(220, bpm || 100));
    const targetSec = (beats * 60) / safeBpm;
    const targetSamples = Math.max(256, Math.round(targetSec * ctx.sampleRate));

    const ch0 = srcBuffer.getChannelData(0);
    let startSample =
      typeof startSec === 'number' && Number.isFinite(startSec) && startSec >= 0
        ? findZeroCrossing(
            ch0,
            Math.min(
              Math.max(0, srcBuffer.length - 256),
              Math.round(startSec * srcBuffer.sampleRate)
            ),
            Math.round(srcBuffer.sampleRate * 0.004)
          )
        : BeatDetector.detectIntroStartSample(srcBuffer);

    if (startSample >= srcBuffer.length - 128) {
      startSample = 0;
    }

    const out = ctx.createBuffer(
      srcBuffer.numberOfChannels,
      targetSamples,
      ctx.sampleRate
    );
    const headFade = Math.min(
      Math.round(0.003 * ctx.sampleRate),
      Math.floor(targetSamples / 32)
    );
    const tailFade = Math.min(
      Math.round(0.01 * ctx.sampleRate),
      Math.floor(targetSamples / 10)
    );

    const available = Math.max(1, srcBuffer.length - startSample);
    for (let ch = 0; ch < srcBuffer.numberOfChannels; ch++) {
      const srcData = srcBuffer.getChannelData(ch);
      const outData = out.getChannelData(ch);
      const copyLen = Math.min(available, targetSamples);
      for (let i = 0; i < copyLen; i++) {
        let sample = srcData[startSample + i];
        if (i < headFade && startSample > 0) {
          sample *= i / headFade;
        }
        if (i >= copyLen - tailFade) {
          const t = (i - (copyLen - tailFade)) / tailFade;
          sample *= 0.5 * (1 + Math.cos(Math.PI * t));
        }
        outData[i] = sample;
      }
    }
    return out;
  }

  public async preloadPad(pad: SamplerPad) {
    const ctx = this.ensureContext();
    if (pad.customAudioUrl && !this.urlBufferCache.has(pad.customAudioUrl)) {
      try {
        const res = await fetch(pad.customAudioUrl);
        const arr = await res.arrayBuffer();
        const decoded = await ctx.decodeAudioData(arr);
        this.urlBufferCache.set(pad.customAudioUrl, decoded);
      } catch {
        // Ignore invalid audio decode
      }
    } else if (pad.fxPreset && !this.fxBufferCache.has(pad.fxPreset)) {
      this.fxBufferCache.set(pad.fxPreset, synthesizeFxBuffer(ctx, pad.fxPreset));
    }
  }

  public async triggerPad(
    pad: SamplerPad,
    mode: TriggerMode,
    fallbackBpm = 100
  ): Promise<boolean> {
    if (!pad.customAudioUrl && !pad.fxPreset) return false;
    const ctx = this.ensureContext();

    const rawPadMode = pad.loopMode as string | undefined;
    const effectiveMode: TriggerMode =
      rawPadMode === 'loop' || rawPadMode === 'loop-4' || rawPadMode === 'loop-8'
        ? 'loop'
        : rawPadMode === 'oneshot'
        ? 'one-shot'
        : mode;

    const isLoop = effectiveMode === 'loop';

    // Pressing an already-looping pad toggles it OFF cleanly
    if (isLoop && (this.activePadSources.get(pad.id)?.length || 0) > 0) {
      this.releasePad(pad.id);
      return false;
    }

    let buffer: AudioBuffer | undefined;
    if (pad.customAudioUrl) {
      buffer = this.urlBufferCache.get(pad.customAudioUrl);
      if (!buffer) {
        await this.preloadPad(pad);
        buffer = this.urlBufferCache.get(pad.customAudioUrl);
      }
    } else if (pad.fxPreset) {
      buffer = this.fxBufferCache.get(pad.fxPreset);
      if (!buffer) {
        buffer = synthesizeFxBuffer(ctx, pad.fxPreset);
        this.fxBufferCache.set(pad.fxPreset, buffer);
      }
    }

    if (!buffer || !this.samplerGain) return false;

    if (effectiveMode === 'one-shot' || effectiveMode === 'gate' || isLoop) {
      this.releasePad(pad.id);
    }

    const src = ctx.createBufferSource();
    if (isLoop) {
      if (pad.loopFullFile) {
        src.buffer = buffer;
        src.loop = true;
        src.loopStart = 0;
        src.loopEnd = buffer.duration;
      } else {
        const analysis = this.analyzeBufferIntro(buffer);
        const loopBpm = pad.loopBpm || analysis.detectedBpm || fallbackBpm || 100;
        const startSec =
          typeof pad.loopStartSec === 'number'
            ? pad.loopStartSec
            : analysis.introStartSec;
        const beats: 4 | 8 = 4;
        const loopBuf = this.createBeatLoopBuffer(
          ctx,
          buffer,
          beats,
          loopBpm,
          startSec
        );
        src.buffer = loopBuf;
        src.loop = true;
        src.loopStart = 0;
        src.loopEnd = loopBuf.duration;
      }
      this.activeLoopPadIds.add(pad.id);
    } else {
      src.buffer = buffer;
      this.activeDuckingSources.add(src);
      this.updateDuckState();
    }

    const padGain = ctx.createGain();
    padGain.gain.value = pad.volume ?? 0.9;

    src.connect(padGain);
    padGain.connect(this.samplerGain);

    const list = this.activePadSources.get(pad.id) || [];
    list.push(src);
    this.activePadSources.set(pad.id, list);
    this.emitPadState();

    src.onended = () => {
      const current = this.activePadSources.get(pad.id) || [];
      const remaining = current.filter((item) => item !== src);
      this.activePadSources.set(pad.id, remaining);
      if (remaining.length === 0) {
        this.activeLoopPadIds.delete(pad.id);
      }
      if (this.activeDuckingSources.delete(src)) {
        this.updateDuckState();
      }
      this.emitPadState();
    };

    src.start(0);
    return true;
  }

  public releasePad(padId: number) {
    const active = this.activePadSources.get(padId);
    if (!active || active.length === 0) {
      this.activeLoopPadIds.delete(padId);
      return;
    }
    active.forEach((src) => {
      this.activeDuckingSources.delete(src);
      try {
        src.stop();
      } catch {
        // Already stopped
      }
    });
    this.activePadSources.set(padId, []);
    this.activeLoopPadIds.delete(padId);
    this.updateDuckState();
    this.emitPadState();
  }

  public stopAllPads() {
    for (const padId of this.activePadSources.keys()) {
      this.releasePad(padId);
    }
    this.activeDuckingSources.clear();
    this.activeLoopPadIds.clear();
    this.updateDuckState();
    this.emitPadState();
  }
}

export const audioEngine = new ShowLiveAudioEngine();
