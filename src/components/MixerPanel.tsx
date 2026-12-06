import React, { useEffect } from 'react';
import { ArrowLeftRight, Disc3, FolderOpen, Headphones } from 'lucide-react';
import { audioEngine } from '../audio/audioEngine';
import {
  AutoDjMixStyle,
  AutoDjStatus,
  ChannelEqState,
  DeckId,
  MixerState,
} from '../types/showlive';
import { MixerSpectrogram } from './MixerSpectrogram';

interface MixerPanelProps {
  mixer: MixerState;
  cuePfl?: Record<DeckId, boolean>;
  autoDjStatus?: AutoDjStatus;
  onChangeChannel: (deck: DeckId, patch: Partial<ChannelEqState>) => void;
  onToggleCuePfl?: (deck: DeckId) => void;
  onChangeCrossfader: (value: number) => void;
  onToggleAutoMix: () => void;
  onManualCrossfadeNow: () => void;
  onChangeAutoDjMixStyle?: (style: AutoDjMixStyle) => void;
  onFocusFiles: () => void;
  deckAPlaying?: boolean;
  deckBPlaying?: boolean;
  deckAEnding?: boolean;
  deckBEnding?: boolean;
}

interface HardwareKnobProps {
  label: string;
  value: number;
  min: number;
  max: number;
  defaultValue: number;
  unit?: string;
  ringColor?: 'cyan' | 'yellow' | 'pink';
  onChange: (val: number) => void;
}

