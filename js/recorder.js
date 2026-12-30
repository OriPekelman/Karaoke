/**
 * The camera and the microphone, and where their takes are kept.
 *
 * The singer hears the song in headphones and the browser records only them —
 * so the microphone is asked for as it is, with echo cancellation, noise
 * suppression and automatic gain all off. Those are built for calls; on a
 * singing voice they pump, smear and duck the sustained notes, and with
 * headphones on there is no echo for them to cancel.
 *
 * Takes are kept in their own IndexedDB database, not in the score store: that
 * one forgets the least-used songs past a cap, and a recording is not something
 * to forget on anyone's behalf. Each take is written the moment it ends, so a
 * closed tab or a crash loses at most the take in progress.
 */

import { FORMAT, takeFile, manifest, slug } from './takes.js';
import { writeZip } from './zip.js';

const VIDEO_TYPES = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'];
const AUDIO_TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];

function pickType(kind) {
  if (typeof MediaRecorder === 'undefined') return '';
  const list = kind === 'video' ? VIDEO_TYPES : AUDIO_TYPES;
  return list.find(t => MediaRecorder.isTypeSupported?.(t)) ?? '';
}

export const canRecord = () =>
  !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined';

/**
 * One open camera and microphone. `open` asks for them, `begin` and `end`
 * bracket one take. The song clock is not read here: `begin` reports the
 * audio-context time at which the recorder really started, and the caller
 * turns that into song time.
 */
export class Capture {
  constructor(ctx) {
    this.ctx = ctx;
    this.stream = null;
    this.kind = 'video';
    this.mimeType = '';
    this.recorder = null;
    this._analyser = null;
    this._source = null;
    this._level = new Float32Array(1024);
  }

  get open() { return !!this.stream; }
  get recording() { return this.recorder?.state === 'recording'; }

  async start({ kind = 'video', camera = '', mic = '' } = {}) {
    this.stop();
    const audio = {
      echoCancellation: false, noiseSuppression: false, autoGainControl: false,
      channelCount: 1,
      ...(mic ? { deviceId: { exact: mic } } : {}),
    };
    const video = kind === 'video'
      ? { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 },
          ...(camera ? { deviceId: { exact: camera } } : { facingMode: 'user' }) }
      : false;
    this.stream = await navigator.mediaDevices.getUserMedia({ audio, video });
    this.kind = kind;
    this.mimeType = pickType(kind);

    // A level meter, so a muted or wrong microphone shows before the take.
    // It listens only: nothing from here is routed to the speakers.
    try {
      this._source = this.ctx.createMediaStreamSource(this.stream);
      this._analyser = this.ctx.createAnalyser();
      this._analyser.fftSize = 1024;
      this._source.connect(this._analyser);
    } catch { this._analyser = null; }
    return this.stream;
  }

  /** Peak level now, 0..1. */
  level() {
    if (!this._analyser) return 0;
    this._analyser.getFloatTimeDomainData(this._level);
    let peak = 0;
    for (const v of this._level) peak = Math.max(peak, Math.abs(v));
    return Math.min(1, peak);
  }

  /** What this browser has, once permission has been given — before that the labels are blank. */
  async devices() {
    const all = await navigator.mediaDevices.enumerateDevices();
    const inUse = id => this.stream?.getTracks().some(t => t.getSettings().deviceId === id);
    const list = kind => all.filter(d => d.kind === kind)
      .map((d, i) => ({ id: d.deviceId, label: d.label || `${kind === 'videoinput' ? 'camera' : 'microphone'} ${i + 1}`, active: inUse(d.deviceId) }));
    return { cameras: list('videoinput'), mics: list('audioinput') };
  }

  /** Start a take; resolves with the context time at which recording began. */
  begin() {
    if (!this.stream) return Promise.reject(new Error('the camera and microphone are not on'));
    const chunks = [];
    const rec = new MediaRecorder(this.stream, {
      ...(this.mimeType ? { mimeType: this.mimeType } : {}),
      audioBitsPerSecond: 160_000,
      ...(this.kind === 'video' ? { videoBitsPerSecond: 4_000_000 } : {}),
    });
    this.recorder = rec;
    rec.ondataavailable = e => { if (e.data?.size) chunks.push(e.data); };
    this._done = new Promise((resolve, reject) => {
      rec.onstop = () => resolve(new Blob(chunks, { type: rec.mimeType || this.mimeType || chunks[0]?.type || '' }));
      rec.onerror = e => reject(e.error || new Error('recording failed'));
    });
    return new Promise((resolve, reject) => {
      rec.onstart = () => resolve(this.ctx.currentTime);
      try { rec.start(1000); } catch (err) { reject(err); }
    });
  }

  /** End the take; resolves with its media and the context time it ended at. */
  async end() {
    const rec = this.recorder;
    if (!rec) return null;
    this.recorder = null;
    const endedAt = this.ctx.currentTime;
    if (rec.state !== 'inactive') rec.stop();
    const blob = await this._done;
    return { blob, endedAt, mimeType: rec.mimeType || this.mimeType };
  }

  stop() {
    if (this.recorder?.state && this.recorder.state !== 'inactive') {
      try { this.recorder.stop(); } catch {}
    }
    this.recorder = null;
    try { this._source?.disconnect(); } catch {}
    this._source = this._analyser = null;
    this.stream?.getTracks().forEach(t => t.stop());
    this.stream = null;
  }
}

