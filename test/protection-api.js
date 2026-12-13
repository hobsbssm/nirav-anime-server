'use strict';
/* Protection admin API («قسم القص والحجب»): queue-on-source-link,
   list, re-analyze, segment approve/adjust/delete, pending segments
   hidden from viewers until approved, RBAC + audit, frame thumbnail,
   health reporting. Worker off + no Gemini key: analysis stays
   queued/no_key and never blocks publish/playback. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-protection-'));
process.env.DATA_DIR = tmp;
process.env.PORT = '0';
process.env.ANALYSIS_WORKER = 'off';
process.env.ANALYSIS_NO_AUTO_FETCH = '1';
delete process.env.GEMINI_API_KEY;
const { server, db } = require('../src/server');

let base, passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('PASS', name); }
  else { failed++; console.log('FAIL', name, extra || ''); }
}
async function call(method, p, body, token) {
  const r = await fetch(base + p, { method,
    headers: { 'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text,
    contentType: r.headers.get('content-type') || '' };
}

(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;

  let r = await call('GET', '/api/health');
  check('health reports analysis status + version 1.2.0',
    r.json.version === '1.2.0' && r.json.analysis &&
    r.json.analysis.geminiConfigured === false, r.text.slice(0, 300));

  await call('POST', '/api/admin/setup',
    { username: 'owner', email: 'o@example.com', password: 'test-password-123' });
  r = await call('POST', '/api/admin/login',
    { username: 'owner', password: 'test-password-123' });
  const token = r.json.token;
  check('admin login', !!token, r.text);

  r = await call('GET', '/api/admin/protection');
  check('protection list requires auth (401)', r.status === 401, r.text);

  r = await call('POST', '/api/admin/anime', { title_en: 'Show' }, token);
  const animeId = r.json.id;
  r = await call('POST', '/api/admin/episodes',
    { anime_id: animeId, number: 1, state: 'published' }, token);
  const epId = r.json.id;

  // Upload a tiny real video (when ffmpeg exists) so the frame
  // endpoint can be exercised; otherwise a dummy media name.
  let mediaUrl = `${base}/media/dummy-ep.mp4`;
  let hasFfmpeg = true;
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); }
  catch { hasFfmpeg = false; }
  if (hasFfmpeg) {
    const video = path.join(tmp, 'tiny.mp4');
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=4:size=320x180:rate=10',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', video]);
    const up = await fetch(`${base}/api/admin/upload?filename=tiny-ep.mp4`, {
      method: 'POST', headers: { Authorization: 'Bearer ' + token },
      body: fs.readFileSync(video) });
    const upJson = await up.json();
    check('legacy upload ok', up.status === 201 && !!upJson.file,
      JSON.stringify(upJson));
    mediaUrl = upJson.url;
    const pending = db.prepare('SELECT COUNT(*) c FROM analysis_pending_media').get().c;
    check('upload complete recorded pending media for analysis', pending === 1);
  }

  r = await call('POST', '/api/admin/sources',
    { episode_id: epId, server_name: 'NIRAV', url: mediaUrl }, token);
  check('source attached', r.status === 201, r.text);

  r = await call('GET', '/api/admin/protection', undefined, token);
  const item = r.json.items.find((i) => i.episodeId === epId);
  check('protection list shows episode + queued analysis + flags',
    r.status === 200 && item && item.analysis &&
    item.analysis.status === 'queued' && item.hasSource === true &&
    r.json.geminiConfigured === false && Array.isArray(item.segments),
    r.text.slice(0, 400));
  if (hasFfmpeg) {
    const pending = db.prepare('SELECT COUNT(*) c FROM analysis_pending_media').get().c;
    check('source link cleared pending media', pending === 0);
  }

  // Episode plays while analysis is queued (never blocked).
  r = await call('GET', `/api/public/episodes/${epId}/sources`);
  check('public sources served while analysis queued',
    r.status === 200 && r.json.sources.length === 1 &&
    r.json.skipSegments.length === 0, r.text.slice(0, 300));

  r = await call('POST', `/api/admin/protection/episodes/${epId}/analyze`, {}, token);
  check('re-analyze queues (202)', r.status === 202 &&
    r.json.analysis.status === 'queued', r.text);
  r = await call('POST', '/api/admin/protection/episodes/99999/analyze', {}, token);
  check('re-analyze unknown episode 404', r.status === 404, r.text);

  // Simulate AI output: one approved + one pending_review segment.
  const ins = db.prepare(`INSERT INTO episode_skip_segments
    (episode_id,start_sec,end_sec,type,label,source,confidence,status,reviewed,created_at)
    VALUES(?,?,?,'adult',?,'ai',?,?,0,?)`);
  const nowIso = new Date().toISOString();
  const approvedId = Number(ins.run(epId, 10, 20, 'explicit', 0.95, 'approved', nowIso).lastInsertRowid);
  const pendingId = Number(ins.run(epId, 30, 40, 'maybe', 0.55, 'pending_review', nowIso).lastInsertRowid);

  r = await call('GET', `/api/public/episodes/${epId}/sources`);
  check('viewers get approved AI segment only, pending hidden',
    r.json.skipSegments.length === 1 &&
    r.json.skipSegments[0].id === approvedId &&
    r.json.skipSegments[0].source === 'ai' &&
    r.json.skipSegments[0].confidence === 0.95, r.text.slice(0, 400));

  r = await call('GET', '/api/admin/protection', undefined, token);
  const item2 = r.json.items.find((i) => i.episodeId === epId);
  check('admin list shows both segments with status/confidence',
    item2.segments.length === 2 &&
    item2.segments.some((s) => s.status === 'pending_review'), r.text.slice(0, 400));

  r = await call('PATCH', `/api/admin/protection/segments/${pendingId}`,
    { startSec: 31.5, endSec: 39 }, token);
  check('PATCH adjusts times + marks reviewed',
    r.status === 200 && r.json.startSec === 31.5 && r.json.endSec === 39 &&
    r.json.reviewed === true, r.text);
  r = await call('PATCH', `/api/admin/protection/segments/${pendingId}`,
    { startSec: 50, endSec: 40 }, token);
  check('PATCH rejects inverted times', r.status === 400, r.text);

  r = await call('POST', `/api/admin/protection/segments/${pendingId}/approve`, {}, token);
  check('approve pending segment', r.status === 200 &&
    r.json.status === 'approved' && r.json.reviewed === true, r.text);
  r = await call('GET', `/api/public/episodes/${epId}/sources`);
  check('approved segment now reaches viewers + episode flagged',
    r.json.skipSegments.length === 2 && r.json.isFlagged === true,
    r.text.slice(0, 300));

  r = await call('DELETE', `/api/admin/protection/segments/${approvedId}`, undefined, token);
  check('delete segment', r.status === 200, r.text);
  r = await call('DELETE', `/api/admin/protection/segments/${approvedId}`, undefined, token);
  check('delete missing segment 404', r.status === 404, r.text);

  if (hasFfmpeg) {
    const fr = await fetch(`${base}/api/admin/protection/episodes/${epId}/frame?t=1`,
      { headers: { Authorization: 'Bearer ' + token } });
    const buf = Buffer.from(await fr.arrayBuffer());
    check('frame thumbnail returns JPEG',
      fr.status === 200 && (fr.headers.get('content-type') || '').includes('image/jpeg') &&
      buf.length > 500 && buf[0] === 0xff && buf[1] === 0xd8,
      `status=${fr.status} bytes=${buf.length}`);
    const fr2 = await fetch(`${base}/api/admin/protection/episodes/${epId}/frame?t=1`);
    check('frame thumbnail requires auth', fr2.status === 401, String(fr2.status));
  }

  // RBAC: analytics_viewer has no 'episodes' permission -> 403
  r = await call('POST', '/api/admin/staff',
    { username: 'viewer1', email: 'v@example.com', role: 'analytics_viewer',
      password: 'temp-password-123' }, token);
  check('staff created', r.status === 201, r.text);
  r = await call('POST', '/api/admin/login',
    { username: 'viewer1', password: 'temp-password-123' });
  let vToken = r.json.token;
  r = await call('POST', '/api/admin/change-password',
    { currentPassword: 'temp-password-123', newPassword: 'new-password-456' }, vToken);
  r = await call('POST', '/api/admin/login',
    { username: 'viewer1', password: 'new-password-456' });
  vToken = r.json.token;
  r = await call('GET', '/api/admin/protection', undefined, vToken);
  check('RBAC: analytics_viewer forbidden from protection (403)',
    r.status === 403, r.text);
  r = await call('POST', `/api/admin/protection/episodes/${epId}/analyze`, {}, vToken);
  check('RBAC: analytics_viewer cannot re-analyze (403)', r.status === 403, r.text);

  r = await call('GET', '/api/admin/audit?action=protection', undefined, token);
  check('audit-logged analyze/adjust/approve/delete',
    r.status === 200 &&
    ['protection.analyze', 'protection.segment.adjust',
     'protection.segment.approve', 'protection.segment.delete']
      .every((a) => r.json.items.some((x) => x.action === a)),
    r.text.slice(0, 400));

  console.log(`\nprotection-api: ${passed} passed, ${failed} failed`);
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
