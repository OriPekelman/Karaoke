/**
 * Kept sessions, played along with the song.
 *
 * A session's takes are laid on the song by the same timeline session.json
 * gives a compositor — later takes win from their punch-in — so what is heard
 * here is what composing them would give, not every take on top of each other.
 *
 * The sound is decoded and scheduled on the audio clock, like the guide tone, so
 * a voice lands where it was sung however the song is paused, sought or slowed.
 * The picture is a muted video element kept near that clock: a frame or two of
 * drift is invisible, a few milliseconds of drift in a voice is not. Where the
 * browser cannot decode a take's sound, the element plays it out loud instead.
 */

import { resolveTimeline } from './takes.js';
import { takeBlob } from './recorder.js';
import { el } from './util.js';

const FADE = 0.015;   // seconds: a piece starts and stops without a click
const DRIFT = 0.25;   // seconds a picture may wander before it is put back

export class Traces {
  constructor(ctx, transport, root) {
    this.ctx = ctx;
    this.transport = transport;
    this.root = root;
    this.list = new Map();     // session id → trace
    this.silent = null;        // a session not to be heard just now (the one being recorded)
    this.onChange = () => {};
    this.bus = ctx.createGain();
    this.bus.gain.value = 0.9;
    this.bus.connect(ctx.destination);
    this._sources = [];
    this._generation = 0;   // bumped by clear(): a slow read for the last song is dropped
  }

  has(id) { return this.list.has(id); }
  get size() { return this.list.size; }

  /** Read a kept session's takes and start hearing it with the song. */
  async add(session) {
    if (this.list.has(session.id)) return this.list.get(session.id);
    const generation = this._generation;
    const timeline = resolveTimeline(session.takes);
    const byN = new Map(session.takes.map(t => [t.n, t]));
    const video = session.media?.kind === 'video';
    const trace = { session, pieces: [], takes: new Map(), gain: this.ctx.createGain(), tile: null, loose: false };
    trace.gain.connect(this.bus);

    for (const n of new Set(timeline.map(p => p.take))) {
      const take = byN.get(n);
      const blob = await takeBlob(session, n);
      if (!take || !blob) continue;
      let buffer = null;
      try { buffer = await this.ctx.decodeAudioData(await blob.arrayBuffer()); } catch { /* the element plays it */ }
      let media = null;
      if (video || !buffer) {
        media = document.createElement(video ? 'video' : 'audio');
        media.src = URL.createObjectURL(blob);
        media.preload = 'auto';
        media.playsInline = true;
        media.muted = !!buffer;
        media.setAttribute('playsinline', '');
        if (!buffer) trace.loose = true;
      }
      trace.takes.set(n, { take, buffer, media });
    }
    trace.pieces = timeline.filter(p => trace.takes.has(p.take));
    if (generation !== this._generation || this.list.has(session.id)) {
      trace.gain.disconnect();
      for (const { media } of trace.takes.values()) if (media) URL.revokeObjectURL(media.src);
      throw new Error('the song changed while its takes were being read');
    }
    if (!trace.pieces.length) {
      trace.gain.disconnect();
      throw new Error('none of its takes could be read');
    }

    trace.tile = this._tile(trace, video);
    this.list.set(session.id, trace);
    if (this.transport.playing) this._schedule(trace);
    this.onChange();
    return trace;
  }

  remove(id) {
    const trace = this.list.get(id);
    if (!trace) return;
    this._stopTrace(trace);
    for (const { media } of trace.takes.values()) {
      if (!media) continue;
      media.pause();
      URL.revokeObjectURL(media.src);
      media.removeAttribute('src');
    }
    trace.tile?.remove();
    trace.gain.disconnect();
    this.list.delete(id);
    this.root.hidden = !this.list.size;
    this.onChange();
  }

  clear() {
    this._generation++;
    for (const id of [...this.list.keys()]) this.remove(id);
  }

  /** The transport has just started: queue every piece from here on. */
  start() {
    this.stop();
    for (const trace of this.list.values()) this._schedule(trace);
  }

  stop() {
    for (const s of this._sources) { try { s.src.stop(); } catch {} s.gain.disconnect(); }
    this._sources = [];
    for (const trace of this.list.values()) {
      for (const { media } of trace.takes.values()) if (media && !media.paused) media.pause();
    }
  }

