'use strict';
/* Google sign-in tests: mocked tokeninfo verification (audience/issuer/
 * expiry/email_verified), viewer upsert, JWT session. No real Google calls. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const CLIENT_ID = '212470897038-f3rs3kktf9q6g2ajlosirftia3ksmmnq.apps.googleusercontent.com';
const TOKENS = {
  'good-token': { iss: 'https://accounts.google.com', aud: CLIENT_ID, sub: 'google-sub-1',
    email: 'owner888@example.com', email_verified: 'true', name: 'حسين',
    exp: String(Math.floor(Date.now() / 1000) + 3600) },
  'wrong-aud': { iss: 'https://accounts.google.com', aud: 'someone-else.apps.googleusercontent.com',
    sub: 'google-sub-2', email: 'x@example.com', email_verified: 'true',
    exp: String(Math.floor(Date.now() / 1000) + 3600) },
  'expired': { iss: 'accounts.google.com', aud: CLIENT_ID, sub: 'google-sub-3',
    email: 'y@example.com', email_verified: 'true',
    exp: String(Math.floor(Date.now() / 1000) - 60) },
  'unverified': { iss: 'accounts.google.com', aud: CLIENT_ID, sub: 'google-sub-4',
    email: 'z@example.com', email_verified: 'false',
    exp: String(Math.floor(Date.now() / 1000) + 3600) },
};
const mock = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  res.setHeader('Content-Type', 'application/json');
  const info = TOKENS[url.searchParams.get('id_token')];
  if (!info) { res.statusCode = 400; return res.end(JSON.stringify({ error: 'invalid_token' })); }
  res.end(JSON.stringify(info));
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-google-test-'));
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

(async () => {
  await new Promise((r) => mock.listen(0, r));
  process.env.GOOGLE_TOKENINFO_URL = `http://127.0.0.1:${mock.address().port}/tokeninfo`;
  const { server, db } = require('../src/server');
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;

  let r = await call('POST', '/api/public/auth/google', {});
  check('idToken required', r.status === 400, r.text);
  r = await call('POST', '/api/public/auth/google', { idToken: 'garbage' });
  check('garbage token rejected', r.status === 401, r.text);
  r = await call('POST', '/api/public/auth/google', { idToken: 'wrong-aud' });
  check('wrong audience rejected', r.status === 401, r.text);
  r = await call('POST', '/api/public/auth/google', { idToken: 'expired' });
  check('expired token rejected', r.status === 401, r.text);
  r = await call('POST', '/api/public/auth/google', { idToken: 'unverified' });
  check('unverified email rejected', r.status === 401, r.text);

  r = await call('POST', '/api/public/auth/google', { idToken: 'good-token' });
  check('google sign-in ok', r.status === 200 && !!r.json.token, r.text);
  check('user profile returned', r.json.user.email === 'owner888@example.com' && r.json.user.name === 'حسين', r.text);
  const userId = r.json.user.id;
  const sessionToken = r.json.token;

  r = await call('POST', '/api/public/auth/google', { idToken: 'good-token' });
  check('second sign-in same account (upsert)', r.status === 200 && r.json.user.id === userId, r.text);
  check('exactly one google user row',
    db.prepare('SELECT COUNT(*) c FROM users WHERE google_sub=?').get('google-sub-1').c === 1);

  // session JWT works on an authenticated public route (mark-read as user)
  r = await call('POST', '/api/public/notifications/read', { ids: [999999] }, sessionToken);
  check('viewer JWT accepted', r.status === 200, r.text);

  console.log(`\n${passed} passed, ${failed} failed`);
  server.close(); mock.close();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
