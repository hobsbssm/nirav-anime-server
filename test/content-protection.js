'use strict';
/* Content protection: episode skip segments (adult/immoral auto-skip) +
   anime is_adult/isAdult flag. Admin CRUD validation, RBAC, audit, and
   public payload inclusion (details / sources / schedule / new-episodes). */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-content-'));
process.env.DATA_DIR = tmp;
process.env.PORT = '0';
const { server } = require('../src/server');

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
  return { status: r.status, json, text };
}

(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;

  await call('POST', '/api/admin/setup',
    { username: 'owner', email: 'o@example.com', password: 'test-password-123' });
  let r = await call('POST', '/api/admin/login',
    { username: 'owner', password: 'test-password-123' });
  const token = r.json.token;
  check('admin login', !!token, r.text);

  // isAdult round-trip on create (camelCase) and update (snake_case)
  r = await call('POST', '/api/admin/anime',
    { title_en: 'Sensitive Show', status: 'ongoing', isAdult: true }, token);
  check('create anime isAdult=true -> is_adult=1 + isAdult=true',
    r.status === 201 && r.json.is_adult === 1 && r.json.isAdult === true, r.text);
  const animeId = r.json.id;

  r = await call('POST', '/api/admin/anime', { title_en: 'Clean Show' }, token);
  check('create anime default isAdult=false',
    r.status === 201 && r.json.is_adult === 0 && r.json.isAdult === false, r.text);
  const cleanId = r.json.id;

  r = await call('PUT', `/api/admin/anime/${cleanId}`, { is_adult: 1 }, token);
  check('update anime is_adult=1', r.status === 200 && r.json.isAdult === true, r.text);
  r = await call('PUT', `/api/admin/anime/${cleanId}`, { isAdult: false }, token);
  check('update anime isAdult=false', r.status === 200 && r.json.is_adult === 0 &&
    r.json.isAdult === false, r.text);

  // episode + source so public feeds include it
  r = await call('POST', '/api/admin/episodes',
    { anime_id: animeId, number: 1, title: 'الحلقة 1', state: 'published',
      release_date: '2026-12-12', isFlagged: true }, token);
  const epId = r.json.id;
  check('create episode isFlagged=true -> is_flagged=1 + isFlagged=true',
    r.status === 201 && epId > 0 && r.json.is_flagged === 1 && r.json.isFlagged === true, r.text);
  r = await call('POST', '/api/admin/episodes',
    { anime_id: animeId, number: 2, title: 'الحلقة 2', state: 'published' }, token);
  check('episode default isFlagged=false',
    r.status === 201 && r.json.is_flagged === 0 && r.json.isFlagged === false, r.text);
  const ep2Id = r.json.id;
  r = await call('PUT', `/api/admin/episodes/${ep2Id}`, { is_flagged: 1 }, token);
  check('update episode is_flagged=1 (flagged, no segments = blocked episode)',
    r.status === 200 && r.json.isFlagged === true, r.text);
  await call('POST', '/api/admin/sources',
    { episode_id: epId, server_name: 'NIRAV', url: 'https://example.com/ep1.mp4' }, token);

  // skip segments: auth + RBAC
  r = await call('GET', `/api/admin/episodes/${epId}/skip-segments`);
  check('skip-segments requires auth', r.status === 401, r.text);
  r = await call('POST', '/api/admin/staff',
    { username: 'mod1', email: 'm@example.com', password: 'mod-password-1', role: 'moderator' }, token);
  r = await call('POST', '/api/admin/login', { username: 'mod1', password: 'mod-password-1' });
  const modToken = r.json.token;
  await call('POST', '/api/admin/change-password',
    { currentPassword: 'mod-password-1', newPassword: 'mod-password-2' }, modToken);
  r = await call('POST', '/api/admin/login', { username: 'mod1', password: 'mod-password-2' });
  r = await call('POST', `/api/admin/episodes/${epId}/skip-segments`,
    { startSec: 10, endSec: 20, type: 'adult' }, r.json.token);
  check('RBAC: moderator (no episodes perm) cannot add segment', r.status === 403, r.text);

  // validation
  for (const [name, body] of [
    ['start<0 rejected', { startSec: -1, endSec: 20, type: 'adult' }],
    ['end<=start rejected', { startSec: 20, endSec: 20, type: 'adult' }],
    ['end<start rejected', { startSec: 30, endSec: 20, type: 'immoral' }],
    ['non-numeric rejected', { startSec: 'abc', endSec: 20, type: 'adult' }],
    ['missing end rejected', { startSec: 10, type: 'adult' }],
    ['bad type rejected', { startSec: 10, endSec: 20, type: 'violence' }],
  ]) {
    r = await call('POST', `/api/admin/episodes/${epId}/skip-segments`, body, token);
    check(name, r.status === 400, r.text);
  }
  r = await call('POST', '/api/admin/episodes/999999/skip-segments',
    { startSec: 1, endSec: 2, type: 'adult' }, token);
  check('unknown episode 404', r.status === 404, r.text);

  // create: camelCase + snake_case, fractional seconds, default type
  r = await call('POST', `/api/admin/episodes/${epId}/skip-segments`,
    { startSec: 754.5, endSec: 780, type: 'adult', label: 'مشهد حساس' }, token);
  check('create segment (camelCase)', r.status === 201 && r.json.id > 0 &&
    r.json.episodeId === epId && r.json.startSec === 754.5 && r.json.endSec === 780 &&
    r.json.type === 'adult' && r.json.label === 'مشهد حساس', r.text);
  const seg1 = r.json.id;
  r = await call('POST', `/api/admin/episodes/${epId}/skip-segments`,
    { start_sec: 60, end_sec: 75, type: 'immoral' }, token);
  check('create segment (snake_case, label null)',
    r.status === 201 && r.json.startSec === 60 && r.json.label === null, r.text);
  const seg2 = r.json.id;
  r = await call('POST', `/api/admin/episodes/${epId}/skip-segments`,
    { startSec: 1200, endSec: 1210 }, token);
  check('type defaults to adult', r.status === 201 && r.json.type === 'adult', r.text);
  const seg3 = r.json.id;

  r = await call('GET', `/api/admin/episodes/${epId}/skip-segments`, undefined, token);
  check('admin list sorted by startSec',
    r.status === 200 && r.json.items.length === 3 &&
    r.json.items.map((x) => x.id).join(',') === [seg2, seg1, seg3].join(','), r.text);

  // public payloads
  r = await call('GET', `/api/public/anime/${animeId}`);
  check('public details: isAdult + episodes[].skipSegments',
    r.status === 200 && r.json.isAdult === true && r.json.is_adult === 1 &&
    r.json.episodes.length === 2 && r.json.episodes[0].isFlagged === true &&
    r.json.episodes[0].skipSegments.length === 3 &&
    r.json.episodes[0].skipSegments[0].startSec === 60 &&
    r.json.episodes[0].skipSegments[1].type === 'adult' &&
    r.json.episodes[1].isFlagged === true && r.json.episodes[1].skipSegments.length === 0, r.text);

  r = await call('GET', `/api/public/episodes/${epId}/sources`);
  check('public sources: skipSegments top-level + episode.skipSegments + isAdult + isFlagged',
    r.status === 200 && r.json.isAdult === true && r.json.isFlagged === true &&
    r.json.episode.isFlagged === true && r.json.episode.is_flagged === 1 &&
    r.json.skipSegments.length === 3 && r.json.episode.skipSegments.length === 3 &&
    r.json.skipSegments[1].endSec === 780, r.text);

  r = await call('GET', '/api/public/anime?search=Sensitive');
  check('public catalog: isAdult', r.status === 200 && r.json.items.length === 1 &&
    r.json.items[0].isAdult === true, r.text);
  r = await call('GET', '/api/public/homepage');
  const homeItems = (r.json.sections || []).flatMap((s) => s.items || []);
  check('public homepage items carry isAdult boolean',
    homeItems.length > 0 && homeItems.every((a) => typeof a.isAdult === 'boolean'), r.text.slice(0, 200));

  r = await call('GET', '/api/public/schedule');
  check('public schedule: skipSegments + isAdult + isFlagged',
    r.status === 200 && r.json.items.length === 1 &&
    r.json.items[0].isAdult === true && r.json.items[0].isFlagged === true &&
    r.json.items[0].skipSegments.length === 3, r.text);

  r = await call('GET', '/api/public/new-episodes?since=1970-01-01T00:00:00.000Z');
  check('public new-episodes: skipSegments + isAdult + isFlagged',
    r.status === 200 && r.json.items.length === 1 &&
    r.json.items[0].isAdult === true && r.json.items[0].isFlagged === true &&
    r.json.items[0].skipSegments.length === 3, r.text);

  // delete: path id, then unknown id, then body id
  r = await call('DELETE', `/api/admin/episodes/${epId}/skip-segments/${seg3}`, undefined, token);
  check('delete segment by path id', r.status === 200 && r.json.ok === true, r.text);
  r = await call('DELETE', `/api/admin/episodes/${epId}/skip-segments/${seg3}`, undefined, token);
  check('delete missing segment 404', r.status === 404, r.text);
  r = await call('DELETE', `/api/admin/episodes/${epId}/skip-segments`, { id: seg2 }, token);
  check('delete segment by body id', r.status === 200, r.text);
  r = await call('GET', `/api/public/episodes/${epId}/sources`);
  check('public payload reflects deletions (1 left)',
    r.json.skipSegments.length === 1 && r.json.skipSegments[0].id === seg1, r.text);

  // audit log
  r = await call('GET', '/api/admin/audit?action=skip_segments', undefined, token);
  check('audit-logged create+delete',
    r.status === 200 && r.json.items.some((x) => x.action === 'skip_segments.create') &&
    r.json.items.some((x) => x.action === 'skip_segments.delete'), r.text.slice(0, 300));

  // web admin carries the editor + toggle
  r = await call('GET', '/admin');
  check('/admin has skip-segment editor + isAdult toggle + per-episode flag',
    r.status === 200 && r.text.includes('skip-segments') &&
    r.text.includes('مقاطع التخطي') && r.text.includes('is_adult') &&
    r.text.includes('حلقة فيها مشهد مخلّ') && r.text.includes('is_flagged') &&
    r.text.includes('الحماية مفعّلة دائمًا'), r.status);

  console.log(`\ncontent-protection: ${passed} passed, ${failed} failed`);
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
