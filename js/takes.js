/**
 * What a recording session is, as data — kept apart from the camera and the
 * microphone so it can be reasoned about (and tested) without either.
 *
 * A session is one singer, one part, one song, recorded in as many sittings as
 * it takes. Every stretch between pressing record and pressing pause is a
 * *take*: a media file of its own, and the song time at which its first frame
 * was heard. Rewinding and recording again does not edit anything — it makes a
 * new take that starts earlier, and the later take wins wherever the two
 * overlap. That is punch-in recording, and it is what lets a singer pause,
 * go back a phrase and carry on without the app ever cutting a file.
 *
 * A take starts a few seconds before the point it replaces from (the run-up),
 * so the singer has something to come in on. The run-up is in the file but not
 * in the timeline: `punchIn` is where the take starts to count, `songStart` is
 * where its media begins. Whoever composes the takes later gets both, and the
 * run-up is there to crossfade into.
 *
 * Song time is score time, in seconds, the clock the dot runs on — so takes
 * from different singers on different days line up by construction, whatever
 * tempo or key each of them practised at. A take records the rate it was sung
 * at: one second of media is `rate` seconds of score.
 */

export const FORMAT = 'karaoke-session/1';

/** Seconds of song played before the point a continued take counts from. */
export const RUN_UP = 3;

/**
 * Which take is heard when. Later takes win over earlier ones wherever they
 * overlap, from their punch-in to their end. Returns contiguous pieces in song
 * order: `{ take, from, to, mediaAt }`, where `mediaAt` is the position in the
 * take's own file, in seconds, that plays at song time `from`.
 */
export function resolveTimeline(takes) {
  let pieces = [];
  for (const take of takes) {
    const from = take.punchIn;
    const to = take.songEnd;
    if (!(to > from)) continue;
    const kept = [];
    for (const p of pieces) {
      if (p.to <= from || p.from >= to) { kept.push(p); continue; }
      if (p.from < from) kept.push({ ...p, to: from });
      if (p.to > to) kept.push({ ...p, from: to });
    }
    kept.push({ take: take.n, from, to });
    pieces = kept;
  }
  const byN = new Map(takes.map(t => [t.n, t]));
  return pieces
    .sort((a, b) => a.from - b.from)
    .map(p => {
      const take = byN.get(p.take);
      return {
        take: p.take,
        file: take.file,
        from: round(p.from),
        to: round(p.to),
        mediaAt: round((p.from - take.songStart) / (take.rate || 1)),
      };
    });
}

/** Where a take would start counting from if recording began at `songTime`. */
export function plan(songTime, leadIn) {
  const atStart = songTime <= -leadIn + 0.05;
  return {
    punchIn: atStart ? -leadIn : songTime,
    from: atStart ? -leadIn : Math.max(-leadIn, songTime - RUN_UP),
  };
}

/** The file name a take is kept under, from its media type. */
export function takeFile(n, mimeType = '') {
  const ext = /mp4/.test(mimeType) ? 'mp4' : /ogg/.test(mimeType) ? 'ogg' : 'webm';
  return `take-${String(n).padStart(2, '0')}.${ext}`;
}

/** session.json: everything a compositor needs and nothing it does not. */
export function manifest(session) {
  const takes = session.takes.map(t => ({
    n: t.n,
    file: t.file,
    recordedAt: new Date(t.recordedAt).toISOString(),
    songStart: round(t.songStart),
    punchIn: round(t.punchIn),
    songEnd: round(t.songEnd),
    duration: round(t.duration),
    rate: t.rate,
    transpose: t.transpose,
    mimeType: t.mimeType,
  }));
  return {
    format: FORMAT,
    id: session.id,
    createdAt: new Date(session.createdAt).toISOString(),
    singer: session.singer || '',
    part: session.part,
    song: session.song,
    media: session.media,
    latency: session.latency,
    clock: 'Times are song (score) seconds; the song starts at 0 and the count-in is negative. '
      + 'A take\'s media position m plays at song time songStart + m * rate. '
      + 'In the timeline, later takes replace earlier ones from their punchIn; play each '
      + 'piece of `timeline` from `mediaAt` in its file. Starts are measured to a few '
      + 'tens of milliseconds and already allow for the output latency recorded here.',
    takes,
    timeline: resolveTimeline(session.takes),
  };
}

export function slug(text) {
  return String(text || '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

const round = v => Math.round(v * 1000) / 1000;
