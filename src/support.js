'use strict';
/*
 * NIRAV Anime — support / complaints («الشكاوى والبلاغات»), additive.
 *
 * Viewer (guest) side: a thread is created with a deviceId + display
 * name; the server returns a per-thread secret token (stored only as a
 * SHA-256 hash) that, together with the deviceId, authorizes reading /
 * posting / marking-read for that thread. Media (image/video) uploads
 * go through POST /api/public/support/upload (raw bytes, token optional
 * before the first thread exists) into the same media storage as admin
 * uploads and are served by the existing /media Range route.
 *
 * Admin side: RBAC permission 'support', audit-logged. A new complaint
 * creates an admin_notifications row; an admin reply FCM-pushes the
 * user's registered device (devices table) with deepLink 'support'.
 */
const crypto = require('node:crypto');
const path = require('node:path');

const IMAGE_LIMIT = 15 * 1024 * 1024;   // 15 MB
const VIDEO_LIMIT = 100 * 1024 * 1024;  // 100 MB
const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];
const VIDEO_EXTS = ['.mp4', '.mkv', '.webm', '.mov', '.3gp'];
const EXT_BY_MIME = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif',
  'video/mp4': '.mp4', 'video/x-matroska': '.mkv', 'video/webm': '.webm',
  'video/quicktime': '.mov', 'video/3gpp': '.3gp',
};

