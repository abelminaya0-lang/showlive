export interface MusicalNoteInfo {
  index: number; // 0..11 (0 = C / Do)
  latin: string;
  intl: string;
}

export const CHROMATIC_NOTES: MusicalNoteInfo[] = [
  { index: 0, latin: 'Do', intl: 'C' },
  { index: 1, latin: 'Do#', intl: 'C#' },
  { index: 2, latin: 'Re', intl: 'D' },
  { index: 3, latin: 'Mib', intl: 'Eb' },
  { index: 4, latin: 'Mi', intl: 'E' },
  { index: 5, latin: 'Fa', intl: 'F' },
  { index: 6, latin: 'Fa#', intl: 'F#' },
  { index: 7, latin: 'Sol', intl: 'G' },
  { index: 8, latin: 'Sol#', intl: 'G#' },
  { index: 9, latin: 'La', intl: 'A' },
  { index: 10, latin: 'Sib', intl: 'Bb' },
  { index: 11, latin: 'Si', intl: 'B' },
];

const KEY_ALIASES: Record<string, number> = {
  c: 0, do: 0,
  'c#': 1, db: 1, 'do#': 1, reb: 1,
  d: 2, re: 2,
  'd#': 3, eb: 3, 're#': 3, mib: 3,
  e: 4, mi: 4,
  f: 5, fa: 5,
  'f#': 6, gb: 6, 'fa#': 6, solb: 6,
  g: 7, sol: 7,
  'g#': 8, ab: 8, 'sol#': 8, lab: 8,
  a: 9, la: 9,
  'a#': 10, bb: 10, 'la#': 10, sib: 10,
  b: 11, si: 11,
};

export interface ParsedKey {
  rootIndex: number;
  isMinor: boolean;
}

export function parseMusicalKey(rawKey?: string): ParsedKey {
  if (!rawKey || !rawKey.trim()) {
    return { rootIndex: 0, isMinor: false }; // Default Do (C)
  }
  const cleaned = rawKey.trim().toLowerCase().replace(/\s+/g, '');
  const isMinor =
    cleaned.endsWith('m') ||
    cleaned.includes('min') ||
    cleaned.includes('men');
  const notePart = cleaned
    .replace(/menor|minor|min|mayor|major|maj|m$/g, '')
    .trim();

  const rootIndex = KEY_ALIASES[notePart] ?? 0;
  return { rootIndex, isMinor };
}

export function formatKeyLatin(rootIndex: number, isMinor: boolean): string {
  const norm = ((rootIndex % 12) + 12) % 12;
  const note = CHROMATIC_NOTES[norm];
  return `${note.latin}${isMinor ? 'm' : ''}`;
}

export function formatKeyIntl(rootIndex: number, isMinor: boolean): string {
  const norm = ((rootIndex % 12) + 12) % 12;
  const note = CHROMATIC_NOTES[norm];
  return `${note.intl}${isMinor ? 'm' : ''}`;
}

export function getTransposedKey(
  baseKey: string | undefined,
  semitones: number
): {
  base: ParsedKey;
  targetIndex: number;
  latin: string;
  intl: string;
} {
  const base = parseMusicalKey(baseKey);
  const targetIndex = (((base.rootIndex + semitones) % 12) + 12) % 12;
  return {
    base,
    targetIndex,
    latin: formatKeyLatin(targetIndex, base.isMinor),
    intl: formatKeyIntl(targetIndex, base.isMinor),
  };
}

/**
 * Computes shortest semitone delta (-6 to +6) from baseIndex to desired targetIndex.
 */
export function shortestSemitoneDelta(baseIndex: number, targetIndex: number): number {
  let diff = (((targetIndex - baseIndex) % 12) + 12) % 12;
  if (diff > 6) diff -= 12;
  return diff;
}

const CAMELOT_MAJOR_BY_PC: Record<number, number> = {
  0: 8,  // C  -> 8B
  1: 3,  // C#/Db -> 3B
  2: 10, // D  -> 10B
  3: 5,  // Eb -> 5B
  4: 12, // E  -> 12B
  5: 7,  // F  -> 7B
  6: 2,  // F#/Gb -> 2B
  7: 9,  // G  -> 9B
  8: 4,  // G#/Ab -> 4B
  9: 11, // A  -> 11B
  10: 6, // Bb -> 6B
  11: 1, // B  -> 1B
};

