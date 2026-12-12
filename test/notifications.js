'use strict';
/* Broadcast notifications tests: admin compose -> public feed -> mark-read -> resend/delete. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-notif-test-'));
process.env.DATA_DIR = tmp;
process.env.PORT = '0';
const { server } = require('../src/server');

let base;
let passed = 0, failed = 0;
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

(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;

  await call('POST', '/api/admin/setup', { username: 'owner', email: 'owner@example.com', password: 'test-password-123' });
  let r = await call('POST', '/api/admin/login', { username: 'owner', password: 'test-password-123' });
  const token = r.json.token;
  check('admin login', !!token, r.text);

  r = await call('POST', '/api/admin/anime', { title_ar: 'أنمي الإشعارات', title_en: 'Notif Anime', status: 'ongoing' }, token);
  const animeId = r.json.id;
  check('create anime', r.status === 201 && animeId > 0, r.text);

  // auth + validation
  r = await call('POST', '/api/admin/notifications/broadcast', { title: 'x' });
  check('broadcast requires admin auth', r.status === 401, r.text);
  r = await call('POST', '/api/admin/notifications/broadcast', { body: 'no title' }, token);
  check('broadcast requires title', r.status === 400, r.text);
  r = await call('POST', '/api/admin/notifications/broadcast', { title: 't', audience: 'followers' }, token);
  check('followers audience requires animeId', r.status === 400, r.text);
  r = await call('POST', '/api/admin/notifications/broadcast', { title: 't', animeId: 99999 }, token);
  check('unknown anime rejected', r.status === 400, r.text);

  // broadcast to all
  r = await call('POST', '/api/admin/notifications/broadcast',
    { title: 'أهلًا بالجميع', body: 'نص الإشعار', audience: 'all', animeId }, token);
  check('broadcast to all created', r.status === 201 && r.json.notification.id > 0, r.text);
  const allId = r.json.notification.id;

  // broadcast to followers of the anime
  r = await call('POST', '/api/admin/notifications/broadcast',
    { title: 'للمتابعين فقط', body: 'حلقة جديدة', audience: 'followers', animeId }, token);
  check('broadcast to followers created', r.status === 201, r.text);
  const folId = r.json.notification.id;

  // guest sees only audience=all
  r = await call('GET', '/api/public/notifications');
  check('guest feed has all-broadcast', r.status === 200 && r.json.broadcasts.some((b) => b.id === allId), r.text);
  check('guest feed hides followers-broadcast', !r.json.broadcasts.some((b) => b.id === folId), r.text);
  check('feed carries serverTime', !!r.json.serverTime, r.text);

  // since filter excludes old
  r = await call('GET', '/api/public/notifications?since=' + encodeURIComponent(new Date(Date.now() + 60000).toISOString()));
  check('since filter works', r.json.broadcasts.length === 0, r.text);

  // viewer user who follows the anime sees both
  r = await call('POST', '/api/public/users/register', { username: 'viewer1', email: 'v1@example.com', password: 'viewer-pass-123' });
  const userToken = r.json.token;
  check('viewer register', !!userToken, r.text);
  r = await call('GET', '/api/public/notifications', undefined, userToken);
  check('non-follower hides followers-broadcast', !r.json.broadcasts.some((b) => b.id === folId), r.text);
  await call('POST', '/api/public/users/me/follows', { animeId }, userToken);
  r = await call('GET', '/api/public/notifications', undefined, userToken);
  check('follower sees followers-broadcast', r.json.broadcasts.some((b) => b.id === folId), r.text);
  check('unread by default', r.json.broadcasts.find((b) => b.id === allId).isRead === false, r.text);

  // mark-read as user
  r = await call('POST', '/api/public/notifications/read', { ids: [allId] }, userToken);
  check('mark-read ok', r.status === 200 && r.json.marked === 1, r.text);
  r = await call('GET', '/api/public/notifications', undefined, userToken);
  check('read state persisted for user', r.json.broadcasts.find((b) => b.id === allId).isRead === true, r.text);

  // mark-read as guest device
  r = await call('POST', '/api/public/notifications/read', { ids: [allId] });
  check('mark-read needs login or deviceId', r.status === 400, r.text);
  r = await call('POST', '/api/public/notifications/read', { ids: [allId], deviceId: 'device-abc' });
  check('guest device mark-read ok', r.status === 200 && r.json.marked === 1, r.text);
  r = await call('GET', '/api/public/notifications?deviceId=device-abc');
  check('read state persisted for device', r.json.broadcasts.find((b) => b.id === allId).isRead === true, r.text);
  r = await call('GET', '/api/public/notifications?deviceId=other-device');
  check('other device still unread', r.json.broadcasts.find((b) => b.id === allId).isRead === false, r.text);

  // history + read count
  r = await call('GET', '/api/admin/notifications/broadcasts', undefined, token);
  check('history lists broadcasts', r.status === 200 && r.json.items.length === 2, r.text);
  check('history read count', r.json.items.find((b) => b.id === allId).readCount === 2, r.text);

  // resend creates a fresh copy
  r = await call('POST', `/api/admin/notifications/broadcasts/${allId}/resend`, {}, token);
  check('resend created', r.status === 201 && r.json.notification.id !== allId, r.text);
  const resentId = r.json.notification.id;

  // audit trail
  r = await call('GET', '/api/admin/audit?action=notifications.broadcast', undefined, token);
  check('broadcast audit-logged', r.status === 200 && r.json.items.length >= 3, r.text);

  // delete
  r = await call('DELETE', `/api/admin/notifications/broadcasts/${resentId}`, undefined, token);
  check('delete ok', r.status === 200, r.text);
  r = await call('GET', '/api/public/notifications');
  check('deleted broadcast gone from feed', !r.json.broadcasts.some((b) => b.id === resentId), r.text);
  r = await call('DELETE', `/api/admin/notifications/broadcasts/${resentId}`, undefined, token);
  check('delete missing -> 404', r.status === 404, r.text);

  console.log(`\n${passed} passed, ${failed} failed`);
  server.close();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
