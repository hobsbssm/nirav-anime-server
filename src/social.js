'use strict';
/*
 * NIRAV Anime — viewer reviews, comments and Arabic synopsis, additive.
 *
 * Reviews/comments are guest posts (deviceId + display name), keyed by
 * anime_key: the integer id the viewer passes (AniList id or server
 * anime id), stored as a string so both namespaces work unchanged.
 *
 * Arabic synopsis: POST /api/public/synopsis-ar {animeId, text}
 * (also GET/POST /api/public/anime/:id/synopsis-ar). Translates the
 * original synopsis to Arabic via GEMINI_API_KEY with the same model
 * fallback chain as src/ai.js, cached in synopsis_cache keyed by
 * (anime_key, sha256 of the cleaned source text). Any failure (no key,
 * provider error, timeout) returns {synopsisAr:null, cached:false} so
 * the viewer simply shows the original. No external branding in any
 * response.
 */
const crypto = require('node:crypto');

const NAME_MAX = 80;
const REVIEW_BODY_MAX = 2000;
const COMMENT_BODY_MAX = 1000;
const SYNOPSIS_MAX = 8000;       // accepted input length
const SYNOPSIS_SEND_MAX = 6000;  // chars actually sent for translation
const LIST_LIMIT_DEFAULT = 50;
const LIST_LIMIT_MAX = 100;

// Same fallback chain as src/ai.js (models get retired without notice).
const GEMINI_FALLBACKS = ['gemini-3.5-flash-lite', 'gemini-3.5-flash',
  'gemini-2.5-flash-lite', 'gemini-2.0-flash-lite', 'gemini-2.0-flash'];

