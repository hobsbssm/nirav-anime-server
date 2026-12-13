'use strict';
/* Support/complaints tests: guest thread+token, admin reply/status,
   unread/read both sides, media upload (image/video) + size limits,
   RBAC 'support', admin notification, FCM push to the user's device. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-support-test-'));
process.env.DATA_DIR = tmp;
process.env.PORT = '0';

// Fake FCM endpoints (token exchange + send) with a throwaway RSA key.
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
process.env.FCM_SERVICE_ACCOUNT_JSON = JSON.stringify({
  client_email: 'test@example.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  project_id: 'nirav-test',
});
const fcmSent = [];
const fcmServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/token') return res.end(JSON.stringify({ access_token: 'fake', expires_in: 3600 }));
    fcmSent.push(JSON.parse(body || '{}'));
    res.end(JSON.stringify({ name: 'projects/nirav-test/messages/1' }));
  });
});

const { server } = require('../src/server');
let base; let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('PASS', name); }
  else { failed++; console.log('FAIL', name, extra || ''); }
}
async function call(method, p, body, token) {
  const r = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}
async function uploadRaw(qs, bytes, ctype) {
  const r = await fetch(`${base}/api/public/support/upload?${qs}`, {
    method: 'POST', headers: { 'Content-Type': ctype }, body: bytes,
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}

(async () => {
  await new Promise((r) => fcmServer.listen(0, r));
  process.env.FCM_TOKEN_URL = `http://127.0.0.1:${fcmServer.address().port}/token`;
  process.env.FCM_API_BASE = `http://127.0.0.1:${fcmServer.address().port}`;
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;

  await call('POST', '/api/admin/setup', { username: 'owner', email: 'owner@example.com', password: 'test-password-123' });
  let r = await call('POST', '/api/admin/login', { username: 'owner', password: 'test-password-123' });
  const admin = r.json.token;
  check('admin login', !!admin, r.text);

  const deviceId = 'device-abc-123';
  // register FCM token for the complainant device
  r = await call('POST', '/api/public/devices', { deviceId, fcmToken: 'fcm-token-xyz' });
  check('device registered', r.status === 200, r.text);

  // validation
  r = await call('POST', '/api/public/support/threads', { name: 'x', message: 'hi' });
  check('create requires deviceId', r.status === 400, r.text);
  r = await call('POST', '/api/public/support/threads', { deviceId, message: 'hi' });
  check('create requires name', r.status === 400, r.text);
  r = await call('POST', '/api/public/support/threads', { deviceId, name: 'أحمد', email: 'bad', message: 'hi' });
  check('bad email rejected', r.status === 400, r.text);
  r = await call('POST', '/api/public/support/threads', { deviceId, name: 'أحمد' });
  check('empty message rejected', r.status === 400, r.text);

  // media upload BEFORE thread exists (token empty)
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(2048, 7)]);
  r = await uploadRaw(`deviceId=${deviceId}&token=&filename=shot.png`, png, 'image/png');
  check('pre-thread image upload', r.status === 201 && r.json.mediaType === 'image' && /\/media\//.test(r.json.url), r.text);
  const imgUrl = r.json.url;
  const imgRes = await fetch(imgUrl);
  check('uploaded image served', imgRes.status === 200 && (await imgRes.arrayBuffer()).byteLength === png.length);
  const rangeRes = await fetch(imgUrl, { headers: { Range: 'bytes=0-9' } });
  check('media Range works', rangeRes.status === 206 && (await rangeRes.text()).length === 10);

  // limits: image >15MB -> 413 Arabic; wrong type -> 400; no device -> 400
  r = await uploadRaw(`deviceId=${deviceId}&filename=big.jpg`, Buffer.alloc(15 * 1024 * 1024 + 1, 1), 'image/jpeg');
  check('oversize image 413 Arabic', r.status === 413 && /[\u0600-\u06FF]/.test(r.json.error), r.text);
  r = await uploadRaw(`deviceId=${deviceId}&filename=x.txt`, Buffer.from('hello'), 'text/plain');
  check('non-media upload rejected', r.status === 400, r.text);
  r = await uploadRaw('filename=x.png', png, 'image/png');
  check('upload requires deviceId', r.status === 400, r.text);
  r = await uploadRaw(`deviceId=${deviceId}&token=wrong&filename=x.png`, png, 'image/png');
  check('upload with bad token rejected', r.status === 403, r.text);

  // create thread with message + image attached
  r = await call('POST', '/api/public/support/threads', {
    deviceId, name: 'أحمد', email: 'ahmed@example.com', subject: 'مشكلة تشغيل',
    message: 'الحلقة ما تشتغل', mediaUrl: imgUrl, mediaType: 'image', mediaName: 'shot.png',
  });
  check('create thread returns threadId+token', r.status === 201 && r.json.threadId > 0 && !!r.json.token, r.text);
  const threadId = r.json.threadId; const token = r.json.token;

  // admin notification created
  r = await call('GET', '/api/admin/notifications', undefined, admin);
  check('admin notification «شكوى جديدة من أحمد»',
    r.json.items.some((n) => n.kind === 'support' && n.title === 'شكوى جديدة من أحمد'), r.text);

  // guest read: wrong token / wrong device rejected, right one works
  r = await call('GET', `/api/public/support/threads/${threadId}?deviceId=${deviceId}&token=wrong`);
  check('guest read wrong token 403', r.status === 403, r.text);
  r = await call('GET', `/api/public/support/threads/${threadId}?deviceId=other-device&token=${token}`);
  check('guest read wrong device 403', r.status === 403, r.text);
  r = await call('GET', `/api/public/support/threads/${threadId}?deviceId=${deviceId}&token=${token}`);
  check('guest read thread+messages', r.status === 200 && r.json.thread.status === 'open' &&
    r.json.messages.length === 1 && r.json.messages[0].from === 'user' &&
    r.json.messages[0].mediaType === 'image' && r.json.messages[0].mediaUrl === imgUrl, r.text);

  // admin list shows unread=1, name/email/subject/lastBody
  r = await call('GET', '/api/admin/support/threads', undefined, admin);
  const listed = r.json.items.find((t) => t.id === threadId);
  check('admin list thread', r.status === 200 && listed && listed.name === 'أحمد' &&
    listed.email === 'ahmed@example.com' && listed.unread === 1 &&
    listed.lastBody === 'الحلقة ما تشتغل' && !!listed.lastMessageAt, r.text);

  // admin opens -> user messages marked read
  r = await call('GET', `/api/admin/support/threads/${threadId}`, undefined, admin);
  check('admin get thread+messages', r.status === 200 && r.json.messages.length === 1 &&
    r.json.thread.name === 'أحمد', r.text);
  r = await call('GET', '/api/admin/support/threads', undefined, admin);
  check('admin unread cleared after open', r.json.items.find((t) => t.id === threadId).unread === 0, r.text);

  // admin reply with video attached via admin upload
  const vid = Buffer.alloc(4096, 3);
  const upRes = await fetch(`${base}/api/admin/upload?filename=reply.mp4`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + admin, 'Content-Type': 'video/mp4' }, body: vid,
  });
  const upJson = await upRes.json();
  check('admin upload video', upRes.status === 201 && /\/media\//.test(upJson.url), JSON.stringify(upJson));
  r = await call('POST', `/api/admin/support/threads/${threadId}/reply`,
    { body: 'جرّب هذا الحل', mediaUrl: upJson.url, mediaType: 'video' }, admin);
  check('admin reply with video', r.status === 201 && r.json.message.from === 'admin' &&
    r.json.message.mediaType === 'video', r.text);
  check('reply FCM pushed to user device', r.json.push && r.json.push.sent === 1, r.text);
  const pushed = fcmSent[fcmSent.length - 1];
  check('FCM payload deepLink support', pushed && pushed.message.token === 'fcm-token-xyz' &&
    pushed.message.data.deepLink === 'support' && pushed.message.data.threadId === String(threadId) &&
    /[\u0600-\u06FF]/.test(pushed.message.notification.title), JSON.stringify(pushed));

  // user unread badge + read marking
  r = await call('GET', `/api/public/support/unread?deviceId=${deviceId}`);
  check('user unread=1', r.status === 200 && r.json.unread === 1, r.text);
  r = await call('POST', `/api/public/support/threads/${threadId}/read`, { deviceId, token });
  check('user mark read', r.status === 200 && r.json.marked === 1, r.text);
  r = await call('GET', `/api/public/support/unread?deviceId=${deviceId}`);
  check('user unread=0 after read', r.json.unread === 0, r.text);

  // user follow-up: media-only message (video upload with token)
  r = await uploadRaw(`deviceId=${deviceId}&token=${token}&filename=clip.mp4`, vid, 'video/mp4');
  check('video upload with token', r.status === 201 && r.json.mediaType === 'video', r.text);
  const userVidUrl = r.json.url;
  r = await call('POST', `/api/public/support/threads/${threadId}/messages`,
    { deviceId, token, mediaUrl: userVidUrl, mediaType: 'video', mediaName: 'clip.mp4' });
  check('media-only user message', r.status === 201 && r.json.message.body === '' &&
    r.json.message.mediaType === 'video', r.text);
  r = await call('POST', `/api/public/support/threads/${threadId}/messages`, { deviceId, token, body: '  ' });
  check('empty user message rejected', r.status === 400, r.text);
  r = await call('POST', `/api/public/support/threads/${threadId}/messages`,
    { deviceId, token, mediaUrl: 'https://evil.example/x.png', mediaType: 'image' });
  check('foreign mediaUrl rejected', r.status === 400, r.text);

  // close / reopen
  r = await call('POST', `/api/admin/support/threads/${threadId}/status`, { status: 'closed' }, admin);
  check('admin close thread', r.status === 200 && r.json.status === 'closed', r.text);
  r = await call('POST', `/api/admin/support/threads/${threadId}/status`, { status: 'bogus' }, admin);
  check('bad status rejected', r.status === 400, r.text);
  r = await call('GET', `/api/public/support/threads/${threadId}?deviceId=${deviceId}&token=${token}`);
  check('guest sees closed + all messages', r.json.thread.status === 'closed' && r.json.messages.length === 3, r.text);
  r = await call('POST', `/api/admin/support/threads/${threadId}/status`, { status: 'open' }, admin);
  check('admin reopen thread', r.status === 200 && r.json.status === 'open', r.text);

  // RBAC: analytics_viewer has no 'support'; moderator does
  await call('POST', '/api/admin/staff',
    { username: 'ana1', email: 'ana@example.com', password: 'ana-password-1', role: 'analytics_viewer' }, admin);
  r = await call('POST', '/api/admin/login', { username: 'ana1', password: 'ana-password-1' });
  const anaToken = r.json.token;
  await call('POST', '/api/admin/change-password',
    { currentPassword: 'ana-password-1', newPassword: 'ana-password-2' }, anaToken);
  r = await call('POST', '/api/admin/login', { username: 'ana1', password: 'ana-password-2' });
  r = await call('GET', '/api/admin/support/threads', undefined, r.json.token);
  check('RBAC: analytics_viewer forbidden', r.status === 403, r.text);
  r = await call('GET', '/api/admin/support/threads');
  check('admin support requires auth', r.status === 401, r.text);

  // audit recorded
  r = await call('GET', '/api/admin/audit', undefined, admin);
  check('audit has support.reply + support.status',
    r.json.items.some((x) => x.action === 'support.reply') &&
    r.json.items.some((x) => x.action === 'support.status'), r.text.slice(0, 300));

  // rate limit: 5 thread creates/hour per device+ip (1 used above)
  let limited = false;
  for (let i = 0; i < 6; i++) {
    const rr = await call('POST', '/api/public/support/threads',
      { deviceId: 'device-spam-1', name: 'سبام', message: 'x' + i });
    if (rr.status === 429) { limited = true; break; }
  }
  check('public create rate-limited', limited);

  console.log(`\n${passed} passed, ${failed} failed`);
  server.close(); fcmServer.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
