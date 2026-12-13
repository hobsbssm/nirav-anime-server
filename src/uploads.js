'use strict';
/*
 * Chunked, resumable uploads — the fix for «فشل الرفع عند 100%».
 *
 * Root cause (2026-12-13): POST /api/admin/upload buffered the WHOLE
 * file in RAM (readBody + Buffer.concat + writeFileSync(buf)). Owner
 * episodes are ~367 MB; Render free has ~512 MB, so the process died /
 * 500'd exactly when the client reached 100% — 7 of 8 files failed.
 *
 * Now: the client sends 8 MB chunks (PUT .../chunk/:index), each
 * streamed straight to disk (memory stays flat regardless of file
 * size), a failed chunk retries alone, and re-init with the same
 * filename+size resumes the same session (only missing chunks are
 * re-sent). Complete assembles by streaming, then moves the file to
 * B2 media storage; if B2 is unreachable the file stays on local disk
 * and the upload still succeeds (never fail at 100% again).
 * The legacy single-POST endpoint also streams to disk now.
 *
 * B2 download-bandwidth fix (2026-12-13): Backblaze's free cap is
 * 1 GB/day of downloads and episodes are ~367 MB, yet cut analysis
 * was re-downloading the file we had JUST uploaded (finalize deleted
 * the local copy, so ffmpeg read through the /media B2 proxy).
 * Now a B2-backed VIDEO keeps its local copy (marked in
 * .analysis-cache/) until cut analysis completes; analyze.js reads
 * the local file and deletes it afterwards (TTL sweep bounds copies
 * whose analysis never runs). Non-videos are still deleted at once,
 * and a local-only file (B2 failed/unconfigured) is NEVER marked,
 * so it can never be swept — it is the only copy.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { Transform, Readable } = require('node:stream');

const DEFAULT_CHUNK = 8 * 1024 * 1024;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

const sanitize = (name) =>
  path.basename(String(name || 'file.bin')).replace(/[^\w.\- ]/g, '_') || 'file.bin';
const storedName = (filename) =>
  `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${sanitize(filename)}`;

// ---- retained-local convention (shared with analyze.js) ----
// A marker file means: "permanent copy is safely in B2; the local
// file at uploadDir/<name> is a disposable cache for cut analysis
// (and, until then, local /media playback)". No marker = local file
// may be the ONLY copy and must never be deleted by analysis/sweep.
const VIDEO_RE = /\.(mp4|mkv|webm|mov|m4v)$/i;
const markerDirFor = (uploadDir) => path.join(uploadDir, '.analysis-cache');
const markerPathFor = (uploadDir, name) =>
  path.join(markerDirFor(uploadDir), path.basename(String(name)) + '.json');
function markB2Backed(uploadDir, name) {
  fs.mkdirSync(markerDirFor(uploadDir), { recursive: true });
  fs.writeFileSync(markerPathFor(uploadDir, name),
    JSON.stringify({ name: path.basename(String(name)), at: Date.now() }));
}
function isB2BackedLocal(uploadDir, name) {
  try { return fs.existsSync(markerPathFor(uploadDir, name)); }
  catch { return false; }
}
/** Delete a retained local copy + its marker. No-op without marker. */
function releaseRetainedLocal(uploadDir, name) {
  if (!isB2BackedLocal(uploadDir, name)) return false;
  fs.rmSync(path.join(uploadDir, path.basename(String(name))), { force: true });
  fs.rmSync(markerPathFor(uploadDir, name), { force: true });
  return true;
}
/** Retained copies on disk: [{name, at}] (at = retain timestamp ms). */
function listRetainedLocal(uploadDir) {
  let files = [];
  try { files = fs.readdirSync(markerDirFor(uploadDir)); } catch { return []; }
  const out = [];
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    try {
      const m = JSON.parse(fs.readFileSync(path.join(markerDirFor(uploadDir), f), 'utf8'));
      if (m && m.name) out.push({ name: m.name, at: Number(m.at) || 0 });
    } catch { /* corrupt marker: leave it, never guess-delete media */ }
  }
  return out;
}

class UploadError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/** Pipe req -> file with a hard byte limit; flat memory. Returns bytes. */
async function streamToFile(req, dest, limit) {
  let size = 0;
  const counter = new Transform({
    transform(chunk, enc, cb) {
      size += chunk.length;
      // Past the limit: keep draining (discard) so the client reliably
      // receives the 413 instead of a reset socket; file removed below.
      if (size > limit) return cb(null, Buffer.alloc(0));
      cb(null, chunk);
    },
  });
  try {
    await pipeline(req, counter, fs.createWriteStream(dest));
  } catch (e) {
    fs.rmSync(dest, { force: true });
    if (e instanceof UploadError) throw e;
    throw new UploadError(400, 'انقطع الاتصال أثناء الرفع');
  }
  if (size > limit) {
    fs.rmSync(dest, { force: true });
    throw new UploadError(413, 'الملف أكبر من حد الرفع في السيرفر');
  }
  return size;
}

