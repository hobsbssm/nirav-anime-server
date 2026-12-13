'use strict';
/* AI content-protection pipeline («قسم القص والحجب»): pure segment
   logic, Gemini reply parsing, full pipeline with mocked ffmpeg +
   Gemini (injectable deps), refusal-splitting, quota failure keeping
   partial segments, no_key / no_ffmpeg states, re-analysis keeping
   reviewed segments, and a real-ffmpeg extraction when available. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const analyze = require('../src/analyze');
const uploads = require('../src/uploads');

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('PASS', name); }
  else { failed++; console.log('FAIL', name, extra || ''); }
}
const now = () => new Date().toISOString();

// ---------- pure logic ----------
{
  const segs = analyze.buildSegments([
    { t: 100, confidence: 0.9, reason: 'a' },
    { t: 102, confidence: 0.95, reason: 'b' },
    { t: 106, confidence: 0.7, reason: 'a' },   // gap 4 -> same scene
    { t: 200, confidence: 0.6, reason: 'c' },   // separate scene
  ], { durationSec: 300 });
  check('buildSegments groups close samples, pads half-step',
    segs.length === 2 && segs[0].startSec === 99 && segs[0].endSec === 107 &&
    segs[0].confidence === 0.95 && segs[0].frameCount === 3 &&
    segs[1].startSec === 199 && segs[1].endSec === 201, JSON.stringify(segs));

  const capped = analyze.buildSegments([{ t: 298, confidence: 1 }], { durationSec: 299 });
  check('buildSegments caps at duration', capped[0].endSec === 299);

  const refined = analyze.refineBoundaries(
    { startSec: 99, endSec: 107, confidence: 0.9 },
    [{ t: 96, flagged: false }, { t: 96.5, flagged: false },
     { t: 97, flagged: true }, { t: 97.5, flagged: true }],
    [{ t: 104, flagged: true }, { t: 104.5, flagged: true },
     { t: 105, flagged: false }, { t: 105.5, flagged: false }]);
  check('refineBoundaries tightens in/out to 0.5s grid',
    refined.startSec === 96.75 && refined.endSec === 104.75, JSON.stringify(refined));

  const kept = analyze.refineBoundaries(
    { startSec: 99, endSec: 107, confidence: 0.9 },
    [{ t: 96, flagged: false }], [{ t: 104, flagged: false }]);
  check('refineBoundaries keeps coarse bounds when window is clean',
    kept.startSec === 99 && kept.endSec === 107);

  const merged = analyze.mergeSegments([
    { startSec: 10, endSec: 20, confidence: 0.7, frameCount: 2 },
    { startSec: 20.5, endSec: 30, confidence: 0.9, frameCount: 3 },
    { startSec: 100, endSec: 110, confidence: 0.8, frameCount: 1 }]);
  check('mergeSegments merges touching, keeps separate',
    merged.length === 2 && merged[0].endSec === 30 &&
    merged[0].confidence === 0.9 && merged[0].frameCount === 5);

  const parsed = analyze.parseFlaggedJson(
    '```json\n{"flagged":[{"t":101,"confidence":0.9,"reason":"x"},' +
    '{"t":999,"confidence":0.9},{"t":"bad"}]}\n```', [100, 102, 104]);
  check('parseFlaggedJson snaps to frame times, drops unmatched',
    parsed.length === 1 && parsed[0].t === 100, JSON.stringify(parsed));
  check('parseFlaggedJson rejects garbage',
    analyze.parseFlaggedJson('no json here', [0]) === null);
  check('mediaNameFromUrl',
    analyze.mediaNameFromUrl('https://x.onrender.com/media/123-ep%201.mp4') === '123-ep 1.mp4' &&
    analyze.mediaNameFromUrl('https://drive.google.com/file') === null);
}

// ---------- pipeline with mocks ----------
function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON;');
  db.exec(`
  CREATE TABLE anime(id INTEGER PRIMARY KEY, title_ar TEXT, title_en TEXT, poster_url TEXT);
  CREATE TABLE episodes(id INTEGER PRIMARY KEY, anime_id INTEGER, number REAL,
    title TEXT, state TEXT DEFAULT 'published', is_flagged INTEGER DEFAULT 0,
    updated_at TEXT);
  CREATE TABLE sources(id INTEGER PRIMARY KEY, episode_id INTEGER, url TEXT,
    enabled INTEGER DEFAULT 1, priority INTEGER DEFAULT 0);
  CREATE TABLE episode_skip_segments(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    episode_id INTEGER NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
    start_sec REAL NOT NULL, end_sec REAL NOT NULL,
    type TEXT NOT NULL DEFAULT 'adult', label TEXT, created_at TEXT NOT NULL);
  INSERT INTO anime VALUES(1,'أنمي','Show',NULL);
  INSERT INTO episodes(id,anime_id,number,title,updated_at) VALUES(1,1,1,'الحلقة 1','${now()}');
  INSERT INTO sources(episode_id,url) VALUES(1,'https://srv/media/ep1.mp4');`);
  return db;
}
function makeAnalyzer(db, deps) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-analyze-'));
  return analyze.createAnalyze({
    db, now, audit: () => {}, send: () => {}, err: () => {},
    readJson: async () => ({}), requirePerm: () => null,
    uploadDir: tmp, dataDir: tmp, publicBaseUrl: 'https://srv',
  }, { env: { ANALYSIS_WORKER: 'off', GEMINI_API_KEY: 'test-key' },
       retryMs: 0, ...deps });
}
// Mock extraction: coarse 0..238 step 2; dense windows step 0.5.
// Scene truth: explicit from 100.3s to 111.7s, plus a doubtful frame
// at t=200 (low confidence -> pending_review).
const mockExtract = async (input, opts) => {
  const step = opts.stepSec || 2;
  const start = opts.startSec || 0;
  const length = opts.lengthSec || 240;
  const frames = [];
  for (let t = start; t < start + length; t += step)
    frames.push({ t: Math.round(t * 100) / 100, jpeg: Buffer.from('jpeg') });
  return { frames, cleanup: () => {} };
};
const mockClassify = async (frames) => frames
  .filter((f) => (f.t >= 100.3 && f.t <= 111.7) || f.t === 200)
  .map((f) => ({ t: f.t, confidence: f.t === 200 ? 0.55 : 0.93, reason: 'explicit' }));

(async () => {
  // full pipeline: coarse -> segments -> refinement -> storage
  {
    const db = freshDb();
    const az = makeAnalyzer(db, { extractImpl: mockExtract,
      classifyImpl: mockClassify, probeImpl: async () => 240 });
    const row = await az.analyzeEpisode(1);
    check('pipeline done', row.status === 'done', JSON.stringify(row));
    check('pipeline frame counts', row.frames_total === 120 && row.frames_flagged === 6,
      JSON.stringify(row));
    const segs = db.prepare('SELECT * FROM episode_skip_segments ORDER BY start_sec').all();
    check('two segments stored source=ai', segs.length === 2 &&
      segs.every((s) => s.source === 'ai'), JSON.stringify(segs));
    check('refined bounds tighten around 100.3-111.7 scene',
      segs[0].start_sec >= 99.5 && segs[0].start_sec <= 100.5 &&
      segs[0].end_sec >= 111.5 && segs[0].end_sec <= 112.5, JSON.stringify(segs[0]));
    check('high confidence auto-approved (applies immediately)',
      segs[0].status === 'approved' && segs[0].confidence === 0.93);
    check('low confidence pending_review (not sent to viewers)',
      segs[1].status === 'pending_review');
    const ep = db.prepare('SELECT is_flagged, state FROM episodes WHERE id=1').get();
    check('episode flagged for auto-skip, still published (never blocked)',
      ep.is_flagged === 1 && ep.state === 'published');

    // re-analysis keeps owner-reviewed segments, replaces unreviewed
    db.prepare("UPDATE episode_skip_segments SET reviewed=1, start_sec=98 WHERE id=?")
      .run(segs[0].id);
    await az.analyzeEpisode(1);
    const after = db.prepare('SELECT * FROM episode_skip_segments ORDER BY start_sec').all();
    check('re-analysis keeps reviewed segment, no duplicate overlap',
      after.length === 2 && after[0].start_sec === 98 &&
      after[0].reviewed === 1, JSON.stringify(after));
  }

  // clean episode: no segments, no flag, done
  {
    const db = freshDb();
    const az = makeAnalyzer(db, { extractImpl: mockExtract,
      classifyImpl: async () => [], probeImpl: async () => 240 });
    const row = await az.analyzeEpisode(1);
    const ep = db.prepare('SELECT is_flagged FROM episodes WHERE id=1').get();
    check('clean episode: done, zero segments, not flagged',
      row.status === 'done' && row.segments_found === 0 && ep.is_flagged === 0);
  }

  // no Gemini key -> no_key, episode untouched
  {
    const db = freshDb();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-analyze-'));
    const az = analyze.createAnalyze({
      db, now, audit: () => {}, send: () => {}, err: () => {},
      readJson: async () => ({}), requirePerm: () => null,
      uploadDir: tmp, dataDir: tmp, publicBaseUrl: '',
    }, { env: { ANALYSIS_WORKER: 'off' }, retryMs: 0 });
    const row = await az.analyzeEpisode(1);
    check('no key -> no_key status', row.status === 'no_key', JSON.stringify(row));
  }

  // no ffmpeg (and auto-fetch disabled) -> no_ffmpeg
  {
    const db = freshDb();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-analyze-'));
    const az = analyze.createAnalyze({
      db, now, audit: () => {}, send: () => {}, err: () => {},
      readJson: async () => ({}), requirePerm: () => null,
      uploadDir: tmp, dataDir: tmp, publicBaseUrl: 'https://srv',
    }, { env: { ANALYSIS_WORKER: 'off', GEMINI_API_KEY: 'k',
        FFMPEG_PATH: '/nonexistent/ffmpeg', ANALYSIS_NO_AUTO_FETCH: '1' },
      retryMs: 0, ffmpegPath: '' });
    const row = await az.analyzeEpisode(1);
    check('no ffmpeg -> no_ffmpeg status', row.status === 'no_ffmpeg',
      JSON.stringify(row));
  }

  // Gemini refusal: batch splits until the refused frame is isolated
  {
    const db = freshDb();
    const az = makeAnalyzer(db, { probeImpl: async () => 240,
      extractImpl: mockExtract,
      classifyImpl: null, // use real classify path with mocked fetch
      fetchImpl: async (url, opts) => {
        const body = JSON.parse(opts.body);
        const labels = body.contents[0].parts
          .filter((p) => p.text && p.text.startsWith('t='))
          .map((p) => Number(p.text.slice(2)));
        if (labels.includes(100)) {
          // Gemini refuses any batch containing the explicit frame
          return { ok: true, json: async () => ({
            promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }) };
        }
        return { ok: true, json: async () => ({ candidates: [{ content: {
          parts: [{ text: '{"flagged":[]}' }] } }] }) };
      } });
    const row = await az.analyzeEpisode(1);
    const segs = db.prepare('SELECT * FROM episode_skip_segments').all();
    check('refused frame isolated + flagged for review, analysis done',
      row.status === 'done' && segs.length === 1 &&
      segs[0].status === 'pending_review' &&
      segs[0].start_sec <= 100 && segs[0].end_sec >= 100,
      JSON.stringify({ row, segs }));
  }

  // Gemini quota 429 on every batch -> failed, no crash, no segments
  {
    const db = freshDb();
    const az = makeAnalyzer(db, { probeImpl: async () => 240,
      extractImpl: mockExtract,
      fetchImpl: async () => ({ ok: false, status: 429,
        json: async () => ({ error: { message: 'quota' } }) }) });
    const row = await az.analyzeEpisode(1);
    check('quota exhausted -> failed with honest error',
      row.status === 'failed' && /429|جزئي/.test(row.error || ''),
      JSON.stringify(row));
  }

  // upload-pending -> source link queues analysis
  {
    const db = freshDb();
    db.prepare('DELETE FROM sources').run();
    const az = makeAnalyzer(db, { extractImpl: mockExtract,
      classifyImpl: mockClassify, probeImpl: async () => 240 });
    az.noteUploadedMedia('ep1.mp4', 'https://srv/media/ep1.mp4');
    let pending = db.prepare('SELECT COUNT(*) c FROM analysis_pending_media').get().c;
    check('upload complete records pending media', pending === 1);
    db.prepare("INSERT INTO sources(episode_id,url) VALUES(1,'https://srv/media/ep1.mp4')").run();
    az.onSourceLinked({ episode_id: 1, url: 'https://srv/media/ep1.mp4' });
    pending = db.prepare('SELECT COUNT(*) c FROM analysis_pending_media').get().c;
    const row = db.prepare('SELECT status FROM episode_analysis WHERE episode_id=1').get();
    check('source link clears pending + queues analysis',
      pending === 0 && row && row.status === 'queued', JSON.stringify(row));
  }

  // B2 bandwidth fix: retained local copy is read (never the /media
  // proxy) and removed after a completed analysis; an unmarked
  // local-only file (sole copy) survives; failure keeps the copy
  // for a local retry; the TTL sweep bounds copies never analyzed.
  {
    const mk = (db, tmp, deps) => analyze.createAnalyze({
      db, now, audit: () => {}, send: () => {}, err: () => {},
      readJson: async () => ({}), requirePerm: () => null,
      uploadDir: tmp, dataDir: tmp, publicBaseUrl: 'https://srv',
    }, { env: { ANALYSIS_WORKER: 'off', GEMINI_API_KEY: 'test-key' },
         retryMs: 0, probeImpl: async () => 240, ...deps });

    // marked (B2-backed) retained copy -> local read + deleted on done
    {
      const db = freshDb();
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-retain-'));
      const local = path.join(tmp, 'ep1.mp4');
      fs.writeFileSync(local, Buffer.alloc(1024, 7));
      uploads.markB2Backed(tmp, 'ep1.mp4');
      const inputs = [];
      const az = mk(db, tmp, {
        extractImpl: async (input, opts) => {
          inputs.push(input); return mockExtract(input, opts);
        },
        classifyImpl: mockClassify });
      const row = await az.analyzeEpisode(1);
      check('retained copy: analysis reads local file, never /media proxy',
        row.status === 'done' && inputs.length > 0 &&
        inputs.every((i) => i === local), JSON.stringify(inputs));
      check('retained copy: local file + marker removed after analysis',
        !fs.existsSync(local) && !uploads.isB2BackedLocal(tmp, 'ep1.mp4'));
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    // unmarked local-only file -> sole copy, never deleted
    {
      const db = freshDb();
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-retain-'));
      const local = path.join(tmp, 'ep1.mp4');
      fs.writeFileSync(local, Buffer.alloc(1024, 7));
      const az = mk(db, tmp, { extractImpl: mockExtract,
        classifyImpl: mockClassify });
      const row = await az.analyzeEpisode(1);
      check('local-only copy survives completed analysis (sole copy)',
        row.status === 'done' && fs.existsSync(local));
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    // failed analysis -> retained copy kept for a local retry
    {
      const db = freshDb();
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-retain-'));
      const local = path.join(tmp, 'ep1.mp4');
      fs.writeFileSync(local, Buffer.alloc(1024, 7));
      uploads.markB2Backed(tmp, 'ep1.mp4');
      const az = mk(db, tmp, { extractImpl: mockExtract,
        classifyImpl: async () => {
          const e = new Error('Gemini HTTP 429'); e.status = 429; throw e;
        } });
      const row = await az.analyzeEpisode(1);
      check('failed analysis keeps retained copy for retry',
        row.status === 'failed' && fs.existsSync(local) &&
        uploads.isB2BackedLocal(tmp, 'ep1.mp4'), JSON.stringify(row));
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    // TTL sweep: fresh copy kept, stale copy removed, unmarked kept
    {
      const db = freshDb();
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-retain-'));
      fs.writeFileSync(path.join(tmp, 'ep1.mp4'), Buffer.alloc(64, 1));
      uploads.markB2Backed(tmp, 'ep1.mp4');
      fs.writeFileSync(path.join(tmp, 'only.mp4'), Buffer.alloc(64, 2));
      const az = mk(db, tmp, { extractImpl: mockExtract,
        classifyImpl: mockClassify });
      check('sweep keeps fresh retained copy',
        az.sweepRetainedLocal(Date.now()) === 0 &&
        fs.existsSync(path.join(tmp, 'ep1.mp4')));
      check('sweep removes stale retained copy, never unmarked files',
        az.sweepRetainedLocal(Date.now() + 49 * 60 * 60 * 1000) === 1 &&
        !fs.existsSync(path.join(tmp, 'ep1.mp4')) &&
        fs.existsSync(path.join(tmp, 'only.mp4')));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // real ffmpeg extraction (skipped where ffmpeg is absent)
  let hasFfmpeg = true;
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); }
  catch { hasFfmpeg = false; }
  if (hasFfmpeg) {
    const db = freshDb();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-analyze-real-'));
    const video = path.join(tmp, 'ep1.mp4');
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=9:size=320x180:rate=10',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', video]);
    const az = analyze.createAnalyze({
      db, now, audit: () => {}, send: () => {}, err: () => {},
      readJson: async () => ({}), requirePerm: () => null,
      uploadDir: tmp, dataDir: tmp, publicBaseUrl: '',
    }, { env: { ANALYSIS_WORKER: 'off', GEMINI_API_KEY: 'k' }, retryMs: 0,
      classifyImpl: async (frames) =>
        frames.filter((f) => f.t === 4)
          .map((f) => ({ t: f.t, confidence: 0.9, reason: 'mock' })) });
    const row = await az.analyzeEpisode(1);
    const segs = db.prepare('SELECT * FROM episode_skip_segments').all();
    check('real ffmpeg: frames extracted from local media, segment stored',
      row.status === 'done' && row.frames_total >= 4 && segs.length === 1 &&
      segs[0].start_sec <= 4 && segs[0].end_sec >= 4,
      JSON.stringify({ row, segs }));
    fs.rmSync(tmp, { recursive: true, force: true });
  } else console.log('SKIP real ffmpeg (not installed)');

  console.log(`\nanalyze: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
