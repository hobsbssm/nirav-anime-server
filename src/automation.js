'use strict';
/*
 * NIRAV Anime — automation layer (owner's own pipeline only).
 * - AniList airing sync: detects newly-aired episodes for catalog anime that
 *   have an anilist_id, creates pending episode entries + admin notification.
 * - Owner ingest: polls sources the OWNER controls (his cloud folder / bucket /
 *   RSS of his own uploads / webhook / local inbox). New files matching the
 *   naming pattern auto-create episode + source records.
 * - Scheduled auto-publish. Viewer new-episode feed + auto-download flags.
 * No third-party content fetching, no scrapers.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

module.exports = function createAutomation(ctx) {
  const { db, now, getSetting, audit, UPLOAD_DIR, PUBLIC_BASE_URL, send, err, readJson, requirePerm, verifyJwt } = ctx;

  db.exec(`
  CREATE TABLE IF NOT EXISTS ingest_sources(
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, name TEXT NOT NULL,
    config TEXT DEFAULT '{}', enabled INTEGER DEFAULT 1, poll_interval_min INTEGER DEFAULT 15,
    last_poll_at TEXT, last_status TEXT, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS ingest_seen(
    id INTEGER PRIMARY KEY AUTOINCREMENT, source_id INTEGER, file_key TEXT NOT NULL,
    result TEXT, created_at TEXT NOT NULL, UNIQUE(source_id, file_key));
  CREATE TABLE IF NOT EXISTS sync_log(
    id INTEGER PRIMARY KEY AUTOINCREMENT, job TEXT NOT NULL, ok INTEGER, detail TEXT, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS admin_notifications(
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT,
    anime_id INTEGER, episode_id INTEGER, is_read INTEGER DEFAULT 0, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS user_follows(
    user_id INTEGER NOT NULL, anime_id INTEGER NOT NULL, auto_download INTEGER DEFAULT 0,
    created_at TEXT NOT NULL, PRIMARY KEY(user_id, anime_id));
  `);
  // migration: anilist_id on anime
  const cols = db.prepare("PRAGMA table_info(anime)").all().map((c) => c.name);
  if (!cols.includes('anilist_id')) db.exec('ALTER TABLE anime ADD COLUMN anilist_id INTEGER');

  function setSetting(k, v) {
    db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));
  }
  function log(job, ok, detail) {
    db.prepare('INSERT INTO sync_log(job,ok,detail,created_at) VALUES(?,?,?,?)').run(job, ok ? 1 : 0, String(detail || '').slice(0, 500), now());
  }
  function notify(kind, title, body, animeId, episodeId) {
    db.prepare('INSERT INTO admin_notifications(kind,title,body,anime_id,episode_id,created_at) VALUES(?,?,?,?,?,?)')
      .run(kind, title, body || null, animeId || null, episodeId || null, now());
  }
  const autoPublish = () => getSetting('auto_publish', '1') === '1';
  // content protection: attach viewer skip segments to episode feed rows
  // (table + anime.is_adult are created/migrated in server.js before this runs)
  function attachSkipSegments(rows, idKey) {
    if (!rows.length) return rows;
    const ids = rows.map((r) => r[idKey]);
    const map = new Map(ids.map((id) => [id, []]));
    for (const seg of db.prepare(`SELECT * FROM episode_skip_segments
        WHERE episode_id IN (${ids.map(() => '?').join(',')}) ORDER BY start_sec, id`).all(...ids))
      if (map.has(seg.episode_id)) map.get(seg.episode_id).push({ id: seg.id,
        episodeId: seg.episode_id, startSec: seg.start_sec, endSec: seg.end_sec,
        type: seg.type, label: seg.label || null });
    return rows.map((r) => ({ ...r, is_adult: r.is_adult ? 1 : 0, isAdult: !!r.is_adult,
      is_flagged: r.is_flagged ? 1 : 0, isFlagged: !!r.is_flagged,
      skipSegments: map.get(r[idKey]) || [] }));
  }

  // ---------- naming pattern matching ----------
  const normalize = (s) => String(s || '').toLowerCase().replace(/[._\-]+/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/[ً-ٰٟ]/g, '');
  function parseFileName(name) {
    const base = name.replace(/\.[a-z0-9]{2,4}$/i, '');
    const quality = (/(2160|1080|720|480|360)p/i.exec(base) || [])[0] || null;
    let m;
    // S01E05 / s1e5
    if ((m = /^(.*?)[ ._-]*s\d{1,2}e(\d{1,4})\b/i.exec(base))) return { title: cleanTitle(m[1]), episode: parseInt(m[2], 10), quality };
    // Title - 05 / Title – الحلقة 5 / Title episode 5 / Title ep05 / Title E05
    if ((m = /^(.*?)[ ._-]+(?:الحلقة|episode|ep|e)?[ ._-]*(\d{1,4})(?:[ ._-]|$)/i.exec(base + ' ')))
      return { title: cleanTitle(m[1]), episode: parseInt(m[2], 10), quality };
    return null;
  }
  function cleanTitle(t) {
    return t.replace(/[._]+/g, ' ').replace(/\s+/g, ' ').replace(/[-–—]+$/, '').trim();
  }
  function matchAnime(title) {
    const n = normalize(title);
    if (!n) return null;
    const all = db.prepare('SELECT * FROM anime WHERE deleted_at IS NULL').all();
    return all.find((a) => [a.title_ar, a.title_en, a.title_jp, a.title_alt].some((t) => t && normalize(t) === n))
      || all.find((a) => [a.title_ar, a.title_en].some((t) => t && (normalize(t).includes(n) || n.includes(normalize(t))))) || null;
  }

  // Ingest one file {name,url,size} from an owner source. Returns result string.
  function ingestFile(source, file) {
    const seen = db.prepare('SELECT id FROM ingest_seen WHERE source_id=? AND file_key=?').get(source.id, file.key || file.url || file.name);
    if (seen) return 'duplicate';
    const mark = (result) => db.prepare('INSERT OR IGNORE INTO ingest_seen(source_id,file_key,result,created_at) VALUES(?,?,?,?)')
      .run(source.id, file.key || file.url || file.name, result, now());
    const parsed = parseFileName(file.name);
    if (!parsed) { mark('unmatched-name'); log('ingest', false, `unmatched name: ${file.name}`); return 'unmatched-name'; }
    let anime = matchAnime(parsed.title);
    if (!anime) {
      if (getSetting('ingest_auto_create_anime', '0') === '1') {
        const info = db.prepare(`INSERT INTO anime(title_en,status,visible,created_at,updated_at) VALUES(?, 'ongoing', 1, ?, ?)`)
          .run(parsed.title, now(), now());
        anime = db.prepare('SELECT * FROM anime WHERE id=?').get(info.lastInsertRowid);
        notify('ingest', 'أنمي جديد أُنشئ تلقائيًا من مكتبتك', parsed.title, anime.id, null);
      } else {
        mark('unmatched-anime');
        notify('ingest', 'ملف جديد لم يُطابق أي أنمي', `${file.name} — أضف الأنمي «${parsed.title}» إلى الكتالوج أو فعّل الإنشاء التلقائي`, null, null);
        return 'unmatched-anime';
      }
    }
    let ep = db.prepare('SELECT * FROM episodes WHERE anime_id=? AND number=?').get(anime.id, parsed.episode);
    const publish = autoPublish();
    if (!ep) {
      const info = db.prepare(`INSERT INTO episodes(anime_id,number,state,created_at,updated_at) VALUES(?,?,?,?,?)`)
        .run(anime.id, parsed.episode, publish ? 'published' : 'review', now(), now());
      ep = db.prepare('SELECT * FROM episodes WHERE id=?').get(info.lastInsertRowid);
    } else if (ep.state === 'pending_source') {
      db.prepare('UPDATE episodes SET state=?, updated_at=? WHERE id=?')
        .run(publish ? 'published' : 'review', now(), ep.id);
    }
    const kind = /\.m3u8(\?|$)/i.test(file.url) ? 'hls' : /\.mpd(\?|$)/i.test(file.url) ? 'dash' : 'direct';
    const existing = db.prepare('SELECT id FROM sources WHERE episode_id=? AND url=?').get(ep.id, file.url);
    if (!existing) {
      db.prepare(`INSERT INTO sources(episode_id,server_name,url,kind,quality,priority,enabled,download_allowed,created_at,updated_at)
        VALUES(?,?,?,?,?,0,1,1,?,?)`).run(ep.id, source.name || 'NIRAV', file.url, kind, parsed.quality || '720p', now(), now());
      // Queue background AI scene-cut analysis («قسم القص والحجب»).
      if (ctx.onSourceCreated) try { ctx.onSourceCreated({ episode_id: ep.id, url: file.url }); } catch {}
    }
    mark(publish ? 'published' : 'review');
    notify('ingest', publish ? 'حلقة جديدة نُشرت تلقائيًا' : 'حلقة جديدة بانتظار المراجعة',
      `${anime.title_ar || anime.title_en} — الحلقة ${parsed.episode}`, anime.id, ep.id);
    log('ingest', true, `${file.name} -> anime ${anime.id} ep ${parsed.episode} (${publish ? 'published' : 'review'})`);
    return publish ? 'published' : 'review';
  }

  // ---------- ingest pollers (owner-controlled sources) ----------
  async function pollRss(source, cfg) {
    const r = await fetch(cfg.url, { headers: { 'User-Agent': 'NIRAV-Anime-Server/1.0' } });
    if (!r.ok) throw new Error('RSS HTTP ' + r.status);
    const xml = await r.text();
    const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1]);
    const files = items.map((it) => {
      const title = (/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/.exec(it) || [])[1] || '';
      const enc = /<enclosure[^>]+url="([^"]+)"/.exec(it);
      const link = (/<link>([\s\S]*?)<\/link>/.exec(it) || [])[1] || '';
      return { name: title.trim(), url: (enc ? enc[1] : link).trim(), key: (enc ? enc[1] : link).trim() };
    }).filter((f) => f.name && f.url);
    return files;
  }
  async function pollDrive(source, cfg) {
    // Owner's Google Drive folder, listed with an API key (folder shared "anyone with link"
    // or key restricted to Drive API). Credentials come from env, never hardcoded.
    const apiKey = process.env.GOOGLE_DRIVE_API_KEY;
    if (!apiKey) throw new Error('GOOGLE_DRIVE_API_KEY env not set');
    if (!cfg.folderId) throw new Error('folderId missing in source config');
    const q = encodeURIComponent(`'${cfg.folderId}' in parents and trashed=false`);
    const url = `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,size,mimeType)&pageSize=200&key=${apiKey}`;
    const r = await fetch(url);
    if (!r.ok) throw new Error('Drive HTTP ' + r.status);
    const data = await r.json();
    return (data.files || []).filter((f) => /video|octet/.test(f.mimeType || '') || /\.(mp4|mkv|webm|m3u8)$/i.test(f.name))
      .map((f) => ({ name: f.name, url: `https://drive.google.com/uc?export=download&id=${f.id}`, key: f.id, size: f.size }));
  }
  function s3Sign(method, urlObj, headers, region, accessKey, secretKey) {
    const nowDate = new Date();
    const amzDate = nowDate.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    headers['x-amz-date'] = amzDate;
    headers['x-amz-content-sha256'] = 'UNSIGNED-PAYLOAD';
    const signedHeaders = Object.keys(headers).sort().join(';');
    const canonicalHeaders = Object.keys(headers).sort().map((k) => `${k}:${headers[k]}\n`).join('');
    const canonical = [method, urlObj.pathname, urlObj.searchParams.toString(), canonicalHeaders, signedHeaders, 'UNSIGNED-PAYLOAD'].join('\n');
    const scope = `${dateStamp}/${region}/s3/aws4_request`;
    const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, crypto.createHash('sha256').update(canonical).digest('hex')].join('\n');
    const k = (key, msg) => crypto.createHmac('sha256', key).update(msg).digest();
    const signingKey = k(k(k(k('AWS4' + secretKey, dateStamp), region), 's3'), 'aws4_request');
    const signature = crypto.createHmac('sha256', signingKey).update(toSign).digest('hex');
    headers.Authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    return headers;
  }
  async function pollS3(source, cfg) {
    // Owner's S3 / Cloudflare R2 bucket prefix. Keys from env only.
    const accessKey = process.env.S3_ACCESS_KEY_ID, secretKey = process.env.S3_SECRET_ACCESS_KEY;
    if (!accessKey || !secretKey) throw new Error('S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY env not set');
    if (!cfg.endpoint || !cfg.bucket) throw new Error('endpoint and bucket required in source config');
    const region = (cfg.region && cfg.region !== 'auto')
      ? cfg.region : require('./persistence').deriveRegion(cfg.endpoint);
    const u = new URL(`${cfg.endpoint.replace(/\/$/, '')}/${cfg.bucket}`);
    u.searchParams.set('list-type', '2');
    if (cfg.prefix) u.searchParams.set('prefix', cfg.prefix);
    const headers = s3Sign('GET', u, { host: u.host }, region, accessKey, secretKey);
    const r = await fetch(u, { headers });
    if (!r.ok) throw new Error('S3 HTTP ' + r.status);
    const xml = await r.text();
    const publicBase = (cfg.publicBaseUrl || `${cfg.endpoint.replace(/\/$/, '')}/${cfg.bucket}`).replace(/\/$/, '');
    return [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map((m) => {
      const key = (/<Key>([\s\S]*?)<\/Key>/.exec(m[1]) || [])[1] || '';
      return { name: path.basename(key), url: `${publicBase}/${key.split('/').map(encodeURIComponent).join('/')}`, key };
    }).filter((f) => /\.(mp4|mkv|webm|m3u8|mpd)$/i.test(f.name));
  }
  function pollInbox(source, cfg) {
    const dir = path.join(UPLOAD_DIR, cfg.folder || 'inbox');
    fs.mkdirSync(dir, { recursive: true });
    const base = PUBLIC_BASE_URL || '';
    return fs.readdirSync(dir).filter((f) => /\.(mp4|mkv|webm|m3u8|mpd)$/i.test(f))
      .map((f) => ({ name: f, url: `${base}/media/${encodeURIComponent((cfg.folder || 'inbox') + '/' + f)}`, key: f }));
  }

  async function pollSource(source) {
    const cfg = (() => { try { return JSON.parse(source.config || '{}'); } catch { return {}; } })();
    let files = [];
    if (source.kind === 'rss') files = await pollRss(source, cfg);
    else if (source.kind === 'drive') files = await pollDrive(source, cfg);
    else if (source.kind === 's3') files = await pollS3(source, cfg);
    else if (source.kind === 'inbox') files = pollInbox(source, cfg);
    else if (source.kind === 'webhook') return { checked: 0, note: 'webhook sources are push-only' };
    else throw new Error('unknown ingest kind ' + source.kind);
    const results = {};
    for (const f of files) { const r = ingestFile(source, f); results[r] = (results[r] || 0) + 1; }
    return { checked: files.length, results };
  }

  // Honest ingest state for the AI assistant / admin UI. Counts and
  // configuration booleans only — never config values or secrets.
  const NO_INGEST_AR = 'ما عندك مجلدات سحابية مربوطة، الحلقات تنضاف بالرفع من موقع الرفع أو تطبيق الإدارة';
  function ingestStatus() {
    const rows = db.prepare('SELECT id,kind,name,enabled,last_poll_at,last_status,config FROM ingest_sources ORDER BY id').all();
    const sources = rows.map((s) => {
      let cfg = {}; try { cfg = JSON.parse(s.config || '{}'); } catch {}
      const configured = s.kind === 'drive' ? !!cfg.folderId
        : s.kind === 's3' ? !!(cfg.endpoint && cfg.bucket)
        : s.kind === 'rss' ? !!cfg.url
        : true; // webhook / inbox need no per-source config
      return { id: s.id, kind: s.kind, name: s.name, enabled: !!s.enabled,
        configured, lastPollAt: s.last_poll_at, lastStatus: s.last_status };
    });
    const byKind = {};
    for (const s of sources) byKind[s.kind] = (byKind[s.kind] || 0) + 1;
    const seen = db.prepare(`SELECT result, COUNT(*) c FROM ingest_seen GROUP BY result`).all();
    const seenByResult = Object.fromEntries(seen.map((r) => [r.result, r.c]));
    const lastRun = db.prepare(`SELECT job,ok,detail,created_at FROM sync_log
      WHERE job IN ('ingest-run','ingest') ORDER BY id DESC LIMIT 1`).get() || null;
    const enabledSources = sources.filter((s) => s.enabled).length;
    return {
      configured: enabledSources > 0,
      totalSources: sources.length,
      enabledSources,
      byKind,
      sources,
      envConfigured: {
        driveApiKey: !!process.env.GOOGLE_DRIVE_API_KEY,
        s3Keys: !!(process.env.S3_ACCESS_KEY_ID && process.env.S3_SECRET_ACCESS_KEY),
        webhookSecret: !!(process.env.INGEST_WEBHOOK_SECRET || getSetting('ingest_webhook_secret', '')),
      },
      filesSeenTotal: seen.reduce((a, r) => a + r.c, 0),
      importedTotal: (seenByResult.published || 0) + (seenByResult.review || 0),
      seenByResult,
      lastRun,
      note: enabledSources === 0 ? NO_INGEST_AR : undefined,
    };
  }

  // Structured, count-verified result — callers (esp. the AI assistant)
  // must report THESE numbers, never claim success beyond them.
  async function runIngest(force = false) {
    const sources = db.prepare('SELECT * FROM ingest_sources WHERE enabled=1').all();
    const out = { configured: sources.length > 0, enabledSources: sources.length,
      checkedFiles: 0, imported: 0, published: 0, results: {}, perSource: [] };
    if (!sources.length) { out.note = NO_INGEST_AR; return out; }
    for (const s of sources) {
      const due = force || !s.last_poll_at ||
        (Date.now() - new Date(s.last_poll_at).getTime()) >= (s.poll_interval_min || 15) * 60000;
      if (!due) { out.perSource.push({ name: s.name, kind: s.kind, skippedNotDue: true, checked: 0 }); continue; }
      try {
        const r = await pollSource(s);
        db.prepare('UPDATE ingest_sources SET last_poll_at=?, last_status=? WHERE id=?')
          .run(now(), `ok: checked ${r.checked} ${JSON.stringify(r.results || {})}`.slice(0, 300), s.id);
        out.checkedFiles += r.checked || 0;
        for (const [k, v] of Object.entries(r.results || {})) out.results[k] = (out.results[k] || 0) + v;
        out.perSource.push({ name: s.name, kind: s.kind, checked: r.checked || 0, results: r.results || {} });
      } catch (e) {
        db.prepare('UPDATE ingest_sources SET last_poll_at=?, last_status=? WHERE id=?').run(now(), 'error: ' + e.message, s.id);
        log('ingest', false, `${s.name}: ${e.message}`);
        out.perSource.push({ name: s.name, kind: s.kind, checked: 0, error: e.message });
      }
    }
    out.published = out.results.published || 0;
    out.imported = out.published + (out.results.review || 0);
    const ran = out.perSource.filter((s) => !s.skippedNotDue);
    if (ran.length) log('ingest-run', true,
      `checked ${out.checkedFiles} imported ${out.imported} ${JSON.stringify(out.results)}`);
    return out;
  }

  // ---------- AniList airing sync ----------
  async function runAniListSync(fetchImpl) {
    const doFetch = fetchImpl || fetch;
    if (getSetting('anilist_sync_enabled', '1') !== '1') return { skipped: true };
    const catalog = db.prepare('SELECT * FROM anime WHERE anilist_id IS NOT NULL AND deleted_at IS NULL').all();
    if (!catalog.length) { log('anilist-sync', true, 'no catalog anime with anilist_id'); return { checked: 0 }; }
    let created = 0;
    for (const anime of catalog) {
      try {
        const query = 'query($id:Int){Media(id:$id,type:ANIME){episodes status nextAiringEpisode{episode airingAt}}}';
        const r = await doFetch('https://graphql.anilist.co', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query, variables: { id: anime.anilist_id } }),
        });
        if (!r.ok) throw new Error('AniList HTTP ' + r.status);
        const data = await r.json();
        const media = data && data.data && data.data.Media;
        if (!media) continue;
        const aired = media.nextAiringEpisode ? media.nextAiringEpisode.episode - 1
          : (media.status === 'FINISHED' ? (media.episodes || 0) : 0);
        const maxExisting = db.prepare('SELECT MAX(number) m FROM episodes WHERE anime_id=?').get(anime.id).m || 0;
        for (let n = Math.floor(maxExisting) + 1; n <= aired; n++) {
          const exists = db.prepare('SELECT id FROM episodes WHERE anime_id=? AND number=?').get(anime.id, n);
          if (exists) continue;
          const info = db.prepare(`INSERT INTO episodes(anime_id,number,state,created_at,updated_at) VALUES(?,?,'pending_source',?,?)`)
            .run(anime.id, n, now(), now());
          created++;
          notify('new_episode', 'حلقة جديدة صدرت — بانتظار المصدر',
            `${anime.title_ar || anime.title_en} — الحلقة ${n} صدرت، ارفعها إلى مجلدك السحابي وستُنشر تلقائيًا`,
            anime.id, Number(info.lastInsertRowid));
        }
        if (media.nextAiringEpisode) {
          const nextN = media.nextAiringEpisode.episode;
          const release = new Date(media.nextAiringEpisode.airingAt * 1000).toISOString();
          const ex = db.prepare('SELECT id FROM episodes WHERE anime_id=? AND number=?').get(anime.id, nextN);
          if (!ex) db.prepare(`INSERT INTO episodes(anime_id,number,state,release_date,scheduled_at,created_at,updated_at)
            VALUES(?,?,'scheduled',?,?,?,?)`).run(anime.id, nextN, release, release, now(), now());
          else db.prepare('UPDATE episodes SET release_date=? WHERE id=?').run(release, ex.id);
        }
        if (media.episodes && anime.episode_count !== media.episodes)
          db.prepare('UPDATE anime SET episode_count=?, updated_at=? WHERE id=?').run(media.episodes, now(), anime.id);
      } catch (e) {
        log('anilist-sync', false, `${anime.title_en || anime.id}: ${e.message}`);
      }
    }
    log('anilist-sync', true, `checked ${catalog.length}, pending episodes created ${created}`);
    setSetting('anilist_last_sync_at', now());
    return { checked: catalog.length, created };
  }

  // ---------- scheduled auto-publish ----------
  function runScheduledPublish() {
    const due = db.prepare(`SELECT e.id, e.anime_id, e.number FROM episodes e
      WHERE e.state='scheduled' AND e.scheduled_at IS NOT NULL AND e.scheduled_at<=?
      AND EXISTS (SELECT 1 FROM sources s WHERE s.episode_id=e.id AND s.enabled=1)`).all(now());
    for (const ep of due) {
      db.prepare("UPDATE episodes SET state='published', updated_at=? WHERE id=?").run(now(), ep.id);
      const a = db.prepare('SELECT title_ar,title_en FROM anime WHERE id=?').get(ep.anime_id);
      notify('published', 'حلقة نُشرت تلقائيًا في موعدها', `${a ? (a.title_ar || a.title_en) : ''} — الحلقة ${ep.number}`, ep.anime_id, ep.id);
    }
    if (due.length) log('scheduled-publish', true, `published ${due.length}`);
    return { published: due.length };
  }

  // ---------- scheduler ----------
  let timer = null;
  function startScheduler() {
    if (timer) return;
    const tick = async () => {
      try { runScheduledPublish(); } catch (e) { log('scheduler', false, e.message); }
      try { await runIngest(); } catch (e) { log('scheduler', false, e.message); }
      const intervalMin = parseInt(getSetting('anilist_sync_interval_min', '60'), 10) || 60;
      const last = getSetting('anilist_last_sync_at', '');
      if (!last || Date.now() - new Date(last).getTime() >= intervalMin * 60000) {
        try { await runAniListSync(); } catch (e) { log('scheduler', false, e.message); }
      }
    };
    timer = setInterval(tick, 60000);
    if (timer.unref) timer.unref();
    setTimeout(tick, 5000).unref?.();
  }

  // ---------- HTTP handlers ----------
  async function handlePublic(req, res, p, q) {
    // owner webhook ingest (push): secret via env INGEST_WEBHOOK_SECRET or setting
    if (p === '/api/ingest/webhook' && req.method === 'POST') {
      const secret = process.env.INGEST_WEBHOOK_SECRET || getSetting('ingest_webhook_secret', '');
      if (!secret || req.headers['x-nirav-secret'] !== secret) { err(res, 401, 'bad webhook secret'); return true; }
      const b = await readJson(req);
      let source = db.prepare("SELECT * FROM ingest_sources WHERE kind='webhook' AND enabled=1 ORDER BY id LIMIT 1").get();
      if (!source) {
        const info = db.prepare(`INSERT INTO ingest_sources(kind,name,config,created_at) VALUES('webhook','Webhook','{}',?)`).run(now());
        source = db.prepare('SELECT * FROM ingest_sources WHERE id=?').get(info.lastInsertRowid);
      }
      const files = Array.isArray(b.files) ? b.files : [b];
      const results = files.filter((f) => f && f.name && f.url).map((f) => ({ name: f.name, result: ingestFile(source, f) }));
      send(res, 200, { ok: true, results });
      return true;
    }
    // viewer follows + auto-download flags
    const userAuth = () => {
      const h = req.headers.authorization || '';
      if (!h.startsWith('Bearer ')) return null;
      const pl = verifyJwt(h.slice(7));
      return pl && pl.kind === 'user' ? pl.sub : null;
    };
    if (p === '/api/public/users/me/follows' && req.method === 'GET') {
      const uid = userAuth(); if (!uid) { err(res, 401, 'unauthorized'); return true; }
      const rows = db.prepare(`SELECT f.anime_id, f.auto_download, a.title_ar, a.title_en, a.poster_url
        FROM user_follows f JOIN anime a ON a.id=f.anime_id WHERE f.user_id=?`).all(uid);
      send(res, 200, { items: rows }); return true;
    }
    if (p === '/api/public/users/me/follows' && req.method === 'POST') {
      const uid = userAuth(); if (!uid) { err(res, 401, 'unauthorized'); return true; }
      const b = await readJson(req);
      if (!b.animeId) { err(res, 400, 'animeId required'); return true; }
      db.prepare(`INSERT INTO user_follows(user_id,anime_id,auto_download,created_at) VALUES(?,?,?,?)
        ON CONFLICT(user_id,anime_id) DO UPDATE SET auto_download=excluded.auto_download`)
        .run(uid, b.animeId, b.autoDownload ? 1 : 0, now());
      send(res, 200, { ok: true }); return true;
    }
    let m = /^\/api\/public\/users\/me\/follows\/(\d+)$/.exec(p);
    if (m && req.method === 'DELETE') {
      const uid = userAuth(); if (!uid) { err(res, 401, 'unauthorized'); return true; }
      db.prepare('DELETE FROM user_follows WHERE user_id=? AND anime_id=?').run(uid, m[1]);
      send(res, 200, { ok: true }); return true;
    }
    // viewer new-episode feed: published episodes (followed first) since a timestamp
    if (p === '/api/public/new-episodes' && req.method === 'GET') {
      const since = q.since || new Date(Date.now() - 7 * 864e5).toISOString();
      const uid = userAuth();
      const rows = db.prepare(`SELECT e.id episode_id, e.anime_id, e.number, e.title, e.created_at published_at,
          a.title_ar, a.title_en, a.poster_url, a.is_adult, e.is_flagged,
          ${uid ? '(SELECT auto_download FROM user_follows f WHERE f.user_id=? AND f.anime_id=e.anime_id)' : 'NULL'} auto_download,
          ${uid ? 'EXISTS(SELECT 1 FROM user_follows f WHERE f.user_id=? AND f.anime_id=e.anime_id)' : '0'} followed
        FROM episodes e JOIN anime a ON a.id=e.anime_id
        WHERE e.state='published' AND e.updated_at>=? AND a.visible=1 AND a.deleted_at IS NULL
          AND EXISTS (SELECT 1 FROM sources s WHERE s.episode_id=e.id AND s.enabled=1)
        ORDER BY followed DESC, e.updated_at DESC LIMIT 100`).all(...(uid ? [uid, uid, since] : [since]));
      send(res, 200, { items: attachSkipSegments(rows, 'episode_id'), serverTime: now() }); return true;
    }
    if (p === '/api/public/notifications' && req.method === 'GET') {
      const uid = userAuth();
      // broadcast notifications written by admin (audience all, or followers of a linked anime)
      const since = q.since || '1970-01-01T00:00:00.000Z';
      const deviceId = typeof q.deviceId === 'string' && q.deviceId ? q.deviceId.slice(0, 128) : null;
      const broadcasts = db.prepare(`SELECT n.*,
          EXISTS(SELECT 1 FROM notification_reads r WHERE r.notification_id=n.id
            AND ((? IS NOT NULL AND r.user_id=?) OR (? IS NOT NULL AND r.device_id=?))) is_read
        FROM broadcast_notifications n
        WHERE n.created_at>? AND (n.audience='all'
          OR (? IS NOT NULL AND n.audience='followers' AND EXISTS(
            SELECT 1 FROM user_follows f WHERE f.user_id=? AND f.anime_id=n.anime_id)))
        ORDER BY n.id DESC LIMIT 100`)
        .all(uid, uid, deviceId, deviceId, since, uid, uid)
        .map((n) => ({ id: n.id, title: n.title, body: n.body, imageUrl: n.image_url,
          animeId: n.anime_id, episodeId: n.episode_id, audience: n.audience,
          isRead: n.is_read === 1, createdAt: n.created_at }));
      const announcements = db.prepare("SELECT * FROM announcements WHERE published=1 AND (scheduled_at IS NULL OR scheduled_at<=?) ORDER BY id DESC LIMIT 20").all(now());
      let newEpisodes = [];
      if (uid) {
        newEpisodes = db.prepare(`SELECT e.id episode_id, e.anime_id, e.number, a.title_ar, a.title_en, a.is_adult, e.is_flagged, f.auto_download, e.updated_at
          FROM episodes e JOIN anime a ON a.id=e.anime_id JOIN user_follows f ON f.anime_id=e.anime_id AND f.user_id=?
          WHERE e.state='published' AND EXISTS (SELECT 1 FROM sources s WHERE s.episode_id=e.id AND s.enabled=1)
          ORDER BY e.updated_at DESC LIMIT 50`).all(uid);
        newEpisodes = attachSkipSegments(newEpisodes, 'episode_id');
      }
      send(res, 200, { broadcasts, announcements, newEpisodes, serverTime: now() }); return true;
    }
    return false;
  }

  async function handleAdmin(req, res, p, q) {
    if (p === '/api/admin/automation' && req.method === 'GET') {
      const a = requirePerm(req, res, 'settings'); if (!a) return true;
      send(res, 200, {
        settings: {
          anilistSyncEnabled: getSetting('anilist_sync_enabled', '1') === '1',
          anilistSyncIntervalMin: parseInt(getSetting('anilist_sync_interval_min', '60'), 10),
          anilistLastSyncAt: getSetting('anilist_last_sync_at', null),
          autoPublish: autoPublish(),
          ingestAutoCreateAnime: getSetting('ingest_auto_create_anime', '0') === '1',
          webhookConfigured: !!(process.env.INGEST_WEBHOOK_SECRET || getSetting('ingest_webhook_secret', '')),
          driveConfigured: !!process.env.GOOGLE_DRIVE_API_KEY,
          s3Configured: !!(process.env.S3_ACCESS_KEY_ID && process.env.S3_SECRET_ACCESS_KEY),
        },
        sources: db.prepare('SELECT * FROM ingest_sources ORDER BY id').all(),
        pendingEpisodes: db.prepare("SELECT COUNT(*) c FROM episodes WHERE state='pending_source'").get().c,
        reviewEpisodes: db.prepare("SELECT COUNT(*) c FROM episodes WHERE state='review'").get().c,
        unreadNotifications: db.prepare('SELECT COUNT(*) c FROM admin_notifications WHERE is_read=0').get().c,
        recentLogs: db.prepare('SELECT * FROM sync_log ORDER BY id DESC LIMIT 30').all(),
      });
      return true;
    }
    if (p === '/api/admin/automation' && req.method === 'PUT') {
      const a = requirePerm(req, res, 'settings'); if (!a) return true;
      const b = await readJson(req);
      if (b.anilistSyncEnabled !== undefined) setSetting('anilist_sync_enabled', b.anilistSyncEnabled ? '1' : '0');
      if (b.anilistSyncIntervalMin !== undefined) setSetting('anilist_sync_interval_min', Math.max(5, parseInt(b.anilistSyncIntervalMin, 10) || 60));
      if (b.autoPublish !== undefined) setSetting('auto_publish', b.autoPublish ? '1' : '0');
      if (b.ingestAutoCreateAnime !== undefined) setSetting('ingest_auto_create_anime', b.ingestAutoCreateAnime ? '1' : '0');
      if (b.ingestWebhookSecret !== undefined) setSetting('ingest_webhook_secret', b.ingestWebhookSecret);
      audit(a, 'automation.settings', Object.keys(b).join(','), 'ok', req.socket.remoteAddress);
      send(res, 200, { ok: true }); return true;
    }
    let m = /^\/api\/admin\/automation\/run\/(anilist|ingest|scheduled)$/.exec(p);
    if (m && req.method === 'POST') {
      const a = requirePerm(req, res, 'settings'); if (!a) return true;
      let result;
      if (m[1] === 'anilist') result = await runAniListSync();
      else if (m[1] === 'ingest') result = await runIngest(true); // manual = force poll
      else result = runScheduledPublish();
      audit(a, 'automation.run', m[1], 'ok', req.socket.remoteAddress);
      send(res, 200, { ok: true, result }); return true;
    }
    if (p === '/api/admin/ingest-sources' && req.method === 'GET') {
      const a = requirePerm(req, res, 'settings'); if (!a) return true;
      send(res, 200, { items: db.prepare('SELECT * FROM ingest_sources ORDER BY id').all() }); return true;
    }
    if (p === '/api/admin/ingest-sources' && req.method === 'POST') {
      const a = requirePerm(req, res, 'settings'); if (!a) return true;
      const b = await readJson(req);
      if (!['drive', 's3', 'rss', 'webhook', 'inbox'].includes(b.kind) || !b.name) { err(res, 400, 'kind (drive|s3|rss|webhook|inbox) and name required'); return true; }
      const info = db.prepare('INSERT INTO ingest_sources(kind,name,config,enabled,poll_interval_min,created_at) VALUES(?,?,?,?,?,?)')
        .run(b.kind, b.name, JSON.stringify(b.config || {}), b.enabled === false ? 0 : 1, b.pollIntervalMin || 15, now());
      audit(a, 'ingest-source.create', b.name, 'ok', req.socket.remoteAddress);
      send(res, 201, db.prepare('SELECT * FROM ingest_sources WHERE id=?').get(info.lastInsertRowid)); return true;
    }
    m = /^\/api\/admin\/ingest-sources\/(\d+)$/.exec(p);
    if (m && (req.method === 'PUT' || req.method === 'DELETE')) {
      const a = requirePerm(req, res, 'settings'); if (!a) return true;
      if (req.method === 'DELETE') {
        db.prepare('DELETE FROM ingest_sources WHERE id=?').run(m[1]);
        audit(a, 'ingest-source.delete', m[1], 'ok', req.socket.remoteAddress);
        send(res, 200, { ok: true }); return true;
      }
      const b = await readJson(req);
      const cur = db.prepare('SELECT * FROM ingest_sources WHERE id=?').get(m[1]);
      if (!cur) { err(res, 404, 'not found'); return true; }
      db.prepare('UPDATE ingest_sources SET name=?, config=?, enabled=?, poll_interval_min=? WHERE id=?')
        .run(b.name || cur.name, b.config !== undefined ? JSON.stringify(b.config) : cur.config,
          b.enabled !== undefined ? (b.enabled ? 1 : 0) : cur.enabled,
          b.pollIntervalMin || cur.poll_interval_min, m[1]);
      audit(a, 'ingest-source.update', m[1], 'ok', req.socket.remoteAddress);
      send(res, 200, db.prepare('SELECT * FROM ingest_sources WHERE id=?').get(m[1])); return true;
    }
    if (p === '/api/admin/notifications' && req.method === 'GET') {
      const a = requirePerm(req, res, 'dashboard'); if (!a) return true;
      send(res, 200, { items: db.prepare('SELECT * FROM admin_notifications ORDER BY id DESC LIMIT 100').all() }); return true;
    }
    if (p === '/api/admin/notifications/read-all' && req.method === 'POST') {
      const a = requirePerm(req, res, 'dashboard'); if (!a) return true;
      db.prepare('UPDATE admin_notifications SET is_read=1 WHERE is_read=0').run();
      send(res, 200, { ok: true }); return true;
    }
    if (p === '/api/admin/automation/logs' && req.method === 'GET') {
      const a = requirePerm(req, res, 'settings'); if (!a) return true;
      send(res, 200, { items: db.prepare('SELECT * FROM sync_log ORDER BY id DESC LIMIT 100').all() }); return true;
    }
    return false;
  }

  return { handlePublic, handleAdmin, startScheduler, runAniListSync, runIngest, runScheduledPublish, ingestFile, parseFileName, ingestStatus, NO_INGEST_AR };
};
