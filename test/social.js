'use strict';
/* Reviews/comments + Arabic synopsis tests: guest posts keyed by anime
   id, validation, rating bounds, rate limits, translation via a fake
   provider endpoint (model fallback, DB cache, no-key/failure -> null). */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-social-test-'));
process.env.DATA_DIR = tmp;
process.env.PORT = '0';
delete process.env.AI_MODEL;

// Fake translation provider: 404s the first-choice model (suggesting the
// next one, like the real provider), succeeds on the fallback.
let providerCalls = 0;
let providerMode = 'ok';
let lastProviderText = '';
const provider = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    providerCalls++;
    try { lastProviderText = JSON.parse(body).contents[0].parts[0].text; } catch {}
    if (providerMode === 'fail') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'boom' } }));
    }
    if (req.url.includes('gemini-3.5-flash-lite')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message:
        'model no longer available, use models/gemini-3.5-flash instead' } }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ candidates: [{ content: { parts: [
      { text: 'في عالمٍ بعيد، يبدأ البطل رحلته.' }] } }] }));
  });
});

const { server } = require('../src/server');
let base; let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('PASS', name); }
  else { failed++; console.log('FAIL', name, extra || ''); }
}
async function call(method, p, body) {
  const r = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}

(async () => {
  await new Promise((r) => provider.listen(0, r));
  process.env.GEMINI_BASE_URL = `http://127.0.0.1:${provider.address().port}`;
  process.env.GEMINI_API_KEY = 'test-key';
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;

  // ---- reviews ----
  let r = await call('GET', '/api/public/anime/16498/reviews');
  check('reviews empty list', r.status === 200 && Array.isArray(r.json.items) && r.json.items.length === 0, r.text);

  r = await call('POST', '/api/public/anime/16498/reviews',
    { deviceId: 'dev-1', name: 'حسين', rating: 9, body: 'أنمي رائع!' });
  check('review created', r.status === 201 && r.json.item.rating === 9 && r.json.item.name === 'حسين', r.text);
  check('review shape', r.json.item.id > 0 && !!r.json.item.createdAt && r.json.item.body === 'أنمي رائع!');

  r = await call('POST', '/api/public/anime/16498/reviews',
    { deviceId: 'dev-2', name: 'سارة', body: 'بدون تقييم' });
  check('review without rating -> null', r.status === 201 && r.json.item.rating === null, r.text);

  r = await call('GET', '/api/public/anime/16498/reviews');
  check('reviews newest first + average', r.json.items.length === 2 &&
    r.json.items[0].name === 'سارة' && r.json.averageRating === 9 && r.json.total === 2, r.text);

  r = await call('GET', '/api/public/anime/999/reviews');
  check('reviews isolated per anime', r.json.items.length === 0, r.text);

  for (const [label, body] of [
    ['rating 0', { deviceId: 'dev-1', name: 'x', rating: 0, body: 'y' }],
    ['rating 11', { deviceId: 'dev-1', name: 'x', rating: 11, body: 'y' }],
    ['rating 5.5', { deviceId: 'dev-1', name: 'x', rating: 5.5, body: 'y' }],
    ['missing name', { deviceId: 'dev-1', body: 'y' }],
    ['missing body', { deviceId: 'dev-1', name: 'x' }],
    ['missing deviceId', { name: 'x', body: 'y' }],
    ['body too long', { deviceId: 'dev-1', name: 'x', body: 'a'.repeat(2001) }],
  ]) {
    r = await call('POST', '/api/public/anime/16498/reviews', body);
    check(`review validation: ${label}`, r.status === 400, r.text);
  }

  // ---- comments ----
  r = await call('POST', '/api/public/anime/16498/comments',
    { deviceId: 'dev-1', name: 'حسين', body: 'الحلقة الأخيرة نار 🔥' });
  check('comment created', r.status === 201 && r.json.item.body.includes('نار'), r.text);
  r = await call('GET', '/api/public/anime/16498/comments');
  check('comments list shape', r.status === 200 && r.json.items.length === 1 &&
    r.json.items[0].name === 'حسين' && !!r.json.items[0].createdAt && !('rating' in r.json.items[0]), r.text);
  r = await call('POST', '/api/public/anime/16498/comments',
    { deviceId: 'dev-1', name: 'x', body: 'a'.repeat(1001) });
  check('comment too long rejected', r.status === 400, r.text);

  // rate limit: 20 comments / 10 min per device
  let okCount = 0;
  for (let i = 0; i < 20; i++) {
    r = await call('POST', '/api/public/anime/16498/comments',
      { deviceId: 'dev-spam', name: 'مزعج', body: `تعليق ${i}` });
    if (r.status === 201) okCount++;
  }
  r = await call('POST', '/api/public/anime/16498/comments',
    { deviceId: 'dev-spam', name: 'مزعج', body: 'واحد زيادة' });
  check('comment rate limit 429', okCount === 20 && r.status === 429, `${okCount} ${r.status}`);

  // ---- Arabic synopsis ----
  const synopsis = 'In a distant world,<br>the hero begins his journey &amp; quest.';
  r = await call('POST', '/api/public/synopsis-ar', { animeId: 16498, text: synopsis });
  check('synopsis translated (model fallback)', r.status === 200 &&
    r.json.synopsisAr === 'في عالمٍ بعيد، يبدأ البطل رحلته.' && r.json.cached === false, r.text);
  check('synopsis HTML cleaned before translate', !lastProviderText.includes('<br>') &&
    lastProviderText.includes('journey & quest'), lastProviderText);
  check('no external branding in response', !/gemini|google/i.test(r.text), r.text);

  const callsAfterFirst = providerCalls;
  r = await call('POST', '/api/public/synopsis-ar', { animeId: 16498, text: synopsis });
  check('synopsis served from cache', r.json.cached === true &&
    r.json.synopsisAr === 'في عالمٍ بعيد، يبدأ البطل رحلته.' && providerCalls === callsAfterFirst, r.text);

  r = await call('GET', `/api/public/anime/16498/synopsis-ar?text=${encodeURIComponent(synopsis)}`);
  check('synopsis GET alias hits cache', r.status === 200 && r.json.cached === true, r.text);

  r = await call('POST', '/api/public/anime/16498/synopsis-ar', { text: synopsis });
  check('synopsis per-anime POST alias', r.status === 200 && r.json.cached === true, r.text);

  r = await call('POST', '/api/public/synopsis-ar',
    { animeId: 16498, text: 'قصة عربية أصلًا عن بطل شجاع يخوض مغامرة كبيرة.' });
  check('already-Arabic synopsis passthrough', r.json.synopsisAr.includes('قصة عربية') &&
    providerCalls === callsAfterFirst, r.text);

  r = await call('POST', '/api/public/synopsis-ar', { animeId: 'abc', text: 'hello' });
  check('synopsis bad animeId rejected', r.status === 400, r.text);
  r = await call('POST', '/api/public/synopsis-ar', { animeId: 5, text: '' });
  check('synopsis empty text rejected', r.status === 400, r.text);
  r = await call('POST', '/api/public/synopsis-ar', { animeId: 5, text: 'a'.repeat(8001) });
  check('synopsis oversized text rejected', r.status === 400, r.text);

  // provider failure -> null (viewer shows original), still 200
  providerMode = 'fail';
  r = await call('POST', '/api/public/synopsis-ar', { animeId: 777, text: 'A brand new story.' });
  check('synopsis provider failure -> null', r.status === 200 && r.json.synopsisAr === null &&
    r.json.cached === false, r.text);
  providerMode = 'ok';

  // no API key -> null, no provider call
  delete process.env.GEMINI_API_KEY;
  const callsBeforeNoKey = providerCalls;
  r = await call('POST', '/api/public/synopsis-ar', { animeId: 888, text: 'Another story entirely.' });
  check('synopsis no key -> null', r.status === 200 && r.json.synopsisAr === null &&
    providerCalls === callsBeforeNoKey, r.text);

  console.log(`\n${passed} passed, ${failed} failed`);
  server.close(); provider.close();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
