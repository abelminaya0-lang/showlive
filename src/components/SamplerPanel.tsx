import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  Edit2,
  Maximize2,
  Minimize2,
  Music2,
  Plus,
  Repeat,
  Square,
  Trash2,
  Volume2,
  X,
} from 'lucide-react';
import { audioEngine } from '../audio/audioEngine';
import { SamplerBank, SamplerPad, TriggerMode } from '../types/showlive';

interface SamplerPanelProps {
  banks: SamplerBank[];
  activeBankId: string;
  onSelectBank: (id: string) => void;
  onCreateBank: () => void;
  onRenameBank: (nextName: string) => void;
  onDeleteBank: () => void;
  triggerMode: TriggerMode;
  onChangeTriggerMode: (mode: TriggerMode) => void;
  fallbackBpm?: number;
  isDucking?: boolean;
  deckALabel?: string | null;
  deckBLabel?: string | null;
  onCaptureDeckIntro?: (deckId: 'A' | 'B') => void;
  isCollapsed: boolean;
  onToggleCollapse: () => void;
  isFullPadsView: boolean;
  onToggleFullPadsView: () => void;
  onEditPad: (pad: SamplerPad) => void;
  onDropAudioOnPad: (padId: number, file: File) => void;
}

export const SamplerPanel: React.FC<SamplerPanelProps> = ({
  banks,
  activeBankId,
  onSelectBank,
  onCreateBank,
  onRenameBank,
  onDeleteBank,
  triggerMode,
  onChangeTriggerMode,
  fallbackBpm = 100,
  isDucking = false,
  deckALabel,
  deckBLabel,
  onCaptureDeckIntro,
  isCollapsed,
  onToggleCollapse,
  isFullPadsView,
  onToggleFullPadsView,
  onEditPad,
  onDropAudioOnPad,
}) => {
  const [activePadIds, setActivePadIds] = useState<Set<number>>(new Set());
  const [loopingPadIds, setLoopingPadIds] = useState<Set<number>>(new Set());
  const [editMode, setEditMode] = useState(false);
  const [renamingBank, setRenamingBank] = useState(false);
  const [bankNameDraft, setBankNameDraft] = useState('');
  const [autoDuck, setAutoDuck] = useState(() => audioEngine.getAutoDuckEnabled());
  const activeBank = banks.find((b) => b.id === activeBankId) || banks[0];

  useEffect(() => {
    setRenamingBank(false);
  }, [activeBankId]);

  const triggerModeRef = useRef(triggerMode);
  triggerModeRef.current = triggerMode;
  const fallbackBpmRef = useRef(fallbackBpm);
  fallbackBpmRef.current = fallbackBpm;
  const editModeRef = useRef(editMode);
  editModeRef.current = editMode;

  useEffect(() => {
    return audioEngine.subscribePadState((activeIds, loopingIds) => {
      setActivePadIds(new Set(activeIds));
      setLoopingPadIds(new Set(loopingIds));
    });
  }, []);

  // Preload buffers for active bank
  useEffect(() => {
    if (!activeBank) return;
    activeBank.pads.forEach((pad) => {
      if (pad.fxPreset || pad.customAudioUrl) {
        audioEngine.preloadPad(pad);
      }
    });
  }, [activeBank]);

  const handleTrigger = (pad: SamplerPad) => {
    if (editModeRef.current || (!pad.fxPreset && !pad.customAudioUrl)) {
      onEditPad(pad);
      return;
    }
    audioEngine.resume();
    audioEngine.triggerPad(pad, triggerModeRef.current, fallbackBpmRef.current);
  };

  const handleRelease = (pad: SamplerPad) => {
    const isGate =
      (!pad.loopMode || pad.loopMode === 'inherit') &&
      triggerModeRef.current === 'gate';
    if (isGate) {
      audioEngine.releasePad(pad.id);
    }
  };

  // Global keyboard shortcuts for Sampler (1-4, Q-R, A-F, Z-V, etc.)
  useEffect(() => {
    if (!activeBank) return;
    const shortcutMap = new Map<string, SamplerPad>();
    activeBank.pads.forEach((p) => {
      if (p.shortcut) shortcutMap.set(p.shortcut.toUpperCase(), p);
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.repeat ||
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement
      ) {
        return;
      }
      const pad = shortcutMap.get(e.key.toUpperCase());
      if (pad && (pad.fxPreset || pad.customAudioUrl)) {
        e.preventDefault();
        handleTrigger(pad);
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (triggerModeRef.current !== 'gate') return;
      const pad = shortcutMap.get(e.key.toUpperCase());
      if (pad) {
        handleRelease(pad);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [activeBank]);

  if (isCollapsed && !isFullPadsView) {
    return (
      <div className="shrink-0 flex items-stretch">
        <button
          type="button"
          onClick={onToggleCollapse}
          className="w-7 bg-[#101218] hover:bg-[#181B25] border border-[#FACC15]/45 rounded-lg flex items-center justify-center cursor-pointer transition-colors"
          title="Abrir Sampler"
        >
          <span className="[writing-mode:vertical-rl] rotate-180 text-[10px] font-extrabold tracking-widest uppercase text-[#FACC15]">
            ABRIR SAMPLER
          </span>
        </button>
      </div>
    );
  }

  const bankAPads = (activeBank?.pads || []).slice(0, 16);
  const bankBPads = (activeBank?.pads || []).slice(16, 32);

  const renderPadGrid = (pads: SamplerPad[], title: string) => (
    <div className="flex flex-col gap-1.5 flex-1 min-w-0">
      <p className="text-[10px] font-bold tracking-wider uppercase text-center text-slate-400">
        {title}
      </p>
      <div
        className={`grid grid-cols-4 ${
          isFullPadsView ? 'gap-2.5 flex-1' : 'gap-1.5 xl:gap-1 2xl:gap-1.5'
        }`}
      >
        {pads.map((pad) => {
          const isEmpty = !pad.fxPreset && !pad.customAudioUrl;
          const isActive = activePadIds.has(pad.id);
          const isLooping = loopingPadIds.has(pad.id);
          const rawPadMode = pad.loopMode as string | undefined;
          const isLoopPad =
            rawPadMode === 'loop' || rawPadMode === 'loop-4' || rawPadMode === 'loop-8';
          const padLoopTag = isLoopPad ? 'LOOP' : null;
          const isBrightBg =
            pad.color === '#FACC15' ||
            pad.color === '#EAB308' ||
            pad.color === '#2DD4BF';

          return (
            <button
              key={pad.id}
              type="button"
              onPointerDown={() => handleTrigger(pad)}
              onPointerUp={() => handleRelease(pad)}
              onPointerLeave={() => handleRelease(pad)}
              onContextMenu={(e) => {
                e.preventDefault();
                onEditPad(pad);
              }}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const file = e.dataTransfer.files?.[0];
                if (file) onDropAudioOnPad(pad.id, file);
              }}
              style={{
                backgroundColor: isEmpty ? '#0A0B0F' : pad.color,
              }}
              className={`relative rounded-md border transition-all flex flex-col items-center justify-center p-1 select-none cursor-pointer overflow-hidden ${
                isFullPadsView
                  ? 'min-h-[76px] md:min-h-[90px] xl:min-h-[76px]'
                  : 'h-14 md:h-[50px] lg:h-[48px] xl:h-[42px] 2xl:h-[52px]'
              } ${
                isLooping
                  ? 'ring-2 ring-[#22D3EE] border-white shadow-[0_0_20px_rgba(34,211,238,0.85)] animate-pulse'
                  : isActive
                  ? 'scale-95 ring-2 ring-[#FACC15] border-[#FACC15] shadow-[0_0_18px_rgba(250,204,21,0.75)]'
                  : isEmpty
                  ? 'border-white/10 hover:border-[#22D3EE]/50 text-slate-500'
                  : 'border-white/25 hover:brightness-110 shadow-md'
              }`}
              title={
                isEmpty
                  ? `Pad ${pad.id} (Vacío — Clic para subir base o cuña)`
                  : isLooping
                  ? `${pad.label} (Loop activo — Toca de nuevo para detener)`
                  : `${pad.label} (Atajo: ${pad.shortcut} | Clic Derecho = Opciones / Loop)`
              }
            >
              {isLooping && (
                <span className="absolute top-1 left-1 w-2 h-2 rounded-full bg-white shadow-[0_0_8px_#22D3EE] studio-led-blink" />
              )}
              {padLoopTag && !isEmpty && (
                <span
                  className={`absolute top-0.5 right-0.5 px-1 py-[1px] rounded text-[7.5px] font-extrabold leading-none flex items-center gap-0.5 ${
                    isLooping
                      ? 'bg-[#22D3EE] text-[#090A0E]'
                      : 'bg-black/55 text-[#FACC15]'
                  }`}
                >
                  <Repeat className="w-2 h-2" />
                  {padLoopTag}
                </span>
              )}

              {isEmpty ? (
                <span className="text-[10px] md:text-[11px] xl:text-[10px] font-medium text-slate-500">
                  Empty
                </span>
              ) : (
                <>
                  <span
                    className={`text-[10px] sm:text-[11px] md:text-xs xl:text-[11px] font-extrabold leading-tight truncate max-w-full px-1 ${
                      isBrightBg ? 'text-slate-950' : 'text-white'
                    }`}
                  >
                    {pad.label}
                  </span>
                  <span
                    className={`mt-0.5 px-1.5 py-[1px] rounded-full text-[8px] md:text-[9px] xl:text-[8px] font-mono-tabular font-bold ${
                      isBrightBg
                        ? 'bg-black/20 text-slate-900'
                        : 'bg-black/35 text-white/90'
                    }`}
                  >
                    {isLooping ? 'LOOP' : pad.id}
                  </span>
                </>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );

  return (
    <div
      className={`${
        isFullPadsView
          ? 'w-full h-full flex'
          : 'w-full md:w-[400px] lg:w-[495px] xl:w-[480px] shrink-0 flex'
      } gap-1.5`}
    >
      {/* Vertical CERRAR SAMPLER tab (hidden in full Pads view and on phone) */}
      {!isFullPadsView && (
        <button
          type="button"
          onClick={onToggleCollapse}
          className="hidden md:flex w-5 xl:w-6 shrink-0 bg-[#0A0B0F] hover:bg-[#181B25] border border-white/15 hover:border-[#FACC15]/50 rounded-lg items-center justify-center cursor-pointer transition-colors"
          title="Ocultar Sampler"
        >
          <span className="[writing-mode:vertical-rl] rotate-180 text-[9px] font-bold tracking-widest uppercase text-slate-400 hover:text-[#FACC15]">
            CERRAR SAMPLER
          </span>
        </button>
      )}

      {/* Main Sampler Chassis */}
      <div className="flex-1 min-w-0 bg-[#101218] border border-white/15 rounded-lg p-3 md:p-2 xl:p-2 2xl:p-3 flex flex-col justify-between overflow-y-auto">
        {/* Top Sampler Header */}
        <div className="flex flex-col gap-2 md:gap-1.5 xl:gap-1.5 2xl:gap-2 mb-2.5 md:mb-1.5 xl:mb-1.5 2xl:mb-2.5 shrink-0">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-1.5">
              <Music2 className="w-4 h-4 text-[#EC287B]" />
              <span className="font-display text-xs font-extrabold tracking-wider uppercase text-[#FACC15]">
                Sampler
              </span>
              {isDucking && (
                <span className="px-1.5 py-0.5 rounded bg-[#EC287B]/25 border border-[#EC287B] text-[9px] font-extrabold text-[#EC287B]">
                  CUÑA ACTIVA
                </span>
              )}
            </div>

            <div className="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                onClick={() => {
                  const next = !autoDuck;
                  setAutoDuck(next);
                  audioEngine.setAutoDuckEnabled(next);
                }}
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold border cursor-pointer transition-colors ${
                  autoDuck
                    ? 'bg-[#22D3EE]/15 border-[#22D3EE]/70 text-[#22D3EE]'
                    : 'bg-[#0A0B0F] border-white/15 text-slate-400'
                }`}
                title="Al reproducir una cuña, baja automáticamente la música del Deck A o B"
              >
                <Volume2 className="w-3 h-3" />
                <span>{autoDuck ? 'Bajar Deck: ON' : 'Bajar Deck: OFF'}</span>
              </button>

              {activePadIds.size > 0 && (
                <button
                  type="button"
                  onClick={() => audioEngine.stopAllPads()}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-red-600/25 hover:bg-red-600/40 border border-red-500/70 text-[10px] font-extrabold text-red-200 cursor-pointer"
                  title="Detener todos los loops y cuñas del Sampler"
                >
                  <Square className="w-2.5 h-2.5 fill-current" />
                  <span>Stop</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => setEditMode((v) => !v)}
                className={`px-2 py-0.5 rounded text-[10px] font-bold border cursor-pointer transition-colors ${
                  editMode
                    ? 'bg-[#EC287B] border-[#EC287B] text-white shadow-[0_0_10px_rgba(236,40,123,0.45)]'
                    : 'bg-[#0A0B0F] border-white/15 hover:border-[#FACC15]/60 text-slate-200 hover:text-white'
                }`}
                title="Activa para tocar cualquier Pad, subir base o configurar Loop 4T/8T"
              >
                {editMode ? 'Editando Pads' : 'Editar Pad'}
              </button>
            </div>
          </div>

          {/* Bank selector + controls + Mode selector */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1">
              {renamingBank ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const trimmed = bankNameDraft.trim();
                    if (trimmed) {
                      onRenameBank(trimmed);
                    }
                    setRenamingBank(false);
                  }}
                  className="flex items-center gap-1"
                >
                  <input
                    type="text"
                    value={bankNameDraft}
                    onChange={(e) => setBankNameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        setRenamingBank(false);
                      }
                    }}
                    autoFocus
                    maxLength={32}
                    placeholder="Nombre del banco"
                    aria-label="Nuevo nombre del banco de samplers"
                    className="w-36 px-2 py-1 rounded bg-[#0A0B0F] border border-[#FACC15]/70 text-xs font-bold text-white focus:outline-none focus:border-[#22D3EE]"
                  />
                  <button
                    type="submit"
                    className="p-1.5 rounded bg-[#22D3EE]/20 hover:bg-[#22D3EE]/35 border border-[#22D3EE]/60 text-[#22D3EE] cursor-pointer"
                    title="Guardar nombre"
                  >
                    <Check className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setRenamingBank(false)}
                    className="p-1.5 rounded bg-[#0A0B0F] hover:bg-[#181B25] border border-white/15 text-slate-300 cursor-pointer"
                    title="Cancelar"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </form>
              ) : (
                <>
                  <select
                    value={activeBank?.id || ''}
                    onChange={(e) => onSelectBank(e.target.value)}
                    className="px-2.5 py-1 rounded bg-[#0A0B0F] border border-white/15 text-xs font-bold text-white focus:outline-none focus:border-[#22D3EE]"
                  >
                    {banks.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>

                  <button
                    type="button"
                    onClick={onCreateBank}
                    className="p-1.5 rounded bg-[#0A0B0F] hover:bg-[#181B25] border border-white/15 hover:border-[#22D3EE]/60 text-[#22D3EE] cursor-pointer"
                    title="Nuevo Banco de Samplers"
                  >
                    <Plus className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setBankNameDraft(activeBank?.name || '');
                      setRenamingBank(true);
                    }}
                    className="p-1.5 rounded bg-[#0A0B0F] hover:bg-[#181B25] border border-white/15 hover:border-[#FACC15]/60 text-[#FACC15] cursor-pointer"
                    title="Renombrar Banco"
                  >
                    <Edit2 className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={onDeleteBank}
                    className="p-1.5 rounded bg-[#0A0B0F] hover:bg-red-600/25 border border-white/15 text-slate-300 hover:text-red-400 cursor-pointer"
                    title="Eliminar Banco"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </>
              )}
            </div>

            <div className="flex items-center gap-1.5 flex-wrap">
              <div className="flex items-center bg-[#0A0B0F] border border-white/15 rounded p-0.5">
                {(
                  [
                    { id: 'one-shot', label: '1-Shot' },
                    { id: 'poly', label: 'Poly' },
                    { id: 'gate', label: 'Gate' },
                    { id: 'loop', label: 'Auto Loop' },
                  ] as { id: TriggerMode; label: string }[]
                ).map((mode) => (
                  <button
                    key={mode.id}
                    type="button"
                    onClick={() => onChangeTriggerMode(mode.id)}
                    className={`px-1.5 sm:px-2 md:px-2.5 md:py-1 xl:px-2 xl:py-0.5 py-0.5 rounded text-[9.5px] sm:text-[10px] md:text-[10.5px] xl:text-[10px] font-extrabold transition-all cursor-pointer border whitespace-nowrap ${
                      triggerMode === mode.id
                        ? mode.id === 'loop'
                          ? 'bg-[#FACC15] border-[#FACC15] text-[#090A0E] shadow-[0_0_10px_rgba(250,204,21,0.45)]'
                          : 'bg-[#22D3EE] border-[#22D3EE] text-[#090A0E] shadow-[0_0_10px_rgba(34,211,238,0.4)]'
                        : 'border-transparent text-slate-400 hover:text-white'
                    }`}
                  >
                    {mode.label}
                  </button>
                ))}
              </div>

              <button
                type="button"
                onClick={onToggleFullPadsView}
                className="p-1.5 md:p-2 xl:p-1.5 rounded bg-[#0A0B0F] hover:bg-[#181B25] border border-[#FACC15]/55 text-[#FACC15] cursor-pointer"
                title={isFullPadsView ? 'Volver a Vista Mixer' : 'Expandir Pads'}
              >
                {isFullPadsView ? (
                  <Minimize2 className="w-3.5 h-3.5 md:w-4 md:h-4 xl:w-3.5 xl:h-3.5" />
                ) : (
                  <Maximize2 className="w-3.5 h-3.5 md:w-4 md:h-4 xl:w-3.5 xl:h-3.5" />
                )}
              </button>
            </div>
          </div>

          {onCaptureDeckIntro && (deckALabel || deckBLabel) && (
            <div className="flex flex-wrap items-center justify-between gap-1.5 px-2 py-1 rounded bg-[#0A0B0F] border border-[#FACC15]/25">
              <span className="text-[10px] font-bold text-[#FACC15] flex items-center gap-1">
                <Repeat className="w-3 h-3" />
                <span>Auto Loop 1ª Cola → Pad:</span>
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={!deckALabel}
                  onClick={() => onCaptureDeckIntro('A')}
                  className="px-2 py-0.5 rounded bg-[#141923] hover:bg-[#22D3EE]/20 border border-[#22D3EE]/50 text-[10px] font-bold text-[#22D3EE] disabled:opacity-35 cursor-pointer truncate max-w-[130px]"
                  title={
                    deckALabel
                      ? `Tomar primera cola de "${deckALabel}" y loopearla automáticamente en un Pad`
                      : 'Carga un audio local en Deck A'
                  }
                >
                  Cola Deck A
                </button>
                <button
                  type="button"
                  disabled={!deckBLabel}
                  onClick={() => onCaptureDeckIntro('B')}
                  className="px-2 py-0.5 rounded bg-[#141923] hover:bg-[#EC287B]/20 border border-[#EC287B]/50 text-[10px] font-bold text-[#EC287B] disabled:opacity-35 cursor-pointer truncate max-w-[130px]"
                  title={
                    deckBLabel
                      ? `Tomar primera cola de "${deckBLabel}" y loopearla automáticamente en un Pad`
                      : 'Carga un audio local en Deck B'
                  }
                >
                  Cola Deck B
                </button>
              </div>
            </div>
          )}
        </div>

        {/* 32-Pad Dual Bank Matrix */}
        <div
          className={`flex-1 grid grid-cols-1 sm:grid-cols-2 ${
            isFullPadsView ? 'gap-5' : 'gap-3 md:gap-2.5 xl:gap-3'
          } items-stretch`}
        >
          {renderPadGrid(bankAPads, 'Bank A (1-16)')}
          {renderPadGrid(bankBPads, 'Bank B (17-32)')}
        </div>
      </div>
    </div>
  );
};
