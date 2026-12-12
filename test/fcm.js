'use strict';
/* FCM instant-push tests: device registration, mocked OAuth token exchange
 * + FCM HTTP v1 send, payload shape, invalid-token pruning, graceful
 * no-credentials behaviour. No real Google calls. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

// --- mock Google endpoints -------------------------------------------------
const received = { tokenRequests: [], sends: [] };
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/token') {
      received.tokenRequests.push(body);
      return res.end(JSON.stringify({ access_token: 'mock-access-token', expires_in: 3600 }));
    }
    if (/^\/v1\/projects\/[^/]+\/messages:send$/.test(req.url)) {
      const payload = JSON.parse(body);
      received.sends.push({ auth: req.headers.authorization, payload });
      if (payload.message.token === 'bad-token') {
        res.statusCode = 404;
        return res.end(JSON.stringify({ error: { status: 'NOT_FOUND', details: [
          { '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }] } }));
      }
      return res.end(JSON.stringify({ name: 'projects/test/messages/1' }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
});

// --- fake service account (real RSA key so JWT signing is exercised) ------
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-fcm-test-'));
process.env.DATA_DIR = tmp;
process.env.PORT = '0';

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) { if (fn()) return true; await sleep(50); }
  return fn();
}

(async () => {
  await new Promise((r) => mock.listen(0, r));
  const mockBase = `http://127.0.0.1:${mock.address().port}`;
  process.env.FCM_TOKEN_URL = `${mockBase}/token`;
  process.env.FCM_API_BASE = mockBase;
  process.env.FCM_SERVICE_ACCOUNT_JSON = JSON.stringify({
    type: 'service_account',
    project_id: 'nirav-anime-test',
    client_email: 'fcm@nirav-anime-test.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  });

  const { server, db } = require('../src/server');
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;

  let r = await call('GET', '/api/health');
  check('health reports push configured', r.json.push && r.json.push.configured === true, r.text);

  // device registration validation + upsert
  r = await call('POST', '/api/public/devices', { fcmToken: 'tok-1' });
  check('device register requires deviceId', r.status === 400, r.text);
  r = await call('POST', '/api/public/devices', { deviceId: 'dev-1' });
  check('device register requires fcmToken', r.status === 400, r.text);
  r = await call('POST', '/api/public/devices', { deviceId: 'dev-1', fcmToken: 'good-token', platform: 'android' });
  check('device register ok', r.status === 200 && r.json.ok === true, r.text);
  r = await call('POST', '/api/public/devices', { deviceId: 'dev-2', fcmToken: 'bad-token' });
  check('second device register ok', r.status === 200, r.text);
  r = await call('POST', '/api/public/devices', { deviceId: 'dev-1', fcmToken: 'good-token' });
  check('device re-register upserts (no dup)', r.status === 200 &&
    db.prepare('SELECT COUNT(*) c FROM devices').get().c === 2);
  // same token moving to a new deviceId drops the stale row
  r = await call('POST', '/api/public/devices', { deviceId: 'dev-3', fcmToken: 'good-token' });
  check('token move drops stale device row', r.status === 200 &&
    db.prepare('SELECT COUNT(*) c FROM devices').get().c === 2 &&
    !db.prepare('SELECT device_id FROM devices WHERE device_id=?').get('dev-1'));

  // admin + broadcast -> async push to both tokens
  await call('POST', '/api/admin/setup', { username: 'owner', email: 'owner@example.com', password: 'test-password-123' });
  r = await call('POST', '/api/admin/login', { username: 'owner', password: 'test-password-123' });
  const token = r.json.token;
  check('admin login', !!token, r.text);

  r = await call('POST', '/api/admin/notifications/broadcast',
    { title: 'بشرة سارة 🎊', body: 'وصل الإشعار الفوري', audience: 'all' }, token);
  check('broadcast created without waiting for push', r.status === 201, r.text);
  const broadcastId = r.json.notification.id;

  check('push sent to all devices', await waitFor(() => received.sends.length === 2),
    `sends=${received.sends.length}`);
  check('oauth token exchanged once', received.tokenRequests.length === 1,
    `tokenRequests=${received.tokenRequests.length}`);
  const assertion = new URLSearchParams(received.tokenRequests[0]).get('assertion') || '';
  const parts = assertion.split('.');
  const claims = parts.length === 3
    ? JSON.parse(Buffer.from(parts[1], 'base64url').toString()) : {};
  check('jwt assertion is RS256 service-account claim',
    parts.length === 3 && claims.iss === 'fcm@nirav-anime-test.iam.gserviceaccount.com' &&
    claims.scope.includes('firebase.messaging'));
  const good = received.sends.find((s) => s.payload.message.token === 'good-token');
  check('fcm payload: notification + high priority + channel + sound',
    !!good && good.auth === 'Bearer mock-access-token' &&
    good.payload.message.notification.title === 'بشرة سارة 🎊' &&
    good.payload.message.android.priority === 'HIGH' &&
    good.payload.message.android.notification.channel_id === 'broadcasts_v2' &&
    good.payload.message.android.notification.sound === 'default',
    JSON.stringify(good && good.payload));
  check('fcm payload: deep-link data',
    !!good && good.payload.message.data.broadcastId === String(broadcastId) &&
    good.payload.message.data.tab === 'notifications');
  check('invalid token pruned', await waitFor(() =>
    !db.prepare('SELECT device_id FROM devices WHERE fcm_token=?').get('bad-token')));
  check('valid token kept', !!db.prepare('SELECT device_id FROM devices WHERE fcm_token=?').get('good-token'));

  // followers audience: no push (polling delivers), no leak to all devices
  r = await call('POST', '/api/admin/anime', { title_ar: 'أنمي', title_en: 'Anime', status: 'ongoing' }, token);
  const animeId = r.json.id;
  const sendsBefore = received.sends.length;
  r = await call('POST', '/api/admin/notifications/broadcast',
    { title: 'للمتابعين', audience: 'followers', animeId }, token);
  check('followers broadcast created', r.status === 201, r.text);
  await sleep(400);
  check('followers broadcast not pushed to all devices', received.sends.length === sendsBefore);

  // resend pushes again (token cache reused)
  r = await call('POST', `/api/admin/notifications/broadcasts/${broadcastId}/resend`, {}, token);
  check('resend created', r.status === 201, r.text);
  check('resend pushed', await waitFor(() => received.sends.length === sendsBefore + 1));
  check('access token cached across sends', received.tokenRequests.length === 1);

  // device re-registration after a server wipe: same deviceId+token POST
  // again must confirm registered:true (viewer now always re-POSTs)
  r = await call('POST', '/api/public/devices', { deviceId: 'dev-3', fcmToken: 'good-token' });
  check('re-register confirms registered:true', r.status === 200 && r.json.registered === true && r.json.devices >= 1, r.text);

  // health exposes lastPush result
  r = await call('GET', '/api/health');
  check('health push.devices + lastPush', r.json.push.devices >= 1 &&
    r.json.push.lastPush && typeof r.json.push.lastPush.sent === 'number', r.text);

  // admin test-push sends + reports devices/sent
  const sendsBeforeTest = received.sends.length;
  r = await call('POST', '/api/admin/notifications/test-push', {}, token);
  check('test-push created + sent', r.status === 201 && r.json.push.sent >= 1 && r.json.devices >= 1, r.text);
  check('test-push reached FCM mock', received.sends.length > sendsBeforeTest);

  // broadcasts list carries push meta for admin UI
  r = await call('GET', '/api/admin/notifications/broadcasts', undefined, token);
  check('broadcasts push meta', r.json.push && r.json.push.devices >= 1 && !!r.json.push.lastPush, r.text);

  // no-credentials module is inert
  const { createFcm } = require('../src/fcm');
  const inert = createFcm({ db, env: {}, logger: { log() {}, error() {} } });
  const res = await inert.sendBroadcast({ id: 999, title: 'x', audience: 'all' });
  check('no credentials -> graceful skip', res.configured === false && res.skipped === 'no-credentials');

  console.log(`\n${passed} passed, ${failed} failed`);
  server.close(); mock.close();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
