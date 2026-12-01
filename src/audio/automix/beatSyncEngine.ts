import { CompatibilityBreakdown } from '../../types/showlive';
import { clamp } from './dspTypes';

export interface BpmSyncPolicyConfig {
  normalMaxPct: number;       // <= 3%
  progressiveMaxPct: number;  // 3%..6%
  specialMaxPct: number;      // 6%..10%
}

export const DEFAULT_BPM_SYNC_POLICY: BpmSyncPolicyConfig = {
  normalMaxPct: 3.0,
  progressiveMaxPct: 6.0,
  specialMaxPct: 10.0,
};

export interface BeatSyncPlan {
  compatible: boolean;
  syncPolicy: CompatibilityBreakdown['syncPolicy'];
  mode: 'exact' | 'direct' | 'double' | 'half' | 'fallback';
  initialIncomingRate: number;
  targetNaturalRate: number;
  outgoingBpm: number;
  incomingBaseBpm: number;
  effectiveIncomingBpm: number;
  pctDiff: number;
  preserveKeyLock: boolean;
  label: string;
}

export function evaluateBeatSyncPlan(
  outgoingEffBpm: number | null | undefined,
  incomingBaseBpm: number | null | undefined,
  options?: {
    policy?: BpmSyncPolicyConfig;
    tempoStability?: 'steady' | 'slight_drift' | 'variable';
    bpmConfidence?: number;
  }
): BeatSyncPlan {
  const policy = options?.policy ?? DEFAULT_BPM_SYNC_POLICY;
  const out = outgoingEffBpm && outgoingEffBpm > 40 ? outgoingEffBpm : 0;
  const inc = incomingBaseBpm && incomingBaseBpm > 40 ? incomingBaseBpm : 0;

  if (!out || !inc) {
    return {
      compatible: true,
      syncPolicy: 'normal',
      mode: 'fallback',
      initialIncomingRate: 1,
      targetNaturalRate: 1,
      outgoingBpm: out || inc || 100,
      incomingBaseBpm: inc || out || 100,
      effectiveIncomingBpm: inc || out || 100,
      pctDiff: 0,
      preserveKeyLock: true,
      label: inc ? `${Math.round(inc)} BPM` : 'AUTO SYNC',
    };
  }

  const candidates: Array<{
    effBpm: number;
    ratio: number;
    mode: 'exact' | 'direct' | 'double' | 'half';
    penalty: number;
  }> = [
    {
      effBpm: inc,
      ratio: out / inc,
      mode: Math.abs(out - inc) < 0.5 ? 'exact' : 'direct',
      penalty: 0,
    },
    { effBpm: inc * 2, ratio: out / (inc * 2), mode: 'double', penalty: 0.035 },
    { effBpm: inc * 0.5, ratio: out / (inc * 0.5), mode: 'half', penalty: 0.035 },
  ];

  let best = candidates[0];
  let bestCost = Infinity;
  for (const c of candidates) {
    const stretch = Math.abs(1 - c.ratio);
    const cost = stretch + c.penalty;
    if (cost < bestCost) {
      bestCost = cost;
      best = c;
    }
  }

  const rawPctDiff = Math.abs(best.ratio - 1) * 100;
  const pctDiff = Math.round((best.ratio - 1) * 1000) / 10;
  const absPctDiff = Math.abs(pctDiff);

  const isOctave = best.mode === 'double' || best.mode === 'half';
  let syncPolicy: CompatibilityBreakdown['syncPolicy'] = 'normal';
  let compatible = true;

  if (rawPctDiff > policy.specialMaxPct) {
    syncPolicy = 'tempo_transition';
    compatible = false;
  } else if (rawPctDiff > policy.progressiveMaxPct) {
    // 6-10%: special check - avoid forced beat stretch on variable live drums or low confidence
    const unstable =
      options?.tempoStability === 'variable' || (options?.bpmConfidence ?? 0.9) < 0.45;
    syncPolicy = 'special';
    compatible = !unstable;
  } else if (rawPctDiff > policy.normalMaxPct) {
    syncPolicy = isOctave ? 'double_half' : 'progressive';
    compatible = true;
  } else {
    syncPolicy = isOctave ? 'double_half' : 'normal';
    compatible = true;
  }

  const initialIncomingRate = compatible ? Number(clamp(best.ratio, 0.78, 1.24).toFixed(4)) : 1;
  const fmt = (b: number) =>
    Math.abs(b - Math.round(b)) < 0.15 ? `${Math.round(b)}` : `${b.toFixed(1)}`;
  const pctStr = pctDiff === 0 ? '0%' : `${pctDiff > 0 ? '+' : ''}${pctDiff.toFixed(1)}%`;

  let label = '';
  if (!compatible) {
    label = `${fmt(out)} → ${fmt(inc)} BPM (Tempo ${absPctDiff.toFixed(1)}%)`;
  } else if (best.mode === 'exact') {
    label = `${fmt(inc)} BPM (Beat Sync Exacto)`;
  } else if (best.mode === 'double') {
    label = `${fmt(inc)}×2 → ${fmt(out)} BPM (${pctStr})`;
  } else if (best.mode === 'half') {
    label = `${fmt(inc)}÷2 → ${fmt(out)} BPM (${pctStr})`;
  } else if (syncPolicy === 'progressive') {
    label = `Bridge ${fmt(inc)} → ${fmt(out)} (${pctStr})`;
  } else if (syncPolicy === 'special') {
    label = `Sync Especial ${fmt(inc)} → ${fmt(out)} (${pctStr})`;
  } else {
    label = `Beat Sync ${fmt(inc)} → ${fmt(out)} (${pctStr})`;
  }

  return {
    compatible,
    syncPolicy,
    mode: best.mode,
    initialIncomingRate,
    targetNaturalRate: 1,
    outgoingBpm: Number(out.toFixed(1)),
    incomingBaseBpm: Number(inc.toFixed(1)),
    effectiveIncomingBpm: Number((compatible ? best.effBpm : inc).toFixed(1)),
    pctDiff,
    preserveKeyLock: true,
    label,
  };
}

/**
 * Computes circular beat phase error in beats [-0.5 .. +0.5] and ms between two tracks.
 */
export function computeBeatPhaseError(
  masterTimeSec: number,
  masterBarOffsetSec: number,
  masterBeatSec: number,
  slaveTimeSec: number,
  slaveBarOffsetSec: number,
  slaveAlignedBeatSec: number
): { errorBeats: number; errorMs: number } {
  const pMaster =
    ((((masterTimeSec - masterBarOffsetSec) / Math.max(0.2, masterBeatSec)) % 1) + 1) % 1;
  const pSlave =
    ((((slaveTimeSec - slaveBarOffsetSec) / Math.max(0.2, slaveAlignedBeatSec)) % 1) + 1) % 1;
  let errorBeats = pMaster - pSlave;
  if (errorBeats > 0.5) errorBeats -= 1;
  if (errorBeats < -0.5) errorBeats += 1;
  const errorMs = errorBeats * masterBeatSec * 1000;
  return { errorBeats, errorMs };
}
