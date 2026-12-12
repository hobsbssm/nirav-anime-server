'use strict';
/* Gemini model-retirement fallback: default model 404s with Google's
 * "no longer available... use models/gemini-3.5-flash-lite" error ->
 * server must retry the suggested model and answer; total failure must
 * be friendly Arabic, never raw JSON. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let passed = 0, failed = 0;
const check = (n, c, x) => { c ? (passed++, console.log('PASS', n)) : (failed++, console.log('FAIL', n, x || '')); };

const realFetch = global.fetch;
const geminiCalls = [];
let mode = 'retire-first'; // retire-first | all-404
global.fetch = async (url, opts) => {
  const u = String(url);
  if (u.includes('generativelanguage.googleapis.com')) {
    const model = /models\/([^:]+):/.exec(u)[1];
    geminiCalls.push(model);
    if (mode === 'all-404' || model === 'gemini-2.5-flash') {
      return { ok: false, status: 404, json: async () => ({ error: { code: 404,
        message: `models/${model} is no longer available to new users. Please update your code to use models/gemini-3.5-flash-lite` } }) };
    }
    return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: 'أهلًا يا صاحب المنصة' }] } }] }) };
  }
  return realFetch(url, opts);
};

(async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-ai-fb-'));
  process.env.PORT = '0';
  process.env.GEMINI_API_KEY = 'test-key';
  process.env.AI_MODEL = 'gemini-2.5-flash'; // retired model, as in the live incident
  delete process.env.AI_BASE_URL; delete process.env.AI_API_KEY;
  const { server } = require('../src/server');
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body, token) => {
    const r = await realFetch(base + p, { method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text };
  };
  await call('POST', '/api/admin/setup', { username: 'owner', email: 'o@example.com', password: 'test-password-123' });
  const token = (await call('POST', '/api/admin/login', { username: 'owner', password: 'test-password-123' })).json.token;

  let r = await call('POST', '/api/admin/ai/chat', { messages: [{ role: 'user', content: 'مرحبا' }] }, token);
  check('retired model -> suggested fallback answers', r.status === 200 && /أهلًا/.test(r.json.reply || ''), r.text);
  check('fallback tried gemini-3.5-flash-lite', geminiCalls.includes('gemini-3.5-flash-lite'), geminiCalls.join(','));

  delete process.env.AI_MODEL;
  r = await call('GET', '/api/admin/ai/status', undefined, token);
  check('default model is gemini-3.5-flash-lite', r.json.model === 'gemini-3.5-flash-lite', r.text);

  mode = 'all-404';
  r = await call('POST', '/api/admin/ai/chat', { messages: [{ role: 'user', content: 'مرحبا' }] }, token);
  check('all models down -> friendly Arabic, no raw JSON',
    r.status === 502 && /نموذج الذكاء الاصطناعي غير متاح/.test(r.json.error || '') && !/HTTP|models\//.test(r.text), r.text);

  server.close();
  console.log(`ai-fallback tests: ${passed}/${passed + failed} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
