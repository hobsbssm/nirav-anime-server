'use strict';
/* Homepage dedupe/hide/merge: pure unit tests for src/homepage.js plus
   an integration run reproducing the live bug (one catalog anime, no
   published episode -> it was alone in popular+seasonal+top_rated). */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { dedupeHomepageSections } = require('../src/homepage');

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('PASS', name); }
  else { failed++; console.log('FAIL', name, extra || ''); }
}
const anime = (id, extra = {}) => ({ id, title_en: `Anime ${id}`, ...extra });
const section = (key, items, kind = key) =>
  ({ key, titleAr: key, titleEn: key, kind, items });
const keysOf = (sections) => sections.map((s) => s.key);
const idsOf = (sections, key) =>
  (sections.find((s) => s.key === key)?.items || []).map((i) => i.id);
const allIds = (sections) => sections.flatMap((s) => s.items.map((i) => i.id));

// ---- pure: live shape (1 anime in popular/seasonal/top_rated) ----
{
  const op = anime(1, { title_en: 'ONE PIECE', anilist_id: 21 });
  const out = dedupeHomepageSections([
    section('hero', []),
    section('latest', [], 'latest_episodes'),
    section('popular', [op]),
    section('seasonal', [op]),
    section('upcoming', []),
    section('top_rated', [op]),
  ]);
  check('live shape: single merged الأنمي row', keysOf(out).join() === 'anime', JSON.stringify(keysOf(out)));
  check('live shape: merged title is الأنمي', out[0].titleAr === 'الأنمي');
  check('live shape: anime appears exactly once', allIds(out).join() === '1');
}

// ---- pure: owner upload pinned in latest only ----
{
  const op = anime(1);
  const out = dedupeHomepageSections([
    section('hero', [op]),
    section('latest', [op], 'latest_episodes'),
    section('popular', [op, anime(2), anime(3), anime(4)]),
    section('seasonal', [op, anime(2), anime(3), anime(4)]),
    section('top_rated', [op, anime(2), anime(3), anime(4)]),
  ]);
  check('latest pin: sections latest+popular', keysOf(out).join() === 'latest,popular', JSON.stringify(keysOf(out)));
  check('latest pin: upload only in latest', idsOf(out, 'latest').join() === '1' && !idsOf(out, 'popular').includes(1));
  check('latest pin: no repeats anywhere', new Set(allIds(out)).size === allIds(out).length);
}

// ---- pure: priority hero > popular > seasonal > top_rated > upcoming ----
{
  const shared = anime(9);
  const filler = (base) => [anime(base), anime(base + 1), anime(base + 2)];
  const out = dedupeHomepageSections([
    section('hero', [shared]),
    section('popular', [shared, ...filler(10)]),
    section('seasonal', [shared, ...filler(20)]),
    section('top_rated', [shared, ...filler(30)]),
    section('upcoming', [shared, ...filler(40)]),
  ]);
  check('priority: shared stays in hero only',
    idsOf(out, 'hero').join() === '9' && allIds(out).filter((i) => i === 9).length === 1);
  check('priority: full rows survive in display order',
    keysOf(out).join() === 'hero,popular,seasonal,top_rated,upcoming', JSON.stringify(keysOf(out)));
}

// ---- pure: small auto rows merge, big rows keep their title ----
{
  const out = dedupeHomepageSections([
    section('popular', [anime(1), anime(2), anime(3)]),
    section('seasonal', [anime(4)]),
    section('top_rated', [anime(5), anime(6)]),
    section('upcoming', [anime(7), anime(8), anime(9)]),
  ]);
  check('merge: keys popular,anime,upcoming', keysOf(out).join() === 'popular,anime,upcoming', JSON.stringify(keysOf(out)));
  check('merge: pooled items in priority order', idsOf(out, 'anime').join() === '4,5,6');
}

// ---- pure: duplicate row of same anime (title/anilist identity) ----
{
  const linked = anime(1, { title_en: 'ONE PIECE', anilist_id: 21 });
  const manualCopy = anime(2, { title_en: ' one  piece ' });
  const sameAnilist = anime(3, { title_en: 'Wan Pisu', anilist_id: 21 });
  const out = dedupeHomepageSections([
    section('latest', [linked], 'latest_episodes'),
    section('popular', [manualCopy, sameAnilist, anime(4), anime(5), anime(6)]),
  ]);
  check('identity: title/anilist duplicates dropped',
    idsOf(out, 'popular').join() === '4,5,6', JSON.stringify(idsOf(out, 'popular')));
}