/** The latency the singer's ears are behind the clock by, as the browser reports it. */
export function outputLatency(ctx) {
  const output = Number.isFinite(ctx.outputLatency) ? ctx.outputLatency : 0;
  const base = Number.isFinite(ctx.baseLatency) ? ctx.baseLatency : 0;
  return { output, base, total: output + base };
}

export function newSession({ singer, part, song, kind, mimeType, latency, setup }) {
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  return {
    format: FORMAT, id, createdAt: Date.now(), updatedAt: Date.now(),
    singer, part, song, setup,
    media: { kind, mimeType },
    latency,
    takes: [],
  };
}

export { takeFile };

// ── keeping them ─────────────────────────────────────────────────────

const DB = 'karaoke-recordings';
const SESSIONS = 'sessions';
const TAKES = 'takes';
let opening = null;

function db() {
  if (opening) return opening;
  opening = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains(SESSIONS)) d.createObjectStore(SESSIONS, { keyPath: 'id' });
      if (!d.objectStoreNames.contains(TAKES)) {
        const s = d.createObjectStore(TAKES, { keyPath: 'key' });
        s.createIndex('session', 'session');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }).catch(err => { opening = null; throw err; });
  return opening;
}

function run(stores, mode, fn) {
  return db().then(d => new Promise((resolve, reject) => {
    const tx = d.transaction(stores, mode);
    const out = fn(tx);
    tx.oncomplete = () => resolve(out?.result ?? out);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('could not save — is the disk full?'));
  }));
}

/** Write a take and the session that now includes it, together. */
export function saveTake(session, take, blob) {
  return run([SESSIONS, TAKES], 'readwrite', tx => {
    tx.objectStore(TAKES).put({ key: `${session.id}/${take.n}`, session: session.id, n: take.n, blob });
    tx.objectStore(SESSIONS).put({ ...session, updatedAt: Date.now() });
  });
}

export function saveSession(session) {
  return run([SESSIONS], 'readwrite', tx => { tx.objectStore(SESSIONS).put({ ...session, updatedAt: Date.now() }); });
}

/** Drop a take: the session no longer lists it, and its media goes. */
export function dropTake(session, n) {
  return run([SESSIONS, TAKES], 'readwrite', tx => {
    tx.objectStore(TAKES).delete(`${session.id}/${n}`);
    tx.objectStore(SESSIONS).put({ ...session, updatedAt: Date.now() });
  });
}

export async function listSessions() {
  const all = await run([SESSIONS], 'readonly', tx => tx.objectStore(SESSIONS).getAll());
  return (all ?? []).sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function deleteSession(id) {
  const keys = await run([TAKES], 'readonly', tx => tx.objectStore(TAKES).index('session').getAllKeys(id));
  await run([SESSIONS, TAKES], 'readwrite', tx => {
    for (const k of keys ?? []) tx.objectStore(TAKES).delete(k);
    tx.objectStore(SESSIONS).delete(id);
  });
}

export async function takeBlob(session, n) {
  const row = await run([TAKES], 'readonly', tx => tx.objectStore(TAKES).get(`${session.id}/${n}`));
  return row?.blob ?? null;
}

/**
 * Everything about one session in one file: session.json, which says where
 * each take sits in the song, and the takes themselves, untouched.
 */
export async function exportSession(session) {
  const files = [{ name: 'session.json', data: JSON.stringify(manifest(session), null, 2) }];
  for (const take of session.takes) {
    const blob = await takeBlob(session, take.n);
    if (blob) files.push({ name: take.file, data: blob });
  }
  return {
    blob: await writeZip(files),
    name: `${[slug(session.song?.title) || 'song', slug(session.singer) || 'singer', slug(session.part?.label)]
      .filter(Boolean).join('-')}-${stamp(new Date(session.createdAt))}.zip`,
  };
}

/** 2026-12-29-1430: sortable, and two sessions on one day do not collide. */
function stamp(d) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}