module.exports = function createSocial(ctx) {
  const { db, now, send, err, readJson } = ctx;

  db.exec(`
  CREATE TABLE IF NOT EXISTS anime_reviews(
    id INTEGER PRIMARY KEY AUTOINCREMENT, anime_key TEXT NOT NULL,
    device_id TEXT NOT NULL, name TEXT NOT NULL,
    rating INTEGER CHECK(rating IS NULL OR (rating >= 1 AND rating <= 10)),
    body TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_anime_reviews_key ON anime_reviews(anime_key, id DESC);
  CREATE TABLE IF NOT EXISTS anime_comments(
    id INTEGER PRIMARY KEY AUTOINCREMENT, anime_key TEXT NOT NULL,
    device_id TEXT NOT NULL, name TEXT NOT NULL,
    body TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_anime_comments_key ON anime_comments(anime_key, id DESC);
  CREATE TABLE IF NOT EXISTS synopsis_cache(
    anime_key TEXT NOT NULL, source_hash TEXT NOT NULL,
    synopsis_ar TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY(anime_key, source_hash));
  `);

  // ---------- helpers ----------
  const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const validDeviceId = (v) => typeof v === 'string' && v.trim().length >= 4 && v.trim().length <= 128;
  // Accept an integer id (AniList or server) as number or numeric string.
  function animeKey(v) {
    if (typeof v === 'number' && Number.isInteger(v) && v > 0) return String(v);
    if (typeof v === 'string' && /^\d{1,12}$/.test(v.trim()) && parseInt(v, 10) > 0)
      return String(parseInt(v, 10));
    return null;
  }
  const listLimit = (q) => Math.min(Math.max(parseInt(q.limit || '', 10) || LIST_LIMIT_DEFAULT, 1), LIST_LIMIT_MAX);

  // rate limiting for public POSTs: per ip+device, sliding window
  const hits = new Map();
  function rateLimited(key, limit, windowMs) {
    const t = Date.now();
    const arr = (hits.get(key) || []).filter((x) => t - x < windowMs);
    if (arr.length >= limit) { hits.set(key, arr); return true; }
    arr.push(t); hits.set(key, arr);
    if (hits.size > 5000) for (const [k, v] of hits) if (!v.length || t - v[v.length - 1] > windowMs) hits.delete(k);
    return false;
  }
  const tooMany = (res) => err(res, 429, 'طلبات كثيرة — انتظر قليلًا وحاول من جديد');

  const reviewView = (r) => ({ id: r.id, name: r.name, rating: r.rating ?? null, body: r.body, createdAt: r.created_at });
  const commentView = (r) => ({ id: r.id, name: r.name, body: r.body, createdAt: r.created_at });

  /** Shared guest-post validation. Returns fields or sends the error. */
  function guestPost(res, b, bodyMax) {
    if (!validDeviceId(b.deviceId)) { err(res, 400, 'deviceId required'); return null; }
    const name = str(b.name, NAME_MAX);
    if (!name) { err(res, 400, 'الاسم مطلوب'); return null; }
    if (typeof b.body !== 'string' || !b.body.trim()) { err(res, 400, 'النص مطلوب'); return null; }
    if (b.body.trim().length > bodyMax) { err(res, 400, `النص أطول من الحد المسموح (${bodyMax} حرف)`); return null; }
    return { deviceId: b.deviceId.trim(), name, body: b.body.trim() };
  }

  // ---------- Arabic synopsis translation ----------
  function cleanSynopsis(text) {
    return String(text)
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"').replace(/&#0?39;|&apos;/gi, "'")
      .replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  }
  const isMostlyArabic = (text) => {
    const letters = text.replace(/[^\p{L}]/gu, '');
    if (!letters.length) return false;
    const arabic = (letters.match(/[\u0600-\u06FF]/g) || []).length;
    return arabic / letters.length > 0.6;
  };

  async function translateOnce(apiKey, model, text) {
    const base = (process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com').replace(/\/$/, '');
    const payload = {
      systemInstruction: { parts: [{ text:
        'You translate anime synopses into clear, natural Modern Standard Arabic. ' +
        'Output ONLY the Arabic translation: no preamble, no quotes, no notes. ' +
        'Keep character and place names transliterated as commonly written in Arabic. ' +
        'Preserve paragraph breaks. Do not add or omit information.' }] },
      contents: [{ role: 'user', parts: [{ text }] }],
      generationConfig: { temperature: 0.2 },
    };
    let r;
    try {
      r = await fetch(`${base}/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30000),
      });
    } catch (e) { e.network = true; throw e; }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = new Error(`translate HTTP ${r.status}`);
      e.status = r.status;
      e.detail = JSON.stringify(data).slice(0, 500);
      throw e;
    }
    const parts = (data.candidates && data.candidates[0] && data.candidates[0].content &&
      data.candidates[0].content.parts) || [];
    return parts.filter((p) => p.text).map((p) => p.text).join('').trim();
  }

  async function translateToArabic(text) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) return null;
    const tried = new Set();
    let model = process.env.AI_MODEL || GEMINI_FALLBACKS[0];
    for (;;) {
      tried.add(model);
      try {
        const out = await translateOnce(apiKey, model, text);
        return out || null;
      } catch (e) {
        const unavailable = e.status === 404 ||
          /no longer available|not found|not supported/i.test(e.detail || '');
        if (!unavailable) throw e;
        const suggested = /models\/([a-z0-9.\-]+)/i.exec(e.detail || '');
        const next = (suggested && !tried.has(suggested[1]) && suggested[1]) ||
          GEMINI_FALLBACKS.find((m) => !tried.has(m));
        if (!next) throw e;
        model = next;
      }
    }
  }

  // Dedupe concurrent translations of the same synopsis.
  const inFlight = new Map();

  async function synopsisAr(req, res, key, rawText) {
    if (!key) { err(res, 400, 'animeId required'); return true; }
    if (typeof rawText !== 'string' || !rawText.trim()) { err(res, 400, 'text required'); return true; }
    if (rawText.length > SYNOPSIS_MAX) { err(res, 400, `النص أطول من الحد المسموح (${SYNOPSIS_MAX} حرف)`); return true; }
    const cleaned = cleanSynopsis(rawText).slice(0, SYNOPSIS_SEND_MAX);
    if (!cleaned) { err(res, 400, 'text required'); return true; }
    if (isMostlyArabic(cleaned)) { send(res, 200, { synopsisAr: cleaned, cached: false }); return true; }

    const hash = crypto.createHash('sha256').update(cleaned).digest('hex');
    const hit = db.prepare('SELECT synopsis_ar FROM synopsis_cache WHERE anime_key=? AND source_hash=?')
      .get(key, hash);
    if (hit) { send(res, 200, { synopsisAr: hit.synopsis_ar, cached: true }); return true; }

    // Only uncached translations are rate-limited (they cost quota).
    if (rateLimited(`synopsis:${req.socket.remoteAddress}`, 60, 60 * 60 * 1000)) { tooMany(res); return true; }

    const flightKey = `${key}:${hash}`;
    if (!inFlight.has(flightKey)) {
      inFlight.set(flightKey, (async () => {
        try {
          const ar = await translateToArabic(cleaned);
          if (!ar) return null;
          db.prepare(`INSERT INTO synopsis_cache(anime_key,source_hash,synopsis_ar,created_at,updated_at)
            VALUES(?,?,?,?,?)
            ON CONFLICT(anime_key,source_hash) DO UPDATE SET synopsis_ar=excluded.synopsis_ar, updated_at=excluded.updated_at`)
            .run(key, hash, ar, now(), now());
          return ar;
        } catch (e) {
          console.error('[synopsis] translation failed:', e.message);
          return null;
        } finally {
          inFlight.delete(flightKey);
        }
      })());
    }
    const ar = await inFlight.get(flightKey);
    send(res, 200, { synopsisAr: ar || null, cached: false });
    return true;
  }

  // ---------- public (viewer) ----------
  async function handlePublic(req, res, p, q) {
    let m = /^\/api\/public\/anime\/(\d+)\/reviews$/.exec(p);
    if (m && req.method === 'GET') {
      const key = animeKey(m[1]);
      const rows = db.prepare('SELECT * FROM anime_reviews WHERE anime_key=? ORDER BY id DESC LIMIT ?')
        .all(key, listLimit(q));
      const agg = db.prepare(`SELECT COUNT(*) c, AVG(rating) avg FROM anime_reviews
        WHERE anime_key=? AND rating IS NOT NULL`).get(key);
      const total = db.prepare('SELECT COUNT(*) c FROM anime_reviews WHERE anime_key=?').get(key).c;
      send(res, 200, { items: rows.map(reviewView), total,
        averageRating: agg.avg == null ? null : Math.round(agg.avg * 10) / 10, ratingsCount: agg.c });
      return true;
    }
    if (m && req.method === 'POST') {
      const key = animeKey(m[1]);
      const b = await readJson(req);
      const post = guestPost(res, b, REVIEW_BODY_MAX);
      if (!post) return true;
      let rating = null;
      if (b.rating !== undefined && b.rating !== null && b.rating !== '') {
        rating = Number(b.rating);
        if (!Number.isInteger(rating) || rating < 1 || rating > 10) {
          err(res, 400, 'التقييم لازم يكون عددًا صحيحًا من 1 إلى 10'); return true;
        }
      }
      if (rateLimited(`review:${req.socket.remoteAddress}:${post.deviceId}`, 10, 60 * 60 * 1000)) {
        tooMany(res); return true;
      }
      const info = db.prepare(`INSERT INTO anime_reviews(anime_key,device_id,name,rating,body,created_at)
        VALUES(?,?,?,?,?,?)`).run(key, post.deviceId, post.name, rating, post.body, now());
      const row = db.prepare('SELECT * FROM anime_reviews WHERE id=?').get(info.lastInsertRowid);
      send(res, 201, { ok: true, item: reviewView(row) });
      return true;
    }

    m = /^\/api\/public\/anime\/(\d+)\/comments$/.exec(p);
    if (m && req.method === 'GET') {
      const key = animeKey(m[1]);
      const rows = db.prepare('SELECT * FROM anime_comments WHERE anime_key=? ORDER BY id DESC LIMIT ?')
        .all(key, listLimit(q));
      const total = db.prepare('SELECT COUNT(*) c FROM anime_comments WHERE anime_key=?').get(key).c;
      send(res, 200, { items: rows.map(commentView), total });
      return true;
    }
    if (m && req.method === 'POST') {
      const key = animeKey(m[1]);
      const b = await readJson(req);
      const post = guestPost(res, b, COMMENT_BODY_MAX);
      if (!post) return true;
      if (rateLimited(`comment:${req.socket.remoteAddress}:${post.deviceId}`, 20, 10 * 60 * 1000)) {
        tooMany(res); return true;
      }
      const info = db.prepare(`INSERT INTO anime_comments(anime_key,device_id,name,body,created_at)
        VALUES(?,?,?,?,?)`).run(key, post.deviceId, post.name, post.body, now());
      const row = db.prepare('SELECT * FROM anime_comments WHERE id=?').get(info.lastInsertRowid);
      send(res, 201, { ok: true, item: commentView(row) });
      return true;
    }

    // Arabic synopsis: canonical POST /api/public/synopsis-ar {animeId, text},
    // plus per-anime GET ?text= / POST {text} aliases.
    if (p === '/api/public/synopsis-ar' && req.method === 'POST') {
      const b = await readJson(req);
      return synopsisAr(req, res, animeKey(b.animeId ?? b.id ?? b.anime_key), b.text);
    }
    m = /^\/api\/public\/anime\/(\d+)\/synopsis-ar$/.exec(p);
    if (m && req.method === 'GET') return synopsisAr(req, res, animeKey(m[1]), q.text);
    if (m && req.method === 'POST') {
      const b = await readJson(req);
      return synopsisAr(req, res, animeKey(m[1]), b.text);
    }
    return false;
  }

  return { handlePublic };
};
