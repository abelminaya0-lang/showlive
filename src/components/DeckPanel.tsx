import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Disc3,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  Music,
  Pause,
  Play,
  Repeat,
  Sparkles,
  Trash2,
  Youtube,
} from 'lucide-react';
import { audioEngine } from '../audio/audioEngine';
import { getOrCreateDemoTrackUrl } from '../audio/demoTracks';
import { recoverPlayableObjectUrl } from '../audio/universalAudio';
import { DeckId, DeckSource, DeckState, StemMode } from '../types/showlive';
import type { GrooveProfile } from '../audio/dspAnalyzer';
import type { MusicalPhrase } from '../audio/types';
import {
  CHROMATIC_NOTES,
  formatKeyIntl,
  getTransposedKey,
  shortestSemitoneDelta,
} from '../utils/musicalNotes';
import { extractBpmFromTrackName, hasExplicitBpmTag } from '../utils/bpmUtils';

interface DeckPanelProps {
  deck: DeckState;
  channelVolume: number; // effective gain 0..1.2 * crossfader
  onTogglePlay: () => void;
  onSetPlaying?: (playing: boolean) => void;
  onCue: () => void;
  onSeek: (timeSec: number) => void;
  onTimeUpdate: (timeSec: number, durationSec: number) => void;
  onEnded: () => void;
  onChangePitch: (semitones: number) => void;
  onChangePlaybackRate?: (rate: number) => void;
  onSyncBpm?: () => void;
  onChangeTrackBaseKey?: (musicalKey: string) => void;
  onChangeSource: (source: DeckSource) => void;
  onToggleExpand: () => void;
  onToggleLyricsOverlay: () => void;
  onRequestAiLyrics: () => void;
  onChangeStemMode: (mode: StemMode) => void;
  onSelectYoutubeTab: () => void;
  onUnloadTrack?: () => void;
  onCaptureIntroToPad?: (deckId: DeckId) => void;
  onPlaybackError?: (message: string) => void;
  onDetectedBpm?: (bpm: number, trackId?: string) => void;
  onTrackAnalysis?: (analysis: {
    trackId: string;
    detectedBpm: number;
    introStartSec: number;
    outroStartSec: number;
    beatOffsetSec: number;
    barOffsetSec: number;
    coroStartSec: number;
    coroMixOutSec: number;
    coroDropInSec: number;
    mixInCueSec: number;
    detectedKey?: string;
    bpmConfidence?: number;
    gridConfidence?: number;
    keyConfidence?: number;
    isVariableTempo?: boolean;
    bpmRange?: [number, number];
    segmentBpms?: Array<{ timeSec: number; bpm: number; clarity: number }>;
    grooveProfile?: GrooveProfile;
    normGainDb?: number;
    integratedLufs?: number;
    truePeakDb?: number;
    camelotCode?: string;
    structureConfidence?: number;
    hasVocalIntro?: boolean;
    frameStepSec?: number;
    energyCurve?: number[];
    bassCurve?: number[];
    vocalCurve?: number[];
    percussionCurve?: number[];
    phrases?: MusicalPhrase[];
    breaksSec?: number[];
    dropsSec?: number[];
  }) => void;
  onTrackMediaRecovered?: (
    trackId: string,
    recoveredUrl: string,
    isVideo: boolean
  ) => void;
  suggestedMixOutSec?: number | null;
}