function createUploads({ uploadDir, media, maxBytes, mimeFor }) {
  const chunkRoot = path.join(uploadDir, '.chunks');
  fs.mkdirSync(chunkRoot, { recursive: true });
  const sessionDir = (id) => path.join(chunkRoot, id);
  const metaPath = (id) => path.join(sessionDir(id), 'meta.json');
  const chunkPath = (id, i) => path.join(sessionDir(id), `chunk-${i}`);

  function readMeta(id) {
    if (!/^[a-f0-9]{24}$/.test(String(id || ''))) return null;
    try { return JSON.parse(fs.readFileSync(metaPath(id), 'utf8')); }
    catch { return null; }
  }
  function writeMeta(meta) {
    fs.mkdirSync(sessionDir(meta.id), { recursive: true });
    fs.writeFileSync(metaPath(meta.id), JSON.stringify(meta));
  }
  function received(meta) {
    const got = [];
    for (let i = 0; i < meta.totalChunks; i++) {
      try {
        const st = fs.statSync(chunkPath(meta.id, i));
        if (st.size === expectedChunkSize(meta, i)) got.push(i);
      } catch { /* missing */ }
    }
    return got;
  }
  const expectedChunkSize = (meta, i) =>
    Math.min(meta.chunkSize, meta.size - i * meta.chunkSize);
  const statusView = (meta) => {
    const got = received(meta);
    return { uploadId: meta.id, filename: meta.filename, size: meta.size,
      chunkSize: meta.chunkSize, totalChunks: meta.totalChunks,
      received: got,
      receivedBytes: got.reduce((a, i) => a + expectedChunkSize(meta, i), 0),
      complete: !!meta.result, result: meta.result || null };
  };

  function cleanupOld() {
    try {
      for (const id of fs.readdirSync(chunkRoot)) {
        const meta = readMeta(id);
        if (!meta || Date.now() - meta.createdAt > SESSION_TTL_MS)
          fs.rmSync(sessionDir(id), { recursive: true, force: true });
      }
    } catch { /* best effort */ }
  }

  /** Start or resume a session. Same owner+filename+size resumes. */
  function init({ filename, size, chunkSize, ownerId }) {
    size = Number(size);
    if (!filename || !Number.isFinite(size) || size <= 0)
      throw new UploadError(400, 'filename and size required');
    if (size > maxBytes)
      throw new UploadError(413, 'الملف أكبر من حد الرفع في السيرفر');
    cleanupOld();
    for (const id of fs.readdirSync(chunkRoot)) {
      const meta = readMeta(id);
      if (meta && !meta.result && meta.ownerId === ownerId &&
          meta.filename === filename && meta.size === size)
        return statusView(meta);
    }
    const cs = Math.min(16 * 1024 * 1024,
      Math.max(1024 * 1024, parseInt(chunkSize, 10) || DEFAULT_CHUNK));
    const meta = { id: crypto.randomBytes(12).toString('hex'),
      filename, stored: storedName(filename), size, chunkSize: cs,
      totalChunks: Math.ceil(size / cs), ownerId,
      createdAt: Date.now(), result: null };
    writeMeta(meta);
    return statusView(meta);
  }

  function getStatus(id, ownerId) {
    const meta = readMeta(id);
    if (!meta || meta.ownerId !== ownerId) throw new UploadError(404, 'جلسة الرفع غير موجودة');
    return statusView(meta);
  }

  async function writeChunk(req, id, index, ownerId) {
    const meta = readMeta(id);
    if (!meta || meta.ownerId !== ownerId) throw new UploadError(404, 'جلسة الرفع غير موجودة');
    if (meta.result) throw new UploadError(409, 'الرفع اكتمل أصلًا');
    index = parseInt(index, 10);
    if (!Number.isInteger(index) || index < 0 || index >= meta.totalChunks)
      throw new UploadError(400, 'رقم الجزء غير صحيح');
    const expected = expectedChunkSize(meta, index);
    const tmp = chunkPath(id, index) + '.part';
    const got = await streamToFile(req, tmp, expected);
    if (got !== expected) {
      fs.rmSync(tmp, { force: true });
      throw new UploadError(400, `حجم الجزء غير مكتمل (${got}/${expected}) — أعد إرساله`);
    }
    fs.renameSync(tmp, chunkPath(id, index));
    return statusView(meta);
  }

  /**
   * Move a finished local file to B2; local fallback never fails.
   * Videos keep a marked local copy for cut analysis (see header)
   * unless opts.retainForAnalysis === false (e.g. support clips,
   * which are never analyzed).
   */
  async function finalize(localPath, stored, size, opts = {}) {
    if (media && media.configured()) {
      try {
        await media.putFile(localPath, stored, mimeFor ? mimeFor(stored) : undefined);
        if (opts.retainForAnalysis !== false && VIDEO_RE.test(stored)) {
          const dest = path.join(uploadDir, stored);
          if (localPath !== dest) fs.renameSync(localPath, dest);
          markB2Backed(uploadDir, stored);
          return { storage: 'b2', bytes: size, localRetained: true };
        }
        fs.rmSync(localPath, { force: true });
        return { storage: 'b2', bytes: size };
      } catch (e) {
        console.error('[media] B2 move failed, keeping local file:', e.message);
        const dest = path.join(uploadDir, stored);
        if (localPath !== dest) fs.renameSync(localPath, dest);
        return { storage: 'local', bytes: size, mediaError: String(e.message).slice(0, 200) };
      }
    }
    const dest = path.join(uploadDir, stored);
    if (localPath !== dest) fs.renameSync(localPath, dest);
    return { storage: 'local', bytes: size };
  }

  async function complete(id, ownerId, baseUrl) {
    const meta = readMeta(id);
    if (!meta || meta.ownerId !== ownerId) throw new UploadError(404, 'جلسة الرفع غير موجودة');
    if (meta.result) return meta.result; // idempotent
    const got = received(meta);
    if (got.length !== meta.totalChunks) {
      const missing = [];
      for (let i = 0; i < meta.totalChunks; i++) if (!got.includes(i)) missing.push(i);
      throw new UploadError(409,
        `الرفع ناقص: ${missing.length} جزء لم يصل بعد — أكمل الرفع ثم حاول من جديد`);
    }
    // Assemble by streaming chunk files in order — flat memory.
    const assembled = path.join(sessionDir(id), 'assembled.bin');
    const out = fs.createWriteStream(assembled);
    let total = 0;
    try {
      for (let i = 0; i < meta.totalChunks; i++) {
        for await (const buf of fs.createReadStream(chunkPath(id, i))) {
          total += buf.length;
          if (!out.write(buf)) await new Promise((r) => out.once('drain', r));
        }
      }
      await new Promise((resolve, reject) => {
        out.end((e) => (e ? reject(e) : resolve()));
        out.on('error', reject);
      });
    } catch (e) {
      out.destroy();
      fs.rmSync(assembled, { force: true });
      throw new UploadError(500, 'تعذّر تجميع الملف في السيرفر — حاول من جديد');
    }
    if (total !== meta.size) {
      fs.rmSync(assembled, { force: true });
      throw new UploadError(500, 'حجم الملف المجمّع غير مطابق — حاول من جديد');
    }
    const fin = await finalize(assembled, meta.stored, meta.size);
    const result = { ok: true, file: meta.stored, bytes: meta.size,
      storage: fin.storage, ...(fin.mediaError ? { mediaError: fin.mediaError } : {}),
      ...(fin.localRetained ? { localRetained: true } : {}),
      url: `${baseUrl}/media/${encodeURIComponent(meta.stored)}` };
    meta.result = result;
    writeMeta(meta);
    for (let i = 0; i < meta.totalChunks; i++)
      fs.rmSync(chunkPath(id, i), { force: true });
    return result;
  }

  function abort(id, ownerId) {
    const meta = readMeta(id);
    if (!meta || meta.ownerId !== ownerId) throw new UploadError(404, 'جلسة الرفع غير موجودة');
    fs.rmSync(sessionDir(id), { recursive: true, force: true });
    return { ok: true };
  }

  /** Legacy single-POST upload, streamed to disk (no RAM buffering). */
  async function legacyUpload(req, filename, baseUrl, limitBytes, opts = {}) {
    const stored = storedName(filename);
    const tmp = path.join(uploadDir, stored + '.part');
    const size = await streamToFile(req, tmp,
      limitBytes ? Math.min(limitBytes, maxBytes) : maxBytes);
    const fin = await finalize(tmp, stored, size, opts);
    return { ok: true, file: stored, bytes: size, storage: fin.storage,
      ...(fin.mediaError ? { mediaError: fin.mediaError } : {}),
      ...(fin.localRetained ? { localRetained: true } : {}),
      url: `${baseUrl}/media/${encodeURIComponent(stored)}` };
  }

  return { init, getStatus, writeChunk, complete, abort, legacyUpload };
}

module.exports = { createUploads, UploadError, DEFAULT_CHUNK, VIDEO_RE,
  markB2Backed, isB2BackedLocal, releaseRetainedLocal, listRetainedLocal };
