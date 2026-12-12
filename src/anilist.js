'use strict';
/*
 * AniList metadata search (titles/posters/synopsis only — no streams).
 * Used by the web upload center + admin app so the owner can find ANY
 * anime by name, not only titles already in the local catalog.
 * ANILIST_API_URL env override exists for tests (mock GraphQL server).
 */
const FIELDS = `id title{romaji english native} description(asHtml:false) season seasonYear
  format status episodes duration genres averageScore isAdult
  studios(isMain:true){nodes{name}} coverImage{extraLarge large} bannerImage`;

function apiUrl() {
  return process.env.ANILIST_API_URL || 'https://graphql.anilist.co';
}

async function gql(query, variables, fetchImpl) {
  const doFetch = fetchImpl || fetch;
  const r = await doFetch(apiUrl(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error('AniList HTTP ' + r.status);
  const data = await r.json();
  if (data.errors) throw new Error('AniList: ' + data.errors.map((e) => e.message).join('; '));
  return data.data;
}

const stripHtml = (s) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

async function search(q, fetchImpl) {
  const data = await gql(
    `query($s:String){Page(perPage:12){media(search:$s,type:ANIME,sort:SEARCH_MATCH){${FIELDS}}}}`,
    { s: q }, fetchImpl);
  return (data && data.Page && data.Page.media) || [];
}

async function byId(id, fetchImpl) {
  const data = await gql(`query($id:Int){Media(id:$id,type:ANIME){${FIELDS}}}`, { id }, fetchImpl);
  return data ? data.Media : null;
}

// Shape returned to web/admin clients (posters included for result cards).
function toResult(m) {
  return {
    anilistId: m.id,
    titleRomaji: (m.title && m.title.romaji) || null,
    titleEnglish: (m.title && m.title.english) || null,
    titleNative: (m.title && m.title.native) || null,
    posterUrl: (m.coverImage && (m.coverImage.extraLarge || m.coverImage.large)) || null,
    bannerUrl: m.bannerImage || null,
    year: m.seasonYear || null,
    season: m.season ? String(m.season).toLowerCase() : null,
    format: m.format || null,
    status: m.status || null,
    episodes: m.episodes || null,
    genres: m.genres || [],
    rating: m.averageScore ? m.averageScore / 10 : null,
    isAdult: !!m.isAdult,
    synopsis: stripHtml(m.description).slice(0, 600) || null,
  };
}

// Local catalog row (anime table columns) from an AniList media object.
function toAnimeRow(m, titleAr) {
  return {
    title_ar: titleAr || null,
    title_en: (m.title && (m.title.english || m.title.romaji)) || null,
    title_jp: (m.title && m.title.native) || null,
    title_alt: (m.title && m.title.romaji) || null,
    synopsis: stripHtml(m.description).slice(0, 2000) || null,
    year: m.seasonYear || null,
    season: m.season ? String(m.season).toLowerCase() : null,
    type: m.format || 'TV',
    genres: JSON.stringify(m.genres || []),
    studio: (m.studios && m.studios.nodes && m.studios.nodes[0] && m.studios.nodes[0].name) || null,
    rating: m.averageScore ? m.averageScore / 10 : null,
    episode_count: m.episodes || null,
    status: m.status === 'RELEASING' ? 'ongoing'
      : m.status === 'NOT_YET_RELEASED' ? 'upcoming' : 'completed',
    poster_url: (m.coverImage && (m.coverImage.extraLarge || m.coverImage.large)) || null,
    banner_url: m.bannerImage || null,
    anilist_id: m.id,
    is_adult: m.isAdult ? 1 : 0,
  };
}

module.exports = { search, byId, toResult, toAnimeRow, stripHtml };