interface HotCueSlot {
  timeSec: number;
  label: string;
  color: string;
}

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const mins = Math.floor(sec / 60);
  const secs = Math.floor(sec % 60);
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export const DeckPanel: React.FC<DeckPanelProps> = ({
  deck,
  channelVolume,
  onTogglePlay,
  onSetPlaying,
  onCue,
  onSeek,
  onTimeUpdate,
  onEnded,
  onChangePitch,
  onChangePlaybackRate,
  onSyncBpm,
  onChangeTrackBaseKey,
  onChangeSource,
  onToggleExpand,
  onToggleLyricsOverlay,
  onRequestAiLyrics,
  onChangeStemMode,
  onSelectYoutubeTab,
  onUnloadTrack,
  onCaptureIntroToPad,
  onPlaybackError,
  onDetectedBpm,
  onTrackAnalysis,
  onTrackMediaRecovered,
  suggestedMixOutSec,
}) => {
  const mediaRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const overviewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const jogDiscRef = useRef<HTMLDivElement | null>(null);
  const ytIframeRef = useRef<HTMLIFrameElement | null>(null);
  const isPlayingRef = useRef(deck.isPlaying);
  const channelVolumeRef = useRef(channelVolume);
  isPlayingRef.current = deck.isPlaying;
  channelVolumeRef.current = channelVolume;
  const pendingSeekRef = useRef<number | null>(null);
  const [resolvedUrl, setResolvedUrl] = useState<string | null>(null);
  const [isRecoveringAudio, setIsRecoveringAudio] = useState(false);
  const recoveryAttemptedForRef = useRef<string | null>(null);
  const recoveringInFlightRef = useRef(false);
  const [showKeyPicker, setShowKeyPicker] = useState(false);
  const [stripMode, setStripMode] = useState<'tono' | 'pitch'>('tono');
  const [loopBeats, setLoopBeats] = useState<1 | 2 | 4 | 8>(4);
  const [introLoopActive, setIntroLoopActive] = useState(false);
  const introLoopActiveRef = useRef(introLoopActive);
  introLoopActiveRef.current = introLoopActive;
  const [introLoopWindow, setIntroLoopWindow] = useState<{
    startSec: number;
    endSec: number;
    bpm: number;
    totalDuration: number;
  } | null>(null);
  const [wfTick, setWfTick] = useState(0);
  const [hotCuesByTrack, setHotCuesByTrack] = useState<
    Record<string, (HotCueSlot | null)[]>
  >({});

  const transposed = getTransposedKey(deck.track?.musicalKey, deck.pitchSemitones);
  const playbackRate = deck.playbackRate ?? 1;
  const pitchPct = Math.round((playbackRate - 1) * 1000) / 10;
  const pitchPctText =
    Math.abs(pitchPct) < 0.05 ? '0.0%' : `${pitchPct > 0 ? '+' : ''}${pitchPct.toFixed(1)}%`;
  const isTempoSynced = Math.abs(playbackRate - 1) > 0.004;

  const isDeckA = deck.id === 'A';
  // Left deck (A) places pitch/transport strip on outer LEFT; Right deck (B) on outer RIGHT
  const isReverse = isDeckA;

  // Subscribe to waveform extraction completion so overview wave draws immediately once decoded
  useEffect(() => {
    const unsub = audioEngine.subscribeWaveforms(() => {
      setWfTick((t) => t + 1);
    });
    return unsub;
  }, []);

  // Build / auto-seed 8 Hot Cue slots for the active track (Intro, Beat 1, Drop, Coro + 4 user slots)
  const hotCues = useMemo<(HotCueSlot | null)[]>(() => {
    const t = deck.track;
    if (!t) return Array.from({ length: 8 }, () => null);
    const existing = hotCuesByTrack[t.id];
    if (existing) return existing;

    const slots: (HotCueSlot | null)[] = Array.from({ length: 8 }, () => null);
    if (typeof t.introStartSec === 'number' && Number.isFinite(t.introStartSec)) {
      slots[0] = { timeSec: Math.max(0, t.introStartSec), label: 'Intro', color: '#34D399' };
    }
    const beat1 = t.mixInCueSec ?? t.barOffsetSec;
    if (typeof beat1 === 'number' && Number.isFinite(beat1)) {
      slots[1] = { timeSec: Math.max(0, beat1), label: 'Beat 1', color: '#22D3EE' };
    }
    if (typeof t.coroDropInSec === 'number' && Number.isFinite(t.coroDropInSec)) {
      slots[2] = { timeSec: Math.max(0, t.coroDropInSec), label: 'Drop', color: '#F59E0B' };
    }
    const coroSec = suggestedMixOutSec ?? t.coroStartSec ?? t.coroMixOutSec;
    if (typeof coroSec === 'number' && Number.isFinite(coroSec) && coroSec > 1) {
      slots[3] = { timeSec: Math.max(0, coroSec), label: 'Coro', color: '#FACC15' };
    }
    return slots;
  }, [deck.track, hotCuesByTrack, suggestedMixOutSec]);

  const hotCuesRef = useRef(hotCues);
  hotCuesRef.current = hotCues;

  const updateTrackHotCue = (slotIdx: number, nextSlot: HotCueSlot | null) => {
    if (!deck.track) return;
    const trackId = deck.track.id;
    setHotCuesByTrack((prev) => {
      const base = prev[trackId] ? [...prev[trackId]] : [...hotCuesRef.current];
      base[slotIdx] = nextSlot;
      return { ...prev, [trackId]: base };
    });
  };

  const attemptAudioRecovery = React.useCallback(
    async (failedUrl: string, trackId: string, trackName: string) => {
      if (recoveringInFlightRef.current) return;
      if (recoveryAttemptedForRef.current === trackId) {
        onSetPlaying?.(false);
        onPlaybackError?.(
          `No se pudo reproducir "${trackName}". El archivo puede estar dañado o tener un formato incompatible.`
        );
        return;
      }

      recoveryAttemptedForRef.current = trackId;
      recoveringInFlightRef.current = true;
      setIsRecoveringAudio(true);

      try {
        const recoveredUrl = await recoverPlayableObjectUrl(failedUrl, trackName);
        setResolvedUrl(recoveredUrl);
        onTrackMediaRecovered?.(trackId, recoveredUrl, false);
      } catch (err: any) {
        onSetPlaying?.(false);
        onPlaybackError?.(err?.message || `No se pudo reproducir "${trackName}".`);
      } finally {
        recoveringInFlightRef.current = false;
        setIsRecoveringAudio(false);
      }
    },
    [onPlaybackError, onSetPlaying, onTrackMediaRecovered]
  );

  const attemptAudioRecoveryRef = useRef(attemptAudioRecovery);
  attemptAudioRecoveryRef.current = attemptAudioRecovery;
  const deckTrackRef = useRef(deck.track);
  deckTrackRef.current = deck.track;
  const playbackRateRef = useRef(deck.playbackRate ?? 1);
  playbackRateRef.current = deck.playbackRate ?? 1;

  // Resolve local file URL or synthesized demo WAV URL
  useEffect(() => {
    recoveryAttemptedForRef.current = null;
    recoveringInFlightRef.current = false;
    setIsRecoveringAudio(false);
    pendingSeekRef.current = deck.currentTime > 0.05 ? deck.currentTime : null;
    if (!deck.track || deck.track.sourceType === 'youtube') {
      setResolvedUrl(null);
      return;
    }
    if (deck.track.sourceType === 'file') {
      setResolvedUrl(deck.track.videoUrl || deck.track.audioUrl || null);
      return;
    }
    const url = getOrCreateDemoTrackUrl(deck.track);
    setResolvedUrl(url);
  }, [deck.track?.id, deck.track?.sourceType, deck.track?.videoUrl, deck.track?.audioUrl]);

  // Attach media element to Web Audio graph
  useEffect(() => {
    const el = mediaRef.current;
    if (!el || !resolvedUrl) return;
    audioEngine.attachMediaElement(deck.id, el);
  }, [deck.id, resolvedUrl]);

  // Sync play/pause for local media & YouTube iframe (without clobbering active Auto DJ tempo ramps)
  useEffect(() => {
    if (deck.source === 'local') {
      const el = mediaRef.current;
      if (!el || !resolvedUrl) return;
      if (introLoopActiveRef.current) {
        el.pause();
        if (!deck.isPlaying) {
          audioEngine.stopDeckIntroLoop(deck.id);
          introLoopActiveRef.current = false;
          setIntroLoopActive(false);
          setIntroLoopWindow(null);
        }
        return;
      }
      if (deck.isPlaying) {
        audioEngine.resume();
        if (!audioEngine.isDeckAutoControlled(deck.id)) {
          const rate = playbackRateRef.current;
          const clampedRate = Math.max(0.75, Math.min(1.35, Number.isFinite(rate) ? rate : 1));
          try {
            (el as any).preservesPitch = true;
            (el as any).mozPreservesPitch = true;
            (el as any).webkitPreservesPitch = true;
            if (Math.abs(el.playbackRate - clampedRate) > 0.0004) {
              el.playbackRate = clampedRate;
            }
          } catch {
            // Ignore
          }
        }
        if (pendingSeekRef.current !== null && el.readyState >= 1) {
          const target = pendingSeekRef.current;
          pendingSeekRef.current = null;
          if (!audioEngine.isDeckAutoControlled(deck.id) && el.paused && Math.abs(el.currentTime - target) > 0.08) {
            el.currentTime = target;
          }
        }
        if (el.paused) {
          el.play().catch((err: any) => {
            if (err?.name === 'AbortError') return;
            const tr = deckTrackRef.current;
            if (tr && resolvedUrl) {
              attemptAudioRecoveryRef.current(resolvedUrl, tr.id, tr.name);
            }
          });
        }
      } else if (!audioEngine.isDeckAutoControlled(deck.id)) {
        el.pause();
      }
    } else {
      const el = mediaRef.current;
      if (el && !el.paused) {
        el.pause();
      }
      if (introLoopActiveRef.current) {
        audioEngine.stopDeckIntroLoop(deck.id);
        introLoopActiveRef.current = false;
        setIntroLoopActive(false);
        setIntroLoopWindow(null);
      }
      if (deck.source === 'youtube' && ytIframeRef.current?.contentWindow) {
        const cmd = deck.isPlaying ? 'playVideo' : 'pauseVideo';
        ytIframeRef.current.contentWindow.postMessage(
          JSON.stringify({ event: 'command', func: cmd, args: [] }),
          '*'
        );
      }
    }
  }, [deck.isPlaying, deck.source, resolvedUrl, deck.id, deck.track?.id]);

  // Sync YouTube volume with mixer fader + crossfader
  useEffect(() => {
    if (deck.source === 'youtube' && ytIframeRef.current?.contentWindow) {
      const volPct = Math.round(Math.max(0, Math.min(1, channelVolume)) * 100);
      ytIframeRef.current.contentWindow.postMessage(
        JSON.stringify({ event: 'command', func: 'setVolume', args: [volPct] }),
        '*'
      );
    }
  }, [deck.source, channelVolume]);

  // Sync seek changes when user scrubs progress bar, hits CUE, or Auto DJ cues intro beat
  useEffect(() => {
    const el = mediaRef.current;
    if (!el || deck.source !== 'local' || introLoopActiveRef.current) return;
    if (audioEngine.isDeckAutoControlled(deck.id)) {
      pendingSeekRef.current = null;
      return;
    }
    const seekTolerance = !el.paused || deck.isPlaying ? 1.8 : 0.25;
    if (Math.abs(el.currentTime - deck.currentTime) > seekTolerance) {
      if (el.readyState >= 1) {
        pendingSeekRef.current = null;
        el.currentTime = deck.currentTime;
      } else {
        pendingSeekRef.current = deck.currentTime;
      }
    }
  }, [deck.id, deck.currentTime, deck.isPlaying, deck.source, resolvedUrl]);

  // Sync pitch shifter, stem isolation & beatmatched playbackRate (with key lock)
  useEffect(() => {
    audioEngine.setDeckPitch(deck.id, deck.pitchSemitones);
  }, [deck.id, deck.pitchSemitones]);

  useEffect(() => {
    audioEngine.setDeckStemMode(deck.id, deck.stemMode);
  }, [deck.id, deck.stemMode]);

  useEffect(() => {
    if (audioEngine.isDeckAutoControlled(deck.id)) return;
    const rate = deck.playbackRate ?? 1;
    const el = mediaRef.current;
    if (el && deck.source === 'local') {
      const clamped = Math.max(0.75, Math.min(1.35, Number.isFinite(rate) ? rate : 1));
      (el as any).preservesPitch = true;
      (el as any).mozPreservesPitch = true;
      (el as any).webkitPreservesPitch = true;
      if (Math.abs(el.playbackRate - clamped) > 0.0004) {
        el.playbackRate = clamped;
      }
    }
    audioEngine.setDeckPlaybackRate(deck.id, rate, true);
  }, [deck.id, deck.playbackRate, deck.source, resolvedUrl]);

  // Pre-analyze intro/coro/outro & BPM and clean up active Web Audio loop when track changes
  useEffect(() => {
    let cancelled = false;
    audioEngine.stopDeckIntroLoop(deck.id);
    introLoopActiveRef.current = false;
    setIntroLoopActive(false);
    setIntroLoopWindow(null);
    if (resolvedUrl && deck.source === 'local' && deck.track) {
      const trackId = deck.track.id;
      const cleanHint = hasExplicitBpmTag(deck.track.name)
        ? extractBpmFromTrackName(deck.track.name)
        : deck.track.sourceType === 'demo'
        ? (deck.track.bpm ?? null)
        : null;
      const trackMeta = {
        id: deck.track.id,
        name: deck.track.name,
        durationSec: deck.track.durationSec,
        hintBpm: cleanHint,
      };
      audioEngine.analyzeAudioUrl(resolvedUrl, trackMeta).then((res) => {
        if (cancelled || !res) return;
        audioEngine.setDeckLoudnessNormDb(deck.id, res.normGainDb);
        if (res.detectedBpm) {
          onDetectedBpm?.(res.detectedBpm, trackId);
        }
        onTrackAnalysis?.({
          trackId,
          detectedBpm: res.detectedBpm,
          introStartSec: res.introStartSec,
          outroStartSec: res.outroStartSec,
          beatOffsetSec: res.beatOffsetSec,
          barOffsetSec: res.barOffsetSec,
          coroStartSec: res.coroStartSec,
          coroMixOutSec: res.coroMixOutSec,
          coroDropInSec: res.coroDropInSec,
          mixInCueSec: res.mixInCueSec,
          detectedKey: res.detectedKey,
          camelotCode: res.camelotCode,
          bpmConfidence: res.bpmConfidence,
          gridConfidence: res.gridConfidence,
          keyConfidence: res.keyConfidence,
          structureConfidence: res.structureConfidence,
          hasVocalIntro: res.hasVocalIntro,
          isVariableTempo: res.isVariableTempo,
          bpmRange: res.bpmRange,
          segmentBpms: res.segmentBpms,
          grooveProfile: res.grooveProfile,
          normGainDb: res.normGainDb,
          integratedLufs: res.integratedLufs,
          truePeakDb: res.truePeakDb,
          frameStepSec: res.frameStepSec,
          energyCurve: res.energyCurve,
          bassCurve: res.bassCurve,
          vocalCurve: res.vocalCurve,
          percussionCurve: res.percussionCurve,
          phrases: res.phrases,
          breaksSec: res.breaksSec,
          dropsSec: res.dropsSec,
        });
      });
    }
    return () => {
      cancelled = true;
      audioEngine.stopDeckIntroLoop(deck.id);
    };
  }, [deck.id, deck.track?.id, resolvedUrl, deck.source]);

  // Visual progress playhead while sample-accurate Web Audio Auto Loop is active
  useEffect(() => {
    if (!introLoopActive || !introLoopWindow || deck.source !== 'local') return;
    const id = window.setInterval(() => {
      const pos = audioEngine.getDeckIntroLoopPosition(deck.id);
      if (pos !== null) {
        onTimeUpdate(pos, introLoopWindow.totalDuration);
      }
    }, 50);
    return () => window.clearInterval(id);
  }, [introLoopActive, introLoopWindow, deck.id, deck.source]);

  const stopIntroLoopAndSeek = (targetSec: number) => {
    if (introLoopActiveRef.current) {
      audioEngine.stopDeckIntroLoop(deck.id);
      introLoopActiveRef.current = false;
      setIntroLoopActive(false);
      setIntroLoopWindow(null);
      if (mediaRef.current) {
        mediaRef.current.currentTime = targetSec;
        if (deck.isPlaying) mediaRef.current.play().catch(() => {});
      }
    }
    onSeek(targetSec);
  };

  const handleToggleIntroLoop = async (overrideBeats?: 1 | 2 | 4 | 8) => {
    if (deck.source !== 'local' || !resolvedUrl) return;
    audioEngine.resume();
    const chosenBeats = overrideBeats ?? loopBeats;

    if (introLoopActiveRef.current && overrideBeats === undefined) {
      // Turn OFF Auto Loop: stop loop and continue the full song seamlessly from the beat
      const resumeSec = audioEngine.stopDeckIntroLoop(deck.id);
      introLoopActiveRef.current = false;
      setIntroLoopActive(false);
      setIntroLoopWindow(null);

      const el = mediaRef.current;
      const targetPos = resumeSec ?? introLoopWindow?.startSec ?? 0;
      if (el) {
        el.currentTime = targetPos;
        onTimeUpdate(targetPos, el.duration || deck.track?.durationSec || 0);
        el.play().catch(() => {});
      }
      if (onSetPlaying) onSetPlaying(true);
      else if (!deck.isPlaying) onTogglePlay();
      return;
    }

    // Turn ON / resize Beat Loop
    const el = mediaRef.current;
    if (el) {
      el.pause();
    }
    const loopAnchor =
      introLoopActiveRef.current && introLoopWindow
        ? introLoopWindow.startSec
        : deck.currentTime > 1
        ? deck.currentTime
        : undefined;
    const info = await audioEngine.startDeckIntroLoop(
      deck.id,
      resolvedUrl,
      deck.track?.bpm,
      chosenBeats,
      loopAnchor
    );
    if (!info) return;

    introLoopActiveRef.current = true;
    setIntroLoopWindow(info);
    setIntroLoopActive(true);
    onTimeUpdate(info.startSec, info.totalDuration);
    if (onSetPlaying) onSetPlaying(true);
    else if (!deck.isPlaying) onTogglePlay();
  };

  const handleStepLoopBeats = (dir: -1 | 1) => {
    const order: (1 | 2 | 4 | 8)[] = [1, 2, 4, 8];
    const idx = order.indexOf(loopBeats);
    const next = order[Math.max(0, Math.min(order.length - 1, idx + dir))];
    setLoopBeats(next);
    if (introLoopActiveRef.current) {
      handleToggleIntroLoop(next);
    }
  };

  // Full-track Overview Waveform + Smooth 60fps Jog Rotation when playing
  useEffect(() => {
    const canvas = overviewCanvasRef.current;
    const ctx2d = canvas?.getContext('2d') || null;
    const waveform = audioEngine.getWaveformData(resolvedUrl);

    const resizeOverview = () => {
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const targetW = Math.max(200, Math.round(rect.width * dpr));
      const targetH = Math.max(20, Math.round(rect.height * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
    };

    const drawOverviewAndJog = () => {
      const el = mediaRef.current;
      const liveTime =
        el && deck.source === 'local' && !introLoopActiveRef.current
          ? el.currentTime
          : deck.currentTime;

      // Smooth 33 1/3 RPM vinyl rotation on Jog Disc
      if (jogDiscRef.current) {
        const deg = (liveTime * 200) % 360;
        jogDiscRef.current.style.transform = `rotate(${deg.toFixed(1)}deg)`;
      }

      if (!canvas || !ctx2d) return;
      resizeOverview();
      const w = canvas.width;
      const h = canvas.height;
      ctx2d.clearRect(0, 0, w, h);

      ctx2d.fillStyle = '#07090E';
      ctx2d.fillRect(0, 0, w, h);

      // Subtle center baseline
      ctx2d.fillStyle = 'rgba(255, 255, 255, 0.08)';
      ctx2d.fillRect(0, Math.floor(h * 0.5), w, 1);

      const dur = deck.duration || waveform?.durationSec || deck.track?.durationSec || 0;
      const playRatio = dur > 0 ? Math.max(0, Math.min(1, liveTime / dur)) : 0;
      const playX = Math.round(playRatio * w);

      if (deck.source === 'local' && deck.track && waveform && waveform.overviewPeaks.length > 0) {
        const bins = waveform.overviewPeaks.length;
        const barW = Math.max(1.5, w / bins);
        const midY = h * 0.52;
        const maxUp = h * 0.44;
        const maxDn = h * 0.36;

        for (let i = 0; i < bins; i++) {
          const x = (i / bins) * w;
          const pk = Math.max(0.08, waveform.overviewPeaks[i]);
          const bass = waveform.overviewBass[i];
          const isPlayed = x < playX;
          const alpha = isPlayed ? 0.38 : 0.95;

          if (isDeckA) {
            if (bass >= 0.72 && pk > 0.65) {
              ctx2d.fillStyle = `rgba(245, 158, 11, ${alpha})`;
            } else if (bass >= 0.45) {
              ctx2d.fillStyle = `rgba(34, 211, 238, ${alpha})`;
            } else {
              ctx2d.fillStyle = `rgba(103, 232, 249, ${alpha})`;
            }
          } else {
            if (bass >= 0.42) {
              ctx2d.fillStyle = `rgba(245, 158, 11, ${alpha})`;
            } else {
              ctx2d.fillStyle = `rgba(56, 189, 248, ${alpha})`;
            }
          }

          const upH = Math.max(2, pk * maxUp);
          const dnH = Math.max(1.5, pk * maxDn);
          ctx2d.fillRect(x, midY - upH, Math.max(1, barW - 0.5), upH + dnH);
        }
      } else if (deck.source === 'local' && deck.track) {
        // Fallback clean progress silhouette before decode finishes
        ctx2d.fillStyle = isDeckA ? 'rgba(34, 211, 238, 0.25)' : 'rgba(245, 158, 11, 0.25)';
        ctx2d.fillRect(0, h * 0.32, playX, h * 0.36);
      }

      // Draw Cue Markers (Intro, Coro, Hot Cues)
      if (deck.source === 'local' && dur > 1) {
        const cuesToDraw = hotCuesRef.current;
        cuesToDraw.forEach((cue, idx) => {
          if (!cue) return;
          const cx = Math.max(2, Math.min(w - 2, (cue.timeSec / dur) * w));
          ctx2d.fillStyle = cue.color;
          ctx2d.fillRect(cx - 1, 0, 2, h);
          ctx2d.fillRect(cx - 3, 0, 6, 4);
          if (idx === 0 || idx === 3) {
            ctx2d.fillRect(cx - 3, h - 4, 6, 4);
          }
        });

        const coroOut = suggestedMixOutSec ?? deck.track?.coroMixOutSec;
        if (typeof coroOut === 'number' && Number.isFinite(coroOut)) {
          const cx = Math.max(2, Math.min(w - 2, (coroOut / dur) * w));
          ctx2d.fillStyle = '#FACC15';
          ctx2d.fillRect(cx - 1, 0, 2.5, h);
        }

        // Playhead cursor line
        ctx2d.fillStyle = '#FFFFFF';
        ctx2d.fillRect(Math.max(0, Math.min(w - 2, playX - 1)), 0, 2.5, h);
      }
    };

    drawOverviewAndJog();
    if (!deck.isPlaying) return;

    let rafId = 0;
    const loop = () => {
      drawOverviewAndJog();
      rafId = requestAnimationFrame(loop);
    };
    rafId = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(rafId);
  }, [
    deck.id,
    deck.isPlaying,
    deck.currentTime,
    deck.duration,
    deck.source,
    deck.track?.id,
    resolvedUrl,
    wfTick,
    hotCues,
    suggestedMixOutSec,
    isDeckA,
  ]);

  // Real-time 60fps audio spectrum visualizer (used in Mobile / Lyrics / Video fallback views)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx2d = canvas.getContext('2d');
    if (!ctx2d) return;

    let rafId = 0;
    const drawFrame = () => {
      const rect = canvas.getBoundingClientRect();
      if (rect.width > 20 && rect.height > 20) {
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const tw = Math.round(rect.width * dpr);
        const th = Math.round(rect.height * dpr);
        if (canvas.width !== tw || canvas.height !== th) {
          canvas.width = tw;
          canvas.height = th;
        }
      }
      const w = canvas.width;
      const h = canvas.height;
      ctx2d.clearRect(0, 0, w, h);

      const { bins, level } = audioEngine.getDeckFrequencyData(deck.id);
      const barCount = 48;
      const gap = 3;
      const barWidth = (w - gap * (barCount - 1)) / barCount;

      const accentPrimary = isDeckA ? '#67E8F9' : '#FBBF24';
      const accentSecondary = isDeckA ? '#22D3EE' : '#F59E0B';

      for (let i = 0; i < barCount; i++) {
        const binIdx = Math.min(
          bins.length - 1,
          Math.floor((i / barCount) * (bins.length * 0.7))
        );
        const raw = bins[binIdx] / 255;
        const val = deck.isPlaying ? Math.max(0.06, raw) : 0.04;
        const barH = val * (h * 0.72);
        const x = i * (barWidth + gap);
        const y = h - barH;

        const grad = ctx2d.createLinearGradient(0, y, 0, h);
        grad.addColorStop(0, accentPrimary);
        grad.addColorStop(1, accentSecondary);
        ctx2d.fillStyle = grad;
        ctx2d.beginPath();
        ctx2d.roundRect(x, y, barWidth, barH, [3, 3, 0, 0]);
        ctx2d.fill();
      }

      if (deck.isPlaying && level > 0.05) {
        ctx2d.strokeStyle = isDeckA
          ? `rgba(34, 211, 238, ${0.2 + level * 0.4})`
          : `rgba(245, 158, 11, ${0.2 + level * 0.4})`;
        ctx2d.lineWidth = 2;
        ctx2d.beginPath();
        ctx2d.arc(w / 2, h * 0.36, 28 + level * 22, 0, Math.PI * 2);
        ctx2d.stroke();
      }
    };

    drawFrame();
    if (!deck.isPlaying || deck.source !== 'local' || !deck.track || deck.track.isVideo) {
      return;
    }

    const loop = () => {
      drawFrame();
      rafId = requestAnimationFrame(loop);
    };
    rafId = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(rafId);
  }, [deck.id, deck.isPlaying, deck.source, deck.track, isDeckA]);

  // Active lyric line computation
  const lyrics = deck.track?.lyrics || [];
  let activeLyricIdx = -1;
  for (let i = 0; i < lyrics.length; i++) {
    if (deck.currentTime >= lyrics[i].timeSec) {
      activeLyricIdx = i;
    }
  }

  const progressPct =
    deck.duration > 0 ? Math.min(100, (deck.currentTime / deck.duration) * 100) : 0;

  const remainingSec =
    deck.duration > 0 ? Math.max(0, deck.duration - deck.currentTime) : 0;

  const isEndingSoon =
    deck.isPlaying && deck.duration > 8 && deck.duration - deck.currentTime <= 15;

  const isVocalRemoved = deck.source === 'local' && deck.stemMode === 'instrumental';
  const isRhythmOnly = deck.source === 'local' && deck.stemMode === 'drums_bass';
  const isVocalOnly = deck.source === 'local' && deck.stemMode === 'vocals';

  const handleToggleVocalRemoval = () => {
    if (deck.source === 'local' && deck.track) {
      onChangeStemMode(deck.stemMode === 'instrumental' ? 'full' : 'instrumental');
    } else {
      onChangeStemMode('instrumental');
    }
  };

  const KeyPickerPopover = showKeyPicker ? (
    <div
      className={`fixed inset-x-3 top-14 z-50 md:inset-auto md:top-0 md:z-40 md:w-64 rounded-xl bg-[#0D1018] border border-white/15 shadow-2xl p-3 space-y-2.5 ${
        isReverse ? 'md:left-[64px] xl:left-[74px]' : 'md:right-[64px] xl:right-[74px]'
      }`}
    >
      <div className="flex items-center justify-between border-b border-white/10 pb-1.5">
        <span className="text-xs font-bold text-white">
          Nota Musical del Cantante
        </span>
        <button
          type="button"
          onClick={() => setShowKeyPicker(false)}
          className="px-2 py-1 text-[11px] text-slate-300 hover:text-white cursor-pointer"
        >
          Cerrar
        </button>
      </div>

      {/* Base key selector */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between text-[11px] text-slate-400">
          <span>Tono original de la pista:</span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() =>
                onChangeTrackBaseKey?.(
                  formatKeyIntl(transposed.base.rootIndex, false)
                )
              }
              className={`px-2 py-1 rounded text-[10px] font-bold cursor-pointer ${
                !transposed.base.isMinor
                  ? 'bg-cyan-500/25 text-cyan-300 border border-cyan-500/40'
                  : 'bg-white/5 text-slate-400'
              }`}
            >
              Mayor
            </button>
            <button
              type="button"
              onClick={() =>
                onChangeTrackBaseKey?.(
                  formatKeyIntl(transposed.base.rootIndex, true)
                )
              }
              className={`px-2 py-1 rounded text-[10px] font-bold cursor-pointer ${
                transposed.base.isMinor
                  ? 'bg-cyan-500/25 text-cyan-300 border border-cyan-500/40'
                  : 'bg-white/5 text-slate-400'
              }`}
            >
              Menor
            </button>
          </div>
        </div>

        <select
          value={transposed.base.rootIndex}
          onChange={(e) => {
            const idx = Number(e.target.value);
            onChangeTrackBaseKey?.(formatKeyIntl(idx, transposed.base.isMinor));
          }}
          className="w-full px-2.5 py-2 rounded bg-[#141824] border border-white/10 text-xs text-white focus:outline-none"
        >
          {CHROMATIC_NOTES.map((n) => (
            <option key={n.index} value={n.index}>
              {n.latin}
              {transposed.base.isMinor ? 'm' : ''} ({n.intl}
              {transposed.base.isMinor ? 'm' : ''})
            </option>
          ))}
        </select>
      </div>

      {/* Target singer note buttons */}
      <div>
        <p className="text-[11px] text-slate-400 mb-1.5">Cantar en nota:</p>
        <div className="grid grid-cols-4 gap-1.5">
          {CHROMATIC_NOTES.map((n) => {
            const isSelected = transposed.targetIndex === n.index;
            return (
              <button
                key={n.index}
                type="button"
                onClick={() => {
                  const delta = shortestSemitoneDelta(
                    transposed.base.rootIndex,
                    n.index
                  );
                  onChangePitch(delta);
                }}
                className={`py-2 md:py-1.5 xl:py-1 rounded text-xs md:text-[11px] xl:text-[10px] font-bold border transition-colors cursor-pointer ${
                  isSelected
                    ? 'bg-[#F4256A] border-[#F4256A] text-white'
                    : 'bg-[#141824] hover:bg-[#1D2333] border-white/10 text-slate-200'
                }`}
              >
                {n.latin}
                {transposed.base.isMinor ? 'm' : ''}
              </button>
            );
          })}
        </div>
      </div>

      <button
        type="button"
        onClick={() => {
          onChangePitch(0);
          setShowKeyPicker(false);
        }}
        className="w-full py-2 md:py-1.5 rounded bg-[#181D2B] hover:bg-[#22293C] border border-white/10 text-xs md:text-[11px] xl:text-[10px] font-semibold text-cyan-300 cursor-pointer"
      >
        Restablecer Tono Original (0)
      </button>
    </div>
  ) : null;

  const PitchAndTransportStrip = (
    <div className="hidden md:flex relative w-[52px] lg:w-[58px] xl:w-[66px] shrink-0 flex-col items-center justify-between py-1 xl:py-1.5 px-1 xl:px-1.5 bg-[#101218] border border-white/15 rounded-lg select-none">
      {/* Musical Note (TONO) or Tempo Pitch (%) readout */}
      <div className="flex flex-col items-center w-full">
        {stripMode === 'tono' ? (
          <button
            type="button"
            onClick={() => setShowKeyPicker((v) => !v)}
            className={`w-full py-0.5 xl:py-1 px-0.5 xl:px-1 rounded border text-center transition-colors cursor-pointer mb-0.5 lg:mb-1 xl:mb-1.5 ${
              deck.pitchSemitones === 0
                ? 'bg-[#0A0B0F] border-[#22D3EE]/55 text-[#22D3EE] hover:bg-[#22D3EE]/15'
                : deck.pitchSemitones > 0
                ? 'bg-[#0A0B0F] border-[#FACC15]/70 text-[#FACC15] hover:bg-[#FACC15]/15'
                : 'bg-[#0A0B0F] border-[#EC287B]/70 text-[#EC287B] hover:bg-[#EC287B]/15'
            }`}
            title="Elegir nota musical del cantante o tono original de la pista"
          >
            <span className="block text-[10px] xl:text-[11px] font-display font-extrabold leading-none truncate">
              {deck.pitchSemitones === 0 && !deck.track?.musicalKey ? '0' : transposed.latin}
            </span>
            {(deck.pitchSemitones !== 0 || deck.track?.musicalKey) && (
              <span className="hidden lg:block text-[8.5px] xl:text-[9px] font-mono-tabular opacity-80 leading-none mt-0.5">
                {deck.pitchSemitones > 0
                  ? `+${deck.pitchSemitones}`
                  : deck.pitchSemitones === 0
                  ? '0 st'
                  : `${deck.pitchSemitones}`}
              </span>
            )}
          </button>
        ) : (
          <button
            type="button"
            onClick={() => onChangePlaybackRate?.(1)}
            className={`w-full py-0.5 xl:py-1 px-0.5 rounded border text-center transition-colors cursor-pointer mb-0.5 lg:mb-1 xl:mb-1.5 ${
              !isTempoSynced
                ? 'bg-[#0A0B0F] border-[#34D399]/55 text-[#34D399] hover:bg-[#34D399]/15'
                : 'bg-[#0A0B0F] border-[#22D3EE] text-[#22D3EE] hover:bg-[#22D3EE]/15'
            }`}
            title="Clic para volver al 0.0% (BPM original de la canción)"
          >
            <span className="block text-[9.5px] xl:text-[10.5px] font-mono-tabular font-extrabold leading-none truncate">
              {pitchPctText}
            </span>
            {deck.track?.bpm ? (
              <span className="hidden lg:block text-[8.5px] xl:text-[9px] font-mono-tabular opacity-85 leading-none mt-0.5">
                {Math.round(deck.track.bpm * playbackRate)} BPM
              </span>
            ) : null}
          </button>
        )}

        {/* Vertical TONO or Tempo PITCH slider */}
        {(() => {
          const isPitchMode = stripMode === 'pitch';
          const clampedPitchRate = Math.max(0.84, Math.min(1.16, playbackRate));
          const thumbTopPct = isPitchMode
            ? ((1.16 - clampedPitchRate) / 0.32) * 100
            : ((12 - deck.pitchSemitones) / 24) * 100;

          return (
            <div
              role="slider"
              aria-label={isPitchMode ? `Pitch Tempo Deck ${deck.id}` : `Tono Deck ${deck.id}`}
              aria-valuemin={isPitchMode ? -16 : -12}
              aria-valuemax={isPitchMode ? 16 : 12}
              aria-valuenow={isPitchMode ? Math.round(pitchPct) : deck.pitchSemitones}
              className="relative h-12 lg:h-14 xl:h-24 w-6 flex items-center justify-center cursor-ns-resize touch-none"
              onDoubleClick={() =>
                isPitchMode ? onChangePlaybackRate?.(1) : onChangePitch(0)
              }
              title={
                isPitchMode
                  ? 'Arrastrar para ajustar BPM · Doble clic = 0% (BPM natural)'
                  : 'Doble clic para volver al tono original (0)'
              }
              onPointerDown={(e) => {
                e.preventDefault();
                const el = e.currentTarget;
                const pointerId = e.pointerId;
                try {
                  el.setPointerCapture?.(pointerId);
                } catch {
                  // Ignore
                }
                const rect = el.getBoundingClientRect();
                const updateFromY = (clientY: number) => {
                  const rel =
                    1 -
                    Math.max(0, Math.min(1, (clientY - rect.top) / Math.max(1, rect.height)));
                  if (isPitchMode) {
                    const nextRate = 0.84 + rel * 0.32;
                    const snappedRate =
                      Math.abs(nextRate - 1) <= 0.008 ? 1 : Number(nextRate.toFixed(4));
                    onChangePlaybackRate?.(snappedRate);
                  } else {
                    const semi = Math.round(rel * 24 - 12);
                    onChangePitch(semi);
                  }
                };
                updateFromY(e.clientY);
                const onMove = (ev: PointerEvent) => updateFromY(ev.clientY);
                const onUp = () => {
                  try {
                    el.releasePointerCapture?.(pointerId);
                  } catch {
                    // Ignore
                  }
                  window.removeEventListener('pointermove', onMove);
                  window.removeEventListener('pointerup', onUp);
                  window.removeEventListener('pointercancel', onUp);
                };
                window.addEventListener('pointermove', onMove);
                window.addEventListener('pointerup', onUp);
                window.addEventListener('pointercancel', onUp);
              }}
            >
              <div className="w-1 h-full bg-[#090A0E] rounded-full relative border border-white/10">
                <div
                  className={`absolute top-1/2 -left-1.5 -right-1.5 h-[1px] ${
                    isPitchMode ? 'bg-[#34D399]/60' : 'bg-[#FACC15]/50'
                  }`}
                />
                <div
                  className={`absolute left-1/2 -translate-x-1/2 w-5 h-2 rounded-sm border border-[#090A0E] ${
                    isPitchMode
                      ? 'bg-[#34D399] shadow-[0_0_6px_rgba(52,211,153,0.55)]'
                      : 'bg-[#FACC15] shadow-[0_0_6px_rgba(250,204,21,0.5)]'
                  }`}
                  style={{
                    top: `${Math.max(0, Math.min(100, thumbTopPct))}%`,
                    transform: 'translate(-50%, -50%)',
                  }}
                />
              </div>
            </div>
          );
        })()}

        <button
          type="button"
          onClick={() => setStripMode((m) => (m === 'tono' ? 'pitch' : 'tono'))}
          className={`px-1 py-0.5 rounded text-[8px] lg:text-[9px] font-extrabold tracking-wider mt-0.5 cursor-pointer transition-colors ${
            stripMode === 'tono'
              ? 'text-[#FACC15] hover:bg-[#FACC15]/15'
              : 'text-[#34D399] bg-[#34D399]/10 hover:bg-[#34D399]/20'
          }`}
          title="Tocar para alternar entre TONO (semitonos) y PITCH (velocidad BPM)"
        >
          {stripMode === 'tono' ? 'TONO' : 'PITCH'}
        </button>

        {/* - / + Step Buttons (Semitones or Tempo Pitch %) */}
        <div className="flex items-center justify-center gap-0.5 lg:gap-1 mt-0.5">
          <button
            type="button"
            onClick={() =>
              stripMode === 'tono'
                ? onChangePitch(Math.max(-12, deck.pitchSemitones - 1))
                : onChangePlaybackRate?.(
                    Math.max(0.78, Number((playbackRate - 0.005).toFixed(4)))
                  )
            }
            className="w-[18px] h-[18px] lg:w-5 lg:h-5 rounded bg-[#0A0B0F] hover:bg-[#1C202C] border border-white/20 text-slate-100 text-[11px] lg:text-xs font-bold flex items-center justify-center cursor-pointer"
            title={stripMode === 'tono' ? 'Bajar 1 semitono' : 'Bajar Pitch -0.5% (más lento)'}
          >
            -
          </button>
          <button
            type="button"
            onClick={() =>
              stripMode === 'tono'
                ? onChangePitch(Math.min(12, deck.pitchSemitones + 1))
                : onChangePlaybackRate?.(
                    Math.min(1.25, Number((playbackRate + 0.005).toFixed(4)))
                  )
            }
            className="w-[18px] h-[18px] lg:w-5 lg:h-5 rounded bg-[#0A0B0F] hover:bg-[#1C202C] border border-white/20 text-slate-100 text-[11px] lg:text-xs font-bold flex items-center justify-center cursor-pointer"
            title={stripMode === 'tono' ? 'Subir 1 semitono' : 'Subir Pitch +0.5% (más rápido)'}
          >
            +
          </button>
        </div>
      </div>

      {/* CUE & PLAY circular buttons */}
      <div className="flex flex-col items-center gap-1 lg:gap-1.5 mt-1">
        <button
          type="button"
          onClick={onCue}
          className="w-8 h-8 lg:w-[34px] lg:h-[34px] xl:w-9 xl:h-9 rounded-full border-2 border-[#FACC15] bg-[#0A0B0F] hover:bg-[#FACC15]/20 text-[#FACC15] text-[8.5px] xl:text-[9px] font-extrabold tracking-wide flex items-center justify-center transition-colors cursor-pointer active:scale-95 shadow-[0_0_10px_rgba(250,204,21,0.25)]"
          title="CUE: Fijar o volver al punto Cue"
        >
          CUE
        </button>

        <button
          type="button"
          onClick={onTogglePlay}
          className={`w-8 h-8 lg:w-[34px] lg:h-[34px] xl:w-9 xl:h-9 rounded-full border-2 flex items-center justify-center transition-all cursor-pointer active:scale-95 ${
            deck.isPlaying
              ? isDeckA
                ? 'border-[#22D3EE] bg-[#22D3EE] text-[#090A0E] shadow-[0_0_18px_rgba(34,211,238,0.8)] animate-pulse'
                : 'border-[#F59E0B] bg-[#F59E0B] text-[#090A0E] shadow-[0_0_18px_rgba(245,158,11,0.8)] animate-pulse'
              : isDeckA
              ? 'border-[#22D3EE] bg-[#0A0B0F] hover:bg-[#22D3EE]/15 text-[#22D3EE]'
              : 'border-[#F59E0B] bg-[#0A0B0F] hover:bg-[#F59E0B]/15 text-[#F59E0B]'
          }`}
          title={deck.isPlaying ? 'Pausar Deck' : 'Reproducir Deck'}
        >
          {deck.isPlaying ? (
            <Pause className="w-3.5 h-3.5 xl:w-4 xl:h-4 fill-current" />
          ) : (
            <Play className="w-3.5 h-3.5 xl:w-4 xl:h-4 fill-current ml-0.5" />
          )}
        </button>
      </div>
    </div>
  );

  const showSpecialMediaView =
    deck.source === 'youtube' ||
    Boolean(deck.track?.isVideo) ||
    Boolean(deck.track && deck.showLyricsOverlay && lyrics.length > 0);

  const DeckMonitorSection = (
    <div className="flex-1 min-w-0 flex flex-col">
      {/* Main Pro VirtualDJ Deck Frame (Cyan border on Deck A, Amber-Orange border on Deck B) */}
      <div
        className={`${
          deck.isExpanded
            ? 'fixed inset-3 md:inset-4 z-50 bg-[#0A0C12] border-2 border-[#FACC15] rounded-2xl shadow-2xl p-3 md:p-4 flex flex-col'
            : `relative flex-1 min-h-[116px] bg-[#0C0E14] border-2 ${
                isEndingSoon
                  ? 'border-red-500 studio-ending-blink'
                  : deck.isPlaying
                  ? isDeckA
                    ? 'border-[#22D3EE] studio-deck-pulse-a'
                    : 'border-[#F59E0B] studio-deck-pulse-b'
                  : isDeckA
                  ? 'border-[#22D3EE]/75'
                  : 'border-[#F59E0B]/75'
              } rounded-lg overflow-hidden flex flex-col`
        }`}
      >
        {/* ROW 1: Desktop & Tablet Pro Track Header Bar */}
        <div className="hidden md:flex items-center justify-between gap-1 lg:gap-1.5 xl:gap-2 px-1.5 lg:px-2 py-1 bg-[#12151E] border-b border-white/10 z-20 shrink-0">
          {/* Left: Mini Album Vinyl Square + DECK Badge + Title */}
          <div className="flex items-center gap-1 lg:gap-1.5 min-w-0 flex-1">
            <div
              className={`hidden lg:flex w-5 h-5 xl:w-6 xl:h-6 rounded border shrink-0 items-center justify-center overflow-hidden ${
                isDeckA
                  ? 'bg-gradient-to-br from-[#7F1D1D] via-[#0F172A] to-[#083344] border-[#22D3EE]/60'
                  : 'bg-gradient-to-br from-[#7F1D1D] via-[#1C1917] to-[#451A03] border-[#F59E0B]/60'
              }`}
            >
              <Disc3
                className={`w-3.5 h-3.5 ${
                  isDeckA ? 'text-[#22D3EE]' : 'text-[#F59E0B]'
                } ${deck.isPlaying ? 'animate-spin' : ''}`}
                style={{ animationDuration: '2.4s' }}
              />
            </div>

            <span
              className={`inline-flex items-center gap-1 px-1 xl:px-1.5 py-0.5 rounded text-[9px] lg:text-[9.5px] xl:text-[10px] font-extrabold tracking-wide whitespace-nowrap shrink-0 ${
                isDeckA ? 'bg-[#22D3EE] text-[#090A0E]' : 'bg-[#F59E0B] text-[#090A0E]'
              }`}
            >
              {(deck.isPlaying || isEndingSoon) && (
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    isEndingSoon
                      ? 'bg-red-600 shadow-[0_0_8px_#EF4444] studio-led-blink'
                      : 'bg-[#090A0E] studio-led-beat'
                  }`}
                />
              )}
              <span>DECK {deck.id}</span>
            </span>

            <div className="min-w-[56px] flex-1 leading-tight">
              <p className="text-[10.5px] xl:text-xs font-bold text-slate-100 truncate">
                {deck.source === 'youtube'
                  ? deck.youtubeTitle || 'YouTube Karaoke'
                  : deck.track?.name || `Carga una pista en Deck ${deck.id}`}
              </p>
            </div>
          </div>

          {/* Right: Quick icons + Big Tabular BPM + SYNC + Key + Remaining Time */}
          <div className="flex items-center gap-1 xl:gap-1.5 shrink-0">
            {deck.track && deck.source === 'local' && (
              <>
                {/* Large BPM Readout */}
                <button
                  type="button"
                  onClick={() => {
                    if (isTempoSynced) onChangePlaybackRate?.(1);
                  }}
                  className={`px-1 xl:px-1.5 py-0.5 rounded bg-[#080A0F] border text-[10px] xl:text-xs font-mono-tabular font-extrabold whitespace-nowrap transition-colors ${
                    isTempoSynced
                      ? 'border-[#34D399]/70 text-[#34D399] hover:text-white cursor-pointer'
                      : isDeckA
                      ? 'border-[#22D3EE]/40 text-[#22D3EE] cursor-default'
                      : 'border-[#F59E0B]/40 text-[#F59E0B] cursor-default'
                  }`}
                  title={
                    isTempoSynced
                      ? 'Pitch ajustado — Clic para volver instantáneamente al BPM original (0%)'
                      : 'BPM calibrado de la pista'
                  }
                >
                  {deck.track.bpm
                    ? deck.syncedBpm && isTempoSynced
                      ? `${Math.round(deck.track.bpm)}→${Math.round(deck.syncedBpm)} BPM`
                      : `${Math.round(deck.track.bpm * playbackRate)} BPM`
                    : 'AUDIO'}
                </button>

                {deck.track.bpm && onSyncBpm && (
                  <button
                    type="button"
                    onClick={onSyncBpm}
                    className={`px-1 xl:px-1.5 py-0.5 rounded text-[9px] xl:text-[9.5px] font-extrabold border transition-colors cursor-pointer whitespace-nowrap ${
                      isTempoSynced
                        ? 'bg-[#34D399] border-[#34D399] text-[#090A0E] shadow-[0_0_8px_rgba(52,211,153,0.45)]'
                        : 'bg-[#080A0F] hover:bg-[#34D399]/20 border-[#34D399]/45 text-[#34D399]'
                    }`}
                    title={
                      isTempoSynced
                        ? 'Clic para volver suavemente al BPM natural de esta canción'
                        : 'SYNC: Igualar Pitch/BPM con el otro Deck'
                    }
                  >
                    {isTempoSynced ? `SYNC ${pitchPctText}` : 'SYNC'}
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setShowKeyPicker((v) => !v)}
                  className="hidden xl:inline-flex px-1.5 py-0.5 rounded bg-[#080A0F] border border-white/15 hover:border-[#22D3EE]/60 text-[10px] font-mono-tabular font-bold text-slate-200 cursor-pointer whitespace-nowrap"
                  title="Cambiar tono original o nota musical del cantante"
                >
                  {transposed.intl}
                </button>
              </>
            )}

            {/* Time remaining & elapsed */}
            <span className="hidden lg:inline-block text-[10px] xl:text-xs font-mono-tabular font-bold text-slate-200 bg-[#080A0F] border border-white/10 rounded px-1.5 py-0.5 whitespace-nowrap">
              {deck.duration > 0 ? `-${formatTime(remainingSec)}` : '0:00'}
            </span>

            {/* Toggle Local / YouTube */}
            <button
              type="button"
              onClick={() =>
                onChangeSource(deck.source === 'local' ? 'youtube' : 'local')
              }
              className={`px-1 xl:px-1.5 py-0.5 rounded text-[9px] xl:text-[9.5px] font-bold border transition-colors cursor-pointer whitespace-nowrap ${
                deck.source === 'local'
                  ? 'bg-[#0A0B0F] hover:bg-[#191D29] text-[#22D3EE] border-[#22D3EE]/50'
                  : 'bg-[#EC287B] hover:bg-[#F43F8E] text-white border-[#EC287B]'
              }`}
              title="Cambiar entre Audio Local y YouTube Karaoke"
            >
              {deck.source === 'local' ? 'Local' : 'YT'}
            </button>

            {onUnloadTrack && deck.track && (
              <button
                type="button"
                onClick={onUnloadTrack}
                className="p-1 rounded bg-[#0A0B0F] hover:bg-red-950/60 border border-white/10 hover:border-red-500/50 text-slate-400 hover:text-red-400 cursor-pointer"
                title={`Descargar pista del Deck ${deck.id}`}
              >
                <Trash2 className="w-3 h-3" />
              </button>
            )}

            <button
              type="button"
              onClick={onToggleExpand}
              className="p-1 rounded bg-[#0A0B0F] hover:bg-[#1C202C] border border-white/15 hover:border-[#FACC15]/60 text-slate-200 cursor-pointer"
              title={deck.isExpanded ? 'Minimizar pantalla' : 'Proyectar en grande'}
            >
              {deck.isExpanded ? (
                <Minimize2 className="w-3 h-3 text-[#FACC15]" />
              ) : (
                <Maximize2 className="w-3 h-3 text-[#FACC15]" />
              )}
            </button>
          </div>
        </div>

        {/* ROW 2: Desktop & Tablet Full-Track Overview Waveform Scrub Bar */}
        {deck.source === 'local' && (
          <div className="hidden md:block relative h-6 lg:h-7 xl:h-8 w-full bg-[#07090E] border-b border-white/10 shrink-0">
            <canvas
              ref={overviewCanvasRef}
              onClick={(e) => {
                if (deck.source !== 'local' || !deck.duration) return;
                const rect = e.currentTarget.getBoundingClientRect();
                const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                stopIntroLoopAndSeek(ratio * deck.duration);
              }}
              className="w-full h-full block cursor-pointer"
              title="Vista general completa de la canción — Clic para saltar al instante"
            />
            {/* Compact timestamps overlaid neatly in corners */}
            <span className="pointer-events-none absolute left-1.5 bottom-0.5 text-[9px] font-mono-tabular font-semibold text-white/80 drop-shadow">
              {formatTime(deck.currentTime)}
            </span>
            <span className="pointer-events-none absolute right-1.5 bottom-0.5 text-[9px] font-mono-tabular font-semibold text-slate-300/80 drop-shadow">
              {formatTime(deck.duration)}
            </span>
          </div>
        )}

        {/* ROW 3: Viewport Body (Pro DJ Vinyl Jog + Stems + 8 Hot Cue Pads, OR Video / YouTube / Lyrics) */}
        <div className="relative flex-1 min-h-0 flex items-center justify-center overflow-hidden studio-wave-grid">
          {/* Ending-Soon Red/Amber Blinking Light Warning Banner (bottom corner on desktop so toolbar stays completely clear) */}
          {isEndingSoon && (
            <div className="absolute top-1.5 md:top-auto md:bottom-1.5 inset-x-1.5 md:inset-x-auto md:left-1.5 z-30 flex items-center justify-center md:justify-start pointer-events-none">
              <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-red-600/95 text-white shadow-[0_0_16px_rgba(239,68,68,0.85)] border border-yellow-300/70 animate-pulse">
                <span className="w-1.5 h-1.5 rounded-full bg-yellow-300 studio-led-blink shrink-0" />
                <AlertTriangle className="w-2.5 h-2.5 shrink-0" />
                <span className="text-[8.5px] lg:text-[9px] font-extrabold tracking-wider uppercase leading-none">
                  PISTA POR TERMINAR
                </span>
              </div>
            </div>
          )}

          {/* Hidden/Active HTML5 Media Element for Local Audio/Video */}
          {resolvedUrl && (
            <video
              ref={mediaRef}
              src={resolvedUrl}
              preload="auto"
              playsInline
              className={
                deck.source === 'local' && deck.track?.isVideo
                  ? 'w-full h-full object-contain bg-black'
                  : 'hidden'
              }
              onTimeUpdate={(e) => {
                if (deck.source !== 'local') return;
                const el = e.currentTarget;
                if (pendingSeekRef.current !== null && el.readyState >= 1) {
                  const target = pendingSeekRef.current;
                  pendingSeekRef.current = null;
                  if (!audioEngine.isDeckAutoControlled(deck.id) && el.paused && Math.abs(el.currentTime - target) > 0.08) {
                    el.currentTime = target;
                    return;
                  }
                }
                onTimeUpdate(el.currentTime, el.duration || deck.track?.durationSec || 0);
              }}
              onLoadedMetadata={(e) => {
                const el = e.currentTarget;
                if (!audioEngine.isDeckAutoControlled(deck.id)) {
                  const rate = deck.playbackRate ?? 1;
                  (el as any).preservesPitch = true;
                  (el as any).mozPreservesPitch = true;
                  (el as any).webkitPreservesPitch = true;
                  el.playbackRate = Math.max(0.75, Math.min(1.35, rate));
                }
                if (pendingSeekRef.current !== null) {
                  const target = pendingSeekRef.current;
                  pendingSeekRef.current = null;
                  if (!audioEngine.isDeckAutoControlled(deck.id) && Math.abs(el.currentTime - target) > 0.08) {
                    el.currentTime = target;
                  }
                }
                if (deck.source === 'local') {
                  onTimeUpdate(el.currentTime, el.duration || deck.track?.durationSec || 0);
                }
              }}
              onPlay={(e) => {
                if (deck.source !== 'local') {
                  e.currentTarget.pause();
                  return;
                }
                if (audioEngine.isDeckAutoControlled(deck.id)) return;
                const el = e.currentTarget;
                const rate = deck.playbackRate ?? 1;
                (el as any).preservesPitch = true;
                (el as any).mozPreservesPitch = true;
                (el as any).webkitPreservesPitch = true;
                const clamped = Math.max(0.75, Math.min(1.35, rate));
                if (Math.abs(el.playbackRate - clamped) > 0.0004) {
                  el.playbackRate = clamped;
                }
              }}
              onError={() => {
                if (deck.source === 'local' && deck.track && resolvedUrl) {
                  attemptAudioRecovery(resolvedUrl, deck.track.id, deck.track.name);
                }
              }}
              onEnded={() => {
                if (deck.source !== 'local') return;
                onEnded();
              }}
            />
          )}

          {isRecoveringAudio && (
            <div className="absolute inset-0 z-30 bg-black/75 flex items-center justify-center">
              <span className="px-3 py-1.5 rounded bg-[#141720] border border-[#34D399]/60 text-xs font-bold text-[#34D399]">
                Adaptando formato de audio...
              </span>
            </div>
          )}

          {/* YOUTUBE MODE */}
          {deck.source === 'youtube' ? (
            deck.youtubeId ? (
              <div className="relative w-full h-full">
                <iframe
                  key={deck.youtubeId}
                  ref={ytIframeRef}
                  className="w-full h-full border-0"
                  src={`https://www.youtube.com/embed/${deck.youtubeId}?enablejsapi=1&autoplay=0&playsinline=1&rel=0&modestbranding=1&origin=${encodeURIComponent(
                    typeof window !== 'undefined' ? window.location.origin : ''
                  )}`}
                  title={`Deck ${deck.id} YouTube Karaoke`}
                  allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                  referrerPolicy="strict-origin-when-cross-origin"
                  allowFullScreen
                  onLoad={() => {
                    const win = ytIframeRef.current?.contentWindow;
                    if (!win) return;
                    const volPct = Math.round(
                      Math.max(0, Math.min(1, channelVolumeRef.current)) * 100
                    );
                    win.postMessage(
                      JSON.stringify({ event: 'command', func: 'setVolume', args: [volPct] }),
                      '*'
                    );
                    win.postMessage(
                      JSON.stringify({
                        event: 'command',
                        func: isPlayingRef.current ? 'playVideo' : 'pauseVideo',
                        args: [],
                      }),
                      '*'
                    );
                  }}
                />
                <a
                  href={`https://www.youtube.com/watch?v=${deck.youtubeId}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="absolute bottom-1.5 right-1.5 z-10 px-1.5 py-0.5 rounded bg-black/75 hover:bg-red-600 text-[9px] font-semibold text-slate-200 hover:text-white border border-white/15 transition-colors"
                  title="Abrir en YouTube si el video restringe reproducción incrustada"
                >
                  YT ↗
                </a>
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center text-center p-2 lg:p-3 gap-2">
                <div className="w-9 h-9 md:w-10 md:h-10 rounded-full bg-red-600/15 border border-red-500/30 flex items-center justify-center">
                  <Youtube className="w-4 h-4 md:w-5 md:h-5 text-red-400" />
                </div>
                <div className="hidden lg:block">
                  <p className="text-xs font-semibold text-slate-200">
                    Modo YouTube Karaoke — Deck {deck.id}
                  </p>
                  <p className="text-[11px] text-slate-400 mt-1">
                    Busca un karaoke en la pestaña YouTube Karaoke y cárgalo aquí.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={onSelectYoutubeTab}
                  className="px-2.5 py-1 md:px-3 md:py-1.5 rounded-md bg-red-600 hover:bg-red-500 text-white text-[10px] md:text-xs font-semibold cursor-pointer"
                >
                  Buscar YouTube
                </button>
              </div>
            )
          ) : !deck.track ? (
            /* IDLE WATERMARK STATE (still shows empty turntable silhouette + ShowLive mark on md+) */
            <div className="w-full h-full flex items-center justify-center gap-4 px-4 select-none pointer-events-none">
              <div
                className={`hidden md:flex w-[74px] h-[74px] lg:w-[88px] lg:h-[88px] xl:w-[112px] xl:h-[112px] rounded-full border-2 ${
                  isDeckA
                    ? 'border-[#22D3EE]/35 bg-[#0E131D]'
                    : 'border-[#F59E0B]/35 bg-[#121116]'
                } items-center justify-center shadow-inner shrink-0`}
              >
                <div className="w-8 h-8 rounded-full border border-white/15 bg-[#080A0F] flex items-center justify-center">
                  <Disc3
                    className={`w-4 h-4 ${isDeckA ? 'text-[#22D3EE]/50' : 'text-[#F59E0B]/50'}`}
                  />
                </div>
              </div>
              <div className="flex flex-col items-center justify-center">
                <div
                  className={`md:hidden w-9 h-9 rounded-full bg-[#101218] border-2 ${
                    isDeckA
                      ? 'border-[#22D3EE]/60 shadow-[0_0_16px_rgba(34,211,238,0.2)]'
                      : 'border-[#F59E0B]/60 shadow-[0_0_16px_rgba(245,158,11,0.2)]'
                  } flex items-center justify-center mb-1.5`}
                >
                  <Mic className={`w-4 h-4 ${isDeckA ? 'text-[#22D3EE]' : 'text-[#F59E0B]'}`} />
                </div>
                <span className="font-display text-[10px] xl:text-xs tracking-[0.3em] font-bold text-[#FACC15]/75 uppercase">
                  ShowLive
                </span>
                <span className="hidden md:block text-[10px] text-slate-500 mt-0.5">
                  Carga una pista desde la biblioteca
                </span>
              </div>
            </div>
          ) : showSpecialMediaView ? (
            /* VIDEO OR KARAOKE LYRICS OVERLAY MODE */
            <div className="relative w-full h-full flex flex-col justify-between">
              {!deck.track.isVideo && (
                <canvas
                  ref={canvasRef}
                  width={560}
                  height={220}
                  className="absolute inset-0 w-full h-full opacity-90 pointer-events-none"
                />
              )}
              {!deck.track.isVideo && (
                <div className="relative z-10 flex items-center justify-end px-2 py-1">
                  <button
                    type="button"
                    onClick={onToggleLyricsOverlay}
                    className="px-2 py-0.5 rounded bg-black/75 border border-white/20 text-[10px] font-bold text-slate-200 hover:text-white cursor-pointer"
                  >
                    Vista Pads
                  </button>
                </div>
              )}
              {deck.showLyricsOverlay && lyrics.length > 0 && (
                <div className="relative z-10 px-3 xl:px-4 py-2.5 xl:py-3 text-center bg-gradient-to-t from-black/90 via-black/60 to-transparent mt-auto uppercase">
                  {activeLyricIdx > 0 && (
                    <p className="text-xs xl:text-[11px] text-slate-400 truncate">
                      {lyrics[activeLyricIdx - 1]?.text}
                    </p>
                  )}
                  <p
                    className={`font-display font-bold leading-snug my-1 ${
                      deck.isExpanded
                        ? 'text-2xl sm:text-3xl'
                        : 'text-base sm:text-lg md:text-base'
                    } text-white drop-shadow`}
                  >
                    {lyrics[Math.max(0, activeLyricIdx)]?.text}
                  </p>
                  {lyrics[Math.max(0, activeLyricIdx) + 1] && (
                    <p className="text-xs xl:text-[11px] text-slate-400 truncate">
                      {lyrics[Math.max(0, activeLyricIdx) + 1]?.text}
                    </p>
                  )}
                </div>
              )}
            </div>
          ) : (
            /* PRO VIRTUALDJ AUDIO INTERIOR: Desktop/Tablet Spinning Vinyl Jog + Stems/Loops + 8 Hot Cue Pads; Mobile Spectrum */
            <>
              {/* Desktop & Tablet Pro Bay (md+) */}
              <div className="hidden md:flex w-full h-full items-center gap-2 lg:gap-2.5 xl:gap-3 px-2 lg:px-2.5 py-1.5 min-h-0">
                {/* Left: Spinning Vinyl Turntable Jog Wheel */}
                <button
                  type="button"
                  onClick={onTogglePlay}
                  className={`relative shrink-0 w-[72px] h-[72px] lg:w-[88px] lg:h-[88px] xl:w-[114px] xl:h-[114px] rounded-full p-[3px] flex items-center justify-center cursor-pointer transition-shadow ${
                    deck.isPlaying
                      ? isDeckA
                        ? 'bg-gradient-to-br from-[#38BDF8] via-[#1E293B] to-[#0891B2] shadow-[0_0_16px_rgba(34,211,238,0.45)]'
                        : 'bg-gradient-to-br from-[#FBBF24] via-[#27272A] to-[#D97706] shadow-[0_0_16px_rgba(245,158,11,0.45)]'
                      : 'bg-gradient-to-br from-slate-500/70 via-[#1E2330] to-slate-700/60 shadow-inner'
                  }`}
                  title={
                    deck.isPlaying
                      ? `Plato Deck ${deck.id} girando — Clic para pausar`
                      : `Plato Deck ${deck.id} — Clic para reproducir`
                  }
                >
                  {/* Dark metallic platter */}
                  <div className="relative w-full h-full rounded-full bg-[#090B10] border border-white/15 flex items-center justify-center overflow-hidden">
                    {/* Vinyl grooves */}
                    <div className="absolute inset-1 rounded-full border border-white/10 pointer-events-none" />
                    <div className="absolute inset-2.5 rounded-full border border-white/5 pointer-events-none" />

                    {/* Rotating Crimson & Gold Center Vinyl Label */}
                    <div
                      ref={jogDiscRef}
                      className="relative w-[68%] h-[68%] rounded-full bg-[radial-gradient(circle_at_35%_30%,#EF4444_0%,#991B1B_45%,#18181B_88%)] border border-white/25 flex items-center justify-center shadow-lg"
                    >
                      {/* Vinyl Cue Needle Marker */}
                      <div className="absolute top-0.5 left-1/2 -translate-x-1/2 w-[2.5px] h-2.5 rounded-full bg-white shadow-[0_0_5px_#FFF]" />
                      {/* Inner dark label ring */}
                      <div className="w-[38%] h-[38%] rounded-full bg-[#090B10] border border-white/30 flex items-center justify-center">
                        <div className="w-1.5 h-1.5 rounded-full bg-slate-200" />
                      </div>
                    </div>
                  </div>
                </button>

                {/* Right: Stems & Beat-Loop Strip + 2x4 Hot Cue Matrix */}
                <div className="flex-1 min-w-0 h-full flex flex-col justify-between gap-1 lg:gap-1.5 min-h-0">
                  {/* Top Control Toolbar: Stems + Beat Loop + Letra IA */}
                  <div className="flex items-center justify-between gap-0.5 xl:gap-1 shrink-0 overflow-hidden">
                    {/* Stems Trio */}
                    <div className="flex items-center gap-0.5 xl:gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={handleToggleVocalRemoval}
                        className={`inline-flex items-center gap-0.5 px-1 xl:px-1.5 py-0.5 rounded text-[8.5px] xl:text-[9.5px] font-extrabold border transition-all cursor-pointer whitespace-nowrap ${
                          isVocalRemoved
                            ? 'bg-[#FACC15] border-[#FACC15] text-[#090A0E] shadow-[0_0_8px_rgba(250,204,21,0.45)]'
                            : 'bg-[#10131C] hover:bg-[#191E2B] text-slate-200 border-white/15'
                        }`}
                        title={
                          isVocalRemoved
                            ? 'Pista Sin Voz activa (clic para restaurar voz original)'
                            : 'Quitar voz en tiempo real para cantar sobre la pista'
                        }
                      >
                        <MicOff className="w-2.5 h-2.5 shrink-0" />
                        <span className="xl:hidden">{isVocalRemoved ? 'Sin Voz' : 'Sin Voz'}</span>
                        <span className="hidden xl:inline">
                          {isVocalRemoved ? 'Sin Voz ON' : 'Quitar Voz'}
                        </span>
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          onChangeStemMode(isRhythmOnly ? 'full' : 'drums_bass')
                        }
                        className={`px-1 xl:px-1.5 py-0.5 rounded text-[8.5px] xl:text-[9.5px] font-bold border transition-colors cursor-pointer whitespace-nowrap ${
                          isRhythmOnly
                            ? 'bg-[#22D3EE] border-[#22D3EE] text-[#090A0E]'
                            : 'bg-[#10131C] hover:bg-[#191E2B] text-slate-300 border-white/15'
                        }`}
                        title="Aislar Ritmo & Bajo (Stems)"
                      >
                        Ritmo
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          onChangeStemMode(isVocalOnly ? 'full' : 'vocals')
                        }
                        className={`hidden xl:inline-flex px-1.5 py-0.5 rounded text-[9.5px] font-bold border transition-colors cursor-pointer whitespace-nowrap ${
                          isVocalOnly
                            ? 'bg-[#EC287B] border-[#EC287B] text-white'
                            : 'bg-[#10131C] hover:bg-[#191E2B] text-slate-300 border-white/15'
                        }`}
                        title="Aislar Solo Voz (Acapella)"
                      >
                        Voz
                      </button>
                    </div>

                    {/* Beat Loop Controls (1/2 | Loop 4B | 2x | -> Pad) */}
                    <div className="flex items-center bg-[#080A0F] border border-white/15 rounded overflow-hidden shrink-0">
                      <button
                        type="button"
                        onClick={() => handleStepLoopBeats(-1)}
                        disabled={loopBeats === 1}
                        className="px-1 py-0.5 text-[8.5px] xl:text-[9px] font-bold text-slate-300 hover:bg-white/10 disabled:opacity-35 cursor-pointer"
                        title="Reducir duración del Loop (1/2)"
                      >
                        ½
                      </button>
                      <button
                        type="button"
                        onClick={() => handleToggleIntroLoop()}
                        className={`inline-flex items-center gap-0.5 px-1 xl:px-1.5 py-0.5 text-[8.5px] xl:text-[9.5px] font-extrabold border-x border-white/10 transition-colors cursor-pointer whitespace-nowrap ${
                          introLoopActive
                            ? isDeckA
                              ? 'bg-[#22D3EE] text-[#090A0E]'
                              : 'bg-[#F59E0B] text-[#090A0E]'
                            : 'text-[#22D3EE] hover:bg-[#22D3EE]/15'
                        }`}
                        title={`Loop automático de ${loopBeats} tiempos`}
                      >
                        <Repeat className="w-2.5 h-2.5 shrink-0" />
                        <span>{introLoopActive ? `${loopBeats}B ON` : `${loopBeats}B`}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleStepLoopBeats(1)}
                        disabled={loopBeats === 8}
                        className="px-1 py-0.5 text-[8.5px] xl:text-[9px] font-bold text-slate-300 hover:bg-white/10 disabled:opacity-35 cursor-pointer"
                        title="Duplicar duración del Loop (2x)"
                      >
                        2x
                      </button>
                      {onCaptureIntroToPad && resolvedUrl && (
                        <button
                          type="button"
                          onClick={() => onCaptureIntroToPad(deck.id)}
                          className="hidden xl:inline-flex px-1.5 py-0.5 text-[9px] font-extrabold border-l border-white/10 text-[#FACC15] hover:bg-[#FACC15]/15 cursor-pointer whitespace-nowrap"
                          title="Enviar primera cola base al Sampler"
                        >
                          →Pad
                        </button>
                      )}
                    </div>

                    {/* Lyrics button */}
                    {deck.track.hasAiLyrics ? (
                      <button
                        type="button"
                        onClick={onToggleLyricsOverlay}
                        className="inline-flex items-center gap-0.5 px-1 xl:px-1.5 py-0.5 rounded bg-[#10131C] hover:bg-[#191E2B] border border-white/15 text-[8.5px] xl:text-[9px] font-semibold text-slate-200 cursor-pointer shrink-0 whitespace-nowrap"
                      >
                        <Music className="w-2.5 h-2.5 text-[#EC287B]" />
                        <span>Letra</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={onRequestAiLyrics}
                        className="inline-flex items-center gap-0.5 px-1 xl:px-1.5 py-0.5 rounded bg-purple-600/25 hover:bg-purple-600/45 border border-purple-400/40 text-[8.5px] xl:text-[9px] font-semibold text-purple-100 cursor-pointer shrink-0 whitespace-nowrap"
                        title="Generar letra sincronizada con IA"
                      >
                        <Sparkles className="w-2.5 h-2.5" />
                        <span className="hidden xl:inline">Letra IA</span>
                      </button>
                    )}
                  </div>

                  {/* 2x4 (8-Pad) Hot Cue Matrix */}
                  <div className="grid grid-cols-4 grid-rows-2 gap-1 xl:gap-1.5 flex-1 min-h-0">
                    {hotCues.map((cue, idx) => {
                      const isSet = cue !== null;
                      const padNumber = idx + 1;
                      return (
                        <div
                          key={padNumber}
                          className="relative group min-h-0 min-w-0 flex"
                        >
                          <button
                            type="button"
                            onClick={() => {
                              if (isSet) {
                                stopIntroLoopAndSeek(cue.timeSec);
                              } else {
                                updateTrackHotCue(idx, {
                                  timeSec: deck.currentTime,
                                  label: `Cue ${padNumber}`,
                                  color: isDeckA ? '#22D3EE' : '#F59E0B',
                                });
                              }
                            }}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              if (isSet) updateTrackHotCue(idx, null);
                            }}
                            className={`w-full h-full min-h-[22px] rounded px-1 xl:px-1.5 py-0.5 border flex flex-col items-start justify-center xl:flex-row xl:items-center xl:justify-between gap-0.5 xl:gap-1 transition-all cursor-pointer select-none overflow-hidden ${
                              isDeckA
                                ? isSet
                                  ? 'bg-[#125568] hover:bg-[#166A82] border-[#22D3EE] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.22),0_0_8px_rgba(34,211,238,0.28)]'
                                  : 'bg-[#0E313D]/80 hover:bg-[#134252] border-[#22D3EE]/45 text-[#A5F3FC]/85'
                                : isSet
                                ? 'bg-[#1B1F2A] hover:bg-[#242938] border-[#F59E0B] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.12),0_0_8px_rgba(245,158,11,0.22)]'
                                : 'bg-[#13161E] hover:bg-[#1A1E29] border-white/15 text-slate-400'
                            }`}
                            title={
                              isSet
                                ? `${cue.label} (${formatTime(cue.timeSec)}) — Clic para saltar · Clic derecho para borrar`
                                : `Pad ${padNumber} vacío — Clic para guardar posición actual (${formatTime(deck.currentTime)})`
                            }
                          >
                            <span className="inline-flex items-center gap-1 min-w-0 max-w-full">
                              <span
                                className="hidden xl:inline-block w-1.5 h-1.5 rounded-full shrink-0"
                                style={{
                                  backgroundColor: isSet
                                    ? cue.color
                                    : isDeckA
                                    ? 'rgba(34,211,238,0.35)'
                                    : 'rgba(148,163,184,0.3)',
                                }}
                              />
                              <span className="text-[8.5px] xl:text-[9.5px] font-bold truncate leading-tight">
                                {isSet ? cue.label : `Cue ${padNumber}`}
                              </span>
                            </span>
                            {isSet && (
                              <span className="text-[7.5px] xl:text-[8.5px] font-mono-tabular opacity-85 shrink-0 leading-none">
                                {formatTime(cue.timeSec)}
                              </span>
                            )}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>

              {/* Mobile View Spectrum Fallback (< md) */}
              <div className="flex md:hidden relative w-full h-full flex-col justify-between">
                <canvas
                  ref={canvasRef}
                  width={560}
                  height={220}
                  className="absolute inset-0 w-full h-full opacity-90 pointer-events-none"
                />
              </div>
            </>
          )}
        </div>
      </div>

      {/* Mobile Progress Scrub Bar & Timestamps (< md only; Desktop/Tablet uses Top Overview Waveform) */}
      <div className="mt-1.5 flex md:hidden flex-col gap-1 px-1">
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-mono-tabular text-slate-300 shrink-0">
            {formatTime(deck.currentTime)}
          </span>
          <span className="text-[11px] font-mono-tabular text-slate-300 shrink-0">
            {formatTime(deck.duration)}
          </span>
        </div>

        <div
          className="relative flex-1 h-3 bg-[#101218] border border-white/10 rounded-full cursor-pointer group overflow-hidden"
          onClick={(e) => {
            if (deck.source !== 'local' || !deck.duration) return;
            const rect = e.currentTarget.getBoundingClientRect();
            const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            stopIntroLoopAndSeek(ratio * deck.duration);
          }}
        >
          <div
            className={`h-full rounded-full transition-all duration-75 ${
              isEndingSoon
                ? 'bg-gradient-to-r from-[#EC287B] to-[#FACC15]'
                : isDeckA
                ? 'bg-gradient-to-r from-[#22D3EE] to-[#FACC15]'
                : 'bg-gradient-to-r from-[#F59E0B] to-[#FACC15]'
            }`}
            style={{ width: `${progressPct}%` }}
          />
        </div>
      </div>
    </div>
  );

  return (
    <div
      className={`relative flex-1 min-w-0 flex flex-col gap-2 md:gap-0 md:flex-row md:items-stretch md:gap-1.5 xl:gap-2 p-2.5 md:p-0 rounded-xl md:rounded-none border md:border-0 ${
        isEndingSoon
          ? 'border-red-500/80 bg-red-950/15 md:bg-transparent'
          : 'border-white/15 bg-[#101218] md:bg-transparent'
      }`}
    >
      {KeyPickerPopover}

      {/* Mobile-only Spacious Live Singer Header (< md) */}
      <div className="flex md:hidden flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <span
              className={`px-2 py-1 rounded border text-[11px] font-extrabold tracking-wide whitespace-nowrap shrink-0 ${
                isDeckA
                  ? 'bg-[#22D3EE] border-[#22D3EE] text-[#090A0E]'
                  : 'bg-[#F59E0B] border-[#F59E0B] text-[#090A0E]'
              }`}
            >
              DECK {deck.id}
            </span>
            <span className="text-xs sm:text-sm font-bold text-slate-100 truncate">
              {deck.source === 'youtube'
                ? deck.youtubeTitle || 'YouTube Karaoke'
                : deck.track?.name || 'Sin canción cargada'}
            </span>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() =>
                onChangeSource(deck.source === 'local' ? 'youtube' : 'local')
              }
              className={`h-9 px-2.5 rounded-lg text-xs font-bold border cursor-pointer ${
                deck.source === 'local'
                  ? 'bg-[#0A0B0F] text-[#22D3EE] border-[#22D3EE]/60'
                  : 'bg-[#EC287B] text-white border-[#EC287B]'
              }`}
            >
              {deck.source === 'local' ? 'Local' : 'YT'}
            </button>
            <button
              type="button"
              onClick={() => onUnloadTrack?.()}
              className="w-9 h-9 rounded-lg bg-[#141824] border border-white/15 text-slate-400 hover:text-red-400 flex items-center justify-center cursor-pointer"
              title={`Limpiar Deck ${deck.id}`}
            >
              <Trash2 className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={onToggleExpand}
              className="w-9 h-9 rounded-lg bg-[#141824] border border-white/15 text-[#FACC15] flex items-center justify-center cursor-pointer"
              title="Expandir pantalla"
            >
              {deck.isExpanded ? (
                <Minimize2 className="w-4 h-4" />
              ) : (
                <Maximize2 className="w-4 h-4" />
              )}
            </button>
          </div>
        </div>

        {/* Mobile Live Singer Quick Action Strip (>= 40px touch buttons) */}
        <div className="grid grid-cols-4 gap-1.5">
          <button
            type="button"
            onClick={handleToggleVocalRemoval}
            className={`min-h-[40px] px-1.5 rounded-lg border text-[10.5px] font-extrabold flex items-center justify-center gap-1 cursor-pointer transition-all ${
              isVocalRemoved
                ? 'bg-[#FACC15] border-[#FACC15] text-[#090A0E] shadow-[0_0_12px_rgba(250,204,21,0.5)]'
                : 'bg-[#0A0B0F] border-[#FACC15]/55 text-[#FACC15]'
            }`}
            title="Quitar voz en tiempo real para dejar solo la pista"
          >
            <MicOff className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{isVocalRemoved ? 'PISTA ON' : 'Sin Voz'}</span>
          </button>

          <button
            type="button"
            onClick={() => handleToggleIntroLoop()}
            onContextMenu={(e) => {
              e.preventDefault();
              if (onCaptureIntroToPad && deck.source === 'local' && deck.track) {
                onCaptureIntroToPad(deck.id);
              }
            }}
            disabled={deck.source !== 'local' || !deck.track}
            className={`min-h-[40px] px-1.5 rounded-lg border text-[10.5px] font-extrabold flex items-center justify-center gap-1 cursor-pointer disabled:opacity-40 ${
              introLoopActive
                ? 'bg-[#22D3EE] border-[#22D3EE] text-[#090A0E]'
                : 'bg-[#0A0B0F] border-[#22D3EE]/50 text-[#22D3EE]'
            }`}
            title="Loop automático de la primera cola de inicio en tiempo"
          >
            <Repeat className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{introLoopActive ? 'Loop ON' : 'Auto Loop'}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              if (deck.track) {
                if (deck.track.hasAiLyrics) onToggleLyricsOverlay();
                else onRequestAiLyrics();
              } else {
                onSelectYoutubeTab();
              }
            }}
            className={`min-h-[40px] px-1.5 rounded-lg border text-[10.5px] font-bold flex items-center justify-center gap-1 cursor-pointer ${
              deck.showLyricsOverlay && deck.track?.hasAiLyrics
                ? 'bg-[#EC287B]/25 border-[#EC287B] text-white'
                : 'bg-[#0A0B0F] border-white/20 text-slate-200'
            }`}
          >
            <Mic className="w-3.5 h-3.5 shrink-0 text-[#EC287B]" />
            <span className="truncate">
              {deck.track?.hasAiLyrics
                ? deck.showLyricsOverlay
                  ? 'Letra'
                  : 'Letra OFF'
                : 'Karaoke'}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setShowKeyPicker((v) => !v)}
            className={`min-h-[40px] px-1.5 rounded-lg border text-[10.5px] font-bold flex items-center justify-center gap-1 cursor-pointer ${
              deck.pitchSemitones !== 0
                ? 'bg-[#22D3EE]/15 border-[#22D3EE] text-[#22D3EE]'
                : 'bg-[#0A0B0F] border-[#22D3EE]/45 text-slate-200'
            }`}
          >
            <span className="truncate">
              {deck.pitchSemitones === 0 && !deck.track?.musicalKey ? 'Tono' : transposed.latin}
            </span>
          </button>
        </div>
      </div>

      {/* Monitor + Desktop/Tablet Pitch/Transport Strip */}
      <div className="flex-1 min-w-0 flex items-stretch gap-1 md:gap-1.5 xl:gap-2">
        {isReverse ? (
          <>
            {PitchAndTransportStrip}
            {DeckMonitorSection}
          </>
        ) : (
          <>
            {DeckMonitorSection}
            {PitchAndTransportStrip}
          </>
        )}
      </div>

      {/* Mobile Bottom Ergonomic Transport & Pitch Dock (< md, >= 44px touch targets) */}
      <div className="flex md:hidden items-center justify-between gap-1.5 pt-1 border-t border-white/10">
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={onCue}
            className="w-11 h-11 rounded-xl border-2 border-[#FACC15] bg-[#0A0B0F] active:bg-[#FACC15]/25 text-[#FACC15] text-[11px] font-extrabold tracking-wide flex items-center justify-center cursor-pointer"
          >
            CUE
          </button>

          <button
            type="button"
            onClick={onTogglePlay}
            className={`w-13 h-11 rounded-xl border-2 flex items-center justify-center cursor-pointer active:scale-95 transition-all ${
              deck.isPlaying
                ? isDeckA
                  ? 'border-[#22D3EE] bg-[#22D3EE] text-[#090A0E] shadow-[0_0_16px_rgba(34,211,238,0.55)]'
                  : 'border-[#F59E0B] bg-[#F59E0B] text-[#090A0E] shadow-[0_0_16px_rgba(245,158,11,0.55)]'
                : isDeckA
                ? 'border-[#22D3EE] bg-[#0A0B0F] text-[#22D3EE]'
                : 'border-[#F59E0B] bg-[#0A0B0F] text-[#F59E0B]'
            }`}
            title={deck.isPlaying ? 'Pausar' : 'Reproducir'}
          >
            {deck.isPlaying ? (
              <Pause className="w-5 h-5 fill-current" />
            ) : (
              <Play className="w-5 h-5 fill-current ml-0.5" />
            )}
          </button>

          {deck.track?.bpm && onSyncBpm && (
            <button
              type="button"
              onClick={onSyncBpm}
              className={`h-11 px-2.5 rounded-xl border text-[10.5px] font-extrabold flex flex-col items-center justify-center cursor-pointer ${
                isTempoSynced
                  ? 'bg-[#34D399] border-[#34D399] text-[#090A0E]'
                  : 'bg-[#0A0B0F] border-[#34D399]/55 text-[#34D399]'
              }`}
              title="SYNC: Igualar BPM o regresar suave al BPM original"
            >
              <span className="leading-none">SYNC</span>
              <span className="text-[9px] font-mono-tabular leading-none mt-0.5 opacity-85">
                {Math.round(deck.track.bpm * playbackRate)}
              </span>
            </button>
          )}
        </div>

        {/* Mobile Pitch Control (- / Readout / +) with TONO <-> PITCH toggle */}
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() =>
              stripMode === 'tono'
                ? onChangePitch(Math.max(-12, deck.pitchSemitones - 1))
                : onChangePlaybackRate?.(
                    Math.max(0.78, Number((playbackRate - 0.005).toFixed(4)))
                  )
            }
            className="w-10 h-11 rounded-xl bg-[#0A0B0F] active:bg-[#1C202C] border border-white/20 text-white text-base font-extrabold flex items-center justify-center cursor-pointer"
            title={stripMode === 'tono' ? 'Bajar 1 semitono' : 'Bajar Pitch -0.5%'}
          >
            -
          </button>
          <button
            type="button"
            onClick={() => setStripMode((m) => (m === 'tono' ? 'pitch' : 'tono'))}
            onDoubleClick={() =>
              stripMode === 'tono' ? onChangePitch(0) : onChangePlaybackRate?.(1)
            }
            className={`min-w-[60px] h-11 px-1.5 rounded-xl bg-[#0A0B0F] border flex flex-col items-center justify-center cursor-pointer ${
              stripMode === 'tono' ? 'border-[#FACC15]/50' : 'border-[#34D399]/60'
            }`}
            title="Tocar para alternar TONO/PITCH · Doble toque = 0"
          >
            <span
              className={`text-[9px] font-extrabold uppercase leading-none ${
                stripMode === 'tono' ? 'text-[#FACC15]' : 'text-[#34D399]'
              }`}
            >
              {stripMode === 'tono' ? 'TONO' : 'PITCH'}
            </span>
            <span className="text-[11px] font-mono-tabular font-bold text-white leading-tight mt-0.5">
              {stripMode === 'tono'
                ? deck.pitchSemitones > 0
                  ? `+${deck.pitchSemitones}`
                  : deck.pitchSemitones === 0
                  ? '0 st'
                  : `${deck.pitchSemitones}`
                : pitchPctText}
            </span>
          </button>
          <button
            type="button"
            onClick={() =>
              stripMode === 'tono'
                ? onChangePitch(Math.min(12, deck.pitchSemitones + 1))
                : onChangePlaybackRate?.(
                    Math.min(1.25, Number((playbackRate + 0.005).toFixed(4)))
                  )
            }
            className="w-10 h-11 rounded-xl bg-[#0A0B0F] active:bg-[#1C202C] border border-white/20 text-white text-base font-extrabold flex items-center justify-center cursor-pointer"
            title={stripMode === 'tono' ? 'Subir 1 semitono' : 'Subir Pitch +0.5%'}
          >
            +
          </button>
        </div>
      </div>
    </div>
  );
};
