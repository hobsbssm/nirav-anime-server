'use strict';
/* Dedicated delete-anime panel: counts list, typed confirmation,
   cascade (episodes/sources/subtitles/files), audit. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.homedir(), '.nirav-delete-test-'));
process.env.DATA_DIR = tmp;
process.env.PORT = '0';
delete process.env.BACKUP_S3_ENDPOINT;
const { server, db } = require('../src/server');

let base, passed = 0, failed = 0;
const check = (n, c, x) => { c ? (passed++, console.log('PASS', n)) : (failed++, console.log('FAIL', n, x || '')); };
async function call(method, p, body, token) {
  const r = await fetch(base + p, { method,
    headers: { 'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}

(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;

  const page = await (await fetch(base + '/admin')).text();
  check('web: delete panel + image adjust fields present',
    page.includes('حذف الأنمي') && page.includes('posterCanvas') &&
    page.includes('bannerCanvas') && page.includes('حفظ الصور للأنمي المختار'));

  await call('POST', '/api/admin/setup',
    { username: 'owner', email: 'o@example.com', password: 'test-password-123' });
  const token = (await call('POST', '/api/admin/login',
    { username: 'owner', password: 'test-password-123' })).json.token;

  let r = await call('POST', '/api/admin/anime',
    { title_en: 'Delete Me Show', poster_url: 'https://x/p.jpg' }, token);
  const animeId = r.json.id;
  r = await call('POST', '/api/admin/episodes',
    { anime_id: animeId, number: 1, state: 'published' }, token);
  const epId = r.json.id;
  // uploaded file on local disk + source pointing at it
  const upDir = path.join(tmp, 'uploads'); fs.mkdirSync(upDir, { recursive: true });
  fs.writeFileSync(path.join(upDir, 'ep1.mp4'), Buffer.alloc(1000, 1));
  await call('POST', '/api/admin/sources',
    { episode_id: epId, server_name: 'NIRAV', url: `${base}/media/ep1.mp4` }, token);
  await call('POST', '/api/admin/subtitles',
    { episode_id: epId, language: 'ar', format: 'srt', url: `${base}/media/ep1.srt` }, token);

  r = await call('GET', '/api/admin/anime-counts', undefined, token);
  const row = r.json.items.find((a) => a.id === animeId);
  check('counts list: poster + episode/source totals',
    !!row && row.episodeTotal === 1 && row.sourceTotal === 1 &&
    row.poster_url === 'https://x/p.jpg', r.text.slice(0, 300));

  r = await call('POST', `/api/admin/anime/${animeId}/delete`,
    { confirm: 'wrong name' }, token);
  check('wrong confirmation rejected', r.status === 400, r.text);
  check('anime still there after wrong confirm',
    db.prepare('SELECT COUNT(*) c FROM anime WHERE id=?').get(animeId).c === 1);

  r = await call('POST', `/api/admin/anime/${animeId}/delete`,
    { confirm: 'Delete Me Show' }, token);
  check('cascade delete succeeds with counts',
    r.status === 200 && r.json.deletedEpisodes === 1 &&
    r.json.deletedSources === 1 && r.json.deletedFiles === 2, r.text);
  check('anime/episodes/sources rows gone',
    db.prepare('SELECT COUNT(*) c FROM anime WHERE id=?').get(animeId).c === 0 &&
    db.prepare('SELECT COUNT(*) c FROM episodes WHERE anime_id=?').get(animeId).c === 0 &&
    db.prepare('SELECT COUNT(*) c FROM sources WHERE episode_id=?').get(epId).c === 0);
  check('uploaded media file removed from disk',
    !fs.existsSync(path.join(upDir, 'ep1.mp4')));
  check('audit logged',
    db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action='anime.delete_cascade'")
      .get().c === 1);

  console.log(`\ndelete-anime: ${passed} passed, ${failed} failed`);
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
