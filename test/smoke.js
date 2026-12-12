'use strict';
/* Smoke tests: boots the server on a temp data dir and exercises auth + CRUD + public API. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-test-'));
process.env.DATA_DIR = tmp;
process.env.PORT = '0';
const { server } = require('../src/server');

let base;
let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('PASS', name); }
  else { failed++; console.log('FAIL', name, extra || ''); }
}
async function call(method, p, body, token, raw) {
  const r = await fetch(base + p, {
    method,
    headers: { ...(raw ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : (raw ? body : JSON.stringify(body)),
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}

(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;

  let r = await call('GET', '/api/health');
  check('health + setupRequired', r.status === 200 && r.json.setupRequired === true, r.text);

  r = await call('GET', '/api/admin/dashboard');
  check('dashboard requires auth', r.status === 401);

  r = await call('POST', '/api/admin/setup', { username: 'owner', email: 'owner@example.com', password: 'test-password-123' });
  check('first-run setup creates super admin', r.status === 201, r.text);

  r = await call('POST', '/api/admin/setup', { username: 'x', email: 'x@example.com', password: 'test-password-123' });
  check('setup blocked after first admin', r.status === 409);

  r = await call('POST', '/api/admin/login', { username: 'owner', password: 'wrong-password' });
  check('wrong password rejected', r.status === 401);

  r = await call('POST', '/api/admin/login', { username: 'owner', password: 'test-password-123' });
  check('login ok + token', r.status === 200 && !!r.json.token, r.text);
  const token = r.json.token;

  r = await call('POST', '/api/admin/anime', { title_ar: 'أنمي تجريبي', title_en: 'Test Anime', year: 2026, genres: ['Action'], featured: 1, status: 'ongoing' }, token);
  check('create anime', r.status === 201 && r.json.id > 0, r.text);
  const animeId = r.json.id;

  r = await call('POST', '/api/admin/episodes/bulk', { anime_id: animeId, from: 1, to: 3 }, token);
  check('bulk episodes', r.status === 201 && r.json.created === 3, r.text);

  r = await call('GET', `/api/admin/episodes?anime_id=${animeId}`, undefined, token);
  check('list episodes', r.status === 200 && r.json.items.length === 3, r.text);
  const epId = r.json.items[0].id;

  // upload a tiny file and use it as the episode source (owner file)
  const payload = Buffer.from('fake-video-bytes-'.repeat(100));
  r = await call('POST', '/api/admin/upload?filename=ep1.mp4', payload, token, true);
  check('upload owner file', r.status === 201 && !!r.json.url, r.text);
  const mediaUrl = r.json.url;

  const rangeRes = await fetch(mediaUrl, { headers: { Range: 'bytes=0-9' } });
  check('media range streaming', rangeRes.status === 206 && (await rangeRes.text()).length === 10);

  r = await call('POST', '/api/admin/sources', { episode_id: epId, server_name: 'NIRAV Main', url: mediaUrl, kind: 'direct', quality: '720p' }, token);
  check('create source', r.status === 201, r.text);
  const sourceId = r.json.id;

  r = await call('POST', `/api/admin/sources/${sourceId}/test`, {}, token);
  check('source availability test (real)', r.status === 200 && r.json.ok === true, r.text);

  r = await call('POST', '/api/admin/subtitles', { episode_id: epId, language: 'ar', format: 'vtt', url: mediaUrl }, token);
  check('create subtitle', r.status === 201, r.text);

  r = await call('GET', '/api/public/homepage');
  // Deduped homepage: no empty/repeated rows; the one uploaded anime
  // is pinned in latest and appears exactly once (see test/homepage.js).
  check('public homepage deduped sections', r.status === 200 &&
    r.json.sections.length >= 1 &&
    r.json.sections.every((s) => s.items.length >= 1) &&
    r.json.sections.flatMap((s) => s.items.map((i) => i.id))
      .filter((id) => id === animeId).length === 1 &&
    r.json.sections.some((s) => s.key === 'latest'), r.text.slice(0, 200));

  r = await call('GET', '/api/public/anime?search=Test');
  check('public search finds anime', r.status === 200 && r.json.total === 1, r.text);

  r = await call('GET', `/api/public/anime/${animeId}`);
  check('public details with episodes', r.status === 200 && r.json.episodes.length === 3, r.text);

  r = await call('GET', `/api/public/episodes/${epId}/sources`);
  check('public episode sources', r.status === 200 && r.json.sources.length === 1 && r.json.subtitles.length === 1, r.text);

  r = await call('POST', '/api/public/users/register', { username: 'viewer1', email: 'v@example.com', password: 'viewer-pass-1' });
  check('viewer register', r.status === 201 && !!r.json.token, r.text);
  const userToken = r.json.token;

  r = await call('POST', '/api/public/events', { type: 'stream_start', animeId, episodeId: epId, quality: '720p', device: 'android' }, userToken);
  check('record stream event', r.status === 201, r.text);

  r = await call('GET', '/api/admin/dashboard', undefined, token);
  check('dashboard real stats', r.status === 200 && r.json.totalAnime === 1 && r.json.totalStreams === 1 && r.json.totalUsers === 1, r.text);

  r = await call('POST', '/api/admin/staff', { username: 'mod1', email: 'mod@example.com', password: 'mod-password-1', role: 'moderator' }, token);
  check('create staff (super admin)', r.status === 201, r.text);

  r = await call('POST', '/api/admin/login', { username: 'mod1', password: 'mod-password-1' });
  const modToken = r.json.token;
  check('staff login + mustChangePassword', r.status === 200 && r.json.admin.mustChangePassword === true, r.text);

  r = await call('GET', '/api/admin/users', undefined, modToken);
  check('forced password change enforced before API use', r.status === 403 && r.json.error === 'must_change_password', r.text);

  r = await call('POST', '/api/admin/change-password',
    { currentPassword: 'mod-password-1', newPassword: 'mod-password-2' }, modToken);
  check('staff changes temp password', r.status === 200, r.text);
  r = await call('POST', '/api/admin/login', { username: 'mod1', password: 'mod-password-2' });
  const modToken2 = r.json.token;

  r = await call('POST', '/api/admin/anime', { title_en: 'Nope' }, modToken2);
  check('RBAC: moderator cannot create anime', r.status === 403, r.text);

  r = await call('GET', '/api/admin/users', undefined, modToken2);
  check('RBAC: moderator can list users', r.status === 200 && r.json.items.length === 1, r.text);

  r = await call('GET', '/api/admin/audit', undefined, token);
  check('audit log recorded', r.status === 200 && r.json.items.length >= 5, r.text.slice(0, 200));

  r = await call('PUT', '/api/admin/settings', { app_name: 'NIRAV Anime', downloads_enabled: '1' }, token);
  check('settings update', r.status === 200, r.text);

  r = await call('DELETE', `/api/admin/anime/${animeId}`, undefined, token);
  check('soft delete anime', r.status === 200, r.text);
  r = await call('GET', '/api/public/anime');
  check('deleted anime hidden publicly', r.json.total === 0, r.text);
  r = await call('POST', `/api/admin/anime/${animeId}/restore`, {}, token);
  check('restore anime', r.status === 200, r.text);

  console.log(`\n${passed} passed, ${failed} failed`);
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