const CAMELOT_MINOR_BY_PC: Record<number, number> = {
  0: 5,  // Cm  -> 5A
  1: 12, // C#m -> 12A
  2: 7,  // Dm  -> 7A
  3: 2,  // Ebm/D#m -> 2A
  4: 9,  // Em  -> 9A
  5: 4,  // Fm  -> 4A
  6: 11, // F#m -> 11A
  7: 6,  // Gm  -> 6A
  8: 1,  // G#m/Abm -> 1A
  9: 8,  // Am  -> 8A
  10: 3, // Bbm -> 3A
  11: 10,// Bm  -> 10A
};

export function toCamelotCode(rawKey?: string): string {
  if (!rawKey || !rawKey.trim()) return '8B';
  const trimmed = rawKey.trim().toUpperCase();
  if (/^(1[0-2]|[1-9])[AB]$/.test(trimmed)) {
    return trimmed;
  }
  const parsed = parseMusicalKey(rawKey);
  const num = parsed.isMinor
    ? CAMELOT_MINOR_BY_PC[parsed.rootIndex]
    : CAMELOT_MAJOR_BY_PC[parsed.rootIndex];
  return `${num ?? 8}${parsed.isMinor ? 'A' : 'B'}`;
}

export function parseCamelotCode(rawKey?: string): {
  num: number;
  letter: 'A' | 'B';
  code: string;
} {
  const code = toCamelotCode(rawKey);
  const letter = code.endsWith('A') ? 'A' : 'B';
  const num = Math.max(1, Math.min(12, parseInt(code, 10) || 8));
  return { num, letter, code };
}

/**
 * Evaluates DJ harmonic mixing compatibility (Camelot wheel / circle of fifths) in [0..1].
 * 1.0 = exact match or relative major/minor, 0.85 = fifth (+/-7 semitones),
 * 0.58 = +/-2 semitone energy boost, 0.25 = neutral, 0.0 = semitone clash.
 */
export function evaluateHarmonicCompatibility(keyA?: string, keyB?: string): number {
  if (!keyA || !keyB) return 0.35;
  const cA = parseCamelotCode(keyA);
  const cB = parseCamelotCode(keyB);

  if (cA.num === cB.num && cA.letter === cB.letter) return 1.0; // Exact Camelot match
  if (cA.num === cB.num && cA.letter !== cB.letter) return 0.96; // Relative major/minor (e.g. 8A <-> 8B)

  const wheelDist = Math.min(
    Math.abs(cA.num - cB.num),
    12 - Math.abs(cA.num - cB.num)
  );
  if (cA.letter === cB.letter && wheelDist === 1) return 0.88; // Adjacent 5th (+1/-1)
  if (cA.letter === cB.letter && wheelDist === 2) return 0.64; // Energy boost (+2/-2)
  if (cA.letter !== cB.letter && wheelDist === 1) return 0.52; // Diagonal relative neighbor
  if (wheelDist >= 5) return 0.12; // Tritone / clash
  return 0.3;
}

export function getHarmonicRelationLabel(
  keyA?: string,
  keyB?: string
): { score: number; label: string; compatible: boolean } {
  if (!keyA || !keyB) {
    return { score: 0.35, label: 'Tonalidad sin confirmar', compatible: true };
  }
  const cA = parseCamelotCode(keyA);
  const cB = parseCamelotCode(keyB);
  const score = evaluateHarmonicCompatibility(keyA, keyB);
  if (cA.code === cB.code) {
    return { score, label: `Armónico Exacto (${cA.code})`, compatible: true };
  }
  if (cA.num === cB.num) {
    return { score, label: `Relativa ${cA.code} ↔ ${cB.code}`, compatible: true };
  }
  const wheelDist = Math.min(Math.abs(cA.num - cB.num), 12 - Math.abs(cA.num - cB.num));
  if (cA.letter === cB.letter && wheelDist === 1) {
    return { score, label: `Quinta ${cA.code} → ${cB.code}`, compatible: true };
  }
  if (score >= 0.52) {
    return { score, label: `Boost Armónico ${cA.code} → ${cB.code}`, compatible: true };
  }
  return {
    score,
    label: `Choque Tonal ${cA.code} → ${cB.code}`,
    compatible: false,
  };
}