  /** The playhead or the speed moved: requeue from the new place. */
  resync() { if (this.transport.playing) this.start(); }

  /** Silence one session (or none) — the one being recorded hears nothing of itself. */
  silence(id) {
    this.silent = id || null;
    for (const trace of this.list.values()) {
      trace.gain.gain.value = trace.session.id === this.silent ? 0 : 1;
    }
  }

  _schedule(trace) {
    if (trace.session.id === this.silent) return;
    const { ctx, transport } = this;
    const now = ctx.currentTime + 0.02;
    const T = transport.songAt(now);
    for (const p of trace.pieces) {
      if (p.to <= T + 0.02) continue;
      const { take, buffer } = trace.takes.get(p.take);
      if (!buffer) continue;
      const rate = take.rate || 1;
      const s0 = Math.max(p.from, T);
      const when = Math.max(now, transport.contextTimeFor(s0));
      const offset = p.mediaAt + (s0 - p.from) / rate;
      const length = (p.to - s0) / rate;
      if (offset >= buffer.duration || length <= 0) continue;
      const end = transport.contextTimeFor(p.to);

      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.playbackRate.value = transport.rate / rate;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0, when);
      gain.gain.linearRampToValueAtTime(1, when + FADE);
      if (end - FADE > when + FADE) {
        gain.gain.setValueAtTime(1, end - FADE);
        gain.gain.linearRampToValueAtTime(0, end);
      }
      src.connect(gain).connect(trace.gain);
      src.start(when, Math.max(0, offset), length);
      const entry = { src, gain, trace };
      src.onended = () => {
        gain.disconnect();
        this._sources = this._sources.filter(s => s !== entry);
      };
      this._sources.push(entry);
    }
  }

  _stopTrace(trace) {
    for (const s of this._sources.filter(s => s.trace === trace)) {
      try { s.src.stop(); } catch {}
      s.gain.disconnect();
    }
    this._sources = this._sources.filter(s => s.trace !== trace);
  }

  _tile(trace, video) {
    const { session } = trace;
    const tile = el('figure', video ? 'trace' : 'trace audio');
    for (const { media } of trace.takes.values()) if (media && video) tile.append(media);
    const name = [session.singer, session.part?.label].filter(Boolean).join(' · ') || 'a kept take';
    const cap = el('figcaption', 'label', name);
    const drop = el('button', 'label drop', '×');
    drop.title = `Stop playing ${session.singer || 'this session'} along`;
    drop.setAttribute('aria-label', drop.title);
    drop.addEventListener('click', e => { e.stopPropagation(); this.remove(session.id); });
    cap.append(drop);
    tile.append(cap);
    this.root.append(tile);
    this.root.hidden = false;
    return tile;
  }

  /** Once a frame: keep each picture on the piece that is heard now. */
  frame(t) {
    const playing = this.transport.playing;
    const speed = this.transport.rate;
    for (const trace of this.list.values()) {
      // Between pieces nobody in this session is singing: the tile says so.
      trace.tile?.classList.toggle('idle', !trace.pieces.some(p => t >= p.from && t < p.to));
      for (const [n, { take, media, buffer }] of trace.takes) {
        if (!media) continue;
        const piece = trace.pieces.find(p => p.take === n && t >= p.from && t < p.to);
        if (!piece) {
          media.classList.remove('on');
          if (!media.paused) media.pause();
          continue;
        }
        media.classList.add('on');
        const rate = take.rate || 1;
        const expected = piece.mediaAt + (t - piece.from) / rate;
        if (!buffer) media.muted = trace.session.id === this.silent;
        if (playing) {
          const r = Math.min(4, Math.max(0.25, speed / rate));
          if (Math.abs(media.playbackRate - r) > 1e-3) media.playbackRate = r;
          if (media.paused) {
            media.currentTime = Math.max(0, expected);
            media.play().catch(() => {});
          } else if (!media.seeking && Math.abs(media.currentTime - expected) > DRIFT) {
            media.currentTime = Math.max(0, expected);
          }
        } else {
          if (!media.paused) media.pause();
          if (!media.seeking && Math.abs(media.currentTime - expected) > 0.05) media.currentTime = Math.max(0, expected);
        }
      }
    }
  }
}
