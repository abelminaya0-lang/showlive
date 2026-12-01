import {
  ChannelEqState,
  DeckId,
  SamplerPad,
  StemMode,
  TriggerMode,
} from '../types/showlive';
import { analyzeAudioBufferDsp, AudioAnalysisSummary } from './dspAnalyzer';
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
  private trackDecodeUrls: string[] = [];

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
      if (graph.sourceNode) {
        graph.sourceNode.disconnect();
      }
      const source = ctx.createMediaElementSource(mediaEl);
      source.connect(graph.pitchShifter.input);
      graph.mediaEl = mediaEl;
      graph.sourceNode = source;
    } catch {
      // Element already connected in StrictMode double-mount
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
      this.urlAnalysisCache.set(url, a);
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
    const el = graph?.mediaEl;
    if (!el) return;
    const clamped = Math.max(0.75, Math.min(1.35, Number.isFinite(rate) ? rate : 1));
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

    if (el.readyState >= 1 && Math.abs(el.currentTime - safeSeek) > 0.04) {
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
        window.setTimeout(finish, 650);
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
        window.setTimeout(finish, 2000);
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
    overrideStartSec?: number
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

  private findZeroCrossing(
    data: Float32Array,
    targetIdx: number,
    searchRadius: number
  ): number {
    const start = Math.max(1, targetIdx - searchRadius);
    const end = Math.min(data.length - 1, targetIdx);
    for (let i = end; i >= start; i--) {
      if ((data[i - 1] <= 0 && data[i] >= 0) || (data[i - 1] >= 0 && data[i] <= 0)) {
        return i;
      }
    }
    return Math.max(0, Math.min(data.length - 1, targetIdx));
  }

  private detectIntroStartSample(buffer: AudioBuffer): number {
    const sr = buffer.sampleRate;
    const ch0 = buffer.getChannelData(0);
    const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;
    const maxScan = Math.min(buffer.length, Math.round(sr * 25));
    if (maxScan < 256) return 0;

    // Step in 5ms frames to locate peak energy and skip leading silence / fade-in
    const frameSize = Math.max(64, Math.round(sr * 0.005));
    const frameCount = Math.floor(maxScan / frameSize);
    if (frameCount === 0) return 0;

    const frameRms = new Float32Array(frameCount);
    let maxRms = 0;
    for (let f = 0; f < frameCount; f++) {
      const base = f * frameSize;
      let sum = 0;
      for (let i = 0; i < frameSize; i++) {
        const s = 0.5 * (ch0[base + i] + ch1[base + i]);
        sum += s * s;
      }
      const rms = Math.sqrt(sum / frameSize);
      frameRms[f] = rms;
      if (rms > maxRms) maxRms = rms;
    }

    if (maxRms < 0.005) return 0;

    // Detect first real percussive / musical entry ("primera cola de inicio")
    const threshold = Math.max(0.025, maxRms * 0.14);
    let hitSample = 0;
    for (let f = 0; f < frameCount; f++) {
      if (frameRms[f] >= threshold) {
        hitSample = f * frameSize;
        break;
      }
    }

    // Refine inside the hit frame to exact attack sample, then snap to zero-crossing
    const refineEnd = Math.min(maxScan, hitSample + frameSize);
    const sampleThresh = Math.max(0.018, maxRms * 0.12);
    for (let i = Math.max(0, hitSample - Math.round(sr * 0.004)); i < refineEnd; i++) {
      const amp = Math.max(Math.abs(ch0[i]), Math.abs(ch1[i]));
      if (amp >= sampleThresh) {
        hitSample = i;
        break;
      }
    }

    return this.findZeroCrossing(ch0, hitSample, Math.round(sr * 0.006));
  }

  private estimateBpmFromBuffer(buffer: AudioBuffer, startSample: number): number {
    const sr = buffer.sampleRate;
    const ch0 = buffer.getChannelData(0);
    const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;

    // 200 Hz (~5 ms) temporal resolution for crisp sub-BPM lag precision
    const hopSamples = Math.max(48, Math.round(sr * 0.005));
    const totalDur = buffer.length / sr;
    const hopRate = sr / hopSamples;
    const minBpm = 62;
    const maxBpm = 186;
    const minLag = Math.max(26, Math.floor((60 / maxBpm) * hopRate));
    const maxLag = Math.min(820, Math.ceil((60 / minBpm) * hopRate) * 4 + 4);

    const computeSegmentAutocorr = (segStartSample: number, segDurSec: number) => {
      const analyzeSamples = Math.min(
        Math.max(0, buffer.length - segStartSample),
        Math.round(sr * segDurSec)
      );
      const numFrames = Math.floor(analyzeSamples / hopSamples);
      if (numFrames < 320) return null;

      // 3-band separation: Sub-Kick (<125 Hz), Mid Percussion/Snare (125-950 Hz), High Transient (>950 Hz)
      const alphaLow = Math.min(0.95, Math.max(0.01, (2 * Math.PI * 125) / sr));
      const alphaMid = Math.min(0.95, Math.max(0.02, (2 * Math.PI * 950) / sr));
      let lpLow = 0;
      let lpMid = 0;

      const lowEnv = new Float32Array(numFrames);
      const midEnv = new Float32Array(numFrames);
      const highEnv = new Float32Array(numFrames);

      for (let f = 0; f < numFrames; f++) {
        const base = segStartSample + f * hopSamples;
        let sumLow = 0;
        let sumMid = 0;
        let sumHigh = 0;
        for (let i = 0; i < hopSamples; i++) {
          const s = 0.5 * (ch0[base + i] + ch1[base + i]);
          lpLow += alphaLow * (s - lpLow);
          lpMid += alphaMid * (s - lpMid);
          const midSig = lpMid - lpLow;
          const highSig = s - lpMid;
          sumLow += lpLow * lpLow;
          sumMid += midSig * midSig;
          sumHigh += highSig * highSig;
        }
        // Logarithmic compression prevents loud chorus sections from drowning percussive transients
        lowEnv[f] = Math.log1p(14 * Math.sqrt(sumLow / hopSamples));
        midEnv[f] = Math.log1p(14 * Math.sqrt(sumMid / hopSamples));
        highEnv[f] = Math.log1p(14 * Math.sqrt(sumHigh / hopSamples));
      }

      const rawFlux = new Float32Array(numFrames);
      const rawKick = new Float32Array(numFrames);
      for (let f = 1; f < numFrames; f++) {
        const dLow = Math.max(0, lowEnv[f] - lowEnv[f - 1]);
        const dMid = Math.max(0, midEnv[f] - midEnv[f - 1]);
        const dHigh = Math.max(0, highEnv[f] - highEnv[f - 1]);
        rawKick[f] = dLow;
        rawFlux[f] = dLow * 0.56 + dMid * 0.30 + dHigh * 0.14;
      }

      // Adaptive local baseline subtraction (~140 ms window) isolates true drum attacks
      const winHalf = Math.max(6, Math.round(0.07 * hopRate));
      const flux = new Float32Array(numFrames);
      const kick = new Float32Array(numFrames);
      let fluxSum = 0;
      let kickSum = 0;
      let fluxSq = 0;
      for (let f = 0; f < numFrames; f++) {
        const a = Math.max(0, f - winHalf);
        const b = Math.min(numFrames - 1, f + winHalf);
        let locF = 0;
        let locK = 0;
        const cnt = b - a + 1;
        for (let k = a; k <= b; k++) {
          locF += rawFlux[k];
          locK += rawKick[k];
        }
        const fVal = Math.max(0, rawFlux[f] - (locF / cnt) * 1.12);
        const kVal = Math.max(0, rawKick[f] - (locK / cnt) * 1.12);
        flux[f] = fVal;
        kick[f] = kVal;
        fluxSum += fVal;
        kickSum += kVal;
        fluxSq += fVal * fVal;
      }

      // Skip silent or non-percussive segments
      const fluxStd = Math.sqrt(Math.max(0, fluxSq / numFrames - (fluxSum / numFrames) ** 2));
      if (fluxStd < 1e-4) return null;

      // Zero-mean center & variance-normalize to remove DC bias toward faster BPMs
      const fMean = fluxSum / numFrames;
      const kMean = kickSum / numFrames;
      let kSq = 0;
      for (let f = 0; f < numFrames; f++) {
        flux[f] = (flux[f] - fMean) / fluxStd;
        const kc = kick[f] - kMean;
        kick[f] = kc;
        kSq += kc * kc;
      }
      const kStd = Math.sqrt(kSq / numFrames) || 1;
      for (let f = 0; f < numFrames; f++) {
        kick[f] /= kStd;
      }

      const segMaxLag = Math.min(numFrames - 20, maxLag);
      const acFlux = new Float64Array(segMaxLag + 2);
      const acKick = new Float64Array(segMaxLag + 2);
      for (let lag = minLag; lag <= segMaxLag; lag++) {
        const limit = numFrames - lag;
        let sumF = 0;
        let sumK = 0;
        for (let i = 0; i < limit; i++) {
          sumF += flux[i] * flux[i + lag];
          sumK += kick[i] * kick[i + lag];
        }
        acFlux[lag] = sumF / limit;
        acKick[lag] = sumK / limit;
      }

      return { acFlux, acKick, segMaxLag, weight: Math.min(2, fluxStd * 20 + 0.5) };
    };

    const segments: Array<{ start: number; dur: number }> = [];
    if (totalDur > 90) {
      segments.push({ start: Math.max(startSample, Math.round(buffer.length * 0.15)), dur: 24 });
      segments.push({ start: Math.round(buffer.length * 0.36), dur: 24 });
      segments.push({ start: Math.round(buffer.length * 0.56), dur: 24 });
      segments.push({ start: Math.round(buffer.length * 0.74), dur: 22 });
    } else if (totalDur > 48) {
      segments.push({ start: Math.max(startSample, Math.round(buffer.length * 0.16)), dur: 24 });
      segments.push({ start: Math.round(buffer.length * 0.52), dur: 24 });
    } else {
      segments.push({
        start: Math.max(0, Math.min(startSample, Math.max(0, buffer.length - Math.round(sr * 12)))),
        dur: Math.min(32, Math.max(8, totalDur)),
      });
    }

    const segResults = segments
      .map((s) => computeSegmentAutocorr(s.start, s.dur))
      .filter((r): r is NonNullable<typeof r> => r !== null);

    if (segResults.length === 0) return 100;

    const sampleLinear = (arr: Float64Array, maxIdx: number, floatLag: number): number => {
      if (floatLag < minLag || floatLag >= maxIdx - 1) return 0;
      const lo = Math.floor(floatLag);
      const frac = floatLag - lo;
      return arr[lo] * (1 - frac) + arr[lo + 1] * frac;
    };

    const scoreCandidateBpm = (bpm: number): { total: number; kick: number; consistency: number } => {
      const lagT = (60 * hopRate) / bpm;
      const segScores: number[] = [];
      let wSum = 0;
      let combSum = 0;
      let kickSum = 0;

      for (const seg of segResults) {
        const c1 = sampleLinear(seg.acFlux, seg.segMaxLag, lagT);
        const c2 = sampleLinear(seg.acFlux, seg.segMaxLag, lagT * 2);
        const c3 = sampleLinear(seg.acFlux, seg.segMaxLag, lagT * 3);
        const c4 = sampleLinear(seg.acFlux, seg.segMaxLag, lagT * 4);
        const k1 = sampleLinear(seg.acKick, seg.segMaxLag, lagT);
        const k2 = sampleLinear(seg.acKick, seg.segMaxLag, lagT * 2);
        const segComb = c1 * 1.0 + c2 * 0.75 + c3 * 0.45 + c4 * 0.55;
        const segKick = k1 * 0.65 + k2 * 0.35;
        segScores.push(segComb);
        combSum += segComb * seg.weight;
        kickSum += segKick * seg.weight;
        wSum += seg.weight;
      }

      // Reward BPMs that agree consistently across all segments (median-robust)
      segScores.sort((a, b) => a - b);
      const medianSeg = segScores[Math.floor(segScores.length / 2)] || 0;
      const meanComb = combSum / Math.max(1e-6, wSum);
      const meanKick = kickSum / Math.max(1e-6, wSum);
      const prior =
        bpm >= 84 && bpm <= 138 ? 1.08 : bpm >= 70 && bpm <= 158 ? 1.01 : 0.92;

      return {
        total: (meanComb * 0.62 + medianSeg * 0.38) * prior,
        kick: meanKick,
        consistency: medianSeg,
      };
    };

    // Coarse 0.5 BPM tempogram scan
    let coarseBestBpm = 100;
    let coarseBestTotal = -Infinity;
    for (let bpm = 65; bpm <= 184; bpm += 0.5) {
      const sc = scoreCandidateBpm(bpm);
      if (sc.total > coarseBestTotal) {
        coarseBestTotal = sc.total;
        coarseBestBpm = bpm;
      }
    }

    // Disambiguate octave & 3:2 polyrhythm relatives (e.g. 95 vs 142.5 or 80 vs 160)
    const harmonicRelatives = [
      coarseBestBpm,
      coarseBestBpm * 0.5,
      coarseBestBpm * 2,
      (coarseBestBpm * 2) / 3,
      (coarseBestBpm * 3) / 2,
    ].filter((b) => b >= 66 && b <= 184);

    let chosenBpm = coarseBestBpm;
    const baseMetrics = scoreCandidateBpm(coarseBestBpm);
    for (const rel of harmonicRelatives) {
      if (Math.abs(rel - coarseBestBpm) < 2) continue;
      const relMetrics = scoreCandidateBpm(rel);
      // Prefer half-time if candidate > 136 BPM and true sub-kick hits primarily every 2 beats
      if (
        rel < coarseBestBpm * 0.6 &&
        coarseBestBpm > 136 &&
        rel >= 68 &&
        relMetrics.kick > baseMetrics.kick * 1.12 &&
        relMetrics.total > baseMetrics.total * 0.78
      ) {
        chosenBpm = rel;
        break;
      }
      // Prefer double-time if candidate < 76 BPM and natural beat zone (80..150) matches kicks evenly
      if (
        rel > coarseBestBpm * 1.8 &&
        coarseBestBpm < 76 &&
        rel <= 150 &&
        relMetrics.kick >= baseMetrics.kick * 0.92 &&
        relMetrics.total >= baseMetrics.total * 0.88
      ) {
        chosenBpm = rel;
        break;
      }
      // Guard against 3:2 syncopated artifacts (e.g. reggaeton/salsa 95 BPM vs 142.5 BPM)
      if (
        Math.abs(rel - coarseBestBpm * (2 / 3)) < 1.5 &&
        rel >= 82 &&
        rel <= 118 &&
        relMetrics.kick > baseMetrics.kick * 1.08 &&
        relMetrics.total > baseMetrics.total * 0.85
      ) {
        chosenBpm = rel;
        break;
      }
    }

    // Fine 0.05 BPM search around winning tempo
    let fineBestBpm = chosenBpm;
    let fineBestScore = -Infinity;
    const scanLow = Math.max(62, chosenBpm - 1.5);
    const scanHigh = Math.min(185, chosenBpm + 1.5);
    for (let bpm = scanLow; bpm <= scanHigh; bpm += 0.05) {
      const sc = scoreCandidateBpm(bpm).total;
      if (sc > fineBestScore) {
        fineBestScore = sc;
        fineBestBpm = bpm;
      }
    }

    const nearestInt = Math.round(fineBestBpm);
    const snapped = Math.round(fineBestBpm * 10) / 10;
    const finalBpm = Math.abs(fineBestBpm - nearestInt) <= 0.28 ? nearestInt : snapped;
    return Math.max(64, Math.min(184, finalBpm));
  }

  /**
   * Comb-filter phase histogram + 4-beat compás downbeat classifier:
   * locates both the sub-beat grid (`beatOffsetSec`) AND Beat-1 of the 4-beat bar (`barOffsetSec`)
   * even when a track starts with vocals, pads, or silence.
   */
  private detectBeatGridOffset(
    buffer: AudioBuffer,
    introSample: number,
    bpm: number
  ): { beatOffsetSec: number; barOffsetSec: number; snappedIntroSec: number } {
    const sr = buffer.sampleRate;
    const beatPeriod = 60 / Math.max(55, Math.min(180, bpm || 100));
    const barPeriod = beatPeriod * 4;
    const introSec = Math.max(0, introSample / sr);
    const duration = buffer.length / sr;

    if (duration < beatPeriod * 2) {
      const beatOff = Number((introSec % beatPeriod).toFixed(4));
      const barOff = Number((introSec % barPeriod).toFixed(4));
      return {
        beatOffsetSec: beatOff,
        barOffsetSec: barOff,
        snappedIntroSec: Number(introSec.toFixed(3)),
      };
    }

    const ch0 = buffer.getChannelData(0);
    const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;

    const hopSamples = Math.max(32, Math.round(sr * 0.005)); // 5ms phase resolution
    const hopSec = hopSamples / sr;
    const scanStartSec = duration > 24 ? Math.max(0, Math.min(introSec, duration * 0.12)) : 0;
    const scanEndSec = duration > 50 ? Math.min(duration - 0.5, scanStartSec + 42) : duration;

    const startFrame = Math.floor((scanStartSec * sr) / hopSamples);
    const endFrame = Math.min(
      Math.floor(buffer.length / hopSamples),
      Math.floor((scanEndSec * sr) / hopSamples)
    );
    if (endFrame - startFrame < 40) {
      const beatOff = Number((introSec % beatPeriod).toFixed(4));
      const barOff = Number((introSec % barPeriod).toFixed(4));
      return {
        beatOffsetSec: beatOff,
        barOffsetSec: barOff,
        snappedIntroSec: Number(introSec.toFixed(3)),
      };
    }

    const lpAlpha = Math.min(0.95, Math.max(0.01, (2 * Math.PI * 145) / sr));
    let lpState = 0;
    let prevLow = 0;
    let prevFull = 0;

    const numBins = 64;
    const phaseHistogram = new Float32Array(numBins);
    const frameCount = endFrame - startFrame;
    const onsetCurve = new Float32Array(frameCount);
    const lowRmsCurve = new Float32Array(frameCount);

    for (let f = startFrame; f < endFrame; f++) {
      const base = f * hopSamples;
      let sumLow = 0;
      let sumFull = 0;
      for (let i = 0; i < hopSamples && base + i < buffer.length; i++) {
        const s = 0.5 * (ch0[base + i] + ch1[base + i]);
        lpState += lpAlpha * (s - lpState);
        sumLow += lpState * lpState;
        sumFull += s * s;
      }
      const lowRms = Math.sqrt(sumLow / hopSamples);
      const fullRms = Math.sqrt(sumFull / hopSamples);
      const onset = Math.max(0, lowRms - prevLow) * 0.68 + Math.max(0, fullRms - prevFull) * 0.32;
      prevLow = lowRms;
      prevFull = fullRms;

      const idx = f - startFrame;
      onsetCurve[idx] = onset;
      lowRmsCurve[idx] = lowRms;

      const t = f * hopSec;
      const phase = ((t % beatPeriod) + beatPeriod) % beatPeriod;
      const bin = Math.min(numBins - 1, Math.floor((phase / beatPeriod) * numBins));
      phaseHistogram[bin] += onset;
    }

    // Step 1: Circularly smoothed sub-beat grid offset
    let bestBin = 0;
    let bestEnergy = -1;
    for (let b = 0; b < numBins; b++) {
      const prevB = (b - 1 + numBins) % numBins;
      const nextB = (b + 1) % numBins;
      const smoothed =
        phaseHistogram[prevB] * 0.25 + phaseHistogram[b] * 0.5 + phaseHistogram[nextB] * 0.25;
      if (smoothed > bestEnergy) {
        bestEnergy = smoothed;
        bestBin = b;
      }
    }

    const beatOffsetSec = Number((((bestBin + 0.5) / numBins) * beatPeriod).toFixed(4));

    // Step 2: Classify Beat 1 of the 4-beat compás (k mod 4 in {0, 1, 2, 3})
    // Downbeat Beat 1 exhibits stronger low kick onset + bar-boundary energy transitions + alignment with song entry
    const beatKickScores = new Float64Array(4);
    const beatContrastScores = new Float64Array(4);
    const halfBeatWinFrames = Math.max(2, Math.round((beatPeriod * 0.16) / hopSec));

    let k = Math.max(0, Math.ceil((scanStartSec - beatOffsetSec) / beatPeriod));
    let prevBeatAvg = 0;
    while (true) {
      const tBeat = beatOffsetSec + k * beatPeriod;
      if (tBeat >= scanEndSec - beatPeriod * 0.3) break;
      const centerFrame = Math.round(tBeat / hopSec) - startFrame;
      if (centerFrame >= 0 && centerFrame < frameCount) {
        const f0 = Math.max(0, centerFrame - halfBeatWinFrames);
        const f1 = Math.min(frameCount - 1, centerFrame + halfBeatWinFrames);
        let maxOnset = 0;
        let sumLow = 0;
        for (let i = f0; i <= f1; i++) {
          if (onsetCurve[i] > maxOnset) maxOnset = onsetCurve[i];
          sumLow += lowRmsCurve[i];
        }
        const avgLow = sumLow / Math.max(1, f1 - f0 + 1);
        const slot = ((k % 4) + 4) % 4;
        beatKickScores[slot] += maxOnset;
        beatContrastScores[slot] += Math.abs(avgLow - prevBeatAvg);
        prevBeatAvg = avgLow;
      }
      k++;
    }

    // Score which slot (0..3) matches the initial musical entry (introSec)
    const entryBeatK = Math.round((introSec - beatOffsetSec) / beatPeriod);
    const entrySlot = ((entryBeatK % 4) + 4) % 4;

    let bestSlot = entrySlot;
    let bestCompasScore = -1;
    const maxKick = Math.max(1e-6, ...beatKickScores);
    const maxContrast = Math.max(1e-6, ...beatContrastScores);
    for (let slot = 0; slot < 4; slot++) {
      const kickNorm = beatKickScores[slot] / maxKick;
      const contrastNorm = beatContrastScores[slot] / maxContrast;
      const entryBonus = slot === entrySlot ? 0.14 : 0;
      const totalScore = kickNorm * 0.56 + contrastNorm * 0.3 + entryBonus;
      if (totalScore > bestCompasScore) {
        bestCompasScore = totalScore;
        bestSlot = slot;
      }
    }

    const barOffsetSec = Number(
      (((beatOffsetSec + bestSlot * beatPeriod) % barPeriod + barPeriod) % barPeriod).toFixed(4)
    );

    // Snap introSec onto the nearest Beat-1 of a compás (or nearest beat if >1.2s away from the entry transient)
    const barK = Math.ceil((introSec - 0.06 - barOffsetSec) / barPeriod);
    let snappedIntroSec = barOffsetSec + barK * barPeriod;
    if (snappedIntroSec < 0) snappedIntroSec += barPeriod;
    if (snappedIntroSec - introSec > beatPeriod * 1.6) {
      const beatK = Math.ceil((introSec - 0.04 - beatOffsetSec) / beatPeriod);
      snappedIntroSec = Math.max(0, beatOffsetSec + beatK * beatPeriod);
    }
    if (snappedIntroSec > duration - 1) snappedIntroSec = introSec;

    return {
      beatOffsetSec,
      barOffsetSec,
      snappedIntroSec: Number(snappedIntroSec.toFixed(3)),
    };
  }

  /**
   * Finds high-energy Chorus ("Coro") plateaus & phrase-quantized 4-bar DJ mix points
   * strictly aligned to Beat-1 of the 4-beat compás (`barOffsetSec`).
   */
  private detectChorusAndMixPoints(
    buffer: AudioBuffer,
    introBeatSec: number,
    barOffsetSec: number,
    bpm: number
  ): {
    coroStartSec: number;
    coroMixOutSec: number;
    coroDropInSec: number;
  } {
    const sr = buffer.sampleRate;
    const duration = buffer.length / sr;
    const beatPeriod = 60 / Math.max(55, Math.min(180, bpm || 100));
    const barSec = beatPeriod * 4;

    const snapToBar = (sec: number, minSec: number, maxSec: number) => {
      const clamped = Math.max(minSec, Math.min(maxSec, sec));
      const k = Math.round((clamped - barOffsetSec) / barSec);
      const barTime = barOffsetSec + k * barSec;
      return Number(Math.max(minSec, Math.min(maxSec, barTime)).toFixed(3));
    };

    if (duration < 14) {
      const coroStartSec = snapToBar(duration * 0.42, introBeatSec + 0.5, Math.max(introBeatSec + 1, duration - 4));
      const coroMixOutSec = snapToBar(duration * 0.62, introBeatSec + 1, Math.max(introBeatSec + 1.5, duration - 4.5));
      return {
        coroStartSec,
        coroMixOutSec,
        coroDropInSec: introBeatSec,
      };
    }

    const ch0 = buffer.getChannelData(0);
    const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;

    // 0.5s RMS energy curve across the full song
    const blockSec = 0.5;
    const blockSamples = Math.max(256, Math.round(sr * blockSec));
    const numBlocks = Math.floor(buffer.length / blockSamples);
    if (numBlocks < 8) {
      const coroMixOutSec = snapToBar(duration * 0.68, introBeatSec + 2, duration - 5);
      return {
        coroStartSec: coroMixOutSec,
        coroMixOutSec,
        coroDropInSec: introBeatSec,
      };
    }

    const rmsCurve = new Float32Array(numBlocks);
    const lowRmsCurve = new Float32Array(numBlocks);
    const stride = Math.max(1, Math.floor(blockSamples / 128));
    const lpAlpha = Math.min(0.45, Math.max(0.02, (2 * Math.PI * 165) / (sr / stride)));
    let lpState = 0;
    let maxRms = 0;

    for (let b = 0; b < numBlocks; b++) {
      const base = b * blockSamples;
      let sq = 0;
      let lowSq = 0;
      let cnt = 0;
      for (let i = 0; i < blockSamples; i += stride) {
        const s = 0.5 * (ch0[base + i] + ch1[base + i]);
        lpState += lpAlpha * (s - lpState);
        sq += s * s;
        lowSq += lpState * lpState;
        cnt++;
      }
      const r = Math.sqrt(sq / Math.max(1, cnt));
      rmsCurve[b] = r;
      lowRmsCurve[b] = Math.sqrt(lowSq / Math.max(1, cnt));
      if (r > maxRms) maxRms = r;
    }

    if (maxRms < 0.005) {
      const coroMixOutSec = snapToBar(duration * 0.68, introBeatSec + 2, duration - 6);
      return {
        coroStartSec: coroMixOutSec,
        coroMixOutSec,
        coroDropInSec: introBeatSec,
      };
    }

    // 4-second smoothed energy curve (8 blocks) to detect chorus plateaus
    const smoothWin = Math.min(8, Math.max(3, Math.floor(numBlocks / 6)));
    const smoothCurve = new Float32Array(numBlocks);
    for (let b = 0; b < numBlocks; b++) {
      let sum = 0;
      let cnt = 0;
      const half = Math.floor(smoothWin / 2);
      for (let k = Math.max(0, b - half); k <= Math.min(numBlocks - 1, b + half); k++) {
        sum += rmsCurve[k];
        cnt++;
      }
      smoothCurve[b] = sum / Math.max(1, cnt);
    }

    // Score Beat-1 compás bars for "donde explota la música" (Drop / Chorus Impact: high energy + sharp positive bass/energy jump)
    const scoreExplosionAtBar = (tBar: number): number => {
      const bCenter = Math.round(tBar / blockSec);
      const preWin = Math.max(2, Math.min(8, Math.round(4 / blockSec)));
      const postWin = Math.max(2, Math.min(8, Math.round(4 / blockSec)));
      let preSum = 0;
      let preCnt = 0;
      for (let b = Math.max(0, bCenter - preWin); b < bCenter; b++) {
        preSum += rmsCurve[b] * 0.65 + lowRmsCurve[b] * 0.6;
        preCnt++;
      }
      let postSum = 0;
      let postLowSum = 0;
      let postCnt = 0;
      for (let b = bCenter; b < Math.min(numBlocks, bCenter + postWin); b++) {
        postSum += rmsCurve[b];
        postLowSum += lowRmsCurve[b];
        postCnt++;
      }
      if (postCnt === 0) return 0;
      const postEnergy = (postSum / postCnt) * 0.65 + (postLowSum / postCnt) * 0.6;
      const preEnergy = preCnt > 0 ? preSum / preCnt : 0;
      const jump = Math.max(0, postEnergy - preEnergy);
      return postEnergy * 0.58 + jump * 1.45;
    };

    // Early Drop / Chorus-In ("donde explota la música") across first chorus window (6% .. 38%) snapped strictly to Beat-1 compás
    const earlyMinSec = Math.max(introBeatSec, duration * 0.06);
    const earlyMaxSec = Math.max(earlyMinSec + 1, duration * 0.38);
    let coroDropInSec = introBeatSec;
    let bestDropScore = -1;
    let kDrop = Math.max(0, Math.ceil((earlyMinSec - 0.04 - barOffsetSec) / barSec));
    while (true) {
      const tBar = barOffsetSec + kDrop * barSec;
      if (tBar > earlyMaxSec) break;
      const score = scoreExplosionAtBar(tBar);
      if (score > bestDropScore) {
        bestDropScore = score;
        coroDropInSec = Number(tBar.toFixed(3));
      }
      kDrop++;
    }

    // Late Chorus ("Coro final") in second half (48% .. 86%), safely after any early Drop-In
    const minOutTailSec = duration < 45 ? Math.max(5.5, duration * 0.24) : Math.max(12.5, barSec * 4);
    const maxMixOutSec = Math.max(introBeatSec + 4, duration - minOutTailSec);
    const minMixOutSec = Math.min(
      maxMixOutSec,
      Math.max(introBeatSec + 2, duration * 0.48, coroDropInSec + barSec * 3)
    );

    const lateStartB = Math.max(0, Math.floor((minMixOutSec / duration) * numBlocks));
    const lateEndB = Math.min(
      numBlocks - 1,
      Math.floor((Math.max(minMixOutSec + 2, duration - 6) / duration) * numBlocks)
    );

    let peakLateB = lateStartB;
    let peakLateVal = -1;
    for (let b = lateStartB; b <= lateEndB; b++) {
      if (smoothCurve[b] >= peakLateVal) {
        peakLateVal = smoothCurve[b];
        peakLateB = b;
      }
    }

    // Step backward from peak to find start of this chorus plateau (>= 78% of chorus peak)
    const plateauThresh = peakLateVal * 0.78;
    let coroStartB = peakLateB;
    while (coroStartB > lateStartB && smoothCurve[coroStartB - 1] >= plateauThresh) {
      coroStartB--;
    }
    let rawCoroStartSec = coroStartB * blockSec;
    // Refine coroStartSec onto nearby Beat-1 compás with strongest drop explosion
    let bestLateStartBar = snapToBar(rawCoroStartSec, introBeatSec + 1, maxMixOutSec);
    let bestLateScore = -1;
    for (let offsetBars = -2; offsetBars <= 2; offsetBars++) {
      const cand = bestLateStartBar + offsetBars * barSec;
      if (cand >= Math.max(introBeatSec + 1, duration * 0.44) && cand <= maxMixOutSec) {
        const sc = scoreExplosionAtBar(cand);
        if (sc > bestLateScore) {
          bestLateScore = sc;
          rawCoroStartSec = cand;
        }
      }
    }

    // Step forward from chorus start across the hook (~8-16s) to pick the ideal DJ mix-out phrase:
    // Blend enters cleanly while rhythm energy & chorus momentum are still driving!
    const chorusHoldSec = duration < 45 ? Math.min(5, duration * 0.16) : Math.min(16, barSec * 4);
    let coroEndB = Math.min(numBlocks - 1, coroStartB + Math.round(chorusHoldSec / blockSec));
    while (
      coroEndB < lateEndB &&
      smoothCurve[coroEndB] >= peakLateVal * 0.74 &&
      (coroEndB - coroStartB) * blockSec < (duration < 45 ? 8 : 22)
    ) {
      coroEndB++;
    }

    const rawMixOutSec = Math.min(maxMixOutSec, Math.max(minMixOutSec, coroEndB * blockSec));
    const coroStartSec = snapToBar(rawCoroStartSec, introBeatSec + 1, maxMixOutSec);
    // Align mix-out cleanly to an even 2-bar (8-beat) musical phrase relative to coroStartSec ("cuadratura")
    const phraseUnit = barSec * 2;
    const phraseSteps = Math.max(1, Math.round((rawMixOutSec - coroStartSec) / phraseUnit));
    const phrasedMixOut = coroStartSec + phraseSteps * phraseUnit;
    const coroMixOutSec =
      phrasedMixOut >= minMixOutSec && phrasedMixOut <= maxMixOutSec
        ? Number(phrasedMixOut.toFixed(3))
        : snapToBar(rawMixOutSec, minMixOutSec, maxMixOutSec);

    return {
      coroStartSec,
      coroMixOutSec,
      coroDropInSec,
    };
  }

  /**
   * Locates Beat-1 of the first 4-beat compás where percussive kick/bass energy locks in,
   * avoiding silent pads or drumless acapella intros when mixing two grooves live.
   */
  private detectMixInCueSec(
    buffer: AudioBuffer,
    introBeatSec: number,
    barOffsetSec: number,
    bpm: number
  ): number {
    const sr = buffer.sampleRate;
    const duration = buffer.length / sr;
    const beatPeriod = 60 / Math.max(55, Math.min(180, bpm || 100));
    const barSec = beatPeriod * 4;
    if (duration < barSec * 3) return introBeatSec;

    const ch0 = buffer.getChannelData(0);
    const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;

    // Sample-rate-stable ~130 Hz lowpass kick/bass estimator (effSr ~ 2200 Hz, alpha <= 0.42)
    const stride = Math.max(1, Math.floor(sr / 2200));
    const effSr = sr / stride;
    const lpAlpha = Math.min(0.42, Math.max(0.02, (2 * Math.PI * 130) / effSr));

    const measureBarKickScore = (barStartSec: number): number => {
      const startSample = Math.max(0, Math.round(barStartSec * sr));
      // Trim 80ms from bar tail so next bar's Beat-1 transient never bleeds into this bar
      const windowSec = Math.max(0.4, barSec - 0.08);
      const lenSamples = Math.min(buffer.length - startSample, Math.round(windowSec * sr));
      if (lenSamples < stride * 16) return 0;

      let lp = 0;
      let sumSq = 0;
      let peakLow = 0;
      let count = 0;
      for (let i = 0; i < lenSamples; i += stride) {
        const s = 0.5 * (ch0[startSample + i] + ch1[startSample + i]);
        lp += lpAlpha * (s - lp);
        const absLp = Math.abs(lp);
        if (absLp > peakLow) peakLow = absLp;
        sumSq += lp * lp;
        count++;
      }
      const rmsLow = Math.sqrt(sumSq / Math.max(1, count));
      // Blend RMS + kick peak so drumless ambient pads score low compared to real kick bars
      return rmsLow * 0.6 + peakLow * 0.4;
    };

    // Reference groove kick energy across 25%..65% of the track
    const refBars: number[] = [];
    for (let frac = 0.25; frac <= 0.65; frac += 0.1) {
      refBars.push(measureBarKickScore(duration * frac));
    }
    refBars.sort((a, b) => a - b);
    const refKickScore = refBars[Math.floor(refBars.length / 2)] || 0;
    if (refKickScore < 0.008) return introBeatSec;

    const maxSearchSec = Math.min(duration * 0.36, 36);
    const strongSingleThresh = refKickScore * 0.72;
    const steadyThresh = refKickScore * 0.56;
    const followThresh = refKickScore * 0.52;
    let k = Math.max(0, Math.ceil((introBeatSec - 0.05 - barOffsetSec) / barSec));
    while (true) {
      const tBar = barOffsetSec + k * barSec;
      if (tBar > maxSearchSec) break;
      const curScore = measureBarKickScore(tBar);
      const nextBarAvailable = tBar + barSec < duration - barSec;
      const nextScore = nextBarAvailable ? measureBarKickScore(tBar + barSec) : curScore;
      // Lock onto Beat-1 of the solid beat drop (either strong single bar or two steady groove bars), skipping lonely intro tails
      if (curScore >= strongSingleThresh || (curScore >= steadyThresh && nextScore >= followThresh)) {
        return Number(Math.max(0, tBar).toFixed(3));
      }
      k++;
    }
    return introBeatSec;
  }

  /**
   * Fast Goertzel 12-pitch chroma + Krumhansl-Schmuckler major/minor key estimation.
   */
  private detectMusicalKeyFromBuffer(buffer: AudioBuffer): string | undefined {
    const sr = buffer.sampleRate;
    const duration = buffer.length / sr;
    if (duration < 6) return undefined;

    const ch0 = buffer.getChannelData(0);
    const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;

    // Sample up to 16 seconds from the middle body at ~4410 Hz effective rate
    const decim = Math.max(1, Math.floor(sr / 4410));
    const effSr = sr / decim;
    const startSample = Math.round(buffer.length * 0.25);
    const endSample = Math.min(buffer.length, startSample + Math.round(sr * 16));
    const winN = 1024;
    const chroma = new Float64Array(12);

    // Goertzel coefficients across octaves C3 (130.81 Hz) .. B4 (987.77 Hz)
    const freqs: Array<{ pc: number; coeff: number }> = [];
    for (let midi = 48; midi <= 71; midi++) {
      const hz = 440 * Math.pow(2, (midi - 69) / 12);
      const omega = (2 * Math.PI * hz) / effSr;
      freqs.push({ pc: ((midi % 12) + 12) % 12, coeff: 2 * Math.cos(omega) });
    }

    const step = winN * decim;
    for (let pos = startSample; pos + step < endSample; pos += step * 2) {
      for (const { pc, coeff } of freqs) {
        let q1 = 0;
        let q2 = 0;
        for (let i = 0; i < winN; i++) {
          const idx = pos + i * decim;
          const s = 0.5 * (ch0[idx] + ch1[idx]);
          const q0 = coeff * q1 - q2 + s;
          q2 = q1;
          q1 = q0;
        }
        const power = Math.max(0, q1 * q1 + q2 * q2 - q1 * q2 * coeff);
        chroma[pc] += Math.sqrt(power);
      }
    }

    const sumChroma = chroma.reduce((a, b) => a + b, 0);
    if (sumChroma <= 1e-6) return undefined;

    const majorProf = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
    const minorProf = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
    const noteNames = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'G#', 'A', 'Bb', 'B'];

    const correlate = (prof: number[], root: number) => {
      let num = 0;
      for (let i = 0; i < 12; i++) {
        num += chroma[(i + root) % 12] * prof[i];
      }
      return num;
    };

    let bestKey = 'C';
    let bestCorr = -1;
    for (let root = 0; root < 12; root++) {
      const maj = correlate(majorProf, root);
      if (maj > bestCorr) {
        bestCorr = maj;
        bestKey = noteNames[root];
      }
      const min = correlate(minorProf, root);
      if (min > bestCorr) {
        bestCorr = min;
        bestKey = `${noteNames[root]}m`;
      }
    }
    return bestKey;
  }

  private detectBestLoopBeats(
    buffer: AudioBuffer,
    startSample: number,
    bpm: number
  ): 4 | 8 {
    const sr = buffer.sampleRate;
    const fourBeatSamples = Math.round(((4 * 60) / Math.max(60, bpm)) * sr);
    const eightBeatSamples = fourBeatSamples * 2;
    if (startSample + eightBeatSamples > buffer.length) return 4;

    const ch0 = buffer.getChannelData(0);
    const chunk = Math.max(128, Math.round(sr * 0.04)); // 40ms energy bins
    const binsPerBar = Math.floor(fourBeatSamples / chunk);
    if (binsPerBar < 8) return 4;

    let rmsBar1 = 0;
    let rmsBar2 = 0;
    let dot = 0;
    let norm1 = 0;
    let norm2 = 0;

    for (let b = 0; b < binsPerBar; b++) {
      let e1 = 0;
      let e2 = 0;
      const off1 = startSample + b * chunk;
      const off2 = startSample + fourBeatSamples + b * chunk;
      for (let i = 0; i < chunk; i++) {
        const s1 = ch0[off1 + i];
        const s2 = ch0[off2 + i];
        e1 += s1 * s1;
        e2 += s2 * s2;
      }
      const v1 = Math.sqrt(e1 / chunk);
      const v2 = Math.sqrt(e2 / chunk);
      rmsBar1 += v1;
      rmsBar2 += v2;
      dot += v1 * v2;
      norm1 += v1 * v1;
      norm2 += v2 * v2;
    }

    const avg1 = rmsBar1 / binsPerBar;
    const avg2 = rmsBar2 / binsPerBar;
    const energyRatio = avg1 > 0.001 ? avg2 / avg1 : 1;
    const similarity =
      norm1 > 0 && norm2 > 0 ? dot / Math.sqrt(norm1 * norm2) : 0;

    // If vocals/drop dramatically changes bar 2, lock strictly onto the 4-beat intro groove
    if (energyRatio > 1.42 || energyRatio < 0.62) return 4;
    // Fast tempos or cohesive 2-bar rhythmic pattern lock cleanly to 8 beats
    if (bpm >= 112 || similarity >= 0.72) return 8;
    return 4;
  }

  private detectOutroStartSample(
    buffer: AudioBuffer,
    introSample: number,
    barOffsetSec: number,
    bpm: number
  ): number {
    const sr = buffer.sampleRate;
    const durationSamples = buffer.length;
    const beatPeriod = 60 / Math.max(55, Math.min(180, bpm || 100));
    const barSec = beatPeriod * 4;

    if (durationSamples < sr * 8) {
      return Math.max(introSample + 1, Math.round(durationSamples * 0.7));
    }

    const ch0 = buffer.getChannelData(0);
    const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;

    // Sample the body RMS (between 25% and 70% of track) as reference energy
    const bodyStart = Math.round(durationSamples * 0.25);
    const bodyEnd = Math.round(durationSamples * 0.7);
    const step = Math.max(1, Math.floor((bodyEnd - bodyStart) / 6000));
    let bodySq = 0;
    let bodyCount = 0;
    for (let i = bodyStart; i < bodyEnd; i += step) {
      const s = 0.5 * (ch0[i] + ch1[i]);
      bodySq += s * s;
      bodyCount++;
    }
    const bodyRms = Math.sqrt(bodySq / Math.max(1, bodyCount));
    if (bodyRms < 0.005) {
      return Math.max(0, durationSamples - Math.round(sr * 12));
    }

    // Scan backwards from the end across the last 40 seconds in 100ms windows to avoid mixing into a beatless fade-out tail
    const winSamples = Math.max(256, Math.round(sr * 0.1));
    const minScanSample = Math.max(
      Math.round(durationSamples * 0.55),
      durationSamples - Math.round(sr * 40)
    );
    const grooveActiveThresh = Math.max(0.022, bodyRms * 0.44);

    let lastSolidGrooveEndSample = durationSamples;
    for (let pos = durationSamples - winSamples; pos >= minScanSample; pos -= winSamples) {
      let sq = 0;
      const stride = Math.max(1, Math.floor(winSamples / 64));
      let count = 0;
      for (let i = 0; i < winSamples; i += stride) {
        const s = 0.5 * (ch0[pos + i] + ch1[pos + i]);
        sq += s * s;
        count++;
      }
      const rms = Math.sqrt(sq / Math.max(1, count));
      if (rms >= grooveActiveThresh) {
        lastSolidGrooveEndSample = pos + winSamples;
        break;
      }
    }

    // Start outro transition 4 bars (11..16s) before the beat drops into its exit tail, snapped to Beat-1 compás
    const durSec = durationSamples / sr;
    const leadSec =
      durSec < 45
        ? Math.max(5.0, Math.min(8.5, barSec * 2))
        : Math.max(11.0, Math.min(16.5, barSec * 4));
    const rawOutroSec = Math.max(
      introSample / sr + 4,
      Math.min(durSec - 4, lastSolidGrooveEndSample / sr - leadSec)
    );
    const k = Math.round((rawOutroSec - barOffsetSec) / barSec);
    const snappedSec = barOffsetSec + k * barSec;
    const idealSample = Math.round(snappedSec * sr);

    const minValid = Math.max(introSample + Math.round(sr * 4), Math.round(durationSamples * 0.58));
    const maxValid = Math.max(minValid, durationSamples - Math.round(sr * 4));
    return Math.max(minValid, Math.min(maxValid, idealSample));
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

  public async analyzeAudioUrl(url: string): Promise<AudioAnalysisSummary | null> {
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
    const analysis = this.analyzeBufferIntro(buffer);
    this.urlAnalysisCache.set(url, analysis);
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
        ? this.findZeroCrossing(
            ch0,
            Math.min(
              Math.max(0, srcBuffer.length - 256),
              Math.round(startSec * srcBuffer.sampleRate)
            ),
            Math.round(srcBuffer.sampleRate * 0.004)
          )
        : this.detectIntroStartSample(srcBuffer);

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
