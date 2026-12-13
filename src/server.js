'use strict';
/*
 * NIRAV Anime — backend server (owner library platform).
 * Zero npm dependencies: Node >= 22 built-ins only (node:http, node:sqlite, node:crypto).
 * Manages the OWNER's catalog and authorized sources only.
 * No scrapers, no third-party stream aggregation, no fake data.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = parseInt(process.env.PORT || '3000', 10);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(DATA_DIR, 'uploads');
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'nirav.db'));
db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');

// ---------- schema ----------
db.exec(`
CREATE TABLE IF NOT EXISTS admins(
  id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'admin', active INTEGER NOT NULL DEFAULT 1,
  must_change_password INTEGER NOT NULL DEFAULT 0, token_version INTEGER NOT NULL DEFAULT 1,
  failed_logins INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, last_login_at TEXT);
CREATE TABLE IF NOT EXISTS anime(
  id INTEGER PRIMARY KEY AUTOINCREMENT, title_ar TEXT, title_en TEXT, title_jp TEXT, title_alt TEXT,
  synopsis TEXT, year INTEGER, season TEXT, type TEXT DEFAULT 'TV', genres TEXT DEFAULT '[]',
  studio TEXT, rating REAL, episode_count INTEGER, status TEXT DEFAULT 'ongoing',
  poster_url TEXT, banner_url TEXT, featured INTEGER DEFAULT 0, rank INTEGER DEFAULT 0,
  visible INTEGER DEFAULT 1, downloads_enabled INTEGER DEFAULT 1, is_adult INTEGER DEFAULT 0, deleted_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS episodes(
  id INTEGER PRIMARY KEY AUTOINCREMENT, anime_id INTEGER NOT NULL REFERENCES anime(id),
  number REAL NOT NULL, title TEXT, release_date TEXT, duration_min INTEGER, thumbnail_url TEXT,
  op_start INTEGER, op_end INTEGER, ed_start INTEGER, ed_end INTEGER,
  state TEXT DEFAULT 'published', scheduled_at TEXT, special INTEGER DEFAULT 0,
  downloads_enabled INTEGER DEFAULT 1, is_flagged INTEGER DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sources(
  id INTEGER PRIMARY KEY AUTOINCREMENT, episode_id INTEGER NOT NULL REFERENCES episodes(id),
  server_name TEXT NOT NULL, url TEXT NOT NULL, kind TEXT DEFAULT 'direct', quality TEXT DEFAULT '720p',
  priority INTEGER DEFAULT 0, enabled INTEGER DEFAULT 1, download_allowed INTEGER DEFAULT 1,
  last_test_at TEXT, last_test_ok INTEGER, last_test_ms INTEGER, fail_count INTEGER DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS subtitles(
  id INTEGER PRIMARY KEY AUTOINCREMENT, episode_id INTEGER NOT NULL REFERENCES episodes(id),
  language TEXT NOT NULL, format TEXT DEFAULT 'srt', url TEXT NOT NULL, offset_ms INTEGER DEFAULT 0,
  enabled INTEGER DEFAULT 1, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS homepage_sections(
  id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE NOT NULL, title_ar TEXT, title_en TEXT,
  kind TEXT DEFAULT 'anime_list', anime_ids TEXT DEFAULT '[]', sort_order INTEGER DEFAULT 0,
  visible INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS announcements(
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT DEFAULT 'general', title TEXT NOT NULL, body TEXT,
  image_url TEXT, audience TEXT DEFAULT 'all', anime_id INTEGER, episode_id INTEGER,
  scheduled_at TEXT, published INTEGER DEFAULT 1, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL, status TEXT DEFAULT 'active', created_at TEXT NOT NULL, last_seen_at TEXT);
CREATE TABLE IF NOT EXISTS events(
  id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, anime_id INTEGER, episode_id INTEGER,
  user_id INTEGER, quality TEXT, device TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit_log(
  id INTEGER PRIMARY KEY AUTOINCREMENT, admin_id INTEGER, admin_name TEXT, action TEXT NOT NULL,
  target TEXT, result TEXT DEFAULT 'ok', ip TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS broadcast_notifications(
  id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, body TEXT,
  image_url TEXT, anime_id INTEGER, episode_id INTEGER,
  audience TEXT NOT NULL DEFAULT 'all', sent_by INTEGER, sent_by_name TEXT,
  created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS notification_reads(
  id INTEGER PRIMARY KEY AUTOINCREMENT, notification_id INTEGER NOT NULL
    REFERENCES broadcast_notifications(id) ON DELETE CASCADE,
  user_id INTEGER, device_id TEXT, read_at TEXT NOT NULL,
  UNIQUE(notification_id, user_id, device_id));
CREATE TABLE IF NOT EXISTS login_history(
  id INTEGER PRIMARY KEY AUTOINCREMENT, admin_id INTEGER, username TEXT, ok INTEGER, ip TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS devices(
  device_id TEXT PRIMARY KEY, fcm_token TEXT, platform TEXT DEFAULT 'android',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_devices_fcm_token ON devices(fcm_token);
CREATE TABLE IF NOT EXISTS episode_skip_segments(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  episode_id INTEGER NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  start_sec REAL NOT NULL, end_sec REAL NOT NULL,
  type TEXT NOT NULL DEFAULT 'adult', label TEXT, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_skip_segments_episode ON episode_skip_segments(episode_id, start_sec);
`);

// employee records migration (additive): full name, mobile, granular permissions
{
  const cols = db.prepare('PRAGMA table_info(admins)').all().map((c) => c.name);
  if (!cols.includes('full_name')) db.exec('ALTER TABLE admins ADD COLUMN full_name TEXT');
  if (!cols.includes('mobile')) db.exec('ALTER TABLE admins ADD COLUMN mobile TEXT');
  if (!cols.includes('permissions')) db.exec('ALTER TABLE admins ADD COLUMN permissions TEXT');
}
// content-protection migration (additive): adult flag on anime for
// existing/restored DBs (skip-segments table is CREATE IF NOT EXISTS above,
// so a B2 snapshot restore simply gains both on next boot).
{
  const cols = db.prepare('PRAGMA table_info(anime)').all().map((c) => c.name);
  if (!cols.includes('is_adult')) db.exec('ALTER TABLE anime ADD COLUMN is_adult INTEGER DEFAULT 0');
  const epCols = db.prepare('PRAGMA table_info(episodes)').all().map((c) => c.name);
  if (!epCols.includes('is_flagged')) db.exec('ALTER TABLE episodes ADD COLUMN is_flagged INTEGER DEFAULT 0');
}
// google sign-in migration (additive): stable Google subject id per viewer
{
  const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!cols.includes('google_sub')) db.exec('ALTER TABLE users ADD COLUMN google_sub TEXT');
  if (!cols.includes('display_name')) db.exec('ALTER TABLE users ADD COLUMN display_name TEXT');
}

// JWT secret: env or generated once and persisted in DB (never in source).
let JWT_SECRET = process.env.JWT_SECRET || '';
if (!JWT_SECRET) {
  const row = db.prepare("SELECT value FROM settings WHERE key='_jwt_secret'").get();
  if (row) JWT_SECRET = row.value;
  else {
    JWT_SECRET = crypto.randomBytes(48).toString('hex');
    db.prepare("INSERT INTO settings(key,value) VALUES('_jwt_secret',?)").run(JWT_SECRET);
  }
}

const now = () => new Date().toISOString();
const ROLES = ['super_admin', 'admin', 'anime_manager', 'episode_manager', 'streaming_manager', 'moderator', 'analytics_viewer'];
const PERMS = {
  super_admin: ['*'],
  admin: ['dashboard', 'anime', 'episodes', 'sources', 'subtitles', 'homepage', 'announcements', 'notifications', 'users', 'analytics', 'audit', 'settings', 'upload', 'monitoring', 'ai', 'support'],
  anime_manager: ['dashboard', 'anime', 'homepage', 'ai'],
  episode_manager: ['dashboard', 'episodes', 'subtitles', 'upload', 'ai'],
  streaming_manager: ['dashboard', 'sources', 'subtitles', 'monitoring', 'ai'],
  moderator: ['dashboard', 'users', 'announcements', 'notifications', 'ai', 'support'],
  analytics_viewer: ['dashboard', 'analytics'],
};
const ALL_PERMS = ['dashboard', 'anime', 'episodes', 'sources', 'subtitles', 'homepage',
  'announcements', 'notifications', 'users', 'analytics', 'audit', 'settings', 'upload', 'monitoring', 'ai', 'support'];
function can(roleOrAdmin, perm) {
  const role = typeof roleOrAdmin === 'string' ? roleOrAdmin : roleOrAdmin.role;
  if (role === 'super_admin') return true;
  // granular per-employee permission toggles override role defaults when set
  if (typeof roleOrAdmin === 'object' && roleOrAdmin.permissions) {
    try { const list = JSON.parse(roleOrAdmin.permissions); if (Array.isArray(list)) return list.includes(perm); } catch {}
  }
  return (PERMS[role] || []).includes('*') || (PERMS[role] || []).includes(perm);
}

// ---------- crypto helpers ----------
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.pbkdf2Sync(pw, salt, 210000, 32, 'sha256');
  return `pbkdf2$210000$${salt.toString('base64')}$${hash.toString('base64')}`;
}
function verifyPassword(pw, stored) {
  try {
    const [, iter, saltB64, hashB64] = stored.split('$');
    const hash = crypto.pbkdf2Sync(pw, Buffer.from(saltB64, 'base64'), parseInt(iter, 10), 32, 'sha256');
    return crypto.timingSafeEqual(hash, Buffer.from(hashB64, 'base64'));
  } catch { return false; }
}
const b64u = (buf) => Buffer.from(buf).toString('base64url');
function signJwt(payload, ttlSec) {
  const head = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64u(JSON.stringify({ ...payload, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + ttlSec }));
  const sig = crypto.createHmac('sha256', JWT_SECRET).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}
function verifyJwt(token) {
  try {
    const [head, body, sig] = token.split('.');
    const expect = crypto.createHmac('sha256', JWT_SECRET).update(`${head}.${body}`).digest('base64url');
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch { return null; }
}

// ---------- http helpers ----------
const stats = { startedAt: Date.now(), requests: 0, errors: 0 };
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS' });
  res.end(body);
}
const err = (res, code, msg) => { stats.errors++; send(res, code, { error: msg }); };
function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  return JSON.parse(buf.toString('utf8'));
}
function audit(admin, action, target, result, ip) {
  db.prepare('INSERT INTO audit_log(admin_id,admin_name,action,target,result,ip,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(admin ? admin.id : null, admin ? admin.username : null, action, target || null, result || 'ok', ip || null, now());
}
function getSetting(key, def) {
  const r = db.prepare('SELECT value FROM settings WHERE key=?').get(key);
  return r ? r.value : def;
}
function publicAnime(a) {
  return { ...a, genres: safeJson(a.genres, []), is_adult: a.is_adult ? 1 : 0, isAdult: !!a.is_adult };
}

// ---------- content protection: episode skip segments ----------
// Viewer auto-skips [startSec,endSec] during playback (adult/immoral scenes).
const SKIP_SEGMENT_TYPES = ['adult', 'immoral', 'other'];
const segmentView = (r) => ({ id: r.id, episodeId: r.episode_id,
  startSec: r.start_sec, endSec: r.end_sec, type: r.type, label: r.label || null,
  source: r.source || 'manual', confidence: r.confidence ?? null,
  status: r.status || 'approved', reviewed: !!r.reviewed });
// Viewers only ever receive APPROVED segments: low-confidence AI cuts
// wait for owner review in «قسم القص والحجب» (src/analyze.js).
function skipSegmentsFor(episodeId) {
  return db.prepare(`SELECT * FROM episode_skip_segments WHERE episode_id=?
    AND COALESCE(status,'approved')='approved' ORDER BY start_sec, id`)
    .all(episodeId).map(segmentView);
}
function skipSegmentsByEpisode(episodeIds) {
  const map = new Map(episodeIds.map((id) => [id, []]));
  if (!episodeIds.length) return map;
  const rows = db.prepare(`SELECT * FROM episode_skip_segments
    WHERE episode_id IN (${episodeIds.map(() => '?').join(',')})
      AND COALESCE(status,'approved')='approved' ORDER BY start_sec, id`).all(...episodeIds);
  for (const r of rows) if (map.has(r.episode_id)) map.get(r.episode_id).push(segmentView(r));
  return map;
}
// Episode-level flag: flagged + segments = play with auto-skip (cut);
// flagged + NO segments = viewer blocks that episode only. Protection is
// always on for everyone; there is no disable toggle.
const episodeView = (ep) => ({ ...ep, is_flagged: ep.is_flagged ? 1 : 0, isFlagged: !!ep.is_flagged });
const withSkipSegments = (ep) => ({ ...episodeView(ep), skipSegments: skipSegmentsFor(ep.id) });
function safeJson(s, def) { try { return JSON.parse(s); } catch { return def; } }

// rate limiting (login): per ip+username
const loginAttempts = new Map();
function rateLimited(key) {
  const t = Date.now(); const arr = (loginAttempts.get(key) || []).filter((x) => t - x < 15 * 60 * 1000);
  loginAttempts.set(key, arr);
  return arr.length >= 10;
}
function recordAttempt(key) {
  const arr = loginAttempts.get(key) || []; arr.push(Date.now()); loginAttempts.set(key, arr);
}

function authAdmin(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return null;
  const p = verifyJwt(h.slice(7));
  if (!p || p.kind !== 'admin') return null;
  const admin = db.prepare('SELECT * FROM admins WHERE id=? AND active=1').get(p.sub);
  if (!admin || admin.token_version !== p.tv) return null;
  return admin;
}
function requirePerm(req, res, perm) {
  const admin = authAdmin(req);
  if (!admin) { err(res, 401, 'unauthorized'); return null; }
  if (!can(admin, perm)) { err(res, 403, 'forbidden'); return null; }
  return admin;
}

// AI content protection («قسم القص والحجب»): background analysis cuts
// only sexual/immoral scenes; episodes are never blocked whole and
// publish/playback never waits for analysis. See src/analyze.js.
const analyze = require('./analyze').createAnalyze({
  db, now, audit, send, err, readJson, requirePerm,
  uploadDir: UPLOAD_DIR, dataDir: DATA_DIR, publicBaseUrl: PUBLIC_BASE_URL,
  onChanged: () => require('./persistence').scheduleSnapshot(2000) });
const automation = require('./automation')({ db, now, getSetting, audit, UPLOAD_DIR, PUBLIC_BASE_URL, send, err, readJson, requirePerm, verifyJwt,
  onSourceCreated: (src) => analyze.onSourceLinked(src) });
// AI assistant («مساعد نيراف الذكي») — purely additive, automation untouched.
const ai = require('./ai')({ db, now, audit, send, err, readJson, requirePerm, can, dashboardData, automation, getSetting,
  onSourceCreated: (src) => analyze.onSourceLinked(src) });
// Prayer-time lock + maintenance mode (viewer app-state) — additive.
const appstate = require('./appstate')({ db, getSetting, audit, send, err, readJson, requirePerm });
// FCM instant push for broadcasts — additive, inert without credentials.
const fcm = require('./fcm').createFcm({ db });
// AniList metadata search for upload assignment (find ANY anime by name).
const anilist = require('./anilist');
const { dedupeHomepageSections } = require('./homepage');

// ---------- employee WhatsApp welcome ----------
function normalizeMobile(mobile) {
  let d = String(mobile || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 9 && d.startsWith('7')) d = '967' + d; // Yemen local format
  return d;
}
function genTempPassword() {
  return 'Nirav-' + crypto.randomBytes(4).toString('hex') + '-' + crypto.randomInt(100, 999);
}
function whatsappMessage(emp, tempPassword, req) {
  const base = PUBLIC_BASE_URL || `http://${req.headers.host}`;
  return [
    `أهلًا ${emp.full_name || emp.username} 👋`,
    'تم إنشاء حسابك في لوحة إدارة NIRAV Anime.',
    '',
    `رابط السيرفر: ${base}`,
    `اسم المستخدم: ${emp.username}`,
    `كلمة المرور المؤقتة: ${tempPassword}`,
    `الدور: ${emp.role}`,
    '',
    'خطوات أول دخول:',
    '1) افتح تطبيق «إدارة نيراف أنمي» وأدخل رابط السيرفر أعلاه.',
    '2) سجّل دخولك باسم المستخدم وكلمة المرور المؤقتة.',
    '3) سيطلب منك التطبيق تعيين كلمة مرور جديدة فورًا — عيّنها واحفظها.',
    '',
    '⚠️ لا تشارك بيانات الدخول مع أي شخص. كلمة المرور مؤقتة وتتغير عند أول دخول.',
  ].join('\n');
}
async function sendWhatsAppCloud(emp, tempPassword, req) {
  const token = process.env.WHATSAPP_TOKEN, phoneId = process.env.WHATSAPP_PHONE_ID;
  if (!token || !phoneId) return { configured: false, sent: false };
  const to = normalizeMobile(emp.mobile);
  if (!to) return { configured: true, sent: false, error: 'no mobile number' };
  const template = process.env.WHATSAPP_TEMPLATE;
  const base = PUBLIC_BASE_URL || `http://${req.headers.host}`;
  const payload = template
    ? { messaging_product: 'whatsapp', to, type: 'template',
        template: { name: template, language: { code: process.env.WHATSAPP_TEMPLATE_LANG || 'ar' },
          components: [{ type: 'body', parameters: [
            { type: 'text', text: emp.full_name || emp.username },
            { type: 'text', text: emp.username },
            { type: 'text', text: tempPassword },
            { type: 'text', text: base }] }] } }
    : { messaging_product: 'whatsapp', to, type: 'text',
        text: { body: whatsappMessage(emp, tempPassword, req) } };
  try {
    const r = await fetch(`https://graph.facebook.com/v21.0/${phoneId}/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return { configured: true, sent: false, error: JSON.stringify(data).slice(0, 200) };
    return { configured: true, sent: true, messageId: data.messages && data.messages[0] && data.messages[0].id };
  } catch (e) { return { configured: true, sent: false, error: String(e.message || e).slice(0, 200) }; }
}
async function whatsappPayload(emp, tempPassword, req, admin, ip) {
  const message = whatsappMessage(emp, tempPassword, req);
  const digits = normalizeMobile(emp.mobile);
  const cloud = await sendWhatsAppCloud(emp, tempPassword, req);
  audit(admin, 'staff.whatsapp_send', emp.username, cloud.sent ? 'cloud-sent' : (cloud.configured ? 'cloud-failed' : 'wa-me-link'), ip);
  return { message, waMeUrl: digits ? `https://wa.me/${digits}?text=${encodeURIComponent(message)}` : null,
    cloudConfigured: cloud.configured, cloudSent: cloud.sent, cloudError: cloud.error || null };
}

// generic CRUD helper
function crud(table, fields, opts = {}) {
  return {
    list(req, res, q) {
      const where = []; const args = [];
      if (opts.softDelete) where.push('deleted_at IS NULL');
      for (const f of (opts.filters || [])) if (q[f] !== undefined) { where.push(`${f}=?`); args.push(q[f]); }
      if (opts.search && q.search) {
        where.push(`(${opts.search.map((c) => `${c} LIKE ?`).join(' OR ')})`);
        opts.search.forEach(() => args.push(`%${q.search}%`));
      }
      const limit = Math.min(parseInt(q.limit || '100', 10) || 100, 500);
      const offset = parseInt(q.offset || '0', 10) || 0;
      const sql = `SELECT * FROM ${table} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${opts.order || 'id DESC'} LIMIT ? OFFSET ?`;
      const rows = db.prepare(sql).all(...args, limit, offset);
      const total = db.prepare(`SELECT COUNT(*) c FROM ${table} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`).get(...args).c;
      send(res, 200, { items: rows.map(opts.map || ((r) => r)), total });
    },
    get(req, res, id) {
      const row = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id);
      if (!row) return err(res, 404, 'not found');
      send(res, 200, (opts.map || ((r) => r))(row));
    },
    create(req, res, body, admin) {
      if (body.isAdult !== undefined && body.is_adult === undefined) body.is_adult = body.isAdult ? 1 : 0;
      if (typeof body.is_adult === 'boolean') body.is_adult = body.is_adult ? 1 : 0;
      if (body.isFlagged !== undefined && body.is_flagged === undefined) body.is_flagged = body.isFlagged ? 1 : 0;
      if (typeof body.is_flagged === 'boolean') body.is_flagged = body.is_flagged ? 1 : 0;
      const cols = fields.filter((f) => body[f] !== undefined);
      if (opts.required) for (const r of opts.required) if (body[r] === undefined || body[r] === '') return err(res, 400, `missing ${r}`);
      const vals = cols.map((f) => (f === 'genres' && Array.isArray(body[f])) ? JSON.stringify(body[f]) : body[f]);
      const stamps = (opts.stamps === false ? [] : (opts.stamps || ['created_at', 'updated_at'])).filter((c) => !cols.includes(c));
      const allCols = [...cols, ...stamps]; const allVals = [...vals, ...stamps.map(() => now())];
      const info = db.prepare(`INSERT INTO ${table}(${allCols.join(',')}) VALUES(${allCols.map(() => '?').join(',')})`).run(...allVals);
      audit(admin, `${table}.create`, String(info.lastInsertRowid), 'ok', req.socket.remoteAddress);
      const row = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(info.lastInsertRowid);
      if (opts.after) opts.after(row);
      send(res, 201, (opts.map || ((r) => r))(row));
    },
    update(req, res, id, body, admin) {
      if (body.isAdult !== undefined && body.is_adult === undefined) body.is_adult = body.isAdult ? 1 : 0;
      if (typeof body.is_adult === 'boolean') body.is_adult = body.is_adult ? 1 : 0;
      if (body.isFlagged !== undefined && body.is_flagged === undefined) body.is_flagged = body.isFlagged ? 1 : 0;
      if (typeof body.is_flagged === 'boolean') body.is_flagged = body.is_flagged ? 1 : 0;
      const cols = fields.filter((f) => body[f] !== undefined);
      if (!cols.length) return err(res, 400, 'nothing to update');
      const sets = cols.map((f) => `${f}=?`);
      const vals = cols.map((f) => (f === 'genres' && Array.isArray(body[f])) ? JSON.stringify(body[f]) : body[f]);
      if (opts.stamps === undefined) { sets.push('updated_at=?'); vals.push(now()); }
      const info = db.prepare(`UPDATE ${table} SET ${sets.join(',')} WHERE id=?`).run(...vals, id);
      if (!info.changes) return err(res, 404, 'not found');
      audit(admin, `${table}.update`, String(id), 'ok', req.socket.remoteAddress);
      const row = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id);
      if (opts.after) opts.after(row);
      send(res, 200, (opts.map || ((r) => r))(row));
    },
    remove(req, res, id, admin) {
      let info;
      if (opts.softDelete) info = db.prepare(`UPDATE ${table} SET deleted_at=? WHERE id=? AND deleted_at IS NULL`).run(now(), id);
      else info = db.prepare(`DELETE FROM ${table} WHERE id=?`).run(id);
      if (!info.changes) return err(res, 404, 'not found');
      audit(admin, `${table}.delete`, String(id), 'ok', req.socket.remoteAddress);
      send(res, 200, { ok: true });
    },
  };
}

const animeCrud = crud('anime',
  ['title_ar', 'title_en', 'title_jp', 'title_alt', 'synopsis', 'year', 'season', 'type', 'genres', 'studio', 'rating', 'episode_count', 'status', 'poster_url', 'banner_url', 'featured', 'rank', 'visible', 'downloads_enabled', 'anilist_id', 'is_adult'],
  { softDelete: true, search: ['title_ar', 'title_en', 'title_jp'], map: publicAnime, order: 'rank ASC, id DESC' });
const episodeCrud = crud('episodes',
  ['anime_id', 'number', 'title', 'release_date', 'duration_min', 'thumbnail_url', 'op_start', 'op_end', 'ed_start', 'ed_end', 'state', 'scheduled_at', 'special', 'downloads_enabled', 'is_flagged'],
  { required: ['anime_id', 'number'], filters: ['anime_id', 'state'], order: 'anime_id ASC, number ASC', map: episodeView });
const sourceCrud = crud('sources',
  ['episode_id', 'server_name', 'url', 'kind', 'quality', 'priority', 'enabled', 'download_allowed'],
  { required: ['episode_id', 'server_name', 'url'], filters: ['episode_id', 'enabled'], order: 'priority ASC, id ASC',
    // Attaching a source publishes the episode immediately and queues
    // background AI scene-cut analysis (never blocks publish/playback).
    after: (row) => { publishSourcedEpisodes(row.episode_id); analyze.onSourceLinked(row); } });
const subtitleCrud = crud('subtitles',
  ['episode_id', 'language', 'format', 'url', 'offset_ms', 'enabled'],
  { required: ['episode_id', 'language', 'url'], filters: ['episode_id'], stamps: ['created_at'] });
const announcementCrud = crud('announcements',
  ['kind', 'title', 'body', 'image_url', 'audience', 'anime_id', 'episode_id', 'scheduled_at', 'published'],
  { required: ['title'], order: 'id DESC', stamps: ['created_at'] });
const sectionCrud = crud('homepage_sections',
  ['key', 'title_ar', 'title_en', 'kind', 'anime_ids', 'sort_order', 'visible'],
  { required: ['key'], stamps: false, order: 'sort_order ASC' });

// default homepage sections (structure only, no fake content)
if (db.prepare('SELECT COUNT(*) c FROM homepage_sections').get().c === 0) {
  const ins = db.prepare('INSERT INTO homepage_sections(key,title_ar,title_en,kind,anime_ids,sort_order,visible) VALUES(?,?,?,?,?,?,1)');
  [['hero', 'المميز', 'Featured', 'hero'], ['latest', 'أحدث الحلقات', 'Latest Episodes', 'latest_episodes'],
   ['popular', 'الأكثر مشاهدة', 'Most Watched', 'popular'], ['seasonal', 'أنمي الموسم', 'Seasonal', 'seasonal'],
   ['upcoming', 'القادم قريبًا', 'Upcoming', 'upcoming'], ['top_rated', 'الأعلى تقييمًا', 'Top Rated', 'top_rated']]
    .forEach((s, i) => ins.run(s[0], s[1], s[2], s[3], '[]', i));
}

// Uploaded = visible immediately (owner order): any episode that has an
// enabled source must be published — no extra steps/approvals. Sweeps
// episodes stuck in pending_source/review (e.g. created by AniList sync
// before the upload landed) at boot and whenever a source is attached.
function publishSourcedEpisodes(episodeId) {
  const sql = `UPDATE episodes SET state='published', updated_at=?
    WHERE state IN ('pending_source','review')
      AND EXISTS (SELECT 1 FROM sources s WHERE s.episode_id=episodes.id AND s.enabled=1)
      ${episodeId ? 'AND id=?' : ''}`;
  const info = episodeId
    ? db.prepare(sql).run(now(), episodeId)
    : db.prepare(sql).run(now());
  return info.changes;
}
publishSourcedEpisodes();

function dashboardData() {
  const c = (sql, ...a) => db.prepare(sql).get(...a).c;
  const today = new Date().toISOString().slice(0, 10);
  const weekAgo = new Date(Date.now() - 7 * 864e5).toISOString();
  return {
    totalUsers: c('SELECT COUNT(*) c FROM users'),
    activeUsers7d: c('SELECT COUNT(DISTINCT user_id) c FROM events WHERE user_id IS NOT NULL AND created_at>=?', weekAgo),
    totalAnime: c('SELECT COUNT(*) c FROM anime WHERE deleted_at IS NULL'),
    totalEpisodes: c('SELECT COUNT(*) c FROM episodes'),
    totalSources: c('SELECT COUNT(*) c FROM sources'),
    totalDownloads: c("SELECT COUNT(*) c FROM events WHERE type='download'"),
    totalStreams: c("SELECT COUNT(*) c FROM events WHERE type='stream_start'"),
    streamFailures: c("SELECT COUNT(*) c FROM events WHERE type='stream_fail'"),
    downloadFailures: c("SELECT COUNT(*) c FROM events WHERE type='download_fail'"),
    newUsersToday: c('SELECT COUNT(*) c FROM users WHERE substr(created_at,1,10)=?', today),
    newUsersWeek: c('SELECT COUNT(*) c FROM users WHERE created_at>=?', weekAgo),
    mostWatched: db.prepare(`SELECT a.id,a.title_ar,a.title_en,a.poster_url,COUNT(e.id) views FROM events e
      JOIN anime a ON a.id=e.anime_id WHERE e.type IN ('view','stream_start') GROUP BY a.id ORDER BY views DESC LIMIT 10`).all(),
    mostWatchedEpisodes: db.prepare(`SELECT ep.id,ep.number,ep.anime_id,COUNT(e.id) views FROM events e
      JOIN episodes ep ON ep.id=e.episode_id WHERE e.type IN ('view','stream_start') GROUP BY ep.id ORDER BY views DESC LIMIT 10`).all(),
    dailyActive: db.prepare(`SELECT substr(created_at,1,10) day, COUNT(DISTINCT user_id) users, COUNT(*) events
      FROM events WHERE created_at>=? GROUP BY day ORDER BY day`).all(new Date(Date.now() - 30 * 864e5).toISOString()),
    qualityDistribution: db.prepare(`SELECT quality, COUNT(*) c FROM events WHERE quality IS NOT NULL GROUP BY quality`).all(),
    apiStatus: 'ok', dbStatus: 'ok', uptimeSec: Math.floor((Date.now() - stats.startedAt) / 1000),
  };
}

const MIME = { '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.webm': 'video/webm', '.m3u8': 'application/vnd.apple.mpegurl',
  '.ts': 'video/mp2t', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
  '.srt': 'text/plain; charset=utf-8', '.vtt': 'text/vtt; charset=utf-8' };

const persistence = require('./persistence');
// Chunked resumable uploads + permanent B2 media storage. The old
// single-POST upload buffered whole ~367 MB episodes in RAM and died
// at 100% on Render free (~512 MB) — see src/uploads.js.
const media = require('./media').createMedia();
const MAX_UPLOAD_BYTES = parseInt(process.env.MAX_UPLOAD_MB || '2048', 10) * 1024 * 1024;
const uploads = require('./uploads').createUploads({
  uploadDir: UPLOAD_DIR, media, maxBytes: MAX_UPLOAD_BYTES,
  mimeFor: (name) => MIME[path.extname(name).toLowerCase()] || 'application/octet-stream',
});
// Support / complaints («الشكاوى والبلاغات») — additive, see src/support.js.
const support = require('./support')({ db, now, audit, send, err, readJson, requirePerm,
  fcm, uploads, publicBaseUrl: PUBLIC_BASE_URL });
// Viewer reviews/comments + Arabic synopsis translation — additive, see src/social.js.
const social = require('./social')({ db, now, send, err, readJson });
const server = http.createServer(async (req, res) => {
  stats.requests++;
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  // Any successful admin mutation → debounced DB snapshot within
  // seconds, so a deploy can never again land in the 5-minute window
  // and wipe the admin account/catalog (live incident 2026-12-12).
  if (req.method !== 'GET' && (p.startsWith('/api/admin/') || p.startsWith('/api/public/support/') ||
      p.startsWith('/api/public/anime/') || p === '/api/public/synopsis-ar')) {
    res.on('finish', () => {
      if (res.statusCode >= 200 && res.statusCode < 300) persistence.scheduleSnapshot(2000);
    });
  }
  const q = Object.fromEntries(url.searchParams);
  const ip = req.socket.remoteAddress;
  try {
    if (req.method === 'OPTIONS') return send(res, 200, { ok: true });
    if (p === '/' || p === '/api/health') {
      return send(res, 200, { service: 'nirav-anime-server', status: 'ok', version: '1.2.0',
        setupRequired: db.prepare('SELECT COUNT(*) c FROM admins').get().c === 0,
        maintenance: getSetting('maintenance_mode', '0') === '1',
        push: { configured: fcm.configured(),
          devices: db.prepare('SELECT COUNT(*) c FROM devices').get().c,
          lastPush: fcm.lastPush() },
        backup: persistence.getStatus(),
        media: media.getStatus(),
        analysis: analyze.getStatus(),
        upload: { chunked: true, chunkBytes: 8 * 1024 * 1024,
          maxUploadBytes: MAX_UPLOAD_BYTES } });
    }

    // ---- web upload center (static, same server, no extra hosting) ----
    if (req.method === 'GET' && (p === '/admin' || p === '/admin.html' || p === '/admin/logo.png')) {
      const isLogo = p === '/admin/logo.png';
      const file = path.join(__dirname, '..', 'public', isLogo ? 'logo.png' : 'admin.html');
      if (!fs.existsSync(file)) return err(res, 404, 'not found');
      res.writeHead(200, { 'Content-Type': isLogo ? 'image/png' : 'text/html; charset=utf-8',
        'Cache-Control': isLogo ? 'public, max-age=86400' : 'no-cache' });
      return fs.createReadStream(file).pipe(res);
    }

    // ---- media files (uploaded owner files, Range streaming) ----
    if (p.startsWith('/media/') && req.method === 'GET') {
      const name = path.basename(decodeURIComponent(p.slice(7)));
      const file = path.join(UPLOAD_DIR, name);
      if (!fs.existsSync(file)) {
        // Permanent copy lives in B2 (local disk is ephemeral): proxy
        // the signed GET, passing the viewer's Range through, streamed.
        if (media.configured()) {
          try {
            const r = await media.getObject(name, req.headers.range);
            if (r) {
              const headers = { 'Content-Type':
                  MIME[path.extname(name).toLowerCase()] || 'application/octet-stream',
                'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*' };
              for (const h of ['content-length', 'content-range'])
                if (r.headers.get(h)) headers[h] = r.headers.get(h);
              res.writeHead(r.status === 206 ? 206 : 200, headers);
              if (r.body) return require('node:stream').Readable.fromWeb(r.body).pipe(res);
              return res.end();
            }
          } catch (e) { console.error('[media] proxy failed:', e.message); }
        }
        return err(res, 404, 'not found');
      }
      const size = fs.statSync(file).size;
      const type = MIME[path.extname(name).toLowerCase()] || 'application/octet-stream';
      const range = req.headers.range;
      if (range) {
        const m = /bytes=(\d*)-(\d*)/.exec(range);
        let start = m[1] ? parseInt(m[1], 10) : 0;
        let end = m[2] ? parseInt(m[2], 10) : size - 1;
        if (start >= size) { res.writeHead(416); return res.end(); }
        end = Math.min(end, size - 1);
        res.writeHead(206, { 'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${size}`,
          'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, 'Access-Control-Allow-Origin': '*' });
        return fs.createReadStream(file, { start, end }).pipe(res);
      }
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': size, 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*' });
      return fs.createReadStream(file).pipe(res);
    }

    // ================= PUBLIC API (viewer app) =================
    if (await appstate.handlePublic(req, res, p)) return;
    if (await automation.handlePublic(req, res, p, q)) return;
    if (await support.handlePublic(req, res, p, q)) return;
    if (await social.handlePublic(req, res, p, q)) return;
    if (p === '/api/public/homepage' && req.method === 'GET') {
      const sections = db.prepare('SELECT * FROM homepage_sections WHERE visible=1 ORDER BY sort_order').all();
      const raw = sections.map((s) => {
        let items = [];
        if (s.kind === 'hero') {
          items = db.prepare('SELECT * FROM anime WHERE visible=1 AND deleted_at IS NULL AND featured=1 ORDER BY rank,id DESC LIMIT 10').all();
          // Owner library prominent: no featured picks -> newest published uploads lead.
          if (!items.length) items = db.prepare(`SELECT a.* FROM anime a JOIN episodes e ON e.anime_id=a.id
            WHERE a.visible=1 AND a.deleted_at IS NULL AND e.state='published'
            GROUP BY a.id ORDER BY MAX(e.updated_at) DESC LIMIT 10`).all();
        }
        else if (s.kind === 'popular') items = db.prepare(`SELECT a.* FROM anime a LEFT JOIN events e ON e.anime_id=a.id AND e.type IN ('view','stream_start')
          WHERE a.visible=1 AND a.deleted_at IS NULL GROUP BY a.id ORDER BY COUNT(e.id) DESC LIMIT 20`).all();
        else if (s.kind === 'top_rated') items = db.prepare('SELECT * FROM anime WHERE visible=1 AND deleted_at IS NULL ORDER BY rating DESC LIMIT 20').all();
        else if (s.kind === 'upcoming') items = db.prepare("SELECT * FROM anime WHERE visible=1 AND deleted_at IS NULL AND status='upcoming' ORDER BY id DESC LIMIT 20").all();
        else if (s.kind === 'latest_episodes') items = db.prepare(`SELECT a.* FROM anime a JOIN episodes e ON e.anime_id=a.id
          WHERE a.visible=1 AND a.deleted_at IS NULL AND e.state='published' GROUP BY a.id ORDER BY MAX(e.updated_at) DESC LIMIT 20`).all();
        else if (s.kind === 'seasonal') items = db.prepare("SELECT * FROM anime WHERE visible=1 AND deleted_at IS NULL AND status='ongoing' ORDER BY id DESC LIMIT 20").all();
        else { const ids = safeJson(s.anime_ids, []); if (ids.length) items = db.prepare(`SELECT * FROM anime WHERE id IN (${ids.map(() => '?').join(',')}) AND visible=1 AND deleted_at IS NULL`).all(...ids); }
        return { key: s.key, titleAr: s.title_ar, titleEn: s.title_en, kind: s.kind, items };
      });
      // One appearance per anime (latest > hero > popular > seasonal >
      // top_rated > upcoming); auto rows left with <3 distinct items
      // merge into a single «الأنمي» row instead of repeating the same
      // lone poster in every row. See src/homepage.js.
      const out = dedupeHomepageSections(raw)
        .map((s) => ({ ...s, items: s.items.map(publicAnime) }));
      const announcements = db.prepare("SELECT * FROM announcements WHERE published=1 AND (scheduled_at IS NULL OR scheduled_at<=?) ORDER BY id DESC LIMIT 10").all(now());
      return send(res, 200, { sections: out, announcements,
        settings: { appName: getSetting('app_name', 'NIRAV Anime'), maintenance: getSetting('maintenance_mode', '0') === '1',
          downloadsEnabled: getSetting('downloads_enabled', '1') === '1' } });
    }
    if (p === '/api/public/anime' && req.method === 'GET') {
      // Titleless stub rows are never displayed publicly.
      const where = ['visible=1', 'deleted_at IS NULL',
        "(COALESCE(TRIM(title_ar),'')<>'' OR COALESCE(TRIM(title_en),'')<>'' OR COALESCE(TRIM(title_jp),'')<>'' OR COALESCE(TRIM(title_alt),'')<>'')"];
      const args = [];
      if (q.search) { where.push('(title_ar LIKE ? OR title_en LIKE ? OR title_jp LIKE ? OR title_alt LIKE ?)'); for (let i = 0; i < 4; i++) args.push(`%${q.search}%`); }
      if (q.genre) { where.push('genres LIKE ?'); args.push(`%"${q.genre}"%`); }
      if (q.year) { where.push('year=?'); args.push(parseInt(q.year, 10)); }
      if (q.season) { where.push('season=?'); args.push(q.season); }
      if (q.status) { where.push('status=?'); args.push(q.status); }
      if (q.type) { where.push('type=?'); args.push(q.type); }
      const limit = Math.min(parseInt(q.limit || '30', 10) || 30, 100);
      const offset = ((parseInt(q.page || '1', 10) || 1) - 1) * limit;
      const rows = db.prepare(`SELECT * FROM anime WHERE ${where.join(' AND ')} ORDER BY rank ASC, id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
      const total = db.prepare(`SELECT COUNT(*) c FROM anime WHERE ${where.join(' AND ')}`).get(...args).c;
      return send(res, 200, { items: rows.map(publicAnime), total, page: parseInt(q.page || '1', 10) || 1 });
    }
    let m = /^\/api\/public\/anime\/(\d+)$/.exec(p);
    if (m && req.method === 'GET') {
      const a = db.prepare('SELECT * FROM anime WHERE id=? AND visible=1 AND deleted_at IS NULL').get(m[1]);
      if (!a) return err(res, 404, 'not found');
      const episodeRows = db.prepare(`SELECT e.*, (SELECT COUNT(*) FROM sources s WHERE s.episode_id=e.id AND s.enabled=1) source_count
        FROM episodes e WHERE e.anime_id=? AND e.state='published' AND (e.scheduled_at IS NULL OR e.scheduled_at<=?) ORDER BY e.number`).all(m[1], now());
      const segMap = skipSegmentsByEpisode(episodeRows.map((e) => e.id));
      const episodes = episodeRows.map((e) => ({ ...episodeView(e), skipSegments: segMap.get(e.id) || [] }));
      return send(res, 200, { ...publicAnime(a), episodes });
    }
    m = /^\/api\/public\/episodes\/(\d+)\/sources$/.exec(p);
    if (m && req.method === 'GET') {
      const ep = db.prepare("SELECT * FROM episodes WHERE id=? AND state='published'").get(m[1]);
      if (!ep) return err(res, 404, 'not found');
      const sources = db.prepare('SELECT id,server_name,url,kind,quality,priority,download_allowed FROM sources WHERE episode_id=? AND enabled=1 ORDER BY priority,id').all(m[1]);
      const subtitles = db.prepare('SELECT id,language,format,url,offset_ms FROM subtitles WHERE episode_id=? AND enabled=1').all(m[1]);
      const skipSegments = skipSegmentsFor(ep.id);
      const parent = db.prepare('SELECT is_adult FROM anime WHERE id=?').get(ep.anime_id);
      return send(res, 200, { episode: withSkipSegments(ep), skipSegments,
        isFlagged: !!ep.is_flagged,
        isAdult: !!(parent && parent.is_adult), sources, subtitles,
        downloadsEnabled: getSetting('downloads_enabled', '1') === '1' && ep.downloads_enabled === 1 });
    }
    if (p === '/api/public/schedule' && req.method === 'GET') {
      const rows = db.prepare(`SELECT e.*, a.title_ar, a.title_en, a.poster_url, a.is_adult FROM episodes e JOIN anime a ON a.id=e.anime_id
        WHERE e.release_date IS NOT NULL AND a.visible=1 AND a.deleted_at IS NULL ORDER BY e.release_date DESC LIMIT 200`).all();
      const segMap = skipSegmentsByEpisode(rows.map((e) => e.id));
      return send(res, 200, { items: rows.map((e) => ({ ...episodeView(e), is_adult: e.is_adult ? 1 : 0,
        isAdult: !!e.is_adult, skipSegments: segMap.get(e.id) || [] })) });
    }
    if (p === '/api/public/announcements' && req.method === 'GET') {
      return send(res, 200, { items: db.prepare("SELECT * FROM announcements WHERE published=1 AND (scheduled_at IS NULL OR scheduled_at<=?) ORDER BY id DESC LIMIT 50").all(now()) });
    }
    if (p === '/api/public/devices' && req.method === 'POST') {
      // Viewer registers/refreshes its FCM token for instant push.
      const b = await readJson(req);
      const deviceId = typeof b.deviceId === 'string' ? b.deviceId.trim().slice(0, 128) : '';
      const fcmToken = typeof b.fcmToken === 'string' ? b.fcmToken.trim() : '';
      const platform = typeof b.platform === 'string' && b.platform ? b.platform.slice(0, 32) : 'android';
      if (!deviceId) return err(res, 400, 'deviceId required');
      if (!fcmToken || fcmToken.length > 4096) return err(res, 400, 'valid fcmToken required');
      // One token belongs to one device: drop stale rows holding this token.
      db.prepare('DELETE FROM devices WHERE fcm_token=? AND device_id!=?').run(fcmToken, deviceId);
      db.prepare(`INSERT INTO devices(device_id,fcm_token,platform,created_at,updated_at) VALUES(?,?,?,?,?)
        ON CONFLICT(device_id) DO UPDATE SET fcm_token=excluded.fcm_token,
          platform=excluded.platform, updated_at=excluded.updated_at`)
        .run(deviceId, fcmToken, platform, now(), now());
      return send(res, 200, { ok: true, registered: true, pushConfigured: fcm.configured(),
        devices: db.prepare('SELECT COUNT(*) c FROM devices').get().c });
    }
    if (p === '/api/public/notifications/read' && req.method === 'POST') {
      const b = await readJson(req);
      const ids = (Array.isArray(b.ids) ? b.ids : []).map((x) => parseInt(x, 10)).filter(Boolean).slice(0, 200);
      if (!ids.length) return err(res, 400, 'ids[] required');
      let userId = null;
      const h = req.headers.authorization || '';
      if (h.startsWith('Bearer ')) { const pl = verifyJwt(h.slice(7)); if (pl && pl.kind === 'user') userId = pl.sub; }
      const deviceId = typeof b.deviceId === 'string' && b.deviceId ? b.deviceId.slice(0, 128) : null;
      if (!userId && !deviceId) return err(res, 400, 'login or deviceId required');
      const ins = db.prepare('INSERT OR IGNORE INTO notification_reads(notification_id,user_id,device_id,read_at) VALUES(?,?,?,?)');
      let marked = 0;
      for (const id of ids) {
        if (db.prepare('SELECT id FROM broadcast_notifications WHERE id=?').get(id))
          marked += ins.run(id, userId, userId ? null : deviceId, now()).changes;
      }
      return send(res, 200, { ok: true, marked });
    }
    if (p === '/api/public/events' && req.method === 'POST') {
      const b = await readJson(req);
      const types = ['view', 'stream_start', 'stream_fail', 'download', 'download_fail'];
      if (!types.includes(b.type)) return err(res, 400, 'bad type');
      let userId = null;
      const h = req.headers.authorization || '';
      if (h.startsWith('Bearer ')) { const pl = verifyJwt(h.slice(7)); if (pl && pl.kind === 'user') userId = pl.sub; }
      db.prepare('INSERT INTO events(type,anime_id,episode_id,user_id,quality,device,created_at) VALUES(?,?,?,?,?,?,?)')
        .run(b.type, b.animeId || null, b.episodeId || null, userId, b.quality || null, b.device || null, now());
      if (userId) db.prepare('UPDATE users SET last_seen_at=? WHERE id=?').run(now(), userId);
      return send(res, 201, { ok: true });
    }
    if (p === '/api/public/auth/google' && req.method === 'POST') {
      // Google sign-in: verify the ID token with Google (audience must be
      // our web client ID), then upsert the viewer account by google_sub /
      // email and issue a viewer JWT. Consent screen is in Testing mode
      // (owner 888 is a test user) until published.
      const b = await readJson(req);
      const idToken = typeof b.idToken === 'string' ? b.idToken : '';
      if (!idToken || idToken.length > 8192) return err(res, 400, 'idToken required');
      const clientId = process.env.GOOGLE_WEB_CLIENT_ID ||
        '212470897038-f3rs3kktf9q6g2ajlosirftia3ksmmnq.apps.googleusercontent.com';
      const tokeninfoUrl = process.env.GOOGLE_TOKENINFO_URL ||
        'https://oauth2.googleapis.com/tokeninfo';
      let info;
      try {
        const r = await fetch(`${tokeninfoUrl}?id_token=${encodeURIComponent(idToken)}`);
        info = await r.json().catch(() => null);
        if (!r.ok || !info) return err(res, 401, 'invalid google token');
      } catch { return err(res, 502, 'google verification unavailable'); }
      const issOk = ['accounts.google.com', 'https://accounts.google.com'].includes(info.iss);
      const expOk = Number(info.exp) * 1000 > Date.now();
      if (!issOk || !expOk || info.aud !== clientId || !info.sub || !info.email)
        return err(res, 401, 'invalid google token');
      if (String(info.email_verified) !== 'true')
        return err(res, 401, 'google email not verified');
      let user = db.prepare('SELECT * FROM users WHERE google_sub=?').get(info.sub) ||
        db.prepare('SELECT * FROM users WHERE email=?').get(info.email);
      if (!user) {
        let username = (info.email.split('@')[0] || 'viewer').replace(/[^\w.\-]/g, '_').slice(0, 40) || 'viewer';
        if (db.prepare('SELECT id FROM users WHERE username=?').get(username))
          username = `${username}-${crypto.randomBytes(3).toString('hex')}`;
        // Random unusable password: Google accounts sign in via Google.
        const info2 = db.prepare(`INSERT INTO users(username,email,password_hash,google_sub,display_name,created_at,last_seen_at)
          VALUES(?,?,?,?,?,?,?)`).run(username, info.email,
          hashPassword(crypto.randomBytes(32).toString('hex')), info.sub,
          info.name || null, now(), now());
        user = db.prepare('SELECT * FROM users WHERE id=?').get(info2.lastInsertRowid);
      } else {
        db.prepare('UPDATE users SET google_sub=?, display_name=COALESCE(?,display_name), last_seen_at=? WHERE id=?')
          .run(info.sub, info.name || null, now(), user.id);
        user = db.prepare('SELECT * FROM users WHERE id=?').get(user.id);
      }
      if (user.status !== 'active') return err(res, 403, 'account ' + user.status);
      return send(res, 200, { token: signJwt({ sub: user.id, kind: 'user' }, 30 * 86400),
        user: { id: user.id, username: user.username, email: user.email,
          name: user.display_name || info.name || '' } });
    }
    if (p === '/api/public/users/register' && req.method === 'POST') {
      if (getSetting('registration_enabled', '1') !== '1') return err(res, 403, 'registration disabled');
      const b = await readJson(req);
      if (!b.username || !b.email || !b.password || b.password.length < 8) return err(res, 400, 'username, email, password(>=8) required');
      try {
        const info = db.prepare('INSERT INTO users(username,email,password_hash,created_at) VALUES(?,?,?,?)')
          .run(b.username, b.email, hashPassword(b.password), now());
        return send(res, 201, { token: signJwt({ sub: Number(info.lastInsertRowid), kind: 'user' }, 30 * 86400),
          user: { id: Number(info.lastInsertRowid), username: b.username, email: b.email } });
      } catch { return err(res, 409, 'username or email already exists'); }
    }
    if (p === '/api/public/users/login' && req.method === 'POST') {
      const b = await readJson(req);
      const u = db.prepare('SELECT * FROM users WHERE username=? OR email=?').get(b.login || '', b.login || '');
      if (!u || !verifyPassword(b.password || '', u.password_hash)) return err(res, 401, 'invalid credentials');
      if (u.status !== 'active') return err(res, 403, 'account ' + u.status);
      db.prepare('UPDATE users SET last_seen_at=? WHERE id=?').run(now(), u.id);
      return send(res, 200, { token: signJwt({ sub: u.id, kind: 'user' }, 30 * 86400),
        user: { id: u.id, username: u.username, email: u.email } });
    }

    // ================= ADMIN AUTH =================
    if (p === '/api/admin/setup-status' && req.method === 'GET') {
      return send(res, 200, { setupRequired: db.prepare('SELECT COUNT(*) c FROM admins').get().c === 0 });
    }
    if (p === '/api/admin/setup' && req.method === 'POST') {
      if (db.prepare('SELECT COUNT(*) c FROM admins').get().c > 0) return err(res, 409, 'already set up');
      const b = await readJson(req);
      if (!b.username || !b.email || !b.password || b.password.length < 10)
        return err(res, 400, 'username, email, password(>=10) required');
      const info = db.prepare(`INSERT INTO admins(username,email,password_hash,role,created_at) VALUES(?,?,?,'super_admin',?)`)
        .run(b.username, b.email, hashPassword(b.password), now());
      audit({ id: Number(info.lastInsertRowid), username: b.username }, 'admin.setup', b.username, 'ok', ip);
      persistence.scheduleSnapshot(500); // account must survive the very next deploy
      return send(res, 201, { ok: true, message: 'super admin created; now login' });
    }
    if (p === '/api/admin/login' && req.method === 'POST') {
      const b = await readJson(req);
      const key = `${ip}:${b.username || ''}`;
      if (rateLimited(key)) return err(res, 429, 'too many attempts, try later');
      const a = db.prepare('SELECT * FROM admins WHERE username=? OR email=?').get(b.username || '', b.username || '');
      const locked = a && a.locked_until > Date.now();
      const ok = a && !locked && a.active === 1 && verifyPassword(b.password || '', a.password_hash);
      db.prepare('INSERT INTO login_history(admin_id,username,ok,ip,created_at) VALUES(?,?,?,?,?)')
        .run(a ? a.id : null, b.username || null, ok ? 1 : 0, ip, now());
      if (!ok) {
        recordAttempt(key);
        if (a) {
          const fails = a.failed_logins + 1;
          db.prepare('UPDATE admins SET failed_logins=?, locked_until=? WHERE id=?')
            .run(fails, fails >= 5 ? Date.now() + 15 * 60 * 1000 : a.locked_until, a.id);
        }
        audit(a, 'admin.login', b.username, 'failed', ip);
        return err(res, locked ? 423 : 401, locked ? 'account temporarily locked' : 'invalid credentials');
      }
      db.prepare('UPDATE admins SET failed_logins=0, locked_until=0, last_login_at=? WHERE id=?').run(now(), a.id);
      audit(a, 'admin.login', a.username, 'ok', ip);
      return send(res, 200, { token: signJwt({ sub: a.id, kind: 'admin', role: a.role, tv: a.token_version }, 12 * 3600),
        admin: { id: a.id, username: a.username, email: a.email, role: a.role, mustChangePassword: a.must_change_password === 1 } });
    }

    // ================= ADMIN API =================
    if (p.startsWith('/api/admin/')) {
      const meAdmin = authAdmin(req);
      if (meAdmin && meAdmin.must_change_password === 1 &&
          !['/api/admin/me', '/api/admin/change-password', '/api/admin/logout-all'].includes(p))
        return err(res, 403, 'must_change_password');
      if (await support.handleAdmin(req, res, p, q)) return;
      if (await appstate.handleAdmin(req, res, p)) return;
      if (await ai.handleAdmin(req, res, p, q)) return;
      if (await automation.handleAdmin(req, res, p, q)) return;
      if (await analyze.handleAdmin(req, res, p, q)) return;
      if (p === '/api/admin/me' && req.method === 'GET') {
        const a = requirePerm(req, res, 'dashboard'); if (!a) return;
        return send(res, 200, { id: a.id, username: a.username, email: a.email, role: a.role,
          permissions: PERMS[a.role], mustChangePassword: a.must_change_password === 1, lastLoginAt: a.last_login_at });
      }
      if (p === '/api/admin/change-password' && req.method === 'POST') {
        const a = requirePerm(req, res, 'dashboard'); if (!a) return;
        const b = await readJson(req);
        if (!verifyPassword(b.currentPassword || '', a.password_hash)) return err(res, 401, 'current password wrong');
        if (!b.newPassword || b.newPassword.length < 10) return err(res, 400, 'new password >= 10 chars');
        db.prepare('UPDATE admins SET password_hash=?, must_change_password=0, token_version=token_version+1 WHERE id=?')
          .run(hashPassword(b.newPassword), a.id);
        audit(a, 'admin.change_password', a.username, 'ok', ip);
        return send(res, 200, { ok: true, message: 'password changed; login again' });
      }
      if (p === '/api/admin/logout-all' && req.method === 'POST') {
        const a = requirePerm(req, res, 'dashboard'); if (!a) return;
        db.prepare('UPDATE admins SET token_version=token_version+1 WHERE id=?').run(a.id);
        audit(a, 'admin.logout_all', a.username, 'ok', ip);
        return send(res, 200, { ok: true });
      }
      if (p === '/api/admin/dashboard' && req.method === 'GET') {
        const a = requirePerm(req, res, 'dashboard'); if (!a) return;
        return send(res, 200, dashboardData());
      }
      if (p === '/api/admin/monitoring' && req.method === 'GET') {
        const a = requirePerm(req, res, 'monitoring'); if (!a) return;
        let uploadBytes = 0, uploadFiles = 0;
        for (const f of fs.readdirSync(UPLOAD_DIR)) { const st = fs.statSync(path.join(UPLOAD_DIR, f)); if (st.isFile()) { uploadFiles++; uploadBytes += st.size; } }
        return send(res, 200, { uptimeSec: Math.floor((Date.now() - stats.startedAt) / 1000), requests: stats.requests,
          errors: stats.errors, dbBytes: fs.existsSync(path.join(DATA_DIR, 'nirav.db')) ? fs.statSync(path.join(DATA_DIR, 'nirav.db')).size : 0,
          uploadFiles, uploadBytes, nodeVersion: process.version,
          recentFailedLogins: db.prepare('SELECT username,ip,created_at FROM login_history WHERE ok=0 ORDER BY id DESC LIMIT 20').all() });
      }
      if (p === '/api/admin/analytics' && req.method === 'GET') {
        const a = requirePerm(req, res, 'analytics'); if (!a) return;
        const from = q.from || new Date(Date.now() - 30 * 864e5).toISOString();
        const to = q.to || now();
        const data = {
          from, to,
          byType: db.prepare('SELECT type, COUNT(*) c FROM events WHERE created_at BETWEEN ? AND ? GROUP BY type').all(from, to),
          daily: db.prepare(`SELECT substr(created_at,1,10) day, type, COUNT(*) c FROM events
            WHERE created_at BETWEEN ? AND ? GROUP BY day,type ORDER BY day`).all(from, to),
          topAnime: db.prepare(`SELECT a.id,a.title_ar,a.title_en,COUNT(e.id) views FROM events e JOIN anime a ON a.id=e.anime_id
            WHERE e.created_at BETWEEN ? AND ? GROUP BY a.id ORDER BY views DESC LIMIT 20`).all(from, to),
          topGenres: db.prepare(`SELECT a.genres, COUNT(e.id) views FROM events e JOIN anime a ON a.id=e.anime_id
            WHERE e.created_at BETWEEN ? AND ? GROUP BY a.id`).all(from, to),
          quality: db.prepare('SELECT quality, COUNT(*) c FROM events WHERE quality IS NOT NULL AND created_at BETWEEN ? AND ? GROUP BY quality').all(from, to),
          devices: db.prepare('SELECT device, COUNT(*) c FROM events WHERE device IS NOT NULL AND created_at BETWEEN ? AND ? GROUP BY device').all(from, to),
          userGrowth: db.prepare(`SELECT substr(created_at,1,10) day, COUNT(*) c FROM users
            WHERE created_at BETWEEN ? AND ? GROUP BY day ORDER BY day`).all(from, to),
        };
        if (q.format === 'csv') {
          const lines = ['day,type,count', ...data.daily.map((r) => `${r.day},${r.type},${r.c}`)];
          res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
          return res.end(lines.join('\n'));
        }
        return send(res, 200, data);
      }
      if (p === '/api/admin/audit' && req.method === 'GET') {
        const a = requirePerm(req, res, 'audit'); if (!a) return;
        const where = []; const args = [];
        if (q.action) { where.push('action LIKE ?'); args.push(`%${q.action}%`); }
        if (q.admin) { where.push('admin_name LIKE ?'); args.push(`%${q.admin}%`); }
        const rows = db.prepare(`SELECT * FROM audit_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
          ORDER BY id DESC LIMIT ? OFFSET ?`).all(...args, Math.min(parseInt(q.limit || '100', 10) || 100, 500), parseInt(q.offset || '0', 10) || 0);
        return send(res, 200, { items: rows });
      }
      if (p === '/api/admin/settings' && req.method === 'GET') {
        const a = requirePerm(req, res, 'settings'); if (!a) return;
        const rows = db.prepare("SELECT key,value FROM settings WHERE key NOT LIKE '\\_%' ESCAPE '\\'").all();
        return send(res, 200, { settings: Object.fromEntries(rows.map((r) => [r.key, r.value])) });
      }
      if (p === '/api/admin/settings' && req.method === 'PUT') {
        const a = requirePerm(req, res, 'settings'); if (!a) return;
        const b = await readJson(req);
        const allowed = ['app_name', 'maintenance_mode', 'downloads_enabled', 'registration_enabled',
          'default_quality', 'download_qualities', 'max_concurrent_downloads', 'announcement_banner'];
        for (const k of allowed) if (b[k] !== undefined)
          db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(b[k]));
        if (b.maintenance_mode !== undefined) appstate.syncLegacyMaintenance(String(b.maintenance_mode));
        audit(a, 'settings.update', Object.keys(b).join(','), 'ok', ip);
        return send(res, 200, { ok: true });
      }
      // ---- chunked resumable upload (8 MB chunks, streamed to disk) ----
      // init -> PUT chunk/:index (retry/resume safe) -> complete.
      // Re-init with same filename+size resumes the same session.
      if (p === '/api/admin/upload/init' && req.method === 'POST') {
        const a = authAdmin(req);
        if (!a) return err(res, 401, 'unauthorized');
        if (!can(a, 'upload') && !can(a, 'support')) return err(res, 403, 'forbidden');
        const b = await readJson(req);
        try {
          return send(res, 201, uploads.init({ filename: b.filename,
            size: b.size, chunkSize: b.chunkSize, ownerId: a.id }));
        } catch (e) { return err(res, e.status || 500, e.message); }
      }
      {
        const mUp = /^\/api\/admin\/upload\/([a-f0-9]{24})(?:\/(chunk)\/(\d+)|\/(complete))?$/.exec(p);
        if (mUp && (req.method === 'GET' || req.method === 'PUT' ||
                    req.method === 'POST' || req.method === 'DELETE')) {
          const a = authAdmin(req);
          if (!a) return err(res, 401, 'unauthorized');
          if (!can(a, 'upload') && !can(a, 'support')) return err(res, 403, 'forbidden');
          try {
            if (req.method === 'GET') return send(res, 200, uploads.getStatus(mUp[1], a.id));
            if (req.method === 'DELETE') return send(res, 200, uploads.abort(mUp[1], a.id));
            if (mUp[2] === 'chunk' && req.method === 'PUT')
              return send(res, 200, await uploads.writeChunk(req, mUp[1], mUp[3], a.id));
            if (mUp[4] === 'complete' && req.method === 'POST') {
              const base = PUBLIC_BASE_URL || `http://${req.headers.host}`;
              const result = await uploads.complete(mUp[1], a.id, base);
              audit(a, 'upload', result.file, 'ok', ip);
              analyze.noteUploadedMedia(result.file, result.url);
              return send(res, 201, result);
            }
            return err(res, 404, 'unknown upload route');
          } catch (e) { return err(res, e.status || 500, e.message); }
        }
      }
      if (p === '/api/admin/upload' && req.method === 'POST') {
        // Legacy single-POST (small files / old clients): streamed to
        // disk, never buffered in RAM, then moved to B2 like chunks.
        const a = authAdmin(req);
        if (!a) return err(res, 401, 'unauthorized');
        if (!can(a, 'upload') && !can(a, 'support')) return err(res, 403, 'forbidden');
        const base = PUBLIC_BASE_URL || `http://${req.headers.host}`;
        try {
          const result = await uploads.legacyUpload(req, q.filename || 'file.bin', base);
          audit(a, 'upload', result.file, 'ok', ip);
          analyze.noteUploadedMedia(result.file, result.url);
          return send(res, 201, result);
        } catch (e) { return err(res, e.status || 500, e.message); }
      }
      // ---- AniList search: find ANY anime by name (not only local catalog) ----
      if (p === '/api/admin/anilist/search' && req.method === 'GET') {
        const a = requirePerm(req, res, 'anime'); if (!a) return;
        const query = String(q.q || '').trim();
        if (query.length < 2) return send(res, 200, { items: [] });
        let media;
        try { media = await anilist.search(query); }
        catch (e) { return err(res, 502, 'تعذّر البحث في AniList حاليًا — جرّب بعد قليل أو أنشئ الأنمي بالاسم'); }
        const items = media.map((m) => {
          const local = db.prepare(
            'SELECT id FROM anime WHERE anilist_id=? AND deleted_at IS NULL').get(m.id);
          return { ...anilist.toResult(m), localAnimeId: local ? local.id : null,
            inCatalog: !!local };
        });
        return send(res, 200, { items });
      }
      // Picking an AniList result creates/links the local catalog anime
      // with full metadata, ready for batch episode assignment.
      if (p === '/api/admin/anime/from-anilist' && req.method === 'POST') {
        const a = requirePerm(req, res, 'anime'); if (!a) return;
        const b = await readJson(req);
        const anilistId = parseInt(b.anilistId || b.anilist_id, 10);
        if (!anilistId) return err(res, 400, 'anilistId required');
        const existing = db.prepare(
          'SELECT * FROM anime WHERE anilist_id=? AND deleted_at IS NULL').get(anilistId);
        if (existing) return send(res, 200, { anime: publicAnime(existing), created: false });
        let m;
        try { m = await anilist.byId(anilistId); }
        catch (e) { return err(res, 502, 'تعذّر جلب بيانات الأنمي من AniList حاليًا — جرّب بعد قليل'); }
        if (!m) return err(res, 404, 'لم أجد هذا الأنمي في AniList');
        const row = anilist.toAnimeRow(m, b.titleAr || b.title_ar || null);
        const cols = Object.keys(row);
        const info = db.prepare(
          `INSERT INTO anime(${cols.join(',')},created_at,updated_at)
           VALUES(${cols.map(() => '?').join(',')},?,?)`)
          .run(...cols.map((c) => row[c]), now(), now());
        const created = db.prepare('SELECT * FROM anime WHERE id=?').get(info.lastInsertRowid);
        audit(a, 'anime.create_from_anilist', String(anilistId), 'ok', ip);
        return send(res, 201, { anime: publicAnime(created), created: true });
      }
      // Auto-fetch real poster/banner from AniList for an existing anime
      // (by anilist_id, else title search). Owner-uploaded images use the
      // normal /api/admin/upload + PUT poster_url/banner_url flow.
      {
        const mImg = /^\/api\/admin\/anime\/(\d+)\/fetch-images$/.exec(p);
        if (mImg && req.method === 'POST') {
          const a = requirePerm(req, res, 'anime'); if (!a) return;
          const row = db.prepare('SELECT * FROM anime WHERE id=? AND deleted_at IS NULL').get(Number(mImg[1]));
          if (!row) return err(res, 404, 'الأنمي غير موجود');
          const b = await readJson(req).catch(() => ({}));
          try {
            let media = null;
            const wantedId = parseInt(b.anilistId || b.anilist_id || row.anilist_id, 10);
            if (wantedId) media = await anilist.byId(wantedId);
            if (!media) {
              const q = row.title_en || row.title_alt || row.title_jp || row.title_ar;
              const hits = q ? await anilist.search(q) : [];
              media = hits[0] || null;
            }
            if (!media) return err(res, 404, 'ما لقينا هذا الأنمي في AniList — ارفع الصور بنفسك');
            const r = anilist.toResult(media);
            db.prepare(`UPDATE anime SET poster_url=COALESCE(?,poster_url),
              banner_url=COALESCE(?,banner_url), anilist_id=COALESCE(anilist_id,?),
              updated_at=? WHERE id=?`)
              .run(r.posterUrl, r.bannerUrl, r.anilistId, now(), row.id);
            audit(a, 'anime.fetch_images', String(row.id), 'ok', ip);
            const updated = db.prepare('SELECT * FROM anime WHERE id=?').get(row.id);
            return send(res, 200, { anime: publicAnime(updated),
              posterUrl: updated.poster_url, bannerUrl: updated.banner_url });
          } catch (e) {
            return err(res, 502, 'تعذّر جلب الصور من AniList حاليًا — جرّب بعد قليل أو ارفعها بنفسك');
          }
        }
      }
      // staff / employee management (super admin only for create/role/permission changes)
      const staffView = (r) => ({ id: r.id, username: r.username, email: r.email, full_name: r.full_name,
        mobile: r.mobile, role: r.role, active: r.active, must_change_password: r.must_change_password,
        permissions: r.permissions ? safeJson(r.permissions, null) : null,
        last_login_at: r.last_login_at, created_at: r.created_at });
      if (p === '/api/admin/staff' && req.method === 'GET') {
        const a = requirePerm(req, res, 'dashboard'); if (!a) return;
        if (a.role !== 'super_admin' && a.role !== 'admin') return err(res, 403, 'forbidden');
        return send(res, 200, { items: db.prepare('SELECT * FROM admins ORDER BY id').all().map(staffView),
          roles: ROLES, allPermissions: ALL_PERMS, rolePermissions: PERMS,
          whatsappCloudConfigured: !!(process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_ID) });
      }
      if (p === '/api/admin/staff' && req.method === 'POST') {
        const a = requirePerm(req, res, 'dashboard'); if (!a) return;
        if (a.role !== 'super_admin') return err(res, 403, 'super admin only');
        const b = await readJson(req);
        if (!b.username || !b.email || !ROLES.includes(b.role))
          return err(res, 400, 'username, email, valid role required');
        const tempPassword = b.password && b.password.length >= 10 ? b.password : genTempPassword();
        const perms = Array.isArray(b.permissions)
          ? JSON.stringify(b.permissions.filter((x) => ALL_PERMS.includes(x))) : null;
        try {
          const info = db.prepare(`INSERT INTO admins(username,email,full_name,mobile,password_hash,role,permissions,must_change_password,created_at)
            VALUES(?,?,?,?,?,?,?,1,?)`).run(b.username, b.email, b.full_name || null, b.mobile || null,
            hashPassword(tempPassword), b.role, perms, now());
          const emp = db.prepare('SELECT * FROM admins WHERE id=?').get(info.lastInsertRowid);
          audit(a, 'staff.create', b.username, 'ok', ip);
          const whatsapp = await whatsappPayload(emp, tempPassword, req, a, ip);
          return send(res, 201, { ...staffView(emp), tempPassword, whatsapp });
        } catch { return err(res, 409, 'username or email exists'); }
      }
      m = /^\/api\/admin\/staff\/(\d+)\/(reset-password|whatsapp)$/.exec(p);
      if (m && req.method === 'POST') {
        const a = requirePerm(req, res, 'dashboard'); if (!a) return;
        if (a.role !== 'super_admin') return err(res, 403, 'super admin only');
        const target = db.prepare('SELECT * FROM admins WHERE id=?').get(m[1]);
        if (!target) return err(res, 404, 'not found');
        const b = await readJson(req).catch(() => ({}));
        const tempPassword = b.password && b.password.length >= 10 ? b.password : genTempPassword();
        // resend always issues a NEW temporary password (old one is hashed, never recoverable)
        db.prepare('UPDATE admins SET password_hash=?, must_change_password=1, token_version=token_version+1, failed_logins=0, locked_until=0 WHERE id=?')
          .run(hashPassword(tempPassword), m[1]);
        audit(a, m[2] === 'whatsapp' ? 'staff.whatsapp_resend' : 'staff.reset_password', target.username, 'ok', ip);
        const whatsapp = await whatsappPayload(target, tempPassword, req, a, ip);
        return send(res, 200, { ok: true, tempPassword, whatsapp });
      }
      m = /^\/api\/admin\/staff\/(\d+)$/.exec(p);
      if (m && (req.method === 'PUT' || req.method === 'DELETE')) {
        const a = requirePerm(req, res, 'dashboard'); if (!a) return;
        if (a.role !== 'super_admin') return err(res, 403, 'super admin only');
        const target = db.prepare('SELECT * FROM admins WHERE id=?').get(m[1]);
        if (!target) return err(res, 404, 'not found');
        const lastSuper = target.role === 'super_admin' &&
          db.prepare("SELECT COUNT(*) c FROM admins WHERE role='super_admin' AND active=1").get().c <= 1;
        if (req.method === 'DELETE') {
          if (Number(m[1]) === a.id) return err(res, 400, 'cannot delete yourself');
          if (lastSuper) return err(res, 400, 'cannot remove/disable the last super admin');
          if (q.hard === '1') {
            db.prepare('DELETE FROM admins WHERE id=?').run(m[1]);
            audit(a, 'staff.delete', target.username, 'ok', ip);
          } else {
            db.prepare('UPDATE admins SET active=0, token_version=token_version+1 WHERE id=?').run(m[1]);
            audit(a, 'staff.suspend', target.username, 'ok', ip);
          }
          return send(res, 200, { ok: true });
        }
        const b = await readJson(req);
        if (b.role && ROLES.includes(b.role) && !(lastSuper && b.role !== 'super_admin'))
          db.prepare('UPDATE admins SET role=? WHERE id=?').run(b.role, m[1]);
        for (const f of ['full_name', 'email', 'mobile', 'username'])
          if (b[f] !== undefined) {
            try { db.prepare(`UPDATE admins SET ${f}=? WHERE id=?`).run(b[f] || null, m[1]); }
            catch { return err(res, 409, `${f} already exists`); }
          }
        if (b.permissions !== undefined)
          db.prepare('UPDATE admins SET permissions=? WHERE id=?')
            .run(Array.isArray(b.permissions) ? JSON.stringify(b.permissions.filter((x) => ALL_PERMS.includes(x))) : null, m[1]);
        if (b.active !== undefined) {
          if (!b.active && lastSuper) return err(res, 400, 'cannot suspend the last super admin');
          // suspension/reactivation revokes existing sessions immediately
          db.prepare('UPDATE admins SET active=?, token_version=token_version+1 WHERE id=?').run(b.active ? 1 : 0, m[1]);
          audit(a, b.active ? 'staff.reactivate' : 'staff.suspend', target.username, 'ok', ip);
        }
        audit(a, 'staff.update', target.username, 'ok', ip);
        return send(res, 200, staffView(db.prepare('SELECT * FROM admins WHERE id=?').get(m[1])));
      }
      // users management
      if (p === '/api/admin/users' && req.method === 'GET') {
        const a = requirePerm(req, res, 'users'); if (!a) return;
        const where = []; const args = [];
        if (q.search) { where.push('(username LIKE ? OR email LIKE ?)'); args.push(`%${q.search}%`, `%${q.search}%`); }
        if (q.status) { where.push('status=?'); args.push(q.status); }
        const rows = db.prepare(`SELECT id,username,email,status,created_at,last_seen_at FROM users
          ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT 200`).all(...args);
        return send(res, 200, { items: rows });
      }
      m = /^\/api\/admin\/users\/(\d+)$/.exec(p);
      if (m && (req.method === 'PUT' || req.method === 'DELETE')) {
        const a = requirePerm(req, res, 'users'); if (!a) return;
        if (req.method === 'DELETE') {
          const info = db.prepare('DELETE FROM users WHERE id=?').run(m[1]);
          if (!info.changes) return err(res, 404, 'not found');
          audit(a, 'users.delete', m[1], 'ok', ip);
          return send(res, 200, { ok: true });
        }
        const b = await readJson(req);
        if (['active', 'suspended', 'banned'].includes(b.status)) {
          db.prepare('UPDATE users SET status=? WHERE id=?').run(b.status, m[1]);
          audit(a, 'users.status', `${m[1]}:${b.status}`, 'ok', ip);
        }
        return send(res, 200, { ok: true });
      }
      // bulk episode create
      if (p === '/api/admin/episodes/bulk' && req.method === 'POST') {
        const a = requirePerm(req, res, 'episodes'); if (!a) return;
        const b = await readJson(req);
        if (!b.anime_id || !b.from || !b.to || b.to < b.from || b.to - b.from > 500) return err(res, 400, 'anime_id, from, to required (max 500)');
        const ins = db.prepare(`INSERT INTO episodes(anime_id,number,title,state,created_at,updated_at) VALUES(?,?,?,?,?,?)`);
        let created = 0;
        for (let n = b.from; n <= b.to; n++) {
          const exists = db.prepare('SELECT id FROM episodes WHERE anime_id=? AND number=?').get(b.anime_id, n);
          if (!exists) { ins.run(b.anime_id, n, b.titlePrefix ? `${b.titlePrefix} ${n}` : null, b.state || 'published', now(), now()); created++; }
        }
        audit(a, 'episodes.bulk', `anime:${b.anime_id} ${b.from}-${b.to}`, 'ok', ip);
        return send(res, 201, { ok: true, created });
      }
      // anime restore + export/import
      m = /^\/api\/admin\/anime\/(\d+)\/restore$/.exec(p);
      if (m && req.method === 'POST') {
        const a = requirePerm(req, res, 'anime'); if (!a) return;
        db.prepare('UPDATE anime SET deleted_at=NULL WHERE id=?').run(m[1]);
        audit(a, 'anime.restore', m[1], 'ok', ip);
        return send(res, 200, { ok: true });
      }
      if (p === '/api/admin/anime-export' && req.method === 'GET') {
        const a = requirePerm(req, res, 'anime'); if (!a) return;
        return send(res, 200, { items: db.prepare('SELECT * FROM anime WHERE deleted_at IS NULL').all().map(publicAnime) });
      }
      if (p === '/api/admin/anime-import' && req.method === 'POST') {
        const a = requirePerm(req, res, 'anime'); if (!a) return;
        const b = await readJson(req);
        if (!Array.isArray(b.items)) return err(res, 400, 'items[] required');
        let created = 0;
        for (const it of b.items.slice(0, 1000)) {
          // Preserve the AniList link + curation flags on import;
          // dropping anilist_id made real entries look like bare stubs
          // and broke dedupe against the AniList catalog.
          db.prepare(`INSERT INTO anime(title_ar,title_en,title_jp,title_alt,synopsis,year,season,type,genres,studio,rating,episode_count,status,poster_url,banner_url,featured,rank,visible,downloads_enabled,anilist_id,is_adult,created_at,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(it.title_ar || null, it.title_en || null, it.title_jp || null, it.title_alt || null, it.synopsis || null,
            it.year || null, it.season || null, it.type || 'TV', JSON.stringify(it.genres || []), it.studio || null,
            it.rating || null, it.episode_count || null, it.status || 'ongoing', it.poster_url || null, it.banner_url || null,
            it.featured ? 1 : 0, it.rank || 0, it.visible === 0 ? 0 : 1,
            it.downloads_enabled === 0 ? 0 : 1, it.anilist_id || null,
            (it.is_adult || it.isAdult) ? 1 : 0, now(), now());
          created++;
        }
        audit(a, 'anime.import', String(created), 'ok', ip);
        return send(res, 201, { ok: true, created });
      }
      // source availability test (real HEAD/GET-range check of the owner's URL)
      m = /^\/api\/admin\/sources\/(\d+)\/test$/.exec(p);
      if (m && req.method === 'POST') {
        const a = requirePerm(req, res, 'sources'); if (!a) return;
        const s = db.prepare('SELECT * FROM sources WHERE id=?').get(m[1]);
        if (!s) return err(res, 404, 'not found');
        const started = Date.now(); let ok = false, status = 0, message = '';
        try {
          const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), 10000);
          const r = await fetch(s.url, { method: 'GET', headers: { Range: 'bytes=0-1023' }, signal: ctrl.signal, redirect: 'follow' });
          clearTimeout(timer); status = r.status; ok = r.status >= 200 && r.status < 400;
          if (r.body) { try { await r.body.cancel(); } catch {} }
        } catch (e) { message = String(e.message || e).slice(0, 200); }
        const ms = Date.now() - started;
        db.prepare('UPDATE sources SET last_test_at=?, last_test_ok=?, last_test_ms=?, fail_count=fail_count+? WHERE id=?')
          .run(now(), ok ? 1 : 0, ms, ok ? 0 : 1, m[1]);
        audit(a, 'sources.test', m[1], ok ? 'ok' : 'failed', ip);
        return send(res, 200, { ok, status, ms, message });
      }

      // ---- broadcast notifications to viewer-app users ----
      const broadcastView = (r) => ({ id: r.id, title: r.title, body: r.body, imageUrl: r.image_url,
        animeId: r.anime_id, episodeId: r.episode_id, audience: r.audience,
        sentBy: r.sent_by_name, createdAt: r.created_at,
        readCount: r.read_count !== undefined ? r.read_count : undefined });
      if (p === '/api/admin/notifications/broadcast' && req.method === 'POST') {
        const a = requirePerm(req, res, 'notifications'); if (!a) return;
        const b = await readJson(req);
        const title = typeof b.title === 'string' ? b.title.trim() : '';
        const body = typeof b.body === 'string' ? b.body.trim() : '';
        if (!title) return err(res, 400, 'title required');
        if (title.length > 200 || body.length > 2000) return err(res, 400, 'title/body too long');
        const audience = b.audience === 'followers' ? 'followers' : 'all';
        const animeId = b.animeId ? parseInt(b.animeId, 10) : (b.deepLink && b.deepLink.animeId ? parseInt(b.deepLink.animeId, 10) : null);
        const episodeId = b.episodeId ? parseInt(b.episodeId, 10) : (b.deepLink && b.deepLink.episodeId ? parseInt(b.deepLink.episodeId, 10) : null);
        if (audience === 'followers' && !animeId) return err(res, 400, 'followers audience requires animeId');
        if (animeId && !db.prepare('SELECT id FROM anime WHERE id=? AND deleted_at IS NULL').get(animeId))
          return err(res, 400, 'anime not found');
        if (episodeId && !db.prepare('SELECT id FROM episodes WHERE id=?').get(episodeId))
          return err(res, 400, 'episode not found');
        const imageUrl = typeof b.imageUrl === 'string' && /^https?:\/\//.test(b.imageUrl) ? b.imageUrl.slice(0, 1000) : null;
        const info = db.prepare(`INSERT INTO broadcast_notifications(title,body,image_url,anime_id,episode_id,audience,sent_by,sent_by_name,created_at)
          VALUES(?,?,?,?,?,?,?,?,?)`).run(title, body || null, imageUrl, animeId || null, episodeId || null,
          audience, a.id, a.username, now());
        audit(a, 'notifications.broadcast', `${info.lastInsertRowid}:${audience}`, 'ok', ip);
        const row = db.prepare('SELECT * FROM broadcast_notifications WHERE id=?').get(info.lastInsertRowid);
        // Instant FCM push, async: never blocks/fails the broadcast response.
        fcm.sendBroadcast(row).catch((e) => console.error('[fcm]', e.message));
        return send(res, 201, { ok: true, notification: broadcastView(row) });
      }
      if (p === '/api/admin/notifications/test-push' && req.method === 'POST') {
        const a = requirePerm(req, res, 'notifications'); if (!a) return;
        const info = db.prepare(`INSERT INTO broadcast_notifications(title,body,audience,sent_by,sent_by_name,created_at)
          VALUES(?,?,?,?,?,?)`).run('إشعار تجريبي 🔔', 'هذا إشعار تجريبي من لوحة إدارة نيراف أنمي — الإشعارات شغالة ✓',
          'all', a.id, a.username, now());
        const row = db.prepare('SELECT * FROM broadcast_notifications WHERE id=?').get(info.lastInsertRowid);
        const result = await fcm.sendBroadcast(row).catch((e) => ({ sent: 0, failed: 0, pruned: 0, skipped: e.message }));
        audit(a, 'notifications.test_push', `${row.id}:sent=${result.sent}`, 'ok', ip);
        return send(res, 201, { ok: true, notification: broadcastView(row), push: result,
          devices: db.prepare('SELECT COUNT(*) c FROM devices').get().c });
      }
      if (p === '/api/admin/notifications/broadcasts' && req.method === 'GET') {
        const a = requirePerm(req, res, 'notifications'); if (!a) return;
        const rows = db.prepare(`SELECT n.*, (SELECT COUNT(*) FROM notification_reads r WHERE r.notification_id=n.id) read_count
          FROM broadcast_notifications n ORDER BY n.id DESC LIMIT 100`).all();
        return send(res, 200, { items: rows.map(broadcastView),
          push: { configured: fcm.configured(),
            devices: db.prepare('SELECT COUNT(*) c FROM devices').get().c,
            lastPush: fcm.lastPush() } });
      }
      m = /^\/api\/admin\/notifications\/broadcasts\/(\d+)\/resend$/.exec(p);
      if (m && req.method === 'POST') {
        const a = requirePerm(req, res, 'notifications'); if (!a) return;
        const src = db.prepare('SELECT * FROM broadcast_notifications WHERE id=?').get(m[1]);
        if (!src) return err(res, 404, 'not found');
        const info = db.prepare(`INSERT INTO broadcast_notifications(title,body,image_url,anime_id,episode_id,audience,sent_by,sent_by_name,created_at)
          VALUES(?,?,?,?,?,?,?,?,?)`).run(src.title, src.body, src.image_url, src.anime_id, src.episode_id,
          src.audience, a.id, a.username, now());
        audit(a, 'notifications.broadcast.resend', `${m[1]}->${info.lastInsertRowid}`, 'ok', ip);
        const row = db.prepare('SELECT * FROM broadcast_notifications WHERE id=?').get(info.lastInsertRowid);
        fcm.sendBroadcast(row).catch((e) => console.error('[fcm]', e.message));
        return send(res, 201, { ok: true, notification: broadcastView(row) });
      }
      m = /^\/api\/admin\/notifications\/broadcasts\/(\d+)$/.exec(p);
      if (m && req.method === 'DELETE') {
        const a = requirePerm(req, res, 'notifications'); if (!a) return;
        db.prepare('DELETE FROM notification_reads WHERE notification_id=?').run(m[1]);
        const info = db.prepare('DELETE FROM broadcast_notifications WHERE id=?').run(m[1]);
        if (!info.changes) return err(res, 404, 'not found');
        audit(a, 'notifications.broadcast.delete', m[1], 'ok', ip);
        return send(res, 200, { ok: true });
      }

      // ---- content protection: per-episode skip segments ----
      // Same RBAC as editing episodes ('episodes' perm), audit-logged.
      m = /^\/api\/admin\/episodes\/(\d+)\/skip-segments(?:\/(\d+))?$/.exec(p);
      if (m && (req.method === 'GET' || req.method === 'POST' || req.method === 'DELETE')) {
        const a = requirePerm(req, res, 'episodes'); if (!a) return;
        const ep = db.prepare('SELECT id FROM episodes WHERE id=?').get(m[1]);
        if (!ep) return err(res, 404, 'episode not found');
        if (req.method === 'GET')
          return send(res, 200, { items: db.prepare(
            'SELECT * FROM episode_skip_segments WHERE episode_id=? ORDER BY start_sec, id')
            .all(ep.id).map(segmentView) });
        if (req.method === 'POST') {
          const b = await readJson(req);
          const startSec = Number(b.startSec !== undefined ? b.startSec : b.start_sec);
          const endSec = Number(b.endSec !== undefined ? b.endSec : b.end_sec);
          const type = b.type === undefined || b.type === '' ? 'adult' : String(b.type);
          const label = b.label === undefined || b.label === null || String(b.label).trim() === ''
            ? null : String(b.label).trim().slice(0, 200);
          if (!Number.isFinite(startSec) || !Number.isFinite(endSec) ||
              startSec < 0 || endSec <= startSec || endSec > 86400)
            return err(res, 400, 'require 0 <= startSec < endSec (seconds)');
          if (!SKIP_SEGMENT_TYPES.includes(type))
            return err(res, 400, `type must be one of: ${SKIP_SEGMENT_TYPES.join(', ')}`);
          const info = db.prepare(`INSERT INTO episode_skip_segments(episode_id,start_sec,end_sec,type,label,source,status,reviewed,created_at,updated_at)
            VALUES(?,?,?,?,?,'manual','approved',1,?,?)`).run(ep.id, startSec, endSec, type, label, now(), now());
          audit(a, 'skip_segments.create', `episode:${ep.id} segment:${info.lastInsertRowid} ${startSec}-${endSec} ${type}`, 'ok', ip);
          const row = db.prepare('SELECT * FROM episode_skip_segments WHERE id=?').get(info.lastInsertRowid);
          return send(res, 201, segmentView(row));
        }
        // DELETE: segment id in path, or ?id= / body {id}
        let segId = m[2] ? parseInt(m[2], 10) : parseInt(q.id || q.segmentId || '', 10);
        if (!segId) { const b = await readJson(req).catch(() => ({})); segId = parseInt(b.id || b.segmentId || '', 10); }
        if (!segId) return err(res, 400, 'segment id required');
        const info = db.prepare('DELETE FROM episode_skip_segments WHERE id=? AND episode_id=?').run(segId, ep.id);
        if (!info.changes) return err(res, 404, 'segment not found');
        audit(a, 'skip_segments.delete', `episode:${ep.id} segment:${segId}`, 'ok', ip);
        return send(res, 200, { ok: true });
      }

      // ---- dedicated delete-anime panel (web + admin) ----
      if (p === '/api/admin/anime-counts' && req.method === 'GET') {
        const a = requirePerm(req, res, 'anime'); if (!a) return;
        const rows = db.prepare(`SELECT a.*,
          (SELECT COUNT(*) FROM episodes e WHERE e.anime_id=a.id) episode_total,
          (SELECT COUNT(*) FROM sources s JOIN episodes e ON e.id=s.episode_id
            WHERE e.anime_id=a.id) source_total
          FROM anime a WHERE a.deleted_at IS NULL ORDER BY a.id DESC LIMIT 500`).all();
        return send(res, 200, { items: rows.map((r) => ({ ...publicAnime(r),
          episodeTotal: r.episode_total, sourceTotal: r.source_total })) });
      }
      {
        const mDel = /^\/api\/admin\/anime\/(\d+)\/delete$/.exec(p);
        if (mDel && req.method === 'POST') {
          const a = requirePerm(req, res, 'anime'); if (!a) return;
          const row = db.prepare('SELECT * FROM anime WHERE id=? AND deleted_at IS NULL').get(mDel[1]);
          if (!row) return err(res, 404, 'الأنمي غير موجود');
          const b = await readJson(req).catch(() => ({}));
          const confirm = String(b.confirm || '').trim();
          const titles = [row.title_ar, row.title_en, row.title_jp, row.title_alt]
            .filter(Boolean).map((t) => String(t).trim());
          if (confirm !== 'حذف' && !titles.includes(confirm))
            return err(res, 400, 'للتأكيد اكتب اسم الأنمي أو كلمة «حذف»');
          const eps = db.prepare('SELECT id FROM episodes WHERE anime_id=?').all(row.id);
          const epIds = eps.map((e) => e.id);
          let sources = [], subtitles = [];
          if (epIds.length) {
            const ph = epIds.map(() => '?').join(',');
            sources = db.prepare(`SELECT url FROM sources WHERE episode_id IN (${ph})`).all(...epIds);
            subtitles = db.prepare(`SELECT url FROM subtitles WHERE episode_id IN (${ph})`).all(...epIds);
            db.prepare(`DELETE FROM episode_skip_segments WHERE episode_id IN (${ph})`).run(...epIds);
            db.prepare(`DELETE FROM sources WHERE episode_id IN (${ph})`).run(...epIds);
            db.prepare(`DELETE FROM subtitles WHERE episode_id IN (${ph})`).run(...epIds);
            db.prepare(`DELETE FROM episodes WHERE anime_id=?`).run(row.id);
          }
          db.prepare('DELETE FROM broadcast_notifications WHERE anime_id=?').run(row.id);
          db.prepare('DELETE FROM events WHERE anime_id=?').run(row.id);
          db.prepare('DELETE FROM anime WHERE id=?').run(row.id);
          // Remove uploaded media files (local + B2), best effort.
          const mediaNames = [...sources, ...subtitles]
            .map((x) => { const m2 = /\/media\/([^/?#]+)/.exec(x.url || '');
              return m2 ? decodeURIComponent(m2[1]) : null; }).filter(Boolean);
          for (const n of mediaNames) {
            fs.rmSync(path.join(UPLOAD_DIR, path.basename(n)), { force: true });
            if (media.configured()) media.deleteObject(path.basename(n)).catch(() => {});
          }
          audit(a, 'anime.delete_cascade', `${row.id}:${titles[0] || ''} eps=${epIds.length} sources=${sources.length}`, 'ok', ip);
          return send(res, 200, { ok: true, deletedAnime: row.id,
            deletedEpisodes: epIds.length, deletedSources: sources.length,
            deletedSubtitles: subtitles.length, deletedFiles: mediaNames.length });
        }
      }

      // generic CRUD routes
      const routes = [
        ['anime', animeCrud, 'anime'], ['episodes', episodeCrud, 'episodes'], ['sources', sourceCrud, 'sources'],
        ['subtitles', subtitleCrud, 'subtitles'], ['announcements', announcementCrud, 'announcements'],
        ['homepage-sections', sectionCrud, 'homepage'],
      ];
      for (const [name, handler, perm] of routes) {
        if (p === `/api/admin/${name}`) {
          const a = requirePerm(req, res, perm); if (!a) return;
          if (req.method === 'GET') return handler.list(req, res, q);
          if (req.method === 'POST') return handler.create(req, res, await readJson(req), a);
        }
        const mm = new RegExp(`^/api/admin/${name}/(\\d+)$`).exec(p);
        if (mm) {
          const a = requirePerm(req, res, perm); if (!a) return;
          if (req.method === 'GET') return handler.get(req, res, mm[1]);
          if (req.method === 'PUT') return handler.update(req, res, mm[1], await readJson(req), a);
          if (req.method === 'DELETE') return handler.remove(req, res, mm[1], a);
        }
      }
      return err(res, 404, 'unknown admin route');
    }

    return err(res, 404, 'not found');
  } catch (e) {
    stats.errors++;
    console.error('error', req.method, p, e.message);
    if (!res.headersSent) send(res, 500, { error: 'internal error' });
  }
});

/* Start listening. MUST be called by boot.js: when Render runs
 * `node src/boot.js`, require.main is boot.js, so the old
 * `require.main === module` guard alone meant the port never opened
 * and the process exited early (live incident 2026-12-12). */
let started = false;
function start(port = PORT) {
  if (started || server.listening) return server;
  started = true;
  server.listen(port, () => {
    console.log(`NIRAV Anime server listening on :${port} (data: ${DATA_DIR})`);
    try { automation.startScheduler(); } catch (e) { console.error('[automation]', e.message); }
  });
  server.on('error', (e) => console.error('[server] listen error:', e.message));
  return server;
}
if (require.main === module) start();
try { require('./persistence').startBackups(db, DATA_DIR); } catch (e) { console.error('[persistence]', e.message); }
module.exports = { server, db, automation, ai, appstate, support, social, fcm, media, uploads, analyze, start };