// ---- pure: custom curated list kept even when small; empties omitted ----
{
  const out = dedupeHomepageSections([
    section('hero', []),
    section('my_list', [anime(1)], 'anime_list'),
    section('popular', []),
  ]);
  check('custom: kept as-is, empties omitted', keysOf(out).join() === 'my_list');
}

// ---- pure: titleless stub rows never displayed ----
{
  const out = dedupeHomepageSections([
    section('popular', [{ id: 1 }, { id: 2, title_en: '  ' }, anime(3), anime(4), anime(5)]),
  ]);
  check('titleless stubs dropped', idsOf(out, 'popular').join() === '3,4,5',
    JSON.stringify(idsOf(out, 'popular')));
}

// ---- integration against the real server ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-homepage-'));
process.env.DATA_DIR = tmp;
process.env.PORT = '0';
const { server } = require('../src/server');

let base;
async function call(method, p, body, token) {
  const r = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}
const homepage = async () => (await call('GET', '/api/public/homepage')).json.sections;

(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;

  await call('POST', '/api/admin/setup',
    { username: 'owner', email: 'owner@example.com', password: 'test-password-123' });
  const token = (await call('POST', '/api/admin/login',
    { username: 'owner', password: 'test-password-123' })).json.token;

  // Live catalog shape: ONE PIECE entry, ongoing, rated, NO episodes.
  let r = await call('POST', '/api/admin/anime',
    { title_ar: 'ون بيس', title_en: 'ONE PIECE', status: 'ongoing', rating: 8.7, anilist_id: 21 }, token);
  const opId = r.json.id;
  let sections = await homepage();
  check('api live shape: only merged الأنمي row',
    keysOf(sections).join() === 'anime' && sections[0].titleAr === 'الأنمي',
    JSON.stringify(keysOf(sections)));
  check('api live shape: ONE PIECE once', allIds(sections).join() === String(opId));

  // Owner uploads episodes -> pinned in latest, nowhere else.
  r = await call('POST', '/api/admin/episodes/bulk', { anime_id: opId, from: 1, to: 2 }, token);
  check('api bulk episodes', r.status === 201, r.text);
  sections = await homepage();
  check('api latest pin: only latest row', keysOf(sections).join() === 'latest',
    JSON.stringify(keysOf(sections)));
  check('api latest pin: ONE PIECE once', allIds(sections).join() === String(opId));

  // Catalog grows: 3 more ongoing anime -> popular row becomes real.
  const others = [];
  for (const [name, rating] of [['Alpha', 8.0], ['Beta', 7.9], ['Gamma', 7.8]]) {
    r = await call('POST', '/api/admin/anime',
      { title_en: name, status: 'ongoing', rating }, token);
    others.push(r.json.id);
  }
  sections = await homepage();
  check('api grown: latest+popular', keysOf(sections).join() === 'latest,popular',
    JSON.stringify(keysOf(sections)));
  check('api grown: popular has the 3 others, no ONE PIECE repeat',
    idsOf(sections, 'popular').sort().join() === others.sort().join());
  check('api grown: no repeats anywhere',
    new Set(allIds(sections)).size === allIds(sections).length);

  // One upcoming anime + popular hidden by admin: seasonal keeps the 3
  // ongoing, the lone upcoming lands in merged الأنمي (via top_rated
  // priority over upcoming), no 1-item rows with their own titles.
  r = await call('POST', '/api/admin/anime',
    { title_en: 'Delta', status: 'upcoming', rating: 7.0 }, token);
  const deltaId = r.json.id;
  const list = (await call('GET', '/api/admin/homepage-sections', undefined, token)).json.items;
  const popularSection = list.find((s) => s.key === 'popular');
  r = await call('PUT', `/api/admin/homepage-sections/${popularSection.id}`, { visible: 0 }, token);
  check('api hide popular section', r.status === 200, r.text);
  sections = await homepage();
  check('api merge: latest,seasonal,anime',
    keysOf(sections).join() === 'latest,seasonal,anime', JSON.stringify(keysOf(sections)));
  check('api merge: الأنمي holds only the upcoming anime',
    idsOf(sections, 'anime').join() === String(deltaId));
  check('api merge: no repeats anywhere',
    new Set(allIds(sections)).size === allIds(sections).length);

  console.log(`\n${passed} passed, ${failed} failed`);
  server.close();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
