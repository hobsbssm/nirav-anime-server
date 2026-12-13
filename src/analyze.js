'use strict';
/*
 * NIRAV Anime — AI content-protection pipeline («قسم القص والحجب»).
 *
 * Owner redesign (2026-12-13): an episode is NEVER blocked whole.
 * Before/while it is published, AI scans the video and cuts ONLY the
 * sexual/immoral scenes: flagged moments become episode_skip_segments
 * and the viewer auto-skips them during playback. Publish/playback is
 * never held up by analysis — segments simply apply when ready.
 *
 * Pipeline (background, one episode at a time — Render free is small):
 *   1. ffmpeg samples one 320px JPEG every 2 s.
 *   2. Frames go to Gemini vision in batches (timestamps attached)
 *      with a conservative prompt: flag ONLY explicit sexual/nudity/
 *      immoral scenes — kissing, romance, swimwear, violence, blood
 *      are NOT flagged.
 *   3. Flagged samples are grouped into segments, then a refinement
 *      pass re-samples at 0.5 s around each boundary to tighten the
 *      in/out points.
 *   4. Segments are stored source='ai' with confidence. High
 *      confidence (>= 0.8) applies immediately (status 'approved');
 *      lower confidence waits for the owner in «قسم القص والحجب»
 *      (status 'pending_review', not sent to viewers yet).
 *
 * Honest limits:
 *   - Sampling granularity: a scene shorter than the 2 s sample step
 *     can slip between frames; boundaries are accurate to ~0.5 s
 *     after refinement, not frame-exact.
 *   - ffmpeg is NOT in Render's Node runtime. render.yaml fetches a
 *     static build at build time; if that did not run, the first
 *     analysis lazily downloads the same static build at runtime
 *     (opt out: ANALYSIS_NO_AUTO_FETCH=1). Without ffmpeg the episode
 *     is marked analysis_status='no_ffmpeg' and still plays normally.
 *   - Gemini free quota: ~18 batch requests per 24-min episode plus
 *     a few refinement requests. A 429 mid-episode keeps the segments
 *     found so far and marks the analysis 'failed' for re-analyze.
 *   - Gemini may refuse to look at explicit frames; a refused batch
 *     is split until the single refused frame is isolated and that
 *     frame is flagged conservatively at low confidence for review.
 *
 * Hooks: upload-complete records the media name as pending; when a
 * source links that media (or any source is attached to an episode),
 * analysis queues automatically. Manual re-analyze via admin API.
 *
 * B2 bandwidth (2026-12-13): uploads keep a marked local copy of a
 * B2-backed video until analysis completes (uploads.js), so ffmpeg
 * reads the local file here — never the /media B2 proxy — whenever
 * that copy exists. On 'done' the retained copy is deleted (the B2
 * object is the permanent one); failed/no_key/no_ffmpeg keep it for
 * a retry, bounded by a TTL sweep so the ephemeral disk can't fill.
 * A local file WITHOUT the B2 marker is the only copy and is never
 * deleted here.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { isB2BackedLocal, releaseRetainedLocal, listRetainedLocal } =
  require('./uploads');

const SAMPLE_SEC = 2;          // coarse sampling step
const REFINE_STEP_SEC = 0.5;   // boundary refinement step
const REFINE_WINDOW_SEC = 6;   // window sampled around each boundary
const MERGE_GAP_SEC = 4;       // flagged samples this close = one scene
const PAD_SEC = 1;             // coarse pad (half a sample each side)
const AUTO_APPROVE_CONFIDENCE = 0.8;
const GEMINI_FALLBACKS = ['gemini-3.5-flash-lite', 'gemini-3.5-flash',
  'gemini-2.5-flash-lite', 'gemini-2.0-flash-lite', 'gemini-2.0-flash'];
const STATIC_FFMPEG_URL =
  'https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz';

const PROMPT = [
  'You are a conservative content-moderation scanner for a family anime platform.',
  'You receive video frames, each preceded by its timestamp label "t=<seconds>".',
  'Flag a frame ONLY if it clearly shows explicit sexual content: nudity of',
  'genitals or female nipples, sexual acts, or explicitly erotic/immoral scenes',
  '(e.g. a character undressing for sex, sexual touching, pornographic posing).',
  'Do NOT flag: kissing, hugging, romance, dating, swimwear/bikinis, shirtless',
  'men, cleavage, short skirts, bath/shower scenes without nudity, violence,',
  'blood, horror, alcohol, smoking, or bad language. When in doubt, do NOT flag.',
  'Reply with JSON only, no markdown:',
  '{"flagged":[{"t":<timestamp seconds>,"confidence":<0..1>,"reason":"<short>"}]}',
  'List every flagged frame with its exact timestamp label. If none, {"flagged":[]}.',
].join('\n');

// ---------- pure logic (unit-tested) ----------

/** Extract the stored media name from a /media/<name> URL, else null. */
function mediaNameFromUrl(url) {
  const m = /\/media\/([^/?#]+)/.exec(String(url || ''));
  return m ? decodeURIComponent(m[1]) : null;
}

/** Group flagged samples [{t,confidence,reason}] into coarse segments. */
function buildSegments(flagged, opts = {}) {
  const mergeGap = opts.mergeGapSec ?? MERGE_GAP_SEC;
  const pad = opts.padSec ?? PAD_SEC;
  const duration = opts.durationSec || null;
  const sorted = [...flagged]
    .filter((f) => Number.isFinite(f.t) && f.t >= 0)
    .sort((a, b) => a.t - b.t);
  const groups = [];
  for (const f of sorted) {
    const g = groups[groups.length - 1];
    if (g && f.t - g.lastT <= mergeGap) {
      g.lastT = f.t;
      g.frames.push(f);
    } else groups.push({ firstT: f.t, lastT: f.t, frames: [f] });
  }
  return groups.map((g) => ({
    startSec: Math.max(0, round2(g.firstT - pad)),
    endSec: round2(duration ? Math.min(duration, g.lastT + pad) : g.lastT + pad),
    confidence: Math.max(...g.frames.map((f) => clamp01(f.confidence ?? 0.5))),
    reason: [...new Set(g.frames.map((f) => f.reason).filter(Boolean))]
      .join('; ').slice(0, 300) || null,
    frameCount: g.frames.length,
  })).filter((s) => s.endSec > s.startSec);
}

/**
 * Tighten one segment with dense verdicts around its boundaries.
 * startVerdicts/endVerdicts: [{t, flagged}] sampled at stepSec inside
 * the refinement windows. First flagged sample in the start window
 * becomes the in-point (minus half a step); last flagged in the end
 * window becomes the out-point (plus half a step). A window with no
 * flagged sample keeps the coarse boundary.
 */
function refineBoundaries(segment, startVerdicts, endVerdicts, opts = {}) {
  const step = opts.stepSec ?? REFINE_STEP_SEC;
  const duration = opts.durationSec || null;
  let { startSec, endSec } = segment;
  const firstFlagged = (startVerdicts || []).filter((v) => v.flagged)
    .sort((a, b) => a.t - b.t)[0];
  if (firstFlagged) startSec = Math.max(0, round2(firstFlagged.t - step / 2));
  const lastFlagged = (endVerdicts || []).filter((v) => v.flagged)
    .sort((a, b) => b.t - a.t)[0];
  if (lastFlagged) endSec = round2(lastFlagged.t + step / 2);
  if (duration) endSec = Math.min(duration, endSec);
  if (endSec <= startSec) return { ...segment }; // never invert a segment
  return { ...segment, startSec, endSec };
}

/** Merge overlapping / nearly-touching segments after refinement. */
function mergeSegments(segments, gapSec = 1) {
  const sorted = [...segments].sort((a, b) => a.startSec - b.startSec);
  const out = [];
  for (const s of sorted) {
    const last = out[out.length - 1];
    if (last && s.startSec - last.endSec <= gapSec) {
      last.endSec = Math.max(last.endSec, s.endSec);
      last.confidence = Math.max(last.confidence, s.confidence);
      last.frameCount = (last.frameCount || 0) + (s.frameCount || 0);
      if (s.reason && !(last.reason || '').includes(s.reason))
        last.reason = [last.reason, s.reason].filter(Boolean).join('; ').slice(0, 300);
    } else out.push({ ...s });
  }
  return out;
}

/** Parse Gemini's JSON reply into validated flagged samples. */
function parseFlaggedJson(text, batchTimes) {
  let data = null;
  const raw = String(text || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '');
  try { data = JSON.parse(raw); } catch {
    const m = /\{[\s\S]*\}/.exec(raw);
    if (m) { try { data = JSON.parse(m[0]); } catch { /* fall through */ } }
  }
  if (!data || !Array.isArray(data.flagged)) return null;
  const out = [];
  for (const f of data.flagged) {
    const t = Number(f && f.t);
    if (!Number.isFinite(t)) continue;
    // Snap to the nearest real frame time in this batch (model may
    // round); drop timestamps that match no frame we sent.
    let best = null;
    for (const bt of batchTimes) if (best === null || Math.abs(bt - t) < Math.abs(best - t)) best = bt;
    if (best === null || Math.abs(best - t) > SAMPLE_SEC) continue;
    out.push({ t: best, confidence: clamp01(Number(f.confidence ?? 0.5)),
      reason: f.reason ? String(f.reason).slice(0, 200) : null });
  }
  return out;
}

const round2 = (n) => Math.round(n * 100) / 100;
const clamp01 = (n) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.5);

// ---------- analyzer ----------

function createAnalyze(ctx, deps = {}) {
  const { db, now, audit, send, err, readJson, requirePerm } = ctx;
  const env = deps.env || process.env;
  const fetchImpl = deps.fetchImpl || fetch;
  const execFileImpl = deps.execFileImpl || execFile;
  const uploadDir = ctx.uploadDir;
  const dataDir = ctx.dataDir || uploadDir;
  const workerEnabled = env.ANALYSIS_WORKER !== 'off';
  const batchFrames = Math.max(4, parseInt(env.ANALYSIS_BATCH_FRAMES || '40', 10) || 40);
  const retryMs = deps.retryMs ?? (parseInt(env.ANALYSIS_RETRY_MS || '15000', 10) || 0);
  const ffmpegTimeoutMs = parseInt(env.ANALYSIS_FFMPEG_TIMEOUT_MS || String(45 * 60 * 1000), 10);
  // Retained local copies whose analysis never completes (no source
  // linked, no key, repeated failure) are swept after this long; the
  // B2 object remains, analysis then falls back to the /media proxy.
  const retainedTtlMs = deps.retainedTtlMs ??
    (parseInt(env.ANALYSIS_LOCAL_TTL_HOURS || '48', 10) || 48) * 60 * 60 * 1000;

  // ---- schema (additive; restored snapshots gain it on boot) ----
  db.exec(`
  CREATE TABLE IF NOT EXISTS episode_analysis(
    episode_id INTEGER PRIMARY KEY REFERENCES episodes(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'queued',
    media_name TEXT, source_url TEXT, model TEXT,
    duration_sec REAL, frames_total INTEGER DEFAULT 0,
    frames_flagged INTEGER DEFAULT 0, segments_found INTEGER DEFAULT 0,
    error TEXT, queued_at TEXT, started_at TEXT, finished_at TEXT,
    updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS analysis_pending_media(
    media_name TEXT PRIMARY KEY, url TEXT, created_at TEXT NOT NULL);`);
  {
    const cols = db.prepare('PRAGMA table_info(episode_skip_segments)').all().map((c) => c.name);
    if (!cols.includes('source'))
      db.exec("ALTER TABLE episode_skip_segments ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'");
    if (!cols.includes('confidence'))
      db.exec('ALTER TABLE episode_skip_segments ADD COLUMN confidence REAL');
    if (!cols.includes('status'))
      db.exec("ALTER TABLE episode_skip_segments ADD COLUMN status TEXT NOT NULL DEFAULT 'approved'");
    if (!cols.includes('reviewed'))
      db.exec('ALTER TABLE episode_skip_segments ADD COLUMN reviewed INTEGER NOT NULL DEFAULT 0');
    if (!cols.includes('updated_at'))
      db.exec('ALTER TABLE episode_skip_segments ADD COLUMN updated_at TEXT');
  }
  // Crash/restart recovery: an interrupted analysis re-queues itself.
  db.prepare("UPDATE episode_analysis SET status='queued', updated_at=? WHERE status='analyzing'")
    .run(now());

  const geminiKey = () => env.GEMINI_API_KEY || '';
  const modelName = () => env.ANALYSIS_MODEL || env.AI_MODEL || 'gemini-3.5-flash-lite';

  // ---- ffmpeg resolution (+ lazy static download) ----
  // null = not probed yet; '' = known missing (tests inject '')
  let ffmpegPath = deps.ffmpegPath !== undefined ? deps.ffmpegPath : null;
  let ffmpegProbe = null;
  function run(cmd, args, opts = {}) {
    return new Promise((resolve, reject) => {
      execFileImpl(cmd, args, { maxBuffer: 64 * 1024 * 1024, ...opts },
        (e, stdout, stderr) => {
          if (e) { e.stdout = stdout; e.stderr = stderr; reject(e); }
          else resolve({ stdout, stderr });
        });
    });
  }
  async function probeFfmpeg(candidate) {
    try { await run(candidate, ['-version'], { timeout: 10000 }); return true; }
    catch { return false; }
  }
  async function resolveFfmpeg() {
    if (ffmpegPath !== null && ffmpegPath !== undefined) return ffmpegPath;
    if (ffmpegProbe) return ffmpegProbe;
    ffmpegProbe = (async () => {
      const candidates = [env.FFMPEG_PATH,
        path.join(__dirname, '..', 'bin', 'ffmpeg'),
        path.join(dataDir, 'bin', 'ffmpeg'),
        'ffmpeg'].filter(Boolean);
      for (const c of candidates) if (await probeFfmpeg(c)) { ffmpegPath = c; return c; }
      ffmpegPath = '';
      return '';
    })();
    return ffmpegProbe;
  }
  let fetchAttempt = null;
  async function ensureFfmpeg() {
    let p = await resolveFfmpeg();
    if (p) return p;
    if (env.ANALYSIS_NO_AUTO_FETCH === '1') return '';
    if (!fetchAttempt) {
      fetchAttempt = (async () => {
        // Render's Node image has no ffmpeg and render.yaml's build
        // step may not have run on a manually-created service: fetch
        // the static build once, into the data dir. Best effort —
        // failure just means status 'no_ffmpeg', playback unaffected.
        const url = env.ANALYSIS_FFMPEG_URL || STATIC_FFMPEG_URL;
        const binDir = path.join(dataDir, 'bin');
        const tarPath = path.join(os.tmpdir(), `nirav-ffmpeg-${process.pid}.tar.xz`);
        try {
          console.log('[analyze] ffmpeg missing, fetching static build…');
          const r = await fetchImpl(url, { signal: AbortSignal.timeout(5 * 60 * 1000) });
          if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
          const { Readable } = require('node:stream');
          const { pipeline } = require('node:stream/promises');
          await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(tarPath));
          fs.mkdirSync(binDir, { recursive: true });
          await run('tar', ['-xJf', tarPath, '-C', binDir,
            '--strip-components=1', '--wildcards', '*/ffmpeg'],
            { timeout: 3 * 60 * 1000 });
          const dest = path.join(binDir, 'ffmpeg');
          fs.chmodSync(dest, 0o755);
          if (await probeFfmpeg(dest)) { ffmpegPath = dest; return dest; }
          throw new Error('downloaded ffmpeg does not run');
        } catch (e) {
          console.error('[analyze] static ffmpeg fetch failed:', e.message);
          return '';
        } finally { fs.rmSync(tarPath, { force: true }); }
      })();
    }
    p = await fetchAttempt;
    return p || '';
  }

  // ---- frame extraction ----
  async function probeDuration(ffmpeg, input) {
    if (deps.probeImpl) return deps.probeImpl(input);
    // ffmpeg -i prints "Duration: HH:MM:SS.xx" to stderr (exit 1).
    try {
      const { stderr } = await run(ffmpeg, ['-hide_banner', '-i', input],
        { timeout: 60000 });
      return parseDuration(stderr);
    } catch (e) { return parseDuration(e.stderr || ''); }
  }
  function parseDuration(text) {
    const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(text || ''));
    return m ? (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]) : null;
  }

  /**
   * Extract frames. opts: {startSec, lengthSec, stepSec}.
   * Returns {frames:[{t,file}], cleanup()} — caller reads JPEGs lazily.
   */
  async function extractFrames(ffmpeg, input, opts = {}) {
    if (deps.extractImpl) return deps.extractImpl(input, opts);
    const step = opts.stepSec || SAMPLE_SEC;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-frames-'));
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
    // Never hang forever on a dead source URL (microseconds).
    if (/^https?:\/\//i.test(input)) args.push('-rw_timeout', '30000000');
    if (opts.startSec) args.push('-ss', String(opts.startSec));
    if (opts.lengthSec) args.push('-t', String(opts.lengthSec));
    args.push('-i', input, '-vf', `fps=1/${step},scale=320:-2`,
      '-q:v', '6', '-f', 'image2', path.join(dir, 'f-%05d.jpg'));
    try {
      await run(ffmpeg, args, { timeout: ffmpegTimeoutMs });
    } catch (e) {
      fs.rmSync(dir, { recursive: true, force: true });
      const tail = String(e.stderr || e.message || '').trim().split('\n').pop();
      throw new Error(`ffmpeg frame extraction failed: ${tail}`.slice(0, 300));
    }
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.jpg')).sort();
    const t0 = opts.startSec || 0;
    return {
      frames: files.map((f, i) => ({ t: round2(t0 + i * step), file: path.join(dir, f) })),
      cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
    };
  }

  // ---- Gemini vision classification ----
  async function callGeminiBatch(frames, model) {
    const parts = [{ text: PROMPT }];
    for (const f of frames) {
      parts.push({ text: `t=${f.t}` });
      parts.push({ inlineData: { mimeType: 'image/jpeg',
        data: (f.jpeg || fs.readFileSync(f.file)).toString('base64') } });
    }
    const payload = {
      contents: [{ role: 'user', parts }],
      generationConfig: { temperature: 0, responseMimeType: 'application/json' },
      // Moderation scanning must be able to LOOK at explicit frames.
      safetySettings: ['HARM_CATEGORY_SEXUALLY_EXPLICIT', 'HARM_CATEGORY_HARASSMENT',
        'HARM_CATEGORY_HATE_SPEECH', 'HARM_CATEGORY_DANGEROUS_CONTENT']
        .map((category) => ({ category, threshold: 'BLOCK_NONE' })),
    };
    const r = await fetchImpl(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey() },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(120000) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = new Error(`Gemini HTTP ${r.status}`);
      e.status = r.status;
      e.detail = JSON.stringify(data).slice(0, 500);
      throw e;
    }
    const cand = data.candidates && data.candidates[0];
    const blocked = (data.promptFeedback && data.promptFeedback.blockReason) ||
      (cand && /SAFETY|PROHIBITED/.test(cand.finishReason || ''));
    if (blocked || !cand) {
      const e = new Error('Gemini refused to classify these frames');
      e.blocked = true;
      throw e;
    }
    const text = ((cand.content && cand.content.parts) || [])
      .filter((p) => p.text).map((p) => p.text).join('');
    const flagged = parseFlaggedJson(text, frames.map((f) => f.t));
    if (!flagged) {
      const e = new Error('Gemini returned unparseable JSON');
      e.parseFailed = true;
      throw e;
    }
    return flagged;
  }

  async function classifyBatch(frames, state) {
    if (deps.classifyImpl) return deps.classifyImpl(frames);
    let model = state.model;
    const tried = new Set();
    for (;;) {
      tried.add(model);
      try {
        const out = await callGeminiBatch(frames, model);
        state.model = model;
        return out;
      } catch (e) {
        const unavailable = e.status === 404 ||
          /no longer available|not found|not supported/i.test(e.detail || '');
        if (!unavailable) throw e;
        const suggested = /models\/([a-z0-9.\-]+)/i.exec(e.detail || '');
        const next = (suggested && !tried.has(suggested[1]) && suggested[1]) ||
          GEMINI_FALLBACKS.find((m) => !tried.has(m));
        if (!next) throw e;
        model = next;
      }
    }
  }

  /**
   * Classify frames in batches. Refused/unparseable batches split in
   * half until isolated; a single refused frame is flagged at low
   * confidence for owner review. Hard failures (quota/network) are
   * collected in state.errors and classification continues.
   */
  async function classifyFrames(frames, state) {
    const flagged = [];
    async function oneBatch(batch) {
      let lastErr = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try { return await classifyBatch(batch, state); }
        catch (e) {
          lastErr = e;
          if (e.blocked || e.parseFailed) break;
          if ((e.status === 429 || e.status >= 500 || !e.status) && attempt < 2) {
            await sleep(retryMs * (attempt + 1));
            continue;
          }
          break;
        }
      }
      if ((lastErr.blocked || lastErr.parseFailed) && batch.length > 1) {
        const mid = Math.ceil(batch.length / 2);
        const a = await oneBatch(batch.slice(0, mid));
        const b = await oneBatch(batch.slice(mid));
        return [...a, ...b];
      }
      if (lastErr.blocked && batch.length === 1) {
        return [{ t: batch[0].t, confidence: 0.6,
          reason: 'رفض الذكاء الاصطناعي تصنيف الإطار — يحتاج مراجعة' }];
      }
      state.errors.push(String(lastErr.message || lastErr).slice(0, 200));
      return [];
    }
    for (let i = 0; i < frames.length; i += batchFrames)
      flagged.push(...await oneBatch(frames.slice(i, i + batchFrames)));
    return flagged;
  }
  const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); });

  // ---- input resolution ----
  function episodeInput(episodeId) {
    const sources = db.prepare(
      'SELECT * FROM sources WHERE episode_id=? AND enabled=1 ORDER BY priority, id')
      .all(episodeId);
    if (!sources.length) return null;
    const rank = (s) => {
      const name = mediaNameFromUrl(s.url);
      if (name && fs.existsSync(path.join(uploadDir, path.basename(name)))) return 0;
      if (name) return 1;
      if (/\.(mp4|mkv|webm|mov|m4v)(\?|$)/i.test(s.url)) return 2;
      return 3;
    };
    const best = [...sources].sort((a, b) => rank(a) - rank(b))[0];
    const name = mediaNameFromUrl(best.url);
    if (name) {
      const local = path.join(uploadDir, path.basename(name));
      // Retained upload copy (or local-only storage): ffmpeg reads
      // the local file, NEVER the /media B2 proxy, while it exists —
      // re-downloading a just-uploaded episode burned the free
      // 1 GB/day B2 download cap.
      if (fs.existsSync(local))
        return { input: local, mediaName: name, sourceUrl: best.url, local: true };
      // Permanent copy is in B2; ffmpeg range-seeks through our own
      // /media proxy (or the stored URL if it is already absolute).
      const base = (ctx.publicBaseUrl || '').replace(/\/$/, '');
      return { input: base ? `${base}/media/${encodeURIComponent(name)}` : best.url,
        mediaName: name, sourceUrl: best.url };
    }
    return { input: best.url, mediaName: null, sourceUrl: best.url };
  }

  // ---- retained local copies (B2 bandwidth fix) ----
  /** True while another episode still needs this media analyzed. */
  function mediaStillNeeded(name, exceptEpisodeId) {
    try {
      return !!db.prepare(`SELECT 1 FROM episode_analysis
        WHERE media_name=? AND status IN ('queued','analyzing')
          AND episode_id<>? LIMIT 1`).get(name, exceptEpisodeId || -1);
    } catch { return false; }
  }
  /**
   * Delete the retained local copy after a completed analysis.
   * Only marked (B2-backed) copies are touched; a local-only file
   * is the sole copy and always survives.
   */
  function releaseAfterAnalysis(resolved, episodeId) {
    if (!resolved || !resolved.local || !resolved.mediaName || !uploadDir) return;
    if (!isB2BackedLocal(uploadDir, resolved.mediaName)) return;
    if (mediaStillNeeded(resolved.mediaName, episodeId)) return;
    if (releaseRetainedLocal(uploadDir, resolved.mediaName))
      console.log('[analyze] local copy removed after analysis:', resolved.mediaName);
  }
  /**
   * Bound retained copies whose analysis never completes: delete
   * marked copies older than the TTL (never one being analyzed or
   * queued). Orphan markers (file already gone) are cleaned too.
   */
  function sweepRetainedLocal(nowMs = Date.now()) {
    if (!uploadDir) return 0;
    let removed = 0;
    for (const { name, at } of listRetainedLocal(uploadDir)) {
      const file = path.join(uploadDir, path.basename(name));
      const orphan = !fs.existsSync(file);
      if (!orphan && nowMs - at < retainedTtlMs) continue;
      if (!orphan && mediaStillNeeded(name, -1)) continue;
      if (releaseRetainedLocal(uploadDir, name)) removed++;
    }
    if (removed) console.log('[analyze] swept', removed, 'retained local copies');
    return removed;
  }

  // ---- queue / worker ----
  let pumping = false;
  function setAnalysis(episodeId, fields) {
    const cols = Object.keys(fields);
    db.prepare(`INSERT INTO episode_analysis(episode_id,${cols.join(',')},updated_at)
      VALUES(?,${cols.map(() => '?').join(',')},?)
      ON CONFLICT(episode_id) DO UPDATE SET
      ${cols.map((c) => `${c}=excluded.${c}`).join(',')}, updated_at=excluded.updated_at`)
      .run(episodeId, ...cols.map((c) => fields[c]), now());
  }
  function queueEpisode(episodeId, opts = {}) {
    const ep = db.prepare('SELECT id FROM episodes WHERE id=?').get(episodeId);
    if (!ep) return null;
    const existing = db.prepare('SELECT * FROM episode_analysis WHERE episode_id=?')
      .get(episodeId);
    if (existing && existing.status === 'analyzing' && !opts.force) return existing;
    if (existing && existing.status === 'done' && !opts.force &&
        opts.inputKey && existing.source_url === opts.inputKey) return existing;
    setAnalysis(episodeId, { status: 'queued', error: null, queued_at: now(),
      ...(opts.mediaName !== undefined ? { media_name: opts.mediaName } : {}),
      ...(opts.inputKey ? { source_url: opts.inputKey } : {}) });
    schedulePump();
    return db.prepare('SELECT * FROM episode_analysis WHERE episode_id=?').get(episodeId);
  }
  function schedulePump() {
    if (!workerEnabled || pumping) return;
    const t = setTimeout(() => { pump().catch((e) =>
      console.error('[analyze] pump failed:', e.message)); }, 50);
    t.unref?.();
  }
  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      for (;;) {
        const next = db.prepare(
          "SELECT episode_id FROM episode_analysis WHERE status='queued' ORDER BY queued_at, episode_id LIMIT 1")
          .get();
        if (!next) break;
        await analyzeEpisode(next.episode_id);
      }
    } finally { pumping = false; }
  }

  async function analyzeEpisode(episodeId) {
    setAnalysis(episodeId, { status: 'analyzing', started_at: now(), error: null });
    let resolved = null;
    const finish = (status, fields = {}) => {
      setAnalysis(episodeId, { status, finished_at: now(), ...fields });
      // Completed analysis frees the retained local copy (B2 holds
      // the permanent object). Failures keep it for a local retry;
      // the TTL sweep bounds it if no retry ever comes.
      if (status === 'done') releaseAfterAnalysis(resolved, episodeId);
      if (ctx.onChanged) try { ctx.onChanged(); } catch { /* snapshot best effort */ }
      return db.prepare('SELECT * FROM episode_analysis WHERE episode_id=?').get(episodeId);
    };
    try {
      if (!geminiKey() && !deps.classifyImpl)
        return finish('no_key', { error: 'GEMINI_API_KEY غير مضبوط في السيرفر' });
      resolved = episodeInput(episodeId);
      if (!resolved)
        return finish('failed', { error: 'الحلقة بدون مصدر فيديو' });
      const ffmpeg = deps.extractImpl ? 'mock' : await ensureFfmpeg();
      if (!ffmpeg)
        return finish('no_ffmpeg', { media_name: resolved.mediaName,
          source_url: resolved.sourceUrl,
          error: 'ffmpeg غير متاح في السيرفر — الحلقة تعمل عادي بدون قص تلقائي' });

      const duration = await probeDuration(ffmpeg, resolved.input);
      const state = { model: modelName(), errors: [] };
      const coarse = await extractFrames(ffmpeg, resolved.input,
        { stepSec: SAMPLE_SEC });
      let flagged;
      try {
        if (!coarse.frames.length)
          return finish('failed', { error: 'ما قدرنا نستخرج إطارات من الفيديو',
            media_name: resolved.mediaName, source_url: resolved.sourceUrl });
        flagged = await classifyFrames(coarse.frames, state);
      } finally { coarse.cleanup(); }

      let segments = buildSegments(flagged, { durationSec: duration });
      // Refinement: dense 0.5 s sampling around each boundary.
      const refined = [];
      for (const seg of segments) {
        const windows = [
          { start: Math.max(0, seg.startSec - REFINE_WINDOW_SEC / 2),
            length: REFINE_WINDOW_SEC },
          { start: Math.max(0, seg.endSec - REFINE_WINDOW_SEC / 2),
            length: REFINE_WINDOW_SEC },
        ];
        const verdicts = [];
        for (const w of windows) {
          const dense = await extractFrames(ffmpeg, resolved.input,
            { startSec: w.start, lengthSec: w.length, stepSec: REFINE_STEP_SEC });
          try {
            const hits = await classifyFrames(dense.frames, state);
            const hitTimes = new Set(hits.map((h) => h.t));
            verdicts.push(dense.frames.map((f) =>
              ({ t: f.t, flagged: hitTimes.has(f.t) })));
          } finally { dense.cleanup(); }
        }
        refined.push(refineBoundaries(seg, verdicts[0], verdicts[1],
          { durationSec: duration }));
      }
      segments = mergeSegments(refined);

      storeSegments(episodeId, segments);
      return finish(state.errors.length ? 'failed' : 'done', {
        media_name: resolved.mediaName, source_url: resolved.sourceUrl,
        model: state.model, duration_sec: duration,
        frames_total: coarse.frames.length, frames_flagged: flagged.length,
        segments_found: segments.length,
        error: state.errors.length
          ? `اكتمل جزئيًا: ${state.errors[0]}`.slice(0, 300) : null });
    } catch (e) {
      console.error('[analyze] episode', episodeId, 'failed:', e.message);
      return finish('failed', { error: String(e.message || e).slice(0, 300) });
    }
  }

  function storeSegments(episodeId, segments) {
    // Re-analysis replaces unreviewed AI segments; manual segments and
    // anything the owner already approved/adjusted are kept, and new
    // segments overlapping a kept one are skipped.
    db.prepare("DELETE FROM episode_skip_segments WHERE episode_id=? AND source='ai' AND reviewed=0")
      .run(episodeId);
    const kept = db.prepare('SELECT * FROM episode_skip_segments WHERE episode_id=?')
      .all(episodeId);
    const ins = db.prepare(`INSERT INTO episode_skip_segments
      (episode_id,start_sec,end_sec,type,label,source,confidence,status,reviewed,created_at,updated_at)
      VALUES(?,?,?,'adult',?,'ai',?,?,0,?,?)`);
    for (const s of segments) {
      const overlapsKept = kept.some((k) =>
        s.startSec < k.end_sec && s.endSec > k.start_sec);
      if (overlapsKept) continue;
      ins.run(episodeId, s.startSec, s.endSec, s.reason, s.confidence,
        s.confidence >= AUTO_APPROVE_CONFIDENCE ? 'approved' : 'pending_review',
        now(), now());
    }
    refreshFlag(episodeId);
  }
  // Flagged means "play with auto-skip". The AI path only sets the
  // flag when an approved segment exists, so analysis can never turn
  // into a whole-episode block.
  function refreshFlag(episodeId) {
    const approved = db.prepare(`SELECT COUNT(*) c FROM episode_skip_segments
      WHERE episode_id=? AND COALESCE(status,'approved')='approved'`).get(episodeId).c;
    if (approved > 0)
      db.prepare('UPDATE episodes SET is_flagged=1, updated_at=? WHERE id=?')
        .run(now(), episodeId);
  }

  // ---- hooks ----
  /** Upload finished: remember the media until a source links it. */
  function noteUploadedMedia(mediaName, url) {
    if (!mediaName) return;
    if (!/\.(mp4|mkv|webm|mov|m4v)$/i.test(mediaName)) return;
    db.prepare(`INSERT INTO analysis_pending_media(media_name,url,created_at)
      VALUES(?,?,?) ON CONFLICT(media_name) DO UPDATE SET url=excluded.url`)
      .run(mediaName, url || null, now());
    const src = db.prepare(
      "SELECT episode_id, url FROM sources WHERE url LIKE ? ORDER BY id DESC LIMIT 1")
      .get(`%/media/${mediaName}`);
    if (src) onSourceLinked({ episode_id: src.episode_id, url: src.url });
  }
  /** A source was attached to an episode: queue its analysis. */
  function onSourceLinked(source) {
    if (!source || !source.episode_id) return;
    const name = mediaNameFromUrl(source.url);
    if (name) db.prepare('DELETE FROM analysis_pending_media WHERE media_name=?').run(name);
    try {
      queueEpisode(source.episode_id, { mediaName: name, inputKey: source.url });
    } catch (e) { console.error('[analyze] queue failed:', e.message); }
  }

  // ---- views ----
  const segmentView = (r) => ({ id: r.id, episodeId: r.episode_id,
    startSec: r.start_sec, endSec: r.end_sec, type: r.type,
    label: r.label || null, source: r.source || 'manual',
    confidence: r.confidence ?? null, status: r.status || 'approved',
    reviewed: !!r.reviewed });
  const analysisView = (r) => (r ? { status: r.status, mediaName: r.media_name,
    model: r.model, durationSec: r.duration_sec, framesTotal: r.frames_total,
    framesFlagged: r.frames_flagged, segmentsFound: r.segments_found,
    error: r.error, queuedAt: r.queued_at, startedAt: r.started_at,
    finishedAt: r.finished_at, updatedAt: r.updated_at } : null);

  async function protectionList() {
    const rows = db.prepare(`
      SELECT e.id episode_id, e.anime_id, e.number, e.title episode_title,
        e.state, e.is_flagged, a.title_ar, a.title_en, a.poster_url,
        (SELECT COUNT(*) FROM sources s WHERE s.episode_id=e.id AND s.enabled=1) source_count,
        an.status an_status
      FROM episodes e JOIN anime a ON a.id=e.anime_id
      LEFT JOIN episode_analysis an ON an.episode_id=e.id
      WHERE an.episode_id IS NOT NULL OR source_count > 0
         OR EXISTS (SELECT 1 FROM episode_skip_segments sg WHERE sg.episode_id=e.id)
      ORDER BY COALESCE(an.updated_at, e.updated_at) DESC, e.id DESC LIMIT 200`).all();
    const items = rows.map((r) => {
      const analysis = db.prepare('SELECT * FROM episode_analysis WHERE episode_id=?')
        .get(r.episode_id);
      const segments = db.prepare(
        'SELECT * FROM episode_skip_segments WHERE episode_id=? ORDER BY start_sec, id')
        .all(r.episode_id).map(segmentView);
      return { episodeId: r.episode_id, animeId: r.anime_id,
        animeTitle: r.title_ar || r.title_en || 'أنمي',
        posterUrl: r.poster_url, episodeNumber: r.number,
        episodeTitle: r.episode_title, state: r.state,
        isFlagged: !!r.is_flagged, hasSource: r.source_count > 0,
        analysis: analysisView(analysis), segments };
    });
    return { ffmpeg: !!(await resolveFfmpeg().catch(() => '')),
      geminiConfigured: !!geminiKey() || !!deps.classifyImpl,
      pendingMedia: db.prepare('SELECT COUNT(*) c FROM analysis_pending_media').get().c,
      items };
  }

  // ---- admin API ----
  async function handleAdmin(req, res, p, q) {
    if (!p.startsWith('/api/admin/protection')) return false;
    const a = requirePerm(req, res, 'episodes');
    if (!a) return true;
    const ip = req.socket.remoteAddress;

    if (p === '/api/admin/protection' && req.method === 'GET') {
      send(res, 200, await protectionList());
      return true;
    }
    let m = /^\/api\/admin\/protection\/episodes\/(\d+)\/analyze$/.exec(p);
    if (m && req.method === 'POST') {
      const ep = db.prepare('SELECT id FROM episodes WHERE id=?').get(m[1]);
      if (!ep) { err(res, 404, 'episode not found'); return true; }
      const row = queueEpisode(ep.id, { force: true });
      audit(a, 'protection.analyze', `episode:${ep.id}`, 'queued', ip);
      send(res, 202, { ok: true, episodeId: ep.id, analysis: analysisView(row) });
      return true;
    }
    m = /^\/api\/admin\/protection\/episodes\/(\d+)\/frame$/.exec(p);
    if (m && req.method === 'GET') {
      const t = Math.max(0, Number(q.t) || 0);
      const resolved = episodeInput(Number(m[1]));
      if (!resolved) { err(res, 404, 'episode has no source'); return true; }
      const ffmpeg = await ensureFfmpeg();
      if (!ffmpeg) { err(res, 503, 'ffmpeg غير متاح في السيرفر'); return true; }
      const cacheDir = path.join(os.tmpdir(), 'nirav-frame-cache');
      fs.mkdirSync(cacheDir, { recursive: true });
      const cacheFile = path.join(cacheDir, `${m[1]}-${Math.round(t * 2)}.jpg`);
      if (!fs.existsSync(cacheFile)) {
        try {
          await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin',
            ...(/^https?:\/\//i.test(resolved.input)
              ? ['-rw_timeout', '30000000'] : []),
            '-ss', String(t), '-i', resolved.input, '-frames:v', '1',
            '-vf', 'scale=320:-2', '-q:v', '6', '-f', 'image2', cacheFile],
            { timeout: 60000 });
        } catch { err(res, 502, 'تعذّر استخراج الإطار'); return true; }
      }
      if (!fs.existsSync(cacheFile)) { err(res, 404, 'frame not found'); return true; }
      res.writeHead(200, { 'Content-Type': 'image/jpeg',
        'Cache-Control': 'private, max-age=3600',
        'Access-Control-Allow-Origin': '*' });
      fs.createReadStream(cacheFile).pipe(res);
      return true;
    }
    m = /^\/api\/admin\/protection\/segments\/(\d+)(\/approve)?$/.exec(p);
    if (m && (req.method === 'PATCH' || req.method === 'POST' || req.method === 'DELETE')) {
      const seg = db.prepare('SELECT * FROM episode_skip_segments WHERE id=?').get(m[1]);
      if (!seg) { err(res, 404, 'segment not found'); return true; }
      if (req.method === 'DELETE' && !m[2]) {
        db.prepare('DELETE FROM episode_skip_segments WHERE id=?').run(seg.id);
        audit(a, 'protection.segment.delete',
          `episode:${seg.episode_id} segment:${seg.id}`, 'ok', ip);
        send(res, 200, { ok: true });
        return true;
      }
      if (req.method === 'POST' && m[2] === '/approve') {
        db.prepare(`UPDATE episode_skip_segments
          SET status='approved', reviewed=1, updated_at=? WHERE id=?`)
          .run(now(), seg.id);
        refreshFlag(seg.episode_id);
        audit(a, 'protection.segment.approve',
          `episode:${seg.episode_id} segment:${seg.id}`, 'ok', ip);
        send(res, 200, segmentView(
          db.prepare('SELECT * FROM episode_skip_segments WHERE id=?').get(seg.id)));
        return true;
      }
      if (req.method === 'PATCH' && !m[2]) {
        const b = await readJson(req);
        const startSec = b.startSec !== undefined ? Number(b.startSec)
          : (b.start_sec !== undefined ? Number(b.start_sec) : seg.start_sec);
        const endSec = b.endSec !== undefined ? Number(b.endSec)
          : (b.end_sec !== undefined ? Number(b.end_sec) : seg.end_sec);
        if (!Number.isFinite(startSec) || !Number.isFinite(endSec) ||
            startSec < 0 || endSec <= startSec || endSec > 86400) {
          err(res, 400, 'require 0 <= startSec < endSec (seconds)');
          return true;
        }
        const status = b.status === undefined ? seg.status : String(b.status);
        if (!['approved', 'pending_review'].includes(status)) {
          err(res, 400, 'status must be approved or pending_review');
          return true;
        }
        const label = b.label === undefined ? seg.label
          : (b.label === null || String(b.label).trim() === ''
            ? null : String(b.label).trim().slice(0, 200));
        db.prepare(`UPDATE episode_skip_segments SET start_sec=?, end_sec=?,
          status=?, label=?, reviewed=1, updated_at=? WHERE id=?`)
          .run(startSec, endSec, status, label, now(), seg.id);
        refreshFlag(seg.episode_id);
        audit(a, 'protection.segment.adjust',
          `episode:${seg.episode_id} segment:${seg.id} ${startSec}-${endSec} ${status}`,
          'ok', ip);
        send(res, 200, segmentView(
          db.prepare('SELECT * FROM episode_skip_segments WHERE id=?').get(seg.id)));
        return true;
      }
    }
    err(res, 404, 'unknown protection route');
    return true;
  }

  function getStatus() {
    const counts = db.prepare(
      'SELECT status, COUNT(*) c FROM episode_analysis GROUP BY status').all();
    return { geminiConfigured: !!geminiKey() || !!deps.classifyImpl,
      ffmpeg: ffmpegPath === null || ffmpegPath === undefined ? null : !!ffmpegPath,
      retainedLocal: uploadDir ? listRetainedLocal(uploadDir).length : 0,
      byStatus: Object.fromEntries(counts.map((r) => [r.status, r.c])) };
  }

  // Warm the ffmpeg probe + resume queued work after a restart.
  resolveFfmpeg().catch(() => {});
  try { sweepRetainedLocal(); } catch { /* best effort */ }
  if (workerEnabled) {
    const sweepTimer = setInterval(() => {
      try { sweepRetainedLocal(); } catch { /* best effort */ }
    }, 60 * 60 * 1000);
    sweepTimer.unref?.();
  }
  schedulePump();

  return { handleAdmin, noteUploadedMedia, onSourceLinked, queueEpisode,
    analyzeEpisode, pump, getStatus, segmentView, analysisView,
    sweepRetainedLocal,
    _internals: { classifyFrames, extractFrames, episodeInput, storeSegments } };
}

module.exports = { createAnalyze, buildSegments, refineBoundaries,
  mergeSegments, parseFlaggedJson, mediaNameFromUrl, PROMPT,
  SAMPLE_SEC, REFINE_STEP_SEC, AUTO_APPROVE_CONFIDENCE };