module.exports = function createSupport(ctx) {
  const { db, now, audit, send, err, readJson, requirePerm, fcm, uploads, publicBaseUrl } = ctx;

  db.exec(`
  CREATE TABLE IF NOT EXISTS support_threads(
    id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL,
    name TEXT NOT NULL, email TEXT, subject TEXT,
    status TEXT NOT NULL DEFAULT 'open', token_hash TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_message_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_support_threads_device ON support_threads(device_id);
  CREATE INDEX IF NOT EXISTS idx_support_threads_last ON support_threads(last_message_at DESC);
  CREATE TABLE IF NOT EXISTS support_messages(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id INTEGER NOT NULL REFERENCES support_threads(id) ON DELETE CASCADE,
    sender TEXT NOT NULL CHECK(sender IN ('user','admin')),
    body TEXT NOT NULL DEFAULT '', media_url TEXT, media_type TEXT, media_name TEXT,
    read_at TEXT, created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_support_messages_thread ON support_messages(thread_id, id);
  CREATE TABLE IF NOT EXISTS admin_notifications(
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT,
    anime_id INTEGER, episode_id INTEGER, is_read INTEGER DEFAULT 0, created_at TEXT NOT NULL);
  `);

  // ---------- helpers ----------
  const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
  function tokenMatches(thread, token) {
    if (!token || typeof token !== 'string') return false;
    const a = Buffer.from(hashToken(token));
    const b = Buffer.from(thread.token_hash || '');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const validDeviceId = (v) => typeof v === 'string' && v.trim().length >= 4 && v.trim().length <= 128;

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

  function mediaFields(b) {
    // Returns {mediaUrl, mediaType, mediaName} or {error}. Media must be
    // one of our own /media files (relative or absolute URL to it).
    const mediaUrl = str(b.mediaUrl || b.media_url, 1000);
    if (!mediaUrl) return { mediaUrl: null, mediaType: null, mediaName: null };
    let pathname = mediaUrl;
    if (/^https?:\/\//i.test(mediaUrl)) {
      try { pathname = new URL(mediaUrl).pathname; } catch { return { error: 'رابط الوسائط غير صالح' }; }
    }
    if (!pathname.startsWith('/media/') || pathname.includes('..'))
      return { error: 'رابط الوسائط غير صالح — ارفع الملف أولًا ثم أرفقه' };
    let mediaType = str(b.mediaType || b.media_type, 16).toLowerCase();
    const ext = path.extname(pathname).toLowerCase();
    if (!mediaType) mediaType = IMAGE_EXTS.includes(ext) ? 'image' : VIDEO_EXTS.includes(ext) ? 'video' : '';
    if (mediaType !== 'image' && mediaType !== 'video') return { error: 'نوع الوسائط لازم يكون صورة أو فيديو' };
    if (mediaType === 'image' && !IMAGE_EXTS.includes(ext)) return { error: 'امتداد الصورة غير مدعوم' };
    if (mediaType === 'video' && !VIDEO_EXTS.includes(ext)) return { error: 'امتداد الفيديو غير مدعوم' };
    return { mediaUrl, mediaType, mediaName: str(b.mediaName || b.media_name, 200) || path.basename(pathname) };
  }

  const messageView = (r) => ({
    id: r.id, from: r.sender, body: r.body || '',
    mediaUrl: r.media_url || null, mediaType: r.media_type || null,
    mediaName: r.media_name || null,
    createdAt: r.created_at, readAt: r.read_at || null,
  });
  const threadView = (t) => ({ id: t.id, status: t.status, createdAt: t.created_at });
  const messagesOf = (threadId) => db.prepare(
    'SELECT * FROM support_messages WHERE thread_id=? ORDER BY id ASC').all(threadId).map(messageView);
  const mediaLabel = (m) => (m.mediaType === 'video' ? '🎬 فيديو' : '🖼 صورة');

  function insertMessage(thread, sender, body, media) {
    const info = db.prepare(`INSERT INTO support_messages(thread_id,sender,body,media_url,media_type,media_name,created_at)
      VALUES(?,?,?,?,?,?,?)`).run(thread.id, sender, body || '', media.mediaUrl, media.mediaType, media.mediaName, now());
    db.prepare('UPDATE support_threads SET updated_at=?, last_message_at=? WHERE id=?').run(now(), now(), thread.id);
    return db.prepare('SELECT * FROM support_messages WHERE id=?').get(info.lastInsertRowid);
  }

  /** Guest auth: thread must exist and deviceId+token must match it. */
  function guestThread(res, id, deviceId, token) {
    const thread = db.prepare('SELECT * FROM support_threads WHERE id=?').get(id);
    if (!thread) { err(res, 404, 'المحادثة غير موجودة'); return null; }
    if (!validDeviceId(deviceId) || thread.device_id !== deviceId.trim() || !tokenMatches(thread, token)) {
      err(res, 403, 'غير مصرّح لهذه المحادثة'); return null;
    }
    return thread;
  }

  // ---------- public (viewer) ----------
  async function handlePublic(req, res, p, q) {
    // create thread
    if (p === '/api/public/support/threads' && req.method === 'POST') {
      const b = await readJson(req);
      if (!validDeviceId(b.deviceId)) { err(res, 400, 'deviceId required'); return true; }
      const deviceId = b.deviceId.trim();
      if (rateLimited(`create:${req.socket.remoteAddress}:${deviceId}`, 5, 60 * 60 * 1000)) {
        err(res, 429, 'طلبات كثيرة — انتظر قليلًا وحاول من جديد'); return true;
      }
      const name = str(b.name, 80);
      if (!name) { err(res, 400, 'الاسم مطلوب'); return true; }
      const email = str(b.email, 120) || null;
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { err(res, 400, 'البريد الإلكتروني غير صالح'); return true; }
      const subject = str(b.subject, 150) || null;
      const message = str(b.message ?? b.body, 4000);
      const media = mediaFields(b);
      if (media.error) { err(res, 400, media.error); return true; }
      if (!message && !media.mediaUrl) { err(res, 400, 'اكتب رسالتك أو أرفق صورة/فيديو'); return true; }
      const token = crypto.randomBytes(32).toString('base64url');
      const info = db.prepare(`INSERT INTO support_threads(device_id,name,email,subject,status,token_hash,created_at,updated_at,last_message_at)
        VALUES(?,?,?,?,'open',?,?,?,?)`).run(deviceId, name, email, subject, hashToken(token), now(), now(), now());
      const thread = db.prepare('SELECT * FROM support_threads WHERE id=?').get(info.lastInsertRowid);
      insertMessage(thread, 'user', message, media);
      db.prepare('INSERT INTO admin_notifications(kind,title,body,created_at) VALUES(?,?,?,?)')
        .run('support', `شكوى جديدة من ${name}`,
          [subject, message || mediaLabel(media)].filter(Boolean).join(' — ').slice(0, 300), now());
      send(res, 201, { threadId: thread.id, token, thread: threadView(thread) });
      return true;
    }

    // unread admin replies for this device (badge)
    if (p === '/api/public/support/unread' && req.method === 'GET') {
      if (!validDeviceId(q.deviceId)) { err(res, 400, 'deviceId required'); return true; }
      const row = db.prepare(`SELECT COUNT(*) c FROM support_messages m
        JOIN support_threads t ON t.id=m.thread_id
        WHERE t.device_id=? AND m.sender='admin' AND m.read_at IS NULL`).get(q.deviceId.trim());
      send(res, 200, { unread: row.c });
      return true;
    }

    // media upload: RAW bytes, Content-Type image/* or video/*.
    // token may be empty before the first thread exists; when given it
    // must belong to a thread of this device.
    if (p === '/api/public/support/upload' && req.method === 'POST') {
      const deviceId = q.deviceId || '';
      if (!validDeviceId(deviceId)) { err(res, 400, 'deviceId required'); return true; }
      if (q.token) {
        const threads = db.prepare('SELECT * FROM support_threads WHERE device_id=?').all(deviceId.trim());
        if (!threads.some((t) => tokenMatches(t, q.token))) { err(res, 403, 'غير مصرّح'); return true; }
      }
      if (rateLimited(`upload:${req.socket.remoteAddress}:${deviceId}`, 30, 60 * 60 * 1000)) {
        err(res, 429, 'طلبات كثيرة — انتظر قليلًا وحاول من جديد'); return true;
      }
      const ctype = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      const mediaType = ctype.startsWith('image/') ? 'image' : ctype.startsWith('video/') ? 'video' : null;
      if (!mediaType) { err(res, 400, 'نوع الملف لازم يكون صورة أو فيديو'); return true; }
      const limit = mediaType === 'image' ? IMAGE_LIMIT : VIDEO_LIMIT;
      const limitAr = mediaType === 'image'
        ? 'الصورة أكبر من الحد المسموح (15 ميجا)' : 'الفيديو أكبر من الحد المسموح (100 ميجا)';
      const declared = parseInt(req.headers['content-length'] || '0', 10);
      if (declared > limit) { req.resume(); err(res, 413, limitAr); return true; }
      let filename = path.basename(String(q.filename || ''));
      const ext = path.extname(filename).toLowerCase();
      const okExts = mediaType === 'image' ? IMAGE_EXTS : VIDEO_EXTS;
      if (!okExts.includes(ext)) {
        const forced = EXT_BY_MIME[ctype];
        if (!forced) { err(res, 400, 'امتداد الملف غير مدعوم'); return true; }
        filename = (filename.replace(/\.[^.]*$/, '') || 'support-media') + forced;
      }
      const base = publicBaseUrl || `http://${req.headers.host}`;
      try {
        // Support clips are never cut-analyzed: don't retain a local
        // copy after the B2 move (see uploads.js bandwidth fix).
        const result = await uploads.legacyUpload(req, filename, base, limit,
          { retainForAnalysis: false });
        if (!result.bytes) { err(res, 400, 'الملف فارغ'); return true; }
        send(res, 201, { url: result.url, mediaType, mediaName: filename, bytes: result.bytes });
      } catch (e) {
        err(res, e.status === 413 ? 413 : (e.status || 500), e.status === 413 ? limitAr : e.message);
      }
      return true;
    }

    let m = /^\/api\/public\/support\/threads\/(\d+)$/.exec(p);
    if (m && req.method === 'GET') {
      const thread = guestThread(res, m[1], q.deviceId, q.token);
      if (!thread) return true;
      send(res, 200, { thread: threadView(thread), messages: messagesOf(thread.id) });
      return true;
    }
    m = /^\/api\/public\/support\/threads\/(\d+)\/messages$/.exec(p);
    if (m && req.method === 'POST') {
      const b = await readJson(req);
      const thread = guestThread(res, m[1], b.deviceId, b.token);
      if (!thread) return true;
      if (rateLimited(`msg:${req.socket.remoteAddress}:${thread.device_id}`, 30, 10 * 60 * 1000)) {
        err(res, 429, 'طلبات كثيرة — انتظر قليلًا وحاول من جديد'); return true;
      }
      const body = str(b.body ?? b.message, 4000);
      const media = mediaFields(b);
      if (media.error) { err(res, 400, media.error); return true; }
      if (!body && !media.mediaUrl) { err(res, 400, 'اكتب رسالتك أو أرفق صورة/فيديو'); return true; }
      if (thread.status === 'closed')
        db.prepare("UPDATE support_threads SET status='open' WHERE id=?").run(thread.id); // user follow-up reopens
      const row = insertMessage(thread, 'user', body, media);
      send(res, 201, { ok: true, message: messageView(row) });
      return true;
    }
    m = /^\/api\/public\/support\/threads\/(\d+)\/read$/.exec(p);
    if (m && req.method === 'POST') {
      const b = await readJson(req);
      const thread = guestThread(res, m[1], b.deviceId, b.token);
      if (!thread) return true;
      const info = db.prepare(`UPDATE support_messages SET read_at=?
        WHERE thread_id=? AND sender='admin' AND read_at IS NULL`).run(now(), thread.id);
      send(res, 200, { ok: true, marked: info.changes });
      return true;
    }
    return false;
  }

  // ---------- admin ----------
  async function handleAdmin(req, res, p, q) {
    if (!p.startsWith('/api/admin/support/')) return false;
    const a = requirePerm(req, res, 'support');
    if (!a) return true;
    const ip = req.socket.remoteAddress;

    if (p === '/api/admin/support/threads' && req.method === 'GET') {
      const where = []; const args = [];
      if (q.status === 'open' || q.status === 'closed') { where.push('t.status=?'); args.push(q.status); }
      const rows = db.prepare(`SELECT t.*,
          (SELECT COUNT(*) FROM support_messages m WHERE m.thread_id=t.id AND m.sender='user' AND m.read_at IS NULL) unread,
          (SELECT m.body FROM support_messages m WHERE m.thread_id=t.id ORDER BY m.id DESC LIMIT 1) last_body,
          (SELECT m.media_type FROM support_messages m WHERE m.thread_id=t.id ORDER BY m.id DESC LIMIT 1) last_media_type
        FROM support_threads t ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY t.last_message_at DESC, t.id DESC LIMIT 200`).all(...args);
      send(res, 200, { items: rows.map((t) => ({
        id: t.id, name: t.name, email: t.email, subject: t.subject, status: t.status,
        unread: t.unread, lastMessageAt: t.last_message_at, createdAt: t.created_at,
        lastBody: t.last_body || (t.last_media_type ? mediaLabel({ mediaType: t.last_media_type }) : ''),
      })) });
      return true;
    }

    let m = /^\/api\/admin\/support\/threads\/(\d+)$/.exec(p);
    if (m && req.method === 'GET') {
      const thread = db.prepare('SELECT * FROM support_threads WHERE id=?').get(m[1]);
      if (!thread) { err(res, 404, 'المحادثة غير موجودة'); return true; }
      db.prepare(`UPDATE support_messages SET read_at=?
        WHERE thread_id=? AND sender='user' AND read_at IS NULL`).run(now(), thread.id);
      send(res, 200, {
        thread: { id: thread.id, name: thread.name, email: thread.email, subject: thread.subject,
          status: thread.status, deviceId: thread.device_id, createdAt: thread.created_at,
          lastMessageAt: thread.last_message_at },
        messages: messagesOf(thread.id),
      });
      return true;
    }

    m = /^\/api\/admin\/support\/threads\/(\d+)\/reply$/.exec(p);
    if (m && req.method === 'POST') {
      const thread = db.prepare('SELECT * FROM support_threads WHERE id=?').get(m[1]);
      if (!thread) { err(res, 404, 'المحادثة غير موجودة'); return true; }
      const b = await readJson(req);
      const body = str(b.body ?? b.message, 4000);
      const media = mediaFields(b);
      if (media.error) { err(res, 400, media.error); return true; }
      if (!body && !media.mediaUrl) { err(res, 400, 'اكتب الرد أو أرفق صورة/فيديو'); return true; }
      if (thread.status === 'closed')
        db.prepare("UPDATE support_threads SET status='open' WHERE id=?").run(thread.id);
      const row = insertMessage(thread, 'admin', body, media);
      audit(a, 'support.reply', String(thread.id), 'ok', ip);
      // Instant push to the complainant's device (polling/unread is fallback).
      let push = null;
      if (fcm && typeof fcm.sendToDevice === 'function') {
        push = await fcm.sendToDevice(thread.device_id, {
          title: 'رد من إدارة نيراف أنمي',
          body: body || mediaLabel(media),
          data: { type: 'support', deepLink: 'support', tab: 'support', threadId: String(thread.id) },
        }).catch((e) => ({ sent: 0, skipped: e.message }));
      }
      send(res, 201, { ok: true, message: messageView(row), push });
      return true;
    }

    m = /^\/api\/admin\/support\/threads\/(\d+)\/status$/.exec(p);
    if (m && req.method === 'POST') {
      const thread = db.prepare('SELECT * FROM support_threads WHERE id=?').get(m[1]);
      if (!thread) { err(res, 404, 'المحادثة غير موجودة'); return true; }
      const b = await readJson(req);
      if (b.status !== 'open' && b.status !== 'closed') { err(res, 400, 'status must be open|closed'); return true; }
      db.prepare('UPDATE support_threads SET status=?, updated_at=? WHERE id=?').run(b.status, now(), thread.id);
      audit(a, 'support.status', `${thread.id}:${b.status}`, 'ok', ip);
      send(res, 200, { ok: true, id: thread.id, status: b.status });
      return true;
    }

    err(res, 404, 'not found');
    return true;
  }

  return { handlePublic, handleAdmin, IMAGE_LIMIT, VIDEO_LIMIT };
};
