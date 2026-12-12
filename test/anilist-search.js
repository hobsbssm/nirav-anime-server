'use strict';
/* AniList live search for upload assignment: find ANY anime by name,
   pick -> create/link local catalog with metadata. Mock GraphQL server. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const MEDIA = {
  id: 178789,
  title: { romaji: 'Tongari Boushi no Atelier', english: 'Witch Hat Atelier', native: 'とんがり帽子のアトリエ' },
  description: 'A girl who dreams of magic.<br>Licensed test synopsis.',
  season: 'SPRING', seasonYear: 2026, format: 'TV', status: 'NOT_YET_RELEASED',
  episodes: 12, duration: 24, genres: ['Adventure', 'Fantasy'], averageScore: 85,
  isAdult: false, studios: { nodes: [{ name: 'BUG FILMS' }] },
  coverImage: { extraLarge: 'https://img.example/poster.jpg', large: 'https://img.example/poster-s.jpg' },
  bannerImage: 'https://img.example/banner.jpg',
};
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const { query, variables } = JSON.parse(body || '{}');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (query.includes('Page(')) {
      const hit = /tongari|witch/i.test(variables.s || '');
      res.end(JSON.stringify({ data: { Page: { media: hit ? [MEDIA] : [] } } }));
    } else {
      res.end(JSON.stringify({ data: { Media: variables.id === MEDIA.id ? MEDIA : null } }));
    }
  });
});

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
  await new Promise((r) => mock.listen(0, r));
  process.env.ANILIST_API_URL = `http://127.0.0.1:${mock.address().port}/graphql`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-anilist-'));
  process.env.DATA_DIR = tmp;
  process.env.PORT = '0';
  const { server } = require('../src/server');
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;

  let r = await call('GET', '/api/admin/anilist/search?q=Tongari');
  check('search requires admin auth', r.status === 401, r.status);

  await call('POST', '/api/admin/setup',
    { username: 'owner', email: 'o@example.com', password: 'test-password-123' });
  r = await call('POST', '/api/admin/login', { username: 'owner', password: 'test-password-123' });
  const token = r.json.token;
  check('login', !!token);

  r = await call('GET', '/api/admin/anilist/search?q=T', undefined, token);
  check('short query returns empty, no AniList call needed',
    r.status === 200 && r.json.items.length === 0, r.text);

  r = await call('GET', '/api/admin/anilist/search?q=' +
    encodeURIComponent('Tongari Boushi no Atelier'), undefined, token);
  const item = r.json && r.json.items && r.json.items[0];
  check('search finds anime not in local catalog',
    r.status === 200 && !!item && item.anilistId === MEDIA.id && item.inCatalog === false, r.text);
  check('result carries titles/poster/year/episodes/isAdult',
    !!item && item.titleRomaji === 'Tongari Boushi no Atelier' &&
    item.titleEnglish === 'Witch Hat Atelier' && item.posterUrl.includes('poster.jpg') &&
    item.year === 2026 && item.episodes === 12 && item.isAdult === false, r.text);

  r = await call('GET', '/api/admin/anilist/search?q=zzzznope', undefined, token);
  check('no results is honest empty list', r.status === 200 && r.json.items.length === 0, r.text);

  r = await call('POST', '/api/admin/anime/from-anilist', { anilistId: MEDIA.id }, token);
  check('pick creates local anime with metadata',
    r.status === 201 && r.json.created === true && r.json.anime.anilist_id === MEDIA.id &&
    r.json.anime.poster_url.includes('poster.jpg') &&
    r.json.anime.title_alt === 'Tongari Boushi no Atelier' &&
    (r.json.anime.genres || []).includes('Fantasy') &&
    !String(r.json.anime.synopsis).includes('<br>'), r.text);
  const localId = r.json.anime.id;

  r = await call('POST', '/api/admin/anime/from-anilist', { anilistId: MEDIA.id }, token);
  check('pick again links existing, no duplicate',
    r.status === 200 && r.json.created === false && r.json.anime.id === localId, r.text);

  r = await call('GET', '/api/admin/anilist/search?q=Witch', undefined, token);
  check('search now marks inCatalog with local id',
    r.json.items[0].inCatalog === true && r.json.items[0].localAnimeId === localId, r.text);

  r = await call('POST', '/api/admin/anime/from-anilist', { anilistId: 999999999 }, token);
  check('unknown anilist id is 404', r.status === 404, r.text);

  r = await call('GET', '/admin');
  check('/admin has live AniList search UI',
    r.text.includes('id="anilistResults"') && r.text.includes('/api/admin/anilist/search') &&
    r.text.includes('from-anilist') && r.text.includes('كل الأنميات موجودة'), r.status);

  // owner-created anime without images -> auto-fetch by title search
  r = await call('POST', '/api/admin/anime',
    { title_en: 'Tongari Boushi no Atelier', status: 'ongoing' }, token);
  const bareId = r.json.id;
  check('bare anime has no poster', !r.json.poster_url, r.text);
  r = await call('POST', `/api/admin/anime/${bareId}/fetch-images`, {}, token);
  check('fetch-images fills real poster+banner+anilist_id',
    r.status === 200 && r.json.posterUrl.includes('poster.jpg') &&
    r.json.bannerUrl.includes('banner.jpg') && r.json.anime.anilist_id === MEDIA.id, r.text);
  r = await call('GET', '/admin');
  check('/admin has poster/banner upload + auto-fetch buttons',
    r.text.includes('رفع ملصق') && r.text.includes('رفع غلاف') &&
    r.text.includes('جلب الصور تلقائيًا') && r.text.includes('fetch-images'), r.status);

  console.log(`\nanilist-search: ${passed} passed, ${failed} failed`);
  server.close(); mock.close();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
