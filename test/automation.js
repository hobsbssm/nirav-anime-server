'use strict';
/* Automation tests: AniList sync (mocked fetch), webhook ingest, naming match,
 * auto-publish, scheduled publish, viewer follows + new-episode feed. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-auto-'));
process.env.DATA_DIR = tmp;
process.env.INGEST_WEBHOOK_SECRET = 'test-secret';
const { server, automation } = require('../src/server');

let base, passed = 0, failed = 0;
const check = (name, cond, extra) => { cond ? (passed++, console.log('PASS', name)) : (failed++, console.log('FAIL', name, extra || '')); };
async function call(method, p, body, token, headers) {
  const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json',
    ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(headers || {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}

(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;

  // naming parser unit checks
  check('parse S01E05', automation.parseFileName('Firefly Wedding S01E05 1080p.mp4').episode === 5);
  check('parse dash number', automation.parseFileName('Firefly Wedding - 07.mp4').episode === 7);
  check('parse arabic', automation.parseFileName('Firefly Wedding الحلقة 9.mp4').episode === 9);
  check('parse rejects junk', automation.parseFileName('randomfile.mp4') === null);

  await call('POST', '/api/admin/setup', { username: 'owner', email: 'o@example.com', password: 'test-password-123' });
  let r = await call('POST', '/api/admin/login', { username: 'owner', password: 'test-password-123' });
  const token = r.json.token;

  r = await call('POST', '/api/admin/anime', { title_en: 'Firefly Wedding', title_ar: 'زفاف اليراعة', anilist_id: 12345, status: 'ongoing' }, token);
  const animeId = r.json.id;
  check('anime with anilist_id', r.status === 201 && r.json.anilist_id === 12345, r.text);

  // AniList sync with mocked fetch: 4 episodes aired, next is 5
  const mockFetch = async () => ({ ok: true, json: async () => ({ data: { Media: {
    episodes: 12, status: 'RELEASING',
    nextAiringEpisode: { episode: 5, airingAt: Math.floor(Date.now() / 1000) + 86400 } } } }) });
  const sync = await automation.runAniListSync(mockFetch);
  check('anilist sync creates pending episodes', sync.created === 4, JSON.stringify(sync));

  r = await call('GET', '/api/admin/notifications', undefined, token);
  check('admin notified: new episode awaiting source',
    r.json.items.some((n) => n.title.includes('بانتظار المصدر')), r.text.slice(0, 200));

  r = await call('GET', '/api/admin/automation', undefined, token);
  check('automation status: 4 pending', r.json.pendingEpisodes === 4, r.text.slice(0, 200));

  // webhook ingest without secret rejected
  r = await call('POST', '/api/ingest/webhook', { files: [] });
  check('webhook requires secret', r.status === 401);

  // owner uploads ep1..2 to his cloud; webhook announces them -> auto-publish
  r = await call('POST', '/api/ingest/webhook', { files: [
    { name: 'Firefly Wedding - 01 720p.mp4', url: 'https://cdn.example.com/fw01.mp4' },
    { name: 'Firefly Wedding S01E02.mp4', url: 'https://cdn.example.com/fw02.mp4' },
    { name: 'Unknown Show - 01.mp4', url: 'https://cdn.example.com/u01.mp4' },
  ] }, null, { 'x-nirav-secret': 'test-secret' });
  check('webhook ingest auto-publishes matched files',
    r.status === 200 && r.json.results.filter((x) => x.result === 'published').length === 2, r.text);
  check('unmatched anime reported, not faked',
    r.json.results.some((x) => x.result === 'unmatched-anime'), r.text);

  // duplicate delivery is idempotent
  r = await call('POST', '/api/ingest/webhook', { files: [
    { name: 'Firefly Wedding - 01 720p.mp4', url: 'https://cdn.example.com/fw01.mp4' }] },
    null, { 'x-nirav-secret': 'test-secret' });
  check('duplicate ingest ignored', r.json.results[0].result === 'duplicate', r.text);

  r = await call('GET', `/api/public/anime/${animeId}`);
  check('published episodes visible publicly (pending hidden)',
    r.json.episodes.length === 2 && r.json.episodes.every((e) => e.source_count >= 1), r.text);

  // viewer follows with auto-download, new-episode feed flags it
  r = await call('POST', '/api/public/users/register', { username: 'v1', email: 'v1@example.com', password: 'viewer-pass-1' });
  const userToken = r.json.token;
  r = await call('POST', '/api/public/users/me/follows', { animeId, autoDownload: true }, userToken);
  check('follow with auto-download', r.status === 200, r.text);
  r = await call('GET', '/api/public/new-episodes?since=2000-01-01T00:00:00Z', undefined, userToken);
  check('new-episode feed + auto_download flag',
    r.json.items.length === 2 && r.json.items.every((i) => i.auto_download === 1 && i.followed === 1), r.text);
  r = await call('GET', '/api/public/notifications', undefined, userToken);
  check('viewer notifications include followed new episodes', r.json.newEpisodes.length === 2, r.text);

  // scheduled auto-publish: ep5 has source + past schedule -> publishes
  r = await call('GET', `/api/admin/episodes?anime_id=${animeId}`, undefined, token);
  const ep5 = r.json.items.find((e) => e.number === 5);
  check('next episode pre-created as scheduled', !!ep5 && ep5.state === 'scheduled', r.text);
  await call('POST', '/api/admin/sources', { episode_id: ep5.id, server_name: 'NIRAV', url: 'https://cdn.example.com/fw05.mp4' }, token);
  await call('PUT', `/api/admin/episodes/${ep5.id}`, { scheduled_at: new Date(Date.now() - 60000).toISOString() }, token);
  const pub = automation.runScheduledPublish();
  check('scheduled episode auto-published at release time', pub.published === 1, JSON.stringify(pub));

  // review-first mode: auto_publish off -> ingest lands in review
  await call('PUT', '/api/admin/automation', { autoPublish: false }, token);
  r = await call('POST', '/api/ingest/webhook', { files: [
    { name: 'Firefly Wedding - 03.mp4', url: 'https://cdn.example.com/fw03.mp4' }] },
    null, { 'x-nirav-secret': 'test-secret' });
  check('review-first mode holds episode', r.json.results[0].result === 'review', r.text);
  r = await call('GET', '/api/admin/automation', undefined, token);
  check('review queue counted', r.json.reviewEpisodes === 1, r.text.slice(0, 200));

  // ingest source CRUD
  r = await call('POST', '/api/admin/ingest-sources',
    { kind: 'rss', name: 'My uploads RSS', config: { url: 'https://example.com/feed.xml' }, pollIntervalMin: 10 }, token);
  check('create ingest source', r.status === 201, r.text);

  console.log(`\n${passed} passed, ${failed} failed`);
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
