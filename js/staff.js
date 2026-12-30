/**
 * The staff, for those who read one.
 *
 * The dot is the point of this app, and it stays. But a singer who reads music
 * loses something when the notes are reduced to heights: how long each one is,
 * and exactly which one it is. So a staff can be added above the pitch band —
 * the same notes over the same syllables, drawn as notation, with the dots
 * still running underneath.
 *
 * This is not an engraver. Notes sit where their words are, not where their
 * durations would put them; they carry flags, not beams, as vocal music did for
 * centuries; and a note tied across a bar is one note of the nearest value.
 * What it does keep honest is what a reader checks first: clef, key signature,
 * staff position, accidentals that last the bar, note values, rests, barlines.
 *
 * Everything here is arithmetic — positions and glyph choices. The drawing is
 * the stage's, with glyphs from a subset of Bravura (SIL OFL; see
 * assets/notes-OFL.txt), which follows SMuFL: one em is four staff spaces and
 * every glyph's origin is where the standard says it attaches.
 */

import { keyAlterFor } from './musicxml.js';

export const NOTES_FONT = 'Karaoke Notes';

const STEPS = 'CDEFGAB';

export const GLYPH = {
  black: '\uE0A4', half: '\uE0A3', whole: '\uE0A2',
  flagUp: ['', '\uE240', '\uE242', '\uE244'],
  flagDown: ['', '\uE241', '\uE243', '\uE245'],
  dot: '\uE1E7',
  sign: { '-2': '\uE264', '-1': '\uE260', '0': '\uE261', '1': '\uE262', '2': '\uE263' },
  rest: { whole: '\uE4E3', half: '\uE4E4', quarter: '\uE4E5', eighth: '\uE4E6', sixteenth: '\uE4E7' },
};

/** Widths in staff spaces, from the font's own metadata. */
export const WIDTH = {
  head: 1.18, whole: 1.688, clef: 2.7,
  sign: { '-2': 1.644, '-1': 0.904, '0': 0.672, '1': 0.996, '2': 0.988 },
};

/**
 * `line` is the staff position the glyph hangs on, `middle` the diatonic number
 * of the note on the middle line. Positions count half spaces from the middle
 * line, upwards — so the lines are at -4, -2, 0, 2 and 4.
 */
const CLEFS = {
  treble: { glyph: '\uE050', line: -2, middle: 34, shift: 0 },     // B4
  treble8: { glyph: '\uE052', line: -2, middle: 27, shift: 0 },    // B3: a tenor's clef
  bass: { glyph: '\uE062', line: 2, middle: 22, shift: -2 },       // D3
};

/**
 * The clef a part would be handed. A tenor reads treble an octave down, and
 * says so in the part name; anyone else is told apart by where they sing.
 */
export function pickClef(voice) {
  const notes = voice?.notes ?? [];
  const mean = notes.reduce((sum, n) => sum + n.midi, 0) / Math.max(1, notes.length);
  if (/\bt[eé]n/i.test(voice?.label ?? '') && mean < 64) return CLEFS.treble8;
  return mean >= 56 ? CLEFS.treble : CLEFS.bass;
}

/**
 * How a note is written. Scores say; a MIDI file only has key numbers, and its
 * reader spells every black key as a sharp — which in a flat key is the wrong
 * letter, so there the neighbour above is used instead (A♯ in F is B♭).
 */
function spelled(note, respell) {
  if (respell && note.alter === 1 && note.fifths < 0) {
    const up = STEPS.indexOf(note.step) + 1;
    return { step: STEPS[up % 7], alter: -1, octave: note.octave + (up === 7 ? 1 : 0) };
  }
  return note;
}

export function staffPos(note, clef, respell = false) {
  const s = spelled(note, respell);
  return s.octave * 7 + STEPS.indexOf(s.step) - clef.middle;
}

/**
 * The written value nearest to a length in quarter notes. Triplets take the
 * head of the value they are squeezed from; anything odd — a note tied over a
 * bar, a MIDI file played by hand — takes whatever is closest.
 */
export function noteValue(qdur) {
  let best = null;
  for (let level = 0, base = 4; level < 6; level++, base /= 2) {
    for (const [mult, dots] of [[1, 0], [1.5, 1], [1.75, 2], [2 / 3, 0]]) {
      if (mult < 1 && level < 2) continue;      // triplets of quarters and smaller
      const miss = Math.abs(Math.log(Math.max(0.01, qdur) / (base * mult))) + dots * 0.001;
      if (!best || miss < best.miss) best = { miss, level, dots };
    }
  }
  const { level, dots } = best;
  return {
    head: level === 0 ? 'whole' : level === 1 ? 'half' : 'black',
    stem: level > 0,
    flags: Math.max(0, level - 2),
    dots,
  };
}

/** The rest that fills a silence of this many quarter notes, or none. */
export function restFor(gap) {
  if (gap >= 3) return 'whole';
  if (gap >= 1.5) return 'half';
  if (gap >= 0.75) return 'quarter';
  if (gap >= 0.375) return 'eighth';
  if (gap >= 0.2) return 'sixteenth';
  return null;
}

/**
 * Which notes carry an accidental, by the rule a reader assumes: a sign holds
 * for its line or space until the barline, and the key signature returns after
 * it. Without barlines (a MIDI file has none worth trusting) every note that
 * leaves the key says so each time.
 *
 * Returns note index → alteration to print (-2…2), for the notes that need one.
 */
export function accidentals(voice, bars = [], respell = false) {
  const out = new Map();
  let bar = 0;
  let held = new Map();
  for (const note of voice.notes) {
    let crossed = false;
    while (bar < bars.length && bars[bar] <= note.q + 1e-6) { bar++; crossed = true; }
    if (crossed || !bars.length) held = new Map();

    const s = spelled(note, respell);
    const where = s.octave * 7 + STEPS.indexOf(s.step);
    const expected = held.has(where) ? held.get(where) : keyAlterFor(s.step, note.fifths);
    if (s.alter !== expected) {
      out.set(note.index, s.alter);
      held.set(where, s.alter);
    }
  }
  return out;
}

const SHARP_POS = [4, 1, 5, 2, -1, 3, 0];     // F C G D A E B, on a treble staff
const FLAT_POS = [0, 3, -1, 2, -2, 1, -3];    // B E A D G C F

/** The key signature as glyphs at staff positions, left to right. */
export function keySignature(fifths, clef) {
  const n = Math.min(7, Math.abs(fifths || 0));
  const table = fifths > 0 ? SHARP_POS : FLAT_POS;
  return table.slice(0, n).map(pos => ({ alter: fifths > 0 ? 1 : -1, pos: pos + clef.shift }));
}
