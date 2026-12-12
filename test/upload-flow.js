'use strict';
/* End-to-end upload flow exactly as web/admin drive it:
   numbered file -> assign anime -> upload (chunked, progress) ->
   attach source -> episode published -> homepage latest.
   Also guards the dead-button regression: review files must not be
   skipped silently by "بدء رفع الكل". */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-uploadflow-'));
process.env.DATA_DIR = tmp;
process.env.PORT = '0';
const { server } = require('../src/server');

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
// Chunked upload with client-side progress events, like XHR/OkHttp counting body.
function uploadChunked(filename, buf, token, onProgress) {
  return new Promise((resolve, reject) => {
    const u = new URL(base + '/api/admin/upload?filename=' + encodeURIComponent(filename));
    const req = http.request(u, { method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'video/x-matroska',
        'Content-Length': buf.length } }, (res) => {
      let data = ''; res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(data || '{}') }));
    });
    req.on('error', reject);
    let sent = 0; const CH = 16384;
    (function next() {
      if (sent >= buf.length) return req.end();
      const chunk = buf.subarray(sent, sent + CH);
      sent += chunk.length;
      req.write(chunk);
      onProgress(sent, buf.length);
      setImmediate(next);
    })();
  });
}

(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;

  const page = await (await fetch(base + '/admin')).text();
  check('dead-button guard: start explains review files instead of silent skip',
    page.includes('ما بدأ الرفع') && page.includes('يحتاج اختيار الأنمي أولًا') &&
    page.includes('بدأ الرفع ⬆️'));
  check('checkbox toggle is instant (no full re-render)',
    page.includes('Instant visual toggle only') &&
    !page.includes('selAll.checked; }); renderQueue();'));

  await call('POST', '/api/admin/setup',
    { username: 'owner', email: 'o@example.com', password: 'test-password-123' });
  const token = (await call('POST', '/api/admin/login',
    { username: 'owner', password: 'test-password-123' })).json.token;
  check('login', !!token);

  // assign anime (batch panel) then episode for numbered file 01.mkv
  let r = await call('POST', '/api/admin/anime',
    { title_en: 'Licensed Flow Show', status: 'ongoing' }, token);
  const animeId = r.json.id;
  r = await call('POST', '/api/admin/episodes',
    { anime_id: animeId, number: 1, title: 'الحلقة 1', state: 'published' }, token);
  const epId = r.json.id;
  check('anime + episode created', animeId > 0 && epId > 0);

  // real small video-ish file, MKV name/mime (owner files are .mkv)
  const buf = Buffer.alloc(200 * 1024, 7);
  const events = [];
  const up = await uploadChunked('01.mkv', buf, token,
    (sent, total) => events.push(Math.round(sent / total * 100)));
  check('server receives MKV upload', up.status === 201 && !!up.json.url &&
    up.json.bytes === buf.length, JSON.stringify(up));
  check('progress events stream to 100%', events.length > 3 &&
    events[events.length - 1] === 100 && events.some((p) => p > 0 && p < 100),
    events.join(','));

  r = await call('POST', '/api/admin/sources',
    { episode_id: epId, server_name: 'NIRAV', url: up.json.url, kind: 'direct', quality: '720p' }, token);
  check('source attached', r.status === 201, r.text);

  r = await call('GET', '/api/public/homepage');
  const latest = r.json.sections.find((x) => x.key === 'latest');
  check('episode published -> homepage latest shows anime',
    !!latest && latest.items.some((a) => a.id === animeId), r.text.slice(0, 300));
  r = await call('GET', `/api/public/episodes/${epId}/sources`);
  check('viewer can play uploaded source',
    r.status === 200 && r.json.sources.length === 1, r.text);

  // expired auth must fail loudly, not silently
  const bad = await uploadChunked('02.mkv', Buffer.from('x'), 'bad-token', () => {});
  check('bad auth upload rejected 401', bad.status === 401, JSON.stringify(bad));

  console.log(`\nupload-flow: ${passed} passed, ${failed} failed`);
  server.close();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
