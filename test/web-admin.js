'use strict';
/* Web upload center: /admin page, logo, licensed-content notice, and the
   organize flow the page drives (anime -> episode -> upload -> source). */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-webadmin-'));
process.env.DATA_DIR = tmp;
process.env.PORT = '0';
const { server } = require('../src/server');

let base, passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('PASS', name); }
  else { failed++; console.log('FAIL', name, extra || ''); }
}
async function call(method, p, body, token, raw) {
  const r = await fetch(base + p, { method,
    headers: { ...(raw ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : (raw ? body : JSON.stringify(body)) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text, headers: r.headers };
}

(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;

  let r = await call('GET', '/admin');
  check('/admin serves upload center', r.status === 200 &&
    r.text.includes('مركز رفع نيراف أنمي'), r.status);
  check('/admin is html', (r.headers.get('content-type') || '').includes('text/html'));
  check('licensed-only notice present', r.text.includes('لا ترفع إلا المحتوى المرخّص'));
  check('drag-drop zone present', r.text.includes('id="dropzone"') && r.text.includes('اسحب ملفات الحلقات'));
  check('filename parser patterns present',
    r.text.includes('S01E05') && r.text.includes('الحلقة') && r.text.includes('parseFileName'));
  check('batch assignment panel present', r.text.includes('id="batchPanel"') &&
    r.text.includes('اختر الأنمي لهذه الملفات') && r.text.includes('batchApplyBtn'));
  check('batch scopes: untitled/all/selected', r.text.includes('value="untitled"') &&
    r.text.includes('value="all"') && r.text.includes('value="selected"') &&
    r.text.includes('data-sel') && r.text.includes('id="selectAll"'));
  check('batch search/create/season controls', r.text.includes('id="batchSearch"') &&
    r.text.includes('id="batchAnime"') && r.text.includes('id="batchNewTitle"') &&
    r.text.includes('id="batchSeason"'));
  // numbered-only filename parsing, extracted and run for real
  const parserSrc = /function parseFileName\(name\) \{[\s\S]*?\n\}/.exec(r.text);
  let parseOk = false, parseExtra = 'parser not found';
  if (parserSrc) {
    const parseFileName = eval('(' + parserSrc[0].replace('function parseFileName', 'function') + ')');
    const cases = [
      ['01.mkv', '', 1], ['02.mkv', '', 2], ['1.mp4', '', 1], ['١٢.mkv', '', 12],
      ['الحلقة 5.mp4', '', 5], ['ep07.mkv', '', 7],
      ['Licensed Show - 05.mp4', 'Licensed Show', 5],
      ['Licensed Show S02E03.mp4', 'Licensed Show', 3],
    ];
    parseOk = cases.every(([name, title, ep]) => {
      const p = parseFileName(name);
      const ok = p && p.title === title && p.episode === ep;
      if (!ok) parseExtra = `${name} -> ${JSON.stringify(p)}`;
      return ok;
    });
  }
  check('numbered-only files parse episode, empty title', parseOk, parseExtra);
  check('unmistakable upload progress UX present',
    r.text.includes('id="uploadSummary"') && r.text.includes('position:sticky') &&
    r.text.includes('id="uploadBanner"') && r.text.includes('data-progress-pct') &&
    r.text.includes('fmtSpeed') && r.text.includes('جارٍ الرفع') &&
    r.text.includes('اكتمل ✓ نُشرت الحلقة') && r.text.includes('إعادة المحاولة'));
  check('chunked resumable upload + XHR progress + beforeunload guard',
    r.text.includes('/api/admin/upload/init') && r.text.includes('/chunk/') &&
    r.text.includes('xhr.upload.onprogress') && r.text.includes('onChunkProgress(e.loaded)') &&
    r.text.includes("addEventListener('beforeunload'") && r.text.includes('updateProgressUI'));
  check('no pirate source references', !/gogoanime|animepahe|9anime|zoro\.|hianime/i.test(r.text));

  r = await call('GET', '/admin/logo.png');
  check('/admin/logo.png serves original logo', r.status === 200 &&
    (r.headers.get('content-type') || '').includes('image/png'), r.status);

  r = await call('GET', '/admin/../src/server.js');
  check('path traversal blocked', r.status === 404, r.status);

  // organize flow exactly as the page drives it
  await call('POST', '/api/admin/setup',
    { username: 'owner', email: 'o@example.com', password: 'test-password-123' });
  r = await call('POST', '/api/admin/login', { username: 'owner', password: 'test-password-123' });
  const token = r.json.token;
  check('login for upload center', !!token);

  r = await call('POST', '/api/admin/anime', { title_en: 'Licensed Show', status: 'ongoing' }, token);
  const animeId = r.json.id;
  check('auto-create anime', r.status === 201 && animeId > 0, r.text);

  r = await call('POST', '/api/admin/episodes',
    { anime_id: animeId, number: 5, title: 'الحلقة 5', state: 'published' }, token);
  const epId = r.json.id;
  check('create episode 5', r.status === 201 && epId > 0, r.text);

  r = await call('POST', '/api/admin/upload?filename=' + encodeURIComponent('Licensed Show - 05.mp4'),
    Buffer.from('fake-video-bytes'), token, true);
  check('upload file', r.status === 201 && !!r.json.url, r.text);
  const url = r.json.url;

  r = await call('POST', '/api/admin/sources',
    { episode_id: epId, server_name: 'NIRAV', url, kind: 'direct', quality: '720p' }, token);
  check('attach source to episode', r.status === 201, r.text);

  r = await call('GET', `/api/public/episodes/${epId}/sources`);
  check('viewer sees organized episode source',
    r.status === 200 && r.json.sources.length === 1 && r.json.sources[0].url === url, r.text);

  // Uploaded = visible immediately: pending episode + source auto-publishes
  r = await call('POST', '/api/admin/episodes',
    { anime_id: animeId, number: 6, title: 'الحلقة 6', state: 'pending_source' }, token);
  const pendingId = r.json.id;
  r = await call('GET', `/api/public/anime/${animeId}`);
  check('pending episode hidden before source',
    !r.json.episodes.some((e) => e.id === pendingId), r.text);
  r = await call('POST', '/api/admin/sources',
    { episode_id: pendingId, server_name: 'NIRAV', url, kind: 'direct', quality: '720p' }, token);
  check('attach source to pending episode', r.status === 201, r.text);
  r = await call('GET', `/api/public/anime/${animeId}`);
  check('episode in public details immediately after upload',
    r.json.episodes.some((e) => e.id === pendingId && e.state === 'published'), r.text);
  r = await call('GET', '/api/public/homepage');
  const latest = r.json.sections.find((x) => x.key === 'latest');
  const hero = r.json.sections.find((x) => x.key === 'hero');
  check('homepage latest includes uploaded anime',
    !!latest && latest.items.some((a) => a.id === animeId), r.text.slice(0, 400));
  // Dedupe contract (test/homepage.js): an owner upload is pinned in
  // latest ONLY — hero/popular/seasonal/top_rated must not repeat it,
  // and empty/small auto rows are hidden/merged instead of repeating
  // the same lone poster. The viewer fills hero from AniList.
  check('homepage upload pinned in latest only (no hero repeat)',
    !hero || !hero.items.some((a) => a.id === animeId), r.text.slice(0, 400));
  check('homepage anime appears exactly once across sections',
    r.json.sections.flatMap((x) => x.items.map((a) => a.id))
      .filter((id) => id === animeId).length === 1, r.text.slice(0, 400));
  check('publish-directly default ON in upload center',
    (await call('GET', '/admin')).text.includes('id="optPublish" checked'));

  console.log(`\nweb-admin: ${passed} passed, ${failed} failed`);
  server.close();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