const HardwareKnob: React.FC<HardwareKnobProps> = ({
  label,
  value,
  min,
  max,
  defaultValue,
  unit = '',
  ringColor = 'cyan',
  onChange,
}) => {
  let angleDeg = 0;
  if (value < defaultValue && defaultValue > min) {
    angleDeg = -135 * ((defaultValue - value) / (defaultValue - min));
  } else if (value > defaultValue && max > defaultValue) {
    angleDeg = 135 * ((value - defaultValue) / (max - defaultValue));
  }

  const ringStyles =
    ringColor === 'yellow'
      ? 'border-2 border-[#FACC15] shadow-[0_0_10px_rgba(250,204,21,0.35)]'
      : ringColor === 'pink'
      ? 'border-2 border-[#EC287B] shadow-[0_0_10px_rgba(236,40,123,0.4)]'
      : 'border-2 border-[#22D3EE] shadow-[0_0_10px_rgba(34,211,238,0.35)]';

  const pointerBg =
    ringColor === 'yellow'
      ? 'bg-[#FACC15]'
      : ringColor === 'pink'
      ? 'bg-[#EC287B]'
      : 'bg-white';

  return (
    <div className="flex flex-col items-center gap-[2px] 2xl:gap-1 select-none shrink-0">
      <div
        role="slider"
        aria-label={label}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={value}
        tabIndex={0}
        onDoubleClick={() => onChange(defaultValue)}
        onWheel={(e) => {
          e.preventDefault();
          const step = (max - min) / 24;
          const delta = e.deltaY < 0 ? step : -step;
          const next = Math.max(min, Math.min(max, value + delta));
          onChange(Number(next.toFixed(2)));
        }}
        onPointerDown={(e) => {
          e.preventDefault();
          const el = e.currentTarget;
          const pointerId = e.pointerId;
          try {
            el.setPointerCapture?.(pointerId);
          } catch {
            // Ignore synthetic events
          }
          const startY = e.clientY;
          const startVal = value;
          const range = max - min;
          const onMove = (ev: PointerEvent) => {
            const dy = startY - ev.clientY;
            const next = Math.max(min, Math.min(max, startVal + (dy / 100) * range));
            onChange(Number(next.toFixed(2)));
          };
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
        title={`${label}: ${value > 0 ? '+' : ''}${value}${unit} (Arrastra arriba/abajo, doble clic = centro)`}
        className={`relative w-8 h-8 md:w-[22px] md:h-[22px] lg:w-[24px] lg:h-[24px] xl:w-[26px] xl:h-[26px] 2xl:w-8 2xl:h-8 rounded-full bg-[#090A0E] p-[2px] flex items-center justify-center cursor-ns-resize group touch-none ${ringStyles}`}
      >
        <div className="w-full h-full rounded-full bg-gradient-to-b from-[#2A2E39] via-[#1B1E26] to-[#12141A] border border-white/10 group-hover:border-white/30 transition-colors flex items-center justify-center">
          <div
            className="w-full h-full flex items-start justify-center pt-[2px] 2xl:pt-[3px] pointer-events-none"
            style={{ transform: `rotate(${angleDeg}deg)` }}
          >
            <span className={`w-[2px] 2xl:w-[2.5px] h-1.5 xl:h-2 2xl:h-3 rounded-full ${pointerBg} shadow-[0_0_4px_rgba(255,255,255,0.7)]`} />
          </div>
        </div>
      </div>
      <span className="text-[7px] lg:text-[7.5px] xl:text-[8.5px] 2xl:text-[10px] font-bold text-slate-300 uppercase leading-none tracking-wider">
        {label}
      </span>
    </div>
  );
};

const TwinRailFader: React.FC<TwinRailFaderProps> = ({
  label,
  volume,
  railFillRefs,
  tipColor,
  onChange,
  compactMobile = false,
}) => {
  const pct = Math.max(0, Math.min(100, (volume / 1.2) * 100));

  return (
    <div
      role="slider"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={1.2}
      aria-valuenow={volume}
      className={`relative flex items-center justify-center cursor-ns-resize select-none touch-none ${
        compactMobile
          ? 'w-12 flex-1 min-h-[84px] py-2'
          : 'w-9 lg:w-10 xl:w-11 2xl:w-12 h-full min-h-[54px] lg:min-h-[60px] xl:min-h-[78px] 2xl:min-h-[104px] max-h-[136px] 2xl:max-h-[144px] py-0.5 xl:py-1 2xl:py-2'
      }`}
      onDoubleClick={() => onChange(1.0)}
      title={`${label}: ${Math.round((volume / 1.2) * 100)}% (Doble clic = 100%)`}
      onPointerDown={(e) => {
        e.preventDefault();
        const el = e.currentTarget;
        const pointerId = e.pointerId;
        try {
          el.setPointerCapture?.(pointerId);
        } catch {
          // Ignore synthetic events
        }
        const rect = el.getBoundingClientRect();
        const pad = 8;
        const update = (clientY: number) => {
          const usable = Math.max(1, rect.height - pad * 2);
          const rel = 1 - Math.max(0, Math.min(1, (clientY - (rect.top + pad)) / usable));
          onChange(Number((rel * 1.2).toFixed(2)));
        };
        update(e.clientY);
        const onMove = (ev: PointerEvent) => update(ev.clientY);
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
      {/* Twin black vertical rails with colored bottom tips */}
      <div className="h-full flex items-stretch gap-2 xl:gap-2.5 relative">
        {[0, 1].map((rail) => (
          <div
            key={rail}
            className="w-[4.5px] h-full rounded-full bg-[#050508] relative overflow-hidden border border-white/[0.04]"
          >
            {/* Live VU level inside rails (updated via DOM ref without React re-renders) */}
            <div
              ref={(el) => {
                railFillRefs.current[rail] = el;
              }}
              className="absolute bottom-0 inset-x-0 opacity-45"
              style={{
                height: '0%',
                backgroundColor: tipColor,
              }}
            />
            {/* Colored tip at the very bottom */}
            <div
              className="absolute bottom-0 inset-x-0 h-[3px]"
              style={{ backgroundColor: tipColor }}
            />
          </div>
        ))}

        {/* Wide metallic matte hardware fader cap */}
        <div
          className="absolute left-1/2 w-8 lg:w-10 xl:w-11 h-[17px] xl:h-[19px] rounded-[4px] bg-gradient-to-b from-[#2E3340] via-[#1C2029] to-[#11131A] border border-white/25 shadow-[0_3px_8px_rgba(0,0,0,0.9)] pointer-events-none flex items-center justify-center"
          style={{
            bottom: `calc(${pct}% - ${pct * 0.19}px)`,
            transform: 'translateX(-50%)',
          }}
        >
          <div className="w-6 lg:w-7 xl:w-8 h-[2px] bg-[#FACC15] rounded-full shadow-[0_0_6px_rgba(250,204,21,0.7)]" />
        </div>
      </div>
    </div>
  );
};

interface TwinRailFaderProps {
  label: string;
  volume: number; // 0 to 1.2
  railFillRefs: React.MutableRefObject<Array<HTMLDivElement | null>>;
  tipColor: string;
  onChange: (vol: number) => void;
  compactMobile?: boolean;
}

export const MixerPanel: React.FC<MixerPanelProps> = ({
  mixer,
  cuePfl = { A: false, B: false },
  autoDjStatus,
  onChangeChannel,
  onToggleCuePfl,
  onChangeCrossfader,
  onToggleAutoMix,
  onManualCrossfadeNow,
  onChangeAutoDjMixStyle,
  onFocusFiles,
  deckAPlaying = false,
  deckBPlaying = false,
  deckAEnding = false,
  deckBEnding = false,
}) => {
  const desktopVuARefs = React.useRef<Array<HTMLDivElement | null>>([]);
  const desktopVuBRefs = React.useRef<Array<HTMLDivElement | null>>([]);
  const mobileVuARefs = React.useRef<Array<HTMLDivElement | null>>([]);
  const mobileVuBRefs = React.useRef<Array<HTMLDivElement | null>>([]);

  useEffect(() => {
    let rafId = 0;
    let lastA = -1;
    let lastB = -1;
    const updateVu = () => {
      const a = Math.min(100, Math.round(audioEngine.getDeckFrequencyData('A').level * 100));
      const b = Math.min(100, Math.round(audioEngine.getDeckFrequencyData('B').level * 100));
      if (a !== lastA) {
        lastA = a;
        const h = `${a}%`;
        desktopVuARefs.current.forEach((el) => {
          if (el) el.style.height = h;
        });
        mobileVuARefs.current.forEach((el) => {
          if (el) el.style.height = h;
        });
      }
      if (b !== lastB) {
        lastB = b;
        const h = `${b}%`;
        desktopVuBRefs.current.forEach((el) => {
          if (el) el.style.height = h;
        });
        mobileVuBRefs.current.forEach((el) => {
          if (el) el.style.height = h;
        });
      }
      rafId = requestAnimationFrame(updateVu);
    };
    rafId = requestAnimationFrame(updateVu);
    return () => cancelAnimationFrame(rafId);
  }, []);

  const xfPct = ((mixer.crossfader + 1) / 2) * 100; // 0..100

  const CrossfaderTrack = (
    <div className="pt-0.5 xl:pt-1 flex items-center gap-2 px-1 shrink-0">
      <span
        className="text-[10px] text-slate-500 cursor-pointer hover:text-white"
        onClick={() => onChangeCrossfader(-1)}
        title="Ir a Deck A"
      >
        ◀
      </span>

      <div
        role="slider"
        aria-label="Crossfader"
        aria-valuemin={-1}
        aria-valuemax={1}
        aria-valuenow={mixer.crossfader}
        className="relative flex-1 h-8 md:h-6 lg:h-6 xl:h-7 2xl:h-9 flex items-center cursor-ew-resize touch-none"
        onDoubleClick={() => onChangeCrossfader(0)}
        title="Crossfader (Doble clic para centrar)"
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
          const pad = 10;
          const update = (clientX: number) => {
            const usable = Math.max(1, rect.width - pad * 2);
            const rel = Math.max(0, Math.min(1, (clientX - (rect.left + pad)) / usable));
            onChangeCrossfader(Number((rel * 2 - 1).toFixed(2)));
          };
          update(e.clientX);
          const onMove = (ev: PointerEvent) => update(ev.clientX);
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
        {/* Twin horizontal black rails */}
        <div className="w-full flex flex-col gap-1.5">
          <div className="w-full h-[4px] rounded-full bg-[#050508] border border-white/[0.04]" />
          <div className="w-full h-[4px] rounded-full bg-[#050508] border border-white/[0.04]" />
        </div>

        {/* Vertical metallic matte crossfader cap */}
        <div
          className="absolute top-1/2 -translate-y-1/2 w-5 h-7 lg:h-7 xl:h-7 2xl:h-9 rounded-[4px] bg-gradient-to-r from-[#2E3340] via-[#1C2029] to-[#11131A] border border-white/25 shadow-[0_3px_8px_rgba(0,0,0,0.9)] pointer-events-none flex items-center justify-center"
          style={{
            left: `calc(${xfPct}% - ${xfPct * 0.2}px)`,
          }}
        >
          <div className="h-4 2xl:h-6 w-[2px] bg-[#FACC15] rounded-full shadow-[0_0_6px_rgba(250,204,21,0.7)]" />
        </div>
      </div>

      <span
        className="text-[10px] text-[#EC287B] cursor-pointer hover:text-white"
        onClick={() => onChangeCrossfader(1)}
        title="Ir a Deck B"
      >
        ▶
      </span>
    </div>
  );

  return (
    <div
      className={`relative w-full flex-1 md:flex-none md:w-[206px] lg:w-[234px] xl:w-[248px] shrink-0 bg-[#11131A] border rounded-lg px-2 xl:px-2.5 py-1 xl:py-1.5 2xl:py-2 flex flex-col justify-between gap-0.5 select-none min-h-0 overflow-hidden shadow-[0_0_24px_rgba(0,0,0,0.6)] ${
        deckAEnding || deckBEnding
          ? 'border-red-500/85 studio-ending-blink'
          : 'border-[#FACC15]/45'
      }`}
    >
      {/* Subtle Mashup Reverse tri-color top faceplate trim */}
      <div className="studio-tricolor-bar absolute top-0 inset-x-0 h-[3px] pointer-events-none" />

      {/* DESKTOP & TABLET TOP UTILITY ROW (md+) */}
      <div className="hidden md:flex flex-col gap-1 w-full pt-0.5 shrink-0">
        <div className="flex items-center gap-1 xl:gap-1.5 w-full">
          <button
            type="button"
            onClick={onFocusFiles}
            className="flex items-center justify-center gap-1 px-1.5 xl:px-2 py-0.5 xl:py-1 rounded border border-[#22D3EE]/50 bg-[#0A0B0F] hover:bg-[#161922] text-[#22D3EE] hover:text-white text-[9px] xl:text-[10px] font-bold tracking-wider cursor-pointer transition-colors whitespace-nowrap"
            title="Ir a Biblioteca de Archivos"
          >
            <FolderOpen className="w-3 h-3" />
            <span>FILES</span>
          </button>

          <button
            type="button"
            onClick={onToggleAutoMix}
            className={`flex-1 flex items-center justify-center gap-1 py-0.5 xl:py-1 rounded border text-[9px] xl:text-[10px] font-extrabold tracking-wider cursor-pointer transition-all whitespace-nowrap ${
              mixer.autoMixEnabled
                ? autoDjStatus?.phase &&
                  autoDjStatus.phase !== 'idle' &&
                  autoDjStatus.phase !== 'standby'
                  ? 'border-[#34D399] bg-[#34D399] text-[#090A0E] shadow-[0_0_16px_rgba(52,211,153,0.65)] animate-pulse'
                  : 'border-[#FACC15] bg-[#FACC15] text-[#090A0E] shadow-[0_0_14px_rgba(250,204,21,0.5)]'
                : 'border-white/20 bg-[#0A0B0F] hover:border-[#FACC15]/60 text-slate-200 hover:text-white'
            }`}
            title="Auto DJ: toca cada tema completo, cuadra BPM + golpe y mezcla al final sin cortes"
          >
            <Disc3
              className={`w-3 h-3 ${mixer.autoMixEnabled ? 'animate-spin' : ''}`}
              style={{ animationDuration: '2.5s' }}
            />
            <span>
              {!mixer.autoMixEnabled
                ? 'AUTO DJ'
                : autoDjStatus?.phase === 'cueing'
                ? 'PRE-SYNC'
                : autoDjStatus?.phase === 'bass-swap'
                ? 'BASS SWAP'
                : autoDjStatus?.phase === 'blending'
                ? 'CUADRADO'
                : autoDjStatus?.phase === 'gliding'
                ? 'BPM LOCK'
                : 'AUTO DJ ON'}
            </span>
          </button>
        </div>

        <div className="flex items-center gap-1 w-full">
          <button
            type="button"
            onClick={onManualCrossfadeNow}
            className="flex-1 min-w-0 h-[18px] xl:h-[22px] 2xl:h-[24px] px-1.5 rounded border border-[#EC287B]/75 bg-[#EC287B]/15 hover:bg-[#EC287B] text-[#F472B6] hover:text-white text-[9px] xl:text-[10px] font-extrabold tracking-wide flex items-center justify-center gap-1 cursor-pointer transition-all shadow-[0_0_10px_rgba(236,40,123,0.18)] whitespace-nowrap"
            title="Mezclar Ahora manualmente o acelerar la transición en curso cuadrando el golpe y BPM"
          >
            <ArrowLeftRight className="w-3 h-3 shrink-0" />
            <span>Mezclar Ahora</span>
          </button>

          {mixer.autoMixEnabled && (
            <div
              className={`h-[18px] xl:h-[22px] 2xl:h-[24px] px-1.5 rounded border font-mono-tabular text-[9px] xl:text-[10px] font-extrabold flex items-center justify-center whitespace-nowrap shrink-0 ${
                autoDjStatus?.phase === 'cueing' ||
                autoDjStatus?.phase === 'blending' ||
                autoDjStatus?.phase === 'bass-swap' ||
                autoDjStatus?.phase === 'gliding'
                  ? 'border-[#34D399]/70 bg-[#34D399]/18 text-[#34D399] animate-pulse'
                  : autoDjStatus?.mixInSec != null && autoDjStatus.mixInSec <= 5
                  ? 'border-[#FACC15]/75 bg-[#FACC15]/15 text-[#FACC15]'
                  : 'border-[#22D3EE]/55 bg-[#22D3EE]/12 text-[#67E8F9]'
              }`}
              title="Tiempo restante para lanzar automáticamente la siguiente canción"
            >
              {autoDjStatus?.phase === 'cueing'
                ? 'PRE-SYNC'
                : autoDjStatus?.phase === 'blending' ||
                  autoDjStatus?.phase === 'bass-swap' ||
                  autoDjStatus?.phase === 'gliding'
                ? 'MEZCLA'
                : autoDjStatus?.mixInSec != null
                ? `EN ${autoDjStatus.mixInSec}s`
                : '--s'}
            </div>
          )}
        </div>
      </div>

      {/* DESKTOP & TABLET 4-COLUMN HARDWARE MIXER (md+) */}
      <div className="hidden md:flex flex-1 min-h-0 items-center justify-between gap-0.5 xl:gap-1 px-1.5 py-1 rounded-md bg-[#0A0B0F]/90 border border-white/10">
        <div className="flex flex-col items-center justify-around h-full py-0.5">
          <HardwareKnob
            label="mid"
            value={mixer.A.mid}
            min={-24}
            max={12}
            defaultValue={0}
            unit=" dB"
            ringColor="cyan"
            onChange={(v) => onChangeChannel('A', { mid: v })}
          />
          <HardwareKnob
            label="bass"
            value={mixer.A.low}
            min={-24}
            max={12}
            defaultValue={0}
            unit=" dB"
            ringColor="yellow"
            onChange={(v) => onChangeChannel('A', { low: v })}
          />
          <HardwareKnob
            label="filter"
            value={mixer.A.filter}
            min={-1}
            max={1}
            defaultValue={0}
            ringColor="cyan"
            onChange={(v) => onChangeChannel('A', { filter: v })}
          />
        </div>

        <div className="h-full flex flex-col items-center justify-center gap-0.5 py-0.5">
          {/* Channel PFL Pre-escucha & Stage LEDs */}
          <div className="flex items-center justify-between w-full px-0.5 gap-1">
            <button
              type="button"
              onClick={() => onToggleCuePfl?.('A')}
              aria-pressed={cuePfl.A}
              title={
                cuePfl.A
                  ? 'Pre-escucha Deck A ACTIVA (clic para silenciar audición fuera del aire)'
                  : 'Pre-escucha Deck A (escuchar fuera del aire antes de soltar)'
              }
              className={`h-4 xl:h-[18px] px-1 rounded border flex items-center gap-1 cursor-pointer transition-all ${
                cuePfl.A
                  ? 'bg-[#22D3EE] border-[#22D3EE] text-[#090A0E] shadow-[0_0_8px_rgba(34,211,238,0.65)]'
                  : 'bg-[#12151E] border-white/15 text-slate-300 hover:border-[#22D3EE]/60 hover:text-[#22D3EE]'
              }`}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full transition-all ${
                  deckAEnding
                    ? 'bg-red-500 shadow-[0_0_8px_#EF4444] studio-led-blink'
                    : cuePfl.A
                    ? 'bg-[#090A0E]'
                    : deckAPlaying
                    ? 'bg-[#22D3EE] shadow-[0_0_8px_#22D3EE] studio-led-beat'
                    : 'bg-[#22D3EE]/30'
                }`}
              />
              <Headphones className="w-2.5 h-2.5" />
            </button>

            <button
              type="button"
              onClick={() => onToggleCuePfl?.('B')}
              aria-pressed={cuePfl.B}
              title={
                cuePfl.B
                  ? 'Pre-escucha Deck B ACTIVA (clic para silenciar audición fuera del aire)'
                  : 'Pre-escucha Deck B (escuchar fuera del aire antes de soltar)'
              }
              className={`h-4 xl:h-[18px] px-1 rounded border flex items-center gap-1 cursor-pointer transition-all ${
                cuePfl.B
                  ? 'bg-[#EC287B] border-[#EC287B] text-white shadow-[0_0_8px_rgba(236,40,123,0.65)]'
                  : 'bg-[#12151E] border-white/15 text-slate-300 hover:border-[#EC287B]/60 hover:text-[#EC287B]'
              }`}
            >
              <Headphones className="w-2.5 h-2.5" />
              <span
                className={`w-1.5 h-1.5 rounded-full transition-all ${
                  deckBEnding
                    ? 'bg-red-500 shadow-[0_0_8px_#EF4444] studio-led-blink'
                    : cuePfl.B
                    ? 'bg-white'
                    : deckBPlaying
                    ? 'bg-[#EC287B] shadow-[0_0_8px_#EC287B] studio-led-beat'
                    : 'bg-[#EC287B]/30'
                }`}
              />
            </button>
          </div>

          <div className="flex-1 min-h-0 flex items-center justify-center gap-1 lg:gap-1.5 xl:gap-2">
            <TwinRailFader
              label="VOL A"
              volume={mixer.A.volume}
              railFillRefs={desktopVuARefs}
              tipColor="#22D3EE"
              onChange={(v) => onChangeChannel('A', { volume: v })}
            />
            <TwinRailFader
              label="VOL B"
              volume={mixer.B.volume}
              railFillRefs={desktopVuBRefs}
              tipColor="#EC287B"
              onChange={(v) => onChangeChannel('B', { volume: v })}
            />
          </div>
        </div>

        <div className="flex flex-col items-center justify-around h-full py-0.5">
          <HardwareKnob
            label="mid"
            value={mixer.B.mid}
            min={-24}
            max={12}
            defaultValue={0}
            unit=" dB"
            ringColor="pink"
            onChange={(v) => onChangeChannel('B', { mid: v })}
          />
          <HardwareKnob
            label="bass"
            value={mixer.B.low}
            min={-24}
            max={12}
            defaultValue={0}
            unit=" dB"
            ringColor="yellow"
            onChange={(v) => onChangeChannel('B', { low: v })}
          />
          <HardwareKnob
            label="filter"
            value={mixer.B.filter}
            min={-1}
            max={1}
            defaultValue={0}
            ringColor="pink"
            onChange={(v) => onChangeChannel('B', { filter: v })}
          />
        </div>
      </div>

      {/* MOBILE CELLULAR MIXER STRUCTURE (< md) */}
      <div className="flex md:hidden flex-1 min-h-0 items-stretch justify-between gap-1.5 px-1 py-1 rounded-md bg-[#0A0B0F]/90 border border-white/10">
        {/* CH A Column */}
        <div className="flex-1 flex flex-col items-center justify-between py-0.5 min-h-0">
          <div className="flex items-center justify-center gap-1.5 mb-1">
            <span className="text-[10px] font-extrabold tracking-wider text-[#22D3EE] uppercase">
              CH A
            </span>
            <button
              type="button"
              onClick={() => onToggleCuePfl?.('A')}
              aria-pressed={cuePfl.A}
              title="Pre-escucha Canal A fuera del aire"
              className={`px-1.5 py-0.5 rounded border text-[9px] font-bold flex items-center gap-1 cursor-pointer ${
                cuePfl.A
                  ? 'bg-[#22D3EE] border-[#22D3EE] text-[#090A0E]'
                  : 'bg-[#12151E] border-white/15 text-slate-300'
              }`}
            >
              <Headphones className="w-2.5 h-2.5" />
              <span>CUE</span>
            </button>
          </div>
          <div className="flex items-center justify-center gap-1.5 sm:gap-2.5 w-full">
            <HardwareKnob
              label="mid"
              value={mixer.A.mid}
              min={-24}
              max={12}
              defaultValue={0}
              unit=" dB"
              ringColor="cyan"
              onChange={(v) => onChangeChannel('A', { mid: v })}
            />
            <HardwareKnob
              label="bass"
              value={mixer.A.low}
              min={-24}
              max={12}
              defaultValue={0}
              unit=" dB"
              ringColor="yellow"
              onChange={(v) => onChangeChannel('A', { low: v })}
            />
            <HardwareKnob
              label="filter"
              value={mixer.A.filter}
              min={-1}
              max={1}
              defaultValue={0}
              ringColor="cyan"
              onChange={(v) => onChangeChannel('A', { filter: v })}
            />
          </div>
          <TwinRailFader
            label="VOL A"
            volume={mixer.A.volume}
            railFillRefs={mobileVuARefs}
            tipColor="#22D3EE"
            compactMobile
            onChange={(v) => onChangeChannel('A', { volume: v })}
          />
          <span className="text-[9px] font-bold tracking-wider text-[#22D3EE]">
            VOL A
          </span>
        </div>

        {/* Center Action Column: FILES + AUTOMIX + Mix Now */}
        <div className="w-[54px] shrink-0 flex flex-col items-center justify-start gap-1.5 pt-1 border-x border-white/10 px-1">
          <button
            type="button"
            onClick={onFocusFiles}
            className="w-full py-1.5 rounded border border-[#22D3EE]/55 bg-[#12151E] text-[#22D3EE] flex flex-col items-center justify-center gap-0.5 text-[9px] font-bold cursor-pointer"
          >
            <FolderOpen className="w-3.5 h-3.5" />
            <span>FILES</span>
          </button>

          <button
            type="button"
            onClick={onToggleAutoMix}
            className={`w-full py-2 rounded border text-[8.5px] font-extrabold tracking-wide flex flex-col items-center justify-center gap-0.5 cursor-pointer transition-all ${
              mixer.autoMixEnabled
                ? 'border-[#FACC15] bg-[#FACC15] text-[#090A0E] shadow-[0_0_12px_rgba(250,204,21,0.5)]'
                : 'border-white/20 bg-[#12151E] text-slate-200'
            }`}
            title="Auto DJ: adapta BPM y mezcla con EQ Bass-Swap automático"
          >
            <Disc3
              className={`w-3 h-3 ${mixer.autoMixEnabled ? 'animate-spin' : ''}`}
              style={{ animationDuration: '2.5s' }}
            />
            <span>{mixer.autoMixEnabled ? 'DJ ON' : 'AUTO DJ'}</span>
          </button>

          <button
            type="button"
            onClick={onManualCrossfadeNow}
            className="w-full py-1.5 px-0.5 rounded border border-[#EC287B]/75 bg-[#EC287B]/20 hover:bg-[#EC287B] text-[#F472B6] hover:text-white flex flex-col items-center justify-center gap-0.5 cursor-pointer text-[7.5px] font-extrabold leading-tight text-center"
            title="Mezclar Ahora manualmente al otro Deck"
          >
            <ArrowLeftRight className="w-3.5 h-3.5" />
            <span>Mezclar Ahora</span>
          </button>
        </div>

        {/* CH B Column */}
        <div className="flex-1 flex flex-col items-center justify-between py-0.5 min-h-0">
          <div className="flex items-center justify-center gap-1.5 mb-1">
            <span className="text-[10px] font-extrabold tracking-wider text-[#EC287B] uppercase">
              CH B
            </span>
            <button
              type="button"
              onClick={() => onToggleCuePfl?.('B')}
              aria-pressed={cuePfl.B}
              title="Pre-escucha Canal B fuera del aire"
              className={`px-1.5 py-0.5 rounded border text-[9px] font-bold flex items-center gap-1 cursor-pointer ${
                cuePfl.B
                  ? 'bg-[#EC287B] border-[#EC287B] text-white'
                  : 'bg-[#12151E] border-white/15 text-slate-300'
              }`}
            >
              <Headphones className="w-2.5 h-2.5" />
              <span>CUE</span>
            </button>
          </div>
          <div className="flex items-center justify-center gap-1.5 sm:gap-2.5 w-full">
            <HardwareKnob
              label="mid"
              value={mixer.B.mid}
              min={-24}
              max={12}
              defaultValue={0}
              unit=" dB"
              ringColor="pink"
              onChange={(v) => onChangeChannel('B', { mid: v })}
            />
            <HardwareKnob
              label="bass"
              value={mixer.B.low}
              min={-24}
              max={12}
              defaultValue={0}
              unit=" dB"
              ringColor="yellow"
              onChange={(v) => onChangeChannel('B', { low: v })}
            />
            <HardwareKnob
              label="filter"
              value={mixer.B.filter}
              min={-1}
              max={1}
              defaultValue={0}
              ringColor="pink"
              onChange={(v) => onChangeChannel('B', { filter: v })}
            />
          </div>
          <TwinRailFader
            label="VOL B"
            volume={mixer.B.volume}
            railFillRefs={mobileVuBRefs}
            tipColor="#EC287B"
            compactMobile
            onChange={(v) => onChangeChannel('B', { volume: v })}
          />
          <span className="text-[9px] font-bold tracking-wider text-[#EC287B]">
            VOL B
          </span>
        </div>
      </div>

      {/* Auto DJ Live Countdown + Mix Point (Coro / Cola / Cualquier parte) + Next Track */}
      {mixer.autoMixEnabled && (
        <div className="mt-0.5 flex flex-col gap-0.5 px-1.5 py-0.5 rounded bg-[#091314] border border-[#34D399]/40 shrink-0">
          <div className="flex items-center justify-between gap-1 min-w-0">
            <span className="text-[8px] xl:text-[9px] font-bold text-[#34D399] truncate min-w-0">
              {autoDjStatus?.nextTrackName
                ? `Sig: ${autoDjStatus.nextTrackName}`
                : 'Auto DJ listo'}
            </span>
            <span
              className={`text-[8px] xl:text-[9px] font-mono-tabular font-extrabold shrink-0 ${
                autoDjStatus?.phase &&
                autoDjStatus.phase !== 'idle' &&
                autoDjStatus.phase !== 'standby'
                  ? 'text-[#34D399]'
                  : autoDjStatus?.mixInSec != null && autoDjStatus.mixInSec <= 5
                  ? 'text-[#FACC15]'
                  : 'text-[#67E8F9]'
              }`}
            >
              {autoDjStatus?.phase === 'cueing'
                ? 'Cuadrando...'
                : autoDjStatus?.phase === 'blending' ||
                  autoDjStatus?.phase === 'bass-swap' ||
                  autoDjStatus?.phase === 'gliding'
                ? 'Bajando vol...'
                : autoDjStatus?.mixInSec != null
                ? `Lanza en ${autoDjStatus.mixInSec}s`
                : autoDjStatus?.syncModeLabel || ''}
            </span>
          </div>

          <div className="flex items-center justify-between gap-1">
            {onChangeAutoDjMixStyle ? (
              <div className="flex items-center gap-0.5 flex-1 min-w-0">
                {(
                  [
                    { id: 'coro', label: 'Coro', title: 'Mezclar al llegar al Coro' },
                    { id: 'outro', label: 'Cola', title: 'Tocar completo y mezclar en la Cola' },
                    { id: 'any', label: 'Cualq.', title: 'Mezclar en cualquier parte al próximo compás' },
                  ] as const
                ).map((mode) => {
                  const active = (autoDjStatus?.mixStyle ?? 'coro') === mode.id;
                  return (
                    <button
                      key={mode.id}
                      type="button"
                      onClick={() => onChangeAutoDjMixStyle(mode.id)}
                      title={mode.title}
                      className={`flex-1 py-[1px] rounded text-[8px] font-extrabold cursor-pointer transition-colors border ${
                        active
                          ? 'bg-[#FACC15] border-[#FACC15] text-[#090A0E]'
                          : 'bg-[#0D1017] border-white/10 text-slate-300 hover:border-white/30'
                      }`}
                    >
                      {mode.label}
                    </button>
                  );
                })}
              </div>
            ) : null}
            {autoDjStatus?.syncModeLabel && (
              <span className="text-[7.5px] font-mono-tabular font-bold text-[#FACC15] shrink-0 truncate max-w-[92px]">
                {autoDjStatus.syncModeLabel}
              </span>
            )}
          </div>
        </div>
      )}

      {/* Real-Time Web Audio Master Spectrogram (Frequencies + Bass/Mid/Treble) */}
      <div className="relative mt-0.5 xl:mt-1 shrink-0">
        <MixerSpectrogram />
      </div>

      {/* Bottom Twin-Rail Hardware Crossfader */}
      {CrossfaderTrack}
    </div>
  );
};
