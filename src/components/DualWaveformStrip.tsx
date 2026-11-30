import React, { useEffect, useRef, useState } from 'react';
import { audioEngine, DeckWaveformData } from '../audio/audioEngine';
import { getOrCreateDemoTrackUrl } from '../audio/demoTracks';
import { DeckId, DeckState } from '../types/showlive';

interface DualWaveformStripProps {
  deckA: DeckState;
  deckB: DeckState;
  onSeek: (deckId: DeckId, timeSec: number) => void;
}

function getTrackMediaUrl(deck: DeckState): string | null {
  if (deck.source !== 'local' || !deck.track) return null;
  if (deck.track.sourceType === 'demo') return getOrCreateDemoTrackUrl(deck.track);
  return deck.track.videoUrl || deck.track.audioUrl || null;
}

export const DualWaveformStrip: React.FC<DualWaveformStripProps> = ({
  deckA,
  deckB,
  onSeek,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [wfTick, setWfTick] = useState(0);

  const deckARef = useRef(deckA);
  const deckBRef = useRef(deckB);
  deckARef.current = deckA;
  deckBRef.current = deckB;

  const urlA = getTrackMediaUrl(deckA);
  const urlB = getTrackMediaUrl(deckB);

  useEffect(() => {
    const unsub = audioEngine.subscribeWaveforms(() => {
      setWfTick((t) => t + 1);
    });
    return unsub;
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx2d = canvas.getContext('2d');
    if (!ctx2d) return;

    const resizeCanvas = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const targetW = Math.max(300, Math.round(rect.width * dpr));
      const targetH = Math.max(40, Math.round(rect.height * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
    };

    const drawLane = (
      deck: DeckState,
      mediaUrl: string | null,
      wf: DeckWaveformData | null,
      laneTop: number,
      laneH: number,
      w: number,
      accentHex: string
    ) => {
      const el = audioEngine.getDeckMediaElement(deck.id);
      const liveTime =
        el && deck.source === 'local' && !audioEngine.isDeckIntroLoopActive(deck.id)
          ? el.currentTime
          : deck.currentTime;
      const effRate = Math.max(0.5, deck.playbackRate ?? 1);
      const halfWindowWallSec = 3.8; // +/- 3.8s visible around center cursor
      const midX = w * 0.5;
      const laneMidY = laneTop + laneH * 0.5;
      const maxAmpH = laneH * 0.44;

      // Subtle dark lane backdrop
      ctx2d.fillStyle = deck.id === 'A' ? 'rgba(10, 15, 24, 0.95)' : 'rgba(13, 14, 20, 0.95)';
      ctx2d.fillRect(0, laneTop, w, laneH);

      // Center zero horizontal baseline
      ctx2d.strokeStyle = 'rgba(255, 255, 255, 0.08)';
      ctx2d.lineWidth = 1;
      ctx2d.beginPath();
      ctx2d.moveTo(0, laneMidY);
      ctx2d.lineTo(w, laneMidY);
      ctx2d.stroke();

      if (deck.source !== 'local' || !deck.track) {
        ctx2d.fillStyle = 'rgba(148, 163, 184, 0.25)';
        ctx2d.font = '600 10px sans-serif';
        ctx2d.fillText(
          deck.source === 'youtube' ? `DECK ${deck.id} · YOUTUBE` : `DECK ${deck.id} · SIN PISTA`,
          10,
          laneMidY + 3
        );
        return;
      }

      // Draw scrolling colorful RGB waveform (Orange bass / Cyan highs like Pro DJ view)
      const colStep = 2; // 2 device pixels per bar for crisp high-contrast transients
      if (wf && wf.scrollAmps.length > 0) {
        for (let x = 0; x < w; x += colStep) {
          const wallOffsetSec = ((x - midX) / midX) * halfWindowWallSec;
          const srcTime = liveTime + wallOffsetSec * effRate;
          if (srcTime < 0 || srcTime > wf.durationSec) continue;

          const frameIdx = Math.min(
            wf.scrollAmps.length - 1,
            Math.max(0, Math.round(srcTime * wf.scrollFps))
          );
          const amp = wf.scrollAmps[frameIdx] / 255;
          const bass = wf.scrollBass[frameIdx] / 255;
          if (amp < 0.02) continue;

          const barH = Math.max(1.5, amp * maxAmpH);
          const isPast = x < midX;
          const alpha = isPast ? 0.58 : 0.96;

          if (deck.id === 'A') {
            // Deck 1 (Cyan-dominant with subtle warm bass core on heavy kicks)
            if (bass >= 0.72 && amp > 0.65) {
              ctx2d.fillStyle = `rgba(251, 146, 60, ${alpha})`;
            } else if (bass >= 0.45) {
              ctx2d.fillStyle = `rgba(34, 211, 238, ${alpha})`;
            } else {
              ctx2d.fillStyle = `rgba(103, 232, 249, ${alpha})`;
            }
          } else {
            // Deck 2 (Amber-Orange-dominant with cyan high-hat sparkles)
            if (bass >= 0.42) {
              ctx2d.fillStyle = `rgba(245, 158, 11, ${alpha})`;
            } else {
              ctx2d.fillStyle = `rgba(56, 189, 248, ${alpha})`;
            }
          }

          ctx2d.fillRect(x, laneMidY - barH, colStep, barH * 2);

          // Inner bright transient core
          if (amp > 0.52) {
            ctx2d.fillStyle =
              deck.id === 'A'
                ? `rgba(207, 250, 254, ${alpha * 0.88})`
                : `rgba(254, 215, 170, ${alpha * 0.9})`;
            const innerH = barH * 0.42;
            ctx2d.fillRect(x, laneMidY - innerH, colStep, innerH * 2);
          }
        }
      }

      // Draw scrolling 4-beat compás Beatgrid ticks
      const bpm = deck.track.bpm;
      if (bpm && bpm > 40) {
        const beatSec = 60 / bpm;
        const barOff =
          deck.track.barOffsetSec ??
          deck.track.beatOffsetSec ??
          deck.track.introStartSec ??
          0;
        const minSrc = liveTime - halfWindowWallSec * effRate;
        const maxSrc = liveTime + halfWindowWallSec * effRate;
        const kStart = Math.floor((minSrc - barOff) / beatSec);
        const kEnd = Math.ceil((maxSrc - barOff) / beatSec);

        for (let k = kStart; k <= kEnd; k++) {
          const tBeat = barOff + k * beatSec;
          const wallOff = (tBeat - liveTime) / effRate;
          const x = midX + (wallOff / halfWindowWallSec) * midX;
          if (x < 0 || x > w) continue;

          const isDownbeat = ((k % 4) + 4) % 4 === 0;
          if (isDownbeat) {
            ctx2d.strokeStyle = 'rgba(250, 204, 21, 0.88)';
            ctx2d.lineWidth = 1.6;
            ctx2d.beginPath();
            ctx2d.moveTo(x, laneTop);
            ctx2d.lineTo(x, laneTop + laneH);
            ctx2d.stroke();

            // Red/amber downbeat square tick like VirtualDJ beatgrid
            ctx2d.fillStyle = '#EF4444';
            ctx2d.fillRect(x - 2, laneTop + 1, 4, 4);
          } else {
            ctx2d.strokeStyle = 'rgba(255, 255, 255, 0.28)';
            ctx2d.lineWidth = 1;
            ctx2d.beginPath();
            ctx2d.moveTo(x, laneTop + 2);
            ctx2d.lineTo(x, laneTop + laneH - 2);
            ctx2d.stroke();
          }
        }
      }

      // Subtle deck label badge on left corner
      ctx2d.fillStyle = accentHex;
      ctx2d.fillRect(0, laneTop, 3, laneH);
    };

    const drawAll = () => {
      resizeCanvas();
      const w = canvas.width;
      const h = canvas.height;
      ctx2d.clearRect(0, 0, w, h);

      const dA = deckARef.current;
      const dB = deckBRef.current;
      const uA = getTrackMediaUrl(dA);
      const uB = getTrackMediaUrl(dB);
      const wfA = audioEngine.getWaveformData(uA);
      const wfB = audioEngine.getWaveformData(uB);

      const laneH = Math.floor((h - 1) / 2);
      drawLane(dA, uA, wfA, 0, laneH, w, '#22D3EE');

      // Lane divider
      ctx2d.fillStyle = 'rgba(255, 255, 255, 0.14)';
      ctx2d.fillRect(0, laneH, w, 1);

      drawLane(dB, uB, wfB, laneH + 1, h - laneH - 1, w, '#F59E0B');

      // Shared center vertical playhead needle (beat alignment reference)
      const midX = Math.round(w * 0.5);
      ctx2d.fillStyle = 'rgba(255, 255, 255, 0.92)';
      ctx2d.fillRect(midX - 1, 0, 2, h);

      // Center playhead diamond cap
      ctx2d.fillStyle = '#FFFFFF';
      ctx2d.beginPath();
      ctx2d.moveTo(midX - 5, 0);
      ctx2d.lineTo(midX + 5, 0);
      ctx2d.lineTo(midX, 5);
      ctx2d.closePath();
      ctx2d.fill();
    };

    drawAll();

    if (!deckA.isPlaying && !deckB.isPlaying) {
      return;
    }

    let rafId = 0;
    const loop = () => {
      drawAll();
      rafId = window.requestAnimationFrame(loop);
    };
    rafId = window.requestAnimationFrame(loop);
    return () => window.cancelAnimationFrame(rafId);
  }, [
    deckA.isPlaying,
    deckA.currentTime,
    deckA.playbackRate,
    deckA.track?.id,
    deckA.track?.bpm,
    deckA.source,
    deckB.isPlaying,
    deckB.currentTime,
    deckB.playbackRate,
    deckB.track?.id,
    deckB.track?.bpm,
    deckB.source,
    urlA,
    urlB,
    wfTick,
  ]);

  const handleCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const clickY = e.clientY - rect.top;
    const isTopLane = clickY < rect.height * 0.5;
    const targetDeckId: DeckId = isTopLane ? 'A' : 'B';
    const deck = isTopLane ? deckA : deckB;
    if (deck.source !== 'local' || !deck.track || !deck.duration) return;

    const relX = (e.clientX - rect.left) / Math.max(1, rect.width) - 0.5; // -0.5..+0.5
    const halfWindowWallSec = 3.8;
    const effRate = Math.max(0.5, deck.playbackRate ?? 1);
    const deltaSec = relX * 2 * halfWindowWallSec * effRate;
    const targetSec = Math.max(0, Math.min(deck.duration - 0.1, deck.currentTime + deltaSec));
    onSeek(targetDeckId, targetSec);
  };

  const renderDeckSummaryLine = (deck: DeckState, num: '1' | '2') => {
    const bpm = deck.track?.bpm
      ? (deck.track.bpm * (deck.playbackRate ?? 1)).toFixed(1)
      : '--';
    const title =
      deck.source === 'youtube'
        ? deck.youtubeTitle || 'YouTube Karaoke'
        : deck.track?.name || `Deck ${deck.id} vacío`;
    return (
      <div className="flex items-center justify-between gap-1.5 min-w-0 leading-none">
        <div className="flex items-center gap-1.5 min-w-0 flex-1">
          <span
            className={`w-3.5 h-3.5 rounded-[3px] text-[9px] font-extrabold flex items-center justify-center shrink-0 ${
              num === '1'
                ? 'bg-[#22D3EE] text-[#080A0F]'
                : 'bg-[#F59E0B] text-[#080A0F]'
            }`}
          >
            {num}
          </span>
          <span
            className={`text-[10px] font-semibold truncate ${
              deck.track || deck.youtubeTitle ? 'text-slate-200' : 'text-slate-500'
            }`}
          >
            {title}
          </span>
        </div>
        <span
          className={`text-[10px] font-mono-tabular font-bold shrink-0 ${
            num === '1' ? 'text-[#22D3EE]' : 'text-[#F59E0B]'
          }`}
        >
          {bpm}
        </span>
      </div>
    );
  };

  return (
    <div className="hidden md:flex items-stretch h-10 lg:h-11 xl:h-14 w-full bg-[#080A0F] border-b border-white/15 shrink-0 select-none overflow-hidden">
      {/* Left Dual-Deck Summary Column (matches reference top-left track titles) */}
      <div className="hidden lg:flex flex-col justify-center gap-1 w-[235px] xl:w-[285px] shrink-0 px-2.5 bg-[#11141C] border-r border-white/15">
        {renderDeckSummaryLine(deckA, '1')}
        {renderDeckSummaryLine(deckB, '2')}
      </div>

      {/* Main Dual Scrolling Beatgrid Waveforms */}
      <div className="relative flex-1 min-w-0">
        <canvas
          ref={canvasRef}
          onClick={handleCanvasClick}
          className="w-full h-full block cursor-pointer"
          title="Ondas de Beatgrid en vivo (Deck 1 arriba / Deck 2 abajo) — Clic para adelantar o retroceder"
        />
      </div>
    </div>
  );
};
