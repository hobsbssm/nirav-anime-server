'use strict';
/*
 * Homepage section shaping (pure, unit-tested in test/homepage.js).
 *
 * Problem it fixes: with a small owner catalog the same anime matched
 * every auto section query, so the viewer home showed e.g. ONE PIECE
 * alone in popular, seasonal AND top_rated — broken/empty looking.
 *
 * Rules:
 *  - An anime appears ONCE across all sections. Allocation priority:
 *    latest > hero > popular > seasonal > top_rated > upcoming > custom.
 *    Owner uploads (published episodes) therefore stay pinned in
 *    «أحدث الحلقات» (latest) only and are removed from hero/popular/…
 *  - Identity is anilist_id when linked, else the server id; a
 *    normalized exact title (en/ar) is a secondary identity so a
 *    manually-created duplicate row of the same anime also dedupes.
 *    (jp/alt are excluded: remakes share native titles.)
 *  - Auto sections (popular/seasonal/top_rated/upcoming) left with
 *    fewer than MIN_ROW (3) distinct items are not shown as their own
 *    near-empty row: their items merge into one «الأنمي» row, placed
 *    where the first merged section would have been.
 *  - latest and hero are exempt from the minimum: latest is the owner
 *    pin (one new upload must show), hero is a banner carousel.
 *    Custom owner-curated lists are also kept as-is (explicit curation).
 *  - Empty sections are omitted entirely; the viewer fills the rest of
 *    the home from the AniList catalog, so home never looks empty.
 * Display order of the surviving sections is the input order
 * (homepage_sections.sort_order), not the allocation priority.
 */

const MIN_ROW = 3;

// Allocation priority by section key, falling back to kind.
const PRIORITY = {
  latest: 0, latest_episodes: 0,
  hero: 1,
  popular: 2,
  seasonal: 3,
  top_rated: 4,
  upcoming: 5,
};
const AUTO_KEYS = new Set(['popular', 'seasonal', 'top_rated', 'upcoming']);
const AUTO_KINDS = new Set(['popular', 'seasonal', 'top_rated', 'upcoming']);

function priorityOf(section) {
  if (section.key in PRIORITY) return PRIORITY[section.key];
  if (section.kind in PRIORITY) return PRIORITY[section.kind];
  return 6; // custom lists last, in input order
}

function isAuto(section) {
  return AUTO_KEYS.has(section.key) || AUTO_KINDS.has(section.kind);
}

function normTitle(t) {
  return typeof t === 'string'
    ? t.trim().toLowerCase().replace(/\s+/g, ' ')
    : '';
}

/** All identity keys for one anime row (server DB row shape). */
function identityKeys(item) {
  const keys = [];
  if (item.anilist_id) keys.push(`al:${item.anilist_id}`);
  if (item.id != null) keys.push(`id:${item.id}`);
  for (const field of ['title_en', 'title_ar']) {
    const t = normTitle(item[field]);
    if (t) keys.push(`t:${t}`);
  }
  return keys;
}

/**
 * sections: [{key, titleAr, titleEn, kind, items:[animeRow,...]}, ...]
 * in display order. Returns a new array, same shape, deduped/merged.
 */
function dedupeHomepageSections(sections) {
  const seen = new Set();
  const claim = (items) => {
    const kept = [];
    for (const item of items || []) {
      // Never display a titleless row (broken/imported stub): every
      // shown anime is a real AniList entry or an owner-created title.
      if (!['title_en', 'title_ar', 'title_jp', 'title_alt']
        .some((f) => normTitle(item[f]))) continue;
      const keys = identityKeys(item);
      if (keys.some((k) => seen.has(k))) continue;
      keys.forEach((k) => seen.add(k));
      kept.push(item);
    }
    return kept;
  };

  // Allocate in priority order (stable for equal priority).
  const allocated = sections.map((s, index) => ({ ...s, index, items: [] }));
  [...allocated]
    .sort((a, b) => priorityOf(a) - priorityOf(b) || a.index - b.index)
    .forEach((s) => { s.items = claim(sections[s.index].items); });

  // Rebuild in display order, merging small auto sections.
  const out = [];
  const mergedItems = [];
  let mergedSlot = -1; // position in `out` reserved for «الأنمي»
  for (const s of allocated) {
    if (!s.items.length) continue;
    if (isAuto(s) && s.items.length < MIN_ROW) {
      if (mergedSlot === -1) { mergedSlot = out.length; out.push(null); }
      mergedItems.push(...s.items);
      continue;
    }
    const { index, ...section } = s;
    out.push(section);
  }
  if (mergedItems.length) {
    out[mergedSlot] = {
      key: 'anime', titleAr: 'الأنمي', titleEn: 'Anime',
      kind: 'catalog', items: mergedItems,
    };
  }
  return out.filter(Boolean);
}

module.exports = { dedupeHomepageSections, identityKeys, MIN_ROW };
